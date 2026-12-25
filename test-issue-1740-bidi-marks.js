/**
 * #1740: a name from the network can hold invisible direction marks
 * (U+202A–U+202E embeddings and overrides, U+2066–U+2069 isolates). An
 * override turns the text after it, and a stray U+2069 closes an isolate
 * early, <bdi> included. The one place that removes them for display is the
 * global escapeHtml in public/app.js; an attribute whose value is read back
 * and compared with the stored name asks for the exact text instead.
 *
 * Loads the real public/app.js in a vm sandbox.
 * Usage: node test-issue-1740-bidi-marks.js
 *        APP_JS=<path> node test-issue-1740-bidi-marks.js   (another app.js)
 */
'use strict';
const vm = require('vm');
const fs = require('fs');
const assert = require('assert');

const APP_JS = process.env.APP_JS || 'public/app.js';

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ✅ ' + name); }
  catch (e) { failed++; console.log('  ❌ ' + name + ': ' + e.message); }
}

function loadApp() {
  const noop = () => {};
  const el = () => ({ style: {}, dataset: {}, classList: { add: noop, remove: noop, toggle: noop, contains: () => false },
    addEventListener: noop, appendChild: noop, setAttribute: noop, querySelector: () => null, querySelectorAll: () => [] });
  const store = {};
  const ctx = {
    window: { addEventListener: noop, dispatchEvent: noop, location: { hash: '', pathname: '/', search: '' },
      matchMedia: () => ({ matches: false, addEventListener: noop }) },
    document: { readyState: 'loading', documentElement: el(), body: el(), head: el(), createElement: el,
      getElementById: () => null, addEventListener: noop, querySelector: () => null, querySelectorAll: () => [] },
    localStorage: { getItem: k => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v); }, removeItem: k => { delete store[k]; } },
    navigator: { userAgent: 'node' }, location: { hash: '', pathname: '/', search: '' },
    fetch: () => new Promise(noop), console, setTimeout, clearTimeout, setInterval, clearInterval, URLSearchParams, performance,
  };
  ctx.self = ctx.window;
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(APP_JS, 'utf8'), ctx, { filename: APP_JS });
  assert.strictEqual(typeof ctx.escapeHtml, 'function', 'app.js defines a global escapeHtml');
  return ctx;
}

const app = loadApp();
const esc = app.escapeHtml;
const MARKS = ['\u202A', '\u202B', '\u202C', '\u202D', '\u202E', '\u2066', '\u2067', '\u2068', '\u2069'];

console.log('\n=== #1740: escapeHtml removes direction marks for display ===');

test('each embedding, override and isolate mark is removed', () => {
  for (const m of MARKS) {
    assert.strictEqual(esc('Node' + m + 'Name'), 'NodeName', 'U+' + m.charCodeAt(0).toString(16).toUpperCase());
  }
});

test('an override does not survive to turn the text after the name', () => {
  assert.strictEqual(esc('Repeater \u202Eevil\u202C OK'), 'Repeater evil OK');
});

test('a stray U+2069 cannot close the <bdi> around the name', () => {
  const html = '<bdi>' + esc('Alice\u2069\u202E 123') + '</bdi>';
  assert.strictEqual(html, '<bdi>Alice 123</bdi>');
});

test('a name that is only marks becomes empty, like a name without text', () => {
  assert.strictEqual(esc('\u202E\u2069\u2066'), '');
  assert.strictEqual(esc(''), '');
});

test('emoji, joiners and variation selectors are kept', () => {
  const s = 'Mesh 👨\u200D👩\u200D👧 ❤\uFE0F 🏳\uFE0F\u200D🌈 a\u200Cb';
  assert.strictEqual(esc(s), s);
});

test('right-to-left names and the LRM/RLM/ALM marks are kept', () => {
  for (const s of ['שלום רדיו', 'محطة الشبكة', 'Node \u200Fעברית\u200E 2', 'x\u061Cy']) {
    assert.strictEqual(esc(s), s);
  }
});

test('the five HTML characters are still escaped, with or without marks', () => {
  assert.strictEqual(esc('<a href="x">\u202E&\'</a>'), '&lt;a href=&quot;x&quot;&gt;&amp;&#39;&lt;/a&gt;');
});

test('null and non-strings behave as before', () => {
  assert.strictEqual(esc(null), '');
  assert.strictEqual(esc(undefined), '');
  assert.strictEqual(esc(0), '0');
  assert.strictEqual(esc(42), '42');
});

test('escapeHtml(s, true) keeps the exact name for an attribute that is read back', () => {
  assert.strictEqual(esc('Obs\u202E"1', true), 'Obs\u202E&quot;1');
  assert.strictEqual(esc(null, true), '');
});

console.log('\n=== #1740: attributes compared with the stored name keep the marks ===');

test('Packets observer filter values ask for the exact name', () => {
  const src = fs.readFileSync('public/packets.js', 'utf8');
  const lines = src.split('\n').filter(l => l.includes('data-filter-field="observer"'));
  assert.ok(lines.length >= 3, 'found the observer filter cells (' + lines.length + ')');
  for (const l of lines) {
    assert.match(l, /data-filter-value="\$\{escapeHtml\(obsNameOnly\([^)]*\) \|\| '', true\)\}"/, l.trim().slice(0, 120));
  }
});

console.log('\n=== #1740: cost on a long list ===');

test('30,000 names escape within budget', () => {
  const names = [];
  for (let i = 0; i < 30000; i++) names.push('Repeater ' + i + (i % 50 === 0 ? ' \u202Eevil' : ' Ålborg 📡'));
  for (let r = 0; r < 3; r++) for (const n of names) esc(n); // warm up
  let best = Infinity;
  for (let r = 0; r < 5; r++) {
    const t0 = process.hrtime.bigint();
    for (const n of names) esc(n);
    best = Math.min(best, Number(process.hrtime.bigint() - t0) / 1e6);
  }
  console.log('     30,000 names: ' + best.toFixed(2) + ' ms (best of 5)');
  assert.ok(best < 100, best.toFixed(2) + ' ms');
});

console.log('\n' + passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
