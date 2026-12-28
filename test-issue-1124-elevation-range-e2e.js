/**
 * E2E (#1124 M3): the elevation colours' range and steps, chosen in the
 * elevation legend (public/elevation-range.js), for the canvas layer drawn
 * from raw heights (public/elevation-raw-layer.js), behind the
 * localStorage flag mc-elevation-raw.
 *
 * Nothing leaves the machine: /api/config/client is intercepted and given
 * the dhm block with the elevation and elevation-raw entries; every
 * layers=elevation-raw tile is made here from a synthetic terrain at the
 * tile's own bbox (west of 10.8° E hills with a slope, so a pan changes
 * the heights on screen; east of it flat land between -3 and 9 m),
 * encoded as the server does (dm16-v1: int16 decimetres in R/G, alpha
 * 255); third-party base tiles are stubs.
 *
 * Asserts, at 1280x800:
 *   1. no flag: the legend is M2's (no controls), elev= in the link is
 *      left alone, no raw tile is asked for;
 *   2. flag, default: the controls show Fixed and no steps, the tiles are
 *      the fixed ramp (every painted pixel), no elev= is written;
 *   3. Auto (a real click): the view recolours with no request; the range
 *      is p2..p98 of the heights on screen (checked here at full
 *      resolution, within one 2.5 m quantum), snapped to 2.5 m; elev=auto
 *      in the link and kept in the browser;
 *   4. 2.5 m steps: every painted pixel of one band (floor(dm / 25)) has
 *      one colour and neighbouring bands differ: the band edges fall on
 *      the 2.5 m contour lines; 5 m likewise on whole 5 m;
 *   5. the handles: a mouse drag of the high handle sets a manual range and
 *      recolours with no request; arrow keys move half a metre and the
 *      handle says its value in metres (aria-valuetext);
 *   6. no flicker: with auto on, a drag pan of 640 px recolours nothing
 *      while the map moves and exactly once when it stops (the range moved
 *      noticeably); a 20 px pan recolours nothing; zoom 11 is the fixed
 *      ramp, zoom 12 the range again;
 *   7. perf at 4x CPU throttling: a range change (colour table and
 *      recolour of the whole view) and the auto range's sampling, timed
 *      and held to the #1124 budgets (100 ms median, 250 ms worst, in
 *      GitHub-runner time by a calibration loop, as the M2 suite does);
 *   8. deep link: #/map?…&elev=12.5_48_s5 restores Manual, 5 m, both
 *      handles in metres and the colours; a later visit without elev=
 *      restores the kept choice;
 * and at 375x560 (touch, cold start, real taps):
 *   9. the elevation toggle, Auto and Fixed are reached with taps; both
 *      handles are 44 px hit areas; a finger drag on a handle moves it and neither
 *      drags the map nor scrolls the list; the open list covers none of
 *      the map's own buttons; no sideways scroll;
 *  10. no console errors.
 *
 * Usage:
 *   BASE_URL=http://localhost:13900 node test-issue-1124-elevation-range-e2e.js
 */
'use strict';
const zlib = require('zlib');
const { chromium } = require('playwright');
const { tapWhenSettled } = require('./tests/e2e-tap');

const BASE = process.env.BASE_URL || 'http://localhost:13900';
const DHM_PATH = '/api/map/dhm/wms';
const ATTRIBUTION = 'Indeholder data fra Klimadatastyrelsen, Danmarks Højdemodel, CC BY 4.0';
const ENTRY = { minZoom: 9, maxZoom: 13, datasetName: 'Danmarks Højdemodel', datasetUrl: 'https://datafordeler.dk/dataoversigt/danmarks-hoejdemodel-dhm/dhm-wcs/', attribution: ATTRIBUTION + ' — data bearbejdet' };
const DHM_BLOCK = {
  enabled: true, url: DHM_PATH, layer: 'dhm_terraen_skyggekort',
  minZoom: 7, maxZoom: 19, bounds: [[54.4265, 7.99125], [57.778, 15.5995]], attribution: ATTRIBUTION,
  datasetName: 'Danmarks Højdemodel', datasetUrl: 'https://datafordeler.dk/dataoversigt/danmarks-hoejdemodel-dhm/',
  licenseName: 'CC BY 4.0', licenseUrl: 'https://creativecommons.org/licenses/by/4.0/', attributionDerived: ATTRIBUTION + ' — data bearbejdet',
  overlays: [
    { id: 'terrain', minZoom: 7, maxZoom: 19, datasetName: 'Danmarks Højdemodel', datasetUrl: 'https://datafordeler.dk/dataoversigt/danmarks-hoejdemodel-dhm/dhm-wms/' },
    { id: 'contours', minZoom: 14, maxZoom: 19, datasetName: 'Danmarks Højdemodel', datasetUrl: 'https://datafordeler.dk/dataoversigt/danmarks-hoejdemodel-dhm/dhm-wms/' },
    Object.assign({ id: 'elevation', legendM: [0, 2, 5, 10, 15, 20, 25, 30, 40, 50, 65, 80, 100, 130, 175], style: 'ramp-471e5e7c' }, ENTRY),
    Object.assign({ id: 'elevation-raw', style: 'dm16-v1' }, ENTRY),
  ],
};
const HILLS = { lat: 56.0, lon: 9.8 };
const FLAT = { lat: 55.676, lon: 12.568 };
// The terrain in metres at web-mercator x, y: hills rising 1 m per 500 m
// eastwards west of x = 1.2e6 (10.8° E), flat land east of it.
const X0 = 1.09e6;
function terrain(x, y) {
  if (x < 1.2e6) return 60 + (x - X0) / 500 + 8 * Math.sin(x / 700) * Math.cos(y / 900);
  return 3 + 4 * Math.sin(x / 900) * Math.cos(y / 700) + 2 * Math.sin((x + y) / 300);
}
// Budgets as the M2 suite's (test-issue-1124-elevation-raw-e2e.js, #1141
// F1/N2): GitHub-runner time by a calibration loop timed in the same page.
const BUDGET_MEDIAN_MS = 100;
const BUDGET_MAX_MS = 250;
const CALIB_ON_RUNNER_MS = 12;
const MAX_SCALE = 30;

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
function png(W, H, px) {
  const raw = Buffer.alloc((W * 4 + 1) * H);
  for (let y = 0; y < H; y++) px.copy(raw, y * (W * 4 + 1) + 1, y * W * 4, (y + 1) * W * 4);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(W, 0); ihdr.writeUInt32BE(H, 4); ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([Buffer.from('\x89PNG\r\n\x1a\n', 'binary'), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
const RAW_CACHE = new Map();
function rawTile(u) {
  const bbox = u.searchParams.get('bbox');
  if (RAW_CACHE.has(bbox)) return RAW_CACHE.get(bbox);
  const b = bbox.split(',').map(Number);
  const px = Buffer.alloc(256 * 256 * 4);
  for (let j = 0; j < 256; j++) {
    for (let i = 0; i < 256; i++) {
      const x = b[0] + (i + 0.5) / 256 * (b[2] - b[0]), y = b[3] - (j + 0.5) / 256 * (b[3] - b[1]);
      const dm = Math.round(terrain(x, y) * 10) & 0xffff, p = 4 * (j * 256 + i);
      px[p] = dm >> 8; px[p + 1] = dm & 255; px[p + 2] = 0; px[p + 3] = 255;
    }
  }
  const out = png(256, 256, px);
  RAW_CACHE.set(bbox, out);
  return out;
}
const BASE_TILE = png(1, 1, Buffer.from([242, 239, 233, 255]));
const OTHER_DHM = png(1, 1, Buffer.from([0, 0, 0, 0]));

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.message)); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }

(async () => {
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
  console.log(`\n=== #1124 M3 elevation range and steps against ${BASE} ===\n`);
  const consoleErrors = [];

  async function newCtx({ phone = false, viewport = { width: 1280, height: 800 }, flag = false, init = null } = {}) {
    const ctx = await browser.newContext(phone ? { viewport, isMobile: true, hasTouch: true, deviceScaleFactor: 2 } : { viewport });
    const rec = { tiles: [] };
    await ctx.route(BASE + '/api/config/client', async (route) => {
      const response = await route.fetch();
      const config = await response.json();
      config.dhm = DHM_BLOCK;
      await route.fulfill({ response, json: config });
    });
    await ctx.route(url => new URL(url).pathname === DHM_PATH, async (route) => {
      const u = new URL(route.request().url());
      rec.tiles.push(u);
      const body = u.searchParams.get('layers') === 'elevation-raw' ? rawTile(u) : OTHER_DHM;
      await route.fulfill({ status: 200, contentType: 'image/png', body, headers: { 'Cache-Control': 'no-store' } }).catch(() => {});
    });
    await ctx.route(/^https?:\/\/(?!localhost|127\.0\.0\.1)/i, async (route) => {
      if (route.request().resourceType() !== 'image') { await route.continue(); return; }
      await route.fulfill({ status: 200, contentType: 'image/png', body: BASE_TILE });
    });
    if (flag) await ctx.addInitScript(() => { try { localStorage.setItem('mc-elevation-raw', '1'); } catch (_) {} });
    if (init) await ctx.addInitScript(init);
    const page = await ctx.newPage();
    page.on('console', m => { if (m.type() === 'error') consoleErrors.push(m.text()); });
    page.on('pageerror', e => consoleErrors.push(String(e)));
    return { ctx, page, rec };
  }
  const raw = (rec, from) => rec.tiles.slice(from || 0).filter(u => u.searchParams.get('layers') === 'elevation-raw');

  async function openMap(page, at, zoom, extra) {
    await page.goto(`${BASE}/#/map?lat=${at.lat}&lon=${at.lon}&zoom=${zoom}${extra || ''}`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.leaflet-control-layers-overlays label[data-overlay-id="dhm-elevation"]', { state: 'attached', timeout: 20000 });
    await page.waitForFunction(() => window.__mc_map, null, { timeout: 15000 });
  }
  // The elevation layer has painted canvas tiles and loads nothing.
  async function settled(page) {
    await page.waitForFunction(() => {
      const l = window.__mc_map && window.__mc_map._mcElevationLayer;
      return l && l._map && !l.isLoading() && document.querySelectorAll('.mc-elevation-pane canvas.leaflet-tile').length > 0;
    }, null, { timeout: 20000 });
    await frames(page);
  }
  const frames = (page) => page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => r()))));
  // Every painted pixel of every live tile is the layer's colour table at
  // that pixel's cached height.
  const paintedMatchesLut = (page) => page.evaluate(() => {
    const l = window.__mc_map._mcElevationLayer, lut = l._mcLut;
    let tiles = 0, bad = 0;
    for (const key in l._tiles) {
      const t = l._tiles[key], h = l.heights(key);
      if (!h || !t.el || !t.current) continue;
      const px = new Uint32Array(t.el.getContext('2d').getImageData(0, 0, 256, 256).data.buffer);
      for (let i = 0; i < 65536; i++) if (px[i] !== lut[h[i] + 32768]) bad++;
      tiles++;
    }
    return { tiles, bad };
  });
  const state = (page) => page.evaluate(() => {
    const c = window.__mc_map._mcElevationLayer._mcRange;
    return { state: JSON.parse(JSON.stringify(c.state)), auto: c.auto, fixed: window.__mc_map._mcElevationLayer._mcLut === c.fixedLut, kind: c.effective().kind,
      hash: location.hash, stored: localStorage.getItem('mc-elevation-range') };
  });
  // Opens the layer control on a desktop (hover) and the elevation legend.
  async function openLegend(page) {
    await page.hover('.leaflet-control-layers-toggle', { force: true });
    await page.waitForSelector('.mc-elev-legend:not([hidden])', { state: 'visible', timeout: 5000 });
  }
  async function pick(page, group, value) {
    await page.click(`.mc-elev-range-choice input[name^="mc-elev-${group}-"][value="${value}"]`);
    await frames(page);
  }

  // ── 1. No flag: nothing changes ──────────────────────────────────────────
  {
    const { ctx, page, rec } = await newCtx();
    try {
      await step('no flag: M2\'s legend without controls, elev= left alone, no raw tile', async () => {
        await openMap(page, HILLS, 13, '&elevation=1&elev=auto');
        await page.waitForSelector('.mc-elevation-pane img.leaflet-tile', { state: 'attached', timeout: 20000 });
        const s = await page.evaluate(() => {
          const lg = document.querySelector('.mc-elev-legend');
          return { controls: document.querySelectorAll('.mc-elev-range, .mc-elev-range-slider, .leaflet-control-layers input[type=range], .leaflet-control-layers input[type=radio][name^="mc-elev"]').length,
            role: lg && lg.getAttribute('role'), cls: lg && lg.className, hash: location.hash,
            stored: localStorage.getItem('mc-elevation-range'), ctrl: !!window.__mc_map._mcElevationLayer._mcRange };
        });
        assert(s.controls === 0 && !s.ctrl, JSON.stringify(s));
        assert(s.role === 'img' && s.cls === 'mc-elev-legend', JSON.stringify(s));
        assert(/elev=auto/.test(s.hash) && s.stored === null, JSON.stringify(s));
        assert(raw(rec).length === 0, 'asked for elevation-raw without the flag');
      });
    } finally { await ctx.close(); }
  }

  // ── 2-7. Flag on, 1280x800 ───────────────────────────────────────────────
  {
    const { ctx, page, rec } = await newCtx({ flag: true });
    try {
      await step('flag, default: Fixed and no steps, the fixed ramp on every painted pixel, no elev= written', async () => {
        await openMap(page, HILLS, 13, '&elevation=1');
        await settled(page);
        await openLegend(page);
        const s = await state(page);
        assert(s.state.mode === 'fixed' && s.state.step === 0 && s.fixed, JSON.stringify(s));
        assert(!/elev=/.test(s.hash) && s.stored === null, JSON.stringify(s));
        const checked = await page.evaluate(() => Array.from(document.querySelectorAll('.mc-elev-range-choice input:checked')).map(i => i.value));
        assert(JSON.stringify(checked) === '["fixed","0"]', JSON.stringify(checked));
        const m = await paintedMatchesLut(page);
        assert(m.tiles >= 20 && m.bad === 0, JSON.stringify(m));
      });

      await step('Auto (a click): recolours with no request; p2..p98 of the heights on screen, snapped to 2.5 m; kept', async () => {
        const before = rec.tiles.length;
        await pick(page, 'mode', 'auto');
        const s = await state(page);
        assert(s.state.mode === 'auto' && s.auto && !s.fixed, JSON.stringify(s));
        assert(/[?&]elev=auto(&|$)/.test(s.hash) && s.stored === 'auto', JSON.stringify(s));
        assert(rec.tiles.length === before, (rec.tiles.length - before) + ' requests on a recolour');
        const m = await paintedMatchesLut(page);
        assert(m.tiles >= 20 && m.bad === 0, JSON.stringify(m));
        // Independently, at full resolution: the heights inside the view.
        const ref = await page.evaluate(() => {
          const map = window.__mc_map, l = map._mcElevationLayer, tz = l._tileZoom;
          const sc = map.getZoomScale(map.getZoom(), tz), pb = map.getPixelBounds();
          const all = [];
          for (const key in l._tiles) {
            const t = l._tiles[key], h = l.heights(key);
            if (!h || !t.current) continue;
            for (let y = 0; y < 256; y++) for (let x = 0; x < 256; x++) {
              const gx = t.coords.x * 256 + x + 0.5, gy = t.coords.y * 256 + y + 0.5;
              if (gx < pb.min.x / sc || gx > pb.max.x / sc || gy < pb.min.y / sc || gy > pb.max.y / sc) continue;
              if (h[y * 256 + x] !== -32768) all.push(h[y * 256 + x]);
            }
          }
          all.sort((a, b) => a - b);
          return { lo: all[Math.floor(0.02 * (all.length - 1))] / 10, hi: all[Math.floor(0.98 * (all.length - 1))] / 10, n: all.length };
        });
        assert(ref.n > 500000, 'view pixels ' + ref.n);
        assert(s.auto.min % 2.5 === 0 && s.auto.max % 2.5 === 0, JSON.stringify(s.auto));
        assert(s.auto.min <= ref.lo + 1e-9 && s.auto.min > ref.lo - 2.5 - 0.2, `min ${s.auto.min} for p2 ${ref.lo}`);
        assert(s.auto.max >= ref.hi - 1e-9 && s.auto.max < ref.hi + 2.5 + 0.2, `max ${s.auto.max} for p98 ${ref.hi}`);
        const label = await page.getAttribute('.mc-elev-legend-key', 'aria-label');
        assert(label === `Elevation colours from ${s.auto.min} to ${s.auto.max} m`, label);
      });

      await step('2.5 m and 5 m steps: one colour per band, neighbouring bands differ: edges on the contour lines', async () => {
        for (const [v, q] of [['2.5', 25], ['5', 50]]) {
          const before = rec.tiles.length;
          await pick(page, 'step', v);
          const r = await page.evaluate((q) => {
            const l = window.__mc_map._mcElevationLayer, band = new Map(), eff = l._mcRange.effective();
            let clash = 0, tiles = 0;
            for (const key in l._tiles) {
              const t = l._tiles[key], h = l.heights(key);
              if (!h || !t.current) continue;
              tiles++;
              const px = new Uint32Array(t.el.getContext('2d').getImageData(0, 0, 256, 256).data.buffer);
              for (let i = 0; i < 65536; i++) {
                const k = Math.floor(h[i] / q);
                const c = band.get(k);
                if (c === undefined) band.set(k, px[i]); else if (c !== px[i]) clash++;
              }
            }
            // Neighbours inside the range differ; outside it the ends repeat.
            const ks = Array.from(band.keys()).filter(k => k * q >= eff.min * 10 && (k + 1) * q <= eff.max * 10).sort((a, b) => a - b);
            let same = 0;
            for (let i = 1; i < ks.length; i++) if (ks[i] === ks[i - 1] + 1 && band.get(ks[i]) === band.get(ks[i - 1])) same++;
            return { tiles, clash, bands: ks.length, same };
          }, q);
          assert(rec.tiles.length === before, 'requests on a step change');
          assert(r.tiles >= 20 && r.clash === 0, `${v} m: ${JSON.stringify(r)}`);
          assert(r.bands >= 4 && r.same === 0, `${v} m: ${JSON.stringify(r)}`);
          const s = await state(page);
          assert(s.stored === 'auto_s' + v && new RegExp('elev=auto_s' + v.replace('.', '\\.')).test(s.hash), JSON.stringify(s));
        }
        await pick(page, 'step', '0');
      });

      await step('the handles: a mouse drag sets a manual range with no request; keys move 0.5 m, values in metres', async () => {
        const before = rec.tiles.length;
        const box = await page.locator('.mc-elev-range-max').boundingBox();
        const v0 = await page.evaluate(() => Number(document.querySelector('.mc-elev-range-max').value));
        const x = box.x + 22 + v0 / 1000 * (box.width - 44), y = box.y + box.height / 2;
        await page.mouse.move(x, y);
        await page.mouse.down();
        for (let i = 1; i <= 5; i++) await page.mouse.move(x - 6 * i, y);
        await page.mouse.up();
        await frames(page);
        const s = await state(page);
        assert(s.state.mode === 'manual' && s.state.max < s.auto.max, JSON.stringify(s));
        assert(/elev=-?[\d.]+_[\d.]+/.test(s.hash), s.hash);
        assert(rec.tiles.length === before, 'requests on a drag');
        const m = await paintedMatchesLut(page);
        assert(m.bad === 0, JSON.stringify(m));
        await page.focus('.mc-elev-range-min');
        const a = (await state(page)).state.min;
        await page.keyboard.press('ArrowRight');
        await frames(page);
        const s2 = await state(page);
        assert(s2.state.min === a + 0.5, `${a} → ${s2.state.min}`);
        const t = await page.evaluate(() => ['min', 'max'].map(k => {
          const i = document.querySelector('.mc-elev-range-' + k);
          return { label: i.getAttribute('aria-label'), text: i.getAttribute('aria-valuetext'), type: i.type, tag: i.tagName };
        }));
        assert(t[0].label === 'Lowest height' && t[1].label === 'Highest height', JSON.stringify(t));
        assert(t[0].text === s2.state.min + ' m' && t[1].text === s2.state.max + ' m', JSON.stringify(t));
        assert(t.every(i => i.tag === 'INPUT' && i.type === 'range'), JSON.stringify(t));
      });

      await step('no flicker: with auto on, a drag pan recolours nothing while moving and once when it stops; a small pan never', async () => {
        await pick(page, 'mode', 'auto');
        await page.mouse.move(640, 700); // off the layer control: it collapses
        await page.waitForTimeout(300);
        await page.evaluate(() => {
          // The order of the map's events and the recolours. The
          // controller's own moveend listener runs before this one, so a
          // recolour at the stop comes before 'moveend' here; one made while
          // the map moves is followed by another 'move'.
          const map = window.__mc_map, l = map._mcElevationLayer, c = l._mcRange;
          window.__mcLog = [];
          const log = (e) => { if (e !== 'move' || window.__mcLog[window.__mcLog.length - 1] !== 'move') window.__mcLog.push(e); };
          map.on('movestart', () => log('movestart'));
          map.on('move', () => log('move'));
          map.on('moveend', () => log('moveend'));
          const orig = l.recolour;
          l.recolour = function (lut) { log('recolour'); return orig.call(this, lut); };
          window.__mcAuto0 = c.auto;
          // A recolour followed by a 'move' before the next 'moveend' was
          // made while the map moved.
          window.__mcWhileMoving = () => {
            const a = window.__mcLog;
            return a.some((e, i) => e === 'recolour' && a.slice(i + 1, (a.indexOf('moveend', i) + 1 || a.length + 1) - 1).includes('move'));
          };
        });
        // 640 px westwards drag: the view moves east, up the slope.
        await page.mouse.move(900, 450);
        await page.mouse.down();
        for (let i = 1; i <= 16; i++) { await page.mouse.move(900 - 40 * i, 450); await page.waitForTimeout(16); }
        await page.mouse.up();
        await page.waitForFunction(() => window.__mcLog.includes('moveend'), null, { timeout: 5000 });
        await settled(page);
        await page.waitForTimeout(300);
        const r = await page.evaluate(() => ({ log: window.__mcLog.slice(), during: window.__mcWhileMoving(), a0: window.__mcAuto0, a1: window.__mc_map._mcElevationLayer._mcRange.auto }));
        assert(!r.during && r.log.indexOf('recolour') > r.log.lastIndexOf('move'), 'recoloured while moving: ' + JSON.stringify(r.log));
        assert(r.log.filter(e => e === 'recolour').length === 1, JSON.stringify(r));
        assert(r.a1.min > r.a0.min && r.a1.max > r.a0.max, JSON.stringify(r));
        const h = await page.evaluate(() => location.hash);
        assert(/[?&]elev=auto(&|$)/.test(h), 'elev= still in the link after the pan: ' + h);
        const m = await paintedMatchesLut(page);
        assert(m.bad === 0, JSON.stringify(m));
        // A 20 px pan: under the threshold.
        await page.evaluate(() => { window.__mcLog = []; });
        await page.mouse.move(700, 450);
        await page.mouse.down();
        for (let i = 1; i <= 4; i++) { await page.mouse.move(700 - 5 * i, 450); await page.waitForTimeout(16); }
        await page.mouse.up();
        await page.waitForFunction(() => window.__mcLog.includes('moveend'), null, { timeout: 5000 });
        await settled(page);
        await page.waitForTimeout(300);
        const small = await page.evaluate(() => window.__mcLog.slice());
        assert(small.includes('moveend') && !small.includes('recolour'), JSON.stringify(small));
      });

      await step('auto below zoom 12 is the fixed ramp; at zoom 12 the range again', async () => {
        await page.evaluate(() => window.__mc_map.setZoom(11, { animate: false }));
        await settled(page);
        await page.waitForTimeout(200);
        let s = await state(page);
        assert(s.kind === 'fixed' && s.fixed && s.state.mode === 'auto', JSON.stringify(s));
        await page.evaluate(() => window.__mc_map.setZoom(12, { animate: false }));
        await settled(page);
        await page.waitForTimeout(200);
        s = await state(page);
        assert(s.kind === 'range' && !s.fixed, JSON.stringify(s));
        const m = await paintedMatchesLut(page);
        assert(m.bad === 0, JSON.stringify(m));
      });

      await step(`perf at 4x CPU: a range change of the 1280x800 view <= ${BUDGET_MEDIAN_MS} ms median, <= ${BUDGET_MAX_MS} ms worst (runner time)`, async () => {
        await page.evaluate(() => window.__mc_map.setZoom(13, { animate: false }));
        await settled(page);
        const cdp = await ctx.newCDPSession(page);
        await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });
        const r = await page.evaluate(() => {
          const l = window.__mc_map._mcElevationLayer, c = l._mcRange;
          const N = Object.keys(l._tiles).length * 65536;
          const src = new Int16Array(N), dst = new Uint32Array(N);
          for (let i = 0; i < N; i++) src[i] = (i * 7919) & 0x7fff;
          const calib = () => { const t0 = performance.now(); for (let i = 0; i < N; i++) dst[i] = (src[i] * 2654435761) >>> 0; return performance.now() - t0; };
          const change = [], auto = [], calibs = [];
          for (let k = 0; k < 7; k++) {
            calibs.push(calib());
            c.state = { mode: 'manual', min: k, max: 40 + k, step: k % 2 ? 2.5 : 0 };
            let t0 = performance.now();
            c.refresh();
            change.push(performance.now() - t0);
            t0 = performance.now();
            c.autoRange();
            auto.push(performance.now() - t0);
          }
          return { change, auto, calibs, tiles: Object.keys(l._tiles).length, dst0: dst[0] };
        });
        await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
        const med = a => a.slice().sort((x, y) => x - y)[3];
        const scale = Math.min(MAX_SCALE, Math.max(1, med(r.calibs) / CALIB_ON_RUNNER_MS));
        console.log(`    range change: median ${med(r.change).toFixed(1)} ms, worst ${Math.max(...r.change).toFixed(1)} ms; ` +
          `auto range: median ${med(r.auto).toFixed(1)} ms, worst ${Math.max(...r.auto).toFixed(1)} ms; ` +
          `${r.tiles} tiles; calibration median ${med(r.calibs).toFixed(1)} ms (host x${scale.toFixed(2)})`);
        for (const [name, a] of [['range change', r.change], ['auto range', r.auto]]) {
          assert(med(a) <= BUDGET_MEDIAN_MS * scale, `${name} median ${med(a).toFixed(1)} ms > ${(BUDGET_MEDIAN_MS * scale).toFixed(0)}`);
          assert(Math.max(...a) <= BUDGET_MAX_MS * scale, `${name} worst ${Math.max(...a).toFixed(1)} ms > ${(BUDGET_MAX_MS * scale).toFixed(0)}`);
        }
      });
    } finally { await ctx.close(); }
  }

  // ── 8. Deep link and the kept choice ─────────────────────────────────────
  {
    const { ctx, page } = await newCtx({ flag: true });
    try {
      await step('deep link elev=12.5_48_s5 restores Manual, 5 m, the handles in metres and the colours; a later visit the kept choice', async () => {
        await openMap(page, HILLS, 13, '&elevation=1&elev=12.5_48_s5');
        await settled(page);
        const s = await state(page);
        assert(JSON.stringify(s.state) === '{"mode":"manual","min":12.5,"max":48,"step":5}', JSON.stringify(s));
        const ui = await page.evaluate(() => ({
          checked: Array.from(document.querySelectorAll('.mc-elev-range-choice input:checked')).map(i => i.value),
          lo: document.querySelector('.mc-elev-range-min').getAttribute('aria-valuetext'),
          hi: document.querySelector('.mc-elev-range-max').getAttribute('aria-valuetext'),
          same: (() => { const l = window.__mc_map._mcElevationLayer, E = window.ElevationRange, t = E.rangeTable(l._mcRange.stops, 12.5, 48, 5);
            for (let i = 0; i < 65536; i++) if (t[i] !== l._mcLut[i]) return false; return true; })(),
        }));
        assert(JSON.stringify(ui.checked) === '["manual","5"]' && ui.lo === '12.5 m' && ui.hi === '48 m' && ui.same, JSON.stringify(ui));
        const m = await paintedMatchesLut(page);
        assert(m.tiles >= 20 && m.bad === 0, JSON.stringify(m));
        // The same browser, a link without elev=: the kept choice.
        await page.goto(`${BASE}/#/map?lat=${FLAT.lat}&lon=${FLAT.lon}&zoom=13&elevation=1`, { waitUntil: 'domcontentloaded' });
        await page.reload({ waitUntil: 'domcontentloaded' });
        await page.waitForFunction(() => window.__mc_map && window.__mc_map._mcElevationLayer && window.__mc_map._mcElevationLayer._mcRange, null, { timeout: 20000 });
        await settled(page);
        const k = await state(page);
        assert(JSON.stringify(k.state) === '{"mode":"manual","min":12.5,"max":48,"step":5}', JSON.stringify(k));
      });
    } finally { await ctx.close(); }
  }

  // ── 9. Phone, touch, cold start ──────────────────────────────────────────
  {
    const vp = { width: 375, height: 560 };
    const { ctx, page } = await newCtx({ phone: true, viewport: vp, flag: true });
    try {
      await step('375x560 touch, cold start: taps reach the toggle and Auto; 44 px handles; a handle drag moves neither map nor list; no button covered', async () => {
        await openMap(page, HILLS, 13);
        for (let i = 0; i < 4; i++) {
          const b = await page.waitForSelector('.gesture-hint-dismiss', { state: 'visible', timeout: 2500 }).catch(() => null);
          if (!b) break;
          await b.tap(); await page.waitForTimeout(300);
        }
        await tapWhenSettled(page, '.leaflet-control-layers-toggle', { minHeight: 40 });
        await page.waitForSelector('.leaflet-control-layers-expanded', { timeout: 5000 });
        const dk = await page.$('.mc-layers-dk-toggle[aria-expanded="false"]');
        if (dk) await tapWhenSettled(page, '.mc-layers-dk-toggle', { minHeight: 32 });
        await tapWhenSettled(page, '.leaflet-control-layers-overlays label[data-overlay-id="dhm-elevation"]', { minHeight: 32 });
        await settled(page);
        await page.waitForSelector('.mc-elev-range', { state: 'visible', timeout: 5000 });
        await tapWhenSettled(page, '.mc-elev-range-choice label:has(input[value="auto"])', { minHeight: 32 });
        await frames(page);
        let s = await state(page);
        assert(s.state.mode === 'auto' && !s.fixed && /elev=auto/.test(s.hash), JSON.stringify(s));

        // Fixed (a tap) puts the handles far apart (0 and 175 m), so each
        // one's whole hit area is its own; then the high one is dragged.
        await tapWhenSettled(page, '.mc-elev-range-choice label:has(input[value="fixed"])', { minHeight: 32 });
        await frames(page);
        s = await state(page);
        assert(s.state.mode === 'fixed' && s.fixed && !/elev=/.test(s.hash), JSON.stringify(s));
        await page.locator('.mc-elev-range-slider').scrollIntoViewIfNeeded();
        await page.waitForTimeout(300);
        const g = await page.evaluate(() => {
          const probe = (k) => {
            const i = document.querySelector('.mc-elev-range-' + k), r = i.getBoundingClientRect();
            const cx = r.left + 22 + Number(i.value) / 1000 * (r.width - 44), cy = r.top + r.height / 2;
            return { cx, cy, h: r.height, hits: [[0, 0], [-21, 0], [21, 0], [0, -21], [0, 21]].map(([dx, dy]) => document.elementFromPoint(cx + dx, cy + dy) === i) };
          };
          const list = document.querySelector('.leaflet-control-layers-list');
          return { lo: probe('min'), hi: probe('max'), scrollTop: list.scrollTop, centre: window.__mc_map.getCenter(), max: parseFloat(document.querySelector('.mc-elev-range-max').getAttribute('aria-valuetext')) };
        });
        assert(g.hi.h >= 44, 'slider row ' + g.hi.h + ' px');
        assert(g.lo.hits.every(Boolean) && g.hi.hits.every(Boolean), 'a handle is not a 44 px hit area: ' + JSON.stringify([g.lo.hits, g.hi.hits]));
        g.cx = g.hi.cx; g.cy = g.hi.cy;
        const max0 = g.max;
        assert(max0 === 175, 'Fixed shows 0..175 m: ' + max0);
        const cdp = await ctx.newCDPSession(page);
        const touch = (type, x, y) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x, y, id: 1 }] });
        await touch('touchStart', g.cx, g.cy);
        for (let i = 1; i <= 8; i++) { await touch('touchMove', g.cx - 6 * i, g.cy + (i % 2)); await page.waitForTimeout(16); }
        await touch('touchEnd');
        await frames(page);
        await page.waitForTimeout(300);
        const after = await page.evaluate(() => ({
          scrollTop: document.querySelector('.leaflet-control-layers-list').scrollTop, centre: window.__mc_map.getCenter(),
          state: JSON.parse(JSON.stringify(window.__mc_map._mcElevationLayer._mcRange.state)), hash: location.hash,
        }));
        assert(after.state.mode === 'manual' && after.state.max < max0, JSON.stringify({ g, after }));
        assert(Math.abs(after.centre.lat - g.centre.lat) < 1e-9 && Math.abs(after.centre.lng - g.centre.lng) < 1e-9, 'the map moved: ' + JSON.stringify([g.centre, after.centre]));
        assert(Math.abs(after.scrollTop - g.scrollTop) <= 1, `the list scrolled ${g.scrollTop} → ${after.scrollTop}`);
        assert(/elev=/.test(after.hash), after.hash);
        // The control: the same finger drag on the bare map does pan it.
        await touch('touchStart', 330, 300);
        for (let i = 1; i <= 8; i++) { await touch('touchMove', 330 - 6 * i, 300 + (i % 2)); await page.waitForTimeout(16); }
        await touch('touchEnd');
        await page.waitForTimeout(600);
        const panned = await page.evaluate(() => window.__mc_map.getCenter());
        assert(Math.abs(panned.lng - after.centre.lng) > 1e-6, 'the same drag on the map did not pan it, so the check above proves nothing');

        // The open list covers none of the map's own buttons.
        const cover = await page.evaluate(() => {
          const lc = document.querySelector('.leaflet-control-layers').getBoundingClientRect();
          const els = Array.from(document.querySelectorAll('.leaflet-control-container .leaflet-control a, .leaflet-control-container .leaflet-control button, #mapControlsToggle'))
            .filter(e => !e.closest('.leaflet-control-layers') && !e.closest('.leaflet-control-attribution'));
          const out = [];
          for (const e of els) {
            const r = e.getBoundingClientRect();
            if (!r.width || !r.height) continue;
            const overlap = r.left < lc.right && lc.left < r.right && r.top < lc.bottom && lc.top < r.bottom;
            const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
            out.push({ el: (e.className || e.id || e.tagName).toString().slice(0, 40), overlap, onTop: !!hit && (hit === e || e.contains(hit)) });
          }
          return out;
        });
        assert(cover.length >= 3, 'map buttons found: ' + JSON.stringify(cover));
        assert(cover.every(c => !c.overlap && c.onTop), JSON.stringify(cover));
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
