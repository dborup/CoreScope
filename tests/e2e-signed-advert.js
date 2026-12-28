'use strict';
const crypto = require('crypto');

// advertHex builds a signed FLOOD advert as the firmware does (the same
// layout as the ingestor's buildAdvertHex test helper): header 0x11, no
// path, then pubkey, timestamp (LE), the signature over pubkey + timestamp
// + appdata, and the appdata (repeater flags with a position, the name).
function advertHex(key, ts, lat, lon, name) {
  const pos = Buffer.alloc(8);
  pos.writeInt32LE(Math.round(lat * 1e6), 0);
  pos.writeInt32LE(Math.round(lon * 1e6), 4);
  const appdata = Buffer.concat([Buffer.from([0x02 | 0x10 | 0x80]), pos, Buffer.from(name, 'utf8')]);
  const t = Buffer.alloc(4);
  t.writeUInt32LE(ts, 0);
  const sig = crypto.sign(null, Buffer.concat([key.pub, t, appdata]), key.privateKey);
  return Buffer.concat([Buffer.from([0x11, 0x00]), key.pub, t, sig, appdata]).toString('hex');
}

module.exports = { advertHex };
