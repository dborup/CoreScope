/**
 * Docs check (#1030 M1, M2): docs/share-previews.md has an area links section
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

// #1030 M2: the card and its counts are documented, with the Natural
// Earth credit and the card route; "no card yet" is gone.
test('it documents the card, its counts and its credits (M2)', () => {
  const s = areaSection();
  assert.ok(!/no card and no counts/.test(s), 'still says there is no card');
  ['/api/dagi/{layer}/{code}/card.png', 'active / total', 'Natural Earth', 'public domain', 'CC BY 4.0',
    'map.dhm.profile.rateLimitPerMin', 'never starts an analytics pass']
    .forEach((k) => assert.ok(s.includes(k), 'missing ' + JSON.stringify(k)));
  const c = JSON.parse(read('config.example.json')).share.areas._comment;
  assert.ok(c.includes('/api/dagi/{layer}/{code}/card.png') && !c.includes('No card and no counts yet'), 'config comment not updated');
});

// #1030 M4: postnummer links are previewed; "not previewed yet" is gone.
test('it documents postnummer previews and street-postcode groups (M4)', () => {
  const s = areaSection();
  assert.ok(!/not previewed yet|no preview until/i.test(s), 'still says postnummer is not previewed');
  ['/p?postnr=', '7620 Lemvig', '1050–1473 København K', 'postnummer'].forEach((k) => assert.ok(s.includes(k), 'missing ' + JSON.stringify(k)));
  const c = JSON.parse(read('config.example.json')).share.areas._comment;
  assert.ok(c.includes('/p?postnr=') && !/not previewed yet/.test(c), 'config comment not updated for postnummer');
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
