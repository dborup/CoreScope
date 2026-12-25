/**
 * E2E: no Analytics tab scrolls the document sideways on a phone.
 *
 * Found in the review of #1180 (finding 7). At 375x560 and 360x640
 * (touch, mobile viewport) three tabs were wider than the screen:
 *   - Overview:  .dumbbell-axis — the "0% 50% 100%" labels could not
 *                shrink, so the fixed 180 px values column ran past the edge.
 *   - Channels:  .timeline-legend — one unwrapped flex row of channel names.
 *   - Distance:  the 800 px "Average Distance Over Time" sparkline and two
 *                wide .data-table tables.
 * With a mobile viewport Chromium widens the layout viewport to the content,
 * so innerWidth grows with the overflow; the check therefore compares
 * document.documentElement.scrollWidth with the configured viewport width.
 *
 * The walk taps every visible tab button and asserts scrollWidth <= width.
 * It also checks that the three offenders were rendered (so the pass is not
 * vacuous), that the dumbbell stays readable on the phone (each track at
 * least 150 px, values on a line under the track) and that desktop
 * (1280x800) keeps the 80px / 1fr / 180px dumbbell grid.
 *
 * On a freshly started server the distance index is built lazily (202
 * building, #1011) and rf/topology/channels warm up (503, #1659); the page
 * then shows a retry state. The suite first waits until those endpoints
 * answer with data (tests/e2e-api-ready.js), so it does not depend on an
 * earlier suite having warmed the server (#1694 review F1).
 *
 * Usage:
 *   BASE_URL=http://localhost:13581 node test-analytics-phone-overflow-e2e.js
 */
'use strict';
const { chromium } = require('playwright');
const { waitForAnalytics } = require('./tests/e2e-api-ready');

const BASE = process.env.BASE_URL || 'http://localhost:13581';
let failures = 0;
function assert(c, m) { if (!c) { failures++; console.log('  ❌ ' + m); } else console.log('  ✅ ' + m); }

async function settleTab(page) {
  await page.waitForFunction(() => {
    const el = document.getElementById('analyticsContent');
    return el && !/Loading/.test(el.textContent || '');
  }, null, { timeout: 15000 }).catch(() => {});
  await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {});
  await page.waitForTimeout(400);
}

async function walk(browser, width, height, theme) {
  console.log(`\n--- ${width}x${height} ${theme}, touch ---`);
  const ctx = await browser.newContext({
    viewport: { width, height }, isMobile: true, hasTouch: true, deviceScaleFactor: 2, colorScheme: theme,
  });
  await ctx.addInitScript((t) => { try { localStorage.setItem('meshcore-theme', t); } catch (e) { /* no storage */ } }, theme);
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.goto(BASE + '/#/analytics', { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.analytics-tabs .tab-btn', { timeout: 20000 });
  await settleTab(page);
  const tabs = await page.$$eval('.analytics-tabs .tab-btn', (bs) => bs.filter((b) => !b.hidden).map((b) => b.dataset.tab));
  assert(tabs.length >= 20, `${tabs.length} visible Analytics tabs`);
  const seen = {};
  for (const tab of tabs) {
    await page.tap(`.analytics-tabs .tab-btn[data-tab="${tab}"]`);
    await settleTab(page);
    const r = await page.evaluate((W) => ({
      over: document.documentElement.scrollWidth - W,
      dumbbell: !!document.querySelector('#analyticsContent .dumbbell-axis'),
      legend: !!document.querySelector('#analyticsContent .timeline-legend'),
      distSpark: !!document.querySelector('#analyticsContent .analytics-section > svg[aria-label^="Sparkline"]'),
      distTables: document.querySelectorAll('#analyticsContent .analytics-section .data-table').length,
      // Dumbbell rows: track width and where the values sit relative to it.
      rows: [...document.querySelectorAll('#analyticsContent .dumbbell-row')].map((row) => {
        const t = row.querySelector('.dumbbell-track').getBoundingClientRect();
        const v = row.querySelector('.dumbbell-values').getBoundingClientRect();
        return { track: Math.round(t.width), under: v.top >= t.bottom - 0.5 && Math.abs(v.left - t.left) < 1 };
      }),
    }), width);
    seen[tab] = r;
    assert(r.over <= 0, `${tab}: no horizontal document scroll (scrollWidth - ${width} = ${r.over})`);
  }
  assert(seen.overview && seen.overview.dumbbell, 'overview rendered the relay-airtime dumbbell axis');
  const rows = (seen.overview && seen.overview.rows) || [];
  assert(rows.length > 0 && rows.every((r) => r.track >= 150),
    `every dumbbell track is at least 150 px wide (${rows.map((r) => r.track).join(',')})`);
  assert(rows.length > 0 && rows.every((r) => r.under), 'dumbbell values sit on their own line under the track');
  assert(seen.channels && seen.channels.legend, 'channels rendered the timeline legend');
  assert(seen.distance && seen.distance.distSpark && seen.distance.distTables >= 2,
    'distance rendered the distance-over-time sparkline and its tables');
  const theme0 = await page.evaluate(() => document.documentElement.dataset.theme);
  assert(theme0 === theme, `page ran in ${theme} theme (${theme0})`);
  assert(errors.length === 0, 'no page errors ' + errors.join(' | '));
  await ctx.close();
}

async function desktop(browser) {
  console.log('\n--- 1280x800 desktop ---');
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await ctx.newPage();
  await page.goto(BASE + '/#/analytics?tab=overview', { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#analyticsContent .dumbbell-axis', { timeout: 20000 });
  const cols = await page.evaluate(() => [...document.querySelectorAll('#analyticsContent .dumbbell-row, #analyticsContent .dumbbell-axis')]
    .map((e) => { const cs = getComputedStyle(e); return cs.display + ' ' + cs.gridTemplateColumns + ' ' + cs.columnGap; }));
  assert(cols.length >= 2, `${cols.length} dumbbell grids`);
  assert(cols.every((c) => /^grid 80px \d+(\.\d+)?px 180px 10px$/.test(c)), 'desktop dumbbell grid stays 80px | 1fr | 180px, gap 10px: ' + cols[0]);
  await ctx.close();
}

(async () => {
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
  console.log(`\n=== Analytics phone overflow (#1180 finding 7) against ${BASE} ===`);
  await waitForAnalytics(BASE);
  await walk(browser, 375, 560, 'light');
  await walk(browser, 360, 640, 'dark');
  await desktop(browser);
  await browser.close();
  console.log(failures ? `\n${failures} failure(s)` : '\nall passed');
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
