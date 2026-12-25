/**
 * E2E (#1762): the account page rebuilt after the owner's sketch, against a
 * running server with the CI fixture.
 *
 * The CI server runs with accounts off, so /api/account* is answered by
 * Playwright in the shapes of cmd/server/accounts*.go; a write answers 202
 * {requestId} and is applied only once GET /api/account/requests/{id} has
 * been asked twice, as the real ingestor does on its tick. Nothing is
 * written anywhere.
 *
 * Asserts, with real taps from a cold start at 375x560 and 360x640 (light
 * and dark), and with the mouse and the keyboard at 1280x800:
 *   1. the order: Your account with Sign out, You own, You follow, then the
 *      settings rows Sign-in, Display name, Favorites on all devices,
 *      Notices, Security, all closed, each with its state;
 *   2. no node stands twice (owned, followed, self-reported, hidden name,
 *      not known to the server) with 0, 1, 10 and 60 nodes; no sideways
 *      scroll; every visible control at least 44 px high;
 *   3. what needs an answer shows on the closed row: "2 new" notices, a
 *      pending companion code ("Code waiting");
 *   4. a tap opens a row and puts it in the address; a reload of that
 *      address opens it again; old links (?tab=notices, ?tab=links&node=)
 *      keep working; a row opened stays open, and typed text stays, when
 *      the page is drawn again after a write;
 *   5. an owned row says it is in My Mesh and removes it there; a link
 *      code proven while the page is open moves the node from You follow
 *      to You own with no reload and focus kept;
 *   6. the keyboard: Tab reaches each row's summary, Enter opens it,
 *      aria-expanded/open is said; Delete account still asks first;
 *   7. the page's height with 10 owned and 4 followed nodes at 375 px;
 *   8. review of PR #1771: a refused My Mesh add or remove from an owned
 *      row puts its button back, focus kept (F1); ?tab=constructor,
 *      __proto__ and toString open nothing and throw nothing (F2); a
 *      sign-out and a sign-in in one visit leave no row of the earlier
 *      page open (F3a); Tab alone reaches the summaries and the open one
 *      is said to be expanded (F4); the Notices summary reads the count
 *      first, then "n new" (N1); an open Notices row has no empty strip
 *      or empty line (N4).
 *
 * Usage:
 *   BASE_URL=http://localhost:13581 node test-1762-account-page-e2e.js
 * Optional: SCREENSHOT_DIR=<dir> writes screenshots.
 */
'use strict';
const assert = require('assert');
const path = require('path');
const { chromium } = require('playwright');
require('./tests/e2e-offsite-stub').installOffsiteStub(); // map tiles never come from the internet (#1575)
const { tapWhenSettled } = require('./tests/e2e-tap');

const BASE = process.env.BASE_URL || 'http://localhost:13581';
const SHOT_DIR = process.env.SCREENSHOT_DIR || '';
const K = (i) => (i.toString(16).padStart(2, '0')).repeat(32);
const DAY = Date.UTC(2026, 10, 1);
const pathOf = (url) => new URL(url).pathname;
const json = (r, status, body) => r.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) }).catch(() => {});

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.message || e)); }
}

// state: own owned nodes (all also in My Mesh but the last two, one of
// them self-reported, one with no name) and fol followed ones.
function makeState(own, fol, o) {
  o = o || {};
  const links = [], my = [];
  for (let i = 1; i <= own; i++) {
    links.push({ pubkey: K(i), name: i === 2 ? '' : 'Owned ' + i, role: 'repeater', linkId: String(i).padStart(32, '0'),
      tier: i === 1 ? 'self_reported' : 'verified', method: i === 1 ? 'admin_login' : 'manual', linkedAt: DAY,
      showPublic: i % 2 === 0, showPublicConsent: i % 2 === 0 ? 1 : 0, coOwners: [] });
    if (i <= Math.max(own - 2, 1)) my.push({ pubkey: K(i), name: 'Owned ' + i, role: 'repeater', addedAt: DAY });
  }
  for (let j = 0; j < fol; j++) my.push({ pubkey: K(100 + j), name: j === 1 ? '' : 'Followed ' + (j + 1), role: j === 0 ? 'repeater' : 'companion', addedAt: DAY });
  return {
    links, my, posts: [], queued: {}, n: 0, linkPolls: 0,
    notices: o.unread ? [{ id: 'n1', kind: 'co_owner_added', nodeName: 'Owned 3', pubkey: K(3), tier: 'verified', createdAt: DAY, read: false },
      { id: 'n2', kind: 'co_owner_left', nodeName: 'Owned 3', createdAt: DAY, read: false }] : [],
    displayName: 'Alice', showNamePublic: true,
    refuseMy: !!o.refuseMy, signedOut: false, loginPolls: 0,
  };
}

(async () => {
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
  console.log(`\n=== #1762 account page against ${BASE} ===\n`);

  async function newCtx(o) {
    const touch = !!o.touch;
    const ctx = await browser.newContext({ viewport: o.viewport, hasTouch: touch, isMobile: touch, locale: 'en-GB', timezoneId: 'UTC' });
    const st = makeState(o.own, o.fol, o);
    await ctx.addInitScript((a) => {
      try {
        if (!sessionStorage.getItem('e2e-init')) {
          sessionStorage.setItem('e2e-init', '1');
          localStorage.setItem('meshcore-theme', a.theme);
          localStorage.setItem('meshcore-user-level', 'experienced');
          ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh'].forEach((k) => localStorage.setItem('meshcore-gesture-hints-' + k, 'seen'));
          if (a.idCode) sessionStorage.setItem('meshcore-account-add-companion', JSON.stringify(a.idCode));
          if (a.linkCode) sessionStorage.setItem('meshcore-account-link', JSON.stringify(a.linkCode));
        }
      } catch (_) {}
      const apply = () => document.documentElement && document.documentElement.setAttribute('data-theme', a.theme);
      apply();
      document.addEventListener('DOMContentLoaded', apply);
    }, { theme: o.theme || 'light', idCode: o.idCode || null, linkCode: o.linkCode || null });
    await ctx.route((u) => pathOf(u).startsWith('/api/account') || /^\/api\/nodes\/[0-9a-f]{64}\/owners$/.test(pathOf(u)), (r) => {
      const req = r.request();
      const p = pathOf(req.url());
      const m = req.method();
      if (/\/owners$/.test(p)) return json(r, 200, { verifiedOwners: 0 });
      if (p === '/api/account/config') return json(r, 200, { enabled: true, available: true, sessionDays: 30, loginCodeMinutes: 15, maxMyNodes: 200, passkeys: true });
      if (p === '/api/account/session' && m === 'DELETE') { st.signedOut = true; return r.fulfill({ status: 204, body: '' }).catch(() => {}); }
      if (p === '/api/account/login' && m === 'POST') {
        return json(r, 202, { requestId: 'L1', code: 'AB12', redeemSecret: 's', expiresAt: Date.now() + 15 * 60e3, nameBudgetBytes: 31, suggestedName: 'Alice AB12' });
      }
      if (p === '/api/account/login/L1') return json(r, 200, { status: ++st.loginPolls < 2 ? 'pending' : 'proven', expiresAt: Date.now() + 60e3 });
      if (p === '/api/account/session' && m === 'POST') { st.signedOut = false; return json(r, 200, { identityPrefix: 'aaaa1111', identityName: 'Alice', expiresAt: Date.now() + 30 * 86400e3 }); }
      if (p === '/api/account' && m === 'GET') {
        if (st.signedOut) return json(r, 401, { error: 'not signed in' });
        return json(r, 200, {
          identityPrefix: 'aaaa1111', identityName: 'Alice', displayName: st.displayName, showNamePublic: st.showNamePublic, signedInAt: DAY,
          myNodes: st.my, links: st.links, notices: st.notices, unreadNotices: st.notices.filter((n) => !n.read).length,
          limits: { maxMyNodes: 200, maxOwnersPerNode: 5, maxNodesPerCode: 20, maxIdentities: 3, maxPasskeys: 5, maxFavorites: 200, objectionDays: 30 },
          sync: { favorites: false }, favorites: [],
          identities: [{ id: 'i1', prefix: 'aaaa1111', name: 'Alice', current: true, lastLoginAt: DAY }, { id: 'i2', prefix: 'bbbb2222', name: 'Alice 2', lastLoginAt: DAY }],
          passkeys: [{ id: 'p1', name: 'Mac', createdAt: DAY, lastUsedAt: DAY }],
        });
      }
      const queue = (apply) => {
        const id = String(++st.n).padStart(16, '0');
        st.queued[id] = { polls: 0, apply };
        return json(r, 202, { requestId: id });
      };
      if (p === '/api/account/identities/requests/c1') return json(r, 200, { status: 'pending' });
      if (p === '/api/account/links/requests/q1') {
        // The first node is linked from the third poll on.
        const linked = ++st.linkPolls >= 3;
        if (linked && !st.links.some((l) => l.pubkey === K(100))) {
          st.links.push({ pubkey: K(100), name: 'Followed 1', role: 'repeater', linkId: 'L100'.padStart(32, '0'), tier: 'verified', method: 'manual', linkedAt: DAY, showPublic: false, showPublicConsent: 0, coOwners: [] });
        }
        return json(r, 200, { status: 'pending', nodes: [{ pubkey: K(100), status: linked ? 'linked' : 'pending' }] });
      }
      const vis = /^\/api\/account\/links\/([0-9a-f]{64})\/visibility$/.exec(p);
      if (vis && m === 'POST') {
        const body = JSON.parse(req.postData() || '{}');
        st.posts.push({ m, p, body });
        return queue(() => { const l = st.links.find((x) => x.pubkey === vis[1]); l.showPublic = body.showPublic; l.showPublicConsent = body.showPublic ? body.consent || 0 : 0; });
      }
      if (p === '/api/account/my-nodes' && m === 'POST') {
        const body = JSON.parse(req.postData() || '{}');
        st.posts.push({ m, p, body });
        if (st.refuseMy) return queue(null);
        return queue(() => {
          if (body.op === 'remove') st.my = st.my.filter((n) => n.pubkey !== body.pubkey);
          if (body.op === 'add') body.nodes.forEach((n) => { if (!st.my.some((x) => x.pubkey === n.pubkey)) st.my.push(Object.assign({ role: 'repeater' }, n)); });
        });
      }
      const q = /^\/api\/account\/requests\/([0-9]{16})$/.exec(p);
      if (q && st.queued[q[1]]) {
        const x = st.queued[q[1]];
        if (++x.polls < 2) return json(r, 200, { status: 'queued' });
        if (!x.apply) return json(r, 200, { status: 'error', error: 'refused by the test' });
        if (!x.applied) { x.applied = true; x.apply(); }
        return json(r, 200, { status: 'done' });
      }
      return json(r, 404, { error: 'Not found' });
    });
    await ctx.route((u) => pathOf(u) === '/api/nodes/search', (r) => json(r, 200, { nodes: [{ public_key: 'aaaa1111'.repeat(8), name: 'Alice', role: 'companion' }] }));
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    return { ctx, page, st, errors };
  }

  async function open(page, hash) {
    await page.goto(BASE + '/' + (hash || '#/account'), { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('[data-testid="account-settings"]', { timeout: 15000 });
  }
  async function noSideScroll(page) {
    const w = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    assert(w <= 1, 'the page scrolls sideways by ' + w + ' px');
  }
  // small: visible controls of the account card under 44 px high.
  const small = (page) => page.evaluate(() => [...document.querySelectorAll('.acct-card button, .acct-card summary, .acct-card a, .acct-card input[type=checkbox]')]
    .filter((b) => b.offsetParent && b.getBoundingClientRect().height < 44 && !b.closest('p, li.acct-notice, .acct-owner-sum') && b.type !== 'checkbox')
    .map((b) => (b.getAttribute('data-testid') || b.textContent.trim().slice(0, 30)) + ' ' + Math.round(b.getBoundingClientRect().height)));
  // nodeCounts: how often each node key stands in a node list of the page.
  const nodeCounts = (page) => page.evaluate(() => {
    const c = {};
    const add = (k) => { if (k) { k = k.toLowerCase(); c[k] = (c[k] || 0) + 1; } };
    document.querySelectorAll('[data-testid="account-owner-card"]').forEach((e) => add(e.getAttribute('data-pubkey')));
    document.querySelectorAll('[data-testid="account-nodes"] .acct-remove').forEach((e) => add(e.getAttribute('data-key')));
    return c;
  });
  const rowState = (page) => page.evaluate(() => [...document.querySelectorAll('[data-testid="account-settings"] details')].map((d) => ({
    key: d.getAttribute('data-row'), open: d.open, title: d.querySelector('.acct-set-title').textContent,
    state: d.querySelector('.acct-set-state').textContent, attn: (d.querySelector('.acct-set-attn') || {}).textContent || '' })));
  // focusedAx: the focused element as the browser's accessibility tree says it
  // (role, name, expanded): what a screen reader is told.
  async function focusedAx(page) {
    const cdp = await page.context().newCDPSession(page);
    try {
      const t = await cdp.send('Accessibility.getFullAXTree');
      const prop = (n, k) => ((n.properties || []).find((x) => x.name === k) || { value: {} }).value.value;
      const n = t.nodes.filter((x) => prop(x, 'focused') === true && !(x.role && x.role.value === 'RootWebArea')).pop();
      return n ? { role: n.role && n.role.value, name: (n.name && n.name.value) || '', expanded: prop(n, 'expanded') } : {};
    } finally { await cdp.detach(); }
  }
  async function shot(page, name) {
    if (!SHOT_DIR) return;
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(SHOT_DIR, name + '.png') });
  }

  // ── Phones: order, each node once, sizes, open rows ──────────────────
  for (const vp of [{ width: 375, height: 560, theme: 'light' }, { width: 375, height: 560, theme: 'dark' }, { width: 360, height: 640, theme: 'light' }]) {
    const tag = `${vp.width}x${vp.height} ${vp.theme}`;
    for (const n of [0, 1, 10, 60]) {
      await step(`${tag}, ${n} owned + ${n ? 4 : 0} followed: order, closed rows with their state, each node once, 44 px, no sideways scroll`, async () => {
        const { ctx, page, errors } = await newCtx({ viewport: { width: vp.width, height: vp.height }, touch: true, theme: vp.theme, own: n, fol: n ? 4 : 0 });
        try {
          await open(page);
          const order = await page.evaluate(() => [...document.querySelectorAll('.acct-card > *')].map((e) => e.getAttribute('data-testid') || e.className));
          const iTop = order.indexOf('acct-top'), iOwn = order.indexOf('acct-links-host'), iFol = order.indexOf('account-follow'), iSet = order.indexOf('account-settings');
          assert(iTop === 0 && iTop < iOwn && iOwn < iFol && iFol < iSet, 'order: ' + order.join(', '));
          assert(await page.isVisible('.acct-top [data-testid="account-sign-out"]'), 'Sign out is not at the top');
          const rows = await rowState(page);
          assert.deepStrictEqual(rows.map((r) => r.title), ['Sign-in', 'Display name', 'Favorites on all devices', 'Notices', 'Security']);
          assert(rows.every((r) => !r.open), 'a row is open on arrival');
          assert.strictEqual(rows[0].state, '2 companions, 1 passkey');
          assert.strictEqual(rows[1].state, 'Alice, shown publicly');
          assert.strictEqual(rows[2].state, 'Off');
          assert.strictEqual(rows[3].state, 'None');
          const counts = await nodeCounts(page);
          const twice = Object.keys(counts).filter((k) => counts[k] > 1);
          assert.deepStrictEqual(twice, [], 'twice on the page: ' + twice.join(', '));
          assert.strictEqual(await page.locator('[data-testid="account-owner-card"]').count(), n);
          assert.strictEqual(Number(await page.textContent('[data-testid="account-own-count"]')), n);
          assert.strictEqual(Number(await page.textContent('[data-testid="account-follow-count"]')), n ? 4 : 0);
          // Every My Mesh node and every link stands somewhere.
          assert.strictEqual(Object.keys(counts).length, n ? n + 4 : 0);
          await noSideScroll(page);
          const s = await small(page);
          assert.deepStrictEqual(s, [], 'under 44 px: ' + s.join('; '));
          if (n === 10) await shot(page, `1762-${vp.width}x${vp.height}-${vp.theme}-10`);
          assert.deepStrictEqual(errors, []);
        } finally { await ctx.close(); }
      });
    }

    await step(`${tag}: a tap opens a row, puts it in the address and a reload opens it again; open rows and typed text survive a redraw`, async () => {
      const { ctx, page, errors } = await newCtx({ viewport: { width: vp.width, height: vp.height }, touch: true, theme: vp.theme, own: 3, fol: 2 });
      try {
        await open(page);
        await tapWhenSettled(page, '[data-testid="account-row-name-toggle"]');
        await page.waitForFunction(() => document.querySelector('[data-testid="account-row-name"]').open);
        await page.waitForFunction(() => /[?&]tab=name\b/.test(location.hash));
        await tapWhenSettled(page, '[data-testid="account-row-signin-toggle"]');
        await page.waitForFunction(() => /[?&]tab=signin\b/.test(location.hash));
        // Type a name, and a passkey name, without saving.
        await page.fill('#acctName', 'Alice typed');
        await page.fill('#acctPasskeyName', 'Phone typed');
        // A write elsewhere draws the page again: an owned row's opt-in.
        await tapWhenSettled(page, '[data-testid="account-owner-card"][data-pubkey="' + K(3) + '"] [data-testid="account-owner-toggle"]');
        await page.evaluate(() => { window.__e2eOldTop = document.querySelector('.acct-top'); });
        await tapWhenSettled(page, '[data-testid="account-owner-card"][data-pubkey="' + K(3) + '"] .acct-check:has([data-testid="account-show-public"])');
        await page.waitForFunction(() => window.__e2eOldTop && !window.__e2eOldTop.isConnected && /Saved/.test(document.querySelector('[data-testid="account-links-status"]').textContent), null, { timeout: 20000 });
        const rows = await rowState(page);
        assert(rows.find((r) => r.key === 'name').open && rows.find((r) => r.key === 'signin').open, 'an open row closed on the redraw');
        assert.strictEqual(await page.inputValue('#acctName'), 'Alice typed', 'the typed name was lost');
        assert.strictEqual(await page.inputValue('#acctPasskeyName'), 'Phone typed', 'the typed passkey name was lost');
        assert.strictEqual(await page.getAttribute('[data-testid="account-owner-card"][data-pubkey="' + K(3) + '"]', 'data-open'), 'yes');
        // The address names the row opened last: here the owned row.
        const hash = await page.evaluate(() => location.hash);
        assert.strictEqual(hash, '#/account?tab=links&node=' + K(3));
        await page.reload({ waitUntil: 'domcontentloaded' });
        await page.waitForSelector('[data-testid="account-settings"]');
        assert.strictEqual(await page.getAttribute('[data-testid="account-owner-card"][data-pubkey="' + K(3) + '"]', 'data-open'), 'yes', 'the address does not open the owned row');
        // A settings row opened after the reload: its address opens it.
        await tapWhenSettled(page, '[data-testid="account-row-signin-toggle"]');
        await page.waitForFunction(() => location.hash === '#/account?tab=signin');
        await page.reload({ waitUntil: 'domcontentloaded' });
        await page.waitForSelector('[data-testid="account-settings"]');
        assert((await rowState(page)).find((r) => r.key === 'signin').open, '#/account?tab=signin does not open Sign-in');
        // Closing it takes it out of the address.
        await tapWhenSettled(page, '[data-testid="account-row-signin-toggle"]');
        await page.waitForFunction(() => location.hash === '#/account');
        await noSideScroll(page);
        await shot(page, `1762-${vp.width}x${vp.height}-${vp.theme}-open`);
        assert.deepStrictEqual(errors, []);
      } finally { await ctx.close(); }
    });

    await step(`${tag}: what needs an answer shows on the closed row; ?tab=notices opens Notices`, async () => {
      const idCode = { requestId: 'c1', code: 'XY12', expiresAt: Date.now() + 15 * 60e3, budget: 31, suggestedName: 'Alice XY12', startedAt: Date.now() };
      const { ctx, page, errors } = await newCtx({ viewport: { width: vp.width, height: vp.height }, touch: true, theme: vp.theme, own: 3, fol: 1, unread: true, idCode });
      try {
        await open(page);
        const rows = await rowState(page);
        const nt = rows.find((r) => r.key === 'notices');
        assert.strictEqual(nt.state, '2 notices');
        assert.strictEqual(nt.attn, '2 new');
        // Review N1: the count first, then "2 new", for the eye and a screen reader.
        const said = await page.evaluate(() => [...document.querySelectorAll('[data-testid="account-row-notices-toggle"] span')].map((e) => e.textContent));
        assert.deepStrictEqual(said, ['Notices', '2 notices', '2 new']);
        assert(await page.isVisible('[data-testid="account-row-notices-attention"]'), 'the unread notices are not seen on the closed row');
        const si = rows.find((r) => r.key === 'signin');
        assert.strictEqual(si.attn, 'Code waiting');
        assert(si.open, 'the row with a pending code is not open on arrival');
        assert(await page.isVisible('[data-testid="account-add-code"]'), 'the pending code is not shown');
        await open(page, '#/account?tab=notices');
        await page.reload({ waitUntil: 'domcontentloaded' });
        await page.waitForSelector('[data-testid="account-settings"]');
        assert((await rowState(page)).find((r) => r.key === 'notices').open, '?tab=notices does not open Notices');
        assert(await page.isVisible('[data-testid="account-notices-read"]'));
        // Review N4: no empty strip above the first notice, no empty line under the button.
        const gap = await page.evaluate(() => {
          const sum = document.querySelector('[data-testid="account-row-notices-toggle"]').getBoundingClientRect();
          const first = document.querySelector('[data-testid="account-notice"]').getBoundingClientRect();
          const line = document.querySelector('[data-testid="account-notices-status"]');
          const sec = document.querySelector('#acctNoticesHost > .acct-section');
          return { gap: Math.round(first.top - sum.bottom), line: Math.round(line.getBoundingClientRect().height), lineMargin: getComputedStyle(line).marginTop, border: getComputedStyle(sec).borderTopWidth };
        });
        assert(gap.gap <= 2, 'a strip of ' + gap.gap + ' px above the first notice');
        assert.strictEqual(gap.border, '0px', 'the notices section draws its own line under the summary');
        assert.strictEqual(gap.line, 0, 'the empty status line takes ' + gap.line + ' px');
        assert.strictEqual(gap.lineMargin, '0px');
        assert.deepStrictEqual(errors, []);
      } finally { await ctx.close(); }
    });
  }

  // ── My Mesh from an owned row; a code proven moves the node ──────────
  await step('375x560: an owned row says it is in My Mesh and removes it there; the node stays once', async () => {
    const { ctx, page, st, errors } = await newCtx({ viewport: { width: 375, height: 560 }, touch: true, own: 3, fol: 2 });
    try {
      await open(page);
      const card = '[data-testid="account-owner-card"][data-pubkey="' + K(1) + '"]';
      await tapWhenSettled(page, card + ' [data-testid="account-owner-toggle"]');
      assert.strictEqual(await page.textContent(card + ' [data-testid="account-owner-mymesh"]'), 'Remove from My Mesh');
      await tapWhenSettled(page, card + ' [data-testid="account-owner-mymesh"]');
      await page.waitForFunction((c) => { const b = document.querySelector(c + ' [data-testid="account-owner-mymesh"]'); return b && b.textContent === 'Add to My Mesh'; }, card);
      assert(st.posts.some((x) => x.body && x.body.op === 'remove' && x.body.pubkey === K(1)), 'no removal sent');
      assert.strictEqual(await page.getAttribute(card, 'data-open'), 'yes', 'the row closed');
      const f = await page.evaluate(() => document.activeElement && document.activeElement.getAttribute('data-testid'));
      assert.strictEqual(f, 'account-owner-mymesh', 'focus went to ' + f);
      const counts = await nodeCounts(page);
      assert.strictEqual(counts[K(1)], 1);
      assert.deepStrictEqual(errors, []);
    } finally { await ctx.close(); }
  });

  // Review F1: a refused write from an owned row is taken back, and the
  // row's button says so again, with focus kept on it.
  for (const c of [{ key: 1, before: 'Remove from My Mesh', tapped: 'Add to My Mesh', op: 'remove' }, { key: 2, before: 'Add to My Mesh', tapped: 'Remove from My Mesh', op: 'add' }]) {
    await step(`375x560: a refused ${c.op} from an owned row: the button tells the truth again, focus kept`, async () => {
      const { ctx, page, st, errors } = await newCtx({ viewport: { width: 375, height: 560 }, touch: true, own: 3, fol: 1, refuseMy: true });
      try {
        await open(page);
        const card = '[data-testid="account-owner-card"][data-pubkey="' + K(c.key) + '"]';
        const btn = card + ' [data-testid="account-owner-mymesh"]';
        const inMesh = (k) => page.evaluate((key) => MyNodes.keys().some((x) => x.toLowerCase() === key), k);
        const wasIn = await inMesh(K(c.key));
        await tapWhenSettled(page, card + ' [data-testid="account-owner-toggle"]');
        assert.strictEqual(await page.textContent(btn), c.before);
        await tapWhenSettled(page, btn);
        await page.waitForFunction((a) => { const b = document.querySelector(a.btn); return b && b.textContent === a.t; }, { btn, t: c.tapped });
        assert(st.posts.some((x) => x.body && x.body.op === c.op), 'no ' + c.op + ' sent');
        // The refusal: "Not saved to your account", the node back as it was.
        await page.waitForFunction(() => /Not saved to your account/.test((document.querySelector('.fav-notice') || {}).textContent || ''), null, { timeout: 20000 });
        await page.waitForFunction((a) => { const b = document.querySelector(a.btn); return b && b.textContent === a.t; }, { btn, t: c.before }, { timeout: 10000 });
        assert.strictEqual(await inMesh(K(c.key)), wasIn, 'My Mesh was not put back');
        assert.strictEqual(await page.getAttribute(btn, 'data-in-mesh'), wasIn ? 'yes' : 'no');
        assert.strictEqual(await page.getAttribute(card, 'data-open'), 'yes', 'the row closed');
        const f = await page.evaluate(() => document.activeElement && document.activeElement.getAttribute('data-testid'));
        assert.strictEqual(f, 'account-owner-mymesh', 'focus went to ' + f);
        assert.deepStrictEqual(errors, []);
      } finally { await ctx.close(); }
    });
  }

  // Review F2: a ?tab= named after an Object.prototype key opens nothing.
  await step('1280x800: ?tab=constructor, __proto__ and toString open no row and throw nothing', async () => {
    const { ctx, page, errors } = await newCtx({ viewport: { width: 1280, height: 800 }, own: 2, fol: 1 });
    try {
      for (const t of ['constructor', '__proto__', 'toString']) {
        await open(page, '#/account?tab=' + t);
        await page.reload({ waitUntil: 'domcontentloaded' });
        await page.waitForSelector('[data-testid="account-settings"]');
        await page.waitForTimeout(300);
        const rows = await rowState(page);
        assert(rows.every((r) => !r.open), t + ' opened ' + rows.filter((r) => r.open).map((r) => r.key).join(','));
        assert.strictEqual(await page.locator('[data-testid="account-owner-card"][data-open="yes"]').count(), 0, t + ' opened an owned row');
      }
      assert.deepStrictEqual(errors, []);
    } finally { await ctx.close(); }
  });

  // Review F3a: sign out and in again in one visit: no row of the earlier
  // account page is still open.
  await step('375x560: after a sign-out and a sign-in in the same visit, the rows open on arrival again', async () => {
    const { ctx, page, errors } = await newCtx({ viewport: { width: 375, height: 560 }, touch: true, own: 2, fol: 1 });
    try {
      await open(page);
      await tapWhenSettled(page, '[data-testid="account-row-name-toggle"]');
      await page.waitForFunction(() => document.querySelector('[data-testid="account-row-name"]').open);
      await tapWhenSettled(page, '[data-testid="account-row-favorites-toggle"]');
      await page.waitForFunction(() => document.querySelector('[data-testid="account-row-favorites"]').open && /tab=favorites/.test(location.hash));
      await page.evaluate(() => { window.__e2eLoad = 1; });
      await tapWhenSettled(page, '[data-testid="account-sign-out"]');
      await page.waitForSelector('#acctSearch', { timeout: 10000 });
      await page.fill('#acctSearch', 'Alice');
      await page.locator('.acct-pick').first().waitFor({ timeout: 5000 });
      await tapWhenSettled(page, '.acct-pick');
      await page.waitForSelector('[data-testid="account-this-is-me"]', { timeout: 20000 });
      await tapWhenSettled(page, '[data-testid="account-this-is-me"]');
      await page.waitForSelector('[data-testid="account-settings"]', { timeout: 10000 });
      assert.strictEqual(await page.evaluate(() => window.__e2eLoad), 1, 'the page was reloaded');
      const opened = (await rowState(page)).filter((r) => r.open).map((r) => r.key);
      // Only what the address names now may be open, not Display name from before.
      const want = /tab=favorites/.test(await page.evaluate(() => location.hash)) ? ['favorites'] : [];
      assert.deepStrictEqual(opened, want, 'open after signing in again: ' + opened.join(','));
      assert.strictEqual(await page.inputValue('#acctName'), 'Alice', 'the Display name body is the new one');
      assert.deepStrictEqual(errors, []);
    } finally { await ctx.close(); }
  });

  await step('1280x800: a link code proven while the page is open moves the node from You follow to You own, no reload, focus kept', async () => {
    const linkCode = { requestId: 'q1', code: 'LINK12', expiresAt: Date.now() + 3600e3, nodes: [{ pubkey: K(100), name: 'Followed 1', suggestedName: 'Followed 1 LINK12' }] };
    const { ctx, page, errors } = await newCtx({ viewport: { width: 1280, height: 800 }, own: 2, fol: 3, linkCode });
    try {
      await open(page);
      await page.evaluate(() => { window.__e2eLoad = 1; });
      assert(await page.isVisible('[data-testid="account-nodes"] .acct-remove[data-key="' + K(100) + '"]'), 'the node is not followed first');
      await page.focus('[data-testid="account-link-cmd"] + button');
      await page.waitForSelector('[data-testid="account-owner-card"][data-pubkey="' + K(100) + '"]', { timeout: 30000 });
      await page.waitForFunction((k) => !document.querySelector('[data-testid="account-nodes"] .acct-remove[data-key="' + k + '"]'), K(100), { timeout: 10000 });
      assert.strictEqual(await page.evaluate(() => window.__e2eLoad), 1, 'the page was reloaded');
      const f = await page.evaluate(() => document.activeElement && document.activeElement.className);
      assert(/acct-copy/.test(f), 'focus left the Copy button: ' + f);
      assert(await page.isVisible('[data-testid="account-link-code"]'), 'the link code went');
      const counts = await nodeCounts(page);
      assert.strictEqual(counts[K(100)], 1);
      assert.strictEqual(await page.textContent('[data-testid="account-own-count"]'), '3');
      assert.strictEqual(await page.textContent('[data-testid="account-follow-count"]'), '2');
      assert.deepStrictEqual(errors, []);
    } finally { await ctx.close(); }
  });

  // ── The keyboard and the mouse at 1280x800 ───────────────────────────
  for (const theme of ['light', 'dark']) {
    await step(`1280x800 ${theme}: Tab reaches each summary, Enter opens it, Delete account still asks first; the mouse opens a row`, async () => {
      const { ctx, page, errors } = await newCtx({ viewport: { width: 1280, height: 800 }, theme, own: 10, fol: 4 });
      try {
        await open(page, '#/account?tab=links&node=' + K(3));
        assert.strictEqual(await page.getAttribute('[data-testid="account-owner-card"][data-pubkey="' + K(3) + '"]', 'data-open'), 'yes', 'the old link does not open its row');
        // Review F4: from Sign out at the top, Tab alone reaches each summary, in the page's order.
        await page.focus('[data-testid="account-sign-out"]');
        const seen = [];
        for (let i = 0; i < 120 && seen[seen.length - 1] !== 'account-row-security-toggle'; i++) {
          await page.keyboard.press('Tab');
          const id = await page.evaluate(() => document.activeElement && document.activeElement.getAttribute('data-testid'));
          if (/^account-row-.*-toggle$/.test(id || '')) seen.push(id);
        }
        assert.deepStrictEqual(seen, ['signin', 'name', 'favorites', 'notices', 'security'].map((k) => 'account-row-' + k + '-toggle'), 'the summaries Tab reached');
        const closedAx = await focusedAx(page);
        assert.strictEqual(closedAx.role, 'DisclosureTriangle', 'the summary is not a disclosure: ' + closedAx.role);
        assert.match(closedAx.name, /^Security/);
        assert.notStrictEqual(closedAx.expanded, true, 'said open while closed');
        await page.keyboard.press('Enter');
        await page.waitForFunction(() => document.querySelector('[data-testid="account-row-security"]').open && /tab=security/.test(location.hash));
        assert.strictEqual((await focusedAx(page)).expanded, true, 'the open row is not said to be expanded');
        await page.keyboard.press('Tab');
        assert.strictEqual(await page.evaluate(() => document.activeElement.getAttribute('data-testid')), 'account-sign-out-all');
        await page.keyboard.press('Tab');
        await page.keyboard.press('Enter');
        await page.waitForSelector('[data-testid="account-confirm-yes"]');
        assert.match(await page.textContent('#acctConfirmQ'), /^Delete your account and its My Mesh list\? This browser keeps its own saved nodes\.$/);
        await page.keyboard.press('Escape');
        await page.waitForFunction(() => !document.querySelector('#acctConfirm'));
        assert.strictEqual(await page.evaluate(() => document.activeElement.getAttribute('data-testid')), 'account-delete');
        // Shift+Tab back to the summary; Enter closes it.
        await page.focus('[data-testid="account-row-security-toggle"]');
        await page.keyboard.press('Enter');
        await page.waitForFunction(() => !document.querySelector('[data-testid="account-row-security"]').open);
        await page.click('[data-testid="account-row-favorites-toggle"]');
        await page.waitForFunction(() => document.querySelector('[data-testid="account-row-favorites"]').open && /tab=favorites/.test(location.hash));
        assert(await page.isVisible('[data-testid="account-sync-favorites"]'));
        await noSideScroll(page);
        if (theme === 'light') await shot(page, '1762-1280x800-light');
        assert.deepStrictEqual(errors, []);
      } finally { await ctx.close(); }
    });
  }

  // ── Height at 375 px with 10 owned and 4 followed ────────────────────
  await step('375x560: the page height with 10 owned and 4 followed nodes (before: 3785 px on master)', async () => {
    const { ctx, page } = await newCtx({ viewport: { width: 375, height: 560 }, touch: true, own: 10, fol: 4 });
    try {
      await open(page);
      const h = await page.evaluate(() => Math.round(document.querySelector('.acct-page').getBoundingClientRect().height));
      console.log('    page height: ' + h + ' px (' + (h / 560).toFixed(1) + ' screens)');
      assert(h < 2000, 'the page is ' + h + ' px high');
    } finally { await ctx.close(); }
  });

  await browser.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
