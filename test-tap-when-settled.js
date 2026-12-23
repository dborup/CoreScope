#!/usr/bin/env node
/* Guard for tests/e2e-tap.js, the phone suites' real-tap helper (#789 M2b,
 * M3; review PR#893 N4 and the CI failure on it).
 *
 * The helper is run here against a fake page and locator. Its in-page
 * functions (the centring, the hit test at the control's middle) run
 * against a fake element and document, so what is checked is what the
 * browser runs:
 *   - a null box, a box that cannot be read and a detached control are
 *     "not settled yet", not a failure (N4: `box null` failed at once);
 *   - the control is centred, so one that sits in the viewport under the
 *     bottom nav is tapped once centred (CI: `.ac-copy never settled under
 *     a tap`, when a top banner pushed the claim card down and
 *     scrollIntoViewIfNeeded left the button under the nav);
 *   - the tap waits until the box holds still and is the hit element;
 *   - a control that settles too short or wider than the viewport still
 *     fails with its box, and a covered one fails at the bound, naming what
 *     covers it. Nothing is tapped in those cases;
 *   - a tap at (nearly) the point of the page's previous tap waits out the
 *     double-tap window, so Chromium does not read the pair as a double tap
 *     and drop the text typed next (review PR#908 F1); a tap elsewhere, or
 *     on another page, does not wait;
 *   - the box is read once the page has had a frame after the centring,
 *     so a scroll the page undoes at once (Leaflet's map container, #1450)
 *     does not move where the finger goes, and a page that never runs a
 *     frame fails at the bound instead of hanging;
 *   - a control that is still :active (scaled by `.btn:active` after the
 *     previous tap on it) is not settled: the helper waits until it is
 *     released and measures it at rest (review PR#1062 F1: Leave, then
 *     Confirm leave, read 42.68 px for a 44 px button).
 *   - waitForArrivalScroll's in-page wait, on a virtual clock: it ends no
 *     sooner than minMs, only after quietMs without a scroll event, and
 *     not while a smooth scroll that started at the check fires its first
 *     event a frame later; a page that never stops scrolling fails at
 *     timeoutMs; a page timer due before minMs (the node page's 300 ms
 *     deep-link scroll) has run before the wait ends, even when every
 *     timer runs late; the scroll listener is removed afterwards (CI flake
 *     in test-1018-advert-auto-approve-e2e.js at 375x560).
 *   - tapRow, the one row tap of the layer-list suites (#1472, #1483): a
 *     touch view goes through tapWhenSettled, a desktop view clicks 40 px
 *     into the row with the mouse; the #845 and #873 suites' own tap(),
 *     taken from their source and run here: a row still gliding from the
 *     last swipe is tapped once it holds still, where it rests, and a
 *     32 px row (the coarse-pointer minimum) is tapped, not rejected (CI
 *     flake #1472: the box was read while the list still moved, and the
 *     row next to it got selected); the #839 suite's layer-row taps go
 *     through tapRow too, and none of the three reads the box itself.
 *
 * Run: node test-tap-when-settled.js
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { tapWhenSettled, tapRow, doubleTapWait, DOUBLE_TAP_MS, DOUBLE_TAP_SLOP_PX, waitForArrivalScroll, settleScroll, ARRIVAL_DEFAULTS } = require('./tests/e2e-tap');

const NAV = { tagName: 'BUTTON', id: '', className: 'bottom-nav-tab active' };

// fakePage scripts the control: reads[i] is what the i-th read sees, the
// last one repeating. A read is { box, covered, pressed } or
// { throws: true }; a pressed control matches :active. A
// covered control has NAV at its middle. centredAfter (optional) is the
// read from which on the control is only uncovered once it was centred.
function fakePage(reads, opts) {
  opts = opts || {};
  const rec = { taps: [], at: [], centred: [], reads: 0 };
  // undoScroll (px, optional): the centring scrolls the control's box up
  // by that much, and the page scrolls back in its next frame, before that
  // frame's animation frame callbacks (Leaflet's _onScroll on the map
  // container, #1450). Without it a frame changes nothing.
  // noFrames: the page never runs an animation frame (a paused page clock).
  let scrolled = false;
  global.requestAnimationFrame = (cb) => { if (!opts.noFrames) setTimeout(() => { scrolled = false; cb(); }, 0); };
  const el = {
    tagName: 'BUTTON', id: '', className: 'btn ac-copy',
    scrollIntoView(o) { rec.centred.push(o); if (opts.undoScroll) scrolled = true; },
    contains(t) { return t === el; },
    matches(q) { return q === ':active' && !!cur().pressed; },
  };
  const cur = () => reads[Math.min(rec.reads, reads.length - 1)];
  global.document = {
    elementFromPoint() {
      const r = cur();
      const centred = rec.centred.some(o => o && o.block === 'center');
      if (r.covered && !(opts.centring && centred)) return NAV;
      return el;
    },
  };
  const loc = {
    first() { return loc; },
    async evaluate(fn, arg) {
      if (cur().throws) { rec.reads++; throw new Error('element is not attached to the DOM'); }
      return fn(el, arg);
    },
    async boundingBox() {
      const r = cur();
      rec.reads++;
      if (r.throws) throw new Error('element is not attached to the DOM');
      if (scrolled && r.box) return Object.assign({}, r.box, { y: r.box.y - opts.undoScroll });
      return r.box;
    },
  };
  const page = {
    viewportSize() { return { width: 375, height: 560 }; },
    locator() { return loc; },
    touchscreen: { async tap(x, y) { rec.taps.push([x, y]); rec.at.push(Date.now()); } },
  };
  return { page, rec };
}

const BOX = { x: 282, y: 448, width: 60, height: 48 };
const FAST = { intervalMs: 1, timeoutMs: 300 };
let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log('  ✓ ' + name);
}

(async () => {
  console.log('\n=== tests/e2e-tap.js ===\n');

  await test('a null box and a detached control are retried, then tapped in the middle', async () => {
    const { page, rec } = fakePage([{ box: null }, { throws: true }, { box: null }, { box: BOX }]);
    const b = await tapWhenSettled(page, '.ac-copy', FAST);
    assert.deepStrictEqual(b, BOX);
    assert.deepStrictEqual(rec.taps, [[312, 472]]);
  });

  await test('the control is centred, not scrolled only "if needed"', async () => {
    const { page, rec } = fakePage([{ box: BOX }]);
    await tapWhenSettled(page, '.ac-copy', FAST);
    assert.ok(rec.centred.length > 0 && rec.centred.every(o => o.block === 'center'), JSON.stringify(rec.centred));
  });

  await test('a control in the viewport but under the bottom nav is tapped once centred (CI .ac-copy)', async () => {
    const under = { x: 282, y: 482, width: 60, height: 48 };
    const { page, rec } = fakePage([{ box: under, covered: true }], { centring: true });
    await tapWhenSettled(page, '.ac-copy', FAST);
    assert.strictEqual(rec.taps.length, 1);
  });

  await test('a centring scroll that the page undoes in its next frame is not where the finger goes (#1450)', async () => {
    // The Map at 375x560: scrollIntoView scrolled the overflow:hidden map
    // container by 74 px and Leaflet put it back a frame later; every read
    // right after the centring saw the marker 74 px up, and the tap landed
    // on the bare map above it.
    const { page, rec } = fakePage([{ box: BOX }], { undoScroll: 74 });
    const b = await tapWhenSettled(page, '.leaflet-marker-icon', FAST);
    assert.deepStrictEqual(b, BOX);
    assert.deepStrictEqual(rec.taps, [[312, 472]]);
  });

  await test('a page that never runs an animation frame fails at the bound, with no tap (#1450 review)', async () => {
    // Playwright's evaluate timeout does not cover the in-page promise.
    const { page, rec } = fakePage([{ box: BOX }], { noFrames: true });
    const t0 = Date.now();
    let err = null, guard;
    await Promise.race([
      // A bound past two probes (1 s each): a probe that went on without
      // its frame would have read the box twice and tapped by then.
      tapWhenSettled(page, '.ac-copy', { intervalMs: 1, timeoutMs: 2500 }).catch((e) => { err = e; }),
      new Promise((r) => { guard = setTimeout(r, 6000); }),
    ]);
    clearTimeout(guard);
    assert.ok(err && /never settled under a tap within 2500 ms/.test(err.message), 'no failure after ' + (Date.now() - t0) + ' ms: ' + err);
    assert.strictEqual(rec.taps.length, 0);
  });

  await test('no tap while the box still moves', async () => {
    const moving = [0, 1, 2, 3].map(i => ({ box: { x: 282, y: 448 + 10 * i, width: 60, height: 48 } }));
    const { page, rec } = fakePage(moving.concat([{ box: BOX }]));
    await tapWhenSettled(page, '.ac-copy', FAST);
    assert.ok(rec.reads >= 6, 'tapped after ' + rec.reads + ' reads');
    assert.deepStrictEqual(rec.taps, [[312, 472]]);
  });

  await test('a covered control fails at the bound, naming what covers it, with no tap', async () => {
    const { page, rec } = fakePage([{ box: BOX, covered: true }]);
    await assert.rejects(tapWhenSettled(page, '.ac-copy', FAST), /\.ac-copy never settled under a tap within 300 ms; last read: .*button\.bottom-nav-tab\.active/);
    assert.strictEqual(rec.taps.length, 0);
  });

  await test('a control that never gets a box fails at the bound', async () => {
    const { page, rec } = fakePage([{ box: null }]);
    await assert.rejects(tapWhenSettled(page, '.ac-copy', FAST), /never settled under a tap within 300 ms/);
    assert.strictEqual(rec.taps.length, 0);
  });

  await test('a settled control under 44 px (or the given height) fails with its box', async () => {
    let f = fakePage([{ box: { x: 10, y: 100, width: 60, height: 40 } }]);
    await assert.rejects(tapWhenSettled(f.page, '.ac-copy', FAST), /\.ac-copy box \{"x":10,"y":100,"width":60,"height":40\}/);
    assert.strictEqual(f.rec.taps.length, 0);
    f = fakePage([{ box: { x: 10, y: 100, width: 60, height: 44 } }]);
    await assert.rejects(tapWhenSettled(f.page, 'label', Object.assign({ minHeight: 48 }, FAST)), /at least 48 px/);
    f = fakePage([{ box: { x: 10, y: 100, width: 60, height: 30 } }]);
    await tapWhenSettled(f.page, 'tr', Object.assign({ minHeight: 30 }, FAST));
    assert.strictEqual(f.rec.taps.length, 1);
  });

  await test('a settled control wider than the viewport, or off its left edge, fails', async () => {
    let f = fakePage([{ box: { x: 0, y: 100, width: 376, height: 48 } }]);
    await assert.rejects(tapWhenSettled(f.page, '.ac-copy', FAST), /375 px viewport/);
    f = fakePage([{ box: { x: -1, y: 100, width: 60, height: 48 } }]);
    await assert.rejects(tapWhenSettled(f.page, '.ac-copy', FAST), /375 px viewport/);
    assert.strictEqual(f.rec.taps.length, 0);
  });

  await test('doubleTapWait: only a nearby tap inside the window waits, for the rest of it', async () => {
    const prev = { x: 100, y: 200, t: 1000 };
    assert.strictEqual(doubleTapWait(null, 100, 200, 1000), 0);
    assert.strictEqual(doubleTapWait(prev, 100, 200, 1000), DOUBLE_TAP_MS);
    assert.strictEqual(doubleTapWait(prev, 100 + DOUBLE_TAP_SLOP_PX, 200, 1100), DOUBLE_TAP_MS - 100);
    assert.strictEqual(doubleTapWait(prev, 100 + DOUBLE_TAP_SLOP_PX + 1, 200, 1000), 0);
    assert.strictEqual(doubleTapWait(prev, 100, 200, 1000 + DOUBLE_TAP_MS), 0);
    // The measured window is ~30 px and ~300 ms: the bounds keep a margin.
    assert.ok(DOUBLE_TAP_SLOP_PX >= 40 && DOUBLE_TAP_MS >= 400);
  });

  await test('two taps at the same point are spaced past the double-tap window (F1)', async () => {
    const { page, rec } = fakePage([{ box: BOX }]);
    await tapWhenSettled(page, '#acHeight', FAST);
    await tapWhenSettled(page, '#acGain', Object.assign({}, FAST, { timeoutMs: 2000 }));
    assert.strictEqual(rec.taps.length, 2);
    assert.ok(rec.at[1] - rec.at[0] >= DOUBLE_TAP_MS, 'second tap after ' + (rec.at[1] - rec.at[0]) + ' ms');
  });

  await test('a tap far from the previous one, or on another page, does not wait', async () => {
    const FAR = { x: 10, y: 100, width: 60, height: 48 };
    // Two reads settle the first tap on BOX; every later read is FAR.
    const f = fakePage([{ box: BOX }, { box: BOX }, { box: FAR }]);
    await tapWhenSettled(f.page, '.a', FAST);
    await tapWhenSettled(f.page, '.b', FAST);
    assert.deepStrictEqual(f.rec.taps, [[312, 472], [40, 124]]);
    assert.ok(f.rec.at[1] - f.rec.at[0] < DOUBLE_TAP_MS, 'a far tap waited ' + (f.rec.at[1] - f.rec.at[0]) + ' ms');
    const other = fakePage([{ box: BOX }]);
    const t0 = Date.now();
    await tapWhenSettled(other.page, '.c', FAST);
    assert.ok(Date.now() - t0 < DOUBLE_TAP_MS, 'a tap on another page waited');
  });

  await test('a control still :active after the previous tap is measured once released (PR#1062 F1)', async () => {
    // The button rests at 44 px; while pressed, scale(0.97) makes it 42.68.
    const REST = { x: 34, y: 258, width: 106, height: 44 };
    const PRESSED = { x: 35.6, y: 258.66, width: 102.82, height: 42.68 };
    const { page, rec } = fakePage([
      { box: PRESSED, pressed: true }, { box: PRESSED, pressed: true }, { box: PRESSED, pressed: true },
      { box: REST },
    ]);
    const b = await tapWhenSettled(page, '[data-testid="account-leave"]', FAST);
    assert.deepStrictEqual(b, REST);
    assert.deepStrictEqual(rec.taps, [[87, 280]]);
    // Pressed for good: never tapped, and the failure says it was pressed.
    const stuck = fakePage([{ box: PRESSED, pressed: true }]);
    await assert.rejects(tapWhenSettled(stuck.page, '.b', FAST), /never settled.*"pressed":true/);
    assert.strictEqual(stuck.rec.taps.length, 0);
  });

  // fakeWindow runs settleScroll on a virtual clock. Timers run in order of
  // due time, each `lag` ms late; animation frames every 16 ms. A scroll
  // started by script fires its first scroll event at the next frame, as in
  // a browser. scrolls: [[from, to]] spans with a scroll event every frame;
  // pageTimers: [[dueMs, fn(win)]] for the page's own timers.
  function fakeWindow({ scrolls = [], pageTimers = [], lag = 0 } = {}) {
    let t = 0, seq = 0;
    const q = [], listeners = new Set(), events = [];
    const at = (due, fn) => q.push({ due, fn, seq: seq++ });
    const nextFrame = (from) => Math.floor(from / 16) * 16 + 16;
    const win = {
      performance: { now: () => t },
      setTimeout: (fn, ms) => at(t + ms + lag, fn),
      requestAnimationFrame: (fn) => at(nextFrame(t), fn),
      addEventListener: (type, fn, o) => { assert.strictEqual(type, 'scroll'); assert.ok(o && o.capture, 'a capturing listener sees every scroller'); listeners.add(fn); },
      removeEventListener: (type, fn) => listeners.delete(fn),
      listeners,
      events,
      startScroll: (ms) => { for (let f = nextFrame(t); f <= t + ms; f += 16) at(f, () => { events.push(t); listeners.forEach((l) => l()); }); },
    };
    for (const [from, to] of scrolls) for (let f = nextFrame(from - 1); f <= to; f += 16) at(f, () => { events.push(t); listeners.forEach((l) => l()); });
    for (const [due, fn] of pageTimers) at(due + lag, () => fn(win));
    win.run = async (p) => {
      let settled = false, value, error;
      p.then((v) => { settled = true; value = v; }, (e) => { settled = true; error = e; });
      for (let guard = 0; !settled && guard < 100000; guard++) {
        await new Promise((r) => setImmediate(r));
        if (settled || !q.length) break;
        q.sort((a, b) => a.due - b.due || a.seq - b.seq);
        const job = q.shift();
        t = Math.max(t, job.due);
        job.fn();
      }
      await new Promise((r) => setImmediate(r));
      assert.ok(settled, 'the wait never ended');
      return { value, error, t };
    };
    return win;
  }

  await test('waitForArrivalScroll: a still page is tapped after minMs, and the listener is removed', async () => {
    const win = fakeWindow();
    const r = await win.run(settleScroll(win, ARRIVAL_DEFAULTS));
    assert.ifError(r.error);
    assert.ok(r.t >= ARRIVAL_DEFAULTS.minMs && r.t < ARRIVAL_DEFAULTS.minMs + 100, 'ended at ' + r.t);
    assert.strictEqual(win.listeners.size, 0);
  });

  await test('waitForArrivalScroll: the node page\'s 300 ms smooth deep-link scroll has run and ended first', async () => {
    // The page's timer, then ~250 ms of smooth scrolling.
    const win = fakeWindow({ pageTimers: [[300, (w) => w.startScroll(250)]] });
    const r = await win.run(settleScroll(win, ARRIVAL_DEFAULTS));
    assert.ifError(r.error);
    const lastScroll = Math.max(...win.events);
    assert.ok(lastScroll >= 540, 'the scroll ran: last event ' + lastScroll);
    assert.ok(r.t >= lastScroll + ARRIVAL_DEFAULTS.quietMs, 'ended at ' + r.t + ', last scroll ' + lastScroll);
  });

  await test('waitForArrivalScroll: timers that all run late still run the page\'s scroll first', async () => {
    for (const lag of [0, 37, 120, 450]) {
      const win = fakeWindow({ lag, pageTimers: [[300, (w) => w.startScroll(250)]] });
      const r = await win.run(settleScroll(win, ARRIVAL_DEFAULTS));
      assert.ifError(r.error);
      assert.ok(win.events.length > 0 && r.t >= Math.max(...win.events) + ARRIVAL_DEFAULTS.quietMs, 'lag ' + lag + ': ended at ' + r.t + ', events ' + win.events.slice(-1));
    }
  });

  await test('waitForArrivalScroll: a smooth scroll that starts at the check is waited out', async () => {
    // The page starts scrolling 1 ms after the first check has passed;
    // its first event comes only with the next frame.
    const o = Object.assign({}, ARRIVAL_DEFAULTS);
    const win = fakeWindow({ pageTimers: [[o.minMs + 1, (w) => w.startScroll(200)]] });
    const r = await win.run(settleScroll(win, o));
    assert.ifError(r.error);
    assert.ok(win.events.length > 0, 'the wait ended at ' + r.t + ', before the scroll fired');
    assert.ok(r.t >= Math.max(...win.events) + o.quietMs, 'ended at ' + r.t + ' during or right after a scroll ending ' + Math.max(...win.events));
  });

  await test('waitForArrivalScroll: a page that never stops scrolling fails at timeoutMs', async () => {
    const win = fakeWindow({ scrolls: [[0, 3000]] });
    const r = await win.run(settleScroll(win, Object.assign({}, ARRIVAL_DEFAULTS, { timeoutMs: 1000 })));
    assert.ok(r.error && /kept scrolling for 1000 ms/.test(r.error.message), String(r.error));
    assert.strictEqual(win.listeners.size, 0);
  });

  await test('waitForArrivalScroll runs settleScroll in the page with the options', async () => {
    let src = null;
    const page = { evaluate: async (expr) => { src = expr; return 412; } };
    assert.strictEqual(await waitForArrivalScroll(page, { quietMs: 300 }), 412);
    assert.ok(src.startsWith('(function settleScroll(win, o)') && src.includes(')(window, '), src.slice(0, 80));
    assert.deepStrictEqual(JSON.parse(src.slice(src.lastIndexOf('(window, ') + 9, -1)), Object.assign({}, ARRIVAL_DEFAULTS, { quietMs: 300 }));
  });

  // #1472, #1483: the layer-list suites tap a row through tapRow. Their own
  // tap() is taken from their source and run on the fake page, with the
  // helper and the suite's own row minimum.
  const LAYER_SUITES = ['test-issue-845-layer-groups-e2e.js', 'test-issue-873-base-deep-link-e2e.js'];
  const suiteSrc = (file) => fs.readFileSync(path.join(__dirname, file), 'utf8');
  function suiteTap(file) {
    const src = suiteSrc(file);
    const fn = src.match(/\n  async function tap\(page, view, sel\) \{\n[\s\S]*?\n  \}\n/);
    const min = src.match(/\nconst TOUCH_ROW_MIN = (\d+);/);
    assert.ok(fn && min, 'tap() or TOUCH_ROW_MIN not found in ' + file);
    const ctx = vm.createContext({ tapRow, TOUCH_ROW_MIN: Number(min[1]), assert: (c, m) => assert.ok(c, m) });
    return vm.runInContext('(' + fn[0].trim() + ')', ctx);
  }
  const glidingRow = (y) => ({ box: { x: 10, y, width: 300, height: 32 } });

  for (const file of LAYER_SUITES) {
    await test(file + ': a row gliding after a swipe is tapped where it comes to rest, 32 px rows included (#1472, #1483)', async () => {
      const tap = suiteTap(file);
      const { page, rec } = fakePage([glidingRow(300), glidingRow(282), glidingRow(270), glidingRow(264), glidingRow(262)]);
      page.waitForTimeout = async () => {};
      page.mouse = { async click() { throw new Error('a phone tap went to the mouse'); } };
      await tap(page, { touch: true }, 'label[data-tile-id="x"]');
      assert.deepStrictEqual(rec.taps, [[160, 278]], 'tapped at ' + JSON.stringify(rec.taps) + ', not on the row at rest (y 262..294)');
    });

    await test(file + ': a desktop tap is one mouse click 40 px into the row, no touch', async () => {
      const tap = suiteTap(file);
      const { page, rec } = fakePage([glidingRow(262)]);
      const clicks = [];
      page.waitForTimeout = async () => {};
      page.mouse = { async click(x, y) { clicks.push([x, y]); } };
      await tap(page, { touch: false }, 'label[data-tile-id="x"]');
      assert.deepStrictEqual(clicks, [[50, 278]]);
      assert.deepStrictEqual(rec.taps, []);
    });
  }

  await test('tapRow on a desktop view: a row with no box fails, and no click is made', async () => {
    const { page } = fakePage([{ box: null }]);
    let clicked = false;
    page.mouse = { async click() { clicked = true; } };
    await assert.rejects(tapRow(page, { touch: false }, '.row'), /not on the page: \.row/);
    assert.strictEqual(clicked, false);
  });

  await test('tapRow on a touch view passes its options on: a row under the minimum height fails once settled', async () => {
    const { page, rec } = fakePage([glidingRow(262)]);
    await assert.rejects(tapRow(page, { touch: true }, '.row', Object.assign({ minHeight: 44 }, FAST)), /needs a height of at least 44 px/);
    assert.deepStrictEqual(rec.taps, []);
  });

  await test('the layer-list suites tap their rows through the one tapRow and read no box for a tap themselves (#1483)', async () => {
    for (const file of LAYER_SUITES.concat('test-issue-839-map-phone-e2e.js')) {
      const src = suiteSrc(file);
      assert.ok(/\nconst \{ tapRow \} = require\('\.\/tests\/e2e-tap'\);\n/.test(src), file + ' does not take tapRow from tests/e2e-tap.js');
      assert.ok(!/tapWhenSettled|async function tapRow/.test(src), file + ' has its own copy of the row tap');
    }
    for (const file of LAYER_SUITES) {
      const fn = suiteSrc(file).match(/\n  async function tap\(page, view, sel\) \{\n[\s\S]*?\n  \}\n/)[0];
      assert.ok(!/boundingBox|touchscreen|mouse/.test(fn), file + ' tap() reads the box itself: ' + fn);
    }
    const src839 = suiteSrc('test-issue-839-map-phone-e2e.js');
    assert.strictEqual((src839.match(/await tapRow\(page, \{ touch: true \}, INT_LABEL, \{ minHeight: TOUCH_ROW_MIN \}\);/g) || []).length, 2,
      'the #839 suite taps the swiped-to layer row (finding 1, #841 F8) through tapRow');
    assert.ok(!/center\(page, INT_LABEL\)/.test(src839), 'the #839 suite still taps the layer row at a box read once');
    assert.ok(/\nconst TOUCH_ROW_MIN = 32;/.test(src839));
  });

  console.log(`\ntests/e2e-tap.js: ${passed} passed, 0 failed`);
})().catch((e) => { console.error('  ✗ ' + (e && e.stack || e)); process.exit(1); });
