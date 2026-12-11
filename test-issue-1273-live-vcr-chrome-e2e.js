/**
 * E2E (#1273): on Live a map popup never lies under the VCR bar.
 *
 * Live's VCR bar is drawn over the bottom of its map. MapChromeFit did not
 * count it as chrome, so at 1280x800 a monument popup with five zones got
 * a 736 px scroll box whose wrapper reached below the bar's top edge: the
 * last zone, scrolled to, lay under the bar, and a click there landed on
 * #vcrBar. The same happened on landscape phones.
 *
 * One rule, in the shared MapChromeFit:
 *   - on a taller screen the bar is data-map-chrome: the popup is padded
 *     above it, like Live's header (#1269);
 *   - on a short landscape screen (MapChromeFit.SHORT_SCREEN) padding it
 *     would leave less than one zone of room (115 px at 568x320), so there
 *     the bar and the map credit on top of it are data-map-yield: they take
 *     no room from the popup and give way (hidden, not hit-testable) while
 *     an open popup overlaps them, and come back when the popup closes.
 *
 * Setup as in test-issue-1269-live-popup-phone-e2e.js: /api/config/client
 * gets the `heritage` block, GET /api/terrain/heritage answers five
 * overlapping zones, every third-party request is stubbed or refused.
 *
 * Asserts:
 *   A. Live at 1280x800 and 1440x900, mouse, light and dark:
 *      1. the bar does not give way, and the popup wrapper ends above its
 *         top edge and starts below the top nav (the map runs under the
 *         nav there, and the close button used to sit under it);
 *      2. the scroll box is the room between GAP below the top nav and GAP
 *         above the VCR bar (or the content's height, when that is smaller);
 *      3. every zone lies whole inside the scroll box, at its top or once
 *         scrolled to its end with the mouse wheel (the last zone there), and
 *         a hit test at its left middle and just above its bottom edge lands
 *         on the zone, never on #vcrBar; the close button is hit.
 *   B. Live at 568x320, 640x360 and 740x360, touch, light and dark, a real
 *      tap on bare map:
 *      1. the scroll box is at least as tall as the tallest zone;
 *      2. the bar gives way (hidden, not hit-testable) while the popup
 *         overlaps it, and so does the map credit on top of it when the
 *         popup overlaps that too (a fitted popup has its own credit line);
 *      3. every zone, scrolled to the top of the box, lies whole inside it
 *         and is hit at its left, middle and right and just above its
 *         bottom edge; scrolled to the end, a grid over the whole popup
 *         (down to 3 px above its bottom edge) hits the popup;
 *      4. the close button is hit, and a real tap on it brings the bar
 *         back, hit-testable where it was, and the credit with it.
 *      At 740x360 Live's feed covers the popup's left part; that is #1280,
 *      so points inside the feed are not counted there.
 *   C. no console errors.
 * Portrait phones (375x560, 360x640) and Map stay covered by the #1269
 * suite: the popup ends above the credit there, so nothing gives way.
 *
 * Usage:
 *   BASE_URL=http://localhost:13581 node test-issue-1273-live-vcr-chrome-e2e.js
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
// MapChromeFit's constants (public/map-chrome-fit.js).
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
const WRAPPER = '.mc-heritage-popup .leaflet-popup-content-wrapper';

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
  console.log(`\n=== #1273 Live popups never lie under the VCR bar against ${BASE} ===\n`);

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
    }, o.theme);
    const page = await ctx.newPage();
    page.on('console', m => { if (m.type() === 'error') rec.consoleErrors.push(m.text()); });
    page.on('pageerror', e => rec.consoleErrors.push(String(e)));
    return { ctx, page, rec };
  }

  // Opens Live with the monument overlay on, clicks (or taps) bare map
  // below the centre and waits until the popup has settled: its zones are
  // in, the map is not panning (Leaflet's auto-pan), the wrapper lies
  // inside the map, and its box is the same on three polls 150 ms apart.
  async function openPopup(page, tap) {
    await page.goto(`${BASE}/#/live?heritage=1&lat=${DK.lat}&lon=${DK.lon}&zoom=${DK.zoom}`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector(LABEL, { state: 'attached', timeout: 20000 });
    await page.waitForFunction(() => window.MeshConfigReady !== undefined, null, { timeout: 10000 });
    await page.evaluate(() => window.MeshConfigReady).catch(() => {});
    await page.waitForTimeout(900);
    assert(await page.$eval(LABEL + ' input[type="checkbox"]', el => el.checked), 'heritage overlay not on from ?heritage=1');
    const p = await page.$eval('.leaflet-container', (el) => {
      const r = el.getBoundingClientRect();
      const x = r.x + r.width / 2, y = r.y + r.height / 2 + Math.min(60, r.height / 8);
      const t = document.elementFromPoint(x, y);
      return { x, y, ok: !!t && !!t.closest('.leaflet-container') && !t.closest('.leaflet-interactive, .leaflet-control, .leaflet-popup') };
    });
    assert(p.ok, 'the click point is not bare map');
    if (tap) await page.touchscreen.tap(p.x, p.y); else await page.mouse.click(p.x, p.y);
    await page.waitForSelector('.mc-heritage-popup .mc-heritage-zone', { timeout: 5000 });
    await page.evaluate(() => { window.__popSeen = []; });
    await page.waitForFunction((sel) => {
      const map = window._liveGetMap && window._liveGetMap();
      const w = document.querySelector(sel);
      if (!map || !w) return false;
      if (map._panAnim && map._panAnim._inProgress) { window.__popSeen = []; return false; }
      const r = w.getBoundingClientRect(), m = map.getContainer().getBoundingClientRect();
      if (r.top < m.top - 1 || r.bottom > m.bottom + 1 || r.left < m.left - 1 || r.right > m.right + 1) { window.__popSeen = []; return false; }
      const now = [r.left, r.top, r.width, r.height].map(Math.round).join(',');
      const seen = window.__popSeen;
      if (seen.length && seen[seen.length - 1] !== now) seen.length = 0;
      seen.push(now);
      return seen.length >= 3;
    }, WRAPPER, { polling: 150, timeout: 8000 });
  }

  // Whether a hit test at the middle of the popup's close button lands on it.
  const closeHit = (page) => page.$eval('.mc-heritage-popup .leaflet-popup-close-button', (el) => {
    const r = el.getBoundingClientRect(), t = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return !!t && el.contains(t);
  });

  // Scrolls the popup to its end with the mouse wheel over it.
  async function wheelToEnd(page) {
    const b = await page.locator(CONTENT).boundingBox();
    await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2);
    for (let i = 0; i < 20; i++) {
      const done = await page.$eval(CONTENT, el => el.scrollTop + el.clientHeight >= el.scrollHeight - 1);
      if (done) return;
      await page.mouse.wheel(0, 200);
      await page.waitForTimeout(80);
    }
    throw new Error('the popup did not scroll to its end');
  }

  // Per zone: 'ok' when it lies whole inside the scroll box and a hit test
  // at its left middle and just above its bottom edge lands on it, else
  // why not (for a hit on the VCR bar, '#vcrBar').
  const zoneHits = (page) => page.evaluate((content) => {
    const b = document.querySelector(content).getBoundingClientRect();
    return Array.from(document.querySelectorAll('.mc-heritage-popup .mc-heritage-zone')).map((li) => {
      const r = li.getBoundingClientRect();
      if (!(r.height > 0 && r.top >= b.top - 1 && r.bottom <= b.bottom + 1)) return 'outside the box';
      for (const y of [r.top + r.height / 2, r.bottom - 2]) {
        const t = document.elementFromPoint(r.left + 12, y);
        if (!t || !li.contains(t)) return `hit at y=${Math.round(y)} lands on ${t ? (t.id || t.className || t.tagName) : 'nothing'}${t && t.closest('#vcrBar') ? ' (#vcrBar)' : ''}`;
      }
      return 'ok';
    });
  }, CONTENT);

  for (const vp of [{ width: 1280, height: 800 }, { width: 1440, height: 900 }]) {
    for (const theme of ['light', 'dark']) {
      await step(`Live ${vp.width}x${vp.height} ${theme}, mouse: the popup ends above the VCR bar and every zone is clickable`, async () => {
        const { ctx, page, rec } = await newCtx({ viewport: vp, theme });
        try {
          await openPopup(page);
          const g = await page.evaluate(({ content, wrapper }) => {
            const map = document.querySelector('#liveMap').getBoundingClientRect();
            const c = document.querySelector(content);
            return {
              theme: document.documentElement.getAttribute('data-theme'),
              mapTop: map.top, mapH: map.height,
              vcrTop: document.getElementById('vcrBar').getBoundingClientRect().top,
              navBottom: document.querySelector('.top-nav').getBoundingClientRect().bottom,
              wrapperTop: document.querySelector(wrapper).getBoundingClientRect().top,
              yielded: document.getElementById('vcrBar').hasAttribute('data-map-yielded'),
              wrapperBottom: document.querySelector(wrapper).getBoundingClientRect().bottom,
              box: c.clientHeight, scrollH: c.scrollHeight,
            };
          }, { content: CONTENT, wrapper: WRAPPER });
          assert(g.theme === theme, 'theme ' + g.theme);
          assert(!g.yielded, 'the VCR bar gave way on a desktop screen');
          assert(g.vcrTop < g.mapTop + g.mapH, `the VCR bar (top ${g.vcrTop}) does not lie over the map (bottom ${g.mapTop + g.mapH}): nothing to test`);
          assert(g.wrapperBottom <= g.vcrTop, `popup bottom ${g.wrapperBottom} under the VCR bar (top ${g.vcrTop})`);
          assert(g.wrapperTop >= g.navBottom, `popup top ${g.wrapperTop} under the top nav (bottom ${g.navBottom})`);
          const room = Math.floor(g.vcrTop - Math.max(g.mapTop, g.navBottom) - 2 * GAP - POPUP_EXTRA_H);
          assert(Math.abs(g.box - Math.min(room, g.scrollH)) <= 1, `scroll box ${g.box}px, expected min(${room}, ${g.scrollH}) (${JSON.stringify(g)})`);
          const top = await zoneHits(page);
          if (g.scrollH > g.box) await wheelToEnd(page);
          const end = await zoneHits(page);
          assert(end.length === ZONES.length, 'zones listed ' + end.length);
          assert(end[end.length - 1] === 'ok', 'scrolled to the end, the last zone: ' + end[end.length - 1]);
          assert(end.every((z, i) => z === 'ok' || top[i] === 'ok'), 'zones at the top ' + JSON.stringify(top) + ', at the end ' + JSON.stringify(end));
          assert(await closeHit(page), 'the close button is covered');
          assert(rec.consoleErrors.length === 0, 'console errors: ' + rec.consoleErrors.join(' | '));
        } finally { await ctx.close(); }
      });
    }
  }

  // The VCR bar's state: attribute, how it shows, and whether a hit test
  // at its middle lands in it.
  const barState = (page, sel = '#vcrBar') => page.evaluate((sel) => {
    const el = document.querySelector(sel), r = el.getBoundingClientRect(), cs = getComputedStyle(el);
    const t = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return {
      rect: { left: r.left, top: r.top, right: r.right, bottom: r.bottom },
      yielded: el.hasAttribute('data-map-yielded'), visibility: cs.visibility,
      hit: !!t && el.contains(t),
    };
  }, sel);
  const CREDIT = '#liveMap .leaflet-control-attribution';

  // Per zone, scrolled to the top of the box: 'ok' when it lies whole
  // inside the box and hit tests at its left, middle and right (half way
  // down) and 2 px above its bottom edge land on it, else why not. Points
  // inside `skip` (a viewport rectangle) are not counted.
  const zonesScrolled = (page, skip) => page.evaluate(({ content, skip }) => {
    const c = document.querySelector(content);
    const out = [];
    const zones = Array.from(document.querySelectorAll('.mc-heritage-popup .mc-heritage-zone'));
    for (const li of zones) {
      c.scrollTop = 0;
      c.scrollTop = li.getBoundingClientRect().top - c.getBoundingClientRect().top;
      const b = c.getBoundingClientRect(), r = li.getBoundingClientRect();
      if (!(r.height > 0 && r.top >= b.top - 1 && r.bottom <= b.bottom + 1)) { out.push(`not whole: zone ${Math.round(r.top)}-${Math.round(r.bottom)}, box ${Math.round(b.top)}-${Math.round(b.bottom)}`); continue; }
      let why = 'ok';
      for (const [x, y] of [[r.left + 12, r.top + r.height / 2], [(r.left + r.right) / 2, r.top + r.height / 2], [r.right - 12, r.top + r.height / 2], [r.left + 12, r.bottom - 2], [r.right - 12, r.bottom - 2]]) {
        if (skip && x >= skip.left && x <= skip.right && y >= skip.top && y <= skip.bottom) continue;
        const t = document.elementFromPoint(x, y);
        if (!t || !li.contains(t)) { why = `hit at ${Math.round(x)},${Math.round(y)} lands on ${t ? (t.id || String(t.className) || t.tagName).slice(0, 40) : 'nothing'}${t && t.closest('#vcrBar') ? ' (#vcrBar)' : ''}`; break; }
      }
      out.push(why);
    }
    c.scrollTop = c.scrollHeight;
    return out;
  }, { content: CONTENT, skip });

  // Scrolled to its end: a grid over the whole popup wrapper, five columns
  // on rows from 5 % down to 3 px above its bottom edge; the points that
  // miss the popup (not counting those inside `skip`).
  const popupMisses = (page, skip) => page.evaluate(({ content, wrapper, skip }) => {
    const c = document.querySelector(content);
    c.scrollTop = c.scrollHeight;
    const w = document.querySelector(wrapper).getBoundingClientRect(), out = [];
    for (const y of [w.top + 0.05 * w.height, w.top + 0.5 * w.height, w.top + 0.85 * w.height, w.bottom - 10, w.bottom - 3]) {
      for (const fx of [0, 0.25, 0.5, 0.75, 1]) {
        const x = Math.min(Math.max(w.left + fx * w.width, w.left + 3), w.right - 3);
        if (skip && x >= skip.left && x <= skip.right && y >= skip.top && y <= skip.bottom) continue;
        const t = document.elementFromPoint(x, y);
        if (!t || !t.closest('.mc-heritage-popup')) out.push(`${Math.round(x)},${Math.round(y)}: ${t ? (t.id || String(t.className) || t.tagName).slice(0, 40) : 'nothing'}${t && t.closest('#vcrBar') ? ' (#vcrBar)' : ''}`);
      }
    }
    return out;
  }, { content: CONTENT, wrapper: WRAPPER, skip });

  for (const vp of [{ width: 568, height: 320 }, { width: 640, height: 360 }, { width: 740, height: 360 }]) {
    for (const theme of ['light', 'dark']) {
      await step(`Live ${vp.width}x${vp.height} ${theme}, touch: the VCR bar gives way, every zone is visible whole and tappable, and × brings the bar back`, async () => {
        const { ctx, page, rec } = await newCtx({ viewport: vp, theme, touch: true });
        try {
          await openPopup(page, true);
          const g = await page.evaluate(({ content, wrapper }) => {
            const c = document.querySelector(content);
            const feed = document.getElementById('liveFeed'), fr = feed.getBoundingClientRect();
            return {
              theme: document.documentElement.getAttribute('data-theme'),
              short: window.matchMedia('(orientation: landscape) and (max-height: 500px)').matches,
              box: c.clientHeight, scrollH: c.scrollHeight,
              tallest: Math.max.apply(null, Array.from(document.querySelectorAll('.mc-heritage-popup .mc-heritage-zone')).map(li => li.getBoundingClientRect().height)),
              wrapperBottom: document.querySelector(wrapper).getBoundingClientRect().bottom,
              feed: fr.width && getComputedStyle(feed).visibility === 'visible' && !feed.hasAttribute('data-map-yielded')
                ? { left: fr.left, top: fr.top, right: fr.right, bottom: fr.bottom } : null,
            };
          }, { content: CONTENT, wrapper: WRAPPER });
          assert(g.theme === theme, 'theme ' + g.theme);
          assert(g.short, 'not a short landscape screen (live.css, MapChromeFit.SHORT_SCREEN)');
          assert(g.scrollH > g.box, `five zones fit without scrolling (${g.scrollH} <= ${g.box}): the scroll path went untested`);
          assert(g.box >= g.tallest, `scroll box ${g.box}px is shorter than the tallest zone (${g.tallest}px)`);
          const bar = await barState(page);
          assert(g.wrapperBottom > bar.rect.top, `the popup (bottom ${g.wrapperBottom}) does not reach the VCR bar (top ${bar.rect.top}): the give-way path went untested`);
          assert(bar.yielded && bar.visibility === 'hidden' && !bar.hit, 'the VCR bar did not give way: ' + JSON.stringify(bar));
          // The credit sits on the bar: it gives way too when the popup
          // covers it, and is left alone when it does not.
          const credit = await barState(page, CREDIT);
          const wr = await page.$eval(WRAPPER, el => { const r = el.getBoundingClientRect(); return { left: r.left, top: r.top, right: r.right, bottom: r.bottom }; });
          const covers = wr.left < credit.rect.right && credit.rect.left < wr.right && wr.top < credit.rect.bottom && credit.rect.top < wr.bottom;
          assert(credit.yielded === covers && (credit.visibility === 'hidden') === covers, `credit yielded ${credit.yielded}, popup covers it ${covers}: ${JSON.stringify(credit)}`);
          // #1280: at 740x360 Live's feed still covers the popup's left part.
          const skip = vp.width > 640 ? g.feed : null;
          const zones = await zonesScrolled(page, skip);
          assert(zones.length === ZONES.length && zones.every(z => z === 'ok'), 'zones ' + JSON.stringify(zones));
          const misses = await popupMisses(page, skip);
          assert(misses.length === 0, 'scrolled to the end, the popup is covered at ' + JSON.stringify(misses));
          assert(await closeHit(page), 'the close button is covered');
          const x = await page.locator('.mc-heritage-popup .leaflet-popup-close-button').boundingBox();
          await page.touchscreen.tap(x.x + x.width / 2, x.y + x.height / 2);
          await page.waitForSelector('.mc-heritage-popup', { state: 'detached', timeout: 3000 });
          const after = await barState(page);
          assert(!after.yielded && after.visibility === 'visible' && after.hit, 'the VCR bar did not come back: ' + JSON.stringify(after));
          assert(JSON.stringify(after.rect) === JSON.stringify(bar.rect), `the VCR bar moved: ${JSON.stringify(bar.rect)} -> ${JSON.stringify(after.rect)}`);
          const creditAfter = await barState(page, CREDIT);
          assert(!creditAfter.yielded && creditAfter.visibility === 'visible', 'the credit did not come back: ' + JSON.stringify(creditAfter));
          assert(!await page.$('[data-map-yielded]'), 'something is still marked data-map-yielded after close');
          assert(rec.consoleErrors.length === 0, 'console errors: ' + rec.consoleErrors.join(' | '));
        } finally { await ctx.close(); }
      });
    }
  }

  await browser.close();
  console.log(`\n${passed} passed, ${failed} failed\n`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
