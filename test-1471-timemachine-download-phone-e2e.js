#!/usr/bin/env node
/**
 * E2E (#1471): on a phone, Map Controls no longer covers the time machine's
 * Download timelapse button, and the gear that opens and closes Map
 * Controls is a 44x44 px tap target.
 *
 * The timelapse GIF follows the node types ticked in Map Controls (#1460),
 * so a phone user opens Map Controls while the time machine is open. Map
 * Controls then covered the panel's Download timelapse button, and the user
 * had to close it first (one tap on the gear more). While the time machine
 * is open, Map Controls now stops above its panel (--tm-panel-room,
 * public/map-timemachine.js + style.css) and scrolls in what is left.
 *
 * The suite starts its own server (CORESCOPE_SERVER_BIN, the
 * tests/e2e-area-share-server.js harness, share.growth.enabled on) on a
 * migrated copy of test-fixtures/e2e-fixture.db (or E2E_FIXTURE_DB) with
 * test-fixtures/seed-1460-timelapse-settings.sql. Nothing leaves the machine.
 *
 * Asserts, with real taps (375x560 dark, 360x640 light; touch) from a cold
 * start on Home:
 *   1. Map, the time machine, the gear (tapped at the corner of its 44 px
 *      box, outside the 36 px icon), two node types unticked, Download
 *      timelapse: 6 taps, no closing tap. Map Controls stays open while the
 *      types are chosen; the download button is the element under its
 *      middle; the GIF downloaded follows the ticked types; Map Controls
 *      ends above the time machine panel and its last node type is reached
 *      by scrolling inside it; no sideways scroll.
 *   2. The gear: every corner of the 44x44 box centred on it hits it, its
 *      icon box and place are unchanged (36 px, 10 px from the map's top
 *      and right edge), and a second tap closes Map Controls.
 *   3. Closing the time machine gives Map Controls its full height back.
 * And with real clicks at 1280x800 (mouse, light): Map Controls (open by
 * default) and the time machine panel do not meet, Map Controls' height is
 * not changed by the time machine, and the download works.
 * No console errors.
 *
 * Usage:
 *   (cd cmd/server && go build -o ../../corescope-server .)
 *   (cd cmd/migrate && go build -o ../../corescope-migrate .)
 *   CORESCOPE_SERVER_BIN=./corescope-server CORESCOPE_MIGRATE_BIN=./corescope-migrate \
 *     node test-1471-timemachine-download-phone-e2e.js
 * Optional: E2E_PORT_BASE (default 18471), E2E_FIXTURE_DB, SCREENSHOT_DIR.
 * Needs the sqlite3 CLI (the seed), as the #1460 suite.
 */
'use strict';

const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { chromium } = require('playwright');
const { requiredFile, stop, startServer } = require('./tests/e2e-area-share-server');
const { tapWhenSettled } = require('./tests/e2e-tap');

const SHOTS = process.env.SCREENSHOT_DIR || '';
const PORT_BASE = Number(process.env.E2E_PORT_BASE || 18471);
const SEED = 'test-fixtures/seed-1460-timelapse-settings.sql';
const GIF = '/api/analytics/growth/timelapse.gif';
const TM = '[data-testid="tm-gif"]';
const GEAR = '#mapControlsToggle';
const MC = '#mapControls';

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.stack || e)); }
}

async function main() {
  const serverBin = requiredFile('CORESCOPE_SERVER_BIN');
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-1471-'));
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
  const errors = [];
  let server = null;
  try {
    server = await startServer(serverBin, path.join(scratch, 'on'), false, PORT_BASE, { growth: { enabled: true } }, SEED, {});
    const BASE = server.base;
    console.log('\n#1471 — Map Controls leaves the time machine\'s Download timelapse reachable on a phone (' + BASE + ')\n');

    async function cold(viewport, touch, theme) {
      const ctx = await browser.newContext({ viewport, hasTouch: touch, isMobile: touch, colorScheme: theme, acceptDownloads: true, deviceScaleFactor: 1 });
      await ctx.route(/^https?:\/\/(?!localhost|127\.0\.0\.1)/i, (route) => route.fulfill({ status: 204, body: '' }));
      await ctx.addInitScript(() => {
        try {
          ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh']
            .forEach((k) => localStorage.setItem('meshcore-gesture-hints-' + k, 'seen'));
        } catch (_) {}
      });
      const page = await ctx.newPage();
      page.setDefaultTimeout(20000);
      page.on('console', (m) => { if (m.type() === 'error' && !/tile|net::ERR|Failed to load resource/i.test(m.text())) errors.push(m.text()); });
      page.on('pageerror', (e) => errors.push(String(e)));
      await page.goto(BASE + '/#/home', { waitUntil: 'domcontentloaded' });
      return { ctx, page };
    }
    async function shot(page, name) {
      if (!SHOTS) return;
      fs.mkdirSync(SHOTS, { recursive: true });
      await page.screenshot({ path: path.join(SHOTS, name + '.png') });
    }
    const sideways = (page) => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    const controlsOpen = (page) => page.evaluate((s) => { const c = document.querySelector(s); return !!c && !c.classList.contains('collapsed') && c.getBoundingClientRect().height > 0; }, MC);
    // geometry: the boxes the steps compare, in viewport px.
    const geometry = (page) => page.evaluate(({ mc, gear, gif }) => {
      const r = (el) => { const b = el.getBoundingClientRect(); return { left: b.left, top: b.top, right: b.right, bottom: b.bottom, width: b.width, height: b.height }; };
      const g = document.querySelector(gif);
      const gb = g.getBoundingClientRect();
      const under = document.elementFromPoint(gb.left + gb.width / 2, gb.top + gb.height / 2);
      const c = document.querySelector(mc);
      return {
        mc: r(c), gear: r(document.querySelector(gear)), tm: r(document.querySelector('[data-testid="tm-panel"]')),
        wrap: r(document.getElementById('map-wrap')), gif: r(g),
        gifUnder: under ? (under.closest(gif) ? 'tm-gif' : (under.closest(mc) ? 'Map Controls' : (under.id || String(under.className)))) : null,
        mcMaxHeight: getComputedStyle(c).maxHeight, mcScrolls: c.scrollHeight > c.clientHeight,
      };
    }, { mc: MC, gear: GEAR, gif: TM });

    async function openTimeMachine(page, tap) {
      await tap('[data-testid="tm-toggle"]');
      await page.waitForSelector('[data-testid="tm-panel"]', { state: 'visible' });
      await page.waitForFunction(() => /\d/.test((document.querySelector('[data-testid="tm-counter"]') || {}).textContent || ''));
      await page.waitForFunction((s) => { const a = document.querySelector(s); return a && !a.hidden && /^http/.test(a.getAttribute('href') || ''); }, TM);
    }
    // gearCorners: what each corner (1 px inside) of the 44x44 box centred
    // on the gear hits, and the corner a finger taps (outside the icon).
    const gearCorners = (page) => page.evaluate((sel) => {
      const g = document.querySelector(sel).getBoundingClientRect();
      const cx = g.left + g.width / 2, cy = g.top + g.height / 2, h = 22 - 1;
      const pts = [[cx - h, cy - h], [cx + h, cy - h], [cx - h, cy + h], [cx + h, cy + h]];
      return { hits: pts.map(([x, y]) => { const e = document.elementFromPoint(x, y); return !!(e && e.closest(sel)); }), tap: { x: cx - h, y: cy + h } };
    }, GEAR);

    for (const [vp, theme] of [[{ width: 375, height: 560 }, 'dark'], [{ width: 360, height: 640 }, 'light']]) {
      const tag = vp.width + 'x' + vp.height;
      await step(tag + ' touch: Map, time machine, the gear, two node types, Download timelapse in 6 taps; nothing covers the button; the gear is 44 px', async () => {
        const { ctx, page } = await cold(vp, true, theme);
        try {
          let taps = 0;
          const tap = async (sel, o) => { taps++; await tapWhenSettled(page, sel, o); };
          await tap('.bottom-nav [data-route="map"]');
          await page.waitForSelector('[data-testid="tm-toggle"]', { state: 'visible' });
          assert.equal(await controlsOpen(page), false, 'Map Controls starts closed on a phone');
          const max0 = await page.$eval(MC, (c) => getComputedStyle(c).maxHeight);
          await openTimeMachine(page, tap);

          // The gear: its 44x44 box, tapped at a corner outside its icon.
          const before = await geometry(page);
          assert.equal(Math.round(before.gear.width), 36, 'the icon box is unchanged');
          assert.equal(Math.round(before.gear.top - before.wrap.top), 10, 'the gear has not moved (top)');
          assert.equal(Math.round(before.wrap.right - before.gear.right), 10, 'the gear has not moved (right)');
          const corners = await gearCorners(page);
          assert.deepEqual(corners.hits, [true, true, true, true], 'every corner of the 44x44 box hits the gear');
          await page.touchscreen.tap(corners.tap.x, corners.tap.y);
          taps++;
          await page.waitForSelector(MC + ':not(.collapsed)');
          await page.waitForSelector('#mcRole_sensor', { state: 'attached', timeout: 30000 });

          // Two node types, the panel open after each.
          for (const r of ['companion', 'sensor']) {
            await tap('label[for="mcRole_' + r + '"]');
            await page.waitForFunction((id) => !document.getElementById(id).checked, 'mcRole_' + r);
            assert.equal(await controlsOpen(page), true, 'Map Controls closed while choosing types (after ' + r + ')');
          }
          await page.waitForFunction((s) => /role=repeater,room&/.test(document.querySelector(s).getAttribute('href') || ''), TM);

          const g = await geometry(page);
          await shot(page, '1471-open-' + tag + '-' + theme);
          assert.equal(g.gifUnder, 'tm-gif', 'Download timelapse is covered by ' + g.gifUnder);
          assert.ok(g.mc.bottom <= g.tm.top, 'Map Controls (bottom ' + g.mc.bottom + ') overlaps the time machine (top ' + g.tm.top + ')');
          assert.ok(g.gif.width >= 44 && g.gif.height >= 44, 'tm-gif ' + JSON.stringify(g.gif));
          assert.ok(await sideways(page) <= 0, 'sideways scroll');

          const [dl] = await Promise.all([page.waitForEvent('download', { timeout: 30000 }), tap(TM)]);
          assert.equal(await controlsOpen(page), true, 'still open after the download');
          assert.equal(taps, 6, 'taps from Home to the download');
          assert.ok(dl.url().startsWith(BASE + GIF + '?role=repeater,room&'), 'GIF ' + dl.url());
          const bytes = fs.readFileSync(await dl.path());
          assert.equal(bytes.slice(0, 6).toString('latin1'), 'GIF89a');
          console.log('    ' + tag + ': ' + taps + ' taps (on master Map Controls covered the button, so a tap on the gear to close it came first); Map Controls ' +
            Math.round(g.mc.top) + '–' + Math.round(g.mc.bottom) + ' px, time machine from ' + Math.round(g.tm.top) + ' px, scrolls: ' + g.mcScrolls);

          // The last node type is reached by scrolling inside Map Controls.
          await tapWhenSettled(page, 'label[for="mcRole_observer"]');
          await page.waitForFunction(() => !document.getElementById('mcRole_observer').checked);
          await tapWhenSettled(page, 'label[for="mcRole_observer"]');
          await page.waitForFunction(() => document.getElementById('mcRole_observer').checked);

          // A second tap on the gear closes Map Controls.
          await tapWhenSettled(page, GEAR, { minHeight: 36 });
          await page.waitForSelector(MC + '.collapsed', { state: 'attached' });

          // Closing the time machine (its × in the panel: the open Map
          // Controls covers the map's buttons on a phone, as before) gives
          // Map Controls its full height back.
          await tapWhenSettled(page, GEAR, { minHeight: 36 });
          await page.waitForSelector(MC + ':not(.collapsed)');
          const withTm = (await geometry(page)).mcMaxHeight;
          await tapWhenSettled(page, '.tm-close');
          await page.waitForSelector('[data-testid="tm-panel"]', { state: 'detached' });
          const without = await page.$eval(MC, (c) => ({ max: getComputedStyle(c).maxHeight, room: document.getElementById('map-wrap').style.getPropertyValue('--tm-panel-room') }));
          assert.equal(without.room, '', '--tm-panel-room left on the map');
          assert.notEqual(withTm, max0, 'the time machine bounds Map Controls');
          assert.equal(without.max, max0, 'max-height ' + withTm + ' → ' + without.max);
        } finally { await ctx.close(); }
      });
    }

    await step('1280x800 mouse: Map Controls and the time machine do not meet; its height is not changed; the download works', async () => {
      const { ctx, page } = await cold({ width: 1280, height: 800 }, false, 'light');
      try {
        await page.click('.nav-link[data-route="map"]');
        await page.waitForSelector('[data-testid="tm-toggle"]', { state: 'visible' });
        await page.waitForSelector(MC + ':not(.collapsed)');
        const max0 = await page.$eval(MC, (c) => getComputedStyle(c).maxHeight);
        await openTimeMachine(page, (s) => page.click(s));
        const g = await geometry(page);
        await shot(page, '1471-desktop-light');
        assert.equal(g.gifUnder, 'tm-gif');
        assert.ok(g.mc.right <= g.tm.left || g.mc.left >= g.tm.right || g.mc.bottom <= g.tm.top, 'Map Controls meets the time machine');
        assert.equal(g.mcMaxHeight, max0, 'Map Controls\' height follows the time machine on a wide screen');
        const [dl] = await Promise.all([page.waitForEvent('download', { timeout: 30000 }), page.click(TM)]);
        assert.ok(dl.url().startsWith(BASE + GIF + '?'), dl.url());
      } finally { await ctx.close(); }
    });

    await step('no console errors', async () => {
      assert.deepEqual(errors, []);
    });
  } finally {
    if (server && failed) {
      const c = server.child;
      console.error('  server: exit ' + c.exitCode + ', signal ' + c.signalCode + '; log tail:\n' + server.log().slice(-3000));
    }
    if (server) await stop(server.child);
    await browser.close();
    fs.rmSync(scratch, { recursive: true, force: true });
  }
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
