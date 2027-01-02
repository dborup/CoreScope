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
 *      focus) the button has the focus again. A silent load that fails then
 *      leaves that working button as it is (same element, focus kept).
 *   C. Try again once the server answers: the channels are listed, the line is gone.
 *   D. Two fast taps on Try again send one request; the button waits disabled
 *      (same words as Packets).
 *   F. A visitor with an own channel in this browser sees the failure line and
 *      Try again AND their own channel, never "No public channels reported".
 *   G. A live message during the failure is listed beside the failure line, which
 *      keeps its button; the line is not inside the listbox.
 *   H. Try again once the server answers: line gone, own channel still listed.
 *   I. Try again is waiting, a region is picked and its request fails, and the
 *      older answer comes last: it is ignored, Try again works again (the
 *      focus stays where the visitor put it), and one press loads once.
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


const KEYS = JSON.stringify({ '#mine': '00112233445566778899aabbccddeeff' });

async function open(browser, vp, ownKeys) {
  const touch = !!vp.hasTouch;
  const ctx = await browser.newContext({ viewport: vp.viewport, hasTouch: touch, isMobile: touch });
  const page = await ctx.newPage();
  page.setDefaultTimeout(15000);
  const sockets = [];
  await ctx.routeWebSocket(/.*/, (ws) => { sockets.push(ws); });
  await page.addInitScript((keys) => {
    if (sessionStorage.getItem('t2023-seeded')) return;
    sessionStorage.setItem('t2023-seeded', '1');
    localStorage.clear();
    if (keys) localStorage.setItem('corescope_channel_keys', keys);
  }, ownKeys || null);
  const t = { failing: true, asked: 0, gate: null, holdNext: null };
  await page.route((u) => new URL(u).pathname === '/api/channels', async (route) => {
    t.asked++;
    if (t.gate) await t.gate; // a request the test holds, so the busy state can be looked at
    if (t.holdNext) { // only this one request is held; it answers as release(ok) says
      const held = t.holdNext; t.holdNext = null;
      const ok = await held.answer;
      if (!ok) return route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"held-fail"}' });
      return route.continue();
    }
    if (t.failing) return route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"held-fail"}' });
    return route.continue();
  });
  await page.goto(`${BASE}/#/channels`, { waitUntil: 'domcontentloaded' });
  const state = () => page.evaluate(() => {
    const list = document.getElementById('chList');
    const box = document.getElementById('chLoadFailure');
    const btn = box && box.querySelector('[data-ch-retry]');
    const r = btn && btn.getBoundingClientRect();
    return {
      line: box && !box.hidden ? box.innerText.replace(/\s+/g, ' ').trim() : null,
      listText: list ? list.innerText.replace(/\s+/g, ' ').trim() : null,
      retry: !!btn,
      retryInListbox: !!(btn && btn.closest('[role=listbox]')),
      alertInListbox: !!(box && box.querySelector('[role=alert]') && box.querySelector('[role=alert]').closest('[role=listbox]')),
      height: r ? r.height : 0,
      disabled: !!(btn && btn.disabled),
      label: btn ? btn.textContent.trim() : null,
      focusOnRetry: !!btn && document.activeElement === btn,
    };
  });
  const press = async () => {
    const loc = page.locator('#chLoadFailure [data-ch-retry]').first();
    if (touch) await loc.tap(); else await loc.click();
  };
  return { ctx, page, touch, sockets, t, state, press };
}

async function scenario(browser, vp) {
  console.log(`\n── ${vp.name}`);
  const { ctx, page, touch, t, state, press } = await open(browser, vp);

  await step(`${vp.name} A: a failed load says so, offers Try again outside the listbox and never says "No channels found"`, async () => {
    await page.waitForSelector('#chLoadFailure [data-ch-retry]');
    await page.waitForTimeout(500); // the init follow-up render must not undo it
    const s = await state();
    assert(/Failed to load channels/.test(s.line || ''), 'no failure line: ' + JSON.stringify(s));
    assert(!/No channels found/.test(s.listText), 'reads as an empty list: ' + JSON.stringify(s));
    assert(s.height >= 44, 'Try again is ' + s.height + ' px high');
    assert(!s.retryInListbox && !s.alertInListbox, 'the line or the button is inside the listbox');
  });

  await step(`${vp.name} B: Try again while the server still fails keeps the line and the focus`, async () => {
    const before = t.asked;
    await press();
    await page.waitForFunction(() => { const b = document.querySelector('#chLoadFailure [data-ch-retry]'); return b && !b.disabled; });
    assert(t.asked > before, 'Try again asked nothing');
    const s = await state();
    assert(/Failed to load channels/.test(s.line || '') && s.retry, 'line or button gone: ' + JSON.stringify(s));
    if (!touch) assert(s.focusOnRetry, 'focus is not on Try again: ' + JSON.stringify(s));
  });

  if (!touch) {
    await step(`${vp.name} B: a silent load that fails leaves a working Try again as it is (same button, focus kept)`, async () => {
      await page.focus('#chLoadFailure [data-ch-retry]');
      await page.evaluate(() => { window.__t2023Btn = document.querySelector('#chLoadFailure [data-ch-retry]'); });
      const before = t.asked;
      // The show-encrypted toggle reloads the list silently (#1454).
      await page.evaluate(() => window.dispatchEvent(new Event('mc-channels-show-encrypted-changed')));
      for (let i = 0; i < 100 && t.asked === before; i++) await page.waitForTimeout(20);
      assert(t.asked > before, 'the silent load asked nothing (test setup)');
      await page.waitForTimeout(300); // its failure has been handled by now
      const s = await page.evaluate(() => {
        const b = document.querySelector('#chLoadFailure [data-ch-retry]');
        return { same: b === window.__t2023Btn, focused: document.activeElement === b, disabled: !!(b && b.disabled) };
      });
      assert(s.same && s.focused && !s.disabled, 'the button was redrawn or lost the focus: ' + JSON.stringify(s));
    });
  }

  await step(`${vp.name} D: two fast taps on Try again send one request; the button waits disabled`, async () => {
    let release; t.gate = new Promise((r) => { release = r; });
    const before = t.asked;
    const box = await page.locator('#chLoadFailure [data-ch-retry]').first().boundingBox();
    const x = box.x + box.width / 2, y = box.y + box.height / 2;
    for (let i = 0; i < 2; i++) { // real input, no wait for the button to be enabled between the two
      if (touch) await page.touchscreen.tap(x, y); else await page.mouse.click(x, y);
    }
    const s = await state();
    release(); t.gate = null; // always, so a failed check below cannot leave requests held
    assert(s.disabled && s.label === 'Try again', 'button while waiting: ' + JSON.stringify(s));
    await page.waitForFunction(() => { const b = document.querySelector('#chLoadFailure [data-ch-retry]'); return b && !b.disabled; });
    assert(t.asked - before === 1, `${t.asked - before} requests for two taps`);
  });

  await step(`${vp.name} C: Try again once the server answers lists the channels and removes the line`, async () => {
    t.failing = false;
    await press();
    await page.waitForFunction(() => document.querySelectorAll('#chList .ch-item, #chList .ch-row').length > 0);
    const s = await state();
    assert(!s.line && !s.retry, 'line still there: ' + JSON.stringify(s));
  });
  await ctx.close();
}

// I: the list failed; Try again is pressed and its answer is held; a region
// is picked, and the region's own (silent) request fails; the held, older
// answer comes last and is ignored. The newest request has ended, so the
// notice must have a working Try again again, and one press must load.
async function pickRegion(page, touch, code) {
  const act = (loc) => (touch ? loc.tap() : loc.click());
  const pill = page.locator(`#chRegionFilter button[data-region="${code}"]`);
  if (await pill.count() && await pill.first().isVisible()) return act(pill.first());
  await act(page.locator('#chRegionFilter .region-dropdown-trigger'));
  await act(page.locator(`#chRegionFilter input[data-region="${code}"]`));
}

async function scenarioRegionAfterRetry(browser, vp) {
  console.log(`\n── ${vp.name}: a region picked while Try again waits`);
  const { ctx, page, touch, t, state, press } = await open(browser, vp);
  const isList = (r) => new URL(r.url()).pathname === '/api/channels';
  await step(`${vp.name} I: the region's failed request gives Try again back; the older answer is still ignored`, async () => {
    await page.waitForSelector('#chLoadFailure [data-ch-retry]');
    await page.waitForSelector('#chRegionFilter [data-region="SJC"]', { state: 'attached' });
    let answer; t.holdNext = { answer: new Promise((r) => { answer = r; }) };
    const asked = t.asked;
    await press();
    for (let i = 0; i < 100 && t.asked === asked; i++) await page.waitForTimeout(20);
    assert(t.asked > asked, 'Try again asked nothing');
    assert((await state()).disabled, 'Try again is not waiting: ' + JSON.stringify(await state()));
    const regionAnswer = page.waitForResponse((r) => isList(r) && new URL(r.url()).searchParams.get('region') === 'SJC');
    await pickRegion(page, touch, 'SJC');
    await regionAnswer; // 500: the server still fails
    // The visitor moves on (the pill bar is redrawn after a pick, so a pill
    // keeps no focus): Try again must not take the focus from there.
    if (!touch) await page.focus('[aria-label="Add channel"]');
    const oldAnswer = page.waitForResponse((r) => isList(r) && !new URL(r.url()).searchParams.get('region'));
    t.failing = false; // the held (older) request now succeeds
    answer(true);
    await oldAnswer;
    await page.waitForFunction(() => { const b = document.querySelector('#chLoadFailure [data-ch-retry]'); return b && !b.disabled; }, null, { timeout: 3000 }).catch(() => {});
    const s = await state();
    assert(/Failed to load channels/.test(s.line || '') && s.retry, 'the older answer replaced the failure: ' + JSON.stringify(s));
    assert(!s.disabled, 'Try again stays disabled after every request ended: ' + JSON.stringify(s));
    if (!touch) assert(await page.evaluate(() => document.activeElement && document.activeElement.getAttribute('aria-label') === 'Add channel'),
      'Try again took the focus the visitor had moved: ' + JSON.stringify(s));
  });
  await step(`${vp.name} I: one press of Try again then loads the region's channels once`, async () => {
    const before = t.asked;
    await press();
    await page.waitForFunction(() => !document.querySelector('#chLoadFailure [data-ch-retry]'));
    await page.waitForTimeout(300); // a second request would have been sent by now
    assert(t.asked - before === 1, `${t.asked - before} requests for one press`);
    assert(!(await state()).line, 'the failure line is still there');
  });
  await ctx.close();
}

// J: the keyboard was on Try again and the load works: the focus lands on the
// list, not on the document.
async function scenarioFocus(browser, vp) {
  console.log(`\n── ${vp.name}: focus after a successful Try again`);
  const { ctx, page, t } = await open(browser, vp);
  await step(`${vp.name} J: a keyboard press on Try again that works leaves the focus on the list`, async () => {
    await page.waitForSelector('#chLoadFailure [data-ch-retry]');
    t.failing = false;
    await page.focus('#chLoadFailure [data-ch-retry]');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => !document.querySelector('#chLoadFailure [data-ch-retry]') && document.querySelectorAll('#chList .ch-item, #chList .ch-row').length > 0);
    const a = await page.evaluate(() => { const e = document.activeElement; return e ? (e.id || e.tagName) : null; });
    assert(a === 'chList', 'the focus is on ' + a);
  });
  await ctx.close();
}

async function scenarioOwn(browser, vp) {
  console.log(`\n── ${vp.name}: an own channel in this browser`);
  const { ctx, page, sockets, t, state, press } = await open(browser, vp, KEYS);

  await step(`${vp.name} F: the failure line, Try again and the own channel are all shown; no "No public channels reported"`, async () => {
    await page.waitForSelector('#chLoadFailure [data-ch-retry]');
    await page.waitForSelector('#chList [data-hash="user:#mine"]');
    await page.waitForTimeout(500);
    const s = await state();
    assert(/Failed to load channels/.test(s.line || '') && s.retry, 'no failure line or button: ' + JSON.stringify(s));
    assert(/#mine/.test(s.listText), 'the own channel is not listed: ' + JSON.stringify(s));
    assert(!/No public channels reported/.test(s.listText) && !/No channels found/.test(s.listText), 'reads as an empty network: ' + JSON.stringify(s));
  });

  await step(`${vp.name} G: a live message during the failure is listed beside the failure line and its button`, async () => {
    assert(sockets.length > 0, 'no app socket');
    sockets[sockets.length - 1].send(JSON.stringify({ type: 'packet', data: {
      hash: 'live2023', decoded: { header: { payloadTypeName: 'GRP_TXT' }, payload: { channel: '#live2023', text: 'Ann: hello' }, path: { hops: [] } },
    } }));
    await page.waitForFunction(() => /#live2023/.test(document.getElementById('chList').innerText));
    const s = await state();
    assert(/Failed to load channels/.test(s.line || '') && s.retry, 'the live row removed the failure line or its button: ' + JSON.stringify(s));
    assert(!s.retryInListbox && !s.alertInListbox, 'the line or the button is inside the listbox');
    assert(/#mine/.test(s.listText), 'the own channel went missing: ' + JSON.stringify(s));
  });

  await step(`${vp.name} H: Try again once the server answers removes the line and keeps the own channel`, async () => {
    t.failing = false;
    await press();
    await page.waitForFunction(() => !document.querySelector('#chLoadFailure [data-ch-retry]'));
    await page.waitForFunction(() => document.querySelectorAll('#chList .ch-item, #chList .ch-row').length > 1);
    const s = await state();
    assert(!s.line && /#mine/.test(s.listText), 'after the retry: ' + JSON.stringify(s));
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
    await scenarioFocus(browser, { name: '1280x800', viewport: { width: 1280, height: 800 } });
    await scenarioOwn(browser, { name: '1280x800', viewport: { width: 1280, height: 800 } });
    await scenarioOwn(browser, { name: '375x560 touch', viewport: { width: 375, height: 560 }, hasTouch: true });
    await scenarioRegionAfterRetry(browser, { name: '1280x800', viewport: { width: 1280, height: 800 } });
    await scenarioRegionAfterRetry(browser, { name: '375x560 touch', viewport: { width: 375, height: 560 }, hasTouch: true });
  } catch (e) {
    failures++;
    console.error('  FAIL: ' + e.message.split('\n')[0]);
  } finally {
    await browser.close();
  }
  console.log(`\n${SELF}: ${passes} passed, ${failures} failed`);
  process.exit(failures ? 1 : 0);
})();
