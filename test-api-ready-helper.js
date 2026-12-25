'use strict';
// #1694 review F1: tests/e2e-api-ready.js waits through the "not yet"
// answers a freshly started server gives (202 building, 503 warm-up) until
// the endpoint answers with data, and fails with the last answer otherwise.
const assert = require('node:assert/strict');
const http = require('node:http');
const { test } = require('node:test');
const { getReady, notBuilding, hasDistanceData, waitForAnalytics } = require('./tests/e2e-api-ready');

function serve(t, answers) {
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push(req.url);
    const [status, body] = answers[Math.min(seen.length - 1, answers.length - 1)];
    res.writeHead(status, { 'Content-Type': 'application/json', 'Retry-After': '5' });
    res.end(body);
  });
  t.after(() => server.close());
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({ base: `http://127.0.0.1:${server.address().port}`, seen })));
}

const DATA = JSON.stringify({ summary: {}, distOverTime: [{ t: '2026-12-24', avg: 1.5 }] });

test('waits through 202 building, 503 warm-up and an empty 200 until the distance answer has data', async t => {
  const { base, seen } = await serve(t, [
    [202, '{"status":"building","retry_after_seconds":5}'],
    [503, '{"error":"analytics warming up","retry_after_s":5}'],
    [200, '{"summary":{},"distOverTime":[]}'],
    [200, DATA],
  ]);
  const body = await getReady(base, '/api/analytics/distance', { ready: hasDistanceData, intervalMs: 10 });
  assert.equal(body, DATA);
  assert.deepEqual(seen, Array(4).fill('/api/analytics/distance'));
});

test('by default a 200 counts unless it is a building answer', async t => {
  const { base, seen } = await serve(t, [[200, '{"status":"building"}'], [200, '{"rows":[]}']]);
  assert.equal(await getReady(base, '/x', { intervalMs: 10 }), '{"rows":[]}');
  assert.equal(seen.length, 2);
  assert.equal(notBuilding('not json'), true);
  assert.equal(hasDistanceData('not json'), false);
});

test('fails after the timeout and names the endpoint and its last answer', async t => {
  const { base } = await serve(t, [[202, '{"status":"building"}']]);
  const started = Date.now();
  await assert.rejects(getReady(base, '/api/analytics/distance', { timeoutMs: 300, intervalMs: 20 }),
    /\/api\/analytics\/distance never answered with data within 300 ms: 202 \{"status":"building"\}/);
  assert.ok(Date.now() - started < 2000, 'gave up near the timeout');
});

test('waitForAnalytics waits for distance data and the warm-up of rf, topology and channels', async t => {
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push(req.url);
    const n = seen.filter(url => url === req.url).length;
    const body = req.url === '/api/analytics/distance' ? (n < 3 ? '{"status":"building"}' : DATA) : '{"ok":true}';
    res.writeHead(n < 3 ? (req.url === '/api/analytics/distance' ? 202 : 503) : 200, { 'Content-Type': 'application/json' });
    res.end(body);
  });
  t.after(() => server.close());
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  await waitForAnalytics(`http://127.0.0.1:${server.address().port}`, { intervalMs: 10 });
  for (const url of ['/api/analytics/distance', '/api/analytics/rf', '/api/analytics/topology', '/api/analytics/channels']) {
    assert.equal(seen.filter(u => u === url).length, 3, url + ' polled until its third (ready) answer');
  }
});
