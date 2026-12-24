#!/usr/bin/env node
/* #740 follow-up: the Map's "Denmark: All" picker opens in Safari.
 *
 * Owner report (v0.2.11-rc3, Safari on a Mac): a click on the DAGI trigger in
 * the Map's controls panel showed nothing. On desktop the Map opens the
 * picker `beside` its controls panel, as a position: fixed popover. That
 * popover was a DOM descendant of .map-controls (overflow-y: auto, rounded
 * corners), and WebKit can clip a fixed descendant of such a scroll container.
 * The fix moves the open popover out of the scroll container (to
 * document.body) and puts it back on close, so no engine can clip it.
 *
 * Against the real Go server (its real /api/config/dagi). Steps, in Chromium
 * (CI) and in WebKit when Playwright's WebKit is installed (local only; it is
 * skipped otherwise, or fails with WEBKIT_REQUIRE=1):
 *  1. 1280x800: Map Controls, the trigger: the popover is visible, is not
 *     inside .map-controls, and the element at its centre and four inner
 *     points is the popover itself. A click in its search box and on a tab
 *     keeps it open; Escape closes it, returns focus to the trigger and puts
 *     it back in the control, with no popover left on <body>.
 *  2. 1280x800: a mouse pick (search "aar", Aarhus) sets kommune=0751 and puts
 *     the popover back; a click on the map closes it; ✕ clears.
 *  3. 1280x800: leaving the Map with the popover open leaves no popover.
 * Chromium only:
 *  4. 375x560 touch: the bottom sheet stays in the control (unchanged) and is
 *     on top.
 *
 * Defaults to localhost:13581 — NEVER point at prod (AGENTS.md). CI sets BASE_URL.
 * Run: BASE_URL=http://localhost:13581 node test-issue-740-dagi-map-popover-e2e.js
 */
'use strict';
const fs = require('fs');
const { chromium, webkit } = require('playwright');
require('./tests/e2e-offsite-stub').installOffsiteStub(); // map tiles never come from the internet (#1575)

const BASE = process.env.BASE_URL || 'http://localhost:13581';
const PANEL = '.dagi-panel.dagi-panel-beside';

let passed = 0, failed = 0, skipped = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + e.message); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }

function webkitInstalled() {
  try { return fs.existsSync(webkit.executablePath()); } catch (_) { return false; }
}

async function launch(kind) {
  if (kind === 'webkit') return webkit.launch({ headless: true });
  return chromium.launch({
    headless: true,
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
}

async function cold(browser, errors, viewport, touch) {
  const ctx = await browser.newContext(touch ? { viewport, hasTouch: true, isMobile: true } : { viewport });
  await ctx.addInitScript(() => {
    try {
      if (!sessionStorage.getItem('e2e-init')) {
        sessionStorage.setItem('e2e-init', '1');
        ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh']
          .forEach((k) => localStorage.setItem('meshcore-gesture-hints-' + k, 'seen'));
      }
    } catch (_) {}
  });
  const page = await ctx.newPage();
  page.setDefaultTimeout(15000);
  page.on('console', (m) => { if (m.type() === 'error' && !/tile|net::ERR|Failed to load resource/i.test(m.text())) errors.push(m.text()); });
  page.on('pageerror', (e) => errors.push(String(e)));
  return { ctx, page };
}

async function openMap(page) {
  await page.goto(BASE + '/#/map', { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => { const l = document.getElementById('leaflet-map'); return l && l.getAttribute('data-loaded') === 'true'; });
  await page.waitForSelector('#mapDagiFilter .dagi-trigger', { state: 'attached' });
  if (!(await page.locator('#mapDagiFilter .dagi-trigger').isVisible())) await page.click('#mapControlsToggle');
  await page.waitForSelector('#mapDagiFilter .dagi-trigger', { state: 'visible' });
}

// Where the open popover is and what is on top of it: the element at its
// centre and at four points 10 % in from its corners must be the popover.
const popover = (page) => page.evaluate((sel) => {
  const p = document.querySelector(sel);
  if (!p) return null;
  const b = p.getBoundingClientRect();
  const pts = [[0.5, 0.5], [0.1, 0.1], [0.9, 0.1], [0.1, 0.9], [0.9, 0.9]];
  return {
    shown: !p.hidden && b.width > 0 && b.height > 0,
    box: [b.left, b.top, b.right, b.bottom].map(Math.round),
    inControls: !!p.closest('.map-controls'),
    inControl: !!p.closest('#mapDagiFilter'),
    covered: pts.filter(([x, y]) => {
      const e = document.elementFromPoint(b.left + b.width * x, b.top + b.height * y);
      return !e || !p.contains(e);
    }).map((x) => x.join(',')),
  };
}, PANEL);
// Popovers left outside their control (an open one, or one never put back).
const strays = (page) => page.evaluate(() => Array.from(document.querySelectorAll('.dagi-panel'))
  .filter((p) => !p.closest('.dagi-filter-wrap')).length);

function assertOpenOnTop(pop) {
  assert(pop && pop.shown, 'the popover did not open: ' + JSON.stringify(pop));
  assert(!pop.inControls, 'the open popover is inside the scrolling .map-controls: ' + JSON.stringify(pop));
  assert(pop.covered.length === 0, 'the popover is not what a click at these points hits: ' + JSON.stringify(pop));
  assert(pop.box[0] >= 0 && pop.box[1] >= 0 && pop.box[2] <= 1280 && pop.box[3] <= 800, 'popover off screen: ' + JSON.stringify(pop));
}

async function desktopSteps(kind, browser, errors) {
  const vp = { width: 1280, height: 800 };

  await step(`${kind} 1280x800: the popover opens outside the controls panel, on top; Escape puts it back`, async () => {
    const { ctx, page } = await cold(browser, errors, vp, false);
    await openMap(page);
    await page.click('#mapDagiFilter .dagi-trigger');
    await page.waitForSelector(PANEL, { state: 'visible' });
    assertOpenOnTop(await popover(page));
    assert((await page.getAttribute('#mapDagiFilter .dagi-trigger', 'aria-expanded')) === 'true', 'aria-expanded not true');
    assert(await page.evaluate((s) => document.activeElement === document.querySelector(s + ' .dagi-search'), PANEL), 'the search box has no focus');
    // A click inside the moved popover is not an outside click.
    await page.click(PANEL + ' .dagi-search');
    await page.click(PANEL + ' .dagi-tab >> nth=0');
    await page.waitForTimeout(150);
    assert((await popover(page)).shown, 'a click inside the popover closed it');
    await page.keyboard.press('Escape');
    await page.waitForFunction((s) => document.querySelector(s).hidden, PANEL);
    assert(await page.evaluate(() => document.activeElement === document.querySelector('#mapDagiFilter .dagi-trigger')), 'Escape did not return focus to the trigger');
    const back = await popover(page);
    assert(back.inControl, 'the closed popover was not put back in the control');
    assert((await strays(page)) === 0, 'a popover was left outside its control');
    await ctx.close();
  });

  await step(`${kind} 1280x800: a mouse pick sets kommune=0751, a map click closes, ✕ clears`, async () => {
    const { ctx, page } = await cold(browser, errors, vp, false);
    await openMap(page);
    await page.click('#mapDagiFilter .dagi-trigger');
    await page.waitForSelector(PANEL, { state: 'visible' });
    await page.keyboard.type('aar');
    const row = page.locator(PANEL + ' .dagi-option', { hasText: /^Aarhus$/ }).first();
    await row.waitFor({ state: 'visible' });
    await row.click();
    await page.waitForFunction(() => /[?&]kommune=0751(&|$)/.test(location.hash));
    assert((await popover(page)).inControl && (await strays(page)) === 0, 'the pick left the popover outside its control');
    await page.click('#mapDagiFilter .dagi-trigger');
    await page.waitForSelector(PANEL, { state: 'visible' });
    assertOpenOnTop(await popover(page));
    const box = await page.locator('#leaflet-map').boundingBox();
    await page.mouse.click(box.x + 120, box.y + box.height - 120);
    await page.waitForFunction((s) => document.querySelector(s).hidden, PANEL);
    assert((await popover(page)).inControl && (await strays(page)) === 0, 'an outside click left the popover outside its control');
    await page.click('#mapDagiFilter .dagi-clear');
    await page.waitForFunction(() => !/[?&]kommune=/.test(location.hash));
    await ctx.close();
  });

  await step(`${kind} 1280x800: leaving the Map with the popover open leaves no popover behind`, async () => {
    const { ctx, page } = await cold(browser, errors, vp, false);
    await openMap(page);
    await page.click('#mapDagiFilter .dagi-trigger');
    await page.waitForSelector(PANEL, { state: 'visible' });
    await page.evaluate(() => { location.hash = '#/nodes'; });
    await page.waitForFunction(() => !document.getElementById('leaflet-map'));
    await page.waitForTimeout(200);
    assert((await page.locator(PANEL).count()) === 0, 'the Map popover outlived the page');
    assert((await strays(page)) === 0, 'a popover was left on the page');
    await ctx.close();
  });
}

(async () => {
  console.log(`\n=== #740 the Map's DAGI popover opens outside its scrolling panel against ${BASE} ===\n`);
  const errors = [];
  const kinds = ['chromium'];
  if (webkitInstalled()) kinds.push('webkit');
  else if (process.env.WEBKIT_REQUIRE === '1') { console.error('  ✗ WebKit is not installed (npx playwright install webkit)'); process.exit(1); }
  else { skipped++; console.log('  - WebKit steps skipped: Playwright WebKit is not installed'); }

  for (const kind of kinds) {
    const browser = await launch(kind);
    try {
      await desktopSteps(kind, browser, errors);
      if (kind === 'chromium') {
        await step('chromium 375x560 touch: the bottom sheet stays in the control and is on top', async () => {
          const { ctx, page } = await cold(browser, errors, { width: 375, height: 560 }, true);
          await openMap(page);
          await page.tap('#mapDagiFilter .dagi-trigger');
          await page.waitForSelector('#mapDagiFilter .dagi-panel', { state: 'visible' });
          const r = await page.evaluate(() => {
            const p = document.querySelector('#mapDagiFilter .dagi-panel');
            const b = p.getBoundingClientRect();
            const e = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2);
            return { bottom: Math.round(b.bottom), left: Math.round(b.left), right: Math.round(b.right), onTop: !!(e && p.contains(e)), inControl: !!p.closest('#mapDagiFilter') };
          });
          assert(r.inControl && r.onTop && r.left === 0 && r.right === 375 && r.bottom <= 560, 'phone sheet changed: ' + JSON.stringify(r));
          await page.tap('#mapDagiFilter .dagi-close');
          await page.waitForFunction(() => document.querySelector('#mapDagiFilter .dagi-panel').hidden);
          await ctx.close();
        });
      }
    } finally {
      await browser.close();
    }
  }
  await step('no page errors', async () => { assert(errors.length === 0, errors.join(' | ')); });
  console.log(`\n${passed} passed, ${failed} failed${skipped ? ', ' + skipped + ' skipped' : ''}\n`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
