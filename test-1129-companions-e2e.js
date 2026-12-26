/**
 * E2E (#1129 M2): "Your companions" on the account page — several
 * companions per owner account: list, add (Bluetooth/USB and the code in
 * the name), label and remove, against a running server with the CI
 * fixture.
 *
 * The CI server runs with accounts off, so the /api/account* routes are
 * answered by Playwright in the shapes of cmd/server/accounts_identities.go;
 * nothing is written anywhere. Like the real stack, a write answers 202
 * {requestId} and changes nothing yet: the "ingestor" applies it once its
 * status is asked (queued first). The Bluetooth/USB add runs the REAL
 * public/companion-link.js over the fake signing companion
 * (tests/e2e-fake-signer.js). Real taps (tapWhenSettled) at 375x560 in
 * light and dark, clicks at 1280x800.
 *
 * Asserts:
 *   1. the section lists the companions by label or name and 8 hex
 *      characters only, marks this browser's, shows the last sign-in, and
 *      no full key reaches the page, the URL or storage;
 *   2. add with USB: SELF_INFO's key gets a CoreScope-addid-v1 challenge, the
 *      companion signs it, the signature is posted, "Added" once the
 *      ingestor says so, and the list then has the new companion; only
 *      APP_START and SIGN_* frames reach the companion;
 *   2b. firmware before v1.4.0 (#1170 M2): the too-old text, nothing posted;
 *   3. add with a code: the key is pasted, the code and the name to set
 *      are shown and fit, the status follows queued → pending → refused
 *      (taken), which says the other account must be deleted first and
 *      that accounts are never merged; a reload resumes a waiting code;
 *   4. 409s at the start say "on your account already" and "maximum";
 *      at the cap the add button gives way to the cap line;
 *   5. rename posts {label}, then the list shows it once applied;
 *   6. remove asks first, sends DELETE, then says every session ended and
 *      shows the sign-in; the only companion has no Remove button and the
 *      last-companion line;
 *   7. controls at least 44 px, nothing scrolls sideways.
 *
 * Usage:
 *   BASE_URL=http://localhost:13700 node test-1129-companions-e2e.js
 * Optional: SCREENSHOT_DIR=<dir> writes the PR screenshots.
 */
'use strict';
const { chromium } = require('playwright');
const crypto = require('crypto');
const path = require('path');
const { tapWhenSettled } = require('./tests/e2e-tap');
const { testKey, installFake } = require('./tests/e2e-fake-signer');

const BASE = process.env.BASE_URL || 'http://localhost:13700';
const SHOT_DIR = process.env.SCREENSHOT_DIR || '';
const HOME = 'a1b2c3d4' + 'e5'.repeat(28);
const POCKET = testKey(11);
const TAKEN = 'f00dcafe' + '77'.repeat(28);
const IID = (c) => c.repeat(32);
const CHALLENGE_ID = 'c1'.repeat(16);
const ADD_REQ = 'abcdef0123450001';
const CODE_REQ = 'abcdef0123450002';
const CODE = '7KX9QM';

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.stack || e)); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }
const pathOf = (u) => new URL(u).pathname;

function accountBody(rec) {
  return {
    identityPrefix: HOME.slice(0, 8), identityName: 'Anna Home', signedInAt: Date.now(),
    identities: rec.ids.map((i) => Object.assign({}, i)),
    myNodes: [],
    limits: { maxMyNodes: 200, maxOwnersPerNode: 5, maxNodesPerCode: 20, maxLinkedNodes: 200, objectionDays: 30, maxIdentities: rec.max },
    links: [], notices: [], unreadNotices: 0,
  };
}

(async () => {
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
  console.log(`\n=== #1129 several companions per account against ${BASE} ===\n`);

  async function newCtx(theme, o) {
    o = o || {};
    const phone = o.viewport !== 'desktop';
    const ctx = await browser.newContext(phone
      ? { viewport: { width: 375, height: 560 }, hasTouch: true, isMobile: true }
      : { viewport: { width: 1280, height: 800 } });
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
    await ctx.addInitScript(installFake, { pubkey: POCKET.pubHex, name: 'Anna Pocket', serial: o.serial !== false, bluetooth: o.bluetooth !== false, firmware: o.firmware || '' });
    await ctx.exposeFunction('__fakeSign', (hexData) => crypto.sign(null, Buffer.from(hexData, 'hex'), POCKET.priv).toString('hex'));
    const rec = {
      ids: (o.ids || [
        { id: IID('a'), prefix: HOME.slice(0, 8), name: 'Anna Home', label: 'Home', addedAt: Date.UTC(2026, 10, 1), lastLoginAt: Date.UTC(2026, 11, 2), current: true },
        { id: IID('b'), prefix: 'b0b0b0b0', name: 'Anna Work', addedAt: Date.UTC(2026, 11, 1) },
      ]).slice(),
      max: o.max || 5, posts: [], challenges: [], signed: [], queued: {}, polls: {}, signedIn: true, issued: null, conflict: o.conflict || null,
    };
    const json = (r, status, body) => r.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    const queue = (r, id, apply) => { rec.queued[id] = { polls: 0, apply, applied: false }; return json(r, 202, { requestId: id }); };
    await ctx.route((u) => pathOf(u).startsWith('/api/account'), (r) => {
      const req = r.request();
      const p = pathOf(req.url());
      const m = req.method();
      const body = req.postData() ? JSON.parse(req.postData()) : null;
      if (m !== 'GET') rec.posts.push({ m, p, body });
      if (p === '/api/account/config') return json(r, 200, { enabled: true, available: true, sessionDays: 30, loginCodeMinutes: 15, maxMyNodes: 200, signatureAdd: o.signatureAdd !== false });
      if (p === '/api/account' && m === 'GET') return rec.signedIn ? json(r, 200, accountBody(rec)) : json(r, 401, { error: 'not signed in' });
      if (p === '/api/account/identities/add/challenge' && m === 'POST') {
        rec.challenges.push(body);
        const exp = Date.now() + 120000;
        // #1170 M2: "CoreScope-addid-v1\n" + host + "\n" + pubkey + "\n" + nonce + "\n" + expiresAtMs.
        rec.issued = 'CoreScope-addid-v1\n' + (o.challengeHost || new URL(req.url()).host) + '\n' + body.pubkey + '\n' + 'ad'.repeat(16) + '\n' + exp;
        return json(r, 200, { challengeId: CHALLENGE_ID, challenge: rec.issued, expiresAt: exp });
      }
      if (p === '/api/account/identities/add/signed' && m === 'POST') {
        rec.signed.push(body);
        const ok = body.challengeId === CHALLENGE_ID && crypto.verify(null, Buffer.from(rec.issued, 'utf8'), POCKET.pubKey, Buffer.from(body.signature, 'hex'));
        if (!ok) return json(r, 401, { error: "the companion's signature was not accepted, please try again" });
        return json(r, 202, { requestId: ADD_REQ });
      }
      if (p === '/api/account/identities' && m === 'POST') {
        if (rec.conflict) return json(r, 409, { error: rec.conflict });
        return json(r, 202, { requestId: CODE_REQ, code: CODE, expiresAt: Date.now() + 900000, nameBudgetBytes: 31, suggestedName: 'Spare ' + CODE });
      }
      const st = /^\/api\/account\/identities\/requests\/([0-9a-f]{16})$/.exec(p);
      if (st) {
        const n = rec.polls[st[1]] = (rec.polls[st[1]] || 0) + 1;
        if (n < 2) return json(r, 200, { status: 'queued' });
        // PR#1190 N1: the queue refuses an add by signature after the proof.
        if (st[1] === ADD_REQ && o.addRefused) return json(r, 200, { status: 'refused', refusal: 'taken', error: 'this companion already has its own account' });
        if (st[1] === ADD_REQ) {
          if (!rec.ids.some((i) => i.id === IID('c'))) rec.ids.push({ id: IID('c'), prefix: POCKET.pubHex.slice(0, 8), name: 'Anna Pocket', addedAt: Date.now() });
          return json(r, 200, { status: 'added' });
        }
        if (n < (o.refuseAfter || 3)) return json(r, 200, { status: 'pending', expiresAt: Date.now() + 900000 });
        return json(r, 200, { status: 'refused', refusal: 'taken', error: 'this companion already has its own account' });
      }
      const lab = /^\/api\/account\/identities\/([0-9a-f]{32})\/label$/.exec(p);
      if (lab && m === 'POST') return queue(r, 'f000000000000011', () => { rec.ids.forEach((i) => { if (i.id === lab[1]) i.label = body.label || undefined; }); });
      const del = /^\/api\/account\/identities\/([0-9a-f]{32})$/.exec(p);
      if (del && m === 'DELETE') {
        if (rec.ids.length <= 1) return json(r, 409, { error: "this is the account's only companion. Delete the account instead" });
        rec.signedIn = false; // the server clears this browser's cookie at once
        return queue(r, 'f000000000000012', () => { rec.ids = rec.ids.filter((i) => i.id !== del[1]); });
      }
      const q = /^\/api\/account\/requests\/([0-9a-f]{16})$/.exec(p);
      if (q && rec.queued[q[1]]) {
        const w = rec.queued[q[1]];
        w.polls++;
        if (w.polls < 2) return json(r, 200, { status: 'queued' });
        if (!w.applied) { w.applied = true; w.apply(); }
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
  async function smallControls(page) {
    return page.evaluate(() => [...document.querySelectorAll('[data-testid="account-companions"] button, [data-testid="account-companions"] input')]
      .filter((b) => b.offsetParent && b.getBoundingClientRect().height < 44)
      .map((b) => (b.textContent || b.getAttribute('aria-label') || b.tagName).trim().slice(0, 40)));
  }
  async function shot(page, name, sel) {
    if (!SHOT_DIR) return;
    await page.locator(sel || '[data-testid="account-companions"]').first().scrollIntoViewIfNeeded();
    await page.waitForTimeout(400);
    await page.screenshot({ path: path.join(SHOT_DIR, name + '.png') });
  }
  async function tap(page, sel, phone) {
    if (phone) await tapWhenSettled(page, sel);
    else await page.click(sel);
  }
  async function open(page) {
    // #1762: the companions sit in the Sign-in row; its link opens it.
    await page.goto(BASE + '/#/account?tab=signin', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('[data-testid="account-companions"]', { timeout: 20000 });
  }
  async function noKeysAnywhere(page) {
    const html = await page.content();
    const stored = await page.evaluate(() => JSON.stringify({ l: Object.assign({}, localStorage), s: Object.assign({}, sessionStorage) }));
    for (const k of [HOME, POCKET.pubHex, TAKEN]) {
      assert(!html.includes(k) && !page.url().includes(k) && !stored.includes(k), 'a full companion key reached the page, URL or storage');
    }
  }

  for (const theme of ['light', 'dark']) {
    await step(`375x560 ${theme}: list, add with USB, rename, real taps`, async () => {
      const { ctx, rec } = await newCtx(theme, { bluetooth: false });
      const page = await ctx.newPage();
      await open(page);
      const list = await page.locator('[data-testid="account-companion"]').allTextContents();
      assert(list.length === 2, 'two companions: ' + JSON.stringify(list));
      assert(/Home/.test(list[0]) && list[0].includes(HOME.slice(0, 8) + '…') && /This browser/.test(list[0]) && /Last sign-in/.test(list[0]), 'the first: ' + list[0]);
      assert(/Anna Work/.test(list[1]) && /Not used to sign in yet/.test(list[1]) && !/This browser/.test(list[1]), 'the second: ' + list[1]);
      assert((await page.locator('[data-testid="account-companion-count"]').textContent()) === '2 / 5', 'the count');
      await noKeysAnywhere(page);
      await shot(page, `1129-companions-375-${theme}`);

      await tap(page, '[data-testid="account-add-companion"]', true);
      await page.waitForSelector('[data-testid="account-add-usb"]');
      assert(await page.locator('[data-testid="account-add-bluetooth"]').count() === 0, 'no Bluetooth button without Web Bluetooth');
      await shot(page, `1129-add-choose-375-${theme}`, '[data-testid="account-add-flow"]');
      await tap(page, '[data-testid="account-add-usb"]', true);
      await page.waitForFunction(() => /Added/.test((document.querySelector('[data-testid="account-companions-status"]') || {}).textContent || ''), null, { timeout: 20000 });
      assert(rec.challenges.length === 1 && rec.challenges[0].pubkey === POCKET.pubHex, 'challenge for the SELF_INFO key');
      assert(rec.signed.length === 1 && rec.signed[0].challengeId === CHALLENGE_ID, 'the signature was posted');
      const fake = await page.evaluate(() => window.__fakeRec);
      const cmds = [...new Set(fake.sent.map((f) => f[0]))].sort((a, b) => a - b);
      assert(JSON.stringify(cmds) === '[1,33,34,35]', 'only APP_START and SIGN_* reach the companion: ' + cmds);
      assert(fake.closed, 'the USB port was closed');
      const after = await page.locator('[data-testid="account-companion"]').allTextContents();
      assert(after.length === 3 && /Anna Pocket/.test(after[2]) && after[2].includes(POCKET.pubHex.slice(0, 8)), 'the new companion is listed: ' + JSON.stringify(after));
      assert(rec.posts.every((x) => !x.p.includes('/account/identities') || x.p.startsWith('/api/account/identities/add/')), 'no code was asked for');
      await shot(page, `1129-added-375-${theme}`);

      // Rename the second one.
      await tap(page, '[data-testid="account-companion"]:nth-child(2) [data-testid="account-companion-rename"]', true);
      await page.waitForSelector('[data-testid="account-companion-label"]');
      await tap(page, '[data-testid="account-companion-label"]', true);
      await page.keyboard.type('Work');
      await tap(page, '[data-testid="account-companion-label-save"]', true);
      await page.waitForFunction(() => /Label saved/.test((document.querySelector('[data-testid="account-companions-status"]') || {}).textContent || ''), null, { timeout: 20000 });
      const lp = rec.posts.find((x) => /\/label$/.test(x.p));
      assert(lp && lp.p === '/api/account/identities/' + IID('b') + '/label' && lp.body.label === 'Work', 'label posted: ' + JSON.stringify(lp));
      const second = await page.locator('[data-testid="account-companion"]').nth(1).textContent();
      assert(/^Work/.test(second) && /Anna Work/.test(second), 'the label shows: ' + second);
      assert(JSON.stringify(await smallControls(page)) === '[]', 'controls under 44 px: ' + JSON.stringify(await smallControls(page)));
      await noSideScroll(page);
      await noKeysAnywhere(page);
      await ctx.close();
    });
  }

  // #1170 M2: firmware before v1.4.0 answers SIGN_START with a bare [1].
  await step('375x560 light: add with USB on firmware before v1.4.0 says it is too old', async () => {
    const { ctx, rec } = await newCtx('light', { bluetooth: false, firmware: 'old' });
    const page = await ctx.newPage();
    await open(page);
    await tap(page, '[data-testid="account-add-companion"]', true);
    await page.waitForSelector('[data-testid="account-add-usb"]');
    await tap(page, '[data-testid="account-add-usb"]', true);
    await page.waitForFunction(() => /too old to sign/.test((document.querySelector('[data-testid="account-add-status"]') || {}).textContent || ''), null, { timeout: 15000 });
    const t = await page.locator('[data-testid="account-add-status"]').textContent();
    assert(/v1\.4\.0 or newer/.test(t), 'the too-old text: ' + t);
    assert(rec.signed.length === 0, 'nothing signed was posted');
    assert(!(await page.locator('[data-testid="account-add-usb"]').isDisabled()), 'the button works again');
    await ctx.close();
  });

  // #1172 F7: an add challenge naming another host is never signed.
  await step('375x560 light: an add challenge naming another host is refused before the companion signs anything', async () => {
    const { ctx, rec } = await newCtx('light', { bluetooth: false, challengeHost: 'evil.example' });
    const page = await ctx.newPage();
    await open(page);
    await tap(page, '[data-testid="account-add-companion"]', true);
    await page.waitForSelector('[data-testid="account-add-usb"]');
    await tap(page, '[data-testid="account-add-usb"]', true);
    await page.waitForFunction(() => /another address/.test((document.querySelector('[data-testid="account-add-status"]') || {}).textContent || ''), null, { timeout: 15000 });
    const t = await page.locator('[data-testid="account-add-status"]').textContent();
    assert(/signed nothing/.test(t), 'the other-host text: ' + t);
    assert(rec.challenges.length === 1 && rec.signed.length === 0, 'a challenge, nothing posted');
    const fake = await page.evaluate(() => window.__fakeRec);
    assert(!fake.sent.some((f) => f[0] === 33 || f[0] === 34 || f[0] === 35), 'no SIGN_* command reached the companion: ' + JSON.stringify(fake.sent.map((f) => f[0])));
    assert(fake.closed, 'the USB port was closed');
    assert(!(await page.locator('[data-testid="account-add-usb"]').isDisabled()), 'the button works again');
    await ctx.close();
  });

  // #1172 F1: with the site's signature add off (no public address), only
  // the code is offered, whatever the browser can do.
  await step('375x560 light: signatureAdd off offers the code only', async () => {
    const { ctx, rec } = await newCtx('light', { signatureAdd: false });
    const page = await ctx.newPage();
    await open(page);
    await tap(page, '[data-testid="account-add-companion"]', true);
    await page.waitForSelector('[data-testid="account-add-search"]');
    for (const id of ['account-add-usb', 'account-add-bluetooth', 'account-add-unsupported']) {
      assert(await page.locator(`[data-testid="${id}"]`).count() === 0, id + ' is not shown');
    }
    assert(/code in its name/.test(await page.locator('[data-testid="account-add-flow"]').textContent()), 'the code is offered');
    assert(rec.challenges.length === 0, 'no challenge asked for');
    await noSideScroll(page);
    await ctx.close();
  });

  await step('375x560 light: add with a code, refused because the companion has its own account; a reload resumes the code', async () => {
    const { ctx, rec } = await newCtx('light', { serial: false, bluetooth: false, refuseAfter: 6 });
    const page = await ctx.newPage();
    await open(page);
    await tap(page, '[data-testid="account-add-companion"]', true);
    await page.waitForSelector('[data-testid="account-add-unsupported"]');
    await tap(page, '[data-testid="account-add-search"]', true);
    await page.keyboard.type(TAKEN);
    await page.waitForSelector('[data-testid="account-add-flow"] .acct-pick');
    await tap(page, '[data-testid="account-add-flow"] .acct-pick', true);
    await page.waitForSelector('[data-testid="account-add-code"]');
    const post = rec.posts.find((x) => x.p === '/api/account/identities');
    assert(post && post.body.pubkey === TAKEN, 'posted {pubkey}: ' + JSON.stringify(post));
    assert((await page.locator('[data-testid="account-add-code-value"]').textContent()) === CODE, 'the code');
    assert((await page.locator('[data-testid="account-add-suggested-name"]').textContent()) === 'Spare ' + CODE, 'the name to set');
    await page.waitForFunction(() => /flood advert/i.test((document.querySelector('[data-testid="account-add-status"]') || {}).textContent || ''), null, { timeout: 20000 });
    assert(!page.url().includes(CODE) && !page.url().includes(CODE_REQ), 'nothing in the URL');
    await shot(page, '1129-add-code-375-light', '[data-testid="account-add-code"]');
    // A phone switching to the MeshCore app may reload the tab.
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForSelector('[data-testid="account-add-code"]', { timeout: 20000 });
    await page.waitForFunction(() => /never merged/.test((document.querySelector('[data-testid="account-add-status"]') || {}).textContent || ''), null, { timeout: 30000 });
    const text = await page.locator('[data-testid="account-add-status"]').textContent();
    assert(/already has its own account/.test(text) && /remove it from that account/.test(text), 'the refusal says what to do: ' + text);
    assert(await page.evaluate((k) => sessionStorage.getItem(k), 'meshcore-account-add-companion') === null, 'the pending code is forgotten');
    assert((await page.locator('[data-testid="account-companion"]').count()) === 2, 'nothing was added');
    assert(await page.locator('[data-testid="account-add-cancel"]').count() === 0, 'Close replaced Cancel');
    await shot(page, '1129-add-refused-375-light', '[data-testid="account-add-status"]');
    await tap(page, '[data-testid="account-add-close"]', true);
    await page.waitForSelector('[data-testid="account-add-companion"]');
    await noSideScroll(page);
    await noKeysAnywhere(page);
    await ctx.close();
  });

  await step('375x560 dark: 409s at the start, and the cap', async () => {
    const { ctx, rec } = await newCtx('dark', { serial: false, bluetooth: false, conflict: 'this companion is on your account already' });
    const page = await ctx.newPage();
    await open(page);
    await tap(page, '[data-testid="account-add-companion"]', true);
    await tap(page, '[data-testid="account-add-search"]', true);
    await page.keyboard.type(TAKEN);
    await tap(page, '[data-testid="account-add-flow"] .acct-pick', true);
    await page.waitForFunction(() => /on your account already/.test((document.querySelector('[data-testid="account-add-status"]') || {}).textContent || ''), null, { timeout: 10000 });
    rec.conflict = 'your account has the maximum number of companions';
    await tap(page, '[data-testid="account-add-flow"] .acct-pick', true);
    await page.waitForFunction(() => /maximum number of companions/.test((document.querySelector('[data-testid="account-add-status"]') || {}).textContent || ''), null, { timeout: 10000 });
    await ctx.close();

    const full = await newCtx('dark', { max: 2 });
    const p2 = await full.ctx.newPage();
    await open(p2);
    assert(await p2.locator('[data-testid="account-add-companion"]').count() === 0, 'no add button at the cap');
    assert(/maximum of 2 companions/.test(await p2.locator('[data-testid="account-companion-cap"]').textContent()), 'the cap line');
    await full.ctx.close();
  });

  await step('375x560 light: remove asks first, ends every session, and the only companion has no Remove', async () => {
    const { ctx, rec } = await newCtx('light', {});
    const page = await ctx.newPage();
    await open(page);
    await tap(page, '[data-testid="account-companion"]:nth-child(2) [data-testid="account-companion-remove"]', true);
    await page.waitForSelector('[data-testid="account-confirm-yes"]');
    const q = await page.locator('#acctConfirm').textContent();
    assert(/Remove Anna Work \(b0b0b0b0…\)/.test(q) && /Every session of your account ends/.test(q), 'the question: ' + q);
    assert(!rec.posts.some((x) => x.m === 'DELETE'), 'nothing sent before the confirmation');
    await shot(page, '1129-remove-confirm-375-light', '#acctConfirm');
    await tap(page, '[data-testid="account-confirm-yes"]', true);
    await page.waitForSelector('[data-testid="account-outcome"]', { timeout: 20000 });
    const del = rec.posts.find((x) => x.m === 'DELETE');
    assert(del && del.p === '/api/account/identities/' + IID('b'), 'DELETE sent: ' + JSON.stringify(del));
    const out = await page.locator('[data-testid="account-outcome"]').textContent();
    assert(/companion is removed/.test(out) && /every session/.test(out), 'the outcome: ' + out);
    assert(await page.locator('[data-testid="account-signin"]').count() === 1, 'the sign-in shows');
    await shot(page, '1129-removed-375-light', '[data-testid="account-outcome"]');
    await ctx.close();

    const one = await newCtx('light', { ids: [{ id: IID('a'), prefix: HOME.slice(0, 8), name: 'Anna Home', addedAt: 1, current: true }] });
    const p2 = await one.ctx.newPage();
    await open(p2);
    assert(await p2.locator('[data-testid="account-companion-remove"]').count() === 0, 'no Remove for the only companion');
    assert(/only companion/.test(await p2.locator('[data-testid="account-companion-last"]').textContent()), 'the last-companion line');
    await one.ctx.close();
  });

  await step('1280x800: list, add with Bluetooth, rename, remove with clicks', async () => {
    const { ctx, rec } = await newCtx('light', { viewport: 'desktop', serial: false });
    const page = await ctx.newPage();
    await open(page);
    await shot(page, '1129-companions-1280');
    await page.click('[data-testid="account-add-companion"]');
    await page.click('[data-testid="account-add-bluetooth"]');
    await page.waitForFunction(() => /Added/.test((document.querySelector('[data-testid="account-companions-status"]') || {}).textContent || ''), null, { timeout: 20000 });
    assert((await page.evaluate(() => window.__fakeRec)).mode === 'bluetooth', 'Bluetooth was used');
    assert((await page.locator('[data-testid="account-companion"]').count()) === 3, 'three companions');
    await page.click('[data-testid="account-companion"]:nth-child(3) [data-testid="account-companion-rename"]');
    await page.fill('[data-testid="account-companion-label"]', 'Pocket');
    await page.click('[data-testid="account-companion-label-save"]');
    await page.waitForFunction(() => /^Pocket/.test((document.querySelectorAll('[data-testid="account-companion"]')[2] || {}).textContent || ''), null, { timeout: 20000 });
    await page.click('[data-testid="account-companion"]:nth-child(3) [data-testid="account-companion-remove"]');
    await page.click('[data-testid="account-confirm-yes"]');
    await page.waitForSelector('[data-testid="account-outcome"]', { timeout: 20000 });
    assert(rec.posts.some((x) => x.m === 'DELETE' && x.p === '/api/account/identities/' + IID('c')), 'DELETE of the new one');
    await noSideScroll(page);
    await noKeysAnywhere(page);
    await ctx.close();
  });

  // #1170 F1 for adding by signature (PR#1190 master merge): the add
  // buttons are disabled while the companion signs, which drops keyboard
  // focus to <body>; a refusal puts it on the add status line.
  await step('1280x800 keyboard: a refused add by signature puts focus on its outcome line, never on body', async () => {
    const { ctx } = await newCtx('light', { viewport: 'desktop', bluetooth: false, challengeHost: 'evil.example' });
    const page = await ctx.newPage();
    await open(page);
    await page.click('[data-testid="account-add-companion"]');
    await page.waitForSelector('[data-testid="account-add-usb"]');
    await page.focus('[data-testid="account-add-usb"]');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => /another address/.test((document.querySelector('[data-testid="account-add-status"]') || {}).textContent || ''), null, { timeout: 15000 });
    await page.waitForTimeout(100);
    const f = await page.evaluate(() => {
      const a = document.activeElement;
      return { tag: a ? a.tagName : '', testid: a && a.getAttribute ? a.getAttribute('data-testid') : '' };
    });
    assert(f.testid === 'account-add-status', 'focus is on ' + JSON.stringify(f));
    await ctx.close();
  });

  // PR#1190 N1: a refusal that comes back from the queue (queued, then
  // refused/taken) lands focus on the add status line. By signature the add
  // buttons are still disabled; by code, poll() swaps Cancel for Close.
  async function focusInfo(page) {
    return page.evaluate(() => {
      const a = document.activeElement;
      const r = a && a.getBoundingClientRect ? a.getBoundingClientRect() : null;
      return { tag: a ? a.tagName : '', testid: a && a.getAttribute ? a.getAttribute('data-testid') : '',
        inView: !!r && r.bottom > 0 && r.top < innerHeight && r.width > 0 };
    });
  }
  async function refusedFocus(page) {
    await page.waitForFunction(() => /already has its own account/.test((document.querySelector('[data-testid="account-add-status"]') || {}).textContent || ''), null, { timeout: 30000 });
    await page.waitForSelector('[data-testid="account-add-close"]');
    await page.waitForTimeout(100);
    const f = await focusInfo(page);
    assert(f.testid === 'account-add-status', 'focus is on ' + JSON.stringify(f));
    await page.locator('[data-testid="account-add-status"]').scrollIntoViewIfNeeded();
    assert((await focusInfo(page)).inView, 'the focused status line can be shown');
    await noSideScroll(page);
  }
  for (const theme of ['light', 'dark']) {
    for (const vp of ['phone', 'desktop']) {
      const label = vp === 'phone' ? '375x560 touch' : '1280x800 keyboard';
      await step(`${label} ${theme}: an add by signature the queue refuses (taken) puts focus on its outcome line`, async () => {
        const { ctx, rec } = await newCtx(theme, { viewport: vp, bluetooth: false, addRefused: true });
        const page = await ctx.newPage();
        await open(page);
        if (vp === 'phone') {
          await tap(page, '[data-testid="account-add-companion"]', true);
          await page.waitForSelector('[data-testid="account-add-usb"]');
          await tap(page, '[data-testid="account-add-usb"]', true);
        } else {
          await page.click('[data-testid="account-add-companion"]');
          await page.waitForSelector('[data-testid="account-add-usb"]');
          await page.waitForTimeout(400); // the route's own focus on the page H1 settles first
          await page.focus('[data-testid="account-add-usb"]');
          await page.keyboard.press('Enter');
        }
        await refusedFocus(page);
        assert(rec.signed.length === 1 && rec.polls[ADD_REQ] >= 2, 'queued, then refused: ' + JSON.stringify(rec.polls));
        assert((await page.locator('[data-testid="account-companion"]').count()) === 2, 'nothing was added');
        await shot(page, `1190-n1-sig-refused-${vp}-${theme}`, '[data-testid="account-add-status"]');
        if (vp === 'desktop') {
          await page.keyboard.press('Tab');
          const next = await focusInfo(page);
          assert(next.tag !== 'BODY', 'Tab moves on from the status line: ' + JSON.stringify(next));
        }
        await ctx.close();
      });
      await step(`${label} ${theme}: an add by code the queue refuses (taken) puts focus on its outcome line`, async () => {
        const { ctx } = await newCtx(theme, { viewport: vp, serial: false, bluetooth: false });
        const page = await ctx.newPage();
        await open(page);
        if (vp === 'phone') {
          await tap(page, '[data-testid="account-add-companion"]', true);
          await tap(page, '[data-testid="account-add-search"]', true);
          await page.keyboard.type(TAKEN);
          await page.waitForSelector('[data-testid="account-add-flow"] .acct-pick');
          await tap(page, '[data-testid="account-add-flow"] .acct-pick', true);
          await page.waitForSelector('[data-testid="account-add-code"]');
        } else {
          await page.click('[data-testid="account-add-companion"]');
          await page.waitForSelector('[data-testid="account-add-search"]');
          await page.waitForTimeout(400);
          await page.focus('[data-testid="account-add-search"]');
          await page.keyboard.type(TAKEN);
          await page.waitForSelector('[data-testid="account-add-flow"] .acct-pick');
          await page.focus('[data-testid="account-add-flow"] .acct-pick');
          await page.keyboard.press('Enter');
          await page.waitForSelector('[data-testid="account-add-code"]');
          // While the advert is awaited the owner tabs to Cancel; the refusal
          // replaces it with Close.
          await page.focus('[data-testid="account-add-cancel"]');
        }
        await refusedFocus(page);
        await shot(page, `1190-n1-code-refused-${vp}-${theme}`, '[data-testid="account-add-status"]');
        await ctx.close();
      });
    }
  }

  await browser.close();
  console.log(`\n${passed} passed, ${failed} failed\n`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
