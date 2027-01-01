/**
 * #2043: /api/analytics/topology?reach=shown, which the page asks for, cuts
 * each per-observer reach ring to the 8 nodes the page draws and gives the
 * ring's size as nodeCount (the default answer stays whole, with nodeCount
 * too). renderPerObserverReach must take the size from nodeCount, and still
 * from nodes.length for an answer without it (a cached old answer).
 *
 * Drives the real renderPerObserverReach from public/analytics.js.
 */
'use strict';

const vm = require('vm');
const fs = require('fs');
const assert = require('assert');

let passed = 0, failed = 0;
function test(name, fn) {
  try {
    fn();
    passed++;
    console.log(`  ✅ ${name}`);
  } catch (e) {
    failed++;
    console.log(`  ❌ ${name}: ${e.message}`);
  }
}

function makeCtx() {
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
    setTimeout: () => {}, clearTimeout: () => {}, setInterval: () => 0, clearInterval: () => {},
    fetch: () => Promise.resolve({ json: () => Promise.resolve({}) }),
    performance: { now: () => Date.now() },
    localStorage: (() => { const s = {}; return { getItem: k => s[k] || null, setItem: (k, v) => { s[k] = String(v); }, removeItem: k => { delete s[k]; } }; })(),
    location: { hash: '' },
    CustomEvent: class CustomEvent {},
    Map, Set, Promise, URLSearchParams,
    addEventListener: () => {},
    dispatchEvent: () => {},
    requestAnimationFrame: () => 0,
    getComputedStyle: () => ({ getPropertyValue: () => '' }),
    registerPage: () => {},
    RegionFilter: { init: () => {}, onChange: () => {}, regionQueryString: () => '' },
    onWS: () => {}, offWS: () => {}, connectWS: () => {},
    invalidateApiCache: () => {}, initTabBar: () => {},
    IATA_COORDS_GEO: {},
  };
  vm.createContext(ctx);
  const load = (file) => {
    vm.runInContext(fs.readFileSync(file, 'utf8'), ctx);
    for (const k of Object.keys(ctx.window)) ctx[k] = ctx.window[k];
  };
  load('public/payload-labels.js');
  load('public/roles.js');
  load('public/app.js');
  load('public/share-words.js');
  try { load('public/analytics.js'); } catch (_) {
    for (const k of Object.keys(ctx.window)) ctx[k] = ctx.window[k];
  }
  return ctx;
}

function nodes(n) {
  const out = [];
  for (let i = 0; i < n; i++) out.push({ hop: 'A' + i, name: 'Node ' + i, pubkey: 'aa' + i, count: 100 - i, distRange: null });
  return out;
}

console.log('\n=== analytics.js: renderPerObserverReach (#2043) ===');
const ctx = makeCtx();
const render = ctx._analyticsRenderPerObserverReach;

test('renderPerObserverReach is exposed for tests', () => {
  assert.strictEqual(typeof render, 'function', 'window._analyticsRenderPerObserverReach must be a function');
});

if (typeof render === 'function') {
  test('a cut ring shows its nodeCount and how many more it has', () => {
    const html = render({ obs1: { observer_name: 'One', rings: [{ hops: 1, nodes: nodes(8), nodeCount: 40 }] } }, 'obs1');
    assert.ok(html.includes('40 nodes'), 'ring size from nodeCount: ' + html);
    assert.ok(html.includes('+32 more'), '"+N more" from nodeCount: ' + html);
    assert.strictEqual((html.match(/analytics-link/g) || []).length, 8, 'draws the 8 nodes it has');
  });

  test('a ring without nodeCount counts its nodes, as before', () => {
    const html = render({ obs1: { observer_name: 'One', rings: [{ hops: 2, nodes: nodes(12) }] } }, 'obs1');
    assert.ok(html.includes('12 nodes'), html);
    assert.ok(html.includes('+4 more'), html);
    assert.strictEqual((html.match(/analytics-link/g) || []).length, 8, 'still draws 8');
  });

  test('a ring of one node is singular, with nothing more', () => {
    const html = render({ obs1: { observer_name: 'One', rings: [{ hops: 1, nodes: nodes(1), nodeCount: 1 }] } }, 'obs1');
    assert.ok(html.includes('1 node<'), html);
    assert.ok(!html.includes('more'), html);
  });

  test('a full ring (the default answer) whose nodeCount equals its nodes', () => {
    const html = render({ obs1: { observer_name: 'One', rings: [{ hops: 3, nodes: nodes(20), nodeCount: 20 }] } }, 'obs1');
    assert.ok(html.includes('20 nodes') && html.includes('+12 more'), html);
  });
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
