/* test-1040-kiosk-area-numbers.js
 * #1040 M2 — the numbers of a kiosk on one Danish area, and its quiet line.
 * Unit tests for the real public/live-kiosk.js and live.js's rate tick and
 * Moments gate in vm sandboxes with a fake DOM and a fake clock:
 *   createRateWindow()  the area's 60 s packet count: counts, prunes, its
 *                       last time; bounded at 30 packets/s for 10 minutes
 *   numbersModel()      with a DAGI overview: the area part is the row's
 *                       name and active count; the busiest record is the
 *                       overview's busiestRepeaters[0] (24 h)
 *   quietLine()         "Quiet in …" after 5 minutes with no packet in the
 *                       area (since the mount or the last packet), the 24 h
 *                       heard count; "No nodes in … yet" for an area with
 *                       no node; nothing before the 5 minutes
 *   create()            an area kiosk reads network-status and dagi-area
 *                       (never analytics/areas, even with a tour): 2 reads
 *                       per 60 s, none while hidden; the area part, the
 *                       busiest record and the quiet line (textContent)
 *   setLoading()        #1327 review F4: the member-loading pill, a
 *                       role="status" row of the tiles group (textContent)
 *   live.js             the 2 s tick hands the kiosk the area count and
 *                       its last time (the header pill stays whole-mesh);
 *                       the Moments gate of an area kiosk; the member-
 *                       loading state reaches the kiosk (#1327 review F4)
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
const plain = (v) => JSON.parse(JSON.stringify(v));

// ── Fake DOM, timers and clock (as test-1040-kiosk-area.js) ──────────────
let htmlWrites = 0;
class Target {
  constructor() { this.listeners = {}; }
  addEventListener(t, fn) { (this.listeners[t] = this.listeners[t] || []).push(fn); }
  removeEventListener(t, fn) { this.listeners[t] = (this.listeners[t] || []).filter((f) => f !== fn); }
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
    this.textWrites = 0;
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
  set textContent(v) { this.textWrites++; this.children = []; this._text = String(v); }
  set innerHTML(_v) { htmlWrites++; }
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
  doc.body.className = 'kiosk';
  doc.createElement = (t) => new El(t);
  doc.hidden = false;
  doc.fullscreenElement = null;
  doc.fullscreenEnabled = false; // no start overlay in these tests
  return doc;
}
function makeClock() {
  let now = Date.UTC(2026, 11, 14, 12, 0, 0), seq = 0, fires = 0;
  const pending = new Map();
  return {
    now: () => now,
    setTimeout: (fn, ms) => { const id = ++seq; pending.set(id, { at: now + Math.max(0, ms || 0), fn }); return id; },
    clearTimeout: (id) => { pending.delete(id); },
    advance(ms) {
      const end = now + ms;
      for (;;) {
        let next = null;
        for (const [id, t] of pending) if (t.at <= end && (!next || t.at < next[1].at)) next = [id, t];
        if (!next) break;
        if (++fires > 100000) throw new Error('timer loop: 100000 timers fired');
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

const MIN = 60000;
const NOW = Date.UTC(2026, 11, 14, 12, 0, 0);
const PK = (c) => c.repeat(64);
// /api/analytics/dagi-area?kommune=0751 (cmd/server DagiAreaOverviewResponse),
// the fields the kiosk reads.
const OVERVIEW = (row, busiest, extra) => Object.assign({
  layer: 'kommune', param: 'kommune', coveredHours: 24, partialWindow: false,
  row: Object.assign({ code: '0751', name: 'Aarhus', nodes: 2, active: 2, heard: 37 }, row || {}),
  busiestRepeaters: busiest || [{ publicKey: PK('a'), name: 'DK1055 Aarhus C', relayed: 412, passedOn: 300 }],
}, extra || {});
const link = (km, agoMs) => ({ id: 'l' + km, kind: 'record_link', at: NOW - agoMs, node: null,
  link: { a: { publicKey: PK('a'), name: 'Aarhus-Rpt' }, b: { publicKey: PK('b'), name: 'Far-Rpt' }, distanceKm: km } });
const busy = (name, agoMs) => ({ id: 'b' + name, kind: 'busiest_repeater', at: NOW - agoMs, link: null,
  node: { publicKey: PK('c'), name }, relays: 99, windowMinutes: 10 });

section('=== #1040 M2 createRateWindow(): the area\'s packets per minute ===');

test('counts the times of the last 60 s; last() is the newest; old ones are pruned', () => {
  const w = K.createRateWindow(60000);
  assert.strictEqual(w.count(NOW), 0);
  assert.strictEqual(w.last(), null);
  w.add(NOW - 61000); w.add(NOW - 30000); w.add(NOW - 1000);
  assert.strictEqual(w.count(NOW), 2, 'the one 61 s old is out');
  assert.strictEqual(w.last(), NOW - 1000);
  assert.strictEqual(w.count(NOW + 59001), 0, 'all out a minute after the last');
  assert.strictEqual(w.last(), NOW - 1000, 'the last time stays for the quiet line');
  assert.strictEqual(w.size(), 0);
});

test('bounded: 30 packets/s for 10 minutes, pruned on the 2 s tick, never more than 62 s of traffic', () => {
  const w = K.createRateWindow(60000);
  let t = NOW, max = 0, shown = 0;
  for (let s = 0; s < 600; s++) {
    for (let i = 0; i < 30; i++) w.add(t + Math.floor(i * 1000 / 30));
    t += 1000;
    if (s % 2 === 1) shown = w.count(t - 1);
    max = Math.max(max, w.size());
  }
  assert.ok(max <= 62 * 30, 'held ' + max + ' times');
  assert.strictEqual(shown, 1800, '30/s is 1800 per minute');
});

test('bounded without a tick: add() prunes too, two windows at most', () => {
  const w = K.createRateWindow(60000);
  let max = 0;
  for (let s = 0; s < 600; s++) for (let i = 0; i < 30; i++) { w.add(NOW + s * 1000 + i); max = Math.max(max, w.size()); }
  assert.ok(max <= 2 * 61 * 30, 'held ' + max);
  assert.strictEqual(w.count(NOW + 599030), 1800);
});

section('=== #1040 M2 numbersModel() with a DAGI overview ===');

const base = (o) => Object.assign({ rate: 7, status: { active: 318 }, density: null, area: null, momentsOn: true,
  link: null, busiest: null, now: NOW }, o || {});

test('the area part is the row\'s name and active count, not the tour density', () => {
  const m = K.numbersModel(base({ dagi: OVERVIEW(), area: { key: 'kommune=0751', label: 'Aarhus Kommune' },
    density: [{ areaKey: 'kommune=0751', label: 'X', active: 99 }] }));
  assert.strictEqual(m.rate, '7');
  assert.strictEqual(m.active, '318', 'the whole mesh stays the big number');
  assert.strictEqual(m.area, 'Aarhus 2');
});

test('a row without a name uses the step label; a bad or missing active count is no area part', () => {
  assert.strictEqual(K.numbersModel(base({ dagi: OVERVIEW({ name: '' }), area: { key: 'k', label: 'Aarhus Kommune' } })).area, 'Aarhus Kommune 2');
  assert.strictEqual(K.numbersModel(base({ dagi: OVERVIEW({ active: null }) })).area, '');
  assert.strictEqual(K.numbersModel(base({ dagi: { row: null } })).area, '');
  assert.strictEqual(K.numbersModel(base({ dagi: OVERVIEW({ active: 1234 }) })).area, 'Aarhus 1,234');
});

test('records: the busiest is the area\'s 24 h busiest repeater, not a Moments one; the link stays the moment', () => {
  const m = K.numbersModel(base({ dagi: OVERVIEW(), busiest: busy('Elsewhere', 60000), link: link(12.3, 60000) }));
  assert.deepStrictEqual(plain(m.records.busiest), { label: 'Busiest repeater (24 h)', value: 'DK1055 Aarhus C', detail: '300 passed on' });
  assert.strictEqual(m.records.link.value, '12.3 km');
});

test('records: no busy repeater in the area is "—", and so is a malformed list', () => {
  const none = { label: 'Busiest repeater (24 h)', value: '—', detail: 'none in 24 h' };
  assert.deepStrictEqual(plain(K.numbersModel(base({ dagi: OVERVIEW({}, []) })).records.busiest), none);
  assert.deepStrictEqual(plain(K.numbersModel(base({ dagi: OVERVIEW({}, 'x') })).records.busiest), none);
  assert.deepStrictEqual(plain(K.numbersModel(base({ dagi: OVERVIEW({}, [null]) })).records.busiest), none);
});

test('records: a repeater without a name shows its key prefix; Moments off is still no records tile', () => {
  const m = K.numbersModel(base({ dagi: OVERVIEW({}, [{ publicKey: PK('d'), name: '', relayed: 9, passedOn: 3 }]) }));
  assert.strictEqual(m.records.busiest.value, 'dddddddd');
  assert.strictEqual(m.records.busiest.detail, '3 passed on');
  // #1782: before the first traffic count the tile says so, not "none".
  const p = OVERVIEW({}, []);
  p.busiestPending = true;
  assert.strictEqual(K.numbersModel(base({ dagi: p })).records.busiest.detail, 'counting');
  assert.strictEqual(K.numbersModel(base({ dagi: OVERVIEW(), momentsOn: false })).records, null);
});

test('without a DAGI overview the model is #883\'s (the tour density, the Moments busiest)', () => {
  const m = K.numbersModel(base({ area: { key: 'FYN', label: 'Fyn' }, density: [{ areaKey: 'FYN', label: 'Fyn', active: 41 }],
    busiest: busy('Rpt-3', 60000) }));
  assert.strictEqual(m.area, 'Fyn 41');
  assert.strictEqual(m.records.busiest.value, 'Rpt-3');
});

section('=== #1040 M2 quietLine() ===');

const q = (o) => K.quietLine(Object.assign({ name: 'Aarhus', overview: OVERVIEW(), lastAt: null, since: NOW, now: NOW }, o || {}));

test('nothing before 5 minutes without a packet; then the 24 h heard count', () => {
  assert.strictEqual(K.QUIET_MS, 5 * MIN);
  assert.strictEqual(q({ now: NOW + 5 * MIN - 1 }), '');
  assert.strictEqual(q({ now: NOW + 5 * MIN }), 'Quiet in Aarhus · 37 packets heard here in 24 h');
});

test('the 5 minutes run from the last packet in the area, when there was one', () => {
  assert.strictEqual(q({ lastAt: NOW + 4 * MIN, now: NOW + 8 * MIN }), '');
  assert.strictEqual(q({ lastAt: NOW + 4 * MIN, now: NOW + 9 * MIN }), 'Quiet in Aarhus · 37 packets heard here in 24 h');
  assert.strictEqual(q({ lastAt: NOW - 10 * MIN, now: NOW + MIN }), '', 'a packet before the mount does not shorten it');
});

test('one packet, a thousand, a partial window; the name from the row, else the label', () => {
  assert.strictEqual(q({ now: NOW + 5 * MIN, overview: OVERVIEW({ heard: 1 }) }), 'Quiet in Aarhus · 1 packet heard here in 24 h');
  assert.strictEqual(q({ now: NOW + 5 * MIN, overview: OVERVIEW({ heard: 1200 }) }), 'Quiet in Aarhus · 1,200 packets heard here in 24 h');
  assert.strictEqual(q({ now: NOW + 5 * MIN, overview: OVERVIEW({}, null, { partialWindow: true, coveredHours: 5.6 }) }),
    'Quiet in Aarhus · 37 packets heard here in 6 h');
  assert.strictEqual(q({ now: NOW + 5 * MIN, overview: OVERVIEW({ name: 'Aarhus Ø' }) }), 'Quiet in Aarhus Ø · 37 packets heard here in 24 h');
  assert.strictEqual(q({ now: NOW + 5 * MIN, name: 'Aarhus Kommune', overview: OVERVIEW({ name: '' }) }),
    'Quiet in Aarhus Kommune · 37 packets heard here in 24 h');
});

test('no overview yet, or no heard count: "Quiet in …" alone; no name: nothing', () => {
  assert.strictEqual(q({ now: NOW + 5 * MIN, overview: null }), 'Quiet in Aarhus');
  assert.strictEqual(q({ now: NOW + 5 * MIN, overview: OVERVIEW({ heard: null }) }), 'Quiet in Aarhus');
  assert.strictEqual(q({ now: NOW + 5 * MIN, name: '', overview: null }), '');
});

test('an area with no node: "No nodes in … yet", at once (no packet can pass its filter)', () => {
  assert.strictEqual(q({ overview: OVERVIEW({ nodes: 0, active: 0, heard: 0 }) }), 'No nodes in Aarhus yet');
  assert.strictEqual(q({ now: NOW + 6 * MIN, overview: OVERVIEW({ nodes: 0, heard: 4 }) }), 'No nodes in Aarhus yet');
});

section('=== #1040 M2 create(): an area kiosk ===');

function harness(hash, opts) {
  opts = opts || {};
  const clock = opts.clock || makeClock();
  const doc = makeDoc();
  if (opts.hidden) doc.hidden = true;
  const root = new El('div');
  const h = { clock, doc, root, status: 0, areaStats: 0, dagi: 0, dagiAsked: [], overview: opts.overview || OVERVIEW() };
  const params = K.parseKioskParams(new URLSearchParams(hash), opts.preset);
  h.c = K.create({
    doc, win: new Target(), root, params,
    fetchAreas: () => Promise.resolve([]),
    fetchStatus: () => { h.status++; return Promise.resolve({ active: 318 }); },
    fetchAreaStats: () => { h.areaStats++; return Promise.resolve({ density: [] }); },
    fetchDagiArea: (a) => { h.dagi++; h.dagiAsked.push(plain(a)); return opts.dagiFails ? Promise.reject(new Error('400')) : Promise.resolve(h.overview); },
    momentsOn: () => opts.moments !== false,
    fly: () => {}, reducedMotion: () => true, getMode: () => 'LIVE',
    requestFullscreen: () => Promise.resolve(), exitFullscreen: () => Promise.resolve(), exit: () => {}, warn: () => {},
    now: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout,
    hash: opts.remount ? () => '#/live?' + hash : undefined,
    remount: opts.remount ? () => opts.remount(h) : undefined,
    remountMs: opts.remount ? 3600000 : undefined,
  });
  h.text = (cls) => root.find(cls).map((e) => e.textContent).join('|');
  h.quiet = () => root.find('live-kiosk-quiet')[0];
  h.reads = () => h.status + h.areaStats + h.dagi;
  h.visibility = (state) => { doc.hidden = state; doc.fire('visibilitychange'); };
  if (opts.area !== false) h.c.showArea({ label: 'Aarhus Kommune', bounds: [[56, 10], [56.3, 10.4]] });
  return h;
}

test('the reads: network-status and dagi-area for the link\'s area, never analytics/areas (even with a tour)', async () => {
  const h = harness('kiosk=1&tour=AARHUS,ODENSE&kommune=0751');
  await flush();
  assert.deepStrictEqual([h.status, h.dagi, h.areaStats], [1, 1, 0]);
  assert.deepStrictEqual(h.dagiAsked, [{ param: 'kommune', code: '0751' }]);
  h.c.destroy();
});

test('request budget: 2 reads per 60 s for 10 minutes; none while hidden; one round on show', async () => {
  const h = harness('kiosk=1&tour=&kommune=0751');
  await flush();
  const per = [];
  for (let i = 0; i < 10; i++) { const r = h.reads(); h.clock.advance(MIN); await flush(); per.push(h.reads() - r); }
  assert.deepStrictEqual(per, Array(10).fill(2));
  assert.strictEqual(h.areaStats, 0);
  h.visibility(true);
  const r = h.reads();
  h.clock.advance(5 * MIN);
  await flush();
  assert.strictEqual(h.reads(), r, 'a read while hidden');
  h.visibility(false);
  await flush();
  assert.strictEqual(h.reads() - r, 2);
  h.c.destroy();
});

test('a preset without the active tile still reads dagi-area (records and the quiet line), not network-status', async () => {
  const h = harness('kiosk=1&tour=&kommune=0751', { preset: { tiles: ['rate', 'records'] } });
  await flush();
  assert.deepStrictEqual([h.status, h.dagi, h.areaStats], [0, 1, 0]);
  h.clock.advance(MIN);
  await flush();
  assert.deepStrictEqual([h.status, h.dagi], [0, 2]);
  h.c.destroy();
});

test('no area in the link: #883\'s reads (network-status, analytics/areas with a tour), no dagi-area, no quiet line', async () => {
  const h = harness('kiosk=1&tour=AARHUS&every=60', { area: false });
  await flush();
  assert.deepStrictEqual([h.status, h.areaStats, h.dagi], [1, 1, 0]);
  h.c.setRate(0, null);
  h.clock.advance(10 * MIN);
  assert.strictEqual(h.quiet(), undefined);
  h.c.destroy();
});

test('the tiles: the area\'s rate, the whole mesh · the area\'s active nodes, the area\'s busiest repeater', async () => {
  const h = harness('kiosk=1&tour=&kommune=0751');
  await flush();
  h.c.setRate(3, NOW);
  h.c.onMoment(link(8.5, 1000));
  assert.strictEqual(h.text('live-kiosk-tile-value'), '3|318');
  assert.strictEqual(h.text('live-kiosk-tile-area'), 'Aarhus 2');
  assert.strictEqual(h.text('live-kiosk-record-value'), '8.5 km|DK1055 Aarhus C');
  assert.strictEqual(h.text('live-kiosk-record-label'), 'Longest link (24 h)|Busiest repeater (24 h)');
  h.c.destroy();
});

test('the quiet line: hidden at first; after 5 minutes with no packet it shows; a packet hides it', async () => {
  const h = harness('kiosk=1&tour=&kommune=0751');
  await flush();
  const line = h.quiet();
  assert.ok(line, 'an area kiosk has a quiet line');
  assert.strictEqual(line.hidden, true);
  assert.strictEqual(line.getAttribute('role'), 'status');
  for (let t = 0; t < 5 * MIN - 2000; t += 2000) { h.clock.advance(2000); h.c.setRate(0, null); }
  assert.strictEqual(line.hidden, true, 'shown before 5 minutes');
  h.clock.advance(2000); h.c.setRate(0, null);
  await flush();
  assert.strictEqual(line.hidden, false);
  assert.strictEqual(line.textContent, 'Quiet in Aarhus · 37 packets heard here in 24 h');
  const pill = line.find('live-kiosk-quiet-text')[0];
  assert.ok(pill && pill.textWrites > 0, 'the text is written into its pill');
  const writes = pill.textWrites;
  for (let i = 0; i < 10; i++) { h.clock.advance(2000); h.c.setRate(0, null); }
  assert.strictEqual(pill.textWrites, writes, 'the same text is not written again');
  h.clock.advance(2000); h.c.setRate(1, h.clock.now() - 500);
  assert.strictEqual(line.hidden, true, 'a packet in the area hides it');
  assert.strictEqual(htmlWrites, 0, 'innerHTML');
  h.c.destroy();
});

test('the quiet line comes on its own timer too (no rate tick while Live\'s tab is busy)', async () => {
  const h = harness('kiosk=1&tour=&kommune=0751');
  await flush();
  h.clock.advance(5 * MIN + 1000);
  await flush();
  assert.strictEqual(h.quiet().hidden, false);
  h.c.destroy();
});

test('an area with no node says so once its overview is read', async () => {
  const h = harness('kiosk=1&tour=&kommune=0751', { overview: OVERVIEW({ nodes: 0, active: 0, heard: 0 }, []) });
  await flush();
  assert.strictEqual(h.quiet().hidden, false);
  assert.strictEqual(h.quiet().textContent, 'No nodes in Aarhus yet');
  h.c.destroy();
});

test('a failed dagi-area read keeps the line generic and the tiles as they were', async () => {
  const h = harness('kiosk=1&tour=&kommune=0751', { dagiFails: true });
  await flush();
  h.clock.advance(5 * MIN + 1000);
  await flush();
  assert.strictEqual(h.quiet().textContent, 'Quiet in Aarhus Kommune');
  assert.strictEqual(h.text('live-kiosk-tile-area'), '');
  h.c.destroy();
});

test('no name to show (no outline, no overview: an unknown code, DAGI off): no line and no timer loop (#1040 M2 review)', async () => {
  const h = harness('kiosk=1&tour=&kommune=9999', { area: false, dagiFails: true });
  await flush();
  h.clock.advance(10 * MIN);
  await flush();
  assert.strictEqual(h.quiet().hidden, true);
  assert.ok(h.c.stats().timers <= 3, 'timers: ' + h.c.stats().timers);
  h.c.destroy();
});

test('destroy() removes the quiet line and its timer', async () => {
  const h = harness('kiosk=1&tour=&kommune=0751');
  await flush();
  const line = h.quiet();
  h.c.destroy();
  assert.ok(!h.root.contains(line), "the line is still on the page");
  assert.strictEqual(h.c.stats().timers, 0);
});

// #1307 review F3: the in-place remount (every remountHours, here 1 h)
// builds a new controller. A quiet area's line must not go away for 5 min.
function remounting(hash) {
  const clock = makeClock();
  const r = { mounts: [] };
  const mount = () => {
    const h = harness(hash, { clock, remount: (old) => { old.c.destroy(); mount(); } });
    r.mounts.push(h);
    r.h = h;
  };
  mount();
  r.clock = clock;
  return r;
}

test('the in-place remount keeps a quiet area\'s line on screen (review F3)', async () => {
  const r = remounting('kiosk=1&tour=&kommune=0751');
  await flush();
  r.clock.advance(10 * MIN); await flush();
  assert.strictEqual(r.h.quiet().hidden, false, 'quiet before the remount');
  r.clock.advance(51 * MIN); await flush();
  assert.strictEqual(r.mounts.length, 2, 'no remount after 1 h');
  const h = r.h;
  h.c.setRate(0, null); // Live's area window is new and empty
  assert.strictEqual(h.quiet().hidden, false, 'the line went away at the remount');
  assert.strictEqual(h.quiet().textContent, 'Quiet in Aarhus · 37 packets heard here in 24 h');
  h.c.destroy();
});

test('the in-place remount carries the last packet: the line comes QUIET_MS after it, not after the remount', async () => {
  const r = remounting('kiosk=1&tour=&kommune=0751');
  await flush();
  r.clock.advance(59 * MIN);
  r.h.c.setRate(1, r.clock.now()); // a packet one minute before the remount
  r.clock.advance(2 * MIN); await flush();
  assert.strictEqual(r.mounts.length, 2, 'no remount after 1 h');
  const h = r.h;
  h.c.setRate(0, null);
  assert.strictEqual(h.quiet().hidden, true, 'shown less than 5 min after the last packet');
  r.clock.advance(3 * MIN); await flush();
  assert.strictEqual(h.quiet().hidden, false, 'not shown 5 min after the last packet');
  h.c.destroy();
});

test('a fresh mount of another link carries nothing: the line waits QUIET_MS', async () => {
  const r = remounting('kiosk=1&tour=&kommune=0751');
  await flush();
  r.clock.advance(61 * MIN); await flush();
  assert.strictEqual(r.mounts.length, 2);
  r.h.c.destroy();
  const other = harness('kiosk=1&tour=&kommune=0461', { clock: r.clock });
  await flush();
  other.c.setRate(0, null);
  assert.strictEqual(other.quiet().hidden, true);
  other.c.destroy();
});

section('=== #1327 review F4: the kiosk\'s member-loading pill ===');

test('setLoading(): a role="status" pill in the tiles group, hidden at first; the text by textContent, written once', async () => {
  const h = harness('kiosk=1&tour=&kommune=0751');
  await flush();
  const pill = h.root.find('live-kiosk-loading')[0];
  assert.ok(pill, 'no loading pill');
  assert.strictEqual(pill.getAttribute('role'), 'status');
  assert.ok(h.root.find('live-kiosk-tiles')[0].contains(pill), 'the pill is not in the tiles group');
  assert.strictEqual(pill.hidden, true);
  const html = htmlWrites;
  h.c.setLoading('Loading <b>');
  h.c.setLoading('Loading <b>');
  assert.strictEqual(pill.hidden, false);
  assert.strictEqual(pill.textContent, 'Loading <b>');
  assert.strictEqual(pill.children[0].textWrites, 1, 'the same text written twice');
  assert.strictEqual(htmlWrites, html, 'innerHTML');
  h.c.setLoading('');
  assert.strictEqual(pill.hidden, true);
  h.c.destroy();
  assert.ok(!h.root.contains(pill), 'the pill is still on the page');
  h.c.setLoading('late'); // after destroy: no throw, nothing shown
  assert.strictEqual(pill.hidden, true);
});

test('setLoading(): a kiosk without an area has the pill too (a saved Area filter loads members)', async () => {
  const h = harness('kiosk=1&tour=AARHUS&every=60', { area: false });
  await flush();
  h.c.setLoading('Loading');
  assert.strictEqual(h.root.find('live-kiosk-loading')[0].hidden, false);
  h.c.destroy();
});

section('=== #1040 M2 live.js ===');

const LIVE = read('public/live.js');
function liveFn(name) {
  const m = new RegExp('\\n  (?:async )?function ' + name + '\\(').exec(LIVE);
  assert.ok(m, 'live.js has no function ' + name);
  const rest = LIVE.slice(m.index + 1);
  const next = /\n  (?:async )?function \w+\(|\n  \/\/ ===|\n  window\._live/.exec(rest.slice(10));
  return (next ? rest.slice(0, next.index + 10) : rest) + '\n';
}

function rateTick(withArea) {
  const els = { livePktRate: { textContent: '' } };
  let tick = null;
  const calls = [];
  const ctx = {
    Date: { now: () => NOW },
    document: { getElementById: (id) => els[id] || null },
    setInterval: (fn) => { tick = fn; return 1; },
    pktTimestamps: [NOW - 70000, NOW - 5000, NOW - 4000, NOW - 1000],
    kiosk: { setRate: (n, last) => calls.push([n, last]) },
    kioskAreaRate: null,
    _rateCounterInterval: null,
  };
  if (withArea) {
    ctx.kioskAreaRate = K.createRateWindow(60000);
    ctx.kioskAreaRate.add(NOW - 3000);
  }
  vm.createContext(ctx);
  vm.runInContext(liveFn('startRateCounter').replace(/^\s*function/, 'var startRateCounter = function') , ctx);
  ctx.startRateCounter();
  tick();
  return { els, calls };
}

test('the 2 s tick: the header pill is whole-mesh; an area kiosk\'s tile gets the area count and its last time', () => {
  const plainKiosk = rateTick(false);
  assert.strictEqual(String(plainKiosk.els.livePktRate.textContent), '3');
  assert.deepStrictEqual(plainKiosk.calls, [[3, null]]);
  const area = rateTick(true);
  assert.strictEqual(String(area.els.livePktRate.textContent), '3', 'the pill stays whole-mesh');
  assert.deepStrictEqual(area.calls, [[1, NOW - 3000]]);
});

test('the packet path counts the area only after the member filter, and not a replay', () => {
  const at = LIVE.indexOf('if (!passesLiveMemberFilters(packets)) return;');
  const add = LIVE.indexOf('kioskAreaRate.add(');
  assert.ok(at > 0 && add > 0, 'both are in live.js');
  assert.ok(add > at, 'the area is counted before the member filter');
  assert.strictEqual(LIVE.indexOf('kioskAreaRate.add(', add + 1), -1, 'counted in one place');
  assert.match(LIVE.slice(add - 80, add), /!isReplay/);
});

function momentsGate(o) {
  const ctx = {
    kioskOn: o.kioskOn !== false,
    memberScopes: o.scopes === undefined ? { hasMember: (k) => k === PK('a') } : o.scopes,
    LiveMoments: { inScope: null },
    DagiFilter: { getSelected: () => (o.selected === undefined ? { param: 'kommune', code: '0751' } : o.selected) },
  };
  ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(read('public/live-moments.js').replace(/^'use strict';/m, ''), Object.assign(ctx, { window: ctx }));
  vm.runInContext(liveFn('momentInKioskArea'), ctx);
  return (m) => ctx.momentInKioskArea(m);
}
const nodeMoment = (c) => ({ kind: 'new_node', node: { publicKey: PK(c) } });
const linkMoment = (a, b) => ({ kind: 'record_link', link: { a: { publicKey: PK(a) }, b: { publicKey: PK(b) } } });

test('Moments gate: an area kiosk takes a moment whose node (or one link end) is in the area', () => {
  const g = momentsGate({});
  assert.strictEqual(g(nodeMoment('a')), true);
  assert.strictEqual(g(nodeMoment('b')), false);
  assert.strictEqual(g(linkMoment('b', 'a')), true);
  assert.strictEqual(g(linkMoment('b', 'c')), false);
});

test('Moments gate: no member set yet in an area kiosk drops; no area, or not kiosk, takes all', () => {
  assert.strictEqual(momentsGate({ scopes: null })(nodeMoment('a')), false);
  assert.strictEqual(momentsGate({ selected: null })(nodeMoment('b')), true);
  assert.strictEqual(momentsGate({ kioskOn: false })(nodeMoment('b')), true);
});

// #1307 review F1: /api/moments can answer before the member set loads; the
// gate then drops every moment, and only the reseed once the set has loaded
// brings the history back. Runs live.js's own syncLiveMemberScopes,
// reseedKioskMoments and liveMemberScopesReady against a member set whose
// loads the test resolves by hand.
function memberSync(o) {
  o = o || {};
  const pending = [];
  const ready = { area: true, dagi: false };
  const sel = { dagi: 'kommune=0751' };
  const ctx = {
    kioskOn: o.kioskOn !== false,
    moments: o.moments === null ? null : { reseeds: 0, reseed() { this.reseeds++; } },
    AreaFilter: { getAreaParam: () => '' },
    DagiFilter: { queryString: () => sel.dagi, getSelected: () => (sel.dagi ? { param: 'kommune', code: sel.dagi.split('=')[1] } : null) },
    ScopeMemberFilter: {
      createScopes: () => ({
        setRule() {},
        syncArea: () => Promise.resolve(),
        syncDagi: (q) => {
          if (ready.dagiKey === q) return Promise.resolve();
          ready.dagi = false;
          return new Promise((r) => pending.push(() => { ready.dagi = true; ready.dagiKey = q; r(); }));
        },
        areaReady: () => ready.area,
        dagiReady: () => ready.dagi,
      }),
    },
    fetchAllNodes: () => Promise.resolve([]),
    getParsedDecoded: () => null,
    areaRule: {},
    resetMemberRetry() {}, renderLiveScopeNotice() {}, scheduleMemberRetry() {},
  };
  ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext('var memberScopes = null, memberSelectionKey = null, kioskMomentsSeededFor = null;', ctx);
  for (const f of ['liveMemberScopesReady', 'syncLiveMemberScopes', 'reseedKioskMoments']) vm.runInContext(liveFn(f), ctx);
  return {
    ctx, sel,
    sync: () => ctx.syncLiveMemberScopes(),
    load: async () => { while (pending.length) pending.shift()(); await flush(); await flush(); },
    reseeds: () => ctx.moments.reseeds,
  };
}

test('Moments reseed (review F1): the member set loading after Moments asks for the history again, once per selection', async () => {
  const m = memberSync();
  m.sync();
  await flush();
  assert.strictEqual(m.reseeds(), 0, 'a reseed before the set has loaded');
  await m.load();
  assert.strictEqual(m.reseeds(), 1, 'the set loaded and Moments were not asked again');
  await m.sync(); await flush();
  assert.strictEqual(m.reseeds(), 1, 'the same selection reseeded again');
  m.sel.dagi = 'kommune=0461';
  m.sync();
  await m.load();
  assert.strictEqual(m.reseeds(), 2, 'a new selection did not reseed once loaded');
});

test('Moments reseed: not a kiosk, or no Moments, asks for nothing', async () => {
  const off = memberSync({ kioskOn: false });
  off.sync(); await off.load();
  assert.strictEqual(off.reseeds(), 0);
  const none = memberSync({ moments: null });
  none.sync(); await none.load(); // no throw
});

// #1327 review F4: the header chip is display:none in kiosk, so live.js
// hands the kiosk the short loading text (not the long notice) and '' when done.
function memberLoading(withKiosk) {
  const calls = [];
  const chip = { textContent: '', hidden: true };
  const ctx = {
    document: { getElementById: (id) => (id === 'liveMemberLoading' ? chip : null), querySelector: () => null },
    kiosk: withKiosk ? { setLoading: (t) => calls.push(t) } : null,
  };
  vm.createContext(ctx);
  const consts = LIVE.match(/\n  const FEED_EMPTY_TEXT = .*\n  const FEED_LOADING_TEXT = .*\n  let memberLoadingText = '';\n/);
  assert.ok(consts, 'live.js: the feed texts moved');
  vm.runInContext(consts[0].replace(/\bconst |\blet /g, 'var ') + liveFn('renderMemberLoading').replace(/^\s*function/, 'var renderMemberLoading = function') +
    liveFn('feedEmptyText').replace(/^\s*function/, 'var feedEmptyText = function') +
    liveFn('syncKioskLoading').replace(/^\s*function/, 'var syncKioskLoading = function'), ctx);
  return { ctx, chip, calls };
}

test('renderMemberLoading hands the kiosk the short loading text, then \'\' (#1327 review F4)', () => {
  const m = memberLoading(true);
  m.ctx.renderMemberLoading('Packets are shown when the ADVERT sender is in Aarhus.');
  assert.strictEqual(m.chip.hidden, false, 'the header chip (normal Live) is still written');
  m.ctx.renderMemberLoading('');
  assert.deepStrictEqual(m.calls, [m.ctx.FEED_LOADING_TEXT, '']);
  assert.match(m.calls[0], /^Loading the area.s member nodes/);
  memberLoading(false).ctx.renderMemberLoading('x'); // no kiosk: no throw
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
