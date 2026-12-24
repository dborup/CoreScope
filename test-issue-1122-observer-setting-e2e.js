#!/usr/bin/env node
/**
 * E2E (#1122 follow-up): estimatedPositions.observers, the switch for the
 * postnummer observer placement alone. Real Go server, unmocked.
 *
 * Two servers, each on a migrated copy of test-fixtures/e2e-fixture.db (or
 * E2E_FIXTURE_DB) seeded with test-fixtures/seed-1122-observer-postnummer.sql
 * plus one repeater without GPS next to the two Aarhus repeaters (a node
 * the estimator would place, so "no estimate" is a real check):
 *
 *   A. {"enabled": false, "observers": true}, the production combination:
 *      /api/config/client says so; the three seeded observers are placed;
 *      the repeater without GPS gets no estimated_lat; on the Observers
 *      page (1440x900) the three "≈ <code> <town>" chips show; on the Map
 *      the three dashed approximate markers show, and the
 *      #/map?estimatedNodes=1 deep link shows the "not shown on this site"
 *      notice with the three markers still on the map.
 *   B. {"enabled": true, "observers": false}: the other estimates are on
 *      (the repeater gets its estimated_lat) but no observer is placed: no
 *      positionSource or approx* field in /api/observers or the wardriving
 *      rows, no chip on Observers or Wardriving (the BLL observer falls
 *      back to its IATA centroid and badge), no approximate marker on the
 *      Map.
 *
 * Ports from E2E_PORT_BASE (default 13900).
 *
 * Usage:
 *   (cd cmd/server && go build -o ../../corescope-server .)
 *   (cd cmd/migrate && go build -o ../../corescope-migrate .)
 *   CORESCOPE_SERVER_BIN=./corescope-server CORESCOPE_MIGRATE_BIN=./corescope-migrate \
 *     node test-issue-1122-observer-setting-e2e.js
 */
'use strict';

const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { chromium } = require('playwright');
require('./tests/e2e-offsite-stub').installOffsiteStub(); // map tiles never come from the internet (#1575)
const { requiredFile, stop, startServer } = require('./tests/e2e-1055-live');

const SHOTS = process.env.SCREENSHOT_DIR || '';
const AAR = '1122a10000000000000000000000000000000000000000000000000000000001';
const ODE = '1122a20000000000000000000000000000000000000000000000000000000002';
const BLL = '1122a30000000000000000000000000000000000000000000000000000000003';
const GHOST = '1122c10000000000000000000000000000000000000000000000000000000001';
const SEED = 'test-fixtures/seed-1122-observer-postnummer.sql';
const GHOST_SQL = `
INSERT INTO nodes (public_key, name, role, first_seen, last_seen, advert_count) VALUES
 ('${GHOST}', 'E2E 1122 No GPS repeater', 'repeater', datetime('now', '-1 day'), datetime('now'), 1);
INSERT INTO neighbor_edges (node_a, node_b, count, last_seen) VALUES
 ('${GHOST}', '1122b10000000000000000000000000000000000000000000000000000000001', 8, datetime('now')),
 ('${GHOST}', '1122b20000000000000000000000000000000000000000000000000000000002', 4, datetime('now'));
`;

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✅ ' + name); }
  catch (e) { failed++; console.error('  ❌ ' + name + ': ' + (e && e.stack || e)); }
}

async function newPage(browser) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' });
  await context.addInitScript(() => {
    localStorage.setItem('meshcore-theme', 'light');
    localStorage.setItem('meshcore-map-clustering', 'false');
  });
  const page = await context.newPage();
  page._errors = [];
  page.on('pageerror', e => page._errors.push(String(e)));
  return page;
}

async function shot(page, name, denmark) {
  if (!SHOTS) return;
  if (denmark) {
    await page.evaluate(() => window.__mc_map.setView([55.9, 10.0], 8, { animate: false }));
    await page.waitForTimeout(800);
  }
  await page.screenshot({ path: path.join(SHOTS, '1122-setting-' + name + '.png') });
}

const getJSON = async (base, p) => (await fetch(base + p)).json();

// The placement is built on the neighbour-graph rebuild at startup; wait
// for it (case A) or for the rebuild to have run at all (case B: the
// neighbour graph is published by the same tick).
async function placedObservers(base, want) {
  let placed = [];
  for (let n = 0; n < 100; n++) {
    const r = await getJSON(base, '/api/observers?fresh=' + n);
    placed = r.observers.filter(o => o.positionSource === 'postnummer');
    if (placed.length >= want) break;
    await new Promise(res => setTimeout(res, 200));
  }
  return placed;
}

async function ghostDetail(base) {
  return (await getJSON(base, '/api/nodes/' + GHOST)).node;
}

async function observersChips(page, base) {
  await page.goto(base + '/#/observers');
  await page.waitForSelector('#obsTable tbody tr[data-observer-id="' + AAR + '"]', { timeout: 20000 });
  await page.waitForTimeout(500); // the chip decoration pass
  return page.$$eval('#obsTable tbody tr', rows => rows.map(r => {
    const b = r.querySelector('.obs-approx-badge');
    return b && { id: r.getAttribute('data-observer-id'), text: b.firstChild.textContent };
  }).filter(Boolean).sort((a, b) => a.id < b.id ? -1 : 1));
}

async function mapMarkers(page, base, hash) {
  await page.goto(base + '/#/map' + (hash || ''));
  await page.waitForFunction(() => window.__mc_map &&
    document.querySelectorAll('.leaflet-marker-icon.meshcore-marker:not(.obs-approx-icon)').length > 0, null, { timeout: 20000 });
  await page.waitForTimeout(500);
  return page.$$eval('.obs-approx-marker .obs-approx-label', l => l.map(e => e.textContent).sort());
}

async function caseA(browser, srv) {
  console.log('\n--- A: {"enabled": false, "observers": true} ---');
  const placed = await placedObservers(srv.base, 3);
  await step('API: client config and the three placed observers', async () => {
    assert.deepEqual((await getJSON(srv.base, '/api/config/client')).estimatedPositions, { enabled: false, observers: true });
    assert.deepEqual(placed.map(o => o.id).sort(), [AAR, ODE, BLL]);
    for (const o of placed) assert.ok(o.lat == null && Number.isFinite(o.approxLat), o.id);
  });
  await step('API: no other estimate (repeater without GPS, gps-sanity)', async () => {
    const n = await ghostDetail(srv.base);
    assert.ok(n, 'repeater without GPS missing');
    assert.ok(!Object.keys(n).some(k => k.startsWith('estimated_')), 'estimate on a node: ' + JSON.stringify(n));
    assert.deepEqual(await getJSON(srv.base, '/api/analytics/gps-sanity'), { estimatedPositionsEnabled: false });
  });
  const page = await newPage(browser);
  await step('Observers: the three chips', async () => {
    assert.deepEqual(await observersChips(page, srv.base), [
      { id: AAR, text: '≈ 8000 Aarhus C' },
      { id: ODE, text: '≈ 5000 Odense C' },
      { id: BLL, text: '≈ 7100 Vejle' },
    ]);
    await shot(page, 'A-observers');
  });
  await step('Map: the three dashed approximate observer markers', async () => {
    assert.deepEqual(await mapMarkers(page, srv.base), ['≈ 5000 Odense C', '≈ 7100 Vejle', '≈ 8000 Aarhus C']);
    await shot(page, 'A-map', true);
  });
  await step('Map ?estimatedNodes=1: the notice shows and the observer markers stay', async () => {
    const labels = await mapMarkers(page, srv.base, '?estimatedNodes=1');
    await page.waitForSelector('.mc-estimated-nodes-label', { timeout: 10000 });
    assert.equal(await page.$eval('.mc-estimated-nodes-label', e => e.textContent), 'Estimated positions are not shown on this site.');
    assert.deepEqual(labels, ['≈ 5000 Odense C', '≈ 7100 Vejle', '≈ 8000 Aarhus C']);
    assert.equal(await page.$$eval('.obs-approx-marker', l => l.filter(e => e.getBoundingClientRect().width > 0).length), 3, 'markers hidden');
    await shot(page, 'A-map-estimated-nodes', true);
  });
  assert.deepEqual(page._errors, []);
  await page.context().close();
}

async function caseB(browser, srv) {
  console.log('\n--- B: {"enabled": true, "observers": false} ---');
  // Wait for the startup rebuild (the neighbour graph is published by it).
  for (let n = 0; n < 100; n++) {
    const g = await getJSON(srv.base, '/api/analytics/neighbor-graph?fresh=' + n).catch(() => null);
    if (g && Array.isArray(g.nodes) && g.nodes.length) break;
    await new Promise(res => setTimeout(res, 200));
  }
  await step('API: client config, no placement field anywhere', async () => {
    assert.deepEqual((await getJSON(srv.base, '/api/config/client')).estimatedPositions, { enabled: true, observers: false });
    const obs = (await getJSON(srv.base, '/api/observers?fresh=b')).observers;
    for (const o of obs) {
      const leaked = Object.keys(o).filter(k => k.startsWith('approx') || k === 'positionSource');
      assert.deepEqual(leaked, [], o.id);
    }
    const detail = await getJSON(srv.base, '/api/observers/' + AAR);
    assert.ok(!Object.keys(detail).some(k => k.startsWith('approx') || k === 'positionSource'), JSON.stringify(detail));
    const wd = await getJSON(srv.base, '/api/analytics/wardriving?window=24h');
    const bll = wd.observers.find(o => o.observerName === 'E2E 1122 Airport');
    assert.ok(bll && bll.positionSource === 'iata' && !('approxPostnummer' in bll), JSON.stringify(bll));
  });
  await step('API: the other estimates are on (the repeater without GPS is estimated)', async () => {
    const n = await ghostDetail(srv.base);
    assert.ok(Number.isFinite(n.estimated_lat), JSON.stringify(n));
  });
  const page = await newPage(browser);
  await step('Observers: no chip', async () => {
    assert.deepEqual(await observersChips(page, srv.base), []);
  });
  await step('Map: no approximate observer marker', async () => {
    assert.deepEqual(await mapMarkers(page, srv.base), []);
    await shot(page, 'B-map', true);
  });
  await step('Wardriving: the BLL observer falls back to its IATA badge, no chip', async () => {
    await page.goto(srv.base + '/#/analytics?tab=wardriving');
    await page.waitForSelector('#wardrivingObservers tbody tr', { timeout: 20000 });
    const row = await page.$$eval('#wardrivingObservers tbody tr', trs => trs.map(tr => ({
      name: tr.cells[0].textContent,
      chip: !!tr.cells[2].querySelector('.obs-approx-badge'),
      iata: [...tr.cells[2].querySelectorAll('.badge')].some(b => b.textContent === 'IATA'),
    })).find(r => r.name === 'E2E 1122 Airport'));
    assert.deepEqual(row, { name: 'E2E 1122 Airport', chip: false, iata: true });
    assert.equal(await page.$$eval('#wardrivingObservers .obs-approx-badge', l => l.length), 0);
  });
  assert.deepEqual(page._errors, []);
  await page.context().close();
}

(async () => {
  const serverBin = requiredFile('CORESCOPE_SERVER_BIN');
  requiredFile('CORESCOPE_MIGRATE_BIN');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-1122-setting-'));
  const seed = path.join(root, 'seed.sql');
  fs.writeFileSync(seed, fs.readFileSync(path.join(__dirname, SEED), 'utf8') + GHOST_SQL);
  const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
  try {
    console.log('\n=== #1122 estimatedPositions.observers (E2E) ===');
    for (const [name, policy, run] of [
      ['a', { enabled: false, observers: true }, caseA],
      ['b', { enabled: true, observers: false }, caseB],
    ]) {
      const srv = await startServer(serverBin, path.join(root, name), {}, path.relative(__dirname, seed), { estimatedPositions: policy });
      try {
        await run(browser, srv);
      } finally {
        await stop(srv.child);
      }
    }
  } finally {
    await browser.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
