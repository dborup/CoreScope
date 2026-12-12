/**
 * #1280 — unit tests: Live's feed gives way to a map popup on a short
 * landscape screen, by the one MapChromeFit rule #1273 added.
 *
 * On a landscape phone (740x360) Live's feed covered the left ~120 px of a
 * map popup. The feed is now marked data-map-yield (and not
 * data-map-chrome: as chrome it would be a wall that pushes the popup under
 * the control row, see the PR). MapChromeFit.yieldToPopups, installed once
 * on the Live map, makes it give way while an open popup overlaps it on a
 * short screen; on a taller screen it never does. The mechanism itself
 * (covering, yieldsNow, yieldToPopups, popupRoomAt skipping) is tested in
 * test-issue-1273-map-yield.js; this file pins how Live opts the feed in.
 *
 * The real files are read; nothing is copied.
 *
 * Runs via: node test-issue-1280-map-yield.js
 */
'use strict';
const fs = require('fs');
const path = require('path');
const assert = require('assert');

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ✅ ' + name); }
  catch (e) { failed++; console.log('  ❌ ' + name + ': ' + e.message); }
}

const LIVE_JS = fs.readFileSync(path.join(__dirname, 'public', 'live.js'), 'utf8');
const LIVE_CSS = fs.readFileSync(path.join(__dirname, 'public', 'live.css'), 'utf8');
const attr = (tag, name) => new RegExp('\\s' + name + '(\\s|>|=)').test(tag);

console.log('\n=== #1280 Live feed gives way to a map popup ===\n');

test('public/live.js marks #liveFeed data-map-yield, not data-map-chrome', () => {
  const tag = LIVE_JS.match(/<div[^>]*\bid="liveFeed"[^>]*>/);
  assert.ok(tag, '#liveFeed not found');
  assert.ok(attr(tag[0], 'data-map-yield'), 'no data-map-yield on ' + tag[0]);
  assert.ok(!attr(tag[0], 'data-map-chrome'), 'the feed is data-map-chrome: ' + tag[0]);
});

test('public/live.js installs yieldToPopups on the Live map exactly once', () => {
  const calls = LIVE_JS.match(/MapChromeFit\.yieldToPopups\(map\)/g) || [];
  assert.strictEqual(calls.length, 1, 'yieldToPopups(map) calls: ' + calls.length);
});

test('public/live.css hides the feed while it gives way (not hit-testable)', () => {
  const rule = LIVE_CSS.match(/\.live-feed\[data-map-yielded\]\s*\{([^}]*)\}/);
  assert.ok(rule, 'no .live-feed[data-map-yielded] rule');
  for (const decl of [/visibility:\s*hidden/, /pointer-events:\s*none/, /opacity:\s*0\b/]) {
    assert.ok(decl.test(rule[1]), decl + ' missing in ' + rule[1]);
  }
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
