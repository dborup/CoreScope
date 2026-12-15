/**
 * E2E (#1146 M1): the station photo in the Map popup, in a real browser,
 * against a running server with the CI fixture.
 *
 * The CI server runs with antenna claims off, so GET /api/antenna-claims/
 * config, GET /api/nodes/{pk}/station and the thumbnails are answered by
 * Playwright routes in the shapes of cmd/server (NodeStationResponse with
 * coverPhotoId; which photo the server names, the primary photo (#1304), and
 * the hidden node's 404 are pinned by cmd/server/station_photos_1146_test.go
 * and station_photos_1304_m1_test.go).
 * Nothing is written.
 *
 * Asserts:
 *   1. phone 375x560 touch, light, cold start on Home with real taps: Map →
 *      marker → the popup shows the cover photo (the newest, not the first
 *      listed); no /station while markers are drawn, one on the first open,
 *      none on reopening; with the #959 tool chips on, the photo, the links and the chips stay
 *      inside the map and above the bottom nav, and the photo is 72 px
 *      tall (#1146 follow-up: phones keep 72); a tap on the photo opens
 *      #/nodes/{pk}?section=node-antenna with the Station block and its
 *      photos in view;
 *   2. a repeater with no photo and a hidden node (404): nothing is added and
 *      the popup keeps its size when the answer comes;
 *   3. an answer that comes after its popup closed adds nothing; reopening
 *      uses the cached answer (no second request);
 *   4. a thumbnail that fails to load (rejected meanwhile) is taken out;
 *   5. desktop 1280x800, light and dark: the popup is as wide with the
 *      photo as before it came, the frame is the theme's --border and the
 *      photo is 120 px tall;
 *   5a. desktop 1280x1600 where the refit starts no pan: the settle step
 *      returns on a stable popup instead of waiting for a moveend;
 *   5b. tool chips and clustering on, desktop 1280x800 and 1024x600 with
 *      the 120 px photo and a landscape phone 932x430 with the 72 px one:
 *      every control is inside the map after the autopan and the popup
 *      stays open on its marker;
 *   6. phone 375x560 touch with clustering on (the default): after the
 *      photo's refit the popup fits the map with its marker in view
 *      (#1256); a pan that takes the marker out of view (less than a
 *      screen) leaves the popup open with its marker on the map; panned
 *      back it is the same popup, and a zoom out that clusters the marker
 *      still closes it (#979);
 *   7. desktop 1280x800 and phone 375x560 touch, clustering on: a popup's
 *      marker panned more than a screen away is culled and the popup closes
 *      exactly once (desktop as on master), and every marker the cluster
 *      group shows stays within a screen of the view.
 *   No page errors in any case.
 *
 * Usage:
 *   BASE_URL=http://localhost:13581 node test-issue-1146-m1-popup-photo-e2e.js
 *   E2E_SHOTS=/some/dir … also writes screenshots for browser validation.
 */
'use strict';
const path = require('path');
const { chromium } = require('playwright');
const { tapWhenSettled } = require('./tests/e2e-tap');
const { makeJpeg } = require('./tests/jpeg-fixture');

const BASE = process.env.BASE_URL || 'http://localhost:13581';
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(BASE).hostname)) throw new Error('local server only');
const SHOTS = process.env.E2E_SHOTS || '';
const POPUP = '.leaflet-popup .map-popup[data-node-popup]';
const PHOTO = POPUP + ' [data-testid="map-popup-photo"]';
const OLD = '0000000000000001', NEW = '00000000000000aa';
const STATION_RE = /^\/api\/nodes\/([0-9a-f]{64})\/station$/;
const THUMB_RE = /^\/api\/nodes\/([0-9a-f]{64})\/photo\/([0-9a-f]{16})\.jpg$/;
// The #959 tool chips (Terrain profile, Predicted reach) need config.dhm and
// config.coverage, which the CI server leaves out; o.tools turns them on in
// the shapes test-issue-959-popup-actions-e2e.js uses (review F2).
const DHM_BLOCK = {
  enabled: true, url: '/api/map/dhm/wms', layer: 'dhm_terraen_skyggekort', minZoom: 7, maxZoom: 19, profile: true,
  bounds: [[54.4265, 7.99125], [57.778, 15.5995]], attribution: 'Danmarks Højdemodel, CC BY 4.0',
  datasetName: 'Danmarks Højdemodel', datasetUrl: 'https://dataforsyningen.dk/data/930',
  licenseName: 'CC BY 4.0', licenseUrl: 'https://creativecommons.org/licenses/by/4.0/',
  attributionDerived: 'Danmarks Højdemodel, CC BY 4.0 — data bearbejdet', overlays: [],
};
const COVERAGE_BLOCK = {
  enabled: true, maxRadiusKm: 40, radiusKm: 40, resolutionM: 30, rxHeightM: 2,
  pointAntenna: { m: 2, source: 'point-default' },
  radio: { txPowerDbm: 22, antennaGainDbi: 3, rxGainDbi: 3, lossDb: 0, sensitivityDbm: -130 }, dhm: true,
};
const PNG_1X1 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGM4ceIEAAS0AlkWLoFAAAAAAElFTkSuQmCC', 'base64');

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.stack || e)); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }
const pathOf = (u) => new URL(u).pathname;
const json = (body, status) => ({ status: status || 200, contentType: 'application/json', body: JSON.stringify(body) });

const withPhotos = {
  details: { antennaType: 'omni', installation: 'mast' }, approvedAt: Date.UTC(2026, 10, 1),
  photos: [{ id: OLD, width: 480, height: 360, approvedAt: Date.UTC(2026, 10, 1) },
    { id: NEW, width: 480, height: 360, approvedAt: Date.UTC(2026, 10, 20) }],
  coverPhotoId: NEW,
};
const noPhoto = { details: { antennaType: 'omni' }, approvedAt: Date.UTC(2026, 10, 1) };

(async () => {
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
  console.log(`\n=== #1146 M1 station photo in the Map popup against ${BASE} ===\n`);

  // Two thumbnails a tester can tell apart: the cover (newest) and the first.
  const jpegPage = await browser.newPage();
  await jpegPage.goto(BASE + '/api/healthz');
  const JPEG = { [NEW]: await makeJpeg(jpegPage, 480, 360), [OLD]: await makeJpeg(jpegPage, 360, 480) };
  await jpegPage.close();

  const all = ((await (await fetch(BASE + '/api/nodes?limit=5000')).json()).nodes) || [];
  const reps = all.filter(n => n.role === 'repeater' && n.lat && n.lon && n.public_key && /^[0-9a-f]{64}$/.test(n.public_key));
  // Five repeaters at least ~300 m from any other node, so a tap at zoom 17
  // can only land on the one marker.
  const isolated = reps.filter(n => all.every(o => o === n || !o.lat || !o.lon ||
    Math.abs(o.lat - n.lat) > 0.003 || Math.abs(o.lon - n.lon) > 0.005));
  assert(isolated.length >= 5, 'fixture needs 5 isolated positioned repeaters, has ' + isolated.length);
  const [A, B, C, D, E] = isolated;
  // A: photos · B: hidden (404) · C: details, no photo · D: photos, answered late · E: photo that 404s
  const answers = { [A.public_key]: [200, withPhotos], [B.public_key]: [404, { error: 'Not found' }],
    [C.public_key]: [200, noPhoto], [D.public_key]: [200, withPhotos], [E.public_key]: [200, withPhotos] };

  /* newCtx answers config, /station and thumbnails; rec.station[pk] counts
   * /station requests; hold(pk) parks that node's answers until release. */
  async function newCtx(o) {
    const ctx = await browser.newContext({
      viewport: o.viewport, hasTouch: !!o.touch, isMobile: !!o.touch,
      colorScheme: o.theme === 'dark' ? 'dark' : 'light',
    });
    const rec = { station: {}, thumbs: [], held: {}, errors: [] };
    rec.hold = (pk) => { let open; rec.held[pk] = new Promise(r => { open = r; }); rec.held[pk].release = open; return open; };
    rec.count = (pk) => rec.station[pk] || 0;
    rec.total = () => Object.values(rec.station).reduce((a, b) => a + b, 0);
    if (o.tools) {
      await ctx.route(u => pathOf(u) === '/api/config/client', async r => {
        const response = await r.fetch();
        const config = await response.json();
        config.dhm = DHM_BLOCK; config.coverage = COVERAGE_BLOCK;
        await r.fulfill({ response, json: config });
      });
      await ctx.route(u => pathOf(u) === '/api/map/dhm/wms', r =>
        r.fulfill({ status: 200, contentType: 'image/png', body: PNG_1X1 }));
    }
    await ctx.route(u => pathOf(u) === '/api/antenna-claims/config', r =>
      r.fulfill(json({ enabled: true, detailsEnabled: true, autoApproveDetails: false, photosEnabled: true })));
    await ctx.route(u => /^\/api\/nodes\/[0-9a-f]{64}\/antenna$/.test(pathOf(u)), r =>
      r.fulfill(json({ antennaM: 12, antennaSource: 'owner', assumed: false })));
    await ctx.route(u => STATION_RE.test(pathOf(u)), async r => {
      const pk = STATION_RE.exec(pathOf(r.request().url()))[1];
      rec.station[pk] = (rec.station[pk] || 0) + 1;
      if (rec.held[pk]) await rec.held[pk];
      const [status, body] = answers[pk] || [200, { details: null }];
      return r.fulfill(json(body, status)).catch(() => {});
    });
    await ctx.route(u => THUMB_RE.test(pathOf(u)), r => {
      const [, pk, id] = THUMB_RE.exec(pathOf(r.request().url()));
      rec.thumbs.push(pk + '/' + id + new URL(r.request().url()).search);
      if (pk === E.public_key) return r.fulfill(json({ error: 'Not found' }, 404));
      return r.fulfill({ status: 200, contentType: 'image/jpeg', body: JPEG[id] });
    });
    await ctx.route(/^https?:\/\/(?!localhost|127\.0\.0\.1)/i, r => r.abort());
    await ctx.addInitScript(({ theme, cluster }) => {
      try {
        localStorage.setItem('meshcore-theme', theme);
        localStorage.setItem('meshcore-map-clustering', cluster ? 'true' : 'false');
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
    }, { theme: o.theme || 'light', cluster: !!o.cluster });
    const page = await ctx.newPage();
    page.on('pageerror', e => rec.errors.push(String(e)));
    return { ctx, page, rec };
  }

  async function mapReady(page) {
    await page.waitForSelector('#leaflet-map[data-loaded="true"]', { timeout: 30000 });
    await page.waitForSelector('.leaflet-marker-icon', { timeout: 15000 });
  }

  /* markerPoint centres the Map page's map on node n at zoom 17 and answers
   * the middle of its marker icon. */
  // markerPoint centres n at z17 and tags its icon data-e2e-marker so a
  // phone tap can go through tapWhenSettled.
  const MARKER = '.leaflet-marker-icon[data-e2e-marker]';
  async function markerPoint(page, n) {
    await page.evaluate((n) => {
      const m = window.__maps.find(x => x.getContainer().id === 'leaflet-map');
      m.closePopup();
      m.setView([n.lat, n.lon], 17, { animate: false });
    }, n);
    await page.waitForFunction((pk) => {
      const m = window.__maps.find(x => x.getContainer().id === 'leaflet-map');
      let hit = null;
      m.eachLayer(l => { if (l._nodeKey && l._nodeKey.toLowerCase() === pk && l._icon) hit = l; });
      return !!hit;
    }, n.public_key, { timeout: 10000 });
    await page.waitForTimeout(300);
    return page.evaluate((pk) => {
      const m = window.__maps.find(x => x.getContainer().id === 'leaflet-map');
      let hit = null;
      m.eachLayer(l => { if (l._nodeKey && l._nodeKey.toLowerCase() === pk && l._icon) hit = l; });
      document.querySelectorAll('[data-e2e-marker]').forEach(e => e.removeAttribute('data-e2e-marker'));
      hit._icon.setAttribute('data-e2e-marker', '1');
      const r = hit._icon.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    }, n.public_key);
  }

  async function openPopup(page, n, touch) {
    const p = await markerPoint(page, n);
    if (touch) await tapWhenSettled(page, MARKER, { minHeight: 10 }); else await page.mouse.click(p.x, p.y);
    await page.waitForFunction((a) => {
      const h = document.querySelector(a.sel + ' h3');
      return h && h.textContent === a.name;
    }, { sel: POPUP, name: n.name || 'Unknown' }, { timeout: 10000 });
    // The tool chips are mounted on open; wait for them (or their empty row).
    await page.waitForSelector(POPUP + ' .map-popup-tools', { state: 'attached', timeout: 10000 });
    await page.waitForTimeout(400);
  }

  const popupBox = (page) => page.evaluate(() => {
    const r = document.querySelector('.leaflet-popup .leaflet-popup-content').getBoundingClientRect();
    return { w: Math.round(r.width), h: Math.round(r.height) };
  });
  // controlsOnMap lists the popup's photo, links and tool chips, and the ones
  // not wholly inside the map and above the bottom nav (when it shows).
  const controlsOnMap = (page) => page.evaluate((sel) => {
    const map = document.getElementById('leaflet-map').getBoundingClientRect();
    const nav = document.querySelector('.bottom-nav');
    const bottom = Math.min(map.bottom, nav && nav.offsetParent ? nav.getBoundingClientRect().top : Infinity);
    const els = document.querySelectorAll(sel + ' [data-testid="map-popup-photo"], ' + sel + ' .map-popup-links a, ' + sel + ' .map-popup-tools [data-testid]');
    const bad = [];
    els.forEach(e => {
      const r = e.getBoundingClientRect();
      if (r.top < map.top - 0.5 || r.bottom > bottom + 0.5 || r.left < map.left - 0.5 || r.right > map.right + 0.5) {
        bad.push((e.getAttribute('data-testid') || e.textContent.trim()) + ' ' + JSON.stringify([r.top, r.bottom, r.left, r.right]));
      }
    });
    const ids = Array.prototype.map.call(els, e => e.getAttribute('data-testid') || 'link');
    return { n: els.length, ids, bad, map: [map.top, bottom] };
  }, POPUP);
  const photoHeight = (page) => page.$eval(PHOTO + ' img', i => Math.round(i.getBoundingClientRect().height));
  const closePopup = (page) => page.evaluate(() => window.__maps.find(x => x.getContainer().id === 'leaflet-map').closePopup());
  async function shot(page, name) {
    if (!SHOTS) return;
    await page.screenshot({ path: path.join(SHOTS, name + '.png') });
  }

  // ── 1. Phone: cold start, real taps, map → popup photo → Station block ──
  await step('phone 375x560 light, tool chips on: Home → Map → marker → newest photo → tap opens the Station block; one /station per node', async () => {
    const { ctx, page, rec } = await newCtx({ viewport: { width: 375, height: 560 }, touch: true, theme: 'light', tools: true });
    await page.goto(BASE + '/#/home', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('[data-bottom-nav-tab="map"]', { timeout: 15000 });
    await tapWhenSettled(page, '[data-bottom-nav-tab="map"]');
    await mapReady(page);
    await page.waitForTimeout(800);
    assert(rec.total() === 0, '/station asked while markers were drawn: ' + JSON.stringify(rec.station));

    await openPopup(page, A, true);
    await page.waitForSelector(PHOTO + ' img', { timeout: 10000 });
    const img = await page.$eval(PHOTO + ' img', i => ({ src: i.getAttribute('src'), w: i.naturalWidth, alt: i.alt }));
    assert(img.src === '/api/nodes/' + A.public_key + '/photo/' + NEW + '.jpg?size=thumb', 'not the newest photo: ' + img.src);
    assert(img.alt === 'Station photo', img.alt);
    await page.waitForFunction((s) => document.querySelector(s).naturalWidth > 0, PHOTO + ' img', { timeout: 10000 });
    assert(rec.count(A.public_key) === 1, '/station for A: ' + rec.count(A.public_key));
    assert(rec.thumbs.every(t => t.indexOf(OLD) < 0), 'the older photo was fetched: ' + rec.thumbs);
    const order = await page.$$eval(POPUP + ' > *', es => es.map(e => e.tagName + (e.className ? '.' + e.className.split(' ')[0] : '')));
    const iPhoto = order.indexOf('A.map-popup-photo'), iDl = order.indexOf('DL');
    assert(iPhoto > 0 && iPhoto === iDl - 1, 'photo not right above the <dl>: ' + order);

    // Everything tappable sits inside the map and above the bottom nav.
    await page.waitForTimeout(600); // Leaflet's autopan after the refit
    const out = await controlsOnMap(page);
    // The actions the phone criterion is about are all there: the photo, both
    // links and both #959 tool chips (review F2).
    for (const id of ['map-popup-photo', 'node-terrain-profile', 'node-predicted-reach']) {
      assert(out.ids.includes(id), id + ' not in the popup: ' + out.ids);
    }
    assert(out.n >= 5, 'too few controls found: ' + out.ids);
    assert(out.bad.length === 0, 'off the map or under the nav: ' + out.bad.join('; ') + ' map ' + out.map);
    // A phone keeps the 72 px strip; the 120 px one is desktop only.
    const h = await photoHeight(page);
    assert(h === 72, 'phone thumbnail height ' + h);
    await shot(page, 'popup-phone-light');

    // Close and reopen: the cached answer, no second request.
    await tapWhenSettled(page, '.leaflet-popup-close-button', { minHeight: 24 });
    await page.waitForSelector(POPUP, { state: 'detached', timeout: 5000 });
    await openPopup(page, A, true);
    await page.waitForSelector(PHOTO, { timeout: 5000 });
    assert(rec.count(A.public_key) === 1, 'reopen asked /station again: ' + rec.count(A.public_key));

    // A tap on the photo opens the Station block.
    await tapWhenSettled(page, PHOTO);
    await page.waitForFunction((pk) => location.hash === '#/nodes/' + pk + '?section=node-antenna', A.public_key, { timeout: 10000 });
    // #1306: the station card shows the cover photo as its thumbnail.
    await page.waitForSelector('[data-testid="ac-station"] [data-testid="station-card-thumb"] img[src$="/photo/' + NEW + '.jpg?size=thumb"]', { timeout: 15000 });
    await page.waitForFunction(() => {
      const r = document.querySelector('[data-testid="ac-station"]').getBoundingClientRect();
      return r.top >= 0 && r.top < window.innerHeight - 60;
    }, null, { timeout: 10000 });
    await shot(page, 'station-after-tap-phone-light');
    assert(rec.errors.length === 0, rec.errors.join('; '));
    await ctx.close();
  });

  // ── 2. No photo, hidden node: nothing added, the popup keeps its size ──
  for (const [name, n] of [['a repeater with details but no photo', C], ['a hidden node (/station 404)', B]]) {
    await step('phone 375x560 dark, ' + name + ': no photo and the popup does not jump', async () => {
      const { ctx, page, rec } = await newCtx({ viewport: { width: 375, height: 560 }, touch: true, theme: 'dark' });
      await page.goto(BASE + '/#/map', { waitUntil: 'domcontentloaded' });
      await mapReady(page);
      const release = rec.hold(n.public_key);
      await openPopup(page, n, true);
      assert(rec.count(n.public_key) === 1, '/station not asked on open');
      const before = await popupBox(page);
      const html = await page.$eval(POPUP, e => e.innerHTML);
      const answered = page.waitForResponse(r => STATION_RE.test(pathOf(r.url())));
      release();
      await answered;
      await page.waitForTimeout(500);
      assert(await page.locator(PHOTO).count() === 0, 'a photo was added');
      const after = await popupBox(page);
      assert(before.w === after.w && before.h === after.h, 'popup moved: ' + JSON.stringify([before, after]));
      assert(await page.$eval(POPUP, e => e.innerHTML) === html, 'the popup content changed');
      assert(rec.thumbs.length === 0, 'a thumbnail was fetched: ' + rec.thumbs);
      assert(rec.errors.length === 0, rec.errors.join('; '));
      await ctx.close();
    });
  }

  // ── 3. A late answer for a closed popup adds nothing ───────────────────
  await step('a /station answer that comes after its popup closed adds nothing; reopening uses the cache', async () => {
    const { ctx, page, rec } = await newCtx({ viewport: { width: 375, height: 560 }, touch: true, theme: 'light' });
    await page.goto(BASE + '/#/map', { waitUntil: 'domcontentloaded' });
    await mapReady(page);
    const release = rec.hold(D.public_key);
    await openPopup(page, D, true);
    await closePopup(page);
    await page.waitForSelector(POPUP, { state: 'detached', timeout: 5000 });
    const answered = page.waitForResponse(r => STATION_RE.test(pathOf(r.url())));
    release();
    await answered;
    await page.waitForTimeout(500);
    assert(await page.locator('[data-testid="map-popup-photo"]').count() === 0, 'a photo was added after close');
    assert(rec.thumbs.length === 0, 'a thumbnail was asked for a closed popup: ' + rec.thumbs);
    delete rec.held[D.public_key];
    await openPopup(page, D, true);
    await page.waitForSelector(PHOTO, { timeout: 5000 });
    assert(rec.count(D.public_key) === 1, '/station for D: ' + rec.count(D.public_key));
    assert(rec.errors.length === 0, rec.errors.join('; '));
    await ctx.close();
  });

  // ── 4. A thumbnail that fails to load is taken out ─────────────────────
  await step('a thumbnail that 404s (rejected meanwhile) is taken out of the popup', async () => {
    const { ctx, page, rec } = await newCtx({ viewport: { width: 375, height: 560 }, touch: true, theme: 'light' });
    await page.goto(BASE + '/#/map', { waitUntil: 'domcontentloaded' });
    await mapReady(page);
    await openPopup(page, E, true);
    const t0 = Date.now();
    while (!rec.thumbs.some(t => t.indexOf(E.public_key) === 0) && Date.now() - t0 < 10000) await page.waitForTimeout(100);
    assert(rec.thumbs.some(t => t.indexOf(E.public_key) === 0), 'the thumbnail was never asked');
    await page.waitForFunction((s) => !document.querySelector(s), PHOTO, { timeout: 5000 });
    assert(await page.locator(POPUP).count() === 1, 'the popup closed');
    assert(rec.errors.length === 0, rec.errors.join('; '));
    await ctx.close();
  });

  // ── 5. Desktop light and dark: width unchanged, the frame is --border ──
  for (const theme of ['light', 'dark']) {
    await step('desktop 1280x800 ' + theme + ': the popup keeps its width and the frame is --border', async () => {
      const { ctx, page, rec } = await newCtx({ viewport: { width: 1280, height: 800 }, theme });
      await page.goto(BASE + '/#/map', { waitUntil: 'domcontentloaded' });
      await mapReady(page);
      const release = rec.hold(A.public_key);
      await openPopup(page, A, false);
      const before = await popupBox(page);
      release();
      await page.waitForSelector(PHOTO + ' img', { timeout: 10000 });
      await page.waitForFunction((s) => document.querySelector(s).naturalWidth > 0, PHOTO + ' img', { timeout: 10000 });
      await page.waitForTimeout(300);
      const after = await popupBox(page);
      assert(before.w === after.w, 'popup width changed: ' + before.w + ' → ' + after.w);
      assert(after.h > before.h, 'popup height did not grow by the photo');
      const c = await page.evaluate((s) => {
        const img = document.querySelector(s);
        const probe = document.createElement('div');
        probe.style.color = 'var(--border)';
        document.body.appendChild(probe);
        const want = getComputedStyle(probe).color;
        probe.remove();
        const cs = getComputedStyle(img);
        return { got: cs.borderTopColor, want, h: img.getBoundingClientRect().height, theme: document.documentElement.getAttribute('data-theme') };
      }, PHOTO + ' img');
      assert(c.got === c.want, 'frame ' + c.got + ', --border ' + c.want);
      assert(Math.round(c.h) === 120, 'desktop thumbnail height ' + c.h);
      // Reopened from the cache, with the image decoded: still as wide.
      await closePopup(page);
      await page.waitForSelector(POPUP, { state: 'detached', timeout: 5000 });
      await openPopup(page, A, false);
      await page.waitForSelector(PHOTO + ' img', { timeout: 5000 });
      await page.waitForFunction((s) => document.querySelector(s).complete, PHOTO + ' img', { timeout: 5000 });
      await page.waitForTimeout(300);
      const again = await popupBox(page);
      assert(again.w === before.w, 'reopened popup width ' + again.w + ', without the photo ' + before.w);
      assert(rec.count(A.public_key) === 1, '/station for A: ' + rec.count(A.public_key));
      await shot(page, 'popup-desktop-' + theme);
      assert(rec.errors.length === 0, rec.errors.join('; '));
      await ctx.close();
    });
  }

  // watchMap counts popupclose and records when each moveend and the photo
  // came, so a case can wait on events instead of a fixed sleep.
  const watchMap = (page) => page.evaluate((photoSel) => {
    const m = window.__maps.find(x => x.getContainer().id === 'leaflet-map');
    window.__popupCloses = 0;
    window.__moveEnds = [];
    window.__photoAt = 0;
    m.on('popupclose', () => { window.__popupCloses++; });
    m.on('moveend', () => { window.__moveEnds.push(performance.now()); });
    new MutationObserver(() => {
      if (!window.__photoAt && document.querySelector(photoSel)) window.__photoAt = performance.now();
    }).observe(document.body, { childList: true, subtree: true });
  }, PHOTO + ' img');
  // settleAfterPhoto waits (bounded) for the photo or a popupclose, then for
  // the photo to be loaded and the popup layout to settle: a moveend after the
  // photo came (the refit's autopan), or, when no pan starts within
  // PAN_WINDOW ms of the photo, a popup box that has not moved for STABLE_MS
  // (a layout that needs no pan has no moveend to wait for).
  async function settleAfterPhoto(page) {
    await page.waitForFunction(() => window.__popupCloses > 0 || window.__photoAt > 0, null, { timeout: 10000 });
    await page.waitForFunction(([photoSel, popupSel, PAN_WINDOW, STABLE_MS]) => {
      if (window.__popupCloses > 0) return true;
      const img = document.querySelector(photoSel);
      if (!img || !img.complete || !img.naturalWidth) return false;
      if (window.__moveEnds.some(t => t >= window.__photoAt)) return true;
      const now = performance.now();
      if (now - window.__photoAt < PAN_WINDOW) return false;
      const el = document.querySelector(popupSel);
      if (!el) return false;
      const r = el.getBoundingClientRect();
      const key = [r.left, r.top, r.width, r.height].map(Math.round).join(',');
      const st = window.__boxState;
      if (!st || st.key !== key) { window.__boxState = { key, since: now }; return false; }
      return now - st.since >= STABLE_MS;
    }, [PHOTO + ' img', POPUP, 1500, 400], { timeout: 8000, polling: 50 });
  }

  // assertSettled pins what settleAfterPhoto promises: no pan in flight and a
  // popup box that does not move over the next 300 ms.
  async function assertSettled(page) {
    const box = () => page.evaluate((sel) => {
      const m = window.__maps.find(x => x.getContainer().id === 'leaflet-map');
      const r = document.querySelector(sel).getBoundingClientRect();
      return { panning: !!(m._panAnim && m._panAnim._inProgress), box: [r.left, r.top, r.width, r.height].map(Math.round).join(',') };
    }, POPUP);
    const a = await box();
    await page.waitForTimeout(300);
    const b = await box();
    assert(!a.panning && !b.panning, 'a pan was still in flight after the settle step');
    assert(a.box === b.box, 'the popup moved after the settle step: ' + a.box + ' -> ' + b.box);
  }

  // ── 5a. A layout that needs no pan still settles ───────────────────────
  // On a tall desktop the popup has room above its marker, so the refit starts
  // no pan and there is no moveend: the settle step must not wait for one.
  await step('desktop 1280x1600, no pan needed: the settle step returns on a stable popup, with the 120 px photo in the map', async () => {
    const { ctx, page, rec } = await newCtx({ viewport: { width: 1280, height: 1600 }, touch: false, theme: 'light', tools: true, cluster: false });
    await page.goto(BASE + '/#/map', { waitUntil: 'domcontentloaded' });
    await mapReady(page);
    await watchMap(page);
    await openPopup(page, A, false);
    await settleAfterPhoto(page);
    const st = await page.evaluate(() => ({ closes: window.__popupCloses, moves: window.__moveEnds.filter(t => t >= window.__photoAt).length }));
    await assertSettled(page);
    assert(st.moves === 0, 'a pan started (' + st.moves + ' moveend): the viewport does not exercise the no-pan path');
    assert(st.closes === 0, 'the popup closed');
    assert(await photoHeight(page) === 120, 'thumbnail height');
    assert(rec.errors.length === 0, rec.errors.join('; '));
    await ctx.close();
  });

  // ── 5b. Desktop and a phone on its side: the photo fits and pans in ───
  // The marker is centred, so the popup has half the map above it; on the
  // short desktop the 120 px photo needs Leaflet's autopan, which must bring
  // every control into the map and keep the popup open (#1168 keeps the
  // marker on the map within a screen). A phone on its side is wider than
  // the bottom nav's breakpoint but short (#839): it keeps 72 px, with
  // which its popup fits as on master (120 px pushed the chips off the map).
  for (const [label, vp, touch, want] of [
    ['desktop 1280x800', { width: 1280, height: 800 }, false, 120],
    ['desktop 1024x600', { width: 1024, height: 600 }, false, 120],
    ['landscape phone 932x430 touch', { width: 932, height: 430 }, true, 72],
  ]) {
    await step(label + ', tool chips and clustering on: the ' + want + ' px photo, the links and the chips are inside the map and the popup stays open', async () => {
      const { ctx, page, rec } = await newCtx({ viewport: vp, touch, theme: 'light', tools: true, cluster: true });
      await page.goto(BASE + '/#/map', { waitUntil: 'domcontentloaded' });
      await mapReady(page);
      await watchMap(page);
      await openPopup(page, A, touch);
      await settleAfterPhoto(page);
      await page.waitForFunction((s) => document.querySelector(s).naturalWidth > 0, PHOTO + ' img', { timeout: 10000 });
      await page.waitForTimeout(600); // a pan the refit started
      const h = await photoHeight(page);
      assert(h === want, 'thumbnail height ' + h + ', want ' + want);
      const out = await controlsOnMap(page);
      for (const id of ['map-popup-photo', 'node-terrain-profile', 'node-predicted-reach']) {
        assert(out.ids.includes(id), id + ' not in the popup: ' + out.ids);
      }
      assert(out.n >= 5, 'too few controls found: ' + out.ids);
      assert(out.bad.length === 0, 'off the map: ' + out.bad.join('; ') + ' map ' + out.map);
      const st = await page.evaluate(() => {
        const m = window.__maps.find(x => x.getContainer().id === 'leaflet-map');
        return { closes: window.__popupCloses, open: !!(m._popup && m._popup.isOpen()), markerOnMap: !!(m._popup && m.hasLayer(m._popup._source)) };
      });
      assert(st.closes === 0 && st.open && st.markerOnMap, 'the popup did not stay open on its marker: ' + JSON.stringify(st));
      await shot(page, 'popup-' + vp.width + 'x' + vp.height + '-tools');
      assert(rec.errors.length === 0, rec.errors.join('; '));
      await ctx.close();
    });
  }

  // ── 6. Phone, clustering on: a pan off the marker keeps the popup ──────
  // markercluster takes markers outside the view off the map on every
  // moveend, and on a phone (L.Browser.mobile) the view is not padded. The
  // photo made the popup taller than the room above its marker, the refit
  // panned the popup's top into view and the marker out of it, and
  // Leaflet's remove handler closed the popup ~300 ms after the tap. Since
  // #1256 the popup's content scrolls inside the map and that refit keeps
  // the marker in view, so the pan that takes it out is made here.
  await step('phone 375x560 touch, clustering on: the photo refit keeps the marker in view; a pan that takes it out leaves the popup open', async () => {
    const { ctx, page, rec } = await newCtx({ viewport: { width: 375, height: 560 }, touch: true, theme: 'light', tools: true, cluster: true });
    await page.goto(BASE + '/#/map', { waitUntil: 'domcontentloaded' });
    await mapReady(page);
    await watchMap(page);
    await openPopup(page, A, true);
    await settleAfterPhoto(page);
    await assertSettled(page);
    const fit = await page.evaluate(() => {
      const m = window.__maps.find(x => x.getContainer().id === 'leaflet-map');
      const p = m._popup;
      return { open: !!(p && p.isOpen()), markerInView: !!(p && p._source && m.getBounds().contains(p._source.getLatLng())) };
    });
    assert(fit.open && fit.markerInView, 'after the photo the popup does not fit the map with its marker: ' + JSON.stringify(fit));
    // The marker just below the map's bottom edge: off the view, within a screen.
    await page.evaluate(() => {
      const m = window.__maps.find(x => x.getContainer().id === 'leaflet-map');
      const y = m.latLngToContainerPoint(m._popup._source.getLatLng()).y;
      m.panBy([0, -(m.getSize().y - y + 40)], { animate: false });
    });
    await page.waitForTimeout(600);
    const st = await page.evaluate((sel) => {
      const m = window.__maps.find(x => x.getContainer().id === 'leaflet-map');
      const p = m._popup;
      return { closes: window.__popupCloses, open: !!(p && p.isOpen()), inDom: !!document.querySelector(sel),
        markerOnMap: !!(p && p._source && m.hasLayer(p._source)),
        markerInView: !!(p && p._source && m.getBounds().contains(p._source.getLatLng())) };
    }, POPUP);
    assert(st.closes === 0 && st.open && st.inDom, 'the popup closed after the photo came: ' + JSON.stringify(st));
    // The case is only met when the pan took the marker out of the view; it
    // stays on the map off screen, as on a desktop.
    assert(!st.markerInView, 'the pan left the marker in view: ' + JSON.stringify(st));
    assert(st.markerOnMap, 'markercluster took the popup\'s marker off the map: ' + JSON.stringify(st));
    await shot(page, 'popup-phone-clustered');

    // Panned back, markercluster puts the marker back and the popup is the same.
    await page.evaluate((n) => {
      const m = window.__maps.find(x => x.getContainer().id === 'leaflet-map');
      m.panTo([n.lat, n.lon], { animate: false });
    }, A);
    await page.waitForTimeout(300);
    const back = await page.evaluate(() => {
      const m = window.__maps.find(x => x.getContainer().id === 'leaflet-map');
      return { closes: window.__popupCloses, open: !!(m._popup && m._popup.isOpen()), markerOnMap: !!(m._popup && m.hasLayer(m._popup._source)) };
    });
    assert(back.open && back.closes === 0 && back.markerOnMap, 'after panning back: ' + JSON.stringify(back));

    // A kept marker that a zoom out clusters still closes its popup (#979).
    await page.evaluate(() => {
      const m = window.__maps.find(x => x.getContainer().id === 'leaflet-map');
      m.setZoom(8, { animate: false });
    });
    await page.waitForFunction(() => window.__popupCloses === 1, null, { timeout: 5000 });
    await page.waitForSelector(POPUP, { state: 'detached', timeout: 5000 });
    assert(await page.evaluate(() => window.__popupCloses) === 1, 'more than one popupclose');
    assert(rec.errors.length === 0, rec.errors.join('; '));
    await ctx.close();
  });

  // ── 7. A popup's marker panned far away is culled and closes it ───────
  // The kept marker gets at most one screen of grace, as a desktop always
  // had (markercluster's pad(1)): panned further, it leaves the map and its
  // popup closes once, and every marker the cluster group shows stays
  // within a screen of the view (no growing rectangle; review #1168 F1).
  for (const [label, vp, touch] of [['desktop 1280x800', { width: 1280, height: 800 }, false], ['phone 375x560 touch', { width: 375, height: 560 }, true]]) {
    await step(label + ', clustering on: a popup\'s marker panned far away is culled once and the shown markers stay bounded', async () => {
      const { ctx, page, rec } = await newCtx({ viewport: vp, touch, theme: 'light', cluster: true });
      await page.goto(BASE + '/#/map', { waitUntil: 'domcontentloaded' });
      await mapReady(page);
      await watchMap(page);
      await openPopup(page, A, touch);
      // The refit pans only when the popup lacks room (the phone, not the
      // desktop), so wait for the loaded photo and no pan in progress.
      await page.waitForFunction((sel) => {
        const m = window.__maps.find(x => x.getContainer().id === 'leaflet-map');
        const img = document.querySelector(sel);
        return window.__popupCloses > 0 || (img && img.naturalWidth > 0 && !(m._panAnim && m._panAnim._inProgress));
      }, PHOTO + ' img', { timeout: 10000 });
      assert(await page.evaluate(() => window.__popupCloses) === 0, 'the popup closed before the pans');
      const pans = [];
      for (let i = 0; i < 6; i++) {
        pans.push(await page.evaluate(() => {
          const m = window.__maps.find(x => x.getContainer().id === 'leaflet-map');
          m.panBy([0, -Math.round(m.getSize().y * 0.9)], { animate: false });
          let group = null;
          m.eachLayer(l => { if (l._featureGroup && typeof l._getExpandedVisibleBounds === 'function') group = l; });
          const outer = m.getBounds().pad(1.05);
          let shown = 0, outside = 0;
          group._featureGroup.eachLayer(l => { shown++; if (!outer.contains(l.getLatLng())) outside++; });
          return { closes: window.__popupCloses, open: !!(m._popup && m._popup.isOpen()), shown, outside };
        }));
      }
      const last = pans[pans.length - 1];
      assert(last.closes === 1 && !last.open, 'the far-panned popup did not close exactly once: ' + JSON.stringify(pans));
      assert(pans.every(p => p.outside === 0), 'markers shown more than a screen from the view: ' + JSON.stringify(pans));
      assert(rec.errors.length === 0, rec.errors.join('; '));
      await ctx.close();
    });
  }

  await browser.close();
  console.log(`\n#1146 M1 popup photo E2E: ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
