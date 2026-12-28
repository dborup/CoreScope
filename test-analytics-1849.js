/**
 * #1849: Analytics leftovers from the v0.2.15 reviews.
 *
 * Point 1: the Distance tab's "Average Distance Over Time" chart is fluid:
 * as wide as its box at every width, 120 px high, its stroke not scaled.
 * The small Overview sparkline keeps its fixed 120 x 32 px.
 *
 * Drives the real sparkSvg from public/analytics.js in a vm context.
 */
'use strict';

const vm = require('vm');
const fs = require('fs');
const assert = require('assert');

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ✅ ' + name); }
  catch (e) { failed++; console.log('  ❌ ' + name + ': ' + e.message); }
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
  try { load('public/analytics.js'); } catch (_) {
    for (const k of Object.keys(ctx.window)) ctx[k] = ctx.window[k];
  }
  return ctx;
}

console.log('\n=== analytics.js: #1849 ===');
const ctx = makeCtx();
const spark = ctx._analyticsSparkSvg;

test('sparkSvg is exposed for tests', () => {
  assert.strictEqual(typeof spark, 'function');
});

if (typeof spark === 'function') {
  test('fluid: as wide as its box, h px high, the line stretches with an unscaled stroke', () => {
    const svg = spark([1, 4, 2], 'var(--accent)', 800, 120, true);
    assert.match(svg, /^<svg viewBox="0 0 800 120" style="display:block;width:100%;height:120px" preserveAspectRatio="none" /);
    assert.doesNotMatch(svg, /800px/, 'no fixed pixel width');
    assert.match(svg, /<polyline [^>]*stroke-width="1\.5" vector-effect="non-scaling-stroke"\/>/);
    assert.match(svg, /aria-label="Sparkline showing trend of 3 data points"/, 'the label other suites find it by');
  });

  test('not fluid: the fixed w x h px of before (the Overview stat sparkline)', () => {
    const svg = spark([1, 4, 2], 'var(--accent)');
    assert.match(svg, /^<svg viewBox="0 0 120 32" style="width:120px;height:32px" role="img"/);
    assert.doesNotMatch(svg, /preserveAspectRatio|vector-effect/);
  });

  test('no data, no chart', () => {
    assert.strictEqual(spark([], 'red', 800, 120, true), '');
  });
}

test('the Distance tab asks for the fluid chart', () => {
  const src = fs.readFileSync('public/analytics.js', 'utf8');
  assert.match(src, /sparkSvg\(data\.distOverTime\.map\(d => d\.avg\), 'var\(--accent\)', 800, 120, true\)/);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
