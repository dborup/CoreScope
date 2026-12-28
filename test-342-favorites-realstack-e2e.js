#!/usr/bin/env node
/* E2E (#342 M2 review F1): no favorite is lost when the switch is turned
 * off while another device starred a node this page has not read yet.
 * Nothing is routed or mocked: the real server and ingestor on a copy of
 * the E2E fixture (as test-1018-m2d-clear-only-e2e.js), two browsers signed
 * in to one account with the companion signature.
 *
 *   1. browser A (375x560 touch, light, real taps) turns "Keep my favorites
 *      on my account" on, stars node 1 on Nodes and opens the account page;
 *   2. browser B (1280x800, dark) signs in to the same account, shows
 *      node 1 starred and stars node 2: the ingestor applies it;
 *   3. A, which has not read the account since, turns the switch off: its
 *      question still names 1 favorite, but once the ingestor applied it A
 *      keeps both node 1 and node 2 as its own stars, the account's rows
 *      are gone, and A's Nodes page shows both starred;
 *   4. no uncaught page errors.
 *
 * Env: CORESCOPE_SERVER_BIN, CORESCOPE_INGESTOR_BIN, FIXTURE_DB, PUBLIC_DIR,
 * CHROMIUM_PATH, CHROMIUM_REQUIRE=1, E2E_PORT_FROM (first port tried).
 */
'use strict';

const assert = require('assert');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { chromium } = require('playwright');
require('./tests/e2e-offsite-stub').installOffsiteStub(); // map tiles never come from the internet (#1575)
const { startFakeBroker, portFrom, createProcesses, waitFor } = require('./tests/e2e-real-stack');
const { COMPANION_SIGNIN, seedAccount, signInSigned } = require('./tests/e2e-account-signin');
const { tapWhenSettled } = require('./tests/e2e-tap');

const ROOT = __dirname;
const SERVER_BIN = path.resolve(process.env.CORESCOPE_SERVER_BIN || path.join(ROOT, 'corescope-server'));
const INGESTOR_BIN = path.resolve(process.env.CORESCOPE_INGESTOR_BIN || path.join(ROOT, 'corescope-ingestor'));
const FIXTURE_DB = path.resolve(process.env.FIXTURE_DB || path.join(ROOT, 'test-fixtures', 'e2e-fixture.db'));
const PUBLIC_DIR = path.resolve(process.env.PUBLIC_DIR || path.join(ROOT, 'public'));
const API_KEY = 'e2e-342-realstack-admin-key-0123456789';
const NAME = 'test-342-favorites-realstack-e2e.js';

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + '\n    ' + ((e && e.stack) || e)); }
}

function companion() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const raw = publicKey.export({ format: 'jwk' }).x;
  return { pk: Buffer.from(raw, 'base64url').toString('hex'), privateKey };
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'corescope-342-fav-e2e-'));
  const procs = createProcesses(dir);
  const broker = await startFakeBroker();
  const port = await portFrom(Number(process.env.E2E_PORT_FROM) || 13990);
  const base = 'http://localhost:' + port; // a Secure session cookie needs a secure context
  const db = path.join(dir, 'meshcore.db');
  fs.copyFileSync(FIXTURE_DB, db);
  const me = companion();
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
    sql(`INSERT INTO nodes (public_key, name, role, last_seen, first_seen, advert_count) VALUES ('${me.pk}', 'E2E Companion 342', 'companion', '${now}', '${now}', 1)`);
    const aid = seedAccount(sql, me.pk); // #1170 M2: a signature signs in, never creates an account
    const server = procs.start('server', SERVER_BIN, ['-port', String(port), '-db', db, '-public', PUBLIC_DIR, '-config-dir', serverDir]);
    await waitFor('server health', async () => {
      if (server.exitCode !== null) throw new Error('server exited: see ' + server.logFile);
      return (await fetch(base + '/api/healthz')).ok;
    }, 60000);
    await waitFor('accounts available (session key)', async () => (await (await fetch(base + '/api/account/config')).json()).available, 30000);
    const listed = await (await fetch(base + '/api/nodes?limit=3&sortBy=lastSeen')).json();
    const [K1, K2] = (listed.nodes || listed).filter((n) => n.public_key !== me.pk).slice(0, 2).map((n) => n.public_key);
    assert.ok(K1 && K2, 'the fixture lists fewer than 2 nodes');
    console.log(`\n=== ${NAME} against ${base} ===\n`);

    const rows = () => sql(`SELECT pubkey FROM account_favorites WHERE account_id = '${aid}' ORDER BY pubkey`).split('\n').filter(Boolean);
    const switchOn = () => sql(`SELECT sync_favorites FROM accounts WHERE account_id = '${aid}'`) === '1';
    const open = async (vp, touch, theme) => {
      const ctx = await browser.newContext({ viewport: vp, hasTouch: touch, isMobile: touch });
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
      const page = await ctx.newPage();
      page.setDefaultTimeout(20000);
      page.on('pageerror', (e) => pageErrors.push(theme + ': ' + e.message));
      const api = (method, p, body) => page.evaluate(async ([m, u, b]) => {
        const r = await fetch('/api' + u, { method: m, credentials: 'same-origin', headers: b ? { 'Content-Type': 'application/json' } : {}, body: b ? JSON.stringify(b) : undefined });
        return { status: r.status, body: await r.json().catch(() => null) };
      }, [method, p, body]);
      await page.goto(base + '/#/home', { waitUntil: 'domcontentloaded' });
      await signInSigned(api, me);
      // boot() reads the account once per page load: load it signed in.
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => window.MyNodes && window.MyNodes.signedIn());
      const press = (sel) => (touch ? tapWhenSettled(page, sel, { minHeight: 1 }) : page.click(sel));
      const star = (k) => `#nodesBody .fav-star[data-fav="${k}"]`;
      const pressed = (k, v) => page.waitForFunction(([key, want]) =>
        document.querySelector(`#nodesBody .fav-star[data-fav="${key}"]`)?.getAttribute('aria-pressed') === want, [k, v]);
      const nodes = async () => {
        await page.goto(base + '/#/nodes', { waitUntil: 'domcontentloaded' });
        for (const k of [K1, K2]) await page.waitForSelector(star(k), { state: 'attached' });
      };
      // The page's next read of the account (GET /api/account).
      const accountRead = () => page.waitForResponse((res) => res.request().method() === 'GET' && new URL(res.url()).pathname === '/api/account');
      return { ctx, page, press, star, pressed, nodes, accountRead };
    };

    const A = await open({ width: 375, height: 560 }, true, 'light');
    await step('browser A (375x560, taps) turns the switch on, stars node 1 and opens the account page', async () => {
      await A.page.goto(base + '/#/account?tab=favorites', { waitUntil: 'domcontentloaded' }); // #1762: the Favorites row
      await A.page.waitForSelector('[data-testid="account-favorites"]');
      await A.press('[data-testid="account-sync-favorites-label"]');
      await A.press('[data-testid="account-confirm-yes"]');
      await A.page.waitForFunction(() => /^On\./.test(document.querySelector('#acctFavStatus')?.textContent || ''));
      assert.ok(switchOn(), 'the ingestor did not turn it on');
      await A.nodes();
      // A reads the account once when its star is confirmed and once when
      // the account page opens. Both must be over before B stars node 2,
      // or a slow A learns of it here.
      const confirmed = A.accountRead();
      await A.press(A.star(K1));
      await A.pressed(K1, 'true');
      await waitFor('node 1 on the account', () => rows().includes(K1));
      await confirmed;
      const opened = A.accountRead();
      await A.page.goto(base + '/#/account?tab=favorites', { waitUntil: 'domcontentloaded' }); // #1762: the Favorites row
      await opened;
      await A.page.waitForFunction(() => /^1 \//.test(document.querySelector('[data-testid="account-fav-count"]')?.textContent || ''));
    });

    const B = await open({ width: 1280, height: 800 }, false, 'dark');
    await step('browser B (1280x800) shows node 1 starred and stars node 2; the ingestor applies it', async () => {
      await B.nodes();
      await B.pressed(K1, 'true');
      await B.press(B.star(K2));
      await B.pressed(K2, 'true');
      await waitFor('node 2 on the account', () => rows().includes(K2));
      assert.deepStrictEqual(rows(), [K1, K2].sort());
    });

    await step('A turns it off without reading the account again: it keeps node 1 and node 2, the rows are gone', async () => {
      await A.press('[data-testid="account-sync-favorites-label"]');
      await A.page.waitForSelector('[data-testid="account-confirm-yes"]');
      const q = await A.page.textContent('#acctConfirmQ');
      assert.ok(/Its 1 favorite is deleted/.test(q), 'A read the account again: ' + q);
      await A.press('[data-testid="account-confirm-yes"]');
      await A.page.waitForFunction(() => /^Off\./.test(document.querySelector('#acctFavStatus')?.textContent || ''));
      const off = await A.page.textContent('#acctFavStatus');
      assert.ok(/keeps your 2 favorites/.test(off), 'status: ' + off);
      const own = await A.page.evaluate(() => JSON.parse(localStorage.getItem('meshcore-favorites') || '[]'));
      assert.deepStrictEqual(own.slice().sort(), [K1, K2].sort(), 'A\'s own stars');
      assert.ok(!switchOn(), 'still on');
      assert.deepStrictEqual(rows(), []);
      await A.nodes();
      await A.pressed(K1, 'true');
      await A.pressed(K2, 'true');
      const w = await A.page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      assert.ok(w <= 1, 'scrolls sideways by ' + w + ' px');
    });

    await A.ctx.close();
    await B.ctx.close();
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
