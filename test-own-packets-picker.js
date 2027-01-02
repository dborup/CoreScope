/* test-own-packets-picker.js
 * #1232 M3 — unit tests for the shared "My packets" control
 * (public/own-packets-picker.js, window.OwnPacketsPicker), used by Live and
 * the Packets page, and for its use on the Packets page (packets.js
 * applyMineFilter, the row marker and the hash). The real modules run in vm
 * sandboxes; the picker gets a small fake DOM.
 */
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

let passed = 0, failed = 0;
const pending = [];
function test(name, fn) {
  const done = (e) => {
    if (e) { failed++; console.log('  ❌ ' + name + ': ' + (e && e.message)); }
    else { passed++; console.log('  ✅ ' + name); }
  };
  try {
    const r = fn();
    if (r && typeof r.then === 'function') pending.push(r.then(() => done(), done));
    else done();
  } catch (e) { done(e); }
}

// --- a fake DOM, just enough for the picker ---
function makeDom() {
  const doc = { activeElement: null };
  class El {
    constructor(tag) {
      this.tagName = String(tag).toUpperCase();
      this.children = [];
      this.parent = null;
      this.attrs = {};
      this.dataset = {};
      this.hidden = false;
      this.value = '';
      this.checked = false;
      this.id = '';
      this.className = '';
      this._text = '';
      this.listeners = {};
      const self = this;
      this.classList = {
        add(c) { const s = new Set(self.className.split(/\s+/).filter(Boolean)); s.add(c); self.className = [...s].join(' '); },
        remove(c) { self.className = self.className.split(/\s+/).filter((x) => x && x !== c).join(' '); },
        contains(c) { return self.className.split(/\s+/).includes(c); },
        toggle(c, on) { if (on === undefined) on = !this.contains(c); if (on) this.add(c); else this.remove(c); return on; },
      };
    }
    set textContent(t) { this.children = []; this._text = String(t); }
    get textContent() { return this._text + this.children.map((c) => c.textContent).join(''); }
    appendChild(c) { c.parent = this; this.children.push(c); return c; }
    remove() { if (this.parent) this.parent.children = this.parent.children.filter((c) => c !== this); this.parent = null; }
    setAttribute(k, v) { this.attrs[k] = String(v); }
    getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; }
    addEventListener(t, fn) { (this.listeners[t] = this.listeners[t] || []).push(fn); }
    dispatch(t, ev) { (this.listeners[t] || []).forEach((fn) => fn(Object.assign({ type: t, preventDefault() {} }, ev || {}))); }
    focus() { doc.activeElement = this; this.dispatch('focus'); }
    blur() { if (doc.activeElement === this) doc.activeElement = null; this.dispatch('blur'); }
    select() { this.selects = (this.selects || 0) + 1; }
    querySelectorAll(sel) {
      const cls = sel.replace(/^\./, '');
      const out = [];
      const walk = (n) => n.children.forEach((c) => { if (c.classList.contains(cls)) out.push(c); walk(c); });
      walk(this);
      return out;
    }
  }
  doc.createElement = (t) => new El(t);
  return { doc, El };
}

// The picker and the matcher in one sandbox, with a fake clock and fetch.
function loadPicker() {
  const { doc, El } = makeDom();
  const timers = [];
  const ctx = {
    window: {}, document: doc, console, Map, Set, Object, Array, String, Promise,
    encodeURIComponent,
    setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    clearTimeout: (id) => { if (timers[id - 1]) timers[id - 1].fn = null; },
  };
  vm.createContext(ctx);
  for (const f of ['public/own-packets.js', 'public/own-packets-picker.js']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, f), 'utf8'), ctx, { filename: f });
  }
  const runTimers = () => { while (timers.length) { const t = timers.shift(); if (t.fn) t.fn(); } };
  return { P: ctx.window.OwnPacketsPicker, O: ctx.window.OwnPackets, doc, El, runTimers };
}

const ME = 'a1' + 'b2c3d4e5f6'.repeat(6) + '18';
const OTHER = 'a1' + 'f'.repeat(62);
const STRANGER = '5c' + '0'.repeat(62);
const flush = () => new Promise((r) => setImmediate(r));

function params(obj) { return { get: (k) => (k in obj ? obj[k] : null) }; }
function store(obj) {
  return { get: (k) => (k in obj ? obj[k] : null), set: (k, v) => { obj[k] = v; }, remove: (k) => { delete obj[k]; } };
}

// Mounts a picker on fake elements. fetchJson answers per URL prefix and
// records every request.
function mountPicker(env, over) {
  const { P, El, runTimers } = env;
  const els = {
    wrap: new El('div'), input: new El('input'), dropdown: new El('div'),
    clearBtn: new El('button'), possibleRow: new El('span'), possibleCb: new El('input'),
  };
  const requests = [];
  const answers = Object.assign({
    '/api/nodes/search?q=': { nodes: [{ public_key: ME, name: 'Mia Pocket' }] },
    '/api/nodes/': { node: { public_key: ME, name: 'Mia Pocket' } },
  }, (over && over.answers) || {});
  const changes = [];
  const picker = P.mount(Object.assign({
    els,
    classes: { option: 'opt', active: 'act', group: 'grp', key: 'key' },
    idPrefix: 'o-',
    fetchJson: (url) => {
      requests.push(url);
      const k = Object.keys(answers).find((p) => url.startsWith(p));
      return Promise.resolve(k ? answers[k] : null);
    },
    myNodes: () => [{ pubkey: ME, name: 'Mia Pocket' }],
    onChange: (why) => changes.push(why),
  }, over && over.opts));
  return { picker, els, requests, changes, runTimers };
}

const advert = (key, name) => ({ type: 'ADVERT', pubKey: key, name });
const chan = (sender) => ({ type: 'CHAN', sender, text: sender + ': hi', channel: 'public' });
const dm = (src, dest) => ({ type: 'TXT_MSG', srcHash: src, destHash: dest });

console.log('\n=== own-packets-picker: readChoice (hash first, then storage) ===');
{
  const { P } = loadPicker();
  test('a valid ?mine= wins, lower-cased, with possible=1', () => {
    const c = P.readChoice(params({ mine: ME.toUpperCase(), possible: '1' }), store({ 'live-mine': STRANGER }));
    assert.deepStrictEqual([c.key, c.possible, c.fromHash], [ME, true, true]);
  });
  test('possible needs exactly 1', () => {
    assert.strictEqual(P.readChoice(params({ mine: ME, possible: 'true' }), null).possible, false);
  });
  test('an invalid ?mine= falls back to the saved choice', () => {
    const c = P.readChoice(params({ mine: 'abc' }), store({ 'live-mine': STRANGER, 'live-mine-possible': 'true' }));
    assert.deepStrictEqual([c.key, c.possible, c.fromHash], [STRANGER, true, false]);
  });
  test('without storage (the Packets page) only the link counts', () => {
    const c = P.readChoice(params({}), null);
    assert.deepStrictEqual([c.key, c.possible], [null, false]);
  });
  test('hashParams: mine and possible, empty when cleared', () => {
    const j = (x) => JSON.stringify(x);
    assert.strictEqual(j(P.hashParams({ public_key: ME }, true)), j([['mine', ME], ['possible', '1']]));
    assert.strictEqual(j(P.hashParams({ public_key: ME }, false)), j([['mine', ME], ['possible', '']]));
    assert.strictEqual(j(P.hashParams(null, true)), j([['mine', ''], ['possible', '']]));
  });
}

console.log('\n=== own-packets-picker: the control ===');
test('restore: shows the node, hides nothing it needs, no onChange', async () => {
  const env = loadPicker();
  const m = mountPicker(env, { opts: { initial: { key: ME, possible: true } } });
  assert.strictEqual(m.picker.node().public_key, ME);
  assert.strictEqual(m.picker.possible(), true);
  assert.strictEqual(m.els.possibleRow.hidden, false);
  assert.strictEqual(m.els.possibleCb.checked, true);
  assert.strictEqual(m.els.clearBtn.hidden, false);
  assert.ok(m.els.wrap.classList.contains('is-active'));
  assert.strictEqual(m.els.input.value, 'Mia Pocket');
  assert.deepStrictEqual(m.changes, []);
  await flush();
  // The namesake search for the name, answered: one search, then 'names'.
  assert.deepStrictEqual(m.requests, ['/api/nodes/search?q=Mia%20Pocket']);
  assert.deepStrictEqual(m.changes, ['names']);
});
test('nothing picked: option row and × hidden, no request', () => {
  const env = loadPicker();
  const m = mountPicker(env);
  assert.strictEqual(m.picker.node(), null);
  assert.strictEqual(m.els.possibleRow.hidden, true);
  assert.strictEqual(m.els.clearBtn.hidden, true);
  assert.deepStrictEqual(m.requests, []);
  assert.strictEqual(m.picker.matchPayload(advert(ME, 'x'), ''), null);
});
test('focus lists My Mesh; a mousedown picks; onChange pick and onPicked', () => {
  const env = loadPicker();
  let picked = 0;
  const m = mountPicker(env, { opts: { onPicked: () => picked++ } });
  m.els.input.focus();
  const opts = m.els.dropdown.querySelectorAll('.opt');
  assert.strictEqual(opts.length, 1);
  assert.strictEqual(opts[0].dataset.key, ME);
  assert.strictEqual(m.els.dropdown.querySelectorAll('.grp')[0].textContent, 'My Mesh');
  opts[0].dispatch('mousedown');
  assert.strictEqual(m.picker.node().public_key, ME);
  assert.deepStrictEqual(m.changes, ['pick']);
  assert.strictEqual(picked, 1);
  assert.strictEqual(m.els.possibleRow.hidden, false);
});
test('typing searches once after the delay and lists both groups', async () => {
  const env = loadPicker();
  const m = mountPicker(env, { answers: { '/api/nodes/search?q=': { nodes: [{ public_key: STRANGER, name: 'Bo' }] } } });
  m.els.input.focus();
  m.els.input.value = 'b';
  m.els.input.dispatch('input');
  m.els.input.value = 'bo';
  m.els.input.dispatch('input');
  m.runTimers();
  await flush();
  assert.deepStrictEqual(m.requests, ['/api/nodes/search?q=bo']);
  const keys = m.els.dropdown.querySelectorAll('.opt').map((o) => o.dataset.key);
  assert.deepStrictEqual(keys, [STRANGER]);
  // Arrow + Enter picks it.
  m.els.input.dispatch('keydown', { key: 'ArrowDown' });
  m.els.input.dispatch('keydown', { key: 'Enter' });
  assert.strictEqual(m.picker.node().public_key, STRANGER);
});
test('a full key + Enter picks that key', () => {
  const env = loadPicker();
  const m = mountPicker(env);
  m.els.input.focus();
  m.els.input.value = STRANGER.toUpperCase();
  m.els.input.dispatch('keydown', { key: 'Enter' });
  assert.strictEqual(m.picker.node().public_key, STRANGER);
});
// #2134: the Prefix Tool's place field keeps the keyboard focus after a
// pick with the keyboard; a pick with the mouse or a tap still lets go
// (no on-screen keyboard left open), and pages without the option as before.
test('keepFocusOnEnter: Enter picks and the focus stays in the field, the list closed', () => {
  const env = loadPicker();
  const m = mountPicker(env, { opts: { keepFocusOnEnter: true } });
  m.els.input.focus();
  m.runTimers();
  assert.strictEqual(m.els.dropdown.querySelectorAll('.opt').length, 1);
  m.els.input.dispatch('keydown', { key: 'ArrowDown' });
  const selects = m.els.input.selects;
  m.els.input.dispatch('keydown', { key: 'Enter' });
  assert.strictEqual(m.picker.node().public_key, ME);
  assert.strictEqual(env.doc.activeElement, m.els.input);
  assert.strictEqual(m.els.input.value, 'Mia Pocket');
  m.runTimers();
  // #2134 review N2: the refocus does not select the name (typing would
  // replace it); no list opens (asserted below).
  assert.strictEqual(m.els.input.selects, selects, 'the refocus selected the text');
  // The focus coming back does not open the list again.
  assert.strictEqual(m.els.dropdown.querySelectorAll('.opt').length, 0);
  assert.ok(m.els.dropdown.classList.contains('hidden'));
  assert.strictEqual(m.els.input.getAttribute('aria-expanded'), 'false');
});
test('keepFocusOnEnter: a full key + Enter keeps the focus too', () => {
  const env = loadPicker();
  const m = mountPicker(env, { opts: { keepFocusOnEnter: true } });
  m.els.input.focus();
  m.els.input.value = STRANGER;
  m.els.input.dispatch('keydown', { key: 'Enter' });
  assert.strictEqual(m.picker.node().public_key, STRANGER);
  assert.strictEqual(env.doc.activeElement, m.els.input);
});
test('keepFocusOnEnter: a mouse pick still lets go of the field', () => {
  const env = loadPicker();
  const m = mountPicker(env, { opts: { keepFocusOnEnter: true } });
  m.els.input.focus();
  m.els.dropdown.querySelectorAll('.opt')[0].dispatch('mousedown');
  assert.strictEqual(m.picker.node().public_key, ME);
  assert.strictEqual(env.doc.activeElement, null);
});
test('without keepFocusOnEnter an Enter pick lets go of the field as before', () => {
  const env = loadPicker();
  const m = mountPicker(env);
  m.els.input.focus();
  m.els.input.dispatch('keydown', { key: 'ArrowDown' });
  m.els.input.dispatch('keydown', { key: 'Enter' });
  assert.strictEqual(m.picker.node().public_key, ME);
  assert.strictEqual(env.doc.activeElement, null);
});
test('the option and × change the state and call onChange', () => {
  const env = loadPicker();
  const m = mountPicker(env, { opts: { initial: { key: ME, possible: false } } });
  m.els.possibleCb.checked = true;
  m.els.possibleCb.dispatch('change');
  assert.strictEqual(m.picker.possible(), true);
  m.els.clearBtn.dispatch('click');
  assert.strictEqual(m.picker.node(), null);
  assert.deepStrictEqual(m.changes.filter((c) => c !== 'names'), ['possible', 'clear']);
  assert.strictEqual(m.els.possibleRow.hidden, true);
});
test('storage: a pick and the option are saved; none without storage', () => {
  const env = loadPicker();
  const saved = {};
  const m = mountPicker(env, { opts: { storage: store(saved) } });
  m.picker.set(ME, 'Mia Pocket');
  m.picker.setPossible(true);
  assert.deepStrictEqual(saved, { 'live-mine': ME, 'live-mine-possible': 'true' });
  m.picker.set(null);
  assert.ok(!('live-mine' in saved));
});

console.log('\n=== own-packets-picker: matching ===');
test('possible needs the opt-in; exact always', () => {
  const env = loadPicker();
  const m = mountPicker(env, { opts: { initial: { key: ME } } });
  assert.strictEqual(m.picker.matchPayload(advert(ME, 'Mia Pocket'), ''), 'exact');
  assert.strictEqual(m.picker.matchPayload(dm('a1', '5c'), ''), null);
  m.picker.setPossible(true);
  assert.strictEqual(m.picker.matchPayload(dm('a1', '5c'), ''), 'possible');
  assert.strictEqual(m.picker.matchPayload(dm('5c', '5c'), ''), null);
});
test('name: possible until the namesake search answers, then name', async () => {
  const env = loadPicker();
  const m = mountPicker(env, { opts: { initial: { key: ME, possible: true } } });
  assert.strictEqual(m.picker.matchPayload(chan('Mia Pocket'), ''), 'possible');
  await flush();
  assert.strictEqual(m.picker.matchPayload(chan('Mia Pocket'), ''), 'name');
  assert.strictEqual(m.picker.state().namesakesChecked, true);
});
test('a namesake (search or advert) downgrades the name match', async () => {
  const env = loadPicker();
  const m = mountPicker(env, { opts: { initial: { key: ME, possible: true } },
    answers: { '/api/nodes/search?q=': { nodes: [{ public_key: ME, name: 'Mia Pocket' }, { public_key: OTHER, name: 'Mia Pocket' }] } } });
  await flush();
  assert.strictEqual(m.picker.matchPayload(chan('Mia Pocket'), ''), 'possible');
  const env2 = loadPicker();
  const m2 = mountPicker(env2, { opts: { initial: { key: ME } } });
  await flush();
  assert.strictEqual(m2.picker.matchPayload(chan('Mia Pocket'), ''), 'name');
  m2.picker.noteAdvert(STRANGER, 'Mia Pocket');
  assert.strictEqual(m2.picker.matchPayload(chan('Mia Pocket'), ''), null);
});
test('a full search page leaves the name unsure', async () => {
  const env = loadPicker();
  const ten = Array.from({ length: 10 }, (_, i) => ({ public_key: (i === 0 ? ME : STRANGER.slice(0, 62) + String(i).padStart(2, '0')), name: i === 0 ? 'Mia Pocket' : 'Mia Pocket ' + i }));
  const m = mountPicker(env, { opts: { initial: { key: ME } }, answers: { '/api/nodes/search?q=': { nodes: ten } } });
  await flush();
  assert.strictEqual(m.picker.state().nameUnsure, true);
  assert.strictEqual(m.picker.matchPayload(chan('Mia Pocket'), ''), null);
});
test('an unknown name is looked up once, then its namesakes', async () => {
  const env = loadPicker();
  const m = mountPicker(env, { opts: { initial: { key: STRANGER }, myNodes: () => [] },
    answers: { '/api/nodes/': { node: { public_key: STRANGER, name: 'Bo' } }, '/api/nodes/search?q=': { nodes: [] } } });
  await flush(); await flush();
  assert.deepStrictEqual(m.requests, ['/api/nodes/' + STRANGER, '/api/nodes/search?q=Bo']);
  assert.strictEqual(m.picker.node().name, 'Bo');
});
test('a left page drops late answers', async () => {
  const env = loadPicker();
  let alive = true;
  const m = mountPicker(env, { opts: { initial: { key: ME }, isAlive: () => alive } });
  alive = false;
  await flush();
  assert.deepStrictEqual(m.changes, []);
});

console.log('\n=== own-packets-picker: filterRows (the Packets table) ===');
function rowsFor(list) { return list.map((d, i) => ({ id: i, decoded_json: JSON.stringify(d) })); }
function decodedOf(row) { if (row._p === undefined) row._p = JSON.parse(row.decoded_json); return row._p; }
test('keeps the matching rows and marks each match', () => {
  const env = loadPicker();
  const m = mountPicker(env, { opts: { initial: { key: ME } } });
  const rows = rowsFor([advert(ME, 'x'), advert(OTHER, 'y'), dm('a1', '5c'), { type: 'ACK' }, { type: 'ANON_REQ', srcPubKey: ME, destHash: '5c' }]);
  const ids = (out) => JSON.stringify(out.map((r) => [r.id, r._mineMatch]));
  let out = env.P.filterRows(rows, m.picker, decodedOf);
  assert.strictEqual(ids(out), JSON.stringify([[0, 'exact'], [4, 'exact']]));
  m.picker.setPossible(true);
  out = env.P.filterRows(rows, m.picker, decodedOf);
  assert.strictEqual(ids(out), JSON.stringify([[0, 'exact'], [2, 'possible'], [4, 'exact']]));
});
test('the marker is constant text with the theme class', () => {
  const { P } = loadPicker();
  assert.strictEqual(P.MAYBE_CLASS, 'mine-maybe');
  assert.ok(/^<span class="mine-maybe" title="[^"<>]+">maybe<\/span>$/.test(P.MAYBE_HTML), P.MAYBE_HTML);
});
test('perf: 30,000 rows filter in < 150 ms with no request', () => {
  const env = loadPicker();
  const m = mountPicker(env, { opts: { initial: { key: ME, possible: true } } });
  const kinds = [advert(ME, 'Mia'), advert(STRANGER, 'Bo'), dm('a1', '5c'), dm('5c', '5c'), chan('Mia Pocket'), chan('Bo'), { type: 'ACK' },
    { type: 'ANON_REQ', srcPubKey: STRANGER, destHash: 'a1' }, { type: 'PATH', srcHash: '5c', destHash: '00' }, { type: 'GRP_TXT' }];
  const rows = [];
  for (let i = 0; i < 30000; i++) rows.push({ id: i, decoded_json: JSON.stringify(kinds[i % kinds.length]) });
  env.P.filterRows(rows, m.picker, decodedOf); // parses once per row (cached), as getParsedDecoded does
  const before = m.requests.length;
  const t0 = process.hrtime.bigint();
  const out = env.P.filterRows(rows, m.picker, decodedOf);
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  console.log('     30,000 rows: ' + ms.toFixed(1) + ' ms, kept ' + out.length);
  assert.strictEqual(m.requests.length, before, 'no request while filtering');
  // Per 10 rows: my advert, my-byte DM, my channel message (possible until
  // the namesake search answers) and an ANON_REQ to my byte.
  assert.strictEqual(out.length, 12000);
  assert.ok(ms < 150, ms + ' ms');
});

console.log('\n=== Packets page: applyMineFilter, the hash, the row marker ===');
let fetchCalls = 0;
function loadPacketsApi() {
  const env = loadPicker();
  const ctx = {
    window: { addEventListener() {}, removeEventListener() {}, dispatchEvent() {}, innerWidth: 1200, PacketFilter: null,
      OwnPackets: env.O, OwnPacketsPicker: env.P },
    document: {
      readyState: 'complete',
      createElement: () => ({ style: {}, appendChild() {}, setAttribute() {}, addEventListener() {},
        querySelectorAll: () => [], querySelector: () => null, classList: { add() {}, remove() {}, contains: () => false } }),
      head: { appendChild() {} }, getElementById: () => null, addEventListener() {}, removeEventListener() {},
      querySelectorAll: () => [], querySelector: () => null, body: { appendChild() {} },
    },
    console, Date, Infinity, Math, Array, Object, String, Number, JSON, RegExp, Error, TypeError, RangeError,
    parseInt, parseFloat, isNaN, isFinite, encodeURIComponent, decodeURIComponent,
    setTimeout() {}, clearTimeout() {}, setInterval() {}, clearInterval() {},
    fetch: () => { fetchCalls++; return new Promise(() => {}); },
    performance: { now: () => Date.now() },
    localStorage: (() => { const s = {}; return { getItem: (k) => (k in s ? s[k] : null), setItem: (k, v) => { s[k] = String(v); }, removeItem: (k) => { delete s[k]; } }; })(),
    location: { hash: '' }, history: { replaceState() {} }, CustomEvent: class CustomEvent {},
    Map, Set, Promise, URLSearchParams,
    addEventListener() {}, removeEventListener() {}, dispatchEvent() {},
    requestAnimationFrame: () => 0, registerPage() {},
  };
  vm.createContext(ctx);
  const load = (file) => {
    vm.runInContext(fs.readFileSync(file, 'utf8'), ctx, { filename: file });
    for (const k of Object.keys(ctx.window)) ctx[k] = ctx.window[k];
  };
  for (const f of ['payload-labels', 'roles', 'app', 'packet-helpers']) load(`public/${f}.js`);
  vm.runInContext(`window.HopDisplay = { renderHop: function (h) { return h; }, _showFromBtn: function () {} };`, ctx);
  load('public/packets.js');
  return { api: ctx._packetsTestAPI, env };
}
const restRow = (id, payloadType, d) => ({ id, hash: 'h' + id, payload_type: payloadType, route_type: 1, observer_id: 'o1',
  timestamp: '2026-01-01T00:00:00Z', first_seen: '2026-01-01T00:00:00Z', raw_hex: '15', decoded_json: JSON.stringify(d) });
{
  const { api, env } = loadPacketsApi();
  const rows = () => [restRow(1, 4, advert(ME, 'Mia Pocket')), restRow(2, 2, dm('a1', '5c')), restRow(3, 2, dm('5c', '5c')), restRow(4, 3, { type: 'ACK' })];
  test('no node picked: every row passes', () => {
    api._setMinePicker(null);
    assert.strictEqual(api.applyMineFilter(rows(), false).length, 4);
  });
  const m = mountPicker(env, { opts: { initial: { key: ME } } });
  test('a picked node keeps its rows; possible only with the option', () => {
    api._setMinePicker(m.picker);
    const before = fetchCalls;
    assert.strictEqual(api.applyMineFilter(rows(), false).map((r) => r.id).join(), '1');
    m.picker.setPossible(true);
    assert.strictEqual(api.applyMineFilter(rows(), false).map((r) => r.id).join(), '1,2');
    assert.strictEqual(fetchCalls, before, 'no request per row');
  });
  test('a pinned hash bypasses it, like the other client filters', () => {
    assert.strictEqual(api.applyMineFilter(rows(), true).length, 4);
  });
  test('a possible row\'s Details cell starts with the maybe marker; exact does not', () => {
    const kept = api.applyMineFilter(rows(), false);
    const flatPossible = api.buildFlatRowHtml(kept[1]);
    const flatExact = api.buildFlatRowHtml(kept[0]);
    assert.ok(/<td class="col-details"><span class="col-details-clip"><span class="mine-maybe"[^>]*>maybe<\/span>/.test(flatPossible), flatPossible);
    assert.ok(!flatExact.includes('mine-maybe'));
    const grp = Object.assign(kept[1], { count: 2, observation_count: 2, latest: kept[1].timestamp, _children: [] });
    assert.ok(/<td class="col-details"><span class="col-details-clip"><span class="mine-maybe"/.test(api.buildGroupRowHtml(grp)));
  });
  test('once the filter is off, no row is marked', () => {
    const kept = api.applyMineFilter(rows(), false);
    api._setMinePicker(null);
    api.applyMineFilter(rows(), false);
    assert.ok(!api.buildFlatRowHtml(kept[1]).includes('mine-maybe'));
  });
  test('the hash: mine=<key> and possible=1', () => {
    api._setFilter('mine', ME);
    api._setFilter('minePossible', true);
    const q = api.buildPacketsQuery(15, '', false);
    assert.ok(q.includes('mine=' + ME + '&possible=1'), q);
    api._setFilter('minePossible', false);
    assert.ok(!api.buildPacketsQuery(15, '', false).includes('possible='));
    api._setFilter('mine', undefined);
    assert.ok(!api.buildPacketsQuery(15, '', false).includes('mine='));
  });
  test('the server query does not carry it (client-side only)', () => {
    const p = api.buildPacketsParams({ filters: { mine: ME, minePossible: true }, windowMin: 15, limit: 100 });
    assert.ok(!p.has('mine') && !p.has('possible'), p.toString());
  });
}

console.log('\n=== Packets page source checks ===');
{
  const src = fs.readFileSync(path.join(__dirname, 'public/packets.js'), 'utf8');
  const body = (name) => {
    const i = src.indexOf('function ' + name + '(');
    assert.ok(i >= 0, name);
    return src.slice(i, src.indexOf('\n  }\n', i));
  };
  test('renderTableRows applies the filter after the packet filter language', () => {
    const b = body('renderTableRows');
    const pf = b.indexOf('filters._packetFilter');
    const mine = b.indexOf('displayPackets = applyMineFilter(displayPackets, hashOnly);');
    assert.ok(pf >= 0 && mine > pf, 'order');
  });
  test('init restores mine and possible from the link', () => {
    const b = body('init');
    assert.ok(/OwnPacketsPicker\.readChoice\(_initUrlParams, null\)/.test(b));
    assert.ok(/filters\.mine = _mineChoice\.key/.test(b));
    assert.ok(/filters\.minePossible = !!_mineChoice\.possible/.test(b));
  });
  test('the picker control is DOM-built: no innerHTML in own-packets-picker.js', () => {
    const p = fs.readFileSync(path.join(__dirname, 'public/own-packets-picker.js'), 'utf8');
    assert.ok(!/innerHTML|insertAdjacentHTML/.test(p));
  });
  test('index.html loads the picker after the matcher and before live.js and packets.js', () => {
    const html = fs.readFileSync(path.join(__dirname, 'public/index.html'), 'utf8');
    const at = (f) => html.indexOf('src="' + f + '?');
    assert.ok(at('own-packets.js') > 0 && at('own-packets-picker.js') > at('own-packets.js'));
    assert.ok(at('live.js') > at('own-packets-picker.js') && at('packets.js') > at('own-packets-picker.js'));
  });
}

Promise.all(pending).then(() => {
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
});
