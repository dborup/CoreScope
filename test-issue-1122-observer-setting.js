'use strict';

// #1122 follow-up: estimatedPositions.observers is its own switch for the
// postnummer observer placement. roles.js reads it from /api/config/client
// (missing: it follows estimatedPositions.enabled) and observer-approx.js
// draws a placement only while it is on, whatever enabled says. The real
// roles.js and observer-approx.js run in one vm sandbox, as in the browser.
const assert = require('assert');
const fs = require('fs');
const vm = require('vm');

let passed = 0, failed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + e.message); }
}

async function sandbox(config, configFetch) {
  const ctx = vm.createContext({
    window: {}, console, Promise, URLSearchParams, Number, Math, String, encodeURIComponent,
    fetch: configFetch || (() => Promise.resolve({ json: () => Promise.resolve(config) })),
    // getElementById returns a stub, as in test-estimated-positions-config.js,
    // so roles.js finds its <style> tag instead of creating one.
    document: { getElementById: () => ({ textContent: '', style: {} }), querySelector: () => null },
    location: { hash: '' },
  });
  vm.runInContext(fs.readFileSync('public/roles.js', 'utf8'), ctx, { filename: 'roles.js' });
  vm.runInContext(fs.readFileSync('public/observer-approx.js', 'utf8'), ctx, { filename: 'observer-approx.js' });
  await ctx.window.MeshConfigReady;
  return ctx.window;
}

const placed = {
  id: 'abc123', lat: null, lon: null, positionSource: 'postnummer',
  approxPostnummer: { code: '8000', name: 'Aarhus C' }, approxNeighborCount: 2, approxLat: 56.15, approxLon: 10.2,
};
// A wardriving row: placed, with no point to draw.
const row = { positionSource: 'postnummer', approxPostnummer: { code: '8000', name: 'Aarhus C' }, approxNeighborCount: 1 };

const cases = [
  // [config, other estimates, observer placement]
  [{}, true, true],
  [{ estimatedPositions: {} }, true, true],
  [{ estimatedPositions: { enabled: true } }, true, true],
  [{ estimatedPositions: { enabled: false } }, false, false],
  [{ estimatedPositions: { observers: false } }, true, false],
  [{ estimatedPositions: { enabled: true, observers: true } }, true, true],
  [{ estimatedPositions: { enabled: true, observers: false } }, true, false],
  [{ estimatedPositions: { enabled: false, observers: true } }, false, true],
  [{ estimatedPositions: { enabled: false, observers: false } }, false, false],
];

async function run() {
  console.log('\n#1122 estimatedPositions.observers (roles.js + observer-approx.js)');
  for (const [config, estimates, observers] of cases) {
    await t(JSON.stringify(config) + ' → estimates ' + estimates + ', observers ' + observers, async () => {
      const w = await sandbox(config);
      assert.strictEqual(w.EstimatedPositions.enabled(), estimates, 'enabled()');
      assert.strictEqual(w.EstimatedPositions.observersEnabled(), observers, 'observersEnabled()');
      const A = w.ObserverApprox;
      assert.strictEqual(A.isApprox(placed), observers, 'isApprox');
      assert.strictEqual(A.hasPlacement(row), observers, 'hasPlacement (wardriving row)');
      assert.strictEqual(A.mapEntries([placed], new Set()).length, observers ? 1 : 0, 'mapEntries');
    });
  }

  await t('an endpoint flag for the other estimates does not touch the observer switch', async () => {
    const w = await sandbox({ estimatedPositions: { enabled: false, observers: true } });
    assert.strictEqual(w.EstimatedPositions.enabled({ estimatedPositionsEnabled: false }), false);
    assert.strictEqual(w.EstimatedPositions.observersEnabled(), true);
  });

  await t('no client config (offline, or before it lands): the placement the server sent is drawn', async () => {
    const w = await sandbox(null, () => Promise.reject(new Error('offline')));
    assert.strictEqual(w.EstimatedPositions.observersEnabled(), true);
    assert.strictEqual(w.ObserverApprox.isApprox(placed), true);
  });

  await t('a non-boolean observers value from an older or odd server follows enabled', async () => {
    const w = await sandbox({ estimatedPositions: { enabled: false, observers: 'true' } });
    assert.strictEqual(w.EstimatedPositions.observersEnabled(), false);
  });

  await t('observer-approx.js works without roles.js (unit-test and older-page safety)', async () => {
    const ctx = vm.createContext({ window: {}, Number, Math, String, encodeURIComponent });
    vm.runInContext(fs.readFileSync('public/observer-approx.js', 'utf8'), ctx);
    assert.strictEqual(ctx.window.ObserverApprox.isApprox(placed), true);
  });

  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  if (failed) process.exitCode = 1;
}

run().catch(error => { console.error(error); process.exitCode = 1; });
