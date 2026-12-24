#!/usr/bin/env node
/* E2E (#1018, owner decision 2026-12-03 "only photos are reviewed, on both
 * claim paths"): the code-in-name (advert) claim with the real binaries,
 * on a server whose operator turned both antennaClaims.autoApproveProven
 * and autoApproveDetails on. No administrator takes part.
 *
 * Starts its own ingestor and server (both built from this repo) against a
 * temp copy of the E2E fixture database with antenna claims and station
 * details on, plus the minimal MQTT broker of tests/e2e-real-stack.js,
 * which here also publishes the node's advert. One seeded repeater with a
 * position and its own ed25519 key. For each viewport (375x560 light with
 * real taps; 1280x900 dark with the mouse), a signed-out visitor:
 *
 *   1. opens the node page, opens "Claim this node" (accounts are off, so
 *      the #1306 M4 stepper's step 1 has the details fields), fills in a height, station details with a
 *      free-text hardware model under `other` and a public contact, and
 *      gets a code (the real server queues the claim);
 *   2. the node sends a signed advert with the code in its name (published
 *      through the broker; the real ingestor proves the claim): the status
 *      line ends Approved, with no admin step, and the row is approved by
 *      `auto` (before this change a hardware model held it as proven);
 *   3. once the server's station snapshot refreshes (at most 30 s), GET
 *      /station serves the model and the public contact, and the node page,
 *      reloaded, shows them in its Station block.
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
require('./tests/e2e-offsite-stub').installOffsiteStub(); // map tiles never come from the internet (#1575)
const { startFakeBroker, portFrom, createProcesses, waitFor } = require('./tests/e2e-real-stack');
const { tapWhenSettled, waitForArrivalScroll } = require('./tests/e2e-tap');

const ROOT = __dirname;
const SERVER_BIN = path.resolve(process.env.CORESCOPE_SERVER_BIN || path.join(ROOT, 'corescope-server'));
const INGESTOR_BIN = path.resolve(process.env.CORESCOPE_INGESTOR_BIN || path.join(ROOT, 'corescope-ingestor'));
const FIXTURE_DB = path.resolve(process.env.FIXTURE_DB || path.join(ROOT, 'test-fixtures', 'e2e-fixture.db'));
const PUBLIC_DIR = path.resolve(process.env.PUBLIC_DIR || path.join(ROOT, 'public'));
const SHOT_DIR = process.env.SCREENSHOT_DIR || '';
const API_KEY = 'e2e-advert-auto-admin-key-0123456789';
const MODEL = 'Heltec CT62';
const NAME = 'test-1018-advert-auto-approve-e2e.js';
const SECTION = '[data-testid="antenna-claim"]';
const STATION = '#node-antenna [data-testid="ac-station"]';

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + '\n    ' + ((e && e.stack) || e)); }
}

// A node key pair; the raw public key is the node's public key.
function nodeKey() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  return { pub: Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url'), privateKey };
}

// advertHex builds a signed FLOOD advert as the firmware does (the same
// layout as the ingestor's buildAdvertHex test helper): header 0x11, no
// path, then pubkey, timestamp (LE), the signature over pubkey + timestamp
// + appdata, and the appdata (repeater flags with a position, the name).
function advertHex(key, ts, lat, lon, name) {
  const pos = Buffer.alloc(8);
  pos.writeInt32LE(Math.round(lat * 1e6), 0);
  pos.writeInt32LE(Math.round(lon * 1e6), 4);
  const appdata = Buffer.concat([Buffer.from([0x02 | 0x10 | 0x80]), pos, Buffer.from(name, 'utf8')]);
  const t = Buffer.alloc(4);
  t.writeUInt32LE(ts, 0);
  const sig = crypto.sign(null, Buffer.concat([key.pub, t, appdata]), key.privateKey);
  return Buffer.concat([Buffer.from([0x11, 0x00]), key.pub, t, sig, appdata]).toString('hex');
}

const RUNS = [
  { label: '375x560 light', vp: { width: 375, height: 560 }, theme: 'light', phone: true, name: 'AA Hilltop', lat: 55.71, lon: 12.51, contact: 'OZ1AAA' },
  { label: '1280x900 dark', vp: { width: 1280, height: 900 }, theme: 'dark', phone: false, name: 'AA Harbour', lat: 55.72, lon: 12.52, contact: 'OZ1BBB' },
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'corescope-advert-auto-e2e-'));
  const procs = createProcesses(dir);
  const broker = await startFakeBroker();
  const port = await portFrom(13800);
  const base = 'http://localhost:' + port;
  const db = path.join(dir, 'meshcore.db');
  fs.copyFileSync(FIXTURE_DB, db);
  const keys = RUNS.map(() => nodeKey());
  // The operator setting of the decision: both switches on.
  const cfg = { apiKey: API_KEY, antennaClaims: { enabled: true, detailsEnabled: true, autoApproveProven: true, autoApproveDetails: true,
    pollInitialMs: 500, pollBackoff: 1, pollMaxMs: 500, pollMaxAttempts: 200 } };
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
    RUNS.forEach((r, i) => {
      sql(`INSERT INTO nodes (public_key, name, role, lat, lon, last_seen, first_seen, advert_count) VALUES ('${keys[i].pub.toString('hex')}', '${r.name}', 'repeater', ${r.lat}, ${r.lon}, '${now}', '${now}', 1)`);
    });
    const server = procs.start('server', SERVER_BIN, ['-port', String(port), '-db', db, '-public', PUBLIC_DIR, '-config-dir', serverDir]);
    await waitFor('server health', async () => {
      if (server.exitCode !== null) throw new Error('server exited: see ' + server.logFile);
      return (await fetch(base + '/api/healthz')).ok;
    }, 60000);
    const acCfg = await (await fetch(base + '/api/antenna-claims/config')).json();
    assert.ok(acCfg.enabled && acCfg.detailsEnabled && acCfg.autoApproveDetails, 'claims config: ' + JSON.stringify(acCfg));
    console.log(`\n=== ${NAME} against ${base} ===\n`);

    let ts = Math.floor(Date.now() / 1000);
    for (let i = 0; i < RUNS.length; i++) {
      const run = RUNS[i], key = keys[i], pk = key.pub.toString('hex');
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
      const tap = (sel) => (run.phone ? tapWhenSettled(page, sel) : page.click(sel));
      const shot = async (n) => { if (SHOT_DIR) { await page.waitForTimeout(300); await page.screenshot({ path: path.join(SHOT_DIR, n + '.png') }); } };
      let code = '';

      await step(`${run.label}: a height, details with a hardware model under other and a public contact get a code`, async () => {
        await page.goto(base + '/#/nodes/' + pk + '?section=node-antenna', { waitUntil: 'domcontentloaded' });
        await page.waitForSelector(SECTION + ':visible', { timeout: 30000 });
        // The deep link scrolls the page to the section on its own, 300 ms
        // after it renders; a tap aimed before that scroll lands on the
        // hint text instead (CI at 375x560). Tap once the page is still.
        await waitForArrivalScroll(page);
        // #1306: the claim is folded behind "Claim this node"; accounts
        // are off here, so step 1 of the stepper (#1306 M4) has the height
        // and the details fields.
        await tap(SECTION + ' [data-testid="ac-claim-open"]');
        await page.waitForSelector(SECTION + ' [data-testid="ac-height"]:visible');
        await tap(SECTION + ' [data-testid="ac-height"]');
        await page.fill(SECTION + ' [data-testid="ac-height"]', '12');
        await page.waitForSelector(SECTION + ' [data-testid="ac-hardware"]:visible');
        // Headless Chromium cannot drive the OS picker of a native select:
        // the select is tapped like a finger, then its value is chosen.
        await tap(SECTION + ' [data-testid="ac-hardware"]');
        await page.selectOption(SECTION + ' [data-testid="ac-hardware"]', 'other');
        await page.waitForSelector(SECTION + ' [data-testid="ac-hardware-model"]:visible');
        await tap(SECTION + ' [data-testid="ac-hardware-model"]');
        await page.fill(SECTION + ' [data-testid="ac-hardware-model"]', MODEL);
        await tap(SECTION + ' [data-testid="ac-contact-public"]');
        await page.fill(SECTION + ' [data-testid="ac-contact-public"]', run.contact);
        await tap(SECTION + ' [data-testid="ac-next"]');
        await page.waitForSelector(SECTION + ' [data-testid="ac-submit"]:visible');
        await tap(SECTION + ' [data-testid="ac-submit"]');
        await page.waitForSelector(SECTION + ' [data-testid="ac-code"]', { timeout: 30000 });
        code = (await page.locator(SECTION + ' [data-testid="ac-code"]').textContent()).trim();
        assert.ok(/^[A-Z0-9]{6}$/.test(code), 'code: ' + code);
        await waitFor('the claim pending in the ingestor', () => sql(`SELECT COUNT(*) FROM node_antenna_claims WHERE pubkey = '${pk}' AND status = 'pending'`) === '1', 30000);
      });

      await step(`${run.label}: the node's advert with the code ends Approved, with no admin step`, async () => {
        assert.ok(code, 'no code from the previous step');
        const raw = advertHex(key, ++ts, run.lat, run.lon, run.name + ' ' + code);
        assert.ok(broker.publish('meshcore/DK/e2eobs/packets', JSON.stringify({ raw, origin: 'E2E Observer' })) > 0, 'no subscriber');
        await page.waitForFunction((sel) => /^Approved: /.test((document.querySelector(sel) || {}).textContent || ''),
          SECTION + ' [data-testid="ac-status"]', { timeout: 45000 });
        const st = await page.locator(SECTION + ' [data-testid="ac-status"]').textContent();
        assert.ok(/station details are shown on the node page/.test(st), 'status: ' + st);
        const row = sql(`SELECT status || '|' || COALESCE(approved_by, '') || '|' || details_in_force || '|' || height_in_force || '|' || COALESCE(hardware_model, '') FROM node_antenna_claims WHERE pubkey = '${pk}'`);
        assert.strictEqual(row, `approved|auto|1|1|${MODEL}`, 'claim row');
        await shot(`advert-auto-${i}-approved`);
      });

      await step(`${run.label}: the node page shows the model and the public contact`, async () => {
        // The server serves approved station details from a snapshot it
        // refreshes every 30 s (ownerHeightsTTL); an advert claim approved
        // by the ingestor shows up with the next refresh, no admin step.
        await waitFor('/station serving the approved details', async () =>
          ((await (await fetch(base + '/api/nodes/' + pk + '/station')).json()).details || {}).hardwareModel === MODEL, 45000);
        await page.reload({ waitUntil: 'domcontentloaded' });
        await page.waitForSelector(STATION + ':not([hidden])', { timeout: 30000 });
        const block = await page.locator(STATION).textContent();
        assert.ok(block.includes(MODEL), 'station block lacks the model: ' + block);
        assert.ok(block.includes(run.contact), 'station block lacks the public contact: ' + block);
        const st = await (await fetch(base + '/api/nodes/' + pk + '/station')).json();
        assert.ok(st.details && st.details.hardware === 'other' && st.details.hardwareModel === MODEL && st.details.contactPublic === run.contact,
          '/station: ' + JSON.stringify(st));
        if (SHOT_DIR) await page.locator(STATION).screenshot({ path: path.join(SHOT_DIR, `advert-auto-${i}-station.png`) });
      });
      await ctx.close();
    }
    await step('no uncaught page error', async () => assert.deepStrictEqual(pageErrors, []));
  } finally {
    await browser.close();
    await procs.stopAll();
    broker.close();
    if (failed) console.error('logs kept in ' + dir);
    else fs.rmSync(dir, { recursive: true, force: true });
  }
  console.log(`\n${NAME}: ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(NAME + ': FAIL — ' + ((e && e.stack) || e)); process.exit(1); });
