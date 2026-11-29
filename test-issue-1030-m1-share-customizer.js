/**
 * Unit tests (#1030 M1): the customizer's "Copy link shares a preview"
 * hint names area links when the server previews them
 * (public/customize-v2.js).
 *
 * There is no new switch: terrain.shareLinks covers every /p type.
 * share.areas.enabled stays server-only; /api/config/client says
 * share.areas: true, and the hint then names area links. M1 has no area
 * card, so the hint says "preview", and areas alone show no card look and
 * no palette line.
 *
 *   - areas alone: a Share previews section whose hint names area links
 *     and nothing else, with no card look and no palette line;
 *   - areas with nodes and packets: one switch, the hint names all three
 *     and the plain links once each;
 *   - areas with profile sharing: the hint names both; "map" once;
 *   - areas off: every section exactly as before.
 *
 * Usage: node test-issue-1030-m1-share-customizer.js
 */
'use strict';

const assert = require('assert');
const { loadCustomizer } = require('./tests/customizer-sandbox');

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ✅ ' + name); }
  catch (e) { failed++; console.log('  ❌ ' + name + ': ' + e.message); }
}

const PALETTE_LINE = 'The card is drawn on the server in the operator’s saved palette, not with the colour overrides in this browser.';
const ROLES = ['repeater', 'room', 'sensor'];
const AREAS = { nodes: false, areas: true, card: null };
const NODES = { nodes: true, roles: ROLES, card: { theme: 'light', names: false } };
const ALL = { nodes: true, packets: true, areas: true, roles: ROLES, card: { theme: 'dark', names: true } };
const ALL_NO_AREAS = { nodes: true, packets: true, roles: ROLES, card: { theme: 'dark', names: true } };
const PROFILE_SHARE = { enabled: true, profile: true, share: true, card: { theme: 'dark', names: true } };
const PROFILE_ONLY = { enabled: true, profile: true, share: false };

function load(dhm, share) {
  return loadCustomizer({
    dhm,
    scripts: ['node-share.js'],
    setup: (ctx) => {
      ctx.window.MC_SHARE_CFG = share;
      ctx.window.TerrainProfile = {
        offered: (cfg) => !!(cfg && cfg.enabled === true && cfg.profile === true),
        shareOffered: (cfg) => !!(cfg && cfg.enabled === true && cfg.profile === true && cfg.share === true),
      };
    },
  }).api;
}
const text = (html) => html.replace(/<[^>]+>/g, '');
const shown = (api) => api.renderTerrainSettings() + api.renderShareSection();
const hintOf = (html) => (html.match(/<div class="cust-hint">(Pasted into a chat[^<]*)<\/div>/) || [])[1] || '';

console.log('\n🔗 #1030 M1 — customizer: the share hint names area links\n');

test('areas alone: a Share previews section whose hint names area links only', () => {
  const api = load(null, AREAS);
  const html = api.renderShareSection();
  assert.ok(/Share previews/.test(html), 'no section');
  assert.ok(/id="cv2-terrain-share"/.test(html), 'no switch');
  const t = hintOf(html);
  assert.ok(/an area link \(kommune, landsdel or region\)/.test(t), t);
  assert.ok(/preview/.test(t) && !/card/.test(t), 'M1 has no area card: ' + t);
  assert.ok(/the plain map link/.test(t), t);
  assert.ok(!/node|packet|profile/i.test(t), 'a type the server does not offer: ' + t);
  assert.ok(!/cv2-card-theme|cv2-card-names/.test(html), 'a card look without a card');
  assert.ok(!html.includes(PALETTE_LINE), 'the palette line without a card');
});

test('areas with nodes and packets: one switch, all three named, plain links once each', () => {
  const html = shown(load(null, ALL));
  assert.strictEqual(html.split('id="cv2-terrain-share"').length, 2, 'not exactly one switch');
  const t = hintOf(html);
  assert.ok(/a node link \(repeaters, rooms and sensors\), a packet link \(the packet page and View Path\) or an area link \(kommune, landsdel or region\) shows a preview/.test(t), t);
  assert.ok(/the plain node, packet or map link/.test(t), t);
  assert.strictEqual(html.split(PALETTE_LINE).length, 2, 'the cards still get the palette line');
});

test('areas with profile sharing: "map" is named once', () => {
  const t = hintOf(shown(load(PROFILE_SHARE, AREAS)));
  assert.ok(/a profile link or an area link \(kommune, landsdel or region\)/.test(t), t);
  assert.ok(/the plain map link/.test(t) && !/map or map/.test(t), t);
});

test('areas off: every section exactly as before', () => {
  for (const dhm of [null, PROFILE_ONLY, PROFILE_SHARE]) {
    assert.strictEqual(shown(load(dhm, Object.assign({}, ALL_NO_AREAS, { areas: false }))), shown(load(dhm, ALL_NO_AREAS)), JSON.stringify(dhm));
    assert.strictEqual(shown(load(dhm, Object.assign({}, NODES, { areas: false }))), shown(load(dhm, NODES)), JSON.stringify(dhm));
  }
  assert.strictEqual(load(null, { nodes: false, areas: false, card: null }).renderShareSection(), '');
  assert.ok(!/area/.test(hintOf(shown(load(null, ALL_NO_AREAS)))));
});

test('areas: only a literal true counts', () => {
  assert.strictEqual(load(null, { nodes: false, areas: 'true', card: null }).renderShareSection(), '');
  assert.strictEqual(load(null, { nodes: false, areas: 1, card: null }).renderShareSection(), '');
});

console.log('\n' + passed + ' passed, ' + failed + ' failed\n');
process.exit(failed ? 1 : 0);
