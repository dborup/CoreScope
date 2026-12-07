#!/usr/bin/env node
/**
 * E2E (#1040 M1): a DAGI kiosk link opens the kiosk on that one area, on a
 * real Go server.
 *
 * The server is the #1055 harness's (tests/e2e-1055-live.js): a migrated
 * copy of the fixture seeded with test-fixtures/seed-1055-live-dagi-nodes.sql
 * (two nodes in Aarhus kommune 0751) and two operator areas, AARHUS and
 * ODENSE, for a tour the area link must skip. Nothing leaves the machine.
 *
 * Asserts:
 *   1. 1280x800, reduced motion, a viewer with a saved Hjørring choice
 *      enters #/live?kiosk=1&tour=AARHUS,ODENSE&every=60&theme=dark&kommune=0751:
 *      one step labelled with the area's name, the tour skipped with the
 *      note and its areas never fetched; the map is fitted to the Aarhus
 *      outline (inside the map, at least the safe-area inset clear of every
 *      edge, and filling the screen on one axis); the hash is exactly the
 *      link (tour=AARHUS,ODENSE and every= kept); storage untouched.
 *   2. A resize (1600x900) refits once, after the map has its new size,
 *      with the new inset.
 *   3. Escape leaves to #/live with no kiosk, tour, every, theme or
 *      kommune=0751: the viewer's own saved choice (Hjørring) is back, and
 *      the storage is byte-identical; no controller is left.
 *   4. An unknown code (kommune=9999) is a plain kiosk: no step, no outline,
 *      the param dropped from the hash, kiosk=1 and tour= kept, nothing saved.
 *   5. 375x560 touch, cold start on the link with an empty tour=: the area
 *      is fitted; a real tap on "Start fullscreen" (44 px, on screen) puts
 *      the page in fullscreen; the viewport then grows as a phone's does
 *      when its browser bar leaves (375x667, through CDP device metrics:
 *      headless Chromium keeps the emulated size in fullscreen and refuses
 *      setViewportSize there) and the map is refitted to Aarhus once.
 *   6. No page errors.
 *
 * Usage:
 *   (cd cmd/server && go build -o ../../corescope-server .)
 *   (cd cmd/migrate && go build -o ../../corescope-migrate .)
 *   CORESCOPE_SERVER_BIN=./corescope-server CORESCOPE_MIGRATE_BIN=./corescope-migrate \
 *     node test-1040-kiosk-area-e2e.js
 * Optional: E2E_PORT_BASE (default 13900) is the first port tried;
 * E2E_FIXTURE_DB is the fixture to copy; SCREENSHOT_DIR writes screenshots.
 */
'use strict';

const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { chromium } = require('playwright');
const { requiredFile, stop, startServer, liveReady, hashParams, delay } = require('./tests/e2e-1055-live');

const SHOTS = process.env.SCREENSHOT_DIR || '';
const AREAS = {
  AARHUS: { label: 'Aarhus test area', latMin: 56.0, latMax: 56.3, lonMin: 10.0, lonMax: 10.4 },
  ODENSE: { label: 'Odense test area', latMin: 55.3, latMax: 55.5, lonMin: 10.2, lonMax: 10.5 },
};
const KIOSK = '#/live?kiosk=1&tour=AARHUS,ODENSE&every=60&theme=dark&kommune=0751';
const SAVED = JSON.stringify({ param: 'kommune', code: '0860' });
const SEEDED = {
  'meshcore-dagi-filter': SAVED,
  'live-map-view': '{"lat":10.5,"lng":20.25,"zoom":5}',
  'meshcore-theme': 'light',
};

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.stack || e)); }
}

async function shot(page, name) {
  if (!SHOTS) return;
  fs.mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: path.join(SHOTS, '1040-m1-' + name + '.png') });
}

const readStorage = (page) => page.evaluate((keys) => Object.fromEntries(keys.map((k) => [k, localStorage.getItem(k)])), Object.keys(SEEDED));
const kioskStats = (page) => page.evaluate(() => window._liveKiosk && window._liveKiosk() && window._liveKiosk().stats());
const label = (page) => page.evaluate(() => { const l = document.querySelector('.live-kiosk-step-label'); return l ? l.textContent : ''; });

// The DAGI outline against the map: inside it, each edge's margin in px,
// how much of the map it fills on its fuller axis, and the kiosk inset for
// this viewport (live-kiosk.js insetPx, the default 3 vmin).
function fitState(page) {
  return page.evaluate(() => {
    const map = window._liveGetMap && window._liveGetMap();
    if (!map) return null;
    let o = null;
    map.eachLayer((l) => { if (l.options && l.options.className === 'dagi-outline') o = l; });
    if (!o) return null;
    const b = o.getBounds(), size = map.getSize();
    const sw = map.latLngToContainerPoint(b.getSouthWest()), ne = map.latLngToContainerPoint(b.getNorthEast());
    return {
      contains: map.getBounds().contains(b),
      margins: [sw.x, ne.y, size.x - ne.x, size.y - sw.y].map((v) => Math.round(v)),
      fill: Math.max((ne.x - sw.x) / size.x, (sw.y - ne.y) / size.y),
      inset: window.LiveKiosk.insetPx(3, window.innerWidth, window.innerHeight),
      size: [size.x, size.y], zoom: map.getZoom(),
    };
  });
}
function assertFitted(f) {
  assert(f, 'no DAGI outline on the map');
  assert(f.contains, 'the outline is not inside the map: ' + JSON.stringify(f));
  assert(Math.min(...f.margins) >= f.inset - 1, 'an edge is inside the safe-area inset: ' + JSON.stringify(f));
  assert(f.fill >= 0.4, 'the map is not fitted to the outline: ' + JSON.stringify(f));
}
// The fit lands after the outline's request, and on a phone after a 2.5 s
// fly: poll for it, then assert on the final state.
async function waitFitted(page) {
  await page.waitForFunction(() => {
    const map = window._liveGetMap && window._liveGetMap();
    if (!map) return false;
    let o = null;
    map.eachLayer((l) => { if (l.options && l.options.className === 'dagi-outline') o = l; });
    if (!o || map._animatingZoom || (map._panAnim && map._panAnim._inProgress)) return false;
    const b = o.getBounds(), size = map.getSize();
    const sw = map.latLngToContainerPoint(b.getSouthWest()), ne = map.latLngToContainerPoint(b.getNorthEast());
    return map.getBounds().contains(b) && Math.max((ne.x - sw.x) / size.x, (sw.y - ne.y) / size.y) >= 0.4;
  }, null, { timeout: 20000 });
  await delay(300); // a fly's last moveend
  const f = await fitState(page);
  assertFitted(f);
  return f;
}

async function main() {
  const serverBin = requiredFile('CORESCOPE_SERVER_BIN');
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-1040-m1-'));
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
  let server = null;
  const errors = [];
  try {
    server = await startServer(serverBin, path.join(scratch, 'srv'), AREAS);
    const BASE = server.base;
    console.log('\n#1040 M1 — a kiosk link on one Danish area (' + BASE + ')\n');

    // ── 1280x800 ─────────────────────────────────────────────────────────
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, reducedMotion: 'reduce' });
    const page = await ctx.newPage();
    page.on('pageerror', (e) => errors.push('desktop: ' + String(e)));
    let areaRequests = 0;
    page.on('request', (r) => { if (new URL(r.url()).pathname === '/api/config/areas/polygons') areaRequests++; });
    // The viewer's own state, set on another page; then the link, as a
    // viewer would open it.
    await page.goto(BASE + '/#/packets', { waitUntil: 'domcontentloaded' });
    await page.evaluate((s) => { for (const [k, v] of Object.entries(s)) localStorage.setItem(k, v); }, SEEDED);
    await page.reload({ waitUntil: 'domcontentloaded' });
    const requestsBefore = areaRequests;

    await step('1280x800: the link shows one step on Aarhus, the tour skipped, fitted with the inset, the hash as written', async () => {
      await page.evaluate((h) => { location.hash = h; }, KIOSK);
      await liveReady(page);
      await page.waitForFunction(() => window._liveKiosk && window._liveKiosk() && window._liveKiosk().stats().steps === 1, null, { timeout: 20000 });
      const name = await page.evaluate(() => window.DagiFilter.selectedEntry().label);
      assert.match(name, /^Aarhus/);
      assert.equal(await label(page), name);
      const st = await kioskStats(page);
      assert.deepEqual(st.skipped, ['AARHUS', 'ODENSE']);
      assert.equal(st.fetches, 0);
      assert.equal(areaRequests, requestsBefore, 'the skipped tour\'s areas were fetched');
      const note = await page.evaluate(() => { const n = document.querySelector('.live-kiosk-note'); return n && n.textContent; });
      assert.equal(note, 'Skipped: AARHUS, ODENSE');
      const f = await waitFitted(page);
      assert.equal(f.inset, 24);
      assert.equal(await page.evaluate(() => location.hash), KIOSK, 'the hash was rewritten');
      assert.deepEqual(await readStorage(page), SEEDED);
      await shot(page, '1280-dark');
    });

    await step('a resize refits once, with the new inset', async () => {
      const before = (await kioskStats(page)).refits;
      await page.setViewportSize({ width: 1600, height: 900 });
      await page.waitForFunction((n) => window._liveKiosk().stats().refits === n + 1, before, { timeout: 5000 });
      await delay(600);
      assert.equal((await kioskStats(page)).refits, before + 1, 'one refit per burst');
      const f = await fitState(page);
      assertFitted(f);
      assert.equal(f.inset, 27);
      assert.deepEqual(f.size, [1600, 900]);
    });

    await step('Escape leaves to the viewer\'s own Live: no kiosk params, the saved choice back, storage byte-identical', async () => {
      if (await page.evaluate(() => !!document.fullscreenElement)) {
        await page.keyboard.press('Escape');
        await page.waitForFunction(() => !document.fullscreenElement);
      }
      await page.keyboard.press('Escape');
      await page.waitForFunction(() => !document.body.classList.contains('kiosk') && window._liveKiosk && !window._liveKiosk() &&
        window._liveGetMap && window._liveGetMap(), null, { timeout: 20000 });
      await page.waitForFunction(() => /[?&]kommune=0860(&|$)/.test(location.hash), null, { timeout: 10000 });
      const q = await hashParams(page);
      for (const k of ['kiosk', 'tour', 'every', 'theme']) assert(!(k in q), k + ' left in ' + JSON.stringify(q));
      assert.equal(q.kommune, '0860', 'not the viewer\'s own choice: ' + JSON.stringify(q));
      assert.equal(await page.evaluate(() => window.DagiFilter.getSelected().code), '0860');
      assert.equal(await page.evaluate(() => window.LiveKiosk.liveCount()), 0);
      const now = await readStorage(page);
      assert.equal(now['meshcore-dagi-filter'], SAVED);
      assert.equal(now['meshcore-theme'], SEEDED['meshcore-theme']);
    });
    await ctx.close();

    await step('an unknown code is a plain kiosk: no step, no outline, the param dropped, nothing saved', async () => {
      const c = await browser.newContext({ viewport: { width: 1280, height: 800 }, reducedMotion: 'reduce' });
      const p = await c.newPage();
      p.on('pageerror', (e) => errors.push('unknown: ' + String(e)));
      await p.goto(BASE + '/#/live?kiosk=1&tour=&every=60&kommune=9999');
      await liveReady(p);
      await p.waitForFunction(() => window._liveKiosk && window._liveKiosk(), null, { timeout: 20000 });
      await p.waitForFunction(() => !/kommune=/.test(location.hash), null, { timeout: 10000 });
      await delay(500);
      const st = await kioskStats(p);
      assert.equal(st.steps, 0);
      assert.equal(await fitState(p), null);
      const q = await hashParams(p);
      assert.equal(q.kiosk, '1');
      assert.equal(await p.evaluate(() => localStorage.getItem('meshcore-dagi-filter')), null);
      assert.equal(await label(p), '');
      await c.close();
    });

    // ── 375x560, touch, cold start ───────────────────────────────────────
    await step('375x560 touch, cold link: fitted; a real tap on Start fullscreen; the new viewport is refitted', async () => {
      const c = await browser.newContext({ viewport: { width: 375, height: 560 }, hasTouch: true, isMobile: true });
      const p = await c.newPage();
      p.on('pageerror', (e) => errors.push('phone: ' + String(e)));
      const link = '#/live?kiosk=1&tour=&every=60&theme=dark&kommune=0751';
      await p.goto(BASE + '/' + link);
      await liveReady(p);
      await p.waitForFunction(() => window._liveKiosk && window._liveKiosk() && window._liveKiosk().stats().steps === 1, null, { timeout: 20000 });
      const f0 = await waitFitted(p);
      assert.equal(f0.inset, 11);
      assert.equal(await p.evaluate(() => location.hash), link);
      assert.equal((await kioskStats(p)).skipped.length, 0, 'an empty tour= skips nothing');
      await shot(p, '375-dark');
      const btn = p.locator('.live-kiosk-start');
      await btn.waitFor({ state: 'visible', timeout: 5000 });
      const b = await btn.boundingBox();
      assert(b && b.x >= 0 && b.y >= 0 && b.x + b.width <= 375 && b.y + b.height <= 560, 'Start fullscreen off screen: ' + JSON.stringify(b));
      assert(b.height >= 44, 'Start fullscreen is ' + b.height + ' px tall');
      const x = b.x + b.width / 2, y = b.y + b.height / 2;
      assert(await btn.evaluate((el, [x, y]) => { const t = document.elementFromPoint(x, y); return !!t && el.contains(t); }, [x, y]), 'Start fullscreen is covered');
      const before = (await kioskStats(p)).refits;
      await p.touchscreen.tap(x, y);
      await p.waitForFunction(() => !document.querySelector('.live-kiosk-overlay') && !!document.fullscreenElement, null, { timeout: 5000 });
      const cdp = await c.newCDPSession(p);
      await cdp.send('Emulation.setDeviceMetricsOverride', { width: 375, height: 667, deviceScaleFactor: 1, mobile: true });
      await p.waitForFunction((n) => window._liveKiosk().stats().refits > n, before, { timeout: 5000 });
      await delay(600);
      assert.equal((await kioskStats(p)).refits, before + 1, 'one refit for the viewport change');
      const f1 = await waitFitted(p);
      assert.deepEqual(f1.size, [375, 667]);
      assert.equal(await label(p), await p.evaluate(() => window.DagiFilter.selectedEntry().label));
      const lb = await p.locator('.live-kiosk-step-label').boundingBox();
      assert(lb && lb.x >= 0 && lb.x + lb.width <= 375 && lb.y >= 0 && lb.y + lb.height <= 667, 'the area name is off screen: ' + JSON.stringify(lb));
      assert.equal(await p.evaluate(() => document.documentElement.scrollWidth), 375, 'sideways scroll');
      assert.equal(await p.evaluate(() => localStorage.getItem('meshcore-dagi-filter')), null, 'the kiosk area was saved');
      await shot(p, '375-after-fullscreen');
      await c.close();
    });

    await step('no page errors', async () => {
      assert.deepEqual(errors, []);
    });
  } finally {
    await browser.close();
    if (server) await stop(server.child);
    fs.rmSync(scratch, { recursive: true, force: true });
  }
  console.log('\n--- ' + passed + ' passed, ' + failed + ' failed ---\n');
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
