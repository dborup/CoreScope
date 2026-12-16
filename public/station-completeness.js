/* === CoreScope — station-completeness.js (#1303 M5, shared with #1306 M3) === */
'use strict';

/**
 * How complete an owner's station details are: the ONE count behind the
 * completeness meter on My Mesh (#1303 M5) and, later, on the node page's
 * station card (#1306 M3). Pure: no DOM, no network, testable in Node
 * (test-issue-1303-completeness.js).
 *
 * The six items are owner decision B on #1306: antenna height, hardware,
 * antenna type, battery, solar and photo. The public contact is not one:
 * nudging owners to publish contact details is the wrong push.
 *
 *   - An item that does not apply counts as done: battery (Wh) only when
 *     the named power sources include battery, solar (W) only when they
 *     include solar (#1306 decision 5: no "Solar" chip for a node on
 *     battery only or on mains). With no power named yet, both are still
 *     to give.
 *   - A stale station (the node moved away from where the details were
 *     proven) counts every item as missing. A claim held for review or
 *     still pending is not shown, so it never counts as done.
 *   - Only a real `true` counts (cast at the boundary).
 *
 * The input is a flat set of presence flags. fromSummary() reads the
 * station part of POST /api/my-mesh/summary; #1306 M3 adds the reader for
 * the node page's /station, /antenna and photo answers and calls the same
 * compute().
 */
(function (root) {
  var ITEMS = [
    { key: 'height', label: 'Antenna height' },
    { key: 'hardware', label: 'Hardware' },
    { key: 'antenna', label: 'Antenna type' },
    { key: 'battery', label: 'Battery size' },
    { key: 'solar', label: 'Solar panel' },
    { key: 'photo', label: 'Photo' }
  ];
  var TOTAL = ITEMS.length;
  var KEYS = {};
  ITEMS.forEach(function (i) { KEYS[i.key] = i; });

  function isField(key) {
    return typeof key === 'string' && Object.prototype.hasOwnProperty.call(KEYS, key);
  }

  function yes(v) { return v === true; }

  /**
   * fromSummary(station) -> flags or null. station is a summary node's
   * `station` (MyMeshStation); null when the site has station details off
   * or the node has no position: then there is no meter.
   */
  function fromSummary(st) {
    if (!st || typeof st !== 'object' || Array.isArray(st)) return null;
    return {
      stale: yes(st.stale),
      height: yes(st.height),
      hardware: yes(st.hardware),
      antenna: yes(st.antenna),
      power: yes(st.power),
      powerSolar: yes(st.powerSolar),
      powerBattery: yes(st.powerBattery),
      batteryWh: yes(st.batteryWh),
      solarW: yes(st.solarW),
      photo: yes(st.photo)
    };
  }

  // A power-dependent item: done when the power is named without it, or
  // when it is named and its value is given.
  function powered(f, named, value) {
    if (f.power && !named) return true;
    return named && value;
  }

  /**
   * compute(flags) -> { done, total, missing: [key in ITEMS order], stale }
   * or null for null flags.
   */
  function compute(f) {
    if (!f) return null;
    var done = {
      height: !f.stale && yes(f.height),
      hardware: !f.stale && yes(f.hardware),
      antenna: !f.stale && yes(f.antenna),
      battery: !f.stale && powered(f, yes(f.powerBattery), yes(f.batteryWh)),
      solar: !f.stale && powered(f, yes(f.powerSolar), yes(f.solarW)),
      photo: !f.stale && yes(f.photo)
    };
    var missing = ITEMS.filter(function (i) { return !done[i.key]; }).map(function (i) { return i.key; });
    return { done: TOTAL - missing.length, total: TOTAL, missing: missing, stale: yes(f.stale) };
  }

  /** shown(result): the meter is drawn only while something is missing
   *  (#1306 decision 4: the bar hides at 6 of 6). */
  function shown(r) { return !!(r && r.done < r.total); }

  function label(key) { return isField(key) ? KEYS[key].label : ''; }

  /**
   * fieldHash(pubkey, key): where a missing item is given, the owner's
   * Edit on the node page opened at that field (#1306 decision D: the
   * node-antenna section with &edit=1&field=, StationCard.editParams).
   * '' for an unknown field.
   */
  function fieldHash(pubkey, key) {
    if (!isField(key)) return '';
    return '#/nodes/' + encodeURIComponent(String(pubkey || '')) + '?section=node-antenna&edit=1&field=' + key;
  }

  root.StationCompleteness = {
    ITEMS: ITEMS,
    TOTAL: TOTAL,
    isField: isField,
    fromSummary: fromSummary,
    compute: compute,
    shown: shown,
    label: label,
    fieldHash: fieldHash
  };
})(typeof window !== 'undefined' ? window : this);
