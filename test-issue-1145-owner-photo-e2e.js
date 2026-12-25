#!/usr/bin/env node
/* E2E (#1145): a permanent "Upload photo" for signed-in owners, with no
 * upload window, against the real binaries.
 *
 * Starts its own ingestor and server (both built from this repo) on a temp
 * copy of the E2E fixture database with accounts, antenna claims and
 * station details on (photos are on by default), behind the minimal MQTT
 * broker of tests/e2e-real-stack.js. Seeded: two companions (test keys) and
 * eight positioned repeaters; P1145 Mast, P1145 Admin, P1145 Held,
 * P1145 CoHeld and P1145 Advert have approved station details proven 30
 * days ago (outside
 * the 7-day upload window), P1145 Bare, P1145 Desk and P1145 Probation
 * have none. The owners sign in with a signed
 * challenge (done through the API in the page; the sign-in UI has its own
 * suite); their links are written into the copy as the ingestor writes a
 * link proven by an advert (verified) or by an admin login (self-reported).
 *
 *   phone 375x560, light, real taps, cold start on the node page:
 *     1. Mast (verified, details in force): "Upload photo" is there and
 *        enabled without any Save; a tap opens the uploader and the file
 *        picker at once; the photo goes to the owner route (202), the
 *        status reaches "waiting for review" through the ingestor; the
 *        claim-id route refuses the same claim (409: its window is kept);
 *     2. an administrator approves it (the key, as Tools does); the node
 *        page, reloaded, shows the thumbnail in the Station block;
 *     3. Bare (verified, no details): the button is shown disabled with
 *        "Save station details first."; a tap opens nothing;
 *     4. Admin (self-reported link): disabled, told it needs a verified
 *        link;
 *     5. Held (verified, details in force, an open objection on the link:
 *        every edit waits for the administrator; review PR#1148 F1/G1):
 *        the owner saves new details; the permanent button gives way to a
 *        note and an upload bound to the new edit, in the page, after a tap
 *        on Home and Back (no reload) and after a reload; the owner route
 *        answers 409 meanwhile; after the reload the photo goes to that
 *        edit's claim and survives the administrator's approval of the
 *        edit, and the permanent button is back;
 *     5b. CoHeld (details in force, a co-owner's details edit waits: owner
 *        decision 2026-12-04): the neutral note, no button, no upload,
 *        the owner route 409, no owner named;
 *     5c. Advert (details in force, an advert claim with new details
 *        waits: owner decision 2026-12-05): the same neutral note and
 *        409, no photo stored and the details in force untouched; once the
 *        administrator rejects the claim the button is back;
 *     5d. Probation (accounts.probationHours 72, an earlier co-owner, no
 *        details in force; review PR#1148 N2 and C1): "Save station
 *        details first." until the save; the edit waits; after a reload
 *        the note and the upload for it, not "Save station details first.";
 *     after each phone Save the saved line is wholly above the bottom nav,
 *     also once the photo block is drawn (review PR#1148 round 3, H1); under
 *     the objection and probation the owner hint says it waits (N2);
 *     6. 44 px button, no sideways scroll;
 *   desktop 1280x800, dark, mouse:
 *     7. Desk (verified, no details): disabled; the owner saves station
 *        details in the form; the button is enabled at once, and the upload
 *        under "Saved." is not offered twice; an upload, approval and the
 *        thumbnail in the Station block;
 *   signed out:
 *     8. the node page has no owner photo block and asks nothing of
 *        /api/account/nodes/;
 *   and no uncaught page error.
 * #1306 M2: the upload is in the station card's Edit (in place on a
 * desktop, a bottom sheet on a phone); the suite opens the node page with
 * &edit=1, and opens Edit again from the card after a Save closed it. On
 * a phone it waits for the deep link's arrival scroll and rests a finger on
 * the sheet first, which ends the link's 10 s hold on Edit's first field;
 * the Mast step checks the sheet then stays where it was scrolled.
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
const JPEG = require('./tests/jpeg-fixture');

const ROOT = __dirname;
const SERVER_BIN = path.resolve(process.env.CORESCOPE_SERVER_BIN || path.join(ROOT, 'corescope-server'));
const INGESTOR_BIN = path.resolve(process.env.CORESCOPE_INGESTOR_BIN || path.join(ROOT, 'corescope-ingestor'));
const FIXTURE_DB = path.resolve(process.env.FIXTURE_DB || path.join(ROOT, 'test-fixtures', 'e2e-fixture.db'));
const PUBLIC_DIR = path.resolve(process.env.PUBLIC_DIR || path.join(ROOT, 'public'));
const SHOT_DIR = process.env.SCREENSHOT_DIR || '';
const API_KEY = 'e2e-1145-owner-photo-admin-key-0123456789';
const NAME = 'test-issue-1145-owner-photo-e2e.js';
const DAY = 86400000;

const OWNER = '#node-antenna';
const BLOCK = OWNER + ' [data-testid="ac-owner-photo"]';
const OPEN = BLOCK + ' [data-testid="ac-owner-photo-open"]';
const REASON = BLOCK + ' [data-testid="ac-owner-photo-reason"]';
const SEND = BLOCK + ' [data-testid="ac-photo-send"]';
const PSTATUS = BLOCK + ' [data-testid="ac-photo-status"]';
// #1306: the station card shows the cover photo (the /station answer's coverPhotoId) as
// its thumbnail.
const THUMBS = OWNER + ' [data-testid="ac-station"] [data-testid="station-card-thumb"] img';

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

const REP = {
  mast: { pk: '5e' + '11'.repeat(31), name: 'P1145 Mast', lat: 55.711, lon: 12.511, details: 'c1145e2e00000001' },
  bare: { pk: '5e' + '22'.repeat(31), name: 'P1145 Bare', lat: 55.712, lon: 12.512 },
  admin: { pk: '5e' + '33'.repeat(31), name: 'P1145 Admin', lat: 55.713, lon: 12.513, details: 'c1145e2e00000003' },
  desk: { pk: '5e' + '44'.repeat(31), name: 'P1145 Desk', lat: 55.714, lon: 12.514 },
  held: { pk: '5e' + '55'.repeat(31), name: 'P1145 Held', lat: 55.715, lon: 12.515, details: 'c1145e2e00000005' },
  co: { pk: '5e' + '66'.repeat(31), name: 'P1145 CoHeld', lat: 55.716, lon: 12.516, details: 'c1145e2e00000006' },
  prob: { pk: '5e' + '77'.repeat(31), name: 'P1145 Probation', lat: 55.717, lon: 12.517 },
  adv: { pk: '5e' + '88'.repeat(31), name: 'P1145 Advert', lat: 55.718, lon: 12.518, details: 'c1145e2e00000008' },
};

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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'corescope-1145-e2e-'));
  const procs = createProcesses(dir);
  const broker = await startFakeBroker();
  const port = await portFrom(13700);
  const base = 'http://localhost:' + port; // a Secure session cookie needs a secure context
  const db = path.join(dir, 'meshcore.db');
  fs.copyFileSync(FIXTURE_DB, db);
  const owners = { phone: companion(), desk: companion() };
  // Probation on (72 h, review PR#1148 N2): only P1145 Probation has an
  // owner from before the phone owner joined, so no other node's edit waits.
  const cfg = { apiKey: API_KEY, accounts: { enabled: true, companionSignIn: COMPANION_SIGNIN, probationHours: 72 }, antennaClaims: { enabled: true, detailsEnabled: true }, branding: { publicBaseUrl: base } }; // #1172: signature sign-in needs it
  const serverDir = path.join(dir, 'server');
  fs.mkdirSync(serverDir);
  fs.writeFileSync(path.join(serverDir, 'config.json'), JSON.stringify(cfg));
  const ingestorConfig = path.join(dir, 'ingestor.json');
  fs.writeFileSync(ingestorConfig, JSON.stringify(Object.assign({ dbPath: db,
    mqttSources: [{ name: 'e2e', broker: 'mqtt://127.0.0.1:' + broker.port, topics: ['meshcore/#'], connectTimeoutSec: 5 }] }, cfg)));
  const sql = (s) => execFileSync('sqlite3', ['-cmd', '.timeout 5000', db, s], { encoding: 'utf8' }).trim();
  const admin = (m, u) => fetch(base + '/api' + u, { method: m, headers: { 'X-API-Key': API_KEY } })
    .then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) }));

  const pageErrors = [];
  try {
    const ingestor = procs.start('ingestor', INGESTOR_BIN, ['-config', ingestorConfig]);
    await waitFor('ingestor MQTT subscription', () => {
      if (ingestor.exitCode !== null) throw new Error('ingestor exited: see ' + ingestor.logFile);
      return procs.logHas(ingestor, /MQTT \[e2e\] subscribed/);
    }, 60000);
    // The ingestor migrated the copy; the seed rows go in before the server
    // reads its node cache.
    const iso = new Date().toISOString();
    const now = Date.now();
    Object.values(owners).forEach((o, i) => {
      sql(`INSERT INTO nodes (public_key, name, role, last_seen, first_seen, advert_count) VALUES ('${o.pk}', 'E2E 1145 Companion ${i}', 'companion', '${iso}', '${iso}', 1)`);
      seedAccount(sql, o.pk); // #1170 M2: a signature signs in, never creates an account
    });
    for (const r of Object.values(REP)) {
      sql(`INSERT INTO nodes (public_key, name, role, lat, lon, last_seen, first_seen, advert_count) VALUES ('${r.pk}', '${r.name}', 'repeater', ${r.lat}, ${r.lon}, '${iso}', '${iso}', 1)`);
      if (!r.details) continue;
      // Approved station details in force, proven 30 days ago at the
      // node's position: what the ingestor leaves after an advert proof
      // and an approval, long outside the 7-day upload window.
      const proven = now - 30 * DAY;
      sql(`INSERT INTO node_antenna_claims (request_id, pubkey, code, status, created_at, expires_at, proven_at, proof_lat, proof_lon,
             reviewed_at, approved_by, details_op, details_in_force, antenna_type, installation)
           VALUES ('${r.details}', '${r.pk}', 'ABC234', 'approved', ${proven - 60000}, ${proven + DAY}, ${proven}, ${r.lat}, ${r.lon},
             ${proven + 1000}, 'admin', 'set', 1, 'omni', 'mast')`);
    }
    const server = procs.start('server', SERVER_BIN, ['-port', String(port), '-db', db, '-public', PUBLIC_DIR, '-config-dir', serverDir]);
    await waitFor('server health', async () => {
      if (server.exitCode !== null) throw new Error('server exited: see ' + server.logFile);
      return (await fetch(base + '/api/healthz')).ok;
    }, 60000);
    await waitFor('accounts available (session key)', async () => (await (await fetch(base + '/api/account/config')).json()).available, 30000);
    const acfg = await (await fetch(base + '/api/antenna-claims/config')).json();
    assert.ok(acfg.enabled && acfg.detailsEnabled && acfg.photosEnabled === true, 'photos are not on: ' + JSON.stringify(acfg));
    console.log(`\n=== ${NAME} against ${base} ===\n`);

    let linkSeq = 0;
    const link = (owner, rep, tier) => {
      const aid = sql(`SELECT account_id FROM account_identities WHERE pubkey = '${owner.pk}'`);
      assert.ok(/^[0-9a-f]{32}$/.test(aid), 'account of ' + owner.pk.slice(0, 8) + ': ' + aid);
      const id = (++linkSeq).toString(16).padStart(32, 'e');
      const hash = tier === 'verified' ? `'ab12cd34ef567890'` : 'NULL';
      const method = tier === 'verified' ? 'manual' : 'admin_login';
      sql(`INSERT INTO account_node_links (link_id, account_id, pubkey, tier, method, status, proof_hash, created_at)
           VALUES ('${id}', '${aid}', '${rep.pk}', '${tier}', '${method}', 'active', ${hash}, ${Date.now()})`);
      return { id, aid };
    };

    async function newOwnerPage(o) {
      const ctx = await browser.newContext({ viewport: o.vp, hasTouch: !!o.phone, isMobile: !!o.phone });
      await ctx.addInitScript((t) => {
        try {
          if (!sessionStorage.getItem('e2e-init')) {
            sessionStorage.setItem('e2e-init', '1');
            localStorage.setItem('meshcore-theme', t);
            localStorage.setItem('meshcore-user-level', 'experienced');
            for (const h of ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh']) localStorage.setItem('meshcore-gesture-hints-' + h, 'seen');
          }
        } catch (_) {}
      }, o.theme);
      const page = await ctx.newPage();
      page.setDefaultTimeout(20000);
      page.on('pageerror', (e) => pageErrors.push(o.label + ': ' + e.message));
      const api = (method, p, body) => page.evaluate(async ([m, u, b]) => {
        const r = await fetch('/api' + u, { method: m, credentials: 'same-origin', headers: b ? { 'Content-Type': 'application/json' } : {}, body: b ? JSON.stringify(b) : undefined });
        return { status: r.status, body: await r.json().catch(() => null) };
      }, [method, p, body]);
      const tap = (sel) => (o.phone ? tapWhenSettled(page, sel) : page.click(sel));
      const shot = async (n) => {
        if (!SHOT_DIR) return;
        await page.waitForTimeout(300);
        await page.locator(OWNER).screenshot({ path: path.join(SHOT_DIR, n + '.png') });
      };
      return { ctx, page, api, tap, shot, phone: !!o.phone };
    }

    async function signIn(p, me) {
      await p.page.goto(base + '/#/home', { waitUntil: 'domcontentloaded' });
      await signInSigned(p.api, me); // #1170 M2: the account is seeded
    }

    // openNode opens the node page with the owner's Edit open (#1306 M2:
    // &edit=1; the photo block is in Edit, a bottom sheet on a phone).
    async function openNode(p, rep, what) {
      // A cold start: the account (and its links) is read once per page
      // load, and a hash change alone is no load.
      await p.page.goto(base + '/#/nodes/' + rep.pk + '?section=node-antenna&edit=1', { waitUntil: 'domcontentloaded' });
      await p.page.reload({ waitUntil: 'domcontentloaded' });
      await p.page.waitForSelector(OWNER + ' [data-testid="acst-owner-hint"]', { timeout: 30000 });
      await p.page.waitForSelector(BLOCK + ':not([hidden]) [data-testid="' + (what || 'ac-owner-photo-open') + '"]', { timeout: 15000 });
      // The deep link's arrival scroll runs 300 ms after the page renders,
      // then holds the focused field (Edit's first) in place for 10 s,
      // until the reader touches, clicks, scrolls a wheel or types
      // (deep-link-scroll.js, nodes.js). On a phone that field is in the
      // sheet, so the hold scrolls the sheet back to it, and a button the
      // tap helper centred lower down (Upload photo) can be scrolled away
      // before the tap lands (CI after #1348). Wait for the arrival
      // scroll, then rest a finger on the sheet, as an owner does before
      // swiping down to the button: that ends the hold.
      await waitForArrivalScroll(p.page);
      if (p.phone) {
        const b = await p.page.locator(OWNER + ' [data-testid="station-edit-sheet"][open]').boundingBox();
        await p.page.touchscreen.tap(b.x + 6, b.y + 6);
        await waitForArrivalScroll(p.page);
      }
    }

    // openCard opens the node page with the station card (no Edit).
    async function openCard(p, rep) {
      await p.page.goto(base + '/#/nodes/' + rep.pk + '?section=node-antenna', { waitUntil: 'domcontentloaded' });
      await p.page.reload({ waitUntil: 'domcontentloaded' });
      await p.page.waitForSelector(OWNER + ' [data-testid="station-card-edit"]', { timeout: 30000 });
    }

    // reopenEdit opens Edit from the card again after a Save closed it.
    async function reopenEdit(p, what) {
      await p.page.waitForSelector(OWNER + ' [data-testid="station-card-edit"]', { timeout: 30000 });
      await p.tap(OWNER + ' [data-testid="station-card-edit"]');
      await p.page.waitForSelector(BLOCK + ':not([hidden]) [data-testid="' + (what || 'ac-owner-photo-open') + '"]', { timeout: 15000 });
    }

    // expectHeld: the photo block while an owner's details edit waits for
    // review (review PR#1148 G1). No "Upload photo"; a note; for the
    // viewer's own held details set (claimId) exactly one upload, bound to
    // it, else none and the neutral note naming nobody.
    const HELD_HOST = BLOCK + ' [data-testid="ac-owner-photo-host"]';
    async function expectHeld(p, claimId, label) {
      await p.page.waitForSelector(BLOCK + ':not([hidden]) [data-testid="ac-owner-photo-note"]', { timeout: 15000 });
      if (claimId) await p.page.waitForSelector(HELD_HOST + ' [data-testid="ac-photo-choose"]', { timeout: 15000 });
      assert.strictEqual(await p.page.locator(OPEN).count(), 0, label + ': "Upload photo" while an edit waits for review');
      const note = await p.page.textContent(BLOCK + ' [data-testid="ac-owner-photo-note"]');
      assert.ok(/administrator/i.test(note), label + ': ' + note);
      assert.ok(!/save station details first/i.test(await p.page.textContent(BLOCK)), label + ': says "Save station details first."');
      assert.ok(!/co-owner/i.test(note), label + ': the note names an owner: ' + note);
      const uploads = await p.page.$$eval(OWNER + ' [data-testid="ac-photo-upload"]', (x) => x.length);
      if (claimId) {
        assert.strictEqual(await p.page.getAttribute(HELD_HOST, 'data-claim-id'), claimId, label + ': the upload is bound to the held edit');
        assert.strictEqual(uploads, 1, label + ': uploads ' + uploads);
      } else {
        assert.strictEqual(note.trim(), 'Station details for this node wait for the administrator. A photo can be added once they are decided.', label);
        assert.strictEqual(uploads, 0, label + ': uploads ' + uploads);
      }
    }

    // noScrollAnchoring turns Chromium's scroll anchoring off in the page
    // until the next load. It hides the bug savedLineInView looks for, where
    // it works at all: on CI it did not (review PR#1148 round 3, H1), and a
    // browser without it moves the line whenever a block above it grows.
    const noScrollAnchoring = (p) => p.page.addStyleTag({ content: '* { overflow-anchor: none !important; }' });

    // savedLineInView: after a Save on the phone the "Saved." / "Sent to the
    // administrator" line is wholly between the top bar and the bottom nav,
    // also once the photo block above the form (drawn after the change log)
    // has grown (review PR#1148 round 3, H1). Called after the photo block
    // is drawn.
    async function savedLineInView(p, label) {
      const where = () => p.page.evaluate((sel) => {
        const r = document.querySelector(sel + ' [data-testid="ac-form-status"]').getBoundingClientRect();
        const top = document.querySelector('.top-nav');
        const nav = document.querySelector('.bottom-nav');
        const navR = nav && nav.getBoundingClientRect();
        return { top: r.top, bottom: r.bottom, height: r.height, barBottom: top ? top.getBoundingClientRect().bottom : 0,
          navTop: navR && navR.height ? navR.top : null, vh: window.innerHeight };
      }, OWNER);
      const ok = (w) => w.height > 0 && w.navTop != null && w.top >= w.barBottom && w.bottom <= w.navTop;
      // Let a scroll the page started settle; the line must not need a tap.
      await waitFor(label + ': the saved line in view', async () => ok(await where()), 3000).catch(() => {});
      await p.page.waitForTimeout(300);
      const w = await where();
      assert.ok(ok(w), label + ': the saved line is not wholly above the bottom nav at 375x560: ' + JSON.stringify(w));
    }

    // hintWaits: under an objection or probation the owner hint does not
    // promise "used straight away" (review PR#1148 round 3, N2).
    async function hintWaits(p, label) {
      const sel = OWNER + ' [data-testid="acst-owner-hint"]';
      await p.page.waitForFunction((s) => /waits for the administrator/.test((document.querySelector(s) || {}).textContent || ''), sel, { timeout: 15000 })
        .catch(() => {});
      const hint = await p.page.textContent(sel);
      assert.ok(/waits for the administrator/.test(hint) && !/straight away/.test(hint), label + ': hint ' + hint);
    }

    // ownerRouteStatus POSTs a small JPEG to the owner route from the page.
    const ownerRouteStatus = (p, rep) => p.page.evaluate(async ([pk]) => {
      const c = document.createElement('canvas'); c.width = 32; c.height = 24;
      const blob = await new Promise((res) => c.toBlob(res, 'image/jpeg', 0.9));
      const resp = await fetch('/api/account/nodes/' + pk + '/photo', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'image/jpeg' }, body: blob });
      return { status: resp.status, body: await resp.text() };
    }, [rep.pk]);

    // A co-owner account with an active verified link to rep, joined
    // joinedAgo ms ago (written as the ingestor writes them).
    let coSeq = 0;
    const coOwner = (rep, joinedAgo) => {
      const aid = (++coSeq).toString(16).padStart(32, 'c');
      const t = Date.now() - joinedAgo;
      sql(`INSERT INTO accounts (account_id, created_at, last_login_at) VALUES ('${aid}', ${t}, ${t})`);
      const lid = (coSeq).toString(16).padStart(32, 'd');
      sql(`INSERT INTO account_node_links (link_id, account_id, pubkey, tier, method, status, proof_hash, created_at)
           VALUES ('${lid}', '${aid}', '${rep.pk}', 'verified', 'manual', 'active', 'ab12cd34ef567890', ${t})`);
      return { aid, lid };
    };

    // upload chooses a photo through the open button (one tap opens the
    // picker), sends it and returns the photo id once the ingestor has it
    // pending.
    async function upload(p, rep, w, h) {
      const jpeg = await JPEG.makeJpeg(p.page, w, h, 0.9);
      const posted = p.page.waitForResponse((r) => r.request().method() === 'POST' && /\/api\/(account\/nodes|antenna-claims\/requests)\/[^/]+\/photo$/.test(r.url()), { timeout: 30000 });
      // A failed tap below must not leave this promise unhandled: that ends
      // node before the stack's cleanup and leaves the server running.
      posted.catch(() => {});
      const chooser = p.page.waitForEvent('filechooser', { timeout: 10000 });
      chooser.catch(() => {});
      await p.tap(OPEN);
      const picked = await chooser.catch(async (e) => {
        const mounted = !!(await p.page.$(BLOCK + ' [data-testid="ac-photo-upload"]'));
        throw new Error('no file picker from the tap (uploader mounted: ' + mounted + '): ' + e.message);
      });
      await picked.setFiles({ name: 'mast.jpg', mimeType: 'image/jpeg', buffer: jpeg });
      await p.page.waitForSelector(SEND + ':visible:enabled', { timeout: 15000 });
      assert.ok(await p.page.isHidden(OPEN), 'the open button stays next to the uploader');
      await p.tap(SEND);
      const resp = await posted;
      assert.strictEqual(new URL(resp.url()).pathname, '/api/account/nodes/' + rep.pk + '/photo', 'the owner route');
      assert.strictEqual(resp.status(), 202, 'upload: ' + (await resp.text()));
      const photoId = (await resp.json()).photoId;
      assert.ok(/^[0-9a-f]{16}$/.test(photoId || ''), 'photo id ' + photoId);
      await p.page.waitForFunction((s) => /waiting for review/i.test((document.querySelector(s) || {}).textContent || ''), PSTATUS, { timeout: 30000 });
      assert.strictEqual((await p.api('GET', '/antenna-claims/photos/' + photoId)).body.status, 'pending');
      return photoId;
    }

    async function approveAndSee(p, rep, photoId) {
      const st = await p.api('GET', '/nodes/' + rep.pk + '/station');
      assert.ok(!(st.body.photos || []).length, 'public before review: ' + JSON.stringify(st.body));
      const ok = await admin('POST', '/admin/antenna-claims/photos/' + photoId + '/approve');
      assert.strictEqual(ok.status, 202, JSON.stringify(ok));
      // The server's claim snapshot lives 30 s.
      await waitFor('the approved photo on /station', async () => ((await p.api('GET', '/nodes/' + rep.pk + '/station')).body.photos || []).some((x) => x.id === photoId), 45000);
      await openCard(p, rep);
      await p.page.waitForSelector(THUMBS, { timeout: 15000 });
      const src = await p.page.getAttribute(THUMBS, 'src');
      assert.ok(src.includes('/api/nodes/' + rep.pk + '/photo/' + photoId + '.jpg'), 'thumbnail ' + src);
      await p.page.waitForFunction((s) => { const i = document.querySelector(s); return i && i.complete && i.naturalWidth > 0; }, THUMBS, { timeout: 15000 });
    }

    // ── Phone ──────────────────────────────────────────────────────────
    {
      const p = await newOwnerPage({ label: '375x560 light', vp: { width: 375, height: 560 }, theme: 'light', phone: true });
      await step('375x560: sign in; verified links to Mast and Bare, a self-reported one to Admin', async () => {
        await signIn(p, owners.phone);
        link(owners.phone, REP.mast, 'verified');
        link(owners.phone, REP.bare, 'verified');
        link(owners.phone, REP.admin, 'self_reported');
      });

      let photoId = '';
      await step('375x560: Mast — "Upload photo" enabled without any Save; one tap opens the picker; the owner route takes it and it waits for review', async () => {
        await openNode(p, REP.mast);
        assert.ok(await p.page.isEnabled(OPEN), 'the button is disabled');
        assert.strictEqual((await p.page.textContent(OPEN)).trim(), 'Upload photo');
        assert.strictEqual(await p.page.locator(REASON).count(), 0, 'a reason next to an enabled button');
        assert.strictEqual(await p.page.locator(OWNER + ' [data-testid="ac-owner-photo-host"]').count(), 0, 'the "Saved." upload without a Save');
        // #1306 M2: the upload is in Edit, under its fields.
        const order = await p.page.evaluate((o) => {
          const kids = [...document.querySelector(o + ' [data-testid="ac-edit"]').children];
          return [kids.findIndex((k) => k.matches('.ac-edit-body')), kids.findIndex((k) => k.matches('[data-testid="ac-owner-photo"]'))];
        }, OWNER);
        assert.ok(order[0] >= 0 && order[1] === order[0] + 1, 'the button sits under the Edit fields: ' + order);
        // The sheet stays where it was scrolled to the button: the deep
        // link's hold has let go (openNode), so nothing scrolls it back
        // under the tap.
        const openY = () => p.page.evaluate((s) => Math.round(document.querySelector(s).getBoundingClientRect().y), OPEN);
        await p.page.evaluate((s) => document.querySelector(s).scrollIntoView({ block: 'center' }), OPEN);
        const y0 = await openY();
        await p.page.waitForTimeout(800);
        assert.strictEqual(await openY(), y0, 'the sheet was scrolled away from Upload photo');
        await p.shot('1145-1-phone-enabled');
        photoId = await upload(p, REP.mast, 1200, 900);
        await p.shot('1145-2-phone-pending');
      });

      await step('375x560: the claim-id route keeps its window: 409 for the same 30-day-old claim', async () => {
        const r = await p.page.evaluate(async ([id]) => {
          const c = document.createElement('canvas'); c.width = 32; c.height = 24;
          const blob = await new Promise((res) => c.toBlob(res, 'image/jpeg', 0.9));
          const resp = await fetch('/api/antenna-claims/requests/' + id + '/photo', { method: 'POST', headers: { 'Content-Type': 'image/jpeg' }, body: blob });
          return resp.status;
        }, [REP.mast.details]);
        assert.strictEqual(r, 409);
      });

      await step('375x560: an administrator approves it; the reloaded node page shows the thumbnail in the Station block', async () => {
        assert.ok(photoId, 'no photo from the step before');
        await approveAndSee(p, REP.mast, photoId);
        await p.shot('1145-3-phone-thumbnail');
      });

      await step('375x560: Bare — shown disabled with "Save station details first."; a tap opens nothing', async () => {
        await openNode(p, REP.bare);
        assert.ok(await p.page.isDisabled(OPEN), 'enabled without station details');
        assert.strictEqual((await p.page.textContent(REASON)).trim(), 'Save station details first.');
        assert.strictEqual(await p.page.getAttribute(OPEN, 'aria-describedby'), await p.page.getAttribute(REASON, 'id'));
        let chooser = false;
        const on = () => { chooser = true; };
        p.page.on('filechooser', on);
        const box = await p.page.locator(OPEN).boundingBox();
        await p.page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
        await p.page.waitForTimeout(500);
        p.page.off('filechooser', on);
        assert.ok(!chooser, 'a disabled button opened the picker');
        assert.strictEqual(await p.page.locator(BLOCK + ' [data-testid="ac-photo-upload"]').count(), 0);
        await p.shot('1145-4-phone-disabled');
      });

      await step('375x560: Admin (self-reported link) — disabled, told a verified link is needed', async () => {
        await openNode(p, REP.admin);
        assert.ok(await p.page.isDisabled(OPEN));
        assert.ok(/verified link/i.test(await p.page.textContent(REASON)), await p.page.textContent(REASON));
      });

      // Held (review PR#1148 F1/G1): set by the save step, read by the
      // later ones.
      let heldId = '';
      await step('375x560: Held (open objection) — the saved edit waits for review; the permanent button gives way to a note and the upload for the new edit', async () => {
        const l = link(owners.phone, REP.held, 'verified');
        // An open objection on the link: the ingestor stores every edit of
        // it proven and flagged, waiting for the administrator
        // (cmd/ingestor/accounts_station.go). Only link_id and status
        // count (account.ObjectedSQL); by_account must be an account.
        sql(`INSERT INTO link_objections (objection_id, link_id, by_account, reason, status, created_at)
             VALUES ('${'0b'.repeat(16)}', '${l.id}', '${l.aid}', 'other', 'open', ${Date.now()})`);
        await openNode(p, REP.held);
        assert.ok(await p.page.isEnabled(OPEN), 'details in force and nothing waiting: the permanent button is enabled');
        await hintWaits(p, 'objection');
        await p.page.selectOption(OWNER + ' [data-testid="ac-antenna-type"]', 'omni');
        await p.page.selectOption(OWNER + ' [data-testid="ac-installation"]', 'roof');
        await noScrollAnchoring(p);
        await p.tap(OWNER + ' [data-testid="ac-submit"]');
        await p.page.waitForFunction((sel) => /^Sent to the administrator\./.test((document.querySelector(sel + ' [data-testid="ac-form-status"]') || {}).textContent || ''), OWNER, { timeout: 30000 });
        heldId = sql(`SELECT request_id FROM node_antenna_claims WHERE pubkey = '${REP.held.pk}' AND request_id != '${REP.held.details}' ORDER BY created_at DESC LIMIT 1`);
        assert.ok(/^[0-9a-f]{16}$/.test(heldId), 'the new edit: ' + heldId);
        assert.strictEqual(sql(`SELECT status || ',' || details_in_force FROM node_antenna_claims WHERE request_id = '${heldId}'`), 'proven,0', 'the edit waits for review');
        // Save closed Edit (#1306 M2): the line first, then Edit again.
        await savedLineInView(p, 'held, after Save');
        await reopenEdit(p, 'ac-owner-photo-note');
        await expectHeld(p, heldId, 'in the page');
        await p.shot('1145-4b-phone-review');
      });

      await step('375x560: Held — away and back without a reload (a tap on Home, then Back): still the note and the upload for the held edit (review PR#1148 G1)', async () => {
        assert.ok(heldId, 'no held edit from the step before');
        await p.page.evaluate(() => { window.__e2e1145NoReload = true; });
        // Edit is a modal sheet on a phone (#1306 M2): close it to leave.
        await p.tap(OWNER + ' [data-testid="ac-edit-cancel"]');
        await p.page.waitForSelector(OWNER + ' [data-testid="station-edit-sheet"]', { state: 'detached' });
        await p.tap('.bottom-nav [data-route="home"]');
        await p.page.waitForFunction(() => /^#\/home/.test(location.hash) && !document.querySelector('#node-antenna'), null, { timeout: 15000 });
        await p.page.goBack();
        await reopenEdit(p, 'ac-owner-photo-note');
        assert.ok(await p.page.evaluate(() => window.__e2e1145NoReload === true), 'the page reloaded');
        await expectHeld(p, heldId, 'after Home and Back');
      });

      await step('375x560: Held — after a reload: still the note and the upload for the held edit; the owner route answers 409 (review PR#1148 G1)', async () => {
        await openNode(p, REP.held, 'ac-owner-photo-note');
        await expectHeld(p, heldId, 'after a reload');
        const r = await ownerRouteStatus(p, REP.held);
        assert.strictEqual(r.status, 409, 'owner route while the edit waits: ' + JSON.stringify(r));
        assert.ok(/wait for the administrator/.test(r.body), r.body);
        assert.strictEqual(sql(`SELECT COUNT(*) FROM node_claim_photos WHERE pubkey = '${REP.held.pk}'`), '0', 'a photo was stored');
      });

      await step('375x560: Held — after the reload the photo goes to the held edit and survives its approval', async () => {
        assert.ok(heldId, 'no held edit from the step before');
        const jpeg = await JPEG.makeJpeg(p.page, 1000, 750, 0.9);
        const posted = p.page.waitForResponse((r) => r.request().method() === 'POST' && /\/photo$/.test(r.url()), { timeout: 30000 });
        posted.catch(() => {});
        await p.page.waitForSelector(HELD_HOST + ' [data-testid="ac-photo-choose"]', { timeout: 15000 });
        const chooser = p.page.waitForEvent('filechooser', { timeout: 10000 });
        chooser.catch(() => {});
        await p.tap(HELD_HOST + ' [data-testid="ac-photo-choose"]');
        await (await chooser).setFiles({ name: 'roof.jpg', mimeType: 'image/jpeg', buffer: jpeg });
        await p.page.waitForSelector(HELD_HOST + ' [data-testid="ac-photo-send"]:visible:enabled', { timeout: 15000 });
        await p.tap(HELD_HOST + ' [data-testid="ac-photo-send"]');
        const resp = await posted;
        assert.strictEqual(new URL(resp.url()).pathname, '/api/antenna-claims/requests/' + heldId + '/photo', 'the new edit\'s claim route');
        assert.strictEqual(resp.status(), 202, 'upload: ' + (await resp.text()));
        const photoId = (await resp.json()).photoId;
        await p.page.waitForFunction((s) => /waiting for review/i.test((document.querySelector(s) || {}).textContent || ''), HELD_HOST + ' [data-testid="ac-photo-status"]', { timeout: 30000 });
        assert.strictEqual(sql(`SELECT request_id FROM node_claim_photos WHERE photo_id = '${photoId}'`), heldId, 'the photo is on the new edit');
        // The administrator approves the edit: the old details go out of
        // force, the photo stays (it went with the new ones).
        const ok = await admin('POST', '/admin/antenna-claims/' + heldId + '/approve');
        assert.strictEqual(ok.status, 202, JSON.stringify(ok));
        await waitFor('the new edit in force', () => sql(`SELECT details_in_force FROM node_antenna_claims WHERE request_id = '${heldId}'`) === '1', 30000);
        const st = await p.api('GET', '/antenna-claims/photos/' + photoId);
        assert.strictEqual(st.status, 200, 'the photo after the edit was approved: ' + JSON.stringify(st));
        assert.strictEqual(st.body.status, 'pending');
        // Decided: the permanent button is back.
        await openNode(p, REP.held);
        assert.ok(await p.page.isEnabled(OPEN));
      });

      await step('375x560: CoHeld — a co-owner\'s details edit waits for review: the neutral note, no button, no upload, the owner route 409 (owner decision 2026-12-04)', async () => {
        const co = coOwner(REP.co, 10 * DAY);
        link(owners.phone, REP.co, 'verified');
        // The co-owner's edit as the ingestor stores one under review.
        const t = Date.now() - 60000;
        sql(`INSERT INTO node_antenna_claims (request_id, pubkey, code, status, created_at, expires_at, proven_at, proof_lat, proof_lon,
               needs_review, details_op, antenna_type, via, account_id, link_id)
             VALUES ('c1145e2e000000c6', '${REP.co.pk}', '', 'proven', ${t}, ${t}, ${t}, ${REP.co.lat}, ${REP.co.lon}, 1, 'set', 'yagi', 'link', '${co.aid}', '${co.lid}')`);
        await openNode(p, REP.co, 'ac-owner-photo-note');
        await expectHeld(p, '', 'a co-owner\'s held edit');
        assert.strictEqual(await p.page.locator(OWNER + ' [data-testid="ac-owner-photo-host"]').count(), 0, 'an upload for another owner\'s edit');
        const r = await ownerRouteStatus(p, REP.co);
        assert.strictEqual(r.status, 409, JSON.stringify(r));
        assert.ok(!r.body.includes(co.aid) && !/co-owner/i.test(r.body), r.body);
        await p.shot('1145-4c-phone-coowner-held');
      });

      await step('375x560: Advert — an advert claim with new details waits for review: the neutral note, no button, no upload, the owner route 409, no photo lost (owner decision 2026-12-05)', async () => {
        link(owners.phone, REP.adv, 'verified');
        // An anonymous advert claim as the ingestor stores one proven and
        // waiting: via NULL, no account.
        const t = Date.now() - 60000;
        const advId = 'c1145e2e000000a8';
        sql(`INSERT INTO node_antenna_claims (request_id, pubkey, code, status, created_at, expires_at, proven_at, proof_lat, proof_lon,
               details_op, antenna_type, installation)
             VALUES ('${advId}', '${REP.adv.pk}', 'QM7KX9', 'proven', ${t}, ${t + DAY}, ${t}, ${REP.adv.lat}, ${REP.adv.lon}, 'set', 'yagi', 'roof')`);
        await openNode(p, REP.adv, 'ac-owner-photo-note');
        await expectHeld(p, '', 'a held advert claim');
        assert.strictEqual(await p.page.locator(OWNER + ' [data-testid="ac-owner-photo-host"]').count(), 0, 'an upload for the advert claim');
        const r = await ownerRouteStatus(p, REP.adv);
        assert.strictEqual(r.status, 409, JSON.stringify(r));
        assert.ok(/wait for the administrator/.test(r.body), r.body);
        assert.strictEqual(sql(`SELECT COUNT(*) FROM node_claim_photos WHERE pubkey = '${REP.adv.pk}'`), '0', 'a photo was stored');
        assert.strictEqual(sql(`SELECT details_in_force FROM node_antenna_claims WHERE request_id = '${REP.adv.details}'`), '1', 'the details in force');
        await p.shot('1145-4e-phone-advert-held');
        // The administrator rejects the claim: the permanent button is back.
        const no = await admin('POST', '/admin/antenna-claims/' + advId + '/reject');
        assert.strictEqual(no.status, 202, JSON.stringify(no));
        await waitFor('the advert claim rejected', () => sql(`SELECT status FROM node_antenna_claims WHERE request_id = '${advId}'`) === 'rejected', 30000);
        await openNode(p, REP.adv);
        assert.ok(await p.page.isEnabled(OPEN), 'the button after the rejection');
      });

      let probId = '';
      await step('375x560: Probation, no details in force yet — "Save station details first." until the owner saves; the edit waits for review (review PR#1148 N2)', async () => {
        coOwner(REP.prob, 10 * DAY);
        link(owners.phone, REP.prob, 'verified');
        await openNode(p, REP.prob);
        assert.ok(await p.page.isDisabled(OPEN));
        await hintWaits(p, 'probation');
        assert.strictEqual((await p.page.textContent(REASON)).trim(), 'Save station details first.');
        await p.page.selectOption(OWNER + ' [data-testid="ac-antenna-type"]', 'omni');
        await p.page.selectOption(OWNER + ' [data-testid="ac-installation"]', 'mast');
        await noScrollAnchoring(p);
        await p.tap(OWNER + ' [data-testid="ac-submit"]');
        await p.page.waitForFunction((sel) => /^Sent to the administrator\. You joined a node that already had an owner/.test((document.querySelector(sel + ' [data-testid="ac-form-status"]') || {}).textContent || ''), OWNER, { timeout: 30000 });
        probId = sql(`SELECT request_id FROM node_antenna_claims WHERE pubkey = '${REP.prob.pk}' ORDER BY created_at DESC LIMIT 1`);
        assert.strictEqual(sql(`SELECT status || ',' || details_in_force FROM node_antenna_claims WHERE request_id = '${probId}'`), 'proven,0', 'the edit waits for review');
        await savedLineInView(p, 'probation, after Save');
        await reopenEdit(p, 'ac-owner-photo-note');
        await expectHeld(p, probId, 'probation, in the page');
      });

      await step('375x560: Probation — after a reload: the note and the upload for the held edit, not "Save station details first." (review PR#1148 G1 C1, N2)', async () => {
        assert.ok(probId, 'no held edit from the step before');
        await openNode(p, REP.prob, 'ac-owner-photo-note');
        await expectHeld(p, probId, 'probation, after a reload');
        assert.ok(/You joined a node that already had an owner/.test(await p.page.textContent(OWNER)), 'the probation line');
        const r = await ownerRouteStatus(p, REP.prob);
        assert.strictEqual(r.status, 409, JSON.stringify(r));
        await p.shot('1145-4d-phone-probation-reload');
      });
      await step('375x560: 44 px button, no sideways scroll', async () => {
        await openNode(p, REP.mast);
        const h = (await p.page.locator(OPEN).boundingBox()).height;
        assert.ok(h >= 44, 'button ' + h + ' px');
        const w = await p.page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
        assert.ok(w <= 1, 'scrolls sideways by ' + w + ' px');
      });
      await p.ctx.close();
    }

    // ── Desktop ────────────────────────────────────────────────────────
    {
      const p = await newOwnerPage({ label: '1280x800 dark', vp: { width: 1280, height: 800 }, theme: 'dark', phone: false });
      await step('1280x800: Desk — disabled until the owner saves station details, then enabled at once; no second upload under "Saved."', async () => {
        await signIn(p, owners.desk);
        link(owners.desk, REP.desk, 'verified');
        await openNode(p, REP.desk);
        assert.ok(await p.page.isDisabled(OPEN), 'enabled without station details');
        await p.page.selectOption(OWNER + ' [data-testid="ac-antenna-type"]', 'omni');
        await p.page.selectOption(OWNER + ' [data-testid="ac-installation"]', 'mast');
        await p.page.click(OWNER + ' [data-testid="ac-submit"]');
        await p.page.waitForFunction((sel) => /^Saved\./.test((document.querySelector(sel + ' [data-testid="ac-form-status"]') || {}).textContent || ''), OWNER, { timeout: 30000 });
        // Save closed Edit (#1306 M2): Edit again, the button enabled at once.
        await reopenEdit(p);
        await p.page.waitForSelector(OPEN + ':enabled', { timeout: 15000 });
        assert.strictEqual(await p.page.locator(REASON).count(), 0);
        assert.strictEqual(await p.page.locator(OWNER + ' [data-testid="ac-owner-photo-host"]').count(), 0, 'a second upload under "Saved."');
        assert.strictEqual(await p.page.$$eval(OWNER + ' [data-testid="ac-photo-upload"]', (l) => l.length), 0);
        await p.shot('1145-5-desktop-enabled');
      });
      await step('1280x800: upload, approval, thumbnail in the Station block', async () => {
        const id = await upload(p, REP.desk, 640, 480);
        await approveAndSee(p, REP.desk, id);
        await p.shot('1145-6-desktop-thumbnail');
      });
      await p.ctx.close();
    }

    // ── Signed out ─────────────────────────────────────────────────────
    await step('signed out: no owner photo block and nothing asked of /api/account/nodes/', async () => {
      const ctx = await browser.newContext({ viewport: { width: 375, height: 560 }, hasTouch: true, isMobile: true });
      const page = await ctx.newPage();
      page.on('pageerror', (e) => pageErrors.push('signed out: ' + e.message));
      const asked = [];
      page.on('request', (r) => { if (/\/api\/account\/nodes\//.test(r.url())) asked.push(r.url()); });
      await page.goto(base + '/#/nodes/' + REP.mast.pk + '?section=node-antenna', { waitUntil: 'domcontentloaded' });
      await page.waitForSelector(OWNER + ' [data-testid="ac-station"]:not([hidden])', { timeout: 30000 });
      await page.waitForSelector(THUMBS, { timeout: 15000 });
      await page.waitForTimeout(1000);
      assert.ok(await page.isHidden(BLOCK), 'the owner block is visible signed out');
      assert.strictEqual(await page.locator(OPEN).count(), 0);
      assert.deepStrictEqual(asked, []);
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
