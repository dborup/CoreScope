#!/usr/bin/env node
/**
 * E2E (#2064): Analytics › Requests › Asked the most, the Probable node
 * column, on a real Go server of its own.
 *
 * The server (CORESCOPE_SERVER_BIN) runs on a migrated copy of
 * test-fixtures/e2e-fixture.db (or E2E_FIXTURE_DB), prepared by CI or not,
 * with every packet deleted and then seeded with
 * test-fixtures/seed-2064-probable-receiver.sql, with E2E Probable Echo on
 * nodeBlacklist. The server builds the neighbour graph and the request
 * counters itself; nothing is mocked. Nothing leaves the machine.
 *
 * Asserts, at 1280x800 (mouse, light) and 375x560 (touch, dark), from a
 * cold start by real taps:
 *   1. row 88: "probably E2E Probable Alpha, E2E Probable Bravo or E2E
 *      Probable Charlie · 60 of 160 (38%)", in its own column after the
 *      counted ones, the lead word muted, each name a link; 70 requests
 *      through a hop next to the blocked node count as nothing (dropping
 *      the blocked node from the set would name Alpha alone with 100,
 *      keeping it would name it with Alpha for 70);
 *   2. rows 8a (15 requests, below 20) and 8b (25 of about 300, below 10%): "—";
 *   3. the intro says in text that most requests cannot be tied to a node
 *      and explains the column (no tooltip needed), the blocked node's
 *      name and key are nowhere on the page or in the answer;
 *   4. Who asks the most, Asks most: "88 · 160 requests to the prefix of …";
 *   5. no sideways scroll, the cell inside the viewport;
 *   6. the node page and /api/nodes/{pk}/requests carry no guess.
 *
 * Mutants this suite must catch (see the PR): the floor removed, and a set
 * with a blocked key named by its visible part.
 *
 * Usage:
 *   (cd cmd/server && go build -o ../../corescope-server .)
 *   (cd cmd/migrate && go build -o ../../corescope-migrate .)
 *   CORESCOPE_SERVER_BIN=./corescope-server CORESCOPE_MIGRATE_BIN=./corescope-migrate \
 *     node test-2064-probable-receiver-e2e.js
 * Optional: E2E_PORT_BASE (default 17964) is the first port tried;
 * E2E_FIXTURE_DB the fixture to copy; SCREENSHOT_DIR writes screenshots.
 */
'use strict';

const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const { chromium } = require('playwright');
require('./tests/e2e-offsite-stub').installOffsiteStub();
if (!process.env.E2E_PORT_BASE) process.env.E2E_PORT_BASE = '17964';
const { requiredFile, freePort, stop, delay } = require('./tests/e2e-1055-live');
const { openFromNav } = require('./tests/e2e-nav');

const ROOT = __dirname;
const SHOTS = process.env.SCREENSHOT_DIR || '';
const ALPHA = '88e2064a00000000000000000000000000000000000000000000000000000001';
const ECHO = '88e2064e0000000000000000000000000000000000000000000000000000000e';
const GROUP = 'probably E2E Probable Alpha, E2E Probable Bravo or E2E Probable Charlie · 60 of 160 (38%)';
const flat = s => String(s || '').replace(/\s+/g, ' ').trim();

async function startServer(serverBin, dir) {
  fs.mkdirSync(dir, { recursive: true });
  const db = path.join(dir, 'fixture.db');
  fs.copyFileSync(process.env.E2E_FIXTURE_DB || path.join(ROOT, 'test-fixtures/e2e-fixture.db'), db);
  execFileSync(requiredFile('CORESCOPE_MIGRATE_BIN'), ['-db', db], { stdio: 'pipe' });
  // The suite's own packet state, whatever the fixture looks like: CI runs
  // prepare-e2e-fixture.sh on the file first, and its seeds add packets
  // (some with negative ids) that the server never loads, so it could not
  // prove the period counted. Nodes and observers stay; every packet goes,
  // and the seed adds the only ones this suite counts.
  const sql = (input) => execFileSync('sqlite3', ['-cmd', '.timeout 5000', db], { input, stdio: ['pipe', 'pipe', 'pipe'] });
  sql('DELETE FROM observations; DELETE FROM transmissions;');
  sql(fs.readFileSync(path.join(ROOT, 'test-fixtures/seed-2064-probable-receiver.sql')));
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ mqtt: { brokers: [] }, nodeBlacklist: [ECHO] }));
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
      if (r.ok) return { child, base, log: () => log };
    } catch (_) { /* not up yet */ }
    await delay(100);
  }
  throw new Error('server startup timed out: ' + log);
}

// The answer once the neighbour graph is built (the first build follows
// the load): row 88 has an entry, or 30 s have passed.
async function settledAnswer(base) {
  let last;
  for (let n = 0; n < 150; n++) {
    const r = await fetch(base + '/api/analytics/requests');
    last = await r.text();
    const row = (JSON.parse(last).receivers.rows || []).find(x => x.prefix === '88');
    if (row && row.probableReceiver) return { body: last, json: JSON.parse(last) };
    await delay(200);
  }
  return { body: last, json: JSON.parse(last) };
}

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.stack || e)); }
}

async function main() {
  const serverBin = requiredFile('CORESCOPE_SERVER_BIN');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-2064-'));
  const srv = await startServer(serverBin, dir);
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'] });
  console.log('#2064 probable receiver E2E on ' + srv.base);
  try {
    const { body, json } = await settledAnswer(srv.base);
    await step('API: one entry per row, the floor and the blocked twin', async () => {
      const rows = Object.fromEntries(json.receivers.rows.map(r => [r.prefix, r]));
      assert.equal(json.coverageHours, json.windowDays * 24, 'the seeded period is counted');
      assert.equal(rows['88'].requests, 160);
      assert.deepEqual(rows['88'].probableReceiver && rows['88'].probableReceiver.nodes.map(n => n.name),
        ['E2E Probable Alpha', 'E2E Probable Bravo', 'E2E Probable Charlie'], 'row 88: ' + JSON.stringify(rows['88'].probableReceiver));
      assert.equal(rows['88'].probableReceiver.requests, 60);
      assert.equal(rows['8a'].requests, 15);
      assert.equal(rows['8a'].probableReceiver, undefined, '15 requests are below the floor');
      // 25 requests point to one node, and 25 is below 10% of the row.
      assert(rows['8b'].requests > 250, '8b: ' + rows['8b'].requests);
      assert.equal(rows['8b'].probableReceiver, undefined, '25 of ' + rows['8b'].requests + ' is below 10%');
      assert(!body.includes(ECHO) && !body.includes('E2E Probable Echo'), 'the blocked node is in the answer');
    });
    await step('API: never on a node page', async () => {
      const r = await fetch(srv.base + '/api/nodes/' + ALPHA + '/requests');
      assert.equal(r.status, 200);
      const t = await r.text();
      assert(!t.includes('probableReceiver'), t);
    });

    for (const view of [
      { name: '1280x800 light, mouse', viewport: { width: 1280, height: 800 }, theme: 'light' },
      { name: '375x560 dark, touch', viewport: { width: 375, height: 560 }, theme: 'dark', isMobile: true, hasTouch: true },
    ]) {
      const ctx = await browser.newContext({ viewport: view.viewport, isMobile: !!view.isMobile, hasTouch: !!view.hasTouch });
      await ctx.route(/^https?:\/\/(?!localhost|127\.0\.0\.1|\[::1\])/i, r => r.abort());
      await ctx.addInitScript(theme => {
        localStorage.setItem('meshcore-theme', theme);
        ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh'].forEach(k => localStorage.setItem('meshcore-gesture-hints-' + k, 'seen'));
      }, view.theme);
      const page = await ctx.newPage();
      const errors = [];
      page.on('pageerror', e => errors.push(e.message));
      page.setDefaultTimeout(15000);
      const press = sel => view.hasTouch ? page.locator(sel).first().tap() : page.locator(sel).first().click();
      try {
        await step(view.name + ': cold taps to Asked the most, row 88 names the group', async () => {
          await page.goto(srv.base + '/', { waitUntil: 'domcontentloaded' });
          await page.waitForFunction(() => window.MeshConfigReady !== undefined);
          await page.evaluate(() => window.MeshConfigReady);
          if (await page.locator('[data-bottom-nav-tab="more"]').isVisible()) {
            await press('[data-bottom-nav-tab="more"]');
            await press('[data-bottom-nav-more-route="analytics"]');
          } else {
            await openFromNav(page, 'analytics');
          }
          await press('#analyticsTabs [data-tab="requests"]');
          await page.waitForSelector('.req-an-table');
          await press('.req-an-switch-btn[data-table="receivers"]');
          await page.waitForSelector('.req-an-table[data-table="receivers"]');
          const heads = await page.locator('.req-an-table thead th').evaluateAll(ths => ths.map(t => t.dataset.col));
          assert.equal(heads[heads.length - 1], 'probable', 'its own column after the counted ones: ' + heads);
          const cell = page.locator('tr[data-prefix="88"] td[data-col="probable"]');
          await cell.scrollIntoViewIfNeeded();
          assert(await cell.isVisible(), 'the column is shown');
          assert.equal(flat(await cell.textContent()), GROUP);
          assert.equal(await cell.locator('.req-an-guess').textContent(), 'probably ');
          assert.equal(await cell.locator('a').count(), 3);
          assert.equal(await cell.locator('a').first().getAttribute('href'), '#/nodes/' + ALPHA + '?section=node-requests');
          assert.equal(await cell.evaluate(td => [td, ...td.querySelectorAll('*')].filter(e => e.title).length), 0, 'no tooltip text');
          const box = await cell.boundingBox();
          assert(box && box.x >= 0 && box.x + box.width <= view.viewport.width + 0.5, 'cell outside the viewport ' + JSON.stringify(box));
        });
        await step(view.name + ': below the floor reads "—"', async () => {
          for (const p of ['8a', '8b']) assert.equal(flat(await page.locator(`tr[data-prefix="${p}"] td[data-col="probable"]`).textContent()), '—', p);
        });
        await step(view.name + ': the intro explains it in text; no blocked node; no sideways scroll', async () => {
          const note = page.locator('.req-an-probable-note');
          assert(await note.isVisible());
          assert.match(flat(await note.textContent()), /^Most requests cannot be tied to a node: they came by flood or were heard without their route\. Probable node/);
          const html = await page.content();
          assert(!html.includes(ECHO) && !html.includes('E2E Probable Echo'), 'the blocked node is on the page');
          const over = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
          assert.equal(over, 0, 'sideways scroll');
          if (SHOTS) {
            fs.mkdirSync(SHOTS, { recursive: true });
            await page.locator('tr[data-prefix="88"]').scrollIntoViewIfNeeded();
            await page.screenshot({ path: path.join(SHOTS, `2064-e2e-${view.viewport.width}.png`) });
          }
        });
        await step(view.name + ': Asks most reads the count as the prefix\'s', async () => {
          await press('.req-an-switch-btn[data-table="senders"]');
          await page.waitForSelector('.req-an-table[data-table="senders"]');
          const items = await page.locator('tr[data-prefix="a2"] td[data-col="most"] li').allTextContents();
          assert(items.map(flat).some(t => /^88 · 160 requests to the prefix of .*E2E Probable Alpha.*\(shared prefix\)$/.test(t)), JSON.stringify(items));
          assert(items.map(flat).some(t => t === '8A · 15 requests to the prefix of E2E Probable Papa'), JSON.stringify(items));
        });
        await step(view.name + ': the node page shows no guess', async () => {
          await page.goto(srv.base + '/#/nodes/' + ALPHA + '?section=node-requests');
          await page.waitForSelector('#node-requests', { timeout: 15000 });
          await delay(500);
          const t = flat(await page.locator('#node-requests').textContent());
          assert(!/probably|Probable node|of 160/.test(t), t);
        });
        assert.deepEqual(errors, [], 'page errors');
      } finally { await ctx.close(); }
    }
  } finally {
    await browser.close();
    await stop(srv.child);
    fs.rmSync(dir, { recursive: true, force: true });
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch(e => { console.error(e); process.exit(1); });
