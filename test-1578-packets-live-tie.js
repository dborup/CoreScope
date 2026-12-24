/**
 * #1578: grouped rows heard in the same second tie on `latest`. The server
 * breaks the tie by transmission id, the newest first (QueryGroupedPackets),
 * and the Packets page must too, so a live re-sort shows the order a reload
 * would.
 *
 * This drives the real packets.js init() and its real WebSocket handler (the
 * callback init() passes to debouncedOnWS) in a vm sandbox, as
 * test-881-packets-init-race.js does. The sort state comes from a TableSort
 * stub's getState(), as on the page; the comparators are the real ones from
 * table-sort.js.
 *
 * Usage: node test-1578-packets-live-tie.js
 *        PACKETS_JS=<path> node test-1578-packets-live-tie.js  (another packets.js)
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
  for (let i = 0; i < 80; i++) await Promise.resolve();
}

const noop = () => {};
const DAY = '2026-12-23T10:00:0';

// A grouped API row (groupByHash=true) as /api/packets returns it.
function row(hash, id, latest) {
  return {
    id, hash, latest, first_seen: latest, timestamp: latest,
    count: 1, observation_count: 1, observer_count: 1,
    observer_id: 'obs1', observer_name: 'Obs 1',
    payload_type: 4, route_type: 1, decoded_json: '{}', path_json: '[]',
  };
}

// A live frame as the server broadcasts it (cmd/server/store.go): `id` is the
// transmission's, observation_timestamp the new reception's time.
function frame(hash, id, firstSeen, receivedAt, observationId) {
  return {
    type: 'packet',
    data: {
      packet: {
        id, hash, first_seen: firstSeen, timestamp: firstSeen,
        observation_id: observationId, observation_timestamp: receivedAt,
        observer_id: 'obs2', path_json: '[]', payload_type: 4, route_type: 1,
        decoded_json: '{}', observation_count: 2,
      },
    },
  };
}

// The real packets page with `rows` as the packets fetch and `sortState` as
// the TableSort state. Returns the page, the captured WS handler and the
// packets test API.
function loadPage(rows, sortState) {
  let wsHandler = null;
  const errors = [];
  const pages = {};
  const els = new Map();
  const api = (path) => {
    if (String(path).startsWith('/packets?')) {
      return Promise.resolve({ packets: rows.map((r) => Object.assign({}, r)), total: rows.length });
    }
    return Promise.resolve({ packets: [], observations: [], messages: [], observers: [], total: 0 });
  };
  const debouncedOnWS = (fn) => { wsHandler = fn; return fn; };
  function makeEl(id) {
    const classes = new Set();
    const el = {
      id, tagName: 'DIV', innerHTML: '', textContent: '', value: '', checked: false,
      style: {}, dataset: {}, isConnected: true, children: [], rows: [],
      classList: {
        add: (c) => classes.add(c), remove: (c) => classes.delete(c),
        toggle: (c, on) => (on === undefined ? (classes.has(c) ? classes.delete(c) : classes.add(c)) : (on ? classes.add(c) : classes.delete(c))),
        contains: (c) => classes.has(c),
      },
      addEventListener: noop, removeEventListener: noop,
      querySelector: () => null, querySelectorAll: () => [],
      appendChild: (c) => { el.children.push(c); return c; },
      insertBefore: (c) => { el.children.push(c); return c; },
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
  // All time (0), so the fixed test date is never outside the window.
  const storage = { 'meshcore-time-window': '0' };
  const ctx = {
    window: {
      addEventListener: noop, removeEventListener: noop, dispatchEvent: noop,
      innerWidth: 1200, innerHeight: 900, location,
      HopDisplay: { renderHop: () => '', renderPathSymbolsLegend: () => '', _showFromBtn: noop },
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
    history: { replaceState: noop, pushState: noop },
    CustomEvent: class CustomEvent {},
    api,
    invalidateApiCache: noop,
    onWS: noop, offWS: noop, debouncedOnWS,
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
  // The real comparators; init() returns the sort state under test.
  ctx.TableSort.init = () => ({ getState: () => Object.assign({}, sortState), destroy: noop });
  ctx.makeColumnsResizable = noop;
  ctx.api = ctx.window.api = api;
  ctx.offWS = noop;
  ctx.debouncedOnWS = debouncedOnWS;
  ctx.registerPage = (name, page) => { pages[name] = page; };
  vm.runInContext(fs.readFileSync(PACKETS_JS, 'utf8'), ctx, { filename: PACKETS_JS });

  return {
    page: pages.packets,
    app: el('app'),
    errors,
    hashes: () => ctx.window._packetsTestAPI._packetHashes(),
    ws: async (msgs) => {
      assert.ok(wsHandler, 'init registered a WS handler');
      wsHandler(msgs);
      await settle();
    },
  };
}

async function start(rows, sortState) {
  const s = loadPage(rows, sortState);
  s.page.init(s.app, null);
  await settle();
  assert.deepStrictEqual(s.errors, [], 'init ran without errors');
  return s;
}

// Server order: latest DESC, id DESC. bb is the only row at second 4.
const SERVER_ROWS = [
  row('ee', 3, DAY + '6.000Z'),
  row('aa', 9, DAY + '5.000Z'),
  row('ff', 8, DAY + '5.000Z'),
  row('dd', 7, DAY + '5.000Z'),
  row('bb', 12, DAY + '4.000Z'),
];
// A new reception of bb at second 5 puts it in the tie, where its id (12)
// is the highest: a reload would list it first of the second-5 rows.
const BB_HEARD_AT_5 = frame('bb', 12, DAY + '4.000Z', DAY + '5.000Z', 101);
const AFTER_RELOAD = ['ee', 'bb', 'aa', 'ff', 'dd'];

console.log('\n=== #1578 packets: a live re-sort orders a tie by transmission id ===');

test('a live re-sort orders a tie as a reload does, by the Time column (the default) (#1578)', async () => {
  const s = await start(SERVER_ROWS, { column: 'time', direction: 'desc' });
  assert.deepStrictEqual(s.hashes(), ['ee', 'aa', 'ff', 'dd', 'bb'], 'loaded in server order');
  await s.ws([BB_HEARD_AT_5]);
  assert.deepStrictEqual(s.hashes(), AFTER_RELOAD, 'Time ↓ after the live frame');
});

test('a live re-sort orders a tie as a reload does, by no sort column (#1578)', async () => {
  const s = await start(SERVER_ROWS, { column: null, direction: 'desc' });
  assert.deepStrictEqual(s.hashes(), ['ee', 'aa', 'ff', 'dd', 'bb'], 'loaded in server order');
  await s.ws([BB_HEARD_AT_5]);
  assert.deepStrictEqual(s.hashes(), AFTER_RELOAD, 'no sort column after the live frame');
});

test('Time ascending reverses the whole order, ties too (#1578)', async () => {
  const s = await start(SERVER_ROWS, { column: 'time', direction: 'asc' });
  await s.ws([BB_HEARD_AT_5]);
  assert.deepStrictEqual(s.hashes(), AFTER_RELOAD.slice().reverse(), 'Time ↑ after the live frame');
});

test('Time sort treats …:05Z and …:05.000Z as one time and orders them by id (#1578)', async () => {
  // A lower id with the short form first, a higher id with the long form after.
  const rows = [
    row('ee', 3, DAY + '6.000Z'),
    row('xx', 4, DAY + '5Z'),
    row('yy', 6, DAY + '5.000Z'),
    row('bb', 5, DAY + '4.000Z'),
  ];
  const s = await start(rows, { column: 'time', direction: 'desc' });
  assert.deepStrictEqual(s.hashes(), ['ee', 'yy', 'xx', 'bb'], 'Time ↓ after the initial sort');
  // A new reception of bb (id 5) at …:05Z joins the tie between them.
  await s.ws([frame('bb', 5, DAY + '4.000Z', DAY + '5Z', 102)]);
  assert.deepStrictEqual(s.hashes(), ['ee', 'yy', 'bb', 'xx'], 'Time ↓ after the live frame');
});

runQueue().then(() => {
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
});
