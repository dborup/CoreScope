#!/usr/bin/env node
/* E2E (#1306 M1): the read-only station card on the node page, and no code
 * form on a node with a verified owner, against the real binaries.
 *
 * Starts its own ingestor and server (both built from this repo) on a temp
 * copy of the E2E fixture database with accounts (companion sign-in),
 * antenna claims, station details and photos on, and the hidden name
 * prefix "private-" (#1023), behind the minimal MQTT broker of
 * tests/e2e-real-stack.js. Seeded before the server starts:
 *   P1306 Verified  an active verified link of the owner's account, approved
 *                   station details saved through it (every public field,
 *                   a public contact with markup) and one approved photo
 *                   (the cover);
 *   P1306 Self      an active self-reported link, approved details;
 *   P1306 Open      no link: an approved anonymous code claim;
 *   private-1306    positioned, approved details, hidden by name prefix;
 *   two companions with accounts: the owner of P1306 Verified, and a
 *   stranger who owns nothing.
 * The server runs without the terrain profile, so /antenna answers 503;
 * the owner height on P1306 Verified is answered in the browser in the
 * shape of GET /api/nodes/{pk}/antenna, and photo files (never written
 * here) in the browser with a JPEG drawn in the page. Nothing else is
 * stubbed.
 *
 *   1280x800 and 375x560 (touch), light and dark:
 *     1. Verified, signed out: the card with its rows (icons, no "—"), the
 *        owner height in the Antenna row and no "This site's height" line,
 *        the footer "Given by the node owner · confirmed <day>" with the
 *        verified badge, one muted "Is this your node? Sign in to manage
 *        it" line to #/account, NO code form and no "Claim this node";
 *        the hostile contact is text and the administrator contact
 *        is nowhere; the thumbnail sits right of the rows
 *        (desktop) or beside the title (phone); no sideways scroll; 44 px
 *        targets on the phone; one /station and one /antenna request;
 *     2. the thumbnail opens the photo gallery dialog, Esc closes it and
 *        the focus goes back to the thumbnail;
 *     3. Self-reported, signed out: "Self-reported by the owner", the
 *        outlined badge and the caveat; the sign-in line; "Claim this node"
 *        folded (aria-expanded false, no form) and a tap opens the
 *        claim stepper (#1306 M4);
 *     4. No owner: the card without a badge, no sign-in line, "Claim this
 *        node" folded and opening the claim stepper (#1306 M4);
 *   375x560 (touch), dark:
 *     4b. the ?section= hold lets go of a script scroll right after its
 *        own arrival scroll: the page stays put, and a tap opens the
 *        stepper (#1453);
 *   desktop 1280x800:
 *     5. a hidden identity: the node page is the 404, and with the node
 *        answered to the page anyway the /station 404 keeps the whole
 *        section hidden (no card, no form, no claim button);
 *     6. a signed-in stranger on the verified node: "Link it in your
 *        account" to the account's links tab for this node, no form;
 *     7. the signed-in owner: the card with Edit and ⋯ (#1306 M2), the
 *        owner's form only on Edit, no sign-in line and no claim button;
 *   and no uncaught page error, and no script from a value ran.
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
const NAME = 'test-1306-station-card-e2e.js';
const DAY = 86400000;
const API_KEY = 'e2e-1306-station-card-admin-key-0123456789';

const SECTION = '#node-antenna[data-testid="antenna-claim"]';
const CARD = SECTION + ' [data-testid="station-card"]';
const CONTACT = 'Al <img src=x onerror=__x1306=1>'; // contact_public holds up to 32 chars
const ADMIN_CONTACT = 'ADMIN1306X'; // the owner's contact for the administrator only
const PHOTO = { id: '1306e2e000000001', w: 800, h: 600 };
const REP = {
  ver: { pk: '5f' + '61'.repeat(31), name: 'P1306 Verified', lat: 55.731, lon: 12.531, claim: 'c1306e2e00000001' },
  self: { pk: '5f' + '62'.repeat(31), name: 'P1306 Self', lat: 55.732, lon: 12.532, claim: 'c1306e2e00000002' },
  open: { pk: '5f' + '63'.repeat(31), name: 'P1306 Open', lat: 55.733, lon: 12.533, claim: 'c1306e2e00000003' },
  hidden: { pk: '5f' + '64'.repeat(31), name: 'private-1306', lat: 55.734, lon: 12.534, claim: 'c1306e2e00000004' },
};
const APPROVED_AT = Date.UTC(2026, 11, 13, 12); // 13 Dec 2026
// E2E_LOCALE (e.g. en-US, da-DK) runs the pages in that browser locale;
// unset, the browser's own. The expected day is the app's own
// Account.dateText in the page (dayText), never a hardcoded shape.
const LOCALE = process.env.E2E_LOCALE || undefined;
const OWNER_H = { antennaM: 18.5, antennaSource: 'owner', assumed: false };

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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'corescope-1306-e2e-'));
  const procs = createProcesses(dir);
  const broker = await startFakeBroker();
  const port = await portFrom(17306);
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
    // after the proofs and the approvals.
    const iso = new Date().toISOString();
    const now = Date.now();
    const aids = {};
    Object.entries(people).forEach(([k, o]) => {
      sql(`INSERT INTO nodes (public_key, name, role, last_seen, first_seen, advert_count) VALUES ('${o.pk}', 'E2E 1306 ${k}', 'companion', '${iso}', '${iso}', 1)`);
      aids[k] = seedAccount(sql, o.pk);
    });
    for (const r of Object.values(REP)) {
      sql(`INSERT INTO nodes (public_key, name, role, lat, lon, last_seen, first_seen, advert_count) VALUES ('${r.pk}', '${r.name}', 'repeater', ${r.lat}, ${r.lon}, '${iso}', '${iso}', 1)`);
    }
    const link = (n, rep, tier, aid) => {
      const id = String(n).padStart(32, 'e');
      const verified = tier === 'verified';
      sql(`INSERT INTO account_node_links (link_id, account_id, pubkey, tier, method, status, proof_hash, created_at)
           VALUES ('${id}', '${aid}', '${rep.pk}', '${tier}', '${verified ? 'manual' : 'admin_login'}', 'active', ${verified ? "'ab12cd34ef567890'" : 'NULL'}, ${now - 3 * DAY})`);
      return id;
    };
    const verLink = link(1, REP.ver, 'verified', aids.owner);
    // A self-reported owner is someone else: a third account, no companion.
    const selfAid = crypto.randomBytes(16).toString('hex');
    sql(`INSERT INTO accounts (account_id, created_at, last_login_at) VALUES ('${selfAid}', ${now}, ${now})`);
    const selfLink = link(2, REP.self, 'self_reported', selfAid);
    const claim = (r, cols, vals, via) => {
      const proven = APPROVED_AT - 60000;
      sql(`INSERT INTO node_antenna_claims (request_id, pubkey, code, status, created_at, expires_at, proven_at, proof_lat, proof_lon,
             reviewed_at, approved_by, details_op, details_in_force${cols ? ', ' + cols : ''}${via ? ', via, account_id, link_id' : ''})
           VALUES ('${r.claim}', '${r.pk}', 'ABC234', 'approved', ${proven - 60000}, ${proven + DAY}, ${proven}, ${r.lat}, ${r.lon},
             ${APPROVED_AT}, 'admin', 'set', 1${vals ? ', ' + vals : ''}${via ? `, 'link', '${via.aid}', '${via.link}'` : ''})`);
    };
    claim(REP.ver, 'antenna_type, gain_dbi, power_mask, battery_wh, solar_w, installation, contact_public, hardware, tx_power_dbm, cable_loss_db',
      `'omni', 6, 6, 33.3, 20, 'mast', '${CONTACT.replace(/'/g, "''")}', 'heltec-v3', 22, 1.5`, { aid: aids.owner, link: verLink });
    claim(REP.self, 'antenna_type, installation', `'yagi', 'roof'`, { aid: selfAid, link: selfLink });
    claim(REP.open, 'antenna_type', `'omni'`, null);
    claim(REP.hidden, 'antenna_type, contact_public', `'omni', 'HIDDEN1306'`, null);
    // The administrator contact of the same claim: never public (#898).
    sql(`INSERT INTO node_claim_admin_contacts (request_id, contact) VALUES ('${REP.ver.claim}', '${ADMIN_CONTACT}')`);
    sql(`INSERT INTO node_claim_photos (photo_id, request_id, pubkey, status, sha256, thumb_sha256, bytes, width, height, created_at, reviewed_at)
         VALUES ('${PHOTO.id}', '${REP.ver.claim}', '${REP.ver.pk}', 'approved', '${'a'.repeat(64)}', '${'b'.repeat(64)}', 1000, ${PHOTO.w}, ${PHOTO.h}, ${APPROVED_AT}, ${APPROVED_AT})`);

    const server = procs.start('server', SERVER_BIN, ['-port', String(port), '-db', db, '-public', PUBLIC_DIR, '-config-dir', serverDir]);
    await waitFor('server health', async () => {
      if (server.exitCode !== null) throw new Error('server exited: see ' + server.logFile);
      return (await fetch(base + '/api/healthz')).ok;
    }, 60000);
    await waitFor('accounts available (session key)', async () => (await (await fetch(base + '/api/account/config')).json()).available, 30000);
    console.log(`\n=== ${NAME} against ${base} ===\n`);

    await step('API: the tiers, the station answers and the hidden 404s as the card reads them', async () => {
      const node = async (pk) => fetch(base + '/api/nodes/' + pk);
      assert.strictEqual((await (await node(REP.ver.pk)).json()).node.ownerTier, 'verified');
      assert.strictEqual((await (await node(REP.self.pk)).json()).node.ownerTier, 'self_reported');
      assert.strictEqual((await (await node(REP.open.pk)).json()).node.ownerTier, undefined);
      const st = await (await fetch(base + '/api/nodes/' + REP.ver.pk + '/station')).json();
      assert.strictEqual(st.details.contactPublic, CONTACT);
      assert.ok(!JSON.stringify(st).includes(ADMIN_CONTACT), 'the administrator contact is served');
      assert.deepStrictEqual(st.details.power, ['solar', 'battery']);
      assert.strictEqual(st.coverPhotoId, PHOTO.id);
      assert.strictEqual(st.approvedAt, APPROVED_AT);
      assert.strictEqual((await node(REP.hidden.pk)).status, 404, 'the hidden node page');
      const hs = await fetch(base + '/api/nodes/' + REP.hidden.pk + '/station');
      assert.strictEqual(hs.status, 404, 'the hidden /station');
      assert.ok(!(await hs.text()).includes('HIDDEN1306'));
      assert.strictEqual((await fetch(base + '/api/nodes/' + REP.ver.pk + '/antenna')).status, 503, 'the terrain profile is off');
    });

    async function newPage(o) {
      const ctx = await browser.newContext({ viewport: o.vp, hasTouch: !!o.phone, isMobile: !!o.phone, locale: LOCALE });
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
      page.on('request', (r) => { if (r.url().includes('/api/')) requests.push(new URL(r.url()).pathname); });
      // The owner height (the terrain profile is off here) and the photo
      // files (none on disk) are answered in the browser.
      // #1734: the page asks /antenna only while the claims config says the
      // terrain profile is on (antennaHeights); this server has it off.
      await page.route(/\/api\/antenna-claims\/config$/, async (r) => {
        const response = await r.fetch();
        await r.fulfill({ response, json: Object.assign(await response.json(), { antennaHeights: true }) });
      });
      await page.route(new RegExp('/api/nodes/' + REP.ver.pk + '/antenna$'), (r) =>
        r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(OWNER_H) }));
      let jpeg = null;
      await page.route(/\/api\/nodes\/[0-9a-f]{64}\/photo\/[0-9a-f]{16}\.jpg/, async (r) => {
        // A thumbnail asked for just before the step closes its page: the
        // JPEG is drawn in that page, so it fails then. An unhandled
        // rejection here ended node before the stack's cleanup.
        try {
          if (!jpeg) jpeg = await JPEG.makeJpeg(page, PHOTO.w, PHOTO.h, 0.8);
          await r.fulfill({ status: 200, contentType: 'image/jpeg', body: jpeg });
        } catch (_) { /* the page is closed */ }
      });
      const api = (method, p, body) => page.evaluate(async ([m, u, b]) => {
        const r = await fetch('/api' + u, { method: m, credentials: 'same-origin', headers: b ? { 'Content-Type': 'application/json' } : {}, body: b ? JSON.stringify(b) : undefined });
        return { status: r.status, body: await r.json().catch(() => null) };
      }, [method, p, body]);
      const tap = (sel) => (o.phone ? tapWhenSettled(page, sel) : page.click(sel));
      const shot = async (n, whole) => {
        if (!SHOT_DIR) return;
        await page.waitForTimeout(300);
        await (whole ? page : page.locator(SECTION)).screenshot({ path: path.join(SHOT_DIR, n + '-' + o.label + '.png') });
      };
      return { ctx, page, api, tap, shot, requests, o };
    }

    // openNode opens the node page from a cold start: the account (and its
    // links) is read once per page load, and a hash change alone is no
    // load (after a sign-in on #/home). The ?section= link scrolls the page
    // to the owner section by itself, smoothly, about when the card shows;
    // a tap aimed before that scroll ended landed on the card above "Claim
    // this node" (#1396, CI at 375x560: the form never opened). So no step
    // taps until that arrival scroll has finished, as a reader would.
    async function openNode(p, rep) {
      await p.page.goto(base + '/#/nodes/' + rep.pk + '?section=node-antenna', { waitUntil: 'domcontentloaded' });
      await p.page.reload({ waitUntil: 'domcontentloaded' });
      await p.page.waitForSelector(SECTION + ':not([hidden])');
      await p.page.waitForSelector(CARD);
      await waitForArrivalScroll(p.page);
    }

    // tapOpens taps sel and waits for openSel. When that does not show
    // (#1453, CI at 375x560), the error names where the tap landed and on
    // what, the element under that point now, whether the tapped control
    // is still the one in the page (a re-render), and every scroll, page
    // re-render and hash change from just before the tap until then.
    async function tapOpens(p, sel, openSel) {
      await p.page.evaluate((s) => {
        const t0 = performance.now(), rec = [];
        const at = () => Math.round(performance.now() - t0) + ' ms ';
        const name = (e) => (!e || e.nodeType !== 1 ? String(e && e.nodeName) : e.tagName.toLowerCase() + (e.id ? '#' + e.id : '') +
          (e.getAttribute('data-testid') ? '[data-testid=' + e.getAttribute('data-testid') + ']' : '') + ' "' + (e.textContent || '').trim().slice(0, 40) + '"');
        const L = { capture: true, passive: true };
        const on = (target, ty, fn) => target.addEventListener(ty, (e) => { if (window.__tapRec === rec) fn(e); }, L);
        for (const ty of ['touchstart', 'pointerdown', 'click']) {
          on(window, ty, (e) => {
            const pt = (e.touches && e.touches[0]) || e;
            rec.push(at() + ty + ' at (' + Math.round(pt.clientX) + ', ' + Math.round(pt.clientY) + ') on ' + name(e.target));
            if (ty === 'click') window.__tapAt = { x: pt.clientX, y: pt.clientY };
          });
        }
        on(document, 'scroll', (e) => rec.push(at() + 'scroll ' + (e.target === document ? 'document' : name(e.target).split(' ')[0] + ' to ' + Math.round(e.target.scrollTop))));
        on(window, 'theme-refresh', () => rec.push(at() + 'theme-refresh (the node page renders again)'));
        on(window, 'hashchange', () => rec.push(at() + 'hashchange to ' + location.hash));
        window.__tapRec = rec;
        window.__tapCtl = document.querySelector(s);
        window.__tapAt = null;
      }, sel);
      await p.tap(sel);
      try {
        await p.page.waitForSelector(openSel);
      } catch (e) {
        const r = await p.page.evaluate((s) => {
          const pt = window.__tapAt;
          const t = pt && document.elementFromPoint(pt.x, pt.y);
          return {
            events: window.__tapRec, tap: pt,
            underNow: t ? t.tagName.toLowerCase() + (t.getAttribute('data-testid') ? '[data-testid=' + t.getAttribute('data-testid') + ']' : '') : null,
            sameControl: document.querySelector(s) === window.__tapCtl, connected: !!(window.__tapCtl && window.__tapCtl.isConnected), hash: location.hash,
          };
        }, sel).catch((err) => ({ error: String(err) }));
        throw new Error(e.message + '\n    the tap (' + sel + '): ' + JSON.stringify(r, null, 1));
      }
    }

    // dayText: the confirmed day in the app's own date format
    // (Account.dateText, the page's locale), e.g. "13 Dec 2026", "Dec 13, 2026".
    const dayText = async (p) => {
      const d = await p.page.evaluate((ms) => window.Account.dateText(ms), APPROVED_AT);
      assert.ok(d, 'Account.dateText gave no day');
      return d;
    };

    const cardState = (p) => p.page.evaluate((sel) => {
      const sec = document.querySelector(sel);
      const card = sec.querySelector('[data-testid="station-card"]');
      const rows = [...card.querySelectorAll('[data-testid="station-card-row"]')].map((r) => ({
        key: r.getAttribute('data-row'), label: r.querySelector('dt').textContent, value: r.querySelector('dd').textContent,
        icon: (r.querySelector('dt use') || { getAttribute: () => '' }).getAttribute('href'),
      }));
      const line = sec.querySelector('[data-testid="station-card-viewer"]');
      const link = line && line.querySelector('a');
      const vis = (e) => !!e && !e.closest('[hidden]') && e.getClientRects().length > 0;
      const cur = sec.querySelector('[data-testid="ac-current"]');
      const badge = card.querySelector('[data-testid="station-card-badge"]');
      const claimBtn = sec.querySelector('[data-testid="ac-claim-open"]');
      return {
        rows,
        footer: card.querySelector('[data-testid="station-card-footer"]').textContent,
        badge: badge ? { tier: badge.getAttribute('data-owner-tier'), cls: badge.className, text: badge.textContent, h: badge.getBoundingClientRect().height } : null,
        caveat: (card.querySelector('[data-testid="station-card-caveat"]') || {}).textContent || '',
        line: line ? { text: line.textContent, href: link && link.getAttribute('href'), h: link.getBoundingClientRect().height } : null,
        currentShown: vis(cur),
        form: !!sec.querySelector('.ac-form'),
        formShown: vis(sec.querySelector('.ac-form')),
        // #1306 M4: the anonymous claim is the "Claim this node" stepper.
        stepper: vis(sec.querySelector('[data-testid="ac-stepper"]')),
        claimBtn: claimBtn ? { shown: vis(claimBtn), expanded: claimBtn.getAttribute('aria-expanded'), h: claimBtn.getBoundingClientRect().height } : null,
        ownerHint: !!sec.querySelector('[data-testid="acst-owner-hint"]'),
        // #1306 M2: the owner's tools, for the owner only.
        tools: !!sec.querySelector('[data-testid="station-card-edit"], [data-testid="station-card-more"], [data-testid="ac-edit"]'),
        scrollW: document.documentElement.scrollWidth, innerW: window.innerWidth,
        xss: !!window.__x1306,
      };
    }, SECTION);

    const COMBOS = [
      { label: 'desktop-light', vp: { width: 1280, height: 800 }, theme: 'light' },
      { label: 'desktop-dark', vp: { width: 1280, height: 800 }, theme: 'dark' },
      { label: 'phone-light', vp: { width: 375, height: 560 }, theme: 'light', phone: true },
      { label: 'phone-dark', vp: { width: 375, height: 560 }, theme: 'dark', phone: true },
    ];

    for (const combo of COMBOS) {
      await step(combo.label + ': verified owner, signed out: the card, one sign-in line, no code form', async () => {
        const p = await newPage(combo);
        try {
          await openNode(p, REP.ver);
          await p.page.waitForSelector(CARD + ' [data-testid="station-card-row"][data-row="hardware"]');
          await p.page.waitForSelector(SECTION + ' [data-testid="station-card-viewer"]');
          const s = await cardState(p);
          assert.deepStrictEqual(s.rows.map((r) => [r.key, r.label, r.value]), [
            ['hardware', 'Hardware', 'Heltec v3 · ESP32-S3 · SX1262'],
            ['antenna', 'Antenna', 'Omni · 6.0 dBi · 18.5 m above ground'],
            ['radio', 'Radio', '22.0 dBm at the antenna port · cable loss 1.5 dB · ≈ 26.5 dBm EIRP'],
            ['power', 'Power', 'Solar + Battery · 33.3 Wh battery · 20 W solar panel'],
            ['installation', 'Installation', 'Mast'],
            ['contact', 'Owner contact', CONTACT],
          ]);
          for (const r of s.rows) assert.ok(/^\/icons\/phosphor-sprite\.svg#ph-[a-z-]+$/.test(r.icon), 'icon ' + r.icon);
          assert.ok(!s.rows.some((r) => r.value === '—' || !r.value.trim()), 'an empty row');
          assert.ok(!s.currentShown, 'the "This site’s height" line shows an owner height');
          assert.ok(s.footer.startsWith('Given by the node owner · confirmed ' + await dayText(p)), s.footer);
          assert.deepStrictEqual(s.badge && [s.badge.tier, s.badge.text], ['verified', 'Verified owner']);
          assert.ok(/owner-badge-verified/.test(s.badge.cls));
          assert.strictEqual(s.caveat, '');
          assert.ok(s.line && s.line.text === 'Is this your node? Sign in to manage it' && s.line.href === '#/account', JSON.stringify(s.line));
          assert.strictEqual(s.form, false, 'a code form on a node with a verified owner');
          assert.strictEqual(s.stepper, false, 'the claim stepper on a node with a verified owner');
          assert.strictEqual(s.claimBtn, null, '"Claim this node" on a node with a verified owner');
          assert.strictEqual(s.tools, false, 'Edit or ⋯ for a signed-out visitor');
          assert.strictEqual(await p.page.locator(SECTION + ' [data-testid="station-card-viewer"]').count(), 1, 'one line');
          assert.ok(!s.xss, 'a script from the contact ran');
          assert.ok(!(await p.page.content()).includes(ADMIN_CONTACT), 'the administrator contact is on the page');
          assert.ok(s.scrollW <= s.innerW, 'sideways scroll ' + s.scrollW + ' > ' + s.innerW);
          // The thumbnail: right of the rows on a desktop, beside the title
          // on a phone (owner decision 8).
          const g = await p.page.evaluate((sel) => {
            const r = (q) => { const e = document.querySelector(sel + ' ' + q); const b = e.getBoundingClientRect(); return { x: b.x, y: b.y, w: b.width, h: b.height, r: b.right, b: b.bottom }; };
            return { thumb: r('[data-testid="station-card-thumb"]'), title: r('.sc-title'), rows: r('.sc-rows'), card: r('[data-testid="station-card"]') };
          }, SECTION);
          assert.ok(g.thumb.r <= g.card.r + 0.5 && g.thumb.x >= 0, 'the thumbnail leaves the card ' + JSON.stringify(g));
          if (combo.phone) {
            assert.ok(g.thumb.y < g.rows.y && g.thumb.x > g.title.r, 'phone: the thumbnail is not beside the title ' + JSON.stringify(g));
            assert.ok(g.thumb.w >= 44 && g.thumb.h >= 44, 'phone: the thumbnail is under 44 px');
            assert.ok(s.line.h >= 44, 'phone: the sign-in link is under 44 px: ' + s.line.h);
          } else {
            assert.ok(g.thumb.x >= g.rows.r && g.thumb.y < g.rows.b, 'desktop: the thumbnail is not right of the rows ' + JSON.stringify(g));
          }
          // +0 requests: /station and /antenna once each for this page.
          const count = (suffix) => p.requests.filter((u) => u === '/api/nodes/' + REP.ver.pk + suffix).length;
          assert.strictEqual(count('/station'), 1, '/station asked ' + count('/station') + ' times');
          assert.strictEqual(count('/antenna'), 1, '/antenna asked ' + count('/antenna') + ' times');
          await p.shot('verified-signed-out');
        } finally { await p.ctx.close(); }
      });
    }

    for (const combo of [COMBOS[0], COMBOS[3]]) {
      await step(combo.label + ': the thumbnail opens the photo gallery; Esc closes it and the focus returns', async () => {
        const p = await newPage(combo);
        try {
          await openNode(p, REP.ver);
          const thumb = SECTION + ' [data-testid="station-card-thumb"]';
          await p.page.waitForSelector(thumb);
          await p.page.waitForFunction((s) => { const i = document.querySelector(s + ' img'); return i && i.complete && i.naturalWidth > 0; }, thumb);
          await p.tap(thumb);
          const dlg = SECTION + ' [data-testid="station-card-gallery"]';
          await p.page.waitForSelector(dlg + '[open]');
          const g = await p.page.evaluate((d) => {
            const e = document.querySelector(d);
            const imgs = [...e.querySelectorAll('[data-testid="ac-photos"] img')];
            const b = e.getBoundingClientRect();
            return { modal: e.matches(':modal'), imgs: imgs.map((i) => i.getAttribute('src')), r: b.right, x: b.x,
              caption: (e.querySelector('.ac-photo-caption') || {}).textContent };
          }, dlg);
          assert.ok(g.modal, 'not a modal dialog');
          // One date format in the card's footer and the gallery's caption
          // (review PR#1333 F7).
          assert.strictEqual(g.caption, 'Confirmed by the owner, ' + await dayText(p));
          assert.deepStrictEqual(g.imgs, ['/api/nodes/' + REP.ver.pk + '/photo/' + PHOTO.id + '.jpg?size=thumb']);
          assert.ok(g.x >= 0 && g.r <= combo.vp.width + 0.5, 'the dialog leaves the screen ' + JSON.stringify(g));
          assert.ok(Math.abs((g.x + g.r) / 2 - combo.vp.width / 2) < 2, 'the dialog is not centred ' + JSON.stringify(g));
          await p.shot('gallery', true);
          await p.page.keyboard.press('Escape');
          await p.page.waitForSelector(dlg + ':not([open])', { state: 'attached' });
          const back = await p.page.evaluate((t) => document.activeElement === document.querySelector(t), thumb);
          assert.ok(back, 'the focus did not return to the thumbnail');
        } finally { await p.ctx.close(); }
      });
    }

    // Review PR#1333 F1: a theme-refresh rebuilds the node page and adopt()
    // moves the section's content, the open gallery included, into the new
    // section. The gallery must stay modal there: Esc closes it (and only
    // it), and the focus returns to the thumbnail.
    for (const combo of [COMBOS[0], COMBOS[3]]) {
      await step(combo.label + ': a theme-refresh with the gallery open keeps it modal; Esc still closes it', async () => {
        const p = await newPage(combo);
        try {
          await openNode(p, REP.ver);
          const thumb = SECTION + ' [data-testid="station-card-thumb"]';
          const dlg = SECTION + ' [data-testid="station-card-gallery"]';
          await p.page.waitForFunction((s) => { const i = document.querySelector(s + ' img'); return i && i.complete && i.naturalWidth > 0; }, thumb);
          await p.tap(thumb);
          await p.page.waitForSelector(dlg + '[open]');
          await p.page.evaluate(() => {
            document.getElementById('node-antenna').__before = true;
            window.dispatchEvent(new CustomEvent('theme-refresh'));
          });
          // The new section has the gallery: adopt() has run.
          await p.page.waitForFunction((d) => {
            const s = document.getElementById('node-antenna');
            return s && !s.__before && !!document.querySelector(d);
          }, dlg);
          const hash = await p.page.evaluate(() => location.hash);
          const st = await p.page.evaluate((d) => { const e = document.querySelector(d); return { open: e.open, modal: e.matches(':modal') }; }, dlg);
          assert.deepStrictEqual(st, { open: true, modal: true }, 'the gallery after a theme-refresh: ' + JSON.stringify(st));
          await p.page.keyboard.press('Escape');
          await p.page.waitForSelector(dlg + ':not([open])', { state: 'attached', timeout: 3000 });
          assert.strictEqual(await p.page.evaluate(() => location.hash), hash, 'Esc left the node page');
          // The gallery's 'close' event gives the focus back to the
          // thumbnail a task after [open] went: the move in adopt() blurred
          // the thumbnail, so the reopened gallery has none to restore
          // natively at once.
          const back = await p.page.waitForFunction((t) => document.activeElement === document.querySelector(t), thumb, { timeout: 3000 })
            .then(() => true, () => false);
          assert.ok(back, 'the focus did not return to the thumbnail');
        } finally { await p.ctx.close(); }
      });
    }

    for (const combo of COMBOS) {
      await step(combo.label + ': self-reported owner: the self footer and caveat; "Claim this node" folded, a tap opens the stepper', async () => {
        const p = await newPage(combo);
        try {
          await openNode(p, REP.self);
          await p.page.waitForSelector(SECTION + ' [data-testid="ac-claim-open"]');
          let s = await cardState(p);
          assert.deepStrictEqual(s.rows.map((r) => [r.key, r.value]), [['antenna', 'Yagi'], ['installation', 'Roof']]);
          assert.strictEqual(s.footer.startsWith('Self-reported by the owner'), true, s.footer);
          assert.ok(!/confirmed/.test(s.footer), s.footer);
          assert.deepStrictEqual(s.badge && [s.badge.tier, s.badge.text], ['self_reported', 'Owner']);
          assert.ok(/owner-badge-self/.test(s.badge.cls) && !/owner-badge-verified/.test(s.badge.cls));
          // The footer badge is no link: no 44 px tap box on a touch screen.
          assert.ok(s.badge.h <= 32, 'the footer badge is ' + s.badge.h + ' px high');
          assert.ok(/has not checked this itself/.test(s.caveat), s.caveat);
          assert.strictEqual(s.tools, false, 'Edit or ⋯ for a signed-out visitor');
          assert.ok(s.line && s.line.text === 'Is this your node? Sign in to manage it', JSON.stringify(s.line));
          assert.ok(s.claimBtn && s.claimBtn.shown && s.claimBtn.expanded === 'false', JSON.stringify(s.claimBtn));
          assert.strictEqual(s.formShown, false, 'the form is not folded');
          if (combo.phone) assert.ok(s.claimBtn.h >= 44, 'phone: "Claim this node" under 44 px');
          assert.ok(s.scrollW <= s.innerW, 'sideways scroll');
          await p.shot('self-folded');
          await tapOpens(p, SECTION + ' [data-testid="ac-claim-open"]', SECTION + ' [data-testid="ac-next"]:visible');
          s = await cardState(p);
          assert.ok(s.formShown && s.stepper && s.claimBtn.expanded === 'true', JSON.stringify(s.claimBtn));
          assert.ok(s.scrollW <= s.innerW, 'sideways scroll with the form open');
        } finally { await p.ctx.close(); }
      });
    }

    // #1453 (CI at 375x560, dark): the tap on "Claim this node" did not open
    // the stepper. The node page's ?section= hold had made the arrival
    // scroll itself (its 250 ms tick came before the owner section's own
    // scroll, 50 ms after the section shows); the tap helper's centring
    // came before the hold's next tick, which took it for the hold's own
    // scroll, and the hold then put the section top back every 250 ms: the
    // page jumped 122 px between the helper's last read and the tap, which
    // landed on the card's caveat. Here the owner section's own scroll runs
    // late, as on a loaded machine, so the hold makes the arrival scroll,
    // and the page scrolls by script just after that scroll ends.
    await step('phone-dark: the hold lets go of a script scroll after its own arrival scroll; a tap opens the stepper (#1453)', async () => {
      const p = await newPage(COMBOS[3]);
      try {
        await p.ctx.addInitScript(() => {
          const later = window.setTimeout;
          window.setTimeout = function (fn, ms) {
            const args = Array.prototype.slice.call(arguments);
            if (ms === 50 && typeof fn === 'function' && /node-antenna/.test(String(fn))) { window.__ownScrollLate = true; args[1] = 60000; }
            return later.apply(this, args);
          };
          window.__moves = [];
          document.addEventListener('scrollend', (e) => {
            const box = e.target, sec = document.getElementById('node-antenna');
            if (window.__scripted != null || !box || box.id !== 'nodeFullBody' || !sec || sec.hidden) return;
            // The end of the hold's arrival scroll: the section at the top
            // (the only scroll of the box so far, the owner section's own
            // one being late; a re-render putting scrollTop back is not it).
            if (Math.abs(sec.getBoundingClientRect().top - box.getBoundingClientRect().top) > 3) return;
            window.__scripted = 'pending';
            // A frame later, as a script (the tap helper) would.
            requestAnimationFrame(() => {
              box.scrollTop += 120;
              window.__scripted = box.scrollTop;
              box.addEventListener('scroll', () => window.__moves.push(Math.round(box.scrollTop)), { passive: true });
            });
          }, true);
        });
        await p.page.goto(base + '/#/nodes/' + REP.self.pk + '?section=node-antenna', { waitUntil: 'domcontentloaded' });
        await p.page.reload({ waitUntil: 'domcontentloaded' });
        await p.page.waitForSelector(SECTION + ' [data-testid="ac-claim-open"]');
        await p.page.waitForFunction(() => typeof window.__scripted === 'number', null, { timeout: 10000 });
        assert.strictEqual(await p.page.evaluate(() => window.__ownScrollLate), true, 'the owner section\'s own scroll was not delayed: the hold may not have scrolled');
        // Three of the hold's 250 ms ticks, timed in the page: its timers
        // due earlier have run by then, however late the machine runs them.
        const moves = await p.page.evaluate(() => new Promise((r) => setTimeout(() => r({ to: window.__scripted, moves: window.__moves }), 1000)));
        assert.ok(moves.moves.every((m) => Math.abs(m - moves.to) <= 1), 'the page moved after the script scroll to ' + moves.to + ': ' + JSON.stringify(moves.moves));
        await tapOpens(p, SECTION + ' [data-testid="ac-claim-open"]', SECTION + ' [data-testid="ac-next"]:visible');
      } finally { await p.ctx.close(); }
    });

    for (const combo of COMBOS) {
      await step(combo.label + ': no owner: the card without a badge, no sign-in line, "Claim this node" opens the claim stepper', async () => {
        const p = await newPage(combo);
        try {
          await openNode(p, REP.open);
          await p.page.waitForSelector(SECTION + ' [data-testid="ac-claim-open"]');
          let s = await cardState(p);
          assert.deepStrictEqual(s.rows.map((r) => [r.key, r.value]), [['antenna', 'Omni']]);
          assert.ok(s.footer.startsWith('Given by the node owner · confirmed ' + await dayText(p)), s.footer);
          assert.strictEqual(s.badge, null, 'a badge without an owner');
          assert.strictEqual(s.line, null, 'a sign-in line without an owner');
          assert.strictEqual(s.tools, false, 'Edit or ⋯ for a signed-out visitor');
          assert.ok(s.claimBtn && s.claimBtn.expanded === 'false' && !s.formShown, JSON.stringify(s));
          await p.shot('open-folded');
          await tapOpens(p, SECTION + ' [data-testid="ac-claim-open"]', SECTION + ' [data-testid="ac-next"]:visible');
          s = await cardState(p);
          assert.ok(s.stepper && s.formShown && s.claimBtn.expanded === 'true');
          // A second tap folds it again; the typed value is kept.
          await p.tap(SECTION + ' [data-testid="ac-height"]');
          await p.page.fill(SECTION + ' [data-testid="ac-height"]', '12');
          await p.tap(SECTION + ' [data-testid="ac-claim-open"]');
          s = await cardState(p);
          assert.ok(!s.formShown && s.claimBtn.expanded === 'false', 'the form did not fold');
          await p.tap(SECTION + ' [data-testid="ac-claim-open"]');
          assert.strictEqual(await p.page.inputValue(SECTION + ' [data-testid="ac-height"]'), '12');
          await p.shot('open-form');
        } finally { await p.ctx.close(); }
      });
    }

    await step('a hidden identity: the node page is the 404; with the node answered anyway, the /station 404 keeps the section out', async () => {
      const p = await newPage(COMBOS[0]);
      try {
        await p.page.goto(base + '/#/nodes/' + REP.hidden.pk, { waitUntil: 'domcontentloaded' });
        await p.page.waitForFunction(() => /not found/i.test((document.getElementById('app') || document.body).textContent));
        assert.strictEqual(await p.page.locator('#node-antenna').count(), 0, 'an owner section on the 404 page');
        await p.ctx.close();
        // A page that has the node anyway (a cached list, a stale tab).
        const q = await newPage(COMBOS[0]);
        const fake = { node: { public_key: REP.hidden.pk, name: 'private-1306', role: 'repeater', lat: REP.hidden.lat, lon: REP.hidden.lon,
          last_seen: new Date().toISOString(), first_seen: new Date().toISOString(), advert_count: 1 }, recentAdverts: [] };
        await q.page.route(new RegExp('/api/nodes/' + REP.hidden.pk + '(\\?.*)?$'), (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(fake) }));
        const stationAnswer = q.page.waitForResponse((r) => r.url().endsWith('/api/nodes/' + REP.hidden.pk + '/station'));
        await q.page.goto(base + '/#/nodes/' + REP.hidden.pk + '?section=node-antenna', { waitUntil: 'domcontentloaded' });
        assert.strictEqual((await stationAnswer).status(), 404);
        await q.page.waitForSelector('#node-antenna', { state: 'attached' });
        await q.page.waitForTimeout(1500);
        const h = await q.page.evaluate(() => {
          const s = document.getElementById('node-antenna');
          return { hidden: s.hidden, shown: s.getClientRects().length > 0, text: s.textContent, claim: !!s.querySelector('[data-testid="ac-claim-open"], .ac-form') };
        });
        assert.ok(h.hidden && !h.shown && !h.claim && h.text === '', JSON.stringify(h));
        assert.ok(!(await q.page.content()).includes('HIDDEN1306'));
        await q.ctx.close();
      } catch (e) { await p.ctx.close().catch(() => {}); throw e; }
    });

    await step('a signed-in stranger on the verified node: "Link it in your account", no form', async () => {
      const p = await newPage(COMBOS[0]);
      try {
        await p.page.goto(base + '/#/home', { waitUntil: 'domcontentloaded' });
        await signInSigned(p.api, people.stranger);
        await openNode(p, REP.ver);
        await p.page.waitForSelector(SECTION + ' [data-testid="station-card-viewer"]');
        const s = await cardState(p);
        assert.ok(s.line.text === 'Is this your node? Link it in your account' && s.line.href === '#/account?tab=links&node=' + REP.ver.pk, JSON.stringify(s.line));
        assert.ok(!s.form && !s.claimBtn && !s.ownerHint && !s.tools, JSON.stringify(s));
        await p.shot('stranger');
      } finally { await p.ctx.close(); }
    });

    // #1306 M2: the owner's card has Edit and ⋯; the fields open on Edit
    // (test-1306-owner-edit-e2e.js covers Edit itself).
    await step('the signed-in owner: the card with Edit and ⋯, no form until Edit, no sign-in line, no claim button', async () => {
      const p = await newPage(COMBOS[0]);
      try {
        await p.page.goto(base + '/#/home', { waitUntil: 'domcontentloaded' });
        await signInSigned(p.api, people.owner);
        await openNode(p, REP.ver);
        await p.page.waitForSelector(CARD + ' [data-testid="station-card-edit"]');
        let s = await cardState(p);
        assert.strictEqual(s.rows.length, 6);
        assert.ok(!s.form && !s.ownerHint, 'an owner form before Edit');
        assert.strictEqual(await p.page.locator(CARD + ' [data-testid="station-card-more"]').count(), 1, 'no ⋯ for the owner');
        await p.page.click(CARD + ' [data-testid="station-card-edit"]');
        await p.page.waitForSelector(SECTION + ' [data-testid="acst-owner-hint"]');
        s = await cardState(p);
        assert.ok(s.form && s.formShown && s.ownerHint, 'no owner form in Edit');
        assert.ok(!s.stepper, 'the anonymous claim for the owner');
        assert.strictEqual(s.line, null, 'a sign-in line for the owner');
        assert.strictEqual(s.claimBtn, null, '"Claim this node" for the owner');
        assert.ok(!(await p.page.textContent(CARD)).includes(ADMIN_CONTACT), 'the administrator contact is on the public card');
        await p.shot('owner');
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
