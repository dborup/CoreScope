/* === CoreScope — station-completeness.js (#1303 M5, shared with #1306 M3) === */
'use strict';

/**
 * How complete an owner's station details are: the ONE count behind the
 * completeness meter on My Mesh (#1303 M5) and on the node page's station
 * card (#1306 M3). No network and no globals: testable in Node
 * (test-issue-1303-completeness.js, test-1306-completeness-meter.js).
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
 * station part of POST /api/my-mesh/summary; fromNodePage() (#1306 M3)
 * reads the node page's /station and /antenna answers into the same flags,
 * for the same compute(): one count on both pages.
 *
 * meterEl() is the meter's DOM, shared too: "Station details 4 of 6", a
 * thin bar and one chip per missing item, each a link to the owner's Edit
 * at that field. The document is passed in; every text goes through
 * textContent.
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

  function isObj(v) { return !!v && typeof v === 'object' && !Array.isArray(v); }
  function given(v) { return typeof v === 'string' && v !== ''; }
  function isNum(v) { return typeof v === 'number' && isFinite(v); }

  /**
   * fromNodePage(station, antenna) -> flags or null (#1306 M3): the node
   * page's GET /api/nodes/{pk}/station and /antenna answers, read as the
   * server reads its snapshots for the summary (myMeshStation in
   * cmd/server/my_mesh_summary.go):
   *   - height: /antenna names the owner as the height's source (the owner
   *     height in force where the node stands);
   *   - hardware and antenna type: a non-empty value; battery Wh and solar
   *     W: a number (a zero is a value);
   *   - photo: an approved photo is served;
   *   - stale: /station withholds the details because the node moved.
   * /station only serves approved details: a held or pending claim is not
   * in them. Null when either answer is missing (station details off, or
   * /antenna refused, e.g. 503 with the terrain profile off): then the
   * count is not known and there is no meter.
   */
  function fromNodePage(station, antenna) {
    if (!isObj(station) || !isObj(antenna)) return null;
    var d = isObj(station.details) ? station.details : {};
    var power = Array.isArray(d.power) ? d.power : [];
    return {
      stale: yes(station.stale),
      height: antenna.antennaSource === 'owner',
      hardware: given(d.hardware),
      antenna: given(d.antennaType),
      power: power.length > 0,
      powerSolar: power.indexOf('solar') >= 0,
      powerBattery: power.indexOf('battery') >= 0,
      batteryWh: isNum(d.batteryWh),
      solarW: isNum(d.solarW),
      photo: Array.isArray(station.photos) && station.photos.length > 0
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

  function el(doc, tag, cls, text) {
    var e = doc.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  /**
   * meterEl(doc, result, pubkey, o) -> the meter's element, or null while
   * it is not shown (6 of 6, or no count). o.cls is the class prefix and
   * the test id: 'mnc-meter' on My Mesh's cards (#1303 M5), 'sc-meter' on
   * the node page's station card (#1306 M3). Each chip is a link to
   * fieldHash(pubkey, key). With o.onChip(key), a plain click on a chip
   * calls it instead of following the link (the node page opens Edit in
   * place, with no page reload); a click with a modifier key or another
   * button is left to the browser (a new tab, a copied link).
   */
  function meterEl(doc, r, pubkey, o) {
    if (!shown(r)) return null;
    var cls = o.cls;
    var box = el(doc, 'div', cls);
    box.setAttribute('data-testid', cls);
    var text = 'Station details ' + r.done + ' of ' + r.total;
    var head = el(doc, 'div', cls + '-head');
    head.appendChild(el(doc, 'span', cls + '-label', text));
    if (r.stale) head.appendChild(el(doc, 'span', cls + '-note', ' · the node has moved since they were given'));
    box.appendChild(head);
    var bar = el(doc, 'div', cls + '-bar');
    bar.setAttribute('role', 'progressbar');
    bar.setAttribute('aria-valuemin', '0');
    bar.setAttribute('aria-valuemax', String(r.total));
    bar.setAttribute('aria-valuenow', String(r.done));
    bar.setAttribute('aria-label', text);
    var fill = el(doc, 'span', cls + '-fill');
    fill.style.width = Math.round(100 * r.done / r.total) + '%';
    bar.appendChild(fill);
    box.appendChild(bar);
    var chips = el(doc, 'div', cls + '-chips');
    r.missing.forEach(function (k) {
      var href = fieldHash(pubkey, k);
      if (!href) return;
      var a = el(doc, 'a', cls + '-chip');
      a.setAttribute('href', href);
      a.setAttribute('data-field', k);
      a.textContent = label(k);
      if (o.onChip) {
        a.addEventListener('click', function (e) {
          if (e.button || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
          e.preventDefault();
          o.onChip(k);
        });
      }
      chips.appendChild(a);
    });
    box.appendChild(chips);
    return box;
  }

  root.StationCompleteness = {
    ITEMS: ITEMS,
    TOTAL: TOTAL,
    isField: isField,
    fromSummary: fromSummary,
    fromNodePage: fromNodePage,
    compute: compute,
    shown: shown,
    label: label,
    fieldHash: fieldHash,
    meterEl: meterEl
  };
})(typeof window !== 'undefined' ? window : this);
