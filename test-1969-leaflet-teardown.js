/* test-1969-leaflet-teardown.js
 * Unit tests for the real public/leaflet-teardown.js against the real
 * vendored Leaflet 1.9.4 canvas renderer (#1969): a redraw frame Leaflet
 * queued for a canvas renderer never runs after the renderer was removed,
 * and removeMap() ends a running zoom animation before map.remove().
 * Loaded in a vm sandbox with a fake DOM and a fake requestAnimationFrame.
 * No browser (the browser side is test-883-live-teardown-e2e.js, step 2).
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

// ── Sandbox: just enough DOM for Leaflet to load, and a fake rAF ─────────
function el() {
  const e = { style: {}, classList: { add() {}, remove() {} }, setAttribute() {},
    appendChild(c) { c.parentNode = e; return c; }, removeChild(c) { c.parentNode = null; return c; },
    addEventListener() {}, removeEventListener() {}, getContext() { return {}; } };
  return e;
}
function sandbox(withFix) {
  const frames = new Map();
  let next = 0;
  const win = {
    console, navigator: { userAgent: 'node', platform: '' }, devicePixelRatio: 1,
    document: { documentElement: el(), createElement: el, createElementNS: () => Object.assign(el(), { createSVGRect() {} }),
      addEventListener() {}, removeEventListener() {} },
    addEventListener() {}, removeEventListener() {},
    requestAnimationFrame(fn) { frames.set(++next, fn); return next; },
    cancelAnimationFrame(id) { frames.delete(id); },
  };
  win.window = win;
  const ctx = vm.createContext(win);
  for (const f of ['public/vendor/leaflet/1.9.4/leaflet.js'].concat(withFix ? ['public/leaflet-teardown.js'] : [])) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, f), 'utf8'), ctx, { filename: f });
  }
  // Runs the frames queued so far (a frame queued by one of them waits for
  // the next call, as in a browser). Returns the errors they threw.
  function flush() {
    const due = Array.from(frames.entries());
    frames.clear();
    const errors = [];
    for (const [, fn] of due) { try { fn(Date.now()); } catch (e) { errors.push(String(e.message)); } }
    return errors;
  }
  return { L: ctx.L, win: ctx, frames, flush };
}

// A canvas renderer as Leaflet has it on a loaded map: _map, a 2D context
// that counts full and partial clears, and its <canvas> in a pane.
function renderer(L) {
  const r = L.canvas();
  const clears = [];
  r._ctx = {
    save() {}, restore() {}, beginPath() {}, rect() {}, clip() {}, setTransform() {},
    clearRect(x, y, w, h) { clears.push([x, y, w, h]); },
  };
  const pane = el();
  r._container = pane.appendChild(Object.assign(el(), { width: 300, height: 200 }));
  r._map = {};
  r._layers = {};
  return { r, clears };
}
// A path with pixel bounds, as _requestRedraw() reads them.
function path_(L) { return { _pxBounds: L.bounds([10, 10], [40, 40]), options: { weight: 2 } }; }

// Removes the renderer the way map.remove() does: Renderer.onRemove ends
// in _destroyContainer(), then Map.removeLayer() clears _map.
function removeRenderer(r) { r._destroyContainer(); r._map = null; }

section('the fault on Leaflet 1.9.4 as vendored (no fix loaded)');
test('control: without the fix, a sync redraw with a frame queued orphans that frame, which runs after removal', () => {
  const { L, flush } = sandbox(false);
  const { r } = renderer(L);
  const p = path_(L);
  r._requestRedraw(p);   // frame 1 queued
  r._updatePaths();      // moveend: a sync full redraw sets _redrawRequest = null, frame 1 still queued
  r._requestRedraw(p);   // frame 2 queued; Leaflet only knows this id now
  removeRenderer(r);     // cancels frame 2 only
  const errors = flush();
  assert.deepStrictEqual(errors, ["Cannot read properties of undefined (reading 'clearRect')"],
    'this control proves the sandbox reproduces the CI error: ' + JSON.stringify(errors));
});

section('keepCanvasFrame(): one queued frame per renderer, cancelled by the removal');
test('a frame orphaned by a sync redraw (moveend) no longer runs after the renderer was removed', () => {
  const { L, frames, flush } = sandbox(true);
  const { r } = renderer(L);
  const p = path_(L);
  r._requestRedraw(p);
  r._updatePaths();
  r._requestRedraw(p);
  removeRenderer(r);
  assert.strictEqual(frames.size, 0, 'frames left queued after removal: ' + frames.size);
  assert.deepStrictEqual(flush(), []);
});
test('also when the removal itself queues one (map.remove() takes paths off before the renderer)', () => {
  const { L, frames, flush } = sandbox(true);
  const { r } = renderer(L);
  const p = path_(L);
  r._requestRedraw(p);
  r._updatePaths();      // e.g. the pan that map.remove() stops ends in a moveend
  r._layers = {};
  r._requestRedraw(p);   // _removePath() of a path removed before the renderer
  removeRenderer(r);
  assert.strictEqual(frames.size, 0);
  assert.deepStrictEqual(flush(), []);
});
test('the sync redraw still draws, once; the cancelled frame would only have drawn it again', () => {
  const { L, frames, flush } = sandbox(true);
  const { r, clears } = renderer(L);
  r._requestRedraw(path_(L));
  r._updatePaths();
  assert.deepStrictEqual(clears, [[0, 0, 300, 200]], 'one full clear by the sync redraw');
  assert.strictEqual(frames.size, 0, 'the queued frame was cancelled');
  assert.strictEqual(r._redrawRequest, null);
  assert.deepStrictEqual(flush(), []);
  assert.strictEqual(clears.length, 1, 'nothing drawn twice');
});
test('a queued frame still redraws the requested area; the next request queues a new frame', () => {
  const { L, frames, flush } = sandbox(true);
  const { r, clears } = renderer(L);
  r._requestRedraw(path_(L));
  assert.strictEqual(frames.size, 1);
  assert.deepStrictEqual(flush(), []);
  assert.deepStrictEqual(clears, [[7, 7, 36, 36]], 'partial clear of the path bounds plus weight + 1');
  assert.strictEqual(r._redrawRequest, null);
  r._requestRedraw(path_(L));
  assert.strictEqual(frames.size, 1, 'a later request queues again');
  assert.deepStrictEqual(flush(), []);
  assert.strictEqual(clears.length, 2);
});
test('requests while a frame is queued share it (Leaflet batches them)', () => {
  const { L, frames } = sandbox(true);
  const { r } = renderer(L);
  r._requestRedraw(path_(L));
  r._requestRedraw(path_(L));
  assert.strictEqual(frames.size, 1);
});
test('installs once: loading the file twice or calling it again wraps _redraw once', () => {
  const { L, win } = sandbox(true);
  const once = L.Canvas.prototype._redraw;
  win.LeafletTeardown.keepCanvasFrame(L);
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'public/leaflet-teardown.js'), 'utf8'), win);
  assert.strictEqual(L.Canvas.prototype._redraw, once);
});
test('no Leaflet (or no canvas renderer): nothing to install, no throw', () => {
  const { win } = sandbox(true);
  win.LeafletTeardown.keepCanvasFrame(undefined);
  win.LeafletTeardown.keepCanvasFrame({});
});

section('removeMap(): a running zoom animation ends while the map is whole');
function fakeMap(animating) {
  const calls = [];
  return { calls, _animatingZoom: animating,
    _onZoomTransitionEnd() { calls.push('zoomEnd'); this._animatingZoom = false; },
    remove() { calls.push('remove'); } };
}
test('during a zoom animation: the zoom ends first, then the map is removed', () => {
  const { win } = sandbox(true);
  const m = fakeMap(true);
  win.LeafletTeardown.removeMap(m);
  assert.deepStrictEqual(m.calls, ['zoomEnd', 'remove']);
});
test('no zoom running: only the removal', () => {
  const { win } = sandbox(true);
  const m = fakeMap(false);
  win.LeafletTeardown.removeMap(m);
  assert.deepStrictEqual(m.calls, ['remove']);
});
test('no map: no throw', () => {
  const { win } = sandbox(true);
  win.LeafletTeardown.removeMap(null);
});

console.log('\n' + passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
