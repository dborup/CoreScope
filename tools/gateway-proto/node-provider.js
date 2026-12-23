/* === CoreScope — tools/gateway-proto/node-provider.js === */
'use strict';

// The primitives mc-crypto.js needs, on Node's built-in crypto. Every
// function is async so a WebCrypto provider can take its place unchanged.

const crypto = require('crypto');

// DER wrappers for raw 32-byte keys (RFC 8410).
const PKCS8_ED25519 = Buffer.from('302e020100300506032b657004220420', 'hex');
const PKCS8_X25519 = Buffer.from('302e020100300506032b656e04220420', 'hex');
const SPKI_X25519 = Buffer.from('302a300506032b656e032100', 'hex');

function u8(buf) { return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength); }

function ed25519Private(seed) {
  return crypto.createPrivateKey({ key: Buffer.concat([PKCS8_ED25519, Buffer.from(seed)]), format: 'der', type: 'pkcs8' });
}

function aesEcb(make, key16, blocks) {
  if (blocks.length % 16 !== 0) throw new Error('AES-ECB needs whole blocks');
  const c = make('aes-128-ecb', Buffer.from(key16), null);
  c.setAutoPadding(false);
  return u8(Buffer.concat([c.update(Buffer.from(blocks)), c.final()]));
}

module.exports = {
  sha512: async function (data) {
    return u8(crypto.createHash('sha512').update(Buffer.from(data)).digest());
  },
  hmacSha256: async function (key, data) {
    return u8(crypto.createHmac('sha256', Buffer.from(key)).update(Buffer.from(data)).digest());
  },
  aesEcbEncrypt: async function (key16, blocks) { return aesEcb(crypto.createCipheriv, key16, blocks); },
  aesEcbDecrypt: async function (key16, blocks) { return aesEcb(crypto.createDecipheriv, key16, blocks); },
  x25519: async function (scalar, u) {
    const privateKey = crypto.createPrivateKey({ key: Buffer.concat([PKCS8_X25519, Buffer.from(scalar)]), format: 'der', type: 'pkcs8' });
    const publicKey = crypto.createPublicKey({ key: Buffer.concat([SPKI_X25519, Buffer.from(u)]), format: 'der', type: 'spki' });
    return u8(crypto.diffieHellman({ privateKey: privateKey, publicKey: publicKey }));
  },
  ed25519PublicFromSeed: async function (seed) {
    const spki = crypto.createPublicKey(ed25519Private(seed)).export({ format: 'der', type: 'spki' });
    return u8(spki.subarray(spki.length - 32));
  },
  ed25519Sign: async function (seed, message) {
    return u8(crypto.sign(null, Buffer.from(message), ed25519Private(seed)));
  },
  randomBytes: async function (n) { return u8(crypto.randomBytes(n)); },
};
