/**
 * E2E (#1065, #1081 review F2 and F5):
 *
 *   F2 — the URL the browser builds for a Skærmkort tile, from real Leaflet
 *        and the real provider registry, equals the shared fixture
 *        test-fixtures/skaermkort-wms-url-1065.json, which cmd/smoke's Go
 *        builder is asserted against too (TestSkaermkort1065_BuilderMatches
 *        TheBrowserFixture), so the two cannot drift. UPDATE_FIXTURE=1
 *        rewrites the fixture from the browser (review the diff).
 *   F5 — the credit's links are a usable tap target (>= 24x24 CSS px) at
 *        375x560 and 360x640, for the Skærmkort credit (dataset link) and
 *        the same on a desktop bar without growing it.
 *
 * The CI server has no map.tiles config, so /api/config/client is given the
 * block an operator would set, with a dummy key; every request to a Danish
 * WMS host is answered by a fake PNG in the browser, nothing reaches either
 * agency.
 *
 * Usage:
 *   BASE_URL=http://localhost:13581 node test-issue-1065-skaermkort-url-tap-e2e.js
 */
'use strict';
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const BASE = process.env.BASE_URL || 'http://localhost:13581';
const FIXTURE = path.join(__dirname, 'test-fixtures', 'skaermkort-wms-url-1065.json');
const KEY = 'dummy key!/+1065()';
const MIN_TAP = 24;
// The tiles the fixture pins, z being the 512 px grid zoom (the {z} of the
// tile, map zoom - 1; Leaflet's coords.z is the map zoom): three layers over Copenhagen at the probe's
// zoom, a coarse tile, and the corner tiles of the world.
const CASES = [
  { id: 'dataforsyningen-skaermkort', layer: 'dtk_skaermkort', z: 13, x: 4381, y: 2564 },
  { id: 'dataforsyningen-skaermkort-graa', layer: 'dtk_skaermkort_graa', z: 13, x: 4381, y: 2564 },
  { id: 'dataforsyningen-skaermkort-daempet', layer: 'dtk_skaermkort_daempet', z: 13, x: 4381, y: 2564 },
  { id: 'dataforsyningen-skaermkort', layer: 'dtk_skaermkort', z: 5, x: 17, y: 10 },
  { id: 'dataforsyningen-skaermkort', layer: 'dtk_skaermkort', z: 0, x: 0, y: 0 },
  { id: 'dataforsyningen-skaermkort', layer: 'dtk_skaermkort', z: 1, x: 1, y: 1 },
];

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

(async () => {
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
  console.log(`\n=== #1065 Skærmkort URL parity and credit tap target against ${BASE} ===\n`);

  async function newCtx(viewport) {
    const ctx = await browser.newContext({ viewport, hasTouch: viewport.width < 700, isMobile: viewport.width < 700 });
    const rec = { errors: [] };
    await ctx.route(BASE + '/api/config/client', async (route) => {
      const response = await route.fetch();
      const config = await response.json();
      delete config.tiles;
      config.map = Object.assign({}, config.map, { tiles: { providers: { datafordeler: { enabled: true, apiKey: KEY } } } });
      await route.fulfill({ response, json: config });
    });
    await ctx.route(/^https?:\/\/(?!localhost|127\.0\.0\.1)/i, async (route) => {
      const url = route.request().url();
      if (url.indexOf('https://wms.datafordeler.dk/') === 0) { await route.fulfill({ status: 200, contentType: 'image/png', body: WMS_TILE }); return; }
      if (route.request().resourceType() !== 'image') { await route.abort(); return; }
      await route.fulfill({ status: 200, contentType: 'image/png', body: OTHER_TILE });
    });
    await ctx.addInitScript(() => {
      try { if (!sessionStorage.getItem('__e2e1065f')) { sessionStorage.setItem('__e2e1065f', '1'); localStorage.setItem('meshcore-theme', 'light'); } } catch (_) {}
    });
    const page = await ctx.newPage();
    page.on('console', m => { if (m.type() === 'error') rec.errors.push(m.text()); });
    page.on('pageerror', e => rec.errors.push(String(e)));
    return { ctx, page, rec };
  }
  async function gotoMap(page) {
    await page.goto(`${BASE}/#/map?lat=56.15&lon=10.2&zoom=12`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.leaflet-control-layers', { timeout: 20000 });
    await page.waitForFunction(() => window.MeshConfigReady !== undefined, null, { timeout: 10000 });
    await page.evaluate(() => window.MeshConfigReady).catch(() => {});
    await page.waitForTimeout(900);
  }
  async function selectBase(page, id) {
    await page.evaluate((tid) => {
      const input = document.querySelector('.leaflet-control-layers-base label[data-tile-id="' + tid + '"] input');
      if (!input) throw new Error('no base layer ' + tid);
      input.click();
    }, id);
    await page.waitForTimeout(1200);
  }

  // F2 — the browser's own URL, from real Leaflet and the real registry.
  await step('the Leaflet layer of each Skærmkort variant requests the fixture URLs', async () => {
    const { ctx, page } = await newCtx({ width: 1100, height: 720 });
    try {
      await gotoMap(page);
      const got = await page.evaluate(({ cases }) => {
        const div = document.createElement('div');
        div.style.cssText = 'position:fixed;left:0;top:0;width:600px;height:400px;visibility:hidden';
        document.body.appendChild(div);
        const map = L.map(div, { center: [56, 10], zoom: 6 });
        const out = cases.map((c) => {
          const layer = window.MC_createBaseLayer(window.MC_TILE_PROVIDERS[c.id]).addTo(map);
          const url = (() => { const pt = L.point(c.x, c.y); pt.z = c.z + 1; return layer.getTileUrl(pt); })();
          map.removeLayer(layer);
          return url;
        });
        map.remove(); div.remove();
        return out;
      }, { cases: CASES });
      const fixture = { apiKey: KEY, cases: CASES.map((c, i) => ({ layer: c.layer, z: c.z, x: c.x, y: c.y, url: got[i] })) };
      if (process.env.UPDATE_FIXTURE === '1') {
        fs.writeFileSync(FIXTURE, JSON.stringify(fixture, null, 2) + '\n');
        console.log('    fixture written: ' + FIXTURE);
      }
      const want = JSON.parse(fs.readFileSync(FIXTURE, 'utf8'));
      assert(want.apiKey === KEY, 'fixture key ' + want.apiKey);
      assert(JSON.stringify(want.cases) === JSON.stringify(fixture.cases),
        'the browser builds\n' + JSON.stringify(fixture.cases, null, 1) + '\nthe fixture holds\n' + JSON.stringify(want.cases, null, 1));
    } finally { await ctx.close(); }
  });

  // F5 — the credit links' tap boxes, as a finger hits them: from the centre
  // of each link, how far does elementFromPoint still land on the link, up
  // and down the column and along the row? Not the nominal rect: a padded
  // box that the next line's text wins is not a tap target.
  const hitBoxes = (page, barSel) => page.evaluate((sel) => {
    const bar = document.querySelector(sel);
    bar.scrollIntoView({ block: 'center', behavior: 'instant' });
    const run = (cx, cy, dx, dy) => {
      const on = (t) => { const e = document.elementFromPoint(cx + dx * t, cy + dy * t); return !!e && (e === a0 || a0.contains(e)); };
      let n = 0; while (n < 80 && on(n + 1)) n++; return n;
    };
    let a0 = null;
    const out = { barHeight: bar.getBoundingClientRect().height, links: [] };
    for (const a of bar.querySelectorAll('a')) {
      a0 = a;
      const r = Array.from(a.getClientRects()).sort((p, q) => q.width - p.width)[0];
      const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
      out.links.push({
        text: a.textContent, href: a.getAttribute('href'),
        h: run(cx, cy, 0, -1) + run(cx, cy, 0, 1) + 1,
        w: run(cx, cy, -1, 0) + run(cx, cy, 1, 0) + 1,
      });
    }
    return out;
  }, barSel);
  const assertTap = (s, what) => {
    assert(s.links.length >= 1, what + ': no links');
    for (const l of s.links) assert(l.w >= MIN_TAP && l.h >= MIN_TAP, `${what}: ${l.text} (${l.href}) is hit over ${l.w}x${l.h}`);
  };
  const BAR = '.leaflet-control-attribution';
  for (const vp of [{ width: 375, height: 560 }, { width: 360, height: 640 }]) {
    await step(`${vp.width}x${vp.height}: every Skærmkort credit link, the dataset link included, is hit over >= ${MIN_TAP}x${MIN_TAP}`, async () => {
      const { ctx, page, rec } = await newCtx(vp);
      try {
        await gotoMap(page);
        await selectBase(page, 'dataforsyningen-skaermkort');
        const s = await hitBoxes(page, BAR);
        assert(s.links.some(l => /skaermkortet/.test(l.href || '')), 'no dataset link: ' + JSON.stringify(s.links));
        assert(s.links.length >= 2, 'links: ' + JSON.stringify(s.links));
        assertTap(s, 'map credit');
        assert(rec.errors.length === 0, 'console errors: ' + rec.errors.join(' | '));
      } finally { await ctx.close(); }
    });
  }

  // The compact credit of an inset (#752) clips and scrolls: the hit area
  // lives inside it and is still a tap target, and nothing sticks out.
  const NODE_KEY = process.env.NODE_KEY || '988396af0ff369c2178a8c2a303661bf26193257136ed4452b6eadd9547011e9';
  for (const vp of [{ width: 375, height: 560 }, { width: 390, height: 844 }]) {
    await step(`${vp.width}x${vp.height}: the compact inset credit's links are hit over >= ${MIN_TAP}x${MIN_TAP}`, async () => {
      const { ctx, page } = await newCtx(vp);
      try {
        await ctx.route(BASE + '/api/config/client', async (route) => {
          const response = await route.fetch();
          const config = await response.json();
          delete config.tiles;
          config.map = Object.assign({}, config.map, { tiles: { providers: { esri: { enabled: true } } } });
          await route.fulfill({ response, json: config });
        });
        await page.addInitScript(() => { try { localStorage.setItem('mc-light-tile-provider', 'esri-imagery'); } catch (_) {} });
        await page.goto(`${BASE}/#/nodes/${NODE_KEY}`, { waitUntil: 'domcontentloaded' });
        await page.waitForSelector('#nodeFullMap .leaflet-control-attribution.mc-credit-compact, #nodeMap .leaflet-control-attribution.mc-credit-compact', { timeout: 20000 });
        const sel = '.leaflet-control-attribution.mc-credit-compact';
        const s = await hitBoxes(page, sel);
        assertTap(s, 'compact credit');
        const out = await page.evaluate((q) => {
          const ctl = document.querySelector(q), c = ctl.getBoundingClientRect();
          return Array.from(ctl.querySelectorAll('a')).map((a) => {
            const r = a.getBoundingClientRect();
            return { top: r.top >= c.top - 0.5, bottom: r.bottom <= c.bottom + 0.5 };
          });
        }, sel);
        assert(out.every(o => o.top && o.bottom), 'a link line sticks out of the compact credit: ' + JSON.stringify(out));
      } finally { await ctx.close(); }
    });
  }

  // Desktop: the bar is no taller than the same bar without the tap box.
  await step('desktop: the attribution bar is as tall as one line of text, the tap box does not grow it', async () => {
    const { ctx, page } = await newCtx({ width: 1100, height: 720 });
    try {
      await gotoMap(page);
      await selectBase(page, 'dataforsyningen-skaermkort');
      const withPad = await hitBoxes(page, BAR);
      const plain = await page.evaluate(() => {
        const st = document.createElement('style');
        st.textContent = '.leaflet-control-attribution a { position: static !important; z-index: auto !important; } .leaflet-control-attribution a::after { display: none !important; }';
        document.head.appendChild(st);
        return document.querySelector('.leaflet-control-attribution').getBoundingClientRect().height;
      });
      assert(Math.abs(withPad.barHeight - plain) <= 0.5, `bar ${withPad.barHeight} px, ${plain} px without the tap box`);
    } finally { await ctx.close(); }
  });

  await browser.close();
  console.log(`\n=== #1065 Skærmkort URL parity / tap target: ${passed} passed, ${failed} failed ===`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
