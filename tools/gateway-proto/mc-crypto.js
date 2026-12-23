/* === CoreScope — tools/gateway-proto/mc-crypto.js === */
'use strict';

// MeshCore's cryptography, as the firmware does it, with the primitives
// injected (see public/mesh-crypto.js for the provider interface and the
// firmware sources it follows). The one implementation lives there and runs
// in the browser on WebCrypto; the prototype runs it on Node's crypto
// (node-provider.js).

const mc = require('../../public/mesh-crypto.js');

module.exports = {
  PUB_KEY_SIZE: mc.PUB_KEY_SIZE, CIPHER_KEY_SIZE: mc.CIPHER_KEY_SIZE,
  CIPHER_BLOCK_SIZE: mc.CIPHER_BLOCK_SIZE, CIPHER_MAC_SIZE: mc.CIPHER_MAC_SIZE,
  createMeshCrypto: mc.createMeshCrypto, edwardsYToMontgomeryU: mc.edwardsYToMontgomeryU,
  clampScalar: mc.clampScalar, zeroPad: mc.zeroPad,
};
