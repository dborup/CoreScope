#!/usr/bin/env node
/* #1111 M2b — the Analytics Propagation tab (public/analytics-propagation.js):
 * unit tests against the real production files in vm contexts (no copies).
 *
 * Covers:
 *   1. the deep-link view (pwin, popen, plist, pedge, pnoise, pmap): known
 *      values only, crafted values fall back, defaults left out of the URL;
 *   2. the request paths: one per window; one per opening with from/to as
 *      whole UTC hours in Z only (#1200 review N2);
 *   3. the edge key and merging the three overlapping lists once each;
 *   4. "Hide suspect" (pnoise=hide) on the list and the map;
 *   5. the packets-to-stroke mapping (log scale, clamped);
 *   6. timeline geometry for 24 to 336 bars, bands and the nearest opening;
 *   7. the status line, the indexFrom caveat, rows and cards (totals
 *      labelled as totals, SNR "—" without samples, never ranked by SNR);
 *   8. "How we filter" reads every number from rules;
 *   9. render() with a fake DOM: one request to open, exactly one from/to
 *      request per opening, deep links restored or dropped, empty and error
 *      states, the refresh timer (visible only, stops when the tab is left
 *      or mounted again), markup names as text;
 *  11. #1258: the 30-day window, the windows offered up to rules.maxHours,
 *      "Loading history… (N of D days)" while the server walks its history
 *      after a restart, refreshed every LOADING_REFRESH_MS past the cache;
 *  10. wiring: analytics.js, index.html, .eslintrc.json; colours: the
 *      --prop-* tokens in :root and both dark blocks, mapped in the
 *      customizer outside preset detection; no HTML strings, no literal
 *      colours in the module or its CSS.
 *
 * Usage: node test-1111-propagation-tab.js
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { El, makeDoc, loadPublic, flush } = require('./tests/fake-dom');
const { loadCustomizer } = require('./tests/customizer-sandbox');

let passed = 0, failed = 0;
const queue = [];
function test(name, fn) { queue.push([name, fn]); }
function eq(a, b, m) { const x = JSON.stringify(a), y = JSON.stringify(b); assert.ok(x === y, (m ? m + ': ' : '') + x + ' !== ' + y); }

const P = loadPublic('analytics-propagation.js').AnalyticsPropagation;
const URLState = loadPublic('url-state.js', { globalThis: {} }).URLState;
const SRC = fs.readFileSync(path.join(__dirname, 'public/analytics-propagation.js'), 'utf8');
const CSS = fs.readFileSync(path.join(__dirname, 'public/style.css'), 'utf8');

const K = (c) => c.repeat(64);
const A = K('a'), B = K('b'), C = K('c'), D = K('d'), E = K('e'), F = K('f');
const end = (pk, name, lat, lon) => ({ publicKey: pk, name, role: 'repeater', lat, lon, observer: false });
function edge(a, b, o) {
  return Object.assign({ from: end(a, 'N-' + a[0], 55, 9), to: end(b, 'N-' + b[0], 57.5, 12), km: 300, packets: 12,
    firstSeen: '2026-12-01T10:00:00Z', lastSeen: '2026-12-05T10:00:00Z', medianSnr: null, snrSamples: 0,
    daysSeen: 2, hoursSeen: 3, isolatedHours: 0, persistent: false, suspect: false }, o || {});
}
const RULES = { longHopKm: 150, maxKm: 700, minPrefixBytes: 2, persistentMinDays: 7, persistentWindowDays: 14,
  suspectNeighbourKm: 100, suspectMinHours: 4, suspectShare: 0.8, edgeCap: 5000, liftedMinPackets: 10,
  liftedMinHubEdges: 5, hubDrop: 2, openingGapHours: 2 };
const NOW = Date.UTC(2026, 11, 6, 12, 30, 0);
function buckets(n, endHourMs, lifted) {
  const out = [];
  for (let i = 0; i < n; i++) {
    const hour = new Date(endHourMs - (n - 1 - i) * 3600000).toISOString().replace('.000Z', 'Z');
    const on = (lifted || []).includes(i);
    out.push({ hour, uniquePackets: on ? 12 : 1, edges: on ? 6 : 0, persistentEdges: 0, maxKm: on ? 340 : 0, hubEdges: on ? 6 : (i % 7 === 0 ? 1 : 0), lifted: on });
  }
  return out;
}
const END_HOUR = Date.UTC(2026, 11, 6, 12, 0, 0);
function resp(o) {
  const b = buckets(168, END_HOUR, [100, 101, 150]);
  return Object.assign({
    hours: 168, from: b[0].hour, to: b[167].hour, indexFrom: '2026-11-01T00:00:00Z', generatedAt: '2026-12-06T12:30:00Z',
    rules: RULES, buckets: b,
    openings: [
      { start: b[100].hour, end: b[101].hour, hours: 2, peakHour: b[100].hour, peakPackets: 12, peakHubEdges: 6, distinctEdges: 7, maxKm: 340 },
      { start: b[150].hour, end: b[150].hour, hours: 1, peakHour: b[150].hour, peakPackets: 12, peakHubEdges: 6, distinctEdges: 6, maxKm: 455 },
    ],
    topEdges: [edge(A, B, { km: 455, packets: 40 }), edge(A, C, { suspect: true, km: 333 })],
    longestLink: edge(A, B, { km: 455, packets: 40 }),
    suspectEdges: [edge(A, C, { suspect: true, km: 333 })],
    persistentEdges: [edge(D, E, { persistent: true, km: 192, daysSeen: 13 })],
    withheldEdges: 1, trackedEdges: 4, evictedEdges: 0,
  }, o || {});
}

// ── 1. deep-link view ──
test('parseView: defaults, known values, crafted values fall back', () => {
  eq(P.parseView({}), { win: '7d', open: '', list: 'top', edge: '', noise: 'show', map: false, sort: 'packets', nodes: [] });
  eq(P.parseView({ pwin: '14d', popen: '2026-12-02T00', plist: 'persistent', pedge: A + '-' + B, pnoise: 'hide', pmap: '1', sort: 'km', nodes: [B, A, B].join(',') }),
    { win: '14d', open: '2026-12-02T00', list: 'persistent', edge: A + '-' + B, noise: 'hide', map: true, sort: 'km', nodes: [A, B] });
  const bad = P.parseView({ pwin: '7d"><img src=x>', popen: '2026-12-02T00"]', plist: '__proto__', pedge: A.toUpperCase() + '-' + B,
    pnoise: 'HIDE', pmap: 'true' });
  eq(bad, { win: '7d', open: '', list: 'top', edge: '', noise: 'show', map: false, sort: 'packets', nodes: [] });
  eq(P.parseView({ pwin: 'constructor', popen: '2026-12-02T00:00:00Z', pedge: A + '-' + B + '-' + C, plist: 'toString' }).win, '7d');
  eq(P.parseView({ pedge: A + B }).edge, '');
  eq(P.parseView(null).list, 'top');
});

test('viewParams: defaults are left out; a round trip keeps the view', () => {
  eq(P.viewParams(P.parseView({})), { pwin: '', popen: '', plist: '', pedge: '', pnoise: '', pmap: '', sort: '', nodes: '' });
  const v = { win: '24h', open: '2026-12-02T00', list: 'suspect', edge: A + '-' + B, noise: 'hide', map: true, sort: 'km', nodes: [A, B] };
  const p = P.viewParams(v);
  eq(p, { pwin: '24h', popen: '2026-12-02T00', plist: 'suspect', pedge: A + '-' + B, pnoise: 'hide', pmap: '1', sort: 'km', nodes: A + ',' + B });
  eq(P.parseView(p), v);
  eq(Object.keys(p), P.URL_PARAMS.slice());
});

// ── 2. request paths ──
test('requestPath: one hours= request per window', () => {
  eq(['24h', '72h', '7d', '14d'].map((w) => P.requestPath({ win: w })), [
    '/analytics/propagation?hours=24', '/analytics/propagation?hours=72', '/analytics/propagation?hours=168', '/analytics/propagation?hours=336']);
  eq(P.requestPath({ win: 'x' }), '/analytics/propagation?hours=168');
});

test('rangePath: from/to only as whole UTC hours in Z', () => {
  eq(P.rangePath({ start: '2026-12-02T00:00:00Z', end: '2026-12-02T03:00:00Z' }),
    '/analytics/propagation?from=2026-12-02T00%3A00%3A00Z&to=2026-12-02T03%3A00%3A00Z');
  ['2026-12-02T00:00:00+01:00', '2026-12-02T00:30:00Z', '2026-12-02T00:00:00.000Z', '2026-12-02', '', null].forEach((s) => {
    eq(P.rangePath({ start: s, end: '2026-12-02T03:00:00Z' }), '', String(s));
    eq(P.rangePath({ start: '2026-12-02T00:00:00Z', end: s }), '', String(s));
  });
  eq(P.openingKey({ start: '2026-12-02T00:00:00Z' }), '2026-12-02T00');
  eq(P.openingKey({ start: 'garbage' }), '');
});

// ── 3. edges ──
test('edgeKey: both 64-hex keys in the payload order, lower case; else empty', () => {
  eq(P.edgeKey(edge(A, B)), A + '-' + B);
  eq(P.edgeKey(edge(A.toUpperCase(), B)), A + '-' + B);
  eq(P.edgeKey(edge('abc', B)), '');
  eq(P.edgeKey({}), '');
});

test('mergeEdges: every edge once across the overlapping lists, list order', () => {
  const m = P.mergeEdges(resp());
  eq(m.map(P.edgeKey), [A + '-' + B, A + '-' + C, D + '-' + E]);
  eq(P.mergeEdges({ topEdges: [edge(A, B), edge('bad', B)], suspectEdges: [edge(A, B)] }).length, 1);
  eq(P.mergeEdges(null), []);
});

// ── 4. noise ──
test('listEdges / mapEdges: Hide suspect drops suspect links from Openings and the map only', () => {
  const r = resp();
  eq(P.listEdges(r, 'top', 'show').map(P.edgeKey), [A + '-' + B, A + '-' + C]);
  eq(P.listEdges(r, 'top', 'hide').map(P.edgeKey), [A + '-' + B]);
  eq(P.listEdges(r, 'suspect', 'hide').map(P.edgeKey), [A + '-' + C]);
  eq(P.listEdges(r, 'persistent', 'hide').map(P.edgeKey), [D + '-' + E]);
  eq(P.mapEdges(r, 'hide').map(P.edgeKey), [A + '-' + B, D + '-' + E]);
  eq(P.mapEdges(r, 'show').length, 3);
  eq(P.listEdges(r, 'nope', 'show').length, 2);
});

test('rows keep the server order: never ranked by SNR (owner decision 6)', () => {
  const r = { topEdges: [edge(A, B, { medianSnr: -12, snrSamples: 3 }), edge(A, C, { medianSnr: 8, snrSamples: 9 }), edge(A, D)] };
  eq(P.listEdges(r, 'top', 'show').map(P.edgeKey), [A + '-' + B, A + '-' + C, A + '-' + D]);
});

// ── 5. stroke ──
test('strokeWidth: log scale in packets, clamped to [STROKE_MIN, STROKE_MAX]', () => {
  eq([0, 1, 10, 100, 1000, 10000, 1e6, NaN, -5, '100'].map(P.strokeWidth), [2, 2, 3.5, 5, 6.5, 8, 8, 2, 2, 5]);
  let last = 0;
  for (let p = 1; p < 20000; p = Math.ceil(p * 1.3)) { const w = P.strokeWidth(p); assert.ok(w >= last, 'not monotone at ' + p); last = w; }
  eq(P.edgeClass(edge(A, B), false), 'prop-an-edge');
  eq(P.edgeClass(edge(A, B, { suspect: true }), true), 'prop-an-edge prop-an-edge-suspect prop-an-edge-selected');
  eq(P.edgeClass(edge(A, B, { suspect: true, persistent: true }), false), 'prop-an-edge prop-an-edge-persistent');
});

// ── 6. timeline ──
test('timelineModel: 24 to 336 bars fill the viewBox without overflow', () => {
  [24, 72, 168, 336].forEach((n) => {
    const m = P.timelineModel({ rules: RULES, buckets: buckets(n, END_HOUR, [n - 2]), openings: [] });
    eq(m.n, n);
    eq(m.width, 1000);
    m.bars.forEach((b) => {
      assert.ok(b.x >= 0 && b.x + b.w <= 1000.01, n + ': bar ' + b.i + ' overflows ' + (b.x + b.w));
      assert.ok(b.y >= 0 && b.y + b.h <= m.height + 0.01, n + ': bar ' + b.i + ' height');
      assert.ok(b.w > 0);
    });
    assert.ok(Math.abs(m.bars[n - 1].x + m.barWidth - 1000) < 0.02, n + ': last bar does not reach the end');
    assert.ok(m.bars[n - 2].lifted && !m.bars[0].lifted);
  });
});

test('timelineModel: height is Yh (hubEdges), threshold line at liftedMinHubEdges, one band per opening', () => {
  const r = resp();
  const m = P.timelineModel(r);
  eq(m.maxY, 6);
  eq(m.threshold.value, 5);
  assert.ok(m.threshold.y > 0 && m.threshold.y < m.height);
  const tall = m.bars[100], none = m.bars[1];
  assert.ok(tall.h > 0 && none.h === 0);
  // A packet-heavy hour with Yh 0 (a star) draws no bar.
  const star = P.timelineModel({ rules: RULES, buckets: [{ hour: '2026-12-06T00:00:00Z', uniquePackets: 99, hubEdges: 0, lifted: false }], openings: [] });
  eq(star.bars[0].h, 0);
  // Colour follows the server's lifted flag only: 12 packets with Yh 3 is
  // a drawn bar, but not a lifted one.
  const busy = P.timelineModel({ rules: RULES, buckets: [
    { hour: '2026-12-06T00:00:00Z', uniquePackets: 12, hubEdges: 3, lifted: false },
    { hour: '2026-12-06T01:00:00Z', uniquePackets: 10, hubEdges: 5, lifted: true }], openings: [] });
  eq(busy.bars.map((b) => [b.h > 0, b.lifted]), [[true, false], [true, true]]);
  eq(m.bands.map((b) => [b.key, b.i0, b.i1]), [[P.openingKey(r.openings[0]), 100, 101], [P.openingKey(r.openings[1]), 150, 150]]);
  eq(P.timelineModel({}).bars, []);
  // An opening outside the buckets draws no band.
  eq(P.timelineModel({ rules: RULES, buckets: buckets(24, END_HOUR), openings: [{ start: '2020-01-01T00:00:00Z', end: '2020-01-01T00:00:00Z' }] }).bands, []);
});

test('nearestOpening: the band under the tap, else the nearest by bars', () => {
  const r = resp();
  const m = P.timelineModel(r);
  const k0 = P.openingKey(r.openings[0]), k1 = P.openingKey(r.openings[1]);
  eq(P.nearestOpening(m, 100.5 / 168), k0);
  eq(P.nearestOpening(m, 0), k0);
  eq(P.nearestOpening(m, 0.999), k1);
  eq(P.nearestOpening(m, 140 / 168), k1);
  eq(P.nearestOpening(P.timelineModel({ rules: RULES, buckets: buckets(24, END_HOUR), openings: [] }), 0.5), null);
});

// ── 7. text ──
test('statusText: openings in the window and the server longest link', () => {
  eq(P.statusText(resp(), '7d'), '2 openings in the last 7 days · longest link within 700 km: 455 km');
  eq(P.statusText(resp({ openings: [resp().openings[0]] }), '24h'), '1 opening in the last 24 hours · longest link within 700 km: 455 km');
  eq(P.statusText({ openings: [], longestLink: null, topEdges: [], suspectEdges: [], persistentEdges: [] }, '14d'), 'No openings in the last 14 days · no long links in this window');
  // An older payload lacks the maximum: do not infer it from capped rows.
  eq(P.statusText({ openings: [], topEdges: [edge(A, B)] }, '14d'), 'No openings in the last 14 days');
  eq(P.statusText({ openings: [], persistentEdges: [edge(D, E, { persistent: true })] }, '72h'), 'No openings in the last 72 hours');
  // #1298 review N2: the hours the server served when it clamped the picked window.
  eq(P.statusText(resp({ hours: 336 }), '30d'), '2 openings in the last 14 days · longest link within 700 km: 455 km');
  eq(P.statusText(resp({ hours: 480 }), '30d'), '2 openings in the last 20 days · longest link within 700 km: 455 km');
  eq(P.statusText(resp({ hours: 100 }), '7d'), '2 openings in the last 100 hours · longest link within 700 km: 455 km');
  eq(P.statusText(resp({ hours: 720 }), '30d'), '2 openings in the last 30 days · longest link within 700 km: 455 km');
});

test('#1419 statusText uses the server longestLink independently of capped rows', () => {
  const longestLink = edge(D, E, { km: 599, persistent: true });
  const data = resp({ longestLink });
  eq(P.statusText(data, '7d'), '2 openings in the last 7 days · longest link within 700 km: 599 km');
  eq(P.statusText(resp({ longestLink, topEdges: [longestLink], suspectEdges: [] }), '7d'), P.statusText(data, '7d'));
  eq(P.statusText(resp({ longestLink, topEdges: [], suspectEdges: [], persistentEdges: [longestLink] }), '7d'), '2 openings in the last 7 days · longest link within 700 km: 599 km');
  eq(P.statusText(resp({ longestLink: null, topEdges: [], suspectEdges: [], persistentEdges: [] }), '7d'), '2 openings in the last 7 days · no long links within 700 km in this window');
});

// #1525: a link whose ends are now over rules.maxKm apart is listed but
// never the longest (#1456). Say so: the limit comes from the server.
test('#1525 statusText names the server limit the longest link is judged within', () => {
  eq(P.statusText(resp(), '7d'), '2 openings in the last 7 days · longest link within 700 km: 455 km');
  eq(P.statusText(resp({ longestLink: null }), '7d'), '2 openings in the last 7 days · no long links within 700 km in this window');
  eq(P.statusText(resp(), '7d', false, true), '2 openings in the last 7 days · longest link within 700 km for selected nodes: 455 km');
  eq(P.statusText(resp({ longestLink: null }), '7d', false, true), '2 openings in the last 7 days · no long links within 700 km for selected nodes in this window');
  // The number is the server's, not the page's.
  const r650 = { rules: Object.assign({}, RULES, { maxKm: 650 }) };
  eq(P.statusText(resp(r650), '7d'), '2 openings in the last 7 days · longest link within 650 km: 455 km');
  eq(P.statusText(resp(Object.assign({ longestLink: null }, r650)), '7d'), '2 openings in the last 7 days · no long links within 650 km in this window');
  // A server without rules.maxKm (before #1456) left no link out.
  const noLimit = { rules: Object.assign({}, RULES, { maxKm: undefined }) };
  eq(P.statusText(resp(noLimit), '7d'), '2 openings in the last 7 days · longest link 455 km');
  eq(P.statusText(resp(Object.assign({ longestLink: null }, noLimit)), '7d'), '2 openings in the last 7 days · no long links in this window');
});

test('indexCaveat: only when the index is younger than the persistence window', () => {
  eq(P.indexCaveat(resp({ indexFrom: '2026-11-01T00:00:00Z' }), NOW, null), '');
  eq(P.indexCaveat(resp({ indexFrom: '2026-12-04T05:00:00Z' }), NOW, null), 'History since 12-04 05:00Z; persistent links need 7 days of data');
  eq(P.indexCaveat(resp({ indexFrom: null }), NOW, null), 'No history yet; persistent links need 7 days of data');
  eq(P.indexCaveat(resp({ indexFrom: '2026-12-04T05:00:00Z', rules: Object.assign({}, RULES, { persistentMinDays: 3, persistentWindowDays: 2 }) }), NOW, null), '');
  eq(P.indexCaveat(resp({ indexFrom: 'nope' }), NOW, null), '');
  const fmt = (d, short) => 'F' + (short ? 's' : 'l') + d.getUTCDate();
  eq(P.indexCaveat(resp({ indexFrom: '2026-12-04T05:00:00Z' }), NOW, fmt), 'History since Fl4; persistent links need 7 days of data');
});

test('edgeRow: totals labelled as totals; SNR with its sample count or a dash', () => {
  const r = P.edgeRow(edge(A, B, { medianSnr: -10.04, snrSamples: 19, packets: 1, daysSeen: 1 }), null);
  eq(r.key, A + '-' + B);
  eq(r.packets, '1 packet in total');
  eq(r.days, 'on 1 day');
  eq(r.snr, 'SNR −10 dB (n=19)');
  eq(r.km, '300 km');
  eq(r.lastSeen, 'last heard 12-05 10:00Z');
  eq(P.edgeRow(edge(A, B, { medianSnr: 3.25, snrSamples: 2 })).snr, 'SNR 3.3 dB (n=2)');
  eq(P.edgeRow(edge(A, B, { medianSnr: null, snrSamples: 0 })).snr, 'SNR —');
  eq(P.edgeRow(edge(A, B, { medianSnr: 4, snrSamples: 0 })).snr, 'SNR —');
  const nameless = P.edgeRow({ from: end(A, '  ', 1, 1), to: end(B, '<b>x</b>', 1, 1) });
  eq([nameless.a.name, nameless.b.name], ['aaaaaaaa', '<b>x</b>']);
  eq(P.edgeRow(edge(A, B, { suspect: true })).suspect, true);
});

test('openingCard: start – end of the last hour, peak and the longest link heard', () => {
  const c = P.openingCard(resp().openings[0], null);
  const o = resp().openings[0];
  eq(c.key, o.start.slice(0, 13));
  eq(c.duration, '2 hours');
  assert.ok(/^\d\d-\d\d \d\d:00Z – \d\d:00Z$/.test(c.when), c.when);
  eq(c.when.slice(-6), new Date(Date.parse(o.end) + 3600000).toISOString().slice(11, 16) + 'Z');
  eq(c.peak.replace(/^Peak .*?: /, ''), '6 links, 12 packets');
  eq(c.links, '7 distinct links · longest heard 340 km');
});

// ── 8. explainer ──
test('filterNotes: every number comes from rules', () => {
  const n = P.filterNotes(RULES);
  const all = n.intro.concat(n.rules, n.labels).join(' ');
  ['150 km', '700 km', '2 bytes', '7 of the last 14 days', '100 km', '80%', '4 hours', '10 packets', '5 distinct links', '2 nodes', '2 hours'].forEach((t) => assert.ok(all.includes(t), 'missing ' + t));
  const m = P.filterNotes(Object.assign({}, RULES, { longHopKm: 175, maxKm: 650, persistentMinDays: 9, liftedMinPackets: 12, openingGapHours: 3 }));
  const all2 = m.intro.concat(m.rules, m.labels).join(' ');
  ['175 km', '650 km', '9 of the last', '12 packets', '3 hours'].forEach((t) => assert.ok(all2.includes(t), 'rules not read: ' + t));
  assert.ok(/totals since the link was first tracked/.test(all));
});

// ── 9. render ──
function harness(o) {
  o = o || {};
  const doc = makeDoc();
  // SVG elements take their class as an attribute, as in the browser.
  doc.createElementNS = (_ns, t) => {
    const e = new El(t);
    const set = e.setAttribute.bind(e);
    e.setAttribute = (k, v) => { set(k, v); if (k === 'class') e.className = String(v); };
    return e;
  };
  doc.visibilityState = o.hidden ? 'hidden' : 'visible';
  const el = doc.createElement('div');
  let hash = o.hash || '#/analytics?tab=propagation';
  const requests = [];
  const opts = [];
  const timers = [];
  let active = true;
  const maps = [];
  const watchers = {}, unwatched = [];
  const answers = o.answers || {};
  const fetchJSON = (p, op) => {
    requests.push(p);
    opts.push(op);
    const a = typeof answers[p] === 'function' ? answers[p]() : answers[p];
    if (a === undefined) {
      if (o.fail) return Promise.reject(new Error('HTTP 500'));
      if (/from=/.test(p)) return Promise.resolve(o.range || resp({ topEdges: [edge(B, C, { km: 222 })], suspectEdges: [], persistentEdges: [] }));
      return Promise.resolve(o.data || resp());
    }
    return a instanceof Error ? Promise.reject(a) : Promise.resolve(a);
  };
  const makeMap = () => {
    const m = { edges: [], cleared: 0, focused: [], fits: 0, homes: 0, resized: 0 };
    m.clear = () => { m.cleared++; m.edges = []; };
    m.addEdge = (e) => { const l = Object.assign({ cls: e.className }, e); m.edges.push(l); return l; };
    m.setClass = (l, c) => { l.cls = c; };
    m.focus = (l) => m.focused.push(l.key);
    m.fit = () => { m.fits++; };
    m.home = () => { m.homes++; };
    m.resize = () => { m.resized++; };
    m.destroy = () => { m.destroyed = true; };
    maps.push(m);
    return m;
  };
  const deps = {
    doc, narrow: !!o.narrow, coarse: !!o.narrow, now: () => NOW, fmt: null, makeMap,
    watchMedia: (q, cb) => { watchers[q] = cb; return () => unwatched.push(q); },
    getHash: () => hash, setHash: (h) => { hash = h; }, urlState: URLState,
    setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    clearTimeout: (id) => { if (timers[id - 1]) timers[id - 1].fn = null; },
  };
  const h = {
    doc, el, requests, opts, timers, maps, deps, watchers, unwatched,
    get hash() { return hash; },
    params: () => Object.fromEntries(Array.from(new URLSearchParams(hash.split('?')[1] || '')).sort((x, y) => (x[0] < y[0] ? -1 : 1))),
    current: () => active,
    leave: () => { active = false; },
    run: () => P.render(el, fetchJSON, () => active, deps).then(flush),
    find: (cls) => el.find(cls),
    text: (cls) => el.find(cls).map((e) => e.textContent),
    fireTimer: async () => { const t = timers.filter((x) => x.fn).pop(); assert.ok(t, 'no timer'); const fn = t.fn; t.fn = null; fn(); await flush(); await flush(); },
    liveTimers: () => timers.filter((x) => x.fn).length,
  };
  return h;
}

test('render: one request opens the tab; status, timeline, cards, rows and the map', async () => {
  const h = harness();
  await h.run();
  eq(h.requests, ['/analytics/propagation?hours=168']);
  eq(h.text('prop-an-status'), ['2 openings in the last 7 days · longest link within 700 km: 455 km']);
  eq(h.find('prop-an-caveat')[0].hidden, true);
  eq(h.find('prop-an-card').length, 2);
  eq(h.find('prop-an-bar-lifted').length, 3);
  eq(h.find('prop-an-band').length, 2);
  // #1295: the band's title is the same range text as its card.
  eq(h.find('prop-an-band').map((b) => b.children[0].textContent),
    [resp().openings[0], resp().openings[1]].map((o) => 'Opening period ' + P.openingCard(o, null).when));
  eq(h.find('prop-an-row').map((r) => r.getAttribute('data-edge')), [A + '-' + B, A + '-' + C]);
  eq(h.text('prop-an-list-btn'), ['Openings (2)', 'Suspect (1)', 'Persistent (1)']);
  eq(h.maps.length, 1);
  eq(h.maps[0].edges.map((e) => [e.key, e.cls]), [
    [A + '-' + B, 'prop-an-edge'], [A + '-' + C, 'prop-an-edge prop-an-edge-suspect'], [D + '-' + E, 'prop-an-edge prop-an-edge-persistent']]);
  eq(h.find('prop-an-scope-notice').length, 1);
  assert.ok(/network-wide/.test(h.text('prop-an-scope-notice')[0]) && /Region, Area and Danish area filters/.test(h.text('prop-an-scope-notice')[0]));
  assert.ok(h.text('prop-an-totals-note')[0].includes('totals'));
  eq(h.find('prop-an-how').length, 1);
  eq(h.hash, '#/analytics?tab=propagation');
  eq(h.liveTimers(), 1);
  eq(h.timers[0].ms, P.REFRESH_MS);
});

test('full-key hash filters drop malformed values and cap before canonical ordering', () => {
  const keys = Array.from({ length: 22 }, (_, i) => i.toString(16).padStart(64, '0')).reverse();
  const view = P.parseView({ sort: 'unknown', nodes: ['<tag>', keys[0], keys[0].toUpperCase(), ...keys].join(',') });
  eq(view.sort, 'packets');
  eq(view.nodes, keys.slice(0, 20).sort());
});

test('picker reuses the role directories, filters both active opening and whole window', async () => {
  const h = harness();
  let loads = 0;
  let saved = [A, B];
  h.deps.myNodes = { list: () => saved.map(pubkey => ({ pubkey })) };
  h.deps.fetchAllNodes = async () => {
    loads++;
    return { nodes: [
      { public_key: A, name: 'First', role: 'repeater' },
      { public_key: B, name: 'Companion', role: 'companion' },
      { public_key: C, name: 'Other', role: 'repeater' },
    ] };
  };
  await h.run();
  eq(loads, 0);
  h.find('prop-an-card')[0].click();
  await flush();
  const range = h.requests[1];
  h.find('prop-an-mine')[0].click();
  await flush();
  eq(h.requests.slice(2).sort(), [range + '&nodes=' + A, '/analytics/propagation?hours=168&nodes=' + A].sort());
  eq(h.params().nodes, A);
  const sort = h.find('prop-an-sort')[0];
  sort.value = 'km';
  sort.fire('change');
  await flush();
  eq(h.requests.slice(4), [range + '&sort=km&nodes=' + A]);
  h.find('prop-an-clear')[0].click();
  await flush();
  eq(h.requests.slice(5), ['/analytics/propagation?hours=168&sort=km&nodes=' + A]);
  const search = h.find('prop-an-search')[0];
  search.value = 'cc';
  search.fire('input');
  await flush();
  eq(h.text('prop-an-result'), ['Other · ' + C.slice(0, 12)]);
  h.find('prop-an-result')[0].click();
  await flush();
  eq(h.params().nodes, A + ',' + C);
  h.find('prop-an-chip')[0].click();
  await flush();
  eq(h.params().nodes, C);
  saved = [B];
  h.find('prop-an-mine')[0].click();
  await flush();
  eq(h.params().nodes, C);
  assert.ok(h.el.textContent.includes('No saved repeaters'));
  eq(loads, 3);
});

test('#1419 a room-only My Mesh filters the links and survives a deep link reload', async () => {
  const roomLink = edge(D, E, { km: 521, from: Object.assign(end(D, 'Saved room', 55, 9), { role: 'room' }) });
  const filtered = resp({ longestLink: roomLink, topEdges: [roomLink], suspectEdges: [], persistentEdges: [] });
  const win = '/analytics/propagation?hours=168';
  const h = harness({ answers: { [win + '&nodes=' + D]: filtered, [win + '&sort=km&nodes=' + D]: filtered } });
  const loads = [];
  h.deps.myNodes = { list: () => [{ pubkey: D }] };
  h.deps.fetchAllNodes = async (q) => {
    loads.push(q);
    return { nodes: q.includes('role=room&') ? [{ public_key: D, name: 'Saved room', role: 'room' }] : [{ public_key: A, name: 'Repeater', role: 'repeater' }] };
  };
  await h.run();
  h.find('prop-an-mine')[0].click();
  await flush(); await flush();
  eq(h.params().nodes, D);
  eq(h.requests, [win, win + '&nodes=' + D]);
  eq(h.text('prop-an-status'), ['2 openings in the last 7 days · longest link within 700 km for selected nodes: 521 km']);
  eq(h.find('prop-an-chip').map(c => c.getAttribute('data-key')), [D]);
  eq(loads.sort(), ['&role=repeater&geoFilter=0', '&role=room&geoFilter=0', '&role=room_server&geoFilter=0']);
  const sort = h.find('prop-an-sort')[0]; sort.value = 'km'; sort.fire('change'); await flush();
  eq(h.text('prop-an-status'), ['2 openings in the last 7 days · longest link within 700 km for selected nodes: 521 km']);
  const reloaded = harness({ hash: h.hash, answers: { [win + '&sort=km&nodes=' + D]: filtered } });
  await reloaded.run();
  eq(reloaded.find('prop-an-chip').map(c => c.getAttribute('data-key')), [D]);
  eq(reloaded.find('prop-an-row').map(r => r.getAttribute('data-edge')), [D + '-' + E]);
  eq(reloaded.text('prop-an-status'), ['2 openings in the last 7 days · longest link within 700 km for selected nodes: 521 km']);
});

test('#1419 never displays a stale selection or an opening maximum as the whole-window maximum', async () => {
  const win = '/analytics/propagation?hours=168';
  const opening = resp().openings[0];
  const range = P.rangePath(opening);
  const filtered = resp({ longestLink: edge(D, E, { km: 599 }), topEdges: [], suspectEdges: [], persistentEdges: [] });
  let finish;
  const answers = {
    [win + '&nodes=' + D]: () => new Promise(resolve => { finish = resolve; }),
    [range + '&nodes=' + D]: resp({ longestLink: edge(D, E, { km: 222 }) }),
    [range + '&nodes=' + A]: resp({ longestLink: edge(A, B, { km: 111 }) }),
  };
  const h = harness({ answers });
  let saved = D;
  h.deps.myNodes = { list: () => [{ pubkey: saved }] };
  h.deps.fetchAllNodes = async (q) => ({nodes: q.includes('role=room&') ? [{public_key: D, role: 'room'}] : [{public_key: A, role: 'repeater'}]});
  await h.run();
  h.find('prop-an-mine')[0].click(); await flush();
  eq(h.text('prop-an-status'), ['2 openings in the last 7 days']);
  finish(filtered); await flush();
  eq(h.text('prop-an-status'), ['2 openings in the last 7 days · longest link within 700 km for selected nodes: 599 km']);
  h.find('prop-an-card').find(c => c.getAttribute('data-open') === P.openingKey(opening)).click(); await flush();
  eq(h.text('prop-an-status'), ['2 openings in the last 7 days · longest link within 700 km for selected nodes: 599 km']);
  saved = A;
  let finishA;
  answers[win + '&nodes=' + A] = () => new Promise(resolve => { finishA = resolve; });
  h.find('prop-an-mine')[0].click(); await flush();
  eq(h.text('prop-an-status'), ['2 openings in the last 7 days']);
  eq(typeof finishA, 'function', 'node change in an active opening must request the whole-window maximum immediately');
  eq(h.requests.slice(-2).sort(), [range + '&nodes=' + A, win + '&nodes=' + A].sort());
  eq(h.params().popen, P.openingKey(opening));
  const sort = h.find('prop-an-sort')[0]; sort.value = 'km'; sort.fire('change'); await flush();
  eq(h.requests.slice(-1), [range + '&sort=km&nodes=' + A]);
  eq(h.requests.filter(p => p === win + '&sort=km&nodes=' + A).length, 0, 'sort must not request the window again');
  finishA(resp({longestLink: edge(A, B, { km: 411 })})); await flush();
  eq(h.text('prop-an-status'), ['2 openings in the last 7 days · longest link within 700 km for selected nodes: 411 km']);
});

test('#1419 late whole-window summaries cannot replace a newer opening node selection; errors retry on refresh', async () => {
  const win = '/analytics/propagation?hours=168';
  const opening = resp().openings[0];
  const range = P.rangePath(opening);
  let finishA, rejectD;
  const answers = {
    [win + '&nodes=' + A]: () => new Promise(resolve => { finishA = resolve; }),
    [win + '&nodes=' + D]: () => new Promise((_, reject) => { rejectD = reject; }),
    [range + '&nodes=' + A]: resp({topEdges: [edge(A, C)], longestLink: edge(A, C, { km: 221 })}),
    [range + '&nodes=' + D]: resp({topEdges: [edge(D, E)], longestLink: edge(D, E, { km: 222 })}),
  };
  const h = harness({ answers, hash: '#/analytics?tab=propagation&popen=' + P.openingKey(opening) });
  let saved = A;
  h.deps.myNodes = { list: () => [{ pubkey: saved }] };
  h.deps.fetchAllNodes = async q => ({nodes: q.includes('role=room&') ? [{public_key: D, role: 'room'}] : [{public_key: A, role: 'repeater'}]});
  await h.run();
  h.find('prop-an-mine')[0].click(); await flush();
  eq(typeof finishA, 'function');
  saved = D;
  h.find('prop-an-mine')[0].click(); await flush();
  eq(typeof rejectD, 'function');
  eq(h.find('prop-an-row').map(r => r.getAttribute('data-edge')), [D + '-' + E]);
  finishA(resp({longestLink: edge(A, C, { km: 612 })})); await flush();
  eq(h.text('prop-an-status'), ['2 openings in the last 7 days']);
  rejectD(new Error('HTTP 500')); await flush();
  eq(h.text('prop-an-status'), ['2 openings in the last 7 days · longest link unavailable (retrying on refresh)']);
  eq(h.find('prop-an-row').map(r => r.getAttribute('data-edge')), [D + '-' + E]);
  eq(h.find('prop-an-rows')[0].getAttribute('aria-busy'), null);
  answers[win + '&nodes=' + D] = resp({longestLink: edge(D, E, { km: 511 })});
  await h.fireTimer();
  eq(h.text('prop-an-status'), ['2 openings in the last 7 days · longest link within 700 km for selected nodes: 511 km']);
  eq(h.find('prop-an-row').map(r => r.getAttribute('data-edge')), [D + '-' + E]);
});

test('#1419 a persisted legacy room_server can be selected without a per-node request', async () => {
  const h = harness();
  const loads = [];
  h.deps.myNodes = { list: () => [{ pubkey: D }] };
  h.deps.fetchAllNodes = async q => {
    loads.push(q);
    return {nodes: q.includes('role=room_server&') ? [{public_key: D, name: 'Legacy room', role: 'room_server'}] : []};
  };
  await h.run();
  h.find('prop-an-mine')[0].click(); await flush();
  eq(h.params().nodes, D);
  eq(h.find('prop-an-chip').map(c => c.getAttribute('data-key')), [D]);
  eq(loads.sort(), ['&role=repeater&geoFilter=0', '&role=room&geoFilter=0', '&role=room_server&geoFilter=0']);
});

test('#1419 a failed room directory is retried and partial room results are disclosed', async () => {
  const h = harness();
  let roomFails = true;
  const loads = [];
  h.deps.myNodes = { list: () => [{ pubkey: D }] };
  h.deps.fetchAllNodes = async q => {
    loads.push(q);
    if (q.includes('role=room&')) {
      if (roomFails) throw new Error('room directory failed');
      return { nodes: [{ public_key: D, name: 'Room', role: 'room' }], truncated: true };
    }
    return { nodes: [{ public_key: A, name: 'Repeater', role: 'repeater' }] };
  };
  await h.run();
  h.find('prop-an-mine')[0].click(); await flush();
  assert.ok(h.el.textContent.includes('Could not load repeaters and room servers.'));
  eq(h.params().nodes, undefined);
  roomFails = false;
  h.find('prop-an-mine')[0].click(); await flush(); await flush();
  eq(h.params().nodes, D);
  eq(loads.length, 6);
  assert.ok(h.el.textContent.includes('Only part of the repeater and room server directory is loaded.'));
});

test('filtered empty lists preserve the network-wide opening status', async () => {
  const h = harness({ hash: '#/analytics?tab=propagation&nodes=' + F,
    data: resp({ longestLink: null, topEdges: [], suspectEdges: [], persistentEdges: [] }) });
  await h.run();
  eq(h.text('prop-an-status'), ['2 openings in the last 7 days · no long links within 700 km for selected nodes in this window']);
  eq(h.text('prop-an-no-links'), ['No long links for the selected nodes.']);
});

test('picker reports incomplete directory for saved nodes and manual search', async () => {
  const h = harness();
  let saved = B;
  h.deps.myNodes = { list: () => [{ pubkey: saved }] };
  h.deps.fetchAllNodes = async () => ({ nodes: [{ public_key: A, name: 'First', role: 'repeater' }], truncated: true });
  await h.run();
  h.find('prop-an-mine')[0].click(); await flush();
  assert.ok(h.el.textContent.includes('No saved repeaters or room servers found in the loaded directory.'));
  saved = A;
  h.find('prop-an-mine')[0].click(); await flush();
  eq(h.params().nodes, A);
  assert.ok(h.el.textContent.includes('Only part of the repeater and room server directory is loaded.'));
  h.find('prop-an-mine')[0].click(); await flush();
  assert.ok(h.el.textContent.includes('These nodes are already selected.'));
  const search = h.find('prop-an-search')[0];
  search.value = 'missing'; search.fire('input'); await flush();
  assert.ok(h.el.textContent.includes('No matches in the loaded directory.'));
  eq(h.requests.length, 2);
});

test('late window rejection cannot replace a newer sort selection', async () => {
  let rejectOld;
  const h = harness({ answers: {
    '/analytics/propagation?hours=168&sort=km': () => new Promise((_, reject) => { rejectOld = reject; }),
  } });
  await h.run();
  const sort = h.find('prop-an-sort')[0];
  sort.value = 'km'; sort.fire('change'); await flush();
  await h.fireTimer();
  eq(h.requests.length, 2, 'refresh must not displace the pending user request');
  sort.value = 'packets'; sort.fire('change'); await flush();
  rejectOld(new Error('slow old request')); await flush();
  eq(h.find('prop-an-error').length, 0);
  eq(h.find('prop-an-row').length, 2);
  eq(h.params(), { tab: 'propagation' });
});

// #1412 review: links that are not loaded are never shown as an empty list.
const EMPTY = { topEdges: [], suspectEdges: [], persistentEdges: [] };
function noFalseEmpty(h) {
  eq(h.find('prop-an-no-links').length, 0, 'an empty-list sentence without an answer');
  assert.ok(!h.text('prop-an-list-btn').some((t) => /\(0\)/.test(t)), 'a (0) count without an answer: ' + h.text('prop-an-list-btn'));
}

test('a pending sort or repeater change keeps the shown links, their counts and the map, marked busy', async () => {
  const win = '/analytics/propagation?hours=168';
  let finish;
  const pending = () => new Promise((resolve) => { finish = resolve; });
  const h = harness({ answers: { [win + '&sort=km']: pending, [win + '&sort=km&nodes=' + A]: pending, [win + '&sort=km&nodes=' + F]: pending } });
  let saved = A;
  h.deps.myNodes = { list: () => [{ pubkey: saved }] };
  h.deps.fetchAllNodes = async () => ({ nodes: [A, F].map((k) => ({ public_key: k, name: 'N', role: 'repeater' })) });
  await h.run();
  const wrap = h.find('prop-an')[0], map = h.maps[0], cleared = map.cleared;
  const rows = () => h.find('prop-an-row').map((r) => r.getAttribute('data-edge'));
  const kept = () => {
    eq(wrap.getAttribute('aria-busy'), 'true');
    eq(rows(), [A + '-' + B, A + '-' + C]);
    eq(h.text('prop-an-list-btn'), ['Openings (2)', 'Suspect (1)', 'Persistent (1)']);
    eq(map.edges.length, 3);
    noFalseEmpty(h);
  };
  const sort = h.find('prop-an-sort')[0];
  sort.value = 'km'; sort.fire('change'); await flush();
  kept();
  eq(map.cleared, cleared, 'the map was redrawn before the answer');
  // A second change while the first is pending.
  h.find('prop-an-mine')[0].click(); await flush();
  kept();
  // The list and noise controls work on the shown links.
  const pick = (key) => h.find('prop-an-list-btn').find((b) => b.getAttribute('data-list') === key).click();
  pick('persistent');
  eq(rows(), [D + '-' + E]);
  pick('top');
  kept();
  const noise = h.find('prop-an-noise-input')[0];
  noise.checked = true; noise.fire('change');
  eq(rows(), [A + '-' + B]);
  noFalseEmpty(h);
  noise.checked = false; noise.fire('change');
  kept();
  // The answer draws; a real empty one says so.
  finish(resp({ topEdges: [edge(A, C)], suspectEdges: [], persistentEdges: [] })); await flush();
  eq(wrap.getAttribute('aria-busy'), null);
  eq(rows(), [A + '-' + C]);
  eq(map.edges.length, 1);
  saved = F;
  h.find('prop-an-mine')[0].click(); await flush();
  eq(rows(), [A + '-' + C]);
  finish(resp(EMPTY)); await flush();
  eq(h.text('prop-an-no-links'), ['No long links for the selected nodes.']);
  eq(h.text('prop-an-list-btn'), ['Openings (0)', 'Suspect (0)', 'Persistent (0)']);
  eq(map.edges.length, 0);
  // From an empty list the next answer is announced as loading, not as empty.
  h.find('prop-an-chip')[0].click(); await flush();
  eq(h.text('prop-an-links-pending'), ['Loading links…']);
  noFalseEmpty(h);
  finish(resp()); await flush();
  eq(rows().length, 2);
  eq(h.find('prop-an-links-pending').length, 0);
});

test('list and noise clicks during a pending window change work on the shown links', async () => {
  let finish;
  const h = harness({ answers: { '/analytics/propagation?hours=24': () => new Promise((resolve) => { finish = resolve; }) } });
  await h.run();
  h.find('prop-an-win-btn').find((b) => b.getAttribute('data-win') === '24h').click(); await flush();
  h.find('prop-an-list-btn').find((b) => b.getAttribute('data-list') === 'suspect').click();
  eq(h.find('prop-an-row').map((r) => r.getAttribute('data-edge')), [A + '-' + C]);
  noFalseEmpty(h);
  finish(resp(EMPTY)); await flush();
  eq(h.text('prop-an-no-links'), ['No suspect links in this window.']);
});

test('an opening that fails after a sort or repeater change shows no empty list and no zero counts', async () => {
  const win = '/analytics/propagation?hours=168';
  const opening = resp().openings[0], range = P.rangePath(opening);
  let finish;
  const pending = () => new Promise((resolve) => { finish = resolve; });
  const answers = { [range + '&nodes=' + A]: new Error('HTTP 500') };
  const h = harness({ answers });
  h.deps.myNodes = { list: () => [{ pubkey: A }] };
  h.deps.fetchAllNodes = async () => ({ nodes: [{ public_key: A, name: 'N', role: 'repeater' }] });
  await h.run();
  h.find('prop-an-card').find((c) => c.getAttribute('data-open') === P.openingKey(opening)).click(); await flush();
  eq(h.find('prop-an-row').length, 1);
  h.find('prop-an-mine')[0].click(); await flush();
  const failed = () => {
    assert.ok(/^Could not load that opening\.Show/.test(h.text('prop-an-selected')[0]), h.text('prop-an-selected')[0]);
    eq(h.find('prop-an-rows')[0].getAttribute('aria-busy'), null);
    eq(h.find('prop-an-row').length, 0);
    eq(h.text('prop-an-links-pending'), ['The links are not loaded.']);
    eq(h.text('prop-an-list-btn'), ['Openings', 'Suspect', 'Persistent']);
    eq(h.maps[0].edges.length, 0);
    noFalseEmpty(h);
  };
  failed();
  h.find('prop-an-list-btn')[1].click();
  failed();
  h.find('prop-an-list-btn')[0].click();
  // Leaving the failed opening loads the window: said as loading.
  answers[win + '&nodes=' + A] = pending;
  h.find('prop-an-clear')[0].click(); await flush();
  eq(h.text('prop-an-links-pending'), ['Loading links…']);
  eq(h.find('prop-an-selected')[0].hidden, true);
  noFalseEmpty(h);
  finish(resp(EMPTY)); await flush();
  eq(h.text('prop-an-no-links'), ['No long links for the selected nodes.']);
  eq(h.text('prop-an-list-btn'), ['Openings (0)', 'Suspect (0)', 'Persistent (0)']);
});

test('a link picked while a new answer loads is dropped when the answer lacks it', async () => {
  let finish;
  const h = harness({ answers: { '/analytics/propagation?hours=168&sort=km': () => new Promise((resolve) => { finish = resolve; }) } });
  await h.run();
  const sort = h.find('prop-an-sort')[0];
  sort.value = 'km'; sort.fire('change'); await flush();
  h.find('prop-an-show')[0].click();
  eq(h.params().pedge, A + '-' + B);
  finish(resp({ topEdges: [edge(A, C)], suspectEdges: [], persistentEdges: [] })); await flush();
  eq(h.params(), { sort: 'km', tab: 'propagation' });
});

test('render: clicking an opening makes exactly one from/to request and shows its own lists', async () => {
  const h = harness();
  await h.run();
  const r = resp();
  const card = h.find('prop-an-card').find((c) => c.getAttribute('data-open') === P.openingKey(r.openings[0]));
  card.click();
  await flush(); await flush();
  eq(h.requests.slice(1), [P.rangePath(r.openings[0])]);
  assert.ok(/from=\d{4}-\d\d-\d\dT\d\d%3A00%3A00Z&to=/.test(h.requests[1]), h.requests[1]);
  eq(h.params().popen, P.openingKey(r.openings[0]));
  eq(h.find('prop-an-row').map((x) => x.getAttribute('data-edge')), [B + '-' + C]);
  eq(card.getAttribute('aria-pressed'), 'true');
  eq(h.find('prop-an-band-selected').map((b) => b.getAttribute('data-open')), [P.openingKey(r.openings[0])]);
  assert.ok(/Showing the links heard in the opening/.test(h.text('prop-an-selected')[0]));
  // Clicking it again clears the opening without a request.
  card.click();
  await flush();
  eq(h.requests.length, 2);
  eq(h.params().popen, undefined);
  eq(h.find('prop-an-row').length, 2);
});

test('render: a tap on the timeline selects the nearest opening', async () => {
  const h = harness();
  await h.run();
  const svg = h.find('prop-an-svg')[0];
  svg.getBoundingClientRect = () => ({ left: 0, width: 168 });
  svg.fire('click', { target: svg, clientX: 160 });
  await flush(); await flush();
  eq(h.params().popen, P.openingKey(resp().openings[1]));
  eq(h.requests.length, 2);
});

test('render: deep links are restored on a cold load; unknown ones are dropped', async () => {
  const r = resp();
  const key = P.openingKey(r.openings[1]);
  const h = harness({ hash: '#/analytics?tab=propagation&pwin=14d&popen=' + key + '&plist=persistent&pedge=' + B + '-' + C + '&pnoise=hide' });
  await h.run();
  eq(h.requests, ['/analytics/propagation?hours=336', P.rangePath(r.openings[1])]);
  eq(h.params(), { pedge: B + '-' + C, plist: 'persistent', pnoise: 'hide', popen: key, pwin: '14d', tab: 'propagation' });
  eq(h.find('prop-an-win-btn').filter((b) => b.getAttribute('aria-pressed') === 'true').map((b) => b.getAttribute('data-win')), ['14d']);
  eq(h.find('prop-an-noise-input')[0].checked, true);
  eq(h.maps[0].edges.filter((e) => /selected/.test(e.cls)).map((e) => e.key), [B + '-' + C]);
  eq(h.maps[0].focused.slice(-1), [B + '-' + C]);

  const g = harness({ hash: '#/analytics?tab=propagation&popen=2020-01-01T00&pedge=' + F + '-' + E + '&plist=evil' });
  await g.run();
  eq(g.requests, ['/analytics/propagation?hours=168']);
  eq(g.params(), { tab: 'propagation' });
});

test('render: a link from the list or the map is highlighted, and on a phone the map opens', async () => {
  const h = harness({ narrow: true });
  await h.run();
  eq(h.maps.length, 0); // collapsed on a phone: no Leaflet map yet
  eq(h.find('prop-an-map')[0].hidden, true);
  const tog = h.find('prop-an-map-toggle')[0];
  eq([tog.hidden, tog.textContent, tog.getAttribute('aria-expanded')], [false, 'Show map', 'false']);
  const row = h.find('prop-an-row')[0];
  row.find('prop-an-show')[0].click();
  eq(h.params().pedge, A + '-' + B);
  eq(h.params().pmap, '1');
  eq(h.maps.length, 1);
  eq(h.maps[0].edges.filter((e) => /selected/.test(e.cls)).map((e) => e.key), [A + '-' + B]);
  eq(row.classList.contains('selected'), true);
  // The map's own click toggles the highlight off again.
  h.maps[0].edges[0].onClick();
  eq(h.params().pedge, undefined);
  eq(h.maps[0].edges[0].cls, 'prop-an-edge');
  tog.click();
  eq([h.params().pmap, h.find('prop-an-map')[0].hidden], [undefined, true]);
});

test('render: list switch and Hide suspect write the URL and redraw only the list and map', async () => {
  const h = harness();
  await h.run();
  h.find('prop-an-list-btn').find((b) => b.getAttribute('data-list') === 'suspect').click();
  eq(h.params().plist, 'suspect');
  eq(h.find('prop-an-row').map((x) => x.getAttribute('data-edge')), [A + '-' + C]);
  const box = h.find('prop-an-noise-input')[0];
  box.checked = true;
  box.fire('change');
  eq(h.params().pnoise, 'hide');
  eq(h.maps[0].edges.map((e) => e.key), [A + '-' + B, D + '-' + E]);
  h.find('prop-an-list-btn').find((b) => b.getAttribute('data-list') === 'top').click();
  eq(h.find('prop-an-row').map((x) => x.getAttribute('data-edge')), [A + '-' + B]);
  eq(h.requests.length, 1);
});

test('render: changing the window is one request and drops the opening and link', async () => {
  const h = harness({ hash: '#/analytics?tab=propagation&pedge=' + A + '-' + B });
  await h.run();
  eq(h.params().pedge, A + '-' + B);
  h.find('prop-an-win-btn').find((b) => b.getAttribute('data-win') === '24h').click();
  await flush(); await flush();
  eq(h.requests, ['/analytics/propagation?hours=168', '/analytics/propagation?hours=24']);
  eq(h.params(), { pwin: '24h', tab: 'propagation' });
});

test('render: empty state on an instance without long links', async () => {
  const empty = { hours: 168, indexFrom: '2026-12-05T00:00:00Z', rules: RULES, buckets: buckets(168, END_HOUR), openings: [],
    longestLink: null, topEdges: [], suspectEdges: [], persistentEdges: [], withheldEdges: 0, trackedEdges: 0, evictedEdges: 0 };
  const h = harness({ data: empty });
  await h.run();
  eq(h.text('prop-an-status'), ['No openings in the last 7 days · no long links within 700 km in this window']);
  eq(h.text('prop-an-no-openings'), ['No opening periods in this window.']);
  eq(h.text('prop-an-no-links'), ['No long links in this window.']);
  eq(h.find('prop-an-caveat')[0].hidden, false);
  assert.ok(/^History since .*persistent links need 7 days of data$/.test(h.text('prop-an-caveat')[0]));
  eq(h.maps[0].homes, 1);
  eq(h.find('prop-an-bar-lifted').length, 0);
});

test('render: error state with a retry; a failed opening keeps the window lists', async () => {
  const h = harness({ fail: true });
  await h.run();
  eq(h.text('prop-an-error')[0], 'Could not load the propagation data.Try again');
  eq(h.find('prop-an-retry').length, 1);
  eq(h.liveTimers(), 0);
  const r = resp();
  const g = harness({ answers: { [P.rangePath(r.openings[0])]: new Error('HTTP 500') } });
  await g.run();
  g.find('prop-an-card').find((c) => c.getAttribute('data-open') === P.openingKey(r.openings[0])).click();
  await flush(); await flush();
  assert.ok(/Could not load that opening/.test(g.text('prop-an-selected')[0]));
  eq(g.find('prop-an-row').length, 2);
});

test('render: names are text, never markup', async () => {
  const evil = '<img src=x onerror=alert(1)>Evil';
  const h = harness({ data: resp({ topEdges: [edge(A, B, { from: end(A, evil, 55, 9) })], suspectEdges: [], persistentEdges: [] }) });
  await h.run();
  const a = h.find('prop-an-end')[0];
  eq([a.tagName, a.textContent, a.href], ['A', evil, '#/nodes/' + A]);
  eq(a.children.length, 0);
  assert.ok(h.maps[0].edges[0].tooltip.textContent.startsWith(evil + ' ↔ '));
});

test('render: refresh every REFRESH_MS while shown and visible; stops when left or mounted again', async () => {
  const h = harness();
  await h.run();
  await h.fireTimer();
  eq(h.requests.length, 2);
  eq(h.liveTimers(), 1);
  h.doc.visibilityState = 'hidden';
  await h.fireTimer();
  eq(h.requests.length, 2, 'a hidden page made a request');
  eq(h.liveTimers(), 1);
  h.doc.visibilityState = 'visible';
  h.leave();
  await h.fireTimer();
  eq(h.requests.length, 2, 'a left tab made a request');
  eq(h.liveTimers(), 0);
  eq(h.maps[0].destroyed, true);

  // Mounted again: the first mount's timer stops at once.
  const g = harness();
  await g.run();
  const old = g.timers.filter((t) => t.fn).pop();
  await P.render(g.el, (p) => { g.requests.push(p); return Promise.resolve(resp()); }, g.current, g.deps).then(flush);
  const before = g.requests.length;
  old.fn();
  await flush(); await flush();
  eq(g.requests.length, before, 'a stale mount refreshed');
});

test('render: a refresh keeps a selected opening (one window and one from/to request)', async () => {
  const r = resp();
  const h = harness({ hash: '#/analytics?tab=propagation&popen=' + P.openingKey(r.openings[0]) });
  await h.run();
  eq(h.requests.length, 2);
  await h.fireTimer();
  eq(h.requests.slice(2), ['/analytics/propagation?hours=168', P.rangePath(r.openings[0])]);
  eq(h.params().popen, P.openingKey(r.openings[0]));
});

test('a refresh already fetching the window yields to a newly selected opening', async () => {
  const opening = resp().openings[0];
  const key = P.openingKey(opening), range = P.rangePath(opening);
  const win = '/analytics/propagation?hours=168';
  let finishWindow, finishOpening;
  const answers = {};
  const h = harness({ answers });
  await h.run();
  answers[win] = () => new Promise(resolve => { finishWindow = resolve; });
  answers[range] = () => new Promise(resolve => { finishOpening = resolve; });
  await h.fireTimer();
  h.find('prop-an-card').find(c => c.getAttribute('data-open') === key).click();
  await flush();
  const rows = h.find('prop-an-rows')[0];
  eq(rows.getAttribute('aria-busy'), 'true');
  finishWindow(resp());
  await flush();
  eq(h.requests, [win, win, range], 'the refresh started a competing opening request');
  finishOpening(resp({ topEdges: [edge(D, F)] }));
  await flush();
  eq(rows.getAttribute('aria-busy'), null);
  eq(h.find('prop-an-row').map(r => r.getAttribute('data-edge')), [D + '-' + F]);
  delete answers[win];
  delete answers[range];
  await h.fireTimer();
  eq(h.requests.slice(3), [win, range], 'the next refresh ran normally');
});

test('sorting an opening supersedes a pending whole-window sort and releases its busy state', async () => {
  const opening = resp().openings[0], key = P.openingKey(opening), range = P.rangePath(opening);
  const win = '/analytics/propagation?hours=168';
  let finishWindow;
  const answers = { [win + '&sort=km']: () => new Promise(resolve => { finishWindow = resolve; }) };
  const h = harness({ answers });
  await h.run();
  const sort = h.find('prop-an-sort')[0];
  sort.value = 'km'; sort.fire('change'); await flush();
  const wrap = h.find('prop-an')[0];
  eq(wrap.getAttribute('aria-busy'), 'true');
  h.find('prop-an-card').find(c => c.getAttribute('data-open') === key).click();
  await flush();
  sort.value = 'packets'; sort.fire('change'); await flush();
  finishWindow(resp()); await flush();
  eq(h.requests, [win, win + '&sort=km', range + '&sort=km', range]);
  eq(wrap.getAttribute('aria-busy'), null);
  eq(h.find('prop-an-rows')[0].getAttribute('aria-busy'), null);
  eq(h.params().sort, undefined);
  eq(h.params().popen, key);
  await h.fireTimer();
  eq(h.requests.slice(4), [win, range]);
});

test('a previous window’s opening cannot replace a pending new window', async () => {
  const opening = resp().openings[0], key = P.openingKey(opening);
  let finishWindow;
  const h = harness({ answers: {
    '/analytics/propagation?hours=24': () => new Promise(resolve => { finishWindow = resolve; }),
  } });
  await h.run();
  const oldCard = h.find('prop-an-card').find(c => c.getAttribute('data-open') === key);
  h.find('prop-an-win-btn').find(b => b.getAttribute('data-win') === '24h').click();
  eq(oldCard.disabled, true);
  // A queued click on the previous timeline can still arrive.
  h.find('prop-an-svg')[0].fire('click', { target: { getAttribute: () => key } });
  await flush();
  eq(h.requests.length, 2);
  eq(h.params().popen, undefined);
  finishWindow(resp({ openings: [] }));
  await flush();
  eq(h.find('prop-an-card').length, 0);
  eq(h.find('prop-an')[0].getAttribute('aria-busy'), null);
});

test('a pending background opening cannot overwrite a clear or a window change', async () => {
  const opening = resp().openings[0], key = P.openingKey(opening);
  const range = P.rangePath(opening);
  for (const changeWindow of [false, true]) {
    const answers = {};
    let finishOpening;
    const h = harness({ answers, hash: '#/analytics?tab=propagation&popen=' + key });
    await h.run();
    answers[range] = () => new Promise(resolve => { finishOpening = resolve; });
    await h.fireTimer();
    if (changeWindow) h.find('prop-an-win-btn').find(b => b.getAttribute('data-win') === '24h').click();
    else h.find('prop-an-clear')[0].click();
    await flush();
    finishOpening(resp({ topEdges: [edge(D, F)] }));
    await flush();
    eq(h.params().popen, undefined);
    eq(h.find('prop-an-row').map(r => r.getAttribute('data-edge')), [A + '-' + B, A + '-' + C]);
    eq(h.find('prop-an-rows')[0].getAttribute('aria-busy'), null);
    const before = h.requests.length;
    await h.fireTimer();
    eq(h.requests.slice(before), ['/analytics/propagation?hours=' + (changeWindow ? 24 : 168)]);
  }
});

test('render: a refresh keeps the user\'s pan and zoom; only a selection moves the map (#1202 N3)', async () => {
  const h = harness({ hash: '#/analytics?tab=propagation&pedge=' + A + '-' + B });
  await h.run();
  const m = h.maps[0];
  eq(m.focused, [A + '-' + B]);
  const fits = m.fits, cleared = m.cleared;
  await h.fireTimer();
  assert.ok(m.cleared > cleared, 'the refresh did not redraw the layers');
  eq(m.focused, [A + '-' + B], 'a refresh re-focused the selected link');
  eq(m.fits, fits, 'a refresh re-fitted the map');
  eq(m.homes, 0);
  h.find('prop-an-row').find((r) => r.getAttribute('data-edge') === A + '-' + C).find('prop-an-show')[0].click();
  eq(m.focused, [A + '-' + B, A + '-' + C], 'an explicit selection did not focus');
});

test('render: Hide suspect clears a selected suspect link (#1202 N1)', async () => {
  const h = harness();
  await h.run();
  h.find('prop-an-row').find((r) => r.getAttribute('data-edge') === A + '-' + C).find('prop-an-show')[0].click();
  eq(h.params().pedge, A + '-' + C);
  const box = h.find('prop-an-noise-input')[0];
  box.checked = true;
  box.fire('change');
  eq(h.params().pnoise, 'hide');
  eq(h.params().pedge, undefined, 'the suspect link stayed selected');
  eq(h.maps[0].edges.some((e) => /selected/.test(e.cls)), false);
});

test('render: a link both persistent and suspect stays selected and on the map under Hide suspect (#1202 N2)', async () => {
  const both = edge(D, E, { persistent: true, suspect: true, km: 250 });
  const data = resp({ topEdges: [edge(A, B, { km: 455 }), both], suspectEdges: [both], persistentEdges: [both] });
  const h = harness({ data, hash: '#/analytics?tab=propagation&pnoise=hide&pedge=' + D + '-' + E });
  await h.run();
  eq(h.maps[0].edges.map((e) => e.key), [A + '-' + B, D + '-' + E]);
  eq(h.params().pedge, D + '-' + E);
  eq(h.find('prop-an-row').map((x) => x.getAttribute('data-edge')), [A + '-' + B]);
  // Ticking it off and on again keeps the selection too.
  const box = h.find('prop-an-noise-input')[0];
  box.checked = false; box.fire('change');
  box.checked = true; box.fire('change');
  eq(h.params().pedge, D + '-' + E);
});

test('render: a refresh that drops the selected opening clears it and shows the window lists (#1202 N4)', async () => {
  const r = resp();
  const key = P.openingKey(r.openings[0]);
  let calls = 0;
  const win = '/analytics/propagation?hours=168';
  const h = harness({ hash: '#/analytics?tab=propagation&popen=' + key, answers: {
    [win]: () => (++calls === 1 ? resp() : resp({ openings: [r.openings[1]] })),
  } });
  await h.run();
  eq(h.params().popen, key);
  const before = h.requests.length;
  await h.fireTimer();
  eq(h.requests.slice(before), [win], 'a range request for a vanished opening');
  eq(h.params().popen, undefined, 'the vanished opening stayed in the URL');
  eq(h.find('prop-an-row').map((x) => x.getAttribute('data-edge')), [A + '-' + B, A + '-' + C]);
  eq(h.find('prop-an-card').filter((c) => c.classList.contains('selected')).length, 0);
});

test('render: the map toggle follows a rotation across the phone breakpoint (#1202 N6)', async () => {
  const h = harness({ narrow: true });
  await h.run();
  const q = Object.keys(h.watchers).find((k) => /max-width/.test(k));
  assert.ok(q, 'no listener on the narrow query');
  eq(h.maps.length, 0);
  h.watchers[q](false); // rotated wide
  eq(h.find('prop-an-map-toggle')[0].hidden, true);
  eq(h.find('prop-an-map')[0].hidden, false);
  eq(h.maps.length, 1);
  h.watchers[q](true); // and back
  const tog = h.find('prop-an-map-toggle')[0];
  eq([tog.hidden, tog.textContent, h.find('prop-an-map')[0].hidden], [false, 'Show map', true]);
  // Left the tab: the next event drops the listeners.
  h.leave();
  h.watchers[q](false);
  assert.ok(h.unwatched.length >= 2, 'listeners not removed');
});

// ── 11. the 30-day window and the history walk (#1258) ──
test('30d: a deep link and its request; offered windows follow rules.maxHours', () => {
  eq(P.parseView({ pwin: '30d' }).win, '30d');
  eq(P.requestPath({ win: '30d' }), '/analytics/propagation?hours=720');
  const keys = (r) => P.offeredWindows(r).map((w) => w.key);
  eq(keys(resp({ rules: Object.assign({}, RULES, { maxHours: 720 }) })), ['24h', '72h', '7d', '14d', '30d']);
  eq(keys(resp({ rules: Object.assign({}, RULES, { maxHours: 744 }) })), ['24h', '72h', '7d', '14d', '30d']);
  eq(keys(resp({ rules: Object.assign({}, RULES, { maxHours: 336 }) })), ['24h', '72h', '7d', '14d']);
  eq(keys(resp()), ['24h', '72h', '7d', '14d'], 'a server without maxHours serves 14 days');
  eq(keys(null), ['24h', '72h', '7d', '14d']);
});

test('statusText / indexCaveat: "Loading history… (N of D days)" while the server walks its history', () => {
  const loading = resp({ history: { loading: true, daysLoaded: 3, days: 30 }, indexFrom: '2026-12-04T05:00:00Z' });
  eq(P.historyLoading(loading), true);
  eq(P.statusText(loading, '30d'), 'Loading history… (3 of 30 days)');
  eq(P.statusText(resp({ history: { loading: true, daysLoaded: 0, days: 1 } }), '7d'), 'Loading history… (0 of 1 day)');
  eq(P.indexCaveat(loading, NOW, null), '', 'no caveat while loading: the status says it');
  const done = resp({ history: { loading: false, daysLoaded: 30, days: 30 } });
  eq(P.historyLoading(done), false);
  eq(P.statusText(done, '7d'), '2 openings in the last 7 days · longest link within 700 km: 455 km');
  eq(P.historyLoading(resp({ history: { loading: 'yes' } })), false);
});

test('render: while loading, the status says so and refreshes every LOADING_REFRESH_MS past the cache; then REFRESH_MS', async () => {
  const rules = Object.assign({}, RULES, { maxHours: 720 });
  let n = 0;
  const h = harness({ answers: { '/analytics/propagation?hours=168': () => resp({ rules, history: { loading: ++n < 3, daysLoaded: 4 * n, days: 30 } }) } });
  await h.run();
  eq(h.text('prop-an-status'), ['Loading history… (4 of 30 days)']);
  eq(h.find('prop-an-caveat')[0].hidden, true);
  eq(h.find('prop-an-win-btn').filter((b) => !b.hidden).map((b) => b.getAttribute('data-win')), ['24h', '72h', '7d', '14d', '30d']);
  eq(h.timers.filter((t) => t.fn).map((t) => t.ms), [P.LOADING_REFRESH_MS]);
  assert.ok(P.LOADING_REFRESH_MS < P.REFRESH_MS);
  eq(h.opts[0].bust, undefined, 'the first request may come from the cache');
  await h.fireTimer();
  eq(h.text('prop-an-status'), ['Loading history… (8 of 30 days)']);
  eq(h.opts[1].bust, true, 'a refresh while loading skips the cache');
  eq(h.timers.filter((t) => t.fn).map((t) => t.ms), [P.LOADING_REFRESH_MS]);
  await h.fireTimer();
  eq(h.text('prop-an-status'), ['2 openings in the last 7 days · longest link within 700 km: 455 km']);
  eq(h.timers.filter((t) => t.fn).map((t) => t.ms), [P.REFRESH_MS]);
  await h.fireTimer();
  eq(h.opts[3].bust, undefined, 'once loaded, refreshes use the cache again');
});

test('render: a server with a 14-day maximum offers no 30-day window; a deep link to it keeps its button', async () => {
  const rules = Object.assign({}, RULES, { maxHours: 336 });
  const h = harness({ data: resp({ rules }) });
  await h.run();
  eq(h.find('prop-an-win-btn').filter((b) => !b.hidden).map((b) => b.getAttribute('data-win')), ['24h', '72h', '7d', '14d']);
  const g = harness({ hash: '#/analytics?tab=propagation&pwin=30d', data: resp({ rules }) });
  await g.run();
  eq(g.requests, ['/analytics/propagation?hours=720']);
  eq(g.find('prop-an-win-btn').filter((b) => !b.hidden).map((b) => b.getAttribute('data-win')), ['24h', '72h', '7d', '14d', '30d']);
});

test('edgeIndex: one key -> edge map, the same edges as mergeEdges (#1202 N5)', () => {
  const r = resp();
  const idx = P.edgeIndex(r);
  eq(Object.keys(idx), P.mergeEdges(r).map(P.edgeKey));
  eq(idx[A + '-' + B].km, 455);
  assert.ok(!/findEdge\(d, k\)/.test(SRC), 'markSelectedEdge still calls findEdge per layer');
});

// ── 10. wiring, colours, hygiene ──
test('analytics.js: tab button, render case, URL keys, no reload on filter changes, no theme redraw', () => {
  const a = fs.readFileSync(path.join(__dirname, 'public/analytics.js'), 'utf8');
  assert.ok(/<button class="tab-btn" data-tab="propagation">Propagation<\/button>/.test(a));
  assert.ok(/case 'propagation': if \(window\.AnalyticsPropagation\) await AnalyticsPropagation\.render\(el, api, function \(\) \{ return _currentTab === 'propagation'; \}\); break;/.test(a));
  const m = a.match(/'propagation': \[([^\]]*)\]/);
  assert.ok(m, 'no TAB_URL_PARAMS entry');
  eq(m[1].split(',').map((s) => s.trim().replace(/'/g, '')), P.URL_PARAMS.slice());
  assert.ok(/_currentTab !== 'dagi-areas' && _currentTab !== 'propagation'\) renderTab/.test(a), 'filter change re-renders the tab');
  assert.ok(/if \(_currentTab === 'propagation'\) return;/.test(a), 'theme-refresh redraws the tab');
  assert.ok(!/'propagation'/.test(a.slice(a.indexOf('var AREA_FILTER_TABS'), a.indexOf(';', a.indexOf('var AREA_FILTER_TABS')))), 'the Area filter applies');
  const html = fs.readFileSync(path.join(__dirname, 'public/index.html'), 'utf8');
  const i = html.indexOf('<script src="analytics-propagation.js?v=__BUST__"');
  assert.ok(i > 0 && i < html.indexOf('<script src="analytics.js?v=__BUST__"'), 'script tag missing or after analytics.js');
  assert.ok(JSON.parse(fs.readFileSync(path.join(__dirname, '.eslintrc.json'), 'utf8')).globals.AnalyticsPropagation === 'readonly');
});

test('module: no HTML strings, no literal colours, no per-edge or per-node requests', () => {
  const code = SRC.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
  assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML|document\.write/.test(code), 'an HTML sink');
  assert.ok(!/#[0-9a-fA-F]{3,8}\b|rgba?\(/.test(code), 'a literal colour');
  eq((code.match(/fetchJSON\(/g) || []).length, 3, 'window, opening range and whole-window summary fetch call sites');
  assert.ok(!/\/api\/nodes|\/nodes\/' \+|fetch\(/.test(code.replace(/'#\/nodes\/' \+ key/, '')), 'a node request');
});

const TOKENS = { propLifted: '--prop-lifted', propEdge: '--prop-edge', propEdgeSuspect: '--prop-edge-suspect',
  propEdgePersistent: '--prop-edge-persistent', propEdgeSelected: '--prop-edge-selected' };
function block(sel) {
  const i = CSS.indexOf(sel);
  assert.ok(i >= 0, sel + ' missing');
  let depth = 0;
  const j = CSS.indexOf('{', i);
  for (let k = j; k < CSS.length; k++) {
    if (CSS[k] === '{') depth++;
    else if (CSS[k] === '}' && --depth === 0) return CSS.slice(j, k);
  }
  return '';
}

test('style.css: each --prop-* token once in :root and the same in both dark blocks; the tab CSS uses only tokens', () => {
  const light = CSS.slice(0, CSS.indexOf('@media (prefers-color-scheme: dark)'));
  const darkMedia = block('@media (prefers-color-scheme: dark)');
  const darkAttr = block('\n[data-theme="dark"] {');
  Object.values(TOKENS).forEach((v) => {
    assert.strictEqual((light.match(new RegExp('^\\s*' + v + ':', 'gm')) || []).length, 1, v + ' not once in :root');
    const re = new RegExp('^\\s*' + v + ': (#[0-9a-f]{6});', 'm');
    const a = darkMedia.match(re), b = darkAttr.match(re);
    assert.ok(a && b, v + ' missing in a dark block');
    assert.strictEqual(a[1], b[1], v + ': the dark blocks differ');
  });
  const start = CSS.indexOf('/* ── #1111 M2b — Analytics Propagation tab');
  const stop = CSS.indexOf('/* end #1111 M2b */');
  assert.ok(start > 0 && stop > start);
  const blk = CSS.slice(start, stop).replace(/\/\*[\s\S]*?\*\//g, '');
  assert.ok(!/#[0-9a-fA-F]{3,8}\b|rgba?\(/.test(blk), 'a literal colour in the tab CSS');
  Object.values(TOKENS).forEach((v) => assert.ok(blk.includes('var(' + v + ')'), v + ' unused'));
  assert.ok(/\.prop-an-map \{ height: 260px; \}/.test(blk), 'phone map height');
});

test('customizer: --prop-* mapped, labelled, outside preset detection, applied per mode', () => {
  const src = fs.readFileSync(path.join(__dirname, 'public/customize-v2.js'), 'utf8');
  const { api } = loadCustomizer({});
  Object.keys(TOKENS).forEach((k) => eq(api.THEME_CSS_MAP[k], TOKENS[k], k));
  eq(JSON.parse(JSON.stringify(api.PROP_COLOR_KEYS)), Object.keys(TOKENS));
  Object.keys(TOKENS).forEach((k) => assert.ok((src.match(new RegExp('\\b' + k + ': \'', 'g')) || []).length >= 3, k + ' lacks a label or description'));
  assert.ok(/class="cust-prop-colors"/.test(src), 'no Theme tab group');
  const detect = src.slice(src.indexOf('var THEME_COLOR_KEYS = Object.keys(THEME_CSS_MAP)'), src.indexOf('// ── Brand logo swap helper'));
  assert.ok(/PROP_COLOR_KEYS\.indexOf\(k\) === -1/.test(detect), 'the tokens are in preset detection');
  const light = loadCustomizer({});
  light.api.init({});
  light.api.writeOverrides({ theme: { propLifted: '#112233' }, themeDark: { propLifted: '#445566' } });
  light.api.applyCSS(light.api.computeEffective({}, light.api.readOverrides()), light.api.readOverrides());
  eq(light.rootStyle._props['--prop-lifted'], '#112233');
  const dark = loadCustomizer({ theme: 'dark' });
  dark.api.init({});
  dark.api.writeOverrides({ theme: { propEdgeSelected: '#112233' }, themeDark: { propEdgeSelected: '#445566' } });
  dark.api.applyCSS(dark.api.computeEffective({}, dark.api.readOverrides()), dark.api.readOverrides());
  eq(dark.rootStyle._props['--prop-edge-selected'], '#445566');
});

(async () => {
  console.log('\n=== #1111 M2b Propagation tab ===');
  for (const [name, fn] of queue) {
    try { await fn(); passed++; console.log('  ✓ ' + name); }
    catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.stack || e)); }
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
