/**
 * Unit tests (#1124 M2): public/elevation-raw-layer.js — colour by
 * elevation in the browser from the server's raw-heights tiles — and its
 * flag in public/map-tile-providers.js.
 *
 *   1. pixel parity: the raw fixture the Go encoder wrote
 *      (test-fixtures/dhm-elevation-raw-1124.png), decoded and coloured
 *      here with the ramp from public/style.css's --dhm-elevation-<m>
 *      variables, is the coloured fixture the Go server rendered from the
 *      same grid (dhm-elevation-1124.png), every pixel; internal/dhm's
 *      TestElevationRaw1124_BrowserFixtures keeps both files current;
 *   2. decode: alpha, sign, byte order, the -32768 clamp;
 *   3. the colour table: the whole metre floor((dm+5)/10), clamped; the
 *      ramp's interpolation; no data is transparent;
 *   4. the LRU: its cap, eviction order and refresh on get;
 *   5. the flag: without it (the default) the elevation toggle keeps the
 *      server's tiles; with it, a canvas layer asks for elevation-raw with
 *      the encoding id; a missing or mismatched entry, or a missing CSS
 *      colour, falls back to the server's tiles.
 *
 * The PNGs are decoded by a small decoder below (zlib + the five PNG row
 * filters, RGBA8 and 8-bit palette with tRNS), not by the code under test.
 */
'use strict';
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const assert = require('assert');
const R = require('./public/elevation-raw-layer.js');
const { makeSandbox, buildControl } = require('./tests/map-overlay-sandbox');

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ✅ ' + name); }
  catch (e) { failed++; console.log('  ❌ ' + name + ': ' + e.message); }
}

// ── A PNG decoder for the fixtures ──────────────────────────────────────────
function decodePNG(buf) {
  let p = 8, ihdr, plte = null, trns = null;
  const idat = [];
  while (p < buf.length) {
    const len = buf.readUInt32BE(p), type = buf.toString('ascii', p + 4, p + 8), data = buf.subarray(p + 8, p + 8 + len);
    if (type === 'IHDR') ihdr = { w: data.readUInt32BE(0), h: data.readUInt32BE(4), depth: data[8], ct: data[9], il: data[12] };
    else if (type === 'PLTE') plte = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    p += 12 + len;
  }
  assert.strictEqual(ihdr.depth, 8, 'bit depth');
  assert.strictEqual(ihdr.il, 0, 'interlace');
  const bpp = { 6: 4, 3: 1 }[ihdr.ct];
  assert.ok(bpp, 'colour type ' + ihdr.ct);
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = ihdr.w * bpp, px = Buffer.alloc(stride * ihdr.h);
  for (let y = 0; y < ihdr.h; y++) {
    const f = raw[y * (stride + 1)], src = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? px[y * stride + x - bpp] : 0, b = y ? px[(y - 1) * stride + x] : 0;
      const c = x >= bpp && y ? px[(y - 1) * stride + x - bpp] : 0;
      let v = src[x];
      if (f === 1) v += a;
      else if (f === 2) v += b;
      else if (f === 3) v += (a + b) >> 1;
      else if (f === 4) { const q = a + b - c, pa = Math.abs(q - a), pb = Math.abs(q - b), pc = Math.abs(q - c); v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c; }
      px[y * stride + x] = v & 255;
    }
  }
  if (ihdr.ct === 6) return { w: ihdr.w, h: ihdr.h, rgba: new Uint8Array(px) };
  const rgba = new Uint8Array(ihdr.w * ihdr.h * 4);
  for (let i = 0; i < ihdr.w * ihdr.h; i++) {
    const k = px[i];
    rgba.set([plte[3 * k], plte[3 * k + 1], plte[3 * k + 2], trns && k < trns.length ? trns[k] : 255], 4 * i);
  }
  return { w: ihdr.w, h: ihdr.h, rgba };
}

// The ramp exactly as the page reads it: stops are the --dhm-elevation-<m>
// variables of public/style.css (TestDHM792_LegendCSSMatchesTheRamp pins
// them to dhm.ElevationRamp, and the server's legendM lists the same m).
const CSS = fs.readFileSync(path.join(__dirname, 'public', 'style.css'), 'utf8');
const CSS_VARS = {};
for (const m of CSS.matchAll(/(--dhm-elevation-(\d+))\s*:\s*([^;]+);/g)) CSS_VARS[m[1]] = m[3];
const LEGEND_M = Object.keys(CSS_VARS).map(k => Number(k.split('-').pop())).sort((a, b) => a - b);
const readVar = (n) => CSS_VARS[n] || '';

function rgbaOf(u32) { return new Uint8Array(new Uint32Array([u32]).buffer); }

console.log('\n=== #1124 M2 elevation drawn in the browser from raw heights ===');

// ── 1. Pixel parity with the server-rendered tile ──────────────────────────
test('the raw fixture coloured here is the server-coloured fixture, every pixel', () => {
  const raw = decodePNG(fs.readFileSync(path.join(__dirname, 'test-fixtures', 'dhm-elevation-raw-1124.png')));
  const ref = decodePNG(fs.readFileSync(path.join(__dirname, 'test-fixtures', 'dhm-elevation-1124.png')));
  assert.strictEqual(raw.w, 256); assert.strictEqual(ref.w, 256);
  assert.deepStrictEqual(LEGEND_M, [0, 2, 5, 10, 15, 20, 25, 30, 40, 50, 65, 80, 100, 130, 175]);
  const stops = R.stopsFromCSS(LEGEND_M, readVar);
  assert.ok(stops, 'every stop has a colour');
  const out = new Uint8Array(256 * 256 * 4);
  R.colour(R.decode(raw.rgba), R.rampTable(stops), new Uint32Array(out.buffer));
  let coloured = 0, clear = 0;
  for (let i = 0; i < 256 * 256; i++) {
    const a = ref.rgba[4 * i + 3];
    if (a === 0) {
      assert.strictEqual(out[4 * i + 3], 0, `pixel ${i}: transparent on the server, alpha ${out[4 * i + 3]} here`);
      clear++;
      continue;
    }
    for (let ch = 0; ch < 4; ch++) {
      if (out[4 * i + ch] !== ref.rgba[4 * i + ch]) {
        throw new Error(`pixel ${i % 256},${i >> 8}: ${Array.from(out.subarray(4 * i, 4 * i + 4))} here, ` +
          `${Array.from(ref.rgba.subarray(4 * i, 4 * i + 4))} on the server`);
      }
    }
    coloured++;
  }
  assert.ok(coloured > 40000 && clear > 2000, `${coloured} coloured, ${clear} clear`);
});

test('the parity covers every ramp colour the server used, and the clamps', () => {
  const ref = decodePNG(fs.readFileSync(path.join(__dirname, 'test-fixtures', 'dhm-elevation-1124.png')));
  const seen = new Set();
  for (let i = 0; i < 256 * 256; i++) if (ref.rgba[4 * i + 3]) seen.add(ref.rgba.subarray(4 * i, 4 * i + 3).join(','));
  const top = CSS_VARS['--dhm-elevation-175'], bottom = CSS_VARS['--dhm-elevation-0'];
  assert.ok(seen.has(R.parseHex(top).join(',')), 'the top colour (ground above 175 m)');
  assert.ok(seen.has(R.parseHex(bottom).join(',')), 'the 0 m colour (Lammefjord)');
  assert.ok(seen.size > 150, `${seen.size} distinct colours`);
});

// ── 2. Decode ───────────────────────────────────────────────────────────────
test('decode: big-endian int16 in R/G, alpha 255 only; -32768 stays a height', () => {
  const rgba = new Uint8Array(256 * 256 * 4);
  const put = (i, r, g, b, a) => rgba.set([r, g, b, a], 4 * i);
  put(0, 0x06, 0xd6, 0, 255); // 1750 dm
  put(1, 0xff, 0xfe, 0, 255); // -2 dm
  put(2, 0x80, 0x00, 0, 255); // -32768, the clamp
  put(3, 0x7f, 0xff, 0, 255); // 32767
  put(4, 0x06, 0xd6, 0, 254); // not opaque: no height
  put(5, 0, 0, 0, 0);
  put(6, 0, 0, 0, 255); // 0 dm, a height (0..0.1 m)
  const h = R.decode(rgba);
  assert.ok(h instanceof Int16Array && h.length === 65536);
  assert.deepStrictEqual(Array.from(h.subarray(0, 7)), [1750, -2, -32767, 32767, R.NODATA, R.NODATA, 0]);
  const again = R.decode(rgba, h);
  assert.strictEqual(again, h, 'decodes into the array given');
});

// ── 3. The colour table ─────────────────────────────────────────────────────
test('colour table: metre floor((dm+5)/10), clamped to 0..top; no data clear', () => {
  const stops = [{ m: 0, r: 0, g: 0, b: 0 }, { m: 10, r: 100, g: 200, b: 50 }];
  const lut = R.rampTable(stops);
  const c = (dm) => Array.from(rgbaOf(lut[dm + 32768]));
  assert.deepStrictEqual(c(R.NODATA), [0, 0, 0, 0]);
  assert.deepStrictEqual(c(14), [10, 20, 5, 255], '1.4 m is metre 1');
  assert.deepStrictEqual(c(15), [20, 40, 10, 255], '1.5 m is metre 2');
  assert.deepStrictEqual(c(-5), [0, 0, 0, 255], '-0.5 m is metre 0');
  assert.deepStrictEqual(c(-3000), [0, 0, 0, 255], 'below 0 m clamps to 0');
  assert.deepStrictEqual(c(94), [90, 180, 45, 255]);
  assert.deepStrictEqual(c(95), [100, 200, 50, 255]);
  assert.deepStrictEqual(c(32767), [100, 200, 50, 255], 'above the top clamps to it');
});

test('metre colours: the stops exactly, the mix rounded per channel between them', () => {
  const stops = R.stopsFromCSS(LEGEND_M, readVar);
  const mc = R.metreColours(stops);
  assert.strictEqual(mc.length, 176 * 3);
  for (const s of stops) assert.deepStrictEqual(Array.from(mc.subarray(3 * s.m, 3 * s.m + 3)), [s.r, s.g, s.b], s.m + ' m');
  // 1 m: half way from #007974 to #1f9b82: 15.5→16, 138, 123.
  assert.deepStrictEqual(Array.from(mc.subarray(3, 6)), [16, 138, 123]);
});

test('colour writes one lookup per pixel into the view given', () => {
  const h = new Int16Array(65536).fill(R.NODATA);
  h[7] = 20;
  const lut = R.rampTable([{ m: 0, r: 1, g: 2, b: 3 }, { m: 2, r: 9, g: 9, b: 9 }]);
  const out = new Uint8Array(65536 * 4).fill(77);
  R.colour(h, lut, new Uint32Array(out.buffer));
  assert.deepStrictEqual(Array.from(out.subarray(28, 32)), [9, 9, 9, 255]);
  assert.deepStrictEqual(Array.from(out.subarray(0, 4)), [0, 0, 0, 0]);
});

test('CSS colours: #rrggbb and #rgb; a missing stop colour is no ramp', () => {
  assert.deepStrictEqual(R.parseHex(' #0a0B0c '), [10, 11, 12]);
  assert.deepStrictEqual(R.parseHex('#fa0'), [255, 170, 0]);
  for (const bad of ['', 'red', '#12345', 'rgb(1,2,3)', null]) assert.strictEqual(R.parseHex(bad), null, String(bad));
  assert.strictEqual(R.stopsFromCSS([0, 2, 3], readVar), null, '--dhm-elevation-3 is not defined');
});

// ── 4. The LRU ──────────────────────────────────────────────────────────────
test('LRU: capped, evicts the least recently used, get refreshes', () => {
  const l = new R.LRU(3);
  l.set('a', 1); l.set('b', 2); l.set('c', 3);
  assert.strictEqual(l.get('a'), 1);
  l.set('d', 4);
  assert.strictEqual(l.size, 3);
  assert.strictEqual(l.get('b'), undefined, 'b was the least recently used');
  assert.deepStrictEqual(['a', 'c', 'd'].map(k => l.get(k)), [1, 3, 4]);
  l.set('a', 9); l.set('e', 5);
  assert.strictEqual(l.get('c'), undefined);
  l.delete('a'); assert.strictEqual(l.size, 2);
  l.clear(); assert.strictEqual(l.size, 0);
  assert.strictEqual(R.CACHE_TILES, 128, 'the documented cap (16 MiB of arrays)');
});

// ── 5. The flag in map-tile-providers.js ───────────────────────────────────
const ATTRIBUTION = 'Indeholder data fra Klimadatastyrelsen, Danmarks Højdemodel, CC BY 4.0';
const ELEVATION = { id: 'elevation', minZoom: 9, maxZoom: 13, datasetName: 'Danmarks Højdemodel',
  datasetUrl: 'https://example.invalid/wcs', attribution: ATTRIBUTION + ' — data bearbejdet', legendM: LEGEND_M, style: 'ramp-0123abcd' };
const RAW = { id: 'elevation-raw', minZoom: 9, maxZoom: 13, datasetName: 'Danmarks Højdemodel',
  datasetUrl: 'https://example.invalid/wcs', attribution: ATTRIBUTION + ' — data bearbejdet', style: 'dm16-v1' };
function dhm(extra) {
  return {
    enabled: true, url: '/api/map/dhm/wms', layer: 'dhm_terraen_skyggekort',
    minZoom: 7, maxZoom: 19, bounds: [[54.4265, 7.99125], [57.778, 15.5995]], attribution: ATTRIBUTION,
    datasetName: 'Danmarks Højdemodel', datasetUrl: 'https://example.invalid/', licenseName: 'CC BY 4.0',
    licenseUrl: 'https://creativecommons.org/licenses/by/4.0/',
    overlays: [{ id: 'terrain', minZoom: 7, maxZoom: 19, datasetName: 'D', datasetUrl: 'https://example.invalid/t' }, ELEVATION].concat(extra),
  };
}
// The elevation toggle's layer as the control builds it, with a stub
// ElevationRaw that records the canvas layer's arguments.
function elevationLayer({ flag, overlays = [RAW], css = CSS_VARS }) {
  // flag: true stores '1', a string stores that value, false nothing.
  const stored = flag === true ? '1' : typeof flag === 'string' ? flag : null;
  const ctx = makeSandbox({ dhm: dhm(overlays), storage: stored != null ? { 'mc-elevation-raw': stored } : {} });
  const made = [];
  ctx.getComputedStyle = () => ({ getPropertyValue: (n) => css[n] || '' });
  ctx.window.ElevationRaw = Object.assign({}, R, { layer: (url, opts, lut) => { const l = { kind: 'canvas', url, opts, lut, on() {}, off() {} }; made.push(l); return l; } });
  const { ctl } = buildControl(ctx);
  const label = Object.keys(ctl.overlays).find(k => k.indexOf('Colour by elevation') === 0);
  return { layer: ctl.overlays[label], made };
}

test('default (no flag): the elevation toggle draws the server-coloured tiles', () => {
  const { layer, made } = elevationLayer({ flag: false });
  assert.strictEqual(layer.kind, 'wms');
  assert.strictEqual(layer.options.layers, 'elevation');
  assert.strictEqual(layer.options.styles, 'ramp-0123abcd');
  assert.strictEqual(made.length, 0);
});

test('flag on: a canvas layer asks for elevation-raw with its encoding id and the ramp', () => {
  const { layer, made } = elevationLayer({ flag: true });
  assert.strictEqual(made.length, 1);
  assert.strictEqual(layer, made[0]);
  assert.strictEqual(layer.url, '/api/map/dhm/wms');
  assert.strictEqual(layer.opts.layers, 'elevation-raw');
  assert.strictEqual(layer.opts.styles, 'dm16-v1');
  assert.strictEqual(layer.opts.maxNativeZoom, 13);
  assert.strictEqual(layer.opts.minZoom, 9);
  assert.strictEqual(layer.opts.pane, 'mcElevationPane');
  assert.ok(/data bearbejdet/.test(layer.opts.attribution), 'the derived credit');
  assert.deepStrictEqual(Array.from(layer.lut), Array.from(R.rampTable(R.stopsFromCSS(LEGEND_M, readVar))));
});

test("only the stored value '1' is the flag: any other value is the server-coloured tiles (#1141 N4 MA)", () => {
  for (const v of ['0', '', 'true', 'yes', ' 1', '1 ', '01', 'null']) {
    const { layer, made } = elevationLayer({ flag: v });
    assert.strictEqual(layer.kind, 'wms', JSON.stringify(v));
    assert.strictEqual(made.length, 0, JSON.stringify(v));
  }
});

test('flag on, but no usable raw entry or ramp: the server-coloured tiles', () => {
  for (const [why, opts] of [
    ['no entry', { overlays: [] }],
    ['another zoom range', { overlays: [Object.assign({}, RAW, { maxZoom: 14 })] }],
    ['a malformed style', { overlays: [Object.assign({}, RAW, { style: 'DM16 v1' })] }],
    ['a stop colour missing', { css: Object.assign({}, CSS_VARS, { '--dhm-elevation-65': '' }) }],
  ]) {
    const { layer, made } = elevationLayer(Object.assign({ flag: true }, opts));
    assert.strictEqual(layer.kind, 'wms', why);
    assert.strictEqual(made.length, 0, why);
  }
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
