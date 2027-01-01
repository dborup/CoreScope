/**
 * E2E (#1905): the Live page's panel controls work before /api/config/map
 * has answered.
 *
 * live.js init() drew the header and the panels, then awaited the map
 * defaults (/api/config/map) and only then bound the header's collapse
 * toggle, put the panels in their corners and bound the corner buttons and
 * the narrow-screen listener. On a server that is slow to answer (still
 * building its analytics) the page showed its buttons for a while with
 * nothing behind them: #1903 fixed that for the node list, this is the
 * same fault for the map defaults.
 *
 * The map defaults answer is held here until the steps are done, so the
 * order is fixed by the test, not by a timer:
 *   1280x800 (mouse): the panels already sit in a corner (data-position)
 *     and a corner button moves the Feed to the next one;
 *   375x560 (touch): the header is already folded; after the answer the
 *     settings toggle (a Leaflet control, so only there with the map) opens
 *     and folds the controls; 768x900: the header toggle opens and folds it
 *     while the answer is held (it is hidden by design at 640 px and below);
 *   both: the narrow-screen listener is bound exactly once
 *     (window.__liveMQLBindCount, #1180), the map is not drawn yet (the
 *     answer is still held), and after the answer is let through the page
 *     comes up as usual (a Leaflet map, the same corner and the toggle
 *     state kept).
 *
 * Mutant: move wireLiveCollapseToggles() and initPanelPositions() back
 * below the /api/config/map await in live.js: every step goes red.
 *
 * Run: BASE_URL=http://localhost:18100 node test-issue-1905-live-controls-before-config-e2e.js
 */
'use strict';
const { chromium } = require('playwright');
require('./tests/e2e-offsite-stub').installOffsiteStub(); // map tiles never come from the internet (#1575)

const BASE = process.env.BASE_URL || 'http://localhost:3000';

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + e.message); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }

// A page whose /api/config/map answer is held until release() is called.
// Returns { page, release, waitHeld } — waitHeld() resolves once the page
// has asked for it, so a step never runs before the request is pending.
async function openLiveWithHeldConfig(browser, viewport, touch) {
  const ctx = await browser.newContext({ viewport, hasTouch: !!touch, isMobile: !!touch });
  const page = await ctx.newPage();
  page.setDefaultTimeout(10000);
  page.on('pageerror', (e) => console.error('[pageerror]', e.message));
  let release;
  const gate = new Promise((r) => { release = r; });
  let held;
  const heldSeen = new Promise((r) => { held = r; });
  await ctx.route(/\/api\/config\/map(\?|$)/, async (route) => {
    held();
    await gate;
    route.fallback().catch(() => {});
  });
  // A clean slate on the one load below (no corner or drag state saved).
  await page.addInitScript(() => {
    ['liveFeed', 'liveLegend', 'liveNodeDetail'].forEach((id) => {
      try { localStorage.removeItem('panel-drag-' + id); } catch (_) {}
      try { localStorage.removeItem('panel-corner-' + id); } catch (_) {}
    });
  });
  await page.goto(BASE + '/#/live', { waitUntil: 'domcontentloaded' });
  await heldSeen; // init has drawn the page and is now waiting for the answer
  return { ctx, page, release, mapDrawn: () => page.evaluate(() => !!document.querySelector('#liveMap .leaflet-pane')) };
}

(async () => {
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
  console.log(`\n=== #1905 Live controls before /api/config/map E2E against ${BASE} ===`);

  // ── 1280x800, mouse ───────────────────────────────────────────────────
  {
    const { ctx, page, release, mapDrawn } = await openLiveWithHeldConfig(browser, { width: 1280, height: 800 }, false);
    await step('1280x800: map defaults still pending, yet the Feed already sits in a corner', async () => {
      assert(!(await mapDrawn()), 'the map was drawn before its defaults answered; the held request proves nothing');
      const pos = await page.evaluate(() => document.getElementById('liveFeed').getAttribute('data-position'));
      assert(/^(tl|tr|bl|br)$/.test(String(pos)), 'liveFeed data-position must be a corner code while /api/config/map is pending, got: ' + pos);
    });
    await step('1280x800: the Feed corner button moves it to the next corner while pending', async () => {
      const before = await page.evaluate(() => document.getElementById('liveFeed').getAttribute('data-position'));
      await page.click('#liveFeed .panel-corner-btn');
      const after = await page.evaluate(() => document.getElementById('liveFeed').getAttribute('data-position'));
      assert(after && after !== before, 'corner button did nothing: ' + before + ' -> ' + after);
      assert(!(await mapDrawn()), 'the map must still be undrawn (answer held)');
    });
    await step('1280x800: the narrow-screen listener is bound once while pending', async () => {
      const n = await page.evaluate(() => window.__liveMQLBindCount);
      assert(n === 1, '__liveMQLBindCount must be 1, got ' + n);
    });
    await step('1280x800: once the answer comes the map is drawn and the chosen corner stays', async () => {
      const chosen = await page.evaluate(() => document.getElementById('liveFeed').getAttribute('data-position'));
      release();
      await page.waitForSelector('#liveMap .leaflet-pane', { state: 'attached' });
      const now = await page.evaluate(() => ({
        pos: document.getElementById('liveFeed').getAttribute('data-position'),
        mql: window.__liveMQLBindCount,
      }));
      assert(now.pos === chosen, 'corner changed after the map came up: ' + chosen + ' -> ' + now.pos);
      assert(now.mql === 1, '__liveMQLBindCount must stay 1, got ' + now.mql);
    });
    await ctx.close();
  }

  // ── 375x560, touch ─────────────────────────────────────────────────────
  // The header's own toggle is hidden by design at 640 px and below (#1234),
  // and the settings toggle is a Leaflet control that comes with the map, so
  // while the answer is held this checks what is bound and folded, and after
  // it the settings toggle (wired by the second call) still opens and folds.
  {
    const { ctx, page, release, mapDrawn } = await openLiveWithHeldConfig(browser, { width: 375, height: 560 }, true);
    await step('375x560: map defaults still pending, the header is already folded and the listener bound once', async () => {
      assert(!(await mapDrawn()), 'the map was drawn before its defaults answered; the held request proves nothing');
      const st = await page.evaluate(() => {
        const h = document.getElementById('liveHeader');
        return { collapsed: h.classList.contains('is-collapsed'), mql: window.__liveMQLBindCount };
      });
      assert(st.collapsed, 'header must be folded (is-collapsed) while pending: ' + JSON.stringify(st));
      assert(st.mql === 1, '__liveMQLBindCount must be 1, got ' + st.mql);
    });
    await step('375x560: once the answer comes, taps on the settings toggle open and fold the controls', async () => {
      release();
      await page.waitForSelector('#liveControlsToggle', { state: 'visible' });
      const state = () => page.evaluate(() => ({
        expanded: document.getElementById('liveControls').classList.contains('is-expanded'),
        collapsed: document.getElementById('liveControls').classList.contains('is-collapsed'),
        mql: window.__liveMQLBindCount,
      }));
      let st = await state();
      assert(st.collapsed && !st.expanded, 'controls must start folded: ' + JSON.stringify(st));
      await page.tap('#liveControlsToggle');
      st = await state();
      assert(st.expanded, 'tap did not open the controls: ' + JSON.stringify(st));
      await page.tap('#liveControlsToggle');
      st = await state();
      assert(st.collapsed && !st.expanded, 'second tap did not fold the controls: ' + JSON.stringify(st));
      assert(st.mql === 1, '__liveMQLBindCount must stay 1, got ' + st.mql);
    });
    await ctx.close();
  }

  // ── 768x900, mouse: the header's toggle (shown from 641 to 768 px) ──────
  {
    const { ctx, page, release, mapDrawn } = await openLiveWithHeldConfig(browser, { width: 768, height: 900 }, false);
    await step('768x900: a click on the header toggle opens it, a second click folds it, while pending', async () => {
      assert(!(await mapDrawn()), 'the map was drawn before its defaults answered; the held request proves nothing');
      await page.click('#liveHeaderToggle');
      let st = await page.evaluate(() => ({
        expanded: document.getElementById('liveHeader').classList.contains('is-expanded'),
        aria: document.getElementById('liveHeaderToggle').getAttribute('aria-expanded'),
      }));
      assert(st.expanded && st.aria === 'true', 'click did not open the header: ' + JSON.stringify(st));
      await page.click('#liveHeaderToggle');
      st = await page.evaluate(() => ({ collapsed: document.getElementById('liveHeader').classList.contains('is-collapsed') }));
      assert(st.collapsed, 'second click did not fold the header');
      assert(!(await mapDrawn()), 'the map must still be undrawn (answer held)');
    });
    release();
    await ctx.close();
  }

  await browser.close();
  console.log(`\n=== Results: passed ${passed} failed ${failed} ===`);
  process.exit(failed ? 1 : 0);
})();
