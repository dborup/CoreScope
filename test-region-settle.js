'use strict';

// Test the #531 browser harness' actual request ledger with a fake monotonic
// clock. Playwright's "response" means headers arrived, not body completion.
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { trackApiRequests, apiIdle } = require('./tests/e2e-region-settle');

function fixture() {
  let time = 0;
  const scheduled = [];
  const page = new EventEmitter();
  page.waitForTimeout = async ms => {
    const until = time + ms;
    while (scheduled.length && scheduled[0].at <= until) {
      const { at, event, request } = scheduled.shift();
      time = at;
      page.emit(event, request);
    }
    time = until;
  };
  page.__api = trackApiRequests(page, () => time);
  const request = path => ({ url: () => 'http://localhost:3000' + path });
  function at(ms, event, r) {
    scheduled.push({ at: ms, event, request: r });
    scheduled.sort((a, b) => a.at - b.at);
  }
  return { page, request, at, now: () => time };
}

(async () => {
  {
    const { page, request, at, now } = fixture();
    const first = request('/api/nodes?region=SJC');
    const next = request('/api/observers');
    page.emit('request', first);
    at(100, 'response', first); // headers only
    at(1700, 'requestfinished', first);
    // The continuation starts another request after the first body arrived.
    at(2300, 'request', next);
    at(2800, 'requestfinished', next);
    await apiIdle(page);
    assert.equal(now(), 3800, 'quiet interval starts after the last body finishes');
    assert.deepEqual(page.__api.urls, [first.url(), next.url()]);
    assert.equal(page.__api.pending.size, 0);
    console.log('PASS delayed response body and chained API request');
  }
  {
    const { page, request, at, now } = fixture();
    const first = request('/api/packets?region=SJC');
    const duplicate = request('/api/packets?region=SJC');
    page.emit('request', first);
    at(50, 'requestfinished', first);
    // A duplicate later than the ordinary 1s quiet window is still observed
    // by the original section-2 count window; never erase it from the ledger.
    at(2200, 'request', duplicate);
    at(2500, 'requestfinished', duplicate);
    await apiIdle(page, { observeMs: 3000 });
    assert.equal(now(), 3500);
    assert.deepEqual(page.__api.urls, [first.url(), duplicate.url()]);
    console.log('PASS count window observes a delayed duplicate and its body');
  }
  {
    const { page, request, at, now } = fixture();
    const r = request('/api/config/regions');
    page.emit('request', r);
    at(150, 'requestfailed', r);
    await apiIdle(page);
    assert.equal(now(), 1150, 'an abort ends transport activity, not the quiet interval');
    assert.deepEqual(page.__api.urls, [r.url()]);
    console.log('PASS aborted request remains in the count');
  }
  {
    const { page, request, now } = fixture();
    page.emit('request', request('/vendor/leaflet.js'));
    await apiIdle(page);
    assert.equal(now(), 1000);
    assert.deepEqual(page.__api.urls, []);
    console.log('PASS unrelated assets do not gate API completion');
  }
  {
    const { page, request, at, now } = fixture();
    const hung = request('/api/nodes?region=SJC');
    page.emit('request', hung);
    at(100, 'response', hung);
    await assert.rejects(apiIdle(page, { timeoutMs: 1500 }), /API readiness timed out.*1 pending/);
    assert.equal(now(), 1500);
    console.log('PASS deadline fails closed on a response with no completed body');
  }
  {
    const { page, request, at, now } = fixture();
    for (let ms = 500; ms < 3000; ms += 500) {
      const r = request('/api/late');
      at(ms, 'request', r);
      at(ms + 50, 'requestfinished', r);
    }
    await assert.rejects(apiIdle(page, { timeoutMs: 3000 }), /API readiness timed out.*0 pending/);
    assert.equal(now(), 3000);
    console.log('PASS continuing API activity cannot silently pass at the deadline');
  }
  console.log('6 passed, 0 failed');
})().catch(err => { console.error(err); process.exitCode = 1; });
