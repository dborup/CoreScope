/**
 * E2E (#1280): on a landscape phone, Live's feed no longer covers a map
 * popup.
 *
 * At 740x360 the feed (z-index 1000, over the map) takes x 12..292 of the
 * map and covered the left ~120 px of a monument popup: that part could
 * not be read or tapped. Placing the popup clear of it does not fit (the
 * control row and the legend fill the rest of the map's top and right),
 * so the feed is marked data-map-yield and MapChromeFit.yieldToPopups
 * hides it while an open popup overlaps it, until the popup closes.
 *
 * Same stubs as test-issue-1269-live-popup-phone-e2e.js: the `heritage`
 * client-config block is injected, GET /api/terrain/heritage answers five
 * zones, every third-party request is stubbed or refused.
 *
 * Asserts:
 *   1. Live at 740x360 and 640x360, touch, light and dark, a real tap on
 *      bare map: every point of a grid across the popup (left edge, right
 *      edge, top, middle, bottom) hits the popup; a real tap at its left
 *      edge lands on the popup; at 740x360 the feed was shown and overlaps
 *      the popup (the case under test; at 640x360 the feed is hidden by
 *      CSS, as before); a real tap on the close button closes the popup and
 *      the feed comes back where and as it was, and is hit again;
 *   2. Live at 375x560 (touch) and 1280x800 (mouse): nothing gives way,
 *      the feed (shown at 1280x800, beside the popup) stays as it was while
 *      the popup is open, and the 1280x800 popup is padded by GAP alone;
 *   3. no console errors.
 *
 * Usage:
 *   BASE_URL=http://localhost:13581 node test-issue-1280-live-landscape-feed-e2e.js
 */
'use strict';
const { chromium } = require('playwright');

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
// MapChromeFit's GAP (public/map-chrome-fit.js) and Leaflet's popup box.
const GAP = 8, POPUP_EXTRA_H = 48;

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
  console.log(`\n=== #1280 Live feed gives way to a map popup on a landscape phone against ${BASE} ===\n`);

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

  // The feed's box and how it shows, and whether anything is yielded.
  const feedState = (page) => page.evaluate(() => {
    const el = document.getElementById('liveFeed');
    const r = el.getBoundingClientRect(), cs = getComputedStyle(el);
    return {
      box: [r.left, r.top, r.width, r.height].map(Math.round).join(','),
      rect: { left: r.left, top: r.top, right: r.right, bottom: r.bottom },
      display: cs.display, visibility: cs.visibility, opacity: cs.opacity,
      yielded: document.querySelectorAll('[data-map-yielded]').length,
    };
  });
  const shown = (f) => f.display !== 'none' && f.visibility === 'visible' && f.opacity === '1' && f.rect.right > f.rect.left;
  const waitFeedSettled = (page) => page.waitForFunction(() => {
    const el = document.getElementById('liveFeed');
    return !el.hasAttribute('data-map-yielded') && (getComputedStyle(el).display === 'none' || getComputedStyle(el).opacity === '1');
  }, null, { timeout: 3000 });

  // Points across the popup box (the content wrapper): five columns from
  // the left edge to the right edge on three rows; each must hit the popup.
  const popupHits = (page) => page.evaluate(() => {
    const w = document.querySelector('.mc-heritage-popup .leaflet-popup-content-wrapper').getBoundingClientRect();
    const out = [];
    for (const fy of [0.15, 0.5, 0.85]) {
      for (const fx of [0, 0.25, 0.5, 0.75, 1]) {
        const x = Math.round(Math.min(Math.max(w.left + fx * w.width, w.left + 3), w.right - 3));
        const y = Math.round(w.top + fy * w.height);
        const t = document.elementFromPoint(x, y);
        const ok = !!t && !!t.closest('.mc-heritage-popup');
        out.push({ x, y, ok, at: ok ? '' : (t ? (t.id || String(t.className) || t.tagName).slice(0, 40) + (t.closest('#liveFeed') ? ' (in #liveFeed)' : '') : 'null') });
      }
    }
    return { box: { left: w.left, top: w.top, right: w.right, bottom: w.bottom }, points: out };
  });
  const overlap = (a, b) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;

  for (const vp of [{ width: 740, height: 360 }, { width: 640, height: 360 }]) {
    for (const theme of ['light', 'dark']) {
      await step(`Live ${vp.width}x${vp.height} ${theme}, touch: the whole popup is visible and tappable; closing it brings the feed back`, async () => {
        const { ctx, page, rec } = await newCtx({ viewport: vp, touch: true, theme });
        try {
          await openPage(page, '#/live');
          const before = await feedState(page);
          assert(before.yielded === 0, 'something yielded before any popup');
          if (vp.width > 640) assert(shown(before), 'feed not shown before the popup: ' + JSON.stringify(before));
          else assert(before.display === 'none', 'feed shown at ' + vp.width + 'px: ' + JSON.stringify(before));
          await openPopup(page, true);
          assert(await page.evaluate(() => document.documentElement.getAttribute('data-theme')) === theme, 'theme');
          const h = await popupHits(page);
          if (vp.width > 640) {
            assert(overlap(before.rect, h.box), `the popup ${JSON.stringify(h.box)} is clear of the feed ${JSON.stringify(before.rect)}: the covered case went untested`);
          }
          const missed = h.points.filter(p => !p.ok);
          assert(missed.length === 0, 'popup covered at ' + JSON.stringify(missed));
          // A real tap at the popup's left edge lands on the popup: it stays open.
          const left = h.points[5];
          await page.touchscreen.tap(left.x, left.y);
          await page.waitForTimeout(250);
          assert(await page.$('.mc-heritage-popup') !== null, 'a tap at the popup\'s left edge closed it');
          const c = await page.$eval(CLOSE, el => {
            const r = el.getBoundingClientRect(), x = r.x + r.width / 2, y = r.y + r.height / 2, t = document.elementFromPoint(x, y);
            return { x, y, hit: !!t && el.contains(t) };
          });
          assert(c.hit, 'close button covered');
          await page.touchscreen.tap(c.x, c.y);
          await page.waitForFunction(() => !document.querySelector('.mc-heritage-popup'), null, { timeout: 3000 });
          await waitFeedSettled(page);
          const after = await feedState(page);
          assert(after.yielded === 0, 'still yielded after close');
          assert(after.box === before.box && after.display === before.display && after.visibility === before.visibility && after.opacity === before.opacity,
            'feed not restored:\n  before ' + JSON.stringify(before) + '\n  after  ' + JSON.stringify(after));
          if (vp.width > 640) {
            const hit = await page.evaluate((r) => {
              const t = document.elementFromPoint((r.left + r.right) / 2, (r.top + r.bottom) / 2);
              return !!t && !!t.closest('#liveFeed');
            }, after.rect);
            assert(hit, 'the restored feed is not hit at its centre');
          }
          assert(!(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)), 'horizontal page scroll');
          assert(rec.consoleErrors.length === 0, 'console errors: ' + rec.consoleErrors.join(' | '));
        } finally { await ctx.close(); }
      });
    }
  }

  // Portrait and desktop: nothing gives way; the desktop feed (beside the
  // popup in the middle) stays shown and the popup is padded by GAP alone.
  for (const o of [{ vp: { width: 375, height: 560 }, touch: true }, { vp: { width: 1280, height: 800 }, touch: false }]) {
    await step(`Live ${o.vp.width}x${o.vp.height} ${o.touch ? 'touch' : 'mouse'}: nothing gives way; the feed is as it was`, async () => {
      const { ctx, page, rec } = await newCtx({ viewport: o.vp, touch: o.touch });
      try {
        await openPage(page, '#/live');
        const before = await feedState(page);
        await openPopup(page, o.touch);
        const during = await feedState(page);
        assert(during.yielded === 0, 'something yielded: ' + JSON.stringify(during));
        assert(JSON.stringify(during) === JSON.stringify(before), 'feed changed:\n  before ' + JSON.stringify(before) + '\n  during ' + JSON.stringify(during));
        const h = await popupHits(page);
        if (!o.touch) {
          assert(shown(before), 'desktop feed not shown: ' + JSON.stringify(before));
          assert(!overlap(before.rect, h.box), 'the desktop popup overlaps the feed: the unchanged case is not the one tested');
          const m = await page.evaluate((content) => {
            const el = document.querySelector(content);
            return { mapH: document.querySelector('.leaflet-container').getBoundingClientRect().height, box: el.clientHeight, scrollH: el.scrollHeight };
          }, CONTENT);
          const room = Math.floor(m.mapH - 2 * GAP - POPUP_EXTRA_H);
          assert(Math.abs(m.box - Math.min(room, m.scrollH)) <= 1, `popup box ${m.box}px, expected min(${room}, ${m.scrollH})`);
        } else {
          assert(before.display === 'none', 'portrait feed shown: ' + JSON.stringify(before));
        }
        const missed = h.points.filter(p => !p.ok);
        assert(missed.length === 0, 'popup covered at ' + JSON.stringify(missed));
        assert(rec.consoleErrors.length === 0, 'console errors: ' + rec.consoleErrors.join(' | '));
      } finally { await ctx.close(); }
    });
  }

  await browser.close();
  console.log(`\n${passed} passed, ${failed} failed\n`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
