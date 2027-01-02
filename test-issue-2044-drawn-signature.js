#!/usr/bin/env node
/* #2044 — the customizer pipeline sends theme-changed only when something
 * drawn changed. public/customize-v2.js runs for real in the vm sandbox
 * shared by the customizer tests (tests/customizer-sandbox.js).
 *
 *   node test-issue-2044-drawn-signature.js
 */
'use strict';
const assert = require('assert');
const { loadCustomizer } = require('./tests/customizer-sandbox');

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ✅ ' + name); }
  catch (e) { failed++; console.log('  ❌ ' + name + '\n     ' + String(e && e.stack || e).split('\n').slice(0, 6).join('\n     ')); }
}
const count = (events, type) => events.filter((e) => e === type).length;

// A pipeline run with the server's defaults `server`, after a boot run with none
// (the data-theme observer's, before /api/config/theme has answered).
function boot(server, opts) {
  const h = loadCustomizer(opts);
  h.api.init({});
  h.events.length = 0;
  h.api.init(server);
  return h;
}

console.log('=== #2044 theme-changed only for what is drawn ===');

test('the first run always announces itself', () => {
  const h = loadCustomizer({});
  h.api.init({});
  assert.strictEqual(count(h.events, 'theme-changed'), 1);
});
test('a server answer with nothing in it sends no theme-changed', () => {
  const h = boot({});
  assert.strictEqual(count(h.events, 'theme-changed'), 0, h.events.join(','));
});
test('a site name the page already shows sends none; its tagline is drawn nowhere', () => {
  const h = boot({ branding: { siteName: 'CoreScope', tagline: 'Anything' } });
  assert.strictEqual(count(h.events, 'theme-changed'), 0, h.events.join(','));
});
test('another site name is announced', () => {
  const h = boot({ branding: { siteName: 'Elsewhere' } });
  assert.strictEqual(count(h.events, 'theme-changed'), 1);
});
test('a new colour is announced', () => {
  const h = boot({ theme: { accent: '#ff00aa' } });
  assert.strictEqual(count(h.events, 'theme-changed'), 1);
});
test('a changed colour is announced and the same one again is not', () => {
  const h = loadCustomizer({});
  h.api.init({ theme: { accent: '#111111' } });
  h.events.length = 0;
  h.api.init({ theme: { accent: '#222222' } });
  assert.strictEqual(count(h.events, 'theme-changed'), 1, 'changed');
  h.events.length = 0;
  h.api.init({ theme: { accent: '#222222' } });
  assert.strictEqual(count(h.events, 'theme-changed'), 0, 'same');
});
test('a type colour and a node colour are announced', () => {
  assert.strictEqual(count(boot({ typeColors: { ADVERT: '#123456' } }).events, 'theme-changed'), 1);
  assert.strictEqual(count(boot({ nodeColors: { repeater: '#123456' } }).events, 'theme-changed'), 1);
});
test('a display setting a page reads (kiosk) is announced', () => {
  const h = boot({ kiosk: { fontSize: 'large' } });
  assert.strictEqual(count(h.events, 'theme-changed'), 1);
});
test('the dark flag is announced even when no colour moves', () => {
  const h = loadCustomizer({});
  h.api.init({});
  let dark = false;
  h.ctx.document.documentElement.getAttribute = (n) => (n === 'data-theme' ? (dark ? 'dark' : 'light') : null);
  h.events.length = 0;
  h.api.init({});
  assert.strictEqual(count(h.events, 'theme-changed'), 0, 'no change yet');
  dark = true;
  h.api.init({});
  assert.strictEqual(count(h.events, 'theme-changed'), 1);
});
test('a colour-blind preset is announced', () => {
  const h = loadCustomizer({});
  h.api.init({});
  h.events.length = 0;
  h.ctx.document.body.setAttribute('data-cb-preset', 'deuteranopia');
  h.api.init({});
  assert.strictEqual(count(h.events, 'theme-changed'), 1);
});
test('a viewer override that changes a colour is announced; clearing it is too', () => {
  const h = loadCustomizer({});
  h.api.init({ theme: { accent: '#111111' } });
  h.events.length = 0;
  h.api.setOverride('theme', 'accent', '#abcdef');
  assert.ok(count(h.events, 'theme-changed') >= 1, 'set: ' + h.events.join(','));
  h.events.length = 0;
  h.api.clearOverride('theme', 'accent');
  assert.ok(count(h.events, 'theme-changed') >= 1, 'cleared: ' + h.events.join(','));
});
test('only the Home text differs: home-config-changed, no theme-changed', () => {
  const h = boot({ home: { heroTitle: 'Hero' } });
  assert.strictEqual(count(h.events, 'theme-changed'), 0, h.events.join(','));
  assert.strictEqual(count(h.events, 'home-config-changed'), 1);
});
test('init always says the customizer is ready, announced or not', () => {
  assert.strictEqual(count(boot({}).events, 'customizer-init-done'), 1);
  assert.strictEqual(count(boot({ theme: { accent: '#ff00aa' } }).events, 'customizer-init-done'), 1);
});
// F3 (review of PR 2051). These three change what a page reads without moving
// any inline CSS variable, so only the signature can see them.
test('a type or role colour a page reads (window.TYPE_COLORS / ROLE_COLORS) is announced', () => {
  // TYPE_COLORS: set through the config, as a page gets it. applyCSS owns
  // the map (#2144 puts a built-in colour back when the config drops it),
  // so a hand edit between two runs would be undone before it is read.
  const ht = loadCustomizer({ setup: (ctx) => { ctx.window.TYPE_COLORS = { A: '#111111' }; } });
  ht.api.init({ typeColors: { A: '#111111' } });
  ht.events.length = 0;
  ht.api.init({ typeColors: { A: '#111111' } });
  assert.strictEqual(count(ht.events, 'theme-changed'), 0, 'TYPE_COLORS unchanged: ' + ht.events.join(','));
  ht.api.init({ typeColors: { A: '#222222' } });
  assert.strictEqual(ht.ctx.window.TYPE_COLORS.A, '#222222', 'set-up: the config moved TYPE_COLORS');
  assert.strictEqual(count(ht.events, 'theme-changed'), 1, 'TYPE_COLORS changed');
  // ROLE_COLORS: the customizer never writes it (#1412), roles.js does, so
  // a change made outside the pipeline is what a page can miss.
  const hr = loadCustomizer({ setup: (ctx) => { ctx.window.ROLE_COLORS = { A: '#111111' }; } });
  hr.api.init({});
  hr.events.length = 0;
  hr.api.init({});
  assert.strictEqual(count(hr.events, 'theme-changed'), 0, 'ROLE_COLORS unchanged: ' + hr.events.join(','));
  hr.ctx.window.ROLE_COLORS.A = '#222222';
  hr.api.init({});
  assert.strictEqual(count(hr.events, 'theme-changed'), 1, 'ROLE_COLORS changed');
});
test('a timestamp setting a page reads is announced, each of the four', () => {
  [['getTimestampMode', 'ago', 'absolute'], ['getTimestampTimezone', 'local', 'utc'],
   ['getTimestampFormatPreset', 'iso', 'locale'], ['getTimestampCustomFormat', '', 'YYYY']].forEach(([fn, a, b]) => {
    const h = loadCustomizer({ setup: (ctx) => { ctx.window[fn] = () => a; } });
    h.api.init({});
    h.events.length = 0;
    h.api.init({});
    assert.strictEqual(count(h.events, 'theme-changed'), 0, fn + ' unchanged: ' + h.events.join(','));
    h.ctx.window[fn] = () => b;
    h.api.init({});
    assert.strictEqual(count(h.events, 'theme-changed'), 1, fn + ' changed');
  });
});
test('the first run announces itself even when nothing at all is drawn or read', () => {
  const h = loadCustomizer({});
  h.api.init({});
  assert.strictEqual(count(h.events, 'theme-changed'), 1);
  assert.strictEqual(count(h.events, 'customizer-init-done'), 1);
});
test('a run the signature cannot read is announced (nothing is swallowed)', () => {
  const h = loadCustomizer({});
  h.api.init({});
  h.events.length = 0;
  h.ctx.getComputedStyle = () => { throw new Error('no style'); };
  h.api.init({});
  assert.strictEqual(count(h.events, 'theme-changed'), 1);
});

// Review of PR 2051, round 2. The signature compares what the customizer
// writes itself, by name taken from the code that writes it; a property it
// removes counts; a page's own layout variables and the reader's own lists
// (favourites, My Mesh nodes, saved filters) do not.
console.log('\n=== #2044 what the signature compares ===');
function quiet(opts) { const h = loadCustomizer(opts || {}); h.api.init({}); h.events.length = 0; return h; }

test('layout variables another page sets on <html> or <body> are not announced', () => {
  ['--live-map-rail', '--vcr-bar-height', '--map-credit-height', '--kiosk-scale', '--warmup-pills-h'].forEach((n) => {
    const h = quiet();
    h.rootStyle.setProperty(n, '12px');
    h.ctx.document.body.style.setProperty(n, '14px');
    h.api.init({});
    assert.strictEqual(count(h.events, 'theme-changed'), 0, n + ': ' + h.events.join(','));
  });
});
test('every variable THEME_CSS_MAP names is compared (derived, not listed)', () => {
  const names = Array.from(new Set(Object.values(quiet().api.THEME_CSS_MAP)));
  assert.ok(names.length > 50, 'map is read: ' + names.length);
  const missed = names.filter((n) => {
    const h = quiet();
    h.rootStyle.setProperty(n, '#010203');
    h.api.init({});
    // heat, scope and telemetry picks are owned by the pipeline, which takes a stray one off again
    if (!h.rootStyle.getPropertyValue(n)) return false;
    return count(h.events, 'theme-changed') !== 1;
  });
  assert.deepStrictEqual(missed, []);
});
test('the variables applyCSS writes outside the map are compared: logo, derived backgrounds, marker stroke, role, type', () => {
  // roles.js defines window.TYPE_COLORS on the real page
  const withTypes = { setup: (ctx) => { ctx.window.TYPE_COLORS = { ADVERT: '#aaaaaa' }; } };
  ['--logo-accent', '--logo-accent-hi', '--content-bg', '--card-bg', '--mc-marker-stroke-color', '--mc-marker-stroke-width',
   '--mc-marker-stroke-opacity', '--node-repeater', '--mc-role-repeater', '--mc-role-repeater-text', '--type-advert'].forEach((n) => {
    const h = quiet(withTypes);
    h.rootStyle.setProperty(n, '#010203');
    h.api.init({});
    assert.strictEqual(count(h.events, 'theme-changed'), 1, n);
  });
  const hb = quiet();
  hb.ctx.document.body.style.setProperty('--mc-role-room', '#010203');
  hb.api.init({});
  assert.strictEqual(count(hb.events, 'theme-changed'), 1, 'a role colour on <body>');
});
test('a variable the customizer takes off counts, for every kind it writes', () => {
  // applyCSS itself takes heat, scope and telemetry picks off when they go...
  [{ theme: { heat1: '#111111' } }, { theme: { scope1: '#111111' } }, { theme: { telemetryLine1: '#111111' } }].forEach((srv) => {
    const h = loadCustomizer({});
    h.api.init(srv);
    h.events.length = 0;
    h.api.init({});
    assert.strictEqual(count(h.events, 'theme-changed'), 1, JSON.stringify(srv) + ' removed: ' + h.events.join(','));
  });
  // ...and a reset or a preset takes off the rest, between two runs.
  ['--accent', '--logo-accent', '--node-repeater', '--mc-role-repeater', '--type-advert', '--mc-marker-stroke-width'].forEach((n) => {
    const h = loadCustomizer({ setup: (ctx) => { ctx.window.TYPE_COLORS = { ADVERT: '#aaaaaa' }; } });
    h.rootStyle.setProperty(n, '#111111');
    h.api.init({});
    h.events.length = 0;
    h.rootStyle.removeProperty(n);
    h.api.init({});
    assert.strictEqual(count(h.events, 'theme-changed'), 1, n + ' removed: ' + h.events.join(','));
  });
});
test('a heat colour picked again is announced: it lives only in --heat-user-N', () => {
  // applyCSS takes --heat-N off and writes a user heat pick only to
  // --heat-user-N, and the theme section is not compared as data.
  const h = quiet();
  h.api.setOverride('theme', 'heat1', '#111111');
  assert.strictEqual(h.rootStyle.getPropertyValue('--heat-user-1'), '#111111', 'set-up: the pick is in its user slot');
  h.events.length = 0;
  h.api.setOverride('theme', 'heat1', '#222222');
  assert.strictEqual(h.rootStyle.getPropertyValue('--heat-user-1'), '#222222', 'set-up: the second pick');
  assert.strictEqual(count(h.events, 'theme-changed'), 1, h.events.join(','));
});
test('a star, a My Mesh node or a saved filter added in between is not announced', () => {
  const h = quiet({ setup: (ctx) => {
    ctx.window.MyNodes = { exportLocal: () => ctx.__my || [] };
    ctx.window.FilterUX = { SavedFilters: { exportUser: () => ctx.__filters || [] } };
  } });
  h.localStorage.setItem('meshcore-favorites', JSON.stringify(['aa']));
  h.api.init({});
  assert.strictEqual(count(h.events, 'theme-changed'), 0, 'favourite: ' + h.events.join(','));
  h.ctx.__my = [{ pubkey: 'bb' }];
  h.api.init({});
  assert.strictEqual(count(h.events, 'theme-changed'), 0, 'my node: ' + h.events.join(','));
  h.ctx.__filters = [{ name: 'x', expr: 'type == ADVERT' }];
  h.api.init({});
  assert.strictEqual(count(h.events, 'theme-changed'), 0, 'saved filter: ' + h.events.join(','));
});
test('they stay in the stored overrides and the export', () => {
  const h = quiet({ setup: (ctx) => { ctx.window.MyNodes = { exportLocal: () => [{ pubkey: 'bb' }] }; } });
  h.localStorage.setItem('meshcore-favorites', JSON.stringify(['aa']));
  const o = h.api.readOverrides();
  assert.deepStrictEqual(o.favorites, ['aa']);
  assert.deepStrictEqual(o.myNodes, [{ pubkey: 'bb' }]);
});
test('an import that changes only the favourites is announced, so an open page redraws its stars', () => {
  const h = quiet();
  let res;
  h.api.importText(JSON.stringify({ favorites: ['cc'] }), () => true, (r) => { res = r; });
  assert.ok(res && res.ok, JSON.stringify(res));
  h.api.init({});
  assert.strictEqual(count(h.events, 'theme-changed'), 1, h.events.join(','));
});
test('Reset All is announced even when it changes nothing drawn', () => {
  const h = quiet();
  h.api.resetAll();
  h.api.init({});
  assert.strictEqual(count(h.events, 'theme-changed'), 1, h.events.join(','));
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
