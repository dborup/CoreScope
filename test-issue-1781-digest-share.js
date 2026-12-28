/**
 * Unit tests (#1781): Network Digest share links in the browser.
 *
 *   - window.DigestShare (public/node-share.js), which Copy link on Tools >
 *     Network Digest reads: /p?digest=<scope> only when the server publishes
 *     share.digest and the viewer's "Copy link shares a preview" switch is
 *     on (F4); else the page's own link. Both carry areaMode=link at the
 *     destination, so neither replaces the visitor's saved area (F1).
 *   - the /p handoff in public/index.html: every kind of digest link lands
 *     on the Digest with areaMode=link and at most one DAGI param.
 *   - the customizer's switch hint names Network Digest links when the
 *     server offers them.
 *
 * Real code only: node-share.js with the real terrain-profile.js, the
 * handoff script lifted from index.html, the customizer sandbox.
 *
 * Usage: node test-issue-1781-digest-share.js
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { loadCustomizer } = require('./tests/customizer-sandbox');

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ✅ ' + name); }
  catch (e) { failed++; console.log('  ❌ ' + name + ': ' + e.message); }
}

const SRC = fs.readFileSync(path.join(__dirname, 'public', 'node-share.js'), 'utf8');
const TP_SRC = ['antenna-height.js', 'terrain-profile.js'].map((f) => [f, fs.readFileSync(path.join(__dirname, 'public', f), 'utf8')]);
function load(win) {
  const window = Object.assign({}, win || {});
  const ctx = vm.createContext({ window, URLSearchParams, encodeURIComponent, console });
  TP_SRC.forEach(([f, src]) => vm.runInContext(src, ctx, { filename: f }));
  vm.runInContext(SRC, ctx, { filename: 'node-share.js' });
  return window;
}

const LOC = { origin: 'https://mesh.example', pathname: '/' };
const ON = { nodes: false, digest: true, card: { theme: 'dark', names: true } };
const O = 'https://mesh.example';
const PAGE = O + '/#/tools/network-digest?areaMode=link';

console.log('\n🔗 #1781 — Network Digest share links\n');

test('DigestShare exposes the builder and its gate', () => {
  const DS = load().DigestShare;
  assert.ok(DS, 'no window.DigestShare');
  ['offered', 'key', 'url', 'copyURL', 'previewed'].forEach((f) => assert.strictEqual(typeof DS[f], 'function', f));
  assert.strictEqual(DS.offered(ON), true);
  assert.strictEqual(DS.offered({ digest: 'true' }), false);
  assert.strictEqual(DS.offered(null), false);
});

test('sharing on: the /p link of each scope the server previews', () => {
  const DS = load().DigestShare;
  assert.strictEqual(DS.url(LOC, null, ON, true), O + '/p?digest=dk');
  assert.strictEqual(DS.url(LOC, { param: 'kommune', code: '0751' }, ON, true), O + '/p?digest=kommune:0751');
  assert.strictEqual(DS.url(LOC, { param: 'landsdel', code: '218546' }, ON, true), O + '/p?digest=landsdel:218546');
  assert.strictEqual(DS.url(LOC, { param: 'dkregion', code: '1082' }, ON, true), O + '/p?digest=region:1082');
});

test('F4 off (server or viewer): the page\'s own link, owning its area', () => {
  const DS = load().DigestShare;
  for (const [cfg, viewer] of [[{ digest: false }, true], [null, true], [ON, false], [ON, undefined]]) {
    assert.strictEqual(DS.url(LOC, null, cfg, viewer), PAGE);
    assert.strictEqual(DS.url(LOC, { param: 'kommune', code: '0751' }, cfg, viewer), PAGE + '&kommune=0751');
    assert.strictEqual(DS.url(LOC, { param: 'dkregion', code: '1082' }, cfg, viewer), PAGE + '&dkregion=1082');
  }
});

test('a scope no link carries gives no link; no window or origin ever rides along', () => {
  const DS = load().DigestShare;
  for (const bad of [{ param: 'postnr', code: '8000' }, { param: 'region', code: '1082' }, { param: 'kommune', code: '0751&window=30d' },
    { param: 'kommune', code: '' }, { param: 'kommune', code: '123456789' }, { param: 'constructor', code: '1' }]) {
    assert.strictEqual(DS.key(bad), '', JSON.stringify(bad));
    assert.strictEqual(DS.url(LOC, bad, ON, true), '', JSON.stringify(bad));
    assert.strictEqual(DS.url(LOC, bad, null, true), '', JSON.stringify(bad));
  }
  assert.strictEqual(DS.url(LOC, { param: 'kommune', code: '0751', window: '30d', origin: 'domestic' }, ON, true), O + '/p?digest=kommune:0751');
});

test('copyURL and previewed read the config, the switch and the origin at call time', () => {
  const w = load({ location: LOC, MC_SHARE_CFG: null, SITE_CONFIG: null });
  const k = { param: 'landsdel', code: '218540' };
  assert.strictEqual(w.DigestShare.copyURL(k), PAGE + '&landsdel=218540', 'before the config');
  assert.strictEqual(w.DigestShare.previewed(), false);
  w.MC_SHARE_CFG = ON;
  assert.strictEqual(w.DigestShare.copyURL(k), O + '/p?digest=landsdel:218540', 'config in');
  assert.strictEqual(w.DigestShare.previewed(), true);
  w.SITE_CONFIG = { terrain: { shareLinks: false } };
  assert.strictEqual(w.DigestShare.copyURL(k), PAGE + '&landsdel=218540', 'viewer switch off');
  assert.strictEqual(w.DigestShare.previewed(), false);
});

// ── the /p handoff ──
const html = fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8');
const m = html.match(/<script data-share-handoff>([\s\S]*?)<\/script>/);
function handoff(search) {
  const calls = [];
  const ctx = vm.createContext({
    URLSearchParams,
    location: { pathname: '/p', search, replace: () => {} },
    history: { replaceState: (s, t, u) => calls.push(u) },
  });
  vm.runInContext(m[1], ctx);
  return calls;
}

test('F1: every digest link opens the Digest owning its area (areaMode=link)', () => {
  assert.ok(m, 'no handoff script');
  assert.deepStrictEqual(handoff('?digest=dk'), ['/#/tools/network-digest?areaMode=link']);
  assert.deepStrictEqual(handoff('?digest=kommune:0751&v=abc&fbclid=x'), ['/#/tools/network-digest?areaMode=link&kommune=0751']);
  assert.deepStrictEqual(handoff('?digest=landsdel%3A218546'), ['/#/tools/network-digest?areaMode=link&landsdel=218546']);
  assert.deepStrictEqual(handoff('?digest=region:1082'), ['/#/tools/network-digest?areaMode=link&dkregion=1082']);
});

test('junk digest values open the plain Digest, carrying nothing', () => {
  for (const bad of ['', 'foo', 'kommune:', 'kommune:abc', 'postnr:8000', 'kommune:0751%26window%3D30d', 'kommune:123456789']) {
    assert.deepStrictEqual(handoff('?digest=' + bad), ['/#/tools/network-digest'], bad);
  }
  assert.deepStrictEqual(handoff('?digest=dk&digest=kommune:0751'), ['/#/tools/network-digest']);
});

// ── the customizer ──
function customizer(share) {
  return loadCustomizer({
    dhm: null,
    scripts: ['node-share.js'],
    setup: (ctx) => {
      ctx.window.MC_SHARE_CFG = share;
      ctx.window.TerrainProfile = { offered: () => false, shareOffered: () => false };
    },
  }).api;
}
const hintOf = (h) => (h.match(/<div class="cust-hint">(Pasted into a chat[^<]*)<\/div>/) || [])[1] || '';

test('customizer: digest alone has the switch and a digest hint', () => {
  const h = customizer({ nodes: false, digest: true, card: { theme: 'dark', names: true } }).renderShareSection();
  assert.ok(/id="cv2-terrain-share"/.test(h), 'no switch');
  assert.strictEqual(hintOf(h), 'Pasted into a chat, a Network Digest link (Tools) shows a card of the last 7 days. Off: the plain Network Digest link, without a card.');
});

test('customizer: digest with growth is named with it; without digest it is not named', () => {
  const t = hintOf(customizer({ nodes: false, growth: true, digest: true, card: { theme: 'dark', names: true } }).renderShareSection());
  assert.ok(/a growth link \(Analytics, Growth\) or a Network Digest link \(Tools\) shows a card/.test(t), t);
  assert.ok(/the plain Growth tab or Network Digest link/.test(t), t);
  const before = hintOf(customizer({ nodes: false, growth: true, card: { theme: 'dark', names: true } }).renderShareSection());
  assert.ok(!/Digest/.test(before), before);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
