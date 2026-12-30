#!/usr/bin/env node
/* E2E (#1127 M2): the owner badge, against the real binaries.
 *
 * Starts its own ingestor and server (both built from this repo) on a temp
 * copy of the E2E fixture database with accounts, antenna claims and
 * station details on, behind the minimal MQTT broker of
 * tests/e2e-real-stack.js. Seeded before the server starts (so its 30 s
 * snapshots read them at once): three positioned repeaters,
 *   P1127 Verified  an active verified link and a superseded self-reported
 *                   one of the same account (ended links never count), the
 *                   owner opted in to the public owner list (#1114) and
 *                   approved station details saved through the link, whose
 *                   public contact carries markup;
 *   P1127 Self      an active self-reported link only;
 *   P1127 Unclaimed no active link (one that was left);
 *   P1301 Named     a verified link of a second account opted in to the
 *                   owner list and to show its display name (#1186), with
 *                   station details saved through the link: "Owned by" is
 *                   the display name and the contact is "Contact: …"
 *                   (#1301). The first account has a display name without
 *                   that opt-in, so P1127 Verified stays named by contact.
 *
 *   phone 375x560, light and dark, real taps, cold start:
 *     1. Verified: the filled "Verified owner" badge with the advert
 *        tooltip and its date, "Owned by" with the contact as text (no
 *        element, no script) and no separate contact; a tap goes to
 *        ?section=node-antenna and brings the owner section into view;
 *     1b. Named (#1301): "Owned by" the display name and "Contact: …"
 *        beside it, both as text (no element, no script), inside the
 *        screen;
 *     2. Self: the outlined "Owner" badge with the admin-login tooltip,
 *        never the verified style; the "Make it verified" hint links to the
 *        claim flow and is a 44 px target;
 *     3. Unclaimed: no badge; "Is this your node? Claim it" is tapped and
 *        opens the claim flow for that node;
 *     4. the Nodes list: icon-only badges with accessible labels on the two
 *        owned rows, none on the unclaimed one; one /api/nodes page and no
 *        per-node request;
 *     5. the map popup (#/map?node=): the compact badge with its label;
 *     no sideways scroll, 44 px targets;
 *     (review of PR#1166) F5 the verified date / the self-reported caveat
 *     are visible text in the owner line, not only a tooltip; F6 a second
 *     tap on the badge, on the hash it already opened, scrolls to the
 *     section again;
 *   desktop 1280x800, light and dark, mouse:
 *     6. the badge colours are the --owner-verified / --owner-self tokens
 *        (filled vs outlined), a click goes to the owner section;
 *        F7/F2: with --owner-verified set to every shipped preset accent
 *        and to dark, light and mid-tone saturated fills, the text on the
 *        filled badge stays >= 4.5:1 against it;
 *   accounts off (a second server on the same database with
 *   accounts.enabled false, the release default):
 *     7. /api/account/config reports enabled:false; on the unclaimed node's
 *        page, desktop 1280x800 and phone 375x560 touch, the claim line is
 *        in the DOM but hidden and "Is this your node? Claim it" is not
 *        visible (.owner-line's display must not beat [hidden]);
 *   and no uncaught page error.
 *
 * Env: CORESCOPE_SERVER_BIN, CORESCOPE_INGESTOR_BIN, FIXTURE_DB, PUBLIC_DIR,
 * CHROMIUM_PATH, CHROMIUM_REQUIRE=1, SCREENSHOT_DIR (optional PR shots).
 */
'use strict';

const assert = require('assert');
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { chromium } = require('playwright');
require('./tests/e2e-offsite-stub').installOffsiteStub(); // map tiles never come from the internet (#1575)
const { startFakeBroker, portFrom, createProcesses, waitFor } = require('./tests/e2e-real-stack');
const { tapWhenSettled } = require('./tests/e2e-tap');

const ROOT = __dirname;
const SERVER_BIN = path.resolve(process.env.CORESCOPE_SERVER_BIN || path.join(ROOT, 'corescope-server'));
const INGESTOR_BIN = path.resolve(process.env.CORESCOPE_INGESTOR_BIN || path.join(ROOT, 'corescope-ingestor'));
const FIXTURE_DB = path.resolve(process.env.FIXTURE_DB || path.join(ROOT, 'test-fixtures', 'e2e-fixture.db'));
const PUBLIC_DIR = path.resolve(process.env.PUBLIC_DIR || path.join(ROOT, 'public'));
const SHOT_DIR = process.env.SCREENSHOT_DIR || '';
const NAME = 'test-1127-owner-badge-e2e.js';
const DAY = 86400000;

const AID = 'a1127e2e'.repeat(4);
const CONTACT = 'Al <img src=x onerror=__x1127=1>'; // contact_public holds up to 32 chars
// #1301: the first account's display name, never shown (no opt-in).
const UNSHOWN_NAME = 'Unshown Name 1301';
const AID_NAMED = 'a1301e2e'.repeat(4);
const DISPLAY_NAME = 'An <img src=x onerror=__n1301=1>'; // display_name holds up to 32 chars
const NAMED_CONTACT = '<b onclick=x>an@example.org</b>';
const REP = {
  ver: { pk: '5f' + '11'.repeat(31), name: 'P1127 Verified', lat: 55.721, lon: 12.521 },
  self: { pk: '5f' + '22'.repeat(31), name: 'P1127 Self', lat: 55.781, lon: 12.611 },
  none: { pk: '5f' + '33'.repeat(31), name: 'P1127 Unclaimed', lat: 55.841, lon: 12.701 },
  named: { pk: '5f' + '44'.repeat(31), name: 'P1301 Named', lat: 55.901, lon: 12.791 },
};
const VERIFIED_AT = Date.UTC(2026, 10, 30, 8, 15); // 2026-11-30
// F2 (review PR#1174): every accent a shipped customizer preset sets (the
// badge fill follows --accent), plus dark, light and mid-tone saturated
// fills (Ember light #dc2626 and cyan/green mid-tones failed 4.5:1 before).
const PRESET_ACCENTS = [...new Set((fs.readFileSync(path.join(PUBLIC_DIR, 'customize-v2.js'), 'utf8')
  .match(/\baccent: '#[0-9a-fA-F]{6}'/g) || []).map((m) => m.slice(9, 16).toLowerCase()))];
const EXTRA_FILLS = ['#101030', '#1b5e20', '#ffe066', '#f5f5f5', '#00bcd4', '#009688', '#00a86b', '#0097a7', '#2e7d32', '#ff0000', '#0000ff', '#767676'];

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + '\n    ' + ((e && e.stack) || e)); }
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'corescope-1127-e2e-'));
  const procs = createProcesses(dir);
  const broker = await startFakeBroker();
  const port = await portFrom(13720);
  const base = 'http://localhost:' + port;
  const db = path.join(dir, 'meshcore.db');
  fs.copyFileSync(FIXTURE_DB, db);
  // Accounts and claims open only behind a strong API key.
  const cfg = { apiKey: 'e2e-1127-owner-badge-admin-key-0123456789', accounts: { enabled: true }, antennaClaims: { enabled: true, detailsEnabled: true } };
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
    // after the proofs (the account row with no identity: nothing here
    // signs in).
    const iso = new Date().toISOString();
    const now = Date.now();
    sql(`INSERT INTO accounts (account_id, display_name, show_name_public, created_at, last_login_at) VALUES ('${AID}', '${UNSHOWN_NAME}', 0, ${now - 40 * DAY}, ${now - DAY})`);
    sql(`INSERT INTO accounts (account_id, display_name, show_name_public, created_at, last_login_at) VALUES ('${AID_NAMED}', '${DISPLAY_NAME}', 1, ${now - 40 * DAY}, ${now - DAY})`);
    for (const r of Object.values(REP)) {
      sql(`INSERT INTO nodes (public_key, name, role, lat, lon, last_seen, first_seen, advert_count) VALUES ('${r.pk}', '${r.name}', 'repeater', ${r.lat}, ${r.lon}, '${iso}', '${iso}', 1)`);
    }
    const link = (n, pk, tier, status, created, extra, aid) => {
      const id = String(n).padStart(32, 'f');
      const verified = tier === 'verified';
      sql(`INSERT INTO account_node_links (link_id, account_id, pubkey, tier, method, status, proof_hash, created_at, ended_at, ended_by, show_public, show_public_consent)
           VALUES ('${id}', '${aid || AID}', '${pk}', '${tier}', '${verified ? 'manual' : 'admin_login'}', '${status}', ${verified ? "'ab12cd34ef567890'" : 'NULL'},
             ${created}, ${status === 'active' ? 'NULL' : created + DAY}, ${status === 'active' ? 'NULL' : status === 'upgraded' ? "'upgrade'" : "'owner'"}, ${extra || '0, 0'})`);
      return id;
    };
    link(1, REP.ver.pk, 'self_reported', 'upgraded', VERIFIED_AT - 3 * DAY);
    const verLink = link(2, REP.ver.pk, 'verified', 'active', VERIFIED_AT, '1, 1');
    link(3, REP.self.pk, 'self_reported', 'active', now - 2 * DAY);
    link(4, REP.none.pk, 'verified', 'left', now - 9 * DAY);
    const namedLink = link(5, REP.named.pk, 'verified', 'active', VERIFIED_AT, '1, 1', AID_NAMED);
    // Approved station details saved through the verified link, at the
    // node's position: their public contact is the owner's public name.
    sql(`INSERT INTO node_antenna_claims (request_id, pubkey, code, status, created_at, expires_at, proven_at, proof_lat, proof_lon,
           reviewed_at, approved_by, details_op, details_in_force, antenna_type, installation, contact_public, via, account_id, link_id)
         VALUES ('c1127e2e00000001', '${REP.ver.pk}', 'ABC234', 'approved', ${now - 60000}, ${now + DAY}, ${now - 50000}, ${REP.ver.lat}, ${REP.ver.lon},
           ${now - 40000}, 'admin', 'set', 1, 'omni', 'mast', '${CONTACT.replace(/'/g, "''")}', 'link', '${AID}', '${verLink}')`);
    sql(`INSERT INTO node_antenna_claims (request_id, pubkey, code, status, created_at, expires_at, proven_at, proof_lat, proof_lon,
           reviewed_at, approved_by, details_op, details_in_force, antenna_type, installation, contact_public, via, account_id, link_id)
         VALUES ('c1301e2e00000001', '${REP.named.pk}', 'ABC235', 'approved', ${now - 60000}, ${now + DAY}, ${now - 50000}, ${REP.named.lat}, ${REP.named.lon},
           ${now - 40000}, 'admin', 'set', 1, 'omni', 'mast', '${NAMED_CONTACT}', 'link', '${AID_NAMED}', '${namedLink}')`);

    const server = procs.start('server', SERVER_BIN, ['-port', String(port), '-db', db, '-public', PUBLIC_DIR, '-config-dir', serverDir]);
    await waitFor('server health', async () => {
      if (server.exitCode !== null) throw new Error('server exited: see ' + server.logFile);
      return (await fetch(base + '/api/healthz')).ok;
    }, 60000);
    await waitFor('accounts available (session key)', async () => (await (await fetch(base + '/api/account/config')).json()).available, 30000);
    console.log(`\n=== ${NAME} against ${base} ===\n`);

    await step('API: the tiers and the owner name as M1 serves them', async () => {
      const get = async (pk) => (await (await fetch(base + '/api/nodes/' + pk)).json()).node;
      const v = await get(REP.ver.pk), s = await get(REP.self.pk), u = await get(REP.none.pk);
      assert.strictEqual(v.ownerTier, 'verified');
      assert.strictEqual(v.ownerSince, new Date(VERIFIED_AT).toISOString().replace('.000Z', 'Z'));
      assert.strictEqual(v.ownerName, CONTACT);
      assert.strictEqual(v.ownerContact, undefined, '#1301: a contact apart from the name without the opt-in');
      assert.strictEqual(s.ownerTier, 'self_reported');
      assert.strictEqual(s.ownerName, undefined);
      assert.strictEqual(u.ownerTier, undefined, 'a left link still counts');
      // #1301: the opted-in display name is the name, the contact apart;
      // the name of an account that did not opt in is never served.
      const named = await get(REP.named.pk);
      assert.strictEqual(named.ownerTier, 'verified');
      assert.strictEqual(named.ownerName, DISPLAY_NAME);
      assert.strictEqual(named.ownerContact, NAMED_CONTACT);
      for (const r of Object.values(REP)) {
        const body = await (await fetch(base + '/api/nodes/' + r.pk)).text();
        assert.ok(!body.includes(UNSHOWN_NAME), 'a display name without the opt-in is served on ' + r.name);
      }
      const list = await (await fetch(base + '/api/nodes?limit=2000')).text();
      assert.ok(!list.includes('ownerContact') && !list.includes('ownerName'), 'the node list carries the owner name or contact');
    });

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
      page.on('request', (r) => { if (r.url().includes('/api/')) requests.push(r.url()); });
      const tap = (sel) => (o.phone ? tapWhenSettled(page, sel) : page.click(sel));
      const shot = async (n, sel) => {
        if (!SHOT_DIR) return;
        await page.waitForTimeout(300);
        await (sel ? page.locator(sel).first() : page).screenshot({ path: path.join(SHOT_DIR, n + '.png') });
      };
      return { ctx, page, tap, shot, requests };
    }

    const BADGE = '.node-full-card [data-testid="owner-badge"]';
    async function openNode(p, rep, origin) {
      await p.page.goto((origin || base) + '/#/nodes/' + rep.pk, { waitUntil: 'domcontentloaded' });
      await p.page.reload({ waitUntil: 'domcontentloaded' });
      await p.page.waitForSelector('.node-detail-name', { timeout: 30000 });
      await p.page.waitForFunction((n) => (document.querySelector('.node-detail-name') || {}).textContent.includes(n), rep.name);
    }
    async function noSidewaysScroll(p, label) {
      const over = await p.page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      assert.ok(over <= 1, label + ': sideways scroll ' + over + ' px');
    }
    async function sectionInView(p) {
      await p.page.waitForFunction(() => /[?&]section=node-antenna/.test(location.hash));
      await p.page.waitForFunction(() => {
        const el = document.getElementById('node-antenna');
        if (!el || el.hidden) return false;
        const r = el.getBoundingClientRect();
        return r.top < window.innerHeight && r.bottom > 0 && Math.abs(r.top) < window.innerHeight / 2;
      }, null, { timeout: 15000 });
    }

    // F6: the page is on the badge's own hash; scroll the section away and
    // tap again.
    async function retapScrollsAgain(p, sel) {
      await p.page.evaluate(() => {
        // The scrolled box is a container, not the window.
        let box = document.getElementById('node-antenna').parentElement;
        while (box && box !== document.documentElement && !(box.scrollTop > 0)) box = box.parentElement;
        (box || document.scrollingElement).scrollTop = 0;
      });
      await p.page.waitForFunction(() => { const r = document.getElementById('node-antenna').getBoundingClientRect(); return r.top > window.innerHeight; });
      const hash = await p.page.evaluate(() => location.hash);
      // Let the first tap's own smooth scroll and the double-tap window pass.
      await p.page.waitForTimeout(800);
      await p.tap(sel);
      await sectionInView(p);
      assert.strictEqual(await p.page.evaluate(() => location.hash), hash, 'the hash changed on a re-tap');
    }

    for (const theme of ['light', 'dark']) {
      const p = await newPage({ vp: { width: 375, height: 560 }, phone: true, theme, label: 'phone ' + theme });
      await step(`phone ${theme}: verified — filled badge, advert tooltip and date, owner name as text; a tap opens the owner section`, async () => {
        await openNode(p, REP.ver);
        await p.page.waitForSelector(BADGE);
        const b = await p.page.$eval(BADGE, (el) => ({ cls: el.className, text: el.textContent.trim(), title: el.title,
          tier: el.getAttribute('data-owner-tier'), icon: el.querySelector('use').getAttribute('href'), href: el.getAttribute('href') }));
        assert.ok(/owner-badge-verified/.test(b.cls), b.cls);
        assert.strictEqual(b.text, 'Verified owner');
        assert.strictEqual(b.title, 'Ownership proven by the node’s own advert, 2026-11-30');
        assert.ok(b.icon.endsWith('#ph-seal-check'), b.icon);
        assert.strictEqual(b.href, '#/nodes/' + REP.ver.pk + '?section=node-antenna');
        const name = await p.page.$eval('[data-testid="owner-name"]', (el) => ({ text: el.textContent, els: el.querySelectorAll('*').length }));
        assert.strictEqual(name.text, 'Owned by ' + CONTACT);
        assert.strictEqual(name.els, 0, 'the contact made an element');
        assert.strictEqual(await p.page.locator('[data-testid="owner-contact"]').count(), 0, '#1301: a separate contact without the opt-in');
        assert.strictEqual(await p.page.evaluate(() => window.__x1127), undefined, 'the contact ran script');
        assert.strictEqual(await p.page.locator('[data-testid="owner-claim"]').count(), 0, 'an owned node offers a claim');
        await p.shot(`1127-phone-${theme}-verified`, '.node-full-card');
        // F5: the date is on the page, not only in the title.
        const note = await p.page.$eval('[data-testid="owner-note"]', (el) => ({ text: el.textContent.trim(), shown: el.getBoundingClientRect().width > 0 }));
        assert.strictEqual(note.text, 'Proven by the node’s own advert, 2026-11-30');
        assert.ok(note.shown, 'the note is not rendered');
        await p.tap(BADGE);
        await sectionInView(p);
        await retapScrollsAgain(p, BADGE);
        await noSidewaysScroll(p, 'verified');
      });
      await step(`phone ${theme}: #1301 named — "Owned by" the opted-in display name, "Contact: …" apart, both as text`, async () => {
        await openNode(p, REP.named);
        await p.page.waitForSelector(BADGE);
        const line = await p.page.$eval('.node-full-card .owner-line', (el) => {
          const name = el.querySelector('[data-testid="owner-name"]');
          const contact = el.querySelector('[data-testid="owner-contact"]');
          const r = contact && contact.getBoundingClientRect();
          return { name: name && name.textContent, contact: contact && contact.textContent,
            els: (name ? name.querySelectorAll('*').length : 0) + (contact ? contact.querySelectorAll('*').length : 0),
            inside: !!r && r.width > 0 && r.left >= 0 && r.right <= document.documentElement.clientWidth };
        });
        assert.strictEqual(line.name, 'Owned by ' + DISPLAY_NAME);
        assert.strictEqual(line.contact, 'Contact: ' + NAMED_CONTACT);
        assert.strictEqual(line.els, 0, 'the display name or the contact made an element');
        assert.ok(line.inside, 'the contact is not rendered inside the screen');
        assert.strictEqual(await p.page.evaluate(() => window.__n1301), undefined, 'the display name ran script');
        assert.strictEqual(await p.page.locator('.node-full-card .owner-line b, .node-full-card .owner-line img').count(), 0, 'markup rendered in the owner line');
        await p.shot(`1301-phone-${theme}-named`, '.node-full-card');
        await noSidewaysScroll(p, 'named');
      });
      await step(`phone ${theme}: self-reported — outlined "Owner", admin-login tooltip, the make-it-verified hint`, async () => {
        await openNode(p, REP.self);
        await p.page.waitForSelector(BADGE);
        const b = await p.page.$eval(BADGE, (el) => ({ cls: el.className, text: el.textContent.trim(), title: el.title,
          icon: el.querySelector('use').getAttribute('href'), bg: getComputedStyle(el).backgroundColor }));
        assert.ok(/owner-badge-self/.test(b.cls) && !/owner-badge-verified/.test(b.cls), 'self-reported shown as verified: ' + b.cls);
        assert.strictEqual(b.text, 'Owner');
        assert.strictEqual(b.title, 'The owner signed in to the node as admin; MeshView has not checked this itself');
        assert.ok(b.icon.endsWith('#ph-user-check'), b.icon);
        assert.strictEqual(b.bg, 'rgba(0, 0, 0, 0)', 'the self-reported badge is filled');
        const hint = await p.page.$eval('[data-testid="owner-upgrade-hint"]', (el) => ({ text: el.textContent.trim(), href: el.querySelector('a').getAttribute('href') }));
        assert.strictEqual(hint.text, 'Make it verified: put the code in the node’s name');
        assert.strictEqual(hint.href, '#/account?tab=links&node=' + REP.self.pk);
        // A finger-sized target (review PR#1166 F3).
        const hintBox = await p.page.locator('[data-testid="owner-upgrade-hint"] a').boundingBox();
        assert.ok(hintBox && hintBox.height >= 44, 'hint link is not a 44 px target: ' + JSON.stringify(hintBox));
        assert.strictEqual(await p.page.locator('[data-testid="owner-name"]').count(), 0);
        await p.shot(`1127-phone-${theme}-self`, '.node-full-card');
        // F5: the caveat is on the page, not only in the title.
        assert.strictEqual((await p.page.textContent('[data-testid="owner-note"]')).trim(), 'The owner signed in as admin; MeshView has not checked this itself');
        await p.tap(BADGE);
        await sectionInView(p);
        await retapScrollsAgain(p, BADGE);
      });
      await step(`phone ${theme}: unclaimed — no badge; "Is this your node? Claim it" opens the claim flow`, async () => {
        await openNode(p, REP.none);
        await p.page.waitForSelector('.owner-claim-line:not([hidden]) [data-testid="owner-claim"]');
        assert.strictEqual(await p.page.locator(BADGE).count(), 0, 'a badge without an active link');
        assert.strictEqual(await p.page.locator('[data-testid="owner-upgrade-hint"]').count(), 0);
        assert.strictEqual((await p.page.textContent('[data-testid="owner-claim"]')).trim(), 'Is this your node? Claim it');
        assert.ok(await p.page.isVisible('[data-testid="owner-claim"]'), 'accounts on: the claim link is not visible');
        await p.shot(`1127-phone-${theme}-unclaimed`, '.node-full-card');
        await p.tap('[data-testid="owner-claim"]');
        await p.page.waitForFunction((pk) => location.hash === '#/account?tab=links&node=' + pk, REP.none.pk);
      });
      await step(`phone ${theme}: Nodes list — icon-only badges with labels, from the one bulk list`, async () => {
        p.requests.length = 0;
        await p.page.goto(base + '/#/nodes', { waitUntil: 'domcontentloaded' });
        await p.page.reload({ waitUntil: 'domcontentloaded' });
        const row = (r) => `#nodesBody tr[data-key="${r.pk}"]`;
        await p.page.waitForSelector(row(REP.ver) + ' [data-testid="owner-badge-compact"]', { timeout: 30000 });
        const v = await p.page.$eval(row(REP.ver) + ' [data-testid="owner-badge-compact"]', (el) => ({ label: el.getAttribute('aria-label'), role: el.getAttribute('role'), text: el.textContent.trim(), tier: el.getAttribute('data-owner-tier') }));
        assert.deepStrictEqual(v, { label: 'Verified owner', role: 'img', text: '', tier: 'verified' });
        const s = await p.page.$eval(row(REP.self) + ' [data-testid="owner-badge-compact"]', (el) => ({ label: el.getAttribute('aria-label'), tier: el.getAttribute('data-owner-tier') }));
        assert.deepStrictEqual(s, { label: 'Owner', tier: 'self_reported' });
        assert.strictEqual(await p.page.locator(row(REP.none) + ' [data-testid="owner-badge-compact"]').count(), 0);
        const perNode = p.requests.filter((u) => /\/api\/nodes\/[0-9a-f]{64}(\b|\/|\?|$)/i.test(u) || /owner/i.test(u));
        assert.deepStrictEqual(perNode, [], 'per-node requests for the badge: ' + perNode.join(', '));
        await noSidewaysScroll(p, 'nodes list');
      });
      await step(`phone ${theme}: map popup — the compact badge with its label`, async () => {
        // The owned nodes stand kilometres apart, so the target is no
        // cluster member at the link's zoom.
        await p.page.goto(base + '/#/home', { waitUntil: 'domcontentloaded' });
        await p.page.goto(base + '/#/map?node=' + REP.ver.pk, { waitUntil: 'domcontentloaded' });
        await p.page.waitForSelector('#leaflet-map[data-loaded="true"]', { timeout: 30000 });
        const sel = '.leaflet-popup [data-node-popup] [data-testid="owner-badge-compact"]';
        await p.page.waitForSelector(sel, { timeout: 30000 });
        assert.strictEqual(await p.page.getAttribute(sel, 'aria-label'), 'Verified owner');
        await p.shot(`1127-phone-${theme}-map-popup`, '.leaflet-popup');
      });
      await p.ctx.close();
    }

    for (const theme of ['light', 'dark']) {
      const p = await newPage({ vp: { width: 1280, height: 800 }, theme, label: 'desktop ' + theme });
      await step(`desktop ${theme}: colours are the owner tokens (filled vs outlined); a click opens the owner section`, async () => {
        await openNode(p, REP.ver);
        await p.page.waitForSelector(BADGE);
        const v = await p.page.$eval(BADGE, (el) => {
          // #1981: the verified badge is outlined in the owner colour (--owner-verified-line), not filled.
          const probe = document.createElement('span');
          probe.style.color = 'var(--owner-verified-line)';
          document.body.appendChild(probe);
          const tok = getComputedStyle(probe).color;
          probe.remove();
          return { bg: getComputedStyle(el).backgroundColor, pillBg: getComputedStyle(el, '::before').backgroundColor,
            border: getComputedStyle(el, '::before').borderTopColor, tok };
        });
        assert.strictEqual(v.bg, 'rgba(0, 0, 0, 0)', 'the verified badge is filled');
        assert.strictEqual(v.pillBg, 'rgba(0, 0, 0, 0)', 'the verified pill is filled');
        assert.strictEqual(v.border, v.tok, 'verified outline is not --owner-verified-line');
        await p.shot(`1127-desktop-${theme}-verified`, '.node-full-card');
        await p.tap(BADGE);
        await sectionInView(p);
        await openNode(p, REP.self);
        await p.page.waitForSelector(BADGE);
        const s = await p.page.$eval(BADGE, (el) => {
          const probe = document.createElement('span');
          probe.style.color = 'var(--owner-self)';
          document.body.appendChild(probe);
          const tok = getComputedStyle(probe).color;
          probe.remove();
          const cs = getComputedStyle(el);
          return { border: getComputedStyle(el, '::before').borderTopColor, color: cs.color, bg: cs.backgroundColor, tok };
        });
        assert.strictEqual(s.border, s.tok, 'self-reported outline is not --owner-self');
        assert.strictEqual(s.color, s.tok);
        assert.strictEqual(s.bg, 'rgba(0, 0, 0, 0)');
        await p.shot(`1127-desktop-${theme}-self`, '.node-full-card');
        // The tooltip stays on desktop (F5 adds text, it does not replace it).
        await openNode(p, REP.ver);
        await p.page.waitForSelector(BADGE);
        assert.strictEqual(await p.page.getAttribute(BADGE, 'title'), 'Ownership proven by the node’s own advert, 2026-11-30');
        // F7/F2: every shipped preset accent and an operator-set fill, dark,
        // light or mid-tone, keeps the label readable.
        assert.ok(PRESET_ACCENTS.length >= 15, 'preset accents found: ' + PRESET_ACCENTS.join(' '));
        for (const fill of PRESET_ACCENTS.concat(EXTRA_FILLS)) {
          const c = await p.page.evaluate((f) => {
            document.documentElement.style.setProperty('--owner-verified', f);
            const el = document.querySelector('.node-full-card [data-testid="owner-badge"]');
            const cs = getComputedStyle(el);
            const cv = document.createElement('canvas'); cv.width = cv.height = 1;
            const g = cv.getContext('2d', { willReadFrequently: true });
            const rgb = (col) => { g.clearRect(0, 0, 1, 1); g.fillStyle = '#000'; g.fillStyle = col; g.fillRect(0, 0, 1, 1); return Array.from(g.getImageData(0, 0, 1, 1).data.slice(0, 3)); };
            const lum = (c3) => { const l = c3.map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); }); return 0.2126 * l[0] + 0.7152 * l[1] + 0.0722 * l[2]; };
            // #1981: the badge is outlined, so its text sits on the card whatever
            // the operator-set --owner-verified is.
            const cardBg = getComputedStyle(document.querySelector('.node-full-card')).backgroundColor;
            const a = lum(rgb(cs.color)), b = lum(rgb(cardBg));
            return { ratio: (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05), color: cs.color, bg: cardBg, fillBg: cs.backgroundColor };
          }, fill);
          assert.ok(c.ratio >= 4.5, `Verified owner with --owner-verified ${fill}: ${c.ratio.toFixed(2)}:1 (${c.color} on ${c.bg})`);
          assert.strictEqual(c.fillBg, 'rgba(0, 0, 0, 0)', `the badge took the operator fill ${fill}`);
        }
        await p.page.evaluate(() => document.documentElement.style.removeProperty('--owner-verified'));
      });
      await p.ctx.close();
    }

    // Accounts off: the same seeded database behind a second server whose
    // config turns accounts off. The claim line is rendered hidden and must
    // stay invisible (the .owner-line display beat the [hidden] attribute).
    await procs.stop(server);
    const offPort = await portFrom(port + 1);
    const offBase = 'http://localhost:' + offPort;
    const offDir = path.join(dir, 'server-accounts-off');
    fs.mkdirSync(offDir);
    fs.writeFileSync(path.join(offDir, 'config.json'), JSON.stringify(Object.assign({}, cfg, { accounts: { enabled: false } })));
    const offServer = procs.start('server-accounts-off', SERVER_BIN, ['-port', String(offPort), '-db', db, '-public', PUBLIC_DIR, '-config-dir', offDir]);
    await waitFor('accounts-off server health', async () => {
      if (offServer.exitCode !== null) throw new Error('server exited: see ' + offServer.logFile);
      return (await fetch(offBase + '/api/healthz')).ok;
    }, 60000);
    await step('accounts off: /api/account/config reports enabled:false', async () => {
      const c = await (await fetch(offBase + '/api/account/config')).json();
      assert.strictEqual(c.enabled, false, JSON.stringify(c));
    });
    for (const o of [{ vp: { width: 1280, height: 800 }, label: 'desktop' }, { vp: { width: 375, height: 560 }, phone: true, label: 'phone' }]) {
      const p = await newPage(Object.assign({ theme: 'light' }, o, { label: 'accounts off ' + o.label }));
      await step(`accounts off, ${o.label}: the unclaimed node shows no "Claim it" link`, async () => {
        await openNode(p, REP.none, offBase);
        await p.page.waitForSelector('.owner-claim-line', { state: 'attached' });
        // Wait until the page itself knows accounts are off (Account.boot
        // resolved), so the check runs after showOwnerClaim decided.
        assert.strictEqual(await p.page.evaluate(() => Promise.resolve(window.Account.boot()).then(() => window.Account.enabled())), false);
        await p.page.waitForTimeout(300);
        const line = await p.page.$eval('.owner-claim-line', (el) => ({ hidden: el.hidden, display: getComputedStyle(el).display }));
        assert.strictEqual(line.hidden, true, 'accounts off: the claim line was un-hidden');
        assert.strictEqual(line.display, 'none', 'accounts off: the hidden claim line renders as ' + line.display);
        assert.strictEqual(await p.page.isVisible('[data-testid="owner-claim"]'), false, 'accounts off: "Claim it" is visible');
        assert.strictEqual(await p.page.locator('[data-testid="owner-claim"]:visible').count(), 0);
        await p.shot(`1127-${o.label}-accounts-off-unclaimed`, '.node-full-card');
      });
      await p.ctx.close();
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
  }
  console.log(`\n${NAME}: ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main();
