/**
 * Docs check (#1030 M1): docs/share-previews.md has an area links section
 * that names the keys, the switch, the postnummer exception and the cost,
 * config.example.json documents share.areas.enabled (off), and the
 * customizer guide points to the section.
 *
 * Usage: node test-issue-1030-m1-docs.js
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
const read = (f) => fs.readFileSync(path.join(__dirname, f), 'utf8');

function areaSection() {
  const md = read('docs/share-previews.md');
  const at = md.indexOf('\n## Area links');
  assert.ok(at >= 0, 'no "## Area links" section');
  const rest = md.slice(at + 1);
  const next = rest.indexOf('\n## ', 3);
  return next < 0 ? rest : rest.slice(0, next);
}

console.log('\n📄 #1030 M1 — area share previews docs\n');

test('the section names the links, the keys and the switches', () => {
  const s = areaSection();
  ['/p?kommune=', '/p?landsdel=', '/p?dkregion=', '#/map?kommune=', 'share.areas.enabled', 'dagi.enabled',
    'region=', 'postnr', '404', 'og:url', 'branding.siteName', 'Copy link shares a preview']
    .forEach((k) => assert.ok(s.includes(k), 'missing ' + JSON.stringify(k)));
});

test('it says there is no card and no count yet', () => {
  const s = areaSection();
  assert.ok(/no card and no counts/.test(s));
});

test('config.example.json documents share.areas, off', () => {
  const cfg = JSON.parse(read('config.example.json'));
  assert.ok(cfg.share && cfg.share.areas, 'no share.areas block');
  assert.strictEqual(cfg.share.areas.enabled, false);
  const c = cfg.share.areas._comment || '';
  ['/p?kommune=', '/p?dkregion=', 'never region', 'dagi.enabled', 'postnr', 'Off by default'].forEach((k) => assert.ok(c.includes(k), 'comment misses ' + k));
});

test('the customizer guide links the section', () => {
  const g = read('docs/user-guide/customization.md');
  assert.ok(g.includes('share.areas.enabled') && g.includes('../share-previews.md#area-links'));
});

console.log('\n' + passed + ' passed, ' + failed + ' failed\n');
process.exit(failed ? 1 : 0);
