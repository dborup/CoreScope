#!/usr/bin/env node
/**
 * E2E (#1023 M2): a hidden node as a relay hop is shown redacted — as an
 * unknown hop — on Packets and on Live, on a real Go server.
 *
 * The suite starts its own server (CORESCOPE_SERVER_BIN) on a migrated copy
 * of test-fixtures/e2e-fixture.db (or E2E_FIXTURE_DB, a copy prepared as in
 * CI) with hiddenNamePrefixes ["🚫"], seeded with two repeaters, a hidden
 * one ("🚫E2E Hidden Relay", key 1a1023…) and a visible one ("E2E Visible
 * Relay", key 1b1023…), and a channel packet relayed by both (path 1a, 1b;
 * resolved_path [hidden, visible]). Nothing leaves the machine.
 *
 * Asserts:
 *   1. API: /api/packets serves the packet, resolved_path [null, visible].
 *   2. Packets, desktop 1440x900, cold deep link to the packet: the detail
 *      names the visible relay, shows the hidden hop as its raw prefix, and
 *      the page holds neither the hidden key (or its 8-char short form
 *      that an unknown full key renders as), name nor position.
 *   3. Live: a second packet relayed by both, written to the DB while Live
 *      is open, arrives over the WebSocket with resolved_path [null,
 *      visible] (top level and nested packet), and Live's page holds
 *      neither the hidden key, its short form, name nor position.
 *   4. Channels, phone 375x560 with touch, cold start on #/home and real
 *      taps (bottom nav → Channels → #test): the server's ping-bot reply
 *      to a "ping" relayed by both reads "via 1a → E2E Visible Relay", and
 *      the page holds none of the needles (PR #1094 review finding 1).
 *
 * Usage:
 *   (cd cmd/server && go build -o ../../corescope-server .)
 *   (cd cmd/migrate && go build -o ../../corescope-migrate .)
 *   CORESCOPE_SERVER_BIN=./corescope-server CORESCOPE_MIGRATE_BIN=./corescope-migrate \
 *     node test-issue-1023-m2-hidden-hops-e2e.js
 * Optional: E2E_PORT_BASE (default 13900) is the first port tried;
 * E2E_FIXTURE_DB is the fixture to copy; SCREENSHOT_DIR writes screenshots.
 */
'use strict';

const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const { chromium } = require('playwright');
require('./tests/e2e-offsite-stub').installOffsiteStub(); // map tiles never come from the internet (#1575)
const { requiredFile, freePort, stop, delay } = require('./tests/e2e-1055-live');

const ROOT = __dirname;
const SHOTS = process.env.SCREENSHOT_DIR || '';
// 1-byte prefixes 1a and 1b match no other node of the fixture or the CI
// seeds, so the server's own hop resolution (the WebSocket) picks these.
const HIDDEN = '1a1023a100000000000000000000000000000000000000000000000000000001';
const VISIBLE = '1b1023b200000000000000000000000000000000000000000000000000000002';
const HIDDEN_NAME = '🚫E2E Hidden Relay';
const VISIBLE_NAME = 'E2E Visible Relay';
// Never on any page or in any frame: the key, the short form an unknown
// full key is drawn as (hop-resolver serverHopEntry), the name, the position.
const NEEDLES = [HIDDEN, HIDDEN.slice(0, 8), 'E2E Hidden Relay', '56.1023', '10.1023'];

// A GRP_TXT relayed by the hidden and then the visible repeater: header
// 0x15 (flood, GRP_TXT), path length 0x02 (two 1-byte hops 1a 1b).
function packetSQL(text, rawTail) {
  return `
INSERT INTO transmissions (raw_hex, hash, first_seen, route_type, payload_type, payload_version, decoded_json, channel_hash)
  VALUES ('15021a1b11aabb${rawTail}', lower(hex(randomblob(8))), strftime('%Y-%m-%dT%H:%M:%SZ','now'), 1, 5, 0,
          '{"type":"CHAN","channel":"#test","text":"${text}"}', '#test');
INSERT INTO observations (transmission_id, observer_idx, direction, snr, rssi, score, path_json, timestamp, resolved_path)
  VALUES (last_insert_rowid(), 1, 'rx', 6.5, -93, 0, '["1a","1b"]', CAST(strftime('%s','now') AS INTEGER),
          '["${HIDDEN}","${VISIBLE}"]');`;
}

const SEED = `
INSERT OR REPLACE INTO nodes (public_key, name, role, lat, lon, last_seen, first_seen, advert_count)
  VALUES ('${HIDDEN}', '${HIDDEN_NAME}', 'repeater', 56.1023, 10.1023, strftime('%Y-%m-%dT%H:%M:%SZ','now'), '2026-01-01T00:00:00Z', 4),
         ('${VISIBLE}', '${VISIBLE_NAME}', 'repeater', 56.2023, 10.2023, strftime('%Y-%m-%dT%H:%M:%SZ','now'), '2026-01-01T00:00:00Z', 4);
${packetSQL('e2e 1023 hops packets', '00112233445566778899aabbccddeeff')}
${packetSQL('E2E Pinger: ping', '0f1e2d3c4b5a69788796a5b4c3d2e1f0')}`;

function sqlite(db, sql) {
  execFileSync('sqlite3', ['-cmd', '.timeout 5000', db], { input: sql, stdio: ['pipe', 'pipe', 'pipe'] });
}

async function startServer(serverBin, dir) {
  fs.mkdirSync(dir, { recursive: true });
  const db = path.join(dir, 'fixture.db');
  fs.copyFileSync(process.env.E2E_FIXTURE_DB || path.join(ROOT, 'test-fixtures/e2e-fixture.db'), db);
  execFileSync(requiredFile('CORESCOPE_MIGRATE_BIN'), ['-db', db], { stdio: 'pipe' });
  sqlite(db, SEED);
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ mqtt: { brokers: [] }, hiddenNamePrefixes: ['🚫'] }));
  const port = await freePort();
  const base = 'http://127.0.0.1:' + port;
  let log = '';
  const child = spawn(serverBin, ['-config-dir', dir, '-db', db, '-public', path.join(ROOT, 'public'), '-port', String(port)],
    { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.on('data', c => { log = (log + c).slice(-60000); });
  child.stderr.on('data', c => { log = (log + c).slice(-60000); });
  for (let n = 0; n < 300; n++) {
    assert(child.exitCode === null && child.signalCode === null, 'server exited: ' + log);
    try {
      const r = await fetch(base + '/api/config/client', { signal: AbortSignal.timeout(2000) });
      if (r.ok) return { child, base, db, log: () => log };
    } catch (_) { /* not up yet */ }
    await delay(100);
  }
  throw new Error('server startup timed out: ' + log);
}

function assertClean(label, text) {
  for (const n of NEEDLES) assert(!text.includes(n), label + ' contains ' + JSON.stringify(n));
}

// Waits for the packet whose decoded text is `text` in /api/packets.
async function findPacket(base, text) {
  for (let n = 0; n < 100; n++) {
    const r = await fetch(base + '/api/packets?limit=500');
    const body = await r.text();
    const p = (JSON.parse(body).packets || []).find(x => String(x.decoded_json || '').includes(text));
    if (p) return { p, body };
    await delay(100);
  }
  throw new Error('packet "' + text + '" not served');
}

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.stack || e)); }
}

async function main() {
  const serverBin = requiredFile('CORESCOPE_SERVER_BIN');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-1023-m2-'));
  const srv = await startServer(serverBin, dir);
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined });
  console.log('#1023 M2 hidden hops E2E on ' + srv.base);
  try {
    let hash;
    await step('API: the packet stays, the hidden hop is null', async () => {
      const { p, body } = await findPacket(srv.base, 'e2e 1023 hops packets');
      hash = p.hash;
      assert.deepEqual(p.resolved_path, [null, VISIBLE]);
      assertClean('/api/packets', body);
    });

    await step('Packets: the detail names the visible relay and not the hidden one', async () => {
      const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
      const errors = [];
      page.on('pageerror', e => errors.push(String(e)));
      await page.goto(srv.base + '/#/packets/' + hash);
      await page.waitForFunction(name => document.body.innerText.includes(name), VISIBLE_NAME, { timeout: 20000 });
      await delay(500);
      if (SHOTS) await page.screenshot({ path: path.join(SHOTS, '1023-m2-packets.png') });
      assertClean('Packets page', await page.content());
      assertClean('Packets text', await page.evaluate(() => document.body.innerText));
      assert.deepEqual(errors, []);
      await page.close();
    });

    await step('Live: the WebSocket frame and the page do not name the hidden relay', async () => {
      const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
      const frames = [];
      page.on('websocket', ws => ws.on('framereceived', f => { if (typeof f.payload === 'string') frames.push(f.payload); }));
      await page.goto(srv.base + '/#/live');
      await page.waitForFunction(() => window._liveWSHandler && window._liveWSHandler(), null, { timeout: 20000 });
      await delay(1000);
      sqlite(srv.db, packetSQL('e2e 1023 hops live', 'ffeeddccbbaa99887766554433221100'));
      let frame;
      for (let n = 0; n < 150 && !frame; n++) {
        frame = frames.find(f => f.includes('e2e 1023 hops live'));
        if (!frame) await delay(100);
      }
      assert(frame, 'no WebSocket frame for the live packet; frames: ' + frames.length + '\n' + srv.log().slice(-2000));
      const msg = JSON.parse(frame);
      assert.deepEqual(msg.data.resolved_path, [null, VISIBLE]);
      assert.deepEqual(msg.data.packet.resolved_path, [null, VISIBLE]);
      for (const f of frames) assertClean('WebSocket frame', f);
      await delay(1500); // let Live draw the packet
      if (SHOTS) await page.screenshot({ path: path.join(SHOTS, '1023-m2-live.png') });
      assertClean('Live page', await page.content());
      await page.close();
    });

    await step('Channels (phone): the ping-bot reply shows the hidden relay as its prefix', async () => {
      const ctx = await browser.newContext({ viewport: { width: 375, height: 560 }, hasTouch: true, isMobile: true });
      const page = await ctx.newPage();
      const errors = [];
      page.on('pageerror', e => errors.push(String(e)));
      await page.goto(srv.base + '/#/home');
      const gotIt = page.getByRole('button', { name: 'Got it' });
      const tab = page.locator('[data-bottom-nav-tab="channels"]');
      await tab.waitFor({ state: 'visible', timeout: 20000 });
      if (await gotIt.isVisible().catch(() => false)) await gotIt.tap();
      await tab.tap();
      const item = page.locator('.ch-item[data-hash="#test"], .ch-row[data-hash="#test"]').first();
      await item.waitFor({ state: 'visible', timeout: 20000 });
      if (await gotIt.isVisible().catch(() => false)) await gotIt.tap();
      await item.tap();
      const bubble = page.locator('.ch-bot-message .ch-msg-bubble').filter({ hasText: 'pong' }).first();
      await bubble.waitFor({ timeout: 20000 });
      const text = await bubble.innerText();
      assert(text.includes('via 1a → ' + VISIBLE_NAME), 'bot reply: ' + text);
      if (SHOTS) await page.screenshot({ path: path.join(SHOTS, '1023-m2-channels-phone.png') });
      assertClean('Channels page', await page.content());
      assertClean('Channels text', await page.evaluate(() => document.body.innerText));
      const api = await (await fetch(srv.base + '/api/channels/' + encodeURIComponent('#test') + '/messages')).text();
      assertClean('/api/channels/#test/messages', api);
      assert.deepEqual(errors, []);
      await ctx.close();
    });
  } finally {
    await browser.close();
    await stop(srv.child);
    fs.rmSync(dir, { recursive: true, force: true });
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch(e => { console.error(e); process.exit(1); });
