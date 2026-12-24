/**
 * E2E (#1033 item 7): distances default to km.
 *
 * Before #1033 the "auto" unit picked miles for en-US and en-GB browsers,
 * the Distance histogram labels stayed in km whatever the unit, and the
 * Live follow summary hard-coded " km". Now km is the default for every
 * locale and a saved "miles" choice still gives miles everywhere.
 *
 * Data: /api/analytics/distance is stubbed with round numbers (a 16.0934 km
 * bin width is exactly 10 mi), and the follow card uses the shared #880
 * stubs (tests/live-follow-e2e-stubs.js) on real positioned fixture nodes.
 *
 * Covered, each at 1280x800 (mouse) and 375x560 (touch, isMobile), from a
 * cold start in an en-US or en-GB browser:
 *   - no saved unit: Distance stat cards, column headers and histogram
 *     heading say km, the histogram labels are the km values, and the Live
 *     follow summary's longest hop is in km;
 *   - a saved "miles" choice (cs-theme-overrides.distanceUnit = 'mi', as
 *     the customizer stores it): the same places say mi, the histogram
 *     labels are converted, and the follow summary is in mi;
 *   - no page errors, no sideways scroll on the phone.
 *
 * Usage: BASE_URL=http://localhost:13581 node test-issue-1033-distance-km-e2e.js
 */
'use strict';
const { chromium } = require('playwright');
require('./tests/e2e-offsite-stub').installOffsiteStub(); // map tiles never come from the internet (#1575)

const BASE = process.env.BASE_URL || 'http://localhost:3000';
const { createFollowStubs, HASH } = require('./tests/live-follow-e2e-stubs');

let passed = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log('  ✅ ' + name); }
  catch (err) { failed++; console.log('  ❌ ' + name + ': ' + (err && err.stack || err)); }
}
function assert(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }

const BIN = 16.0934; // km; exactly 10 mi
const DISTANCE = {
  summary: { totalHops: 42, totalPaths: 7, avgDist: 16.0934, maxDist: 48.2802 },
  catStats: { 'R↔R': { count: 42, avg: 16.0934, median: 16.0934, min: 1.60934, max: 48.2802 } },
  distHistogram: { bins: [0, 1, 2].map((i) => ({ x: +(i * BIN).toFixed(4), w: BIN, count: 3 + i })), min: 0, max: 3 * BIN },
  distOverTime: [],
  topHops: [{ fromName: 'Hop From', toName: 'Hop To', dist: 48.2802, type: 'R↔R', obsCount: 1 }],
  topPaths: [],
};

const VIEWPORTS = [
  { label: '1280x800', locale: 'en-GB', opts: { viewport: { width: 1280, height: 800 } } },
  { label: '375x560', locale: 'en-US', opts: { viewport: { width: 375, height: 560 }, isMobile: true, hasTouch: true } },
];

let browser;
const stubs = createFollowStubs(BASE);

async function newPage(vp, savedUnit) {
  const ctx = await browser.newContext(Object.assign({ locale: vp.locale }, vp.opts));
  const page = await ctx.newPage();
  page.__errors = [];
  page.on('pageerror', (e) => page.__errors.push(String(e && e.stack || e)));
  if (savedUnit) {
    // The customizer's saved pick; the theme pipeline mirrors it to
    // meshcore-distance-unit, which getDistanceUnit() reads.
    await page.addInitScript((u) => {
      if (!localStorage.getItem('cs-theme-overrides')) localStorage.setItem('cs-theme-overrides', JSON.stringify({ distanceUnit: u }));
    }, savedUnit);
  }
  await stubs.installRoutes(page);
  await page.route('**/api/analytics/distance**', (route) => route.fulfill({
    status: 200, contentType: 'application/json', body: JSON.stringify(DISTANCE),
  }));
  return page;
}

async function distanceTab(page) {
  await page.goto(`${BASE}/#/analytics?tab=distance`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => /Hop Distance Distribution/.test(document.body.textContent), null, { timeout: 20000 });
  return page.evaluate(() => {
    const section = Array.from(document.querySelectorAll('.analytics-section'))
      .find((s) => /Hop Distance Distribution/.test(s.querySelector('h3') && s.querySelector('h3').textContent));
    return {
      lang: navigator.language,
      stats: Array.from(document.querySelectorAll('.stat-card .stat-value')).map((e) => e.textContent.trim()),
      headers: Array.from(document.querySelectorAll('.data-table th')).map((e) => e.textContent.trim()),
      histHeading: section.querySelector('h3').textContent.trim(),
      histLabels: Array.from(section.querySelectorAll('svg text[font-size="9"]')).map((e) => e.textContent.trim()),
      overflow: document.documentElement.scrollWidth - window.innerWidth,
    };
  });
}

async function followLongest(page) {
  await page.goto(`${BASE}/#/live?follow=${HASH}`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.live-follow-card .lf-summary:not([hidden]) .lf-rows', { timeout: 25000 });
  return page.evaluate(() => {
    for (const dt of document.querySelectorAll('.live-follow-card .lf-rows dt')) {
      if (dt.textContent === 'Longest single hop') return dt.nextElementSibling.textContent;
    }
    return null;
  });
}

(async () => {
  browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
  console.log(`\n=== #1033 distances default to km E2E against ${BASE} ===`);
  await stubs.pickNodes();

  for (const vp of VIEWPORTS) {
    await test(`${vp.label} ${vp.locale}: cold start shows km in the Distance tab, histogram and follow summary`, async () => {
      const page = await newPage(vp);
      const d = await distanceTab(page);
      assert(d.lang === vp.locale, 'browser locale ' + d.lang);
      assert(d.stats.includes('16.1 km') && d.stats.includes('48.3 km'), 'stat cards ' + JSON.stringify(d.stats));
      assert(d.headers.includes('Avg (km)') && d.headers.includes('Distance (km)'), 'headers ' + JSON.stringify(d.headers));
      assert(!d.stats.concat(d.headers).some((t) => /\bmi\b/.test(t)), 'no miles: ' + JSON.stringify(d));
      assert(d.histHeading === 'Hop Distance Distribution (km)', 'histogram heading ' + d.histHeading);
      assert(JSON.stringify(d.histLabels) === '["0.0","16.1","32.2"]', 'histogram labels ' + JSON.stringify(d.histLabels));
      if (vp.opts.isMobile) assert(d.overflow <= 0, 'sideways scroll ' + d.overflow);
      const longest = await followLongest(page);
      assert(/^\d+(\.\d) km \(.+ → .+\)|^\d+ m \(.+ → .+\)/.test(longest), 'follow longest hop ' + longest);
      assert(page.__errors.length === 0, 'page errors: ' + page.__errors[0]);
      await page.context().close();
    });

    await test(`${vp.label} ${vp.locale}: a saved "miles" choice still shows miles`, async () => {
      const page = await newPage(vp, 'mi');
      const d = await distanceTab(page);
      assert(await page.evaluate(() => localStorage.getItem('meshcore-distance-unit')) === 'mi', 'saved pick mirrored');
      assert(d.stats.includes('10.0 mi') && d.stats.includes('30.0 mi'), 'stat cards ' + JSON.stringify(d.stats));
      assert(d.headers.includes('Avg (mi)') && d.headers.includes('Distance (mi)'), 'headers ' + JSON.stringify(d.headers));
      assert(d.histHeading === 'Hop Distance Distribution (mi)', 'histogram heading ' + d.histHeading);
      assert(JSON.stringify(d.histLabels) === '["0.0","10.0","20.0"]', 'histogram labels ' + JSON.stringify(d.histLabels));
      if (vp.opts.isMobile) assert(d.overflow <= 0, 'sideways scroll ' + d.overflow);
      const longest = await followLongest(page);
      assert(/^\d+(\.\d) mi \(.+ → .+\)|^\d+ ft \(.+ → .+\)/.test(longest), 'follow longest hop ' + longest);
      assert(page.__errors.length === 0, 'page errors: ' + page.__errors[0]);
      await page.context().close();
    });
  }

  await browser.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
