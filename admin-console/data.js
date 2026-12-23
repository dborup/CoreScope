/* data.js — the admin console's view kit for MeshView's data
 * (docs/specs/gateway-downlink.md §10).
 *
 * The console reads MeshView's public read endpoints through its own
 * listener (the data door), only with its own session. The answers
 * hold node-controlled text (names, roles), and this page is where the admin
 * keys are unlocked, so the views set text only: the CSP requires Trusted
 * Types and allows no HTML sink. This module is the reader and the pieces
 * the views are built from:
 *   - createReader: a GET of a path under /api/, one request per path at a
 *     time, a 200 kept for the page for CACHE_MS (at most MAX_ENTRIES
 *     paths), a 401 handed to the console's sign-out;
 *   - formatters: time ago, SNR, battery, role;
 *   - builders: text, a definition list and a table, by createElement and
 *     textContent only, and a link to a node in MeshView built from a
 *     checked key and a plain origin, never from node text.
 *
 * IIFE attaching window.MVData; module.exports under Node.
 */
(function () {
  'use strict';

  var CACHE_MS = 30000;
  var MAX_ENTRIES = 64;
  var DASH = '—';

  // --- formatters ---

  // timeMs: an ISO time, or a Unix time in seconds or ms, as ms; else null.
  // The API's times are cast here, at the boundary.
  function timeMs(v) {
    if (typeof v === 'string') {
      var s = v.trim();
      if (s === '') return null;
      if (/^\d+$/.test(s)) return timeMs(Number(s));
      var p = Date.parse(s);
      return isFinite(p) && p > 0 ? p : null;
    }
    if (typeof v !== 'number' || !isFinite(v) || v <= 0) return null;
    return v < 1e12 ? v * 1000 : v;
  }

  // agoText: how long before nowMs atMs was. A time up to a minute ahead
  // (the browser's clock behind the server's) is "just now"; further ahead,
  // or no time, is unknown.
  function agoText(atMs, nowMs) {
    if (typeof atMs !== 'number' || typeof nowMs !== 'number' || !isFinite(atMs) || !isFinite(nowMs)) return 'time unknown';
    var d = nowMs - atMs;
    if (d < -60000) return 'time unknown';
    var s = Math.floor(d / 1000);
    if (s < 5) return 'just now';
    if (s < 60) return s + ' s ago';
    var m = Math.floor(s / 60);
    if (m < 60) return m + ' min ago';
    var h = Math.floor(m / 60);
    if (h < 48) return h + ' h ago';
    return Math.floor(h / 24) + ' days ago';
  }

  function pad2(n) { return (n < 10 ? '0' : '') + n; }

  // clockText: a time as hours, minutes and seconds on this device's clock,
  // or '' for no time: when the overview or a setting was read.
  function clockText(atMs) {
    if (typeof atMs !== 'number' || !isFinite(atMs)) return '';
    var d = new Date(atMs);
    return pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds());
  }

  // num: a finite number from a number or a numeric string; else null.
  function num(v) {
    if (typeof v === 'string') {
      if (v.trim() === '') return null;
      v = Number(v);
    }
    return typeof v === 'number' && isFinite(v) ? v : null;
  }

  function snrText(db) {
    var n = num(db);
    return n === null ? DASH : n.toFixed(1) + ' dB';
  }

  // batteryText: millivolts as volts; nothing for no reading or one no
  // battery gives.
  function batteryText(mv) {
    var n = num(mv);
    return n === null || n <= 0 || n > 20000 ? DASH : (n / 1000).toFixed(2) + ' V';
  }

  var ROLES = { repeater: 'Repeater', companion: 'Companion', room: 'Room server', room_server: 'Room server', sensor: 'Sensor' };

  function roleText(role) {
    var r = typeof role === 'string' ? role.trim().toLowerCase() : '';
    return Object.prototype.hasOwnProperty.call(ROLES, r) ? ROLES[r] : 'Unknown role';
  }

  function pubKeyOk(pk) {
    return typeof pk === 'string' && /^[0-9a-fA-F]{64}$/.test(pk);
  }

  // --- the reader ---

  // pathOk: a path under /api/ on this origin, as written: no other origin,
  // no dot segments, doubled slashes, backslashes or spaces. The listener
  // refuses such paths too; this keeps them from being sent.
  function pathOk(path) {
    if (typeof path !== 'string' || path.indexOf('/api/') !== 0 || /[\s\\]/.test(path)) return false;
    var p = path.split('?')[0];
    return p.indexOf('//') < 0 && !/\/\.\.?(\/|$)/.test(p);
  }

  // createReader(deps): deps.api(method, path) is the console's API call,
  // giving {status, data}; deps.now() the time in ms; deps.onSignedOut()
  // the console's sign-out, for a 401. cacheMs and maxEntries default to
  // CACHE_MS and MAX_ENTRIES.
  function createReader(deps) {
    var cacheMs = deps.cacheMs || CACHE_MS;
    var maxEntries = deps.maxEntries || MAX_ENTRIES;
    var kept = new Map(); // path → {at, result} for a 200, or {pending} while it is read

    function keep(path, entry) {
      kept.delete(path);
      while (kept.size >= maxEntries) kept.delete(kept.keys().next().value);
      kept.set(path, entry);
    }

    async function fetchOne(path) {
      var r;
      try {
        r = await deps.api('GET', path);
      } catch (e) {
        r = null;
      }
      var result = r ? { status: r.status, data: r.data === undefined ? null : r.data } : { status: 0, data: null };
      if (result.status === 200) {
        keep(path, { at: deps.now(), result: result });
      } else {
        kept.delete(path);
        if (result.status === 401 && deps.onSignedOut) deps.onSignedOut();
      }
      return result;
    }

    async function read(path) {
      if (!pathOk(path)) throw new Error('not a path the console reads: ' + String(path));
      var e = kept.get(path);
      if (e && e.pending) return e.pending;
      if (e && deps.now() - e.at < cacheMs) return e.result;
      var pending = fetchOne(path);
      keep(path, { pending: pending });
      return pending;
    }

    return {
      read: read,
      clear: function () { kept.clear(); },
      size: function () { return kept.size; },
    };
  }

  // --- builders: text only ---

  function isElement(v) {
    return v !== null && typeof v === 'object' && typeof v.setAttribute === 'function';
  }

  // text: an element holding value as text; a dash for none.
  function text(doc, tag, value, cls) {
    var el = doc.createElement(tag);
    el.textContent = value === null || value === undefined || value === '' ? DASH : String(value);
    if (cls) el.className = cls;
    return el;
  }

  // cell: an element holding value, an element itself or text.
  function cell(doc, tag, value) {
    if (!isElement(value)) return text(doc, tag, value);
    var el = doc.createElement(tag);
    el.replaceChildren(value);
    return el;
  }

  // details: a dl of [label, value] pairs.
  function details(doc, pairs, cls) {
    var dl = doc.createElement('dl');
    if (cls) dl.className = cls;
    var items = [];
    pairs.forEach(function (p) {
      items.push(text(doc, 'dt', p[0]), cell(doc, 'dd', p[1]));
    });
    dl.replaceChildren.apply(dl, items);
    return dl;
  }

  // table: a header row of headers and a row per item of rows.
  function table(doc, headers, rows, cls) {
    var t = doc.createElement('table');
    if (cls) t.className = cls;
    var thead = doc.createElement('thead');
    var hr = doc.createElement('tr');
    hr.replaceChildren.apply(hr, headers.map(function (h) {
      var th = text(doc, 'th', h);
      th.setAttribute('scope', 'col');
      return th;
    }));
    thead.replaceChildren(hr);
    var tbody = doc.createElement('tbody');
    tbody.replaceChildren.apply(tbody, rows.map(function (row) {
      var tr = doc.createElement('tr');
      tr.replaceChildren.apply(tr, row.map(function (v) { return cell(doc, 'td', v); }));
      return tr;
    }));
    t.replaceChildren(thead, tbody);
    return t;
  }

  // originOk: a plain http(s) origin in lower case: no user, path, query
  // or fragment, a port of at most 65535.
  function originOk(base) {
    var m = typeof base === 'string' ? /^https?:\/\/[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?::(\d{1,5}))?$/.exec(base) : null;
    return !!m && (m[1] === undefined || Number(m[1]) <= 65535);
  }

  // meshViewHref: MeshView's address at base for the node pk, or its front
  // page when pk is ''; '' unless base is a plain origin and pk is '' or a
  // public key.
  function meshViewHref(base, pk) {
    if (!originOk(base)) return '';
    if (pk === '') return base + '/';
    return pubKeyOk(pk) ? base + '/#/nodes/' + pk.toLowerCase() : '';
  }

  // newTabLink: a link to href in a new tab with no opener or referrer.
  function newTabLink(doc, href, label) {
    var a = text(doc, 'a', label);
    a.setAttribute('href', href);
    a.setAttribute('target', '_blank');
    a.setAttribute('rel', 'noopener noreferrer');
    return a;
  }

  // meshViewLink: a link to the node's page in MeshView at base, in a new
  // tab with no opener or referrer; null unless base is a plain origin and
  // pk a public key.
  function meshViewLink(doc, base, pk, label) {
    var href = pubKeyOk(pk) ? meshViewHref(base, pk) : '';
    return href ? newTabLink(doc, href, label) : null;
  }

  // packetLink: a link to a packet's page in MeshView at base, by its hash
  // (16 hex digits, the decoder's content hash), as meshViewLink; null
  // unless base is a plain origin and hash such a hash.
  function packetLink(doc, base, hash, label) {
    if (!originOk(base) || typeof hash !== 'string' || !/^[0-9a-fA-F]{16}$/.test(hash)) return null;
    return newTabLink(doc, base + '/#/packets/' + hash.toLowerCase(), label);
  }

  var api = {
    CACHE_MS: CACHE_MS, MAX_ENTRIES: MAX_ENTRIES,
    timeMs: timeMs, agoText: agoText, clockText: clockText, snrText: snrText, batteryText: batteryText, roleText: roleText, pubKeyOk: pubKeyOk,
    createReader: createReader,
    text: text, details: details, table: table, meshViewHref: meshViewHref, meshViewLink: meshViewLink, packetLink: packetLink,
  };
  if (typeof window !== 'undefined') {
    window.MVData = api;
  } else if (typeof module !== 'undefined') {
    module.exports = api;
  }
})();
