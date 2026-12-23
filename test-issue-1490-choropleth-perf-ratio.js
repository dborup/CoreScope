#!/usr/bin/env node
/* Guard for tests/dagi-choropleth-perf.js, the reference workload the #1002
 * M3 choropleth's perf step logs next to its decode + draw (#1490).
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
 *     one layout and removes what it added.
 */
'use strict';
const assert = require('assert');
const perf = require('./tests/dagi-choropleth-perf');

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + e.message); }
}

// Three runs of one layer on a host k times slower, the draw w times slower.
const runs = (k, w) => [[300, 120], [240, 100], [260, 105]].map(([work, ref]) => ({ work: work * k * (w || 1), ref: ref * k }));

console.log('\n=== #1490 choropleth perf reference (tests/dagi-choropleth-perf.js) ===\n');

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

test('the reference uses only the DOM: one path per shape, one forced layout inside the timing, removed after', () => {
  let t = 0;
  const calls = { paths: 0, layout: 0, removed: 0, appended: 0 };
  const el = (tag) => ({
    tag, style: {}, attrs: {},
    setAttribute(k, v) { this.attrs[k] = String(v); },
    appendChild(c) { if (c.tag === 'path') { calls.paths++; assert.ok(/^M\d+ \d+(L\d+ \d+){11}z$/.test(c.attrs.d), c.attrs.d); } return c; },
    addEventListener() {},
    getBoundingClientRect() { calls.layout++; t += LAYOUT_MS; return { width: 375, height: 300 }; },
    remove() { calls.removed++; },
  });
  const doc = {
    createElement: el,
    createElementNS: (ns, tag) => { assert.strictEqual(ns, 'http://www.w3.org/2000/svg'); return el(tag); },
    body: { appendChild() { calls.appended++; } },
  };
  const LAYOUT_MS = 100;              // the layout is part of what is timed
  const clock = { now: () => (t += 7) };
  const src = perf.referenceWork.toString();
  const ms = new Function('document', 'performance', 'return (' + src + ')(40, 12);')(doc, clock);
  assert.strictEqual(ms, 7 + LAYOUT_MS);
  assert.deepStrictEqual(calls, { paths: 40, layout: 1, removed: 1, appended: 1 });
  assert.ok(!/window|\bL\.|Dagi|Analytics/.test(src), 'the reference reaches into app code');
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
