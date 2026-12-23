/* test-1038-map-timemachine.js
 * #1038 M5 — the map time machine. Unit tests for the real
 * public/map-timemachine.js in a vm sandbox with a fake DOM, a fake Leaflet
 * and a fake requestAnimationFrame:
 *   dates and periods   day numbers, ISO weeks (Monday to Sunday), months,
 *                       the slider range and its index <-> cursor mapping
 *   deep links          parseLink / withLinkParams: time=YYYY-MM[-DD],
 *                       speed=, play=1, foreign=1; round trips; junk
 *   decode              the compact /api/nodes/timeline response
 *   visible at time t   stateOf, countsAt (binary search) and diffStep
 *                       against a brute force over random moves, forward,
 *                       backward and across a speed change; empty data
 *   perf                3,000 synthetic nodes: a day step costs O(log n + Δ)
 *                       (examined <= 4·Δ, ops == Δ) and well under a frame
 *   create()            one request per mount; markers added, removed and
 *                       restyled per step in proportion to Δ, never
 *                       rebuilt; steps coalesced into one animation frame;
 *                       the role filter and the foreign toggle; the counter
 *                       and the honesty note are text; play stops at the end
 *   #1471               the panel's room above the map's bottom published
 *                       as --tm-panel-room, kept by a ResizeObserver,
 *                       removed on close and destroy
 */
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

let passed = 0, failed = 0;
const queue = [];
function test(name, fn) { queue.push({ name, fn }); }
function section(title) { queue.push({ title }); }
const flush = () => new Promise((r) => setImmediate(r));
const read = (f) => fs.readFileSync(path.join(__dirname, f), 'utf8');

// ── Fake DOM ────────────────────────────────────────────────────────────
let htmlWrites = 0;
class Target {
  constructor() { this.listeners = {}; }
  addEventListener(t, fn) { (this.listeners[t] = this.listeners[t] || []).push(fn); }
  removeEventListener(t, fn) { this.listeners[t] = (this.listeners[t] || []).filter((f) => f !== fn); }
  fire(t, e) {
    e = Object.assign({ type: t, target: this, preventDefault() {}, stopPropagation() {} }, e || {});
    (this.listeners[t] || []).slice().forEach((fn) => fn(e));
    return e;
  }
}
class El extends Target {
  constructor(tag) {
    super();
    this.tagName = tag.toUpperCase(); this.children = []; this.parentNode = null;
    this.attrs = {}; this.className = ''; this.hidden = false; this.style = {}; this._text = '';
    this.value = ''; this.checked = false; this.disabled = false; this.type = '';
  }
  get classList() {
    const self = this;
    const list = () => self.className.split(/\s+/).filter(Boolean);
    return {
      contains: (c) => list().includes(c),
      add: (c) => { if (!list().includes(c)) self.className = list().concat(c).join(' '); },
      remove: (c) => { self.className = list().filter((x) => x !== c).join(' '); },
      toggle: (c, on) => { if (on === undefined) on = !list().includes(c); if (on) self.classList.add(c); else self.classList.remove(c); return on; },
    };
  }
  get textContent() { return this._text + this.children.map((c) => c.textContent).join(''); }
  set textContent(v) { this.children = []; this._text = String(v); }
  set innerHTML(_v) { htmlWrites++; }
  appendChild(c) { if (c.parentNode) c.parentNode.removeChild(c); c.parentNode = this; this.children.push(c); return c; }
  append(...cs) { cs.forEach((c) => this.appendChild(typeof c === 'string' ? Object.assign(new El('#text'), { _text: c }) : c)); }
  removeChild(c) { const i = this.children.indexOf(c); if (i !== -1) this.children.splice(i, 1); c.parentNode = null; return c; }
  remove() { if (this.parentNode) this.parentNode.removeChild(this); }
  contains(o) { for (let n = o; n; n = n.parentNode) if (n === this) return true; return false; }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; }
  removeAttribute(k) { delete this.attrs[k]; }
  focus() {}
  all() { return [this].concat(...this.children.map((c) => c.all())); }
  find(cls) { return this.all().filter((e) => e.classList.contains(cls)); }
  one(cls) { const f = this.find(cls); if (f.length !== 1) throw new Error(cls + ': ' + f.length + ' elements'); return f[0]; }
}
function makeDoc() {
  const doc = new El('document');
  doc.body = new El('body');
  doc.documentElement = new El('html');
  doc.createElement = (t) => new El(t);
  doc.createElementNS = (_ns, t) => new El(t);
  return doc;
}

// ── Fake Leaflet ────────────────────────────────────────────────────────
function makeLeaflet() {
  const ops = { created: 0, add: 0, remove: 0, setStyle: 0, clear: 0 };
  const L = {
    ops,
    canvas: (o) => ({ canvasOpts: o }),
    circleMarker(ll, o) {
      ops.created++;
      return {
        ll, options: Object.assign({}, o),
        setStyle(s) { ops.setStyle++; Object.assign(this.options, s); return this; },
        getLatLng() { return { lat: ll[0], lng: ll[1] }; },
      };
    },
    featureGroup() {
      const g = {
        layers: new Set(), handlers: {}, map: null,
        addLayer(m) { ops.add++; g.layers.add(m); return g; },
        removeLayer(m) { ops.remove++; g.layers.delete(m); return g; },
        clearLayers() { ops.clear++; g.layers.clear(); return g; },
        addTo(map) { g.map = map; map.layers.add(g); return g; },
        on(t, fn) { g.handlers[t] = fn; return g; },
      };
      return g;
    },
    control(o) {
      return {
        position: o.position, el: null, map: null,
        addTo(map) { this.map = map; this.el = this.onAdd(map); map.controls.push(this); return this; },
        remove() { if (this.map) this.map.controls.splice(this.map.controls.indexOf(this), 1); this.map = null; },
      };
    },
    popups: [],
    popup(o) {
      const p = { o, ll: null, content: null,
        setLatLng(ll) { p.ll = ll; return p; },
        setContent(c) { p.content = c; return p; },
        openOn(map) { L.popups.push(p); map.openPopupCount++; return p; } };
      return p;
    },
    DomEvent: { disableClickPropagation() {}, disableScrollPropagation() {} },
  };
  return L;
}
function makeMap() {
  const panes = {};
  return {
    layers: new Set(), controls: [], openPopupCount: 0, closed: 0,
    getPane: (n) => panes[n],
    createPane: (n) => (panes[n] = new El('div')),
    removeLayer(g) { this.layers.delete(g); g.map = null; },
    hasLayer(g) { return this.layers.has(g); },
    closePopup() { this.closed++; },
    zoom: 7, handlers: {},
    getZoom() { return this.zoom; },
    on(t, fn) { (this.handlers[t] = this.handlers[t] || []).push(fn); return this; },
    off(t, fn) { this.handlers[t] = (this.handlers[t] || []).filter((f) => f !== fn); return this; },
    zoomTo(z) { this.zoom = z; (this.handlers.zoomend || []).slice().forEach((fn) => fn({ type: 'zoomend' })); },
  };
}

// ── Sandbox ─────────────────────────────────────────────────────────────
function load(extra) {
  const ctx = Object.assign({ console, Date, Math, Number, String, JSON, Array, Object, Set, Map, Promise,
    isFinite, isNaN, parseInt, parseFloat, URLSearchParams, Int32Array, Uint8Array, Float64Array, Error, RegExp }, extra || {});
  ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(read('public/map-timemachine.js'), ctx, { filename: 'public/map-timemachine.js' });
  return ctx.MapTimeMachine;
}
const TM = load();

const D = (s) => TM.dayFromISO(s);
const plain = (v) => JSON.parse(JSON.stringify(v));

// A seeded PRNG so a failure reproduces.
function rng(seed) { let s = seed >>> 0; return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296); }

// A /api/nodes/timeline-shaped response: columnar, one array per field
// (cmd/server/node_timeline.go). The tests write rows and turn them here.
function columns(rows) {
  const c = { k: [], n: [], r: [], la: [], lo: [], f: [], l: [], x: [] };
  rows.forEach((e) => { for (const f of Object.keys(c)) c[f].push(f === 'x' ? (e.x ? 1 : 0) : e[f]); });
  return c;
}
function response(nodes, today) {
  return Object.assign({ today, generatedAt: '2026-12-15T00:00:00Z' }, columns(nodes));
}
// k is a short key, as the server sends for a nodes row (#772 prefix).
function node(k, r, f, l, x) {
  const e = { k: k.padEnd(8, '0'), n: 'Node ' + k, r, la: 55 + k.length / 100, lo: 10.5, f, l };
  if (x) e.x = true;
  return e;
}
function synthetic(n, seed, today) {
  const rand = rng(seed), roles = ['repeater', 'repeater', 'companion', 'companion', 'room', 'sensor'], out = [];
  const start = today - 600;
  for (let i = 0; i < n; i++) {
    const f = start + Math.floor(Math.pow(rand(), 0.5) * 600); // more nodes later, like the real growth
    const l = Math.min(today, f + Math.floor(rand() * 400));
    out.push(node('k' + i, roles[i % roles.length], f, l, i % 9 === 0));
  }
  out.sort((a, b) => a.f - b.f);
  return response(out, today);
}

// The brute-force truth: every node's state at a period.
function bruteStates(data, include, p, fade) {
  const s = new Uint8Array(data.n);
  for (let i = 0; i < data.n; i++) s[i] = include[i] ? TM.stateOf(data.first[i], data.last[i], p, fade) : 0;
  return s;
}
function diffCount(a, b) { let c = 0; for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) c++; return c; }

section('=== dates, weeks, months ===');

test('day numbers round-trip through ISO dates; junk is NaN', () => {
  assert.strictEqual(D('1970-01-01'), 0);
  assert.strictEqual(D('2026-12-15'), 20802);
  assert.strictEqual(TM.isoDay(20802), '2026-12-15');
  assert.strictEqual(TM.isoMonth(20802), '2026-12');
  assert.ok(Number.isNaN(D('2026-02-30')), 'no 30 February');
  assert.ok(Number.isNaN(D('2026-13-01')));
  assert.ok(Number.isNaN(D('x')));
});

test('normalizeCursor: a day is itself, a week ends on its Sunday (ISO), a month on its last day', () => {
  const wed = D('2026-12-16');
  assert.strictEqual(TM.normalizeCursor(wed, 'day'), wed);
  assert.strictEqual(TM.isoDay(TM.normalizeCursor(wed, 'week')), '2026-12-20');
  assert.strictEqual(TM.isoDay(TM.normalizeCursor(D('2026-12-20'), 'week')), '2026-12-20', 'a Sunday is its own week end');
  assert.strictEqual(TM.isoDay(TM.normalizeCursor(D('2026-12-21'), 'week')), '2026-12-27', 'a Monday starts the next week');
  assert.strictEqual(TM.isoDay(TM.normalizeCursor(D('2024-02-10'), 'month')), '2024-02-29', 'leap year');
  assert.strictEqual(TM.isoDay(TM.normalizeCursor(D('2026-02-10'), 'month')), '2026-02-28');
});

test('periodFor: the days a step covers', () => {
  const c = D('2026-09-30');
  assert.deepStrictEqual(plain(TM.periodFor(c, 'day')), { lo: c, hi: c });
  const w = TM.periodFor(TM.normalizeCursor(D('2026-09-16'), 'week'), 'week');
  assert.deepStrictEqual([TM.isoDay(w.lo), TM.isoDay(w.hi)], ['2026-09-14', '2026-09-20']);
  const m = TM.periodFor(TM.normalizeCursor(D('2026-09-16'), 'month'), 'month');
  assert.deepStrictEqual([TM.isoDay(m.lo), TM.isoDay(m.hi)], ['2026-09-01', '2026-09-30']);
});

test('buildRange: every step from the first node to today, for each speed; index <-> cursor', () => {
  const first = D('2026-05-14'), today = D('2026-12-15');
  const day = TM.buildRange(first, today, 'day');
  assert.strictEqual(day.count, today - first + 1);
  assert.strictEqual(TM.cursorAt(day, 0), first);
  assert.strictEqual(TM.cursorAt(day, day.count - 1), today);
  const week = TM.buildRange(first, today, 'week');
  assert.strictEqual(TM.isoDay(TM.cursorAt(week, 0)), '2026-05-17');
  assert.strictEqual(TM.isoDay(TM.cursorAt(week, week.count - 1)), '2026-12-20');
  assert.strictEqual(week.count, 32);
  const month = TM.buildRange(first, today, 'month');
  assert.strictEqual(month.count, 8, 'May..December');
  assert.strictEqual(TM.isoDay(TM.cursorAt(month, 0)), '2026-05-31');
  assert.strictEqual(TM.isoDay(TM.cursorAt(month, 7)), '2026-12-31');
  // indexOf snaps a day into its step and clamps outside the range.
  assert.strictEqual(TM.indexOf(month, D('2026-09-16')), 4);
  assert.strictEqual(TM.indexOf(week, D('2026-05-18')), 1);
  assert.strictEqual(TM.indexOf(day, first - 100), 0);
  assert.strictEqual(TM.indexOf(day, today + 100), day.count - 1);
  for (const r of [day, week, month]) for (let i = 0; i < r.count; i++) assert.strictEqual(TM.indexOf(r, TM.cursorAt(r, i)), i);
});

test('buildRange across a year end, and with no data (first = today)', () => {
  const r = TM.buildRange(D('2025-11-03'), D('2026-02-01'), 'month');
  assert.strictEqual(r.count, 4);
  assert.strictEqual(TM.isoMonth(TM.cursorAt(r, 2)), '2026-01');
  const empty = TM.buildRange(D('2026-12-15'), D('2026-12-15'), 'day');
  assert.strictEqual(empty.count, 1);
});

test('stepCursor: one step forward or back at each speed', () => {
  assert.strictEqual(TM.isoDay(TM.stepCursor(D('2026-01-31'), 'month', 1)), '2026-02-28');
  assert.strictEqual(TM.isoDay(TM.stepCursor(D('2026-03-31'), 'month', -1)), '2026-02-28');
  assert.strictEqual(TM.isoDay(TM.stepCursor(D('2026-12-20'), 'week', 1)), '2026-12-27');
  assert.strictEqual(TM.stepCursor(100, 'day', -1), 99);
});

test('labels and the counter text', () => {
  assert.strictEqual(TM.labelFor(D('2026-09-30'), 'month'), 'September 2026');
  assert.strictEqual(TM.labelFor(D('2026-09-07'), 'day'), '7 Sep 2026');
  assert.strictEqual(TM.labelFor(D('2026-09-20'), 'week'), '14–20 Sep 2026');
  assert.strictEqual(TM.labelFor(D('2026-10-04'), 'week'), '28 Sep – 4 Oct 2026');
  assert.strictEqual(TM.counterText({ active: 1234, fresh: 5 }, 'month'), '1,234 active, 5 new this month');
  assert.strictEqual(TM.counterText({ active: 1, fresh: 0 }, 'week'), '1 active, 0 new this week');
  assert.strictEqual(TM.counterText({ active: 0, fresh: 0 }, 'day'), '0 active, 0 new this day');
});

section('=== deep links ===');

test('parseLink: time=YYYY-MM is a month, YYYY-MM-DD a day; speed, play and foreign', () => {
  const m = TM.parseLink('time=2026-09');
  assert.deepStrictEqual(plain(m), { cursor: D('2026-09-30'), speed: 'month', play: false, foreign: false });
  const d = TM.parseLink('time=2026-09-07&play=1&foreign=1');
  assert.deepStrictEqual(plain(d), { cursor: D('2026-09-07'), speed: 'day', play: true, foreign: true });
  const w = TM.parseLink('time=2026-09-16&speed=week');
  assert.strictEqual(w.speed, 'week');
  assert.strictEqual(TM.isoDay(w.cursor), '2026-09-20', 'snapped to the Sunday');
  assert.strictEqual(TM.parseLink('time=2026-09&speed=day').cursor, D('2026-09-30'));
  assert.strictEqual(TM.parseLink('lat=1&lon=2'), null, 'no time: the time machine is closed');
  assert.strictEqual(TM.parseLink(''), null);
  for (const junk of ['time=2026', 'time=2026-13', 'time=2026-02-30', 'time=26-09', 'time=2026-09-07x', 'time=<script>']) {
    assert.strictEqual(TM.parseLink(junk), null, junk);
  }
  assert.strictEqual(TM.parseLink('time=2026-09&speed=year').speed, 'month', 'an unknown speed is the time\'s own');
  assert.strictEqual(TM.parseLink('time=2026-09&play=0').play, false);
});

test('withLinkParams: writes the canonical params, keeps the others, removes them on close', () => {
  const st = { cursor: D('2026-09-30'), speed: 'month', play: true, foreign: false };
  assert.strictEqual(TM.withLinkParams('#/map?lat=55&lon=10', st), '#/map?lat=55&lon=10&time=2026-09&play=1');
  assert.strictEqual(TM.withLinkParams('#/map', { cursor: D('2026-09-07'), speed: 'day', play: false, foreign: true }), '#/map?time=2026-09-07&foreign=1');
  assert.strictEqual(TM.withLinkParams('#/map', { cursor: D('2026-09-20'), speed: 'week', play: false, foreign: false }), '#/map?time=2026-09-20&speed=week');
  assert.strictEqual(TM.withLinkParams('#/map?time=2026-01&play=1&foreign=1&speed=week&zoom=7', null), '#/map?zoom=7');
  assert.strictEqual(TM.withLinkParams('#/map?time=2026-01', null), '#/map');
  // Round trip: parse(serialize(x)) is x for every speed.
  for (const s of [st, { cursor: D('2026-09-07'), speed: 'day', play: false, foreign: true }, { cursor: D('2026-09-20'), speed: 'week', play: true, foreign: true }]) {
    const h = TM.withLinkParams('#/map', s);
    assert.deepStrictEqual(plain(TM.parseLink(h.split('?')[1])), plain(s), h);
  }
});

section('=== decode ===');

test('decode reads the columnar response; roles as the map keys them; bad entries dropped; last >= first', () => {
  const resp = response([
    node('a', 'repeater', 100, 120),
    node('b', 'room_server', 90, 95, true),
    node('c', 'unknown', 95, 90),
    node('d', '', 80, 81),
    { k: 'bad', n: 'x', r: 'repeater', la: 'n/a', lo: 1, f: 1, l: 2 },
    { k: null, n: 'no key', r: 'repeater', la: 55, lo: 10, f: 1, l: 2 },
  ], 200);
  const data = TM.decode(resp);
  assert.strictEqual(data.n, 4);
  assert.strictEqual(data.today, 200);
  assert.deepStrictEqual(Array.from(data.role), ['repeater', 'room', 'companion', 'companion']);
  assert.strictEqual(data.minDay, 80);
  const c = data.key.indexOf('c'.padEnd(8, '0'));
  assert.strictEqual(data.last[c], 95, 'clamped to the first day');
  assert.strictEqual(data.foreign[data.key.indexOf('b'.padEnd(8, '0'))], 1);
  assert.strictEqual(data.foreign[data.key.indexOf('a'.padEnd(8, '0'))], 0);
  // A column shorter than k (a truncated or foreign response) reads only
  // the entries every column has.
  const short = Object.assign({}, resp, { la: resp.la.slice(0, 2) });
  assert.strictEqual(TM.decode(short).n, 2);
  const none = TM.decode({ today: 5, k: [], n: [], r: [], la: [], lo: [], f: [], l: [], x: [] });
  assert.strictEqual(none.n, 0);
  assert.strictEqual(none.minDay, 5, 'no data starts today');
  assert.strictEqual(TM.decode(null).n, 0);
  assert.strictEqual(TM.decode({ today: 5, nodes: [{ k: 'a', la: 1, lo: 1, f: 1, l: 1 }] }).n, 0, 'the old row format is not read');
});

section('=== marker size ===');

// The owner's finding: 22 px dots with a thick white border ran together
// into blobs at country zoom. The static map's node icons are the
// reference: about 16 px (roles.js ROLE_STYLE radius 8, map.js
// makeMarkerIcon). Leaflet draws a stroke centred on the circle, so the
// dot's width on screen is 2 * radius + weight.
test('markerRadius: 6-8 px dots at country zoom, growing with the zoom, capped at the static map size', () => {
  const width = (z) => 2 * TM.markerRadius(z) + 1;
  for (const z of [4, 5, 6, 7]) assert.ok(width(z) >= 6 && width(z) <= 8, 'zoom ' + z + ': ' + width(z) + ' px');
  let prev = 0;
  for (let z = 0; z <= 20; z += 0.5) {
    const r = TM.markerRadius(z);
    assert.ok(r >= prev, 'never shrinks as you zoom in (zoom ' + z + ')');
    prev = r;
  }
  assert.ok(TM.markerRadius(11) > TM.markerRadius(7) + 1, 'grows when you zoom in');
  assert.ok(width(20) <= 16, 'capped at the static map marker size: ' + width(20));
  assert.strictEqual(TM.markerRadius(14), TM.markerRadius(20), 'capped from zoom 14');
  assert.strictEqual(TM.markerRadius(NaN), TM.markerRadius(7), 'no zoom: country size');
});

test('markerStyle: 1 px borders; a new node has a 1 px ring in the text colour, larger by at most 1 px', () => {
  const colours = { text: '#111111', stroke: '#ffffff' };
  for (const z of [6, 10, 16]) {
    const r = TM.markerRadius(z);
    const active = TM.markerStyle(TM.ACTIVE, '#dc2626', z, colours);
    const faded = TM.markerStyle(TM.FADED, '#dc2626', z, colours);
    const fresh = TM.markerStyle(TM.NEW, '#dc2626', z, colours);
    assert.strictEqual(active.radius, r);
    assert.strictEqual(active.weight, 1);
    assert.strictEqual(active.color, '#ffffff', 'the static map marker stroke');
    assert.strictEqual(active.fillColor, '#dc2626');
    assert.strictEqual(faded.radius, r);
    assert.strictEqual(faded.weight, 1);
    assert.ok(faded.fillOpacity < active.fillOpacity && faded.opacity < active.opacity, 'faded is faint');
    assert.strictEqual(fresh.color, '#111111', 'the ring is in the text colour');
    assert.strictEqual(fresh.weight, 1, 'a 1 px ring, not a thick border');
    assert.ok(fresh.opacity > active.opacity, 'the ring stands out more than a plain border');
    assert.ok(fresh.radius > r && fresh.radius <= r + 1, 'at most 1 px larger: ' + fresh.radius);
    assert.strictEqual(fresh.fillColor, '#dc2626');
  }
});

section('=== visible at time t ===');

test('stateOf: absent before the first heard, new in its first period, active, faded after, then gone', () => {
  const fade = TM.FADE_DAYS, p = (lo, hi) => ({ lo, hi });
  assert.strictEqual(TM.stateOf(100, 150, p(90, 99), fade), TM.ABSENT);
  assert.strictEqual(TM.stateOf(100, 150, p(95, 100), fade), TM.NEW, 'boundary: first heard on the last day');
  assert.strictEqual(TM.stateOf(100, 150, p(100, 100), fade), TM.NEW);
  assert.strictEqual(TM.stateOf(100, 150, p(101, 110), fade), TM.ACTIVE);
  assert.strictEqual(TM.stateOf(100, 150, p(150, 160), fade), TM.ACTIVE, 'boundary: last heard on the first day');
  assert.strictEqual(TM.stateOf(100, 150, p(151, 160), fade), TM.FADED);
  assert.strictEqual(TM.stateOf(100, 150, p(150 + fade, 200), fade), TM.FADED, 'boundary: fade ends');
  assert.strictEqual(TM.stateOf(100, 150, p(151 + fade, 300), fade), TM.ABSENT);
});

test('countsAt matches a brute force at every month, week and day of synthetic data', () => {
  const data = TM.decode(synthetic(500, 7, D('2026-12-15')));
  const include = new Uint8Array(data.n).fill(1);
  const index = TM.buildIndex(data, include);
  for (const speed of TM.SPEEDS) {
    const range = TM.buildRange(data.minDay, data.today, speed);
    for (let i = 0; i < range.count; i++) {
      const p = TM.periodFor(TM.cursorAt(range, i), speed);
      const s = bruteStates(data, include, p, TM.FADE_DAYS);
      let active = 0, fresh = 0, faded = 0;
      s.forEach((v) => { if (v === TM.ACTIVE || v === TM.NEW) active++; if (v === TM.NEW) fresh++; if (v === TM.FADED) faded++; });
      assert.deepStrictEqual(plain(TM.countsAt(index, p, TM.FADE_DAYS)), { active, fresh, faded }, speed + ' ' + i);
    }
  }
});

test('countsAt on empty data is all zero', () => {
  const data = TM.decode(response([], 100));
  const index = TM.buildIndex(data, new Uint8Array(0));
  assert.deepStrictEqual(plain(TM.countsAt(index, { lo: 0, hi: 100 }, 30)), { active: 0, fresh: 0, faded: 0 });
});

test('diffStep equals the brute force over random moves: forward, backward, jumps and speed changes', () => {
  const data = TM.decode(synthetic(400, 11, D('2026-12-15')));
  const rand = rng(3);
  const include = new Uint8Array(data.n);
  for (let i = 0; i < data.n; i++) include[i] = data.role[i] !== 'sensor' ? 1 : 0;
  const index = TM.buildIndex(data, include);
  const states = new Uint8Array(data.n);
  let p0 = null;
  for (let k = 0; k < 400; k++) {
    const speed = TM.SPEEDS[Math.floor(rand() * 3)];
    const range = TM.buildRange(data.minDay, data.today, speed);
    const p1 = TM.periodFor(TM.cursorAt(range, Math.floor(rand() * range.count)), speed);
    const before = states.slice();
    let ops = 0;
    TM.diffStep(data, index, states, p0, p1, TM.FADE_DAYS, (id, os, ns) => {
      ops++;
      assert.strictEqual(before[id], os, 'old state handed over');
      assert.notStrictEqual(os, ns);
    });
    const truth = bruteStates(data, include, p1, TM.FADE_DAYS);
    assert.deepStrictEqual(Array.from(states), Array.from(truth), 'move ' + k);
    assert.strictEqual(ops, diffCount(before, truth), 'one op per changed node');
    p0 = p1;
  }
});

test('diffAll applies a new filter (role, foreign) with one op per node whose visibility changed', () => {
  const data = TM.decode(synthetic(300, 5, D('2026-12-15')));
  const all = new Uint8Array(data.n).fill(1);
  const p = TM.periodFor(data.today, 'month');
  const states = bruteStates(data, all, p, TM.FADE_DAYS);
  const noRep = new Uint8Array(data.n);
  for (let i = 0; i < data.n; i++) noRep[i] = data.role[i] === 'repeater' ? 0 : 1;
  const before = states.slice();
  let ops = 0;
  TM.diffAll(data, noRep, states, p, TM.FADE_DAYS, () => ops++);
  assert.deepStrictEqual(Array.from(states), Array.from(bruteStates(data, noRep, p, TM.FADE_DAYS)));
  assert.strictEqual(ops, diffCount(before, states));
  assert.ok(ops > 0 && ops < data.n);
});

section('=== perf: 3,000 nodes ===');

test('a day step examines O(Δ) nodes (<= 4·Δ, ops == Δ) and costs well under a frame', () => {
  const data = TM.decode(synthetic(3000, 42, D('2026-12-15')));
  const include = new Uint8Array(data.n).fill(1);
  const index = TM.buildIndex(data, include);
  const states = new Uint8Array(data.n);
  const range = TM.buildRange(data.minDay, data.today, 'day');
  let p0 = null, totalOps = 0, totalExamined = 0, maxExamined = 0;
  const t0 = process.hrtime.bigint();
  for (let i = 0; i < range.count; i++) {
    const p1 = TM.periodFor(TM.cursorAt(range, i), 'day');
    let ops = 0;
    const examined = TM.diffStep(data, index, states, p0, p1, TM.FADE_DAYS, () => ops++);
    TM.countsAt(index, p1, TM.FADE_DAYS);
    if (p0) {
      assert.ok(examined <= 4 * ops, 'step ' + i + ': examined ' + examined + ' for ' + ops + ' changes');
      totalExamined += examined; maxExamined = Math.max(maxExamined, examined);
    }
    totalOps += ops;
    p0 = p1;
  }
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  const perStep = ms / range.count;
  console.log('    3000 nodes, ' + range.count + ' day steps: ' + perStep.toFixed(4) + ' ms/step, '
    + (totalOps / range.count).toFixed(1) + ' ops/step, ' + (totalExamined / (range.count - 1)).toFixed(1) + ' examined/step (max ' + maxExamined + ')');
  assert.ok(perStep < 1, 'a step took ' + perStep + ' ms');
  // Proportional to Δ, not to n: a full rescan per step would examine 3,000.
  assert.ok(totalExamined / (range.count - 1) < 60, 'mean examined ' + totalExamined / (range.count - 1));
});

test('buildIndex for 3,000 nodes (a filter change) is cheap', () => {
  const data = TM.decode(synthetic(3000, 9, D('2026-12-15')));
  const include = new Uint8Array(data.n).fill(1);
  const t0 = process.hrtime.bigint();
  for (let k = 0; k < 20; k++) TM.buildIndex(data, include);
  const ms = Number(process.hrtime.bigint() - t0) / 1e6 / 20;
  console.log('    buildIndex 3000 nodes: ' + ms.toFixed(3) + ' ms');
  assert.ok(ms < 20, 'buildIndex took ' + ms + ' ms');
});

section('=== create(): the controller on the map ===');

function harness(resp, opts, env) {
  const doc = makeDoc();
  const frames = [];
  let now = 0, fetches = 0;
  const timers = new Map();
  let seq = 0;
  const L = makeLeaflet();
  const ctx = {
    document: doc,
    requestAnimationFrame: (fn) => { frames.push(fn); return frames.length; },
    cancelAnimationFrame: () => {},
    getComputedStyle: () => ({ getPropertyValue: (v) => ({ '--text': '#111111', '--text-muted': '#777777', '--mc-marker-stroke-color': ' #fafafa' })[v] || '' }),
  };
  Object.assign(ctx, env || {});
  const T = load(ctx);
  const map = makeMap();
  const mount = new El('div');
  const filters = { repeater: true, companion: true, room: true, sensor: true };
  const links = [];
  let opened = 0, closed = 0;
  const tm = T.create(Object.assign({
    L, map, mount,
    fetchData: () => { fetches++; return Promise.resolve(resp); },
    roleEnabled: (r) => filters[r] !== false,
    roleColor: (r) => ({ repeater: '#dc2626', companion: '#2563eb', room: '#15803d', sensor: '#b45309', observer: '#7c3aed' })[r],
    roleLabel: (r) => ({ repeater: 'Repeaters', companion: 'Companions', room: 'Room Servers', sensor: 'Sensors', observer: 'Observers' })[r],
    writeLink: (st) => links.push(st && plain(st)),
    onOpen: () => opened++,
    onClose: () => closed++,
    now: () => now,
    setTimeout: (fn, ms) => { const id = ++seq; timers.set(id, { fn, at: now + ms }); return id; },
    clearTimeout: (id) => timers.delete(id),
  }, opts || {}));
  return {
    T, tm, L, map, mount, filters, links, doc,
    get fetches() { return fetches; }, get opened() { return opened; }, get closed() { return closed; },
    frame(dt) {
      now += dt == null ? 16 : dt;
      for (const [id, t] of [...timers]) if (t.at <= now) { timers.delete(id); t.fn(); }
      const fs2 = frames.splice(0);
      fs2.forEach((f) => f(now));
      return fs2.length;
    },
    group() { return [...map.layers][0]; },
    panel() { return mount.one('tm-panel'); },
  };
}

test('date header includes only events within the displayed period through today', async () => {
  const today = D('2026-12-15');
  const h = harness(synthetic(300, 1, today), {}, { MC_GROWTH_EVENTS: [
    {date: '2026-11-30', label: 'November'}, {date: '2026-12-01', label: '<First>'},
    {date: '2026-12-15', label: 'Today'}, {date: '2026-12-16', label: 'Tomorrow'},
  ] });
  h.tm.open(null);
  await flush();
  h.frame();
  assert.strictEqual(h.panel().one('tm-date').textContent, 'December 2026 · <First> · Today');
});

// #1417 point 1: a period is on screen for one play step (150 ms by day),
// too short to read its milestone. While playing, the header keeps the
// label for HOLD_MS of steps; the steps themselves keep their pace.
test('during play a milestone stays in the header about 2 s at every speed, at the normal pace (#1417)', async () => {
  const today = D('2026-12-15');
  const event = '2026-06-10';
  for (const speed of ['day', 'week', 'month']) {
    const h = harness(synthetic(300, 1, today), {}, { MC_GROWTH_EVENTS: [{ date: event, label: 'Press' }] });
    const start = h.T.stepCursor(h.T.normalizeCursor(D(event), speed), speed, -2);
    h.tm.open({ cursor: start, speed, play: true, foreign: false });
    await flush();
    h.frame();
    assert.strictEqual(h.tm.state().cursor, start, speed + ': opens where the link says');
    const ms = h.T.PLAY_MS[speed];
    let cursor = start, shownMs = 0, firstShown = null, lastShown = null;
    // The hold and a few steps more, all before the history's last day.
    for (let i = 0; i < Math.ceil(h.T.HOLD_MS / ms) + 4; i++) {
      h.frame(ms);
      cursor = h.T.stepCursor(cursor, speed, 1);
      assert.strictEqual(h.tm.state().cursor, cursor, speed + ' step ' + i + ': one step per PLAY_MS');
      if (h.panel().one('tm-date').textContent.endsWith(' · Press')) {
        shownMs += ms;
        if (firstShown == null) firstShown = cursor;
        lastShown = cursor;
      }
    }
    assert.strictEqual(h.T.PLAY_MS[speed], { day: 150, week: 300, month: 700 }[speed], speed + ': the pace is unchanged');
    assert.strictEqual(firstShown, h.T.normalizeCursor(D(event), speed), speed + ': first shown in the period of its date');
    assert.ok(shownMs >= h.T.HOLD_MS && shownMs < h.T.HOLD_MS + ms, speed + ': shown ' + shownMs + ' ms');
    assert.ok(cursor > lastShown, speed + ': gone again after the hold');
    // Paused, a step shows only the events of its own period, as before.
    h.panel().one('tm-play').fire('click');
    h.tm.seek(h.T.stepCursor(firstShown, speed, 1));
    h.frame();
    assert.ok(!/Press/.test(h.panel().one('tm-date').textContent), speed + ': paused, the next period has no label');
  }
  assert.strictEqual(TM.HOLD_MS, 2000);
});

test('a pause shows only the period\'s own milestones, play stopping at the end keeps the held ones for HOLD_MS; none from before the history (#1417)', async () => {
  const today = D('2026-12-15');
  const data = synthetic(300, 1, today);
  const minDay = h0 => h0.T.decode(data).minDay;
  const h = harness(data, {}, { MC_GROWTH_EVENTS: [
    { date: '2026-06-10', label: 'Press' }, { date: '2026-12-10', label: 'Late' },
    { date: TM.isoDay(TM.decode(data).minDay - 3), label: 'Before' },
  ] });
  h.tm.open({ cursor: D('2026-06-08'), speed: 'day', play: true, foreign: false });
  await flush();
  h.frame();
  for (let i = 0; i < 5; i++) h.frame(h.T.PLAY_MS.day);
  assert.strictEqual(h.panel().one('tm-date').textContent, '13 Jun 2026 · Press', 'held while playing');
  h.panel().one('tm-play').fire('click');
  assert.strictEqual(h.panel().one('tm-date').textContent, '13 Jun 2026', 'a pause drops the held label');
  assert.strictEqual(h.panel().one('tm-slider').getAttribute('aria-valuetext'), '13 Jun 2026');
  // Play to the end: 'Late' stays in the header for HOLD_MS after the stop.
  h.tm.seek(D('2026-12-09'));
  h.frame();
  h.panel().one('tm-play').fire('click');
  for (let i = 0; i < 7; i++) h.frame(h.T.PLAY_MS.day); // six steps, then the stop
  assert.strictEqual(h.tm.state().play, false, 'stopped at the end');
  assert.strictEqual(h.panel().one('tm-date').textContent, '15 Dec 2026 · Late', 'stopped at the end, still readable');
  h.frame(h.T.HOLD_MS - 1);
  assert.strictEqual(h.panel().one('tm-date').textContent, '15 Dec 2026 · Late', 'until HOLD_MS');
  h.frame(1);
  assert.strictEqual(h.panel().one('tm-date').textContent, '15 Dec 2026', 'then only its own');
  // Each thing the user does ends the hold at once, and leaves no timer.
  for (const [what, act, want] of [
    ['a jump', () => { h.tm.seek(today - 1); h.frame(); }, '14 Dec 2026'],
    ['a new speed', () => { h.panel().one('tm-speed').children[1].fire('click'); h.frame(); }, null],
  ]) {
    h.panel().one('tm-speed').children[0].fire('click');
    h.tm.seek(D('2026-12-09'));
    h.frame();
    h.panel().one('tm-play').fire('click');
    for (let i = 0; i < 8; i++) h.frame(h.T.PLAY_MS.day);
    assert.strictEqual(h.tm.state().play, false, what);
    assert.ok(/Late/.test(h.panel().one('tm-date').textContent), what + ': held first');
    act();
    const text = h.panel().one('tm-date').textContent;
    if (want) assert.strictEqual(text, want, what);
    h.frame(h.T.HOLD_MS * 2);
    assert.strictEqual(h.panel().one('tm-date').textContent, text, what + ': nothing changes later');
  }
  h.panel().one('tm-speed').children[0].fire('click');
  h.tm.seek(today);
  h.frame();
  // Play at the end restarts at the first day: nothing from before it.
  h.panel().one('tm-play').fire('click');
  h.frame();
  assert.strictEqual(h.tm.state().cursor, minDay(h));
  assert.ok(!/Before/.test(h.panel().one('tm-date').textContent), h.panel().one('tm-date').textContent);
});

test('the held milestones are those this run of play has passed: not after Pause and Play, a new speed, or Play at the end (#1417)', async () => {
  const today = D('2026-12-15');
  const h = harness(synthetic(300, 1, today), {}, { MC_GROWTH_EVENTS: [
    { date: '2026-08-02', label: 'August' }, { date: '2026-10-10', label: 'October' }, { date: '2026-12-10', label: 'Late' }] });
  const date = () => h.panel().one('tm-date').textContent;
  const play = () => h.panel().one('tm-play').fire('click');
  h.tm.open({ cursor: D('2026-08-01'), speed: 'day', play: true, foreign: false });
  await flush();
  h.frame();
  for (let i = 0; i < 5; i++) h.frame(h.T.PLAY_MS.day);
  assert.strictEqual(date(), '6 Aug 2026 · August');
  play();
  assert.strictEqual(date(), '6 Aug 2026');
  play();
  assert.strictEqual(date(), '6 Aug 2026', 'Play again brings nothing back');
  h.frame(h.T.PLAY_MS.day);
  assert.strictEqual(date(), '7 Aug 2026', 'nor does its first step');
  // Day to Month in October: August left the header long ago.
  h.tm.seek(D('2026-10-08'));
  h.frame();
  for (let i = 0; i < 4; i++) h.frame(h.T.PLAY_MS.day);
  assert.strictEqual(date(), '12 Oct 2026 · October', 'a jump while playing starts a new run');
  h.panel().one('tm-speed').children[2].fire('click');
  h.frame();
  assert.strictEqual(date(), 'October 2026 · October', 'the month\'s own, not August');
  h.frame(h.T.PLAY_MS.month);
  assert.strictEqual(date(), 'November 2026 · October', 'and it is held from here on');
  // Play at the end: no frame with the end's milestones on the way back.
  h.panel().one('tm-speed').children[0].fire('click');
  play();
  h.tm.seek(today);
  h.frame();
  assert.strictEqual(date(), '15 Dec 2026');
  play();
  assert.strictEqual(date(), '15 Dec 2026', 'Play at the end shows nothing from the end');
  h.frame();
  assert.strictEqual(h.tm.state().cursor, h.T.decode(synthetic(300, 1, today)).minDay);
  assert.ok(!/·/.test(date()), date());
});

test('perf: a day play step with 3,000 nodes and 128 milestones costs well under a frame (#1417)', async () => {
  const today = D('2026-12-15');
  const events = Array.from({ length: 128 }, (_, i) => ({ date: TM.isoDay(today - 600 + i * 4), label: 'Milestone ' + i }));
  const h = harness(synthetic(3000, 7, today), {}, { MC_GROWTH_EVENTS: events });
  h.tm.open({ cursor: today - 590, speed: 'day', play: true, foreign: false });
  await flush();
  h.frame();
  for (let i = 0; i < 30; i++) h.frame(h.T.PLAY_MS.day); // warm up
  const c0 = h.tm.state().cursor, runs = [];
  for (let r = 0; r < 9; r++) {
    const t0 = process.hrtime.bigint();
    for (let i = 0; i < 40; i++) h.frame(h.T.PLAY_MS.day);
    runs.push(Number(process.hrtime.bigint() - t0) / 1e6 / 40);
  }
  runs.sort((a, b) => a - b);
  console.log('    day step, 3,000 nodes, 128 milestones: median ' + runs[4].toFixed(3) + ' ms (min ' + runs[0].toFixed(3) + ', max ' + runs[8].toFixed(3) + ')');
  assert.strictEqual(h.tm.state().cursor, c0 + 360, 'one step per frame');
  assert.ok(runs[4] < 4, 'median ' + runs[4] + ' ms per step');
});

test('one request per mount; opening at the latest month; markers on the map; counter and note are text', async () => {
  const today = D('2026-12-15');
  const h = harness(synthetic(300, 1, today));
  h.tm.open(null);
  await flush();
  h.frame();
  assert.strictEqual(h.fetches, 1);
  assert.strictEqual(h.opened, 1);
  const data = h.T.decode(synthetic(300, 1, today));
  const p = h.T.periodFor(h.T.normalizeCursor(today, 'month'), 'month');
  const domestic = new Uint8Array(data.n);
  for (let i = 0; i < data.n; i++) domestic[i] = data.foreign[i] ? 0 : 1;
  const counts = h.T.countsAt(h.T.buildIndex(data, domestic), p, h.T.FADE_DAYS);
  assert.ok(counts.active > 0 && counts.fresh > 0 && counts.faded > 0, JSON.stringify(counts));
  assert.strictEqual(h.group().layers.size, counts.active + counts.faded, 'foreign nodes hidden by default');
  assert.strictEqual(h.panel().one('tm-counter').textContent, h.T.counterText(counts, 'month'));
  assert.strictEqual(h.panel().one('tm-date').textContent, 'December 2026');
  assert.strictEqual(h.panel().one('tm-note').textContent, 'First heard by MeshView: more observers also make nodes appear.');
  assert.strictEqual(htmlWrites, 0, 'no innerHTML anywhere');
  assert.deepStrictEqual(h.links[h.links.length - 1], { cursor: h.T.normalizeCursor(today, 'month'), speed: 'month', play: false, foreign: false });
  // Close and open again: still the one request.
  h.tm.close();
  assert.strictEqual(h.closed, 1);
  assert.strictEqual(h.map.layers.size, 0);
  assert.strictEqual(h.links[h.links.length - 1], null, 'closing removes the link params');
  h.tm.open(null);
  await flush();
  h.frame();
  assert.strictEqual(h.fetches, 1, 'reopened from the mount\'s data');
});

test('a step adds, removes and restyles only the nodes that changed; never a rebuild', async () => {
  const today = D('2026-12-15');
  const resp = synthetic(3000, 21, today);
  const h = harness(resp);
  h.tm.open({ cursor: D('2026-06-30'), speed: 'day', play: false, foreign: true });
  await flush();
  h.frame();
  const data = h.T.decode(resp);
  const all = new Uint8Array(data.n).fill(1);
  let prev = bruteStates(data, all, h.T.periodFor(D('2026-06-30'), 'day'), h.T.FADE_DAYS);
  for (let d = 1; d <= 30; d++) {
    const before = Object.assign({}, h.L.ops);
    h.tm.seek(D('2026-06-30') + d);
    h.frame();
    const truth = bruteStates(data, all, h.T.periodFor(D('2026-06-30') + d, 'day'), h.T.FADE_DAYS);
    const delta = diffCount(prev, truth);
    const ops = (h.L.ops.add - before.add) + (h.L.ops.remove - before.remove) + (h.L.ops.setStyle - before.setStyle) - (h.L.ops.created - before.created);
    // setStyle runs once per add (style before adding) and once per restyle.
    const changes = (h.L.ops.add - before.add) + (h.L.ops.remove - before.remove) + (h.L.ops.setStyle - (h.L.ops.add - before.add) - before.setStyle);
    assert.strictEqual(changes, delta, 'day ' + d + ': ' + changes + ' changes for Δ ' + delta);
    assert.ok(ops <= 2 * delta, 'ops ' + ops);
    assert.strictEqual(h.L.ops.clear, 0, 'never cleared');
    prev = truth;
  }
  const st = h.tm.stats();
  assert.ok(st.frames >= 31);
});

test('steps are coalesced into one animation frame; the slider seeks; dragging pauses play', async () => {
  const today = D('2026-12-15');
  const h = harness(synthetic(200, 2, today));
  h.tm.open({ cursor: D('2026-12-31'), speed: 'month', play: true, foreign: false });
  await flush();
  h.frame();
  const slider = h.panel().one('tm-slider');
  const range = h.T.buildRange(h.T.decode(synthetic(200, 2, today)).minDay, today, 'month');
  assert.strictEqual(Number(slider.max), range.count - 1);
  const frames0 = h.tm.stats().frames;
  for (let i = 0; i < 5; i++) { slider.value = String(i); slider.fire('input'); }
  assert.strictEqual(h.frame(), 1, 'one frame queued for five inputs');
  assert.strictEqual(h.tm.stats().frames, frames0 + 1);
  assert.strictEqual(h.tm.state().cursor, h.T.cursorAt(range, 4));
  assert.strictEqual(h.tm.state().play, false, 'scrubbing pauses');
  assert.strictEqual(h.panel().one('tm-play').getAttribute('aria-pressed'), 'false');
});

test('play advances one step per interval, stops at the end; play at the end restarts at the start', async () => {
  const today = D('2026-12-15');
  const h = harness(synthetic(200, 3, today));
  const range = h.T.buildRange(h.T.decode(synthetic(200, 3, today)).minDay, today, 'month');
  h.tm.open({ cursor: h.T.cursorAt(range, range.count - 3), speed: 'month', play: true, foreign: false });
  await flush();
  h.frame();
  assert.strictEqual(h.tm.state().play, true);
  h.frame(h.T.PLAY_MS.month);
  assert.strictEqual(h.tm.state().cursor, h.T.cursorAt(range, range.count - 2));
  h.frame(10); // not yet another step
  assert.strictEqual(h.tm.state().cursor, h.T.cursorAt(range, range.count - 2));
  h.frame(h.T.PLAY_MS.month);
  assert.strictEqual(h.tm.state().cursor, h.T.cursorAt(range, range.count - 1));
  h.frame(h.T.PLAY_MS.month);
  assert.strictEqual(h.tm.state().play, false, 'stopped at the end');
  assert.strictEqual(h.frame(1000), 0, 'no frames while paused');
  h.panel().one('tm-play').fire('click');
  h.frame();
  assert.strictEqual(h.tm.state().cursor, h.T.cursorAt(range, 0), 'restarted at the start');
  assert.strictEqual(h.tm.state().play, true);
  // During play the link is written at most once per LINK_WRITE_MS (Safari
  // refuses more than 100 replaceState calls in 30 s), and the last one is
  // never lost.
  h.panel().find('tm-speed-btn').find((b) => b.getAttribute('data-speed') === 'day').fire('click');
  h.frame();
  const n0 = h.links.length, c0 = h.tm.state().cursor;
  for (let i = 0; i < 40; i++) h.frame(h.T.PLAY_MS.day);
  assert.ok(h.tm.state().cursor - c0 >= 39, 'played ' + (h.tm.state().cursor - c0) + ' days');
  const writes = h.links.length - n0;
  assert.ok(writes >= 1 && writes <= Math.ceil(40 * h.T.PLAY_MS.day / h.T.LINK_WRITE_MS) + 1, writes + ' link writes for 40 steps');
  const lag = h.tm.state().cursor - h.links[h.links.length - 1].cursor;
  assert.ok(lag >= 0 && lag <= h.T.LINK_WRITE_MS / h.T.PLAY_MS.day + 1, 'the link trails by ' + lag + ' steps at most');
  h.panel().one('tm-play').fire('click');
  assert.deepStrictEqual(h.links[h.links.length - 1], plain(h.tm.state()), 'pause writes the moment at once');
  assert.strictEqual(h.tm.state().play, false);
});

test('the role filter and the foreign toggle refilter with ops only for the nodes they change', async () => {
  const today = D('2026-12-15');
  const resp = synthetic(600, 4, today);
  const h = harness(resp);
  h.tm.open({ cursor: today, speed: 'day', play: false, foreign: false });
  await flush();
  h.frame();
  const data = h.T.decode(resp);
  const p = h.T.periodFor(today, 'day');
  const mask = (f) => { const m = new Uint8Array(data.n); for (let i = 0; i < data.n; i++) m[i] = f(i) ? 1 : 0; return m; };
  const visible = (m) => Array.from(bruteStates(data, m, p, h.T.FADE_DAYS)).filter(Boolean).length;
  assert.strictEqual(h.group().layers.size, visible(mask((i) => !data.foreign[i])), 'foreign hidden by default');
  h.filters.repeater = false;
  h.tm.refilter();
  assert.strictEqual(h.group().layers.size, visible(mask((i) => !data.foreign[i] && data.role[i] !== 'repeater')));
  assert.ok([...h.group().layers].every((m) => data.role[m.tmIdx] !== 'repeater'));
  const foreignBox = h.panel().one('tm-foreign').children.find((c) => c.tagName === 'INPUT');
  foreignBox.checked = true;
  foreignBox.fire('change');
  assert.strictEqual(h.group().layers.size, visible(mask((i) => data.role[i] !== 'repeater')));
  assert.strictEqual(h.links[h.links.length - 1].foreign, true);
  const counts = h.T.countsAt(h.T.buildIndex(data, mask((i) => data.role[i] !== 'repeater')), p, h.T.FADE_DAYS);
  assert.strictEqual(h.panel().one('tm-counter').textContent, h.T.counterText(counts, 'day'));
});

test('a speed change keeps the moment; markers use the role colours; a click opens a text popup', async () => {
  const today = D('2026-12-15');
  const h = harness(synthetic(200, 6, today));
  h.tm.open({ cursor: D('2026-09-16'), speed: 'day', play: false, foreign: true });
  await flush();
  h.frame();
  h.panel().find('tm-speed-btn').find((b) => b.getAttribute('data-speed') === 'month').fire('click');
  h.frame();
  assert.strictEqual(h.tm.state().speed, 'month');
  assert.strictEqual(h.T.isoDay(h.tm.state().cursor), '2026-09-30');
  assert.strictEqual(h.panel().one('tm-date').textContent, 'September 2026');
  const m = [...h.group().layers][0];
  const data = h.T.decode(synthetic(200, 6, today));
  assert.strictEqual(m.options.fillColor, { repeater: '#dc2626', companion: '#2563eb', room: '#15803d', sensor: '#b45309' }[data.role[m.tmIdx]]);
  h.group().handlers.click({ layer: m });
  const pop = h.L.popups[h.L.popups.length - 1];
  assert.ok(pop.content.textContent.includes(data.name[m.tmIdx]));
  assert.ok(pop.content.textContent.includes('First heard by MeshView'));
  // The link is the server's short key, which the node page resolves (#772).
  const link = pop.content.find('tm-popup-link')[0];
  assert.strictEqual(link.href, '#/nodes/' + data.key[m.tmIdx]);
  assert.strictEqual(data.key[m.tmIdx].length, 8);
  assert.strictEqual(htmlWrites, 0);
});

test('a popup is panned clear of the panel: its bottom padding is the panel\'s height above the map edge', async () => {
  const today = D('2026-12-15');
  const h = harness(synthetic(50, 7, today));
  h.tm.open({ cursor: today, speed: 'month', play: false, foreign: true });
  await flush();
  h.frame();
  h.map.getContainer = () => ({ getBoundingClientRect: () => ({ top: 52, bottom: 504 }) });
  h.panel().getBoundingClientRect = () => ({ top: 307.4, bottom: 482 });
  const m = [...h.group().layers][0];
  h.group().handlers.click({ layer: m });
  const o = h.L.popups[h.L.popups.length - 1].o;
  assert.strictEqual(o.autoPan, true);
  assert.deepStrictEqual(plain(o.autoPanPaddingBottomRight), [5, Math.ceil(504 - 307.4) + 5]);
  // A taller panel (the legend opened) pads more.
  h.panel().getBoundingClientRect = () => ({ top: 277, bottom: 482 });
  h.group().handlers.click({ layer: m });
  assert.deepStrictEqual(plain(h.L.popups[h.L.popups.length - 1].o.autoPanPaddingBottomRight), [5, 504 - 277 + 5]);
});

// #1471: on a phone Map Controls opened over the panel and covered its
// Download timelapse button. The panel publishes the room it takes from the
// bottom of its mount as --tm-panel-room (style.css stops Map Controls above
// it), kept current by a ResizeObserver on the panel and the mount, and
// removed with the panel.
test('#1471 the panel publishes its room above the mount\'s bottom as --tm-panel-room, follows resizes, clears on close', async () => {
  const today = D('2026-12-15');
  const observers = [];
  class FakeRO {
    constructor(cb) { this.cb = cb; this.els = []; this.off = false; observers.push(this); }
    observe(el) { this.els.push(el); }
    disconnect() { this.off = true; this.els = []; }
  }
  const h = harness(synthetic(50, 7, today), null, { ResizeObserver: FakeRO });
  const props = {};
  h.mount.style = {
    setProperty: (k, v) => { props[k] = v; },
    removeProperty: (k) => { delete props[k]; },
  };
  h.mount.getBoundingClientRect = () => ({ top: 52, bottom: 504 });
  h.tm.open({ cursor: today, speed: 'month', play: false, foreign: true });
  await flush();
  h.frame();
  assert.strictEqual(observers.length, 1, 'one observer');
  const ro = observers[0];
  assert.ok(ro.els.includes(h.panel()) && ro.els.includes(h.mount), 'observes the panel and the mount');
  h.panel().getBoundingClientRect = () => ({ top: 307.4, bottom: 482 });
  ro.cb([]);
  assert.strictEqual(props['--tm-panel-room'], Math.ceil(504 - 307.4) + 'px');
  // The legend opened: a taller panel takes more room.
  h.panel().getBoundingClientRect = () => ({ top: 260, bottom: 482 });
  ro.cb([]);
  assert.strictEqual(props['--tm-panel-room'], '244px');
  h.tm.close();
  assert.ok(!('--tm-panel-room' in props), 'removed on close');
  assert.ok(ro.off, 'the observer stops on close');
  // Reopened: a fresh observer, and destroy stops it too.
  h.tm.open(null);
  await flush();
  assert.strictEqual(observers.length, 2);
  h.tm.destroy();
  assert.ok(observers[1].off && !('--tm-panel-room' in props), 'destroy stops and clears');
});

test('#1471 without ResizeObserver or a measurable panel, opening still works and publishes 0px', async () => {
  const today = D('2026-12-15');
  const h = harness(synthetic(50, 7, today));
  const props = {};
  h.mount.style = { setProperty: (k, v) => { props[k] = v; }, removeProperty: (k) => { delete props[k]; } };
  h.tm.open({ cursor: today, speed: 'month', play: false, foreign: true });
  await flush();
  h.frame();
  assert.strictEqual(props['--tm-panel-room'], '0px');
  h.tm.close();
  assert.ok(!('--tm-panel-room' in props));
});

test('a missing theme variable falls back to another theme variable, never to a colour name', async () => {
  const today = D('2026-12-15');
  const rows = [node('a', 'repeater', D('2026-01-10'), today), node('b', 'mystery', D('2026-01-11'), today)];
  for (const [vars, stroke] of [[{ '--text': '#111111', '--card-bg': '#fefefe' }, '#fefefe'], [{ '--text': '#111111' }, '#111111']]) {
    const h = harness(response(rows, today), null, { getComputedStyle: () => ({ getPropertyValue: (v) => vars[v] || '' }) });
    h.tm.open({ cursor: today, speed: 'month', play: false, foreign: true });
    await flush();
    h.frame();
    const shown = [...h.group().layers];
    const byRole = (r) => shown.find((m) => h.T.decode(response(rows, today)).role[m.tmIdx] === r);
    assert.strictEqual(byRole('repeater').options.color, stroke, 'the dot border: --mc-marker-stroke-color, else --card-bg, else --text');
    assert.strictEqual(byRole('mystery').options.fillColor, '#111111', 'a role with no colour: --text-muted, else --text');
    const used = shown.map((m) => [m.options.color, m.options.fillColor]).flat();
    assert.ok(used.every((c) => /^#/.test(c)), 'no colour names: ' + used.join(','));
  }
});

test('zooming restyles the shown markers to the new size, once per zoom, and stops when closed', async () => {
  const today = D('2026-12-15');
  const h = harness(synthetic(500, 12, today));
  h.tm.open({ cursor: D('2026-10-31'), speed: 'month', play: false, foreign: true });
  await flush();
  h.frame();
  const shown = [...h.group().layers];
  assert.ok(shown.length > 50, 'enough markers to see: ' + shown.length);
  const fresh = shown.filter((m) => m.options.color === '#111111');
  const plainOnes = shown.filter((m) => m.options.color !== '#111111');
  assert.ok(fresh.length && plainOnes.length, 'both new and other markers');
  assert.ok(plainOnes.every((m) => m.options.radius === h.T.markerRadius(7) && m.options.weight === 1), 'country size at zoom 7');
  assert.ok(plainOnes.every((m) => m.options.color === '#fafafa' || m.options.opacity < 0.5), 'stroke from --mc-marker-stroke-color');
  const before = h.L.ops.setStyle;
  h.map.zoomTo(12);
  assert.strictEqual(h.L.ops.setStyle - before, shown.length, 'one restyle per shown marker');
  assert.ok(plainOnes.every((m) => m.options.radius === h.T.markerRadius(12)), 'bigger at zoom 12');
  assert.ok(fresh.every((m) => m.options.radius > h.T.markerRadius(12) && m.options.radius <= h.T.markerRadius(12) + 1));
  // A marker shown after the zoom is made at the new size.
  h.tm.seek(D('2026-12-15'));
  h.frame();
  assert.ok([...h.group().layers].every((m) => m.options.radius >= h.T.markerRadius(12)));
  h.tm.close();
  const after = h.L.ops.setStyle;
  h.map.zoomTo(5);
  assert.strictEqual(h.L.ops.setStyle, after, 'no restyle while closed');
  assert.strictEqual((h.map.handlers.zoomend || []).length, 0, 'the zoom listener is removed');
});

test('the slider starts at the earliest first heard in the data, not a fixed date', async () => {
  const today = D('2026-12-15');
  const rows = [node('a', 'repeater', D('2026-07-14'), today), node('b', 'repeater', D('2026-09-01'), today), node('c', 'companion', D('2026-11-20'), today)];
  const h = harness(response(rows, today));
  h.tm.open(null);
  await flush();
  h.frame();
  const slider = h.panel().one('tm-slider');
  assert.strictEqual(Number(slider.min), 0);
  assert.strictEqual(Number(slider.max), 5, 'July to December: 6 months');
  slider.value = '0';
  slider.fire('input');
  h.frame();
  assert.strictEqual(h.panel().one('tm-date').textContent, 'July 2026');
  assert.strictEqual(h.panel().one('tm-counter').textContent, '1 active, 1 new this month');
  const older = harness(response([node('z', 'repeater', D('2026-05-02'), today)].concat(rows), today));
  older.tm.open(null);
  await flush();
  older.frame();
  assert.strictEqual(Number(older.panel().one('tm-slider').max), 7, 'May to December: 8 months');
});

test('a failed request shows an error and the next open retries; destroy removes everything', async () => {
  let n = 0;
  const h = harness(null, { fetchData: () => { n++; return n === 1 ? Promise.reject(new Error('503')) : Promise.resolve(synthetic(10, 8, D('2026-12-15'))); } });
  h.tm.open(null);
  await flush(); await flush();
  const status = h.panel().one('tm-status');
  assert.strictEqual(status.hidden, false);
  assert.ok(/could not load/i.test(status.textContent));
  h.tm.close();
  h.tm.open(null);
  await flush(); await flush();
  h.frame();
  assert.strictEqual(n, 2);
  assert.ok(h.group().layers.size > 0);
  h.tm.destroy();
  assert.strictEqual(h.map.layers.size, 0);
  assert.strictEqual(h.mount.find('tm-panel').length, 0);
  assert.strictEqual(h.map.controls.length, 0);
});

test('the toggle button opens and closes it, and says so', async () => {
  const h = harness(synthetic(20, 9, D('2026-12-15')));
  h.tm.addToggle();
  const ctl = h.map.controls[0];
  assert.strictEqual(ctl.position, 'topleft');
  const btn = ctl.el.one('tm-toggle');
  assert.strictEqual(btn.getAttribute('aria-pressed'), 'false');
  btn.fire('click');
  await flush();
  h.frame();
  assert.strictEqual(h.tm.isOpen(), true);
  assert.strictEqual(btn.getAttribute('aria-pressed'), 'true');
  btn.fire('click');
  assert.strictEqual(h.tm.isOpen(), false);
  assert.strictEqual(btn.getAttribute('aria-pressed'), 'false');
});

section('=== the legend ===');

// A fake matchMedia: one query list whose matches the test flips.
function fakeMedia(matches) {
  const mq = new Target();
  mq.matches = matches;
  mq.media = '(max-width: 640px)';
  const media = (q) => (q === '(max-width: 640px)' ? mq : { matches: false, addEventListener() {}, removeEventListener() {} });
  media.mq = mq;
  return media;
}
const legendItems = (h) => h.panel().one('tm-legend').find('tm-legend-item');
const legendText = (h) => legendItems(h).map((li) => li.textContent);
const swatch = (li) => li.all().find((e) => e.tagName === 'CIRCLE');

// The legend's fade words must say what stateOf does (review of round 3:
// "silent > 30 days" said the opposite). Read the days from the label as
// shown, and check them against stateOf's thresholds.
test('the fade label matches stateOf: faded from the first silent day, gone after the days it names', () => {
  const label = TM.fadeLabel(TM.FADE_DAYS);
  const m = /^Fading: silent, gone after (\d+) days$/.exec(label);
  assert.ok(m, 'label: ' + label);
  const days = Number(m[1]);
  assert.strictEqual(days, TM.FADE_DAYS);
  const p = { lo: 1000, hi: 1029 };
  assert.strictEqual(TM.stateOf(500, p.lo, p, TM.FADE_DAYS), TM.ACTIVE, 'heard on the first day: active');
  assert.strictEqual(TM.stateOf(500, p.lo - 1, p, TM.FADE_DAYS), TM.FADED, 'silent since the day before: already fading');
  assert.strictEqual(TM.stateOf(500, p.lo - days, p, TM.FADE_DAYS), TM.FADED, 'silent ' + days + ' days: still fading');
  assert.strictEqual(TM.stateOf(500, p.lo - days - 1, p, TM.FADE_DAYS), TM.ABSENT, 'silent longer: gone');
});

test('legendRoles: the roles in the data and the filter, in the map legend\'s order, unknown ones last', () => {
  const on = () => true;
  assert.deepStrictEqual(plain(TM.legendRoles(['sensor', 'companion', 'repeater', 'companion'], on)), ['repeater', 'companion', 'sensor']);
  assert.deepStrictEqual(plain(TM.legendRoles(['unknown', 'observer', 'room', 'zz', 'repeater'], on)), ['repeater', 'room', 'observer', 'unknown', 'zz']);
  assert.deepStrictEqual(plain(TM.legendRoles(['repeater', 'companion'], (r) => r !== 'repeater')), ['companion']);
  assert.deepStrictEqual(plain(TM.legendRoles([], on)), []);
});

test('the legend: the roles shown in their colours, then new and fading, drawn as the dots are; text only', async () => {
  const today = D('2026-12-15');
  const rows = [node('a', 'repeater', D('2026-07-14'), today), node('b', 'companion', D('2026-09-01'), today),
    node('c', 'observer', D('2026-11-20'), today), node('d', 'companion', D('2026-11-21'), today)];
  const h = harness(response(rows, today));
  h.tm.open(null);
  await flush();
  h.frame();
  const legend = h.panel().one('tm-legend');
  assert.strictEqual(legend.hidden, false, 'open on a wide screen');
  const kids = h.panel().children.map((c) => c.className);
  assert.strictEqual(kids.indexOf('tm-legend'), kids.indexOf('tm-now') + 1, 'right under the counter: ' + kids.join(', '));
  assert.deepStrictEqual(legendText(h), ['Repeaters', 'Companions', 'Observers', 'New this month', 'Fading: silent, gone after 30 days']);
  const items = legendItems(h);
  assert.deepStrictEqual(items.map((li) => li.getAttribute('data-role') || li.getAttribute('data-state')), ['repeater', 'companion', 'observer', 'new', 'faded']);
  const colours = { text: '#111111', muted: '#777777', stroke: '#fafafa' };
  const want = [
    h.T.markerStyle(h.T.ACTIVE, '#dc2626', h.T.LEGEND_ZOOM, colours),
    h.T.markerStyle(h.T.ACTIVE, '#2563eb', h.T.LEGEND_ZOOM, colours),
    h.T.markerStyle(h.T.ACTIVE, '#7c3aed', h.T.LEGEND_ZOOM, colours),
    h.T.markerStyle(h.T.NEW, '#dc2626', h.T.LEGEND_ZOOM, colours),
    h.T.markerStyle(h.T.FADED, '#dc2626', h.T.LEGEND_ZOOM, colours),
  ];
  items.forEach((li, i) => {
    const c = swatch(li), w = want[i];
    assert.ok(c, 'a swatch circle in ' + li.textContent);
    assert.deepStrictEqual([c.getAttribute('r'), c.getAttribute('fill'), c.getAttribute('fill-opacity'), c.getAttribute('stroke'), c.getAttribute('stroke-width'), c.getAttribute('stroke-opacity')],
      [String(w.radius), w.fillColor, String(w.fillOpacity), w.color, String(w.weight), String(w.opacity)], li.textContent);
  });
  assert.ok(items.every((li) => li.all().filter((e) => e.tagName === 'SVG').every((svg) => svg.getAttribute('aria-hidden') === 'true')), 'swatches are decoration');
  assert.strictEqual(htmlWrites, 0, 'no innerHTML');
});

test('the legend follows the role filter and the step, and is not rebuilt per frame', async () => {
  const today = D('2026-12-15');
  const h = harness(synthetic(300, 3, today));
  h.tm.open({ cursor: D('2026-06-30'), speed: 'month', play: false, foreign: true });
  await flush();
  h.frame();
  assert.deepStrictEqual(legendText(h), ['Repeaters', 'Companions', 'Room Servers', 'Sensors', 'New this month', 'Fading: silent, gone after 30 days']);
  const first = legendItems(h)[0];
  h.tm.seek(D('2026-08-31'));
  h.frame();
  assert.strictEqual(legendItems(h)[0], first, 'a step keeps the legend');
  h.filters.repeater = false;
  h.filters.sensor = false;
  h.tm.refilter();
  assert.deepStrictEqual(legendText(h), ['Companions', 'Room Servers', 'New this month', 'Fading: silent, gone after 30 days']);
  assert.strictEqual(swatch(legendItems(h)[2]).getAttribute('fill'), '#2563eb', 'the states take the first role shown');
  for (const r of ['companion', 'room']) h.filters[r] = false;
  h.tm.refilter();
  assert.deepStrictEqual(legendText(h), ['New this month', 'Fading: silent, gone after 30 days']);
  assert.strictEqual(swatch(legendItems(h)[0]).getAttribute('fill'), '#777777', 'no role shown: --text-muted');
  for (const r of ['companion', 'room']) h.filters[r] = true;
  h.tm.refilter();
  h.panel().find('tm-speed-btn').find((b) => b.getAttribute('data-speed') === 'week').fire('click');
  h.frame();
  assert.deepStrictEqual(legendText(h).slice(-2), ['New this week', 'Fading: silent, gone after 30 days']);
});

test('on a phone the legend is closed behind a Legend button in the header, and opens and closes', async () => {
  const today = D('2026-12-15');
  const media = fakeMedia(true);
  const h = harness(synthetic(100, 5, today), null, { matchMedia: media });
  h.tm.open(null);
  await flush();
  h.frame();
  const legend = h.panel().one('tm-legend');
  const btn = h.panel().one('tm-head').one('tm-legend-btn');
  assert.strictEqual(legend.hidden, true, 'closed by default on a phone');
  assert.strictEqual(btn.hidden, false);
  assert.strictEqual(btn.textContent, 'Legend');
  assert.strictEqual(btn.getAttribute('aria-expanded'), 'false');
  assert.strictEqual(btn.getAttribute('aria-controls'), legend.getAttribute('id'));
  assert.ok(legend.getAttribute('id'), 'the legend has an id');
  btn.fire('click');
  assert.strictEqual(legend.hidden, false);
  assert.strictEqual(btn.getAttribute('aria-expanded'), 'true');
  btn.fire('click');
  assert.strictEqual(legend.hidden, true);
  // Turned to a wide screen: always shown, no button; and back.
  media.mq.matches = false;
  media.mq.fire('change');
  assert.strictEqual(legend.hidden, false);
  assert.strictEqual(btn.hidden, true);
  media.mq.matches = true;
  media.mq.fire('change');
  assert.strictEqual(legend.hidden, true);
  assert.strictEqual(btn.hidden, false);
  h.tm.close();
  assert.strictEqual((media.mq.listeners.change || []).length, 0, 'the media listener is removed');
  // A wide screen: no button, the legend open.
  const w = harness(synthetic(100, 5, today), null, { matchMedia: fakeMedia(false) });
  w.tm.open(null);
  await flush();
  w.frame();
  assert.strictEqual(w.panel().one('tm-legend').hidden, false);
  assert.strictEqual(w.panel().one('tm-legend-btn').hidden, true);
});

section('=== #1038 M6 and #1460: Download timelapse ===');

// The real link builder (public/node-share.js), on its own window.
function realShare(cfg) {
  const window = { location: { origin: 'https://mesh.example', pathname: '/' }, MC_SHARE_CFG: cfg === undefined ? { growth: true } : cfg };
  vm.runInContext(read('public/node-share.js'), vm.createContext({ window, URLSearchParams, encodeURIComponent, console }), { filename: 'node-share.js' });
  return window;
}
const GIF = 'https://mesh.example/api/analytics/growth/timelapse.gif';
// gifHarness: the time machine with map.js's timelapseLink option over the
// real builder; asked records each query the time machine made.
function gifHarness(resp, cfg) {
  const share = realShare(cfg);
  const asked = [];
  const h = harness(resp, {
    timelapseLink: (q) => { asked.push(plain(q)); return share.GrowthShare.timelapseLink({ scope: 'all', step: q.step, foreign: q.foreign, roles: q.roles, days: q.days }); },
  }, { GrowthShare: share.GrowthShare });
  h.share = share;
  h.asked = asked;
  return h;
}

test('Download timelapse: a 44 px icon link in the header, the GIF of the step, the ticked roles and foreign (#1460)', async () => {
  const today = D('2026-12-15');
  const h = gifHarness(synthetic(200, 3, today));
  h.tm.open({ cursor: D('2026-12-31'), speed: 'month', play: false, foreign: false });
  await flush();
  h.frame();
  const a = h.panel().one('tm-gif');
  assert.strictEqual(a.tagName, 'A');
  assert.strictEqual(a.parentNode, h.panel().one('tm-head'), 'in the header row: no extra height');
  assert.strictEqual(a.hidden, false);
  // The harness's map has no observer filter: every node type ticked.
  assert.strictEqual(a.getAttribute('href'), GIF + '?step=month');
  assert.strictEqual(a.getAttribute('download'), '', 'downloads under the server\'s file name');
  assert.strictEqual(a.getAttribute('aria-label'), 'Download timelapse');
  assert.strictEqual(a.getAttribute('title'), 'A GIF of the network, month by month (observers are not in the GIF)');
  assert.strictEqual(a.getAttribute('data-testid'), 'tm-gif');
  assert.strictEqual(htmlWrites, 0, 'no innerHTML');
  const speed = (v) => h.panel().find('tm-speed-btn').find((b) => b.getAttribute('data-speed') === v).fire('click');
  speed('week');
  assert.strictEqual(a.getAttribute('href'), GIF + '?step=week');
  // #1460: a day step is a day GIF, the last 104 days.
  speed('day');
  assert.strictEqual(a.getAttribute('href'), GIF + '?step=day');
  assert.strictEqual(a.getAttribute('title'), 'A GIF of the network, day by day, the last 104 days (observers are not in the GIF)');
  const box = h.panel().one('tm-foreign').children.find((c) => c.tagName === 'INPUT');
  box.checked = true;
  box.fire('change');
  assert.strictEqual(a.getAttribute('href'), GIF + '?step=day&foreign=1');
  speed('month');
  assert.strictEqual(a.getAttribute('href'), GIF + '?step=month&foreign=1');
  // A role unticked on the map while the panel is open: the link follows.
  h.filters.observer = false;
  h.filters.companion = false;
  h.tm.refilter();
  assert.strictEqual(a.getAttribute('href'), GIF + '?role=repeater,room,sensor&step=month&foreign=1');
  assert.strictEqual(a.getAttribute('title'), 'A GIF of the repeaters, rooms and sensors, month by month, foreign nodes included');
  h.filters.companion = true;
  h.tm.refilter();
  assert.strictEqual(a.getAttribute('href'), GIF + '?step=month&foreign=1');
  assert.ok(h.asked.every((q) => Object.keys(q).sort().join() === 'days,foreign,roles,step'), JSON.stringify(h.asked));
});

test('Download timelapse: the link follows a role changed before the history has loaded (#1460)', async () => {
  const today = D('2026-12-15');
  let release;
  const share = realShare();
  const resp = synthetic(50, 4, today);
  const g = harness(resp, {
    fetchData: () => new Promise((r) => { release = () => r(resp); }),
    timelapseLink: (q) => share.GrowthShare.timelapseLink({ scope: 'all', step: q.step, foreign: q.foreign, roles: q.roles }),
  }, { GrowthShare: share.GrowthShare });
  g.tm.open(null);
  await flush();
  const a = g.panel().one('tm-gif');
  assert.strictEqual(a.getAttribute('href'), GIF + '?step=month');
  g.filters.repeater = false;
  g.tm.refilter();
  assert.strictEqual(a.getAttribute('href'), GIF + '?role=companion,room,sensor&step=month', 'the link waited for the history');
  release();
  await flush();
  g.frame();
  assert.strictEqual(a.getAttribute('href'), GIF + '?role=companion,room,sensor&step=month');
});

test('Download timelapse: no node type ticked: off, says why, stays in the tab order (#1460)', async () => {
  const today = D('2026-12-15');
  const h = gifHarness(synthetic(50, 4, today));
  h.tm.open(null);
  await flush();
  h.frame();
  const a = h.panel().one('tm-gif');
  const note = h.panel().one('tm-gif-note');
  assert.strictEqual(note.hidden, true);
  for (const r of ['repeater', 'companion', 'room', 'sensor']) h.filters[r] = false;
  h.filters.observer = true;
  h.tm.refilter();
  assert.strictEqual(a.hidden, false, 'hidden instead of off');
  assert.strictEqual(a.getAttribute('href'), null);
  assert.strictEqual(a.getAttribute('aria-disabled'), 'true');
  assert.strictEqual(a.getAttribute('role'), 'link');
  assert.strictEqual(a.getAttribute('tabindex'), '0');
  assert.strictEqual(note.hidden, false);
  assert.strictEqual(note.textContent, 'Choose a node type: observers are not in the GIF.');
  assert.strictEqual(a.getAttribute('aria-describedby'), note.getAttribute('id'));
  assert.strictEqual(a.getAttribute('title'), note.textContent);
  h.filters.room = true;
  h.tm.refilter();
  assert.strictEqual(a.getAttribute('href'), GIF + '?role=room&step=month');
  for (const k of ['aria-disabled', 'role', 'tabindex', 'aria-describedby']) assert.strictEqual(a.getAttribute(k), null, k);
  assert.strictEqual(note.hidden, true);
});

// PR #1466 review F3: by day, a history longer than the GIF's 104 days
// says so under the header before the download, visible on touch, and
// describes the link; by week, or with a shorter history, nothing shows.
test('Download timelapse: by day, a line names the GIF\'s last 104 days when the history is longer (#1466)', async () => {
  const today = D('2026-12-15');
  const h = gifHarness(synthetic(200, 3, today));
  h.tm.open(null);
  await flush();
  h.frame();
  const a = h.panel().one('tm-gif');
  const note = h.panel().one('tm-gif-note');
  const speed = (v) => h.panel().find('tm-speed-btn').find((b) => b.getAttribute('data-speed') === v).fire('click');
  assert.strictEqual(note.hidden, true, 'by month: no line');
  speed('day');
  assert.ok(h.asked[h.asked.length - 1].days > 104, JSON.stringify(h.asked[h.asked.length - 1]));
  assert.strictEqual(note.hidden, false);
  assert.strictEqual(note.textContent, 'GIF: the last 104 days');
  assert.strictEqual(a.getAttribute('aria-describedby'), note.getAttribute('id'));
  assert.strictEqual(a.getAttribute('href'), GIF + '?step=day', 'still a link');
  for (const k of ['aria-disabled', 'role', 'tabindex']) assert.strictEqual(a.getAttribute(k), null, k);
  // Off wins over the hint; ticked again, the hint is back.
  for (const r of ['repeater', 'companion', 'room', 'sensor']) h.filters[r] = false;
  h.tm.refilter();
  assert.strictEqual(note.textContent, 'Choose a node type: observers are not in the GIF.');
  h.filters.room = true;
  h.tm.refilter();
  assert.strictEqual(note.textContent, 'GIF: the last 104 days');
  speed('week');
  assert.strictEqual(note.hidden, true, 'by week: no line');
  assert.strictEqual(a.getAttribute('aria-describedby'), null);
  // A history of 104 days fits the GIF: no line by day.
  const s = gifHarness(response([node('a', 'repeater', today - 103, today), node('b', 'room', today - 10, today)], today));
  s.tm.open(null);
  await flush();
  s.frame();
  s.panel().find('tm-speed-btn').find((b) => b.getAttribute('data-speed') === 'day').fire('click');
  assert.strictEqual(s.asked[s.asked.length - 1].days, 104);
  assert.strictEqual(s.panel().one('tm-gif-note').hidden, true);
  assert.strictEqual(s.panel().one('tm-gif').getAttribute('aria-describedby'), null);
});

// The server cuts after its own filter, so the line counts from the first
// node the GIF keeps, not from the whole history's.
test('Download timelapse: the 104 days line follows the ticked types and foreign (#1466)', async () => {
  const today = D('2026-12-15');
  const h = gifHarness(response([
    node('a', 'repeater', today - 300, today), node('b', 'sensor', today - 80, today),
    node('c', 'observer', today - 400, today), node('d', 'sensor', today - 200, today, { x: 1 }),
  ], today));
  h.tm.open(null);
  await flush();
  h.frame();
  const a = h.panel().one('tm-gif'), note = h.panel().one('tm-gif-note');
  h.panel().find('tm-speed-btn').find((b) => b.getAttribute('data-speed') === 'day').fire('click');
  const last = () => h.asked[h.asked.length - 1].days;
  assert.strictEqual(last(), 301, 'the repeater, not the older observer');
  assert.strictEqual(note.textContent, 'GIF: the last 104 days');
  h.filters.repeater = false;
  h.tm.refilter();
  assert.strictEqual(last(), 81);
  assert.strictEqual(note.hidden, true, 'the sensors fit');
  assert.ok(!/104/.test(a.getAttribute('title')), a.getAttribute('title'));
  const box = h.panel().one('tm-foreign').children.find((c) => c.tagName === 'INPUT');
  box.checked = true;
  box.fire('change');
  assert.strictEqual(last(), 201, 'the older foreign sensor counts now');
  assert.strictEqual(note.hidden, false);
});

test('Download timelapse: hidden while the server does not offer it, and without the option', async () => {
  const today = D('2026-12-15');
  const h = gifHarness(synthetic(50, 4, today), null);
  h.tm.open(null);
  await flush();
  h.frame();
  const a = h.panel().one('tm-gif');
  assert.strictEqual(a.hidden, true);
  assert.strictEqual(a.getAttribute('href'), null);
  // The share config arrives later: the next change shows it.
  h.share.MC_SHARE_CFG = { growth: true };
  h.panel().find('tm-speed-btn').find((b) => b.getAttribute('data-speed') === 'week').fire('click');
  assert.strictEqual(a.hidden, false);
  assert.strictEqual(a.getAttribute('href'), GIF + '?step=week');
  const w = harness(synthetic(50, 4, today));
  w.tm.open(null);
  await flush();
  w.frame();
  assert.strictEqual(w.panel().one('tm-gif').hidden, true);
  assert.strictEqual(w.panel().one('tm-gif-note').hidden, true);
});

test('map.js hands the time machine GrowthShare\'s timelapse link of the step, foreign and roles; the button state is GrowthShare\'s', () => {
  assert.ok(!/aria-disabled/.test(read('public/map-timemachine.js')), 'the off state is set in the time machine, not in GrowthShare.showTimelapse');
  const src = read('public/map.js');
  assert.ok(/timelapseLink: function \(q\) \{[^}]*GrowthShare\.timelapseLink\(\{ scope: 'all', step: q\.step, foreign: q\.foreign, roles: q\.roles, days: q\.days \}\)/.test(src), 'map.js does not pass timelapseLink');
});

(async () => {
  for (const t of queue) {
    if (t.title) { console.log('\n' + t.title); continue; }
    try { await t.fn(); passed++; console.log('  ✓ ' + t.name); } catch (e) { failed++; console.log('  ✗ ' + t.name + '\n    ' + (e && e.stack || e)); }
  }
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})();
