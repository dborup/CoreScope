#!/usr/bin/env node
/* Unit tests for the admin console's key store (admin-console/keystore.js;
 * contract docs/specs/gateway-downlink.md §10), the
 * key-object path in public/mesh-crypto.js, and the console's origin check.
 *
 * Runs on Node's WebCrypto (HKDF, Ed25519, X25519) with an in-memory store,
 * a fake lock and fake timers injected. The browser's
 * IndexedDB and Web Locks are covered by test-admin-console-e2e.js.
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const MC = require('./public/mesh-crypto.js');
const KS = require('./admin-console/keystore.js');
const CON = require('./admin-console/console.js');
const EN = require('./admin-console/enrol.js');

const webcrypto = globalThis.crypto;
const mc = MC.createMeshCrypto(MC.webCryptoProvider(webcrypto));

let passed = 0, failed = 0;
const tests = [];
function test(name, fn) { tests.push([name, fn]); }

// --- fakes ---

function memStore() {
  const m = new Map();
  return {
    map: m,
    async get(id) { const r = m.get(id); return r === undefined ? undefined : structuredClone(r); },
    async put(rec) { m.set(rec.id, structuredClone(rec)); },
    async del(id) { m.delete(id); },
    async all() { return Array.from(m.values(), (r) => structuredClone(r)); },
  };
}

function fakeLock() {
  const chains = new Map();
  const state = { held: new Set(), overlaps: 0, calls: 0 };
  function lock(name, fn) {
    state.calls++;
    const prev = chains.get(name) || Promise.resolve();
    const run = prev.then(async () => {
      if (state.held.has(name)) state.overlaps++;
      state.held.add(name);
      try { return await fn(); } finally { state.held.delete(name); }
    });
    chains.set(name, run.catch(() => {}));
    return run;
  }
  return { lock, state };
}

function fakeTimers() {
  let next = 1;
  const live = new Map();
  return {
    setTimeout(fn, ms) { const id = next++; live.set(id, { fn, ms }); return id; },
    clearTimeout(id) { live.delete(id); },
    fireAll() { const fns = Array.from(live.values()); live.clear(); fns.forEach((t) => t.fn()); },
    count() { return live.size; },
    lastMs() { const v = Array.from(live.values()); return v.length ? v[v.length - 1].ms : null; },
  };
}

const ACCOUNT = 'acct-0001';

function makeStore(over) {
  const store = (over && over.store) || memStore();
  const lk = (over && over.lockObj) || fakeLock();
  const timers = (over && over.timers) || fakeTimers();
  const clock = { ms: 1700000000000 };
  const ks = KS.create(Object.assign({
    crypto: webcrypto, meshCrypto: MC, store, lock: lk.lock, now: () => clock.ms,
    setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout,
  }, over && over.opts));
  return { ks, store, lk, timers, clock };
}

// A test repeater: fixed seed, not anyone's key.
const NODE_SEED = MC.fromHex('a1'.repeat(32));
const NODE2_SEED = MC.fromHex('b2'.repeat(32));
async function nodeIdentity(seed) { return mc.identityFromSeed(seed); }

async function rejectsWith(p, code, what) {
  try { await p; } catch (e) {
    assert.strictEqual(e && e.code, code, (what || '') + ': error code ' + (e && e.code) + ' (' + (e && e.message) + ')');
    return;
  }
  assert.fail((what || '') + ': resolved, want ' + code);
}

// --- mesh-crypto: secrets as key objects ---

test('mesh-crypto: key objects seal exactly like the raw secret (ECB is deterministic)', async () => {
  const secret = MC.fromHex('000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f');
  const aes = await webcrypto.subtle.importKey('raw', secret.subarray(0, 16), { name: 'AES-CBC' }, false, ['encrypt', 'decrypt']);
  const mac = await webcrypto.subtle.importKey('raw', secret, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const plain = MC.fromHex('01080f161d242b323940474e555c636a71');
  const byRaw = await mc.encryptThenMac(secret, plain);
  const byKeys = await mc.encryptThenMac({ aes, mac }, plain);
  assert.strictEqual(MC.toHex(byKeys), MC.toHex(byRaw));
  // The firmware vector from mesh-crypto's self test.
  assert.strictEqual(MC.toHex(byKeys), 'ecf8da434aa5b8085c419eba7ab2d14a4977ed7e83c33b0988a859f99a9b03f2a84a');
  const opened = await mc.macThenDecrypt({ aes, mac }, byRaw);
  assert.strictEqual(MC.toHex(opened), MC.toHex(MC.zeroPad(plain)));
  const bad = new Uint8Array(byRaw); bad[0] ^= 1;
  assert.strictEqual(await mc.macThenDecrypt({ aes, mac }, bad), null, 'a wrong MAC is refused');
});

test('mesh-crypto: half a key pair or a wrong-length secret is refused', async () => {
  const aes = await webcrypto.subtle.importKey('raw', new Uint8Array(16), { name: 'AES-CBC' }, false, ['encrypt', 'decrypt']);
  const plain = new Uint8Array(16);
  await assert.rejects(mc.encryptThenMac({ aes }, plain), /shared secret/);
  await assert.rejects(mc.encryptThenMac(new Uint8Array(16), plain), /shared secret/);
  await assert.rejects(mc.macThenDecrypt({ mac: aes }, new Uint8Array(18)), /shared secret/);
  assert.strictEqual(MC.PKCS8_X25519 && MC.toHex(MC.PKCS8_X25519), '302e020100300506032b656e04220420', 'the X25519 DER prefix is exported');
});

test('mesh-crypto: bytes from another realm are bytes, whatever fields they carry', async () => {
  const vm = require('vm');
  const hex = '000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f';
  const plain = MC.fromHex('01080f161d242b323940474e555c636a71');
  const want = 'ecf8da434aa5b8085c419eba7ab2d14a4977ed7e83c33b0988a859f99a9b03f2a84a';
  const foreign = vm.runInNewContext('new Uint8Array(32)');
  foreign.set(MC.fromHex(hex));
  assert.ok(!(foreign instanceof Uint8Array), 'the test needs a Uint8Array from another realm');
  assert.strictEqual(MC.toHex(await mc.encryptThenMac(foreign, plain)), want);
  // A byte array that also has aes and mac fields is still the raw secret.
  const decoy = MC.fromHex(hex);
  decoy.aes = 'not a key'; decoy.mac = 'not a key';
  assert.strictEqual(MC.toHex(await mc.encryptThenMac(decoy, plain)), want);
  // The provider takes foreign bytes as a raw key too, not as a CryptoKey.
  const prov = MC.webCryptoProvider(webcrypto);
  const viaProv = await prov.hmacSha256(foreign, plain);
  assert.strictEqual(MC.toHex(viaProv), MC.toHex(await prov.hmacSha256(MC.fromHex(hex), plain)));
  // A view onto a larger buffer is read at its offset, not from the start.
  const big = new Uint8Array(40); big.set(MC.fromHex(hex), 8);
  assert.strictEqual(MC.toHex(await mc.encryptThenMac(new DataView(big.buffer, 8, 32), plain)), want);
});

// --- the key store's settings ---

// --- unlocking with the admin passkey ---

// The PRF bytes of the test passkeys. Fresh arrays every call, because the
// store wipes the bytes it is given.
function PRF() { return Uint8Array.from({ length: 32 }, (_, i) => i); }
function PRF2() { return new Uint8Array(32).fill(0xc3); }
const unlocked = (a, prf) => a.ks.unlock(ACCOUNT, prf || PRF());

// Vectors worked out apart from MeshCrypto, with pyca/cryptography (HKDF-
// SHA256 and Ed25519): seed = HKDF(PRF, salt "mv-admin-console", info
// "mv-admin-node-v1" | node | counter), key = the seed's Ed25519 public key.
const V = {
  node1: 'bc7cbcb5636375fa1d82434d466724d92377f53b980695dd49d26d0ce12205a5', // Ed25519 of seed a1 x 32
  node2: '55154f42065ea5a1bea05463826be2684eb92df92c100027aabaae57ca554207', // Ed25519 of seed b2 x 32
  key1: 'f52795e8b3d49bcbdc296817e0eec2ed79fe157a37e1c5f3c597d8f4dc218247',
  key2: '3739d44a4bc3afd1ea4dd05c03402b5ac7c4d7ae256b43d8ccfe5d34dcb5c996',
  key1Prf2: 'da89eff4f98818f5e3b9e3f217c54def428277c2d716356810337dc8e3f19598',
  // Counter 0 shares this node's first byte; counter 1 does not.
  node3: '2e015a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a',
  key3: '413655b668513fa526483d2d6bebc951c5b95c776712bd3fe99f1a05ec8a3f50',
  // Counters 0 and 1 share it; counter 2 does not.
  node4: 'bc175a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a',
  key4: '180dd3f87fe72e3be2b9cce3476ece351ae08e62d39e234229858f807b28e2a7',
};

// The same plain text sealed through a handle's cipher (AES-ECB is
// deterministic, so the same node keys give the same bytes).
async function sealWith(h, nodeHex) {
  const c = await h.nodeCipher(nodeHex);
  return MC.toHex(await c.encryptThenMac(null, MC.fromHex('01080f161d242b323940474e555c636a71')));
}

test('unlock takes 32 PRF bytes, wipes them, and stores nothing', async () => {
  const a = makeStore();
  const prf = PRF();
  const h = await a.ks.unlock(ACCOUNT, prf);
  assert.ok(prf.every((b) => b === 0), 'the bytes handed in are wiped');
  assert.strictEqual(h.isLocked(), false);
  assert.strictEqual(h.account, ACCOUNT);
  assert.strictEqual(a.store.map.size, 0, 'an unlock writes nothing');
  // An ArrayBuffer, as the browser gives it, and a view into a bigger buffer.
  const buf = PRF().buffer;
  await a.ks.unlock(ACCOUNT, buf);
  assert.ok(new Uint8Array(buf).every((b) => b === 0), 'an ArrayBuffer is wiped');
  const big = new Uint8Array(40).fill(7);
  big.set(PRF(), 4);
  await a.ks.unlock(ACCOUNT, big.subarray(4, 36));
  assert.deepStrictEqual(Array.from(big.subarray(0, 4)).concat(Array.from(big.subarray(36))), [7, 7, 7, 7, 7, 7, 7, 7],
    'only the view is wiped');
  for (const bad of [new Uint8Array(31), new Uint8Array(33), 'x'.repeat(32), null, undefined, Array.from(PRF())]) {
    await rejectsWith(a.ks.unlock(ACCOUNT, bad), 'bad_passkey_input', String(bad && bad.length));
  }
  for (const account of ['', null, 7]) {
    const p = PRF();
    await rejectsWith(a.ks.unlock(account, p), 'bad_account', JSON.stringify(account));
    assert.ok(p.every((b) => b === 0), 'wiped when refused');
  }
});

test('the keys are worked out from the PRF and the node key: vectors from an independent HKDF and Ed25519', async () => {
  assert.strictEqual(MC.toHex((await nodeIdentity(NODE_SEED)).pubKey), V.node1);
  assert.strictEqual(MC.toHex((await nodeIdentity(NODE2_SEED)).pubKey), V.node2);
  const a = makeStore();
  const h = await unlocked(a);
  assert.strictEqual((await h.ensureKey(V.node1)).pubKey, V.key1);
  assert.strictEqual((await h.ensureKey(V.node2)).pubKey, V.key2);
  assert.strictEqual((await h.ensureKey(V.node3)).pubKey, V.key3, 'counter 1 when counter 0 shares the node\'s hash');
  assert.strictEqual((await h.ensureKey(V.node4)).pubKey, V.key4, 'counter 2 when counters 0 and 1 share it');
  for (const [n, k] of [[V.node3, V.key3], [V.node4, V.key4]]) assert.notStrictEqual(k.slice(0, 2), n.slice(0, 2));
  // Another passkey gives another key for the same node.
  const h2 = await unlocked(a, PRF2());
  assert.strictEqual((await h2.ensureKey(V.node1)).pubKey, V.key1Prf2);
  // The same passkey on another device, or under another MeshView account,
  // gives the same key: nothing in it comes from the store or the account.
  const b = makeStore();
  const other = await b.ks.unlock('acct-other', PRF());
  assert.strictEqual((await other.ensureKey(V.node1)).pubKey, V.key1);
  assert.strictEqual(await sealWith(other, V.node1), await sealWith(h, V.node1), 'the same node keys');
});

test('sixteen counters that all share the node\'s hash give no_identity, and nothing is stored', async () => {
  const node = await nodeIdentity(NODE_SEED);
  for (const sameFor of [1, 15, 16]) {
    let calls = 0;
    const real = webcrypto.subtle;
    const subtle = new Proxy(real, {
      get(t, name) {
        const v = Reflect.get(t, name);
        if (typeof v !== 'function') return v;
        if (name !== 'deriveBits') return v.bind(real);
        // The node's own seed: an identity with the node's own key.
        return async function (alg, key, len) {
          if (alg && alg.name === 'HKDF' && calls++ < sameFor) return NODE_SEED.slice().buffer;
          return real.deriveBits(alg, key, len);
        };
      },
    });
    const a = makeStore({ opts: { crypto: { subtle, getRandomValues: (x) => webcrypto.getRandomValues(x) } } });
    const h = await unlocked(a);
    if (sameFor === 16) {
      await rejectsWith(h.ensureKey(V.node1), 'no_identity', 'sixteen with the node\'s hash');
      assert.strictEqual(calls, 16, 'tried sixteen counters');
      assert.strictEqual(a.store.map.size, 0, 'nothing stored');
      continue;
    }
    const k = await h.ensureKey(V.node1);
    assert.notStrictEqual(k.pubKey.slice(0, 2), V.node1.slice(0, 2), sameFor + ': the hash byte differs');
    assert.strictEqual(calls, sameFor + 1, sameFor + ': the next counter was taken');
  }
});

test('ensureKey makes one record per node and key, in the clear and with nothing secret in it', async () => {
  const a = makeStore();
  const h = await unlocked(a);
  const k1 = await h.ensureKey(V.node1);
  assert.strictEqual(k1.created, true);
  assert.strictEqual(k1.status, 'pending');
  assert.strictEqual(k1.fingerprint, k1.pubKey.slice(0, 4) + ' ' + k1.pubKey.slice(4, 8) + ' ' + k1.pubKey.slice(8, 12),
    'the fingerprint is the 6-byte prefix the access list shows');
  const k2 = await h.ensureKey(V.node1.toUpperCase());
  assert.strictEqual(k2.pubKey, k1.pubKey, 'the same key again');
  assert.strictEqual(k2.created, false);
  const rec = a.store.map.get('node:' + V.node1 + ':' + V.key1);
  assert.deepStrictEqual(Object.keys(rec).sort(), ['checks', 'created', 'id', 'kind', 'last', 'nodePub', 'pubKey', 'status', 'v']);
  assert.deepStrictEqual([rec.kind, rec.v, rec.last, rec.status, rec.checks], ['node', 1, 0, 'pending', {}]);
  assert.strictEqual(a.store.map.size, 1);
  const all = JSON.stringify(Array.from(a.store.map.values()));
  assert.ok(!all.includes(MC.toHex(Uint8Array.from({ length: 32 }, (_, i) => i))), 'no PRF bytes');
  assert.ok(!/"(wrapped|reserve|passkey|salt|iterations|seed|prv)/.test(all), 'no key material of any kind');
  const other = await h.ensureKey(V.node2);
  assert.notStrictEqual(other.pubKey, k1.pubKey, 'another node gets another key');
  const list = await h.listKeys();
  assert.deepStrictEqual(list.map((k) => k.nodePub).sort(), [V.node1, V.node2].sort());
  assert.ok(list.every((k) => k.status === 'pending' && k.created === false));
});

test('hasNodeRecords says, without an unlock, whether this browser keeps a node record of any passkey; idleMs and last are given', async () => {
  const a = makeStore();
  assert.strictEqual(await a.ks.hasNodeRecords(), false, 'a new browser');
  await a.ks.mark();
  a.store.map.set('account:x', { id: 'account:x', kind: 'account', v: 2 });
  a.store.map.set('key:x:' + V.node2, { id: 'key:x:' + V.node2, kind: 'key', v: 1 });
  assert.strictEqual(await a.ks.hasNodeRecords(), false, 'the mark and records from the old layout are not node records');
  const h = await unlocked(a, PRF2());
  const made = await h.ensureKey(V.node1);
  h.lock();
  assert.strictEqual(await a.ks.hasNodeRecords(), true, 'another passkey\'s record counts: it is only a hint');
  assert.strictEqual(made.last, 0, 'a fresh record');
  const h2 = await unlocked(a, PRF2());
  const t = await h2.nextTimestamp(V.node1, 1800000000);
  assert.strictEqual((await h2.listKeys())[0].last, t, 'the summary carries the last timestamp, which is not secret');
  assert.strictEqual(a.ks.idleMs, 600000, 'the default idle time');
  assert.strictEqual(makeStore({ opts: { idleMs: 120000 } }).ks.idleMs, 120000);
});

test('ensureKey refuses a node key that is not 64 hex characters', async () => {
  const h = await unlocked(makeStore());
  for (const bad of ['', 'ab', 'zz'.repeat(32), 'ab'.repeat(33), null]) {
    await rejectsWith(h.ensureKey(bad), 'bad_node_key', JSON.stringify(bad));
  }
});

test('the store holds at most maxKeys records, whichever passkey made them', async () => {
  const a = makeStore({ opts: { maxKeys: 3 } });
  const h = await unlocked(a);
  for (let i = 1; i <= 2; i++) await h.ensureKey(('0' + i).repeat(32));
  await (await unlocked(a, PRF2())).ensureKey('03'.repeat(32));
  await rejectsWith(h.ensureKey('04'.repeat(32)), 'too_many_keys');
  await h.ensureKey('01'.repeat(32)); // an existing one is still returned
  // Records from the old layout, or of another kind, do not count.
  const b = makeStore({ opts: { maxKeys: 1 } });
  b.store.map.set('account:x', { id: 'account:x', kind: 'account', v: 2 });
  b.store.map.set('key:x:' + V.node2, { id: 'key:x:' + V.node2, kind: 'key', v: 1 });
  await (await unlocked(b)).ensureKey(V.node1);
});

test('maxKeys is a hard cap: records made at once, from two tabs, stop at the cap', async () => {
  // A store that answers all() late, as IndexedDB may: without one lock
  // for every record, the tabs would all count before any of them writes.
  const store = memStore();
  const all = store.all;
  store.all = async () => { const r = await all(); await new Promise((res) => setTimeout(res, 5)); return r; };
  const a = makeStore({ store, opts: { maxKeys: 3 } });
  const h = await unlocked(a);
  const h2 = await unlocked(a); // a second tab
  const runs = [];
  for (let i = 1; i <= 6; i++) runs.push((i % 2 ? h : h2).ensureKey(('1' + i).repeat(32)));
  const got = await Promise.allSettled(runs);
  assert.strictEqual(got.filter((r) => r.status === 'fulfilled').length, 3);
  assert.ok(got.filter((r) => r.status === 'rejected').every((r) => r.reason.code === 'too_many_keys'));
  assert.strictEqual(a.store.map.size, 3);
  assert.strictEqual(a.lk.state.overlaps, 0);
});

test('the node keys interoperate with the firmware split: AES-128 = secret[0..16], HMAC = all 32 bytes', async () => {
  const h = await unlocked(makeStore());
  const node = await nodeIdentity(NODE_SEED);
  const mine = await h.ensureKey(MC.toHex(node.pubKey));
  const cipher = await h.nodeCipher(MC.toHex(node.pubKey));
  assert.deepStrictEqual(Object.keys(cipher).sort(), ['encryptThenMac', 'macThenDecrypt', 'pubKey']);
  assert.strictEqual(MC.toHex(cipher.pubKey), mine.pubKey);
  assert.strictEqual(h.heldKeys(), 1, 'the derived keys are held inside the handle');

  // The node's side computes the secret the firmware way, from our public key.
  const nodeSecret = await mc.sharedSecret(node, MC.fromHex(mine.pubKey));
  const plain = MC.utf8('ab|ver');
  const sealedByConsole = await cipher.encryptThenMac(null, plain);
  assert.strictEqual(MC.toHex(sealedByConsole), MC.toHex(await mc.encryptThenMac(nodeSecret, plain)));
  const reply = await mc.encryptThenMac(nodeSecret, MC.utf8('ab|v1.19.0'));
  assert.strictEqual(MC.toHex(await cipher.macThenDecrypt(null, reply)), MC.toHex(MC.zeroPad(MC.utf8('ab|v1.19.0'))));
  // The secret argument MeshRemote passes is ignored: the handle's keys are used.
  assert.strictEqual(MC.toHex(await cipher.encryptThenMac(new Uint8Array(32), plain)), MC.toHex(sealedByConsole));
  // pubKey is a copy: changing it changes nothing inside.
  cipher.pubKey.fill(0);
  assert.strictEqual(MC.toHex((await h.nodeCipher(MC.toHex(node.pubKey))).pubKey), mine.pubKey);
  await rejectsWith(h.nodeCipher('cd'.repeat(32)), 'no_key', 'a node without a record');
});

test('nodeCipher hands out operations, never a key: nothing reachable from it is a CryptoKey', async () => {
  const h = await unlocked(makeStore());
  await h.ensureKey(V.node1);
  const cipher = await h.nodeCipher(V.node1);
  const seen = new Set();
  const found = [];
  (function walk(v, at) {
    if (v === null || (typeof v !== 'object' && typeof v !== 'function') || seen.has(v)) return;
    seen.add(v);
    if (v instanceof CryptoKey) { found.push(at); return; }
    for (const k of Reflect.ownKeys(v)) {
      const d = Object.getOwnPropertyDescriptor(v, k);
      if (d && 'value' in d) walk(d.value, at + '.' + String(k));
    }
  })({ h, cipher }, '');
  assert.deepStrictEqual(found, [], 'no CryptoKey on the handle or the cipher');
});

test('a record that is not well-formed is taken as a fresh one, and ensureKey writes the fresh one', async () => {
  const a = makeStore();
  const h = await unlocked(a);
  await h.ensureKey(V.node1);
  const id = 'node:' + V.node1 + ':' + V.key1;
  const good = structuredClone(a.store.map.get(id));
  for (const [field, value] of [['last', -1], ['last', 1.5], ['last', 0x100000000], ['last', '5'], ['status', 'admin'],
    ['status', 'changed'], ['checks', []], ['checks', null], ['checks', 'x'], ['kind', 'key'], ['v', 2], ['nodePub', V.node2],
    ['pubKey', V.key2], ['id', 'node:x']]) {
    const what = field + ' = ' + JSON.stringify(value);
    a.store.map.set(id, Object.assign({}, good, { last: 900, status: 'enrolled', checks: { tags: [1] } }, { [field]: value }));
    assert.strictEqual(await h.nextTimestamp(V.node1, 100), 100, what + ': last starts again');
    const rec = a.store.map.get(id);
    assert.deepStrictEqual([rec.status, rec.checks, rec.last], ['pending', {}, 100], what + ': saved fresh');
    a.store.map.set(id, Object.assign({}, good, { [field]: value }));
    const k = await h.ensureKey(V.node1);
    assert.strictEqual(k.created, true, what + ': made again');
    assert.deepStrictEqual(a.store.map.get(id), Object.assign({}, good, { created: a.clock.ms }), what + ': the fresh record');
  }
  // A well-formed record is kept as it is.
  a.store.map.set(id, Object.assign({}, good, { last: 900, status: 'enrolled', checks: { tags: [1] } }));
  assert.strictEqual((await h.ensureKey(V.node1)).status, 'enrolled');
  assert.strictEqual(await h.nextTimestamp(V.node1, 100), 901);
  assert.deepStrictEqual(a.store.map.get(id).checks, { tags: [1] });
});

test('another passkey\'s records are its own: listed apart, with their own state', async () => {
  const a = makeStore();
  const h = await unlocked(a);
  const g = await unlocked(a, PRF2());
  await h.ensureKey(V.node1);
  await h.ensureKey(V.node2);
  await g.ensureKey(V.node1);
  assert.strictEqual(a.store.map.size, 3, 'one record per node and key');
  assert.strictEqual(await h.nextTimestamp(V.node1, 1000), 1000);
  assert.strictEqual(await h.nextTimestamp(V.node1, 1000), 1001);
  assert.strictEqual(await g.nextTimestamp(V.node1, 1000), 1000, 'another key, another last');
  await g.setStatus(V.node1, 'enrolled');
  const mine = Object.fromEntries((await h.listKeys()).map((k) => [k.nodePub, k]));
  assert.deepStrictEqual(Object.keys(mine).sort(), [V.node1, V.node2].sort());
  assert.strictEqual(mine[V.node1].pubKey, V.key1);
  assert.strictEqual(mine[V.node1].status, 'pending');
  const theirs = await g.listKeys();
  assert.deepStrictEqual(theirs.map((k) => [k.nodePub, k.pubKey, k.status]), [[V.node1, V.key1Prf2, 'enrolled']]);
});

test('listKeys passes over records from the old layout, other kinds, and records under another id', async () => {
  const a = makeStore();
  const h = await unlocked(a);
  await h.ensureKey(V.node1);
  const rec = a.store.map.get('node:' + V.node1 + ':' + V.key1);
  a.store.map.set('account:' + ACCOUNT, { id: 'account:' + ACCOUNT, kind: 'account', v: 2 });
  a.store.map.set('key:' + ACCOUNT + ':' + V.node2, { id: 'key:' + ACCOUNT + ':' + V.node2, kind: 'key', nodePub: V.node2 });
  a.store.map.set('mark', { id: 'mark', kind: 'mark', words: ['oak', 'reef'], colour: 'red' });
  a.store.map.set('node:stray', Object.assign({}, rec, { id: 'node:stray' }));
  a.store.map.set('node:upper', Object.assign({}, rec, { id: 'node:upper', nodePub: V.node1.toUpperCase() }));
  a.store.map.set('node:short', Object.assign({}, rec, { id: 'node:short', nodePub: 'ab' }));
  const list = await h.listKeys();
  assert.deepStrictEqual(list.map((k) => k.nodePub), [V.node1]);
  // A record of this key that is not well-formed is listed as fresh.
  a.store.map.set(rec.id, Object.assign({}, rec, { status: 'admin' }));
  assert.deepStrictEqual((await h.listKeys()).map((k) => k.status), ['pending']);
});

// --- the state ---

test('nextTimestamp is max(now, last + 1), saved before it returns, and survives a new store', async () => {
  const a = makeStore();
  const h = await unlocked(a);
  const n = V.node1;
  await h.ensureKey(n);
  assert.strictEqual(await h.nextTimestamp(n, 1000), 1000);
  assert.strictEqual(await h.nextTimestamp(n, 1000), 1001, 'same second: last + 1');
  assert.strictEqual(await h.nextTimestamp(n, 5000), 5000, 'the clock moved on');
  assert.strictEqual(await h.nextTimestamp(n, 10), 5001, 'a clock set back cannot repeat a timestamp');
  const b = makeStore({ store: a.store });
  const h2 = await unlocked(b);
  assert.strictEqual(await h2.nextTimestamp(n, 0), 5002, 'read back from the store');
  await rejectsWith(h2.nextTimestamp(n, 0x100000000), 'clock_range', 'past u32');
  for (const bad of [NaN, Infinity, -1, 1.5, '1000', null]) {
    await rejectsWith(h2.nextTimestamp(n, bad), 'bad_clock', String(bad));
  }
  assert.strictEqual(await h2.nextTimestamp(n, 0), 5003, 'the refusals saved nothing');
  a.store.map.get('node:' + n + ':' + V.key1).last = 0xFFFFFFFF;
  await rejectsWith(h2.nextTimestamp(n, 0), 'clock_range', 'last at the top of u32');
  await rejectsWith(h2.nextTimestamp('cd'.repeat(32), 0), 'no_key', 'a node without a record');
  // The page's own clock is checked the same way.
  const c = makeStore({ store: a.store });
  const h3 = await unlocked(c);
  c.clock.ms = NaN;
  await rejectsWith(h3.nextTimestamp(n), 'bad_clock', 'a NaN Date.now');
});

test('concurrent nextTimestamp calls never repeat a value and never overlap in the lock', async () => {
  const a = makeStore();
  const h = await unlocked(a);
  await h.ensureKey(V.node1);
  const h2 = await unlocked(a); // a second tab of the same browser
  const runs = [];
  for (let i = 0; i < 20; i++) runs.push((i % 2 ? h : h2).nextTimestamp(V.node1, 2000));
  const got = (await Promise.all(runs)).sort((x, y) => x - y);
  assert.deepStrictEqual(got, Array.from({ length: 20 }, (_, i) => 2000 + i));
  assert.strictEqual(a.lk.state.overlaps, 0);
  assert.ok(a.lk.state.calls >= 20);
});

test('the status takes only known values and is kept with the record', async () => {
  const a = makeStore();
  const h = await unlocked(a);
  await h.ensureKey(V.node1);
  await h.setStatus(V.node1, 'enrolled');
  assert.strictEqual((await h.listKeys())[0].status, 'enrolled');
  assert.strictEqual((await h.ensureKey(V.node1)).status, 'enrolled');
  await h.setStatus(V.node1, 'removal_requested');
  assert.strictEqual(a.store.map.get('node:' + V.node1 + ':' + V.key1).status, 'removal_requested');
  for (const bad of ['admin', 'changed', '', null]) await rejectsWith(h.setStatus(V.node1, bad), 'bad_status', String(bad));
  await rejectsWith(h.setStatus('cd'.repeat(32), 'enrolled'), 'no_key');
});

test('updateState keeps other fields, refuses a state over 64 KiB, cannot set last or status, and saves JSON', async () => {
  const a = makeStore();
  const h = await unlocked(a);
  const n = V.node1;
  await h.ensureKey(n);
  await h.nextTimestamp(n, 7000);
  const s = await h.updateState(n, (checks) => Object.assign({}, checks, { tags: ['01020304'] }));
  assert.deepStrictEqual(s, { v: 1, last: 7000, status: 'pending', checks: { tags: ['01020304'] } });
  await rejectsWith(h.updateState(n, () => ({ big: 'x'.repeat(70000) })), 'state_too_large');
  assert.deepStrictEqual((await h.updateState(n, (c) => c)).checks, { tags: ['01020304'] }, 'unchanged after the refusal');
  await h.updateState(n, () => ({ last: 1, status: 'enrolled' }));
  assert.strictEqual(await h.nextTimestamp(n, 0), 7001, 'checks cannot move last');
  assert.strictEqual((await h.listKeys())[0].status, 'pending', 'checks cannot move the status');
  // The checks are a plain object, returned at once: not a promise, an array,
  // null or a string.
  for (const [what, fn] of [['a promise', async (c) => c], ['a thenable', () => ({ then() {} })],
    ['an array', () => []], ['null', () => null], ['a string', () => 'x'], ['nothing', () => undefined]]) {
    await rejectsWith(h.updateState(n, fn), 'bad_state', what);
  }
  assert.deepStrictEqual((await h.updateState(n, (c) => c)).checks, { last: 1, status: 'enrolled' }, 'unchanged after the refusals');
  // What is saved and returned is what JSON keeps; the caller's copy is its own.
  const kept = { tags: [5], gone: undefined, fn() {} };
  const back = await h.updateState(n, () => kept);
  assert.deepStrictEqual(back.checks, { tags: [5] });
  assert.deepStrictEqual(a.store.map.get('node:' + n + ':' + V.key1).checks, { tags: [5] });
  let given = null;
  await h.updateState(n, (c) => { given = c; c.tags.push(6); return { tags: [7] }; });
  assert.deepStrictEqual(given.tags, [5, 6], 'fn got a copy');
  assert.deepStrictEqual(a.store.map.get('node:' + n + ':' + V.key1).checks, { tags: [7] });
});

// --- key material ---

test('the PRF is held as a non-extractable HKDF key; the X25519 key is imported non-extractable; nothing is wrapped or exported', async () => {
  const calls = [];
  const bits = [];
  const real = webcrypto.subtle;
  const subtle = new Proxy(real, {
    get(t, name) {
      const v = Reflect.get(t, name);
      if (typeof v !== 'function') return v;
      return async function (...args) {
        calls.push([name, args]);
        const out = await v.apply(real, args);
        if (name === 'deriveBits') bits.push(out);
        return out;
      };
    },
  });
  const a = makeStore({ opts: { crypto: { subtle, getRandomValues: (x) => webcrypto.getRandomValues(x) } } });
  const h = await unlocked(a);
  await h.ensureKey(V.node1);
  await h.nodeCipher(V.node1);
  await h.listKeys();
  const hkdf = calls.filter(([name, a2]) => name === 'importKey' && a2[2] === 'HKDF');
  assert.strictEqual(hkdf.length, 1, 'the PRF imported once, on unlock');
  assert.strictEqual(hkdf[0][1][3], false, 'non-extractable');
  assert.deepStrictEqual(hkdf[0][1][4], ['deriveBits'], 'for deriveBits only');
  assert.ok(hkdf[0][1][1].every((x) => x === 0), 'the key store\'s own copy of the PRF is wiped too');
  const derived = calls.filter(([name]) => name === 'deriveBits');
  assert.ok(derived.length >= 1 && derived.every(([, a2]) => a2[0].name === 'HKDF' && a2[2] === 256), 'only HKDF seeds, never the raw X25519 secret');
  assert.ok(bits.every((b) => new Uint8Array(b).every((x) => x === 0)), 'every seed is wiped once used');
  const x25519 = (alg) => alg === 'X25519' || (alg && alg.name === 'X25519');
  const privs = calls.filter(([name, a2]) => name === 'importKey' && a2[0] === 'pkcs8' && x25519(a2[2]));
  assert.strictEqual(privs.length, 1, 'one private X25519 import, for the node used');
  assert.strictEqual(privs[0][1][3], false, 'non-extractable');
  assert.deepStrictEqual(privs[0][1][4], ['deriveKey']);
  assert.ok(new Uint8Array(privs[0][1][1]).every((x) => x === 0), 'the pkcs8 bytes are wiped');
  const nodeDerives = calls.filter(([name, a2]) => name === 'deriveKey' && a2[0] && a2[0].name === 'X25519');
  assert.strictEqual(nodeDerives.length, 2, 'AES and HMAC');
  assert.ok(nodeDerives.every(([, a2]) => a2[3] === false), 'derived keys non-extractable');
  for (const gone of ['wrapKey', 'unwrapKey', 'generateKey', 'encrypt', 'decrypt']) {
    assert.ok(!calls.some(([name]) => name === gone), 'no ' + gone);
  }
  // mesh-crypto reads an Ed25519 public key through a JWK export while an
  // identity is made (identityFromSeed); nothing else is ever exported.
  const exports = calls.filter(([name]) => name === 'exportKey');
  assert.ok(exports.every(([, a2]) => a2[0] === 'jwk' && a2[1].algorithm.name === 'Ed25519'), 'only the Ed25519 public half');
});

// --- locking ---

test('lock, lockAll and the idle timer drop the keys, and a cipher handed out stops working', async () => {
  const a = makeStore({ opts: { idleMs: 600000 } });
  const h = await unlocked(a);
  const n = V.node1;
  await h.ensureKey(n);
  const cipher = await h.nodeCipher(n);
  assert.strictEqual(a.timers.count(), 1, 'one idle timer');
  assert.strictEqual(a.timers.lastMs(), 600000);
  assert.strictEqual(h.heldKeys(), 1, 'one node key held while unlocked');
  h.lock();
  assert.strictEqual(h.isLocked(), true);
  assert.strictEqual(h.heldKeys(), 0, 'the lock drops the held keys');
  assert.strictEqual(a.timers.count(), 0, 'the timer goes with the lock');
  await rejectsWith(cipher.encryptThenMac(null, MC.utf8('x')), 'locked', 'a cipher from before the lock');
  await rejectsWith(cipher.macThenDecrypt(null, new Uint8Array(18)), 'locked', 'opening after the lock');
  await rejectsWith(h.nodeCipher(n), 'locked');
  await rejectsWith(h.nextTimestamp(n, 1), 'locked');
  await rejectsWith(h.ensureKey(n), 'locked');
  await rejectsWith(h.listKeys(), 'locked');
  await rejectsWith(h.setStatus(n, 'enrolled'), 'locked');
  await rejectsWith(h.updateState(n, (c) => c), 'locked');

  const h2 = await unlocked(a);
  const h3 = await unlocked(a);
  const c3 = await h3.nodeCipher(n);
  a.ks.lockAll();
  assert.ok(h2.isLocked() && h3.isLocked(), 'lockAll locks every handle');
  await rejectsWith(c3.encryptThenMac(null, MC.utf8('x')), 'locked', 'a cipher from before lockAll');

  const h4 = await unlocked(a);
  await h4.nodeCipher(n);
  a.timers.fireAll();
  assert.strictEqual(h4.isLocked(), true, 'idle for adminIdleMinutes');
  assert.strictEqual(h4.heldKeys(), 0, 'idle drops the held keys');
});

test('the idle time is the console\'s adminIdleMinutes when given, ten minutes without it', async () => {
  for (const [opts, want] of [[{}, 600000], [{ idleMs: null }, 600000], [{ idleMs: 180000 }, 180000], [{ idleMs: 3600000 }, 3600000]]) {
    const a = makeStore({ opts });
    const h = await unlocked(a);
    await h.ensureKey(V.node1);
    await h.nodeCipher(V.node1);
    assert.strictEqual(a.timers.lastMs(), want, JSON.stringify(opts));
    a.clock.ms += want - 1;
    await h.nodeCipher(V.node1);
    assert.strictEqual(h.isLocked(), false, 'not before ' + want);
    a.clock.ms += want;
    await rejectsWith(h.nodeCipher(V.node1), 'locked', 'idle past ' + want + ' by the wall clock');
  }
});

test('a call in flight when the page is hidden fails locked and leaves no key behind', async () => {
  const node = await nodeIdentity(NODE_SEED);
  const n = MC.toHex(node.pubKey);
  // Each call runs once per await inside it: lockAll fires right after that
  // await returns, and the call must then reject locked with nothing held.
  const steps = ['get', 'put', 'all', 'importKey', 'deriveBits', 'exportKey', 'deriveKey', 'encrypt', 'decrypt', 'sign', 'digest'];
  const ops = ['cipher', 'seal', 'open', 'timestamp', 'list', 'ensure', 'status', 'update'];
  for (const op of ops) {
    let hit = 0;
    for (const step of steps) {
      let arm = null;
      const fire = (name) => { if (arm && arm.step === name) { const f = arm.fn; arm = null; f(); } };
      const real = webcrypto.subtle;
      const subtle = new Proxy(real, {
        get(t, name) {
          const v = Reflect.get(t, name);
          if (typeof v !== 'function') return v;
          return async function (...args) { const out = await v.apply(real, args); fire(name); return out; };
        },
      });
      const base = memStore();
      const store = {
        map: base.map,
        async get(id) { const r = await base.get(id); fire('get'); return r; },
        async put(rec) { await base.put(rec); fire('put'); },
        async del(id) { return base.del(id); },
        async all() { const r = await base.all(); fire('all'); return r; },
      };
      const { ks } = makeStore({ store, opts: { crypto: { subtle, getRandomValues: (x) => webcrypto.getRandomValues(x) } } });
      const h0 = await ks.unlock(ACCOUNT, PRF());
      const mine = op === 'ensure' ? null : await h0.ensureKey(n);
      const h = await ks.unlock(ACCOUNT, PRF());
      const cipher = (op === 'seal' || op === 'open') ? await h.nodeCipher(n) : null;
      const reply = op === 'open'
        ? await mc.encryptThenMac(await mc.sharedSecret(node, MC.fromHex(mine.pubKey)), MC.utf8('ab|v1'))
        : null;
      arm = { step, fn: () => ks.lockAll() };
      const p = {
        cipher: () => h.nodeCipher(n),
        seal: () => cipher.encryptThenMac(null, MC.utf8('x')),
        open: () => cipher.macThenDecrypt(null, reply),
        timestamp: () => h.nextTimestamp(n, 5),
        list: () => h.listKeys(),
        ensure: () => h.ensureKey(n),
        status: () => h.setStatus(n, 'enrolled'),
        update: () => h.updateState(n, (c) => c),
      }[op]();
      let err = null;
      try { await p; } catch (e) { err = e; }
      if (arm === null) {
        hit++;
        assert.ok(err && err.code === 'locked', op + ' at ' + step + ': want locked, got ' + (err ? err.code + ' ' + err.message : 'a result'));
        assert.strictEqual(h.isLocked(), true, op + ' at ' + step);
        assert.strictEqual(h.heldKeys(), 0, op + ' at ' + step + ': no key held after the lock');
      } else {
        assert.strictEqual(err, null, op + ' without ' + step + ': ' + (err && err.message));
      }
    }
    assert.ok(hit >= 2, op + ': the call should pass at least two of the steps, passed ' + hit);
  }
});

test('an unlock in flight when the page is hidden gives locked, not a live handle', async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const real = webcrypto.subtle;
  let armed = false;
  const subtle = new Proxy(real, {
    get(t, name) {
      const v = Reflect.get(t, name);
      if (typeof v !== 'function') return v;
      return async function (...args) {
        if (armed && name === 'importKey' && args[2] === 'HKDF') { armed = false; await gate; }
        return v.apply(real, args);
      };
    },
  });
  const a = makeStore({ opts: { crypto: { subtle, getRandomValues: (x) => webcrypto.getRandomValues(x) } } });
  armed = true;
  const prf = PRF();
  const p = a.ks.unlock(ACCOUNT, prf);
  await new Promise((r) => setImmediate(r));
  a.ks.lockAll(); // pagehide while the PRF is imported
  release();
  await rejectsWith(p, 'locked', 'unlock');
  assert.ok(prf.every((b) => b === 0), 'the bytes are wiped all the same');
  assert.strictEqual(a.timers.count(), 0, 'no idle timer for a handle never given');
  const h = await unlocked(a);
  assert.strictEqual(h.isLocked(), false, 'a later unlock works');
});

test('idle runs on the wall clock: a clock jump locks without the timer, and only commands extend it', async () => {
  const a = makeStore({ opts: { idleMs: 600000 } });
  const h = await unlocked(a);
  const n = V.node1;
  await h.ensureKey(n);
  const cipher = await h.nodeCipher(n);

  // Reads and bookkeeping do not count as use.
  a.clock.ms += 400000;
  await h.listKeys();
  await h.ensureKey(n);
  await h.setStatus(n, 'enrolled');
  await h.updateState(n, (c) => c);
  await cipher.macThenDecrypt(null, new Uint8Array(18));
  a.clock.ms += 200000; // 600 s since the last command
  assert.strictEqual(h.isLocked(), true, 'reads did not keep it open');
  assert.strictEqual(h.heldKeys(), 0);
  assert.strictEqual(a.timers.count(), 0, 'locked without the timer firing');

  // Sealing for a node and taking a timestamp are commands.
  const h2 = await unlocked(a);
  const c2 = await h2.nodeCipher(n);
  a.clock.ms += 500000;
  await c2.encryptThenMac(null, MC.utf8('x'));
  a.clock.ms += 500000;
  assert.strictEqual(h2.isLocked(), false, 'sealing restarted the idle time');
  await h2.nextTimestamp(n, 1);
  a.clock.ms += 599999;
  assert.strictEqual(h2.isLocked(), false, 'a timestamp restarted it too');
  a.clock.ms += 1;
  await rejectsWith(c2.encryptThenMac(null, MC.utf8('x')), 'locked', 'a command after the idle time');
  assert.strictEqual(h2.heldKeys(), 0);
});

test('touch is a command: it restarts the idle time, and throws locked once the handle is locked', async () => {
  const a = makeStore({ opts: { idleMs: 600000 } });
  const h = await unlocked(a);
  a.clock.ms += 599999;
  h.touch();
  a.clock.ms += 599999;
  assert.strictEqual(h.isLocked(), false, 'touched just in time');
  a.clock.ms += 1;
  assert.throws(() => h.touch(), (e) => e.code === 'locked', 'too late: the idle time ran out first');
  assert.strictEqual(h.heldKeys(), 0);
  const h2 = await unlocked(a);
  h2.lock();
  assert.throws(() => h2.touch(), (e) => e.code === 'locked');
});

test('the idle time defaults to 10 minutes', async () => {
  const a = makeStore();
  await unlocked(a);
  assert.strictEqual(a.timers.lastMs(), 10 * 60 * 1000);
});

// --- the mark ---

test("the console's mark is picked once and kept", async () => {
  assert.strictEqual(KS.MARK_WORDS.length, 64);
  assert.strictEqual(new Set(KS.MARK_WORDS).size, 64);
  assert.strictEqual(KS.MARK_COLOURS.length, 8);
  assert.strictEqual(new Set(KS.MARK_COLOURS).size, 8);
  const a = makeStore();
  const m1 = await a.ks.mark();
  assert.strictEqual(m1.words.length, 2);
  assert.ok(m1.words.every((w) => KS.MARK_WORDS.includes(w)));
  assert.ok(KS.MARK_COLOURS.includes(m1.colour));
  assert.deepStrictEqual(await a.ks.mark(), m1);
  const b = makeStore({ store: a.store });
  assert.deepStrictEqual(await b.ks.mark(), m1, 'the same after a reload');
  const both = await Promise.all([makeStore().ks, makeStore().ks].map((k) => k.mark()));
  assert.ok(both.every((m) => m.words.length === 2));
});

// --- the browser adapters ---

// A small IndexedDB: open, one object store, transactions that complete on
// the next turn. Enough to see what the adapter asks for.
function fakeIdb(failOpens) {
  const data = new Map();
  const log = { opens: 0, closed: 0, tx: [] };
  let upgraded = false;
  function db() {
    const d = {
      close() { log.closed++; },
      transaction(name, mode, options) {
        log.tx.push([mode, options ? options.durability : undefined]);
        const tx = {};
        const later = (fn) => setImmediate(() => { fn(); if (tx.oncomplete) tx.oncomplete(); });
        tx.objectStore = () => ({
          get(id) { const r = {}; later(() => { r.result = data.has(id) ? structuredClone(data.get(id)) : undefined; }); return r; },
          put(rec) { const r = {}; later(() => { data.set(rec.id, structuredClone(rec)); r.result = rec.id; }); return r; },
          delete(id) { const r = {}; later(() => { data.delete(id); }); return r; },
          getAll() { const r = {}; later(() => { r.result = Array.from(data.values(), (v) => structuredClone(v)); }); return r; },
        });
        return tx;
      },
      createObjectStore() {},
    };
    return d;
  }
  return {
    log, data,
    open(name, version) {
      log.opens++;
      const req = {};
      setImmediate(() => {
        if (failOpens > 0) { failOpens--; req.error = new Error('open failed'); req.onerror(); return; }
        req.result = db();
        log.last = req.result;
        if (!upgraded) { upgraded = true; req.onupgradeneeded(); }
        req.onsuccess();
      });
      return req;
    },
  };
}

test('the IndexedDB store tries a failed open again, closes on versionchange, and writes strictly', async () => {
  const idb = fakeIdb(1);
  const st = KS.indexedDbStore(idb);
  await assert.rejects(st.get('x'), /open failed/);
  assert.strictEqual(await st.get('x'), undefined, 'the next call opens again');
  assert.strictEqual(idb.log.opens, 2);
  await st.put({ id: 'a', v: 1 });
  assert.deepStrictEqual(await st.get('a'), { id: 'a', v: 1 });
  assert.deepStrictEqual((await st.all()).map((r) => r.id), ['a']);
  await st.del('a');
  assert.strictEqual(await st.get('a'), undefined);
  assert.strictEqual(idb.log.opens, 2, 'one connection while it is open');
  const writes = idb.log.tx.filter(([mode]) => mode === 'readwrite');
  assert.ok(writes.length === 2 && writes.every(([, d]) => d === 'strict'), 'writes ask for strict durability');
  assert.ok(idb.log.tx.filter(([mode]) => mode === 'readonly').every(([, d]) => d === undefined));
  // Another tab upgrades the database: this connection closes and the next
  // call opens a new one.
  idb.log.last.onversionchange();
  assert.strictEqual(idb.log.closed, 1);
  await st.get('a');
  assert.strictEqual(idb.log.opens, 3);
});

test('webLock asks navigator.locks for an exclusive lock by name', async () => {
  const seen = [];
  const locks = { request(name, opts, fn) { seen.push([name, opts]); return Promise.resolve(fn()); } };
  const lock = KS.webLock(locks);
  assert.strictEqual(await lock('mv-key:x', async () => 42), 42);
  assert.deepStrictEqual(seen, [['mv-key:x', { mode: 'exclusive' }]]);
});

test('requestPersist asks for persistent storage once, and reports false without the API', async () => {
  let asked = 0;
  assert.strictEqual(await KS.requestPersist({ persisted: async () => false, persist: async () => { asked++; return true; } }), true);
  assert.strictEqual(asked, 1);
  assert.strictEqual(await KS.requestPersist({ persisted: async () => true, persist: async () => { asked++; return true; } }), true);
  assert.strictEqual(asked, 1, 'already persistent: not asked again');
  assert.strictEqual(await KS.requestPersist(undefined), false);
  assert.strictEqual(await KS.requestPersist({ persisted: async () => { throw new Error('x'); } }), false);
});

// --- the console page ---

test('the console starts only on its configured origin, exactly', () => {
  const o = 'http://127.0.0.1:18092';
  assert.strictEqual(CON.originAllowed(o, o), true);
  for (const [actual, configured] of [
    ['http://localhost:18092', o], ['http://127.0.0.1:18091', o], [o, ''], [o, '__CONSOLE_ORIGIN__'],
    [o, o + '/'], ['https://127.0.0.1:18092', o], [o, null], [o, undefined], ['null', 'null'],
  ]) {
    assert.strictEqual(CON.originAllowed(actual, configured), false, actual + ' vs ' + configured);
  }
});

function fakeWin(hash, search) {
  const calls = [];
  const win = {
    location: { hash: hash, pathname: '/', search: search || '' },
    history: { replaceState(state, title, url) { calls.push(url); win.location.hash = ''; } },
  };
  return { win, calls };
}

test('takeHandover takes a hand-over token and strips any fragment from the address', () => {
  const tok = 'eyJ2IjoxfQ.A-b_9';
  const none = { token: '', node: '' };
  let f = fakeWin('#handover=' + tok, '?x=1');
  assert.deepStrictEqual(CON.takeHandover(f.win), { token: tok, node: '' });
  assert.deepStrictEqual(f.calls, ['/?x=1'], 'the query stays, the fragment goes');
  const node = 'Ab'.repeat(32);
  for (const h of ['#handover=', '#handover=a b', '#handover=a<b', '#handover=' + 'a'.repeat(601), '#other=abc',
    '#handover=abc&x=1', '#x#handover=abc', '#handover=abc&node=' + 'a'.repeat(63), '#handover=abc&node=' + 'a'.repeat(65),
    '#handover=abc&node=' + 'g'.repeat(64), '#handover=abc&node=' + node + '&x=1', '#node=' + node,
    '#handover=abc&node=' + node + '&node=' + node, '#handover=abc&cmd=reboot']) {
    f = fakeWin(h);
    assert.deepStrictEqual(CON.takeHandover(f.win), none, h);
    assert.deepStrictEqual(f.calls, ['/'], h + ': still stripped');
  }
  f = fakeWin('#handover=' + tok + '&node=' + node);
  assert.deepStrictEqual(CON.takeHandover(f.win), { token: tok, node: node.toLowerCase() }, 'a node, lower-cased');
  assert.deepStrictEqual(f.calls, ['/'], 'stripped with its node');
  f = fakeWin('#handover=' + 'a'.repeat(600));
  assert.deepStrictEqual(CON.takeHandover(f.win), { token: 'a'.repeat(600), node: '' }, '600 characters is the longest');
  f = fakeWin('');
  assert.deepStrictEqual(CON.takeHandover(f.win), none);
  assert.deepStrictEqual(f.calls, [], 'no fragment, no history entry touched');
  f = fakeWin('#handover=' + tok);
  f.win.history.replaceState = () => { throw new Error('SecurityError'); };
  assert.deepStrictEqual(CON.takeHandover(f.win), { token: tok, node: '' }, 'a failed replaceState does not lose the token');
});

function fetchWin(status, body) {
  const seen = [];
  return {
    seen,
    fetch: async (url, opts) => {
      seen.push({ url, opts });
      return { status, headers: new Map(), json: async () => { if (body === undefined) throw new SyntaxError('not JSON'); return body; } };
    },
  };
}

test('signIn exchanges a token by a same-origin JSON POST, or asks /me without one', async () => {
  const body = { companion: '0a1b2c3d', account: '0123456789abcdef0123456789abcdef', expiresAt: 1800000000000, adminIdleMinutes: 3, removeWaitSeconds: 9,
    accountPerHour: 60, meshViewOrigin: 'https://meshview.dk' };
  const me = { companion: '0a1b2c3d', account: '0123456789abcdef0123456789abcdef', expiresAt: 1800000000000, idleMs: 180000, removeWaitMs: 9000,
    sendEveryMs: 60000, meshViewOrigin: 'https://meshview.dk' };
  let w = fetchWin(200, body);
  assert.deepStrictEqual(await CON.signIn(w, 'tok.en'), { me });
  assert.strictEqual(w.seen.length, 1);
  assert.strictEqual(w.seen[0].url, '/api/console/session');
  const o = w.seen[0].opts;
  assert.strictEqual(o.method, 'POST');
  assert.strictEqual(o.credentials, 'same-origin');
  assert.strictEqual(o.cache, 'no-store');
  assert.strictEqual(o.headers['Content-Type'], 'application/json');
  assert.deepStrictEqual(JSON.parse(o.body), { token: 'tok.en' });

  w = fetchWin(200, Object.assign({ extra: 'x' }, body));
  assert.deepStrictEqual(await CON.signIn(w, ''), { me }, 'only the known fields are kept');
  assert.strictEqual(w.seen[0].url, '/api/console/me');
  assert.strictEqual(w.seen[0].opts.method, 'GET');
  assert.strictEqual(w.seen[0].opts.body, undefined);
});

// The console's times (gateway.adminIdleMinutes 1–60, removeWaitSeconds
// 5–60) as ms; anything else is null, so the module's default holds.
test('signIn takes the console\'s two times within their bounds, else null for the default', async () => {
  const base = { companion: '0a1b2c3d', account: '0123456789abcdef0123456789abcdef', expiresAt: 1 };
  for (const [idle, wait, idleMs, waitMs] of [
    [1, 5, 60000, 5000], [60, 60, 3600000, 60000], [10, 6, 600000, 6000], [37, 23, 2220000, 23000],
    [0, 4, null, null], [61, 61, null, null], [-1, -6, null, null], [1.5, 5.5, null, null],
    ['3', '9', null, null], [null, null, null, null], [undefined, undefined, null, null], [true, true, null, null],
  ]) {
    const r = await CON.signIn(fetchWin(200, Object.assign({ adminIdleMinutes: idle, removeWaitSeconds: wait }, base)), '');
    assert.ok(r.me, 'still signed in: ' + idle + ', ' + wait);
    assert.deepStrictEqual([r.me.idleMs, r.me.removeWaitMs], [idleMs, waitMs], idle + ' min, ' + wait + ' s');
  }
});

// The account's send limit (gateway.accountPerHour 1–600) as the
// interval of one send in ms; anything else is null.
test('signIn takes the account\'s send limit within its bounds as an interval, else null', async () => {
  const base = { companion: '0a1b2c3d', account: '0123456789abcdef0123456789abcdef', expiresAt: 1 };
  for (const [per, every] of [[60, 60000], [1, 3600000], [600, 6000], [7, 514286], [120, 30000],
    [0, null], [601, null], [-60, null], [1.5, null], ['60', null], [null, null], [undefined, null], [true, null]]) {
    const r = await CON.signIn(fetchWin(200, Object.assign({ accountPerHour: per }, base)), '');
    assert.ok(r.me, 'still signed in: ' + per);
    assert.strictEqual(r.me.sendEveryMs, every, String(per));
  }
});

// MeshView's origin, for the node overview's link: a string as
// given (the link checks it), else ''.
test('signIn takes MeshView\'s origin when it is a string, else \'\'', async () => {
  const base = { companion: '0a1b2c3d', account: '0123456789abcdef0123456789abcdef', expiresAt: 1 };
  for (const [v, want] of [['https://meshview.dk', 'https://meshview.dk'], ['', ''], [7, ''], [null, ''], [undefined, ''], [{}, '']]) {
    const r = await CON.signIn(fetchWin(200, Object.assign({ meshViewOrigin: v }, base)), '');
    assert.strictEqual(r.me.meshViewOrigin, want, String(v));
  }
});

test('signIn refuses an answer that is not a signed-in console, and passes the error on', async () => {
  const a = '0123456789abcdef0123456789abcdef';
  for (const [status, body] of [
    [200, { companion: '0A1B2C3D', account: a, expiresAt: 1 }], [200, { companion: '0a1b2c3', account: a, expiresAt: 1 }],
    [200, { companion: '0a1b2c3d0', account: a, expiresAt: 1 }], [200, { companion: '0a1b2c3d', account: a, expiresAt: '1' }],
    [200, { companion: '0a1b2c3d', account: a }], [200, null], [200, undefined], [201, { companion: '0a1b2c3d', account: a, expiresAt: 1 }],
    [200, { companion: '0a1b2c3d', expiresAt: 1 }], [200, { companion: '0a1b2c3d', account: a.toUpperCase(), expiresAt: 1 }],
    [200, { companion: '0a1b2c3d', account: a.slice(1), expiresAt: 1 }], [200, { companion: '0a1b2c3d', account: a + '0', expiresAt: 1 }],
    [200, { companion: '0a1b2c3d', account: 7, expiresAt: 1 }],
  ]) {
    const r = await CON.signIn(fetchWin(status, body), 'tok');
    assert.ok(!r.me, JSON.stringify(body));
    assert.deepStrictEqual(r, { status, error: '' }, JSON.stringify(body));
  }
  assert.deepStrictEqual(await CON.signIn(fetchWin(401, { error: 'the sign-in link is used' }), 'tok'),
    { status: 401, error: 'the sign-in link is used' });
  assert.deepStrictEqual(await CON.signIn(fetchWin(403, { error: 7 }), 'tok'), { status: 403, error: '' });
});

// A console page with every module faked: what start() makes, in order.
function startWin(meBody, log) {
  const made = { keys: [], enrol: [], check: [], passkey: [], reader: [], overview: [] };
  const w = {
    document: { querySelector: () => ({ getAttribute: () => 'https://console.example:8443' }), getElementById: () => null },
    location: { hash: '', origin: 'https://console.example:8443', protocol: 'https:', host: 'console.example:8443', pathname: '/', search: '' },
    history: { replaceState() {} },
    crypto: { subtle: {} }, indexedDB: {}, navigator: { locks: {}, storage: {}, credentials: 'the credentials' },
    PublicKeyCredential: 'the PublicKeyCredential', isSecureContext: true,
    setTimeout, clearTimeout, setInterval, clearInterval, WebSocket: function () {}, addEventListener() {},
    MeshCrypto: { selfTest: async () => true },
    MVKeyStore: {
      create(deps) { log.push('key store'); made.keys.push(deps); return { mark: async () => ({ words: ['oak', 'tide'], colour: 'blue' }), lockAll() {} }; },
      indexedDbStore: () => 'store', webLock: () => 'lock', requestPersist: async () => true,
    },
    MVPasskey: { create(deps) { made.passkey.push(deps); return 'the passkey'; } },
    fetch: async (url) => {
      log.push(url);
      return { status: meBody ? 200 : 401, headers: new Map(), json: async () => meBody || { error: 'not signed in to the admin console' } };
    },
    MeshSession: {}, MeshRemote: {},
    MVSession: { create() {}, webTryLock: () => 'try-lock', REMOVE_WAIT_MS: 6000 },
    MVCheck: { mount(win, deps) { made.check.push(deps); return 'the screen'; } },
    MVEnrol: { reportText() {}, mount(win, deps) { made.enrol.push(deps); return { hide() {} }; } },
    MVData: { createReader(deps) { made.reader.push(deps); return 'the reader'; } },
    MVOverview: { mount(win, deps) { made.overview.push(deps); return 'the overview'; } },
  };
  return { w, made };
}

test('start signs in before it makes the key store, which gets the console\'s idle time; the check gets its wait', async () => {
  const body = { companion: '0a1b2c3d', account: '0123456789abcdef0123456789abcdef', expiresAt: 1800000000000, adminIdleMinutes: 3, removeWaitSeconds: 9 };
  const log = [];
  const { w, made } = startWin(body, log);
  const con = await CON.start(w);
  assert.deepStrictEqual(log, ['/api/console/me', 'key store'], 'the times are known before the key store is made');
  assert.strictEqual(made.keys[0].idleMs, 180000);
  assert.strictEqual(con.me.idleMs, 180000);
  assert.strictEqual(made.enrol[0].makeCheck(() => {}, () => {}, () => {}), 'the screen');
  assert.strictEqual(made.check[0].session.removeWaitMs, 9000);
  // The screen gets the admin passkey, made on this window's WebAuthn.
  assert.strictEqual(made.enrol[0].passkey, 'the passkey');
  assert.strictEqual(con.passkey, 'the passkey');
  // The key screen's reads may carry a time limit (the locked screen's
  // read of the account's reports).
  w.AbortController = AbortController;
  const signals = [];
  w.fetch = async (url, o) => { signals.push(o && o.signal ? 'signal' : 'none'); return { status: 200, headers: new Map(), json: async () => ({}) }; };
  await made.enrol[0].api('GET', '/x', undefined, 8000);
  await made.enrol[0].api('GET', '/x');
  assert.deepStrictEqual(signals, ['signal', 'none']);
  const pd = made.passkey[0];
  assert.deepStrictEqual([pd.credentials, pd.PublicKeyCredential, pd.location, pd.isSecureContext, pd.crypto, pd.meshCrypto],
    ['the credentials', 'the PublicKeyCredential', w.location, true, w.crypto, w.MeshCrypto]);

  const log2 = [];
  const out = startWin(null, log2);
  const con2 = await CON.start(out.w);
  assert.deepStrictEqual(log2, ['/api/console/me', 'key store']);
  assert.strictEqual(con2.me, null);
  assert.strictEqual(out.made.keys[0].idleMs, null, 'signed out: the key store\'s own default');
  assert.strictEqual(out.made.enrol.length, 0);

  // Without the passkey module the console does not start.
  const st = {};
  const bare = startWin(body, []);
  bare.w.MVPasskey = undefined;
  bare.w.document.getElementById = (id) => (id === 'console-status' ? { setAttribute(k, v) { st[k] = v; }, set textContent(t) { st.text = t; } } : null);
  assert.strictEqual(await CON.start(bare.w), null);
  assert.strictEqual(st.text, 'This browser cannot keep admin keys safely.');
});

test('the account line: in full, and the short words for a phone, the check in both; none signed out', () => {
  assert.deepStrictEqual(CON.accountTexts({ companion: '4f5c7082' }), [
    'Signed in as the account of companion 4f5c7082. Check that this is your companion.',
    'Companion 4f5c7082: check it is yours.']);
  assert.strictEqual(CON.accountTexts(null), null);
});

test('the way back to MeshView: the chosen node\'s page by name, the front page with none, nothing without a plain origin', () => {
  const D = require('./admin-console/data.js');
  const { fakeWin } = require('./tests/admin-console-fakes.js');
  const HILL = 'b3922ffaef27ee0a3aff04ffa07bea840e3e65bd5a814e67130a11970b806e36';
  const shown = (origin, node) => {
    const w = fakeWin();
    CON.showBack(w.document, D, origin, node);
    const el = w.el('console-back');
    if (el.hidden) return [true, el.children.length];
    const a = el.children[0];
    return [a.tag, a.attrs, a.children.map((c) => c.textContent).join(''), a.children[0].attrs['aria-hidden']];
  };
  assert.deepStrictEqual(shown('https://meshview.dk', { pubkey: HILL, name: 'RAKetten' }),
    ['a', { href: 'https://meshview.dk/#/nodes/' + HILL, rel: 'noreferrer', title: 'RAKetten in MeshView' }, '\u2190 RAKetten in MeshView', 'true']);
  assert.deepStrictEqual(shown('https://meshview.dk', null),
    ['a', { href: 'https://meshview.dk/', rel: 'noreferrer', title: 'MeshView' }, '\u2190 MeshView', 'true']);
  // A node without a name; a name is only ever text.
  assert.strictEqual(shown('https://meshview.dk', { pubkey: HILL })[2], '\u2190 This node in MeshView');
  assert.strictEqual(shown('https://meshview.dk', { pubkey: HILL, name: '<img src=x onerror=alert(1)>' })[2],
    '\u2190 <img src=x onerror=alert(1)> in MeshView');
  // A node whose key is not a key: the front page.
  assert.strictEqual(shown('https://meshview.dk', { pubkey: 'x', name: 'Bad' })[1].href, 'https://meshview.dk/');
  for (const origin of ['', 'https://meshview.dk/x', 'javascript:alert(1)', undefined]) {
    assert.deepStrictEqual(shown(origin, { pubkey: HILL, name: 'RAKetten' }), [true, 0], String(origin));
  }
  // Without the view kit: nothing. A link shown before goes: the element is
  // hidden and emptied.
  const w = fakeWin();
  CON.showBack(w.document, D, 'https://meshview.dk', null);
  assert.deepStrictEqual([w.el('console-back').hidden, w.el('console-back').children.length], [false, 1]);
  CON.showBack(w.document, undefined, 'https://meshview.dk', null);
  assert.deepStrictEqual([w.el('console-back').hidden, w.el('console-back').children.length], [true, 0]);
  CON.showBack(w.document, D, 'https://meshview.dk', null);
  CON.showBack(w.document, D, 'https://meshview.dk/x', null);
  assert.deepStrictEqual([w.el('console-back').hidden, w.el('console-back').children.length], [true, 0], 'a bad origin');
});

test('start: signed in, the status line is empty and the top bar links to MeshView; the key screen tells it the node; signed out, the front page', async () => {
  const { fakeWin } = require('./tests/admin-console-fakes.js');
  const HILL = 'b3922ffaef27ee0a3aff04ffa07bea840e3e65bd5a814e67130a11970b806e36';
  const body = { companion: '0a1b2c3d', account: '0123456789abcdef0123456789abcdef', expiresAt: 1800000000000, meshViewOrigin: 'https://meshview.dk' };
  const { w, made } = startWin(body, []);
  const page = fakeWin();
  w.document.getElementById = page.document.getElementById;
  w.document.createElement = page.document.createElement;
  w.document.createTextNode = page.document.createTextNode;
  w.MVData = Object.assign({}, require('./admin-console/data.js'), { createReader() { return 'the reader'; } });
  await CON.start(w);
  assert.strictEqual(page.el('console-status').textContent, '', 'not "Signed in." twice');
  assert.deepStrictEqual(page.el('console-account').children.map((c) => [c.className, c.textContent]), [
    ['console-long', 'Signed in as the account of companion 0a1b2c3d. Check that this is your companion.'],
    ['console-short', 'Companion 0a1b2c3d: check it is yours.']]);
  assert.strictEqual(page.el('console-account').hidden, false);
  assert.strictEqual(page.el('console-back').children[0].attrs.href, 'https://meshview.dk/');
  made.enrol[0].onNode({ pubkey: HILL, name: 'RAKetten' });
  assert.strictEqual(page.el('console-back').children[0].attrs.href, 'https://meshview.dk/#/nodes/' + HILL);
  made.enrol[0].onSignedOut();
  assert.strictEqual(page.el('console-status').textContent, 'The console session ended. Open the admin console again from CoreScope.');
  assert.deepStrictEqual([page.el('console-account').hidden, page.el('console-account').children.length], [true, 0]);
  assert.strictEqual(page.el('console-back').children[0].attrs.href, 'https://meshview.dk/', 'signed out: the front page');
  // Not signed in: a status line, no account and no way back.
  const out = startWin(null, []);
  const page2 = fakeWin();
  out.w.document.getElementById = page2.document.getElementById;
  out.w.document.createElement = page2.document.createElement;
  out.w.document.createTextNode = page2.document.createTextNode;
  out.w.MVData = Object.assign({}, require('./admin-console/data.js'), { createReader() { return 'the reader'; } });
  await CON.start(out.w);
  assert.match(page2.el('console-status').textContent, /^Not signed in\./);
  assert.strictEqual(page2.el('console-back').hidden, true);
});

test('start gives the key screen the node overview, which reads through the console\'s API, with MeshView\'s origin', async () => {
  const body = { companion: '0a1b2c3d', account: '0123456789abcdef0123456789abcdef', expiresAt: 1800000000000, meshViewOrigin: 'https://meshview.dk' };
  const { w, made } = startWin(body, []);
  const cleared = [];
  w.setInterval = (fn, ms) => ['the interval', fn(), ms];
  w.clearInterval = (id) => { cleared.push(id); };
  const con = await CON.start(w);
  assert.strictEqual(made.enrol[0].overview, 'the overview');
  const od = made.overview[0];
  assert.deepStrictEqual([od.reader, od.D, od.now, od.meshViewOrigin], ['the reader', w.MVData, Date.now, 'https://meshview.dk']);
  // The header mark's clock is the window's.
  assert.deepStrictEqual(od.setInterval(() => 'ticked', 10000), ['the interval', 'ticked', 10000]);
  od.clearInterval(7);
  assert.deepStrictEqual(cleared, [7]);
  // The packet types' names are MeshRemote's.
  assert.strictEqual(od.payloadNames, undefined, 'none in this fake MeshRemote');
  const names = { 4: 'ADVERT' };
  const named = startWin(body, []);
  named.w.MeshRemote = { PAYLOAD_NAMES: names };
  Object.assign(named.w, { setInterval: w.setInterval, clearInterval: w.clearInterval });
  await CON.start(named.w);
  assert.strictEqual(named.made.overview[0].payloadNames, names);
  const rd = made.reader[0];
  assert.strictEqual(rd.now, Date.now);
  // Its reads are the console's GETs, each with a time limit.
  w.AbortController = AbortController;
  const seen = [];
  w.fetch = async (url, o) => { seen.push([o.method, url, o.signal ? 'signal' : 'none']); return { status: 200, headers: new Map(), json: async () => ({ a: 1 }) }; };
  const r = await rd.api('GET', '/api/nodes/' + 'ab'.repeat(32));
  assert.deepStrictEqual([r.status, r.data], [200, { a: 1 }]);
  assert.deepStrictEqual(seen, [['GET', '/api/nodes/' + 'ab'.repeat(32), 'signal']]);
  // Its 401 ends the console's session.
  rd.onSignedOut();
  assert.strictEqual(con.me, null);
  // Without the view kit or the overview module: none.
  for (const gone of ['MVData', 'MVOverview']) {
    const b = startWin(body, []);
    b.w[gone] = undefined;
    await CON.start(b.w);
    assert.strictEqual(b.made.enrol[0].overview, null, gone);
  }
});

test('start mounts the tabs: the overview reads only on its tab; the chosen node and the key\'s status go to them; the command box tells them', async () => {
  const HILL = 'b3922ffaef27ee0a3aff04ffa07bea840e3e65bd5a814e67130a11970b806e36';
  const body = { companion: '0a1b2c3d', account: '0123456789abcdef0123456789abcdef', expiresAt: 1800000000000, meshViewOrigin: 'https://meshview.dk' };
  const run = async (gone) => {
    const { w, made } = startWin(body, []);
    const seen = { nodes: [], lands: [], vis: [], boxFn: null, counts: [], selects: [], reveals: [] };
    const tabs = { node(pk) { seen.nodes.push(pk); }, land(pk, st) { seen.lands.push([pk, st]); }, box() {},
      count(name, n) { seen.counts.push([name, n]); }, select(name) { seen.selects.push(name); } };
    w.MVTabs = { mount(win, deps) { seen.deps = deps; return tabs; } };
    w.MVOverview = { mount(win, deps) { made.overview.push(deps); return { visible(on) { seen.vis.push(on); } }; } };
    w.MVCli = { resultFor() {}, revealNewest(doc) { seen.reveals.push(doc); }, mount() { return { onBox(fn) { seen.boxFn = fn; } }; } };
    (gone || []).forEach((g) => { w[g] = undefined; });
    await CON.start(w);
    return { w, made, seen, tabs };
  };
  const { w, made, seen, tabs } = await run();
  made.enrol[0].onNode({ pubkey: HILL, name: 'RAKetten' });
  made.enrol[0].onNode(null);
  assert.deepStrictEqual(seen.nodes, [HILL, '']);
  made.enrol[0].onKeyStatus(HILL, 'pending');
  assert.deepStrictEqual(seen.lands, [[HILL, 'pending']]);
  seen.deps.onSelect('overview');
  seen.deps.onSelect('access');
  seen.deps.onSelect('');
  assert.deepStrictEqual(seen.vis, [true, false, false], 'the overview reads only on its tab');
  // Terminal picked shows the newest reply, which may have come on another
  // tab; no other tab scrolls it.
  assert.deepStrictEqual(seen.reveals, []);
  seen.deps.onSelect('settings');
  seen.deps.onSelect('terminal');
  assert.deepStrictEqual(seen.reveals, [w.document]);
  made.enrol[0].makeCheck(() => {}, () => {}, () => {});
  made.check[0].makeCli({});
  assert.strictEqual(seen.boxFn, tabs.box, 'the box tells the tabs');
  // The check screen: its marked entries are the Access tab's count;
  // its removal line opens the command line's observer picker on Terminal.
  made.check[0].onMarked(2);
  made.check[0].onMarked(0);
  assert.deepStrictEqual(seen.counts, [['access', 2], ['access', 0]]);
  let focused = 0;
  w.document.getElementById = (id) => (id === 'console-cli-observer' ? { focus() { focused++; } } : null);
  made.check[0].onPickObserver();
  assert.deepStrictEqual([seen.selects, focused], [['terminal'], 1]);
  w.document.getElementById = () => null;
  made.check[0].onPickObserver();
  assert.deepStrictEqual(seen.selects, ['terminal', 'terminal'], 'no picker on the page: the tab still');
  // Without tabs.js the console works as before: nothing to tell.
  const bare = await run(['MVTabs']);
  bare.made.enrol[0].onNode({ pubkey: HILL });
  bare.made.enrol[0].onKeyStatus(HILL, 'enrolled');
  bare.made.enrol[0].makeCheck(() => {}, () => {}, () => {});
  bare.made.check[0].makeCli({});
  assert.deepStrictEqual([bare.seen.nodes, bare.seen.lands, bare.seen.boxFn], [[], [], null]);
  assert.deepStrictEqual([bare.made.check[0].onMarked, bare.made.check[0].onPickObserver], [null, null], 'no count, no way to the picker');
  // Without the overview: the tabs still come, and choosing one is safe.
  const noOv = await run(['MVOverview']);
  noOv.seen.deps.onSelect('overview');
  assert.deepStrictEqual(noOv.seen.vis, []);
  // Without the command box: Terminal picked scrolls nothing, safely.
  const noCli = await run(['MVCli']);
  noCli.seen.deps.onSelect('terminal');
  assert.deepStrictEqual(noCli.seen.reveals, []);
});

test('the command box\'s tools get the view kit\'s reader: the neighbours\' names read through the console\'s API', async () => {
  const body = { companion: '0a1b2c3d', account: '0123456789abcdef0123456789abcdef', expiresAt: 1800000000000 };
  const run = async (gone) => {
    const { w, made } = startWin(body, []);
    made.tools = [];
    w.MVCli = { resultFor() {}, mount() { return 'the box'; } };
    w.MVSettings = { mount(win, box, data) { made.tools.push(['settings', box, data]); } };
    w.MVNeighbours = { mount(win, box, data) { made.tools.push(['neighbours', box, data]); } };
    (gone || []).forEach((g) => { w[g] = undefined; });
    await CON.start(w);
    made.enrol[0].makeCheck(() => {}, () => {}, () => {});
    assert.strictEqual(made.check[0].makeCli({}), 'the box');
    return { w, made };
  };
  const { w, made } = await run();
  const data = made.tools[1][2];
  assert.deepStrictEqual(made.tools.map((x) => x.slice(0, 2)), [['settings', 'the box'], ['neighbours', 'the box']]);
  assert.deepStrictEqual([data.reader, data.D, data.now], ['the reader', w.MVData, Date.now], 'the overview\'s reader');
  assert.strictEqual(made.reader.length, 1, 'one reader for the page');
  assert.strictEqual(made.tools[0][2], data, 'every tool gets the same');
  // Without the view kit: no reader, and the tools get none.
  const bare = await run(['MVData']);
  assert.deepStrictEqual(bare.made.tools.map((x) => x[2]), [null, null]);
  // Without the overview module the reader is still made for the tools.
  const noOv = await run(['MVOverview']);
  assert.strictEqual(noOv.made.tools[1][2].reader, 'the reader');
  assert.strictEqual(noOv.made.enrol[0].overview, null);
});

test('the signed-out text says why, from the server, as a sentence', () => {
  assert.match(CON.signedOutText('', { status: 401, error: 'not signed in to the admin console' }), /^Not signed in\. Open the admin console from a node page/);
  assert.strictEqual(CON.signedOutText('tok', { status: 401, error: 'the sign-in link is used' }), 'The sign-in link is used.');
  assert.match(CON.signedOutText('tok', { status: 500, error: '' }), /^The sign-in did not work\./);
});

// --- the node and key screen's helpers (enrol.js) ---

test('setpermCommand gives the firmware\'s admin enrolment, or its removal with 0, for a full lower-case key only', () => {
  const k = 'ab'.repeat(32);
  assert.strictEqual(EN.setpermCommand(k), 'setperm ' + k + ' 3');
  assert.strictEqual(EN.setpermCommand(k, 3), 'setperm ' + k + ' 3');
  assert.strictEqual(EN.setpermCommand(k, 0), 'setperm ' + k + ' 0', 'removal');
  assert.strictEqual(EN.setpermCommand(k, '0'), 'setperm ' + k + ' 3', 'only the number 0 removes');
  assert.throws(() => EN.setpermCommand('AB'.repeat(32), 0), /64 lower-case hex/, 'the key is checked for a removal too');
  for (const bad of ['AB'.repeat(32), 'ab'.repeat(31), 'ab'.repeat(32) + 'a', 'g'.repeat(64), '', null, undefined, 7,
    'ab'.repeat(32) + ' 0', ' ' + 'ab'.repeat(32)]) {
    assert.throws(() => EN.setpermCommand(bad), /64 lower-case hex/, String(bad));
  }
});

test('the status, report and error texts', () => {
  assert.strictEqual(EN.statusText('pending'), 'Not enrolled yet.');
  assert.match(EN.statusText('enrolled'), /^Enrolled: an access list/);
  assert.strictEqual(EN.statusText('removal_requested'), 'Removal requested: run the command below from your own admin client, ' +
    'then check that client\'s access list. To use this key again later, run it with 3 instead of 0.');
  assert.strictEqual(EN.statusText('changed'), 'Unknown status.', 'no changed records');
  assert.strictEqual(EN.statusText('nonsense'), 'Unknown status.');
  assert.strictEqual(EN.statusText('constructor'), 'Unknown status.', 'no inherited property');
  assert.strictEqual(EN.reportText('pending'), 'pending');
  assert.strictEqual(EN.reportText('enrolled'), 'enrolled');
  assert.strictEqual(EN.reportText('removal_requested'), 'removal requested');
  assert.strictEqual(EN.reportText('removed'), 'removed (seen in the node\'s memory)');
  assert.strictEqual(EN.reportText('toString'), 'unknown');
  const err = (code) => Object.assign(new Error(code), { code });
  // The key store's and the passkey's codes (keystore.js, passkey.js), each
  // with its own sentence.
  const codes = ['locked', 'too_many_keys', 'no_identity', 'cancelled', 'no_prf', 'bad_passkey_input', 'wrong_passkey',
    'unsupported', 'insecure_origin', 'no_webauthn', 'insecure', 'ip_origin', 'failed'];
  const texts = codes.map((c) => EN.errorText(err(c)));
  assert.strictEqual(new Set(texts).size, codes.length, 'one text per code');
  assert.ok(texts.every((t) => /^[A-Z].*\.$/.test(t) && t !== 'Something went wrong. Try again.'), 'sentences of their own');
  assert.match(EN.errorText(err('locked')), /^The keys are locked\./);
  assert.match(EN.errorText(err('no_prf')), /gives no PRF result/);
  assert.match(EN.errorText(err('ip_origin')), /not an IP address\.$/);
  for (const gone of ['bad_passphrase', 'passphrase_short', 'record_changed', 'account_exists', 'no_account', 'weak_record']) {
    assert.strictEqual(EN.errorText(err(gone)), 'Something went wrong. Try again.', gone + ': gone with the passphrase');
  }
  for (const e of [err('other'), new Error('x'), null, undefined, err('__proto__')]) {
    assert.strictEqual(EN.errorText(e), 'Something went wrong. Try again.');
  }
});

test('parseNodes keeps well-formed, distinct repeaters with names cut to 64 code points', () => {
  const a = 'a'.repeat(64), b = 'b'.repeat(64);
  assert.deepStrictEqual(EN.parseNodes({ nodes: [
    { pubkey: a, name: 'Hill' }, { pubkey: b }, { pubkey: a, name: 'again' }, { pubkey: 'A'.repeat(64), name: 'upper' },
    { pubkey: 'c'.repeat(63), name: 'short' }, null, 'x', { name: 'no key' }, { pubkey: 'd'.repeat(64), name: 7 },
    { pubkey: 'e'.repeat(64), name: '😀'.repeat(70) },
  ] }), [
    { pubkey: a, name: 'Hill' }, { pubkey: b, name: '' }, { pubkey: 'd'.repeat(64), name: '' },
    { pubkey: 'e'.repeat(64), name: '😀'.repeat(64) },
  ]);
  for (const d of [null, undefined, {}, { nodes: 'x' }, { nodes: {} }]) assert.deepStrictEqual(EN.parseNodes(d), []);
});

test('pickNode takes the hand-over\'s node if the account has it, else the only one', () => {
  const n = (c) => ({ pubkey: c.repeat(64), name: '' });
  const two = [n('a'), n('b')];
  assert.strictEqual(EN.pickNode(two, 'b'.repeat(64)), 'b'.repeat(64));
  assert.strictEqual(EN.pickNode(two, 'c'.repeat(64)), '', 'not the account\'s: none chosen');
  assert.strictEqual(EN.pickNode(two, ''), '');
  assert.strictEqual(EN.pickNode([n('a')], ''), 'a'.repeat(64));
  assert.strictEqual(EN.pickNode([n('a')], 'c'.repeat(64)), 'a'.repeat(64), 'the only one, whatever the link said');
  assert.strictEqual(EN.pickNode([], 'a'.repeat(64)), '');
});

test('nodeOptionText shows the name and the key\'s first 8 digits', () => {
  assert.strictEqual(EN.nodeOptionText({ pubkey: '0123456789' + 'a'.repeat(54), name: 'Hill' }), 'Hill · 01234567');
  assert.strictEqual(EN.nodeOptionText({ pubkey: '0123456789' + 'a'.repeat(54), name: '' }), '01234567');
});

test('otherReports and needsReport tell this browser\'s key from the account\'s other reports', () => {
  const own = 'a'.repeat(64), other = 'b'.repeat(64);
  const reports = [{ key: own, status: 'pending' }, { key: other, status: 'enrolled' }, { key: 'C'.repeat(64) }, null, { key: 7 }];
  assert.deepStrictEqual(EN.otherReports(reports, own), [{ key: other, status: 'enrolled' }]);
  assert.deepStrictEqual(EN.otherReports(reports, ''), [{ key: own, status: 'pending' }, { key: other, status: 'enrolled' }],
    'no own key: every well-formed report is someone else\'s');
  assert.deepStrictEqual(EN.otherReports(null, own), []);
  assert.strictEqual(EN.needsReport(reports, own), false);
  assert.strictEqual(EN.needsReport(reports, 'd'.repeat(64)), true);
  assert.strictEqual(EN.needsReport([], own), true);
  assert.strictEqual(EN.needsReport(undefined, own), true);
  assert.strictEqual(EN.needsReport([], ''), false, 'no own key, nothing to report');
  assert.strictEqual(EN.needsReport([], null), false);
});

test('the key store\'s fingerprint is the key\'s first 12 digits in threes of four', () => {
  assert.strictEqual(KS.fingerprint('0123456789ab' + 'f'.repeat(52)), '0123 4567 89ab');
});

test('the console files and the shared modules it loads have no HTML sinks, no inline script or style, and no eval', () => {
  const dir = path.join(__dirname, 'admin-console');
  const files = fs.readdirSync(dir).filter((f) => /\.(js|html|css)$/.test(f));
  assert.ok(files.includes('index.html') && files.includes('keystore.js') && files.includes('console.js') && files.includes('enrol.js') &&
    files.includes('passkey.js'));
  const sinks = [/\.innerHTML\b/, /\.outerHTML\b/, /insertAdjacentHTML/, /document\.write/, /srcdoc/,
    /\beval\s*\(/, /new\s+Function\b/, /setAttribute\(\s*['"]on/i, /javascript:/i, /createContextualFragment/, /DOMParser/];
  // The shared modules the server lets the console load (consoleSharedModules
  // in cmd/server/admin_console.go), read from there so the two stay in step.
  const goSrc = fs.readFileSync(path.join(__dirname, 'cmd/server/admin_console.go'), 'utf8');
  const block = goSrc.match(/var consoleSharedModules = map\[string\]bool\{([^}]*)\}/);
  assert.ok(block, 'consoleSharedModules found');
  const shared = Array.from(block[1].matchAll(/"([^"]+)":\s*true/g), (m) => m[1]);
  assert.deepStrictEqual(shared, ['mesh-crypto.js', 'mesh-remote.js', 'mesh-session.js', 'own-route.js', 'own-route-picker.js']);
  for (const f of shared) {
    const src = fs.readFileSync(path.join(__dirname, 'public', f), 'utf8');
    for (const re of sinks.concat([/\bdocument\b/])) assert.ok(!re.test(src), 'public/' + f + ' matches ' + re);
  }
  for (const f of files) {
    const src = fs.readFileSync(path.join(dir, f), 'utf8');
    for (const re of sinks) assert.ok(!re.test(src), f + ' matches ' + re);
    if (f.endsWith('.html')) {
      assert.ok(!/<script(?![^>]*\bsrc=)[^>]*>/i.test(src), f + ': an inline <script>');
      assert.ok(!/<style\b/i.test(src), f + ': a <style> element');
      assert.ok(!/\sstyle\s*=/i.test(src), f + ': a style attribute');
      assert.ok(!/\son[a-z]+\s*=/i.test(src), f + ': an inline event handler');
      assert.ok(/name="mv-console-origin" content="__CONSOLE_ORIGIN__"/.test(src), f + ': the origin placeholder');
    }
  }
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
