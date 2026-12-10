/* #1243 N2 — the Observers table waits for /api/config/client (#1183 M4),
 * but not forever. MeshConfigReady never rejects, yet its fetch has no
 * deadline; loadObservers waits through roles.js's meshConfigReadyWithin,
 * so a hanging config paints with the built-ins after the limit and
 * rescores once the config lands, unless the page was left first.
 *
 * The real roles.js and observers.js run in a vm sandbox (the #1563 test's
 * pattern, with a seam that exposes loadObservers); /api/config/client and
 * the limit's timer are held by the test. observer-score.js is the real
 * module; only ObserverScore.computeAll is a spy that records the client
 * config it scored with.
 *
 * Run: node test-issue-1243-observers-config-wait.js
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

let passed = 0, failed = 0;
const queue = [];
function test(name, fn) { queue.push([name, fn]); }

const OPERATOR = {
  weights: { reporting: 40, position: 10, packets: 20, clock: 20, neighbors: 10 },
  packetGapMinutes: 90, neighborsStaleHours: 36, offlineCap: 10,
};
const tick = () => new Promise((r) => setImmediate(r));

function sandbox() {
  let answerConfig;
  const longTimers = [];
  const scored = [];
  const ctx = {
    window: { addEventListener: () => {}, dispatchEvent: () => {} },
    document: {
      readyState: 'complete',
      createElement: () => ({ id: '', textContent: '', innerHTML: '', style: {}, setAttribute() {}, appendChild() {} }),
      head: { appendChild: () => {} },
      // No #obsContent: render() returns at once, so a row helper this
      // sandbox lacks cannot throw into loadObservers' catch. The spy on
      // computeAll is what the test reads.
      getElementById: () => null,
      addEventListener: () => {},
      querySelectorAll: () => [],
      querySelector: () => null,
    },
    console,
    Date, Math, Array, Object, Number, String, Boolean, RegExp, JSON,
    Promise, Map, Set, Symbol, Error, URL, URLSearchParams,
    // The limit's timer (>= 1 s) is held until the test fires it; short
    // timers (render's frames) run for real.
    setTimeout: (fn, ms) => {
      if (ms >= 1000) { longTimers.push({ fn, ms }); return -longTimers.length; }
      return setTimeout(fn, ms);
    },
    clearTimeout: (id) => { if (id < 0) longTimers[-id - 1].fn = null; else clearTimeout(id); },
    setInterval, clearInterval,
    performance: { now: () => Date.now() },
    // roles.js's /api/config/client, answered by answerConfig(cfg).
    fetch: () => new Promise((resolve) => {
      answerConfig = (cfg) => resolve({ json: () => Promise.resolve(cfg) });
    }),
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    location: { hash: '#/observers', search: '' },
    history: { pushState: () => {}, replaceState: () => {} },
    navigator: { userAgent: 'node' },
    requestAnimationFrame: (cb) => setTimeout(cb, 0),
  };
  ctx.window.location = ctx.location;
  ctx.window.localStorage = ctx.localStorage;
  vm.createContext(ctx);
  const run = (file, src) => {
    vm.runInContext(src || fs.readFileSync(path.join(__dirname, 'public', file), 'utf8'), ctx);
    for (const k of Object.keys(ctx.window)) ctx[k] = ctx.window[k];
  };
  run('roles.js');
  let page = null;
  Object.assign(ctx, {
    RegionFilter: { init: () => {}, onChange: () => () => {}, offChange: () => {}, getSelected: () => null },
    registerPage: (_name, p) => { page = p; },
    debouncedOnWS: () => () => {},
    offWS: () => {},
    CLIENT_TTL: { observers: 120000 },
    makeColumnsResizable: () => {},
    TableResponsive: { register: () => {} },
    SlideOver: null,
    renderSkewBadge: () => '',
    api: (url) => Promise.resolve(url === '/observers'
      ? { observers: [{ id: 'OBS1', name: 'One', last_seen: new Date().toISOString() }] }
      : (url.indexOf('clock-skew') >= 0 ? [] : {})),
  });
  // The real observer-score.js (loadObservers also calls its
  // loadCalibrations since #1183 M3); only computeAll is swapped for the spy.
  run('observer-score.js');
  ctx.window.ObserverScore = Object.assign({}, ctx.window.ObserverScore, {
    computeAll: (list) => { scored.push(ctx.window.OBSERVER_SCORE_CONFIG); return new Map(); },
  });
  const src = fs.readFileSync(path.join(__dirname, 'public', 'observers.js'), 'utf8');
  const lastClose = src.lastIndexOf('})();');
  run(null, src.slice(0, lastClose) + '\n  window.__test_loadObservers = loadObservers;\n})();\n');
  return {
    ctx, scored, longTimers,
    load: () => ctx.window.__test_loadObservers(),
    page: () => page,
    answerConfig: (cfg) => answerConfig(cfg),
    fireLimit: () => { const t = longTimers.find((x) => x.fn); assert.ok(t, 'no pending limit timer'); const fn = t.fn; t.fn = null; fn(); },
  };
}

test('roles.js and observers.js load; the list waits through meshConfigReadyWithin', () => {
  const s = sandbox();
  assert.strictEqual(typeof s.ctx.window.meshConfigReadyWithin, 'function');
  assert.ok(s.page(), 'observers page registered');
});

test('a hanging client config: the list paints after the limit with the built-ins, not never', async () => {
  const s = sandbox();
  let done = false;
  const p = s.load().then(() => { done = true; });
  await tick(); await tick();
  assert.strictEqual(done, false, 'painted before the config or the limit');
  assert.deepStrictEqual(s.scored, [], 'scored before the config or the limit');
  assert.ok(s.longTimers.some((t) => t.fn && t.ms === 8000), 'the limit is 8 s: ' + JSON.stringify(s.longTimers.map((t) => t.ms)));
  s.fireLimit();
  await p;
  assert.deepStrictEqual(s.scored, [undefined], 'scored once, with no client config (the built-ins)');
});

test('the config that lands after the limit rescores the painted list with it', async () => {
  const s = sandbox();
  const p = s.load();
  await tick();
  s.fireLimit();
  await p;
  s.answerConfig({ observerScore: OPERATOR, observerScoreSet: true });
  await tick(); await tick();
  assert.strictEqual(s.scored.length, 2, 'rescored once: ' + JSON.stringify(s.scored));
  assert.deepStrictEqual(JSON.parse(JSON.stringify(s.scored[1])), OPERATOR);
});

test('a config in time: one score, with it, and no limit left pending', async () => {
  const s = sandbox();
  const p = s.load();
  await tick();
  s.answerConfig({ observerScore: OPERATOR, observerScoreSet: true });
  await p;
  await tick();
  assert.strictEqual(s.scored.length, 1);
  assert.deepStrictEqual(JSON.parse(JSON.stringify(s.scored[0])), OPERATOR);
  assert.ok(!s.longTimers.some((t) => t.fn), 'the limit timer was not cleared');
});

test('left the page (destroy) before the late config: no rescore', async () => {
  const s = sandbox();
  const p = s.load();
  await tick();
  s.fireLimit();
  await p;
  s.page().destroy();
  s.answerConfig({ observerScore: OPERATOR, observerScoreSet: true });
  await tick(); await tick();
  assert.strictEqual(s.scored.length, 1, 'rescored a left page');
});

test('a newer load before the late config: only the newer one scores with it', async () => {
  const s = sandbox();
  const p1 = s.load();
  await tick();
  s.fireLimit();
  await p1;
  const p2 = s.load();
  await tick();
  s.answerConfig({ observerScore: OPERATOR, observerScoreSet: true });
  await p2;
  await tick(); await tick();
  // First load (built-ins), the newer load (with the config); the first
  // load's late rescore is dropped.
  assert.strictEqual(s.scored.length, 2, JSON.stringify(s.scored));
  assert.strictEqual(s.scored[0], undefined);
  assert.deepStrictEqual(JSON.parse(JSON.stringify(s.scored[1])), OPERATOR);
});

(async () => {
  console.log('\n=== #1243 N2: the Observers table does not wait forever for the client config ===');
  for (const [name, fn] of queue) {
    try { await fn(); passed++; console.log('  ✓ ' + name); }
    catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.stack || e)); }
  }
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  if (failed) process.exit(1);
})();
