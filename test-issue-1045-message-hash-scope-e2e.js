#!/usr/bin/env node
/**
 * E2E (#1045): Analytics → Scopes → Hygiene shows "Messages Sent With a
 * 1-Byte Hash or Without a Scope" for 24 h, 7 days and 30 days.
 *
 * Runs against BASE_URL (a local server; never prod).
 *   1. Real server: the deep link #/analytics?tab=scopes&sub=hygiene shows
 *      the section, and its "All messages" totals equal what
 *      GET /api/analytics/message-hash-scope answers (or the building note
 *      while the first build runs).
 *   2. A fixed answer in the server's shape (answered in the browser), at
 *      1280x800 and 375x560 (touch), light and dark: the three window
 *      columns, the coverage note of a window the database does not fully
 *      hold, an unknown hash size as its own row, the direct-routed note,
 *      no sideways page scroll, no page errors.
 *
 * Optional SCREENSHOT_DIR writes one screenshot per viewport and theme.
 */
'use strict';

const assert = require('assert/strict');
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');

const BASE = process.env.BASE_URL || 'http://localhost:3000';
const SHOTS = process.env.SCREENSHOT_DIR || '';
const HASH = '/#/analytics?tab=scopes&sub=hygiene';
const API = '/api/analytics/message-hash-scope';

const counts = (o) => Object.assign({ total: 0, oneByte: 0, noScope: 0, both: 0, unknownHashSize: 0, unknownScope: 0 }, o);
const FIXED = {
  generatedAt: new Date().toISOString(), ageSeconds: 90, refreshing: false, building: false,
  oldestPacket: new Date(Date.now() - 3.2 * 864e5).toISOString(),
  windows: [
    { window: '24h', days: 1, since: '', coveredDays: 1, complete: true,
      channel: counts({ total: 1200, oneByte: 600, noScope: 900, both: 450 }), direct: counts({ total: 300, oneByte: 120, noScope: 200, both: 90 }),
      all: counts({ total: 1500, oneByte: 720, noScope: 1100, both: 540 }), directRouted: 77 },
    { window: '7d', days: 7, since: '', coveredDays: 3.2, complete: false,
      channel: counts({ total: 4100, oneByte: 2000, noScope: 3000, both: 1500, unknownHashSize: 3 }), direct: counts({ total: 900, oneByte: 400, noScope: 600, both: 300 }),
      all: counts({ total: 5000, oneByte: 2400, noScope: 3600, both: 1800, unknownHashSize: 3 }), directRouted: 250 },
    { window: '30d', days: 30, since: '', coveredDays: 3.2, complete: false,
      channel: counts({ total: 4100, oneByte: 2000, noScope: 3000, both: 1500, unknownHashSize: 3 }), direct: counts({ total: 900, oneByte: 400, noScope: 600, both: 300 }),
      all: counts({ total: 5000, oneByte: 2400, noScope: 3600, both: 1800, unknownHashSize: 3 }), directRouted: 250 },
  ],
};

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
    assert.match(await box.innerText(), /Messages Sent With a 1-Byte Hash or Without a Scope/);
    assert.ok(await box.isVisible(), 'section visible on the Hygiene view');
    if (api.building) {
      assert.match(await box.innerText(), /Counting messages/);
      return;
    }
    assert.equal(api.windows.length, 3);
    const totals = await page.$$eval('#scopes-message-hash-scope tbody[data-kind="all"] tr[data-row="total"] td .mhs-count',
      (els) => els.map((e) => e.textContent));
    assert.deepEqual(totals, api.windows.map((w) => w.all.total.toLocaleString('en-US')));
    assert.deepEqual(errors, []);
  });
  await ctx.close();
}

async function checkFixed(browser, label, ctxOpts, theme) {
  const ctx = await browser.newContext(ctxOpts);
  await ctx.addInitScript((t) => { try { localStorage.setItem('meshcore-theme', t); } catch (_) {} }, theme);
  await ctx.route((url) => url.pathname === API, (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(FIXED) }));
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.goto(BASE + HASH, { waitUntil: 'domcontentloaded' });
  await waitForSection(page);
  const width = ctxOpts.viewport.width;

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
    assert.match(text, /Sent with 1-byte hash/);
    assert.match(text, /No scope/);
    assert.match(text, /Hash size unknown/);
    assert.doesNotMatch(text, /Scope unknown/, 'an all-zero unknown row is not shown');
    assert.match(text, /Channel messages/);
    assert.match(text, /Direct messages/);
    assert.match(text, /left out \(250 in 30 days\)/);
    const share = await page.$eval('#scopes-message-hash-scope tbody[data-kind="all"] tr[data-row="oneByte"] td .mhs-share', (e) => e.textContent);
    assert.equal(share, '48.0%');
    if (SHOTS) {
      fs.mkdirSync(SHOTS, { recursive: true });
      await box.scrollIntoViewIfNeeded();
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
    for (const theme of ['light', 'dark']) {
      await checkFixed(browser, '1280x800 ' + theme, { viewport: { width: 1280, height: 800 } }, theme);
      await checkFixed(browser, '375x560 ' + theme, { viewport: { width: 375, height: 560 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 }, theme);
    }
  } finally {
    await browser.close();
  }
  console.log('\n#1045 message hash/scope E2E: ' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
