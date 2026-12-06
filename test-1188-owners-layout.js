#!/usr/bin/env node
/* #1188 — the Owners tab redesign: unit tests for the pure view models of
 * public/analytics-owners.js, the real production file loaded into a vm
 * context (a tiny fake document for the DOM helpers; no copies of the code
 * under test).
 *
 * M1 (trends):
 *   1. the y-axis: every chart starts at 0, the top is a multiple of a
 *      1/2/5 × 10ⁿ step (at most 100 for a share), and the two labels come
 *      from the drawn range and never read the same (the 0.317 % / 0.313 %
 *      staging case printed "0.3%" twice);
 *   2. the trim: a chart starts on the day before its first non-zero value;
 *   3. the gate: a chart is drawn from 7 days with a value (2 on the admin
 *      summary), otherwise it is one line of a note;
 *   4. the oopen deep-link key (known keys only).
 * M2 (order, folds, summary, owner list first):
 *   5. the section order, the summary cards (coverage with 0 active), the
 *      owner rows' cap (5 / 6 / 7 nodes), the station data hint and note
 *      (singular and plural), and no "Account names are never shown".
 * M3 (coverage):
 *   6. areaRowsView: every order and its ties, the areas without an owner
 *      only behind showEmpty (no active nodes last), an unknown layer or
 *      order, the map link, the bar cap and oasort / oempty.
 *
 * Usage: node test-1188-owners-layout.js
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.stack || e)); }
}
function eq(a, b, m) { const x = JSON.stringify(a), y = JSON.stringify(b); assert.ok(x === y, (m ? m + ': ' : '') + x + ' !== ' + y); }

function load(file) {
  const ctx = { console, Math, JSON, Object, Array, String, Number, isFinite, encodeURIComponent, decodeURIComponent, Date, location: { hash: '' } };
  ctx.window = ctx;
  vm.createContext(ctx);
  const p = path.join(__dirname, 'public', file);
  vm.runInContext(fs.readFileSync(p, 'utf8'), ctx, { filename: p });
  return ctx;
}
const AO = load('analytics-owners.js').AnalyticsOwners;
const plain = (x) => JSON.parse(JSON.stringify(x));
const hex = (i) => i.toString(16).padStart(2, '0').repeat(32);

const DAY = 86400000;
const iso = (ms) => new Date(ms).toISOString().slice(0, 10);
const START = Date.UTC(2026, 10, 1);
// pts: one point per value; a value is a number (links), null, or an object
// of extra keys. Days run from START, one per index; skip leaves a day out.
function pts(values, skip) {
  const out = [];
  values.forEach((v, i) => {
    if (skip && skip.includes(i)) return;
    const p = { day: iso(START + i * DAY), source: 'snapshot', links: null, verifiedLinks: null, selfReportedLinks: null, owners: null, linkEdits: null, advertEdits: null, coverage: null };
    if (typeof v === 'number') Object.assign(p, { links: v, verifiedLinks: v, selfReportedLinks: 0, owners: v });
    else if (v && typeof v === 'object') Object.assign(p, v);
    out.push(p);
  });
  return out;
}
const cov = (owned, active) => ({ coverage: { activeRepeaters: active, ownedActiveRepeaters: owned, activeRooms: 0, ownedActiveRooms: 0 } });

console.log('\n=== #1188 owners tab layout (unit) ===');

// ── M1.1 The y-axis ──────────────────────────────────────────────────────
// Red before the fix: on master the labels were the data's min and max at
// one decimal, so 4 of 1,260 (0.317 %) and 4 of 1,279 (0.313 %) both printed
// "0.3%" while the line ran from the top of the box to the bottom.
test('y-axis: 0.317 % and 0.313 % give "0%" and "0.4%", never the same label twice', () => {
  const v = AO.trendView({ points: pts([cov(4, 1260), cov(4, 1279)]) });
  const c = AO.trendCharts(v, 300, 100).find((x) => x.key === 'coverage');
  eq([c.yMinText, c.yMaxText], ['0%', '0.4%']);
  assert.notStrictEqual(c.yMinText, c.yMaxText);
});

test('y-axis: 1 of 2,400 (0.042 %) labels its top "0.06%" exactly, not "0.1%"', () => {
  const v = AO.trendView({ points: pts([cov(1, 2500), cov(1, 2400)]) });
  const c = AO.trendCharts(v, 300, 100).find((x) => x.key === 'coverage');
  eq([c.yMinText, c.yMaxText], ['0%', '0.06%']);
});

test('niceTop: a multiple of a 1/2/5 × 10ⁿ step, at most twice the max; a share stops at 100', () => {
  eq([0.317, 0.4, 0.21, 1, 3, 6, 7, 9, 13, 45, 68.2, 99, 100, 250, 1234].map((m) => AO.niceTop(m, '')),
    [0.4, 0.4, 0.4, 1, 4, 10, 10, 10, 20, 60, 100, 100, 100, 400, 2000]);
  eq(AO.niceTop(68.2, '%'), 100);
  eq(AO.niceTop(99.5, '%'), 100, 'a share never goes past 100');
  eq(AO.niceTop(250, '%'), 100);
  for (const bad of [0, -3, null, NaN, 'x', undefined]) eq(AO.niceTop(bad, ''), 1, String(bad));
  for (let m = 0.001; m < 5000; m *= 1.37) {
    const t = AO.niceTop(m, '');
    assert.ok(t >= m && t <= 2 * m + 1e-12, m + ' → ' + t);
  }
});

test('axisLabels: the fewest decimals (at most 2) at which bottom and top differ', () => {
  eq(plain(AO.axisLabels(0, 0.4, '%')), { min: '0%', max: '0.4%' });
  eq(plain(AO.axisLabels(0, 100, '%')), { min: '0%', max: '100%' });
  eq(plain(AO.axisLabels(0, 0.05, '%')), { min: '0%', max: '0.05%' });
  eq(plain(AO.axisLabels(0, 10, '')), { min: '0', max: '10' });
  eq(plain(AO.axisLabels(0, 1, '')), { min: '0', max: '1' });
  eq(plain(AO.axisLabels(0, 0.004, '%')), { min: '0%', max: '0.004%' }, 'too small for 2 decimals');
  eq(plain(AO.axisLabels(0, 0.04, '%')), { min: '0%', max: '0.04%' }, 'never rounded to one decimal');
  for (const hi of [0.002, 0.004, 0.01, 0.04, 0.1, 0.2, 0.4, 1, 2, 5, 40, 100]) {
    const l = AO.axisLabels(0, hi, '%');
    assert.notStrictEqual(l.min, l.max, String(hi));
  }
});

test('chartModel: y starts at 0 and the top is the nice top, whatever the data', () => {
  const s = (vals) => vals.map((v, i) => ({ t: i, day: 'd' + i, v }));
  const m = AO.chartModel([[s([0.317, 0.313])]], 300, 100, { unit: '%' });
  eq([m.yMin, m.yMax], [0, 0.4]);
  eq(plain(m.paths), [['M0 20.8 L300 21.8']], 'near the top, almost flat (was top to bottom)');
  const big = AO.chartModel([[s([50, 68.2])]], 300, 100, { unit: '%' });
  eq([big.yMin, big.yMax], [0, 100]);
  const cnt = AO.chartModel([[s([5, 6])]], 300, 100);
  eq([cnt.yMin, cnt.yMax], [0, 10]);
});

// ── M1.2 The trim ────────────────────────────────────────────────────────
test('trimPoints: starts on the day before the first non-zero value', () => {
  const v = AO.trendView({ points: pts([0, 0, 0, 0, 2, 3, 0, 4]) });
  const t = AO.trimPoints(v.points, ['verifiedLinks', 'owners']);
  eq(t.map((p) => p.day), v.points.slice(3).map((p) => p.day));
  eq(t.map((p) => p.links), [0, 2, 3, 0, 4], 'a zero after the start stays');
  eq(AO.trimPoints(AO.trendView({ points: pts([5, 6]) }).points, ['links']).length, 2, 'no day before the first');
  eq(AO.trimPoints(AO.trendView({ points: pts([0, 0]) }).points, ['links']), [], 'nothing non-zero');
  eq(AO.trimPoints(null, ['links']), []);
  // The day before is missing (a gap): start on the first non-zero day.
  const g = AO.trendView({ points: pts([0, 0, 0, 7, 8], [2]) });
  eq(AO.trimPoints(g.points, ['links']).map((p) => p.links), [7, 8]);
});

test('trendCharts: each chart draws its trimmed range (x labels from the first non-zero day before)', () => {
  const vals = [];
  for (let i = 0; i < 20; i++) vals.push(i < 12 ? 0 : i);
  const v = AO.trendView({ points: pts(vals) });
  const c = AO.trendCharts(v, 300, 100).find((x) => x.key === 'links');
  eq([c.model.xFirst, c.model.xLast], [iso(START + 11 * DAY), iso(START + 19 * DAY)]);
});

// ── M1.3 The gate ────────────────────────────────────────────────────────
const gateOf = (g, k) => plain(g).find((x) => x.key === k);
test('trendGate: 6 days is a note, 7 and 8 are charts (public)', () => {
  // n days of links after 3 days of 0: the day before the first link (a 0)
  // is drawn as the anchor but is not a day with data, so there are n.
  for (const [n, show] of [[6, false], [7, true], [8, true]]) {
    const vals = [0, 0, 0];
    for (let i = 0; i < n; i++) vals.push(i + 1);
    const g = gateOf(AO.trendGate(AO.trendView({ points: pts(vals) })), 'links');
    eq([g.show, g.days, g.since, g.min], [show, n, iso(START + 3 * DAY), 7], n + ' days of links');
  }
  const six = [0, 1, 2, 3, 4, 5, 6];
  eq(gateOf(AO.trendGate(AO.trendView({ points: pts(six) })), 'links').show, false, '6 days with a value after a 0 anchor');
  eq(gateOf(AO.trendGate(AO.trendView({ points: pts(six.concat([7])) })), 'links').show, true, '7 days with a value');
  eq(AO.TREND_MIN_DAYS, 7);
  eq(AO.TREND_ADMIN_MIN_DAYS, 2);
});

test('trendGate: the launch shape (180 rebuilt days, links on the last 3) is 3 days since the first link (#1192 F1)', () => {
  const vals = [];
  for (let i = 0; i < 180; i++) vals.push(i < 177 ? 0 : 10 + i);
  const g = gateOf(AO.trendGate(AO.trendView({ points: pts(vals) })), 'links');
  eq([g.show, g.days, g.since], [false, 3, iso(START + 177 * DAY)]);
  const note = AO.trendGateNote([g]);
  assert.ok(note.includes('Links: 3 days so far (since ' + iso(START + 177 * DAY) + ').'), note);
  // 6 days of links after 174 rebuilt zeros: still a note.
  const six = [];
  for (let i = 0; i < 180; i++) six.push(i < 174 ? 0 : 1);
  eq(gateOf(AO.trendGate(AO.trendView({ points: pts(six) })), 'links').show, false, '6 non-zero days after rebuilt zeros');
});

test('trendGate: a 0 after the first link is a day with a value (#1192 F8)', () => {
  const g = gateOf(AO.trendGate(AO.trendView({ points: pts([0, 0, 2, 0, 3]) })), 'links');
  eq([g.days, g.since], [3, iso(START + 2 * DAY)]);
  // Station edits on one day, then 6 quiet days: 7 days with a value, a chart.
  const e = (n) => ({ links: 1, verifiedLinks: 1, owners: 1, linkEdits: n, advertEdits: 0 });
  const ed = gateOf(AO.trendGate(AO.trendView({ points: pts([e(0), e(0), e(4), e(0), e(0), e(0), e(0), e(0), e(0)]) })), 'edits');
  eq([ed.show, ed.days, ed.since], [true, 7, iso(START + 2 * DAY)]);
  // 5 quiet days after it: 6, still a note.
  const ed6 = gateOf(AO.trendGate(AO.trendView({ points: pts([e(0), e(4), e(0), e(0), e(0), e(0), e(0)]) })), 'edits');
  eq([ed6.show, ed6.days], [false, 6]);
});

test('trendGate: the 0 anchor before the first link is drawn but not counted (#1192 F1)', () => {
  const v = AO.trendView({ points: pts([0, 0, 2, 3]) });
  eq(AO.trimPoints(v.points, ['links']).map((p) => p.links), [0, 2, 3], 'the anchor is drawn');
  const g = gateOf(AO.trendGate(v), 'links');
  eq([g.days, g.since], [2, iso(START + 2 * DAY)]);
  // Nothing non-zero: no days, even with zeros.
  eq(gateOf(AO.trendGate(AO.trendView({ points: pts([0, 0, 0]) })), 'links').days, 0);
});

test('trendGate: a missing day and a null value are not days with a value', () => {
  // 8 days, one left out and one null: 6 days with a value.
  const vals = [1, 2, 3, null, 5, 6, 7, 8];
  const g = gateOf(AO.trendGate(AO.trendView({ points: pts(vals, [6]) })), 'links');
  eq([g.days, g.show], [6, false]);
});

test('trendGate: coverage counts its snapshot days only; the note says so', () => {
  const vals = [];
  for (let i = 0; i < 10; i++) vals.push(i < 8 ? i + 1 : Object.assign({ links: 9, verifiedLinks: 9, owners: 9 }, cov(4, 1260 + i)));
  const v = AO.trendView({ points: pts(vals) });
  const g = AO.trendGate(v);
  eq(gateOf(g, 'coverage'), { key: 'coverage', label: 'Coverage', snapshots: true, show: false, days: 2, since: iso(START + 8 * DAY), min: 7 });
  eq(gateOf(g, 'links').show, true);
  eq(gateOf(g, 'edits'), { key: 'edits', label: 'Station edits', snapshots: false, show: false, days: 0, since: '', min: 7 });
  eq(AO.trendGateNote(g), 'A chart appears once it has 7 days of data. Coverage: 2 daily snapshots so far. Station edits: no data yet.');
});

test('trendGateNote: the staging case, singular and plural, nothing when every chart is drawn', () => {
  const g = [
    { key: 'links', label: 'Links', snapshots: false, show: false, days: 3, since: '2026-12-02', min: 7 },
    { key: 'coverage', label: 'Coverage', snapshots: true, show: false, days: 1, since: '2026-12-04', min: 7 },
    { key: 'edits', label: 'Station edits', snapshots: false, show: false, days: 1, since: '2026-12-04', min: 7 },
  ];
  eq(AO.trendGateNote(g), 'A chart appears once it has 7 days of data. Links: 3 days so far (since 2026-12-02). Coverage: 1 daily snapshot so far. Station edits: 1 day so far (since 2026-12-04).');
  eq(AO.trendGateNote([{ show: true }, { show: true }]), '');
  eq(AO.trendGateNote(null), '');
});

test('trendGate: the admin summary draws from 2 days; opts.minDays wins', () => {
  const v = AO.trendView({ points: pts([0, 1, 2].map((n) => Object.assign({ links: n, verifiedLinks: n, owners: n, accounts: n + 3 }))) }, { admin: true });
  const g = AO.trendGate(v);
  eq(g.map((x) => x.key), ['links', 'coverage', 'edits', 'admin']);
  eq(gateOf(g, 'links').show, true, '3 days on the admin summary');
  eq(gateOf(g, 'admin').days, 3);
  eq(gateOf(g, 'admin').min, 2);
  eq(gateOf(AO.trendGate(v, { minDays: 4 }), 'links').show, false);
  const one = AO.trendView({ points: pts([{ links: 1, verifiedLinks: 1, owners: 1 }]) }, { admin: true });
  eq(gateOf(AO.trendGate(one), 'links').show, false, 'one day is not enough even there');
});

// ── M1.4 oopen ───────────────────────────────────────────────────────────
test('oopen: known keys only, each once, in page order; left out when nothing is open', () => {
  eq(plain(AO.OPEN_KEYS), ['areas', 'station', 'trends', 'details']);
  eq(plain(AO.parseOpen('trends')), ['trends']);
  eq(plain(AO.parseOpen('trends,trends,bogus,')), ['trends']);
  eq(plain(AO.parseOpen('details,trends,station,areas')), ['areas', 'station', 'trends', 'details'], 'page order');
  eq(plain(AO.parseOpen('"><img>')), []);
  eq(plain(AO.parseOpen(undefined)), []);
  eq(plain(AO.parseView({ oopen: 'nope,trends' }).open), ['trends']);
  eq(AO.viewParams({ layer: 'kommune', sort: 'nodes', page: 1, open: [] }).oopen, '');
  eq(AO.viewParams({ layer: 'kommune', sort: 'nodes', page: 1, open: ['bogus', 'trends'] }).oopen, 'trends');
});

// ── M2.5 Order, summary, cap, copy ──────────────────────────────────────
test('sectionOrder: summary, the owner list, coverage, then the folded sections', () => {
  eq(plain(AO.sectionOrder()), ['summary', 'owners', 'coverage', 'completeness', 'trends', 'details']);
  const a = AO.sectionOrder();
  a.push('x');
  eq(AO.sectionOrder().length, 6, 'a copy');
});

test('summaryView: owners, listed owners, nodes with an owner, coverage with its meter', () => {
  const v = AO.summaryView({ totals: { owners: 4, linkedNodes: 15, links: 15, publicOwners: 3 },
    coverage: { overall: { activeRepeaters: 1344, ownedActiveRepeaters: 15, activeRooms: 68, ownedActiveRooms: 0 } } });
  eq(plain(v).map((c) => [c.key, c.value, c.label]), [['owners', '4', 'Owners'], ['publicOwners', '3', 'Listed owners'], ['linkedNodes', '15', 'Nodes with an owner'], ['coverage', '1%', 'Coverage']]);
  eq(v[3].hint, '15 of 1412 active');
  assert.ok(Math.abs(v[3].meter - 15 / 1412) < 1e-12, String(v[3].meter));
  const none = AO.summaryView({});
  eq(plain(none).map((c) => c.value), ['0', '0', '0', '—'], 'no active nodes is no share');
  eq([none[3].hint, none[3].meter], ['no active nodes', 0]);
  const few = AO.summaryView({ coverage: { overall: { activeRepeaters: 1000, ownedActiveRepeaters: 1 } } });
  eq(few[3].value, '<1%', 'a part is never 0 %');
  const all = AO.summaryView({ coverage: { overall: { activeRepeaters: 3, ownedActiveRepeaters: 9 } } });
  eq([all[3].value, all[3].meter], ['100%', 1], 'the meter never passes the end');
});

test('ownerRowsView: 5 and 6 nodes are shown whole, 7 shows 5 and hides 2', () => {
  const nodes = (n) => Array.from({ length: n }, (_, i) => ({ pubkey: hex(i), name: 'N' + i, role: 'repeater', tier: 'verified' }));
  const rows = AO.ownerRowsView([5, 6, 7, 9].map((n) => ({ name: 'O' + n, nodeCount: n, nodes: nodes(n) })));
  eq(rows.map((r) => [r.nodes.length, r.shown, r.hiddenCount]), [[5, 5, 0], [6, 6, 0], [7, 5, 2], [9, 5, 4]]);
  eq(AO.OWNER_NODES_CAP, 5);
  eq(AO.ownerRowsView([{ name: 'X', nodeCount: 1, nodes: nodes(1) }])[0].countText, '1 node');
  eq(AO.ownerRowsView([{ name: 'X', nodes: [] }])[0].hiddenCount, 0);
});

test('plural, the station data hint and note: singular and plural right', () => {
  eq([AO.plural(1, 'node', 'nodes'), AO.plural(0, 'node', 'nodes'), AO.plural(2, 'node', 'nodes')], ['1 node', '0 nodes', '2 nodes']);
  const one = AO.completenessView({ ownedNodes: 15, withStation: 12, approvedPhotos: 1, unownedWithStation: 1, directionalAntennas: 0 });
  eq(one.hint, '12 of 15 owned nodes have some (80%)');
  eq(one.note, 'Direction: no directional antennas yet. 1 approved photo in all. 1 repeater or room server without an owner has station data too.');
  const many = AO.completenessView({ ownedNodes: 1, withStation: 1, approvedPhotos: 3, unownedWithStation: 4, directionalAntennas: 2, direction: 1 });
  eq(many.hint, '1 of 1 owned node has some (100%)');
  eq(many.note, 'Direction: 1 of 2 (50%) of the directional antennas. 3 approved photos in all. 4 repeaters and room servers without an owner have station data too.');
  const none = AO.completenessView({});
  eq(none.hint, 'no owned nodes yet');
  eq(none.note, 'Direction: no directional antennas yet. 0 approved photos in all. No repeater or room server without an owner has station data.');
});

test('the owner-list note no longer says account names are never shown (#1186 makes it opt-in)', () => {
  const src = fs.readFileSync(path.join(__dirname, 'public', 'analytics-owners.js'), 'utf8');
  assert.ok(!/Account names are never shown/.test(src));
  assert.ok(!/NARROW_QUERY|matchMedia/.test(src), 'the narrow-screen special case is gone');
});

// ── M3.6 Coverage: areaRowsView ─────────────────────────────────────────
// A: 4 of 40 (10 %), B: 4 of 8 (50 %), C: 1 of 2 (50 %), D: 0 of 30,
// E: 0 of 0 (no active nodes), Æ: 2 of 4 (50 %, sorts after B by Danish
// name order), F: 4 of 8 again (tie with B: name breaks it).
const AREA = (code, name, active, owned, rooms) => ({ code, name, activeRepeaters: active, ownedActiveRepeaters: owned, activeRooms: rooms || 0, ownedActiveRooms: 0 });
const COV3 = {
  overall: { activeRepeaters: 92, ownedActiveRepeaters: 19, activeRooms: 0, ownedActiveRooms: 0 },
  layers: [
    { param: 'kommune', rows: [AREA('a', 'A', 40, 4), AREA('d', 'D', 30, 0), AREA('e', 'E', 0, 0), AREA('b', 'B', 8, 4), AREA('c', 'C', 1, 1, 1), AREA('ae', 'Æ', 4, 2), AREA('f', 'F', 8, 4)] },
    { param: 'dkregion', rows: [AREA('r', 'R', 3, 0)] },
  ],
};
const codes = (rows) => rows.map((r) => r.code);

test('areaRowsView: owned nodes first (default), ties by share and then name', () => {
  const v = AO.areaRowsView(COV3, 'kommune', 'owned', false);
  eq(v.sort, 'owned');
  eq(codes(v.bars), ['b', 'f', 'a', 'ae', 'c'], 'B and F tie on 4 and 50 %: by name; A has 4 at 10 %');
  eq(codes(v.table), codes(v.bars), 'the table shows the areas with an owner only');
  eq([v.ownedCount, v.activeCount, v.withoutOwner, v.one, v.many], [5, 6, 2, 'kommune', 'kommuner']);
  eq(v.bars[0].barText, '4 of 8 · 50%');
  eq(v.bars.find((r) => r.code === 'c').barText, '1 of 2 · 50%', 'rooms count as active nodes');
});

test('areaRowsView: share, active nodes and name orders; an unknown order is owned', () => {
  eq(codes(AO.areaRowsView(COV3, 'kommune', 'share', false).bars), ['b', 'f', 'ae', 'c', 'a'], 'share, ties by owned then name');
  eq(codes(AO.areaRowsView(COV3, 'kommune', 'active', false).bars), ['a', 'b', 'f', 'ae', 'c']);
  eq(codes(AO.areaRowsView(COV3, 'kommune', 'name', false).bars), ['a', 'b', 'c', 'f', 'ae'], 'Danish order: Æ after F');
  eq(AO.areaRowsView(COV3, 'kommune', 'bogus', false).sort, 'owned');
  eq(codes(AO.areaRowsView(COV3, 'kommune', undefined, false).bars), ['b', 'f', 'a', 'ae', 'c']);
});

test('areaRowsView: showEmpty adds the areas without an owner, those without active nodes last', () => {
  const v = AO.areaRowsView(COV3, 'kommune', 'owned', true);
  eq(codes(v.table), ['b', 'f', 'a', 'ae', 'c', 'd', 'e']);
  eq(codes(AO.areaRowsView(COV3, 'kommune', 'name', true).table), ['a', 'b', 'c', 'd', 'f', 'ae', 'e'], 'by name, no active nodes still last');
  eq(codes(v.bars), ['b', 'f', 'a', 'ae', 'c'], 'the bars never show an area without an owner');
  eq(v.table.find((r) => r.code === 'e').pct, '—');
});

test('areaRowsView: an unknown layer is the first; a layer with no owner has no bars; the map link', () => {
  const k = AO.areaRowsView(COV3, 'postnr', 'owned', false);
  eq([k.layer, k.mapHref], ['kommune', '#/analytics?tab=dagi-areas&layer=kommune&map=1']);
  const r = AO.areaRowsView(COV3, 'dkregion', 'owned', false);
  eq([r.bars.length, r.table.length, r.ownedCount, r.activeCount, r.withoutOwner, r.many], [0, 0, 0, 1, 1, 'regioner']);
  eq(r.mapHref, '#/analytics?tab=dagi-areas&layer=region&map=1', 'the DAGI tab calls it region');
  eq(AO.areaRowsView(COV3, 'landsdel', 'owned', false).bars, [], 'a layer missing from the answer');
  eq(AO.areaRowsView(null, 'kommune', 'owned', false).bars, []);
});

test('areaRowsView: more owned than active (a race in the counts) is never past 100 %', () => {
  const v = AO.areaRowsView({ layers: [{ param: 'kommune', rows: [AREA('x', 'X', 2, 5)] }] }, 'kommune', 'owned', false);
  eq([v.bars[0].owned, v.bars[0].ratio, v.bars[0].pct], [2, 1, '100%']);
});

test('the bar cap and the area keys in the URL', () => {
  eq(AO.AREA_BARS_MAX, 10);
  eq(plain(AO.AREA_SORTS), ['owned', 'share', 'active', 'name']);
  eq([AO.parseView({ oasort: 'share', oempty: '1' }).areaSort, AO.parseView({ oasort: 'share', oempty: '1' }).showEmpty], ['share', true]);
  eq([AO.parseView({ oasort: 'nope', oempty: 'true' }).areaSort, AO.parseView({ oasort: 'nope', oempty: 'true' }).showEmpty], ['owned', false]);
  eq(AO.viewParams({ layer: 'kommune', sort: 'nodes', page: 1, areaSort: 'owned', showEmpty: false }).oasort, '', 'the default is left out');
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
