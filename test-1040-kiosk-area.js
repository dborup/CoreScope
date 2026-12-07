/* test-1040-kiosk-area.js
 * #1040 M1 — a DAGI kiosk link (#/live?kiosk=1&kommune=0751) opens the
 * kiosk on that one area. Unit tests for the real public/live-kiosk.js,
 * public/dagi-filter.js, public/dagi-outline.js and live.js's
 * initLiveDagi()/fitKioskArea() in vm sandboxes with fakes:
 *   parseKioskParams()  area from kommune, landsdel, dkregion, postnr
 *   stripKioskParams()  exit drops the DAGI param too
 *   fitOptions()        the kiosk fit: the safe-area inset, maxZoom 12
 *   DagiFilter          a kiosk hash is the selection, never saved, never
 *                       the viewer's saved one; exit restores the saved one;
 *                       syncFromUrl keeps tour= and tour=A,B as written
 *   create()            an area is one static step fitted with fly(); a
 *                       tour in the same link is skipped with the note; a
 *                       burst of the map's resize events refits once
 *   DagiOutline         fitTo replaces the fixed 24 px padding
 *   live.js             the outline's fit goes to the kiosk, not the map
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

// ── Fake DOM, timers and clock (as test-883-kiosk-tour.js) ────────────────
class Target {
  constructor() { this.listeners = {}; }
  addEventListener(t, fn) { (this.listeners[t] = this.listeners[t] || []).push(fn); }
  removeEventListener(t, fn) { this.listeners[t] = (this.listeners[t] || []).filter((f) => f !== fn); }
  count(t) { return t ? (this.listeners[t] || []).length : Object.values(this.listeners).reduce((n, a) => n + a.length, 0); }
  fire(t, e) {
    e = Object.assign({ type: t, preventDefault() {} }, e || {});
    (this.listeners[t] || []).slice().forEach((fn) => fn(e));
    return e;
  }
}
class El extends Target {
  constructor(tag) {
    super();
    this.tagName = tag.toUpperCase(); this.children = []; this.parentNode = null;
    this.attrs = {}; this.className = ''; this.hidden = false; this.style = {}; this._text = ''; this.type = '';
  }
  get classList() {
    const self = this;
    const list = () => self.className.split(/\s+/).filter(Boolean);
    return {
      contains: (c) => list().includes(c),
      add: (c) => { if (!list().includes(c)) self.className = list().concat(c).join(' '); },
      remove: (c) => { self.className = list().filter((x) => x !== c).join(' '); },
      toggle: (c, on) => { if (on === undefined) on = !list().includes(c); if (on) self.classList.add(c); else self.classList.remove(c); },
    };
  }
  get textContent() { return this._text + this.children.map((c) => c.textContent).join(''); }
  set textContent(v) { this.children = []; this._text = String(v); }
  appendChild(c) { if (c.parentNode) c.parentNode.removeChild(c); c.parentNode = this; this.children.push(c); return c; }
  removeChild(c) { const i = this.children.indexOf(c); if (i !== -1) this.children.splice(i, 1); c.parentNode = null; return c; }
  contains(o) { for (let n = o; n; n = n.parentNode) if (n === this) return true; return false; }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; }
  focus() {}
  all() { return [this].concat(...this.children.map((c) => c.all())); }
  find(cls) { return this.all().filter((e) => e.classList.contains(cls)); }
}
function makeDoc() {
  const doc = new El('document');
  doc.body = new El('body');
  doc.createElement = (t) => new El(t);
  doc.hidden = false;
  doc.fullscreenElement = null;
  doc.fullscreenEnabled = true;
  return doc;
}
function makeClock() {
  let now = Date.UTC(2026, 11, 7, 12, 0, 0), seq = 0;
  const pending = new Map();
  return {
    now: () => now,
    setTimeout: (fn, ms) => { const id = ++seq; pending.set(id, { at: now + Math.max(0, ms || 0), fn }); return id; },
    clearTimeout: (id) => { pending.delete(id); },
    pending: () => pending.size,
    advance(ms) {
      const end = now + ms;
      for (;;) {
        let next = null;
        for (const [id, t] of pending) if (t.at <= end && (!next || t.at < next[1].at)) next = [id, t];
        if (!next) break;
        pending.delete(next[0]); now = Math.max(now, next[1].at); next[1].fn();
      }
      now = end;
    },
  };
}

function loadKiosk() {
  const ctx = { window: {}, console, Date, Math, Number, String, JSON, Array, Object, Set, Map, Promise,
    isFinite, isNaN, parseInt, URLSearchParams };
  vm.createContext(ctx);
  vm.runInContext(read('public/live-kiosk.js'), ctx, { filename: 'public/live-kiosk.js' });
  return ctx.window.LiveKiosk;
}
const K = loadKiosk();
const P = (q) => K.parseKioskParams(new URLSearchParams(q));

// DagiFilter with a fake storage that counts writes, and a config that
// knows Aarhus (0751) and Hjørring (0860).
const CONFIG = { enabled: true, layers: [
  { layer: 'kommune', param: 'kommune', areas: [{ code: '0751', name: 'Aarhus' }, { code: '0860', name: 'Hjørring' }] },
] };
function loadDagi(hash, stored) {
  const storage = {};
  if (stored) storage['meshcore-dagi-filter'] = JSON.stringify(stored);
  const writes = [];
  const location = { hash };
  const ctx = {
    console, Promise, JSON, String, Number, Array, Object, encodeURIComponent, decodeURIComponent, URLSearchParams,
    localStorage: {
      getItem: (k) => (k in storage ? storage[k] : null),
      setItem: (k, v) => { writes.push(['set', k, v]); storage[k] = String(v); },
      removeItem: (k) => { writes.push(['remove', k]); delete storage[k]; },
    },
    fetch: () => Promise.resolve({ ok: true, json: () => Promise.resolve(CONFIG) }),
    document: {},
    setTimeout, clearTimeout,
  };
  ctx.window = { location, history: { state: null, replaceState(_s, _t, url) { location.hash = url; } } };
  vm.createContext(ctx);
  vm.runInContext(read('public/url-state.js'), ctx);
  ctx.window.URLState = ctx.URLState || ctx.window.URLState;
  vm.runInContext(read('public/dagi-filter.js'), ctx);
  const DF = ctx.window.DagiFilter;
  // The router: the hash changes, then syncFromUrl (app.js navigate()).
  const go = (h) => { location.hash = h; return DF.syncFromUrl(h); };
  return { DF, location, storage, writes, go };
}

// ── parseKioskParams / stripKioskParams / fitOptions ──────────────────────
section('=== #1040 parseKioskParams: the area ===');

test('each DAGI param is the area; none, or an empty one, is no area', () => {
  assert.deepStrictEqual(JSON.parse(JSON.stringify(P('kiosk=1&kommune=0751').area)), { param: 'kommune', code: '0751' });
  assert.deepStrictEqual(JSON.parse(JSON.stringify(P('kiosk=1&landsdel=DK041').area)), { param: 'landsdel', code: 'DK041' });
  assert.deepStrictEqual(JSON.parse(JSON.stringify(P('kiosk=1&dkregion=1082').area)), { param: 'dkregion', code: '1082' });
  assert.deepStrictEqual(JSON.parse(JSON.stringify(P('kiosk=1&postnr=1050').area)), { param: 'postnr', code: '1050' });
  assert.strictEqual(P('kiosk=1&tour=a').area, null);
  assert.strictEqual(P('kiosk=1&kommune=').area, null);
  assert.strictEqual(P('kiosk=1&kommune=%20').area, null);
});

test('several DAGI params: the most specific wins, in DagiFilter\'s own order', () => {
  assert.strictEqual(P('kiosk=1&dkregion=1082&kommune=0751&postnr=8000').area.param, 'postnr');
  assert.strictEqual(P('kiosk=1&dkregion=1082&landsdel=DK041').area.param, 'landsdel');
  const t = loadDagi('#/live');
  assert.deepStrictEqual(Array.from(K.AREA_PARAMS), Array.from(t.DF.PARAMS), 'live-kiosk.js and dagi-filter.js disagree on the DAGI params');
});

test('a tour is still parsed beside an area (the controller skips it)', () => {
  const p = P('kiosk=1&tour=aaa,bbb&kommune=0751');
  assert.deepStrictEqual(Array.from(p.tour), ['aaa', 'bbb']);
  assert.strictEqual(p.area.code, '0751');
});

section('=== #1040 stripKioskParams: exit drops the area ===');

test('every DAGI param leaves with kiosk; the other params stay', () => {
  for (const k of ['kommune', 'landsdel', 'dkregion', 'postnr']) {
    assert.strictEqual(K.stripKioskParams('#/live?kiosk=1&tour=&every=60&theme=dark&' + k + '=0751'), '#/live', k);
  }
  assert.strictEqual(K.stripKioskParams('#/live?kiosk=1&kommune=0751&region=CPH&areaRule=from'), '#/live?region=CPH&areaRule=from');
});

section('=== #1040 fitOptions: the kiosk fit ===');

test('padding is the safe-area inset of the short side; maxZoom 12', () => {
  assert.deepStrictEqual(JSON.parse(JSON.stringify(K.fitOptions(3, 1280, 800))), { padding: [24, 24], maxZoom: 12 });
  assert.deepStrictEqual(JSON.parse(JSON.stringify(K.fitOptions(10, 1920, 1080))), { padding: [108, 108], maxZoom: 12 });
  assert.deepStrictEqual(JSON.parse(JSON.stringify(K.fitOptions(0, 375, 560))), { padding: [0, 0], maxZoom: 12 });
});

test('live.js\'s kiosk fly() fits with fitOptions (the inset), not a padding of its own', () => {
  const live = read('public/live.js');
  const fly = live.slice(live.indexOf('fly: (bounds, o) =>'), live.indexOf('reducedMotion: prefersReducedMotion'));
  assert.ok(/K\.fitOptions\(kioskDisplay\(\)\.safeInsetVmin, window\.innerWidth, window\.innerHeight\)/.test(fly), fly);
});

// ── DagiFilter in kiosk ───────────────────────────────────────────────────
section('=== #1040 DagiFilter: a kiosk takes its area from the link only ===');

test('syncFromUrl keeps tour= and the tour=A,B commas as written', () => {
  for (const h of ['#/live?kiosk=1&tour=&every=60&theme=dark&kommune=0751',
    '#/live?kiosk=1&tour=AAA,BBB&every=60&kommune=0751',
    '#/live?tour=AAA,BBB&kommune=0751&region=']) {
    const t = loadDagi('#/');
    t.go(h);
    assert.strictEqual(t.location.hash, h);
    assert.strictEqual(t.DF.getSelected().code, '0751');
  }
});

test('syncFromUrl still drops the less specific DAGI params of a link', () => {
  const t = loadDagi('#/');
  t.go('#/live?kiosk=1&tour=&kommune=0751&postnr=8000');
  assert.strictEqual(t.DF.getSelected().param, 'postnr');
  assert.ok(!/kommune=/.test(t.location.hash) && /postnr=8000/.test(t.location.hash), t.location.hash);
});

test('a kiosk link\'s area is not saved (storage untouched, with or without a saved choice)', async () => {
  for (const stored of [null, { param: 'kommune', code: '0860' }]) {
    const t = loadDagi('#/', stored);
    const before = JSON.stringify(t.storage);
    t.go('#/live?kiosk=1&tour=&kommune=0751');
    assert.strictEqual(t.DF.getSelected().code, '0751');
    await t.DF.ready();
    assert.strictEqual(t.DF.queryString(), '&kommune=0751');
    assert.deepStrictEqual(t.writes, []);
    assert.strictEqual(JSON.stringify(t.storage), before);
  }
});

test('a plain kiosk link ignores the saved choice and never writes it into the hash', () => {
  const t = loadDagi('#/', { param: 'kommune', code: '0860' });
  assert.strictEqual(t.DF.getSelected().code, '0860', 'outside kiosk the saved choice is the selection');
  const h = '#/live?kiosk=1&tour=&every=60';
  t.go(h);
  assert.strictEqual(t.DF.getSelected(), null);
  t.DF.writeHash();
  assert.strictEqual(t.location.hash, h);
  assert.deepStrictEqual(t.writes, []);
});

test('a pick and an unknown code in kiosk are not saved either', async () => {
  const t = loadDagi('#/', { param: 'kommune', code: '0860' });
  t.go('#/live?kiosk=1&tour=&kommune=9999');
  await t.DF.ready();
  assert.strictEqual(t.DF.getSelected(), null, 'the unknown code is dropped');
  assert.ok(!/kommune=/.test(t.location.hash), t.location.hash);
  assert.strictEqual(t.DF.select({ param: 'kommune', code: '0751' }), true);
  assert.deepStrictEqual(t.writes, []);
  assert.strictEqual(t.storage['meshcore-dagi-filter'], JSON.stringify({ param: 'kommune', code: '0860' }));
});

test('leaving kiosk restores the saved choice (or none), and a normal link saves again', () => {
  const t = loadDagi('#/', { param: 'kommune', code: '0860' });
  t.go('#/live?kiosk=1&tour=&kommune=0751');
  assert.strictEqual(t.go('#/live'), true, 'the selection changed back');
  assert.strictEqual(t.DF.getSelected().code, '0860');
  const u = loadDagi('#/');
  u.go('#/live?kiosk=1&kommune=0751');
  u.go('#/live');
  assert.strictEqual(u.DF.getSelected(), null);
  u.go('#/map?kommune=0751');
  assert.deepStrictEqual(u.writes, [['set', 'meshcore-dagi-filter', JSON.stringify({ param: 'kommune', code: '0751' })]]);
});

// ── The controller ────────────────────────────────────────────────────────
const AREAS = [{ key: 'aaa', label: 'Area A', latMin: 55, latMax: 56, lonMin: 9, lonMax: 10 }];
const AARHUS = [[56.0, 9.9], [56.3, 10.4]];

function harness(hash, opts) {
  opts = opts || {};
  const clock = makeClock();
  const doc = makeDoc();
  const win = new Target();
  const root = new El('div');
  const map = new Target();
  map.on = (t, fn) => map.addEventListener(t, fn);
  map.off = (t, fn) => map.removeEventListener(t, fn);
  const h = { clock, doc, win, root, map, flights: [], fetches: 0, statsReads: 0, areaReads: 0, warns: [] };
  h.c = K.create({
    doc, win, root, map, params: P(hash),
    fetchAreas: () => { h.fetches++; return Promise.resolve(AREAS); },
    fly: (bounds, o) => { h.flights.push({ bounds: JSON.parse(JSON.stringify(bounds)), animate: o.animate }); map.fire('zoomstart'); },
    reducedMotion: () => !!opts.reduced,
    getMode: () => 'LIVE',
    requestFullscreen: () => Promise.resolve(), exitFullscreen: () => Promise.resolve(), exit: () => {},
    warn: (m) => h.warns.push(m),
    now: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout,
    fetchStatus: () => { h.statsReads++; return Promise.resolve({ active: 4 }); },
    fetchAreaStats: () => { h.areaReads++; return Promise.resolve({ density: [] }); },
  });
  h.text = (cls) => root.find(cls).map((e) => e.textContent).join('|');
  return h;
}

section('=== #1040 create(): one area, one static view ===');

test('an area is one step fitted with fly(): its name, no count, no tour timer', async () => {
  const h = harness('kiosk=1&tour=&kommune=0751');
  await flush();
  assert.strictEqual(h.fetches, 0, 'no areas request for an area kiosk');
  assert.strictEqual(h.flights.length, 0, 'nothing to fit before the outline is known');
  h.c.showArea({ label: 'Aarhus', bounds: AARHUS });
  assert.deepStrictEqual(h.flights, [{ bounds: AARHUS, animate: true }]);
  assert.strictEqual(h.text('live-kiosk-step-label'), 'Aarhus');
  assert.strictEqual(h.text('live-kiosk-step-count'), '');
  assert.strictEqual(h.c.stats().steps, 1);
  assert.strictEqual(h.c.stats().paused, false, 'the fit is not an interaction');
  assert.strictEqual(h.text('live-kiosk-note'), '', 'an empty tour= skips nothing');
  h.clock.advance(3600000);
  assert.strictEqual(h.flights.length, 1, 'a static view: no tour step');
  h.c.destroy();
});

test('reduced motion: the area fit does not animate', () => {
  const h = harness('kiosk=1&tour=&kommune=0751', { reduced: true });
  h.c.showArea({ label: 'Aarhus', bounds: AARHUS });
  assert.strictEqual(h.flights[0].animate, false);
  h.c.destroy();
});

test('a tour plus an area: the area wins, one step, the tour is skipped with the note', async () => {
  const h = harness('kiosk=1&tour=aaa,bbb&every=60&kommune=0751');
  await flush();
  assert.strictEqual(h.fetches, 0, 'the tour\'s areas are not fetched');
  assert.strictEqual(h.text('live-kiosk-note'), 'Skipped: aaa, bbb');
  assert.deepStrictEqual(Array.from(h.c.stats().skipped), ['aaa', 'bbb']);
  h.c.showArea({ label: 'Aarhus', bounds: AARHUS });
  assert.strictEqual(h.c.stats().steps, 1);
  assert.strictEqual(h.text('live-kiosk-step-label'), 'Aarhus');
  h.clock.advance(600000);
  assert.strictEqual(h.flights.length, 1);
  assert.strictEqual(h.areaReads, 0, 'no /api/analytics/areas read for a skipped tour');
  h.c.destroy();
});

test('a second showArea (another pick) replaces the step; no area in the link ignores it', () => {
  const h = harness('kiosk=1&tour=&kommune=0751');
  h.c.showArea({ label: 'Aarhus', bounds: AARHUS });
  h.c.showArea({ label: 'Hjørring', bounds: [[57.2, 9.8], [57.6, 10.6]] });
  assert.strictEqual(h.c.stats().steps, 1);
  assert.strictEqual(h.text('live-kiosk-step-label'), 'Hjørring');
  assert.strictEqual(h.flights.length, 2);
  h.c.destroy();
  const p = harness('kiosk=1&tour=');
  p.c.showArea({ label: 'Aarhus', bounds: AARHUS });
  assert.strictEqual(p.flights.length, 0);
  assert.strictEqual(p.c.stats().steps, 0);
  p.c.destroy();
});

section('=== #1040 create(): refit on resize ===');

test('a burst of map resize events refits once, 250 ms after the last, without animation', () => {
  const h = harness('kiosk=1&tour=&kommune=0751');
  h.c.showArea({ label: 'Aarhus', bounds: AARHUS });
  for (let i = 0; i < 20; i++) { h.map.fire('resize'); h.clock.advance(50); }
  assert.strictEqual(h.flights.length, 1, 'no refit inside the burst');
  h.clock.advance(199);
  assert.strictEqual(h.flights.length, 1);
  h.clock.advance(1);
  assert.strictEqual(h.flights.length, 2, 'one refit per burst');
  assert.deepStrictEqual(h.flights[1], { bounds: AARHUS, animate: false });
  assert.strictEqual(h.c.stats().refits, 1);
  assert.strictEqual(h.c.stats().paused, false, 'the refit is not an interaction');
  h.map.fire('resize'); h.clock.advance(250);
  assert.strictEqual(h.flights.length, 3, 'the next burst refits again');
  h.c.destroy();
});

test('a resize before the outline is known fits nothing; no area listens to no resize', () => {
  const h = harness('kiosk=1&tour=&kommune=0751');
  h.map.fire('resize'); h.clock.advance(1000);
  assert.strictEqual(h.flights.length, 0);
  h.c.destroy();
  const p = harness('kiosk=1&tour=');
  assert.strictEqual(p.map.count('resize'), 0);
  p.c.destroy();
});

test('destroy removes the resize listener and a pending refit', () => {
  const base = K.liveCount();
  const h = harness('kiosk=1&tour=&kommune=0751');
  h.c.showArea({ label: 'Aarhus', bounds: AARHUS });
  assert.strictEqual(h.map.count('resize'), 1);
  h.map.fire('resize');
  h.c.destroy();
  assert.strictEqual(h.map.count(), 0);
  assert.strictEqual(h.clock.pending(), 0);
  h.clock.advance(1000);
  assert.strictEqual(h.flights.length, 1);
  assert.strictEqual(K.liveCount(), base);
});

// ── DagiOutline fitTo ─────────────────────────────────────────────────────
function loadOutline() {
  const ctx = { window: {}, Map, Promise, console };
  vm.createContext(ctx);
  vm.runInContext(read('public/dagi-outline.js'), ctx);
  return ctx.window.DagiOutline;
}
function fakeLeaflet() {
  const map = { fits: [], layers: new Set(),
    fitBounds(b, o) { this.fits.push({ b, o }); }, removeLayer(l) { this.layers.delete(l); }, hasLayer(l) { return this.layers.has(l); } };
  const L = { polygon: () => ({ addTo(m) { m.layers.add(this); return this; } }) };
  return { map, L };
}
const POLY = { rings: [[[56, 9.9], [56.3, 10.4], [56.1, 10]]], bounds: AARHUS };

section('=== #1040 DagiOutline: fitTo ===');

test('fitTo, when given, takes the fit in place of the fixed 24 px padding', async () => {
  const O = loadOutline();
  const { map, L } = fakeLeaflet();
  const got = [];
  const o = O.create({ L, map, fetchJson: () => Promise.resolve({}), decode: () => POLY, color: () => '', escape: (s) => s,
    fitTo: (b) => got.push(b) });
  await o.show('layer=kommune&code=0751', { fit: true });
  assert.deepStrictEqual(got, [AARHUS]);
  assert.strictEqual(map.fits.length, 0);
  await o.show('layer=kommune&code=0751', { fit: true });
  assert.strictEqual(got.length, 2, 'a cached area fits through fitTo too');
});

test('without fitTo the Map keeps its own fit (24 px)', async () => {
  const O = loadOutline();
  const { map, L } = fakeLeaflet();
  const o = O.create({ L, map, fetchJson: () => Promise.resolve({}), decode: () => POLY, color: () => '', escape: (s) => s });
  await o.show('q', { fit: true });
  assert.strictEqual(map.fits.length, 1);
  assert.deepStrictEqual(Array.from(map.fits[0].o.padding), [24, 24]);
});

// ── live.js: the outline's fit goes to the kiosk ──────────────────────────
const LIVE = read('public/live.js');
function liveFn(name) {
  const m = new RegExp('\\n  (?:async )?function ' + name + '\\(').exec(LIVE);
  assert.ok(m, 'live.js has no function ' + name);
  const rest = LIVE.slice(m.index + 1);
  const next = /\n  (?:async )?function \w+\(|\n  \/\/ ===|\n  window\._live/.exec(rest.slice(10));
  return (next ? rest.slice(0, next.index + 10) : rest) + '\n';
}

function liveDagi(kioskOn, withKiosk) {
  const { map, L } = fakeLeaflet();
  const shown = [];
  let ready;
  const ctx = {
    console, Promise, JSON, L, map, kioskOn, liveGeneration: 1,
    kiosk: withKiosk ? { showArea: (a) => shown.push(JSON.parse(JSON.stringify(a))) } : null,
    kioskArea: null, dagiOutline: null, dagiChangeHandler: null, selectedAreaLayer: null, areaOutlinePending: false,
    localStorage: { getItem: () => null },
    document: { getElementById: () => null },
    fetch: () => Promise.resolve({ ok: true, json: () => Promise.resolve({}) }),
    cssVar: () => '', escapeHtml: (s) => s,
    DagiFilter: {
      writeHash() {}, init() {}, onChange: (fn) => fn,
      ready: () => new Promise((r) => { ready = r; }),
      decodeRings: () => POLY,
      polygonQuery: () => 'layer=kommune&code=0751',
      selectedEntry: () => ({ label: 'Aarhus' }),
    },
  };
  ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(read('public/dagi-outline.js'), ctx);
  vm.runInContext(liveFn('refreshLiveBoundary') + liveFn('fitKioskArea') + liveFn('initLiveDagi'), ctx);
  ctx.initLiveDagi(1);
  return { ctx, map, shown, ready: () => ready() };
}

section('=== #1040 live.js: initLiveDagi in kiosk ===');

test('kiosk: the link\'s outline is fitted through the kiosk (its fly), never the map\'s 24 px', async () => {
  const t = liveDagi(true, true);
  t.ready();
  await flush();
  assert.deepStrictEqual(t.shown, [{ label: 'Aarhus', bounds: AARHUS }]);
  assert.strictEqual(t.map.fits.length, 0, 'the outline fitted the map itself');
});

test('kiosk: an outline that arrives before the controller is kept for it', async () => {
  const t = liveDagi(true, false);
  t.ready();
  await flush();
  assert.deepStrictEqual(JSON.parse(JSON.stringify(t.ctx.kioskArea)), { label: 'Aarhus', bounds: AARHUS });
  assert.strictEqual(t.map.fits.length, 0);
});

test('not kiosk: a cold link draws the outline without a fit (#740 owner decision 7)', async () => {
  const t = liveDagi(false, false);
  t.ready();
  await flush();
  assert.strictEqual(t.map.fits.length, 0);
  assert.strictEqual(t.ctx.kioskArea, null);
  assert.strictEqual(t.map.layers.size, 1, 'the outline is drawn');
});

(async () => {
  for (const item of queue) {
    if (item.title) { console.log('\n' + item.title); continue; }
    try { await item.fn(); passed++; console.log('  ✓ ' + item.name); }
    catch (e) { failed++; console.error('  ✗ ' + item.name + '\n    ' + (e && e.stack || e).toString().split('\n').slice(0, 3).join('\n    ')); }
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
