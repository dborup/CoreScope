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
  // is drawn and counts as a day with a value, so there are n + 1.
  for (const [n, show] of [[5, false], [6, true], [7, true]]) {
    const vals = [0, 0, 0];
    for (let i = 0; i < n; i++) vals.push(i + 1);
    const g = gateOf(AO.trendGate(AO.trendView({ points: pts(vals) })), 'links');
    eq([g.show, g.days, g.since, g.min], [show, n + 1, iso(START + 2 * DAY), 7], n + ' days of links');
  }
  const six = [0, 1, 2, 3, 4, 5];
  eq(gateOf(AO.trendGate(AO.trendView({ points: pts(six) })), 'links').show, false, '6 days with a value');
  eq(gateOf(AO.trendGate(AO.trendView({ points: pts(six.concat([6])) })), 'links').show, true, '7 days with a value');
  eq(AO.TREND_MIN_DAYS, 7);
  eq(AO.TREND_ADMIN_MIN_DAYS, 2);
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
  eq(plain(AO.parseOpen('trends')), ['trends']);
  eq(plain(AO.parseOpen('trends,trends,bogus,')), ['trends']);
  eq(plain(AO.parseOpen('"><img>')), []);
  eq(plain(AO.parseOpen(undefined)), []);
  eq(plain(AO.parseView({ oopen: 'nope,trends' }).open), ['trends']);
  eq(AO.viewParams({ layer: 'kommune', sort: 'nodes', page: 1, open: [] }).oopen, '');
  eq(AO.viewParams({ layer: 'kommune', sort: 'nodes', page: 1, open: ['bogus', 'trends'] }).oopen, 'trends');
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
