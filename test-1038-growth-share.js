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

// ── #1038 M6 and #1460: the timelapse GIF link ──
const GIF = O + '/api/analytics/growth/timelapse.gif';

test('M6 timelapseURL: the GIF of the scope, step and foreign toggle while share.growth is on', () => {
  const GS = load().GrowthShare;
  assert.strictEqual(typeof GS.timelapseURL, 'function');
  assert.strictEqual(GS.timelapseURL(LOC, { scope: 'all', step: 'week' }, ON), GIF + '?step=week');
  assert.strictEqual(GS.timelapseURL(LOC, { scope: '', step: 'month' }, ON), GIF + '?step=month');
  assert.strictEqual(GS.timelapseURL(LOC, { scope: 'all', step: 'month', foreign: true }, ON), GIF + '?step=month&foreign=1');
  assert.strictEqual(GS.timelapseURL(LOC, { scope: 'region:1081', step: 'month' }, ON), GIF + '?scope=region%3A1081&step=month');
  assert.strictEqual(GS.timelapseURL(LOC, { scope: 'area:0101', step: 'week' }, ON), GIF + '?scope=area%3A0101&step=week');
});

test('M6 timelapseURL: foreign only for the whole network; a scope with it is the scope\'s own link (PR #1442 review F4)', () => {
  const GS = load().GrowthShare;
  // A scope's nodes are inside a Danish area, never foreign: the server
  // reads foreign=1 with a scope as off, so the link leaves it out and
  // names the one GIF the server caches.
  assert.strictEqual(GS.timelapseURL(LOC, { scope: 'region:1081', step: 'month', foreign: true }, ON), GIF + '?scope=region%3A1081&step=month');
  assert.strictEqual(GS.timelapseURL(LOC, { scope: 'area:0101', step: 'week', foreign: true }, ON), GIF + '?scope=area%3A0101&step=week');
  assert.strictEqual(GS.timelapseURL(LOC, { scope: '', step: 'week', foreign: true }, ON), GIF + '?step=week&foreign=1');
  // A crafted scope falls back to the whole network, foreign kept.
  assert.strictEqual(GS.timelapseURL(LOC, { scope: 'area:<script>', step: 'week', foreign: true }, ON), GIF + '?step=week&foreign=1');
});

test('M6 timelapseURL: crafted values fall back (whole network, week, every type, the whole history, foreign off)', () => {
  const GS = load().GrowthShare;
  assert.strictEqual(GS.timelapseURL(LOC, { scope: 'area:<script>', step: 'DAY', foreign: 'yes', range: '7d', roles: 'repeater' }, ON), GIF + '?step=week');
  assert.strictEqual(GS.timelapseURL(LOC, { scope: 'kommune:0101', step: 'MONTH', foreign: 1, range: 'constructor', roles: null }, ON), GIF + '?step=week');
  assert.strictEqual(GS.timelapseURL(LOC, { step: 'hasOwnProperty', range: '__proto__' }, ON), GIF + '?step=week');
  assert.strictEqual(GS.timelapseURL(LOC, null, ON), GIF + '?step=week');
  assert.strictEqual(GS.timelapseURL(LOC, undefined, ON), GIF + '?step=week');
});

test('M6 timelapseURL: no link unless the server offers share.growth; the viewer switch does not apply', () => {
  const GS = load().GrowthShare;
  assert.strictEqual(GS.timelapseURL(LOC, { scope: 'all', step: 'week' }, null), '');
  assert.strictEqual(GS.timelapseURL(LOC, { scope: 'all', step: 'week' }, { nodes: true }), '');
  assert.strictEqual(GS.timelapseURL(LOC, { scope: 'all', step: 'week' }, { growth: 'true' }), '');
  // A download, not a preview link: the "Copy link shares a preview"
  // switch (off here: no TerrainProfile settings) does not hide it.
  const w = load({ location: LOC, MC_SHARE_CFG: ON, SITE_CONFIG: { terrain: { shareLinks: false } } });
  assert.strictEqual(w.GrowthShare.timelapseLink({ scope: 'all', step: 'month', foreign: true }).href, GIF + '?step=month&foreign=1');
});

test('M6 timelapseLink reads the config and the origin at call time', () => {
  const w = load({ location: LOC, MC_SHARE_CFG: null });
  assert.strictEqual(w.GrowthShare.timelapseLink({ scope: 'all', step: 'week' }), null);
  w.MC_SHARE_CFG = ON;
  w.location = { origin: 'https://other.example', pathname: '/' };
  assert.strictEqual(w.GrowthShare.timelapseLink({ scope: 'region:1084', step: 'week' }).href, 'https://other.example/api/analytics/growth/timelapse.gif?scope=region%3A1084&step=week');
});

// #1460: node types, range and day steps; one link per picture.
test('#1460 timelapseURL: node types in the server\'s order, all four or none given no filter, observers dropped', () => {
  const GS = load().GrowthShare;
  const u = (sel) => GS.timelapseURL(LOC, sel, ON);
  assert.strictEqual(u({ step: 'day', range: '90d', roles: ['repeater'] }), GIF + '?role=repeater&range=90d&step=day');
  assert.strictEqual(u({ roles: ['room', 'repeater'] }), GIF + '?role=repeater,room&step=week');
  assert.strictEqual(u({ roles: ['room', 'repeater', 'room', 'observer'] }), GIF + '?role=repeater,room&step=week');
  assert.strictEqual(u({ roles: ['sensor', 'room', 'companion', 'repeater'] }), GIF + '?step=week');
  assert.strictEqual(u({ roles: ['repeater', 'companion', 'room', 'sensor', 'observer'] }), GIF + '?step=week');
  assert.strictEqual(u({ roles: ['observer'] }), '', 'only observers: no GIF');
  assert.strictEqual(u({ roles: [] }), '', 'no type chosen: no GIF');
  assert.strictEqual(u({ scope: 'area:0101', roles: ['companion'], range: '1y', step: 'month', foreign: true }), GIF + '?scope=area%3A0101&role=companion&range=1y&step=month');
  assert.strictEqual(u({ range: 'all', step: 'day', foreign: true }), GIF + '?step=day&foreign=1');
});

test('#1460 timelapseTitle: names what you get, short and in English', () => {
  const GS = load().GrowthShare;
  const t = GS.timelapseTitle;
  assert.strictEqual(t({ step: 'day', range: '90d', roles: ['repeater'] }), 'A GIF of the repeaters, day by day, the last 90 days');
  assert.strictEqual(t({ step: 'week' }), 'A GIF of the network, week by week');
  assert.strictEqual(t({ step: 'week', range: '1y', roles: ['room', 'repeater', 'observer'] }), 'A GIF of the repeaters and rooms, week by week, the last year (observers are not in the GIF)');
  assert.strictEqual(t({ step: 'day', range: 'all', roles: ['companion', 'room', 'sensor'] }), 'A GIF of the companions, rooms and sensors, day by day, the last 104 days');
  assert.strictEqual(t({ step: 'day', range: '1y' }), 'A GIF of the network, day by day, the last 104 days');
  assert.strictEqual(t({ step: 'day', days: 105 }), 'A GIF of the network, day by day, the last 104 days');
  assert.strictEqual(t({ step: 'day', days: 104 }), 'A GIF of the network, day by day', 'the whole history fits');
  assert.strictEqual(t({ step: 'month', foreign: true }), 'A GIF of the network, month by month, foreign nodes included');
  assert.strictEqual(t({ scope: 'region:1081', scopeName: 'Region Nordjylland', step: 'day', range: '30d', foreign: true }), 'A GIF of the network, day by day, the last 30 days, Region Nordjylland');
  assert.strictEqual(t({ scope: 'all', scopeName: 'ignored', step: 'week', roles: ['repeater', 'companion', 'room', 'sensor', 'observer'] }), 'A GIF of the network, week by week (observers are not in the GIF)');
});

test('#1460 timelapseLink: off with a visible reason when only observers are chosen; hidden when not offered', () => {
  const w = load({ location: LOC, MC_SHARE_CFG: ON });
  const off = w.GrowthShare.timelapseLink({ roles: ['observer'], step: 'day', range: '30d' });
  assert.strictEqual(off.href, '');
  assert.ok(/observers are not in the GIF/i.test(off.reason) && off.title === off.reason, off.reason);
  const on = w.GrowthShare.timelapseLink({ roles: ['observer', 'sensor'], step: 'day', range: '30d' });
  assert.strictEqual(on.href, GIF + '?role=sensor&range=30d&step=day');
  assert.strictEqual(on.reason, '');
  assert.strictEqual(on.title, 'A GIF of the sensors, day by day, the last 30 days (observers are not in the GIF)');
  w.MC_SHARE_CFG = null;
  assert.strictEqual(w.GrowthShare.timelapseLink({ roles: ['observer'] }), null);
});

// PR #1466 review F3: a day GIF of a history longer than 104 days says
// so in a visible line before the download; nothing else does.
test('#1460 timelapseLink: the hint names the last 104 days only for a longer history by day', () => {
  const GS = load({ location: LOC, MC_SHARE_CFG: ON }).GrowthShare;
  const hint = (sel) => GS.timelapseLink(sel).hint;
  assert.strictEqual(hint({ step: 'day', days: 105 }), 'GIF: the last 104 days');
  assert.strictEqual(hint({ step: 'day', range: '1y', days: 400, roles: ['repeater'] }), 'GIF: the last 104 days');
  assert.strictEqual(hint({ step: 'day', days: 104 }), '', 'the whole history fits');
  assert.strictEqual(hint({ step: 'day' }), '', 'no history known yet');
  assert.strictEqual(hint({ step: 'day', range: '90d', days: 900 }), '', '90 days fit');
  assert.strictEqual(hint({ step: 'week', days: 900 }), '', 'by week');
  assert.strictEqual(hint({ step: 'month', days: 900 }), '', 'by month');
  assert.strictEqual(hint({ step: 'day', days: 900, roles: ['observer'] }), '', 'off: the reason, not the hint');
});

// Every combination of the settings either page can choose, against the
// server's reading (cmd/server parseTimelapseRequest) written out here
// as a spec: the scope kept when well-formed, the node types in the fixed
// order unless all four, the range unless all, the step, foreign only for
// the whole network; and a different picture never shares a link.
test('#1460 timelapseURL: each combination of settings is its own link, as the server reads it', () => {
  const GS = load().GrowthShare;
  const NODE = ['repeater', 'companion', 'room', 'sensor'];
  const ALL = NODE.concat('observer');
  const seen = new Map();
  let n = 0;
  for (const scope of ['all', 'region:1081', 'area:0101']) {
    for (const step of ['day', 'week', 'month']) {
      for (const range of ['30d', '90d', '1y', 'all']) {
        for (const foreign of [false, true]) {
          for (let mask = 1; mask < 1 << ALL.length; mask++) {
            const roles = ALL.filter((_, i) => mask & (1 << i));
            const kept = NODE.filter((r) => roles.includes(r));
            const got = GS.timelapseURL(LOC, { scope, step, range, foreign, roles }, ON);
            n++;
            if (!kept.length) { assert.strictEqual(got, '', roles.join()); continue; }
            const q = [];
            if (scope !== 'all') q.push('scope=' + encodeURIComponent(scope));
            if (kept.length < 4) q.push('role=' + kept.join(','));
            if (range !== 'all') q.push('range=' + range);
            q.push('step=' + step);
            if (foreign && scope === 'all') q.push('foreign=1');
            assert.strictEqual(got, GIF + '?' + q.join('&'), JSON.stringify({ scope, step, range, foreign, roles }));
            // One picture, one link: the picture is (scope, step, range,
            // foreign for the whole network, the node types kept).
            const pic = [scope, step, range, foreign && scope === 'all', kept.join()].join('|');
            if (seen.has(got)) assert.strictEqual(seen.get(got), pic, got);
            seen.set(got, pic);
          }
        }
      }
    }
  }
  assert.strictEqual(n, 3 * 3 * 4 * 2 * 31);
});

console.log('\n#1038 M4 growth share: ' + passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
