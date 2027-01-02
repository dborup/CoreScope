#!/usr/bin/env node
/* Issue #2115 — Analytics › Areas (DAGI): "Seen relay airtime, at least"
 * follows the node answers' rule. Every repeater the node answers give at
 * least the limit is listed; one with no observer the page may show comes
 * without an observer count (observers absent), and the row shows a dash
 * in the Observers column, not "0", and no observer mark.
 *
 * Against the real Go server and its real /api/config/dagi and overview.
 * The fixture has no repeater inside Denmark, so the overview request is
 * answered in the server's shape with three synthetic rows, the second one
 * without observers. 1280x800 (mouse) and 375x560 (touch, a real tap on
 * the row's name) from a cold deep link.
 *
 * Defaults to localhost:13581 — NEVER point at prod (AGENTS.md). CI sets BASE_URL.
 * Run: BASE_URL=http://localhost:13581 node test-issue-2115-areas-visibility-e2e.js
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

// The list in the server's shape: the second row carries no observers.
function airtime(first) {
  return { minPct: 0.5, windowHours: 24, windowTo: new Date().toISOString(), repeaters: [
    { publicKey: 'b2'.repeat(32), name: 'Synthetic relay B', seenAirtimePct: 1.4, observers: 2 },
    { publicKey: first.public_key, name: first.name || 'repeater', seenAirtimePct: 0.9 },
    { publicKey: 'c3'.repeat(32), name: 'Synthetic relay C', seenAirtimePct: 0.6, observers: 4 },
  ] };
}

(async () => {
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
  console.log(`\n=== #2115 seen relay airtime without an observer count against ${BASE} ===\n`);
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
    const fixture = (await (await page.request.get(BASE + '/api/nodes?limit=1&role=repeater')).json()).nodes[0];
    await ctx.route(/\/api\/analytics\/dagi-area\?/, async (route) => {
      const real = await (await route.fetch()).json();
      route.fulfill({ json: real.relayAirtime ? Object.assign(real, { relayAirtime: airtime(fixture) }) : real });
    });
    await page.goto(BASE + '/#/analytics?tab=dagi-areas&kommune=0751', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#dagiRelayAirtime .analytics-dagi-airtime-row', { state: 'visible' });
    return { ctx, page, fixture };
  }
  async function shot(page, name) { if (SHOTS) await page.screenshot({ path: path.join(SHOTS, name + '.png'), fullPage: false }); }
  const rows = (page) => page.evaluate(() => Array.from(document.querySelectorAll('#dagiRelayAirtime .analytics-dagi-airtime-row')).map((tr) => {
    const cell = tr.querySelector('.analytics-dagi-airtime-observers');
    const box = cell.getBoundingClientRect();
    return { name: tr.querySelector('.analytics-dagi-airtime-name').textContent, pct: tr.querySelector('.analytics-dagi-airtime-pct').textContent,
      obs: tr.querySelector('.analytics-dagi-airtime-obs').textContent, mark: (tr.querySelector('.analytics-dagi-airtime-mark') || {}).textContent || '',
      cellRight: box.right, cellH: box.height };
  }));
  const noSideways = (page, w) => page.evaluate((width) => document.documentElement.scrollWidth <= width, w);

  await step('the real answer: every relayAirtime row has a positive observer count or none (never 0)', async () => {
    const ctx = await browser.newContext();
    const k = await (await ctx.request.get(BASE + '/api/analytics/dagi-area?kommune=0751')).json();
    assert(k.relayAirtime && Array.isArray(k.relayAirtime.repeaters), 'kommune relayAirtime ' + JSON.stringify(k.relayAirtime));
    const bad = k.relayAirtime.repeaters.filter((r) => 'observers' in r && !(r.observers > 0));
    assert(bad.length === 0, 'rows with a zero count: ' + JSON.stringify(bad));
    await ctx.close();
  });

  for (const [label, viewport, touch] of [['1280x800', { width: 1280, height: 800 }, false], ['375x560', { width: 375, height: 560 }, true]]) {
    await step(label + ': the row without a count shows a dash and no mark, the others their counts; it fits', async () => {
      const { ctx, page, fixture } = await cold(viewport, touch);
      await page.evaluate(() => document.querySelector('#dagiRelayAirtime').scrollIntoView({ block: 'start' }));
      const got = await rows(page);
      assert(got.length === 3, 'rows ' + got.length);
      assert(got[0].obs === '2' && got[0].mark === 'seen by two observers', 'row 1 ' + JSON.stringify(got[0]));
      assert(got[1].obs === '—' && got[1].mark === '' && got[1].pct === '≥0.9%', 'row 2 ' + JSON.stringify(got[1]));
      assert(got[2].obs === '4' && got[2].mark === '', 'row 3 ' + JSON.stringify(got[2]));
      assert(got.every((r) => r.cellRight <= viewport.width), 'a cell past the edge ' + got.map((r) => r.cellRight).join());
      assert(await noSideways(page, viewport.width), 'sideways scroll');
      await shot(page, 'issue-2115-' + label);
      // The row's name still opens the node page.
      const sel = '#dagiRelayAirtime .analytics-dagi-airtime-row:nth-child(2) .analytics-dagi-airtime-name';
      if (touch) await tapWhenSettled(page, sel, { minHeight: 44 });
      else await page.click(sel);
      await page.waitForFunction((pk) => location.hash.indexOf('#/nodes/' + encodeURIComponent(pk)) === 0, fixture.public_key);
      await ctx.close();
    });
  }

  await step('no page errors', async () => {
    assert(errors.length === 0, errors.join(' | '));
  });

  await browser.close();
  console.log(`\n#2115 areas visibility e2e: ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
