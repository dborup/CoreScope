/* test-live-seasonal.js
 * Live seasonal overlay: unit tests for the real public/live-overlay.js
 * (the shared canvas overlay that Matrix Rain and the snow both use) and
 * public/live-seasonal.js (date window, kill switch, reduced motion, snow
 * caps, burst size against packet rate, the Santa trigger and its rate
 * limit). Loaded in a vm sandbox with a fake DOM, a fake rAF and a fake
 * clock. No browser.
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

function load() {
  const ctx = { window: {}, console, Date, Math, Number, String, JSON, Array, Object, Set, Map, isFinite, isNaN };
  vm.createContext(ctx);
  for (const f of ['public/live-overlay.js', 'public/live-seasonal.js']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, f), 'utf8'), ctx, { filename: f });
  }
  return { O: ctx.window.LiveCanvasOverlay, S: ctx.window.LiveSeasonal };
}
const { O, S } = load();

// ── Fake DOM, rAF and clock ───────────────────────────────────────────────
function listeners() {
  const map = {};
  return {
    map,
    addEventListener(t, fn) { (map[t] = map[t] || []).push(fn); },
    removeEventListener(t, fn) { map[t] = (map[t] || []).filter((f) => f !== fn); },
    fire(t) { (map[t] || []).slice().forEach((fn) => fn({})); },
    count(t) { return (map[t] || []).length; },
  };
}
function fakeCtx() {
  const calls = { fill: 0, stroke: 0, clear: 0, arc: 0, text: 0 };
  return {
    calls, font: '', fillStyle: '', strokeStyle: '', shadowColor: '', shadowBlur: 0, lineWidth: 1, globalAlpha: 1,
    clearRect() { calls.clear++; }, beginPath() {}, moveTo() {}, arc() { calls.arc++; },
    fill() { calls.fill++; }, stroke() { calls.stroke++; }, fillText() { calls.text++; },
  };
}
function env(width, height) {
  const doc = Object.assign(listeners(), { hidden: false });
  const win = listeners();
  let now = 1000, seq = 0;
  const frames = new Map();
  const canvases = [];
  doc.createElement = (tag) => {
    assert.strictEqual(tag, 'canvas');
    const c = { tagName: 'CANVAS', id: '', style: {}, width: 0, height: 0, parentNode: null, ctx: fakeCtx(),
      getContext() { return this.ctx; }, remove() { if (this.parentNode) this.parentNode.children.splice(this.parentNode.children.indexOf(this), 1); this.parentNode = null; } };
    canvases.push(c);
    return c;
  };
  const container = { clientWidth: width || 1280, clientHeight: height || 800, children: [],
    appendChild(c) { c.parentNode = this; this.children.push(c); return c; } };
  const raf = (fn) => { const id = ++seq; frames.set(id, fn); return id; };
  const caf = (id) => { frames.delete(id); };
  return {
    doc, win, container, canvases, raf, caf,
    now: () => now,
    pendingFrames: () => frames.size,
    // tick runs one animation frame dt ms later (what the browser would do).
    tick(dt) {
      now += (dt == null ? 16 : dt);
      const due = [...frames.entries()];
      frames.clear();
      for (const [, fn] of due) fn(now);
    },
    advance(ms) { now += ms; },
  };
}
function overlay(e, extra) {
  return O.create(Object.assign({
    container: e.container, doc: e.doc, win: e.win, raf: e.raf, caf: e.caf, id: 'testOverlay', zIndex: 5,
    maxParticles: 10,
    draw(ctx, W, H, now, list) { for (const p of list) if (now >= p.until) p.dead = true; },
  }, extra || {}));
}

// ── Shared canvas overlay ─────────────────────────────────────────────────
section('LiveCanvasOverlay — lifecycle');

test('start makes one canvas at the container size with pointer-events none', () => {
  const e = env(900, 500);
  const ov = overlay(e);
  ov.start(); ov.start();
  assert.strictEqual(e.container.children.length, 1);
  const c = e.container.children[0];
  assert.strictEqual(c.id, 'testOverlay');
  assert.strictEqual(c.width, 900); assert.strictEqual(c.height, 500);
  assert.ok(/pointer-events:\s*none/.test(c.style.cssText));
  assert.ok(/z-index:\s*5/.test(c.style.cssText));
});

test('the particle cap holds: extra adds are refused', () => {
  const e = env();
  const ov = overlay(e, { maxParticles: 10 });
  ov.start();
  let ok = 0;
  for (let i = 0; i < 500; i++) if (ov.add({ until: Infinity })) ok++;
  assert.strictEqual(ok, 10);
  assert.strictEqual(ov.count(), 10);
});

test('a function cap is re-read on every add (resize to a phone lowers it)', () => {
  const e = env();
  let cap = 8;
  const ov = overlay(e, { maxParticles: () => cap });
  ov.start();
  for (let i = 0; i < 20; i++) ov.add({ until: Infinity });
  assert.strictEqual(ov.count(), 8);
  cap = 3;
  assert.strictEqual(ov.add({ until: Infinity }), false);
});

test('the rAF loop stops when no particle is left and nothing is due', () => {
  const e = env();
  const ov = overlay(e);
  ov.start();
  assert.strictEqual(ov.running(), false, 'idle overlay schedules no frame');
  assert.strictEqual(e.pendingFrames(), 0);
  ov.add({ until: e.now() + 50 });
  assert.strictEqual(ov.running(), true);
  e.tick(16); e.tick(16);
  assert.strictEqual(ov.running(), true);
  e.tick(40);
  assert.strictEqual(ov.count(), 0);
  assert.strictEqual(ov.running(), false);
  assert.strictEqual(e.pendingFrames(), 0);
});

test('isDue keeps the loop alive without particles (base snowfall)', () => {
  const e = env();
  let due = true;
  const ov = overlay(e, { isDue: () => due });
  ov.start();
  assert.strictEqual(ov.running(), true);
  e.tick(); e.tick();
  assert.strictEqual(ov.running(), true);
  due = false; e.tick();
  assert.strictEqual(ov.running(), false);
});

test('document.hidden: the loop pauses and adds are dropped, not queued', () => {
  const e = env();
  const ov = overlay(e);
  ov.start();
  ov.add({ until: Infinity });
  assert.strictEqual(ov.running(), true);
  e.doc.hidden = true; e.doc.fire('visibilitychange');
  assert.strictEqual(ov.running(), false);
  assert.strictEqual(e.pendingFrames(), 0);
  assert.strictEqual(ov.add({ until: Infinity }), false);
  assert.strictEqual(ov.count(), 1);
  e.doc.hidden = false; e.doc.fire('visibilitychange');
  assert.strictEqual(ov.running(), true);
});

test('a frame that fires while hidden schedules no further frame', () => {
  const e = env();
  const ov = overlay(e, { isDue: () => true });
  ov.start();
  e.doc.hidden = true; // no visibilitychange yet
  e.tick();
  assert.strictEqual(e.pendingFrames(), 0);
});

test('minFrameMs skips draws but keeps the loop', () => {
  const e = env();
  let draws = 0;
  const ov = overlay(e, { isDue: () => true, minFrameMs: 33, draw() { draws++; } });
  ov.start();
  for (let i = 0; i < 60; i++) e.tick(16.7); // ~1 s at 60 Hz
  assert.ok(draws >= 25 && draws <= 31, 'about 30 draws a second, got ' + draws);
});

test('resize follows the container; stop removes canvas, listeners and rAF', () => {
  const e = env(800, 600);
  const ov = overlay(e, { isDue: () => true });
  ov.start();
  assert.strictEqual(e.win.count('resize'), 1);
  assert.strictEqual(e.doc.count('visibilitychange'), 1);
  e.container.clientWidth = 400; e.container.clientHeight = 300;
  e.win.fire('resize');
  assert.strictEqual(ov.canvas().width, 400);
  ov.stop();
  assert.strictEqual(e.container.children.length, 0);
  assert.strictEqual(e.win.count('resize'), 0);
  assert.strictEqual(e.doc.count('visibilitychange'), 0);
  assert.strictEqual(e.pendingFrames(), 0);
  assert.strictEqual(ov.canvas(), null);
  assert.strictEqual(ov.add({ until: Infinity }), false, 'no add after stop');
  ov.stop(); // idempotent
});

// ── Date window and activation ────────────────────────────────────────────
section('LiveSeasonal — date window');

const DEF = S.resolveConfig(null);
const d = (y, m, day, h) => new Date(y, m - 1, day, h || 12, 0, 0);

test('defaults: enabled, 12-01 to 01-06', () => {
  assert.strictEqual(DEF.enabled, true);
  assert.strictEqual(DEF.from, '12-01');
  assert.strictEqual(DEF.to, '01-06');
});

test('the default window wraps the year, both ends inclusive (local date)', () => {
  const inside = [d(2026, 12, 1, 0), d(2026, 12, 24), d(2026, 12, 31, 23), d(2027, 1, 1, 0), d(2027, 1, 6, 23)];
  const outside = [d(2026, 11, 30, 23), d(2027, 1, 7, 0), d(2026, 7, 1), d(2026, 3, 15)];
  for (const t of inside) assert.ok(S.inWindow(t, '12-01', '01-06'), 'inside ' + t);
  for (const t of outside) assert.ok(!S.inWindow(t, '12-01', '01-06'), 'outside ' + t);
});

test('a window that does not wrap', () => {
  assert.ok(S.inWindow(d(2026, 3, 1), '03-01', '03-31'));
  assert.ok(S.inWindow(d(2026, 3, 31), '03-01', '03-31'));
  assert.ok(!S.inWindow(d(2026, 4, 1), '03-01', '03-31'));
  assert.ok(!S.inWindow(d(2026, 2, 28), '03-01', '03-31'));
  assert.ok(S.inWindow(d(2026, 6, 1), '06-01', '06-01'), 'a one-day window');
});

test('Feb 29 boundaries do not crash; invalid strings fall back to the defaults', () => {
  assert.ok(S.inWindow(d(2028, 2, 29), '02-29', '03-01'));
  const c = S.resolveConfig({ enabled: true, from: '13-01', to: 'Jan 6' });
  assert.strictEqual(c.from, '12-01'); assert.strictEqual(c.to, '01-06');
  assert.strictEqual(S.resolveConfig({ from: '02-30' }).from, '12-01');
  assert.strictEqual(S.resolveConfig({ from: '11-15', to: '01-02' }).from, '11-15');
});

section('LiveSeasonal — activation, kill switch, reduced motion');

test('inside the window: the toggle shows and snow animates', () => {
  const r = S.decide({ cfg: DEF, date: d(2026, 12, 11), userOff: false, reducedMotion: false });
  assert.deepStrictEqual(JSON.parse(JSON.stringify(r)), { visible: true, animate: true });
});

test('outside the window: nothing (no toggle, no snow)', () => {
  const r = S.decide({ cfg: DEF, date: d(2026, 11, 11), userOff: false, reducedMotion: false });
  assert.strictEqual(r.visible, false); assert.strictEqual(r.animate, false);
});

test('kill switch: enabled:false hides everything even inside the window', () => {
  const cfg = S.resolveConfig({ enabled: false, from: '12-01', to: '01-06' });
  assert.strictEqual(cfg.enabled, false);
  const r = S.decide({ cfg, date: d(2026, 12, 24), userOff: false, reducedMotion: false });
  assert.strictEqual(r.visible, false); assert.strictEqual(r.animate, false);
});

test('only a boolean false is the kill switch', () => {
  assert.strictEqual(S.resolveConfig({ enabled: 'false' }).enabled, true);
  assert.strictEqual(S.resolveConfig({ enabled: 0 }).enabled, true);
});

test('the viewer toggle off: the toggle shows, no snow', () => {
  const r = S.decide({ cfg: DEF, date: d(2026, 12, 24), userOff: true, reducedMotion: false });
  assert.strictEqual(r.visible, true); assert.strictEqual(r.animate, false);
});

test('reduced motion: the toggle shows, no falling snow', () => {
  const r = S.decide({ cfg: DEF, date: d(2026, 12, 24), userOff: false, reducedMotion: true });
  assert.strictEqual(r.visible, true); assert.strictEqual(r.animate, false);
});

test('prefersReducedMotion reads the media query; no matchMedia means no', () => {
  const win = { matchMedia: (q) => ({ matches: q === '(prefers-reduced-motion: reduce)' }) };
  assert.strictEqual(S.prefersReducedMotion(win), true);
  assert.strictEqual(S.prefersReducedMotion({ matchMedia: () => ({ matches: false }) }), false);
  assert.strictEqual(S.prefersReducedMotion({}), false);
});

// ── Caps, rate and burst size ─────────────────────────────────────────────
section('LiveSeasonal — caps and bursts');

test('flake cap: 300 on desktop, 120 on narrow or touch-only screens', () => {
  assert.strictEqual(S.flakeCap(1280, false), 300);
  assert.strictEqual(S.flakeCap(375, false), 120);
  assert.strictEqual(S.flakeCap(640, false), 120);
  assert.strictEqual(S.flakeCap(1024, true), 120);
});

test('rate meter: steady traffic converges on its rate and decays when quiet', () => {
  const m = S.createRateMeter(5000);
  let t = 0, r = 0;
  for (let i = 0; i < 200; i++) { t += 100; r = m.hit(t); } // 10 pkt/s for 20 s
  assert.ok(r > 8.5 && r < 11.5, '10 pkt/s measured ' + r);
  assert.ok(m.rate(t + 20000) < 0.2, 'quiet for 20 s decays');
  const slow = S.createRateMeter(5000);
  t = 0; for (let i = 0; i < 30; i++) { t += 2000; r = slow.hit(t); } // 0.5 pkt/s
  assert.ok(r > 0.3 && r < 0.8, '0.5 pkt/s measured ' + r);
});

test('burst size: a few flakes per packet, fewer per packet when busy', () => {
  assert.strictEqual(S.burstSize(0), 4);
  assert.strictEqual(S.burstSize(0.5), 4);
  assert.ok(S.burstSize(20) >= 1);
  for (let r = 0; r < 30; r += 0.25) assert.ok(S.burstSize(r + 0.25) <= S.burstSize(r), 'non-increasing at ' + r);
});

test('heavier traffic still gives heavier snow (flakes per second rises)', () => {
  let prev = 0;
  for (const r of [0.5, 1, 2, 4, 8, 16, 32]) {
    const perSec = r * S.burstSize(r);
    assert.ok(perSec >= prev, r + ' pkt/s gives ' + perSec + ' flakes/s, below ' + prev);
    prev = perSec;
  }
  assert.ok(20 * S.burstSize(20) > 4 * 0.5 * S.burstSize(0.5));
});

test('snow controller: injected packets raise the count, never past the cap', () => {
  const e = env(1280, 800);
  const snow = S.createSnow({ container: e.container, doc: e.doc, win: e.win, raf: e.raf, caf: e.caf,
    now: e.now, readVar: () => '#ffffff', coarse: false, overlay: O });
  snow.start();
  e.tick(); // first frame: base snowfall
  const base = snow.count();
  for (let i = 0; i < 10; i++) { e.advance(500); snow.onPacket(); }
  assert.ok(snow.count() > base + 10, 'packets added flakes: ' + base + ' -> ' + snow.count());
  for (let i = 0; i < 3000; i++) { e.advance(10); snow.onPacket(); if (i % 5 === 0) e.tick(16); }
  assert.ok(snow.count() <= 300, 'cap holds: ' + snow.count());
  assert.ok(snow.count() >= 250, 'heavy traffic fills toward the cap: ' + snow.count());
  snow.stop();
  assert.strictEqual(e.pendingFrames(), 0);
  assert.strictEqual(e.win.count('resize'), 0);
});

test('snow controller on a phone: cap 120', () => {
  const e = env(375, 560);
  const snow = S.createSnow({ container: e.container, doc: e.doc, win: e.win, raf: e.raf, caf: e.caf,
    now: e.now, readVar: () => '#ffffff', coarse: true, overlay: O });
  snow.start();
  for (let i = 0; i < 2000; i++) { e.advance(10); snow.onPacket(); }
  assert.ok(snow.count() <= 120 && snow.count() >= 100, 'phone cap: ' + snow.count());
  snow.stop();
});

test('snow draws all flakes in one fill per frame and reads the CSS variable', () => {
  const e = env(800, 600);
  const asked = [];
  const snow = S.createSnow({ container: e.container, doc: e.doc, win: e.win, raf: e.raf, caf: e.caf,
    now: e.now, readVar: (n) => { asked.push(n); return n === '--seasonal-snow' ? '#abcdef' : ''; }, coarse: false, overlay: O });
  snow.start();
  for (let i = 0; i < 20; i++) snow.onPacket();
  const ctx = e.canvases[0].ctx;
  e.tick(40);
  assert.strictEqual(ctx.calls.fill, 1);
  assert.strictEqual(ctx.fillStyle, '#abcdef');
  assert.ok(asked.includes('--seasonal-snow'));
  snow.stop();
});

test('snow flakes leave the bottom and are freed', () => {
  const e = env(400, 200);
  const snow = S.createSnow({ container: e.container, doc: e.doc, win: e.win, raf: e.raf, caf: e.caf,
    now: e.now, readVar: () => '#fff', coarse: false, overlay: O, baseRate: 0 });
  snow.start();
  for (let i = 0; i < 10; i++) snow.onPacket();
  const n = snow.count();
  assert.ok(n > 0);
  for (let i = 0; i < 600; i++) e.tick(33); // 20 s
  assert.strictEqual(snow.count(), 0);
  assert.strictEqual(e.pendingFrames(), 0, 'without base snowfall the loop stops');
  snow.stop();
});

// ── Santa trigger and rate limit ──────────────────────────────────────────
section('LiveSeasonal — Santa trigger');

test('every 50th packet with a route flies (not before)', () => {
  const g = S.createSantaGate();
  let t = 0;
  for (let i = 1; i < 50; i++) assert.strictEqual(g.offer(t += 1000, 2, true), false, 'packet ' + i);
  assert.strictEqual(g.offer(t += 1000, 2, true), true, 'packet 50');
});

test('a long route (>= 8 hops) flies at once', () => {
  assert.strictEqual(S.SANTA.minHops, 8);
  const g = S.createSantaGate();
  assert.strictEqual(g.offer(1000, 7, true), false);
  assert.strictEqual(g.offer(2000, 8, true), true);
});

test('no route to fly (fewer than 2 positions): wait for the next one', () => {
  const g = S.createSantaGate();
  let t = 0;
  for (let i = 0; i < 60; i++) assert.strictEqual(g.offer(t += 100, 12, false), false);
  assert.strictEqual(g.offer(t += 100, 1, true), true, 'count already past 50');
});

test('one Santa at a time and at least 30 s between flights', () => {
  const g = S.createSantaGate();
  assert.strictEqual(g.offer(0, 10, true), true);
  assert.strictEqual(g.offer(40000, 10, true), false, 'still flying');
  g.land(41000);
  assert.strictEqual(g.offer(41001, 10, true), true, '41 s after the last start');
  g.land(45000);
  assert.strictEqual(g.offer(60000, 10, true), false, '19 s after the last start');
  assert.strictEqual(g.offer(71000, 10, true), false, '29.999 s after');
  assert.strictEqual(g.offer(71001, 10, true), true, '30 s after');
});

function flightsIn(minutes, pktPerSec, longShare) {
  const g = S.createSantaGate();
  let flights = 0, landAt = null, k = 0;
  const step = 1000 / pktPerSec;
  for (let t = 0; t < minutes * 60000; t += step) {
    if (landAt != null && t >= landAt) { g.land(t); landAt = null; }
    k++;
    const hops = longShare && (k % Math.round(1 / longShare) === 0) ? 10 : 2;
    if (g.offer(t, hops, true)) { flights++; landAt = t + 8000; }
  }
  return flights;
}

test('busier traffic flies more often, never past 2 a minute', () => {
  const quiet = flightsIn(10, 0.5, 0);  // every 50th: one per 100 s
  const busy = flightsIn(10, 5, 0);     // every 50th = 10 s, capped at 30 s
  const flood = flightsIn(10, 30, 0.2);
  assert.ok(quiet >= 5 && quiet <= 7, 'quiet ' + quiet);
  assert.ok(busy > quiet, 'busy ' + busy + ' > quiet ' + quiet);
  assert.ok(busy <= 20 && flood <= 20, 'cap 30 s: busy ' + busy + ', flood ' + flood);
});

test('longestRoute picks the path with the most positions', () => {
  const r = S.longestRoute([{ hopPositions: [1, 2] }, { hopPositions: [1, 2, 3, 4] }, { hopPositions: [1, 2, 3] }]);
  assert.strictEqual(r.length, 4);
  assert.strictEqual(S.longestRoute([]), null);
});

test('santaRoute interpolates along the hops with constant speed', () => {
  const pts = [[55, 9], [55, 10], [56, 10]];
  const route = S.santaRoute(pts);
  assert.strictEqual(JSON.stringify(route.at(0)), '[55,9]');
  assert.strictEqual(JSON.stringify(route.at(1)), '[56,10]');
  const mid = route.at(0.5);
  assert.ok(Math.abs(mid[0] - 55) < 1e-9 && Math.abs(mid[1] - 10) < 1e-9, 'half way is the corner: ' + mid);
  assert.ok(route.duration >= S.SANTA.minFlightMs && route.duration <= S.SANTA.maxFlightMs);
  assert.strictEqual(route.headingEast(0.25), true);
});

console.log('\n' + passed + ' passed, ' + failed + ' failed');
if (failed) process.exit(1);
