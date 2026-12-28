/**
 * E2E (#1170 smoke F1, F2, I2): the account pages with the keyboard only,
 * at 1280x800 and at 375x560.
 *
 * The CI server runs without accounts, so the /api/account* routes are
 * answered by Playwright in the shapes of cmd/server/accounts.go (as in
 * test-1018-account-e2e.js), with passkeys on; navigator.credentials is
 * replaced by a fake that answers create() and get() at once. Every action
 * is a key press (Tab, Shift+Tab, Enter, Escape, typing); nothing is
 * clicked or tapped. Locale en-GB, time zone UTC.
 *
 * Asserts, at each size:
 *   F1 after each re-render focus is on the outcome or the heading, never
 *      on <body>: pick a companion (the code page's heading), the proven
 *      sign-in ("Signed in"), "This is me" ("Your account"), add a passkey
 *      (its outcome line, a live region), remove a passkey after the
 *      confirm (the outcome on the sign-in card), passkey sign-in ("Your
 *      account"), sign out ("Sign in");
 *   F2 the shared confirm opens next to its opener (inside the passkey's
 *      row; right after the Sign out everywhere / Delete account row), in
 *      view, with focus on Keep; Escape and Keep close it and give focus
 *      back to the opener; for all three callers;
 *   I2 the dates read "5 Dec 2026": signed in since, a passkey's Added and
 *      Last used, a companion's Last sign-in.
 *
 * Usage:
 *   BASE_URL=http://localhost:13700 node test-1170-account-a11y-e2e.js
 * Optional: SCREENSHOT_DIR=<dir> writes the PR screenshots.
 */
'use strict';
const { chromium } = require('playwright');
const path = require('path');

const BASE = process.env.BASE_URL || 'http://localhost:13700';
const SHOT_DIR = process.env.SCREENSHOT_DIR || '';
const PK = 'a1b2c3d4' + 'e5'.repeat(28);
const REQ_ID = 'abcdef0123456789';
const CODE = '3HQ7ZB';
const SECRET = '5'.repeat(32);
const DAY = Date.UTC(2026, 11, 5, 12); // "5 Dec 2026" in en-GB, UTC
const DATE = '5 Dec 2026';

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
  console.log(`\n=== #1170 F1/F2/I2 account pages by keyboard against ${BASE} ===\n`);

  async function newCtx(viewport) {
    const ctx = await browser.newContext({ viewport, locale: 'en-GB', timezoneId: 'UTC' });
    await ctx.addInitScript(() => {
      try {
        if (!sessionStorage.getItem('e2e-init')) {
          sessionStorage.setItem('e2e-init', '1');
          localStorage.setItem('meshcore-theme', 'light');
          localStorage.setItem('meshcore-user-level', 'experienced');
          for (const h of ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh']) localStorage.setItem('meshcore-gesture-hints-' + h, 'seen');
          localStorage.removeItem('meshcore-account-my-nodes');
          localStorage.setItem('meshcore-my-nodes', '[]');
        }
      } catch (_) {}
      // A passkey authenticator that answers at once (no browser prompt).
      const buf = (n) => new Uint8Array(n).fill(7).buffer;
      if (!window.PublicKeyCredential) window.PublicKeyCredential = function () {};
      const creds = {
        create: () => Promise.resolve({ id: 'cred1', rawId: buf(16), type: 'public-key',
          response: { clientDataJSON: buf(8), attestationObject: buf(8), getTransports: () => ['internal'] } }),
        get: () => Promise.resolve({ id: 'cred1', rawId: buf(16), type: 'public-key',
          response: { clientDataJSON: buf(8), authenticatorData: buf(8), signature: buf(8), userHandle: null } }),
      };
      Object.defineProperty(navigator, 'credentials', { configurable: true, get: () => creds });
    });
    const rec = { signedIn: false, statusCalls: 0, passkeys: [], polls: {} };
    const json = (r, status, body) => r.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    const b64 = 'AAAAAAAAAAAAAAAAAAAAAA';
    const account = () => ({
      identityPrefix: PK.slice(0, 8), identityName: 'Anna T-Echo', signedInAt: DAY, myNodes: [],
      limits: { maxMyNodes: 200, maxPasskeys: 10, maxIdentities: 5 },
      identities: [
        { id: 'i1', prefix: PK.slice(0, 8), name: 'Anna T-Echo', lastLoginAt: DAY, current: true },
        { id: 'i2', prefix: 'c0ffee00', name: 'Anna Spare', lastLoginAt: DAY },
      ],
      passkeys: rec.passkeys, links: [],
    });
    await ctx.route((u) => pathOf(u).startsWith('/api/account') || pathOf(u) === '/api/nodes/search', (r) => {
      const req = r.request();
      const p = pathOf(req.url());
      const m = req.method();
      if (p === '/api/nodes/search') return json(r, 200, { nodes: [{ public_key: PK, name: 'Anna T-Echo', role: 'companion' }] });
      if (p === '/api/account/config') return json(r, 200, { enabled: true, available: true, passkeys: true, sessionDays: 30, loginCodeMinutes: 15, maxMyNodes: 200 });
      if (p === '/api/account/login' && m === 'POST') {
        return json(r, 202, { requestId: REQ_ID, code: CODE, redeemSecret: SECRET, expiresAt: Date.now() + 15 * 60000, nameBudgetBytes: 31, suggestedName: 'Anna T-Echo ' + CODE });
      }
      if (p === '/api/account/login/' + REQ_ID) {
        rec.statusCalls++;
        return json(r, 200, { status: rec.statusCalls < 2 ? 'pending' : 'proven', expiresAt: Date.now() + 60000 });
      }
      if (p === '/api/account/session' && m === 'POST') {
        rec.signedIn = true;
        return json(r, 200, { identityPrefix: PK.slice(0, 8), identityName: 'Anna T-Echo', expiresAt: Date.now() + 30 * 86400000 });
      }
      if (p === '/api/account/session' && m === 'DELETE') { rec.signedIn = false; return r.fulfill({ status: 204, body: '' }); }
      if (p === '/api/account' && m === 'GET') return rec.signedIn ? json(r, 200, account()) : json(r, 401, { error: 'not signed in' });
      if (p === '/api/account/passkeys/register/options') {
        return json(r, 200, { challengeId: 'ch1', publicKey: { challenge: b64, rp: { name: 'x', id: 'localhost' }, user: { id: b64, name: 'x', displayName: 'x' }, pubKeyCredParams: [{ type: 'public-key', alg: -7 }] } });
      }
      if (p === '/api/account/passkeys/register') {
        rec.passkeys = [{ id: 'pk1', name: 'Test laptop', createdAt: DAY, lastUsedAt: DAY }];
        return json(r, 202, { requestId: 'f000000000000001' });
      }
      if (p === '/api/account/passkeys/login/options') return json(r, 200, { challengeId: 'ch2', publicKey: { challenge: b64, rpId: 'localhost' } });
      if (p === '/api/account/passkeys/login') {
        rec.signedIn = true;
        return json(r, 200, { identityPrefix: PK.slice(0, 8), identityName: 'Anna T-Echo' });
      }
      if (p.startsWith('/api/account/passkeys/credentials/') && m === 'DELETE') {
        rec.signedIn = false;
        return json(r, 202, { requestId: 'f00000000000000b' });
      }
      if (p.startsWith('/api/account/requests/')) return json(r, 200, { status: 'done' });
      return json(r, 404, { error: 'Not found' });
    });
    return { ctx, rec };
  }

  // tabTo presses Tab (or Shift+Tab) until focus is on sel.
  async function tabTo(page, sel, back) {
    for (let i = 0; i < 120; i++) {
      if (await page.evaluate((s) => !!document.activeElement && document.activeElement.matches(s), sel)) return;
      await page.keyboard.press(back ? 'Shift+Tab' : 'Tab');
    }
    throw new Error('Tab never reached ' + sel + '; focus is on ' + await focused(page));
  }
  // openRow (#1762): the account's settings are rows that open; Tab to
  // the row's summary and press Enter, as a keyboard user does.
  async function openRow(page, key) {
    if (await page.evaluate((k) => document.querySelector('[data-testid="account-row-' + k + '"]').open, key)) return;
    await tabTo(page, '[data-testid="account-row-' + key + '-toggle"]');
    await page.keyboard.press('Enter');
    await page.waitForFunction((k) => document.querySelector('[data-testid="account-row-' + k + '"]').open, key);
  }
  async function focused(page) {
    return page.evaluate(() => {
      const a = document.activeElement;
      if (!a) return 'null';
      return a.tagName + (a.id ? '#' + a.id : '') + (a.getAttribute('data-testid') ? '[' + a.getAttribute('data-testid') + ']' : '') +
        ' "' + String(a.textContent || '').trim().slice(0, 60) + '"';
    });
  }
  // waitFocus waits until focus is on an element matching sel (and text).
  async function waitFocus(page, sel, text, why) {
    try {
      await page.waitForFunction(([s, t]) => {
        const a = document.activeElement;
        return a && a !== document.body && a.matches(s) && (!t || new RegExp(t).test(a.textContent));
      }, [sel, text ? text.source : ''], { timeout: 10000 });
    } catch (_) {
      throw new Error(why + ': focus is on ' + await focused(page) + ', want ' + sel + (text ? ' ' + text : ''));
    }
  }
  async function inView(page, sel) {
    const r = await page.evaluate((s) => {
      const b = document.querySelector(s).getBoundingClientRect();
      const nav = document.querySelector('.bottom-nav');
      const nr = nav && getComputedStyle(nav).display !== 'none' ? nav.getBoundingClientRect() : null;
      return { top: b.top, bottom: b.bottom, limit: nr && nr.height > 0 ? nr.top : window.innerHeight };
    }, sel);
    assert(r.top >= 0 && r.bottom <= r.limit + 1, sel + ' is not in view: ' + JSON.stringify(r));
  }
  async function shot(page, name) {
    if (!SHOT_DIR) return;
    await page.waitForTimeout(400);
    await page.screenshot({ path: path.join(SHOT_DIR, name + '.png') });
  }
  async function keepOrEscape(page, opener, how, where, label) {
    await tabTo(page, `[data-testid="${opener}"]`);
    await page.keyboard.press('Enter');
    await waitFocus(page, '#acctConfirm [data-testid="account-confirm-no"]', /^Keep$/, label + ': focus moves to Keep');
    const place = await page.evaluate(([o, w]) => {
      const box = document.querySelector('#acctConfirm');
      const op = document.activeElement.closest('#acctConfirm') && document.querySelector(`[data-testid="${o}"]`);
      if (w === 'row') return box.previousElementSibling && box.previousElementSibling.contains(op);
      return !!box.closest(w) && box.closest(w).contains(op);
    }, [opener, where]);
    assert(place, label + ': the confirm is not next to its opener (' + where + ')');
    await inView(page, '#acctConfirm');
    await page.keyboard.press(how);
    await page.waitForFunction(() => !document.querySelector('#acctConfirm'), null, { timeout: 5000 });
    await waitFocus(page, `[data-testid="${opener}"]`, null, label + ': ' + how + ' gives focus back to the opener');
  }

  for (const vp of [{ width: 1280, height: 800 }, { width: 375, height: 560 }]) {
    const size = vp.width + 'x' + vp.height;
    const { ctx } = await newCtx(vp);
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e)));

    await step(`${size}: pick a companion, the proven sign-in and "This is me" each land focus on the heading`, async () => {
      await page.goto(BASE + '/#/account', { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('[data-testid="account-signin"]', { timeout: 15000 });
      await tabTo(page, '#acctSearch');
      await page.keyboard.type('Anna');
      await page.locator('.acct-pick').first().waitFor({ timeout: 5000 });
      await tabTo(page, '.acct-pick');
      await page.keyboard.press('Enter');
      await waitFocus(page, '[data-testid="account-code"] h1', /Your sign-in code/, 'after picking the companion');
      await waitFocus(page, '[data-testid="account-confirm"] h1', /Signed in/, 'after the proven sign-in');
      await tabTo(page, '[data-testid="account-this-is-me"]');
      await page.keyboard.press('Enter');
      await waitFocus(page, '[data-testid="account-signed-in"] h1', /Your account/, 'after "This is me"');
    });

    await step(`${size}: the account's dates read "${DATE}"`, async () => {
      const t = await page.evaluate(() => ({
        since: document.querySelector('[data-testid="account-signed-in"] .acct-who').textContent, // #1762: beside Sign out
        ids: [...document.querySelectorAll('.acct-id-meta')].map((e) => e.textContent),
      }));
      assert(t.since.includes('since ' + DATE), 'signed in since: ' + t.since);
      assert(t.ids.length === 2 && t.ids.every((s) => s.includes('Last sign-in ' + DATE)), 'companions: ' + JSON.stringify(t.ids));
      assert(!/\d+\/\d+\/\d+/.test(t.since + t.ids.join()), 'an all-number date');
    });

    await step(`${size}: add a passkey → focus on its outcome line (a live region); its dates read "${DATE}"`, async () => {
      await openRow(page, 'signin'); // #1762: passkeys sit in the Sign-in row
      await tabTo(page, '[data-testid="account-passkey-name"]');
      await page.keyboard.press('ControlOrMeta+a');
      await page.keyboard.type('Test laptop');
      await page.keyboard.press('Enter');
      await waitFocus(page, '[data-testid="account-passkey-add-status"]', /Passkey added/, 'after adding a passkey');
      assert(await page.locator('[data-testid="account-passkey-add-status"]').getAttribute('aria-live') === 'polite', 'the outcome is a live region');
      const meta = await page.locator('.acct-pk-meta').textContent();
      assert(meta === 'Added ' + DATE + ' · Last used ' + DATE, 'passkey dates: ' + meta);
      await shot(page, `1170-a11y-added-${size}`);
    });

    await step(`${size}: Sign out everywhere and Delete account: confirm next to the row, focus on Keep, Escape/Keep return focus`, async () => {
      await openRow(page, 'security'); // #1762: both sit in the Security row
      await keepOrEscape(page, 'account-sign-out-all', 'Escape', 'row', 'Sign out everywhere');
      await keepOrEscape(page, 'account-delete', 'Enter', 'row', 'Delete account'); // Enter on the focused Keep
    });

    await step(`${size}: remove a passkey: confirm inside its row, Escape returns focus; confirmed → focus on the outcome`, async () => {
      await keepOrEscape(page, 'account-passkey-remove', 'Escape', '[data-testid="account-passkey"]', 'Remove passkey');
      await tabTo(page, '[data-testid="account-passkey-remove"]');
      await page.keyboard.press('Enter');
      await waitFocus(page, '[data-testid="account-confirm-no"]', /^Keep$/, 'Remove passkey: focus on Keep');
      await shot(page, `1170-a11y-confirm-${size}`);
      await page.keyboard.press('Shift+Tab');
      await waitFocus(page, '[data-testid="account-confirm-yes"]', /Remove passkey/, 'Shift+Tab reaches the action');
      await page.keyboard.press('Enter');
      await waitFocus(page, '[data-testid="account-outcome"]', /passkey is removed/, 'after the removal');
      assert(await page.locator('[data-testid="account-outcome"]').getAttribute('role') === 'alert', 'the outcome is announced');
      await shot(page, `1170-a11y-removed-${size}`);
    });

    await step(`${size}: passkey sign-in → focus on "Your account"; sign out → focus on "Sign in"`, async () => {
      await tabTo(page, '[data-testid="account-passkey-signin"]', true);
      await page.keyboard.press('Enter');
      await waitFocus(page, '[data-testid="account-signed-in"] h1', /Your account/, 'after the passkey sign-in');
      await tabTo(page, '[data-testid="account-sign-out"]');
      await page.keyboard.press('Enter');
      await waitFocus(page, '[data-testid="account-signin"] h1', /Sign in/, 'after sign out');
      assert(!errors.length, 'page errors: ' + errors.join(' | '));
    });
    await ctx.close();
  }

  // The companions' Remove is the third caller of the shared confirm.
  await step('1280x800: remove a companion: confirm inside its row, focus on Keep, Escape returns focus', async () => {
    const { ctx, rec } = await newCtx({ width: 1280, height: 800 });
    rec.signedIn = true;
    const page = await ctx.newPage();
    // #1762: the companions sit in the Sign-in row; its link opens it.
    await page.goto(BASE + '/#/account?tab=signin', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('[data-testid="account-companion-remove"]', { timeout: 15000 });
    await keepOrEscape(page, 'account-companion-remove', 'Escape', '[data-testid="account-companion"]', 'Remove companion');
    await ctx.close();
  });

  await browser.close();
  console.log(`\n${passed} passed, ${failed} failed\n`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
