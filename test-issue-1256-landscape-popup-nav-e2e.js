/**
 * E2E (#1256): on a landscape phone a node's map popup stays clear of the
 * bottom nav, so its Terrain profile action can be tapped.
 *
 * At 640×360 and 740×360 the map is about 250 px tall (header above, the
 * bottom nav below) and a node popup with its actions is taller. Before
 * the fix the popup ran past the map's bottom edge, and the Terrain profile
 * chip lay under the bottom nav: a tap at its middle hit the nav.
 *
 * Asserts, from a cold #/map with real taps (touch, mobile UA):
 *   1. 640×360 and 740×360, light and dark: a tapped node marker's popup
 *      lies inside the map, its content scrolls, and its Terrain profile
 *      chip is wholly above the bottom nav's top edge and under a finger at
 *      its middle; the sticky action row has the popup's own (themed)
 *      background; tapping the chip opens the profile with that node as A;
 *   2. portrait 375×560 (touch) and desktop 1280×800 (mouse): the popup is
 *      as before, its content does not scroll and its action row is not
 *      sticky; the chip is inside the map and under the pointer, and opens
 *      the profile;
 *   3. no page error, and no request leaves localhost.
 *
 * The CI server has no DHM config, so /api/config/client is given a `dhm`
 * block with profile: true (as #959's suite does); nothing reaches a real
 * network.
 *
 * SHOTS_DIR, when set, receives JPEG screenshots.
 *
 * Usage:
 *   BASE_URL=http://localhost:13581 node test-issue-1256-landscape-popup-nav-e2e.js
 */
'use strict';
const path = require('path');
const { chromium } = require('playwright');

const BASE = process.env.BASE_URL || 'http://localhost:13581';
const SHOTS = process.env.SHOTS_DIR || '';
const PROFILE_PATH = '/api/terrain/profile';
const DHM_BLOCK = {
  enabled: true, url: '/api/map/dhm/wms', layer: 'dhm_terraen_skyggekort', minZoom: 7, maxZoom: 19, profile: true,
  bounds: [[54.4265, 7.99125], [57.778, 15.5995]], attribution: 'DHM test attribution',
  datasetName: 'Danmarks Højdemodel', datasetUrl: 'https://dataforsyningen.dk/data/930',
  licenseName: 'CC BY 4.0', licenseUrl: 'https://creativecommons.org/licenses/by/4.0/',
  attributionDerived: 'DHM test attribution — derived', overlays: [],
};
const PNG_1X1 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGM4ceIEAAS0AlkWLoFAAAAAAElFTkSuQmCC', 'base64');
const PROFILE = '.leaflet-popup [data-testid="node-terrain-profile"]';

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.stack || e)); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }

(async () => {
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
  console.log(`\n=== #1256 Landscape phone: map popup clear of the bottom nav against ${BASE} ===\n`);

  async function newCtx(o) {
    const ctx = await browser.newContext({
      viewport: o.viewport, hasTouch: o.touch, isMobile: o.touch,
    });
    const rec = { errors: [], all: [] };
    await ctx.route(BASE + '/api/config/client', async (route) => {
      const response = await route.fetch();
      const config = await response.json();
      delete config.coverage;
      config.dhm = DHM_BLOCK;
      await route.fulfill({ response, json: config });
    });
    await ctx.route(url => new URL(url).pathname === PROFILE_PATH, (route) =>
      route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"not in this test"}' }));
    await ctx.route(url => new URL(url).pathname === '/api/map/dhm/wms', (route) =>
      route.fulfill({ status: 200, contentType: 'image/png', body: PNG_1X1 }));
    await ctx.route(/^https?:\/\/(?!localhost|127\.0\.0\.1)/i, (route) =>
      route.fulfill({ status: 200, contentType: 'image/png', body: PNG_1X1 }));
    await ctx.addInitScript((theme) => {
      try {
        localStorage.setItem('meshcore-theme', theme);
        localStorage.setItem('meshcore-map-clustering', 'false');
        ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh']
          .forEach(k => localStorage.setItem('meshcore-gesture-hints-' + k, 'seen'));
      } catch (_) {}
      window.__maps = [];
      let realL;
      Object.defineProperty(window, 'L', {
        configurable: true,
        get() { return realL; },
        set(v) {
          realL = v;
          if (v && v.Map && v.Map.addInitHook) v.Map.addInitHook(function () { window.__maps.push(this); });
        },
      });
    }, o.theme);
    const page = await ctx.newPage();
    page.on('pageerror', e => rec.errors.push(String(e)));
    page.on('request', r => rec.all.push(r.url()));
    return { ctx, page, rec };
  }

  async function coldMap(page) {
    await page.goto(`${BASE}/#/map`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#leaflet-map[data-loaded="true"]', { timeout: 30000 });
    await page.evaluate(() => window.MeshConfigReady);
    await page.waitForSelector('.leaflet-marker-icon', { timeout: 15000 });
    await page.waitForSelector('[data-testid="map-profile-toggle"]', { timeout: 15000 });
    await page.waitForTimeout(800);
  }

  /* pickMarker marks the node marker nearest the map's middle in its lower
   * half that a finger can hit (the popup opens upward from it, so it needs
   * the map's full height), and answers its key and name. */
  async function pickMarker(page) {
    const n = await page.evaluate(() => {
      const map = window.__maps[window.__maps.length - 1];
      const box = map.getContainer().getBoundingClientRect();
      const found = [];
      map.eachLayer((l) => {
        if (!l._icon || !l._nodeKey || !l.getPopup || !l.getPopup()) return;
        if (String(l.getPopup().getContent() || '').indexOf('href="#/nodes/') < 0) return;
        const r = l._icon.getBoundingClientRect();
        const x = r.left + r.width / 2, y = r.top + r.height / 2;
        if (x < box.left + 80 || x > box.right - 80 || y < box.top + box.height * 0.5 || y > box.bottom - 30) return;
        const hit = document.elementFromPoint(x, y);
        if (!hit || !(hit === l._icon || l._icon.contains(hit))) return;
        found.push({ l, d: Math.abs(x - box.left - box.width / 2) });
      });
      found.sort((a, b) => a.d - b.d);
      if (!found.length) return null;
      found[0].l._icon.setAttribute('data-test-marker', '1');
      return String(found[0].l._nodeKey).toLowerCase();
    });
    assert(n, 'no node marker to tap in the lower half of the map');
    return n;
  }

  /* settled waits until sel holds still for two polls, then answers its
   * box, the map's and the bottom nav's, what a finger at its middle hits,
   * and the popup's scroll state. */
  async function settled(page, sel) {
    const t0 = Date.now();
    let prev = null;
    for (;;) {
      const b = await page.evaluate((s) => {
        const e = document.querySelector(s);
        if (!e) return null;
        const r = e.getBoundingClientRect();
        const x = r.left + r.width / 2, y = r.top + r.height / 2;
        const hit = document.elementFromPoint(x, y);
        const nav = document.querySelector('.bottom-nav');
        const nb = nav && nav.getBoundingClientRect();
        const mb = document.getElementById('leaflet-map').getBoundingClientRect();
        const pop = document.querySelector('.leaflet-popup').getBoundingClientRect();
        const content = document.querySelector('.leaflet-popup-content');
        const tools = document.querySelector('.leaflet-popup .map-popup-tools');
        const wrap = document.querySelector('.leaflet-popup-content-wrapper');
        return {
          x, y, top: r.top, bottom: r.bottom, left: r.left, right: r.right,
          onTarget: !!hit && (hit === e || e.contains(hit)),
          hit: hit ? hit.tagName + '.' + String(hit.className && hit.className.baseVal != null ? hit.className.baseVal : hit.className) : null,
          navTop: nb && nb.height ? nb.top : null,
          map: { top: mb.top, bottom: mb.bottom, left: mb.left, right: mb.right },
          popup: { top: pop.top, bottom: pop.bottom },
          scrolled: content.classList.contains('leaflet-popup-scrolled'),
          overflow: content.scrollHeight - content.clientHeight,
          toolsPosition: getComputedStyle(tools).position,
          toolsBg: getComputedStyle(tools).backgroundColor,
          wrapBg: getComputedStyle(wrap).backgroundColor,
          theme: document.documentElement.getAttribute('data-theme'),
        };
      }, sel);
      if (b && prev && Math.abs(prev.x - b.x) < 0.5 && Math.abs(prev.y - b.y) < 0.5) return b;
      if (Date.now() - t0 > 8000) throw new Error(`${sel} never settled: ${JSON.stringify(b)}`);
      prev = b;
      await page.waitForTimeout(150);
    }
  }

  async function openPopup(page, o) {
    const r = await page.$eval('[data-test-marker]', e => { const b = e.getBoundingClientRect(); return { x: b.left + b.width / 2, y: b.top + b.height / 2 }; });
    if (o.touch) await page.touchscreen.tap(r.x, r.y); else await page.mouse.click(r.x, r.y);
    await page.waitForSelector(PROFILE, { timeout: 8000 });
    await page.waitForFunction(() => {
      const m = window.__maps[window.__maps.length - 1];
      return !(m._panAnim && m._panAnim._inProgress);
    }, null, { timeout: 5000 });
    await page.waitForTimeout(300);
  }

  async function profileOpens(page, o, b, key) {
    if (o.touch) await page.touchscreen.tap(b.x, b.y); else await page.mouse.click(b.x, b.y);
    await page.waitForSelector('[data-testid="tp-panel"].is-open', { timeout: 10000 });
    const s = await page.evaluate(() => ({
      hash: location.hash,
      pressed: document.querySelector('[data-testid="map-profile-toggle"]').getAttribute('aria-pressed'),
    }));
    assert(new RegExp('[?&]profile=' + key + '(&|$)').test(s.hash), 'address bar: ' + s.hash);
    assert(s.pressed === 'true', 'the profile tool is not armed: ' + JSON.stringify(s));
  }

  function clean(rec) {
    const real = rec.all.filter(u => !/^(https?:\/\/(localhost|127\.0\.0\.1)[:/]|data:|blob:)/i.test(u))
      .filter(u => /dataforsyningen|amazonaws|copernicus/i.test(u));
    assert(real.length === 0, 'a request reached a real upstream: ' + real.join(', '));
    assert(rec.errors.length === 0, 'page errors: ' + rec.errors.join(' | '));
  }

  async function shot(page, name) {
    if (!SHOTS) return;
    await page.screenshot({ path: path.join(SHOTS, name), type: 'jpeg', quality: 60 });
  }

  // ── 1: landscape phones, light and dark ───────────────────────────────────
  for (const vp of [{ width: 640, height: 360 }, { width: 740, height: 360 }]) {
    for (const theme of ['light', 'dark']) {
      const o = { viewport: vp, touch: true, theme, label: `landscape ${vp.width}×${vp.height} ${theme}` };
      const { ctx, page, rec } = await newCtx(o);
      try {
        await coldMap(page);
        const key = await pickMarker(page);
        await openPopup(page, o);
        let b = null;
        await step(`${o.label}: the Terrain profile chip is above the bottom nav and under a finger`, async () => {
          b = await settled(page, PROFILE);
          await shot(page, `1256-${vp.width}x${vp.height}-${theme}.jpg`);
          assert(b.theme === theme, 'theme: ' + b.theme);
          assert(b.navTop != null, 'no bottom nav at this size');
          assert(b.bottom <= b.navTop, `chip ${b.top}..${b.bottom} reaches under the nav at ${b.navTop}`);
          assert(b.onTarget, 'a finger at the chip\'s middle hits ' + b.hit);
        });
        await step(`${o.label}: the popup lies inside the map and its content scrolls`, async () => {
          assert(b, 'no measurement');
          assert(b.popup.top >= b.map.top && b.popup.bottom <= b.map.bottom,
            `popup ${b.popup.top}..${b.popup.bottom} outside the map ${b.map.top}..${b.map.bottom}`);
          assert(b.scrolled && b.overflow > 0, 'content does not scroll: ' + JSON.stringify({ scrolled: b.scrolled, overflow: b.overflow }));
          assert(b.toolsPosition === 'sticky', 'action row: ' + b.toolsPosition);
          assert(b.toolsBg === b.wrapBg, `action row background ${b.toolsBg} is not the popup's ${b.wrapBg}`);
        });
        await step(`${o.label}: tapping Terrain profile opens the profile for that node`, async () => {
          assert(b && b.onTarget, 'the chip is not tappable');
          await profileOpens(page, o, b, key);
        });
        await step(`${o.label}: no page error, nothing leaves localhost`, async () => clean(rec));
      } finally {
        await ctx.close();
      }
    }
  }

  // ── 2: portrait phone and desktop, unchanged ──────────────────────────────
  for (const o of [
    { viewport: { width: 375, height: 560 }, touch: true, theme: 'light', label: 'portrait 375×560' },
    { viewport: { width: 1280, height: 800 }, touch: false, theme: 'light', label: 'desktop 1280×800' },
  ]) {
    const { ctx, page, rec } = await newCtx(o);
    try {
      await coldMap(page);
      const key = await pickMarker(page);
      await openPopup(page, o);
      let b = null;
      await step(`${o.label}: the popup is as before: no scroll, action row not sticky, chip inside the map`, async () => {
        b = await settled(page, PROFILE);
        await shot(page, `1256-${o.viewport.width}x${o.viewport.height}.jpg`);
        assert(!b.scrolled && b.overflow <= 0, 'content scrolls: ' + JSON.stringify({ scrolled: b.scrolled, overflow: b.overflow }));
        assert(b.toolsPosition !== 'sticky', 'action row is sticky');
        assert(b.popup.top >= b.map.top && b.popup.bottom <= b.map.bottom,
          `popup ${b.popup.top}..${b.popup.bottom} outside the map ${b.map.top}..${b.map.bottom}`);
        if (b.navTop != null) assert(b.bottom <= b.navTop, `chip reaches under the nav at ${b.navTop}`);
        assert(b.onTarget, 'the pointer at the chip\'s middle hits ' + b.hit);
      });
      await step(`${o.label}: Terrain profile opens the profile for that node`, async () => {
        assert(b && b.onTarget, 'the chip is not under the pointer');
        await profileOpens(page, o, b, key);
      });
      await step(`${o.label}: no page error, nothing leaves localhost`, async () => clean(rec));
    } finally {
      await ctx.close();
    }
  }

  await browser.close();
  console.log(`\n${passed} passed, ${failed} failed\n`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
