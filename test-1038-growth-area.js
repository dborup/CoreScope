#!/usr/bin/env node
/* #1038 M3 — the Growth tab's per-area part (public/analytics-growth.js):
 * unit tests against the real production file in a vm context (no copies).
 *
 * Covers:
 *   1. the deep-link key `areas` (region | area | region:<code> |
 *      area:<code>): known shapes only, a crafted value falls back to the
 *      default (regions), the default left out of the URL;
 *   2. areaModel: the months of the range (the current one "so far"), the
 *      rows sorted by growth (the range's total, then the name), every area
 *      listed, foreign only when shown, a short and an empty history, the
 *      unplaced count, a selected and an unknown code, DAGI off;
 *   3. names: DagiFilter's labels for the rows and the scope row (#1351
 *      review F4: no raw code), a code as the fallback before the names;
 *   4. the sentence for a selected area ("Aalborg got 3 new repeaters in
 *      Nov 2026");
 *   5. render() with a fake DOM: one areas request per visit next to the
 *      growth request; switching level or area makes no request, writes the
 *      hash and only moves the highlight within a level; "Show charts" is
 *      the one scope request; deep links restored, a crafted or unknown
 *      area dropped; names that arrive later; the error and Retry;
 *   6. wiring: analytics.js keys, style.css tokens and 44 px;
 *   7. perf: areaModel for every kommune x 13 months, and the table for
 *      every kommune x 13 months in the fake DOM.
 *
 * Usage: node test-1038-growth-area.js
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { Target, El, makeDoc, loadPublic, flush } = require('./tests/fake-dom');

let passed = 0, failed = 0;
const queue = [];
function test(name, fn) { queue.push([name, fn]); }
const plain = (v) => v === undefined ? v : JSON.parse(JSON.stringify(v));
const eq = (a, b, m) => assert.deepStrictEqual(plain(a), plain(b), m);

const W = loadPublic('analytics-growth.js');
const G = W.AnalyticsGrowth;
const CSS = fs.readFileSync(path.join(__dirname, 'public/style.css'), 'utf8');

const NOW = Date.UTC(2026, 11, 16, 10, 0, 0); // 16 Dec 2026, 10:00 UTC
const NAMES = {
  region: { 1081: 'Region Nordjylland', 1082: 'Region Midtjylland', 1083: 'Region Syddanmark', 1084: 'Region Hovedstaden', 1085: 'Region Sjælland' },
  area: { '0851': 'Aalborg', '0813': 'Frederikshavn', '0860': 'Hjørring', '0461': 'Odense', '0411': 'Christiansø (outside the kommune division)' },
};
const label = (level, code) => (NAMES[level] && NAMES[level][code]) || '';
const area = (code, months) => ({ code, months: (months || []).map(([month, d, f]) => ({ month, domestic: d, foreign: f || 0 })) });
function areasResp(o) {
  return Object.assign({ role: 'repeater', available: true,
    regions: [area('1081', [['2026-10', 4], ['2026-11', 14], ['2026-12', 2]]), area('1082', [['2026-11', 3, 1]]), area('1083'),
      area('1084', [['2026-06', 9], ['2026-11', 3]]), area('1085', [['2026-12', 1]])],
    areas: [area('0461', [['2026-11', 2]]), area('0813', [['2026-11', 5]]), area('0851', [['2026-10', 4], ['2026-11', 3], ['2026-12', 1]]),
      area('0860', [['2026-11', 5]]), area('0411')],
    unplaced: [{ month: '2026-11', domestic: 6, foreign: 9 }, { month: '2025-01', domestic: 50, foreign: 0 }] }, o || {});
}
const view = (o) => Object.assign(G.parseView({}), o || {});

// ── 1. the deep-link key ──
test('parseView: areas defaults to the regions; known shapes kept, a crafted value falls back', () => {
  eq(G.parseView({}).areas, 'region');
  ['region', 'area', 'region:1081', 'area:0851'].forEach((v) => eq(G.parseView({ areas: v }).areas, v, v));
  ['', 'kommune', 'kommune:0851', 'area:', 'region:abc', 'area:0851;x', 'area:12345678901', '<b>', 'all'].forEach((v) =>
    eq(G.parseView({ areas: v }).areas, 'region', JSON.stringify(v)));
});

test('viewParams: the default level is left out; a level or an area is written', () => {
  eq(G.viewParams(view()).areas, '');
  eq(G.viewParams(view({ areas: 'area' })).areas, 'area');
  eq(G.viewParams(view({ areas: 'area:0851' })).areas, 'area:0851');
  assert.ok(G.URL_PARAMS.indexOf('areas') >= 0, 'areas is a URL key');
});

test('areasPath: one request, repeaters, every area', () => {
  eq(G.areasPath(), '/analytics/growth/areas?role=repeater');
});

// ── 2. areaModel ──
test('areaModel: regions sorted by growth over the range, every region listed, the current month so far', () => {
  const m = G.areaModel(areasResp(), view(), NOW, label);
  eq(m.state, 'ok');
  eq(m.level, 'region');
  eq(m.months.map((x) => x.month), ['2026-09', '2026-10', '2026-11', '2026-12']); // 90 days back from 16 Dec
  eq(m.months.map((x) => x.partial), [false, false, false, true]);
  eq(m.rows.map((r) => [r.code, r.total]), [['1081', 20], ['1084', 3], ['1082', 3], ['1085', 1], ['1083', 0]]);
  eq(m.rows[0].counts, [0, 4, 14, 2]);
  eq(m.rows[0].name, 'Region Nordjylland');
});

test('areaModel: a tie in the total is broken by the name (Danish order)', () => {
  const m = G.areaModel(areasResp(), view({ areas: 'area' }), NOW, label);
  eq(m.level, 'area');
  // Frederikshavn and Hjørring both have 5; Aalborg 8; Odense 2; Christiansø 0.
  eq(m.rows.map((r) => r.code), ['0851', '0813', '0860', '0461', '0411']);
  const r = G.areaModel(areasResp(), view(), NOW, label);
  eq(r.rows.map((x) => x.code), ['1081', '1084', '1082', '1085', '1083'], 'Hovedstaden before Midtjylland at 3 each');
});

test('areaModel: the range picks the months; "All" starts at the first month any area or unplaced node has', () => {
  eq(G.areaModel(areasResp(), view({ range: '30d' }), NOW, label).months.map((x) => x.month), ['2026-11', '2026-12']);
  const y = G.areaModel(areasResp(), view({ range: '1y' }), NOW, label);
  eq(y.months.length, 13);
  eq([y.months[0].month, y.months[12].month], ['2025-12', '2026-12']);
  eq(y.rows.find((r) => r.code === '1084').total, 12);
  const all = G.areaModel(areasResp(), view({ range: 'all' }), NOW, label);
  eq(all.months[0].month, '2025-01');
  eq(all.months.length, 24);
});

test('areaModel: a short history starts at its first month and says so; an empty one is all zeros', () => {
  const short = G.areaModel(areasResp({ regions: [area('1081', [['2026-12', 2]]), area('1082')], unplaced: [] }), view({ range: '1y' }), NOW, label);
  eq(short.months.map((x) => x.month), ['2026-12']);
  eq(short.short, true);
  eq(short.first, '2026-12');
  const none = G.areaModel(areasResp({ regions: [area('1082'), area('1081')], unplaced: [] }), view(), NOW, label);
  eq(none.state, 'ok');
  eq(none.empty, true);
  eq(none.months.map((x) => x.month), ['2026-12']);
  eq(none.rows.map((r) => [r.code, r.total]), [['1082', 0], ['1081', 0]], 'sorted by name when nothing grew');
});

test('areaModel: foreign counts only when shown; unplaced is the domestic nodes in no kommune in the range (with foreign shown, those too)', () => {
  const hidden = G.areaModel(areasResp(), view(), NOW, label);
  eq(hidden.rows.find((r) => r.code === '1082').total, 3);
  eq(hidden.unplaced, 6);
  const shown = G.areaModel(areasResp(), view({ foreign: true }), NOW, label);
  eq(shown.rows.find((r) => r.code === '1082').total, 4);
  eq(shown.rows.map((r) => r.code).slice(0, 2), ['1081', '1082']);
});

test('areaModel: a selected code is found; an unknown one is flagged and nothing is selected', () => {
  eq(G.areaModel(areasResp(), view({ areas: 'area:0851' }), NOW, label).selected, '0851');
  const u = G.areaModel(areasResp(), view({ areas: 'region:9999' }), NOW, label);
  eq([u.level, u.selected, u.unknown], ['region', '', true]);
  eq(G.areaModel(areasResp(), view({ areas: 'area' }), NOW, label).unknown, false);
});

// Review findings on the M3 branch (before commit):
test('areaModel: a month with only hidden foreign nodes does not start the history (review 1)', () => {
  const r = areasResp({ regions: [area('1081', [['2025-01', 0, 4], ['2026-11', 2]]), area('1082')], unplaced: [{ month: '2025-02', domestic: 0, foreign: 3 }] });
  const m = G.areaModel(r, view({ range: 'all' }), NOW, label);
  eq(m.months[0].month, '2026-11', 'starts at a foreign-only month');
  eq(m.first, '2026-11');
  const none = G.areaModel(areasResp({ regions: [area('1081', [['2026-11', 0, 4]])], unplaced: [{ month: '2026-10', domestic: 0, foreign: 2 }] }), view(), NOW, label);
  eq(none.empty, true, 'only foreign nodes, hidden: nothing was first heard');
  eq(G.areaModel(r, view({ range: 'all', foreign: true }), NOW, label).months[0].month, '2025-01', 'shown foreign counts');
});

test('areaModel: with foreign shown, the unplaced count has the foreign repeaters too (review 2)', () => {
  eq(G.areaModel(areasResp(), view(), NOW, label).unplaced, 6);
  eq(G.areaModel(areasResp(), view({ foreign: true }), NOW, label).unplaced, 15);
});

test('render: a range that starts a month later the next day drops the old month (review 3)', async () => {
  const h = harness({ hash: '#/analytics?tab=growth&range=30d' });
  let now = Date.UTC(2026, 11, 29, 10); // 29 Dec: the 30 days start on 30 Nov
  h.deps.now = () => now;
  await h.run();
  eq(h.one('growth-an-area-table').find('growth-an-area-month').map((c) => c.textContent), ['Nov 26', 'Dec 26*']);
  now = Date.UTC(2026, 11, 31, 10);      // 31 Dec: they start on 2 Dec
  h.pick('region:1081');
  eq(h.one('growth-an-area-table').find('growth-an-area-month').map((c) => c.textContent), ['Dec 26*']);
  eq(h.selectedCodes(), ['1081']);
});

test('areaPick: a pick within the level reuses the model (a copy); another level picks nothing', () => {
  const m = G.areaModel(areasResp(), view(), NOW, label);
  const p = G.areaPick(m, 'region:1084');
  eq([p.selected, p.unknown, m.selected], ['1084', false, '']);
  assert.strictEqual(p.rows, m.rows, 'the rows were recomputed');
  eq([G.areaPick(m, 'area:0851').selected, G.areaPick(m, 'area:0851').unknown], ['', false]);
  eq(G.areaPick(m, 'region:9999').unknown, true);
  eq(G.areaPick(m, 'region').selected, '');
});

test('areaModel: DAGI off, no areas and garbage are said, not drawn', () => {
  eq(G.areaModel({ role: 'repeater', available: false, regions: [], areas: [], unplaced: [] }, view(), NOW, label).state, 'unavailable');
  eq(G.areaModel({ available: true, regions: [], areas: [] }, view(), NOW, label).state, 'unavailable');
  eq(G.areaModel(null, view(), NOW, label).state, 'unavailable');
  const g = G.areaModel(areasResp({ regions: [area('1081', [['bogus', 3], ['2026-13', 2], ['2026-12', 'x']]), { code: 7 }, null] }), view(), NOW, label);
  eq(g.rows.map((r) => [r.code, r.total]), [['1081', 0]]);
});

// ── 3. names ──
test('names: DagiFilter labels the rows; a code is the fallback until the names are loaded', () => {
  const m = G.areaModel(areasResp(), view({ areas: 'area' }), NOW, () => '');
  eq(m.rows.find((r) => r.code === '0851').name, 'Kommune 0851');
  eq(G.areaModel(areasResp(), view(), NOW, () => '').rows[0].name, 'Region 1081');
  eq(G.areaName('area', '0851', label), 'Aalborg');
});

test('scopeLabel: the scope row names the area (#1351 F4), a code only without a name', () => {
  eq(G.scopeLabel('all', label), 'The whole network');
  eq(G.scopeLabel('region:1081', label), 'Region Nordjylland');
  eq(G.scopeLabel('area:0851', label), 'Aalborg (kommune)');
  eq(G.scopeLabel('area:0411', label), 'Christiansø (outside the kommune division)');
  eq(G.scopeLabel('area:0851'), 'Kommune 0851');
  eq(G.scopeLabel('region:1084', () => ''), 'Region 1084');
});

// ── 4. the sentence ──
test('areaSentence: the last whole month and this month so far, "first heard by MeshView"', () => {
  const m = G.areaModel(areasResp(), view({ areas: 'region:1081' }), NOW, label);
  eq(G.areaSentence(m), 'Region Nordjylland got 14 new repeaters in Nov 2026 (first heard by MeshView); 2 so far in Dec 2026.');
  const a = G.areaModel(areasResp(), view({ areas: 'area:0861' }), NOW, label);
  eq(G.areaSentence(a), '');
  const one = G.areaModel(areasResp({ regions: [area('1085', [['2026-12', 1]])], unplaced: [] }), view({ areas: 'region:1085' }), NOW, label);
  eq(G.areaSentence(one), 'Region Sjælland: 1 new repeater so far in Dec 2026 (first heard by MeshView).');
  const z = G.areaModel(areasResp(), view({ areas: 'region:1083' }), NOW, label);
  eq(G.areaSentence(z), 'Region Syddanmark got 0 new repeaters in Nov 2026 (first heard by MeshView); 0 so far in Dec 2026.');
});

// ── 5. render ──
function harness(o) {
  o = o || {};
  const doc = makeDoc();
  doc.createElementNS = (_ns, t) => {
    const e = new El(t);
    const set = e.setAttribute.bind(e);
    e.setAttribute = (k, v) => { set(k, v); if (k === 'class') e.className = String(v); };
    return e;
  };
  const el = new El('div');
  const win = new Target();
  const h = { doc, el, win, requests: [], hash: o.hash || '#/analytics?tab=growth' };
  h.growth = { scope: 'all', from: '2024-12-15', to: '2026-12-15', available: true, lastSnapshot: '2026-12-15', days: [], firstHeardByMonth: [] };
  h.areas = o.areas || (() => Promise.resolve(areasResp()));
  let namesReady;
  h.namesLoaded = !o.lateNames;
  h.names = {
    ready: () => h.namesLoaded ? Promise.resolve() : new Promise((r) => { namesReady = r; }),
    label: (level, code) => h.namesLoaded ? label(level, code) : '',
  };
  h.loadNames = () => { h.namesLoaded = true; namesReady(); };
  h.deps = {
    doc, win, names: h.names,
    now: () => NOW,
    getHash: () => h.hash,
    setHash: (x) => { h.hash = x; },
    urlState: { updateHashParams: (u, hs) => {
      const [p, q] = hs.split('?');
      const sp = new URLSearchParams(q || '');
      Object.keys(u).forEach((k) => { if (u[k]) sp.set(k, u[k]); else sp.delete(k); });
      const s = sp.toString();
      return p + (s ? '?' + s : '');
    } },
    raf: (fn) => { fn(); return 1; },
    narrow: o.narrow,
  };
  // h.hold: a promise the chart answers wait for (a slow growth request).
  h.fetch = (p, opts) => {
    h.requests.push([p, opts]);
    if (p.indexOf('/growth/areas') >= 0) return h.areas(p);
    return h.hold ? h.hold.then(() => h.growth) : Promise.resolve(h.growth);
  };
  h.run = () => G.render(el, h.fetch, () => true, h.deps).then(flush).then(flush);
  h.find = (cls) => el.find(cls);
  h.one = (cls) => el.find(cls)[0];
  h.params = () => Object.fromEntries(new URLSearchParams(h.hash.split('?')[1] || ''));
  h.rows = () => h.find('growth-an-area-row');
  h.codes = () => h.rows().map((r) => r.getAttribute('data-code'));
  h.selectedCodes = () => h.rows().filter((r) => r.classList.contains('growth-an-area-row--sel')).map((r) => r.getAttribute('data-code'));
  h.pick = (v) => { const s = h.one('growth-an-area-select'); s.value = v; s.fire('change', { target: s }); };
  return h;
}

test('render: one areas request next to the growth request; the table in growth order with names', async () => {
  const h = harness();
  await h.run();
  eq(h.requests.map((r) => r[0]).filter((p) => p.indexOf('/growth/areas') >= 0), ['/analytics/growth/areas?role=repeater']);
  eq(h.requests.length, 2);
  assert.ok(h.requests.every((r) => r[1] && r[1].ttl > 0), 'not cached');
  eq(h.codes(), ['1081', '1084', '1082', '1085', '1083']);
  const first = h.rows()[0];
  eq(first.children.map((c) => c.textContent), ['Region Nordjylland', '0', '4', '14', '2', '20']);
  const head = h.one('growth-an-area-table').find('growth-an-area-month').map((c) => c.textContent);
  eq(head, ['Sep 26', 'Oct 26', 'Nov 26', 'Dec 26*']);
  assert.ok(/New repeaters per area/.test(h.el.textContent));
  assert.ok(/first heard by MeshView/.test(h.one('growth-an-areas-sec').textContent));
  assert.ok(/6 repeaters first heard in this range are in no kommune/.test(h.one('growth-an-areas-sec').textContent));
  const sel = h.one('growth-an-area-select');
  eq(sel.value, 'region');
  const opts = sel.all().filter((e) => e.tagName === 'OPTION');
  eq(opts.slice(0, 2).map((x) => [x.value, x.textContent]), [['region', 'All regions'], ['area', 'All kommuner']]);
  assert.ok(opts.some((x) => x.value === 'area:0851' && x.textContent === 'Aalborg'), 'a kommune option by name');
  eq(sel.all().filter((e) => e.tagName === 'OPTGROUP').map((g) => g.getAttribute('label')), ['Regions', 'Kommuner']);
});

test('render: switching level or area makes no request, writes the hash, and only moves the highlight within a level', async () => {
  const h = harness();
  await h.run();
  const n = h.requests.length;
  h.pick('region:1084');
  eq(h.params().areas, 'region:1084');
  eq(h.selectedCodes(), ['1084']);
  assert.ok(/Region Hovedstaden got 3 new repeaters in Nov 2026/.test(h.one('growth-an-area-sentence').textContent));
  const before = h.rows()[0];
  h.pick('region:1081');
  assert.strictEqual(h.rows()[0], before, 'the table was rebuilt for a pick in the same level');
  eq(h.selectedCodes(), ['1081']);
  h.pick('area');
  eq(h.params().areas, 'area');
  eq(h.codes(), ['0851', '0813', '0860', '0461', '0411']);
  eq(h.selectedCodes(), []);
  h.pick('area:0860');
  eq(h.selectedCodes(), ['0860']);
  h.pick('region');
  eq(h.params().areas, undefined);
  // The range, the roles and foreign touch only what they change.
  h.find('growth-an-range-btn').find((b) => b.getAttribute('data-range') === '30d').click();
  eq(h.one('growth-an-area-table').find('growth-an-area-month').length, 2);
  await flush(); await flush();
  eq(h.requests.length, n, 'a switch made a request');
});

test('render: "Show charts" for the picked area is the one scope request', async () => {
  const h = harness({ hash: '#/analytics?tab=growth&areas=area:0851' });
  await h.run();
  const btn = h.one('growth-an-area-scope');
  eq(btn.hidden, false);
  eq(btn.textContent, 'Show the charts for Aalborg');
  const n = h.requests.length;
  btn.click();
  await flush(); await flush();
  eq(h.requests.slice(n).map((r) => r[0]), ['/analytics/growth?from=2024-12-15&to=2026-12-15&scope=area%3A0851']);
  eq(h.params().scope, 'area:0851');
  eq(btn.hidden, true, 'the charts already show it');
  assert.ok(/Aalborg \(kommune\)/.test(h.one('growth-an-scope-text').textContent), 'the scope row names the area');
  h.pick('region');
  eq(btn.hidden, true, 'no area picked');
});

test('render: a used "Show charts" goes at once, before the charts answer (#1379 review F1)', async () => {
  const h = harness({ hash: '#/analytics?tab=growth&areas=area:0851' });
  await h.run();
  const btn = h.one('growth-an-area-scope');
  eq(btn.hidden, false);
  let answer;
  h.hold = new Promise((r) => { answer = r; });
  btn.click();
  await flush(); await flush();
  eq(h.one('growth-an').getAttribute('aria-busy'), 'true', 'the charts already answered');
  eq(btn.hidden, true, 'the used button stays up while the charts load');
  answer();
  await flush(); await flush();
  eq(btn.hidden, true);
  // Back to the whole network: the button is offered again for the picked area.
  h.one('growth-an-scope-clear').click();
  eq(btn.hidden, false, 'the button did not come back with the scope cleared');
  await flush(); await flush();
  eq(btn.hidden, false);
});

test('render: on a phone a pick scrolls the picked row clear of the bars; a load, a deep link, a level or a wide screen does not (#1379 review N3)', async () => {
  // A 560 px window, a 64 px top bar and a 70 px bottom nav (the name
  // cell's scroll margins); row i of the table at 300 + 30 i px.
  const rowAt = (cell) => { const tr = cell.parentNode; const i = tr.parentNode.children.indexOf(tr); return { top: 300 + 30 * i, bottom: 330 + 30 * i }; };
  const phone = (h) => {
    h.scrolls = [];
    h.win.innerHeight = 560;
    h.win.scrollBy = (x, y) => h.scrolls.push([x, y]);
    h.win.getComputedStyle = () => ({ scrollMarginTop: '64px', scrollMarginBottom: '70px' });
    return h;
  };
  El.prototype.getBoundingClientRect = function () { return rowAt(this); };
  try {
    const deep = phone(harness({ hash: '#/analytics?tab=growth&areas=area:0411', narrow: true }));
    await deep.run();
    eq(deep.selectedCodes(), ['0411']);
    eq(deep.scrolls, [], 'a deep link scrolled');
    deep.pick('area:0460'); // not in the table: nothing picked, nothing scrolled
    eq(deep.scrolls, []);
    deep.pick('area:0851'); // row 0 at 300-330: already clear of both bars
    eq(deep.scrolls, [], 'a row in view scrolled');
    deep.pick('area:0411'); // row 4 at 420-450: clear of the 490 px line
    eq(deep.scrolls, []);
    deep.pick('region'); // a level: nothing picked
    eq(deep.scrolls, []);
    deep.pick('region:1083'); // row 4 of the regions: clear too
    eq(deep.scrolls, []);
    const low = phone(harness({ narrow: true, areas: () => Promise.resolve(areasResp({ regions: ['1081', '1082', '1083', '1084', '1085', '1086', '1087'].map((c) => area(c)) })) }));
    await low.run();
    const order = low.codes();
    eq(order.length, 7);
    low.pick('region:' + order[6]); // row 6 at 480-510: 20 px under the 490 px line
    eq(low.scrolls, [[0, 20]], 'the last row is left under the bottom nav');
    El.prototype.getBoundingClientRect = function () { const r = rowAt(this); return { top: r.top - 280, bottom: r.bottom - 280 }; };
    low.pick('region:' + order[0]); // row 0 at 20-50: under the 64 px top bar
    eq(low.scrolls, [[0, 20], [0, -44]], 'a row under the top bar');
    const wide = phone(harness({ narrow: false }));
    await wide.run();
    wide.pick('region:1084');
    eq(wide.selectedCodes(), ['1084']);
    eq(wide.scrolls, [], 'a wide screen scrolled');
    const css = /\.growth-an-area-table th\.growth-an-area-name \{ scroll-margin: 64px 0 calc\(12px \+ var\(--bottom-nav-reserve, 0px\)\); \}/;
    assert.ok(css.test(CSS), 'the name cell has no scroll margins for the bars');
  } finally {
    delete El.prototype.getBoundingClientRect;
  }
});

test('render: an area deep link is restored; a crafted one and an unknown code fall back and leave the URL', async () => {
  const h = harness({ hash: '#/analytics?tab=growth&areas=area:0813&range=30d' });
  await h.run();
  eq(h.one('growth-an-area-select').value, 'area:0813');
  eq(h.selectedCodes(), ['0813']);
  eq(h.params().areas, 'area:0813');
  const bad = harness({ hash: '#/analytics?tab=growth&areas=%3Cimg%3E' });
  await bad.run();
  eq(bad.params().areas, undefined);
  eq(bad.one('growth-an-area-select').value, 'region');
  const unknown = harness({ hash: '#/analytics?tab=growth&areas=area:0999' });
  await unknown.run();
  eq(unknown.params().areas, 'area', 'the level stays, the unknown code goes');
  eq(unknown.one('growth-an-area-select').value, 'area');
  eq(unknown.selectedCodes(), []);
});

test('render: names that arrive after the data replace the codes, with no request', async () => {
  const h = harness({ lateNames: true, hash: '#/analytics?tab=growth&scope=region:1081' });
  await h.run();
  eq(h.rows()[0].children[0].textContent, 'Region 1081');
  assert.ok(/Region 1081/.test(h.one('growth-an-scope-text').textContent));
  const n = h.requests.length;
  h.loadNames();
  await flush(); await flush();
  eq(h.rows()[0].children[0].textContent, 'Region Nordjylland');
  eq(h.one('growth-an-scope-text').textContent, 'Scope: Region Nordjylland');
  eq(h.requests.length, n);
});

test('render: a failed areas request is said in its section with a Retry; the charts are not touched', async () => {
  let fail = true;
  const h = harness({ areas: () => fail ? Promise.reject(Object.assign(new Error('x'), { status: 500 })) : Promise.resolve(areasResp()) });
  await h.run();
  assert.ok(/Could not load the areas/.test(h.one('growth-an-areas-sec').textContent));
  eq(h.rows().length, 0);
  fail = false;
  h.one('growth-an-area-retry').click();
  await flush(); await flush();
  eq(h.rows().length, 5);
  eq(h.requests.filter((r) => r[0].indexOf('/growth/areas') >= 0).length, 2);
});

test('render: DAGI off says there are no areas, with no selector', async () => {
  const h = harness({ areas: () => Promise.resolve({ role: 'repeater', available: false, regions: [], areas: [], unplaced: [] }) });
  await h.run();
  assert.ok(/no Danish areas/.test(h.one('growth-an-areas-sec').textContent));
  eq(h.one('growth-an-area-select').hidden, true);
});

// ── 6. wiring ──
test('analytics.js: the Growth tab owns the areas key', () => {
  const a = fs.readFileSync(path.join(__dirname, 'public/analytics.js'), 'utf8');
  const m = a.match(/'growth': \[([^\]]*)\]/);
  eq(m[1].split(',').map((s) => s.trim().replace(/'/g, '')), G.URL_PARAMS.slice());
  assert.ok(/^run test-1038-growth-area\.js$/m.test(fs.readFileSync(path.join(__dirname, 'test-all.sh'), 'utf8')));
});

test('style.css: the area table and selector use tokens only, with 44 px targets', () => {
  const rules = CSS.slice(CSS.indexOf('/* #1038 M3 growth areas */'), CSS.indexOf('/* /#1038 M3 growth areas */')).replace(/\/\*[\s\S]*?\*\//g, '');
  assert.ok(rules.length > 100, 'no M3 block');
  assert.ok(!/#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(/.test(rules), 'a literal colour');
  assert.ok(/\.growth-an-area-select \{[^}]*min-height: 44px/.test(rules), 'select 44 px');
  assert.ok(/\.growth-an-table-wrap \{[^}]*overflow-x: auto/.test(rules), 'the table scrolls in its box');
});

// ── 7. perf ──
function bigAreas() {
  const months = [];
  for (let i = 0; i < 24; i++) months.push(new Date(Date.UTC(2025, i, 1)).toISOString().slice(0, 7));
  const kommuner = [];
  for (let k = 0; k < 99; k++) kommuner.push(area(String(101 + k * 9).padStart(4, '0'), months.map((m, i) => [m, (k * 7 + i * 3) % 11])));
  return areasResp({ areas: kommuner });
}
const median = (fn, n) => { const t = []; for (let i = 0; i < n; i++) { const s = process.hrtime.bigint(); fn(); t.push(Number(process.hrtime.bigint() - s) / 1e6); } return t.sort((a, b) => a - b)[n >> 1]; };

// The budget is loose on purpose: in a vm context every global lookup
// (Number, isFinite) goes through the sandbox, about ten times a page's cost
// (M2's dailyModel misses its 10 ms here on the base branch too). The page
// budget is asserted in the browser (test-1038-growth-area-e2e.js).
test('perf: areaModel for 99 kommuner x 13 months in under 50 ms in a vm (median of 20)', () => {
  const r = bigAreas();
  const v = view({ areas: 'area', range: '1y' });
  const t = median(() => G.areaModel(r, v, NOW, label), 20);
  console.log('    areaModel 99 kommuner x 13 months: ' + t.toFixed(2) + ' ms (median)');
  const m = G.areaModel(r, v, NOW, label);
  eq([m.rows.length, m.months.length], [99, 13]);
  for (let i = 1; i < m.rows.length; i++) assert.ok(m.rows[i - 1].total >= m.rows[i].total, 'not sorted by growth');
  assert.ok(t < 50);
});

test('perf: render switches area 100 times with no request and no table rebuild', async () => {
  const h = harness({ areas: () => Promise.resolve(bigAreas()), hash: '#/analytics?tab=growth&areas=area&range=1y' });
  await h.run();
  eq(h.rows().length, 99);
  const n = h.requests.length;
  const first = h.rows()[0];
  const codes = h.codes();
  const s = process.hrtime.bigint();
  for (let i = 0; i < 100; i++) h.pick('area:' + codes[i % 99]);
  const ms = Number(process.hrtime.bigint() - s) / 1e6;
  console.log('    100 area switches in the fake DOM: ' + ms.toFixed(1) + ' ms');
  assert.strictEqual(h.rows()[0], first, 'rebuilt');
  await flush(); await flush();
  eq(h.requests.length, n);
});

(async () => {
  for (const [name, fn] of queue) {
    try { await fn(); passed++; console.log('  ✅ ' + name); }
    catch (e) { failed++; console.log('  ❌ ' + name + '\n     ' + (e && e.stack || e).split('\n').slice(0, 4).join('\n     ')); }
  }
  console.log('\n#1038 M3 growth per area: ' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})();
