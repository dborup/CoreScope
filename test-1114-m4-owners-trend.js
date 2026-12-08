#!/usr/bin/env node
/* #1114 M4 — the owner trends: unit tests for the pure trend helpers and
 * the trendSection DOM helper of public/analytics-owners.js, the real
 * production file loaded into a vm context (a tiny fake document for the
 * DOM helper; no copies of the code under test).
 *
 * Covers:
 *   1. trendView: strings cast to counts, null kept as null (never 0),
 *      malformed or impossible days dropped, sorted by day, one point per
 *      day (a snapshot wins), coverage as a percent;
 *   2. trendSeries: a missing day or a null value breaks the line;
 *   3. chartModel: y from 0 to a nice top (#1188), one point, all-equal
 *      values, no points;
 *   4. admin keys only with opts.admin; the public section never carries
 *      the admin labels, the admin one does;
 *   5. the note on rebuilt vs snapshot days; the request path and TTL;
 *   6. no HTML sink and no hardcoded colour in the new code.
 *
 * Usage: node test-1114-m4-owners-trend.js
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

// A minimal DOM: enough for trendSection (createElement, createElementNS,
// textContent, className, dataset, setAttribute, appendChild).
class FakeEl {
  constructor(tag) { this.tagName = tag; this.children = []; this.attrs = {}; this.dataset = {}; this._text = ''; this.className = ''; }
  appendChild(c) { this.children.push(c); return c; }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; }
  set textContent(v) { this._text = String(v); this.children = []; }
  get textContent() { return this._text + this.children.map((c) => c.textContent).join(''); }
  all() { return [this].concat(...this.children.map((c) => (c.all ? c.all() : []))); }
}
const fakeDocument = {
  createElement: (t) => new FakeEl(t),
  createElementNS: (ns, t) => { const e = new FakeEl(t); e.ns = ns; return e; },
  createTextNode: (t) => ({ textContent: String(t) }),
};

function load(file) {
  const ctx = { console, Math, JSON, Object, Array, String, Number, isFinite, encodeURIComponent, decodeURIComponent, Date, location: { hash: '' }, document: fakeDocument };
  ctx.window = ctx;
  vm.createContext(ctx);
  const p = path.join(__dirname, 'public', file);
  vm.runInContext(fs.readFileSync(p, 'utf8'), ctx, { filename: p });
  return ctx;
}
const AO = load('analytics-owners.js').AnalyticsOwners;
const plain = (x) => JSON.parse(JSON.stringify(x));

function pt(day, source, extra) {
  return Object.assign({ day, source, links: 3, verifiedLinks: 1, selfReportedLinks: 2, manualLinks: 1, adminLoginLinks: 2, owners: 2, linkedNodes: 3,
    publicOwners: null, publicLinks: null, linkEdits: null, advertEdits: null, coverage: null }, extra || {});
}
const COV = { activeRepeaters: 10, ownedActiveRepeaters: 3, activeRooms: 2, ownedActiveRooms: 1, verifiedActive: 2, ownedNotActive: 1 };
const ADMIN = { accounts: 9, openObjections: 1, pendingPhotos: 2 };
const RESP = {
  enabled: true, reconstructDays: 180, maxDays: 730,
  points: [
    pt('2026-12-03', 'snapshot', Object.assign({ links: '5', verifiedLinks: '2', publicOwners: 1, publicLinks: 1, linkEdits: 0, advertEdits: 1, coverage: COV }, ADMIN)),
    pt('2026-12-01', 'reconstructed', Object.assign({ linkEdits: 2, advertEdits: 0 }, ADMIN)),
    pt('2026-12-02', 'reconstructed', { linkEdits: null }),
    pt('2026-02-30', 'reconstructed'),
    pt('2026-6-7', 'reconstructed'),
    pt('junk', 'snapshot'),
    { source: 'snapshot', links: 1 },
    null,
  ],
};

console.log('\n=== #1114 M4 owner trends (unit) ===');

// ── 1. trendView ─────────────────────────────────────────────────────────
test('trendView: valid days only, sorted oldest first', () => {
  const v = AO.trendView(RESP);
  eq(v.points.map((p) => p.day), ['2026-12-01', '2026-12-02', '2026-12-03']);
  eq(v.points.map((p) => p.t), [20788, 20789, 20790], 'UTC day numbers (Date.UTC(2026, 11, 1) / 86400000 = 20788)');
  eq(v.points.map((p) => p.source), ['reconstructed', 'reconstructed', 'snapshot']);
  assert.strictEqual(v.enabled, true);
  assert.strictEqual(AO.trendView({ enabled: false, points: [] }).enabled, false);
  assert.strictEqual(AO.trendView({ points: [] }).enabled, true, 'the admin trend has no enabled key');
});

test('trendView: strings become counts, null stays null (never 0), junk becomes null', () => {
  const v = AO.trendView({ points: [
    pt('2026-12-03', 'snapshot', { links: '5', verifiedLinks: '2.7', owners: null, linkEdits: 0, advertEdits: 'x', publicLinks: -3, publicOwners: true }),
  ] });
  const p = v.points[0];
  assert.strictEqual(p.links, 5);
  assert.strictEqual(p.verifiedLinks, 2);
  assert.strictEqual(p.owners, null, 'null kept');
  assert.strictEqual(p.linkEdits, 0, 'a real zero kept');
  assert.strictEqual(p.advertEdits, null, 'a word is no count');
  assert.strictEqual(p.publicLinks, null, 'a negative is no count');
  assert.strictEqual(p.publicOwners, null, 'a boolean is no count');
  const missing = AO.trendView({ points: [{ day: '2026-12-03', source: 'snapshot' }] }).points[0];
  assert.strictEqual(missing.links, null, 'a missing key is null, not 0');
});

test('trendView: one point per day, a snapshot wins over a rebuilt one in either order', () => {
  const a = AO.trendView({ points: [pt('2026-12-03', 'snapshot', { links: 7 }), pt('2026-12-03', 'reconstructed', { links: 1 })] }).points;
  const b = AO.trendView({ points: [pt('2026-12-03', 'reconstructed', { links: 1 }), pt('2026-12-03', 'snapshot', { links: 7 })] }).points;
  eq(a.map((p) => p.links), [7]);
  eq(b.map((p) => p.links), [7]);
  assert.strictEqual(AO.trendView({ points: [pt('2026-12-03', 'bogus')] }).points[0].source, 'reconstructed', 'unknown source');
});

test('trendView: coverage % = (owned repeaters + rooms) / (active repeaters + rooms)', () => {
  const v = AO.trendView(RESP);
  assert.strictEqual(v.points[2].coverage, 4 / 12 * 100);
  assert.strictEqual(v.points[0].coverage, null, 'no coverage on a rebuilt day');
  const none = AO.trendView({ points: [pt('2026-12-03', 'snapshot', { coverage: { activeRepeaters: 0, activeRooms: 0, ownedActiveRepeaters: 0, ownedActiveRooms: 0 } })] });
  assert.strictEqual(none.points[0].coverage, null, 'no active nodes is no share, not 0 %');
  const rooms = AO.trendView({ points: [pt('2026-12-03', 'snapshot', { coverage: { activeRepeaters: 0, ownedActiveRepeaters: 0, activeRooms: 4, ownedActiveRooms: 1 } })] });
  assert.strictEqual(rooms.points[0].coverage, 25, 'rooms count too');
  eq(v.firstSnapshot, '2026-12-03');
  assert.strictEqual(v.reconstructed, true);
});

// ── 2. trendSeries ───────────────────────────────────────────────────────
test('trendSeries: a missing day breaks the line', () => {
  const v = AO.trendView({ points: [pt('2026-11-01', 'snapshot', { links: 1 }), pt('2026-11-02', 'snapshot', { links: 2 }), pt('2026-11-04', 'snapshot', { links: 4 })] });
  eq(plain(AO.trendSeries(v.points, 'links')).map((s) => s.map((q) => q.v)), [[1, 2], [4]]);
});

test('trendSeries: a null value breaks the line and is not drawn as 0', () => {
  const v = AO.trendView({ points: [pt('2026-11-01', 'snapshot', { linkEdits: 3 }), pt('2026-11-02', 'snapshot', { linkEdits: null }), pt('2026-11-03', 'snapshot', { linkEdits: 0 }), pt('2026-11-04', 'snapshot', { linkEdits: 5 })] });
  eq(plain(AO.trendSeries(v.points, 'linkEdits')).map((s) => s.map((q) => q.day + '=' + q.v)), [['2026-11-01=3'], ['2026-11-03=0', '2026-11-04=5']]);
  eq(plain(AO.trendSeries(v.points, 'coverage')), [], 'all null is no segment');
  eq(plain(AO.trendSeries(null, 'links')), []);
});

test('trendSeries: consecutive days across a month end stay one line', () => {
  const v = AO.trendView({ points: [pt('2026-11-30', 'snapshot', { links: 1 }), pt('2026-12-01', 'snapshot', { links: 2 })] });
  eq(AO.trendSeries(v.points, 'links').length, 1);
});

// ── 3. chartModel ────────────────────────────────────────────────────────
const seg = (t0, vals) => vals.map((v, i) => ({ t: t0 + i, day: 'd' + (t0 + i), v }));
test('chartModel: x from the first to the last day, y from 0 (bottom) to the nice top of the max (#1188)', () => {
  const m = AO.chartModel([[seg(10, [2, 6])], [seg(12, [4])]], 300, 100);
  eq([m.yMin, m.yMax, m.xFirst, m.xLast, m.empty], [0, 10, 'd10', 'd12', false]);
  eq(plain(m.paths), [['M0 80 L150 40'], ['M300 60 h0']]);
});

test('chartModel: gaps are separate paths', () => {
  const m = AO.chartModel([[seg(0, [1, 2]), seg(3, [3, 4])]], 300, 100);
  assert.strictEqual(m.paths[0].length, 2);
  assert.ok(m.paths[0].every((d) => (d.match(/M/g) || []).length === 1), 'one move per path: ' + m.paths[0]);
});

test('chartModel: one point sits in the middle; all-equal values get a range', () => {
  const one = AO.chartModel([[seg(5, [7])]], 300, 100);
  eq([one.yMin, one.yMax, one.xFirst, one.xLast], [0, 10, 'd5', 'd5']);
  eq(plain(one.paths), [['M150 30 h0']]);
  const flat = AO.chartModel([[seg(0, [3, 3, 3])]], 300, 100);
  eq(plain(flat.paths), [['M0 25 L150 25 L300 25']], '3 of a top of 4');
  const zero = AO.chartModel([[seg(0, [0, 0])]], 300, 100);
  eq(plain(zero.paths), [['M0 100 L300 100']], 'all zero stays on the floor, no negative range');
  assert.ok(plain(zero.paths)[0][0].indexOf('NaN') < 0);
});

test('chartModel: no points is empty', () => {
  for (const x of [[], [[]], [[], [[]]], null]) {
    const m = AO.chartModel(x, 300, 100);
    eq([m.empty, m.yMin, m.yMax, m.xFirst, m.xLast, plain(m.paths)], [true, null, null, '', '', []], JSON.stringify(x));
  }
});

// ── 4. Admin keys ────────────────────────────────────────────────────────
test('admin keys are ignored unless opts.admin', () => {
  const pub = AO.trendView(RESP).points[2];
  for (const k of AO.TREND_ADMIN_KEYS) assert.ok(!(k in pub), k + ' on a public point');
  const adm = AO.trendView(RESP, { admin: true }).points;
  eq([adm[2].accounts, adm[2].openObjections, adm[2].pendingPhotos], [9, 1, 2]);
  assert.strictEqual(adm[1].accounts, null, 'missing admin count is null');
  eq(plain(AO.TREND_ADMIN_KEYS), ['accounts', 'openObjections', 'pendingPhotos']);
});

const ADMIN_LABELS = /Accounts|Open objections|Pending photos/;
test('trendCharts: three public charts, the admin chart only with admin', () => {
  const pub = AO.trendCharts(AO.trendView(RESP), 300, 100);
  eq(pub.map((c) => c.key), ['links', 'coverage', 'edits']);
  eq(pub[0].series.map((s) => s.key), ['verifiedLinks', 'selfReportedLinks', 'owners']);
  assert.ok(!ADMIN_LABELS.test(JSON.stringify(pub)), 'admin label in the public charts');
  const adm = AO.trendCharts(AO.trendView(RESP, { admin: true }), 300, 100);
  eq(adm.map((c) => c.key), ['links', 'coverage', 'edits', 'admin']);
  // A caller that asks for the admin chart without admin data still gets no numbers.
  const leak = AO.trendCharts(Object.assign(AO.trendView(RESP), { admin: true }), 300, 100)[3];
  assert.ok(leak.model.empty, 'admin values drawn from a public view');
});

test('trendCharts: the accessible name gives each series its first and last value', () => {
  const c = AO.trendCharts(AO.trendView(RESP), 300, 100);
  assert.strictEqual(c[0].ariaLabel, 'Links by proof. Verified links 1 on 2026-12-01, 2 on 2026-12-03; Self-reported links 2 on 2026-12-01, 2 on 2026-12-03; Owners 2 on 2026-12-01, 2 on 2026-12-03.');
  assert.strictEqual(c[1].ariaLabel, 'Coverage. Active repeaters and room servers with an owner 33.3% on 2026-12-03, 33.3% on 2026-12-03.');
  eq([c[1].yMinText, c[1].yMaxText], ['0%', '40%'], 'the drawn range, from 0 (#1188)');
  assert.ok(/Station edits by owners 2 on 2026-12-01, 0 on 2026-12-03/.test(c[2].ariaLabel), c[2].ariaLabel);
  const empty = AO.trendCharts(AO.trendView({ points: [pt('2026-12-01', 'reconstructed')] }), 300, 100);
  assert.strictEqual(empty[1].empty, 'Coverage history starts with the first daily snapshot.');
  assert.ok(/no data/.test(empty[1].ariaLabel));
});

// trendSection with the fake document: every text and attribute.
function dump(el) { return el.all().map((e) => (e._text || '') + ' ' + Object.values(e.attrs).join(' ') + ' ' + Object.values(e.dataset).join(' ')).join('\n'); }
// RESP has 3 days: minDays 1 draws every chart (the gate is in test-1188).
test('trendSection: the public section never shows the admin labels; the admin one does', () => {
  const pub = AO.trendSection(RESP, { minDays: 1 });
  assert.strictEqual(pub.dataset.sec, 'trends');
  assert.ok(!ADMIN_LABELS.test(dump(pub)), 'admin label on the public tab');
  assert.strictEqual(pub.all().filter((e) => e.tagName === 'figure').length, 3);
  const adm = AO.trendSection(RESP, { admin: true, minDays: 1 });
  const txt = dump(adm);
  assert.ok(/Accounts/.test(txt) && /Open objections/.test(txt) && /Pending photos/.test(txt), 'the admin chart');
  assert.strictEqual(adm.all().filter((e) => e.tagName === 'figure').length, 4);
});

test('trendSection: each drawn chart is an img with a name, a legend and its axis labels', () => {
  const s = AO.trendSection(RESP, { minDays: 1 });
  const svgs = s.all().filter((e) => e.tagName === 'svg' && e.attrs.role === 'img');
  eq(svgs.map((e) => e.attrs['aria-label'].split('.')[0]), ['Links by proof', 'Coverage', 'Station edits per day']);
  assert.ok(svgs.every((e) => e.ns === 'http://www.w3.org/2000/svg' && /^0 0 \d+ \d+$/.test(e.attrs.viewBox)), 'viewBox');
  const paths = svgs[0].children.filter((e) => e.tagName === 'path');
  eq(paths.map((p) => p.attrs['data-series']), ['verifiedLinks', 'selfReportedLinks', 'owners']);
  eq(s.all().filter((e) => e.className === 'own-an-xfirst').map((e) => e._text), ['2026-12-01', '2026-12-03', '2026-12-01']);
  eq(s.all().filter((e) => e.className === 'own-an-legend-item').length, 6);
  assert.ok(/Before 2026-12-03 the lines are rebuilt from link history \(180 days\)/.test(dump(s)));
  const none = AO.trendSection({ enabled: false, points: [] });
  assert.ok(/No history yet/.test(none.textContent) && !none.all().some((e) => e.tagName === 'figure'));
});

// ── 5. The note, the path ────────────────────────────────────────────────
test('trendNote: rebuilt vs snapshot days', () => {
  assert.strictEqual(AO.trendNote(AO.trendView(RESP)), 'Before 2026-12-03 the lines are rebuilt from link history (180 days); coverage needs the daily snapshots.');
  assert.ok(/snapshots have not started/.test(AO.trendNote(AO.trendView({ reconstructDays: 90, points: [pt('2026-12-01', 'reconstructed')] }))));
  assert.ok(/\(90 days\)/.test(AO.trendNote(AO.trendView({ reconstructDays: 90, points: [pt('2026-12-01', 'reconstructed')] }))));
  assert.strictEqual(AO.trendNote(AO.trendView({ points: [pt('2026-12-01', 'snapshot')] })), 'The lines come from the daily snapshots.');
  assert.strictEqual(AO.trendNote(AO.trendView({ points: [] })), '');
});

test('the trend is one cached request to /analytics/owners/trend', () => {
  assert.strictEqual(AO.TREND_PATH, '/analytics/owners/trend');
  assert.strictEqual(AO.TREND_TTL_MS, 60000);
});

// ── 6. Source hygiene ────────────────────────────────────────────────────
test('no HTML sink in the module; the trend CSS uses variables only', () => {
  const src = fs.readFileSync(path.join(__dirname, 'public', 'analytics-owners.js'), 'utf8');
  assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML|document\.write/.test(src));
  const css = fs.readFileSync(path.join(__dirname, 'public', 'style.css'), 'utf8');
  const rules = css.split('\n').filter((l) => /^\.own-an-(charts|chart|plot|yaxis|svg|xaxis|line|legend|swatch|trend)/.test(l));
  assert.ok(rules.length >= 10, 'the trend rules: ' + rules.length);
  for (const r of rules) assert.ok(!/#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(/i.test(r), r);
  const dashed = rules.filter((l) => /stroke-dasharray/.test(l)).join('\n');
  for (const k of ['selfReportedLinks', 'owners', 'advertEdits', 'openObjections', 'pendingPhotos']) assert.ok(dashed.includes('"' + k + '"'), k + ' has no dash pattern');
});

console.log(`\n${passed} passed, ${failed} failed\n`);
process.exit(failed ? 1 : 0);
