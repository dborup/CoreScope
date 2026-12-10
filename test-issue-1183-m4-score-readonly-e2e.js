/**
 * #1183 M4 — the cold-start race on #/observers (plan §4.4). On its
 * own Go server through the #1055 harness (tests/e2e-1055-live.js): a
 * migrated copy of the fixture seeded with
 * test-fixtures/seed-1183-observer-score.sql, and a config.json whose
 * observerScore and observer thresholds differ from the built-ins.
 * /api/observers/clock-skew is stubbed with page.route (the fixture cannot
 * calibrate clocks), as in the M2 suite.
 *
 * Operator block: Reporting 40, Position 10, Packets 20, Clock 20,
 * Neighbour reports 10; packets lag after 90 min, neighbour reports stop
 * after 36 h, Offline capped at 10 %; Online up to 90 min, Stale up to
 * 48 h. Hand-calculated scores under it (the seed header has the built-in
 * ones):
 *   PERFECT 100 · STALE 70 (Stale −20, no position −10) · LAG 60 (packets
 *   lag 120 > 90 min −10, naive + 4000 s offset −20, neighbour reports 60
 *   > 36 h −10) · NEVER 60 (no position −10, never a packet −20, 400 s
 *   offset −10) · OFFLINE 10 (Offline −40, capped) · QUIET 100 (30 < 36 h).
 * Under the built-ins STALE is 65, NEVER 50 and OFFLINE 30.
 *
 *   1. The race: a cold #/observers with /api/config/client held until
 *      the list's own requests (/api/observers, its clock-skew and metrics
 *      summary) have answered, and the list has had 3 s to paint, still
 *      shows the operator's scores, not the built-ins (red before the fix:
 *      loadObservers did not wait for window.MeshConfigReady, and nothing
 *      rescored the list until the 30 s refresh). A fixed delay does not
 *      reproduce it: a cold page load takes longer than the delay.
 *
 * Env: CORESCOPE_SERVER_BIN, CORESCOPE_MIGRATE_BIN (built binaries),
 * optional E2E_FIXTURE_DB, E2E_PORT_BASE, CHROMIUM_PATH.
 *   node test-issue-1183-m4-score-readonly-e2e.js
 */
'use strict';

const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { chromium } = require('playwright');
const { requiredFile, stop, startServer, delay } = require('./tests/e2e-1055-live');

const PERFECT = '1183d10000000000000000000000000000000000000000000000000000000001';
const STALE = '1183d20000000000000000000000000000000000000000000000000000000002';
const LAG = '1183d30000000000000000000000000000000000000000000000000000000003';
const NEVER = '1183d40000000000000000000000000000000000000000000000000000000004';
const OFFLINE = '1183d50000000000000000000000000000000000000000000000000000000005';
const QUIET = '1183d60000000000000000000000000000000000000000000000000000000006';
const SEED = 'test-fixtures/seed-1183-observer-score.sql';
const SKEW = [
  { observerID: LAG, offsetSec: 4000, samples: 6 },
  { observerID: NEVER, offsetSec: 400, samples: 3 },
];
const OPERATOR = {
  observerScore: {
    weights: { reporting: 40, position: 10, packets: 20, clock: 20, neighbors: 10 },
    packetGapMinutes: 90, neighborsStaleHours: 36, offlineCap: 10,
  },
  healthThresholds: { observerOnlineMinutes: 90, observerStaleMinutes: 2880 },
};
const WANT = { [PERFECT]: 100, [STALE]: 70, [LAG]: 60, [NEVER]: 60, [OFFLINE]: 10, [QUIET]: 100 };

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✅ ' + name); }
  catch (e) { failed++; console.error('  ❌ ' + name + ': ' + (e && e.stack || e)); }
}

// A held /api/config/client: the real answer, sent on hold.release().
function holdConfig(context) {
  let release;
  const gate = new Promise(r => { release = r; });
  return context.route('**/api/config/client', async route => {
    const resp = await route.fetch();
    await gate;
    await route.fulfill({ response: resp });
  }).then(() => ({ release }));
}

async function newPage(browser, theme, viewport, touch) {
  const context = await browser.newContext({ viewport, hasTouch: !!touch, isMobile: !!touch, serviceWorkers: 'block' });
  await context.addInitScript((t) => {
    if (sessionStorage.getItem('e2e1183m4')) return;
    sessionStorage.setItem('e2e1183m4', '1');
    localStorage.setItem('meshcore-theme', t);
    ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh']
      .forEach(k => localStorage.setItem('meshcore-gesture-hints-' + k, 'seen'));
  }, theme);
  await context.route('**/api/observers/clock-skew*', r => r.fulfill({ contentType: 'application/json', body: JSON.stringify(SKEW) }));
  const page = await context.newPage();
  page._errors = [];
  page.on('pageerror', e => page._errors.push(String(e)));
  return page;
}

async function scores(page) {
  return page.$$eval('#obsTable tbody tr[data-observer-id]', trs => Object.fromEntries(trs.map(tr =>
    [tr.getAttribute('data-observer-id'), Number(tr.querySelector('[data-testid="obs-cell-score"]').getAttribute('data-value'))])));
}

async function main() {
  const serverBin = requiredFile('CORESCOPE_SERVER_BIN');
  requiredFile('CORESCOPE_MIGRATE_BIN');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-1183-m4-'));
  const srv = await startServer(serverBin, dir, {}, SEED, OPERATOR);
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
  console.log('\n=== #1183 M4 observer score, against ' + srv.base + ' ===\n');
  try {
    await step('the server sends the operator block (the test premise)', async () => {
      const cfg = await (await fetch(srv.base + '/api/config/client')).json();
      assert.deepEqual(cfg.observerScore, OPERATOR.observerScore);
      assert.equal(cfg.healthThresholds.observerOnlineMs, 90 * 60000);
      assert.equal(cfg.healthThresholds.observerStaleMs, 2880 * 60000);
    });

    await step('race: a cold #/observers whose /api/config/client lands after the list\u2019s requests shows the operator\u2019s scores', async () => {
      const page = await newPage(browser, 'light', { width: 1280, height: 800 });
      const hold = await holdConfig(page.context());
      const LIST = ['/api/observers', '/api/observers/clock-skew', '/api/observers/metrics/summary'];
      const answered = new Set();
      const listDone = new Promise(resolve => page.on('requestfinished', r => {
        const p = new URL(r.url()).pathname;
        if (LIST.includes(p)) answered.add(p);
        if (answered.size === LIST.length) resolve();
      }));
      await page.goto(srv.base + '/#/observers');
      await listDone;
      // Before the fix the list paints here, with the built-ins; after it,
      // it waits for the config, so this times out and the config goes.
      const paintedEarly = await page.waitForFunction(() => document.querySelectorAll('#obsTable tbody [data-testid="obs-cell-score"]').length > 0, null, { timeout: 3000 })
        .then(() => true, () => false);
      assert.equal(await page.evaluate(() => window.OBSERVER_SCORE_CONFIG), undefined, 'the config was not held');
      hold.release();
      await page.waitForFunction(() => window.OBSERVER_SCORE_CONFIG != null, null, { timeout: 10000 });
      await page.waitForFunction(() => document.querySelectorAll('#obsTable tbody [data-testid="obs-cell-score"]').length > 0, null, { timeout: 10000 });
      await delay(500); // any repaint the config would cause has had its chance
      const got = await scores(page);
      for (const id of Object.keys(WANT)) assert.equal(got[id], WANT[id], id.slice(0, 6) + ' scored ' + got[id] + ', want ' + WANT[id] + ' (painted before the config: ' + paintedEarly + '; all: ' + JSON.stringify(got) + ')');
      assert.deepEqual(page._errors, [], 'page errors');
      await page.context().close();
    });
  } finally {
    await browser.close();
    await stop(srv.child);
    fs.rmSync(dir, { recursive: true, force: true });
  }
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  if (failed) process.exit(1);
}

main().catch(e => { console.error(e); process.exit(1); });
