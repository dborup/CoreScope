/**
 * E2E (#1114 M4): the owner trends on the public Analytics Owners tab and
 * on the admin Summary (Tools → Node owners, ?view=summary), against a
 * running server with the CI fixture.
 *
 * The CI server runs with owner accounts off, so /api/account/config,
 * /api/analytics/owners, /api/analytics/owners/trend and
 * /api/admin/owner-analytics are answered by Playwright in the server's
 * shapes (cmd/server owner analytics). The trend fixture: 170 days rebuilt
 * from link history (with a 3-day gap, edit counts only in the last 30 of
 * them) and 20 daily snapshot days (one day missing, one null edit count).
 *
 * Asserts:
 *   1. desktop 1440x900 dark: the Trends section sits between Station data
 *      and More numbers (#1188), folded, and is asked for only when it
 *      is opened (#1188); then it draws 3 charts (each an img with a name, a
 *      legend and first/last day labels, the y-axis from 0), the gap and the
 *      null break the lines, the rebuilt/snapshot note names the first
 *      snapshot day; one trend request; no admin label (Accounts, Open
 *      objections, Pending photos) anywhere on the tab;
 *   2. 375x560 light and dark: every chart box inside the screen, no
 *      sideways scroll;
 *   2b. axe with the CI ruleset on the drawn section, desktop and phone,
 *      light and dark;
 *   3. a trend failure (500) shows "Could not load the trends." and the rest
 *      of the tab is intact;
 *   4. a slow trend answer that lands after the user left the tab draws
 *      nothing;
 *   5. the admin Summary at 375x560 and 1280x800: the admin chart with its
 *      three series, inside the screen, from the summary answer alone.
 *
 * Usage:
 *   BASE_URL=http://localhost:13700 node test-1114-m4-owners-trend-e2e.js
 *   E2E_SHOTS=/some/dir … also writes screenshots of the Trends section.
 */
'use strict';
const path = require('path');
const { chromium } = require('playwright');

const BASE = process.env.BASE_URL || 'http://localhost:13581';
const SHOTS = process.env.E2E_SHOTS || '';
const ADMIN_KEY = 'e2e-admin-key-strong-enough-1114';
const ADMIN_LABELS = /Accounts|Open objections|Pending photos/;

// ── The trend fixture ──────────────────────────────────────────────────
const END = Date.UTC(2026, 11, 3);
const DAY = 86400000;
const iso = (ms) => new Date(ms).toISOString().slice(0, 10);
const REBUILT = 170, SNAPS = 20;
const GAP = [60, 61, 62];          // rebuilt days left out
const SNAP_MISSING = REBUILT + 8;  // a snapshot day left out
const SNAP_NULL = REBUILT + 12;    // a snapshot day with a null linkEdits
function trendPoints(admin) {
  const pts = [];
  for (let i = 0; i < REBUILT + SNAPS; i++) {
    if (GAP.includes(i) || i === SNAP_MISSING) continue;
    const day = iso(END - (REBUILT + SNAPS - 1 - i) * DAY);
    const snap = i >= REBUILT;
    const verified = Math.floor(i / 12), self = Math.floor(i / 9);
    const p = {
      day, source: snap ? 'snapshot' : 'reconstructed',
      links: verified + self, verifiedLinks: verified, selfReportedLinks: self, manualLinks: verified, adminLoginLinks: self,
      owners: Math.floor((verified + self) * 0.7), linkedNodes: verified + self,
      publicOwners: snap ? 3 : null, publicLinks: snap ? 4 : null,
      linkEdits: i >= REBUILT - 30 ? (i === SNAP_NULL ? null : i % 4) : null,
      advertEdits: i >= REBUILT - 30 ? i % 3 : null,
      coverage: snap ? { activeRepeaters: 40, ownedActiveRepeaters: 10 + (i - REBUILT), activeRooms: 4, ownedActiveRooms: 1, verifiedActive: 6, ownedNotActive: 2 } : null,
    };
    if (admin) Object.assign(p, snap ? { accounts: 20 + (i - REBUILT), openObjections: i % 3, pendingPhotos: i % 5 } : { accounts: null, openObjections: null, pendingPhotos: null });
    pts.push(p);
  }
  return pts;
}
const FIRST_SNAPSHOT = iso(END - (SNAPS - 1) * DAY);
const FIRST_DAY = iso(END - (REBUILT + SNAPS - 1) * DAY);
const LAST_DAY = iso(END);

function ownersBody() {
  return {
    enabled: true,
    totals: { owners: 13, linkedNodes: 15, links: 17, publicOwners: 2, publicLinks: 3 },
    tiers: { verifiedLinks: 9, selfReportedLinks: 8, nodesWithVerified: 7, nodesSelfReportedOnly: 8 },
    methods: [{ method: 'manual', links: 9 }, { method: 'admin_login', links: 8 }],
    ownersPerNode: { one: 14, two: 1, threeToFive: 0 },
    coverage: { overall: { activeRepeaters: 40, ownedActiveRepeaters: 12, activeRooms: 4, ownedActiveRooms: 1, verifiedActive: 6, ownedNotActive: 2 }, layers: [] },
    completeness: { ownedNodes: 15, withStation: 4, hardware: 3, antenna: 2, height: 2, txPower: 1, power: 1, directionalAntennas: 0, direction: 0, nodesWithPhotos: 0, approvedPhotos: 0, unownedWithStation: 1 },
    activity: { last7d: { newLinks: 1, linkEdits: 2, advertEdits: 1 }, last30d: { newLinks: 3, linkEdits: 5, advertEdits: 2 } },
    owners: { total: 1, named: 1, anonymous: 0, sort: 'nodes', offset: 0, limit: 50, rows: [
      { name: 'Anna', anonymous: false, nodeCount: 1, nodes: [{ pubkey: 'ab'.repeat(32), name: 'Hilltop', role: 'repeater', tier: 'verified' }] },
    ] },
    generatedAt: '2026-12-04T10:00:00Z',
  };
}
function summaryBody() {
  return {
    enabled: true,
    totals: { owners: 7, linkedNodes: 6, links: 10, publicOwners: 5, publicLinks: 6 },
    openObjections: { count: 0, rows: [] },
    pendingPhotos: { count: 0, nodes: 0, rows: [] },
    recentChanges: [],
    trend: { reconstructDays: 180, maxDays: 730, points: trendPoints(true) },
    generatedAt: '2026-12-04T10:00:00Z',
  };
}

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.stack || e)); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }
const pathOf = (u) => new URL(u).pathname;
const json = (r, status, body) => r.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) }).catch(() => {});

(async () => {
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
  console.log(`\n=== #1114 M4 owner trends against ${BASE} ===\n`);

  // o.trendStatus: the trend's HTTP status; o.trendDelayMs: hold it back.
  async function newCtx(o) {
    o = o || {};
    const mobile = !!o.viewport && o.viewport.width < 600;
    const ctx = await browser.newContext({ viewport: o.viewport || { width: 1440, height: 900 }, hasTouch: mobile, isMobile: mobile });
    const rec = { trend: 0, summary: 0 };
    await ctx.route((u) => pathOf(u) === '/api/analytics/owners', (r) => json(r, 200, ownersBody()));
    await ctx.route((u) => pathOf(u) === '/api/analytics/owners/trend', async (r) => {
      rec.trend++;
      if (o.trendDelayMs) await new Promise((res) => setTimeout(res, o.trendDelayMs));
      if (o.trendStatus) return json(r, o.trendStatus, { error: 'boom' });
      return json(r, 200, { enabled: true, reconstructDays: 180, maxDays: 730, points: trendPoints(false), generatedAt: '2026-12-04T10:00:00Z' });
    });
    await ctx.route((u) => pathOf(u) === '/api/account/config', (r) => json(r, 200, { enabled: true, available: true, sessionDays: 30, loginCodeMinutes: 15, maxMyNodes: 200 }));
    await ctx.route((u) => pathOf(u) === '/api/admin/owner-analytics' || pathOf(u) === '/api/admin/account-links', (r) => {
      const req = r.request();
      if ((req.headers()['x-api-key'] || '') !== ADMIN_KEY) return json(r, 401, { error: 'unauthorized' });
      if (pathOf(req.url()) === '/api/admin/account-links') return json(r, 200, { links: [] });
      rec.summary++;
      return json(r, 200, summaryBody());
    });
    await ctx.addInitScript((theme) => {
      try {
        if (!sessionStorage.getItem('e2e-init')) {
          sessionStorage.setItem('e2e-init', '1');
          localStorage.setItem('meshcore-theme', theme);
          localStorage.setItem('meshcore-user-level', 'experienced');
          ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh'].forEach((k) => localStorage.setItem('meshcore-gesture-hints-' + k, 'seen'));
        }
      } catch (_) {}
      const apply = () => document.documentElement && document.documentElement.setAttribute('data-theme', theme);
      apply();
      document.addEventListener('DOMContentLoaded', apply);
    }, o.theme || 'light');
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    return { ctx, rec, page, errors };
  }
  const shown = (page) => page.waitForSelector('.own-an[data-own-tab="owners"]', { state: 'visible', timeout: 15000 });
  const charts = (page) => page.waitForSelector('.own-an-sec[data-sec="trends"] .own-an-chart', { timeout: 15000 });
  // The Trends section is folded and fetched on its first opening (#1188).
  const openTrends = (page) => page.click('.own-an-sec[data-sec="trends"] summary');
  const vw = (page) => page.viewportSize().width;
  const sideways = (page) => page.evaluate((w) => document.scrollingElement.scrollWidth - w, vw(page));
  const outside = (page, scope) => page.evaluate(([w, s]) => Array.from(document.querySelectorAll(s + ' .own-an-chart, ' + s + ' .own-an-svg, ' + s + ' .own-an-legend-item, ' + s + ' .own-an-xaxis'))
    .map((e) => [e.className.baseVal != null ? e.className.baseVal : e.className, e.getBoundingClientRect()]).filter(([, b]) => b.width && (b.left < -0.5 || b.right > w + 0.5))
    .map(([c, b]) => c + ' ' + Math.round(b.left) + '..' + Math.round(b.right)), [vw(page), scope]);
  async function shot(page, sel, name) {
    if (!SHOTS) return;
    await page.waitForTimeout(300);
    await page.locator(sel).screenshot({ path: path.join(SHOTS, name + '.png') });
  }

  // ── 1. Desktop ─────────────────────────────────────────────────────────
  await step('desktop 1440x900 dark: 3 charts with legends, gaps, the rebuilt/snapshot note, no admin label', async () => {
    const { ctx, rec, page, errors } = await newCtx({ theme: 'dark' });
    await page.goto(BASE + '/#/analytics?tab=owners', { waitUntil: 'domcontentloaded' });
    await shown(page);
    await page.waitForTimeout(300);
    assert(rec.trend === 0, rec.trend + ' trend requests before Trends was opened');
    assert(!(await page.$eval('.own-an-sec[data-sec="trends"] details', (d) => d.open)), 'Trends is open by default');
    await openTrends(page);
    await charts(page);
    const order = await page.$$eval('.own-an-sec', (ss) => ss.map((s) => s.dataset.sec));
    assert(JSON.stringify(order) === JSON.stringify(['summary', 'owners', 'coverage', 'completeness', 'trends', 'details']), 'order ' + JSON.stringify(order));
    const info = await page.$$eval('.own-an-sec[data-sec="trends"] .own-an-chart', (fs) => fs.map((f) => ({
      key: f.dataset.chart,
      title: f.querySelector('figcaption').textContent,
      role: f.querySelector('svg.own-an-svg').getAttribute('role'),
      name: f.querySelector('svg.own-an-svg').getAttribute('aria-label'),
      legend: Array.from(f.querySelectorAll('.own-an-legend-item')).map((l) => l.textContent),
      paths: Array.from(f.querySelectorAll('svg.own-an-svg path')).map((p) => p.dataset.series),
      x: [f.querySelector('.own-an-xfirst').textContent, f.querySelector('.own-an-xlast').textContent],
      y: [f.querySelector('.own-an-ymin').textContent, f.querySelector('.own-an-ymax').textContent],
      w: f.querySelector('svg.own-an-svg').getBoundingClientRect().width,
    })));
    assert(JSON.stringify(info.map((c) => c.key)) === '["links","coverage","edits"]', 'charts ' + JSON.stringify(info.map((c) => c.key)));
    assert(info.every((c) => c.role === 'img' && c.name.indexOf(c.title + '. ') === 0 && c.w > 200), 'img/name/width ' + JSON.stringify(info.map((c) => [c.role, c.name.slice(0, 40), c.w])));
    assert(JSON.stringify(info[0].legend) === '["Verified links","Self-reported links","Owners"]', 'legend ' + JSON.stringify(info[0].legend));
    assert(JSON.stringify(info[2].legend) === '["Station edits by owners","Station edits by a code in the name"]', 'edits legend ' + JSON.stringify(info[2].legend));
    // The 3-day gap and the missing snapshot day split each link line in
    // three; the missing day splits coverage in two; the null edit count
    // adds one more break to the owners' edits.
    const n = (c, k) => c.paths.filter((p) => p === k).length;
    assert(n(info[0], 'verifiedLinks') === 3 && n(info[0], 'selfReportedLinks') === 3 && n(info[0], 'owners') === 3, 'link paths ' + JSON.stringify(info[0].paths));
    assert(n(info[1], 'coverage') === 2, 'coverage paths ' + JSON.stringify(info[1].paths));
    assert(n(info[2], 'linkEdits') === 3 && n(info[2], 'advertEdits') === 2, 'edit paths ' + JSON.stringify(info[2].paths));
    // #1188: the link chart starts the day before its first link (day 9
    // has the first self-reported link), and every y-axis starts at 0.
    assert(JSON.stringify(info[0].x) === JSON.stringify([iso(END - (REBUILT + SNAPS - 1 - 8) * DAY), LAST_DAY]), 'link x ' + info[0].x);
    assert(JSON.stringify(info[1].x) === JSON.stringify([FIRST_SNAPSHOT, LAST_DAY]), 'coverage x ' + info[1].x);
    assert(info[1].y[0] === '0%' && info[1].y[1] === '100%', 'coverage y ' + info[1].y);
    assert(info.every((c) => c.y[0] !== c.y[1]), 'equal y labels ' + JSON.stringify(info.map((c) => c.y)));
    assert(!(await page.$('.own-an-trend-gate')), 'a gate note with 20 snapshot days');
    assert(info[2].x[0] === iso(END - (SNAPS + 29) * DAY), 'edits start ' + info[2].x[0]);
    const note = await page.$eval('.own-an-trend-note', (e) => e.textContent);
    assert(note === 'Before ' + FIRST_SNAPSHOT + ' the lines are rebuilt from link history (180 days); coverage needs the daily snapshots.', note);
    // The lines differ by dash pattern as well as colour.
    const dash = await page.$$eval('.own-an-sec[data-sec="trends"] .own-an-chart[data-chart="links"] svg.own-an-svg path', (ps) => Array.from(new Set(ps.map((p) => p.dataset.series + ':' + getComputedStyle(p).strokeDasharray))));
    assert(new Set(dash.map((d) => d.split(':')[1])).size === 3, 'dash patterns ' + JSON.stringify(dash));
    const text = await page.$eval('.own-an', (e) => e.textContent);
    assert(!ADMIN_LABELS.test(text), 'an admin label on the public tab: ' + (text.match(ADMIN_LABELS) || [])[0]);
    assert(rec.trend === 1, rec.trend + ' trend requests');
    assert(/[?&]oopen=trends\b/.test(await page.evaluate(() => location.hash)), 'oopen not written: ' + await page.evaluate(() => location.hash));
    assert(await sideways(page) <= 0, 'sideways scroll');
    await shot(page, '.own-an-sec[data-sec="trends"]', 'm4-trends-1440-dark');
    assert(errors.length === 0, errors.join('; '));
    await ctx.close();
  });

  // ── 2. Phone ───────────────────────────────────────────────────────────
  for (const theme of ['light', 'dark']) {
    await step('375x560 ' + theme + ': every chart inside the screen, no sideways scroll', async () => {
      const { ctx, page, errors } = await newCtx({ viewport: { width: 375, height: 560 }, theme });
      await page.goto(BASE + '/#/analytics?tab=owners&oopen=trends', { waitUntil: 'domcontentloaded' });
      await shown(page);
      await charts(page);
      assert((await page.$$('.own-an-sec[data-sec="trends"] .own-an-chart')).length === 3, 'three charts');
      await page.locator('.own-an-sec[data-sec="trends"]').scrollIntoViewIfNeeded();
      const out = await outside(page, '.own-an-sec[data-sec="trends"]');
      assert(out.length === 0, 'outside the screen: ' + JSON.stringify(out));
      assert(await sideways(page) <= 0, 'sideways scroll ' + await sideways(page));
      const h = await page.$eval('.own-an-svg', (s) => s.getBoundingClientRect().height);
      assert(h >= 100, 'chart height ' + h);
      const tiny = await page.$$eval('.own-an-sec[data-sec="trends"] .own-an-xaxis span, .own-an-sec[data-sec="trends"] .own-an-legend-item', (es) => es.filter((e) => parseFloat(getComputedStyle(e).fontSize) < 11).length);
      assert(tiny === 0, tiny + ' labels under 11 px');
      await shot(page, '.own-an-sec[data-sec="trends"]', 'm4-trends-375-' + theme);
      assert(errors.length === 0, errors.join('; '));
      await ctx.close();
    });
  }

  // ── 2b. axe on the drawn charts ────────────────────────────────────────
  await step('axe: the drawn Trends section has no violations of the CI ruleset, 1200x900 and 375x812, light and dark', async () => {
    const { AxeBuilder } = require('@axe-core/playwright');
    const { RULES_DESKTOP, RULES_MOBILE } = require('./test-a11y-axe-1668.js');
    const found = [];
    for (const vp of [{ width: 1200, height: 900, rules: RULES_DESKTOP }, { width: 375, height: 812, rules: RULES_MOBILE }]) {
      for (const theme of ['light', 'dark']) {
        const { ctx, page, errors } = await newCtx({ viewport: { width: vp.width, height: vp.height }, theme });
        await page.goto(BASE + '/#/analytics?tab=owners&oopen=trends', { waitUntil: 'domcontentloaded' });
        await shown(page);
        await charts(page);
        await page.waitForTimeout(300);
        const r = await new AxeBuilder({ page }).include('.own-an-sec[data-sec="trends"]').withRules(vp.rules).analyze();
        r.violations.forEach((v) => found.push(vp.width + ' ' + theme + ' ' + v.id + ': ' + v.nodes.slice(0, 3).map((n) => n.target.join(' ')).join(', ')));
        assert(errors.length === 0, errors.join('; '));
        await ctx.close();
      }
    }
    assert(found.length === 0, found.join(' | '));
  });

  // ── 3. A failed trend ──────────────────────────────────────────────────
  await step('a trend failure (500) shows the error note; the rest of the tab is intact', async () => {
    const { ctx, page, errors } = await newCtx({ trendStatus: 500 });
    await page.goto(BASE + '/#/analytics?tab=owners', { waitUntil: 'domcontentloaded' });
    await shown(page);
    await openTrends(page);
    await page.waitForSelector('.own-an-trend-error', { timeout: 15000 });
    assert(await page.$eval('.own-an-trend-error', (e) => e.textContent) === 'Could not load the trends.', 'error text');
    assert(!(await page.$('.own-an-chart')), 'a chart without data');
    const secs = await page.$$eval('.own-an-sec', (ss) => ss.map((s) => s.dataset.sec));
    assert(JSON.stringify(secs) === JSON.stringify(['summary', 'owners', 'coverage', 'completeness', 'trends', 'details']), 'sections ' + JSON.stringify(secs));
    assert(await page.$eval('.own-an-owner-name', (e) => e.textContent) === 'Anna', 'the owner list');
    assert(!(await page.$('.own-an-error:not(.own-an-trend-error)')), 'the whole tab failed');
    assert(errors.length === 0, errors.join('; '));
    await ctx.close();
  });

  // ── 4. A late trend ────────────────────────────────────────────────────
  await step('a slow trend answer that lands after the user left the tab draws nothing', async () => {
    const { ctx, rec, page, errors } = await newCtx({ trendDelayMs: 1500 });
    await page.goto(BASE + '/#/analytics?tab=owners', { waitUntil: 'domcontentloaded' });
    await shown(page);
    await openTrends(page);
    await page.waitForSelector('.own-an-trend-loading');
    await page.click('.tab-btn[data-tab="topology"]');
    await page.waitForTimeout(2200);
    assert(rec.trend === 1, rec.trend + ' trend requests');
    assert(!(await page.$('.own-an-chart, .own-an-trend-error, .own-an-sec[data-sec="trends"]')), 'the trend was drawn after leaving the tab');
    assert(!/oopen=/.test(await page.evaluate(() => location.hash)), 'oopen kept on another tab');
    assert(await page.$eval('.tab-btn.active', (b) => b.dataset.tab) === 'topology', 'the active tab changed');
    assert(errors.length === 0, errors.join('; '));
    await ctx.close();
  });

  // ── 5. The admin Summary ───────────────────────────────────────────────
  for (const [vp, theme] of [[{ width: 375, height: 560 }, 'light'], [{ width: 1280, height: 800 }, 'dark']]) {
    await step('admin Summary ' + vp.width + 'x' + vp.height + ' ' + theme + ': the admin chart from the summary answer', async () => {
      const { ctx, rec, page, errors } = await newCtx({ viewport: vp, theme });
      await page.goto(BASE + '/#/tools/node-owners?view=summary', { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('[data-testid="owners-admin-key"]', { timeout: 15000 });
      await page.fill('[data-testid="owners-admin-key"]', ADMIN_KEY);
      await page.keyboard.press('Enter');
      const sec = '[data-testid="owners-summary-trends"]';
      await page.waitForSelector(sec + ' .own-an-chart[data-chart="admin"]', { timeout: 15000 });
      const keys = await page.$$eval(sec + ' .own-an-chart', (fs) => fs.map((f) => f.dataset.chart));
      assert(JSON.stringify(keys) === '["links","coverage","edits","admin"]', 'charts ' + JSON.stringify(keys));
      const legend = await page.$$eval(sec + ' .own-an-chart[data-chart="admin"] .own-an-legend-item', (ls) => ls.map((l) => l.textContent));
      assert(JSON.stringify(legend) === '["Accounts","Open objections","Pending photos"]', 'admin legend ' + JSON.stringify(legend));
      const name = await page.$eval(sec + ' .own-an-chart[data-chart="admin"] svg.own-an-svg', (s) => s.getAttribute('aria-label'));
      assert(/^Accounts and open work\. Accounts 20 on /.test(name), 'admin name ' + name);
      const xs = await page.$eval(sec + ' .own-an-chart[data-chart="admin"] .own-an-xfirst', (e) => e.textContent);
      assert(xs === FIRST_SNAPSHOT, 'admin chart starts at the first snapshot: ' + xs);
      assert(rec.trend === 0, 'the summary asked for the public trend');
      assert(rec.summary === 1, rec.summary + ' summary requests');
      await page.locator(sec).scrollIntoViewIfNeeded();
      const out = await outside(page, sec);
      assert(out.length === 0, 'outside the screen: ' + JSON.stringify(out));
      assert(await sideways(page) <= 0, 'sideways scroll');
      await shot(page, sec, 'm4-admin-trends-' + vp.width + '-' + theme);
      assert(errors.length === 0, errors.join('; '));
      await ctx.close();
    });
  }

  await browser.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
