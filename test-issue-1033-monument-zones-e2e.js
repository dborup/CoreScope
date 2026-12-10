/**
 * E2E (#1033 item 2): the monument popup lists every protection zone at
 * the clicked point, up to five, then "+N more".
 *
 * /api/config/client is intercepted and given the `heritage` block the Go
 * server sends while map.heritage.enabled is true; GET /api/terrain/heritage
 * is answered from a seed of overlapping zones in the server's own shape
 * (zones best first, count all of them, nearest the first); the agency's
 * WMS is answered with a 1x1 PNG. The register's WFS is never contacted:
 * the server's upstream URL is fixed by design, so the seed stands in for
 * it here and heritage_query_1033_test.go pins the server's side.
 *
 * Asserts:
 *   1. 1280x800, Map and Live: three overlapping zones are all listed, in
 *      the server's order, with "3 protection zones within 100 m" and no
 *      "+N more";
 *   2. 1280x800, Map: seven overlapping zones list the first five and
 *      "+2 more zones", each zone in view inside the popup;
 *   3. 375x560 touch, Map and Live: a tap opens the popup; every one of
 *      the five zones and the "+2 more zones" line can be brought into
 *      view inside the popup (it scrolls within the map) and lies on
 *      screen, no title reaches under the close button, the close button
 *      stays 44x44 and closes it, and the page has no horizontal scroll;
 *   4. hostile text in every zone is shown as text and never runs;
 *   5. no console errors.
 *
 * Usage:
 *   BASE_URL=http://localhost:13581 node test-issue-1033-monument-zones-e2e.js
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
const XSS = '<img src=x onerror="window.__zonesXss=1">';

// The seed: overlapping zones of neighbouring monuments around one point,
// as the server ranks them — the ones holding the point by depth, then the
// ones within the radius by distance. Synthetic names and numbers.
const SEED = [
  { type: 'Rundhøj', dating: 'Oldtid', status: 'Fredet', protectionNumber: '3624:15', systemNumber: '190001', distanceM: 0, insideZone: true },
  { type: 'Langdysse', dating: 'Yngre stenalder', status: 'Fredet', protectionNumber: '3624:16', systemNumber: '190002', distanceM: 0, insideZone: true },
  { type: 'Gravhøj', dating: 'Bronzealder', status: 'Fredet', protectionNumber: '3624:17', systemNumber: '190003', distanceM: 0, insideZone: true },
  { type: 'Voldsted', dating: 'Middelalder', status: 'Fredet', systemNumber: '190004', distanceM: 18, insideZone: false },
  { type: 'Skibssætning', dating: 'Vikingetid', status: 'Fredet', protectionNumber: '3624:19', systemNumber: '190005', distanceM: 37, insideZone: false },
  { type: 'Vandfyldt grav', dating: 'Middelalder', status: 'Fredet', systemNumber: '190006', distanceM: 52, insideZone: false },
  { type: 'Bautasten', dating: 'Jernalder', status: 'Fredet', systemNumber: '190007', distanceM: 88, insideZone: false },
];
function answerFor(n) {
  const zones = SEED.slice(0, Math.min(n, 5));
  return { radiusM: 100, count: n, truncated: false, attribution: '© Slots- og Kulturstyrelsen', nearest: zones[0] || null, zones };
}
const TYPES = (n) => SEED.slice(0, Math.min(n, 5)).map(z => z.type);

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
  console.log(`\n=== #1033 monument popup lists every zone against ${BASE} ===\n`);

  async function newCtx(o) {
    const ctx = await browser.newContext({ viewport: o.viewport || { width: 1280, height: 800 }, hasTouch: !!o.touch, isMobile: !!o.touch });
    const rec = { info: 0, consoleErrors: [] };
    await ctx.route(BASE + '/api/config/client', async (route) => {
      const response = await route.fetch();
      const config = await response.json();
      config.heritage = HERITAGE_BLOCK;
      delete config.dhm;
      await route.fulfill({ response, json: config });
    });
    await ctx.route(url => new URL(url).pathname === INFO_PATH, async (route) => {
      rec.info++;
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(o.answer) }).catch(() => {});
    });
    await ctx.route(/^https?:\/\/(?!localhost|127\.0\.0\.1)/i, async (route) => {
      if (route.request().resourceType() === 'image') { await route.fulfill({ status: 200, contentType: 'image/png', body: PNG_1X1 }); return; }
      await route.abort();
    });
    // Registered last, so it runs first: the agency's host never sees a request.
    await ctx.route(/^https?:\/\/www\.kulturarv\.dk\//i, route =>
      route.fulfill({ status: 200, contentType: 'image/png', headers: { 'Access-Control-Allow-Origin': '*' }, body: PNG_1X1 }));
    await ctx.addInitScript(() => {
      // The cold-start gesture tips are their own E2E (#1065); here they
      // would sit over the popup the way a viewer dismisses them.
      try {
        ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh']
          .forEach((k) => localStorage.setItem('meshcore-gesture-hints-' + k, 'seen'));
      } catch (_) {}
    });
    const page = await ctx.newPage();
    page.on('console', m => { if (m.type() === 'error') rec.consoleErrors.push(m.text()); });
    page.on('pageerror', e => rec.consoleErrors.push(String(e)));
    return { ctx, page, rec };
  }

  async function openPopup(page, hash, tap) {
    await page.goto(`${BASE}/${hash}?heritage=1&lat=${DK.lat}&lon=${DK.lon}&zoom=${DK.zoom}`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector(LABEL, { state: 'attached', timeout: 20000 });
    await page.waitForFunction(() => window.MeshConfigReady !== undefined, null, { timeout: 10000 });
    await page.evaluate(() => window.MeshConfigReady).catch(() => {});
    await page.waitForTimeout(900);
    const on = await page.$eval(LABEL + ' input[type="checkbox"]', el => el.checked);
    assert(on, 'heritage overlay not on from ?heritage=1');
    // Bare map below the centre, checked to hit nothing on the map.
    const p = await page.$eval('.leaflet-container', (el) => {
      const r = el.getBoundingClientRect();
      const x = r.x + r.width / 2, y = r.y + r.height / 2 + 60;
      const t = document.elementFromPoint(x, y);
      return { x, y, ok: !!t && !!t.closest('.leaflet-container') && !t.closest('.leaflet-interactive, .leaflet-control, .leaflet-popup') };
    });
    assert(p.ok, 'the click point is not bare map');
    if (tap) await page.touchscreen.tap(p.x, p.y); else await page.mouse.click(p.x, p.y);
    await page.waitForSelector('.mc-heritage-popup .mc-heritage-zone', { timeout: 5000 });
    await page.waitForTimeout(400); // autopan
  }

  // Each listed zone's title, its "+N more" line, and whether each can be
  // brought into view inside the popup and then lies on screen and inside
  // the popup's visible content box.
  const popupState = (page) => page.evaluate(() => {
    const pop = document.querySelector('.mc-heritage-popup');
    const content = pop.querySelector('.leaflet-popup-content');
    const items = Array.from(pop.querySelectorAll('.mc-heritage-zone'));
    const more = pop.querySelector('.mc-heritage-more');
    const visible = (el) => {
      el.scrollIntoView({ block: 'nearest' });
      const r = el.getBoundingClientRect(), c = content.getBoundingClientRect();
      return r.height > 0 && r.top >= c.top - 1 && r.bottom <= c.bottom + 1 && r.top >= 0 && r.bottom <= window.innerHeight &&
        r.left >= 0 && r.right <= window.innerWidth;
    };
    const out = {
      titles: items.map(li => li.querySelector('.mc-heritage-title').textContent),
      inView: items.map(li => visible(li)),
      more: more ? more.textContent : null,
      moreInView: more ? visible(more) : null,
      count: (pop.querySelector('.mc-heritage-count') || {}).textContent || null,
      scrolls: content.scrollHeight > content.clientHeight,
      text: pop.textContent,
    };
    return out;
  });

  const CONTENT = '.mc-heritage-popup .leaflet-popup-content';

  // Where `target` sits against the scroll box `box`: inside it (and on
  // screen, and the topmost element at its middle), or how far below.
  const placement = (page, box, target) => page.evaluate(({ box, target }) => {
    const b = document.querySelector(box).getBoundingClientRect();
    const el = document.querySelector(target);
    const r = el.getBoundingClientRect();
    const inside = r.height > 0 && r.top >= b.top - 1 && r.bottom <= b.bottom + 1 && r.top >= 0 && r.bottom <= innerHeight;
    const hit = inside ? document.elementFromPoint(r.left + Math.min(r.width, 40) / 2, r.top + r.height / 2) : null;
    return { inside, uncovered: !!hit && el.contains(hit), below: Math.round(r.bottom - b.bottom), above: Math.round(b.top - r.top) };
  }, { box, target });

  // Real finger swipes over `box` until `target` is inside it (the #839
  // phone suite's way); returns the swipes it took.
  async function bringIntoBox(page, box, target) {
    let p = await placement(page, box, target);
    let swipes = 0;
    if (!p.inside) {
      const cdp = await page.context().newCDPSession(page);
      try {
        for (let n = 0; n < 30 && !p.inside; n++) {
          const b = await page.locator(box).boundingBox();
          const dist = Math.max(30, Math.round(b.height / 3)), up = p.below > 0, travel = dist + TOUCH_SLOP_PX;
          const at = { x: Math.round(b.x + b.width / 2), y: Math.round(b.y + b.height / 2 + (up ? travel : -travel) / 2) };
          swipes += await touchSwipe(page, cdp, at, up ? dist : -dist, { steps: 10, scrollers: [box], maxSwipes: 1 });
          p = await placement(page, box, target);
        }
      } finally { await cdp.detach(); }
    }
    assert(p.inside && p.uncovered, `${swipes} touch swipe(s) did not bring ${target} into view, uncovered: ${JSON.stringify(p)}`);
    return swipes;
  }

  const PAGES = [{ name: 'Map', hash: '#/map' }, { name: 'Live', hash: '#/live' }];

  for (const pg of PAGES) {
    await step(`${pg.name} 1280x800: three overlapping zones are all listed, no "+N more"`, async () => {
      const { ctx, page, rec } = await newCtx({ answer: answerFor(3) });
      try {
        await openPopup(page, pg.hash, false);
        const s = await popupState(page);
        assert(JSON.stringify(s.titles) === JSON.stringify(TYPES(3)), 'titles ' + JSON.stringify(s.titles));
        assert(s.inView.every(Boolean), 'zones out of view ' + JSON.stringify(s.inView));
        assert(s.count === '3 protection zones within 100 m', 'count line ' + s.count);
        assert(s.more === null, 'a "+N more" line with every zone listed: ' + s.more);
        for (const f of ['Langdysse', 'Yngre stenalder', '3624:17', '190003', 'Inside protection zone']) assert(s.text.includes(f), 'missing ' + f);
        assert(rec.info === 1, 'lookups ' + rec.info);
        assert(rec.consoleErrors.length === 0, 'console errors: ' + rec.consoleErrors.join(' | '));
      } finally { await ctx.close(); }
    });
  }

  await step('Map 1280x800: seven overlapping zones list five, then "+2 more zones"', async () => {
    const { ctx, page, rec } = await newCtx({ answer: answerFor(7) });
    try {
      await openPopup(page, '#/map', false);
      const s = await popupState(page);
      assert(JSON.stringify(s.titles) === JSON.stringify(TYPES(7)), 'titles ' + JSON.stringify(s.titles));
      assert(s.inView.every(Boolean), 'zones out of view ' + JSON.stringify(s.inView));
      assert(s.more === '+2 more zones' && s.moreInView, 'more line ' + s.more + ' in view ' + s.moreInView);
      assert(s.count === '7 protection zones within 100 m', 'count line ' + s.count);
      for (const f of ['18 m', '37 m', 'Vikingetid']) assert(s.text.includes(f), 'missing ' + f);
      assert(!s.text.includes('Vandfyldt grav') && !s.text.includes('Bautasten'), 'a sixth or seventh zone listed');
      assert(rec.consoleErrors.length === 0, 'console errors: ' + rec.consoleErrors.join(' | '));
    } finally { await ctx.close(); }
  });

  for (const pg of PAGES) {
    await step(`${pg.name} 375x560 touch: every zone and "+2 more" reachable inside the popup; 44x44 close`, async () => {
      const { ctx, page, rec } = await newCtx({ answer: answerFor(7), viewport: { width: 375, height: 560 }, touch: true });
      try {
        await openPopup(page, pg.hash, true);
        const titles = await page.$$eval('.mc-heritage-popup .mc-heritage-title', els => els.map(e => e.textContent));
        assert(JSON.stringify(titles) === JSON.stringify(TYPES(7)), 'titles ' + JSON.stringify(titles));
        // Every zone's title, then the "+2 more zones" line, brought into
        // view inside the popup by real finger swipes, in order, and there
        // uncovered: a tap at its middle lands on it.
        const targets = [1, 2, 3, 4, 5].map(k => `.mc-heritage-popup .mc-heritage-zone:nth-child(${k}) .mc-heritage-title`)
          .concat(['.mc-heritage-popup .mc-heritage-more']);
        let swipes = 0;
        for (const t of targets) swipes += await bringIntoBox(page, CONTENT, t);
        assert(swipes > 0, 'five zones fit a 375x560 popup without scrolling: the swipe path went untested');
        assert((await page.$eval('.mc-heritage-popup .mc-heritage-more', e => e.textContent)) === '+2 more zones', 'more line');
        const box = await page.$eval('.mc-heritage-popup .leaflet-popup-close-button', el => { const r = el.getBoundingClientRect(); return { w: r.width, h: r.height, x: r.x + r.width / 2, y: r.y + r.height / 2 }; });
        assert(box.w >= 44 && box.h >= 44, 'close button ' + JSON.stringify(box));
        // Every title, not only the first, keeps clear of the close button's
        // column, so a title scrolled to the top never passes under it
        // (#1255 review F3).
        const closeLeft = box.x - box.w / 2;
        const rights = await page.$$eval('.mc-heritage-popup .mc-heritage-title', els => els.map(e => e.getBoundingClientRect().right));
        assert(rights.every(r => r <= closeLeft + 0.5), 'titles under the close button: rights ' + JSON.stringify(rights) + ', close left ' + closeLeft);
        assert(!(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)), 'horizontal page scroll');
        await page.touchscreen.tap(box.x, box.y);
        await page.waitForTimeout(400);
        assert(!(await page.$('.mc-heritage-popup')), 'popup still open after tapping close');
        assert(rec.consoleErrors.length === 0, 'console errors: ' + rec.consoleErrors.join(' | '));
      } finally { await ctx.close(); }
    });
  }

  await step('Map: hostile text in every zone is shown as text and never runs', async () => {
    const evil = answerFor(7);
    evil.zones = evil.zones.map(z => Object.assign({}, z, { type: XSS + z.type, dating: XSS, status: XSS }));
    evil.nearest = evil.zones[0];
    const { ctx, page } = await newCtx({ answer: evil });
    try {
      await openPopup(page, '#/map', false);
      await page.waitForTimeout(300);
      const r = await page.evaluate(() => ({
        imgs: document.querySelectorAll('.mc-heritage-popup img').length,
        ran: window.__zonesXss === 1,
        shown: document.querySelector('.mc-heritage-popup').textContent.split('onerror=').length - 1,
      }));
      assert(r.imgs === 0 && !r.ran, 'payload became markup: ' + JSON.stringify(r));
      assert(r.shown === 15, 'payload not shown as text in all five zones: ' + r.shown);
    } finally { await ctx.close(); }
  });

  await browser.close();
  console.log(`\n${passed} passed, ${failed} failed\n`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
