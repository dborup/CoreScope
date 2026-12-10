/**
 * E2E (#1033 item 3): a terrain profile started from a node opens at
 * street zoom, centred on that node.
 *
 * Before, "Terrain profile" in a node's Map popup (and node detail's half
 * link) only panned to A: from the instance's country view (zoom 7) A was
 * a dot among hundreds, and zooming in elsewhere to pick B lost it. Now
 * the map centres on A at zoom 11 or closer.
 *
 * Same harness as test-issue-959-popup-actions-e2e.js: the client config
 * gets the `dhm` block the Go server sends when the profile is on, and
 * nothing reaches a real network. Real clicks on a 1280x800 desktop and
 * real taps on a 375x560 touch phone (light) and a 360x640 touch phone
 * (dark). Asserts, per viewport:
 *   0. the issue's own path: node page → the "Terrain profile" chip
 *      (#/map?profile=<key>, no lat/lon/zoom) from a stored view at zoom 7
 *      opens at zoom ≥ 11, centred on A, A clear of the panel, and the
 *      viewer's stored view untouched;
 *   1. from a stored view at zoom 7: popup → Terrain profile → zoom ≥ 11,
 *      the map centred on A, the A marker inside the map and clear of the
 *      panel and the map's buttons, the picker armed for B ("Now pick
 *      the other end"), and the move to A not saved as the viewer's view
 *      (#794: the stored view is the one from just before the tap);
 *   2. a viewer already at zoom 13 is not zoomed out;
 *   3. a link that names its own lat/lon/zoom keeps that zoom (here 9);
 *   4. the profile between two picked points is unchanged: a two-node link
 *      fits both ends (both inside the map, zoom below 11 for ends ~280 km
 *      apart), not the street zoom of a single node;
 *   5. no page error.
 *
 * Every navigation and wait runs inside a step, so a timeout fails that
 * step (and the steps that need its result), not the whole suite.
 *
 * Usage:
 *   BASE_URL=http://localhost:13581 node test-issue-1033-profile-zoom-e2e.js
 */
'use strict';
const { chromium } = require('playwright');

const BASE = process.env.BASE_URL || 'http://localhost:13581';
const START_ZOOM = 11;
const DHM_BLOCK = {
  enabled: true, url: '/api/map/dhm/wms', layer: 'dhm_terraen_skyggekort',
  minZoom: 7, maxZoom: 19, profile: true,
  bounds: [[54.4265, 7.99125], [57.778, 15.5995]],
  attribution: 'Indeholder data fra Klimadatastyrelsen, Danmarks Højdemodel, CC BY 4.0',
};
const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGM4ceIEAAS0AlkWLoFAAAAAAElFTkSuQmCC',
  'base64');
const PROFILE = '.leaflet-popup [data-testid="node-terrain-profile"]';
const PANEL = '[data-testid="tp-panel"]';
const CHIP = '.node-full-card [data-testid="node-terrain-profile"]';

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + e.message); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }

// A live centre comes back through Leaflet's pixel rounding, so places
// are compared in Web Mercator pixels at the map's zoom: within 2 px.
function px(v, z) {
  const s = 256 * Math.pow(2, z), r = v.lat * Math.PI / 180;
  return [s * (v.lng + 180) / 360, s * (1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2];
}
function samePlace(a, b, z) { const p = px(a, z), q = px(b, z); return Math.hypot(p[0] - q[0], p[1] - q[1]) <= 2; }

(async () => {
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
  console.log(`\n=== #1033 terrain profile from a node opens at street zoom against ${BASE} ===\n`);

  async function newCtx(o) {
    o = o || {};
    const ctx = await browser.newContext({
      viewport: o.viewport || { width: 1280, height: 800 },
      hasTouch: !!o.touch, isMobile: !!o.touch,
    });
    const rec = { profile: 0, errors: [] };
    await ctx.route(BASE + '/api/config/client', async (route) => {
      const response = await route.fetch();
      const config = await response.json();
      config.dhm = DHM_BLOCK;
      delete config.coverage;
      await route.fulfill({ response, json: config });
    });
    await ctx.route(url => new URL(url).pathname === '/api/terrain/profile', (route) => {
      rec.profile++;
      return route.fulfill({ status: 503, contentType: 'application/json', body: '{"error":"not in this test"}' });
    });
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
    }, o.theme || 'light');
    const page = await ctx.newPage();
    page.on('pageerror', e => rec.errors.push(String(e)));
    return { ctx, page, rec };
  }

  // Every fixture node with a real fix, by the API.
  const nodes = await (async () => {
    const { ctx, page } = await newCtx();
    await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
    const list = await page.evaluate(async () => {
      const d = await (await fetch('/api/nodes?limit=2000')).json();
      return (d.nodes || d).map(n => ({ pk: String(n.public_key || '').toLowerCase(), name: n.name, lat: n.lat, lon: n.lon }));
    });
    await ctx.close();
    return list.filter(n => n.lat != null && n.lon != null && !(n.lat === 0 && n.lon === 0)
      && /^[0-9a-f]{64}$/.test(n.pk) && n.name);
  })();
  assert(nodes.length >= 2, 'the fixture needs nodes with a fix');
  const byKey = new Map(nodes.map(n => [n.pk, n]));
  const mid = {
    lat: nodes.reduce((s, n) => s + n.lat, 0) / nodes.length,
    lng: nodes.reduce((s, n) => s + n.lon, 0) / nodes.length,
  };

  async function storedView(page) { return page.evaluate(() => localStorage.getItem('map-view')); }
  async function liveView(page) {
    return page.evaluate(() => {
      const m = window.__mc_map, c = m.getCenter();
      return { lat: c.lat, lng: c.lng, zoom: m.getZoom() };
    });
  }

  /* openMap loads #/map (hash) with the stored view vs written first, and
   * waits for the markers and the profile tool. */
  async function openMap(page, hash, vs) {
    await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
    await page.evaluate((v) => { if (v) localStorage.setItem('map-view', v); else localStorage.removeItem('map-view'); }, vs || null);
    await page.goto(`${BASE}/${hash}`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#leaflet-map[data-loaded="true"]', { timeout: 30000 });
    await page.evaluate(() => window.MeshConfigReady);
    await page.waitForSelector('[data-testid="map-profile-toggle"]', { timeout: 15000 });
    await page.waitForSelector('.leaflet-marker-icon', { timeout: 15000 });
    await page.waitForTimeout(600);
  }

  /* settledBox waits until sel holds still and a finger at its middle
   * lands on it, then answers its middle. */
  async function settledBox(page, sel) {
    const t0 = Date.now();
    let prev = null;
    for (;;) {
      const b = await page.evaluate((s) => {
        const e = document.querySelector(s);
        if (!e) return null;
        const r = e.getBoundingClientRect();
        const x = r.left + r.width / 2, y = r.top + r.height / 2;
        const hit = document.elementFromPoint(x, y);
        return { x, y, onTarget: !!hit && (hit === e || e.contains(hit)) };
      }, sel);
      if (b && b.onTarget && prev && Math.abs(prev.x - b.x) < 0.5 && Math.abs(prev.y - b.y) < 0.5) return b;
      if (Date.now() - t0 > 8000) throw new Error(`${sel} never settled under a finger: ${JSON.stringify(b)}`);
      prev = b;
      await page.waitForTimeout(120);
    }
  }
  async function tap(page, sel, touch) {
    await page.$eval(sel, e => e.scrollIntoView({ block: 'center' }));
    const b = await settledBox(page, sel);
    if (touch) await page.touchscreen.tap(b.x, b.y); else await page.mouse.click(b.x, b.y);
  }

  /* pickMarker marks the node marker nearest the map's middle that a finger
   * can hit, with room for its popup above it, and answers its node. */
  async function pickMarker(page) {
    const key = await page.evaluate(() => {
      const map = window.__mc_map;
      const size = map.getSize();
      const box = map.getContainer().getBoundingClientRect();
      const found = [];
      map.eachLayer((l) => {
        if (!l._icon || !l._nodeKey || !l.getPopup || !l.getPopup()) return;
        if (String(l.getPopup().getContent() || '').indexOf('href="#/nodes/') < 0) return;
        const r = l._icon.getBoundingClientRect();
        const x = r.left + r.width / 2, y = r.top + r.height / 2;
        if (x < box.left + 60 || x > box.left + size.x - 60 || y > box.top + size.y - 40 || y < box.top + size.y * 0.45) return;
        const hit = document.elementFromPoint(x, y);
        if (!hit || !(hit === l._icon || l._icon.contains(hit))) return;
        found.push({ l, d: Math.hypot(x - box.left - size.x / 2, y - box.top - size.y / 2) });
      });
      found.sort((a, b) => a.d - b.d);
      if (!found.length) return null;
      document.querySelectorAll('[data-test-marker]').forEach(e => e.removeAttribute('data-test-marker'));
      found[0].l._icon.setAttribute('data-test-marker', '1');
      return String(found[0].l._nodeKey).toLowerCase();
    });
    assert(key && byKey.has(key), 'no node marker to tap: ' + key);
    return byKey.get(key);
  }

  async function profileFromPopup(page, touch) {
    const node = await pickMarker(page);
    await tap(page, '[data-test-marker]', touch);
    await page.waitForSelector(PROFILE, { timeout: 5000 });
    await page.waitForFunction(() => !(window.__mc_map._panAnim && window.__mc_map._panAnim._inProgress), null, { timeout: 5000 });
    await page.waitForTimeout(400);
    // Leaflet's pan to fit the popup is the viewer's own move, and saved.
    const before = await storedView(page);
    await tap(page, PROFILE, touch);
    await page.waitForSelector(PANEL + '.is-open', { timeout: 10000 });
    await page.waitForFunction(() => !(window.__mc_map._panAnim && window.__mc_map._panAnim._inProgress), null, { timeout: 5000 });
    await page.waitForTimeout(500);
    return { node, before };
  }

  /* endBox: whether an end marker's middle is inside the map and clear of
   * the panel and the map's buttons. (A lone first end is not interactive,
   * so a hit test would fall through it to the map.) */
  function endBox(page, side) {
    return page.evaluate((side) => {
      const e = document.querySelector('.tp-end-marker-' + side);
      if (!e) return null;
      const r = e.getBoundingClientRect(), m = document.getElementById('leaflet-map').getBoundingClientRect();
      const x = r.left + r.width / 2, y = r.top + r.height / 2;
      const over = Array.from(document.querySelectorAll('[data-testid="tp-panel"], .leaflet-control, .map-profile-toggle, .map-controls-toggle, .map-profile-hint'))
        .filter((c) => { const b = c.getBoundingClientRect(); return b.width && b.height && x >= b.left && x <= b.right && y >= b.top && y <= b.bottom; })
        .map(c => c.getAttribute('data-testid') || c.className);
      return { inMap: x >= m.left && x <= m.right && y >= m.top && y <= m.bottom, clear: over.length === 0, over };
    }, side);
  }

  /* zoomedOnA asserts the map at zoom ≥ START_ZOOM, centred on node. */
  async function zoomedOnA(page, node) {
    const v = await liveView(page);
    assert(v.zoom >= START_ZOOM, 'zoom ' + v.zoom + ', want ≥ ' + START_ZOOM);
    assert(samePlace(v, { lat: node.lat, lng: node.lon }, v.zoom), 'map at ' + JSON.stringify(v) + ', A at ' + [node.lat, node.lon]);
  }
  function need(x, what) { assert(x, 'not run: ' + what + ' failed'); return x; }

  for (const o of [
    { label: '1280x800', viewport: { width: 1280, height: 800 }, touch: false },
    { label: '375x560 touch', viewport: { width: 375, height: 560 }, touch: true },
    { label: '360x640 touch dark', viewport: { width: 360, height: 640 }, touch: true, theme: 'dark' },
  ]) {
    const { ctx, page, rec } = await newCtx(o);
    try {
      const V7 = JSON.stringify({ lat: mid.lat, lng: mid.lng, zoom: 7 });
      const V13 = JSON.stringify({ lat: nodes[0].lat, lng: nodes[0].lon, zoom: 13 });
      const n0 = nodes[0];

      // 0. The issue's path: node page → Terrain profile chip.
      let chipped = false;
      await step(`${o.label}: node page → Terrain profile chip (#/map?profile=<key>) from zoom 7 opens at zoom ≥ ${START_ZOOM}, centred on A`, async () => {
        await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
        await page.evaluate((v) => localStorage.setItem('map-view', v), V7);
        await page.goto(`${BASE}/#/nodes/${n0.pk}`, { waitUntil: 'domcontentloaded' });
        await page.waitForSelector(CHIP, { timeout: 30000 });
        await page.evaluate(() => window.MeshConfigReady);
        const href = await page.$eval(CHIP, e => e.getAttribute('href'));
        assert(href === '#/map?profile=' + n0.pk, 'chip href = ' + href);
        await tap(page, CHIP, o.touch);
        await page.waitForSelector('#leaflet-map[data-loaded="true"]', { timeout: 30000 });
        await page.waitForSelector(PANEL + '.is-open', { timeout: 15000 });
        await page.waitForFunction(() => !(window.__mc_map._panAnim && window.__mc_map._panAnim._inProgress), null, { timeout: 5000 });
        await page.waitForTimeout(500);
        chipped = true;
        await zoomedOnA(page, n0);
      });
      await step(`${o.label}: after the chip, A is inside the map, clear of the panel, and the stored view is untouched`, async () => {
        need(chipped, 'the chip step');
        const a = await endBox(page, 'a');
        assert(a && a.inMap && a.clear, 'A marker: ' + JSON.stringify(a));
        const s = await storedView(page);
        assert(s === V7, 'stored view = ' + s + ', want ' + V7);
        if (o.theme === 'dark') {
          const t = await page.evaluate(() => document.documentElement.getAttribute('data-theme'));
          assert(t === 'dark', 'theme = ' + t);
        }
      });

      // 1. From a country view, through the popup.
      let popped = null;
      await step(`${o.label}: setup — the map opens at the stored zoom 7`, async () => {
        await openMap(page, '#/map', V7);
        const v = await liveView(page);
        assert(v.zoom === 7, 'zoom ' + v.zoom);
      });
      await step(`${o.label}: popup → Terrain profile from zoom 7 opens at zoom ≥ ${START_ZOOM}, centred on A`, async () => {
        popped = await profileFromPopup(page, o.touch);
        await zoomedOnA(page, popped.node);
      });
      await step(`${o.label}: A is marked inside the map, clear of the panel, and the picker waits for B`, async () => {
        const { node } = need(popped, 'the popup step');
        const a = await endBox(page, 'a');
        assert(a && a.inMap && a.clear, 'A marker: ' + JSON.stringify(a));
        const s = await page.evaluate(() => {
          const h = document.querySelector('[data-testid="map-profile-hint"]');
          return { hint: h && !h.hidden ? h.textContent : '', picking: !!document.querySelector('.leaflet-container.tp-picking'), hash: location.hash };
        });
        assert(/other end/.test(s.hint), 'hint: ' + s.hint);
        assert(s.picking, 'the picker is not armed for B');
        assert(new RegExp('[?&]profile=' + node.pk + '(&|$)').test(s.hash), 'address bar: ' + s.hash);
        assert(rec.profile === 0, 'a profile request before B');
      });
      await step(`${o.label}: the zoom to A is not saved over the viewer's stored view (#794)`, async () => {
        const { before } = need(popped, 'the popup step');
        const s = await storedView(page);
        assert(s === before && JSON.parse(s).zoom === 7, 'stored view = ' + s + ', want ' + before);
      });

      // 2. A viewer already closer in.
      await step(`${o.label}: a viewer at zoom 13 is not zoomed out`, async () => {
        await openMap(page, '#/map', V13);
        await profileFromPopup(page, o.touch);
        const v = await liveView(page);
        assert(v.zoom === 13, 'zoom ' + v.zoom + ', want 13');
      });

      // 3. A link with its own view.
      await step(`${o.label}: a half link with lat/lon/zoom=9 keeps zoom 9`, async () => {
        await openMap(page, `#/map?profile=${n0.pk}&lat=${n0.lat}&lon=${n0.lon}&zoom=9`, V7);
        await page.waitForSelector(PANEL + '.is-open', { timeout: 10000 });
        await page.waitForTimeout(500);
        const v = await liveView(page);
        assert(v.zoom === 9, 'zoom ' + v.zoom + ', want 9');
        const a = await endBox(page, 'a');
        assert(a && a.inMap, 'A marker: ' + JSON.stringify(a));
      });

      // 4. Two picked points: the fit is unchanged.
      const south = nodes.reduce((p, n) => (n.lat < p.lat ? n : p));
      const north = nodes.reduce((p, n) => (n.lat > p.lat ? n : p));
      await step(`${o.label}: a two-point profile still fits both ends, not a node's street zoom`, async () => {
        await openMap(page, `#/map?profile=${south.pk},${north.pk}`, V13);
        await page.waitForSelector(PANEL + '.is-open', { timeout: 10000 });
        await page.waitForTimeout(800);
        const v = await liveView(page);
        assert(v.zoom < START_ZOOM, 'zoom ' + v.zoom + ' for ends ' + [south.lat, north.lat] + ' apart');
        for (const side of ['a', 'b']) {
          const e = await endBox(page, side);
          assert(e && e.inMap, side.toUpperCase() + ' marker: ' + JSON.stringify(e));
        }
      });

      await step(`${o.label}: no page errors`, async () => {
        assert(rec.errors.length === 0, rec.errors.join(' | '));
      });
    } finally { await ctx.close(); }
  }

  await browser.close();
  console.log(`\n#1033 profile zoom E2E: ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
