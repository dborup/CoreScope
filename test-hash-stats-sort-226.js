/* test-hash-stats-sort-226.js
 *
 * #226: the Hash Stats adopters table sorted by the wrong column (its column
 * map missed Role, so each header read the cell to its left), compared Last
 * Seen as "5m ago" text, could only sort ascending, had no state or
 * indicator, and lost the order at the next filter click. #2052 replaced the
 * adopters table with "Nodes by hash size"; the same contract is pinned here
 * on that table, on the REAL analytics.js in a vm:
 * - each column sorts by its own value, in both directions, and the column's
 *   own cell texts come out in that order (ties keep the API order);
 * - Last advert follows the timestamps, not the "x ago" text; Kommune sorts
 *   by the name it shows; Postnummer by its code as a number (555 < 800 <
 *   877 < 5000, which text order gets wrong); a row without the value (no
 *   advert, no place, an unknown size) is last either way;
 * - the sorted header flips the direction, another header starts text (and
 *   evidence, strongest first) ascending, numbers and times descending;
 *   aria-sort and the arrow mark the sorted column only, and the headers are
 *   the columns in cell order;
 * - the sort is in the URL as hssort=/hsdir= (URL only), the default
 *   direction left out; an unknown value is the default and never reaches
 *   markup.
 * The clicks themselves (a filter click keeps the sort) run in a browser in
 * test-issue-1788-one-byte-nodes-e2e.js.
 */
'use strict';

const vm = require('vm');
const fs = require('fs');
const assert = require('assert');

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ✅ ' + name); }
  catch (e) { failed++; console.log('  ❌ ' + name + ': ' + (e && e.message || e)); }
}

const NOW = Date.now();
const iso = (msAgo) => new Date(NOW - msAgo).toISOString();
const MIN = 60 * 1000, HOUR = 60 * MIN, DAY = 24 * HOUR;
const place = (code, name) => ({ code, name });

// Every column orders these differently from the input order and from each
// other. Kommune's code order (0101, 0461, 0561, 0751, 0860) is not its name
// order; Postnummer's text order ("5000" < "555" < "800" < "8000" < "877")
// is not its number order; Last advert's text order is not its time order.
const NODES = [
  { pubkey: 'aa', name: 'delta', role: 'repeater', hashSize: 2, evidence: 'confirmed', adverts: 7, lastAdvert: iso(2 * HOUR), kommune: place('0101', 'København'), postnummer: place('877', 'København C') },
  { pubkey: 'bb', name: 'Alpha', role: 'companion', hashSize: 3, adverts: 30, lastAdvert: iso(10 * MIN), kommune: place('0751', 'Aarhus'), postnummer: place('8000', 'Aarhus C') },
  { pubkey: 'cc', name: 'charlie', role: 'room', hashSize: 1, evidence: 'suspected', adverts: 4, lastAdvert: iso(DAY), kommune: place('0860', 'Hjørring'), postnummer: place('800', 'Høje Taastrup') },
  { pubkey: 'dd', name: 'bravo', role: 'sensor', hashSize: 0, evidence: 'confirmed', adverts: 100, lastAdvert: '', kommune: null, postnummer: null },
  { pubkey: 'ee', name: 'echo', role: '', hashSize: 2, evidence: 'suspected', adverts: 9, lastAdvert: iso(45 * 1000), kommune: place('0561', 'Esbjerg'), postnummer: place('555', 'Scanning') },
  { pubkey: 'ff', name: 'Foxtrot', role: 'repeater', hashSize: 1, evidence: 'unknown', adverts: 7, lastAdvert: iso(3 * DAY), kommune: place('0461', 'Odense'), postnummer: place('5000', 'Odense C') },
];
const INPUT_ORDER = NODES.map((n) => n.pubkey);

// Expected row order (by pubkey) per column and direction.
const EXPECTED = {
  name: { asc: ['bb', 'dd', 'cc', 'aa', 'ee', 'ff'], desc: ['ff', 'ee', 'aa', 'cc', 'dd', 'bb'] },
  role: { asc: ['bb', 'aa', 'ff', 'cc', 'dd', 'ee'], desc: ['ee', 'dd', 'cc', 'aa', 'ff', 'bb'] },
  hashSize: { asc: ['cc', 'ff', 'aa', 'ee', 'bb', 'dd'], desc: ['bb', 'aa', 'ee', 'cc', 'ff', 'dd'] },
  evidence: { asc: ['aa', 'dd', 'cc', 'ee', 'bb', 'ff'], desc: ['bb', 'ff', 'cc', 'ee', 'aa', 'dd'] },
  kommune: { asc: ['bb', 'ee', 'cc', 'aa', 'ff', 'dd'], desc: ['ff', 'aa', 'cc', 'ee', 'bb', 'dd'] },
  postnummer: { asc: ['ee', 'cc', 'aa', 'ff', 'bb', 'dd'], desc: ['bb', 'ff', 'aa', 'cc', 'ee', 'dd'] },
  adverts: { asc: ['cc', 'aa', 'ff', 'ee', 'bb', 'dd'], desc: ['dd', 'bb', 'ee', 'aa', 'ff', 'cc'] },
  lastAdvert: { asc: ['ff', 'cc', 'aa', 'bb', 'ee', 'dd'], desc: ['ee', 'bb', 'aa', 'cc', 'ff', 'dd'] },
};

function env(hash) {
  const ctx = {
    window: { addEventListener() {}, removeEventListener() {}, dispatchEvent() {} },
    document: {
      readyState: 'complete', body: { appendChild() {} }, head: { appendChild() {} },
      createElement: () => ({ style: {}, setAttribute() {}, appendChild() {} }),
      getElementById: () => null, addEventListener() {}, querySelectorAll: () => [], querySelector: () => null,
      documentElement: { style: {}, getAttribute: () => null, setAttribute() {} },
    },
    console: { log() {}, warn() {}, error() {} }, Date, Math, Array, Object, String, Number, JSON, RegExp, Intl,
    Error, TypeError, parseInt, parseFloat, isNaN, isFinite, encodeURIComponent, decodeURIComponent,
    setTimeout: () => 0, clearTimeout() {}, setInterval: () => 0, clearInterval() {},
    requestAnimationFrame: () => 0, cancelAnimationFrame() {},
    performance: { now: () => 0 }, Map, Set, Promise, URLSearchParams, Infinity, NaN,
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    location: { hash: hash || '#/analytics?tab=hashsizes' },
    history: { state: null, replaceState(st, _t, url) { ctx.history.state = st; ctx.location.hash = url; } },
    CustomEvent: class CustomEvent {}, getComputedStyle: () => ({ getPropertyValue: () => '' }),
    registerPage() {}, fetch: async () => ({ ok: true, json: async () => ({}) }),
  };
  vm.createContext(ctx);
  const load = (f) => { vm.runInContext(fs.readFileSync(f, 'utf8'), ctx); for (const k of Object.keys(ctx.window)) ctx[k] = ctx.window[k]; };
  load('public/roles.js');
  load('public/url-state.js');
  try { load('public/app.js'); } catch (e) { /* DOM-only tail */ }
  ctx.registerPage = () => {};
  load('public/analytics.js');
  const view = ctx._analyticsHashNodeView;
  assert.ok(view && typeof view.sort === 'function', '_analyticsHashNodeView.sort not exposed');
  assert.strictEqual(typeof ctx.timeAgo, 'function', 'app.js timeAgo not loaded');
  return { ctx, view };
}

const E = env();
const keys = (rows) => Array.from(rows, (r) => r.pubkey);
const strip = (s) => s.replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim();
// The section's headers as [{ col, attrs, text }], in markup order.
function headers(html) {
  const out = [];
  const re = /<th([^>]*data-hash-sort="([^"]*)"[^>]*)>([\s\S]*?)<\/th>/g;
  let m;
  while ((m = re.exec(html))) out.push({ col: m[2], attrs: m[1], text: strip(m[3]) });
  return out;
}
const state = (sort, dir) => ({ hs: 'all', role: 'all', ev: 'all', sort, dir });

console.log('\n=== #226 on Nodes by hash size: each column sorts by its own value, both directions ===');
for (const col of Object.keys(EXPECTED)) {
  for (const dir of ['asc', 'desc']) {
    test(col + ' ' + dir + ': rows and the column\'s own cells come out in order', () => {
      const sorted = E.view.sort(NODES, col, dir);
      assert.deepStrictEqual(keys(sorted), EXPECTED[col][dir], 'row order');
      const byKey = Object.fromEntries(NODES.map((n) => [n.pubkey, n]));
      assert.deepStrictEqual(sorted.map((r) => E.view.cellText(r, col)), EXPECTED[col][dir].map((pk) => E.view.cellText(byKey[pk], col)), 'cells of ' + col);
    });
  }
}

test('the sort does not change the API list it is given', () => {
  const copy = NODES.slice();
  E.view.sort(copy, 'adverts', 'desc');
  assert.deepStrictEqual(keys(copy), INPUT_ORDER);
});

test('Last advert follows the timestamps, not the "x ago" text; no advert is last both ways', () => {
  for (const dir of ['asc', 'desc']) {
    const sorted = E.view.sort(NODES, 'lastAdvert', dir);
    assert.strictEqual(sorted[sorted.length - 1].lastAdvert, '', dir + ': the row without an advert is not last');
    const ts = sorted.slice(0, -1).map((r) => Date.parse(r.lastAdvert));
    for (let i = 1; i < ts.length; i++) assert.ok(dir === 'asc' ? ts[i - 1] <= ts[i] : ts[i - 1] >= ts[i], dir + ': ' + JSON.stringify(ts));
    const text = sorted.map((r) => E.view.cellText(r, 'lastAdvert'));
    assert.notDeepStrictEqual(text.slice(0, -1), text.slice(0, -1).slice().sort(), 'the fixture must tell time from text');
  }
});

test('Kommune sorts by the name it shows, not by the code', () => {
  const shown = E.view.sort(NODES, 'kommune', 'asc').map((r) => E.view.cellText(r, 'kommune'));
  assert.deepStrictEqual(shown, ['Aarhus', 'Esbjerg', 'Hjørring', 'København', 'Odense', '—']);
});

test('Postnummer sorts by its code as a number: 3-digit postnumre before 4-digit ones', () => {
  const shown = E.view.sort(NODES, 'postnummer', 'asc').map((r) => E.view.cellText(r, 'postnummer'));
  assert.deepStrictEqual(shown, ['555 Scanning', '800 Høje Taastrup', '877 København C', '5000 Odense C', '8000 Aarhus C', '—']);
});

test('no sort, "none" and unknown columns keep the API order', () => {
  for (const col of [undefined, null, 'none', 'bogus', '__proto__', 'constructor']) {
    assert.deepStrictEqual(keys(E.view.sort(NODES, col, 'desc')), INPUT_ORDER, String(col));
  }
});

test('ties keep the API order in both directions', () => {
  const tie = [{ pubkey: 'x', adverts: 3 }, { pubkey: 'y', adverts: 3 }, { pubkey: 'z', adverts: 3 }];
  assert.deepStrictEqual(keys(E.view.sort(tie, 'adverts', 'asc')), ['x', 'y', 'z']);
  assert.deepStrictEqual(keys(E.view.sort(tie, 'adverts', 'desc')), ['x', 'y', 'z']);
});

console.log('\n=== #226: headers ===');

test('the headers are the columns in cell order, each with its label', () => {
  const h = headers(E.view.sectionHtml(state('none', 'asc'), false));
  assert.deepStrictEqual(h.map((x) => x.col), Array.from(E.view.columns, (c) => c.key));
  assert.deepStrictEqual(h.map((x) => x.text.replace(/[⇅↑↓]/g, '').trim()), ['Node', 'Role', 'Hash size', 'Evidence', 'Kommune', 'Postnummer', 'Adverts', 'Last advert']);
});

test('aria-sort and the arrow mark the sorted column only', () => {
  for (const [col, dir, aria, arrow] of [['adverts', 'desc', 'descending', '↓'], ['kommune', 'asc', 'ascending', '↑']]) {
    const h = headers(E.view.sectionHtml(state(col, dir), false));
    const sorted = h.filter((x) => /aria-sort="(ascending|descending)"/.test(x.attrs));
    assert.deepStrictEqual(sorted.map((x) => x.col), [col]);
    assert.ok(sorted[0].attrs.indexOf('aria-sort="' + aria + '"') >= 0, sorted[0].attrs);
    assert.ok(/sort-active/.test(sorted[0].attrs), 'no sort-active class');
    assert.ok(sorted[0].text.indexOf(arrow) >= 0, 'no ' + arrow + ' arrow: ' + sorted[0].text);
    for (const x of h.filter((y) => y.col !== col)) {
      assert.ok(/aria-sort="none"/.test(x.attrs) && !/sort-active/.test(x.attrs) && x.text.indexOf('⇅') >= 0, x.col + ' marked');
    }
  }
});

console.log('\n=== #226: clicks ===');

test('numeric and time headers start descending; text and evidence headers ascending', () => {
  for (const col of ['hashSize', 'postnummer', 'adverts', 'lastAdvert']) {
    assert.deepStrictEqual(Object.assign({}, E.view.nextSort({ col: 'none', dir: 'asc' }, col)), { col, dir: 'desc' }, col);
  }
  for (const col of ['name', 'role', 'evidence', 'kommune']) {
    assert.deepStrictEqual(Object.assign({}, E.view.nextSort({ col: 'adverts', dir: 'desc' }, col)), { col, dir: 'asc' }, col);
  }
});

test('the sorted header flips its direction, both ways', () => {
  assert.deepStrictEqual(Object.assign({}, E.view.nextSort({ col: 'adverts', dir: 'desc' }, 'adverts')), { col: 'adverts', dir: 'asc' });
  assert.deepStrictEqual(Object.assign({}, E.view.nextSort({ col: 'adverts', dir: 'asc' }, 'adverts')), { col: 'adverts', dir: 'desc' });
});

test('evidence ascending lists the strongest evidence first', () => {
  const shown = E.view.sort(NODES, 'evidence', 'asc').map((r) => E.view.cellText(r, 'evidence'));
  assert.deepStrictEqual(shown, ['Confirmed', 'Confirmed', 'Suspected', 'Suspected', 'Unknown', 'Unknown']);
});

console.log('\n=== #226: URL ===');

const params = (hash) => Object.fromEntries(new URLSearchParams(hash.split('?')[1] || ''));
function rendered(hash) {
  const e = env(hash);
  const el = { innerHTML: '', querySelector: () => null };
  e.ctx._analyticsRenderHashSizes(el, { total: 0, distribution: {}, distributionByRepeaters: {}, hourly: [], topHops: [], nodes: NODES });
  return { hash: e.ctx.location.hash, html: el.innerHTML };
}

test('hssort=/hsdir= open the table sorted; the default direction is left out of the URL', () => {
  const desc = rendered('#/analytics?tab=hashsizes&hssort=lastAdvert&hsdir=desc');
  assert.deepStrictEqual(params(desc.hash), { tab: 'hashsizes', hssort: 'lastAdvert', hsdir: 'desc' });
  assert.ok(/data-hash-sort="lastAdvert"[^>]*aria-sort="descending"/.test(desc.html), 'header does not show the deep-linked sort');
  const asc = rendered('#/analytics?tab=hashsizes&hssort=name&hsdir=asc');
  assert.deepStrictEqual(params(asc.hash), { tab: 'hashsizes', hssort: 'name' });
});

test('an unknown column is the default and drops the direction', () => {
  assert.deepStrictEqual(params(rendered('#/analytics?tab=hashsizes&hssort=bogus&hsdir=desc').hash), { tab: 'hashsizes' });
});

test('hostile sort values never reach the markup', () => {
  const evil = encodeURIComponent('x"><img src=x onerror=alert(1)>');
  const r = rendered('#/analytics?tab=hashsizes&hssort=' + evil + '&hsdir=' + evil);
  assert.ok(r.html.indexOf('onerror') < 0, 'value echoed into the markup');
  assert.deepStrictEqual(params(r.hash), { tab: 'hashsizes' });
});

console.log('\n' + passed + ' passed, ' + failed + ' failed');
if (failed) {
  console.log('test-hash-stats-sort-226.js: FAIL');
  process.exit(1);
}
console.log('test-hash-stats-sort-226.js: PASS');
