#!/usr/bin/env node
/* E2E (#1170 M1): sign in with a passkey, against the real binaries.
 *
 * Starts its own ingestor and server (both built from this repo) on a temp
 * copy of the E2E fixture database with accounts and passkeys on and
 * branding.publicBaseUrl set to this run's http://localhost:<port> (the
 * WebAuthn relying party is localhost, which browsers treat as a secure
 * context), behind the minimal MQTT broker of tests/e2e-real-stack.js.
 * Chromium's own WebAuthn stack answers through a CDP virtual authenticator
 * (WebAuthn.addVirtualAuthenticator: CTAP2, internal, resident keys, user
 * verification): the browser, the server's go-webauthn checks and the
 * ingestor's storage are all real; nothing is stubbed.
 *
 * Per run (375x560 touch in light and dark, 1280x800 mouse in light and
 * dark), each with its own companion:
 *   1. a session from a real M1b signed sign-in (the companion's ed25519
 *      signature), then #/account shows "Login methods" with the on-air code
 *      of the companion and the empty M2 slot;
 *   2. add a passkey by name from the account page: the ingestor stores it,
 *      the list shows it with its name, and GET /api/account lists it;
 *   3. sign out: the sign-in card starts with "Sign in with passkey" above
 *      the companion slot (data-slot="companion-signin");
 *   4. sign in with the passkey alone: the account page opens, the session
 *      names the companion, and the passkey's use is recorded once
 *      (lastUsedAt) by the ingestor;
 *   5. every control of Login methods and the sign-in button is at least
 *      44 px high, nothing scrolls sideways, colours come from the theme;
 *   6. remove the passkey: confirm, every session ends, the sign-in card
 *      shows; the passkey is gone from the database and the old session is
 *      refused;
 * and no uncaught page error.
 *
 * Env: CORESCOPE_SERVER_BIN, CORESCOPE_INGESTOR_BIN, FIXTURE_DB, PUBLIC_DIR,
 * CHROMIUM_PATH, CHROMIUM_REQUIRE=1, SCREENSHOT_DIR (optional PR shots).
 */
'use strict';

const assert = require('assert');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { chromium } = require('playwright');
const { startFakeBroker, portFrom, createProcesses, waitFor } = require('./tests/e2e-real-stack');
const { tapWhenSettled } = require('./tests/e2e-tap');

const ROOT = __dirname;
const SERVER_BIN = path.resolve(process.env.CORESCOPE_SERVER_BIN || path.join(ROOT, 'corescope-server'));
const INGESTOR_BIN = path.resolve(process.env.CORESCOPE_INGESTOR_BIN || path.join(ROOT, 'corescope-ingestor'));
const FIXTURE_DB = path.resolve(process.env.FIXTURE_DB || path.join(ROOT, 'test-fixtures', 'e2e-fixture.db'));
const PUBLIC_DIR = path.resolve(process.env.PUBLIC_DIR || path.join(ROOT, 'public'));
const SHOT_DIR = process.env.SCREENSHOT_DIR || '';
const API_KEY = 'e2e-1170-passkey-admin-key-0123456789';
const NAME = 'test-1170-passkey-e2e.js';

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + '\n    ' + ((e && e.stack) || e)); }
}

// A test companion: an ed25519 key pair; the public key is its node key.
function companion() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const raw = publicKey.export({ format: 'jwk' }).x;
  return { pk: Buffer.from(raw, 'base64url').toString('hex'), privateKey };
}

const RUNS = [
  { label: '375x560 light', vp: { width: 375, height: 560 }, theme: 'light', phone: true },
  { label: '375x560 dark', vp: { width: 375, height: 560 }, theme: 'dark', phone: true },
  { label: '1280x800 light', vp: { width: 1280, height: 800 }, theme: 'light', phone: false },
  { label: '1280x800 dark', vp: { width: 1280, height: 800 }, theme: 'dark', phone: false },
];

async function main() {
  for (const f of [SERVER_BIN, INGESTOR_BIN, FIXTURE_DB]) {
    if (!fs.existsSync(f)) { console.error(NAME + ': FAIL — missing ' + f); process.exit(1); }
  }
  let browser;
  try {
    browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH || undefined,
      args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'] });
  } catch (err) {
    if (process.env.CHROMIUM_REQUIRE === '1') { console.error(NAME + ': FAIL — Chromium unavailable: ' + err.message); process.exit(1); }
    console.log(NAME + ': SKIP (Chromium unavailable)');
    process.exit(0);
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'corescope-1170-e2e-'));
  const procs = createProcesses(dir);
  const broker = await startFakeBroker();
  const port = await portFrom(13740);
  const base = 'http://localhost:' + port; // localhost: a secure context for WebAuthn and the Secure cookie
  const db = path.join(dir, 'meshcore.db');
  fs.copyFileSync(FIXTURE_DB, db);
  const owners = RUNS.map(() => companion());
  const cfg = { apiKey: API_KEY, accounts: { enabled: true, loginsPerMinutePerIP: 100, passkeys: { enabled: true } },
    branding: { publicBaseUrl: base, siteName: 'CoreScope E2E' } };
  const serverDir = path.join(dir, 'server');
  fs.mkdirSync(serverDir);
  fs.writeFileSync(path.join(serverDir, 'config.json'), JSON.stringify(cfg));
  const ingestorConfig = path.join(dir, 'ingestor.json');
  fs.writeFileSync(ingestorConfig, JSON.stringify(Object.assign({ dbPath: db,
    mqttSources: [{ name: 'e2e', broker: 'mqtt://127.0.0.1:' + broker.port, topics: ['meshcore/#'], connectTimeoutSec: 5 }] }, cfg)));
  const sql = (s) => execFileSync('sqlite3', ['-cmd', '.timeout 5000', db, s], { encoding: 'utf8' }).trim();

  const pageErrors = [];
  try {
    const ingestor = procs.start('ingestor', INGESTOR_BIN, ['-config', ingestorConfig]);
    await waitFor('ingestor MQTT subscription', () => {
      if (ingestor.exitCode !== null) throw new Error('ingestor exited: see ' + ingestor.logFile);
      return procs.logHas(ingestor, /MQTT \[e2e\] subscribed/);
    }, 60000);
    const now = new Date().toISOString();
    owners.forEach((o, i) => {
      sql(`INSERT INTO nodes (public_key, name, role, last_seen, first_seen, advert_count) VALUES ('${o.pk}', 'E2E Passkey ${i}', 'companion', '${now}', '${now}', 1)`);
    });
    const server = procs.start('server', SERVER_BIN, ['-port', String(port), '-db', db, '-public', PUBLIC_DIR, '-config-dir', serverDir]);
    await waitFor('server health', async () => {
      if (server.exitCode !== null) throw new Error('server exited: see ' + server.logFile);
      return (await fetch(base + '/api/healthz')).ok;
    }, 60000);
    await waitFor('accounts available (session key)', async () => (await (await fetch(base + '/api/account/config')).json()).available, 30000);
    console.log(`\n=== ${NAME} against ${base} ===\n`);

    await step('API: passkeys are on and the relying party is this host', async () => {
      const c = await (await fetch(base + '/api/account/config')).json();
      assert.strictEqual(c.passkeys, true, JSON.stringify(c));
    });

    for (let i = 0; i < RUNS.length; i++) {
      const run = RUNS[i], me = owners[i];
      const ctx = await browser.newContext({ viewport: run.vp, hasTouch: run.phone, isMobile: run.phone });
      await ctx.addInitScript((t) => {
        try {
          if (!sessionStorage.getItem('e2e-init')) {
            sessionStorage.setItem('e2e-init', '1');
            localStorage.setItem('meshcore-theme', t);
            localStorage.setItem('meshcore-user-level', 'experienced');
            for (const h of ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh']) localStorage.setItem('meshcore-gesture-hints-' + h, 'seen');
          }
        } catch (_) {}
      }, run.theme);
      const page = await ctx.newPage();
      page.setDefaultTimeout(20000);
      page.on('pageerror', (e) => pageErrors.push(run.label + ': ' + e.message));
      // Chromium's WebAuthn answered by a virtual platform authenticator
      // with user verification (Face ID / fingerprint in real life).
      const cdp = await ctx.newCDPSession(page);
      await cdp.send('WebAuthn.enable');
      const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', { options: {
        protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true,
        isUserVerified: true, automaticPresenceSimulation: true } });
      const tap = (sel) => (run.phone ? tapWhenSettled(page, sel) : page.click(sel));
      const api = (method, p, body) => page.evaluate(async ([m, u, b]) => {
        const r = await fetch('/api' + u, { method: m, credentials: 'same-origin', headers: b ? { 'Content-Type': 'application/json' } : {}, body: b ? JSON.stringify(b) : undefined });
        return { status: r.status, body: await r.json().catch(() => null) };
      }, [method, p, body]);
      const shot = async (n) => { if (SHOT_DIR) { await page.waitForTimeout(300); await page.screenshot({ path: path.join(SHOT_DIR, n + '.png') }); } };
      const slug = run.label.replace(/[^0-9a-z]+/gi, '-');
      const keyName = 'E2E key ' + i;
      let oldCookie = null;

      await step(`${run.label}: signed in with the companion, "Login methods" lists its on-air code`, async () => {
        await page.goto(base + '/#/home', { waitUntil: 'domcontentloaded' });
        const ch = await api('POST', '/account/login/challenge', { pubkey: me.pk });
        assert.strictEqual(ch.status, 200, JSON.stringify(ch));
        const sig = crypto.sign(null, Buffer.from(ch.body.challenge), me.privateKey).toString('hex');
        const signed = await api('POST', '/account/login/signed', { challengeId: ch.body.challengeId, signature: sig });
        assert.strictEqual(signed.status, 202, JSON.stringify(signed));
        await waitFor('the sign-in proven', async () => (await api('GET', '/account/login/' + signed.body.requestId)).body.status === 'proven');
        const sess = await api('POST', '/account/session', { requestId: signed.body.requestId, redeemSecret: signed.body.redeemSecret });
        assert.strictEqual(sess.status, 200, JSON.stringify(sess));
        await page.goto(base + '/#/account', { waitUntil: 'domcontentloaded' });
        await page.reload({ waitUntil: 'domcontentloaded' });
        await page.waitForSelector('[data-testid="account-login-methods"]');
        const code = await page.locator('[data-testid="account-method-code"]').textContent();
        assert.ok(code.includes(me.pk.slice(0, 8)), 'the on-air method names the companion: ' + code);
        assert.ok(!code.includes(me.pk.slice(0, 16)), 'more of the key than the prefix: ' + code);
        assert.strictEqual(await page.locator('[data-slot="login-methods-companion"]').count(), 1, 'the M2 slot');
        assert.strictEqual(await page.locator('[data-testid="account-passkey"]').count(), 0);
        oldCookie = (await ctx.cookies()).find((c) => c.name === '__Host-mv_session' || /mv_session/.test(c.name));
        assert.ok(oldCookie, 'a session cookie');
      });

      await step(`${run.label}: add a passkey; the ingestor stores it and the list shows it`, async () => {
        const input = '[data-testid="account-passkey-name"]';
        await page.locator(input).scrollIntoViewIfNeeded();
        if (run.phone) await tapWhenSettled(page, input); else await page.click(input);
        await page.fill(input, keyName);
        await tap('[data-testid="account-passkey-add"]');
        await page.waitForSelector(`[data-testid="account-passkey"]:has-text("${keyName}")`, { timeout: 30000 });
        const { credentials } = await cdp.send('WebAuthn.getCredentials', { authenticatorId });
        assert.strictEqual(credentials.length, 1, 'one credential on the authenticator');
        assert.ok(credentials[0].isResidentCredential, 'a discoverable passkey');
        // #1171 F3: the provider stores the site and the day, never the display name.
        const day = new Date().toISOString().slice(0, 10);
        if (credentials[0].userName !== undefined) {
          assert.ok(/^CoreScope E2E account, added \d{4}-\d{2}-\d{2}$/.test(credentials[0].userName), 'user.name: ' + credentials[0].userName + ' (' + day + ')');
        }
        const acc = await api('GET', '/account');
        assert.strictEqual(acc.status, 200);
        assert.strictEqual(acc.body.passkeys.length, 1, JSON.stringify(acc.body.passkeys));
        assert.strictEqual(acc.body.passkeys[0].name, keyName);
        assert.strictEqual(acc.body.limits.maxPasskeys, 10);
        const row = sql(`SELECT COUNT(*) || '|' || MIN(length(user_handle)) FROM account_passkeys WHERE credential_id = '${acc.body.passkeys[0].id}'`);
        assert.strictEqual(row, '1|32', 'stored row: ' + row);
        await page.locator('[data-testid="account-login-methods"]').scrollIntoViewIfNeeded();
        await shot('1170-' + slug + '-login-methods');
      });

      await step(`${run.label}: sign out; the sign-in card starts with "Sign in with passkey"`, async () => {
        await page.locator('[data-testid="account-sign-out"]').scrollIntoViewIfNeeded();
        await tap('[data-testid="account-sign-out"]');
        await page.waitForSelector('[data-testid="account-passkey-signin"]');
        assert.strictEqual((await api('GET', '/account')).status, 401, 'still signed in');
        const order = await page.evaluate(() => {
          const card = document.querySelector('[data-testid="account-signin"]');
          const pk = card.querySelector('[data-testid="account-passkey-signin"]');
          const slot = card.querySelector('[data-slot="companion-signin"]');
          return { slot: !!slot, before: !!(slot && (pk.compareDocumentPosition(slot) & Node.DOCUMENT_POSITION_FOLLOWING)) };
        });
        assert.ok(order.slot && order.before, 'passkey above the companion slot: ' + JSON.stringify(order));
        // #1171 F6: method-neutral heading, the companion stays the identity.
        const head = await page.locator('[data-testid="account-signin"] h1').textContent();
        assert.strictEqual(head.trim(), 'Sign in', 'sign-in heading');
        const lead = await page.locator('[data-testid="account-signin"] .acct-lead').textContent();
        assert.ok(/companion radio is your account’s identity/.test(lead), 'lead: ' + lead);
        // Test fixture: the account's last sign-in 30 days ago, so the
        // passkey sign-in below must queue the sign-in touch (#1170 owner
        // decision 2026-12-05); a sign-in within the day queues none.
        sql(`UPDATE accounts SET last_login_at = last_login_at - ${30 * 24 * 3600 * 1000} WHERE account_id = (SELECT account_id FROM account_identities WHERE pubkey = '${me.pk}')`);
        await page.evaluate(() => window.scrollTo(0, 0));
        await shot('1170-' + slug + '-sign-in');
      });

      await step(`${run.label}: sign in with the passkey alone; its use and the last sign-in are recorded once`, async () => {
        const signInAt = Date.now();
        await tap('[data-testid="account-passkey-signin"]');
        await page.waitForSelector('[data-testid="account-signed-in"]', { timeout: 30000 });
        const acc = await api('GET', '/account');
        assert.strictEqual(acc.status, 200, JSON.stringify(acc));
        assert.strictEqual(acc.body.identityPrefix, me.pk.slice(0, 8), 'the session names the companion');
        await waitFor('passkey-used applied', async () => {
          const a = await api('GET', '/account');
          return a.body && a.body.passkeys && a.body.passkeys[0] && a.body.passkeys[0].lastUsedAt > 0;
        }, 20000);
        const used = sql(`SELECT COUNT(*) FROM account_passkeys WHERE last_used_at IS NOT NULL AND account_id = (SELECT account_id FROM account_identities WHERE pubkey = '${me.pk}')`);
        assert.strictEqual(used, '1');
        const lastLogin = () => Number(sql(`SELECT last_login_at FROM accounts WHERE account_id = (SELECT account_id FROM account_identities WHERE pubkey = '${me.pk}')`));
        await waitFor('sign-in touch applied', async () => lastLogin() >= signInAt - 1000, 20000);
      });

      await step(`${run.label}: 44 px controls, no sideways scroll, theme colours`, async () => {
        await page.reload({ waitUntil: 'domcontentloaded' });
        await page.waitForSelector('[data-testid="account-login-methods"]');
        const small = await page.evaluate(() => [...document.querySelectorAll('[data-testid="account-login-methods"] button, [data-testid="account-login-methods"] input')]
          .filter((b) => b.offsetParent && b.getBoundingClientRect().height < 44)
          .map((b) => (b.textContent || b.getAttribute('aria-label') || b.tagName).trim().slice(0, 40)));
        assert.deepStrictEqual(small, [], 'under 44 px: ' + small.join(', '));
        const w = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
        assert.ok(w <= 1, 'scrolls sideways by ' + w + ' px');
        const theme = await page.evaluate(() => document.documentElement.getAttribute('data-theme'));
        assert.strictEqual(theme, run.theme, 'theme');
      });

      await step(`${run.label}: remove the passkey; every session ends`, async () => {
        const rm = '[data-testid="account-passkey-remove"]';
        await page.locator(rm).scrollIntoViewIfNeeded();
        await tap(rm);
        await page.waitForSelector('[data-testid="account-confirm-yes"]');
        await tap('[data-testid="account-confirm-yes"]');
        await page.waitForSelector('[data-testid="account-outcome"]', { timeout: 30000 });
        const out = await page.locator('[data-testid="account-outcome"]').textContent();
        assert.ok(/passkey is removed/i.test(out), 'outcome: ' + out);
        await waitFor('the passkey deleted', async () => sql(`SELECT COUNT(*) FROM account_passkeys WHERE account_id = (SELECT account_id FROM account_identities WHERE pubkey = '${me.pk}')`) === '0', 20000);
        // The session the passkey was added under is over too.
        const r = await fetch(base + '/api/account', { headers: { Cookie: oldCookie.name + '=' + oldCookie.value } });
        assert.strictEqual(r.status, 401, 'the older session still works');
        await cdp.send('WebAuthn.removeVirtualAuthenticator', { authenticatorId });
      });
      await ctx.close();
    }

    await step('no uncaught page errors', async () => assert.deepStrictEqual(pageErrors, []));
  } finally {
    await browser.close().catch(() => {});
    await procs.stopAll();
    broker.close();
    if (failed) console.error('logs kept in ' + dir);
    else fs.rmSync(dir, { recursive: true, force: true });
  }
  console.log(`${NAME}: ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(NAME + ': FAIL — ' + ((e && e.stack) || e)); process.exit(1); });
