/**
 * #1849: Analytics leftovers from the v0.2.15 reviews.
 *
 * Point 1: the Distance tab's "Average Distance Over Time" chart is fluid:
 * as wide as its box at every width, 120 px high, its stroke not scaled.
 * The small Overview sparkline keeps its fixed 120 x 32 px.
 *
 * Point 2: the Overview card's Relay Airtime Share caption and the user
 * guide say what cmd/server/relay_airtime_share.go counts, in the words
 * the Airtime tab of PR #1839 (#1805) uses: the repeaters identified in the
 * heard paths and the ones still ahead on a known route. A repeater whose
 * short prefix fits several repeaters counts only when the neighbour graph
 * picks one (cmd/ingestor/path_resolver.go resolveHopWithContext), so the
 * text says that instead of "is not counted". The prefix index holds only
 * repeaters and room servers (cmd/ingestor/neighbor_builder.go
 * isRelayRole): a prefix shared with companions or sensors needs no
 * neighbour evidence, so the text says "several repeaters", not "nodes".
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

test('the Overview sparkline stays fixed (#1849 M2)', () => {
  const src = fs.readFileSync('public/analytics.js', 'utf8');
  assert.match(src, /<div class="stat-spark">\$\{sparkSvg\(rf\.packetsPerHour\.map\(h=>h\.count\), 'var\(--accent\)'\)\}<\/div>/, 'the Overview card calls sparkSvg with the defaults');
  const calls = src.match(/sparkSvg\([^\n]*\)/g).filter((c) => !c.startsWith('sparkSvg(data, color'));
  assert.strictEqual(calls.filter((c) => /,\s*true\)/.test(c)).length, 1, 'only the Distance chart is fluid');
});

test('the Distance tab asks for the fluid chart', () => {
  const src = fs.readFileSync('public/analytics.js', 'utf8');
  assert.match(src, /sparkSvg\(data\.distOverTime\.map\(d => d\.avg\), 'var\(--accent\)', 800, 120, true\)/);
});

// The words for the same score (Airtime tab, #1805), the prefix rule as
// the ingestor's resolver applies it.
const SAME_WORDS = [
  'different repeaters we could identify in the paths the observers heard',
  'For a packet sent along a known route, the repeaters still ahead in its path count too, seen or not',
  'a repeater whose short prefix fits several repeaters counts only when its neighbours in the path show which one it is',
  'The sender\'s own transmission is not counted',
];
const caption = ctx._analyticsRelayAirtimeCaption;

test('the Relay Airtime Share caption is exposed for tests', () => {
  assert.strictEqual(typeof caption, 'string');
});

test('the caption says what the score counts, in the Airtime tab\'s words', () => {
  const c = String(caption);
  for (const w of SAME_WORDS) assert.ok(c.toLowerCase().includes(w.toLowerCase()), 'missing: ' + w);
  assert.ok(!/that forwarded the packet/.test(c), 'no "repeaters that forwarded the packet"');
  assert.ok(!/fits several nodes/.test(c), 'the prefix index holds repeaters only, not every node (neighbor_builder.go isRelayRole)');
  assert.ok(!/is not counted, and/.test(c), 'an ambiguous prefix can count (resolveHopWithContext)');
  assert.ok(c.includes('Not comparable across meshes'), 'keeps the preset caveat');
});

test('the Overview card shows the caption', () => {
  const src = fs.readFileSync('public/analytics.js', 'utf8');
  assert.ok(!src.includes('distinct repeaters that forwarded the packet'), 'the old text is gone from analytics.js');
  assert.match(src, /Relay Airtime Share<\/h3>\s*<p class="text-muted"[^>]*>\$\{esc\(RELAY_AIRTIME_CAPTION\)\}<\/p>/);
});

test('the user guide says the same', () => {
  const md = fs.readFileSync('docs/user-guide/analytics.md', 'utf8');
  const overview = md.slice(md.indexOf('- **Relay Airtime Share:**'), md.indexOf('## RF / Signal'));
  assert.ok(overview.length > 0, 'the Overview part of the guide');
  for (const w of SAME_WORDS) assert.ok(overview.toLowerCase().includes(w.toLowerCase()), 'guide missing: ' + w);
  assert.ok(!/repeaters that forwarded it/.test(md), 'no "repeaters that forwarded it"');
  assert.ok(!/fits several nodes/.test(md), 'no "fits several nodes" anywhere in the guide');
});

test('the Airtime part of the guide gives the same prefix rule', () => {
  const md = fs.readFileSync('docs/user-guide/analytics.md', 'utf8');
  const start = md.indexOf('\n## Airtime');
  const airtime = md.slice(start, md.indexOf('\n## ', start + 1));
  assert.ok(start >= 0 && airtime.length > 0, 'the Airtime part of the guide');
  assert.ok(airtime.includes(SAME_WORDS[2]), 'Airtime guide missing: ' + SAME_WORDS[2]);
  assert.ok(!/prefix fits several \w+ is not counted/.test(airtime), 'an ambiguous prefix can count (resolveHopWithContext)');
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
