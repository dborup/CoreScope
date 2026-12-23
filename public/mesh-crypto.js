/* mesh-crypto.js — MeshCore's cryptography for the gateway downlink
 * (docs/specs/gateway-downlink.md), in the browser and in Node.
 * IIFE attaching window.MeshCrypto; module.exports under Node (tests and
 * tools/gateway-proto use this same file).
 *
 * createMeshCrypto(provider) does what the firmware does, with the
 * primitives injected, so the same code runs on WebCrypto in a browser
 * (webCryptoProvider) and on Node's crypto (tools/gateway-proto/node-provider.js):
 *
 *   provider.sha512(data)                    → 64 bytes
 *   provider.hmacSha256(key, data)           → 32 bytes
 *   provider.aesEcbEncrypt(key16, blocks)    → same length (no padding)
 *   provider.aesEcbDecrypt(key16, blocks)    → same length (no padding)
 *     (on WebCrypto, key and key16 may also be non-extractable CryptoKeys)
 *   provider.x25519(scalar32, u32)           → 32 bytes
 *   provider.ed25519PublicFromSeed(seed32)   → 32 bytes
 *   provider.ed25519Sign(seed32, message)    → 64 bytes
 *   provider.randomBytes(n)                  → n random bytes
 *
 * Firmware sources this follows:
 *   lib/ed25519/keypair.c       the 64-byte private key is SHA-512(seed), clamped
 *   lib/ed25519/key_exchange.c  ECDH: Ed25519 public key → Montgomery u, X25519
 *   src/Utils.cpp               encryptThenMAC / MACThenDecrypt
 *
 * Keys stay in memory (spec §10): nothing here stores anything.
 *
 * A shared secret is either its 32 bytes or, for a phase 2 admin key (spec
 * §10, admin-console/keystore.js), { aes, mac }: the AES-128 key from its
 * first 16 bytes and the HMAC-SHA256 key from all 32, both non-extractable,
 * so the raw secret never reaches script memory.
 */
(function () {
  'use strict';

  // --- bytes: plain Uint8Array (a Node Buffer is one too) ---

  function concat() {
    var total = 0;
    var i;
    for (i = 0; i < arguments.length; i++) total += arguments[i].length;
    var out = new Uint8Array(total);
    var at = 0;
    for (i = 0; i < arguments.length; i++) {
      out.set(arguments[i], at);
      at += arguments[i].length;
    }
    return out;
  }

  function toHex(bytes) {
    var s = '';
    for (var i = 0; i < bytes.length; i++) s += (bytes[i] < 16 ? '0' : '') + bytes[i].toString(16);
    return s;
  }

  function fromHex(hex) {
    if (typeof hex !== 'string' || hex.length % 2 !== 0 || /[^0-9a-fA-F]/.test(hex)) {
      throw new Error('not a hex string');
    }
    var out = new Uint8Array(hex.length / 2);
    for (var i = 0; i < out.length; i++) out[i] = parseInt(hex.substr(i * 2, 2), 16);
    return out;
  }

  // Constant time in the length: a MAC compare must not stop early.
  function equal(a, b) {
    if (!a || !b || a.length !== b.length) return false;
    var diff = 0;
    for (var i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
    return diff === 0;
  }

  function view(bytes) { return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength); }

  function u32le(n) {
    var out = new Uint8Array(4);
    view(out).setUint32(0, n >>> 0, true);
    return out;
  }

  function readU32le(bytes, at) { return view(bytes).getUint32(at, true); }
  function readU16le(bytes, at) { return view(bytes).getUint16(at, true); }
  function readI16le(bytes, at) { return view(bytes).getInt16(at, true); }
  function utf8(text) { return new TextEncoder().encode(text); }

  // --- MeshCore's key handling ---

  var PUB_KEY_SIZE = 32;
  var CIPHER_KEY_SIZE = 16;
  var CIPHER_BLOCK_SIZE = 16;
  var CIPHER_MAC_SIZE = 2;
  var P = (BigInt(1) << BigInt(255)) - BigInt(19);

  function leToBig(bytes) {
    var n = BigInt(0);
    for (var i = bytes.length - 1; i >= 0; i--) n = (n << BigInt(8)) | BigInt(bytes[i]);
    return n;
  }

  function bigToLe(n, length) {
    var out = new Uint8Array(length);
    for (var i = 0; i < length; i++) { out[i] = Number(n & BigInt(0xFF)); n >>= BigInt(8); }
    return out;
  }

  function modPow(base, exp, mod) {
    var result = BigInt(1);
    var b = ((base % mod) + mod) % mod;
    var e = exp;
    while (e > BigInt(0)) {
      if (e & BigInt(1)) result = (result * b) % mod;
      b = (b * b) % mod;
      e >>= BigInt(1);
    }
    return result;
  }

  // montgomeryU = (1 + edwardsY) / (1 - edwardsY) mod p. The top bit of the
  // key (the sign of x) is ignored, as fe_frombytes does. A y of 1 gives 0,
  // as the firmware's fe_invert(0) does.
  function edwardsYToMontgomeryU(pubKey) {
    if (!pubKey || pubKey.length !== PUB_KEY_SIZE) throw new Error('a public key is 32 bytes');
    var one = BigInt(1);
    var y = (leToBig(pubKey) & ((one << BigInt(255)) - one)) % P;
    var inverse = modPow((one - y + P) % P, P - BigInt(2), P);
    return bigToLe(((one + y) * inverse) % P, 32);
  }

  // The clamp both keypair.c and key_exchange.c apply to the scalar.
  function clampScalar(first32) {
    var s = new Uint8Array(first32.subarray(0, 32));
    s[0] &= 248;
    s[31] &= 63;
    s[31] |= 64;
    return s;
  }

  function zeroPad(plain) {
    var rest = plain.length % CIPHER_BLOCK_SIZE;
    if (rest === 0) return plain;
    var out = new Uint8Array(plain.length + CIPHER_BLOCK_SIZE - rest);
    out.set(plain);
    return out;
  }

  // The two halves of a shared secret: from its bytes, or the key objects.
  function secretParts(secret) {
    // Bytes by ArrayBuffer.isView, not instanceof: a Uint8Array from another
    // realm is still bytes, never mistaken for a pair of key objects.
    if (ArrayBuffer.isView(secret)) {
      var b = new Uint8Array(secret.buffer, secret.byteOffset, secret.byteLength);
      if (b.length !== PUB_KEY_SIZE) throw new Error('a shared secret is 32 bytes');
      return { aes: b.subarray(0, CIPHER_KEY_SIZE), mac: b };
    }
    if (secret && secret.aes && secret.mac) return { aes: secret.aes, mac: secret.mac };
    throw new Error('a shared secret is 32 bytes');
  }

  function createMeshCrypto(provider) {
    // { seed, pubKey (32), prvKey (64, the firmware's format) }
    async function identityFromSeed(seed) {
      if (!seed || seed.length !== 32) throw new Error('a seed is 32 bytes');
      var hash = await provider.sha512(seed);
      var prvKey = concat(clampScalar(hash), hash.subarray(32, 64));
      var pubKey = await provider.ed25519PublicFromSeed(seed);
      return { seed: new Uint8Array(seed), pubKey: pubKey, prvKey: prvKey };
    }

    // A throwaway identity for one page's life (spec §10).
    async function newIdentity() {
      return identityFromSeed(await provider.randomBytes(32));
    }

    // LocalIdentity::calcSharedSecret
    async function sharedSecret(identity, peerPubKey) {
      return provider.x25519(clampScalar(identity.prvKey), edwardsYToMontgomeryU(peerPubKey));
    }

    // Utils::encryptThenMAC: AES-128-ECB with the first 16 bytes of the
    // secret, the last block zero-padded; then HMAC-SHA256 over the
    // ciphertext with all 32 bytes, cut to 2 bytes. Returns MAC | ciphertext.
    async function encryptThenMac(secret, plain) {
      var parts = secretParts(secret);
      var padded = zeroPad(plain);
      var cipher;
      try {
        cipher = await provider.aesEcbEncrypt(parts.aes, padded);
      } finally {
        // A padded copy is ours to wipe; plain is the caller's.
        if (padded !== plain) padded.fill(0);
      }
      var mac = await provider.hmacSha256(parts.mac, cipher);
      return concat(mac.subarray(0, CIPHER_MAC_SIZE), cipher);
    }

    // Utils::MACThenDecrypt. Returns the plaintext with its zero padding, or
    // null when the MAC does not match or the length is not whole blocks.
    async function macThenDecrypt(secret, macAndCipher) {
      var parts = secretParts(secret);
      if (!macAndCipher || macAndCipher.length <= CIPHER_MAC_SIZE) return null;
      var cipher = macAndCipher.subarray(CIPHER_MAC_SIZE);
      if (cipher.length % CIPHER_BLOCK_SIZE !== 0) return null;
      var mac = await provider.hmacSha256(parts.mac, cipher);
      if (!equal(mac.subarray(0, CIPHER_MAC_SIZE), macAndCipher.subarray(0, CIPHER_MAC_SIZE))) return null;
      return provider.aesEcbDecrypt(parts.aes, cipher);
    }

    async function sign(identity, message) {
      return provider.ed25519Sign(identity.seed, message);
    }

    return {
      identityFromSeed: identityFromSeed, newIdentity: newIdentity, sharedSecret: sharedSecret,
      encryptThenMac: encryptThenMac, macThenDecrypt: macThenDecrypt, sign: sign,
    };
  }

  // --- WebCrypto ---

  // DER wrappers for raw 32-byte private keys (RFC 8410).
  var PKCS8_ED25519 = fromHex('302e020100300506032b657004220420');
  var PKCS8_X25519 = fromHex('302e020100300506032b656e04220420');
  var ZERO_IV = new Uint8Array(16);
  var PAD_BLOCK = 0x10; // PKCS#7: a whole block of padding is sixteen 0x10 bytes

  function base64UrlToBytes(s) {
    var alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    var out = [];
    var bits = 0;
    var acc = 0;
    for (var i = 0; i < s.length; i++) {
      var v = alphabet.indexOf(s.charAt(i));
      if (v < 0) throw new Error('not base64url');
      acc = (acc << 6) | v;
      bits += 6;
      if (bits >= 8) {
        bits -= 8;
        out.push((acc >> bits) & 0xFF);
      }
    }
    return new Uint8Array(out);
  }

  // The primitives on a WebCrypto implementation (window.crypto, or Node's
  // globalThis.crypto). WebCrypto has no AES-ECB, so it is built from
  // AES-CBC with a zero IV.
  function webCryptoProvider(cryptoObj) {
    var subtle = cryptoObj.subtle;
    var CBC = { name: 'AES-CBC', iv: ZERO_IV };
    function u8(buf) { return new Uint8Array(buf); }
    // A key object (a phase 2 admin key, spec §10) is used as it is.
    function isBytes(k) { return ArrayBuffer.isView(k); }
    function aesKey(key16) {
      if (!isBytes(key16)) return Promise.resolve(key16);
      return subtle.importKey('raw', key16, { name: 'AES-CBC' }, false, ['encrypt', 'decrypt']);
    }
    async function encryptBlock(key, block) {
      // CBC with a zero IV over one block is ECB of that block; WebCrypto
      // adds a padding block, which is dropped.
      return u8(await subtle.encrypt(CBC, key, block)).subarray(0, 16);
    }
    function wholeBlocks(blocks) {
      if (blocks.length % 16 !== 0) throw new Error('AES-ECB needs whole blocks');
    }
    return {
      sha512: async function (data) { return u8(await subtle.digest('SHA-512', data)); },
      hmacSha256: async function (key, data) {
        var k = isBytes(key) ? await subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']) : key;
        return u8(await subtle.sign('HMAC', k, data));
      },
      aesEcbEncrypt: async function (key16, blocks) {
        wholeBlocks(blocks);
        var key = await aesKey(key16);
        var parts = [];
        for (var i = 0; i < blocks.length; i += 16) parts.push(encryptBlock(key, blocks.subarray(i, i + 16)));
        return concat.apply(null, await Promise.all(parts));
      },
      // One CBC decryption gives P_i = D(C_i) XOR C_(i-1), with C_0 the zero
      // IV, so ECB's D(C_i) is P_i XOR C_(i-1). WebCrypto insists on valid
      // padding, so one more block is appended that decrypts to a whole
      // padding block: E(C_n XOR 0x10…), since CBC XORs it with C_n again.
      aesEcbDecrypt: async function (key16, blocks) {
        wholeBlocks(blocks);
        if (blocks.length === 0) return new Uint8Array(0);
        var key = await aesKey(key16);
        var last = blocks.subarray(blocks.length - 16);
        var padIn = new Uint8Array(16);
        for (var i = 0; i < 16; i++) padIn[i] = last[i] ^ PAD_BLOCK;
        var pad = await encryptBlock(key, padIn);
        var out = u8(await subtle.decrypt(CBC, key, concat(blocks, pad)));
        if (out.length !== blocks.length) throw new Error('AES-ECB: unexpected length');
        for (var j = out.length - 1; j >= 16; j--) out[j] ^= blocks[j - 16];
        return out;
      },
      x25519: async function (scalar, u) {
        var priv = await subtle.importKey('pkcs8', concat(PKCS8_X25519, scalar), { name: 'X25519' }, false, ['deriveBits']);
        var pub = await subtle.importKey('raw', u, { name: 'X25519' }, false, []);
        return u8(await subtle.deriveBits({ name: 'X25519', public: pub }, priv, 256));
      },
      ed25519PublicFromSeed: async function (seed) {
        // Only the public half is read back; the key object is dropped.
        var k = await subtle.importKey('pkcs8', concat(PKCS8_ED25519, seed), { name: 'Ed25519' }, true, ['sign']);
        var jwk = await subtle.exportKey('jwk', k);
        return base64UrlToBytes(jwk.x);
      },
      ed25519Sign: async function (seed, message) {
        var k = await subtle.importKey('pkcs8', concat(PKCS8_ED25519, seed), { name: 'Ed25519' }, false, ['sign']);
        return u8(await subtle.sign({ name: 'Ed25519' }, k, message));
      },
      randomBytes: async function (n) { return cryptoObj.getRandomValues(new Uint8Array(n)); },
    };
  }

  // Firmware vectors (lib/ed25519 compiled natively for two fixed test
  // seeds; Utils::encryptThenMAC on a radio modem). Not anyone's keys.
  var SELF_TEST = {
    seedA: '0102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f20',
    pubA: '79b5562e8fe654f94078b112e8a98ba7901f853ae695bed7e0e3910bad049664',
    pubB: '4fd099ccd47d7893dfe9ec24414ecb0d9b5420232aad30d91c465be33cbe65c4',
    secret: '38d50ba39c5900d955d3ce5f164d5add3245956677ce46631f114dfb8c79a724',
    sealKey: '000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f',
    plain: '01080f161d242b323940474e555c636a71',
    sealed: 'ecf8da434aa5b8085c419eba7ab2d14a4977ed7e83c33b0988a859f99a9b03f2a84a',
  };

  // Whether this browser can do everything the gateway needs, checked
  // against the firmware's own vectors rather than by feature names: some
  // browsers list Ed25519 or X25519 and still refuse PKCS#8 or raw keys.
  async function selfTest(cryptoObj) {
    try {
      if (!cryptoObj || !cryptoObj.subtle || typeof BigInt !== 'function') return false;
      var mc = createMeshCrypto(webCryptoProvider(cryptoObj));
      var a = await mc.identityFromSeed(fromHex(SELF_TEST.seedA));
      if (toHex(a.pubKey) !== SELF_TEST.pubA) return false;
      if (toHex(await mc.sharedSecret(a, fromHex(SELF_TEST.pubB))) !== SELF_TEST.secret) return false;
      var sealed = await mc.encryptThenMac(fromHex(SELF_TEST.sealKey), fromHex(SELF_TEST.plain));
      if (toHex(sealed) !== SELF_TEST.sealed) return false;
      var opened = await mc.macThenDecrypt(fromHex(SELF_TEST.sealKey), sealed);
      // The whole opened text, padding included, must come back.
      return !!opened && toHex(opened) === toHex(zeroPad(fromHex(SELF_TEST.plain)));
    } catch (e) {
      return false;
    }
  }

  var api = {
    PUB_KEY_SIZE: PUB_KEY_SIZE, CIPHER_KEY_SIZE: CIPHER_KEY_SIZE,
    CIPHER_BLOCK_SIZE: CIPHER_BLOCK_SIZE, CIPHER_MAC_SIZE: CIPHER_MAC_SIZE,
    concat: concat, toHex: toHex, fromHex: fromHex, equal: equal, u32le: u32le,
    readU32le: readU32le, readU16le: readU16le, readI16le: readI16le, utf8: utf8,
    createMeshCrypto: createMeshCrypto, edwardsYToMontgomeryU: edwardsYToMontgomeryU,
    clampScalar: clampScalar, zeroPad: zeroPad, base64UrlToBytes: base64UrlToBytes,
    webCryptoProvider: webCryptoProvider, selfTest: selfTest, PKCS8_X25519: PKCS8_X25519,
  };

  if (typeof window !== 'undefined') {
    window.MeshCrypto = api;
  } else if (typeof module !== 'undefined') {
    module.exports = api;
  }
})();
