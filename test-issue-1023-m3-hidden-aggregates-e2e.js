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
 *      Positive control per tab: the tab's own request is answered and
 *      names a seeded visible node, and the tab has drawn it (no loading
 *      state) before the page is checked.
 *   5. Tools, desktop deep links and phone 375x560 real taps (More → Tools
 *      → card): Suspicious GPS Positions, Observer Neighbors and Ping
 *      Scores show the seeded visible control (B flagged next to the
 *      hidden node; A as a reported neighbour and as a relay) and never
 *      the hidden node. For GPS sanity the hidden node and B share two far
 *      neighbours (seeded neighbor_edges); obs 1 reports A and the hidden
 *      node as direct neighbours; one seeded packet is a ping.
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
require('./tests/e2e-offsite-stub').installOffsiteStub(); // map tiles never come from the internet (#1575)
const { requiredFile, freePort, stop, delay } = require('./tests/e2e-1055-live');

const ROOT = __dirname;
const SHOTS = process.env.SCREENSHOT_DIR || '';
// 1-byte prefixes 1c, 1d and 1e match no other node of the fixture or the
// CI seeds.
const HIDDEN = '1c1023c300000000000000000000000000000000000000000000000000000003';
const VIS_A = '1d1023d400000000000000000000000000000000000000000000000000000004';
const VIS_B = '1e1023e500000000000000000000000000000000000000000000000000000005';
// Two visible GPS anchors ~140 km north-west, the RF neighbours of both
// the hidden node and B (GPS sanity flags both).
const FAR_1 = '9e1023f600000000000000000000000000000000000000000000000000000006';
const FAR_2 = '9f1023f700000000000000000000000000000000000000000000000000000007';
// A visible node that shares A's 1-byte prefix 1d: with both adverts heard
// the Hash Issues tab lists the collision (a positive control).
const COLLIDE = '1d2023c800000000000000000000000000000000000000000000000000000008';
const NAME_COLLIDE = 'E2E M3 Collide';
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

// A zero-hop flood ADVERT of pk (1-byte hashes), heard by obs 1.
function advertSQL(pk, name, lat, lon) {
  return `
INSERT INTO transmissions (raw_hex, hash, first_seen, route_type, payload_type, payload_version, decoded_json, from_pubkey)
  VALUES ('1100${pk.toUpperCase()}0011223344', lower(hex(randomblob(8))), strftime('%Y-%m-%dT%H:%M:%SZ','now'), 1, 4, 0,
          '{"type":"ADVERT","pubKey":"${pk}","name":"${name}","lat":${lat},"lon":${lon},"flags":{"type":2,"hasLocation":true,"hasName":true}}', '${pk}');
INSERT INTO observations (transmission_id, observer_idx, direction, snr, rssi, score, path_json, timestamp)
  VALUES (last_insert_rowid(), 1, 'rx', 7.0, -90, 0, '[]', CAST(strftime('%s','now') AS INTEGER));`;
}

const SEED = `
INSERT OR REPLACE INTO nodes (public_key, name, role, lat, lon, last_seen, first_seen, advert_count)
  VALUES ('${VIS_A}', '${NAME_A}', 'repeater', 56.3000, 10.3000, strftime('%Y-%m-%dT%H:%M:%SZ','now'), '2026-01-01T00:00:00Z', 4),
         ('${HIDDEN}', '${HIDDEN_NAME}', 'repeater', 56.3123, 10.3123, strftime('%Y-%m-%dT%H:%M:%SZ','now'), '2026-01-01T00:00:00Z', 4),
         ('${VIS_B}', '${NAME_B}', 'repeater', 56.3250, 10.3250, strftime('%Y-%m-%dT%H:%M:%SZ','now'), '2026-01-01T00:00:00Z', 4);
${[0, 1, 2, 3, 4, 5].map(i => packetSQL('e2e 1023 m3 ' + i, '00112233445566778899aabbccddee0' + i)).join('\n')}
INSERT OR REPLACE INTO nodes (public_key, name, role, lat, lon, last_seen, first_seen, advert_count)
  VALUES ('${FAR_1}', 'E2E M3 Far 1', 'repeater', 57.3000, 8.9000, strftime('%Y-%m-%dT%H:%M:%SZ','now'), '2026-01-01T00:00:00Z', 4),
         ('${FAR_2}', 'E2E M3 Far 2', 'repeater', 57.3200, 8.9300, strftime('%Y-%m-%dT%H:%M:%SZ','now'), '2026-01-01T00:00:00Z', 4);
INSERT OR REPLACE INTO nodes (public_key, name, role, lat, lon, last_seen, first_seen, advert_count)
  VALUES ('${COLLIDE}', '${NAME_COLLIDE}', 'repeater', 56.2800, 10.2800, strftime('%Y-%m-%dT%H:%M:%SZ','now'), '2026-01-01T00:00:00Z', 4);
${advertSQL(VIS_A, NAME_A, 56.3, 10.3)}
${advertSQL(COLLIDE, NAME_COLLIDE, 56.28, 10.28)}
INSERT OR REPLACE INTO neighbor_edges (node_a, node_b, count, last_seen)
  VALUES ('${HIDDEN}', '${FAR_1}', 9, strftime('%Y-%m-%dT%H:%M:%SZ','now')), ('${HIDDEN}', '${FAR_2}', 8, strftime('%Y-%m-%dT%H:%M:%SZ','now')),
         ('${VIS_B}', '${FAR_1}', 9, strftime('%Y-%m-%dT%H:%M:%SZ','now')), ('${VIS_B}', '${FAR_2}', 8, strftime('%Y-%m-%dT%H:%M:%SZ','now'));
INSERT OR REPLACE INTO observer_neighbors (observer_id, neighbor_pubkey, scopes, status, reported_at)
  SELECT id, '${HIDDEN}', NULL, 'active', strftime('%Y-%m-%dT%H:%M:%SZ','now') FROM observers WHERE rowid = 1
  UNION ALL SELECT id, '${VIS_A}', NULL, 'active', strftime('%Y-%m-%dT%H:%M:%SZ','now') FROM observers WHERE rowid = 1;
INSERT INTO ping_triggers (tx_id, hash, channel_hash, sender, first_seen)
  SELECT id, hash, '#test', 'E2E Pinger', first_seen FROM transmissions WHERE raw_hex LIKE '15031d1c1e11aabb%' ORDER BY id LIMIT 1;`;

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

// The tabs clicked after Topology and the request each draws from.
const TAB_APIS = [['neighbor-graph', '/api/analytics/neighbor-graph'], ['distance', '/api/analytics/distance'],
  ['hashsizes', '/api/analytics/hash-sizes'], ['collisions', '/api/analytics/hash-collisions'], ['clock-health', '/api/nodes/clock-skew']];
// The tabs whose answer carries a seeded visible node (topology is checked
// by its deep link). The fixture's observers are in California and the
// seed in Denmark, so the neighbour graph and distance drop the seeded
// edges as geo-far, and the seeded adverts carry no clock: those tabs are
// checked on the fixture's own nodes being drawn.
const SEEDED_TABS = new Set(['hashsizes', 'collisions']);
// Node names in an answer (any "name"/"nodeName"/...Name string field).
function nodeNames(v, out = new Set()) {
  if (Array.isArray(v)) v.forEach(x => nodeNames(x, out));
  else if (v && typeof v === 'object') {
    for (const [k, x] of Object.entries(v)) {
      if (typeof x === 'string' && /name$/i.test(k) && x.trim().length >= 4) out.add(x.trim());
      else nodeNames(x, out);
    }
  }
  return [...out];
}
// A seeded visible node in a response: key, the 1-byte hop (1d/1e) as a
// JSON string, or its name.
const SEEN_VISIBLE = [VIS_A, VIS_B, COLLIDE, NAME_A, NAME_B, NAME_COLLIDE, '"1d"', '"1e"'];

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

// Dismisses every visible gesture hint by a real tap, one at a time. Two
// hints can be shown at once, so a plain "Got it" role locator would match
// both (Playwright strict mode); each tap waits for that hint to go.
async function dismissHints(page) {
  const visible = page.locator('button.gesture-hint-dismiss:visible');
  for (let i = 0; i < 5; i++) {
    const n = await visible.count();
    if (!n) return;
    await visible.first().tap();
    await page.waitForFunction(
      want => [...document.querySelectorAll('button.gesture-hint-dismiss')].filter(b => b.getClientRects().length).length < want,
      n, { timeout: 5000 }).catch(() => {});
  }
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
      // Tools: each names its seeded visible control and not the hidden node.
      for (const [p, control] of [['/api/analytics/gps-sanity', VIS_B], ['/api/observers/neighbors', VIS_A], ['/api/ping-scores', VIS_A]]) {
        const body = await getReady(srv.base, p);
        assert(body.includes(control), p + ' lost its visible control: ' + body.slice(0, 400));
        assertClean(p, body);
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
      const more = page.locator('[data-bottom-nav-tab="more"]');
      await more.waitFor({ state: 'visible', timeout: 20000 });
      await dismissHints(page);
      await more.tap();
      const nodes = page.locator('[data-bottom-nav-more-route="nodes"]');
      await nodes.waitFor({ state: 'visible', timeout: 20000 });
      await nodes.tap();
      const search = page.locator('#nodeSearch');
      await search.waitFor({ state: 'visible', timeout: 20000 });
      await dismissHints(page);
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
      // Every analytics response the page gets, by API path.
      const responses = new Map();
      page.on('response', r => {
        if (r.status() !== 200) return;
        for (const [, api] of TAB_APIS) if (r.url().includes(api) && !responses.has(api)) responses.set(api, r);
      });
      await page.goto(srv.base + '/#/analytics?tab=topology');
      await page.waitForFunction(() => document.body.innerText.includes('Repeater Pair Heatmap'), null, { timeout: 30000 });
      assertClean('Analytics topology', await page.content());
      if (SHOTS) await page.screenshot({ path: path.join(SHOTS, '1023-m3-analytics-topology.png') });
      for (const [t, api] of TAB_APIS) {
        const btn = page.locator('[data-tab="' + t + '"]').first();
        // Positive control: the tab's own request, answered with data that
        // names a seeded visible node, and the tab drawn from it. (A tab
        // whose data was loaded with the page's first request is answered
        // from the client cache: its response is then that first one.)
        const resp = responses.get(api) || page.waitForResponse(r => r.url().includes(api) && r.status() === 200, { timeout: 30000 });
        await btn.click();
        await page.waitForFunction(tab => location.hash.includes('tab=' + tab), t, { timeout: 10000 });
        const body = await (await resp).text();
        assertClean('Analytics ' + t + ' ' + api, body);
        if (SEEDED_TABS.has(t)) {
          assert(SEEN_VISIBLE.some(v => body.includes(v)), 'Analytics ' + t + ': ' + api + ' names no seeded visible node: ' + body.slice(0, 300));
        }
        // The tab has drawn its answer: a node name from it is in the tab.
        // The neighbour graph draws its nodes on a canvas: there, its stats
        // row counting more than zero nodes is the drawn answer.
        const names = nodeNames(JSON.parse(body));
        assert(names.length, 'Analytics ' + t + ': ' + api + ' names no node at all: ' + body.slice(0, 300));
        if (t === 'neighbor-graph') {
          // Its Min Score slider starts at 0.70, which no fixture edge
          // reaches: set it to 0, as a user would, so the graph draws.
          const slider = page.locator('#ngMinScore');
          await slider.waitFor({ state: 'visible', timeout: 30000 });
          await slider.fill('0');
        }
        await page.waitForFunction(([tab, ns]) => {
          const el = document.getElementById('analyticsContent');
          if (!el) return false;
          if (tab === 'neighbor-graph') {
            const v = document.querySelector('#ngStats .stat-value');
            return !!document.getElementById('ngCanvas') && v && Number(v.textContent) > 0;
          }
          return ns.some(n => el.textContent.includes(n));
        }, [t, names], { timeout: 30000 }).catch(e => { throw new Error('Analytics ' + t + ' never drew its answer: ' + e.message); });
        await delay(500); // the frame after the data
        assertClean('Analytics ' + t, await page.content());
        if (SHOTS) await page.screenshot({ path: path.join(SHOTS, '1023-m3-analytics-' + t + '.png') });
      }
      assert.deepEqual(errors, []);
      await page.close();
    });

    // Tools pages: [card href, the visible control the page must show].
    const TOOLS = [['#/tools/gps-sanity', [VIS_B, NAME_B]], ['#/tools/observer-neighbors', [VIS_A, NAME_A]], ['#/ping-scores', [VIS_A, NAME_A]]];
    async function assertTool(page, label, control) {
      await page.waitForFunction(c => c.some(v => document.documentElement.innerHTML.includes(v)), control, { timeout: 30000 });
      await delay(500);
      assertClean(label + ' page', await page.content());
      assertClean(label + ' text', await page.evaluate(() => document.body.innerText));
    }

    await step('Tools (desktop): GPS sanity, Observer Neighbors and Ping Scores do not name the hidden node', async () => {
      const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
      const errors = [];
      page.on('pageerror', e => errors.push(String(e)));
      for (const [href, control] of TOOLS) {
        await page.goto(srv.base + '/' + href);
        await assertTool(page, href, control);
        if (SHOTS) await page.screenshot({ path: path.join(SHOTS, '1023-m3-tool-' + href.replace(/\W+/g, '-') + '.png') });
      }
      assert.deepEqual(errors, []);
      await page.close();
    });

    await step('Tools (phone, real taps): the same', async () => {
      const ctx = await browser.newContext({ viewport: { width: 375, height: 560 }, hasTouch: true, isMobile: true });
      const page = await ctx.newPage();
      const errors = [];
      page.on('pageerror', e => errors.push(String(e)));
      for (const [href, control] of TOOLS) {
        await page.goto(srv.base + '/#/home'); // cold start for each tool
        const more = page.locator('[data-bottom-nav-tab="more"]');
        await more.waitFor({ state: 'visible', timeout: 20000 });
        await dismissHints(page);
        await more.tap();
        const tools = page.locator('[data-bottom-nav-more-route="tools"]');
        await tools.waitFor({ state: 'visible', timeout: 20000 });
        await tools.tap();
        const card = page.locator('a.tools-card[href="' + href + '"]');
        await card.waitFor({ state: 'visible', timeout: 20000 });
        await dismissHints(page);
        await card.scrollIntoViewIfNeeded();
        await card.tap();
        await page.waitForFunction(h => location.hash.startsWith(h), href, { timeout: 10000 });
        await assertTool(page, href + ' (phone)', control);
        if (SHOTS) await page.screenshot({ path: path.join(SHOTS, '1023-m3-tool-phone-' + href.replace(/\W+/g, '-') + '.png') });
      }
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
