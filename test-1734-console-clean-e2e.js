/**
 * #1734 — ordinary pages: no expected answer shows as a console error.
 *
 * The walk through every page (#1726) found two on a site with owner
 * accounts and antenna claims on and the terrain profile off:
 *   1. GET /api/account answered 401 for every signed-out visitor;
 *   2. GET /api/nodes/{pk}/antenna answered 503 on every repeater's page.
 * Now GET /api/account/config says whether a session cookie came with it
 * (sessionCookie) and the page's own account read sends
 * X-Account-Optional: 1 (a stale cookie: 200 {"signedIn":false}); GET
 * /api/antenna-claims/config says whether /antenna answers
 * (antennaHeights).
 *
 * The real stack (server + ingestor, a fake MQTT broker), accounts and
 * antenna claims on, the terrain profile off. At 1280x800 and 375x560:
 *   - signed out: Home and a repeater's node page, no console error, no
 *     /api answer >= 400, no GET /api/account and no /antenna asked;
 *   - a stale session cookie: one GET /api/account, 200 "not signed in",
 *     the cookie cleared, the console clean;
 *   - signed in (companion signature): the account is read (200) and
 *     shown as signed in, the console clean;
 *   - signed out in a second tab: the first tab's next read is "not
 *     signed in" (200) and signs it out; after a reload it asks nothing.
 * #1745: the node page's clock-skew read asks with optional=1 and gets
 * 200 {"noData":true} for this repeater without clock data (other callers
 * keep the 404); no failing answer is left out of the clean check.
 * It prints the account and antenna requests per page (the PR's counts).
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
require('./tests/e2e-offsite-stub').installOffsiteStub(); // map tiles never come from the internet (#1575)
const { startFakeBroker, portFrom, createProcesses, waitFor } = require('./tests/e2e-real-stack');
const { COMPANION_SIGNIN, seedAccount, signInSigned } = require('./tests/e2e-account-signin');

const ROOT = __dirname;
const SERVER_BIN = path.resolve(process.env.CORESCOPE_SERVER_BIN || path.join(ROOT, 'corescope-server'));
const INGESTOR_BIN = path.resolve(process.env.CORESCOPE_INGESTOR_BIN || path.join(ROOT, 'corescope-ingestor'));
const FIXTURE_DB = path.resolve(process.env.FIXTURE_DB || path.join(ROOT, 'test-fixtures', 'e2e-fixture.db'));
const PUBLIC_DIR = path.resolve(process.env.PUBLIC_DIR || path.join(ROOT, 'public'));
const NAME = 'test-1734-console-clean-e2e.js';
const API_KEY = 'e2e-1734-console-clean-admin-key-0123456789';
const COOKIE = '__Host-mv_session';
const REP = { pk: '5f' + '73'.repeat(31), name: 'P1734 Repeater', lat: 55.741, lon: 12.541 };
const SIZES = [
  { label: 'desktop 1280x800', viewport: { width: 1280, height: 800 } },
  { label: 'phone 375x560', viewport: { width: 375, height: 560 }, phone: true },
];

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

// watch records a page's console errors, its /api requests and every /api
// answer of 400 or more.
function watch(page) {
  const w = { errors: [], requests: [], bad: [] };
  page.on('console', (m) => { if (m.type() === 'error') w.errors.push(m.text()); });
  page.on('pageerror', (e) => w.errors.push('pageerror: ' + e.message));
  page.on('request', (r) => {
    const u = new URL(r.url());
    if (u.pathname.startsWith('/api/')) w.requests.push(r.method() + ' ' + u.pathname);
  });
  page.on('response', (r) => {
    const u = new URL(r.url());
    if (u.pathname.startsWith('/api/') && r.status() >= 400) w.bad.push(r.status() + ' ' + r.request().method() + ' ' + u.pathname);
  });
  w.mark = () => w.requests.length;
  w.since = (m) => w.requests.slice(m);
  return w;
}

const isAccountRead = (r) => r === 'GET /api/account';
const isAntenna = (r) => /^GET \/api\/nodes\/[0-9a-f]{64}\/antenna$/.test(r);

const isClockSkew = (r) => /^GET \/api\/nodes\/[0-9a-f]{64}\/clock-skew$/.test(r);

// #1745: no failing answer is left out any more; the node page's
// clock-skew read (404 for a node without clock data) asks with
// optional=1 and gets 200 {"noData":true}.
function clean(w, what) {
  assert.deepStrictEqual(w.bad, [], what + ': /api answers >= 400');
  assert.deepStrictEqual(w.errors, [], what + ': console errors');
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'corescope-1734-e2e-'));
  const procs = createProcesses(dir);
  const broker = await startFakeBroker();
  const port = await portFrom(17734);
  const base = 'http://localhost:' + port;
  const db = path.join(dir, 'meshcore.db');
  fs.copyFileSync(FIXTURE_DB, db);
  const me = companion();
  const cfg = {
    apiKey: API_KEY,
    accounts: { enabled: true, companionSignIn: COMPANION_SIGNIN },
    antennaClaims: { enabled: true, detailsEnabled: true },
    branding: { publicBaseUrl: base } // #1172: signature sign-in needs it
  };
  const serverDir = path.join(dir, 'server');
  fs.mkdirSync(serverDir);
  fs.writeFileSync(path.join(serverDir, 'config.json'), JSON.stringify(cfg));
  const ingestorConfig = path.join(dir, 'ingestor.json');
  fs.writeFileSync(ingestorConfig, JSON.stringify(Object.assign({ dbPath: db,
    mqttSources: [{ name: 'e2e', broker: 'mqtt://127.0.0.1:' + broker.port, topics: ['meshcore/#'], connectTimeoutSec: 5 }] }, cfg)));
  const sql = (s) => execFileSync('sqlite3', ['-cmd', '.timeout 5000', db, s], { encoding: 'utf8' }).trim();
  const counts = [];

  try {
    const ingestor = procs.start('ingestor', INGESTOR_BIN, ['-config', ingestorConfig]);
    await waitFor('ingestor MQTT subscription', () => {
      if (ingestor.exitCode !== null) throw new Error('ingestor exited: see ' + ingestor.logFile);
      return procs.logHas(ingestor, /MQTT \[e2e\] subscribed/);
    }, 60000);
    const iso = new Date().toISOString();
    sql(`INSERT INTO nodes (public_key, name, role, last_seen, first_seen, advert_count) VALUES ('${me.pk}', 'E2E 1734 owner', 'companion', '${iso}', '${iso}', 1)`);
    seedAccount(sql, me.pk);
    sql(`INSERT INTO nodes (public_key, name, role, lat, lon, last_seen, first_seen, advert_count) VALUES ('${REP.pk}', '${REP.name}', 'repeater', ${REP.lat}, ${REP.lon}, '${iso}', '${iso}', 1)`);

    const server = procs.start('server', SERVER_BIN, ['-port', String(port), '-db', db, '-public', PUBLIC_DIR, '-config-dir', serverDir]);
    await waitFor('server health', async () => {
      if (server.exitCode !== null) throw new Error('server exited: see ' + server.logFile);
      return (await fetch(base + '/api/healthz')).ok;
    }, 60000);
    await waitFor('accounts available (session key)', async () => (await (await fetch(base + '/api/account/config')).json()).available, 30000);
    console.log(`\n=== ${NAME} against ${base} ===\n`);

    await step('API: the terrain profile is off here, /antenna answers 503, and both configs say what the page needs', async () => {
      assert.strictEqual((await fetch(base + '/api/nodes/' + REP.pk + '/antenna')).status, 503);
      assert.strictEqual((await fetch(base + '/api/account')).status, 401, 'other callers keep the 401');
      // #1745: other callers keep the clock-skew 404; the page's opt-in is 200.
      const skewUrl = base + '/api/nodes/' + REP.pk + '/clock-skew';
      assert.strictEqual((await fetch(skewUrl)).status, 404, 'other callers keep the clock-skew 404');
      const opt = await fetch(skewUrl + '?optional=1');
      assert.strictEqual(opt.status, 200);
      assert.deepStrictEqual(await opt.json(), { noData: true });
      const ac = await (await fetch(base + '/api/account/config')).json();
      assert.strictEqual(ac.enabled, true);
      assert.strictEqual(ac.sessionCookie, false);
      const cc = await (await fetch(base + '/api/antenna-claims/config')).json();
      assert.strictEqual(cc.enabled, true);
      assert.strictEqual(cc.antennaHeights, false);
    });

    for (const size of SIZES) {
      const newPage = async (ctx) => {
        const page = await (ctx || await browser.newContext({ viewport: size.viewport, hasTouch: !!size.phone, isMobile: !!size.phone })).newPage();
        page.setDefaultTimeout(20000);
        return page;
      };
      const booted = (page) => page.waitForFunction(() => window.Account && window.Account.booted && window.Account.booted());
      // The node page has drawn its owner section (claims on), which reads
      // /antenna-claims/config, /station and (before #1734) /antenna.
      const nodeSettled = async (page) => {
        await page.waitForSelector('#node-antenna[data-testid="antenna-claim"]:not([hidden])');
        await page.waitForTimeout(800);
      };
      const home = async (page) => { await page.goto(base + '/#/home', { waitUntil: 'domcontentloaded' }); await booted(page); await page.waitForTimeout(800); };
      const nodePage = async (page) => { await page.goto(base + '/#/nodes/' + REP.pk, { waitUntil: 'domcontentloaded' }); await booted(page); await nodeSettled(page); };

      await step(size.label + ': signed out, Home and a repeater\'s page: no console error, no GET /api/account, no /antenna', async () => {
        const page = await newPage();
        const w = watch(page);
        try {
          await home(page);
          const onHome = w.since(0);
          const m = w.mark();
          const skewAnswer = page.waitForResponse((r) => isClockSkew('GET ' + new URL(r.url()).pathname));
          await nodePage(page);
          const sr = await skewAnswer;
          const onNode = w.since(m);
          // #1745: one clock-skew read, as before, now 200 "no data".
          assert.strictEqual(new URL(sr.url()).search, '?optional=1');
          assert.strictEqual(sr.status(), 200);
          assert.deepStrictEqual(await sr.json(), { noData: true });
          assert.strictEqual(onNode.filter(isClockSkew).length, 1, 'clock-skew reads on the node page');
          assert.strictEqual(await page.$eval('#node-clock-skew', (el) => el.style.display), 'none', 'the clock section stays hidden');
          counts.push({ size: size.label, who: 'signed out', page: 'Home', account: onHome.filter(isAccountRead).length,
            config: onHome.filter((r) => r === 'GET /api/account/config').length, antenna: onHome.filter(isAntenna).length, api: onHome.length });
          counts.push({ size: size.label, who: 'signed out', page: 'node', account: onNode.filter(isAccountRead).length,
            config: onNode.filter((r) => r === 'GET /api/account/config').length, antenna: onNode.filter(isAntenna).length, api: onNode.length });
          assert.deepStrictEqual(w.requests.filter(isAccountRead), [], 'GET /api/account asked');
          assert.deepStrictEqual(w.requests.filter(isAntenna), [], '/antenna asked');
          assert.ok(w.requests.includes('GET /api/antenna-claims/config'), 'the owner section read its config');
          assert.strictEqual(await page.evaluate(() => window.Account.signedIn()), false);
          clean(w, 'signed out');
        } finally { await page.context().close(); }
      });

      await step(size.label + ': a stale session cookie: one GET /api/account, 200 "not signed in", the cookie cleared', async () => {
        const ctx = await browser.newContext({ viewport: size.viewport, hasTouch: !!size.phone, isMobile: !!size.phone });
        const page = await newPage(ctx);
        // A __Host- cookie takes no Domain, which addCookies always sets:
        // the page sets it (not HttpOnly here; the server reads it alike
        // and its clearing Set-Cookie replaces it).
        await page.goto(base + '/robots.txt', { waitUntil: 'domcontentloaded' });
        await page.evaluate((n) => { document.cookie = n + '=stale.token; Secure; Path=/; SameSite=Strict'; }, COOKIE);
        assert.ok((await ctx.cookies(base)).some((c) => c.name === COOKIE), 'the stale cookie is set');
        const w = watch(page);
        const answers = [];
        page.on('response', (r) => { if (new URL(r.url()).pathname === '/api/account') answers.push(r.status()); });
        try {
          await home(page);
          assert.strictEqual(w.requests.filter(isAccountRead).length, 1);
          assert.deepStrictEqual(answers, [200]);
          assert.strictEqual(await page.evaluate(() => window.Account.signedIn()), false);
          assert.ok(!(await ctx.cookies(base)).some((c) => c.name === COOKIE), 'the stale cookie is cleared');
          // The next page load asks nothing (a reload: a hash change alone
          // does not boot again).
          const m = w.mark();
          await page.reload({ waitUntil: 'domcontentloaded' });
          await booted(page);
          await nodePage(page);
          assert.deepStrictEqual(w.since(m).filter(isAccountRead), []);
          clean(w, 'stale cookie');
        } finally { await ctx.close(); }
      });

      await step(size.label + ': signed in, then signed out in a second tab: 200s only, the first tab signs out', async () => {
        const ctx = await browser.newContext({ viewport: size.viewport, hasTouch: !!size.phone, isMobile: !!size.phone });
        const page = await newPage(ctx);
        const w = watch(page);
        try {
          await home(page);
          const api = (method, p, body) => page.evaluate(async ([mth, u, b]) => {
            const r = await fetch('/api' + u, { method: mth, credentials: 'same-origin', headers: b ? { 'Content-Type': 'application/json' } : {}, body: b ? JSON.stringify(b) : undefined });
            return { status: r.status, body: await r.json().catch(() => null) };
          }, [method, p, body]);
          await signInSigned(api, me);
          let m = w.mark();
          await page.reload({ waitUntil: 'domcontentloaded' });
          await booted(page);
          await page.waitForFunction(() => window.Account.signedIn());
          const signedInHome = w.since(m);
          counts.push({ size: size.label, who: 'signed in', page: 'Home', account: signedInHome.filter(isAccountRead).length,
            config: signedInHome.filter((r) => r === 'GET /api/account/config').length, antenna: signedInHome.filter(isAntenna).length, api: signedInHome.length });
          assert.strictEqual(signedInHome.filter(isAccountRead).length, 1, 'the account is read once');
          m = w.mark();
          await nodePage(page);
          assert.deepStrictEqual(w.since(m).filter(isAntenna), [], '/antenna asked while signed in');
          // A second tab signs out (DELETE /api/account/session clears the
          // shared cookie); the first tab's next read says so with a 200.
          const tab2 = await ctx.newPage();
          const w2 = watch(tab2);
          await tab2.goto(base + '/#/home', { waitUntil: 'domcontentloaded' });
          await tab2.waitForFunction(() => window.Account && window.Account.booted && window.Account.booted() && window.Account.signedIn());
          assert.strictEqual(await tab2.evaluate(async () => (await fetch('/api/account/session', { method: 'DELETE', credentials: 'same-origin' })).status), 204);
          const r = await page.evaluate(() => window.Account.refresh());
          assert.strictEqual(r, null);
          assert.strictEqual(await page.evaluate(() => window.Account.signedIn()), false);
          m = w.mark();
          await page.reload({ waitUntil: 'domcontentloaded' });
          await booted(page);
          await page.waitForTimeout(500);
          assert.deepStrictEqual(w.since(m).filter(isAccountRead), [], 'a read after the sign-out');
          clean(w, 'first tab');
          clean(w2, 'second tab');
        } finally { await ctx.close(); }
      });
    }

    console.log('\nRequests per page (account read, account config, /antenna, all /api):');
    for (const c of counts) console.log(`  ${c.size} ${c.who} ${c.page}: account ${c.account}, config ${c.config}, antenna ${c.antenna}, api ${c.api}`);
  } catch (e) {
    failed++;
    console.error('  ✗ setup: ' + ((e && e.stack) || e));
  } finally {
    await browser.close().catch(() => {});
    await procs.stopAll().catch(() => {});
    if (broker.close) broker.close();
    if (!failed) fs.rmSync(dir, { recursive: true, force: true });
    else console.error('  logs kept in ' + dir);
  }
  console.log(`\n${NAME}: ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(NAME + ': FAIL — ' + ((e && e.stack) || e)); process.exit(1); });
