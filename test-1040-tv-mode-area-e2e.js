#!/usr/bin/env node
/**
 * E2E (#1040 M3): the TV mode dialog's "One Danish area" choice, on a real
 * Go server.
 *
 * The server is the #1055 harness's (tests/e2e-1055-live.js): a migrated
 * copy of the fixture seeded with test-fixtures/seed-1055-live-dagi-nodes.sql
 * (two nodes in Aarhus kommune 0751) and two operator areas, AARHUS and
 * ODENSE, so the dialog also has a tour to offer. Nothing leaves the machine.
 *
 * Asserts:
 *   1. 375x560 touch, light and dark, no saved Danish area, real taps:
 *      gear → TV mode → "One Danish area" → type "Aarhus" → tap the
 *      kommune hit → "Start here" lands in a kiosk on exactly
 *      #/live?kiosk=1&tour=&every=60&theme=dark&kommune=0751, one step
 *      named Aarhus, the map fitted to the Aarhus outline. Before the pick
 *      the link line says "Pick an area first." (no link). Opening the
 *      dialog and searching makes no request at all (the DAGI config is
 *      the one Live's control has loaded). The panel fits the viewport,
 *      no sideways scroll, every target in it (the hits too) is at least
 *      44 px and the tap lands on it.
 *   2. 1280x800, a viewer with a saved Hjørring choice: the dialog opens on
 *      "One Danish area", prefilled with Hjørring. The keyboard path: Tab
 *      to the field, type, ArrowDown, Enter picks Aarhus; Escape with the
 *      list open closes the list, not the dialog. "Copy link" puts exactly
 *      the expected URL on the clipboard; the QR code is the vendored
 *      generator's code for exactly that URL. Back to "Tour of areas"
 *      leaves the area out of the link. No request while the dialog is
 *      used.
 *   3. Danish areas off (/api/config/dagi answers enabled:false, 375x560
 *      touch): the dialog is the #998 one: no "What to show" choice, no
 *      area field, the tour intro, and the tour link with no area param
 *      (review PR#1310 N1: a live.js gate that ignores enabled() shows the
 *      choice here).
 *   4. No page errors.
 *
 * Usage:
 *   (cd cmd/server && go build -o ../../corescope-server .)
 *   (cd cmd/migrate && go build -o ../../corescope-migrate .)
 *   CORESCOPE_SERVER_BIN=./corescope-server CORESCOPE_MIGRATE_BIN=./corescope-migrate \
 *     node test-1040-tv-mode-area-e2e.js
 * Optional: E2E_PORT_BASE (default 13900) is the first port tried;
 * E2E_FIXTURE_DB is the fixture to copy; SCREENSHOT_DIR writes screenshots.
 */
'use strict';

const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { chromium } = require('playwright');
const { requiredFile, stop, startServer, liveReady, tapInPlace, delay } = require('./tests/e2e-1055-live');

const SHOTS = process.env.SCREENSHOT_DIR || '';
const AREAS = {
  AARHUS: { label: 'Aarhus test area', latMin: 56.0, latMax: 56.3, lonMin: 10.0, lonMax: 10.4 },
  ODENSE: { label: 'Odense test area', latMin: 55.3, latMax: 55.5, lonMin: 10.2, lonMax: 10.5 },
};
const AREA_HASH = '#/live?kiosk=1&tour=&every=60&theme=dark&kommune=0751';

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.stack || e)); }
}
async function shot(page, name) {
  if (!SHOTS) return;
  fs.mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: path.join(SHOTS, '1040-m3-' + name + '.png') });
}

// Every request to the app's server while `fn` runs (the map behind the
// dialog may still load tiles, which are aborted: see offline()).
async function requestsDuring(page, base, fn) {
  const seen = [];
  const on = (r) => { if (r.url().indexOf(base + '/') === 0) seen.push(r.method() + ' ' + new URL(r.url()).pathname); };
  page.on('request', on);
  try { await fn(); } finally { page.off('request', on); }
  return seen;
}

const dialogUrl = (page) => page.evaluate(() => document.querySelector('.live-tv-url').textContent);
const hitTexts = (page) => page.evaluate(() => [...document.querySelectorAll('.live-tv-hit')]
  .map((o) => o.querySelector('.live-tv-hit-label').textContent + '|' + o.querySelector('.live-tv-hit-meta').textContent));

// The panel on screen with every visible target at least 44 px tall.
async function assertPanelFits(page) {
  const fit = await page.evaluate(() => {
    const panel = document.querySelector('.live-tv-panel');
    const r = panel.getBoundingClientRect();
    const visible = (e) => e.getClientRects().length > 0;
    const small = [...panel.querySelectorAll('button, select, input[type="number"], input[type="search"], .live-tv-area-row, .live-tv-check, .live-tv-hit')]
      .filter(visible).map((e) => [e.className || e.tagName, e.getBoundingClientRect().height]).filter((x) => x[1] < 44);
    return { r: { l: r.left, t: r.top, r: r.right, b: r.bottom }, vw: innerWidth, vh: innerHeight,
      sw: document.scrollingElement.scrollWidth, small };
  });
  assert(fit.r.l >= 0 && fit.r.t >= 0 && fit.r.r <= fit.vw && fit.r.b <= fit.vh, 'panel ' + JSON.stringify(fit));
  assert(fit.sw <= fit.vw, 'sideways scroll ' + fit.sw);
  assert.deepEqual(fit.small, [], 'under 44 px');
}

// The kiosk up with its one area step and the map fitted to the outline:
// inside the map and filling it on one axis (the #1040 M1 fit; its suite
// pins the inset).
async function waitAreaKiosk(page) {
  await page.waitForFunction(() => window._liveKiosk && window._liveKiosk() && window._liveKiosk().stats().steps === 1, null, { timeout: 20000 });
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
  const label = await page.evaluate(() => document.querySelector('.live-kiosk-step-label').textContent);
  assert.match(label, /^Aarhus/);
}

// Nothing leaves the machine: a request to any other origin (map tiles)
// is aborted.
const offline = (ctx, base) => ctx.route((url) => url.origin !== base, (route) => route.abort());

async function main() {
  const serverBin = requiredFile('CORESCOPE_SERVER_BIN');
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-1040-m3-'));
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
  let server = null;
  const errors = [];
  try {
    server = await startServer(serverBin, path.join(scratch, 'srv'), AREAS);
    const BASE = server.base;
    console.log('\n=== #1040 M3 TV mode: one Danish area (' + BASE + ') ===');

    for (const scheme of ['light', 'dark']) {
      await step('375x560 touch, ' + scheme + ': gear → TV mode → One Danish area → "Aarhus" → tap the hit → Start here lands in the Aarhus kiosk; no request', async () => {
        const ctx = await browser.newContext({ viewport: { width: 375, height: 560 }, hasTouch: true, isMobile: true, colorScheme: scheme });
        await offline(ctx, BASE);
        const page = await ctx.newPage();
        page.on('pageerror', (e) => errors.push(scheme + ' phone: ' + e.message));
        await page.goto(BASE + '/#/live', { waitUntil: 'domcontentloaded' });
        await liveReady(page);
        assert.equal(await page.evaluate(() => document.documentElement.getAttribute('data-theme')), scheme);
        await tapInPlace(page, '#liveControlsToggle');
        const reqs = await requestsDuring(page, BASE, async () => {
          await tapInPlace(page, '#liveTvModeBtn');
          await page.waitForSelector('[data-live-tv-dialog] .live-tv-panel', { state: 'visible', timeout: 5000 });
          // No saved area: the dialog opens on the tour, as before.
          assert.deepEqual(await page.evaluate(() => [...document.querySelectorAll('.live-tv-show-input')].map((r) => r.value + ':' + r.checked)),
            ['tour:true', 'area:false']);
          await assertPanelFits(page);
          await tapInPlace(page, '.live-tv-show-row:has(input[value="area"])');
          assert(await page.isHidden('.live-tv-tour'), 'the tour list stays shown');
          // No pick yet: the link line is a hint, not the whole-mesh link.
          assert.equal(await dialogUrl(page), 'Pick an area first.');
          assert.match(await page.textContent('.live-tv-intro'), /showing the one Danish area you pick\.$/);
          await tapInPlace(page, '.live-tv-dagi-input');
          await page.keyboard.type('Aarhus');
          await page.waitForSelector('.live-tv-hit', { state: 'visible' });
          const hits = await hitTexts(page);
          assert.equal(hits[0], 'Aarhus|Kommune', JSON.stringify(hits));
          await assertPanelFits(page);
          await shot(page, 'phone-hits-' + scheme);
          await tapInPlace(page, '.live-tv-hit:has(.live-tv-hit-meta:text-is("Kommune"))');
          assert.equal(await page.inputValue('.live-tv-dagi-input'), 'Aarhus');
          assert(await page.isHidden('.live-tv-hits'), 'the list stays open after the pick');
          assert.equal(await page.textContent('.live-tv-dagi-picked'), 'Shows Aarhus (Kommune).');
          assert.equal(await dialogUrl(page), BASE + '/' + AREA_HASH);
          await shot(page, 'phone-picked-' + scheme);
        });
        assert.deepEqual(reqs, [], 'the dialog made requests');
        await tapInPlace(page, '.live-tv-start');
        await waitAreaKiosk(page);
        assert.equal(await page.evaluate(() => location.hash), AREA_HASH);
        assert(await page.evaluate(() => document.body.classList.contains('kiosk') && !document.querySelector('[data-live-tv-dialog]')));
        await shot(page, 'phone-kiosk-' + scheme);
        await ctx.close();
      });
    }

    await step('1280x800: prefilled with the saved Hjørring choice; the keyboard path picks Aarhus; Copy link and the QR code carry exactly that URL; no request', async () => {
      const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, reducedMotion: 'reduce' });
      await ctx.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: BASE });
      await offline(ctx, BASE);
      await ctx.addInitScript(() => {
        if (!sessionStorage.getItem('seeded')) {
          localStorage.setItem('meshcore-dagi-filter', JSON.stringify({ param: 'kommune', code: '0860' }));
          sessionStorage.setItem('seeded', '1');
        }
      });
      const page = await ctx.newPage();
      page.on('pageerror', (e) => errors.push('desktop: ' + e.message));
      await page.goto(BASE + '/#/live', { waitUntil: 'domcontentloaded' });
      await liveReady(page);
      await page.click('#liveControlsToggle');
      const expected = BASE + '/' + AREA_HASH;
      const reqs = await requestsDuring(page, BASE, async () => {
        await page.click('#liveTvModeBtn');
        await page.waitForSelector('[data-live-tv-dialog] .live-tv-panel', { state: 'visible', timeout: 5000 });
        assert.deepEqual(await page.evaluate(() => [...document.querySelectorAll('.live-tv-show-input')].map((r) => r.value + ':' + r.checked)),
          ['tour:false', 'area:true']);
        assert.equal(await page.inputValue('.live-tv-dagi-input'), 'Hjørring');
        assert.match(await dialogUrl(page), /&kommune=0860$/);
        assert(await page.evaluate(() => document.activeElement.matches('.live-tv-show-input[value="area"]')), 'focus not on the area choice');
        await shot(page, 'desktop-prefilled');
        // Keyboard only: Tab to the field (the tour list is hidden), type,
        // Escape closes the list and keeps the dialog.
        await page.keyboard.press('Tab');
        assert(await page.evaluate(() => document.activeElement.matches('.live-tv-dagi-input')), 'Tab did not reach the field');
        await page.keyboard.press('ControlOrMeta+A');
        await page.keyboard.type('aar');
        await page.waitForSelector('.live-tv-hit', { state: 'visible' });
        await page.keyboard.press('Escape');
        assert(await page.isHidden('.live-tv-hits'), 'Escape left the list open');
        assert(await page.isVisible('[data-live-tv-dialog]'), 'Escape in the field closed the dialog');
        await page.keyboard.type('hus');
        await page.waitForSelector('.live-tv-hit', { state: 'visible' });
        assert.equal((await hitTexts(page))[0], 'Aarhus|Kommune');
        await page.keyboard.press('ArrowDown');
        const activeHit = await page.evaluate(() => {
          const o = document.getElementById(document.activeElement.getAttribute('aria-activedescendant'));
          const c = getComputedStyle(o);
          return { text: o.textContent, selected: o.getAttribute('aria-selected'), bg: c.backgroundColor, outline: c.outlineStyle };
        });
        assert.deepEqual([activeHit.text, activeHit.selected, activeHit.outline], ['AarhusKommune', 'true', 'solid'], JSON.stringify(activeHit));
        assert.notEqual(activeHit.bg, 'rgba(0, 0, 0, 0)', 'the active hit is not marked');
        await shot(page, 'desktop-hits');
        await page.keyboard.press('Enter');
        assert.equal(await page.inputValue('.live-tv-dagi-input'), 'Aarhus');
        assert.equal(await dialogUrl(page), expected);
        assert(await page.isVisible('[data-live-tv-dialog]'), 'Enter left the dialog');
        // Copy link by keyboard.
        for (let i = 0; i < 12 && !(await page.evaluate(() => document.activeElement.matches('.live-tv-copy'))); i++) await page.keyboard.press('Tab');
        await page.evaluate(() => navigator.clipboard.writeText('-'));
        await page.keyboard.press('Enter');
        await page.waitForFunction(() => /copied/.test(document.querySelector('.live-tv-status').textContent));
        assert.equal(await page.evaluate(() => navigator.clipboard.readText()), expected);
        // The QR code is the vendored generator's code for exactly that URL.
        await page.keyboard.press('Tab');
        assert(await page.evaluate(() => document.activeElement.matches('.live-tv-qr-btn')), 'Tab did not reach the QR button');
        await page.keyboard.press('Enter');
        await page.waitForSelector('.live-tv-qr svg path');
        const qr = await page.evaluate((text) => {
          const q = window.qrcode(0, 'M');
          q.addData(text);
          q.make();
          let d = '';
          const n = q.getModuleCount();
          for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (q.isDark(r, c)) d += 'M' + (c + 4) + ' ' + (r + 4) + 'h1v1h-1z';
          return { same: document.querySelector('.live-tv-qr svg path').getAttribute('d') === d, n };
        }, expected);
        assert(qr.same, 'the QR code is not the link');
        await shot(page, 'desktop-qr');
        // Back to the tour: the area leaves the link.
        await page.click('.live-tv-show-row:has(input[value="tour"])');
        assert.equal(await dialogUrl(page), BASE + '/#/live?kiosk=1&tour=&every=60&theme=dark');
      });
      assert.deepEqual(reqs, [], 'the dialog made requests');
      await page.keyboard.press('Escape');
      await page.waitForSelector('[data-live-tv-dialog]', { state: 'detached' });
      await ctx.close();
    });

    await step('375x560 touch, Danish areas off: no "What to show" choice and the tour link as before', async () => {
      const ctx = await browser.newContext({ viewport: { width: 375, height: 560 }, hasTouch: true, isMobile: true });
      await offline(ctx, BASE);
      let dagiAsked = 0;
      await ctx.route(BASE + '/api/config/dagi', (route) => {
        dagiAsked++;
        return route.fulfill({ status: 200, contentType: 'application/json', body: '{"enabled":false}' });
      });
      const page = await ctx.newPage();
      page.on('pageerror', (e) => errors.push('dagi off: ' + e.message));
      await page.goto(BASE + '/#/live', { waitUntil: 'domcontentloaded' });
      await liveReady(page);
      await tapInPlace(page, '#liveControlsToggle');
      await tapInPlace(page, '#liveTvModeBtn');
      await page.waitForSelector('[data-live-tv-dialog] .live-tv-panel', { state: 'visible', timeout: 5000 });
      assert(dagiAsked >= 1, 'the DAGI config was never asked for: the case tests nothing');
      const seen = await page.evaluate(() => ({
        show: document.querySelectorAll('.live-tv-show').length,
        field: document.querySelectorAll('.live-tv-dagi-input').length,
        tourShown: !document.querySelector('.live-tv-tour').hidden,
        intro: document.querySelector('.live-tv-intro').textContent,
        actions: [...document.querySelectorAll('.live-tv-action')].map((b) => b.disabled),
      }));
      assert.deepEqual(seen, { show: 0, field: 0, tourShown: true,
        intro: 'A link for a TV or wall screen: Live in full screen with big numbers, touring the areas you pick.',
        actions: [false, false, false] });
      await tapInPlace(page, '.live-tv-area-row:has(input[data-area="ODENSE"])');
      assert.equal(await dialogUrl(page), BASE + '/#/live?kiosk=1&tour=ODENSE&every=60&theme=dark');
      await assertPanelFits(page);
      await shot(page, 'phone-dagi-off');
      await ctx.close();
    });

    await step('no page errors', async () => { assert.deepEqual(errors, []); });
  } finally {
    await browser.close();
    if (server) await stop(server.child);
    fs.rmSync(scratch, { recursive: true, force: true });
  }
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
