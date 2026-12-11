/**
 * Docs check (#1033 item 9, D2): docs/user-guide/map.md no longer carries
 * the stale statements the triage listed for it:
 *   - the controls panel opened with the ⚙️ button (it is open on a
 *     desktop; ⚙️ hides and shows it);
 *   - the Small / Medium / Large byte-size filter (now 1-byte, 2-byte,
 *     3-byte);
 *   - the degraded and silent statuses (now Active and Stale);
 *   - "Show Route" in a node popup (gone; a packet's route opens from
 *     "View route on map").
 * Links are checked by test-docs-links.js (#1277), not here.
 *
 * Usage: node test-issue-1033-map-guide-stale.js
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ✅ ' + name); }
  catch (e) { failed++; console.log('  ❌ ' + name + ': ' + e.message); }
}

const FILE = 'docs/user-guide/map.md';
const lines = fs.readFileSync(path.join(__dirname, FILE), 'utf8').split('\n');

// absent fails with every line of the guide that matches re.
function absent(re) {
  const hits = [];
  lines.forEach((l, i) => { if (re.test(l)) hits.push(FILE + ':' + (i + 1) + ': ' + l.trim()); });
  assert.deepStrictEqual(hits, [], 'stale text:\n      ' + hits.join('\n      '));
}

console.log('\n📄 #1033 D2 — Map guide stale strings\n');

test('the controls panel is not "opened with the ⚙️ button"', () => {
  absent(/\bopens? the (?:map )?controls(?: panel)? (?:with|using|via) the ⚙/i);
});

test('no Small / Medium / Large byte-size filter', () => {
  absent(/\bsmall\s*(?:,|\/|or|and)\s*medium\b/i);
});

test('no degraded or silent status', () => {
  absent(/\b(?:degraded|silent)\b/i);
});

test('no "Show Route" in a node popup', () => {
  absent(/\bshow route\b/i);
});

console.log('\n' + passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
