#!/usr/bin/env node
/**
 * E2E (#1872): an analytics table that is drawn again after the tab's first
 * render stays inside its scroll box, so the page never scrolls sideways.
 *
 * renderTab wraps every .analytics-table in an .analytics-table-scroll box
 * once, one frame after a tab render. A filter, sort, toggle or window
 * click that redraws a table afterwards lost that box, and the table's own
 * width (451 px for Multi-Byte Adopters on the fixture) then set the page
 * width: 480 at 375 and at 360, the figure #1788's "no sideways page scroll"
 * step failed with on CI. The tables now carry the box in their own markup.
 * Since #2052 the Hash Stats table checked here is Nodes by hash size.
 *
 * At 1280x800 (mouse) and 375x560 (touch, real taps):
 * - Hash Stats › Nodes by hash size: the page is no wider than the viewport
 *   and the table sits in its box after load, after a filter tap, after a
 *   sort tap, and during and after a redraw (a theme-refresh, read in the
 *   same task as the redraw, before renderTab's frame). After the sort tap
 *   the header keeps keyboard focus, aria-sort says descending and the rows
 *   are in descending Adverts order; Enter on the focused header flips it
 *   to ascending and keeps the focus.
 * - The other tables that are drawn again with fixture data: Hash Issues'
 *   collision risk (byte-size switch away and back), Clock Health (filter and sort),
 *   Scopes (sections drawn after the tab render, channel filter), Foreign
 *   traffic (Show all) and Wardriving (window switch).
 *
 * Roles (60 s refresh), Areas and My Repeaters have no fixture data or no
 * click that redraws: test-issue-1872-analytics-scroll-box.js checks their
 * markup.
 *
 * Usage: BASE_URL=http://localhost:13581 node test-issue-1872-analytics-scroll-box-e2e.js
 */
'use strict';

const assert = require('assert/strict');
const { chromium } = require('playwright');
const { tapWhenSettled } = require('./tests/e2e-tap');

const BASE = process.env.BASE_URL || 'http://localhost:13581';

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.stack || e)); }
}

// Every analytics table on the tab that is not inside a scroll box, and the
// page width, read at once.
function readFit(page) {
  return page.evaluate(() => {
    const boxed = (t) => t.parentElement.classList.contains('analytics-table-scroll') || !!t.closest('.table-fluid-wrap');
    const name = (t) => t.id || (t.querySelector('th') ? t.querySelector('th').textContent.trim() : t.className);
    const tables = Array.from(document.querySelectorAll('#analyticsContent table.analytics-table'));
    return { sw: document.documentElement.scrollWidth, count: tables.length, unboxed: tables.filter((t) => !boxed(t)).map(name) };
  });
}

async function assertFit(page, width, label, minTables) {
  const f = await readFit(page);
  assert.ok(f.count >= (minTables || 1), label + ': ' + f.count + ' analytics tables');
  assert.deepEqual(f.unboxed, [], label + ': tables outside a scroll box');
  assert.ok(f.sw <= width + 1, label + ': page scrollWidth ' + f.sw + ' > ' + width);
  return f;
}

async function newPage(browser, ctxOpts) {
  const ctx = await browser.newContext(ctxOpts);
  await ctx.addInitScript(() => {
    try { ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh'].forEach((k) => localStorage.setItem('meshcore-gesture-hints-' + k, 'seen')); } catch (_) {}
    window.addEventListener('theme-refresh', () => { window.__themeRefreshed = true; });
  });
  const page = await ctx.newPage();
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  return { ctx, page, errors };
}

// Open a tab and wait out the first theme-refresh redraw (about 300 ms after
// /api/config/theme), so a later click is not undone by it.
async function openTab(page, tab, readySel) {
  await page.goto(BASE + '/#/analytics?tab=' + tab, { waitUntil: 'load' });
  await page.waitForFunction(() => window.__themeRefreshed, null, { timeout: 8000 }).catch(() => {});
  await page.waitForSelector(readySel, { state: 'attached', timeout: 30000 });
  await page.waitForTimeout(300);
}

const advertsColumn = (page) => page.$$eval('#hashNodesTable tbody:not([hidden]) tr', (trs) => trs.map((tr) => Number(tr.querySelector('td.hash-node-col-adverts').textContent.trim().replace(/[,.\s]/g, ''))));

async function checkView(browser, label, ctxOpts) {
  const { ctx, page, errors } = await newPage(browser, ctxOpts);
  const width = ctxOpts.viewport.width;
  const touch = !!ctxOpts.hasTouch;
  // A real finger tap on touch; a mouse click otherwise. The size of the
  // controls is not what this suite checks.
  const press = (sel) => (touch ? tapWhenSettled(page, sel, { minHeight: 1 }) : page.click(sel));
  try {
    await step(label + ': Hash Stats loaded — page width, node table in its box', async () => {
      await openTab(page, 'hashsizes', '#hashNodesTable tbody tr');
      await assertFit(page, width, 'after load', 2);
    });

    await step(label + ': after a filter tap the node table stays in its box', async () => {
      // The evidence filter with the most rows other than All, so rows are drawn.
      const EV = '[data-hash-filter="ev"]';
      const filter = await page.$$eval(EV + ':not([data-value="all"])', (bs) => bs
        .map((b) => ({ f: b.dataset.value, n: Number((b.textContent.match(/\((\d+)\)/) || [])[1] || 0) }))
        .sort((a, b) => b.n - a.n)[0].f);
      await press(EV + '[data-value="' + filter + '"]');
      await page.waitForFunction(([sel, f]) => document.querySelector(sel + '[data-value="' + f + '"]').classList.contains('active'), [EV, filter]);
      await page.waitForSelector('#hashNodesTable tbody tr');
      await assertFit(page, width, 'after a filter tap', 2);
      await press(EV + '[data-value="all"]');
      await page.waitForFunction((sel) => document.querySelector(sel + '[data-value="all"]').classList.contains('active'), EV);
    });

    await step(label + ': after a sort tap — box, focus on the header, descending Adverts; Enter flips it and keeps the focus', async () => {
      const th = '#hashNodesTable th[data-hash-sort="adverts"]';
      await press(th);
      await page.waitForFunction((s) => document.querySelector(s).getAttribute('aria-sort') === 'descending', th);
      await assertFit(page, width, 'after a sort tap', 2);
      const desc = await advertsColumn(page);
      assert.deepEqual(desc, desc.slice().sort((a, b) => b - a), 'Adverts after the sort tap');
      assert.equal(await page.evaluate((s) => document.activeElement === document.querySelector(s), th), true, 'focus after the sort tap');
      await page.keyboard.press('Enter');
      await page.waitForFunction((s) => document.querySelector(s).getAttribute('aria-sort') === 'ascending', th);
      const asc = await advertsColumn(page);
      assert.deepEqual(asc, asc.slice().sort((a, b) => a - b), 'Adverts after Enter');
      assert.equal(await page.evaluate((s) => document.activeElement === document.querySelector(s), th), true, 'focus after Enter');
      await assertFit(page, width, 'after Enter on the header', 2);
    });

    await step(label + ': during and after a redraw (theme-refresh) the page keeps its width', async () => {
      // Read in the same task as the redraw: renderTab's frame has not run.
      const during = await page.evaluate(() => {
        window.dispatchEvent(new CustomEvent('theme-refresh'));
        const t = document.getElementById('hashNodesTable');
        return { sw: document.documentElement.scrollWidth, boxed: !!(t && t.parentElement.classList.contains('analytics-table-scroll')) };
      });
      assert.equal(during.boxed, true, 'node table in its box during the redraw');
      assert.ok(during.sw <= width + 1, 'page scrollWidth during the redraw ' + during.sw + ' > ' + width);
      await page.waitForTimeout(300);
      await assertFit(page, width, 'after the redraw', 2);
    });

    await step(label + ': Hash Issues — collision risk table in its box after a byte-size switch', async () => {
      await openTab(page, 'collisions', '.collision-risk-table');
      await assertFit(page, width, 'collisions loaded');
      // Only 1-byte prefixes collide in the fixture: away and back redraws it.
      await press('.hash-byte-btn[data-bytes="2"]');
      await page.waitForFunction(() => /bytes=2/.test(location.hash));
      await press('.hash-byte-btn[data-bytes="1"]');
      await page.waitForFunction(() => /bytes=1/.test(location.hash));
      await page.waitForSelector('.collision-risk-table');
      await assertFit(page, width, 'after a byte-size switch back to 1');
    });

    await step(label + ': Clock Health — table in its box after a filter and a sort tap', async () => {
      await openTab(page, 'clock-health', '#clock-health-table tbody tr');
      await assertFit(page, width, 'clock health loaded');
      await press('.clock-filter-btn[data-filter="all"]');
      await page.waitForSelector('#clock-health-table');
      await assertFit(page, width, 'after a filter tap');
      await press('#clock-health-table [data-sort-col="skew"]');
      await page.waitForSelector('#clock-health-table');
      await assertFit(page, width, 'after a sort tap');
    });

    await step(label + ': Scopes — section tables in their box after load and after a channel filter', async () => {
      await openTab(page, 'scopes', '[data-adopt-filter]');
      await page.waitForFunction(() => document.querySelectorAll('#analyticsContent table.analytics-table').length >= 4);
      await assertFit(page, width, 'scopes loaded', 4);
      // The section is a collapsed <details>: open it as a reader would.
      await press('#scopes-channel-adoption summary');
      await page.waitForFunction(() => document.querySelector('#scopes-channel-adoption details').open);
      await press('[data-adopt-filter="encrypted"]');
      await page.waitForFunction(() => { const b = document.querySelector('[data-adopt-filter="encrypted"]'); return b && b.classList.contains('active'); });
      await assertFit(page, width, 'after a channel filter tap', 4);
    });

    await step(label + ': Foreign traffic — table in its box after Show all', async () => {
      await openTab(page, 'foreign-traffic', '[data-ft-toggle]');
      await assertFit(page, width, 'foreign traffic loaded');
      await press('[data-ft-toggle]');
      await page.waitForFunction(() => /Show fewer/.test((document.querySelector('[data-ft-toggle]') || {}).textContent || ''));
      await assertFit(page, width, 'after Show all');
    });

    await step(label + ': Wardriving — tables in their box after a window switch', async () => {
      await openTab(page, 'wardriving', '[data-wdwin]');
      await page.waitForFunction(() => document.querySelectorAll('#analyticsContent table.analytics-table').length >= 4);
      await assertFit(page, width, 'wardriving loaded', 4);
      const win = await page.$eval('[data-wdwin]:not(.active)', (b) => b.dataset.wdwin);
      await press('[data-wdwin="' + win + '"]');
      await page.waitForFunction((w) => { const b = document.querySelector('[data-wdwin="' + w + '"]'); return b && b.classList.contains('active'); }, win);
      await page.waitForFunction(() => document.querySelectorAll('#analyticsContent table.analytics-table').length >= 1);
      await assertFit(page, width, 'after a window switch');
    });

    await step(label + ': no page errors', async () => {
      assert.deepEqual(errors, []);
    });
  } finally {
    await ctx.close();
  }
}

(async () => {
  const requireChromium = process.env.CHROMIUM_REQUIRE === '1';
  let browser;
  try {
    browser = await chromium.launch({
      headless: true,
      executablePath: process.env.CHROMIUM_PATH || undefined,
      args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
    });
  } catch (err) {
    if (requireChromium) {
      console.error('test-issue-1872-analytics-scroll-box-e2e.js: FAIL — Chromium required but unavailable: ' + err.message);
      process.exit(1);
    }
    console.log('test-issue-1872-analytics-scroll-box-e2e.js: SKIP (Chromium unavailable: ' + err.message.split('\n')[0] + ')');
    process.exit(0);
  }

  console.log('\n=== #1872 analytics tables keep their scroll box E2E against ' + BASE + ' ===');
  try {
    await checkView(browser, '1280x800', { viewport: { width: 1280, height: 800 } });
    await checkView(browser, '375x560', { viewport: { width: 375, height: 560 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 });
  } finally {
    await browser.close();
  }

  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})();
