/**
 * #1033 C: the Live feed holds still while a mouse is over it.
 *
 * Unit test of createFeedHold() from public/live.js, run in a vm sandbox
 * (the real function, extracted from the source), plus checks that live.js
 * wires it: the packet path holds feed work, only a mouse pointer freezes,
 * leaving releases, and a rebuild drops the held work it already contains.
 *
 * The browser behaviour is covered by test-1033-live-feed-hover-e2e.js.
 *
 * Usage: node test-1033-live-feed-hold.js
 */
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');

let passed = 0, failed = 0;
function assert(cond, msg) {
  if (cond) { passed++; console.log('  ✅ ' + msg); }
  else { failed++; console.error('  ❌ ' + msg); }
}

const src = fs.readFileSync(path.join(__dirname, 'public/live.js'), 'utf8');

function extractFn(name) {
  const re = new RegExp('\\n  function\\s+' + name + '\\s*\\([^)]*\\)\\s*\\{[\\s\\S]*?\\n  \\}');
  const m = src.match(re);
  return m ? m[0] : null;
}

const holdSrc = extractFn('createFeedHold');
assert(holdSrc != null, 'live.js defines createFeedHold()');
const ctx = {};
vm.createContext(ctx);
if (holdSrc) vm.runInContext(holdSrc + '\nthis.createFeedHold = createFeedHold;', ctx);
const createFeedHold = ctx.createFeedHold || function () { throw new Error('createFeedHold missing'); };

function safe(name, fn) {
  try { fn(); } catch (e) { failed++; console.error('  ❌ ' + name + ': ' + e.message); }
}

safe('not frozen', () => {
  const h = createFeedHold(5);
  assert(h.frozen === false, 'a new hold is not frozen');
  assert(h.hold('a', [1]) === false, 'hold() refuses work while not frozen (the caller renders it now)');
  assert(h.count() === 0, 'nothing counted while not frozen');
});

safe('frozen: hold, count, release in order', () => {
  const h = createFeedHold(5);
  h.freeze();
  assert(h.frozen === true, 'freeze() freezes');
  assert(h.hold('a', ['a1']) === true, 'hold() takes work while frozen');
  h.hold('b', ['b1']);
  h.hold('a', ['a2']);
  h.hold(null, ['x']);
  assert(h.count() === 2, 'count() is the distinct new keys (a, b); a repeat and a null key add none, got ' + h.count());
  assert(h.overflowed() === false, 'no overflow under the cap');
  const out = h.release();
  assert(h.frozen === false, 'release() unfreezes');
  assert(JSON.stringify(out.calls) === JSON.stringify([['a1'], ['b1'], ['a2'], ['x']]), 'release() hands back every held call in arrival order');
  assert(out.overflow === false, 'release() reports no overflow');
  assert(h.count() === 0 && h.release().calls.length === 0, 'release() empties the hold');
});

safe('bounded', () => {
  const h = createFeedHold(3);
  h.freeze();
  for (let i = 0; i < 10; i++) h.hold('k' + i, [i]);
  assert(h.count() === 3, 'the counted keys are capped at max, got ' + h.count());
  assert(h.overflowed() === true, 'overflowed() is true once more than max calls arrive');
  const out = h.release();
  assert(out.calls.length === 3, 'at most max calls are kept, got ' + out.calls.length);
  assert(JSON.stringify(out.calls) === JSON.stringify([[7], [8], [9]]), 'the newest calls are kept');
  assert(out.overflow === true, 'release() reports the overflow so the caller rebuilds once');
  h.freeze();
  h.hold('z', [0]);
  assert(h.overflowed() === false, 'a new freeze starts without overflow');
});

safe('drop', () => {
  const h = createFeedHold(3);
  h.freeze();
  for (let i = 0; i < 5; i++) h.hold('k' + i, [i]);
  h.drop();
  assert(h.frozen === true, 'drop() keeps the freeze (the pointer is still over the feed)');
  assert(h.count() === 0 && h.overflowed() === false, 'drop() clears the held work and the overflow');
  assert(h.release().calls.length === 0, 'nothing left to release after drop()');
});

// Wiring in live.js.
assert(/feedHold\.hold\(/.test(src), 'the packet path offers its feed work to feedHold.hold()');
assert(/pointerType\s*!==?\s*'mouse'/.test(src), 'only a mouse pointer freezes the feed (touch and pen do not)');
assert(/addEventListener\('pointerleave'/.test(src), 'leaving the feed releases it');
const rebuild = extractFn('rebuildFeedList') || '';
assert(/feedHold\.drop\(\)/.test(rebuild), 'rebuildFeedList() drops held work (it redraws from the VCR buffer, which holds it)');
assert(/id="liveFeedHeld"/.test(src), 'the feed header has the "N new" counter');

console.log('\n' + passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
