#!/usr/bin/env node
/* Unit tests for the admin console's passkey module (admin-console/passkey.js;
 * contract docs/specs/gateway-downlink.md §10).
 *
 * A fake navigator.credentials stands in for the browser and the
 * authenticator: its PRF is SHA-256(credential secret | salt), so the same
 * passkey and salt always give the same 32 bytes. The real key store
 * (keystore.js) takes the results at the end. Chromium's virtual
 * authenticator is used by the console's E2E.
 */
'use strict';

const assert = require('assert');
const crypto = require('crypto');
const MC = require('./public/mesh-crypto.js');
const PK = require('./admin-console/passkey.js');
const KS = require('./admin-console/keystore.js');

const webcrypto = globalThis.crypto;

let passed = 0, failed = 0;
const tests = [];
function test(name, fn) { tests.push([name, fn]); }

function toB64Url(bytes) {
  return Buffer.from(bytes).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function bytesOf(x) { return new Uint8Array(ArrayBuffer.isView(x) ? x.buffer.slice(x.byteOffset, x.byteOffset + x.byteLength) : x); }

const HOST = 'admin.main.example.test';
const SALT = MC.fromHex(PK.PRF_SALT);

// The browser and its authenticator. opts.create: 'results' (PRF at
// create), 'enabled' (only prf.enabled), 'disabled', 'none' (no prf key);
// opts.get: 'results', 'none', 'short'; opts.createError / opts.getError: a
// DOMException name; opts.getId: the credential that answers a get;
// opts.secrets: the passkeys already there (a synced password manager).
function fakeBrowser(opts) {
  const o = Object.assign({ create: 'results', get: 'results' }, opts);
  const calls = { create: [], get: [], signals: [], made: [] };
  const secrets = o.secrets || new Map();
  async function prf(id, salt) {
    const secret = secrets.get(id);
    const d = await webcrypto.subtle.digest('SHA-256', Buffer.concat([Buffer.from(secret), Buffer.from(bytesOf(salt))]));
    return o.get === 'short' ? d.slice(0, 16) : d;
  }
  function cred(id, ext) {
    return { id, rawId: new Uint8Array(Buffer.from(id.replace(/-/g, '+').replace(/_/g, '/'), 'base64')).buffer, type: 'public-key',
      getClientExtensionResults() { return ext; } };
  }
  const credentials = {
    async create(options) {
      calls.create.push(options);
      if (o.createError) throw new DOMException('fake', o.createError);
      const raw = webcrypto.getRandomValues(new Uint8Array(16));
      const id = toB64Url(raw);
      secrets.set(id, webcrypto.getRandomValues(new Uint8Array(32)));
      const salt = options.publicKey.extensions.prf.eval.first;
      if (o.create === 'results') {
        const first = await prf(id, salt);
        calls.made.push(first);
        return cred(id, { prf: { enabled: true, results: { first } } });
      }
      if (o.create === 'enabled') return cred(id, { prf: { enabled: true } });
      if (o.create === 'disabled') return cred(id, { prf: { enabled: false } });
      return cred(id, {});
    },
    async get(options) {
      calls.get.push(options);
      if (o.getError) throw new DOMException('fake', o.getError);
      const allow = options.publicKey.allowCredentials;
      // Without allowCredentials the user picks one of the host name's
      // passkeys: the last one made, unless the test says otherwise.
      const id = o.getId || (allow ? toB64Url(bytesOf(allow[0].id)) : Array.from(secrets.keys()).pop());
      if (!id) throw new DOMException('no passkey', 'NotAllowedError');
      if (!secrets.has(id)) secrets.set(id, new Uint8Array(32).fill(7));
      // An authenticator that answers a get differently than its create:
      // another secret, or only the last byte off.
      if (o.drift === true) secrets.set(id, new Uint8Array(32).fill(9));
      if (o.get === 'none') return cred(id, { prf: {} });
      const first = new Uint8Array(await prf(id, options.publicKey.extensions.prf.eval.first));
      if (o.drift === 'last') first[first.length - 1] ^= 1;
      return cred(id, { prf: { results: { first: first.buffer } } });
    },
  };
  const PublicKeyCredential = o.noSignal ? {} : {
    async signalUnknownCredential(x) { calls.signals.push(x); if (o.signalError) throw new Error('nope'); },
  };
  const deps = { credentials, PublicKeyCredential, location: { hostname: o.hostname || HOST },
    isSecureContext: o.secure !== false, crypto: webcrypto, meshCrypto: MC };
  return { pk: PK.create(deps), calls, deps, secrets, o };
}

async function rejectsWith(p, code, what) {
  try { await p; } catch (e) {
    assert.strictEqual(e && e.code, code, (what || '') + ': error code ' + (e && e.code) + ' (' + (e && e.message) + ')');
    return e;
  }
  assert.fail((what || '') + ': resolved, want ' + code);
}

// --- availability ---

test('unavailable: WebAuthn, a secure context and a host name, not an IP address', () => {
  assert.strictEqual(fakeBrowser().pk.unavailable(), null, HOST);
  assert.strictEqual(fakeBrowser({ hostname: 'admin.localhost' }).pk.unavailable(), null);
  for (const h of ['127.0.0.1', '198.51.100.20', '[::1]', '[2001:db8::1]', '::1']) {
    assert.strictEqual(fakeBrowser({ hostname: h }).pk.unavailable(), 'ip_origin', h);
  }
  assert.strictEqual(fakeBrowser({ secure: false }).pk.unavailable(), 'insecure');
  const f = fakeBrowser();
  for (const strip of ['credentials', 'PublicKeyCredential']) {
    const deps = Object.assign({}, f.deps, { [strip]: undefined });
    assert.strictEqual(PK.create(deps).unavailable(), 'no_webauthn', 'without ' + strip);
  }
  const half = Object.assign({}, f.deps, { credentials: { create() {} } });
  assert.strictEqual(PK.create(half).unavailable(), 'no_webauthn', 'without credentials.get');
});

test('register and unlock refuse at once where passkeys cannot work, without asking the browser', async () => {
  for (const [opts, code] of [[{ hostname: '127.0.0.1' }, 'ip_origin'], [{ secure: false }, 'insecure']]) {
    const f = fakeBrowser(opts);
    await rejectsWith(f.pk.register('Repeater admin'), code);
    await rejectsWith(f.pk.unlock(), code);
    assert.strictEqual(f.calls.create.length + f.calls.get.length, 0);
  }
});

// --- register ---

test('the PRF salt is fixed: SHA-256 of its label', () => {
  assert.strictEqual(PK.PRF_LABEL, 'MeshView admin console PRF v1');
  assert.strictEqual(PK.PRF_SALT, crypto.createHash('sha256').update(PK.PRF_LABEL).digest('hex'));
});

test('register asks for a discoverable, user-verified passkey on the console\'s host name, with PRF for the fixed salt', async () => {
  const f = fakeBrowser();
  const r = await f.pk.register('Repeater admin');
  assert.strictEqual(f.calls.create.length, 1);
  assert.strictEqual(f.calls.get.length, 0, 'PRF came with create: no second prompt');
  const pk = f.calls.create[0].publicKey;
  assert.deepStrictEqual(pk.rp, { id: HOST, name: 'MeshView admin console' }, 'the console\'s own host name');
  assert.strictEqual(pk.user.name, 'MeshView admin console · Repeater admin');
  assert.strictEqual(pk.user.displayName, 'MeshView admin console · Repeater admin');
  assert.strictEqual(bytesOf(pk.user.id).length, 16);
  assert.strictEqual(bytesOf(pk.challenge).length, 32);
  assert.deepStrictEqual(pk.pubKeyCredParams, [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }]);
  assert.deepStrictEqual(pk.authenticatorSelection, { residentKey: 'required', requireResidentKey: true, userVerification: 'required' });
  assert.strictEqual(pk.attestation, 'none');
  assert.strictEqual(pk.timeout, 120000);
  assert.strictEqual(MC.toHex(bytesOf(pk.extensions.prf.eval.first)), PK.PRF_SALT);
  assert.deepStrictEqual(Object.keys(r), ['prf'], 'nothing to store: no id, no salt');
  assert.ok(r.prf instanceof Uint8Array && r.prf.length === 32);
  const id = Array.from(f.secrets.keys())[0];
  const want = new Uint8Array(await webcrypto.subtle.digest('SHA-256', Buffer.concat([Buffer.from(f.secrets.get(id)), Buffer.from(SALT)])));
  assert.strictEqual(MC.toHex(r.prf), MC.toHex(want));
  // A second passkey gets its own challenge and user handle, so it never
  // overwrites the first in a synced password manager; the salt stays.
  await f.pk.register('Repeater admin');
  const pk2 = f.calls.create[1].publicKey;
  assert.notStrictEqual(MC.toHex(bytesOf(pk2.user.id)), MC.toHex(bytesOf(pk.user.id)));
  assert.notStrictEqual(MC.toHex(bytesOf(pk2.challenge)), MC.toHex(bytesOf(pk.challenge)));
  assert.strictEqual(MC.toHex(bytesOf(pk2.extensions.prf.eval.first)), PK.PRF_SALT);
});

test('register names the passkey after the console, then the label, 64 characters in all', async () => {
  const f = fakeBrowser();
  await f.pk.register('  ' + 'æ'.repeat(70) + '  ');
  assert.strictEqual(f.calls.create[0].publicKey.user.name, 'MeshView admin console · ' + 'æ'.repeat(64 - 25));
  await f.pk.register('   ');
  assert.strictEqual(f.calls.create[1].publicKey.user.name, 'MeshView admin console');
  await f.pk.register(undefined);
  assert.strictEqual(f.calls.create[2].publicKey.user.name, 'MeshView admin console');
});

test('register: PRF only enabled at create means one get right away, for that passkey and the fixed salt', async () => {
  const f = fakeBrowser({ create: 'enabled' });
  const r = await f.pk.register('x');
  assert.strictEqual(f.calls.get.length, 1);
  const g = f.calls.get[0].publicKey;
  assert.strictEqual(g.allowCredentials.length, 1);
  assert.strictEqual(g.allowCredentials[0].type, 'public-key');
  assert.strictEqual(toB64Url(bytesOf(g.allowCredentials[0].id)), Array.from(f.secrets.keys())[0]);
  assert.strictEqual(g.rpId, HOST);
  assert.strictEqual(g.userVerification, 'required');
  assert.strictEqual(MC.toHex(bytesOf(g.extensions.prf.eval.first)), PK.PRF_SALT);
  assert.strictEqual(r.prf.length, 32);
  assert.deepStrictEqual(f.calls.signals, []);
});

test('register: a browser that says PRF is off still gets the get; only the actual result counts', async () => {
  const f = fakeBrowser({ create: 'disabled' });
  const r = await f.pk.register('x');
  assert.strictEqual(f.calls.get.length, 1);
  assert.strictEqual(r.prf.length, 32, 'the PRF result decides, not prf.enabled');
});

test('register: no PRF at all means no_prf, and the useless passkey is reported unknown to the browser', async () => {
  for (const [opts, gets] of [[{ create: 'none' }, 0], [{ create: 'enabled', get: 'none' }, 1], [{ create: 'disabled', get: 'short' }, 1]]) {
    const f = fakeBrowser(opts);
    await rejectsWith(f.pk.register('x'), 'no_prf', JSON.stringify(opts));
    assert.strictEqual(f.calls.get.length, gets, 'gets for ' + JSON.stringify(opts));
    assert.deepStrictEqual(f.calls.signals, [{ rpId: HOST, credentialId: Array.from(f.secrets.keys())[0] }]);
  }
});

test('register: the get after create cancelled gives no bytes yet, to finish with unlock from a tap', async () => {
  const f = fakeBrowser({ create: 'enabled', getError: 'NotAllowedError' });
  const r = await f.pk.register('x');
  assert.deepStrictEqual(r, { prf: null });
  assert.deepStrictEqual(f.calls.signals, [], 'kept: unlock() finishes it');
});

test('register with confirm (a move): the new passkey is asked for again, by itself, and its bytes from that get are used', async () => {
  const f = fakeBrowser({ create: 'results' });
  const r = await f.pk.register('x', true);
  assert.strictEqual(f.calls.get.length, 1, 'asked again even though create gave bytes');
  const g = f.calls.get[0].publicKey;
  assert.strictEqual(toB64Url(bytesOf(g.allowCredentials[0].id)), Array.from(f.secrets.keys())[0], 'that passkey and no other');
  assert.strictEqual(r.prf.length, 32);
  const plain = fakeBrowser({ create: 'results' });
  await plain.pk.register('x');
  assert.strictEqual(plain.calls.get.length, 0, 'without confirm, the bytes from create');
  // The same bytes as an unlock later gives.
  const u = await f.pk.unlock();
  assert.strictEqual(MC.toHex(u), MC.toHex(r.prf));
  // Only enabled at create: the one get, as without confirm.
  const e = fakeBrowser({ create: 'enabled' });
  assert.strictEqual((await e.pk.register('x', true)).prf.length, 32);
  assert.strictEqual(e.calls.get.length, 1);
});

test('register with confirm: other bytes when asked again refuse the passkey (prf_mismatch) and forget it; a cancelled get gives none yet', async () => {
  const f = fakeBrowser({ create: 'results', drift: true });
  await rejectsWith(f.pk.register('x', true), 'prf_mismatch');
  await rejectsWith(fakeBrowser({ create: 'results', drift: 'last' }).pk.register('x', true), 'prf_mismatch', 'one bit off');
  assert.deepStrictEqual(f.calls.signals, [{ rpId: HOST, credentialId: Array.from(f.secrets.keys())[0] }]);
  const c = fakeBrowser({ create: 'results', getError: 'NotAllowedError' });
  assert.deepStrictEqual(await c.pk.register('x', true), { prf: null }, 'the bytes from create are not used unconfirmed');
  assert.deepStrictEqual(c.calls.signals, []);
  const w = fakeBrowser({ create: 'results', getId: 'AAAA' });
  await rejectsWith(w.pk.register('x', true), 'wrong_passkey');
  const n = fakeBrowser({ create: 'results', get: 'none' });
  await rejectsWith(n.pk.register('x', true), 'no_prf');
});

test('register with confirm: the bytes from create are zeroed on every path; without confirm they are handed on', async () => {
  const zeroed = (f) => f.calls.made.length === 1 && new Uint8Array(f.calls.made[0]).every((b) => b === 0);
  const ok = fakeBrowser({ create: 'results' });
  const r = await ok.pk.register('x', true);
  assert.ok(zeroed(ok), 'confirmed');
  assert.ok(r.prf.some((b) => b !== 0), 'the bytes from the get are the ones handed on, and kept');
  const drift = fakeBrowser({ create: 'results', drift: true });
  await rejectsWith(drift.pk.register('x', true), 'prf_mismatch');
  assert.ok(zeroed(drift), 'prf_mismatch');
  const cancel = fakeBrowser({ create: 'results', getError: 'NotAllowedError' });
  assert.deepStrictEqual(await cancel.pk.register('x', true), { prf: null });
  assert.ok(zeroed(cancel), 'a cancelled get');
  const wrong = fakeBrowser({ create: 'results', getId: 'AAAA' });
  await rejectsWith(wrong.pk.register('x', true), 'wrong_passkey');
  assert.ok(zeroed(wrong), 'a get that throws');
  const plain = fakeBrowser({ create: 'results' });
  const p = await plain.pk.register('x');
  assert.ok(new Uint8Array(plain.calls.made[0]).some((b) => b !== 0), 'without confirm: handed on as they are');
  assert.strictEqual(p.prf.buffer, plain.calls.made[0]);
});

test('register: errors from the browser get calm codes; a failure after create forgets the passkey', async () => {
  const cases = [['NotAllowedError', 'cancelled'], ['AbortError', 'cancelled'], ['SecurityError', 'insecure_origin'],
    ['NotSupportedError', 'unsupported'], ['InvalidStateError', 'failed'], ['UnknownError', 'failed']];
  for (const [name, code] of cases) {
    const f = fakeBrowser({ createError: name });
    const e = await rejectsWith(f.pk.register('x'), code, 'create ' + name);
    assert.ok(e.message.includes(name), 'the browser\'s error name is kept in the message');
    assert.deepStrictEqual(f.calls.signals, [], 'nothing made, nothing to forget');
  }
  const f = fakeBrowser({ create: 'enabled', getError: 'SecurityError' });
  await rejectsWith(f.pk.register('x'), 'insecure_origin', 'get after create');
  assert.strictEqual(f.calls.signals.length, 1, 'made but unusable: forgotten');
  const g = fakeBrowser({ create: 'enabled', getId: 'b3RoZXItcGFzc2tleS0xMjM0' });
  await rejectsWith(g.pk.register('x'), 'wrong_passkey', 'another passkey answered the get after create');
  assert.strictEqual(g.calls.signals.length, 1);
});

test('register: a browser that returns no credential fails without a crash', async () => {
  const f = fakeBrowser();
  f.deps.credentials.create = async () => null;
  await rejectsWith(PK.create(f.deps).register('x'), 'failed');
});

// --- unlock ---

test('unlock asks for any passkey of the console\'s host name, with the fixed salt, and gives its 32 PRF bytes', async () => {
  const f = fakeBrowser();
  const r = await f.pk.register('x');
  const made = MC.toHex(r.prf);
  const bytes = await f.pk.unlock();
  assert.strictEqual(MC.toHex(bytes), made, 'same passkey, same bytes');
  const g = f.calls.get[0].publicKey;
  assert.ok(!('allowCredentials' in g), 'discoverable: nothing names the passkey');
  assert.strictEqual(g.rpId, HOST, 'the console\'s host name, never the main app\'s');
  assert.strictEqual(g.userVerification, 'required');
  assert.strictEqual(g.timeout, 120000);
  assert.strictEqual(bytesOf(g.challenge).length, 32);
  assert.strictEqual(MC.toHex(bytesOf(g.extensions.prf.eval.first)), PK.PRF_SALT);
  // The same passkey synced to another device gives the same bytes there.
  const other = fakeBrowser({ secrets: new Map(f.secrets) });
  assert.strictEqual(MC.toHex(await other.pk.unlock()), made);
  // Another of the user's passkeys answers with its own bytes.
  await f.pk.register('second');
  assert.notStrictEqual(MC.toHex(await f.pk.unlock()), made);
});

test('unlock: no PRF, a short result, no passkey, a cancel or no answer each get their code', async () => {
  const one = () => new Map([['AAAAAAAAAAAAAAAAAAAAAA', new Uint8Array(32).fill(1)]]);
  await rejectsWith(fakeBrowser({ get: 'none', secrets: one() }).pk.unlock(), 'no_prf');
  await rejectsWith(fakeBrowser({ get: 'short', secrets: one() }).pk.unlock(), 'no_prf');
  await rejectsWith(fakeBrowser().pk.unlock(), 'cancelled', 'no passkey on this device');
  await rejectsWith(fakeBrowser({ getError: 'NotAllowedError', secrets: one() }).pk.unlock(), 'cancelled');
  await rejectsWith(fakeBrowser({ getError: 'SecurityError', secrets: one() }).pk.unlock(), 'insecure_origin');
  const f = fakeBrowser({ secrets: one() });
  f.deps.credentials.get = async () => null;
  await rejectsWith(PK.create(f.deps).unlock(), 'failed');
  assert.deepStrictEqual(f.calls.signals, [], 'unlock never forgets a passkey');
});

// --- forget ---

test('forget reports a passkey unknown where the browser can, and never fails', async () => {
  const f = fakeBrowser();
  assert.strictEqual(await f.pk.forget('AAAA'), true);
  assert.deepStrictEqual(f.calls.signals, [{ rpId: HOST, credentialId: 'AAAA' }]);
  assert.strictEqual(await fakeBrowser({ noSignal: true }).pk.forget('AAAA'), false, 'no Signal API');
  assert.strictEqual(await fakeBrowser({ signalError: true }).pk.forget('AAAA'), false, 'the browser refused');
});

// --- with the key store ---

function keyStore() {
  const m = new Map();
  const store = {
    map: m,
    async get(id) { const r = m.get(id); return r === undefined ? undefined : structuredClone(r); },
    async put(rec) { m.set(rec.id, structuredClone(rec)); },
    async del(id) { m.delete(id); },
    async all() { return Array.from(m.values(), (r) => structuredClone(r)); },
  };
  return KS.create({ crypto: webcrypto, meshCrypto: MC, store, lock: (n, fn) => fn(), now: () => 1700000000000,
    setTimeout: () => 1, clearTimeout: () => {} });
}

test('a registered passkey unlocks the key store, and every later unlock, here or on a synced device, gives the same keys', async () => {
  const NODE = 'bc7cbcb5636375fa1d82434d466724d92377f53b980695dd49d26d0ce12205a5';
  const f = fakeBrowser();
  const ks = keyStore();
  const r = await f.pk.register('Repeater admin');
  const h = await ks.unlock('acct-0001', r.prf);
  assert.ok(r.prf.every((b) => b === 0), 'the key store wiped the bytes');
  const key = (await h.ensureKey(NODE)).pubKey;
  h.lock();
  const h2 = await ks.unlock('acct-0001', await f.pk.unlock());
  assert.strictEqual((await h2.ensureKey(NODE)).pubKey, key, 'the same key after a new tap');
  const elsewhere = await keyStore().unlock('acct-0001', await fakeBrowser({ secrets: new Map(f.secrets) }).pk.unlock());
  assert.strictEqual((await elsewhere.ensureKey(NODE)).pubKey, key, 'the same key on another device');
  // A registration finished with a tap gives the same keys as any later one.
  const g = fakeBrowser({ create: 'enabled', getError: 'NotAllowedError' });
  assert.strictEqual((await g.pk.register('x')).prf, null);
  g.o.getError = undefined; // the user taps "Unlock"
  const k1 = (await (await keyStore().unlock('a', await g.pk.unlock())).ensureKey(NODE)).pubKey;
  const k2 = (await (await keyStore().unlock('a', await g.pk.unlock())).ensureKey(NODE)).pubKey;
  assert.strictEqual(k1, k2);
  assert.notStrictEqual(k1, key, 'another passkey, another key');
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
