#!/usr/bin/env node
/* E2E (#1018 M2d): the owner's golden path with the real binaries — link a
 * repeater, fill in its station data, and the node page shows it.
 *
 * Starts its own ingestor and server (both built from this repo) against a
 * temp copy of the E2E fixture database with accounts, antenna claims and
 * station details on, plus a minimal MQTT broker (tests/e2e-real-stack.js).
 * Two seeded companions (test keys) and two seeded repeaters with a
 * position. For each viewport (375x560 light with real taps; 1280x900 dark
 * with the mouse), one owner:
 *
 *   1. signs in with a signed challenge (#1170 M2: the account is seeded and
 *      the sign-in done through the API, tests/e2e-account-signin.js; the
 *      sign-in UI has its own suite) and has the repeater in My nodes;
 *   2. links it on the Account page with the one-click admin login (#1018
 *      M2b) through the fake companion of tests/fake-companion.js: the real
 *      server queues it and the real ingestor links it self-reported;
 *   3. taps "Edit station data" on the owner card: the node page opens
 *      the station card's Edit (#1306 M2: &edit=1, in place on a desktop,
 *      a bottom sheet on a phone), which says "You own this node", asks
 *      for no code, and its button is Save;
 *   4. sets the height and every station detail in one go (antenna, gain,
 *      power, installation, TX power, cable loss, direction, beamwidth,
 *      battery, solar panel, hardware "other" with a model name and a
 *      public contact) and taps Save: the page
 *      waits for the ingestor and draws the Station block with the new
 *      values at once, the free text included (owner decision
 *      2026-12-03: nothing but a photo waits for the administrator; the
 *      claim snapshot is dropped on "done"); the "Saved." line is in view,
 *      clear of the top bar and bottom nav; the saved edit's request id is
 *      on the photo host, the #1017 M6 upload is mounted there, and a
 *      photo chosen in it is taken by the real server (202) for that id;
 *      the photo is not public until the administrator approves it, then
 *      it is; the administrator then works through everything still
 *      waiting for the node, and neither the photo nor the free text is
 *      lost (review PR#1102 N1);
 *   5. the change log lists the one edit, in use with its contact, by
 *      "You (admin login)", and never the administrator contact;
 *   6. a signed-out visitor sees the same Station block on the node page,
 *      the hardware model and the approved photo's thumbnail included;
 *   7. at 375x560, with /station slowed down, the owner types the gain
 *      before it answers and saves: every untouched input was still
 *      pre-filled, so the approved values are kept (review PR#1095 N1);
 *   8. at 375x560 every control in the owner section is at least 44 px
 *      high and nothing scrolls sideways; no uncaught page error.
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
const { COMPANION_SIGNIN, seedAccount, signInSigned } = require('./tests/e2e-account-signin');
const { tapWhenSettled, waitForArrivalScroll } = require('./tests/e2e-tap');

const ROOT = __dirname;
const SERVER_BIN = path.resolve(process.env.CORESCOPE_SERVER_BIN || path.join(ROOT, 'corescope-server'));
const INGESTOR_BIN = path.resolve(process.env.CORESCOPE_INGESTOR_BIN || path.join(ROOT, 'corescope-ingestor'));
const FIXTURE_DB = path.resolve(process.env.FIXTURE_DB || path.join(ROOT, 'test-fixtures', 'e2e-fixture.db'));
const PUBLIC_DIR = path.resolve(process.env.PUBLIC_DIR || path.join(ROOT, 'public'));
const SHOT_DIR = process.env.SCREENSHOT_DIR || '';
const API_KEY = 'e2e-m2d-station-admin-key-0123456789';
const PW = 'Hill-top-91';
const ADMIN_CONTACT = 'ZZadmin-only-7';
const HW_MODEL = 'Mast Box 2 (1W)'; // free text under hardware "other" (review PR#1102 N1)
const FAKE_SRC = fs.readFileSync(path.join(ROOT, 'tests', 'fake-companion.js'), 'utf8');
const NAME = 'test-1018-m2d-station-e2e.js';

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
  { label: '375x560 light', vp: { width: 375, height: 560 }, theme: 'light', phone: true, rep: '5d' + '1a'.repeat(31), name: 'M2d Hilltop' },
  { label: '1280x900 dark', vp: { width: 1280, height: 900 }, theme: 'dark', phone: false, rep: '5d' + '2b'.repeat(31), name: 'M2d Harbour' },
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'corescope-m2d-e2e-'));
  const procs = createProcesses(dir);
  const broker = await startFakeBroker();
  const port = await portFrom(13700);
  const base = 'http://localhost:' + port; // a Secure session cookie needs a secure context
  const db = path.join(dir, 'meshcore.db');
  fs.copyFileSync(FIXTURE_DB, db);
  // The ingestor migrates the database first (it owns every write); the
  // seed rows go in after, before the server reads its node cache.
  const owners = RUNS.map(() => companion());
  const cfg = { apiKey: API_KEY, accounts: { enabled: true, companionSignIn: COMPANION_SIGNIN }, antennaClaims: { enabled: true, detailsEnabled: true }, branding: { publicBaseUrl: base } }; // #1172: signature sign-in needs it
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
    owners.forEach((o, i) => {
      sql(`INSERT INTO nodes (public_key, name, role, last_seen, first_seen, advert_count) VALUES ('${o.pk}', 'E2E Companion ${i}', 'companion', '${now}', '${now}', 1)`);
      seedAccount(sql, o.pk); // #1170 M2: a signature signs in, never creates an account
    });
    RUNS.forEach((r, i) => {
      sql(`INSERT INTO nodes (public_key, name, role, lat, lon, last_seen, first_seen, advert_count) VALUES ('${r.rep}', '${r.name}', 'repeater', ${55.70 + i / 100}, ${12.50 + i / 100}, '${now}', '${now}', 1)`);
    });
    const server = procs.start('server', SERVER_BIN, ['-port', String(port), '-db', db, '-public', PUBLIC_DIR, '-config-dir', serverDir]);
    await waitFor('server health', async () => {
      if (server.exitCode !== null) throw new Error('server exited: see ' + server.logFile);
      return (await fetch(base + '/api/healthz')).ok;
    }, 60000);
    await waitFor('accounts available (session key)', async () => (await (await fetch(base + '/api/account/config')).json()).available, 30000);
    console.log(`\n=== ${NAME} against ${base} ===\n`);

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
      await ctx.addInitScript({ content: FAKE_SRC });
      await ctx.addInitScript((c) => {
        const clock = { now: () => Date.now(), setTimeout: (f, ms) => setTimeout(f, ms) };
        window.__fake = window.FakeCompanion.create({ clock, nodeKey: c.node, adminPassword: c.pw });
        const apis = window.FakeCompanion.browserApis(window.__fake, { errors: [], onPicker: () => {} });
        for (const k of ['bluetooth', 'serial']) {
          try { delete navigator[k]; } catch (_) {}
          Object.defineProperty(Navigator.prototype, k, { get: () => apis[k], configurable: true });
        }
      }, { node: run.rep, pw: PW });
      const page = await ctx.newPage();
      page.setDefaultTimeout(20000);
      page.on('pageerror', (e) => pageErrors.push(run.label + ': ' + e.message));
      const tap = (sel) => (run.phone ? tapWhenSettled(page, sel) : page.click(sel));
      const api = (method, p, body) => page.evaluate(async ([m, u, b]) => {
        const r = await fetch('/api' + u, { method: m, credentials: 'same-origin', headers: b ? { 'Content-Type': 'application/json' } : {}, body: b ? JSON.stringify(b) : undefined });
        return { status: r.status, body: await r.json().catch(() => null) };
      }, [method, p, body]);
      const shot = async (n) => { if (SHOT_DIR) { await page.waitForTimeout(300); await page.screenshot({ path: path.join(SHOT_DIR, n + '.png') }); } };

      await step(`${run.label}: sign in with the companion and put the repeater in My nodes`, async () => {
        await page.goto(base + '/#/home', { waitUntil: 'domcontentloaded' });
        await signInSigned(api, me); // #1170 M2: the account is seeded
        const add = await api('POST', '/account/my-nodes', { op: 'add', nodes: [{ pubkey: run.rep, name: run.name }] });
        assert.strictEqual(add.status, 202, JSON.stringify(add));
        await waitFor('My nodes saved', async () => (await api('GET', '/account/requests/' + add.body.requestId)).body.status === 'done');
      });

      await step(`${run.label}: link it with the one-click admin login; the real ingestor links it`, async () => {
        await page.goto(base + '/#/account?tab=links', { waitUntil: 'domcontentloaded' });
        await page.reload({ waitUntil: 'domcontentloaded' });
        await page.waitForSelector('[data-testid="account-oneclick"]');
        await page.selectOption('[data-testid="account-oneclick-node"]', run.rep);
        const pw = '[data-testid="account-oneclick-password"]';
        if (run.phone) await tapWhenSettled(page, pw); else await page.click(pw);
        await page.fill(pw, PW);
        await tap('[data-testid="account-oneclick-start-serial"]');
        await page.waitForSelector('[data-testid="account-oneclick-done"]', { timeout: 60000 });
        const st = await page.locator('[data-testid="account-oneclick-status"]').textContent();
        assert.ok(/^Linked\./.test(st), 'status: ' + st);
        await tap('[data-testid="account-oneclick-done"]');
        // #1617: the new node is a closed row; open it to reach its actions.
        await tap(`[data-testid="account-owner-card"][data-pubkey="${run.rep}"] [data-testid="account-owner-toggle"]`);
        await page.waitForSelector(`[data-testid="account-owner-card"][data-pubkey="${run.rep}"] [data-testid="account-edit-station"]`);
      });

      const OWNER = '#node-antenna';
      // #1306 M2: "Edit station data" opens the station card's Edit at once
      // (&edit=1): in place on a desktop, in a bottom sheet on a phone.
      await step(`${run.label}: "Edit station data" opens the node page's Edit: no code, a Save button`, async () => {
        await tap(`[data-testid="account-owner-card"][data-pubkey="${run.rep}"] [data-testid="account-edit-station"]`);
        await page.waitForSelector(OWNER + ' [data-testid="acst-owner-hint"]');
        // The deep link scrolls the page to the section on its own, 300 ms
        // after it renders; a tap aimed before that scroll lands on the wrong
        // element. Tap once the page is still (tests/e2e-tap.js).
        if (run.phone) await waitForArrivalScroll(page);
        assert.ok(new RegExp('#/nodes/' + run.rep + '\\?section=node-antenna&edit=1$').test(page.url()), 'deep link: ' + page.url());
        const hint = await page.locator(OWNER + ' [data-testid="acst-owner-hint"]').textContent();
        assert.ok(/You own this node \(linked by an admin login\)/.test(hint) && /no code/.test(hint), 'hint: ' + hint);
        assert.strictEqual((await page.locator(OWNER + ' [data-testid="ac-submit"]').textContent()).trim(), 'Save');
      });

      // Review PR#1148 J2: while /history is slow the hint makes no promise;
      // for a held link it never reads "used straight away" at all.
      await step(`${run.label}: the owner hint stays neutral until /history answers (J2)`, async () => {
        const HIST = '**/account/nodes/*/history';
        const hintSel = OWNER + ' [data-testid="acst-owner-hint"]';
        for (const held of [false, true]) {
          let release;
          const gate = new Promise((res) => { release = res; });
          const seen = [];
          const handler = async (r) => {
            await gate;
            if (!held) return r.continue().catch(() => {});
            return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ entries: [], review: 'objection' }) });
          };
          await page.route(HIST, handler);
          try {
            await page.reload({ waitUntil: 'domcontentloaded' });
            await page.waitForSelector(hintSel);
            seen.push(await page.locator(hintSel).textContent());
            await page.waitForTimeout(400);
            seen.push(await page.locator(hintSel).textContent());
            release();
            const want = held ? /waits for the administrator/ : /used straight away/;
            await page.waitForFunction(([sel, re]) => new RegExp(re).test(document.querySelector(sel).textContent), [hintSel, want.source], { timeout: 10000 });
          } finally { release(); await page.unroute(HIST, handler); }
          for (const t of seen) {
            assert.ok(/You own this node/.test(t) && !/straight away|waits for the administrator/.test(t), (held ? 'held: ' : 'free: ') + 'hint before /history: ' + t);
          }
        }
        await page.reload({ waitUntil: 'domcontentloaded' });
        await page.waitForSelector(hintSel);
      });

      // Review PR#1177 #3: a failed /history settles to the default hint (the
      // pre-PR behaviour) instead of staying neutral for good.
      await step(`${run.label}: the owner hint settles to the default when /history fails (500)`, async () => {
        const HIST = '**/account/nodes/*/history';
        const hintSel = OWNER + ' [data-testid="acst-owner-hint"]';
        const handler = (r) => r.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"boom"}' });
        await page.route(HIST, handler);
        try {
          await page.reload({ waitUntil: 'domcontentloaded' });
          await page.waitForSelector(hintSel);
          await page.waitForFunction((sel) => /used straight away/.test(document.querySelector(sel).textContent), hintSel, { timeout: 10000 });
          const t = await page.locator(hintSel).textContent();
          assert.ok(/You own this node/.test(t) && !/waits for the administrator/.test(t), 'hint after failed /history: ' + t);
        } finally { await page.unroute(HIST, handler); }
        await page.reload({ waitUntil: 'domcontentloaded' });
        await page.waitForSelector(hintSel);
      });

      await step(`${run.label}: everything in one go — Save applies it and the Station block shows it at once`, async () => {
        const posts = [];
        const onReq = (r) => { if (r.method() === 'POST') posts.push({ url: r.url(), body: r.postData() || '' }); };
        page.on('request', onReq);
        // Edit has no Keep/Set radios (#1306 M2): the fields are there.
        await page.fill(OWNER + ' [data-testid="ac-height"]', '18.5');
        await page.selectOption(OWNER + ' [data-testid="ac-antenna-type"]', 'yagi');
        await page.fill(OWNER + ' [data-testid="ac-gain"]', '9');
        await tap(OWNER + ' label:has([data-testid="ac-power-solar"])');
        await tap(OWNER + ' label:has([data-testid="ac-power-battery"])');
        await page.selectOption(OWNER + ' [data-testid="ac-installation"]', 'mast');
        await page.waitForSelector(OWNER + ' [data-testid="ac-hardware-row"]:not([hidden])', { timeout: 15000 });
        await page.selectOption(OWNER + ' [data-testid="ac-hardware"]', 'other');
        await page.fill(OWNER + ' [data-testid="ac-hardware-model"]', HW_MODEL);
        for (const [k, v] of [['txPowerDbm', '22'], ['cableLossDb', '1,5'], ['azimuthDeg', '270'], ['beamwidthDeg', '60'], ['batteryWh', '100'], ['solarW', '20']]) {
          await page.fill(OWNER + ` [data-testid="ac-${k}"]`, v);
        }
        await page.fill(OWNER + ' [data-testid="ac-contact-public"]', 'OZ1ABC');
        await page.fill(OWNER + ' [data-testid="ac-contact-admin"]', ADMIN_CONTACT);
        if (run.phone) await shot('m2d-1-form-' + run.theme);
        // Scroll anchoring off until the next load: where it works it hides a
        // "Saved." line pushed under the bottom nav by a block drawn above it
        // later, and on CI it did not (review PR#1148 round 3, H1).
        await page.addStyleTag({ content: '* { overflow-anchor: none !important; }' });
        await tap(OWNER + ' [data-testid="ac-submit"]');
        await page.waitForFunction((sel) => {
          const s = document.querySelector(sel + ' [data-testid="ac-form-status"]');
          return s && /^Saved\./.test(s.textContent);
        }, OWNER, { timeout: 30000 });
        page.off('request', onReq);
        const status = await page.locator(OWNER + ' [data-testid="ac-form-status"]').textContent();
        assert.ok(/^Saved\. The node page shows it now\./.test(status.trim()), 'status: ' + status);
        const station = posts.filter((p) => p.url.endsWith('/station'));
        assert.strictEqual(station.length, 1, 'one station POST: ' + JSON.stringify(posts.map((p) => p.url)));
        const sent = JSON.parse(station[0].body);
        assert.deepStrictEqual(sent, { heightM: 18.5, details: { antennaType: 'yagi', gainDbi: 9, power: ['solar', 'battery'], installation: 'mast',
          txPowerDbm: 22, cableLossDb: 1.5, azimuthDeg: 270, beamwidthDeg: 60, batteryWh: 100, solarW: 20,
          hardware: 'other', hardwareModel: HW_MODEL, contactPublic: 'OZ1ABC', contactAdmin: ADMIN_CONTACT } });
        assert.ok(!posts.some((p) => /antenna-claims/.test(p.url)), 'no code was asked for');
        await page.waitForSelector(OWNER + ' [data-testid="ac-station"]:not([hidden])');
        const block = await page.locator(OWNER + ' [data-testid="ac-station"]').textContent();
        for (const want of ['Yagi', '9.0 dBi', 'Solar + Battery', 'Mast']) assert.ok(block.includes(want), want + ' missing: ' + block);
        assert.ok(block.includes('OZ1ABC'), 'the public contact is not shown at once: ' + block);
        assert.ok(block.includes(HW_MODEL), 'the hardware model is not shown at once: ' + block);
        // The "Saved." line is in view, not under the bottom nav or the top
        // bar, once the Station block above it has been drawn (review
        // PR#1095 F7), and the change log under it (review PR#1148 round 3,
        // H1). The owner photo block is in Edit now (#1306 M2), closed by
        // Save.
        await page.waitForSelector(OWNER + ' [data-testid="acst-history"]', { timeout: 15000 });
        assert.ok(!/[?&]edit=/.test(page.url()), 'Save left Edit in the URL: ' + page.url());
        const seen = await page.waitForFunction((sel) => {
          const r = document.querySelector(sel + ' [data-testid="ac-form-status"]').getBoundingClientRect();
          const nav = document.querySelector('.bottom-nav');
          const navTop = nav && nav.getBoundingClientRect().height ? nav.getBoundingClientRect().top : window.innerHeight;
          return r.top >= 52 && r.bottom <= navTop;
        }, OWNER, { timeout: 5000 }).then(() => true, () => false);
        const where = await page.evaluate((sel) => {
          const r = document.querySelector(sel + ' [data-testid="ac-form-status"]').getBoundingClientRect();
          const nav = document.querySelector('.bottom-nav');
          return { top: r.top, bottom: r.bottom, navTop: nav ? nav.getBoundingClientRect().top : null, vh: window.innerHeight };
        }, OWNER);
        assert.ok(seen, 'the Saved line is out of view: ' + JSON.stringify(where));
        await shot('m2d-2-saved-' + (run.phone ? run.theme : 'desktop'));
      });

      // #1017 M6 hook (review PR#1102 F4): the saved edit's request id is a
      // claim id the station photo upload takes, so M6 can offer "Add a
      // photo" right after Save. The real server accepts a photo for it.
      await step(`${run.label}: the saved edit mounts the photo upload for its claim id, and the server takes a photo from it`, async () => {
        const host = OWNER + ' [data-testid="ac-owner-photo-host"]';
        const id = await page.getAttribute(host, 'data-claim-id');
        assert.ok(/^[0-9a-f]{16,64}$/.test(id || ''), 'claim id: ' + id);
        // #1017 M6 mounts its upload on the host (review PR#1102 F4).
        await page.waitForSelector(host + ' [data-testid="ac-photo-upload"] [data-testid="ac-photo-choose"]', { state: 'visible', timeout: 10000 });
        const jpeg = await page.screenshot({ type: 'jpeg', quality: 80, clip: { x: 0, y: 0, width: 200, height: 150 } });
        const posted = page.waitForResponse((r) => r.request().method() === 'POST' && r.url().endsWith('/api/antenna-claims/requests/' + id + '/photo'), { timeout: 30000 });
        const chooser = page.waitForEvent('filechooser');
        await page.click(host + ' [data-testid="ac-photo-choose"]');
        await (await chooser).setFiles({ name: 'mast.jpg', mimeType: 'image/jpeg', buffer: jpeg });
        await page.waitForSelector(host + ' [data-testid="ac-photo-send"]:visible:enabled', { timeout: 15000 });
        await page.click(host + ' [data-testid="ac-photo-send"]');
        const resp = await posted;
        assert.strictEqual(resp.status(), 202, 'the upload through the owner form');
        const up = await resp.json().catch(() => null);
        const photoId = up && up.photoId;
        assert.ok(photoId, JSON.stringify(up));
        await page.waitForFunction((s) => /uploaded|waiting for review/i.test((document.querySelector(s) || {}).textContent || ''), host + ' [data-testid="ac-photo-status"]', { timeout: 30000 });
        // The photo waits for the administrator: not public yet.
        await waitFor('the photo pending', async () => (await api('GET', '/antenna-claims/photos/' + photoId)).body.status === 'pending');
        let st = await api('GET', '/nodes/' + run.rep + '/station');
        assert.ok(!(st.body.photos || []).length, 'a photo is public before review: ' + JSON.stringify(st.body));
        const admin = (m, u) => fetch(base + '/api' + u, { method: m, headers: { 'X-API-Key': API_KEY } }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) }));
        const ok = await admin('POST', '/admin/antenna-claims/photos/' + photoId + '/approve');
        assert.strictEqual(ok.status, 202, JSON.stringify(ok));
        await waitFor('the approved photo on /station', async () => ((await api('GET', '/nodes/' + run.rep + '/station')).body.photos || []).some((p) => p.id === photoId), 45000);
        // Review PR#1102 N1: the administrator works through everything
        // still waiting for this node, as from the queue. Before #1120 the
        // free text was held in a second row, and approving it replaced the
        // details of the photo's row and deleted the photo, files included.
        const queue = await admin('GET', '/admin/antenna-claims?status=proven');
        assert.strictEqual(queue.status, 200, JSON.stringify(queue));
        const held = queue.body.claims.filter((c) => c.pubkey === run.rep);
        for (const c of held) {
          const r = await admin('POST', '/admin/antenna-claims/' + c.id + '/approve');
          assert.ok(r.status < 300, 'approve held row: ' + JSON.stringify(r));
        }
        if (held.length) {
          await waitFor('the held rows decided', async () => {
            const q = await admin('GET', '/admin/antenna-claims?status=proven');
            return q.status === 200 && !q.body.claims.some((c) => c.pubkey === run.rep);
          }, 45000);
        }
        // /station follows the database a moment later: wait until the free
        // text is in force, then look at the photo.
        const settled = (b) => { const x = (b && b.details) || {}; return x.contactPublic === 'OZ1ABC' && x.hardwareModel === HW_MODEL; };
        await waitFor('the free text in force', async () => settled((st = await api('GET', '/nodes/' + run.rep + '/station')).body), 45000).catch(() => {});
        const d = st.body.details || {};
        assert.ok(d.contactPublic === 'OZ1ABC' && d.hardware === 'other' && d.hardwareModel === HW_MODEL, 'details after the queue: ' + JSON.stringify(st.body));
        assert.ok((st.body.photos || []).some((p) => p.id === photoId), 'the photo is lost after ' + held.length + ' held row(s) were approved: ' + JSON.stringify(st.body));
        const pub = await fetch(base + '/api/nodes/' + run.rep + '/photo/' + photoId + '.jpg?size=thumb');
        assert.strictEqual(pub.status, 200, 'the public thumbnail');
        // Nothing was left to decide: only the photo waited for review.
        assert.deepStrictEqual(held, [], 'held rows: ' + JSON.stringify(held));
      });

      await step(`${run.label}: the change log lists the one edit, in use with its contact, by You (admin login)`, async () => {
        await page.waitForSelector(OWNER + ' [data-testid="acst-history"]');
        const box = page.locator(OWNER + ' [data-testid="acst-history"]');
        await tap(OWNER + ' [data-testid="acst-history"] summary');
        const entries = await box.locator('[data-testid="acst-entry"]').allTextContents();
        assert.strictEqual(entries.length, 1, 'entries: ' + JSON.stringify(entries));
        assert.ok(entries.every((e) => /You \(admin login\)/.test(e)), JSON.stringify(entries));
        assert.ok(/In use/.test(entries[0]) && /height 18\.5 m/.test(entries[0]) && /TX 22\.0 dBm/.test(entries[0]) && /direction 270/.test(entries[0]) &&
          /public contact OZ1ABC/.test(entries[0]), JSON.stringify(entries));
        assert.ok(!entries.some((e) => /Waiting for the administrator/.test(e)), JSON.stringify(entries));
        const html = await page.content();
        assert.ok(!html.includes(ADMIN_CONTACT), 'the administrator contact reached the page');
        if (run.phone) await shot('m2d-3-history-' + run.theme);
      });

      await step(`${run.label}: a signed-out visitor sees the same Station block`, async () => {
        const anon = await browser.newContext({ viewport: run.vp });
        const p2 = await anon.newPage();
        await p2.goto(base + '/#/nodes/' + run.rep, { waitUntil: 'domcontentloaded' });
        await p2.waitForSelector('#node-antenna [data-testid="ac-station"]:not([hidden])', { timeout: 20000 });
        const block = await p2.locator('#node-antenna [data-testid="ac-station"]').textContent();
        assert.ok(block.includes('Yagi') && block.includes('9.0 dBi') && block.includes('OZ1ABC') && block.includes(HW_MODEL), block);
        // The approved photo is shown on the node page (review PR#1102 N1).
        await p2.waitForSelector('#node-antenna img[src*="size=thumb"]', { timeout: 20000 });
        assert.strictEqual(await p2.locator('[data-testid="acst-owner-hint"]').count(), 0, 'a visitor gets the owner form');
        assert.strictEqual(await p2.locator('[data-testid="acst-history"]').count(), 0, 'a visitor gets the change log');
        await anon.close();
      });

      if (run.phone) {
        // Review PR#1095 N1 (#1017 M4, M3 nit 3): the owner starts typing
        // before a slow /station answers. Every input the owner has not
        // touched is still pre-filled, so Save keeps the approved TX, cable
        // loss, direction, beamwidth, battery and solar values.
        await step(`${run.label}: typing before a slow /station answers keeps the approved values`, async () => {
          const STATION = new RegExp('/api/nodes/' + run.rep + '/station$');
          let delayed = 0;
          const slow = async (r) => {
            if (r.request().method() !== 'GET') return r.continue();
            delayed++;
            await new Promise((res) => setTimeout(res, 2500));
            return r.continue().catch(() => {});
          };
          await page.route(STATION, slow);
          const posts = [];
          const onReq = (r) => { if (r.method() === 'POST' && r.url().endsWith('/station')) posts.push(r.postData() || ''); };
          page.on('request', onReq);
          try {
            await page.reload({ waitUntil: 'domcontentloaded' });
            // Save dropped &edit=1: Edit opens from the card (#1306 M2).
            await page.waitForSelector(OWNER + ' [data-testid="station-card-edit"]');
            // The deep link scrolls on its own 300 ms after the page renders
            // (see above): tap once the page is still.
            await waitForArrivalScroll(page);
            await tap(OWNER + ' [data-testid="station-card-edit"]');
            await page.waitForSelector(OWNER + ' [data-testid="acst-owner-hint"]');
            await tapWhenSettled(page, OWNER + ' [data-testid="ac-gain"]');
            await page.fill(OWNER + ' [data-testid="ac-gain"]', '7');
            assert.ok(delayed > 0, '/station was not delayed');
            await page.waitForFunction((sel) => document.querySelector(sel + ' [data-testid="ac-txPowerDbm"]').value === '22.0', OWNER, { timeout: 10000 });
            await page.unroute(STATION, slow);
            assert.strictEqual(await page.inputValue(OWNER + ' [data-testid="ac-gain"]'), '7', 'the typed gain was overwritten');
            await tap(OWNER + ' [data-testid="ac-submit"]');
            await page.waitForFunction((sel) => {
              const s = document.querySelector(sel + ' [data-testid="ac-form-status"]');
              return s && /^Saved\./.test(s.textContent);
            }, OWNER, { timeout: 30000 });
          } finally {
            page.off('request', onReq);
            await page.unroute(STATION, slow).catch(() => {});
          }
          assert.strictEqual(posts.length, 1, 'posts: ' + JSON.stringify(posts));
          const det = JSON.parse(posts[0]).details;
          assert.deepStrictEqual([det.antennaType, det.gainDbi, det.power, det.installation, det.txPowerDbm, det.cableLossDb, det.azimuthDeg, det.beamwidthDeg, det.batteryWh, det.solarW],
            ['yagi', 7, ['solar', 'battery'], 'mast', 22, 1.5, 270, 60, 100, 20], posts[0]);
          const st = await api('GET', '/nodes/' + run.rep + '/station');
          const d = st.body && st.body.details;
          assert.ok(d && d.gainDbi === 7 && d.txPowerDbm === 22 && d.cableLossDb === 1.5 && d.azimuthDeg === 270 && d.solarW === 20, JSON.stringify(st.body));
        });

        await step(`${run.label}: 44 px controls in the owner section and its Edit sheet, no sideways scroll`, async () => {
          await page.waitForSelector(OWNER + ' [data-testid="station-card-edit"]');
          const card = await page.evaluate((sel) => [...document.querySelectorAll(sel + ' [data-testid="station-card"] button')]
            .filter((b) => b.offsetParent && b.getBoundingClientRect().height < 44).map((b) => b.getAttribute('data-testid')), OWNER);
          assert.deepStrictEqual(card, [], 'the card\'s buttons under 44 px: ' + card.join(', '));
          await tap(OWNER + ' [data-testid="station-card-edit"]');
          await page.waitForSelector(OWNER + ' [data-testid="station-edit-sheet"][open]');
          const small = await page.evaluate((sel) => [...document.querySelectorAll(sel + ' button, ' + sel + ' input[type=radio], ' + sel + ' input[type=checkbox], ' + sel + ' summary')]
            .map((b) => b.closest('label') || b)
            .filter((b) => b.offsetParent && b.getBoundingClientRect().height < 44)
            .map((b) => (b.textContent || b.tagName).trim().slice(0, 40)), OWNER);
          assert.deepStrictEqual(small, [], 'under 44 px: ' + small.join(', '));
          const w = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
          assert.ok(w <= 1, 'scrolls sideways by ' + w + ' px');
        });
      }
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
