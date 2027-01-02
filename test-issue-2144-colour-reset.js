#!/usr/bin/env node
/* #2144 — a colour's reset dot puts the built-in colour back when the theme
 * answer failed, and the Request colour's two names are one preference.
 * public/customize-v2.js runs for real in the vm sandbox shared by the
 * customizer tests (tests/customizer-sandbox.js).
 *
 *   node test-issue-2144-colour-reset.js
 */
'use strict';
const assert = require('assert');
const { loadCustomizer } = require('./tests/customizer-sandbox');

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ✅ ' + name); }
  catch (e) { failed++; console.log('  ❌ ' + name + '\n     ' + String(e && e.stack || e).split('\n').slice(0, 6).join('\n     ')); }
}
const STORE = 'cs-theme-overrides';
const BUILTIN = { ADVERT: '#22c55e', REQ: '#a855f7' };
// roles.js defines window.TYPE_COLORS before the customizer loads.
const withTypes = (extra) => Object.assign({ setup: (ctx) => { ctx.window.TYPE_COLORS = Object.assign({}, BUILTIN); if (extra) extra(ctx); } });
const stored = (h) => JSON.parse(h.localStorage.getItem(STORE) || '{}');

console.log('=== #2144 point 1: reset without a theme answer ===');
// The server's answer failed: the pipeline runs with no settings at all.
const SECTIONS = [
  { name: 'a theme colour', section: 'theme', key: 'accent', value: '#123456', vars: ['--accent', '--logo-accent'] },
  { name: 'a heat colour', section: 'theme', key: 'heat1', value: '#123456', vars: ['--heat-user-1'] },
  { name: 'a node colour', section: 'nodeColors', key: 'repeater', value: '#123456', vars: ['--node-repeater', '--mc-role-repeater'] },
  { name: 'the Request colour', section: 'typeColors', key: 'REQ', value: '#123456', vars: ['--type-req'] },
  { name: 'another type colour', section: 'typeColors', key: 'TRACE', value: '#123456', vars: ['--type-trace'] },
  { name: 'the marker stroke colour', section: 'markerStroke', key: 'color', value: '#123456', vars: ['--mc-marker-stroke-color'] },
  { name: 'the marker stroke width', section: 'markerStroke', key: 'width', value: 4, vars: ['--mc-marker-stroke-width'] },
];
SECTIONS.forEach((c) => {
  test(c.name + ': the reset dot takes the picked colour off the page at once', () => {
    const h = loadCustomizer(withTypes());
    h.api.init({});
    h.api.setOverride(c.section, c.key, c.value);
    c.vars.forEach((v) => assert.ok(h.rootStyle.getPropertyValue(v), 'set-up: ' + v + ' is on the page after the pick'));
    h.api.clearOverride(c.section, c.key);
    c.vars.forEach((v) => assert.strictEqual(h.rootStyle.getPropertyValue(v), '', v + ' is still on the page'));
    assert.strictEqual(h.ctx.window.SITE_CONFIG[c.section] && h.ctx.window.SITE_CONFIG[c.section][c.key], undefined, 'the effective config still holds it');
  });
});
test('the nav colour: the reset takes the gradient off the top nav', () => {
  // The nav gradient is an inline style on .top-nav, not a variable.
  const nav = { style: { background: '' } };
  const h = loadCustomizer(withTypes((ctx) => {
    ctx.document.querySelector = (sel) => (sel === '.top-nav' ? nav : null);
  }));
  h.api.init({});
  h.api.setOverride('theme', 'navBg', '#123456');
  assert.ok(/linear-gradient\(.*#123456/.test(nav.style.background), 'set-up: gradient after the pick, got ' + JSON.stringify(nav.style.background));
  h.api.clearOverride('theme', 'navBg');
  assert.strictEqual(nav.style.background, '', 'the gradient is still on the nav');
});
test('a node colour with a colour-blind preset: the reset takes the !important copy off <body>', () => {
  // With a preset active the pick is also written on <body> (#1446); with
  // no nodeColors in the config the branch that removes it does not run.
  const h = loadCustomizer(withTypes((ctx) => { ctx.document.body.setAttribute('data-cb-preset', 'deuteranopia'); }));
  const bodyStyle = h.ctx.document.body.style;
  h.api.init({});
  h.api.setOverride('nodeColors', 'room', '#123456');
  assert.strictEqual(bodyStyle.getPropertyValue('--mc-role-room'), '#123456', 'set-up: the pick is on <body>');
  h.api.clearOverride('nodeColors', 'room');
  assert.strictEqual(bodyStyle.getPropertyValue('--mc-role-room'), '', '--mc-role-room is still on <body>');
});
test('a type colour: the reset redraws the badges with the built-in colour', () => {
  let drawn = null;
  const h = loadCustomizer(withTypes((ctx) => {
    ctx.window.syncBadgeColors = () => { drawn = ctx.window.TYPE_COLORS.REQ; };
  }));
  h.api.init({});
  h.api.setOverride('typeColors', 'REQ', '#123456');
  assert.strictEqual(drawn, '#123456', 'set-up: badges drawn with the pick');
  h.api.clearOverride('typeColors', 'REQ');
  assert.strictEqual(drawn, BUILTIN.REQ, 'badges were not redrawn after the reset');
});
test('the Request colour: TYPE_COLORS.REQ (what badges and the field read) is the built-in colour again', () => {
  const h = loadCustomizer(withTypes());
  h.api.init({});
  h.api.setOverride('typeColors', 'REQ', '#123456');
  assert.strictEqual(h.ctx.window.TYPE_COLORS.REQ, '#123456', 'set-up');
  h.api.clearOverride('typeColors', 'REQ');
  assert.strictEqual(h.ctx.window.TYPE_COLORS.REQ, BUILTIN.REQ);
});
test('another colour the reader has picked stays', () => {
  const h = loadCustomizer(withTypes());
  h.api.init({});
  h.api.setOverride('typeColors', 'REQ', '#123456');
  h.api.setOverride('typeColors', 'ADVERT', '#654321');
  h.api.setOverride('nodeColors', 'room', '#0a0b0c');
  h.api.clearOverride('typeColors', 'REQ');
  assert.strictEqual(h.ctx.window.TYPE_COLORS.ADVERT, '#654321');
  assert.strictEqual(h.rootStyle.getPropertyValue('--type-advert'), '#654321');
  assert.strictEqual(h.rootStyle.getPropertyValue('--node-room'), '#0a0b0c');
  assert.deepStrictEqual(stored(h).typeColors, { ADVERT: '#654321' });
});
test('with a server colour the reset still shows the server colour (no regression)', () => {
  const h = loadCustomizer(withTypes());
  h.api.init({ typeColors: { REQ: '#00ff00' } });
  h.api.setOverride('typeColors', 'REQ', '#123456');
  h.api.clearOverride('typeColors', 'REQ');
  assert.strictEqual(h.ctx.window.TYPE_COLORS.REQ, '#00ff00');
  assert.strictEqual(h.rootStyle.getPropertyValue('--type-req'), '#00ff00');
});

console.log('\n=== #2144 point 2: REQUEST and REQ are one preference ===');
const SERVER = { typeColors: { REQ: '#a855f7', REQUEST: '#a855f7' } }; // the server sends both names
const legacy = (o) => withTypes((ctx) => { ctx.localStorage.setItem(STORE, JSON.stringify(o)); });
const reload = (h, opts) => loadCustomizer(Object.assign({}, opts, { setup: (ctx) => { ctx.window.TYPE_COLORS = Object.assign({}, BUILTIN); ctx.localStorage.setItem(STORE, h.localStorage.getItem(STORE) || '{}'); if (!h.localStorage.getItem(STORE)) ctx.localStorage.removeItem(STORE); } }));

test('an old REQUEST pick shows the Request dot as set', () => {
  const h = loadCustomizer(legacy({ typeColors: { REQUEST: '#111111' } }));
  h.api.init(SERVER);
  assert.strictEqual(h.api.isOverridden('typeColors', 'REQ'), true);
  assert.strictEqual(h.ctx.window.TYPE_COLORS.REQ, '#111111');
});
test('reset clears both names: the server colour is back, also after a reload', () => {
  const h = loadCustomizer(legacy({ typeColors: { REQUEST: '#111111' } }));
  h.api.init(SERVER);
  h.api.clearOverride('typeColors', 'REQ');
  assert.strictEqual(stored(h).typeColors, undefined, JSON.stringify(stored(h)));
  assert.strictEqual(h.ctx.window.TYPE_COLORS.REQ, '#a855f7');
  assert.strictEqual(h.rootStyle.getPropertyValue('--type-req'), '#a855f7');
  const h2 = reload(h);
  h2.api.init(SERVER);
  assert.strictEqual(h2.ctx.window.SITE_CONFIG.typeColors.REQ, '#a855f7');
  assert.strictEqual(h2.ctx.window.TYPE_COLORS.REQ, '#a855f7');
  assert.strictEqual(h2.api.isOverridden('typeColors', 'REQ'), false);
});
test('reset with both names stored clears both', () => {
  const h = loadCustomizer(legacy({ typeColors: { REQUEST: '#111111', REQ: '#222222' } }));
  h.api.init(SERVER);
  h.api.clearOverride('typeColors', 'REQ');
  assert.strictEqual(stored(h).typeColors, undefined, JSON.stringify(stored(h)));
  assert.strictEqual(h.ctx.window.TYPE_COLORS.REQ, '#a855f7');
});
test("choosing exactly the server's colour over an old REQUEST pick gives the server's colour, also after a reload", () => {
  const h = loadCustomizer(legacy({ typeColors: { REQUEST: '#111111' } }));
  h.api.init(SERVER);
  h.api.setOverride('typeColors', 'REQ', '#a855f7');
  assert.strictEqual(stored(h).typeColors, undefined, JSON.stringify(stored(h)));
  assert.strictEqual(h.ctx.window.TYPE_COLORS.REQ, '#a855f7');
  assert.strictEqual(h.rootStyle.getPropertyValue('--type-req'), '#a855f7');
  const h2 = reload(h);
  h2.api.init(SERVER);
  assert.strictEqual(h2.ctx.window.TYPE_COLORS.REQ, '#a855f7');
});
test('a new pick over an old REQUEST pick replaces it, and another type in the section is kept', () => {
  const h = loadCustomizer(legacy({ typeColors: { REQUEST: '#111111', TRACE: '#333333' } }));
  h.api.init(SERVER);
  h.api.setOverride('typeColors', 'REQ', '#222222');
  assert.deepStrictEqual(stored(h).typeColors, { REQ: '#222222', TRACE: '#333333' });
  h.api.clearOverride('typeColors', 'REQ');
  assert.deepStrictEqual(stored(h).typeColors, { TRACE: '#333333' });
  assert.strictEqual(h.ctx.window.TYPE_COLORS.REQ, '#a855f7');
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
