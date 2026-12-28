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
  // The detail's Copy Link button and the row of observation 43 in its table.
  const copyBtn = makeEl('copy');
  copyBtn.dataset.packetHash = HASH;
  const obsRow = makeEl('obsRow');
  obsRow.dataset.obsId = '43';
  const makeDetail = () => Object.assign(makeEl('created'), {
    querySelector: (sel) => (sel === '.copy-link-btn' ? copyBtn : null),
    querySelectorAll: (sel) => (sel === '.detail-obs-row' ? [obsRow] : []),
  });
  const location = {
    _hash: opts.hash || '#/packets',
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
  // A test passes opts.storage to share one localStorage across two page
  // loads, as a browser keeps it across a restart.
  const storage = opts.storage || {};
  if (!('meshcore-time-window' in storage)) storage['meshcore-time-window'] = '0';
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
      createElement: () => makeDetail(),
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
    // The entry's state is kept like a browser keeps it (#1735): opts.state
    // is what Back, Forward or a reload hands back.
    history: { state: opts.state === undefined ? null : opts.state, replaceState: (st, _t, url) => { ctx.history.state = st; if (url !== undefined) { urls.push(url); location._hash = url; } }, pushState: noop },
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
  for (const f of ['public/payload-labels.js', 'public/roles.js', 'public/app.js', 'public/packet-helpers.js', 'public/table-sort.js', 'public/link-margin.js']) {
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
  return { page: pages.packets, app: el('app'), el, errors, urls, ctx, copyBtn, obsRow, testApi: ctx.window._packetsTestAPI };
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
  // First heard (the default) keeps the folded row's header, B, the
  // longest path; the detail follows it.
  assert.ok(url.startsWith('#/packets/' + HASH), 'detail URL: ' + url);
  assert.strictEqual(obs, '42', 'the expanded row still heads with B (42): ' + url);
});

test('a grouped row expanded under a saved Observer sort opens the detail on its first child', async () => {
  const s = await start({ width: 1200, storage: { 'meshcore-obs-sort': 'observer' } });
  await clickRow(s, { action: 'toggle-select', value: HASH, hash: HASH, entryIdx: '0' });
  const { url, obs } = lastObs(s);
  // Observer: the earliest clock first, C; the row heads with it.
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

// Copy Link (#812 M4): the observation of the row is not a pick, so the link
// stays the shared packet link; one the reader picked keeps ?obs=.
async function copyLink(s) {
  const calls = [];
  s.ctx.window.PacketShare = { copyURL: (hash, opts) => { calls.push({ hash, obs: opts.obs }); return 'url'; } };
  s.ctx.window.copyToClipboard = noop;
  const handlers = s.copyBtn.listeners.click || [];
  assert.ok(handlers.length >= 1, 'the Copy Link button is wired');
  handlers[handlers.length - 1]();
  assert.strictEqual(calls.length, 1);
  // A cold ?obs= open hands the id over as a number (#1735 reloads).
  return calls[0].obs == null ? null : String(calls[0].obs);
}

for (const [width, action] of [[1200, 'toggle-select'], [375, 'select-hash']]) {
  test('Copy Link at ' + width + ' px: a detail opened from a grouped row names no observation, a picked one does', async () => {
    const s = await start({ width });
    s.el('mobileDetailSheet').querySelector = () => s.el('sheetContent');
    await clickRow(s, { action, value: HASH, hash: HASH, entryIdx: '0' });
    assert.strictEqual(lastObs(s).obs, '42', 'the detail shows the row\'s observation');
    assert.strictEqual(await copyLink(s), null, 'opened from the row');
    const pick = s.obsRow.listeners.click;
    pick[pick.length - 1]();
    await settle();
    assert.strictEqual(await copyLink(s), '43', 'picked in the detail');
    await clickRow(s, { action: 'select-hash', value: HASH, hash: HASH, entryIdx: '0' });
    assert.strictEqual(await copyLink(s), null, 'opened from the row again');
  });
}

// ── #1735: Copy Link after Back, Forward and reload ─────────────────────
// A row open writes ?obs=<the row's observation> and marks the entry in
// history.state. Back, Forward and a reload hand the entry's state back,
// so the detail opens on the row's observation again and Copy Link still
// hands out the share link. A pasted ?obs= link has no state: a pick.
// The same page opened again at an entry's address and state, as Back,
// Forward or a reload does.
async function openAt(opts) {
  const r = loadPage(opts);
  r.el('mobileDetailSheet').querySelector = () => r.el('sheetContent');
  r.page.init(r.app, HASH);
  await settle();
  assert.deepStrictEqual(r.errors, [], 'init ran without errors');
  return r;
}
function reopen(s, width) {
  return openAt({ width, hash: s.urls[s.urls.length - 1], state: s.ctx.history.state });
}
for (const [width, action] of [[1200, 'toggle-select'], [375, 'select-hash']]) {
  test('#1735 at ' + width + ' px: a row open survives Back/reload: the row\'s observation, and Copy Link the share link', async () => {
    const s = await start({ width });
    s.el('mobileDetailSheet').querySelector = () => s.el('sheetContent');
    await clickRow(s, { action, value: HASH, hash: HASH, entryIdx: '0' });
    assert.strictEqual(lastObs(s).obs, '42');
    assert.strictEqual(s.ctx.history.state && s.ctx.history.state.packetsRowObs, '42', 'the entry is marked as a row open');
    const r = await reopen(s, width);
    assert.strictEqual(lastObs(r).obs, '42', 'the detail opens on the row\'s observation again: ' + lastObs(r).url);
    assert.strictEqual(await copyLink(r), null, 'Copy Link hands out the share link');
    // And once more (Forward after Back, a second reload).
    const r2 = await reopen(r, width);
    assert.strictEqual(lastObs(r2).obs, '42');
    assert.strictEqual(await copyLink(r2), null);
  });
  test('#1735 at ' + width + ' px: an observation picked after the row open is a pick after a reload', async () => {
    const s = await start({ width });
    s.el('mobileDetailSheet').querySelector = () => s.el('sheetContent');
    await clickRow(s, { action, value: HASH, hash: HASH, entryIdx: '0' });
    const pick = s.obsRow.listeners.click;
    pick[pick.length - 1]();
    await settle();
    assert.strictEqual(lastObs(s).obs, '43');
    assert.ok(!(s.ctx.history.state && 'packetsRowObs' in s.ctx.history.state), 'the row mark is gone: ' + JSON.stringify(s.ctx.history.state));
    const r = await reopen(s, width);
    assert.strictEqual(lastObs(r).obs, '43');
    assert.strictEqual(await copyLink(r), '43', 'Copy Link names the picked observation');
  });
  test('#1735 at ' + width + ' px: a pasted ?obs= link (no state) still counts as a pick', async () => {
    const r = await openAt({ width, hash: '#/packets/' + HASH + '?obs=42' });
    assert.strictEqual(lastObs(r).obs, '42');
    assert.strictEqual(await copyLink(r), '42');
    assert.ok(!(r.ctx.history.state && 'packetsRowObs' in r.ctx.history.state), 'a pasted link is not marked');
  });
}
test('#1735: a mark for another observation than the address names is a pick', async () => {
  const r = await openAt({ hash: '#/packets/' + HASH + '?obs=43', state: { packetsRowObs: '42' } });
  assert.strictEqual(lastObs(r).obs, '43');
  assert.strictEqual(await copyLink(r), '43');
});
test('#1735: the row mark keeps the entry\'s other state (the View Path modal mark, #180)', async () => {
  const s = await start({ state: { packetPathModal: 'e1' } });
  await clickRow(s, { action: 'toggle-select', value: HASH, hash: HASH, entryIdx: '0' });
  assert.deepStrictEqual(JSON.parse(JSON.stringify(s.ctx.history.state)), { packetPathModal: 'e1', packetsRowObs: '42' });
  const pick = s.obsRow.listeners.click;
  pick[pick.length - 1]();
  await settle();
  assert.deepStrictEqual(JSON.parse(JSON.stringify(s.ctx.history.state)), { packetPathModal: 'e1' });
});

// ── Part 3: the First heard order (the default) ─────────────────────────
// What the row shows and lists: its header id, and the children's ids.
function shown(s) {
  const g = s.testApi._getPackets()[0];
  return { header: g._headerObsId != null ? g._headerObsId : s.testApi.rowObservationId(g, OBS),
    observer: g.observer_id, children: (g._children || []).map(c => c.id) };
}
async function expandToggle(s) {
  await s.testApi.pktToggleGroup(HASH);
  await settle();
}

test('with nothing saved the order is First heard, before and after a restart, and nothing is written', async () => {
  const storage = {};
  for (const run of ['before', 'after']) {
    const s = await start({ width: 1200, storage });
    assert.strictEqual(s.el('fObsSort').value, 'first-heard', run + ' restart: dropdown');
    await expandToggle(s);
    const r = shown(s);
    assert.deepStrictEqual(r.children, [41, 42, 43], run + ' restart: children first heard first');
    assert.strictEqual(r.header, 42, run + ' restart: header is the folded row\'s (B, longest path)');
    assert.strictEqual('meshcore-obs-sort' in storage, false, run + ' restart: the default is not stored as a choice');
  }
});

test('a saved choice is kept, also the old default Observer when the user chose it', async () => {
  for (const [saved, want] of [['observer', [43, 41, 42]], ['path-desc', [42, 41, 43]], ['chrono-desc', [42, 41, 43]]]) {
    const storage = { 'meshcore-obs-sort': saved };
    const s = await start({ width: 1200, storage });
    assert.strictEqual(s.el('fObsSort').value, saved, saved + ': dropdown');
    await expandToggle(s);
    assert.deepStrictEqual(shown(s).children, want, saved + ': children');
    assert.strictEqual(storage['meshcore-obs-sort'], saved, saved + ': stored value unchanged');
  }
});

test('choosing First heard is saved and lists a group first heard first', async () => {
  const storage = { 'meshcore-obs-sort': 'observer' };
  const s = await start({ width: 1200, storage });
  await expandToggle(s);
  const sel = s.el('fObsSort');
  sel.value = 'first-heard';
  for (const fn of sel.listeners.change || []) await fn.call(sel);
  await settle();
  assert.strictEqual(storage['meshcore-obs-sort'], 'first-heard');
  assert.deepStrictEqual(shown(s).children, [41, 42, 43]);
  assert.strictEqual(shown(s).header, 42);
});

for (const width of [768, 1280]) {
  test('expand and fold at ' + width + ' px do not change the observation the row shows (First heard)', async () => {
    const s = await start({ width });
    const before = shown(s);
    assert.strictEqual(before.observer, 'obsB');
    await expandToggle(s);
    const open = shown(s);
    await expandToggle(s);
    const folded = shown(s);
    assert.strictEqual(open.observer, 'obsB', 'expanded');
    assert.strictEqual(open.header, 42, 'expanded header id');
    assert.strictEqual(folded.observer, 'obsB', 'folded again');
    assert.strictEqual(folded.header, 42, 'folded header id');
  });
}

test('a live observation of an expanded group goes last under First heard, and the header stays the longest path', async () => {
  const s = await start({ width: 1200 });
  await expandToggle(s);
  const g = s.testApi._getPackets()[0];
  // A newer reception (id 50) with an equally long path as B: B was heard first.
  s.testApi.mergeLiveObservation(g, { hash: HASH, observation_id: 50, observer_id: 'obsD', observer_name: 'D',
    path_json: '["DD","D2"]', snr: 9, rssi: -60, timestamp: T + '9.000Z' });
  assert.deepStrictEqual(g._children.map(s.testApi.observationIdOf), [41, 42, 43, 50]);
  assert.strictEqual(g.observer_id, 'obsB');
});

test('a live observation without an id (an older server) goes after the fetched ones, in order of arrival', async () => {
  const s = await start({ width: 1200 });
  await expandToggle(s);
  const g = s.testApi._getPackets()[0];
  const frame = { hash: HASH, snr: 9, rssi: -60, timestamp: T + '9.000Z' };
  s.testApi.mergeLiveObservation(g, { ...frame, observer_id: 'obsD', observer_name: 'D', path_json: '["DD"]' });
  s.testApi.mergeLiveObservation(g, { ...frame, observer_id: 'obsE', observer_name: 'E', path_json: '["EE"]', observation_id: 50 });
  assert.deepStrictEqual(g._children.map(c => c.observer_id), ['obsA', 'obsB', 'obsC', 'obsD', 'obsE']);
  assert.strictEqual(g.observer_id, 'obsB', 'the header stays the longest path');
});

(async () => {
  await runQueue();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
