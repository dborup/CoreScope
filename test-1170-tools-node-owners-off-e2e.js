/**
 * E2E (#1170): Tools → "Node Owners" only exists with owner accounts on.
 *
 * With accounts.enabled: false the admin card "Node Owners" described a
 * feature the site does not have. "Antenna Height Claims" works without
 * accounts and stays.
 *
 * /api/account/config is answered by Playwright, so the suite does not depend
 * on how the server it runs against is configured; nothing is written.
 *
 * Asserts (375x560 phone and 1280x800 desktop):
 *   1. accounts off: #/tools has no Node Owners card, the Antenna Height
 *      Claims card is there, and #/tools/node-owners says "Owner accounts are
 *      not switched on for this site." with no key form;
 *   2. accounts on: the card is there and opens the unlock form as before;
 *   3. the card is hidden by CSS too, not only by the attribute
 *      (a [hidden] card with a display rule must not show).
 *
 * Usage:
 *   BASE_URL=http://localhost:13700 node test-1170-tools-node-owners-off-e2e.js
 */
'use strict';
const { chromium } = require('playwright');

const BASE = process.env.BASE_URL || 'http://localhost:13700';
const OFF_LINE = 'Owner accounts are not switched on for this site.';

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.stack || e)); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }

(async () => {
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
  console.log(`\n=== #1170 Tools Node Owners card vs accounts switch against ${BASE} ===\n`);

  async function newPage(viewport, enabled) {
    const mobile = viewport.width < 600;
    const ctx = await browser.newContext({ viewport, hasTouch: mobile, isMobile: mobile });
    await ctx.addInitScript(() => {
      try {
        localStorage.setItem('meshcore-user-level', 'experienced');
        for (const h of ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh']) localStorage.setItem('meshcore-gesture-hints-' + h, 'seen');
      } catch (_) {}
    });
    await ctx.route((u) => new URL(u).pathname === '/api/account/config', (r) => r.fulfill({
      status: 200, contentType: 'application/json',
      body: JSON.stringify(enabled
        ? { enabled: true, available: true, sessionDays: 30, loginCodeMinutes: 15, maxMyNodes: 200 }
        : { enabled: false }),
    }));
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    return { ctx, page, errors };
  }
  // accountsKnown waits for the config answer, so "absent" is not just "not yet".
  async function accountsKnown(page) {
    await page.waitForFunction(() => window.Account && typeof window.Account.boot === 'function', null, { timeout: 15000 });
    await page.evaluate(() => window.Account.boot());
  }
  async function noSideScroll(page) {
    const w = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    assert(w <= 1, 'the page scrolls sideways by ' + w + ' px');
  }

  for (const [label, viewport] of [['375x560', { width: 375, height: 560 }], ['1280x800', { width: 1280, height: 800 }]]) {
    await step(`${label} accounts off: no Node Owners card, Antenna Height Claims stays`, async () => {
      const { ctx, page, errors } = await newPage(viewport, false);
      await page.goto(BASE + '/#/tools', { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('a.tools-card[href="#/tools/antenna-claims"]', { state: 'visible', timeout: 15000 });
      await accountsKnown(page);
      const shown = await page.locator('a.tools-card[href="#/tools/node-owners"]:visible').count();
      assert(shown === 0, 'the Node Owners card is shown with accounts off');
      assert(!(await page.locator('.tools-landing').innerText()).includes('Node Owners'), 'the words Node Owners are on the page');
      await noSideScroll(page);
      assert(errors.length === 0, 'page errors: ' + errors.join('; '));
      await ctx.close();
    });

    await step(`${label} accounts off: #/tools/node-owners says so and has no unlock form`, async () => {
      const { ctx, page, errors } = await newPage(viewport, false);
      await page.goto(BASE + '/#/tools/node-owners', { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('[data-testid="owners-admin-off"]', { timeout: 15000 });
      const text = (await page.locator('[data-testid="owners-admin-off"]').innerText()).trim();
      assert(text === OFF_LINE, 'the line: ' + text);
      assert(await page.locator('[data-testid="owners-admin-key"]').count() === 0, 'the unlock form is drawn');
      assert(await page.locator('button:has-text("Unlock")').count() === 0, 'an Unlock button is drawn');
      await noSideScroll(page);
      assert(errors.length === 0, 'page errors: ' + errors.join('; '));
      await ctx.close();
    });

    await step(`${label} accounts on: the card is there and opens the unlock form`, async () => {
      const { ctx, page, errors } = await newPage(viewport, true);
      await page.goto(BASE + '/#/tools', { waitUntil: 'domcontentloaded' });
      const card = page.locator('a.tools-card[href="#/tools/node-owners"]');
      await card.waitFor({ state: 'visible', timeout: 15000 });
      assert((await card.innerText()).includes('Node Owners'), 'the card title');
      await card.click();
      await page.waitForSelector('[data-testid="owners-admin-key"]', { timeout: 15000 });
      assert(await page.locator('[data-testid="owners-admin-off"]').count() === 0, 'the off line is drawn with accounts on');
      await noSideScroll(page);
      assert(errors.length === 0, 'page errors: ' + errors.join('; '));
      await ctx.close();
    });
  }

  await step('a [hidden] .tools-card is display:none (the class display rule must not win)', async () => {
    const { ctx, page } = await newPage({ width: 1280, height: 800 }, false);
    await page.goto(BASE + '/#/tools', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('a.tools-card', { state: 'visible', timeout: 15000 });
    const display = await page.evaluate(() => {
      const a = document.createElement('a');
      a.className = 'tools-card';
      a.hidden = true;
      document.body.appendChild(a);
      const d = getComputedStyle(a).display;
      a.remove();
      return d;
    });
    assert(display === 'none', 'display is ' + display);
    await ctx.close();
  });

  await browser.close();
  console.log(`\n${passed} passed, ${failed} failed\n`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
