/* test-live-seasonal.js
 * Live seasonal overlay (Santa): unit tests for the real
 * public/live-seasonal.js: activation (live.seasonal.enabled only, off by
 * default; the old from/to keys ignored), the configurable Santa frequency
 * (minHopKm / minGapMinutes, SANTA's values as the fallback), the viewer
 * toggle and reduced motion, the long-hop trigger (threshold edges, short, unresolved, ghost,
 * uncertain and non-adjacent hops), the rate limit, and the flight that
 * follows the packet's route leg by leg in step with animatePath's per-hop
 * calls (speed, pause, stall watchdog, facing, own pane under the popups,
 * idle while it waits, removed on landing or stop). Loaded in a vm sandbox
 * with a fake DOM, a fake Leaflet map, a fake rAF, timers and clock. No
 * browser. The shared canvas overlay (Matrix Rain) is test-live-overlay.js.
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

section('LiveSeasonal — what is left');

test('no snow, no canvas, no date window, no hex colours in the module', () => {
  for (const k of ['SNOW', 'createSnow', 'flakeCap', 'burstSize', 'createRateMeter', 'touchOnly', 'DEFAULTS',
    'inWindow', 'screenCrossing', 'planFlight', 'flightMs', 'santaRoute', 'longestRoute']) {
    assert.strictEqual(S[k], undefined, k + ' still exported');
  }
  assert.ok(!/snow|❄|LiveCanvasOverlay|getContext|<canvas|createElement\(['"]canvas/i.test(SRC), 'no snow or canvas left');
  assert.ok(!/\bfrom:\s*'\d\d-\d\d'|getMonth|getDate\(/.test(SRC), 'no date logic');
  assert.ok(!/#[0-9a-fA-F]{3,8}\b/.test(SRC), 'colours come from the --seasonal-* CSS variables only');
  assert.strictEqual(S.STORAGE_KEY, 'live-seasonal-off', 'the toggle keeps its localStorage key');
});

// ── Activation ────────────────────────────────────────────────────────────
section('LiveSeasonal — activation');

test('off by default: no config, an empty block, or anything but true', () => {
  for (const raw of [null, undefined, {}, { enabled: false }, { enabled: 'true' }, { enabled: 1 }, 'on', []]) {
    assert.strictEqual(S.resolveConfig(raw).enabled, false, JSON.stringify(raw));
  }
  assert.strictEqual(S.resolveConfig({ enabled: true }).enabled, true);
});

test('the old from/to keys are ignored, whatever their value', () => {
  assert.deepStrictEqual(JSON.parse(JSON.stringify(S.resolveConfig({ enabled: true, from: '12-01', to: '01-06' }))),
    { enabled: true, longHopKm: 100, minGapMs: 600000 });
  assert.strictEqual(S.resolveConfig({ from: '01-01', to: '12-31' }).enabled, false);
  const d = S.decide({ cfg: S.resolveConfig({ enabled: true, from: '01-01', to: '01-02' }), userOff: false, reducedMotion: false });
  assert.strictEqual(d.animate, true, 'no date window decides anything');
});

test('frequency: the served minHopKm and minGapMinutes (fractions too) are used', () => {
  const c = S.resolveConfig({ enabled: true, minGapMinutes: 0.5, minHopKm: 40 });
  assert.deepStrictEqual(JSON.parse(JSON.stringify(c)), { enabled: true, longHopKm: 40, minGapMs: 30000 });
  assert.strictEqual(S.resolveConfig({ enabled: true, minGapMinutes: 2.25 }).minGapMs, 135000);
});

test('frequency: a missing or unusable value falls back to SANTA', () => {
  for (const raw of [null, undefined, {}, { enabled: true }, 'on', [],
    { minGapMinutes: '5', minHopKm: '40' }, { minGapMinutes: null, minHopKm: null },
    { minGapMinutes: 0, minHopKm: -1 }, { minGapMinutes: NaN, minHopKm: Infinity }]) {
    const c = S.resolveConfig(raw);
    assert.strictEqual(c.longHopKm, S.SANTA.longHopKm, JSON.stringify(raw));
    assert.strictEqual(c.minGapMs, S.SANTA.minGapMs, JSON.stringify(raw));
  }
  // One value missing: only that one falls back.
  assert.deepStrictEqual(JSON.parse(JSON.stringify(S.resolveConfig({ minHopKm: 250 }))), { enabled: false, longHopKm: 250, minGapMs: 600000 });
  assert.deepStrictEqual(JSON.parse(JSON.stringify(S.resolveConfig({ minGapMinutes: 15 }))), { enabled: false, longHopKm: 100, minGapMs: 900000 });
});

test('operator off: nothing shows and nothing flies', () => {
  const d = S.decide({ cfg: S.resolveConfig({ enabled: false }), userOff: false, reducedMotion: false });
  assert.deepStrictEqual(JSON.parse(JSON.stringify(d)), { visible: false, animate: false, reduced: false });
  assert.strictEqual(S.decide({}).visible, false, 'no config at all');
});

test('operator on: the toggle shows and Santa may fly', () => {
  const d = S.decide({ cfg: S.resolveConfig({ enabled: true }), userOff: false, reducedMotion: false });
  assert.deepStrictEqual(JSON.parse(JSON.stringify(d)), { visible: true, animate: true, reduced: false });
});

test('the viewer toggle off: the toggle shows, no sleigh', () => {
  const d = S.decide({ cfg: S.resolveConfig({ enabled: true }), userOff: true, reducedMotion: false });
  assert.strictEqual(d.visible, true); assert.strictEqual(d.animate, false); assert.strictEqual(d.reduced, false);
});

test('reduced motion: the toggle shows as disabled (reduced), no sleigh, whatever the saved choice', () => {
  for (const userOff of [false, true]) {
    const d = S.decide({ cfg: S.resolveConfig({ enabled: true }), userOff, reducedMotion: true });
    assert.deepStrictEqual(JSON.parse(JSON.stringify(d)), { visible: true, animate: false, reduced: true });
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
  assert.strictEqual(S.SANTA.legMs, 660, 'live.js renderAnimations: progress += dt / 660');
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
  const s = S.create(e.deps());
  const paths = LONG_PATHS();
  assert.strictEqual(s.onPacket(S.longestHop(paths), paths), null);
  assert.strictEqual(s.santaFlying(), false);
});

test('a long hop: Santa follows the path that holds it, through the per-hop hook', () => {
  const e = flightEnv();
  const s = S.create(e.deps());
  s.start();
  const paths = LONG_PATHS();
  const r = s.onPacket(S.longestHop(paths), paths);
  assert.strictEqual(r.path, 1, 'the path with the long hop');
  assert.strictEqual(typeof r.onHop, 'function');
  assert.strictEqual(s.santaFlying(), true);
  r.onHop(0, 4, paths[1].hopPositions[0]);
  run(e, 700);
  assert.deepStrictEqual(JSON.parse(JSON.stringify(e.marker().ll)), [5, 4], 'along that route');
  const other = LONG_PATHS();
  assert.strictEqual(s.onPacket(S.longestHop(other), other), null, 'one at a time');
});

test('short and missing hops fly nothing, and make nothing, however many', () => {
  const e = flightEnv();
  const s = S.create(e.deps());
  s.start();
  const short = [{ hopPositions: [at(0, 5, 2), at(1, 5, 2.5)] }];
  for (let i = 0; i < 500; i++) {
    assert.strictEqual(s.onPacket(S.longestHop(short), short), null);
    assert.strictEqual(s.onPacket(null, []), null);
  }
  assert.strictEqual(s.santaFlying(), false);
  assert.strictEqual(e.created.length, 0);
  assert.strictEqual(e.pending(), 0, 'idle: no rAF');
  assert.strictEqual(e.timers(), 0, 'idle: no timer');
});

test('after a flight, the next long hop waits 10 minutes', () => {
  const e = flightEnv();
  const s = S.create(e.deps());
  s.start();
  let paths = LONG_PATHS();
  const r = s.onPacket(S.longestHop(paths), paths);
  for (let i = 0; i < 4; i++) { r.onHop(i, 4); run(e, 700); }
  assert.strictEqual(s.santaFlying(), false, 'landed');
  paths = LONG_PATHS();
  assert.strictEqual(s.onPacket(S.longestHop(paths), paths), null, 'too soon');
  e.tick(600000);
  paths = LONG_PATHS();
  assert.ok(s.onPacket(S.longestHop(paths), paths), '10 min later');
});

test('no flight without a map or while the tab is hidden', () => {
  const e = flightEnv();
  const s = S.create(e.deps());
  s.start();
  e.doc.hidden = true;
  let paths = LONG_PATHS();
  assert.strictEqual(s.onPacket(S.longestHop(paths), paths), null);
  e.doc.hidden = false;
  const noMap = S.create(Object.assign(e.deps(), { map: null }));
  noMap.start();
  paths = LONG_PATHS();
  assert.strictEqual(noMap.onPacket(S.longestHop(paths), paths), null);
  paths = LONG_PATHS();
  assert.ok(s.onPacket(S.longestHop(paths), paths), 'the hidden tab did not use up the gap');
});

test('a packet whose path will not be drawn (animation cap) sends no sleigh', () => {
  const e = flightEnv();
  let room = false;
  const s = S.create(Object.assign(e.deps(), { canAnimate: () => room }));
  s.start();
  let paths = LONG_PATHS();
  assert.strictEqual(s.onPacket(S.longestHop(paths), paths), null);
  room = true;
  paths = LONG_PATHS();
  assert.ok(s.onPacket(S.longestHop(paths), paths), 'the gap was not used up');
});

test('a flight that never starts gives its gap back; one that flew does not', () => {
  const e = flightEnv();
  const s = S.create(e.deps());
  s.start();
  let paths = LONG_PATHS();
  assert.ok(s.onPacket(S.longestHop(paths), paths));
  run(e, S.SANTA.stallMs + 50); // the packet never reached hop 0
  assert.strictEqual(s.santaFlying(), false);
  paths = LONG_PATHS();
  const r = s.onPacket(S.longestHop(paths), paths);
  assert.ok(r, 'refunded: it may fly at once');
  r.onHop(0, 4);
  run(e, S.SANTA.stallMs + 50); // stalls after starting
  paths = LONG_PATHS();
  assert.strictEqual(s.onPacket(S.longestHop(paths), paths), null, 'a flight that showed keeps the gap');
});

// A two-entry path whose one hop is km long (on the equator).
const hopPath = (km) => [{ hopPositions: [at(0, 0, 0), at(1, 0, east(km))] }];
// flyAndLand: one flight over paths, flown to the end.
function flyAndLand(e, s, paths) {
  const r = s.onPacket(S.longestHop(paths), paths);
  assert.ok(r, 'it flies');
  r.onHop(0, 2); run(e, 700);
  r.onHop(1, 2); run(e, 700);
  assert.strictEqual(s.santaFlying(), false, 'landed');
}

test('a custom threshold is honoured: 40.5 km flies, 39.9 km does not', () => {
  const e = flightEnv();
  const s = S.create(Object.assign(e.deps(), { cfg: S.resolveConfig({ enabled: true, minHopKm: 40 }) }));
  s.start();
  assert.strictEqual(s.onPacket(S.longestHop(hopPath(39.9)), hopPath(39.9)), null);
  flyAndLand(e, s, hopPath(40.5));
  const dflt = S.create(e.deps());
  dflt.start();
  assert.strictEqual(dflt.onPacket(S.longestHop(hopPath(60)), hopPath(60)), null, 'the default threshold (100 km) blocks 60 km');
});

test('a custom gap is honoured: 30 s instead of 10 min', () => {
  const e = flightEnv();
  const s = S.create(Object.assign(e.deps(), { cfg: S.resolveConfig({ enabled: true, minGapMinutes: 0.5 }) }));
  const dflt = S.create(e.deps());
  s.start(); dflt.start();
  const t0 = e.now();
  flyAndLand(e, s, LONG_PATHS());
  flyAndLand(e, dflt, LONG_PATHS());
  e.tick(30000 - (e.now() - t0) - 1);
  assert.strictEqual(s.onPacket(S.longestHop(LONG_PATHS()), LONG_PATHS()), null, 'just under 30 s');
  e.tick(1);
  const paths = LONG_PATHS();
  assert.ok(s.onPacket(S.longestHop(paths), paths), '30 s after the last start');
  const other = LONG_PATHS();
  assert.strictEqual(dflt.onPacket(S.longestHop(other), other), null, 'the default gap still blocks it');
});

test('no cfg (or an incomplete one): the SANTA defaults', () => {
  for (const cfg of [undefined, { enabled: true }, { longHopKm: 0, minGapMs: NaN }]) {
    const e = flightEnv();
    const s = S.create(Object.assign(e.deps(), { cfg }));
    s.start();
    assert.strictEqual(s.onPacket(S.longestHop(hopPath(99.9)), hopPath(99.9)), null, JSON.stringify(cfg) + ': under 100 km');
    const t0 = e.now();
    flyAndLand(e, s, hopPath(100.5));
    e.tick(600000 - (e.now() - t0) - 1);
    assert.strictEqual(s.onPacket(S.longestHop(hopPath(150)), hopPath(150)), null, JSON.stringify(cfg) + ': under 10 min');
    e.tick(1);
    assert.ok(s.onPacket(S.longestHop(hopPath(150)), hopPath(150)), JSON.stringify(cfg) + ': 10 min');
  }
});

test('stop() lands a sleigh in flight and stops packets sending another', () => {
  const e = flightEnv();
  const s = S.create(e.deps());
  s.start();
  let paths = LONG_PATHS();
  s.onPacket(S.longestHop(paths), paths).onHop(0, 4);
  assert.strictEqual(e.layers.size, 1);
  s.stop();
  assert.strictEqual(s.santaFlying(), false);
  assert.strictEqual(e.layers.size, 0, 'marker removed');
  assert.strictEqual(e.pending(), 0, 'no rAF left');
  assert.strictEqual(e.timers(), 0, 'no timer left');
  e.tick(3600000);
  paths = LONG_PATHS();
  assert.strictEqual(s.onPacket(S.longestHop(paths), paths), null, 'stopped: no flight');
});

console.log('\n' + passed + ' passed, ' + failed + ' failed');
if (failed) process.exit(1);
