/**
 * Gateway admin keys — unit tests for public/account-adminkeys.js, the
 * account page's view of the admin console's reports per owned repeater,
 * loaded into a vm context with a small fake DOM.
 *
 *   1. where it is offered: the console reachable from this host, a
 *      verified link, a repeater;
 *   2. the wording: key statuses, keys, list entries and which are marked,
 *      the list's line, the load errors;
 *   3. the block: closed and unread until opened, one read per node, the
 *      keys and the list drawn as text, the empty states, a failed read
 *      said with "Try again";
 *   4. no HTML string and no hardcoded colour; the page loads the module.
 *
 * Usage: node test-account-adminkeys.js
 */
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

let passed = 0, failed = 0;
const tests = [];
function test(name, fn) { tests.push([name, fn]); }

// ── A fake DOM: enough for createElement, text, attributes and events ──
function El(tag) {
  this.tagName = tag.toUpperCase();
  this.children = [];
  this.attrs = {};
  this.listeners = {};
  this.text = '';
  this.className = '';
  this.open = false;
}
Object.defineProperty(El.prototype, 'textContent', {
  get() { return this.text + this.children.map((c) => c.textContent).join(''); },
  set(v) { this.children = []; this.text = String(v); }
});
El.prototype.appendChild = function (c) { this.children.push(c); return c; };
El.prototype.setAttribute = function (k, v) { this.attrs[k] = String(v); };
El.prototype.getAttribute = function (k) { return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null; };
El.prototype.addEventListener = function (t, f) { (this.listeners[t] = this.listeners[t] || []).push(f); };
El.prototype.fire = function (t) { (this.listeners[t] || []).forEach((f) => f({ type: t })); };

function all(node, pred, out) {
  out = out || [];
  if (pred(node)) out.push(node);
  node.children.forEach((c) => all(c, pred, out));
  return out;
}
const byTestid = (node, id) => all(node, (n) => n.getAttribute('data-testid') === id)[0] || null;
const texts = (ul) => ul.children.map((li) => [li.textContent, li.getAttribute('data-flag')]);

const ctx = { console, Date, JSON, Math, Number, String, encodeURIComponent, document: { createElement: (t) => new El(t) } };
ctx.window = ctx;
vm.createContext(ctx);
const SRC = fs.readFileSync(path.join(__dirname, 'public', 'account-adminkeys.js'), 'utf8');
vm.runInContext(SRC, ctx, { filename: 'account-adminkeys.js' });
const K = ctx.AccountAdminKeys;
const j = (v) => JSON.parse(JSON.stringify(v));
const flush = () => new Promise((r) => setImmediate(r));
const day = (ms) => new Date(ms).toLocaleString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
const dayTime = (ms) => new Date(ms).toLocaleString(undefined, { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });

const HILL = 'a1'.repeat(32);
const LINK = { pubkey: HILL, name: 'Hilltop', tier: 'verified', role: 'repeater' };
const T0 = Date.UTC(2026, 11, 8, 15, 4);

console.log('\n=== the account page\'s admin keys (account-adminkeys.js) ===\n');

// ── 1. Where it is offered ──────────────────────────────────────────────

test('offered: the console reachable from this host, a verified link, a repeater', () => {
  assert.strictEqual(K.offered(LINK, true), true);
  assert.strictEqual(K.offered({ tier: 'verified', role: ' Repeater ' }, true), true, 'the role read as the console reads it');
  assert.strictEqual(K.offered(LINK, false), false, 'no console from this host');
  assert.strictEqual(K.offered(LINK, undefined), false);
  assert.strictEqual(K.offered({ tier: 'self_reported', role: 'repeater' }, true), false, 'the read needs a verified link');
  assert.strictEqual(K.offered({ tier: 'verified', role: 'room' }, true), false, 'the console handles repeaters only');
  assert.strictEqual(K.offered({ tier: 'verified', role: 'companion' }, true), false);
  assert.strictEqual(K.offered({ tier: 'verified' }, true), false, 'no role');
  assert.strictEqual(K.offered(null, true), false);
});

// ── 2. The wording ──────────────────────────────────────────────────────

test('statusText: the four statuses in the contract\'s words; anything else unknown', () => {
  assert.deepStrictEqual(['pending', 'enrolled', 'removal_requested', 'removed'].map(K.statusText),
    ['pending', 'enrolled', 'removal requested', 'removed (seen in the node’s memory)']);
  assert.strictEqual(K.statusText('changed'), 'unknown');
  assert.strictEqual(K.statusText('constructor'), 'unknown', 'not from the prototype');
  assert.strictEqual(K.statusText(undefined), 'unknown');
});

test('keyText: the first 6 bytes as the list shows them, the status, since when it was reported', () => {
  assert.strictEqual(K.keyText({ key: 'ab'.repeat(32), status: 'enrolled', firstAt: T0 - 86400000, reportedAt: T0 }),
    'abababababab · enrolled · since ' + day(T0));
  assert.strictEqual(K.keyText({ key: 'cd'.repeat(32), status: 'removal_requested', firstAt: T0, reportedAt: T0 }),
    'cdcdcdcdcdcd · removal requested · since ' + day(T0));
});

test('entryText: who explains each entry; an unexplained admin entry and a key back after removal are marked', () => {
  const E = (e) => j(K.entryText(e));
  assert.deepStrictEqual(E({ prefix: 'c0ffee000001', perms: 3, admin: true, known: 'telemetry', key: 'c0ffee'.repeat(10) + 'c0ff' }),
    { text: 'c0ffee000001 · admin · MeshView’s telemetry key', flag: false });
  assert.deepStrictEqual(E({ prefix: 'b0b0b0b0b0b0', perms: 3, admin: true, known: 'companion' }),
    { text: 'b0b0b0b0b0b0 · admin · your companion', flag: false });
  assert.deepStrictEqual(E({ prefix: 'abababababab', perms: 3, admin: true, known: 'reported', status: 'enrolled' }),
    { text: 'abababababab · admin · one of your admin keys, enrolled', flag: false });
  assert.deepStrictEqual(E({ prefix: '0123456789ab', perms: 3, admin: true, known: '' }),
    { text: '0123456789ab · admin · no key you know · Check this: no key you know explains this admin entry', flag: true });
  assert.deepStrictEqual(E({ prefix: '0123456789ab', perms: 1, admin: false, known: '' }),
    { text: '0123456789ab · read-only · no key you know', flag: false }, 'not admin: shown, not marked');
  assert.deepStrictEqual(E({ prefix: 'abababababab', perms: 3, admin: true, known: 'reported', status: 'removed', backAfterRemoval: true }),
    { text: 'abababababab · admin · one of your admin keys, removed (seen in the node’s memory) · Check this: it was ' +
      'reported removed, and it is back', flag: true });
  assert.deepStrictEqual(E({ prefix: 'abababababab', perms: 0x83, admin: true, known: 'toString' }),
    { text: 'abababababab · admin · no key you know', flag: false }, 'the role from the low bits; who not from the prototype');
  assert.deepStrictEqual([0, 1, 2, 3].map((p) => K.entryText({ prefix: 'x', perms: p, known: 'companion' }).text.split(' · ')[1]),
    ['guest', 'read-only', 'read-write', 'admin']);
});

test('listSummary: when it was read, its admin entries, how many to check', () => {
  const tel = { prefix: 'c0ffee000001', perms: 3, admin: true, known: 'telemetry' };
  const unk = { prefix: '0123456789ab', perms: 3, admin: true, known: '' };
  const guest = { prefix: '9999999999ab', perms: 0, admin: false, known: '' };
  const back = { prefix: 'abababababab', perms: 3, admin: true, known: 'reported', status: 'removed', backAfterRemoval: true };
  assert.strictEqual(K.listSummary({ readAt: T0, entries: [tel] }), 'Read ' + dayTime(T0) + ': 1 admin entry, none to check.');
  assert.strictEqual(K.listSummary({ readAt: T0, entries: [tel, guest, unk, back] }), 'Read ' + dayTime(T0) + ': 3 admin entries, 2 to check.');
  assert.strictEqual(K.listSummary({ readAt: T0, entries: [guest] }), 'Read ' + dayTime(T0) + ': 0 admin entries, none to check.');
});

test('loadError: signed out, no console or no link, the server\'s words, the network', () => {
  assert.strictEqual(K.loadError({ status: 401, message: 'x' }), 'You are signed out. Sign in again to see this.');
  assert.strictEqual(K.loadError({ status: 404, message: 'Not found' }),
    'Not available: the admin console is off on this site, or this node is no longer linked to your account.');
  assert.strictEqual(K.loadError({ status: 500, message: 'could not read the admin keys' }), 'This did not load: could not read the admin keys.');
  assert.strictEqual(K.loadError({ status: 503, message: 'Busy.' }), 'This did not load: Busy.', 'no second full stop');
  assert.strictEqual(K.loadError(new TypeError('Failed to fetch')), 'This did not load. Check the connection and try again.');
  assert.strictEqual(K.loadError({ status: 500, message: '' }), 'This did not load. Check the connection and try again.');
  assert.strictEqual(K.loadError(null), 'This did not load. Check the connection and try again.');
});

// ── 3. The block ────────────────────────────────────────────────────────

function deferredCall() {
  const calls = [];
  const call = (method, p) => new Promise((resolve, reject) => { calls.push({ method, path: p, resolve, reject }); });
  return { calls, call };
}

const RESP = {
  keys: [
    { key: 'ab'.repeat(32), status: 'enrolled', firstAt: T0 - 3600000, reportedAt: T0 - 60000 },
    { key: 'cd'.repeat(32), status: 'removal_requested', firstAt: T0 - 7200000, reportedAt: T0 }
  ],
  accessList: { readAt: T0, entries: [
    { prefix: 'abababababab', perms: 3, admin: true, known: 'reported', key: 'ab'.repeat(32), status: 'enrolled', backAfterRemoval: false },
    { prefix: 'b0b0b0b0b0b0', perms: 3, admin: true, known: 'companion', key: 'b0'.repeat(32), backAfterRemoval: false },
    { prefix: '0123456789ab', perms: 3, admin: true, known: '', backAfterRemoval: false }
  ] },
  coOwners: true,
  max: 20
};

test('mount: nothing where it is not offered, or without a way to read', () => {
  const card = new El('li');
  assert.strictEqual(K.mount(card, LINK, { call: () => null, adminConsole: false }), null);
  assert.strictEqual(K.mount(card, { tier: 'verified', role: 'room', pubkey: HILL }, { call: () => null, adminConsole: true }), null);
  assert.strictEqual(K.mount(card, LINK, { adminConsole: true }), null, 'no call');
  assert.strictEqual(K.mount(card, LINK, null), null);
  assert.strictEqual(K.mount(null, LINK, { call: () => null, adminConsole: true }), null);
  assert.strictEqual(card.children.length, 0);
});

test('mount: a closed block that reads nothing until it is opened, then reads this node once', async () => {
  const card = new El('li');
  const d = deferredCall();
  const box = K.mount(card, LINK, { call: d.call, adminConsole: true });
  assert.strictEqual(card.children[0], box);
  assert.strictEqual(box.tagName, 'DETAILS');
  assert.strictEqual(box.open, false);
  assert.strictEqual(box.getAttribute('data-testid'), 'account-admin-keys');
  assert.strictEqual(box.children[0].tagName, 'SUMMARY');
  assert.strictEqual(box.children[0].textContent, 'Admin keys and access list');
  box.fire('toggle');
  assert.strictEqual(d.calls.length, 0, 'a toggle that closes reads nothing');
  box.open = true;
  box.fire('toggle');
  assert.deepStrictEqual(d.calls.map((c) => [c.method, c.path]), [['GET', '/account/nodes/' + HILL + '/admin-keys']]);
  const body = box.children[1];
  assert.strictEqual(body.getAttribute('aria-live'), 'polite');
  assert.strictEqual(body.getAttribute('data-state'), 'loading');
  assert.strictEqual(body.textContent, 'Loading…');
  box.open = false; box.fire('toggle'); box.open = true; box.fire('toggle');
  assert.strictEqual(d.calls.length, 1, 'not again while it reads');
  d.calls[0].resolve(j(RESP));
  await flush();
  assert.strictEqual(body.getAttribute('data-state'), 'ready');
  box.open = false; box.fire('toggle'); box.open = true; box.fire('toggle');
  assert.strictEqual(d.calls.length, 1, 'not again once read');
});

test('mount: the node key is encoded into the path', () => {
  const d = deferredCall();
  const box = K.mount(new El('li'), { pubkey: 'a/b?c', tier: 'verified', role: 'repeater' }, { call: d.call, adminConsole: true });
  box.open = true; box.fire('toggle');
  assert.strictEqual(d.calls[0].path, '/account/nodes/a%2Fb%3Fc/admin-keys');
});

test('the drawn reports: the keys, the list with its line and marks, the co-owner note', async () => {
  const d = deferredCall();
  const box = K.mount(new El('li'), LINK, { call: d.call, adminConsole: true });
  box.open = true; box.fire('toggle');
  d.calls[0].resolve(j(RESP));
  await flush();
  const body = box.children[1];
  assert.deepStrictEqual(body.children.map((c) => c.tagName), ['P', 'H3', 'UL', 'H3', 'P', 'UL', 'P']);
  assert.strictEqual(body.children[0].textContent, 'What your admin console reported. Only you see this. ' +
    'To check or remove keys, open the admin console from the node’s page.');
  assert.deepStrictEqual([body.children[1].textContent, body.children[3].textContent], ['Your admin keys', 'Last access list']);
  assert.strictEqual(body.children[1].className, 'acct-h3');
  assert.deepStrictEqual(texts(byTestid(body, 'account-admin-keys-keys')), [
    ['abababababab · enrolled · since ' + day(T0 - 60000), null],
    ['cdcdcdcdcdcd · removal requested · since ' + day(T0), null]
  ]);
  assert.strictEqual(byTestid(body, 'account-admin-keys-summary').textContent, 'Read ' + dayTime(T0) + ': 3 admin entries, 1 to check.');
  assert.deepStrictEqual(texts(byTestid(body, 'account-admin-keys-list')), [
    ['abababababab · admin · one of your admin keys, enrolled', null],
    ['b0b0b0b0b0b0 · admin · your companion', null],
    ['0123456789ab · admin · no key you know · Check this: no key you know explains this admin entry', 'yes']
  ]);
  assert.strictEqual(body.children[6].textContent, 'Another account also owns this node. Its admin keys show in the list as keys ' +
    'you do not know.');
});

test('the drawn reports when there are none: no keys, no list, no co-owner note', async () => {
  const d = deferredCall();
  const box = K.mount(new El('li'), LINK, { call: d.call, adminConsole: true });
  box.open = true; box.fire('toggle');
  d.calls[0].resolve({ keys: [], accessList: null, coOwners: false, max: 20 });
  await flush();
  const body = box.children[1];
  assert.deepStrictEqual(body.children.map((c) => c.textContent).slice(1), [
    'Your admin keys',
    'Your admin console has reported no admin key for this node.',
    'Last access list',
    'No access list yet. The admin console reads one when it checks the node.'
  ]);
  assert.strictEqual(byTestid(body, 'account-admin-keys-keys'), null);
  assert.strictEqual(byTestid(body, 'account-admin-keys-list'), null);
});

test('a failed read is said with "Try again", which reads again; so does opening it again', async () => {
  const d = deferredCall();
  const box = K.mount(new El('li'), LINK, { call: d.call, adminConsole: true });
  box.open = true; box.fire('toggle');
  d.calls[0].reject(Object.assign(new Error('Not found'), { status: 404 }));
  await flush();
  const body = box.children[1];
  assert.strictEqual(body.getAttribute('data-state'), 'error');
  assert.strictEqual(body.children[0].textContent, K.loadError({ status: 404 }));
  assert.strictEqual(body.children[0].getAttribute('role'), 'alert');
  const again = byTestid(body, 'account-admin-keys-retry');
  assert.strictEqual(again.tagName, 'BUTTON');
  assert.strictEqual(again.type, 'button');
  assert.strictEqual(again.textContent, 'Try again');
  again.fire('click');
  assert.strictEqual(d.calls.length, 2);
  assert.strictEqual(body.getAttribute('data-state'), 'loading');
  d.calls[1].reject(new TypeError('Failed to fetch'));
  await flush();
  assert.strictEqual(body.children[0].textContent, 'This did not load. Check the connection and try again.');
  box.open = false; box.fire('toggle'); box.open = true; box.fire('toggle');
  assert.strictEqual(d.calls.length, 3, 'opened again after a failure: read again');
  d.calls[2].resolve(j(RESP));
  await flush();
  assert.strictEqual(body.getAttribute('data-state'), 'ready');
  assert.strictEqual(byTestid(body, 'account-admin-keys-retry'), null);
});

// ── 4. The files ────────────────────────────────────────────────────────

test('no HTML string in the module, and no hardcoded colour in its CSS', () => {
  assert.doesNotMatch(SRC, /innerHTML|outerHTML|insertAdjacentHTML|document\.write/);
  const css = fs.readFileSync(path.join(__dirname, 'public', 'account.css'), 'utf8');
  const rules = css.split('\n').filter((l) => /acct-adminkeys/.test(l));
  assert.ok(rules.length >= 5, 'the block\'s rules are there');
  rules.forEach((l) => assert.doesNotMatch(l, /#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(/, l));
});

test('the page loads the module after account-links.js, and the owner card mounts it', () => {
  const html = fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8');
  const links = html.indexOf('src="account-links.js?v=__BUST__"');
  const mine = html.indexOf('src="account-adminkeys.js?v=__BUST__"');
  assert.ok(links > 0 && mine > links, 'loaded, after account-links.js');
  const linksSrc = fs.readFileSync(path.join(__dirname, 'public', 'account-links.js'), 'utf8');
  assert.match(linksSrc, /root\.AccountAdminKeys\.mount\(panel, l, deps\)/);
  const accSrc = fs.readFileSync(path.join(__dirname, 'public', 'account.js'), 'utf8');
  assert.match(accSrc, /adminConsole: adminConsole\(\),/, 'the account page passes the config\'s flag');
});

(async () => {
  for (const [name, fn] of tests) {
    try { await fn(); passed++; console.log('  ✓ ' + name); }
    catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.stack || e)); }
  }
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})();
