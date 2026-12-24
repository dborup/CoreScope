#!/usr/bin/env node
/* Guard for tests/dagi-perf-reference.js, the reference workload the #1002
 * M2 table and M3 choropleth perf steps time next to their own work (#1490).
 *
 *   - the logged ratio is the best decode + draw over the lowest reference
 *     of the layer, so the same page on a host k times slower or faster
 *     logs the same ratio, and a page twice as slow logs twice it (the
 *     arithmetic; that the reference follows a real host is measured, not
 *     tested here);
 *   - a stall can only add time: one in a draw or in references does not
 *     move the ratio while one run of each is clean;
 *   - the reference uses no app code, only the browser's DOM: it runs here
 *     against a recording fake document, builds one path per shape, forces
 *     one layout and removes what it added;
 *   - the verdict: the M3 choropleth fails when the ratio passes its limit
 *     per layer, or the work passes the fixed limit (the outer ceiling).
 *     Against the clean CI readings in tests/dagi-perf-ci-readings.json
 *     every reading passes, and the same readings with the work doubled
 *     fail on every runner, the fastest and the slowest included;
 *   - both suites use this one helper, not copies of it.
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const perf = require('./tests/dagi-perf-reference');
const ci = require('./tests/dagi-perf-ci-readings.json');

const M3 = 'test-issue-1002-m3-dagi-choropleth-e2e.js';
const M2 = 'test-issue-1002-m2-dagi-comparison-e2e.js';
const read = (f) => fs.readFileSync(path.join(__dirname, f), 'utf8');
const constant = (src, name) => {
  const m = src.match(new RegExp('const ' + name + ' = (\\d+);'));
  assert(m, name + ' not found');
  return Number(m[1]);
};
// The M3 suite's fixed limits, the outer ceiling of its verdict.
const m3src = read(M3);
const CEILING = { kommune: constant(m3src, 'PERF_BUDGET_MS'), postnummer: constant(m3src, 'POSTNUMMER_BUDGET_MS') };
const LAYERS = ['kommune', 'postnummer'];
const m3Verdict = (layer, work, ref) => perf.verdict(layer, [{ work, ref }], { ratioLimit: perf.RATIO_LIMIT[layer], ceilingMs: CEILING[layer] });

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + e.message); }
}

// Three runs of one layer on a host k times slower, the draw w times slower.
const runs = (k, w) => [[300, 120], [240, 100], [260, 105]].map(([work, ref]) => ({ work: work * k * (w || 1), ref: ref * k }));

console.log('\n=== #1490 choropleth perf reference (tests/dagi-perf-reference.js) ===\n');

test('the ratio is the best decode + draw over the lowest reference of the layer', () => {
  assert.deepStrictEqual(perf.layerRatio(runs(1)), { work: 240, ref: 100, ratio: 2.4 });
});

test('a host 0.25x to 8x as fast logs the same ratio; a page twice as slow logs twice it', () => {
  for (const k of [0.25, 0.5, 1.5, 2, 4, 8]) {
    assert.ok(Math.abs(perf.layerRatio(runs(k)).ratio - 2.4) < 1e-9, 'host x' + k);
    assert.ok(Math.abs(perf.layerRatio(runs(k, 2)).ratio - 4.8) < 1e-9, 'page x2 on host x' + k);
  }
});

test('a stall in a draw or in references does not move the ratio while one run of each is clean', () => {
  const r = runs(1);
  r[0].work *= 5; r[2].work *= 3;     // stalls in two draws
  r[0].ref *= 4; r[2].ref *= 2;       // and in two references
  assert.strictEqual(perf.layerRatio(r).ratio, 2.4);
});

test('no runs is an error, not a ratio', () => {
  assert.throws(() => perf.layerRatio([]), /no runs/);
});

test('the reference uses only the DOM: one path per shape, building them and one forced layout inside the timing, removed after', () => {
  // The fake clock moves while each path is built and during the layout, so
  // a reference that starts its timing after the paths (and times only the
  // layout) or stops it before the layout reads short and fails (#1490).
  let t = 0;
  const calls = { paths: 0, layout: 0, removed: 0, appended: 0 };
  const el = (tag) => ({
    tag, style: {}, attrs: {},
    setAttribute(k, v) { this.attrs[k] = String(v); },
    appendChild(c) { if (c.tag === 'path') { calls.paths++; t += PATH_MS; assert.ok(/^M\d+ \d+(L\d+ \d+){11}z$/.test(c.attrs.d), c.attrs.d); } return c; },
    addEventListener() {},
    getBoundingClientRect() { calls.layout++; t += LAYOUT_MS; return { width: 375, height: 300 }; },
    remove() { calls.removed++; },
  });
  const doc = {
    createElement: el,
    createElementNS: (ns, tag) => { assert.strictEqual(ns, 'http://www.w3.org/2000/svg'); return el(tag); },
    body: { appendChild() { calls.appended++; } },
  };
  const PATH_MS = 3;                  // building a path is part of what is timed
  const LAYOUT_MS = 100;              // and so is the layout
  const clock = { now: () => (t += 7) };
  const src = perf.referenceWork.toString();
  const ms = new Function('document', 'performance', 'return (' + src + ')(40, 12);')(doc, clock);
  assert.strictEqual(ms, 7 + 40 * PATH_MS + LAYOUT_MS);
  assert.deepStrictEqual(calls, { paths: 40, layout: 1, removed: 1, appended: 1 });
  assert.ok(!/window|\bL\.|Dagi|Analytics/.test(src), 'the reference reaches into app code');
});

test('the verdict passes inside both limits and names each limit it fails', () => {
  const opts = { ratioLimit: 2.8, ceilingMs: 300 };
  assert.deepStrictEqual(perf.verdict('x', runs(1), opts), { work: 240, ref: 100, ratio: 2.4, fails: [] });
  // a slower page on the same host: over the ratio, under the ceiling
  const slow = perf.verdict('x', runs(1, 1.2), opts);
  assert.strictEqual(slow.fails.length, 1);
  assert.ok(/^x: best .* \/ lowest reference .* = 2\.880 > 2\.8 /.test(slow.fails[0]), slow.fails[0]);
  // the same page on a host 1.1x slower: the ratio holds, the ceiling does not
  const host = perf.verdict('x', runs(1.3), opts);
  assert.deepStrictEqual(host.fails, ['x: 312.0 ms > 300 ms (fixed limit)']);
  // no ratio limit: the ratio is still computed, only the ceiling judges
  const logged = perf.verdict('x', runs(1, 2), { ratioLimit: null, ceilingMs: 500 });
  assert.deepStrictEqual(logged, { work: 480, ref: 100, ratio: 4.8, fails: [] });
});

test(`the M3 ratio limits sit above every clean CI reading and below twice the lowest (${ci.readings.length} runs)`, () => {
  assert.ok(ci.readings.length >= 10, 'fewer than ten CI runs: ' + ci.readings.length);
  for (const layer of LAYERS) {
    const ratios = ci.readings.map((r) => r[layer].work / r[layer].ref);
    const lo = Math.min(...ratios), hi = Math.max(...ratios), lim = perf.RATIO_LIMIT[layer];
    assert.ok(hi < lim && lim < 2 * lo, `${layer}: clean ${lo.toFixed(3)}..${hi.toFixed(3)}, limit ${lim}`);
  }
});

test('every clean CI reading passes the M3 verdict (ratio and fixed limit)', () => {
  for (const r of ci.readings) for (const layer of LAYERS) {
    const v = m3Verdict(layer, r[layer].work, r[layer].ref);
    assert.deepStrictEqual(v.fails, [], 'run ' + r.run);
  }
});

test('a page twice as slow fails the M3 verdict on every CI runner seen, the fastest and the slowest included', () => {
  for (const layer of LAYERS) {
    const byRef = ci.readings.slice().sort((a, b) => a[layer].ref - b[layer].ref);
    const fastest = byRef[0], slowest = byRef[byRef.length - 1];
    for (const r of ci.readings) {
      const v = m3Verdict(layer, 2 * r[layer].work, r[layer].ref);
      assert.ok(v.fails.some((f) => /lowest reference/.test(f)), `${layer} run ${r.run}: doubled work passes the ratio`);
    }
    // On the fastest runner the fixed limit alone would let it pass.
    assert.ok(2 * fastest[layer].work <= CEILING[layer], `${layer}: the fixed limit already caught it on the fastest runner`);
    assert.ok(slowest[layer].ref > 1.6 * fastest[layer].ref, `${layer}: runners ${fastest[layer].ref}..${slowest[layer].ref} ms span too little to prove the point`);
  }
});

test('both suites use this one helper: the reference and the verdict, no copies', () => {
  const m2src = read(M2);
  for (const [f, src] of [[M3, m3src], [M2, m2src]]) {
    assert.ok(src.includes("require('./tests/dagi-perf-reference')"), f + ' does not require the helper');
    assert.ok(/perf\.referenceWork\b/.test(src) && /perf\.verdict\(/.test(src), f + ' does not time the reference and judge with perf.verdict');
    assert.ok(!/function referenceWork|function layerRatio|createElementNS/.test(src), f + ' carries its own copy of the reference');
  }
  assert.ok(/ratioLimit: perf\.RATIO_LIMIT\[layer\]/.test(m3src), 'the M3 suite does not judge by the ratio limit');
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
