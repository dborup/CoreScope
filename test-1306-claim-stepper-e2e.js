#!/usr/bin/env node
/* E2E (#1306 M4): the "Claim this node" stepper on the node page, against
 * the real binaries.
 *
 * Starts its own ingestor and server (both built from this repo) on a temp
 * copy of the E2E fixture database with accounts (companion sign-in),
 * antenna claims and station details on, behind the minimal MQTT broker of
 * tests/e2e-real-stack.js, which also publishes each node's signed advert
 * with the code in its name: the real ingestor proves every claim and link
 * here, nothing is stubbed but the accounts-off switch (step 6). Seeded:
 *   S1306 <combo> A   an unowned repeater per viewport/theme for the
 *                     signed-out (anonymous) claim;
 *   S1306 <combo> L   an unowned repeater per combination for the signed-in
 *                     claim (the account link code, open question A);
 *   S1306 Self        a self-reported link of the "self" account;
 *   S1306 Self up     a self-reported link of the "self" account, which a
 *                     stranger's verified link upgrades (last step);
 *   S1306 Verified    a verified link of the "owner" account;
 *   S1306 Old         an anonymous claim stored as before the stepper;
 *   companions with accounts: stranger, self, owner, upgrader.
 *
 *   1280x800 (mouse) and 375x560 (touch, real taps, from a cold start),
 *   light and dark:
 *     1. signed out, an unowned node: "Claim this node" opens step 1 of 3
 *        (the indicator's aria-current), the height only (no details
 *        fields, no Keep/Set/Remove radio anywhere), "Sign in first" to
 *        #/account; 44 px controls on a phone, no sideways scroll;
 *     2. Next with no height says so and keeps the focus there; a height
 *        → step 2 with its summary; Back keeps the typed height; Cancel
 *        folds the stepper with the focus on "Claim this node", and the next
 *        open starts at step 1 with the height kept;
 *     3. Get code posts exactly {heightM} to /api/nodes/{pk}/antenna-claims
 *        (no server change), step 3 shows the code, the name check and the
 *        set name command; the link carries ?claim=; a reload resumes
 *        step 3 with the same code;
 *     4. the node's advert with the code: the claim is proven by the real
 *        ingestor, and the "Add the station details and a photo from Edit
 *        once you manage this node" line has "Sign in to manage it";
 *     5. signed in, the other unowned node: no sign-in hint; Get code asks
 *        the account link code (POST /api/account/links {pubkeys:[pk]});
 *        a reload resumes step 3; the advert links the node to the account,
 *        the page saves the height through the link (POST
 *        /api/account/nodes/{pk}/station {heightM}) and draws the owner's
 *        card with Edit and the meter, under "Linked: you manage this node
 *        now, and your antenna height is saved. Add the station details and
 *        a photo from Edit."; ?claim= and the stored claim are gone;
 *     6. accounts off (the account config answered {enabled:false}): step 1
 *        has the height and the station details fields; a gain alone gives
 *        "replacing the station details"; Back and Cancel;
 *     7. a verified node never shows the stepper; a self-reported node keeps
 *        it folded (signed out: the anonymous route with the hint; signed in
 *        as a stranger: the link route), and its self-reported owner gets
 *        Edit and no stepper;
 *   1280x800 light:
 *     8. a claim stored before the stepper (no kind marker) resumes from its
 *        ?claim= link at step 3 and polls the anonymous claim;
 *     9. a stranger's link code upgrades a self-reported node: the advert
 *        links it, the height goes through the link, Edit is there;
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
const { tapWhenSettled, waitForArrivalScroll } = require('./tests/e2e-tap');

const ROOT = __dirname;
const SERVER_BIN = path.resolve(process.env.CORESCOPE_SERVER_BIN || path.join(ROOT, 'corescope-server'));
const INGESTOR_BIN = path.resolve(process.env.CORESCOPE_INGESTOR_BIN || path.join(ROOT, 'corescope-ingestor'));
const FIXTURE_DB = path.resolve(process.env.FIXTURE_DB || path.join(ROOT, 'test-fixtures', 'e2e-fixture.db'));
const PUBLIC_DIR = path.resolve(process.env.PUBLIC_DIR || path.join(ROOT, 'public'));
const SHOT_DIR = process.env.SCREENSHOT_DIR || '';
const NAME = 'test-1306-claim-stepper-e2e.js';
const DAY = 86400000;
const API_KEY = 'e2e-1306-claim-stepper-admin-key-0123456';

const SECTION = '#node-antenna[data-testid="antenna-claim"]';
const T = (id) => SECTION + ' [data-testid="' + id + '"]';
const OPEN = T('ac-claim-open');

const COMBOS = [
  { label: 'desktop-light', vp: { width: 1280, height: 800 }, theme: 'light' },
  { label: 'desktop-dark', vp: { width: 1280, height: 800 }, theme: 'dark' },
  { label: 'phone-light', vp: { width: 375, height: 560 }, theme: 'light', phone: true },
  { label: 'phone-dark', vp: { width: 375, height: 560 }, theme: 'dark', phone: true },
];

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + '\n    ' + ((e && e.stack) || e)); }
}

function keyPair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const pub = Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url');
  return { pub, pk: pub.toString('hex'), privateKey };
}

// advertHex builds a signed FLOOD advert as the firmware does (as in
// test-1018-advert-auto-approve-e2e.js): header 0x11, no path, pubkey,
// timestamp (LE), the signature over pubkey + timestamp + appdata, and the
// appdata (repeater flags with a position, the name).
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
    // unthrottled, it draws as everywhere else (as test-1306-completeness-e2e.js).
    browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH || undefined,
      args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage', '--disable-frame-rate-limit'] });
  } catch (err) {
    if (process.env.CHROMIUM_REQUIRE === '1') { console.error(NAME + ': FAIL — Chromium unavailable: ' + err.message); process.exit(1); }
    console.log(NAME + ': SKIP (Chromium unavailable)');
    process.exit(0);
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'corescope-1306-m4-e2e-'));
  const procs = createProcesses(dir);
  const broker = await startFakeBroker();
  const port = await portFrom(17346);
  const base = 'http://localhost:' + port;
  const db = path.join(dir, 'meshcore.db');
  fs.copyFileSync(FIXTURE_DB, db);
  const people = { stranger: keyPair(), self: keyPair(), owner: keyPair(), upgrader: keyPair() };
  const cfg = {
    apiKey: API_KEY,
    accounts: { enabled: true, companionSignIn: COMPANION_SIGNIN },
    antennaClaims: { enabled: true, detailsEnabled: true, pollInitialMs: 500, pollBackoff: 1, pollMaxMs: 500, pollMaxAttempts: 240 },
    branding: { publicBaseUrl: base } // #1172: signature sign-in needs it
  };
  const serverDir = path.join(dir, 'server');
  fs.mkdirSync(serverDir);
  fs.writeFileSync(path.join(serverDir, 'config.json'), JSON.stringify(cfg));
  const ingestorConfig = path.join(dir, 'ingestor.json');
  fs.writeFileSync(ingestorConfig, JSON.stringify(Object.assign({ dbPath: db,
    mqttSources: [{ name: 'e2e', broker: 'mqtt://127.0.0.1:' + broker.port, topics: ['meshcore/#'], connectTimeoutSec: 5 }] }, cfg)));
  const sql = (s) => execFileSync('sqlite3', ['-cmd', '.timeout 5000', db, s], { encoding: 'utf8' }).trim();

  // The repeaters, each with its own key (its adverts are signed).
  let seq = 0;
  const node = (name) => { seq++; return Object.assign(keyPair(), { name, lat: 55.60 + seq / 1000, lon: 12.40 + seq / 1000 }); };
  const REP = {};
  COMBOS.forEach((c, i) => {
    REP[c.label + ':A'] = node('S1306 ' + (i + 1) + ' A');
    REP[c.label + ':L'] = node('S1306 ' + (i + 1) + ' L');
  });
  REP.self = node('S1306 Self');
  REP.selfUp = node('S1306 Self up');
  REP.verified = node('S1306 Verified');
  REP.old = node('S1306 Old');
  REP.stuck = node('S1306 Stuck');

  const pageErrors = [];
  let ts = Math.floor(Date.now() / 1000);
  function advert(r, code) {
    const raw = advertHex(r, ++ts, r.lat, r.lon, r.name + ' ' + code);
    assert.ok(broker.publish('meshcore/DK/e2eobs/packets', JSON.stringify({ raw, origin: 'E2E Observer' })) > 0, 'no subscriber');
  }
  try {
    const ingestor = procs.start('ingestor', INGESTOR_BIN, ['-config', ingestorConfig]);
    await waitFor('ingestor MQTT subscription', () => {
      if (ingestor.exitCode !== null) throw new Error('ingestor exited: see ' + ingestor.logFile);
      return procs.logHas(ingestor, /MQTT \[e2e\] subscribed/);
    }, 60000);
    const iso = new Date().toISOString();
    const now = Date.now();
    const aids = {};
    Object.entries(people).forEach(([k, o]) => {
      sql(`INSERT INTO nodes (public_key, name, role, last_seen, first_seen, advert_count) VALUES ('${o.pk}', 'E2E 1306s ${k}', 'companion', '${iso}', '${iso}', 1)`);
      aids[k] = seedAccount(sql, o.pk);
    });
    for (const r of Object.values(REP)) {
      sql(`INSERT INTO nodes (public_key, name, role, lat, lon, last_seen, first_seen, advert_count) VALUES ('${r.pk}', '${r.name}', 'repeater', ${r.lat}, ${r.lon}, '${iso}', '${iso}', 1)`);
    }
    let linkN = 0;
    const seedLink = (r, who, tier) => {
      const id = String(++linkN).padStart(32, 'e');
      sql(`INSERT INTO account_node_links (link_id, account_id, pubkey, tier, method, status, proof_hash, created_at)
           VALUES ('${id}', '${aids[who]}', '${r.pk}', '${tier}', '${tier === 'verified' ? 'manual' : 'admin_login'}', 'active',
             ${tier === 'verified' ? "'ab12cd34ef567890'" : 'NULL'}, ${now - 3 * DAY})`);
    };
    seedLink(REP.self, 'self', 'self_reported');
    seedLink(REP.selfUp, 'self', 'self_reported');
    seedLink(REP.verified, 'owner', 'verified');

    const server = procs.start('server', SERVER_BIN, ['-port', String(port), '-db', db, '-public', PUBLIC_DIR, '-config-dir', serverDir]);
    await waitFor('server health', async () => {
      if (server.exitCode !== null) throw new Error('server exited: see ' + server.logFile);
      return (await fetch(base + '/api/healthz')).ok;
    }, 60000);
    await waitFor('accounts available (session key)', async () => (await (await fetch(base + '/api/account/config')).json()).available, 30000);
    console.log(`\n=== ${NAME} against ${base} ===\n`);
    // A headless Chromium on some machines starts with pages that draw
    // almost no frames, even with --disable-frame-rate-limit (measured on
    // one: a page with 1 animation frame per half second for 60 s), and
    // every wait that needs a frame stalls. Such a page stays that way, but
    // a later page draws normally (309 frames in 0.5 s). Throwaway pages
    // take that start: each opens Home in a fresh context and is kept only
    // until three half seconds in a row run 10 frames or more (5 s), and
    // the next one opens until one does (90 s at most).
    {
      const t0 = Date.now();
      let pages = 0, ok = false;
      while (!ok && Date.now() - t0 < 90000) {
        pages++;
        const warm = await browser.newContext({ viewport: COMBOS[0].vp });
        const page = await warm.newPage();
        await page.goto(base + '/#/home', { waitUntil: 'domcontentloaded' });
        let good = 0;
        for (let i = 0; i < 10 && good < 3; i++) {
          const frames = await page.evaluate(() => new Promise((done) => {
            let n = 0;
            const end = performance.now() + 500;
            (function f() { if (performance.now() >= end) return done(n); n++; requestAnimationFrame(f); })();
            setTimeout(() => done(n), 600);
          }));
          good = frames >= 10 ? good + 1 : 0;
        }
        ok = good >= 3;
        await warm.close();
      }
      console.log('  (browser warm-up: ' + pages + ' page(s), ' + (Date.now() - t0) + ' ms, ' + (ok ? 'drawing' : 'still not drawing') + ')');
    }

    await step('API: the tiers the page reads (self-reported, verified, none)', async () => {
      const tier = async (r) => (await (await fetch(base + '/api/nodes/' + r.pk)).json()).node.ownerTier || '';
      assert.strictEqual(await tier(REP.self), 'self_reported');
      assert.strictEqual(await tier(REP.verified), 'verified');
      assert.strictEqual(await tier(REP['desktop-light:A']), '');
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
      if (o.accountsOff) {
        await ctx.route((u) => new URL(u).pathname === '/api/account/config', (r) =>
          r.fulfill({ status: 200, contentType: 'application/json', body: '{"enabled":false,"available":false}' }));
      }
      const page = await ctx.newPage();
      page.setDefaultTimeout(30000);
      page.on('pageerror', (e) => pageErrors.push(o.label + ': ' + e.message));
      const posts = [];
      page.on('request', (r) => {
        if (r.method() !== 'POST' || !r.url().includes('/api/')) return;
        const u = new URL(r.url()).pathname;
        if (/login/.test(u)) return;
        posts.push({ path: u, body: r.postDataJSON() });
      });
      const api = (method, p, body) => page.evaluate(async ([m, u, b]) => {
        const r = await fetch('/api' + u, { method: m, credentials: 'same-origin', headers: b ? { 'Content-Type': 'application/json' } : {}, body: b ? JSON.stringify(b) : undefined });
        return { status: r.status, body: await r.json().catch(() => null) };
      }, [method, p, body]);
      const tap = (sel) => (o.phone ? tapWhenSettled(page, sel) : page.click(sel));
      const type = async (sel, text) => { await tap(sel); await page.fill(sel, text); };
      const shot = async (name) => {
        if (!SHOT_DIR) return;
        await page.waitForTimeout(300);
        await page.locator(SECTION).screenshot({ path: path.join(SHOT_DIR, 'm4-' + name + '-' + o.label + '.png') });
      };
      return { ctx, page, api, tap, type, shot, posts, o };
    }
    async function signIn(p, who) {
      await p.page.goto(base + '/#/home', { waitUntil: 'domcontentloaded' });
      await signInSigned(p.api, people[who]);
    }
    // openNode opens the node page from a cold start (the account is read
    // once per page load) and waits until the section and its scroll settle.
    async function openNode(p, r, extra) {
      await p.page.goto(base + '/#/nodes/' + r.pk + '?section=node-antenna' + (extra || ''), { waitUntil: 'domcontentloaded' });
      await p.page.reload({ waitUntil: 'domcontentloaded' });
      await p.page.waitForSelector(SECTION + ':not([hidden])');
      await waitForArrivalScroll(p.page);
    }

    const state = (p) => p.page.evaluate((S) => {
      const sec = document.querySelector(S);
      const q = (id) => sec.querySelector('[data-testid="' + id + '"]');
      const vis = (e) => !!e && !e.closest('[hidden]') && e.getClientRects().length > 0;
      // The layout box: a tapped .btn keeps :active (scale(0.97)) on a touch
      // screen, which the client rect would count.
      const box = (e) => ({ w: e.offsetWidth, h: e.offsetHeight });
      const ind = q('ac-step-indicator');
      const cur = ind && ind.querySelector('[aria-current="step"]');
      const hint = q('ac-signin-hint');
      const link = hint && hint.querySelector('a');
      let hintLayout = null;
      if (link) {
        // The text after the link is a text node, so measure its rendered
        // lines, not its parent paragraph's box.
        const copy = [...hint.childNodes].find(n => n.nodeType === Node.TEXT_NODE && n.textContent.trim());
        const range = document.createRange();
        if (copy) range.selectNodeContents(copy);
        const lines = [...range.getClientRects()].filter(r => r.width > 0);
        const a = link.getBoundingClientRect(), p = hint.getBoundingClientRect();
        hintLayout = { height: a.height,
          ownLine: lines.length > 0 && lines.every(r => r.top >= a.bottom - 1),
          inside: a.left >= p.left - 1 && a.right <= p.right + 1 && lines.every(r => r.left >= p.left - 1 && r.right <= p.right + 1) };
      }
      const open = q('ac-claim-open');
      const status = q('ac-form-status');
      return {
        open: open ? { shown: vis(open), expanded: open.getAttribute('aria-expanded') } : null,
        stepper: vis(q('ac-stepper')),
        step: cur ? Number(cur.getAttribute('data-step')) : 0,
        labels: ind ? [...ind.querySelectorAll('.ac-stepper-label')].map((e) => e.textContent) : [],
        step1: vis(q('ac-step-1')), step2: vis(q('ac-step-2')),
        height: q('ac-height') ? q('ac-height').value : null,
        heightShown: vis(q('ac-height')),
        details: vis(q('ac-details-fields')),
        radios: sec.querySelectorAll('input[type="radio"]').length,
        hint: hint ? { shown: vis(hint), href: link && link.getAttribute('href'), text: hint.textContent } : null,
        hintLayout,
        summary: q('ac-summary') ? q('ac-summary').textContent : '',
        buttons: ['ac-back', 'ac-next', 'ac-submit', 'ac-cancel'].filter((id) => vis(q(id))),
        status: status ? status.textContent : '',
        code: q('ac-code') ? q('ac-code').textContent : '',
        claimStatus: q('ac-status') ? q('ac-status').textContent : '',
        claimKind: (sec.querySelector('.ac-claim') || { getAttribute: () => null }).getAttribute('data-claim-kind'),
        nameCheck: q('ac-name-check') ? q('ac-name-check').textContent : '',
        cmd: q('ac-cmd') ? q('ac-cmd').textContent : '',
        nextEdit: q('ac-next-edit') && vis(q('ac-next-edit')) ? { text: q('ac-next-edit').textContent, href: q('ac-next-edit').querySelector('a').getAttribute('href') } : null,
        edit: vis(q('station-card-edit')),
        meter: vis(sec.querySelector('.sc-meter')),
        footer: q('station-card-footer') ? q('station-card-footer').textContent : '',
        viewer: q('station-card-viewer') ? q('station-card-viewer').textContent : '',
        small: [...sec.querySelectorAll('button, a, input:not([type="checkbox"]), select')].filter(vis)
          .map((e) => [e.getAttribute('data-testid') || e.className || e.tagName, box(e)]).filter((x) => x[1].h < 44),
        active: document.activeElement ? (document.activeElement.getAttribute('data-testid') || document.activeElement.id) : '',
        hash: location.hash,
        stored: Object.keys(sessionStorage).filter((k) => k.indexOf('mc-antenna-claim:') === 0),
        scrollW: document.documentElement.scrollWidth, innerW: window.innerWidth,
      };
    }, SECTION);
    // waitForCode waits until the page says the code waits for its advert:
    // the ingestor reads the claim and link queues every 2 s, and an advert
    // that arrives before the code is registered proves nothing (a person
    // renaming the node takes longer than that).
    const waitForCode = (p) => p.page.waitForFunction((sel) => /^Waiting for an advert/.test((document.querySelector(sel) || {}).textContent || ''),
      T('ac-status'), { timeout: 15000 });
    const claimId = (hash) => (/[?&]claim=([0-9a-f]+)/.exec(hash) || [])[1] || '';

    for (const combo of COMBOS) {
      const A = REP[combo.label + ':A'], L = REP[combo.label + ':L'];
      let anonCode = '', linkCode = '';

      await step(combo.label + ': signed out, an unowned node: step 1 of 3 asks the height only, with "Sign in first"', async () => {
        const p = await newPage(combo);
        try {
          await openNode(p, A);
          let s = await state(p);
          assert.deepStrictEqual(s.open, { shown: true, expanded: 'false' });
          assert.strictEqual(s.stepper, false, 'the stepper is folded');
          await p.tap(OPEN);
          await p.page.waitForSelector(T('ac-step-1') + ':visible');
          s = await state(p);
          assert.strictEqual(s.open.expanded, 'true');
          assert.strictEqual(s.step, 1);
          assert.deepStrictEqual(s.labels, ['Antenna height', 'Get code', 'Name and advert']);
          assert.ok(s.heightShown && !s.details, 'height only: ' + JSON.stringify(s));
          assert.strictEqual(s.radios, 0, 'a Keep/Set/Remove radio');
          assert.ok(s.hint && s.hint.shown && s.hint.href === '#/account' && /Sign in first to add the station details and a photo later/.test(s.hint.text), JSON.stringify(s.hint));
          assert.ok(s.hintLayout && s.hintLayout.height >= 44 && s.hintLayout.ownLine && s.hintLayout.inside,
            'sign-in link needs its own 44 px line without overflow: ' + JSON.stringify(s.hintLayout));
          assert.deepStrictEqual(s.buttons, ['ac-next', 'ac-cancel']);
          if (combo.phone) assert.deepStrictEqual(s.small, [], 'under 44 px on a phone');
          assert.ok(s.scrollW <= s.innerW, 'sideways scroll ' + s.scrollW + ' > ' + s.innerW);
          await p.shot('step1-signed-out');

          // 2. Next without a height; a height; Back; Cancel; open again.
          await p.tap(T('ac-next'));
          await p.page.waitForFunction((sel) => /Enter the antenna height/.test(document.querySelector(sel).textContent), T('ac-form-status'));
          s = await state(p);
          assert.strictEqual(s.step, 1);
          assert.strictEqual(s.active, 'ac-height');
          await p.type(T('ac-height'), '12,5');
          await p.tap(T('ac-next'));
          await p.page.waitForSelector(T('ac-step-2') + ':visible');
          s = await state(p);
          assert.strictEqual(s.step, 2);
          assert.ok(!s.step1 && s.step2);
          assert.strictEqual(s.summary, 'Setting the antenna height to 12.5 m of this node.');
          assert.deepStrictEqual(s.buttons, ['ac-back', 'ac-submit', 'ac-cancel']);
          if (combo.phone) assert.deepStrictEqual(s.small, [], 'under 44 px on a phone (step 2)');
          await p.shot('step2-signed-out');
          await p.tap(T('ac-back'));
          await p.page.waitForSelector(T('ac-step-1') + ':visible');
          s = await state(p);
          assert.strictEqual(s.step, 1);
          assert.strictEqual(s.height, '12,5', 'Back kept the height');
          await p.tap(T('ac-cancel'));
          await p.page.waitForSelector(T('ac-stepper'), { state: 'hidden' });
          s = await state(p);
          assert.strictEqual(s.open.expanded, 'false');
          assert.strictEqual(s.active, 'ac-claim-open', 'the focus is back on Claim this node');
          assert.ok(!claimId(s.hash), 'no claim yet');
          await p.tap(OPEN);
          await p.page.waitForSelector(T('ac-step-1') + ':visible');
          s = await state(p);
          assert.strictEqual(s.step, 1);
          assert.strictEqual(s.height, '12,5', 'the typed height stays for the next open');
          assert.deepStrictEqual(p.posts, [], 'nothing posted before Get code');

          // 3. Get code: {heightM} only, then step 3; a reload resumes it.
          await p.tap(T('ac-next'));
          await p.page.waitForSelector(T('ac-step-2') + ':visible');
          await p.tap(T('ac-submit'));
          await p.page.waitForSelector(T('ac-code'));
          assert.deepStrictEqual(p.posts, [{ path: '/api/nodes/' + A.pk + '/antenna-claims', body: { heightM: 12.5 } }]);
          s = await state(p);
          assert.strictEqual(s.step, 3);
          anonCode = s.code;
          assert.ok(/^[0-9A-Z]{6}$/.test(anonCode), 'code ' + anonCode);
          assert.ok(/the code fits/.test(s.nameCheck), s.nameCheck);
          assert.ok(s.cmd.startsWith('set name ') && s.cmd.endsWith(' ' + anonCode), s.cmd);
          assert.ok(claimId(s.hash), 'the link carries the claim: ' + s.hash);
          assert.ok(!s.hash.includes(anonCode), 'the code is in the link');
          assert.strictEqual(s.claimKind, null);
          if (combo.phone) assert.deepStrictEqual(s.small.filter((x) => !/ac-name|ac-cmd/.test(x[0])), [], 'under 44 px on a phone (step 3)');
          assert.ok(s.scrollW <= s.innerW, 'sideways scroll at step 3');
          await p.shot('step3-signed-out');
          await p.page.reload({ waitUntil: 'domcontentloaded' });
          await p.page.waitForSelector(T('ac-code'));
          s = await state(p);
          assert.strictEqual(s.step, 3, 'a reload resumes step 3');
          assert.strictEqual(s.code, anonCode);

          // 4. The advert proves it; the Edit line points at signing in.
          await waitForCode(p);
          advert(A, anonCode);
          await p.page.waitForFunction((sel) => /^Proven: /.test((document.querySelector(sel) || {}).textContent || ''), T('ac-status'), { timeout: 45000 });
          await p.page.waitForSelector(T('ac-next-edit') + ':visible');
          s = await state(p);
          assert.ok(/^Add the station details and a photo from Edit once you manage this node\. Sign in to manage it$/.test(s.nextEdit.text), JSON.stringify(s.nextEdit));
          assert.strictEqual(s.nextEdit.href, '#/account');
          assert.strictEqual(sql(`SELECT status || '|' || height_m || '|' || COALESCE(details_op, '') FROM node_antenna_claims WHERE pubkey = '${A.pk}'`), 'proven|12.5|');
          if (combo.phone) assert.deepStrictEqual(s.small.filter((x) => !/ac-name|ac-cmd/.test(x[0])), [], 'under 44 px on a phone (proven)');
          await p.shot('proven-signed-out');
        } finally { await p.ctx.close(); }
      });

      await step(combo.label + ': signed in, an unowned node: the link code, its advert links the node and saves the height; Edit is there', async () => {
        const p = await newPage(combo);
        try {
          await signIn(p, 'stranger');
          await openNode(p, L);
          await p.tap(OPEN);
          await p.page.waitForSelector(T('ac-step-1') + ':visible');
          let s = await state(p);
          assert.strictEqual(s.hint, null, 'a signed-in viewer gets no sign-in hint');
          assert.ok(s.heightShown && !s.details && s.radios === 0, JSON.stringify(s));
          await p.shot('step1-signed-in');
          await p.type(T('ac-height'), '9');
          await p.tap(T('ac-next'));
          await p.page.waitForSelector(T('ac-step-2') + ':visible');
          s = await state(p);
          assert.strictEqual(s.summary, 'Linking this node to your account and setting its antenna height to 9 m.');
          await p.tap(T('ac-submit'));
          await p.page.waitForSelector(T('ac-code'));
          assert.deepStrictEqual(p.posts, [{ path: '/api/account/links', body: { pubkeys: [L.pk] } }]);
          s = await state(p);
          linkCode = s.code;
          assert.strictEqual(s.step, 3);
          assert.strictEqual(s.claimKind, 'link');
          assert.ok(/^[0-9A-Z]{6}$/.test(linkCode) && s.cmd.endsWith(' ' + linkCode), s.cmd);
          const id = claimId(s.hash);
          assert.ok(id, s.hash);
          assert.deepStrictEqual(s.stored, ['mc-antenna-claim:' + id]);
          await p.shot('step3-signed-in');
          await p.page.reload({ waitUntil: 'domcontentloaded' });
          await p.page.waitForSelector(T('ac-code'));
          s = await state(p);
          assert.strictEqual(s.step, 3);
          assert.strictEqual(s.code, linkCode);
          assert.strictEqual(s.claimKind, 'link', 'the resumed claim polls the link');
          // The link says which code it is, so another tab of the session,
          // which has no stored claim, follows the link code too (it read
          // "gone" from the anonymous claim's status before; review).
          assert.ok(/[?&]via=link(&|$)/.test(s.hash), s.hash);
          {
            const tab = await p.ctx.newPage();
            try {
              const polls = [];
              tab.on('request', (r) => { if (/\/requests\//.test(r.url())) polls.push(new URL(r.url()).pathname); });
              await tab.goto(base + '/' + s.hash, { waitUntil: 'domcontentloaded' });
              await tab.waitForFunction((sel) => /^Waiting for an advert/.test((document.querySelector(sel) || {}).textContent || ''), T('ac-status'), { timeout: 15000 });
              assert.strictEqual(await tab.getAttribute(SECTION + ' .ac-claim', 'data-claim-kind'), 'link');
              assert.ok(polls.length && polls.every((u) => u === '/api/account/links/requests/' + id), JSON.stringify(polls));
            } finally { await tab.close(); }
          }

          await waitForCode(p);
          advert(L, linkCode);
          await p.page.waitForSelector(T('station-card-edit') + ':visible', { timeout: 45000 });
          await p.page.waitForFunction((sel) => /^Linked: /.test((document.querySelector(sel) || {}).textContent || ''), T('ac-form-status'));
          s = await state(p);
          assert.ok(/^Linked: you manage this node now, and your antenna height is saved\. Add the station details and a photo from Edit\. Give the node its usual name back \(set name S1306 \d L\) and send an advert again\.$/.test(s.status), s.status);
          assert.ok(s.edit, 'the owner card: ' + JSON.stringify(s));
          assert.ok(!s.open && !s.stepper, 'no stepper for the owner');
          assert.ok(!claimId(s.hash), '?claim= left the link: ' + s.hash);
          assert.deepStrictEqual(s.stored, [], 'the stored claim is forgotten');
          const saves = p.posts.filter((x) => x.path === '/api/account/nodes/' + L.pk + '/station');
          assert.deepStrictEqual(saves.map((x) => x.body), [{ heightM: 9 }]);
          assert.strictEqual(sql(`SELECT tier || '|' || status FROM account_node_links WHERE pubkey = '${L.pk}'`), 'verified|active');
          await waitFor('the height in force through the link', () =>
            sql(`SELECT COUNT(*) FROM node_antenna_claims WHERE pubkey = '${L.pk}' AND via = 'link' AND height_m = 9 AND height_in_force = 1`) === '1', 30000);
          if (combo.phone) assert.deepStrictEqual(s.small, [], 'under 44 px on a phone (owner)');
          assert.ok(s.scrollW <= s.innerW, 'sideways scroll as the owner');
          await p.shot('linked-owner');
        } finally { await p.ctx.close(); }
      });

      await step(combo.label + ': accounts off: step 1 keeps the height and the station details; Back and Cancel', async () => {
        const p = await newPage(Object.assign({}, combo, { accountsOff: true }));
        try {
          await openNode(p, A);
          await p.tap(OPEN);
          await p.page.waitForSelector(T('ac-step-1') + ':visible');
          let s = await state(p);
          assert.ok(s.heightShown && s.details, 'the details fields with accounts off');
          assert.deepStrictEqual(s.labels, ['Height and details', 'Get code', 'Name and advert']);
          assert.strictEqual(s.hint, null, 'no sign-in hint without accounts');
          assert.strictEqual(s.radios, 0);
          if (combo.phone) assert.deepStrictEqual(s.small, [], 'under 44 px on a phone (details)');
          assert.ok(s.scrollW <= s.innerW, 'sideways scroll with the details');
          await p.shot('step1-accounts-off');
          await p.tap(T('ac-next'));
          await p.page.waitForFunction((sel) => /Fill in the antenna height, a station detail or both/.test(document.querySelector(sel).textContent), T('ac-form-status'));
          await p.type(T('ac-gain'), '6');
          await p.tap(T('ac-next'));
          await p.page.waitForSelector(T('ac-step-2') + ':visible');
          s = await state(p);
          assert.strictEqual(s.summary, 'Replacing the station details of this node.');
          await p.tap(T('ac-back'));
          await p.page.waitForSelector(T('ac-step-1') + ':visible');
          assert.strictEqual(await p.page.inputValue(T('ac-gain')), '6');
          await p.type(T('ac-height'), '7');
          await p.tap(T('ac-next'));
          await p.page.waitForSelector(T('ac-step-2') + ':visible');
          assert.strictEqual((await state(p)).summary, 'Setting the antenna height to 7 m and replacing the station details of this node.');
          if (combo.label === 'desktop-dark') {
            await p.tap(T('ac-submit'));
            await p.page.waitForSelector(T('ac-code'));
            assert.deepStrictEqual(p.posts, [{ path: '/api/nodes/' + A.pk + '/antenna-claims', body: { heightM: 7, details: { gainDbi: 6 } } }]);
          } else {
            await p.tap(T('ac-cancel'));
            await p.page.waitForSelector(T('ac-stepper'), { state: 'hidden' });
            assert.deepStrictEqual(p.posts, []);
          }
        } finally { await p.ctx.close(); }
      });

      await step(combo.label + ': a verified node never shows the stepper; a self-reported one keeps it folded; its owner gets Edit', async () => {
        const p = await newPage(combo);
        try {
          await openNode(p, REP.verified);
          await p.page.waitForSelector(T('station-card-viewer'));
          let s = await state(p);
          assert.ok(!s.open && !s.stepper, 'a stepper on a verified node');
          await openNode(p, REP.self);
          await p.page.waitForSelector(OPEN);
          s = await state(p);
          // No station data yet, so no card: the owner shows in the sign-in line.
          assert.strictEqual(s.viewer, 'Is this your node? Sign in to manage it');
          assert.deepStrictEqual(s.open, { shown: true, expanded: 'false' });
          await p.tap(OPEN);
          await p.page.waitForSelector(T('ac-step-1') + ':visible');
          assert.ok((await state(p)).hint, 'signed out: the anonymous route');
          await p.shot('self-reported-signed-out');
          await signIn(p, 'stranger');
          await openNode(p, REP.verified);
          await p.page.waitForSelector(T('station-card-viewer'));
          assert.ok(!(await state(p)).open, 'a stepper on a verified node, signed in');
          await openNode(p, REP.self);
          await p.tap(OPEN);
          await p.page.waitForSelector(T('ac-step-1') + ':visible');
          s = await state(p);
          assert.strictEqual(s.hint, null, 'signed in: the link route');
          await p.type(T('ac-height'), '4');
          await p.tap(T('ac-next'));
          await p.page.waitForSelector(T('ac-step-2') + ':visible');
          assert.ok(/^Linking this node to your account/.test((await state(p)).summary));
          await p.tap(T('ac-cancel'));
          await p.page.waitForSelector(T('ac-stepper'), { state: 'hidden' });
          assert.deepStrictEqual(p.posts, []);
        } finally { await p.ctx.close(); }
        const o = await newPage(combo);
        try {
          await signIn(o, 'self');
          await openNode(o, REP.self);
          await o.page.waitForSelector(T('station-card-edit') + ':visible');
          const s = await state(o);
          assert.ok(!s.open && !s.stepper, 'the self-reported owner gets a stepper');
        } finally { await o.ctx.close(); }
      });
    }

    await step('desktop-light: a claim stored before the stepper resumes from its ?claim= link at step 3', async () => {
      const p = await newPage(COMBOS[0]);
      try {
        await p.page.goto(base + '/#/home', { waitUntil: 'domcontentloaded' });
        const res = await p.api('POST', '/nodes/' + REP.old.pk + '/antenna-claims', { heightM: 3 });
        assert.strictEqual(res.status, 202, JSON.stringify(res));
        // What the radio form kept (storedInfo before #1306 M4): no kind.
        await p.page.evaluate(([id, info]) => sessionStorage.setItem('mc-antenna-claim:' + id, JSON.stringify(info)),
          [res.body.requestId, { code: res.body.code, suggestedName: res.body.suggestedName, expiresAt: res.body.expiresAt, budget: 23,
            heightM: 3, parts: { height: 'set', details: '' }, originalName: REP.old.name }]);
        const polled = [];
        p.page.on('request', (r) => { if (/\/requests\//.test(r.url())) polled.push(new URL(r.url()).pathname); });
        await p.page.goto(base + '/#/nodes/' + REP.old.pk + '?section=node-antenna&claim=' + res.body.requestId, { waitUntil: 'domcontentloaded' });
        await p.page.waitForSelector(T('ac-code'));
        await p.page.waitForFunction((sel) => /Waiting for an advert/.test((document.querySelector(sel) || {}).textContent || ''), T('ac-status'));
        const s = await state(p);
        assert.strictEqual(s.step, 3);
        assert.strictEqual(s.code, res.body.code);
        assert.strictEqual(s.claimKind, null);
        assert.ok(polled.length && polled.every((u) => u === '/api/antenna-claims/requests/' + res.body.requestId), JSON.stringify(polled));
        const what = await p.page.locator(SECTION + ' .ac-what').first().textContent();
        assert.strictEqual(what, 'Setting the antenna height to 3 m of this node.');
        await p.shot('resumed-old-claim');
      } finally { await p.ctx.close(); }
    });

    await step('desktop-light: a stranger\'s link code upgrades a self-reported node; the height goes through the new link', async () => {
      const p = await newPage(COMBOS[0]);
      try {
        await signIn(p, 'upgrader');
        await openNode(p, REP.selfUp);
        await p.tap(OPEN);
        await p.type(T('ac-height'), '15');
        await p.tap(T('ac-next'));
        await p.tap(T('ac-submit'));
        await p.page.waitForSelector(T('ac-code'));
        await waitForCode(p);
        advert(REP.selfUp, (await state(p)).code);
        await p.page.waitForSelector(T('station-card-edit') + ':visible', { timeout: 45000 });
        await p.page.waitForFunction((sel) => /^Linked: you manage this node now/.test((document.querySelector(sel) || {}).textContent || ''), T('ac-form-status'));
        const s = await state(p);
        assert.ok(/Add the station details and a photo from Edit\./.test(s.status), s.status);
        assert.deepStrictEqual(p.posts.filter((x) => /\/station$/.test(x.path)).map((x) => x.body), [{ heightM: 15 }]);
        assert.strictEqual(sql(`SELECT tier FROM account_node_links WHERE pubkey = '${REP.selfUp.pk}' AND account_id = '${aids.upgrader}' AND status = 'active'`), 'verified');
        await p.shot('self-reported-upgraded');
      } finally { await p.ctx.close(); }
    });

    // Review of the M4 change: Cancel took effect while Get code waited for
    // the server, and the answer then drew step 3 in the folded stepper.
    await step('desktop-light: while Get code waits for the server, Back and Cancel wait too; the code then shows at step 3', async () => {
      const p = await newPage(COMBOS[0]);
      try {
        let release;
        const held = new Promise((r) => { release = r; });
        await p.page.route((u) => new URL(u).pathname === '/api/nodes/' + REP.stuck.pk + '/antenna-claims', async (r) => { await held; await r.continue(); });
        await openNode(p, REP.stuck);
        await p.tap(OPEN);
        await p.type(T('ac-height'), '4');
        await p.tap(T('ac-next'));
        await p.page.waitForSelector(T('ac-step-2') + ':visible');
        await p.tap(T('ac-submit'));
        await p.page.waitForFunction((sel) => /^Asking for a code/.test((document.querySelector(sel) || {}).textContent || ''), T('ac-form-status'));
        const busy = await p.page.evaluate((S) => ['ac-back', 'ac-submit', 'ac-cancel'].map((id) => document.querySelector(S + ' [data-testid="' + id + '"]').disabled), SECTION);
        assert.deepStrictEqual(busy, [true, true, true], 'Back, Get code, Cancel disabled');
        release();
        await p.page.waitForSelector(T('ac-code') + ':visible');
        const s = await state(p);
        assert.strictEqual(s.step, 3);
        assert.ok(s.stepper && s.open && s.open.expanded === 'true', JSON.stringify(s.open));
      } finally { await p.ctx.close(); }
    });

    // Review of the M4 change: with the node linked but the account not
    // readable again (a session that ended), the claim stayed on "you
    // manage this node now" with Start over disabled and ?claim= kept.
    await step('desktop-light: linked, but the account cannot be read again: the line says so, Start over works and ?claim= leaves the link', async () => {
      const p = await newPage(COMBOS[0]);
      try {
        await signIn(p, 'upgrader');
        await openNode(p, REP.stuck);
        await p.tap(OPEN);
        await p.type(T('ac-height'), '6');
        await p.tap(T('ac-next'));
        await p.page.waitForSelector(T('ac-step-2') + ':visible');
        await p.tap(T('ac-submit'));
        await p.page.waitForSelector(T('ac-code'));
        await waitForCode(p);
        // From here the account reads as signed out.
        await p.page.route((u) => new URL(u).pathname === '/api/account', (r) =>
          r.fulfill({ status: 401, contentType: 'application/json', body: '{"error":"not signed in"}' }));
        advert(REP.stuck, (await state(p)).code);
        await p.page.waitForFunction((sel) => /could not read your account/.test((document.querySelector(sel) || {}).textContent || ''), T('ac-status'), { timeout: 45000 });
        const s = await state(p);
        assert.ok(/^Linked: you manage this node now, and your antenna height is saved\. .* and send an advert again\. This page could not read your account again: reload it to manage the node from Edit\.$/.test(s.claimStatus), s.claimStatus);
        assert.ok(!claimId(s.hash), '?claim= left in the link: ' + s.hash);
        assert.deepStrictEqual(s.stored, []);
        assert.strictEqual(await p.page.isDisabled(T('ac-new')), false, 'Start over stays disabled');
        assert.strictEqual(sql(`SELECT tier FROM account_node_links WHERE pubkey = '${REP.stuck.pk}' AND status = 'active'`), 'verified');
      } finally { await p.ctx.close(); }
    });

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
