#!/usr/bin/env node
/**
 * E2E (#1469): the Transport view of Scope Audit while the server builds the
 * scan in the background, shown the same way as the Declarations view (#1455).
 *
 * Runs against BASE_URL (a local server; never prod). /api/scope-audit/transport
 * is answered in the browser in the server's shape (202 "queued", then 202
 * "building", then a finished scan), so the timing is deterministic;
 * everything else is the real server.
 *
 * At 1280x800 and at 375x560 (touch):
 *   1. While no build could start yet the page says it waits for a free build
 *      slot, suggests the 1h window, and shows no rows and no "nobody
 *      forwarded" text.
 *   2. Without a click, the page asks again and says the scan is being built.
 *   3. It asks again and shows the finished scan with its population and when
 *      it was built and how old it was; the poll keeps window, scope and region.
 *   4. A scan whose last refresh failed keeps its rows and says it is the last
 *      finished report, with its age.
 *   5. The page does not scroll sideways. No page errors.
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
const HASH = '/#/analytics?tab=scopes&sub=audit&swin=24h&sav=transport&scope=dk';
const BUILT = '2026-12-22T09:30:00Z';
const SCAN = {
  window: '24h', generatedAt: BUILT, since: '2026-12-21T09:30:00Z', scope: 'dk', region: [], minForwarded: 5,
  coverage: { oldestObservation: '2026-12-01T00:00:00Z', complete: true },
  population: { transmissions: 6, observations: 9, scopeTransmissions: 6, ambiguousHops: 0, legacyObservations: 0, regionObservers: null },
  summary: { total: 1, carrier: 1, ambiguous: 0, incomplete: 0, lowEvidence: 0, noScopeTraffic: 0, notSeenCarrying: 0, neverQueried: 1, declared: 0 },
  scopes: [{ name: 'dk', count: 6 }], scopesTruncated: false, truncated: false,
  rows: [{ publicKey: 'e1469' + '0'.repeat(59), name: 'E2E relay 1469', role: 'repeater', declaration: null, forwarded: 6, carrier: 6, nonCarrier: 0,
    unscoped: 0, unknownScope: 0, observedScopes: [{ name: 'dk', count: 6 }], observedScopesTruncated: false, ambiguousHops: 0, ambiguousScopeHops: 0,
    legacyObservations: 0, evidence: 'carrier' }],
  ageSeconds: 42, refreshing: false,
};
const QUEUED = { window: '24h', status: 'queued', elapsedSeconds: 0, retryAfterSeconds: 5 };
const BUILDING = { window: '24h', status: 'building', startedAt: BUILT, elapsedSeconds: 3, retryAfterSeconds: 5 };

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.stack || e)); }
}

// answer(msSinceFirstRequest) picks the response. Time-based, so an answer
// that appears only after QUEUED_MS or BUILD_MS can only have come from the
// page's own poll (the analytics tab may load the view twice at start).
const QUEUED_MS = 4000;
const BUILD_MS = 8000;
async function open(browser, ctxOpts, answer) {
  const ctx = await browser.newContext(ctxOpts);
  const seen = [];
  let first = 0;
  await ctx.route((url) => url.pathname === '/api/scope-audit/transport', (route) => {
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
    await page.screenshot({ path: path.join(SHOTS, '1469-' + label.replace(/\W+/g, '-') + '-' + name + '.png') });
  };
  const messageMatches = (page, re) => page.waitForFunction((src) => new RegExp(src).test((document.getElementById('scope-audit-message') || {}).textContent || ''), re.source, { timeout: 20000 });
  {
    const urls = [];
    const { ctx, page, errors, seen } = await open(browser, ctxOpts, (ms) => ms < QUEUED_MS ? { status: 202, body: QUEUED } : ms < BUILD_MS ? { status: 202, body: BUILDING } : { status: 200, body: SCAN });
    page.on('request', (req) => { if (req.url().includes('/api/scope-audit/transport')) urls.push(new URL(req.url()).search); });
    await step(label + ': queued message, no rows, 1h hint', async () => {
      await messageMatches(page, /waits for a free build slot/);
      const msg = page.locator('#scope-audit-message');
      await msg.scrollIntoViewIfNeeded();
      assert.ok(await msg.isVisible());
      const text = await msg.innerText();
      assert.match(text, /The 24h report waits for a free build slot/);
      assert.match(text, /the 1h window is faster/);
      assert.doesNotMatch(text, /No repeater was seen forwarding/);
      assert.equal(await page.locator('#scope-audit-rows tr').count(), 0);
      assert.equal(await page.locator('#scope-audit-summary').innerText(), '');
      await noSidewaysScroll(page, width);
      await shot(page, 'queued');
    });
    await step(label + ': asks again by itself and says the scan is being built', async () => {
      await messageMatches(page, /being built in the background/);
      assert.match(await page.locator('#scope-audit-message').innerText(), /The 24h report is being built in the background \(started 3 s ago\)/);
      assert.equal(await page.locator('#scope-audit-rows tr').count(), 0);
      await noSidewaysScroll(page, width);
      await shot(page, 'building');
    });
    await step(label + ': asks again and shows the scan with its population and age', async () => {
      await page.waitForFunction(() => document.querySelectorAll('#scope-audit-rows tr').length === 1, null, { timeout: 15000 });
      assert.ok(seen.filter((ms) => ms >= BUILD_MS).length >= 1, 'no request after the build finished: ' + seen.join(','));
      assert.ok(urls.length >= 3 && urls.every((u) => /window=24h/.test(u) && /scope=dk/.test(u)), 'polls keep window and scope: ' + urls.join(' '));
      const pop = await page.locator('#scope-audit-population').innerText();
      assert.match(pop, /Population: 6 flood transmissions, 9 observations from all observers/);
      assert.match(pop, /Report built at 2026-12-22 09:30 UTC, 42 s old when loaded\./);
      assert.match(await page.locator('#scope-audit-summary').innerText(), /1 repeaters seen forwarding/);
      assert.match(await page.locator('#scope-audit-rows').innerText(), /E2E relay 1469/);
      await noSidewaysScroll(page, width);
      assert.deepEqual(errors, []);
      await shot(page, 'scan');
    });
    await ctx.close();
  }
  {
    const stale = Object.assign({}, SCAN, { ageSeconds: 5400, refreshError: 'context deadline exceeded' });
    const { ctx, page, errors } = await open(browser, ctxOpts, () => ({ status: 200, body: stale }));
    await step(label + ': failed refresh keeps the scan and says how old it is', async () => {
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
  console.log('\n#1469 scope transport background E2E: ' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
