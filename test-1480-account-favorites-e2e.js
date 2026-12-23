/**
 * E2E (#1480): an account's My Mesh nodes are favorites while signed in
 * and leave nothing behind in the browser's favorites after signing out.
 *
 * The CI server runs without accounts, so the /api/account* routes are
 * answered by Playwright in the shapes of cmd/server/accounts.go, as in
 * test-1018-account-e2e.js; nothing is written anywhere. The nodes are the
 * fixture's own (the first four /api/nodes answers): A and B are on the
 * account, C is starred by hand while signed in, D is on the account and
 * was also starred by hand before signing in.
 *
 * At 1280x800 (clicks) and at 375x560 (real taps):
 *   1. signed in, the Nodes table shows A and B starred while
 *      meshcore-favorites holds neither;
 *   2. a hand star on C is stored;
 *   3. a click on A's star turns it off and stores nothing; a second click
 *      turns it on again, still not stored;
 *   4. #1495: D's star clicked off removes its stored copy and stays off
 *      across a reload; turned on again, the hand star is stored again;
 *      B's star is clicked off and left off;
 *   5. Sign out on #/account, then Nodes: A and B are not starred, C and D
 *      are, meshcore-favorites is exactly the hand stars, and nothing about
 *      clicked-off stars is left in sessionStorage.
 *
 * Usage:
 *   BASE_URL=http://localhost:17480 node test-1480-account-favorites-e2e.js
 */
'use strict';
const { chromium } = require('playwright');
const { tapWhenSettled } = require('./tests/e2e-tap');

const BASE = process.env.BASE_URL || 'http://localhost:13581';
const PK = 'a1b2c3d4' + 'e5'.repeat(28);
const OLD = 'ab'.repeat(32); // a star set by hand before signing in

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
  console.log(`\n=== #1480 account favorites against ${BASE} ===\n`);

  // Three fixture nodes the Nodes table lists on its first page.
  const probe = await browser.newContext();
  const res = await probe.request.get(BASE + '/api/nodes?limit=4&sortBy=lastSeen');
  const body = await res.json();
  const keys = (body.nodes || body).slice(0, 4).map((n) => n.public_key);
  await probe.close();
  if (keys.length < 4) throw new Error('the fixture lists fewer than 4 nodes: ' + keys.length);
  const [A, B, C, D] = keys;

  for (const vp of [
    { name: '1280x800', viewport: { width: 1280, height: 800 }, touch: false },
    { name: '375x560', viewport: { width: 375, height: 560 }, touch: true },
  ]) {
    const ctx = await browser.newContext({ viewport: vp.viewport, hasTouch: vp.touch, isMobile: vp.touch });
    await ctx.addInitScript(([old, d]) => {
      try {
        // Once per context: a second tab (#1495) must not reset the browser.
        if (!sessionStorage.getItem('e2e-init') && !localStorage.getItem('e2e-init')) {
          sessionStorage.setItem('e2e-init', '1');
          localStorage.setItem('e2e-init', '1');
          localStorage.setItem('meshcore-user-level', 'experienced');
          for (const h of ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh']) localStorage.setItem('meshcore-gesture-hints-' + h, 'seen');
          localStorage.removeItem('meshcore-account-my-nodes');
          localStorage.removeItem('meshcore-my-nodes');
          localStorage.setItem('meshcore-favorites', JSON.stringify([old, d]));
        }
      } catch (_) {}
    }, [OLD, D]);
    const rec = { signedIn: true };
    const json = (r, status, b) => r.fulfill({ status, contentType: 'application/json', body: JSON.stringify(b) });
    await ctx.route((u) => pathOf(u).startsWith('/api/account'), (r) => {
      const req = r.request();
      const p = pathOf(req.url());
      const m = req.method();
      if (p === '/api/account/config') return json(r, 200, { enabled: true, available: true, sessionDays: 30, loginCodeMinutes: 15, maxMyNodes: 200 });
      if (p === '/api/account/session' && m === 'DELETE') { rec.signedIn = false; return r.fulfill({ status: 204, body: '' }); }
      if (p === '/api/account' && m === 'GET') {
        if (!rec.signedIn) return json(r, 401, { error: 'not signed in' });
        return json(r, 200, { identityPrefix: PK.slice(0, 8), identityName: 'Owner', signedInAt: Date.now(),
          identities: [{ id: 'e2e-identity-1', prefix: PK.slice(0, 8), addedAt: 1, current: true }],
          myNodes: [{ pubkey: A, name: 'A', addedAt: 1 }, { pubkey: B, name: 'B', addedAt: 2 }, { pubkey: D, name: 'D', addedAt: 3 }], limits: { maxMyNodes: 200 } });
      }
      return json(r, 404, { error: 'Not found' });
    });
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e)));

    const press = (sel) => vp.touch ? tapWhenSettled(page, sel, { minHeight: 1 }) : page.click(sel);
    const star = (k) => `#nodesBody .fav-star[data-fav="${k}"]`;
    const isOn = (k) => page.locator(star(k)).getAttribute('aria-pressed').then((v) => v === 'true');
    const waitPressed = (k, v) => page.waitForFunction(([key, want]) => document.querySelector(`#nodesBody .fav-star[data-fav="${key}"]`)?.getAttribute('aria-pressed') === want, [k, v], { timeout: 5000 });
    const stored = () => page.evaluate(() => JSON.parse(localStorage.getItem('meshcore-favorites') || '[]'));
    async function openNodes() {
      await page.goto(BASE + '/#/nodes', { waitUntil: 'domcontentloaded' });
      for (const k of [A, B, C, D]) await page.waitForSelector(star(k), { state: 'attached', timeout: 20000 });
    }

    await step(`${vp.name}: signed in, the account nodes are starred and not stored`, async () => {
      await page.goto(BASE + '/#/home', { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => window.MyNodes && MyNodes.signedIn(), null, { timeout: 15000 });
      await openNodes();
      assert(await isOn(A) && await isOn(B) && await isOn(D), 'A, B and D starred');
      assert(!(await isOn(C)), 'C not starred yet');
      const s = await stored();
      assert(JSON.stringify(s) === JSON.stringify([OLD, D]), 'meshcore-favorites unchanged: ' + JSON.stringify(s));
    });

    await step(`${vp.name}: a hand star is stored; A's star turns off and on, never stored`, async () => {
      await press(star(C));
      await page.waitForFunction((k) => document.querySelector(`#nodesBody .fav-star[data-fav="${k}"]`)?.getAttribute('aria-pressed') === 'true', C, { timeout: 5000 });
      assert(JSON.stringify(await stored()) === JSON.stringify([OLD, D, C]), 'C stored: ' + JSON.stringify(await stored()));
      await press(star(A));
      await page.waitForFunction((k) => document.querySelector(`#nodesBody .fav-star[data-fav="${k}"]`)?.getAttribute('aria-pressed') === 'false', A, { timeout: 5000 });
      assert(!(await stored()).includes(A), 'A not stored after turning it off');
      await press(star(A));
      await page.waitForFunction((k) => document.querySelector(`#nodesBody .fav-star[data-fav="${k}"]`)?.getAttribute('aria-pressed') === 'true', A, { timeout: 5000 });
      assert(JSON.stringify(await stored()) === JSON.stringify([OLD, D, C]), 'A still not stored: ' + JSON.stringify(await stored()));
    });

    await step(`${vp.name}: #1495 D's hand star clicked off stays off across a reload and comes back on`, async () => {
      await press(star(D));
      await waitPressed(D, 'false');
      assert(JSON.stringify(await stored()) === JSON.stringify([OLD, C]), 'D\'s stored copy removed: ' + JSON.stringify(await stored()));
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => window.MyNodes && MyNodes.signedIn(), null, { timeout: 15000 });
      for (const k of [A, B, C, D]) await page.waitForSelector(star(k), { state: 'attached', timeout: 20000 });
      assert(!(await isOn(D)), 'D still off after the reload');
      assert(await isOn(A) && await isOn(B) && await isOn(C), 'A, B and C still starred');
      await press(star(D));
      await waitPressed(D, 'true');
      assert(JSON.stringify(await stored()) === JSON.stringify([OLD, C, D]), 'D\'s hand star stored again: ' + JSON.stringify(await stored()));
      await press(star(B)); // left off: the sign-out below must forget it
      await waitPressed(B, 'false');
      const kept = await page.evaluate(() => sessionStorage.getItem('meshcore-favorites-account-hidden'));
      assert(kept && kept.includes(B), 'B\'s clicked-off star kept for this tab: ' + kept);
    });

    await step(`${vp.name}: #1495 a sign-out in another tab forgets this tab's clicked-off stars`, async () => {
      const tab2 = await ctx.newPage();
      await tab2.goto(BASE + '/api/healthz');
      // The other tab signs out (the account cache goes) and the same account
      // signs in again there before this tab reads its favorites.
      await tab2.evaluate(() => {
        const k = 'meshcore-account-my-nodes';
        const v = localStorage.getItem(k);
        localStorage.removeItem(k);
        localStorage.setItem(k, v);
      });
      await tab2.close();
      await page.waitForFunction(() => sessionStorage.getItem('meshcore-favorites-account-hidden') === null, null, { timeout: 5000 });
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => window.MyNodes && MyNodes.signedIn(), null, { timeout: 15000 });
      for (const k of [A, B, C, D]) await page.waitForSelector(star(k), { state: 'attached', timeout: 20000 });
      assert(await isOn(B), 'B shows again, through the account');
      assert(JSON.stringify(await stored()) === JSON.stringify([OLD, C, D]), 'hand stars unchanged: ' + JSON.stringify(await stored()));
      await press(star(B)); // off again: the sign-out below must forget it
      await waitPressed(B, 'false');
    });

    await step(`${vp.name}: after Sign out only the hand stars remain`, async () => {
      await page.goto(BASE + '/#/account', { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('[data-testid="account-signed-in"]', { timeout: 10000 });
      await press('[data-testid="account-sign-out"]');
      await page.waitForSelector('[data-testid="account-signin"]', { timeout: 10000 });
      await openNodes();
      assert(!(await isOn(A)) && !(await isOn(B)), 'A and B no longer starred');
      assert(await isOn(C) && await isOn(D), 'C and D still starred');
      const s = await stored();
      assert(JSON.stringify(s) === JSON.stringify([OLD, C, D]), 'meshcore-favorites is the hand stars only: ' + JSON.stringify(s));
      const left = await page.evaluate(() => sessionStorage.getItem('meshcore-favorites-account-hidden'));
      assert(left === null, 'clicked-off stars left in sessionStorage: ' + left);
      const w = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      assert(w <= 1, 'the page scrolls sideways by ' + w + ' px');
      assert(!errors.length, 'page errors: ' + errors.join(' | '));
    });
    await ctx.close();
  }

  await browser.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
