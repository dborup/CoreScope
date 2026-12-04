/**
 * E2E #1123 M2: the browser requests no sea-masked hillshade or ortho tile.
 *
 * Starts its own Go server on a copy of the CI fixture DB with map.dhm and
 * map.dhm.ortho on and a dummy map.datafordeler.apiKey, so
 * /api/config/client carries the real dhm block: the real sea mask
 * (dhm.SeaTileMask over the embedded DAGI land), skipSea on the
 * hillshades, and the clip's version in the tile URLs (#1123 F2). Every
 * ortho and hillshade tile is answered in the browser, and every
 * third-party request is stubbed or refused: no request reaches the
 * server's proxy or the network.
 *
 * Each request is mapped back to z/x/y (the ortho path, the WMS bbox) and
 * checked against the server's seaMask, decoded here independently with
 * TileMask.Skips' rule (internal/dhm/sea.go): at z >= 12 its z12 tile is
 * marked; below, every z12 tile under it is. A tile is "sea" when the
 * seaMask skips it and the pre-#1123 foreign mask
 * (test-fixtures/dhm-ortho-foreign-mask.json) does not.
 *
 * Asserts, with the aerial photo and a hillshade on (?ortho=1&terrain=…):
 *   1. 1280x800, z12 over open Kattegat (every tile in view is sea): no
 *      ortho and no hillshade request at all; the layers are on (their
 *      Leaflet layers are on the map), and panning to the coast in the
 *      same page then requests tiles;
 *   2. 1280x800, z12 on the Sæby coast, z10 over Mols / Aarhus Bugt and
 *      z8 over the whole country (below the mask zoom): no request for a
 *      masked tile, the view holds sea tiles, and every unmasked tile in
 *      view is requested by both layers;
 *   3. the surface hillshade on the Sæby coast: the same;
 *   4. 375x560 touch, deep link, z12 over Aarhus and its bay: the same;
 *   4b. 375x560 touch, cold start by real taps (R3): open /, tap Map in
 *      the bottom nav (the server's mapDefaults put it over Aarhus Bugt
 *      at z10), tap the layers button, tap Aerial photo and Hillshade:
 *      terrain in the open Denmark group, tap the map to close the list,
 *      then − three times (z7) and + five times (z12): after each, no
 *      masked tile is requested and every land tile in view is, and the
 *      walk meets sea tiles (z7, z12);
 *   5. every ortho request carries ?v=<clip>, every hillshade request
 *      styles=<clip>, the version the server sends (F2); and the server
 *      itself answers a sea tile "outside", without the page.
 *
 * Red without the skip: with skipMaskedTiles (public/map-tile-providers.js)
 * returning the layer unchanged, 1-4b fail.
 *
 * Before the first case one map page is loaded and dropped (R5): on a
 * freshly started server the first map load can take longer than a case's
 * wait.
 *
 * Env: CORESCOPE_SERVER_BIN (default ./corescope-server), FIXTURE_DB
 * (default test-fixtures/e2e-fixture.db, migrated as in CI), PUBLIC_DIR
 * (default public), E2E_1123_PORT (default: a free port), SCREENSHOT_DIR.
 *
 * Run: node test-issue-1123-sea-skip-e2e.js
 */
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { chromium } = require('playwright');
const { freePort, createProcessGroup, waitFor } = require('./scripts/e2e-real-stack');

const SELF = 'test-issue-1123-sea-skip-e2e';
const ROOT = __dirname;
const SERVER_BIN = path.resolve(process.env.CORESCOPE_SERVER_BIN || path.join(ROOT, 'corescope-server'));
const FIXTURE_DB = path.resolve(process.env.FIXTURE_DB || path.join(ROOT, 'test-fixtures', 'e2e-fixture.db'));
const PUBLIC_DIR = path.resolve(process.env.PUBLIC_DIR || path.join(ROOT, 'public'));
const SHOTS = process.env.SCREENSHOT_DIR || '';
const FOREIGN = JSON.parse(fs.readFileSync(path.join(ROOT, 'test-fixtures', 'dhm-ortho-foreign-mask.json'), 'utf8'));

const ORTHO_RE = /^\/api\/map\/dhm\/ortho\/(\d+)\/(\d+)\/(\d+)$/;
const WMS_PATH = '/api/map/dhm/wms';
const HALF = 20037508.342789244; // EPSG:3857 half extent

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✅ ' + name); }
  catch (e) { failed++; console.log('  ❌ ' + name + ': ' + e.message); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }

// ── The mask, read the way internal/dhm's TileMask is ────────────────────────
function decodeMask(m) {
  const bits = Buffer.from(m.bits, 'base64');
  const bit = (c, r) => { const i = r * m.cols + c; return (bits[i >> 3] & (1 << (i & 7))) !== 0; };
  return {
    skips(z, x, y) {
      if (z >= m.z) {
        const c = (x >> (z - m.z)) - m.x0, r = (y >> (z - m.z)) - m.y0;
        return c >= 0 && r >= 0 && c < m.cols && r < m.rows && bit(c, r);
      }
      const s = 1 << (m.z - z), c0 = x * s - m.x0, r0 = y * s - m.y0;
      let any = false;
      for (let r = Math.max(0, r0); r < Math.min(m.rows, r0 + s); r++) {
        for (let c = Math.max(0, c0); c < Math.min(m.cols, c0 + s); c++) {
          if (!bit(c, r)) return false;
          any = true;
        }
      }
      return any;
    },
  };
}

// The tile a WMS bbox names (internal/dhm TileFromBBox).
function tileOfBBox(bbox) {
  const [minx, , maxx, maxy] = bbox.split(',').map(Number);
  const z = Math.round(Math.log2(2 * HALF / (maxx - minx)));
  const size = 2 * HALF / 2 ** z;
  return { z, x: Math.round((minx + HALF) / size), y: Math.round((HALF - maxy) / size) };
}

// A tile request of the two clipped layers, or null.
function classify(url) {
  const u = new URL(url);
  const m = ORTHO_RE.exec(u.pathname);
  if (m) return { layer: 'ortho', z: +m[1], x: +m[2], y: +m[3], query: u.search };
  if (u.pathname === WMS_PATH) {
    const q = u.searchParams;
    return Object.assign({ layer: q.get('layers'), styles: q.get('styles') }, tileOfBBox(q.get('bbox') || '0,0,1,1'));
  }
  return null;
}

function rgbaPNG(r, g, b, a) {
  const crcT = new Int32Array(256).map((_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c; });
  const crc = (buf) => { let c = -1; for (const x of buf) c = crcT[(c ^ x) & 0xff] ^ (c >>> 8); return (c ^ -1) >>> 0; };
  const chunk = (t, d) => {
    const l = Buffer.alloc(4); l.writeUInt32BE(d.length);
    const td = Buffer.concat([Buffer.from(t), d]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td));
    return Buffer.concat([l, td, c]);
  };
  // 256x256: a 1x1 tile is the proxy's busy placeholder, which the page
  // fetches again (#728 N3).
  const W = 256, row = Buffer.alloc(1 + 4 * W);
  for (let i = 0; i < W; i++) row.set([r, g, b, a], 1 + 4 * i);
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(W, 0); ihdr.writeUInt32BE(W, 4); ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([Buffer.from('\x89PNG\r\n\x1a\n', 'binary'), chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(Buffer.concat(Array(W).fill(row)))), chunk('IEND', Buffer.alloc(0))]);
}
const ORTHO_STUB = rgbaPNG(90, 140, 70, 255);
const HILL_STUB = rgbaPNG(128, 128, 128, 160);
const OTHER_STUB = rgbaPNG(200, 200, 200, 255);

const VIEWS = {
  kattegat: { lat: 57.05, lon: 11.55, zoom: 12 },
  saeby: { lat: 57.33, lon: 10.56, zoom: 12 },
  mols: { lat: 56.12, lon: 10.45, zoom: 10 },
  country: { lat: 56.1, lon: 11.0, zoom: 8 },
  aarhus: { lat: 56.15, lon: 10.25, zoom: 12 },
};
const COLD = { lat: 56.12, lon: 10.45, zoom: 10 }; // Aarhus Bugt


async function main() {
  for (const f of [SERVER_BIN, FIXTURE_DB]) {
    if (!fs.existsSync(f)) { console.error(SELF + ': FAIL — missing ' + f); process.exit(1); }
  }
  let browser;
  try {
    browser = await chromium.launch({
      headless: true,
      executablePath: process.env.CHROMIUM_PATH || undefined,
      args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
    });
  } catch (err) {
    if (process.env.CHROMIUM_REQUIRE === '1') {
      console.error(SELF + ': FAIL — Chromium required but unavailable: ' + err.message);
      process.exit(1);
    }
    console.log(SELF + ': SKIP (Chromium unavailable: ' + err.message.split('\n')[0] + ')');
    process.exit(0);
  }

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'corescope-1123-e2e-'));
  const procs = createProcessGroup(dir);
  const db = path.join(dir, 'meshcore.db');
  const serverDir = path.join(dir, 'server');
  fs.copyFileSync(FIXTURE_DB, db);
  fs.mkdirSync(serverDir);
  // A dummy key: the proxy is on, so the client config is the real one;
  // the browser answers every tile itself, so the key is never sent.
  fs.writeFileSync(path.join(serverDir, 'config.json'), JSON.stringify({
    map: { datafordeler: { apiKey: 'e2e-1123-dummy' }, dhm: { enabled: true, ortho: { enabled: true } } },
    // The map a cold start opens (4b): Aarhus Bugt at z10.
    mapDefaults: { center: [COLD.lat, COLD.lon], zoom: COLD.zoom },
  }));
  const port = Number(process.env.E2E_1123_PORT) || await freePort();
  const base = 'http://127.0.0.1:' + port;

  try {
    const server = procs.start('server', SERVER_BIN, ['-port', String(port), '-db', db, '-public', PUBLIC_DIR, '-config-dir', serverDir]);
    await waitFor('server health', async () => {
      if (server.exitCode !== null) throw new Error('server exited: see ' + server.logFile);
      return (await fetch(base + '/api/healthz')).ok;
    }, 60000);
    console.log(`\n=== #1123 M2 sea skip (${base}) ===`);

    const block = (await (await fetch(base + '/api/config/client')).json()).dhm;
    assert(block && block.seaMask && block.ortho, 'the server sends no dhm block with seaMask and ortho: ' + JSON.stringify(block && Object.keys(block)));
    const sea = decodeMask(block.seaMask);
    const foreign = decodeMask(FOREIGN);
    const clip = (block.overlays.find((o) => o.id === 'terrain') || {}).style;
    const isSea = (t) => sea.skips(t.z, t.x, t.y) && !foreign.skips(t.z, t.x, t.y);

    await step('server: the dhm block skips the sea for the hillshades and names the clip (F2)', async () => {
      const skip = Object.fromEntries(block.overlays.map((o) => [o.id, o.skipSea === true]));
      assert(skip.terrain && skip.surface && !skip.contours && !skip.elevation, 'skipSea ' + JSON.stringify(skip));
      assert(/^sea\d+$/.test(clip || ''), 'terrain style ' + clip);
      assert(block.ortho.url === '/api/map/dhm/ortho/{z}/{x}/{y}?v=' + clip, 'ortho url ' + block.ortho.url);
      assert(JSON.stringify(block.ortho.foreignMask) === JSON.stringify(block.seaMask), 'ortho.foreignMask is not the sea mask');
      // A sea tile is answered by the server itself, with no upstream call.
      const r = await fetch(`${base}/api/map/dhm/ortho/12/2175/1254?v=${clip}`);
      assert(r.status === 200 && r.headers.get('x-corescope-tile') === 'outside', `sea tile: ${r.status} ${r.headers.get('x-corescope-tile')}`);
    });

    async function newPage({ viewport = { width: 1280, height: 800 }, touch = false } = {}) {
      const ctx = await browser.newContext(touch
        ? { viewport, isMobile: true, hasTouch: true, deviceScaleFactor: 2 }
        : { viewport });
      const tiles = [];
      await ctx.route((u) => ORTHO_RE.test(new URL(u).pathname), (route) =>
        route.fulfill({ status: 200, contentType: 'image/png', body: ORTHO_STUB }));
      await ctx.route((u) => new URL(u).pathname === WMS_PATH, (route) =>
        route.fulfill({ status: 200, contentType: 'image/png', body: HILL_STUB }));
      await ctx.route(/^https?:\/\/(?!localhost|127\.0\.0\.1)/i, (route) =>
        route.request().resourceType() === 'image'
          ? route.fulfill({ status: 200, contentType: 'image/png', body: OTHER_STUB })
          : route.abort());
      await ctx.addInitScript(() => {
        try {
          ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh']
            .forEach((k) => localStorage.setItem('meshcore-gesture-hints-' + k, 'seen'));
        } catch (_) {}
        let _L;
        Object.defineProperty(window, 'L', {
          configurable: true,
          get() { return _L; },
          set(v) {
            _L = v;
            try { v.Map.addInitHook(function () { (window.__e2eMaps = window.__e2eMaps || []).push(this); }); } catch (_) {}
          },
        });
      });
      const page = await ctx.newPage();
      const errors = [];
      page.on('request', (r) => { const t = classify(r.url()); if (t) tiles.push(t); });
      page.on('pageerror', (e) => errors.push(String(e)));
      return { ctx, page, tiles, errors };
    }

    // Waits until no tile request came for 1.5 s (at most 15 s).
    async function settle(page, tiles) {
      await page.waitForTimeout(1500);
      for (let n = -1, t = 0; n !== tiles.length && t < 10; t++) { n = tiles.length; await page.waitForTimeout(1500); }
    }

    async function openMap(view, hillshade, opts) {
      const p = await newPage(opts);
      await p.page.goto(`${base}/#/map?lat=${view.lat}&lon=${view.lon}&zoom=${view.zoom}&ortho=1&terrain=${hillshade}`,
        { waitUntil: 'domcontentloaded' });
      await p.page.waitForSelector('.leaflet-control-layers', { timeout: 20000 });
      await p.page.waitForFunction(() => (window.__e2eMaps || []).length > 0, null, { timeout: 10000 });
      await settle(p.page, p.tiles);
      return p;
    }

    // The main map's state: zoom, the tiles in view (Leaflet's own range,
    // GridLayer._pxBoundsToTileRange), and whether both clipped layers are on.
    const mapState = (page) => page.evaluate(() => {
      const maps = (window.__e2eMaps || []).filter((m) => m._container && m._container.isConnected);
      const m = maps.sort((a, b) => b.getSize().x * b.getSize().y - a.getSize().x * a.getSize().y)[0];
      // GridLayer._getTiledPixelBounds at an integer zoom: the centre pixel,
      // floored, plus and minus half the size.
      const z = Math.round(m.getZoom()), pc = m.project(m.getCenter(), z).floor(), half = m.getSize().divideBy(2);
      const pb = { min: pc.subtract(half), max: pc.add(half) };
      let ortho = false, hill = null;
      m.eachLayer((l) => {
        if (l._url && l._url.indexOf('/api/map/dhm/ortho/') === 0) ortho = true;
        if (l.wmsParams && (l.wmsParams.layers === 'terrain' || l.wmsParams.layers === 'surface')) hill = l.wmsParams.layers;
      });
      return {
        z, ortho, hill,
        range: { x0: Math.floor(pb.min.x / 256), y0: Math.floor(pb.min.y / 256), x1: Math.ceil(pb.max.x / 256) - 1, y1: Math.ceil(pb.max.y / 256) - 1 },
      };
    });

    function inView(st) {
      const r = st.range, out = [];
      for (let y = r.y0; y <= r.y1; y++) for (let x = r.x0; x <= r.x1; x++) out.push({ z: st.z, x, y });
      return out;
    }
    const key = (t) => `${t.z}/${t.x}/${t.y}`;
    const fmt = (ts) => ts.slice(0, 6).map((t) => `${t.layer || ''} ${key(t)}`).join(', ') + (ts.length > 6 ? ` … (${ts.length})` : '');

    // Requests carry the clip's version (F2).
    function assertVersioned(tiles) {
      const bad = tiles.filter((t) => t.layer === 'ortho' ? t.query !== '?v=' + clip : t.styles !== clip);
      assert(!bad.length, 'requests without the clip version: ' + bad.slice(0, 3).map((t) => `${t.layer} ${key(t)} ${t.query || t.styles}`).join(', '));
    }

    // No masked tile is requested; the view has sea; every unmasked tile in
    // view is requested by both layers.
    async function assertSkipsSea(p, hillshade, name, { needSea = true } = {}) {
      const st = await mapState(p.page);
      assert(st.ortho && st.hill === hillshade, `layers not on: ortho ${st.ortho}, hillshade ${st.hill}`);
      const view = inView(st);
      const seaInView = view.filter(isSea);
      assert(!needSea || seaInView.length > 0, `precondition: no sea tile in view at z${st.z} (${view.length} tiles)`);
      const masked = p.tiles.filter((t) => sea.skips(t.z, t.x, t.y));
      assert(!masked.length, `${masked.length} masked tile(s) requested: ${fmt(masked)}`);
      const want = view.filter((t) => !sea.skips(t.z, t.x, t.y));
      assert(want.length > 0, 'precondition: no land tile in view');
      for (const layer of ['ortho', hillshade]) {
        const got = new Set(p.tiles.filter((t) => t.layer === layer && t.z === st.z).map(key));
        const missing = want.filter((t) => !got.has(key(t)));
        assert(!missing.length, `${layer}: ${missing.length} of ${want.length} land tiles not requested: ${fmt(missing)}`);
      }
      assertVersioned(p.tiles);
      assert(!p.errors.length, 'page errors: ' + p.errors.join(' | '));
      console.log(`     z${st.z}: ${view.length} tiles in view, ${seaInView.length} sea, ${want.length} land, all requested, ${p.tiles.length} requests`);
      if (SHOTS) await p.page.screenshot({ path: path.join(SHOTS, `1123-${name}.png`) });
      return seaInView.length;
    }

    // R5: one map load on the fresh server before the first case, with a
    // long wait; its result is not a case.
    {
      const w = await newPage();
      try {
        await w.page.goto(`${base}/#/map?lat=${VIEWS.saeby.lat}&lon=${VIEWS.saeby.lon}&zoom=${VIEWS.saeby.zoom}`, { waitUntil: 'domcontentloaded' });
        await w.page.waitForSelector('.leaflet-control-layers', { timeout: 60000 });
      } catch (e) { console.log('     warm-up: ' + e.message.split('\n')[0]); }
      finally { await w.ctx.close(); }
    }

    await step('1280x800 z12 open Kattegat: no ortho or hillshade request; the coast then is', async () => {
      const p = await openMap(VIEWS.kattegat, 'terrain');
      try {
        const st = await mapState(p.page);
        assert(st.ortho && st.hill === 'terrain', `layers not on: ortho ${st.ortho}, hillshade ${st.hill}`);
        const view = inView(st);
        assert(view.length >= 12 && view.every(isSea), `precondition: ${view.filter(isSea).length} of ${view.length} tiles in view are sea`);
        assert(p.tiles.length === 0, `${p.tiles.length} tile requests over open sea: ${fmt(p.tiles)}`);
        console.log(`     ${view.length} sea tiles in view, 0 requests`);
        // Same page, to the coast: the layers do request.
        await p.page.evaluate((v) => { const m = window.__e2eMaps.filter((x) => x._container.isConnected).pop(); m.setView([v.lat, v.lon], v.zoom, { animate: false }); }, VIEWS.saeby);
        await settle(p.page, p.tiles);
        await assertSkipsSea(p, 'terrain', 'kattegat-to-saeby');
      } finally { await p.ctx.close(); }
    });

    for (const [name, view, hill] of [['saeby', VIEWS.saeby, 'terrain'], ['mols', VIEWS.mols, 'terrain'],
      ['country', VIEWS.country, 'terrain'], ['saeby-surface', VIEWS.saeby, 'surface']]) {
      await step(`1280x800 z${view.zoom} ${name}: no masked tile requested, every land tile is (${hill})`, async () => {
        const p = await openMap(view, hill);
        try { await assertSkipsSea(p, hill, name); } finally { await p.ctx.close(); }
      });
    }

    await step('375x560 touch, deep link, z12 Aarhus: no masked tile requested, every land tile is', async () => {
      const p = await openMap(VIEWS.aarhus, 'terrain', { viewport: { width: 375, height: 560 }, touch: true });
      try { await assertSkipsSea(p, 'terrain', 'phone-aarhus'); } finally { await p.ctx.close(); }
    });

    // R3: the phone walk a viewer takes, every step a real tap, from a
    // page with no map state (only the gesture hints marked seen).
    await step('375x560 touch, cold start by taps: nav → map → layers → Aerial + Hillshade: terrain → −×3 → +×5', async () => {
      const p = await newPage({ viewport: { width: 375, height: 560 }, touch: true });
      const { page } = p;
      // A real tap at the centre of sel, which must be the element on top there.
      async function tapOn(sel) {
        const el = page.locator(sel).first();
        await el.waitFor({ state: 'visible', timeout: 10000 });
        const b = await el.boundingBox();
        const x = Math.round(b.x + Math.min(b.width / 2, 40)), y = Math.round(b.y + b.height / 2);
        const top = await page.evaluate(({ s, x, y }) => {
          const e = document.querySelector(s), t = document.elementFromPoint(x, y);
          return !!t && (t === e || e.contains(t)) ? '' : (t ? (t.id || t.className || t.tagName) : 'nothing');
        }, { s: sel, x, y });
        assert(!top, `${sel} is covered at (${x},${y}) by ${top}`);
        await page.touchscreen.tap(x, y);
        await page.waitForTimeout(300);
      }
      try {
        await page.goto(base + '/', { waitUntil: 'domcontentloaded' });
        await tapOn('[data-bottom-nav-tab="map"]');
        await page.waitForSelector('.leaflet-control-layers-toggle', { timeout: 30000 });
        await page.waitForFunction(() => (window.__e2eMaps || []).length > 0, null, { timeout: 10000 });
        let st = await mapState(page);
        assert(st.z === COLD.zoom && !st.ortho && !st.hill, `cold map: z${st.z}, ortho ${st.ortho}, hillshade ${st.hill}`);
        assert(p.tiles.length === 0, `${p.tiles.length} clipped-layer requests before any layer was picked`);
        await tapOn('.leaflet-control-layers-toggle');
        await page.waitForSelector('.leaflet-control-layers-expanded', { timeout: 3000 });
        await tapOn('.leaflet-control-layers-base label[data-tile-id="dhm-ortho"]');
        await tapOn('.leaflet-control-layers-overlays label[data-overlay-id="dhm-terrain"]');
        // Close the list with a tap on bare map, as a viewer does.
        const pt = await page.evaluate(() => {
          const c = document.querySelector('.leaflet-container').getBoundingClientRect();
          for (let y = c.top + 20; y < c.bottom - 20; y += 20) {
            for (let x = c.right - 12; x > c.left + 12; x -= 20) {
              const t = document.elementFromPoint(x, y);
              if (t && t.closest('.leaflet-container') && !t.closest('.leaflet-control-container, .leaflet-marker-pane, .leaflet-popup-pane, .leaflet-overlay-pane svg path')) return { x: Math.round(x), y: Math.round(y) };
            }
          }
          return null;
        });
        assert(pt, 'no bare map to tap');
        await page.touchscreen.tap(pt.x, pt.y);
        await page.waitForSelector('.leaflet-control-layers-expanded', { state: 'detached', timeout: 3000 });
        await settle(page, p.tiles);
        let seaSeen = await assertSkipsSea(p, 'terrain', 'cold-z10', { needSea: false });
        for (const [sel, n, want] of [['.leaflet-control-zoom-out', 3, COLD.zoom - 3], ['.leaflet-control-zoom-in', 5, COLD.zoom + 2]]) {
          for (let i = 0; i < n; i++) { await tapOn(sel); await page.waitForTimeout(400); }
          await settle(page, p.tiles);
          st = await mapState(page);
          assert(st.z === want, `after ${n} taps on ${sel}: z${st.z}, want z${want}`);
          seaSeen += await assertSkipsSea(p, 'terrain', 'cold-z' + want, { needSea: true });
        }
        console.log(`     walk: ${seaSeen} sea tiles in view over the three stops, ${p.tiles.length} requests`);
      } finally { await p.ctx.close(); }
    });
  } finally {
    await browser.close().catch(() => {});
    await procs.stopAll();
    fs.rmSync(dir, { recursive: true, force: true });
  }
  console.log(`\n${SELF}: ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(SELF + ': FAIL — ' + (e && e.stack || e)); process.exit(1); });
