/**
 * Unit tests (#1030 M3): the area share link builder, window.AreaShare in
 * public/node-share.js, which the DAGI control's Share button reads.
 *
 * It hands out /p?kommune=, /p?landsdel= or /p?dkregion= only when all of
 * these hold, and the plain #/map?<param>=<code> link otherwise:
 *   - the server publishes share.areas (share.areas.enabled is on);
 *   - the layer is one /p previews (postnummer waits for M4);
 *   - the code is 1-8 ASCII digits (the only form /p accepts);
 *   - the viewer has not turned "Copy link shares a preview" off
 *     (terrain.shareLinks, the switch every card type shares).
 *
 * public/node-share.js runs in a vm with the real terrain-profile.js.
 *
 * Usage: node test-issue-1030-m3-area-share.js
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ✅ ' + name); }
  catch (e) { failed++; console.log('  ❌ ' + name + ': ' + e.message); }
}

const SRC = fs.readFileSync(path.join(__dirname, 'public', 'node-share.js'), 'utf8');
const TP_SRC = ['antenna-height.js', 'terrain-profile.js'].map((f) => [f, fs.readFileSync(path.join(__dirname, 'public', f), 'utf8')]);
function load(win, opts) {
  const window = Object.assign({}, win || {});
  const ctx = vm.createContext({ window, URLSearchParams, encodeURIComponent, console });
  if (!(opts && opts.noTerrain)) TP_SRC.forEach(([f, src]) => vm.runInContext(src, ctx, { filename: f }));
  vm.runInContext(SRC, ctx, { filename: 'node-share.js' });
  return window;
}

const LOC = { origin: 'https://mesh.example', pathname: '/' };
const ON = { nodes: false, areas: true, card: { theme: 'dark', names: true } };
const O = 'https://mesh.example';

console.log('\n🔗 #1030 M3 — area share links\n');

test('the module exposes AreaShare with the builder and its gates', () => {
  const w = load();
  assert.ok(w.AreaShare, 'no window.AreaShare');
  ['offered', 'previewed', 'url', 'copyURL'].forEach((f) => assert.strictEqual(typeof w.AreaShare[f], 'function', f));
});

test('each previewed layer, sharing on: the /p link with its own key', () => {
  const AS = load().AreaShare;
  assert.strictEqual(AS.url(LOC, 'kommune', '0665', ON, true), O + '/p?kommune=0665');
  assert.strictEqual(AS.url(LOC, 'landsdel', '218546', ON, true), O + '/p?landsdel=218546');
  assert.strictEqual(AS.url(LOC, 'dkregion', '1082', ON, true), O + '/p?dkregion=1082');
  // #1030 M4: postnummer too, a street-postcode member by its own code
  // (the server canonicalises it to the group).
  assert.strictEqual(AS.url(LOC, 'postnr', '7620', ON, true), O + '/p?postnr=7620');
  assert.strictEqual(AS.url(LOC, 'postnr', '1051', ON, true), O + '/p?postnr=1051');
});

test('every DAGI key /p takes is previewed (#1030 M4), and nothing else', () => {
  const AS = load().AreaShare;
  ['kommune', 'landsdel', 'dkregion', 'postnr'].forEach((p) => assert.strictEqual(AS.previewed(p), true, p));
  ['region', '', null, undefined, 'toString', '__proto__'].forEach((p) => assert.strictEqual(AS.previewed(p), false, String(p)));
});

test('share.areas off (no share block, areas false or absent): the plain map link', () => {
  const AS = load().AreaShare;
  [null, undefined, {}, { nodes: true, packets: true }, { areas: false }, { areas: 'true' }, { areas: 1 }].forEach((cfg) => {
    assert.strictEqual(AS.url(LOC, 'kommune', '0665', cfg, true), O + '/#/map?kommune=0665', JSON.stringify(cfg));
  });
  assert.strictEqual(AS.offered({ areas: true }), true);
  assert.strictEqual(AS.offered({ areas: false }), false);
  assert.strictEqual(AS.offered(null), false);
});

test('the viewer switch off: the plain map link', () => {
  const AS = load().AreaShare;
  [false, undefined, 'true', 1].forEach((v) => {
    assert.strictEqual(AS.url(LOC, 'dkregion', '1082', ON, v), O + '/#/map?dkregion=1082', String(v));
  });
});

test('a code /p would refuse (not 1-8 digits) or an unknown key: the plain link, encoded', () => {
  const AS = load().AreaShare;
  assert.strictEqual(AS.url(LOC, 'kommune', '06a5', ON, true), O + '/#/map?kommune=06a5');
  assert.strictEqual(AS.url(LOC, 'kommune', '123456789', ON, true), O + '/#/map?kommune=123456789');
  assert.strictEqual(AS.url(LOC, 'kommune', '', ON, true), O + '/#/map?kommune=');
  assert.strictEqual(AS.url(LOC, 'kommune', '1&x=<b>', ON, true), O + '/#/map?kommune=1%26x%3D%3Cb%3E');
  assert.strictEqual(AS.url(LOC, 'region', '1082', ON, true), O + '/#/map?region=1082');
});

test('copyURL reads the config, the switch and the origin at call time', () => {
  const w = load({ location: LOC, MC_SHARE_CFG: null, SITE_CONFIG: null });
  const sel = { param: 'kommune', code: '0665' };
  assert.strictEqual(w.AreaShare.copyURL(sel), O + '/#/map?kommune=0665', 'before the config');
  w.MC_SHARE_CFG = ON;
  assert.strictEqual(w.AreaShare.copyURL(sel), O + '/p?kommune=0665', 'config in');
  w.SITE_CONFIG = { terrain: { shareLinks: false } };
  assert.strictEqual(w.AreaShare.copyURL(sel), O + '/#/map?kommune=0665', 'viewer switch off');
  w.SITE_CONFIG = { terrain: { shareLinks: true } };
  assert.strictEqual(w.AreaShare.copyURL({ param: 'postnr', code: '7620' }), O + '/p?postnr=7620', 'postnr (#1030 M4)');
  w.location = { origin: 'http://localhost:13700' };
  assert.strictEqual(w.AreaShare.copyURL(sel), 'http://localhost:13700/p?kommune=0665', 'origin read at call time');
});

test('without TerrainProfile there is no preview link (fail closed, as NodeShare)', () => {
  const w = load({ location: LOC, MC_SHARE_CFG: ON }, { noTerrain: true });
  assert.strictEqual(w.AreaShare.copyURL({ param: 'kommune', code: '0665' }), O + '/#/map?kommune=0665');
});

console.log('\n' + passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
