/**
 * #1881: a late answer never draws over the Analytics tab or window the
 * reader has moved to (public/analytics.js, _takeDrawTicket).
 *
 * Drives the real Areas and Foreign Traffic loads in a vm sandbox with an
 * api() whose answer is held until the test lets it through, after the
 * page moved on: to another tab, to a newer load of the same tab, or off
 * the page (destroy). The browser half is
 * test-issue-1881-late-answer-wrong-tab-e2e.js.
 */
'use strict';

const vm = require('vm');
const fs = require('fs');
const assert = require('assert');

let passed = 0, failed = 0;
async function testAsync(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  ✅ ${name}`);
  } catch (e) {
    failed++;
    console.log(`  ❌ ${name}: ${e.message}`);
  }
}

function makeSandbox() {
  const ctx = {
    window: { addEventListener: () => {}, dispatchEvent: () => {} },
    document: {
      readyState: 'complete',
      createElement: () => ({ id: '', textContent: '', innerHTML: '' }),
      head: { appendChild: () => {} },
      getElementById: () => null,
      addEventListener: () => {},
      querySelectorAll: () => [],
      querySelector: () => null,
    },
    console, Date, Infinity, Math, Array, Object, String, Number, JSON, RegExp,
    Error, TypeError, parseInt, parseFloat, isNaN, isFinite,
    encodeURIComponent, decodeURIComponent,
    setTimeout: () => {}, clearTimeout: () => {},
    fetch: () => Promise.resolve({ json: () => Promise.resolve({}) }),
    performance: { now: () => Date.now() },
    localStorage: (() => { const s = {}; return { getItem: k => s[k] || null, setItem: (k, v) => { s[k] = String(v); }, removeItem: k => { delete s[k]; } }; })(),
    location: { hash: '' },
    getHashParams: function() { return new URLSearchParams((ctx.location.hash.split('?')[1] || '')); },
    CustomEvent: class CustomEvent {},
    Map, Promise, URLSearchParams,
    addEventListener: () => {},
    dispatchEvent: () => {},
    requestAnimationFrame: (cb) => setTimeout(cb, 0),
  };
  // Spies (not just no-ops) so the timer-lifecycle test can verify a
  // real interval got registered AND really cleared.
  let nextIntervalId = 1;
  const liveIntervalIds = new Set();
  const clearedIntervalIds = [];
  ctx.__liveIntervalIds = liveIntervalIds;
  ctx.__clearedIntervalIds = clearedIntervalIds;
  ctx.setInterval = function () {
    const id = nextIntervalId++;
    liveIntervalIds.add(id);
    return id;
  };
  ctx.clearInterval = function (id) {
    liveIntervalIds.delete(id);
    clearedIntervalIds.push(id);
  };
  vm.createContext(ctx);
  return ctx;
}

function loadInCtx(ctx, file) {
  if (!ctx.__payloadLabelsLoaded && file !== 'public/payload-labels.js') {
    ctx.__payloadLabelsLoaded = true;
    vm.runInContext(fs.readFileSync('public/payload-labels.js', 'utf8'), ctx);
  }
  vm.runInContext(fs.readFileSync(file, 'utf8'), ctx);
  for (const k of Object.keys(ctx.window)) ctx[k] = ctx.window[k];
}

function makeAnalyticsSandbox(apiStub) {
  const ctx = makeSandbox();
  ctx.getComputedStyle = () => ({ getPropertyValue: () => '' });
  ctx.registerPage = () => {};
  ctx.timeAgo = (iso) => iso ? 'x ago' : '—';
  ctx.RegionFilter = { init: () => {}, onChange: () => {}, regionQueryString: () => '' };
  ctx.onWS = () => {};
  ctx.offWS = () => {};
  ctx.connectWS = () => {};
  ctx.invalidateApiCache = () => {};
  ctx.makeColumnsResizable = () => {};
  ctx.initTabBar = () => {};
  ctx.IATA_COORDS_GEO = {};
  loadInCtx(ctx, 'public/roles.js');
  loadInCtx(ctx, 'public/app.js');
  // analytics.js registers { init, destroy }; destroy is leaving the page.
  ctx.registerPage = (name, page) => { ctx.__page = page; };
  ctx.fetchAllNodes = async () => ({ nodes: [] });
  ctx.api = apiStub || (() => Promise.resolve({}));
  try { loadInCtx(ctx, 'public/analytics.js'); } catch (e) {
    for (const k of Object.keys(ctx.window)) ctx[k] = ctx.window[k];
  }
  return ctx;
}

function fakeEl() {
  return { innerHTML: '', querySelector: () => null, querySelectorAll: () => [] };
}

// An api() whose answers to `prefix` wait until the test settles them, in
// the order they were asked.
function heldApi(prefix) {
  const calls = [];
  const api = (path) => {
    if (path.indexOf(prefix) !== 0) return Promise.resolve({});
    let settle;
    const p = new Promise((res, rej) => { settle = { res, rej }; });
    calls.push(settle);
    return p;
  };
  return { api, calls };
}
const settled = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); };
const areasAnswer = (label) => ({
  density: [{ areaKey: 'A', label, total: 5, active: 3, degraded: 1, silent: 1, roleCounts: { repeater: 2 } }],
  bridgeNodes: [], positionGaps: [], unpositionedTotal: 0, unpositionedNoNeighborFix: 0, estimatedNodes: [],
});
const OTHER_TAB = '<div id="otherTab">the tab the reader moved to</div>';

(async () => {
  console.log('\n=== #1881 a late answer draws nothing ===');

  await testAsync('#1881 Areas: an answer that comes after a tab change draws nothing', async () => {
    const held = heldApi('/analytics/areas');
    const ctx = makeAnalyticsSandbox(held.api);
    const el = fakeEl();
    ctx.window._analyticsSetCurrentTab('areas');
    const done = ctx.window._analyticsRenderAreasTab(el);
    await settled();
    assert.strictEqual(held.calls.length, 1, 'one request');
    ctx.window._analyticsSetCurrentTab('wardriving');
    el.innerHTML = OTHER_TAB;
    held.calls[0].res(areasAnswer('Late area'));
    await done;
    await settled();
    assert.strictEqual(el.innerHTML, OTHER_TAB);
  });

  await testAsync('#1881 Areas: a failed answer that comes after a tab change shows no error line', async () => {
    const held = heldApi('/analytics/areas');
    const ctx = makeAnalyticsSandbox(held.api);
    const el = fakeEl();
    ctx.window._analyticsSetCurrentTab('areas');
    const done = ctx.window._analyticsRenderAreasTab(el);
    await settled();
    ctx.window._analyticsSetCurrentTab('foreign-traffic');
    el.innerHTML = OTHER_TAB;
    held.calls[0].rej(new Error('API 500'));
    await done;
    await settled();
    assert.strictEqual(el.innerHTML, OTHER_TAB);
  });

  await testAsync('#1881 Areas: on the same tab, an older load answering after a newer one draws nothing', async () => {
    const held = heldApi('/analytics/areas');
    const ctx = makeAnalyticsSandbox(held.api);
    const el = fakeEl();
    ctx.window._analyticsSetCurrentTab('areas');
    const first = ctx.window._analyticsRenderAreasTab(el);
    await settled();
    const second = ctx.window._analyticsRenderAreasTab(el, true); // theme-refresh
    await settled();
    assert.strictEqual(held.calls.length, 2, 'two requests');
    held.calls[1].res(areasAnswer('Newer area'));
    await second;
    await settled();
    assert.ok(el.innerHTML.includes('Newer area'), 'the newer answer draws');
    held.calls[0].res(areasAnswer('Older area'));
    await first;
    await settled();
    assert.ok(el.innerHTML.includes('Newer area') && !el.innerHTML.includes('Older area'), 'the older answer drew over the newer');
  });

  await testAsync('#1881 Areas: the answer of a load still running when the page is left draws nothing', async () => {
    const held = heldApi('/analytics/areas');
    const ctx = makeAnalyticsSandbox(held.api);
    const el = fakeEl();
    ctx.window._analyticsSetCurrentTab('areas');
    const done = ctx.window._analyticsRenderAreasTab(el);
    await settled();
    assert.strictEqual(typeof (ctx.__page && ctx.__page.destroy), 'function', 'analytics.js registers destroy');
    ctx.__page.destroy();
    el.innerHTML = OTHER_TAB;
    held.calls[0].res(areasAnswer('Late area'));
    await done;
    await settled();
    assert.strictEqual(el.innerHTML, OTHER_TAB);
  });

  await testAsync('#1881 Areas: the answer of the open tab still draws', async () => {
    const held = heldApi('/analytics/areas');
    const ctx = makeAnalyticsSandbox(held.api);
    const el = fakeEl();
    ctx.window._analyticsSetCurrentTab('areas');
    const done = ctx.window._analyticsRenderAreasTab(el);
    await settled();
    held.calls[0].res(areasAnswer('Open area'));
    await done;
    assert.ok(el.innerHTML.includes('Open area'));
  });

  await testAsync('#1881 Foreign Traffic: an answer that comes after a tab change draws nothing, and a failed one no error line', async () => {
    for (const fail of [false, true]) {
      const ctx = makeAnalyticsSandbox(() => Promise.resolve({}));
      let settle;
      ctx.fetchAllNodes = () => new Promise((res, rej) => { settle = { res, rej }; });
      const el = fakeEl();
      ctx.window._analyticsSetCurrentTab('foreign-traffic');
      const done = ctx.window._analyticsRenderForeignTrafficTab(el);
      await settled();
      ctx.window._analyticsSetCurrentTab('areas');
      el.innerHTML = OTHER_TAB;
      if (fail) settle.rej(new Error('API 500')); else settle.res({ nodes: [] });
      await done;
      await settled();
      assert.strictEqual(el.innerHTML, OTHER_TAB, fail ? 'failed answer' : 'answer');
    }
  });

  console.log('\n' + '═'.repeat(40));
  console.log('  #1881 late answer: ' + passed + ' passed, ' + failed + ' failed');
  console.log('═'.repeat(40));
  process.exit(failed ? 1 : 0);
})();
