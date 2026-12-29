#!/usr/bin/env node
/* Unit tests for public/deep-link-scroll.js: the node page's ?section=
 * deep-link scroll runs once per arrival, and never after the user has
 * touched the page.
 *
 * Regression for the phone E2E flake in test-1018-m2d-clear-only-e2e.js:
 * every page load re-renders the node page once (the load-time
 * theme-refresh), and each render scheduled another smooth scroll back to
 * the section 300 ms later. That scroll moved the page under a tap that had
 * already been aimed (Cancel missed, a tap meant for the gain field toggled
 * "battery"). Runs the real module in a vm context with a fake clock and a
 * fake window.
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const SRC = fs.readFileSync(path.join(__dirname, 'public', 'deep-link-scroll.js'), 'utf8');

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + '\n    ' + ((e && e.stack) || e)); }
}

// fakeWindow records listeners by type and lets a test fire user input.
function fakeWindow() {
  const listeners = {};
  return {
    listeners,
    addEventListener(type, fn, opts) { (listeners[type] = listeners[type] || []).push({ fn, capture: !!(opts && opts.capture) }); },
    removeEventListener(type, fn, opts) {
      const cap = !!(opts && opts.capture);
      listeners[type] = (listeners[type] || []).filter((l) => !(l.fn === fn && l.capture === cap));
    },
    fire(type) { (listeners[type] || []).slice().forEach((l) => l.fn({ type })); },
    count() { return Object.values(listeners).reduce((n, a) => n + a.length, 0); },
  };
}

// fakeClock runs timers only when the test advances it.
function fakeClock() {
  let now = 0, seq = 0;
  const timers = new Map();
  return {
    setTimeout(fn, ms) { const id = ++seq; timers.set(id, { fn, at: now + ms }); return id; },
    clearTimeout(id) { timers.delete(id); },
    // Fires every timer due by now + ms in time order, including timers a
    // fired one sets (the #1106 hold re-arms itself).
    advance(ms) {
      const end = now + ms;
      for (;;) {
        const due = [...timers].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
        if (!due) break;
        timers.delete(due[0]);
        now = due[1].at;
        due[1].fn();
      }
      now = end;
    },
    pending() { return timers.size; },
  };
}

function load() {
  const win = fakeWindow();
  const ctx = vm.createContext({ window: win, URLSearchParams });
  vm.runInContext(SRC, ctx, { filename: 'deep-link-scroll.js' });
  assert.ok(win.DeepLinkScroll, 'window.DeepLinkScroll');
  const clock = fakeClock();
  const dls = win.DeepLinkScroll.create({ win, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout, delayMs: 300 });
  return { win, clock, dls };
}

console.log('\n=== deep-link-scroll.js ===');

test('the first render of a deep link scrolls once, after the delay', () => {
  const { clock, dls } = load();
  let scrolls = 0;
  assert.strictEqual(dls.schedule('#/nodes/ab?section=node-antenna', () => scrolls++), true);
  clock.advance(299);
  assert.strictEqual(scrolls, 0, 'scrolled before the delay');
  clock.advance(1);
  assert.strictEqual(scrolls, 1);
});

test('a re-render of the same deep link (theme-refresh) does not scroll again', () => {
  const { clock, dls } = load();
  let scrolls = 0;
  dls.schedule('#/nodes/ab?section=node-antenna', () => scrolls++);
  clock.advance(300);
  assert.strictEqual(dls.schedule('#/nodes/ab?section=node-antenna', () => scrolls++), false);
  clock.advance(1000);
  assert.strictEqual(scrolls, 1, 'the re-render scrolled the page back');
});

test('a re-render inside the delay keeps the one pending scroll', () => {
  const { clock, dls } = load();
  const calls = [];
  dls.schedule('#/nodes/ab?section=node-antenna', () => calls.push('first'));
  clock.advance(100);
  dls.schedule('#/nodes/ab?section=node-antenna', () => calls.push('second'));
  clock.advance(1000);
  assert.deepStrictEqual(calls, ['first']);
});

for (const type of ['pointerdown', 'touchstart', 'wheel', 'keydown']) {
  test(`${type} before the delay cancels the pending scroll`, () => {
    const { win, clock, dls } = load();
    let scrolls = 0;
    dls.schedule('#/nodes/ab?section=node-antenna', () => scrolls++);
    clock.advance(150);
    win.fire(type);
    clock.advance(1000);
    assert.strictEqual(scrolls, 0, 'scrolled after the user touched the page');
    assert.strictEqual(win.count(), 0, 'input listeners left behind');
    // ...and the re-render that follows does not bring it back.
    dls.schedule('#/nodes/ab?section=node-antenna', () => scrolls++);
    clock.advance(1000);
    assert.strictEqual(scrolls, 0);
  });
}

test('input after the scroll ran changes nothing and no listener is left', () => {
  const { win, clock, dls } = load();
  let scrolls = 0;
  dls.schedule('#/nodes/ab?section=node-antenna', () => scrolls++);
  clock.advance(300);
  assert.strictEqual(win.count(), 0, 'input listeners left after the scroll');
  win.fire('touchstart');
  assert.strictEqual(scrolls, 1);
});

test('the input listeners are capturing and passive (they never block a scroll or tap)', () => {
  const win = fakeWindow();
  const seen = [];
  const add = win.addEventListener;
  win.addEventListener = (type, fn, opts) => { seen.push([type, opts && opts.capture, opts && opts.passive]); add(type, fn, opts); };
  const ctx = vm.createContext({ window: win, URLSearchParams });
  vm.runInContext(SRC, ctx);
  const clock = fakeClock();
  win.DeepLinkScroll.create({ win, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout, delayMs: 300 }).schedule('k', () => {});
  assert.deepStrictEqual(seen.map((s) => s[0]).sort(), ['keydown', 'pointerdown', 'touchstart', 'wheel']);
  assert.ok(seen.every((s) => s[1] === true && s[2] === true), JSON.stringify(seen));
});

test('another deep link (another node or section) scrolls, and replaces a pending one', () => {
  const { clock, dls } = load();
  const calls = [];
  dls.schedule('#/nodes/ab?section=node-antenna', () => calls.push('antenna'));
  clock.advance(100);
  assert.strictEqual(dls.schedule('#/nodes/ab?section=node-packets', () => calls.push('packets')), true);
  clock.advance(1000);
  assert.deepStrictEqual(calls, ['packets']);
  dls.schedule('#/nodes/cd?section=node-antenna', () => calls.push('other node'));
  clock.advance(300);
  assert.deepStrictEqual(calls, ['packets', 'other node']);
});

test('reset() (the page left) cancels a pending scroll and lets the same link scroll again', () => {
  const { win, clock, dls } = load();
  let scrolls = 0;
  dls.schedule('#/nodes/ab?section=node-antenna', () => scrolls++);
  dls.reset();
  clock.advance(1000);
  assert.strictEqual(scrolls, 0, 'a scroll after the page was left');
  assert.strictEqual(clock.pending(), 0);
  assert.strictEqual(win.count(), 0);
  dls.schedule('#/nodes/ab?section=node-antenna', () => scrolls++);
  clock.advance(300);
  assert.strictEqual(scrolls, 1);
});

// #1106: the parts of the node page that fill in after their own request
// (paths, neighbours, the scope card) arrive after the arrival scroll. It
// was clamped to the short page, or the section was pushed down later. With
// deps.holdMs the scroll runs again every deps.checkMs until holdMs after
// the first run, so it can put the section back; the reader's input ends it.
function loadHold() {
  const win = fakeWindow();
  const ctx = vm.createContext({ window: win, URLSearchParams });
  vm.runInContext(SRC, ctx, { filename: 'deep-link-scroll.js' });
  const clock = fakeClock();
  const dls = win.DeepLinkScroll.create({ win, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout, delayMs: 300, holdMs: 1000, checkMs: 250 });
  return { win, clock, dls, api: win.DeepLinkScroll };
}

test('#1106 with holdMs the scroll runs again every checkMs until holdMs after the first run', () => {
  const { win, clock, dls } = loadHold();
  let runs = 0;
  dls.schedule('k', () => runs++);
  clock.advance(300);
  assert.strictEqual(runs, 1);
  clock.advance(250);
  assert.strictEqual(runs, 2);
  clock.advance(750);
  assert.strictEqual(runs, 5, 'runs at 300, 550, 800, 1050, 1300');
  clock.advance(5000);
  assert.strictEqual(runs, 5, 'ran after the hold');
  assert.strictEqual(clock.pending(), 0);
  assert.strictEqual(win.count(), 0, 'input listeners left after the hold');
});

test('#1106 without holdMs the scroll runs once (the default)', () => {
  const { clock, dls } = load();
  let runs = 0;
  dls.schedule('k', () => runs++);
  clock.advance(10000);
  assert.strictEqual(runs, 1);
  assert.strictEqual(clock.pending(), 0);
});

for (const type of ['pointerdown', 'touchstart', 'wheel', 'keydown']) {
  test(`#1106 ${type} during the hold ends it`, () => {
    const { win, clock, dls } = loadHold();
    let runs = 0;
    dls.schedule('k', () => runs++);
    clock.advance(550);
    assert.strictEqual(runs, 2);
    win.fire(type);
    clock.advance(5000);
    assert.strictEqual(runs, 2, 'scrolled after the reader took over');
    assert.strictEqual(clock.pending(), 0);
    assert.strictEqual(win.count(), 0);
  });
}

test('#1106 a re-render during the hold neither restarts nor ends it', () => {
  const { clock, dls } = loadHold();
  const calls = [];
  dls.schedule('k', () => calls.push('first'));
  clock.advance(550);
  assert.strictEqual(dls.schedule('k', () => calls.push('second')), false);
  clock.advance(5000);
  assert.deepStrictEqual(calls, ['first', 'first', 'first', 'first', 'first']);
});

test('#1106 reset() and another deep link end the hold', () => {
  const { win, clock, dls } = loadHold();
  const calls = [];
  dls.schedule('a', () => calls.push('a'));
  clock.advance(550);
  dls.reset();
  clock.advance(5000);
  assert.deepStrictEqual(calls, ['a', 'a']);
  assert.strictEqual(win.count(), 0);
  dls.schedule('a', () => calls.push('a2'));
  clock.advance(300);
  dls.schedule('b', () => calls.push('b'));
  clock.advance(300);
  assert.deepStrictEqual(calls, ['a', 'a', 'a2', 'b']);
  clock.advance(5000);
  assert.ok(!calls.slice(4).includes('a2'), 'the old link still held: ' + calls);
});

test('#1106 a scroll() that returns false ends the hold (the page was scrolled away)', () => {
  const { win, clock, dls } = loadHold();
  let runs = 0;
  dls.schedule('k', () => { runs++; return runs < 2; });
  clock.advance(5000);
  assert.strictEqual(runs, 2);
  assert.strictEqual(clock.pending(), 0);
  assert.strictEqual(win.count(), 0);
  assert.strictEqual(dls.schedule('k', () => runs++), false, 'a re-render of the same link starts it again');
});

// aligner(find): one run of the hold. find() returns { box, el }: the scroll
// box and the section, looked up on each run (a re-render replaces them).
// scroll(true) runs just before a re-render.
function fakeBox(o) {
  return Object.assign({
    scrollTop: 0, scrollHeight: 3000, clientHeight: 600, scrollListeners: [], style: {},
    getBoundingClientRect() { return { top: 100 }; },
    addEventListener(type, fn) { this.scrollListeners.push({ type, fn }); },
    removeEventListener(type, fn) { this.scrollListeners = this.scrollListeners.filter((l) => !(l.type === type && l.fn === fn)); },
    fire(type) { this.scrollListeners.filter((l) => l.type === type).forEach((l) => l.fn({ type })); },
    // The browser moves the box and fires its scroll event (a frame later);
    // scrollEnd() is the scroll's scrollend.
    scrollTo(top) { this.scrollTop = top; this.fire('scroll'); },
    scrollEnd() { this.fire('scrollend'); },
  }, o);
}
function fakeSection(box, docTop, o) {
  const el = Object.assign({
    hidden: false, docTop, scrolls: [],
    getClientRects() { return [{}]; },
    getBoundingClientRect() { return { top: 100 + this.docTop - box.scrollTop }; },
    scrollIntoView(opts) { this.scrolls.push(opts); },
  }, o);
  return el;
}

test('#1106 aligner scrolls a section that is not at the top of the box', () => {
  const { api } = loadHold();
  const box = fakeBox({ scrollTop: 1139 });
  const el = fakeSection(box, 1550);
  api.aligner(() => ({ box, el }))();
  assert.strictEqual(JSON.stringify(el.scrolls), JSON.stringify([{ behavior: 'smooth', block: 'start' }]));
});

test('#1106 aligner leaves a section at the top (within 3 px) alone', () => {
  const { api } = loadHold();
  for (const docTop of [1550, 1552, 1547]) {
    const box = fakeBox({ scrollTop: 1550 });
    const el = fakeSection(box, docTop);
    api.aligner(() => ({ box, el }))();
    assert.deepStrictEqual(el.scrolls, [], 'drift ' + (docTop - 1550));
  }
});

test('#1106 aligner leaves the box alone at its end (the last section) until it grows', () => {
  const { api } = loadHold();
  const box = fakeBox({ scrollTop: 2400, scrollHeight: 3000, clientHeight: 600 });
  const el = fakeSection(box, 2800);
  const run = api.aligner(() => ({ box, el }));
  run();
  assert.deepStrictEqual(el.scrolls, [], 'scrolled at the end of the box');
  box.scrollHeight = 4000; // the late paths list came in below
  run();
  assert.strictEqual(el.scrolls.length, 1);
});

test('#1106 aligner waits while the box is still moving (a smooth scroll on its way)', () => {
  const { api } = loadHold();
  const box = fakeBox({ scrollTop: 0 });
  const el = fakeSection(box, 1550);
  const run = api.aligner(() => ({ box, el }));
  run();
  assert.strictEqual(el.scrolls.length, 1);
  box.scrollTop = 700; // half way
  run();
  assert.strictEqual(el.scrolls.length, 1, 'interrupted its own smooth scroll');
  box.scrollTop = 1139; // clamped: the page was short
  run();
  assert.strictEqual(el.scrolls.length, 1);
  run(); // still, and the section is not at the top
  assert.strictEqual(el.scrolls.length, 2);
  // The first scroll is smooth, as the arrival scroll always was; a
  // correction is instant, so none is still running when the reader takes
  // over (the hold ends, a running smooth scroll would not).
  assert.strictEqual(JSON.stringify(el.scrolls), JSON.stringify([{ behavior: 'smooth', block: 'start' }, { behavior: 'auto', block: 'start' }]));
});

test('#1106 aligner lets go when the page is scrolled by someone else (no input event)', () => {
  const { api } = loadHold();
  const box = fakeBox({ scrollTop: 1550 });
  const el = fakeSection(box, 1550);
  const run = api.aligner(() => ({ box, el }));
  assert.notStrictEqual(run(), false); // in place
  box.scrollTop = 0; // a page script (or a scrollbar drag) scrolls away; the section did not move
  assert.strictEqual(run(), false, 'held on after the page was scrolled away');
  assert.deepStrictEqual(el.scrolls, []);
});

test('#1106 aligner keeps holding when the section moves in the page (late content above)', () => {
  const { api } = loadHold();
  const box = fakeBox({ scrollTop: 1550 });
  const el = fakeSection(box, 1550);
  const run = api.aligner(() => ({ box, el }));
  run();
  el.docTop = 1900; // the paths list above came in
  assert.notStrictEqual(run(), false);
  assert.strictEqual(el.scrolls.length, 1, 'not put back');
  // Scroll anchoring moves the box along with the section: still in place.
  el.docTop = 2100; box.scrollTop = 1750;
  assert.notStrictEqual(run(), false);
  assert.strictEqual(el.scrolls.length, 1);
});

test('#1106 aligner keeps holding across a re-render of the same node (new section element, other scrollTop)', () => {
  // loadFullNode replaces #nodeFullBody on theme-refresh / timestamp-mode-changed /
  // site-admin-changed and restores (or the shorter page clamps) scrollTop. It
  // calls scroll(true) first; the box moving after that is not someone else's scroll.
  const { api } = loadHold();
  const box = fakeBox({ scrollTop: 1550 });
  let el = fakeSection(box, 1550);
  const run = api.aligner(() => ({ box, el }));
  assert.notStrictEqual(run(), false); // in place
  assert.notStrictEqual(run(true), false, 'let go before a re-render of a page in place');
  assert.deepStrictEqual(el.scrolls, [], 'scroll(true) scrolled');
  el = fakeSection(box, 1550); // the re-render: same box, new section element
  box.scrollTop = 1303; // restored / clamped by the re-render
  assert.notStrictEqual(run(), false, 'let go after a re-render of the same node');
  assert.strictEqual(el.scrolls.length, 1, 'did not put the section back after the re-render');
});

// #1184 review F1 (test-1018-m2d-clear-only-e2e.js): a page script scrolls
// the box away and the page re-renders before the next 250 ms run. The
// re-render keeps the scrolled-away scrollTop and replaces the section; the
// hold must not put the section back.
test('#1184 F1 a foreign scroll and a re-render inside one run end the hold', () => {
  const { win, clock, dls, api } = loadHold();
  const box = fakeBox({ scrollTop: 1550 });
  let el = fakeSection(box, 1550);
  const first = el;
  dls.schedule('k', api.aligner(() => ({ box, el })));
  clock.advance(300); // in place
  box.scrollTop = 0; // the script scrolls away; no run sees it before…
  dls.rerender(); // …the re-render, which keeps scrollTop 0
  el = fakeSection(box, 1550);
  clock.advance(5000);
  assert.deepStrictEqual(first.scrolls.concat(el.scrolls), [], 'scrolled back after the page was scrolled away');
  assert.strictEqual(box.scrollTop, 0);
  assert.strictEqual(clock.pending(), 0, 'the hold went on');
  assert.strictEqual(win.count(), 0, 'input listeners left behind');
});

test('#1184 F1 rerender(): a re-render that puts back a clamped scrollTop (new section element) keeps the hold', () => {
  const { clock, dls, api } = loadHold();
  const box = fakeBox({ scrollTop: 1550 });
  let el = fakeSection(box, 1550);
  dls.schedule('k', api.aligner(() => ({ box, el })));
  clock.advance(300); // in place
  dls.rerender();
  el = fakeSection(box, 1550);
  box.scrollTop = 1303; // the new page was still short when scrollTop was put back
  clock.advance(250);
  assert.strictEqual(el.scrolls.length, 1, 'let go: the section was not put back');
  assert.ok(clock.pending() > 0, 'the hold ended');
});

// #1184 round 2 F3: the re-render keeps the paths list and the clock skew
// card (FULL_NODE_LATE_PARTS), so ?section=fullPathsSection is the same
// element before and after. The new page has no scope card yet, so the
// scrollTop it puts back is clamped while the section keeps its place in
// the page: the same signs as someone else's scroll.
test('#1184 F3 a re-render that keeps the section element and clamps scrollTop keeps the hold', () => {
  const { clock, dls, api } = loadHold();
  const box = fakeBox({ scrollTop: 913, scrollHeight: 1513, clientHeight: 600 });
  const el = fakeSection(box, 1084);
  dls.schedule('k', api.aligner(() => ({ box, el })));
  clock.advance(300); // the box is at its end, the section on screen: waits
  assert.deepStrictEqual(el.scrolls, []);
  dls.rerender();
  box.scrollTop = 665; // put back on the shorter new page
  box.scrollHeight = 2000; // the scope card and the paths are in again
  clock.advance(250);
  assert.strictEqual(el.scrolls.length, 1, 'let go: the section was not put back');
  assert.ok(clock.pending() > 0, 'the hold ended');
});

// Why the check runs before the re-render: scroll anchoring moves the box
// with the section when content above it comes in. Comparing only the
// scrollTop the re-render keeps with the last run's would read that as
// someone else's scroll and let go; the section's place in the page, still
// measurable before the re-render, tells them apart.
test('#1184 F1 scroll anchoring just before a re-render keeps the hold', () => {
  const { clock, dls, api } = loadHold();
  const box = fakeBox({ scrollTop: 1550 });
  let el = fakeSection(box, 1550);
  dls.schedule('k', api.aligner(() => ({ box, el })));
  clock.advance(300); // in place
  el.docTop = 1750; box.scrollTop = 1750; // content above came in, anchored
  dls.rerender();
  el = fakeSection(box, 1750);
  box.scrollTop = 1500; // restored, then clamped by the shorter new page
  clock.advance(250);
  assert.strictEqual(el.scrolls.length, 1, 'let go: the section was not put back');
  assert.ok(clock.pending() > 0, 'the hold ended');
});

test('#1184 F1 rerender() with no pending scroll or hold does nothing; during the delay it only looks', () => {
  const { clock, dls, api } = loadHold();
  dls.rerender(); // nothing scheduled
  const box = fakeBox({ scrollTop: 0 });
  const el = fakeSection(box, 1550, { scrollIntoView(opts) { this.scrolls.push(opts); box.scrollTop = this.docTop; } });
  dls.schedule('k', api.aligner(() => ({ box, el })));
  clock.advance(100);
  dls.rerender(); // inside the delay: no scroll yet
  assert.deepStrictEqual(el.scrolls, []);
  clock.advance(200);
  assert.strictEqual(el.scrolls.length, 1, 'the first run did not scroll');
  clock.advance(20000);
  dls.rerender(); // after the hold
  assert.strictEqual(el.scrolls.length, 1);
  assert.strictEqual(clock.pending(), 0);
});

// #1877 (found in #1871, test-issue-1832-neighbors-map-button-e2e.js): the
// page re-renders (the load-time theme-refresh) and a page script scrolls
// the box before the next 250 ms run. scroll(true) forgot where the box was
// so that the re-render's own move is not taken for someone else's; the
// next run then had nothing to compare with and put the section back over
// the script's scroll. rendered(), once the re-render has put scrollTop
// back, measures the new page, so the next run sees the script's scroll.
// rendered() is looked up, not called blindly, so that this test fails on
// the old module for the reason it is about, not with a TypeError.
function rendered(dls) { if (typeof dls.rendered === 'function') dls.rendered(); }

test('#1877 a script scroll after a re-render, before the next run, ends the hold', () => {
  const { win, clock, dls, api } = loadHold();
  const box = fakeBox({ scrollTop: 1550 });
  let el = fakeSection(box, 1550);
  const first = el;
  dls.schedule('k', api.aligner(() => ({ box, el })));
  clock.advance(300); // in place
  dls.rerender();
  el = fakeSection(box, 1550); // the re-render: a new section, scrollTop put back
  rendered(dls);
  box.scrollTop = 1200; // a script scrolls up, no input event, before the next run
  clock.advance(5000);
  assert.deepStrictEqual(first.scrolls.concat(el.scrolls), [], 'scrolled back after the page was scrolled away');
  assert.strictEqual(box.scrollTop, 1200);
  assert.strictEqual(clock.pending(), 0, 'the hold went on');
  assert.strictEqual(win.count(), 0, 'input listeners left behind');
});

test('#1877 a script scroll down after a re-render ends the hold too', () => {
  const { clock, dls, api } = loadHold();
  const box = fakeBox({ scrollTop: 1550 });
  let el = fakeSection(box, 1550);
  dls.schedule('k', api.aligner(() => ({ box, el })));
  clock.advance(550); // in place, two runs
  dls.rerender();
  el = fakeSection(box, 1550);
  rendered(dls);
  box.scrollTop = 1900;
  clock.advance(5000);
  assert.deepStrictEqual(el.scrolls, []);
  assert.strictEqual(clock.pending(), 0, 'the hold went on');
});

test('#1877 a re-render that clamps scrollTop: rendered() measures the clamped page and the hold puts the section back', () => {
  const { clock, dls, api } = loadHold();
  const box = fakeBox({ scrollTop: 1550 });
  let el = fakeSection(box, 1550);
  dls.schedule('k', api.aligner(() => ({ box, el })));
  clock.advance(300); // in place
  dls.rerender();
  el = fakeSection(box, 1550);
  box.scrollTop = 1303; // the new page was still short when scrollTop was put back
  rendered(dls);
  clock.advance(250);
  assert.strictEqual(el.scrolls.length, 1, 'let go: the section was not put back');
  assert.ok(clock.pending() > 0, 'the hold ended');
});

test('#1877 content that grows above the section after a re-render is still corrected (the hold\'s purpose, #1106)', () => {
  const { clock, dls, api } = loadHold();
  const box = fakeBox({ scrollTop: 1550 });
  let el = fakeSection(box, 1550);
  dls.schedule('k', api.aligner(() => ({ box, el })));
  clock.advance(300); // in place
  dls.rerender();
  el = fakeSection(box, 1550);
  rendered(dls);
  el.docTop = 1900; // the paths list above came in after the re-render
  clock.advance(250);
  assert.strictEqual(el.scrolls.length, 1, 'the section was not put back');
  assert.ok(clock.pending() > 0, 'the hold ended');
  // Scroll anchoring off, so only the hold moved the box: still held.
  box.scrollTop = 1900;
  clock.advance(250);
  assert.strictEqual(el.scrolls.length, 1);
  assert.ok(clock.pending() > 0, 'the hold ended after its own correction');
});

test('#1877 a re-render during the hold\'s own smooth scroll: the moving box is not taken for someone else\'s scroll', () => {
  const { clock, dls, api } = loadHold();
  const box = fakeBox({ scrollTop: 0 });
  let el = fakeSection(box, 1550);
  dls.schedule('k', api.aligner(() => ({ box, el })));
  clock.advance(300); // the smooth arrival scroll starts
  assert.strictEqual(el.scrolls.length, 1);
  box.scrollTop = 700; // on its way
  dls.rerender();
  el = fakeSection(box, 1550);
  rendered(dls);
  box.scrollTop = 1100; // still on its way after the re-render
  clock.advance(250);
  assert.ok(clock.pending() > 0, 'the hold let go of its own scroll');
  assert.strictEqual(el.scrolls.length, 1, 'the first run on the new page puts the section up');
});

test('#1877 a re-render during the delay: a scroll before the first run does not cancel the arrival', () => {
  const { clock, dls, api } = loadHold();
  const box = fakeBox({ scrollTop: 0 });
  let el = fakeSection(box, 1550);
  dls.schedule('k', api.aligner(() => ({ box, el })));
  clock.advance(100);
  dls.rerender(); // nothing measured yet: the reader has not been anywhere
  el = fakeSection(box, 1550);
  rendered(dls);
  box.scrollTop = 40; // the page settling before the arrival
  clock.advance(200);
  assert.strictEqual(el.scrolls.length, 1, 'the arrival scroll did not run');
});

test('#1877 rendered() with nothing scheduled, or after the hold, does nothing', () => {
  const { clock, dls, api } = loadHold();
  rendered(dls);
  const box = fakeBox({ scrollTop: 1550 });
  const el = fakeSection(box, 1550);
  dls.schedule('k', api.aligner(() => ({ box, el })));
  clock.advance(20000);
  dls.rerender();
  rendered(dls);
  assert.strictEqual(clock.pending(), 0);
  assert.deepStrictEqual(el.scrolls, []);
});

test('#1877 create() exposes rendered()', () => {
  const { dls } = loadHold();
  assert.strictEqual(typeof dls.rendered, 'function');
});

test('#1106 aligner: an instant correction is its own scroll, not someone else\'s', () => {
  const { api } = loadHold();
  const box = fakeBox({ scrollTop: 1550 });
  const el = fakeSection(box, 1550, { scrollIntoView(opts) { this.scrolls.push(opts); if (opts.behavior === 'auto') box.scrollTop = this.docTop; } });
  const run = api.aligner(() => ({ box, el }));
  run();
  el.docTop = 1900;
  run(); // first scroll: smooth (the fake does not move)
  box.scrollTop = 1700; run(); // on its way
  box.scrollTop = 1800; run(); // stopped short (clamped)
  run(); // still: an instant correction
  assert.strictEqual(box.scrollTop, 1900);
  assert.notStrictEqual(run(), false, 'let go after its own correction');
  assert.strictEqual(el.scrolls.length, 2);
});

// #1453 (CI flake in test-1306-station-card-e2e.js at 375x560): the tap
// helper centres "Claim this node" with a script scroll right after the
// hold's own arrival scroll. The hold took that scroll for its own, which
// was still "on its way" until a run saw the box stand still, and then
// put the section top back with an instant scroll every 250 ms for the
// rest of the hold: the page jumped 122 px between the helper's last read
// and the tap, which landed on the card's caveat above the button. Once
// its own scroll has brought the section to the top, a further move of
// the box is someone else's, and the hold lets go.
for (const [label, runBetween] of [['before the next run', false], ['after a run saw it arrive', true]]) {
  test('#1453 a script scroll just after the hold\'s own scroll arrived ends the hold (' + label + ')', () => {
    const { win, clock, dls, api } = loadHold();
    const box = fakeBox({ scrollTop: 0 });
    const el = fakeSection(box, 1012);
    dls.schedule('k', api.aligner(() => ({ box, el })));
    clock.advance(300); // the arrival scroll: smooth, on its way
    assert.strictEqual(el.scrolls.length, 1);
    box.scrollTo(600);
    box.scrollTo(1012); // arrived: the section is at the top
    if (runBetween) clock.advance(250);
    box.scrollTo(1134); // the tap helper centres the button; the section keeps its place
    clock.advance(5000);
    assert.strictEqual(el.scrolls.length, 1, 'the hold put the section back after the script scroll: ' + JSON.stringify(el.scrolls));
    assert.strictEqual(box.scrollTop, 1134);
    assert.strictEqual(clock.pending(), 0, 'the hold went on');
    assert.strictEqual(win.count(), 0, 'input listeners left behind');
    assert.strictEqual(box.scrollListeners.length, 0, 'a scroll listener left on the box');
  });
}

// The same with the script scroll upward (a control above the middle of
// the section): it moves the box back toward where the hold's scroll
// started, still someone else's once that scroll had arrived.
test('#1453 a script scroll back up after the hold\'s scroll arrived ends the hold', () => {
  const { clock, dls, api } = loadHold();
  const box = fakeBox({ scrollTop: 0 });
  const el = fakeSection(box, 1012);
  dls.schedule('k', api.aligner(() => ({ box, el })));
  clock.advance(300);
  box.scrollTo(700);
  clock.advance(250); // a run sees it on its way
  box.scrollTo(1012); // arrived before the next run
  box.scrollTo(900); // the script scroll, short of where the run saw the box
  clock.advance(5000);
  assert.strictEqual(el.scrolls.length, 1, 'the hold put the section back: ' + JSON.stringify(el.scrolls));
  assert.strictEqual(box.scrollTop, 900);
  assert.strictEqual(clock.pending(), 0, 'the hold went on');
});

// Chromium: another script's instant scrollIntoView in the middle of the
// hold's smooth scroll (the owner section's own scroll 50 ms after it
// shows) ends both past the top (1061 for a section at 1012), with one
// scrollend. The section never sat at the top, but the hold's scroll is
// over: the tap helper's centring after it is someone else's.
test('#1453 the hold\'s scroll ended past the top by another script: a script scroll after it ends the hold', () => {
  const { clock, dls, api } = loadHold();
  const box = fakeBox({ scrollTop: 0 });
  const el = fakeSection(box, 1012);
  dls.schedule('k', api.aligner(() => ({ box, el })));
  clock.advance(300);
  box.scrollTo(848);
  box.scrollTo(1061); // the other script's instant scroll, past the top
  box.scrollEnd();
  box.scrollTo(1134); // the tap helper centres the button
  box.scrollEnd();
  clock.advance(5000);
  assert.strictEqual(el.scrolls.length, 1, 'the hold put the section back: ' + JSON.stringify(el.scrolls));
  assert.strictEqual(box.scrollTop, 1134);
  assert.strictEqual(clock.pending(), 0, 'the hold went on');
  assert.strictEqual(box.scrollListeners.length, 0, 'a scroll listener left on the box');
});

// Without a script scroll after it, the hold still puts that section up.
test('#1453 the hold\'s scroll ended past the top by another script: the next run puts the section up', () => {
  const { clock, dls, api } = loadHold();
  const box = fakeBox({ scrollTop: 0 });
  const el = fakeSection(box, 1012, { scrollIntoView(opts) { this.scrolls.push(opts); if (opts.behavior === 'auto') { box.scrollTo(this.docTop); box.scrollEnd(); } } });
  dls.schedule('k', api.aligner(() => ({ box, el })));
  clock.advance(300);
  box.scrollTo(1061);
  box.scrollEnd();
  clock.advance(500);
  assert.strictEqual(JSON.stringify(el.scrolls), JSON.stringify([{ behavior: 'smooth', block: 'start' }, { behavior: 'auto', block: 'start' }]));
  assert.strictEqual(box.scrollTop, 1012);
  assert.ok(clock.pending() > 0, 'the hold ended');
  assert.strictEqual(box.scrollListeners.length, 0, 'a scroll listener left on the box');
});

// A smooth scroll eases out: a frame within 3 px of the top comes before
// the last one (review). That frame ends the hold's own scroll, and the
// last few px of it are not someone else's scroll: the hold goes on and
// still puts the section back once late content above moves it.
test('#1453 the last few px of the hold\'s own smooth scroll do not end the hold', () => {
  const { clock, dls, api } = loadHold();
  const box = fakeBox({ scrollTop: 0 });
  const el = fakeSection(box, 1012);
  dls.schedule('k', api.aligner(() => ({ box, el })));
  clock.advance(300);
  box.scrollTo(900);
  box.scrollTo(1010); // 2 px short: the scroll easing out
  box.scrollTo(1012);
  box.scrollEnd();
  clock.advance(250);
  assert.ok(clock.pending() > 0, 'the hold ended after its own smooth scroll');
  el.docTop = 1312; // the owners line above came in later
  clock.advance(250);
  assert.strictEqual(el.scrolls.length, 2, 'the section was not put back: ' + JSON.stringify(el.scrolls));
});

// Arriving is the section at the top: a smooth scroll that the box's end
// stops short is still on its way, and the run that sees the box stand
// still puts the section up once the page has grown (as before).
test('#1453 a scroll stopped short at the end of the box is not an arrival', () => {
  const { clock, dls, api } = loadHold();
  const box = fakeBox({ scrollTop: 0, scrollHeight: 1739, clientHeight: 600 });
  const el = fakeSection(box, 1550, { scrollIntoView(opts) { this.scrolls.push(opts); if (opts.behavior === 'auto') box.scrollTo(this.docTop); } });
  dls.schedule('k', api.aligner(() => ({ box, el })));
  clock.advance(300);
  box.scrollTo(1139); // clamped at the end of the short page
  box.scrollHeight = 3000; // the late parts came in below
  clock.advance(500);
  assert.strictEqual(el.scrolls.length, 2, 'the section was not put up once the page grew');
  assert.strictEqual(box.scrollTop, 1550);
  assert.strictEqual(box.scrollListeners.length, 0, 'a scroll listener left on the box');
});

// PR#1498 review F1 (Firefox, 1280x800, slow answers, ?section=node-neighbors):
// the hold's scroll ends clamped at the end of the still short page, then
// the page's tail shrinks and the browser clamps scrollTop again. The
// section keeps its place in the page, the same signs as someone else's
// scroll, but nobody scrolled: the hold must go on and put the section up
// once the late parts come in.
test('#1498 F1 a clamp by the page shrinking after the hold\'s scroll ended keeps the hold', () => {
  const { clock, dls, api } = loadHold();
  const box = fakeBox({ scrollTop: 1277, scrollHeight: 2138, clientHeight: 600 });
  const el = fakeSection(box, 1613, { scrollIntoView(opts) { this.scrolls.push(opts); box.scrollTo(Math.min(this.docTop, box.scrollHeight - box.clientHeight)); box.scrollEnd(); } });
  dls.schedule('k', api.aligner(() => ({ box, el })));
  clock.advance(300); // the arrival scroll, clamped at 1538
  assert.strictEqual(box.scrollTop, 1538);
  clock.advance(250); // still, at the end of the box: waits
  box.scrollHeight = 2127; box.scrollTo(1527); // the tail shrinks 11 px; the browser clamps
  clock.advance(250);
  assert.ok(clock.pending() > 0, 'the hold ended on the page\'s own clamp');
  box.scrollHeight = 4000; // the paths came in below
  clock.advance(250);
  assert.strictEqual(el.scrolls.length, 2, 'the section was not put up: ' + JSON.stringify(el.scrolls));
  assert.strictEqual(box.scrollTop, 1613);
});

// Only a move up onto the end is a clamp: a script that scrolls the box
// down to its very end is someone else's scroll, and the hold lets go.
test('#1498 F1 a script scroll down to the end of the box still ends the hold', () => {
  const { clock, dls, api } = loadHold();
  const box = fakeBox({ scrollTop: 0, scrollHeight: 3000, clientHeight: 600 });
  const el = fakeSection(box, 1012);
  dls.schedule('k', api.aligner(() => ({ box, el })));
  clock.advance(300);
  box.scrollTo(1012); box.scrollEnd(); // arrived
  box.scrollTo(2400); // a script scrolls to the end; the section keeps its place
  clock.advance(5000);
  assert.strictEqual(el.scrolls.length, 1, 'the hold put the section back: ' + JSON.stringify(el.scrolls));
  assert.strictEqual(box.scrollTop, 2400);
  assert.strictEqual(clock.pending(), 0, 'the hold went on');
});

// Firefox, 375x560, ?section=node-clock-skew: the smooth arrival to the end
// of the short page (2209.7, a fractional end) eases out with a frame 2.9 px
// short of it, then stops on the device pixel past it (2210), 3.2 px further.
// Only the target itself (within 1 px) ends the hold's own scroll, so that
// last step is not someone else's scroll, and the hold puts the section up
// once the page has grown.
test('#1498 the easing frames just short of the target do not end the hold\'s own scroll', () => {
  const { clock, dls, api } = loadHold();
  const box = fakeBox({ scrollTop: 0, scrollHeight: 2810, clientHeight: 600.3 });
  const el = fakeSection(box, 2489, { scrollIntoView(o) { this.scrolls.push(o); if (o.behavior === 'auto') { box.scrollTo(this.docTop); box.scrollEnd(); } } });
  dls.schedule('k', api.aligner(() => ({ box, el })));
  clock.advance(300); // target 2209.7, the end of the short page
  box.scrollTo(1970);
  box.scrollTo(2206.8); // 2.9 px short, easing out
  box.scrollTo(2210); // the last frames
  box.scrollHeight = 3268; // the late parts came in below
  clock.advance(750);
  assert.ok(clock.pending() > 0, 'the hold ended on the last frames of its own scroll');
  assert.strictEqual(box.scrollTop, 2489, 'the section was not put up');
});

// PR#1498 review F2: a smooth scrollIntoView keeps the target it had at the
// call. Content above the section that shrinks during the scroll makes it
// pass the section (one frame within 3 px of the top) and run on to the old
// target, 40 px past it. That is still the hold's own scroll: the next run
// puts the section back.
test('#1498 F2 content above that shrinks during the smooth arrival scroll is corrected', () => {
  const { clock, dls, api } = loadHold();
  const box = fakeBox({ scrollTop: 0 });
  const el = fakeSection(box, 1904, { scrollIntoView(o) { this.scrolls.push(o); if (o.behavior === 'auto') box.scrollTo(this.docTop); } });
  dls.schedule('k', api.aligner(() => ({ box, el })));
  clock.advance(300);
  box.scrollTo(1700); el.docTop = 1864; // shrinks by 40
  box.scrollTo(1858); box.scrollTo(1867); box.scrollTo(1899); box.scrollTo(1904); box.scrollEnd();
  clock.advance(500);
  assert.ok(clock.pending() > 0, 'the hold ended');
  assert.strictEqual(box.scrollTop, 1864, 'the section was left 40 px above the top');
});

// PR#1498 review F3: the box listeners that follow the hold's own scroll go
// with the hold, also when it ends in the middle of that scroll.
for (const [label, end] of [
  ['the page is left (reset)', (h) => h.dls.reset()],
  ['the reader touches the page', (h) => h.win.fire('touchstart')],
  ['another deep link is scheduled', (h) => h.dls.schedule('other', () => {})],
]) {
  test('#1498 F3 no scroll listener stays on the box when ' + label + ' during the hold\'s smooth scroll', () => {
    const h = loadHold();
    const box = fakeBox({ scrollTop: 0 });
    const el = fakeSection(box, 1012);
    h.dls.schedule('k', h.api.aligner(() => ({ box, el })));
    h.clock.advance(300);
    box.scrollTo(400); // on its way
    end(h);
    assert.strictEqual(box.scrollListeners.length, 0, 'listeners left: ' + box.scrollListeners.map((l) => l.type));
  });
}

test('#1498 F3 a scroll by the hold\'s last run leaves no scroll listener on the box', () => {
  const { clock, dls, api } = loadHold();
  const box = fakeBox({ scrollTop: 0 });
  const el = fakeSection(box, 1012);
  dls.schedule('k', api.aligner(() => ({ box, el })));
  clock.advance(5000); // the fake never moves: every run waits on its own smooth scroll
  assert.strictEqual(clock.pending(), 0);
  assert.strictEqual(box.scrollListeners.length, 0, 'listeners left after the hold');
});

// #1512: Chromium's scroll anchoring puts back the px that a clamp took
// once the page grows again below, a move of the box with the section in
// place that the hold took for someone else's scroll: it let go with the
// section 85 to 443 px off the top. So the hold turns scroll anchoring off
// on the box from its first run, and gives the box its own value back
// however the hold ends, so a reader who took over keeps their place when
// late content arrives above.
test('#1512 the hold turns scroll anchoring off on the box from its first run until it ends', () => {
  const { clock, dls, api } = loadHold();
  const box = fakeBox({ scrollTop: 0 });
  const el = fakeSection(box, 1012, { scrollIntoView(o) { this.scrolls.push(o); box.scrollTo(this.docTop); box.scrollEnd(); } });
  dls.schedule('k', api.aligner(() => ({ box, el })));
  clock.advance(100);
  dls.rerender(); // a re-render during the delay only looks
  clock.advance(199);
  assert.strictEqual(box.style.overflowAnchor, undefined, 'turned off before the first run');
  clock.advance(1);
  assert.strictEqual(box.style.overflowAnchor, 'none');
  clock.advance(500);
  assert.strictEqual(box.style.overflowAnchor, 'none', 'turned back on during the hold');
  clock.advance(5000);
  assert.strictEqual(clock.pending(), 0);
  assert.strictEqual(box.style.overflowAnchor, undefined, 'still off after the hold');
});

for (const [label, end] of [
  ['the reader touches the page', (h) => h.win.fire('touchstart')],
  ['the reader wheels', (h) => h.win.fire('wheel')],
  ['the page is left (reset)', (h) => h.dls.reset()],
  ['another deep link is scheduled', (h) => { h.dls.schedule('other', () => false); h.clock.advance(300); }],
  ['the box is scrolled by someone else', (h, box) => { box.scrollTo(1500); h.clock.advance(250); }],
]) {
  test('#1512 the box gets its own scroll anchoring back when ' + label, () => {
    const h = loadHold();
    const box = fakeBox({ scrollTop: 0, style: { overflowAnchor: 'auto' } });
    const el = fakeSection(box, 1012, { scrollIntoView(o) { this.scrolls.push(o); box.scrollTo(this.docTop); box.scrollEnd(); } });
    h.dls.schedule('k', h.api.aligner(() => ({ box, el })));
    h.clock.advance(550);
    assert.strictEqual(box.style.overflowAnchor, 'none');
    end(h, box);
    assert.strictEqual(h.clock.pending(), 0, 'the hold went on');
    assert.strictEqual(box.style.overflowAnchor, 'auto');
  });
}

// The node page keeps #nodeFullBody across its re-renders, but find() looks
// the box up on every run: a new box gets anchoring off, the old one back.
test('#1512 a new box from find() gets scroll anchoring off and the old one gets it back', () => {
  const { clock, dls, api } = loadHold();
  let box = fakeBox({ scrollTop: 0 });
  const first = box;
  const el = fakeSection(box, 1012, { scrollIntoView(o) { this.scrolls.push(o); } });
  dls.schedule('k', api.aligner(() => ({ box, el })));
  clock.advance(300);
  box = fakeBox({ scrollTop: 0 });
  clock.advance(250);
  assert.strictEqual(first.style.overflowAnchor, undefined);
  assert.strictEqual(box.style.overflowAnchor, 'none');
  dls.reset();
  assert.strictEqual(box.style.overflowAnchor, undefined);
});

test('#1106 aligner does nothing for a missing, hidden or not laid out section', () => {
  const { api } = loadHold();
  const box = fakeBox({ scrollTop: 0 });
  api.aligner(() => ({ box, el: null }))();
  api.aligner(() => null)();
  const hidden = fakeSection(box, 900, { hidden: true });
  api.aligner(() => ({ box, el: hidden }))();
  const none = fakeSection(box, 900, { getClientRects() { return []; } });
  api.aligner(() => ({ box, el: none }))();
  assert.deepStrictEqual(hidden.scrolls.concat(none.scrolls), []);
});

// F6 (review PR#1166): a link to the hash the page is already on fires no
// hashchange, so a second tap did nothing. retap() scrolls instead.
function retapFixture(href, hash, withSection, extra) {
  const scrolled = [];
  const link = { getAttribute: (n) => (n === 'href' ? href : null) };
  const ev = Object.assign({ button: 0, target: { closest: (sel) => (sel === 'a[data-section-link]' ? link : null) }, prevented: false, preventDefault() { this.prevented = true; } }, extra);
  const doc = { getElementById: (id) => (withSection === id ? { scrollIntoView: (o) => scrolled.push([id, o]) } : null) };
  const win = load().win;
  return { ev, scrolled, run: () => win.DeepLinkScroll.retap(ev, { hash, doc }) };
}

test('retap: a tap on a section link to the current hash scrolls to the section and cancels the no-op navigation', () => {
  const f = retapFixture('#/nodes/ab?section=node-antenna', '#/nodes/ab?section=node-antenna', 'node-antenna');
  assert.strictEqual(f.run(), true);
  assert.strictEqual(f.ev.prevented, true);
  assert.strictEqual(JSON.stringify(f.scrolled), JSON.stringify([['node-antenna', { behavior: 'smooth', block: 'start' }]]));
});

test('retap: a link to another hash is left to the router', () => {
  const f = retapFixture('#/nodes/ab?section=node-antenna', '#/nodes/ab?section=node-packets', 'node-antenna');
  assert.strictEqual(f.run(), false);
  assert.strictEqual(f.ev.prevented, false);
  assert.strictEqual(f.scrolled.length, 0);
  const g = retapFixture('#/nodes/ab?section=node-antenna', '#/nodes/cd?section=node-antenna', 'node-antenna');
  assert.strictEqual(g.run(), false, 'another node, same section');
});

test('retap: no section element (or a click elsewhere) is left alone', () => {
  const f = retapFixture('#/nodes/ab?section=node-antenna', '#/nodes/ab?section=node-antenna', null);
  assert.strictEqual(f.run(), false);
  assert.strictEqual(f.ev.prevented, false);
  const win = load().win;
  assert.strictEqual(win.DeepLinkScroll.retap({ target: { closest: () => null }, preventDefault() { throw new Error('x'); } }, { hash: '', doc: {} }), false);
});

// F3 (review PR#1174): a modified click (new tab, new window, download) or
// a middle/right button is the browser's, never a re-tap.
test('retap: a modifier key or a non-primary button is left to the browser', () => {
  const H = '#/nodes/ab?section=node-antenna';
  for (const extra of [{ ctrlKey: true }, { metaKey: true }, { shiftKey: true }, { altKey: true }, { button: 1 }, { button: 2 }]) {
    const f = retapFixture(H, H, 'node-antenna', extra);
    assert.strictEqual(f.run(), false, JSON.stringify(extra));
    assert.strictEqual(f.ev.prevented, false, 'preventDefault on ' + JSON.stringify(extra));
    assert.strictEqual(f.scrolled.length, 0, 'scrolled on ' + JSON.stringify(extra));
  }
});

console.log(`\ntest-deep-link-scroll.js: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
