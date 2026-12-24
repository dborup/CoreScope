/**
 * E2E #1549: "Open full detail" in the node slide-over closes the sheet
 * before it follows the link.
 *
 * The slide-over closes itself when the route moves to another page, but
 * #/nodes to #/nodes/<key> is the same page, so the full node page was drawn
 * under a sheet that stayed open with its backdrop. At 768x1024 (touch):
 *   - a real tap and Enter on the link close the sheet and show the page;
 *   - Back then returns to the list, with no sheet;
 *   - Ctrl-click and a middle click open a new tab and leave the sheet open.
 *
 * Usage:  BASE_URL=http://localhost:13581 node test-issue-1549-full-detail-closes-sheet-e2e.js
 */
'use strict';
const { chromium } = require('playwright');

const BASE = process.env.BASE_URL || 'http://localhost:13581';
const COLD_MS = 30000;
const LINK = '.slide-over-content a.btn-primary[href^="#/nodes/"]';

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + e.message); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }

(async () => {
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
  console.log(`\n=== #1549 "Open full detail" closes the slide-over against ${BASE} ===\n`);
  const ctx = await browser.newContext({ viewport: { width: 768, height: 1024 }, hasTouch: true });
  await ctx.addInitScript(() => {
    window.__themeRefreshes = 0;
    window.addEventListener('theme-refresh', () => { window.__themeRefreshes++; });
  });
  const page = await ctx.newPage();
  page.setDefaultTimeout(10000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));

  const state = () => page.evaluate(() => {
    const panel = document.querySelector('.slide-over-panel');
    const backdrop = document.querySelector('.slide-over-backdrop');
    return {
      hash: location.hash,
      open: !!(window.SlideOver && window.SlideOver.isOpen()),
      panel: !!(panel && panel.isConnected && !panel.hidden),
      backdrop: !!(backdrop && backdrop.isConnected && !backdrop.hidden),
      fullPage: !!document.querySelector('#nodeFullBody'),
      list: !!document.querySelector('#nodesBody tr[data-key]'),
    };
  });

  async function openSheet() {
    await page.goto(`${BASE}/#/nodes`, { waitUntil: 'load', timeout: COLD_MS });
    await page.waitForSelector('#nodesBody tr[data-key]', { timeout: COLD_MS });
    // A same-document goto keeps a sheet an earlier failed step left open;
    // each step starts from the bare list.
    await page.evaluate(() => window.SlideOver && window.SlideOver.close());
    // Every cold load sends one theme-refresh (#1390): let it pass first.
    await page.waitForFunction(() => window.__themeRefreshes >= 1, null, { timeout: 5000 }).catch(() => {});
    await page.waitForTimeout(400);
    await page.tap('#nodesBody tr[data-key]');
    await page.waitForSelector(LINK);
    const s = await state();
    assert(s.open && s.panel && s.backdrop, 'the slide-over should be open: ' + JSON.stringify(s));
    return page.evaluate((sel) => document.querySelector(sel).getAttribute('href'), LINK);
  }

  async function expectFullPage(href, how) {
    await page.waitForSelector('#nodeFullBody .node-full-card');
    await page.waitForFunction(() => !(window.SlideOver && window.SlideOver.isOpen()), null, { timeout: 3000 }).catch(() => {});
    const s = await state();
    assert(s.hash === href, `${how}: the address should be ${href}: ` + JSON.stringify(s));
    assert(!s.open && !s.panel && !s.backdrop, `${how}: the slide-over should be closed: ` + JSON.stringify(s));
    // The full page is the topmost thing at its own centre.
    const top = await page.evaluate(() => {
      const r = document.querySelector('#nodeFullBody .node-full-card').getBoundingClientRect();
      const el = document.elementFromPoint(r.left + r.width / 2, r.top + Math.min(r.height / 2, 20));
      return !!(el && el.closest('#nodeFullBody'));
    });
    assert(top, `${how}: the full node page should be on top`);
  }

  try {
    await step('slide-over@768x1024: a tap on "Open full detail" closes the sheet and shows the full page', async () => {
      const href = await openSheet();
      await page.tap(LINK);
      await expectFullPage(href, 'tap');
    });

    await step('slide-over@768x1024: Back after it returns to the list, with no sheet', async () => {
      await page.goBack();
      await page.waitForSelector('#nodesBody tr[data-key]');
      const s = await state();
      assert(/^#\/nodes(\?|$)/.test(s.hash), 'Back should return to the list: ' + JSON.stringify(s));
      assert(s.list && !s.fullPage && !s.open && !s.panel && !s.backdrop, 'list without a sheet: ' + JSON.stringify(s));
    });

    await step('slide-over@768x1024: Enter on "Open full detail" closes the sheet and shows the full page', async () => {
      const href = await openSheet();
      await page.focus(LINK);
      await page.keyboard.press('Enter');
      await expectFullPage(href, 'Enter');
    });

    for (const [label, click] of [
      ['Ctrl-click', { modifiers: [process.platform === 'darwin' ? 'Meta' : 'Control'] }],
      ['a middle click', { button: 'middle' }],
    ]) {
      await step(`slide-over@768x1024: ${label} opens a new tab and leaves the sheet open`, async () => {
        await openSheet();
        const before = await state();
        const popup = ctx.waitForEvent('page', { timeout: 5000 }).catch(() => null);
        await page.click(LINK, click);
        const tab = await popup;
        await page.waitForTimeout(300);
        const s = await state();
        assert(tab, `${label} should open a new tab`);
        await tab.close();
        assert(s.open && s.panel && s.backdrop && s.hash === before.hash,
          `${label}: the sheet and the address should stay: ` + JSON.stringify(s));
      });
    }

    await step('no page errors', async () => {
      assert(errors.length === 0, errors.join(' | '));
    });
  } catch (e) {
    failed++;
    console.error('  ✗ setup: ' + e.message);
  } finally {
    await browser.close();
  }
  console.log(`\n=== #1549 full-detail E2E: ${passed} passed, ${failed} failed ===`);
  process.exit(failed ? 1 : 0);
})();
