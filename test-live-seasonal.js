/* test-live-seasonal.js
 * Live seasonal overlay (Santa and snow): unit tests for the real
 * public/live-seasonal.js (and the real live-overlay.js under the snow):
 * activation (the master switch live.seasonal.enabled, off by default;
 * santa and snow each switched under it; the old from/to keys ignored), the
 * configurable Santa frequency (santa.minHopKm / minGapMinutes, SANTA's
 * values as the fallback), the two viewer toggles and reduced motion, the
 * long-hop trigger (threshold edges, short, unresolved, ghost, uncertain
 * and non-adjacent hops), the rate limit, the flight that follows the
 * packet's route leg by leg in step with animatePath's per-hop calls
 * (speed, pause, stall watchdog, facing, own pane under the popups, idle
 * while it waits, removed on landing or stop), the shared frame bus, and
 * the snow (activity vs constant, the cap at a 1000-packet burst, no rAF
 * while idle in activity mode, its pane under tooltips and popups, hidden
 * tab, resize). Loaded in a vm sandbox with a fake DOM, a fake Leaflet map,
 * a fake rAF, timers and clock. No browser. The shared canvas overlay on
 * its own (Matrix Rain) is test-live-overlay.js.
 */
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + '\n    ' + (e && e.stack || e)); }
}
function section(t) { console.log('\n' + t); }

const SRC = fs.readFileSync(path.join(__dirname, 'public/live-seasonal.js'), 'utf8');
function load() {
  const ctx = { window: {}, console, Date, Math, Number, String, JSON, Array, Object, Set, Map, isFinite, isNaN };
  vm.createContext(ctx);
  vm.runInContext(SRC, ctx, { filename: 'public/live-seasonal.js' });
  return ctx.window.LiveSeasonal;
}
const S = load();
const near = (a, b, eps) => Math.abs(a - b) <= (eps == null ? 1e-6 : eps);

section('LiveSeasonal — the module');

test('no hex colours, no date window, no canvas of its own in the module', () => {
  // Comments may name a colour; the code may not. Strip comments first.
  const code = SRC.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
  assert.ok(!/#[0-9a-fA-F]{3,8}\b/.test(code), 'colours come from the --seasonal-* CSS variables only');
  assert.ok(!/\b(rgb|rgba|hsl|hsla)\(|['"](white|black)['"]/.test(code), 'no colour literals of any kind');
  assert.ok(!/getMonth|getDate\(/.test(code), 'no date logic');
  assert.ok(!/createElement\(['"]canvas/.test(code), 'the snow canvas is LiveCanvasOverlay\'s');
  for (const k of ['DEFAULTS', 'inWindow', 'santaRoute', 'longestRoute', 'burstSize', 'createRateMeter', 'create']) {
    assert.strictEqual(S[k], undefined, k + ' still exported');
  }
  assert.strictEqual(S.STORAGE_KEY, 'live-seasonal-off', 'Santa keeps its localStorage key');
  assert.deepStrictEqual(JSON.parse(JSON.stringify(S.STORAGE_KEYS)), { santa: 'live-seasonal-off', snow: 'live-seasonal-snow-off' }, 'one key per toggle');
});

// ── Activation ────────────────────────────────────────────────────────────
section('LiveSeasonal — activation');

const plain = (x) => JSON.parse(JSON.stringify(x));
const DEFAULT_CFG = {
  enabled: false,
  santa: { enabled: true, longHopKm: 100, minGapMs: 600000 },
  snow: { enabled: false, mode: 'activity', flakesPerPacket: 2, baseRate: 2, maxFlakes: 150 },
};

test('defaults: master off, Santa on and snow off under it', () => {
  for (const raw of [null, undefined, {}, 'on', [], { santa: null, snow: [] }, { santa: 'x', snow: 5 }]) {
    assert.deepStrictEqual(plain(S.resolveConfig(raw)), DEFAULT_CFG, JSON.stringify(raw));
  }
});

test('master switch: only a boolean true switches it on', () => {
  for (const v of [false, 'true', 1, null]) assert.strictEqual(S.resolveConfig({ enabled: v }).enabled, false, String(v));
  assert.strictEqual(S.resolveConfig({ enabled: true }).enabled, true);
});

test('master off: neither toggle shows and nothing runs, whatever the effects say', () => {
  const cfg = S.resolveConfig({ enabled: false, santa: { enabled: true }, snow: { enabled: true, mode: 'constant' } });
  for (const effect of ['santa', 'snow']) {
    const d = S.decide({ cfg, effect, userOff: false, reducedMotion: false });
    assert.deepStrictEqual(plain(d), { visible: false, animate: false, reduced: false }, effect);
  }
  assert.strictEqual(S.decide({}).visible, false, 'no config at all');
  assert.strictEqual(S.decide({ effect: 'snow' }).visible, false, 'no config at all');
});

test('each effect has its own switch under the master', () => {
  const both = S.resolveConfig({ enabled: true, snow: { enabled: true } });
  assert.strictEqual(S.decide({ cfg: both, effect: 'santa' }).visible, true);
  assert.strictEqual(S.decide({ cfg: both, effect: 'snow' }).visible, true);
  const snowOnly = S.resolveConfig({ enabled: true, santa: { enabled: false }, snow: { enabled: true } });
  assert.strictEqual(S.decide({ cfg: snowOnly, effect: 'santa' }).visible, false);
  assert.strictEqual(S.decide({ cfg: snowOnly, effect: 'snow' }).visible, true);
  const santaOnly = S.resolveConfig({ enabled: true });
  assert.strictEqual(S.decide({ cfg: santaOnly, effect: 'santa' }).visible, true);
  assert.strictEqual(S.decide({ cfg: santaOnly, effect: 'snow' }).visible, false, 'snow is off by default');
  for (const v of ['true', 1]) {
    assert.strictEqual(S.resolveConfig({ enabled: true, snow: { enabled: v } }).snow.enabled, false, 'snow needs a boolean true');
  }
});

test('the old from/to keys are ignored, whatever their value', () => {
  const c = S.resolveConfig({ enabled: true, from: '12-01', to: '01-06' });
  assert.deepStrictEqual(plain(c), Object.assign({}, DEFAULT_CFG, { enabled: true }));
  const d = S.decide({ cfg: S.resolveConfig({ enabled: true, from: '01-01', to: '01-02' }), effect: 'santa', userOff: false, reducedMotion: false });
  assert.strictEqual(d.animate, true, 'no date window decides anything');
});

test('Santa frequency: the served santa.minHopKm and minGapMinutes (fractions too) are used', () => {
  const c = S.resolveConfig({ enabled: true, santa: { minGapMinutes: 0.5, minHopKm: 40 } });
  assert.deepStrictEqual(plain(c.santa), { enabled: true, longHopKm: 40, minGapMs: 30000 });
  assert.strictEqual(S.resolveConfig({ santa: { minGapMinutes: 2.25 } }).santa.minGapMs, 135000);
});

test('Santa frequency: a missing or unusable value falls back to SANTA', () => {
  for (const sa of [undefined, {}, { minGapMinutes: '5', minHopKm: '40' }, { minGapMinutes: null, minHopKm: null },
    { minGapMinutes: 0, minHopKm: -1 }, { minGapMinutes: NaN, minHopKm: Infinity }]) {
    const c = S.resolveConfig({ enabled: true, santa: sa }).santa;
    assert.strictEqual(c.longHopKm, S.SANTA.longHopKm, JSON.stringify(sa));
    assert.strictEqual(c.minGapMs, S.SANTA.minGapMs, JSON.stringify(sa));
  }
  assert.deepStrictEqual(plain(S.resolveConfig({ santa: { minHopKm: 250 } }).santa), { enabled: true, longHopKm: 250, minGapMs: 600000 });
});

test('snow values: served values are used; unusable ones are the defaults', () => {
  const c = S.resolveConfig({ enabled: true, snow: { enabled: true, mode: 'constant', flakesPerPacket: 0, baseRate: 0.5, maxFlakes: 400 } });
  assert.deepStrictEqual(plain(c.snow), { enabled: true, mode: 'constant', flakesPerPacket: 0, baseRate: 0.5, maxFlakes: 400 });
  for (const bad of [{ mode: 'blizzard', flakesPerPacket: 11, baseRate: -1, maxFlakes: 19 },
    { mode: 'Constant', flakesPerPacket: '2', baseRate: null, maxFlakes: 401 },
    { mode: 1, flakesPerPacket: NaN, baseRate: Infinity, maxFlakes: '150' }]) {
    assert.deepStrictEqual(plain(S.resolveConfig({ snow: bad }).snow), DEFAULT_CFG.snow, JSON.stringify(bad));
  }
});

test('the viewer toggles: each effect off on its own', () => {
  const cfg = S.resolveConfig({ enabled: true, snow: { enabled: true } });
  const santaOff = S.decide({ cfg, effect: 'santa', userOff: true, reducedMotion: false });
  const snowOn = S.decide({ cfg, effect: 'snow', userOff: false, reducedMotion: false });
  assert.deepStrictEqual(plain(santaOff), { visible: true, animate: false, reduced: false });
  assert.deepStrictEqual(plain(snowOn), { visible: true, animate: true, reduced: false });
});

test('reduced motion: both toggles show as disabled (reduced), nothing runs, whatever the saved choice', () => {
  const cfg = S.resolveConfig({ enabled: true, snow: { enabled: true } });
  for (const effect of ['santa', 'snow']) {
    for (const userOff of [false, true]) {
      const d = S.decide({ cfg, effect, userOff, reducedMotion: true });
      assert.deepStrictEqual(plain(d), { visible: true, animate: false, reduced: true }, effect);
    }
  }
});

test('reducedMotionQuery / prefersReducedMotion read the media query; no matchMedia means no', () => {
  const mq = { matches: true };
  const win = { matchMedia: (q) => (q === '(prefers-reduced-motion: reduce)' ? mq : { matches: false }) };
  assert.strictEqual(S.reducedMotionQuery(win), mq, 'the query object, for a change listener');
  assert.strictEqual(S.prefersReducedMotion(win), true);
  mq.matches = false;
  assert.strictEqual(S.prefersReducedMotion(win), false, 'read live');
  assert.strictEqual(S.reducedMotionQuery({}), null);
  assert.strictEqual(S.prefersReducedMotion({}), false);
});

// ── Long-hop trigger ──────────────────────────────────────────────────────
section('LiveSeasonal — long-hop trigger');

// A route entry as live.js resolveHopPositions returns it.
const at = (seq, lat, lng, extra) => Object.assign({ key: 'k' + seq, pos: [lat, lng], known: true, seq }, extra || {});
// Points on the equator: 1 degree of longitude is 111.195 km.
const KM_PER_DEG = 2 * Math.PI * 6371 / 360;
const east = (km) => km / KM_PER_DEG;

test('hopKm: great-circle distance (Copenhagen to Aarhus is about 157 km)', () => {
  const k = S.hopKm([55.6761, 12.5683], [56.1629, 10.2039]);
  assert.ok(k > 150 && k < 165, k);
  assert.ok(near(S.hopKm([0, 0], [0, 1]), KM_PER_DEG));
  assert.strictEqual(S.hopKm([55, 10], [55, 10]), 0);
});

test('the threshold is 100 km, and the old triggers are gone', () => {
  assert.strictEqual(S.SANTA.longHopKm, 100);
  assert.strictEqual(S.SANTA.everyN, undefined);
  assert.strictEqual(S.SANTA.minHops, undefined);
});

test('longestHop picks the longest resolved link across all paths, with its path', () => {
  const h = S.longestHop([
    { hopPositions: [at(0, 0, 0), at(1, 0, east(40)), at(2, 0, east(70))] },
    { hopPositions: [at(0, 0, east(200)), at(1, 0, east(80))] },
  ]);
  assert.ok(near(h.km, 120), h.km);
  assert.strictEqual(h.path, 1);
  assert.deepStrictEqual(JSON.parse(JSON.stringify([h.from, h.to])), [[0, east(200)], [0, east(80)]]);
  assert.strictEqual(S.longestHop([]), null);
  assert.strictEqual(S.longestHop(null), null);
  assert.strictEqual(S.longestHop([{ hopPositions: [at(0, 0, 0)] }]), null, 'one position is no link');
});

test('unresolved, ghost and uncertain ends never make a long hop', () => {
  const far = east(300);
  for (const extra of [{ known: false }, { ghost: true }, { uncertain: true }]) {
    assert.strictEqual(S.longestHop([{ hopPositions: [at(0, 0, 0), at(1, 0, far, extra)] }]), null, JSON.stringify(extra));
    assert.strictEqual(S.longestHop([{ hopPositions: [at(0, 0, 0, extra), at(1, 0, far)] }]), null, JSON.stringify(extra));
  }
  assert.strictEqual(S.longestHop([{ hopPositions: [at(0, 0, 0), { key: 'x', pos: null, known: true, seq: 1 }] }]), null, 'no position');
});

test('two known positions with an unknown hop dropped between them are not a link', () => {
  assert.strictEqual(S.longestHop([{ hopPositions: [at(0, 0, 0), at(2, 0, east(300))] }]), null);
  assert.strictEqual(S.longestHop([{ hopPositions: [{ key: 'a', pos: [0, 0], known: true }, { key: 'b', pos: [0, 3], known: true }] }]), null, 'no seq: no link');
});

test('threshold edges: 99.9 km does not fly, 100 km does', () => {
  const g = S.createSantaGate();
  assert.strictEqual(g.offer(1e9, 99.9, true), false);
  assert.strictEqual(g.offer(1e9, 100, true), true);
  const g2 = S.createSantaGate();
  assert.strictEqual(g2.offer(1e9, NaN, true), false);
  assert.strictEqual(g2.offer(1e9, undefined, true), false);
  assert.strictEqual(g2.offer(1e9, 450, false), false, 'cannot fly (no map, hidden tab, no route)');
});

test('short hops never fly, however many packets come', () => {
  const g = S.createSantaGate();
  for (let i = 0; i < 1000; i++) assert.strictEqual(g.offer(1e9 + i * 1000, 60, true), false);
});

test('one Santa at a time and at least 10 minutes between starts', () => {
  assert.strictEqual(S.SANTA.minGapMs, 600000);
  const g = S.createSantaGate();
  assert.strictEqual(g.offer(0, 150, true), true);
  assert.strictEqual(g.offer(5000, 150, true), false, 'still flying');
  g.land();
  assert.strictEqual(g.offer(599999, 150, true), false, 'just under 10 min');
  assert.strictEqual(g.offer(600000, 150, true), true, '10 min after the last start');
});

test('a burst of long hops flies at most 6 an hour', () => {
  const g = S.createSantaGate();
  let flights = 0, landAt = null;
  for (let t = 0; t < 3600000; t += 2000) { // a long hop every 2 s for an hour
    if (landAt != null && t >= landAt) { g.land(); landAt = null; }
    if (g.offer(t, 120, true)) { flights++; landAt = t + 8000; }
  }
  assert.strictEqual(flights, 6);
});

test('the sleigh faces its direction of travel', () => {
  assert.strictEqual(S.spriteTransform(0), 'rotate(0.0deg) scaleX(-1)', 'east: mirrored');
  assert.strictEqual(S.spriteTransform(30), 'rotate(30.0deg) scaleX(-1)', 'east, going down the screen');
  assert.strictEqual(S.spriteTransform(180), 'rotate(0.0deg)', 'west: as drawn');
  assert.strictEqual(S.spriteTransform(-150), 'rotate(30.0deg)', 'west, going up: nose up');
  assert.strictEqual(S.spriteTransform(150), 'rotate(-30.0deg)', 'west, going down: nose down');
  assert.strictEqual(S.spriteTransform(90), 'rotate(-90.0deg)', 'straight down');
});

// ── A fake DOM, Leaflet map, rAF, timers and clock ────────────────────────
// The fake map: 100 px per degree, y down, the view's top-left at
// (lat 10, lng 0), zoom 7; project() is the same at every zoom.
function fakeEl(tag) {
  return { tagName: tag, attrs: {}, children: [], style: {}, className: '',
    setAttribute(k, v) { this.attrs[k] = String(v); }, appendChild(c) { this.children.push(c); return c; } };
}
function flightEnv() {
  let now = 1e9, seq = 0, tseq = 0;
  const frames = new Map(), timers = new Map();
  const created = [];
  const doc = { hidden: false,
    createElement(t) { assert.notStrictEqual(t, 'canvas', 'no canvas'); const e = fakeEl(t); created.push(e); return e; },
    createElementNS(ns, t) { assert.strictEqual(ns, 'http://www.w3.org/2000/svg'); const e = fakeEl(t); created.push(e); return e; } };
  const panes = {};
  const layers = new Set();
  const ll = (x) => (Array.isArray(x) ? { lat: x[0], lng: x[1] } : x);
  const pt = (x) => (Array.isArray(x) ? { x: x[0], y: x[1] } : x);
  const map = {
    getZoom: () => 7,
    project(x) { x = ll(x); return { x: x.lng * 100, y: -x.lat * 100 }; },
    unproject(p) { p = pt(p); return { lat: -p.y / 100, lng: p.x / 100 }; },
    latLngToContainerPoint(x) { x = ll(x); return { x: x.lng * 100, y: (10 - x.lat) * 100 }; },
    getPane(n) { return panes[n]; },
    createPane(n) { panes[n] = { style: {} }; return panes[n]; },
    removeLayer(m) { layers.delete(m); },
  };
  const L = {
    divIcon(o) { return o; },
    marker(p, o) {
      const m = { ll: p, o, path: [p], addTo(mp) { assert.strictEqual(mp, map); layers.add(m); return m; }, setLatLng(q) { m.ll = q; m.path.push(q); } };
      return m;
    },
  };
  const state = { speed: 1, paused: false };
  const env = {
    doc, map, L, panes, layers, created, state,
    raf: (fn) => { const id = ++seq; frames.set(id, fn); return id; },
    caf: (id) => { frames.delete(id); },
    setTimeout: (fn, ms) => { const id = ++tseq; timers.set(id, { fn, at: now + ms }); return id; },
    clearTimeout: (id) => { timers.delete(id); },
    now: () => now,
    pending: () => frames.size,
    timers: () => timers.size,
    // tick: one animation frame dt ms later, then any timer now due.
    tick(dt) {
      now += dt == null ? 16 : dt;
      const due = [...frames.values()]; frames.clear(); due.forEach((fn) => fn(now));
      for (const [id, t] of [...timers]) if (t.at <= now) { timers.delete(id); t.fn(); }
    },
    deps() {
      return { doc, map, L, raf: env.raf, caf: env.caf, setTimeout: env.setTimeout, clearTimeout: env.clearTimeout, now: env.now,
        speed: () => state.speed, paused: () => state.paused };
    },
    marker: () => [...layers][0],
  };
  return env;
}
// A route: east 2 deg, then north 1 deg, then west 3 deg (lat, lng).
const ROUTE = [[5, 2], [5, 4], [6, 4], [6, 1]];
const onSegment = (p, a, b) => {
  const cross = (b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0]);
  const dot = (p[0] - a[0]) * (b[0] - a[0]) + (p[1] - a[1]) * (b[1] - a[1]);
  const len2 = (b[0] - a[0]) ** 2 + (b[1] - a[1]) ** 2;
  return Math.abs(cross) < 1e-9 && dot >= -1e-9 && dot <= len2 + 1e-9;
};
// run: frames of 16 ms for `ms` (16 ms is under the 32 ms frame cap).
function run(e, ms) { for (let t = 0; t < ms; t += 16) e.tick(16); }

section('LiveSeasonal — the flight follows the packet');

test('santaSvg is built with SVG elements (no HTML string), coloured by classes', () => {
  const e = flightEnv();
  const svg = S.santaSvg(e.doc);
  assert.strictEqual(svg.tagName, 'svg');
  assert.strictEqual(svg.attrs['aria-hidden'], 'true');
  const cls = new Set(svg.children.map((c) => c.attrs.class));
  for (const c of ['live-santa-suit', 'live-santa-sleigh', 'live-santa-deer', 'live-santa-nose']) assert.ok(cls.has(c), c);
});

test('nothing shows before the packet starts; then one marker at its first node, in its own pane under popups', () => {
  const e = flightEnv();
  const f = S.flySanta(e.deps(), ROUTE, () => {});
  assert.strictEqual(e.layers.size, 0, 'no marker before hop 0');
  assert.strictEqual(e.pending(), 0, 'no rAF before hop 0');
  f.hop(0, ROUTE.length);
  const pane = e.panes.seasonalSanta;
  assert.strictEqual(pane.style.zIndex, '640');
  assert.ok(Number(pane.style.zIndex) < 650, 'under tooltips (650) and popups (700)');
  assert.strictEqual(pane.style.pointerEvents, 'none');
  const m = e.marker();
  assert.deepStrictEqual(JSON.parse(JSON.stringify(m.path[0])), ROUTE[0]);
  assert.strictEqual(m.o.pane, 'seasonalSanta');
  assert.strictEqual(m.o.interactive, false);
  assert.strictEqual(m.o.keyboard, false);
  assert.strictEqual(m.o.icon.className, 'live-santa');
});

test('each leg takes the packet\'s leg time and ends on the next node, then waits idle for the packet', () => {
  assert.strictEqual(S.SANTA.legMs, 660, 'live.js PACKET_LEG_MS (renderAnimations: progress += dt / PACKET_LEG_MS)');
  const e = flightEnv();
  const f = S.flySanta(e.deps(), ROUTE, () => {});
  f.hop(0, 4);
  const m = e.marker();
  run(e, 320);
  const mid = m.ll;
  assert.ok(mid[1] > 2.8 && mid[1] < 3.2 && near(mid[0], 5), 'about half way at 320 ms: ' + mid);
  run(e, 400);
  assert.deepStrictEqual(JSON.parse(JSON.stringify(m.ll)), ROUTE[1], 'at node 1 after 660 ms');
  assert.strictEqual(e.pending(), 0, 'no rAF while it waits for the packet');
  run(e, 500);
  assert.deepStrictEqual(JSON.parse(JSON.stringify(m.ll)), ROUTE[1], 'it does not run ahead of the packet');
  f.hop(1, 4);
  run(e, 700);
  assert.deepStrictEqual(JSON.parse(JSON.stringify(m.ll)), ROUTE[2]);
});

test('it stays on the route: every position lies on the current leg (no edge-to-edge path)', () => {
  const e = flightEnv();
  const f = S.flySanta(e.deps(), ROUTE, () => {});
  for (let i = 0; i < ROUTE.length - 1; i++) {
    f.hop(i, ROUTE.length);
    const m = e.marker(), from = m.path.length;
    run(e, 700);
    for (const p of m.path.slice(from)) assert.ok(onSegment(p, ROUTE[i], ROUTE[i + 1]), 'leg ' + i + ': ' + p);
  }
});

test('it faces the direction of travel on each leg', () => {
  const e = flightEnv();
  const f = S.flySanta(e.deps(), ROUTE, () => {});
  const want = ['rotate(0.0deg) scaleX(-1)', 'rotate(90.0deg)', 'rotate(0.0deg)']; // east, north (up), west
  for (let i = 0; i < 3; i++) {
    f.hop(i, 4);
    assert.strictEqual(f.element().style.transform, want[i], 'leg ' + i);
    run(e, 700);
  }
});

test('deps.legMs sets each leg\'s time, read as the leg starts (#1305 N6: Matrix 1100 ms)', () => {
  const e = flightEnv();
  let ms = 1100;
  const f = S.flySanta(Object.assign(e.deps(), { legMs: () => ms }), ROUTE, () => {});
  f.hop(0, 4);
  run(e, 672);
  const mid = e.marker().ll;
  assert.ok(mid[1] > 3.1 && mid[1] < 3.4, 'about 61 % of the way at 672 ms: ' + JSON.stringify(mid));
  run(e, 448);
  assert.deepStrictEqual(JSON.parse(JSON.stringify(e.marker().ll)), ROUTE[1], 'there by 1120 ms');
  ms = 660;
  f.hop(1, 4);
  run(e, 700);
  assert.deepStrictEqual(JSON.parse(JSON.stringify(e.marker().ll)), ROUTE[2], 'the next leg takes the new time');
});

test('after the last node it fades out and is removed; onDone once; no rAF or timer left', () => {
  const e = flightEnv();
  let landed = 0;
  const f = S.flySanta(e.deps(), ROUTE, () => { landed++; });
  for (let i = 0; i < 3; i++) { f.hop(i, 4); run(e, 700); }
  f.hop(3, 4);
  assert.deepStrictEqual(JSON.parse(JSON.stringify(e.marker().ll)), ROUTE[3]);
  run(e, 200);
  const op = Number(f.element().style.opacity);
  assert.ok(op > 0 && op < 1, 'fading: ' + op);
  run(e, 300);
  assert.strictEqual(landed, 1);
  assert.strictEqual(e.layers.size, 0);
  assert.strictEqual(e.pending(), 0);
  assert.strictEqual(e.timers(), 0);
  f.hop(0, 4);
  assert.strictEqual(e.layers.size, 0, 'a late hop does nothing');
});

test('a shorter animated path (TRACE completed part) lands at its own last node', () => {
  const e = flightEnv();
  let landed = 0;
  const f = S.flySanta(e.deps(), ROUTE, () => { landed++; });
  f.hop(0, 2); run(e, 700);
  f.hop(1, 2); run(e, 500);
  assert.strictEqual(landed, 1);
});

test('in step with the VCR: twice the speed is half the leg time; paused holds still', () => {
  const e = flightEnv();
  const f = S.flySanta(e.deps(), ROUTE, () => {});
  e.state.speed = 2;
  f.hop(0, 4);
  run(e, 340);
  assert.deepStrictEqual(JSON.parse(JSON.stringify(e.marker().ll)), ROUTE[1], 'done in 330 ms at 2x');
  e.state.speed = 1;
  f.hop(1, 4);
  run(e, 160);
  const p = e.marker().ll;
  e.state.paused = true;
  run(e, 10000);
  assert.deepStrictEqual(e.marker().ll, p, 'held while paused');
  assert.strictEqual(e.layers.size, 1, 'the watchdog does not land it during a pause');
  e.state.paused = false;
  run(e, 700);
  assert.deepStrictEqual(JSON.parse(JSON.stringify(e.marker().ll)), ROUTE[2]);
});

test('watchdog: a packet animation that never starts, or stalls, lands it', () => {
  const e = flightEnv();
  let landed = 0;
  S.flySanta(e.deps(), ROUTE, () => { landed++; });
  run(e, S.SANTA.stallMs + 50);
  assert.strictEqual(landed, 1, 'never started (animatePath at its cap)');
  assert.strictEqual(e.created.length, 0, 'and nothing was shown');
  const e2 = flightEnv();
  let landed2 = 0;
  const f2 = S.flySanta(e2.deps(), ROUTE, () => { landed2++; });
  f2.hop(0, 4);
  run(e2, S.SANTA.stallMs + 50);
  assert.strictEqual(landed2, 1, 'stalled after hop 0');
  assert.strictEqual(e2.layers.size, 0);
  assert.strictEqual(e2.timers(), 0);
});

test('cancel removes the marker, the frame and the timer at once; onDone runs once', () => {
  const e = flightEnv();
  let landed = 0;
  const f = S.flySanta(e.deps(), ROUTE, () => { landed++; });
  f.hop(0, 4);
  e.tick();
  f.cancel(); f.cancel();
  assert.strictEqual(landed, 1);
  assert.strictEqual(e.layers.size, 0);
  assert.strictEqual(e.pending(), 0);
  assert.strictEqual(e.timers(), 0);
});

section('LiveSeasonal — controller');

const LONG_PATHS = () => [
  { hopPositions: [at(0, 5, 2), at(1, 5, 2.3)] },
  { hopPositions: [at(0, 5, 2), at(1, 5, 4), at(2, 6, 4), at(3, 6, 1)] }, // 2 deg at lat 5 = ~221 km
];

test('nothing flies before start()', () => {
  const e = flightEnv();
  const s = S.createSanta(e.deps());
  const paths = LONG_PATHS();
  assert.strictEqual(s.onPacket(paths), null);
  assert.strictEqual(s.santaFlying(), false);
});

test('a long hop: Santa follows the path that holds it, through the per-hop hook', () => {
  const e = flightEnv();
  const s = S.createSanta(e.deps());
  s.start();
  const paths = LONG_PATHS();
  const r = s.onPacket(paths);
  assert.strictEqual(r.path, 1, 'the path with the long hop');
  assert.strictEqual(typeof r.onHop, 'function');
  assert.strictEqual(s.santaFlying(), true);
  r.onHop(0, 4, paths[1].hopPositions[0]);
  run(e, 700);
  assert.deepStrictEqual(JSON.parse(JSON.stringify(e.marker().ll)), [5, 4], 'along that route');
  const other = LONG_PATHS();
  assert.strictEqual(s.onPacket(other), null, 'one at a time');
});

// countingPaths: LONG_PATHS whose hopPositions count their reads.
function countingPaths(counter) {
  return LONG_PATHS().map((p) => {
    const hp = p.hopPositions;
    return { get hopPositions() { counter.reads++; return hp; } };
  });
}

// #1305 N2: the routes are only searched for a long hop when Santa could fly.
test('ready(): false before start, while a sleigh flies and during the gap; true after it', () => {
  const e = flightEnv();
  const s = S.createSanta(e.deps());
  assert.strictEqual(s.ready(), false, 'not started');
  s.start();
  assert.strictEqual(s.ready(), true, 'started, nothing flown yet');
  flyAndLand(e, s, LONG_PATHS());
  assert.strictEqual(s.ready(), false, 'the gap runs');
  e.tick(600000);
  assert.strictEqual(s.ready(), true, 'the gap is over');
  const r = s.onPacket(LONG_PATHS());
  r.onHop(0, 4);
  assert.strictEqual(s.ready(), false, 'a sleigh is in the air');
  s.stop();
  assert.strictEqual(s.ready(), false, 'stopped');
});

test('a flight that outlasts a short gap (VCR paused): still one at a time, no route read', () => {
  const e = flightEnv();
  const s = S.createSanta(Object.assign(e.deps(), { cfg: S.resolveConfig({ enabled: true, santa: { minGapMinutes: 0.5 } }).santa }));
  s.start();
  s.onPacket(LONG_PATHS()).onHop(0, 4);
  e.state.paused = true;
  run(e, 40000);
  assert.strictEqual(s.santaFlying(), true, 'held in the air past the 30 s gap');
  assert.strictEqual(s.ready(), false);
  const c = { reads: 0 };
  assert.strictEqual(s.onPacket(countingPaths(c)), null, 'one at a time');
  assert.strictEqual(c.reads, 0);
});

test('onPacket reads no route while not started, flying or in the gap', () => {
  const e = flightEnv();
  const s = S.createSanta(e.deps());
  const c = { reads: 0 };
  for (let i = 0; i < 100; i++) assert.strictEqual(s.onPacket(countingPaths(c)), null);
  assert.strictEqual(c.reads, 0, 'not started');
  s.start();
  const r = s.onPacket(countingPaths(c));
  assert.ok(r && c.reads > 0, 'ready: it searched the routes and flies');
  c.reads = 0;
  for (let i = 0; i < 100; i++) assert.strictEqual(s.onPacket(countingPaths(c)), null);
  assert.strictEqual(c.reads, 0, 'flying');
  for (let i = 0; i < 4; i++) { r.onHop(i, 4); run(e, 700); }
  assert.strictEqual(s.santaFlying(), false, 'landed');
  for (let i = 0; i < 100; i++) assert.strictEqual(s.onPacket(countingPaths(c)), null);
  assert.strictEqual(c.reads, 0, 'in the gap');
});

test('short and missing hops fly nothing, and make nothing, however many', () => {
  const e = flightEnv();
  const s = S.createSanta(e.deps());
  s.start();
  const short = [{ hopPositions: [at(0, 5, 2), at(1, 5, 2.5)] }];
  for (let i = 0; i < 500; i++) {
    assert.strictEqual(s.onPacket(short), null);
    assert.strictEqual(s.onPacket([]), null);
    assert.strictEqual(s.onPacket(null), null);
  }
  assert.strictEqual(s.santaFlying(), false);
  assert.strictEqual(e.created.length, 0);
  assert.strictEqual(e.pending(), 0, 'idle: no rAF');
  assert.strictEqual(e.timers(), 0, 'idle: no timer');
});

test('after a flight, the next long hop waits 10 minutes', () => {
  const e = flightEnv();
  const s = S.createSanta(e.deps());
  s.start();
  let paths = LONG_PATHS();
  const r = s.onPacket(paths);
  for (let i = 0; i < 4; i++) { r.onHop(i, 4); run(e, 700); }
  assert.strictEqual(s.santaFlying(), false, 'landed');
  paths = LONG_PATHS();
  assert.strictEqual(s.onPacket(paths), null, 'too soon');
  e.tick(600000);
  paths = LONG_PATHS();
  assert.ok(s.onPacket(paths), '10 min later');
});

test('no flight without a map or while the tab is hidden', () => {
  const e = flightEnv();
  const s = S.createSanta(e.deps());
  s.start();
  e.doc.hidden = true;
  let paths = LONG_PATHS();
  assert.strictEqual(s.onPacket(paths), null);
  e.doc.hidden = false;
  const noMap = S.createSanta(Object.assign(e.deps(), { map: null }));
  noMap.start();
  paths = LONG_PATHS();
  assert.strictEqual(noMap.onPacket(paths), null);
  paths = LONG_PATHS();
  assert.ok(s.onPacket(paths), 'the hidden tab did not use up the gap');
});

test('a packet whose path will not be drawn (animation cap) sends no sleigh', () => {
  const e = flightEnv();
  let room = false;
  const s = S.createSanta(Object.assign(e.deps(), { canAnimate: () => room }));
  s.start();
  let paths = LONG_PATHS();
  assert.strictEqual(s.onPacket(paths), null);
  room = true;
  paths = LONG_PATHS();
  assert.ok(s.onPacket(paths), 'the gap was not used up');
});

test('canAnimate is asked about the path that holds the long hop (#1305 N5)', () => {
  const e = flightEnv();
  const asked = [];
  const s = S.createSanta(Object.assign(e.deps(), { canAnimate: (k) => { asked.push(k); return k < 1; } }));
  s.start();
  assert.strictEqual(s.onPacket(LONG_PATHS()), null, 'path 1 holds it and gets no slot');
  assert.deepStrictEqual(asked, [1]);
  const first = [LONG_PATHS()[1], LONG_PATHS()[0]];
  assert.ok(s.onPacket(first), 'the same hop in path 0 flies');
  assert.deepStrictEqual(asked, [1, 0]);
});

test('a flight that never starts gives its gap back; one that flew does not', () => {
  const e = flightEnv();
  const s = S.createSanta(e.deps());
  s.start();
  let paths = LONG_PATHS();
  assert.ok(s.onPacket(paths));
  run(e, S.SANTA.stallMs + 50); // the packet never reached hop 0
  assert.strictEqual(s.santaFlying(), false);
  paths = LONG_PATHS();
  const r = s.onPacket(paths);
  assert.ok(r, 'refunded: it may fly at once');
  r.onHop(0, 4);
  run(e, S.SANTA.stallMs + 50); // stalls after starting
  paths = LONG_PATHS();
  assert.strictEqual(s.onPacket(paths), null, 'a flight that showed keeps the gap');
});

// A two-entry path whose one hop is km long (on the equator).
const hopPath = (km) => [{ hopPositions: [at(0, 0, 0), at(1, 0, east(km))] }];
// flyAndLand: one flight over paths, flown to the end.
function flyAndLand(e, s, paths) {
  const r = s.onPacket(paths);
  assert.ok(r, 'it flies');
  r.onHop(0, 2); run(e, 700);
  r.onHop(1, 2); run(e, 700);
  assert.strictEqual(s.santaFlying(), false, 'landed');
}

test('a custom threshold is honoured: 40.5 km flies, 39.9 km does not', () => {
  const e = flightEnv();
  const s = S.createSanta(Object.assign(e.deps(), { cfg: S.resolveConfig({ enabled: true, santa: { minHopKm: 40 } }).santa }));
  s.start();
  assert.strictEqual(s.onPacket(hopPath(39.9)), null);
  flyAndLand(e, s, hopPath(40.5));
  const dflt = S.createSanta(e.deps());
  dflt.start();
  assert.strictEqual(dflt.onPacket(hopPath(60)), null, 'the default threshold (100 km) blocks 60 km');
});

test('a custom gap is honoured: 30 s instead of 10 min', () => {
  const e = flightEnv();
  const s = S.createSanta(Object.assign(e.deps(), { cfg: S.resolveConfig({ enabled: true, santa: { minGapMinutes: 0.5 } }).santa }));
  const dflt = S.createSanta(e.deps());
  s.start(); dflt.start();
  const t0 = e.now();
  flyAndLand(e, s, LONG_PATHS());
  flyAndLand(e, dflt, LONG_PATHS());
  e.tick(30000 - (e.now() - t0) - 1);
  assert.strictEqual(s.onPacket(LONG_PATHS()), null, 'just under 30 s');
  e.tick(1);
  const paths = LONG_PATHS();
  assert.ok(s.onPacket(paths), '30 s after the last start');
  const other = LONG_PATHS();
  assert.strictEqual(dflt.onPacket(other), null, 'the default gap still blocks it');
});

test('no cfg (or an incomplete one): the SANTA defaults', () => {
  for (const cfg of [undefined, { enabled: true }, { longHopKm: 0, minGapMs: NaN }, S.resolveConfig(null).santa]) {
    const e = flightEnv();
    const s = S.createSanta(Object.assign(e.deps(), { cfg }));
    s.start();
    assert.strictEqual(s.onPacket(hopPath(99.9)), null, JSON.stringify(cfg) + ': under 100 km');
    const t0 = e.now();
    flyAndLand(e, s, hopPath(100.5));
    e.tick(600000 - (e.now() - t0) - 1);
    assert.strictEqual(s.onPacket(hopPath(150)), null, JSON.stringify(cfg) + ': under 10 min');
    e.tick(1);
    assert.ok(s.onPacket(hopPath(150)), JSON.stringify(cfg) + ': 10 min');
  }
});

test('stop() lands a sleigh in flight and stops packets sending another', () => {
  const e = flightEnv();
  const s = S.createSanta(e.deps());
  s.start();
  let paths = LONG_PATHS();
  s.onPacket(paths).onHop(0, 4);
  assert.strictEqual(e.layers.size, 1);
  s.stop();
  assert.strictEqual(s.santaFlying(), false);
  assert.strictEqual(e.layers.size, 0, 'marker removed');
  assert.strictEqual(e.pending(), 0, 'no rAF left');
  assert.strictEqual(e.timers(), 0, 'no timer left');
  e.tick(3600000);
  paths = LONG_PATHS();
  assert.strictEqual(s.onPacket(paths), null, 'stopped: no flight');
});

// ── Frame bus ─────────────────────────────────────────────────────────────
section('LiveSeasonal — one rAF for Santa and snow');

function realFrames() {
  let id = 0, calls = 0;
  const frames = new Map();
  return {
    raf: (fn) => { calls++; frames.set(++id, fn); return id; },
    caf: (k) => { frames.delete(k); },
    tick: (t) => { const due = [...frames.values()]; frames.clear(); due.forEach((fn) => fn(t)); },
    pending: () => frames.size,
    calls: () => calls,
  };
}

test('createFrameBus: several loops, one real rAF per frame; none while nothing waits', () => {
  const r = realFrames();
  const bus = S.createFrameBus(r.raf, r.caf);
  assert.strictEqual(r.calls(), 0, 'nothing asked yet');
  const seen = [];
  const a = () => { seen.push('a'); bus.raf(a); };
  const b = () => { seen.push('b'); };
  bus.raf(a); bus.raf(b);
  assert.strictEqual(r.calls(), 1, 'two loops, one request');
  r.tick(16);
  assert.deepStrictEqual(seen, ['a', 'b']);
  assert.strictEqual(r.calls(), 2, 'a asked again: one more');
  const k = bus.raf(b);
  bus.caf(k);
  assert.strictEqual(r.pending(), 1, 'a still waits: the real frame stays');
  assert.strictEqual(bus.pending(), 1);
});

test('createFrameBus: cancelling the last waiting callback cancels the real frame', () => {
  const r = realFrames();
  const bus = S.createFrameBus(r.raf, r.caf);
  const k = bus.raf(() => { throw new Error('cancelled'); });
  bus.caf(k);
  assert.strictEqual(r.pending(), 0);
  assert.strictEqual(bus.pending(), 0);
  r.tick(16);
});

// #1305 N7: run() swaps the queue out before it calls anything, so before
// the fix a throw lost every callback after it in that frame for good (the
// snow overlay then waited forever on a frame it never got).
test('createFrameBus: a throwing callback neither drops the others nor stops the loop', () => {
  const r = realFrames();
  const bus = S.createFrameBus(r.raf, r.caf);
  const errors = [];
  const origError = console.error;
  console.error = (...a) => { errors.push(a); };
  try {
    const seen = [];
    const loop = (name) => { const fn = (t) => { seen.push(name + t); bus.raf(fn); }; return fn; };
    bus.raf(loop('a'));
    bus.raf(() => { throw new Error('boom'); });
    bus.raf(loop('b'));
    r.tick(16);
    assert.deepStrictEqual(seen, ['a16', 'b16'], 'the callback after the throwing one still ran');
    assert.strictEqual(errors.length, 1, 'the error is reported once, not swallowed');
    assert.strictEqual(bus.pending(), 2, 'both loops asked for the next frame');
    assert.strictEqual(r.pending(), 1, 'one real frame is pending');
    r.tick(32);
    assert.deepStrictEqual(seen, ['a16', 'b16', 'a32', 'b32'], 'the loop goes on');
  } finally {
    console.error = origError;
  }
});

// ── Snow ──────────────────────────────────────────────────────────────────
section('LiveSeasonal — snow');

const OVERLAY_SRC = fs.readFileSync(path.join(__dirname, 'public/live-overlay.js'), 'utf8');
function loadOverlay() {
  const ctx = { window: {}, console, Math, Number, String, Array, Object };
  vm.createContext(ctx);
  vm.runInContext(OVERLAY_SRC, ctx, { filename: 'public/live-overlay.js' });
  return ctx.window.LiveCanvasOverlay;
}
const OVERLAY = loadOverlay();

function snowEnv(snowCfg, opts) {
  opts = opts || {};
  const r = realFrames();
  const bus = S.createFrameBus(r.raf, r.caf);
  const listeners = { doc: {}, win: {} };
  const on = (bag) => ({
    addEventListener(t, fn) { (bag[t] = bag[t] || new Set()).add(fn); },
    removeEventListener(t, fn) { if (bag[t]) bag[t].delete(fn); },
  });
  const ops = { fill: 0, stroke: 0, arcs: 0, fillStyle: [], strokeStyle: [] };
  const ctx2d = {
    clearRect() {}, beginPath() {}, moveTo() {}, arc() { ops.arcs++; },
    fill() { ops.fill++; ops.fillStyle.push(this.fillStyle); }, stroke() { ops.stroke++; ops.strokeStyle.push(this.strokeStyle); },
  };
  const canvases = [];
  const doc = Object.assign({ hidden: false,
    createElement(t) {
      assert.strictEqual(t, 'canvas');
      const c = { tagName: t, width: 0, height: 0, style: {}, attrs: {}, removed: false,
        setAttribute(k, v) { this.attrs[k] = String(v); },
        getContext() { return ctx2d; },
        remove() { this.removed = true; if (this.parent) this.parent.children = this.parent.children.filter((x) => x !== this); } };
      canvases.push(c);
      return c;
    } }, on(listeners.doc));
  const win = on(listeners.win);
  const container = { clientWidth: 800, clientHeight: 600 };
  const panes = {};
  let offset = { x: 0, y: 0 };
  const map = {
    getContainer: () => container,
    getPane: (n) => panes[n],
    createPane: (n) => { panes[n] = { style: {}, children: [], appendChild(c) { c.parent = this; this.children.push(c); return c; } }; return panes[n]; },
    containerPointToLayerPoint: (p) => ({ x: p[0] - offset.x, y: p[1] - offset.y }),
  };
  const L = { DomUtil: { setPosition(el, p) { el.pos = { x: p.x, y: p.y }; } } };
  const vars = Object.assign({ '--seasonal-snow': 'var-snow', '--seasonal-snow-edge': 'var-edge' }, opts.vars || {});
  let t = 1000;
  const env = {
    r, bus, doc, win, listeners, container, panes, canvases, ops, map,
    cfg: Object.assign({}, S.resolveConfig({ snow: Object.assign({ enabled: true }, snowCfg || {}) }).snow),
    pan(x, y) { offset = { x, y }; },
    tick(dt) { t += dt; r.tick(t); },
    run(ms, dt) { dt = dt || 34; for (let i = 0; i < ms; i += dt) env.tick(dt); },
    fire(bag, type) { for (const fn of [...(listeners[bag][type] || [])]) fn(); },
  };
  env.snow = S.createSnow({ map, L, doc, win, raf: bus.raf, caf: bus.caf, cfg: env.cfg, overlay: OVERLAY,
    readVar: (n) => (n in vars ? vars[n] : '') });
  return env;
}

test('activity: no packet, no flake, no rAF; packets bring flakesPerPacket each', () => {
  const e = snowEnv({ mode: 'activity', flakesPerPacket: 3 });
  e.snow.start();
  assert.strictEqual(e.snow.mode(), 'activity');
  assert.ok(e.snow.canvas(), 'a canvas');
  e.run(5000);
  assert.strictEqual(e.r.calls(), 0, 'no rAF before a packet');
  assert.strictEqual(e.snow.count(), 0);
  e.snow.onPacket(); e.snow.onPacket();
  assert.strictEqual(e.snow.count(), 6, '3 per packet');
  assert.strictEqual(e.r.pending(), 1, 'one frame asked');
});

test('activity: the loop stops when the last flake has fallen; idle means no rAF at all', () => {
  const e = snowEnv({ mode: 'activity' });
  e.snow.start();
  for (let i = 0; i < 20; i++) e.snow.onPacket();
  e.run(2000);
  assert.ok(e.snow.count() > 0 && e.snow.running(), 'falling');
  e.run(60000, 100); // the slowest flake (20 px/s) falls 600 px in 30 s
  assert.strictEqual(e.snow.count(), 0, 'all fallen');
  assert.strictEqual(e.snow.running(), false);
  assert.strictEqual(e.r.pending(), 0, 'no frame waiting');
  const calls = e.r.calls();
  e.run(30000, 100);
  assert.strictEqual(e.r.calls(), calls, 'idle: not one rAF more');
  e.snow.onPacket();
  assert.strictEqual(e.r.pending(), 1, 'a packet wakes it');
});

test('constant: it keeps snowing at baseRate with no packets at all', () => {
  const e = snowEnv({ mode: 'constant', baseRate: 2, flakesPerPacket: 0 });
  e.snow.start();
  assert.strictEqual(e.snow.mode(), 'constant');
  assert.strictEqual(e.r.pending(), 1, 'it runs from the start');
  e.run(10000);
  const n10 = e.snow.count();
  assert.ok(n10 >= 17 && n10 <= 21, '2 a second for 10 s: ' + n10);
  e.run(120000, 100);
  assert.ok(e.snow.running() && e.snow.count() > 0, 'still snowing after 2 minutes');
  e.snow.onPacket();
  assert.ok(e.snow.count() > 0);
});

test('constant: packets add flakesPerPacket on top of the steady snow', () => {
  const e = snowEnv({ mode: 'constant', baseRate: 1, flakesPerPacket: 5 });
  e.snow.start();
  const before = e.snow.count();
  e.snow.onPacket();
  assert.strictEqual(e.snow.count(), before + 5);
});

test('constant with baseRate 0 is activity: it idles with no packets', () => {
  const e = snowEnv({ mode: 'constant', baseRate: 0 });
  e.snow.start();
  assert.strictEqual(e.snow.mode(), 'activity');
  e.run(5000);
  assert.strictEqual(e.r.calls(), 0);
});

test('the cap holds at a 1000-packet burst, in both modes', () => {
  for (const mode of ['activity', 'constant']) {
    const e = snowEnv({ mode, flakesPerPacket: 10, baseRate: 10, maxFlakes: 150 });
    e.snow.start();
    for (let i = 0; i < 1000; i++) e.snow.onPacket();
    assert.strictEqual(e.snow.count(), 150, mode + ': at the cap');
    for (let k = 0; k < 200; k++) {
      for (let i = 0; i < 5; i++) e.snow.onPacket();
      e.tick(34);
      assert.ok(e.snow.count() <= 150, mode + ': over the cap: ' + e.snow.count());
    }
  }
  const big = snowEnv({ flakesPerPacket: 10, maxFlakes: 400 });
  big.snow.start();
  for (let i = 0; i < 1000; i++) big.snow.onPacket();
  assert.strictEqual(big.snow.count(), 400);
});

test('flakesPerPacket 0: packets bring no snow and no rAF', () => {
  const e = snowEnv({ flakesPerPacket: 0 });
  e.snow.start();
  for (let i = 0; i < 100; i++) e.snow.onPacket();
  assert.strictEqual(e.snow.count(), 0);
  assert.strictEqual(e.r.calls(), 0);
});

test('its own pane under tooltips (650) and popups (700), never interactive; the canvas is in it', () => {
  const e = snowEnv({});
  e.snow.start();
  const pane = e.panes.seasonalSnow;
  assert.ok(pane, 'a seasonalSnow pane');
  assert.ok(Number(pane.style.zIndex) < 650 && Number(pane.style.zIndex) > 600, 'above markers, under tooltips: ' + pane.style.zIndex);
  assert.ok(Number(pane.style.zIndex) < 640, 'under the sleigh');
  assert.strictEqual(pane.style.pointerEvents, 'none');
  const c = e.snow.canvas();
  assert.strictEqual(pane.children[0], c, 'the canvas is in the pane');
  assert.ok(/pointer-events:none/.test(c.style.cssText));
  assert.strictEqual(c.attrs['aria-hidden'], 'true');
  assert.strictEqual(c.width, 800); assert.strictEqual(c.height, 600);
});

test('the canvas stays on the map container when the map pans', () => {
  const e = snowEnv({});
  e.snow.start();
  e.pan(120, -40);
  e.snow.onPacket();
  e.tick(34);
  assert.deepStrictEqual(e.snow.canvas().pos, { x: -120, y: 40 });
});

test('resize: the canvas follows the map container', () => {
  const e = snowEnv({});
  e.snow.start();
  e.container.clientWidth = 375; e.container.clientHeight = 560;
  e.fire('win', 'resize');
  assert.strictEqual(e.snow.canvas().width, 375);
  e.container.clientWidth = 500; // a panel resize: no window event
  e.snow.onPacket(); e.tick(34);
  assert.strictEqual(e.snow.canvas().width, 500);
  assert.strictEqual(e.snow.canvas().height, 560);
});

test('a hidden tab: no frame, and packets add nothing', () => {
  const e = snowEnv({ mode: 'constant' });
  e.snow.start();
  e.run(1000);
  e.doc.hidden = true; e.fire('doc', 'visibilitychange');
  assert.strictEqual(e.r.pending(), 0, 'paused');
  const n = e.snow.count();
  e.snow.onPacket();
  assert.strictEqual(e.snow.count(), n, 'dropped, not queued');
  e.doc.hidden = false; e.fire('doc', 'visibilitychange');
  assert.strictEqual(e.r.pending(), 1, 'resumed');
});

test('colours from --seasonal-snow / --seasonal-snow-edge; one fill and one stroke per frame', () => {
  const e = snowEnv({});
  e.snow.start();
  for (let i = 0; i < 10; i++) e.snow.onPacket();
  e.tick(34);
  assert.strictEqual(e.ops.fill, 1); assert.strictEqual(e.ops.stroke, 1);
  assert.strictEqual(e.ops.fillStyle[0], 'var-snow');
  assert.strictEqual(e.ops.strokeStyle[0], 'var-edge');
  const bare = snowEnv({}, { vars: { '--seasonal-snow': '', '--seasonal-snow-edge': '' } });
  bare.snow.start(); bare.snow.onPacket(); bare.tick(34);
  assert.strictEqual(bare.ops.fill, 0, 'no variable, nothing painted (no colour of its own)');
});

test('stop: canvas, frame and listeners gone; packets after stop add nothing', () => {
  const e = snowEnv({ mode: 'constant' });
  e.snow.start();
  e.run(1000);
  const c = e.snow.canvas();
  e.snow.stop();
  assert.ok(c.removed, 'canvas removed');
  assert.strictEqual(e.panes.seasonalSnow.children.length, 0);
  assert.strictEqual(e.r.pending(), 0, 'no frame');
  for (const bag of ['doc', 'win']) for (const k of Object.keys(e.listeners[bag])) assert.strictEqual(e.listeners[bag][k].size, 0, bag + ' ' + k);
  e.snow.onPacket();
  assert.strictEqual(e.snow.count(), 0);
  assert.strictEqual(e.snow.canvas(), null);
  e.snow.start();
  assert.ok(e.snow.canvas(), 'it can start again');
  e.snow.stop();
});

test('Santa and snow share one rAF per frame', () => {
  const e = snowEnv({ mode: 'constant' });
  const f = flightEnv();
  const santa = S.createSanta(Object.assign(f.deps(), { raf: e.bus.raf, caf: e.bus.caf }));
  e.snow.start(); santa.start();
  const paths = LONG_PATHS();
  santa.onPacket(paths).onHop(0, 4);
  assert.ok(e.bus.pending() >= 2, 'both wait for a frame');
  assert.strictEqual(e.r.pending(), 1, 'one real rAF');
  const before = e.r.calls();
  for (let i = 0; i < 10; i++) e.tick(16);
  assert.strictEqual(e.r.calls() - before, 10, 'one real rAF per frame for both');
  santa.stop(); e.snow.stop();
  assert.strictEqual(e.r.pending(), 0);
});

console.log('\n' + passed + ' passed, ' + failed + ' failed');
if (failed) process.exit(1);
