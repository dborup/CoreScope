/**
 * E2E: a theme-refresh on the Nodes page never rewrites the address of a
 * navigation that is already under way.
 *
 * The nodes page re-selects its open node on theme-refresh (a 300 ms timer
 * in app.js after every theme change, page load included), and selecting
 * writes #/nodes?node=<key> (#/nodes/<key> before #1033 E). When that timer ran after a navigation had put its
 * new hash in place but before its hashchange, the router read the
 * rewritten hash and opened the old node's full page instead of the page
 * asked for (#315's suite: a 10 s click timeout on the next list's row, 2
 * of 72 CI runs, 2026-12-02/03).
 *
 *   1. theme-refresh with the pane open re-renders it; the hash keeps
 *      naming the node;
 *   2. theme-refresh landing between a navigation's commit and its
 *      hashchange (forced through the Navigation API's currententrychange,
 *      which fires inside the commit) leaves the address on the page asked
 *      for, and that page is shown.
 *
 * Usage:  BASE_URL=http://localhost:13581 node test-nodes-theme-refresh-hash-e2e.js
 */
'use strict';
const { chromium } = require('playwright');
require('./tests/e2e-offsite-stub').installOffsiteStub(); // map tiles never come from the internet (#1575)

const BASE = process.env.BASE_URL || 'http://localhost:13581';

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + e.message); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }

(async () => {
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
  console.log(`\n=== Nodes theme-refresh vs. navigation against ${BASE} ===\n`);

  // A desktop width, so a row click opens the side pane (not a full page or
  // the slide-over).
  const ctx = await browser.newContext({ viewport: { width: 1360, height: 900 } });
  await ctx.addInitScript(() => {
    window.__themeRefreshes = 0;
    window.addEventListener('theme-refresh', () => { window.__themeRefreshes++; });
  });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  page.setDefaultTimeout(10000);
  // The first, cold load gets more time: CI serves an instrumented frontend,
  // and the first page load plus the first /api/nodes can take longer than
  // the 10 s default there.
  const COLD_MS = 30000;

  try {
    await page.goto(`${BASE}/#/nodes`, { waitUntil: 'load', timeout: COLD_MS });
    await page.waitForFunction(() => document.querySelectorAll('#nodesBody tr[data-key]').length >= 2,
      null, { timeout: COLD_MS });
    // The page load's own theme-refresh first, so the cases below are the
    // only ones in flight.
    await page.waitForFunction(() => window.__themeRefreshes >= 1, null, { timeout: 5000 }).catch(() => {});
    await page.waitForTimeout(400);
    const [a, b] = await page.evaluate(() => Array.from(document.querySelectorAll('#nodesBody tr[data-key]'))
      .slice(0, 2).map((r) => r.getAttribute('data-key')));
    await page.click(`#nodesBody tr[data-key="${a}"]`);
    await page.waitForSelector('#nodesRight .node-detail');
    // #1033 E: the pane's address is the list's, with node=<key>.
    const paneHash = '#/nodes?node=' + encodeURIComponent(a);
    assert(await page.evaluate(() => location.hash) === paneHash, 'hash after the click');

    await step('a theme-refresh with the pane open re-renders it and keeps its address', async () => {
      await page.evaluate(() => {
        document.querySelector('#nodesRight .node-detail').setAttribute('data-e2e-old', '1');
        window.dispatchEvent(new CustomEvent('theme-refresh'));
      });
      await page.waitForSelector('#nodesRight .node-detail:not([data-e2e-old])');
      const hash = await page.evaluate(() => location.hash);
      assert(hash === paneHash, 'hash: ' + hash);
    });

    await step('a theme-refresh between a navigation\'s commit and its hashchange does not redirect it', async () => {
      const target = '#/nodes?search=' + b.slice(0, 8);
      await page.evaluate(() => {
        const once = () => {
          window.navigation.removeEventListener('currententrychange', once);
          window.dispatchEvent(new CustomEvent('theme-refresh'));
        };
        window.navigation.addEventListener('currententrychange', once);
      });
      await page.goto(`${BASE}/${target}`, { waitUntil: 'load' });
      await page.waitForSelector(`#nodesBody tr[data-key="${b}"]`, { timeout: 5000 }).catch(() => {});
      const st = await page.evaluate(() => ({
        hash: location.hash, full: !!document.getElementById('nodeFullBody'),
        rows: document.querySelectorAll('#nodesBody tr[data-key]').length,
      }));
      assert(st.hash === target, 'hash: ' + st.hash + ' (asked for ' + target + ')');
      assert(!st.full && st.rows >= 1, 'page shown: ' + JSON.stringify(st));
    });

    await step('no runtime errors', async () => {
      assert(errors.length === 0, errors.join(' | '));
    });
  } finally {
    await ctx.close();
    await browser.close();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
