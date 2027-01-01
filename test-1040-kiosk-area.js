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
 *   DagiOutline         fitTo replaces the fixed 24 px padding; a show()
 *                       of the area still loading joins that load, and
 *                       its fit is kept (#1040 review F1)
 *   live.js             the outline's fit goes to the kiosk, not the map,
 *                       also when the Area outline's init redraws it while
 *                       it loads; initKiosk() hands a known area to the
 *                       controller and fits with fitOptions, and the
 *                       member-loading state (#1327 review F4); its map
 *                       observer is released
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

test('syncFromUrl still drops the less specific DAGI params of a link, every other pair as written', () => {
  for (const [h, want] of [
    ['#/live?kiosk=1&tour=&kommune=0751&postnr=8000', '#/live?kiosk=1&tour=&postnr=8000'],
    ['#/live?kiosk=1&tour=AAA,BBB&postnr=8000&every=60&kommune=0751', '#/live?kiosk=1&tour=AAA,BBB&postnr=8000&every=60'],
    ['#/live?kiosk=1&tour=&kommune=%30751&every=60', '#/live?kiosk=1&tour=&kommune=0751&every=60'],
    ['#/live?kiosk=1&tour=&kommune=&kommune=0751', '#/live?kiosk=1&tour=&kommune=0751'],
  ]) {
    const t = loadDagi('#/');
    t.go(h);
    assert.strictEqual(t.location.hash, want, h);
  }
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

test('an unknown or malformed code leaves the hash, every other pair as written (#1040 review F3)', async () => {
  for (const [h, want] of [
    ['#/live?kiosk=1&tour=&every=60&kommune=9999', '#/live?kiosk=1&tour=&every=60'],
    ['#/live?kiosk=1&tour=AAA,BBB&kommune=9999&every=60', '#/live?kiosk=1&tour=AAA,BBB&every=60'],
    ['#/live?kiosk=1&tour=&kommune=0751%3Cb%3E', '#/live?kiosk=1&tour='],
    ['#/live?kiosk=1&tour=&kommune=%3Cimg%20src%3Dx%3E&region=', '#/live?kiosk=1&tour=&region='],
  ]) {
    const t = loadDagi('#/', { param: 'kommune', code: '0860' });
    t.go(h);
    await t.DF.ready();
    assert.strictEqual(t.DF.getSelected(), null, h);
    assert.strictEqual(t.location.hash, want, h);
    assert.deepStrictEqual(t.writes, [], h);
  }
});

test('leaving kiosk restores the saved choice (or none), and a normal link saves nothing either (#2069)', () => {
  const t = loadDagi('#/', { param: 'kommune', code: '0860' });
  t.go('#/live?kiosk=1&tour=&kommune=0751');
  assert.strictEqual(t.go('#/live'), true, 'the selection changed back');
  assert.strictEqual(t.DF.getSelected().code, '0860');
  const u = loadDagi('#/');
  u.go('#/live?kiosk=1&kommune=0751');
  u.go('#/live');
  assert.strictEqual(u.DF.getSelected(), null);
  u.go('#/map?kommune=0751');
  assert.strictEqual(u.DF.getSelected().code, '0751', 'the link filters its page');
  assert.deepStrictEqual(u.writes, []);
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

// A polygon request the test answers by hand (a slow network, a big area).
function deferredFetch() {
  const calls = [];
  const fetchJson = () => new Promise((resolve) => calls.push(resolve));
  return { calls, fetchJson, answer: (i) => calls[i]({}) };
}

test('a show() of the area still loading joins that load: one request, the fit kept (#1040 review F1)', async () => {
  for (const order of [[true, false], [false, true], [true, true]]) {
    const O = loadOutline();
    const { map, L } = fakeLeaflet();
    const net = deferredFetch();
    const got = [];
    const o = O.create({ L, map, fetchJson: net.fetchJson, decode: () => POLY, color: () => '', escape: (s) => s,
      fitTo: (b) => got.push(b) });
    const a = o.show('layer=kommune&code=0751', { fit: order[0] });
    const b = o.show('layer=kommune&code=0751', { fit: order[1] });
    assert.strictEqual(net.calls.length, 1, 'a second request for the area loading: ' + order);
    net.answer(0);
    await Promise.all([a, b]);
    assert.deepStrictEqual(got, [AARHUS], 'fitted exactly once: ' + order);
    assert.strictEqual(map.layers.size, 1, 'drawn once: ' + order);
  }
});

test('a show() of another area, or a clear(), still drops the load in flight', async () => {
  const O = loadOutline();
  const { map, L } = fakeLeaflet();
  const net = deferredFetch();
  const got = [];
  const o = O.create({ L, map, fetchJson: net.fetchJson, decode: () => POLY, color: () => '', escape: (s) => s,
    fitTo: (b) => got.push(b) });
  const a = o.show('q1', { fit: true });
  const b = o.show('q2', { fit: false });
  assert.strictEqual(net.calls.length, 2);
  net.answer(0); net.answer(1);
  await Promise.all([a, b]);
  assert.deepStrictEqual(got, [], 'the dropped load fitted');
  assert.strictEqual(o.query(), 'q2');
  const c = o.show('q3', { fit: true });
  o.clear();
  net.answer(2);
  await c;
  assert.deepStrictEqual(got, []);
  assert.strictEqual(map.layers.size, 0, 'the cleared load was drawn');
  // The dropped answer is still cached: the next show() fits it, no request.
  await o.show('q3', { fit: true });
  assert.strictEqual(net.calls.length, 3);
  assert.strictEqual(got.length, 1);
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

// hash: the link Live was opened with (#740 owner decision 2026-12-10: a
// link that names an area fits, once); the kiosk tests' link by default.
function liveDagi(kioskOn, withKiosk, net, hash, stored) {
  const { map, L } = fakeLeaflet();
  const shown = [];
  let ready;
  const location = { hash: hash || (kioskOn ? '#/live?kiosk=1&kommune=0751' : '#/live?kommune=0751') };
  const query = () => new URLSearchParams(location.hash.split('?')[1] || '');
  const ctx = {
    console, Promise, JSON, L, map, kioskOn, liveGeneration: 1, location,
    getHashParams: query,
    // app.js's parseViewportHash, reduced to what decides here: lat and lon.
    parseViewportHash: () => (query().has('lat') && query().has('lon') ? { lat: 1, lon: 1, zoom: 9 } : null),
    LiveFollow: { HASH_PARAM: 'follow' },
    kiosk: withKiosk ? { showArea: (a) => shown.push(JSON.parse(JSON.stringify(a))) } : null,
    kioskArea: null, dagiOutline: null, dagiChangeHandler: null, selectedAreaLayer: null, areaOutlinePending: false,
    linkSlot: false, outlineFitted: false,
    localStorage: { getItem: (k) => (stored && k in stored ? stored[k] : null) },
    document: { getElementById: () => null },
    fetch: () => (net ? net.fetchJson() : Promise.resolve({})).then((b) => ({ ok: true, json: () => Promise.resolve(b) })),
    cssVar: () => '', escapeHtml: (s) => s,
    DagiFilter: {
      // As DagiFilter's: the saved choice (kommune 0751) goes into a hash
      // that names no area, so a mount that asked the hash after this
      // would see a link that names one (#740 review F3).
      writeHash() {
        if (!ctx.DagiFilter.inHash(location.hash)) location.hash += (location.hash.indexOf('?') < 0 ? '?' : '&') + 'kommune=0751';
      },
      init() {}, onChange: (fn) => fn,
      inHash: (h) => /[?&](postnr|kommune|landsdel|dkregion)=[^&]/.test(h),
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

// #740 owner decision of 2026-12-10 replaced decision 7 ("a cold link
// draws the outline without a fit"): a link that names an area fits, once.
test('not kiosk: a link\'s area is drawn and fitted once with the map\'s 24 px, not through the kiosk (#740)', async () => {
  const t = liveDagi(false, false);
  t.ready();
  await flush();
  assert.strictEqual(t.map.fits.length, 1, 'the link\'s area was not fitted');
  assert.deepStrictEqual(JSON.parse(JSON.stringify(t.map.fits[0])), { b: AARHUS, o: { padding: [24, 24] } });
  assert.strictEqual(t.ctx.kioskArea, null);
  assert.strictEqual(t.map.layers.size, 1, 'the outline is drawn');
  // A later redraw (the Area outline refresh, the checkbox) never refits.
  t.ctx.refreshLiveBoundary(false);
  t.ctx.refreshLiveBoundary(false);
  await flush();
  assert.strictEqual(t.map.fits.length, 1, 'a later refresh refitted');
});

test('not kiosk: a saved Live and Map view does not stop a link\'s area from fitting (#740)', async () => {
  const view = JSON.stringify({ lat: 55.68, lng: 12.57, zoom: 11 });
  const t = liveDagi(false, false, null, '#/live?postnr=7620', { 'live-map-view': view, 'map-view': view });
  t.ready();
  await flush();
  assert.strictEqual(t.map.fits.length, 1, 'a saved view blocked the fit');
  // init() restores the saved view only while outlineFitted is false.
  assert.strictEqual(t.ctx.outlineFitted, true, 'the fit is not recorded, so the saved view would undo it');
});

test('not kiosk: an outline that does not load fits nothing, which leaves the saved view to apply (#740 review F1)', async () => {
  const net = { fetchJson: () => Promise.reject(new Error('HTTP 500')) };
  const t = liveDagi(false, false, net, '#/live?postnr=7620');
  t.ready();
  await flush();
  assert.strictEqual(t.map.fits.length, 0);
  assert.strictEqual(t.ctx.outlineFitted, false, 'a failed outline counts as fitted: the saved view is skipped');
});

test('not kiosk: the link\'s area holds the slot over a saved Area, drawn and fitted, whichever loads first (#740 review F1)', async () => {
  for (const areaFirst of [false, true]) {
    const t = liveDagi(false, false, null, '#/live?postnr=7620');
    const areaLayer = { addTo(m) { m.layers.add(this); return this; } };
    // The saved Area's outline init: loading, then in (live.js's refresh()).
    const area = () => { t.ctx.areaOutlinePending = false; t.ctx.selectedAreaLayer = areaLayer; t.ctx.refreshLiveBoundary(false); };
    t.ctx.areaOutlinePending = true;
    t.ctx.refreshLiveBoundary(false);
    if (areaFirst) area();
    t.ready();
    await flush();
    if (!areaFirst) { area(); await flush(); }
    assert.strictEqual(t.map.fits.length, 1, 'areaFirst=' + areaFirst + ': the link\'s area did not fit');
    assert.strictEqual(t.map.layers.size, 1, 'areaFirst=' + areaFirst + ': one boundary');
    assert.ok(!t.map.layers.has(areaLayer), 'areaFirst=' + areaFirst + ': the saved Area took the slot');
    // A viewer's Area pick (live.js's Area onChange) gives the slot back.
    t.ctx.linkSlot = false;
    t.ctx.refreshLiveBoundary(false);
    assert.ok(t.map.layers.has(areaLayer) && t.map.layers.size === 1, 'areaFirst=' + areaFirst + ': the Area pick did not take the slot');
  }
});

test('not kiosk: a saved Area keeps the slot when the link names no area (#740 plan §4.6)', async () => {
  const t = liveDagi(false, false, null, '#/live');
  const areaLayer = { addTo(m) { m.layers.add(this); return this; } };
  t.ctx.selectedAreaLayer = areaLayer;
  t.ready();
  await flush();
  assert.ok(t.map.layers.has(areaLayer) && t.map.layers.size === 1, 'the saved DAGI choice took the slot from the Area');
  assert.strictEqual(t.map.fits.length, 0);
});

test('not kiosk: a saved choice the link did not carry, or a link with its own view, draws without a fit (#740)', async () => {
  for (const hash of ['#/live', '#/live?follow=abcdef0123456789&kommune=0751', '#/live?lat=40&lon=-100&zoom=5&kommune=0751']) {
    const t = liveDagi(false, false, null, hash);
    t.ready();
    await flush();
    assert.strictEqual(t.map.fits.length, 0, hash + ' fitted');
    assert.strictEqual(t.map.layers.size, 1, hash + ': the outline is not drawn');
  }
});

test('not kiosk: the link is read before writeHash() puts a saved choice in it; a reload of that address fits (#740 review F2, F3)', async () => {
  const view = JSON.stringify({ lat: 55.68, lng: 12.57, zoom: 11 });
  const t = liveDagi(false, false, null, '#/live', { 'live-map-view': view });
  t.ready();
  await flush();
  assert.strictEqual(t.ctx.location.hash, '#/live?kommune=0751', 'the fake writeHash() did not write the saved choice');
  assert.strictEqual(t.map.fits.length, 0, 'the saved choice written by writeHash() was taken for the link');
  assert.strictEqual(t.ctx.outlineFitted, false);
  // The owner decision (the address always decides): the next load of that
  // address, e.g. a reload, fits.
  const r = liveDagi(false, false, null, t.ctx.location.hash, { 'live-map-view': view });
  r.ready();
  await flush();
  assert.strictEqual(r.map.fits.length, 1, 'a reload of an address naming the area did not fit');
});

test('kiosk: the Area outline\'s init redrawing the slot while the area loads keeps the fit (#1040 review F1)', async () => {
  const net = deferredFetch();
  const t = liveDagi(true, true, net);
  t.ready();
  await flush();
  assert.strictEqual(net.calls.length, 1, 'the link\'s outline is loading');
  // live.js's Area outline refresh() with no Area selected (its init).
  t.ctx.refreshLiveBoundary(false);
  assert.strictEqual(net.calls.length, 1, 'the redraw asked again');
  net.answer(0);
  await flush(); await flush();
  assert.deepStrictEqual(t.shown, [{ label: 'Aarhus', bounds: AARHUS }]);
  assert.strictEqual(t.map.fits.length, 0);
});

// ── live.js initKiosk(): the controller and the map ───────────────────────
// initKiosk runs in a sandbox with the real LiveKiosk helpers, a fake
// create() that keeps its deps, a fake map and a ResizeObserver that counts.
function liveKiosk(o) {
  o = o || {};
  const created = [], observers = [], syncs = [];
  const container = { id: 'liveMap' };
  const map = { fits: [], flies: [], invalidations: 0,
    fitBounds(b, op) { this.fits.push({ b, op: JSON.parse(JSON.stringify(op)) }); },
    flyToBounds(b, op) { this.flies.push({ b, op: JSON.parse(JSON.stringify(op)) }); },
    getContainer: () => container, invalidateSize() { this.invalidations++; }, on() {}, off() {} };
  const ctx = {
    console, Promise, Object, JSON, URLSearchParams,
    kioskOn: true, kiosk: null, liveGeneration: 1, map, kioskArea: o.kioskArea || null,
    LiveKiosk: Object.assign({}, K, { create: (deps) => {
      const c = { deps, shown: [], showArea(a) { this.shown.push(JSON.parse(JSON.stringify(a))); } };
      created.push(c);
      return c;
    } }),
    MeshConfigReady: Promise.resolve(), MC_KIOSK_CFG: undefined,
    innerWidth: 1920, innerHeight: 1080,
    hash: 'kiosk=1&tour=&kommune=0751',
    document: { querySelector: () => ({}) },
    location: { hash: '' }, navigator: {},
    setKioskTheme() {}, applyKioskDisplay() {}, kioskDisplay: () => ({ safeInsetVmin: 10 }),
    api() {}, prefersReducedMotion: () => false, liveMode() {}, navigate() {}, setKioskAutoReload() {}, moments: null,
    // #1327 review F4: records whether the controller existed at the call.
    syncKioskLoading() { syncs.push(!!ctx.kiosk); },
    ResizeObserver: class {
      constructor(fn) { this.fn = fn; this.targets = []; this.off = false; observers.push(this); }
      observe(t) { this.targets.push(t); }
      disconnect() { this.off = true; }
    },
  };
  ctx.window = ctx;
  ctx.getHashParams = () => new URLSearchParams(ctx.hash);
  vm.createContext(ctx);
  vm.runInContext(liveFn('initKiosk') + liveFn('releaseKioskArea'), ctx);
  return { ctx, map, created, observers, container, syncs };
}

section('=== #1040 live.js: initKiosk ===');

test('an outline that arrived first is handed to the controller once it is made', async () => {
  const t = liveKiosk({ kioskArea: { label: 'Aarhus', bounds: AARHUS } });
  await t.ctx.initKiosk(1);
  assert.strictEqual(t.created.length, 1);
  assert.deepStrictEqual(t.created[0].shown, [{ label: 'Aarhus', bounds: AARHUS }]);
  const u = liveKiosk();
  await u.ctx.initKiosk(1);
  assert.deepStrictEqual(u.created[0].shown, [], 'nothing to hand over yet');
});

test('a new controller gets the member-loading state it missed, once (#1327 review F4: the members may load first)', async () => {
  const t = liveKiosk();
  await t.ctx.initKiosk(1);
  assert.deepStrictEqual(t.syncs, [true]);
  await t.ctx.initKiosk(1); // a controller already made: nothing again
  assert.deepStrictEqual(t.syncs, [true]);
});

test('the controller\'s fly() fits with the kiosk inset and maxZoom 12, animated or not', async () => {
  const t = liveKiosk();
  await t.ctx.initKiosk(1);
  const fly = t.created[0].deps.fly;
  fly(AARHUS, { animate: false });
  fly(AARHUS, { animate: true });
  // 10 vmin of 1920x1080 is 108 px.
  assert.deepStrictEqual(t.map.fits, [{ b: AARHUS, op: { padding: [108, 108], maxZoom: 12, animate: false } }]);
  assert.deepStrictEqual(t.map.flies, [{ b: AARHUS, op: { padding: [108, 108], maxZoom: 12, duration: 2.5 } }]);
});

test('initKiosk adds no map observer of its own (#1160\'s observeMapContainer refits); releaseKioskArea forgets the area', async () => {
  const t = liveKiosk({ kioskArea: { label: 'Aarhus', bounds: AARHUS } });
  await t.ctx.initKiosk(1);
  assert.strictEqual(t.observers.length, 0, 'a second observer on the map\'s container');
  t.ctx.releaseKioskArea();
  assert.strictEqual(t.ctx.kioskArea, null);
  t.ctx.releaseKioskArea();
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
