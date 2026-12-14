/**
 * E2E (#1280): on a landscape phone, nothing of Live covers a map popup.
 *
 * At 740x360 the feed (z-index 1000, over the map) takes x 12..292 of the
 * map and covered the left ~120 px of a monument popup: that part could
 * not be read or tapped. Placing the popup clear of it does not fit (the
 * control row and the legend fill the rest of the map's top and right),
 * so the feed is marked data-map-yield. It follows the one rule #1273 put
 * in MapChromeFit (#1281 merges after #1292): on a short landscape screen
 * a data-map-yield overlay gives way (hidden, not hit-testable) while an
 * open popup overlaps it, until the popup closes; on a taller screen
 * nothing gives way. The VCR bar follows the same rule, so the popup's
 * bottom strip is not under the bar either; the map credit on the bar
 * never gives way, it drops to the map's bottom edge (#1273 review F1).
 *
 * Same stubs as test-issue-1269-live-popup-phone-e2e.js: the `heritage`
 * client-config block is injected, GET /api/terrain/heritage answers five
 * zones, every third-party request is stubbed or refused.
 *
 * Every popup is measured once it has settled: its zones are in, the map
 * pane has stopped moving (Leaflet's auto-pan), the wrapper lies inside
 * the map, and its box is the same on three polls 150 ms apart.
 *
 * Asserts:
 *   1. Live at 740x360 and 640x360, touch, light and dark, a real tap on
 *      bare map: a grid across the whole popup (five columns; rows from
 *      5 % down to 3 px above its bottom edge), at the top of its content
 *      and scrolled to its end, hits the popup; a real tap at its left
 *      edge lands on it; at 740x360 the feed was shown and overlaps the
 *      popup (at 640x360 CSS hides it, as before); the VCR bar gives way;
 *      a real tap on × brings the feed and the bar back where and as they
 *      were, and both are hit again;
 *   2. Live at 740x360, touch: 15 packets stream in over the WebSocket while
 *      the popup is open: the feed stays out of the way and the popup stays
 *      whole; after × the feed is back and holds the new packets;
 *   3. Live at 375x560 and 360x640 (portrait, touch): nothing gives way,
 *      the feed stays hidden by CSS, and the whole popup is hit;
 *   4. Live at 1280x800 (mouse): nothing gives way, whether the popup opens
 *      in the middle (its box is the room between the top nav and the VCR
 *      bar, #1273) or
 *      next to the feed and overlapping it (the feed stays as it was);
 *   5. Map at 740x360 (touch) and 1280x800 (mouse): no overlay of Map is
 *      data-map-yield, so nothing gives way;
 *   6. no console errors.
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
const WRAPPER = '.mc-heritage-popup .leaflet-popup-content-wrapper';
const CLOSE = '.mc-heritage-popup .leaflet-popup-close-button';

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + e.message); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }

const T0 = Date.now() - 60000;
function hashOf(i) { return ('1280' + String(i).padStart(4, '0')).padEnd(16, 'c'); }
function pkt(i) {
  return { type: 'packet', data: {
    id: 1280000 + i * 10, hash: hashOf(i),
    observer_id: 'obs1280', observer_name: 'E2E-1280', snr: 5, rssi: -90,
    raw_hex: '15000102030405060708090a0b0c0d0e0f',
    timestamp: new Date(T0 + i * 100).toISOString(),
    decoded: { header: { payloadTypeName: 'GRP_TXT' }, payload: { channel: '#e2e1280', text: 'E2E-1280 message number ' + i }, path: { hops: [] } },
  } };
}

(async () => {
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
  console.log(`\n=== #1280 nothing of Live covers a map popup on a landscape phone against ${BASE} ===\n`);

  async function newCtx(o) {
    const ctx = await browser.newContext({ viewport: o.viewport, hasTouch: !!o.touch, isMobile: !!o.touch });
    const rec = { consoleErrors: [], sockets: [] };
    // With o.ws the app WebSocket is a routed fake the test feeds packets.
    if (o.ws) await ctx.routeWebSocket(/.*/, (ws) => { rec.sockets.push(ws); });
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

  // Opens the page with the monument overlay on.
  async function openPage(page, hash) {
    await page.goto(`${BASE}/${hash}?heritage=1&lat=${DK.lat}&lon=${DK.lon}&zoom=${DK.zoom}`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector(LABEL, { state: 'attached', timeout: 20000 });
    await page.waitForFunction(() => window.MeshConfigReady !== undefined, null, { timeout: 10000 });
    await page.evaluate(() => window.MeshConfigReady).catch(() => {});
    await page.waitForTimeout(900);
    const on = await page.$eval(LABEL + ' input[type="checkbox"]', el => el.checked);
    assert(on, 'heritage overlay not on from ?heritage=1');
  }

  // Taps (or clicks) bare map at `at` (default: below the centre) and waits
  // until the popup has settled (see the header).
  async function openPopup(page, tap, at) {
    const p = await page.$eval('.leaflet-container', (el, at) => {
      const r = el.getBoundingClientRect();
      const x = at ? at.x : r.x + r.width / 2, y = at ? at.y : r.y + r.height / 2 + Math.min(60, r.height / 8);
      const t = document.elementFromPoint(x, y);
      return { x, y, ok: !!t && !!t.closest('.leaflet-container') && !t.closest('.leaflet-interactive, .leaflet-control, .leaflet-popup') };
    }, at || null);
    assert(p.ok, `the tap point ${Math.round(p.x)},${Math.round(p.y)} is not bare map`);
    if (tap) await page.touchscreen.tap(p.x, p.y); else await page.mouse.click(p.x, p.y);
    await page.waitForSelector('.mc-heritage-popup .mc-heritage-zone', { timeout: 5000 });
    await page.evaluate(() => { window.__popSeen = []; });
    await page.waitForFunction((sel) => {
      const w = document.querySelector(sel);
      const c = w && w.closest('.leaflet-container');
      if (!c) return false;
      const r = w.getBoundingClientRect(), m = c.getBoundingClientRect();
      const inside = r.top >= m.top - 1 && r.bottom <= m.bottom + 1 && r.left >= m.left - 1 && r.right <= m.right + 1;
      const now = [r.left, r.top, r.width, r.height].map(Math.round).join(',') + '|' + c.querySelector('.leaflet-map-pane').style.transform;
      const seen = window.__popSeen;
      if (!inside || (seen.length && seen[seen.length - 1] !== now)) seen.length = 0;
      if (inside) seen.push(now);
      return seen.length >= 3;
    }, WRAPPER, { polling: 150, timeout: 8000 });
  }

  // An element's box and how it shows, whether it gave way, and whether
  // a hit test at its middle lands in it.
  const state = (page, sel) => page.evaluate((sel) => {
    const el = document.querySelector(sel);
    const r = el.getBoundingClientRect(), cs = getComputedStyle(el);
    const t = r.width && r.height ? document.elementFromPoint(r.left + r.width / 2, r.top + Math.min(r.height / 2, 20)) : null;
    return {
      box: [r.left, r.top, r.width, r.height].map(Math.round).join(','),
      rect: { left: r.left, top: r.top, right: r.right, bottom: r.bottom },
      display: cs.display, visibility: cs.visibility, opacity: cs.opacity,
      yielded: el.hasAttribute('data-map-yielded'), hit: !!t && el.contains(t),
    };
  }, sel);
  const anyYielded = (page) => page.evaluate(() => document.querySelectorAll('[data-map-yielded]').length);
  const shown = (f) => f.display !== 'none' && f.visibility === 'visible' && f.opacity === '1' && f.rect.right > f.rect.left;
  const waitSettled = (page) => page.waitForFunction(() => Array.from(document.querySelectorAll('#liveFeed, #vcrBar')).every((el) =>
    !el.hasAttribute('data-map-yielded') && (getComputedStyle(el).display === 'none' || getComputedStyle(el).opacity === '1')), null, { timeout: 3000 });
  const same = (a, b) => a.box === b.box && a.display === b.display && a.visibility === b.visibility && a.opacity === b.opacity;

  // The points of a grid across the popup wrapper that miss the popup:
  // five columns from the left edge to the right edge, on rows at 5 %,
  // 50 % and 85 % and 10 px and 3 px above its bottom edge, with the
  // content at its top and scrolled to its end.
  const popupMisses = (page) => page.evaluate(({ content, wrapper }) => {
    const c = document.querySelector(content), out = [];
    let box = null;
    for (const scroll of [0, c.scrollHeight]) {
      c.scrollTop = scroll;
      const w = document.querySelector(wrapper).getBoundingClientRect();
      box = { left: w.left, top: w.top, right: w.right, bottom: w.bottom };
      for (const y of [w.top + 0.05 * w.height, w.top + 0.5 * w.height, w.top + 0.85 * w.height, w.bottom - 10, w.bottom - 3]) {
        for (const fx of [0, 0.25, 0.5, 0.75, 1]) {
          const x = Math.min(Math.max(w.left + fx * w.width, w.left + 3), w.right - 3);
          const t = document.elementFromPoint(x, y);
          if (!t || !t.closest('.mc-heritage-popup')) {
            out.push(`${scroll ? 'end' : 'top'} ${Math.round(x)},${Math.round(y)}: ${t ? (t.id || String(t.className) || t.tagName).slice(0, 40) : 'null'}${t && t.closest('#liveFeed') ? ' (in #liveFeed)' : ''}${t && t.closest('#vcrBar') ? ' (in #vcrBar)' : ''}`);
          }
        }
      }
    }
    c.scrollTop = 0;
    return { box, misses: out };
  }, { content: CONTENT, wrapper: WRAPPER });
  const overlap = (a, b) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;

  async function closePopup(page) {
    const c = await page.$eval(CLOSE, el => {
      const r = el.getBoundingClientRect(), x = r.x + r.width / 2, y = r.y + r.height / 2, t = document.elementFromPoint(x, y);
      return { x, y, hit: !!t && el.contains(t) };
    });
    assert(c.hit, 'close button covered');
    await page.touchscreen.tap(c.x, c.y);
    await page.waitForFunction(() => !document.querySelector('.mc-heritage-popup'), null, { timeout: 3000 });
    await waitSettled(page);
  }

  for (const vp of [{ width: 740, height: 360 }, { width: 640, height: 360 }]) {
    for (const theme of ['light', 'dark']) {
      await step(`Live ${vp.width}x${vp.height} ${theme}, touch: the whole popup is visible and tappable; closing it brings the feed and the VCR bar back`, async () => {
        const { ctx, page, rec } = await newCtx({ viewport: vp, touch: true, theme });
        try {
          await openPage(page, '#/live');
          const feed0 = await state(page, '#liveFeed'), bar0 = await state(page, '#vcrBar');
          assert(await anyYielded(page) === 0, 'something gave way before any popup');
          if (vp.width > 640) assert(shown(feed0), 'feed not shown before the popup: ' + JSON.stringify(feed0));
          else assert(feed0.display === 'none', 'feed shown at ' + vp.width + 'px: ' + JSON.stringify(feed0));
          assert(shown(bar0) && bar0.hit, 'VCR bar not shown before the popup: ' + JSON.stringify(bar0));
          await openPopup(page, true);
          assert(await page.evaluate(() => document.documentElement.getAttribute('data-theme')) === theme, 'theme');
          const h = await popupMisses(page);
          if (vp.width > 640) {
            assert(overlap(feed0.rect, h.box), `the popup ${JSON.stringify(h.box)} is clear of the feed ${JSON.stringify(feed0.rect)}: the covered case went untested`);
            assert((await state(page, '#liveFeed')).yielded, 'the feed did not give way');
          }
          assert(overlap(bar0.rect, h.box), `the popup ${JSON.stringify(h.box)} is clear of the VCR bar ${JSON.stringify(bar0.rect)}: the bottom strip went untested`);
          assert((await state(page, '#vcrBar')).yielded, 'the VCR bar did not give way');
          assert(h.misses.length === 0, 'popup covered at ' + JSON.stringify(h.misses));
          // A real tap at the popup's left edge lands on the popup: it stays open.
          await page.touchscreen.tap(h.box.left + 3, (h.box.top + h.box.bottom) / 2);
          await page.waitForTimeout(250);
          assert(await page.$('.mc-heritage-popup') !== null, 'a tap at the popup\'s left edge closed it');
          await closePopup(page);
          assert(await anyYielded(page) === 0, 'still yielded after close');
          const feed1 = await state(page, '#liveFeed'), bar1 = await state(page, '#vcrBar');
          assert(same(feed0, feed1), 'feed not restored:\n  before ' + JSON.stringify(feed0) + '\n  after  ' + JSON.stringify(feed1));
          assert(same(bar0, bar1) && bar1.hit, 'VCR bar not restored:\n  before ' + JSON.stringify(bar0) + '\n  after  ' + JSON.stringify(bar1));
          if (vp.width > 640) assert(feed1.hit, 'the restored feed is not hit');
          assert(!(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)), 'horizontal page scroll');
          assert(rec.consoleErrors.length === 0, 'console errors: ' + rec.consoleErrors.join(' | '));
        } finally { await ctx.close(); }
      });
    }
  }

  await step('Live 740x360, touch: packets stream in while the popup is open; the feed stays out of the way and holds them after ×', async () => {
    const { ctx, page, rec } = await newCtx({ viewport: { width: 740, height: 360 }, touch: true, ws: true });
    try {
      await openPage(page, '#/live');
      await page.waitForFunction(() => window._liveWSHandler && window._liveWSHandler(), null, { timeout: 20000 });
      assert(rec.sockets.length > 0, 'the app WebSocket was not routed');
      const rows = () => page.evaluate(() => document.querySelectorAll('#liveFeed .live-feed-item').length);
      const n0 = await rows();
      await openPopup(page, true);
      assert((await state(page, '#liveFeed')).yielded, 'the feed did not give way');
      for (let i = 0; i < 15; i++) {
        rec.sockets[rec.sockets.length - 1].send(JSON.stringify(pkt(i)));
        await page.waitForFunction((h) => !!document.querySelector('#liveFeed .live-feed-item[data-hash="' + h + '"]'), hashOf(i), { timeout: 10000 });
      }
      const during = await state(page, '#liveFeed');
      assert(during.yielded && during.visibility === 'hidden', 'the feed came back while the popup is open: ' + JSON.stringify(during));
      const h = await popupMisses(page);
      assert(h.misses.length === 0, 'popup covered at ' + JSON.stringify(h.misses));
      await closePopup(page);
      const after = await state(page, '#liveFeed');
      assert(shown(after) && after.hit, 'feed not back after close: ' + JSON.stringify(after));
      assert(await rows() >= Math.min(n0 + 15, 15), `feed rows after close ${await rows()} (before ${n0})`);
      const top = await page.evaluate(() => {
        const el = document.querySelector('#liveFeed .live-feed-item');
        const r = el.getBoundingClientRect(), t = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        return { hash: el.getAttribute('data-hash'), hit: !!t && el.contains(t) };
      });
      assert(top.hash === hashOf(14) && top.hit, 'the newest packet is not the first, hit-testable row: ' + JSON.stringify(top));
      assert(rec.consoleErrors.length === 0, 'console errors: ' + rec.consoleErrors.join(' | '));
    } finally { await ctx.close(); }
  });

  // #1280 review N1: the feed was collapsed before the popup opened; a tap
  // on "Show feed" while the popup is open makes it give way at once (it
  // used to come back over the popup until the map next moved).
  await step('Live 740x360, touch: "Show feed" while the popup is open gives way at once, no slide or fade over the popup; × brings the feed back', async () => {
    const { ctx, page, rec } = await newCtx({ viewport: { width: 740, height: 360 }, touch: true });
    try {
      await openPage(page, '#/live');
      const tapOn = async (sel) => {
        const b = await page.$eval(sel, (el) => {
          const r = el.getBoundingClientRect(), x = r.x + r.width / 2, y = r.y + r.height / 2, t = document.elementFromPoint(x, y);
          return { x, y, hit: !!t && el.contains(t), what: t ? (t.id || String(t.className)).slice(0, 40) : 'null' };
        });
        assert(b.hit, `${sel} is covered (by ${b.what})`);
        await page.touchscreen.tap(b.x, b.y);
      };
      await tapOn('#feedHideBtn');
      await page.waitForFunction(() => {
        const f = document.getElementById('liveFeed');
        return f.classList.contains('hidden') && getComputedStyle(f).visibility === 'hidden' && getComputedStyle(f).transform === `matrix(1, 0, 0, 1, -${f.offsetWidth}, 0)`;
      }, null, { timeout: 3000 }); // slid all the way out
      await openPopup(page, true);
      assert(!(await state(page, '#liveFeed')).yielded, 'the collapsed feed gave way (it covers nothing)');
      // Watch the feed from the tap on: it must never be hit or drawn.
      await page.evaluate(() => {
        const f = document.getElementById('liveFeed'), seen = window.__feedSeen = [];
        const tick = () => {
          const cs = getComputedStyle(f), r = f.getBoundingClientRect();
          const t = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
          if (!f.classList.contains('hidden')) seen.push({ op: cs.opacity, vis: cs.visibility, left: Math.round(r.left), hit: !!t && f.contains(t) });
          if (seen.length < 30) requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      });
      await tapOn('#feedShowBtn');
      const now = await state(page, '#liveFeed');
      assert(now.yielded && now.visibility === 'hidden' && now.opacity === '0' && !now.hit, 'the feed did not give way at once: ' + JSON.stringify(now));
      await page.waitForTimeout(450);
      const seen = await page.evaluate(() => window.__feedSeen);
      const drawn = seen.filter(x => x.vis !== 'hidden' || x.op !== '0' || x.hit);
      assert(seen.length > 0 && drawn.length === 0, 'the feed showed over the popup: ' + JSON.stringify(drawn.slice(0, 3)));
      assert(await page.$eval('#liveFeed', el => el.style.transition) === '', 'the feed\'s transition was not given back');
      const h = await popupMisses(page);
      assert(h.misses.length === 0, 'popup covered at ' + JSON.stringify(h.misses));
      await closePopup(page);
      const after = await state(page, '#liveFeed');
      assert(shown(after) && after.hit && !after.yielded, 'feed not back after close: ' + JSON.stringify(after));
      assert(await page.evaluate(() => localStorage.getItem('live-feed-hidden')) === 'false', 'the shown feed was not remembered');
      assert(rec.consoleErrors.length === 0, 'console errors: ' + rec.consoleErrors.join(' | '));
    } finally { await ctx.close(); }
  });

  for (const vp of [{ width: 375, height: 560 }, { width: 360, height: 640 }]) {
    await step(`Live ${vp.width}x${vp.height} portrait, touch: nothing gives way and the whole popup is hit`, async () => {
      const { ctx, page, rec } = await newCtx({ viewport: vp, touch: true });
      try {
        await openPage(page, '#/live');
        const feed0 = await state(page, '#liveFeed');
        assert(feed0.display === 'none', 'portrait feed shown: ' + JSON.stringify(feed0));
        await openPopup(page, true);
        assert(await anyYielded(page) === 0, 'something gave way in portrait');
        const h = await popupMisses(page);
        assert(h.misses.length === 0, 'popup covered at ' + JSON.stringify(h.misses));
        assert(same(feed0, await state(page, '#liveFeed')), 'feed changed');
        assert(rec.consoleErrors.length === 0, 'console errors: ' + rec.consoleErrors.join(' | '));
      } finally { await ctx.close(); }
    });
  }

  await step('Live 1280x800 mouse, popup in the middle: nothing gives way; the box is the room between the top nav and the VCR bar', async () => {
    const { ctx, page, rec } = await newCtx({ viewport: { width: 1280, height: 800 } });
    try {
      await openPage(page, '#/live');
      const feed0 = await state(page, '#liveFeed');
      assert(shown(feed0), 'desktop feed not shown: ' + JSON.stringify(feed0));
      await openPopup(page, false);
      assert(await anyYielded(page) === 0, 'something gave way on desktop');
      assert(same(feed0, await state(page, '#liveFeed')), 'feed changed');
      const m = await page.evaluate((content) => {
        const el = document.querySelector(content);
        return {
          mapTop: document.querySelector('.leaflet-container').getBoundingClientRect().top,
          navBottom: document.querySelector('.top-nav').getBoundingClientRect().bottom,
          vcrTop: document.getElementById('vcrBar').getBoundingClientRect().top, box: el.clientHeight, scrollH: el.scrollHeight,
        };
      }, CONTENT);
      const room = Math.floor(m.vcrTop - Math.max(m.mapTop, m.navBottom) - 2 * GAP - POPUP_EXTRA_H);
      assert(Math.abs(m.box - Math.min(room, m.scrollH)) <= 1, `popup box ${m.box}px, expected min(${room}, ${m.scrollH})`);
      const h = await popupMisses(page);
      assert(!overlap(feed0.rect, h.box), 'the popup in the middle overlaps the feed');
      assert(h.misses.length === 0, 'popup covered at ' + JSON.stringify(h.misses));
      assert(rec.consoleErrors.length === 0, 'console errors: ' + rec.consoleErrors.join(' | '));
    } finally { await ctx.close(); }
  });

  await step('Live 1280x800 mouse, popup next to the feed: the feed does not give way and stays as it was', async () => {
    const { ctx, page, rec } = await newCtx({ viewport: { width: 1280, height: 800 } });
    try {
      await openPage(page, '#/live');
      const feed0 = await state(page, '#liveFeed');
      assert(shown(feed0), 'desktop feed not shown: ' + JSON.stringify(feed0));
      await openPopup(page, false, { x: feed0.rect.right + 60, y: (feed0.rect.top + feed0.rect.bottom) / 2 });
      const h = await popupMisses(page);
      assert(overlap(feed0.rect, h.box), `the popup ${JSON.stringify(h.box)} is clear of the feed ${JSON.stringify(feed0.rect)}: the overlapping case went untested`);
      assert(await anyYielded(page) === 0, 'something gave way on desktop');
      const feed1 = await state(page, '#liveFeed');
      assert(same(feed0, feed1) && feed1.hit, 'feed changed:\n  before ' + JSON.stringify(feed0) + '\n  during ' + JSON.stringify(feed1));
      assert(rec.consoleErrors.length === 0, 'console errors: ' + rec.consoleErrors.join(' | '));
    } finally { await ctx.close(); }
  });

  for (const o of [{ vp: { width: 740, height: 360 }, touch: true }, { vp: { width: 1280, height: 800 }, touch: false }]) {
    await step(`Map ${o.vp.width}x${o.vp.height} ${o.touch ? 'touch' : 'mouse'}: no overlay gives way`, async () => {
      const { ctx, page, rec } = await newCtx({ viewport: o.vp, touch: o.touch });
      try {
        await openPage(page, '#/map');
        assert(await page.evaluate(() => document.querySelectorAll('[data-map-yield]').length) === 0, 'Map has a data-map-yield overlay');
        await openPopup(page, o.touch);
        assert(await anyYielded(page) === 0, 'something gave way on Map');
        assert(rec.consoleErrors.length === 0, 'console errors: ' + rec.consoleErrors.join(' | '));
      } finally { await ctx.close(); }
    });
  }

  await browser.close();
  console.log(`\n${passed} passed, ${failed} failed\n`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
