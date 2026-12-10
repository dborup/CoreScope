#!/usr/bin/env node
/**
 * E2E (#740, owner decision of 2026-12-10, replacing decision 7): the Map
 * and Live zoom to the Danish area a link names.
 *
 * The bug: Home's "Find your area" → 7620 → Map (or Live) filtered and drew
 * the outline, but the map stayed on the saved or default view, as only a
 * user's pick fitted.
 *
 * The suite starts its own server (CORESCOPE_SERVER_BIN) on a migrated copy
 * of test-fixtures/e2e-fixture.db (or E2E_FIXTURE_DB), seeded with
 * test-fixtures/seed-1039-home-area-nodes.sql (#1039's harness). Nothing
 * leaves the machine. 7620's box comes from the server's own polygon
 * endpoint; the Map's Leaflet map is caught as it is made (L.Map init hook),
 * Live's through window._liveGetMap.
 *
 * At 1280x800 and at 375x560 with touch, from a cold start:
 *   1. #/map?postnr=7620: the map's bounds contain 7620 and the area fills
 *      a good part of the view (not the default view).
 *   2. #/live?postnr=7620: the same.
 *   3. A saved map view (Copenhagen) plus the link: the Map still fits, and
 *      so does Live, cold and on an in-app link from the Map; with the
 *      outline checkbox off too (a hidden outline is fitted).
 *   4. Home, "Find your area": type 7620, Find, then a real tap (a click at
 *      1280) on the card's Map chip: the Map fits.
 *   5. After a fit, a manual pan (a drag, a finger at 375), then a node
 *      reload (Map: Last heard; Live: Show all nodes) and the outline
 *      checkbox off and on: the map stays where the user put it.
 *
 * Usage:
 *   (cd cmd/server && go build -o ../../corescope-server .)
 *   (cd cmd/migrate && go build -o ../../corescope-migrate .)
 *   CORESCOPE_SERVER_BIN=./corescope-server CORESCOPE_MIGRATE_BIN=./corescope-migrate \
 *     node test-issue-740-fit-area-links-e2e.js
 * Optional: E2E_PORT_BASE (default 13900) is the first port tried;
 * E2E_FIXTURE_DB is the fixture to copy; SCREENSHOT_DIR writes screenshots.
 */
'use strict';

const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { chromium } = require('playwright');
const { tapWhenSettled } = require('./tests/e2e-tap');
const { requiredFile, stop, startServer, liveReady, delay } = require('./tests/e2e-1055-live');

const SHOTS = process.env.SCREENSHOT_DIR || '';
const SEED = 'test-fixtures/seed-1039-home-area-nodes.sql';
const PHONE = { width: 375, height: 560 };
const DESKTOP = { width: 1280, height: 800 };
const COPENHAGEN = { lat: 55.68, lng: 12.57, zoom: 11 };
const OUTLINE_KEY = 'meshcore-map-selected-area-outline';

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.stack || e)); }
}

/** 7620's box [south, west, north, east] from the polygon endpoint
 *  (rings: [lon0, lat0, dlon, dlat, ...] in quantum degrees). */
async function areaBox(base) {
  const r = await fetch(base + '/api/config/dagi/polygons?layer=postnummer&code=7620');
  assert(r.ok, 'polygon endpoint: HTTP ' + r.status);
  const d = await r.json();
  let s = 90, w = 180, n = -90, e = -180;
  for (const f of d.features) for (const ring of f.rings) {
    let x = 0, y = 0;
    for (let i = 0; i < ring.length; i += 2) {
      x += ring[i]; y += ring[i + 1];
      const lon = x * d.quantum, lat = y * d.quantum;
      s = Math.min(s, lat); n = Math.max(n, lat); w = Math.min(w, lon); e = Math.max(e, lon);
    }
  }
  assert(s > 56 && n < 57 && w > 7.9 && e < 9, '7620 is not around Lemvig: ' + JSON.stringify([s, w, n, e]));
  return [s, w, n, e];
}

async function context(browser, base, viewport, opts) {
  const o = opts || {};
  const phone = viewport.width < 600;
  const ctx = await browser.newContext({ viewport, hasTouch: phone, isMobile: phone, baseURL: base });
  await ctx.addInitScript(([saved, outlineOff]) => {
    try {
      if (!sessionStorage.getItem('e2e-init')) {
        sessionStorage.setItem('e2e-init', '1');
        localStorage.setItem('meshcore-user-level', 'new');
        localStorage.setItem('meshcore-theme', 'light');
        ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh']
          .forEach((k) => localStorage.setItem('meshcore-gesture-hints-' + k, 'seen'));
        if (saved) {
          localStorage.setItem('map-view', saved);
          localStorage.setItem('live-map-view', saved);
        }
        if (outlineOff) localStorage.setItem('meshcore-map-selected-area-outline', 'false');
      }
    } catch (_) { /* storage blocked */ }
    // Every Leaflet map the page makes, newest last (Leaflet sets window.L).
    window.__maps = [];
    let real;
    Object.defineProperty(window, 'L', {
      configurable: true,
      get() { return real; },
      set(v) { real = v; try { v.Map.addInitHook(function () { window.__maps.push(this); }); } catch (_) { /* */ } },
    });
  }, [o.saved ? JSON.stringify(o.saved) : '', !!o.outlineOff]);
  return ctx;
}

/** The page's map: Live's own hook, else the newest Leaflet map. */
const MAP_JS = 'function () { return (location.hash.indexOf("#/live") === 0 && window._liveGetMap) ? window._liveGetMap() : window.__maps[window.__maps.length - 1]; }';

async function view(page) {
  return page.evaluate((getter) => {
    const map = (0, eval)('(' + getter + ')')();
    if (!map) return null;
    const b = map.getBounds(), c = map.getCenter();
    return { s: b.getSouth(), w: b.getWest(), n: b.getNorth(), e: b.getEast(), lat: c.lat, lng: c.lng, zoom: map.getZoom() };
  }, MAP_JS);
}

const contains = (v, box) => !!v && v.s <= box[0] && v.w <= box[1] && v.n >= box[2] && v.e >= box[3];
// Fitted, not merely in view: the area spans most of the view one way.
const fills = (v, box) => !!v && Math.max((box[2] - box[0]) / (v.n - v.s), (box[3] - box[1]) / (v.e - v.w)) > 0.5;

async function waitFitted(page, box, label) {
  try {
    await page.waitForFunction(([getter, b]) => {
      const map = (0, eval)('(' + getter + ')')();
      if (!map) return false;
      const v = map.getBounds();
      const h = (b[2] - b[0]) / (v.getNorth() - v.getSouth()), w = (b[3] - b[1]) / (v.getEast() - v.getWest());
      return v.getSouth() <= b[0] && v.getWest() <= b[1] && v.getNorth() >= b[2] && v.getEast() >= b[3] && Math.max(h, w) > 0.5;
    }, [MAP_JS, box], { timeout: 15000 });
  } catch (_) {
    throw new Error(label + ': the map is not fitted to 7620 ' + JSON.stringify(box) + ', view ' + JSON.stringify(await view(page)));
  }
  await delay(700); // the fit's animation and moveend; it must hold
  const v = await view(page);
  assert(contains(v, box) && fills(v, box), label + ': the fit did not hold ' + JSON.stringify(v));
  return v;
}

async function mapLoaded(page) {
  await page.waitForFunction(() => { const l = document.getElementById('leaflet-map'); return l && l.getAttribute('data-loaded') === 'true'; }, null, { timeout: 20000 });
}

/** Home draws its page again once the client config is in, which takes
 *  the area field (and anything typed in it) with it: wait until the same
 *  field has stayed for 800 ms. */
async function homeSettled(page) {
  await page.waitForSelector('#homeAreaInput');
  for (let n = 0; n < 15; n++) {
    await page.evaluate(() => { window.__areaInput = document.getElementById('homeAreaInput'); });
    await delay(800);
    if (await page.evaluate(() => window.__areaInput === document.getElementById('homeAreaInput'))) return;
  }
  throw new Error('Home never settled: the area field kept being replaced');
}

async function shot(page, name) {
  if (!SHOTS) return;
  fs.mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: path.join(SHOTS, 'fit-' + name + '.png') });
}

/** A manual pan: a mouse drag, or a finger through CDP on a phone. */
async function pan(page, phone) {
  const sel = (await page.evaluate(() => location.hash.indexOf('#/live') === 0)) ? '#liveMap' : '#leaflet-map';
  const b = await page.locator(sel).boundingBox();
  const x = b.x + b.width / 2, y = b.y + b.height / 2;
  if (!phone) {
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x - 160, y - 120, { steps: 10 });
    await page.mouse.up();
  } else {
    const cdp = await page.context().newCDPSession(page);
    const touch = (type, px, py) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x: px, y: py }] });
    await touch('touchStart', x, y);
    for (let k = 1; k <= 10; k++) { await touch('touchMove', x - 12 * k, y - 9 * k); await delay(16); }
    await delay(200); // held still: no fling
    await touch('touchEnd');
    await cdp.detach();
  }
  await delay(700);
}

const moved = (a, b) => Math.abs(a.lat - b.lat) > 1e-6 || Math.abs(a.lng - b.lng) > 1e-6 || a.zoom !== b.zoom;

/** A node reload and the outline checkbox off and on, through their own
 *  change handlers (the controls may be folded away on a phone). */
async function refresh(page, live) {
  const before = await page.evaluate(() => performance.getEntriesByType('resource').filter((e) => /\/api\/nodes\?/.test(e.name)).length);
  await page.evaluate(([isLive, key]) => {
    const fire = (el) => el.dispatchEvent(new Event('change', { bubbles: true }));
    if (isLive) {
      const all = document.getElementById('liveShowAllRegionNodes');
      all.checked = !all.checked; fire(all);
    } else {
      const lh = document.getElementById('mcLastHeard');
      lh.value = [...lh.options].map((o) => o.value).find((v) => v !== lh.value); fire(lh);
    }
    const cb = document.getElementById(isLive ? 'liveSelectedAreaToggle' : 'mcSelectedArea');
    cb.checked = false; fire(cb);
    cb.checked = true; fire(cb);
    void key;
  }, [live, OUTLINE_KEY]);
  await page.waitForFunction((n) => performance.getEntriesByType('resource').filter((e) => /\/api\/nodes\?/.test(e.name)).length > n, before, { timeout: 15000 });
  if (!live) await mapLoaded(page);
  await delay(1500);
}

async function main() {
  const serverBin = requiredFile('CORESCOPE_SERVER_BIN');
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-740-fit-'));
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
  const errors = [];
  const track = (page) => {
    page.on('console', (m) => { if (m.type() === 'error' && !/tile|net::ERR|Failed to load resource/i.test(m.text())) errors.push(m.text()); });
    page.on('pageerror', (e) => errors.push(String(e)));
  };
  let server = null;
  try {
    server = await startServer(serverBin, path.join(scratch, 'srv'), {}, SEED, {});
    const BASE = server.base;
    const BOX = await areaBox(BASE);
    console.log('\n#740 — the Map and Live fit to the area a link names (' + BASE + ')\n');

    for (const [vp, label] of [[DESKTOP, '1280x800'], [PHONE, '375x560 touch']]) {
      const phone = vp === PHONE;

      await step(label + ', cold #/map?postnr=7620: the map fits 7620, not the default view', async () => {
        const ctx = await context(browser, BASE, vp);
        const page = await ctx.newPage();
        track(page);
        await page.goto('/#/map?postnr=7620');
        await mapLoaded(page);
        await page.waitForFunction(() => document.querySelectorAll('path.dagi-outline').length === 1, null, { timeout: 15000 });
        await waitFitted(page, BOX, 'map');
        await shot(page, 'map-' + vp.width);
        await ctx.close();
      });

      await step(label + ', cold #/live?postnr=7620: Live fits 7620', async () => {
        const ctx = await context(browser, BASE, vp);
        const page = await ctx.newPage();
        track(page);
        await page.goto('/#/live?postnr=7620');
        await liveReady(page);
        await waitFitted(page, BOX, 'live');
        await shot(page, 'live-' + vp.width);
        await ctx.close();
      });

      for (const outlineOff of [false, true]) {
        const also = outlineOff ? ' and the outline checkbox off' : '';
        await step(label + ', a saved view (Copenhagen)' + also + ' plus #/map?postnr=7620: the Map still fits', async () => {
          const ctx = await context(browser, BASE, vp, { saved: COPENHAGEN, outlineOff });
          const page = await ctx.newPage();
          track(page);
          await page.goto('/#/map?postnr=7620');
          await mapLoaded(page);
          await waitFitted(page, BOX, 'map over a saved view');
          if (outlineOff) assert.equal(await page.locator('path.dagi-outline').count(), 0, 'the hidden outline is drawn');
          await ctx.close();
        });
        // Cold, then an in-app link from the Map: Live restores its saved
        // view after its first node load, which an outline served from the
        // cache would beat (the restore must not undo the fit).
        await step(label + ', a saved view (Copenhagen)' + also + ' plus #/live?postnr=7620, cold and in-app from the Map: Live still fits', async () => {
          const ctx = await context(browser, BASE, vp, { saved: COPENHAGEN, outlineOff });
          const page = await ctx.newPage();
          track(page);
          await page.goto('/#/live?postnr=7620');
          await liveReady(page);
          await waitFitted(page, BOX, 'cold live over a saved view');
          await page.goto('/#/map');
          await mapLoaded(page);
          await page.evaluate(() => { location.hash = '#/live?postnr=7620'; });
          await liveReady(page);
          await waitFitted(page, BOX, 'in-app live over a saved view');
          await ctx.close();
        });
      }

      await step(label + ', Home "Find your area" 7620, then a real ' + (phone ? 'tap' : 'click') + ' on Map: the Map fits', async () => {
        const ctx = await context(browser, BASE, vp, { saved: COPENHAGEN });
        const page = await ctx.newPage();
        track(page);
        await page.goto('/#/home');
        await homeSettled(page);
        if (phone) await tapWhenSettled(page, '#homeAreaInput'); else await page.click('#homeAreaInput');
        await page.keyboard.type('7620');
        await page.waitForFunction(() => /^7620 /.test(document.getElementById('homeAreaHint').textContent));
        if (phone) await tapWhenSettled(page, '.home-area-find'); else await page.click('.home-area-find');
        await page.waitForSelector('#homeAreaCard:not([hidden]) .home-area-chip[data-link="map"]', { timeout: 15000 });
        if (phone) await tapWhenSettled(page, '.home-area-chip[data-link="map"]'); else await page.click('.home-area-chip[data-link="map"]');
        await page.waitForFunction(() => /^#\/map\?postnr=7620$/.test(location.hash));
        await mapLoaded(page);
        await waitFitted(page, BOX, 'map from Home');
        await shot(page, 'home-map-' + vp.width);
        await ctx.close();
      });

      for (const where of ['map', 'live']) {
        await step(label + ', ' + where + ': after a manual pan, a node reload and the outline checkbox do not refit', async () => {
          const ctx = await context(browser, BASE, vp);
          const page = await ctx.newPage();
          track(page);
          await page.goto('/#/' + where + '?postnr=7620');
          if (where === 'map') await mapLoaded(page); else await liveReady(page);
          const fitted = await waitFitted(page, BOX, where);
          await pan(page, phone);
          const panned = await view(page);
          assert(moved(fitted, panned), 'the pan did not move the map ' + JSON.stringify([fitted, panned]));
          await refresh(page, where === 'live');
          const after = await view(page);
          assert(!moved(panned, after), 'a refresh moved the map after the pan: ' + JSON.stringify({ panned, after }));
          await ctx.close();
        });
      }
    }

    await step('no console errors', async () => {
      assert.deepEqual(errors, []);
    });
  } finally {
    await browser.close();
    if (server) await stop(server.child);
    fs.rmSync(scratch, { recursive: true, force: true });
  }
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
