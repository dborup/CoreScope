/**
 * E2E (#1033 bug part B, item 1): the map credit follows the base map
 * on a theme toggle and on a provider switch.
 *
 * On v0.2.10 the dark-mode toggle swapped the Map page's Auto tiles from
 * Esri Dark Gray Canvas to OpenTopoMap in place (setUrl), but the
 * attribution control kept "Powered by Esri | Tiles © Esri" until a
 * reload. OpenTopoMap is CC-BY-SA, so its credit must be on screen
 * whenever its tiles are.
 *
 * The CI server has no map.tiles config, so /api/config/client is
 * intercepted and given Esri + OpenTopoMap with Esri Dark Gray as the dark
 * default and OpenTopoMap as the light one. Every third-party tile is
 * stubbed; nothing leaves the browser.
 *
 * For Map, Live and the node page's inset map, at 1280x800 and 375x560:
 *   - the credit matches the tiles drawn, at load, after toggling to the
 *     other theme with the header toggle, and after toggling back (both
 *     directions, starting from either theme);
 *   - the credit never names the provider whose tiles are gone;
 *   - after a provider switch (the customizer's MC_setLightTileProvider)
 *     the credit follows too (Map and Live, which swap in place; the node
 *     page's inset is built once per render).
 *
 * Usage: BASE_URL=http://localhost:13800 node test-issue-1033-map-credit-e2e.js
 */
'use strict';
const { chromium } = require('playwright');
const zlib = require('zlib');

const BASE = process.env.BASE_URL || 'http://localhost:13800';
const TILES = {
  darkDefault: 'esri-darkgray-labels',
  lightDefault: 'opentopomap',
  providers: { esri: { enabled: true }, opentopomap: { enabled: true }, usgs: { enabled: true } },
};
// What each provider's tiles and credit look like.
const PROVIDERS = {
  esri: { tile: /arcgisonline\.com\/.*Dark_Gray/, credit: 'Powered by Esri' },
  otm: { tile: /tile\.opentopomap\.org/, credit: 'OpenTopoMap' },
  usgs: { tile: /nationalmap\.gov\/.*USGSTopo/, credit: 'U.S. Geological Survey' },
};
const NODE = '988396af0ff369c2178a8c2a303661bf26193257136ed4452b6eadd9547011e9';
const VIEWPORTS = [{ width: 1280, height: 800 }, { width: 375, height: 560 }];

function crc32(buf) {
  let c = -1;
  for (const b of buf) { c ^= b; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; }
  return (c ^ -1) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
const STUB = (() => {
  const raw = Buffer.alloc(257 * 256, 200);
  for (let j = 0; j < 256; j++) raw[j * 257] = 0;
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(256, 0); ihdr.writeUInt32BE(256, 4); ihdr[8] = 8; ihdr[9] = 0;
  return Buffer.concat([Buffer.from('\x89PNG\r\n\x1a\n', 'binary'), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
})();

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
  console.log(`\n=== #1033 map credit after a theme toggle against ${BASE} ===\n`);

  async function newPage(theme, viewport) {
    const ctx = await browser.newContext({ viewport });
    await ctx.route(BASE + '/api/config/client', async (route) => {
      const response = await route.fetch();
      const config = await response.json();
      delete config.dhm; delete config.heritage; delete config.masts;
      config.map = Object.assign({}, config.map, { tiles: TILES });
      await route.fulfill({ response, json: config });
    });
    await ctx.route(/^https?:\/\/(?!localhost|127\.0\.0\.1)/i, async (route) => {
      if (route.request().resourceType() !== 'image') { await route.abort(); return; }
      await route.fulfill({ status: 200, contentType: 'image/png', body: STUB });
    });
    await ctx.addInitScript((t) => {
      try { localStorage.setItem('meshcore-theme', t); } catch (_) {}
      const apply = () => document.documentElement && document.documentElement.setAttribute('data-theme', t);
      apply();
      document.addEventListener('DOMContentLoaded', apply);
    }, theme);
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', e => errors.push(String(e)));
    return { ctx, page, errors };
  }

  // The provider whose tiles are drawn now (newest tiles of the map that
  // owns `sel`), and the credit text of that map.
  async function state(page, sel) {
    return page.evaluate((s) => {
      const root = document.querySelector(s);
      if (!root) return { srcs: [], credit: null };
      const srcs = Array.from(root.querySelectorAll('.leaflet-tile-pane img.leaflet-tile')).map(i => i.src);
      const attr = root.querySelector('.leaflet-control-attribution');
      return { srcs, credit: attr ? attr.textContent : null };
    }, sel);
  }
  // Waits until the map draws `want`'s tiles and no other base provider's,
  // then checks the credit names `want` and none of the others.
  async function expectProvider(page, sel, want, label) {
    const others = Object.keys(PROVIDERS).filter(k => k !== want);
    let st;
    const deadline = Date.now() + 8000;
    for (;;) {
      st = await state(page, sel);
      const has = st.srcs.some(u => PROVIDERS[want].tile.test(u));
      const stale = st.srcs.some(u => others.some(o => PROVIDERS[o].tile.test(u)));
      if (has && !stale) break;
      if (Date.now() > deadline) throw new Error(label + ': tiles never became ' + want + ' only (' + st.srcs.slice(0, 3).join(', ') + ')');
      await page.waitForTimeout(150);
    }
    await page.waitForTimeout(250);
    st = await state(page, sel);
    assert(st.credit !== null, label + ': no attribution control');
    assert(st.credit.indexOf(PROVIDERS[want].credit) >= 0, label + ': credit lacks "' + PROVIDERS[want].credit + '" while ' + want + ' tiles are drawn: "' + st.credit + '"');
    for (const o of others) {
      assert(st.credit.indexOf(PROVIDERS[o].credit) < 0, label + ': credit still names ' + o + ' ("' + PROVIDERS[o].credit + '") while ' + want + ' tiles are drawn: "' + st.credit + '"');
    }
  }
  async function toggleTheme(page) {
    await page.evaluate(() => {
      const t = document.getElementById('darkModeToggle');
      const input = t && t.querySelector('input');
      (input || t).click();
    });
    await page.waitForTimeout(400);
  }
  async function ready(page) {
    await page.waitForFunction(() => window.MeshConfigReady !== undefined, null, { timeout: 15000 });
    await page.evaluate(() => window.MeshConfigReady).catch(() => {});
  }

  const PAGES = [
    { name: 'Map', hash: '#/map?lat=56.15&lon=10.2&zoom=10', sel: '#leaflet-map' },
    { name: 'Live', hash: '#/live', sel: '#liveMap' },
    // The node page re-renders on a toggle and builds its inset again
    // from the active provider (layers replaced, not setUrl).
    { name: 'Node page', hash: '#/nodes/' + NODE, sel: '#nodeFullMap', provider: false },
  ];

  for (const vp of VIEWPORTS) {
    for (const pg of PAGES) {
      for (const start of ['dark', 'light']) {
        const label = `${pg.name} ${vp.width}x${vp.height} from ${start}`;
        await step(label + ': credit follows the tiles through two toggles', async () => {
          const { ctx, page, errors } = await newPage(start, vp);
          try {
            await page.goto(BASE + '/' + pg.hash, { waitUntil: 'domcontentloaded' });
            await ready(page);
            await page.waitForSelector(pg.sel + ' .leaflet-tile-pane', { state: 'attached', timeout: 20000 });
            const first = start === 'dark' ? 'esri' : 'otm';
            const second = start === 'dark' ? 'otm' : 'esri';
            await expectProvider(page, pg.sel, first, label + ' at load');
            await toggleTheme(page);
            await expectProvider(page, pg.sel, second, label + ' after one toggle');
            await toggleTheme(page);
            await expectProvider(page, pg.sel, first, label + ' after toggling back');
            assert(errors.length === 0, 'page errors: ' + errors.join(' | '));
          } finally { await ctx.close(); }
        });
      }
    }
  }

  // A provider switch in the customizer swaps the Auto tiles in place too.
  for (const pg of PAGES.filter(p => p.provider !== false)) {
    await step(pg.name + ': credit follows a light provider switch and back', async () => {
      const { ctx, page, errors } = await newPage('light', VIEWPORTS[0]);
      try {
        await page.goto(BASE + '/' + pg.hash, { waitUntil: 'domcontentloaded' });
        await ready(page);
        await page.waitForSelector(pg.sel + ' .leaflet-tile-pane', { state: 'attached', timeout: 20000 });
        await expectProvider(page, pg.sel, 'otm', pg.name + ' at load');
        await page.evaluate(() => window.MC_setLightTileProvider('usgs-topo'));
        await expectProvider(page, pg.sel, 'usgs', pg.name + ' after picking USGS');
        await page.evaluate(() => window.MC_setLightTileProvider('opentopomap'));
        await expectProvider(page, pg.sel, 'otm', pg.name + ' after picking OpenTopoMap again');
        assert(errors.length === 0, 'page errors: ' + errors.join(' | '));
      } finally { await ctx.close(); }
    });
  }

  await browser.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
