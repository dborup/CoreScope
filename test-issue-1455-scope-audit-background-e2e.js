#!/usr/bin/env node
/**
 * E2E (#1455): the Declarations view of Scope Audit while the server builds
 * the report in the background.
 *
 * Runs against BASE_URL (a local server; never prod). /api/scope-audit is
 * answered in the browser in the server's shape (a 202 "building" answer,
 * then a finished report), so the timing is deterministic; everything else
 * is the real server.
 *
 * At 1280x800 and at 375x560 (touch):
 *   1. While the first report is built the page says so in plain words,
 *      suggests the 1h window, shows no rows and no "no declarations" text.
 *   2. Without a click, the page asks again (bypassing the client cache) and
 *      shows the finished report with when it was built and how old it was.
 *   3. A report whose last refresh failed keeps its rows and says it is the
 *      last finished report, with its age.
 *   4. The page does not scroll sideways. No page errors.
 *
 * Optional SCREENSHOT_DIR writes screenshots per viewport.
 */
'use strict';

const assert = require('assert/strict');
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');

const BASE = process.env.BASE_URL || 'http://localhost:3000';
const SHOTS = process.env.SCREENSHOT_DIR || '';
const HASH = '/#/analytics?tab=scopes&sub=audit&swin=24h';
const BUILT = '2026-12-22T09:30:00Z';
const REPORT = {
  window: '24h', generatedAt: BUILT, since: '2026-12-21T09:30:00Z', minEvidenceTransmissions: 2, ambiguousHops: 0,
  summary: { total: 1, notObserved: 0, insufficientEvidence: 0, undeclaredObserved: 0, wildcardContradiction: 0, incomplete: 0, staleDeclarations: 0 },
  rows: [{ publicKey: 'e1455' + '0'.repeat(59), name: 'E2E relay 1455', role: 'repeater', configuredScope: 'dk', configuredScopeAt: BUILT,
    declaredScopes: ['dk'], allowsUnscoped: false, declarationAgeSeconds: 120, staleDeclaration: false,
    observedScopes: [{ name: 'dk', count: 6 }], unscopedObserved: 0, unknownScopeObserved: 0, ambiguousHops: 0, forwarded: 6,
    notObserved: [], insufficientEvidence: [], undeclaredObserved: [], wildcardContradiction: false, incompleteEvidence: false, status: 'consistent' }],
  ageSeconds: 42, refreshing: false,
};
const BUILDING = { window: '24h', status: 'building', startedAt: BUILT, elapsedSeconds: 3, retryAfterSeconds: 5 };

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.stack || e)); }
}

// answer(msSinceFirstRequest) picks the response. Time-based, so a report
// that appears only after BUILD_MS can only have come from the page's own poll
// (the analytics tab may load the view twice at start).
const BUILD_MS = 4000;
async function open(browser, ctxOpts, answer) {
  const ctx = await browser.newContext(ctxOpts);
  const seen = [];
  let first = 0;
  await ctx.route((url) => url.pathname === '/api/scope-audit', (route) => {
    if (!first) first = Date.now();
    const next = answer(Date.now() - first);
    seen.push(Date.now() - first);
    route.fulfill({ status: next.status, contentType: 'application/json', body: JSON.stringify(next.body) });
  });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.goto(BASE + HASH, { waitUntil: 'domcontentloaded' });
  return { ctx, page, errors, seen };
}

async function noSidewaysScroll(page, width) {
  const sw = await page.evaluate(() => document.documentElement.scrollWidth);
  assert.ok(sw <= width + 1, 'page scrollWidth ' + sw + ' > ' + width);
}

async function check(browser, label, ctxOpts) {
  const width = ctxOpts.viewport.width;
  const shot = async (page, name) => {
    if (!SHOTS) return;
    fs.mkdirSync(SHOTS, { recursive: true });
    await page.screenshot({ path: path.join(SHOTS, '1455-' + label.replace(/\W+/g, '-') + '-' + name + '.png') });
  };
  {
    const { ctx, page, errors, seen } = await open(browser, ctxOpts, (ms) => ms < BUILD_MS ? { status: 202, body: BUILDING } : { status: 200, body: REPORT });
    await step(label + ': building message, no rows, 1h hint', async () => {
      await page.waitForFunction(() => /being built in the background/.test((document.getElementById('scope-audit-message') || {}).textContent || ''), null, { timeout: 20000 });
      const msg = page.locator('#scope-audit-message');
      await msg.scrollIntoViewIfNeeded();
      assert.ok(await msg.isVisible());
      const text = await msg.innerText();
      assert.match(text, /The 24h report is being built in the background \(started 3 s ago\)/);
      assert.match(text, /the 1h window is faster/);
      assert.doesNotMatch(text, /unknown declaration/);
      assert.equal(await page.locator('#scope-audit-rows tr').count(), 0);
      assert.equal(await page.locator('#scope-audit-summary').innerText(), '');
      await noSidewaysScroll(page, width);
      await shot(page, 'building');
    });
    await step(label + ': asks again by itself and shows the report with its age', async () => {
      await page.waitForFunction(() => document.querySelectorAll('#scope-audit-rows tr').length === 1, null, { timeout: 15000 });
      const late = seen.filter((ms) => ms >= BUILD_MS);
      assert.ok(late.length >= 1, 'no request after the build finished: ' + seen.join(','));
      const pop = await page.locator('#scope-audit-population').innerText();
      assert.match(pop, /Report built at 2026-12-22 09:30 UTC, 42 s old when loaded\./);
      assert.match(await page.locator('#scope-audit-summary').innerText(), /1 confirmed declarations/);
      await noSidewaysScroll(page, width);
      assert.deepEqual(errors, []);
      await shot(page, 'report');
    });
    await ctx.close();
  }
  {
    const stale = Object.assign({}, REPORT, { ageSeconds: 5400, refreshError: 'context deadline exceeded' });
    const { ctx, page, errors } = await open(browser, ctxOpts, () => ({ status: 200, body: stale }));
    await step(label + ': failed refresh keeps the report and says how old it is', async () => {
      await page.waitForFunction(() => document.querySelectorAll('#scope-audit-rows tr').length === 1, null, { timeout: 20000 });
      const pop = page.locator('#scope-audit-population');
      await pop.scrollIntoViewIfNeeded();
      const text = await pop.innerText();
      assert.match(text, /1 h 30 min old when loaded/);
      assert.match(text, /The last refresh failed \(context deadline exceeded\); this is the last finished report\./);
      await noSidewaysScroll(page, width);
      assert.deepEqual(errors, []);
      await shot(page, 'failed-refresh');
    });
    await ctx.close();
  }
}

async function main() {
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
  try {
    await check(browser, '1280x800', { viewport: { width: 1280, height: 800 } });
    await check(browser, '375x560', { viewport: { width: 375, height: 560 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 });
  } finally {
    await browser.close();
  }
  console.log('\n#1455 scope audit background E2E: ' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
