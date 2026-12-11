/* test-live-overlay.js
 * Unit tests for the real public/live-overlay.js, the capped canvas overlay
 * behind Live's Matrix Rain: the particle cap, the rAF loop that idles when
 * nothing is due, the pause while the tab is hidden, the frame floor and the
 * cleanup on stop. Loaded in a vm sandbox with a fake DOM, a fake rAF and a
 * fake clock. No browser.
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
  const f = 'public/live-overlay.js';
  vm.runInContext(fs.readFileSync(path.join(__dirname, f), 'utf8'), ctx, { filename: f });
  return ctx.window.LiveCanvasOverlay;
}
const O = load();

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

test('a function cap is re-read on every add', () => {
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

test('isDue keeps the loop alive without particles', () => {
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

console.log('\n' + passed + ' passed, ' + failed + ' failed');
if (failed) process.exit(1);
