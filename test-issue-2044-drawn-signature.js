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
  ['TYPE_COLORS', 'ROLE_COLORS'].forEach((name) => {
    const h = loadCustomizer({ setup: (ctx) => { ctx.window[name] = { A: '#111111' }; } });
    h.api.init({});
    h.events.length = 0;
    h.api.init({});
    assert.strictEqual(count(h.events, 'theme-changed'), 0, name + ' unchanged: ' + h.events.join(','));
    h.ctx.window[name].A = '#222222';
    h.api.init({});
    assert.strictEqual(count(h.events, 'theme-changed'), 1, name + ' changed');
  });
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

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
