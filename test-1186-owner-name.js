/**
 * #1186 M2 — unit tests for the account page's owner-list name opt-in
 * (public/account.js), loaded into a vm context:
 *
 *   1. profileBody: the trimmed name, and the opt-in only with a name (the
 *      server refuses showNamePublic without one);
 *   2. profileSaved: the status line says whether the name is public;
 *      profileOutcome: a refusal shows the ingestor's reason and puts the
 *      box back; an unconfirmed write keeps it (review PR#1193 #6);
 *   3. the form: the checkbox and its one-line explanation sit next to the
 *      name, the old "not shown publicly" placeholder is gone, the tick and
 *      Save share one sender that waits for the ingestor (waitApplied) and
 *      the name input disables the box while it is empty.
 *
 * Usage: node test-1186-owner-name.js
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

function memStorage() {
  const m = new Map();
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k) };
}
function load(files) {
  const ctx = { localStorage: memStorage(), sessionStorage: memStorage(), console, Date, JSON, Math, encodeURIComponent, isFinite };
  ctx.window = ctx;
  vm.createContext(ctx);
  for (const f of files) vm.runInContext(fs.readFileSync(path.join(__dirname, 'public', f), 'utf8'), ctx, { filename: f });
  return ctx;
}
const j = (v) => JSON.parse(JSON.stringify(v));

console.log('\n=== #1186 M2 owner-list name opt-in ===\n');
const A = load(['my-nodes.js', 'account.js']).Account;
const src = fs.readFileSync(path.join(__dirname, 'public', 'account.js'), 'utf8');

test('profileBody: the trimmed name; the opt-in only with a name', () => {
  assert.deepStrictEqual(j(A.profileBody('  Anna ', true)), { displayName: 'Anna', showNamePublic: true });
  assert.deepStrictEqual(j(A.profileBody('Anna', false)), { displayName: 'Anna', showNamePublic: false });
  assert.deepStrictEqual(j(A.profileBody('   ', true)), { displayName: '', showNamePublic: false });
  assert.deepStrictEqual(j(A.profileBody(null, true)), { displayName: '', showNamePublic: false });
  assert.deepStrictEqual(j(A.profileBody('Anna', 'yes')), { displayName: 'Anna', showNamePublic: true });
});

test('profileSaved: says whether the name is public', () => {
  assert.ok(/shown on the public owner list/.test(A.profileSaved({ displayName: 'Anna', showNamePublic: true })));
  assert.ok(/not shown publicly/.test(A.profileSaved({ displayName: 'Anna', showNamePublic: false })));
  assert.ok(/not shown publicly/.test(A.profileSaved({ displayName: '', showNamePublic: false })));
});

test('profileOutcome: saved; a refusal shows the reason and reverts; not confirmed keeps the choice', () => {
  const AL = load(['account-links.js']).AccountLinks;
  const body = { displayName: 'Anna', showNamePublic: true };
  const done = A.profileOutcome(AL.writeOutcome({ status: 'done' }), body);
  assert.deepStrictEqual(j(done), { text: 'Saved. Your name is shown on the public owner list.', kind: 'success', revert: false });
  const refused = A.profileOutcome(AL.writeOutcome({ status: 'error', error: 'account not found' }), body);
  assert.deepStrictEqual(j(refused), { text: 'Could not save the name: account not found.', kind: 'error', revert: true });
  const bare = A.profileOutcome(AL.writeOutcome({ status: 'error' }), body);
  assert.deepStrictEqual(j(bare), { text: 'Could not save the name. Try again.', kind: 'error', revert: true });
  for (const st of [{ status: 'timeout' }, { status: 'gone' }, null]) {
    const o = A.profileOutcome(AL.writeOutcome(st), body);
    assert.strictEqual(o.revert, false, JSON.stringify(st) + ' reverts the box');
    assert.strictEqual(o.kind, 'warn');
    assert.ok(/may still be saved/.test(o.text), o.text);
  }
});

test('the form: checkbox with its explanation, disabled without a name, one sender that waits for the ingestor', () => {
  assert.ok(src.includes('data-testid="account-show-name-public"'), 'no checkbox');
  assert.ok(src.includes('> Show my name on the public owner list</label>'), 'no label');
  assert.ok(/id="acctNamePublicHint">Off by default\./.test(src), 'no one-line explanation');
  assert.ok(src.includes('aria-describedby="acctNamePublicHint"'), 'the explanation is not tied to the box');
  assert.ok(!src.includes('Optional, not shown publicly'), 'the old placeholder says the name is never public');
  assert.ok(/\(acc\.displayName \? '' : ' disabled'\)/.test(src), 'the box is not disabled without a saved name');
  assert.ok(/nameInput\.addEventListener\('input', nameChanged\)/.test(src), 'typing does not update the box');
  assert.ok(/namePublic\.addEventListener\('change', function \(\) \{ saveProfile\(namePublic\); \}\)/.test(src), 'a tick does not save with the box as its opener');
  const save = src.slice(src.indexOf('function saveProfile(opener)'), src.indexOf("nameInput.addEventListener('input'"));
  assert.ok(save.length > 0 && /landFocus\(el, revert \|\| opener\.disabled \? el\.querySelector\('#acctStatus'\) : opener\)/.test(save),
    'a settled save does not give focus back to its opener, or to the status line when it went back (#1190)');
  assert.ok(/call\('POST', '\/account\/profile', body\)/.test(save) && /waitApplied\(res && res\.requestId/.test(save),
    'the save does not wait for the applied write (the read that drops the owner list)');
  assert.strictEqual((src.match(/'\/account\/profile'/g) || []).length, 1, 'more than one profile sender');
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
