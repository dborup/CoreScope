#!/usr/bin/env node
/* E2E (#1306 M2): the owner's Edit in place, and the ⋯ menu, on the node
 * page's station card, against the real binaries.
 *
 * Starts its own ingestor and server (both built from this repo) on a temp
 * copy of the E2E fixture database with accounts (companion sign-in),
 * antenna claims, station details and photos on, and the hidden name
 * prefix "private-" (#1023), behind the minimal MQTT broker of
 * tests/e2e-real-stack.js. Seeded before the server starts:
 *   P1306E <combo>  one repeater per viewport/theme combination, each with
 *                   an active verified link of the owner's account and
 *                   approved station details saved through it (omni,
 *                   6 dBi, solar + battery, 33.3 Wh, 20 W, mast);
 *   P1306E Empty    an active verified link, nothing given yet;
 *   private-1306e   positioned, hidden by name prefix, verified-linked to
 *                   the same owner;
 *   two companions with accounts: the owner, and a stranger who owns
 *   nothing.
 * The server runs without the terrain profile, so /antenna answers 503;
 * the owner height is answered in the browser in the shape of
 * GET /api/nodes/{pk}/antenna, and follows the edits the owner sends
 * (a height set, a height cleared). Nothing else is stubbed: every Save and
 * removal goes through POST /api/account/nodes/{pk}/station to the
 * ingestor and back.
 *
 *   1280x800 and 375x560 (touch), light and dark:
 *     1. the owner's card: Edit (pencil, filled: 4 of 6, the #1306 M3 meter) and ⋯
 *        in the header; no sign-in line, no code form, no claim button; the
 *        change log a collapsed <details> under the card; 44 px on a phone;
 *     2. Edit: on a desktop the card swaps to the fields in place, on a
 *        phone they open in a modal bottom sheet; pre-filled from what is
 *        in force (height 18.5, gain 6.0); no Keep/Set/Remove radios;
 *        &edit=1 in the URL while open; no new request but the verified
 *        owner's photo strip list, once (#1304 M3);
 *     3. Cancel throws typed values away (the card unchanged, the next Edit
 *        starts from what is in force) and the focus returns to Edit;
 *        &edit and ?section=node-antenna dropped (review PR#1348 N1);
 *        on a phone Esc closes the sheet the same way, and only the sheet;
 *     4. change the gain and Save: one POST with the full details set and no
 *        height (unchanged), the card shows the new gain with no reload,
 *        "Saved." under it, &edit and the section dropped;
 *     5. ⋯ → Remove height → Cancel sends nothing; → Remove height → Yes
 *        sends {clear:true} only, the height leaves the card;
 *     6. a theme-refresh re-render while editing keeps the typed values (and
 *        the sheet modal, scrolled where the owner left it);
 *     6b. on a phone, a re-render before the native scroll event keeps the
 *        new scroll position too, both down from the top and up to zero;
 *     7. no sideways scroll;
 *   desktop / phone light:
 *     8. #/nodes/{pk}?section=node-antenna&edit=1&field=gain opens Edit
 *        with the gain focused, for the owner only, and drops field= (used
 *        once; the My Mesh chips are this link, #1303 M5): signed out and
 *        a signed-in stranger see the read-only card with no Edit, no ⋯
 *        and no edit fields; every &field= still has the focus 1.5 s after
 *        the load-time re-render (theme-changed, sent once Edit is open)
 *        (battery and solar: the Wh and W inputs) (review PR#1348 F1, N1);
 *     8b. Edit opened from #/nodes/{pk} writes ?section=node-antenna; after
 *        Cancel, and after Save, a re-render (theme-refresh) leaves the
 *        page where the reader put it (review PR#1348 N1 of the delta
 *        review);
 *     8c. #1914: the card's refresh after Save comes late (/station held
 *        behind a gate the step opens once the change log is drawn and
 *        the browser has kept its place, #1967): a reader who scrolled the
 *        page away from "Saved." meanwhile stays where they are; one who
 *        did not is shown the line, clear of the top bar and bottom nav
 *        (review PR#1095 F7 on a slow line); a red round lists the scroll events
 *        since Save, with the box's scrollTop and scrollHeight (#1967);
 *     9. ⋯ → Remove details → Yes sends {clearDetails:true} only;
 *    10. an owner of a node with nothing given: the empty card with Edit;
 *        height and antenna type saved make the card's rows;
 *    11. a hidden identity the owner is linked to: the node page is the
 *        404, no Edit anywhere;
 *   and no uncaught page error, and no request to /api/account/nodes/ from
 *   a viewer who owns nothing.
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
const NAME = 'test-1306-owner-edit-e2e.js';
const DAY = 86400000;
const API_KEY = 'e2e-1306-owner-edit-admin-key-0123456789';

const SECTION = '#node-antenna[data-testid="antenna-claim"]';
const CARD = SECTION + ' [data-testid="station-card"]';
const EDIT_BTN = CARD + ' [data-testid="station-card-edit"]';
const MORE_BTN = CARD + ' [data-testid="station-card-more"]';
const PANEL = SECTION + ' [data-testid="ac-edit"]';
const SHEET = SECTION + ' [data-testid="station-edit-sheet"]';
const APPROVED_AT = Date.UTC(2026, 11, 13, 12);

const COMBOS = [
  { label: 'desktop-light', vp: { width: 1280, height: 800 }, theme: 'light' },
  { label: 'desktop-dark', vp: { width: 1280, height: 800 }, theme: 'dark' },
  { label: 'phone-light', vp: { width: 375, height: 560 }, theme: 'light', phone: true },
  { label: 'phone-dark', vp: { width: 375, height: 560 }, theme: 'dark', phone: true },
];
const rep = (i, name) => ({ pk: '5e' + (0x70 + i).toString(16).repeat(31), name, lat: 55.70 + i / 1000, lon: 12.50 + i / 1000,
  claim: 'c1306ed0000000' + String(i).padStart(2, '0') });
const REP = {};
COMBOS.forEach((c, i) => { REP[c.label] = rep(i + 1, 'P1306E ' + c.label); });
REP.deep = rep(5, 'P1306E Deep');
REP.details = rep(6, 'P1306E Details');
REP.empty = rep(7, 'P1306E Empty');
REP.hidden = rep(8, 'private-1306e');
REP.late = rep(9, 'P1306E Late'); // #1914: Saves with a late /station
const WITH_DETAILS = [...COMBOS.map((c) => c.label), 'deep', 'details', 'hidden', 'late'];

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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'corescope-1306-m2-e2e-'));
  const procs = createProcesses(dir);
  const broker = await startFakeBroker();
  const port = await portFrom(17316);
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
    // after the link proofs and the owners' saves.
    const iso = new Date().toISOString();
    const now = Date.now();
    const aids = {};
    Object.entries(people).forEach(([k, o]) => {
      sql(`INSERT INTO nodes (public_key, name, role, last_seen, first_seen, advert_count) VALUES ('${o.pk}', 'E2E 1306e ${k}', 'companion', '${iso}', '${iso}', 1)`);
      aids[k] = seedAccount(sql, o.pk);
    });
    let n = 0;
    for (const [key, r] of Object.entries(REP)) {
      sql(`INSERT INTO nodes (public_key, name, role, lat, lon, last_seen, first_seen, advert_count) VALUES ('${r.pk}', '${r.name}', 'repeater', ${r.lat}, ${r.lon}, '${iso}', '${iso}', 1)`);
      r.link = String(++n).padStart(32, 'f');
      sql(`INSERT INTO account_node_links (link_id, account_id, pubkey, tier, method, status, proof_hash, created_at)
           VALUES ('${r.link}', '${aids.owner}', '${r.pk}', 'verified', 'manual', 'active', 'ab12cd34ef567890', ${now - 3 * DAY})`);
      if (!WITH_DETAILS.includes(key)) continue;
      const proven = APPROVED_AT - 60000;
      sql(`INSERT INTO node_antenna_claims (request_id, pubkey, code, status, created_at, expires_at, proven_at, proof_lat, proof_lon,
             reviewed_at, approved_by, details_op, details_in_force, antenna_type, gain_dbi, power_mask, battery_wh, solar_w, installation,
             via, account_id, link_id)
           VALUES ('${r.claim}', '${r.pk}', 'ABC234', 'approved', ${proven - 60000}, ${proven + DAY}, ${proven}, ${r.lat}, ${r.lon},
             ${APPROVED_AT}, 'admin', 'set', 1, 'omni', 6, 6, 33.3, 20, 'mast', 'link', '${aids.owner}', '${r.link}')`);
    }

    const server = procs.start('server', SERVER_BIN, ['-port', String(port), '-db', db, '-public', PUBLIC_DIR, '-config-dir', serverDir]);
    await waitFor('server health', async () => {
      if (server.exitCode !== null) throw new Error('server exited: see ' + server.logFile);
      return (await fetch(base + '/api/healthz')).ok;
    }, 60000);
    await waitFor('accounts available (session key)', async () => (await (await fetch(base + '/api/account/config')).json()).available, 30000);
    console.log(`\n=== ${NAME} against ${base} ===\n`);

    await step('API: the seeded owner nodes as the card reads them, the hidden one a 404', async () => {
      for (const key of WITH_DETAILS.filter((k) => k !== 'hidden')) {
        const st = await (await fetch(base + '/api/nodes/' + REP[key].pk + '/station')).json();
        assert.strictEqual(st.details.antennaType, 'omni', key);
        assert.strictEqual(st.details.gainDbi, 6, key);
        assert.strictEqual((await (await fetch(base + '/api/nodes/' + REP[key].pk)).json()).node.ownerTier, 'verified', key);
      }
      assert.strictEqual((await (await fetch(base + '/api/nodes/' + REP.empty.pk + '/station')).json()).details, null);
      assert.strictEqual((await fetch(base + '/api/nodes/' + REP.hidden.pk)).status, 404);
    });

    // The owner height, as GET /api/nodes/{pk}/antenna would give it with
    // the terrain profile on: 18.5 m from the owner until an edit changes it.
    const heights = {};
    for (const key of Object.keys(REP)) heights[REP[key].pk] = WITH_DETAILS.includes(key) ? 18.5 : null;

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
      const edits = [];
      page.on('request', (r) => {
        if (!r.url().includes('/api/')) return;
        const u = new URL(r.url()).pathname;
        requests.push(r.method() + ' ' + u);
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
      // The edits pass through to the server; the height answer follows them.
      await page.route(/\/api\/account\/nodes\/[0-9a-f]{64}\/station$/, async (r) => {
        const pk = r.request().url().split('/api/account/nodes/')[1].split('/')[0];
        const b = r.request().postDataJSON();
        edits.push({ pk, body: b });
        const res = await r.fetch();
        if (res.status() === 202) {
          if (typeof b.heightM === 'number') heights[pk] = b.heightM;
          if (b.clear) heights[pk] = null;
        }
        await r.fulfill({ response: res });
      });
      const api = (method, p, body) => page.evaluate(async ([m, u, b]) => {
        const r = await fetch('/api' + u, { method: m, credentials: 'same-origin', headers: b ? { 'Content-Type': 'application/json' } : {}, body: b ? JSON.stringify(b) : undefined });
        return { status: r.status, body: await r.json().catch(() => null) };
      }, [method, p, body]);
      const tap = (sel) => (o.phone ? tapWhenSettled(page, sel) : page.click(sel));
      const shot = async (name, whole) => {
        if (!SHOT_DIR) return;
        await page.waitForTimeout(300);
        await (whole ? page : page.locator(SECTION)).screenshot({ path: path.join(SHOT_DIR, name + '-' + o.label + '.png') });
      };
      return { ctx, page, api, tap, shot, requests, edits, o };
    }

    async function signIn(p, who) {
      await p.page.goto(base + '/#/home', { waitUntil: 'domcontentloaded' });
      await signInSigned(p.api, people[who]);
    }

    // openNode opens the node page from a cold start: the account (and its
    // links) is read once per page load.
    async function openNode(p, r, extra) {
      await p.page.goto(base + '/#/nodes/' + r.pk + '?section=node-antenna' + (extra || ''), { waitUntil: 'domcontentloaded' });
      await p.page.reload({ waitUntil: 'domcontentloaded' });
      await p.page.waitForSelector(SECTION + ':not([hidden])');
      // Attached, not visible: a deep link to Edit swaps the card out.
      await p.page.waitForSelector(CARD, { state: 'attached' });
      // On a phone the ?section= deep link realigns the section once more
      // after it shows (deep-link-scroll.js). A tap during that scroll hits
      // whatever moved under the finger, the card instead of Edit (#1388 on
      // CI and under 6x CPU throttling), so let the arrival scroll settle.
      if (p.o.phone) await waitForArrivalScroll(p.page);
    }

    // #1905: Edit opens before the owner's change log (/history) and
    // station answers are in; once they are, the owner hint above the
    // fields takes its final text and the photo block (#1145) draws at the
    // bottom (antenna-claims.js view.photoState). Both make the sheet
    // taller, so a step that measures the sheet's scroll waits for that
    // drawn photo block before it scrolls.
    async function editDrawn(p) {
      await p.page.waitForSelector(SECTION + ' [data-testid="ac-owner-photo"]:not([hidden])', { state: 'attached' });
    }

    const state = (p) => p.page.evaluate((s) => {
      const sec = document.querySelector(s.SECTION);
      const vis = (e) => !!e && !e.closest('[hidden]') && e.getClientRects().length > 0;
      const box = (e) => { if (!e) return null; const b = e.getBoundingClientRect(); return { w: b.width, h: b.height }; };
      const card = sec.querySelector('[data-testid="station-card"]');
      const edit = sec.querySelector('[data-testid="station-card-edit"]');
      const more = sec.querySelector('[data-testid="station-card-more"]');
      const panel = sec.querySelector('[data-testid="ac-edit"]');
      const sheet = sec.querySelector('[data-testid="station-edit-sheet"]');
      const val = (id) => { const e = sec.querySelector('[data-testid="' + id + '"]'); return e ? e.value : null; };
      const hist = sec.querySelector('[data-testid="acst-history"]');
      return {
        rows: card ? [...card.querySelectorAll('[data-testid="station-card-row"]')].map((r) => [r.getAttribute('data-row'), r.querySelector('dd').textContent]) : [],
        cardShown: vis(card),
        edit: edit ? { shown: vis(edit), kind: edit.getAttribute('data-kind'), text: edit.textContent.trim(), icon: edit.querySelector('use').getAttribute('href'), box: box(edit) } : null,
        more: more ? { shown: vis(more), expanded: more.getAttribute('aria-expanded'), popup: more.getAttribute('aria-haspopup'), box: box(more) } : null,
        panel: panel ? { shown: vis(panel), inSheet: !!(sheet && sheet.contains(panel)) } : null,
        sheet: sheet ? { open: sheet.open, modal: sheet.matches(':modal') } : null,
        height: val('ac-height'), gain: val('ac-gain'),
        radios: sec.querySelectorAll('[data-testid^="ac-mode-"], [data-testid^="ac-details-keep"], [data-testid^="ac-details-set"], [data-testid^="ac-details-clear"]').length,
        codeForm: /Own this node\?|Get code/.test(sec.textContent),
        claimBtn: !!sec.querySelector('[data-testid="ac-claim-open"]'),
        viewerLine: !!sec.querySelector('[data-testid="station-card-viewer"]'),
        history: hist ? { tag: hist.tagName, open: hist.open, afterCard: !!(card && (card.compareDocumentPosition(hist) & Node.DOCUMENT_POSITION_FOLLOWING)) } : null,
        line: (sec.querySelector('[data-testid="ac-form-status"]') || {}).textContent || '',
        hash: location.hash,
        active: document.activeElement ? (document.activeElement.getAttribute('data-testid') || document.activeElement.id) : '',
        scrollW: document.documentElement.scrollWidth, innerW: window.innerWidth,
      };
    }, { SECTION });

    const gainRow = (s) => (s.rows.find((r) => r[0] === 'antenna') || [])[1] || '';

    for (const combo of COMBOS) {
      const R = REP[combo.label];
      await step(combo.label + ': the owner\'s card has Edit and ⋯; Edit opens in place (desktop) or in a sheet (phone), pre-filled', async () => {
        const p = await newPage(combo);
        try {
          await signIn(p, 'owner');
          await openNode(p, R);
          await p.page.waitForSelector(EDIT_BTN);
          await p.page.waitForSelector(SECTION + ' [data-testid="acst-history"]');
          let s = await state(p);
          assert.ok(s.edit && s.edit.shown && s.edit.text === 'Edit' && s.edit.kind === 'filled', JSON.stringify(s.edit));
          assert.strictEqual(s.edit.icon, '/icons/phosphor-sprite.svg#ph-pencil-simple');
          assert.ok(s.more && s.more.shown && s.more.popup === 'menu' && s.more.expanded === 'false', JSON.stringify(s.more));
          assert.ok(!s.viewerLine && !s.claimBtn && !s.codeForm, 'a visitor\'s line, claim button or code form for the owner');
          assert.strictEqual(s.panel, null, 'Edit open before a tap');
          assert.ok(s.history && s.history.tag === 'DETAILS' && !s.history.open && s.history.afterCard, JSON.stringify(s.history));
          assert.ok(gainRow(s).includes('6.0 dBi') && gainRow(s).includes('18.5 m above ground'), gainRow(s));
          if (combo.phone) {
            assert.ok(s.edit.box.h >= 44 && s.more.box.h >= 44 && s.more.box.w >= 44, 'phone: Edit or ⋯ under 44 px ' + JSON.stringify([s.edit.box, s.more.box]));
          }
          assert.ok(s.scrollW <= s.innerW, 'sideways scroll');
          await p.shot('owner-card');
          // +0 requests: the section's answers once each for this page.
          const count = (m, suffix) => p.requests.filter((u) => u === m + ' /api/' + suffix).length;
          for (const x of ['nodes/' + R.pk + '/station', 'nodes/' + R.pk + '/antenna', 'account/nodes/' + R.pk + '/history']) {
            assert.strictEqual(count('GET', x), 1, x + ' asked ' + count('GET', x) + ' times');
          }
          const before = p.requests.length;

          await p.tap(EDIT_BTN);
          await p.page.waitForSelector(PANEL);
          await p.page.waitForFunction((sel) => (document.querySelector(sel) || {}).value === '18.5', SECTION + ' [data-testid="ac-height"]');
          s = await state(p);
          assert.ok(s.panel.shown, 'the edit fields are not shown');
          assert.strictEqual(s.radios, 0, 'Keep/Set/Remove radios in Edit');
          assert.ok(s.height === '18.5' && s.gain === '6.0', 'not pre-filled: ' + JSON.stringify([s.height, s.gain]));
          assert.ok(/[?&]edit=1(&|$)/.test(s.hash), 'no &edit=1 while open: ' + s.hash);
          assert.strictEqual(s.active, 'ac-height', 'the focus is not in the first field');
          if (combo.phone) {
            assert.ok(s.sheet && s.sheet.open && s.sheet.modal && s.panel.inSheet, 'phone: no modal sheet ' + JSON.stringify(s.sheet));
            const g = await p.page.evaluate((sel) => { const b = document.querySelector(sel).getBoundingClientRect(); return { b: b.bottom, x: b.x, w: b.width }; }, SHEET);
            assert.ok(Math.abs(g.b - combo.vp.height) < 2 && g.x === 0 && Math.abs(g.w - combo.vp.width) < 2, 'phone: not a bottom sheet ' + JSON.stringify(g));
            const btns = await p.page.evaluate((sel) => [...document.querySelectorAll(sel + ' [data-testid="ac-submit"], ' + sel + ' [data-testid="ac-edit-cancel"]')]
              .map((b) => { const r = b.getBoundingClientRect(); return { h: r.height, inView: r.bottom <= window.innerHeight && r.top >= 0 }; }), SHEET);
            assert.ok(btns.length === 2 && btns.every((b) => b.h >= 44 && b.inView), 'phone: Save and Cancel not in reach ' + JSON.stringify(btns));
          } else {
            assert.ok(!s.cardShown && !s.panel.inSheet && s.sheet === null, 'desktop: the card did not swap to the fields in place');
          }
          assert.ok(s.scrollW <= s.innerW, 'sideways scroll in Edit');
          // Edit asks nothing new: the pre-fill is the answers above; only
          // the observer record (the hardware offer, #1017) once per view,
          // as the details fields always did, and the photo strip's list.
          // The node page's other panels load on their own time (clock
          // skew, owners): only what the station section asks counts.
          const SECTION_API = /^GET \/api\/(account\/|antenna-claims|hardware|observers\/|nodes\/[0-9a-f]{64}\/(station|antenna|photo))/i;
          const obs = 'GET /api/observers/' + R.pk.toUpperCase();
          // #1304 M3: a verified owner's photo strip in Edit reads the
          // node's photo list once (pending photos are not in /station).
          const strip = 'GET /api/account/nodes/' + R.pk + '/photos';
          const later = p.requests.slice(before).filter((u) => SECTION_API.test(u));
          assert.strictEqual(later.filter((u) => u === strip).length, 1, 'the photo strip\'s list, once: ' + later.join(', '));
          const added = later.filter((u) => u !== obs && u !== strip);
          assert.deepStrictEqual(added, [], 'Edit asked: ' + added.join(', '));
          assert.ok(later.filter((u) => u === obs).length <= 1, 'the observer asked ' + later.filter((u) => u === obs).length + ' times');
          await p.shot('edit', combo.phone);
        } finally { await p.ctx.close(); }
      });

      await step(combo.label + ': Cancel (and Esc on a phone) throws typed values away and gives the focus back to Edit', async () => {
        const p = await newPage(combo);
        try {
          await signIn(p, 'owner');
          await openNode(p, R);
          await p.tap(EDIT_BTN);
          await p.page.waitForSelector(PANEL);
          await p.page.fill(SECTION + ' [data-testid="ac-gain"]', '9.5');
          await p.tap(SECTION + ' [data-testid="ac-edit-cancel"]');
          await p.page.waitForSelector(PANEL, { state: 'detached' });
          let s = await state(p);
          assert.ok(s.cardShown && gainRow(s).includes('6.0 dBi'), 'the card after Cancel: ' + gainRow(s));
          assert.strictEqual(s.active, 'station-card-edit', 'the focus is not back on Edit');
          assert.ok(!/[?&](edit|field|section)=/.test(s.hash), 'Cancel left &edit or the section in the URL: ' + s.hash);
          assert.strictEqual(p.edits.length, 0, 'Cancel sent an edit');
          await p.tap(EDIT_BTN);
          await p.page.waitForSelector(PANEL);
          s = await state(p);
          assert.strictEqual(s.gain, '6.0', 'the next Edit kept the cancelled value');
          if (combo.phone) {
            await p.page.keyboard.press('Escape');
            await p.page.waitForSelector(SHEET, { state: 'detached' });
            s = await state(p);
            assert.ok(s.cardShown && s.panel === null, 'Esc did not close the sheet');
            assert.strictEqual(s.active, 'station-card-edit', 'the focus is not back on Edit after Esc');
            // The node page, with &edit and the section dropped as on Cancel
            // (not the list: nodes.js's own Esc).
            assert.strictEqual(s.hash, '#/nodes/' + R.pk, 'Esc left the node page');
          }
        } finally { await p.ctx.close(); }
      });

      await step(combo.label + ': a theme-refresh while editing keeps the typed values' + (combo.phone ? ' and the sheet modal' : ''), async () => {
        const p = await newPage(combo);
        try {
          await signIn(p, 'owner');
          await openNode(p, R);
          await p.tap(EDIT_BTN);
          await p.page.waitForSelector(PANEL);
          await p.page.fill(SECTION + ' [data-testid="ac-gain"]', '7.5');
          if (combo.phone) await editDrawn(p);
          // The owner scrolled the sheet down (to Save, or the photo block):
          // the re-render must leave it there, not jump to its top. A jump
          // put "Upload photo" off screen under a tap (#1145 on CI).
          const sheetTop = () => p.page.evaluate(() => {
            const d = document.querySelector('[data-testid="station-edit-sheet"]');
            return d ? Math.round(d.scrollTop) : null;
          });
          let scrolled = null;
          if (combo.phone) {
            // Its scroll event comes with the next frame, as a finger's does.
            scrolled = await p.page.evaluate(() => new Promise((resolve) => {
              const d = document.querySelector('[data-testid="station-edit-sheet"]');
              d.addEventListener('scroll', () => requestAnimationFrame(() => resolve(Math.round(d.scrollTop))), { once: true });
              d.scrollTop = d.scrollHeight;
            }));
            assert.ok(scrolled > 100, 'the sheet does not scroll: ' + scrolled);
          }
          await p.page.evaluate(() => {
            document.getElementById('node-antenna').__before = true;
            window.dispatchEvent(new CustomEvent('theme-refresh'));
          });
          await p.page.waitForFunction((sel) => {
            const s = document.getElementById('node-antenna');
            return s && !s.__before && !!document.querySelector(sel);
          }, PANEL);
          const s = await state(p);
          assert.strictEqual(s.gain, '7.5', 'the typed gain was lost');
          if (combo.phone) {
            assert.ok(s.sheet && s.sheet.open && s.sheet.modal, 'the sheet after a theme-refresh: ' + JSON.stringify(s.sheet));
            // Read twice across 600 ms: a late focus or reveal could still move it.
            assert.strictEqual(await sheetTop(), scrolled, 'the re-render moved the sheet\'s scroll');
            await p.page.waitForTimeout(600);
            assert.strictEqual(await sheetTop(), scrolled, 'the sheet\'s scroll moved after the re-render');
          }
          else assert.ok(s.panel.shown && !s.cardShown, 'Edit closed on a theme-refresh');
          assert.strictEqual(p.edits.length, 0);
        } finally { await p.ctx.close(); }
      });

      if (combo.phone) await step(combo.label + ': a theme-refresh before the native scroll event keeps the new sheet scroll in both directions', async () => {
        const p = await newPage(combo);
        try {
          await signIn(p, 'owner');
          await openNode(p, R);
          await p.tap(EDIT_BTN);
          await p.page.waitForSelector(PANEL);
          await p.page.fill(SECTION + ' [data-testid="ac-gain"]', '7.5');
          await editDrawn(p);

          // Start at a known top, with the old scroll event delivered.
          // Waiting two frames is a bounded event-ordering barrier, not a
          // wait for a particular scroll value to turn good.
          await p.page.evaluate((sel) => {
            const d = document.querySelector(sel);
            d.scrollTop = 0;
            window.__ownerSheetScrollSetup = false;
            requestAnimationFrame(() => requestAnimationFrame(() => { window.__ownerSheetScrollSetup = true; }));
          }, SHEET);
          await p.page.waitForFunction(() => window.__ownerSheetScrollSetup === true, null, { timeout: 5000 });

          const readRace = (waitForReplacement) => {
            const r = window.__ownerSheetScrollRace;
            const section = document.getElementById('node-antenna');
            if (waitForReplacement && (!section || section === r.old)) return null;
            const d = section && section.querySelector('[data-testid="station-edit-sheet"]');
            const gain = d && d.querySelector('[data-testid="ac-gain"]');
            return { scroll: d ? Math.round(d.scrollTop) : null, sameDialog: d === r.dialog,
              oldConnected: r.old.isConnected, beforeEvents: r.beforeEvents,
              modal: !!(d && d.isConnected && d.open && d.matches(':modal')),
              gain: gain && gain.value, gainFocused: !!gain && document.activeElement === gain };
          };
          // The node's detail answers are already cached from openNode.
          // Set the scroll and dispatch the real theme event in one task:
          // its re-render can replace the section in microtasks before the
          // pending native scroll event. Do not synthesize that event.
          for (const toBottom of [true, false]) {
            const assigned = await p.page.evaluate(({ sel, toBottom }) => {
              const d = document.querySelector(sel), old = document.getElementById('node-antenna');
              const r = { dialog: d, old, beforeEvents: 0 };
              r.observe = () => { if (old.isConnected) r.beforeEvents++; };
              d.addEventListener('scroll', r.observe);
              const previous = Math.round(d.scrollTop);
              d.scrollTop = toBottom ? d.scrollHeight : 0;
              const target = Math.round(d.scrollTop);
              window.__ownerSheetScrollRace = r;
              window.dispatchEvent(new CustomEvent('theme-refresh'));
              return { previous, target };
            }, { sel: SHEET, toBottom });
            if (toBottom) assert.ok(assigned.previous === 0 && assigned.target > 100, 'scroll down did not take effect: ' + JSON.stringify(assigned));
            else assert.ok(assigned.previous > 100 && assigned.target === 0, 'scroll back to zero did not take effect: ' + JSON.stringify(assigned));

            // Only wait for a new section; a wrong/missing sheet or a bad
            // scroll result must fail the assertions, not be polled away.
            const result = await p.page.waitForFunction(readRace, true, { timeout: 5000 });
            const first = await result.jsonValue();
            await result.dispose();
            const check = (s) => {
              assert.ok(s.sameDialog && !s.oldConnected && s.modal, 'not a real modal adoption: ' + JSON.stringify(s));
              assert.strictEqual(s.beforeEvents, 0, 'native scroll event ran before the section was replaced');
              assert.strictEqual(s.scroll, assigned.target, 'scroll lost before first event: ' + JSON.stringify(s));
              assert.strictEqual(s.gain, '7.5', 'the typed gain was lost');
              assert.ok(s.gainFocused, 'the gain lost its focus');
            };
            check(first);
            await p.page.waitForTimeout(600); // the same late-focus/reveal check as above
            check(await p.page.evaluate(readRace, false));
            await p.page.evaluate(() => {
              const r = window.__ownerSheetScrollRace;
              r.dialog.removeEventListener('scroll', r.observe);
              delete window.__ownerSheetScrollRace;
            });
          }
          assert.strictEqual(p.edits.length, 0);
        } finally { await p.ctx.close(); }
      });

      await step(combo.label + ': change the gain and Save: one edit (no height), the card shows it with no reload', async () => {
        const p = await newPage(combo);
        try {
          await signIn(p, 'owner');
          await openNode(p, R);
          await p.tap(EDIT_BTN);
          await p.page.waitForSelector(PANEL);
          await p.page.waitForFunction((sel) => (document.querySelector(sel) || {}).value === '6.0', SECTION + ' [data-testid="ac-gain"]');
          await p.page.fill(SECTION + ' [data-testid="ac-gain"]', '8.5');
          await p.page.evaluate(() => { window.__noReload = true; });
          await p.tap(SECTION + ' [data-testid="ac-submit"]');
          await p.page.waitForFunction((sel) => /^Saved\./.test((document.querySelector(sel + ' [data-testid="ac-form-status"]') || {}).textContent || ''), SECTION, { timeout: 30000 });
          await p.page.waitForFunction((sel) => /8\.5 dBi/.test((document.querySelector(sel) || {}).textContent || ''), CARD);
          const s = await state(p);
          assert.ok(await p.page.evaluate(() => window.__noReload === true), 'the page reloaded');
          assert.strictEqual(p.edits.length, 1, 'edits: ' + JSON.stringify(p.edits));
          const b = p.edits[0].body;
          assert.ok(!('heightM' in b) && !('clear' in b) && !('clearDetails' in b), 'the unchanged height or a clear was sent: ' + JSON.stringify(b));
          assert.deepStrictEqual({ t: b.details.antennaType, g: b.details.gainDbi, p: b.details.power, w: b.details.batteryWh, s: b.details.solarW, i: b.details.installation },
            { t: 'omni', g: 8.5, p: ['solar', 'battery'], w: 33.3, s: 20, i: 'mast' }, 'not the full details set');
          assert.ok(gainRow(s).includes('8.5 dBi') && gainRow(s).includes('18.5 m above ground'), gainRow(s));
          assert.ok(s.cardShown && s.panel === null && s.sheet === null, 'Edit still open after Save');
          assert.ok(!/[?&](edit|section)=/.test(s.hash), 'Save left &edit or the section in the URL: ' + s.hash);
          assert.ok(s.edit && s.edit.shown, 'no Edit after Save');
          await p.shot('saved');
        } finally { await p.ctx.close(); }
      });

      await step(combo.label + ': ⋯ → Remove height asks first; Cancel sends nothing, Yes sends {clear:true} only', async () => {
        const p = await newPage(combo);
        try {
          await signIn(p, 'owner');
          await openNode(p, R);
          await p.page.waitForSelector(MORE_BTN);
          await p.tap(MORE_BTN);
          await p.page.waitForSelector(CARD + ' [data-testid="station-card-menu"]:not([hidden])');
          let s = await state(p);
          assert.strictEqual(s.more.expanded, 'true');
          const items = await p.page.evaluate((sel) => [...document.querySelectorAll(sel + ' [role="menuitem"]')].map((b) => ({ t: b.textContent, h: b.getBoundingClientRect().height })), CARD);
          assert.deepStrictEqual(items.map((i) => i.t), ['Remove height', 'Remove details']);
          if (combo.phone) assert.ok(items.every((i) => i.h >= 44), 'phone: a menu item under 44 px ' + JSON.stringify(items));
          await p.shot('menu');
          await p.tap(CARD + ' [data-testid="station-card-remove-height"]');
          const confirm = SECTION + ' [data-testid="station-card-confirm"]';
          await p.page.waitForSelector(confirm + ':not([hidden])');
          assert.ok(/antenna height/.test(await p.page.textContent(confirm)));
          await p.shot('confirm');
          await p.tap(confirm + ' [data-testid="station-card-confirm-no"]');
          await p.page.waitForSelector(confirm, { state: 'hidden' });
          assert.strictEqual(p.edits.length, 0, 'Cancel sent a removal');
          s = await state(p);
          assert.ok(gainRow(s).includes('18.5 m above ground'), 'the height went without a Yes');
          assert.strictEqual(s.active, 'station-card-more', 'the focus is not back on ⋯');
          await p.tap(MORE_BTN);
          await p.tap(CARD + ' [data-testid="station-card-remove-height"]');
          await p.tap(confirm + ' [data-testid="station-card-confirm-yes"]');
          await p.page.waitForFunction((sel) => /antenna height was removed/.test((document.querySelector(sel + ' [data-testid="ac-form-status"]') || {}).textContent || ''), SECTION, { timeout: 30000 });
          // The card is drawn again: wait for its rows, not only for the
          // height to leave (an empty card in between has no height either).
          await p.page.waitForFunction((sel) => {
            const t = (document.querySelector(sel) || {}).textContent || '';
            return !/above ground/.test(t) && /dBi/.test(t);
          }, CARD);
          assert.deepStrictEqual(p.edits.map((e) => e.body), [{ clear: true }]);
          s = await state(p);
          // The gain is the one the Save step above gave this node.
          assert.ok(gainRow(s).includes('8.5 dBi'), 'Remove height took the details too: ' + gainRow(s));
          assert.ok(s.scrollW <= s.innerW, 'sideways scroll');
        } finally { await p.ctx.close(); }
      });
    }

    for (const combo of [COMBOS[0], COMBOS[2]]) {
      await step(combo.label + ': &edit=1&field=gain opens Edit at the gain for the owner only', async () => {
        const owner = await newPage(combo);
        try {
          await signIn(owner, 'owner');
          await openNode(owner, REP.deep, '&edit=1&field=gain');
          await owner.page.waitForSelector(PANEL);
          await owner.page.waitForFunction(() => (document.activeElement || {}).getAttribute && document.activeElement.getAttribute('data-testid') === 'ac-gain');
          const s = await state(owner);
          assert.ok(/[?&]section=node-antenna&edit=1$/.test(s.hash), 'field= is used once: ' + s.hash);
          if (combo.phone) assert.ok(s.sheet && s.sheet.modal, 'phone: the deep link did not open the sheet');
          else assert.ok(s.panel.shown && !s.cardShown, 'desktop: the deep link did not open Edit in place');
          await owner.shot('deep-link', combo.phone);
        } finally { await owner.ctx.close(); }
        for (const who of ['', 'stranger']) {
          const v = await newPage(combo);
          try {
            if (who) await signIn(v, who);
            await openNode(v, REP.deep, '&edit=1&field=gain');
            await v.page.waitForSelector(CARD + ' [data-testid="station-card-row"]');
            await v.page.waitForSelector(SECTION + ' [data-testid="station-card-viewer"]');
            await v.page.waitForTimeout(500);
            const s = await state(v);
            assert.ok(!s.edit && !s.more && !s.panel && !s.sheet, (who || 'signed out') + ': owner tools for a non-owner ' + JSON.stringify(s));
            assert.strictEqual(s.height, null, (who || 'signed out') + ': edit fields');
            assert.ok(s.rows.length > 0 && s.cardShown, 'no read-only card');
            assert.ok(!v.requests.some((r) => r.includes('/api/account/nodes/')), (who || 'signed out') + ': an owner request ' + v.requests.join(', '));
          } finally { await v.ctx.close(); }
        }
      });
    }

    // Review PR#1348 F1, N1: the field a deep link asks for still has the
    // focus well after load, past the load-time theme-refresh (it moves the
    // section and reopens a phone's sheet), for every field; battery and
    // solar are their Wh and W inputs, since this node has both ticked.
    const FIELD_TARGET = { height: 'ac-height', hardware: 'ac-hardware', antenna: 'ac-antenna-type', gain: 'ac-gain',
      battery: 'ac-batteryWh', solar: 'ac-solarW', contact: 'ac-contact-public', photo: 'ac-owner-photo-open' };
    for (const combo of [COMBOS[0], COMBOS[2]]) {
      await step(combo.label + ': &edit=1&field= keeps every field focused more than 1 s after load', async () => {
        const p = await newPage(combo);
        try {
          await signIn(p, 'owner');
          const wrong = [];
          for (const [f, id] of Object.entries(FIELD_TARGET)) {
            await openNode(p, REP.deep, '&edit=1&field=' + f);
            await p.page.waitForSelector(PANEL);
            // The load-time theme-changed, which re-renders the page 300 ms
            // later; sent once Edit is open, so it lands after the focus on
            // every run, as it does on a slow load.
            await p.page.evaluate(() => {
              document.getElementById('node-antenna').__before = true;
              window.dispatchEvent(new CustomEvent('theme-changed'));
            });
            await p.page.waitForFunction((sel) => {
              const s = document.getElementById('node-antenna');
              return s && !s.__before && !!document.querySelector(sel);
            }, PANEL);
            await p.page.waitForTimeout(1500);
            const a = await p.page.evaluate(() => {
              const e = document.activeElement;
              return e ? (e.getAttribute('data-testid') || e.tagName) : '';
            });
            if (a !== id) wrong.push(f + ': ' + a);
          }
          assert.deepStrictEqual(wrong, [], 'the focus left the requested field');
        } finally { await p.ctx.close(); }
      });
    }

    // Review PR#1348 (delta) N1: Edit writes ?section=node-antenna; once it
    // closes, a later re-render of the node page (theme-refresh) must not
    // take the #1106 ?section= scroll as a new arrival and scroll back to
    // the section. Run on a page opened without the section, scrolled to
    // the top after Cancel and after Save.
    await step('desktop-light: after Cancel and after Save, a re-render does not scroll back to the section', async () => {
      const p = await newPage(COMBOS[0]);
      const top = () => p.page.evaluate(() => document.getElementById('nodeFullBody').scrollTop);
      const rerenderAtTop = async (what) => {
        await p.page.waitForTimeout(300);
        const far = await p.page.evaluate((sel) => {
          const b = document.getElementById('nodeFullBody');
          b.scrollTop = 0;
          document.getElementById('node-antenna').__before = true;
          window.dispatchEvent(new CustomEvent('theme-refresh'));
          return document.querySelector(sel).getBoundingClientRect().top - b.getBoundingClientRect().top > b.clientHeight;
        }, SECTION);
        assert.ok(far, what + ': the section is in view at the top, so the step proves nothing');
        await p.page.waitForFunction(() => { const s = document.getElementById('node-antenna'); return s && !s.__before && !s.hidden; });
        await p.page.waitForTimeout(1500);
        assert.ok((await top()) <= 3, what + ': the re-render scrolled the page to ' + (await top()) + ' px; hash ' + (await state(p)).hash);
      };
      try {
        await signIn(p, 'owner');
        await p.page.goto(base + '/#/nodes/' + REP.deep.pk, { waitUntil: 'domcontentloaded' });
        await p.page.reload({ waitUntil: 'domcontentloaded' });
        await p.page.waitForSelector(EDIT_BTN);
        await p.page.click(EDIT_BTN);
        await p.page.waitForSelector(PANEL);
        assert.ok(/[?&]section=node-antenna&edit=1$/.test((await state(p)).hash), 'Edit did not write the section');
        await p.page.click(SECTION + ' [data-testid="ac-edit-cancel"]');
        await p.page.waitForSelector(PANEL, { state: 'detached' });
        await rerenderAtTop('Cancel');
        await p.page.click(EDIT_BTN);
        await p.page.waitForSelector(PANEL);
        await p.page.waitForFunction((sel) => (document.querySelector(sel) || {}).value === '6.0', SECTION + ' [data-testid="ac-gain"]');
        await p.page.fill(SECTION + ' [data-testid="ac-gain"]', '6.5');
        await p.page.click(SECTION + ' [data-testid="ac-submit"]');
        await p.page.waitForFunction((sel) => /^Saved\./.test((document.querySelector(sel + ' [data-testid="ac-form-status"]') || {}).textContent || ''), SECTION, { timeout: 30000 });
        await rerenderAtTop('Save');
        assert.strictEqual(p.edits.length, 1, 'edits: ' + JSON.stringify(p.edits));
      } finally { await p.ctx.close(); }
    });

    // #1914: after Save the card above "Saved." is drawn again once /station
    // answers, and the line is shown again if the card pushed it out of view
    // (review PR#1095 F7). Here that answer is late: the step holds GET
    // /station behind a gate and opens it itself (no timed wait), and only
    // once the change log is drawn under the line (#1967): that makes the
    // section taller after Save, and the browser keeps its place (scroll
    // anchoring) with a scroll the reader did not make, the order that left
    // the line out of view on CI. Round 1: the reader scrolls to the top
    // before the answer comes, and stays there. Round 2: the reader does
    // not scroll, and the line is in view.
    for (const combo of [COMBOS[0], COMBOS[2]]) {
      await step(combo.label + ': a late refresh after Save: scrolled away, the page stays; not scrolled, "Saved." is in view', async () => {
        const p = await newPage(combo);
        const STATUS = SECTION + ' [data-testid="ac-form-status"]';
        let gate = null;
        await p.page.route(/\/api\/nodes\/[0-9a-f]{64}\/station$/, async (r) => {
          const g = r.request().method() === 'GET' ? gate : null;
          if (g) { g.reached(); await g.held; }
          await r.continue();
        });
        const hold = () => {
          const g = {};
          g.held = new Promise((k) => { g.open = k; });
          g.asked = new Promise((k) => { g.reached = k; });
          gate = g;
          return g;
        };
        // The line against the top bar (52 px) and the bottom nav, and the
        // page's scroll (the line's nearest scrolling box, or the document).
        const where = () => p.page.evaluate((sel) => {
          const line = document.querySelector(sel);
          let box = line.parentElement;
          while (box && !(box.scrollHeight > box.clientHeight && /auto|scroll/.test(getComputedStyle(box).overflowY))) box = box.parentElement;
          box = box || document.scrollingElement;
          const r = line.getBoundingClientRect();
          const nav = document.querySelector('.bottom-nav');
          const navTop = nav && nav.getBoundingClientRect().height ? nav.getBoundingClientRect().top : window.innerHeight;
          return { top: r.top, bottom: r.bottom, navTop, scroll: box.scrollTop, inView: r.top >= 52 && r.bottom <= navTop };
        }, STATUS);
        // #1967: a red round says who moved the page. From the Save tap on,
        // every scroll event as [ms since Save, the box, its scrollTop, its
        // scrollHeight, the line's top]. A scroll that moves by as much as
        // the box grew is the browser keeping its place (scroll anchoring),
        // not the reader.
        const recordScrolls = () => p.page.evaluate((sel) => {
          if (!window.__e2eScrolls) {
            window.__e2eScrolls = { t0: 0, list: [] };
            document.addEventListener('scroll', (e) => {
              const s = window.__e2eScrolls, t = e.target === document ? document.scrollingElement : e.target;
              const line = document.querySelector(sel);
              if (t && s.list.length < 40) s.list.push([Math.round(performance.now() - s.t0), t.id || t.tagName.toLowerCase(),
                Math.round(t.scrollTop), t.scrollHeight, line ? Math.round(line.getBoundingClientRect().top) : null]);
            }, { capture: true, passive: true });
          }
          window.__e2eScrolls.t0 = performance.now();
          window.__e2eScrolls.list = [];
        }, STATUS);
        const scrollsSinceSave = async () => '; scroll events since Save [ms, box, scrollTop, scrollHeight, line top]: ' +
          JSON.stringify(await p.page.evaluate(() => (window.__e2eScrolls || {}).list || []));
        try {
          await signIn(p, 'owner');
          await openNode(p, REP.late);
          for (const round of ['scrolled', 'still']) {
            await p.tap(EDIT_BTN);
            await p.page.waitForSelector(PANEL);
            await p.page.waitForFunction((sel) => /^\d/.test((document.querySelector(sel) || {}).value || ''), SECTION + ' [data-testid="ac-gain"]');
            await p.page.fill(SECTION + ' [data-testid="ac-gain"]', round === 'scrolled' ? '7.0' : '7.5');
            const g = hold();
            await recordScrolls();
            await p.tap(SECTION + ' [data-testid="ac-submit"]');
            await p.page.waitForFunction((sel) => /^Saved\./.test((document.querySelector(sel) || {}).textContent || ''), STATUS, { timeout: 30000 });
            await g.asked; // the card's refresh is waiting for /station
            // #1967: the change log first, and a frame for the browser's
            // scroll event that keeps its place.
            await p.page.waitForFunction((sel) => !!document.querySelector(sel + ' [data-testid="acst-history"]'), SECTION, { timeout: 15000 });
            await p.page.evaluate(() => new Promise((k) => requestAnimationFrame(() => requestAnimationFrame(k))));
            if (round === 'scrolled') {
              // The reader scrolls the page to the top, away from the line,
              // and the scroll event has fired before the answer comes.
              const moved = await p.page.evaluate((sel) => new Promise((done) => {
                const line = document.querySelector(sel);
                let box = line.parentElement;
                while (box && !(box.scrollHeight > box.clientHeight && /auto|scroll/.test(getComputedStyle(box).overflowY))) box = box.parentElement;
                box = box || document.scrollingElement;
                if (box.scrollTop <= 3) { done(false); return; }
                document.addEventListener('scroll', () => done(true), { capture: true, once: true });
                box.scrollTop = 0;
              }), STATUS);
              assert.ok(moved, 'the page is at the top already, so the round proves nothing');
              assert.ok(!(await where()).inView, 'the line is in view at the top, so the round proves nothing');
            }
            gate = null;
            g.open();
            await p.page.waitForSelector(SECTION + ' [data-testid="ac-station"]:not([hidden])');
            // Two frames: the reveal runs in the refresh's own task.
            await p.page.evaluate(() => new Promise((k) => requestAnimationFrame(() => requestAnimationFrame(k))));
            const w = await where();
            if (round === 'scrolled') assert.ok(w.scroll <= 3, 'the late refresh scrolled the page back to "Saved.": ' + JSON.stringify(w) + (w.scroll <= 3 ? '' : await scrollsSinceSave()));
            else assert.ok(w.inView, '"Saved." is out of view after the late refresh: ' + JSON.stringify(w) + (w.inView ? '' : await scrollsSinceSave()));
            assert.ok(gainRow(await state(p)).includes(round === 'scrolled' ? '7.0' : '7.5'), 'the card does not show the saved gain');
          }
          assert.strictEqual(p.edits.length, 2, 'edits: ' + JSON.stringify(p.edits));
        } finally { await p.ctx.close(); }
      });
    }

    await step('desktop-light: ⋯ → Remove details → Yes sends {clearDetails:true} only; the height stays', async () => {
      const p = await newPage(COMBOS[0]);
      try {
        await signIn(p, 'owner');
        await openNode(p, REP.details);
        await p.page.click(MORE_BTN);
        await p.page.click(CARD + ' [data-testid="station-card-remove-details"]');
        const confirm = SECTION + ' [data-testid="station-card-confirm"]';
        await p.page.waitForSelector(confirm + ':not([hidden])');
        assert.ok(/station details/.test(await p.page.textContent(confirm)));
        await p.page.click(confirm + ' [data-testid="station-card-confirm-yes"]');
        await p.page.waitForFunction((sel) => /station details were removed/.test((document.querySelector(sel + ' [data-testid="ac-form-status"]') || {}).textContent || ''), SECTION, { timeout: 30000 });
        await p.page.waitForFunction((sel) => {
          const t = (document.querySelector(sel) || {}).textContent || '';
          return !/dBi/.test(t) && /above ground/.test(t);
        }, CARD);
        assert.deepStrictEqual(p.edits.map((e) => e.body), [{ clearDetails: true }]);
        const s = await state(p);
        assert.deepStrictEqual(s.rows, [['antenna', '18.5 m above ground']]);
      } finally { await p.ctx.close(); }
    });

    // phone-dark first: desktop-light then saves to the same node.
    for (const combo of [COMBOS[3], COMBOS[0]]) {
      await step(combo.label + ': nothing given yet: the empty card with Edit; a height and an antenna type saved make its rows', async () => {
        const p = await newPage(combo);
        try {
          await signIn(p, 'owner');
          await p.page.goto(base + '/#/nodes/' + REP.empty.pk + '?section=node-antenna', { waitUntil: 'domcontentloaded' });
          await p.page.reload({ waitUntil: 'domcontentloaded' });
          await p.page.waitForSelector(EDIT_BTN);
          const empty = await p.page.textContent(CARD + ' [data-testid="station-card-empty"]');
          assert.ok(/Nothing is given/.test(empty), empty);
          assert.strictEqual(await p.page.locator(CARD + ' [data-testid="station-card-footer"]').count(), 0);
          if (combo.label !== 'desktop-light') return;
          await p.tap(EDIT_BTN);
          await p.page.waitForSelector(PANEL);
          await p.page.fill(SECTION + ' [data-testid="ac-height"]', '12');
          await p.page.selectOption(SECTION + ' [data-testid="ac-antenna-type"]', 'yagi');
          await p.tap(SECTION + ' [data-testid="ac-submit"]');
          await p.page.waitForFunction((sel) => /^Saved\./.test((document.querySelector(sel + ' [data-testid="ac-form-status"]') || {}).textContent || ''), SECTION, { timeout: 30000 });
          await p.page.waitForFunction((sel) => /Yagi/.test((document.querySelector(sel) || {}).textContent || ''), CARD);
          assert.strictEqual(p.edits.length, 1);
          assert.strictEqual(p.edits[0].body.heightM, 12);
          assert.strictEqual(p.edits[0].body.details.antennaType, 'yagi');
          const s = await state(p);
          assert.deepStrictEqual(s.rows, [['antenna', 'Yagi · 12 m above ground']]);
        } finally { await p.ctx.close(); }
      });
    }

    await step('a hidden identity the owner is linked to: the node page is the 404, no Edit anywhere', async () => {
      const p = await newPage(COMBOS[0]);
      try {
        await signIn(p, 'owner');
        await p.page.goto(base + '/#/nodes/' + REP.hidden.pk + '?section=node-antenna&edit=1', { waitUntil: 'domcontentloaded' });
        await p.page.reload({ waitUntil: 'domcontentloaded' });
        await p.page.waitForFunction(() => /not found/i.test((document.getElementById('app') || document.body).textContent));
        await p.page.waitForTimeout(500);
        assert.strictEqual(await p.page.locator('#node-antenna, [data-testid="station-card-edit"], [data-testid="ac-edit"]').count(), 0);
        assert.strictEqual(p.edits.length, 0);
      } finally { await p.ctx.close(); }
    });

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
