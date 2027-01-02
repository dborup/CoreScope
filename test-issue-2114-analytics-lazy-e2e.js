/** #2114 part 2: Analytics fetches its heavy parts when their tab opens.
 * Against the local server, at 1280x800 and 375x560 (touch, real taps):
 * a first visit to Overview asks for the topology summary (?view=summary)
 * and neither the whole topology nor the hash collisions, and its numbers
 * equal those of the whole topology answer; a tap on Topology then asks for
 * the whole answer once and draws the reach rings; a link to Hash
 * Collisions fetches the collisions with the first load and draws them.
 * No page errors, no sideways scroll. External requests are blocked.
 */
'use strict';
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const BASE = process.env.BASE_URL || 'http://localhost:3000';
assert(['localhost', '127.0.0.1', '[::1]'].includes(new URL(BASE).hostname), 'local server required');

async function getJSON(url) {
  // The unfiltered answers are recomputer snapshots: 503 while they warm up.
  for (let i = 0; i < 60; i++) {
    const r = await fetch(BASE + url);
    if (r.status === 200) return r.json();
    if (r.status !== 503) throw new Error(url + ': ' + r.status);
    await new Promise(res => setTimeout(res, 1000));
  }
  throw new Error(url + ': still warming up after 60 s');
}

(async () => {
  let passed = 0;
  const step = async (name, fn) => { await fn(); passed++; console.log('  ✅ ' + name); };

  const full = await getJSON('/api/analytics/topology?reach=shown');
  const summary = await getJSON('/api/analytics/topology?view=summary');
  await step('API: the summary is the whole answer\'s four Overview values', async () => {
    assert.deepEqual(Object.keys(summary).sort(), ['avgHops', 'hopDistribution', 'maxHops', 'uniqueNodes']);
    for (const k of Object.keys(summary)) assert.deepEqual(summary[k], full[k], k);
  });

  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'] });
  try {
    for (const vp of [{ width: 1280, height: 800 }, { width: 375, height: 560 }]) {
      const mobile = vp.width <= 640;
      const open = async () => {
        const ctx = await browser.newContext({ viewport: vp, hasTouch: mobile, isMobile: mobile });
        await ctx.route(/^https?:\/\/(?!localhost|127\.0\.0\.1|\[::1\])/i, route => route.abort());
        const page = await ctx.newPage();
        const errors = [], urls = [];
        page.on('pageerror', e => errors.push(e.message));
        page.on('request', req => {
          const u = new URL(req.url());
          if (/^\/api\/analytics\/(topology|hash-collisions)$/.test(u.pathname)) urls.push(u.pathname + u.search);
        });
        return { ctx, page, errors, urls };
      };
      const sideways = page => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);

      await step(`${vp.width}x${vp.height}: Overview asks for the summary only; Topology then for the whole answer`, async () => {
        const { ctx, page, errors, urls } = await open();
        await page.goto(BASE + '/#/analytics', { waitUntil: 'domcontentloaded' });
        await page.locator('#analyticsContent .stat-value').first().waitFor({ timeout: 60000 });
        await page.waitForLoadState('networkidle');
        assert.deepEqual(urls, ['/api/analytics/topology?view=summary'], 'Overview requests: ' + urls.join(', '));
        const text = await page.locator('#analyticsContent').innerText();
        assert(text.includes(String(full.uniqueNodes)), 'Overview shows uniqueNodes ' + full.uniqueNodes);
        assert(text.includes('max ' + full.maxHops), 'Overview shows max ' + full.maxHops);
        assert(await sideways(page) <= 1, 'Overview scrolls sideways');
        const btn = page.locator('#analyticsTabs .tab-btn[data-tab="topology"]');
        await btn.scrollIntoViewIfNeeded();
        if (mobile) await btn.tap(); else await btn.click();
        await page.locator('#reachContent .reach-ring').first().waitFor({ timeout: 60000 });
        assert.deepEqual(urls, ['/api/analytics/topology?view=summary', '/api/analytics/topology?reach=shown'], 'requests: ' + urls.join(', '));
        assert(await sideways(page) <= 1, 'Topology scrolls sideways');
        if (process.env.SCREENSHOT_DIR) await page.screenshot({ path: `${process.env.SCREENSHOT_DIR}/2114-topology-${vp.width}x${vp.height}.png` });
        assert.deepEqual(errors, [], 'page errors');
        await ctx.close();
      });

      await step(`${vp.width}x${vp.height}: a link to Hash Collisions loads them with the first load`, async () => {
        const { ctx, page, errors, urls } = await open();
        await page.goto(BASE + '/#/analytics?tab=collisions', { waitUntil: 'domcontentloaded' });
        await page.waitForFunction(() => /ollision/.test((document.getElementById('analyticsContent') || {}).textContent || '') &&
          !/Loading analytics/.test(document.getElementById('analyticsContent').textContent), null, { timeout: 60000 });
        await page.waitForLoadState('networkidle');
        assert.deepEqual(urls.filter(u => u.startsWith('/api/analytics/hash-collisions')), ['/api/analytics/hash-collisions'], 'requests: ' + urls.join(', '));
        assert(!urls.includes('/api/analytics/topology?reach=shown'), 'whole topology fetched for Hash Collisions');
        assert(await sideways(page) <= 1, 'Hash Collisions scrolls sideways');
        if (process.env.SCREENSHOT_DIR) await page.screenshot({ path: `${process.env.SCREENSHOT_DIR}/2114-collisions-${vp.width}x${vp.height}.png` });
        assert.deepEqual(errors, [], 'page errors');
        await ctx.close();
      });
    }
  } finally {
    await browser.close();
  }
  console.log(`\n${passed} passed`);
})().catch(e => { console.error('  ❌ ' + (e && e.stack || e)); process.exit(1); });
