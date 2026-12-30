#!/usr/bin/env node
/**
 * E2E (#1045, #1522): Analytics → Scopes → Hygiene shows "Messages by Hash
 * Size and Scope" for 24 h, 7 days and 30 days: 1-, 2- and 3-byte rows, each
 * with an "– of these, no scope" row whose share is of that size's messages.
 *
 * Runs against BASE_URL (a local server; never prod).
 *   1. Real server: the deep link #/analytics?tab=scopes&sub=hygiene shows
 *      the section, and its "All messages" totals equal what
 *      GET /api/analytics/message-hash-scope answers (or the building note
 *      while the first build runs).
 *   2. A fixed answer in the server's shape (answered in the browser), at
 *      1280x800 and 375x560 (touch), light and dark: the three window
 *      columns, the coverage note of a window the database does not fully
 *      hold, the three sizes with their "of these" rows and shares ("—" for
 *      a size with no messages), the screen-reader label, an unknown hash
 *      size as its own row, the direct-routed note, no sideways page scroll,
 *      the table inside its box, no page errors. At 375x560 the page is
 *      reached from a cold start on Home with real taps.
 *   3. An answer from an older server without the 2/3-byte fields: no
 *      2/3-byte rows (rather than zeros).
 *   4. #1522 review F1/F2: analytics.js wraps every .analytics-table in a
 *      min-width: 480px scroll box one frame after the tab renders. Both
 *      orders are forced: the answer first (frames held until the table
 *      exists) and the frame first (the answer held back). In each, at
 *      375x560 and 360x640 the table's own scroll container does not scroll
 *      sideways and a size label takes at most two lines; at 1280x800 the
 *      table keeps its natural width.
 *
 * #1764: the table sits in the closed "All numbers" fold under the headline
 * numbers and bars (test-issue-1764-hygiene-view-e2e.js). Each step that
 * measures the table opens the fold first, with a real tap on a phone.
 *
 * Optional SCREENSHOT_DIR writes one screenshot per viewport and theme.
 */
'use strict';

const assert = require('assert/strict');
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');
const { tapWhenSettled } = require('./tests/e2e-tap');

const BASE = process.env.BASE_URL || 'http://localhost:3000';
const SHOTS = process.env.SCREENSHOT_DIR || '';
const HASH = '/#/analytics?tab=scopes&sub=hygiene';
const API = '/api/analytics/message-hash-scope';

const NEW_FIELDS = ['twoByte', 'threeByte', 'twoByteNoScope', 'threeByteNoScope'];
const counts = (o) => Object.assign({ total: 0, oneByte: 0, noScope: 0, both: 0, unknownHashSize: 0, unknownScope: 0,
  twoByte: 0, threeByte: 0, twoByteNoScope: 0, threeByteNoScope: 0 }, o);
// In every window and kind: 1-byte + 2-byte + 3-byte + unknown = total, and
// the three "of these, no scope" counts add up to noScope.
const wide = {
  channel: counts({ total: 4100, oneByte: 2000, noScope: 3000, both: 1500, unknownHashSize: 3, twoByte: 2097, twoByteNoScope: 1500 }),
  direct: counts({ total: 900, oneByte: 400, noScope: 600, both: 300, twoByte: 500, twoByteNoScope: 300 }),
  all: counts({ total: 5000, oneByte: 2400, noScope: 3600, both: 1800, unknownHashSize: 3, twoByte: 2597, twoByteNoScope: 1800 }),
};
const FIXED = {
  generatedAt: new Date().toISOString(), ageSeconds: 90, refreshing: false, building: false,
  oldestPacket: new Date(Date.now() - 3.2 * 864e5).toISOString(),
  windows: [
    { window: '24h', days: 1, since: '', coveredDays: 1, complete: true,
      channel: counts({ total: 1200, oneByte: 600, noScope: 900, both: 450, twoByte: 500, twoByteNoScope: 350, threeByte: 100, threeByteNoScope: 100 }),
      direct: counts({ total: 300, oneByte: 120, noScope: 200, both: 90, twoByte: 100, twoByteNoScope: 50, threeByte: 80, threeByteNoScope: 60 }),
      all: counts({ total: 1500, oneByte: 720, noScope: 1100, both: 540, twoByte: 600, twoByteNoScope: 400, threeByte: 180, threeByteNoScope: 160 }),
      directRouted: 77 },
    Object.assign({ window: '7d', days: 7, since: '', coveredDays: 3.2, complete: false, directRouted: 250 }, JSON.parse(JSON.stringify(wide))),
    Object.assign({ window: '30d', days: 30, since: '', coveredDays: 3.2, complete: false, directRouted: 250 }, JSON.parse(JSON.stringify(wide))),
  ],
};
// The same answer from a server older than #1522.
const OLD = JSON.parse(JSON.stringify(FIXED));
OLD.windows.forEach((w) => ['channel', 'direct', 'all'].forEach((k) => NEW_FIELDS.forEach((f) => { delete w[k][f]; })));

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.stack || e)); }
}

async function waitForSection(page) {
  await page.waitForFunction(() => {
    const box = document.getElementById('scopes-message-hash-scope');
    return box && (box.querySelector('table') || box.querySelector('.mhs-building') || box.querySelector('.mhs-error'));
  }, null, { timeout: 30000 });
}

async function checkReal(browser) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.goto(BASE + HASH, { waitUntil: 'domcontentloaded' });
  await waitForSection(page);
  await step('real server: deep link shows the section with the API totals', async () => {
    const api = await page.evaluate(async (u) => (await fetch(u)).json(), API);
    const box = page.locator('#scopes-message-hash-scope');
    assert.match(await box.innerText(), /How messages are sent/);
    assert.ok(await box.isVisible(), 'section visible on the Hygiene view');
    if (api.building) {
      assert.match(await box.innerText(), /Counting messages/);
      return;
    }
    assert.equal(api.windows.length, 3);
    const totals = await page.$$eval('#scopes-message-hash-scope tbody[data-kind="all"] tr[data-row="total"] td .mhs-count',
      (els) => els.map((e) => e.textContent));
    assert.deepEqual(totals, api.windows.map((w) => w.all.total.toLocaleString('en-US')));
    for (const key of ['oneByte', 'twoByte', 'threeByte', 'twoByteNoScope']) {
      const got = await page.$$eval('#scopes-message-hash-scope tbody[data-kind="all"] tr[data-row="' + key + '"] td .mhs-count',
        (els) => els.map((e) => e.textContent));
      assert.deepEqual(got, api.windows.map((w) => w.all[key].toLocaleString('en-US')), key + ' row equals the API');
    }
    assert.deepEqual(errors, []);
  });
  await ctx.close();
}

// order: 'answer-first' holds analytics.js's frame pass (since #1989 the
// callback that gives late tables their ids and resizing; the box is put on in
// the draw) until the Hygiene table has been on the page, unchanged, for
// 800 ms, so the pass sees the final table; the page renders it more than once on a deep link.
// 'frame-first' holds the answer back until that pass is long done. Without
// an order the race runs as it falls.
async function fixedContext(browser, ctxOpts, theme, answer, order) {
  const ctx = await browser.newContext(ctxOpts);
  await ctx.addInitScript((t) => { try { localStorage.setItem('meshcore-theme', t); } catch (_) {} }, theme);
  if (order === 'answer-first') {
    await ctx.addInitScript(() => {
      const raf = window.requestAnimationFrame.bind(window);
      const held = [];
      let quiet = null;
      window.__mhsReleasedAfterTable = 0;
      const release = () => { while (held.length) { window.__mhsReleasedAfterTable++; raf(held.shift()); } };
      new MutationObserver((records) => {
        const box = document.getElementById('scopes-message-hash-scope');
        if (!box || !box.querySelector('table') || !records.some((r) => box.contains(r.target))) return;
        clearTimeout(quiet);
        quiet = setTimeout(release, 800);
      }).observe(document, { childList: true, subtree: true });
      window.requestAnimationFrame = (cb) => {
        if (/assignAnalyticsTableIds/.test(String(cb))) { held.push(cb); return 0; }
        return raf(cb);
      };
    });
  }
  await ctx.route((url) => url.pathname === API, async (route) => {
    if (order === 'frame-first') await new Promise((r) => setTimeout(r, 1500));
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(answer) });
  });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  return { ctx, page, errors };
}

// The table's closest box that scrolls sideways (#1522 review F2): whatever
// wraps it, that is where an overflow would show.
const scrollBox = (page) => page.$eval('#scopes-message-hash-scope table.mhs-table', (t) => {
  let e = t.parentElement;
  while (e && e !== document.body && !/(auto|scroll)/.test(getComputedStyle(e).overflowX)) e = e.parentElement;
  return { cls: e.className, sw: e.scrollWidth, cw: e.clientWidth, table: Math.round(t.getBoundingClientRect().width),
    wrapped: !!t.closest('.analytics-table-scroll') };
});
// The label column stays readable on a phone (#1522 review F2): "Sent with
// 2-byte hash" on at most two lines, so the window columns cannot squeeze it.
const labelFit = (page) => page.$eval('#scopes-message-hash-scope tbody[data-kind="all"] tr[data-row="twoByte"] th', (th) => {
  const cs = getComputedStyle(th);
  const text = th.getBoundingClientRect().height - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom);
  return { width: Math.round(th.getBoundingClientRect().width), lines: Math.round(text / (parseFloat(cs.lineHeight) || 16)) };
});
// #1764: the table is in the closed "All numbers" fold; open it to lay it out.
const FOLD = '#scopes-message-hash-scope .mhs-fold[data-key="all-numbers"]';
async function openTable(page, touch) {
  if (await page.$eval(FOLD, (d) => d.open)) return;
  if (touch) await tapWhenSettled(page, FOLD + ' > summary', { minHeight: 44 });
  else await page.click(FOLD + ' > summary');
  await page.waitForFunction((sel) => document.querySelector(sel).open, FOLD, { timeout: 5000 });
}
const settle = (page) => page.evaluate(() => new Promise((r) => setTimeout(() => requestAnimationFrame(() => requestAnimationFrame(r)), 1200)));

const cells = (page, kind, key, part) => page.$$eval('#scopes-message-hash-scope tbody[data-kind="' + kind + '"] tr[data-row="' + key + '"] td .mhs-' + part,
  (els) => els.map((e) => e.textContent));

async function checkFixed(browser, label, ctxOpts, theme) {
  const { ctx, page, errors } = await fixedContext(browser, ctxOpts, theme, FIXED);
  const width = ctxOpts.viewport.width;
  if (ctxOpts.hasTouch) {
    // #1522: a phone reaches the table from a cold start with real taps.
    await step(label + ': cold start on Home, real taps More → Analytics → Scopes → Hygiene', async () => {
      const tap = (sel, minH) => tapWhenSettled(page, sel, { minHeight: minH });
      await page.goto(BASE + '/#/home', { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('[data-bottom-nav-tab="more"]', { timeout: 15000 });
      await tap('[data-bottom-nav-tab="more"]');
      await tap('[data-bottom-nav-more-route="analytics"]');
      await page.waitForFunction(() => { const b = document.querySelector('.tab-btn[data-tab="scopes"]'); return b && !b.hidden; }, null, { timeout: 15000 });
      await tap('.tab-btn[data-tab="scopes"]', 24);
      await page.waitForSelector('#scopesSubtabs [data-subtab="hygiene"]', { timeout: 15000 });
      await tap('#scopesSubtabs [data-subtab="hygiene"]', 24);
      await waitForSection(page);
      await page.waitForFunction((h) => location.hash === h.slice(1), HASH, { timeout: 10000 });
    });
  } else {
    await page.goto(BASE + HASH, { waitUntil: 'domcontentloaded' });
    await waitForSection(page);
  }
  await step(label + ': All numbers opens the table', async () => openTable(page, !!ctxOpts.hasTouch));

  await step(label + ': columns, honest coverage, unknown row, direct-routed note', async () => {
    const box = page.locator('#scopes-message-hash-scope');
    const heads = await page.$$eval('#scopes-message-hash-scope thead th[data-window]', (els) => els.map((e) => ({
      label: e.firstChild.textContent, note: e.querySelector('.mhs-coverage') ? e.querySelector('.mhs-coverage').textContent : null })));
    assert.deepEqual(heads, [
      { label: '24 h', note: null },
      { label: '7 days', note: 'only 3.2 days of data' },
      { label: '30 days', note: 'only 3.2 days of data' },
    ]);
    const text = await box.textContent();
    assert.match(text, /How messages are sent/);
    assert.match(text, /the share on an "of these, no scope" row under All numbers, is of that hash size's messages/);
    assert.match(text, /Sent with 1-byte hash/);
    assert.match(text, /No scope/);
    assert.match(text, /Hash size unknown/);
    assert.doesNotMatch(text, /Scope unknown/, 'an all-zero unknown row is not shown');
    assert.match(text, /Channel messages/);
    assert.match(text, /Direct messages/);
    assert.match(text, /left out \(250 in 30 days\)/);
    const share = await page.$eval('#scopes-message-hash-scope tbody[data-kind="all"] tr[data-row="oneByte"] td .mhs-share', (e) => e.textContent);
    assert.equal(share, '48.0%');
  });

  await step(label + ': three hash sizes, each with an "of these, no scope" row as a share of that size', async () => {
    const order = await page.$$eval('#scopes-message-hash-scope tbody[data-kind="all"] tr[data-row]', (els) => els.map((e) => e.dataset.row));
    assert.deepEqual(order, ['total', 'oneByte', 'both', 'twoByte', 'twoByteNoScope', 'threeByte', 'threeByteNoScope', 'noScope', 'unknownHashSize']);
    assert.deepEqual(await cells(page, 'all', 'twoByte', 'share'), ['40.0%', '51.9%', '51.9%'], 'a size is a share of all messages');
    assert.deepEqual(await cells(page, 'all', 'both', 'share'), ['75.0%', '75.0%', '75.0%'], '540 of 720 and 1,800 of 2,400 one-byte messages');
    assert.deepEqual(await cells(page, 'all', 'twoByteNoScope', 'share'), ['66.7%', '69.3%', '69.3%'], '400 of 600, 1,800 of 2,597 two-byte messages');
    assert.deepEqual(await cells(page, 'all', 'threeByteNoScope', 'share'), ['88.9%', '—', '—'], 'no 3-byte messages: "—", never 0% or NaN');
    assert.deepEqual(await cells(page, 'all', 'threeByteNoScope', 'count'), ['160', '0', '0']);
    assert.deepEqual(await cells(page, 'all', 'threeByte', 'share'), ['12.0%', '0.0%', '0.0%']);
    // A screen reader reads the full label; the short one is hidden from it.
    const sr = await page.$eval('#scopes-message-hash-scope tbody[data-kind="all"] tr[data-row="twoByteNoScope"] th', (th) => ({
      scope: th.getAttribute('scope'), hidden: th.querySelector('[aria-hidden="true"]').textContent,
      srText: th.querySelector('.sr-only').textContent, srVisible: th.querySelector('.sr-only').getBoundingClientRect().width > 1,
      indent: parseFloat(getComputedStyle(th).paddingLeft) > parseFloat(getComputedStyle(th.closest('tbody').querySelector('tr[data-row="twoByte"] th')).paddingLeft) }));
    assert.deepEqual(sr, { scope: 'row', hidden: '– of these, no scope (% of 2-byte)', srText: 'Of the 2-byte messages, no scope; share of the 2-byte messages', srVisible: false, indent: true });
    const name = await page.locator('#scopes-message-hash-scope tbody[data-kind="all"] tr[data-row="twoByteNoScope"] th').evaluate((th) => th.innerText);
    assert.match(name, /of these, no scope \(% of 2-byte\)/, 'the short label, with what its share is of, is what a sighted reader sees');
    assert.doesNotMatch(await page.locator('#scopes-message-hash-scope').textContent(), /\bBoth\b/, 'the Both row is replaced');
    if (SHOTS) {
      fs.mkdirSync(SHOTS, { recursive: true });
      await page.locator('#scopes-message-hash-scope').scrollIntoViewIfNeeded();
      await page.screenshot({ path: path.join(SHOTS, '1045-' + label.replace(/\W+/g, '-') + '.png'), fullPage: false });
    }
  });

  await step(label + ': no sideways page scroll, table fits its box, no page errors', async () => {
    const sw = await page.evaluate(() => document.documentElement.scrollWidth);
    assert.ok(sw <= width + 1, 'page scrollWidth ' + sw + ' > ' + width);
    const wrap = await page.$eval('#scopes-message-hash-scope .mhs-table-wrap', (e) => {
      const r = e.getBoundingClientRect();
      return { right: r.right, left: r.left };
    });
    assert.ok(wrap.left >= 0 && wrap.right <= width + 1, 'table box ' + JSON.stringify(wrap) + ' inside ' + width);
    // #1522: the eight size rows are readable without scrolling the table sideways either.
    await settle(page);
    const fit = await scrollBox(page);
    assert.ok(fit.sw <= fit.cw + 1, 'the table scrolls sideways in its box: ' + JSON.stringify(fit));
    if (width < 480) {
      const lab = await labelFit(page);
      assert.ok(lab.lines <= 2, 'the size label wraps onto more than two lines: ' + JSON.stringify(lab));
    }
    assert.deepEqual(errors, []);
  });
  await ctx.close();
}

// #1522: an older server's answer, without the 2/3-byte fields, shows no
// 2/3-byte rows rather than zeros; the 1-byte "of these" row stays.
async function checkOld(browser) {
  const { ctx, page, errors } = await fixedContext(browser, { viewport: { width: 1280, height: 800 } }, 'light', OLD);
  await page.goto(BASE + HASH, { waitUntil: 'domcontentloaded' });
  await waitForSection(page);
  await step('older answer: no 2/3-byte rows, the 1-byte "of these" row as a share of the 1-byte messages', async () => {
    const order = await page.$$eval('#scopes-message-hash-scope tbody[data-kind="all"] tr[data-row]', (els) => els.map((e) => e.dataset.row));
    assert.deepEqual(order, ['total', 'oneByte', 'both', 'noScope', 'unknownHashSize']);
    // #1764: the line under the title names 2- and 3-byte hashes, so it is left out; no row or bar shows one.
    const text = await page.$eval('#scopes-message-hash-scope', (b) => b.textContent.replace(b.querySelector('.mhs-lead').textContent, ''));
    assert.doesNotMatch(text, /[23]-byte/);
    // #1764 review F7: one short line says why the other sizes are missing.
    assert.equal(await page.$eval('#scopes-message-hash-scope .mhs-bars .mhs-sizes-missing', (e) => e.textContent),
      'This server does not report counts for hash sizes of 2 and 3 bytes.');
    assert.deepEqual(await cells(page, 'all', 'both', 'share'), ['75.0%', '75.0%', '75.0%']);
    assert.deepEqual(errors, []);
  });
  await ctx.close();
}

// #1522 review F1/F2: the fit holds whichever of the answer and analytics.js's
// frame pass comes first.
async function checkOrder(browser, label, viewport, order) {
  const opts = viewport.width < 480 ? { viewport, hasTouch: true, isMobile: true, deviceScaleFactor: 2 } : { viewport };
  const { ctx, page, errors } = await fixedContext(browser, opts, 'light', FIXED, order);
  await page.goto(BASE + HASH, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#scopes-message-hash-scope table.mhs-table', { state: 'attached', timeout: 30000 });
  if (order === 'answer-first') await page.waitForFunction(() => window.__mhsReleasedAfterTable > 0, null, { timeout: 15000 });
  await openTable(page, viewport.width < 480);
  await settle(page);
  await step(label + ' ' + order + ': the table fits its own scroll box', async () => {
    if (order === 'answer-first') {
      const released = await page.evaluate(() => window.__mhsReleasedAfterTable);
      assert.ok(released > 0, 'the frame pass ran after the final table existed (' + released + ' passes released)');
    }
    const fit = await scrollBox(page);
    const sw = await page.evaluate(() => document.documentElement.scrollWidth);
    assert.ok(sw <= viewport.width + 1, 'page scrollWidth ' + sw + ' > ' + viewport.width);
    assert.equal(fit.wrapped, false, 'not inside the #206 min-width wrapper: ' + JSON.stringify(fit));
    assert.ok(fit.sw <= fit.cw + 1, 'the table scrolls sideways in its box: ' + JSON.stringify(fit));
    if (viewport.width < 480) {
      const lab = await labelFit(page);
      assert.ok(lab.lines <= 2, 'the size label wraps onto more than two lines: ' + JSON.stringify(lab));
    }
    if (viewport.width >= 480) assert.ok(fit.table < 800, 'the table keeps its natural width at ' + viewport.width + ': ' + JSON.stringify(fit));
    assert.deepEqual(errors, []);
  });
  await ctx.close();
}

async function main() {
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
  try {
    await checkReal(browser);
    await checkOld(browser);
    for (const theme of ['light', 'dark']) {
      await checkFixed(browser, '1280x800 ' + theme, { viewport: { width: 1280, height: 800 } }, theme);
      await checkFixed(browser, '375x560 ' + theme, { viewport: { width: 375, height: 560 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 }, theme);
    }
    for (const order of ['answer-first', 'frame-first']) {
      await checkOrder(browser, '375x560', { width: 375, height: 560 }, order);
      await checkOrder(browser, '360x640', { width: 360, height: 640 }, order);
      await checkOrder(browser, '1280x800', { width: 1280, height: 800 }, order);
    }
  } finally {
    await browser.close();
  }
  console.log('\n#1045 message hash/scope E2E: ' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
