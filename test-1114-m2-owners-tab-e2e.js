/**
 * E2E (#1114 M2): the public Analytics Owners tab and the account page's
 * owner-list opt-in, against a running server with the CI fixture.
 *
 * The CI server runs with owner accounts off, so:
 *   - case 1 uses the REAL GET /api/analytics/owners and /api/account/config
 *     (enabled: false): the deep link opens the tab, which says accounts are
 *     off, and the Owners button stays hidden;
 *   - the others answer /api/analytics/owners with Playwright in the
 *     server's shape (OwnerAnalyticsResponse, cmd/server/owner_analytics.go),
 *     paginating by the request's sort/offset/limit like the server, and
 *     /api/account/config with enabled: true. Which links count (opt-in,
 *     consent, hidden nodes, the name rule) is pinned on the server by
 *     TestOwnerAnalytics1114_*;
 *   - the account page's /api/account* routes are answered like the server
 *     (202 queued, applied on the request status poll), as in
 *     test-1018-m2a-links-e2e.js.
 *
 * Asserts:
 *   1. real endpoint, accounts off: tab=owners deep link, the "not enabled"
 *      note, the Owners button hidden, one request;
 *   2. desktop 1440x900 dark: the summary cards, proof and method rows (code
 *      in the name and admin login only, in the folded More numbers since
 *      #1188), owners per node, coverage overall and per area (since #1188
 *      the areas with an owner as bars, owned nodes first, area links to the
 *      node filter; the table folded on every width, the area without an
 *      owner behind a checkbox), the layer
 *      select writing olayer=, completeness, activity, the owner list with
 *      a named and an anonymous row, tier chips on the tier variables (a
 *      live override repaints), markup in a name or a node name stays text;
 *   3. deep links and pagination: osort=name&opage=2 asks for sort=name and
 *      offset=50 and restores the page; Next/Previous write opage= and ask
 *      for the right offset; the sort select resets the page; a page past
 *      the end shows the last page; another tab drops olayer/osort/opage;
 *   4. a slow answer that lands after the user left the tab is dropped;
 *   4b. (fix round F1/F2) the owner list is fetched again on each view (no
 *      page cache), and page 1's late answer never replaces page 2 asked
 *      for after it;
 *   5. phone 375x560 light and dark, cold start on Home with real taps:
 *      More → Analytics → Owners → Next, the area table folded (a tap on its
 *      summary opens it), every box inside the screen, no
 *      sideways scroll;
 *   5b. axe: the CI ruleset on the drawn tab, desktop and phone, light and
 *      dark, zero violations;
 *   6. the account page at 375x560 (light and dark): both tiers get the
 *      checkbox with the new label; an old-label opt-in is unticked with its
 *      note; ticking posts {showPublic: true, consent: 1} and the re-read
 *      shows it ticked; unticking posts {showPublic: false} without consent;
 *      "Stop showing the count" withdraws the old opt-in.
 *
 * Usage:
 *   BASE_URL=http://localhost:13700 node test-1114-m2-owners-tab-e2e.js
 *   E2E_SHOTS=/some/dir … also writes screenshots for browser validation.
 */
'use strict';
const path = require('path');
const { chromium } = require('playwright');
const { tapWhenSettled } = require('./tests/e2e-tap');

const BASE = process.env.BASE_URL || 'http://localhost:13581';
const SHOTS = process.env.E2E_SHOTS || '';
const XSS = '<img src=x onerror="window.__xss=1">';
const hex = (i) => i.toString(16).padStart(2, '0').repeat(32);

// 120 listed owners: owner 0 named with markup, owner 1 anonymous; the
// rest named "Owner NNN". Most nodes first: owner i has 3 nodes for i < 10.
const OWNERS = [];
for (let i = 0; i < 120; i++) {
  const anon = i === 1;
  const nodes = [{ pubkey: hex(i % 250), name: i === 0 ? 'Mast ' + XSS : 'Node ' + i, role: i % 7 === 0 ? 'room' : 'repeater', tier: i % 2 ? 'self_reported' : 'verified' }];
  if (i < 10) nodes.push({ pubkey: hex((i + 100) % 250), name: 'Second ' + i, role: 'repeater', tier: 'verified' }, { pubkey: hex((i + 200) % 250), name: 'Third ' + i, role: 'repeater', tier: 'verified' });
  OWNERS.push({ name: anon ? '' : i === 0 ? 'Anna ' + XSS : 'Owner ' + String(i).padStart(3, '0'), anonymous: anon, nodeCount: nodes.length, nodes });
}
const BY_NAME = OWNERS.slice().sort((a, b) => (a.anonymous - b.anonymous) || a.name.toLowerCase().localeCompare(b.name.toLowerCase()));

function base() {
  return {
    enabled: true,
    totals: { owners: 130, linkedNodes: 150, links: 170, publicOwners: 120, publicLinks: 140 },
    tiers: { verifiedLinks: 90, selfReportedLinks: 80, nodesWithVerified: 70, nodesSelfReportedOnly: 80 },
    methods: [{ method: 'manual', links: 90 }, { method: 'admin_login', links: 80 }],
    ownersPerNode: { one: 140, two: 8, threeToFive: 2 },
    coverage: {
      overall: { activeRepeaters: 200, ownedActiveRepeaters: 60, activeRooms: 20, ownedActiveRooms: 5, verifiedActive: 30, ownedNotActive: 9 },
      layers: [
        { layer: 'kommune', param: 'kommune', rows: [
          { code: '0751', name: 'Aarhus', activeRepeaters: 10, ownedActiveRepeaters: 5, activeRooms: 0, ownedActiveRooms: 0, verifiedActive: 2, ownedNotActive: 0 },
          { code: '0101', name: 'København', activeRepeaters: 8, ownedActiveRepeaters: 1, activeRooms: 2, ownedActiveRooms: 1, verifiedActive: 1, ownedNotActive: 1 },
          { code: '0147', name: 'Frederiksberg', activeRepeaters: 0, ownedActiveRepeaters: 0, activeRooms: 0, ownedActiveRooms: 0, verifiedActive: 0, ownedNotActive: 0 },
        ] },
        { layer: 'landsdel', param: 'landsdel', rows: [
          { code: '1', name: 'Byen København', activeRepeaters: 4, ownedActiveRepeaters: 4, activeRooms: 0, ownedActiveRooms: 0, verifiedActive: 4, ownedNotActive: 0 },
        ] },
        { layer: 'region', param: 'dkregion', rows: [] },
      ],
    },
    completeness: { ownedNodes: 65, withStation: 40, hardware: 30, antenna: 25, height: 20, txPower: 10, power: 15, directionalAntennas: 4, direction: 3, nodesWithPhotos: 5, approvedPhotos: 7, unownedWithStation: 6 },
    activity: { last7d: { newLinks: 3, linkEdits: 4, advertEdits: 1 }, last30d: { newLinks: 12, linkEdits: 20, advertEdits: 5 } },
    generatedAt: '2026-12-03T00:00:00Z',
  };
}
// answerFor is the server's page for a request URL (ownerAnalyticsPass.page).
function answerFor(url) {
  const q = new URL(url).searchParams;
  const sort = q.get('sort') === 'name' ? 'name' : 'nodes';
  let offset = Math.max(0, parseInt(q.get('offset') || '0', 10) || 0);
  let limit = parseInt(q.get('limit') || '50', 10) || 50;
  limit = Math.min(200, Math.max(1, limit));
  const rows = sort === 'name' ? BY_NAME : OWNERS;
  const r = base();
  const off = Math.min(offset, rows.length);
  r.owners = { total: rows.length, named: 119, anonymous: 1, sort, offset, limit, rows: rows.slice(off, off + limit) };
  return r;
}

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.stack || e)); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }
const pathOf = (url) => new URL(url).pathname;
const json = (r, status, body) => r.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) }).catch(() => {});

(async () => {
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
  console.log(`\n=== #1114 M2 Analytics Owners tab and the owner-list opt-in against ${BASE} ===\n`);

  // o.real: the real owners endpoint and account config; o.delayMs: hold
  // the routed owners answer back.
  async function newCtx(o) {
    o = o || {};
    const touch = !!o.touch;
    const ctx = await browser.newContext({ viewport: o.viewport || { width: 1440, height: 900 }, hasTouch: touch, isMobile: touch });
    const rec = { owners: [] };
    await ctx.route((u) => pathOf(u) === '/api/analytics/owners', async (r) => {
      rec.owners.push(r.request().url());
      if (o.real) return r.continue();
      if (o.delayMs) await new Promise((res) => setTimeout(res, o.delayMs));
      const d = o.delayFor ? o.delayFor(r.request().url()) : 0;
      if (d) await new Promise((res) => setTimeout(res, d));
      return json(r, 200, answerFor(r.request().url()));
    });
    if (!o.real && !o.account) {
      await ctx.route((u) => pathOf(u) === '/api/account/config', (r) => json(r, 200, { enabled: true, available: true, sessionDays: 30, loginCodeMinutes: 15, maxMyNodes: 200 }));
    }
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
    return { ctx, rec };
  }
  async function newPage(ctx) {
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    return { page, errors };
  }
  const shot = async (page, name) => { if (SHOTS) { await page.waitForTimeout(300); await page.screenshot({ path: path.join(SHOTS, name + '.png'), fullPage: true }); } };
  const shown = (page) => page.waitForSelector('.own-an[data-own-tab="owners"]', { state: 'visible', timeout: 15000 });
  const hash = (page) => page.evaluate(() => location.hash);
  const pageText = (page) => page.$eval('.own-an-page', (e) => e.textContent);
  const vw = (page) => page.viewportSize().width;
  const sideways = (page) => page.evaluate((w) => document.scrollingElement.scrollWidth - w, vw(page));
  const outside = (page) => page.evaluate((w) => Array.from(document.querySelectorAll('.own-an-sec, .own-an tr, .own-an-owner, .own-an-node, .own-an-card, .own-an-pager .btn, .own-an-control'))
    .map((e) => [e.className || e.tagName, e.getBoundingClientRect()]).filter(([, b]) => b.width && (b.left < -0.5 || b.right > w + 0.5))
    .map(([c, b]) => c + ' ' + Math.round(b.left) + '..' + Math.round(b.right)), vw(page));
  const offsetOf = (url) => new URL(url).searchParams.get('offset') + '/' + new URL(url).searchParams.get('sort');

  // ── 1. The real endpoint ─────────────────────────────────────────────
  await step('real endpoint, accounts off: the deep link says so and the Owners button stays hidden', async () => {
    const api = await (await fetch(BASE + '/api/analytics/owners')).json();
    const cfg = await (await fetch(BASE + '/api/account/config')).json();
    assert(api.enabled === false && cfg.enabled === false, 'the fixture server runs with accounts on: ' + JSON.stringify(cfg));
    const { ctx, rec } = await newCtx({ real: true, theme: 'dark' });
    const { page, errors } = await newPage(ctx);
    await page.goto(BASE + '/#/analytics?tab=owners', { waitUntil: 'domcontentloaded' });
    await shown(page);
    assert(/not enabled/.test(await page.$eval('.own-an-off', (e) => e.textContent)), 'no accounts-off note');
    assert(!(await page.$('.own-an-sec')), 'sections drawn with accounts off');
    await page.waitForTimeout(500);
    assert(await page.$eval('.tab-btn[data-tab="owners"]', (b) => b.hidden), 'the Owners button shows with accounts off');
    assert(rec.owners.length === 1, rec.owners.length + ' requests');
    assert(errors.length === 0, errors.join('; '));
    await ctx.close();
  });

  // ── 2. Desktop: every section ─────────────────────────────────────────
  await step('desktop 1440x900 dark: totals, methods, coverage, completeness, activity, the owner list as text', async () => {
    const { ctx, rec } = await newCtx({ theme: 'dark' });
    const { page, errors } = await newPage(ctx);
    await page.goto(BASE + '/#/analytics?tab=owners', { waitUntil: 'domcontentloaded' });
    await shown(page);
    await page.waitForFunction(() => !document.querySelector('.tab-btn[data-tab="owners"]').hidden);
    assert(await page.$eval('.tab-btn.active', (b) => b.dataset.tab) === 'owners', 'Owners is not the active tab');
    const cards = await page.$$eval('.own-an-card', (cs) => cs.map((c) => c.dataset.key + ':' + c.querySelector('.own-an-value').textContent));
    assert(JSON.stringify(cards) === JSON.stringify(['owners:130', 'publicOwners:120', 'linkedNodes:150', 'coverage:30%']), JSON.stringify(cards));
    const proof = await page.$$eval('.own-an-sec[data-sec="details"] .own-an-kv:not(.own-an-methods) tr', (rs) => rs.map((r) => r.dataset.key + ':' + r.cells[1].textContent)).then((x) => x.filter((k) => /^(links|notActive):/.test(k)));
    assert(JSON.stringify(proof) === JSON.stringify(['links:170', 'notActive:9']), 'links and owned-not-active in More numbers: ' + JSON.stringify(proof));
    const methods = await page.$$eval('.own-an-methods tr', (rs) => rs.map((r) => r.dataset.key + ':' + r.textContent));
    assert(JSON.stringify(methods) === JSON.stringify(['manual:Code in the name90', 'admin_login:Admin login80']), JSON.stringify(methods));
    assert(!/browser/i.test(await page.$eval('.own-an-sec[data-sec="details"]', (s) => s.textContent)), 'a browser method is shown');
    // #1188 M3: one meter and a line of repeaters, room servers and
    // verified owners; the areas with an owner as bars, owned nodes first.
    const cov = await page.$eval('.own-an-sec[data-sec="coverage"]', (s) => [s.querySelector('.own-an-cov-total .own-an-bar-text').textContent, s.querySelector('.own-an-cov-parts').textContent]);
    assert(JSON.stringify(cov) === JSON.stringify(['65 of 220 (30%)', 'Repeaters 60 of 200 (30%) · Room servers 5 of 20 (25%) · Verified owner 30 of 220 (14%)']), JSON.stringify(cov));
    const bars = await page.$$eval('.own-an-area-bars .own-an-bar', (bs) => bs.map((b) => [b.dataset.key, b.querySelector('a').getAttribute('href'), b.querySelector('.own-an-bar-text').textContent]));
    assert(JSON.stringify(bars) === JSON.stringify([['0751', '#/nodes?kommune=0751', '5 of 10 · 50%'], ['0101', '#/nodes?kommune=0101', '2 of 10 · 20%']]), JSON.stringify(bars));
    const areas = await page.$$eval('.own-an-areas-table tbody tr', (rs) => rs.map((r) => [r.dataset.code, r.querySelector('a').getAttribute('href'), r.cells[3].textContent]));
    assert(JSON.stringify(areas) === JSON.stringify([['0751', '#/nodes?kommune=0751', '50%'], ['0101', '#/nodes?kommune=0101', '20%']]), JSON.stringify(areas));
    // #1188: the area table is folded on every width; the area without an
    // owner waits behind the checkbox.
    assert(!(await page.$eval('details.own-an-areas-fold', (d) => d.open)), 'the area table is open by default');
    await page.click('.own-an-areas-sum');
    await page.waitForFunction(() => /[?&]oopen=areas\b/.test(location.hash));
    assert(await page.$eval('.own-an-areas-sum', (e) => e.textContent) === 'All kommuner as a table · 2 with active nodes', 'summary ' + await page.$eval('.own-an-areas-sum', (e) => e.textContent));
    const aligns = await page.$$eval('.own-an-areas-table tbody tr:first-child td.own-an-num, .own-an-kv td.own-an-num', (cs) => cs.map((c) => getComputedStyle(c).textAlign));
    assert(aligns.length > 3 && aligns.every((a) => a === 'right'), 'numbers are not right-aligned under their headers: ' + JSON.stringify(aligns));
    const rowCodes = () => page.$$eval('.own-an-areas-table tbody tr', (rs) => rs.map((r) => r.dataset.code));
    assert(await page.$eval('label[for="ownAnEmpty"]', (l) => l.textContent) === 'Show the 1 kommune without an owner', 'checkbox text');
    await page.check('#ownAnEmpty');
    assert(JSON.stringify(await rowCodes()) === '["0751","0101","0147"]' && /[?&]oempty=1\b/.test(await hash(page)), 'the checkbox does not show the area without an owner: ' + JSON.stringify(await rowCodes()));
    await page.uncheck('#ownAnEmpty');
    assert(JSON.stringify(await rowCodes()) === '["0751","0101"]' && !/oempty=/.test(await hash(page)), 'the checkbox does not hide it again');
    const layers = await page.$$eval('#ownAnLayer option', (os) => os.map((x) => x.value));
    assert(JSON.stringify(layers) === JSON.stringify(['kommune', 'landsdel', 'dkregion']), JSON.stringify(layers));
    await page.selectOption('#ownAnLayer', 'landsdel');
    await page.waitForSelector('.own-an-areas-table[data-layer="landsdel"]');
    assert(/[?&]olayer=landsdel\b/.test(await hash(page)), 'hash ' + await hash(page));
    const comp = await page.$$eval('.own-an-sec[data-sec="completeness"] .own-an-bar', (rs) => rs.map((r) => r.dataset.key + ':' + r.querySelector('.own-an-bar-text').textContent));
    assert(comp[0] === 'hardware:30 of 65 (46%)' && comp.length === 6, JSON.stringify(comp));
    const station = await page.$eval('.own-an-sec[data-sec="completeness"]', (s) => [s.querySelector('.own-an-fold-hint').textContent, s.querySelector('.own-an-station-note').textContent]);
    assert(station[0] === '40 of 65 owned nodes have some (62%)' && /^Direction: 3 of 4 \(75%\) of the directional antennas\. 7 approved photos in all\. 6 repeaters and room servers/.test(station[1]), JSON.stringify(station));
    const act = await page.$$eval('.own-an-activity tbody tr', (rs) => rs.map((r) => r.dataset.key + ':' + r.cells[1].textContent + '/' + r.cells[2].textContent));
    assert(JSON.stringify(act) === JSON.stringify(['newLinks:3/12', 'linkEdits:4/20', 'advertEdits:1/5']), JSON.stringify(act));
    // The owner list.
    assert(await page.$eval('.own-an-sec[data-sec="owners"] .own-an-total', (e) => e.textContent) === '120', 'owner total');
    const first = await page.$$eval('.own-an-owner', (ls) => ls.slice(0, 2).map((l) => [l.dataset.anonymous, l.querySelector('.own-an-owner-name').textContent, l.querySelector('.own-an-n').textContent]));
    assert(JSON.stringify(first) === JSON.stringify([['0', 'Anna ' + XSS, '3 nodes'], ['1', 'Anonymous owner', '3 nodes']]), JSON.stringify(first));
    const node = await page.$eval('.own-an-owner .own-an-node', (n) => [n.querySelector('a').getAttribute('href'), n.querySelector('a').textContent, n.querySelector('.own-an-node-role').textContent, n.querySelector('.own-an-tier').dataset.tier]);
    assert(JSON.stringify(node) === JSON.stringify(['#/nodes/' + hex(0), 'Mast ' + XSS, 'Room server', 'verified']), JSON.stringify(node));
    assert(await page.evaluate(() => !window.__xss && !document.querySelector('.own-an img')), 'markup became an element');
    const chip = () => page.$eval('.own-an-tier[data-tier="verified"]', (s) => getComputedStyle(s).color);
    const css = await page.evaluate(() => { const p = document.createElement('i'); p.style.color = 'var(--status-green-text)'; document.body.appendChild(p); const c = getComputedStyle(p).color; p.remove(); return c; });
    assert(await chip() === css, 'verified chip ' + await chip() + ' vs --status-green-text ' + css);
    await page.evaluate(() => document.documentElement.style.setProperty('--status-green-text', 'rgb(1, 2, 3)'));
    assert(await chip() === 'rgb(1, 2, 3)', 'a --status-green-text override does not repaint');
    await page.evaluate(() => document.documentElement.style.removeProperty('--status-green-text'));
    assert(/Owners 1–50 of 120 · page 1 of 3/.test(await pageText(page)), await pageText(page));
    assert(await sideways(page) <= 0, 'sideways scroll');
    await shot(page, 'm2-owners-desktop-dark');
    // A node link opens the node page.
    await page.click('.own-an-node a[href="#/nodes/' + hex(0) + '"]');
    await page.waitForFunction((pk) => location.hash.indexOf('#/nodes/' + pk) === 0, hex(0));
    assert(rec.owners.length === 1, rec.owners.length + ' owner requests');
    assert(errors.length === 0, errors.join('; '));
    await ctx.close();
  });

  // ── 3. Deep links and pagination ──────────────────────────────────────
  await step('deep links and pagination: osort/opage restore, Next/Previous, sort resets the page, past the end, tab switch drops the keys', async () => {
    const { ctx, rec } = await newCtx({});
    const { page, errors } = await newPage(ctx);
    await page.goto(BASE + '/#/analytics?tab=owners&osort=name&opage=2&olayer=landsdel', { waitUntil: 'domcontentloaded' });
    await shown(page);
    assert(offsetOf(rec.owners[0]) === '50/name', 'first request ' + rec.owners[0]);
    assert(/Owners 51–100 of 120 · page 2 of 3/.test(await pageText(page)), await pageText(page));
    assert(await page.$eval('#ownAnSort', (s) => s.value) === 'name', 'the sort select');
    assert(await page.$eval('#ownAnLayer', (s) => s.value) === 'landsdel', 'the layer select');
    assert(await page.$eval('.own-an-list', (l) => l.start) === 51, 'the list numbering');
    const firstName = await page.$eval('.own-an-owner-name', (e) => e.textContent);
    assert(firstName === BY_NAME[50].name, firstName + ' vs ' + BY_NAME[50].name);
    await page.click('.own-an-next');
    await page.waitForFunction(() => /page 3 of 3/.test(document.querySelector('.own-an-page').textContent));
    assert(/[?&]opage=3\b/.test(await hash(page)) && /[?&]osort=name\b/.test(await hash(page)), 'hash ' + await hash(page));
    assert(offsetOf(rec.owners[rec.owners.length - 1]) === '100/name', 'next request ' + rec.owners[rec.owners.length - 1]);
    assert(await page.$eval('.own-an-next', (b) => b.disabled), 'Next on the last page');
    assert((await page.$$('.own-an-owner')).length === 20, 'rows on the last page');
    // The last row is the anonymous owner (anonymous last by name).
    assert(await page.$eval('.own-an-owner:last-child .own-an-owner-name', (e) => e.textContent) === 'Anonymous owner', 'anonymous last by name');
    await page.click('.own-an-prev');
    await page.waitForFunction(() => /page 2 of 3/.test(document.querySelector('.own-an-page').textContent));
    assert(/[?&]opage=2\b/.test(await hash(page)), 'hash ' + await hash(page));
    await page.selectOption('#ownAnSort', 'nodes');
    await page.waitForFunction(() => /page 1 of 3/.test(document.querySelector('.own-an-page').textContent));
    const h = await hash(page);
    assert(!/osort=|opage=/.test(h) && /olayer=landsdel/.test(h), 'defaults stay out of the hash: ' + h);
    assert(offsetOf(rec.owners[rec.owners.length - 1]) === '0/nodes', 'sort request ' + rec.owners[rec.owners.length - 1]);
    assert(await page.$eval('.own-an-owner-name', (e) => e.textContent) === 'Anna ' + XSS, 'most nodes first');
    await page.click('.tab-btn[data-tab="overview"]');
    await page.waitForFunction(() => !/tab=owners/.test(location.hash));
    assert(!/olayer=|osort=|opage=/.test(await hash(page)), 'keys kept on another tab: ' + await hash(page));
    assert(!(await page.$('.own-an')), 'the owners view survives the switch');
    // A page past the end shows the last page.
    await page.goto(BASE + '/#/analytics?tab=owners&opage=9', { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => document.querySelector('.own-an-page') && /page 3 of 3/.test(document.querySelector('.own-an-page').textContent), null, { timeout: 15000 });
    assert(/[?&]opage=3\b/.test(await hash(page)), 'hash ' + await hash(page));
    assert(errors.length === 0, errors.join('; '));
    await ctx.close();
  });

  // ── 4. A late answer ─────────────────────────────────────────────────
  await step('a slow answer that lands after the user left the tab is dropped', async () => {
    const { ctx } = await newCtx({ delayMs: 1500 });
    const { page, errors } = await newPage(ctx);
    await page.goto(BASE + '/#/analytics', { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => { const b = document.querySelector('.tab-btn[data-tab="owners"]'); return b && !b.hidden; }, null, { timeout: 15000 });
    await page.click('.tab-btn[data-tab="owners"]');
    await page.waitForSelector('.own-an-loading');
    await page.click('.tab-btn[data-tab="topology"]');
    await page.waitForTimeout(2200);
    assert(!(await page.$('.own-an')), 'the owners view was drawn over another tab');
    assert(await page.$eval('.tab-btn.active', (b) => b.dataset.tab) === 'topology', 'the active tab changed');
    assert(errors.length === 0, errors.join('; '));
    await ctx.close();
  });

  // ── 4b. Fix round F1/F2: no client cache; a late older answer ─────────
  await step('the owner list is re-read on each view, and a page answer that lands after a newer page is dropped', async () => {
    // Page 1 by name is slow; every other answer is at once.
    const slow = (u) => { const q = new URL(u).searchParams; return q.get('sort') === 'name' && q.get('offset') === '0' ? 1500 : 0; };
    const { ctx, rec } = await newCtx({ delayFor: slow });
    const { page, errors } = await newPage(ctx);
    await page.goto(BASE + '/#/analytics?tab=owners', { waitUntil: 'domcontentloaded' });
    await shown(page);
    await page.waitForFunction(() => !document.querySelector('.tab-btn[data-tab="owners"]').hidden);
    assert(rec.owners.length === 1, rec.owners.length + ' requests on the first view');
    // F1: back on the tab within seconds, the list is asked for again (a
    // withdrawn opt-in must not linger in a page cache).
    await page.click('.tab-btn[data-tab="overview"]');
    await page.waitForFunction(() => !document.querySelector('.own-an'));
    await page.click('.tab-btn[data-tab="owners"]');
    await shown(page);
    assert(rec.owners.length === 2, rec.owners.length + ' requests after coming back: the page served a cached owner list');
    // F2: sort by name (page 1, slow), then Next (page 2, at once). Page 2
    // is drawn first; page 1's late answer must not replace it.
    await page.selectOption('#ownAnSort', 'name');
    await page.waitForFunction(() => document.querySelector('.own-an-owners-slot').getAttribute('aria-busy') === 'true');
    await page.click('.own-an-next');
    await page.waitForFunction(() => /page 2 of 3/.test(document.querySelector('.own-an-page').textContent));
    await page.waitForTimeout(2200); // the slow page 1 answer has landed
    assert(rec.owners.length === 4, rec.owners.length + ' requests');
    assert(/Owners 51–100 of 120 · page 2 of 3/.test(await pageText(page)), 'a late answer replaced the newer page: ' + await pageText(page));
    const firstName = await page.$eval('.own-an-owner-name', (e) => e.textContent);
    assert(firstName === BY_NAME[50].name, firstName + ' vs ' + BY_NAME[50].name);
    assert(/[?&]opage=2\b/.test(await hash(page)) && /[?&]osort=name\b/.test(await hash(page)), 'hash ' + await hash(page));
    assert(errors.length === 0, errors.join('; '));
    await ctx.close();
  });

  // ── 5. Phone ─────────────────────────────────────────────────────────
  for (const theme of ['light', 'dark']) {
    await step('phone 375x560 ' + theme + ', cold start on Home, real taps: Owners and Next fit the screen', async () => {
      const { ctx, rec } = await newCtx({ viewport: { width: 375, height: 560 }, touch: true, theme });
      const { page, errors } = await newPage(ctx);
      const tap = (sel, minH) => tapWhenSettled(page, sel, { minHeight: minH });
      await page.goto(BASE + '/#/home', { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('[data-bottom-nav-tab="more"]', { timeout: 15000 });
      await tap('[data-bottom-nav-tab="more"]');
      await tap('[data-bottom-nav-more-route="analytics"]');
      await page.waitForFunction(() => { const b = document.querySelector('.tab-btn[data-tab="owners"]'); return b && !b.hidden; }, null, { timeout: 15000 });
      await tap('.tab-btn[data-tab="owners"]', 24);
      await shown(page);
      assert(/[?&]tab=owners\b/.test(await hash(page)), 'hash ' + await hash(page));
      // Fix round F3: on a phone the area table starts folded, so the owner
      // list is not behind every area; a real tap on the summary opens it.
      assert(!(await page.$eval('details.own-an-areas-fold', (d) => d.open)), 'the area table is open on a phone');
      const foldExtra = () => page.$eval('details.own-an-areas-fold', (d) => Math.round(d.getBoundingClientRect().height - d.querySelector('summary').getBoundingClientRect().height));
      assert(await foldExtra() <= 1, 'the folded table takes ' + await foldExtra() + ' px');
      await tap('.own-an-areas-sum', 44);
      await page.waitForFunction(() => document.querySelector('details.own-an-areas-fold').open);
      assert(await foldExtra() > 40, 'the tapped fold shows no table: ' + await foldExtra() + ' px');
      await tap('.own-an-areas-sum', 44);
      await page.waitForFunction(() => !document.querySelector('details.own-an-areas-fold').open);
      let out = await outside(page);
      assert(out.length === 0, 'boxes outside the screen: ' + JSON.stringify(out));
      assert(await sideways(page) <= 0, 'sideways scroll');
      await shot(page, 'm2-owners-375-' + theme);
      await tap('.own-an-next');
      await page.waitForFunction(() => /page 2 of 3/.test(document.querySelector('.own-an-page').textContent));
      assert(/[?&]opage=2\b/.test(await hash(page)), 'hash ' + await hash(page));
      assert(offsetOf(rec.owners[rec.owners.length - 1]) === '50/nodes', 'request ' + rec.owners[rec.owners.length - 1]);
      out = await outside(page);
      assert(out.length === 0, 'boxes outside the screen on page 2: ' + JSON.stringify(out));
      assert(await sideways(page) <= 0, 'sideways scroll on page 2');
      assert(errors.length === 0, errors.join('; '));
      await ctx.close();
    });
  }

  // ── 5b. axe on the drawn tab ─────────────────────────────────────────
  // The CI axe gate (test-a11y-axe-1668.js) sees only the accounts-off note
  // on the fixture server; this runs its ruleset on the whole tab.
  await step('axe: the drawn tab has no violations of the CI ruleset, 1200x900 and 375x812, light and dark', async () => {
    const { AxeBuilder } = require('@axe-core/playwright');
    const { RULES_DESKTOP, RULES_MOBILE } = require('./test-a11y-axe-1668.js');
    const found = [];
    for (const vp of [{ width: 1200, height: 900, rules: RULES_DESKTOP }, { width: 375, height: 812, rules: RULES_MOBILE }]) {
      for (const theme of ['light', 'dark']) {
        const { ctx } = await newCtx({ viewport: { width: vp.width, height: vp.height }, theme });
        const { page, errors } = await newPage(ctx);
        await page.goto(BASE + '/#/analytics?tab=owners', { waitUntil: 'domcontentloaded' });
        await shown(page);
        await page.waitForTimeout(500);
        const r = await new AxeBuilder({ page }).include('.own-an').withRules(vp.rules).analyze();
        r.violations.forEach((v) => found.push(vp.width + ' ' + theme + ' ' + v.id + ': ' + v.nodes.slice(0, 3).map((n) => n.target.join(' ')).join(', ')));
        assert(errors.length === 0, errors.join('; '));
        await ctx.close();
      }
    }
    assert(found.length === 0, found.join(' | '));
  });

  // ── 6. The account page's opt-in ──────────────────────────────────────
  const HILL = '11'.repeat(32), RIDGE = '33'.repeat(32);
  // #1617: the short label; its help text keeps the owner list and the count.
  const LABEL = 'Show me publicly as owner';
  for (const theme of ['light', 'dark']) {
    await step('account 375x560 ' + theme + ': both tiers get the new label; consent 1 round trip; old opt-in told apart and withdrawn', async () => {
      const { ctx } = await newCtx({ viewport: { width: 375, height: 560 }, touch: true, theme, account: true });
      const st = {
        links: {
          [HILL]: { tier: 'verified', method: 'manual', name: 'Hilltop', showPublic: true, showPublicConsent: 0 },
          [RIDGE]: { tier: 'self_reported', method: 'admin_login', name: 'Ridge', showPublic: false, showPublicConsent: 0 },
        },
        posts: [], queued: {},
      };
      const L = (i) => String(i).padStart(32, '0');
      await ctx.route((u) => pathOf(u).startsWith('/api/account') || /^\/api\/nodes\/[0-9a-f]{64}\/owners$/.test(pathOf(u)), (r) => {
        const req = r.request();
        const p = pathOf(req.url());
        const m = req.method();
        if (/\/owners$/.test(p)) return json(r, 200, { verifiedOwners: 0 });
        if (p === '/api/account/config') return json(r, 200, { enabled: true, available: true, sessionDays: 30, loginCodeMinutes: 15, maxMyNodes: 200 });
        if (p === '/api/account' && m === 'GET') {
          return json(r, 200, {
            identityPrefix: 'a1b2c3d4', identityName: 'Anna T-Echo', signedInAt: Date.now(),
            myNodes: [], limits: { maxMyNodes: 200, maxOwnersPerNode: 5, maxNodesPerCode: 20, maxLinkedNodes: 200, objectionDays: 30 },
            links: Object.keys(st.links).map((pk, i) => Object.assign({ pubkey: pk, role: 'repeater', linkId: L(i + 1), linkedAt: Date.UTC(2026, 10, 1), objectionOpen: false, coOwners: [] }, st.links[pk])),
            notices: [], unreadNotices: 0,
          });
        }
        const vis = /^\/api\/account\/links\/([0-9a-f]{64})\/visibility$/.exec(p);
        if (vis && m === 'POST') {
          const body = JSON.parse(req.postData() || '{}');
          st.posts.push({ pk: vis[1], body });
          const id = 'f0000000000000' + String(st.posts.length).padStart(2, '0');
          st.queued[id] = { polls: 0, apply: () => { st.links[vis[1]].showPublic = body.showPublic; st.links[vis[1]].showPublicConsent = body.showPublic ? (body.consent || 0) : 0; } };
          return json(r, 202, { requestId: id });
        }
        const q = /^\/api\/account\/requests\/([0-9a-f]{16})$/.exec(p);
        if (q && st.queued[q[1]]) {
          const x = st.queued[q[1]];
          if (++x.polls < 2) return json(r, 200, { status: 'queued' });
          if (!x.applied) { x.applied = true; x.apply(); }
          return json(r, 200, { status: 'done' });
        }
        return json(r, 404, { error: 'Not found' });
      });
      const { page, errors } = await newPage(ctx);
      const card = (pk) => '[data-testid="account-owner-card"][data-pubkey="' + pk + '"]';
      const box = (pk) => card(pk) + ' [data-testid="account-show-public"]';
      await page.goto(BASE + '/#/account?tab=links', { waitUntil: 'domcontentloaded' });
      await page.waitForSelector(card(RIDGE), { timeout: 15000 });
      // #1617: each node is a closed row; open both to reach the opt-in.
      for (const pk of [HILL, RIDGE]) await tapWhenSettled(page, card(pk) + ' [data-testid="account-owner-toggle"]');
      for (const pk of [HILL, RIDGE]) {
        const t = await page.$eval(card(pk) + ' label.acct-check', (l) => l.textContent.trim());
        assert(t === LABEL, 'label on ' + pk.slice(0, 4) + ': ' + t);
        const help = await page.$eval(box(pk), (b) => (document.getElementById(b.getAttribute('aria-describedby')) || {}).textContent || '');
        assert(/public owner list/.test(help) && /owner count on the node page/.test(help), 'help text on ' + pk.slice(0, 4) + ': ' + help);
      }
      assert(!(await page.isChecked(box(HILL))), 'an old-label opt-in is ticked under the new label');
      assert(/only the “N verified owners” count/.test(await page.$eval(card(HILL) + ' [data-testid="account-show-public-legacy"]', (e) => e.textContent)), 'no legacy note');
      assert(!(await page.$(card(RIDGE) + ' [data-testid="account-show-public-legacy"]')), 'a legacy note without an opt-in');
      await shot(page, 'm2-account-optin-375-' + theme);
      // Self-reported: opt in.
      await tapWhenSettled(page, card(RIDGE) + ' label.acct-check');
      await page.waitForFunction((s) => document.querySelector(s) && document.querySelector(s).checked && !document.querySelector(s).disabled, box(RIDGE), { timeout: 20000 });
      await page.waitForFunction(() => /Saved: you are shown as an owner/.test((document.querySelector('[data-testid="account-links-status"]') || {}).textContent || ''), null, { timeout: 20000 });
      assert(JSON.stringify(st.posts[0]) === JSON.stringify({ pk: RIDGE, body: { showPublic: true, consent: 1 } }), 'opt-in body ' + JSON.stringify(st.posts[0]));
      assert(st.links[RIDGE].showPublicConsent === 1, 'not applied');
      // Opt out again: no consent in the body.
      await tapWhenSettled(page, card(RIDGE) + ' label.acct-check');
      await page.waitForFunction((s) => document.querySelector(s) && !document.querySelector(s).checked && !document.querySelector(s).disabled, box(RIDGE), { timeout: 20000 });
      await page.waitForFunction(() => /not shown publicly/.test((document.querySelector('[data-testid="account-links-status"]') || {}).textContent || ''), null, { timeout: 20000 });
      assert(JSON.stringify(st.posts[1]) === JSON.stringify({ pk: RIDGE, body: { showPublic: false } }), 'opt-out body ' + JSON.stringify(st.posts[1]));
      // The old opt-in: withdraw it.
      await tapWhenSettled(page, card(HILL) + ' [data-testid="account-show-public-stop"]');
      await page.waitForFunction((s) => !document.querySelector(s + ' [data-testid="account-show-public-legacy"]'), card(HILL), { timeout: 20000 });
      assert(JSON.stringify(st.posts[2]) === JSON.stringify({ pk: HILL, body: { showPublic: false } }), 'withdraw body ' + JSON.stringify(st.posts[2]));
      assert(st.links[HILL].showPublic === false, 'the old opt-in was not withdrawn');
      const w = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      assert(w <= 1, 'the page scrolls sideways by ' + w);
      assert(errors.length === 0, errors.join('; '));
      await ctx.close();
    });
  }

  await browser.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
