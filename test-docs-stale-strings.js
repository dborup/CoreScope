/**
 * Docs drift check (#1033): statements the #1033 triage found stale in the
 * user guide must not come back. Each guide lists the patterns that
 * described UI that no longer exists.
 *
 * To cover another guide, add an entry to STALE.
 *
 * Usage: node test-docs-stale-strings.js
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

// file → [pattern, why it is stale]
const STALE = {
  'docs/user-guide/channels.md': [
    // Bold anywhere, or a list or table row that starts with the field name
    // (bold, italic or plain). "observer" alone is a normal word in this guide.
    [/\*\*Observer\*\*|^\s*[-*|]\s*\**Observer\**\s*[|—:–-]/, 'a message has no single "Observer" field; the details line shows "N observers"'],
  ],
  'docs/user-guide/nodes.md': [
    [/Advert count/i, 'the column is "Adverts"'],
    // Word-bounded, so the config key healthThresholds.infraSilentHours still passes.
    [/\bDegraded\b/i, 'the status is only Active or Stale'],
    [/\bSilent\b/i, 'the status is only Active or Stale'],
  ],
  'docs/user-guide/customization.md': [
    [/Tools → Customization/, 'the customizer opens from the Customize (palette) button, or More → Customize on a phone'],
    [/Export JSON|Import JSON/, 'the Export tab buttons are Download JSON, Import File and Copy'],
    [/Reset to Defaults/, 'the button is "Reset All Customizations"'],
    [/yellow \(degraded\)/i, 'the status colours are labelled Healthy, Warning and Error'],
  ],
  // Home still says Active / Degraded / Silent (roles.js getHealthLabel), so
  // only the old card contents are stale here.
  'docs/user-guide/getting-started.md': [
    [/SNR, hops/i, 'the My Mesh card shows All traffic · 24 h, Direct observers and Direct SNR; hops are only in Full health'],
  ],
};

// Returns "line N: text" for every line of md that matches re.
function hits(md, re) {
  return md.split('\n')
    .map((line, i) => (re.test(line) ? 'line ' + (i + 1) + ': ' + line.trim() : null))
    .filter(Boolean);
}

console.log('\n📄 #1033 — stale statements stay out of the user guide\n');

test('the checker finds a stale string and skips the config key', () => {
  assert.deepStrictEqual(hits('a\n| 🟡 Degraded | x |', /\bDegraded\b/i), ['line 2: | 🟡 Degraded | x |']);
  assert.deepStrictEqual(hits('`healthThresholds.infraSilentHours`', /\bSilent\b/i), []);
});

test('the Observer check catches the list and table forms', () => {
  const re = STALE['docs/user-guide/channels.md'][0][0];
  for (const line of [
    '- **Observer** — which observer captured it',
    '| Observer | Which observer captured it |',
    '| **Observer** | Which observer captured it |',
    '- *Observer*: which observer captured it',
  ]) assert.deepStrictEqual(hits(line, re), ['line 1: ' + line], line);
  for (const line of ['| **N observers** | How many observers heard it |', 'the observer that heard it'])
    assert.deepStrictEqual(hits(line, re), [], line);
});

for (const [file, patterns] of Object.entries(STALE)) {
  const md = fs.readFileSync(path.join(__dirname, file), 'utf8');
  for (const [re, why] of patterns) {
    test(file + ' has no ' + re, () => {
      const found = hits(md, re);
      assert.strictEqual(found.length, 0, why + '\n      ' + found.join('\n      '));
    });
  }
}

console.log('\n' + passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
