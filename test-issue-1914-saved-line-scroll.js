#!/usr/bin/env node
/* #1914 — after Save on the owner's station card, the card above "Saved."
 * is drawn again once /station answers, and the line is shown again if the
 * card pushed it under the bottom nav (review PR#1095 F7). On a slow line
 * that answer is late: the line is shown again only while the reader has
 * not scrolled since it appeared, or it was in view at their last scroll.
 *
 * Unit test of AntennaClaims.watchSavedLine(line, doc) in the REAL
 * public/antenna-claims.js (vm context, fake line and document):
 *   - no scroll: wanted;
 *   - a scroll that leaves the line out of view (under the top bar's or the
 *     bottom nav's scroll margin, or off screen): not wanted;
 *   - the line in view at the last scroll: wanted;
 *   - a scroll of an element that does not hold the line: not counted;
 *   - not the reader's: an event that does not move the box, and a box
 *     that got shorter clamping its scroll to its new end (the section is
 *     drawn again on Save); a reader's scroll to the very end counts;
 *   - #1967: not the reader either: the browser keeping its place (scroll
 *     anchoring), a scroll by as much as the box got taller or shorter;
 *     the reader wins every doubt: a scroll unlike the change (theirs in
 *     the same frame, or a part below the view grown too), and any scroll
 *     after their wheel, pointer, mouse button, touch or key (smooth or
 *     momentum scrolling, a scrollbar, a browser without scroll anchoring)
 *     counts; 1 px of play for a fractional scrollTop, not 2;
 *   - stop() takes the capture listeners off.
 * The page side is covered by test-1306-owner-edit-e2e.js (a late /station
 * after Save, desktop and phone) and test-1018-m2d-station-e2e.js (F7).
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const MARGINS = { scrollMarginTop: '52px', scrollMarginBottom: '64px' };
function load() {
  const ctx = { console, Promise, Math, JSON, Object, Array, String, Number, Date, isFinite, parseFloat, encodeURIComponent, URLSearchParams,
    setTimeout, clearTimeout, innerHeight: 560, getComputedStyle: () => MARGINS, document: { addEventListener() {}, removeEventListener() {} } };
  ctx.window = ctx;
  vm.createContext(ctx);
  // antenna-claims.js and the files index.html loads before it that it reads.
  for (const name of ['antenna-height.js', 'admin-key.js', 'hardware.js', 'station-photos.js', 'antenna-claims.js']) {
    const f = path.join(__dirname, 'public', name);
    vm.runInContext(fs.readFileSync(f, 'utf8'), ctx, { filename: f });
  }
  return ctx;
}
const W = load();
const AC = W.AntennaClaims;

// A scroll box: scrollTop, and how far it can scroll (max).
function box(top, max, holds) {
  return { scrollTop: top, clientHeight: 500, get scrollHeight() { return this.max + 500; }, max, parentElement: null, contains: holds };
}
// A document that records its listeners, and fires a scroll on a target.
// Its scrolling element holds every line, as <html> does.
function fakeDoc() {
  const ls = [];
  return {
    ls,
    scrollingElement: box(0, 3000, () => true),
    addEventListener(type, fn, opts) { ls.push({ type, fn, capture: !!(opts && (opts === true || opts.capture)) }); },
    removeEventListener(type, fn, opts) {
      const capture = !!(opts && (opts === true || opts.capture));
      const i = ls.findIndex((l) => l.type === type && l.fn === fn && l.capture === capture);
      if (i >= 0) ls.splice(i, 1);
    },
    scroll(target) { this.fire('scroll', target); },
    fire(type, target) { ls.filter((l) => l.type === type).forEach((l) => l.fn({ type, target: target === undefined ? this : target })); },
  };
}
// The line, at `top` px from the top of the viewport, 20 px tall.
function fakeLine(parent) {
  const line = { top: 300, parentElement: parent || null, getBoundingClientRect() { return { top: this.top, bottom: this.top + 20 }; } };
  return line;
}
// A scroll of a box: the box moves to `to`, then the event fires.
function scrollTo(doc, b, to) { b.scrollTop = to; doc.scroll(b === doc.scrollingElement ? doc : b); }
const other = { contains: () => false, scrollTop: 5, scrollHeight: 900, clientHeight: 500 };

const tests = [];
function test(name, fn) { tests.push({ name, fn }); }

test('watchSavedLine is exported', () => {
  assert.strictEqual(typeof AC.watchSavedLine, 'function');
});

test('no scroll since Save: the line is wanted, wherever it is', () => {
  const doc = fakeDoc(), line = fakeLine();
  const w = AC.watchSavedLine(line, doc);
  line.top = 2000;
  assert.strictEqual(w.wanted(), true);
});

test('scrolled away (the document): not wanted', () => {
  const doc = fakeDoc(), line = fakeLine();
  doc.scrollingElement.scrollTop = 1200;
  const w = AC.watchSavedLine(line, doc);
  line.top = 900; scrollTo(doc, doc.scrollingElement, 0);
  assert.strictEqual(w.wanted(), false);
});

test('scrolled, the line in view at the last scroll: wanted; scrolled on out of view: not', () => {
  const doc = fakeDoc();
  const page = box(800, 2000, () => true);
  const line = fakeLine(page);
  const w = AC.watchSavedLine(line, doc);
  line.top = 200; scrollTo(doc, page, 900);
  assert.strictEqual(w.wanted(), true);
  line.top = -300; scrollTo(doc, page, 1400);
  assert.strictEqual(w.wanted(), false);
  line.top = 100; scrollTo(doc, doc.scrollingElement, 50);
  assert.strictEqual(w.wanted(), true, 'back in view');
});

test('under the top bar or the bottom nav (their scroll margins) is out of view', () => {
  const doc = fakeDoc(), line = fakeLine(), se = doc.scrollingElement;
  const w = AC.watchSavedLine(line, doc);
  line.top = 40; scrollTo(doc, se, 10);              // top 40 < 52
  assert.strictEqual(w.wanted(), false, 'under the top bar');
  line.top = 52; scrollTo(doc, se, 20);              // 52..72, clear
  assert.strictEqual(w.wanted(), true, 'just clear of the top bar');
  line.top = 480; scrollTo(doc, se, 30);             // bottom 500 > 560-64
  assert.strictEqual(w.wanted(), false, 'under the bottom nav');
  line.top = 476; scrollTo(doc, se, 40);             // bottom 496 = 560-64
  assert.strictEqual(w.wanted(), true, 'just clear of the bottom nav');
});

test('a scroll of something that does not hold the line is not counted', () => {
  const doc = fakeDoc(), line = fakeLine();
  const w = AC.watchSavedLine(line, doc);
  line.top = 2000; other.scrollTop = 99; doc.scroll(other); doc.scroll(null);
  assert.strictEqual(w.wanted(), true);
});

test('not the reader: an event with no move, and a shorter box clamping its scroll to its new end', () => {
  const doc = fakeDoc();
  const page = box(1685, 2579, () => true);
  const line = fakeLine(page);
  line.top = -320;
  // The section was drawn again: the box is shorter, its scroll clamped.
  page.max = 1242;
  const w = AC.watchSavedLine(line, doc);
  scrollTo(doc, page, 1242);                         // 1685 -> 1242, its new end
  assert.strictEqual(w.wanted(), true, 'a clamp is not a scroll');
  doc.scroll(page);                                  // no move
  assert.strictEqual(w.wanted(), true, 'an event with no move is not a scroll');
  page.max = 1000; scrollTo(doc, page, 1000);        // shorter again
  assert.strictEqual(w.wanted(), true, 'a second clamp is not a scroll');
});

test('the reader\'s scroll to the very end, or up from it, counts', () => {
  const doc = fakeDoc();
  const page = box(300, 1242, () => true);
  const line = fakeLine(page);
  const w = AC.watchSavedLine(line, doc);
  line.top = -500; scrollTo(doc, page, 1242);        // down to the end
  assert.strictEqual(w.wanted(), false, 'down to the end');
  const w2 = AC.watchSavedLine(line, doc);
  line.top = -400; scrollTo(doc, page, 1100);        // up from the end
  assert.strictEqual(w2.wanted(), false, 'up from the end');
});

test('#1967 not the reader: the box grew above the view and its scroll moved by as much (scroll anchoring)', () => {
  // As measured at 1280x800: after Save the section is drawn again with
  // the line above the top (-264 px, box at 1235 of 1235); the change log
  // drawn under the line makes the section 56 px taller and the browser
  // moves the scroll down by as much (1235 -> 1291) to keep its place.
  const doc = fakeDoc();
  const page = box(1235, 1235, () => true);
  const line = fakeLine(page);
  line.top = -264;
  const w = AC.watchSavedLine(line, doc);
  page.max += 56; line.top = -320; scrollTo(doc, page, 1291);
  assert.strictEqual(w.wanted(), true, 'an anchoring scroll is not the reader\'s');
  page.max += 250; scrollTo(doc, page, 1541);        // the card drawn above
  assert.strictEqual(w.wanted(), true, 'a second anchoring scroll is not the reader\'s');
  // Away from the box's end, so the clamp rule does not apply: a part
  // above the view got shorter, and the browser moved up by as much.
  const doc2 = fakeDoc();
  const page2 = box(1235, 3000, () => true);
  const line2 = fakeLine(page2);
  line2.top = -264;
  const w2 = AC.watchSavedLine(line2, doc2);
  page2.max -= 30; line2.top = -234; scrollTo(doc2, page2, 1205);
  assert.ok(page2.scrollTop < page2.max - 1, 'not a clamp');
  assert.strictEqual(w2.wanted(), true, 'nor one up for a part above that got shorter');
  // Two parts above the view drawn in one frame (the owners line +40 and
  // the badges +16): one event, the scroll moved by their sum.
  page2.max += 40 + 16; line2.top = -290; scrollTo(doc2, page2, 1261);
  assert.strictEqual(w2.wanted(), true, 'nor one for two parts above grown in one frame');
});

test('#1967 the anchoring rule allows 1 px (a fractional scrollTop), not 2', () => {
  for (const [moved, want] of [[57, true], [55, true], [58, false], [54, false]]) {
    const doc = fakeDoc();
    const page = box(1235, 3000, () => true);
    const line = fakeLine(page);
    line.top = -264;
    const w = AC.watchSavedLine(line, doc);
    page.max += 56; line.top = -264 - moved; scrollTo(doc, page, 1235 + moved);
    assert.strictEqual(w.wanted(), want, '+56 px taller, moved ' + moved);
  }
});

test('#1967 the reader\'s scroll still counts: no change of height, or a move unlike the change', () => {
  const doc = fakeDoc();
  const page = box(1235, 3000, () => true);
  const line = fakeLine(page);
  line.top = 300;
  const w = AC.watchSavedLine(line, doc);
  line.top = -400; scrollTo(doc, page, 1935);        // the reader, height unchanged
  assert.strictEqual(w.wanted(), false, 'a plain scroll away');
  const w2 = AC.watchSavedLine(line, doc);
  page.max += 56; line.top = -600; scrollTo(doc, page, 2135); // +200 while +56 taller
  assert.strictEqual(w2.wanted(), false, 'a scroll larger than the growth (the reader in the same frame)');
  const w3 = AC.watchSavedLine(line, doc);
  page.max += 96; line.top = -656; scrollTo(doc, page, 2191); // +56 above the view, +40 below it, anchored by 56
  assert.strictEqual(w3.wanted(), false, 'in doubt (a part below grew too) the scroll is the reader\'s');
});

test('#1967 after the reader\'s wheel, pointer, mouse button, touch or key every scroll counts, also one by as much as the box grew', () => {
  for (const type of ['wheel', 'pointerdown', 'mousedown', 'touchstart', 'keydown']) {
    const doc = fakeDoc();
    const page = box(1235, 1235, () => true);
    const line = fakeLine(page);
    line.top = 300;
    const w = AC.watchSavedLine(line, doc);
    // A part below the view grew without a scroll event (no anchoring, as
    // in Safari, or a smooth scroll's later step); the reader then scrolls
    // by exactly as much.
    page.max += 100;
    doc.fire(type);
    line.top = -100; scrollTo(doc, page, 1335);
    assert.strictEqual(w.wanted(), false, type + ': the reader\'s scroll counts');
  }
});

test('capture listeners while watching (scroll, and the reader\'s input, #1967); stop() takes them off', () => {
  const doc = fakeDoc(), line = fakeLine();
  const w = AC.watchSavedLine(line, doc);
  assert.deepStrictEqual(doc.ls.map((l) => l.type + ':' + l.capture), ['scroll:true', 'wheel:true', 'pointerdown:true', 'mousedown:true', 'touchstart:true', 'keydown:true']);
  w.stop();
  assert.strictEqual(doc.ls.length, 0);
  line.top = 2000; scrollTo(doc, doc.scrollingElement, 700);
  assert.strictEqual(w.wanted(), true, 'a scroll after stop() is not seen');
});

let passed = 0, failed = 0;
for (const { name, fn } of tests) {
  try { fn(); passed++; console.log('  ✅ ' + name); }
  catch (e) { failed++; console.log('  ❌ ' + name + ': ' + e.message); }
}
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
