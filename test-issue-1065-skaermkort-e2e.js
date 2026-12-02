/**
 * E2E (#1065 M6): the Skærmkort base maps from Datafordeleren's WMS with a
 * browser key of their own, map.tiles.providers.datafordeler.apiKey.
 *
 * Dataforsyningen closed topo_skaermkort_DAF on 2026-11-30; the same layers
 * are on wms.datafordeler.dk/Dkskaermkort/topo_skaermkort/1.0.0/wms, which
 * takes a key only as the `apikey` query parameter. Natur- og Friluftskort
 * stays on Dataforsyningen with its token.
 *
 * The CI server has no map.tiles config, so /api/config/client is
 * intercepted and given the block an operator would set, with dummy keys
 * (the Go tests pin what the server ships). Every request to
 * wms.datafordeler.dk and api.dataforsyningen.dk is answered by a fake WMS
 * in the browser and recorded; nothing reaches either agency.
 *
 * Asserts:
 *   1. Without the Datafordeleren block (only the Dataforsyningen token, as
 *      a deployment that has not added the new key), no Skærmkort entry is
 *      offered on Map or Live or in the customizer, and nothing is
 *      requested from either Skærmkort host; Natur is still offered.
 *   2. A saved Skærmkort choice then falls back to OSM, with no broken
 *      tile and no request to the closed service.
 *   3. Each variant picked (standard, grå, dæmpet in light; grå under the
 *      invert filter in dark), on Map: every tile is a GetMap to the fake
 *      Datafordeleren WMS with the variant's layer, apikey exactly once and
 *      equal to the client key, no token, EPSG:3857, WMS 1.3.0, 512x512;
 *      the tiles render; the credit links GeoDanmark's terms (its handle,
 *      from the server's geoDanmark block) and the Datafordeleren product page.
 *   4. Live: the same for one variant.
 *   5. Natur picked next to it: Dataforsyningen with the token, never the
 *      Datafordeleren key.
 *
 * Usage:
 *   BASE_URL=http://localhost:13581 node test-issue-1065-skaermkort-e2e.js
 */
'use strict';
const { chromium } = require('playwright');
const zlib = require('zlib');

const BASE = process.env.BASE_URL || 'http://localhost:13581';
const KEY = 'e2e-1065-dummy-client-key';
const TOKEN = 'e2e-741-dummy-token';
const SK_WMS = 'https://wms.datafordeler.dk/Dkskaermkort/topo_skaermkort/1.0.0/wms';
const OLD_SK = 'https://api.dataforsyningen.dk/topo_skaermkort_DAF';
const NATUR_WMS = 'https://api.dataforsyningen.dk/wms/natur_friluftskort';
const DATASET_URL = 'https://datafordeler.dk/dataoversigt/skaermkortet/skaermkortet-klassisk-plus-daempet-plus-graa-wms/';
// The server's geoDanmark block adds GeoDanmark's handle, linked to its terms.
const CREDIT = 'Indeholder data fra Klimadatastyrelsen og GeoDanmark (@geodanmark), Skærmkort, CC BY 4.0';
const GEODANMARK_TERMS = 'https://www.geodanmark.dk/home/vejledninger/vilkaar-for-data-anvendelse/';
const INVERT = 'invert(1) hue-rotate(180deg) brightness(0.9) contrast(1.05)';
const DFS = { enabled: true, token: TOKEN };
const DAF = { enabled: true, apiKey: KEY };
const DK_VIEW = { lat: 56.15, lon: 10.2, zoom: 12 };
const VARIANTS = [
  { id: 'dataforsyningen-skaermkort', layer: 'dtk_skaermkort', theme: 'light' },
  { id: 'dataforsyningen-skaermkort-graa', layer: 'dtk_skaermkort_graa', theme: 'light' },
  { id: 'dataforsyningen-skaermkort-daempet', layer: 'dtk_skaermkort_daempet', theme: 'light' },
  { id: 'dataforsyningen-skaermkort-graa-dark', layer: 'dtk_skaermkort_graa', theme: 'dark' },
];
const SK_IDS = VARIANTS.map(v => v.id);

// ── A 512 px PNG for the fake WMS ───────────────────────────────────────────
const CRC = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c; }
  return t;
})();
function crc32(buf) { let c = -1; for (const b of buf) c = CRC[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ -1) >>> 0; }
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
function png(size, rgb) {
  const raw = Buffer.alloc((size * 3 + 1) * size);
  for (let j = 0; j < size; j++) for (let i = 0; i < size; i++) rgb.forEach((v, k) => { raw[j * (size * 3 + 1) + 1 + i * 3 + k] = v; });
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from('\x89PNG\r\n\x1a\n', 'binary'), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
const WMS_TILE = png(512, [236, 233, 224]);
const OTHER_TILE = png(256, [210, 210, 210]);

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + e.message); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }

// The exact GetMap a Skærmkort tile must be, and nothing else.
const SK_PARAMS = ['apikey', 'service', 'request', 'layers', 'styles', 'format', 'transparent', 'version', 'width', 'height', 'crs', 'bbox'].sort().join();
function checkSkaermkortGetMap(url, layer) {
  const u = new URL(url);
  assert(u.origin + u.pathname === SK_WMS, 'wrong service: ' + url);
  assert(Array.from(u.searchParams.keys()).sort().join() === SK_PARAMS, 'parameters in ' + url);
  assert(u.searchParams.getAll('apikey').length === 1 && u.searchParams.get('apikey') === KEY, 'apikey: ' + url);
  const want = { service: 'WMS', request: 'GetMap', layers: layer, styles: '', format: 'image/png', transparent: 'FALSE', version: '1.3.0', width: '512', height: '512', crs: 'EPSG:3857' };
  for (const k of Object.keys(want)) assert(u.searchParams.get(k) === want[k], k + '=' + u.searchParams.get(k) + ' in ' + url);
  const b = u.searchParams.get('bbox').split(',').map(Number);
  assert(b.length === 4 && b.every(Number.isFinite) && b[2] > b[0] && b[3] > b[1], 'bbox: ' + url);
  assert(Math.abs(b[0]) > 180 && Math.abs(b[1]) > 90, 'bbox is not in EPSG:3857 metres: ' + url);
}

(async () => {
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
  console.log(`\n=== #1065 M6 Skærmkort from Datafordeleren against ${BASE} ===\n`);

  async function newCtx({ providers, theme = 'light', storage = {} }) {
    const ctx = await browser.newContext({ viewport: { width: 1100, height: 720 } });
    const rec = { sk: [], old: [], natur: [], errors: [] };
    await ctx.route(BASE + '/api/config/client', async (route) => {
      const response = await route.fetch();
      const config = await response.json();
      delete config.tiles;
      config.map = Object.assign({}, config.map, { tiles: { providers } });
      await route.fulfill({ response, json: config });
    });
    // The fake WMS: both Danish hosts answered and recorded in the browser.
    await ctx.route(/^https?:\/\/(?!localhost|127\.0\.0\.1)/i, async (route) => {
      const url = route.request().url();
      if (url.indexOf(SK_WMS + '?') === 0) {
        rec.sk.push(url);
        await route.fulfill({ status: 200, contentType: 'image/png', body: WMS_TILE });
        return;
      }
      if (url.indexOf(OLD_SK) === 0) { rec.old.push(url); await route.fulfill({ status: 403, body: '' }); return; }
      if (url.indexOf(NATUR_WMS + '?') === 0) {
        rec.natur.push(url);
        await route.fulfill({ status: 200, contentType: 'image/png', body: WMS_TILE });
        return;
      }
      if (route.request().resourceType() !== 'image') { await route.abort(); return; }
      await route.fulfill({ status: 200, contentType: 'image/png', body: OTHER_TILE });
    });
    await ctx.addInitScript(({ t, st }) => {
      try {
        if (!sessionStorage.getItem('__e2e1065m6')) {
          sessionStorage.setItem('__e2e1065m6', '1');
          localStorage.setItem('meshcore-theme', t);
          for (const k of Object.keys(st)) localStorage.setItem(k, st[k]);
        }
      } catch (_) {}
    }, { t: theme, st: storage });
    const page = await ctx.newPage();
    page.on('console', m => { if (m.type() === 'error') rec.errors.push(m.text()); });
    page.on('pageerror', e => rec.errors.push(String(e)));
    return { ctx, page, rec };
  }
  async function gotoMap(page, hash) {
    await page.goto(`${BASE}/${hash}?lat=${DK_VIEW.lat}&lon=${DK_VIEW.lon}&zoom=${DK_VIEW.zoom}`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.leaflet-control-layers', { timeout: 20000 });
    await page.waitForFunction(() => window.MeshConfigReady !== undefined, null, { timeout: 10000 });
    await page.evaluate(() => window.MeshConfigReady).catch(() => {});
    await page.waitForTimeout(900);
  }
  const offeredIds = (page) => page.$$eval('.leaflet-control-layers-base label[data-tile-id]', ls => ls.map(l => l.getAttribute('data-tile-id')));
  async function selectBase(page, id) {
    await page.evaluate((tid) => {
      const input = document.querySelector('.leaflet-control-layers-base label[data-tile-id="' + tid + '"] input');
      if (!input) throw new Error('no base layer ' + tid);
      input.click();
    }, id);
    await page.waitForTimeout(1200);
  }
  const paneState = (page, base) => page.evaluate((b) => {
    const pane = document.querySelector('.leaflet-tile-pane');
    const imgs = pane ? Array.from(pane.querySelectorAll('img.leaflet-tile')).filter(i => i.src.indexOf(b) === 0) : [];
    const attr = document.querySelector('.leaflet-control-attribution');
    return {
      srcs: imgs.map(i => i.src),
      loaded: imgs.filter(i => i.complete && i.naturalWidth === 512).length,
      filter: pane ? getComputedStyle(pane).filter : null,
      credit: attr ? attr.textContent : '',
      links: attr ? Array.from(attr.querySelectorAll('a')).map(a => a.getAttribute('href')) : [],
    };
  }, base);

  // 1 — without the Datafordeleren key: hidden, nothing requested
  for (const p of [{ name: 'Map', hash: '#/map' }, { name: 'Live', hash: '#/live' }]) {
    await step(`${p.name}, only the Dataforsyningen token: no Skærmkort entry, no request to either Skærmkort host; Natur still offered`, async () => {
      const { ctx, page, rec } = await newCtx({ providers: { dataforsyningen: DFS } });
      try {
        await gotoMap(page, p.hash);
        const ids = await offeredIds(page);
        assert(ids.length > 0, 'control not populated');
        for (const id of SK_IDS) assert(!ids.includes(id), id + ' offered without the key');
        assert(ids.includes('dataforsyningen-natur-friluft'), 'Natur not offered: ' + ids.join(','));
        assert(rec.sk.length === 0 && rec.old.length === 0, 'Skærmkort requests: ' + rec.sk.length + '/' + rec.old.length);
        assert(rec.errors.length === 0, 'console errors: ' + rec.errors.join(' | '));
      } finally { await ctx.close(); }
    });
  }

  await step('Customizer, only the Dataforsyningen token: no Skærmkort option in either base-map list', async () => {
    const { ctx, page } = await newCtx({ providers: { dataforsyningen: DFS } });
    try {
      await gotoMap(page, '#/map');
      await page.waitForFunction(() => window._customizerV2 && window._customizerV2.initDone, null, { timeout: 15000 });
      await page.click('#customizeToggle');
      await page.waitForSelector('.cust-overlay:not(.hidden)', { timeout: 5000 });
      await page.click('.cust-tab[data-tab="display"]');
      await page.waitForSelector('#cv2-light-tile-provider', { timeout: 5000 });
      const opts = await page.$$eval('#cv2-light-tile-provider option, #cv2-dark-tile-provider option', os => os.map(o => o.value));
      assert(opts.includes('dataforsyningen-natur-friluft'), 'Natur missing: ' + opts.join(','));
      for (const id of SK_IDS) assert(!opts.includes(id), id + ' offered in the customizer');
    } finally { await ctx.close(); }
  });

  // 2 — a saved Skærmkort choice without the key
  await step('Map, a saved Skærmkort choice and no key: OSM instead, no broken tile, nothing requested', async () => {
    const { ctx, page, rec } = await newCtx({ providers: { dataforsyningen: DFS }, storage: { 'mc-light-tile-provider': 'dataforsyningen-skaermkort-daempet' } });
    try {
      await gotoMap(page, '#/map');
      const s = await paneState(page, 'https://');
      assert(s.srcs.some(u => /tile\.openstreetmap\.org/.test(u)), 'no OSM tiles: ' + s.srcs.slice(0, 3).join(' '));
      assert(!s.srcs.some(u => u.indexOf(SK_WMS) === 0 || u.indexOf(OLD_SK) === 0), 'Skærmkort tiles in the pane');
      assert(rec.sk.length === 0 && rec.old.length === 0, 'Skærmkort requests: ' + rec.sk.length + '/' + rec.old.length);
    } finally { await ctx.close(); }
  });

  // 3 — each variant picked on Map
  for (const v of VARIANTS) {
    await step(`Map ${v.theme}: picking ${v.id} requests ${v.layer} from the fake Datafordeleren WMS with apikey, 512 px EPSG:3857`, async () => {
      const { ctx, page, rec } = await newCtx({ providers: { dataforsyningen: DFS, datafordeler: DAF }, theme: v.theme });
      try {
        await gotoMap(page, '#/map');
        assert((await offeredIds(page)).includes(v.id), v.id + ' not offered');
        assert(rec.sk.length === 0, 'requested before a pick: ' + rec.sk.length);
        await selectBase(page, v.id);
        assert(rec.sk.length > 0, 'no GetMap request');
        for (const u of rec.sk) checkSkaermkortGetMap(u, v.layer);
        const s = await paneState(page, SK_WMS);
        assert(s.loaded > 0 && s.loaded === s.srcs.length, 'tiles ' + s.loaded + '/' + s.srcs.length);
        for (const u of s.srcs) checkSkaermkortGetMap(u, v.layer);
        assert(rec.old.length === 0 && rec.natur.length === 0, 'other Danish requests: ' + rec.old.length + '/' + rec.natur.length);
        assert(s.credit.includes(CREDIT), 'credit: ' + s.credit);
        assert(s.links.indexOf(GEODANMARK_TERMS) >= 0 && s.links.indexOf(GEODANMARK_TERMS) + 1 === s.links.indexOf(DATASET_URL), 'the GeoDanmark terms, then the dataset: ' + s.links.join(' '));
        assert(!s.links.some(h => /dataforsyningen\.dk\/data\/962/.test(h)), 'the dead dataset link: ' + s.links.join(' '));
        assert(s.filter === (v.theme === 'dark' ? INVERT : 'none'), 'filter: ' + s.filter);
        assert(rec.errors.length === 0, 'console errors: ' + rec.errors.join(' | '));
      } finally { await ctx.close(); }
    });
  }

  // 4 — Live
  await step('Live: picking Skærmkort dæmpet requests the Datafordeleren WMS with apikey', async () => {
    const { ctx, page, rec } = await newCtx({ providers: { datafordeler: DAF } });
    try {
      await gotoMap(page, '#/live');
      await selectBase(page, 'dataforsyningen-skaermkort-daempet');
      assert(rec.sk.length > 0, 'no GetMap request');
      for (const u of rec.sk) checkSkaermkortGetMap(u, 'dtk_skaermkort_daempet');
      const s = await paneState(page, SK_WMS);
      assert(s.loaded > 0, 'no tile rendered');
      assert(rec.errors.length === 0, 'console errors: ' + rec.errors.join(' | '));
    } finally { await ctx.close(); }
  });

  // 5 — Natur untouched
  await step('Map: Natur next to Skærmkort keeps the Dataforsyningen token and never gets the Datafordeleren key', async () => {
    const { ctx, page, rec } = await newCtx({ providers: { dataforsyningen: DFS, datafordeler: DAF } });
    try {
      await gotoMap(page, '#/map');
      await selectBase(page, 'dataforsyningen-natur-friluft');
      assert(rec.natur.length > 0, 'no Natur request');
      for (const u of rec.natur) {
        const q = new URL(u).searchParams;
        assert(q.getAll('token').length === 1 && q.get('token') === TOKEN, 'token: ' + u);
        assert(!q.has('apikey') && u.indexOf(KEY) < 0, 'the Datafordeleren key went to Dataforsyningen: ' + u);
        assert(q.get('layers') === 'Natur_Friluft_basis', 'layers: ' + u);
      }
      assert(rec.sk.length === 0, 'Skærmkort requested while Natur is picked: ' + rec.sk.length);
    } finally { await ctx.close(); }
  });

  await browser.close();
  console.log(`\n=== #1065 M6 Skærmkort (Datafordeleren): ${passed} passed, ${failed} failed ===`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
