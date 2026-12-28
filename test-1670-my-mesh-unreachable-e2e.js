/**
 * E2E (#1670): a My Mesh change made while the account cannot be reached
 * is never lost without a message.
 *
 * The CI server runs without accounts, so /api/account* is answered by
 * Playwright in the shapes of cmd/server/accounts.go from a small state
 * machine that applies each queued My nodes write the way the ingestor
 * does; nothing is written anywhere. The nodes and the Home search are the
 * fixture's own.
 *
 * At 1280x800 (clicks, light) and 375x560 (real taps, dark):
 *   1. a cold start with this browser's record of a signed-in visit while
 *      every /api/account* request fails: adding a node from the Home
 *      search and removing one from its My Mesh card each say "Not saved to
 *      your account. It cannot be reached right now, try again in a
 *      moment." in view, the list and the buttons show the old state, and
 *      nothing is sent;
 *      The health panel's "+ Add to My Mesh" says the same and stays;
 *   2. once the account answers again, the next add is read through and
 *      sent, and the node is still on My Mesh after a reload that reads the
 *      account (the cached copy is dropped first);
 *   3. signed out (401), adding and removing is the browser's own list at
 *      once, nothing is sent and nothing is said.
 *
 * Usage:
 *   BASE_URL=http://localhost:17670 node test-1670-my-mesh-unreachable-e2e.js
 *   (SHOT_DIR=/some/dir saves screenshots)
 */
'use strict';
const path = require('path');
const { chromium } = require('playwright');
const { tapWhenSettled } = require('./tests/e2e-tap');

const BASE = process.env.BASE_URL || 'http://localhost:13581';
const SHOT_DIR = process.env.SHOT_DIR || '';
const PK = 'a1b2c3d4' + 'e5'.repeat(28);
const NOT_SAVED = 'Not saved to your account. It cannot be reached right now, try again in a moment.';

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.stack || e)); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }
const pathOf = (u) => new URL(u).pathname;

(async () => {
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
  console.log(`\n=== #1670 My Mesh while the account cannot be reached, against ${BASE} ===\n`);

  const probe = await browser.newContext();
  const res = await probe.request.get(BASE + '/api/nodes?limit=2&sortBy=lastSeen');
  const body = await res.json();
  const nodes = (body.nodes || body).slice(0, 2);
  await probe.close();
  if (nodes.length < 2 || !nodes[1].name) throw new Error('the fixture needs 2 nodes, the second with a name: ' + JSON.stringify(nodes));
  const [A, B] = nodes;

  // newCtx: a browser with a record of a signed-in visit (A on the
  // account's list) unless signedOut, and the account API answered by rec.
  async function newCtx(vp, theme, signedOut) {
    const ctx = await browser.newContext({ viewport: vp.viewport, hasTouch: vp.touch, isMobile: vp.touch });
    const cached = signedOut ? null : JSON.stringify({ identityPrefix: PK.slice(0, 8), identities: ['e2e-identity-1'], max: 200,
      nodes: [{ pubkey: A.public_key, name: A.name || 'A', addedAt: '2026-12-01T00:00:00.000Z' }], favorites: false });
    await ctx.addInitScript(([t, acct, local]) => {
      try {
        if (!localStorage.getItem('e2e-init')) {
          localStorage.setItem('e2e-init', '1');
          localStorage.setItem('meshcore-theme', t);
          localStorage.setItem('meshcore-user-level', 'experienced');
          for (const h of ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh']) localStorage.setItem('meshcore-gesture-hints-' + h, 'seen');
          localStorage.removeItem('meshcore-account-favorites');
          if (acct) localStorage.setItem('meshcore-account-my-nodes', acct); else localStorage.removeItem('meshcore-account-my-nodes');
          localStorage.setItem('meshcore-my-nodes', local);
        }
      } catch (_) {}
    }, [theme, cached, JSON.stringify(signedOut ? [{ pubkey: A.public_key, name: A.name || 'A', addedAt: '2026-12-01T00:00:00.000Z' }] : [])]);
    // down: every /api/account* request fails, as with the server
    // restarting or no network; tried counts the POSTs made meanwhile.
    const rec = { down: !signedOut, signedIn: !signedOut, tried: 0, writes: [], n: 0,
      myNodes: signedOut ? [] : [{ pubkey: A.public_key, name: A.name || 'A', addedAt: 1 }] };
    const json = (r, status, b) => r.fulfill({ status, contentType: 'application/json', body: JSON.stringify(b) });
    await ctx.route((u) => pathOf(u).startsWith('/api/account'), (r) => {
      const req = r.request();
      const p = pathOf(req.url());
      const m = req.method();
      if (rec.down) { if (m === 'POST') rec.tried++; return r.abort('failed'); }
      if (p === '/api/account/config') return json(r, 200, { enabled: true, available: true, sessionDays: 30, loginCodeMinutes: 15, maxMyNodes: 200 });
      if (p === '/api/account' && m === 'GET') {
        if (!rec.signedIn) return json(r, 401, { error: 'not signed in' });
        return json(r, 200, { identityPrefix: PK.slice(0, 8), identityName: 'Owner', signedInAt: Date.now(), showNamePublic: false,
          identities: [{ id: 'e2e-identity-1', prefix: PK.slice(0, 8), addedAt: 1, current: true }],
          myNodes: rec.myNodes.slice(), sync: { favorites: false }, favorites: [], links: [], notices: [], unreadNotices: 0,
          limits: { maxMyNodes: 200, maxFavorites: 200, maxOwnersPerNode: 5, maxNodesPerCode: 10, maxLinkedNodes: 50, objectionDays: 14, maxIdentities: 5 } });
      }
      if (p === '/api/account/my-nodes' && m === 'POST') {
        const b = JSON.parse(req.postData() || '{}');
        rec.writes.push(b);
        if (b.op === 'add') b.nodes.forEach((n) => { if (!rec.myNodes.some((x) => x.pubkey === n.pubkey)) rec.myNodes.push({ pubkey: n.pubkey, name: n.name || '', addedAt: 2 }); });
        else if (b.op === 'remove') rec.myNodes = rec.myNodes.filter((x) => x.pubkey.toLowerCase() !== b.pubkey);
        rec.n++;
        return json(r, 202, { requestId: 'fb' + String(rec.n).padStart(14, '0') });
      }
      if (p.startsWith('/api/account/requests/')) return json(r, 200, { status: 'done' });
      return json(r, 404, { error: 'Not found' });
    });
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    return { ctx, page, rec, errors };
  }

  // press: a real tap on a phone (the visible box of the card's × is
  // smaller than its 44 px ::before target, hence minHeight), a click on
  // the desktop.
  async function press(page, vp, sel, minHeight) {
    if (vp.touch) await tapWhenSettled(page, sel, { minHeight: minHeight == null ? 44 : minHeight });
    else await page.click(sel);
  }
  const claimSel = (pk) => `#homeSuggest .suggest-claim[data-key="${pk}"]`;
  const cardSel = (pk) => `#myNodesGrid .my-node-card[data-key="${pk}"]`;
  // search: types B's name in the Home search and waits for its result.
  async function search(page, vp) {
    await press(page, vp, '#homeSearch');
    await page.fill('#homeSearch', '');
    await page.keyboard.type(B.name);
    await page.waitForSelector(claimSel(B.public_key), { timeout: 10000 });
  }
  async function closeSearch(page) {
    await page.fill('#homeSearch', '');
    await page.waitForFunction(() => !document.querySelector('#homeSuggest.open'));
  }
  // notice: waits for the not-saved line, checks it is in view (on a
  // phone above the bottom nav), and hides it for the next check.
  async function notice(page, tag, shotName) {
    await page.waitForFunction((t) => { const n = document.getElementById('favNotice'); return n && !n.hidden && n.textContent === t; }, NOT_SAVED, { timeout: 10000 });
    const g = await page.evaluate(() => {
      const r = document.getElementById('favNotice').getBoundingClientRect();
      const nav = document.querySelector('.bottom-nav');
      const nr = nav && nav.offsetParent !== null ? nav.getBoundingClientRect() : null;
      return { top: r.top, bottom: r.bottom, vh: innerHeight, navTop: nr ? nr.top : null };
    });
    assert(g.top >= 0 && g.bottom <= g.vh + 0.5, tag + 'the notice is in view: ' + JSON.stringify(g));
    if (g.navTop != null) assert(g.bottom <= g.navTop + 0.5, tag + 'the notice is above the bottom nav: ' + JSON.stringify(g));
    await shot(page, shotName);
    await page.evaluate(() => { const n = document.getElementById('favNotice'); n.hidden = true; n.textContent = ''; });
  }
  async function shot(page, name) {
    if (!SHOT_DIR) return;
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(SHOT_DIR, name + '.png') });
  }
  const myKeys = (page) => page.evaluate(() => MyNodes.keys());

  for (const vp of [
    { name: '1280x800', theme: 'light', viewport: { width: 1280, height: 800 }, touch: false },
    { name: '375x560', theme: 'dark', viewport: { width: 375, height: 560 }, touch: true },
  ]) {
    const tag = vp.name + ': ';
    const { ctx, page, rec, errors } = await newCtx(vp, vp.theme, false);

    await step(tag + 'cold start with the account API down: an add from the search says Not saved, the list and the button stay as they were, nothing is sent', async () => {
      await page.goto(BASE + '/#/home', { waitUntil: 'domcontentloaded' });
      await page.waitForSelector(cardSel(A.public_key), { timeout: 15000 });
      await search(page, vp);
      await press(page, vp, claimSel(B.public_key));
      await notice(page, tag, `1670-${vp.name}-add-not-saved`);
      const btn = await page.locator(claimSel(B.public_key)).evaluate((b) => ({ claimed: b.classList.contains('claimed'), text: b.textContent.trim() }));
      assert(!btn.claimed && btn.text === '+ Claim', tag + 'the button still offers the claim: ' + JSON.stringify(btn));
      assert(JSON.stringify(await myKeys(page)) === JSON.stringify([A.public_key]), tag + 'MyNodes still holds A only');
      assert(await page.locator(cardSel(B.public_key)).count() === 0, tag + 'no card for B');
      assert(rec.tried === 0 && rec.writes.length === 0, tag + 'nothing is sent: ' + rec.tried);
    });

    await step(tag + 'a remove from the My Mesh card says Not saved and the card stays', async () => {
      await closeSearch(page);
      if (!vp.touch) await page.hover(cardSel(A.public_key));
      if (vp.touch) await press(page, vp, cardSel(A.public_key) + ' .mm-compact-toggle');
      await press(page, vp, cardSel(A.public_key) + ' .mnc-remove', 20);
      await notice(page, tag, `1670-${vp.name}-remove-not-saved`);
      assert(await page.locator(cardSel(A.public_key)).count() === 1, tag + 'the card for A is still there');
      assert(JSON.stringify(await myKeys(page)) === JSON.stringify([A.public_key]), tag + 'MyNodes still holds A');
      assert(rec.tried === 0 && rec.writes.length === 0, tag + 'nothing is sent');
    });

    await step(tag + 'the health panel\'s Add to My Mesh says Not saved and stays', async () => {
      await search(page, vp);
      await press(page, vp, `#homeSuggest .suggest-item[data-key="${B.public_key}"] .suggest-main`, 20);
      await page.waitForSelector('#homeHealth .health-claim', { timeout: 15000 });
      // 34 px on a phone: an older touch-target gap, not this issue's.
      await press(page, vp, '#homeHealth .health-claim', 34);
      await notice(page, tag, `1670-${vp.name}-health-not-saved`);
      assert(await page.locator('#homeHealth .health-claim').count() === 1, tag + 'the button is still there');
      assert(JSON.stringify(await myKeys(page)) === JSON.stringify([A.public_key]), tag + 'MyNodes still holds A only');
      assert(rec.tried === 0 && rec.writes.length === 0, tag + 'nothing is sent');
    });

    await step(tag + 'once the account answers again, the next add is sent and is still there after a reload', async () => {
      rec.down = false;
      await search(page, vp);
      await press(page, vp, claimSel(B.public_key));
      await page.waitForFunction((pk) => document.querySelector('#homeSuggest .suggest-claim[data-key="' + pk + '"]').classList.contains('claimed'), B.public_key, { timeout: 10000 });
      await page.waitForSelector(cardSel(B.public_key), { timeout: 10000 });
      // #1715: the button stays in the panel, hidden while B is on My Mesh.
      assert(!(await page.locator('#homeHealth .health-claim').isVisible()), tag + 'the health panel follows: B is on My Mesh');
      assert(rec.writes.length === 1 && rec.writes[0].op === 'add' && rec.writes[0].nodes[0].pubkey === B.public_key, tag + 'one add with B: ' + JSON.stringify(rec.writes));
      assert(await page.evaluate(() => { const n = document.getElementById('favNotice'); return !n || n.hidden; }), tag + 'no notice');
      // The reload reads the account: the cached copy is dropped first, so
      // B can only come from the account.
      await page.evaluate(() => localStorage.removeItem('meshcore-account-my-nodes'));
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.waitForSelector(cardSel(B.public_key), { timeout: 15000 });
      const keys = await myKeys(page);
      assert(keys.includes(A.public_key) && keys.includes(B.public_key), tag + 'A and B after the reload: ' + JSON.stringify(keys));
      assert(await page.evaluate(() => MyNodes.signedIn()), tag + 'signed in');
      assert(errors.length === 0, tag + 'page errors: ' + errors.join('; '));
    });
    await ctx.close();

    await step(tag + 'signed out: an add and a remove are the browser list at once, nothing is sent or said', async () => {
      const so = await newCtx(vp, vp.theme, true);
      await so.page.goto(BASE + '/#/home', { waitUntil: 'domcontentloaded' });
      await so.page.waitForSelector(cardSel(A.public_key), { timeout: 15000 });
      await search(so.page, vp);
      await press(so.page, vp, claimSel(B.public_key));
      assert(await so.page.locator(claimSel(B.public_key)).evaluate((b) => b.classList.contains('claimed')), tag + 'the button says Mine at once');
      await so.page.waitForSelector(cardSel(B.public_key), { timeout: 10000 });
      await closeSearch(so.page);
      if (!vp.touch) await so.page.hover(cardSel(A.public_key));
      if (vp.touch) await press(so.page, vp, cardSel(A.public_key) + ' .mm-compact-toggle');
      await press(so.page, vp, cardSel(A.public_key) + ' .mnc-remove', 20);
      await so.page.waitForFunction((pk) => !MyNodes.has(pk), A.public_key, { timeout: 5000 });
      const local = await so.page.evaluate(() => JSON.parse(localStorage.getItem('meshcore-my-nodes')).map((n) => n.pubkey));
      assert(JSON.stringify(local) === JSON.stringify([B.public_key]), tag + 'the browser list is B: ' + JSON.stringify(local));
      assert(await so.page.evaluate(() => !MyNodes.signedIn()), tag + 'signed out');
      assert(so.rec.writes.length === 0, tag + 'nothing is sent');
      assert(await so.page.evaluate(() => { const n = document.getElementById('favNotice'); return !n || n.hidden; }), tag + 'nothing is said');
      assert(so.errors.length === 0, tag + 'page errors: ' + so.errors.join('; '));
      await so.ctx.close();
    });
  }

  await browser.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
