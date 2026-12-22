/**
 * Unit tests (#1038 M4): growth share links in the browser.
 *
 *   - window.GrowthShare (public/node-share.js), which the Growth tab's Share
 *     button reads: /p?growth=<YYYY-MM>[&scope=…] only when the server
 *     publishes share.growth, the month is YYYY-MM, the scope is all,
 *     region:<code> or area:<code>, and the viewer's "Copy link shares a
 *     preview" switch is on; else the plain #/analytics?tab=growth link.
 *   - the /p handoff in public/index.html: /p?growth= lands on
 *     #/analytics?tab=growth, carrying a well-formed scope and nothing else.
 *   - the customizer's switch hint names growth links when the server
 *     offers them, and shows the card look and the palette line.
 *
 * Real code only: node-share.js with the real terrain-profile.js, the
 * handoff script lifted from index.html, the customizer sandbox.
 *
 * Usage: node test-1038-growth-share.js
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
const ON = { nodes: false, growth: true, card: { theme: 'dark', names: true } };
const O = 'https://mesh.example';
const PLAIN = O + '/#/analytics?tab=growth';

console.log('\n🔗 #1038 M4 — growth share links\n');

test('GrowthShare exposes the builder and its gate', () => {
  const GS = load().GrowthShare;
  assert.ok(GS, 'no window.GrowthShare');
  ['offered', 'url', 'copyURL'].forEach((f) => assert.strictEqual(typeof GS[f], 'function', f));
  assert.strictEqual(GS.offered(ON), true);
  assert.strictEqual(GS.offered({ growth: 'true' }), false);
  assert.strictEqual(GS.offered(null), false);
});

test('sharing on: the /p link of the month, the whole network without a scope key', () => {
  const GS = load().GrowthShare;
  assert.strictEqual(GS.url(LOC, '2026-11', 'all', ON, true), O + '/p?growth=2026-11');
  assert.strictEqual(GS.url(LOC, '2026-12', '', ON, true), O + '/p?growth=2026-12');
  assert.strictEqual(GS.url(LOC, '2026-12', null, ON, true), O + '/p?growth=2026-12');
});

test('a scope (M3 passes one) rides along, encoded', () => {
  const GS = load().GrowthShare;
  assert.strictEqual(GS.url(LOC, '2026-11', 'area:0851', ON, true), O + '/p?growth=2026-11&scope=area%3A0851');
  assert.strictEqual(GS.url(LOC, '2026-11', 'region:1081', ON, true), O + '/p?growth=2026-11&scope=region%3A1081');
});

test('the plain link: share.growth off, the viewer switch off, a bad month or scope', () => {
  const GS = load().GrowthShare;
  assert.strictEqual(GS.url(LOC, '2026-11', 'all', { growth: false }, true), PLAIN);
  assert.strictEqual(GS.url(LOC, '2026-11', 'all', null, true), PLAIN);
  assert.strictEqual(GS.url(LOC, '2026-11', 'all', ON, false), PLAIN);
  assert.strictEqual(GS.url(LOC, '2026-11', 'all', ON, undefined), PLAIN);
  for (const bad of ['2026-13', '2026-00', '2026-1', '26-11', '', null, '2026-11&x=1', '2026-11\n']) {
    assert.strictEqual(GS.url(LOC, bad, 'all', ON, true), PLAIN, String(bad));
  }
  for (const bad of ['bogus', 'area:', 'area:abc', 'area:123456789', 'kommune:0851', 'area:0851&x']) {
    assert.strictEqual(GS.url(LOC, '2026-11', bad, ON, true), PLAIN, bad);
  }
  // The plain link keeps a good scope.
  assert.strictEqual(GS.url(LOC, '2026-11', 'area:0851', { growth: false }, true), PLAIN + '&scope=area%3A0851');
});

test('copyURL reads the config, the switch and the origin at call time', () => {
  const w = load({ location: LOC, MC_SHARE_CFG: null, SITE_CONFIG: null });
  assert.strictEqual(w.GrowthShare.copyURL('2026-11', 'all'), PLAIN, 'before the config');
  w.MC_SHARE_CFG = ON;
  assert.strictEqual(w.GrowthShare.copyURL('2026-11', 'all'), O + '/p?growth=2026-11', 'config in');
  w.SITE_CONFIG = { terrain: { shareLinks: false } };
  assert.strictEqual(w.GrowthShare.copyURL('2026-11', 'all'), PLAIN, 'viewer switch off');
  w.SITE_CONFIG = { terrain: { shareLinks: true } };
  assert.strictEqual(w.GrowthShare.copyURL('2026-11', 'all'), O + '/p?growth=2026-11', 'switch back on');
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

test('/p?growth= opens the Growth tab, carrying a good scope and nothing else', () => {
  assert.ok(m, 'no handoff script');
  assert.deepStrictEqual(handoff('?growth=2026-11'), ['/#/analytics?tab=growth']);
  assert.deepStrictEqual(handoff('?growth=2026-11&scope=area:0851&v=1&fbclid=x'), ['/#/analytics?tab=growth&scope=area:0851']);
  assert.deepStrictEqual(handoff('?growth=2026-11&scope=region%3A1081'), ['/#/analytics?tab=growth&scope=region:1081']);
  for (const bad of ['bogus', 'area:', 'area:0851%26x%3D1', 'area:0851%0A', '%3Cscript%3E', 'area:123456789']) {
    assert.deepStrictEqual(handoff('?growth=2026-11&scope=' + bad), ['/#/analytics?tab=growth'], bad);
  }
  // Junk months still land on the tab.
  assert.deepStrictEqual(handoff('?growth=%3Cscript%3E'), ['/#/analytics?tab=growth']);
});

test('the other handoffs are unchanged', () => {
  assert.deepStrictEqual(handoff('?kommune=0665'), ['/#/map?kommune=0665']);
  assert.deepStrictEqual(handoff('?node=' + 'a'.repeat(64)), ['/#/nodes/' + 'a'.repeat(64)]);
  assert.deepStrictEqual(handoff('?profile=1,2,3,4'), ['/#/map?profile=1%2C2%2C3%2C4']);
});

// ── the customizer ──
const PALETTE_LINE = 'The card is drawn on the server in the operator’s saved palette, not with the colour overrides in this browser.';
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

test('customizer: growth alone has the switch, a growth hint, the card look and the palette line', () => {
  const h = customizer({ nodes: false, growth: true, card: { theme: 'dark', names: true } }).renderShareSection();
  assert.ok(/id="cv2-terrain-share"/.test(h), 'no switch');
  const t = hintOf(h);
  assert.strictEqual(t, 'Pasted into a chat, a growth link (Analytics, Growth) shows a card of the month. Off: the plain Growth tab link, without a card.');
  assert.ok(/cv2-card-theme/.test(h), 'no card look');
  assert.ok(h.includes(PALETTE_LINE), 'no palette line');
});

test('customizer: growth with nodes is named with them; off, the hint is as before', () => {
  const ROLES = ['repeater', 'room', 'sensor'];
  const t = hintOf(customizer({ nodes: true, growth: true, roles: ROLES, card: { theme: 'dark', names: true } }).renderShareSection());
  assert.ok(/a node link \(repeaters, rooms and sensors\) or a growth link \(Analytics, Growth\) shows a card/.test(t), t);
  assert.ok(/the plain node or Growth tab link/.test(t), t);
  const before = hintOf(customizer({ nodes: true, roles: ROLES, card: { theme: 'dark', names: true } }).renderShareSection());
  assert.ok(!/growth/i.test(before), before);
});

// ── #1038 M6: the timelapse GIF link ──
const GIF = O + '/api/analytics/growth/timelapse.gif';

test('M6 timelapseURL: the GIF of the scope, step and foreign toggle while share.growth is on', () => {
  const GS = load().GrowthShare;
  assert.strictEqual(typeof GS.timelapseURL, 'function');
  assert.strictEqual(GS.timelapseURL(LOC, 'all', 'week', false, ON), GIF + '?step=week');
  assert.strictEqual(GS.timelapseURL(LOC, '', 'month', false, ON), GIF + '?step=month');
  assert.strictEqual(GS.timelapseURL(LOC, 'all', 'month', true, ON), GIF + '?step=month&foreign=1');
  assert.strictEqual(GS.timelapseURL(LOC, 'region:1081', 'month', false, ON), GIF + '?scope=region%3A1081&step=month');
  assert.strictEqual(GS.timelapseURL(LOC, 'area:0101', 'week', false, ON), GIF + '?scope=area%3A0101&step=week');
});

test('M6 timelapseURL: foreign only for the whole network; a scope with it is the scope\'s own link (PR #1442 review F4)', () => {
  const GS = load().GrowthShare;
  // A scope's nodes are inside a Danish area, never foreign: the server
  // reads foreign=1 with a scope as off, so the link leaves it out and
  // names the one GIF the server caches.
  assert.strictEqual(GS.timelapseURL(LOC, 'region:1081', 'month', true, ON), GIF + '?scope=region%3A1081&step=month');
  assert.strictEqual(GS.timelapseURL(LOC, 'area:0101', 'week', true, ON), GIF + '?scope=area%3A0101&step=week');
  assert.strictEqual(GS.timelapseURL(LOC, '', 'week', true, ON), GIF + '?step=week&foreign=1');
  // A crafted scope falls back to the whole network, foreign kept.
  assert.strictEqual(GS.timelapseURL(LOC, 'area:<script>', 'week', true, ON), GIF + '?step=week&foreign=1');
});

test('M6 timelapseURL: crafted values fall back (whole network, week, foreign off)', () => {
  const GS = load().GrowthShare;
  assert.strictEqual(GS.timelapseURL(LOC, 'area:<script>', 'day', 'yes', ON), GIF + '?step=week');
  assert.strictEqual(GS.timelapseURL(LOC, 'kommune:0101', 'MONTH', 1, ON), GIF + '?step=week');
  assert.strictEqual(GS.timelapseURL(LOC, null, undefined, undefined, ON), GIF + '?step=week');
});

test('M6 timelapseURL: no link unless the server offers share.growth; the viewer switch does not apply', () => {
  const GS = load().GrowthShare;
  assert.strictEqual(GS.timelapseURL(LOC, 'all', 'week', false, null), '');
  assert.strictEqual(GS.timelapseURL(LOC, 'all', 'week', false, { nodes: true }), '');
  assert.strictEqual(GS.timelapseURL(LOC, 'all', 'week', false, { growth: 'true' }), '');
  // A download, not a preview link: the "Copy link shares a preview"
  // switch (off here: no TerrainProfile settings) does not hide it.
  const w = load({ location: LOC, MC_SHARE_CFG: ON, SITE_CONFIG: { terrain: { shareLinks: false } } });
  assert.strictEqual(w.GrowthShare.timelapseLink('all', 'month', true), GIF + '?step=month&foreign=1');
});

test('M6 timelapseLink reads the config and the origin at call time', () => {
  const w = load({ location: LOC, MC_SHARE_CFG: null });
  assert.strictEqual(w.GrowthShare.timelapseLink('all', 'week', false), '');
  w.MC_SHARE_CFG = ON;
  w.location = { origin: 'https://other.example', pathname: '/' };
  assert.strictEqual(w.GrowthShare.timelapseLink('region:1084', 'week', false), 'https://other.example/api/analytics/growth/timelapse.gif?scope=region%3A1084&step=week');
});

console.log('\n#1038 M4 growth share: ' + passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
