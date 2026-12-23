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
 *   M2 (order, folds, summary, owner list first)
 *   5. the DOM order of [data-sec] (the owner list before coverage); the
 *      owner list starts within the first screen below the tab bar; the
 *      folds start closed; four summary cards; Owner A's 9 nodes show 5
 *      and "Show all 9 nodes" opens the rest (no request); no pager for one
 *      page, the footer links to the account page; no sideways scroll;
 *      every summary, button and select at least 44 px tall on the phone;
 *   6. oopen=station,details opens those folds and survives a reload; a
 *      fold toggle writes oopen= and asks for nothing.
 *   M3 (coverage)
 *   7. the total meter and its line; the 5 owned kommuner as bars, owned
 *      nodes first, each meter as wide as its share; the order select
 *      (oasort=) and the table's header buttons (aria-sort, the select
 *      follows); the folded table shows the owned areas only until the
 *      checkbox (oempty=1) adds the 94 others, those without active nodes
 *      last; the map link per layer; no request for any of it; 44 px tap
 *      targets on the phone;
 *   8. olayer + oasort + oempty open the table and survive a reload;
 *   9. 14 owned kommuner show 10 bars and "Show all 14" (focus moves to
 *      the first new bar); none shows "No area has an owner yet.";
 *  10. everything open: axe with the CI ruleset, no sideways scroll.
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
// o.ownedK: kommuner with an owner (default 5).
function ownersBody(o) {
  o = o || {};
  return {
    enabled: true,
    totals: { owners: 4, linkedNodes: 15, links: 15, publicOwners: 3, publicLinks: 14 },
    tiers: { verifiedLinks: 7, selfReportedLinks: 8, nodesWithVerified: 7, nodesSelfReportedOnly: 8 },
    methods: [{ method: 'manual', links: 7 }, { method: 'admin_login', links: 8 }],
    ownersPerNode: { one: 15, two: 0, threeToFive: 0 },
    coverage: {
      overall: { activeRepeaters: 1344, ownedActiveRepeaters: 15, activeRooms: 68, ownedActiveRooms: 0, verifiedActive: 7, ownedNotActive: 0 },
      layers: [
        { layer: 'kommune', param: 'kommune', rows: areaRows('k', 99, 86, o.ownedK == null ? 5 : o.ownedK) },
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

  // o.snaps: coverage snapshot days in the trend (default 2); o.ownedK:
  // kommuner with an owner (default 5).
  async function newCtx(vp, theme, o) {
    o = o || {};
    const touch = vp.width < 600;
    const ctx = await browser.newContext({ viewport: vp, hasTouch: touch, isMobile: touch });
    const rec = { owners: [], trend: 0 };
    await ctx.route((u) => pathOf(u) === '/api/analytics/owners', (r) => { rec.owners.push(r.request().url()); return json(r, 200, ownersBody(o)); });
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
      // #1192 F7: every hash a hashchange went to, so a tap's navigation can
      // be asserted even when a page rewrites the hash right after (the
      // Nodes page's dagi-filter.js drops an area code it does not know).
      window.__e2eHashes = [];
      window.addEventListener('hashchange', (e) => { try { window.__e2eHashes.push(new URL(e.newURL).hash); } catch (_) {} });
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
      const linksSince = iso(END - 2 * DAY);
      const want = 'A chart appears once it has 7 days of data. Links: 3 days so far (since ' + linksSince + '). Coverage: 2 daily snapshots so far. Station edits: 3 days so far (since ' + iso(END - 2 * DAY) + ').';
      assert(note === want, 'gate note\n  got  ' + note + '\n  want ' + want);
      assert(!(await page.$('.own-an-chart')), 'a chart drawn under the gate');
      assert(/[?&]oopen=trends\b/.test(await hash(page)), 'hash ' + await hash(page));
      // The drawn body is kept across a close and reopen (#1192 F5): a fold
      // toggle draws nothing, so the very same node must still be there.
      await page.evaluate(() => { window.__e2eTrendBody = document.querySelector('.own-an-trend-body'); });
      assert(await page.evaluate(() => !!window.__e2eTrendBody), 'no .own-an-trend-body after opening');
      await tap(page, '.own-an-sec[data-sec="trends"] summary');
      await page.waitForFunction(() => !/oopen=/.test(location.hash));
      await tap(page, '.own-an-sec[data-sec="trends"] summary');
      await page.waitForTimeout(300);
      const kept = await page.evaluate(() => {
        const b = document.querySelector('.own-an-trend-body');
        return { same: b === window.__e2eTrendBody, connected: window.__e2eTrendBody.isConnected, busy: !!document.querySelector('.own-an-sec[data-sec="trends"] [aria-busy]') };
      });
      assert(kept.same && kept.connected && !kept.busy, 'trend body redrawn on reopen ' + JSON.stringify(kept));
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

  // ── M2.5 Order, folds, the owner list ────────────────────────────────
  const ORDER = ['summary', 'owners', 'coverage', 'completeness', 'trends', 'details'];
  for (const [vp, theme] of SIZES) {
    await step(label(vp, theme) + ': the owner list right under the summary, the folds closed, the cap, no pager, no sideways scroll', async () => {
      const { ctx, rec, page, errors } = await newCtx(vp, theme);
      await page.goto(BASE + '/#/analytics?tab=owners', { waitUntil: 'domcontentloaded' });
      await shown(page);
      const order = await page.$$eval('.own-an [data-sec]', (ss) => ss.map((x) => x.dataset.sec));
      assert(JSON.stringify(order) === JSON.stringify(ORDER), 'order ' + JSON.stringify(order));
      const m = await page.evaluate(() => {
        const top = (e) => e.getBoundingClientRect().top + window.scrollY;
        const tabs = document.querySelector('.tab-btn[data-tab="owners"]').parentNode;
        return { tabsBottom: Math.round(tabs.getBoundingClientRect().bottom + window.scrollY), owners: Math.round(top(document.querySelector('[data-sec="owners"]'))),
          coverage: Math.round(top(document.querySelector('[data-sec="coverage"]'))), page: document.scrollingElement.scrollHeight,
          content: Math.round(document.querySelector('.own-an').getBoundingClientRect().height) };
      });
      const below = m.owners - m.tabsBottom;
      console.log('    ' + label(vp, theme) + ': owner list ' + below + ' px below the tab bar, content ' + m.content + ' px, page ' + m.page + ' px');
      assert(below >= 0 && below < (vp === PHONE ? vp.height : vp.height / 2), 'owner list ' + below + ' px below the tab bar');
      assert(m.owners < m.coverage, 'the owner list after coverage');
      for (const sec of ['completeness', 'trends', 'details']) assert(!(await isOpen(page, sec)), sec + ' open by default');
      assert(!(await page.$eval('details.own-an-areas-fold', (d) => d.open)), 'the area table open by default');
      const cards = await page.$$eval('.own-an-card', (cs) => cs.map((c) => c.dataset.key + ':' + c.querySelector('.own-an-value').textContent + ':' + c.querySelector('.own-an-hint').textContent));
      assert(JSON.stringify(cards) === JSON.stringify(['owners:4:accounts with a linked node', 'publicOwners:3:chose to be on the list below', 'linkedNodes:15:repeaters and room servers', 'coverage:1%:15 of 1412 active']), JSON.stringify(cards));
      // The cap: 5 of Owner A's 9 nodes, then the button.
      const first = '.own-an-owner:first-child';
      // Drawn, not just flagged: a display rule can beat the hidden attribute.
      const visible = () => page.$$eval(first + ' .own-an-node', (ns) => ns.filter((n) => n.getBoundingClientRect().height > 0).length);
      assert(await visible() === 5, await visible() + ' of 9 nodes visible');
      assert(await page.$eval(first + ' .own-an-more-nodes', (b) => b.textContent + '|' + b.getAttribute('aria-expanded')) === 'Show all 9 nodes|false', 'the cap button');
      assert((await page.$$('.own-an-owner:nth-child(2) .own-an-more-nodes')).length === 0, 'a button for 3 nodes');
      // #1529: a text link close under the last row, not a boxed button, and
      // its 44 px tap area never lies over the row above.
      const link = await page.$eval(first + ' .own-an-more-nodes', (b) => {
        const cs = getComputedStyle(b), own = b.closest('.own-an-owner');
        const rows = [...own.querySelectorAll('.own-an-node')].filter((n) => n.getBoundingClientRect().height > 0);
        const last = rows[rows.length - 1].getBoundingClientRect(), box = b.getBoundingClientRect();
        const next = own.nextElementSibling.querySelector('.own-an-owner-head').getBoundingClientRect();
        return { border: cs.borderTopWidth, bg: cs.backgroundColor, takes: own.getBoundingClientRect().bottom - last.bottom,
          above: box.top - last.bottom, below: next.top - box.bottom, height: b.offsetHeight };
      });
      assert(link.border === '0px' && /rgba\(0, 0, 0, 0\)|transparent/.test(link.bg), 'boxed: ' + JSON.stringify(link));
      const tiers = await page.$$eval('.own-an-tier', (ts) => ts.map((t) => [t.textContent, t.dataset.tier, getComputedStyle(t).borderTopWidth, getComputedStyle(t).fontSize, getComputedStyle(t).paddingLeft].join('|')));
      assert(JSON.stringify([...new Set(tiers)].sort()) === '["Self-reported|self_reported|1px|10px|5px","Verified|verified|1px|10px|5px"]', 'the tier badges: ' + JSON.stringify([...new Set(tiers)]));
      assert(link.takes <= 34, 'takes ' + link.takes + ' px of the list');
      assert(link.above >= 0 && link.below >= 0, 'the tap area lies over a neighbour: ' + JSON.stringify(link));
      assert(link.height >= 44, 'tap area ' + link.height + ' px');
      // What a finger hits, not the box: every other pixel down the link.
      const hits = await page.$eval(first + ' .own-an-more-nodes', (b) => {
        b.scrollIntoView({ block: 'center' });
        const r = b.getBoundingClientRect(); let n = 0, all = 0;
        for (let y = r.top + 1; y < r.bottom; y += 2) { all++; if (document.elementFromPoint(r.left + 10, y) === b) n++; }
        return [n, all];
      });
      assert(hits[0] === hits[1] && hits[1] >= 22, 'only ' + hits[0] + ' of ' + hits[1] + ' points down the link hit it');
      // By keyboard: Tab from the last node shown reaches it, Enter and Space toggle it.
      await page.focus(first + ' .own-an-node:nth-child(5) a');
      await page.keyboard.press('Tab');
      const ring = await page.evaluate(() => { const e = document.activeElement, cs = getComputedStyle(e); return e.className + '|' + e.tagName + '|' + cs.outlineStyle + '|' + cs.outlineWidth; });
      assert(ring === 'own-an-more own-an-more-nodes|BUTTON|solid|2px', 'focus after Tab: ' + ring);
      await page.keyboard.press('Enter');
      assert(await visible() === 9, 'Enter does not open the rest');
      await page.keyboard.press('Space');
      assert(await visible() === 5, 'Space does not fold them again');
      await tap(page, first + ' .own-an-more-nodes');
      assert(await visible() === 9, await visible() + ' of 9 nodes visible after Show all');
      assert(await page.$eval(first + ' .own-an-more-nodes', (b) => b.textContent + '|' + b.getAttribute('aria-expanded')) === 'Show fewer nodes|true', 'the open cap button');
      await tap(page, first + ' .own-an-more-nodes');
      assert(await visible() === 5, 'Show fewer nodes does not fold them again');
      // One page: no pager; the footer.
      assert(!(await page.$('.own-an-pager')), 'a pager for one page');
      const foot = await page.$eval('.own-an-owner-foot', (f) => [f.textContent, f.querySelector('a').getAttribute('href')]);
      assert(JSON.stringify(foot) === JSON.stringify(['Owners 1–3 of 3. Add your own node', '#/account?tab=links']), JSON.stringify(foot));
      assert(!/Account names are never shown/.test(await page.$eval('.own-an', (e) => e.textContent)), 'the account-name sentence is back');
      assert(await page.evaluate((w) => document.scrollingElement.scrollWidth <= w, vp.width), 'sideways scroll ' + await page.evaluate(() => document.scrollingElement.scrollWidth));
      if (vp === PHONE) {
        // offsetHeight: the layout box, not a tapped button's :active scale.
        const small = await page.$$eval('.own-an summary, .own-an button, .own-an select', (es) => es.filter((e) => e.getClientRects().length).map((e) => [e.className || e.tagName, e.offsetHeight]).filter(([, hh]) => hh < 44));
        assert(small.length === 0, 'tap targets under 44 px: ' + JSON.stringify(small));
      }
      assert(rec.owners.length === 1 && rec.trend === 0, rec.owners.length + ' owners and ' + rec.trend + ' trend requests');
      await shot(page, 'm2-default-' + vp.width + '-' + theme);
      assert(errors.length === 0, errors.join('; '));
      await ctx.close();
    });
  }

  // ── M2.6 oopen for the folds ──────────────────────────────────────────
  await step('oopen=station,details opens those folds and survives a reload; a toggle writes oopen and asks for nothing', async () => {
    const { ctx, rec, page, errors } = await newCtx(PHONE, 'light');
    await page.goto(BASE + '/#/analytics?tab=owners&oopen=details,bogus,station', { waitUntil: 'domcontentloaded' });
    await shown(page);
    assert(await isOpen(page, 'completeness') && await isOpen(page, 'details') && !(await isOpen(page, 'trends')), 'the folds');
    await page.reload({ waitUntil: 'domcontentloaded' });
    await shown(page);
    assert(await isOpen(page, 'completeness') && await isOpen(page, 'details'), 'lost on reload');
    const bars = await page.$$eval('.own-an-sec[data-sec="completeness"] .own-an-bar', (bs) => bs.map((b) => b.dataset.key + ':' + b.querySelector('.own-an-bar-text').textContent));
    assert(bars.length === 6 && bars[3] === 'power:10 of 15 (67%)' && bars[5] === 'photos:1 of 15 (7%)', JSON.stringify(bars));
    const note = await page.$eval('.own-an-station-note', (e) => e.textContent);
    assert(note === 'Direction: no directional antennas yet. 1 approved photo in all. 1 repeater or room server without an owner has station data too.', note);
    await tap(page, '.own-an-sec[data-sec="details"] summary');
    await page.waitForFunction(() => /[?&]oopen=station(&|$)/.test(location.hash));
    await tap(page, '.own-an-areas-sum');
    await page.waitForFunction(() => /[?&]oopen=areas(%2C|,)station(&|$)/.test(location.hash));
    assert(rec.owners.length === 2 && rec.trend === 0, rec.owners.length + ' owners (one per load) and ' + rec.trend + ' trend requests');
    assert(errors.length === 0, errors.join('; '));
    await ctx.close();
  });

  // ── M3.7 Coverage: bars, order, table, checkbox ───────────────────────
  for (const [vp, theme] of SIZES) {
    await step(label(vp, theme) + ': the owned areas as bars, the order select and header buttons, the checkbox, no request', async () => {
      const { ctx, rec, page, errors } = await newCtx(vp, theme);
      await page.goto(BASE + '/#/analytics?tab=owners', { waitUntil: 'domcontentloaded' });
      await shown(page);
      const sec = '.own-an-sec[data-sec="coverage"]';
      const total = await page.$eval(sec, (s) => [s.querySelector('.own-an-cov-total .own-an-bar-text').textContent, s.querySelector('.own-an-cov-parts').textContent, s.querySelector('.own-an-areas-head').textContent]);
      assert(JSON.stringify(total) === JSON.stringify(['15 of 1412 (1%)', 'Repeaters 15 of 1344 (1%) · Room servers 0 of 68 (0%) · Verified owner 7 of 1412 (<1%)', 'Areas with an owner · 5 of 86 kommuner']), JSON.stringify(total));
      const bars = () => page.$$eval(sec + ' .own-an-area-bars .own-an-bar', (bs) => bs.map((b) => b.dataset.key + ' ' + b.querySelector('.own-an-bar-text').textContent));
      // areaRows: k000 1 of 6 (+1 room), k001 2 of 12, k002 3 of 19, k003 4 of 26, k004 1 of 33.
      assert(JSON.stringify(await bars()) === JSON.stringify(['k003 4 of 26 · 15%', 'k002 3 of 19 · 16%', 'k001 2 of 12 · 17%', 'k000 1 of 6 · 17%', 'k004 1 of 33 · 3%']), 'owned order ' + JSON.stringify(await bars()));
      // Each bar's meter is as wide as its share of the row.
      const fill = await page.$eval(sec + ' .own-an-area-bars .own-an-bar .own-an-meter', (m) => m.firstChild.getBoundingClientRect().width / m.getBoundingClientRect().width);
      assert(Math.abs(fill - 4 / 26) < 0.01, 'meter ' + fill);
      await page.selectOption('#ownAnAreaSort', 'share');
      assert((await bars())[0] === 'k001 2 of 12 · 17%' && /[?&]oasort=share\b/.test(await hash(page)), 'share order ' + JSON.stringify(await bars()) + ' ' + await hash(page));
      // The table: folded; the header buttons sort it and say so.
      assert(!(await page.$eval('details.own-an-areas-fold', (d) => d.open)), 'the table open by default');
      await tap(page, '.own-an-areas-sum');
      assert(await page.$eval('.own-an-areas-sum', (e) => e.textContent) === 'All kommuner as a table · 86 with active nodes', 'table summary');
      const sorted = () => page.$$eval('.own-an-areas-table thead th', (ts) => ts.map((t) => t.getAttribute('aria-sort') || '-'));
      assert(JSON.stringify(await sorted()) === '["-","-","-","descending"]', 'aria-sort ' + JSON.stringify(await sorted()));
      await tap(page, '.own-an-th-btn[data-sort="active"]');
      assert(JSON.stringify(await sorted()) === '["-","descending","-","-"]', 'aria-sort after Active ' + JSON.stringify(await sorted()));
      assert(await page.$eval('#ownAnAreaSort', (x) => x.value) === 'active' && /[?&]oasort=active\b/.test(await hash(page)), 'the select and the URL follow the header');
      await tap(page, '.own-an-th-btn[data-sort="name"]');
      assert(JSON.stringify(await sorted()) === '["ascending","-","-","-"]', 'aria-sort after Area');
      const rows = () => page.$$eval('.own-an-areas-table tbody tr', (rs) => rs.map((r) => r.dataset.code));
      assert(JSON.stringify(await rows()) === '["k000","k001","k002","k003","k004"]', 'the owned areas by name ' + JSON.stringify(await rows()));
      assert(await page.$eval('label[for="ownAnEmpty"]', (l) => l.textContent) === 'Show the 94 kommuner without an owner', 'checkbox');
      await tap(page, 'label[for="ownAnEmpty"]');
      await page.waitForFunction(() => /[?&]oempty=1\b/.test(location.hash));
      const all = await rows();
      assert(all.length === 99 && all[0] === 'k000' && all[98] === 'k098' && all.indexOf('k085') < all.indexOf('k086'), 'every kommune, those without active nodes last: ' + all.length);
      assert(await page.$eval('.own-an-map-link', (a) => a.getAttribute('href')) === '#/analytics?tab=dagi-areas&layer=kommune&map=1', 'map link');
      await page.selectOption('#ownAnLayer', 'dkregion');
      assert(await page.$eval('.own-an-map-link', (a) => a.getAttribute('href')) === '#/analytics?tab=dagi-areas&layer=region&map=1', 'region map link');
      assert(await page.$eval(sec + ' .own-an-areas-head', (e) => e.textContent) === 'Areas with an owner · 2 of 5 regioner', 'region head');
      assert(rec.owners.length === 1 && rec.trend === 0, rec.owners.length + ' owners and ' + rec.trend + ' trend requests after sorting and filtering');
      assert(await page.evaluate((w) => document.scrollingElement.scrollWidth <= w, vp.width), 'sideways scroll');
      if (vp === PHONE) {
        const small = await page.$$eval('.own-an-sec[data-sec="coverage"] summary, .own-an-sec[data-sec="coverage"] button, .own-an-sec[data-sec="coverage"] select, .own-an-check', (es) => es.filter((e) => e.getClientRects().length).map((e) => [e.className || e.tagName, e.offsetHeight]).filter(([, hh]) => hh < 44));
        assert(small.length === 0, 'tap targets under 44 px: ' + JSON.stringify(small));
        // #1192 F4: the area links in the bars and "Areas on the map" own a
        // 44 px tap area on a phone; their text stays as it is.
        const links = sec + ' a.own-an-bar-label, ' + sec + ' a.own-an-map-link';
        const probe = await page.$$eval(links, (as) => as.map((a) => {
          a.scrollIntoView({ block: 'center' });
          const r = a.getBoundingClientRect();
          const cx = r.left + r.width / 2;
          const hit = (y) => { const e = document.elementFromPoint(cx, y); return !!e && (e === a || a.contains(e)); };
          return { text: a.textContent, h: Math.round(r.height), w: Math.round(r.width), top: hit(r.top + 2), bottom: hit(r.bottom - 2) };
        }));
        assert(probe.length >= 3, 'area links found: ' + JSON.stringify(probe));
        const bad = probe.filter((x) => x.h < 44 || x.w < 44 || !x.top || !x.bottom);
        assert(bad.length === 0, 'area links under a 44 px tap area: ' + JSON.stringify(bad));
        assert(probe[probe.length - 1].text === 'Areas on the map', 'map link text ' + JSON.stringify(probe[probe.length - 1]));
      } else {
        // Desktop keeps the compact text-height links.
        const hs = await page.$$eval(sec + ' a.own-an-bar-label, ' + sec + ' a.own-an-map-link', (as) => as.map((a) => Math.round(a.getBoundingClientRect().height)));
        assert(hs.length >= 3 && hs.every((x) => x < 30), 'desktop link heights ' + JSON.stringify(hs));
      }
      await shot(page, 'm3-coverage-' + vp.width + '-' + theme);
      if (vp === PHONE) {
        // A real tap 3 px above the link's bottom edge (outside the text line) follows it.
        const first = await page.$(sec + ' .own-an-area-bars a.own-an-bar-label');
        await first.scrollIntoViewIfNeeded();
        const href = await first.getAttribute('href');
        const box = await first.boundingBox();
        await page.touchscreen.tap(box.x + Math.min(10, box.width / 2), box.y + box.height - 3);
        // Wait for the hashchange to href, not for location.hash: dagi-filter.js
        // strips the mock area code (unknown to the fixture server) with
        // replaceState some 50 ms later (#1192 F7).
        await page.waitForFunction((hr) => (window.__e2eHashes || []).indexOf(hr) >= 0, href, { timeout: 5000 });
        assert((await hash(page)).startsWith('#/nodes'), 'the tap did not open Nodes: ' + await hash(page));
      }
      assert(errors.length === 0, errors.join('; '));
      await ctx.close();
    });
  }

  await step('olayer, oasort and oempty deep links open the table and survive a reload', async () => {
    const { ctx, page, errors } = await newCtx(DESK, 'dark');
    await page.goto(BASE + '/#/analytics?tab=owners&olayer=landsdel&oasort=active&oempty=1', { waitUntil: 'domcontentloaded' });
    await shown(page);
    for (let i = 0; i < 2; i++) {
      assert(await page.$eval('details.own-an-areas-fold', (d) => d.open), 'the table is folded');
      const st = await page.evaluate(() => [document.querySelector('#ownAnLayer').value, document.querySelector('#ownAnAreaSort').value, document.querySelector('#ownAnEmpty').checked,
        document.querySelectorAll('.own-an-areas-table tbody tr').length, document.querySelector('.own-an-areas-table').dataset.layer]);
      assert(JSON.stringify(st) === '["landsdel","active",true,11,"landsdel"]', 'state ' + JSON.stringify(st) + ' (' + i + ')');
      if (!i) { await page.reload({ waitUntil: 'domcontentloaded' }); await shown(page); }
    }
    assert(errors.length === 0, errors.join('; '));
    await ctx.close();
  });

  await step('14 owned areas show 10 bars and "Show all 14"; no owned area says so', async () => {
    const { ctx, rec, page, errors } = await newCtx(PHONE, 'light', { ownedK: 14 });
    await page.goto(BASE + '/#/analytics?tab=owners', { waitUntil: 'domcontentloaded' });
    await shown(page);
    const vis = () => page.$$eval('.own-an-area-bars .own-an-bar', (bs) => bs.filter((b) => b.getBoundingClientRect().height > 0).length);
    assert(await vis() === 10, await vis() + ' bars visible');
    assert(await page.$eval('.own-an-more-areas', (b) => b.textContent) === 'Show all 14', 'the button');
    const gap = await page.evaluate(() => { const r = (q) => document.querySelector(q).getBoundingClientRect(); const cs = getComputedStyle(document.querySelector('.own-an-more-areas')); return { border: cs.borderTopWidth, bg: cs.backgroundColor, h: r('.own-an-more-areas').height, below: r('details.own-an-areas-fold').top - r('.own-an-more-areas').bottom }; });
    assert(gap.border === '0px' && gap.bg === 'rgba(0, 0, 0, 0)', 'the areas button is boxed: ' + JSON.stringify(gap));
    assert(gap.h >= 44 && gap.below >= 0, 'the areas link lies over the table fold: ' + JSON.stringify(gap));
    await tap(page, '.own-an-more-areas');
    assert(await vis() === 14 && !(await page.$('.own-an-more-areas')), 'Show all');
    assert(await page.evaluate(() => document.activeElement && document.activeElement.closest('.own-an-bar') && document.activeElement.closest('.own-an-bar').dataset.key), 'focus is lost');
    await page.selectOption('#ownAnAreaSort', 'name');
    assert(await vis() === 14, 'a re-sort hid the bars Show all opened');
    assert(rec.owners.length === 1, rec.owners.length + ' owners requests');
    await ctx.close();
    const none = await newCtx(DESK, 'light', { ownedK: 0 });
    await none.page.goto(BASE + '/#/analytics?tab=owners', { waitUntil: 'domcontentloaded' });
    await shown(none.page);
    assert(await none.page.$eval('.own-an-no-areas', (e) => e.textContent) === 'No area has an owner yet.', 'the note');
    assert(!(await none.page.$('.own-an-area-bars .own-an-bar')), 'bars without an owner');
    assert(errors.length === 0 && none.errors.length === 0, errors.concat(none.errors).join('; '));
    await none.ctx.close();
  });

  // ── Everything open: axe, no sideways scroll ───────────────────────────
  await step('everything open (oopen=areas,station,trends,details): axe with the CI ruleset, 375x560 touch and 1280x800, light and dark', async () => {
    const { AxeBuilder } = require('@axe-core/playwright');
    const { RULES_DESKTOP, RULES_MOBILE } = require('./test-a11y-axe-1668.js');
    const found = [];
    for (const [vp, theme] of SIZES) {
      const { ctx, page, errors } = await newCtx(vp, theme, { snaps: 8 });
      await page.goto(BASE + '/#/analytics?tab=owners&oopen=areas,station,trends,details', { waitUntil: 'domcontentloaded' });
      await shown(page);
      await page.waitForSelector('.own-an-chart[data-chart="coverage"]', { timeout: 15000 });
      for (const sec of ['completeness', 'trends', 'details']) assert(await isOpen(page, sec), sec + ' closed');
      await page.waitForTimeout(300);
      const r = await new AxeBuilder({ page }).include('.own-an').withRules(vp === PHONE ? RULES_MOBILE : RULES_DESKTOP).analyze();
      r.violations.forEach((v) => found.push(label(vp, theme) + ' ' + v.id + ': ' + v.nodes.slice(0, 3).map((n) => n.target.join(' ')).join(', ')));
      assert(await page.evaluate((w) => document.scrollingElement.scrollWidth <= w, vp.width), label(vp, theme) + ' sideways scroll');
      const h = await page.evaluate(() => document.scrollingElement.scrollHeight);
      console.log('    ' + label(vp, theme) + ': everything open, page ' + h + ' px');
      await shot(page, 'm3-all-open-' + vp.width + '-' + theme);
      assert(errors.length === 0, errors.join('; '));
      await ctx.close();
    }
    assert(found.length === 0, found.join(' | '));
  });

  await browser.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
