/**
 * E2E (#1685): a My Mesh change the account refuses is taken back and the
 * page says so, the way a refused favorite star is.
 *
 * The CI server runs without accounts, so /api/account* is answered by
 * Playwright in the shapes of cmd/server/accounts.go from a small state
 * machine: rec.answer(body) picks what POST /api/account/my-nodes does
 * with each change (applied, an HTTP error, refused by the ingestor, or
 * no reply at all), and the account read returns what was applied. The
 * nodes and the Home search are the fixture's own; nothing is written.
 *
 * At 1280x800 (clicks, light) and 375x560 (real taps, dark), signed in
 * with A on My Mesh and the account read on the page:
 *   0. the notice's role="status" region is on the page, empty, before
 *      any notice;
 *   1. an add from the Home search answered 500 is taken back: the button
 *      offers the claim again, no card, "Not saved to your account. …" in
 *      view (above the bottom nav on a phone);
 *   2. a remove from the card's × answered 429: the card comes back;
 *   3. an add the ingestor refuses (status "error") is taken back and the
 *      notice gives its reason;
 *   4. an add whose reply is lost says "Not confirmed by your account
 *      yet. …" and is not taken back;
 *   5. two quick changes to different nodes, B's add refused (500) and A's
 *      remove applied: B is taken back, A stays removed, also after the
 *      account is read again.
 *
 * Usage:
 *   BASE_URL=http://localhost:17685 node test-1685-my-mesh-refused-e2e.js
 *   (SHOT_DIR=/some/dir saves screenshots)
 */
'use strict';
const path = require('path');
const { chromium } = require('playwright');
const { openMyMeshCard } = require('./tests/e2e-my-mesh-card');
const { tapWhenSettled } = require('./tests/e2e-tap');

const BASE = process.env.BASE_URL || 'http://localhost:13581';
const SHOT_DIR = process.env.SHOT_DIR || '';
const PK = 'a1b2c3d4' + 'e5'.repeat(28);
const TOO_MANY = 'too many account changes right now, please try again later';
const FULL = 'the list has reached its maximum number of nodes';
const UNCONFIRMED = 'Not confirmed by your account yet. Reload the page in a moment to check.';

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
  console.log(`\n=== #1685 a refused My Mesh change is taken back, against ${BASE} ===\n`);

  const probe = await browser.newContext();
  const res = await probe.request.get(BASE + '/api/nodes?limit=2&sortBy=lastSeen');
  const body = await res.json();
  const nodes = (body.nodes || body).slice(0, 2);
  await probe.close();
  if (nodes.length < 2 || !nodes[1].name) throw new Error('the fixture needs 2 nodes, the second with a name: ' + JSON.stringify(nodes));
  const [A, B] = nodes;

  async function newCtx(vp) {
    const ctx = await browser.newContext({ viewport: vp.viewport, hasTouch: vp.touch, isMobile: vp.touch });
    await ctx.addInitScript(([t]) => {
      try {
        if (!localStorage.getItem('e2e-init')) {
          localStorage.setItem('e2e-init', '1');
          localStorage.setItem('meshcore-theme', t);
          localStorage.setItem('meshcore-user-level', 'experienced');
          for (const h of ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh']) localStorage.setItem('meshcore-gesture-hints-' + h, 'seen');
          localStorage.removeItem('meshcore-account-favorites');
          localStorage.removeItem('meshcore-account-my-nodes');
          localStorage.setItem('meshcore-my-nodes', '[]');
        }
      } catch (_) {}
    }, [vp.theme]);
    // answer(b) → 'ok' (202, applied), 'refuse' (202, the ingestor says
    // FULL), 'lost' (applied, the reply never comes back) or an HTTP
    // status with its error.
    const rec = { writes: [], n: 0, outcomes: {}, answer: () => 'ok', delayMs: 0,
      myNodes: [{ pubkey: A.public_key, name: A.name || 'A', addedAt: 1 }] };
    const apply = (b) => {
      if (b.op === 'add') b.nodes.forEach((n) => { if (!rec.myNodes.some((x) => x.pubkey === n.pubkey)) rec.myNodes.push({ pubkey: n.pubkey, name: n.name || '', addedAt: 2 }); });
      else if (b.op === 'remove') rec.myNodes = rec.myNodes.filter((x) => x.pubkey.toLowerCase() !== b.pubkey);
    };
    const json = (r, status, b) => r.fulfill({ status, contentType: 'application/json', body: JSON.stringify(b) });
    await ctx.route((u) => pathOf(u).startsWith('/api/account'), async (r) => {
      const req = r.request();
      const p = pathOf(req.url());
      const m = req.method();
      if (p === '/api/account/config') return json(r, 200, { enabled: true, available: true, sessionDays: 30, loginCodeMinutes: 15, maxMyNodes: 200 });
      if (p === '/api/account' && m === 'GET') {
        return json(r, 200, { identityPrefix: PK.slice(0, 8), identityName: 'Owner', signedInAt: Date.now(), showNamePublic: false,
          identities: [{ id: 'e2e-identity-1', prefix: PK.slice(0, 8), addedAt: 1, current: true }],
          myNodes: rec.myNodes.slice(), sync: { favorites: false }, favorites: [], links: [], notices: [], unreadNotices: 0,
          limits: { maxMyNodes: 200, maxFavorites: 200, maxOwnersPerNode: 5, maxNodesPerCode: 10, maxLinkedNodes: 50, objectionDays: 14, maxIdentities: 5 } });
      }
      if (p === '/api/account/my-nodes' && m === 'POST') {
        const b = JSON.parse(req.postData() || '{}');
        rec.writes.push(b);
        const a = rec.answer(b);
        if (a === 'lost') { apply(b); return r.abort('failed'); }
        if (typeof a === 'number' && rec.delayMs) await new Promise((ok) => setTimeout(ok, rec.delayMs));
        if (typeof a === 'number') return json(r, a, { error: a === 429 ? TOO_MANY : 'internal error' });
        rec.n++;
        const id = 'fb' + String(rec.n).padStart(14, '0');
        if (a === 'refuse') rec.outcomes[id] = { status: 'error', error: FULL };
        else { apply(b); rec.outcomes[id] = { status: 'done' }; }
        return json(r, 202, { requestId: id });
      }
      if (p.startsWith('/api/account/requests/')) {
        const st = rec.outcomes[p.split('/').pop()];
        return st ? json(r, 200, st) : json(r, 404, { error: 'Not found' });
      }
      return json(r, 404, { error: 'Not found' });
    });
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    return { ctx, page, rec, errors };
  }

  async function press(page, vp, sel, minHeight) {
    if (vp.touch) await tapWhenSettled(page, sel, { minHeight: minHeight == null ? 44 : minHeight });
    else await page.click(sel);
  }
  const claimSel = (pk) => `#homeSuggest .suggest-claim[data-key="${pk}"]`;
  const cardSel = (pk) => `#myNodesGrid .my-node-card[data-key="${pk}"]`;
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
  // notice: waits for the line (text, or a RegExp source), checks it is in
  // view and inside the status region, and hides it for the next check.
  async function notice(page, tag, want, shotName) {
    await page.waitForFunction((w) => {
      const n = document.getElementById('favNotice');
      return n && !n.hidden && (w.re ? new RegExp(w.re).test(n.textContent) : n.textContent === w.text);
    }, want, { timeout: 15000 });
    const g = await page.evaluate(() => {
      const n = document.getElementById('favNotice');
      const r = n.getBoundingClientRect();
      const nav = document.querySelector('.bottom-nav');
      const nr = nav && nav.offsetParent !== null ? nav.getBoundingClientRect() : null;
      return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, vw: innerWidth, vh: innerHeight,
        navTop: nr ? nr.top : null, inRegion: n.parentElement.getAttribute('role') === 'status', text: n.textContent };
    });
    assert(g.inRegion, tag + 'the notice is inside the status region');
    assert(g.top >= 0 && g.bottom <= g.vh + 0.5 && g.left >= 0 && g.right <= g.vw + 0.5, tag + 'the notice is in view: ' + JSON.stringify(g));
    if (g.navTop != null) assert(g.bottom <= g.navTop + 0.5, tag + 'the notice is above the bottom nav: ' + JSON.stringify(g));
    await shot(page, shotName);
    await page.evaluate(() => { document.getElementById('favNotice').hidden = true; });
    return g.text;
  }
  async function shot(page, name) {
    if (!SHOT_DIR) return;
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(SHOT_DIR, name + '.png') });
  }
  const myKeys = (page) => page.evaluate(() => MyNodes.keys());
  const claimState = (page) => page.locator(claimSel(B.public_key)).evaluate((b) => ({ claimed: b.classList.contains('claimed'), text: b.textContent.trim() }));
  const onlyA = async (page, tag) => assert(JSON.stringify(await myKeys(page)) === JSON.stringify([A.public_key]), tag + 'MyNodes holds A only: ' + JSON.stringify(await myKeys(page)));
  const writesOf = (rec, op, pk) => rec.writes.filter((w) => w.op === op && (op === 'add' ? w.nodes[0].pubkey === pk : w.pubkey === pk.toLowerCase())).length;

  for (const vp of [
    { name: '1280x800', theme: 'light', viewport: { width: 1280, height: 800 }, touch: false },
    { name: '375x560', theme: 'dark', viewport: { width: 375, height: 560 }, touch: true },
  ]) {
    const tag = vp.name + ': ';
    const { ctx, page, rec, errors } = await newCtx(vp);

    await step(tag + 'the status region is there, empty, before any notice', async () => {
      await page.goto(BASE + '/#/home', { waitUntil: 'domcontentloaded' });
      await page.waitForSelector(cardSel(A.public_key), { timeout: 15000 });
      await page.waitForFunction(() => MyNodes.signedIn(), null, { timeout: 10000 });
      const r = await page.evaluate(() => [...document.querySelectorAll('[role="status"]')].filter((e) => e.classList.contains('fav-notice-region'))
        .map((e) => ({ text: e.textContent, kids: e.children.length })));
      assert(r.length === 1 && r[0].text === '' && r[0].kids === 0, tag + 'one empty region: ' + JSON.stringify(r));
    });

    await step(tag + 'an add answered 500 is taken back and says Not saved', async () => {
      rec.answer = () => 500;
      await search(page, vp);
      await press(page, vp, claimSel(B.public_key));
      const t = await notice(page, tag, { text: 'Not saved to your account. Internal error.' }, `1685-${vp.name}-500`);
      assert(t, tag + 'notice');
      await page.waitForFunction((pk) => !MyNodes.has(pk), B.public_key, { timeout: 5000 });
      const btn = await claimState(page);
      assert(!btn.claimed && btn.text === '+ Claim', tag + 'the button offers the claim again: ' + JSON.stringify(btn));
      assert(await page.locator(cardSel(B.public_key)).count() === 0, tag + 'no card for B');
      await onlyA(page, tag);
      assert(writesOf(rec, 'add', B.public_key) === 1, tag + 'one add was sent');
    });

    await step(tag + 'a remove from the card answered 429 is taken back: the card comes back', async () => {
      rec.answer = () => 429;
      await closeSearch(page);
      if (!vp.touch) await page.hover(cardSel(A.public_key));
      await openMyMeshCard(page.locator(cardSel(A.public_key)));
      await press(page, vp, cardSel(A.public_key) + ' .mnc-remove', 20);
      await notice(page, tag, { text: 'Not saved to your account. Too many account changes right now, please try again later.' }, `1685-${vp.name}-429`);
      await page.waitForSelector(cardSel(A.public_key), { timeout: 5000 });
      await onlyA(page, tag);
      assert(writesOf(rec, 'remove', A.public_key) === 1, tag + 'one remove was sent');
    });

    await step(tag + 'an add the ingestor refuses is taken back and says why', async () => {
      rec.answer = () => 'refuse';
      await search(page, vp);
      await press(page, vp, claimSel(B.public_key));
      await notice(page, tag, { text: 'Not saved to your account. The list has reached its maximum number of nodes.' }, `1685-${vp.name}-refused`);
      await page.waitForFunction((pk) => !MyNodes.has(pk) && !document.querySelector('#myNodesGrid .my-node-card[data-key="' + pk + '"]'), B.public_key, { timeout: 5000 });
      const btn = await claimState(page);
      assert(!btn.claimed, tag + 'the button offers the claim again: ' + JSON.stringify(btn));
      await onlyA(page, tag);
    });

    await step(tag + 'an add whose reply is lost says Not confirmed and stays', async () => {
      rec.answer = () => 'lost';
      await press(page, vp, claimSel(B.public_key));
      await notice(page, tag, { text: UNCONFIRMED }, `1685-${vp.name}-lost`);
      assert(await page.evaluate((pk) => MyNodes.has(pk), B.public_key), tag + 'B is not taken back');
      assert((await claimState(page)).claimed, tag + 'the button says Mine');
      // Back to A only on the account and here, for the next step.
      await page.evaluate((pk) => { const k = MyNodes.keys(); MyNodes.setAccount(MyNodes.accountRecord().id, MyNodes.list().filter((n) => n.pubkey !== pk), 200, MyNodes.accountRecord().ids); return k; }, B.public_key);
      rec.myNodes = rec.myNodes.filter((x) => x.pubkey !== B.public_key);
      await onlyA(page, tag);
    });

    await step(tag + 'two quick changes to different nodes: B\'s refused add leaves A\'s remove alone', async () => {
      // B's 500 comes back only after A's remove is sent.
      rec.answer = (b) => (b.op === 'add' ? 500 : 'ok');
      rec.delayMs = 1500;
      await page.waitForFunction((pk) => !document.querySelector('#homeSuggest .suggest-claim[data-key="' + pk + '"]').classList.contains('claimed'), B.public_key, { timeout: 5000 });
      await press(page, vp, claimSel(B.public_key));
      await closeSearch(page);
      if (!vp.touch) await page.hover(cardSel(A.public_key));
      await openMyMeshCard(page.locator(cardSel(A.public_key)));
      await press(page, vp, cardSel(A.public_key) + ' .mnc-remove', 20);
      assert(await page.evaluate((pk) => MyNodes.has(pk), B.public_key) && writesOf(rec, 'remove', A.public_key) === 2,
        tag + 'A\'s remove went out while B\'s add was still on its way');
      await notice(page, tag, { text: 'Not saved to your account. Internal error.' }, `1685-${vp.name}-two`);
      rec.delayMs = 0;
      // A's remove is applied; the read after its status shows the account.
      await page.waitForFunction(() => MyNodes.keys().length === 0, null, { timeout: 15000 });
      await page.waitForFunction((pks) => pks.every((pk) => !document.querySelector('#myNodesGrid .my-node-card[data-key="' + pk + '"]')), [A.public_key, B.public_key], { timeout: 5000 });
      assert(rec.myNodes.length === 0, tag + 'the account holds nothing: ' + JSON.stringify(rec.myNodes));
      await page.evaluate(() => localStorage.removeItem('meshcore-account-my-nodes'));
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => MyNodes.signedIn(), null, { timeout: 15000 });
      assert(JSON.stringify(await myKeys(page)) === '[]', tag + 'still nothing after a reload that reads the account');
      assert(errors.length === 0, tag + 'page errors: ' + errors.join('; '));
    });
    await ctx.close();
  }

  await browser.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
