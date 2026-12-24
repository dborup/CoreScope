#!/usr/bin/env node
/**
 * E2E (#1525): the Propagation tab's status line when links are over the
 * server's rules.maxKm (700 km), against a real Go server.
 *
 * A link whose ends are now more than rules.maxKm apart (a node moved, #1456)
 * stays listed and drawn but is never the longest link. The status line must
 * say what it leaves out, with the limit the server sends.
 *
 * One server on a migrated copy of the CI fixture (E2E_FIXTURE_DB or
 * test-fixtures/e2e-fixture.db), seeded with
 * test-fixtures/seed-1111-long-hops.sql. The suite then moves nodes in the
 * database, as the ingestor does after a new advert, and adds one packet so
 * the server's propagation index takes the new positions:
 *   1. mixed: the East nodes move 10° north. Their links to West (opening A)
 *      are now over 700 km and listed first by distance; the status line
 *      reads "longest link within 700 km: N km", N the server's longestLink.
 *   2. all over: Blekinge, Harbour and Persist City move too. Every link is
 *      over 700 km, still listed; longestLink is null and the status line
 *      reads "no long links within 700 km in this window".
 * Each at 1280x800 and 375x560 touch, light and dark: the status line is
 * inside the viewport, not cut (no overflow), at most one line at 1280 and
 * two at 375, no sideways page scroll, no console errors.
 *
 * Usage:
 *   (cd cmd/server && go build -o ../../corescope-server .)
 *   (cd cmd/migrate && go build -o ../../corescope-migrate .)
 *   CORESCOPE_SERVER_BIN=./corescope-server CORESCOPE_MIGRATE_BIN=./corescope-migrate \
 *     node test-1525-propagation-over-limit-e2e.js
 *   E2E_SHOTS=/some/dir also writes screenshots.
 */
'use strict';

const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { chromium } = require('playwright');
require('./tests/e2e-offsite-stub').installOffsiteStub(); // map tiles never come from the internet (#1575)
const { requiredFile, stop, startServer } = require('./tests/e2e-1055-live');

const SHOTS = process.env.E2E_SHOTS || '';
const SEED = 'test-fixtures/seed-1111-long-hops.sql';
const VIEWPORTS = [
  { name: '1280x800', viewport: { width: 1280, height: 800 }, touch: false, maxLines: 1 },
  { name: '375x560', viewport: { width: 375, height: 560 }, touch: true, maxLines: 2 },
];

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✅ ' + name); }
  catch (e) { failed++; console.error('  ❌ ' + name + ': ' + (e && e.stack || e)); }
}
const delay = (ms) => new Promise((r) => setTimeout(r, ms));

// sql runs statements on the server's database file, standing in for the
// ingestor (the server opens it read-only).
function sql(db, text) {
  execFileSync('sqlite3', ['-cmd', '.timeout 5000', db], { input: text, stdio: ['pipe', 'pipe', 'pipe'] });
}

// move puts the seed nodes whose names start with one of prefixes 10° north.
function move(db, prefixes) {
  const where = prefixes.map((p) => "name LIKE 'E2E 1111 " + p + "%'").join(' OR ');
  sql(db, 'UPDATE nodes SET lat = lat + 10 WHERE ' + where + ';');
}

// packet adds one short-pair packet (Persist South - Near South) heard now.
// The server reads the nodes again at most every 30 s (nodeCacheTTL), and the
// propagation index takes new positions when it ingests: waitFor sends one
// every 3 s until the answer shows the move.
let packetN = 0;
function packet(db) {
  packetN++;
  const hash = 'e2e1525' + String(packetN).padStart(9, '0');
  sql(db, [
    "INSERT INTO transmissions (raw_hex, hash, first_seen, route_type, payload_type) VALUES " +
      "('1542f230f2321525" + String(packetN).padStart(4, '0') + "', '" + hash + "', strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), 1, 5);",
    "INSERT INTO observations (transmission_id, observer_idx, snr, rssi, path_json, timestamp) " +
      "SELECT id, NULL, 4.0, -95.0, '[\"F230\",\"F232\"]', CAST(strftime('%s', 'now') AS INTEGER) FROM transmissions WHERE hash = '" + hash + "';",
  ].join('\n'));
}

async function propagation(base) {
  return (await fetch(base + '/api/analytics/propagation?hours=168&sort=km')).json();
}

// waitFor polls the API until ok(answer) holds.
async function waitFor(base, db, ok, what) {
  let last;
  for (let n = 0; n < 450; n++) {
    if (n % 15 === 0) packet(db);
    last = await propagation(base);
    if (ok(last)) return last;
    await delay(200);
  }
  throw new Error('timed out waiting for ' + what + ': ' + JSON.stringify({ longestLink: last && last.longestLink, top: (last && last.topEdges || []).map((e) => e.km) }));
}

async function main() {
  const serverBin = requiredFile('CORESCOPE_SERVER_BIN');
  requiredFile('CORESCOPE_MIGRATE_BIN');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-1525-'));
  const dir = path.join(tmp, 'a');
  const srv = await startServer(serverBin, dir, undefined, SEED, { retention: { packetDays: 30 } });
  const db = path.join(dir, 'fixture.db');
  const browser = await chromium.launch();
  try {
    for (let n = 0; ; n++) {
      const h = (await (await fetch(srv.base + '/api/analytics/propagation?hours=1')).json()).history;
      if (!h.loading) break;
      assert(n < 300, 'the history walk did not end: ' + JSON.stringify(h));
      await delay(100);
    }
    const before = await propagation(srv.base);
    assert.equal(before.rules.maxKm, 700);
    assert.ok(before.longestLink && before.longestLink.km <= 700, 'before any move: ' + JSON.stringify(before.longestLink));
    assert.ok(before.topEdges.every((e) => e.km <= 700), 'before any move, every link within the limit');

    async function check(label, want, minRows) {
      for (const vp of VIEWPORTS) {
        for (const theme of ['light', 'dark']) {
          await step(label + ' ' + vp.name + ' ' + theme, async () => {
            const ctx = await browser.newContext({ viewport: vp.viewport, hasTouch: vp.touch, isMobile: vp.touch, serviceWorkers: 'block' });
            await ctx.addInitScript((t) => {
              try {
                localStorage.setItem('meshcore-theme', t);
                localStorage.setItem('meshcore-user-level', 'experienced');
                ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh'].forEach((k) => localStorage.setItem('meshcore-gesture-hints-' + k, 'seen'));
              } catch (_) {}
            }, theme);
            const page = await ctx.newPage();
            const errors = [];
            page.on('pageerror', (e) => errors.push(String(e)));
            page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
            try {
              await page.goto(srv.base + '/#/analytics?tab=propagation&pwin=7d&sort=km', { waitUntil: 'domcontentloaded' });
              await page.waitForFunction((w) => {
                const s = document.querySelector('.prop-an-status');
                return s && s.textContent === w;
              }, want, { timeout: 20000 }).catch(async () => {
                throw new Error('status ' + JSON.stringify(await page.textContent('.prop-an-status').catch(() => null)) + ', want ' + JSON.stringify(want));
              });
              const geo = await page.evaluate(() => {
                const s = document.querySelector('.prop-an-status');
                const r = s.getBoundingClientRect(), cs = getComputedStyle(s);
                const lh = parseFloat(cs.lineHeight) || parseFloat(cs.fontSize) * 1.2;
                return { left: r.left, right: r.right, height: r.height, lh, sw: s.scrollWidth, cw: s.clientWidth,
                  overflow: cs.overflow + '/' + cs.textOverflow + '/' + cs.whiteSpace,
                  pageSw: document.documentElement.scrollWidth, vw: window.innerWidth };
              });
              assert.ok(geo.left >= 0 && geo.right <= geo.vw, 'status inside the viewport: ' + JSON.stringify(geo));
              assert.ok(geo.sw <= geo.cw, 'status not cut: ' + JSON.stringify(geo));
              const lines = Math.round(geo.height / geo.lh);
              assert.ok(lines >= 1 && lines <= vp.maxLines, lines + ' lines, at most ' + vp.maxLines + ': ' + JSON.stringify(geo));
              assert.ok(geo.pageSw <= geo.vw, 'no sideways scroll: ' + JSON.stringify(geo));
              // The rows the status line leaves out are still listed.
              const kms = await page.$$eval('.prop-an-row .prop-an-row-meta .prop-an-meta:first-child',
                (els) => els.map((e) => parseFloat(e.textContent)));
              const over = kms.filter((k) => k > 700).length;
              assert.ok(minRows > 0 && over >= Math.min(minRows, 1), 'links over 700 km are listed: ' + JSON.stringify(kms));
              assert.ok(kms[0] > 700, 'the list, longest first, starts with a link over 700 km: ' + JSON.stringify(kms));
              if (SHOTS) await page.evaluate(() => document.querySelector('.prop-an-status').scrollIntoView({ block: 'center' }));
              if (SHOTS) await page.screenshot({ path: path.join(SHOTS, '1525-' + label.replace(/\W+/g, '-') + '-' + vp.name + '-' + theme + '.png') });
              assert.deepEqual(errors, []);
            } finally {
              await ctx.close();
            }
          });
        }
      }
    }

    // 1. Mixed: the West-East links are over the limit.
    move(db, ['East']);
    const mixed = await waitFor(srv.base, db, (a) => a.topEdges.some((e) => e.km > 700), 'a link over 700 km');
    await step('mixed API: over-limit links listed first, longest link within 700 km', async () => {
      assert.ok(mixed.topEdges[0].km > 700, 'sort=km lists the over-limit link first: ' + mixed.topEdges[0].km);
      assert.ok(mixed.longestLink && mixed.longestLink.km <= 700 && mixed.longestLink.km > 0, JSON.stringify(mixed.longestLink));
      assert.equal(mixed.openings.length, 2);
    });
    await check('mixed', '2 openings in the last 7 days · longest link within 700 km: ' + Math.round(mixed.longestLink.km) + ' km',
      mixed.topEdges.filter((e) => e.km > 700).length);

    // 2. Every link over the limit.
    move(db, ['Blekinge', 'Harbour', 'Persist City']);
    const all = await waitFor(srv.base, db, (a) => a.longestLink === null, 'longestLink null');
    await step('all-over API: every link listed and over 700 km, no longest link', async () => {
      const rows = [].concat(all.topEdges, all.suspectEdges, all.persistentEdges);
      assert.ok(rows.length > 0 && rows.every((e) => e.km > 700), JSON.stringify(rows.map((e) => e.km)));
      assert.equal(all.openings.length, 2);
    });
    await check('all over', '2 openings in the last 7 days · no long links within 700 km in this window', all.topEdges.length);
  } finally {
    await browser.close();
    await stop(srv.child);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  if (failed) process.exit(1);
}

main().catch((e) => { console.error(e); process.exit(1); });
