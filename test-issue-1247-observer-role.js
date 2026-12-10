/* #1247 M1 — the observer detail page's Type card (public/observer-role.js).
 * Loads the production module into a vm context and checks the label, the
 * source line and that nothing but the API's two fields decides them:
 *   window.ObserverRole.info(obs)       -> { label, source } | null
 *   window.ObserverRole.renderCard(obs) -> stat-card HTML string, or ""
 */
'use strict';
const vm = require('vm');
const fs = require('fs');
const assert = require('assert');

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ✅ ' + name); }
  catch (e) { failed++; console.log('  ❌ ' + name + ': ' + e.message); }
}

const ctx = { window: {}, console };
vm.createContext(ctx);
vm.runInContext(fs.readFileSync(__dirname + '/public/observer-role.js', 'utf8'), ctx, { filename: 'observer-role.js' });
const R = ctx.window.ObserverRole;

console.log('\n=== #1247 observer role: Type card ===');

test('module exposes info and renderCard', () => {
  assert.strictEqual(typeof R.info, 'function');
  assert.strictEqual(typeof R.renderCard, 'function');
});

test('device-reported exit node', () => {
  const i = R.info({ role: 'exitnode', role_source: 'device' });
  assert.strictEqual(i.label, 'Exit node');
  assert.strictEqual(i.source, 'reported by the device');
});

test('exit node by firmware rule', () => {
  const i = R.info({ role: 'exitnode', role_source: 'rule' });
  assert.strictEqual(i.label, 'Exit node');
  assert.strictEqual(i.source, 'by firmware rule');
});

test('exit node with an unknown or missing source: label, no source line', () => {
  assert.strictEqual(R.info({ role: 'exitnode' }).source, '');
  assert.strictEqual(R.info({ role: 'exitnode', role_source: 'x' }).source, '');
  assert.ok(!/source/.test(R.renderCard({ role: 'exitnode' })), 'no source element without a source');
});

test('no role: no card (a cleared device role, a plain observer, an old server)', () => {
  for (const o of [{ role: null, role_source: 'device' }, { role: null, role_source: null }, {}, null, undefined,
    { role: 'gateway', role_source: 'device' }, { role: 'EXITNODE' }, { role: '<img src=x>' }]) {
    assert.strictEqual(R.info(o), null, JSON.stringify(o));
    assert.strictEqual(R.renderCard(o), '', JSON.stringify(o));
  }
});

test('the card: a stat-card labelled Type with the label and the source', () => {
  const html = R.renderCard({ role: 'exitnode', role_source: 'rule', name: '<b>x</b>' });
  assert.ok(/^<div class="stat-card" data-obs-card="type"[^>]*>/.test(html), html);
  assert.ok(html.includes('<div class="stat-label">Type</div>'), html);
  assert.ok(html.includes('data-observer-role="exitnode"'), html);
  assert.ok(html.includes('>Exit node<'), html);
  assert.ok(html.includes('class="obs-role-source text-muted"'), html);
  assert.ok(html.includes('>by firmware rule<'), html);
  assert.ok(!html.includes('<b>'), 'nothing else from the observer is echoed');
});

test('observer-detail.js renders the Type card right after the Relay card', () => {
  const src = fs.readFileSync(__dirname + '/public/observer-detail.js', 'utf8');
  const relay = src.indexOf('<div class="stat-label">Relay</div>');
  // Guarded like ObserverScore: without observer-role.js the page still renders.
  assert.ok(src.includes("window.ObserverRole ? window.ObserverRole.renderCard(obs) : ''"), 'the call is guarded');
  const type = src.indexOf('window.ObserverRole.renderCard(obs)');
  const region = src.indexOf('data-obs-card="region"');
  assert.ok(relay > 0 && type > relay && region > type, 'Relay < Type < Region: ' + [relay, type, region]);
});

test('index.html loads observer-role.js before observer-detail.js', () => {
  const html = fs.readFileSync(__dirname + '/public/index.html', 'utf8');
  const a = html.indexOf('src="observer-role.js?v=__BUST__"');
  const b = html.indexOf('src="observer-detail.js?v=__BUST__"');
  assert.ok(a > 0 && b > a, [a, b].join(','));
});

console.log('\n' + passed + ' passed, ' + failed + ' failed');
if (failed) process.exit(1);
