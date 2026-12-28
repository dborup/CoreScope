/**
 * E2E (#1715): the health panel's "+ Add to My Mesh" on Home shows what
 * My Mesh holds after the account answers, and it and the × on a My Mesh
 * card take a tap in 44x44 px on a phone without moving the card.
 *
 * The CI server runs without accounts, so /api/account* is answered by
 * Playwright in the shapes of cmd/server/accounts.go (as in the #1685
 * suite): rec.answer picks what POST /api/account/my-nodes does with an
 * add: 'ok' (202, applied), 'lost' (applied, the reply never comes back)
 * or an HTTP status. The nodes, the Home search and the health panel are
 * the fixture's own; nothing is written.
 *
 * At 1280x800 (clicks, light) and 375x560 (real taps, dark), signed in with
 * A on My Mesh and B's health panel open from the Home search:
 *   1. an add answered 500 says Not saved, B is taken off again and the
 *      open panel offers "+ Add to My Mesh" again;
 *   2. tapped again, an add whose reply is lost says Not confirmed, B
 *      stays on My Mesh and the panel shows no button.
 * At 375x560 and 360x640 (touch), signed out with A on My Mesh and B's
 * panel open:
 *   3. every point of a 44x44 px square centred on the panel's button and
 *      on A's card's × lands on that control, and the controls, the banner
 *      and the card have the same box as without the hit area.
 *
 * Usage:
 *   BASE_URL=http://localhost:17715 node test-1715-home-health-claim-e2e.js
 *   (SHOT_DIR=/some/dir saves screenshots)
 */
'use strict';
const path = require('path');
const { chromium } = require('playwright');
const { tapWhenSettled } = require('./tests/e2e-tap');

const BASE = process.env.BASE_URL || 'http://localhost:13581';
const SHOT_DIR = process.env.SHOT_DIR || '';
const PK = 'a1b2c3d4' + 'e5'.repeat(28);
const NOT_SAVED = 'Not saved to your account. Internal error.';
const UNCONFIRMED = 'Not confirmed by your account yet. Reload the page in a moment to check.';
const CLAIM = '#homeHealth .health-claim';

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
  console.log(`\n=== #1715 the health panel's Add to My Mesh, against ${BASE} ===\n`);

  const probe = await browser.newContext();
  const res = await probe.request.get(BASE + '/api/nodes?limit=2&sortBy=lastSeen');
  const body = await res.json();
  const nodes = (body.nodes || body).slice(0, 2);
  await probe.close();
  if (nodes.length < 2 || !nodes[1].name) throw new Error('the fixture needs 2 nodes, the second with a name: ' + JSON.stringify(nodes));
  const [A, B] = nodes;

  // newCtx: signedIn answers /api/account* (A on the account's list);
  // signed out, A is on the browser's list.
  async function newCtx(vp, signedIn) {
    const ctx = await browser.newContext({ viewport: vp.viewport, hasTouch: vp.touch, isMobile: vp.touch });
    await ctx.addInitScript(([t, a]) => {
      try {
        if (!localStorage.getItem('e2e-init')) {
          localStorage.setItem('e2e-init', '1');
          localStorage.setItem('meshcore-theme', t);
          localStorage.setItem('meshcore-user-level', 'experienced');
          for (const h of ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh']) localStorage.setItem('meshcore-gesture-hints-' + h, 'seen');
          localStorage.removeItem('meshcore-account-favorites');
          localStorage.removeItem('meshcore-account-my-nodes');
          localStorage.setItem('meshcore-my-nodes', JSON.stringify(a ? [a] : []));
        }
      } catch (_) {}
    }, [vp.theme, signedIn ? null : { pubkey: A.public_key, name: A.name || 'A', addedAt: 1 }]);
    const rec = { writes: [], n: 0, outcomes: {}, answer: () => 'ok',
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
      if (!signedIn) return json(r, 401, { error: 'not signed in' });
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
        if (typeof a === 'number') return json(r, a, { error: 'internal error' });
        rec.n++;
        const id = 'fb' + String(rec.n).padStart(14, '0');
        apply(b);
        rec.outcomes[id] = { status: 'done' };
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

  // press: a real tap on a phone, a click on a desktop. The panel's button
  // is 34 px tall on a phone (its 44 px hit area is measured in step 3).
  async function press(page, vp, sel, minHeight) {
    if (vp.touch) await tapWhenSettled(page, sel, { minHeight: minHeight == null ? 44 : minHeight });
    else await page.click(sel);
  }
  const cardSel = (pk) => `#myNodesGrid .my-node-card[data-key="${pk}"]`;
  // openPanel: Home, then B's health panel from the Home search.
  async function openPanel(page, vp) {
    await page.goto(BASE + '/#/home', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector(cardSel(A.public_key), { timeout: 15000 });
    await press(page, vp, '#homeSearch');
    await page.fill('#homeSearch', '');
    await page.keyboard.type(B.name);
    const main = `#homeSuggest .suggest-item[data-key="${B.public_key}"] .suggest-main`;
    await page.waitForSelector(main, { timeout: 10000 });
    await press(page, vp, main, 20);
    await page.waitForSelector(CLAIM, { timeout: 15000 });
  }
  async function notice(page, tag, text, shotName) {
    await page.waitForFunction((t) => { const n = document.getElementById('favNotice'); return n && !n.hidden && n.textContent === t; }, text, { timeout: 15000 });
    await shot(page, shotName);
    await page.evaluate(() => { document.getElementById('favNotice').hidden = true; });
  }
  async function shot(page, name) {
    if (!SHOT_DIR) return;
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(SHOT_DIR, name + '.png') });
  }
  // claimShown: the panel's button as a finger sees it (null when none).
  const claimShown = (page) => page.evaluate((sel) => {
    const b = document.querySelector(sel);
    if (!b) return null;
    const r = b.getBoundingClientRect();
    return { visible: !b.hidden && r.width > 0 && r.height > 0, text: b.textContent.trim() };
  }, CLAIM);

  for (const vp of [
    { name: '1280x800', theme: 'light', viewport: { width: 1280, height: 800 }, touch: false },
    { name: '375x560', theme: 'dark', viewport: { width: 375, height: 560 }, touch: true },
  ]) {
    const tag = vp.name + ': ';
    const { ctx, page, rec, errors } = await newCtx(vp, true);

    await step(tag + 'an add answered 500 says Not saved and the open panel offers Add to My Mesh again', async () => {
      await openPanel(page, vp);
      await page.waitForFunction(() => MyNodes.signedIn(), null, { timeout: 10000 });
      rec.answer = () => 500;
      await press(page, vp, CLAIM, 30);
      await notice(page, tag, NOT_SAVED, `1715-${vp.name}-500`);
      await page.waitForFunction((pk) => !MyNodes.has(pk), B.public_key, { timeout: 5000 });
      const c = await claimShown(page);
      assert(c && c.visible && c.text === '+ Add to My Mesh', tag + 'the button is back: ' + JSON.stringify(c));
      assert(rec.writes.length === 1 && rec.writes[0].op === 'add', tag + 'one add was sent: ' + JSON.stringify(rec.writes));
    });

    await step(tag + 'tapped again, an add whose reply is lost says Not confirmed, stays, and the panel shows no button', async () => {
      rec.answer = () => 'lost';
      await press(page, vp, CLAIM, 30);
      await notice(page, tag, UNCONFIRMED, `1715-${vp.name}-lost`);
      assert(await page.evaluate((pk) => MyNodes.has(pk), B.public_key), tag + 'B is on My Mesh');
      const c = await claimShown(page);
      assert(!c || !c.visible, tag + 'no button: ' + JSON.stringify(c));
      assert(rec.writes.length === 2, tag + 'two adds were sent');
      assert(errors.length === 0, tag + 'page errors: ' + errors.join('; '));
    });
    await ctx.close();
  }

  // hitArea: centres the control, then reads every point of a 3 px grid
  // over the 44x44 px square around its middle, and the boxes of the
  // control, the panel's banner and A's card with and without the hit
  // area (a style that turns the ::before off).
  async function hitArea(page, sel) {
    return page.evaluate(async ([sel, cardSelA]) => {
      const el = document.querySelector(sel);
      el.scrollIntoView({ block: 'center' });
      await new Promise((ok) => requestAnimationFrame(() => requestAnimationFrame(ok)));
      const boxes = () => [el, document.querySelector('#homeHealth .health-banner'), document.querySelector(cardSelA)]
        .map((e) => { const r = e.getBoundingClientRect(); return [r.left, r.top, r.width, r.height].map((v) => Math.round(v * 10) / 10); });
      const r = el.getBoundingClientRect();
      const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
      const miss = [];
      for (let dx = -21.5; dx <= 21.5; dx += 43 / 15) {
        for (let dy = -21.5; dy <= 21.5; dy += 43 / 15) {
          const e = document.elementFromPoint(cx + dx, cy + dy);
          if (!e || !(e === el || el.contains(e))) miss.push([Math.round(dx), Math.round(dy), e ? e.className : null]);
        }
      }
      const withHit = boxes();
      const off = document.createElement('style');
      off.textContent = '.health-claim::before, .mnc-remove::before { display: none !important; }';
      document.head.appendChild(off);
      const without = boxes();
      off.remove();
      return { box: [r.width, r.height], miss: miss.slice(0, 5), misses: miss.length, same: JSON.stringify(withHit) === JSON.stringify(without), withHit, without };
    }, [sel, cardSel(A.public_key)]);
  }

  for (const vp of [
    { name: '375x560', theme: 'dark', viewport: { width: 375, height: 560 }, touch: true },
    { name: '360x640', theme: 'light', viewport: { width: 360, height: 640 }, touch: true },
  ]) {
    const tag = vp.name + ': ';
    const { ctx, page, errors } = await newCtx(vp, false);
    await step(tag + 'Add to My Mesh and the card\'s × take a tap in 44x44 px, and nothing moves', async () => {
      await openPanel(page, vp);
      await shot(page, `1715-${vp.name}-panel`);
      await press(page, vp, cardSel(A.public_key) + ' .mm-compact-toggle');
      for (const [name, sel] of [['Add to My Mesh', CLAIM], ['×', cardSel(A.public_key) + ' .mnc-remove']]) {
        const h = await hitArea(page, sel);
        assert(h.misses === 0, tag + name + ': ' + h.misses + ' points of the 44x44 square miss it, box ' + JSON.stringify(h.box) + ', e.g. ' + JSON.stringify(h.miss));
        assert(h.same, tag + name + ': the hit area moves the layout: ' + JSON.stringify(h));
      }
      assert(errors.length === 0, tag + 'page errors: ' + errors.join('; '));
    });
    await ctx.close();
  }

  await browser.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
