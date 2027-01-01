#!/usr/bin/env node
/* Issue #2038 points 2-4 — a control that is drawn works, and a page that
 * failed says so in plain words and can be tried again.
 *
 *   P2. Packets on a phone: the top bar's Filters and Pause buttons are not
 *       drawn until the real ones exist; when drawn, Filters opens the bar.
 *   P3. Performance: a failed /api/perf says "could not be loaded" (no script
 *       error) with a 44 px "Try again"; a press asks once more (cache
 *       bypassed) and the page shows; the keyboard keeps its focus; a late
 *       failure never draws over another tab. Only the server block says
 *       so: the history and the overview that loaded are drawn (point 4).
 *   P4. Observers: a failed load says that once (not also "No MQTT sources
 *       reported yet" nor "Error loading observers") with "Try again".
 *
 * Runs at 1280x800 (mouse) and 375x560 (touch, real taps), from a cold start.
 * Run: BASE_URL=http://localhost:18101 node test-issue-2038-failed-pages-e2e.js
 */
'use strict';

const { chromium } = require('playwright');
require('./tests/e2e-offsite-stub').installOffsiteStub();

const BASE = process.env.BASE_URL || 'http://localhost:13581';
const SELF = 'test-issue-2038-failed-pages-e2e.js';

let passes = 0, failures = 0;
async function step(name, fn) {
  try { await fn(); passes++; console.log('  PASS: ' + name); }
  catch (e) { failures++; console.error('  FAIL: ' + name + ' — ' + e.message.split('\n')[0]); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }

async function press(page, touch, selector) {
  const loc = page.locator(selector).first();
  if (touch) await loc.tap(); else await loc.click();
}

// state.mode: 'fail' answers 500, 'hold' keeps the request, 'ok' lets it through.
async function stub(page, paths, mode) {
  const state = { mode, held: [], count: 0 };
  await page.route((u) => paths.includes(new URL(u).pathname), (route) => {
    state.count++;
    if (state.mode === 'ok') return route.continue();
    if (state.mode === 'hold') { state.held.push(route); return; }
    return route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"x"}' });
  });
  return state;
}

async function open(browser, vp) {
  const touch = !!vp.hasTouch;
  const ctx = await browser.newContext({ viewport: vp.viewport, hasTouch: touch, isMobile: touch });
  const page = await ctx.newPage();
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.addInitScript(() => {
    if (sessionStorage.getItem('t2038b-seeded')) return;
    sessionStorage.setItem('t2038b-seeded', '1');
    localStorage.clear();
  });
  return { ctx, page, touch, errors };
}

const retryBox = (page, sel) => page.evaluate((s) => {
  const b = document.querySelector(s + ' .retry-notice-btn');
  if (!b) return null;
  const r = b.getBoundingClientRect();
  return { h: r.height, w: r.width, text: b.textContent, notice: document.querySelector(s + ' .retry-notice-text').textContent };
}, sel);

async function scenarioPackets(browser, vp) {
  console.log(`\n── ${vp.name}: Packets top bar`);
  const { ctx, page, touch } = await open(browser, vp);
  const st = await stub(page, ['/api/packets', '/api/observers'], 'hold');
  await page.goto(`${BASE}/#/packets`, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(1200);
  await step(`${vp.name} P2: while the first answers are held no Filters or Pause button is drawn that does nothing`, async () => {
    const info = await page.evaluate(() => [...document.querySelectorAll('.mpa-filters-mirror, .mpa-pause-mirror')]
      .filter((b) => b.offsetParent !== null).map((b) => b.className));
    if (info.length) {
      // drawn: then it must work
      await press(page, touch, '.mpa-filters-mirror');
      const open = await page.evaluate(() => !!document.querySelector('#pktFilters.filters-expanded'));
      assert(open, 'a Filters button is drawn but does nothing: ' + info.join(','));
    }
  });
  if (touch) {
    await step(`${vp.name} P2: once the answers are in, Filters is drawn and opens the bar`, async () => {
      st.mode = 'ok';
      for (const r of st.held.splice(0)) await r.continue().catch(() => {});
      await page.waitForSelector('.mpa-filters-mirror:visible');
      await press(page, touch, '.mpa-filters-mirror');
      await page.waitForSelector('#pktFilters.filters-expanded');
      const label = await page.textContent('.mpa-filters-mirror');
      assert(/▴/.test(label), 'label ' + label);
    });
  } else {
    await step(`${vp.name} P2: no top-bar mirrors on a wide screen`, async () => {
      st.mode = 'ok';
      for (const r of st.held.splice(0)) await r.continue().catch(() => {});
      await page.waitForSelector('#pktTable');
      const n = await page.evaluate(() => [...document.querySelectorAll('.mpa-filters-mirror')].filter((b) => b.offsetParent !== null).length);
      assert(n === 0, n + ' mirrors drawn');
    });
  }
  await ctx.close();
}

async function scenarioPerf(browser, vp) {
  console.log(`\n── ${vp.name}: Performance`);
  const { ctx, page, touch, errors } = await open(browser, vp);
  const st = await stub(page, ['/api/perf'], 'fail');
  await page.goto(`${BASE}/#/perf`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#perfContent .retry-notice-btn, #perfContent .retry-notice', { timeout: 8000 }).catch(() => {});
  await step(`${vp.name} P3: a failed answer says so in plain words, with a 44 px Try again`, async () => {
    const text = await page.evaluate(() => document.getElementById('perfContent').innerText);
    assert(!/Cannot|undefined|null|Error:/.test(text), 'raw error: ' + text);
    const b = await retryBox(page, '#perfContent');
    assert(b && /could not be loaded/.test(b.notice) && b.text === 'Try again', JSON.stringify(b));
    assert(b.h >= 44 && b.w >= 44, 'target ' + b.w + 'x' + b.h);
  });
  await step(`${vp.name} P3: only the server block fails; the history and the overview that loaded are drawn`, async () => {
    // /api/perf/ws-clients and /api/health answered: their parts must not
    // wait on /api/perf, nor be replaced by its notice.
    await page.waitForFunction(() => !/Loading history/.test(document.getElementById('wsHistoryContent').innerText), null, { timeout: 8000 });
    const got = await page.evaluate(() => ({
      history: document.getElementById('wsHistoryContent').innerText.trim(),
      overview: document.getElementById('perfOverview').innerText.trim(),
      historyNotice: !!document.querySelector('#wsHistoryContent .retry-notice, #perfOverview .retry-notice'),
    }));
    assert(/open now/.test(got.history), 'history: ' + got.history);
    assert(/Uptime/i.test(got.overview) && !/undefined|NaN/.test(got.overview), 'overview: ' + JSON.stringify(got.overview));
    assert(!got.historyNotice, 'the notice was drawn outside the server block');
  });
  await step(`${vp.name} P3: Try again asks again once, and a keyboard press keeps the focus on the next Try again`, async () => {
    await page.focus('#perfContent .retry-notice-btn');
    const before = st.count;
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => { const a = document.activeElement; return a && a.classList.contains('retry-notice-btn') && !a.disabled; }, null, { timeout: 5000 });
    const used = st.count - before;
    assert(used >= 1 && used <= 2, 'requests after one press: ' + used); // one retry (a 5 s tick may add one)
  });
  await step(`${vp.name} P3: when the answer works the page shows and the focus stays in the page`, async () => {
    st.mode = 'ok';
    await page.focus('#perfContent .retry-notice-btn');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => !document.querySelector('#perfContent .retry-notice') && /GOROUTINES|Go Runtime/.test(document.getElementById('perfContent').innerText), null, { timeout: 8000 });
    const inPage = await page.evaluate(() => document.activeElement && document.activeElement !== document.body);
    assert(inPage, 'the focus fell to the document');
  });
  await step(`${vp.name} P3: a late failure never draws over another tab`, async () => {
    st.mode = 'hold';
    await page.evaluate(() => { location.hash = '#/perf?x=1'; });
    await page.goto(`${BASE}/#/nodes`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#nodesBody, #nodesLeft');
    st.mode = 'fail';
    for (const r of st.held.splice(0)) await r.fulfill({ status: 500, contentType: 'application/json', body: '{}' }).catch(() => {});
    await page.waitForTimeout(600);
    const stray = await page.evaluate(() => !!document.querySelector('#app .retry-notice') || /performance data/.test(document.getElementById('app').innerText));
    assert(!stray, 'the perf failure was drawn on the Nodes page');
  });
  await step(`${vp.name}: no page errors`, async () => { assert(!errors.length, errors.join(' | ')); });
  await ctx.close();
}

async function scenarioObservers(browser, vp) {
  console.log(`\n── ${vp.name}: Observers`);
  const { ctx, page, touch, errors } = await open(browser, vp);
  const st = await stub(page, ['/api/observers', '/api/mqtt/status'], 'fail');
  await page.goto(`${BASE}/#/observers`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#obsContent .retry-notice-btn', { timeout: 8000 }).catch(() => {});
  await step(`${vp.name} P4: a failed load says it once, in plain words, with Try again`, async () => {
    const text = await page.evaluate(() => document.querySelector('.observers-page').innerText);
    assert(!/No MQTT sources/.test(text), 'says no MQTT sources: ' + text.slice(0, 200));
    assert(!/Error loading observers/.test(text), 'raw error line');
    const b = await retryBox(page, '#obsContent');
    assert(b && /could not be loaded/.test(b.notice) && b.text === 'Try again', JSON.stringify(b));
    assert(b.h >= 44 && b.w >= 44, 'target ' + b.w + 'x' + b.h);
  });
  await step(`${vp.name} P4: Try again loads the list and keeps the keyboard in the page`, async () => {
    st.mode = 'ok';
    await page.focus('#obsContent .retry-notice-btn');
    await page.keyboard.press('Enter');
    await page.waitForSelector('#obsTable', { timeout: 8000 });
    const inPage = await page.evaluate(() => document.activeElement && document.activeElement !== document.body);
    assert(inPage, 'the focus fell to the document');
  });
  await step(`${vp.name} P4: a pointer press on Try again works`, async () => {
    st.mode = 'fail';
    await page.evaluate(() => { document.querySelector('[data-action="obs-refresh"]')?.click(); });
    await page.waitForSelector('#obsContent .retry-notice-btn', { timeout: 8000 });
    st.mode = 'ok';
    await press(page, touch, '#obsContent .retry-notice-btn');
    await page.waitForSelector('#obsTable', { timeout: 8000 });
  });
  await step(`${vp.name}: no page errors`, async () => { assert(!errors.length, errors.join(' | ')); });
  await ctx.close();
}

(async () => {
  let browser;
  try {
    browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH || undefined, args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'] });
  } catch (err) {
    if (process.env.CHROMIUM_REQUIRE === '1') { console.error(`${SELF}: FAIL — Chromium required but unavailable: ${err.message}`); process.exit(1); }
    console.log(`${SELF}: SKIP (Chromium unavailable: ${err.message.split('\n')[0]})`);
    process.exit(0);
  }
  console.log(`=== #2038 Failed pages and waiting controls, against ${BASE} ===`);
  const vps = [
    { name: '1280x800', viewport: { width: 1280, height: 800 } },
    { name: '375x560 touch', viewport: { width: 375, height: 560 }, hasTouch: true },
  ];
  try {
    for (const vp of vps) { await scenarioPackets(browser, vp); await scenarioPerf(browser, vp); await scenarioObservers(browser, vp); }
  } catch (e) { failures++; console.error('  FAIL: ' + e.message.split('\n')[0]); }
  finally { await browser.close(); }
  console.log(`\n${SELF}: ${passes} passed, ${failures} failed`);
  process.exit(failures ? 1 : 0);
})();
