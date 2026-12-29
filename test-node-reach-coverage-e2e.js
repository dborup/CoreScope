'use strict';
/* The RX coverage hex layer on a node's Reach page (#/nodes/<pubkey>/reach?coverage=1).
 *
 * Coverage is off by default (clientRxCoverage), also on the shared CI
 * server: this suite skipped itself there on every run. It now starts a
 * server of its own on a migrated copy of the fixture, with coverage on and
 * three phone receptions near one repeater, one per signal colour. A second
 * server without the key shows the default: no toggle, no request.
 *
 *   CORESCOPE_SERVER_BIN=./corescope-server CORESCOPE_MIGRATE_BIN=./corescope-migrate \
 *     node test-node-reach-coverage-e2e.js
 *
 * E2E_PORT_BASE (default 18080) is the first port tried; E2E_FIXTURE_DB is
 * the fixture to copy.
 */
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { chromium } = require('playwright');
require('./tests/e2e-offsite-stub').installOffsiteStub();
process.env.E2E_PORT_BASE = process.env.E2E_PORT_BASE || '18080';
const { requiredFile, startServer, stop } = require('./tests/e2e-1055-live');

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.stack || e)); }
}
const getJSON = async (url) => { const r = await fetch(url); assert(r.ok, url + ' answered ' + r.status); return r.json(); };

// A repeater with a position whose Reach page draws a report (links in 7 days).
async function reachNode(base) {
  const { nodes } = await getJSON(base + '/api/nodes?role=repeater&limit=2000');
  for (const n of nodes.filter((x) => x.lat && x.lon)) {
    const r = await getJSON(base + '/api/nodes/' + n.public_key + '/reach?days=7');
    if (r.reliable_tokens && r.reliable_tokens.length && r.links && r.links.length) return n;
  }
  throw new Error('no repeater in the fixture has a Reach report');
}

async function openReach(browser, base, key, query) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await ctx.newPage();
  const seen = { errors: [], coverage: [] };
  page.on('pageerror', (e) => seen.errors.push('pageerror: ' + e.message));
  page.on('console', (m) => { if (m.type() === 'error') seen.errors.push(m.text()); });
  page.on('request', (r) => { if (new URL(r.url()).pathname.endsWith('/rx-coverage')) seen.coverage.push(r.url()); });
  await page.goto(`${base}/#/nodes/${key}/reach${query || ''}`, { waitUntil: 'load' });
  await page.waitForSelector('#nqMap.leaflet-container', { timeout: 20000 });
  return { ctx, page, seen };
}

// The fill colours of the hexes on the map: the only polygons with a fill of
// a coverage variable. One drawn outside the visible map does not count.
const hexesInPage = (anywhere) => {
  const css = getComputedStyle(document.documentElement);
  const name = {};
  ['strong', 'mid', 'weak', 'grey'].forEach((k) => { name[css.getPropertyValue('--nq-cov-' + k).trim()] = k; });
  const map = document.getElementById('nqMap').getBoundingClientRect();
  const visible = (p) => {
    const r = p.getBoundingClientRect(), x = r.x + r.width / 2, y = r.y + r.height / 2;
    return r.width > 0 && x > map.left && x < map.right && y > map.top && y < map.bottom;
  };
  return [...document.querySelectorAll('#nqMap path.leaflet-interactive')].filter((p) => anywhere || visible(p)).map((p) => name[p.getAttribute('fill')]).filter(Boolean).sort();
};
const hexes = (page) => page.evaluate(hexesInPage);
// Also those outside the visible map or without a size: for "there are none".
const allHexes = (page) => page.evaluate(hexesInPage, true);
// Waits for the first hexes: the node's own marker is on the map before them.
async function drawnHexes(page) {
  await page.waitForFunction(`(${hexesInPage})().length > 0`, null, { timeout: 15000 });
  return hexes(page);
}

async function run() {
  const bin = requiredFile('CORESCOPE_SERVER_BIN');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-reach-coverage-'));
  let on, off, browser;
  try {
    on = await startServer(bin, path.join(dir, 'on'), {}, [], { clientRxCoverage: { enabled: true } });
    process.env.E2E_PORT_BASE = String(Number(new URL(on.base).port) + 1);
    off = await startServer(bin, path.join(dir, 'off'), {}, []);
    const node = await reachNode(on.base);
    const key = node.public_key.toLowerCase();
    // Three places within 100 m of it: on the map at any zoom, each a hex of its own at zoom 18.
    const now = new Date().toISOString();
    const rows = [[-2, 0.0007, 0], [-7, 0, 0.0012], [-12, -0.0007, 0]].map(([snr, dLat, dLon], i) =>
      `('${'e2'.repeat(32)}','${key}',32,-90,${snr},${node.lat + dLat},${node.lon + dLon},10,'${now.replace(/\.\d+Z/, '.' + (100 + i) + 'Z')}','${now}','e2e')`);
    // The table is the ingestor's (corescope-migrate does not make it): its own statement, so the two cannot differ.
    const create = fs.readFileSync(path.join(__dirname, 'cmd/ingestor/db.go'), 'utf8').match(/CREATE TABLE IF NOT EXISTS client_receptions \([\s\S]*?\n\t*\);/);
    assert(create, 'cmd/ingestor/db.go no longer creates client_receptions');
    execFileSync('sqlite3', ['-cmd', '.timeout 5000', path.join(dir, 'on', 'fixture.db'),
      create[0] + 'INSERT INTO client_receptions(rx_pubkey,heard_key,heard_keylen,rssi,snr,lat,lon,pos_acc_m,rx_at,ingested_at,src) VALUES ' + rows.join(',')]);

    await step('the endpoint answers one hex per place with its SNR, and 400 without a bbox', async () => {
      const url = `${on.base}/api/nodes/${key}/rx-coverage`;
      const cov = await getJSON(url + '?bbox=-90,-180,90,180&z=18');
      assert.equal(cov.type, 'FeatureCollection');
      assert.deepEqual(cov.features.map((f) => f.properties.best_snr).sort((a, b) => a - b), [-12, -7, -2]);
      assert.equal(cov.mobile_receptions, 3);
      assert.equal((await fetch(url)).status, 400);
    });

    browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined, args: ['--no-sandbox', '--disable-dev-shm-usage'] });

    await step('coverage is off until asked for; the toggle draws the hexes, shows the legend and deep-links', async () => {
      const { ctx, page, seen } = await openReach(browser, on.base, key);
      try {
        assert.equal(await page.isChecked('#nqCoverage'), false);
        assert.equal(await page.isVisible('#nqCovLegend'), false);
        assert.deepEqual(await allHexes(page), []);
        assert.equal(seen.coverage.length, 0, 'coverage was asked for before the toggle');
        await page.check('#nqCoverage');
        await page.waitForFunction(() => document.querySelector('#nqCovLegend').offsetParent !== null);
        await page.waitForFunction(() => /[?&]coverage=1/.test(location.hash));
        // Zoomed out, near places share a hex: the colour is the best one's.
        const drawn = await drawnHexes(page);
        assert(drawn.includes('strong'), 'hexes drawn: ' + drawn);
        await page.uncheck('#nqCoverage');
        await page.waitForFunction(() => document.querySelector('#nqCovLegend').offsetParent === null);
        await page.waitForFunction(() => !/coverage=1/.test(location.hash));
        assert.deepEqual(await allHexes(page), [], 'hexes left on the map after the toggle');
        assert.deepEqual(seen.errors, []);
      } finally { await ctx.close(); }
    });

    await step('a shared ?coverage=1 link opens with the hexes on', async () => {
      const { ctx, page, seen } = await openReach(browser, on.base, key, '?coverage=1');
      try {
        assert.equal(await page.isChecked('#nqCoverage'), true);
        assert.equal(await page.isVisible('#nqCovLegend'), true);
        assert((await drawnHexes(page)).includes('strong'), 'no strong hex on the map');
        assert.deepEqual(seen.errors, []);
      } finally { await ctx.close(); }
    });

    await step('coverage off in the config: no toggle, no legend, no request, and the endpoint is 404', async () => {
      const { ctx, page, seen } = await openReach(browser, off.base, key, '?coverage=1');
      try {
        assert.equal(await page.locator('#nqCoverage, #nqCovLegend').count(), 0);
        assert.equal(seen.coverage.length, 0);
        assert.equal((await fetch(`${off.base}/api/nodes/${key}/rx-coverage?bbox=-90,-180,90,180&z=12`)).status, 404);
        assert.deepEqual(seen.errors, []);
      } finally { await ctx.close(); }
    });
  } finally {
    if (browser) await browser.close();
    for (const s of [on, off]) if (s) await stop(s.child);
    fs.rmSync(dir, { recursive: true, force: true });
  }
  console.log(`\ntest-node-reach-coverage-e2e.js: ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

run().catch((e) => { console.error('test-node-reach-coverage-e2e.js: FAIL', e); process.exit(1); });
