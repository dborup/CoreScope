/**
 * Companion Scouts — the account page's warning (public/account-identities.js),
 * loaded into a vm context. A Scout's key cannot sign in (owner decision
 * 2026-12-31, channelregistry/account scout.go), so the account page marks
 * a companion whose key runs a Scout, or did recently (identities[].scout):
 *
 *   1. scoutWarning is '' for a plain companion and says why, and what to
 *      do, for a Scout's;
 *   2. the companion row shows it through textContent, with its test id,
 *      in the amber warning style (a CSS variable, no new colour).
 *
 * Usage: node test-companion-scout-account.js
 */
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.stack || e)); }
}

const ctx = { console, Date, JSON, Math, encodeURIComponent, decodeURIComponent, isFinite, location: { hash: '' } };
ctx.window = ctx;
vm.createContext(ctx);
for (const f of ['account.js', 'account-identities.js']) {
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'public', f), 'utf8'), ctx, { filename: f });
}
const I = ctx.AccountIdentities;
const src = fs.readFileSync(path.join(__dirname, 'public', 'account-identities.js'), 'utf8');
const css = fs.readFileSync(path.join(__dirname, 'public', 'account.css'), 'utf8');

console.log('\n=== companion Scouts (account-identities.js) ===\n');

test('scoutWarning: empty for a plain companion, the reason and the way out for a Scout', () => {
  assert.strictEqual(typeof I.scoutWarning, 'function');
  assert.strictEqual(I.scoutWarning({ prefix: 'a1b2c3d4' }), '');
  assert.strictEqual(I.scoutWarning({ prefix: 'a1b2c3d4', scout: false }), '');
  assert.strictEqual(I.scoutWarning(null), '');
  const w = I.scoutWarning({ prefix: 'a1b2c3d4', scout: true });
  assert.ok(/Scout/.test(w), w);
  assert.ok(/cannot sign in/.test(w), w);
  assert.ok(/passkey/.test(w) && /another companion/.test(w), w);
});

test('the companion row shows the warning by textContent, with its test id', () => {
  const item = src.slice(src.indexOf('function item('), src.indexOf('function renameForm('));
  assert.ok(item.includes('var warn = scoutWarning(id);'), 'item does not read scoutWarning');
  assert.ok(/el\('p', 'acct-owner-warn', warn, \{ 'data-testid': 'account-companion-scout' \}\)/.test(item), 'no warning element');
  assert.ok(!/innerHTML/.test(src), 'an HTML string in the module');
});

test('the warning style is the amber text variable', () => {
  const rule = css.match(/^\.acct-owner-warn \{[^}]*\}/m);
  assert.ok(rule && /color: var\(--status-amber-text\)/.test(rule[0]), rule && rule[0]);
});

test('the server contract names the scout field and the 409', () => {
  assert.ok(src.includes('lastLoginAt, current, scout}'), 'GET /api/account contract');
  assert.ok(src.includes("a Scout's key · 429"), 'the add refusals');
});

console.log('\n' + passed + ' passed, ' + failed + ' failed\n');
process.exit(failed ? 1 : 0);
