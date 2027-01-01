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
 *   2. A resize (1600x900) refits once, with the new inset. The step waits
 *      for the map's final size, no refit pending and no animation running
 *      (#1040 review F2), in a context without reduced motion: its
 *      `transition-duration: 0.01ms` on every element (style.css) turns the
 *      height change into a transition that headless Chromium can leave
 *      running for seconds.
 *   3. Escape leaves to #/live with no kiosk, tour, every, theme or
 *      kommune=0751: the viewer's own saved choice (Hjørring) is back, and
 *      the storage is byte-identical; no controller and no map observer are
 *      left.
 *   4. An unknown code (kommune=9999) is a plain kiosk: no step, no outline,
 *      the param dropped from the hash, every other pair (tour=) as written,
 *      nothing saved, also after a reload and with an operator preset tour,
 *      which the empty tour= still turns off (#1040 review F3). With a late
 *      /api/config/dagi, tour=AARHUS,ODENSE&kommune=9999 runs its tour, as
 *      written: Live's init waits for the code's check (loadNodes) before
 *      it makes the controller, so the unknown code is gone by then.
 *   5. A slow polygon (#1040 review F1): the outline answers 600 ms late,
 *      after Live's Area outline init has redrawn the slot. The cold link
 *      is still fitted, with one polygon request; so is an in-place remount
 *      (the soak test's override, on Playwright's clock) with one map
 *      observer, and Back into the kiosk after Escape.
 *   6. 375x560 touch, cold start on the link with an empty tour=: the area
 *      is fitted; a real tap on "Start fullscreen" (44 px, on screen) puts
 *      the page in fullscreen; the viewport then grows as a phone's does
 *      when its browser bar leaves (375x667, through CDP device metrics:
 *      headless Chromium keeps the emulated size in fullscreen and refuses
 *      setViewportSize there) and the map is refitted to Aarhus once.
 *   7. No page errors.
 *
 * #1040 M2, the area kiosk's numbers (a stubbed app socket, Playwright's
 * clock, Moments on with a stubbed history; the server's own dagi-area):
 *   8. 1280x800 dark: socket frames from a node inside Aarhus and outside
 *      move the packets/min tile only for the inside ones, while the header
 *      pill counts them all; the active tile's area part is dagi-area's
 *      row (name and active), the busiest record its busiestRepeaters[0].
 *   9. Moments: the history and the socket's moments show only the area's
 *      (a node inside it, or a record link with one end inside).
 *  10. The quiet line: hidden while the area had a packet in the last
 *      5 minutes, then "Quiet in Aarhus · N packets heard here in 24 h"
 *      (dagi-area's heard count); a packet inside hides it again.
 *  11. Request budget: 2 bulk reads per 60 s (network-status and
 *      dagi-area, never analytics/areas, though the link has a tour) and
 *      none while the tab is hidden; one round when it shows again.
 *  12. 1280x800 and 375x560 touch, dark and light: the tiles and the quiet
 *      line inside the viewport (on a phone the line under the tiles, no
 *      sideways scroll); the #1668 axe rules (test-a11y-axe-1668.js, its
 *      allowlist for /live?kiosk=1) with 0 net violations, and the quiet
 *      line's text at least 4.5:1 on its tile over black and over white.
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
require('./tests/e2e-offsite-stub').installOffsiteStub(); // map tiles never come from the internet (#1575)
const { requiredFile, stop, startServer, liveReady, hashParams, delay } = require('./tests/e2e-1055-live');
const { AxeBuilder } = require('@axe-core/playwright');
const axeHarness = require('./test-a11y-axe-1668.js');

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

// Counts the ResizeObservers watching a Leaflet map's container that are
// still connected: live.js observeMapContainer (#1160), one per mounted
// map. The kiosk adds none of its own, and a remount or leaving the kiosk
// leaves none behind.
function countMapObservers() {
  const RO = window.ResizeObserver;
  if (!RO) return;
  const live = new Set();
  window.__mapObservers = () => live.size;
  window.ResizeObserver = class extends RO {
    observe(t, o) {
      if (t && t.classList && t.classList.contains('leaflet-container')) live.add(this);
      return super.observe(t, o);
    }
    disconnect() { live.delete(this); return super.disconnect(); }
  };
}
const mapObservers = (page) => page.evaluate(() => window.__mapObservers());
// After leaving the kiosk: exactly the viewer's own map observer (#1160).
// 0 means #1160's observer is gone; more than 1 means the kiosk map's own
// was never disconnected (#1211 review H2).
async function assertOneMapObserverAfterKiosk(page) {
  const n = await mapObservers(page);
  assert(n !== 0, '#1160\'s map observer is missing (0 connected after leaving kiosk)');
  assert(n <= 1, 'the kiosk map\'s observer was left connected (' + n + ' connected after leaving kiosk)');
  assert.equal(n, 1);
}

// After a size change: the map at its final size, a refit after `after`,
// none pending and no animation running. Then the screen keeps this view.
async function waitRefitted(page, size, after) {
  await page.waitForFunction(([w, h, n]) => {
    const map = window._liveGetMap && window._liveGetMap();
    const k = window._liveKiosk && window._liveKiosk();
    if (!map || !k || map._animatingZoom) return false;
    const s = map.getSize(), st = k.stats();
    return s.x === w && s.y === h && st.refits > n && !st.refitPending &&
      document.getAnimations().every((a) => a.playState !== 'running');
  }, [size[0], size[1], after], { timeout: 10000 });
  const f = await fitState(page);
  assertFitted(f);
  return f;
}

// The kiosk up with its one area step, fitted and labelled.
async function waitAreaKiosk(page) {
  await page.waitForFunction(() => window._liveKiosk && window._liveKiosk() && window._liveKiosk().stats().steps === 1, null, { timeout: 20000 });
  const f = await waitFitted(page);
  assert.match(await label(page), /^Aarhus/);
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
    await ctx.addInitScript(countMapObservers);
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
      assert.equal(await mapObservers(page), 1);
      await shot(page, '1280-dark');
    });

    await step('a resize refits once, with the new inset', async () => {
      await page.emulateMedia({ reducedMotion: 'no-preference' });
      const before = (await kioskStats(page)).refits;
      await page.setViewportSize({ width: 1600, height: 900 });
      const f = await waitRefitted(page, [1600, 900], before);
      assert.equal((await kioskStats(page)).refits, before + 1, 'one refit per burst');
      assert.equal(f.inset, 27);
      await page.emulateMedia({ reducedMotion: 'reduce' });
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
      await assertOneMapObserverAfterKiosk(page);
      const now = await readStorage(page);
      assert.equal(now['meshcore-dagi-filter'], SAVED);
      assert.equal(now['meshcore-theme'], SEEDED['meshcore-theme']);
    });
    await ctx.close();

    // An unknown code: the plain kiosk the rest of the link asks for.
    async function unknownCode(link, want, o) {
      o = o || {};
      const c = await browser.newContext({ viewport: { width: 1280, height: 800 }, reducedMotion: 'reduce' });
      const p = await c.newPage();
      p.on('pageerror', (e) => errors.push('unknown: ' + String(e)));
      if (o.preset) {
        await c.route(/\/api\/config\/client(\?|$)/, async (route) => {
          const res = await route.fetch();
          await route.fulfill({ response: res, json: Object.assign(await res.json(), { kiosk: o.preset }) });
        });
      }
      if (o.lateConfigMs) {
        await c.route(/\/api\/config\/dagi(\?|$)/, async (route) => {
          await delay(o.lateConfigMs);
          await route.continue();
        });
      }
      await p.goto(BASE + '/' + link);
      for (let load = 0; load < (o.reload ? 2 : 1); load++) {
        if (load) await p.reload();
        await liveReady(p);
        await p.waitForFunction(() => window._liveKiosk && window._liveKiosk(), null, { timeout: 20000 });
        await p.waitForFunction(() => !/kommune=/.test(location.hash), null, { timeout: 10000 });
        await p.waitForFunction((n) => window._liveKiosk().stats().steps === n, o.steps || 0, { timeout: 20000 });
        const st = await kioskStats(p);
        assert.deepEqual(st.skipped, [], 'a step was skipped');
        assert.equal(await p.evaluate(() => location.hash), want, 'after load ' + (load + 1));
        if (!o.steps) {
          assert.equal(st.fetches, 0, 'a tour\'s areas were fetched');
          assert.equal(await label(p), '');
        }
        assert.equal(await fitState(p), null, 'an outline is drawn');
        assert.equal(await p.evaluate(() => localStorage.getItem('meshcore-dagi-filter')), null);
      }
      await c.close();
    }

    await step('an unknown code is a plain kiosk: no step, no outline, the param dropped, tour= kept, nothing saved, after a reload too', async () => {
      await unknownCode('#/live?kiosk=1&tour=&every=60&kommune=9999', '#/live?kiosk=1&tour=&every=60', { reload: true });
    });

    await step('an unknown code with an operator preset tour: tour= still turns the tour off, after a reload too', async () => {
      await unknownCode('#/live?kiosk=1&tour=&every=60&kommune=9999', '#/live?kiosk=1&tour=&every=60',
        { reload: true, preset: { tour: ['AARHUS', 'ODENSE'] } });
    });

    await step('an unknown code and a tour, with a late DAGI config: the tour runs', async () => {
      await unknownCode('#/live?kiosk=1&tour=AARHUS,ODENSE&every=60&kommune=9999', '#/live?kiosk=1&tour=AARHUS,ODENSE&every=60',
        { steps: 2, lateConfigMs: 1500 });
    });

    // ── A slow polygon: cold link, in-place remount, Back ────────────────
    await step('a slow polygon (600 ms): the cold link, an in-place remount and Back are fitted', async () => {
      const c = await browser.newContext({ viewport: { width: 1280, height: 800 }, reducedMotion: 'reduce' });
      await c.addInitScript(countMapObservers);
      let polygons = 0;
      await c.route(/\/api\/config\/dagi\/polygons(\?|$)/, async (route) => {
        polygons++;
        await delay(600);
        await route.continue();
      });
      const p = await c.newPage();
      p.on('pageerror', (e) => errors.push('slow: ' + String(e)));
      await p.clock.install();
      const link = '#/live?kiosk=1&tour=&every=60&kommune=0751';
      await p.goto(BASE + '/' + link);
      await liveReady(p);
      await waitAreaKiosk(p);
      assert.equal(polygons, 1, 'the outline was asked for again');
      assert.equal(await mapObservers(p), 1);
      await shot(p, '1280-slow-polygon');

      // The soak test's seam: remount at the next heartbeat.
      await p.evaluate(() => { window.__k0 = window._liveKiosk(); window.LiveKiosk._setRemountOverrideMs(1000); });
      await p.clock.runFor(61000);
      await p.waitForFunction(() => !!window._liveKiosk() && window._liveKiosk() !== window.__k0, null, { timeout: 20000 });
      await p.evaluate(() => { window.__k0 = null; window.LiveKiosk._setRemountOverrideMs(null); });
      await waitAreaKiosk(p);
      assert.equal(await p.evaluate(() => window.LiveKiosk.remounts()), 1);
      assert.equal(await mapObservers(p), 1, 'one map observer per mount');
      assert.equal(await p.evaluate(() => location.hash), link);

      await p.keyboard.press('Escape');
      await p.waitForFunction(() => !document.body.classList.contains('kiosk') && !window._liveKiosk() &&
        window._liveGetMap && window._liveGetMap() && location.hash === '#/live', null, { timeout: 20000 });
      await assertOneMapObserverAfterKiosk(p);
      await p.goBack();
      await p.waitForFunction((h) => location.hash === h, link, { timeout: 10000 });
      await waitAreaKiosk(p);
      assert.equal(await mapObservers(p), 1);
      await shot(p, '1280-back');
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
      await waitRefitted(p, [375, 667], before);
      assert.equal((await kioskStats(p)).refits, before + 1, 'one refit for the viewport change');
      assert.equal(await label(p), await p.evaluate(() => window.DagiFilter.selectedEntry().label));
      const lb = await p.locator('.live-kiosk-step-label').boundingBox();
      assert(lb && lb.x >= 0 && lb.x + lb.width <= 375 && lb.y >= 0 && lb.y + lb.height <= 667, 'the area name is off screen: ' + JSON.stringify(lb));
      assert.equal(await p.evaluate(() => document.documentElement.scrollWidth), 375, 'sideways scroll');
      assert.equal(await p.evaluate(() => localStorage.getItem('meshcore-dagi-filter')), null, 'the kiosk area was saved');
      await shot(p, '375-after-fullscreen');
      await c.close();
    });

    await m2Steps(browser, BASE, errors);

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

// ── #1040 M2: the area kiosk's numbers ───────────────────────────────────
const PK = (k) => 'e1055' + k; // the seed's keys (seed-1055-live-dagi-nodes.sql)
const IN_A = PK('a0100000000000000000000000000000000000000000000000000000001');   // Aarhus C
const IN_B = PK('a0200000000000000000000000000000000000000000000000000000002');   // Aarhus, Trøjborg
const OUT_K = PK('b0100000000000000000000000000000000000000000000000000000003');  // København K
const OUT_O = PK('c0100000000000000000000000000000000000000000000000000000004');  // Odense C
const M2_LINK = (theme) => '#/live?kiosk=1&tour=AARHUS,ODENSE&every=60&theme=' + theme + '&kommune=0751';
const MIN = 60000;
const iso = (ms) => new Date(ms).toISOString();
const momentNode = (pk, name) => ({ publicKey: pk, name, role: 'repeater', lat: 56.15, lon: 10.2 });
// The history the server would serve, newest first: one moment of the area
// (a record link with one end in Aarhus) and two of other areas.
const m2History = (now) => [
  { id: 'm2-out-new', kind: 'new_node', at: iso(now - 60000), node: momentNode(OUT_K, 'DK1055 Kobenhavn K') },
  { id: 'm2-out-busy', kind: 'busiest_repeater', at: iso(now - 120000), relays: 300, windowMinutes: 10, node: momentNode(OUT_O, 'DK1055 Odense C') },
  { id: 'm2-in-link', kind: 'record_link', at: iso(now - 180000),
    link: { a: momentNode(IN_A, 'DK1055 Aarhus C'), b: momentNode(OUT_O, 'DK1055 Odense C'), distanceKm: 115.4 } },
];
let m2Seq = 0;
// A Live-shaped packet frame (store.go broadcastMap), as the #1055 suites'.
function advertFrame(pk, at) {
  m2Seq++;
  return { type: 'packet', data: {
    id: 1040200 + m2Seq, hash: ('1040b' + m2Seq.toString(16)).padEnd(16, '0'),
    raw_hex: '11', path_json: '[]', observer_id: 'e2e-1040-observer', observer_name: 'e2e observer',
    timestamp: iso(at), snr: 5, rssi: -90,
    decoded: { header: { payloadTypeName: 'ADVERT' }, payload: { pubKey: pk, name: 'n' + pk.slice(0, 8) }, path: { hops: [] } },
  } };
}
const texts = (page, sel) => page.evaluate((sel) => [...document.querySelectorAll(sel)].map((e) => e.textContent), sel);
// dagi-area's text for the tiles and the quiet line, read from the server
// as the kiosk reads it (the same 24 h snapshot).
async function overview(page) {
  const o = await page.evaluate(() => fetch('/api/analytics/dagi-area?kommune=0751', { headers: { 'x-e2e-own': '1' } }).then((r) => r.json()));
  const r = o.row;
  const hours = o.partialWindow && o.coveredHours > 0 ? Math.max(1, Math.round(o.coveredHours)) : 24;
  const fmt = (n) => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return {
    area: r.name + ' ' + fmt(r.active),
    busiest: o.busiestRepeaters && o.busiestRepeaters[0] ? (o.busiestRepeaters[0].name || o.busiestRepeaters[0].publicKey.slice(0, 8)) : '—',
    quiet: r.nodes === 0 ? 'No nodes in ' + r.name + ' yet'
      : 'Quiet in ' + r.name + ' · ' + fmt(r.heard) + (r.heard === 1 ? ' packet' : ' packets') + ' heard here in ' + hours + ' h',
  };
}

async function openM2(browser, BASE, errors, o) {
  const ctx = await browser.newContext(Object.assign({ viewport: o.viewport, reducedMotion: 'reduce' },
    o.touch ? { hasTouch: true, isMobile: true } : {}));
  const m = { ctx, sockets: [], reads: { status: 0, dagi: 0, areas: 0 }, momentsSeeded: 0 };
  await ctx.route(/\/api\/config\/client(\?|$)/, async (route) => {
    const res = await route.fetch();
    await route.fulfill({ response: res, json: Object.assign(await res.json(), { moments: { enabled: true, historySize: 50 } }) });
  });
  await ctx.routeWebSocket(/.*/, (ws) => { m.sockets.push(ws); });
  const page = await ctx.newPage();
  m.page = page;
  page.on('pageerror', (e) => errors.push('m2 ' + o.name + ': ' + String(e)));
  page.on('request', (r) => {
    if (r.headers()['x-e2e-own']) return; // overview(): the test's own read
    const p = new URL(r.url()).pathname;
    if (p === '/api/nodes/network-status') m.reads.status++;
    else if (p === '/api/analytics/dagi-area') m.reads.dagi++;
    else if (p === '/api/analytics/areas') m.reads.areas++;
  });
  await page.clock.install();
  // The history is stamped with the page's clock when it is asked for.
  await ctx.route(/\/api\/moments(\?|$)/, async (route) => {
    m.momentsSeeded++;
    route.fulfill({ json: { moments: m2History(await page.evaluate(() => Date.now()).catch(() => Date.now())) } });
  });
  // The page counts the bulk answers it has read. A step that runs the clock
  // past a poll waits for them first: an answer still on its way when the
  // clock jumps would be shared by the next poll (api()'s in-flight entry) or
  // cached with the later time, and that poll would make no request (#2015).
  await page.addInitScript(() => {
    const json = Response.prototype.json, fetch = window.fetch;
    const own = new WeakSet(); // the test's own overview() read is not the page's
    window.__bulkAnswers = 0;
    window.fetch = function (input, init) {
      const p = fetch.apply(this, arguments);
      const h = init && init.headers;
      return h && h['x-e2e-own'] ? p.then((r) => { own.add(r); return r; }) : p;
    };
    Response.prototype.json = function () {
      const read = json.call(this);
      if (!own.has(this) && /\/api\/(nodes\/network-status|analytics\/(areas|dagi-area))(\?|$)/.test(this.url)) {
        read.then(() => { window.__bulkAnswers++; }, () => {});
      }
      return read;
    };
  });
  m.send = (frame) => m.sockets[m.sockets.length - 1].send(JSON.stringify(frame));
  m.now = () => page.evaluate(() => Date.now());
  m.bulk = () => m.reads.status + m.reads.dagi + m.reads.areas;
  m.answersIn = async () => {
    const deadline = Date.now() + 10000;
    while (await page.evaluate(() => window.__bulkAnswers) < m.bulk()) {
      if (Date.now() > deadline) throw new Error('bulk answers read: ' + (await page.evaluate(() => window.__bulkAnswers)) + ' of ' + m.bulk());
      await new Promise((r) => setTimeout(r, 10));
    }
  };
  // Runs the page clock in 50 s slices with a heartbeat before each, so the
  // app never reopens a silent socket (a reopen reads the numbers too).
  m.run = async (ms) => {
    for (let left = ms; left > 0; left -= 50000) {
      m.send({ type: 'heartbeat' });
      await page.clock.runFor(Math.min(50000, left));
    }
    await page.waitForTimeout(50);
  };
  await page.goto(BASE + '/' + M2_LINK(o.theme));
  await liveReady(page);
  await page.waitForFunction(() => window._liveKiosk && window._liveKiosk() && window._liveKiosk().stats().steps === 1 &&
    window._liveMoments && window._liveMoments(), null, { timeout: 20000 });
  m.ov = await overview(page);
  // The first reads and the first 2 s tick.
  for (let i = 0; i < 40; i++) {
    await m.answersIn();
    await page.clock.runFor(500);
    const v = await texts(page, '.live-kiosk-tile-area');
    if (v[0] === m.ov.area) break;
  }
  return m;
}

const quietState = (page) => page.evaluate(() => {
  const q = document.querySelector('.live-kiosk-quiet');
  if (!q) return null;
  const r = q.querySelector('.live-kiosk-quiet-text').getBoundingClientRect();
  const tiles = [...document.querySelectorAll('.live-kiosk-tile')].map((t) => t.getBoundingClientRect());
  return { hidden: q.hidden, shown: r.width > 0 && r.height > 0, text: q.textContent, role: q.getAttribute('role'),
    box: [r.left, r.top, r.right, r.bottom], tilesBottom: Math.max(...tiles.map((t) => t.bottom)), tilesTop: Math.min(...tiles.map((t) => t.top)),
    vw: innerWidth, vh: innerHeight, sw: document.documentElement.scrollWidth };
});

// The #1668 axe rules on the area kiosk, and the quiet line's own contrast
// (its tile blended over black and over white, as the #883 a11y suite does).
async function axeAreaKiosk(page, rules) {
  const allowlist = axeHarness.loadAllowlist();
  const r = await new AxeBuilder({ page }).withRules(rules).analyze();
  const net = [];
  for (const v of r.violations) for (const node of v.nodes) {
    const mv = axeHarness.matchViolation('/live?kiosk=1', v.id, node, allowlist);
    if (!(mv.allowed && !mv.overflow)) net.push(v.id + ' ' + JSON.stringify(node.target));
  }
  assert.deepEqual(net, [], 'axe net violations');
  const seen = [...r.passes, ...r.incomplete].some((v) => v.nodes.some((n) => /live-kiosk-quiet/.test(JSON.stringify(n.target))));
  assert(seen, 'axe never looked at the quiet line: ' + JSON.stringify([...r.passes, ...r.incomplete, ...r.inapplicable].map((v) => v.id)));
  const c = await page.evaluate(() => {
    const q = document.querySelector('.live-kiosk-quiet-text');
    return { fg: getComputedStyle(q).color, bg: getComputedStyle(q).backgroundColor };
  });
  const ratio = worstContrast(c.fg, c.bg);
  assert(ratio >= 4.5, 'quiet line contrast ' + ratio.toFixed(2) + ' (' + c.fg + ' on ' + c.bg + ')');
  return ratio;
}
function parseColour(s) {
  let m = s.match(/^rgba?\(([^)]+)\)$/);
  if (m) { const p = m[1].split(/[ ,/]+/).filter(Boolean).map(Number); return { r: p[0] / 255, g: p[1] / 255, b: p[2] / 255, a: p.length > 3 ? p[3] : 1 }; }
  m = s.match(/^color\(srgb ([^)]+)\)$/);
  if (m) { const p = m[1].split(/[ /]+/).filter(Boolean).map(Number); return { r: p[0], g: p[1], b: p[2], a: p.length > 3 ? p[3] : 1 }; }
  throw new Error('colour: ' + s);
}
function worstContrast(fg, bg) {
  const lin = (v) => (v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4));
  const lum = (c) => 0.2126 * lin(c.r) + 0.7152 * lin(c.g) + 0.0722 * lin(c.b);
  const over = (c, base) => ({ r: c.r * c.a + base * (1 - c.a), g: c.g * c.a + base * (1 - c.a), b: c.b * c.a + base * (1 - c.a) });
  const ratio = (a, b) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
  const f = parseColour(fg), b = parseColour(bg);
  return Math.min(...[0, 1].map((base) => ratio(over(f, base), over(b, base))));
}

async function m2Steps(browser, BASE, errors) {
  console.log('\n#1040 M2 — the area kiosk\'s numbers and quiet line\n');
  const m = await openM2(browser, BASE, errors, { name: 'desktop', viewport: { width: 1280, height: 800 }, theme: 'dark' });
  const p = m.page;
  try {
    await step('M2 1280x800: frames inside the area move the packets/min tile, outside ones only the header pill', async () => {
      assert.equal((await texts(p, '.live-kiosk-tile-area'))[0], m.ov.area, 'the area part is dagi-area\'s row');
      const t0 = await m.now();
      for (const pk of [OUT_K, IN_A, OUT_O, IN_B, OUT_K]) m.send(advertFrame(pk, t0));
      await p.clock.runFor(2100);
      await p.waitForFunction(() => document.querySelector('.live-kiosk-tile-value').textContent === '2', null, { timeout: 5000 });
      assert.equal(await p.evaluate(() => document.getElementById('livePktRate').textContent), '5', 'the pill counts the whole mesh');
      assert.deepEqual(await texts(p, '.live-kiosk-tile-label'), ['packets/min', 'active nodes']);
      // A minute later both windows are empty again.
      await m.run(MIN);
      await p.clock.runFor(2100);
      assert.equal((await texts(p, '.live-kiosk-tile-value'))[0], '0');
      await shot(p, 'm2-1280-dark-tiles');
    });

    await step('M2: Moments in the area only: the history and the socket; the records are the area\'s', async () => {
      await p.waitForFunction(() => window._liveMoments().stats().history === 1, null, { timeout: 10000 });
      assert.deepEqual(await texts(p, '.live-kiosk-record-value'), ['115.4 km', m.ov.busiest]);
      assert.deepEqual(await texts(p, '.live-kiosk-record-label'), ['Longest link (24 h)', 'Most passed on (24 h)']);
      const now = await m.now();
      m.send({ type: 'moment', data: { id: 'm2-ws-out', kind: 'new_node', at: iso(now), node: momentNode(OUT_O, 'DK1055 Odense C') } });
      m.send({ type: 'moment', data: { id: 'm2-ws-in', kind: 'back_online', at: iso(now), silentHours: 30, node: momentNode(IN_B, 'DK1055 Aarhus Trojborg') } });
      m.send({ type: 'moment', data: { id: 'm2-ws-link', kind: 'record_link', at: iso(now),
        link: { a: momentNode(OUT_K, 'K'), b: momentNode(OUT_O, 'O'), distanceKm: 160 } } });
      await p.waitForSelector('.live-moment-card[data-moment-id="m2-ws-in"]', { timeout: 5000 });
      await p.clock.runFor(500);
      const ids = await p.evaluate(() => [...document.querySelectorAll('.live-moment-card')].map((c) => c.getAttribute('data-moment-id')));
      assert.deepEqual(ids, ['m2-ws-in']);
      assert.equal(await p.evaluate(() => window._liveMoments().stats().history), 2);
      assert.equal((await texts(p, '.live-kiosk-record-value'))[0], '115.4 km', 'a record link outside the area replaced the tile');
    });

    await step('M2: the quiet line comes 5 minutes after the area\'s last packet, says what dagi-area heard, and a packet hides it', async () => {
      m.send(advertFrame(IN_A, await m.now()));
      await p.clock.runFor(2100);
      let q = await quietState(p);
      assert(q && q.hidden && !q.shown && q.role === 'status', 'hidden after a packet: ' + JSON.stringify(q));
      await m.run(4 * MIN + 50000);
      assert((await quietState(p)).hidden, 'shown before 5 minutes');
      await m.run(12000);
      q = await quietState(p);
      assert(!q.hidden && q.shown, 'not shown after 5 minutes: ' + JSON.stringify(q));
      await shot(p, 'm2-1280-dark-quiet');
      assert.equal(q.text, m.ov.quiet);
      assert(q.box[0] >= 0 && q.box[2] <= q.vw && q.box[3] <= q.tilesTop + 0.5, 'the line sits above the tiles, on screen: ' + JSON.stringify(q));
      await axeAreaKiosk(p, axeHarness.RULES_DESKTOP);
      m.send(advertFrame(IN_B, await m.now()));
      await p.clock.runFor(2100);
      assert((await quietState(p)).hidden, 'a packet in the area did not hide the line');
      m.send(advertFrame(OUT_K, await m.now()));
    });

    await step('M2: request budget: 2 bulk reads per 60 s (network-status + dagi-area, no analytics/areas)', async () => {
      const per = [], r0 = Object.assign({}, m.reads);
      for (let i = 0; i < 3; i++) {
        await m.answersIn();
        const b = m.bulk();
        await m.run(MIN);
        per.push(m.bulk() - b);
      }
      assert.deepEqual(per, [2, 2, 2], 'bulk reads per 60 s');
      assert.equal(m.reads.areas, 0, 'analytics/areas was read');
      assert.deepEqual([m.reads.status - r0.status, m.reads.dagi - r0.dagi], [3, 3], 'one of each per round: ' + JSON.stringify(m.reads));
      console.log('    bulk reads per 60 s: ' + per.join(', ') + ' ' + JSON.stringify(m.reads));
    });

    await step('M2: hidden tab: 0 reads in 3 minutes; shown again: one round at once', async () => {
      const vis = (hidden) => p.evaluate((hidden) => {
        Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
        Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => (hidden ? 'hidden' : 'visible') });
        document.dispatchEvent(new Event('visibilitychange'));
      }, hidden);
      await vis(true);
      const b = m.bulk();
      await m.run(3 * MIN);
      assert.equal(m.bulk(), b, 'reads while hidden');
      await vis(false);
      await p.waitForTimeout(200);
      assert.equal(m.bulk() - b, 2, 'one round on show');
    });
  } finally {
    await m.ctx.close();
  }

  // ── Both sizes, both themes: layout, axe, screenshots ─────────────────
  const cells = [
    { name: 'desktop-light', viewport: { width: 1280, height: 800 }, theme: 'light', rules: axeHarness.RULES_DESKTOP },
    { name: 'phone-dark', viewport: { width: 375, height: 560 }, theme: 'dark', touch: true, rules: axeHarness.RULES_MOBILE },
    { name: 'phone-light', viewport: { width: 375, height: 560 }, theme: 'light', touch: true, rules: axeHarness.RULES_MOBILE },
  ];
  for (const cell of cells) {
    await step('M2 ' + cell.viewport.width + 'x' + cell.viewport.height + ' ' + cell.theme + ': the tiles and the quiet line on screen; axe 0 net; contrast', async () => {
      const c = await openM2(browser, BASE, errors, cell);
      try {
        assert.equal(await c.page.evaluate(() => document.documentElement.getAttribute('data-theme')), cell.theme);
        await c.run(5 * MIN + 5000);
        const q = await quietState(c.page);
        await shot(c.page, 'm2-' + cell.viewport.width + '-' + cell.theme + '-quiet');
        assert(!q.hidden && q.shown && q.text === c.ov.quiet, 'quiet line: ' + JSON.stringify(q));
        assert(q.box[0] >= 0 && q.box[1] >= 0 && q.box[2] <= q.vw + 0.5 && q.box[3] <= q.vh + 0.5, 'off screen: ' + JSON.stringify(q));
        assert.equal(q.sw, q.vw, 'sideways scroll');
        if (cell.touch) assert(q.box[1] >= q.tilesBottom - 0.5, 'on a phone the line is under the tiles: ' + JSON.stringify(q));
        else assert(q.box[3] <= q.tilesTop + 0.5, 'on a TV the line is above the tiles: ' + JSON.stringify(q));
        const tiles = await c.page.evaluate(() => [...document.querySelectorAll('.live-kiosk-tile')].map((t) => {
          const r = t.getBoundingClientRect(); return [r.left, r.top, r.right, r.bottom];
        }));
        assert(tiles.length === 3 && tiles.every((t) => t[0] >= 0 && t[2] <= cell.viewport.width + 0.5 && t[3] <= cell.viewport.height + 0.5),
          'a tile off screen: ' + JSON.stringify(tiles));
        if (cell.touch) assert(new Set(tiles.map((t) => Math.round(t[1]))).size === 1, 'the phone tiles are one row: ' + JSON.stringify(tiles));
        const ratio = await axeAreaKiosk(c.page, cell.rules);
        console.log('    quiet line contrast (worst over the map): ' + ratio.toFixed(2));
      } finally {
        await c.ctx.close();
      }
    });
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
