#!/usr/bin/env node
/* E2E (#1018 M2d follow-up, review PR#1095 N4 + L1): an owner withdraws their
 * station data from a node that no longer reports a position, and Save waits
 * for /station.
 *
 * Real server and ingestor on a copy of the E2E fixture (as
 * test-1018-m2d-station-e2e.js). Per viewport (375x560 light with real taps,
 * 1280x900 dark with the mouse), one owner of a repeater:
 *
 *   1. signs in, links the repeater (one-click admin login), sets height and
 *      details through the account API; the node page of a node WITH a
 *      position offers no "Remove my station data";
 *   2. L1: with /station slowed down, taps Save at once: the body still
 *      carries the approved values, since Save waits for /station;
 *   3. the node loses its position: the owner section says so and offers
 *      "Remove my station data" to the owner only (a signed-out visitor and
 *      a signed-in stranger get no action);
 *   4. Cancel sends nothing; confirming sends one clear-only POST
 *      {clear, clearDetails}, says it is removed, and the change log (the
 *      owner's history API) lists the height and the details removed.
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
const { tapWhenSettled, waitForArrivalScroll } = require('./tests/e2e-tap');

const ROOT = __dirname;
const SERVER_BIN = path.resolve(process.env.CORESCOPE_SERVER_BIN || path.join(ROOT, 'corescope-server'));
const INGESTOR_BIN = path.resolve(process.env.CORESCOPE_INGESTOR_BIN || path.join(ROOT, 'corescope-ingestor'));
const FIXTURE_DB = path.resolve(process.env.FIXTURE_DB || path.join(ROOT, 'test-fixtures', 'e2e-fixture.db'));
const PUBLIC_DIR = path.resolve(process.env.PUBLIC_DIR || path.join(ROOT, 'public'));
const SHOT_DIR = process.env.SCREENSHOT_DIR || '';
const API_KEY = 'e2e-m2d-clear-admin-key-0123456789';
const PW = 'Hill-top-91';
const ADMIN_CONTACT = 'ZZadmin-only-7';
const FAKE_SRC = fs.readFileSync(path.join(ROOT, 'tests', 'fake-companion.js'), 'utf8');
const NAME = 'test-1018-m2d-clear-only-e2e.js';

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
  { label: '375x560 light', vp: { width: 375, height: 560 }, theme: 'light', phone: true, rep: '5e' + '1a'.repeat(31), name: 'M2d Clear Hilltop' },
  { label: '1280x900 dark', vp: { width: 1280, height: 900 }, theme: 'dark', phone: false, rep: '5e' + '2b'.repeat(31), name: 'M2d Clear Harbour' },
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'corescope-m2d-clear-e2e-'));
  const procs = createProcesses(dir);
  const broker = await startFakeBroker();
  const port = await portFrom(13900);
  const base = 'http://localhost:' + port; // a Secure session cookie needs a secure context
  const db = path.join(dir, 'meshcore.db');
  fs.copyFileSync(FIXTURE_DB, db);
  const owners = RUNS.map(() => companion());
  const stranger = companion();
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
    owners.concat([stranger]).forEach((o, i) => {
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

    const newCtx = async (run, theme, extra) => {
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
      }, theme);
      if (extra) await extra(ctx);
      return ctx;
    };
    const apiOf = (page) => (method, p, body) => page.evaluate(async ([m, u, b]) => {
      const r = await fetch('/api' + u, { method: m, credentials: 'same-origin', headers: b ? { 'Content-Type': 'application/json' } : {}, body: b ? JSON.stringify(b) : undefined });
      return { status: r.status, body: await r.json().catch(() => null) };
    }, [method, p, body]);
    const signIn = async (page, api, me) => {
      await page.goto(base + '/#/home', { waitUntil: 'domcontentloaded' });
      await signInSigned(api, me); // #1170 M2: the account is seeded
    };

    const OWNER = '#node-antenna';
    for (let i = 0; i < RUNS.length; i++) {
      const run = RUNS[i], me = owners[i];
      const ctx = await newCtx(run, run.theme, async (c) => {
        await c.addInitScript({ content: FAKE_SRC });
        await c.addInitScript((k) => {
          const clock = { now: () => Date.now(), setTimeout: (f, ms) => setTimeout(f, ms) };
          window.__fake = window.FakeCompanion.create({ clock, nodeKey: k.node, adminPassword: k.pw });
          const apis = window.FakeCompanion.browserApis(window.__fake, { errors: [], onPicker: () => {} });
          for (const key of ['bluetooth', 'serial']) {
            try { delete navigator[key]; } catch (_) {}
            Object.defineProperty(Navigator.prototype, key, { get: () => apis[key], configurable: true });
          }
        }, { node: run.rep, pw: PW });
      });
      const page = await ctx.newPage();
      page.setDefaultTimeout(20000);
      page.on('pageerror', (e) => pageErrors.push(run.label + ': ' + e.message));
      const tap = (sel) => (run.phone ? tapWhenSettled(page, sel) : page.click(sel));
      const api = apiOf(page);
      const nodeUrl = base + '/#/nodes/' + run.rep + '?section=node-antenna';
      const applied = async (r) => {
        assert.strictEqual(r.status, 202, JSON.stringify(r));
        await waitFor('edit applied', async () => (await api('GET', '/account/requests/' + r.body.requestId)).body.status === 'done');
      };

      await step(`${run.label}: sign in, link the repeater, give it station data`, async () => {
        await signIn(page, api, me);
        const add = await api('POST', '/account/my-nodes', { op: 'add', nodes: [{ pubkey: run.rep, name: run.name }] });
        assert.strictEqual(add.status, 202, JSON.stringify(add));
        await waitFor('My nodes saved', async () => (await api('GET', '/account/requests/' + add.body.requestId)).body.status === 'done');
        await page.goto(base + '/#/account?tab=links', { waitUntil: 'domcontentloaded' });
        await page.reload({ waitUntil: 'domcontentloaded' });
        await page.waitForSelector('[data-testid="account-oneclick"]');
        await page.selectOption('[data-testid="account-oneclick-node"]', run.rep);
        const pw = '[data-testid="account-oneclick-password"]';
        if (run.phone) await tapWhenSettled(page, pw); else await page.click(pw);
        await page.fill(pw, PW);
        await tap('[data-testid="account-oneclick-start-serial"]');
        await page.waitForSelector('[data-testid="account-oneclick-done"]', { timeout: 60000 });
        await tap('[data-testid="account-oneclick-done"]');
        await applied(await api('POST', '/account/nodes/' + run.rep + '/station', { heightM: 12, details: { antennaType: 'yagi', gainDbi: 9, power: ['mains'],
          installation: 'mast', txPowerDbm: 22, cableLossDb: 1.5, azimuthDeg: 270, beamwidthDeg: 60 } }));
        const st = await api('GET', '/nodes/' + run.rep + '/station');
        assert.ok(st.body && st.body.details && st.body.details.gainDbi === 9, JSON.stringify(st.body));
      });

      await step(`${run.label}: a node WITH a position offers no "Remove my station data"`, async () => {
        await page.goto(nodeUrl, { waitUntil: 'domcontentloaded' });
        await page.reload({ waitUntil: 'domcontentloaded' });
        // #1306 M2: the owner's card has Edit and ⋯ (Remove height, Remove
        // details) instead of the no-position node's single removal.
        await page.waitForSelector(OWNER + ' [data-testid="station-card-edit"]');
        assert.strictEqual(await page.locator(OWNER + ' [data-testid="station-card-more"]').count(), 1, 'no ⋯ for the owner');
        assert.strictEqual(await page.locator('[data-testid="acst-remove"]').count(), 0);
      });

      // Review PR#1095 L1: Save tapped before /station answers kept only
      // what was typed. Save now waits for /station, so the approved values
      // are in the body. #1306 M2: Edit (here the deep link &edit=1) is drawn
      // once /station answers, pre-filled with it; there is no Set radio.
      await step(`${run.label}: Save tapped before a slow /station answers still keeps the approved values (L1)`, async () => {
        const STATION = new RegExp('/api/nodes/' + run.rep + '/station$');
        const slow = async (r) => {
          if (r.request().method() !== 'GET') return r.continue();
          await new Promise((res) => setTimeout(res, 3000));
          return r.continue().catch(() => {});
        };
        await page.route(STATION, slow);
        const posts = [];
        const onReq = (r) => { if (r.method() === 'POST' && r.url().endsWith('/station')) posts.push(r.postData() || ''); };
        page.on('request', onReq);
        try {
          await page.goto(nodeUrl + '&edit=1', { waitUntil: 'domcontentloaded' });
          await page.reload({ waitUntil: 'domcontentloaded' });
          await page.waitForSelector(OWNER + ' [data-testid="acst-owner-hint"]');
          // The deep link scrolls the page to the section on its own, 300 ms after
          // it renders; a tap aimed before that scroll lands on the wrong
          // element. Tap once the page is still (tests/e2e-tap.js).
          if (run.phone) await waitForArrivalScroll(page);
          await tapWhenSettled(page, OWNER + ' [data-testid="ac-gain"]').catch(() => page.click(OWNER + ' [data-testid="ac-gain"]'));
          await page.fill(OWNER + ' [data-testid="ac-gain"]', '7');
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
        assert.deepStrictEqual([det.antennaType, det.gainDbi, det.power, det.installation, det.txPowerDbm, det.cableLossDb, det.azimuthDeg, det.beamwidthDeg],
          ['yagi', 7, ['mains'], 'mast', 22, 1.5, 270, 60], posts[0]);
      });

      await step(`${run.label}: the node loses its position`, async () => {
        sql(`UPDATE nodes SET lat = NULL, lon = NULL WHERE public_key = '${run.rep}'`);
        await waitFor('the server sees no position', async () => {
          const n = await api('GET', '/nodes/' + run.rep);
          const node = n.body && (n.body.node || n.body);
          return node && (node.lat == null || node.lat === 0);
        }, 60000);
      });

      await step(`${run.label}: signed-out visitors and strangers get no removal action`, async () => {
        const anon = await newCtx(run, run.theme);
        const p2 = await anon.newPage();
        p2.setDefaultTimeout(20000);
        await p2.goto(nodeUrl, { waitUntil: 'domcontentloaded' });
        await p2.waitForSelector(OWNER + ' .text-muted');
        assert.ok(/no position/.test(await p2.locator(OWNER).textContent()));
        await p2.waitForTimeout(1500);
        assert.strictEqual(await p2.locator('[data-testid="acst-remove"]').count(), 0, 'a visitor gets the action');
        await anon.close();
        const sctx = await newCtx(run, run.theme);
        const p3 = await sctx.newPage();
        p3.setDefaultTimeout(20000);
        await signIn(p3, apiOf(p3), stranger);
        await p3.goto(nodeUrl, { waitUntil: 'domcontentloaded' });
        await p3.reload({ waitUntil: 'domcontentloaded' });
        await p3.waitForSelector(OWNER + ' .text-muted');
        await p3.waitForTimeout(1500);
        assert.strictEqual(await p3.locator('[data-testid="acst-remove"]').count(), 0, 'a stranger gets the action');
        await sctx.close();
      });

      // The flake behind this suite's phone run (Cancel missed at line 288):
      // the node page renders again on its own (the load-time
      // theme-refresh), and each render scrolled back to ?section= 300 ms
      // later, under a tap already aimed. A re-render of the same deep link
      // must leave the page where the reader has it (deep-link-scroll.js).
      await step(`${run.label}: a re-render of the node page does not scroll it back to the section`, async () => {
        await page.goto(nodeUrl, { waitUntil: 'domcontentloaded' });
        await page.reload({ waitUntil: 'domcontentloaded' });
        await page.waitForSelector(OWNER + ' [data-testid="acst-remove"]');
        const settled = () => page.waitForFunction(() => {
          // The section has not moved for 800 ms: the arrival scroll and
          // the load-time re-render are over.
          const a = document.getElementById('node-antenna');
          if (!a) return false;
          const top = Math.round(a.getBoundingClientRect().top), now = performance.now();
          const s = window.__dlsSettle || (window.__dlsSettle = { top, at: now });
          if (s.top !== top) { s.top = top; s.at = now; }
          return now - s.at >= 800;
        }, null, { polling: 100, timeout: 20000 });
        await settled();
        const before = await page.evaluate(() => {
          const top = document.getElementById('node-antenna').getBoundingClientRect().top;
          // Scroll away the way a page script does (no touch, wheel or
          // key): the section's scrolled container goes back to the top.
          let box = document.getElementById('node-antenna').parentElement;
          while (box && box !== document.documentElement && !(box.scrollTop > 0)) box = box.parentElement;
          (box || document.scrollingElement).scrollTop = 0;
          document.getElementById('node-antenna').setAttribute('data-e2e-old', '1');
          return { was: top, now: document.getElementById('node-antenna').getBoundingClientRect().top };
        });
        assert.ok(before.now > before.was + 50, 'scrolling to the top did not move the section: ' + JSON.stringify(before));
        await page.evaluate(() => window.dispatchEvent(new CustomEvent('theme-refresh')));
        await page.waitForFunction(() => {
          const a = document.getElementById('node-antenna');
          return a && !a.hasAttribute('data-e2e-old') && !a.hidden;
        });
        await page.evaluate(() => { window.__dlsSettle = null; });
        await settled(); // a scroll back (300 ms, then smooth) would end inside this window
        const after = await page.evaluate(() => document.getElementById('node-antenna').getBoundingClientRect().top);
        assert.ok(Math.abs(after - before.now) <= 2, 'the re-render scrolled the page from ' + before.now + ' to ' + after);
      });

      await step(`${run.label}: the owner removes the data: Cancel sends nothing, confirming sends one clear-only edit`, async () => {
        await page.goto(nodeUrl, { waitUntil: 'domcontentloaded' });
        await page.reload({ waitUntil: 'domcontentloaded' });
        await page.waitForSelector(OWNER + ' [data-testid="acst-remove"]');
        // The deep link scrolls the page to the section on its own, 300 ms
        // after it renders; a tap aimed before that scroll lands on the wrong
        // element. Tap once the page is still (tests/e2e-tap.js).
        if (run.phone) await waitForArrivalScroll(page);
        assert.ok(/no position/.test(await page.locator(OWNER).textContent()));
        const posts = [];
        const onReq = (r) => { if (r.method() === 'POST') posts.push({ url: r.url(), body: r.postData() || '' }); };
        page.on('request', onReq);
        try {
          await tap(OWNER + ' [data-testid="acst-remove"]');
          await page.waitForSelector(OWNER + ' [data-testid="acst-remove-confirm"]');
          assert.deepStrictEqual(posts, [], 'a POST before the confirmation');
          if (run.phone) {
            const small = await page.evaluate((sel) => [...document.querySelectorAll(sel + ' button')].filter((b) => b.offsetParent && b.getBoundingClientRect().height < 44).map((b) => b.textContent.trim()), OWNER);
            assert.deepStrictEqual(small, [], 'under 44 px: ' + small.join(', '));
          }
          await tap(OWNER + ' [data-testid="acst-remove-cancel"]');
          await page.waitForSelector(OWNER + ' [data-testid="acst-remove"]');
          assert.ok(!(await page.locator('[data-testid="acst-remove-confirm"]').isVisible()), 'Cancel left the confirmation open');
          await page.waitForTimeout(500);
          assert.deepStrictEqual(posts, [], 'Cancel sent something');
          await tap(OWNER + ' [data-testid="acst-remove"]');
          await tap(OWNER + ' [data-testid="acst-remove-confirm"]');
          await page.waitForFunction((sel) => {
            const s = document.querySelector(sel + ' [data-testid="acst-remove-status"]');
            return s && /removed/i.test(s.textContent);
          }, OWNER, { timeout: 30000 });
        } finally { page.off('request', onReq); }
        const station = posts.filter((p) => p.url.endsWith('/station'));
        assert.strictEqual(station.length, 1, JSON.stringify(posts));
        assert.deepStrictEqual(JSON.parse(station[0].body), { clear: true, clearDetails: true });
        assert.ok(!(await page.locator(OWNER + ' [data-testid="acst-remove"]').isVisible()), 'the action stays after removal');
        assert.ok(!(await page.locator(OWNER + ' [data-testid="acst-remove-confirm"]').isVisible()), 'the confirmation stays after removal');
        const h = await api('GET', '/account/nodes/' + run.rep + '/history');
        assert.strictEqual(h.status, 200, JSON.stringify(h));
        const top = h.body.entries.find((e) => e.heightOp === 'clear' && e.detailsOp === 'clear');
        assert.ok(top && top.status === 'approved' && top.inForce, JSON.stringify(h.body.entries));
        if (run.phone) {
          const w = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
          assert.ok(w <= 1, 'scrolls sideways by ' + w + ' px');
        }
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
