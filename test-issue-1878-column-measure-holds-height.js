/**
 * #1878 — the column resizer moved a page scrolled past a table.
 *
 * makeColumnsResizable (public/app.js) gives a new table fixed layout and,
 * without saved widths, measures its columns with nowrap. A table whose
 * cells wrap (Analytics > Areas on a phone) is shorter for that moment, and
 * the browser pulls a page scrolled past it up and leaves it there: a
 * reader 785 px down Areas at 375x560 was at 695 px after a theme-refresh
 * redraw (measured). The table's box now keeps its height meanwhile
 * (withBoxHeightHeld). Drives the real public/app.js (vm.createContext)
 * with a fake table; test-issue-1878-lists-survive-refresh-e2e.js checks
 * the place in a browser.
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

function makeAppSandbox() {
  const ctx = {
    window: { addEventListener: () => {}, dispatchEvent: () => {} },
    document: {
      readyState: 'complete',
      createElement: () => ({ id: '', textContent: '', innerHTML: '', style: {} }),
      head: { appendChild: () => {} },
      getElementById: () => null,
      addEventListener: () => {},
      querySelectorAll: () => [],
      querySelector: () => null,
      documentElement: { style: {} },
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
    requestAnimationFrame: () => {},
    getComputedStyle: () => ({ getPropertyValue: () => '' }),
  };
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync('public/payload-labels.js', 'utf8'), ctx);
  vm.runInContext(fs.readFileSync('public/roles.js', 'utf8'), ctx);
  vm.runInContext(fs.readFileSync('public/app.js', 'utf8'), ctx);
  return ctx;
}

(async () => {
  console.log('\n=== #1878 the column resizer\'s measure does not move the page ===');

  // On a phone the Areas tables wrap; the resizer gives a new table fixed
  // layout and measures it with nowrap, which made it shorter for a moment,
  // and the browser pulled a reader scrolled past it up (785 -> 695 px at
  // 375x560 on a theme-refresh redraw, measured). makeColumnsResizable runs
  // both with the table's box held at its height (withBoxHeightHeld).
  await testAsync('#1878 withBoxHeightHeld: the table\'s box keeps its height while fn runs, and gets its own min-height back', async () => {
    const ctx = makeAppSandbox();
    assert.strictEqual(typeof ctx.withBoxHeightHeld, 'function', 'app.js has withBoxHeightHeld');
    const box = { offsetHeight: 412, style: { minHeight: '3px' } };
    const table = { parentElement: box };
    let seen = null;
    assert.strictEqual(ctx.withBoxHeightHeld(table, () => { seen = box.style.minHeight; return 7; }), 7, 'fn\'s result');
    assert.strictEqual(seen, '412px', 'held at its height while fn runs');
    assert.strictEqual(box.style.minHeight, '3px', 'its own min-height back');
    assert.throws(() => ctx.withBoxHeightHeld(table, () => { throw new Error('x'); }), /x/);
    assert.strictEqual(box.style.minHeight, '3px', 'back after a throw too');
    assert.strictEqual(ctx.withBoxHeightHeld({ parentElement: null }, () => 1), 1, 'no box: fn only');
    assert.strictEqual(ctx.withBoxHeightHeld({ parentElement: {} }, () => 2), 2, 'a box without style (a test fake): fn only');
  });

  await testAsync('#1878 makeColumnsResizable: fixed layout and the measure happen with the box held', async () => {
    const ctx = makeAppSandbox();
    const box = { offsetHeight: 300, clientWidth: 360, style: { minHeight: '' } };
    const log = [];
    const th = (w) => ({ dataset: {}, style: {}, get scrollWidth() { log.push('measure@' + box.style.minHeight); return w; }, appendChild() {} });
    const ths = [th(40), th(60)];
    const tstyle = {};
    Object.defineProperty(tstyle, 'tableLayout', { set(v) { log.push(v + '@' + box.style.minHeight); }, get() { return ''; } });
    const table = {
      parentElement: box, dataset: {}, style: tstyle, isConnected: true,
      querySelector: (sel) => (sel === 'thead' ? { querySelectorAll: () => ths } : sel === 'tbody' ? { rows: [], children: [] } : null),
      querySelectorAll: () => [],
    };
    ctx.document.querySelector = () => table;
    ctx.document.createElement = () => ({ className: '', addEventListener() {}, style: {} });
    ctx.makeColumnsResizable('#t', 'k-1878');
    assert.ok(log.includes('fixed@300px'), 'fixed layout with the box held: ' + log.join(' '));
    assert.ok(log.filter((x) => x.indexOf('measure@') === 0).every((x) => x === 'measure@300px'), 'measured with the box held: ' + log.join(' '));
    assert.strictEqual(box.style.minHeight, '', 'the box gets its own min-height back');
  });

  console.log(`
${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
})();
