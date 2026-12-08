/**
 * #1129 M2 — unit tests for the pure helpers of public/account-identities.js
 * ("Your companions" on the account page) and the companion keys of
 * public/account-owners-admin.js, loaded into a vm context.
 *
 *   1. a companion is named by its label, else its advert name, never by
 *      more of its key than the prefix;
 *   2. the cap and the last-sign-in line;
 *   3. the add statuses, polling stops only when decided, and the refusals
 *      say what to do (another account: remove it there first, never merged);
 *   4. the request errors (404, 409 mine/cap, 401, 429) and the removal
 *      errors (409 the last companion);
 *   5. the stored pending code's lifetime;
 *   6. the admin list shows every companion of the account;
 *   7. no HTML string built from data in the module, no hardcoded colour
 *      in its CSS, and account.js routes sign-in and add through the same
 *      search and Bluetooth/USB session (#1170 M2: the sign-in challenge
 *      takes no pubkey, the add's still does).
 *
 * Usage: node test-1129-companions.js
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
// account.js first, as on the page: the modules share its dateText (#1170 I2).
for (const f of ['account.js', 'account-identities.js', 'account-owners-admin.js']) {
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'public', f), 'utf8'), ctx, { filename: f });
}
const I = ctx.AccountIdentities;
const A = ctx.AccountOwnersAdmin;

console.log('\n=== #1129 companions (account-identities.js) ===\n');

test('title: the label, else the advert name, else a neutral word', () => {
  assert.strictEqual(I.title({ label: 'Pocket', name: 'Anna T-Echo', prefix: 'a1b2c3d4' }), 'Pocket');
  assert.strictEqual(I.title({ name: 'Anna T-Echo', prefix: 'a1b2c3d4' }), 'Anna T-Echo');
  assert.strictEqual(I.title({ prefix: 'a1b2c3d4' }), 'Companion');
  assert.strictEqual(I.title(null), 'Companion');
});

test('atCap and the last sign-in line', () => {
  assert.strictEqual(I.atCap([{}, {}], 2), true);
  assert.strictEqual(I.atCap([{}], 2), false);
  assert.strictEqual(I.atCap([{}, {}, {}], 0), false, 'no limit known: never at the cap');
  assert.ok(/^Last sign-in /.test(I.lastSignInText({ lastLoginAt: Date.UTC(2026, 11, 1) })));
  assert.strictEqual(I.lastSignInText({}), 'Not used to sign in yet');
});

test('statusLine: polling ends only once the add is decided', () => {
  for (const s of ['queued', 'pending', undefined]) {
    assert.strictEqual(I.statusLine({ status: s }, false).done, false, s);
    assert.strictEqual(I.statusLine({ status: s }, true).done, false, s + ' signed');
  }
  assert.ok(/flood advert/i.test(I.statusLine({ status: 'pending' }, false).text));
  assert.ok(!/advert/i.test(I.statusLine({ status: 'pending' }, true).text), 'Bluetooth/USB awaits no advert');
  const added = I.statusLine({ status: 'added' }, false);
  assert.ok(added.done && added.ok && added.kind === 'success');
  for (const s of ['expired', 'refused', 'error', 'gone']) {
    const l = I.statusLine({ status: s }, false);
    assert.ok(l.done && !l.ok, s);
  }
});

test('refusals: another account is never merged; mine and the cap say so', () => {
  const taken = I.statusLine({ status: 'refused', refusal: 'taken' }).text;
  assert.ok(/already has its own account/.test(taken) && /remove it from that account/.test(taken) && /never merged/.test(taken), taken);
  assert.ok(/on your account already/.test(I.refusalText({ refusal: 'mine' })));
  assert.ok(/maximum number of companions/.test(I.refusalText({ refusal: 'cap' })));
  // The signed path answers with the ingestor's text (no refusal code).
  const signed = I.statusLine({ status: 'error', error: 'this companion already has its own account. Sign in with it and remove it from that account' }, true).text;
  assert.ok(/never merged/.test(signed), signed);
  assert.strictEqual(I.refusalText({ error: 'the request expired' }), 'The request expired.');
});

test('issueError and removeError', () => {
  assert.ok(/heard here/.test(I.issueError({ status: 404 })));
  assert.ok(/on your account already/.test(I.issueError({ status: 409, message: 'this companion is on your account already' })));
  assert.ok(/maximum number of companions/.test(I.issueError({ status: 409, message: 'your account has the maximum number of companions' })));
  assert.ok(/session has ended/.test(I.issueError({ status: 401 })));
  assert.ok(/Too many/.test(I.issueError({ status: 429 })));
  assert.ok(/only companion/.test(I.removeError({ status: 409 })) && /delete the account/.test(I.removeError({ status: 409 })));
  assert.ok(/not on your account/.test(I.removeError({ status: 404 })));
});

test('pendingUsable: a stored code lives until it expires', () => {
  const now = 1_800_000_000_000;
  assert.strictEqual(I.pendingUsable({ requestId: 'a', code: 'X', expiresAt: now + 1 }, now), true);
  assert.strictEqual(I.pendingUsable({ requestId: 'a', code: 'X', expiresAt: now }, now), false);
  assert.strictEqual(I.pendingUsable({ requestId: 'a', expiresAt: now + 1 }, now), false);
  assert.strictEqual(I.pendingUsable(null, now), false);
});

test('admin: every companion of the account, oldest first', () => {
  assert.deepStrictEqual(JSON.parse(JSON.stringify(A.companionKeys(['aa', 'bb']))), { label: 'Companion keys', text: 'aa, bb' });
  assert.deepStrictEqual(JSON.parse(JSON.stringify(A.companionKeys(['aa']))), { label: 'Companion key', text: 'aa' });
  assert.strictEqual(A.companionKeys(undefined).text, '');
});

test('no HTML string from data in account-identities.js; no hardcoded colour in its CSS', () => {
  const src = fs.readFileSync(path.join(__dirname, 'public', 'account-identities.js'), 'utf8');
  assert.ok(!/innerHTML|insertAdjacentHTML|outerHTML/.test(src), 'account-identities.js builds HTML strings');
  const css = fs.readFileSync(path.join(__dirname, 'public', 'account.css'), 'utf8');
  const block = css.slice(css.indexOf('/* #1129')).replace(/\/\*[\s\S]*?\*\//g, '');
  assert.ok(block.length > 20, 'no #1129 CSS block');
  assert.ok(!/#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(/.test(block), 'a hardcoded colour in the #1129 CSS');
});

test('account.js: sign-in and add share the search and the Bluetooth/USB step', () => {
  const src = fs.readFileSync(path.join(__dirname, 'public', 'account.js'), 'utf8');
  assert.strictEqual((src.match(/\/nodes\/search\?q=/g) || []).length, 1, 'one companion search');
  assert.strictEqual((src.match(/CL\.selfInfo\(link\)/g) || []).length, 1, 'one Bluetooth/USB signing step');
  // #1170 M2: sign-in and add share one Bluetooth/USB session (withCompanion);
  // only the add posts {pubkey} for its challenge.
  assert.strictEqual((src.match(/return withCompanion\(kind, status, function \(link, i\)/g) || []).length, 1, 'the add proof runs in withCompanion');
  assert.ok(/withCompanion\(kind, deviceStatus, function \(link, info\)/.test(src), 'the sign-in runs in withCompanion');
  assert.ok(/call\('POST', '\/account\/login\/challenge', \{\}\)/.test(src), 'the sign-in challenge takes no pubkey');
  assert.ok(/signWithCompanion: signWithCompanion/.test(src) && /searchCompanions: searchCompanions/.test(src), 'the add flow gets both');
  const html = fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8');
  assert.ok(html.indexOf('account-identities.js?v=__BUST__') > html.indexOf('account.js?v=__BUST__'), 'loaded after account.js');
});

console.log('\n' + passed + ' passed, ' + failed + ' failed\n');
process.exit(failed ? 1 : 0);
