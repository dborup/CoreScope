#!/usr/bin/env node
/* Issue #2023 — a channel list that failed to load says so and can be tried again.
 *
 * A failed first load of /api/channels was drawn as "Failed to load channels"
 * and at once painted over by the empty list's "No channels found", which
 * reads as a mesh without channels and gave no way to retry but a reload.
 *
 *   A. /api/channels answers 500: the list says "Failed to load channels" with
 *      a Try again button of at least 44 px, and never "No channels found".
 *   B. Try again while the server still fails: the line stays and (keyboard
 *      focus) the button has the focus again.
 *   C. Try again once the server answers: the channels are listed, the line is gone.
 *
 * Runs at 1280x800 and at 375x560 with touch.
 * Run: BASE_URL=http://localhost:13581 node test-issue-2023-channels-load-failure-e2e.js
 */
'use strict';

const { chromium } = require('playwright');
require('./tests/e2e-offsite-stub').installOffsiteStub();

const BASE = process.env.BASE_URL || 'http://localhost:13581';
const SELF = 'test-issue-2023-channels-load-failure-e2e.js';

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
  await page.route((u) => new URL(u).pathname === '/api/channels', (route) => {
    asked++;
    if (failing) return route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"held-fail"}' });
    return route.continue();
  });
  await page.goto(`${BASE}/#/channels`, { waitUntil: 'domcontentloaded' });
  const state = () => page.evaluate(() => {
    const list = document.getElementById('chList');
    const btn = list && list.querySelector('[data-ch-retry]');
    const r = btn && btn.getBoundingClientRect();
    return {
      text: list ? list.innerText.replace(/\s+/g, ' ').trim() : null,
      retry: !!btn,
      height: r ? r.height : 0,
      focusOnRetry: !!btn && document.activeElement === btn,
      rows: list ? list.querySelectorAll('.ch-item, .ch-row').length : 0,
    };
  });
  const press = async () => {
    const loc = page.locator('#chList [data-ch-retry]').first();
    if (touch) await loc.tap(); else await loc.click();
  };

  await step(`${vp.name} A: a failed load says so, offers Try again and never says "No channels found"`, async () => {
    await page.waitForSelector('#chList [data-ch-retry]');
    await page.waitForTimeout(500); // the init follow-up render must not undo it
    const s = await state();
    assert(/Failed to load channels/.test(s.text), 'no failure line: ' + JSON.stringify(s));
    assert(!/No channels found/.test(s.text), 'reads as an empty list: ' + JSON.stringify(s));
    assert(s.height >= 44, 'Try again is ' + s.height + ' px high');
  });

  await step(`${vp.name} B: Try again while the server still fails keeps the line and the focus`, async () => {
    const before = asked;
    await press();
    await page.waitForTimeout(600);
    assert(asked > before, 'Try again asked nothing');
    const s = await state();
    assert(/Failed to load channels/.test(s.text) && s.retry, 'line or button gone: ' + JSON.stringify(s));
    if (!touch) assert(s.focusOnRetry, 'focus is not on Try again: ' + JSON.stringify(s));
  });

  await step(`${vp.name} C: Try again once the server answers lists the channels and removes the line`, async () => {
    failing = false;
    await press();
    await page.waitForFunction(() => document.querySelectorAll('#chList .ch-item, #chList .ch-row').length > 0);
    const s = await state();
    assert(!/Failed to load channels/.test(s.text) && !s.retry, 'line still there: ' + JSON.stringify(s));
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
  console.log(`=== #2023 Channels load failure, against ${BASE} ===`);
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
