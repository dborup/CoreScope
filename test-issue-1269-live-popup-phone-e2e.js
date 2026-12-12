/**
 * E2E (#1269): on a phone, Live's map popups get a usable height.
 *
 * Live stacks four controls on the right of its map (zoom, layers,
 * fullscreen, controls). MapChromeFit took them one by one, so on a phone
 * the upper ones padded a popup from above and the lowest one from below,
 * and a monument popup with five zones scrolled through a 96 px window
 * (more than 15 short swipes to read it). They now count as one column, a
 * wall beside the popup, and the popup stops below Live's header, which is
 * drawn over the map (data-map-chrome).
 *
 * /api/config/client is intercepted and given the `heritage` block the Go
 * server sends while map.heritage.enabled is true; GET /api/terrain/heritage
 * is answered with five overlapping zones in the server's shape (as in
 * test-issue-1033-monument-zones-e2e.js); every third-party request is
 * stubbed or refused.
 *
 * Asserts:
 *   1. Live at 375x560 and 360x640, touch, light and dark, from a cold
 *      start with a real tap on bare map: the popup's scroll box is at
 *      least 40 % of the viewport's height; the popup lies below the
 *      header and above the VCR bar; the close button is hit by itself;
 *      every zone lies whole inside the scroll box, uncovered, within at
 *      most 3 real finger swipes of two thirds of the box each; a tap on
 *      the close button closes it and Live's chrome (header, VCR bar, the
 *      control column, the feed) is where and as it was before;
 *   2. Map at 375x560 and 360x640 is unchanged: its popup box is the room
 *      between the zoom/layers column and the credit, as before;
 *   3. Map at 1280x800 (mouse): the popup in the middle is padded by
 *      nothing but GAP, as before (Live's popup there ends above its VCR
 *      bar since #1273: test-issue-1273-live-vcr-chrome-e2e.js);
 *   4. no console errors.
 *
 * Usage:
 *   BASE_URL=http://localhost:13581 node test-issue-1269-live-popup-phone-e2e.js
 */
'use strict';
const { chromium } = require('playwright');
const { touchSwipe, TOUCH_SLOP_PX } = require('./tests/e2e-touch-swipe');

const BASE = process.env.BASE_URL || 'http://localhost:13581';
const INFO_PATH = '/api/terrain/heritage';
const HERITAGE_BLOCK = {
  enabled: true, url: 'https://www.kulturarv.dk/ffgeoserver/public/wms',
  layers: 'fundogfortidsminder_areal_beskyttelse,fundogfortidsminder_punkt_fredet',
  minZoom: 12, maxZoom: 19, bounds: [[54.4646, 8.0899], [57.7289, 15.5689]],
  attribution: '© Slots- og Kulturstyrelsen',
};
const LABEL = '.leaflet-control-layers-overlays label[data-overlay-id="heritage-monuments"]';
const DK = { lat: 55.756, lon: 9.42, zoom: 13 };
const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==', 'base64');
// MapChromeFit's constants (public/map-chrome-fit.js).
const GAP = 8, POPUP_EXTRA_H = 48;
const MAX_SWIPES = 3;
const MIN_FRACTION = 0.4;

// Five overlapping zones of neighbouring monuments, as the server ranks
// them. Synthetic names and numbers.
const ZONES = [
  { type: 'Rundhøj', dating: 'Oldtid', status: 'Fredet', protectionNumber: '3624:15', systemNumber: '190001', distanceM: 0, insideZone: true },
  { type: 'Langdysse', dating: 'Yngre stenalder', status: 'Fredet', protectionNumber: '3624:16', systemNumber: '190002', distanceM: 0, insideZone: true },
  { type: 'Gravhøj', dating: 'Bronzealder', status: 'Fredet', protectionNumber: '3624:17', systemNumber: '190003', distanceM: 0, insideZone: true },
  { type: 'Voldsted', dating: 'Middelalder', status: 'Fredet', systemNumber: '190004', distanceM: 18, insideZone: false },
  { type: 'Skibssætning', dating: 'Vikingetid', status: 'Fredet', protectionNumber: '3624:19', systemNumber: '190005', distanceM: 37, insideZone: false },
];
const ANSWER = { radiusM: 100, count: 5, truncated: false, attribution: '© Slots- og Kulturstyrelsen', nearest: ZONES[0], zones: ZONES };

const CONTENT = '.mc-heritage-popup .leaflet-popup-content';
const CLOSE = '.mc-heritage-popup .leaflet-popup-close-button';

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
  console.log(`\n=== #1269 Live map popups on phones against ${BASE} ===\n`);

  async function newCtx(o) {
    const ctx = await browser.newContext({ viewport: o.viewport, hasTouch: !!o.touch, isMobile: !!o.touch });
    const rec = { consoleErrors: [] };
    await ctx.route(BASE + '/api/config/client', async (route) => {
      const response = await route.fetch();
      const config = await response.json();
      config.heritage = HERITAGE_BLOCK;
      delete config.dhm;
      await route.fulfill({ response, json: config });
    });
    await ctx.route(url => new URL(url).pathname === INFO_PATH, route =>
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(ANSWER) }).catch(() => {}));
    await ctx.route(/^https?:\/\/(?!localhost|127\.0\.0\.1)/i, async (route) => {
      if (route.request().resourceType() === 'image') { await route.fulfill({ status: 200, contentType: 'image/png', body: PNG_1X1 }); return; }
      await route.abort();
    });
    // Registered last, so it runs first: the agency's host never sees a request.
    await ctx.route(/^https?:\/\/www\.kulturarv\.dk\//i, route =>
      route.fulfill({ status: 200, contentType: 'image/png', headers: { 'Access-Control-Allow-Origin': '*' }, body: PNG_1X1 }));
    await ctx.addInitScript((theme) => {
      try {
        localStorage.setItem('meshcore-theme', theme);
        // The cold-start gesture tips are their own E2E (#1065).
        ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh']
          .forEach((k) => localStorage.setItem('meshcore-gesture-hints-' + k, 'seen'));
      } catch (_) {}
    }, o.theme || 'light');
    const page = await ctx.newPage();
    page.on('console', m => { if (m.type() === 'error') rec.consoleErrors.push(m.text()); });
    page.on('pageerror', e => rec.consoleErrors.push(String(e)));
    return { ctx, page, rec };
  }

  // Opens the page with the monument overlay on, then taps (or clicks)
  // bare map below the centre and waits until the popup has stopped moving
  // (Leaflet's auto-pan).
  async function openPage(page, hash) {
    await page.goto(`${BASE}/${hash}?heritage=1&lat=${DK.lat}&lon=${DK.lon}&zoom=${DK.zoom}`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector(LABEL, { state: 'attached', timeout: 20000 });
    await page.waitForFunction(() => window.MeshConfigReady !== undefined, null, { timeout: 10000 });
    await page.evaluate(() => window.MeshConfigReady).catch(() => {});
    await page.waitForTimeout(900);
    const on = await page.$eval(LABEL + ' input[type="checkbox"]', el => el.checked);
    assert(on, 'heritage overlay not on from ?heritage=1');
  }
  async function openPopup(page, tap) {
    const p = await page.$eval('.leaflet-container', (el) => {
      const r = el.getBoundingClientRect();
      const x = r.x + r.width / 2, y = r.y + r.height / 2 + 60;
      const t = document.elementFromPoint(x, y);
      return { x, y, ok: !!t && !!t.closest('.leaflet-container') && !t.closest('.leaflet-interactive, .leaflet-control, .leaflet-popup') };
    });
    assert(p.ok, 'the tap point is not bare map');
    if (tap) await page.touchscreen.tap(p.x, p.y); else await page.mouse.click(p.x, p.y);
    await page.waitForSelector('.mc-heritage-popup .mc-heritage-zone', { timeout: 5000 });
    await page.evaluate(() => { window.__popLast = null; });
    await page.waitForFunction(() => {
      const w = document.querySelector('.mc-heritage-popup .leaflet-popup-content-wrapper');
      if (!w) return false;
      const r = w.getBoundingClientRect(), now = [r.left, r.top, r.width, r.height].map(Math.round).join(',');
      const same = window.__popLast === now;
      window.__popLast = now;
      return same;
    }, null, { polling: 300, timeout: 5000 });
  }

  // Live's chrome over its map: where each piece is and whether it shows.
  const liveChrome = (page) => page.evaluate(() => {
    const sels = ['#liveHeader', '#vcrBar', '#liveFeed', '#liveMap .leaflet-control-zoom', '#liveMap .leaflet-control-layers',
      '#liveFullscreenToggle', '#liveControlsToggle'];
    const out = {};
    for (const s of sels) {
      const el = document.querySelector(s);
      if (!el) { out[s] = null; continue; }
      const r = el.getBoundingClientRect(), cs = getComputedStyle(el);
      out[s] = [r.left, r.top, r.width, r.height].map(Math.round).join(',') + ' ' + cs.display + ' ' + cs.visibility + ' ' + cs.opacity;
    }
    return out;
  });

  const geometry = (page) => page.evaluate(({ content, close }) => {
    const rect = (el) => { if (!el) return null; const r = el.getBoundingClientRect(); return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, w: r.width, h: r.height }; };
    const c = document.querySelector(content);
    const cl = document.querySelector(close);
    const cr = rect(cl);
    const hit = cr ? document.elementFromPoint(cr.left + cr.w / 2, cr.top + cr.h / 2) : null;
    return {
      box: c.clientHeight, scrollH: c.scrollHeight, innerH: innerHeight,
      wrapper: rect(document.querySelector('.mc-heritage-popup .leaflet-popup-content-wrapper')),
      header: rect(document.getElementById('liveHeader')), vcr: rect(document.getElementById('vcrBar')),
      close: cr, closeHit: !!hit && cl.contains(hit),
      theme: document.documentElement.getAttribute('data-theme'),
    };
  }, { content: CONTENT, close: CLOSE });

  // Which zones lie whole inside the scroll box, on screen, and are hit by
  // a tap at their left middle.
  const zonesInBox = (page) => page.evaluate((content) => {
    const b = document.querySelector(content).getBoundingClientRect();
    return Array.from(document.querySelectorAll('.mc-heritage-popup .mc-heritage-zone')).map((li) => {
      const r = li.getBoundingClientRect();
      const inside = r.height > 0 && r.top >= b.top - 1 && r.bottom <= b.bottom + 1 && r.top >= 0 && r.bottom <= innerHeight;
      if (!inside) return false;
      const t = document.elementFromPoint(r.left + 12, r.top + r.height / 2);
      return !!t && li.contains(t);
    });
  }, CONTENT);

  // Real finger swipes of two thirds of the box down the popup, from its
  // top, until every zone has lain whole inside the box: the swipes each
  // zone took (Infinity for a zone never reached).
  async function swipesPerZone(page) {
    await page.$eval(CONTENT, el => { el.scrollTop = 0; });
    const reached = (await zonesInBox(page)).map(ok => (ok ? 0 : Infinity));
    const cdp = await page.context().newCDPSession(page);
    try {
      for (let n = 1; n <= MAX_SWIPES && reached.some(v => v === Infinity); n++) {
        const b = await page.locator(CONTENT).boundingBox();
        const dist = Math.round(b.height * 2 / 3), travel = dist + TOUCH_SLOP_PX;
        const at = { x: Math.round(b.x + b.width / 2), y: Math.round(b.y + b.height / 2 + travel / 2) };
        await touchSwipe(page, cdp, at, dist, { steps: 10, scrollers: [CONTENT], maxSwipes: 1 });
        (await zonesInBox(page)).forEach((ok, i) => { if (ok && reached[i] === Infinity) reached[i] = n; });
      }
    } finally { await cdp.detach(); }
    return reached;
  }

  const PHONES = [{ width: 375, height: 560 }, { width: 360, height: 640 }];

  for (const vp of PHONES) {
    for (const theme of ['light', 'dark']) {
      await step(`Live ${vp.width}x${vp.height} ${theme}, touch: the popup is usable and closing it restores Live's chrome`, async () => {
        const { ctx, page, rec } = await newCtx({ viewport: vp, touch: true, theme });
        try {
          await openPage(page, '#/live');
          const before = await liveChrome(page);
          await openPopup(page, true);
          const g = await geometry(page);
          assert(g.theme === theme, 'theme ' + g.theme);
          assert(g.scrollH > g.box, 'five zones fit without scrolling (' + g.scrollH + ' <= ' + g.box + '): the swipe path went untested');
          assert(g.box >= Math.floor(MIN_FRACTION * g.innerH), `scroll box ${g.box}px < ${MIN_FRACTION * 100} % of ${g.innerH}px`);
          assert(g.wrapper.top >= g.header.bottom, `popup top ${g.wrapper.top} under the header (bottom ${g.header.bottom})`);
          assert(g.wrapper.bottom <= g.vcr.top, `popup bottom ${g.wrapper.bottom} under the VCR bar (top ${g.vcr.top})`);
          assert(g.close.w >= 44 && g.close.h >= 44 && g.closeHit, 'close button covered or small: ' + JSON.stringify(g.close) + ' hit ' + g.closeHit);
          const reached = await swipesPerZone(page);
          assert(reached.length === ZONES.length, 'zones listed ' + reached.length);
          assert(reached.every(n => n <= MAX_SWIPES), `swipes per zone ${JSON.stringify(reached.map(n => (n === Infinity ? 'never' : n)))} with a ${g.box}px box`);
          const c = await page.$eval(CLOSE, el => { const r = el.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; });
          await page.touchscreen.tap(c.x, c.y);
          await page.waitForFunction(() => !document.querySelector('.mc-heritage-popup'), null, { timeout: 3000 });
          await page.waitForTimeout(300);
          const after = await liveChrome(page);
          assert(JSON.stringify(after) === JSON.stringify(before), 'Live chrome changed:\n  before ' + JSON.stringify(before) + '\n  after  ' + JSON.stringify(after));
          assert(!(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)), 'horizontal page scroll');
          assert(rec.consoleErrors.length === 0, 'console errors: ' + rec.consoleErrors.join(' | '));
        } finally { await ctx.close(); }
      });
    }
  }

  // Map, unchanged: the popup takes the room between the zoom/layers
  // column (top left) and the credit, measured on the page.
  for (const vp of PHONES) {
    await step(`Map ${vp.width}x${vp.height} touch: the popup box is the room below the zoom/layers column, as before`, async () => {
      const { ctx, page, rec } = await newCtx({ viewport: vp, touch: true });
      try {
        await openPage(page, '#/map');
        await openPopup(page, true);
        const m = await page.evaluate((content) => {
          const map = document.querySelector('#leaflet-map, .leaflet-container').getBoundingClientRect();
          const b = (s) => document.querySelector(s).getBoundingClientRect();
          return {
            mapH: map.height, column: b('.leaflet-control-layers').bottom - map.top,
            credit: b('.leaflet-control-attribution').top - map.top,
            box: document.querySelector(content).clientHeight, scrollH: document.querySelector(content).scrollHeight,
          };
        }, CONTENT);
        const room = Math.floor(m.mapH - (m.column + GAP) - (m.mapH - m.credit + GAP) - POPUP_EXTRA_H);
        assert(m.scrollH > room, 'content fits the room; the cap went untested');
        assert(Math.abs(m.box - room) <= 1, `Map popup box ${m.box}px, the room below the column is ${room}px (${JSON.stringify(m)})`);
        assert(rec.consoleErrors.length === 0, 'console errors: ' + rec.consoleErrors.join(' | '));
      } finally { await ctx.close(); }
    });
  }

  // Desktop Map, unchanged: a popup in the middle of the map is padded by
  // GAP alone, top and bottom. (Live's VCR bar pads it from below since
  // #1273; test-issue-1273-live-vcr-chrome-e2e.js.)
  for (const pg of [{ name: 'Map', hash: '#/map' }]) {
    await step(`${pg.name} 1280x800: the popup in the middle is padded by GAP alone, as before`, async () => {
      const { ctx, page, rec } = await newCtx({ viewport: { width: 1280, height: 800 } });
      try {
        await openPage(page, pg.hash);
        await openPopup(page, false);
        const m = await page.evaluate((content) => {
          const c = document.querySelector(content);
          return { mapH: document.querySelector('.leaflet-container').getBoundingClientRect().height, box: c.clientHeight, scrollH: c.scrollHeight };
        }, CONTENT);
        const room = Math.floor(m.mapH - 2 * GAP - POPUP_EXTRA_H);
        assert(Math.abs(m.box - Math.min(room, m.scrollH)) <= 1, `${pg.name} popup box ${m.box}px, expected min(${room}, ${m.scrollH})`);
        assert(rec.consoleErrors.length === 0, 'console errors: ' + rec.consoleErrors.join(' | '));
      } finally { await ctx.close(); }
    });
  }

  await browser.close();
  console.log(`\n${passed} passed, ${failed} failed\n`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
