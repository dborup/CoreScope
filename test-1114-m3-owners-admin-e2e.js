/**
 * E2E (#1114 M3): the Summary section of Tools → Node owners
 * (#/tools/node-owners?view=summary), against a running server with the CI
 * fixture.
 *
 * The CI server runs with accounts off, so /api/admin/owner-analytics and
 * /api/admin/account-links are answered by Playwright in the shapes of
 * cmd/server/owner_analytics_admin.go and accounts_links.go; nothing is
 * written anywhere.
 *
 * Asserts:
 *   1. the ?view=summary deep link opens the key form; after Unlock the
 *      summary shows the totals, the open objections, the pending photos
 *      with both counts and the recent changes, sent with X-API-Key;
 *   2. the key is never in the URL, localStorage, sessionStorage or a
 *      cookie;
 *   3. server strings are text: a node name with markup draws no element
 *      and runs nothing;
 *   4. Lock forgets the key and hides the summary; a 401 asks for the key
 *      again and says so;
 *   5. "Decide them in the list" opens ?filter=objections and asks for the
 *      links with an open objection; the Summary button goes back; with no
 *      open objection there is no such button;
 *   5b. in Summary only the Summary button is pressed, and Refresh fetches
 *      the summary again (not the links);
 *   5c. a server with owner accounts off ({enabled: false}) says so and
 *      draws no totals or sections;
 *   6. a summary answer that arrives after the view was left draws nothing;
 *   7. 375x560 in light and dark: nothing scrolls sideways, the section
 *      buttons are at least 44 px tall where the theme sizes them; desktop
 *      1280x800: Tools → Node owners → Summary sets ?view=summary.
 *
 * Usage:
 *   BASE_URL=http://localhost:13700 node test-1114-m3-owners-admin-e2e.js
 * Optional: SCREENSHOT_DIR=<dir> writes the PR screenshots.
 */
'use strict';
const { chromium } = require('playwright');
const path = require('path');

const BASE = process.env.BASE_URL || 'http://localhost:13700';
const SHOT_DIR = process.env.SCREENSHOT_DIR || '';
const ADMIN_KEY = 'e2e-admin-key-strong-enough-1114';
const K = (c) => c.repeat(64);
const L = (i) => String(i).padStart(32, '0');
const XSS = '<img src=x onerror="window.__xss1114=1">Evil';

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.stack || e)); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }
const pathOf = (u) => new URL(u).pathname;

function summaryBody(noObjections) {
  const now = Date.now();
  const body = {
    enabled: true,
    totals: { owners: 7, linkedNodes: 6, links: 10, publicOwners: 5, publicLinks: 6 },
    openObjections: { count: 2, rows: [
      { id: L(91), linkId: L(4), pubkey: K('1'), nodeName: XSS, byAccountId: L(201), byDisplayName: 'Objector One', reason: 'default_password', createdAt: now - 3600e3 },
      { id: L(92), linkId: L(5), pubkey: K('2'), nodeName: 'Ridge', byAccountId: L(202), byDisplayName: '', reason: 'not_an_owner', createdAt: now - 7200e3 },
    ] },
    pendingPhotos: { count: 3, nodes: 2, rows: [
      { photoId: 'c000000000000004', requestId: 'b000000000000002', pubkey: K('2'), nodeName: 'Ridge', createdAt: now - 3600e3 },
      { photoId: 'c000000000000005', requestId: 'b000000000000001', pubkey: K('1'), nodeName: XSS, createdAt: now - 7200e3 },
      { photoId: 'c000000000000003', requestId: 'b000000000000001', pubkey: K('1'), nodeName: XSS, createdAt: now - 9000e3 },
    ] },
    recentChanges: [
      { kind: 'station_edit', at: now - 600e3, id: 'b000000000000008', pubkey: K('3'), nodeName: 'Island', via: 'advert' },
      { kind: 'linked', at: now - 1200e3, id: L(7), pubkey: K('2'), nodeName: 'Ridge', accountId: L(203), displayName: 'Charlie', tier: 'verified', method: 'manual' },
      { kind: 'link_ended', at: now - 1800e3, id: L(6), pubkey: K('2'), nodeName: 'Ridge', accountId: L(203), displayName: 'Charlie', tier: 'self_reported', method: 'admin_login', status: 'upgraded', endedBy: 'upgrade' },
    ],
    generatedAt: new Date(now).toISOString(),
  };
  if (noObjections) body.openObjections = { count: 0, rows: [] };
  return body;
}

(async () => {
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
  console.log(`\n=== #1114 M3 owner summary against ${BASE} ===\n`);

  async function newCtx(theme, viewport) {
    const mobile = viewport.width < 600;
    const ctx = await browser.newContext({ viewport, hasTouch: mobile, isMobile: mobile });
    await ctx.addInitScript((t) => {
      try {
        if (!sessionStorage.getItem('e2e-init')) {
          sessionStorage.setItem('e2e-init', '1');
          localStorage.setItem('meshcore-theme', t);
          localStorage.setItem('meshcore-user-level', 'experienced');
          for (const h of ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh']) localStorage.setItem('meshcore-gesture-hints-' + h, 'seen');
        }
      } catch (_) {}
    }, theme);
    const rec = { keys: [], summaryGets: 0, linkQueries: [], status: 200, hold: null, noObjections: false, accountsOff: false };
    const json = (r, status, body) => r.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    // The Node Owners page and its Tools card need owner accounts on (#1170).
    await ctx.route((u) => pathOf(u) === '/api/account/config', (r) => json(r, 200, { enabled: true, available: true, sessionDays: 30, loginCodeMinutes: 15, maxMyNodes: 200 }));
    await ctx.route((u) => {
      const p = pathOf(u);
      return p === '/api/admin/owner-analytics' || p === '/api/admin/account-links';
    }, async (r) => {
      const req = r.request();
      const key = req.headers()['x-api-key'] || '';
      rec.keys.push(key);
      if (key !== ADMIN_KEY || rec.status === 401) return json(r, 401, { error: 'unauthorized' });
      if (pathOf(req.url()) === '/api/admin/account-links') {
        rec.linkQueries.push(new URL(req.url()).search);
        return json(r, 200, { links: [] });
      }
      rec.summaryGets++;
      if (rec.hold) await rec.hold;
      return json(r, 200, rec.accountsOff ? { enabled: false } : summaryBody(rec.noObjections));
    });
    return { ctx, rec };
  }
  async function noSideScroll(page) {
    const w = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    assert(w <= 1, 'the page scrolls sideways by ' + w + ' px');
  }
  async function shot(page, name) {
    if (!SHOT_DIR) return;
    await page.waitForTimeout(400);
    await page.screenshot({ path: path.join(SHOT_DIR, name + '.png'), fullPage: true });
  }
  async function unlock(page) {
    await page.waitForSelector('[data-testid="owners-admin-key"]', { timeout: 15000 });
    await page.fill('[data-testid="owners-admin-key"]', ADMIN_KEY);
    await page.keyboard.press('Enter');
  }
  async function keyLeaks(page, ctx) {
    const where = await page.evaluate((k) => {
      const out = [];
      if (location.href.includes(k)) out.push('url');
      for (const [n, s] of [['localStorage', localStorage], ['sessionStorage', sessionStorage]]) {
        for (let i = 0; i < s.length; i++) if (String(s.getItem(s.key(i))).includes(k) || s.key(i).includes(k)) out.push(n);
      }
      if (document.cookie.includes(k)) out.push('cookie');
      return out;
    }, ADMIN_KEY);
    const cookies = await ctx.cookies();
    if (cookies.some((c) => c.value.includes(ADMIN_KEY))) where.push('cookie jar');
    return where;
  }

  for (const theme of ['light', 'dark']) {
    await step(`375x560 ${theme}: the ?view=summary deep link, unlock, the summary`, async () => {
      const { ctx, rec } = await newCtx(theme, { width: 375, height: 560 });
      const page = await ctx.newPage();
      const errors = [];
      page.on('pageerror', (e) => errors.push(String(e)));
      await page.goto(BASE + '/#/tools/node-owners?view=summary', { waitUntil: 'domcontentloaded' });
      await unlock(page);
      await page.waitForSelector('[data-testid="owners-summary-changes"] li', { timeout: 15000 });
      assert(rec.keys.includes(ADMIN_KEY), 'sent with X-API-Key');
      const text = (sel) => page.locator(sel).textContent();
      assert(/7 owners · 6 linked nodes · 10 links, 6 shown publicly/.test(await text('[data-testid="owners-summary-totals"]')), 'totals');
      assert((await text('[data-testid="owners-summary-objections-heading"]')) === 'Open objections (2)', 'objections heading');
      assert((await text('[data-testid="owners-summary-photos-heading"]')) === 'Pending photos (3 on 2 nodes)', 'photos heading');
      assert(await page.locator('[data-testid="owners-summary-objections"] li').count() === 2, 'two objections');
      assert(await page.locator('[data-testid="owners-summary-photos"] li').count() === 3, 'three photos');
      const changes = await page.locator('[data-testid="owners-summary-changes"] li').allTextContents();
      assert(changes.length === 3 && /Station details saved · code in the name/.test(changes[0]) &&
        /Linked · verified · code in the name/.test(changes[1]) && /Charlie/.test(changes[1]) && /Link ended · upgraded by upgrade/.test(changes[2]),
      'changes: ' + changes.join(' | '));
      const obj = await text('[data-testid="owners-summary-objections"]');
      assert(/factory admin password/.test(obj) && /Objector One/.test(obj), 'objection text: ' + obj);
      // Server strings are text.
      assert(obj.includes(XSS), 'the node name is shown as text');
      assert(await page.locator('[data-testid="owners-admin-summary"] img').count() === 0, 'no element from a node name');
      assert(await page.evaluate(() => window.__xss1114 === undefined), 'the markup ran');
      assert(await page.locator('[data-testid="owners-summary-objections"] a[href="#/nodes/' + K('1') + '"]').count() === 1, 'the node link');
      assert(await page.locator('[data-testid="owners-admin-summary-tab"][aria-pressed="true"]').count() === 1, 'Summary is pressed');
      const pressed = await page.locator('#ownersAdminBody .ac-filters [aria-pressed="true"]').allTextContents();
      assert(pressed.length === 1 && pressed[0] === 'Summary', 'pressed in Summary: ' + pressed.join(', '));
      // Refresh in Summary fetches the summary again, not the links.
      const gets = rec.summaryGets, links = rec.linkQueries.length;
      await page.locator('#ownersAdminBody .ac-toolbar button', { hasText: 'Refresh' }).click();
      for (let i = 0; i < 50 && rec.summaryGets === gets; i++) await page.waitForTimeout(100);
      assert(rec.summaryGets === gets + 1 && rec.linkQueries.length === links, `Refresh: ${rec.summaryGets - gets} summary, ${rec.linkQueries.length - links} link fetches`);
      await page.waitForSelector('[data-testid="owners-summary-changes"] li', { timeout: 10000 });
      const leaks = await keyLeaks(page, ctx);
      assert(!leaks.length, 'the key is in ' + leaks.join(', '));
      await noSideScroll(page);
      const small = await page.evaluate(() => [...document.querySelectorAll('#ownersAdminBody .ac-toolbar button, #ownersAdminBody .owners-summary button')]
        .filter((b) => b.offsetParent && b.getBoundingClientRect().height < 44).map((b) => b.textContent.trim()));
      assert(!small.length, 'controls under 44 px: ' + small.join(', '));
      await shot(page, `owners-summary-375-${theme}`);
      assert(!errors.length, 'page errors: ' + errors.join(' | '));
      await ctx.close();
    });
  }

  await step('Lock forgets the key; a 401 asks for it again', async () => {
    const { ctx, rec } = await newCtx('light', { width: 375, height: 560 });
    const page = await ctx.newPage();
    await page.goto(BASE + '/#/tools/node-owners?view=summary', { waitUntil: 'domcontentloaded' });
    await unlock(page);
    await page.waitForSelector('[data-testid="owners-admin-summary"] [data-testid="owners-summary-totals"]', { timeout: 15000 });
    await page.locator('#ownersAdminBody button', { hasText: 'Lock' }).click();
    await page.waitForSelector('[data-testid="owners-admin-key"]', { timeout: 5000 });
    assert(await page.locator('[data-testid="owners-admin-summary"]').count() === 0, 'the summary is gone after Lock');
    rec.status = 401;
    await unlock(page);
    await page.waitForFunction(() => /not accepted/.test((document.getElementById('ownersAdminStatus') || {}).textContent || ''), null, { timeout: 10000 });
    assert(await page.locator('[data-testid="owners-admin-key"]').count() === 1, 'the key form is back');
    assert(await page.locator('[data-testid="owners-admin-summary"]').count() === 0, 'no summary after a 401');
    await ctx.close();
  });

  await step('Decide them in the list opens ?filter=objections, Summary goes back; a late answer draws nothing', async () => {
    const { ctx, rec } = await newCtx('light', { width: 1280, height: 800 });
    const page = await ctx.newPage();
    await page.goto(BASE + '/#/tools/node-owners?view=summary', { waitUntil: 'domcontentloaded' });
    await unlock(page);
    await page.click('[data-testid="owners-summary-to-objections"]');
    await page.waitForFunction(() => location.hash === '#/tools/node-owners?filter=objections', null, { timeout: 5000 });
    await page.waitForSelector('[data-testid="owners-admin-list"] li', { timeout: 10000 });
    assert(rec.linkQueries.some((q) => /objection=open/.test(q)), 'links with an open objection: ' + rec.linkQueries.join(' '));
    assert(await page.locator('[data-testid="owners-admin-summary"]').count() === 0, 'the summary is gone');
    // The Summary button, with its answer held until the view was left.
    let release;
    rec.hold = new Promise((r) => { release = r; });
    const before = rec.summaryGets;
    await page.click('[data-testid="owners-admin-summary-tab"]');
    await page.waitForFunction(() => location.hash === '#/tools/node-owners?view=summary', null, { timeout: 5000 });
    for (let i = 0; i < 50 && rec.summaryGets === before; i++) await page.waitForTimeout(100);
    await page.click('button[data-filter="active"]');
    release();
    rec.hold = null;
    await page.waitForTimeout(800);
    assert(await page.locator('[data-testid="owners-summary-totals"]').count() === 0, 'the late summary was drawn');
    assert(await page.locator('[data-testid="owners-admin-list"]').count() === 1, 'the list stays');
    await ctx.close();
  });

  await step('no open objection: no "Decide them in the list" button', async () => {
    const { ctx, rec } = await newCtx('light', { width: 1280, height: 800 });
    rec.noObjections = true;
    const page = await ctx.newPage();
    await page.goto(BASE + '/#/tools/node-owners?view=summary', { waitUntil: 'domcontentloaded' });
    await unlock(page);
    await page.waitForSelector('[data-testid="owners-summary-changes"] li', { timeout: 15000 });
    assert((await page.locator('[data-testid="owners-summary-objections-heading"]').textContent()) === 'Open objections (0)', 'heading');
    assert((await page.locator('[data-testid="owners-summary-objections"]').textContent()) === 'No open objections.', 'empty text');
    assert(await page.locator('[data-testid="owners-summary-to-objections"]').count() === 0, 'a Decide button with no objection');
    await ctx.close();
  });

  await step('accounts off ({enabled: false}): the summary says so and draws no section', async () => {
    const { ctx, rec } = await newCtx('light', { width: 1280, height: 800 });
    rec.accountsOff = true;
    const page = await ctx.newPage();
    await page.goto(BASE + '/#/tools/node-owners?view=summary', { waitUntil: 'domcontentloaded' });
    await unlock(page);
    await page.waitForFunction(() => /Owner accounts are off on this server\./.test((document.querySelector('[data-testid="owners-admin-summary"]') || {}).textContent || ''),
      null, { timeout: 15000 });
    assert(rec.summaryGets >= 1, 'the summary was fetched');
    for (const id of ['owners-summary-totals', 'owners-summary-objections', 'owners-summary-photos', 'owners-summary-changes']) {
      assert(await page.locator(`[data-testid="${id}"]`).count() === 0, id + ' drawn with accounts off');
    }
    await ctx.close();
  });

  await step('1280x800: Tools → Node owners → Summary sets ?view=summary', async () => {
    const { ctx } = await newCtx('dark', { width: 1280, height: 800 });
    const page = await ctx.newPage();
    await page.goto(BASE + '/#/tools', { waitUntil: 'domcontentloaded' });
    await page.click('a[href="#/tools/node-owners"]');
    await unlock(page);
    await page.waitForSelector('[data-testid="owners-admin-list"]', { timeout: 10000 });
    await page.click('[data-testid="owners-admin-summary-tab"]');
    await page.waitForSelector('[data-testid="owners-summary-photos"] li', { timeout: 10000 });
    assert(await page.evaluate(() => location.hash) === '#/tools/node-owners?view=summary', 'the hash');
    await noSideScroll(page);
    await shot(page, 'owners-summary-1280-dark');
    await ctx.close();
  });

  await browser.close();
  console.log(`\n${passed} passed, ${failed} failed\n`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
