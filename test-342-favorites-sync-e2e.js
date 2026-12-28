/**
 * E2E (#342 M2): favorites follow the account, behind a switch that is off
 * by default.
 *
 * The CI server runs without accounts, so the /api/account* routes are
 * answered by Playwright in the shapes of cmd/server/accounts.go and
 * accounts_favorites.go, from a small state machine that applies each
 * queued write the way the ingestor does; nothing is written anywhere. The
 * nodes are the fixture's own (the first three /api/nodes answers).
 *
 * At 1280x800 (clicks) and 375x560 (real taps), each in light and dark:
 *   1. signed in with the switch off: the account page shows it unticked,
 *      and a star on Nodes is kept in this browser, nothing is sent;
 *   2. ticking it asks first and says exactly what is sent; Turn on sends
 *      one sync write, then the page lists this browser's star keys and
 *      Add all sends one add-all with exactly them;
 *   3. on Nodes a star sends add, clearing one sends remove, and the
 *      browser's own list is untouched;
 *   4. a refused write (429) shows "Not saved to your account" (on a phone
 *      above the bottom nav) and the account's list again;
 *   5. Sign out: the browser's own stars are shown again and the account
 *      copy is gone; signing in again shows the account's;
 *   6. unticking asks first and says what is deleted; Turn off sends one
 *      sync write and this browser keeps the account's favorites;
 *   7. controls are at least 44 px and nothing scrolls sideways;
 *   8. (review F2) a cold start with the account API down: a tapped star
 *      is refused with "Not saved to your account", nothing is sent and it
 *      does not look saved; once the API is back the next tap is sent;
 *   9. (review F1) a star another device added after this page read the
 *      account is kept in this browser when the switch is turned off;
 *  10. (review F6) after Not now a line keeps "N stars in this browser
 *      only" with Add all.
 * And with accounts off: no switch, stars stay in the browser, nothing is
 * sent.
 *
 * Usage:
 *   BASE_URL=http://localhost:17342 node test-342-favorites-sync-e2e.js
 *   (SHOT_DIR=/some/dir saves screenshots)
 */
'use strict';
const path = require('path');
const { chromium } = require('playwright');
const { tapWhenSettled } = require('./tests/e2e-tap');

const BASE = process.env.BASE_URL || 'http://localhost:13581';
const SHOT_DIR = process.env.SHOT_DIR || '';
const PK = 'a1b2c3d4' + 'e5'.repeat(28);
const OLD = 'ab'.repeat(32); // starred in this browser before, not a fixture node

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.stack || e)); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }
const pathOf = (u) => new URL(u).pathname;
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

(async () => {
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
  console.log(`\n=== #342 M2 favorites on the account against ${BASE} ===\n`);

  const probe = await browser.newContext();
  const res = await probe.request.get(BASE + '/api/nodes?limit=3&sortBy=lastSeen');
  const body = await res.json();
  const keys = (body.nodes || body).slice(0, 3).map((n) => n.public_key);
  await probe.close();
  if (keys.length < 3) throw new Error('the fixture lists fewer than 3 nodes: ' + keys.length);
  const [A, B, C] = keys;

  // newCtx: a browser with OLD and C starred, and the account API answered
  // by a state machine (rec) that applies each write as the ingestor does.
  async function newCtx(vp, theme, accountsOn) {
    const ctx = await browser.newContext({ viewport: vp.viewport, hasTouch: vp.touch, isMobile: vp.touch });
    await ctx.addInitScript(([t, favs]) => {
      try {
        if (!localStorage.getItem('e2e-init')) {
          localStorage.setItem('e2e-init', '1');
          localStorage.setItem('meshcore-theme', t);
          localStorage.setItem('meshcore-user-level', 'experienced');
          for (const h of ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh']) localStorage.setItem('meshcore-gesture-hints-' + h, 'seen');
          localStorage.removeItem('meshcore-account-my-nodes');
          localStorage.removeItem('meshcore-account-favorites');
          localStorage.removeItem('meshcore-my-nodes');
          localStorage.setItem('meshcore-favorites', JSON.stringify(favs));
        }
      } catch (_) {}
    }, [theme, [OLD, C]]);
    // down: every /api/account* request fails, as with the account API
    // unreachable (review F2); deleted: what each "turn off" deleted, by
    // request id, for its status (review F1).
    const rec = { signedIn: true, sync: false, favorites: [], writes: [], refuseNext: 0, n: 0, down: false, tried: 0, deleted: {} };
    const json = (r, status, b) => r.fulfill({ status, contentType: 'application/json', body: JSON.stringify(b) });
    await ctx.route((u) => pathOf(u).startsWith('/api/account'), (r) => {
      const req = r.request();
      const p = pathOf(req.url());
      const m = req.method();
      if (rec.down) { if (m === 'POST') rec.tried++; return r.abort('failed'); }
      if (p === '/api/account/config') return json(r, 200, { enabled: accountsOn, available: accountsOn, sessionDays: 30, loginCodeMinutes: 15, maxMyNodes: 200 });
      if (!accountsOn) return json(r, 404, { error: 'owner accounts are not enabled' });
      if (p === '/api/account/session' && m === 'DELETE') { rec.signedIn = false; return r.fulfill({ status: 204, body: '' }); }
      if (p === '/api/account' && m === 'GET') {
        if (!rec.signedIn) return json(r, 401, { error: 'not signed in' });
        return json(r, 200, { identityPrefix: PK.slice(0, 8), identityName: 'Owner', signedInAt: Date.now(), showNamePublic: false,
          identities: [{ id: 'e2e-identity-1', prefix: PK.slice(0, 8), addedAt: 1, current: true }],
          myNodes: [], sync: { favorites: rec.sync }, favorites: rec.sync ? rec.favorites.slice() : [],
          links: [], notices: [], unreadNotices: 0,
          limits: { maxMyNodes: 200, maxFavorites: 200, maxOwnersPerNode: 5, maxNodesPerCode: 10, maxLinkedNodes: 50, objectionDays: 14, maxIdentities: 5 } });
      }
      if (m === 'POST' && (p === '/api/account/favorites' || p === '/api/account/sync')) {
        const b = JSON.parse(req.postData() || '{}');
        rec.writes.push({ path: p, body: b });
        if (rec.refuseNext > 0) { rec.refuseNext--; return json(r, 429, { error: 'too many account changes right now, please try again later' }); }
        rec.n++;
        const id = 'fa' + String(rec.n).padStart(14, '0');
        if (p === '/api/account/sync') { rec.sync = !!b.favorites; if (!rec.sync) { rec.deleted[id] = rec.favorites; rec.favorites = []; } }
        else if (b.op === 'add' && !rec.favorites.includes(b.pubkey)) rec.favorites.push(b.pubkey);
        else if (b.op === 'remove') rec.favorites = rec.favorites.filter((k) => k !== b.pubkey);
        else if (b.op === 'add-all') b.pubkeys.forEach((k) => { if (!rec.favorites.includes(k)) rec.favorites.push(k); });
        return json(r, 202, { requestId: id });
      }
      if (p.startsWith('/api/account/requests/')) {
        const del = rec.deleted[p.split('/').pop()];
        return json(r, 200, del ? { status: 'done', favoritesDeleted: del } : { status: 'done' });
      }
      return json(r, 404, { error: 'Not found' });
    });
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    return { ctx, page, rec, errors };
  }

  for (const vp of [
    { name: '1280x800', viewport: { width: 1280, height: 800 }, touch: false },
    { name: '375x560', viewport: { width: 375, height: 560 }, touch: true },
  ]) {
    for (const theme of ['light', 'dark']) {
      const tag = `${vp.name} ${theme}`;
      const { ctx, page, rec, errors } = await newCtx(vp, theme, true);
      const press = (sel) => vp.touch ? tapWhenSettled(page, sel, { minHeight: 1 }) : page.click(sel);
      const star = (k) => `#nodesBody .fav-star[data-fav="${k}"]`;
      const waitPressed = (k, v) => page.waitForFunction(([key, want]) => document.querySelector(`#nodesBody .fav-star[data-fav="${key}"]`)?.getAttribute('aria-pressed') === want, [k, v], { timeout: 8000 });
      const browserList = () => page.evaluate(() => JSON.parse(localStorage.getItem('meshcore-favorites') || '[]'));
      const acctCopy = () => page.evaluate(() => localStorage.getItem('meshcore-account-favorites'));
      const favWrites = () => rec.writes.map((w) => w.body);
      // waitWrites: the route sees a write a moment after the click.
      async function waitWrites(n) {
        for (let i = 0; i < 80 && rec.writes.length < n; i++) await page.waitForTimeout(100);
        assert(rec.writes.length >= n, 'writes: ' + JSON.stringify(favWrites()));
      }
      async function openNodes() {
        await page.goto(BASE + '/#/nodes', { waitUntil: 'domcontentloaded' });
        for (const k of [A, B, C]) await page.waitForSelector(star(k), { state: 'attached', timeout: 20000 });
      }
      async function openAccount() {
        // #1762: the switch sits in the Favorites row; its link opens it.
        await page.goto(BASE + '/#/account?tab=favorites', { waitUntil: 'domcontentloaded' });
        await page.waitForSelector('[data-testid="account-favorites"]', { timeout: 15000 });
      }
      async function shot(name) {
        if (!SHOT_DIR) return;
        await page.waitForTimeout(400);
        await page.screenshot({ path: path.join(SHOT_DIR, `342-${vp.name}-${theme}-${name}.png`) });
      }
      async function layoutOk() {
        const w = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
        assert(w <= 0, 'scrolls sideways by ' + w + ' px');
        if (!vp.touch) return;
        const small = await page.evaluate(() => [...document.querySelectorAll('.acct-section-favorites button, .acct-section-favorites label.acct-check, #acctConfirm button')]
          .filter((b) => b.offsetParent && b.getBoundingClientRect().height < 44).map((b) => b.textContent.trim() + ' ' + b.getBoundingClientRect().height));
        assert(!small.length, 'controls under 44 px: ' + small.join(', '));
      }
      async function confirmInView() {
        const box = await page.evaluate(() => {
          const q = document.querySelector('#acctConfirm p').getBoundingClientRect();
          const y = document.querySelector('[data-testid="account-confirm-yes"]').getBoundingClientRect();
          const nav = document.querySelector('.bottom-nav');
          const nr = nav && getComputedStyle(nav).display !== 'none' ? nav.getBoundingClientRect() : null;
          return { qTop: q.top, yBottom: y.bottom, navTop: nr && nr.height > 0 ? nr.top : window.innerHeight };
        });
        assert(box.qTop >= 0 && box.yBottom <= box.navTop, 'the confirm box is not in view above the bottom nav: ' + JSON.stringify(box));
      }

      await step(`${tag}: switch off by default; a star stays in this browser, nothing is sent`, async () => {
        await openAccount();
        assert(!(await page.isChecked('#acctSyncFav')), 'the switch is ticked');
        const hint = await page.textContent('#acctSyncFavHint');
        assert(/Off by default/.test(hint) && /public key/.test(hint), 'hint: ' + hint);
        await layoutOk();
        await shot('1-off');
        await openNodes();
        await press(star(A));
        await waitPressed(A, 'true');
        assert(same(await browserList(), [OLD, C, A]), 'browser list: ' + JSON.stringify(await browserList()));
        await press(star(A));
        await waitPressed(A, 'false');
        assert(rec.writes.length === 0, 'sent while off: ' + JSON.stringify(rec.writes));
      });

      await step(`${tag}: turning it on says what is sent; Add all sends exactly this browser's stars`, async () => {
        await openAccount();
        await press('[data-testid="account-sync-favorites-label"]');
        const yes = page.locator('[data-testid="account-confirm-yes"]');
        await yes.waitFor({ timeout: 5000 });
        const q = await page.textContent('#acctConfirmQ');
        assert(/only the node's public key/.test(q) && !/the time/.test(q) && /2 stars are not sent/.test(q) &&
          /hidden while this is on and come back if you turn it off/.test(q), 'question: ' + q);
        assert(rec.writes.length === 0, 'sent before the owner confirmed');
        assert(!(await page.isChecked('#acctSyncFav')), 'ticked before the owner confirmed');
        await confirmInView();
        await layoutOk();
        await shot('2-confirm-on');
        await press('[data-testid="account-confirm-yes"]');
        await page.waitForSelector('[data-testid="account-fav-migrate"]', { timeout: 15000 });
        assert(same(favWrites(), [{ favorites: true }]), 'writes: ' + JSON.stringify(favWrites()));
        assert(await page.isChecked('#acctSyncFav'), 'not ticked after it applied');
        const listed = await page.$$eval('[data-testid="account-fav-keys"] code', (els) => els.map((e) => e.textContent));
        assert(same(listed, [OLD.slice(0, 8) + '…', C.slice(0, 8) + '…']), 'listed keys: ' + JSON.stringify(listed));
        await layoutOk();
        await shot('3-offer');
        // Review F6: after Not now a line keeps saying they are here.
        await press('[data-testid="account-fav-later"]');
        await page.waitForSelector('[data-testid="account-fav-local"]', { timeout: 10000 });
        assert(await page.locator('[data-testid="account-fav-migrate"]').count() === 0, 'the offer is still shown');
        const local = await page.textContent('[data-testid="account-fav-local"]');
        assert(/2 stars in this browser only, hidden while this is on/.test(local), 'line: ' + local);
        assert(rec.writes.length === 1, 'Not now sent something: ' + JSON.stringify(favWrites()));
        await layoutOk();
        await shot('3b-local');
        await press('[data-testid="account-fav-add"]');
        await page.waitForFunction(() => !document.querySelector('[data-testid="account-fav-local"]') && /Added 2/.test(document.querySelector('#acctFavStatus')?.textContent || ''), null, { timeout: 15000 });
        assert(same(favWrites()[1], { op: 'add-all', pubkeys: [OLD, C] }), 'add-all: ' + JSON.stringify(favWrites()[1]));
        assert(/2 \/ 200/.test(await page.textContent('[data-testid="account-fav-count"]')), 'count');
        await shot('4-on');
      });

      await step(`${tag}: on Nodes a star sends add, clearing one sends remove; the browser list is untouched`, async () => {
        await openNodes();
        await waitPressed(C, 'true');
        await press(star(A));
        await waitPressed(A, 'true');
        await press(star(C));
        await waitPressed(C, 'false');
        await waitWrites(4);
        const w = favWrites().slice(2);
        assert(same(w, [{ op: 'add', pubkey: A }, { op: 'remove', pubkey: C }]), 'writes: ' + JSON.stringify(w));
        assert(same(await browserList(), [OLD, C]), 'browser list changed: ' + JSON.stringify(await browserList()));
        assert(same(rec.favorites, [OLD, A]), 'account: ' + JSON.stringify(rec.favorites));
      });

      await step(`${tag}: a refused write says "Not saved to your account" and shows the account's list again`, async () => {
        rec.refuseNext = 1;
        await press(star(B));
        await page.waitForSelector('[data-testid="fav-notice"]:not([hidden])', { timeout: 8000 });
        const t = await page.textContent('[data-testid="fav-notice"]');
        assert(/Not saved to your account/.test(t) && /Too many account changes/.test(t), 'notice: ' + t);
        await waitPressed(B, 'false');
        const box = await page.evaluate(() => {
          const n = document.querySelector('[data-testid="fav-notice"]').getBoundingClientRect();
          const nav = document.querySelector('.bottom-nav');
          const nr = nav && getComputedStyle(nav).display !== 'none' ? nav.getBoundingClientRect() : null;
          return { top: n.top, bottom: n.bottom, left: n.left, right: n.right, navTop: nr && nr.height > 0 ? nr.top : window.innerHeight, vw: window.innerWidth };
        });
        assert(box.top >= 0 && box.bottom <= box.navTop && box.left >= 0 && box.right <= box.vw, 'the notice is not in view: ' + JSON.stringify(box));
        await shot('5-not-saved');
      });

      await step(`${tag}: the account API down at a cold start: a tapped star says Not saved, nothing is sent, it does not look saved`, async () => {
        rec.down = true;
        const before = rec.writes.length;
        try {
        await page.reload({ waitUntil: 'domcontentloaded' });
        for (const k of [A, B, C]) await page.waitForSelector(star(k), { state: 'attached', timeout: 20000 });
        await waitPressed(A, 'true'); // this browser's copy of the account's list
        await press(star(B));
        await page.waitForFunction(() => /cannot be reached/.test(document.querySelector('[data-testid="fav-notice"]:not([hidden])')?.textContent || ''), null, { timeout: 8000 });
        const t = await page.textContent('[data-testid="fav-notice"]');
        assert(/^Not saved to your account/.test(t), 'notice: ' + t);
        await page.waitForTimeout(300);
        assert(await page.getAttribute(star(B), 'aria-pressed') === 'false', 'the star looks saved');
        assert(!JSON.parse(await acctCopy()).keys.includes(B), 'kept in the account copy');
        assert(!(await browserList()).includes(B), 'kept in the browser list');
        assert(rec.tried === 0 && rec.writes.length === before, 'a write was sent: ' + rec.tried);
        const box = await page.evaluate(() => {
          const n = document.querySelector('[data-testid="fav-notice"]').getBoundingClientRect();
          const nav = document.querySelector('.bottom-nav');
          const nr = nav && getComputedStyle(nav).display !== 'none' ? nav.getBoundingClientRect() : null;
          return { top: n.top, bottom: n.bottom, navTop: nr && nr.height > 0 ? nr.top : window.innerHeight };
        });
        assert(box.top >= 0 && box.bottom <= box.navTop, 'the notice is not in view: ' + JSON.stringify(box));
        await shot('5b-unreachable');
        } finally {
          rec.down = false; // the later steps need the account API back
        }
        // Back: the next tap reads the account and is sent.
        await press(star(B));
        await waitPressed(B, 'true');
        await waitWrites(before + 1);
        assert(same(rec.writes[before].body, { op: 'add', pubkey: B }), 'write: ' + JSON.stringify(rec.writes[before]));
        await press(star(B));
        await waitPressed(B, 'false');
        await waitWrites(before + 2);
        assert(same(rec.favorites, [OLD, A]), 'account: ' + JSON.stringify(rec.favorites));
      });

      await step(`${tag}: sign out shows this browser's stars; signing in again shows the account's`, async () => {
        await openAccount();
        await press('[data-testid="account-sign-out"]');
        await page.waitForFunction(() => !window.MyNodes.signedIn(), null, { timeout: 10000 });
        assert(await acctCopy() === null, 'the account copy is still in this browser');
        await openNodes();
        await waitPressed(C, 'true');
        await waitPressed(A, 'false');
        rec.signedIn = true;
        await page.reload({ waitUntil: 'domcontentloaded' });
        for (const k of [A, B, C]) await page.waitForSelector(star(k), { state: 'attached', timeout: 20000 });
        await waitPressed(A, 'true');
        await waitPressed(C, 'false');
      });

      await step(`${tag}: turning it off says what is deleted; this browser keeps the account's favorites`, async () => {
        await openAccount();
        await press('[data-testid="account-sync-favorites-label"]');
        await page.locator('[data-testid="account-confirm-yes"]').waitFor({ timeout: 5000 });
        const q = await page.textContent('#acctConfirmQ');
        assert(/2 favorites are deleted from this site's server/.test(q) && /keeps them as its own stars/.test(q), 'question: ' + q);
        await confirmInView();
        await shot('6-confirm-off');
        const before = rec.writes.length;
        // Review F1: another device stars B after this page read the account.
        rec.favorites.push(B);
        await press('[data-testid="account-confirm-yes"]');
        await page.waitForFunction(() => /^Off\./.test(document.querySelector('#acctFavStatus')?.textContent || ''), null, { timeout: 15000 });
        const offText = await page.textContent('#acctFavStatus');
        assert(/keeps your 3 favorites/.test(offText), 'status: ' + offText);
        assert(same(favWrites().slice(before), [{ favorites: false }]), 'writes: ' + JSON.stringify(favWrites().slice(before)));
        assert(!(await page.isChecked('#acctSyncFav')), 'still ticked');
        assert(same((await browserList()).slice().sort(), [OLD, C, A, B].sort()), 'browser list: ' + JSON.stringify(await browserList()));
        assert(await acctCopy() === null, 'the account copy is still in this browser');
        await layoutOk();
        await openNodes();
        await waitPressed(A, 'true');
        await waitPressed(B, 'true');
        await waitPressed(C, 'true');
      });

      await step(`${tag}: no page errors`, async () => {
        assert(!errors.length, errors.join('\n'));
      });
      await ctx.close();
    }
  }

  await step('accounts off: no switch, stars stay in the browser, nothing is sent', async () => {
    const { ctx, page, rec, errors } = await newCtx({ viewport: { width: 375, height: 560 }, touch: true }, 'light', false);
    await page.goto(BASE + '/#/account', { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window.Account && window.Account.booted(), null, { timeout: 15000 });
    await page.waitForTimeout(300);
    assert(await page.locator('#acctSyncFav').count() === 0, 'a switch with accounts off');
    await page.goto(BASE + '/#/nodes', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector(`#nodesBody .fav-star[data-fav="${A}"]`, { state: 'attached', timeout: 20000 });
    await tapWhenSettled(page, `#nodesBody .fav-star[data-fav="${A}"]`, { minHeight: 1 });
    await page.waitForFunction((k) => JSON.parse(localStorage.getItem('meshcore-favorites') || '[]').includes(k), A, { timeout: 5000 });
    assert(rec.writes.length === 0, 'sent with accounts off');
    assert(!errors.length, errors.join('\n'));
    await ctx.close();
  });

  await browser.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
