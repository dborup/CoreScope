/* #1017 M2 — the station hardware catalogue in the browser: one shared
 * loader for GET /api/hardware and the pure helpers the claim form's
 * picker, the node page's Station block and the admin queue use.
 *
 * Server contract (cmd/server/hardware_route.go, #1017 M1):
 *   GET /api/hardware → {version, source: {name, url}, entries: [{key, name,
 *       maker, group: esp|nrf|other, mcu?, radio?, repeaterCapable,
 *       retired?, aliases?, kits?}]}   (ETag + Cache-Control: max-age=86400)
 *   kits (#1302): [{id, name, batteryWh?, solarW?, battery?: {cells,
 *       cellMah, cellV, cellVAssumed?, cellVSource}, source}], only on
 *       entries with an in-box battery or panel. The claim form's Kit row
 *       reads them through kits(), kitNote(), kitSummary() and searchKit()
 *       (#1302 M3).
 * The list lives in Go only (internal/channelregistry/hardware); this file
 * keeps no copy of it. The helpers take the entries as a parameter, so
 * test-hardware.js runs them in Node on the real catalogue.
 */
(function (root) {
  'use strict';

  var OTHER = 'other';
  // Display names of the catalogue's MCU values.
  var MCU_LABELS = {
    esp32: 'ESP32', 'esp32-s3': 'ESP32-S3', 'esp32-c3': 'ESP32-C3',
    nrf52840: 'nRF52840', rp2040: 'RP2040', rp2350: 'RP2350'
  };
  // The family an entry without an MCU belongs to (the catalogue's Group).
  var FAMILY = { esp: 'ESP32', nrf: 'nRF52' };
  // The picker's optgroups, in order. `other` itself is "Other / not listed";
  // the RPi Pico builds (group other) and any group this file does not know
  // are "Other MCU".
  var GROUPS = [['esp', 'ESP32'], ['nrf', 'nRF52'], ['other', 'Other MCU'], ['unlisted', 'Other / not listed']];

  function str(v) { return typeof v === 'string' ? v : ''; }

  // mcuLabel is the display name of an MCU value; an unknown one is shown
  // as given, and nothing for none.
  function mcuLabel(mcu) {
    mcu = str(mcu);
    return MCU_LABELS[mcu] || mcu;
  }

  // label is an entry's one-line description, "Heltec v3 · ESP32-S3 ·
  // SX1262"; for `other` it is "Other", followed by the free-text
  // model when there is one. Nothing for no entry.
  function label(e, model) {
    if (!e || typeof e !== 'object') return '';
    if (e.key === OTHER) return 'Other' + (str(model) ? ' · ' + model : '');
    return [str(e.name), mcuLabel(e.mcu) || FAMILY[e.group] || '', str(e.radio)].filter(Boolean).join(' · ');
  }

  // optionLabel is the picker's text for an entry: the group is already the
  // optgroup, and `other` reads "Other / not listed".
  function optionLabel(e) {
    return e && e.key === OTHER ? str(e.name) || 'Other / not listed' : label(e);
  }

  function find(entries, key) {
    if (!Array.isArray(entries) || !key) return null;
    for (var i = 0; i < entries.length; i++) if (entries[i] && entries[i].key === key) return entries[i];
    return null;
  }

  // pickable is what the claim picker offers: repeater-capable entries that
  // are not retired (claims are for repeaters and rooms), and `other`. A
  // retired current value stays as an extra option, so it is not lost.
  function pickable(entries, keepKey) {
    if (!Array.isArray(entries)) return [];
    return entries.filter(function (e) {
      return e && ((e.repeaterCapable === true && !e.retired) || (keepKey && e.key === keepKey));
    });
  }

  function norm(s) {
    return String(s == null ? '' : s).toLowerCase().replace(/\s+/g, ' ').trim();
  }

  // kits is an entry's kits (#1302): what ships in the box with a variant
  // of the device, each {id, name, batteryWh?, solarW?, battery?, source}.
  // [] for an entry without kits; a kit without an id is left out.
  function kits(e) {
    if (!e || !Array.isArray(e.kits)) return [];
    return e.kits.filter(function (k) { return k && typeof k === 'object' && str(k.id) !== ''; });
  }

  function num(v) { return typeof v === 'number' && isFinite(v) ? v : null; }

  // kitNote is the claim form's note next to a value a kit filled in: the
  // kit's short name (its name up to the bracket) and where the number comes
  // from. With field 'batteryWh' or 'solarW' only that part; '' when the kit
  // has nothing for it.
  function kitNote(kit, field) {
    if (!kit || typeof kit !== 'object') return '';
    var parts = [];
    var b = kit.battery;
    if (field !== 'solarW' && num(kit.batteryWh) !== null && b && num(b.cells) && num(b.cellMah) && num(b.cellV)) {
      parts.push(b.cells + ' \u00d7 ' + b.cellMah + ' mAh at ' + b.cellV + ' V');
    }
    if (field !== 'batteryWh' && num(kit.solarW) !== null) parts.push(kit.solarW + ' W panel');
    if (!parts.length) return '';
    return 'Filled in from the ' + kitShortName(kit) + ' spec (' + parts.join(', ') + '). Change it if you modified the node.';
  }

  // kitShortName is a kit's name up to the bracket, or its id.
  function kitShortName(kit) { return str(kit.name).replace(/\s*\(.*$/, '') || str(kit.id); }

  // kitSummary is the claim form's line in the Kit row (#1302 M3, review
  // N2 on PR #1353): the values the kit filled in, for the fields named
  // ('batteryWh', 'solarW'), as the inputs show them, so a phone sees them
  // next to the kit it tapped. '' when none of them has a value.
  function kitSummary(kit, fields) {
    if (!kit || typeof kit !== 'object' || !Array.isArray(fields)) return '';
    var parts = [];
    if (fields.indexOf('batteryWh') >= 0 && num(kit.batteryWh) !== null) parts.push('battery ' + kit.batteryWh.toFixed(1) + ' Wh');
    if (fields.indexOf('solarW') >= 0 && num(kit.solarW) !== null) parts.push('solar panel ' + kit.solarW.toFixed(1) + ' W');
    if (!parts.length) return '';
    var s = parts.join(' and ');
    return s.charAt(0).toUpperCase() + s.slice(1) + ' filled in below from the ' + kitShortName(kit) + ' spec.';
  }

  function baseHaystack(e) {
    return norm([e.name, e.maker, e.mcu, mcuLabel(e.mcu), FAMILY[e.group], e.radio].concat(Array.isArray(e.aliases) ? e.aliases : []).join(' | '));
  }

  // haystack is everything a search matches: name, maker, the MCU as stored
  // and as shown, the radio, the observer model strings (aliases) and the
  // kit names (#1302 D6: "P1-Pro" finds the P1).
  function haystack(e) {
    return norm([baseHaystack(e)].concat(kits(e).map(function (k) { return str(k.name); })).join(' | '));
  }

  function words(q) { return norm(q).split(' ').filter(Boolean); }
  function hasAll(h, ws) {
    for (var i = 0; i < ws.length; i++) if (h.indexOf(ws[i]) < 0) return false;
    return true;
  }

  // searchKit is the kit a search q names beyond the entry itself: some
  // word is only in kit names, and exactly one kit matches every word with
  // the entry. null otherwise, so "Solar Node P1" picks no kit and
  // "P1-Pro" the P1-Pro.
  function searchKit(e, q) {
    var ws = words(q);
    if (!e || !ws.length) return null;
    var base = baseHaystack(e);
    if (hasAll(base, ws)) return null;
    var hit = kits(e).filter(function (k) { return hasAll(base + ' | ' + norm(k.name), ws); });
    return hit.length === 1 ? hit[0] : null;
  }

  // filter keeps the entries matching every word of q, case-folded, in
  // their order. `other` always stays, so a search that finds nothing still
  // offers it. An empty q keeps everything.
  function filter(entries, q) {
    if (!Array.isArray(entries)) return [];
    var ws = words(q);
    if (!ws.length) return entries.slice();
    return entries.filter(function (e) {
      if (!e) return false;
      return e.key === OTHER || hasAll(haystack(e), ws);
    });
  }

  // groups splits entries into the picker's optgroups ({key, label,
  // entries}), in GROUPS order, leaving out empty ones.
  function groups(entries) {
    if (!Array.isArray(entries)) return [];
    var by = {};
    entries.forEach(function (e) {
      if (!e) return;
      var g = e.key === OTHER ? 'unlisted' : e.group === 'esp' || e.group === 'nrf' ? e.group : 'other';
      (by[g] = by[g] || []).push(e);
    });
    var out = [];
    GROUPS.forEach(function (g) { if (by[g[0]]) out.push({ key: g[0], label: g[1], entries: by[g[0]] }); });
    return out;
  }

  // load fetches the catalogue once per page and shares the answer: the
  // entries, or null without them (a failure is asked again next time). The
  // browser revalidates the cached body with the ETag.
  var loading = null;
  function load() {
    if (!loading) {
      var f = root.fetch;
      if (typeof f !== 'function') return Promise.resolve(null);
      loading = Promise.resolve().then(function () {
        return f.call(root, '/api/hardware', { method: 'GET', headers: { Accept: 'application/json' } });
      }).then(function (res) {
        if (!res || !res.ok) throw new Error('hardware ' + (res && res.status));
        return res.json();
      }).then(function (body) {
        if (!body || !Array.isArray(body.entries)) throw new Error('hardware: no entries');
        return body.entries;
      }).then(null, function () {
        loading = null;
        return null;
      });
    }
    return loading;
  }

  root.MCHardware = {
    OTHER: OTHER,
    mcuLabel: mcuLabel,
    label: label,
    optionLabel: optionLabel,
    find: find,
    pickable: pickable,
    filter: filter,
    groups: groups,
    kits: kits,
    kitNote: kitNote,
    kitSummary: kitSummary,
    searchKit: searchKit,
    load: load
  };
})(typeof window !== 'undefined' ? window : this);
