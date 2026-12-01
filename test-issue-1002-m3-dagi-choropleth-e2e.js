#!/usr/bin/env node
/* Issue #1002 M3 — Analytics › Areas (DAGI): the choropleth ("Show map").
 *
 * Against the real Go server: its real GET /api/config/dagi/polygons (the
 * embedded DAGI asset) and its real GET /api/analytics/dagi-areas. The
 * fixture has no node inside Denmark, so every real row is zero; the
 * comparison request is answered with the real rows (real codes and names)
 * and synthetic numbers in the server's shape, as the M2 suite does. The
 * polygons are never stubbed.
 *
 *  1. Phone 375x560 (touch), light and dark, cold start on #/analytics with
 *     real taps: the Areas (DAGI) tab and its 99 kommune rows send no
 *     polygon request; a tap on "Show map" sends exactly one
 *     (layer=kommune), draws 99 shapes, shows the legend and the DAGI
 *     credit in the map's attribution, puts map=1 in the URL, colours
 *     Christiansø with the no-data colour, and nothing scrolls sideways.
 *     Choosing "Packets heard" in the sort select restyles the same shapes
 *     (the legend follows) and sends no request.
 *  2. Desktop 1440x900: the deep link …&layer=kommune&map=1 shows the map
 *     with one polygon request; a header click (Heard) restyles with no
 *     request; a click on Aarhus picks it (kommune=0751 in the URL).
 *  3. Perf (AGENTS.md rule 0), 375x560 on a phone 4x slower than the
 *     reference machine (CPU throttle 4x, relative to the host's measured
 *     speed, see REFERENCE_MS): decode, draw and the first frame of the
 *     kommune and postnummer layers <= 250 ms, from the choropleth's own
 *     timing; best of 3 runs.
 *  4. Bytes on the wire per layer (logged): the encoded and decoded size the
 *     browser saw, the Content-Encoding, and what gzip level 6 (the
 *     compression.gzip default) makes of the same body.
 *
 * Screenshots go to DAGI_SHOTS_DIR when set.
 * Defaults to localhost:13581 — NEVER point at prod (AGENTS.md). CI sets BASE_URL.
 * Run: BASE_URL=http://localhost:13581 node test-issue-1002-m3-dagi-choropleth-e2e.js
 */
'use strict';
const path = require('path');
const zlib = require('zlib');
const { chromium } = require('playwright');
const { tapWhenSettled } = require('./tests/e2e-tap');

const BASE = process.env.BASE_URL || 'http://localhost:13581';
const SHOTS = process.env.DAGI_SHOTS_DIR || '';
const PAINT_BUDGET_MS = 250;
// The 4x throttle stands for a phone 4x slower than the machine the budget
// was set on (#1002 M0 §8.4: 68-113 ms there; this PR: 62-130 ms). A CI
// runner is itself slower than that machine, and CDP's throttle multiplies
// the host's own speed, so a plain 4x on a runner emulates a much slower
// phone. The rate is therefore taken relative to the reference machine:
// a fixed CPU workload (REFERENCE_WORK) is timed unthrottled on the host,
// and rate = 4 x REFERENCE_MS / host ms (at least 1). On a host slower than
// that phone, the rate is 1 and the budget grows by the same factor. The
// budget itself does not change; the factor, the rate and the result are
// logged.
const PHONE_SLOWDOWN = 4;
const REFERENCE_MS = 28; // REFERENCE_WORK on the reference machine (arm64, headless Chromium), best of 5
function referenceWork() {
  const t = performance.now();
  let acc = 0;
  const out = new Array(4096);
  for (let i = 0; i < 4000000; i++) { const p = [i * 1e-5, Math.sin(i) * 1e-3]; out[i & 4095] = p; acc += p[0] * p[1]; }
  return performance.now() - t + (acc > 1e99 ? 1 : 0);
}

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + e.message); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }

// Deterministic synthetic numbers on the real rows (the M2 suite's recipe):
// varied, some ties, Christiansø without a density.
function populate(resp) {
  resp.rows.forEach((r, i) => {
    const n = (i * 37) % 23;
    r.nodes = n; r.repeaters = Math.floor(n * 0.8); r.active = Math.floor(n * 0.6); r.observers = n % 4;
    r.heard = r.observers ? (i * 811) % 5000 : 0; r.relayed = r.repeaters ? (i * 97) % 900 : 0;
    r.avgHopsHeard = r.heard ? 1 + (i % 50) / 10 : null;
    r.repeatersPer100Km2 = r.outsideKommune ? null : r.repeaters / (r.areaKm2 / 100);
    r.observersPer100Km2 = r.outsideKommune ? null : r.observers / (r.areaKm2 / 100);
  });
  return resp;
}

(async () => {
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
  console.log(`\n=== #1002 M3 Areas (DAGI) choropleth against ${BASE} ===\n`);
  const errors = [];

  async function cold(viewport, touch, theme) {
    const ctx = await browser.newContext({ viewport, hasTouch: touch, isMobile: touch });
    await ctx.addInitScript((t) => {
      try {
        localStorage.setItem('meshcore-theme', t);
        localStorage.removeItem('meshcore-dagi-filter');
        ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh']
          .forEach((k) => localStorage.setItem('meshcore-gesture-hints-' + k, 'seen'));
      } catch (_) {}
    }, theme || 'light');
    const page = await ctx.newPage();
    page.setDefaultTimeout(20000);
    page.on('console', (m) => { if (m.type() === 'error' && !/tile|net::ERR|Failed to load resource/i.test(m.text())) errors.push(m.text()); });
    page.on('pageerror', (e) => errors.push(String(e)));
    const polys = [];
    page.on('request', (r) => { if (/\/api\/config\/dagi\/polygons\?/.test(r.url())) polys.push(r.url()); });
    await ctx.route(/\/api\/analytics\/dagi-areas\?/, async (route) => {
      const real = await (await route.fetch()).json();
      route.fulfill({ json: populate(real) });
    });
    return { ctx, page, polys };
  }
  async function shot(page, name) { if (SHOTS) await page.screenshot({ path: path.join(SHOTS, name + '.png'), fullPage: false }); }
  const rowsShown = (page, n) => page.waitForFunction((count) => document.querySelectorAll('.analytics-dagi-row').length === count, n);
  const shapesShown = (page, n) => page.waitForFunction((count) => document.querySelectorAll('.analytics-dagi-map path.dagi-choro-shape').length === count, n);
  const fills = (page) => page.evaluate(() => {
    const out = {};
    document.querySelectorAll('.analytics-dagi-map path.dagi-choro-shape').forEach((p) => {
      const k = (p.getAttribute('class').match(/dagi-choro-k-(\S+)/) || [])[1];
      out[k] = p.getAttribute('fill');
    });
    return out;
  });
  const token = (page, name) => page.evaluate((n) => getComputedStyle(document.documentElement).getPropertyValue(n).trim(), name);
  const legendTitle = (page) => page.evaluate(() => (document.querySelector('.analytics-dagi-legend-title') || {}).textContent || '');
  const noSideways = (page, w) => page.evaluate((width) => document.documentElement.scrollWidth <= width, w);

  for (const theme of ['light', 'dark']) {
    await step(`375x560 ${theme}, cold start, real taps: no polygons before the tap, one after, a sort change restyles without a request`, async () => {
      const { ctx, page, polys } = await cold({ width: 375, height: 560 }, true, theme);
      await page.goto(BASE + '/#/analytics', { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('.tab-btn[data-tab="dagi-areas"]:not([hidden])', { state: 'attached' });
      await tapWhenSettled(page, '.tab-btn[data-tab="dagi-areas"]', { minHeight: 24 });
      await rowsShown(page, 99);
      assert(polys.length === 0, 'a polygon request before the tap: ' + polys.join(' '));
      assert(await page.evaluate(() => !document.querySelector('.analytics-dagi-map .leaflet-container')), 'a Leaflet map before the tap');
      const btn = await page.evaluate(() => { const b = document.querySelector('.analytics-dagi-map-toggle'); return { text: b.textContent, pressed: b.getAttribute('aria-pressed') }; });
      assert(btn.text === 'Show map' && btn.pressed === 'false', 'button ' + JSON.stringify(btn));
      await tapWhenSettled(page, '.analytics-dagi-map-toggle', { minHeight: 44 });
      await shapesShown(page, 99);
      await page.waitForSelector('.analytics-dagi-legend-item', { state: 'visible' });
      assert(polys.length === 1 && /polygons\?layer=kommune$/.test(polys[0]), 'polygon requests ' + polys.join(' '));
      assert(/[?&]map=1\b/.test(await page.evaluate(() => location.hash)), 'map=1 not in the URL');
      const attr = await page.evaluate(() => (document.querySelector('.analytics-dagi-map .leaflet-control-attribution') || {}).textContent || '');
      assert(/Klimadatastyrelsen/.test(attr) && /DAGI/.test(attr), 'attribution: ' + attr);
      const none = await token(page, '--dagi-choro-none');
      const f1 = await fills(page);
      assert(none && f1['0411'] === none, 'Christiansø ' + f1['0411'] + ' vs no-data ' + none);
      const ramp = [];
      for (let i = 1; i <= 5; i++) ramp.push(await token(page, '--dagi-choro-' + i));
      const used = new Set(Object.values(f1));
      assert(ramp.filter((c) => used.has(c)).length >= 3, 'the ramp is barely used: ' + JSON.stringify([...used]));
      assert(/Repeaters \/ 100 km²/.test(await legendTitle(page)), 'legend: ' + await legendTitle(page));
      const legend = await page.evaluate(() => Array.from(document.querySelectorAll('.analytics-dagi-legend-item')).map((li) => li.textContent));
      assert(legend[legend.length - 1] === 'No data' && /^\d+\.\d\d/.test(legend[0]), 'legend items ' + legend.join(' | '));
      const box = await page.locator('.analytics-dagi-map-canvas').boundingBox();
      assert(box && box.width <= 375 && box.height >= 250, 'map box ' + JSON.stringify(box));
      assert(await noSideways(page, 375), 'sideways scroll with the map');
      await page.locator('.analytics-dagi-map').scrollIntoViewIfNeeded();
      await shot(page, `m3-phone-${theme}-map`);
      await page.locator('.analytics-dagi-sort-select select').selectOption('heard');
      await page.waitForFunction(() => /Packets heard/.test((document.querySelector('.analytics-dagi-legend-title') || {}).textContent || ''));
      const f2 = await fills(page);
      assert(polys.length === 1, 'a metric change fetched: ' + polys.join(' '));
      assert(Object.keys(f2).length === 99, 'shapes after the change ' + Object.keys(f2).length);
      assert(Object.keys(f1).some((k) => f1[k] !== f2[k]), 'no shape changed colour');
      assert(f2['0411'] === none, 'Christiansø entered the heard scale');
      await ctx.close();
    });
  }

  await step('1440x900: a map=1 link shows the map, a header sort restyles with no request, a click on Aarhus picks it', async () => {
    const { ctx, page, polys } = await cold({ width: 1440, height: 900 }, false);
    await page.goto(BASE + '/#/analytics?tab=dagi-areas&layer=kommune&map=1', { waitUntil: 'domcontentloaded' });
    await rowsShown(page, 99);
    await shapesShown(page, 99);
    assert(polys.length === 1, 'polygon requests ' + polys.join(' '));
    const f1 = await fills(page);
    await page.click('th[data-k="heard"] .analytics-dagi-sort');
    await page.waitForFunction(() => /Packets heard/.test((document.querySelector('.analytics-dagi-legend-title') || {}).textContent || ''));
    assert(polys.length === 1, 'a header sort fetched polygons');
    const f2 = await fills(page);
    assert(Object.keys(f1).some((k) => f1[k] !== f2[k]), 'the header sort changed no colour');
    await shot(page, 'm3-desktop-map');
    await page.locator('path.dagi-choro-k-0751').click({ force: true });
    await page.waitForFunction(() => /kommune=0751/.test(location.hash));
    await page.waitForSelector('.analytics-dagi-card', { state: 'visible' });
    assert(await page.evaluate(() => document.querySelector('.analytics-dagi-title').textContent) === 'Aarhus', 'the card is not Aarhus');
    assert(polys.length === 1, 'the pick fetched polygons again');
    assert(await page.evaluate(() => document.querySelectorAll('.analytics-dagi-map path.dagi-choro-shape').length) === 99, 'the map was dropped by the pick');
    await ctx.close();
  });

  await step(`perf: decode + draw + first frame on a phone 4x slower than the reference machine, 375x560, <= ${PAINT_BUDGET_MS} ms (kommune, postnummer)`, async () => {
    const out = [];
    const probe = await cold({ width: 375, height: 560 }, true);
    await probe.page.goto(BASE + '/#/home', { waitUntil: 'domcontentloaded' });
    const hostMs = await probe.page.evaluate((src) => {
      const work = new Function('return (' + src + ')();');
      const r = [];
      for (let i = 0; i < 7; i++) r.push(work());
      return r.sort((a, b) => a - b)[0];
    }, referenceWork.toString());
    await probe.ctx.close();
    const factor = hostMs / REFERENCE_MS;
    const rate = Math.max(1, PHONE_SLOWDOWN / factor);
    const budget = PAINT_BUDGET_MS * Math.max(1, factor / PHONE_SLOWDOWN);
    out.push(`host: reference work ${hostMs.toFixed(1)} ms (reference machine ${REFERENCE_MS} ms, factor ${factor.toFixed(2)}): CPU throttle ${rate.toFixed(2)}x, budget ${budget.toFixed(0)} ms`);
    for (const [layer, n] of [['kommune', 99], ['postnummer', 605]]) {
      const runs = [];
      for (let i = 0; i < 3; i++) {
        const { ctx, page } = await cold({ width: 375, height: 560 }, true);
        await page.goto(BASE + '/#/analytics?tab=dagi-areas&layer=' + layer, { waitUntil: 'domcontentloaded' });
        await rowsShown(page, n);
        const cdp = await ctx.newCDPSession(page);
        await cdp.send('Emulation.setCPUThrottlingRate', { rate });
        await tapWhenSettled(page, '.analytics-dagi-map-toggle', { minHeight: 44, timeoutMs: 30000 });
        await page.waitForFunction(() => { const t = window.AnalyticsDagiAreas.mapTiming(); return t && t.paintMs != null; }, null, { timeout: 60000 });
        const t = await page.evaluate(() => window.AnalyticsDagiAreas.mapTiming());
        await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
        runs.push(t);
        await ctx.close();
      }
      runs.sort((a, b) => a.paintMs - b.paintMs);
      const best = runs[0];
      out.push(`${layer}: best ${best.paintMs.toFixed(1)} ms (decode ${best.decodeMs.toFixed(1)}, draw ${best.drawMs.toFixed(1)}, ${best.shapes} shapes); runs ${runs.map((r) => r.paintMs.toFixed(1)).join(', ')}`);
      assert(best.shapes > 0, layer + ': nothing drawn');
    }
    out.forEach((l) => console.log('    ' + l));
    for (const l of out.slice(1)) {
      const ms = Number(/best ([\d.]+) ms/.exec(l)[1]);
      assert(ms <= budget, `${l.split(':')[0]}: ${ms} ms > ${budget.toFixed(0)} ms (throttle ${rate.toFixed(2)}x)`);
    }
  });

  await step('bytes on the wire per layer (logged): as served, and with gzip level 6 (compression.gzip)', async () => {
    const { ctx, page } = await cold({ width: 1440, height: 900 }, false);
    await page.goto(BASE + '/#/analytics', { waitUntil: 'domcontentloaded' });
    for (const layer of ['region', 'landsdel', 'kommune', 'postnummer']) {
      const url = BASE + '/api/config/dagi/polygons?layer=' + layer;
      const r = await page.evaluate(async (u) => {
        const resp = await fetch(u, { cache: 'no-store' });
        const body = await resp.text();
        await new Promise((res) => setTimeout(res, 50));
        const e = performance.getEntriesByName(u).pop() || {};
        return { body, enc: resp.headers.get('content-encoding') || 'none', encoded: e.encodedBodySize, decoded: e.decodedBodySize, transfer: e.transferSize };
      }, url);
      const gz = zlib.gzipSync(Buffer.from(r.body), { level: 6 }).length;
      assert(r.decoded === Buffer.byteLength(r.body), layer + ': decoded size ' + r.decoded);
      console.log(`    ${layer}: served ${r.encoded} B on the wire (Content-Encoding: ${r.enc}), ${r.decoded} B decoded; gzip -6 of the same body: ${gz} B`);
    }
    await ctx.close();
  });

  await step('no page errors', async () => {
    assert(errors.length === 0, errors.slice(0, 5).join(' | '));
  });

  await browser.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
