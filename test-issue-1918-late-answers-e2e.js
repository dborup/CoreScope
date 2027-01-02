#!/usr/bin/env node
/**
 * E2E (#1918, after #1881): a late answer, or its error line, never draws
 * over the Analytics tab or the page the reader has moved to.
 *
 * Subpaths, Nodes, My repeaters, Repeater metrics, Advert intervals,
 * Neighbor graph and Clock health wrote their answer (or error line) into
 * the shared #analyticsContent whenever it came. Here each tab's answer is
 * held in the browser (page.route) until the reader has moved on, then let
 * through (or failed), as a slow server would. The tab the reader moved to
 * is Areas, whose answer is stubbed in the server's shape (the fixture has
 * no Areas).
 *
 * At 1280x800, 375x560 touch and 360x640 touch (real taps), from a cold
 * start, for every tab:
 *   1. the late answer, and the late error, over another tab: that tab keeps
 *      its content, scroll and focus and shows no error line;
 *   2. the late answer, and the late error, over another page: the page
 *      keeps its content and nothing throws;
 *   3. a tab the reader comes back to draws.
 * Neighbor graph: after its own error line replaced a drawn graph, no stale
 * graph state is left, so a theme-refresh loads and draws the graph again.
 * And Subpaths: however often it loads, #analyticsContent holds one click
 * listener for it, and a tap on a route opens its detail.
 *
 * Usage: BASE_URL=http://localhost:13581 node test-issue-1918-late-answers-e2e.js
 * (a server on the fixture prepared by scripts/prepare-e2e-fixture.sh).
 */
'use strict';

const assert = require('assert/strict');
const { chromium } = require('playwright');
require('./tests/e2e-offsite-stub').installOffsiteStub();

const BASE = process.env.BASE_URL || 'http://localhost:13581';
const VIEWS = [
  ['1280x800', { viewport: { width: 1280, height: 800 } }, false],
  ['375x560 touch', { viewport: { width: 375, height: 560 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 }, true],
  ['360x640 touch', { viewport: { width: 360, height: 640 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 }, true],
];

// The tabs, the request each one waits for, and what it has drawn once its
// answer is in (a page function). abort: a failed answer is a dropped
// request (the tab reads its answer without a status check).
const SPECS = [
  { tab: 'subpaths', url: /\/api\/analytics\/subpaths-bulk/, drawn: () => !!document.querySelector('#subpathList h3') },
  { tab: 'nodes', url: /\/api\/nodes\/bulk-health/, drawn: () => /Network Status/.test(document.getElementById('analyticsContent').textContent) },
  { tab: 'my-repeaters', url: /\/api\/nodes\?.*sortBy=lastSeen/, drawn: () => /My Repeaters/.test(document.getElementById('analyticsContent').textContent) },
  { tab: 'repeater-metrics', url: /\/api\/nodes\?.*sortBy=lastSeen/, drawn: () => /Repeater Metric Scatter/.test(document.getElementById('analyticsContent').textContent) },
  { tab: 'advert-intervals', url: /\/api\/analytics\/advert-intervals(\?|$)/, drawn: () => !!document.querySelector('[data-testid="advert-intervals"]') },
  { tab: 'neighbor-graph', url: /\/api\/analytics\/neighbor-graph/, drawn: () => !!document.querySelector('#ngStats *') },
  { tab: 'clock-health', url: /\/api\/nodes\/clock-skew/, drawn: () => !!document.querySelector('.clock-filter-btn'), abort: true },
];
const range = (n) => Array.from({ length: n }, (_, i) => i);
const areasAnswer = () => ({
  density: range(12).map((i) => ({ areaKey: 'A' + i, label: 'Area ' + String(i).padStart(2, '0'), total: 20 + i, active: 15, degraded: 2, silent: (i * 7) % 5, roleCounts: { repeater: 3 } })),
  bridgeNodes: [], positionGaps: [], unpositionedTotal: 0, unpositionedNoNeighborFix: 0, estimatedNodes: [],
});

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.stack || e)); }
}

async function newPage(browser, ctxOpts) {
  const ctx = await browser.newContext(ctxOpts);
  const page = await ctx.newPage();
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  // The reader's favorites, for My repeaters.
  const keys = ((await (await fetch(BASE + '/api/nodes?role=repeater&limit=3')).json()).nodes || []).map((n) => n.public_key);
  assert(keys.length > 0, 'set-up: the fixture has repeaters');
  await page.addInitScript((k) => { try { localStorage.setItem('meshcore-favorites', JSON.stringify(k)); } catch (_) { /* private mode */ } }, keys);
  // tab -> the next request of that tab waits for release('ok' | 'fail').
  const holds = {};
  function arm(tab) {
    const h = {};
    h.arrived = new Promise((r) => { h.arrive = r; });
    h.gate = new Promise((r) => { h.release = r; });
    h.done = new Promise((r) => { h.finish = r; });
    holds[tab] = h;
    return h;
  }
  // The cold start's own theme-refresh redraws the open tab; steps start after it.
  await page.addInitScript(() => {
    window.__themeRefreshes = 0;
    window.addEventListener('theme-refresh', () => { window.__themeRefreshes++; });
  });
  await page.route(/\/api\/analytics\/areas(\?|$)/, (route) => route.fulfill({ json: areasAnswer() }));
  await page.route(/\/api\//, async (route) => {
    const url = route.request().url();
    const spec = SPECS.find((s) => holds[s.tab] && s.url.test(url));
    if (!spec) return route.fallback();
    const h = holds[spec.tab];
    delete holds[spec.tab];
    h.arrive();
    const mode = await h.gate;
    try {
      if (mode === 'fail') {
        if (spec.abort) await route.abort('failed');
        else await route.fulfill({ status: 500, json: { error: 'held and failed (#1918)' } });
      } else await route.fallback();
    } catch (_) { /* the page was closed */ } finally { h.finish(); }
  });
  return { ctx, page, errors, arm };
}

const press = async (page, phone, sel) => { const loc = page.locator(sel).first(); if (phone) await loc.tap(); else await loc.click(); };
const tabSel = (name) => '.tab-btn[data-tab="' + name + '"]';
const dropCache = (page) => page.evaluate(() => _apiCache.clear()); // eslint-disable-line no-undef
const AREAS_DRAWN = '#analyticsContent #areasDensity';
const AREAS_FOCUS = '[data-sort-col]';

async function settleReader(page, focusSel) {
  return page.evaluate((fs) => {
    const el = document.getElementById('analyticsContent');
    el.firstElementChild.setAttribute('data-before-late-answer', '');
    const f = el.querySelector(fs);
    f.focus();
    const se = document.scrollingElement;
    se.scrollTop = Math.round((se.scrollHeight - se.clientHeight) / 2);
    return { top: se.scrollTop, text: el.textContent };
  }, focusSel);
}
async function release(page, h, mode) {
  h.release(mode);
  await h.done;
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 400)))));
}

async function overAnotherTab(page, phone, arm, errors, spec, mode) {
  await dropCache(page);
  const h = arm(spec.tab);
  await press(page, phone, tabSel(spec.tab));
  await h.arrived;
  await press(page, phone, tabSel('areas'));
  await page.waitForSelector(AREAS_DRAWN);
  const before = await settleReader(page, AREAS_FOCUS);
  await release(page, h, mode);
  const after = await page.evaluate((fs) => {
    const el = document.getElementById('analyticsContent');
    return {
      marked: !!el.querySelector(':scope > [data-before-late-answer]'),
      text: el.textContent, top: document.scrollingElement.scrollTop,
      focused: document.activeElement === el.querySelector(fs),
      error: /Failed to load|Error loading|Error:/.test(el.textContent),
    };
  }, AREAS_FOCUS);
  assert.equal(after.error, false, 'the late ' + mode + ' showed an error line in the tab the reader moved to: ' + after.text.slice(0, 200));
  assert.equal(after.marked, true, 'the tab the reader moved to was replaced');
  assert.equal(after.text, before.text, 'the content of the tab the reader moved to changed');
  assert(Math.abs(after.top - before.top) <= 1, 'the page scrolled: ' + before.top + ' -> ' + after.top);
  assert.equal(after.focused, true, 'the focus moved');
  assert.deepEqual(errors, []);
}

async function overAnotherPage(page, phone, arm, errors, spec, mode) {
  await dropCache(page);
  const h = arm(spec.tab);
  await press(page, phone, tabSel(spec.tab));
  await h.arrived;
  await page.evaluate(() => { location.hash = '#/observers'; });
  await page.waitForFunction(() => !document.getElementById('analyticsContent') && !!document.querySelector('#app *'));
  await page.waitForTimeout(500);
  const before = await page.evaluate(() => { document.getElementById('app').firstElementChild.setAttribute('data-before-late-answer', ''); return document.getElementById('app').textContent; });
  await release(page, h, mode);
  const after = await page.evaluate(() => ({
    marked: !!document.querySelector('#app > [data-before-late-answer]'),
    text: document.getElementById('app').textContent,
    analytics: !!document.getElementById('analyticsContent'),
  }));
  assert.equal(after.analytics, false, 'the Analytics page came back');
  assert.equal(after.marked, true, 'the page the reader moved to was replaced');
  assert.equal(after.text, before, 'the content of the page the reader moved to changed');
  assert.deepEqual(errors, []);
}

// The reader's way back to Areas between steps, whatever a step left drawn.
async function backToAreas(page, phone) {
  await dropCache(page).catch(() => {});
  await page.goto(BASE + '/#/analytics?tab=areas', { waitUntil: 'domcontentloaded' });
  await page.waitForSelector(tabSel('areas'));
  await press(page, phone, tabSel('areas'));
  await page.waitForSelector(AREAS_DRAWN);
}

async function checks(browser, label, ctxOpts, phone) {
  for (const spec of SPECS) {
    const { ctx, page, errors, arm } = await newPage(browser, ctxOpts);
    try {
      await page.goto(BASE + '/#/analytics?tab=areas', { waitUntil: 'domcontentloaded' });
      await page.waitForSelector(AREAS_DRAWN);
      await page.waitForFunction(() => window.__themeRefreshes >= 1);
      for (const mode of ['ok', 'fail']) {
        await step(label + ': ' + spec.tab + ': the late ' + (mode === 'ok' ? 'answer' : 'error') + ' over another tab draws nothing', () => overAnotherTab(page, phone, arm, errors, spec, mode));
        await backToAreas(page, phone);
      }
      for (const mode of ['ok', 'fail']) {
        await step(label + ': ' + spec.tab + ': the late ' + (mode === 'ok' ? 'answer' : 'error') + ' over another page draws nothing', () => overAnotherPage(page, phone, arm, errors, spec, mode));
        await backToAreas(page, phone);
      }
      await step(label + ': ' + spec.tab + ': coming back to the tab draws it', async () => {
        await dropCache(page);
        await press(page, phone, tabSel(spec.tab));
        await page.waitForFunction(spec.drawn, null, { timeout: 20000 });
        assert.deepEqual(errors, []);
      });
    } finally { await ctx.close(); }
  }
}

async function ngStaleState(browser, label, ctxOpts, phone) {
  const { ctx, page, errors, arm } = await newPage(browser, ctxOpts);
  try {
    await page.goto(BASE + '/#/analytics?tab=neighbor-graph', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#ngStats *');
    await page.waitForFunction(() => window.__themeRefreshes >= 1);
    await step(label + ': Neighbor graph: after an error line over a drawn graph, a theme-refresh draws the graph again', async () => {
      await press(page, phone, tabSel('areas'));
      await page.waitForSelector(AREAS_DRAWN);
      await dropCache(page);
      const h = arm('neighbor-graph');
      await press(page, phone, tabSel('neighbor-graph'));
      await h.arrived;
      h.release('fail');
      await h.done;
      await page.waitForFunction(() => /neighbor graph could not be loaded/.test(document.getElementById('analyticsContent').textContent));
      await page.evaluate(() => window.dispatchEvent(new CustomEvent('theme-refresh')));
      // The graph is asked for again and drawn; with the old state kept, the
      // theme-refresh restarted it against the missing canvas and the error
      // line stayed.
      await page.waitForFunction(() => !!document.querySelector('#ngStats *') && !/neighbor graph could not be loaded/.test(document.getElementById('analyticsContent').textContent), null, { timeout: 8000 });
      assert.deepEqual(errors, []);
    });
  } finally { await ctx.close(); }
}

async function subpathListener(browser, label, ctxOpts, phone) {
  const { ctx, page, errors } = await newPage(browser, ctxOpts);
  try {
    await page.goto(BASE + '/#/analytics?tab=areas', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector(AREAS_DRAWN);
    const cdp = await ctx.newCDPSession(page);
    const clicks = async () => {
      const { result } = await cdp.send('Runtime.evaluate', { expression: 'document.getElementById("analyticsContent")' });
      const { listeners } = await cdp.send('DOMDebugger.getEventListeners', { objectId: result.objectId });
      return listeners.filter((l) => l.type === 'click').length;
    };
    const base = await clicks();
    await step(label + ': Subpaths: one click listener however often it loads, and a tap on a route opens its detail', async () => {
      const counts = [];
      for (let i = 0; i < 4; i++) {
        await dropCache(page);
        await press(page, phone, tabSel('subpaths'));
        await page.waitForSelector('#subpathList tr[data-hops]');
        counts.push(await clicks());
        await press(page, phone, tabSel('areas'));
        await page.waitForSelector(AREAS_DRAWN);
      }
      assert.deepEqual(counts, [base + 1, base + 1, base + 1, base + 1], 'click listeners on #analyticsContent after each load (before any: ' + base + ')');
      await dropCache(page);
      await press(page, phone, tabSel('subpaths'));
      await page.waitForSelector('#subpathList tr[data-hops]');
      let detailRequests = 0;
      page.on('request', (r) => { if (/\/api\/analytics\/subpath-detail/.test(r.url())) detailRequests++; });
      await press(page, phone, '#subpathList tr[data-hops]');
      await page.waitForSelector('#subpathList tr.subpath-selected');
      await page.waitForFunction(() => !document.getElementById('subpathDetail').classList.contains('collapsed'));
      await page.waitForTimeout(300);
      assert.equal(detailRequests, 1, 'detail requests for one tap');
      assert.deepEqual(errors, []);
    });
  } finally { await ctx.close(); }
}

(async () => {
  console.log('#1918 a late answer never draws over the tab or page the reader moved to (' + BASE + ')');
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined, args: ['--no-sandbox'] });
  try {
    for (const [label, opts, phone] of VIEWS) {
      await checks(browser, label, opts, phone);
      await ngStaleState(browser, label, opts, phone);
      await subpathListener(browser, label, opts, phone);
    }
  } finally { await browser.close(); }
  console.log(passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
