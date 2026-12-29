#!/usr/bin/env node
/* Issue #1829 M2 — Analytics › Areas (DAGI): a kommune's card lists
 * "Seen relay airtime, at least" (GET /api/analytics/dagi-area's
 * relayAirtime, cmd/server/dagi_area_relay_airtime.go).
 *
 * Against the real Go server and its real /api/config/dagi. The fixture has
 * no repeater inside Denmark, so the real list is empty: the real answer's
 * shape is checked (a kommune has the block with an empty list, a
 * postnummer none), and the drawn cases answer the overview request in
 * that shape with 13 synthetic repeaters (the first a real fixture
 * repeater, so its link opens a real node page).
 *
 *  1. 375x560 touch, cold start on #/analytics, real taps only: the tab,
 *     the DAGI sheet, "aar", Aarhus; the card shows the list under the
 *     passed-on list with its heading and the "at least" sentence, ten
 *     rows of 44 px names and "Show all 13 repeaters"; a tap shows all 13,
 *     the tab's redraw of the same area (dagi-settings-changed, a new
 *     overview request) keeps it open with the focus on the button, and a
 *     tap on the first name opens its node page; no sideways scroll.
 *  2. 360x640 touch deep link: the observer marks, the node's own report
 *     beside the seen figure, no rank number, no sideways scroll with a
 *     long name; "Show all" survives the redraw; another kommune starts
 *     folded.
 *  3. 1280x800 deep link: the three column headers, Show all with a click,
 *     the redraw keeps it, and the card's kommune= link still lands on the
 *     card.
 *
 * The tab has no timed refresh; its redraw of a drawn area is render()
 * into the same container, which dagi-settings-changed triggers.
 * Defaults to localhost:13581 — NEVER point at prod (AGENTS.md). CI sets BASE_URL.
 * Run: BASE_URL=http://localhost:13581 node test-issue-1829-relay-airtime-e2e.js
 */
'use strict';
const path = require('path');
const { chromium } = require('playwright');
const { tapWhenSettled } = require('./tests/e2e-tap');

const BASE = process.env.BASE_URL || 'http://localhost:13581';
const SHOTS = process.env.DAGI_SHOTS_DIR || '';

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + e.message); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }

// The list in the server's shape: 13 repeaters from 3 % down, observer
// counts 3, 2, 1 in turn, the second one an observer that reports itself.
function airtime(first) {
  const reps = [];
  for (let i = 0; i < 13; i++) {
    reps.push({ publicKey: i === 0 ? first.public_key : (i + 16).toString(16).repeat(32).slice(0, 64), name: i === 0 ? (first.name || 'repeater') : 'Synthetic relay ' + (i + 1),
      seenAirtimePct: Math.round((3 - i * 0.2) * 1e4) / 1e4, observers: [3, 2, 1][i % 3] });
  }
  reps[1].reportedTxAirtimePct = 4.2;
  reps[1].reportedHours = 23.92;
  reps[4].name = 'A repeater with a very long name that has to wrap on a phone screen';
  return { minPct: 0.5, windowHours: 24, windowTo: new Date().toISOString(), repeaters: reps };
}

(async () => {
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
  console.log(`\n=== #1829 M2 seen relay airtime list against ${BASE} ===\n`);
  const errors = [];

  async function cold(viewport, touch) {
    const ctx = await browser.newContext({ viewport, hasTouch: touch, isMobile: touch });
    await ctx.addInitScript(() => {
      try {
        ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh']
          .forEach((k) => localStorage.setItem('meshcore-gesture-hints-' + k, 'seen'));
      } catch (_) {}
    });
    const page = await ctx.newPage();
    page.setDefaultTimeout(20000);
    page.on('console', (m) => { if (m.type() === 'error' && !/tile|net::ERR|Failed to load resource/i.test(m.text())) errors.push(m.text()); });
    page.on('pageerror', (e) => errors.push(String(e)));
    const areaReqs = [];
    page.on('request', (r) => { if (/\/api\/analytics\/dagi-area\?/.test(r.url())) areaReqs.push(r.url()); });
    // The real overview, with the list put in.
    const fixture = (await (await page.request.get(BASE + '/api/nodes?limit=1&role=repeater')).json()).nodes[0];
    const list = airtime(fixture);
    await ctx.route(/\/api\/analytics\/dagi-area\?/, async (route) => {
      const real = await (await route.fetch()).json();
      route.fulfill({ json: real.relayAirtime ? Object.assign(real, { relayAirtime: list }) : real });
    });
    return { ctx, page, areaReqs, fixture, list };
  }
  async function shot(page, name) { if (SHOTS) await page.screenshot({ path: path.join(SHOTS, name + '.png'), fullPage: false }); }
  const noSideways = (page, w) => page.evaluate((width) => document.documentElement.scrollWidth <= width, w);
  const shown = (page) => page.evaluate(() => Array.from(document.querySelectorAll('#dagiRelayAirtime .analytics-dagi-airtime-row')).filter((r) => r.offsetParent).length);
  const toggleText = (page) => page.evaluate(() => { const b = document.querySelector('.analytics-dagi-airtime-toggle'); return b ? b.textContent + '|' + b.getAttribute('aria-expanded') : ''; });
  // The tab's own redraw of the drawn area: one new overview request.
  async function redraw(page, areaReqs) {
    const before = areaReqs.length;
    await page.evaluate(() => window.dispatchEvent(new Event('dagi-settings-changed')));
    await page.waitForFunction(() => document.querySelector('#dagiRelayAirtime'));
    const until = Date.now() + 10000;
    while (areaReqs.length === before && Date.now() < until) await page.waitForTimeout(50);
    assert(areaReqs.length === before + 1, 'redraw requests: ' + (areaReqs.length - before));
    await page.waitForFunction(() => document.querySelectorAll('#dagiRelayAirtime .analytics-dagi-airtime-row').length === 13);
  }

  await step('the real answer: a kommune has relayAirtime with an empty list, a postnummer none', async () => {
    const ctx = await browser.newContext();
    const k = await (await ctx.request.get(BASE + '/api/analytics/dagi-area?kommune=0751')).json();
    assert(k.relayAirtime && k.relayAirtime.minPct === 0.5 && k.relayAirtime.windowHours === 24 && Array.isArray(k.relayAirtime.repeaters),
      'kommune relayAirtime ' + JSON.stringify(k.relayAirtime));
    const p = await (await ctx.request.get(BASE + '/api/analytics/dagi-area?postnr=8000')).json();
    assert(!('relayAirtime' in p), 'postnummer has relayAirtime');
    await ctx.close();
  });

  await step('375x560, cold start, real taps: pick Aarhus, Show all, the redraw keeps it, a name opens the node', async () => {
    const { ctx, page, areaReqs, fixture } = await cold({ width: 375, height: 560 }, true);
    await page.goto(BASE + '/#/analytics', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.tab-btn[data-tab="dagi-areas"]:not([hidden])', { state: 'attached' });
    await tapWhenSettled(page, '.tab-btn[data-tab="dagi-areas"]', { minHeight: 24 });
    await page.waitForSelector('[data-testid="dagi-areas-tab"]', { state: 'visible' });
    await page.waitForSelector('#analyticsDagiFilter .dagi-trigger', { state: 'visible' });
    await tapWhenSettled(page, '#analyticsDagiFilter .dagi-trigger');
    await page.waitForSelector('.dagi-panel', { state: 'visible' });
    await tapWhenSettled(page, '.dagi-search');
    await page.keyboard.type('aar', { delay: 30 });
    await page.waitForFunction(() => Array.from(document.querySelectorAll('.dagi-option')).some((o) => o.offsetParent && o.textContent === 'Aarhus'));
    const aarhus = await page.evaluateHandle(() => Array.from(document.querySelectorAll('.dagi-option')).find((o) => o.offsetParent && o.textContent === 'Aarhus'));
    await aarhus.evaluate((o) => o.setAttribute('data-e2e', 'aarhus'));
    await tapWhenSettled(page, '[data-e2e="aarhus"]');
    await page.waitForFunction(() => /kommune=0751/.test(location.hash));
    await page.waitForSelector('#dagiRelayAirtime', { state: 'visible' });
    const head = await page.evaluate(() => {
      const s = document.querySelector('#dagiRelayAirtime');
      return { title: s.querySelector('.analytics-dagi-airtime-title').textContent, note: s.querySelector('.analytics-dagi-airtime-note').textContent,
        inPanel: !!s.closest('.analytics-dagi-panel'), afterBusiest: !!document.querySelector('.analytics-dagi-busiest') &&
          (document.querySelector('.analytics-dagi-busiest').compareDocumentPosition(s) & Node.DOCUMENT_POSITION_FOLLOWING) > 0 };
    });
    assert(head.title === 'Seen relay airtime, at least' && /only what reaches an observer is counted/.test(head.note) && head.inPanel && head.afterBusiest,
      'heading ' + JSON.stringify(head));
    assert(await shown(page) === 10, 'rows shown ' + await shown(page));
    assert(await toggleText(page) === 'Show all 13 repeaters|false', 'toggle ' + await toggleText(page));
    const nameH = await page.evaluate(() => Array.from(document.querySelectorAll('#dagiRelayAirtime .analytics-dagi-airtime-name')).filter((a) => a.offsetParent).map((a) => a.getBoundingClientRect().height));
    assert(nameH.every((h) => h >= 44), 'name rows under 44 px: ' + nameH.join());
    assert(await noSideways(page, 375), 'sideways scroll with the list');
    await shot(page, 'phone-375-1-list');
    await tapWhenSettled(page, '.analytics-dagi-airtime-toggle', { minHeight: 44 });
    await page.waitForFunction(() => document.querySelector('.analytics-dagi-airtime-toggle').getAttribute('aria-expanded') === 'true');
    assert(await shown(page) === 13, 'after Show all ' + await shown(page));
    assert(await toggleText(page) === 'Show fewer|true', 'toggle ' + await toggleText(page));
    assert(await noSideways(page, 375), 'sideways scroll with all rows');
    await redraw(page, areaReqs);
    assert(await shown(page) === 13, 'after the redraw ' + await shown(page));
    assert(await toggleText(page) === 'Show fewer|true', 'toggle after the redraw ' + await toggleText(page));
    assert(await page.evaluate(() => document.activeElement === document.querySelector('.analytics-dagi-airtime-toggle')), 'the focus left the toggle');
    await shot(page, 'phone-375-2-all');
    await page.evaluate(() => document.querySelector('#dagiRelayAirtime').scrollIntoView({ block: 'start' }));
    await tapWhenSettled(page, '#dagiRelayAirtime .analytics-dagi-airtime-name', { minHeight: 44 });
    await page.waitForFunction((pk) => location.hash.indexOf('#/nodes/' + encodeURIComponent(pk)) === 0, fixture.public_key);
    await ctx.close();
  });

  await step('360x640 deep link: marks, the node\'s own report, no rank, no sideways scroll; Show all survives the redraw, another kommune folds', async () => {
    const { ctx, page, areaReqs } = await cold({ width: 360, height: 640 }, true);
    await page.goto(BASE + '/#/analytics?tab=dagi-areas&kommune=0751', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#dagiRelayAirtime', { state: 'visible' });
    const rows = await page.evaluate(() => Array.from(document.querySelectorAll('#dagiRelayAirtime .analytics-dagi-airtime-row')).slice(0, 3).map((tr) => ({
      pct: tr.querySelector('.analytics-dagi-airtime-pct').textContent, min: tr.querySelector('.analytics-dagi-airtime-min').textContent,
      obs: tr.querySelector('.analytics-dagi-airtime-obs').textContent, mark: (tr.querySelector('.analytics-dagi-airtime-mark') || {}).textContent || '',
      reported: (tr.querySelector('.analytics-dagi-airtime-reported') || {}).textContent || '' })));
    assert(rows[0].pct === '≥3.0%' && rows[0].min === '43.2 min/day' && rows[0].obs === '3' && rows[0].mark === '' && rows[0].reported === '', 'row 1 ' + JSON.stringify(rows[0]));
    assert(rows[1].mark === 'seen by two observers' && rows[1].reported === 'Reported by the node: 4.2% of the last 24 h, all it sends, not only relaying', 'row 2 ' + JSON.stringify(rows[1]));
    assert(rows[2].mark === 'mostly seen by one observer', 'row 3 ' + JSON.stringify(rows[2]));
    const text = await page.evaluate(() => document.querySelector('#dagiRelayAirtime').textContent);
    assert(!/busiest|winner|crown|\btop\b/i.test(text), 'ranking words: ' + text);
    assert(await page.evaluate(() => !document.querySelector('#dagiRelayAirtime ol, #dagiRelayAirtime .analytics-dagi-busiest-rank')), 'a rank in the list');
    await page.evaluate(() => document.querySelector('#dagiRelayAirtime').scrollIntoView({ block: 'start' }));
    assert(await noSideways(page, 360), 'sideways scroll');
    const fit = await page.evaluate(() => document.querySelector('.analytics-dagi-airtime-table').getBoundingClientRect().right);
    assert(fit <= 360, 'table right edge ' + fit);
    await shot(page, 'phone-360-1-list');
    await tapWhenSettled(page, '.analytics-dagi-airtime-toggle', { minHeight: 44 });
    await page.waitForFunction(() => document.querySelector('.analytics-dagi-airtime-toggle').getAttribute('aria-expanded') === 'true');
    await redraw(page, areaReqs);
    assert(await shown(page) === 13 && await toggleText(page) === 'Show fewer|true', 'after the redraw ' + await shown(page) + ' ' + await toggleText(page));
    assert(await noSideways(page, 360), 'sideways scroll with all rows');
    // Another kommune (a pick through the filter's hash) starts folded.
    await page.evaluate(() => { location.hash = '#/analytics?tab=dagi-areas&kommune=0101'; });
    await page.waitForFunction(() => /København/.test((document.querySelector('.analytics-dagi-title') || {}).textContent || ''));
    await page.waitForFunction(() => document.querySelectorAll('#dagiRelayAirtime .analytics-dagi-airtime-row').length === 13);
    assert(await shown(page) === 10 && await toggleText(page) === 'Show all 13 repeaters|false', 'another kommune ' + await shown(page) + ' ' + await toggleText(page));
    await ctx.close();
  });

  await step('1280x800 deep link: columns, Show all, the redraw keeps it, the kommune link lands on the card', async () => {
    const { ctx, page, areaReqs } = await cold({ width: 1280, height: 800 }, false);
    await page.goto(BASE + '/#/analytics?tab=dagi-areas&kommune=0751', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#dagiRelayAirtime', { state: 'visible' });
    assert(await page.evaluate(() => document.querySelector('.analytics-dagi-title').textContent) === 'Aarhus', 'the kommune= link lands on another card');
    const heads = await page.evaluate(() => Array.from(document.querySelectorAll('#dagiRelayAirtime th')).map((t) => t.textContent));
    assert(heads.join('|') === 'Repeater|Seen airtime|Observers', 'headers ' + heads.join('|'));
    assert(await shown(page) === 10, 'rows ' + await shown(page));
    await page.evaluate(() => document.querySelector('#dagiRelayAirtime').scrollIntoView({ block: 'start' }));
    await shot(page, 'desktop-1-list');
    await page.click('.analytics-dagi-airtime-toggle');
    assert(await shown(page) === 13, 'after Show all ' + await shown(page));
    await redraw(page, areaReqs);
    assert(await shown(page) === 13 && await toggleText(page) === 'Show fewer|true', 'after the redraw ' + await shown(page) + ' ' + await toggleText(page));
    assert(await noSideways(page, 1280), 'sideways scroll');
    await shot(page, 'desktop-2-all');
    await page.click('.analytics-dagi-airtime-toggle');
    assert(await shown(page) === 10 && await toggleText(page) === 'Show all 13 repeaters|false', 'Show fewer ' + await shown(page));
    await ctx.close();
  });

  await step('no page errors', async () => {
    assert(errors.length === 0, errors.join(' | '));
  });

  await browser.close();
  console.log(`\n#1829 relay airtime e2e: ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
