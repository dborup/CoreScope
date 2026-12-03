#!/usr/bin/env node
/**
 * E2E (#1023 M3): a hidden node is named by no node-page section and no
 * Analytics view, on a real Go server.
 *
 * The suite starts its own server (CORESCOPE_SERVER_BIN) on a migrated copy
 * of test-fixtures/e2e-fixture.db (or E2E_FIXTURE_DB, a copy prepared as in
 * CI) with hiddenNamePrefixes ["🚫"], seeded with three repeaters close
 * together — a visible one ("E2E M3 Visible A", key 1d1023…), a hidden one
 * ("🚫E2E M3 Hidden", key 1c1023…) and a visible one ("E2E M3 Visible B",
 * key 1e1023…) — and channel packets relayed A → hidden → B. Nothing
 * leaves the machine.
 *
 * Asserts:
 *   1. API: node paths, node neighbours, topology, neighbour graph,
 *      distance, hash sizes, hash collisions, hop depth and fleet clock
 *      skew hold neither the hidden key, its 8-char short form, name nor
 *      position; node paths show the route A → 1c → B; the hidden node's
 *      own clock-skew and battery sections answer 404.
 *   2. Node page, desktop 1440x900, cold deep link to A: "Paths Through
 *      This Node" shows A → 1c → B, and the page does not name the hidden
 *      node.
 *   3. Node page, phone 375x560 with touch, cold start on #/home and real
 *      taps (bottom nav More → Nodes → search → A's row): the same.
 *   4. Analytics, desktop: the Topology tab (deep link) and the Neighbor
 *      Graph, Distance, Hash Sizes, Hash Collisions and Clock Health tabs,
 *      opened by clicking their tab buttons, do not name the hidden node.
 *
 * Usage:
 *   (cd cmd/server && go build -o ../../corescope-server .)
 *   (cd cmd/migrate && go build -o ../../corescope-migrate .)
 *   CORESCOPE_SERVER_BIN=./corescope-server CORESCOPE_MIGRATE_BIN=./corescope-migrate \
 *     node test-issue-1023-m3-hidden-aggregates-e2e.js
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
const { requiredFile, freePort, stop, delay } = require('./tests/e2e-1055-live');

const ROOT = __dirname;
const SHOTS = process.env.SCREENSHOT_DIR || '';
// 1-byte prefixes 1c, 1d and 1e match no other node of the fixture or the
// CI seeds.
const HIDDEN = '1c1023c300000000000000000000000000000000000000000000000000000003';
const VIS_A = '1d1023d400000000000000000000000000000000000000000000000000000004';
const VIS_B = '1e1023e500000000000000000000000000000000000000000000000000000005';
const HIDDEN_NAME = '🚫E2E M3 Hidden';
const NAME_A = 'E2E M3 Visible A';
const NAME_B = 'E2E M3 Visible B';
// Never on any page or in any response: the key, the short form an unknown
// full key is drawn as, the name, the position.
const NEEDLES = [HIDDEN, HIDDEN.slice(0, 8), 'E2E M3 Hidden', '56.3123', '10.3123'];

// A GRP_TXT relayed A → hidden → B: header 0x15 (flood, GRP_TXT), path
// length 0x03 (three 1-byte hops 1d 1c 1e).
function packetSQL(text, rawTail) {
  return `
INSERT INTO transmissions (raw_hex, hash, first_seen, route_type, payload_type, payload_version, decoded_json, channel_hash)
  VALUES ('15031d1c1e11aabb${rawTail}', lower(hex(randomblob(8))), strftime('%Y-%m-%dT%H:%M:%SZ','now'), 1, 5, 0,
          '{"type":"CHAN","channel":"#test","text":"${text}"}', '#test');
INSERT INTO observations (transmission_id, observer_idx, direction, snr, rssi, score, path_json, timestamp, resolved_path)
  VALUES (last_insert_rowid(), 1, 'rx', 6.5, -93, 0, '["1d","1c","1e"]', CAST(strftime('%s','now') AS INTEGER),
          '["${VIS_A}","${HIDDEN}","${VIS_B}"]');`;
}

const SEED = `
INSERT OR REPLACE INTO nodes (public_key, name, role, lat, lon, last_seen, first_seen, advert_count)
  VALUES ('${VIS_A}', '${NAME_A}', 'repeater', 56.3000, 10.3000, strftime('%Y-%m-%dT%H:%M:%SZ','now'), '2026-01-01T00:00:00Z', 4),
         ('${HIDDEN}', '${HIDDEN_NAME}', 'repeater', 56.3123, 10.3123, strftime('%Y-%m-%dT%H:%M:%SZ','now'), '2026-01-01T00:00:00Z', 4),
         ('${VIS_B}', '${NAME_B}', 'repeater', 56.3250, 10.3250, strftime('%Y-%m-%dT%H:%M:%SZ','now'), '2026-01-01T00:00:00Z', 4);
${[0, 1, 2, 3, 4, 5].map(i => packetSQL('e2e 1023 m3 ' + i, '00112233445566778899aabbccddee0' + i)).join('\n')}`;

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

// GETs path until it answers 200 (an index or a warm-up answers 202/503
// first) and returns the body.
async function getReady(base, p) {
  let last = '';
  for (let n = 0; n < 150; n++) {
    const r = await fetch(base + p);
    last = r.status + ' ' + (await r.text());
    if (r.status === 200) return last.slice(4);
    await delay(200);
  }
  throw new Error(p + ' never answered 200: ' + last.slice(0, 300));
}

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.stack || e)); }
}

// The node page's "Paths Through This Node" (full page or side pane).
async function assertNodePaths(page, label) {
  await page.waitForFunction(b => {
    const el = document.getElementById('fullPathsContent') || document.getElementById('pathsContent');
    return el && el.innerText.includes(b);
  }, NAME_B, { timeout: 20000 });
  const paths = await page.evaluate(() => (document.getElementById('fullPathsContent') || document.getElementById('pathsContent')).innerText);
  assert(paths.includes(NAME_A + ' → 1c → ' + NAME_B), label + ' paths: ' + paths);
  assertClean(label + ' page', await page.content());
  assertClean(label + ' text', await page.evaluate(() => document.body.innerText));
}

async function main() {
  const serverBin = requiredFile('CORESCOPE_SERVER_BIN');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-1023-m3-'));
  const srv = await startServer(serverBin, dir);
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined });
  console.log('#1023 M3 hidden aggregates E2E on ' + srv.base);
  try {
    await step('API: aggregate endpoints and node sections do not name the hidden node', async () => {
      const paths = await getReady(srv.base, '/api/nodes/' + VIS_A + '/paths');
      const route = (JSON.parse(paths).paths || []).find(p => p.hops.length === 3 && p.hops[1].prefix === '1c');
      assert(route, 'no route through 1c: ' + paths);
      assert.equal(route.hops[1].name, '1c');
      assert.equal(route.hops[2].name, NAME_B);
      assertClean('node paths', paths);
      for (const p of ['/api/nodes/' + VIS_B + '/neighbors', '/api/analytics/topology',
        '/api/analytics/neighbor-graph?min_count=1&min_score=0', '/api/analytics/distance',
        '/api/analytics/hash-sizes', '/api/analytics/hash-collisions', '/api/analytics/hop-depth',
        '/api/nodes/clock-skew']) {
        assertClean(p, await getReady(srv.base, p));
      }
      for (const p of ['/clock-skew', '/battery']) {
        const r = await fetch(srv.base + '/api/nodes/' + HIDDEN + p);
        assert.equal(r.status, 404, 'hidden node ' + p);
        assertClean('hidden node ' + p, await r.text());
      }
    });

    await step('Node page (desktop): the path shows the hidden hop as its prefix', async () => {
      const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
      const errors = [];
      page.on('pageerror', e => errors.push(String(e)));
      await page.goto(srv.base + '/#/nodes/' + VIS_A);
      await assertNodePaths(page, 'Node page');
      if (SHOTS) await page.screenshot({ path: path.join(SHOTS, '1023-m3-node-desktop.png'), fullPage: true });
      assert.deepEqual(errors, []);
      await page.close();
    });

    await step('Node page (phone, real taps): the same', async () => {
      const ctx = await browser.newContext({ viewport: { width: 375, height: 560 }, hasTouch: true, isMobile: true });
      const page = await ctx.newPage();
      const errors = [];
      page.on('pageerror', e => errors.push(String(e)));
      await page.goto(srv.base + '/#/home');
      const gotIt = page.getByRole('button', { name: 'Got it' });
      const more = page.locator('[data-bottom-nav-tab="more"]');
      await more.waitFor({ state: 'visible', timeout: 20000 });
      if (await gotIt.isVisible().catch(() => false)) await gotIt.tap();
      await more.tap();
      const nodes = page.locator('[data-bottom-nav-more-route="nodes"]');
      await nodes.waitFor({ state: 'visible', timeout: 20000 });
      await nodes.tap();
      const search = page.locator('#nodeSearch');
      await search.waitFor({ state: 'visible', timeout: 20000 });
      if (await gotIt.isVisible().catch(() => false)) await gotIt.tap();
      await search.tap();
      await search.fill(NAME_A);
      const row = page.locator('#nodesTable tbody tr[data-key="' + VIS_A + '"]');
      await row.waitFor({ state: 'visible', timeout: 20000 });
      await row.tap();
      await assertNodePaths(page, 'Node page (phone)');
      if (SHOTS) {
        await delay(800); // the More sheet's fade
        await page.evaluate(() => (document.getElementById('fullPathsContent') || document.getElementById('pathsContent')).scrollIntoView({ block: 'center' }));
        await page.screenshot({ path: path.join(SHOTS, '1023-m3-node-phone.png') });
      }
      assert.deepEqual(errors, []);
      await ctx.close();
    });

    await step('Analytics (desktop): the aggregate tabs do not name the hidden node', async () => {
      const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
      const errors = [];
      page.on('pageerror', e => errors.push(String(e)));
      await page.goto(srv.base + '/#/analytics?tab=topology');
      await page.waitForFunction(() => document.body.innerText.includes('Repeater Pair Heatmap'), null, { timeout: 30000 });
      assertClean('Analytics topology', await page.content());
      if (SHOTS) await page.screenshot({ path: path.join(SHOTS, '1023-m3-analytics-topology.png') });
      for (const t of ['neighbor-graph', 'distance', 'hashsizes', 'collisions', 'clock-health']) {
        const btn = page.locator('[data-tab="' + t + '"]').first();
        await btn.click();
        await page.waitForFunction(tab => location.hash.includes('tab=' + tab), t, { timeout: 10000 });
        await delay(2500); // let the tab fetch and draw
        assertClean('Analytics ' + t, await page.content());
        if (SHOTS) await page.screenshot({ path: path.join(SHOTS, '1023-m3-analytics-' + t + '.png') });
      }
      assert.deepEqual(errors, []);
      await page.close();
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
