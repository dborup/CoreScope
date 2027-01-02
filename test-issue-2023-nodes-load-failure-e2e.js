#!/usr/bin/env node
/* Issue #2023 — a Nodes list that fails to load says so and can be tried again.
 *
 * The failure line was written into #nodesBody, a table that is only drawn
 * after a first successful load, so a first load that failed left the page
 * blank: no message, no way to retry but a reload.
 *
 *   A. /api/nodes answers 500: #nodesLeft carries the failure line (role=alert)
 *      and a "Try again" button; no stale rows. Since #2116 a failed load
 *      builds the pane, so the line sits in its table.
 *   A2. The theme-refresh app.js sends after a cold load redraws the rows: the
 *      failure line and "Try again" stay, not "No nodes found".
 *   B. "Try again" (a real click, a real tap) while the server still fails: the
 *      line stays and the button has the focus again.
 *   C. "Try again" once the server answers: the list is drawn, the line is gone.
 *   D. Two fast taps on "Try again" send one request, and the button is disabled
 *      (same words) while it waits.
 *   E. A live ADVERT after the server is back reloads the list: the failure line
 *      goes and the list is drawn, with no tap on Try again.
 *   A3. The line and Try again are on screen at once, not under the bottom nav.
 *   B2. The keyboard on Try again: a retry that fails, then a theme-refresh,
 *       and the focus is still on Try again.
 *   D2. A theme-refresh while a retry is held keeps the button disabled, and
 *       one more tap sends nothing.
 *   E0. The keyboard on Try again, then an ADVERT whose refresh fails again:
 *       the focus stays on Try again.
 *   P. A phone from a cold page (375x560 and 360x640, touch): Packets, then
 *      More and Nodes in the bottom nav. The line and Try again show at once
 *      above the bottom nav; a status filter still works; Try again draws the
 *      list once the server is back.
 *
 * Runs at 1280x800 and at 375x560 with touch (P also at 360x640).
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

// Where the failure line and Try again are: inside the viewport, above the
// bottom nav when there is one, and the topmost element at their centre.
function onScreen(page) {
  return page.evaluate(() => {
    const alert = document.querySelector('#nodesLeft [role=alert]');
    const btn = document.getElementById('nodesRetryBtn');
    const nav = document.querySelector('.bottom-nav');
    const navR = nav && nav.getBoundingClientRect();
    const navTop = navR && navR.height > 0 && getComputedStyle(nav).display !== 'none' ? navR.top : innerHeight;
    const one = (e) => {
      if (!e) return null;
      const r = e.getBoundingClientRect();
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      return { top: Math.round(r.top), bottom: Math.round(r.bottom), seen: r.top >= 0 && r.bottom <= navTop && (hit === e || e.contains(hit)) };
    };
    return { alert: one(alert), btn: one(btn), navTop: Math.round(navTop), vh: innerHeight };
  });
}
async function themeRefresh(page) {
  await page.evaluate(() => window.dispatchEvent(new CustomEvent('theme-refresh')));
  await page.waitForTimeout(200);
}
const retryFocused = (page) => page.evaluate(() => !!document.activeElement && document.activeElement.id === 'nodesRetryBtn');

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
  await page.addInitScript(() => {
    window.__t2023Refreshes = 0;
    window.addEventListener('theme-refresh', () => { window.__t2023Refreshes++; });
  });
  let failing = true, asked = 0, gate = null;
  await page.route((u) => new URL(u).pathname === '/api/nodes', async (route) => {
    asked++;
    if (gate) await gate; // a request the test holds, so the busy state can be looked at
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

  await step(`${vp.name} A2: the failure line and Try again outlast the startup theme-refresh`, async () => {
    await page.waitForFunction(() => window.__t2023Refreshes > 0, null, { timeout: 5000 });
    await page.waitForTimeout(100);
    const s = await state();
    assert(s.alert && /failed to load nodes/i.test(s.alert), 'the theme-refresh removed the failure line: ' + JSON.stringify(s));
    assert(s.retry, 'the theme-refresh removed Try again: ' + JSON.stringify(s));
  });

  await step(`${vp.name} A3: the failure line and Try again are on screen at once`, async () => {
    const o = await onScreen(page);
    assert(o.alert && o.alert.seen && o.btn && o.btn.seen, 'not on screen: ' + JSON.stringify(o));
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

  await step(`${vp.name} B2: the keyboard on Try again keeps it through a failed retry and a theme-refresh`, async () => {
    await page.focus('#nodesRetryBtn');
    const before = asked;
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => { const b = document.getElementById('nodesRetryBtn'); return b && !b.disabled; });
    await page.waitForTimeout(300);
    assert(asked > before, 'Enter asked nothing');
    assert(await retryFocused(page), 'the failed retry did not give the focus back to Try again');
    await themeRefresh(page);
    const s = await state();
    assert(s.alert && s.retry, 'line or button gone after the theme-refresh: ' + JSON.stringify(s));
    assert(await retryFocused(page), 'the theme-refresh took the focus from Try again');
  });

  await step(`${vp.name} D: two fast taps on Try again send one request; the button waits disabled`, async () => {
    let release; gate = new Promise((r) => { release = r; });
    const before = asked;
    const box = await page.locator('#nodesLeft button', { hasText: /try again/i }).first().boundingBox();
    const x = box.x + box.width / 2, y = box.y + box.height / 2;
    for (let i = 0; i < 2; i++) { // real input, no wait for the button to be enabled between the two
      if (touch) await page.touchscreen.tap(x, y); else await page.mouse.click(x, y);
    }
    const s = await page.evaluate(() => {
      const b = [...document.querySelectorAll('#nodesLeft button')].find((e) => /try again/i.test(e.textContent));
      return b ? { disabled: b.disabled, text: b.textContent.trim() } : null;
    });
    release(); gate = null; // always, so a failed check below cannot leave requests held
    assert(s && s.disabled && s.text === 'Try again', 'button while waiting: ' + JSON.stringify(s));
    await page.waitForFunction(() => { const b = [...document.querySelectorAll('#nodesLeft button')].find((e) => /try again/i.test(e.textContent)); return b && !b.disabled; });
    assert(asked - before === 1, `${asked - before} requests for two taps`);
  });

  await step(`${vp.name} D2: a theme-refresh while the retry is held keeps Try again disabled; another tap sends nothing`, async () => {
    let release; gate = new Promise((r) => { release = r; });
    const before = asked;
    try {
      await press();
      await page.waitForFunction(() => document.getElementById('nodesRetryBtn')?.disabled === true);
      await themeRefresh(page);
      const s = await page.evaluate(() => { const b = document.getElementById('nodesRetryBtn'); return b ? { disabled: b.disabled, text: b.textContent.trim() } : null; });
      assert(s && s.disabled && s.text === 'Try again', 'button after the theme-refresh: ' + JSON.stringify(s));
      const box = await page.locator('#nodesRetryBtn').boundingBox();
      if (touch) await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2); else await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
      await page.waitForTimeout(200);
    } finally { release(); gate = null; }
    await page.waitForFunction(() => { const b = document.getElementById('nodesRetryBtn'); return b && !b.disabled; });
    assert(asked - before === 1, `${asked - before} requests for one retry and a tap on the disabled button`);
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

async function scenarioAdvert(browser, vp) {
  const touch = !!vp.hasTouch;
  console.log(`\n── ${vp.name}: a live advert after a failed first load`);
  const ctx = await browser.newContext({ viewport: vp.viewport, hasTouch: touch, isMobile: touch });
  const page = await ctx.newPage();
  page.setDefaultTimeout(15000);
  const sockets = [];
  await ctx.routeWebSocket(/.*/, (ws) => { sockets.push(ws); });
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
  await step(`${vp.name} E0: the keyboard on Try again, then an ADVERT whose refresh fails again: the focus stays`, async () => {
    await page.waitForSelector('#nodesRetryBtn');
    await page.waitForTimeout(500); // past the startup theme-refresh
    assert(sockets.length > 0, 'no app socket');
    await page.focus('#nodesRetryBtn');
    const before = asked;
    sockets[sockets.length - 1].send(JSON.stringify({ type: 'packet', data: { packet: { payload_type: 4, hash: 'advert-2023-fail' } } }));
    for (let i = 0; i < 100 && asked === before; i++) await page.waitForTimeout(100); // the 5 s debounce
    assert(asked > before, 'the advert loaded nothing');
    await page.waitForTimeout(500);
    const s = await page.evaluate(() => ({ alert: !!document.querySelector('#nodesLeft [role=alert]'), retry: !!document.getElementById('nodesRetryBtn') }));
    assert(s.alert && s.retry, 'line or button gone: ' + JSON.stringify(s));
    assert(await retryFocused(page), 'the failed refresh took the focus from Try again');
  });
  await step(`${vp.name} E: an ADVERT after the server is back draws the list and removes the failure line`, async () => {
    await page.waitForFunction(() => document.querySelector('#nodesLeft [role=alert]'));
    assert(sockets.length > 0, 'no app socket');
    failing = false;
    const before = asked;
    sockets[sockets.length - 1].send(JSON.stringify({ type: 'packet', data: { packet: { payload_type: 4, hash: 'advert-2023' } } }));
    await page.waitForFunction(() => document.querySelectorAll('#nodesBody tr[data-key]').length > 0);
    const s = await page.evaluate(() => ({
      alert: !!document.querySelector('#nodesLeft [role=alert]'),
      retry: [...document.querySelectorAll('#nodesLeft button')].some((b) => /try again/i.test(b.textContent)),
    }));
    assert(asked > before, 'the advert loaded nothing');
    assert(!s.alert && !s.retry, 'failure line still shown: ' + JSON.stringify(s));
  });
  await ctx.close();
}

async function scenarioPhoneCold(browser, vp) {
  console.log(`\n── ${vp.name}: a phone from a cold page`);
  const ctx = await browser.newContext({ viewport: vp.viewport, hasTouch: true, isMobile: true });
  const page = await ctx.newPage();
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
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
  await page.goto(`${BASE}/#/packets`, { waitUntil: 'domcontentloaded' });
  await step(`${vp.name} P: Nodes from the bottom nav shows the line and Try again at once, above the bottom nav`, async () => {
    await page.locator('[data-bottom-nav-tab="more"]').filter({ visible: true }).first().tap();
    await page.locator('a.bottom-nav-sheet-item[data-route="nodes"]').filter({ visible: true }).first().tap();
    await page.waitForSelector('#nodesRetryBtn');
    await page.waitForTimeout(600); // past the startup theme-refresh
    const o = await onScreen(page);
    assert(o.alert && o.alert.seen, 'the failure line is not seen: ' + JSON.stringify(o));
    assert(o.btn && o.btn.seen, 'Try again is not seen: ' + JSON.stringify(o));
  });
  await step(`${vp.name} P: a status filter still works while the list has failed`, async () => {
    const before = asked;
    await page.locator('#nodeStatusFilter button[data-status="active"]').tap();
    for (let i = 0; i < 50 && asked === before; i++) await page.waitForTimeout(100);
    assert(asked > before, 'the filter asked nothing');
    await page.waitForFunction(() => document.querySelector('#nodeStatusFilter button[data-status="active"].active'));
    await page.waitForTimeout(400);
    const o = await onScreen(page);
    assert(o.alert && o.alert.seen && o.btn && o.btn.seen, 'line or Try again not seen after the filter: ' + JSON.stringify(o));
  });
  await step(`${vp.name} P: Try again (a tap) once the server answers draws the list`, async () => {
    failing = false;
    const before = asked;
    await page.locator('#nodesRetryBtn').tap();
    await page.waitForFunction(() => document.querySelectorAll('#nodesBody tr[data-key]').length > 0);
    const s = await page.evaluate(() => ({ alert: !!document.querySelector('#nodesLeft [role=alert]'), retry: !!document.getElementById('nodesRetryBtn') }));
    assert(asked - before === 1, (asked - before) + ' requests for one tap');
    assert(!s.alert && !s.retry, 'the failure line stays: ' + JSON.stringify(s));
    assert(errors.length === 0, 'page errors: ' + errors.join(' | '));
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
    await scenarioAdvert(browser, { name: '1280x800', viewport: { width: 1280, height: 800 } });
    await scenarioAdvert(browser, { name: '375x560 touch', viewport: { width: 375, height: 560 }, hasTouch: true });
    await scenarioPhoneCold(browser, { name: '375x560 touch', viewport: { width: 375, height: 560 } });
    await scenarioPhoneCold(browser, { name: '360x640 touch', viewport: { width: 360, height: 640 } });
  } catch (e) {
    failures++;
    console.error('  FAIL: ' + e.message.split('\n')[0]);
  } finally {
    await browser.close();
  }
  console.log(`\n${SELF}: ${passes} passed, ${failures} failed`);
  process.exit(failures ? 1 : 0);
})();
