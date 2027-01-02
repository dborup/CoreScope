/**
 * channel-picture.js: small pictures in Channels (#1986).
 *
 * MeshCore Open sends a small picture (MCOimg) to a channel in one of two
 * ways: as channel text, "im4:" or "im3:" + Base91, or as channel data
 * (GRP_DATA, data type 0x0120), which the server lists as a message whose
 * text is the same "im4:…" (cmd/server/channel_picture.go) and which this
 * file turns into one on the live feed. Either way the page shows the
 * message with a "Show picture" button; nothing is drawn before the reader
 * presses it.
 *
 * The decoder is MeshMonitor's, vendored unmodified (VENDOR_FILE). It is
 * loaded from this server on the first press only, and never while
 * channelPictures.enabled is false (window.MC_CHANNEL_PICTURES, roles.js).
 * In front of it this file keeps its own limits (LIMITS, V4_LIMITS): text
 * length, payload size, width x height, one picture decoded at a time and
 * a bounded cache. Everything in a picture is untrusted: it is drawn on a
 * canvas, its words go into aria-label with setAttribute, and nothing from
 * it is written as HTML. "im:" (MCOimg v0-v2) and revisions without a
 * decoder show "Unsupported picture format"; a picture the decoder refuses
 * shows "Damaged picture"; both keep the original text one press away.
 *
 * #2057: under the picture the page says what it is and what it costs:
 * "41 bytes (IM4)" before a press, "16 × 16 pixels · 3 colours · 41 bytes
 * (IM4)" once drawn (the colours are counted from the decoder's own paint
 * calls, see v4Colours), then "On the air: 89 bytes, about 0.9 s each time
 * it is sent on" from the message's airBytes and the server's airtime table
 * (window.MC_FRAME_AIRTIME_MS, /api/config/client frameAirtimeMs: the page
 * has no airtime formula of its own), and "Sent more than once, first
 * <date time>" when the very same packet was heard again much later
 * (RESENT_AFTER_MS). Only numbers and the page's own words are written.
 *
 * Exposes window.ChannelPicture (and module.exports for the unit tests).
 */
(function (root) {
  'use strict';

  // The one script this page adds from code. test-issue-336-external-asset-
  // pinning.js checks that it is this vendored, same-origin file and that
  // VENDOR_INTEGRITY is its sha384 (docs/browser-dependencies.md).
  // Licences: the file is MeshMonitor's (BSD 3-Clause, LICENSE) with code
  // from meshcore-open (MIT, LICENSE-meshcore-open), both served from the
  // same folder; the server names them in a Link rel="license" header on
  // the file itself (cmd/server/main.go, vendorLicenseLinks).
  var VENDOR_FILE = 'vendor/mcoimg-meshmonitor-46a0d4b/mcoimg-meshmonitor.global.js';
  var VENDOR_INTEGRITY = 'sha384-9rU53jiZBOKICS/Jgl11UjAyKy7sEXk3DDAJVCy+eXDLolr3YHx+Hjq40PAuFSq0';

  var LIMITS = Object.freeze({
    maxText: 512,       // characters of picture text
    maxBytes: 167,      // payload bytes (the companion frame's group data limit)
    maxSide: 256,       // width and height
    maxPixels: 65536,   // width x height
    cache: 24,          // decoded pictures kept
    shown: 200,         // shown pictures remembered across re-renders
    displayMax: 192     // CSS pixels, the longer side
  });

  // Tighter than the decoder's own (MCO_V4_DEFAULT_LIMITS); 167 bytes cannot
  // hold more than this of anything real.
  var V4_LIMITS = Object.freeze({
    maxFigures: 1024,
    maxGroupDepth: 8,
    maxPathPoints: 4096,
    maxRasterLayers: 8,
    maxRasterPixels: 65536,
    maxTextCodePoints: 512
  });

  var MIN_BASE91 = { 3: 6, 4: 5 }; // the reference detectors' shortest texts
  var MIN_BASE91_REVISION = 3;     // another revision: 2 payload bytes, as the envelope rule
  var MIN_BASE91_OLD = 8;          // "im:" without a revision: real ones are long

  var LABEL_SHOW = 'Show picture';
  var LABEL_HIDE = 'Hide';
  var LABEL_UNSUPPORTED = 'Unsupported picture format';
  var LABEL_DAMAGED = 'Damaged picture';
  var LABEL_NO_DECODER = 'The picture viewer did not load. Press Show picture to try again.';
  var LABEL_ORIGINAL = 'Show original text';
  var LABEL_ORIGINAL_HIDE = 'Hide original text';
  var LABEL_COST = 'What does it cost?';
  var COST_HREF = '#/tools/message-cost';

  // #2057: a packet heard again more than this long after its first
  // reception was sent again (its "heard" count holds both sendings), not
  // passed on by the mesh. A flood copy is late by at most the repeaters'
  // delays: per hop a random retransmit delay of up to 5 x airtime x
  // txdelay (at most 2.0: firmware examples/simple_repeater/MyMesh.cpp
  // getRetransmitDelay, CommonCLI.cpp constrain), a receive delay of up to
  // (rxdelay^0.85 - 1) x airtime (rxdelay at most 20: calcRxDelay) and a
  // channel-busy wait of up to 4 s (Dispatcher::getCADFailMaxDuration). For
  // the longest frame (255 bytes, about 1.5 s at the EU preset) that is
  // about 37 s a hop, and a path holds at most 64 hops (MAX_PATH_SIZE):
  // about 40 minutes in the very worst case. An hour is past that.
  var RESENT_AFTER_MS = 60 * 60 * 1000;

  var ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789!#$%&()*+,./:;<=>?@[]^_`{|}~"';
  var DECODE_TABLE = (function () {
    var t = new Array(128);
    for (var i = 0; i < 128; i++) t[i] = -1;
    for (var j = 0; j < ALPHABET.length; j++) t[ALPHABET.charCodeAt(j)] = j;
    return t;
  })();
  var TEXT_RE = /^im([0-9]{0,2}):([A-Za-z0-9!#$%&()*+,./:;<=>?@[\]^_`{|}~"]+)$/;

  function enabled() { return root.MC_CHANNEL_PICTURES === true; }

  /** basE91 with the MCOimg alphabet: bytes (array-like) -> string. */
  function base91Encode(data) {
    var queue = 0, bits = 0, out = '';
    for (var i = 0; i < data.length; i++) {
      queue |= (data[i] & 255) << bits;
      bits += 8;
      if (bits > 13) {
        var v = queue & 8191;
        if (v > 88) { queue >>>= 13; bits -= 13; } else { v = queue & 16383; queue >>>= 14; bits -= 14; }
        out += ALPHABET[v % 91] + ALPHABET[Math.floor(v / 91)];
      }
    }
    if (bits > 0) {
      out += ALPHABET[queue % 91];
      if (bits > 7 || queue > 90) out += ALPHABET[Math.floor(queue / 91)];
    }
    return out;
  }

  /** basE91 string -> number[], or null on a character outside the alphabet. */
  function base91Decode(s) {
    var queue = 0, bits = 0, v = -1, out = [];
    for (var i = 0; i < s.length; i++) {
      var c = s.charCodeAt(i);
      var d = c < 128 ? DECODE_TABLE[c] : -1;
      if (d < 0) return null;
      if (v < 0) { v = d; continue; }
      v += d * 91;
      queue |= v << bits;
      bits += (v & 8191) > 88 ? 13 : 14;
      do { out.push(queue & 255); queue >>>= 8; bits -= 8; } while (bits > 7);
      v = -1;
    }
    if (v >= 0) out.push((queue | (v << bits)) & 255);
    return out;
  }

  /**
   * A picture text -> { format ('im3', 'im4', 'im', 'imN'), revision (a
   * number, or null for 'im'), supported, text, bytes (payload size),
   * overLimit } or null for anything else. Strict: the whole text, no
   * spaces, Base91 only, at most LIMITS.maxText characters.
   */
  function detect(text) {
    if (typeof text !== 'string' || text.length > LIMITS.maxText || text.charCodeAt(0) !== 105) return null;
    var m = TEXT_RE.exec(text);
    if (!m) return null;
    var rev = m[1] === '' ? null : Number(m[1]);
    var body = m[2];
    var min = rev == null ? MIN_BASE91_OLD : (MIN_BASE91[rev] || MIN_BASE91_REVISION);
    if (body.length < min) return null;
    var supported = rev === 3 || rev === 4;
    var decoded = base91Decode(body);
    if (!decoded) return null;
    // im4's text leaves out the subtype/revision byte; every other carries it.
    var bytes = rev === 4 ? decoded.length + 1 : decoded.length;
    return {
      format: 'im' + (rev == null ? '' : rev),
      revision: rev,
      supported: supported,
      text: text,
      bytes: bytes,
      overLimit: bytes > LIMITS.maxBytes
    };
  }

  /**
   * The channel list preview of a last message: 'Picture' or null. The
   * same strict rule as the message (detect), so text that only starts
   * like a picture text stays text.
   */
  function previewLabel(text) {
    return enabled() && detect(text) ? 'Picture' : null;
  }

  // The ingestor's channel casing (cmd/ingestor/decoder.go): a text
  // message's "public" is "Public"; GRP_DATA keeps the key's name.
  function channelName(name) {
    return typeof name === 'string' && name.toLowerCase() === 'public' ? 'Public' : name;
  }

  /**
   * A GRP_DATA decoded payload -> { channel, sender, text } as a channel
   * text message would carry it, or null (not a whole, valid picture
   * envelope, or no channel name). Uses channel-data.js's envelope rule.
   */
  function fromGrpData(payload) {
    var CD = root.ChannelData;
    if (!CD || !payload || !payload.channel) return null;
    var pic = CD.picture(payload);
    if (!pic) return null;
    var bytes = [];
    for (var i = 0; i < pic.payloadHex.length; i += 2) bytes.push(parseInt(pic.payloadHex.substr(i, 2), 16));
    var text = pic.revision === 4
      ? 'im4:' + base91Encode(bytes.slice(1))
      : 'im' + pic.revision + ':' + base91Encode(bytes);
    return { channel: channelName(payload.channel), sender: pic.sender, text: text };
  }

  /**
   * Live feed pre-pass: a GRP_DATA picture packet becomes a copy that
   * reads like a channel text message (payload channel, sender, text) and
   * is marked _channelPicture; everything else passes through unchanged.
   * The original objects are never changed (other listeners share them).
   */
  function rewriteWSBatch(msgs) {
    if (!enabled() || !Array.isArray(msgs)) return msgs;
    var out = msgs;
    for (var i = 0; i < msgs.length; i++) {
      var m = msgs[i];
      var d = m && m.type === 'packet' && m.data && m.data.decoded;
      if (!d || !d.header || d.header.payloadTypeName !== 'GRP_DATA') continue;
      var p = fromGrpData(d.payload);
      if (!p) continue;
      if (out === msgs) out = msgs.slice();
      var payload = Object.assign({}, d.payload, { channel: p.channel, sender: p.sender, text: p.text });
      var decoded = Object.assign({}, d, { payload: payload });
      out[i] = Object.assign({}, m, { data: Object.assign({}, m.data, { decoded: decoded }), _channelPicture: true });
    }
    return out;
  }

  // ---- state -------------------------------------------------------------

  var registry = new Map();  // key -> { info, sender }, the rendered pictures
  var shown = new Set();     // keys the reader opened, kept across re-renders
  var drawn = new Map();     // key -> its drawn box (canvas and Hide), only for keys in shown
  var pending = new WeakMap(); // block element -> the press being decoded
  var opening = new Set();   // keys pressed and still decoding (a re-render picks them up)
  var cache = new Map();     // text -> Promise of a decoded picture (LRU)
  var epoch = 0;             // bumped by reset(): a decode started before it draws nothing
  var queue = Promise.resolve();
  var loading = null;        // the decoder's script, once asked for
  var stats = { loads: 0, decodes: 0 };

  function escapeHtml(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function bytesLabel(n) { return n + (n === 1 ? ' byte' : ' bytes'); }

  /** "41 bytes (IM4)": what a picture is before it is decoded. */
  function sizeLabel(info) { return bytesLabel(info.bytes) + ' (' + info.format.toUpperCase() + ')'; }

  function countLabel(n, one, many) { return n + ' ' + (n === 1 ? one : many); }

  function isCount(n) { return typeof n === 'number' && isFinite(n) && n >= 0 && Math.floor(n) === n; }

  /** "16 × 16 pixels · 3 colours · 41 bytes (IM4)": once decoded. */
  function detailsText(info, pic) {
    var parts = [pic.width + ' × ' + pic.height + ' pixels'];
    if (isCount(pic.colours)) parts.push(countLabel(pic.colours, 'colour', 'colours'));
    parts.push(sizeLabel(info));
    return parts.join(' · ');
  }

  /** Airtime in ms -> "0.9 s": one decimal below 10 s, whole seconds above. */
  function airtimeText(ms) {
    var sec = ms / 1000;
    if (sec >= 10) return Math.round(sec) + ' s';
    var one = sec.toFixed(1);
    return (one === '0.0' ? sec.toFixed(2) : one) + ' s';
  }

  /** The time on air of one transmission of n bytes, from the server's table, or null. */
  function frameAirtimeMs(n) {
    var t = root.MC_FRAME_AIRTIME_MS;
    if (!Array.isArray(t) || !(n >= 0 && n < t.length)) return null;
    var ms = t[n];
    return typeof ms === 'number' && isFinite(ms) && ms > 0 ? ms : null;
  }

  function parseTime(v) {
    if (typeof v !== 'string' || !v) return null;
    var ms = Date.parse(v);
    return isFinite(ms) ? ms : null;
  }

  /**
   * The first reception of a packet heard again more than RESENT_AFTER_MS
   * after it (a Date), or null. Only the one packet's own times count:
   * pictures are never compared with each other.
   */
  function resentFirst(firstSeen, lastHeard) {
    var a = parseTime(firstSeen), b = parseTime(lastHeard);
    return a != null && b != null && b - a > RESENT_AFTER_MS ? new Date(a) : null;
  }

  function dateTimeText(d) {
    return d.toLocaleDateString() + ' ' + d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }

  /**
   * The lines under a picture: what it costs on the air and, when it was,
   * that it was sent more than once. facts: { airBytes, firstSeen,
   * lastHeard } (each optional). Numbers and the page's own words only.
   */
  function factsHtml(facts) {
    facts = facts || {};
    var out = '';
    // #2067: what it cost in all, at least, in place of the cost of one
    // sending; the frame's bytes move to the size line (airSuffix).
    var MA = root.MessageAirtime;
    var fig = MA && facts.airtime ? facts.airtime : null;
    if (fig) {
      out += MA.pictureHtml(fig);
    } else if (isCount(facts.airBytes) && facts.airBytes > 0) {
      var ms = frameAirtimeMs(facts.airBytes);
      var line = 'On the air: ' + bytesLabel(facts.airBytes) + (ms != null ? ', about ' + airtimeText(ms) + ' each time it is sent on' : '');
      out += '<div class="ch-pic-facts">' + escapeHtml(line) + ' · <a href="' + COST_HREF + '" class="ch-pic-cost">' + LABEL_COST + '</a></div>';
    }
    var first = resentFirst(facts.firstSeen, facts.lastHeard);
    if (first) out += '<div class="ch-pic-facts">' + escapeHtml('Sent more than once, first ' + dateTimeText(first)) + '</div>';
    return out;
  }

  /**
   * A live packet (a WebSocket message's data) -> the facts of factsHtml:
   * its frame's length, its first reception and this reception.
   */
  function factsFromWS(data) {
    data = data || {};
    var pkt = data.packet || {};
    var raw = typeof data.raw_hex === 'string' ? data.raw_hex : pkt.raw_hex;
    var air = typeof raw === 'string' && raw.length > 0 && raw.length % 2 === 0 && /^[0-9a-fA-F]+$/.test(raw) ? raw.length / 2 : null;
    var str = function (v) { return typeof v === 'string' && v ? v : null; };
    return {
      airBytes: air,
      firstSeen: str(data.first_seen) || str(pkt.first_seen),
      lastHeard: str(pkt.observation_timestamp) || str(data.observation_timestamp)
    };
  }

  /**
   * #2067: " · 89 bytes on the air" after the size, while the line under
   * the picture gives its airtime in all instead of the cost of one sending.
   * Its own span (.ch-pic-air): on a phone it does not fit on that line and
   * is left out (style.css).
   */
  function airSuffix(facts) {
    return facts && facts.airtime && isCount(facts.airBytes) && facts.airBytes > 0 ? ' · ' + bytesLabel(facts.airBytes) + ' on the air' : '';
  }

  function airSpan(d, air) {
    var span = d.createElement('span');
    span.className = 'ch-pic-air';
    span.textContent = air;
    return span;
  }

  /**
   * #2067: block el's lines again for facts (a reception added repeaters):
   * nothing else in the block is touched, so a drawn picture stays drawn.
   */
  function updateFacts(el, facts) {
    var box = el && el.querySelector(':scope > .ch-pic-lines');
    if (box) box.innerHTML = factsHtml(facts);
  }

  /** Start of a render of the message list: forget the old blocks. */
  function beginRender() { registry.clear(); }

  /** Forget everything the reader opened (another channel). */
  function reset() { epoch++; registry.clear(); shown.clear(); drawn.clear(); opening.clear(); }

  function forget(key) { shown.delete(key); drawn.delete(key); }

  function remember(key, box) {
    shown.delete(key);
    shown.add(key); // most recent last
    drawn.set(key, box);
    while (shown.size > LIMITS.shown) forget(shown.values().next().value);
  }

  /**
   * The bubble of a picture message, before any press. Only the format,
   * the size and the original text (escaped, hidden) are written; key is
   * the message's own id (packet hash), escaped.
   */
  function blockHtml(info, key, sender, facts) {
    // Two messages with one key stay two blocks: each press opens only its own.
    var base = key;
    for (var n = 2; registry.has(key); n++) key = base + '~' + n;
    var air = airSuffix(facts);
    registry.set(key, { info: info, sender: sender || '', air: air });
    var size = '<span class="ch-pic-size">' + escapeHtml(sizeLabel(info)) + (air ? '<span class="ch-pic-air">' + escapeHtml(air) + '</span>' : '') + '</span>';
    var lines = '<div class="ch-pic-lines">' + factsHtml(facts) + '</div>';
    // The original text: offered at once for a format without a decoder,
    // for a picture only once it turns out damaged (showDamaged).
    var orig = '<button type="button" class="ch-pic-btn ch-pic-orig-btn" data-ch-pic-orig aria-expanded="false"' + (info.supported ? ' hidden' : '') + '>' + LABEL_ORIGINAL + '</button>' +
      '<code class="ch-pic-orig" hidden>' + escapeHtml(info.text) + '</code>';
    if (!info.supported) {
      return '<div class="ch-pic ch-pic-unsupported" data-ch-pic="' + escapeHtml(key) + '">' +
        '<span class="ch-pic-note">' + LABEL_UNSUPPORTED + '</span>' + size + orig + lines + '</div>';
    }
    return '<div class="ch-pic" data-ch-pic="' + escapeHtml(key) + '">' +
      '<button type="button" class="ch-pic-btn" data-ch-pic-show>' +
      '<svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-camera"/></svg> ' + LABEL_SHOW + '</button>' +
      size + '<span class="ch-pic-note" hidden>' + LABEL_DAMAGED + '</span>' +
      '<span class="ch-pic-note ch-pic-load-note" role="status" hidden>' + LABEL_NO_DECODER + '</span>' + orig + lines + '</div>';
  }

  // ---- decoder -----------------------------------------------------------

  // A decoder that is not there (off, or the script did not load): not the
  // picture's fault, so it is never cached and never shown as damaged.
  function decoderError(message) {
    var e = new Error(message);
    e.decoderUnavailable = true;
    return e;
  }

  /**
   * Loads the vendored decoder once, on the first press. A failed load is
   * forgotten, so the next press asks again.
   */
  function loadDecoder(doc) {
    if (root.MCOImgMeshMonitor) return Promise.resolve(root.MCOImgMeshMonitor);
    if (!enabled()) return Promise.reject(decoderError('channel pictures are off'));
    if (loading) return loading;
    loading = new Promise(function (resolve, reject) {
      var d = doc || root.document;
      var s = d.createElement('script');
      s.src = VENDOR_FILE;
      s.integrity = VENDOR_INTEGRITY;
      s.crossOrigin = 'anonymous';
      s.async = true;
      s.onload = function () {
        if (root.MCOImgMeshMonitor) resolve(root.MCOImgMeshMonitor);
        else { loading = null; reject(decoderError('decoder did not load')); }
      };
      s.onerror = function () { loading = null; reject(decoderError('decoder did not load')); };
      stats.loads++;
      d.head.appendChild(s);
    });
    return loading;
  }

  function checkSize(w, h) {
    if (!(w >= 1 && h >= 1 && w <= LIMITS.maxSide && h <= LIMITS.maxSide && w * h <= LIMITS.maxPixels)) {
      throw new Error('picture over the size limit');
    }
  }

  // ---- colours (#2057) ----------------------------------------------------

  // A count that cannot be made is left out of the line, never guessed, and
  // never stops the picture from being shown.
  function safeCount(fn) {
    try { var n = fn(); return isCount(n) ? n : null; } catch (e) { return null; }
  }

  function rgbaKey(a, o) {
    if (a[o + 3] === 0) return 'transparent';
    var k = '#' + ((1 << 24) | (a[o] << 16) | (a[o + 1] << 8) | a[o + 2]).toString(16).slice(1);
    return a[o + 3] === 255 ? k : k + '/' + a[o + 3];
  }

  /** Distinct colours of RGBA pixels; every transparent pixel is one colour. */
  function rgbaColours(rgba) {
    var seen = new Set();
    for (var o = 0; o + 3 < rgba.length; o += 4) seen.add(rgbaKey(rgba, o));
    return seen.size;
  }

  /**
   * Whether a fill of an upright rectangle (the decoder fills a figure, then
   * strokes the same path) covers the whole w x h picture together with its
   * stroke: the stroke reaches half its width past the outline. The decoder
   * draws through cell centres, so a fill alone stops half a cell short of
   * an edge it is drawn on, unless the figure lies beyond it.
   */
  function coversPicture(fill, next, w, h) {
    var p = fill.path;
    if (!p || p.length !== 4) return false;
    var x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
    for (var i = 0; i < 4; i++) {
      x0 = Math.min(x0, p[i][0]); x1 = Math.max(x1, p[i][0]);
      y0 = Math.min(y0, p[i][1]); y1 = Math.max(y1, p[i][1]);
    }
    if (!(x0 < x1 && y0 < y1)) return false;
    for (var j = 0; j < 4; j++) {
      var q = p[(j + 1) % 4];
      if ((p[j][0] !== x0 && p[j][0] !== x1) || (p[j][1] !== y0 && p[j][1] !== y1)) return false;
      if ((p[j][0] === q[0]) === (p[j][1] === q[1])) return false; // corner to corner along one side
    }
    var reach = 0;
    if (next && next.op === 'stroke' && next.closed && next.path && next.path.length === 4 &&
        next.path.every(function (q, n) { return q[0] === p[n][0] && q[1] === p[n][1]; }) &&
        isFinite(next.lineWidth) && next.lineWidth > 0) reach = next.lineWidth / 2;
    return x0 - reach <= 0 && y0 - reach <= 0 && x1 + reach >= w && y1 + reach >= h;
  }

  /**
   * The distinct colours an im4 picture shows, counted from the decoder's
   * own paint (M.paintMcoImageV4) on a context that records what is drawn
   * instead of drawing it, at one canvas pixel per picture pixel. A figure
   * or a line of text counts its fill and stroke colours, as the decoder
   * picks them; the blended edges a real canvas adds around shapes and
   * letters are not colours of the picture, so a count read back from the
   * canvas would be too high. Rasters are counted pixel by pixel on a grid
   * of the picture's cells, and the background (or transparency, without
   * one) counts while any cell still shows it. Other figures are not
   * painted on that grid: their colours count even where a later figure
   * covers them, and they leave the background counted. One case is
   * checked (coversPicture): a rectangle that, with its stroke, reaches
   * every edge of the picture hides everything drawn before it, the
   * background included. Only the last such fill counts, so the grid is
   * filled once, from it (#2120).
   */
  function v4Colours(M, doc) {
    var w = doc.width, h = doc.height;
    var ops = [];
    var state = { fillStyle: '', strokeStyle: '', font: '10px sans-serif' };
    // The current path while it is made of straight lines only (null once
    // it has a curve or a rect()), for coversPicture.
    var path = [], closed = false;
    var draw = function (kind) {
      return function () {
        ops.push({ op: kind, colour: kind === 'stroke' ? String(state.strokeStyle) : String(state.fillStyle), path: path && path.slice(), closed: closed, lineWidth: Number(ctx.lineWidth) });
      };
    };
    var fontPx = function () { var n = parseFloat(String(state.font)); return isFinite(n) && n > 0 ? n : 10; };
    var noop = function () {};
    var point = function (x, y) { if (path) path.push([x, y]); };
    var curve = function () { path = null; };
    var ctx = {
      canvas: { width: w, height: h },
      save: noop, restore: noop, setTransform: noop, translate: noop, scale: noop, clearRect: noop,
      beginPath: function () { path = []; closed = false; }, closePath: function () { closed = true; },
      rect: curve, clip: noop, moveTo: point, lineTo: point, arc: curve,
      ellipse: curve, quadraticCurveTo: curve, bezierCurveTo: curve,
      fill: draw('fill'), stroke: draw('stroke'), fillRect: draw('fillRect'), fillText: draw('fillText'),
      strokeRect: draw('stroke'), strokeText: draw('stroke'),
      measureText: function (t) { return { width: String(t).length * fontPx() * 0.6, actualBoundingBoxAscent: fontPx() * 0.7 }; },
      drawImage: function (src, x, y) { ops.push({ op: 'image', src: src, x: Math.round(x), y: Math.round(y) }); }
    };
    ['fillStyle', 'strokeStyle', 'font'].forEach(function (k) {
      Object.defineProperty(ctx, k, { get: function () { return state[k]; }, set: function (v) { state[k] = v; } });
    });
    M.paintMcoImageV4(ctx, doc, {
      pixelWidth: w, pixelHeight: h, fontFamily: 'sans-serif',
      createLayerSource: function (rgba, lw, lh) { return { rgba: rgba, width: lw, height: lh }; }
    });
    // The background is painted first, as one fillRect, when there is one.
    var start = 0, bg = 'transparent';
    if (doc.background != null && ops.length && ops[0].op === 'fillRect') { bg = ops[0].colour.toLowerCase(); start = 1; }
    for (var f = ops.length - 1; f >= start; f--) {
      if (ops[f].op === 'fill' && coversPicture(ops[f], ops[f + 1], w, h)) { bg = ops[f].colour.toLowerCase(); start = f; break; }
    }
    var grid = new Array(w * h);
    for (var i = 0; i < grid.length; i++) grid[i] = bg;
    var seen = new Set();
    for (var k = start; k < ops.length; k++) {
      var op = ops[k];
      if (op.op !== 'image') { seen.add(op.colour.toLowerCase()); continue; }
      var src = op.src;
      if (!src || !src.rgba) continue;
      for (var py = 0; py < src.height; py++) {
        var cy = op.y + py;
        if (cy < 0 || cy >= h) continue;
        for (var px = 0; px < src.width; px++) {
          var cx = op.x + px, o = (py * src.width + px) * 4;
          if (cx < 0 || cx >= w || src.rgba[o + 3] === 0) continue; // a transparent pixel shows what is under it
          grid[cy * w + cx] = rgbaKey(src.rgba, o);
        }
      }
    }
    for (var g = 0; g < grid.length; g++) seen.add(grid[g]);
    return seen.size;
  }

  /**
   * Decodes a picture text with the decoder M: { width, height, captions,
   * paint(ctx, pixelWidth, pixelHeight, fontFamily) }. Throws on anything
   * the decoder refuses or that is over a limit.
   */
  function decodeWith(M, info) {
    if (!info.supported || info.overLimit || info.text.length > LIMITS.maxText) throw new Error('not decodable');
    stats.decodes++;
    if (info.revision === 4) {
      var r = M.decodeV4Text(info.text, V4_LIMITS);
      var doc = r.document;
      checkSize(doc.width, doc.height);
      var captions = M.collectV4Captions(doc);
      return {
        width: doc.width,
        height: doc.height,
        colours: safeCount(function () { return v4Colours(M, doc); }),
        captions: captions,
        paint: function (ctx, pw, ph, fontFamily) {
          ctx.imageSmoothingEnabled = false;
          M.paintMcoImageV4(ctx, doc, { pixelWidth: pw, pixelHeight: ph, fontFamily: fontFamily || 'sans-serif' });
        }
      };
    }
    var img = M.decodeV3Text(info.text);
    checkSize(img.width, img.height);
    var rgba = M.v3ToRgba(img);
    return {
      width: img.width,
      height: img.height,
      colours: safeCount(function () { return rgbaColours(rgba); }),
      captions: [],
      paint: function (ctx, pw, ph) {
        var c = ctx.canvas.ownerDocument.createElement('canvas');
        c.width = img.width;
        c.height = img.height;
        c.getContext('2d').putImageData(new ImageData(rgba, img.width, img.height), 0, 0);
        ctx.imageSmoothingEnabled = false;
        ctx.clearRect(0, 0, pw, ph);
        ctx.drawImage(c, 0, 0, pw, ph);
      }
    };
  }

  /**
   * The decoded picture, from the cache or decoded after the one before it
   * (one at a time: a decode starts only once the one before it has been
   * handed to its caller). Rejects when it cannot be shown; a rejection
   * because the decoder is not there is not cached.
   */
  function decode(info, doc) {
    var hit = cache.get(info.text);
    if (hit) {
      cache.delete(info.text);
      cache.set(info.text, hit); // most recent last
      return hit;
    }
    var p = queue.then(function () {
      return loadDecoder(doc).then(function (M) { return decodeWith(M, info); });
    });
    queue = p.then(null, function () {}); // the next waits, whatever this one does
    p.then(null, function (err) {
      if (err && err.decoderUnavailable && cache.get(info.text) === p) cache.delete(info.text);
    });
    cache.set(info.text, p);
    while (cache.size > LIMITS.cache) cache.delete(cache.keys().next().value);
    return p;
  }

  /** CSS size of a picture: integer scale up to displayMax, else down. */
  function displaySize(w, h) {
    var side = Math.max(w, h);
    var k = side <= LIMITS.displayMax ? Math.floor(LIMITS.displayMax / side) : LIMITS.displayMax / side;
    return { width: Math.max(1, Math.round(w * k)), height: Math.max(1, Math.round(h * k)) };
  }

  function ariaLabel(sender, info, pic) {
    var who = sender ? 'Picture from ' + sender : 'Picture';
    var label = who + ', ';
    if (pic && isCount(pic.width) && isCount(pic.height)) label += pic.width + ' × ' + pic.height + ' pixels, ';
    if (pic && isCount(pic.colours)) label += countLabel(pic.colours, 'colour', 'colours') + ', ';
    label += bytesLabel(info.bytes);
    if (pic && pic.captions && pic.captions.length) label += '. Text in the picture: ' + pic.captions.join(' ');
    return label;
  }

  // ---- DOM ---------------------------------------------------------------

  function showDamaged(el) {
    setLoadNote(el, false);
    var btn = el.querySelector('[data-ch-pic-show]');
    if (btn) btn.hidden = true;
    var note = el.querySelector('.ch-pic-note');
    if (note) note.hidden = false;
    var orig = el.querySelector('[data-ch-pic-orig]');
    if (orig) orig.hidden = false;
    el.classList.add('ch-pic-damaged');
  }

  // The decoder did not load: say so, and keep Show picture to try again.
  function setLoadNote(el, on) {
    var note = el.querySelector('.ch-pic-load-note');
    if (note) note.hidden = !on;
  }

  /** Puts a drawn box into block el, in place of Show picture. */
  function place(el, box) {
    setLoadNote(el, false);
    var btn = el.querySelector('[data-ch-pic-show]');
    if (btn) btn.hidden = true;
    var oldSize = el.querySelector(':scope > .ch-pic-size');
    if (oldSize) oldSize.hidden = true;
    el.insertBefore(box, el.firstChild);
    el.classList.add('ch-pic-open');
  }

  function draw(el, entry, pic) {
    var d = el.ownerDocument;
    var view = root.getComputedStyle ? root.getComputedStyle(el) : null;
    var size = displaySize(pic.width, pic.height);
    var dpr = Math.min(Math.max(Math.round(root.devicePixelRatio || 1), 1), 3);
    var canvas = d.createElement('canvas');
    canvas.className = 'ch-pic-canvas';
    canvas.width = size.width * dpr;
    canvas.height = size.height * dpr;
    canvas.style.width = size.width + 'px';
    canvas.style.height = size.height + 'px';
    canvas.setAttribute('role', 'img');
    canvas.setAttribute('aria-label', ariaLabel(entry.sender, entry.info, pic));
    pic.paint(canvas.getContext('2d'), canvas.width, canvas.height, view ? view.fontFamily : 'sans-serif');

    var hide = d.createElement('button');
    hide.type = 'button';
    hide.className = 'ch-pic-btn';
    hide.setAttribute('data-ch-pic-hide', '');
    hide.textContent = LABEL_HIDE;
    var size2 = d.createElement('span');
    size2.className = 'ch-pic-size';
    size2.textContent = detailsText(entry.info, pic);
    if (entry.air) size2.appendChild(airSpan(d, entry.air));
    var bar = d.createElement('div');
    bar.className = 'ch-pic-bar';
    bar.appendChild(hide);
    bar.appendChild(size2);
    var box = d.createElement('div');
    box.className = 'ch-pic-shown';
    box.appendChild(canvas);
    box.appendChild(bar);
    place(el, box);
    return box;
  }

  /**
   * Shows the picture of block el; resolves when drawn or marked damaged.
   * A press while the same block is still loading or decoding is the same
   * press: one picture, one Hide button.
   */
  function show(el, focus) {
    var key = el.getAttribute('data-ch-pic');
    var entry = registry.get(key);
    if (!entry || el.querySelector('.ch-pic-shown')) return Promise.resolve();
    var busy = pending.get(el);
    if (busy) return busy;
    el.setAttribute('aria-busy', 'true');
    opening.add(key);
    var started = epoch;
    var notShown = function (err) {
      if (root.console && console.debug) console.debug('[channel-picture] not shown:', err && err.name, err && err.message);
      if (err && err.decoderUnavailable) setLoadNote(el, true);
      else showDamaged(el);
    };
    var done = function () {
      pending.delete(el);
      if (started === epoch) opening.delete(key);
      el.removeAttribute('aria-busy');
    };
    var p = decode(entry.info, el.ownerDocument).then(function (pic) {
      if (started !== epoch || !el.isConnected || el.querySelector('.ch-pic-shown')) return;
      var box;
      // A draw that fails after decoding (no 2D context, for one) shows
      // Damaged picture and does not leave the block busy (#2120).
      try { box = draw(el, entry, pic); } catch (err) { notShown(err); return; }
      remember(key, box);
      if (focus) box.querySelector('[data-ch-pic-hide]').focus();
    }, function (err) {
      if (started !== epoch || !el.isConnected) return;
      notShown(err);
    }).then(done, done);
    pending.set(el, p);
    return p;
  }

  function hide(el, focus) {
    var box = el.querySelector('.ch-pic-shown');
    if (box) box.remove();
    forget(el.getAttribute('data-ch-pic'));
    el.classList.remove('ch-pic-open');
    var btn = el.querySelector('[data-ch-pic-show]');
    if (btn) { btn.hidden = false; if (focus) btn.focus(); }
    var size = el.querySelector(':scope > .ch-pic-size');
    if (size) size.hidden = false;
  }

  function toggleOriginal(el, btn) {
    var code = el.querySelector('.ch-pic-orig');
    if (!code) return;
    code.hidden = !code.hidden;
    btn.textContent = code.hidden ? LABEL_ORIGINAL : LABEL_ORIGINAL_HIDE;
    btn.setAttribute('aria-expanded', String(!code.hidden));
  }

  /** Click handling for the message list (one listener, delegated). */
  function attach(container) {
    if (!container || container._chPicAttached) return;
    container._chPicAttached = true;
    container.addEventListener('click', function (e) {
      var t = e.target && e.target.closest ? e.target.closest('[data-ch-pic-show],[data-ch-pic-hide],[data-ch-pic-orig]') : null;
      if (!t) return;
      var el = t.closest('[data-ch-pic]');
      if (!el) return;
      e.preventDefault();
      if (t.hasAttribute('data-ch-pic-show')) show(el, true);
      else if (t.hasAttribute('data-ch-pic-hide')) hide(el, true);
      else toggleOriginal(el, t);
    });
  }

  /**
   * After a re-render: put back what the reader had open. The drawn boxes
   * are kept (as many as LIMITS.shown), so nothing is decoded or painted
   * again. A picture still decoding when the list was drawn again joins
   * that decode (the cache holds its promise).
   */
  function restore(container) {
    if (!container || (!shown.size && !opening.size)) return;
    var blocks = container.querySelectorAll('[data-ch-pic]');
    for (var i = 0; i < blocks.length; i++) {
      var key = blocks[i].getAttribute('data-ch-pic');
      if (!(shown.has(key) || opening.has(key)) || blocks[i].querySelector('.ch-pic-shown')) continue;
      var box = drawn.get(key);
      if (box && !box.isConnected) place(blocks[i], box);
      else show(blocks[i], false);
    }
  }

  var api = {
    VENDOR_FILE: VENDOR_FILE,
    VENDOR_INTEGRITY: VENDOR_INTEGRITY,
    LIMITS: LIMITS,
    V4_LIMITS: V4_LIMITS,
    LABEL_SHOW: LABEL_SHOW,
    LABEL_UNSUPPORTED: LABEL_UNSUPPORTED,
    LABEL_DAMAGED: LABEL_DAMAGED,
    LABEL_NO_DECODER: LABEL_NO_DECODER,
    RESENT_AFTER_MS: RESENT_AFTER_MS,
    enabled: enabled,
    base91Encode: base91Encode,
    base91Decode: base91Decode,
    detect: detect,
    previewLabel: previewLabel,
    channelName: channelName,
    fromGrpData: fromGrpData,
    rewriteWSBatch: rewriteWSBatch,
    beginRender: beginRender,
    reset: reset,
    blockHtml: blockHtml,
    sizeLabel: sizeLabel,
    detailsText: detailsText,
    airtimeText: airtimeText,
    factsHtml: factsHtml,
    factsFromWS: factsFromWS,
    updateFacts: updateFacts,
    airSuffix: airSuffix,
    resentFirst: resentFirst,
    v4Colours: v4Colours,
    loadDecoder: loadDecoder,
    decodeWith: decodeWith,
    decode: decode,
    displaySize: displaySize,
    ariaLabel: ariaLabel,
    show: show,
    hide: hide,
    attach: attach,
    restore: restore,
    _stats: stats,
    _cache: cache,
    _shown: shown,
    _drawn: drawn
  };
  root.ChannelPicture = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
