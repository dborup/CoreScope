/**
 * E2E (#1018 M1b): sign in with Bluetooth or USB, with a FAKE companion
 * injected into the page (no radio in CI), against a running server with
 * the CI fixture.
 *
 * The fake replaces navigator.serial and navigator.bluetooth before the app
 * loads. It speaks the companion protocol byte for byte: '<'/'>' frames over
 * the serial port, one frame per write and notification over the Nordic UART
 * characteristics, CMD_APP_START → SELF_INFO, CMD_SIGN_START/DATA/FINISH →
 * a signature. The signature is made in Node with a TEST ed25519 key
 * (page.exposeFunction), so the real public/companion-link.js runs
 * unchanged in the browser. The CI server runs with accounts off, so the
 * /api/account* routes are answered by Playwright in the shapes of
 * cmd/server/accounts.go and accounts_signed.go; the signed-login route
 * checks the signature with Node's ed25519 over the challenge it issued.
 *
 * Asserts:
 *   1. 375x560 light and dark, real taps, USB: the card offers Bluetooth and
 *      USB above the code flow; one tap connects, reads the key from
 *      SELF_INFO, posts {pubkey} for a challenge, has the companion sign it
 *      (only commands 1, 33, 34, 35 are sent), posts {challengeId,
 *      signature} that verifies, polls queued → proven, redeems with the
 *      secret and shows "Signed in as …" with no rename note; nothing secret
 *      in the URL; the port is closed; 44 px buttons; no sideways scroll;
 *   2. 1280x800, Bluetooth: the same flow over the Nordic UART fake, and the
 *      device is disconnected afterwards;
 *   3. a companion signing with another key: the server's 401 is shown and
 *      the buttons work again;
 *   4. a browser without Web Serial and Web Bluetooth (Safari, Firefox,
 *      iPhone): no buttons, the fallback text, and the code flow still works;
 *   5. the wrong button for the firmware (#1070 fix rounds): a silent USB
 *      companion names Bluetooth, and at 375x560 that hint is inside the
 *      visible viewport above the bottom menu, with no layout jump; the
 *      firmware line and the hint name only the buttons the browser offers
 *      (Android Chrome: Bluetooth only); a closed picker is silent.
 *
 * Usage:
 *   BASE_URL=http://localhost:13700 node test-1018-m1b-signin-e2e.js
 * Optional: SCREENSHOT_DIR=<dir> writes the PR screenshots.
 */
'use strict';
const { chromium } = require('playwright');
const crypto = require('crypto');
const path = require('path');
const { tapWhenSettled } = require('./tests/e2e-tap');

const BASE = process.env.BASE_URL || 'http://localhost:13700';
const SHOT_DIR = process.env.SCREENSHOT_DIR || '';
const REQ_ID = 'abcdef0123456789';
const SECRET = '5'.repeat(32);
const CHALLENGE_ID = 'c0'.repeat(16);

// TEST keys from fixed seeds (PKCS#8 prefix + seed); never a real node's.
function testKey(b) {
  const der = Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.alloc(32, b)]);
  const priv = crypto.createPrivateKey({ key: der, format: 'der', type: 'pkcs8' });
  const spki = crypto.createPublicKey(priv).export({ format: 'der', type: 'spki' });
  return { priv, pubKey: crypto.createPublicKey(priv), pubHex: Buffer.from(spki.subarray(12)).toString('hex') };
}
const KEY = testKey(7);
const WRONG = testKey(9);

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.stack || e)); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }
const pathOf = (u) => new URL(u).pathname;

// installFake runs in the page before any app script: it replaces Web
// Serial and Web Bluetooth with one fake companion. opts: {pubkey, name,
// serial, bluetooth, firmware}. firmware 'bluetooth' is a Bluetooth build
// (its USB port opens but never answers: only a debug log), 'usb' a USB
// build (no MeshCore Bluetooth service), 'cancel' an owner who closes the
// Bluetooth picker. window.__fakeSign(hex) is exposed by the test.
function installFake(opts) {
  const rec = window.__fakeRec = { sent: [], opened: null, closed: false, disconnected: false, mode: '' };
  const hexOf = (b) => Array.from(b, (x) => (x < 16 ? '0' : '') + x.toString(16)).join('');
  let signBuf = null;
  // handle answers one command frame; reply(bytes) sends one frame back.
  async function handle(f, reply) {
    rec.sent.push(Array.from(f));
    if (opts.firmware === 'bluetooth' && rec.mode === 'serial') return;
    reply([0x83]); // PUSH_CODE_MSG_WAITING: a push the reply wait must skip
    if (f[0] === 1 && f.length >= 8) {
      const name = new TextEncoder().encode(opts.name);
      const out = new Uint8Array(58 + name.length);
      out[0] = 5; out[1] = 1;
      for (let i = 0; i < 32; i++) out[4 + i] = parseInt(opts.pubkey.substr(i * 2, 2), 16);
      out.set(name, 58);
      return reply(out);
    }
    if (f[0] === 33) { signBuf = []; return reply([19, 0, 0, 0x20, 0, 0]); }
    if (f[0] === 34) { signBuf.push(...f.slice(1)); return reply([0]); }
    if (f[0] === 35) {
      const sig = await window.__fakeSign(hexOf(signBuf));
      const out = new Uint8Array(65);
      out[0] = 20;
      for (let i = 0; i < 64; i++) out[1 + i] = parseInt(sig.substr(i * 2, 2), 16);
      return reply(out);
    }
    return reply([1, 1]);
  }
  const serialApi = {
    requestPort() {
      rec.mode = 'serial';
      let ctrl;
      let st = 0, len = 0, buf = [];
      const readable = new ReadableStream({ start(c) { ctrl = c; } });
      const reply = (out) => {
        const b = Uint8Array.from(out);
        const fr = new Uint8Array(3 + b.length);
        fr[0] = 0x3e; fr[1] = b.length & 0xff; fr[2] = b.length >> 8; fr.set(b, 3);
        // Cut every reply in two, as a USB read may.
        ctrl.enqueue(fr.slice(0, 2)); ctrl.enqueue(fr.slice(2));
      };
      const writable = new WritableStream({
        write(chunk) {
          for (const c of chunk) {
            if (st === 0) { if (c === 0x3c) st = 1; }
            else if (st === 1) { len = c; st = 2; }
            else if (st === 2) { len |= c << 8; buf = []; st = len ? 3 : 0; }
            else { buf.push(c); if (buf.length >= len) { st = 0; handle(Uint8Array.from(buf), reply); } }
          }
        },
      });
      return Promise.resolve({
        readable, writable,
        open(o) { rec.opened = o; return Promise.resolve(); },
        close() { rec.closed = true; return Promise.resolve(); },
      });
    },
  };
  const btApi = {
    requestDevice(o) {
      rec.mode = 'bluetooth';
      rec.filters = o;
      if (opts.firmware === 'cancel') return Promise.reject(new DOMException('User cancelled the requestDevice() chooser.', 'NotFoundError'));
      let listener = null;
      const tx = {
        startNotifications() { return Promise.resolve(tx); },
        addEventListener(t, fn) { listener = fn; },
        removeEventListener() { listener = null; },
      };
      const reply = (out) => { const b = Uint8Array.from(out); if (listener) listener({ target: { value: new DataView(b.buffer) } }); };
      const rx = { writeValueWithResponse(v) { const f = new Uint8Array(v); setTimeout(() => handle(f, reply), 0); return Promise.resolve(); } };
      const svc = { getCharacteristic(u) { return Promise.resolve(/0002-/.test(u) ? rx : tx); } };
      const device = {
        gatt: {
          connected: false,
          connect() {
            this.connected = true;
            return Promise.resolve({ getPrimaryService() {
              return opts.firmware === 'usb' ? Promise.reject(new DOMException('No Services matching UUID 6e400001-b5a3-f393-e0a9-e50e24dcca9e found in Device.', 'NotFoundError')) : Promise.resolve(svc);
            } });
          },
          disconnect() { this.connected = false; rec.disconnected = true; },
        },
        addEventListener() {},
      };
      return Promise.resolve(device);
    },
  };
  Object.defineProperty(navigator, 'serial', { configurable: true, get: () => (opts.serial ? serialApi : undefined) });
  Object.defineProperty(navigator, 'bluetooth', { configurable: true, get: () => (opts.bluetooth ? btApi : undefined) });
}

(async () => {
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
  console.log(`\n=== #1018 M1b sign in with Bluetooth/USB against ${BASE} ===\n`);

  // newCtx answers the account API; signer is the key the fake companion
  // signs with (the test key, or a wrong one).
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
    await ctx.addInitScript(installFake, { pubkey: KEY.pubHex, name: 'Anna T-Echo', serial: o.serial !== false, bluetooth: o.bluetooth !== false, firmware: o.firmware || '' });
    const signer = o.signer || KEY;
    await ctx.exposeFunction('__fakeSign', (hexData) => crypto.sign(null, Buffer.from(hexData, 'hex'), signer.priv).toString('hex'));
    const rec = { challenges: [], signed: [], sessions: [], logins: [], statusCalls: 0, issued: null, signedIn: false };
    const json = (r, status, body) => r.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    await ctx.route((u) => pathOf(u).startsWith('/api/account') || pathOf(u) === '/api/nodes/search', (r) => {
      const req = r.request();
      const p = pathOf(req.url());
      const m = req.method();
      if (p === '/api/nodes/search') return json(r, 200, { nodes: [{ public_key: KEY.pubHex, name: 'Anna T-Echo', role: 'companion' }] });
      if (p === '/api/account/config') return json(r, 200, { enabled: true, available: true, sessionDays: 30, loginCodeMinutes: 15, maxMyNodes: 200 });
      if (p === '/api/account/login/challenge' && m === 'POST') {
        const body = JSON.parse(req.postData() || '{}');
        rec.challenges.push(body);
        const exp = Date.now() + 120000;
        rec.issued = 'MVLOGIN1\n' + body.pubkey + '\n' + CHALLENGE_ID + '\n' + exp;
        return json(r, 200, { challengeId: CHALLENGE_ID, challenge: rec.issued, expiresAt: exp });
      }
      if (p === '/api/account/login/signed' && m === 'POST') {
        const body = JSON.parse(req.postData() || '{}');
        rec.signed.push(body);
        const ok = body.challengeId === CHALLENGE_ID && /^[0-9a-f]{128}$/.test(body.signature || '') &&
          crypto.verify(null, Buffer.from(rec.issued, 'utf8'), KEY.pubKey, Buffer.from(body.signature, 'hex'));
        if (!ok) return json(r, 401, { error: "the companion's signature was not accepted, please try again" });
        return json(r, 202, { requestId: REQ_ID, redeemSecret: SECRET, expiresAt: Date.now() + 120000 });
      }
      if (p === '/api/account/login' && m === 'POST') {
        rec.logins.push(JSON.parse(req.postData() || '{}'));
        return json(r, 202, { requestId: 'abcdef012345678a', code: '3HQ7ZB', redeemSecret: '6'.repeat(32), expiresAt: Date.now() + 900000, nameBudgetBytes: 31, suggestedName: 'Anna T-Echo 3HQ7ZB' });
      }
      if (p === '/api/account/login/' + REQ_ID) {
        rec.statusCalls++;
        return json(r, 200, rec.statusCalls < 2 ? { status: 'queued' } : { status: 'proven', expiresAt: Date.now() + 60000 });
      }
      if (p.startsWith('/api/account/login/')) return json(r, 200, { status: 'pending', expiresAt: Date.now() + 60000 });
      if (p === '/api/account/session' && m === 'POST') {
        rec.sessions.push(JSON.parse(req.postData() || '{}'));
        rec.signedIn = true;
        return json(r, 200, { identityPrefix: KEY.pubHex.slice(0, 8), identityName: 'Anna T-Echo', expiresAt: Date.now() + 30 * 86400000 });
      }
      if (p === '/api/account' && m === 'GET') {
        if (!rec.signedIn) return json(r, 401, { error: 'not signed in' });
        return json(r, 200, { identityPrefix: KEY.pubHex.slice(0, 8), identityName: 'Anna T-Echo', signedInAt: Date.now(), myNodes: [], limits: { maxMyNodes: 200 }, links: [], notices: [] });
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

  // checkSignedIn is the shared end of a device sign-in.
  async function checkSignedIn(page, rec, mode) {
    await page.waitForSelector('[data-testid="account-confirm"]', { timeout: 20000 });
    assert(rec.challenges.length === 1 && rec.challenges[0].pubkey === KEY.pubHex, 'challenge for the SELF_INFO key: ' + JSON.stringify(rec.challenges));
    assert(rec.signed.length === 1 && rec.signed[0].challengeId === CHALLENGE_ID, 'posted the signature: ' + JSON.stringify(rec.signed));
    assert(rec.logins.length === 0, 'no code was asked for');
    assert(rec.sessions.length === 1 && rec.sessions[0].requestId === REQ_ID && rec.sessions[0].redeemSecret === SECRET, 'redeemed with the secret');
    const conf = await page.locator('[data-testid="account-confirm"]').textContent();
    assert(/Signed in as Anna T-Echo/.test(conf) && conf.includes(KEY.pubHex.slice(0, 8)) && !conf.includes(KEY.pubHex), 'who, by prefix: ' + conf);
    assert(!/old name back/.test(conf), 'no rename note after a signed sign-in');
    const fake = await page.evaluate(() => window.__fakeRec);
    assert(fake.mode === mode, 'transport ' + fake.mode);
    const cmds = [...new Set(fake.sent.map((f) => f[0]))].sort((a, b) => a - b);
    assert(JSON.stringify(cmds) === '[1,33,34,35]', 'only APP_START and SIGN_* reach the companion: ' + cmds);
    const url = page.url();
    assert(!url.includes(SECRET) && !url.includes(REQ_ID) && !url.includes(CHALLENGE_ID) && !url.includes(KEY.pubHex), 'nothing secret in the URL: ' + url);
    assert(await page.evaluate(() => sessionStorage.getItem('meshcore-account-signin')) === null, 'the pending sign-in is forgotten');
    return fake;
  }

  for (const theme of ['light', 'dark']) {
    await step(`375x560 ${theme}: sign in with USB, real taps`, async () => {
      const { ctx, rec } = await newCtx(theme);
      const page = await ctx.newPage();
      const errors = [];
      page.on('pageerror', (e) => errors.push(String(e)));
      await page.goto(BASE + '/#/account', { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('[data-testid="account-signin"]', { timeout: 15000 });
      assert(await page.locator('[data-testid="account-sign-bluetooth"]').count() === 1, 'a Bluetooth button');
      assert(await page.locator('[data-testid="account-sign-usb"]').count() === 1, 'a USB button');
      assert(await page.locator('#acctSearch').count() === 1, 'the code flow stays');
      const fw = await page.locator('[data-testid="account-device-firmware"]').textContent();
      assert(/^Most companion builds have either Bluetooth or USB: Bluetooth firmware → Bluetooth, USB firmware → USB\./.test(fw) && /empty Bluetooth list/.test(fw), 'the firmware line: ' + fw);
      assert(await page.locator('[data-testid="account-device-firmware"]').isVisible(), 'the firmware line is shown');
      const small = await page.evaluate(() => [...document.querySelectorAll('.acct-device-btn')].filter((b) => b.getBoundingClientRect().height < 44).length);
      assert(!small, 'device buttons under 44 px');
      await shot(page, `m1b-1-choose-${theme}`);
      await noSideScroll(page);
      await tap(page, '[data-testid="account-sign-usb"]', true);
      const fake = await checkSignedIn(page, rec, 'serial');
      assert(fake.opened && fake.opened.baudRate === 115200, 'opened at 115200: ' + JSON.stringify(fake.opened));
      assert(fake.closed, 'the port is closed afterwards');
      await shot(page, `m1b-2-confirm-${theme}`);
      await noSideScroll(page);
      await tap(page, '[data-testid="account-this-is-me"]', true);
      await page.waitForSelector('[data-testid="account-signed-in"]', { timeout: 10000 });
      assert(!errors.length, 'page errors: ' + errors.join(' | '));
      await ctx.close();
    });
  }

  await step('1280x800: sign in with Bluetooth (Nordic UART)', async () => {
    const { ctx, rec } = await newCtx('light', { viewport: 'desktop' });
    const page = await ctx.newPage();
    await page.goto(BASE + '/#/account', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('[data-testid="account-sign-bluetooth"]', { timeout: 15000 });
    await tap(page, '[data-testid="account-sign-bluetooth"]', false);
    const fake = await checkSignedIn(page, rec, 'bluetooth');
    assert(JSON.stringify(fake.filters) === JSON.stringify({ filters: [{ services: ['6e400001-b5a3-f393-e0a9-e50e24dcca9e'] }] }), 'NUS filter: ' + JSON.stringify(fake.filters));
    assert(fake.disconnected, 'disconnected afterwards');
    await shot(page, 'm1b-3-bluetooth-desktop');
    await ctx.close();
  });

  await step('375x560: a companion signing with another key is refused, and the buttons work again', async () => {
    const { ctx, rec } = await newCtx('light', { signer: WRONG });
    const page = await ctx.newPage();
    await page.goto(BASE + '/#/account', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('[data-testid="account-sign-usb"]', { timeout: 15000 });
    await tap(page, '[data-testid="account-sign-usb"]', true);
    await page.waitForFunction(() => /signature was not accepted/.test((document.querySelector('[data-testid="account-device-status"]') || {}).textContent || ''), null, { timeout: 10000 });
    assert(rec.signed.length === 1 && rec.sessions.length === 0, 'posted once, no session');
    assert(await page.locator('[data-testid="account-device-status"]').getAttribute('data-kind') === 'error', 'shown as an error');
    assert(!(await page.locator('[data-testid="account-sign-usb"]').isDisabled()), 'the button works again');
    assert(await page.evaluate(() => window.__fakeRec.closed), 'the port is closed after a failure');
    await shot(page, 'm1b-4-refused');
    await ctx.close();
  });

  // Most companion builds have either Bluetooth or USB (#1070 fix rounds):
  // a silent USB companion is told to use Bluetooth, where that button is
  // offered; a closed picker says nothing.
  const deviceStatusText = (page) => page.evaluate(() => (document.querySelector('[data-testid="account-device-status"]') || {}).textContent || '');
  const BT_HINT = /Does your companion run Bluetooth firmware\? Then use Bluetooth\./;
  await step('375x560: a Bluetooth-firmware companion on USB is told to use Bluetooth, in view above the bottom menu', async () => {
    const { ctx, rec } = await newCtx('light', { firmware: 'bluetooth' });
    const page = await ctx.newPage();
    await page.goto(BASE + '/#/account', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('[data-testid="account-sign-usb"]', { timeout: 15000 });
    const btnTop = () => page.evaluate(() => document.querySelector('[data-testid="account-sign-bluetooth"]').getBoundingClientRect().top);
    const before = await btnTop();
    await tap(page, '[data-testid="account-sign-usb"]', true);
    await page.waitForFunction(() => /did not answer/.test((document.querySelector('[data-testid="account-device-status"]') || {}).textContent || ''), null, { timeout: 15000 });
    const t = await deviceStatusText(page);
    assert(BT_HINT.test(t) && !/USB firmware\?/.test(t), 'the Bluetooth hint: ' + t);
    assert(Math.abs((await btnTop()) - before) < 1, 'the buttons did not move: ' + before + ' → ' + await btnTop());
    // The whole status line, hint included, is inside the visible viewport
    // and above the bottom menu, without any scrolling.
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
    assert(await page.evaluate(() => window.__fakeRec.closed), 'the port is closed');
    await shot(page, 'm1b-6-usb-on-bluetooth-firmware');
    await noSideScroll(page);
    await ctx.close();
  });

  await step('375x560: USB only (no Web Bluetooth): the line and the error never name Bluetooth', async () => {
    const { ctx } = await newCtx('light', { firmware: 'bluetooth', bluetooth: false });
    const page = await ctx.newPage();
    await page.goto(BASE + '/#/account', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('[data-testid="account-sign-usb"]', { timeout: 15000 });
    assert(await page.locator('[data-testid="account-sign-bluetooth"]').count() === 0, 'no Bluetooth button');
    const fw = await page.locator('[data-testid="account-device-firmware"]').textContent();
    assert(/^USB needs USB firmware/.test(fw) && !/→ Bluetooth|use Bluetooth|Bluetooth list/.test(fw), 'the USB-only line: ' + fw);
    await tap(page, '[data-testid="account-sign-usb"]', true);
    await page.waitForFunction(() => /did not answer/.test((document.querySelector('[data-testid="account-device-status"]') || {}).textContent || ''), null, { timeout: 15000 });
    const t = await deviceStatusText(page);
    assert(!/firmware\?/.test(t), 'no hint naming a missing button: ' + t);
    await ctx.close();
  });

  await step('375x560: Bluetooth only (Android Chrome): no USB advice; no-service and a closed picker name no USB', async () => {
    let { ctx } = await newCtx('light', { serial: false, firmware: 'usb' });
    let page = await ctx.newPage();
    await page.goto(BASE + '/#/account', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('[data-testid="account-sign-bluetooth"]', { timeout: 15000 });
    assert(await page.locator('[data-testid="account-sign-usb"]').count() === 0, 'no USB button');
    const fw = await page.locator('[data-testid="account-device-firmware"]').textContent();
    assert(/empty Bluetooth list/.test(fw) && /use the code below\.$/.test(fw) && !/→ USB|use USB/.test(fw), 'the Bluetooth-only line: ' + fw);
    assert(await page.locator('[data-testid="account-device-firmware"]').isVisible(), 'the line is shown');
    await shot(page, 'm1b-7-bluetooth-only');
    await noSideScroll(page);
    await tap(page, '[data-testid="account-sign-bluetooth"]', true);
    await page.waitForFunction(() => /No companion was found/.test((document.querySelector('[data-testid="account-device-status"]') || {}).textContent || ''), null, { timeout: 10000 });
    let t = await deviceStatusText(page);
    assert(!/firmware\?|use USB/.test(t), 'no USB hint: ' + t);
    await ctx.close();
    ({ ctx } = await newCtx('light', { serial: false, firmware: 'cancel' }));
    page = await ctx.newPage();
    await page.goto(BASE + '/#/account', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('[data-testid="account-sign-bluetooth"]', { timeout: 15000 });
    await tap(page, '[data-testid="account-sign-bluetooth"]', true);
    await page.waitForFunction(() => !document.querySelector('[data-testid="account-sign-bluetooth"]').disabled, null, { timeout: 10000 });
    t = await deviceStatusText(page);
    assert(t === '', 'a closed picker says nothing: ' + t);
    await ctx.close();
  });

  await step('375x560: no Web Serial or Web Bluetooth: the fallback text, and the code flow works', async () => {
    const { ctx, rec } = await newCtx('light', { serial: false, bluetooth: false });
    const page = await ctx.newPage();
    await page.goto(BASE + '/#/account', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('[data-testid="account-signin"]', { timeout: 15000 });
    assert(await page.locator('.acct-device-btn').count() === 0, 'no device buttons');
    const txt = await page.locator('[data-testid="account-device-unsupported"]').textContent();
    assert(/Chrome, Edge or Brave/.test(txt) && /Safari, Firefox and on iPhone/.test(txt), 'the fallback text: ' + txt);
    await shot(page, 'm1b-5-unsupported');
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

  await browser.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
