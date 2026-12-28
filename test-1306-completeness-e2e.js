#!/usr/bin/env node
/* E2E (#1306 M3): the owner's completeness meter and chips on the node
 * page's station card, against the real binaries.
 *
 * Starts its own ingestor and server (both built from this repo) on a temp
 * copy of the E2E fixture database with accounts (companion sign-in),
 * antenna claims, station details and photos on, and the hidden name
 * prefix "private-" (#1023), behind the minimal MQTT broker of
 * tests/e2e-real-stack.js. Seeded before the server starts, each repeater
 * verified-linked to the owner's account and on the owner's My nodes:
 *   P1306M Four   heltec-v3, omni, solar + battery with 20 W and no Wh, an
 *                 owner height, no photo: 4 of 6 (battery, photo missing);
 *   P1306M Mains  omni on mains, an owner height: 4 of 6 (hardware, photo
 *                 missing; no battery and no solar chip, decision 5);
 *   P1306M Two    yagi on battery, no Wh, no height: 2 of 6;
 *   P1306M Full   everything and an approved photo: 6 of 6;
 *   P1306M Save   as Four, for the one Save;
 *   private-1306m positioned, hidden by name prefix, linked, with details;
 *   two companions with accounts: the owner, and a stranger who owns
 *   nothing.
 * The server runs without the terrain profile, so /antenna answers 503;
 * the owner height is answered in the browser in the shape of
 * GET /api/nodes/{pk}/antenna, from the same seeded heights the server
 * reads for My Mesh's summary. Nothing else is stubbed: My Mesh's summary,
 * /station and the Save are the real server and ingestor.
 *
 *   1280x800 and 375x560 (touch), light and dark:
 *     1. the owner on Four: "Station details 4 of 6" under the card header,
 *        a progressbar at 4, the Battery size and Photo chips (44 px), Edit
 *        filled; /station and /antenna asked once each (+0 requests); no
 *        sideways scroll;
 *     2. the Battery chip opens Edit at the Wh field: in place on a
 *        desktop, in the bottom sheet on a phone; &edit=1 written, no
 *        field=; still focused 1.2 s later; no page reload (no new node,
 *        /station or /antenna request); Cancel (Esc on a phone) brings the
 *        card and its meter back;
 *     3. Full: no meter and a quiet Edit (decisions 3 and 4);
 *   desktop light / phone dark:
 *     4. Mains: no battery and no solar chip; Two: 2 of 6 with four chips;
 *     5. one count: My Mesh's meter and the node page's meter agree for
 *        every seeded node (label, value and chips);
 *   desktop light:
 *     6. the Battery chip, a Wh typed and saved: the meter is 5 of 6 with
 *        only the Photo chip, with no reload;
 *   privacy (desktop light, phone dark):
 *     7. signed out and a signed-in stranger see the card unchanged: no
 *        meter, no chip and no Edit;
 *     8. a hidden identity the owner is linked to: the node page is the
 *        404, no meter;
 *   and no uncaught page error.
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
const { tapWhenSettled } = require('./tests/e2e-tap');
const JPEG = require('./tests/jpeg-fixture');

const ROOT = __dirname;
const SERVER_BIN = path.resolve(process.env.CORESCOPE_SERVER_BIN || path.join(ROOT, 'corescope-server'));
const INGESTOR_BIN = path.resolve(process.env.CORESCOPE_INGESTOR_BIN || path.join(ROOT, 'corescope-ingestor'));
const FIXTURE_DB = path.resolve(process.env.FIXTURE_DB || path.join(ROOT, 'test-fixtures', 'e2e-fixture.db'));
const PUBLIC_DIR = path.resolve(process.env.PUBLIC_DIR || path.join(ROOT, 'public'));
const SHOT_DIR = process.env.SCREENSHOT_DIR || '';
const NAME = 'test-1306-completeness-e2e.js';
const DAY = 86400000;
const API_KEY = 'e2e-1306-completeness-admin-key-0123456';

const SECTION = '#node-antenna[data-testid="antenna-claim"]';
const CARD = SECTION + ' [data-testid="station-card"]';
const METER = CARD + ' [data-testid="sc-meter"]';
const EDIT_BTN = CARD + ' [data-testid="station-card-edit"]';
const PANEL = SECTION + ' [data-testid="ac-edit"]';
const SHEET = SECTION + ' [data-testid="station-edit-sheet"]';
const APPROVED_AT = Date.UTC(2026, 11, 13, 12);
const PHOTO = { id: '1306e3a000000001', w: 800, h: 600 };

const COMBOS = [
  { label: 'desktop-light', vp: { width: 1280, height: 800 }, theme: 'light' },
  { label: 'desktop-dark', vp: { width: 1280, height: 800 }, theme: 'dark' },
  { label: 'phone-light', vp: { width: 375, height: 560 }, theme: 'light', phone: true },
  { label: 'phone-dark', vp: { width: 375, height: 560 }, theme: 'dark', phone: true },
];
// power_mask: mains 1, solar 2, battery 4 (antennaclaim.PowerMask).
const rep = (i, name, o) => Object.assign({ pk: '6e' + (0x70 + i).toString(16).repeat(31), name, lat: 55.80 + i / 1000, lon: 12.40 + i / 1000,
  claim: 'c13063a0000000' + String(i).padStart(2, '0') }, o);
const FOUR_COLS = { antenna_type: "'omni'", gain_dbi: 6, power_mask: 6, solar_w: 20, installation: "'mast'", hardware: "'heltec-v3'" };
const REP = {
  four: rep(1, 'P1306M Four', { height: 18.5, cols: FOUR_COLS }),
  mains: rep(2, 'P1306M Mains', { height: 12, cols: { antenna_type: "'omni'", power_mask: 1 } }),
  two: rep(3, 'P1306M Two', { height: null, cols: { antenna_type: "'yagi'", power_mask: 4 } }),
  full: rep(4, 'P1306M Full', { height: 20, photo: true, cols: Object.assign({}, FOUR_COLS, { battery_wh: 33.3 }) }),
  save: rep(5, 'P1306M Save', { height: 18.5, cols: FOUR_COLS }),
  hidden: rep(6, 'private-1306m', { height: 10, cols: { antenna_type: "'omni'" } }),
};
// What each seeded node's meter must read (null: no meter, 6 of 6).
const WANT = {
  four: { label: 'Station details 4 of 6', now: '4', chips: ['battery', 'photo'] },
  mains: { label: 'Station details 4 of 6', now: '4', chips: ['hardware', 'photo'] },
  two: { label: 'Station details 2 of 6', now: '2', chips: ['height', 'hardware', 'battery', 'photo'] },
  full: null,
};

let passed = 0, failed = 0;
// ONLY=<regexp> runs the matching steps alone (local debugging).
const ONLY = process.env.ONLY ? new RegExp(process.env.ONLY) : null;
async function step(name, fn) {
  if (ONLY && !ONLY.test(name)) return;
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
    // --disable-frame-rate-limit: a headless Chromium whose vsync source
    // never ticks (seen on some machines) draws no frame at all, even on a
    // blank page: requestAnimationFrame never runs, so the page's own
    // rendering, Playwright's "stable" check and screenshots stall. Frames
    // unthrottled, it draws as everywhere else.
    browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH || undefined,
      args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage', '--disable-frame-rate-limit'] });
  } catch (err) {
    if (process.env.CHROMIUM_REQUIRE === '1') { console.error(NAME + ': FAIL — Chromium unavailable: ' + err.message); process.exit(1); }
    console.log(NAME + ': SKIP (Chromium unavailable)');
    process.exit(0);
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'corescope-1306-m3-e2e-'));
  const procs = createProcesses(dir);
  const broker = await startFakeBroker();
  const port = await portFrom(17363);
  const base = 'http://localhost:' + port;
  const db = path.join(dir, 'meshcore.db');
  fs.copyFileSync(FIXTURE_DB, db);
  const people = { owner: companion(), stranger: companion() };
  const cfg = {
    apiKey: API_KEY, hiddenNamePrefixes: ['private-'],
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

  const pageErrors = [];
  try {
    const ingestor = procs.start('ingestor', INGESTOR_BIN, ['-config', ingestorConfig]);
    await waitFor('ingestor MQTT subscription', () => {
      if (ingestor.exitCode !== null) throw new Error('ingestor exited: see ' + ingestor.logFile);
      return procs.logHas(ingestor, /MQTT \[e2e\] subscribed/);
    }, 60000);
    // The ingestor migrated the copy. The seed: what the ingestor leaves
    // after the link proofs, the owner's saves and a photo approval.
    const iso = new Date().toISOString();
    const now = Date.now();
    const aids = {};
    Object.entries(people).forEach(([k, o]) => {
      sql(`INSERT INTO nodes (public_key, name, role, last_seen, first_seen, advert_count) VALUES ('${o.pk}', 'E2E 1306m ${k}', 'companion', '${iso}', '${iso}', 1)`);
      aids[k] = seedAccount(sql, o.pk);
    });
    let n = 0;
    for (const r of Object.values(REP)) {
      sql(`INSERT INTO nodes (public_key, name, role, lat, lon, last_seen, first_seen, advert_count) VALUES ('${r.pk}', '${r.name}', 'repeater', ${r.lat}, ${r.lon}, '${iso}', '${iso}', 1)`);
      r.link = String(++n).padStart(32, 'd');
      sql(`INSERT INTO account_node_links (link_id, account_id, pubkey, tier, method, status, proof_hash, created_at)
           VALUES ('${r.link}', '${aids.owner}', '${r.pk}', 'verified', 'manual', 'active', 'ab12cd34ef567890', ${now - 3 * DAY})`);
      sql(`INSERT INTO account_my_nodes (account_id, pubkey, name_hint, added_at) VALUES ('${aids.owner}', '${r.pk}', NULL, ${now - n})`);
      const proven = APPROVED_AT - 60000;
      const cols = Object.keys(r.cols), vals = cols.map((c) => r.cols[c]);
      const h = r.height == null ? ['NULL', 'NULL', 0] : [r.height, "'set'", 1];
      sql(`INSERT INTO node_antenna_claims (request_id, pubkey, code, status, created_at, expires_at, proven_at, proof_lat, proof_lon,
             reviewed_at, approved_by, height_m, height_op, height_in_force, details_op, details_in_force, ${cols.join(', ')}, via, account_id, link_id)
           VALUES ('${r.claim}', '${r.pk}', 'ABC234', 'approved', ${proven - 60000}, ${proven + DAY}, ${proven}, ${r.lat}, ${r.lon},
             ${APPROVED_AT}, 'admin', ${h[0]}, ${h[1]}, ${h[2]}, 'set', 1, ${vals.join(', ')}, 'link', '${aids.owner}', '${r.link}')`);
      if (r.photo) {
        sql(`INSERT INTO node_claim_photos (photo_id, request_id, pubkey, status, sha256, thumb_sha256, bytes, width, height, created_at, reviewed_at)
             VALUES ('${PHOTO.id}', '${r.claim}', '${r.pk}', 'approved', '${'a'.repeat(64)}', '${'b'.repeat(64)}', 1000, ${PHOTO.w}, ${PHOTO.h}, ${APPROVED_AT}, ${APPROVED_AT})`);
      }
    }

    const server = procs.start('server', SERVER_BIN, ['-port', String(port), '-db', db, '-public', PUBLIC_DIR, '-config-dir', serverDir]);
    await waitFor('server health', async () => {
      if (server.exitCode !== null) throw new Error('server exited: see ' + server.logFile);
      return (await fetch(base + '/api/healthz')).ok;
    }, 60000);
    await waitFor('accounts available (session key)', async () => (await (await fetch(base + '/api/account/config')).json()).available, 30000);
    console.log(`\n=== ${NAME} against ${base} ===\n`);

    await step('API: the seeded stations as the meter reads them, the hidden one a 404, /antenna 503', async () => {
      const st = async (key) => (await fetch(base + '/api/nodes/' + REP[key].pk + '/station')).json();
      const four = await st('four');
      assert.deepStrictEqual([four.details.hardware, four.details.antennaType, four.details.power, four.details.solarW, four.details.batteryWh, four.photos],
        ['heltec-v3', 'omni', ['solar', 'battery'], 20, undefined, undefined]);
      assert.deepStrictEqual((await st('mains')).details.power, ['mains']);
      const full = await st('full');
      assert.strictEqual(full.details.batteryWh, 33.3);
      assert.strictEqual(full.coverPhotoId, PHOTO.id);
      assert.strictEqual((await fetch(base + '/api/nodes/' + REP.hidden.pk)).status, 404);
      assert.strictEqual((await fetch(base + '/api/nodes/' + REP.hidden.pk + '/station')).status, 404);
      assert.strictEqual((await fetch(base + '/api/nodes/' + REP.four.pk + '/antenna')).status, 503, 'the terrain profile is off');
    });

    // The photo files (none on disk) are answered in the browser with one
    // JPEG, drawn once in a page of its own.
    const jpeg = await (async () => {
      const c = await browser.newContext();
      try { return await JPEG.makeJpeg(await c.newPage(), PHOTO.w, PHOTO.h, 0.8); } finally { await c.close(); }
    })();

    // The owner height, as GET /api/nodes/{pk}/antenna would give it with
    // the terrain profile on: the seeded heights the server holds.
    const heights = {};
    for (const r of Object.values(REP)) heights[r.pk] = r.height;

    async function newPage(o) {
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
      const requests = [];
      page.on('request', (r) => {
        if (!r.url().includes('/api/')) return;
        requests.push(r.method() + ' ' + new URL(r.url()).pathname);
      });
      // #1734: the page asks /antenna only while the claims config says the
      // terrain profile is on (antennaHeights); this server has it off.
      await page.route(/\/api\/antenna-claims\/config$/, async (r) => {
        const response = await r.fetch();
        await r.fulfill({ response, json: Object.assign(await response.json(), { antennaHeights: true }) });
      });
      await page.route(/\/api\/nodes\/[0-9a-f]{64}\/antenna$/, (r) => {
        const pk = r.request().url().split('/api/nodes/')[1].split('/')[0];
        const h = heights[pk];
        r.fulfill({ status: 200, contentType: 'application/json',
          body: JSON.stringify(h == null ? { antennaM: 10, antennaSource: 'role-default', assumed: true } : { antennaM: h, antennaSource: 'owner', assumed: false }) });
      });
      await page.route(/\/api\/nodes\/[0-9a-f]{64}\/photo\/[0-9a-f]{16}\.jpg/, (r) =>
        r.fulfill({ status: 200, contentType: 'image/jpeg', body: jpeg }).catch(() => { /* the page is closed */ }));
      const api = (method, p, body) => page.evaluate(async ([m, u, b]) => {
        const r = await fetch('/api' + u, { method: m, credentials: 'same-origin', headers: b ? { 'Content-Type': 'application/json' } : {}, body: b ? JSON.stringify(b) : undefined });
        return { status: r.status, body: await r.json().catch(() => null) };
      }, [method, p, body]);
      // A desktop click is a real mouse click at the middle of its target,
      // once the target is in view, has kept its box for five polls in a
      // row and is what a click there would hit: the section is moved and
      // drawn again while the page loads (a theme refresh), and Playwright's
      // own "stable" wait could then keep waiting.
      const tap = async (sel) => {
        if (o.phone) return tapWhenSettled(page, sel);
        await page.evaluate((x) => document.querySelector(x).scrollIntoView({ block: 'center' }), sel);
        const at = await (await page.waitForFunction((x) => {
          const e = document.querySelector(x);
          if (!e) return false;
          const b = e.getBoundingClientRect();
          const key = [b.x, b.y, b.width, b.height].join(',');
          const w = window;
          if (w.__tapSel === x && w.__tapKey === key) w.__tapN++;
          else { w.__tapSel = x; w.__tapKey = key; w.__tapN = 0; }
          const cx = b.x + b.width / 2, cy = b.y + b.height / 2;
          const hit = document.elementFromPoint(cx, cy);
          return w.__tapN >= 4 && b.width > 0 && !!hit && e.contains(hit) ? { x: cx, y: cy } : false;
        }, sel, { polling: 100 })).jsonValue();
        await page.mouse.click(at.x, at.y);
      };
      const shot = async (name) => {
        if (!SHOT_DIR) return;
        await page.waitForTimeout(300);
        await page.locator(SECTION).screenshot({ path: path.join(SHOT_DIR, name + '-' + o.label + '.png'), timeout: 60000 });
      };
      return { ctx, page, api, tap, shot, requests, o };
    }

    async function signIn(p, who) {
      await p.page.goto(base + '/#/home', { waitUntil: 'domcontentloaded' });
      await signInSigned(p.api, people[who]);
    }

    // openNode opens the node page from a cold start (the account and its
    // links are read once per page load) and waits for the card.
    async function openNode(p, r) {
      await p.page.goto(base + '/#/nodes/' + r.pk, { waitUntil: 'domcontentloaded' });
      await p.page.reload({ waitUntil: 'domcontentloaded' });
      await waitShown(p, SECTION + ':not([hidden])');
      await waitShown(p, CARD);
    }

    const state = (p) => p.page.evaluate((s) => {
      const sec = document.querySelector(s.SECTION);
      const vis = (e) => !!e && !e.closest('[hidden]') && e.getClientRects().length > 0;
      const card = sec.querySelector('[data-testid="station-card"]');
      const m = sec.querySelector('[data-testid="sc-meter"]');
      const edit = sec.querySelector('[data-testid="station-card-edit"]');
      const bar = m && m.querySelector('[role="progressbar"]');
      return {
        cardShown: vis(card),
        rows: card ? [...card.querySelectorAll('[data-testid="station-card-row"]')].map((r) => r.getAttribute('data-row')) : [],
        meter: m ? {
          shown: vis(m),
          label: m.querySelector('.sc-meter-label').textContent,
          now: bar.getAttribute('aria-valuenow'), max: bar.getAttribute('aria-valuemax'),
          chips: [...m.querySelectorAll('.sc-meter-chip')].map((a) => a.getAttribute('data-field')),
          hrefs: [...m.querySelectorAll('.sc-meter-chip')].map((a) => a.getAttribute('href')),
          small: [...m.querySelectorAll('.sc-meter-chip')].map((a) => a.getBoundingClientRect()).filter((b) => b.height < 44).length,
          afterHead: !!(m.previousElementSibling && m.previousElementSibling.classList.contains('sc-head')),
          inCard: !!(card && card.contains(m)),
        } : null,
        edit: edit ? { shown: vis(edit), kind: edit.getAttribute('data-kind') } : null,
        panel: vis(sec.querySelector('[data-testid="ac-edit"]')),
        sheet: (() => { const d = sec.querySelector('[data-testid="station-edit-sheet"]'); return d ? { open: d.open, modal: d.matches(':modal') } : null; })(),
        hash: location.hash,
        active: document.activeElement ? (document.activeElement.getAttribute('data-testid') || document.activeElement.id) : '',
        scrollW: document.documentElement.scrollWidth, innerW: window.innerWidth,
      };
    }, { SECTION });

    // The waits poll on a timer, not on animation frames: a headless
    // Chromium that draws no frames for a while (seen on some machines)
    // must not stall them.
    const waitShown = (p, sel, timeout) => p.page.waitForFunction((x) => {
      const e = document.querySelector(x);
      return !!e && !e.closest('[hidden]') && e.getClientRects().length > 0;
    }, sel, { polling: 100, timeout: timeout || 20000 });
    const waitGone = (p, sel) => p.page.waitForFunction((x) => !document.querySelector(x), sel, { polling: 100 });
    const waitFocus = (p, id) => p.page.waitForFunction((x) => !!document.activeElement && document.activeElement.getAttribute('data-testid') === x, id, { polling: 100 });

    // countOf: how often the page asked GET path since mark.
    const countOf = (p, re, mark) => p.requests.slice(mark || 0).filter((x) => re.test(x)).length;
    const nodeApi = (r, tail) => new RegExp('^GET /api/nodes/' + r.pk + (tail || '') + '$');

    for (const combo of COMBOS) {
      await step(combo.label + ': the owner at 4 of 6 sees the meter under the card header and two chips; one /station and one /antenna', async () => {
        const p = await newPage(combo);
        try {
          await signIn(p, 'owner');
          const mark = p.requests.length;
          await openNode(p, REP.four);
          await waitShown(p, METER);
          await p.page.waitForFunction((x) => !!document.querySelector(x), SECTION + ' [data-testid="acst-history"]', { polling: 100 });
          const s = await state(p);
          assert.ok(s.meter && s.meter.shown && s.meter.inCard && s.meter.afterHead, JSON.stringify(s.meter));
          assert.deepStrictEqual([s.meter.label, s.meter.now, s.meter.max, s.meter.chips], [WANT.four.label, '4', '6', WANT.four.chips]);
          assert.deepStrictEqual(s.meter.hrefs, WANT.four.chips.map((f) => '#/nodes/' + REP.four.pk + '?section=node-antenna&edit=1&field=' + f));
          assert.strictEqual(s.meter.small, 0, 'a chip under 44 px');
          assert.ok(s.edit && s.edit.shown && s.edit.kind === 'filled', JSON.stringify(s.edit));
          assert.ok(s.scrollW <= s.innerW, 'sideways scroll: ' + s.scrollW + ' > ' + s.innerW);
          // +0 requests: the count is read from the answers the card has.
          assert.strictEqual(countOf(p, nodeApi(REP.four, '/station'), mark), 1, p.requests.slice(mark).join('\n'));
          assert.strictEqual(countOf(p, nodeApi(REP.four, '/antenna'), mark), 1, p.requests.slice(mark).join('\n'));
          await p.shot('m3-four');
        } finally { await p.ctx.close(); }
      });

      await step(combo.label + ': the Battery chip opens Edit at the Wh field ' + (combo.phone ? '(sheet)' : '(in place)') + ', with no reload; Cancel brings the meter back', async () => {
        const p = await newPage(combo);
        try {
          await signIn(p, 'owner');
          await openNode(p, REP.four);
          await waitShown(p, METER);
          await p.page.waitForFunction((x) => !!document.querySelector(x), SECTION + ' [data-testid="acst-history"]', { polling: 100 });
          const mark = p.requests.length;
          await p.tap(METER + ' .sc-meter-chip[data-field="battery"]');
          await p.page.waitForFunction((x) => !!document.querySelector(x), PANEL, { polling: 100 });
          await waitFocus(p, 'ac-batteryWh');
          let s = await state(p);
          if (combo.phone) assert.ok(s.sheet && s.sheet.open && s.sheet.modal, 'no modal sheet: ' + JSON.stringify(s.sheet));
          else assert.ok(s.panel && !s.cardShown && s.sheet === null, 'Edit is not in place');
          assert.ok(/[?&]edit=1/.test(s.hash) && /[?&]section=node-antenna/.test(s.hash) && !/[?&]field=/.test(s.hash), s.hash);
          await p.page.waitForTimeout(1200);
          s = await state(p);
          assert.strictEqual(s.active, 'ac-batteryWh', 'the Wh field lost the focus');
          // No page reload: the node page and its answers are not asked again.
          const again = p.requests.slice(mark).filter((x) => new RegExp('^GET /api/nodes/' + REP.four.pk + '(/station|/antenna)?$').test(x));
          assert.deepStrictEqual(again, [], 'the chip reloaded the page');
          await p.shot('m3-chip-edit');
          if (combo.phone) await p.page.keyboard.press('Escape');
          else await p.tap(SECTION + ' [data-testid="ac-edit-cancel"]');
          await waitGone(p, PANEL);
          s = await state(p);
          assert.ok(s.cardShown && s.meter && s.meter.shown, 'the card and its meter are not back');
          assert.deepStrictEqual(s.meter.chips, WANT.four.chips);
          assert.strictEqual(s.active, 'station-card-edit', 'the focus is not back on Edit');
          assert.strictEqual(s.hash, '#/nodes/' + REP.four.pk);
        } finally { await p.ctx.close(); }
      });

      await step(combo.label + ': at 6 of 6 there is no meter and Edit is quiet', async () => {
        const p = await newPage(combo);
        try {
          await signIn(p, 'owner');
          await openNode(p, REP.full);
          await waitShown(p, EDIT_BTN);
          await waitShown(p, CARD + ' [data-testid="station-card-thumb"]');
          const s = await state(p);
          assert.strictEqual(s.meter, null, 'a meter at 6 of 6');
          assert.ok(s.edit && s.edit.shown && s.edit.kind === 'quiet', JSON.stringify(s.edit));
          assert.ok(s.scrollW <= s.innerW, 'sideways scroll');
          await p.shot('m3-full');
        } finally { await p.ctx.close(); }
      });
    }

    for (const combo of [COMBOS[0], COMBOS[3]]) {
      await step(combo.label + ': a mains node has no battery and no solar chip; Two is 2 of 6 with four chips', async () => {
        const p = await newPage(combo);
        try {
          await signIn(p, 'owner');
          await openNode(p, REP.mains);
          await waitShown(p, METER);
          let s = await state(p);
          assert.deepStrictEqual([s.meter.label, s.meter.chips], [WANT.mains.label, WANT.mains.chips]);
          await openNode(p, REP.two);
          await waitShown(p, METER);
          s = await state(p);
          assert.deepStrictEqual([s.meter.label, s.meter.now, s.meter.chips], [WANT.two.label, '2', WANT.two.chips]);
          assert.strictEqual(s.edit.kind, 'filled');
          assert.ok(s.scrollW <= s.innerW, 'sideways scroll');
          await p.shot('m3-two');
        } finally { await p.ctx.close(); }
      });

      await step(combo.label + ': one count: My Mesh and the node page show the same meter for every node', async () => {
        const p = await newPage(combo);
        try {
          await signIn(p, 'owner');
          await p.page.goto(base + '/#/home', { waitUntil: 'domcontentloaded' });
          await p.page.reload({ waitUntil: 'domcontentloaded' });
          const keys = Object.keys(WANT);
          for (const k of keys) await waitShown(p, '.my-node-card[data-key="' + REP[k].pk + '"]', 30000);
          if (combo.phone) await p.page.locator('.my-node-card[data-key="' + REP.four.pk + '"] .mm-compact-toggle').tap();
          await waitShown(p, '.my-node-card[data-key="' + REP.four.pk + '"] [data-testid="mnc-meter"]');
          const home = {};
          for (const k of keys) {
            home[k] = await p.page.evaluate((pk) => {
              const m = document.querySelector('.my-node-card[data-key="' + pk + '"] [data-testid="mnc-meter"]');
              if (!m) return null;
              return { label: m.querySelector('.mnc-meter-label').textContent, now: m.querySelector('[role="progressbar"]').getAttribute('aria-valuenow'),
                chips: [...m.querySelectorAll('.mnc-meter-chip')].map((a) => a.getAttribute('data-field')) };
            }, REP[k].pk);
          }
          for (const k of keys) {
            await openNode(p, REP[k]);
            await waitShown(p, EDIT_BTN);
            const s = await state(p);
            const node = s.meter ? { label: s.meter.label, now: s.meter.now, chips: s.meter.chips } : null;
            assert.deepStrictEqual(node, home[k], k + ': the node page and My Mesh disagree');
            assert.deepStrictEqual(node, WANT[k], k);
          }
        } finally { await p.ctx.close(); }
      });
    }

    await step('desktop-light: the Battery chip, a Wh saved: the meter is 5 of 6 with the Photo chip only, with no reload', async () => {
      const p = await newPage(COMBOS[0]);
      try {
        await signIn(p, 'owner');
        await openNode(p, REP.save);
        await waitShown(p, METER);
        await p.page.waitForFunction((x) => !!document.querySelector(x), SECTION + ' [data-testid="acst-history"]', { polling: 100 });
        const mark = p.requests.length;
        await p.tap(METER + ' .sc-meter-chip[data-field="battery"]');
        await waitFocus(p, 'ac-batteryWh');
        await p.page.keyboard.type('12');
        await p.tap(SECTION + ' [data-testid="ac-submit"]');
        await p.page.waitForFunction((sel) => /^Saved\./.test((document.querySelector(sel + ' [data-testid="ac-form-status"]') || {}).textContent || ''), SECTION, { polling: 100, timeout: 30000 });
        await p.page.waitForFunction((sel) => /5 of 6/.test((document.querySelector(sel) || {}).textContent || ''), METER, { polling: 100 });
        const s = await state(p);
        assert.deepStrictEqual([s.meter.label, s.meter.chips], ['Station details 5 of 6', ['photo']]);
        assert.strictEqual(s.edit.kind, 'filled');
        assert.strictEqual(countOf(p, nodeApi(REP.save), mark), 0, 'the node page was loaded again');
        assert.strictEqual(countOf(p, /^POST \/api\/account\/nodes\/[0-9a-f]{64}\/station$/, mark), 1);
      } finally { await p.ctx.close(); }
    });

    for (const combo of [COMBOS[0], COMBOS[3]]) {
      await step(combo.label + ': signed out and a signed-in stranger see the card unchanged: no meter, no chip, no Edit', async () => {
        for (const who of ['', 'stranger']) {
          const p = await newPage(combo);
          try {
            if (who) await signIn(p, who);
            await openNode(p, REP.four);
            // A row is display: contents (no box of its own): wait for it.
            await p.page.waitForFunction((x) => !!document.querySelector(x), CARD + ' [data-testid="station-card-row"][data-row="hardware"]', { polling: 100 });
            await waitShown(p, SECTION + ' [data-testid="station-card-viewer"]');
            await p.page.waitForTimeout(500);
            const s = await state(p);
            assert.ok(s.cardShown, who + ': no card');
            assert.deepStrictEqual(s.rows, ['hardware', 'antenna', 'power', 'installation'], who);
            assert.strictEqual(s.meter, null, (who || 'signed out') + ': a meter');
            assert.strictEqual(await p.page.locator('[data-testid="sc-meter"], .sc-meter-chip, [data-testid="station-card-edit"]').count(), 0, who);
            assert.strictEqual(p.requests.filter((x) => x.includes('/api/account/nodes/')).length, 0, who + ': asked the owner change log');
          } finally { await p.ctx.close(); }
        }
      });

      await step(combo.label + ': a hidden identity the owner is linked to: the node page is the 404, no meter', async () => {
        const p = await newPage(combo);
        try {
          await signIn(p, 'owner');
          await p.page.goto(base + '/#/nodes/' + REP.hidden.pk, { waitUntil: 'domcontentloaded' });
          await p.page.reload({ waitUntil: 'domcontentloaded' });
          await p.page.waitForFunction(() => /not found/i.test((document.getElementById('app') || document.body).textContent), null, { polling: 100 });
          await p.page.waitForTimeout(500);
          assert.strictEqual(await p.page.locator('#node-antenna, [data-testid="sc-meter"], [data-testid="station-card-edit"]').count(), 0);
        } finally { await p.ctx.close(); }
      });
    }

    await step('no uncaught page error', async () => {
      assert.deepStrictEqual(pageErrors, []);
    });
  } catch (e) {
    failed++;
    console.error(NAME + ': setup failed: ' + ((e && e.stack) || e));
  } finally {
    await browser.close().catch(() => {});
    await procs.stopAll().catch(() => {});
    broker.close && broker.close();
    if (failed) console.error('logs kept in ' + dir);
    else fs.rmSync(dir, { recursive: true, force: true });
  }
  console.log(`\n${NAME}: ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(NAME + ': FAIL — ' + ((e && e.stack) || e)); process.exit(1); });
