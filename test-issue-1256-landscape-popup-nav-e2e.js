/**
 * E2E (#1256): on a landscape phone a node's map popup stays clear of the
 * bottom nav, so every action in it can be tapped.
 *
 * At 640×360 and 740×360 the map is about 250 px tall (header above, the
 * bottom nav below) and a node popup with its actions is taller. Before
 * the fix the popup ran past the map's bottom edge, and the Terrain profile
 * chip lay under the bottom nav: a tap at its middle hit the nav. The
 * content is now capped and scrolls, and its footer (View Node, Show
 * Neighbors and the actions) stays in view (PR#1264 review F1).
 *
 * Asserts, from a cold #/map with real taps (touch, mobile UA):
 *   1. 640×360 and 740×360, light and dark, with the action row: the popup
 *      ends above the map credit, its content scrolls, and View Node, Show
 *      Neighbors and Terrain profile are all in view, wholly above the
 *      bottom nav and under a finger at their middle; the sticky footer has
 *      the popup's own (themed) background; tapping the chip opens the
 *      profile with that node as A;
 *   2. 640×360 and 740×360 without an action row (no DHM profile, no
 *      coverage, as on the CI server): the popup is capped as well (it ends
 *      above the map credit: review F3, the refit on open), View Node and
 *      Show Neighbors are in view and under a finger, and a tap on them
 *      works (#/nodes/<key>; the neighbours are selected);
 *   3. portrait 375×560 and 360×640 (touch) and desktop 1280×800 (mouse):
 *      the popup is as before, its content does not scroll and its footer
 *      is not sticky; the chip and both links are inside the map and under
 *      the pointer, and the chip opens the profile;
 *   4. a phone turned with the popup open (review N1): 640×360 -> 360×640
 *      -> 640×360, and 360×640 -> 640×360; the cap is the new map's (no
 *      scroll in portrait; capped, everything in view above the nav, in
 *      landscape);
 *   5. no page error, and no request leaves localhost.
 *
 * The CI server has no DHM config, so /api/config/client is given a `dhm`
 * block with profile: true (as #959's suite does) where a case needs the
 * action row; nothing reaches a real network.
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
      if (o.actions === false) delete config.dhm;
      else config.dhm = DHM_BLOCK;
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

  async function coldMap(page, o) {
    await page.goto(`${BASE}/#/map`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#leaflet-map[data-loaded="true"]', { timeout: 30000 });
    await page.evaluate(() => window.MeshConfigReady);
    await page.waitForSelector('.leaflet-marker-icon', { timeout: 15000 });
    if (o.actions !== false) await page.waitForSelector('[data-testid="map-profile-toggle"]', { timeout: 15000 });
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

  const VIEW = '.leaflet-popup .map-popup-links a[href^="#/nodes/"]';
  const NEIGH = '.leaflet-popup .map-popup-links [data-show-neighbors]';

  /* measure answers the popup's box, the map's, the bottom nav's top and
   * the map credit's box, the content's scroll state, the footer's style,
   * and for the chip (when there is one) and both links: their box and
   * what a finger at their middle hits. */
  function measure(page) {
    return page.evaluate(([chip, view, neigh]) => {
      const box = (e) => { const r = e.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, left: r.left, right: r.right }; };
      const target = (s) => {
        const e = document.querySelector(s);
        if (!e) return null;
        const b = box(e), x = (b.left + b.right) / 2, y = (b.top + b.bottom) / 2;
        const hit = document.elementFromPoint(x, y);
        return Object.assign(b, { x, y, onTarget: !!hit && (hit === e || e.contains(hit)),
          hit: hit ? hit.tagName + '.' + String(hit.className && hit.className.baseVal != null ? hit.className.baseVal : hit.className) : null });
      };
      const nav = document.querySelector('.bottom-nav');
      const nb = nav && nav.getBoundingClientRect();
      const attr = document.querySelector('#leaflet-map .leaflet-control-attribution');
      const content = document.querySelector('.leaflet-popup-content');
      const foot = document.querySelector('.leaflet-popup .map-popup-foot');
      const wrap = document.querySelector('.leaflet-popup-content-wrapper');
      return {
        chip: target(chip), view: target(view), neigh: target(neigh),
        navTop: nb && nb.height ? nb.top : null,
        map: box(document.getElementById('leaflet-map')),
        attr: attr && attr.offsetHeight ? box(attr) : null,
        popup: box(document.querySelector('.leaflet-popup')),
        content: box(content),
        scrolled: content.classList.contains('leaflet-popup-scrolled'),
        overflow: content.scrollHeight - content.clientHeight,
        footPosition: foot ? getComputedStyle(foot).position : null,
        footBg: foot ? getComputedStyle(foot).backgroundColor : null,
        wrapBg: getComputedStyle(wrap).backgroundColor,
        theme: document.documentElement.getAttribute('data-theme'),
      };
    }, [PROFILE, VIEW, NEIGH]);
  }

  /* settled waits until the popup and its links hold still for two polls
   * and answers measure(). */
  async function settled(page) {
    const t0 = Date.now();
    let prev = null;
    for (;;) {
      const b = await page.$(VIEW) ? await measure(page) : null;
      if (b && prev && Math.abs(prev.view.y - b.view.y) < 0.5 && Math.abs(prev.popup.top - b.popup.top) < 0.5 &&
          Math.abs(prev.popup.left - b.popup.left) < 0.5) return b;
      if (Date.now() - t0 > 8000) throw new Error('the popup never settled: ' + JSON.stringify(b));
      prev = b;
      await page.waitForTimeout(150);
    }
  }

  async function openPopup(page, o) {
    const r = await page.$eval('[data-test-marker]', e => { const b = e.getBoundingClientRect(); return { x: b.left + b.width / 2, y: b.top + b.height / 2 }; });
    if (o.touch) await page.touchscreen.tap(r.x, r.y); else await page.mouse.click(r.x, r.y);
    await page.waitForSelector(o.actions === false ? VIEW : PROFILE, { timeout: 8000 });
    await page.waitForFunction(() => {
      const m = window.__maps[window.__maps.length - 1];
      return !(m._panAnim && m._panAnim._inProgress);
    }, null, { timeout: 5000 });
    await page.waitForTimeout(300);
  }

  /* reachable asserts that each of what (chip, view, neigh) is in the
   * popup's visible content, wholly above the bottom nav and under a
   * finger at its middle, and that the popup lies in the map above its
   * credit. */
  function reachable(b, what) {
    const j = JSON.stringify;
    assert(b.popup.top >= b.map.top && b.popup.bottom <= b.map.bottom,
      `popup ${b.popup.top}..${b.popup.bottom} outside the map ${b.map.top}..${b.map.bottom}`);
    if (b.attr) assert(b.popup.bottom <= b.attr.top + 0.5, `popup ends at ${b.popup.bottom}, over the map credit at ${b.attr.top}`);
    for (const k of what) {
      const t = b[k];
      assert(t, k + ' is not in the popup');
      assert(t.top >= b.content.top - 0.5 && t.bottom <= b.content.bottom + 0.5,
        `${k} ${t.top}..${t.bottom} is scrolled out of the popup's content ${b.content.top}..${b.content.bottom}`);
      if (b.navTop != null) assert(t.bottom <= b.navTop, `${k} ${t.top}..${t.bottom} reaches under the nav at ${b.navTop}`);
      assert(t.onTarget, `a finger at ${k}'s middle hits ${t.hit} ${j({ x: t.x, y: t.y })}`);
    }
  }

  async function tapAt(page, o, t) {
    if (o.touch) await page.touchscreen.tap(t.x, t.y); else await page.mouse.click(t.x, t.y);
  }

  async function profileOpens(page, o, b, key) {
    await tapAt(page, o, b.chip);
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

  const LANDSCAPE = [{ width: 640, height: 360 }, { width: 740, height: 360 }];

  // ── 1: landscape phones with the action row, light and dark ───────────────
  for (const vp of LANDSCAPE) {
    for (const theme of ['light', 'dark']) {
      const o = { viewport: vp, touch: true, theme, label: `landscape ${vp.width}×${vp.height} ${theme}` };
      const { ctx, page, rec } = await newCtx(o);
      try {
        await coldMap(page, o);
        const key = await pickMarker(page);
        await openPopup(page, o);
        let b = null;
        await step(`${o.label}: View Node, Show Neighbors and Terrain profile are in view above the nav, under a finger`, async () => {
          b = await settled(page);
          await shot(page, `1256-${vp.width}x${vp.height}-${theme}.jpg`);
          assert(b.theme === theme, 'theme: ' + b.theme);
          assert(b.navTop != null, 'no bottom nav at this size');
          reachable(b, ['chip', 'view', 'neigh']);
        });
        await step(`${o.label}: the content scrolls under a sticky footer on the popup's background`, async () => {
          assert(b, 'no measurement');
          assert(b.scrolled && b.overflow > 0, 'content does not scroll: ' + JSON.stringify({ scrolled: b.scrolled, overflow: b.overflow }));
          assert(b.footPosition === 'sticky', 'footer: ' + b.footPosition);
          assert(b.footBg === b.wrapBg, `footer background ${b.footBg} is not the popup's ${b.wrapBg}`);
        });
        await step(`${o.label}: tapping Terrain profile opens the profile for that node`, async () => {
          assert(b && b.chip && b.chip.onTarget, 'the chip is not tappable');
          await profileOpens(page, o, b, key);
        });
        await step(`${o.label}: no page error, nothing leaves localhost`, async () => clean(rec));
      } finally {
        await ctx.close();
      }
    }
  }

  // ── 2: landscape phones without an action row (review F1, F3) ─────────────
  for (const vp of LANDSCAPE) {
    const o = { viewport: vp, touch: true, theme: 'light', actions: false, label: `landscape ${vp.width}×${vp.height}, no action row` };
    const { ctx, page, rec } = await newCtx(o);
    try {
      await coldMap(page, o);
      const key = await pickMarker(page);
      await openPopup(page, o);
      let b = null;
      await step(`${o.label}: the popup ends above the map credit; View Node and Show Neighbors are in view, under a finger`, async () => {
        b = await settled(page);
        await shot(page, `1256-${vp.width}x${vp.height}-no-actions.jpg`);
        assert(!b.chip, 'an action row without a DHM profile');
        assert(b.attr, 'no map credit');
        reachable(b, ['view', 'neigh']);
      });
      if (vp.width === 640) {
        await step(`${o.label}: tapping Show Neighbors closes the popup and selects the node's neighbours`, async () => {
          assert(b && b.neigh && b.neigh.onTarget, 'Show Neighbors is not tappable');
          await tapAt(page, o, b.neigh);
          await page.waitForFunction(() => !document.querySelector('.leaflet-popup') &&
            getComputedStyle(document.getElementById('mcNeighborRef')).display !== 'none' &&
            document.getElementById('mcNeighbors').checked, null, { timeout: 8000 });
        });
      } else {
        await step(`${o.label}: tapping View Node opens the node's page`, async () => {
          assert(b && b.view && b.view.onTarget, 'View Node is not tappable');
          await tapAt(page, o, b.view);
          await page.waitForFunction(k => location.hash.toLowerCase().startsWith('#/nodes/' + k), key, { timeout: 8000 });
        });
      }
      await step(`${o.label}: no page error, nothing leaves localhost`, async () => clean(rec));
    } finally {
      await ctx.close();
    }
  }

  // ── 3: portrait phones and desktop, unchanged ─────────────────────────────
  for (const o of [
    { viewport: { width: 375, height: 560 }, touch: true, theme: 'light', label: 'portrait 375×560' },
    { viewport: { width: 360, height: 640 }, touch: true, theme: 'dark', label: 'portrait 360×640 dark' },
    { viewport: { width: 1280, height: 800 }, touch: false, theme: 'light', label: 'desktop 1280×800' },
  ]) {
    const { ctx, page, rec } = await newCtx(o);
    try {
      await coldMap(page, o);
      const key = await pickMarker(page);
      await openPopup(page, o);
      let b = null;
      await step(`${o.label}: the popup is as before: no scroll, footer not sticky, every action inside the map`, async () => {
        b = await settled(page);
        await shot(page, `1256-${o.viewport.width}x${o.viewport.height}.jpg`);
        assert(!b.scrolled && b.overflow <= 0, 'content scrolls: ' + JSON.stringify({ scrolled: b.scrolled, overflow: b.overflow }));
        assert(b.footPosition !== 'sticky', 'footer is sticky');
        reachable(b, ['chip', 'view', 'neigh']);
      });
      await step(`${o.label}: Terrain profile opens the profile for that node`, async () => {
        assert(b && b.chip && b.chip.onTarget, 'the chip is not under the pointer');
        await profileOpens(page, o, b, key);
      });
      await step(`${o.label}: no page error, nothing leaves localhost`, async () => clean(rec));
    } finally {
      await ctx.close();
    }
  }

  // ── 4: a phone turned with the popup open (review N1) ─────────────────────
  const PORTRAIT = { width: 360, height: 640 };
  for (const turns of [[LANDSCAPE[0], PORTRAIT, LANDSCAPE[0]], [PORTRAIT, LANDSCAPE[0]]]) {
    const o = { viewport: turns[0], touch: true, theme: 'light', label: 'turn ' + turns.map(v => v.width + '×' + v.height).join(' -> ') };
    const { ctx, page, rec } = await newCtx(o);
    try {
      await coldMap(page, o);
      await pickMarker(page);
      await openPopup(page, o);
      for (let i = 0; i < turns.length; i++) {
        const vp = turns[i], landscape = vp.width > vp.height, at = `${o.label}, at ${vp.width}×${vp.height}`;
        await step(`${at}: ${landscape ? 'capped, every action in view above the nav' : 'no scroll, every action inside the map'}`, async () => {
          if (i > 0) await page.setViewportSize(vp);
          // Leaflet measures a resized window a frame later.
          const t0 = Date.now();
          for (;;) {
            try {
              const b = await settled(page);
              assert(Math.abs(b.map.right - b.map.left - vp.width) <= 40, 'the map has not taken the new size: ' + JSON.stringify(b.map));
              assert(await page.$('.leaflet-popup'), 'the turn closed the popup');
              if (landscape) assert(b.scrolled && b.overflow > 0, 'not capped: ' + JSON.stringify({ scrolled: b.scrolled, overflow: b.overflow }));
              else assert(!b.scrolled && b.overflow <= 0, 'still capped: ' + JSON.stringify({ scrolled: b.scrolled, overflow: b.overflow }));
              reachable(b, ['chip', 'view', 'neigh']);
              break;
            } catch (e) {
              if (Date.now() - t0 > 6000) throw e;
              await page.waitForTimeout(200);
            }
          }
          await shot(page, `1256-turn-${i}-${vp.width}x${vp.height}.jpg`);
        });
      }
      await step(`${o.label}: no page error, nothing leaves localhost`, async () => clean(rec));
    } finally {
      await ctx.close();
    }
  }

  await browser.close();
  console.log(`\n${passed} passed, ${failed} failed\n`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
