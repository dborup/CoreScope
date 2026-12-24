/**
 * #1547: a packet's detail, opened from a row of the Packets list, shows the
 * observation that row shows. A grouped row shows its header (the longest
 * path, of equal ones the first heard); a flat row is one observation. A
 * detail opened with no row and no `obs` shows the first heard observation,
 * the first of GET /api/packets/{hash}, which lists them first heard first.
 *
 * Part 1 tests rowObservationId(), the pure helper. Part 2 drives the real
 * packets.js init() and its real delegated row handler in a vm sandbox (as
 * test-1578-packets-live-tie.js does) and reads the observation the detail
 * opened on from the URL it writes (?obs=, the selected observation).
 *
 * Usage: node test-issue-1547-row-observation.js
 *        PACKETS_JS=<path> node test-issue-1547-row-observation.js
 */
'use strict';
const vm = require('vm');
const fs = require('fs');
const assert = require('assert');

const PACKETS_JS = process.env.PACKETS_JS || 'public/packets.js';

let passed = 0, failed = 0;
const queue = [];
function test(name, fn) { queue.push([name, fn]); }
async function runQueue() {
  for (const [name, fn] of queue) {
    try { await fn(); passed++; console.log('  ✅ ' + name); }
    catch (e) { failed++; console.log('  ❌ ' + name + ': ' + e.message); }
  }
}
async function settle() {
  for (let i = 0; i < 120; i++) await Promise.resolve();
}
const noop = () => {};

// One packet heard three times, as GET /api/packets/{hash} lists it (first
// heard first): A first (1 hop), B second (2 hops, the longest: the header),
// C last with the earliest clock (1 hop).
const HASH = '1547aa0000000001';
const T = '2026-12-24T10:00:0';
const OBS = [
  { id: 41, observer_id: 'obsA', observer_name: 'A', path_json: '["AA"]', snr: 1, rssi: -90, timestamp: T + '5.000Z' },
  { id: 42, observer_id: 'obsB', observer_name: 'B', path_json: '["BB","B2"]', snr: 2, rssi: -80, timestamp: T + '6.000Z' },
  { id: 43, observer_id: 'obsC', observer_name: 'C', path_json: '["CC"]', snr: 3, rssi: -70, timestamp: T + '1.000Z' },
];
const BASE = { hash: HASH, payload_type: 4, route_type: 1, decoded_json: '{}', raw_hex: '1100', first_seen: T + '1.000Z' };
// The grouped row (groupByHash=true): the header's fields.
const GROUPED = Object.assign({}, BASE, {
  id: 7, latest: T + '6.000Z', timestamp: T + '1.000Z', count: 3, observation_count: 3, observer_count: 3,
  observer_id: 'obsB', observer_name: 'B', path_json: '["BB","B2"]', snr: 2, rssi: -80,
});
// The flat list (expand=observations) nests them in the server's order.
const EXPANDED = Object.assign({}, GROUPED, { observations: OBS.map(o => Object.assign({}, o)) });
const DETAIL = { packet: Object.assign({}, GROUPED), observations: OBS.map(o => Object.assign({}, o)) };

function loadPage(opts) {
  const errors = [];
  const pages = {};
  const els = new Map();
  const urls = [];
  const api = (path) => {
    path = String(path);
    if (path.startsWith('/packets?')) {
      const flat = path.includes('expand=observations');
      return Promise.resolve({ packets: [Object.assign({}, flat ? EXPANDED : GROUPED)], total: 1 });
    }
    if (path === '/packets/' + HASH) return Promise.resolve(JSON.parse(JSON.stringify(DETAIL)));
    return Promise.resolve({ packets: [], observations: [], messages: [], observers: [], total: 0 });
  };
  function makeEl(id) {
    const classes = new Set();
    const el = {
      id, tagName: 'DIV', innerHTML: '', textContent: '', value: '', checked: false,
      style: {}, dataset: {}, isConnected: true, children: [], rows: [], listeners: {},
      classList: {
        add: (c) => classes.add(c), remove: (c) => classes.delete(c),
        toggle: (c, on) => (on === undefined ? (classes.has(c) ? classes.delete(c) : classes.add(c)) : (on ? classes.add(c) : classes.delete(c))),
        contains: (c) => classes.has(c),
      },
      addEventListener: (type, fn) => { (el.listeners[type] = el.listeners[type] || []).push(fn); },
      removeEventListener: noop,
      querySelector: () => null, querySelectorAll: () => [],
      appendChild: (c) => { el.children.push(c); return c; },
      insertBefore: (c) => { el.children.push(c); return c; },
      insertAdjacentHTML: noop,
      removeChild: noop, remove: noop, replaceChildren: noop,
      setAttribute: (k, v) => { el.dataset[k] = v; }, getAttribute: () => null,
      removeAttribute: noop, hasAttribute: () => false,
      closest: () => null, focus: noop, blur: noop, scrollIntoView: noop,
      getBoundingClientRect: () => ({ width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0 }),
      offsetWidth: 0, offsetHeight: 0, scrollWidth: 0, clientWidth: 0,
    };
    return el;
  }
  function el(id) {
    if (!els.has(id)) els.set(id, makeEl(id));
    return els.get(id);
  }
  const location = {
    _hash: '#/packets',
    get hash() { return this._hash; },
    set hash(v) { this._hash = v; },
    search: '', pathname: '/', href: 'http://localhost/', origin: 'http://localhost',
  };
  const stubComponent = {
    init: noop, register: noop, setSelected: noop, offChange: noop,
    getRegionParam: () => '', getAreaParam: () => '', getParam: () => '',
    getSelected: () => [], get: () => null,
    onChange: (fn) => fn,
    unhidden: (_t, fn) => { if (typeof fn === 'function') fn(); },
  };
  const storage = { 'meshcore-time-window': '0' };
  const ctx = {
    window: {
      addEventListener: noop, removeEventListener: noop, dispatchEvent: noop,
      innerWidth: opts.width || 1200, innerHeight: 900, location,
      HopDisplay: { renderHop: () => '', renderPathSymbolsLegend: () => '', _showFromBtn: noop },
      // Hop names are not under test; expanding a row resolves them.
      HopResolver: { resolve: () => ({}), init: noop, ready: () => true },
    },
    document: {
      readyState: 'complete',
      body: { classList: { add: noop, remove: noop, toggle: noop, contains: () => false }, appendChild: noop },
      createElement: () => makeEl('created'),
      head: { appendChild: noop },
      getElementById: (id) => el(id),
      addEventListener: noop, removeEventListener: noop,
      querySelector: () => null,
      querySelectorAll: () => [],
    },
    console: { log: noop, warn: noop, debug: noop, info: noop,
      error: (...a) => { errors.push(a.map(String).join(' ')); } },
    Date, Math, Array, Object, String, Number, JSON, RegExp, Error, TypeError, RangeError,
    Infinity, NaN, Map, Set, Promise, URLSearchParams, parseInt, parseFloat, isNaN, isFinite,
    encodeURIComponent, decodeURIComponent,
    setTimeout: noop, clearTimeout: noop, setInterval: noop, clearInterval: noop,
    requestAnimationFrame: noop, cancelAnimationFrame: noop,
    fetch: () => Promise.resolve({ ok: true, json: () => Promise.resolve({}) }),
    performance: { now: () => Date.now() },
    localStorage: {
      getItem: (k) => (Object.prototype.hasOwnProperty.call(storage, k) ? storage[k] : null),
      setItem: (k, v) => { storage[k] = String(v); }, removeItem: (k) => { delete storage[k]; },
    },
    location,
    history: { state: null, replaceState: (_s, _t, url) => { urls.push(url); location._hash = url; }, pushState: noop },
    CustomEvent: class CustomEvent {},
    api,
    invalidateApiCache: noop,
    onWS: noop, offWS: noop, debouncedOnWS: (fn) => fn,
    debounce: (fn) => fn,
    registerPage: (name, page) => { pages[name] = page; },
    RegionFilter: stubComponent,
    AreaFilter: stubComponent,
    TableResponsive: { register: noop, unhidden: (_t, fn) => { if (typeof fn === 'function') fn(); } },
    makeColumnsResizable: noop,
    CLIENT_TTL: {},
  };
  ctx.window.document = ctx.document;
  vm.createContext(ctx);
  for (const f of ['public/payload-labels.js', 'public/roles.js', 'public/app.js', 'public/packet-helpers.js', 'public/table-sort.js']) {
    vm.runInContext(fs.readFileSync(f, 'utf8'), ctx, { filename: f });
    for (const k of Object.keys(ctx.window)) ctx[k] = ctx.window[k];
  }
  ctx.TableSort.init = () => ({ getState: () => ({ column: 'time', direction: 'desc' }), destroy: noop });
  ctx.makeColumnsResizable = noop;
  ctx.api = ctx.window.api = api;
  ctx.offWS = noop;
  ctx.debouncedOnWS = (fn) => fn;
  ctx.registerPage = (name, page) => { pages[name] = page; };
  ctx.history = ctx.window.history = ctx.history;
  vm.runInContext(fs.readFileSync(PACKETS_JS, 'utf8'), ctx, { filename: PACKETS_JS });
  return { page: pages.packets, app: el('app'), el, errors, urls, testApi: ctx.window._packetsTestAPI };
}

async function start(opts) {
  const s = loadPage(opts || {});
  s.page.init(s.app, null);
  await settle();
  assert.deepStrictEqual(s.errors, [], 'init ran without errors');
  return s;
}

// Activates the row the page rendered for entry idx, as a click on it does.
async function clickRow(s, dataset) {
  // Each render wires the tbody it builds; the stub keeps one element, so
  // the latest handler is the live one.
  const handlers = s.el('pktBody').listeners.click || [];
  assert.ok(handlers.length >= 1, 'the delegated row handler is wired');
  const row = { dataset };
  handlers[handlers.length - 1]({ type: 'click', target: { closest: (sel) => (sel === 'tr[data-action]' ? row : null) } });
  await settle();
}

function lastObs(s) {
  const url = s.urls[s.urls.length - 1] || '';
  const m = /[?&]obs=([^&]+)/.exec(url);
  return { url, obs: m ? m[1] : null };
}

console.log('\n=== #1547 a detail opened from a row shows that row\'s observation ===');

// ── Part 1: rowObservationId ────────────────────────────────────────────
test('rowObservationId: a grouped row loaded from the API names the first heard observation with its observer and path', () => {
  const { testApi } = loadPage({});
  assert.strictEqual(testApi.rowObservationId(Object.assign({}, GROUPED), OBS), 42);
});

test('rowObservationId: of two observations with the row\'s observer and path, the first heard (listed first)', () => {
  const { testApi } = loadPage({});
  const twice = [OBS[0], Object.assign({}, OBS[1], { id: 44 }), OBS[2], Object.assign({}, OBS[1], { id: 45 })];
  assert.strictEqual(testApi.rowObservationId(Object.assign({}, GROUPED), twice), 44);
});

test('rowObservationId: a row that knows its header id (client sort, live frame) uses it', () => {
  const { testApi } = loadPage({});
  const row = Object.assign({}, GROUPED, { _headerObsId: 43, observer_id: 'obsC', path_json: '["CC"]' });
  assert.strictEqual(testApi.rowObservationId(row, OBS), 43);
});

test('rowObservationId: a flat row is its own observation, even when another has its observer and path', () => {
  const { testApi } = loadPage({});
  const dup = OBS.concat([Object.assign({}, OBS[0], { id: 46 })]);
  const flatRow = testApi.observationPacket(Object.assign({}, BASE), dup[3]);
  assert.strictEqual(testApi.rowObservationId(flatRow, dup), 46);
});

test('rowObservationId: no row, no observations, or no match gives undefined (the detail shows the first heard)', () => {
  const { testApi } = loadPage({});
  assert.strictEqual(testApi.rowObservationId(undefined, OBS), undefined);
  assert.strictEqual(testApi.rowObservationId(Object.assign({}, GROUPED), []), undefined);
  assert.strictEqual(testApi.rowObservationId(Object.assign({}, GROUPED, { observer_id: 'nobody' }), OBS), undefined);
});

// ── Part 2: the real row handler ────────────────────────────────────────
test('a grouped row (desktop, expands) opens the detail on its header observation, not the first heard', async () => {
  const s = await start({ width: 1200 });
  await clickRow(s, { action: 'toggle-select', value: HASH, hash: HASH, entryIdx: '0' });
  const { url, obs } = lastObs(s);
  // Expanding sorts the children (Observer: the earliest clock first, C)
  // and the row then heads with its first child; the detail follows it.
  assert.ok(url.startsWith('#/packets/' + HASH), 'detail URL: ' + url);
  assert.strictEqual(obs, '43', 'the expanded row heads with C (43): ' + url);
});

test('a grouped row on a phone (select-hash) opens the detail on the header the row shows', async () => {
  const s = await start({ width: 375 });
  await clickRow(s, { action: 'select-hash', value: HASH, hash: HASH, entryIdx: '0' });
  const { url, obs } = lastObs(s);
  assert.strictEqual(obs, '42', 'the row shows B (42), the longest path: ' + url);
});

test('a flat row opens the detail on its own observation', async () => {
  const s = await start({ width: 1200 });
  const toggle = s.el('fGroup').listeners.click || [];
  assert.ok(toggle.length >= 1, 'Group by Hash toggle wired');
  toggle[toggle.length - 1]();
  await settle();
  // The flat row of observation 43 (C), wherever the list sort put it.
  const idx = s.testApi._displayedIds().indexOf(43);
  assert.ok(idx >= 0, 'observation 43 has a flat row: ' + s.testApi._displayedIds());
  await clickRow(s, { action: 'select-hash', value: HASH, hash: HASH, entryIdx: String(idx), id: '43' });
  const { url, obs } = lastObs(s);
  assert.strictEqual(obs, '43', 'the flat row of observation 43: ' + url);
});

(async () => {
  await runQueue();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
