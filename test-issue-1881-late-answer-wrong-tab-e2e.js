#!/usr/bin/env node
/**
 * E2E (#1881): a late answer never draws over the Analytics tab or window
 * the reader has moved to.
 *
 * Every Analytics tab draws into the one #analyticsContent. Foreign Traffic,
 * Wardriving and Areas wrote their answer (or their error line) there
 * whenever it came, so an answer that came after the reader had moved to
 * another tab replaced that tab; and a Wardriving 60 s refresh started
 * before a click on another window could finish last and draw the old
 * window. Here each answer is held in the browser (page.route) until the
 * reader has moved on, then let through, as a slow server would. The 60 s
 * refresh is the page's own interval, run on Playwright's clock.
 * /api/analytics/wardriving and /api/analytics/areas are answered in the
 * server's shape (the fixture has no wardriving traffic and no Areas);
 * /api/nodes and /api/analytics/roles are the fixture's own answers.
 *
 * Asserts, at 1280x800 and at 375x560 with touch (real taps), from a cold
 * start, that the tab the reader moved to keeps its content, scroll and
 * focus and shows no error line, when the held answer comes (or fails):
 *   1. Foreign Traffic left for Wardriving: the answer fails, then succeeds;
 *   2. Wardriving left for Areas;
 *   3. Areas left for Foreign Traffic: the answer fails, then succeeds;
 *   4. Roles (same 60 s refresh) left for Areas: fails, then succeeds;
 *      Wardriving left for Overview, which has no load of its own;
 *   5. Wardriving: the 60 s refresh of 24h is held, the reader picks 7d,
 *      whose answer draws; the late 24h answer draws nothing; likewise a
 *      failed late refresh of 7d after a pick of 1h shows no error line;
 *   6. coming back to a left tab draws it, and no page error.
 *
 * Usage: BASE_URL=http://localhost:13581 node test-issue-1881-late-answer-wrong-tab-e2e.js
 * (a server on the fixture prepared by scripts/prepare-e2e-fixture.sh).
 */
'use strict';

const assert = require('assert/strict');
const { chromium } = require('playwright');
const { waitThemeSettled } = require('./tests/e2e-theme-settled');
require('./tests/e2e-offsite-stub').installOffsiteStub(); // map tiles never come from the internet (#1575)

const BASE = process.env.BASE_URL || 'http://localhost:13581';
const DESKTOP = { viewport: { width: 1280, height: 800 } };
const PHONE = { viewport: { width: 375, height: 560 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 };

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.stack || e)); }
}

const range = (n) => Array.from({ length: n }, (_, i) => i);
const iso = (minsAgo) => new Date(Date.now() - minsAgo * 60000).toISOString();

// /api/analytics/wardriving in the server's shape (route_wardriving.go);
// each window has its own number of senders, so its answer is told apart.
const DRIVERS = { '1h': 11, '24h': 12, '7d': 14 };
function wardriving(win) {
  const n = DRIVERS[win] || 12;
  return {
    window: win, channel: '#wardriving', totalMessages: 10 * n,
    timeSeries: [{ t: iso(60), count: 5 }, { t: iso(0), count: 5 }],
    topSenders: range(n).map((i) => ({ sender: 'Driver ' + String(i).padStart(2, '0'), count: 100 - i })),
    entryPoints: [], observers: [], signalTimeSeries: [], sessions: [], gpsShares: [],
    discovery: { requests: 0, answers: 0, timeSeries: [], observers: [], observerCount: 0, repeaters: [], repeaterCount: 0,
      unnamedAnswers: 0, fixedStationsChecked: true, fixedStations: [], fixedStationRequests: 0, fixedStationMinHours: 3 },
  };
}
// /api/analytics/areas in the server's shape (areas_analytics.go).
function areas(n) {
  return {
    density: range(n).map((i) => ({ areaKey: 'A' + i, label: 'Area ' + String(i).padStart(2, '0'), total: 20 + i, active: 15, degraded: 2, silent: (i * 7) % 5, roleCounts: { repeater: 3 } })),
    bridgeNodes: [], positionGaps: [], unpositionedTotal: 0, unpositionedNoNeighborFix: 0, estimatedNodes: [],
  };
}

async function newPage(browser, ctxOpts) {
  const ctx = await browser.newContext(ctxOpts);
  const page = await ctx.newPage();
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  // key -> the next request of that key waits for release('ok' | 'fail').
  const holds = {};
  function arm(key) {
    const h = {};
    h.arrived = new Promise((r) => { h.arrive = r; });
    h.gate = new Promise((r) => { h.release = r; });
    h.done = new Promise((r) => { h.finish = r; });
    holds[key] = h;
    return h;
  }
  async function held(key, route, answer) {
    const h = holds[key];
    if (!h) return answer();
    delete holds[key];
    h.arrive();
    const mode = await h.gate;
    try {
      if (mode === 'fail') await route.fulfill({ status: 500, json: { error: 'held and failed (#1881)' } });
      else await answer();
    } finally { h.finish(); }
  }
  await page.route(/\/api\/nodes\?/, (route) => held('nodes', route, () => route.continue()));
  await page.route(/\/api\/analytics\/wardriving\?/, (route) => {
    const win = new URL(route.request().url()).searchParams.get('window') || '24h';
    return held('wardriving:' + win, route, () => route.fulfill({ json: wardriving(win) }));
  });
  await page.route(/\/api\/analytics\/areas(\?|$)/, (route) => held('areas', route, () => route.fulfill({ json: areas(12) })));
  await page.route(/\/api\/analytics\/roles(\?|$)/, (route) => held('roles', route, () => route.continue()));
  // The page's own timers run on this clock; time flows as usual.
  await page.clock.install();
  await page.addInitScript(() => {
    window.__themeRefreshes = 0;
    window.addEventListener('theme-refresh', () => { window.__themeRefreshes++; });
  });
  return { ctx, page, errors, arm };
}

const press = async (page, phone, sel) => { const loc = page.locator(sel); if (phone) await loc.tap(); else await loc.click(); };
const tab = (name) => '.tab-btn[data-tab="' + name + '"]';
// What each tab has drawn once its answer is in.
const DRAWN = {
  'foreign-traffic': '#foreignTrafficRelays',
  wardriving: '#wardrivingSenders',
  areas: '#areasDensity',
  roles: '#rolesTable',
  overview: '.stats-grid',
};
// The client caches these answers for 30-90 s; a step that holds an answer
// starts after that, as a reader who comes back later (as #1632's suite).
const dropCache = (page) => page.evaluate(() => _apiCache.clear()); // eslint-disable-line no-undef

// Scrolls the tab the reader moved to, puts the focus on one of its
// controls and marks its content, then reads what a late draw would change.
async function settleReader(page, focusSel) {
  return page.evaluate((fs) => {
    const el = document.getElementById('analyticsContent');
    el.firstElementChild.setAttribute('data-before-late-answer', '');
    const f = el.querySelector(fs);
    // A tab with no control of its own (Overview): its first block.
    if (f.tabIndex < 0 && !f.hasAttribute('tabindex')) f.setAttribute('tabindex', '-1');
    f.focus();
    const se = document.scrollingElement;
    se.scrollTop = Math.round((se.scrollHeight - se.clientHeight) / 2);
    return { top: se.scrollTop, text: el.textContent };
  }, focusSel);
}
async function readReader(page) {
  return page.evaluate(() => {
    const el = document.getElementById('analyticsContent');
    const a = document.activeElement;
    return {
      marked: !!el.querySelector(':scope > [data-before-late-answer]'),
      top: document.scrollingElement.scrollTop,
      text: el.textContent,
      focusInTab: !!(a && el.contains(a)),
      focus: a ? a.outerHTML.slice(0, 80) : null,
      error: /Failed to load/.test(el.textContent),
    };
  });
}
// Lets the held answer through and waits until the page has handled it:
// the response, then two frames and a moment for the tab's own awaits.
async function release(page, h, mode) {
  h.release(mode);
  await h.done;
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 300)))));
}
async function assertUntouched(page, before, focusSel) {
  const after = await readReader(page);
  assert.equal(after.error, false, 'the late answer showed an error line in the tab the reader moved to');
  assert.equal(after.marked, true, 'the tab the reader moved to was replaced');
  assert.equal(after.text, before.text, 'the content of the tab the reader moved to changed');
  assert(Math.abs(after.top - before.top) <= 1, 'the page scrolled: ' + before.top + ' -> ' + after.top);
  const focused = await page.evaluate((fs) => document.activeElement === document.getElementById('analyticsContent').querySelector(fs), focusSel);
  assert.equal(focused, true, 'the focus moved: ' + after.focus);
}

// Holds the answer of `from` (key), moves to `to`, lets the answer through.
async function leaveWhileLoading(page, phone, arm, { key, from, to, mode, focusSel }) {
  await dropCache(page);
  const h = arm(key);
  await press(page, phone, tab(from));
  await h.arrived;
  await press(page, phone, tab(to));
  await page.waitForSelector('#analyticsContent ' + DRAWN[to]);
  assert(DRAWN[from], 'set-up: ' + from + ' has a drawn marker');
  const before = await settleReader(page, focusSel);
  assert(before.top > 0, 'set-up: the page scrolled');
  await release(page, h, mode);
  await assertUntouched(page, before, focusSel);
}

async function tabChecks(browser, label, ctxOpts) {
  const phone = ctxOpts === PHONE;
  const { ctx, page, errors, arm } = await newPage(browser, ctxOpts);
  const WD_FOCUS = '[data-wdwin="1h"]', AREAS_FOCUS = '[data-sort-col]', FT_FOCUS = 'a[href^="#/nodes/"], button';
  try {
    await page.goto(BASE + '/#/analytics?tab=wardriving', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector(DRAWN.wardriving);
    // The cold start's last theme-refresh redraws the tab; the steps start after it (#2044).
    await waitThemeSettled(page);

    await step(label + ': #1881 Foreign Traffic left for Wardriving: a failed late answer shows no error line there', async () => {
      await leaveWhileLoading(page, phone, arm, { key: 'nodes', from: 'foreign-traffic', to: 'wardriving', mode: 'fail', focusSel: WD_FOCUS });
    });
    await step(label + ': #1881 Foreign Traffic left for Wardriving: the late answer draws nothing there', async () => {
      await leaveWhileLoading(page, phone, arm, { key: 'nodes', from: 'foreign-traffic', to: 'wardriving', mode: 'ok', focusSel: WD_FOCUS });
    });
    await step(label + ': #1881 Wardriving left for Areas: the late answer draws nothing there', async () => {
      await leaveWhileLoading(page, phone, arm, { key: 'wardriving:24h', from: 'wardriving', to: 'areas', mode: 'ok', focusSel: AREAS_FOCUS });
    });
    await step(label + ': #1881 Areas left for Foreign Traffic: a failed late answer shows no error line there', async () => {
      await leaveWhileLoading(page, phone, arm, { key: 'areas', from: 'areas', to: 'foreign-traffic', mode: 'fail', focusSel: FT_FOCUS });
    });
    await step(label + ': #1881 Areas left for Foreign Traffic: the late answer draws nothing there', async () => {
      await leaveWhileLoading(page, phone, arm, { key: 'areas', from: 'areas', to: 'foreign-traffic', mode: 'ok', focusSel: FT_FOCUS });
    });
    await step(label + ': #1881 Roles left for Areas: a failed late answer shows no error line there', async () => {
      await leaveWhileLoading(page, phone, arm, { key: 'roles', from: 'roles', to: 'areas', mode: 'fail', focusSel: AREAS_FOCUS });
    });
    await step(label + ': #1881 Roles left for Areas: the late answer draws nothing there', async () => {
      await leaveWhileLoading(page, phone, arm, { key: 'roles', from: 'roles', to: 'areas', mode: 'ok', focusSel: AREAS_FOCUS });
    });
    // Overview draws from the page's shared load, with no load of its own
    // that would make the held one older: only the tab change does.
    await step(label + ': #1881 Wardriving left for Overview: the late answer draws nothing there', async () => {
      await leaveWhileLoading(page, phone, arm, { key: 'wardriving:24h', from: 'wardriving', to: 'overview', mode: 'ok', focusSel: '.stats-grid' });
    });
    await step(label + ': #1881 coming back to a left tab draws it', async () => {
      await press(page, phone, tab('areas'));
      await page.waitForSelector('#analyticsContent ' + DRAWN.areas);
      assert.equal(await page.locator('#areasDensity tbody tr').count(), 10, 'Areas draws its folded list');
      assert.deepEqual(errors, []);
    });
  } finally {
    await ctx.close();
  }
}

async function windowChecks(browser, label, ctxOpts) {
  const phone = ctxOpts === PHONE;
  const { ctx, page, errors, arm } = await newPage(browser, ctxOpts);
  const cards = () => page.textContent('#wardrivingCards');
  const active = () => page.getAttribute('[data-wdwin].active', 'data-wdwin');
  // The tab's 60 s refresh is held, the reader picks another window, whose
  // answer draws, then the refresh's answer comes.
  async function pickDuringRefresh(from, to, mode) {
    await dropCache(page);
    const h = arm('wardriving:' + from);
    await page.clock.fastForward(61000);
    await h.arrived;
    await press(page, phone, '[data-wdwin="' + to + '"]');
    await page.waitForFunction((w) => /window: (1h|24h|7d)/.exec(document.getElementById('wardrivingCards').textContent)[1] === w, to);
    const focusSel = '[data-wdwin="' + to + '"]';
    const before = await settleReader(page, focusSel);
    await release(page, h, mode);
    await assertUntouched(page, before, focusSel);
    assert.equal(await active(), to, 'the picked window is the active button');
    assert.equal(/window: (1h|24h|7d)/.exec(await cards())[1], to, 'the cards are the picked window\'s');
    assert.equal(await page.locator('#wardrivingSenders tbody tr').count(), 10, 'the picked window\'s folded list');
    assert.match(await page.textContent('#wardrivingSenders'), new RegExp('Show all ' + DRIVERS[to]), 'the picked window\'s senders');
  }
  try {
    await page.goto(BASE + '/#/analytics?tab=wardriving', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector(DRAWN.wardriving);
    await waitThemeSettled(page);
    assert.equal(await active(), '24h', 'set-up: 24h is the default window');

    await step(label + ': #1881 Wardriving: the 60 s refresh of 24h answering after a pick of 7d draws nothing', async () => {
      await pickDuringRefresh('24h', '7d', 'ok');
    });
    await step(label + ': #1881 Wardriving: a failed 60 s refresh of 7d answering after a pick of 1h shows no error line', async () => {
      await pickDuringRefresh('7d', '1h', 'fail');
      assert.deepEqual(errors, []);
    });
  } finally {
    await ctx.close();
  }
}

(async () => {
  console.log('#1881 a late answer never draws over the tab or window the reader moved to (' + BASE + ')');
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined, args: ['--no-sandbox'] });
  try {
    for (const [label, opts] of [['1280x800', DESKTOP], ['375x560 touch', PHONE]]) {
      await tabChecks(browser, label, opts);
      await windowChecks(browser, label, opts);
    }
  } finally {
    await browser.close();
  }
  console.log(passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
