#!/usr/bin/env node
/**
 * E2E (#1326 M4): the Channels page's suggested channels, on a real Go
 * server with the meshguide fixture file.
 *
 * The suite starts its own server (CORESCOPE_SERVER_BIN) on a migrated copy
 * of test-fixtures/e2e-fixture.db (or E2E_FIXTURE_DB) with
 * meshguideChatsPath pointing at a copy of
 * test-fixtures/channels-meshguide/chats.json, and seeds two GRP_TXT
 * messages: one the ingestor "decoded" as #dk-fyn, and one undecoded whose
 * 2-byte MAC verifies with the key of #dk-sjaelland. Nothing leaves the
 * machine.
 *
 * Asserts:
 *   1. API: channelSuggestions in the client config; 26 meshguide rows;
 *      #dk-fyn counted as decoded, #dk-sjaelland by check value.
 *   2. Desktop 1280x800, cold start on #/channels: the "Suggested channels"
 *      block sits above Network, open (no own channels), with the plain
 *      words for how each number was found; + Add adds and opens #dk-fyn and
 *      the row then reads "Added"; one /api/known-channels request.
 *   3. Phone 375x560 with touch, cold start on #/home, real taps: bottom nav
 *      Channels, the block above the list with 3 rows and "Show all 26",
 *      Show all, + Add on #dk-fyn opens it; Back shows "Added"; 44 px
 *      targets; no sideways scroll; one /api/known-channels request.
 *   3a. The check value is explained in a visible line under the block,
 *      desktop and phone (review N3).
 *   3b. Keyboard (review N1): on desktop, Enter on "+ Add" leaves the focus
 *      on the opened channel's selected row; on the phone, Enter on
 *      "Show all" moves it to the 4th row's "+ Add", and Enter on "+ Add"
 *      to the opened channel's header.
 *   4. ?add=%23dk-fyn adds and opens it once and leaves the hash; ?add= of
 *      an unlisted name adds nothing and leaves the hash too.
 *   5. ?suggest=kommune:0265 titles the block "Suggested for Roskilde" and
 *      lists Roskilde's rows first (one plain and one ?area= request).
 *   6. An empty channel list shows "No channels found" and the suggestions.
 *   7. Off (the client config without channelSuggestions): no block, no
 *      /api/known-channels request, the catalogue section as before.
 *   8. The #1668 axe rules with the block open, light and dark, desktop and
 *      phone.
 *
 * Usage:
 *   (cd cmd/server && go build -o ../../corescope-server .)
 *   (cd cmd/migrate && go build -o ../../corescope-migrate .)
 *   CORESCOPE_SERVER_BIN=./corescope-server CORESCOPE_MIGRATE_BIN=./corescope-migrate \
 *     node test-issue-1326-channel-suggestions-e2e.js
 * Optional: E2E_PORT_BASE (default 17300) is the first port tried;
 * E2E_FIXTURE_DB is the fixture to copy; SCREENSHOT_DIR writes screenshots.
 */
'use strict';

const assert = require('assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const { chromium } = require('playwright');
const { AxeBuilder } = require('@axe-core/playwright');
require('./tests/e2e-offsite-stub').installOffsiteStub(); // map tiles never come from the internet (#1575)
process.env.E2E_PORT_BASE = process.env.E2E_PORT_BASE || '17300';
const { requiredFile, freePort, stop, delay } = require('./tests/e2e-1055-live');
const axeHarness = require('./test-a11y-axe-1668.js');

const ROOT = __dirname;
const SHOTS = process.env.SCREENSHOT_DIR || '';
const CHATS = path.join(ROOT, 'test-fixtures/channels-meshguide/chats.json');

// The key the firmware derives from a public #name, and its hash byte.
function deriveKey(name) { return crypto.createHash('sha256').update(name).digest().subarray(0, 16); }
function hashByte(key) { return crypto.createHash('sha256').update(key).digest()[0]; }
// An undecoded GRP_TXT for name: random ciphertext, MAC = HMAC-SHA256 over
// it with the key padded to 32 bytes, first 2 bytes (Utils::MACThenDecrypt).
function macMessage(name) {
  const key = deriveKey(name);
  const ct = crypto.randomBytes(32);
  const secret = Buffer.concat([key, Buffer.alloc(16)]);
  const mac = crypto.createHmac('sha256', secret).update(ct).digest().subarray(0, 2);
  const h = hashByte(key).toString(16).padStart(2, '0');
  return { h, json: JSON.stringify({ type: 'GRP_TXT', channelHash: parseInt(h, 16), channelHashHex: h,
    decryptionStatus: 'no_key', mac: mac.toString('hex'), encryptedData: ct.toString('hex') }) };
}

function txSQL(rawTail, decodedJSON, channelHash) {
  return `
INSERT INTO transmissions (raw_hex, hash, first_seen, route_type, payload_type, payload_version, decoded_json, channel_hash)
  VALUES ('1500${rawTail}', lower(hex(randomblob(8))), strftime('%Y-%m-%dT%H:%M:%SZ','now','-1 hour'), 1, 5, 0,
          '${decodedJSON.replace(/'/g, "''")}', '${channelHash}');
INSERT INTO observations (transmission_id, observer_idx, direction, snr, rssi, score, path_json, timestamp)
  VALUES (last_insert_rowid(), 1, 'rx', 6.5, -93, 0, '[]', CAST(strftime('%s','now','-1 hour') AS INTEGER));`;
}

function seedSQL() {
  const m = macMessage('#dk-sjaelland');
  return txSQL('13260001aabbccdd' + crypto.randomBytes(8).toString('hex'),
    JSON.stringify({ type: 'CHAN', channel: '#dk-fyn', text: 'e2e 1326 hej', sender: 'E2E 1326' }), '#dk-fyn') +
    txSQL('13260002' + m.h + crypto.randomBytes(16).toString('hex'), m.json, 'enc_' + m.h.toUpperCase());
}

function sqlite(db, sql) {
  execFileSync('sqlite3', ['-cmd', '.timeout 5000', db], { input: sql, stdio: ['pipe', 'pipe', 'pipe'] });
}

async function startServer(serverBin, dir) {
  fs.mkdirSync(dir, { recursive: true });
  const db = path.join(dir, 'fixture.db');
  fs.copyFileSync(process.env.E2E_FIXTURE_DB || path.join(ROOT, 'test-fixtures/e2e-fixture.db'), db);
  execFileSync(requiredFile('CORESCOPE_MIGRATE_BIN'), ['-db', db], { stdio: 'pipe' });
  sqlite(db, seedSQL());
  const chats = path.join(dir, 'chats.json');
  fs.copyFileSync(CHATS, chats);
  const old = new Date(Date.now() - 3600 * 1000);
  fs.utimesSync(chats, old, old); // older than the 5 s settle time
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ mqtt: { brokers: [] }, meshguideChatsPath: 'chats.json' }));
  const port = await freePort();
  const base = 'http://127.0.0.1:' + port;
  let log = '';
  const child = spawn(serverBin, ['-config-dir', dir, '-db', db, '-public', path.join(ROOT, 'public'), '-port', String(port)],
    { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'], env: Object.assign({}, process.env, { CORESCOPE_INGESTOR_STATS: path.join(dir, 'ingestor-stats.json') }) });
  child.stdout.on('data', c => { log = (log + c).slice(-60000); });
  child.stderr.on('data', c => { log = (log + c).slice(-60000); });
  for (let n = 0; n < 300; n++) {
    assert(child.exitCode === null && child.signalCode === null, 'server exited: ' + log);
    try {
      const r = await fetch(base + '/api/config/client', { signal: AbortSignal.timeout(2000) });
      if (r.ok) return { child, base, log: () => log };
    } catch (_) { /* not up yet */ }
    await delay(100);
  }
  throw new Error('server startup timed out: ' + log);
}

// Waits for the usage pass to have counted both seeded messages.
async function waitUsage(base) {
  let last = null;
  for (let n = 0; n < 900; n++) {
    const body = await (await fetch(base + '/api/known-channels')).json();
    last = body;
    const by = Object.fromEntries((body.entries || []).map(e => [e.channel, e]));
    const fyn = by['#dk-fyn'], sjl = by['#dk-sjaelland'];
    if (fyn && fyn.usage && fyn.usage.decoded >= 1 && sjl && sjl.usage && sjl.usage.macVerified >= 1) return body;
    await delay(100);
  }
  throw new Error('usage never counted: ' + JSON.stringify(last && last.meshguide));
}

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.stack || e)); }
}

const DESKTOP = { viewport: { width: 1280, height: 800 } };
const PHONE = { viewport: { width: 375, height: 560 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 };

// A fresh context (no stored keys) whose /api/known-channels requests are
// counted; opts.off drops channelSuggestions from the client config and
// opts.noChannels answers /api/channels with an empty list.
async function open(browser, base, ctxOpts, hash, opts) {
  opts = opts || {};
  const ctx = await browser.newContext(Object.assign({ colorScheme: opts.dark ? 'dark' : 'light' }, ctxOpts));
  const page = await ctx.newPage();
  const known = [];
  const errors = [];
  page.on('pageerror', e => errors.push(String(e)));
  page.on('request', r => { if (/\/api\/known-channels/.test(r.url())) known.push(r.url().replace(base, '')); });
  if (opts.off) {
    await ctx.route('**/api/config/client', async (route) => {
      const res = await route.fetch();
      const body = await res.json();
      delete body.channelSuggestions;
      await route.fulfill({ response: res, body: JSON.stringify(body) });
    });
  }
  if (opts.noChannels) {
    await ctx.route(/\/api\/channels(\?|$)/, route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ channels: [] }) }));
  }
  await page.goto(base + '/' + hash, { waitUntil: 'domcontentloaded' });
  return { ctx, page, known, errors };
}

async function dismissHints(page) {
  await page.evaluate(() => document.querySelectorAll('.gesture-hint-dismiss').forEach(b => b.click()));
}

async function shot(page, name) {
  if (SHOTS) await settled(page);
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, '1326-m4-' + name + '.png') });
}

const BLOCK = '#chList .ch-section-suggested';
const rowSel = (name) => `${BLOCK} .ch-suggest-row[data-suggest-channel="${name}"]`;

// The page fades in; colours are read once every animation has finished.
async function settled(page) {
  await page.waitForFunction(() => document.getAnimations().every(a => a.playState !== 'running'), null, { timeout: 10000 });
}

async function axeCheck(page, route) {
  await settled(page);
  const allowlist = axeHarness.loadAllowlist();
  const r = await new AxeBuilder({ page }).include(BLOCK).withRules(axeHarness.RULES_DESKTOP).analyze();
  const net = [];
  for (const v of r.violations) for (const node of v.nodes) {
    const mv = axeHarness.matchViolation(route, v.id, node, allowlist);
    if (!(mv.allowed && !mv.overflow)) net.push(v.id + ' ' + JSON.stringify(node.target));
  }
  assert.deepEqual(net, [], 'axe net violations');
  assert(r.passes.some(v => v.id === 'color-contrast'), 'axe checked the block\'s contrast');
}

async function main() {
  const serverBin = requiredFile('CORESCOPE_SERVER_BIN');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-1326-m4-'));
  const srv = await startServer(serverBin, dir);
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined });
  console.log('#1326 M4 channel suggestions E2E on ' + srv.base);
  try {
    await step('API: suggestions on, 26 rows, decoded and check-value counts', async () => {
      const cfg = await (await fetch(srv.base + '/api/config/client')).json();
      assert.equal(cfg.channelSuggestions, true);
      const body = await waitUsage(srv.base);
      const mg = body.entries.filter(e => e.source === 'meshguide');
      assert.equal(mg.length, 26);
      const by = Object.fromEntries(mg.map(e => [e.channel, e]));
      assert.equal(by['#dk-fyn'].usage.method, 'decoded');
      assert.equal(by['#dk-sjaelland'].usage.method, 'mac');
    });

    await step('desktop 1280x800: block above Network, open, + Add adds and opens', async () => {
      const { ctx, page, known, errors } = await open(browser, srv.base, DESKTOP, '#/channels');
      await page.waitForSelector(rowSel('#dk-fyn'), { state: 'visible', timeout: 15000 });
      const layout = await page.evaluate(() => {
        const secs = [...document.querySelectorAll('#chList > .ch-section')].map(s => s.getAttribute('data-section'));
        const b = document.querySelector('#chList .ch-section-suggested');
        return { secs, title: b.querySelector('.ch-suggest-toggle').textContent.trim(),
          expanded: b.querySelector('.ch-suggest-toggle').getAttribute('aria-expanded'),
          rows: b.querySelectorAll('.ch-suggest-row').length };
      });
      assert(layout.secs.indexOf('suggested') !== -1 && layout.secs.indexOf('suggested') < layout.secs.indexOf('network'), JSON.stringify(layout.secs));
      assert.equal(layout.secs.indexOf('catalogue'), -1, 'no empty catalogue section next to the suggestions');
      assert.equal(layout.title, '▾ Suggested channels (26)');
      assert.equal(layout.expanded, 'true');
      assert.equal(layout.rows, 26);
      const fyn = await page.textContent(rowSel('#dk-fyn'));
      assert(/Fyn · dk-fyn/.test(fyn) && /1 message in \d+ days?/.test(fyn) && /Counted from decoded messages/.test(fyn), fyn);
      const sjl = await page.textContent(rowSel('#dk-sjaelland'));
      assert(/1 message in/.test(sjl) && /Counted by check value/.test(sjl), sjl);
      const dk = await page.textContent(rowSel('#dk'));
      assert(/Whole country · dk/.test(dk) && /No messages heard here/.test(dk) && !/Counted/.test(dk), dk);
      await shot(page, 'desktop');
      await page.click(rowSel('#dk-fyn') + ' .ch-suggest-add');
      await page.waitForFunction(() => /#dk-fyn/.test(document.querySelector('#chHeader .ch-header-text').textContent), null, { timeout: 15000 });
      await page.waitForSelector(rowSel('#dk-fyn') + ' .ch-suggest-added', { timeout: 15000 });
      const after = await page.evaluate(() => ({
        hash: location.hash,
        mine: [...document.querySelectorAll('.ch-section-mychannels .ch-item-name')].map(e => e.textContent),
        stored: Object.keys(JSON.parse(localStorage.getItem('corescope_channel_keys') || '{}')),
      }));
      assert(after.mine.includes('#dk-fyn'), JSON.stringify(after));
      assert.deepEqual(after.stored, ['#dk-fyn']);
      assert(/^#\/channels\/.+/.test(after.hash), after.hash);
      assert.deepEqual(known, ['/api/known-channels']);
      assert.deepEqual(errors, []);
      await ctx.close();
    });

    await step('phone 375x560 by real taps from Home: Show all, + Add opens, Back shows Added', async () => {
      const { ctx, page, known, errors } = await open(browser, srv.base, PHONE, '#/home');
      await page.waitForTimeout(1200);
      await dismissHints(page);
      await page.tap('.bottom-nav [data-route="channels"]');
      await page.waitForSelector(BLOCK + ' .ch-suggest-more', { state: 'visible', timeout: 15000 });
      await dismissHints(page);
      const first = await page.evaluate(() => {
        const b = document.querySelector('#chList .ch-section-suggested');
        const list = document.getElementById('chList');
        return { firstChild: list.firstElementChild === b, rows: b.querySelectorAll('.ch-suggest-row').length,
          more: b.querySelector('.ch-suggest-more').textContent,
          toggleH: b.querySelector('.ch-suggest-toggle').getBoundingClientRect().height,
          addH: b.querySelector('.ch-suggest-add').getBoundingClientRect().height,
          addW: b.querySelector('.ch-suggest-add').getBoundingClientRect().width,
          moreH: b.querySelector('.ch-suggest-more').getBoundingClientRect().height,
          sw: document.documentElement.scrollWidth };
      });
      assert(first.firstChild, 'block is the first thing in the list');
      assert.equal(first.rows, 3);
      assert.equal(first.more, 'Show all 26');
      for (const k of ['toggleH', 'addH', 'moreH']) assert(first[k] >= 44, k + ' ' + first[k]);
      assert(first.addW >= 44, 'addW ' + first.addW);
      assert(first.sw <= 375, 'sideways scroll: ' + first.sw);
      await shot(page, 'phone');
      await page.tap(BLOCK + ' .ch-suggest-more');
      await page.waitForSelector(rowSel('#dk-fyn'), { state: 'attached' });
      await page.locator(rowSel('#dk-fyn')).scrollIntoViewIfNeeded();
      await page.tap(rowSel('#dk-fyn') + ' .ch-suggest-add');
      await page.waitForFunction(() => document.querySelector('.ch-layout').classList.contains('ch-detail-open') &&
        /#dk-fyn/.test(document.querySelector('#chHeader .ch-header-text').textContent), null, { timeout: 15000 });
      await shot(page, 'phone-opened');
      await page.tap('.ch-back');
      await page.waitForSelector(BLOCK, { state: 'visible' });
      const back = await page.evaluate(() => {
        const b = document.querySelector('#chList .ch-section-suggested');
        return { expanded: b.querySelector('.ch-suggest-toggle').getAttribute('aria-expanded'),
          rows: b.querySelectorAll('.ch-suggest-row').length, sw: document.documentElement.scrollWidth };
      });
      // The block keeps the state it had in this page view (open).
      assert.equal(back.expanded, 'true');
      await page.waitForSelector(rowSel('#dk-fyn') + ' .ch-suggest-added', { state: 'attached', timeout: 5000 });
      assert(back.sw <= 375, 'sideways scroll: ' + back.sw);
      assert.deepEqual(known, ['/api/known-channels']);
      assert.deepEqual(errors, []);
      await ctx.close();
    });

    // Review N3: the check value is explained in visible text, not only in
    // a tooltip, so touch and keyboard users can read it.
    await step('the check-value note is visible under the block (desktop and phone)', async () => {
      for (const [c, width] of [[DESKTOP, 1280], [PHONE, 375]]) {
        const { ctx, page, errors } = await open(browser, srv.base, c, '#/channels');
        await page.waitForSelector(rowSel('#horsens'), { state: 'visible', timeout: 15000 });
        await dismissHints(page);
        const n = await page.evaluate(() => {
          const body = document.querySelector('#chList .ch-section-suggested .ch-suggest-body');
          const el = body && body.querySelector('.ch-suggest-note');
          if (!el) return null;
          el.scrollIntoView({ block: 'center' });
          const r = el.getBoundingClientRect();
          return { text: el.textContent, last: body.lastElementChild === el, h: r.height, left: r.left, right: r.right };
        });
        assert(n, 'no check-value note in the block');
        assert(/check value/i.test(n.text) && /nothing is decrypted/.test(n.text), n.text);
        assert(n.last, 'the note is the last line of the block');
        assert(n.h > 0 && n.left >= 0 && n.right <= width, JSON.stringify(n));
        assert.deepEqual(errors, []);
        await ctx.close();
      }
    });

    // Review N1: the focus never falls to <body> after "+ Add" or "Show all".
    await step('keyboard: focus after + Add and Show all (desktop and phone)', async () => {
      const activeInfo = (page) => page.evaluate(() => {
        const a = document.activeElement;
        const row = a && a.closest && a.closest('.ch-suggest-row');
        return { tag: a ? a.tagName : null, cls: a ? String(a.className) : '', dataHash: a && a.getAttribute ? a.getAttribute('data-hash') : null,
          row: row ? row.getAttribute('data-suggest-channel') : null, header: !!(a && a.closest && a.closest('#chHeader')),
          text: a ? a.textContent.trim().slice(0, 60) : '' };
      });
      // Desktop: Enter on "+ Add" of #aarhus → the opened channel's selected row has the focus.
      let o = await open(browser, srv.base, DESKTOP, '#/channels');
      await o.page.waitForSelector(rowSel('#aarhus'), { state: 'visible', timeout: 15000 });
      await o.page.focus(rowSel('#aarhus') + ' .ch-suggest-add');
      await o.page.keyboard.press('Enter');
      await o.page.waitForFunction(() => /#aarhus/.test(document.querySelector('#chHeader .ch-header-text').textContent), null, { timeout: 15000 });
      await o.page.waitForFunction(() => document.activeElement && document.activeElement !== document.body, null, { timeout: 5000 }).catch(() => {});
      let a = await activeInfo(o.page);
      const selHash = await o.page.evaluate(() => decodeURIComponent(location.hash.replace(/^#\/channels\//, '').split('?')[0]));
      assert.equal(a.dataHash, selHash, 'desktop focus after + Add: ' + JSON.stringify(a));
      assert(/#aarhus/.test(a.text), JSON.stringify(a));
      assert.deepEqual(o.errors, []);
      await o.ctx.close();

      // Phone: Enter on "Show all" → the 4th row's "+ Add"; Enter on it → the opened channel's header.
      o = await open(browser, srv.base, PHONE, '#/channels');
      await o.page.waitForSelector(BLOCK + ' .ch-suggest-more', { state: 'visible', timeout: 15000 });
      await dismissHints(o.page);
      const fourth = await o.page.evaluate(() => {
        const b = document.querySelector('#chList .ch-section-suggested');
        return b.querySelectorAll('.ch-suggest-row').length;
      });
      assert.equal(fourth, 3);
      await o.page.focus(BLOCK + ' .ch-suggest-more');
      await o.page.keyboard.press('Enter');
      await o.page.waitForFunction(() => document.querySelectorAll('#chList .ch-suggest-row').length === 26, null, { timeout: 5000 });
      const fourthName = await o.page.evaluate(() => document.querySelectorAll('#chList .ch-suggest-row')[3].getAttribute('data-suggest-channel'));
      a = await activeInfo(o.page);
      assert(a.tag === 'BUTTON' && /ch-suggest-add/.test(a.cls) && a.row === fourthName, 'phone focus after Show all: ' + JSON.stringify(a) + ' want ' + fourthName);
      // #aarhus, which the server has no channel of: its new row sits in the
      // list under the detail view, so focusing it would hide the focus.
      await o.page.focus(rowSel('#aarhus') + ' .ch-suggest-add');
      await o.page.keyboard.press('Enter');
      await o.page.waitForFunction(() => document.querySelector('.ch-layout').classList.contains('ch-detail-open') &&
        /#aarhus/.test(document.querySelector('#chHeader .ch-header-text').textContent), null, { timeout: 15000 });
      await o.page.waitForFunction(() => document.activeElement && document.activeElement !== document.body, null, { timeout: 5000 }).catch(() => {});
      assert(await o.page.$('#chList [data-hash="user:#aarhus"]'), 'the opened channel has a row under the detail view');
      a = await activeInfo(o.page);
      assert(a.header && /#aarhus/.test(a.text), 'phone focus after + Add: ' + JSON.stringify(a));
      await shot(o.page, 'phone-focus-header');
      assert.deepEqual(o.errors, []);
      await o.ctx.close();
    });

    await step('?add= adds a listed name once and leaves the hash; an unlisted name adds nothing', async () => {
      let o = await open(browser, srv.base, DESKTOP, '#/channels?add=%23dk-fyn');
      await o.page.waitForFunction(() => /#dk-fyn/.test(document.querySelector('#chHeader .ch-header-text').textContent), null, { timeout: 15000 });
      let st = await o.page.evaluate(() => ({ hash: location.hash, stored: Object.keys(JSON.parse(localStorage.getItem('corescope_channel_keys') || '{}')) }));
      assert(!/add=/.test(st.hash), st.hash);
      assert.deepEqual(st.stored, ['#dk-fyn']);
      await o.ctx.close();

      o = await open(browser, srv.base, DESKTOP, '#/channels?add=%23secret');
      await o.page.waitForSelector(rowSel('#dk-fyn'), { state: 'visible', timeout: 15000 });
      await o.page.waitForFunction(() => !/add=/.test(location.hash), null, { timeout: 5000 });
      await o.page.waitForTimeout(500);
      st = await o.page.evaluate(() => ({ hash: location.hash, stored: Object.keys(JSON.parse(localStorage.getItem('corescope_channel_keys') || '{}')),
        header: document.querySelector('#chHeader .ch-header-text').textContent }));
      assert.deepEqual(st.stored, []);
      assert.equal(st.header, 'Select a channel');
      assert.deepEqual(o.errors, []);
      await o.ctx.close();
    });

    await step('?suggest=kommune:0265: "Suggested for Roskilde", Roskilde\'s rows first', async () => {
      const { ctx, page, known, errors } = await open(browser, srv.base, DESKTOP, '#/channels?suggest=kommune:0265');
      await page.waitForFunction(() => /Suggested for Roskilde/.test((document.querySelector('#chList .ch-suggest-toggle') || {}).textContent || ''), null, { timeout: 15000 });
      const names = await page.$$eval(BLOCK + ' .ch-suggest-row', rs => rs.map(r => r.getAttribute('data-suggest-channel')));
      const area = await (await fetch(srv.base + '/api/known-channels?area=kommune:0265')).json();
      const want = area.entries.map(e => e.channel);
      assert(want.includes('#dk-sjaelland') && want.includes('#dk'), JSON.stringify(want));
      assert.deepEqual(names.slice(0, want.length), want);
      assert.equal(names.length, 26);
      assert.deepEqual(known.slice().sort(), ['/api/known-channels', '/api/known-channels?area=kommune%3A0265']);
      // Collapsed by the visitor, it stays collapsed through a re-render
      // (the Encrypted toggle redraws the list), and the saved preference
      // for plain visits is not touched (review of M4).
      await page.click(BLOCK + ' .ch-suggest-toggle');
      await page.click('#chEncryptedToggle');
      const st = await page.evaluate(() => ({
        expanded: document.querySelector('#chList .ch-suggest-toggle').getAttribute('aria-expanded'),
        stored: localStorage.getItem('ch-suggested-collapsed') }));
      assert.deepEqual(st, { expanded: 'false', stored: null });
      assert.deepEqual(errors, []);
      await ctx.close();
    });

    await step('empty channel list: "No channels found" and the suggestions', async () => {
      for (const c of [DESKTOP, PHONE]) {
        const { ctx, page, errors } = await open(browser, srv.base, c, '#/channels', { noChannels: true });
        await page.waitForSelector(rowSel('#horsens'), { state: 'visible', timeout: 15000 });
        assert.equal(await page.textContent('#chList .ch-empty'), 'No channels found');
        assert.deepEqual(errors, []);
        await ctx.close();
      }
    });

    await step('off: no block, no /api/known-channels request, the catalogue section as before', async () => {
      for (const c of [DESKTOP, PHONE]) {
        const { ctx, page, known, errors } = await open(browser, srv.base, c, '#/channels', { off: true });
        await page.waitForSelector('#chList .ch-row, #chList .ch-item', { timeout: 15000 });
        await page.waitForTimeout(1000);
        const st = await page.evaluate(() => ({
          block: !!document.querySelector('.ch-section-suggested'),
          catalogue: (document.querySelector('#chCatalogueToggle') || {}).textContent || null,
        }));
        assert.equal(st.block, false);
        assert.deepEqual(known, []);
        if (c === DESKTOP) assert(/Known channels \(catalogue\)/.test(st.catalogue), String(st.catalogue));
        else assert.equal(st.catalogue, null);
        assert.deepEqual(errors, []);
        await ctx.close();
      }
    });

    await step('axe (#1668 rules) on the open block: light and dark, desktop and phone', async () => {
      for (const c of [DESKTOP, PHONE]) for (const dark of [false, true]) {
        const { ctx, page } = await open(browser, srv.base, c, '#/channels', { dark });
        await page.waitForSelector(rowSel('#horsens'), { state: 'visible', timeout: 15000 });
        if (dark) await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'));
        await axeCheck(page, '/channels');
        await ctx.close();
      }
    });
  } finally {
    await browser.close();
    await stop(srv.child);
    fs.rmSync(dir, { recursive: true, force: true });
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed) process.exit(1);
}

main().catch(e => { console.error(e); process.exit(1); });
