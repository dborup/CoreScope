#!/usr/bin/env node
/* Issue #2023 — a Nodes list that fails to load says so and can be tried again.
 *
 * The failure line was written into #nodesBody, a table that is only drawn
 * after a first successful load, so a first load that failed left the page
 * blank: no message, no way to retry but a reload.
 *
 *   A. /api/nodes answers 500: #nodesLeft carries the failure line (role=alert)
 *      and a "Try again" button; no table, no stale rows.
 *   B. "Try again" (a real click, a real tap) while the server still fails: the
 *      line stays and the button has the focus again.
 *   C. "Try again" once the server answers: the list is drawn, the line is gone.
 *
 * Runs at 1280x800 and at 375x560 with touch.
 * Run: BASE_URL=http://localhost:13581 node test-issue-2023-nodes-load-failure-e2e.js
 */
'use strict';

const { chromium } = require('playwright');
require('./tests/e2e-offsite-stub').installOffsiteStub();

const BASE = process.env.BASE_URL || 'http://localhost:13581';
const SELF = 'test-issue-2023-nodes-load-failure-e2e.js';

let passes = 0, failures = 0;
async function step(name, fn) {
  try { await fn(); passes++; console.log('  PASS: ' + name); }
  catch (e) { failures++; console.error('  FAIL: ' + name + ' — ' + e.message.split('\n')[0]); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }

async function scenario(browser, vp) {
  const touch = !!vp.hasTouch;
  console.log(`\n── ${vp.name}`);
  const ctx = await browser.newContext({ viewport: vp.viewport, hasTouch: touch, isMobile: touch });
  const page = await ctx.newPage();
  page.setDefaultTimeout(15000);
  await page.addInitScript(() => {
    if (sessionStorage.getItem('t2023-seeded')) return;
    sessionStorage.setItem('t2023-seeded', '1');
    localStorage.clear();
  });
  let failing = true, asked = 0;
  await page.route((u) => new URL(u).pathname === '/api/nodes', (route) => {
    asked++;
    if (failing) return route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"held-fail"}' });
    return route.continue();
  });
  await page.goto(`${BASE}/#/nodes`, { waitUntil: 'domcontentloaded' });
  const state = () => page.evaluate(() => {
    const left = document.getElementById('nodesLeft');
    const alert = left && left.querySelector('[role=alert]');
    const btn = left && [...left.querySelectorAll('button')].find((b) => /try again/i.test(b.textContent));
    return {
      loaded: left && left.getAttribute('data-loaded') === 'true',
      alert: alert ? alert.textContent.trim() : null,
      retry: !!btn,
      focusOnRetry: !!btn && document.activeElement === btn,
      rows: document.querySelectorAll('#nodesBody tr[data-key]').length,
    };
  });
  const press = async () => {
    const loc = page.locator('#nodesLeft button', { hasText: /try again/i }).first();
    if (touch) await loc.tap(); else await loc.click();
  };

  await step(`${vp.name} A: a failed first load says so and offers Try again`, async () => {
    await page.waitForFunction(() => document.getElementById('nodesLeft')?.getAttribute('data-loaded') === 'true');
    const s = await state();
    assert(s.alert && /failed to load nodes/i.test(s.alert), 'no failure line: ' + JSON.stringify(s));
    assert(s.retry, 'no Try again button: ' + JSON.stringify(s));
    assert(s.rows === 0, 'rows on screen: ' + s.rows);
  });

  await step(`${vp.name} B: Try again while the server still fails keeps the line and the focus`, async () => {
    const before = asked;
    await press();
    await page.waitForFunction(() => document.getElementById('nodesLeft')?.getAttribute('data-loaded') === 'true');
    await page.waitForTimeout(300);
    assert(asked > before, 'Try again asked nothing');
    const s = await state();
    assert(s.alert && s.retry, 'line or button gone: ' + JSON.stringify(s));
    if (!touch) assert(s.focusOnRetry, 'focus is not on Try again: ' + JSON.stringify(s));
  });

  await step(`${vp.name} C: Try again once the server answers draws the list and removes the line`, async () => {
    failing = false;
    await press();
    await page.waitForFunction(() => document.querySelectorAll('#nodesBody tr[data-key]').length > 0);
    const s = await state();
    assert(!s.alert && !s.retry, 'line still there: ' + JSON.stringify(s));
    assert(s.rows > 0, 'no rows');
  });
  await ctx.close();
}

(async () => {
  let browser;
  try {
    browser = await chromium.launch({
      headless: true,
      executablePath: process.env.CHROMIUM_PATH || undefined,
      args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
    });
  } catch (err) {
    if (process.env.CHROMIUM_REQUIRE === '1') {
      console.error(`${SELF}: FAIL — Chromium required but unavailable: ${err.message}`);
      process.exit(1);
    }
    console.log(`${SELF}: SKIP (Chromium unavailable: ${err.message.split('\n')[0]})`);
    process.exit(0);
  }
  console.log(`=== #2023 Nodes load failure, against ${BASE} ===`);
  try {
    await scenario(browser, { name: '1280x800', viewport: { width: 1280, height: 800 } });
    await scenario(browser, { name: '375x560 touch', viewport: { width: 375, height: 560 }, hasTouch: true });
  } catch (e) {
    failures++;
    console.error('  FAIL: ' + e.message.split('\n')[0]);
  } finally {
    await browser.close();
  }
  console.log(`\n${SELF}: ${passes} passed, ${failures} failed`);
  process.exit(failures ? 1 : 0);
})();
