/**
 * E2E (#1124 M2): colour by elevation drawn in the browser from the
 * server's raw-heights tiles (public/elevation-raw-layer.js), behind the
 * localStorage flag mc-elevation-raw until M3.
 *
 * Nothing leaves the machine: /api/config/client is intercepted and given
 * the dhm block with the elevation and elevation-raw entries as
 * cmd/server/dhm_proxy.go sends them; every layers=elevation-raw tile is
 * test-fixtures/dhm-elevation-raw-1124.png and every layers=elevation tile
 * dhm-elevation-1124.png, both written by the Go encoder from one grid
 * (internal/dhm TestElevationRaw1124_BrowserFixtures); third-party base
 * tiles are stubs.
 *
 * Asserts:
 *   1. default (no flag), 1920x1080: the toggle draws the server's
 *      layers=elevation images; no elevation-raw tile is asked for;
 *   2. flag on, 1920x1080 at z13: canvas tiles, every request
 *      layers=elevation-raw&styles=dm16-v1 with the exact 11-key shape, no
 *      layers=elevation; pixel parity in Chromium: every painted tile's
 *      pixels are the server-coloured fixture's, decoded by the browser;
 *   3. perf at 4x CPU throttling: recolour() of the whole 1920x1080 view
 *      (every live tile from its cached Int16Array) makes no request and
 *      takes at most 100 ms median and 250 ms worst of 7, in GitHub-runner
 *      time: the budgets are scaled by a calibration loop timed in the
 *      same page, interleaved with the recolours (#1141 F1); one tile's
 *      decode and colour are timed and logged;
 *   4. zoom: + to z14 asks for no tile above z13 and the painted z13
 *      tiles stay on screen (upscaled); back to z13 they are repainted
 *      without a refetch of the cached ones failing;
 *   5. the memory bound (#1141 F3, F4, F6): after a pan the cached arrays
 *      are exactly the live tiles'; a zoom that drops tiles still loading
 *      (fetch in flight, or decode in flight) cancels their fetches, keeps
 *      none of their arrays and reports no tileerror, while the painted
 *      tiles (`complete`) stay; removing the layer leaves no array;
 *   6. a DHM placeholder (1x1) is a loaded tile retried once by the shared
 *      #728 N3 retry, then painted: two requests per tile (#1141 F4, F5);
 *   7. 375x560 touch, flag on, cold start: one tap on the toggle draws
 *      canvas tiles (the existing user flow, unchanged);
 *   8. no console errors.
 *
 * Usage:
 *   BASE_URL=http://localhost:13900 node test-issue-1124-elevation-raw-e2e.js
 */
'use strict';
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { chromium } = require('playwright');

const BASE = process.env.BASE_URL || 'http://localhost:13900';
const DHM_PATH = '/api/map/dhm/wms';
const ATTRIBUTION = 'Indeholder data fra Klimadatastyrelsen, Danmarks Højdemodel, CC BY 4.0';
const RAMP_STYLE = 'ramp-471e5e7c';
const RAW_STYLE = 'dm16-v1';
const ENTRY = { minZoom: 9, maxZoom: 13, datasetName: 'Danmarks Højdemodel', datasetUrl: 'https://datafordeler.dk/dataoversigt/danmarks-hoejdemodel-dhm/dhm-wcs/', attribution: ATTRIBUTION + ' — data bearbejdet' };
const DHM_BLOCK = {
  enabled: true, url: DHM_PATH, layer: 'dhm_terraen_skyggekort',
  minZoom: 7, maxZoom: 19, bounds: [[54.4265, 7.99125], [57.778, 15.5995]], attribution: ATTRIBUTION,
  datasetName: 'Danmarks Højdemodel', datasetUrl: 'https://datafordeler.dk/dataoversigt/danmarks-hoejdemodel-dhm/',
  licenseName: 'CC BY 4.0', licenseUrl: 'https://creativecommons.org/licenses/by/4.0/', attributionDerived: ATTRIBUTION + ' — data bearbejdet',
  overlays: [
    { id: 'terrain', minZoom: 7, maxZoom: 19, datasetName: 'Danmarks Højdemodel', datasetUrl: 'https://datafordeler.dk/dataoversigt/danmarks-hoejdemodel-dhm/dhm-wms/' },
    { id: 'surface', minZoom: 7, maxZoom: 19, datasetName: 'Danmarks Højdemodel', datasetUrl: 'https://datafordeler.dk/dataoversigt/danmarks-hoejdemodel-dhm/dhm-wms/' },
    { id: 'contours', minZoom: 14, maxZoom: 19, datasetName: 'Danmarks Højdemodel', datasetUrl: 'https://datafordeler.dk/dataoversigt/danmarks-hoejdemodel-dhm/dhm-wms/' },
    Object.assign({ id: 'elevation', legendM: [0, 2, 5, 10, 15, 20, 25, 30, 40, 50, 65, 80, 100, 130, 175], style: RAMP_STYLE }, ENTRY),
    Object.assign({ id: 'elevation-raw', style: RAW_STYLE }, ENTRY),
  ],
};
const RAW_TILE = fs.readFileSync(path.join(__dirname, 'test-fixtures', 'dhm-elevation-raw-1124.png'));
const RAMP_TILE = fs.readFileSync(path.join(__dirname, 'test-fixtures', 'dhm-elevation-1124.png'));
const CPH = { lat: 55.676, lon: 12.568 };
// Budgets (#1124): a recolour of the whole view at 4x CPU throttling, in
// GitHub-runner time (#1141 F1). The step times a calibration loop in the
// same page, interleaved with the recolours; CALIB_ON_RUNNER_MS is its
// median on the runner (the step logs it). On a slower host both budgets
// grow by calibration / CALIB_ON_RUNNER_MS, never below 1x, so a slow
// host is not a failure and a slow recolour still is. Runner: recolour
// median 18.2 ms, worst 20.7 ms; Apple silicon: recolour 10.5 ms,
// calibration 7.9-11.8 ms, so about 12 ms on the runner.
const RECOLOUR_MEDIAN_MS = 100;
const RECOLOUR_MAX_MS = 250;
const CALIB_ON_RUNNER_MS = 12;

// A 1x1 PNG for third-party base tiles.
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c; }
  return t;
})();
function crc32(buf) { let c = -1; for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ -1) >>> 0; }
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
function rgbaPNG(W, H, rgba) {
  const row = Buffer.alloc(W * 4 + 1);
  for (let i = 0; i < W; i++) row.set(rgba, 1 + i * 4);
  const raw = Buffer.concat(Array.from({ length: H }, () => row));
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(W, 0); ihdr.writeUInt32BE(H, 4); ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([Buffer.from('\x89PNG\r\n\x1a\n', 'binary'), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
const DHM_TILE = rgbaPNG(256, 256, [128, 128, 128, 90]);
// A DHM placeholder: busy, unavailable or outside (#728 N3).
const PLACEHOLDER = rgbaPNG(1, 1, [0, 0, 0, 0]);
const BASE_TILE = rgbaPNG(1, 1, [242, 239, 233, 255]);

function bboxZoom(u) {
  const b = (u.searchParams.get('bbox') || '').split(',').map(Number);
  return Math.round(Math.log2(2 * 20037508.342789244 / (b[2] - b[0])));
}

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + e.message); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }

(async () => {
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
  console.log(`\n=== #1124 M2 elevation drawn in the browser from raw heights against ${BASE} ===\n`);
  const consoleErrors = [];

  async function newCtx({ phone = false, viewport = { width: 1920, height: 1080 }, flag = false } = {}) {
    const ctx = await browser.newContext(phone ? { viewport, isMobile: true, hasTouch: true, deviceScaleFactor: 2 } : { viewport });
    // hold(u): answer that tile only when release() is called;
    // placeholderFirst: each raw tile URL is a placeholder the first time.
    const rec = { tiles: [], hold: null, held: [], placeholderFirst: false, seen: new Map() };
    rec.release = () => rec.held.splice(0).forEach(r => r());
    await ctx.route(BASE + '/api/config/client', async (route) => {
      const response = await route.fetch();
      const config = await response.json();
      config.dhm = DHM_BLOCK;
      await route.fulfill({ response, json: config });
    });
    await ctx.route(url => new URL(url).pathname === DHM_PATH, async (route) => {
      const u = new URL(route.request().url());
      rec.tiles.push(u);
      const l = u.searchParams.get('layers');
      let body = l === 'elevation-raw' ? RAW_TILE : l === 'elevation' ? RAMP_TILE : DHM_TILE;
      if (l === 'elevation-raw') {
        const n = (rec.seen.get(u.href) || 0) + 1;
        rec.seen.set(u.href, n);
        if (rec.placeholderFirst && n === 1) body = PLACEHOLDER;
        if (rec.hold && rec.hold(u)) await new Promise(r => rec.held.push(r));
      }
      // A held tile may have been aborted by the page meanwhile.
      await route.fulfill({ status: 200, contentType: 'image/png', body, headers: { 'Cache-Control': 'no-store' } }).catch(() => {});
    });
    await ctx.route(/^https?:\/\/(?!localhost|127\.0\.0\.1)/i, async (route) => {
      if (route.request().resourceType() !== 'image') { await route.continue(); return; }
      await route.fulfill({ status: 200, contentType: 'image/png', body: BASE_TILE });
    });
    if (flag) await ctx.addInitScript(() => { try { localStorage.setItem('mc-elevation-raw', '1'); } catch (_) {} });
    // Every elevation-raw fetch with its AbortSignal, to see it cancelled.
    await ctx.addInitScript(() => {
      const f = window.fetch;
      window.__mcRawFetches = [];
      window.fetch = function (input, init) {
        const url = String(input && input.url ? input.url : input);
        if (/layers=elevation-raw/.test(url)) window.__mcRawFetches.push({ url, signal: init && init.signal });
        return f.apply(this, arguments);
      };
    });
    const page = await ctx.newPage();
    page.on('console', m => { if (m.type() === 'error') consoleErrors.push(m.text()); });
    page.on('pageerror', e => consoleErrors.push(String(e)));
    return { ctx, page, rec };
  }
  const byLayer = (rec, id, from) => rec.tiles.slice(from || 0).filter(u => u.searchParams.get('layers') === id);

  async function openMap(page, zoom, extra) {
    await page.goto(`${BASE}/#/map?lat=${CPH.lat}&lon=${CPH.lon}&zoom=${zoom}${extra || ''}`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.leaflet-control-layers-overlays label[data-overlay-id="dhm-elevation"]', { state: 'attached', timeout: 20000 });
    await page.waitForFunction(() => window.__mc_map, null, { timeout: 15000 });
  }
  // Waits until the elevation pane's tiles are all loaded.
  async function settled(page, sel) {
    await page.waitForFunction((sel) => {
      const pane = document.querySelector('.leaflet-pane.mc-elevation-pane');
      const l = window.__mc_map && window.__mc_map._mcElevationLayer;
      return pane && pane.querySelectorAll(sel).length > 0 && l && !l.isLoading();
    }, sel, { timeout: 20000 });
    await page.waitForTimeout(300);
  }

  // ── 1. Default: the server's tiles ──────────────────────────────────────
  {
    const { ctx, page, rec } = await newCtx();
    try {
      await step('default (no flag): images of layers=elevation, no elevation-raw request', async () => {
        await openMap(page, 13, '&elevation=1');
        await settled(page, 'img.leaflet-tile');
        const s = await page.evaluate(() => {
          const pane = document.querySelector('.leaflet-pane.mc-elevation-pane');
          return { imgs: pane.querySelectorAll('img.leaflet-tile').length, canvases: pane.querySelectorAll('canvas').length };
        });
        assert(s.imgs > 0 && s.canvases === 0, JSON.stringify(s));
        assert(byLayer(rec, 'elevation').length > 0, 'no elevation tile');
        assert(byLayer(rec, 'elevation-raw').length === 0, 'asked for elevation-raw without the flag');
        assert(byLayer(rec, 'elevation').every(u => u.searchParams.get('styles') === RAMP_STYLE), 'styles');
      });
    } finally { await ctx.close(); }
  }

  // ── 2-4. Flag on, 1920x1080 ─────────────────────────────────────────────
  {
    const { ctx, page, rec } = await newCtx({ flag: true });
    try {
      await step('flag on: canvas tiles from layers=elevation-raw&styles=dm16-v1, the exact request shape', async () => {
        await openMap(page, 13, '&elevation=1');
        await settled(page, 'canvas.leaflet-tile');
        const raw = byLayer(rec, 'elevation-raw');
        assert(raw.length >= 40, raw.length + ' raw tiles for a 1920x1080 view');
        assert(byLayer(rec, 'elevation').length === 0, 'asked for the server-coloured tiles too');
        for (const u of raw) {
          assert(u.searchParams.get('styles') === RAW_STYLE, 'styles ' + u.searchParams.get('styles'));
          assert(Array.from(u.searchParams.keys()).length === 11, 'keys ' + u.search);
          assert(bboxZoom(u) === 13, 'zoom ' + bboxZoom(u));
          for (const [k, v] of [['service', 'WMS'], ['request', 'GetMap'], ['version', '1.3.0'], ['format', 'image/png'], ['transparent', 'true'], ['width', '256'], ['height', '256'], ['crs', 'EPSG:3857']]) {
            assert(u.searchParams.get(k) === v, `${k}=${u.searchParams.get(k)}`);
          }
        }
        const s = await page.evaluate(() => {
          const pane = document.querySelector('.leaflet-pane.mc-elevation-pane');
          const credit = document.querySelector('.leaflet-control-attribution');
          return { imgs: pane.querySelectorAll('img.leaflet-tile').length, canvases: pane.querySelectorAll('canvas.leaflet-tile').length,
            opacity: getComputedStyle(pane.querySelector('.leaflet-layer')).opacity, credit: credit ? credit.textContent : '',
            legend: !!document.querySelector('.mc-elev-legend:not([hidden])') };
        });
        assert(s.imgs === 0 && s.canvases >= 40, JSON.stringify(s));
        assert(s.opacity === '0.6', 'opacity ' + s.opacity);
        assert(/data bearbejdet/.test(s.credit), 'credit');
      });

      await step('pixel parity in Chromium: every painted tile is the server-coloured tile', async () => {
        const r = await page.evaluate(async (b64) => {
          const bytes = Uint8Array.from(atob(b64), c => c.charCodeAt(0));
          const bmp = await createImageBitmap(new Blob([bytes], { type: 'image/png' }), { premultiplyAlpha: 'none', colorSpaceConversion: 'none' });
          const c = document.createElement('canvas'); c.width = c.height = 256;
          const cx = c.getContext('2d'); cx.drawImage(bmp, 0, 0);
          const ref = cx.getImageData(0, 0, 256, 256).data;
          const tiles = Array.from(document.querySelectorAll('.leaflet-pane.mc-elevation-pane canvas.leaflet-tile'));
          let compared = 0, bad = null;
          for (const t of tiles) {
            const px = t.getContext('2d').getImageData(0, 0, 256, 256).data;
            for (let i = 0; i < 65536 && !bad; i++) {
              const a = ref[4 * i + 3];
              if (a === 0 ? px[4 * i + 3] !== 0
                : px[4 * i] !== ref[4 * i] || px[4 * i + 1] !== ref[4 * i + 1] || px[4 * i + 2] !== ref[4 * i + 2] || px[4 * i + 3] !== a) {
                bad = { i, got: Array.from(px.slice(4 * i, 4 * i + 4)), want: Array.from(ref.slice(4 * i, 4 * i + 4)) };
              }
            }
            if (bad) break;
            compared++;
          }
          return { compared, bad, tiles: tiles.length };
        }, RAMP_TILE.toString('base64'));
        assert(!r.bad, 'pixel differs: ' + JSON.stringify(r.bad));
        assert(r.compared === r.tiles && r.compared >= 40, JSON.stringify(r));
      });

      await step(`perf at 4x CPU: recolour of the 1920x1080 view <= ${RECOLOUR_MEDIAN_MS} ms median, <= ${RECOLOUR_MAX_MS} ms worst (runner time), no request`, async () => {
        const cdp = await ctx.newCDPSession(page);
        await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });
        const before = rec.tiles.length;
        const r = await page.evaluate(() => {
          const l = window.__mc_map._mcElevationLayer, R = window.ElevationRaw;
          // The calibration: the host's speed at this throttling, on a loop
          // of the recolour's size and shape (a typed-array pass per pixel)
          // that is none of the code under test.
          const N = Object.keys(l._tiles).length * 65536;
          const src = new Int16Array(N), dst = new Uint32Array(N);
          for (let i = 0; i < N; i++) src[i] = (i * 7919) & 0x7fff;
          const calib = () => {
            const t0 = performance.now();
            for (let i = 0; i < N; i++) dst[i] = (src[i] * 2654435761) >>> 0;
            return performance.now() - t0;
          };
          const times = [], calibs = [];
          let n = 0;
          for (let k = 0; k < 7; k++) {
            calibs.push(calib());
            const t0 = performance.now();
            n = l.recolour();
            times.push(performance.now() - t0);
          }
          // One tile's decode and colour, for the log.
          const rgba = new Uint8ClampedArray(65536 * 4).fill(255);
          const h = new Int16Array(65536), out = new Uint32Array(65536), lut = l._mcLut;
          let t0 = performance.now();
          for (let k = 0; k < 10; k++) R.decode(rgba, h);
          const decode = (performance.now() - t0) / 10;
          t0 = performance.now();
          for (let k = 0; k < 10; k++) R.colour(h, lut, out);
          const colour = (performance.now() - t0) / 10;
          return { n, times, calibs, decode, colour, cached: l.cachedTiles(), dst0: dst[N - 1] };
        });
        await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
        const med = a => a.slice().sort((x, y) => x - y)[3];
        const median = med(r.times), max = Math.max(...r.times), calib = med(r.calibs);
        const scale = Math.max(1, calib / CALIB_ON_RUNNER_MS);
        const medianLimit = RECOLOUR_MEDIAN_MS * scale, maxLimit = RECOLOUR_MAX_MS * scale;
        console.log(`    recolour of ${r.n} tiles (${(r.n * 65536 / 1e6).toFixed(1)} Mpx), 4x CPU: median ${median.toFixed(1)} ms, worst ${max.toFixed(1)} ms ` +
          `[${r.times.map(t => t.toFixed(1)).join(', ')}]; calibration median ${calib.toFixed(1)} ms (runner ${CALIB_ON_RUNNER_MS} ms, scale ${scale.toFixed(2)}): ` +
          `limits ${medianLimit.toFixed(0)}/${maxLimit.toFixed(0)} ms; one tile: decode ${r.decode.toFixed(2)} ms, colour ${r.colour.toFixed(2)} ms; ${r.cached} arrays cached`);
        assert(r.n >= 40, r.n + ' tiles recoloured');
        assert(r.cached >= r.n && r.cached <= 128, 'cache ' + r.cached);
        assert(rec.tiles.length === before, (rec.tiles.length - before) + ' requests during recolour');
        assert(median <= medianLimit, `median ${median.toFixed(1)} ms, limit ${medianLimit.toFixed(1)} ms`);
        assert(max <= maxLimit, `worst ${max.toFixed(1)} ms, limit ${maxLimit.toFixed(1)} ms`);
      });

      await step('zoom: z14 asks for nothing above z13 and keeps the painted tiles on screen', async () => {
        const from = rec.tiles.length;
        await page.evaluate(() => window.__mc_map.setZoom(14, { animate: false }));
        await page.waitForTimeout(1200);
        const above = rec.tiles.slice(from).filter(u => u.searchParams.get('layers') === 'elevation-raw' && bboxZoom(u) > 13);
        assert(above.length === 0, above.length + ' tiles above z13');
        const shown = await page.evaluate(() => Array.from(document.querySelectorAll('.leaflet-pane.mc-elevation-pane canvas.leaflet-tile'))
          .filter(c => { const r = c.getBoundingClientRect(); return r.right > 0 && r.bottom > 0 && r.left < innerWidth && r.top < innerHeight && r.width > 300; }).length);
        assert(shown > 0, 'no upscaled tile on screen');
        await page.evaluate(() => window.__mc_map.setZoom(13, { animate: false }));
        await settled(page, 'canvas.leaflet-tile');
        const painted = await page.evaluate(() => Array.from(document.querySelectorAll('.leaflet-pane.mc-elevation-pane canvas.leaflet-tile'))
          .filter(c => c.getContext('2d').getImageData(128, 128, 1, 1).data[3] === 255).length);
        assert(painted >= 40, painted + ' painted tiles back at z13');
      });

      // ── 5. The memory bound ────────────────────────────────────────────
      // The layer's live tiles and cached arrays, by key.
      const liveAndCached = () => page.evaluate(() => {
        const l = window.__mc_map._mcElevationLayer;
        return { live: Object.keys(l._tiles).sort(), cached: Array.from(l._mcCache.map.keys()).sort(), errors: l.__errs || 0 };
      });
      const sameKeys = (s) => s.live.length === s.cached.length && s.live.every((k, i) => k === s.cached[i]);

      await step('memory: after a pan the cached arrays are exactly the live tiles (pruned tiles drop theirs)', async () => {
        await page.evaluate(() => {
          const l = window.__mc_map._mcElevationLayer;
          l.__errs = 0;
          l.on('tileerror', () => { l.__errs++; });
          window.__mc_map.panBy([2400, 0], { animate: false });
        });
        await settled(page, 'canvas.leaflet-tile');
        await page.waitForTimeout(500);
        const s = await liveAndCached();
        assert(s.live.length >= 40, s.live.length + ' live tiles');
        assert(sameKeys(s), `${s.cached.length} cached for ${s.live.length} live tiles`);
      });

      // An animated zoom, as a pinch or the +/- buttons make. (Without
      // animation Leaflet fires viewprereset and unloads every tile.)
      const zoomTo = (z) => page.evaluate((z) => new Promise((res, rej) => {
        const m = window.__mc_map;
        if (m.getZoom() === z) { res(); return; }
        const t = setTimeout(() => rej(new Error('no zoomend for z' + z)), 5000);
        m.once('zoomend', () => { clearTimeout(t); res(); });
        m.setZoom(z, { animate: true });
      }), z);
      // Zooms to 12 while z12 is loading (heldCount(): how many z12 loads
      // the test holds), then back to 13: TileLayer._abortLoading drops the
      // z12 tiles with tileabort (not tileunload) while they load.
      async function zoomAwayWhileLoading(heldCount) {
        await zoomTo(12);
        let s = null;
        for (let i = 0; i < 100; i++) {
          s = await page.evaluate(() => {
            const l = window.__mc_map._mcElevationLayer, z12 = [], z13 = [];
            for (const k in l._tiles) (l._tiles[k].coords.z === 12 ? z12 : z13).push(l._tiles[k].el);
            window.__mcZ12 = z12;
            return { z12: z12.length, z13: z13.length };
          });
          if (s.z12 > 0 && await heldCount() >= s.z12) break;
          await page.waitForTimeout(100);
        }
        const held = await heldCount();
        assert(s.z12 >= 15 && held >= s.z12, `${s.z12} z12 tiles, ${held} held`);
        // Painted tiles are `complete`: a tile-zoom change keeps them.
        assert(s.z13 >= 40, s.z13 + ' painted z13 tiles kept while z12 loads');
        await zoomTo(13);
        return s.z12;
      }

      await step('memory: a zoom drops tiles whose fetch is in flight: fetch aborted, no array kept, no tileerror', async () => {
        rec.hold = (u) => bboxZoom(u) === 12;
        try {
          const n = await zoomAwayWhileLoading(async () => rec.held.length);
          const a = await page.evaluate(() => {
            const urls = new Set(window.__mcZ12.map(t => t._mcUrl));
            const fetches = window.__mcRawFetches.filter(f => urls.has(f.url));
            return { gone: window.__mcZ12.filter(t => t._mcGone).length, fetches: fetches.length,
              aborted: fetches.filter(f => f.signal && f.signal.aborted).length };
          });
          assert(a.gone === n, `${a.gone}/${n} aborted tiles marked gone`);
          assert(a.fetches >= n && a.aborted === a.fetches, `${a.aborted}/${a.fetches} fetches aborted`);
        } finally { rec.hold = null; rec.release(); }
        await page.waitForTimeout(1500);
        const s = await liveAndCached();
        assert(!s.cached.some(k => k.endsWith(':12')), 'a z12 array was kept: ' + s.cached.filter(k => k.endsWith(':12')).length);
        assert(sameKeys(s), `${s.cached.length} cached for ${s.live.length} live tiles`);
        assert(s.errors === 0, s.errors + ' tileerror for aborted tiles');
      });

      await step('memory: a zoom drops tiles whose decode is in flight: no array kept, no tileerror', async () => {
        await page.evaluate(() => {
          const l = window.__mc_map._mcElevationLayer, decode = l._mcDecode;
          window.__mcDecodes = [];
          l._mcDecode = function (blob) {
            const self = this;
            return new Promise(res => window.__mcDecodes.push(() => res(decode.call(self, blob))));
          };
        });
        await zoomAwayWhileLoading(() => page.evaluate(() => window.__mcDecodes.length));
        await page.evaluate(() => {
          window.__mcDecodes.splice(0).forEach(r => r());
          delete window.__mc_map._mcElevationLayer._mcDecode;
        });
        await page.waitForTimeout(1500);
        const s = await liveAndCached();
        assert(!s.cached.some(k => k.endsWith(':12')), 'a z12 array was kept: ' + s.cached.filter(k => k.endsWith(':12')).length);
        assert(sameKeys(s), `${s.cached.length} cached for ${s.live.length} live tiles`);
        assert(s.errors === 0, s.errors + ' tileerror for aborted tiles');
      });

      await step('memory: removing the layer leaves no cached array', async () => {
        const n = await page.evaluate(() => {
          const l = window.__mc_map._mcElevationLayer;
          window.__mc_map.removeLayer(l);
          return l.cachedTiles();
        });
        assert(n === 0, n + ' arrays cached after removal');
      });
    } finally { await ctx.close(); }
  }

  // ── 6. A placeholder is retried once, by the shared retry ─────────────
  {
    const { ctx, page, rec } = await newCtx({ flag: true });
    rec.placeholderFirst = true;
    try {
      await step('placeholder: a 1x1 tile is retried once (shared #728 N3 retry), then painted', async () => {
        await openMap(page, 13, '&elevation=1');
        await settled(page, 'canvas.leaflet-tile');
        const ok = await page.waitForFunction(() => {
          const l = window.__mc_map._mcElevationLayer, els = Object.values(l._tiles).map(t => t.el);
          return els.length >= 40 && els.every(c => c.getContext('2d').getImageData(128, 128, 1, 1).data[3] === 255);
        }, null, { timeout: 15000 }).then(() => true, () => false);
        const s = await page.evaluate(() => {
          const l = window.__mc_map._mcElevationLayer, els = Object.values(l._tiles).map(t => t.el);
          return { live: els.length, painted: els.filter(c => c.getContext('2d').getImageData(128, 128, 1, 1).data[3] === 255).length,
            urls: els.map(c => new URL(c._mcUrl, location.href).href), cached: l.cachedTiles() };
        });
        assert(ok, `${s.painted}/${s.live} tiles painted after the retry`);
        const counts = s.urls.map(u => rec.seen.get(u) || 0);
        assert(counts.every(n => n === 2), 'requests per tile: ' + JSON.stringify(counts));
        assert(s.cached === s.live, `${s.cached} cached for ${s.live} live tiles`);
      });
    } finally { await ctx.close(); }
  }

  // ── 7. Phone, flag on, cold start, a real tap ───────────────────────────
  {
    const vp = { width: 375, height: 560 };
    const { ctx, page, rec } = await newCtx({ phone: true, viewport: vp, flag: true });
    try {
      await step('375x560 touch, flag on: one tap on the toggle draws canvas tiles', async () => {
        await openMap(page, 12);
        for (let i = 0; i < 4; i++) {
          const b = await page.waitForSelector('.gesture-hint-dismiss', { state: 'visible', timeout: 2500 }).catch(() => null);
          if (!b) break;
          await b.tap(); await page.waitForTimeout(300);
        }
        const t = await page.$('.leaflet-control-layers-toggle');
        if (t && await t.isVisible()) { await t.tap(); await page.waitForTimeout(600); }
        const SEL = '.leaflet-control-layers-overlays label[data-overlay-id="dhm-elevation"]';
        await page.locator(SEL).scrollIntoViewIfNeeded();
        const hit = await page.evaluate((SEL) => {
          const l = document.querySelector(SEL), r = l.getBoundingClientRect();
          const x = r.x + Math.min(r.width / 2, 60), y = r.y + r.height / 2, h = document.elementFromPoint(x, y);
          return { ok: !!h && l.contains(h), x, y };
        }, SEL);
        assert(hit.ok, 'the toggle is covered');
        assert(byLayer(rec, 'elevation-raw').length === 0, 'asked before the tap');
        await page.touchscreen.tap(hit.x, hit.y);
        await settled(page, 'canvas.leaflet-tile');
        assert(byLayer(rec, 'elevation-raw').length > 0 && byLayer(rec, 'elevation').length === 0, 'requests');
        const sideways = await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1);
        assert(!sideways, 'horizontal scroll');
      });
    } finally { await ctx.close(); }
  }

  await step('no console errors', async () => {
    const real = consoleErrors.filter(e => !/favicon|ERR_FAILED|net::/.test(e));
    assert(real.length === 0, real.join(' | '));
  });

  await browser.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
