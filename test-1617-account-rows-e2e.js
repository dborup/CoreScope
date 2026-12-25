/**
 * E2E (#1617): "Nodes you own" on the account page, one compact row per
 * owned node, against a running server with the CI fixture.
 *
 * The CI server runs with accounts off, so /api/account* is answered by
 * Playwright in the shapes of cmd/server/accounts_links.go, and a write
 * answers 202 {requestId} and is applied only once GET
 * /api/account/requests/{id} has been asked twice, as the real ingestor
 * does it on its tick. Nothing is written anywhere.
 *
 * Asserts, with real taps from a cold start at 375x560 (light and dark)
 * and 360x640, and with the keyboard at 1280x800:
 *   1. every row is closed on arrival: a button with aria-expanded="false"
 *      holding the name, the summary line and the short badge, about 60 px
 *      high (a long name with an emoji wraps inside the row); the
 *      objection, more than one owner and the old-label opt-in show on the
 *      closed row; nothing scrolls sideways with 1, 3 and 12 nodes;
 *   2. a tap opens a row (more than one at once): one line per action of at
 *      least 44 px (Open node page, Edit station data, Show me publicly as
 *      owner with its help text, Leave this node), then how it was linked;
 *      the node page link is not inside the button;
 *   3. the opt-in: the row stays open and focus stays on its checkbox once
 *      the write is applied and the page is drawn again;
 *   4. Leave asks once; a tap elsewhere cancels; the second press leaves;
 *   5. "Link a node" in the heading: closed with owned nodes, a tap opens
 *      the picker; with a pending code it is open on arrival;
 *   6. the text of the rows has a contrast of at least 4.5:1 in both
 *      themes;
 *   7. the keyboard: Enter opens a row, Tab reaches the node page link and
 *      the checkbox, Space saves with focus kept, Escape cancels Leave, Enter twice leaves;
 *   8. one page: My nodes, Nodes you own, Notices, Your companions, Login
 *      methods and Display name share the heading row (size, distances,
 *      rule) and the rows (padding, rule), at 375x560 and 360x640.
 *
 * Usage:
 *   BASE_URL=http://localhost:13581 node test-1617-account-rows-e2e.js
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
const L = (i) => String(i).padStart(32, '0');
const DAY = Date.UTC(2026, 10, 1);
const LONG = 'Hilltop 🏔️ north mast repeater by the old water tower';

const pathOf = (url) => new URL(url).pathname;
const json = (r, status, body) => r.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) }).catch(() => {});

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.message || e)); }
}

// links: n owned nodes. The first has a long name with an emoji; the
// second is self-reported with an objection and an old-label opt-in; the
// third has two co-owners.
function makeLinks(n) {
  const out = [];
  for (let i = 1; i <= n; i++) {
    const l = { pubkey: K(i), name: i === 1 ? LONG : 'Node ' + i, role: i === 3 ? 'room' : 'repeater', linkId: L(i), tier: 'verified', method: 'manual',
      linkedAt: DAY, showPublic: false, showPublicConsent: 0, objectionOpen: false, coOwners: [] };
    if (i === 2) Object.assign(l, { name: 'Ridge', tier: 'self_reported', method: 'admin_login', showPublic: true, showPublicConsent: 0, objectionOpen: true });
    if (i === 3) l.coOwners = [{ label: 'Co-owner A', linkId: L(90), tier: 'verified', linkedAt: DAY }, { label: 'Co-owner B', linkId: L(91), tier: 'self_reported', linkedAt: DAY }];
    out.push(l);
  }
  return out;
}

(async () => {
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
  console.log(`\n=== #1617 compact rows on the account page against ${BASE} ===\n`);

  async function newCtx(o) {
    const touch = !!o.touch;
    const ctx = await browser.newContext({ viewport: o.viewport, hasTouch: touch, isMobile: touch, locale: 'en-GB', timezoneId: 'UTC' });
    const st = { links: makeLinks(o.nodes), posts: [], queued: {}, n: 0 };
    await ctx.addInitScript((a) => {
      try {
        if (!sessionStorage.getItem('e2e-init')) {
          sessionStorage.setItem('e2e-init', '1');
          localStorage.setItem('meshcore-theme', a.theme);
          localStorage.setItem('meshcore-user-level', 'experienced');
          ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh'].forEach((k) => localStorage.setItem('meshcore-gesture-hints-' + k, 'seen'));
          if (a.pending) sessionStorage.setItem('meshcore-account-link', JSON.stringify(a.pending));
        }
      } catch (_) {}
      const apply = () => document.documentElement && document.documentElement.setAttribute('data-theme', a.theme);
      apply();
      document.addEventListener('DOMContentLoaded', apply);
    }, { theme: o.theme || 'light', pending: o.pending || null });
    await ctx.route((u) => pathOf(u).startsWith('/api/account') || /^\/api\/nodes\/[0-9a-f]{64}\/owners$/.test(pathOf(u)), (r) => {
      const req = r.request();
      const p = pathOf(req.url());
      const m = req.method();
      if (/\/owners$/.test(p)) return json(r, 200, { verifiedOwners: 0 });
      if (p === '/api/account/config') return json(r, 200, { enabled: true, available: true, sessionDays: 30, loginCodeMinutes: 15, maxMyNodes: 200, passkeys: !!o.full });
      if (p === '/api/account' && m === 'GET') {
        return json(r, 200, {
          identityPrefix: 'a1b2c3d4', identityName: 'Anna T-Echo', displayName: '', signedInAt: DAY,
          myNodes: [{ pubkey: K(200), name: 'Valley', role: 'repeater' }],
          limits: { maxMyNodes: 200, maxOwnersPerNode: 5, maxNodesPerCode: 20, maxLinkedNodes: 200, objectionDays: 30 },
          links: st.links, notices: o.full ? [{ id: L(80), kind: 'co_owner_left', nodeName: 'Ridge', createdAt: DAY, read: true }] : [], unreadNotices: 0,
          identities: o.full ? [{ id: 'i1', prefix: 'a1b2c3d4', name: 'Anna T-Echo', label: 'Pocket', current: true, lastSignInAt: DAY }, { id: 'i2', prefix: 'b0b0b0b0', name: 'Home base', lastSignInAt: DAY }] : [],
          passkeys: o.full ? [{ id: 'p1', name: 'Laptop', createdAt: DAY, lastUsedAt: DAY }] : [],
        });
      }
      if (p === '/api/account/links/requests/q1') return json(r, 200, { status: 'pending', nodes: [{ pubkey: K(200), status: 'pending' }] });
      const queue = (apply) => {
        const id = 'f' + String(++st.n).padStart(15, '0');
        st.queued[id] = { polls: 0, apply };
        return json(r, 202, { requestId: id });
      };
      const vis = /^\/api\/account\/links\/([0-9a-f]{64})\/visibility$/.exec(p);
      if (vis && m === 'POST') {
        const body = JSON.parse(req.postData() || '{}');
        st.posts.push({ m, p, body });
        return queue(() => { const l = st.links.find((x) => x.pubkey === vis[1]); l.showPublic = body.showPublic; l.showPublicConsent = body.showPublic ? body.consent || 0 : 0; });
      }
      const del = /^\/api\/account\/links\/([0-9a-f]{64})$/.exec(p);
      if (del && m === 'DELETE') {
        st.posts.push({ m, p });
        return queue(() => { st.links = st.links.filter((x) => x.pubkey !== del[1]); });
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
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    return { ctx, page, st, errors };
  }

  const card = (pk) => '[data-testid="account-owner-card"][data-pubkey="' + pk + '"]';
  const toggle = (pk) => card(pk) + ' [data-testid="account-owner-toggle"]';
  const expanded = (page, sel) => page.getAttribute(sel, 'aria-expanded');
  const statusText = (page) => page.$eval('[data-testid="account-links-status"]', (e) => e.textContent);
  async function open(page) {
    await page.goto(BASE + '/#/account', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('[data-testid="account-owner-card"]', { timeout: 15000 });
  }
  async function noSideScroll(page) {
    const w = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    assert(w <= 1, 'the page scrolls sideways by ' + w + ' px');
  }
  async function shot(page, name) {
    if (!SHOT_DIR) return;
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(SHOT_DIR, name + '.png') });
  }
  // markBox remembers the row's checkbox; redrawn waits until the write is
  // applied and the page drawn again: "Saved" shows and the checkbox is a
  // new one (the old element is gone).
  const markBox = (page, pk) => page.$eval(card(pk) + ' [data-testid="account-show-public"]', (b) => { window.__e2eOldBox = b; });
  const redrawn = (page) => page.waitForFunction(() => {
    const st = document.querySelector('[data-testid="account-links-status"]');
    return /Saved: you are shown/.test((st && st.textContent) || '') && window.__e2eOldBox && !window.__e2eOldBox.isConnected;
  }, null, { timeout: 20000 });
  // focusedIn: the focused element's testid and the pubkey of its row.
  const focusedIn = (page) => page.evaluate(() => {
    const a = document.activeElement;
    const c = a && a.closest('[data-testid="account-owner-card"]');
    return { testid: a && a.getAttribute('data-testid'), pubkey: c && c.getAttribute('data-pubkey'), tag: a && a.tagName };
  });
  // contrastFails: every text of the rows below 4.5:1 against the colour
  // behind it (the first ancestor with an opaque background).
  const contrastFails = (page) => page.evaluate(() => {
    const rgb = (c) => { const m = String(c).match(/[\d.]+/g); if (!/^rgba?\(/.test(c) || !m) throw new Error('colour ' + c); return m.map(Number); };
    const lum = (c) => { const v = rgb(c).slice(0, 3).map((x) => { x /= 255; return x <= 0.03928 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4); }); return 0.2126 * v[0] + 0.7152 * v[1] + 0.0722 * v[2]; };
    const bg = (e) => { for (let n = e; n; n = n.parentElement) { const c = getComputedStyle(n).backgroundColor; const v = rgb(c); if (v.length < 4 || v[3] > 0.5) return c; } return 'rgb(255, 255, 255)'; };
    const sel = ['.acct-section-head h2', '.acct-head-link', '.acct-row-item', '.acct-owner-name', '.acct-owner-sum', '.acct-owner-attn', '.acct-owner-toggle .acct-tier', '.acct-owner-card > .acct-owner-warn',
      '.acct-owner-action-label', 'label.acct-owner-action', '.acct-leave', '.acct-visibility-help', '.acct-owner-meta', '[data-testid="account-link-toggle"]'];
    const out = [];
    sel.forEach((s) => document.querySelectorAll(s).forEach((e) => {
      if (!e.offsetParent) return;
      const a = lum(getComputedStyle(e).color), b = lum(bg(e));
      const r = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
      if (r < 4.5) out.push(s + ' ' + r.toFixed(2) + ' "' + e.textContent.trim().slice(0, 30) + '"');
    }));
    return out;
  });

  // ── Phones, 3 nodes, light and dark ─────────────────────────────────
  for (const theme of ['light', 'dark']) {
    const { ctx, page, st, errors } = await newCtx({ viewport: { width: 375, height: 560 }, touch: true, theme, nodes: 3 });
    await step(`375x560 ${theme}: cold start, every row closed, about 60 px, with what needs attention`, async () => {
      await open(page);
      const rows = await page.$$eval('[data-testid="account-owner-card"]', (cs) => cs.map((c) => {
        const t = c.querySelector('[data-testid="account-owner-toggle"]');
        const panel = c.querySelector('[data-testid="account-owner-panel"]');
        return { pk: c.getAttribute('data-pubkey'), tag: t.tagName, exp: t.getAttribute('aria-expanded'), h: t.getBoundingClientRect().height,
          links: t.querySelectorAll('a').length, panelShown: !!panel.offsetParent, text: t.textContent };
      }));
      assert.strictEqual(rows.length, 3);
      rows.forEach((r) => {
        assert(r.tag === 'BUTTON' && r.exp === 'false' && !r.panelShown && r.links === 0, JSON.stringify(r));
      });
      assert(rows[1].h >= 52 && rows[1].h <= 72 && rows[2].h >= 52 && rows[2].h <= 72, 'row heights ' + rows.map((r) => r.h).join(', '));
      assert(rows[0].h <= 110, 'the long name row is ' + rows[0].h + ' px');
      assert(/Only owner, not shown publicly/.test(rows[0].text) && /Verified owner/.test(rows[0].text), rows[0].text);
      assert(/Only owner, only the count shown/.test(rows[1].text) && /Admin login$/.test(rows[1].text.trim()), rows[1].text);
      assert(/3 owners, not shown publicly/.test(rows[2].text), rows[2].text);
      assert(await page.isVisible(card(K(2)) + ' [data-testid="account-objection-against"]'), 'the objection is not on the closed row');
      assert(await page.isVisible(card(K(2)) + ' [data-testid="account-owner-legacy-flag"]'), 'the old-label opt-in is not on the closed row');
      const attn = await page.$eval(card(K(3)) + ' [data-testid="account-owner-count"]', (e) => getComputedStyle(e).fontWeight);
      assert(Number(attn) >= 600, 'more than one owner is not marked: ' + attn);
      await noSideScroll(page);
      await shot(page, `1617-rows-closed-375-${theme}`);
    });
    await step(`375x560 ${theme}: "Link a node" in the heading opens and closes the picker`, async () => {
      const t = '[data-testid="account-link-toggle"]';
      assert.strictEqual(await expanded(page, t), 'false');
      assert(!(await page.isVisible('[data-testid="account-link-pick"]')));
      await tapWhenSettled(page, t);
      assert.strictEqual(await expanded(page, t), 'true');
      assert(await page.isVisible('[data-testid="account-link-pick"]'), 'the picker is not shown');
      assert(/Prove that you control/.test(await page.$eval('[data-testid="account-link-panel"]', (e) => e.textContent)));
      await noSideScroll(page);
      await tapWhenSettled(page, t);
      assert.strictEqual(await expanded(page, t), 'false');
    });
    await step(`375x560 ${theme}: a tap opens a row, two can be open, every action line is at least 44 px`, async () => {
      await tapWhenSettled(page, toggle(K(1)));
      await tapWhenSettled(page, toggle(K(2)));
      assert.strictEqual(await expanded(page, toggle(K(1))), 'true');
      assert.strictEqual(await expanded(page, toggle(K(2))), 'true');
      const lines = await page.$$eval(card(K(1)) + ' .acct-owner-action', (as) => as.map((a) => [a.textContent.trim(), Math.round(a.getBoundingClientRect().height)]));
      // #1762: the row says the node's place in My Mesh and changes it.
      assert.deepStrictEqual(lines.map((l) => l[0]), ['Open node page', 'Edit station data', 'Show me publicly as owner', 'Add to My Mesh', 'Leave this node']);
      lines.forEach((l) => assert(l[1] >= 44, l[0] + ' is ' + l[1] + ' px'));
      assert(/Linked 1 Nov 2026 with a code/.test(await page.$eval(card(K(1)) + ' [data-testid="account-owner-panel"]', (e) => e.textContent)));
      assert(/companion reported the login itself/.test(await page.$eval(card(K(2)) + ' [data-testid="account-owner-panel"]', (e) => e.textContent)));
      assert.strictEqual(await page.getAttribute(card(K(1)) + ' [data-testid="account-open-node"]', 'href'), '#/nodes/' + K(1));
      await noSideScroll(page);
      const bad = await contrastFails(page);
      assert(!bad.length, 'contrast under 4.5:1: ' + bad.join('; '));
      await shot(page, `1617-rows-open-375-${theme}`);
    });
    await step(`375x560 ${theme}: the opt-in keeps the row open and the focus on its checkbox`, async () => {
      await markBox(page, K(1));
      await tapWhenSettled(page, card(K(1)) + ' label.acct-check');
      await redrawn(page);
      assert.deepStrictEqual(JSON.parse(JSON.stringify(st.posts[0].body)), { showPublic: true, consent: 1 });
      assert(await page.isChecked(card(K(1)) + ' [data-testid="account-show-public"]'), 'not ticked after the re-read');
      assert.strictEqual(await expanded(page, toggle(K(1))), 'true', 'the row closed');
      assert.strictEqual(await expanded(page, toggle(K(2))), 'true', 'the other open row closed');
      assert.deepStrictEqual(await focusedIn(page), { testid: 'account-show-public', pubkey: K(1), tag: 'INPUT' });
      assert(/Only owner, shown publicly/.test(await page.textContent(toggle(K(1)))));
    });
    await step(`375x560 ${theme}: Leave asks once, a tap elsewhere cancels, the second press leaves`, async () => {
      const leave = card(K(2)) + ' [data-testid="account-leave"]';
      await tapWhenSettled(page, leave);
      assert.strictEqual(await page.textContent(leave), 'Confirm leave');
      await tapWhenSettled(page, card(K(2)) + ' .acct-visibility-help', { minHeight: 1 });
      assert.strictEqual(await page.textContent(leave), 'Leave this node', 'a tap elsewhere did not cancel');
      // Safari on iPhone gives a tapped button no focus, so no blur comes
      // (review of PR 1619, F1). Modelled here, as CI runs Chromium: a
      // prevented mousedown moves no focus. A tap in another row cancels too.
      await page.evaluate(() => {
        window.__noFocus = (e) => { if (e.target.closest('button')) e.preventDefault(); };
        document.addEventListener('mousedown', window.__noFocus, true);
      });
      await tapWhenSettled(page, leave);
      assert.strictEqual(await page.textContent(leave), 'Confirm leave');
      assert(await page.evaluate((s) => document.activeElement !== document.querySelector(s), leave), 'the model gave the button the focus');
      await tapWhenSettled(page, toggle(K(1)));
      assert.strictEqual(await page.textContent(leave), 'Leave this node', 'a tap in another row did not cancel');
      await tapWhenSettled(page, toggle(K(1)));
      assert.strictEqual(await expanded(page, toggle(K(1))), 'true', 'the other row is open again');
      await page.evaluate(() => document.removeEventListener('mousedown', window.__noFocus, true));
      assert(!st.posts.some((x) => x.m === 'DELETE'), 'sent before the second press');
      await tapWhenSettled(page, leave);
      await tapWhenSettled(page, leave);
      await page.waitForFunction((s) => !document.querySelector(s), card(K(2)), { timeout: 20000 });
      assert(/You left Ridge/.test(await statusText(page)));
      assert(st.posts.some((x) => x.m === 'DELETE' && x.p === '/api/account/links/' + K(2)));
      assert.strictEqual(await expanded(page, toggle(K(1))), 'true', 'the open row closed');
      await noSideScroll(page);
      assert(!errors.length, errors.join(' | '));
    });
    await ctx.close();
  }

  // ── 12 nodes at 360x640, 1 node at 375x560 ───────────────────────────
  {
    const { ctx, page, errors } = await newCtx({ viewport: { width: 360, height: 640 }, touch: true, theme: 'dark', nodes: 12 });
    await step('360x640 dark: 12 rows, closed, none wider than the screen; the last one opens', async () => {
      await open(page);
      assert.strictEqual(await page.locator('[data-testid="account-owner-card"]').count(), 12);
      const hs = await page.$$eval('[data-testid="account-owner-toggle"]', (ts) => ts.map((t) => t.getBoundingClientRect().height));
      hs.slice(1).forEach((h, i) => assert(h >= 52 && h <= 72, 'row ' + (i + 2) + ' is ' + h + ' px'));
      await noSideScroll(page);
      await tapWhenSettled(page, toggle(K(12)));
      assert.strictEqual(await expanded(page, toggle(K(12))), 'true');
      await noSideScroll(page);
      await shot(page, '1617-rows-12-360-dark');
      assert(!errors.length, errors.join(' | '));
    });
    await ctx.close();
  }
  {
    const { ctx, page, errors } = await newCtx({ viewport: { width: 375, height: 560 }, touch: true, theme: 'light', nodes: 1 });
    await step('375x560 light: one node; Open node page goes to the node page', async () => {
      await open(page);
      assert.strictEqual(await page.locator('[data-testid="account-owner-card"]').count(), 1);
      assert.strictEqual(await expanded(page, '[data-testid="account-link-toggle"]'), 'false');
      await noSideScroll(page);
      await tapWhenSettled(page, toggle(K(1)));
      await tapWhenSettled(page, card(K(1)) + ' [data-testid="account-open-node"]');
      await page.waitForFunction((pk) => location.hash.startsWith('#/nodes/' + pk), K(1), { timeout: 10000 });
      assert(!errors.length, errors.join(' | '));
    });
    await ctx.close();
  }
  {
    const pending = { requestId: 'q1', code: '7KX9QM', expiresAt: Date.now() + 3600e3, nodes: [{ pubkey: K(200), name: 'Valley', nameBudgetBytes: 31, suggestedName: 'Valley 7KX9QM' }] };
    const { ctx, page, errors } = await newCtx({ viewport: { width: 375, height: 560 }, touch: true, theme: 'light', nodes: 3, pending });
    await step('375x560: a pending code opens "Link a node" on arrival, with the code', async () => {
      await open(page);
      assert.strictEqual(await expanded(page, '[data-testid="account-link-toggle"]'), 'true');
      await page.waitForSelector('[data-testid="account-link-code-value"]', { state: 'visible', timeout: 10000 });
      assert.strictEqual(await page.textContent('[data-testid="account-link-code-value"]'), '7KX9QM');
      await noSideScroll(page);
      assert(!errors.length, errors.join(' | '));
    });
    await ctx.close();
  }

  // ── One page: every section shares the heading row and the rows ──────
  for (const vp of [{ width: 375, height: 560, theme: 'light' }, { width: 360, height: 640, theme: 'dark' }]) {
    const { ctx, page, errors } = await newCtx({ viewport: { width: vp.width, height: vp.height }, touch: true, theme: vp.theme, nodes: 3, full: true });
    // #1762: My nodes is now "You follow", Nodes you own "You own"; the
    // companions and login methods sit in the Sign-in row (opened here),
    // Favorites, Notices and Display name in rows whose summary names them.
    await step(`${vp.width}x${vp.height} ${vp.theme}: You own, You follow, Your companions and Login methods look like one page`, async () => {
      await open(page);
      await tapWhenSettled(page, '[data-testid="account-row-signin-toggle"]');
      await page.waitForSelector('[data-testid="account-login-methods"]', { timeout: 10000 });
      const look = await page.evaluate(() => {
        const px = (e, p) => getComputedStyle(e)[p];
        const secs = [...document.querySelectorAll('.acct-card > .acct-section, .acct-card .acct-links-host > .acct-section, .acct-card .acct-ids-host > .acct-section, .acct-card .acct-methods-host > .acct-section')];
        return {
          heads: secs.map((s) => { const h = s.querySelector(':scope > .acct-section-head'); const h2 = h && h.querySelector('h2');
            return h2 ? [h2.textContent.trim().split(/\s/)[0], px(h2, 'fontSize'), px(h, 'marginTop'), px(s, 'marginTop'), px(s, 'borderTopWidth')] : [s.className]; }),
          rows: [...document.querySelectorAll('.acct-row-item:not(.acct-owner-card)')].filter((e) => e.offsetParent).map((e) => [px(e, 'paddingTop'), px(e, 'borderBottomWidth')]),
        };
      });
      assert.deepStrictEqual(look.heads.map((h) => h[0]), ['You', 'You', 'Your', 'Login'], JSON.stringify(look.heads));
      const same = (i) => new Set(look.heads.map((h) => h[i])).size === 1;
      assert(same(1) && same(2) && same(3) && same(4), 'headings differ: ' + JSON.stringify(look.heads));
      assert(look.rows.length >= 6 && new Set(look.rows.map((r) => r.join())).size === 1, 'rows differ: ' + JSON.stringify(look.rows));
      await noSideScroll(page);
      const bad = await contrastFails(page);
      assert(!bad.length, 'contrast under 4.5:1: ' + bad.join('; '));
      assert(!errors.length, errors.join(' | '));
    });
    await ctx.close();
  }

  // ── The keyboard at 1280x800 ─────────────────────────────────────────
  {
    const { ctx, page, st, errors } = await newCtx({ viewport: { width: 1280, height: 800 }, touch: false, theme: 'light', nodes: 3 });
    await step('1280x800 keyboard: Enter opens, Tab reaches the link and the checkbox, Space saves with focus kept, Escape cancels Leave, Enter twice leaves', async () => {
      await open(page);
      await page.focus('[data-testid="account-link-toggle"]');
      await page.keyboard.press('Tab');
      assert.deepStrictEqual(await focusedIn(page), { testid: 'account-owner-toggle', pubkey: K(1), tag: 'BUTTON' });
      await page.keyboard.press('Enter');
      assert.strictEqual(await expanded(page, toggle(K(1))), 'true');
      await page.keyboard.press('Tab');
      assert.deepStrictEqual(await focusedIn(page), { testid: 'account-open-node', pubkey: K(1), tag: 'A' });
      await page.keyboard.press('Tab');
      assert.strictEqual((await focusedIn(page)).testid, 'account-edit-station');
      await page.keyboard.press('Tab');
      assert.strictEqual((await focusedIn(page)).testid, 'account-show-public');
      await markBox(page, K(1));
      await page.keyboard.press('Space');
      await redrawn(page);
      assert.deepStrictEqual(await focusedIn(page), { testid: 'account-show-public', pubkey: K(1), tag: 'INPUT' });
      assert.strictEqual(await expanded(page, toggle(K(1))), 'true');
      await page.keyboard.press('Tab');
      assert.strictEqual((await focusedIn(page)).testid, 'account-owner-mymesh'); // #1762
      await page.keyboard.press('Tab');
      assert.strictEqual((await focusedIn(page)).testid, 'account-leave');
      await page.keyboard.press('Enter');
      assert.strictEqual(await page.textContent(card(K(1)) + ' [data-testid="account-leave"]'), 'Confirm leave');
      await page.keyboard.press('Escape');
      assert.strictEqual(await page.textContent(card(K(1)) + ' [data-testid="account-leave"]'), 'Leave this node');
      await page.keyboard.press('Enter');
      await page.keyboard.press('Tab');
      assert.strictEqual(await page.textContent(card(K(1)) + ' [data-testid="account-leave"]'), 'Leave this node', 'moving on did not cancel');
      assert(!st.posts.some((x) => x.m === 'DELETE'));
      const visible = await page.evaluate(() => { const a = document.activeElement; const s = getComputedStyle(a); return s.outlineStyle !== 'none' || s.boxShadow !== 'none'; });
      assert(visible, 'no visible focus');
      await noSideScroll(page);
      await shot(page, '1617-rows-keyboard-1280');
      // Enter asks, Enter again leaves: once.
      await page.focus(card(K(1)) + ' [data-testid="account-leave"]');
      await page.keyboard.press('Enter');
      assert.strictEqual(await page.textContent(card(K(1)) + ' [data-testid="account-leave"]'), 'Confirm leave');
      await page.keyboard.press('Enter');
      await page.waitForFunction((s) => !document.querySelector(s), card(K(1)), { timeout: 20000 });
      assert.deepStrictEqual(st.posts.filter((x) => x.m === 'DELETE').map((x) => x.p), ['/api/account/links/' + K(1)]);
      assert(!errors.length, errors.join(' | '));
    });
    await ctx.close();
  }

  await browser.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
