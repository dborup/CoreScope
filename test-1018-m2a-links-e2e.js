/**
 * E2E (#1018 M2a): link repeaters and room servers to the owner account by
 * hand, the owner card with its anonymous co-owners, objections, the
 * public opt-in, notices, leaving, the node page's owner count and the
 * administrator's Node Owners list, against a running server with the CI
 * fixture.
 *
 * The CI server runs with accounts off, so the /api/account* and
 * /api/admin/account-links routes are answered by Playwright in the shapes
 * of cmd/server/accounts_links.go; nothing is written anywhere. Like the
 * real stack, a write answers 202 {requestId} and changes nothing yet: the
 * "ingestor" applies it only once GET /api/account/requests/{id} is asked
 * (rec.applyAfter polls, "queued" before), or refuses it with
 * rec.refuse[id] (review PR#1062 F2: the page used to re-read at once and
 * showed the old state). Real taps
 * (tapWhenSettled) at 375x560 in light and dark, and one desktop pass at
 * 1280x800.
 *
 * Asserts:
 *   1. cold start on Home: the entry says who is signed in and that there
 *      is a new notice; one tap opens #/account?tab=notices;
 *   2. the owner card: "Verified owner", the roster "2 co-owners (1
 *      verified, 1 self-reported)", other owners only as Co-owner A/B, the
 *      self-reported one labelled "Admin login (self-reported)", Object only
 *      where the server allows it;
 *   3. linking: only repeaters and rooms from My nodes are offered (not the
 *      companion, not the node already owned); "Get one code for 2 nodes"
 *      posts {pubkeys}; each node gets its own `set name …` and `advert`
 *      within its budget; the code never reaches the URL; the chips follow
 *      queued → pending/linked → refused, then the page says every node is
 *      decided and forgets the pending link;
 *   4. objection: reason and note posted as {linkId, reason, note}; once the
 *      request is done, the card shows the open objection with Withdraw; a
 *      Withdraw the ingestor refuses says why, and the objection stays;
 *   5. the public opt-in posts {showPublic: true, consent: 1}; Mark all read posts the
 *      newest notice id; Leave asks once more, then sends DELETE; each says
 *      it worked only after its request is done, and the page then shows
 *      the new state;
 *   6. controls at least 44 px, nothing scrolls sideways;
 *   7. the node page shows "2 verified owners" when the server says so, and
 *      nothing when it says 0;
 *   8. Tools → Node owners: the key form, the full companion key, the
 *      objection with its note, Dismiss posted and confirmed by the request
 *      status;
 *   9. the whole flow in one page load (review PR#1062 F4): an account
 *      with no nodes, + Claim on Home, then Account offers the node; link
 *      it, leave it (offered again), remove it from My nodes (gone at once);
 *      a node another device adds is offered once Account opens again;
 *  10. the migration (review PR#1062 F5): a node this browser saved before
 *      signing in, "Add all", "Saving your My Mesh list…", then the picker
 *      offers it on the same page; a re-read while a My nodes write is
 *      still queued keeps this browser's list;
 *  11. Mark all read that cannot be sent says so and can be tapped again.
 *
 * Usage:
 *   BASE_URL=http://localhost:13700 node test-1018-m2a-links-e2e.js
 * Optional: SCREENSHOT_DIR=<dir> writes the PR screenshots.
 */
'use strict';
const { chromium } = require('playwright');
require('./tests/e2e-offsite-stub').installOffsiteStub(); // map tiles never come from the internet (#1575)
const path = require('path');
const { tapWhenSettled } = require('./tests/e2e-tap');

const BASE = process.env.BASE_URL || 'http://localhost:13700';
const SHOT_DIR = process.env.SCREENSHOT_DIR || '';
const ID_PK = 'a1b2c3d4' + 'e5'.repeat(28);
const HILL = '11'.repeat(32);
const CLUB = '22'.repeat(32);
const RIDGE = '33'.repeat(32);
const PHONE = '44'.repeat(32);
const BATCH = 'abcdef0123456789';
const CODE = '7KX9QM';
const L = (i) => String(i).padStart(32, '0');
const ADMIN_KEY = 'e2e-admin-key-strong-enough';
const OTHER_COMPANION = 'b0'.repeat(32);

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.stack || e)); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }
const pathOf = (u) => new URL(u).pathname;

// The account of the no-reload flow (9): My nodes and the one link follow
// what the "ingestor" has applied.
function flowAccountBody(rec) {
  const f = rec.flow;
  return {
    identityPrefix: ID_PK.slice(0, 8), identityName: 'Anna T-Echo', signedInAt: Date.now(),
    myNodes: f.myNodes.slice(),
    limits: { maxMyNodes: 200, maxOwnersPerNode: 5, maxNodesPerCode: 20, maxLinkedNodes: 200, objectionDays: 30 },
    links: (f.linked ? [{ pubkey: f.pubkey, name: f.name, role: 'repeater', linkId: L(50), tier: 'verified', method: 'manual',
      linkedAt: Date.now(), showPublic: false, objectionOpen: false, coOwners: [] }] : []).concat(f.other ? [{
      pubkey: f.other.pubkey, name: f.other.name, role: 'repeater', linkId: L(51), tier: 'verified', method: 'manual',
      linkedAt: Date.now(), showPublic: f.other.showPublic, showPublicConsent: f.other.showPublicConsent || 0, objectionOpen: false, coOwners: [] }] : []),
    notices: [],
    unreadNotices: 0,
  };
}

function accountBody(rec) {
  const links = rec.left ? [] : [{
    pubkey: HILL, name: 'Hilltop', role: 'repeater', linkId: L(1), tier: 'verified', method: 'manual', linkedAt: Date.UTC(2026, 10, 1),
    showPublic: rec.showPublic, showPublicConsent: rec.showPublicConsent || 0, objectionOpen: false,
    coOwners: [
      { label: 'Co-owner A', linkId: L(2), tier: 'verified', linkedAt: Date.UTC(2026, 9, 1), canObject: false },
      { label: 'Co-owner B', linkId: L(3), tier: 'self_reported', linkedAt: Date.UTC(2026, 10, 28), canObject: !rec.objected,
        myObjection: rec.objected ? L(90) : undefined },
    ],
  }];
  return {
    identityPrefix: ID_PK.slice(0, 8), identityName: 'Anna T-Echo', signedInAt: Date.now(),
    myNodes: [
      { pubkey: HILL, name: 'Hilltop', role: 'repeater', addedAt: 1 },
      { pubkey: CLUB, name: 'Club room', role: 'room', addedAt: 2 },
      { pubkey: RIDGE, name: 'Ridge', role: 'repeater', addedAt: 3 },
      { pubkey: PHONE, name: 'Anna T-Echo', role: 'companion', addedAt: 4 },
    ],
    limits: { maxMyNodes: 200, maxOwnersPerNode: 5, maxNodesPerCode: 20, maxLinkedNodes: 200, objectionDays: 30 },
    links,
    notices: [
      { id: L(80), kind: 'co_owner_added', pubkey: HILL, nodeName: 'Hilltop', tier: 'self_reported', createdAt: Date.UTC(2026, 10, 28), read: rec.read },
      { id: L(81), kind: 'co_owner_left', pubkey: HILL, nodeName: 'Hilltop', createdAt: Date.UTC(2026, 10, 2), read: true },
    ],
    unreadNotices: rec.read ? 0 : 1,
    gatewayClosed: rec.gatewayClosed || undefined,
  };
}

(async () => {
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
  console.log(`\n=== #1018 M2a node links against ${BASE} ===\n`);

  async function newCtx(theme, viewport, owners, flow) {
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
    const rec = { posts: [], polls: 0, showPublic: false, objected: false, read: false, left: false, adminHeaders: [], decided: 0, decidePolls: 0,
      queued: {}, refuse: {}, applyAfter: 2, flow: flow || null, writes: 0, hold: false, failRead: false };
    const json = (r, status, body) => r.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    // queue answers a write the way the server does (202, queued) and keeps
    // its change for the ingestor's tick: the request status route below.
    // rec.hold keeps the My nodes writes queued until it is cleared.
    const queue = (r, id, apply, myNodes) => { rec.queued[id] = { polls: 0, apply, applied: false, myNodes: !!myNodes }; return json(r, 202, { requestId: id }); };
    await ctx.route((u) => {
      const p = pathOf(u);
      return p.startsWith('/api/account') || p.startsWith('/api/admin/account-links') || p.startsWith('/api/admin/link-objections') || /^\/api\/nodes\/[0-9a-f]{64}\/owners$/.test(p);
    }, (r) => {
      const req = r.request();
      const p = pathOf(req.url());
      const m = req.method();
      const body = req.postData() ? JSON.parse(req.postData()) : null;
      if (m !== 'GET') rec.posts.push({ m, p, body });
      if (/\/owners$/.test(p)) return json(r, 200, { verifiedOwners: owners[p.split('/')[3]] || 0 });
      if (p === '/api/account/config') return json(r, 200, { enabled: true, available: true, sessionDays: 30, loginCodeMinutes: 15, maxMyNodes: 200, adminConsole: !!rec.adminConsole });
      if (p === '/api/account' && m === 'GET') return json(r, 200, rec.flow ? flowAccountBody(rec) : accountBody(rec));
      if (rec.flow) {
        const f = rec.flow;
        if (p === '/api/account/my-nodes' && m === 'POST') {
          const id = 'f0000000000001' + String(++rec.writes).padStart(2, '0');
          return queue(r, id, () => {
            if (body.op === 'add') body.nodes.forEach((n) => { if (!f.myNodes.some((x) => x.pubkey === n.pubkey)) f.myNodes.push({ pubkey: n.pubkey, name: n.name, role: f.role, addedAt: n.addedAt }); });
            if (body.op === 'remove') f.myNodes = f.myNodes.filter((x) => x.pubkey !== body.pubkey);
            if (body.op === 'set') f.myNodes = body.nodes.map((n) => ({ pubkey: n.pubkey, name: n.name, role: f.role, addedAt: n.addedAt }));
          }, true);
        }
        if (p === '/api/account/links' && m === 'POST') {
          return json(r, 202, { requestId: BATCH, code: CODE, expiresAt: Date.now() + 86400000, nodes: body.pubkeys.map((pk) => ({
            pubkey: pk, name: f.name, nameBudgetBytes: 23, suggestedName: 'Hill ' + CODE })) });
        }
        if (p === '/api/account/links/requests/' + BATCH) {
          rec.polls++;
          if (rec.polls === 1) return json(r, 200, { status: 'queued', nodes: [] });
          f.linked = true;
          return json(r, 200, { status: 'pending', nodes: [{ pubkey: f.pubkey, status: 'linked' }] });
        }
        if (f.other && p === '/api/account/links/' + f.other.pubkey + '/visibility') return queue(r, 'f000000000000202', () => { f.other.showPublic = body.showPublic; f.other.showPublicConsent = body.showPublic ? (body.consent || 0) : 0; });
        // The 202 comes late, so the page must say "Leaving…" at the tap (N6).
        if (p === '/api/account/links/' + f.pubkey && m === 'DELETE') {
          return new Promise((res) => setTimeout(res, 1500)).then(() => queue(r, 'f000000000000201', () => { f.linked = false; }));
        }
      }
      if (p === '/api/account/links' && m === 'POST') {
        return json(r, 202, { requestId: BATCH, code: CODE, expiresAt: Date.now() + 86400000, nodes: body.pubkeys.map((pk) => ({
          pubkey: pk, name: pk === CLUB ? 'Club room' : 'Ridge', nameBudgetBytes: 23, suggestedName: (pk === CLUB ? 'Club room ' : 'Ridge ') + CODE })) });
      }
      if (p === '/api/account/links/requests/' + BATCH) {
        rec.polls++;
        if (rec.polls === 1) return json(r, 200, { status: 'queued', nodes: [] });
        if (rec.polls === 2) return json(r, 200, { status: 'pending', nodes: [{ pubkey: CLUB, status: 'linked' }, { pubkey: RIDGE, status: 'pending' }] });
        return json(r, 200, { status: 'pending', nodes: [{ pubkey: CLUB, status: 'linked' }, { pubkey: RIDGE, status: 'refused', refusal: 'cap' }] });
      }
      if (p === '/api/account/objections' && m === 'POST') return queue(r, 'f000000000000002', () => { rec.objected = true; });
      if (p === '/api/account/links/' + HILL + '/visibility') return queue(r, 'f000000000000003', () => { rec.showPublic = body.showPublic; rec.showPublicConsent = body.showPublic ? (body.consent || 0) : 0; });
      if (p === '/api/account/notices/read' && rec.failRead) { rec.failRead = false; return json(r, 500, { error: 'database is locked' }); }
      if (p === '/api/account/notices/read') return queue(r, 'f000000000000004', () => { rec.read = true; });
      if (p === '/api/account/links/' + HILL && m === 'DELETE') return queue(r, 'f000000000000005', () => { rec.left = true; });
      if (p === '/api/account/objections/' + L(90) + '/withdraw') return queue(r, 'f000000000000007', () => { rec.objected = false; });
      if (p === '/api/admin/account-links') {
        rec.adminHeaders.push(req.headers()['x-api-key'] || '');
        if (req.headers()['x-api-key'] !== ADMIN_KEY) return json(r, 401, { error: 'unauthorized' });
        return json(r, 200, { links: [{
          linkId: L(3), pubkey: HILL, nodeName: 'Hilltop', role: 'repeater', accountId: '8b'.repeat(16), displayName: 'Bo',
          companionPubkeys: [OTHER_COMPANION], tier: 'self_reported', method: 'admin_login', status: 'active', createdAt: Date.UTC(2026, 10, 28),
          showPublic: false, reportedPerms: 3, reportedFw: 1,
          objections: rec.decided ? [] : [{ id: L(90), byAccountId: '9a'.repeat(16), byCompanionPubkeys: [ID_PK], reason: 'default_password',
            note: 'I run this repeater', status: 'open', createdAt: Date.UTC(2026, 10, 29) }],
        }] });
      }
      if (p === '/api/admin/link-objections/' + L(90) + '/decide') { rec.decided++; return json(r, 202, { requestId: 'f000000000000006' }); }
      if (p === '/api/account/requests/f000000000000006') {
        rec.decidePolls++;
        return json(r, 200, { status: rec.decidePolls < 2 ? 'queued' : 'done' });
      }
      const st = /^\/api\/account\/requests\/([0-9a-f]{16})$/.exec(p);
      if (st && rec.queued[st[1]]) {
        const q = rec.queued[st[1]];
        q.polls++;
        if (rec.hold && q.myNodes) return json(r, 200, { status: 'queued' });
        if (q.polls < rec.applyAfter) return json(r, 200, { status: 'queued' });
        if (rec.refuse[st[1]]) return json(r, 200, { status: 'error', error: rec.refuse[st[1]] });
        if (!q.applied) { q.applied = true; q.apply(); }
        return json(r, 200, { status: 'done' });
      }
      return json(r, 404, { error: 'Not found' });
    });
    return { ctx, rec };
  }

  async function noSideScroll(page) {
    const w = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    assert(w <= 1, 'the page scrolls sideways by ' + w + ' px');
  }
  async function smallControls(page, scope) {
    return page.evaluate((sel) => [...document.querySelectorAll(sel + ' button, ' + sel + ' a, ' + sel + ' label.acct-check, ' + sel + ' label.acct-radio')]
      .filter((b) => b.offsetParent && b.getBoundingClientRect().height < 44)
      .map((b) => (b.textContent || b.getAttribute('aria-label') || b.tagName).trim().slice(0, 40)), scope);
  }
  async function shot(page, name) {
    if (!SHOT_DIR) return;
    await page.waitForTimeout(400);
    await page.screenshot({ path: path.join(SHOT_DIR, name + '.png') });
  }

  // A repeater from the fixture for the node page.
  let fixtureRepeater = '', fixtureRepeaterName = '';
  try {
    const res = await fetch(BASE + '/api/nodes?role=repeater&limit=1');
    const data = await res.json();
    fixtureRepeater = (data.nodes && data.nodes[0] && data.nodes[0].public_key) || '';
    fixtureRepeaterName = (data.nodes && data.nodes[0] && data.nodes[0].name) || '';
  } catch (_) {}

  for (const theme of ['light', 'dark']) {
    const { ctx, rec } = await newCtx(theme, { width: 375, height: 560 }, {});
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e)));

    await step(`375x560 ${theme}: cold start on Home, the entry shows the new notice`, async () => {
      await page.goto(BASE + '/#/home', { waitUntil: 'domcontentloaded' });
      const entry = page.locator('[data-testid="home-account"]');
      await entry.waitFor({ timeout: 15000 });
      const text = await entry.textContent();
      assert(/Signed in as Anna T-Echo/.test(text) && /1 new/.test(text), 'Home entry: ' + text);
      await tapWhenSettled(page, '[data-testid="home-account"]');
      await page.waitForSelector('[data-testid="account-notices"]', { timeout: 10000 });
      assert(/#\/account\?tab=notices/.test(page.url()), 'the entry opens the notices: ' + page.url());
      const n = page.locator('[data-testid="account-notice"]').first();
      assert(/new co-owner was added to Hilltop.*admin login \(self-reported\)/i.test(await n.textContent()), 'notice: ' + await n.textContent());
      await shot(page, `links-1-notices-${theme}`);
      await noSideScroll(page);
    });

    await step(`375x560 ${theme}: the owner card names other owners only as Co-owner A/B`, async () => {
      const card = page.locator('[data-testid="account-owner-card"]');
      await card.waitFor({ timeout: 5000 });
      const text = await card.textContent();
      assert(/Verified owner/.test(text) && /2 co-owners \(1 verified, 1 self-reported\)/.test(text), 'card: ' + text);
      assert(/Co-owner A/.test(text) && /Co-owner B · Admin login \(self-reported\)/.test(text), 'roster: ' + text);
      assert(!text.includes(OTHER_COMPANION.slice(0, 8)) && !text.includes('Bo'), 'another owner named');
      const objects = page.locator('[data-testid="account-object"]');
      assert(await objects.count() === 1, 'Object only where allowed: ' + await objects.count());
      const adminKeys = await card.locator('[data-testid="account-admin-keys"]').count();
      assert(adminKeys === 0, 'no admin keys block where the config offers no admin console: ' + adminKeys);
      await page.goto(BASE + '/#/account?tab=links&node=' + HILL, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('[data-testid="account-owner-card"]', { timeout: 10000 });
      await shot(page, `links-2-owner-card-${theme}`);
    });

    await step(`375x560 ${theme}: link two nodes with one code, by hand`, async () => {
      // #1617: "Link a node" in the heading is closed while the account
      // owns a node; one tap opens it.
      const toggle = '[data-testid="account-link-toggle"]';
      assert(await page.getAttribute(toggle, 'aria-expanded') === 'false', '"Link a node" is open on arrival');
      await tapWhenSettled(page, toggle);
      assert(await page.getAttribute(toggle, 'aria-expanded') === 'true', '"Link a node" did not open');
      const picks = page.locator('.acct-pick-node');
      const names = (await picks.allTextContents()).map((s) => s.trim());
      assert(names.length === 2 && /Club room/.test(names[0]) && /Ridge/.test(names[1]), 'only repeaters and rooms not yet owned: ' + names.join(' | '));
      const go = page.locator('[data-testid="account-link-get-code"]');
      assert(await go.isDisabled(), 'the button waits for a choice');
      await tapWhenSettled(page, '.acct-pick-node:has-text("Club room")');
      await tapWhenSettled(page, '.acct-pick-node:has-text("Ridge")');
      assert(/for 2 nodes/.test(await go.textContent()), 'button: ' + await go.textContent());
      await shot(page, `links-3-pick-${theme}`);
      await tapWhenSettled(page, '[data-testid="account-link-get-code"]');
      await page.waitForSelector('[data-testid="account-link-code"]', { timeout: 10000 });
      const post = rec.posts.find((x) => x.p === '/api/account/links');
      assert(post && post.body.pubkeys.join() === [CLUB, RIDGE].join(), 'posted {pubkeys}: ' + JSON.stringify(post));
      assert((await page.locator('[data-testid="account-link-code-value"]').textContent()) === CODE, 'the code');
      const cmds = await page.locator('[data-testid="account-link-cmd"]').allTextContents();
      assert(cmds.join('|') === `set name Club room ${CODE}|advert|set name Ridge ${CODE}|advert`, 'commands: ' + cmds.join('|'));
      assert(!page.url().includes(CODE) && !page.url().includes(BATCH), 'nothing of the code in the URL: ' + page.url());
      await shot(page, `links-4-code-${theme}`);
      await noSideScroll(page);
      await page.waitForFunction(() => /Every node is decided/.test((document.querySelector('[data-testid="account-link-status"]') || {}).textContent || ''), null, { timeout: 30000 });
      const chips = await page.locator('[data-testid="account-link-chip"]').allTextContents();
      assert(chips[0] === 'Linked' && /maximum number of owners/.test(chips[1]), 'chips: ' + chips.join(' | '));
      assert(await page.evaluate(() => sessionStorage.getItem('meshcore-account-link')) === null, 'the pending link is forgotten');
      const small = await smallControls(page, '[data-testid="account-links"]');
      assert(!small.length, 'controls under 44 px: ' + small.join(', '));
      await shot(page, `links-5-decided-${theme}`);
      await tapWhenSettled(page, '[data-testid="account-link-done"]');
      await page.waitForSelector('[data-testid="account-link-get-code"]', { timeout: 10000 });
    });

    await step(`375x560 ${theme}: object to a co-owner, with a reason and a note`, async () => {
      await tapWhenSettled(page, '[data-testid="account-object"]');
      await page.waitForSelector('[data-testid="account-object-form"]', { timeout: 5000 });
      await tapWhenSettled(page, '.acct-radio:has-text("factory admin password")');
      await tapWhenSettled(page, '.acct-note-input');
      await page.keyboard.type('I run this repeater');
      await shot(page, `links-6-object-${theme}`);
      await tapWhenSettled(page, '[data-testid="account-object-send"]');
      // Queued, not applied: no success yet, and no second objection.
      await page.waitForFunction(() => /Sending the objection/.test((document.querySelector('[data-testid="account-links-status"]') || {}).textContent || ''), null, { timeout: 5000 });
      assert(await page.locator('[data-testid="account-object-send"]').isDisabled(), 'Send stays disabled while queued');
      await page.waitForSelector('[data-testid="account-withdraw"]', { timeout: 20000 });
      const q = rec.queued.f000000000000002;
      assert(q && q.applied && q.polls >= 2, 'the page waited for the request to be done: ' + JSON.stringify(q));
      const post = rec.posts.find((x) => x.p === '/api/account/objections');
      assert(post && post.body.linkId === L(3) && post.body.reason === 'default_password' && post.body.note === 'I run this repeater', 'objection: ' + JSON.stringify(post));
      assert(rec.posts.filter((x) => x.p === '/api/account/objections').length === 1, 'one objection posted');
      assert(/Objection open/.test(await page.locator('[data-testid="account-coowner"]').nth(1).textContent()), 'the card shows the open objection');
      assert(/Objection sent to the administrator/.test(await page.locator('[data-testid="account-links-status"]').textContent()), 'the outcome survives the re-read');
    });

    await step(`375x560 ${theme}: a Withdraw the ingestor refuses says why, and the objection stays`, async () => {
      rec.refuse.f000000000000007 = 'the objection is not open';
      await tapWhenSettled(page, '[data-testid="account-withdraw"]');
      await page.waitForFunction(() => /not withdrawn: the objection is not open/.test((document.querySelector('[data-testid="account-links-status"]') || {}).textContent || ''), null, { timeout: 20000 });
      assert(await page.locator('[data-testid="account-links-status"]').getAttribute('data-kind') === 'error', 'shown as an error');
      assert(await page.locator('[data-testid="account-withdraw"]').count() === 1, 'the objection is still open');
      delete rec.refuse.f000000000000007;
    });

    await step(`375x560 ${theme}: opt in, mark notices read, leave`, async () => {
      await tapWhenSettled(page, '.acct-check:has([data-testid="account-show-public"])');
      await page.waitForFunction(() => /Saved/.test((document.querySelector('[data-testid="account-links-status"]') || {}).textContent || ''), null, { timeout: 20000 });
      assert(rec.queued.f000000000000003.applied, '"Saved" only once the request was done');
      assert(await page.locator('[data-testid="account-show-public"]').isChecked(), 'the re-read shows the opt-in');
      assert(rec.posts.some((x) => x.p.endsWith('/visibility') && x.body.showPublic === true && x.body.consent === 1), 'visibility posted with the owner-list consent (#1114 M2)');
      // A send that fails says so and gives the button back (review N8 K8).
      rec.failRead = true;
      // #1762: the notices sit in the Notices row, closed at this
      // address (?tab=links&node=…), with their own status line.
      await tapWhenSettled(page, '[data-testid="account-row-notices-toggle"]');
      await tapWhenSettled(page, '[data-testid="account-notices-read"]');
      await page.waitForFunction(() => /The notices were not marked read\. Try again/.test((document.querySelector('[data-testid="account-notices-status"]') || {}).textContent || ''), null, { timeout: 10000 });
      assert(await page.locator('[data-testid="account-notices-status"]').getAttribute('data-kind') === 'error', 'the failed mark read is an error');
      assert(await page.locator('[data-testid="account-notices-read"]').isEnabled(), 'Mark all read can be tapped again');
      await tapWhenSettled(page, '[data-testid="account-notices-read"]');
      await page.waitForFunction(() => !document.querySelector('[data-testid="account-notices-read"]'), null, { timeout: 20000 });
      assert(rec.queued.f000000000000004.applied, 'the notices re-read only once the request was done');
      assert(rec.posts.some((x) => x.p === '/api/account/notices/read' && x.body.noticeId === L(80)), 'the newest notice id posted');
      await tapWhenSettled(page, '[data-testid="account-leave"]');
      assert(/Confirm leave/.test(await page.locator('[data-testid="account-leave"]').textContent()), 'Leave asks once more');
      assert(!rec.posts.some((x) => x.m === 'DELETE'), 'nothing sent before the confirmation');
      await tapWhenSettled(page, '[data-testid="account-leave"]');
      await page.waitForFunction(() => !document.querySelector('[data-testid="account-owner-card"]'), null, { timeout: 20000 });
      assert(rec.queued.f000000000000005.applied, 'the card went only once the leave was done');
      assert(/You left Hilltop/.test(await page.locator('[data-testid="account-links-status"]').textContent()), 'the outcome survives the re-read');
      assert(rec.posts.some((x) => x.m === 'DELETE' && x.p === '/api/account/links/' + HILL), 'DELETE sent');
      await noSideScroll(page);
      assert(!errors.length, 'page errors: ' + errors.join(' | '));
    });
    await ctx.close();
  }

  await step('node page: "2 verified owners" when the server says so, nothing at 0', async () => {
    assert(fixtureRepeater, 'the fixture has a repeater');
    const { ctx } = await newCtx('light', { width: 375, height: 560 }, { [fixtureRepeater]: 2 });
    const page = await ctx.newPage();
    await page.goto(BASE + '/#/nodes/' + fixtureRepeater, { waitUntil: 'domcontentloaded' });
    const line = page.locator('[data-testid="node-verified-owners"]');
    await line.waitFor({ timeout: 20000 });
    assert(/^2 verified owners/.test(await line.textContent()), 'line: ' + await line.textContent());
    await page.evaluate(() => document.getElementById('node-owners').scrollIntoView({ block: 'center' }));
    await shot(page, 'links-7-node-page');
    await ctx.close();
    const zero = await newCtx('light', { width: 375, height: 560 }, {});
    const p0 = await zero.ctx.newPage();
    await p0.goto(BASE + '/#/nodes/' + fixtureRepeater, { waitUntil: 'domcontentloaded' });
    await p0.waitForSelector('#node-owners', { state: 'attached', timeout: 20000 });
    await p0.waitForTimeout(1500);
    assert(await p0.locator('[data-testid="node-verified-owners"]').count() === 0 && await p0.locator('#node-owners').isHidden(), 'nothing shown at 0');
    await zero.ctx.close();
  });

  await step('1280x800: Tools → Node owners, the objection and Dismiss', async () => {
    const { ctx, rec } = await newCtx('light', { width: 1280, height: 800 }, {});
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    await page.goto(BASE + '/#/tools', { waitUntil: 'domcontentloaded' });
    await page.click('a[href="#/tools/node-owners"]');
    await page.waitForSelector('[data-testid="owners-admin-key"]', { timeout: 10000 });
    await page.fill('[data-testid="owners-admin-key"]', ADMIN_KEY);
    await page.keyboard.press('Enter');
    await page.waitForSelector('[data-testid="owners-admin-row"]', { timeout: 10000 });
    assert(rec.adminHeaders.includes(ADMIN_KEY), 'sent with X-API-Key');
    assert((await page.locator('[data-testid="owners-admin-companion"]').textContent()) === OTHER_COMPANION, 'the full companion key');
    const obj = await page.locator('[data-testid="owners-admin-objection"]').textContent();
    assert(/factory admin password/.test(obj) && /I run this repeater/.test(obj) && obj.includes(ID_PK), 'objection: ' + obj);
    await shot(page, 'links-8-admin');
    await page.click('[data-testid="owners-admin-dismiss"]');
    await page.waitForFunction(() => /Done: dismissed/.test((document.getElementById('ownersAdminStatus') || {}).textContent || ''), null, { timeout: 20000 });
    assert(rec.posts.some((x) => x.p === '/api/admin/link-objections/' + L(90) + '/decide' && x.body.decision === 'dismissed'), 'dismiss posted');
    assert(rec.decidePolls >= 2, 'waited for the request status: ' + rec.decidePolls);
    assert(await page.locator('[data-testid="owners-admin-objection"]').count() === 0, 'the list refreshed');
    assert(!errors.length, 'page errors: ' + errors.join(' | '));
    await ctx.close();
  });

  await step('375x560: add on Home, link, leave and remove, all without a reload (PR#1062 F4)', async () => {
    assert(fixtureRepeater && fixtureRepeaterName, 'the fixture has a named repeater');
    const flow = { pubkey: fixtureRepeater, name: fixtureRepeaterName, role: 'repeater', myNodes: [], linked: false };
    const { ctx, rec } = await newCtx('light', { width: 375, height: 560 }, {}, flow);
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    const pickNames = async () => (await page.locator('.acct-pick-node').allTextContents()).map((s) => s.trim());
    await page.goto(BASE + '/#/account?tab=links', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('[data-testid="account-link-flow"]', { timeout: 15000 });
    assert(/Add your repeaters, room servers and Scouts to My Mesh first/.test(await page.locator('[data-testid="account-link-flow"]').textContent()), 'an empty account offers nothing');
    // One page load from here on: a reload would drop this mark.
    await page.evaluate(() => { window.__e2eOnePageLoad = true; });

    // My nodes: + Claim on Home, then back to Account by SPA navigation.
    await page.evaluate(() => { location.hash = '#/home'; });
    await page.waitForSelector('[data-testid="home-account"]', { timeout: 10000 });
    // Type until the search answers (the node list may still be loading).
    const claim = '.suggest-claim[data-key="' + fixtureRepeater + '"]';
    for (let i = 0; i < 5; i++) {
      await tapWhenSettled(page, '#homeSearch');
      await page.locator('#homeSearch').fill(fixtureRepeaterName);
      if (await page.waitForSelector(claim, { timeout: 2000 }).then(() => true, () => false)) break;
    }
    await page.waitForSelector(claim, { timeout: 5000 });
    await tapWhenSettled(page, claim, { minHeight: 0 });
    await page.waitForFunction((sel) => /Mine/.test((document.querySelector(sel) || {}).textContent || ''), claim, { timeout: 5000 });
    assert(rec.posts.some((x) => x.p === '/api/account/my-nodes' && x.body.op === 'add' && x.body.nodes[0].pubkey === fixtureRepeater), 'the add was sent');
    await page.evaluate(() => { location.hash = '#/account?tab=links'; });
    await page.waitForSelector('[data-testid="account-nodes"]', { timeout: 10000 });
    await page.waitForFunction((n) => [...document.querySelectorAll('.acct-pick-node')].some((l) => l.textContent.includes(n)), fixtureRepeaterName, { timeout: 20000 });
    assert(rec.queued.f000000000000101.applied, 'offered once the add was applied');
    assert((await pickNames()).length === 1, 'picker: ' + (await pickNames()).join(' | '));

    // Link it.
    await tapWhenSettled(page, '.acct-pick-node');
    await tapWhenSettled(page, '[data-testid="account-link-get-code"]');
    await page.waitForFunction(() => /Every node is decided/.test((document.querySelector('[data-testid="account-link-status"]') || {}).textContent || ''), null, { timeout: 30000 });
    await tapWhenSettled(page, '[data-testid="account-link-done"]');
    await page.waitForSelector('[data-testid="account-owner-card"][data-pubkey="' + fixtureRepeater + '"]', { timeout: 10000 });
    // #1762: the owned row shows as soon as the node is linked, before
    // Done; wait for Done's redraw itself.
    await page.waitForFunction(() => /My Mesh first/.test((document.querySelector('[data-testid="account-link-flow"]') || {}).textContent || ''), null, { timeout: 10000 })
      .catch(() => { throw new Error('an owned node is not offered again'); });

    // Leave it: offered again. #1617: open the node's row first.
    await tapWhenSettled(page, '[data-testid="account-owner-card"][data-pubkey="' + fixtureRepeater + '"] [data-testid="account-owner-toggle"]');
    await tapWhenSettled(page, '[data-testid="account-leave"]');
    await tapWhenSettled(page, '[data-testid="account-leave"]');
    assert(/Leaving…/.test(await page.locator('[data-testid="account-links-status"]').textContent()), 'Leaving… at the tap, before the 202 (N6): ' +
      await page.locator('[data-testid="account-links-status"]').textContent());
    await page.waitForFunction(() => !document.querySelector('[data-testid="account-owner-card"]'), null, { timeout: 20000 });
    assert((await pickNames()).length === 1, 'offered again after leaving: ' + (await pickNames()).join(' | '));

    // Remove it from My nodes on this page: not offered, at once.
    await tapWhenSettled(page, '.acct-remove[data-key="' + fixtureRepeater + '"]');
    assert((await pickNames()).length === 0, 'still offered after Remove: ' + (await pickNames()).join(' | '));
    await page.waitForFunction(() => /My Mesh first/.test((document.querySelector('[data-testid="account-link-flow"]') || {}).textContent || ''), null, { timeout: 5000 });
    const rm = () => rec.queued.f000000000000102;
    for (let i = 0; i < 100 && !(rm() && rm().applied); i++) await page.waitForTimeout(100);
    assert(rm() && rm().applied, 'the remove was applied: ' + JSON.stringify(rm()));
    await page.waitForTimeout(500);
    assert((await pickNames()).length === 0, 'offered again after the remove was applied');

    // Another device adds it again: opening Account by SPA navigation reads
    // the account again and offers it (review N8 K3).
    flow.myNodes = [{ pubkey: fixtureRepeater, name: fixtureRepeaterName, role: 'repeater', addedAt: new Date().toISOString() }];
    await page.evaluate(() => { location.hash = '#/home'; });
    await page.waitForSelector('[data-testid="home-account"]', { timeout: 10000 });
    await page.evaluate(() => { location.hash = '#/account?tab=links'; });
    await page.waitForFunction((n) => [...document.querySelectorAll('.acct-pick-node')].some((l) => l.textContent.includes(n)), fixtureRepeaterName, { timeout: 10000 });
    assert(await page.evaluate(() => window.__e2eOnePageLoad === true), 'the page was reloaded');
    await noSideScroll(page);
    assert(!errors.length, 'page errors: ' + errors.join(' | '));
    await ctx.close();
  });

  await step('375x560: browser My nodes, Add all, then the picker offers the node without navigation (PR#1062 F5)', async () => {
    assert(fixtureRepeater && fixtureRepeaterName, 'the fixture has a named repeater');
    // An account with no My nodes and one node linked elsewhere (Ridge);
    // this browser saved the fixture repeater before signing in.
    const flow = { pubkey: fixtureRepeater, name: fixtureRepeaterName, role: 'repeater', myNodes: [], linked: false,
      other: { pubkey: RIDGE, name: 'Ridge', showPublic: false } };
    const { ctx, rec } = await newCtx('light', { width: 375, height: 560 }, {}, flow);
    await ctx.addInitScript(([pk, name]) => {
      try {
        if (!sessionStorage.getItem('e2e-local-my-nodes')) {
          sessionStorage.setItem('e2e-local-my-nodes', '1');
          localStorage.setItem('meshcore-my-nodes', JSON.stringify([{ pubkey: pk, name, addedAt: '2026-11-01T00:00:00.000Z' }]));
        }
      } catch (_) {}
    }, [fixtureRepeater, fixtureRepeaterName]);
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    const pickNames = async () => (await page.locator('.acct-pick-node').allTextContents()).map((s) => s.trim());
    const nodeNames = async () => (await page.locator('[data-testid="account-nodes"] .acct-node a').allTextContents()).map((s) => s.trim());
    const flowText = () => page.evaluate(() => (document.querySelector('[data-testid="account-link-flow"]') || {}).textContent || '');
    await page.goto(BASE + '/#/account?tab=links', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('[data-testid="account-migrate"]', { timeout: 15000 });
    assert(/My Mesh first/.test(await flowText()), 'nothing offered before Add all');
    await page.evaluate(() => { window.__e2eOnePageLoad = true; });

    await tapWhenSettled(page, '[data-testid="account-migrate-add"]');
    await page.waitForFunction((n) => [...document.querySelectorAll('[data-testid="account-nodes"] .acct-node a')].some((a) => a.textContent.includes(n)), fixtureRepeaterName, { timeout: 10000 });
    // Queued, not applied yet: the picker says so (review N8 K6) ...
    assert(/Saving your My Mesh list…/.test(await flowText()), 'the picker waits for the set: ' + await flowText());
    assert(!rec.queued.f000000000000101.applied, 'the set is still queued here');
    // ... and offers the node once it is, on the same page (F5).
    await page.waitForFunction((n) => [...document.querySelectorAll('.acct-pick-node')].some((l) => l.textContent.includes(n)), fixtureRepeaterName, { timeout: 20000 });
    assert(rec.queued.f000000000000101.applied, 'offered once the set was applied');
    const set = rec.posts.find((x) => x.p === '/api/account/my-nodes');
    assert(set && set.body.op === 'set' && set.body.nodes.map((n) => n.pubkey).join() === fixtureRepeater, 'Add all posted the set: ' + JSON.stringify(set));
    assert(await page.locator('[data-testid="account-migrate"]').count() === 0, 'the banner is gone');
    assert((await pickNames()).length === 1, 'picker: ' + (await pickNames()).join(' | '));

    // A re-read while a My nodes write is still queued keeps this browser's
    // list (review N8 K4): Remove (held queued), then a links write whose
    // outcome reads the account again.
    rec.hold = true;
    await tapWhenSettled(page, '.acct-remove[data-key="' + fixtureRepeater + '"]');
    await page.waitForFunction(() => !document.querySelector('[data-testid="account-nodes"]'), null, { timeout: 5000 });
    // #1617: open the node's row to reach its opt-in.
    await tapWhenSettled(page, '[data-testid="account-owner-card"][data-pubkey="' + RIDGE + '"] [data-testid="account-owner-toggle"]');
    await tapWhenSettled(page, '.acct-check:has([data-testid="account-show-public"])');
    await page.waitForFunction(() => /Saved/.test((document.querySelector('[data-testid="account-links-status"]') || {}).textContent || ''), null, { timeout: 20000 });
    assert(flow.other.showPublic === true && rec.queued.f000000000000202.applied, 'the opt-in was applied');
    assert(!rec.queued.f000000000000102.applied, 'the remove is still queued here');
    assert(!(await nodeNames()).length, 'the re-read brought the removed node back: ' + (await nodeNames()).join(' | '));
    assert(!(await pickNames()).length, 'the removed node is offered again: ' + (await pickNames()).join(' | '));
    rec.hold = false;
    const rm = () => rec.queued.f000000000000102;
    for (let i = 0; i < 300 && !rm().applied; i++) await page.waitForTimeout(100);
    assert(rm().applied, 'the remove was applied: ' + JSON.stringify(rm()));
    await page.waitForTimeout(500);
    assert(!(await nodeNames()).length && !(await pickNames()).length, 'the node came back after the remove was applied');
    assert(await page.evaluate(() => window.__e2eOnePageLoad === true), 'the page was reloaded');
    await noSideScroll(page);
    assert(!errors.length, 'page errors: ' + errors.join(' | '));
    await ctx.close();
  });

  // gateway.allowCompanions: with the console on, a
  // verified repeater gets the admin keys block, unless the server says the
  // gateway is closed to this account.
  for (const closed of [false, true]) {
    await step('375x560: with the console on, ' + (closed ? 'an account the gateway is closed to gets no admin keys block' : 'the admin keys block shows'), async () => {
      const { ctx, rec } = await newCtx('light', { width: 375, height: 560 }, {});
      rec.adminConsole = true;
      rec.gatewayClosed = closed;
      const page = await ctx.newPage();
      const errors = [];
      page.on('pageerror', (e) => errors.push(String(e)));
      await page.goto(BASE + '/#/account?tab=links&node=' + HILL, { waitUntil: 'domcontentloaded' });
      const card = page.locator('[data-testid="account-owner-card"]');
      await card.waitFor({ timeout: 15000 });
      const n = await card.locator('[data-testid="account-admin-keys"]').count();
      assert(n === (closed ? 0 : 1), n + ' admin keys blocks');
      assert(!errors.length, 'page errors: ' + errors.join(' | '));
      await ctx.close();
    });
  }

  await step('1280x800: the account page keeps the 480 px card', async () => {
    const { ctx } = await newCtx('light', { width: 1280, height: 800 }, {});
    const page = await ctx.newPage();
    await page.goto(BASE + '/#/account?tab=links', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('[data-testid="account-owner-card"]', { timeout: 15000 });
    const w = await page.evaluate(() => document.querySelector('[data-testid="account-signed-in"]').getBoundingClientRect().width);
    assert(w <= 481, 'card width ' + w);
    await shot(page, 'links-9-desktop');
    await ctx.close();
  });

  await browser.close();
  console.log(`\n${passed} passed, ${failed} failed\n`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
