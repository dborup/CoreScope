/* test-mesh-crypto.js — unit tests for public/mesh-crypto.js (gateway
 * downlink): MeshCore's cryptography on WebCrypto, the path the
 * browser takes.
 *
 * The expected values come from the firmware, not from this code:
 *   - key pairs, shared secret and signature: the firmware's lib/ed25519
 *     compiled natively for two fixed test seeds;
 *   - encryptThenMAC: a real radio running the KISS modem firmware, for a
 *     fixed test key.
 * The seeds and the key are test values, not anyone's keys. Random inputs
 * are cross-checked against Node's own crypto (tools/gateway-proto/node-provider.js).
 * Node's globalThis.crypto is WebCrypto, so this runs the browser code as is.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const MC = require('./public/mesh-crypto.js');
const nodeProvider = require('./tools/gateway-proto/node-provider');

let passed = 0;
let failed = 0;
function assert(cond, msg) {
  if (cond) { passed++; console.log('  ✓ ' + msg); }
  else { failed++; console.error('  ✗ ' + msg); }
}
function eq(actual, expected, msg) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  assert(ok, msg + (ok ? '' : ' (got ' + JSON.stringify(actual) + ', want ' + JSON.stringify(expected) + ')'));
}
function throws(fn) { try { fn(); return false; } catch (e) { return true; } }
async function rejects(promise) { try { await promise; return false; } catch (e) { return true; } }

const { fromHex, toHex } = MC;

// From the firmware's lib/ed25519.
const FW = {
  seedA: '0102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f20',
  pubA: '79b5562e8fe654f94078b112e8a98ba7901f853ae695bed7e0e3910bad049664',
  prvA: '70788f1a0cea001a2631dae5d05dbd062008d5b30f50b9e29beb2a7822289044573dfc9b6ffeb1c786a16349e70f9836876a743c31c0a7a2a70727a852eec372',
  seedB: 'a0a1a2a3a4a5a6a7a8a9aaabacadaeafb0b1b2b3b4b5b6b7b8b9babbbcbdbebf',
  pubB: '4fd099ccd47d7893dfe9ec24414ecb0d9b5420232aad30d91c465be33cbe65c4',
  secret: '38d50ba39c5900d955d3ce5f164d5add3245956677ce46631f114dfb8c79a724',
  message: 'meshview gateway prototype',
  sigA: '88cd1262e32e82fd3d281a15ce26aebd02e33da8bfa8afa079e77dd39f1c040342bc1f14274b71cb63a8227c08f044bc43327d8da52ce0fde67409263ad8d60e',
};

// From the modem: [plaintext, MAC | ciphertext] for this key.
const SEAL_KEY = '000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f';
const SEALED = [
  ['01', '0683e37cd363dd7c87a09aff0e3e60e09c82'],
  ['01080f16', 'd18f26fde2c65ae2dad128a4c1e086302f72'],
  ['01080f161d242b323940474e555c63', '3f604b23cec039377ea37a2fa17ff5d60910'],
  ['01080f161d242b323940474e555c636a', '3263da434aa5b8085c419eba7ab2d14a4977'],
  ['01080f161d242b323940474e555c636a71', 'ecf8da434aa5b8085c419eba7ab2d14a4977ed7e83c33b0988a859f99a9b03f2a84a'],
  ['01080f161d242b323940474e555c636a71787f868d949ba2a9b0b7bec5ccd3da', 'f587da434aa5b8085c419eba7ab2d14a4977fa82bd5a48f56501c64985c7d8e86eee'],
];

const web = MC.webCryptoProvider(globalThis.crypto);
const mcWeb = MC.createMeshCrypto(web);
const mcNode = MC.createMeshCrypto(nodeProvider);

async function firmwareVectors() {
  console.log('\nFirmware vectors on WebCrypto');
  const a = await mcWeb.identityFromSeed(fromHex(FW.seedA));
  eq(toHex(a.pubKey), FW.pubA, 'the public key from a seed is the firmware\'s');
  eq(toHex(a.prvKey), FW.prvA, 'the 64-byte private key is the firmware\'s (SHA-512 of the seed, clamped)');
  eq(toHex(await mcWeb.sharedSecret(a, fromHex(FW.pubB))), FW.secret, 'the shared secret is the firmware\'s');
  const b = await mcWeb.identityFromSeed(fromHex(FW.seedB));
  eq(toHex(b.pubKey), FW.pubB, 'the second test key too');
  eq(toHex(await mcWeb.sharedSecret(b, a.pubKey)), FW.secret, 'and both sides get the same secret');
  eq(toHex(await mcWeb.sign(a, MC.utf8(FW.message))), FW.sigA, 'the signature is the firmware\'s');
  for (const [plain, sealed] of SEALED) {
    eq(toHex(await mcWeb.encryptThenMac(fromHex(SEAL_KEY), fromHex(plain))), sealed,
      'encryptThenMac of ' + plain.length / 2 + ' bytes matches the modem');
    const opened = await mcWeb.macThenDecrypt(fromHex(SEAL_KEY), fromHex(sealed));
    assert(opened && toHex(opened).indexOf(plain) === 0 && /^0*$/.test(toHex(opened).slice(plain.length)),
      'macThenDecrypt opens it to the plaintext and zero padding (' + plain.length / 2 + ' bytes)');
  }
}

async function failures() {
  console.log('\nWhat is refused');
  const key = fromHex(SEAL_KEY);
  const sealed = fromHex(SEALED[4][1]);
  const badMac = Uint8Array.from(sealed);
  badMac[0] ^= 1;
  eq(await mcWeb.macThenDecrypt(key, badMac), null, 'a wrong MAC opens nothing');
  const badCipher = Uint8Array.from(sealed);
  badCipher[5] ^= 1;
  eq(await mcWeb.macThenDecrypt(key, badCipher), null, 'a changed ciphertext opens nothing');
  eq(await mcWeb.macThenDecrypt(key, sealed.subarray(0, sealed.length - 1)), null, 'a cut ciphertext (not whole blocks) opens nothing');
  eq(await mcWeb.macThenDecrypt(key, sealed.subarray(0, 2)), null, 'a MAC alone opens nothing');
  eq(await mcWeb.macThenDecrypt(key, null), null, 'nothing opens nothing');
  const empty = await mcWeb.encryptThenMac(key, new Uint8Array(0));
  eq([empty.length, await mcWeb.macThenDecrypt(key, empty)], [2, null],
    'an empty plaintext seals to a MAC alone, which never opens (as MACThenDecrypt: src_len <= CIPHER_MAC_SIZE)');
  assert(await rejects(mcWeb.encryptThenMac(key.subarray(0, 16), fromHex('01'))), 'a 16-byte secret is refused (the firmware uses all 32 for the MAC)');
  assert(await rejects(mcWeb.macThenDecrypt(key.subarray(0, 31), sealed)), 'so is a 31-byte one when opening');
  assert(await rejects(mcWeb.identityFromSeed(new Uint8Array(31))) && await rejects(mcWeb.identityFromSeed(new Uint8Array(33))),
    'a seed is 32 bytes, not 31 or 33');
  // A ciphertext that is not whole blocks, with a MAC that matches it: the
  // firmware's MACThenDecrypt refuses it before the MAC (Utils.cpp), and so
  // does this.
  const part = new Uint8Array(17).fill(0x5a);
  const partMac = (await nodeProvider.hmacSha256(key, part)).subarray(0, 2);
  eq(await mcWeb.macThenDecrypt(key, MC.concat(partMac, part)), null, 'a part block with a valid MAC opens nothing, and does not throw');
  // The zero-padded copy encryptThenMac makes is wiped after encryption; a
  // plaintext that is whole blocks is the caller's and is left alone.
  const seen = [];
  const spyEnc = MC.createMeshCrypto(Object.assign({}, nodeProvider, {
    aesEcbEncrypt: async function (k, blocks) { seen.push(blocks); return nodeProvider.aesEcbEncrypt(k, blocks); },
  }));
  const odd = fromHex('0102030405');
  const whole = new Uint8Array(16).fill(7);
  const oddSealed = await spyEnc.encryptThenMac(key, odd);
  await spyEnc.encryptThenMac(key, whole);
  eq([seen.length, seen[0].length, seen[0].every(function (b) { return b === 0; }), toHex(odd),
    seen[1] === whole, whole.every(function (b) { return b === 7; })],
  [2, 16, true, '0102030405', true, true], 'the padded copy is zeroed after sealing; the caller\'s bytes are not');
  eq(toHex((await mcWeb.macThenDecrypt(key, oddSealed)).subarray(0, 5)), '0102030405', 'and the sealed packet still opens');
  assert(throws(function () { MC.edwardsYToMontgomeryU(new Uint8Array(31)); }), 'a public key is 32 bytes');
  assert(await rejects(web.aesEcbEncrypt(key.subarray(0, 16), new Uint8Array(15))), 'AES-ECB refuses part blocks (encrypt)');
  assert(await rejects(web.aesEcbDecrypt(key.subarray(0, 16), new Uint8Array(17))), 'AES-ECB refuses part blocks (decrypt)');
  eq(toHex(await web.aesEcbDecrypt(key.subarray(0, 16), new Uint8Array(0))), '', 'AES-ECB of nothing is nothing');
}

function randomBytes(n) { return globalThis.crypto.getRandomValues(new Uint8Array(n)); }

async function crossCheck() {
  console.log('\nWebCrypto against Node\'s crypto, random inputs');
  let same = 0;
  const rounds = 40;
  for (let i = 0; i < rounds; i++) {
    const seed = randomBytes(32);
    const peerSeed = randomBytes(32);
    const [wa, na] = await Promise.all([mcWeb.identityFromSeed(seed), mcNode.identityFromSeed(seed)]);
    const peer = await mcNode.identityFromSeed(peerSeed);
    const [ws, ns] = await Promise.all([mcWeb.sharedSecret(wa, peer.pubKey), mcNode.sharedSecret(na, peer.pubKey)]);
    const plain = randomBytes(1 + i % 70);
    const [wc, nc] = await Promise.all([mcWeb.encryptThenMac(ws, plain), mcNode.encryptThenMac(ns, plain)]);
    const [wo, no] = await Promise.all([mcWeb.macThenDecrypt(ws, nc), mcNode.macThenDecrypt(ns, wc)]);
    const msg = randomBytes(i * 3);
    const [wsig, nsig] = await Promise.all([mcWeb.sign(wa, msg), mcNode.sign(na, msg)]);
    const blocks = randomBytes(16 * (i % 6));
    const k = randomBytes(16);
    const [we, ne] = await Promise.all([web.aesEcbEncrypt(k, blocks), nodeProvider.aesEcbEncrypt(k, blocks)]);
    const [wd, nd] = await Promise.all([web.aesEcbDecrypt(k, ne), nodeProvider.aesEcbDecrypt(k, we)]);
    if (MC.equal(wa.pubKey, na.pubKey) && MC.equal(wa.prvKey, na.prvKey) && MC.equal(ws, ns) && MC.equal(wc, nc) &&
        wo && no && MC.equal(wo, no) && toHex(wo).indexOf(toHex(plain)) === 0 && MC.equal(wsig, nsig) &&
        MC.equal(we, ne) && MC.equal(wd, blocks) && MC.equal(nd, blocks)) same++;
  }
  eq(same, rounds, 'keys, secrets, seals, openings, signatures and AES blocks agree in every round');
  const n = await mcWeb.newIdentity();
  assert(n.pubKey.length === 32 && n.prvKey.length === 64 && n.seed.length === 32, 'a new identity has the firmware\'s key sizes');
  const m = await mcWeb.newIdentity();
  assert(!MC.equal(n.seed, m.seed), 'and two are not the same');
}

async function selfTests() {
  console.log('\nselfTest: can this browser do it?');
  assert(await MC.selfTest(globalThis.crypto), 'WebCrypto with Ed25519 and X25519 passes');
  assert(!(await MC.selfTest(undefined)), 'no crypto fails');
  assert(!(await MC.selfTest({})), 'crypto without subtle fails');
  // A browser whose subtle differs in one method; wrap(t, original) gives the new one.
  function browser(method, wrap) {
    return { subtle: new Proxy(globalThis.crypto.subtle, {
      get: function (t, p) {
        if (p === method) return wrap(t, t[p].bind(t));
        const v = t[p];
        return typeof v === 'function' ? v.bind(t) : v;
      },
    }), getRandomValues: function (a) { return globalThis.crypto.getRandomValues(a); } };
  }
  function flipFirst(buf) { const out = new Uint8Array(buf); out[0] ^= 1; return out.buffer; }
  const noX25519 = browser('importKey', function (t, orig) {
    return function (fmt, key, alg) {
      return alg && alg.name === 'X25519' ? Promise.reject(new Error('NotSupportedError')) : orig.apply(null, arguments);
    };
  });
  assert(!(await MC.selfTest(noX25519)), 'a browser without X25519 fails, and does not throw');
  const wrongEncrypt = browser('encrypt', function (t, orig) { return async function () { return flipFirst(await orig.apply(null, arguments)); }; });
  assert(!(await MC.selfTest(wrongEncrypt)), 'a wrong AES result fails');
  // Each of the following is wrong in one way the others would not catch.
  const wrongEd25519 = browser('exportKey', function (t, orig) {
    return async function () {
      const jwk = await orig.apply(null, arguments);
      return Object.assign({}, jwk, { x: (jwk.x.charAt(0) === 'A' ? 'B' : 'A') + jwk.x.slice(1) });
    };
  });
  assert(!(await MC.selfTest(wrongEd25519)), 'a wrong Ed25519 public key fails (the secret comes from SHA-512, not from it)');
  const wrongX25519 = browser('deriveBits', function (t, orig) { return async function () { return flipFirst(await orig.apply(null, arguments)); }; });
  assert(!(await MC.selfTest(wrongX25519)), 'a wrong X25519 result fails (the seal uses its own key, not the secret)');
  const otherAesKey = browser('importKey', function (t, orig) {
    return function (fmt, key, alg) {
      if (alg && alg.name === 'AES-CBC') { const k = Uint8Array.from(key); k[0] ^= 1; arguments[1] = k; }
      return orig.apply(null, arguments);
    };
  });
  assert(!(await MC.selfTest(otherAesKey)), 'AES that is wrong the same way both ways fails (it would open its own seal)');
  const wrongDecrypt = browser('decrypt', function (t, orig) { return async function () { return flipFirst(await orig.apply(null, arguments)); }; });
  assert(!(await MC.selfTest(wrongDecrypt)), 'a wrong AES decryption fails (the seal itself is right)');
  const wrongPadding = browser('decrypt', function (t, orig) {
    return async function () { const out = new Uint8Array(await orig.apply(null, arguments)); out[out.length - 1] ^= 1; return out.buffer; };
  });
  assert(!(await MC.selfTest(wrongPadding)), 'a decryption wrong only in the padding fails too');
}

function helpers() {
  console.log('\nBytes');
  eq(toHex(MC.concat(fromHex('01'), new Uint8Array(0), fromHex('0203'))), '010203', 'concat');
  eq(toHex(fromHex('aBcD')), 'abcd', 'fromHex takes either case, toHex writes lowercase');
  assert(throws(function () { fromHex('abc'); }) && throws(function () { fromHex('zz'); }) && throws(function () { fromHex(7); }),
    'fromHex refuses odd lengths, non-hex and non-strings');
  assert(MC.equal(fromHex('0102'), fromHex('0102')) && !MC.equal(fromHex('0102'), fromHex('0103')) &&
    !MC.equal(fromHex('01'), fromHex('0102')) && !MC.equal(null, fromHex('01')), 'equal');
  eq(toHex(MC.u32le(0x01020304)), '04030201', 'u32le');
  const b = fromHex('00ff7f0180');
  eq([MC.readU32le(b, 0), MC.readU16le(b, 1), MC.readI16le(b, 3)], [0x017fff00, 0x7fff, -32767], 'little-endian reads, signed and not');
  eq(toHex(MC.readU16le(b.subarray(1), 0) === 0x7fff ? fromHex('01') : fromHex('00')), '01', 'reads honour a subarray\'s offset');
  eq(toHex(MC.utf8('å')), 'c3a5', 'utf8');
  eq(toHex(MC.base64UrlToBytes('-_8')), 'fbff', 'base64url uses - and _');
  assert(throws(function () { MC.base64UrlToBytes('a+b'); }), 'and refuses +');
  eq(toHex(MC.zeroPad(fromHex('01'))), '01' + '00'.repeat(15), 'zeroPad pads to a block');
  eq(toHex(MC.zeroPad(new Uint8Array(16))), '00'.repeat(16), 'a whole block stays as it is');
  eq(toHex(MC.clampScalar(new Uint8Array(32).fill(0xff))), 'f8' + 'ff'.repeat(30) + '7f', 'clampScalar');
  eq(toHex(MC.edwardsYToMontgomeryU(fromHex('01' + '00'.repeat(31)))), '00'.repeat(32), 'y = 1 gives u = 0, as fe_invert(0) does');
}

function browserLoad() {
  console.log('\nIn a browser page');
  const src = fs.readFileSync(path.join(__dirname, 'public/mesh-crypto.js'), 'utf8');
  const remote = fs.readFileSync(path.join(__dirname, 'public/mesh-remote.js'), 'utf8');
  const ctx = { window: {}, TextEncoder: TextEncoder, TextDecoder: TextDecoder, BigInt: BigInt, Uint8Array: Uint8Array, DataView: DataView };
  vm.createContext(ctx);
  vm.runInContext(src, ctx);
  assert(ctx.window.MeshCrypto && typeof ctx.window.MeshCrypto.createMeshCrypto === 'function', 'mesh-crypto.js attaches window.MeshCrypto');
  vm.runInContext(remote, ctx);
  assert(ctx.window.MeshRemote && typeof ctx.window.MeshRemote.buildLogin === 'function', 'mesh-remote.js attaches window.MeshRemote after it');
  const bare = { window: {}, TextEncoder: TextEncoder, Uint8Array: Uint8Array, DataView: DataView };
  vm.createContext(bare);
  assert(throws(function () { vm.runInContext(remote, bare); }), 'mesh-remote.js without mesh-crypto.js says so');
}

(async function () {
  await firmwareVectors();
  await failures();
  await crossCheck();
  await selfTests();
  helpers();
  browserLoad();
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  if (failed > 0) process.exit(1);
})().catch(function (e) {
  console.error('test crashed: ' + (e && e.stack || e));
  process.exit(1);
});
