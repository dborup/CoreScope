/**
 * E2E (#1170 M2): sign in with Bluetooth or USB by a companion signature,
 * with a FAKE companion in the page (no radio in CI), against a running
 * server with the CI fixture. Replaces test-1018-m1b-signin-e2e.js (M1b: a
 * signature that created an account, then polling and a redeem).
 *
 * The fake is tests/fake-companion.js behind navigator.serial and
 * navigator.bluetooth (FakeCompanion.browserApis: '<'/'>' frames over the
 * port, one frame per Nordic UART write and notification), so the real
 * public/companion-link.js does the framing. It answers CMD_APP_START with
 * SELF_INFO and CMD_SIGN_START/DATA/FINISH as the firmware does; the
 * signature is made in Node with a TEST Ed25519 key (page.exposeFunction).
 * The CI server runs with accounts off, so /api/account* is answered by
 * Playwright in the shapes of the #1170 M2 contract: GET config with
 * companionSignIn; POST login/challenge (no pubkey) → {challengeId,
 * challenge: "CoreScope-login-v1\n" + host + "\n" + nonce + "\n" + exp,
 * expiresAt}; POST login/signed {challengeId, pubkey, signature} → 200
 * {identityPrefix, identityName, expiresAt} (the session cookie), or one 401
 * for every refusal. The signed route verifies the signature in Node over
 * exactly the challenge bytes it issued.
 *
 * Asserts:
 *   1. 375x560 (touch, real taps) and 1280x800, light and dark, over USB and
 *      Bluetooth: one tap connects, reads SELF_INFO, gets a challenge, the
 *      companion signs exactly its bytes (only commands 1, 33, 34, 35), the
 *      signed post verifies and goes straight to "Signed in as …" — no
 *      polling, no redeem, no rename note; nothing secret in the URL; the
 *      link is closed; 44 px buttons; no sideways scroll;
 *   2. firmware before v1.4.0 (a bare [1] to SIGN_START): the too-old text,
 *      no signed post, the buttons work again;
 *   3. a closed picker: silent, no challenge, the buttons work again;
 *   4. a companion on no account (the server's 401): the "Prove it once with
 *      the code in the name" text;
 *   5. companionSignIn off: no device block and no unsupported text, the
 *      code flow only;
 *   6. a stored M1b signed sign-in ({signed: true}) is dropped, not polled;
 *   7. a browser without Web Serial and Web Bluetooth: the fallback text,
 *      and the code flow works;
 *   8. the wrong button for the firmware (#1070): a silent USB companion
 *      names Bluetooth, in view above the bottom menu, with no layout jump;
 *      the firmware line and the hint name only the buttons offered.
 *
 * Usage:
 *   BASE_URL=http://localhost:13700 node test-1170-m2-companion-signin-e2e.js
 * Optional: SCREENSHOT_DIR=<dir> writes the PR screenshots.
 */
'use strict';
const { chromium } = require('playwright');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { tapWhenSettled } = require('./tests/e2e-tap');

const BASE = process.env.BASE_URL || 'http://localhost:13700';
const SHOT_DIR = process.env.SCREENSHOT_DIR || '';
const FAKE_SRC = fs.readFileSync(path.join(__dirname, 'tests', 'fake-companion.js'), 'utf8');
const CHALLENGE_ID = 'c0'.repeat(16);
const NONCE = 'ab'.repeat(16);
const NODE = '5e' + '3c'.repeat(31); // the fake's node (M2b); unused here

function testKey(b) {
  const der = Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.alloc(32, b)]);
  const priv = crypto.createPrivateKey({ key: der, format: 'der', type: 'pkcs8' });
  const pubKey = crypto.createPublicKey(priv);
  return { priv, pubKey, pubHex: Buffer.from(pubKey.export({ format: 'der', type: 'spki' }).subarray(12)).toString('hex') };
}
function pubKeyOf(hex) {
  return crypto.createPublicKey({ key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(hex, 'hex')]), format: 'der', type: 'spki' });
}
const KEY = testKey(7);
const NOT_LINKED = testKey(9);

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
  console.log(`\n=== #1170 M2 sign in with a companion signature (Bluetooth/USB) against ${BASE} ===\n`);

  // newCtx answers the account API. o: viewport 'desktop', serial/bluetooth
  // false to leave that API out, firmware ('' | 'bluetooth' | 'usb'),
  // signFirmware ('old'), pickerErrors (['cancel']), key (the companion's
  // key), companionSignIn (default true), pending (a stored sign-in),
  // challengeHost (a host line other than the page's, #1172 F7).
  async function newCtx(theme, o) {
    o = o || {};
    const phone = o.viewport !== 'desktop';
    const ctx = await browser.newContext(phone
      ? { viewport: { width: 375, height: 560 }, hasTouch: true, isMobile: true }
      : { viewport: { width: 1280, height: 800 } });
    await ctx.addInitScript((a) => {
      try {
        if (!sessionStorage.getItem('e2e-init')) {
          sessionStorage.setItem('e2e-init', '1');
          localStorage.setItem('meshcore-theme', a.theme);
          localStorage.setItem('meshcore-user-level', 'experienced');
          for (const h of ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh']) localStorage.setItem('meshcore-gesture-hints-' + h, 'seen');
          if (a.pending) sessionStorage.setItem('meshcore-account-signin', JSON.stringify(a.pending));
        }
      } catch (_) {}
    }, { theme, pending: o.pending || null });
    const key = o.key || KEY;
    await ctx.exposeFunction('__fakeSign', (hexData) => crypto.sign(null, Buffer.from(hexData, 'hex'), key.priv).toString('hex'));
    await ctx.addInitScript({ content: FAKE_SRC });
    await ctx.addInitScript((c) => {
      const clock = { now: () => Date.now(), setTimeout: (f, ms) => setTimeout(f, ms) };
      const hexOf = (b) => Array.from(b, (x) => (x < 16 ? '0' : '') + x.toString(16)).join('');
      window.__fake = window.FakeCompanion.create({ clock, nodeKey: c.node, selfKey: c.pubkey, selfName: c.name,
        signFirmware: c.signFirmware || 'current', signer: (m) => window.__fakeSign(hexOf(m)) });
      window.__rec = {};
      const apis = window.FakeCompanion.browserApis(window.__fake, { errors: c.pickerErrors || [], firmware: c.firmware || '', rec: window.__rec });
      for (const k of ['bluetooth', 'serial']) {
        try { delete navigator[k]; } catch (_) {}
        Object.defineProperty(Navigator.prototype, k, { get: () => (c[k] ? apis[k] : undefined), configurable: true });
      }
    }, { node: NODE, pubkey: key.pubHex, name: 'Anna T-Echo', serial: o.serial !== false, bluetooth: o.bluetooth !== false,
      firmware: o.firmware || '', signFirmware: o.signFirmware || '', pickerErrors: o.pickerErrors || [] });
    const rec = { challenges: [], signed: [], logins: [], forbidden: [], issued: null, signedIn: false, host: '' };
    const json = (r, status, body) => r.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    await ctx.route((u) => pathOf(u).startsWith('/api/account') || pathOf(u) === '/api/nodes/search', (r) => {
      const req = r.request();
      const p = pathOf(req.url());
      const m = req.method();
      if (p === '/api/nodes/search') return json(r, 200, { nodes: [{ public_key: key.pubHex, name: 'Anna T-Echo', role: 'companion' }] });
      if (p === '/api/account/config') return json(r, 200, { enabled: true, available: true, sessionDays: 30, loginCodeMinutes: 15, maxMyNodes: 200, companionSignIn: o.companionSignIn !== false });
      if (p === '/api/account/login/challenge' && m === 'POST') {
        rec.challenges.push({ body: req.postData(), url: req.url() });
        if (o.companionSignIn === false) return json(r, 404, { error: 'Not found' });
        const exp = Date.now() + 120000;
        rec.host = new URL(req.url()).host;
        rec.issued = 'CoreScope-login-v1\n' + (o.challengeHost || rec.host) + '\n' + NONCE + '\n' + exp;
        return json(r, 200, { challengeId: CHALLENGE_ID, challenge: rec.issued, expiresAt: exp });
      }
      if (p === '/api/account/login/signed' && m === 'POST') {
        const body = JSON.parse(req.postData() || '{}');
        rec.signed.push(body);
        let ok = false;
        try {
          ok = body.challengeId === CHALLENGE_ID && /^[0-9a-f]{64}$/.test(body.pubkey || '') && /^[0-9a-f]{128}$/.test(body.signature || '') &&
            body.pubkey === KEY.pubHex && // only KEY's companion is on an account
            crypto.verify(null, Buffer.from(rec.issued, 'ascii'), pubKeyOf(body.pubkey), Buffer.from(body.signature, 'hex'));
        } catch (_) { ok = false; }
        if (!ok) return json(r, 401, { error: "the companion's signature was not accepted" });
        rec.signedIn = true;
        return r.fulfill({ status: 200, contentType: 'application/json', headers: { 'Set-Cookie': 'cs_session=e2e; Path=/; HttpOnly; SameSite=Lax' },
          body: JSON.stringify({ identityPrefix: KEY.pubHex.slice(0, 8), identityName: 'Anna T-Echo', expiresAt: Date.now() + 30 * 86400000 }) });
      }
      if (p === '/api/account/login' && m === 'POST') {
        rec.logins.push(JSON.parse(req.postData() || '{}'));
        return json(r, 202, { requestId: 'abcdef012345678a', code: '3HQ7ZB', redeemSecret: '6'.repeat(32), expiresAt: Date.now() + 900000, nameBudgetBytes: 31, suggestedName: 'Anna T-Echo 3HQ7ZB' });
      }
      if (p.startsWith('/api/account/login/') || p === '/api/account/session') {
        // The M1b poll and redeem are gone; the code flow's poll is allowed
        // only for the code request.
        if (p === '/api/account/login/abcdef012345678a') return json(r, 200, { status: 'pending', expiresAt: Date.now() + 60000 });
        rec.forbidden.push(m + ' ' + p);
        return json(r, 404, { error: 'Not found' });
      }
      if (p === '/api/account' && m === 'GET') {
        if (!rec.signedIn) return json(r, 401, { error: 'not signed in' });
        return json(r, 200, { identityPrefix: KEY.pubHex.slice(0, 8), identityName: 'Anna T-Echo', signedInAt: Date.now(), myNodes: [], limits: { maxMyNodes: 200, maxIdentities: 5 },
          links: [], notices: [], identities: [{ id: 'i1', prefix: KEY.pubHex.slice(0, 8), name: 'Anna T-Echo', addedAt: Date.now(), current: true }] });
      }
      return json(r, 404, { error: 'Not found' });
    });
    return { ctx, rec };
  }

  async function noSideScroll(page) {
    const w = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    assert(w <= 1, 'the page scrolls sideways by ' + w + ' px');
  }
  async function shot(page, name) {
    if (!SHOT_DIR) return;
    await page.waitForTimeout(400);
    await page.screenshot({ path: path.join(SHOT_DIR, name + '.png') });
  }
  async function tap(page, sel, phone) {
    if (phone) await tapWhenSettled(page, sel);
    else await page.click(sel);
  }
  const deviceStatusText = (page) => page.evaluate(() => (document.querySelector('[data-testid="account-device-status"]') || {}).textContent || '');
  const fakeState = (page) => page.evaluate(() => ({
    sent: window.__fake.state.sent.map((s) => s.code),
    signed: window.__fake.state.signed.map((m) => Array.from(m)),
    rec: window.__rec,
  }));
  async function openSignIn(page) {
    await page.goto(BASE + '/#/account', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('[data-testid="account-signin"]', { timeout: 15000 });
  }
  async function buttonsUsable(page) {
    await page.waitForFunction(() => [...document.querySelectorAll('.acct-device-btn')].every((b) => !b.disabled), null, { timeout: 10000 });
  }

  // 1. The sign-in: both transports, both viewports, both themes.
  const RUNS = [
    { label: '375x560 light, USB', theme: 'light', phone: true, kind: 'serial', btn: 'account-sign-usb' },
    { label: '375x560 dark, Bluetooth', theme: 'dark', phone: true, kind: 'bluetooth', btn: 'account-sign-bluetooth' },
    { label: '1280x800 light, Bluetooth', theme: 'light', phone: false, kind: 'bluetooth', btn: 'account-sign-bluetooth' },
    { label: '1280x800 dark, USB', theme: 'dark', phone: false, kind: 'serial', btn: 'account-sign-usb' },
  ];
  for (const run of RUNS) {
    await step(`${run.label}: one tap signs in, straight to "Signed in as"`, async () => {
      const { ctx, rec } = await newCtx(run.theme, { viewport: run.phone ? 'phone' : 'desktop' });
      const page = await ctx.newPage();
      const errors = [];
      page.on('pageerror', (e) => errors.push(String(e)));
      await openSignIn(page);
      assert(await page.locator('[data-testid="account-sign-bluetooth"]').count() === 1, 'a Bluetooth button');
      assert(await page.locator('[data-testid="account-sign-usb"]').count() === 1, 'a USB button');
      assert(await page.locator('#acctSearch').count() === 1, 'the code flow stays');
      const fw = await page.locator('[data-testid="account-device-firmware"]').textContent();
      assert(/^Most companion builds have either Bluetooth or USB: Bluetooth firmware → Bluetooth, USB firmware → USB\./.test(fw), 'the firmware line: ' + fw);
      const small = await page.evaluate(() => [...document.querySelectorAll('[data-testid="account-signin"] button')]
        .filter((b) => b.getBoundingClientRect().height < 44).map((b) => b.textContent));
      assert(!small.length, 'buttons under 44 px: ' + small.join(', '));
      await shot(page, `m2-1-choose-${run.theme}-${run.phone ? 'phone' : 'desktop'}`);
      await noSideScroll(page);
      await tap(page, `[data-testid="${run.btn}"]`, run.phone);
      await page.waitForSelector('[data-testid="account-confirm"]', { timeout: 20000 });
      assert(rec.challenges.length === 1, 'one challenge: ' + JSON.stringify(rec.challenges));
      const chBody = rec.challenges[0].body;
      assert(!chBody || !/pubkey/.test(chBody), 'the challenge takes no pubkey: ' + chBody);
      assert(rec.signed.length === 1, 'one signed post: ' + JSON.stringify(rec.signed));
      const s = rec.signed[0];
      assert(s.challengeId === CHALLENGE_ID && s.pubkey === KEY.pubHex && /^[0-9a-f]{128}$/.test(s.signature), 'the signed post: ' + JSON.stringify(s));
      assert(crypto.verify(null, Buffer.from(rec.issued, 'ascii'), KEY.pubKey, Buffer.from(s.signature, 'hex')), 'a valid Ed25519 signature over the challenge');
      assert(rec.issued.startsWith('CoreScope-login-v1\n' + rec.host + '\n'), 'the challenge format: ' + JSON.stringify(rec.issued));
      assert(!rec.forbidden.length, 'no M1b poll or redeem: ' + rec.forbidden.join(', '));
      assert(rec.logins.length === 0, 'no code was asked for');
      const fake = await fakeState(page);
      assert(fake.signed.length === 1 && Buffer.from(fake.signed[0]).toString('ascii') === rec.issued, 'the companion signed exactly the challenge bytes');
      const cmds = [...new Set(fake.sent)].sort((a, b) => a - b);
      assert(JSON.stringify(cmds) === '[1,33,34,35]', 'only APP_START and SIGN_* reach the companion: ' + cmds);
      assert(fake.rec.mode === run.kind, 'transport ' + fake.rec.mode);
      if (run.kind === 'serial') assert(fake.rec.opened && fake.rec.opened.baudRate === 115200 && fake.rec.closed, 'opened at 115200 and closed: ' + JSON.stringify(fake.rec));
      else {
        assert(JSON.stringify(fake.rec.filters) === JSON.stringify({ filters: [{ services: ['6e400001-b5a3-f393-e0a9-e50e24dcca9e'] }] }), 'NUS filter: ' + JSON.stringify(fake.rec.filters));
        assert(fake.rec.disconnected, 'disconnected afterwards');
      }
      const conf = await page.locator('[data-testid="account-confirm"]').textContent();
      assert(/Signed in as Anna T-Echo/.test(conf) && conf.includes(KEY.pubHex.slice(0, 8)) && !conf.includes(KEY.pubHex), 'who, by prefix: ' + conf);
      assert(!/old name back/.test(conf), 'no rename note after a signed sign-in');
      const url = page.url();
      for (const secret of [CHALLENGE_ID, NONCE, KEY.pubHex, s.signature]) assert(!url.includes(secret), 'nothing secret in the URL: ' + url);
      assert(await page.evaluate(() => sessionStorage.getItem('meshcore-account-signin')) === null, 'nothing pending is stored');
      const smallConfirm = await page.evaluate(() => [...document.querySelectorAll('[data-testid="account-confirm"] button')].filter((b) => b.getBoundingClientRect().height < 44).length);
      assert(!smallConfirm, 'confirm buttons under 44 px');
      await shot(page, `m2-2-confirm-${run.theme}-${run.phone ? 'phone' : 'desktop'}`);
      await noSideScroll(page);
      await tap(page, '[data-testid="account-this-is-me"]', run.phone);
      await page.waitForSelector('[data-testid="account-signed-in"]', { timeout: 10000 });
      assert(!errors.length, 'page errors: ' + errors.join(' | '));
      await ctx.close();
    });
  }

  // 2. Firmware before v1.4.0.
  await step('375x560: firmware before v1.4.0 (a bare [1]) gets the too-old text; the buttons work again', async () => {
    const { ctx, rec } = await newCtx('light', { signFirmware: 'old' });
    const page = await ctx.newPage();
    await openSignIn(page);
    await tap(page, '[data-testid="account-sign-usb"]', true);
    await page.waitForFunction(() => /too old to sign/.test((document.querySelector('[data-testid="account-device-status"]') || {}).textContent || ''), null, { timeout: 10000 });
    const t = await deviceStatusText(page);
    assert(t === 'Your companion’s firmware is too old to sign (it needs v1.4.0 or newer). Update it, or use the code below.', 'the too-old text: ' + t);
    assert(await page.locator('[data-testid="account-device-status"]').getAttribute('data-kind') === 'error', 'shown as an error');
    assert(rec.signed.length === 0, 'nothing signed was posted');
    await buttonsUsable(page);
    const fake = await fakeState(page);
    assert(JSON.stringify(fake.sent) === '[1,33]', 'nothing after the refused SIGN_START: ' + fake.sent);
    assert(fake.rec.closed, 'the port is closed');
    await shot(page, 'm2-3-too-old');
    await noSideScroll(page);
    await ctx.close();
  });

  // 3. A closed picker.
  await step('375x560: a closed picker is silent and the buttons work again', async () => {
    for (const [kind, btn] of [['serial', 'account-sign-usb'], ['bluetooth', 'account-sign-bluetooth']]) {
      const { ctx, rec } = await newCtx('light', { pickerErrors: ['cancel'] });
      const page = await ctx.newPage();
      await openSignIn(page);
      await tap(page, `[data-testid="${btn}"]`, true);
      await page.waitForFunction(() => window.__rec && window.__rec.mode, null, { timeout: 10000 });
      await buttonsUsable(page);
      const t = await deviceStatusText(page);
      assert(t === '', kind + ': a closed picker says nothing: ' + JSON.stringify(t));
      assert(rec.challenges.length === 0 && rec.signed.length === 0, kind + ': no challenge, nothing posted');
      // The second picker opens fine: the same button signs in.
      await tap(page, `[data-testid="${btn}"]`, true);
      await page.waitForSelector('[data-testid="account-confirm"]', { timeout: 20000 });
      await ctx.close();
    }
  });

  // 4. A companion on no account.
  await step('375x560: a companion on no account gets "Prove it once with the code in the name"', async () => {
    const { ctx, rec } = await newCtx('dark', { key: NOT_LINKED });
    const page = await ctx.newPage();
    await openSignIn(page);
    await tap(page, '[data-testid="account-sign-bluetooth"]', true);
    await page.waitForFunction(() => /not accepted/.test((document.querySelector('[data-testid="account-device-status"]') || {}).textContent || ''), null, { timeout: 10000 });
    const t = await deviceStatusText(page);
    assert(t.includes('Prove it once with the code in the name'), 'the 401 text: ' + t);
    assert(rec.signed.length === 1 && rec.signed[0].pubkey === NOT_LINKED.pubHex, 'the companion\'s own key was posted');
    assert(crypto.verify(null, Buffer.from(rec.issued, 'ascii'), NOT_LINKED.pubKey, Buffer.from(rec.signed[0].signature, 'hex')), 'its signature is valid: the refusal is the account');
    assert(!rec.forbidden.length, 'no poll: ' + rec.forbidden.join(', '));
    await buttonsUsable(page);
    assert(await page.locator('#acctSearch').isVisible(), 'the code flow is right there');
    const box = await page.evaluate(() => {
      const r = document.querySelector('[data-testid="account-device-status"]').getBoundingClientRect();
      return { top: r.top, bottom: r.bottom, vh: window.innerHeight };
    });
    assert(box.top >= 0 && box.bottom <= box.vh, 'the text is in view: ' + JSON.stringify(box));
    await shot(page, 'm2-4-not-linked');
    await noSideScroll(page);
    await ctx.close();
  });

  // 4b. #1172 F7: a challenge naming another host is never signed.
  await step('375x560: a challenge naming another host is refused before the companion signs anything', async () => {
    const { ctx, rec } = await newCtx('light', { challengeHost: 'evil.example' });
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    await openSignIn(page);
    await tap(page, '[data-testid="account-sign-usb"]', true);
    await page.waitForFunction(() => /another address/.test((document.querySelector('[data-testid="account-device-status"]') || {}).textContent || ''), null, { timeout: 10000 });
    const t = await deviceStatusText(page);
    assert(/signed nothing/.test(t), 'the other-host text: ' + t);
    assert(await page.locator('[data-testid="account-device-status"]').getAttribute('data-kind') === 'error', 'shown as an error');
    assert(rec.challenges.length === 1 && rec.signed.length === 0, 'a challenge, nothing posted: ' + JSON.stringify(rec.signed));
    const fake = await fakeState(page);
    assert(fake.signed.length === 0, 'the companion signed nothing');
    assert(!fake.sent.some((c) => c === 33 || c === 34 || c === 35), 'no SIGN_* command reached the companion: ' + fake.sent);
    assert(fake.rec.closed, 'the port is closed');
    await buttonsUsable(page);
    assert(!errors.length, 'page errors: ' + errors.join(' | '));
    await noSideScroll(page);
    await ctx.close();
  });

  // 5. The switch off.
  await step('375x560: companionSignIn off: no device block, no unsupported text, the code flow only', async () => {
    for (const apis of [true, false]) {
      const { ctx, rec } = await newCtx('light', { companionSignIn: false, serial: apis, bluetooth: apis });
      const page = await ctx.newPage();
      await openSignIn(page);
      await page.waitForSelector('#acctSearch');
      assert(await page.locator('[data-testid="account-device"]').count() === 0, 'no device block');
      assert(await page.locator('.acct-device-btn').count() === 0, 'no device buttons');
      assert(await page.locator('[data-testid="account-device-unsupported"]').count() === 0, 'no unsupported text');
      assert(await page.locator('.acct-or').count() === 0, 'no "Or" line');
      if (apis) await shot(page, 'm2-5-switch-off');
      await noSideScroll(page);
      await tapWhenSettled(page, '#acctSearch');
      await page.keyboard.type('Anna');
      await page.locator('.acct-pick').first().waitFor({ timeout: 5000 });
      await tapWhenSettled(page, '.acct-pick');
      await page.waitForSelector('[data-testid="account-code"]', { timeout: 10000 });
      assert(rec.logins.length === 1 && rec.logins[0].pubkey === KEY.pubHex, 'the code flow posted {pubkey}');
      assert(rec.challenges.length === 0, 'no challenge');
      await ctx.close();
    }
  });

  // 6. A stored M1b sign-in.
  await step('a stored M1b signed sign-in is dropped, not polled or redeemed', async () => {
    const pending = { requestId: 'abcdef0123456789', redeemSecret: '5'.repeat(32), expiresAt: Date.now() + 60000, signed: true, name: 'Anna', startedAt: Date.now() };
    const { ctx, rec } = await newCtx('light', { pending });
    const page = await ctx.newPage();
    await openSignIn(page);
    await page.waitForTimeout(1500);
    assert(await page.locator('[data-testid="account-signed-wait"]').count() === 0, 'no "Signing you in" card');
    assert(!rec.forbidden.length, 'nothing polled or redeemed: ' + rec.forbidden.join(', '));
    assert(await page.evaluate(() => sessionStorage.getItem('meshcore-account-signin')) === null, 'the stored sign-in is gone');
    await ctx.close();
  });

  // 7. No Web Serial or Web Bluetooth.
  await step('375x560: no Web Serial or Web Bluetooth: the fallback text, and the code flow works', async () => {
    const { ctx, rec } = await newCtx('light', { serial: false, bluetooth: false });
    const page = await ctx.newPage();
    await openSignIn(page);
    assert(await page.locator('.acct-device-btn').count() === 0, 'no device buttons');
    const txt = await page.locator('[data-testid="account-device-unsupported"]').textContent();
    assert(/Chrome, Edge or Brave/.test(txt) && /Safari, Firefox and on iPhone/.test(txt), 'the fallback text: ' + txt);
    await shot(page, 'm2-6-unsupported');
    await noSideScroll(page);
    await tapWhenSettled(page, '#acctSearch');
    await page.keyboard.type('Anna');
    await page.locator('.acct-pick').first().waitFor({ timeout: 5000 });
    await tapWhenSettled(page, '.acct-pick');
    await page.waitForSelector('[data-testid="account-code"]', { timeout: 10000 });
    assert(rec.logins.length === 1 && rec.logins[0].pubkey === KEY.pubHex, 'the code flow posted {pubkey}');
    assert(rec.challenges.length === 0, 'no challenge without a transport');
    await ctx.close();
  });

  // 8. The wrong button for the firmware (#1070 fix rounds).
  const BT_HINT = /Does your companion run Bluetooth firmware\? Then use Bluetooth\./;
  await step('375x560: a Bluetooth-firmware companion on USB is told to use Bluetooth, in view above the bottom menu', async () => {
    const { ctx, rec } = await newCtx('light', { firmware: 'bluetooth' });
    const page = await ctx.newPage();
    await openSignIn(page);
    const btnTop = () => page.evaluate(() => document.querySelector('[data-testid="account-sign-bluetooth"]').getBoundingClientRect().top);
    const before = await btnTop();
    await tap(page, '[data-testid="account-sign-usb"]', true);
    await page.waitForFunction(() => /did not answer/.test((document.querySelector('[data-testid="account-device-status"]') || {}).textContent || ''), null, { timeout: 15000 });
    const t = await deviceStatusText(page);
    assert(BT_HINT.test(t) && !/USB firmware\?/.test(t), 'the Bluetooth hint: ' + t);
    assert(Math.abs((await btnTop()) - before) < 1, 'the buttons did not move: ' + before + ' → ' + await btnTop());
    const box = await page.evaluate(() => {
      const r = document.querySelector('[data-testid="account-device-status"]').getBoundingClientRect();
      const nav = document.querySelector('.bottom-nav');
      const nr = nav && getComputedStyle(nav).display !== 'none' ? nav.getBoundingClientRect() : null;
      return { top: r.top, bottom: r.bottom, h: r.height, vh: window.innerHeight, navTop: nr && nr.height ? nr.top : null, scrollY: window.scrollY };
    });
    assert(box.navTop !== null && box.navTop < box.vh, 'the bottom menu is shown at 375x560: ' + JSON.stringify(box));
    assert(box.h > 20 && box.top >= 0 && box.bottom <= box.navTop && box.bottom <= box.vh, 'the hint is in view above the bottom menu: ' + JSON.stringify(box));
    assert(box.scrollY === 0, 'no scroll was needed: ' + JSON.stringify(box));
    assert(rec.challenges.length === 0, 'no challenge asked');
    assert(await page.evaluate(() => window.__rec.closed), 'the port is closed');
    await buttonsUsable(page);
    await shot(page, 'm2-7-usb-on-bluetooth-firmware');
    await noSideScroll(page);
    await ctx.close();
  });

  await step('375x560: USB only (no Web Bluetooth): the line and the error never name Bluetooth', async () => {
    const { ctx } = await newCtx('light', { firmware: 'bluetooth', bluetooth: false });
    const page = await ctx.newPage();
    await openSignIn(page);
    assert(await page.locator('[data-testid="account-sign-bluetooth"]').count() === 0, 'no Bluetooth button');
    const fw = await page.locator('[data-testid="account-device-firmware"]').textContent();
    assert(/^USB needs USB firmware/.test(fw) && !/→ Bluetooth|use Bluetooth|Bluetooth list/.test(fw), 'the USB-only line: ' + fw);
    await tap(page, '[data-testid="account-sign-usb"]', true);
    await page.waitForFunction(() => /did not answer/.test((document.querySelector('[data-testid="account-device-status"]') || {}).textContent || ''), null, { timeout: 15000 });
    const t = await deviceStatusText(page);
    assert(!/firmware\?/.test(t), 'no hint naming a missing button: ' + t);
    await ctx.close();
  });

  await step('375x560: Bluetooth only (Android Chrome): no USB advice; a USB build names no USB', async () => {
    const { ctx } = await newCtx('light', { serial: false, firmware: 'usb' });
    const page = await ctx.newPage();
    await openSignIn(page);
    assert(await page.locator('[data-testid="account-sign-usb"]').count() === 0, 'no USB button');
    const fw = await page.locator('[data-testid="account-device-firmware"]').textContent();
    assert(/empty Bluetooth list/.test(fw) && /use the code below\.$/.test(fw) && !/→ USB|use USB/.test(fw), 'the Bluetooth-only line: ' + fw);
    await shot(page, 'm2-8-bluetooth-only');
    await noSideScroll(page);
    await tap(page, '[data-testid="account-sign-bluetooth"]', true);
    await page.waitForFunction(() => /No companion was found/.test((document.querySelector('[data-testid="account-device-status"]') || {}).textContent || ''), null, { timeout: 10000 });
    const t = await deviceStatusText(page);
    assert(!/firmware\?|use USB/.test(t), 'no USB hint: ' + t);
    await buttonsUsable(page);
    await ctx.close();
  });

  // #1170 F1 for the M2 sign-in (PR#1190 master merge): the buttons are
  // disabled while the companion signs, which drops keyboard focus to
  // <body>. Afterwards focus lands on the outcome: the "Signed in"
  // heading, the refusal line, or (a closed picker says nothing) back on
  // the button that was pressed, which stays in the Tab order.
  await step('1280x800 keyboard: after Enter on a sign-in button focus lands on the outcome, never on body', async () => {
    const focused = (page) => page.evaluate(() => {
      const a = document.activeElement;
      return { tag: a ? a.tagName : '', id: a ? a.id : '', testid: a && a.getAttribute ? a.getAttribute('data-testid') : '', tabindex: a && a.getAttribute ? a.getAttribute('tabindex') : null,
        text: a ? String(a.textContent || '').slice(0, 80) : '' };
    });
    const cases = [
      { name: 'signed in', o: {}, until: '[data-testid="account-confirm"]', want: (f) => f.tag === 'H1' && /Signed in/.test(f.text) },
      { name: 'refused (401)', o: { key: NOT_LINKED }, until: null, text: /not accepted/, want: (f) => f.testid === 'account-device-status' && /not accepted/.test(f.text) },
      { name: 'closed picker', o: { pickerErrors: ['cancel'] }, until: null, text: null, want: (f) => f.testid === 'account-sign-usb' && f.tabindex === null },
    ];
    for (const c of cases) {
      const { ctx } = await newCtx('light', Object.assign({ viewport: 'desktop' }, c.o));
      const page = await ctx.newPage();
      await openSignIn(page);
      await page.focus('[data-testid="account-sign-usb"]');
      await page.keyboard.press('Enter');
      if (c.until) await page.waitForSelector(c.until, { timeout: 20000 });
      else {
        await page.waitForFunction(() => window.__rec && window.__rec.mode, null, { timeout: 10000 });
        await buttonsUsable(page);
        if (c.text) await page.waitForFunction((re) => new RegExp(re).test((document.querySelector('[data-testid="account-device-status"]') || {}).textContent || ''), c.text.source, { timeout: 10000 });
      }
      await page.waitForTimeout(100);
      const f = await focused(page);
      assert(f.tag !== 'BODY', c.name + ': focus fell to <body>');
      assert(c.want(f), c.name + ': focus is on ' + JSON.stringify(f));
      await ctx.close();
    }
  });

  await browser.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
