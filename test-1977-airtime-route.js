#!/usr/bin/env node
/* #1977 part 1 — Analytics › Airtime: to everyone, or along a known route.
 * Unit tests for public/analytics-airtime-groups.js and
 * public/analytics-airtime.js, run in a vm context with the real files
 * (no copies).
 *
 * Covers:
 *   1. the route block: packets sent to the whole mesh and along a known
 *      route, the airtime of one of each, the undercount said in the same
 *      place, the four-repeater estimate marked as one, never a share of
 *      airtime by route; left out for an answer without the fields;
 *   2. the advice: use the known route, and ask less often;
 *   3. the order: the figures first, the time span after them, the
 *      warnings in How it is counted; the tab's intro is one sentence;
 *   4. What uses the airtime: Requests and answers shows two figures per
 *      packet when the answer has the route split, one without;
 *   5. Who: rows from the walk (the first part's rule), by airtime, the
 *      number of requests still shown, per 24 hours with data;
 *      names and nodes only from the Requests answer by its own rule;
 *      without walk rows (older server, groups off) the Requests rows,
 *      by airtime; a short window shows a note; request statistics off
 *      still show the walk's rows, without names;
 *   6. the Requests tab itself is unchanged: default order by requests.
 *
 * Usage: node test-1977-airtime-route.js
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { El, makeDoc } = require('./tests/fake-dom');

let passed = 0, failed = 0;
const queue = [];
function test(name, fn) { queue.push([name, fn]); }
function eq(a, b, m) { const x = JSON.stringify(a), y = JSON.stringify(b); assert.ok(x === y, (m ? m + ': ' : '') + x + ' !== ' + y); }

class Conn extends El {
  get isConnected() { let n = this; while (n.parentNode) n = n.parentNode; return n.tagName === 'BODY'; }
}
const doc = makeDoc();
doc.body = new Conn('body');
doc.createElement = (t) => new Conn(t);
const texts = doc.createTextNode;
doc.createTextNode = (t) => { const n = texts(t); Object.setPrototypeOf(n, Conn.prototype); return n; };

const ctx = { console, Math, JSON, Object, Array, String, Number, Set, Map, Promise, Date, isFinite, isNaN, Intl, URLSearchParams, location: { hash: '' }, document: doc };
ctx.window = ctx;
vm.createContext(ctx);
const FILES = ['share-words.js', 'observer-airtime.js', 'busiest-repeaters.js', 'url-state.js', 'node-requests.js', 'analytics-requests.js', 'analytics-airtime.js', 'analytics-airtime-groups.js'];
for (const f of FILES) {
  const p = path.join(__dirname, 'public', f);
  if (f === 'share-words.js' && !fs.existsSync(p)) continue;
  vm.runInContext(fs.readFileSync(p, 'utf8'), ctx, { filename: p });
}
const AA = ctx.AnalyticsAirtime;
const AG = ctx.AnalyticsAirtimeGroups;
const AR = ctx.AnalyticsRequests;

const KEYS = ['fetch_often', 'fetch', 'adverts_beyond', 'adverts', 'readable', 'wardriving', 'unknown', 'paths', 'other'];
const T = 1e12;
const S = 1e9; // a second in nanoseconds
const NOW = Date.UTC(2026, 11, 30, 12);
// The answer's real shape (cmd/server/airtime_groups.go), with #1977's
// fields: a week, fetching 11,331 packets by flood at 40 s each and 60,137
// along a known route at 0.1 s each as counted.
function answer(over, fetchOver) {
  const fetch = Object.assign({
    pairs: 911, oftenPairs: 61, perDay: 48,
    flood: { packets: 11331, score: 11331 * 40 * S, toaNs: 0.52 * S },
    direct: { packets: 60137, score: 60137 * 0.1 * S, toaNs: 0.5 * S },
    senders: [
      { prefix: '2a', requests: 140, score: 7 * 3600 * S },
      { prefix: '19', requests: 7000, score: 0.5 * 3600 * S },
      { prefix: 'd2', requests: 70, score: 0.2 * 3600 * S },
    ],
    receivers: [
      { prefix: '77', requests: 140, score: 6 * 3600 * S },
      { prefix: '66', requests: 7000, score: 0.4 * 3600 * S },
    ],
  }, fetchOver || {});
  const g = Object.assign({
    state: 'ok', totalScore: 1000 * T, coveredHours: 168, shortWindow: false, keys: KEYS,
    totals: [104, 154, 45, 114, 129, 8, 324, 111, 11].map(v => v * T),
    days: [{ date: '2026-12-29', partial: false, total: 1000 * T, scores: [104, 154, 45, 114, 129, 8, 324, 111, 11].map(v => v * T) }],
    daysLeftOut: 0, fetch, adverts: { nodes: 1614, nodesBeyond: 351, perDay: 2 },
  }, over || {});
  return {
    rows: [
      { payload_type: 'REQ', type: 0, count: 50000, score: 400 * T, airtime_pct: 40, count_pct: 20 },
      { payload_type: 'RESPONSE', type: 1, count: 21468, score: 106 * T, airtime_pct: 10.6, count_pct: 10 },
      { payload_type: 'GRP_TXT', type: 5, count: 1000, score: 494 * T, airtime_pct: 49.4, count_pct: 70 },
    ],
    total_count: 300000, total_score: g.totalScore, groups: g,
  };
}
function oldAnswer() {
  const a = answer();
  a.groups.fetch = { pairs: 911, oftenPairs: 61, perDay: 48 };
  return a;
}
// The Requests answer (GET /api/analytics/requests): 7 days fully counted.
function requests(over) {
  const name = (pk, n, hidden) => ({ pubkey: pk, name: n, knownExit: false, matchedBy: 'login-prefix', nameHidden: hidden });
  return Object.assign({
    windowDays: 7, coverageHours: 168,
    senders: {
      total: 3,
      rows: [
        { prefix: '19', requests: 9000, requestsPerDay: 1285.7, receivers: 3, floodShare: 0.01, airtimeMsPerDay: 60000, name: Object.assign(name('19'.repeat(32), 'Status board'), { receivers: 3, requests: 9000 }) },
        { prefix: 'd2', requests: 80, requestsPerDay: 11.4, receivers: 1, floodShare: 1, airtimeMsPerDay: 900, name: Object.assign(name('d2'.repeat(32), 'Hidden by name', true), { receivers: 1, requests: 80 }) },
        { prefix: '55', requests: 50, requestsPerDay: 7.1, receivers: 1, floodShare: 1, airtimeMsPerDay: 70000, name: Object.assign(name('55'.repeat(32), 'Not in the walk'), { receivers: 1, requests: 50 }) },
      ],
    },
    receivers: {
      total: 2,
      rows: [
        { prefix: '66', requests: 9000, requestsPerDay: 1285.7, senders: 2, airtimeMsPerDay: 60000, nodes: [{ pubkey: '66'.repeat(32), name: 'Asked repeater' }], nodeCount: 1 },
        { prefix: '88', requests: 10, requestsPerDay: 1.4, senders: 1, airtimeMsPerDay: 90000, nodes: [], nodeCount: 0 },
      ],
    },
  }, over || {});
}

const blocks = (body) => body.children.map(c => {
  const h5 = c.children && c.children.find(x => x.tagName === 'H5');
  return h5 ? h5.textContent : c.className.split(' ')[0];
});
function drawn(d, opts) {
  const body = doc.createElement('div');
  doc.body.appendChild(body);
  const kept = AG.draw(body, d, Object.assign({ ui: AA.ui, span: AA.whatSpan('Last 7 days'), requestsLink: true, now: NOW }, opts || {}));
  return { body, kept };
}

// ---- 1. the route block ----
test('model: the route block from the answer, with the undercount in the same place', () => {
  const m = AG.model(answer(), NOW);
  assert.ok(m.route, 'route block');
  eq(m.route.heading, 'Sent to the whole mesh, or along a known route');
  const t = m.route.text;
  for (const w of ['Of 71,468 requests, answers and logins the observers heard, 11,331 were sent to the whole mesh, about 40 s of airtime each.',
    '60,137 went along a known route, about 0.10 s each as counted.',
    'The count and the airtime along a known route are both too low: observers hear few packets along a known route.',
    'If each passed four repeaters, it would be about 2.0 s, an estimate.']) {
    assert.ok(t.includes(w), 'missing: ' + w + '\n' + t);
  }
  assert.ok(!/%|one in|half|third|quarter/.test(t), 'no share by route, of airtime or of packets: ' + t);
});

test('model: the route block in its other states', () => {
  eq(AG.model(oldAnswer(), NOW).route, null, 'an answer without the fields');
  const none = AG.model(answer(null, { flood: { packets: 0, score: 0, toaNs: 0 }, direct: { packets: 0, score: 0, toaNs: 0 } }), NOW);
  eq(none.route.text, 'No requests, answers or logins in this time window.');
  const half = AG.model(answer(null, { flood: { packets: 10, score: 400 * S, toaNs: 0.5 * S }, direct: { packets: 10, score: 0, toaNs: 0.5 * S } }), NOW);
  assert.ok(half.route.text.startsWith('Of 20 requests, answers and logins the observers heard, 10 were sent to the whole mesh, about 40 s of airtime each.'), half.route.text);
  assert.ok(half.route.text.includes('10 went along a known route, with no repeater seen.'), half.route.text);
  const most = AG.model(answer(null, { flood: { packets: 90, score: 90 * 30 * S, toaNs: 0.5 * S }, direct: { packets: 10, score: 10 * 0.2 * S, toaNs: 0.5 * S } }), NOW);
  // PR#1990 review F3: no share of packets either; the known-route count
  // is too low too, and the sentence says so.
  assert.ok(most.route.text.includes(', 90 were sent to the whole mesh') && !/%/.test(most.route.text), 'counts, no share: ' + most.route.text);
  assert.ok(most.route.text.includes('The count and the airtime along a known route are both too low'), most.route.text);
  const some = AG.model(answer(null, { flood: { packets: 590, score: 590 * S, toaNs: 0.5 * S }, direct: { packets: 770, score: 770 * S, toaNs: 0.5 * S } }), NOW);
  assert.ok(some.route.text.includes(', 590 were sent') && !/%|half/.test(some.route.text), some.route.text);
  const onlyFlood = AG.model(answer(null, { direct: { packets: 0, score: 0, toaNs: 0 } }), NOW);
  assert.ok(onlyFlood.route.text.includes('All 11,331 requests, answers and logins were sent to the whole mesh'), onlyFlood.route.text);
  assert.ok(!onlyFlood.route.text.includes('four repeaters'), onlyFlood.route.text);
});

// ---- 2. the advice ----
test('draw: the advice is to use the known route, and ask less often', () => {
  const { body } = drawn(answer());
  const advice = body.find('air-g-advice')[0].textContent;
  assert.ok(advice.includes('If a program of yours fetches data from nodes, let it use the known route, and ask less often.'), advice);
  assert.ok(!advice.includes('let it fetch less often'), advice);
});

// ---- 3. the order ----
test('draw: the figures first, then the route block, the time span after them', () => {
  const { body } = drawn(answer());
  eq(blocks(body), ['air-g-tiles', 'Sent to the whole mesh, or along a known route', 'air-an-span', 'A few pairs do much of the fetching', 'Adverts beyond two a day',
    'Wardriving', 'Cannot be told', 'Share of airtime per day', 'What you can do', 'air-an-how']);
  eq(body.find('air-an-span')[0].textContent, 'Time span: the time window above, last 7 days. Days are UTC days.');
  const how = body.find('air-an-how')[0].textContent;
  assert.ok(how.includes('The Region, Area and Danish area filters do not apply to this part.'), how);
  assert.ok(how.includes('Sent to the whole mesh or along a known route: '), how);
  assert.ok(how.includes('one seen both ways counts as sent to the whole mesh'), how);
});

test('draw: an answer without the route fields has no route block', () => {
  const { body } = drawn(oldAnswer());
  assert.ok(!blocks(body).includes('Sent to the whole mesh, or along a known route'));
});

// ---- render harness ----
function harness(opts) {
  opts = opts || {};
  const calls = { what: 0, requests: 0 };
  let inflight = null;
  const deps = {
    loadWhat: () => inflight || (inflight = Promise.resolve().then(() => {
      calls.what++;
      if (opts.shareFail || (opts.shareFailOnce && calls.what === 1)) throw Object.assign(new Error('HTTP 503'), { status: 503 });
      return opts.share || answer();
    }).finally(() => { setTimeout(() => { inflight = null; }, 0); })),
    loadWhere: () => Promise.resolve([{ nodes: [] }, []]),
    windowLabel: 'Last 7 days',
    requestStatsOff: () => !!opts.off,
    groups: opts.noGroups ? undefined : AG,
  };
  const fetchJSON = () => {
    calls.requests++;
    if (opts.reqFail) return Promise.reject(Object.assign(new Error('HTTP ' + opts.reqFail), { status: opts.reqFail }));
    return Promise.resolve(opts.req || requests());
  };
  const el = doc.createElement('div');
  doc.body.appendChild(el);
  return { el, calls, deps, fetchJSON };
}
const part = (el, key) => el.all().find(n => n.dataset && n.dataset.part === key);
const tick = () => new Promise(r => setTimeout(r, 0));
async function rendered(opts) {
  const h = harness(opts);
  await AA.render(h.el, h.fetchJSON, () => true, h.deps);
  for (let i = 0; i < 3; i++) await tick();
  return h;
}
const INTRO = 'What uses the airtime in the mesh, who asks for it, and which repeaters spend the most of it passing packets on for others.';

test('render: the intro is one sentence; its warnings are in How it is counted, with the right reason', async () => {
  const h = await rendered();
  const intro = h.el.find('air-an-intro')[0];
  eq(intro.children.length, 1);
  eq(intro.textContent, INTRO);
  const how = part(h.el, 'groups').find('air-an-how')[0].textContent;
  assert.ok(how.includes('The airtime under Who and Where is a lower bound: only what the observers hear is counted.'), how);
  assert.ok(how.includes('Who is counted by the same rule as the first two parts, over the same time window.'), how);
  assert.ok(!h.el.textContent.includes('sender\'s own transmission; the airtime a day under Who includes it'), 'the wrong reason is gone');
  assert.ok(!part(h.el, 'what').find('air-an-how')[0].textContent.includes('lower bound: only what'), 'said once');
});

test('render: without groups the warnings are in What\'s How it is counted, with the right reason', async () => {
  const share = answer();
  delete share.groups;
  const h = await rendered({ share });
  eq(h.el.find('air-an-intro')[0].textContent, INTRO);
  const how = part(h.el, 'what').find('air-an-how')[0].textContent;
  assert.ok(how.includes('The airtime a day under Who comes from the Requests tab: one path per request and the sender\'s own transmission, not every repeater that passed it on. Do not compare it with the shares here.'), how);
});

// The warnings hold for Who and Where, which show figures whatever What
// shows, so they stay when What draws no table: no packets, none seen
// passing a repeater, or a failed answer (before #1977 they were in the
// intro). Said once, in the first How it is counted.
test('render: the warnings stay when What draws no table: empty, no relay, failed; with and without groups', async () => {
  const LOWER = 'The airtime under Who and Where is a lower bound: only what the observers hear is counted.';
  const empty = () => Object.assign(answer(), { rows: [], total_count: 0, total_score: 0 });
  const norelay = () => Object.assign(answer(), { total_score: 0 });
  const old = (d) => { delete d.groups; return d; };
  const cases = [
    // [name, options, Who from the walk (the answer has its rows)]
    ['empty, groups', { share: empty() }, true],
    ['no relay, groups', { share: norelay() }, true],
    ['empty, an older server', { share: old(empty()) }, false],
    ['no relay, an older server', { share: old(norelay()) }, false],
    ['empty, no groups module', { share: empty(), noGroups: true }, true],
    ['failed', { shareFail: true }, false],
    ['failed, no groups module', { shareFail: true, noGroups: true }, false],
  ];
  for (const [name, opts, walk] of cases) {
    const h = await rendered(opts);
    const hows = h.el.find('air-an-how');
    assert.ok(hows.length >= 1, name + ': a How it is counted');
    const holding = hows.filter(d => d.textContent.includes(LOWER));
    eq(holding.length, 1, name + ': said once');
    assert.ok(hows[0] === holding[0], name + ': in the first How it is counted');
    eq(hows[0].children[0].tagName, 'SUMMARY', name);
    assert.ok(holding[0].textContent.includes('A high number is not a fault: a busy repeater serves others'), name);
    assert.ok(holding[0].textContent.includes(walk ? 'Who is counted by the same rule as the first two parts' : 'one path per request and the sender\'s own transmission'), name + ': the right reason for Who');
    eq(part(h.el, 'where').find('air-an-how').length, 0, name + ': Where keeps its own notes');
  }
  // A failed answer still shows its Retry, above the warnings.
  const f = await rendered({ shareFail: true });
  const body = part(f.el, 'what').find('air-an-body')[0];
  eq(body.children.map(c => c.className), ['air-an-error', 'air-an-retry', 'air-an-how']);
});

// Retry redraws only the first parts. Who drew the Requests tab's rows
// while the answer failed and keeps them, so the warnings keep giving the
// Requests tab's reason for Who, not the walk's (PR#1992 review).
test('render: after a failed answer and Retry, the reason for Who follows what Who shows', async () => {
  const h = await rendered({ shareFailOnce: true });
  const whoRows = () => part(h.el, 'who').all().filter(n => n.tagName === 'TR' && n.dataset.prefix).map(n => n.dataset.prefix);
  const before = whoRows();
  eq(before.slice(0, 3), ['55', '19', 'd2'], 'Who shows the Requests tab\'s rows');
  part(h.el, 'what').find('air-an-retry')[0].click();
  for (let i = 0; i < 4; i++) await tick();
  eq(h.calls.what, 2);
  eq(part(h.el, 'groups').find('air-g-tiles').length, 1, 'the first parts are drawn');
  eq(whoRows(), before, 'Who is not redrawn');
  const hows = h.el.find('air-an-how');
  const notes = hows.filter(d => d.textContent.includes('The airtime under Who and Where is a lower bound'));
  eq(notes.length, 1);
  assert.ok(hows[0] === notes[0]);
  assert.ok(notes[0].textContent.includes('The airtime a day under Who comes from the Requests tab'), notes[0].textContent);
  assert.ok(!notes[0].textContent.includes('Who is counted by the same rule'), 'not the walk\'s reason');
});

// ---- 4. What uses the airtime ----
test('whatModel: Requests and answers shows two figures per packet with the route split', () => {
  const m = AA.whatModel(answer());
  const req = m.groups.find(g => g.key === 'requests');
  eq(req.perPacketParts, [{ text: '40 s', label: 'to the whole mesh' }, { text: '0.10 s', label: 'along a known route, too low' }]);
  const old = AA.whatModel(oldAnswer()).groups.find(g => g.key === 'requests');
  eq(old.perPacketParts, null);
  assert.ok(old.perPacketText !== '—');
});

test('render: the two figures in the table cell, the undercount in the label', async () => {
  const h = await rendered();
  const row = part(h.el, 'what').all().find(n => n.tagName === 'TR' && n.dataset.group === 'requests');
  const cell = row.children[row.children.length - 1];
  eq(cell.textContent, '40 sto the whole mesh0.10 salong a known route, too low');
});

// ---- 5. Who ----
test('whoModel: the walk\'s rows by airtime, per 24 hours with data, the number still shown', () => {
  const m = AA.whoModel(requests(), answer());
  eq(m.mode, 'walk');
  eq(m.senders.rows.map(r => r.prefix), ['2a', '19', 'd2']);
  eq(m.senders.rows.map(r => r.perDay), ['20', '1,000', '10']);
  eq(m.senders.rows.map(r => r.total), ['140 requests', '7,000 requests', '70 requests']);
  eq(m.senders.rows.map(r => r.airtime), ['about 60\u00a0min', 'about 4.3\u00a0min', 'about 102.9\u00a0s']);
  eq(m.receivers.rows.map(r => r.prefix), ['77', '66']);
  eq(m.senders.count, 'The 3 prefixes that ask with the most airtime.');
});

test('whoModel: names and nodes only from the Requests answer, by its rule', () => {
  const m = AA.whoModel(requests(), answer());
  const by = Object.fromEntries(m.senders.rows.map(r => [r.prefix, r]));
  eq(by['2a'].name, null, 'not in the Requests answer: no name');
  eq(by['19'].name.link.name, 'Status board');
  eq(by.d2.name.link.name, 'Hidden by name', 'named here as on the Requests tab');
  eq(by.d2.name.link.href, null, 'as plain text, as on the Requests tab');
  assert.ok(!m.senders.rows.some(r => r.prefix === '55'), 'a Requests row not in the walk\'s top is not added');
  const rec = Object.fromEntries(m.receivers.rows.map(r => [r.prefix, r]));
  eq(rec['66'].nodes.map(n => n.name), ['Asked repeater']);
  eq(rec['77'].unlisted, true, 'no Requests row: no node list');
  // A period not fully counted withholds names, as on the Requests tab.
  const partial = AA.whoModel(requests({ coverageHours: 20 }), answer());
  assert.ok(partial.senders.rows.every(r => r.name === null));
  // No Requests answer: rows, no names.
  const none = AA.whoModel(null, answer());
  eq(none.senders.rows.map(r => r.prefix), ['2a', '19', 'd2']);
  assert.ok(none.senders.rows.every(r => r.name === null));
});

// PR#1990 review F2, F6: only prefixes with requests, as the Requests tab
// lists them; a name's line says it is the Requests tab's, over its
// period; a prefix not among that tab's rows says so.
test('whoModel: only prefixes with requests; the name\'s period; a prefix the Requests tab does not list', async () => {
  const m = AA.whoModel(requests(), answer(null, {
    senders: [{ prefix: 'ab', requests: 0, score: 9 * 3600 * S }, { prefix: '2a', requests: 140, score: 7 * 3600 * S }, { prefix: '19', requests: 7000, score: 0.5 * 3600 * S }],
  }));
  eq(m.senders.rows.map(r => r.prefix), ['2a', '19'], 'a prefix that only logs in is not listed');
  eq(m.senders.count, 'The 2 prefixes that ask with the most airtime.');
  const by = Object.fromEntries(m.senders.rows.map(r => [r.prefix, r]));
  eq(by['19'].name.scope, 'for all 3 receiver prefixes it asks, on the Requests tab over the last 7 days', 'not the Requests period\'s share beside this window\'s total');
  eq(by['19'].total, '7,000 requests', 'the total is this window\'s');
  eq(by['2a'].unlisted, true);
  const one = AA.whoModel(requests({ windowDays: 1, coverageHours: 24 }), answer());
  eq(one.senders.rows.find(r => r.prefix === '19').name.scope, 'for all 3 receiver prefixes it asks, on the Requests tab over the last 24 hours');
  // N1 (PR#1990 re-review): a name that holds for only some pairs keeps its own limit beside the period.
  const part2 = requests();
  part2.senders.rows[0].receivers = 5;
  part2.senders.rows[0].requests = 500;
  part2.senders.rows[0].name.receivers = 2;
  part2.senders.rows[0].name.requests = 300;
  eq(AA.whoModel(part2, answer()).senders.rows.find(r => r.prefix === '19').name.scope,
    'for 2 of the 5 receiver prefixes it asks, 300 of 500 requests, on the Requests tab over the last 7 days', 'the name holds only for those pairs');
  // Drawn: the unlisted prefix says so, where a shared prefix would be marked.
  const who = part((await rendered({})).el, 'who');
  const cell = who.all().find(n => n.tagName === 'TR' && n.dataset.prefix === '2a').children[0];
  assert.ok(cell.textContent.includes("not among the Requests tab's rows"), cell.textContent);
  const listed = who.all().find(n => n.tagName === 'TR' && n.dataset.prefix === '19').children[0];
  assert.ok(!listed.textContent.includes('not among'), listed.textContent);
});

// PR#1990 review F4: switched off, no prefix at all, and why.
test('whoModel: request statistics off list no prefix', () => {
  const m = AA.whoModel(null, answer(), true);
  eq(m.mode, 'walk');
  eq(m.off, true);
  eq(m.senders.rows, []);
  eq(m.receivers.rows, []);
});

test('whoModel: without walk rows, the Requests rows by airtime, the number still shown', () => {
  const m = AA.whoModel(requests(), oldAnswer());
  eq(m.mode, 'requests');
  eq(m.senders.rows.map(r => r.prefix), ['55', '19', 'd2']);
  eq(m.senders.rows[0].total, '50 requests');
  eq(m.receivers.rows.map(r => r.prefix), ['88', '66']);
  eq(m.senders.count, '3 sender prefixes.');
  eq(AA.whoModel(requests(), null).mode, 'requests');
});

test('whoModel: a short window has no rows and says why', () => {
  const short = answer({ coveredHours: 5, shortWindow: true, state: 'short', days: [] });
  const m = AA.whoModel(requests(), short);
  eq(m.mode, 'walk');
  eq(m.senders.rows, []);
  eq(m.short, 'This time window is shorter than a day. Pick 24 hours or more to see who asks the most.');
  // A longer window: "so far" only when waiting adds hours (shortSpan, #1975 P2).
  const waits = AA.whoModel(requests(), answer({ coveredHours: 5, shortWindow: false, shortSpan: true, state: 'short', days: [] }));
  eq(waits.short, 'The server holds less than a day of packets in this time window so far, so who asks the most is not shown yet.');
  const sparse = AA.whoModel(requests(), answer({ coveredHours: 5, shortWindow: false, shortSpan: false, state: 'short', days: [] }));
  eq(sparse.short, 'The packets in this time window fall in fewer than 24 different hours, so who asks the most is not shown.');
  // An older server without shortSpan gets the second sentence, as in the first part.
  const old = AA.whoModel(requests(), answer({ coveredHours: 5, shortWindow: false, state: 'short', days: [] }));
  eq(old.short, sparse.short);
});

test('render: Who draws the walk\'s rows with the Requests tab\'s cells', async () => {
  const h = await rendered();
  const who = part(h.el, 'who');
  const t = who.all().filter(n => n.tagName === 'TABLE');
  eq(t.length, 2);
  eq(t[0].all().filter(n => n.tagName === 'TR' && n.dataset.prefix).map(n => n.dataset.prefix), ['2a', '19', 'd2']);
  const rows = t[0].all().filter(n => n.tagName === 'TR' && n.dataset.prefix);
  eq(rows[1].all().find(n => n.dataset.col === 'name').textContent.startsWith('probably Status board'), true);
  eq(rows[0].all().find(n => n.dataset.col === 'name').textContent, '—');
  const r77 = t[1].all().find(n => n.tagName === 'TR' && n.dataset.prefix === '77');
  eq(r77.all().find(n => n.dataset.col === 'nodes').textContent, '—');
  const notes = who.textContent;
  assert.ok(notes.includes('Time span: the time window above, last 7 days, as for the first part.'), notes);
  assert.ok(notes.includes('Airtime is counted as in the first part: a prefix\'s requests, the answers to them and its logins, over every repeater identified, per 24 of the 168 hours with data.'), notes);
  assert.ok(notes.includes('The Requests tab counts one path per request and the sender\'s own transmission, so its airtime is lower.'), notes);
  eq(h.calls.what, 1, 'one share request for the tab');
  eq(h.calls.requests, 1);
});

test('render: request statistics off list no prefix, and say why (PR#1990 review F4)', async () => {
  const h = await rendered({ off: true });
  const who = part(h.el, 'who');
  eq(who.find('air-an-error').length, 0);
  eq(who.all().filter(n => n.tagName === 'TR').length, 0, 'no table');
  eq(who.find('air-an-who-off')[0].textContent, 'Request statistics are switched off on this server, so this part lists no prefixes, as there is no Requests tab: a prefix is the first byte of a node\'s key.');
  assert.ok(!who.textContent.includes('Full table on the Requests tab'), 'no link to a tab that is not there');
  eq(h.calls.requests, 0);
});

test('render: request statistics failing still show the walk\'s rows; an old answer shows the error', async () => {
  const h = await rendered({ reqFail: 503 });
  eq(part(h.el, 'who').all().filter(n => n.tagName === 'TR' && n.dataset.prefix).length, 5);
  const o = await rendered({ reqFail: 503, share: oldAnswer() });
  eq(part(o.el, 'who').find('air-an-error')[0].textContent, 'The request statistics are not ready yet. Try again in a minute.');
});

// ---- 6. the Requests tab ----
test('the Requests tab keeps its own default order, by requests', () => {
  eq(AR.parseView({}, false).sort, { column: 'requests', direction: 'desc' });
  eq(AR.buildModel(requests(), AR.parseView({}, false)).rows.map(r => r.prefix), ['19', 'd2', '55']);
});

(async () => {
  for (const [name, fn] of queue) {
    try { await fn(); passed++; console.log('  ✓ ' + name); }
    catch (e) { failed++; console.error('  ✗ ' + name + '\n    ' + (e && e.stack || e)); }
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
