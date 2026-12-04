/**
 * Unit tests for public/dagi-choropleth.js (#1002 M3), the choropleth of
 * the Analytics › Areas (DAGI) comparison.
 *
 * The real file runs in a vm sandbox (tests/fake-dom.js); Leaflet and the
 * polygon fetch are recording fakes. The polygon answers are in
 * GET /api/config/dagi/polygons' shape (rings: [lon0, lat0, dlon, dlat, …]
 * in quantum degrees), and the decoder is the real DagiFilter.decodeRings
 * (public/dagi-filter.js), not a copy.
 */
'use strict';
const assert = require('assert');
const { makeDoc, loadPublic, flush } = require('./tests/fake-dom');
const { fakeLeaflet } = require('./tests/fake-leaflet');

let passed = 0, failed = 0;
const queue = [];
function test(name, fn) { queue.push([name, fn]); }
// The module runs in another vm realm: compare its arrays by value.
const plain = (v) => JSON.parse(JSON.stringify(v));
// (Node 26 rejects an explicit undefined message, so it is passed only when given.)
const eq = (a, b, m) => (m === undefined ? assert.deepStrictEqual(plain(a), b) : assert.deepStrictEqual(plain(a), b, m));

const doc = makeDoc();
const filterWin = loadPublic('dagi-filter.js', { document: doc });
const decodeRings = filterWin.DagiFilter.decodeRings;
const C = loadPublic('dagi-choropleth.js', { document: doc }).DagiChoropleth;
const T = C._test;

/* ---------- 1. the scale ---------- */

test('quantile edges: ten distinct values give two per class', () => {
  const v = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
  eq(T.quantileEdges(v, 5), [2, 4, 6, 8]);
  eq(v.map((x) => T.classOf(x, [2, 4, 6, 8])), [0, 0, 1, 1, 2, 2, 3, 3, 4, 4]);
});

test('class edges are upper-inclusive: a value equal to an edge stays in the lower class', () => {
  const e = [2, 4, 6, 8];
  assert.strictEqual(T.classOf(2, e), 0);
  assert.strictEqual(T.classOf(2.0000001, e), 1);
  assert.strictEqual(T.classOf(8, e), 3);
  assert.strictEqual(T.classOf(8.01, e), 4);
  assert.strictEqual(T.classOf(-5, e), 0);
  assert.strictEqual(T.classOf(1e9, e), 4);
});

test('quantile edges ignore the input order and never alter the caller\'s array', () => {
  const v = [10, 1, 9, 2, 8, 3, 7, 4, 6, 5];
  const copy = v.slice();
  eq(T.quantileEdges(v, 5), [2, 4, 6, 8]);
  assert.deepStrictEqual(v, copy);
});

test('tied edges collapse: many zeros and a few values give fewer classes, never an empty one', () => {
  const v = [0, 0, 0, 0, 0, 0, 0, 1, 2, 3];
  const e = T.quantileEdges(v, 5);
  eq(e, [0, 1]);
  eq(v.map((x) => T.classOf(x, e)), [0, 0, 0, 0, 0, 0, 0, 1, 2, 2]);
});

test('the top edge never equals the largest value (no class is left empty at the top)', () => {
  eq(T.quantileEdges([15, 22], 5), [15]);
  eq(T.quantileEdges([1, 1, 1, 9], 5), [1]);
});

test('one value or all equal: one class; none: no edges', () => {
  eq(T.quantileEdges([4], 5), []);
  eq(T.quantileEdges([3, 3, 3], 5), []);
  eq(T.quantileEdges([], 5), []);
});

test('the colour slot spreads the classes over the five-step ramp', () => {
  eq([0, 1, 2, 3, 4].map((b) => T.rampSlot(b, 5)), [1, 2, 3, 4, 5]);
  eq([0, 1, 2].map((b) => T.rampSlot(b, 3)), [1, 3, 5]);
  eq([0, 1].map((b) => T.rampSlot(b, 2)), [1, 5]);
  assert.strictEqual(T.rampSlot(0, 1), 3, 'a single class takes the middle step');
});

const ROWS = [
  { code: '0101', name: 'København', v: 22.04 },
  { code: '0147', name: 'Frederiksberg', v: 41.33 },
  { code: '0751', name: 'Aarhus', v: 15.14 },
  { code: '0851', name: 'Aalborg', v: 4.51 },
  { code: '0561', name: 'Esbjerg', v: 0.96 },
  { code: '0400', name: 'Bornholm', v: 0.95 },
  { code: '0411', name: 'Christiansø', outsideKommune: true, v: 286 },
  { code: '0153', name: 'Brøndby', v: null },
];
const valueOf = (r) => r.v;

test('Christiansø (outside the kommune division) is left out of the scale and drawn in the no-data colour', () => {
  const s = T.scale(ROWS, valueOf);
  assert.ok(!s.values.includes(286), 'Christiansø\'s value in the scale');
  assert.strictEqual(s.max, 41.33, 'the top edge is Frederiksberg, not Christiansø');
  assert.strictEqual(s.slotOf.get('0411'), 0, 'Christiansø coloured');
  assert.strictEqual(T.colorVar(s.slotOf.get('0411')), '--dagi-choro-none');
});

test('a row with no value (null, NaN, missing) is no data, and is out of the scale', () => {
  const rows = ROWS.concat([{ code: 'x1', v: NaN }, { code: 'x2' }, { code: 'x3', v: '' }]);
  const s = T.scale(rows, valueOf);
  ['0153', 'x1', 'x2', 'x3'].forEach((k) => assert.strictEqual(s.slotOf.get(k), 0, k));
  assert.strictEqual(s.values.length, 6);
  assert.strictEqual(T.colorVar(0), '--dagi-choro-none');
});

test('zero is data, not no data: it takes the lowest class', () => {
  const s = T.scale([{ code: 'a', v: 0 }, { code: 'b', v: 3 }, { code: 'c', v: 9 }], valueOf);
  assert.strictEqual(s.slotOf.get('a'), 1);
  assert.notStrictEqual(T.colorVar(s.slotOf.get('a')), '--dagi-choro-none');
});

test('colour on the unrounded value: 0.95 and 0.96 per 100 km² land in different classes when an edge falls between', () => {
  const rows = [0.94, 0.95, 0.96, 0.97, 1.5, 2, 3, 4, 5, 6].map((v, i) => ({ code: 'r' + i, v }));
  const s = T.scale(rows, valueOf);
  eq(s.edges, [0.95, 0.97, 2, 4]);
  assert.notStrictEqual(s.slotOf.get('r1'), s.slotOf.get('r2'), '0.95 and 0.96 share a colour');
});

test('a tiny area with a huge density (#1069 N4) takes the top class without pushing the others into the bottom one', () => {
  // Nine ordinary densities and one postnummer of 0.88 km² with a repeater (113.6 per 100 km²).
  const rows = [0.2, 0.5, 0.8, 1.1, 1.4, 1.7, 2.0, 2.3, 2.6, 113.6].map((v, i) => ({ code: 'p' + i, v }));
  const s = T.scale(rows, valueOf);
  assert.strictEqual(s.slotOf.get('p9'), 5, 'the outlier is not in the top class');
  const slots = new Set(rows.slice(0, 9).map((r) => s.slotOf.get(r.code)));
  eq([...slots].sort(), [1, 2, 3, 4, 5], 'the ordinary areas do not spread over the ramp');
  // A linear scale on the same values would put all nine in its first fifth.
  assert.ok(rows.slice(0, 9).every((r) => r.v < 113.6 / 5));
});

test('colorVar maps slots 1..5 to the ramp and anything else to no data', () => {
  eq([1, 2, 3, 4, 5].map(T.colorVar), ['--dagi-choro-1', '--dagi-choro-2', '--dagi-choro-3', '--dagi-choro-4', '--dagi-choro-5']);
  [0, 6, -1, undefined, null].forEach((x) => assert.strictEqual(T.colorVar(x), '--dagi-choro-none'));
});

test('the legend: one item per class with its range in the metric\'s own format, then no data', () => {
  const s = T.scale(ROWS, valueOf);
  const fmt = (v) => v.toFixed(2);
  const items = T.legend(s, fmt);
  assert.strictEqual(items.length, 6);
  eq(items.map((i) => i.cssVar), ['--dagi-choro-1', '--dagi-choro-2', '--dagi-choro-3', '--dagi-choro-4', '--dagi-choro-5', '--dagi-choro-none']);
  assert.strictEqual(items[0].label, '0.95 – 0.96');
  assert.strictEqual(items[4].label, '41.33', 'a class of one value is that value');
  assert.strictEqual(items[5].label, 'No data');
  // the classes cover the values without a gap: each "from" is the
  // smallest value in that class
  eq(items.slice(0, 5).map((i) => i.from), [0.95, 4.51, 15.14, 22.04, 41.33]);
});

test('the legend says when nothing has a value', () => {
  const items = T.legend(T.scale([{ code: 'a', v: null }], valueOf), String);
  eq(items.map((i) => i.label), ['No data']);
});

/* ---------- 2. the layer ---------- */

// Two kommuner plus Christiansø and a grouped postnummer (two features with
// one group key), in the polygon endpoint's shape.
function polygons(layer) {
  const sq = (lon, lat) => [lon, lat, 10, 0, 0, 10, -10, 0];
  return {
    layer, param: layer, credit: 'Indeholder data fra Klimadatastyrelsen, DAGI <b>x</b>', quantum: 0.001,
    encoding: 'rings', features: [
      { code: '0101', name: 'København', rings: [sq(12500, 55600)] },
      { code: '0411', name: 'Christiansø', rings: [sq(15180, 55320)] },
      { code: '0751', name: 'Aarhus', rings: [sq(10100, 56100), sq(10300, 56300)] },
      { code: '1050', name: 'København K', group: '1050', rings: [sq(12560, 55670)] },
      { code: '1051', name: 'København K', group: '1050', rings: [sq(12570, 55680)] },
    ],
  };
}

function instance(opts) {
  opts = opts || {};
  const { L, map, made } = fakeLeaflet();
  const fetched = [];
  const vars = Object.assign({ '--dagi-choro-1': 'c1', '--dagi-choro-2': 'c2', '--dagi-choro-3': 'c3', '--dagi-choro-4': 'c4', '--dagi-choro-5': 'c5', '--dagi-choro-none': 'cn', '--border': 'cb' }, opts.vars || {});
  const picked = [];
  const ch = C.create({
    L, map, doc,
    fetchJson: (q) => { fetched.push(q); return opts.fail ? Promise.reject(new Error('HTTP 500')) : Promise.resolve(polygons(q.replace(/^layer=/, ''))); },
    decode: decodeRings,
    readVar: (n) => vars[n] || '',
    escape: (s) => String(s).replace(/</g, '&lt;').replace(/>/g, '&gt;'),
    onPick: (key) => picked.push(key),
  });
  return { ch, L, map, made, fetched, vars, picked };
}

const KROWS = [
  { code: '0101', name: 'København', v: 22 },
  { code: '0411', name: 'Christiansø', outsideKommune: true, v: 1 },
  { code: '0751', name: 'Aarhus', v: 15 },
];

test('show() fetches the layer once and draws one polygon per row key (a group\'s features in one shape)', async () => {
  const w = instance();
  await w.ch.show('kommune', KROWS, valueOf, String);
  assert.deepStrictEqual(w.fetched, ['layer=kommune']);
  assert.strictEqual(w.made.length, 4, 'one polygon per row key: 0101, 0411, 0751, 1050');
  const aarhus = w.made.find((p) => p.key === '0751');
  assert.strictEqual(aarhus.rings.length, 2, 'both Aarhus rings in one shape');
  const grp = w.made.find((p) => p.key === '1050');
  assert.strictEqual(grp.rings.length, 2, 'the street-postcode group is one shape');
  const ll = aarhus.rings[0][0];
  assert.ok(ll instanceof w.L.LatLng, 'the decoder makes the LatLngs the shape keeps: ' + JSON.stringify(ll));
  assert.ok(Math.abs(ll.lat - 56.1) < 1e-9 && Math.abs(ll.lng - 10.1) < 1e-9, 'decoded by DagiFilter.decodeRings: ' + JSON.stringify(ll));
  const made = w.made.length;
  await w.ch.show('kommune', KROWS, valueOf, String);
  assert.deepStrictEqual(w.fetched, ['layer=kommune'], 'a second show of the same layer fetched again');
  assert.strictEqual(w.made.length, made, 'a second show of the same layer drew new shapes instead of restyling');
});

test('back to a layer drawn before: its polygons are not fetched again', async () => {
  const w = instance();
  await w.ch.show('kommune', KROWS, valueOf, String);
  await w.ch.show('region', [{ code: '0101', v: 1 }], valueOf, String);
  await w.ch.show('kommune', KROWS, valueOf, String);
  assert.deepStrictEqual(w.fetched, ['layer=kommune', 'layer=region']);
});

test('the fill colours come from the ramp variables; Christiansø and a row-less shape get the no-data colour', async () => {
  const w = instance();
  await w.ch.show('kommune', KROWS, valueOf, String);
  const by = (k) => w.made.find((p) => p.key === k).style.fillColor;
  assert.strictEqual(by('0751'), 'c1');
  assert.strictEqual(by('0101'), 'c5');
  assert.strictEqual(by('0411'), 'cn');
  assert.strictEqual(by('1050'), 'cn', 'a shape with no row is no data');
});

test('the no-data colour falls back to --border when --dagi-choro-none is unset', async () => {
  const w = instance({ vars: { '--dagi-choro-none': '' } });
  await w.ch.show('kommune', KROWS, valueOf, String);
  assert.strictEqual(w.made.find((p) => p.key === '0411').style.fillColor, 'cb');
});

test('restyle() (a metric change) recolours the same polygons with setStyle and fetches nothing', async () => {
  const w = instance();
  await w.ch.show('kommune', KROWS, valueOf, String);
  const before = w.made.slice();
  const calls = before.map((p) => p.styleCalls);
  w.ch.restyle([{ code: '0101', v: 1 }, { code: '0751', v: 9 }, { code: '0411', outsideKommune: true, v: 99 }], valueOf, String);
  assert.deepStrictEqual(w.fetched, ['layer=kommune']);
  assert.strictEqual(w.made.length, before.length, 'new polygons made');
  assert.strictEqual(w.made.find((p) => p.key === '0101').style.fillColor, 'c1');
  assert.strictEqual(w.made.find((p) => p.key === '0751').style.fillColor, 'c5');
  assert.ok(w.made.every((p, i) => (p.styleCalls || 0) === (calls[i] || 0) + 1), 'every polygon restyled once');
});

test('the DAGI credit is the layer\'s Leaflet attribution, escaped', async () => {
  const w = instance();
  await w.ch.show('kommune', KROWS, valueOf, String);
  const grp = w.map.layers.find((l) => l.list);
  assert.ok(grp, 'no feature group on the map');
  assert.strictEqual(grp.attribution, 'Indeholder data fra Klimadatastyrelsen, DAGI &lt;b&gt;x&lt;/b&gt;');
});

test('the tooltip is a DOM node with textContent (a name cannot inject markup)', async () => {
  const w = instance();
  const rows = [{ code: '0751', name: '<img src=x onerror=alert(1)>', v: 3 }];
  await w.ch.show('kommune', rows, valueOf, (v) => v.toFixed(2));
  const p = w.made.find((x) => x.key === '0751');
  const grp = w.map.layers.find((l) => l.list);
  assert.strictEqual(typeof grp.tooltip, 'function', 'the tooltip DOM is built at draw time, not when it opens');
  const tip = grp.tooltip(p); // Leaflet calls a group's content function with the shape under the pointer
  assert.ok(tip && typeof tip.tagName === 'string', 'tooltip is not an element');
  assert.ok(tip.textContent.includes('<img src=x onerror=alert(1)>'));
  assert.ok(tip.textContent.includes('3.00'), 'the value in the metric\'s format: ' + tip.textContent);
  assert.ok(!tip.all().some((e) => e.tagName === 'IMG'), 'markup became an element');
  w.ch.restyle([{ code: '0751', name: 'Aarhus', v: 7 }], valueOf, (v) => v.toFixed(2));
  const again = grp.tooltip(p).textContent;
  assert.ok(again.includes('Aarhus') && again.includes('7.00'), 'the tooltip does not follow a restyle: ' + again);
});

test('show() and restyle() read each colour variable once, not once per shape; a draw makes the shapes in their colours', async () => {
  const w = instance();
  const reads = [];
  const orig = w.vars;
  const ch = C.create({ L: w.L, map: w.map, doc, fetchJson: () => Promise.resolve(polygons('kommune')), decode: decodeRings,
    readVar: (n) => { reads.push(n); return orig[n] || ''; }, escape: String });
  await ch.show('kommune', KROWS, valueOf, String);
  const per = (n) => reads.filter((x) => x === n).length;
  assert.strictEqual(per('--text-muted'), 1, 'outline reads in one show(): ' + per('--text-muted'));
  assert.strictEqual(per('--dagi-choro-5'), 1, '--dagi-choro-5 reads in one show(): ' + per('--dagi-choro-5'));
  const made = w.made.filter((p) => p.key);
  assert.ok(made.every((p) => !p.styleCalls), 'a setStyle pass right after the draw: the shapes are made in their colours');
  ch.restyle(KROWS, valueOf, String);
  assert.strictEqual(per('--text-muted'), 2, 'outline reads after a restyle: ' + per('--text-muted'));
  assert.strictEqual(per('--dagi-choro-5'), 2, '--dagi-choro-5 reads after a restyle: ' + per('--dagi-choro-5'));
});

test('each shape carries a class with its key (for the browser check), stripped to word characters', async () => {
  const w = instance();
  await w.ch.show('kommune', KROWS, valueOf, String);
  assert.strictEqual(w.made.find((p) => p.key === '0411').style.className, 'dagi-choro-shape dagi-choro-k-0411');
  w.made.forEach((p) => assert.ok(/^dagi-choro-shape dagi-choro-k-[\w-]+$/.test(p.style.className), p.style.className));
});

test('each shape keeps the decoder\'s LatLngs and bounds, so Leaflet converts no vertex a second time (#1002 M3 perf)', async () => {
  const w = instance();
  await w.ch.show('kommune', KROWS, valueOf, String);
  const resp = polygons('kommune');
  const shapes = w.made.filter((p) => p.key);
  assert.strictEqual(shapes.length, 4);
  shapes.forEach((p) => {
    assert.ok(p.proto, p.key + ': made with L.polygon, not the choropleth\'s Polygon subclass');
    const feats = resp.features.filter((f) => String(f.group || f.code) === p.key);
    eq(p.bounds, plain(decodeRings({ quantum: resp.quantum, features: feats }).bounds), p.key + ': bounds');
    assert.ok(p.rings.every((r) => r.every((v) => v instanceof w.L.LatLng)), p.key + ': a vertex is not an L.LatLng');
  });
});

test('one tooltip for the whole map (sticky), none per shape (#1002 M3 perf)', async () => {
  const w = instance();
  await w.ch.show('kommune', KROWS, valueOf, String);
  const grp = w.map.layers.find((l) => l.list);
  assert.ok(grp.proto, 'the group is a plain L.featureGroup, not the choropleth\'s subclass');
  assert.strictEqual(typeof grp.tooltip, 'function');
  assert.strictEqual(grp.tooltipOptions && grp.tooltipOptions.sticky, true, 'not sticky');
  assert.ok(w.made.every((p) => p.tooltip === null), 'a shape has its own tooltip');
  const tip = grp.tooltip(w.made.find((p) => p.key === '1050'));
  assert.ok(tip.textContent.length > 0, 'a shape with no row has no tooltip text');
});

test('a click on a shape picks that row\'s key', async () => {
  const w = instance();
  await w.ch.show('kommune', KROWS, valueOf, String);
  w.made.find((p) => p.key === '0751').handlers.click();
  assert.deepStrictEqual(w.picked, ['0751']);
});

test('a new layer replaces the old one; a failed fetch draws nothing and asks again next time', async () => {
  const w = instance();
  await w.ch.show('kommune', KROWS, valueOf, String);
  const first = w.map.layers.find((l) => l.list);
  await w.ch.show('region', [{ code: '0101', v: 1 }], valueOf, String);
  assert.ok(w.map.removed.includes(first), 'the kommune layer is still on the map');
  assert.deepStrictEqual(w.fetched, ['layer=kommune', 'layer=region']);
  const f = instance({ fail: true });
  await assert.rejects(f.ch.show('kommune', KROWS, valueOf, String));
  assert.strictEqual(f.map.layers.length, 0);
  await assert.rejects(f.ch.show('kommune', KROWS, valueOf, String));
  assert.deepStrictEqual(f.fetched, ['layer=kommune', 'layer=kommune']);
});

// A fetch the test answers by hand: the polygon request stays in flight.
function pending() {
  const { L, map, made } = fakeLeaflet();
  const fetched = [], waits = [];
  const ch = C.create({
    L, map, doc, decode: decodeRings, readVar: () => 'x', escape: String,
    fetchJson: (q) => { fetched.push(q); return new Promise((res, rej) => waits.push({ res, rej, q })); },
  });
  return { ch, map, made, fetched, waits };
}

test('a second show() of the same layer during the load waits on the same request (F2): one fetch, one drawing', async () => {
  const w = pending();
  const a = w.ch.show('kommune', KROWS, valueOf, String);
  const b = w.ch.show('kommune', KROWS, valueOf, String); // Show → Hide → Show, or a re-render, mid-load
  assert.deepStrictEqual(w.fetched, ['layer=kommune'], 'a second request for the same layer');
  w.waits[0].res(polygons('kommune'));
  await Promise.all([a, b]);
  assert.deepStrictEqual(w.fetched, ['layer=kommune']);
  assert.strictEqual(w.map.layers.filter((l) => l.list).length, 1, 'drawn twice');
  assert.strictEqual(w.made.length, 4);
  await w.ch.show('kommune', KROWS, valueOf, String);
  assert.deepStrictEqual(w.fetched, ['layer=kommune'], 'fetched again after the answer');
});

test('a failed in-flight request is dropped from the cache: both waiting shows fail, and the next show asks again', async () => {
  const w = pending();
  const a = w.ch.show('kommune', KROWS, valueOf, String);
  const b = w.ch.show('kommune', KROWS, valueOf, String);
  w.waits[0].rej(new Error('HTTP 500'));
  await assert.rejects(a);
  await assert.rejects(b);
  assert.deepStrictEqual(w.fetched, ['layer=kommune']);
  const c = w.ch.show('kommune', KROWS, valueOf, String);
  c.catch(() => {}); // awaited below; a red run must fail on the assert, not on an unhandled rejection
  assert.deepStrictEqual(w.fetched, ['layer=kommune', 'layer=kommune'], 'a failed answer was kept');
  w.waits[1].res(polygons('kommune'));
  await c;
  assert.strictEqual(w.made.length, 4);
});

test('restyle() also re-reads the outline colour (--text-muted), not only the fills (F6)', async () => {
  const w = instance({ vars: { '--text-muted': 'm-light' } });
  await w.ch.show('kommune', KROWS, valueOf, String);
  assert.ok(w.made.every((p) => p.style.color === 'm-light'), 'outline at draw time');
  w.vars['--text-muted'] = 'm-dark';
  w.vars['--dagi-choro-5'] = 'c5-dark';
  w.ch.restyle(KROWS, valueOf, String);
  assert.ok(w.made.every((p) => p.style.color === 'm-dark'), 'the outline kept the old theme: ' + w.made.map((p) => p.style.color));
  assert.strictEqual(w.made.find((p) => p.key === '0101').style.fillColor, 'c5-dark');
});

test('themeSignature() covers every colour variable the map reads, and moves when one changes', async () => {
  eq(C.THEME_VARS, ['--dagi-choro-1', '--dagi-choro-2', '--dagi-choro-3', '--dagi-choro-4', '--dagi-choro-5', '--dagi-choro-none', '--dagi-gap', '--border', '--text-muted']);
  const w = instance();
  const s0 = w.ch.themeSignature();
  assert.strictEqual(w.ch.themeSignature(), s0, 'not stable');
  for (const n of C.THEME_VARS) {
    const before = w.ch.themeSignature();
    w.vars[n] = 'changed-' + n;
    assert.notStrictEqual(w.ch.themeSignature(), before, n + ' does not move the signature');
  }
});

test('only the latest show() draws: an older answer for another layer is dropped', async () => {
  const w = instance();
  const a = w.ch.show('kommune', KROWS, valueOf, String);
  const b = w.ch.show('region', [{ code: '0101', v: 1 }], valueOf, String);
  await Promise.all([a, b]);
  const groups = w.map.layers.filter((l) => l.list);
  assert.strictEqual(groups.length, 1);
  assert.strictEqual(w.ch.layer(), 'region');
});

test('timing: decode and draw are measured and kept for the perf check', async () => {
  const w = instance();
  await w.ch.show('kommune', KROWS, valueOf, String);
  const t = w.ch.timing();
  assert.ok(t && typeof t.decodeMs === 'number' && typeof t.drawMs === 'number', JSON.stringify(t));
  assert.strictEqual(t.layer, 'kommune');
  assert.strictEqual(t.shapes, 4);
  assert.strictEqual(t.paintMs, null, 'no animation frames in node: no paint time');
});

test('timing: paintMs is set two animation frames after the draw', async () => {
  const frames = [];
  const C2 = loadPublic('dagi-choropleth.js', { document: doc, requestAnimationFrame: (fn) => frames.push(fn) }).DagiChoropleth;
  const { L, map } = fakeLeaflet();
  const ch = C2.create({ L, map, doc, fetchJson: () => Promise.resolve(polygons('kommune')), decode: decodeRings, readVar: () => 'x', escape: String });
  await ch.show('kommune', KROWS, valueOf, String);
  assert.strictEqual(ch.timing().paintMs, null);
  frames.shift()();
  assert.strictEqual(ch.timing().paintMs, null, 'set after one frame');
  frames.shift()();
  assert.ok(ch.timing().paintMs >= ch.timing().decodeMs + ch.timing().drawMs, JSON.stringify(ch.timing()));
});

/* ---------- 3. the gap mode (#1034 M2) ---------- */

const GROWS = [
  { code: '0101', name: 'København', g: 0 },
  { code: '0411', name: 'Christiansø', outsideKommune: true, g: 1 },
  { code: '0751', name: 'Aarhus', g: 1 },
];
const gapOf = (r) => r.g;
const gapFmt = (v) => (v ? 'No observer' : 'Other areas');

test('#1034 gap scale: a gap area takes the gap colour, any other the no-data colour; Christiansø is a kommune like any other', () => {
  const s = T.gapScale(GROWS, gapOf);
  assert.strictEqual(s.gap, true);
  assert.strictEqual(s.count, 2);
  assert.strictEqual(T.colorVar(s.slotOf.get('0751')), '--dagi-gap');
  assert.strictEqual(T.colorVar(s.slotOf.get('0411')), '--dagi-gap', 'Christiansø left out of the gap colour');
  assert.strictEqual(T.colorVar(s.slotOf.get('0101')), '--dagi-choro-none');
  // scaleFor picks the mode; without it, the quantiles as before.
  assert.strictEqual(T.scaleFor(GROWS, gapOf, { gap: true }).gap, true);
  assert.ok(!T.scaleFor(GROWS, gapOf).gap);
  assert.ok(!T.scaleFor(GROWS, gapOf, null).gap);
});

test('#1034 gap legend: the gap colour with its count, then the other areas', () => {
  const items = T.legend(T.gapScale(GROWS, gapOf), gapFmt);
  eq(items.map((i) => [i.cssVar, i.label]), [['--dagi-gap', 'No observer (2)'], ['--dagi-choro-none', 'Other areas']]);
  eq(T.legend(T.gapScale([], gapOf), gapFmt).map((i) => i.label), ['No observer (0)', 'Other areas']);
});

test('#1034 show() and restyle() in the gap mode: two colours on the same shapes, no request', async () => {
  const w = instance({ vars: { '--dagi-gap': 'gp' } });
  await w.ch.show('kommune', KROWS, valueOf, String);
  const before = w.made.slice();
  w.ch.restyle(GROWS, gapOf, gapFmt, { gap: true });
  assert.deepStrictEqual(w.fetched, ['layer=kommune']);
  assert.strictEqual(w.made.length, before.length, 'new polygons made');
  const by = (k) => w.made.find((p) => p.key === k).style.fillColor;
  assert.strictEqual(by('0751'), 'gp');
  assert.strictEqual(by('0411'), 'gp');
  assert.strictEqual(by('0101'), 'cn');
  // a draw in the gap mode (a new layer) colours the same way
  const w2 = instance({ vars: { '--dagi-gap': 'gp' } });
  await w2.ch.show('kommune', GROWS, gapOf, gapFmt, { gap: true });
  assert.strictEqual(w2.made.find((p) => p.key === '0751').style.fillColor, 'gp');
  assert.strictEqual(w2.made.find((p) => p.key === '0101').style.fillColor, 'cn');
  eq(w2.ch.legend(gapFmt).map((i) => i.label), ['No observer (2)', 'Other areas']);
  // back to a metric: the quantile ramp again
  w2.ch.restyle(KROWS, valueOf, String);
  assert.strictEqual(w2.made.find((p) => p.key === '0101').style.fillColor, 'c5');
});

/* ---------- 3. #1119: the population line ---------- */

// The tooltip's lines, as the browser shows them (name, value, population).
const lines = (tip) => tip.children.map((c) => c.textContent);
const tipOf = (w, key) => w.map.layers.find((l) => l.list).tooltip(w.made.find((p) => p.key === key));

test('#1119 the tooltip\'s third line is the population, on every layer (kommune, postnummer, landsdel, region)', async () => {
  // Polygon keys per layer are the fixture's codes; the rows carry the
  // server's population (landsdel and region summed from kommuner, #1119).
  const cases = [
    ['kommune', [{ code: '0751', name: 'Aarhus', v: 3, population: 375000 }, { code: '0101', name: 'København', v: 9, population: 671714 }], '0751', 'Population: 375,000'],
    ['postnummer', [{ code: '1050', name: 'København K', group: '1050', v: 2, population: 63214 }], '1050', 'Population: 63,214'],
    ['landsdel', [{ code: '0751', name: 'Landsdel Østjylland', v: 1, population: 941602 }], '0751', 'Population: 941,602'],
    ['region', [{ code: '0101', name: 'Region Hovedstaden', v: 1, population: 1923614 }], '0101', 'Population: 1,923,614'],
  ];
  for (const [layer, rows, key, want] of cases) {
    const w = instance();
    await w.ch.show(layer, rows, valueOf, String);
    const ls = lines(tipOf(w, key));
    assert.strictEqual(ls.length, 3, layer + ': lines ' + JSON.stringify(ls));
    assert.strictEqual(ls[2], want, layer);
    assert.strictEqual(ls[0], rows.find((r) => String(r.group || r.code) === key).name, layer + ': the name stays first');
  }
});

test('#1119 an unknown population is a dash: missing, null, non-numeric, and a shape with no row', async () => {
  const w = instance();
  await w.ch.show('kommune', [{ code: '0751', name: 'Aarhus', v: 3 }, { code: '0101', name: 'København', v: 2, population: null },
    { code: '0411', name: 'Christiansø', outsideKommune: true, v: 1, population: 'x' }], valueOf, String);
  ['0751', '0101', '0411', '1050'].forEach((k) => assert.strictEqual(lines(tipOf(w, k))[2], 'Population: —', k));
  // Zero is a population, not unknown.
  w.ch.restyle([{ code: '0751', name: 'Aarhus', v: 3, population: 0 }], valueOf, String);
  assert.strictEqual(lines(tipOf(w, '0751'))[2], 'Population: 0');
});

test('#1119 the population follows a restyle (a new pass), and is textContent (no markup)', async () => {
  const w = instance();
  await w.ch.show('kommune', [{ code: '0751', name: 'Aarhus', v: 3, population: 375000 }], valueOf, String);
  w.ch.restyle([{ code: '0751', name: 'Aarhus', v: 3, population: 376123 }], valueOf, String);
  const tip = tipOf(w, '0751');
  assert.strictEqual(lines(tip)[2], 'Population: 376,123');
  assert.ok(tip.all().every((e) => ['DIV', 'STRONG'].includes(e.tagName)), 'an element other than text lines: ' + tip.all().map((e) => e.tagName));
});

test('#1119 the gap mode keeps the population line', async () => {
  const w = instance({ vars: { '--dagi-gap': 'gp' } });
  await w.ch.show('kommune', [{ code: '0751', name: 'Aarhus', population: 375000, gaps: ['no-observer'] }],
    (r) => (r.gaps ? 1 : 0), (v) => (v ? 'No observer' : 'Has one'), { gap: true });
  eq(lines(tipOf(w, '0751')), ['Aarhus', 'No observer', 'Population: 375,000']);
});

test('#1119 perf: a draw builds no tooltip DOM (no element is created per shape); the tooltip is made when it opens', async () => {
  const w = instance();
  let made = 0;
  const create = doc.createElement;
  doc.createElement = function (t) { made++; return create.call(this, t); };
  try {
    await w.ch.show('kommune', KROWS.map((r) => Object.assign({ population: 1000 }, r)), valueOf, String);
    w.ch.restyle(KROWS, valueOf, String);
    assert.strictEqual(made, 0, 'elements created during show()/restyle(): ' + made);
    tipOf(w, '0751');
    assert.strictEqual(made, 4, 'one tooltip = a div, the name, the value and the population: ' + made);
  } finally { doc.createElement = create; }
});

(async () => {
  console.log('\n=== dagi-choropleth.js (#1002 M3) ===');
  for (const [name, fn] of queue) {
    try { await fn(); await flush(); passed++; console.log('  ✅ ' + name); }
    catch (e) { failed++; console.log('  ❌ ' + name + ': ' + (e && e.stack || e)); }
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
