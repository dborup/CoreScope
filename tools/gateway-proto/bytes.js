/* === CoreScope — tools/gateway-proto/bytes.js === */
'use strict';

// Byte helpers on plain Uint8Array (a Node Buffer is one too). The one
// implementation lives in public/mesh-crypto.js, which the browser uses.

const mc = require('../../public/mesh-crypto.js');

module.exports = {
  concat: mc.concat, toHex: mc.toHex, fromHex: mc.fromHex, equal: mc.equal, u32le: mc.u32le,
  readU32le: mc.readU32le, readU16le: mc.readU16le, readI16le: mc.readI16le, utf8: mc.utf8,
};
