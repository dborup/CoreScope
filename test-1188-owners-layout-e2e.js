/**
 * E2E (#1188): the redesigned Analytics Owners tab, against a running
 * server with the CI fixture.
 *
 * The CI server runs with owner accounts off, so /api/account/config,
 * /api/analytics/owners and /api/analytics/owners/trend are answered by
 * Playwright in the server's shapes (cmd/server owner analytics), sized like
 * a real instance shortly after launch: 99 kommuner (86 with active nodes,
 * 5 with an owner), 11 landsdele, 5 regions, 3 listed owners with 9, 3 and
 * 2 nodes, and a 180-day trend whose links start 3 days before its end and
 * whose coverage has 2 snapshot days (4 of 1,260 and 4 of 1,279).
 *
 * Asserts, at 375x560 with touch and at 1280x800, light and dark:
 *   M1 (trends)
 *   1. the network: exactly one /api/analytics/owners request on load and
 *      no trend request until Trends is opened; then exactly one, and none
 *      on closing and opening it again;
 *   2. the gate: with 3 days of links and 2 coverage snapshots no chart is
 *      drawn, and the note says why;
 *   3. oopen=trends opens the fold and asks for the trend at once, and
 *      survives a reload; closing it takes oopen out of the URL;
 *   4. with 8 snapshot days at 0.28–0.31 % the coverage chart is
 *      drawn with y labels "0%" and "0.4%" (never the same label twice).
 *
 * Usage:
 *   BASE_URL=http://localhost:13700 node test-1188-owners-layout-e2e.js
 *   E2E_SHOTS=/some/dir … also writes screenshots for browser validation.
 *   E2E_PERF=1 … also prints the render() timing of the tab.
 */
'use strict';
const path = require('path');
const { chromium } = require('playwright');

const BASE = process.env.BASE_URL || 'http://localhost:13581';
const SHOTS = process.env.E2E_SHOTS || '';
const hex = (i) => i.toString(16).padStart(2, '0').repeat(32);

// ── The fixture ─────────────────────────────────────────────────────────
// areaRows(n, active, owned): n rows; the first `active` have active nodes,
// and of those the first `owned` have an owner.
function areaRows(prefix, n, active, owned) {
  const rows = [];
  for (let i = 0; i < n; i++) {
    const act = i < active ? 5 + (i * 7) % 40 : 0;
    const own = i < owned ? 1 + (i % 4) : 0;
    rows.push({ code: prefix + String(i).padStart(3, '0'), name: prefix.toUpperCase() + ' area ' + String(i).padStart(2, '0'),
      activeRepeaters: act, ownedActiveRepeaters: own, activeRooms: i < active && i % 5 === 0 ? 1 : 0, ownedActiveRooms: 0,
      verifiedActive: own ? 1 : 0, ownedNotActive: 0 });
  }
  return rows;
}
function ownerRow(name, n, at) {
  const nodes = [];
  for (let i = 0; i < n; i++) nodes.push({ pubkey: hex(at + i), name: name + ' node ' + (i + 1), role: i === 1 ? 'room' : 'repeater', tier: i % 3 ? 'self_reported' : 'verified' });
  return { name, anonymous: false, nodeCount: n, nodes };
}
function ownersBody() {
  return {
    enabled: true,
    totals: { owners: 4, linkedNodes: 15, links: 15, publicOwners: 3, publicLinks: 14 },
    tiers: { verifiedLinks: 7, selfReportedLinks: 8, nodesWithVerified: 7, nodesSelfReportedOnly: 8 },
    methods: [{ method: 'manual', links: 7 }, { method: 'admin_login', links: 8 }],
    ownersPerNode: { one: 15, two: 0, threeToFive: 0 },
    coverage: {
      overall: { activeRepeaters: 1344, ownedActiveRepeaters: 15, activeRooms: 68, ownedActiveRooms: 0, verifiedActive: 7, ownedNotActive: 0 },
      layers: [
        { layer: 'kommune', param: 'kommune', rows: areaRows('k', 99, 86, 5) },
        { layer: 'landsdel', param: 'landsdel', rows: areaRows('l', 11, 11, 3) },
        { layer: 'region', param: 'dkregion', rows: areaRows('r', 5, 5, 2) },
      ],
    },
    completeness: { ownedNodes: 15, withStation: 12, hardware: 11, antenna: 10, height: 10, txPower: 4, power: 10, directionalAntennas: 0, direction: 0, nodesWithPhotos: 1, approvedPhotos: 1, unownedWithStation: 1 },
    activity: { last7d: { newLinks: 4, linkEdits: 6, advertEdits: 1 }, last30d: { newLinks: 15, linkEdits: 9, advertEdits: 1 } },
    owners: { total: 3, named: 3, anonymous: 0, sort: 'nodes', offset: 0, limit: 50, rows: [ownerRow('Owner A', 9, 0), ownerRow('Owner B', 3, 20), ownerRow('Owner C', 2, 40)] },
    generatedAt: '2026-12-05T10:00:00Z',
  };
}

const END = Date.UTC(2026, 11, 4);
const DAY = 86400000;
const iso = (ms) => new Date(ms).toISOString().slice(0, 10);
// trendBody(snaps): 180 days; links on the last 3; coverage on the last
// `snaps` days, 4 owned of 1,260 + 19 × i active.
function trendBody(snaps) {
  const points = [];
  for (let i = 0; i < 180; i++) {
    const back = 179 - i;
    const snap = back < snaps;
    const links = back < 3 ? 15 - back * 4 : 0;
    points.push({
      day: iso(END - back * DAY), source: snap ? 'snapshot' : 'reconstructed',
      links, verifiedLinks: Math.floor(links / 2), selfReportedLinks: links - Math.floor(links / 2), manualLinks: Math.floor(links / 2), adminLoginLinks: links - Math.floor(links / 2),
      owners: Math.min(4, links), linkedNodes: links, publicOwners: snap ? 3 : null, publicLinks: snap ? 14 : null,
      linkEdits: back < 3 ? 3 : null, advertEdits: back < 3 ? 0 : null,
      coverage: snap ? { activeRepeaters: 1200 + (snaps - back) * 19, ownedActiveRepeaters: 4, activeRooms: 60, ownedActiveRooms: 0, verifiedActive: 2, ownedNotActive: 0 } : null,
    });
  }
  return { enabled: true, reconstructDays: 180, maxDays: 730, points, generatedAt: '2026-12-05T10:00:00Z' };
}

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.stack || e)); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }
const pathOf = (u) => new URL(u).pathname;
const json = (r, status, body) => r.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) }).catch(() => {});

const PHONE = { width: 375, height: 560 };
const DESK = { width: 1280, height: 800 };
const SIZES = [[PHONE, 'light'], [PHONE, 'dark'], [DESK, 'light'], [DESK, 'dark']];
const label = (vp, theme) => vp.width + 'x' + vp.height + (vp === PHONE ? ' touch ' : ' ') + theme;

(async () => {
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
  console.log(`\n=== #1188 owners tab layout against ${BASE} ===\n`);

  // o.snaps: coverage snapshot days in the trend (default 2).
  async function newCtx(vp, theme, o) {
    o = o || {};
    const touch = vp.width < 600;
    const ctx = await browser.newContext({ viewport: vp, hasTouch: touch, isMobile: touch });
    const rec = { owners: [], trend: 0 };
    await ctx.route((u) => pathOf(u) === '/api/analytics/owners', (r) => { rec.owners.push(r.request().url()); return json(r, 200, ownersBody()); });
    await ctx.route((u) => pathOf(u) === '/api/analytics/owners/trend', (r) => { rec.trend++; return json(r, 200, trendBody(o.snaps || 2)); });
    await ctx.route((u) => pathOf(u) === '/api/account/config', (r) => json(r, 200, { enabled: true, available: true, sessionDays: 30, loginCodeMinutes: 15, maxMyNodes: 200 }));
    await ctx.addInitScript((th) => {
      try {
        if (!sessionStorage.getItem('e2e-init')) {
          sessionStorage.setItem('e2e-init', '1');
          localStorage.setItem('meshcore-theme', th);
          localStorage.setItem('meshcore-user-level', 'experienced');
          ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh'].forEach((k) => localStorage.setItem('meshcore-gesture-hints-' + k, 'seen'));
        }
      } catch (_) {}
      const apply = () => document.documentElement && document.documentElement.setAttribute('data-theme', th);
      apply();
      document.addEventListener('DOMContentLoaded', apply);
    }, theme);
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    return { ctx, rec, page, errors };
  }
  const shown = (page) => page.waitForSelector('.own-an[data-own-tab="owners"]', { state: 'visible', timeout: 15000 });
  const hash = (page) => page.evaluate(() => location.hash);
  const isOpen = (page, sec) => page.$eval('.own-an-sec[data-sec="' + sec + '"] details', (d) => d.open);
  // tap clicks on desktop and taps on the phone (real touch events).
  const tap = (page, sel) => (page.viewportSize().width < 600 ? page.tap(sel) : page.click(sel));
  async function shot(page, name) {
    if (!SHOTS) return;
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(SHOTS, name + '.png'), fullPage: true });
  }

  // ── M1.1–2 The network and the gate ───────────────────────────────────
  for (const [vp, theme] of SIZES) {
    await step(label(vp, theme) + ': one owners request, no trend until Trends opens, then one; the gate note', async () => {
      const { ctx, rec, page, errors } = await newCtx(vp, theme);
      await page.goto(BASE + '/#/analytics?tab=owners', { waitUntil: 'domcontentloaded' });
      await shown(page);
      await page.waitForTimeout(500);
      assert(rec.owners.length === 1, rec.owners.length + ' owners requests on load');
      assert(rec.trend === 0, rec.trend + ' trend requests before Trends was opened');
      assert(!(await isOpen(page, 'trends')), 'Trends open by default');
      const sumH = await page.$eval('.own-an-sec[data-sec="trends"] summary', (s) => s.getBoundingClientRect().height);
      assert(sumH >= 44, 'Trends summary ' + sumH + ' px tall');
      await tap(page, '.own-an-sec[data-sec="trends"] summary');
      await page.waitForSelector('.own-an-trend-gate', { timeout: 15000 });
      assert(rec.trend === 1, rec.trend + ' trend requests after opening');
      const note = await page.$eval('.own-an-trend-gate', (e) => e.textContent);
      const linksSince = iso(END - 3 * DAY);
      const want = 'A chart appears once it has 7 days of data. Links: 4 days so far (since ' + linksSince + '). Coverage: 2 daily snapshots so far. Station edits: 3 days so far (since ' + iso(END - 2 * DAY) + ').';
      assert(note === want, 'gate note\n  got  ' + note + '\n  want ' + want);
      assert(!(await page.$('.own-an-chart')), 'a chart drawn under the gate');
      assert(/[?&]oopen=trends\b/.test(await hash(page)), 'hash ' + await hash(page));
      await tap(page, '.own-an-sec[data-sec="trends"] summary');
      await page.waitForFunction(() => !/oopen=/.test(location.hash));
      await tap(page, '.own-an-sec[data-sec="trends"] summary');
      await page.waitForTimeout(300);
      assert(rec.trend === 1, rec.trend + ' trend requests after closing and opening again');
      assert(rec.owners.length === 1, rec.owners.length + ' owners requests after the folds');
      assert(await page.evaluate((w) => document.scrollingElement.scrollWidth <= w, vp.width), 'sideways scroll');
      await shot(page, 'm1-trends-gate-' + vp.width + '-' + theme);
      assert(errors.length === 0, errors.join('; '));
      await ctx.close();
    });
  }

  // ── M1.3 oopen=trends ─────────────────────────────────────────────────
  await step('oopen=trends opens the fold and asks for the trend at once; it survives a reload', async () => {
    const { ctx, rec, page, errors } = await newCtx(DESK, 'light');
    await page.goto(BASE + '/#/analytics?tab=owners&oopen=trends', { waitUntil: 'domcontentloaded' });
    await shown(page);
    await page.waitForSelector('.own-an-trend-gate', { timeout: 15000 });
    assert(await isOpen(page, 'trends'), 'not open');
    assert(rec.trend === 1, rec.trend + ' trend requests');
    await page.reload({ waitUntil: 'domcontentloaded' });
    await shown(page);
    await page.waitForSelector('.own-an-trend-gate', { timeout: 15000 });
    assert(await isOpen(page, 'trends') && /[?&]oopen=trends\b/.test(await hash(page)), 'lost on reload: ' + await hash(page));
    assert(errors.length === 0, errors.join('; '));
    await ctx.close();
  });

  // ── M1.4 The y labels ──────────────────────────────────────────────────
  for (const [vp, theme] of [[PHONE, 'dark'], [DESK, 'light']]) {
    await step(label(vp, theme) + ': 8 snapshot days at 0.28–0.31 % draw the coverage chart from "0%" to "0.4%"', async () => {
      const { ctx, rec, page, errors } = await newCtx(vp, theme, { snaps: 8 });
      await page.goto(BASE + '/#/analytics?tab=owners&oopen=trends', { waitUntil: 'domcontentloaded' });
      await shown(page);
      await page.waitForSelector('.own-an-chart[data-chart="coverage"]', { timeout: 15000 });
      const y = await page.$eval('.own-an-chart[data-chart="coverage"]', (f) => [f.querySelector('.own-an-ymin').textContent, f.querySelector('.own-an-ymax').textContent]);
      assert(JSON.stringify(y) === '["0%","0.4%"]', 'coverage y ' + JSON.stringify(y));
      // The line sits near the top and is almost flat (it ran top to bottom).
      const box = await page.$eval('.own-an-chart[data-chart="coverage"] svg.own-an-svg', (s) => { const r = s.getBoundingClientRect(); const p = s.querySelector('path').getBoundingClientRect(); return [r.top, r.height, p.top - r.top, p.height]; });
      assert(box[2] < box[1] * 0.3 && box[3] < box[1] * 0.1, 'line box ' + JSON.stringify(box));
      assert(rec.trend === 1, rec.trend + ' trend requests');
      await page.locator('.own-an-sec[data-sec="trends"]').scrollIntoViewIfNeeded();
      await shot(page, 'm1-coverage-axis-' + vp.width + '-' + theme);
      assert(errors.length === 0, errors.join('; '));
      await ctx.close();
    });
  }

  await browser.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
