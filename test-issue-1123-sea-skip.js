/* test-issue-1123-sea-skip.js — #1123 M2.
 *
 * The server clips the hillshades (terrain, surface) and the orthophoto to
 * Danish land plus a buffer, and sends dhm.seaMask: the z12 tiles where no
 * Danish layer paints (the foreign mask's tiles plus the open sea). The
 * Map page requests none of them:
 *
 *   S1  terrain and surface (skipSea: true) skip every tile the mask
 *       skips: at the mask zoom, above it, and below it only when every
 *       z12 tile under it is marked;
 *   S2  contours and elevation (no skipSea) skip nothing, nor does an
 *       overlay without seaMask, or with a malformed one;
 *   S3  Leaflet's own bounds test still applies;
 *   S4  the ortho layer skips by its foreignMask, which the server sets to
 *       the sea mask (test-issue-728-ortho-base.js keeps pinning the rest).
 *
 * Runs via: node test-issue-1123-sea-skip.js  (pure vm sandbox)
 */
'use strict';
const assert = require('assert');
const { makeSandbox, buildControl } = require('./tests/map-overlay-sandbox');

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ✅ ' + name); }
  catch (e) { failed++; console.log('  ❌ ' + name + ': ' + e.message); }
}

// A mask in the server's encoding (internal/dhm.TileMask): bits row-major,
// least significant bit first, base64.
function mask(z, x0, y0, cols, rows, marked) {
  const bytes = Buffer.alloc(Math.ceil(cols * rows / 8));
  for (const [c, r] of marked) { const i = r * cols + c; bytes[i >> 3] |= 1 << (i & 7); }
  return { z, x0, y0, cols, rows, bits: bytes.toString('base64') };
}

// 4×2 window at z12 from (2190, 1270); marked: (2192..2193, 1270), (2192, 1271).
const SEA = mask(12, 2190, 1270, 4, 2, [[2, 0], [3, 0], [2, 1]]);
const DS = 'https://datafordeler.dk/dataoversigt/danmarks-hoejdemodel-dhm/dhm-wms/';

// The block as cmd/server/dhm_proxy.go sends it with the land clip on.
function dhmBlock(extra, skip) {
  skip = skip || { terrain: true, surface: true };
  return Object.assign({
    enabled: true, url: '/api/map/dhm/wms', layer: 'dhm_terraen_skyggekort',
    minZoom: 7, maxZoom: 19, bounds: [[54.4265, 7.99125], [57.778, 15.5995]],
    attribution: 'Indeholder data fra Klimadatastyrelsen, Danmarks Højdemodel, CC BY 4.0',
    datasetName: 'Danmarks Højdemodel', datasetUrl: 'https://datafordeler.dk/dataoversigt/danmarks-hoejdemodel-dhm/',
    licenseName: 'CC BY 4.0', licenseUrl: 'https://creativecommons.org/licenses/by/4.0/',
    overlays: [
      { id: 'terrain', minZoom: 7, maxZoom: 19, datasetName: 'Danmarks Højdemodel', datasetUrl: DS, skipSea: skip.terrain },
      { id: 'surface', minZoom: 7, maxZoom: 19, datasetName: 'Danmarks Højdemodel', datasetUrl: DS, skipSea: skip.surface },
      { id: 'contours', minZoom: 14, maxZoom: 19, datasetName: 'Danmarks Højdemodel', datasetUrl: DS },
    ],
    seaMask: SEA,
  }, extra || {});
}

function overlays(dhm) {
  const ctx = makeSandbox({ dhm });
  const { ctl } = buildControl(ctx);
  const byId = {};
  for (const name of Object.keys(ctl.overlays || {})) {
    const l = ctl.overlays[name];
    byId[l.options.layers] = (z, x, y) => l._isValidTile({ z, x, y });
  }
  return byId;
}

console.log('\n=== #1123 M2 the Map page skips the sea ===');

test('S1 terrain and surface: marked z12 tiles are not requested, others are', () => {
  const o = overlays(dhmBlock());
  for (const id of ['terrain', 'surface']) {
    assert.strictEqual(o[id](12, 2192, 1270), false, id + ' marked');
    assert.strictEqual(o[id](12, 2192, 1271), false, id + ' marked');
    assert.strictEqual(o[id](12, 2190, 1270), true, id + ' unmarked');
    assert.strictEqual(o[id](12, 2193, 1271), true, id + ' unmarked');
  }
});

test('S1 above the mask zoom: a tile inside a marked z12 tile is not requested', () => {
  const o = overlays(dhmBlock());
  assert.strictEqual(o.terrain(15, 2192 * 8 + 7, 1270 * 8), false);
  assert.strictEqual(o.surface(19, 2193 * 128 + 127, 1270 * 128 + 127), false);
  assert.strictEqual(o.terrain(15, 2193 * 8, 1271 * 8), true);
});

test('S1 below it: skipped only when every z12 tile under it is marked', () => {
  // z11 (1096, 635) holds z12 x 2192..2193, y 1270..1271: (2193, 1271) is open.
  assert.strictEqual(overlays(dhmBlock()).terrain(11, 1096, 635), true);
  const all = mask(12, 2190, 1270, 4, 2, [[2, 0], [3, 0], [2, 1], [3, 1]]);
  const o = overlays(dhmBlock({ seaMask: all }));
  assert.strictEqual(o.terrain(11, 1096, 635), false);
  assert.strictEqual(o.surface(9, 274, 158), false, 'z9: every z12 tile in the window under it is marked');
  assert.strictEqual(o.terrain(11, 1000, 600), true, 'no z12 tile in the window: left to bounds');
});

test('S2 contours and elevation skip nothing', () => {
  const ELEV = { id: 'elevation', minZoom: 9, maxZoom: 13, datasetName: 'Danmarks Højdemodel', datasetUrl: DS,
    attribution: 'Indeholder data fra Klimadatastyrelsen, Danmarks Højdemodel, CC BY 4.0 — data bearbejdet',
    legendM: [0, 2, 5], style: 'ramp-471e5e7c' };
  const b = dhmBlock();
  b.overlays.push(ELEV);
  const o = overlays(b);
  assert.ok(o.contours && o.elevation, 'both offered');
  assert.strictEqual(o.contours(14, 2192 * 4, 1270 * 4), true);
  assert.strictEqual(o.elevation(12, 2192, 1270), true);
});

test('S2 without skipSea (a server before #1123), terrain and surface skip nothing', () => {
  const o = overlays(dhmBlock({}, { terrain: undefined, surface: false }));
  assert.strictEqual(o.terrain(12, 2192, 1270), true);
  assert.strictEqual(o.surface(12, 2192, 1270), true);
});

for (const [label, m] of [['absent', undefined], ['not an object', 'AAAA'], ['bad bits length', Object.assign({}, SEA, { bits: 'AAAA' })],
  ['bad base64', Object.assign({}, SEA, { bits: '!!' })], ['zero cols', Object.assign({}, SEA, { cols: 0 })]]) {
  test('S2 a ' + label + ' seaMask is ignored: every tile is left to bounds', () => {
    const o = overlays(dhmBlock({ seaMask: m }));
    assert.strictEqual(o.terrain(12, 2192, 1270), true);
    assert.strictEqual(o.surface(12, 2192, 1271), true);
  });
}

test('S3 Leaflet\'s bounds test still applies', () => {
  const ctx = makeSandbox({ dhm: dhmBlock() });
  const wms = ctx.L.tileLayer.wms;
  ctx.L.tileLayer.wms = (u, opts) => Object.assign(wms(u, opts), { _isValidTile(c) { return c.x !== 2190; } });
  const { ctl } = buildControl(ctx);
  const terrain = Object.values(ctl.overlays).find(l => l.options.layers === 'terrain');
  assert.strictEqual(terrain._isValidTile({ z: 12, x: 2190, y: 1270 }), false, 'out of bounds');
  assert.strictEqual(terrain._isValidTile({ z: 12, x: 2191, y: 1270 }), true);
  assert.strictEqual(terrain._isValidTile({ z: 12, x: 2192, y: 1270 }), false, 'marked');
});

test('S4 the ortho layer skips by its foreignMask (the server\'s sea mask)', () => {
  const ortho = {
    url: '/api/map/dhm/ortho/{z}/{x}/{y}', minZoom: 7, maxZoom: 20,
    bounds: [[54.4265, 7.99125], [57.778, 15.5995]],
    attribution: 'Indeholder data fra GeoDanmark (@geodanmark), Ortofoto forår, CC BY 4.0',
    sourceName: '@geodanmark', sourceUrl: 'https://www.geodanmark.dk/home/vejledninger/vilkaar-for-data-anvendelse/',
    datasetName: 'Ortofoto forår', datasetUrl: 'https://datafordeler.dk/dataoversigt/geodanmark-ortofoto/ortofoto-foraar-web-mercator-wmts/',
    licenseName: 'CC BY 4.0', licenseUrl: 'https://creativecommons.org/licenses/by/4.0/',
    foreignMask: SEA,
  };
  const ctx = makeSandbox({ dhm: dhmBlock({ ortho }) });
  const { ctl } = buildControl(ctx);
  const entry = Object.values(ctl.base).find(l => l.options && l.options.className === 'mc-ortho-tiles');
  assert.ok(entry, 'ortho offered');
  assert.strictEqual(entry._isValidTile({ z: 12, x: 2192, y: 1270 }), false);
  assert.strictEqual(entry._isValidTile({ z: 12, x: 2190, y: 1270 }), true);
});

// Perf: Leaflet runs _isValidTile for every tile in range on each move.
// Worst case is a low zoom tile over marked tiles (1024 z12 tiles under
// one z7 tile), as in #728 A5, over a window of the server mask's size.
// Best of 5 runs, each on freshly built overlays (no state carried over),
// so one run slowed by background load or a GC pause does not fail it
// (R2); a real regression (e.g. O(window) per check) is slow every run.
test('S1 perf: every z7–z11 tile and 1000 per zoom above of a full 88×69 window check in well under the budget (best of 5)', () => {
  const marked = [];
  for (let r = 0; r < 69; r++) for (let c = 0; c < 88; c++) marked.push([c, r]);
  const block = dhmBlock({ seaMask: mask(12, 2138, 1238, 88, 69, marked) });
  let checks = 0;
  let best = Infinity;
  const runs = [];
  for (let run = 0; run < 5; run++) {
    const o = overlays(block);
    checks = 0;
    const t0 = process.hrtime.bigint();
    for (let z = 7; z <= 11; z++) {
      const s = 2 ** (12 - z);
      for (let y = Math.floor(1238 / s); y <= Math.floor((1238 + 68) / s); y++)
        for (let x = Math.floor(2138 / s); x <= Math.floor((2138 + 87) / s); x++) { o.terrain(z, x, y); checks++; }
    }
    for (let z = 13; z <= 19; z++) for (let i = 0; i < 1000; i++) { o.surface(z, (2138 << (z - 12)) + i, 1238 << (z - 12)); checks++; }
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    runs.push(ms.toFixed(1));
    if (ms < best) best = ms;
  }
  console.log('       ' + checks + ' tile checks, best ' + best.toFixed(1) + ' ms (runs ' + runs.join(', ') + ')');
  assert.ok(best < 100, checks + ' checks took ' + best.toFixed(1) + ' ms at best');
});

console.log(`\n#1123 sea skip: ${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
