#!/usr/bin/env node
/* E2E (#1172 review F6): the companion-signature sign-in end to end —
 * button → fake companion → REAL server. test-1170-m2-companion-signin-e2e.js
 * answers /api/account* in Playwright; here nothing is routed or mocked:
 * every request goes to the real server and ingestor on a copy of the E2E
 * fixture (as test-1018-m2d-clear-only-e2e.js).
 *
 * The fake is tests/fake-companion.js behind navigator.serial (Web Serial),
 * so the real public/companion-link.js does the framing; it signs with a
 * TEST Ed25519 key held in Node (page.exposeFunction). Accounts are seeded
 * (seedAccount): a signature signs in, it never creates an account.
 *
 * At 375x560 (touch, real taps), light:
 *   1. a companion on an account: one tap on "Sign in with USB" signs the
 *      server's own challenge ("CoreScope-login-v1\nlocalhost:<port>\n…"),
 *      the page shows "Signed in as <name> (<8 hex>…)", "This is me" opens
 *      the account page, GET /api/account is 200, and the accounts table
 *      did not change (the server writes nothing); the ingestor applies the
 *      one signin-touch, and the companion's own row on #/account then says
 *      "Last sign-in", not "Not used to sign in yet" (#1170 R3);
 *   2. a companion that is heard but on no account: the not-accepted text
 *      ("Prove it once with the code in the name") and no session;
 *   3. no uncaught page errors.
 *
 * Env: CORESCOPE_SERVER_BIN, CORESCOPE_INGESTOR_BIN, FIXTURE_DB, PUBLIC_DIR,
 * CHROMIUM_PATH, CHROMIUM_REQUIRE=1.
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
const { COMPANION_SIGNIN, seedAccount } = require('./tests/e2e-account-signin');
const { tapWhenSettled } = require('./tests/e2e-tap');

const ROOT = __dirname;
const SERVER_BIN = path.resolve(process.env.CORESCOPE_SERVER_BIN || path.join(ROOT, 'corescope-server'));
const INGESTOR_BIN = path.resolve(process.env.CORESCOPE_INGESTOR_BIN || path.join(ROOT, 'corescope-ingestor'));
const FIXTURE_DB = path.resolve(process.env.FIXTURE_DB || path.join(ROOT, 'test-fixtures', 'e2e-fixture.db'));
const PUBLIC_DIR = path.resolve(process.env.PUBLIC_DIR || path.join(ROOT, 'public'));
const API_KEY = 'e2e-1172-realstack-admin-key-0123456789';
const FAKE_SRC = fs.readFileSync(path.join(ROOT, 'tests', 'fake-companion.js'), 'utf8');
const NAME = 'test-1172-companion-signin-realstack-e2e.js';
const REPEATER = '5e' + '4d'.repeat(31); // the fake's node key; unused by the sign-in

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + '\n    ' + ((e && e.stack) || e)); }
}

// A test companion: an ed25519 key pair; the public key is its node key.
function companion(name) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const raw = publicKey.export({ format: 'jwk' }).x;
  return { pk: Buffer.from(raw, 'base64url').toString('hex'), privateKey, name };
}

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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'corescope-1172-signin-e2e-'));
  const procs = createProcesses(dir);
  const broker = await startFakeBroker();
  const port = await portFrom(13960);
  const base = 'http://localhost:' + port;
  const db = path.join(dir, 'meshcore.db');
  fs.copyFileSync(FIXTURE_DB, db);
  const owner = companion('F6 Owner T-Echo');
  const unlinked = companion('F6 Unlinked T-Echo');
  // #1172: without branding.publicBaseUrl both signature routes answer 404.
  const cfg = { apiKey: API_KEY, accounts: { enabled: true, companionSignIn: COMPANION_SIGNIN }, branding: { publicBaseUrl: base } };
  const serverDir = path.join(dir, 'server');
  fs.mkdirSync(serverDir);
  fs.writeFileSync(path.join(serverDir, 'config.json'), JSON.stringify(cfg));
  const ingestorConfig = path.join(dir, 'ingestor.json');
  fs.writeFileSync(ingestorConfig, JSON.stringify(Object.assign({ dbPath: db,
    mqttSources: [{ name: 'e2e', broker: 'mqtt://127.0.0.1:' + broker.port, topics: ['meshcore/#'], connectTimeoutSec: 5 }] }, cfg)));

  const pageErrors = [];
  try {
    const ingestor = procs.start('ingestor', INGESTOR_BIN, ['-config', ingestorConfig]);
    await waitFor('ingestor MQTT subscription', () => {
      if (ingestor.exitCode !== null) throw new Error('ingestor exited: see ' + ingestor.logFile);
      return procs.logHas(ingestor, /MQTT \[e2e\] subscribed/);
    }, 60000);
    const sql = (s) => execFileSync('sqlite3', ['-cmd', '.timeout 5000', db, s], { encoding: 'utf8' }).trim();
    const now = new Date().toISOString();
    for (const c of [owner, unlinked]) {
      sql(`INSERT INTO nodes (public_key, name, role, last_seen, first_seen, advert_count) VALUES ('${c.pk}', '${c.name}', 'companion', '${now}', '${now}', 1)`);
    }
    seedAccount(sql, owner.pk); // the unlinked companion is heard but on no account
    const server = procs.start('server', SERVER_BIN, ['-port', String(port), '-db', db, '-public', PUBLIC_DIR, '-config-dir', serverDir]);
    await waitFor('server health', async () => {
      if (server.exitCode !== null) throw new Error('server exited: see ' + server.logFile);
      return (await fetch(base + '/api/healthz')).ok;
    }, 60000);
    await waitFor('accounts available (session key)', async () => (await (await fetch(base + '/api/account/config')).json()).available, 30000);
    const counts = () => sql('SELECT (SELECT COUNT(*) FROM accounts) || \'/\' || (SELECT COUNT(*) FROM account_identities)');
    const countsBefore = counts();
    console.log(`\n=== ${NAME} against ${base} ===\n`);

    // A phone context with the fake companion behind Web Serial, signing
    // with c's key in Node. Nothing under /api is routed.
    const newCtx = async (c) => {
      const ctx = await browser.newContext({ viewport: { width: 375, height: 560 }, hasTouch: true, isMobile: true });
      await ctx.addInitScript(() => {
        try {
          if (!sessionStorage.getItem('e2e-init')) {
            sessionStorage.setItem('e2e-init', '1');
            localStorage.setItem('meshcore-theme', 'light');
            localStorage.setItem('meshcore-user-level', 'experienced');
            for (const h of ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh']) localStorage.setItem('meshcore-gesture-hints-' + h, 'seen');
          }
        } catch (_) {}
      });
      await ctx.exposeFunction('__fakeSign', (hexData) => crypto.sign(null, Buffer.from(hexData, 'hex'), c.privateKey).toString('hex'));
      await ctx.addInitScript({ content: FAKE_SRC });
      await ctx.addInitScript((k) => {
        const clock = { now: () => Date.now(), setTimeout: (f, ms) => setTimeout(f, ms) };
        const hexOf = (b) => Array.from(b, (x) => (x < 16 ? '0' : '') + x.toString(16)).join('');
        window.__fake = window.FakeCompanion.create({ clock, nodeKey: k.node, selfKey: k.pubkey, selfName: k.name,
          signer: (m) => window.__fakeSign(hexOf(m)) });
        window.__rec = {};
        const apis = window.FakeCompanion.browserApis(window.__fake, { errors: [], rec: window.__rec });
        for (const key of ['bluetooth', 'serial']) {
          try { delete navigator[key]; } catch (_) {}
          Object.defineProperty(Navigator.prototype, key, { get: () => (key === 'serial' ? apis.serial : undefined), configurable: true });
        }
      }, { node: REPEATER, pubkey: c.pk, name: c.name });
      const page = await ctx.newPage();
      page.setDefaultTimeout(20000);
      page.on('pageerror', (e) => pageErrors.push(c.name + ': ' + e.message));
      const statuses = [];
      page.on('response', (r) => { if (new URL(r.url()).pathname.startsWith('/api/account/login/')) statuses.push(new URL(r.url()).pathname + ' ' + r.status()); });
      await page.goto(base + '/#/account', { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('[data-testid="account-sign-usb"]');
      return { ctx, page, statuses };
    };
    const getAccount = (page) => page.evaluate(async () => (await fetch('/api/account', { credentials: 'same-origin' })).status);
    const signedBytes = (page) => page.evaluate(() => window.__fake.state.signed.map((m) => Array.from(m)));

    await step('375x560: a companion on an account signs the real challenge over USB and is signed in', async () => {
      const { ctx, page, statuses } = await newCtx(owner);
      assert.strictEqual(await getAccount(page), 401, 'signed out before the tap');
      await tapWhenSettled(page, '[data-testid="account-sign-usb"]');
      await page.waitForSelector('[data-testid="account-confirm"]', { timeout: 30000 });
      assert.deepStrictEqual(statuses, ['/api/account/login/challenge 200', '/api/account/login/signed 200']);
      const signed = await signedBytes(page);
      assert.strictEqual(signed.length, 1, 'one message signed');
      const challenge = Buffer.from(signed[0]).toString('ascii');
      assert.ok(challenge.startsWith('CoreScope-login-v1\nlocalhost:' + port + '\n'), 'the challenge: ' + JSON.stringify(challenge));
      const conf = await page.locator('[data-testid="account-confirm"]').textContent();
      assert.ok(conf.includes('Signed in as ' + owner.name) && conf.includes(owner.pk.slice(0, 8)) && !conf.includes(owner.pk), 'the confirm card: ' + conf);
      await tapWhenSettled(page, '[data-testid="account-this-is-me"]');
      await page.waitForSelector('[data-testid="account-signed-in"]');
      assert.strictEqual(await getAccount(page), 200, 'GET /api/account after the sign-in');
      assert.strictEqual(counts(), countsBefore, 'the sign-in wrote no account rows');
      // #1170 R3: seedAccount leaves the companion's own last sign-in unset,
      // as for a companion added without signing in. The one signin-touch
      // names it, the ingestor moves it, and its row says so.
      await waitFor('the companion\'s sign-in touch applied', () =>
        sql(`SELECT COALESCE(last_login_at, 0) FROM account_identities WHERE pubkey = '${owner.pk}'`) !== '0', 30000);
      // #1762: the companions sit in the Sign-in row; its link opens it.
      await page.goto(base + '/#/account?tab=signin', { waitUntil: 'domcontentloaded' });
      await page.reload({ waitUntil: 'domcontentloaded' });
      const row = page.locator('[data-testid="account-companion"]').first();
      await row.waitFor();
      const text = await row.textContent();
      assert.ok(text.includes('Last sign-in') && !text.includes('Not used to sign in yet'), 'the companion row: ' + text);
      await ctx.close();
    });

    await step('375x560: a heard companion on no account gets the not-accepted text and no session', async () => {
      const { ctx, page, statuses } = await newCtx(unlinked);
      await tapWhenSettled(page, '[data-testid="account-sign-usb"]');
      await page.waitForFunction(() => /Prove it once with the code in the name/.test((document.querySelector('[data-testid="account-device-status"]') || {}).textContent || ''), null, { timeout: 30000 });
      assert.deepStrictEqual(statuses, ['/api/account/login/challenge 200', '/api/account/login/signed 401']);
      assert.strictEqual((await signedBytes(page)).length, 1, 'the companion did sign: the refusal is the account');
      assert.strictEqual(await page.locator('[data-testid="account-confirm"]').count(), 0, 'no confirm card');
      assert.strictEqual(await getAccount(page), 401, 'no session');
      assert.strictEqual(counts(), countsBefore, 'a refused sign-in wrote no account rows');
      await ctx.close();
    });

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
