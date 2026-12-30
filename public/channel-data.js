/* channel-data.js — what a channel data packet (GRP_DATA) holds (#1986).
 *
 * Reads only the fields the decoder already stores in decoded_json:
 * decryptionStatus, dataType, dataLen and decryptedBlob (hex). It decodes
 * no picture; it names the packet:
 *
 *   'Picture'       a whole, valid MCOimg envelope (data type 0x0120,
 *                   subtype 1), whatever its revision;
 *   an app name     a readable envelope whose data type the firmware's
 *                   docs/number_allocations.md allocates to an app;
 *   'Channel Data'  anything else: a channel this server cannot read, a
 *                   damaged envelope, a reserved, test or unallocated type.
 *
 * A GRP_DATA envelope carries only a 2-byte MAC, so a wrong key matches by
 * chance now and then and "decrypts" to noise. Noise is never given an app
 * name outside the firmware table, and never called a picture unless every
 * layer of the envelope checks out.
 *
 * MCO Advanced envelope (HDDen/meshcore-open docs/CHANNEL_APP_DATA.md):
 *   senderNameLength (varuint, LEB128) | senderName (UTF-8) | payload
 * payload byte 0 = (subtype << 4) | revision; MCOimg is subtype 1. Revision 4
 * is an im4 drawing, 3 an im3 picture, others a revision without a decoder.
 *
 * Every value read from the blob is untrusted: callers write the sender
 * name with textContent or escapeHtml, never as HTML.
 */
(function (root) {
  'use strict';

  var PAYLOAD_GRP_DATA = 6;
  var MCO_ADVANCED = 0x0120;
  var MCOIMG_SUBTYPE = 1;
  var MAX_VARUINT_BYTES = 5;   // as the reference decoders
  // firmware MAX_GROUP_DATA_LENGTH is 165; the companion frame allows 167.
  var MAX_PICTURE_BLOB = 167;
  // Shortest payloads the image text detectors accept: an im3 payload is
  // Base91-encoded whole (>= 6 chars, 5 bytes), an im4 payload without its
  // first byte (>= 5 chars, 4 bytes).
  var MIN_IM3_PAYLOAD = 5;
  var MIN_IM4_PAYLOAD = 5;
  var MIN_OTHER_PAYLOAD = 2;

  var LABEL_PICTURE = 'Picture';
  var LABEL_DATA = 'Channel Data';

  // firmware docs/number_allocations.md "Group Data Types" (MeshCore commit
  // 0ec9083). [first, last, app]. 0000-00FF (internal) and FF00-FFFF
  // (testing/dev) are not apps.
  var APP_RANGES = [
    [0x0100, 0x0100, 'MeshCore Open'],
    [0x0110, 0x011F, 'Ripple'],
    [0x0120, 0x0120, 'MCO Advanced'],
    [0x0130, 0x013F, 'StreamSensor'],
    [0x0140, 0x0140, 'Nelos'],
    [0x0150, 0x0150, 'Road Events'],
    [0x0160, 0x0160, 'Knit'],
    [0x0170, 0x0170, 'MeshTrax'],
    [0x0180, 0x0180, 'meshseq'],
    [0x0190, 0x0190, 'Meshage']
  ];

  // A hex digit's value, or -1.
  function nibble(c) {
    if (c >= 48 && c <= 57) return c - 48;   // 0-9
    if (c >= 97 && c <= 102) return c - 87;  // a-f
    if (c >= 65 && c <= 70) return c - 55;   // A-F
    return -1;
  }

  function appName(dataType) {
    for (var i = 0; i < APP_RANGES.length; i++) {
      if (dataType >= APP_RANGES[i][0] && dataType <= APP_RANGES[i][1]) return APP_RANGES[i][2];
    }
    return null;
  }

  function parse(decoded) {
    if (typeof decoded !== 'string') return decoded;
    try { return JSON.parse(decoded); } catch (e) { return null; }
  }

  function isGrpData(d) { return !!d && typeof d === 'object' && d.type === 'GRP_DATA'; }

  // A decrypted envelope whose header parsed and whose blob is exactly
  // dataLen bytes of hex. Returns { dataType, hex, blob: number[] } or null.
  function readEnvelope(d) {
    if (!isGrpData(d) || d.decryptionStatus !== 'decrypted' || d.error) return null;
    var dt = d.dataType;
    if (typeof dt !== 'number' || dt % 1 !== 0 || dt < 0 || dt > 0xFFFF) return null;
    var hex = d.decryptedBlob == null ? '' : d.decryptedBlob;
    if (typeof hex !== 'string' || hex.length % 2 !== 0) return null;
    var len = hex.length / 2;
    if (Number(d.dataLen) !== len) return null;
    var blob = new Array(len);
    for (var i = 0; i < len; i++) {
      var hi = nibble(hex.charCodeAt(2 * i)), lo = nibble(hex.charCodeAt(2 * i + 1));
      if (hi < 0 || lo < 0) return null;
      blob[i] = hi * 16 + lo;
    }
    return { dataType: dt, hex: hex, blob: blob };
  }

  // One parse per decoded object: the Packets page keeps its parsed
  // decoded_json per row, so a re-render reads the memo (WeakMap, so the
  // memo goes with the row). A string is parsed every time.
  var memo = typeof WeakMap === 'function' ? new WeakMap() : null;
  function analyse(decoded) {
    var d = parse(decoded);
    if (!isGrpData(d)) return null;
    if (memo && memo.has(d)) return memo.get(d);
    var env = readEnvelope(d);
    var out = { env: env, pic: env ? readPicture(env) : null };
    if (memo) memo.set(d, out);
    return out;
  }

  function envelope(decoded) {
    var a = analyse(decoded);
    return a && a.env ? { dataType: a.env.dataType, blob: a.env.blob.slice() } : null;
  }

  function readable(decoded) { var a = analyse(decoded); return !!(a && a.env); }

  // Unsigned LEB128, at most MAX_VARUINT_BYTES, minimal (a last group of
  // zero after the first byte is refused, as MeshCore Open does).
  function readVaruint(b) {
    var value = 0;
    for (var i = 0; i < b.length && i < MAX_VARUINT_BYTES; i++) {
      var group = b[i] & 0x7f;
      value += group * Math.pow(2, 7 * i);
      if ((b[i] & 0x80) === 0) {
        if (i > 0 && group === 0) return null;
        return { value: value, size: i + 1 };
      }
    }
    return null;
  }

  // Strict UTF-8 (no overlongs, surrogates or values past U+10FFFF), as
  // TextDecoder('utf-8', { fatal: true }) and Go's utf8.Valid.
  function utf8Decode(b, start, end) {
    var out = '';
    var i = start;
    while (i < end) {
      var c = b[i];
      var n, cp, min;
      if (c < 0x80) { out += String.fromCharCode(c); i++; continue; }
      if (c >= 0xC2 && c <= 0xDF) { n = 1; cp = c & 0x1F; min = 0x80; }
      else if (c >= 0xE0 && c <= 0xEF) { n = 2; cp = c & 0x0F; min = 0x800; }
      else if (c >= 0xF0 && c <= 0xF4) { n = 3; cp = c & 0x07; min = 0x10000; }
      else return null;
      if (i + n >= end) return null;
      for (var k = 1; k <= n; k++) {
        var cc = b[i + k];
        if ((cc & 0xC0) !== 0x80) return null;
        cp = cp * 64 + (cc & 0x3F);
      }
      if (cp < min || cp > 0x10FFFF || (cp >= 0xD800 && cp <= 0xDFFF)) return null;
      out += String.fromCodePoint(cp);
      i += n + 1;
    }
    return out;
  }

  function readPicture(env) {
    if (env.dataType !== MCO_ADVANCED) return null;
    var b = env.blob;
    if (b.length === 0 || b.length > MAX_PICTURE_BLOB) return null;
    var v = readVaruint(b);
    if (!v) return null;
    var nameEnd = v.size + v.value;
    if (nameEnd > b.length - MIN_OTHER_PAYLOAD) return null;
    var sender = utf8Decode(b, v.size, nameEnd);
    if (sender === null) return null;
    var head = b[nameEnd];
    if ((head >> 4) !== MCOIMG_SUBTYPE) return null;
    var revision = head & 0x0f;
    var payloadBytes = b.length - nameEnd;
    var min = revision === 4 ? MIN_IM4_PAYLOAD : revision === 3 ? MIN_IM3_PAYLOAD : MIN_OTHER_PAYLOAD;
    if (payloadBytes < min) return null;
    return {
      sender: sender,
      revision: revision,
      format: 'im' + revision,
      supported: revision === 3 || revision === 4,
      payloadHex: env.hex.slice(nameEnd * 2).toLowerCase(),
      payloadBytes: payloadBytes
    };
  }

  /**
   * A valid MCOimg picture envelope → { sender, revision, format ('im3',
   * 'im4', 'imN'), supported, payloadHex, payloadBytes } or null.
   */
  function picture(decoded) {
    var a = analyse(decoded);
    if (!a || !a.pic) return null;
    var p = a.pic;
    return { sender: p.sender, revision: p.revision, format: p.format, supported: p.supported, payloadHex: p.payloadHex, payloadBytes: p.payloadBytes };
  }

  /** Name of a GRP_DATA packet from its decoded payload; null for other types. */
  function label(decoded) {
    var a = analyse(decoded);
    if (!a) return null;
    if (a.pic) return LABEL_PICTURE;
    return (a.env && appName(a.env.dataType)) || LABEL_DATA;
  }

  /**
   * Name for a packet row: GRP_DATA by its content (decoded may be missing),
   * null for every other payload type, so callers keep their own label.
   */
  function typeLabel(payloadType, decoded) {
    if (Number(payloadType) !== PAYLOAD_GRP_DATA) return null;
    return label(decoded) || LABEL_DATA;
  }

  var api = {
    appName: appName,
    envelope: envelope,
    readable: readable,
    picture: picture,
    label: label,
    typeLabel: typeLabel,
    LABEL_PICTURE: LABEL_PICTURE,
    LABEL_DATA: LABEL_DATA,
    APP_NAMES: APP_RANGES.map(function (r) { return r[2]; })
  };
  if (root) root.ChannelData = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : null);
