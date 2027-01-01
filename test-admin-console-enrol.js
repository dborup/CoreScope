#!/usr/bin/env node
/* Unit tests for the admin console's node and key screen
 * (admin-console/enrol.js mount; contract docs/specs/gateway-downlink.md §10
 * and §11 step 1).
 *
 * The screen runs on a small fake document, a fake key store, a fake admin
 * passkey and a fake API, so each step of the flow is checked without a
 * browser: which node is chosen, making and unlocking with the passkey, the
 * key and its setperm command, the account's report, locking (the handle
 * itself, not only the screen), the idle poll, a lost session. The pure helpers are in test-admin-console-keystore.js;
 * the real browser flow is test-admin-console-e2e.js.
 */
'use strict';

const assert = require('assert');
const EN = require('./admin-console/enrol.js');
const KS = require('./admin-console/keystore.js');
const MC = require('./public/mesh-crypto.js');

let passed = 0, failed = 0;
const tests = [];
function test(name, fn) { tests.push([name, fn]); }

// --- fakes ---

const firing = { now: false };

function fakeElement(id) {
  const el = {
    id, hidden: true, textContent: '', value: '', disabled: false, children: [], attrs: {}, listeners: {},
    addEventListener(type, fn) { (el.listeners[type] = el.listeners[type] || []).push(fn); },
    replaceChildren(...c) { el.children = c; },
    setAttribute(k, v) { el.attrs[k] = String(v); },
    // As the DOM: null for an attribute not set.
    getAttribute(k) { return Object.prototype.hasOwnProperty.call(el.attrs, k) ? el.attrs[k] : null; },
    removeAttribute(k) { delete el.attrs[k]; },
    // A user's tap or submit: firing.now is true only while the handlers
    // run, so a prompt asked later than that is caught.
    fire(type) {
      firing.now = true;
      try { (el.listeners[type] || []).forEach((f) => f({ preventDefault() { el.prevented = true; } })); } finally { firing.now = false; }
    },
  };
  return el;
}

function fakeWin() {
  const els = new Map();
  const doc = {
    getElementById(id) { if (!els.has(id)) els.set(id, fakeElement(id)); return els.get(id); },
    createElement(tag) { const e = fakeElement(''); e.tag = tag; return e; },
  };
  const win = {
    document: doc, intervals: new Map(), cleared: [], listeners: {}, copied: [],
    setInterval(fn, ms) { const id = win.intervals.size + 1; win.intervals.set(id, { fn, ms }); return id; },
    clearInterval(id) { win.cleared.push(id); },
    addEventListener(type, fn) { (win.listeners[type] = win.listeners[type] || []).push(fn); },
    navigator: { clipboard: { writeText: async (t) => { if (win.clipboardFails) throw new Error('denied'); win.copied.push(t); } } },
  };
  win.el = (id) => doc.getElementById(id);
  return win;
}

const HILL = 'a1'.repeat(32), VALLEY = 'b2'.repeat(32), OTHER = 'c3'.repeat(32);

function fakeHandle(store) {
  const h = {
    locked: false, lockCalls: 0,
    isLocked() { return h.locked; },
    lock() { h.locked = true; h.lockCalls++; },
    // own: this passkey's records, when a test sets them apart from the
    // store's (another admin passkey has other keys).
    own: null,
    async listKeys() {
      if (h.locked) throw Object.assign(new Error('locked'), { code: 'locked' });
      // A gate holds the first answer back, as a slow IndexedDB would.
      if (store.listGate) { const g = store.listGate; store.listGate = null; await g; }
      if (store.listError) throw store.listError;
      return (h.own || store.keys).slice();
    },
    async ensureKey(node) {
      if (h.locked) throw Object.assign(new Error('locked'), { code: 'locked' });
      store.ensured.push(node);
      const pubKey = (store.keys.length + 1).toString(16).padStart(2, '0').repeat(32);
      const k = { nodePub: node, pubKey, status: 'pending', created: true, fingerprint: KS.fingerprint(pubKey) };
      store.keys.push(k);
      return k;
    },
  };
  return h;
}

function fakeKeys(opts) {
  const store = { keys: ((opts && opts.keys) || []).slice(), ensured: [], handles: [], unlocks: [], listGate: opts && opts.listGate };
  return {
    store,
    idleMs: (opts && opts.idleMs) || 600000,
    async hasNodeRecords() {
      if (opts && opts.recordsError) throw new Error('no IndexedDB');
      return !!(opts && opts.records);
    },
    async unlock(a, prf) {
      assert.strictEqual(a, ME.account);
      store.unlocks.push(MC.toHex(prf));
      if (store.unlockError) throw store.unlockError;
      const h = fakeHandle(store);
      store.handles.push(h);
      return h;
    },
  };
}

// The admin passkey (passkey.js): its PRF bytes, or opts.why as why not.
function fakePasskey(opts) {
  const o = Object.assign({}, opts);
  const pk = {
    o, registers: [], unlocks: [], prompts: [],
    unavailable() { return o.unavailable || null; },
    async register(label, confirm) {
      pk.registers.push(label);
      pk.confirms = (pk.confirms || []).concat([confirm]);
      pk.prompts.push(firing.now);
      if (o.registerError) throw Object.assign(new Error('x'), { code: o.registerError });
      return { prf: o.half ? null : new Uint8Array(32).fill(0x11) };
    },
    async unlock() {
      pk.unlocks.push(1);
      pk.prompts.push(firing.now);
      if (o.unlockError) throw Object.assign(new Error('x'), { code: o.unlockError });
      return new Uint8Array(32).fill(0x22);
    },
  };
  return pk;
}
const MADE = '11'.repeat(32), TAPPED = '22'.repeat(32);

const ME = { companion: '0a1b2c3d', account: '0123456789abcdef0123456789abcdef', expiresAt: 1 };

function fakeApi(routes) {
  const calls = [];
  const api = async (method, path, body, timeoutMs) => {
    calls.push(timeoutMs === undefined ? { method, path, body } : { method, path, body, timeoutMs });
    const r = routes[method + ' ' + path];
    const out = typeof r === 'function' ? r(body, calls) : r;
    return out || { status: 404, data: { error: 'not found' } };
  };
  api.calls = calls;
  return api;
}

const settle = async () => { for (let i = 0; i < 30; i++) await new Promise((r) => setImmediate(r)); };

function nodesRoute(list) {
  return { status: 200, data: { nodes: list || [{ pubkey: HILL, name: 'Hilltop' }, { pubkey: VALLEY, name: 'Valley' }] } };
}

// mountWith mounts the screen; reports is the account's key list per node.
async function mountWith(o) {
  const win = fakeWin();
  const keys = fakeKeys(o.keys);
  const passkey = fakePasskey(o.passkey);
  const reports = o.reports || {};
  const routes = Object.assign({
    'GET /api/console/nodes': nodesRoute(o.nodes),
    ['GET /api/console/nodes/' + HILL + '/admin-keys']: () => ({ status: 200, data: { keys: reports[HILL] || [] } }),
    ['GET /api/console/nodes/' + VALLEY + '/admin-keys']: () => ({ status: 200, data: { keys: reports[VALLEY] || [] } }),
    ['POST /api/console/nodes/' + HILL + '/admin-keys']: (body) => {
      (reports[HILL] = reports[HILL] || []).push({ key: body.key, status: body.status });
      return { status: 202, data: { requestId: 'r1' } };
    },
    ['POST /api/console/nodes/' + VALLEY + '/admin-keys']: (body) => {
      (reports[VALLEY] = reports[VALLEY] || []).push({ key: body.key, status: body.status });
      return { status: 202, data: { requestId: 'r2' } };
    },
  }, o.routes || {});
  const api = fakeApi(routes);
  let signedOut = 0;
  // The check screen (check.js), as the key screen drives it.
  const check = { shows: [], statuses: [], hides: 0, show(h, n, s) { check.shows.push([h, n]); check.statuses.push(s); },
    hide() { check.hides++; } };
  // With move.js, the check screen opens the move.
  if (o.move) { check.moves = []; check.move = (a) => check.moves.push(a); }
  // The node's overview (overview.js), as the key screen drives it.
  const overview = o.overview === null ? null : { shown: [], hides: 0, show(pk) { overview.shown.push(pk); }, hide() { overview.hides++; } };
  const screen = EN.mount(win, {
    api, keys, KS, passkey, me: ME, mark: { words: ['wren', 'ember'], colour: 'blue' }, persisted: o.persisted !== false,
    now: o.now,
    wanted: o.wanted === undefined ? HILL : o.wanted, origin: 'http://127.0.0.1:14121',
    makeCheck(onEnrolled, onLocked, onRequested, onPending) {
      check.made = (check.made || 0) + 1;
      Object.assign(check, { onEnrolled, onLocked, onRequested, onPending });
      return check;
    },
    onSignedOut() { signedOut++; },
    overview,
    onNode: o.onNode,
    onKeyStatus: o.onKeyStatus,
  });
  await settle();
  return { win, keys, passkey, api, screen, reports, check, overview, el: win.el, signedOut: () => signedOut };
}

const posts = (api) => api.calls.filter((c) => c.method === 'POST');
async function submit(t, id) { t.el(id).fire('submit'); await settle(); }
async function click(t, id) { t.el(id).fire('click'); await settle(); }

// --- the flow ---

// Unlocks the way a user does: a tap on "Unlock with admin passkey".
async function unlockIt(t) { await submit(t, 'console-unlock'); }

test('load: the hand-over\'s node is chosen and shown in full; locked, it offers to unlock or make an admin passkey', async () => {
  const t = await mountWith({ persisted: false });
  assert.strictEqual(t.el('console-admin').hidden, false);
  assert.strictEqual(t.el('console-node').value, HILL);
  assert.deepStrictEqual(t.el('console-node').children.map((o) => [o.value, o.textContent]),
    [[HILL, 'Hilltop · ' + HILL.slice(0, 8)], [VALLEY, 'Valley · ' + VALLEY.slice(0, 8)]], 'no placeholder once one is chosen');
  assert.strictEqual(t.el('console-node-key').textContent, 'Node key: ' + HILL);
  assert.strictEqual(t.el('console-node-key').hidden, false);
  assert.strictEqual(t.el('console-node-pick').hidden, false);
  assert.strictEqual(t.el('console-node-note').hidden, true);
  assert.strictEqual(t.el('console-about').hidden, false, 'not persisted: about this browser');
  assert.strictEqual(t.el('console-admin').getAttribute('data-keys'), 'locked');
  assert.strictEqual(t.el('console-unlock').hidden, false);
  assert.strictEqual(t.el('console-setup-more').hidden, false);
  assert.strictEqual(t.el('console-setup-more').open, true, 'no node record in this browser: making one is open');
  assert.strictEqual(t.el('console-keys-bar').hidden, true, 'no unlocked bar while locked');
  assert.strictEqual(t.el('console-unavailable').hidden, true);
  assert.strictEqual(t.el('console-key').hidden, true);
  assert.strictEqual(t.el('console-key-error').hidden, true);
  assert.deepStrictEqual(t.passkey.prompts, [], 'no prompt without a tap');
  assert.deepStrictEqual(t.api.calls.map((c) => c.method + ' ' + c.path), ['GET /api/console/nodes', 'GET /api/console/nodes/' + HILL +
    '/admin-keys'], 'locked: the node\'s reports are read for the hint, nothing is written');
  assert.strictEqual(t.el('console-setup-hint').hidden, true, 'no reports: no hint');
  const p = await mountWith({});
  assert.strictEqual(p.el('console-about').hidden, true, 'persisted: nothing to say about this browser');
  // A browser that keeps a node record: unlocking first, making one folded.
  const r = await mountWith({ keys: { records: true } });
  assert.strictEqual(r.el('console-setup-more').hidden, false);
  assert.strictEqual(r.el('console-setup-more').open, false, 'folded where a record shows an admin passkey was used');
  assert.strictEqual(r.el('console-unlock').hidden, false);
  // Records that cannot be read count as none: the user can still make one.
  const e = await mountWith({ keys: { recordsError: true } });
  assert.strictEqual(e.el('console-setup-more').open, true);
  assert.strictEqual(e.el('console-node-note').hidden, true, 'not an error of the screen');
});

test('load: a node the account has not verified, no node at all, or a failed read', async () => {
  let t = await mountWith({ wanted: 'd4'.repeat(32) });
  assert.strictEqual(t.el('console-node-note').textContent,
    'The node in the link (d4d4d4d4…) is not one of this account\'s repeaters with a verified link.');
  assert.strictEqual(t.el('console-node-note').hidden, false);
  assert.strictEqual(t.el('console-node').value, '');
  assert.strictEqual(t.el('console-node').children[0].textContent, 'Choose a repeater', 'a placeholder first');
  assert.strictEqual(t.el('console-node').children.length, 3);
  assert.strictEqual(t.el('console-node-key').hidden, true);
  assert.strictEqual(t.el('console-setup-more').hidden, true, 'no key area before a node is chosen');
  assert.strictEqual(t.el('console-unlock').hidden, true);

  t = await mountWith({ wanted: '' });
  assert.strictEqual(t.el('console-node').value, '', 'two nodes, none named: the user chooses');
  assert.strictEqual(t.el('console-node-note').hidden, true);
  t = await mountWith({ wanted: '', nodes: [{ pubkey: VALLEY, name: 'Valley' }] });
  assert.strictEqual(t.el('console-node').value, VALLEY, 'the only one');

  t = await mountWith({ nodes: [] });
  assert.strictEqual(t.el('console-node-note').textContent,
    'The node in the link (a1a1a1a1…) is not one of this account\'s repeaters with a verified link. ' +
    'This account has no repeater with a verified link. Link one on your account page in CoreScope first.');
  assert.strictEqual(t.el('console-node-pick').hidden, true);

  t = await mountWith({ routes: { 'GET /api/console/nodes': { status: 500, data: { error: 'x' } } } });
  assert.strictEqual(t.el('console-node-note').textContent, 'Could not read your repeaters. Reload the page to try again.');
  assert.strictEqual(t.el('console-admin').hidden, false);
});

test('the node\'s overview follows the chosen node and goes with the screen', async () => {
  const t = await mountWith({});
  assert.deepStrictEqual(t.overview.shown, [HILL]);
  t.el('console-node').value = VALLEY;
  t.el('console-node').fire('change');
  await settle();
  assert.deepStrictEqual(t.overview.shown, [HILL, VALLEY]);
  assert.strictEqual(t.overview.hides, 0);
  t.screen.hide();
  assert.strictEqual(t.overview.hides, 1);
  // None chosen yet: '' (no section); no repeaters, or no list: never shown.
  assert.deepStrictEqual((await mountWith({ wanted: '' })).overview.shown, ['']);
  assert.deepStrictEqual((await mountWith({ nodes: [] })).overview.shown, []);
  const gone = await mountWith({ routes: { 'GET /api/console/nodes': { status: 401, data: {} } } });
  assert.deepStrictEqual([gone.overview.shown, gone.overview.hides], [[], 1], 'a lost session hides it');
  // A page without the overview works as before.
  const bare = await mountWith({ overview: null });
  assert.strictEqual(bare.el('console-node').value, HILL);
  bare.el('console-node').value = VALLEY;
  bare.el('console-node').fire('change');
  await settle();
  bare.screen.hide();
});

test('where passkeys cannot work, the screen says why and offers neither button', async () => {
  for (const [why, text] of [['ip_origin', 'Passkeys need a host name, not an IP address.'], ['insecure', 'Passkeys need a secure (https) address.'],
    ['no_webauthn', 'This browser has no passkeys.']]) {
    const t = await mountWith({ passkey: { unavailable: why } });
    assert.strictEqual(t.el('console-unavailable').textContent, text + ' The admin console works out admin keys only from an ' +
      'admin passkey, so it cannot unlock them here.', why);
    assert.strictEqual(t.el('console-unavailable').hidden, false);
    assert.strictEqual(t.el('console-key-error').hidden, true, 'a state of the browser, not an error of a tap');
    assert.strictEqual(t.el('console-unlock').hidden, true, why);
    assert.strictEqual(t.el('console-setup-more').hidden, true, why);
    assert.strictEqual(t.el('console-admin').getAttribute('data-keys'), 'locked');
  }
});

test('make an admin passkey: the prompt comes in the tap itself, and its bytes go straight to the key store', async () => {
  const t = await mountWith({ reports: { [HILL]: [{ key: OTHER, status: 'enrolled' }] } });
  await submit(t, 'console-setup');
  assert.ok(t.el('console-setup').prevented, 'the form never submits');
  assert.strictEqual(t.passkey.registers.length, 1);
  assert.match(t.passkey.registers[0], /^made \d{4}-\d{2}-\d{2}$/, 'the day it was made, so several can be told apart');
  assert.deepStrictEqual(t.passkey.confirms, [false], 'a first admin passkey: its bytes from create, nothing removed after it');
  assert.deepStrictEqual(t.passkey.prompts, [true], 'asked while the tap was fresh');
  assert.deepStrictEqual(t.keys.store.unlocks, [MADE]);
  assert.strictEqual(t.el('console-key-error').hidden, true);
  assert.strictEqual(t.el('console-admin').getAttribute('data-keys'), 'unlocked');
  assert.strictEqual(t.el('console-setup').hidden, true);
  assert.strictEqual(t.el('console-unlock').hidden, true);
  assert.strictEqual(t.el('console-key').hidden, false);
  assert.strictEqual(t.el('console-create').hidden, false);
  assert.strictEqual(t.el('console-enrol').hidden, true);
  assert.strictEqual(t.el('console-reports').hidden, false);
  assert.deepStrictEqual(t.el('console-report-list').children.map((li) => li.textContent),
    ['c3c3 c3c3 c3c3 · enrolled · reported by another admin passkey of this account, not checked here']);
  assert.deepStrictEqual(posts(t.api), [], 'no key used yet: nothing reported');
  ['console-setup-go', 'console-unlock-go', 'console-create', 'console-lock'].forEach((id) => assert.strictEqual(t.el(id).disabled, false, id));
});

test('a passkey made whose PRF needs one more tap: the screen says to unlock to finish', async () => {
  const t = await mountWith({ passkey: { half: true } });
  await submit(t, 'console-setup');
  assert.deepStrictEqual(t.keys.store.unlocks, [], 'no bytes yet');
  assert.strictEqual(t.el('console-key-note').textContent, 'The admin passkey is made. Tap "Unlock with admin passkey" to finish.');
  assert.strictEqual(t.el('console-unlock').hidden, false);
  assert.strictEqual(t.el('console-admin').getAttribute('data-keys'), 'locked');
  await unlockIt(t);
  assert.deepStrictEqual(t.keys.store.unlocks, [TAPPED]);
  assert.strictEqual(t.el('console-admin').getAttribute('data-keys'), 'unlocked');
});

test('a refused or closed passkey prompt says why, keeps the screen locked, and the buttons work again', async () => {
  for (const [code, text] of [['cancelled', 'The passkey prompt was closed. Try again when you are ready.'],
    ['no_prf', NO_PRF_TEXT],
    ['unsupported', 'This browser cannot make the admin passkey.'], ['failed', 'The passkey did not work. Try again.'],
    ['something new', 'Something went wrong. Try again.']]) {
    const t = await mountWith({ passkey: { registerError: code, unlockError: code } });
    // The refusal sits under both cards: after a tap it is brought into
    // view, once it shows and says why.
    const scrolled = [];
    const err = t.el('console-key-error');
    err.scrollIntoView = (o) => scrolled.push([err.hidden, err.textContent, o]);
    for (const form of ['console-setup', 'console-unlock']) {
      scrolled.length = 0;
      await submit(t, form);
      assert.strictEqual(t.el('console-key-error').textContent, text, code + ' from ' + form);
      assert.strictEqual(t.el('console-key-error').hidden, false);
      assert.deepStrictEqual(scrolled, [[false, text, { block: 'nearest' }]], code + ' from ' + form + ': brought into view');
      assert.strictEqual(t.el('console-admin').getAttribute('data-keys'), 'locked');
      assert.strictEqual(t.el('console-unlock-go').disabled, false, 'enabled again after a failure');
      assert.strictEqual(t.el('console-setup-go').disabled, false);
    }
    assert.deepStrictEqual(t.keys.store.unlocks, [], code + ': the key store was not asked');
    // The next tap works, and the old error goes.
    t.passkey.o.unlockError = undefined;
    await unlockIt(t);
    assert.strictEqual(t.el('console-key-error').hidden, true);
    assert.strictEqual(t.el('console-admin').getAttribute('data-keys'), 'unlocked');
  }
});

test('unlock: one tap asks for the admin passkey at once and opens the key store with its bytes', async () => {
  const t = await mountWith({});
  await unlockIt(t);
  assert.deepStrictEqual(t.passkey.unlocks, [1]);
  assert.deepStrictEqual(t.passkey.prompts, [true], 'asked while the tap was fresh');
  assert.deepStrictEqual(t.passkey.registers, [], 'no passkey made');
  assert.deepStrictEqual(t.keys.store.unlocks, [TAPPED]);
  assert.strictEqual(t.el('console-admin').getAttribute('data-keys'), 'unlocked');
  // A tap while one is still running asks nothing more.
  const u = await mountWith({});
  u.el('console-unlock').fire('submit');
  u.el('console-unlock').fire('submit');
  u.el('console-setup').fire('submit');
  await settle();
  assert.deepStrictEqual([u.passkey.unlocks.length, u.passkey.registers.length], [1, 0]);
  // The key store refusing the bytes is said too.
  const v = await mountWith({});
  v.keys.store.unlockError = Object.assign(new Error('x'), { code: 'bad_passkey_input' });
  await unlockIt(v);
  assert.strictEqual(v.el('console-key-error').textContent, 'The passkey gave no usable result. Try again.');
  assert.strictEqual(v.el('console-admin').getAttribute('data-keys'), 'locked');
});

test('create: the key for this node, its setperm, fingerprint and checks, reported once as pending', async () => {
  const t = await mountWith({ reports: { [HILL]: [{ key: OTHER, status: 'removed' }] } });
  await unlockIt(t);
  await click(t, 'console-create');
  assert.deepStrictEqual(t.keys.store.ensured, [HILL]);
  const k = t.keys.store.keys[0];
  assert.strictEqual(t.el('console-setperm').textContent, 'setperm ' + k.pubKey + ' 3');
  assert.strictEqual(t.el('console-fingerprint').textContent, 'Key fingerprint: ' + KS.fingerprint(k.pubKey));
  assert.strictEqual(t.el('console-key-status').textContent, 'Not enrolled yet.');
  assert.deepStrictEqual(t.el('console-check').children.map((li) => [li.tag, li.textContent]), [
    ['li', 'The console mark at the top reads "wren ember".'], ['li', 'This page\'s address is http://127.0.0.1:14121.'],
    ['li', 'You are signed in as companion 0a1b2c3d.']]);
  assert.strictEqual(t.el('console-enrol').hidden, false);
  assert.strictEqual(t.el('console-command').hidden, false);
  assert.strictEqual(t.el('console-show-command').hidden, true, 'not enrolled: the command is shown, not folded');
  assert.strictEqual(t.el('console-clock').hidden, true);
  assert.strictEqual(t.el('console-create').hidden, true);
  assert.deepStrictEqual(posts(t.api), [{ method: 'POST', path: '/api/console/nodes/' + HILL + '/admin-keys', body: { key: k.pubKey, status: 'pending' } }]);
  assert.strictEqual(t.el('console-key-note').textContent, 'Recorded on your account.');
  assert.deepStrictEqual(t.el('console-report-list').children.map((li) => li.textContent),
    ['c3c3 c3c3 c3c3 · removed (seen in the node\'s memory) · reported by another admin passkey of this account, not checked here'],
    'this key\'s own report is not listed as another\'s');
  // Lock and unlock: the account has it now, so no second report.
  await click(t, 'console-lock');
  await unlockIt(t);
  assert.strictEqual(t.el('console-setperm').textContent, 'setperm ' + k.pubKey + ' 3');
  assert.strictEqual(posts(t.api).length, 1);
  // The other node gets its own key, worked out for that node.
  t.el('console-node').value = VALLEY;
  t.el('console-node').fire('change');
  await settle();
  assert.strictEqual(t.el('console-create').hidden, false);
  await click(t, 'console-create');
  assert.deepStrictEqual(t.keys.store.ensured, [HILL, VALLEY]);
  const k2 = t.keys.store.keys[1];
  assert.strictEqual(t.el('console-setperm').textContent, 'setperm ' + k2.pubKey + ' 3');
  assert.deepStrictEqual(posts(t.api)[1].path, '/api/console/nodes/' + VALLEY + '/admin-keys');
});

test('locked, with keys the account reported for the node: said, and "Make" folded; removed ones and other nodes do not count', async () => {
  const t = await mountWith({ reports: { [HILL]: [{ key: OTHER, status: 'enrolled' }, { key: 'd4'.repeat(32), status: 'removed' }] } });
  assert.strictEqual(t.el('console-setup-hint').hidden, false);
  assert.strictEqual(t.el('console-setup-hint').textContent, 'Your account has reported an admin key for this node. If the admin ' +
    'passkey that made it is on this device, unlock with it: a new admin passkey gives a different key, which the node does not know.');
  assert.strictEqual(t.el('console-setup-more').open, false, 'folded, though this browser has no record');
  assert.strictEqual(t.el('console-setup-more').hidden, false, 'still there to open');
  assert.deepStrictEqual(posts(t.api), [], 'nothing reported while locked');
  // Another node without reports: no hint (the fold stays as the user left it).
  t.el('console-node').value = VALLEY;
  t.el('console-node').fire('change');
  await settle();
  assert.strictEqual(t.el('console-setup-hint').hidden, true);
  // Back on the hill it is said again; unlocked, it goes with the unlock card.
  t.el('console-node').value = HILL;
  t.el('console-node').fire('change');
  await settle();
  assert.strictEqual(t.el('console-setup-hint').hidden, false);
  await unlockIt(t);
  assert.strictEqual(t.el('console-setup-hint').hidden, true);
  // Only removed keys, or a failed read: no hint, "Make" as the records say.
  const r = await mountWith({ reports: { [HILL]: [{ key: OTHER, status: 'removed' }] } });
  assert.strictEqual(r.el('console-setup-hint').hidden, true);
  assert.strictEqual(r.el('console-setup-more').open, true);
  // A refused read is not read, whatever its body says.
  const f = await mountWith({ routes: { ['GET /api/console/nodes/' + HILL + '/admin-keys']:
    { status: 500, data: { keys: [{ key: OTHER, status: 'enrolled' }] } } } });
  assert.strictEqual(f.el('console-setup-hint').hidden, true);
  assert.strictEqual(f.el('console-setup-more').open, true);
  assert.strictEqual(f.el('console-key-note').textContent, '', 'a failed read for a hint says nothing');
});

// The refusal of a passkey with no PRF result, as the console words it.
// Its first sentence is what the guide quotes, so a user can find it there.
const NO_PRF_TEXT = 'This passkey cannot make admin keys: it gives no PRF result. Use a passkey store that gives one, such ' +
  'as Apple Passwords; "Where to keep the admin passkey" in the user guide lists the stores tried. Bitwarden\'s passkeys ' +
  'give none yet: if its window opens, close it or choose your browser or device instead, and try again. If this admin ' +
  'passkey works on another device, unlock there instead.';
const NO_PRF_QUOTE = 'This passkey cannot make admin keys: it gives no PRF result';

test('no_prf names Bitwarden, says how to choose another store and to try again, and names only a store that was tried', () => {
  const t = EN.errorText({ code: 'no_prf' });
  assert.strictEqual(t, NO_PRF_TEXT);
  assert.ok(t.startsWith(NO_PRF_QUOTE + '. '), 'the words the guide quotes come first');
  assert.ok(!/supports PRF|password manager or security key/.test(t), 'no "a store that supports PRF" left to guess');
  assert.ok(/^[^.]+\.[^.]*Use a passkey store that gives one/.test(t), 'the general way out comes before Bitwarden, for any store');
  assert.ok(!/delete|remove/i.test(t), 'never says to delete: at unlock it may be the passkey that holds the keys');
  assert.ok(t.includes('"Where to keep the admin passkey" in the user guide'), 'names the guide section: the console has no link to it');
  assert.ok(t.endsWith('If this admin passkey works on another device, unlock there instead.'),
    'at unlock: unlock where it works, not make a new passkey with another key');
});

test('before the tap, the setup card says Bitwarden\'s passkeys cannot make admin keys yet, and where to save it instead', () => {
  const html = require('fs').readFileSync(require('path').join(__dirname, 'admin-console/index.html'), 'utf8');
  const setup = /<form id="console-setup"[\s\S]*?<\/form>/.exec(html)[0];
  const line = /<p id="console-setup-store"([^>]*)>([^<]*)<\/p>/.exec(setup);
  assert.ok(line, 'the line is in the card that makes the passkey');
  assert.ok(setup.indexOf('id="console-setup-store"') < setup.indexOf('id="console-setup-go"'), 'above the button');
  assert.ok(!/\shidden\b/.test(line[1]), 'shown whenever the card is');
  assert.match(line[1], /data-testid="console-setup-store"/);
  assert.strictEqual(line[2], 'Bitwarden\'s passkeys cannot make admin keys yet: they give no PRF result. Apple Passwords can. ' +
    'If Bitwarden offers to save this passkey, close its window or choose your browser or device instead.');
});

test('the guide\'s section: its anchor, the refusal as the console says it, Bitwarden\'s request, how each store was tried, untried ones marked, and the rest of the site', () => {
  const md = require('fs').readFileSync(require('path').join(__dirname, 'docs/user-guide/owner-guide.md'), 'utf8');
  const m = /\n### Where to keep the admin passkey\n([\s\S]*?)\n#{2,3} /.exec(md);
  assert.ok(m, 'the heading gives the anchor #where-to-keep-the-admin-passkey');
  const sec = m[1];
  assert.ok(sec.includes('"' + NO_PRF_QUOTE + '"'), 'quotes the refusal as the console words it');
  assert.ok(sec.includes('(https://community.bitwarden.com/t/support-for-storing-prf-capable-passkeys-in-bitwarden-vault/82239)'),
    'links Bitwarden\'s feature request');
  // Only what holds: the rest of the site needs no PRF result (not "works
  // with Bitwarden", which was not tried).
  assert.ok(sec.includes('\nSigning in to MeshView, linking your nodes and the rest of the site do not use the admin passkey ' +
    'and need no PRF result.\n'), 'the rest of the site, as a whole sentence');
  assert.ok(!/Bitwarden works/.test(sec), 'claims nothing about Bitwarden that was not tried');
  assert.match(sec, /\*\*Bitwarden\*\*'s passkeys cannot make admin keys yet: they give no PRF result/, 'as the card says it');
  const rows = sec.split('\n').filter((l) => /^\|/.test(l)).slice(2)
    .map((l) => l.split('|').slice(1, -1).map((c) => c.trim()));
  assert.ok(rows.length >= 1, 'a table of the stores tried');
  rows.forEach((r) => {
    assert.strictEqual(r.length, 3, 'store, how it was tried, result: ' + r.join(' | '));
    r.forEach((c) => assert.ok(c && !/^_+|__/.test(c), 'no empty or placeholder cell: ' + r.join(' | ')));
  });
  // Only stores tried with the console are in the table (the texts name
  // no other): Apple Passwords works, Bitwarden is refused.
  assert.deepStrictEqual(rows.map((r) => [r[0], r[2]]),
    [['Apple Passwords (iCloud Keychain)', 'Works'], ['Bitwarden', 'No PRF result: refused']]);
  assert.match(sec, /have not been tried with the console yet\./, 'untried stores are marked so');
  assert.ok(sec.includes('You can delete it there: it is named "MeshView admin console · made" and the day. Delete it only ' +
    'when no other passkey has that name; if two were made the same day, leave both.'),
    'a refused new passkey, by the name the console gives it, and never one that shares its name');
  assert.ok(sec.includes('delete it there first, as long as no other passkey has the same name.'), 'and the same in Bitwarden\'s paragraph');
  // The sentence that keeps people's admin keys: pinned whole.
  assert.ok(sec.includes('Delete only a passkey that was refused when you made it. If an admin passkey that already works ' +
    'elsewhere is refused when you unlock, the browser or device you use now gives no PRF result: keep the passkey, and unlock ' +
    'from a browser or device where it works.'), 'never delete one refused at unlock: keep it and unlock where it works');
  assert.ok(sec.includes('[the open request on Bitwarden\'s forum]('), 'a user\'s request, not Bitwarden\'s own');
});

test('"How does this work?" promises only what holds: no private key and nothing about the passkey kept or sent; public keys reported', () => {
  const html = require('fs').readFileSync(require('path').join(__dirname, 'admin-console/index.html'), 'utf8');
  const how = /<details id="console-how"[\s\S]*?<\/details>/.exec(html)[0];
  assert.ok(!/Nothing about the passkey or the keys/.test(how), 'the public keys are kept and reported');
  assert.match(how, /No private key and nothing about the passkey is stored here or sent to MeshView\./);
  assert.match(how, /reports the public key and its status to your account, with the access lists the console reads\./);
});

test('the check\'s help says what it sends: three packets, two once the key is enrolled, two more when no list comes', () => {
  const html = require('fs').readFileSync(require('path').join(__dirname, 'admin-console/index.html'), 'utf8');
  assert.match(html, /It sends three packets on air, or two once your key is enrolled \(then it skips the login\), and two more when no list comes the first time\.<\/p>/);
});

test('locked: a hint read that fails on the network or times out says nothing, and the screen goes on', async () => {
  const offline = () => { throw new TypeError('Failed to fetch'); };
  const route = { ['GET /api/console/nodes/' + HILL + '/admin-keys']: offline };
  // At load: the screen starts, with both folds, and no hint.
  const t = await mountWith({ routes: route });
  assert.strictEqual(t.el('console-node-note').textContent, '', 'not "could not start"');
  assert.deepStrictEqual(['console-unlock', 'console-setup-more', 'console-lost', 'console-setup-hint'].map((id) => t.el(id).hidden),
    [false, false, false, true]);
  assert.strictEqual(t.el('console-key-note').textContent, '');
  // The read has a time limit, so a hanging one ends too.
  const read = t.api.calls.filter((c) => c.path === '/api/console/nodes/' + HILL + '/admin-keys');
  assert.deepStrictEqual(read.map((c) => [c.method, c.timeoutMs]), [['GET', 8000]]);
  // The idle lock while offline: its own note, not "Something went wrong".
  const u = await mountWith({ routes: route });
  await unlockIt(u);
  u.keys.store.handles[0].locked = true;
  u.win.intervals.get(1).fn();
  await settle();
  assert.strictEqual(u.el('console-key-note').textContent, 'The keys locked after a while without a command.');
  assert.strictEqual(u.el('console-admin').getAttribute('data-keys'), 'locked');
  assert.strictEqual(u.el('console-lost').hidden, false);
});

test('locked: "No admin passkey yet?" waits for the account\'s reports, so it does not jump under a tap', async () => {
  let answer;
  const pending = new Promise((r) => { answer = r; });
  const t = await mountWith({ routes: { ['GET /api/console/nodes/' + HILL + '/admin-keys']: () => pending } });
  assert.strictEqual(t.el('console-unlock').hidden, false, 'unlocking is there at once');
  assert.strictEqual(t.el('console-setup-more').hidden, true, 'not yet');
  answer({ status: 200, data: { keys: [{ key: OTHER, status: 'enrolled' }] } });
  await settle();
  assert.strictEqual(t.el('console-setup-more').hidden, false);
  assert.strictEqual(t.el('console-setup-more').open, false, 'folded when it comes');
  assert.strictEqual(t.el('console-setup-hint').hidden, false);
  // A node changed while the read is out: the late answer draws nothing.
  let late;
  const slow = new Promise((r) => { late = r; });
  const u = await mountWith({ routes: { ['GET /api/console/nodes/' + HILL + '/admin-keys']: () => slow } });
  u.el('console-node').value = VALLEY;
  u.el('console-node').fire('change');
  await settle();
  late({ status: 200, data: { keys: [{ key: OTHER, status: 'enrolled' }] } });
  await settle();
  assert.strictEqual(u.el('console-setup-hint').hidden, true, 'the hint is not another node\'s');
  assert.strictEqual(u.el('console-setup-more').hidden, false, 'the valley\'s own read drew it');
  // Unlocked while the read is out: the late answer does not bring "Make" back.
  let slowest;
  const out = new Promise((r) => { slowest = r; });
  const w = await mountWith({ routes: { ['GET /api/console/nodes/' + HILL + '/admin-keys']: () => out } });
  await unlockIt(w);
  assert.strictEqual(w.el('console-admin').getAttribute('data-keys'), 'unlocked');
  slowest({ status: 200, data: { keys: [{ key: OTHER, status: 'enrolled' }] } });
  await settle();
  assert.strictEqual(w.el('console-setup-more').hidden, true, 'no "Make" on the unlocked screen');
  assert.strictEqual(w.el('console-setup-hint').hidden, true);
});

test('liveReports, reportedHint and passkeyLabel', () => {
  assert.deepStrictEqual(EN.liveReports([{ key: OTHER, status: 'pending' }, { key: OTHER, status: 'removed' }, { key: 'x', status: 'enrolled' },
    null, { key: 'D4'.repeat(32), status: 'enrolled' }, { key: 'd4'.repeat(32), status: 'removal_requested' }]).map((k) => k.status),
  ['pending', 'removal_requested'], 'removed, malformed and upper-case keys do not count');
  assert.deepStrictEqual(EN.liveReports(null), []);
  assert.strictEqual(EN.reportedHint(0), '');
  assert.strictEqual(EN.reportedHint(undefined), '');
  assert.match(EN.reportedHint(2), /^Your account has reported 2 admin keys for this node\. If the admin passkey that made them is on/);
  const at = new Date(2026, 0, 5, 23, 59).getTime(); // local time
  assert.strictEqual(EN.passkeyLabel(at), 'made 2026-01-05');
  assert.strictEqual(EN.passkeyLabel(new Date(2026, 11, 31, 0, 1).getTime()), 'made 2026-12-31');
  assert.strictEqual(EN.passkeyLabel(NaN), '');
});

test('the top bar hears the chosen node as listed, or null with none; the unlocked bar in the header goes with the screen', async () => {
  const told = [];
  const t = await mountWith({ keys: { idleMs: 120000 }, onNode: (n) => told.push(n && [n.pubkey, n.name]) });
  assert.deepStrictEqual(told, [[HILL, 'Hilltop']]);
  t.el('console-node').value = VALLEY;
  t.el('console-node').fire('change');
  await settle();
  assert.deepStrictEqual(told, [[HILL, 'Hilltop'], [VALLEY, 'Valley']]);
  const none = [];
  await mountWith({ wanted: '', onNode: (n) => none.push(n) });
  assert.deepStrictEqual(none, [null], 'none chosen: null');
  // Without onNode the screen works as before.
  assert.strictEqual((await mountWith({})).el('console-node').value, HILL);
  // The unlocked bar is in the header, outside console-admin: hiding the
  // screen (signed out) hides it too.
  await unlockIt(t);
  assert.strictEqual(t.el('console-keys-bar').hidden, false);
  t.screen.hide();
  assert.deepStrictEqual([t.el('console-admin').hidden, t.el('console-keys-bar').hidden], [true, true]);
});

test('showsSteps and markText: the steps before enrolment, and the node header\'s mark', () => {
  assert.strictEqual(EN.showsSteps(''), true, 'no key yet');
  assert.strictEqual(EN.showsSteps('pending'), true);
  for (const s of ['enrolled', 'removal_requested', 'toString', null, undefined]) assert.strictEqual(EN.showsSteps(s), false, String(s));
  assert.deepStrictEqual(['', 'pending', 'enrolled', 'removal_requested'].map(EN.markText),
    ['Not enrolled yet', 'Not enrolled yet', 'Enrolled', 'Removal requested']);
  for (const s of ['toString', null, undefined, 'removed']) assert.strictEqual(EN.markText(s), '', String(s));
});

test('the steps, the header mark and the folded card follow the key: locked, no key, made, enrolled, requested, locked again', async () => {
  const t = await mountWith({});
  // The steps' states are the page's own (step 2 is where the user is);
  // the screen shows or hides them.
  const steps = () => !t.el('console-steps').hidden;
  const mark = () => [t.el('console-node-status').hidden, t.el('console-node-status').textContent, t.el('console-node-status').getAttribute('data-status')];
  const card = () => [t.el('console-enrol-title').hidden, t.el('console-enrol').getAttribute('data-status')];
  assert.deepStrictEqual([steps(), mark()[0]], [false, true], 'locked: nothing known');
  await unlockIt(t);
  assert.strictEqual(steps(), true, 'no key yet');
  assert.deepStrictEqual(mark(), [false, 'Not enrolled yet', 'none']);
  await click(t, 'console-create');
  assert.strictEqual(steps(), true, 'made, not enrolled');
  assert.deepStrictEqual(mark(), [false, 'Not enrolled yet', 'pending']);
  assert.deepStrictEqual(card(), [false, 'pending'], 'the card in full');
  t.check.onEnrolled(HILL);
  assert.deepStrictEqual([steps(), mark(), card()], [false, [false, 'Enrolled', 'enrolled'], [true, 'enrolled']], 'enrolled: no steps, a folded card');
  t.check.onRequested(HILL);
  assert.deepStrictEqual([steps(), mark()], [false, [false, 'Removal requested', 'removal_requested']]);
  assert.deepStrictEqual(card(), [false, 'removal_requested'], 'the command to run is in the card');
  await click(t, 'console-lock');
  assert.deepStrictEqual([steps(), mark()[0]], [false, true], 'locked again');
});

test('the tabs hear the key\'s status on the chosen node each time it is read', async () => {
  const told = [];
  const t = await mountWith({ onKeyStatus: (node, status) => told.push([node, status]) });
  assert.deepStrictEqual(told, [], 'locked: no status yet');
  await unlockIt(t);
  assert.deepStrictEqual(told, [], 'no key yet: the tabs stay on Access');
  await click(t, 'console-create');
  assert.deepStrictEqual(told, [[HILL, 'pending']]);
  // Read again when the node is shown again, with the status the store keeps.
  t.keys.store.keys[0].status = 'enrolled';
  t.el('console-node').value = VALLEY;
  t.el('console-node').fire('change');
  await settle();
  t.el('console-node').value = HILL;
  t.el('console-node').fire('change');
  await settle();
  assert.deepStrictEqual(told, [[HILL, 'pending'], [HILL, 'enrolled']], 'Valley has no key: nothing told for it');
  // Without onKeyStatus the screen works as before.
  const bare = await mountWith({});
  await unlockIt(bare);
  await click(bare, 'console-create');
  assert.deepStrictEqual(bare.check.statuses, ['pending']);
});

test('unlocked: a bar with the lock and the idle time; locked again, the bar goes', async () => {
  const t = await mountWith({ keys: { idleMs: 120000 } });
  await unlockIt(t);
  assert.strictEqual(t.el('console-keys-bar').hidden, false);
  assert.strictEqual(t.el('console-idle-note').textContent, 'They lock after 2 minutes without a command, and when you leave the page.');
  assert.strictEqual(t.el('console-unlock').hidden, true);
  assert.strictEqual(t.el('console-setup-more').hidden, true, 'nothing to make once unlocked');
  await click(t, 'console-lock');
  assert.strictEqual(t.el('console-keys-bar').hidden, true);
  assert.strictEqual(t.el('console-unlock').hidden, false);
  assert.strictEqual(t.el('console-key-note').textContent, 'Locked.');
});

test('enrolled: the setperm command folds behind a button that shows and hides it; any other status shows it', async () => {
  const k = { nodePub: HILL, pubKey: '0d'.repeat(32), status: 'enrolled', created: false, fingerprint: KS.fingerprint('0d'.repeat(32)) };
  const t = await mountWith({ keys: { keys: [k] } });
  await unlockIt(t);
  const b = t.el('console-show-command');
  assert.strictEqual(t.el('console-key-status').textContent, EN.statusText('enrolled'));
  assert.strictEqual(t.el('console-command').hidden, true, 'nothing left to run');
  assert.strictEqual(b.hidden, false);
  assert.deepStrictEqual([b.textContent, b.getAttribute('aria-expanded')], ['Show the setperm command', 'false']);
  assert.strictEqual(t.el('console-fingerprint').textContent, 'Key fingerprint: ' + k.fingerprint, 'the fingerprint stays');
  await click(t, 'console-show-command');
  assert.strictEqual(t.el('console-command').hidden, false);
  assert.deepStrictEqual([b.textContent, b.getAttribute('aria-expanded')], ['Hide the setperm command', 'true']);
  assert.strictEqual(t.el('console-setperm').textContent, 'setperm ' + k.pubKey + ' 3');
  await click(t, 'console-show-command');
  assert.strictEqual(t.el('console-command').hidden, true);
  assert.deepStrictEqual([b.textContent, b.getAttribute('aria-expanded')], ['Show the setperm command', 'false']);
  // A removal request unfolds it, with 0; enrolled again folds it, closed.
  await click(t, 'console-show-command');
  t.check.onRequested(HILL);
  assert.strictEqual(t.el('console-command').hidden, false);
  assert.strictEqual(b.hidden, true);
  assert.strictEqual(t.el('console-setperm').textContent, 'setperm ' + k.pubKey + ' 0');
  t.check.onEnrolled(HILL);
  assert.strictEqual(t.el('console-command').hidden, true, 'folded again, not left open from before');
  assert.strictEqual(b.textContent, 'Show the setperm command');
  // A pending key enrolled by a check folds too.
  const u = await mountWith({});
  await unlockIt(u);
  await click(u, 'console-create');
  assert.strictEqual(u.el('console-command').hidden, false);
  u.check.onEnrolled(HILL);
  assert.strictEqual(u.el('console-command').hidden, true);
  assert.strictEqual(u.el('console-show-command').hidden, false);
});

test('a key that stepped back to pending (the node logged it in without admin): the status, the mark, the steps and the setperm command follow', async () => {
  const k = { nodePub: HILL, pubKey: '0d'.repeat(32), status: 'enrolled', created: false, fingerprint: KS.fingerprint('0d'.repeat(32)) };
  const t = await mountWith({ keys: { keys: [k] } });
  await unlockIt(t);
  assert.strictEqual(t.el('console-key-status').textContent, EN.statusText('enrolled'));
  assert.strictEqual(t.el('console-steps').hidden, true);
  t.check.onPending(VALLEY);
  assert.strictEqual(t.el('console-key-status').textContent, EN.statusText('enrolled'), 'another node\'s word changes nothing');
  t.check.onPending(HILL);
  assert.strictEqual(t.el('console-key-status').textContent, EN.statusText('pending'));
  assert.deepStrictEqual([t.el('console-node-status').textContent, t.el('console-node-status').getAttribute('data-status')],
    ['Not enrolled yet', 'pending']);
  assert.strictEqual(t.el('console-steps').hidden, false, 'the steps again');
  assert.strictEqual(t.el('console-command').hidden, false, 'the setperm command to run again, unfolded');
  assert.strictEqual(t.el('console-setperm').textContent, 'setperm ' + k.pubKey + ' 3');
});

test('a node record whose last time runs over a minute ahead of this device\'s clock is said, with how far', async () => {
  const nowMs = 1800000000 * 1000;
  const key = (last) => ({ nodePub: HILL, pubKey: '0d'.repeat(32), status: 'pending', created: false,
    fingerprint: KS.fingerprint('0d'.repeat(32)), last });
  let t = await mountWith({ now: () => nowMs, keys: { keys: [key(1800000000 + 2 * 3600)] } });
  await unlockIt(t);
  assert.strictEqual(t.el('console-clock').hidden, false);
  assert.strictEqual(t.el('console-clock').textContent, 'The last time this browser used for this node is about 2 hours ahead of ' +
    'this device\'s clock. Commands from here go on after it, and the node takes them. Commands from your other devices with this ' +
    'admin passkey may be ignored by the node until their clocks pass that time. Check this device\'s clock.');
  t = await mountWith({ now: () => nowMs, keys: { keys: [key(1800000000 + 60)] } });
  await unlockIt(t);
  assert.strictEqual(t.el('console-clock').hidden, true, 'a burst of commands runs a few seconds ahead: not said');
});

test('clockText, idleText and checkItems', () => {
  const now = 1800000000;
  assert.strictEqual(EN.clockText(now + 60, now), '', 'up to a minute ahead is normal');
  assert.match(EN.clockText(now + 61, now), /is about 1 minute ahead/);
  assert.strictEqual(EN.clockText(now + 61, now + 1.5), '', 'the clock as it is, to the millisecond: 59.5 s ahead');
  assert.match(EN.clockText(now + 61, now + 0.5), /is about 1 minute ahead/, '60.5 s ahead');
  assert.strictEqual(EN.clockText(now + 999.5, now), '', 'a last time that is not whole seconds is not a record\'s');
  assert.match(EN.clockText(now + 150, now), /is about 3 minutes ahead/);
  assert.match(EN.clockText(now + 3600, now), /is about 60 minutes ahead/);
  assert.match(EN.clockText(now + 5400, now), /is about 2 hours ahead/);
  assert.match(EN.clockText(now + 3 * 86400, now), /is about 3 days ahead/);
  for (const bad of [undefined, null, 1.5, '1800000100']) assert.strictEqual(EN.clockText(bad, now), '', String(bad));
  for (const bad of [undefined, NaN, Infinity, '1']) assert.strictEqual(EN.clockText(now + 999, bad), '', String(bad));
  assert.strictEqual(EN.clockText(now - 999, now), '', 'behind the clock is what a record usually is');
  assert.strictEqual(EN.idleText(60000), 'They lock after 1 minute without a command, and when you leave the page.');
  assert.strictEqual(EN.idleText(600000), 'They lock after 10 minutes without a command, and when you leave the page.');
  assert.strictEqual(EN.idleText(3600000), 'They lock after 60 minutes without a command, and when you leave the page.');
  assert.deepStrictEqual(EN.checkItems('wren ember', 'https://admin.example.test', '0a1b2c3d'), ['The console mark at the top reads ' +
    '"wren ember".', 'This page\'s address is https://admin.example.test.', 'You are signed in as companion 0a1b2c3d.']);
  assert.match(EN.unavailableText('no_webauthn'), /^This browser has no passkeys\. The admin console works out admin keys only/);
});

test('a slow answer from an older refresh does not overwrite a newer screen', async () => {
  let release;
  const listGate = new Promise((r) => { release = r; });
  const hill = { nodePub: HILL, pubKey: 'e5'.repeat(32), status: 'enrolled', fingerprint: 'e5e5 e5e5 e5e5' };
  const t = await mountWith({ keys: { listGate, keys: [hill] } });
  await unlockIt(t); // the hill's refresh waits on listKeys
  assert.strictEqual(t.el('console-enrol').hidden, true, 'not drawn yet');
  t.el('console-node').value = VALLEY;
  t.el('console-node').fire('change');
  await settle();
  assert.strictEqual(t.el('console-create').hidden, false, 'the valley has no record yet');
  release();
  await settle();
  assert.strictEqual(t.el('console-enrol').hidden, true, 'the stale hill answer is dropped');
  assert.strictEqual(t.el('console-create').hidden, false);
  assert.strictEqual(t.el('console-node-key').textContent, 'Node key: ' + VALLEY);
  assert.deepStrictEqual(t.check.shows, [], 'and the check screen is not shown for the hill');
});

test('a key the account has no record of is reported with its own status', async () => {
  const enrolled = { nodePub: HILL, pubKey: 'e5'.repeat(32), status: 'enrolled', fingerprint: 'e5e5 e5e5 e5e5' };
  const t = await mountWith({ keys: { keys: [enrolled] } });
  await unlockIt(t);
  assert.deepStrictEqual(posts(t.api).map((c) => c.body), [{ key: enrolled.pubKey, status: 'enrolled' }]);
  assert.strictEqual(t.el('console-key-status').textContent, 'Enrolled: an access list of the node showed this key as admin.');
  assert.strictEqual(t.el('console-setperm').textContent, 'setperm ' + enrolled.pubKey + ' 3');
});

test('a refused report says why and that the key\'s record stays in this browser', async () => {
  const t = await mountWith({
    routes: { ['POST /api/console/nodes/' + HILL + '/admin-keys']: { status: 429, data: { error: 'too many changes, try again later' } } } });
  await unlockIt(t);
  await click(t, 'console-create');
  assert.strictEqual(t.el('console-key-note').textContent,
    'Could not record the key on your account: too many changes, try again later. Its record stays in this browser.');
  assert.strictEqual(t.el('console-enrol').hidden, false, 'the command is still shown');
});

test('Lock keys locks the handle itself, not only the screen', async () => {
  const t = await mountWith({});
  await unlockIt(t);
  const h = t.keys.store.handles[0];
  await click(t, 'console-lock');
  assert.strictEqual(h.lockCalls, 1);
  assert.strictEqual(h.locked, true);
  assert.strictEqual(t.el('console-admin').getAttribute('data-keys'), 'locked');
  assert.strictEqual(t.el('console-key-note').textContent, 'Locked.');
  assert.strictEqual(t.el('console-key').hidden, true);
  assert.strictEqual(t.el('console-unlock').hidden, false);
  await click(t, 'console-create');
  assert.deepStrictEqual(t.keys.store.ensured, [], 'no key used while locked');
});

test('the idle poll: a handle that locked itself turns the screen to unlock', async () => {
  const t = await mountWith({});
  assert.strictEqual(t.win.intervals.size, 1);
  const poll = t.win.intervals.get(1);
  assert.strictEqual(poll.ms, 5000);
  poll.fn();
  await settle();
  assert.strictEqual(t.el('console-key-note').textContent, '', 'nothing unlocked: nothing to do');
  await unlockIt(t);
  poll.fn();
  await settle();
  assert.strictEqual(t.el('console-admin').getAttribute('data-keys'), 'unlocked', 'still unlocked');
  t.keys.store.handles[0].locked = true; // adminIdleMinutes passed, or pagehide
  poll.fn();
  await settle();
  assert.strictEqual(t.el('console-admin').getAttribute('data-keys'), 'locked');
  assert.strictEqual(t.el('console-key-note').textContent, 'The keys locked after a while without a command.');
});

test('a call that finds the handle locked shows unlock and says so', async () => {
  const t = await mountWith({});
  await unlockIt(t);
  const h = t.keys.store.handles[0];
  h.isLocked = () => false; // locked between the check and the call
  h.locked = true;
  await click(t, 'console-create');
  assert.strictEqual(t.el('console-key-error').textContent, 'The keys are locked. Unlock them to go on.');
  h.isLocked = () => true;
  await click(t, 'console-lock');
  assert.strictEqual(t.el('console-unlock').hidden, false);
});

test('copy: the command to the clipboard, or a hint to copy it by hand', async () => {
  const t = await mountWith({});
  await unlockIt(t);
  await click(t, 'console-create');
  await click(t, 'console-copy');
  assert.deepStrictEqual(t.win.copied, [t.el('console-setperm').textContent]);
  assert.strictEqual(t.el('console-copy').textContent, 'Copied');
  t.win.clipboardFails = true;
  await click(t, 'console-copy');
  assert.strictEqual(t.el('console-copy').textContent, 'Copy');
  assert.strictEqual(t.el('console-key-note').textContent, 'Copying did not work. Select the command and copy it by hand.');
});

test('a lost session hides the screen, locks, and tells the console', async () => {
  let t = await mountWith({ routes: { 'GET /api/console/nodes': { status: 401, data: { error: 'not signed in to the admin console' } } } });
  assert.strictEqual(t.signedOut(), 1);
  assert.strictEqual(t.el('console-admin').hidden, true);
  assert.deepStrictEqual(t.win.cleared, [1], 'the poll stops');

  // While locked, the reports read for the hint finds the session gone.
  t = await mountWith({ routes: { ['GET /api/console/nodes/' + HILL + '/admin-keys']: { status: 401, data: {} } } });
  assert.strictEqual(t.signedOut(), 1);
  assert.strictEqual(t.el('console-admin').hidden, true);
  // Unlocked: the first read (locked) works, the next one finds it gone.
  let reads = 0;
  t = await mountWith({ routes: { ['GET /api/console/nodes/' + HILL + '/admin-keys']: () =>
    (++reads === 1 ? { status: 200, data: { keys: [] } } : { status: 401, data: {} }) } });
  assert.strictEqual(t.signedOut(), 0);
  await unlockIt(t);
  assert.strictEqual(t.signedOut(), 1);
  assert.strictEqual(t.keys.store.handles[0].lockCalls, 1, 'the handle is locked');
  assert.strictEqual(t.el('console-admin').hidden, true);
});

// --- moving to another admin passkey ---

const enrolledAt = (node, pubKey) => ({ nodePub: node, pubKey, status: 'enrolled', created: false, fingerprint: KS.fingerprint(pubKey), last: 0 });
const pendingAt = (node, pubKey) => Object.assign(enrolledAt(node, pubKey), { status: 'pending' });

test('move offer: an enrolled key offers "Move to another admin passkey…", which hands the check screen the node, this handle and the passkey prompt', async () => {
  const t = await mountWith({ move: true, keys: { keys: [enrolledAt(HILL, '0e'.repeat(32))] } });
  await unlockIt(t);
  assert.strictEqual(t.el('console-move-offer').hidden, false);
  assert.strictEqual(t.el('console-move-open').textContent, 'Move to another admin passkey…');
  await click(t, 'console-move-open');
  assert.strictEqual(t.check.moves.length, 1);
  const a = t.check.moves[0];
  assert.deepStrictEqual([a.node, a.from, a.to, a.errorText], [HILL, t.keys.store.handles[0], null, EN.errorText]);
  // The prompt comes in the call itself, as the move panel's tap makes it.
  const got = a.newHandle('use');
  assert.strictEqual(t.passkey.unlocks.length, 2, 'asked before any await');
  const r = await got;
  assert.strictEqual(r.handle, t.keys.store.handles[1]);
  const made = a.newHandle('make');
  assert.strictEqual(t.passkey.registers.length, 1);
  assert.match(t.passkey.registers[0], /^made \d{4}-\d{2}-\d{2}$/);
  assert.deepStrictEqual(t.passkey.confirms, [true], 'the move\'s new passkey is asked for again before it counts');
  assert.strictEqual((await made).handle, t.keys.store.handles[2]);
  t.passkey.o.half = true;
  assert.deepStrictEqual(await a.newHandle('make'), { made: true }, 'made, but no PRF bytes yet');
  t.passkey.o.unlockError = 'cancelled';
  await assert.rejects(a.newHandle('use'), (e) => e.code === 'cancelled', 'the panel words the refusal');
  // A pending key alone, or no move.js: no offer.
  const p = await mountWith({ move: true, keys: { keys: [pendingAt(HILL, '0e'.repeat(32))] } });
  await unlockIt(p);
  assert.strictEqual(p.el('console-move-offer').hidden, true);
  await click(p, 'console-move-open');
  assert.deepStrictEqual(p.check.moves, [], 'nothing to move from');
  const n = await mountWith({ keys: { keys: [enrolledAt(HILL, '0e'.repeat(32))] } });
  await unlockIt(n);
  assert.strictEqual(n.el('console-move-offer').hidden, true);
});

test('moved: the new passkey is the one in use, the old one stays unlocked with it, and the next node offers to move from it', async () => {
  const OLD_KEY = '0e'.repeat(32), NEW_KEY = '0f'.repeat(32);
  const t = await mountWith({ move: true, keys: { keys: [enrolledAt(HILL, OLD_KEY), enrolledAt(VALLEY, OLD_KEY)] } });
  await unlockIt(t);
  await click(t, 'console-move-open');
  const old = t.keys.store.handles[0];
  const fresh = (await t.check.moves[0].newHandle('use')).handle;
  fresh.own = [enrolledAt(HILL, NEW_KEY)];
  old.own = [pendingAt(HILL, OLD_KEY), enrolledAt(VALLEY, OLD_KEY)];
  t.check.moves[0].onMoved(fresh, old, 'Moved: as said.');
  await settle();
  assert.strictEqual(t.el('console-key-note').textContent, 'Moved: as said.');
  assert.strictEqual(t.check.shows.slice(-1)[0][0], fresh, 'the check screen now runs with the new key');
  assert.strictEqual(t.el('console-move-open').textContent, 'Move to another admin passkey…', 'the new key is enrolled here');
  assert.deepStrictEqual([old.lockCalls, fresh.lockCalls], [0, 0]);
  // The valley: the new passkey has no key there yet; made, it is pending,
  // and the old one is enrolled there, so the move comes from it.
  t.el('console-node').value = VALLEY;
  t.el('console-node').fire('change');
  await settle();
  fresh.own = [enrolledAt(HILL, NEW_KEY), pendingAt(VALLEY, NEW_KEY)];
  t.el('console-node').fire('change');
  await settle();
  assert.strictEqual(t.el('console-move-offer').hidden, false);
  assert.strictEqual(t.el('console-move-open').textContent, 'Move from your previous admin passkey…');
  await click(t, 'console-move-open');
  const b = t.check.moves[1];
  assert.deepStrictEqual([b.node, b.from, b.to], [VALLEY, old, fresh], 'from the previous one to the one in use: no prompt');
  // A third passkey moved to: the oldest one locks; two stay unlocked.
  const third = (await b.newHandle('use')).handle;
  b.onMoved(third, fresh, 'Moved again.');
  await settle();
  assert.deepStrictEqual([old.lockCalls, fresh.lockCalls, third.lockCalls], [1, 0, 0]);
});

test('the previous passkey: locked with "Lock keys", locked when the current one locks, and its idle lock takes the offer away', async () => {
  const OLD_KEY = '0e'.repeat(32), NEW_KEY = '0f'.repeat(32);
  const setup = async () => {
    const t = await mountWith({ move: true, keys: { keys: [enrolledAt(HILL, OLD_KEY)] } });
    await unlockIt(t);
    await click(t, 'console-move-open');
    const old = t.keys.store.handles[0];
    const fresh = (await t.check.moves[0].newHandle('use')).handle;
    fresh.own = [pendingAt(HILL, NEW_KEY)];
    old.own = [enrolledAt(HILL, OLD_KEY)];
    t.check.moves[0].onMoved(fresh, old, 'Moved.');
    await settle();
    return { t, old, fresh };
  };
  let { t, old, fresh } = await setup();
  assert.strictEqual(t.el('console-move-open').textContent, 'Move from your previous admin passkey…');
  // Only a key the previous passkey has enrolled on this node moves.
  for (const own of [[pendingAt(HILL, OLD_KEY)], [enrolledAt(VALLEY, OLD_KEY)]]) {
    old.own = own;
    t.el('console-node').fire('change');
    await settle();
    assert.strictEqual(t.el('console-move-offer').hidden, true, JSON.stringify(own.map((k) => [k.nodePub.slice(0, 2), k.status])));
  }
  old.own = [enrolledAt(HILL, OLD_KEY)];
  t.el('console-node').fire('change');
  await settle();
  assert.strictEqual(t.el('console-move-offer').hidden, false);
  await click(t, 'console-lock');
  assert.deepStrictEqual([old.lockCalls, fresh.lockCalls], [1, 1]);
  assert.strictEqual(t.el('console-admin').getAttribute('data-keys'), 'locked');
  ({ t, old, fresh } = await setup());
  fresh.locked = true; // the idle time ran out on the current one
  t.win.intervals.get(1).fn();
  await settle();
  assert.strictEqual(old.lockCalls, 1, 'they stay unlocked only together');
  ({ t, old, fresh } = await setup());
  old.locked = true;
  t.win.intervals.get(1).fn();
  await settle();
  assert.strictEqual(t.el('console-key-note').textContent, 'Your previous admin passkey locked after a while without a command.');
  assert.strictEqual(t.el('console-move-offer').hidden, true, 'nothing left to move from');
  assert.strictEqual(fresh.lockCalls, 0);
  ({ t, old, fresh } = await setup());
  t.screen.hide();
  assert.deepStrictEqual([old.lockCalls, fresh.lockCalls], [1, 1], 'signing out locks both');
});

test('locked: "Lost your admin passkey?" shows with the unlock card, and goes when the keys are unlocked', async () => {
  const t = await mountWith({});
  assert.strictEqual(t.el('console-lost').hidden, false);
  await unlockIt(t);
  assert.strictEqual(t.el('console-lost').hidden, true);
  const u = await mountWith({ passkey: { unavailable: 'no_prf' } });
  assert.strictEqual(u.el('console-lost').hidden, true, 'no passkeys here: no way through this console');
});

test('hide (signing out) stops the poll and locks the handle', async () => {
  const t = await mountWith({});
  await unlockIt(t);
  t.screen.hide();
  assert.deepStrictEqual(t.win.cleared, [1]);
  assert.strictEqual(t.keys.store.handles[0].lockCalls, 1);
  assert.strictEqual(t.el('console-admin').hidden, true);
});

test('a store that fails while redrawing shows an error, not an unhandled rejection', async () => {
  const t = await mountWith({});
  const unhandled = [];
  const onUnhandled = (e) => unhandled.push(e);
  process.on('unhandledRejection', onUnhandled);
  try {
    await unlockIt(t);
    t.keys.store.listError = new Error('the console\'s database is blocked by another tab');
    t.el('console-node').value = VALLEY;
    t.el('console-node').fire('change');
    await settle();
    assert.strictEqual(t.el('console-key-error').textContent, 'Something went wrong. Try again.');
    assert.strictEqual(t.el('console-key-error').hidden, false);
    await click(t, 'console-lock');
    t.win.listeners.pageshow.forEach((f) => f({ persisted: true }));
    await settle();
    assert.deepStrictEqual(unhandled, []);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

test('the check screen: shown under an existing key for its node, hidden on every redraw; it updates the status or brings back unlock', async () => {
  const t = await mountWith({});
  assert.strictEqual(t.check.made, 1, 'made once, at mount');
  assert.deepStrictEqual(t.check.shows, [], 'locked: not shown');
  await unlockIt(t);
  assert.deepStrictEqual(t.check.shows, [], 'no key yet: not shown');
  await click(t, 'console-create');
  const h = t.keys.store.handles[0];
  assert.deepStrictEqual(t.check.shows, [[h, HILL]]);
  assert.deepStrictEqual(t.check.statuses, ['pending'], 'the key\'s status goes with it');
  t.check.onEnrolled(VALLEY);
  assert.strictEqual(t.el('console-key-status').textContent, 'Not enrolled yet.', 'another node\'s enrolment');
  t.check.onEnrolled(HILL);
  assert.strictEqual(t.el('console-key-status').textContent, EN.statusText('enrolled'));
  assert.strictEqual(t.keys.store.keys[0].status, 'pending', 'the key store\'s own record is not touched here');
  let hides = t.check.hides;
  t.el('console-node').value = VALLEY;
  t.el('console-node').fire('change');
  await settle();
  assert.ok(t.check.hides > hides, 'hidden when the node changes');
  assert.strictEqual(t.check.shows.length, 1, 'no key for the valley: not shown');
  t.check.onEnrolled(HILL);
  assert.strictEqual(t.el('console-key-status').textContent, EN.statusText('enrolled'), 'a late word for the hill changes nothing here');
  t.el('console-node').value = HILL;
  t.el('console-node').fire('change');
  await settle();
  assert.deepStrictEqual(t.check.shows, [[h, HILL], [h, HILL]]);
  hides = t.check.hides;
  t.check.onLocked();
  await settle();
  assert.ok(t.check.hides > hides, 'hidden when the keys locked during a check');
  assert.strictEqual(t.el('console-unlock').hidden, false);
  assert.strictEqual(t.el('console-key-note').textContent, 'The keys locked during the check. Unlock them to go on.');
  assert.strictEqual(t.check.shows.length, 2);
  hides = t.check.hides;
  t.screen.hide();
  assert.strictEqual(t.check.hides, hides + 1, 'signing out hides it');
});

test('a removal requested on the check screen: the status and the command with 0, for its own node only', async () => {
  const t = await mountWith({});
  await unlockIt(t);
  await click(t, 'console-create');
  const k = t.keys.store.keys[0];
  assert.strictEqual(t.el('console-setperm').textContent, 'setperm ' + k.pubKey + ' 3');
  t.check.onRequested(VALLEY);
  assert.strictEqual(t.el('console-key-status').textContent, 'Not enrolled yet.', 'another node\'s request');
  assert.strictEqual(t.el('console-setperm').textContent, 'setperm ' + k.pubKey + ' 3');
  t.check.onRequested(HILL);
  assert.strictEqual(t.el('console-key-status').textContent, EN.statusText('removal_requested'));
  assert.strictEqual(t.el('console-setperm').textContent, 'setperm ' + k.pubKey + ' 0');
  assert.strictEqual(t.el('console-copy').textContent, 'Copy');
  assert.strictEqual(t.el('console-command').hidden, false, 'the command stays shown');
  assert.strictEqual(t.check.shows.length, 1, 'the check screen is not shown again for the same key');
  // The key store keeps the status (session.requestRemoval set it): a redraw
  // reads it back, with the command and the check screen's status.
  k.status = 'removal_requested';
  t.el('console-node').value = VALLEY;
  t.el('console-node').fire('change');
  await settle();
  t.el('console-node').value = HILL;
  t.el('console-node').fire('change');
  await settle();
  assert.strictEqual(t.el('console-key-status').textContent, EN.statusText('removal_requested'));
  assert.strictEqual(t.el('console-setperm').textContent, 'setperm ' + k.pubKey + ' 0');
  assert.deepStrictEqual(t.check.statuses, ['pending', 'removal_requested']);
  // Enrolled again (the owner ran it with 3): the command turns back to 3.
  t.check.onEnrolled(HILL);
  assert.strictEqual(t.el('console-key-status').textContent, EN.statusText('enrolled'));
  assert.strictEqual(t.el('console-setperm').textContent, 'setperm ' + k.pubKey + ' 3');
});

test('the screen works without a check screen', async () => {
  const win = fakeWin();
  EN.mount(win, { api: fakeApi({ 'GET /api/console/nodes': nodesRoute() }), keys: fakeKeys({}), KS, passkey: fakePasskey({}), me: ME,
    mark: { words: ['a'] }, persisted: true, wanted: HILL, origin: 'o', onSignedOut() {} });
  await settle();
  assert.strictEqual(win.el('console-unlock').hidden, false, 'no makeCheck: the key screen alone');
});

test('a page restored from the back-forward cache refreshes the key area', async () => {
  const t = await mountWith({});
  await unlockIt(t);
  t.keys.store.handles[0].locked = true; // pagehide locked it
  t.win.listeners.pageshow.forEach((f) => f({ persisted: false }));
  await settle();
  assert.strictEqual(t.el('console-admin').getAttribute('data-keys'), 'unlocked', 'a fresh load: not this path');
  t.win.listeners.pageshow.forEach((f) => f({ persisted: true }));
  await settle();
  assert.strictEqual(t.el('console-admin').getAttribute('data-keys'), 'locked');
});

// A test whose promise never settles would let Node exit 0 without a summary.
process.on('beforeExit', () => { console.error('\nThe tests did not finish: a promise never settled.'); process.exit(1); });

(async () => {
  for (const [name, fn] of tests) {
    try { await fn(); passed++; console.log('  ✓ ' + name); }
    catch (e) { failed++; console.error('  ✗ ' + name + '\n    ' + ((e && e.stack) || e)); }
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
