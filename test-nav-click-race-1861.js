#!/usr/bin/env node
/* Guard for #1861: no E2E suite may pick its way into the desktop top nav
 * from one isVisible() of a strip link.
 *
 * The nav's Priority+ layout runs again when /api/stats fills the right side
 * of the bar, which lands after DOMContentLoaded. A link that is inline at
 * that first instant can move into More a moment later, and that is the
 * right layout, not a stuck one (#1861). A suite that read isVisible() of
 * the strip link before the stats and then clicked it waited the whole
 * timeout on a hidden element ("locator.click: Timeout 15000ms exceeded …
 * class="nav-link is-overflow"", test-issue-1598-collision-tooltip-e2e.js).
 *
 * tests/e2e-nav.js openFromNav retries a click that the layout moved, so
 * suites go through it. This guard fails on any test-*.js in the repo root
 * that names a `.nav-links a[data-route=…]` link and asks isVisible() about
 * it within the next two lines, which is the shape of every racing copy.
 *
 * Run: node test-nav-click-race-1861.js
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = __dirname;
// The helper itself, and its guard, which drives a fake page.
const ALLOWED = new Set(['test-nav-open-helper.js', 'test-nav-click-race-1861.js']);
const STRIP = /\.nav-links a\[data-route/;

function offenders(files, read) {
  const out = [];
  files.forEach((f) => {
    if (ALLOWED.has(f)) return;
    const lines = read(f).split('\n');
    lines.forEach((line, i) => {
      if (!STRIP.test(line)) return;
      const near = lines.slice(i, i + 3).join('\n');
      if (/isVisible\(/.test(near)) out.push(f + ':' + (i + 1));
    });
  });
  return out;
}

let passed = 0;
function test(name, fn) { fn(); passed++; console.log('  ✓ ' + name); }

console.log('\n=== #1861 nav click race guard ===\n');

test('the guard finds the racing shape (one line, and a locator read on the next line)', () => {
  const src = {
    'a.js': "if (await page.isVisible('.nav-links a[data-route=\"analytics\"]')) await page.click('x');",
    'b.js': "const link = page.locator('.nav-links a[data-route=\"analytics\"]');\nif (await link.isVisible()) await link.click();",
    'c.js': "await openFromNav(page, 'analytics');\nconst sel = '.nav-links a[data-route=\"x\"]';\n\n\nawait page.isVisible('#other');",
  };
  assert.deepStrictEqual(offenders(Object.keys(src), (f) => src[f]), ['a.js:1', 'b.js:1']);
});

test('no E2E suite reads isVisible() of a strip link to choose strip or More', () => {
  const files = fs.readdirSync(ROOT).filter((f) => /^test-.*\.js$/.test(f));
  const bad = offenders(files, (f) => fs.readFileSync(path.join(ROOT, f), 'utf8'));
  assert.deepStrictEqual(bad, [], 'use openFromNav (tests/e2e-nav.js) instead: ' + bad.join(', '));
});

console.log('\n' + passed + ' passed');
