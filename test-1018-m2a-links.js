/**
 * #1018 M2a — unit tests for the pure helpers of public/account-links.js
 * (node links on the account page) and public/account-owners-admin.js (the
 * administrator's Node Owners list), loaded into a vm context.
 *
 *   1. only repeaters and rooms from My nodes can be linked, and not the
 *      ones the account already verifiably owns;
 *   2. the per-node chips (pending, linked, expired, refused for the cap or
 *      the daily limit) and when a request is decided;
 *   3. the commands per node, and names the CLI refuses;
 *   4. the wording: tiers (never "verified" for self-reported), the roster
 *      summary, every notice kind, never naming another owner;
 *   5. a queued write's outcome: success only once the ingestor says done
 *      (review PR#1062 F2); the objection form's rule, the stored pending link's lifetime, the
 *      issue errors;
 *   6. the admin filters;
 *   7. no hardcoded colour in the M2a CSS, and no HTML string built from
 *      data in the two modules;
 *   8. account.js sends every My nodes write through sendMyNodes (review
 *      PR#1062 F5).
 *
 * Usage: node test-1018-m2a-links.js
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

function load(files) {
  const ctx = { console, Date, JSON, Math, encodeURIComponent, decodeURIComponent, isFinite, location: { hash: '' } };
  ctx.window = ctx;
  vm.createContext(ctx);
  for (const f of files) vm.runInContext(fs.readFileSync(path.join(__dirname, 'public', f), 'utf8'), ctx, { filename: f });
  return ctx;
}
const j = (v) => JSON.parse(JSON.stringify(v));
const K = (c) => c.repeat(64);

console.log('\n=== #1018 M2a node links (account-links.js, account-owners-admin.js) ===\n');

// account.js first, as on the page: the modules share its dateText (#1170 I2).
const ctx = load(['account.js', 'account-links.js', 'account-owners-admin.js']);
const L = ctx.AccountLinks;
const A = ctx.AccountOwnersAdmin;

test('linkable: repeaters and rooms only, without the ones already verified', () => {
  const my = [
    { pubkey: K('1'), name: 'Hill', role: 'repeater' },
    { pubkey: K('2'), name: 'Club', role: 'Room' },
    { pubkey: K('3'), name: 'Phone', role: 'companion' },
    { pubkey: K('4'), name: 'Weather', role: 'sensor' },
    { pubkey: K('5'), name: 'Mine', role: 'repeater' },
    { pubkey: K('6'), name: 'Self', role: 'repeater' },
    { pubkey: K('7'), name: 'NoRole' },
  ];
  const links = [{ pubkey: K('5'), tier: 'verified' }, { pubkey: K('6'), tier: 'self_reported' }];
  assert.deepStrictEqual(j(L.linkable(my, links)).map(n => n.name), ['Hill', 'Club', 'Self']);
  assert.deepStrictEqual(j(L.linkable(null, null)), []);
});

test('linkable: a node gone from the live My nodes list is not offered, whatever the server\'s list says (PR#1062 F4)', () => {
  const my = [
    { pubkey: K('1'), name: 'Hill', role: 'repeater' },
    { pubkey: K('2'), name: 'Club', role: 'room' },
  ];
  assert.deepStrictEqual(j(L.linkable(my, [], [K('2').toUpperCase()])).map(n => n.name), ['Club']);
  assert.deepStrictEqual(j(L.linkable(my, [], [])), []);
  assert.deepStrictEqual(j(L.linkable(my, [], undefined)).map(n => n.name), ['Hill', 'Club'], 'no live list: the server\'s list');
});

test('chips: each state, and refusals say why', () => {
  assert.strictEqual(L.chip('linked').kind, 'success');
  assert.strictEqual(L.chip('pending').done, false);
  assert.strictEqual(L.chip('expired').done, true);
  assert.match(L.chip('refused', 'cap').text, /maximum number of owners/);
  assert.match(L.chip('refused', 'rate').text, /too many new owners today/);
  assert.strictEqual(L.chip(undefined).done, false);
});

test('batchDone: only when every node is decided, or the request failed', () => {
  assert.strictEqual(L.batchDone(null), false);
  assert.strictEqual(L.batchDone({ status: 'queued', nodes: [] }), false);
  assert.strictEqual(L.batchDone({ status: 'error' }), true);
  assert.strictEqual(L.batchDone({ status: 'pending', nodes: [{ status: 'linked' }, { status: 'pending' }] }), false);
  assert.strictEqual(L.batchDone({ status: 'pending', nodes: [{ status: 'linked' }, { status: 'refused', refusal: 'cap' }, { status: 'expired' }] }), true);
  assert.strictEqual(L.batchDone({ status: 'pending', nodes: [] }), false);
});

test('writeOutcome: only the ingestor\'s "done" is success; a refusal carries its reason (PR#1062 F2)', () => {
  const o = (st) => j(L.writeOutcome(st));
  assert.deepStrictEqual(o({ status: 'done' }), { done: true, ok: true, unknown: false, error: '' });
  assert.deepStrictEqual(o({ status: 'queued' }), { done: false, ok: false, unknown: false, error: '' });
  assert.deepStrictEqual(o({ status: 'error', error: 'the objection is not open' }),
    { done: true, ok: false, unknown: false, error: 'the objection is not open' });
  assert.deepStrictEqual(o({ status: 'error' }), { done: true, ok: false, unknown: false, error: '' });
  // The poll ended without an answer: not confirmed, never success.
  for (const st of [null, undefined, {}, { status: 'gone' }, { status: 'timeout' }, { status: 'pending' }]) {
    const r = o(st);
    assert.ok(r.done && !r.ok && r.unknown, JSON.stringify(st) + ' → ' + JSON.stringify(r));
  }
});

test('commands per node: set name with the suggested name, then advert', () => {
  assert.deepStrictEqual(j(L.cliLines({ suggestedName: 'Hilltop 7KX9QM' })), ['set name Hilltop 7KX9QM', 'advert']);
  assert.strictEqual(L.cliNameProblem('Hilltop 7KX9QM'), false);
  for (const bad of ['Hill, top', 'a:b', 'x[1]', 'q?', 'st*r', 'back\\slash']) assert.strictEqual(L.cliNameProblem(bad), true, bad);
});

test('tiers: self-reported is never called verified', () => {
  assert.strictEqual(L.tierLabel('verified'), 'Verified owner');
  assert.strictEqual(L.tierLabel('self_reported'), 'Admin login (self-reported)');
  assert.ok(!/verified/i.test(L.tierLabel('self_reported')));
});

test('roster summary', () => {
  assert.strictEqual(L.rosterSummary([]), 'You are the only owner.');
  assert.strictEqual(L.rosterSummary([{ tier: 'verified' }]), '1 co-owner (1 verified)');
  assert.strictEqual(L.rosterSummary([{ tier: 'verified' }, { tier: 'verified' }, { tier: 'self_reported' }]), '3 co-owners (2 verified, 1 self-reported)');
});

test('notices: every kind has its own words and names no other owner', () => {
  const kinds = ['co_owner_added', 'co_owner_left', 'link_removed_by_admin', 'evicted_at_cap', 'objection_opened', 'objection_decided'];
  const texts = new Set();
  for (const kind of kinds) {
    const t = L.noticeText({ kind, nodeName: 'Hilltop', tier: 'verified', createdAt: Date.UTC(2026, 10, 29), outcome: 'upheld', linkId: 'f'.repeat(32) });
    assert.ok(t.includes('Hilltop'), kind);
    assert.ok(!t.includes('f'.repeat(8)), kind + ' names a link');
    texts.add(t);
  }
  assert.strictEqual(texts.size, kinds.length);
  assert.match(L.noticeText({ kind: 'co_owner_added', nodeName: 'Hill', tier: 'self_reported', createdAt: 0 }), /self-reported/);
  assert.match(L.noticeText({ kind: 'objection_decided', nodeName: 'Hill', outcome: 'dismissed' }), /kept/);
  assert.match(L.noticeText({ kind: 'objection_decided', nodeName: 'Hill', outcome: 'upheld' }), /removed/);
  assert.match(L.noticeText({ kind: 'co_owner_left' }), /your node/);
});

test('objection form: a known reason, a note of at most 200 characters', () => {
  assert.strictEqual(L.objectionValid('not_an_owner', ''), true);
  assert.strictEqual(L.objectionValid('default_password', 'x'.repeat(200)), true);
  assert.strictEqual(L.objectionValid('other', 'x'.repeat(201)), false);
  assert.strictEqual(L.objectionValid('spite', ''), false);
  assert.strictEqual(L.objectionValid('other', '🚫'.repeat(200)), true, 'characters, not UTF-16 units');
});

test('a stored pending link is resumed only before its code runs out', () => {
  const p = { requestId: 'a'.repeat(16), code: '7KX9QM', nodes: [], expiresAt: 1000 };
  assert.strictEqual(L.pendingUsable(p, 999), true);
  assert.strictEqual(L.pendingUsable(p, 1000), false);
  assert.strictEqual(L.pendingUsable({ requestId: 'x' }, 0), false);
  assert.strictEqual(L.pendingUsable(null, 0), false);
});

test('issue errors', () => {
  assert.match(L.issueError({ status: 404 }), /not a repeater, room server or Scout/);
  assert.match(L.issueError({ status: 409, message: 'this node already has the maximum number of owners' }), /maximum/);
  assert.match(L.issueError({ status: 429 }), /Too many/);
  assert.match(L.issueError({}), /could not/);
});

test('admin filters', () => {
  assert.strictEqual(A.parseFilter('#/tools/node-owners?filter=objections'), 'objections');
  assert.strictEqual(A.parseFilter('#/tools/node-owners?filter=nope'), 'active');
  assert.strictEqual(A.parseFilter('#/tools/node-owners'), 'active');
  assert.strictEqual(A.filterQuery('objections'), 'status=active&objection=open');
  assert.strictEqual(A.filterQuery('self_reported'), 'status=active&tier=self_reported');
  assert.strictEqual(A.filterQuery('x'), 'status=active');
  assert.match(A.linkSummary({ tier: 'self_reported', method: 'admin_login', status: 'active' }), /self-reported/);
  assert.match(A.linkSummary({ tier: 'verified', method: 'manual', status: 'removed', endedBy: 'admin' }), /removed by admin/);
});

test('no hardcoded colour in the M2a CSS block', () => {
  const css = fs.readFileSync(path.join(__dirname, 'public', 'account.css'), 'utf8');
  const block = css.slice(css.indexOf('/* #1018 M2a'));
  assert.ok(block.length > 100, 'the M2a block exists');
  assert.ok(!/#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(/i.test(block.replace(/\/\*[\s\S]*?\*\//g, '')), 'a colour outside a variable');
});

test('no HTML string built from data: neither module assigns innerHTML', () => {
  for (const f of ['account-links.js', 'account-owners-admin.js']) {
    const src = fs.readFileSync(path.join(__dirname, 'public', f), 'utf8');
    assert.ok(!/\.innerHTML\s*=|insertAdjacentHTML|outerHTML\s*=/.test(src), f);
  }
});

test('index.html loads both modules after account.js', () => {
  const html = fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8');
  const a = html.indexOf('src="account.js'), b = html.indexOf('src="account-links.js'), c = html.indexOf('src="account-owners-admin.js');
  assert.ok(a > 0 && b > a && c > b, 'order ' + [a, b, c]);
});

// Review PR#1062 F5: the migration's "Add all" posted the list itself and
// skipped trackWrite, so the link picker kept the old list. Every My nodes
// write must go through sendMyNodes, which follows each 202.
test('account.js sends My nodes writes only through sendMyNodes (F5)', () => {
  const src = fs.readFileSync(path.join(__dirname, 'public', 'account.js'), 'utf8');
  const sends = src.split('\n').filter((l) => l.includes("'/account/my-nodes'"));
  assert.strictEqual(sends.length, 1, 'one sender of /account/my-nodes: ' + sends.join(' | '));
  // #1685: sendMyNodes(body, onFail) hands its onFail to trackWrite.
  const fn = /function sendMyNodes\(body, onFail\) \{[\s\S]*?\n  \}/.exec(src);
  assert.ok(fn && fn[0].includes("'/account/my-nodes'") && /trackWrite\(res, onFail\)/.test(fn[0]), 'sendMyNodes posts and follows the 202');
  assert.ok(/op: 'set'[^\n]*/.test(src) && /sendMyNodes\(\{ op: 'set'/.test(src), 'Add all uses sendMyNodes');
});

console.log('\n' + passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
