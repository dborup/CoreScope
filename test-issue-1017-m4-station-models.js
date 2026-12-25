/* test-issue-1017-m4-station-models.js — #1017 M4: the owner's station
 * values in the predicted reach (public/coverage.js) and the terrain
 * profile's link line (public/terrain-profile.js), without a browser.
 *
 * Covers:
 *   1. the antenna pattern: boresight 0, ±θ/2 = −3 dB, the Am floor, wrap;
 *   2. the bearing bins of a raster (Web Mercator, north 0, clockwise);
 *   3. the 720 × 256 colour table: each row is the 256-entry table at the
 *      budget plus the pattern, the paint is one lookup per pixel, and the
 *      shares from the histogram equal a per-pixel count;
 *   4. precedence: slider > owner > operator, field by field, and the
 *      viewer's switch;
 *   5. the nodes in reach: the pattern toward each node's bearing;
 *   6. the panel (create() in a fake DOM): owner starting values marked,
 *      the switch, and the bins built once per raster — never on a slider
 *      move;
 *   7. the profile's link line;
 *   8. perf: a steady-state recolour at 1008² and 7.1 M px, directional
 *      at most 1.5× omni.
 *
 * Runs via: node test-issue-1017-m4-station-models.js
 */
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');
const { makeElement } = require('./tests/map-overlay-sandbox');

let passed = 0, failed = 0;
const pending = [];
function test(name, fn) {
  try {
    const r = fn();
    if (r && typeof r.then === 'function') {
      pending.push(r.then(() => { passed++; console.log('  ✅ ' + name); },
        (e) => { failed++; console.log('  ❌ ' + name + ': ' + e.message); }));
      return;
    }
    passed++; console.log('  ✅ ' + name);
  } catch (e) { failed++; console.log('  ❌ ' + name + ': ' + e.message); }
}

const SRC = fs.readFileSync(path.join(__dirname, 'public', 'coverage.js'), 'utf8');
const BASE_CTX = () => ({
  URLSearchParams, Uint8ClampedArray, Uint32Array, Uint16Array, Uint8Array, Float64Array, Math, Number, String, Object, Array,
  isFinite, encodeURIComponent, console, Promise,
});
function load() {
  const ctx = Object.assign(BASE_CTX(), { window: null, document: { createElement: makeElement } });
  ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(SRC, ctx);
  return ctx.PredictedReach;
}
const PR = load();
const J = (v) => JSON.parse(JSON.stringify(v));
const META = { lossBaseDb: 60, lossStepDb: 0.5, noData: 255 };
const COLORS = { good: [0, 200, 0], marginal: [200, 200, 0], weak: [200, 100, 0] };

console.log('\n=== #1017 M4: station values in predicted reach and the profile ===\n');

// ── 1. The pattern ───────────────────────────────────────────────────────

test('pattern: boresight 0, ±θ/2 = −3 dB, the Am floor, wrapping', () => {
  for (const bw of [10, 40, 60, 90, 180]) {
    assert.strictEqual(PR.patternDb(0, bw), -0, 'boresight ' + bw);
    for (const off of [bw / 2, -bw / 2, 360 + bw / 2, -360 - bw / 2]) {
      assert.ok(Math.abs(PR.patternDb(off, bw) + 3) < 1e-12, off + '° off ' + bw + '°: ' + PR.patternDb(off, bw));
    }
  }
  for (const off of [180, -180, 179, 120, 540]) assert.strictEqual(PR.patternDb(off, 60), -20, String(off));
  assert.strictEqual(PR.PATTERN.floorDb, 20);
  assert.deepStrictEqual(J(PR.PATTERN.beamwidthDeg), { yagi: 60, panel: 90 });
  assert.ok(Math.abs(PR.patternDb(70, 60) + 12 * (70 / 60) * (70 / 60)) < 1e-12, 'the parabola just above the floor');
  assert.strictEqual(PR.patternDb(350, 60), PR.patternDb(-10, 60));
});

// ── 2. Bearing bins ──────────────────────────────────────────────────────

test('bearing bins: 0.5° bins from the centre, north 0 and clockwise', () => {
  assert.strictEqual(PR.BIN_COUNT, 720);
  // A 5 × 5 raster centred on (56, 10).
  const meta = { width: 5, height: 5, bounds: [[55.99, 9.98], [56.01, 10.02]] };
  const bins = PR.bearingBins(meta, { lat: 56, lon: 10 });
  assert.strictEqual(bins.length, 25);
  assert.ok(bins instanceof Uint16Array || bins.constructor.name === 'Uint16Array');
  const at = (c, r) => bins[r * 5 + c] / 2; // degrees
  // Within one bin: the middle row's centre is a hair off the centre's
  // latitude in Mercator.
  const near = (got, want, what) => assert.ok(Math.abs(((got - want + 540) % 360) - 180) <= 0.5, what + ' ' + got);
  near(at(2, 0), 0, 'north');
  near(at(4, 2), 90, 'east');
  near(at(2, 4), 180, 'south');
  near(at(0, 2), 270, 'west');
  const ne = at(4, 0);
  assert.ok(ne > 0 && ne < 90, 'north-east ' + ne);
  for (const b of bins) assert.ok(b < 720, String(b));
});

// ── 3. The colour table ──────────────────────────────────────────────────

test('colour table: each 256-entry row is buildLut at budget + pattern(bin)', () => {
  const t = PR.directionalTable(150, META, COLORS, 90, 60);
  assert.strictEqual(t.lut.length, 720 * 256 * 4);
  assert.strictEqual(t.cls.length, 720 * 256);
  for (const k of [0, 90, 180, 200, 359, 540, 719]) {
    const bearing = (k + 0.5) / 2;
    const row = Array.from(t.lut.slice(k * 1024, k * 1024 + 1024));
    const want = Array.from(PR.buildLut(150 + PR.patternDb(bearing - 90, 60), META, COLORS));
    assert.deepStrictEqual(row, want, 'bin ' + k);
  }
  // Boresight (bin 180 = 90°) is the omni table at the budget; behind is 20 dB down.
  assert.deepStrictEqual(Array.from(t.lut.slice(180 * 1024, 181 * 1024)), Array.from(PR.buildLut(150 + PR.patternDb(0.25, 60), META, COLORS)));
  assert.deepStrictEqual(Array.from(t.lut.slice(540 * 1024, 541 * 1024)), Array.from(PR.buildLut(130, META, COLORS)));
});

/* The table and shares are built from row cuts and running sums (F1 of the
 * #1093 review); the spec is still buildLut / byteClass per cell. */
function specRow(b, meta, colors) {
  const lut = Array.from(PR.buildLut(b, meta, colors));
  const cls = [];
  for (let v = 0; v < 256; v++) { const c = PR.byteClass(v, b, meta); cls.push(c ? ['good', 'marginal', 'weak', 'none'].indexOf(c) + 1 : 0); }
  return { lut, cls };
}
test('colour table: every cell equals buildLut / byteClass, across budgets, patterns and raster metas', () => {
  const metas = [META, { lossBaseDb: 60, lossStepDb: 0.5, noData: 0 }, { lossBaseDb: 60, lossStepDb: 0.5, noData: 1 },
    { lossBaseDb: 47.3, lossStepDb: 0.37, noData: 200 }, { lossBaseDb: 60, lossStepDb: 0, noData: 255 },
    { lossBaseDb: 140, lossStepDb: -0.5, noData: 255 }, { lossBaseDb: NaN, lossStepDb: 0.5, noData: 255 },
    { lossBaseDb: 60, lossStepDb: 0.5, noData: 254.5 }, { lossBaseDb: 60, lossStepDb: 0.5 }];
  const colorSets = [COLORS, Object.assign({ none: [9, 9, 9] }, COLORS), { good: [1, 2, 3] }];
  let cells = 0;
  for (const meta of metas) for (const colors of colorSets) for (const budget of [95, 140.25, 150, 173.7, 230]) {
    for (const [az, bw] of [[90, 60], [0, 90], [313.3, 7], [180, 360]]) {
      const t = PR.directionalTable(budget, meta, colors, az, bw);
      for (let k = 0; k < 720; k += 7) {
        const want = specRow(budget + PR.patternDb((k + 0.5) / 2 - az, bw), meta, colors);
        assert.deepStrictEqual(Array.from(t.lut.slice(k * 1024, k * 1024 + 1024)), want.lut, 'lut ' + JSON.stringify([meta, budget, az, bw, k]));
        assert.deepStrictEqual(Array.from(t.cls.slice(k * 256, k * 256 + 256)), want.cls, 'cls ' + JSON.stringify([meta, budget, az, bw, k]));
        cells += 256;
      }
    }
  }
  assert.ok(cells > 1e6, String(cells));
});

test('colour table: a repaint with the same budget, pattern and colours builds nothing; a new budget builds a new one', () => {
  const a = PR.directionalTable(150, META, COLORS, 90, 60);
  assert.strictEqual(PR.directionalTable(150, META, Object.assign({}, COLORS), 90, 60), a);
  const b = PR.directionalTable(150.5, META, COLORS, 90, 60);
  assert.notStrictEqual(b, a);
  assert.notStrictEqual(PR.directionalTable(150.5, META, COLORS, 91, 60), b);
  const recoloured = PR.directionalTable(150.5, META, Object.assign({}, COLORS, { good: [1, 2, 3] }), 91, 60);
  assert.deepStrictEqual(Array.from(recoloured.lut.slice(180 * 1024, 180 * 1024 + 4)), [1, 2, 3, 255], 'a theme change recolours');
});

/* One walk of successive calls, every row of every table checked: each
 * step changes one thing the kept table depends on — the beamwidth alone,
 * noData alone, a non-finite budget, a noData outside 0–255 — so a kept
 * table keyed on too little, or a row filled from cuts where byteClass says
 * otherwise, shows up here (#1093 fix round: four such mutants survived the
 * sampled test above). */
test('colour table: a walk through beamwidth-only, noData-only and non-finite changes matches buildLut / byteClass on all 720 rows', () => {
  const colors = Object.assign({ none: [9, 9, 9] }, COLORS);
  // Consecutive metas differ in noData alone where they can.
  const metas = [META, { lossBaseDb: 60, lossStepDb: 0.5, noData: 256 }, { lossBaseDb: 60, lossStepDb: 0.5, noData: 300 },
    { lossBaseDb: 60, lossStepDb: 0.5, noData: 0 }, { lossBaseDb: 60, lossStepDb: 0.5 }, { lossBaseDb: 40.3, lossStepDb: 0.37, noData: 100 },
    { lossBaseDb: 200, lossStepDb: -0.5, noData: 255 }, { lossBaseDb: 90, lossStepDb: 0, noData: 255 }, { lossBaseDb: 'x', lossStepDb: 0.5, noData: 255 }];
  // 230 dB: every byte of a 60 + 0.5·v raster has margin, so the clamped byte must be overridden.
  const budgets = [150, 140.25, 139.99999999999997, 230, -1e9, NaN, Infinity, 150];
  const n = 6000, raster = new Uint8Array(n), bins = new Uint16Array(n);
  for (let i = 0; i < n; i++) { raster[i] = (i * 37 + (i >> 8)) % 256; bins[i] = (i * 13) % 720; }
  const cum = PR.binCounts(raster, bins);
  const ids = ['good', 'marginal', 'weak', 'none'];
  let steps = 0;
  const check = (budget, meta, az, bw) => {
    const t = PR.directionalTable(budget, meta, colors, az, bw);
    const what = JSON.stringify([meta, budget, az, bw]);
    const memo = new Map();
    for (let k = 0; k < 720; k++) {
      const b = budget + PR.patternDb((k + 0.5) / 2 - az, bw);
      let want = memo.get(b);
      if (!want) {
        want = { lut: PR.buildLut(b, meta, colors), cls: new Uint8Array(256) };
        for (let v = 0; v < 256; v++) { const c = PR.byteClass(v, b, meta); want.cls[v] = c ? ids.indexOf(c) + 1 : 0; }
        memo.set(b, want);
      }
      for (let j = 0; j < 1024; j++) if (t.lut[k * 1024 + j] !== want.lut[j]) assert.fail('lut ' + what + ' row ' + k + ' byte ' + j);
      for (let v = 0; v < 256; v++) if (t.cls[k * 256 + v] !== want.cls[v]) assert.fail('cls ' + what + ' row ' + k + ' byte ' + v);
    }
    const share = { good: 0, marginal: 0, weak: 0, none: 0, total: 0 };
    for (let i = 0; i < n; i++) {
      const c = PR.byteClass(raster[i], budget + PR.patternDb((bins[i] + 0.5) / 2 - az, bw), meta);
      if (c) { share[c]++; share.total++; }
    }
    assert.deepStrictEqual(J(PR.directionalShares(cum, t, meta)), share, 'shares ' + what);
    steps++;
  };
  for (const meta of metas) {
    check(150, meta, 90, 30); // the previous step's budget and pattern: only the meta changed
    for (const budget of budgets) {
      check(budget, meta, 90, 60);
      check(budget, meta, 90, 30); // only the beamwidth changed
    }
  }
  assert.strictEqual(steps, metas.length * (1 + 2 * budgets.length));
});

test('directional shares equal a per-pixel count, across raster metas (noData bytes, rows without cuts)', () => {
  const n = 6000;
  const raster = new Uint8Array(n), bins = new Uint16Array(n);
  for (let i = 0; i < n; i++) { raster[i] = (i * 37 + (i >> 8)) % 256; bins[i] = (i * 13) % 720; }
  const cum = PR.binCounts(raster, bins);
  for (const meta of [META, { lossBaseDb: 60, lossStepDb: 0.5, noData: 0 }, { lossBaseDb: 47.3, lossStepDb: 0.37, noData: 200 },
    { lossBaseDb: 140, lossStepDb: -0.5, noData: 255 }, { lossBaseDb: NaN, lossStepDb: 0.5, noData: 255 }]) {
    for (const budget of [120, 150.3, 190]) {
      const t = PR.directionalTable(budget, meta, COLORS, 45, 40);
      const want = { good: 0, marginal: 0, weak: 0, none: 0, total: 0 };
      for (let i = 0; i < n; i++) {
        const c = PR.byteClass(raster[i], budget + PR.patternDb((bins[i] + 0.5) / 2 - 45, 40), meta);
        if (!c) continue;
        want[c]++; want.total++;
      }
      assert.deepStrictEqual(J(PR.directionalShares(cum, t, meta)), want, JSON.stringify([meta, budget]));
    }
  }
});

test('directional paint is one lookup per pixel at (bin, byte), and the shares match a per-pixel count', () => {
  const n = 4000;
  const raster = new Uint8Array(n), bins = new Uint16Array(n);
  for (let i = 0; i < n; i++) { raster[i] = (i * 37) % 256; bins[i] = (i * 13) % 720; }
  const dir = { bins, cum: PR.binCounts(raster, bins), azimuthDeg: 45, beamwidthDeg: 40 };
  const rgba = new Uint8ClampedArray(n * 4);
  const share = PR.recolourPixels(rgba, raster, 140, META, COLORS, dir);
  const want = { good: 0, marginal: 0, weak: 0, none: 0, total: 0 };
  for (let i = 0; i < n; i++) {
    const p = PR.patternDb((bins[i] + 0.5) / 2 - 45, 40);
    const lut = PR.buildLut(140 + p, META, COLORS);
    for (let c = 0; c < 4; c++) assert.strictEqual(rgba[4 * i + c], lut[4 * raster[i] + c], 'pixel ' + i);
    const v = raster[i];
    if (v === 255) continue;
    const cls = v === 254 ? 'none' : PR.marginClass(140 + p - (60 + v * 0.5));
    want[cls]++; want.total++;
  }
  assert.deepStrictEqual(J(share), want);
});

test('without a direction recolourPixels is the omni paint and shares, unchanged', () => {
  const raster = new Uint8Array([0, 10, 100, 160, 200, 254, 255]);
  const a = new Uint8ClampedArray(raster.length * 4), b = new Uint8ClampedArray(raster.length * 4);
  const share = PR.recolourPixels(a, raster, 150, META, COLORS, null);
  PR.paint(b, raster, PR.buildLut(150, META, COLORS));
  assert.deepStrictEqual(Array.from(a), Array.from(b));
  assert.deepStrictEqual(J(share), J(PR.classShares(raster, 150, META)));
});

// ── 4. Precedence ────────────────────────────────────────────────────────

const OP = { txPowerDbm: 22, antennaGainDbi: 3, rxGainDbi: 3, lossDb: 0, sensitivityDbm: -130, environmentLossDb: 25 };
const STATION = { txPowerDbm: 30.5, antennaGainDbi: 8, lossDb: 1.5, azimuthDeg: 90, beamwidthDeg: 60, beamwidthAssumed: true };

test('precedence: slider > owner > operator, field by field', () => {
  const st = PR.stationOf({ station: STATION });
  assert.deepStrictEqual(J(st), STATION);
  const r = PR.withOwner(OP, st, true);
  assert.deepStrictEqual(J(r), Object.assign({}, OP, { txPowerDbm: 30.5, antennaGainDbi: 8, lossDb: 1.5 }));
  // operator only, when the viewer turned the owner's values off
  assert.deepStrictEqual(J(PR.withOwner(OP, st, false)), OP);
  // the slider wins over the owner
  assert.strictEqual(PR.budgetOf({ power: 14 }, r), 14 + 8 + 3 - 1.5 + 130 - 25);
  assert.strictEqual(PR.budgetOf({}, r), 30.5 + 8 + 3 - 1.5 + 130 - 25);
  assert.strictEqual(PR.budgetOf({}, PR.withOwner(OP, st, false)), 22 + 3 + 3 - 0 + 130 - 25);
  // a partial owner: only the stated field moves
  const gainOnly = PR.withOwner(OP, PR.stationOf({ station: { antennaGainDbi: 6 } }), true);
  assert.deepStrictEqual(J(gainOnly), Object.assign({}, OP, { antennaGainDbi: 6 }));
  assert.deepStrictEqual(J(PR.ownerFields(st, true)), { power: true, txGain: true, loss: true });
  assert.deepStrictEqual(J(PR.ownerFields(st, false)), {});
  // mutates nothing
  assert.deepStrictEqual(J(OP), { txPowerDbm: 22, antennaGainDbi: 3, rxGainDbi: 3, lossDb: 0, sensitivityDbm: -130, environmentLossDb: 25 });
});

test('stationOf drops junk and keeps a direction only with a beamwidth', () => {
  assert.strictEqual(PR.stationOf(null), null);
  assert.strictEqual(PR.stationOf({}), null);
  assert.strictEqual(PR.stationOf({ station: { txPowerDbm: 'x', lossDb: null } }), null);
  assert.deepStrictEqual(J(PR.stationOf({ station: { azimuthDeg: 90 } })), null);
  assert.deepStrictEqual(J(PR.stationOf({ station: { azimuthDeg: 0, beamwidthDeg: 90 } })), { azimuthDeg: 0, beamwidthDeg: 90, beamwidthAssumed: false });
  assert.ok(/points 90° with a 60° beam \(assumed/.test(PR.directionText(STATION)), PR.directionText(STATION));
  assert.strictEqual(PR.directionText({ txPowerDbm: 30 }), '');
});

// ── 5. Nodes in reach ────────────────────────────────────────────────────

test('nodes in reach: a directional station adds its pattern toward each node; the order stays', () => {
  const pk = (c) => c.repeat(64);
  const reach = { nodes: [
    { pubkey: pk('a'), name: 'East', role: 'repeater', lossDb: 120, bearingDeg: 90 },
    { pubkey: pk('b'), name: 'West', role: 'repeater', lossDb: 120, bearingDeg: 270 },
    { pubkey: pk('c'), name: 'Edge', role: 'repeater', lossDb: 120, bearingDeg: 120 },
  ] };
  const omni = PR.reachRows(reach, 135, null);
  assert.deepStrictEqual(J(omni.map(r => r.margin)), [15, 15, 15]);
  const rows = PR.reachRows(reach, 135, STATION);
  assert.deepStrictEqual(J(rows.map(r => r.pubkey[0])), ['a', 'b', 'c']);
  assert.deepStrictEqual(J(rows.map(r => r.margin)), [15, -5, 12]);
  assert.deepStrictEqual(J(rows.map(r => r.cls)), ['good', 'none', 'good']);
  assert.deepStrictEqual(J(PR.reachCounts(rows)), { good: 2, marginal: 0, weak: 0, none: 1 });
  // an omni owner station changes no margin
  assert.deepStrictEqual(J(PR.reachRows(reach, 135, { txPowerDbm: 30 }).map(r => r.margin)), [15, 15, 15]);
});

// ── 6. The panel ─────────────────────────────────────────────────────────

function fakeEl(tag) {
  const e = makeElement(tag);
  e.listeners = {};
  e.addEventListener = (t, fn) => { (e.listeners[t] = e.listeners[t] || []).push(fn); };
  e.removeEventListener = (t, fn) => { e.listeners[t] = (e.listeners[t] || []).filter(f => f !== fn); };
  e.removeChild = (c) => { e.children = e.children.filter(x => x !== c); return c; };
  e.classList.toggle = (c, on) => { if (on === undefined ? !e.classList.contains(c) : on) e.classList.add(c); else e.classList.remove(c); };
  e.fire = (t) => (e.listeners[t] || []).forEach(fn => fn({ type: t, target: e }));
  if (String(tag).toLowerCase() === 'canvas') {
    e.getContext = () => ({ createImageData: (w, h) => ({ data: new Uint8ClampedArray(w * h * 4) }), putImageData() {} });
  }
  return e;
}
function byTestid(root, id) {
  if (root && root.attrs && root.attrs['data-testid'] === id) return root;
  for (const c of (root && root.children) || []) { const f = byTestid(c, id); if (f) return f; }
  return null;
}
function fakeL() {
  const layer = () => ({ addTo() { return this; }, setBounds() {}, setOpacity() {}, setLatLng() {} });
  return {
    ImageOverlay: { extend: () => function () { return layer(); } },
    latLngBounds: () => ({}),
    circleMarker: () => layer(),
    DomUtil: { addClass() {} }, Util: { falseFn() {} },
  };
}
const PKC = 'cd'.repeat(32);
function response(station) {
  const w = 40, h = 30;
  return {
    key: 'k', center: { lat: 56.1629, lon: 10.2039, kind: 'node' },
    params: { radiusKm: 5, txHeightM: 10, rxHeightM: 2, freqMHz: 869.618, k: 1.333, model: 'delta-bullington-p526-v1' },
    raster: { url: '/api/terrain/coverage/raster?key=k', width: w, height: h, bounds: [[56.13, 10.15], [56.19, 10.25]],
      lossBaseDb: 60, lossStepDb: 0.5, noData: 255, coveredPct: 100 },
    sources: [], reach: { roles: ['repeater', 'room'], budgetDb: 158, counts: {}, nodes: [], omitted: 0, noTerrain: 0 },
    station: station || undefined,
  };
}
function panelHarness(o) {
  const urls = [];
  const store = Object.assign({}, o.storage || {});
  const ctx = Object.assign(BASE_CTX(), {
    document: { createElement: fakeEl, addEventListener() {}, removeEventListener() {}, activeElement: null, documentElement: {} },
    location: { hash: '#/map?reach=' + PKC, pathname: '/', search: '' },
    history: { state: null, replaceState() {} },
    setTimeout: (fn) => { fn(); return 1; }, clearTimeout() {},
    requestAnimationFrame: (fn) => { fn(); return 1; },
    addEventListener() {}, removeEventListener() {},
    getComputedStyle: () => ({ getPropertyValue: () => '#00aa00' }),
    localStorage: { getItem: (k) => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v); } },
    L: fakeL(),
  });
  ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(SRC, ctx);
  const map = { getContainer: () => fakeEl('div'), on() {}, off() {}, hasLayer: () => false, removeLayer() {}, fitBounds() {} };
  const mount = fakeEl('div');
  let body = response(o.station);
  const fetchFn = (u) => {
    urls.push(u);
    if (u.indexOf('/raster') >= 0) {
      const b = new Uint8Array(body.raster.width * body.raster.height);
      for (let i = 0; i < b.length; i++) b[i] = 100 + (i % 80);
      return Promise.resolve({ ok: true, arrayBuffer: () => Promise.resolve(b.buffer) });
    }
    return Promise.resolve({ ok: true, json: () => Promise.resolve(JSON.parse(JSON.stringify(body))) });
  };
  const tool = ctx.PredictedReach.create({ map, mount, cfg: { enabled: true, radio: OP, environmentLossDb: 25 }, fetchFn });
  tool.open(ctx.PredictedReach.parseState('reach=' + PKC));
  const q = (id) => byTestid(mount, id);
  const settle = () => new Promise((r) => setImmediate(r)).then(() => new Promise((r) => setImmediate(r)));
  return {
    tool, urls, store, q, settle,
    setBody: (s) => { body = response(s); },
    slide: (id, v) => { const s = q(id); s.value = String(v); s.fire('input'); },
  };
}

test('ownerInUse: on while the direction or a stated value no slider replaced is used (#1093 review F3)', () => {
  assert.strictEqual(PR.ownerInUse(STATION, true, {}), true);
  assert.strictEqual(PR.ownerInUse(STATION, false, {}), false);
  assert.strictEqual(PR.ownerInUse(null, true, {}), false);
  const omni = { txPowerDbm: 30, antennaGainDbi: 8 };
  assert.strictEqual(PR.ownerInUse(omni, true, { power: 14 }), true, 'the gain is still the owner\'s');
  assert.strictEqual(PR.ownerInUse(omni, true, { power: 14, txGain: 2 }), false, 'every stated value replaced');
  assert.strictEqual(PR.ownerInUse(STATION, true, { power: 14, txGain: 2, loss: 0 }), true, 'the direction stays');
});

test('panel: the owner\'s values are the starting values, marked; a slider wins; the switch returns the operator\'s', async () => {
  const h = panelHarness({ station: STATION });
  await h.settle();
  assert.strictEqual(h.q('reach-power-value').textContent, '30.5 dBm (owner)');
  assert.strictEqual(h.q('reach-txgain-value').textContent, '8 dBi (owner)');
  assert.strictEqual(h.q('reach-loss-value').textContent, '1.5 dB (owner)');
  assert.strictEqual(h.q('reach-rxgain-value').textContent, '3 dBi');
  assert.strictEqual(h.q('reach-budget').textContent, 'Maximum path loss ' + Math.round(30.5 + 8 + 3 - 1.5 + 130 - 25) + ' dB');
  assert.strictEqual(h.q('reach-owner').hidden, false);
  assert.ok(/points 90°/.test(h.q('reach-direction').textContent), h.q('reach-direction').textContent);
  assert.ok(/ · Owner's radio in use$/.test(h.q('reach-centre').textContent), 'header: ' + h.q('reach-centre').textContent);
  h.slide('reach-power', 14);
  assert.strictEqual(h.q('reach-power-value').textContent, '14 dBm');
  assert.strictEqual(h.q('reach-budget').textContent, 'Maximum path loss ' + Math.round(14 + 8 + 3 - 1.5 + 130 - 25) + ' dB');
  const t = h.q('reach-owner-toggle');
  t.checked = false;
  t.fire('change');
  assert.strictEqual(h.store['mc-reach-owner'], '0');
  assert.strictEqual(h.q('reach-txgain-value').textContent, '3 dBi');
  assert.strictEqual(h.q('reach-direction').hidden, true);
  assert.strictEqual(h.q('reach-budget').textContent, 'Maximum path loss ' + (14 + 3 + 3 - 0 + 130 - 25) + ' dB');
  assert.ok(!/Owner/.test(h.q('reach-centre').textContent), 'header after off: ' + h.q('reach-centre').textContent);
  assert.strictEqual(h.urls.length, 2, 'a budget change asked the server: ' + h.urls.join(' '));
});

test('panel: the viewer\'s "off" is remembered, and no station block hides the switch', async () => {
  const off = panelHarness({ station: STATION, storage: { 'mc-reach-owner': '0' } });
  await off.settle();
  assert.strictEqual(off.q('reach-power-value').textContent, '22 dBm');
  assert.strictEqual(off.q('reach-owner-toggle').checked, false);
  const none = panelHarness({ station: null });
  await none.settle();
  assert.strictEqual(none.q('reach-owner').hidden, true);
  assert.strictEqual(none.q('reach-power-value').textContent, '22 dBm');
});

test('panel: the bearing bins are built once per raster — never on a slider move or a recolour', async () => {
  const h = panelHarness({ station: STATION });
  await h.settle();
  assert.strictEqual(h.tool.binBuildsForTests(), 1);
  for (const v of [10, 12, 14, 16]) h.slide('reach-power', v);
  h.slide('reach-env', 10);
  h.tool.recolorForTests();
  assert.strictEqual(h.tool.binBuildsForTests(), 1, 'bins rebuilt on a budget change');
  // A new raster (a geometry change) builds them again, once.
  h.slide('reach-radius', 6);
  h.q('reach-calculate').fire('click'); // #1778: a geometry change waits for Calculate
  await h.settle();
  h.slide('reach-power', 20);
  assert.strictEqual(h.tool.binBuildsForTests(), 2);
  // An omni station never builds them.
  const omni = panelHarness({ station: { txPowerDbm: 30 } });
  await omni.settle();
  omni.slide('reach-power', 12);
  assert.strictEqual(omni.tool.binBuildsForTests(), 0);
});

// ── 7. The profile's link line ───────────────────────────────────────────

function loadProfile() {
  const win = { addEventListener() {}, removeEventListener() {}, dispatchEvent() {}, localStorage: null, innerWidth: 1280, innerHeight: 800 };
  const ctx = {
    window: win, console, Math, Date, JSON, Array, Object, String, Number, RegExp, Error, TypeError, Boolean, isNaN, isFinite,
    parseInt, parseFloat, URLSearchParams, Map, Set, Promise, encodeURIComponent, decodeURIComponent,
    setTimeout: () => 0, clearTimeout: () => {},
    document: { createElement: () => ({ style: {}, classList: { add() {}, remove() {}, toggle() {} }, setAttribute() {}, appendChild() {},
      addEventListener() {}, textContent: '', innerHTML: '' }), addEventListener() {}, body: { appendChild() {} },
      querySelector: () => null, querySelectorAll: () => [] },
  };
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync('public/antenna-height.js', 'utf8'), ctx);
  vm.runInContext(fs.readFileSync('public/terrain-profile.js', 'utf8'), ctx);
  return ctx.window.TerrainProfile;
}
const TP = loadProfile();

test('profile: the link line names the loss, both margins and an owner\'s radio and aim', () => {
  const data = {
    a: { radio: { txPowerDbm: 30, gainDbi: 8, cableLossDb: 1, azimuthDeg: 270, beamwidthDeg: 60, patternDb: -20, source: 'owner',
      ownerStated: ['txPowerDbm', 'gainDbi', 'cableLossDb'] } },
    b: { radio: { txPowerDbm: 22, gainDbi: 3, cableLossDb: 0, source: 'operator' } },
    link: { lossDb: 118.26, model: 'delta-bullington-p526-v1', sensitivityDbm: -130, environmentLossDb: 25, marginABDb: -1.3, marginBADb: -9.3 },
  };
  assert.strictEqual(TP.linkText(data),
    'Path loss 118 dB · margin A→B −1 dB, B→A −9 dB (sensitivity −130 dBm, 25 dB environment loss).'
      + ' A: owner\'s radio, 30 dBm, 8 dBi, 1 dB cable loss, aimed 270° (−20 dB toward B).');
});

test('profile: only the values the owner stated are named as the owner\'s (#1093 review F2)', () => {
  const link = { lossDb: 118, sensitivityDbm: -130, environmentLossDb: 25, marginABDb: 5, marginBADb: 5 };
  const line = (radio) => TP.linkText({ a: { radio }, b: {}, link });
  const head = 'Path loss 118 dB · margin A→B +5 dB, B→A +5 dB (sensitivity −130 dBm, 25 dB environment loss).';
  // Only the gain stated: the 22 dBm and 0 dB are the operator's, not named.
  assert.strictEqual(line({ txPowerDbm: 22, gainDbi: 8, cableLossDb: 0, source: 'owner', ownerStated: ['gainDbi'] }),
    head + ' A: owner\'s radio, 8 dBi.');
  assert.strictEqual(line({ txPowerDbm: 30.5, gainDbi: 3, cableLossDb: 1.5, source: 'owner', ownerStated: ['txPowerDbm', 'cableLossDb'] }),
    head + ' A: owner\'s radio, 30.5 dBm, 1.5 dB cable loss.');
  // Only a direction: no radio value is the owner's.
  assert.strictEqual(line({ txPowerDbm: 22, gainDbi: 3, cableLossDb: 0, azimuthDeg: 90, patternDb: 0, source: 'owner' }),
    head + ' A: owner\'s radio, aimed 90° (0 dB toward B).');
});

test('profile: no link, no line; an operator-only link has no owner note', () => {
  assert.strictEqual(TP.linkText({}), '');
  assert.strictEqual(TP.linkText({ link: { lossDb: 'x' } }), '');
  const t = TP.linkText({ a: { radio: { source: 'operator' } }, b: {}, link: { lossDb: 100, marginABDb: 12.4, marginBADb: 12.4, sensitivityDbm: -130, environmentLossDb: 25 } });
  assert.strictEqual(t, 'Path loss 100 dB · margin A→B +12 dB, B→A +12 dB (sensitivity −130 dBm, 25 dB environment loss).');
});

// ── 8. Perf ──────────────────────────────────────────────────────────────

/* Perf (F1 of the #1093 review): the steady-state recolour, a slider move,
 * after the once-per-raster bins and counts and a warm-up of both paths.
 * At 1008² (the largest raster served today), where a fixed per-recolour
 * cost shows most, and at 7.1 M px (M0 §6). The best of 9 moves each, at
 * budgets no earlier move used, so no table is reused. */
for (const side of [1008, 2667]) {
  test('perf: a recolour at ' + side + '² px, directional at most 1.5× omni (bins and counts prebuilt once)', () => {
    const n = side * side;
    const raster = new Uint8Array(n);
    for (let i = 0; i < n; i++) raster[i] = (i * 2654435761 >>> 24) & 0xff;
    const meta = { width: side, height: side, bounds: [[55.8, 9.6], [56.5, 10.8]], lossBaseDb: 60, lossStepDb: 0.5, noData: 255 };
    const t0 = Date.now();
    const bins = PR.bearingBins(meta, { lat: 56.15, lon: 10.2 });
    const cum = PR.binCounts(raster, bins);
    const buildMs = Date.now() - t0;
    const dir = { bins, cum, azimuthDeg: 90, beamwidthDeg: 60 };
    const rgba = new Uint8ClampedArray(n * 4);
    const time = (d, budget) => { const s = process.hrtime.bigint(); PR.recolourPixels(rgba, raster, budget, meta, COLORS, d); return Number(process.hrtime.bigint() - s) / 1e6; };
    for (let w = 0; w < 5; w++) { time(null, 150 + w); time(dir, 150 + w); } // warm up
    let omni = Infinity, directional = Infinity;
    for (let k = 0; k < 9; k++) {
      omni = Math.min(omni, time(null, 140 + k * 0.37));
      directional = Math.min(directional, time(dir, 140 + k * 0.37));
    }
    const ratio = directional / omni;
    console.log('     recolour ' + side + '² px: omni ' + omni.toFixed(2) + ' ms, directional ' + directional.toFixed(2) + ' ms (×' + ratio.toFixed(2)
      + '); bins + counts once per raster ' + buildMs + ' ms, ' + ((bins.byteLength + cum.byteLength) / 1e6).toFixed(1) + ' MB');
    assert.ok(ratio <= 1.5, 'directional ×' + ratio.toFixed(2) + ' omni');
  });
}

Promise.all(pending).then(() => {
  console.log('\n' + passed + ' passed, ' + failed + ' failed\n');
  process.exit(failed ? 1 : 0);
});
