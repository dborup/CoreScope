/**
 * Unit tests (#1124 M3): public/elevation-range.js — the elevation colours'
 * range (fixed, auto, manual) and steps (2.5 / 5 m), chosen in the
 * elevation legend, for the canvas layer of public/elevation-raw-layer.js —
 * and its wiring in public/map-tile-providers.js (behind the
 * mc-elevation-raw flag).
 *
 * The real files run in vm contexts (elevation-raw-layer.js and
 * elevation-range.js in one; map-tile-providers.js in the overlay sandbox).
 *
 *   1. elev= state: parse and format round trip; anything else is null;
 *   2. colours: the fixed ramp is ElevationRaw.rampTable exactly (M2's
 *      parity stays the default); a range spreads the stops evenly over
 *      min..max and clamps outside it; no data is transparent;
 *   3. steps: every colour edge is a multiple of 2.5 m (25 dm), 5 m steps
 *      only at multiples of 5 m: the band edges fall on the contour lines;
 *      an aligned range's first and last band take the ramp's two ends;
 *   4. the auto range: p2..p98 of the heights inside the view only,
 *      widened to whole 2.5 m; the noticeable-change rule;
 *   5. the controller: a viewer's change recolours once, on the next frame,
 *      and is kept (address and browser; the default writes neither);
 *      while the map moves nothing is recoloured, when it stops the auto
 *      range recolours once and only if it changed noticeably; below zoom
 *      12 auto is the fixed ramp;
 *   6. the legend: real radio and range inputs with names, the handles'
 *      values in metres (aria-valuetext), keys move half metres, the
 *      handles keep 1 m apart; the scale gives flat ground most of the track;
 *   7. map-tile-providers.js: with the flag the canvas layer gets a
 *      controller that reads elev= (link before the kept choice) and writes
 *      it with replaceState; without the flag nothing (no controller, no
 *      elev= read or written); Reset All forgets elev=.
 */
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');
const { El, makeDoc } = require('./tests/fake-dom');
const { makeSandbox, buildControl } = require('./tests/map-overlay-sandbox');

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ✅ ' + name); }
  catch (e) { failed++; console.log('  ❌ ' + name + ': ' + (e && e.stack ? e.stack.split('\n').slice(0, 3).join(' | ') : e)); }
}

function loadRange(extra) {
  const ctx = Object.assign({ window: {}, console, Math, Number, String, JSON, Array, Object, Map, Uint8Array, Uint32Array, Int16Array,
    setTimeout: (fn) => fn() }, extra || {});
  vm.createContext(ctx);
  for (const f of ['elevation-raw-layer.js', 'elevation-range.js']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, 'public', f), 'utf8'), ctx, { filename: 'public/' + f });
  }
  return { R: ctx.window.ElevationRaw, E: ctx.window.ElevationRange, ctx };
}
const { R, E } = loadRange();

// The ramp as the page reads it (public/style.css's --dhm-elevation-<m>).
const CSS = fs.readFileSync(path.join(__dirname, 'public', 'style.css'), 'utf8');
const CSS_VARS = {};
for (const m of CSS.matchAll(/(--dhm-elevation-(\d+))\s*:\s*([^;]+);/g)) CSS_VARS[m[1]] = m[3];
const LEGEND_M = Object.keys(CSS_VARS).map(k => Number(k.split('-').pop())).sort((a, b) => a - b);
const STOPS = R.stopsFromCSS(LEGEND_M, n => CSS_VARS[n] || '');
const FIXED = R.rampTable(STOPS);
const at = (lut, m) => lut[Math.round(m * 10) + 32768];
const rgb = (u32) => Array.from(new Uint8Array(new Uint32Array([u32]).buffer).slice(0, 3));
const stopRGB = (i) => [STOPS[i].r, STOPS[i].g, STOPS[i].b];

console.log('\n=== #1124 M3 elevation range and steps ===');

// ── 1. elev= state ──────────────────────────────────────────────────────────
test('elev= parses and formats: fixed, auto, min_max, with _s2.5 / _s5 steps', () => {
  const cases = {
    'auto': { mode: 'auto', step: 0 },
    'fixed_s2.5': { mode: 'fixed', step: 2.5 },
    'auto_s5': { mode: 'auto', step: 5 },
    '12.5_48': { mode: 'manual', min: 12.5, max: 48, step: 0 },
    '-2.5_40_s2.5': { mode: 'manual', min: -2.5, max: 40, step: 2.5 },
    '-10_180_s5': { mode: 'manual', min: -10, max: 180, step: 5 },
  };
  for (const [s, st] of Object.entries(cases)) {
    assert.deepStrictEqual(JSON.parse(JSON.stringify(E.parseState(s))), st, s);
    assert.strictEqual(E.formatState(E.parseState(s)), s, 'round trip ' + s);
  }
  assert.ok(E.isDefault({ mode: 'fixed', step: 0 }));
  assert.ok(!E.isDefault({ mode: 'fixed', step: 2.5 }) && !E.isDefault({ mode: 'auto', step: 0 }));
});

test('elev= rejects anything else (bounds, half metres, span, tokens, length)', () => {
  for (const s of [null, undefined, '', 'Auto', 'fixed_', 'auto_s3', 'auto_s2.5_s5', '12_48_s', '12', '12_48_60',
    '12.25_48', '12_12.5', '48_12', '-11_40', '0_181', '1e1_40', '0x1_40', ' 1_40', '1_40 ', '12,5_48', 'manual',
    '0_10_s2.50', '1'.repeat(40) + '_1'.repeat(1)]) {
    assert.strictEqual(E.parseState(s), null, JSON.stringify(s));
  }
  assert.strictEqual(E.formatState(E.parseState('-0_5')), '0_5', '-0 is 0');
});

// ── 2. Colours ──────────────────────────────────────────────────────────────
test('fixed (the default) is the national ramp table exactly: M2 parity stays', () => {
  const st = E.parseState('fixed') || { mode: 'fixed', step: 0 };
  assert.deepStrictEqual(JSON.parse(JSON.stringify(E.effective(st, 15, { min: 0, max: 10 }))), { kind: 'fixed', step: 0 });
  assert.deepStrictEqual(JSON.parse(JSON.stringify(E.DEFAULT_STATE)), { mode: 'fixed', step: 0 });
});

test('a range spreads the stops evenly over min..max, clamps outside, keeps no data transparent', () => {
  const lut = E.rangeTable(STOPS, 10, 38, 0);
  const n = STOPS.length;
  assert.deepStrictEqual(rgb(at(lut, 10)), stopRGB(0), 'min is the first stop');
  assert.deepStrictEqual(rgb(at(lut, 38)), stopRGB(n - 1), 'max is the last stop');
  for (let i = 0; i < n; i++) assert.deepStrictEqual(rgb(at(lut, 10 + 28 * i / (n - 1))), stopRGB(i), 'stop ' + i);
  assert.deepStrictEqual(rgb(at(lut, -50)), stopRGB(0), 'below');
  assert.deepStrictEqual(rgb(at(lut, 170)), stopRGB(n - 1), 'above');
  assert.strictEqual(lut[0], 0, 'NODATA (index 0) transparent');
  assert.strictEqual(new Uint8Array(new Uint32Array([at(lut, 20)]).buffer)[3], 255, 'opaque');
  // Decimetre resolution: a 1.2 m span still has a dozen colours.
  const small = E.rangeTable(STOPS, 3, 4.2, 0), seen = new Set();
  for (let dm = 30; dm <= 42; dm++) seen.add(small[dm + 32768]);
  assert.ok(seen.size >= 12, seen.size + ' colours over 1.2 m');
});

test('the fixed ramp in steps: each band the server colour of its middle height', () => {
  const lut = E.fixedSteppedTable(STOPS, 2.5);
  for (let dm = -100; dm <= 1800; dm++) {
    const k = Math.floor(dm / 25), mid = k * 25 + 12.5;
    // FIXED colours a decimetre value by its whole metre floor((dm+5)/10).
    assert.strictEqual(lut[dm + 32768], FIXED[Math.floor((mid + 5) / 10) * 10 + 32768], 'dm ' + dm);
  }
});

// ── 3. Steps on the contour lines ───────────────────────────────────────────
function edges(lut, fromDm, toDm) {
  const out = [];
  for (let dm = fromDm + 1; dm <= toDm; dm++) if (lut[dm + 32768] !== lut[dm - 1 + 32768]) out.push(dm);
  return out;
}
test('2.5 m steps: every colour edge is a multiple of 25 dm, in auto and manual and fixed ranges', () => {
  for (const [lo, hi] of [[0, 10], [-2.5, 40], [12.5, 48], [3.5, 17], [50, 150]]) {
    const lut = E.rangeTable(STOPS, lo, hi, 2.5);
    const e = edges(lut, lo * 10 - 100, hi * 10 + 100);
    assert.ok(e.length > 0, 'some edges');
    for (const dm of e) assert.strictEqual(((dm % 25) + 25) % 25, 0, `edge at ${dm} dm in ${lo}..${hi}`);
  }
  for (const dm of edges(E.fixedSteppedTable(STOPS, 2.5), -200, 1800)) assert.strictEqual(((dm % 25) + 25) % 25, 0, 'fixed edge ' + dm);
});

test('5 m steps: edges only at multiples of 5 m (every second contour line), one colour per band', () => {
  const lut = E.rangeTable(STOPS, 0, 40, 5);
  const e = edges(lut, -100, 500);
  assert.deepStrictEqual(e, [50, 100, 150, 200, 250, 300, 350], JSON.stringify(e));
  for (const dm of edges(E.fixedSteppedTable(STOPS, 5), -200, 1800)) assert.strictEqual(((dm % 50) + 50) % 50, 0, 'fixed edge ' + dm);
});

test('an aligned stepped range: its first and last band take the ramp ends', () => {
  const lut = E.rangeTable(STOPS, 10, 30, 2.5);
  assert.deepStrictEqual(rgb(at(lut, 10)), stopRGB(0));
  assert.deepStrictEqual(rgb(at(lut, 12.4)), stopRGB(0));
  assert.deepStrictEqual(rgb(at(lut, 27.5)), stopRGB(STOPS.length - 1));
  assert.deepStrictEqual(rgb(at(lut, 29.9)), stopRGB(STOPS.length - 1));
  assert.strictEqual(new Set(Array.from({ length: 200 }, (_, i) => lut[100 + i + 32768])).size, 8, '8 bands in 10..30');
});

test('a stepped range no wider than one step: ground below and above still differs (review F1)', () => {
  for (const [lo, hi, st] of [[0, 2.5, 2.5], [0, 5, 5], [10, 11, 5], [3.5, 4.5, 2.5]]) {
    const lut = E.rangeTable(STOPS, lo, hi, st);
    const below = at(lut, lo - 10), inside = at(lut, (lo + hi) / 2), above = at(lut, hi + 10);
    assert.deepStrictEqual(rgb(below), stopRGB(0), `${lo}..${hi}/${st}: below is the first stop`);
    assert.deepStrictEqual(rgb(above), stopRGB(STOPS.length - 1), `${lo}..${hi}/${st}: above is the last stop`);
    assert.ok(inside !== below && inside !== above, `${lo}..${hi}/${st}: the band in range has its own colour`);
    for (const dm of edges(lut, lo * 10 - 200, hi * 10 + 200)) assert.strictEqual(((dm % 25) + 25) % 25, 0, 'edge ' + dm);
  }
});

// ── 4. The auto range ───────────────────────────────────────────────────────
function tileOf(fn) {
  const h = new Int16Array(65536);
  for (let y = 0; y < 256; y++) for (let x = 0; x < 256; x++) h[y * 256 + x] = fn(x, y);
  return h;
}
test('percentiles and snapping: p2..p98 widened to whole 2.5 m, at least 2.5 m', () => {
  const hist = new Uint32Array(65536);
  // 0..999 dm, one each; and no data.
  const h = new Int16Array(65536).fill(R.NODATA);
  for (let i = 0; i < 1000; i++) h[i] = i;
  const n = E.addHeights(hist, h, 0, 0, 256, 256, 1);
  assert.strictEqual(n, 1000);
  assert.strictEqual(E.percentileDm(hist, n, 0.02), 19);
  assert.strictEqual(E.percentileDm(hist, n, 0.98), 979);
  assert.deepStrictEqual(JSON.parse(JSON.stringify(E.snapOut(19, 979))), { min: 0, max: 100 });
  assert.deepStrictEqual(JSON.parse(JSON.stringify(E.snapOut(26, 74))), { min: 2.5, max: 7.5 });
  assert.deepStrictEqual(JSON.parse(JSON.stringify(E.snapOut(-31, -26))), { min: -5, max: -2.5 });
  assert.deepStrictEqual(JSON.parse(JSON.stringify(E.snapOut(50, 50))), { min: 5, max: 7.5 }, 'flat: one quantum');
});

test('addHeights counts only the given pixels, every stride-th', () => {
  const hist = new Uint32Array(65536);
  const h = tileOf((x, y) => (x < 128 ? 10 : 500));
  assert.strictEqual(E.addHeights(hist, h, 0, 0, 128, 256, 2), 64 * 128);
  assert.strictEqual(hist[10 + 32768], 64 * 128);
  assert.strictEqual(hist[500 + 32768], 0);
});

test('the noticeable rule: an end moves by max(2.5 m, a tenth of the span)', () => {
  const cur = { min: 0, max: 10 };
  assert.ok(!E.noticeable(cur, { min: 0, max: 10 }));
  assert.ok(E.noticeable(cur, { min: 2.5, max: 10 }), '2.5 m on a 10 m span');
  assert.ok(E.noticeable(cur, { min: 0, max: 12.5 }));
  const big = { min: 50, max: 150 };
  assert.ok(!E.noticeable(big, { min: 52.5, max: 145 }), 'under 10 m on a 100 m span');
  assert.ok(!E.noticeable(big, { min: 57.5, max: 150 }));
  assert.ok(E.noticeable(big, { min: 60, max: 150 }), '10 m on a 100 m span');
});

// ── 5. The controller ───────────────────────────────────────────────────────
// A Leaflet-shaped layer and map: tiles at z13 (keys x:y:z), the map's
// view in pixels at its zoom; recolour() records each table.
function rig({ zoom = 13, read = null, tiles = null, view = null } = {}) {
  const h = {};
  const map = {
    zoom, view: view || { min: { x: 256 * 100, y: 256 * 200 }, max: { x: 256 * 102, y: 256 * 201 } },
    getZoom() { return map.zoom; },
    getPixelBounds() { return { min: map.view.min, max: map.view.max }; },
    getZoomScale(a, b) { return Math.pow(2, a - b); },
    on(t, fn) { (h[t] = h[t] || []).push(fn); return map; },
    off(t, fn) { h[t] = (h[t] || []).filter(f => f !== fn); return map; },
    fire(t) { (h[t] || []).slice().forEach(fn => fn({ type: t })); },
    count(t) { return (h[t] || []).length; },
  };
  const lh = {};
  const cache = new Map();
  const layer = {
    _tiles: {}, _tileZoom: 13, _map: null, loading: false, recolours: [],
    on(t, fn) { t.split(' ').forEach(k => (lh[k] = lh[k] || []).push(fn)); return layer; },
    off(t, fn) { lh[t] = (lh[t] || []).filter(f => f !== fn); return layer; },
    fire(t) { (lh[t] || []).slice().forEach(fn => fn({ type: t })); },
    isLoading() { return layer.loading; },
    recolour(lut) { layer.recolours.push(lut); return 1; },
    heights(key) { return cache.get(key) || null; },
    setTile(x, y, hts, z = 13) { const key = `${x}:${y}:${z}`; layer._tiles[key] = { coords: { x, y, z }, current: true, el: {} }; cache.set(key, hts); },
  };
  (tiles || [[100, 200, tileOf(() => 30)], [101, 200, tileOf(() => 80)]]).forEach(t => layer.setTile(...t));
  const writes = [];
  const frames = [];
  const ctrl = E.attach(layer, { stops: STOPS, fixedLut: FIXED, read: () => read, write: (s) => writes.push(s), schedule: (fn) => frames.push(fn) });
  const add = () => { layer._map = map; layer.fire('add'); };
  const flush = () => frames.splice(0).forEach(fn => fn());
  return { map, layer, ctrl, writes, frames, add, flush };
}

test('attach refuses a layer without recolour (the server-coloured image layer)', () => {
  assert.strictEqual(E.attach({ on() {} }, { stops: STOPS, fixedLut: FIXED }), null);
  assert.strictEqual(E.attach(null, { stops: STOPS, fixedLut: FIXED }), null);
});

test('default: fixed; adding the layer recolours nothing (the layer already has the fixed table)', () => {
  const r = rig();
  r.add();
  assert.strictEqual(r.ctrl.state.mode, 'fixed');
  assert.strictEqual(r.layer.recolours.length, 0);
  r.map.fire('movestart'); r.map.fire('moveend');
  assert.strictEqual(r.layer.recolours.length, 0, 'fixed never follows the view');
});

test('a viewer change recolours once on the next frame and is kept; back to default writes null', () => {
  const r = rig();
  r.add();
  r.ctrl.set({ mode: 'manual', min: 10, max: 30, step: 0 }, false);
  r.ctrl.set({ mode: 'manual', min: 10, max: 32, step: 0 }, false);
  r.ctrl.set({ mode: 'manual', min: 10, max: 34, step: 2.5 }, true);
  assert.strictEqual(r.layer.recolours.length, 0, 'not before the frame');
  assert.strictEqual(r.frames.length, 1, 'three inputs, one frame');
  r.flush();
  assert.strictEqual(r.layer.recolours.length, 1);
  assert.deepStrictEqual(Array.from(r.layer.recolours[0]), Array.from(E.rangeTable(STOPS, 10, 34, 2.5)));
  assert.deepStrictEqual(r.writes, ['10_34_s2.5'], 'only the persisted one is written');
  r.ctrl.set({ mode: 'fixed', step: 0 }, true);
  r.flush();
  assert.strictEqual(r.layer.recolours[1], FIXED, 'the layer\'s own fixed table again');
  assert.deepStrictEqual(r.writes, ['10_34_s2.5', null]);
});

test('a link state is applied when the layer is added', () => {
  const r = rig({ read: '12.5_48_s5' });
  assert.deepStrictEqual(JSON.parse(JSON.stringify(r.ctrl.state)), { mode: 'manual', min: 12.5, max: 48, step: 5 });
  r.add();
  assert.strictEqual(r.layer.recolours.length, 1);
  assert.deepStrictEqual(Array.from(r.layer.recolours[0]), Array.from(E.rangeTable(STOPS, 12.5, 48, 5)));
  assert.strictEqual(rig({ read: 'garbage' }).ctrl.state.mode, 'fixed', 'a bad value is the default');
});

test('auto from zoom 12: the heights inside the view, p2..p98 snapped; below zoom 12 the fixed ramp', () => {
  // View: tile 100 (3 m) fully, tile 101 (8 m) fully; tile 102 (150 m) is
  // off screen and must not count.
  const r = rig({ read: 'auto', tiles: [[100, 200, tileOf(() => 30)], [101, 200, tileOf(() => 80)], [102, 200, tileOf(() => 1500)]] });
  r.add();
  assert.strictEqual(r.layer.recolours.length, 1);
  assert.deepStrictEqual(JSON.parse(JSON.stringify(r.ctrl.auto)), { min: 2.5, max: 10 });
  assert.deepStrictEqual(Array.from(r.layer.recolours[0]), Array.from(E.rangeTable(STOPS, 2.5, 10, 0)));
  // At z11 (the view is the same place, half the pixels): fixed.
  r.map.fire('movestart'); r.map.zoom = 11; r.map.fire('moveend');
  assert.strictEqual(r.layer.recolours.length, 2);
  assert.strictEqual(r.layer.recolours[1], FIXED);
});

test('auto with the map upscaling z13 tiles (z15): the view is mapped onto the tile pixels', () => {
  // Map zoom 15 with tiles at 13: one z13 tile is 1024 map pixels. A view
  // over the left quarter of tile 100 sees only its left part (3 m), not
  // its right part (90 m).
  const left = tileOf((x) => (x < 64 ? 30 : 900));
  const r = rig({ zoom: 15, read: 'auto', tiles: [[100, 200, left]], view: { min: { x: 1024 * 100, y: 1024 * 200 }, max: { x: 1024 * 100 + 256, y: 1024 * 200 + 1024 } } });
  r.add();
  assert.deepStrictEqual(JSON.parse(JSON.stringify(r.ctrl.auto)), { min: 2.5, max: 5 });
});

test('no recolour while the map moves; when it stops, one, and only for a noticeable change', () => {
  const r = rig({ read: 'auto' });
  r.add();
  const n0 = r.layer.recolours.length;
  // A pan starts: new heights arrive and a loading round ends mid-move.
  r.map.fire('movestart');
  r.layer.setTile(100, 200, tileOf(() => 400));
  r.layer.setTile(101, 200, tileOf(() => 600));
  r.layer.fire('load');
  assert.strictEqual(r.layer.recolours.length, n0, 'nothing mid-move');
  // The map stops while tiles still load: wait for that round's load.
  r.layer.loading = true;
  r.map.fire('moveend');
  assert.strictEqual(r.layer.recolours.length, n0, 'not before the loading round ends');
  r.layer.loading = false;
  r.layer.fire('load');
  assert.strictEqual(r.layer.recolours.length, n0 + 1, 'once when it settles');
  assert.deepStrictEqual(JSON.parse(JSON.stringify(r.ctrl.auto)), { min: 40, max: 60 });
  // A small change (59 m snaps to 60 m: no end moves 2.5 m): no recolour.
  r.map.fire('movestart');
  r.layer.setTile(101, 200, tileOf(() => 590));
  r.map.fire('moveend');
  assert.strictEqual(r.layer.recolours.length, n0 + 1, 'no recolour for 1 m less');
  assert.deepStrictEqual(JSON.parse(JSON.stringify(r.ctrl.auto)), { min: 40, max: 60 }, 'the range on screen stays');
  // A noticeable one: recolour.
  r.map.fire('movestart');
  r.layer.setTile(101, 200, tileOf(() => 700));
  r.map.fire('moveend');
  assert.strictEqual(r.layer.recolours.length, n0 + 2);
  assert.deepStrictEqual(JSON.parse(JSON.stringify(r.ctrl.auto)), { min: 40, max: 70 });
  // On a 30 m span the threshold is 3 m: a whole 2.5 m step is not enough.
  r.map.fire('movestart');
  r.layer.setTile(101, 200, tileOf(() => 720));
  r.map.fire('moveend');
  assert.strictEqual(r.layer.recolours.length, n0 + 2, '72.5 m vs 70 m on a 30 m span');
  assert.deepStrictEqual(JSON.parse(JSON.stringify(r.ctrl.auto)), { min: 40, max: 70 });
});

test('a zoom out past 12 during a move recolours only when the move ends', () => {
  const r = rig({ read: 'auto' });
  r.add();
  const n0 = r.layer.recolours.length;
  r.map.fire('movestart');
  r.map.zoom = 11;
  r.layer.fire('load');
  assert.strictEqual(r.layer.recolours.length, n0, 'not on a load mid-move');
  r.map.fire('moveend');
  assert.strictEqual(r.layer.recolours.length, n0 + 1);
  assert.strictEqual(r.layer.recolours[n0], FIXED);
});

test('a view of sea (no heights) keeps the last range; removing the layer stops listening', () => {
  const r = rig({ read: 'auto' });
  r.add();
  const before = JSON.stringify(r.ctrl.auto);
  r.map.fire('movestart');
  r.layer.setTile(100, 200, new Int16Array(65536).fill(R.NODATA));
  r.layer.setTile(101, 200, new Int16Array(65536).fill(R.NODATA));
  r.map.fire('moveend');
  assert.strictEqual(JSON.stringify(r.ctrl.auto), before);
  r.layer.fire('remove');
  assert.strictEqual(r.map.count('moveend') + r.map.count('movestart'), 0, 'map listeners gone');
});

test('a viewer change applies even while the map moves', () => {
  const r = rig();
  r.add();
  r.map.fire('movestart');
  r.ctrl.set({ mode: 'manual', min: 0, max: 20, step: 0 }, true);
  r.flush();
  assert.strictEqual(r.layer.recolours.length, 1);
});

// ── 6. The legend and its controls ──────────────────────────────────────────
function legend(read, zoom) {
  const r = rig({ read, zoom });
  r.add();
  const doc = makeDoc();
  const fixedKey = (d) => {
    const b = d.createElement('div'); b.className = 'mc-elev-legend'; b.setAttribute('role', 'img'); b.setAttribute('aria-label', 'Elevation colours from 0 to 175 m');
    const bar = d.createElement('div'); bar.className = 'mc-elev-legend-bar'; b.appendChild(bar);
    return b;
  };
  const box = E.buildLegend(doc, r.ctrl, fixedKey);
  const q = (cls) => box.find(cls)[0];
  const inputs = box.all().filter(e => e.tagName === 'INPUT');
  return { r, box, q, inputs, radios: (name) => inputs.filter(i => i.type === 'radio' && i.name.indexOf(name) === 0) };
}
function fire(el, type, extra) { return el.fire(type, Object.assign({ target: el }, extra || {})); }

test('the legend: named radio groups, two named range inputs with metres, key with an aria-label', () => {
  const L = legend(null);
  const mode = L.radios('mc-elev-mode-'), step = L.radios('mc-elev-step-');
  assert.deepStrictEqual(mode.map(i => i.value), ['fixed', 'auto', 'manual']);
  assert.deepStrictEqual(step.map(i => i.value), ['0', '2.5', '5']);
  assert.ok(mode.find(i => i.value === 'fixed').checked && step.find(i => i.value === '0').checked);
  const groups = L.box.all().filter(e => e.getAttribute('role') === 'radiogroup');
  assert.deepStrictEqual(groups.map(g => L.box.all().find(e => e.id === g.getAttribute('aria-labelledby')).textContent), ['Range', 'Steps']);
  assert.deepStrictEqual(groups.map(g => g.all().filter(e => e.tagName === 'INPUT').length), [3, 3]);
  for (const i of mode.concat(step)) assert.ok(i.parentNode.tagName === 'LABEL' && i.parentNode.textContent.trim(), 'each radio is labelled');
  const lo = L.q('mc-elev-range-min'), hi = L.q('mc-elev-range-max');
  assert.strictEqual(lo.type, 'range'); assert.strictEqual(hi.type, 'range');
  assert.strictEqual(lo.getAttribute('aria-label'), 'Lowest height');
  assert.strictEqual(hi.getAttribute('aria-label'), 'Highest height');
  assert.strictEqual(lo.getAttribute('aria-valuetext'), '0 m');
  assert.strictEqual(hi.getAttribute('aria-valuetext'), '175 m');
  const key = L.q('mc-elev-legend-key');
  assert.strictEqual(key.getAttribute('role'), 'img');
  assert.strictEqual(L.q('mc-elev-legend').parentNode, null, 'the fixed key is not a nested legend box');
});

test('picking auto, manual and steps: state, recolour and the key follow', () => {
  const L = legend(null);
  const auto = L.radios('mc-elev-mode-').find(i => i.value === 'auto');
  auto.checked = true; fire(auto, 'change'); L.r.flush();
  assert.strictEqual(L.r.ctrl.state.mode, 'auto');
  assert.deepStrictEqual(L.r.writes, ['auto']);
  assert.ok(/from 2\.5 to 10 m/.test(L.q('mc-elev-legend-key').getAttribute('aria-label')), L.q('mc-elev-legend-key').getAttribute('aria-label'));
  assert.strictEqual(L.q('mc-elev-range-min').getAttribute('aria-valuetext'), '2.5 m');
  const manual = L.radios('mc-elev-mode-').find(i => i.value === 'manual');
  manual.checked = true; fire(manual, 'change'); L.r.flush();
  assert.deepStrictEqual(JSON.parse(JSON.stringify(L.r.ctrl.state)), { mode: 'manual', min: 2.5, max: 10, step: 0 }, 'manual starts from the range on screen');
  const s25 = L.radios('mc-elev-step-').find(i => i.value === '2.5');
  s25.checked = true; fire(s25, 'change'); L.r.flush();
  assert.strictEqual(L.r.writes[L.r.writes.length - 1], '2.5_10_s2.5');
  assert.ok(/in 2\.5 m steps/.test(L.q('mc-elev-legend-key').getAttribute('aria-label')));
  assert.deepStrictEqual(L.q('mc-elev-legend-scale').children.map(c => c.textContent), ['2.5', '6.3', '10 m']);
});

test('the handles: dragging sets manual metres, keys move half metres, the two keep 1 m apart', () => {
  const L = legend('auto');
  const lo = L.q('mc-elev-range-min'), hi = L.q('mc-elev-range-max');
  const scale = E.sliderScale(STOPS);
  hi.value = String(scale.toPos(20)); fire(hi, 'input'); L.r.flush();
  assert.deepStrictEqual(JSON.parse(JSON.stringify(L.r.ctrl.state)), { mode: 'manual', min: 2.5, max: 20, step: 0 });
  assert.deepStrictEqual(L.r.writes, [], 'input is not kept yet');
  fire(hi, 'change');
  assert.deepStrictEqual(L.r.writes, ['2.5_20']);
  const k = fire(lo, 'keydown', { key: 'ArrowRight' }); L.r.flush();
  assert.ok(k.defaultPrevented);
  assert.strictEqual(L.r.ctrl.state.min, 3);
  assert.strictEqual(lo.getAttribute('aria-valuetext'), '3 m');
  fire(lo, 'keydown', { key: 'PageUp' }); L.r.flush();
  assert.strictEqual(L.r.ctrl.state.min, 8);
  // Pushing the low handle past the high one moves the high one along.
  lo.value = String(scale.toPos(40)); fire(lo, 'input'); L.r.flush();
  assert.deepStrictEqual([L.r.ctrl.state.min, L.r.ctrl.state.max], [40, 41]);
  fire(hi, 'keydown', { key: 'Home' }); L.r.flush();
  assert.deepStrictEqual([L.r.ctrl.state.min, L.r.ctrl.state.max], [-10, -9]);
  const other = fire(hi, 'keydown', { key: 'a' });
  assert.ok(!other.defaultPrevented, 'other keys are left alone');
});

test('the handles keep their metres where the scale is coarser than 0.5 m (above 130 m) (review F2)', () => {
  const L = legend('0_131');
  const lo = L.q('mc-elev-range-min'), hi = L.q('mc-elev-range-max');
  fire(lo, 'keydown', { key: 'ArrowRight' }); L.r.flush();
  assert.deepStrictEqual([L.r.ctrl.state.min, L.r.ctrl.state.max], [0.5, 131], 'moving the low handle leaves the high one at 131 m');
  for (let i = 0; i < 6; i++) { fire(hi, 'keydown', { key: 'ArrowUp' }); L.r.flush(); }
  assert.strictEqual(L.r.ctrl.state.max, 134, 'six steps up from 131 m');
  for (let i = 0; i < 6; i++) { fire(hi, 'keydown', { key: 'ArrowDown' }); L.r.flush(); }
  assert.strictEqual(L.r.ctrl.state.max, 131);
  assert.strictEqual(hi.getAttribute('aria-valuetext'), '131 m');
});

test('Fixed with steps: the legend bar is banded too (review minor)', () => {
  const L = legend('fixed_s5');
  const bg = L.q('mc-elev-legend-key').find('mc-elev-legend-bar')[0].style.background;
  assert.ok(/rgb\(/.test(bg) && (bg.match(/rgb\(/g) || []).length >= 2 * 30, 'banded bar: ' + bg.slice(0, 120));
});

test('the handle scale: one equal share per ramp stop, so 0..10 m gets about a fifth of the track', () => {
  const s = E.sliderScale(STOPS);
  assert.strictEqual(s.toM(0), -10);
  assert.strictEqual(s.toM(E.POS_MAX), 180);
  for (const m of [-10, -2.5, 0, 2.5, 7, 12.5, 48, 100, 171, 180]) assert.strictEqual(s.toM(s.toPos(m)), m, 'round trip ' + m);
  const share = (s.toPos(10) - s.toPos(0)) / E.POS_MAX;
  assert.ok(share > 0.15, '0..10 m takes ' + share.toFixed(3) + ' of the track (linear would be 0.053)');
  for (let p = 1; p <= E.POS_MAX; p++) assert.ok(s.toM(p) >= s.toM(p - 1), 'monotonic at ' + p);
});

test('a rebuilt legend replaces the old one as the listener (no leak per control build)', () => {
  const L = legend(null);
  const doc = makeDoc();
  const box2 = E.buildLegend(doc, L.r.ctrl, (d) => { const b = d.createElement('div'); b.setAttribute('aria-label', 'x'); return b; });
  L.r.ctrl.set({ mode: 'manual', min: 0, max: 30, step: 0 }, false); L.r.flush();
  assert.strictEqual(box2.find('mc-elev-range-max')[0].getAttribute('aria-valuetext'), '30 m');
  assert.strictEqual(L.q('mc-elev-range-max').getAttribute('aria-valuetext'), '175 m', 'the old legend is no longer updated');
});

// ── 7. The wiring in map-tile-providers.js ──────────────────────────────────
const ATTRIBUTION = 'Indeholder data fra Klimadatastyrelsen, Danmarks Højdemodel, CC BY 4.0';
const ELEVATION = { id: 'elevation', minZoom: 9, maxZoom: 13, datasetName: 'D', datasetUrl: 'https://example.invalid/wcs', attribution: ATTRIBUTION + ' — data bearbejdet', legendM: LEGEND_M, style: 'ramp-0123abcd' };
const RAW = { id: 'elevation-raw', minZoom: 9, maxZoom: 13, datasetName: 'D', datasetUrl: 'https://example.invalid/wcs', attribution: ATTRIBUTION + ' — data bearbejdet', style: 'dm16-v1' };
function dhm() {
  return { enabled: true, url: '/api/map/dhm/wms', layer: 'dhm_terraen_skyggekort', minZoom: 7, maxZoom: 19, bounds: [[54.4265, 7.99125], [57.778, 15.5995]],
    attribution: ATTRIBUTION, datasetName: 'D', datasetUrl: 'https://example.invalid/', licenseName: 'CC BY 4.0', licenseUrl: 'https://creativecommons.org/licenses/by/4.0/',
    overlays: [ELEVATION, RAW] };
}
function providers({ flag, hash = '#/map', storage = {} }) {
  const ctx = makeSandbox({ dhm: dhm(), hash, storage: Object.assign(flag ? { 'mc-elevation-raw': '1' } : {}, storage) });
  ctx.getComputedStyle = () => ({ getPropertyValue: (n) => CSS_VARS[n] || '' });
  // The real elevation-range.js with a canvas-layer stand-in.
  ctx.setTimeout = (fn) => fn();
  ctx.Map = Map; ctx.Uint8Array = Uint8Array; ctx.Uint32Array = Uint32Array; ctx.Int16Array = Int16Array;
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'public', 'elevation-range.js'), 'utf8'), ctx, { filename: 'public/elevation-range.js' });
  ctx.window.ElevationRange = ctx.window.ElevationRange || ctx.ElevationRange;
  ctx.window.ElevationRaw = ctx.ElevationRaw = Object.assign({}, R, {
    layer: (url, opts, lut) => ({ kind: 'canvas', url, opts, lut, on() {}, off() {}, recolour() { return 0; } }),
  });
  const { ctl, map } = buildControl(ctx);
  const label = Object.keys(ctl.overlays).find(k => k.indexOf('Colour by elevation') === 0);
  return { ctx, layer: ctl.overlays[label], map };
}

test('flag on: the canvas layer gets a controller; the link value wins and is kept', () => {
  const p = providers({ flag: true, hash: '#/map?elev=12.5_48_s2.5', storage: { 'mc-elevation-range': 'auto' } });
  assert.ok(p.layer._mcRange, 'controller');
  assert.deepStrictEqual(JSON.parse(JSON.stringify(p.layer._mcRange.state)), { mode: 'manual', min: 12.5, max: 48, step: 2.5 });
  assert.strictEqual(p.ctx.localStorage.getItem('mc-elevation-range'), '12.5_48_s2.5');
  const kept = providers({ flag: true, storage: { 'mc-elevation-range': 'auto_s5' } });
  assert.deepStrictEqual(JSON.parse(JSON.stringify(kept.layer._mcRange.state)), { mode: 'auto', step: 5 });
  const bad = providers({ flag: true, hash: '#/map?elev=nonsense', storage: { 'mc-elevation-range': 'auto' } });
  assert.strictEqual(bad.layer._mcRange.state.mode, 'auto', 'a bad link value falls back to the kept one');
});

test('flag on: a change writes elev= with replaceState and keeps it; the default removes both', () => {
  const p = providers({ flag: true, hash: '#/map?lat=55&elevation=1' });
  p.layer._mcRange.set({ mode: 'auto', step: 2.5 }, true);
  assert.strictEqual(p.ctx.location.hash, '#/map?lat=55&elevation=1&elev=auto_s2.5');
  assert.strictEqual(p.ctx.localStorage.getItem('mc-elevation-range'), 'auto_s2.5');
  p.layer._mcRange.set({ mode: 'fixed', step: 0 }, true);
  assert.strictEqual(p.ctx.location.hash, '#/map?lat=55&elevation=1');
  assert.strictEqual(p.ctx.localStorage.getItem('mc-elevation-range'), null);
});

test('flag off: no controller, elev= is neither read nor written, the server tiles as before', () => {
  const p = providers({ flag: false, hash: '#/map?elev=auto' });
  assert.strictEqual(p.layer.kind, 'wms');
  assert.strictEqual(p.layer._mcRange, undefined);
  assert.strictEqual(p.ctx.localStorage.getItem('mc-elevation-range'), null, 'not kept');
  assert.strictEqual(p.ctx.location.hash, '#/map?elev=auto', 'the link is left as it was');
  assert.ok(p.ctx.replaced.every(u => /elev=auto/.test(u)), 'no write dropped or changed elev=: ' + p.ctx.replaced.join(' '));
});

test('Reset All (forgetMapLayerPrefs) forgets the elevation range too', () => {
  const p = providers({ flag: true, hash: '#/map?elev=auto&zoom=13', storage: { 'mc-elevation-range': 'auto' } });
  p.ctx.window.MC_forgetMapLayerPrefs ? p.ctx.window.MC_forgetMapLayerPrefs() : p.ctx.window.MCMapLayers.forgetMapLayerPrefs();
  assert.strictEqual(p.ctx.localStorage.getItem('mc-elevation-range'), null);
  assert.ok(!/elev=/.test(p.ctx.location.hash), p.ctx.location.hash);
  assert.ok(/zoom=13/.test(p.ctx.location.hash));
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
