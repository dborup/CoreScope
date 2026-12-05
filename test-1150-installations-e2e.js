#!/usr/bin/env node
/* E2E (#1150): the 13 grouped installations and the note under Other, with
 * the real binaries at 375x560 with real taps.
 *
 * Starts its own ingestor and server (both built from this repo) against a
 * temp copy of the E2E fixture database with accounts, antenna claims and
 * station details on, plus a minimal MQTT broker (tests/e2e-real-stack.js).
 * The ingestor's start-up migration (#1150) runs on that copy. One seeded
 * companion (a test key) and one seeded repeater with a position. The owner:
 *
 *   1. signs in with a signed challenge and links the repeater with the
 *      one-click admin login (tests/fake-companion.js), as in
 *      test-1018-m2d-station-e2e.js;
 *   2. opens the owner form: the Installation select has "Not given" and
 *      5 groups with 13 options, and the note field is hidden;
 *   3. chooses Attic and taps Save: the Station block shows
 *      "Attic / under the roof";
 *   4. chooses Other: the note field appears; types a note and taps Save:
 *      the Station block shows "Other: <note>" (auto-approved like the
 *      hardware model); switching away hides the note again;
 *   5. a signed-out visitor sees "Other: <note>" on the node page;
 *   6. every control of the owner section is at least 44 px high, nothing
 *      scrolls sideways, and there is no uncaught page error.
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
const { tapWhenSettled, waitForArrivalScroll } = require('./tests/e2e-tap');

const ROOT = __dirname;
const SERVER_BIN = path.resolve(process.env.CORESCOPE_SERVER_BIN || path.join(ROOT, 'corescope-server'));
const INGESTOR_BIN = path.resolve(process.env.CORESCOPE_INGESTOR_BIN || path.join(ROOT, 'corescope-ingestor'));
const FIXTURE_DB = path.resolve(process.env.FIXTURE_DB || path.join(ROOT, 'test-fixtures', 'e2e-fixture.db'));
const PUBLIC_DIR = path.resolve(process.env.PUBLIC_DIR || path.join(ROOT, 'public'));
const SHOT_DIR = process.env.SCREENSHOT_DIR || '';
const API_KEY = 'e2e-1150-installations-admin-key-0123';
const PW = 'Hill-top-91';
const NOTE = 'Grain silo (2)';
const FAKE_SRC = fs.readFileSync(path.join(ROOT, 'tests', 'fake-companion.js'), 'utf8');
const NAME = 'test-1150-installations-e2e.js';
const REP = '5e' + '3c'.repeat(31);
const REP_NAME = 'E2E 1150 Silo';
const GROUPS = ['Outdoor on a building', 'Indoor', 'High places', 'Mobile', 'Other'];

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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'corescope-1150-e2e-'));
  const procs = createProcesses(dir);
  const broker = await startFakeBroker();
  const port = await portFrom(13750);
  const base = 'http://localhost:' + port;
  const db = path.join(dir, 'meshcore.db');
  fs.copyFileSync(FIXTURE_DB, db);
  const me = companion();
  const cfg = { apiKey: API_KEY, accounts: { enabled: true }, antennaClaims: { enabled: true, detailsEnabled: true } };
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

    await step('the ingestor migrated the claims table: 13 values in the CHECK, installation_note added', async () => {
      const ddl = sql(`SELECT sql FROM sqlite_master WHERE name = 'node_antenna_claims'`);
      assert.ok(ddl.includes(`installation IN ('roof','chimney','wall','balcony','attic','window','indoor','mast','tower','tree','vehicle','portable','other')`), ddl);
      assert.ok(/installation_note TEXT NULL CHECK/.test(ddl), ddl);
      assert.strictEqual(sql(`SELECT COUNT(*) FROM _migrations WHERE name = 'antenna_claim_installations_v1'`), '1');
    });

    const now = new Date().toISOString();
    sql(`INSERT INTO nodes (public_key, name, role, last_seen, first_seen, advert_count) VALUES ('${me.pk}', 'E2E Companion 1150', 'companion', '${now}', '${now}', 1)`);
    sql(`INSERT INTO nodes (public_key, name, role, lat, lon, last_seen, first_seen, advert_count) VALUES ('${REP}', '${REP_NAME}', 'repeater', 55.71, 12.51, '${now}', '${now}', 1)`);
    const server = procs.start('server', SERVER_BIN, ['-port', String(port), '-db', db, '-public', PUBLIC_DIR, '-config-dir', serverDir]);
    await waitFor('server health', async () => {
      if (server.exitCode !== null) throw new Error('server exited: see ' + server.logFile);
      return (await fetch(base + '/api/healthz')).ok;
    }, 60000);
    await waitFor('accounts available (session key)', async () => (await (await fetch(base + '/api/account/config')).json()).available, 30000);
    console.log(`\n=== ${NAME} against ${base} ===\n`);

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
    await ctx.addInitScript({ content: FAKE_SRC });
    await ctx.addInitScript((c) => {
      const clock = { now: () => Date.now(), setTimeout: (f, ms) => setTimeout(f, ms) };
      window.__fake = window.FakeCompanion.create({ clock, nodeKey: c.node, adminPassword: c.pw });
      const apis = window.FakeCompanion.browserApis(window.__fake, { errors: [], onPicker: () => {} });
      for (const k of ['bluetooth', 'serial']) {
        try { delete navigator[k]; } catch (_) {}
        Object.defineProperty(Navigator.prototype, k, { get: () => apis[k], configurable: true });
      }
    }, { node: REP, pw: PW });
    const page = await ctx.newPage();
    page.setDefaultTimeout(20000);
    page.on('pageerror', (e) => pageErrors.push(e.message));
    const tap = (sel) => tapWhenSettled(page, sel);
    const api = (method, p, body) => page.evaluate(async ([m, u, b]) => {
      const r = await fetch('/api' + u, { method: m, credentials: 'same-origin', headers: b ? { 'Content-Type': 'application/json' } : {}, body: b ? JSON.stringify(b) : undefined });
      return { status: r.status, body: await r.json().catch(() => null) };
    }, [method, p, body]);
    const shot = async (n) => { if (SHOT_DIR) { await page.waitForTimeout(300); await page.screenshot({ path: path.join(SHOT_DIR, n + '.png') }); } };
    const OWNER = '#node-antenna';
    const SELECT = OWNER + ' [data-testid="ac-installation"]';
    const NOTE_IN = OWNER + ' [data-testid="ac-installation-note"]';
    // choose taps the native select (as a finger opens it) and picks v.
    const choose = async (v) => { await tap(SELECT); await page.selectOption(SELECT, v); };
    // save taps Save and waits for the owner's "Saved." line; it returns the
    // details part of the one station POST.
    const save = async () => {
      const posts = [];
      const onReq = (r) => { if (r.method() === 'POST' && r.url().endsWith('/station')) posts.push(r.postData() || ''); };
      page.on('request', onReq);
      try {
        await tap(OWNER + ' [data-testid="ac-submit"]');
        await page.waitForFunction((sel) => {
          const s = document.querySelector(sel + ' [data-testid="ac-form-status"]');
          return s && /^Saved\./.test(s.textContent);
        }, OWNER, { timeout: 30000 });
      } finally { page.off('request', onReq); }
      assert.strictEqual(posts.length, 1, 'station POSTs: ' + posts.length);
      return JSON.parse(posts[0]).details;
    };
    const stationText = async () => {
      await page.waitForSelector(OWNER + ' [data-testid="ac-station"]:not([hidden])');
      return page.locator(OWNER + ' [data-testid="ac-station"]').textContent();
    };
    // openForm reopens the node page's owner form with details on Set.
    const openForm = async () => {
      await page.goto(base + '/#/nodes/' + REP + '?section=node-antenna', { waitUntil: 'domcontentloaded' });
      await page.waitForSelector(OWNER + ' [data-testid="acst-owner-hint"]');
      // The deep link scrolls the page to the section on its own, 300 ms
      // after it renders; a tap aimed before that scroll lands on the wrong
      // element. Tap once the page is still (tests/e2e-tap.js).
      await waitForArrivalScroll(page);
      await tap(OWNER + ' label:has([data-testid="ac-details-set"])');
      await page.waitForSelector(SELECT + ':visible');
    };

    await step('sign in with the companion and link the repeater with the one-click admin login', async () => {
      await page.goto(base + '/#/home', { waitUntil: 'domcontentloaded' });
      const ch = await api('POST', '/account/login/challenge', { pubkey: me.pk });
      assert.strictEqual(ch.status, 200, JSON.stringify(ch));
      const sig = crypto.sign(null, Buffer.from(ch.body.challenge), me.privateKey).toString('hex');
      const signed = await api('POST', '/account/login/signed', { challengeId: ch.body.challengeId, signature: sig });
      assert.strictEqual(signed.status, 202, JSON.stringify(signed));
      await waitFor('the sign-in proven', async () => (await api('GET', '/account/login/' + signed.body.requestId)).body.status === 'proven');
      const sess = await api('POST', '/account/session', { requestId: signed.body.requestId, redeemSecret: signed.body.redeemSecret });
      assert.strictEqual(sess.status, 200, JSON.stringify(sess));
      const add = await api('POST', '/account/my-nodes', { op: 'add', nodes: [{ pubkey: REP, name: REP_NAME }] });
      assert.strictEqual(add.status, 202, JSON.stringify(add));
      await waitFor('My nodes saved', async () => (await api('GET', '/account/requests/' + add.body.requestId)).body.status === 'done');
      await page.goto(base + '/#/account?tab=links', { waitUntil: 'domcontentloaded' });
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.waitForSelector('[data-testid="account-oneclick"]');
      await page.selectOption('[data-testid="account-oneclick-node"]', REP);
      const pw = '[data-testid="account-oneclick-password"]';
      await tap(pw);
      await page.fill(pw, PW);
      await tap('[data-testid="account-oneclick-start-serial"]');
      await page.waitForSelector('[data-testid="account-oneclick-done"]', { timeout: 60000 });
      await tap('[data-testid="account-oneclick-done"]');
      await page.waitForSelector(`[data-testid="account-owner-card"][data-pubkey="${REP}"] [data-testid="account-edit-station"]`);
      await tap(`[data-testid="account-owner-card"][data-pubkey="${REP}"] [data-testid="account-edit-station"]`);
      await page.waitForSelector(OWNER + ' [data-testid="acst-owner-hint"]');
      // The deep link scrolls the page to the section on its own, 300 ms
      // after it renders; a tap aimed before that scroll lands on the wrong
      // element. Tap once the page is still (tests/e2e-tap.js).
      await waitForArrivalScroll(page);
    });

    await step('the Installation select: Not given, then 5 groups with 13 options; the note is hidden', async () => {
      await tap(OWNER + ' label:has([data-testid="ac-details-set"])');
      await page.waitForSelector(SELECT + ':visible');
      const shape = await page.evaluate((sel) => {
        const s = document.querySelector(sel);
        return {
          first: [s.options[0].value, s.options[0].textContent, s.options[0].parentElement === s],
          groups: [...s.querySelectorAll('optgroup')].map((g) => [g.label, [...g.querySelectorAll('option')].map((o) => o.value)]),
          count: s.options.length,
        };
      }, SELECT);
      assert.deepStrictEqual(shape.first, ['', 'Not given', true]);
      assert.deepStrictEqual(shape.groups.map((g) => g[0]), GROUPS);
      assert.deepStrictEqual(shape.groups.flatMap((g) => g[1]),
        ['roof', 'chimney', 'wall', 'balcony', 'attic', 'window', 'indoor', 'mast', 'tower', 'tree', 'vehicle', 'portable', 'other']);
      assert.strictEqual(shape.count, 14);
      assert.strictEqual(await page.isVisible(NOTE_IN), false, 'the note shows before Other');
    });

    await step('choose Attic and Save: the Station block shows "Attic / under the roof"', async () => {
      await choose('attic');
      assert.strictEqual(await page.isVisible(NOTE_IN), false, 'the note shows under Attic');
      await shot('1150-1-attic-form');
      const det = await save();
      assert.deepStrictEqual(det, { installation: 'attic' });
      const block = await stationText();
      assert.ok(/Installation\s*Attic \/ under the roof/.test(block), block);
      const st = await api('GET', '/nodes/' + REP + '/station');
      assert.strictEqual(st.body.details.installation, 'attic', JSON.stringify(st.body));
      await shot('1150-2-attic-saved');
    });

    await step('choose Other, type a note and Save: the Station block shows "Other: <note>"', async () => {
      await openForm();
      assert.strictEqual(await page.inputValue(SELECT), 'attic', 'the form is not pre-filled with Attic');
      await choose('other');
      await page.waitForSelector(NOTE_IN + ':visible');
      await tap(NOTE_IN);
      await page.fill(NOTE_IN, NOTE);
      await shot('1150-3-other-form');
      const det = await save();
      assert.deepStrictEqual(det, { installation: 'other', installationNote: NOTE });
      const block = await stationText();
      assert.ok(block.includes('Other: ' + NOTE), block);
      const st = await api('GET', '/nodes/' + REP + '/station');
      assert.strictEqual(st.body.details.installationNote, NOTE, JSON.stringify(st.body));
      // Auto-approved like the hardware model: nothing waits for review.
      const q = await fetch(base + '/api/admin/antenna-claims?status=proven', { headers: { 'X-API-Key': API_KEY } }).then((r) => r.json());
      assert.ok(!q.claims.some((c) => c.pubkey === REP), 'a claim waits for review: ' + JSON.stringify(q.claims));
      await shot('1150-4-other-saved');
    });

    await step('the form pre-fills Other and its note; another installation hides the note and drops it', async () => {
      await openForm();
      assert.strictEqual(await page.inputValue(SELECT), 'other');
      await page.waitForSelector(NOTE_IN + ':visible');
      assert.strictEqual(await page.inputValue(NOTE_IN), NOTE);
      await choose('tower');
      await page.waitForSelector(NOTE_IN, { state: 'hidden' });
    });

    await step('controls are at least 44 px, the select fits, nothing scrolls sideways', async () => {
      await choose('other');
      await page.waitForSelector(NOTE_IN + ':visible');
      const small = await page.evaluate((sel) => [...document.querySelectorAll(sel + ' button, ' + sel + ' select, ' + sel + ' input, ' + sel + ' summary')]
        .map((b) => (b.type === 'radio' || b.type === 'checkbox' ? b.closest('label') || b : b))
        .filter((b) => b.offsetParent && b.getBoundingClientRect().height < 44)
        .map((b) => (b.getAttribute('data-testid') || b.textContent || b.tagName).trim().slice(0, 40)), OWNER);
      assert.deepStrictEqual(small, [], 'under 44 px: ' + small.join(', '));
      const fit = await page.evaluate(([s, n]) => [s, n].map((q) => document.querySelector(q).getBoundingClientRect().right), [SELECT, NOTE_IN]);
      assert.ok(fit.every((r) => r <= 375), 'past the screen edge: ' + fit);
      const w = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      assert.ok(w <= 1, 'scrolls sideways by ' + w + ' px');
    });

    await step('a signed-out visitor sees "Other: <note>" on the node page', async () => {
      const anon = await browser.newContext({ viewport: { width: 375, height: 560 }, hasTouch: true, isMobile: true });
      const p2 = await anon.newPage();
      p2.on('pageerror', (e) => pageErrors.push('visitor: ' + e.message));
      await p2.goto(base + '/#/nodes/' + REP, { waitUntil: 'domcontentloaded' });
      await p2.waitForSelector('#node-antenna [data-testid="ac-station"]:not([hidden])', { timeout: 20000 });
      const block = await p2.locator('#node-antenna [data-testid="ac-station"]').textContent();
      assert.ok(block.includes('Other: ' + NOTE), block);
      assert.strictEqual(await p2.locator('[data-testid="acst-owner-hint"]').count(), 0, 'a visitor gets the owner form');
      await anon.close();
    });

    await ctx.close();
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
