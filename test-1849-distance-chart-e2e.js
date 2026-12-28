/**
 * E2E (#1849 point 1): the Distance tab's "Average Distance Over Time"
 * chart fits its box at every width.
 *
 * The chart was drawn with an inline width of 800 px. A rule for screens up
 * to 640 px capped it (#1180 F7), so between 641 px and roughly 850 px it
 * ran past the edge: at 768x1024 the document was 824 px wide. The chart is
 * now as wide as its card at every width.
 *
 * For 375x560 (touch), 768x1024 and 1280x800, light and dark, from a cold
 * start on Home, the Analytics route and a real click or tap on the
 * Distance tab button:
 *   - the document and the page's own scroller do not scroll sideways;
 *   - the chart is as wide as its card's content box and 120 px high;
 *   - after a resize to another width the chart follows its card, and
 *     nothing scrolls sideways at the new width.
 *
 * Usage: BASE_URL=http://localhost:13581 node test-1849-distance-chart-e2e.js
 */
'use strict';
const { chromium } = require('playwright');
const { waitForAnalytics } = require('./tests/e2e-api-ready');

const BASE = process.env.BASE_URL || 'http://localhost:13581';
const CHART = '#analyticsContent .analytics-section > svg[aria-label^="Sparkline"]';
let failures = 0;
function assert(c, m) { if (!c) { failures++; console.log('  ❌ ' + m); } else console.log('  ✅ ' + m); }

// The page's sideways overflow and the chart's size against its card. W is
// the configured viewport width: with a mobile viewport Chromium widens
// innerWidth to the content, so innerWidth cannot be the yardstick.
function measure(page, W) {
  return page.evaluate(({ W, sel }) => {
    const svg = document.querySelector(sel);
    const card = svg && svg.parentElement;
    let scroller = document.querySelector('.analytics-page');
    while (scroller && scroller !== document.body) {
      const oy = getComputedStyle(scroller).overflowY;
      if (oy === 'auto' || oy === 'scroll') break;
      scroller = scroller.parentElement;
    }
    const out = {
      docOver: document.documentElement.scrollWidth - W,
      scroller: scroller && scroller !== document.body ? (scroller.id || scroller.className) : null,
      scrollerOver: scroller && scroller !== document.body ? scroller.scrollWidth - scroller.clientWidth : 0,
      chart: !!svg,
    };
    if (svg) {
      const cs = getComputedStyle(card);
      const box = card.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
      const r = svg.getBoundingClientRect();
      out.chartW = r.width;
      out.chartH = r.height;
      out.boxW = box;
    }
    return out;
  }, { W, sel: CHART });
}

function check(m, W, label) {
  assert(m.docOver <= 0, `${label}: the document does not scroll sideways (scrollWidth - ${W} = ${m.docOver})`);
  assert(m.scrollerOver <= 0, `${label}: the page's scroller ${m.scroller || '(document)'} does not scroll sideways (${m.scrollerOver})`);
  assert(m.chart, `${label}: the distance-over-time chart is drawn`);
  if (m.chart) {
    assert(Math.abs(m.chartW - m.boxW) <= 1, `${label}: the chart fills its card (${m.chartW.toFixed(1)} of ${m.boxW.toFixed(1)} px)`);
    assert(Math.abs(m.chartH - 120) <= 1, `${label}: the chart is 120 px high (${m.chartH.toFixed(1)})`);
  }
}

async function run(browser, width, height, theme, touch, resizeTo) {
  const label = `${width}x${height} ${theme}${touch ? ' touch' : ''}`;
  console.log(`\n--- ${label} ---`);
  const ctx = await browser.newContext(touch
    ? { viewport: { width, height }, isMobile: true, hasTouch: true, deviceScaleFactor: 2, colorScheme: theme }
    : { viewport: { width, height }, colorScheme: theme });
  await ctx.addInitScript((t) => { try { localStorage.setItem('meshcore-theme', t); } catch (e) { /* no storage */ } }, theme);
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.goto(BASE + '/#/home', { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#app', { timeout: 20000 });
  // Analytics sits in a nav menu whose shape differs per width; the route
  // is the same, so go there by hash and use a real click or tap on the
  // Distance tab button, the part under test.
  await page.evaluate(() => { location.hash = '#/analytics'; });
  const tab = page.locator('.analytics-tabs .tab-btn[data-tab="distance"]');
  await tab.waitFor({ timeout: 20000 });
  if (touch) await tab.tap(); else await tab.click();
  await page.waitForSelector(CHART, { timeout: 20000 });
  await page.waitForTimeout(300);
  assert(/tab=distance/.test(await page.evaluate(() => location.hash)), `${label}: the link names the Distance tab`);
  check(await measure(page, width), width, label);

  if (resizeTo) {
    const before = await measure(page, width);
    await page.setViewportSize({ width: resizeTo, height });
    await page.waitForTimeout(400);
    const after = await measure(page, resizeTo);
    check(after, resizeTo, `${label} → ${resizeTo} px`);
    assert(after.chart && before.chart && Math.abs(after.chartW - before.chartW) >= Math.abs(resizeTo - width) / 2,
      `${label} → ${resizeTo} px: the chart followed the resize (${before.chartW && before.chartW.toFixed(1)} → ${after.chartW && after.chartW.toFixed(1)} px)`);
  }
  const theme0 = await page.evaluate(() => document.documentElement.dataset.theme);
  assert(theme0 === theme, `${label}: page ran in ${theme} theme (${theme0})`);
  assert(errors.length === 0, `${label}: no page errors ${errors.join(' | ')}`);
  await ctx.close();
}

(async () => {
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
  console.log(`\n=== Distance chart fits its box (#1849) against ${BASE} ===`);
  await waitForAnalytics(BASE);
  for (const theme of ['light', 'dark']) {
    await run(browser, 375, 560, theme, true, 360);
    await run(browser, 768, 1024, theme, false, 1280);
    await run(browser, 1280, 800, theme, false, 768);
  }
  await browser.close();
  console.log(failures ? `\n${failures} failure(s)` : '\nall passed');
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
