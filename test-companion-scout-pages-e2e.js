/**
 * E2E: a companion Scout on the pages, against a running server with the
 * CI fixture. A companion whose key is a Scout now can be linked like a
 * repeater (channelregistry/account scout.go).
 *
 * The CI server runs with accounts off, so the /api/account* routes are
 * answered by Playwright in the shapes of cmd/server (accounts.go,
 * accounts_links.go): GET /api/account with myNodes[].scout and links, POST
 * /api/account/links with nodes[].role. The node page's node detail comes
 * from the server; for the Scout case Playwright adds node.scout to it, as
 * the server does for a companion that is a Scout now. Nothing is written
 * anywhere. Real taps (tapWhenSettled) at 375x560 light, mouse clicks at
 * 1280x800 dark.
 *
 * Asserts:
 *   1. Link a node lists the companion Scout as "Scout (companion)" next to
 *      the repeater, and not the plain companion;
 *   2. its code shows one name row with a Copy button, no `set name` or
 *      `advert` lines, the app and flood advert note, and no factory
 *      password note; the chip turns Linked;
 *   3. an owned companion Scout's row has no Edit station data; a
 *      repeater's row has it;
 *   4. a fixture companion's node page offers "Is this your node? Claim
 *      it" when node detail marks it a Scout, with the owner count element
 *      and no station section; owned, its badge is not a link; without the
 *      mark it offers nothing;
 *   5. when the account's only companion is a Scout's (identities[].scout)
 *      the closed Sign-in row says "Add a way in", and the open row warns
 *      without passkey advice (passkeys are off here);
 *   6. controls at least 44 px, nothing scrolls sideways, no page errors.
 *
 * Usage:
 *   BASE_URL=http://localhost:13700 node test-companion-scout-pages-e2e.js
 * Optional: SCREENSHOT_DIR=<dir> writes the PR screenshots.
 */
'use strict';
const { chromium } = require('playwright');
require('./tests/e2e-offsite-stub').installOffsiteStub(); // map tiles never come from the internet
const { tapWhenSettled } = require('./tests/e2e-tap');
const path = require('path');

const BASE = process.env.BASE_URL || 'http://localhost:13700';
const SHOT_DIR = process.env.SCREENSHOT_DIR || '';
const ID_PK = 'a1b2c3d4' + 'e5'.repeat(28);
const RIDGE = '33'.repeat(32);
const POCKET = '55'.repeat(32);
const PHONE = '44'.repeat(32);
const DESK = '66'.repeat(32);
const HILL = '11'.repeat(32);
const BATCH = 'abcdef0123456789';
const CODE = '7KX9QM';
const L = (i) => String(i).padStart(32, '0');

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.stack || e)); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }

function link(pubkey, name, role, id) {
  return { pubkey, name, role, linkId: L(id), tier: 'verified', method: 'manual', linkedAt: Date.UTC(2026, 11, 1),
    showPublic: false, showPublicConsent: 0, objectionOpen: false, coOwners: [] };
}

function accountBody(rec) {
  return {
    identityPrefix: ID_PK.slice(0, 8), identityName: 'Anna T-Echo', signedInAt: Date.now(),
    identities: [Object.assign({ id: 'i1', prefix: ID_PK.slice(0, 8), label: 'Anna T-Echo', name: 'Anna T-Echo', addedAt: 1, current: true }, rec.idScout ? { scout: true } : {})],
    myNodes: [
      { pubkey: RIDGE, name: 'Ridge', role: 'repeater', addedAt: 1 },
      { pubkey: POCKET, name: 'Pocket Scout', role: 'companion', addedAt: 2, scout: true },
      { pubkey: PHONE, name: 'Anna T-Echo', role: 'companion', addedAt: 3 },
    ],
    limits: { maxMyNodes: 200, maxOwnersPerNode: 5, maxNodesPerCode: 20, maxLinkedNodes: 200, objectionDays: 30 },
    links: [link(HILL, 'Hilltop', 'repeater', 1), link(DESK, 'Desk Scout', 'companion', 2)].concat(rec.linked ? [link(POCKET, 'Pocket Scout', 'companion', 3)] : []),
    notices: [],
    unreadNotices: 0,
  };
}

(async () => {
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
  console.log(`\n=== companion Scouts on the pages against ${BASE} ===\n`);

  // A companion from the fixture for the node page.
  let companion = '';
  try {
    const res = await fetch(BASE + '/api/nodes?role=companion&limit=1');
    const data = await res.json();
    companion = (data.nodes && data.nodes[0] && data.nodes[0].public_key) || '';
  } catch (_) {}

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
    const rec = { posts: [], polls: 0, linked: false, scoutNode: '', ownerTier: '', idScout: false };
    const json = (r, status, body) => r.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    await ctx.route((u) => {
      const p = new URL(u).pathname;
      return p.startsWith('/api/account') || /^\/api\/nodes\/[0-9a-f]{64}\/owners$/.test(p);
    }, (r) => {
      const req = r.request();
      const p = new URL(req.url()).pathname;
      const m = req.method();
      const body = req.postData() ? JSON.parse(req.postData()) : null;
      if (m !== 'GET') rec.posts.push({ m, p, body });
      if (/\/owners$/.test(p)) return json(r, 200, { verifiedOwners: 0 });
      if (p === '/api/account/config') return json(r, 200, { enabled: true, available: true, sessionDays: 30, loginCodeMinutes: 15, maxMyNodes: 200 });
      if (p === '/api/account' && m === 'GET') return json(r, 200, accountBody(rec));
      if (p === '/api/account/links' && m === 'POST') {
        return json(r, 202, { requestId: BATCH, code: CODE, expiresAt: Date.now() + 86400000, nodes: body.pubkeys.map((pk) => (pk === POCKET
          ? { pubkey: pk, name: 'Pocket Scout', role: 'companion', nameBudgetBytes: 31, suggestedName: 'Pocket Scout ' + CODE }
          : { pubkey: pk, name: 'Ridge', role: 'repeater', nameBudgetBytes: 23, suggestedName: 'Ridge ' + CODE })) });
      }
      if (p === '/api/account/links/requests/' + BATCH) {
        rec.polls++;
        if (rec.polls === 1) return json(r, 200, { status: 'queued', nodes: [] });
        rec.linked = true;
        return json(r, 200, { status: 'pending', nodes: [{ pubkey: POCKET, status: 'linked' }] });
      }
      return json(r, 404, { error: 'Not found' });
    });
    // Node detail as the node page asks for it: the server's answer, with
    // node.scout added for the one key rec.scoutNode names.
    await ctx.route((u) => {
      const url = new URL(u);
      return /^\/api\/nodes\/[0-9a-f]{64}$/.test(url.pathname) && url.searchParams.get('include') === 'advertRoutes';
    }, async (r) => {
      const url = new URL(r.request().url());
      if (!rec.scoutNode || url.pathname !== '/api/nodes/' + rec.scoutNode) return r.continue();
      const res = await r.fetch();
      const data = await res.json();
      if (data && data.node) { data.node.scout = true; if (rec.ownerTier) data.node.ownerTier = rec.ownerTier; else delete data.node.ownerTier; }
      return r.fulfill({ response: res, contentType: 'application/json', body: JSON.stringify(data) });
    });
    return { ctx, rec };
  }

  async function shot(page, name) {
    if (!SHOT_DIR) return;
    await page.waitForTimeout(400);
    await page.screenshot({ path: path.join(SHOT_DIR, name + '.png') });
  }
  async function noSideScroll(page) {
    const w = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    assert(w <= 1, 'the page scrolls sideways by ' + w + ' px');
  }
  async function smallControls(page, scope) {
    return page.evaluate((sel) => [...document.querySelectorAll(sel + ' button, ' + sel + ' a, ' + sel + ' label.acct-check')]
      .filter((b) => b.offsetParent && b.getBoundingClientRect().height < 44)
      .map((b) => (b.textContent || b.getAttribute('aria-label') || b.tagName).trim().slice(0, 40)), scope);
  }

  for (const [theme, viewport] of [['light', { width: 375, height: 560 }], ['dark', { width: 1280, height: 800 }]]) {
    const label = `${viewport.width}x${viewport.height} ${theme}`;
    const { ctx, rec } = await newCtx(theme, viewport);
    const page = await ctx.newPage();
    const mobile = viewport.width < 600;
    const tap = (sel) => (mobile ? tapWhenSettled(page, sel) : page.click(sel));
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e)));

    await step(`${label}: Link a node lists the companion Scout, not the plain companion`, async () => {
      await page.goto(BASE + '/#/account?tab=links', { waitUntil: 'domcontentloaded' });
      const toggle = '[data-testid="account-link-toggle"]';
      await page.waitForSelector(toggle, { timeout: 15000 });
      if (await page.getAttribute(toggle, 'aria-expanded') === 'false') await tap(toggle);
      await page.waitForSelector('.acct-pick-node', { timeout: 10000 });
      const names = (await page.locator('.acct-pick-node').allTextContents()).map((s) => s.replace(/\s+/g, ' ').trim());
      assert(names.length === 2, 'picks: ' + names.join(' | '));
      assert(/Ridge repeater/.test(names[0]) && /Pocket Scout Scout \(companion\)/.test(names[1]), 'picks: ' + names.join(' | '));
      assert(!names.some((n) => /T-Echo/.test(n)), 'the plain companion is offered');
      await shot(page, `scout-1-pick-${theme}`);
      if (mobile) {
        const small = await smallControls(page, '[data-testid="account-link-flow"]');
        assert(!small.length, 'controls under 44 px: ' + small.join(', '));
      }
      await noSideScroll(page);
    });

    await step(`${label}: its code is a name to set in the app, then a flood advert`, async () => {
      await tap('.acct-pick-node:has-text("Pocket Scout")');
      await tap('[data-testid="account-link-get-code"]');
      await page.waitForSelector('[data-testid="account-link-code"]', { timeout: 10000 });
      const post = rec.posts.find((x) => x.p === '/api/account/links');
      assert(post && post.body.pubkeys.join() === POCKET, 'posted {pubkeys}: ' + JSON.stringify(post));
      assert(await page.locator('[data-testid="account-link-cmd"]').count() === 0, 'repeater CLI lines for a companion');
      const nameRows = await page.locator('[data-testid="account-link-name"]').allTextContents();
      assert(nameRows.join('|') === 'Pocket Scout ' + CODE, 'name rows: ' + nameRows.join('|'));
      const copy = page.locator('[data-testid="account-link-name"] + button');
      assert(await copy.count() === 1 && (await copy.textContent()).trim() === 'Copy', 'no Copy button');
      const box = await page.locator('[data-testid="account-link-code"]').textContent();
      assert(/For each companion Scout: in the app you connect to it with, set its name/.test(box) && /flood advert/.test(box), 'note: ' + box);
      assert(!/factory admin password/.test(box), 'the factory password note for a companion');
      await shot(page, `scout-2-code-${theme}`);
      await page.waitForFunction(() => /Every node is decided/.test((document.querySelector('[data-testid="account-link-status"]') || {}).textContent || ''), null, { timeout: 30000 });
      const chips = await page.locator('[data-testid="account-link-chip"]').allTextContents();
      assert(chips.join('|') === 'Linked', 'chips: ' + chips.join('|'));
      await noSideScroll(page);
      await tap('[data-testid="account-link-done"]');
    });

    await step(`${label}: an owned companion Scout has no Edit station data, a repeater has`, async () => {
      await page.waitForSelector('[data-testid="account-owner-card"]', { timeout: 10000 });
      const rows = await page.evaluate(() => [...document.querySelectorAll('[data-testid="account-owner-card"]')].map((c) => ({
        text: c.textContent, edit: c.querySelectorAll('[data-testid="account-edit-station"]').length })));
      const desk = rows.find((r) => /Desk Scout/.test(r.text));
      const hill = rows.find((r) => /Hilltop/.test(r.text));
      assert(desk && hill, 'rows: ' + rows.map((r) => r.text.slice(0, 30)).join(' | '));
      assert(desk.edit === 0, 'Edit station data on a companion Scout');
      assert(hill.edit === 1, 'no Edit station data on a repeater');
    });

    await step(`${label}: a companion Scout's node page offers the claim link, owned its badge is no link; a plain companion's offers nothing`, async () => {
      assert(companion, 'no companion in the fixture');
      rec.scoutNode = companion;
      await page.goto(BASE + '/#/nodes/' + companion, { waitUntil: 'domcontentloaded' });
      const claim = page.locator('[data-testid="owner-claim"]');
      await claim.waitFor({ state: 'visible', timeout: 15000 });
      assert((await claim.getAttribute('href')) === '#/account?tab=links&node=' + companion, 'href: ' + await claim.getAttribute('href'));
      assert(await page.locator('#node-owners').count() === 1, 'no owner count element');
      assert(await page.locator('#node-antenna').count() === 0, 'a station section on a companion');
      await claim.scrollIntoViewIfNeeded();
      await shot(page, `scout-3-node-${theme}`);
      // Owned: the badge alone, not a link (a companion has no station
      // section; its owner count shows only when an owner chose to show it).
      rec.ownerTier = 'verified';
      await page.reload({ waitUntil: 'domcontentloaded' });
      const badge = page.locator('[data-testid="owner-badge"]');
      await badge.waitFor({ state: 'visible', timeout: 15000 });
      assert(await badge.evaluate((b) => b.tagName) === 'SPAN', 'the owner badge on a companion is a link');
      assert(await page.locator('[data-testid="owner-claim"]').count() === 0, 'a claim link on an owned node');
      assert(await page.locator('#node-owners').count() === 1, 'no owner count element on an owned companion');
      rec.ownerTier = '';
      await noSideScroll(page);
      // A reload: the page's own node-detail cache goes with it.
      rec.scoutNode = '';
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.waitForSelector('#nodeFullBody .node-full-actions', { timeout: 15000 });
      await page.waitForTimeout(500);
      assert(await page.locator('[data-testid="owner-claim"]').count() === 0, 'a claim link on a plain companion');
      assert(await page.locator('#node-owners').count() === 0, 'an owner count element on a plain companion');
      assert(!errors.length, 'page errors: ' + errors.join(' | '));
    });

    await step(`${label}: the account's only companion is a Scout's: the closed Sign-in row says so`, async () => {
      rec.idScout = true;
      await page.goto(BASE + '/#/account', { waitUntil: 'domcontentloaded' });
      const attn = '[data-testid="account-row-signin-attention"]';
      await page.waitForSelector(attn, { timeout: 15000 });
      assert((await page.textContent(attn)).trim() === 'Add a way in', 'attention: ' + await page.textContent(attn));
      await tap('[data-testid="account-row-signin-toggle"]');
      await page.waitForSelector('[data-testid="account-companion-scout"]', { timeout: 10000 });
      const warn = await page.textContent('[data-testid="account-companion-scout"]');
      assert(/cannot sign in/.test(warn) && /another companion/.test(warn) && !/passkey/i.test(warn), 'warning: ' + warn);
      await noSideScroll(page);
      assert(!errors.length, 'page errors: ' + errors.join(' | '));
      rec.idScout = false;
    });

    await ctx.close();
  }

  await browser.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
