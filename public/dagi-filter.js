/* === CoreScope — dagi-filter.js (Danish areas filter, #740 M3a) === */
'use strict';

/*
 * One single-select filter over the DAGI layers that GET /api/config/dagi
 * lists (kommune, landsdel, region, postnummer). The selection is one
 * {param, code} pair, where `param` is the layer's API filter param
 * (kommune, landsdel, dkregion, postnr).
 *
 * State: a link's param is the selection on the page it opens, and only
 * there (#2069): it is never saved. Only a pick or a clear in the control
 * is saved (localStorage `meshcore-dagi-filter`). A code is sent to the server only after it has
 * been checked against /api/config/dagi: queryString() stays '' until then,
 * and ready() resolves once the check is done. An unknown code is dropped
 * from the selection, the storage and the URL, silently, as an unknown area
 * is (area-filter.js).
 *
 * The picker is a popover on desktop and a bottom sheet on a phone (the
 * breakpoint is CSS only). Every label is set with textContent: the
 * area-filter.js innerHTML pattern is not copied (#989).
 */
(function () {
  var LS_KEY = 'meshcore-dagi-filter';
  // Most specific first. A link with several DAGI params keeps the first
  // one found in this order and drops the others (#740 owner decision).
  // These are M2's param names; the config's layers[].param is what a code
  // is validated against.
  var PARAMS = ['postnr', 'kommune', 'landsdel', 'dkregion'];
  var LAYER_TITLES = { kommune: 'Kommune', landsdel: 'Landsdel', region: 'Region', postnummer: 'Postnr' };
  var TAB_ORDER = ['region', 'landsdel', 'kommune', 'postnummer'];
  var DEFAULT_TAB = 'kommune';
  var SEARCH_CAP = 30;           // rows shown per layer while searching
  var SEARCH_DEBOUNCE_MS = 100;
  var SHEET_QUERY = '(max-width: 600px)'; // keep in step with style.css
  var BESIDE_GAP = 8;            // px between a `beside` popover and its anchor
  var SHARE_FEEDBACK_MS = 1500;  // the Share button's check after a copy (#1030 M3)
  var SHARE_LABEL = 'Share a link to this area on the map';

  var _sel = null;       // {param, code}, or null for all of Denmark
  var _valid = false;    // _sel has been checked against the config
  var _config = null;    // parseConfig() result, null until loaded or when off
  var _loading = null;   // the config request, shared by init() and ready()
  var _listeners = [];
  var _container = null;
  var _ui = null;        // the rendered control (see render())
  // #1040 M1, #1781 and #2069: a kiosk ('kiosk') or a link-only route
  // ('link') takes its area from the link. Nothing is saved; a page whose
  // link names no area restores the saved choice. 'link' is any link whose
  // area is not the saved one (a tap on a place, a shared link, Home's
  // onward links) and a Digest share link (areaMode=link, which owns "no
  // area" too). The visitor's own pick or clear in the control ends it: that
  // is saved as anywhere else, and LINK_PARAM leaves the URL. A kiosk stays
  // a kiosk.
  var _linkOnly = false;
  var LINK_PARAM = 'areaMode';
  var _opts = null;      // init()'s opts, to draw the control again (#740 M3d)

  /* ---------- #740 M3d: the viewer's settings ---------- */

  /* The customizer's `dagi` section (public/customize-v2.js) and the one
   * rule for it, shared by the customizer and this file:
   *   - showControl: the control is shown. Off: no control, a link's DAGI
   *     param is stripped and ignored, and nothing is filtered; the saved
   *     choice is kept (not applied) and comes back when it is on again;
   *   - showHiddenNotice: the notice that nodes with no position are left
   *     out (hiddenNotice/hiddenShort, on every page). Off: '' and the count
   *     is not asked for.
   * Both on by default, so a viewer who never opens the customizer sees no
   * change. There is no server-side default. */
  var SETTING_KEYS = ['showControl', 'showHiddenNotice'];
  var SETTING_DEFAULTS = { showControl: true, showHiddenNotice: true };

  function validSetting(key, v) {
    return SETTING_KEYS.indexOf(key) >= 0 && typeof v === 'boolean';
  }

  /** The viewer's section as it stands: the customizer's effective config
   *  once it has booted, else its stored overrides. The router asks before
   *  the customizer's init() (it waits for two config requests), and a cold
   *  link must not be applied in that window; there is no server default,
   *  so the stored overrides are the whole answer then. */
  function storedSection() {
    try {
      var C = window._customizerV2;
      if (C && !C.initDone && typeof C.readOverrides === 'function') return C.readOverrides().dagi;
      return window.SITE_CONFIG && window.SITE_CONFIG.dagi;
    } catch (e) { return null; }
  }

  /** The effective settings: `section` (default: the viewer's) over the
   *  defaults, valid values only. */
  function settings(section) {
    var src = section === undefined ? storedSection() : section;
    var out = {};
    SETTING_KEYS.forEach(function (k) {
      out[k] = src && typeof src === 'object' && Object.prototype.hasOwnProperty.call(src, k) &&
        validSetting(k, src[k]) ? src[k] : SETTING_DEFAULTS[k];
    });
    return out;
  }

  var _off = false;      // showControl is off: no control, no selection
  var _keep;             // the page-owned param of the last syncFromUrl (Home's postnr)

  /* ---------- pure helpers ---------- */

  /** Lower case, æ/ø/å spelt out, other accents and punctuation dropped,
   *  so "Ærø", "aeroe" and "AERØ" compare equal, as do "Århus" and
   *  "aarhus". */
  function normalize(s) {
    var t = String(s == null ? '' : s).toLowerCase()
      .replace(/æ/g, 'ae').replace(/ø/g, 'oe').replace(/å/g, 'aa');
    if (t.normalize) t = t.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
    return t.replace(/[^a-z0-9]+/g, ' ').trim();
  }

  /** #1326 M2: the loose key of a normalised string, for ø typed as "o"
   *  and å as "a" ("Kobenhavn", "Arhus", "Alborg"). Used only when the
   *  normalised key finds nothing, so "aa" and "oe" still match first. Over
   *  the embedded asset it maps no two kommune names, and no two
   *  postnummer names, to the same key (test-issue-1326-kommune-search.js). */
  function looseKey(norm) {
    return norm.replace(/aa/g, 'a').replace(/oe/g, 'o');
  }

  // #1326 M2 (owner decision 5): the only aliases, as normalised whole
  // queries. Other towns need none: a town inside a kommune is a
  // postnummer name, or the kommune's name by word start.
  var NAME_ALIASES = { copenhagen: 'koebenhavn', kbh: 'koebenhavn' };
  var KOMMUNE_SUFFIX = / kommunes?$/;

  /** The normalised query a name search runs on: a trailing "kommune" or
   *  "kommunes" dropped ("Roskilde Kommune") and an alias replaced. */
  function nameQuery(query) {
    var q = normalize(query).replace(KOMMUNE_SUFFIX, '');
    return Object.prototype.hasOwnProperty.call(NAME_ALIASES, q) ? NAME_ALIASES[q] : q;
  }

  var _collator = null;
  /** Danish collation when the browser has it, else the normalised form. */
  function compareNames(a, b) {
    if (_collator === null) {
      try {
        _collator = (typeof Intl !== 'undefined' && Intl.Collator.supportedLocalesOf(['da']).length)
          ? new Intl.Collator('da') : false;
      } catch (e) { _collator = false; }
    }
    if (_collator) return _collator.compare(a.name, b.name);
    return a.norm < b.norm ? -1 : a.norm > b.norm ? 1 : 0;
  }

  function layerTitle(layer) {
    return LAYER_TITLES[layer] || (layer.charAt(0).toUpperCase() + layer.slice(1));
  }

  /** One selectable row from a config area. */
  function makeEntry(layer, param, a) {
    var code = String(a.code);
    var name = String(a.name == null ? '' : a.name);
    var norm = normalize(name);
    // loose: #1326 M2, precomputed here so a keystroke only compares.
    var e = { layer: layer, param: param, code: code, name: name, codes: null, meta: '', norm: norm, loose: looseKey(norm) };
    if (Array.isArray(a.codes) && a.codes.length > 1) {
      // Street postcodes: one row per group (M2's `codes`), never its members.
      e.codes = a.codes.map(String).sort();
      e.label = e.codes[0] + '–' + e.codes[e.codes.length - 1] + ' ' + name;
      e.meta = e.codes.length + ' street postcodes';
    } else if (layer === 'postnummer') {
      e.label = code + ' ' + name;
    } else if (a.outsideKommune) {
      e.label = name + ' (outside the kommune division)';
    } else {
      e.label = name;
    }
    return e;
  }

  /** The config in the shape the control uses, or null when DAGI is off or
   *  the body is not a config. */
  function parseConfig(data) {
    if (!data || data.enabled !== true || !Array.isArray(data.layers)) return null;
    var layers = [];
    data.layers.forEach(function (l) {
      if (!l || typeof l.layer !== 'string' || typeof l.param !== 'string' || !Array.isArray(l.areas)) return;
      var entries = l.areas.filter(function (a) { return a && a.code != null; })
        .map(function (a) { return makeEntry(l.layer, l.param, a); });
      if (l.layer === 'postnummer') entries.sort(function (a, b) { return a.code < b.code ? -1 : a.code > b.code ? 1 : 0; });
      else entries.sort(compareNames);
      layers.push({ layer: l.layer, param: l.param, title: layerTitle(l.layer), entries: entries });
    });
    layers.sort(function (a, b) {
      var ia = TAB_ORDER.indexOf(a.layer), ib = TAB_ORDER.indexOf(b.layer);
      return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
    });
    var source = data.source && typeof data.source === 'object' ? data.source : {};
    // #1034 M2: the gap list's recruiting links (dagi.gapLinks), strings
    // only; the Areas tab checks each URL before it links it.
    var gl = data.gapLinks && typeof data.gapLinks === 'object' ? data.gapLinks : {};
    var gapLinks = {
      observerGuideUrl: typeof gl.observerGuideUrl === 'string' ? gl.observerGuideUrl : '',
      hardwareUrl: typeof gl.hardwareUrl === 'string' ? gl.hardwareUrl : '',
    };
    return { credit: typeof data.credit === 'string' ? data.credit : '', source: source, layers: layers, gapLinks: gapLinks };
  }

  /** The entry a {param, code} selects (a street-postcode member selects
   *  its group), or null. */
  function findEntry(sel) {
    if (!sel || !_config) return null;
    for (var i = 0; i < _config.layers.length; i++) {
      var l = _config.layers[i];
      if (l.param !== sel.param) continue;
      for (var j = 0; j < l.entries.length; j++) {
        var e = l.entries[j];
        if (e.code === sel.code || (e.codes && e.codes.indexOf(sel.code) >= 0)) return e;
      }
    }
    return null;
  }

  /** Whether `e` matches the normalised query `q`: a word start in the name,
   *  or a code prefix (a group matches on any member). Returns null for no
   *  match, else the note to show ('' or "includes 1051"). */
  function matchEntry(e, q, loose) {
    if (!q) return '';
    if ((' ' + (loose ? e.loose : e.norm)).indexOf(' ' + q) >= 0) return '';
    if (loose) return null;
    if (!/^[0-9]+$/.test(q)) return null;
    if (e.code.indexOf(q) === 0) return '';
    if (!e.codes) return null;
    for (var i = 0; i < e.codes.length; i++) {
      if (e.codes[i].indexOf(q) === 0) return e.codes[i] === q ? 'includes ' + q : '';
    }
    return null;
  }

  function anyMatch(layers, q, loose) {
    for (var i = 0; i < layers.length; i++) {
      var es = layers[i].entries;
      for (var j = 0; j < es.length; j++) if (matchEntry(es[j], q, loose) !== null) return true;
    }
    return false;
  }

  /** #1326 M2: how `query` is matched over `layers` (config layers), one
   *  rule for the control's search and Home's name lookup (owner decision
   *  4): the normalised key first, then the loose key, then the same two
   *  without a trailing genitive "s" ("Københavns"). The first try with a
   *  hit in any of the layers wins. null for an empty query, else {q,
   *  loose, test(e) → note or null, whole(e)}: whole is true when the
   *  entry's whole name is the query in either spelling: "Fano" is a word
   *  start of the key "fanoe", so the exact key wins, and it is still all
   *  of Fanø. */
  function matcherFor(query, layers) {
    var base = nameQuery(query);
    if (!base) return null;
    var tries = [base];
    if (/[a-z]s$/.test(base)) tries.push(base.slice(0, -1));
    var q = base, loose = false;
    var digits = /^[0-9]+$/.test(base);
    for (var i = 0; i < tries.length; i++) {
      if (anyMatch(layers, tries[i], false)) { q = tries[i]; loose = false; break; }
      if (!digits && anyMatch(layers, looseKey(tries[i]), true)) { q = looseKey(tries[i]); loose = true; break; }
    }
    var lq = looseKey(q);
    return {
      q: q, loose: loose,
      test: function (e) { return matchEntry(e, q, loose); },
      whole: function (e) { return e.loose === lq || (!loose && e.norm === q); },
    };
  }

  /** Search every layer: [{layer, param, title, hits: [{code, label, note}],
   *  more}] for the layers with a hit, at most SEARCH_CAP hits each. param
   *  is the layer's link param (the TV mode dialog writes it, #1040 M3). */
  function search(query) {
    if (!_config) return [];
    var m = matcherFor(query, _config.layers);
    if (!m) return [];
    var out = [];
    _config.layers.forEach(function (l) {
      var hits = [], total = 0;
      l.entries.forEach(function (e) {
        var note = m.test(e);
        if (note === null) return;
        total++;
        if (hits.length < SEARCH_CAP) hits.push({ code: e.code, label: e.label, note: note });
      });
      if (total) out.push({ layer: l.layer, param: l.param, title: l.title, hits: hits, more: total - hits.length });
    });
    return out;
  }

  function publicEntry(e) {
    return { layer: e.layer, param: e.param, code: e.code, name: e.name, label: e.label, title: layerTitle(e.layer),
      codes: e.codes ? e.codes.slice() : null };
  }

  /** #1326 M2: the entries of `layers` (layer names, in that order; each
   *  layer in the config's order) whose name matches `query` by
   *  matcherFor's rule, for a page that looks an area up by name without
   *  selecting it (Home's Find your area). Each is entryFor's shape plus
   *  `whole` (the whole name is the query). [] before the config or for an
   *  empty query; the selection, the storage and the URL are never touched,
   *  and nothing is requested. One pass over the layers, keys precomputed. */
  function findByName(query, layers) {
    if (!_config || !Array.isArray(layers)) return [];
    var ls = [];
    layers.forEach(function (name) {
      for (var i = 0; i < _config.layers.length; i++) if (_config.layers[i].layer === name) ls.push(_config.layers[i]);
    });
    var m = matcherFor(query, ls);
    if (!m) return [];
    var out = [];
    ls.forEach(function (l) {
      l.entries.forEach(function (e) {
        if (m.test(e) === null) return;
        var h = publicEntry(e);
        h.whole = m.whole(e);
        out.push(h);
      });
    });
    return out;
  }

  /** The Nodes notice for `n` nodes with no position. The server counts the
   *  whole node list, not only what the page's other filters keep, so the
   *  wording does not claim more (#740 owner decision). '' for none, and
   *  with the viewer's showHiddenNotice off (#740 M3d). */
  function hiddenNotice(n) {
    n = Number(n) || 0;
    if (n <= 0 || !settings().showHiddenNotice) return '';
    return (n === 1 ? '1 node has' : n + ' nodes have') +
      ' no position, so no Danish-area filter can include ' + (n === 1 ? 'it' : 'them') +
      '. The count covers all nodes, before the other filters.';
  }

  /** hiddenNotice's count in a few words, for a one-line notice (Live,
   *  #1055 owner report): short enough that the line, with the rule, fits
   *  a 360 px phone. '' for none, or with showHiddenNotice off. */
  function hiddenShort(n) {
    n = Number(n) || 0;
    if (n <= 0 || !settings().showHiddenNotice) return '';
    return (n === 1 ? '1 node' : n + ' nodes') + ' not on map';
  }

  /** GET /api/config/dagi/polygons as Leaflet rings: every feature's
   *  rings, each [lon0, lat0, dlon, dlat, …] in quantum degrees with the
   *  closing vertex implicit, summed and swapped to [lat, lon]. The rings
   *  are one even-odd shape (holes and islands alike), so they are drawn as
   *  one polygon. bounds is [[south, west], [north, east]], null for none.
   *  vertex(lat, lon), when given, makes each vertex instead of [lat, lon]
   *  (the choropleth makes Leaflet's own LatLngs, so Leaflet does not
   *  convert 44K postnummer vertices a second time). */
  function decodeRings(resp, vertex) {
    var out = { rings: [], bounds: null, vertices: 0 };
    var q = resp && Number(resp.quantum);
    if (!q || !isFinite(q) || q <= 0 || !Array.isArray(resp.features)) return out;
    var s = Infinity, w = Infinity, n = -Infinity, e = -Infinity;
    resp.features.forEach(function (f) {
      if (!f || !Array.isArray(f.rings)) return;
      f.rings.forEach(function (r) {
        if (!Array.isArray(r) || r.length < 6) return;
        var ring = new Array(r.length >> 1);
        var x = 0, y = 0;
        for (var i = 0, k = 0; i + 1 < r.length; i += 2, k++) {
          x += r[i]; y += r[i + 1];
          var lat = y * q, lon = x * q;
          ring[k] = vertex ? vertex(lat, lon) : [lat, lon];
          if (lat < s) s = lat; if (lat > n) n = lat;
          if (lon < w) w = lon; if (lon > e) e = lon;
        }
        out.rings.push(ring);
        out.vertices += ring.length;
      });
    });
    if (out.vertices) out.bounds = [[s, w], [n, e]];
    return out;
  }

  /* ---------- state ---------- */

  function cleanSel(v) {
    if (!v || typeof v.param !== 'string' || PARAMS.indexOf(v.param) < 0) return null;
    if (typeof v.code !== 'string' || !v.code) return null;
    return { param: v.param, code: v.code };
  }

  function loadFromStorage() {
    try { return cleanSel(JSON.parse(localStorage.getItem(LS_KEY))); } catch (e) { return null; }
  }

  function saveToStorage() {
    if (_linkOnly) return; // a link-only route saves nothing
    try {
      if (_sel) localStorage.setItem(LS_KEY, JSON.stringify(_sel));
      else localStorage.removeItem(LS_KEY);
    } catch (e) { /* storage blocked */ }
  }

  _off = !settings().showControl;
  _sel = _off ? null : loadFromStorage();

  function sameSel(a, b) {
    if (!a || !b) return !a && !b;
    return a.param === b.param && a.code === b.code;
  }

  function notify() {
    var s = getSelected();
    _listeners.forEach(function (fn) { fn(s); });
  }

  function decodeParam(s) {
    try { return decodeURIComponent(s.replace(/\+/g, ' ')); } catch (e) { return s; }
  }

  /** The DAGI params in a hash: {present, sel, pairs, kiosk}. `present` is
   *  true when any DAGI param is there (even empty); `sel` is the most
   *  specific one with a value (the first of a repeated param), or null;
   *  `pairs` are the DAGI pairs as written; `kiosk` is kiosk=1. */
  function parseUrl(hash) {
    var h = String(hash || '');
    var q = h.indexOf('?');
    var found = {};
    var present = false, pairs = [], kiosk = false;
    if (q >= 0) {
      h.slice(q + 1).split('&').forEach(function (pair) {
        var eq = pair.indexOf('=');
        var k = decodeParam(eq < 0 ? pair : pair.slice(0, eq));
        if (k === 'kiosk') { kiosk = kiosk || (eq >= 0 && pair.slice(eq + 1) === '1'); return; }
        if (PARAMS.indexOf(k) < 0) return;
        present = true;
        pairs.push(pair);
        var v = eq < 0 ? '' : decodeParam(pair.slice(eq + 1)).trim();
        if (v && !(k in found)) found[k] = v;
      });
    }
    var sel = null;
    PARAMS.some(function (p) {
      if (!(p in found)) return false;
      sel = { param: p, code: found[p] };
      return true;
    });
    return { present: present, sel: sel, pairs: pairs, kiosk: kiosk };
  }

  /** Put the selection in the current hash with replaceState: its param
   *  set, every other DAGI param removed, other params kept. */
  function writeUrl(drop) {
    if (!window.URLState || !window.location || !window.history) return;
    var hash = String(window.location.hash || '');
    if (hash.indexOf('#/') !== 0) return;
    var upd = {};
    PARAMS.forEach(function (p) { upd[p] = ''; });
    if (drop) upd[drop] = '';
    if (_sel) upd[_sel.param] = _sel.code;
    var next = window.URLState.updateHashParams(upd, hash);
    if (next === hash) return;
    try { window.history.replaceState(window.history.state, '', next); } catch (e) { /* Safari throttles replaceState */ }
  }

  /** writeUrl() for a page with no URL builder of its own (Live, #1055 M2),
   *  so a saved choice is in the link the page shows. A hash that already
   *  says what is selected (or, with none, has no DAGI param) is left as
   *  written: a rebuild through URLState re-encodes commas (tour=A,B) and
   *  drops empty params (region=), which other links rely on (#998, #883). */
  function writeHash() {
    var u = parseUrl(window.location && window.location.hash);
    if (_sel ? sameSel(u.sel, _sel) : !u.present) return;
    writeUrl();
  }

  /** writeUrl() for a link as written: the DAGI pairs leave the current
   *  hash and the selection, if any, takes its own param's place (else the
   *  first DAGI pair's), with replaceState. Every other pair stays as
   *  written, so tour=, tour=A,B and region= are kept (#1040 review F3),
   *  which a rebuild through URLState would not do. keep (optional) is a
   *  page-owned param (syncFromUrl's) that stays as written too. */
  function putInUrl(keep) {
    if (!window.location || !window.history) return;
    var hash = String(window.location.hash || '');
    var q = hash.indexOf('?');
    if (hash.indexOf('#/') !== 0 || q < 0) return;
    var rest = [], at = -1, first = -1;
    hash.slice(q + 1).split('&').forEach(function (p) {
      var eq = p.indexOf('=');
      var k = decodeParam(eq < 0 ? p : p.slice(0, eq));
      if (PARAMS.indexOf(k) < 0 || k === keep) { rest.push(p); return; }
      if (first < 0) first = rest.length;
      if (_sel && at < 0 && k === _sel.param) at = rest.length;
    });
    if (_sel) rest.splice(at >= 0 ? at : Math.max(0, first), 0, hashParam());
    var next = hash.slice(0, q) + (rest.length ? '?' + rest.join('&') : '');
    if (next === hash) return;
    try { window.history.replaceState(window.history.state, '', next); } catch (e) { /* Safari throttles replaceState */ }
  }

  /** Check the selection against the loaded config. Unknown: dropped from
   *  the selection, the storage and the URL; nothing was sent with it, so
   *  nobody is told. keep (optional): syncFromUrl's page-owned param,
   *  which the URL rewrite leaves as written (#1211 H1). */
  function validate(keep) {
    if (!_sel || !_config) { _valid = false; return; }
    if (findEntry(_sel)) { _valid = true; return; }
    _sel = null;
    _valid = false;
    saveToStorage();
    putInUrl(keep);
  }

  /** The config, fetched once per page session. A failed request leaves
   *  the saved selection alone (unsent) and is retried on the next call;
   *  `enabled: false` is a loaded config with no layers. */
  function load() {
    if (_loading) return _loading;
    var p = fetch('/api/config/dagi')
      .then(function (r) { return r.ok ? r.json() : Promise.reject(new Error('HTTP ' + r.status)); })
      .then(function (data) {
        _config = parseConfig(data) || { credit: '', source: {}, layers: [] };
        validate();
        return _config;
      }, function () {
        if (_loading === p) _loading = null;
        return null;
      });
    _loading = p;
    return p;
  }

  /** Resolves once the selection may be sent: at once with no selection,
   *  else after the config has loaded and checked it. */
  function ready() {
    if (!_sel || _valid) return Promise.resolve();
    return load().then(function () {});
  }

  /** #2069: a link's DAGI param is the selection on the page it opens and
   *  is never saved (link-only, 'link'), unless it names the saved choice
   *  (nothing to keep apart then). A hash with no DAGI param restores the
   *  saved choice after a link; otherwise it keeps the selection. So the
   *  menu's plain links (#/live) bring the reader's own choice back, and a
   *  reload or Back on the linked page shows the link's area again.
   *  The router calls this before the new page's init(). Several params:
   *  the most specific wins and the rest leave the URL. keep (optional)
   *  names a param the page owns (Home's ?postnr=, #1039 M1): it is neither
   *  applied nor saved, and stays in the URL. Returns whether the selection
   *  changed.
   *  A kiosk hash (#1040 M1) or a router's linkOnly option (#1781) owns its
   *  area, or none. A hash that already states the selection alone is not
   *  rewritten; any other has its DAGI pairs replaced in place, so tour=,
   *  tour=A,B and every= stay as written. */
  function syncFromUrl(hash, keep, options) {
    var before = _sel;
    _keep = keep; // the customizer's change event (gate) leaves it too (#1236 F1)
    gate(keep);
    var src = hash;
    if (keep && window.URLState) {
      var drop = {};
      drop[keep] = '';
      src = window.URLState.updateHashParams(drop, String(hash || ''));
    }
    var u = parseUrl(src);
    var linkOnly = u.kiosk ? 'kiosk'
      : (options && options.linkOnly) || (u.sel && !sameSel(u.sel, loadFromStorage())) ? 'link' : false;
    // #740 M3d: with the control off a link's DAGI params are stripped and
    // ignored (owner decision 6); nothing is applied or saved.
    if (_off) {
      _linkOnly = linkOnly;
      if (u.present) putInUrl(keep);
      return announce(before);
    }
    var next = u.sel;
    var stored = false; // next came from the storage: nothing to save
    if (linkOnly) {
      _linkOnly = linkOnly;
    } else if (_linkOnly) {
      _linkOnly = false;
      if (!next) { next = loadFromStorage(); stored = true; }
    } else if (!next) {
      return announce(before);
    }
    if (!sameSel(_sel, next)) {
      _sel = next;
      _valid = false;
      if (!stored) saveToStorage();
    }
    if (u.sel && !(u.pairs.length === 1 && u.pairs[0] === hashParam())) putInUrl(keep);
    if (_config) validate(keep);
    return announce(before);
  }

  /** After a change of the selection from `before`: the trigger redrawn and
   *  the listeners told. Returns whether it changed. */
  function announce(before) {
    if (sameSel(before, _sel)) return false;
    if (_ui) updateTrigger();
    notify();
    return true;
  }

  /** #740 M3d: follow showControl. Off: the selection is dropped (the saved
   *  choice is kept), the control taken down and the DAGI params leave the
   *  URL. On again: the saved choice (none in kiosk or on a Digest link)
   *  is the selection, checked as at load, and the control drawn where
   *  init() put it. The caller announces the change. keep: syncFromUrl's. */
  function gate(keep) {
    var off = !settings().showControl;
    if (off === _off) return;
    _off = off;
    _valid = false;
    if (off) {
      _sel = null;
      if (_ui) teardown();
      if (_container) { _container.textContent = ''; _container.style.display = 'none'; }
      putInUrl(keep);
      return;
    }
    // #2069: a plain link's area left the URL with the control (putInUrl),
    // so the page has no link area left: the saved choice is back. A Digest
    // link keeps LINK_PARAM in its URL and still owns its area (none now).
    if (_linkOnly === 'link' && !linkParamInHash()) _linkOnly = false;
    _sel = _linkOnly ? null : loadFromStorage();
    if (_config) validate(keep);
    if (_container && _config) render(_container, _opts);
  }

  /** #1781: the current hash has areaMode=link (a Digest share link). */
  function linkParamInHash() {
    var h = String((window.location && window.location.hash) || '');
    var q = h.indexOf('?');
    return q >= 0 && h.slice(q + 1).split('&').indexOf(LINK_PARAM + '=link') >= 0;
  }

  /** The customizer's change event: follow showControl at once. The
   *  current page's own param (Home's ?postnr=) stays in the URL. */
  function onSettingsChanged() {
    var before = _sel;
    gate(_keep);
    announce(before);
  }

  /** #740 M3d: whether the viewer shows the control (showControl); off,
   *  nothing can be picked. */
  function controlShown() { return !_off; }

  function getSelected() { return _sel ? { param: _sel.param, code: _sel.code } : null; }

  /** Whether a hash names a Danish area (a DAGI param with a value). The
   *  Map and Live ask it of the link they were opened with, before any
   *  saved choice is written into the hash (#740 owner decision of
   *  2026-12-10: such a link fits the map to the area). */
  function inHash(hash) { return !!parseUrl(hash).sel; }

  /** "kommune=0751" for a page's own URL builder (even before the check, so
   *  a rewrite keeps a pending link), '' for none. */
  function hashParam() {
    return _sel ? encodeURIComponent(_sel.param) + '=' + encodeURIComponent(_sel.code) : '';
  }

  /** "&kommune=0751" for an API request, only once the code is known. */
  function queryString() {
    return _sel && _valid ? '&' + hashParam() : '';
  }

  /** "layer=kommune&code=0751" for the polygon endpoint, only once the
   *  code is known; '' for none. A street-postcode member asks for its
   *  group, so the group is fetched (and cached) once. */
  function polygonQuery() {
    return _valid ? polygonQueryFor(_sel) : '';
  }

  /** #1221: polygonQuery() for any {param, code}, for a page that shows an
   *  area without selecting it (the Map's ?showpostnr=, a Position link).
   *  '' before the config or for an unknown code; the selection, the
   *  storage and the URL are never touched. */
  function polygonQueryFor(sel) {
    var e = findEntry(cleanSel(sel));
    return e ? 'layer=' + encodeURIComponent(e.layer) + '&code=' + encodeURIComponent(e.code) : '';
  }

  /** Resolves true when DAGI is on (the config loaded with layers). A
   *  failed config request reads as off until the next call retries. */
  function enabled() {
    return load().then(function (c) { return !!(c && c.layers.length); });
  }

  /** #1034 M2: the loaded config's gap links {observerGuideUrl,
   *  hardwareUrl} ('' when not configured; both '' before the config). */
  function gapLinks() {
    return (_config && _config.gapLinks) || { observerGuideUrl: '', hardwareUrl: '' };
  }

  /** The checked selection's entry, {layer, param, code, name, label,
   *  title}, or null before the check (findEntry needs the config, and a
   *  loaded config has checked the selection) or with no selection. A
   *  street postcode member gives its group (code is the group key). */
  function selectedEntry() {
    var e = findEntry(_sel);
    return e ? { layer: e.layer, param: e.param, code: e.code, name: e.name, label: e.label, title: layerTitle(e.layer) } : null;
  }

  /** #1039 M1: the entry any {param, code} names (selectedEntry's shape
   *  plus `codes`, a street-postcode group's members or null), for a page
   *  that looks an area up without selecting it (Home's Find your area).
   *  A member gives its group. null before the config or for an unknown
   *  code; the selection, the storage and the URL are never touched. */
  function entryFor(sel) {
    var e = findEntry(cleanSel(sel));
    return e ? publicEntry(e) : null;
  }

  /** The credit line (the DAGI credit, Licence and Terms) as a new element
   *  for any page that shows DAGI data (#1002); null before the config. */
  function creditElement() {
    return _config && _config.credit ? buildCredit() : null;
  }

  function triggerLabel() {
    var e = findEntry(_sel);
    if (!e) return 'Denmark: All';
    return layerTitle(e.layer) + ': ' + e.label;
  }

  /** The one path a pick or a clear takes: saved, in the URL, rendered and
   *  announced once. On a link-only route (#1781, #2069) the pick is the
   *  visitor's own: the route stops owning the area, so it is saved and
   *  LINK_PARAM leaves the URL; a pick of the area the link already shows
   *  is saved too, with nothing to announce. Elsewhere the same selection
   *  again changes nothing. A kiosk stays a kiosk. */
  function applySelection(next) {
    var released = _linkOnly === 'link';
    if (sameSel(_sel, next)) {
      if (released) { _linkOnly = false; saveToStorage(); writeUrl(LINK_PARAM); }
      return false;
    }
    if (released) _linkOnly = false;
    _sel = next;
    _valid = !!next;
    saveToStorage();
    writeUrl(released ? LINK_PARAM : '');
    if (_ui) updateTrigger();
    notify();
    return true;
  }

  /** #1002 M2: pick an area from outside the control (a row of the Areas
   *  (DAGI) comparison), the same path as a pick in the panel. Before the
   *  config has loaded, or for a code it does not know, nothing changes.
   *  Returns whether the selection changed. */
  function select(sel) {
    var next = cleanSel(sel);
    if (_off || !next || !_config || !findEntry(next)) return false;
    return applySelection(next);
  }

  /** #2069: clear the selection from outside the control (Live's area
   *  chip), the same path as the control's clear: a choice, so it is saved.
   *  Returns whether the selection changed. */
  function clear() {
    return _off ? false : applySelection(null);
  }

  // labelFor()'s maps, {param: {code: label}}. The config is fetched once
  // per page session, so they are never stale.
  var _labels = {};

  /** #1002 M2: the label the control shows for an area of `param`
   *  (makeEntry's rule: "1050–1473 København K" for a street-postcode
   *  group, "8000 Aarhus C" for a postnummer, "Christiansø (outside the
   *  kommune division)"), so a page that lists areas reads as the filter
   *  does. The code is a config code (a group's key, not a member). One
   *  map per param, built on the first call: O(1) per lookup. '' before
   *  the config or for an unknown code. */
  function labelFor(param, code) {
    if (!_config) return '';
    var m = _labels[param];
    if (!m) {
      m = _labels[param] = {};
      _config.layers.forEach(function (l) {
        if (l.param === param) l.entries.forEach(function (e) { m[e.code] = e.label; });
      });
    }
    return m[String(code)] || '';
  }

  /** #740 M3c: for a page part (an Analytics tab) that does not filter by
   *  the selection, the line that says so; '' without a checked one. */
  function notAppliedNotice() {
    if (!queryString()) return '';
    return 'The Danish area filter (' + triggerLabel() + ') does not apply to this tab: it shows data from all areas.';
  }

  // GET /api/analytics/dagi-unpositioned, shared for HIDDEN_TTL_MS.
  var HIDDEN_URL = '/api/analytics/dagi-unpositioned';
  var HIDDEN_TTL_MS = 60000;
  var _hidden = null; // {at, p}

  /** #740 M3c: how many nodes have no position, for hiddenNotice() where the
   *  page's own answers do not carry dagi.unpositionedHidden (Analytics).
   *  The count does not depend on the selection, so one request serves
   *  every tab and selection for a minute. A failed request answers 0 (no
   *  notice) and is asked again on the next call. With showHiddenNotice
   *  off (#740 M3d) nothing is asked: 0. */
  function hiddenCount() {
    if (!settings().showHiddenNotice) return Promise.resolve(0);
    var now = Date.now();
    if (_hidden && now - _hidden.at < HIDDEN_TTL_MS) return _hidden.p;
    var entry = { at: now, p: null };
    entry.p = fetch(HIDDEN_URL)
      .then(function (r) { return r.ok ? r.json() : Promise.reject(new Error('HTTP ' + r.status)); })
      .then(function (d) { return Math.max(0, Number(d && d.unpositionedHidden) || 0); }, function () {
        if (_hidden === entry) _hidden = null;
        return 0;
      });
    _hidden = entry;
    return entry.p;
  }

  function onChange(fn) { _listeners.push(fn); return fn; }
  function offChange(fn) { _listeners = _listeners.filter(function (f) { return f !== fn; }); }

  /* ---------- the control ---------- */

  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }

  function setHidden(n, v) { if (n.hidden !== v) n.hidden = v; }

  // Phosphor icons from the shared sprite (#1648: icons, not emoji). Each
  // href is a literal, so the XSS sink gate sees no variable URL.
  var SVG_NS = 'http://www.w3.org/2000/svg';
  function spriteUse() { return document.createElementNS(SVG_NS, 'use'); }
  function icon(use) {
    var svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('class', 'ph-icon');
    svg.setAttribute('aria-hidden', 'true');
    svg.appendChild(use);
    return svg;
  }
  function closeIcon() { var u = spriteUse(); u.setAttribute('href', '/icons/phosphor-sprite.svg#ph-x'); return icon(u); }
  function shareIcon() { var u = spriteUse(); u.setAttribute('href', '/icons/phosphor-sprite.svg#ph-share-network'); return icon(u); }
  function checkIcon() { var u = spriteUse(); u.setAttribute('href', '/icons/phosphor-sprite.svg#ph-check-circle'); return icon(u); }

  function isSheet() {
    try { return !!(window.matchMedia && window.matchMedia(SHEET_QUERY).matches); } catch (e) { return false; }
  }
  function isTouch() {
    try { return !!(window.matchMedia && window.matchMedia('(pointer: coarse)').matches); } catch (e) { return false; }
  }

  function updateTrigger() {
    var ui = _ui;
    ui.label.textContent = triggerLabel();
    var on = !!findEntry(_sel);
    setHidden(ui.clear, !on);
    setHidden(ui.share, !on || ui.noShare);
    if (on) ui.wrap.classList.add('dagi-active');
    else ui.wrap.classList.remove('dagi-active');
    if (ui.panel) markSelected();
  }

  function markSelected() {
    var cur = findEntry(_sel);
    builtRows().forEach(function (r) { r.el.setAttribute('aria-selected', String(r.entry === cur)); });
    _ui.allRow.setAttribute('aria-selected', String(!cur));
  }

  /** The trigger (and a clear button when something is selected). The picker itself is
   *  built on first open. opts.beside: see init(). */
  function render(container, opts) {
    if (_ui && _ui.container === container) teardown();
    container.textContent = '';
    if (_off || !_config || !_config.layers.length) {
      container.style.display = 'none';
      return;
    }
    container.style.display = '';
    var wrap = el('div', 'dagi-filter-wrap');
    wrap.setAttribute('role', 'group');
    wrap.setAttribute('aria-label', 'Danish area filter');
    var trigger = el('button', 'region-dropdown-trigger dagi-trigger');
    trigger.type = 'button';
    trigger.setAttribute('aria-haspopup', 'dialog');
    trigger.setAttribute('aria-expanded', 'false');
    var label = el('span', 'dagi-trigger-label');
    trigger.appendChild(label);
    trigger.appendChild(el('span', 'dagi-trigger-caret', ' ▾'));
    var clear = el('button', 'dagi-clear');
    clear.appendChild(closeIcon());
    clear.type = 'button';
    clear.setAttribute('aria-label', 'Clear the Danish area filter');
    clear.setAttribute('title', 'Clear the Danish area filter');
    // #1030 M3: Share, beside the clear button while an area is selected.
    var share = el('button', 'dagi-share');
    share.type = 'button';
    share.setAttribute('aria-label', SHARE_LABEL);
    share.setAttribute('title', SHARE_LABEL);
    share.appendChild(shareIcon());
    var status = el('span', 'sr-only dagi-share-status');
    status.setAttribute('role', 'status');
    status.setAttribute('aria-live', 'polite');
    wrap.appendChild(trigger);
    wrap.appendChild(share);
    wrap.appendChild(clear);
    wrap.appendChild(status);
    container.appendChild(wrap);

    _ui = { container: container, wrap: wrap, trigger: trigger, label: label, clear: clear, share: share, status: status,
      panel: null, rows: null, timer: null, shareTimer: null, offs: [], beside: (opts && opts.beside) || null,
      noShare: !!(opts && opts.share === false) };
    share.addEventListener('click', function (e) {
      if (e && e.stopPropagation) e.stopPropagation();
      close(false);
      shareSelection();
    });
    trigger.addEventListener('click', function (e) {
      if (e && e.stopPropagation) e.stopPropagation();
      if (_ui && _ui.panel && !_ui.panel.hidden) close(false); else open();
    });
    clear.addEventListener('click', function (e) {
      if (e && e.stopPropagation) e.stopPropagation();
      close(false);
      applySelection(null);
      trigger.focus();
    });
    updateTrigger();
  }

  /** The Share button's click (#1030 M3). The link is AreaShare's, read
   *  now. A touch device with navigator.share opens the share sheet (a
   *  cancel does nothing, any other failure copies); everything else
   *  copies, with a check and a polite "Link copied" for a moment. */
  function shareSelection() {
    var AS = window.AreaShare;
    if (!_valid || !_sel || !AS || !_ui || _ui.noShare) return;
    var ui = _ui;
    shareOrCopy(AS.copyURL(_sel), triggerLabel(), function () { copied(ui); });
  }

  /** Share `link` (#1030 M3's rule, shared with Home's Find your area,
   *  #1039 M1): a touch device with navigator.share opens the share sheet
   *  (a cancel does nothing, any other failure copies); everything else
   *  copies, and onCopied runs once the copy succeeded. */
  function shareOrCopy(link, title, onCopied) {
    var nav = window.navigator;
    var copy = function () {
      if (typeof window.copyToClipboard === 'function') window.copyToClipboard(link, onCopied || function () {});
    };
    if (isTouch() && nav && typeof nav.share === 'function') {
      var p;
      try { p = nav.share({ title: title, url: link }); } catch (err) { copy(); return; }
      Promise.resolve(p).then(null, function (err) {
        if (!(err && err.name === 'AbortError')) copy();
      });
      return;
    }
    copy();
  }

  /** The Share button's check and a polite "Link copied" for a moment. */
  function copied(ui) {
    if (!ui || _ui !== ui) return;
    shareFeedback(ui, checkIcon(), 'Link copied');
    clearTimeout(ui.shareTimer);
    ui.shareTimer = setTimeout(function () {
      ui.shareTimer = null;
      shareFeedback(ui, shareIcon(), '');
    }, SHARE_FEEDBACK_MS);
  }

  function shareFeedback(ui, svg, said) {
    ui.share.textContent = '';
    ui.share.appendChild(svg);
    ui.status.textContent = said;
  }

  function buildRow(entry) {
    var b = el('button', 'dagi-option');
    b.type = 'button';
    b.setAttribute('role', 'option');
    b.appendChild(el('span', 'dagi-option-label', entry ? entry.label : 'All of Denmark'));
    var meta = el('span', 'dagi-option-meta', entry ? entry.meta : '');
    setHidden(meta, !(entry && entry.meta));
    b.appendChild(meta);
    b._dagiEntry = entry; // null = all of Denmark
    return { el: b, entry: entry, meta: meta };
  }

  function buildCredit() {
    var box = el('div', 'dagi-credit');
    box.appendChild(el('span', 'dagi-credit-text', _config.credit));
    var src = _config.source || {};
    [['Licence', src.licenseUrl], ['Terms', src.termsUrl]].forEach(function (l) {
      if (typeof l[1] !== 'string' || l[1].indexOf('https://') !== 0) return;
      box.appendChild(el('span', 'dagi-credit-sep', ' · '));
      var a = el('a', 'dagi-credit-link', l[0]);
      a.href = l[1];
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      box.appendChild(a);
    });
    return box;
  }

  /** The picker: header, search, layer tabs, one section per layer, the
   *  credit. Built once per render and then only shown, hidden and
   *  filtered (≤ 720 rows), never rebuilt; a section's rows are made on
   *  first use (fillSection). */
  function buildPanel() {
    var ui = _ui;
    var backdrop = el('div', 'dagi-backdrop');
    backdrop.hidden = true;
    var panel = el('div', ui.beside ? 'dagi-panel dagi-panel-beside' : 'dagi-panel');
    panel.hidden = true;
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-label', 'Filter by Danish area');
    panel.tabIndex = -1;

    var head = el('div', 'dagi-head');
    head.appendChild(el('span', 'dagi-title', 'Filter by Danish area'));
    var closeBtn = el('button', 'dagi-close');
    closeBtn.appendChild(closeIcon());
    closeBtn.type = 'button';
    closeBtn.setAttribute('aria-label', 'Close');
    head.appendChild(closeBtn);
    panel.appendChild(head);

    var input = el('input', 'dagi-search');
    input.type = 'search';
    input.setAttribute('placeholder', 'Search kommune, postnr, region…');
    input.setAttribute('aria-label', 'Search Danish areas by name or code');
    input.setAttribute('autocomplete', 'off');
    panel.appendChild(input);

    var tabs = el('div', 'dagi-tabs');
    tabs.setAttribute('role', 'tablist');
    panel.appendChild(tabs);

    var list = el('div', 'dagi-list');
    list.setAttribute('role', 'listbox');
    list.setAttribute('aria-label', 'Danish areas');
    var allRow = buildRow(null);
    list.appendChild(allRow.el);

    var sections = [], tabBtns = [];
    _config.layers.forEach(function (l) {
      var sec = el('div', 'dagi-section');
      sec.setAttribute('role', 'group');
      sec.setAttribute('aria-label', l.title);
      var secHead = el('div', 'dagi-section-head', l.title);
      sec.appendChild(secHead);
      var more = el('div', 'dagi-more');
      more.hidden = true;
      sec.appendChild(more);
      list.appendChild(sec);
      // Rows are made when the section is first needed (fillSection).
      sections.push({ layer: l.layer, entries: l.entries, el: sec, head: secHead, subs: [], rows: null, more: more });

      var t = el('button', 'dagi-tab');
      t.type = 'button';
      t.setAttribute('role', 'tab');
      t.appendChild(el('span', 'dagi-tab-label', l.title));
      t.appendChild(el('span', 'dagi-tab-count', String(l.entries.length)));
      t._dagiLayer = l.layer;
      tabs.appendChild(t);
      tabBtns.push(t);
    });
    var empty = el('div', 'dagi-empty', 'No Danish area matches.');
    empty.hidden = true;
    list.appendChild(empty);
    panel.appendChild(list);
    panel.appendChild(buildCredit());

    ui.wrap.appendChild(backdrop);
    ui.wrap.appendChild(panel);
    ui.backdrop = backdrop;
    ui.panel = panel;
    ui.input = input;
    ui.tabs = tabs;
    ui.list = list;
    ui.allRow = allRow.el;
    ui.sections = sections;
    ui.tabBtns = tabBtns;
    ui.empty = empty;
    ui.tab = _config.layers.some(function (l) { return l.layer === DEFAULT_TAB; }) ? DEFAULT_TAB : _config.layers[0].layer;

    closeBtn.addEventListener('click', function () { close(true); });
    backdrop.addEventListener('click', function () { close(true); });
    tabs.addEventListener('click', function (e) {
      for (var n = e.target; n && n !== tabs; n = n.parentNode) {
        if (n._dagiLayer) { ui.tab = n._dagiLayer; applyFilter(); return; }
      }
    });
    list.addEventListener('click', function (e) {
      for (var n = e.target; n && n !== list; n = n.parentNode) {
        if (n._dagiEntry !== undefined) { pickRow(n._dagiEntry); return; }
      }
    });
    input.addEventListener('input', function () {
      clearTimeout(ui.timer);
      ui.timer = setTimeout(applyFilter, SEARCH_DEBOUNCE_MS);
    });
    panel.addEventListener('keydown', onPanelKey);
    markSelected();
  }

  /** A section's rows (and Postnr's thousand headers), made on first use:
   *  the open tab on the first open, every section on the first search.
   *  The first open then makes ~100 rows instead of ~720. */
  function fillSection(s) {
    if (s.rows) return;
    var cur = findEntry(_sel);
    var lastBand = null;
    s.rows = [];
    s.entries.forEach(function (e) {
      if (e.layer === 'postnummer' && /^[0-9]{4}$/.test(e.code) && e.code.charAt(0) !== lastBand) {
        lastBand = e.code.charAt(0);
        var sub = el('div', 'dagi-subhead', lastBand + '000–' + lastBand + '999');
        s.subs.push(sub);
        s.el.insertBefore(sub, s.more);
      }
      var r = buildRow(e);
      r.section = s.el;
      r.el.setAttribute('aria-selected', String(e === cur));
      s.rows.push(r);
      s.el.insertBefore(r.el, s.more);
    });
  }

  /** Every row made so far, in list order. */
  function builtRows() {
    var out = [];
    _ui.sections.forEach(function (s) { if (s.rows) out.push.apply(out, s.rows); });
    return out;
  }

  function pickRow(entry) {
    close(true);
    applySelection(entry ? { param: entry.param, code: entry.code } : null);
  }

  /** Show the rows for the current search, or the active tab's list when
   *  the search is empty. Only `hidden` flips; nothing is rebuilt. */
  function applyFilter() {
    var ui = _ui;
    if (!ui || !ui.panel) return;
    clearTimeout(ui.timer);
    ui.timer = null;
    var q = normalize(ui.input.value);
    ui.applied = q;
    var browsing = !q;
    // #1326 M2: the same rule as search() and Home (loose key, aliases).
    var m = browsing || !_config ? null : matcherFor(ui.input.value, _config.layers);
    var hits = 0;
    setHidden(ui.tabs, !browsing);
    ui.tabBtns.forEach(function (t) {
      var on = t._dagiLayer === ui.tab;
      t.setAttribute('aria-selected', String(on));
      if (on) t.classList.add('dagi-tab-active'); else t.classList.remove('dagi-tab-active');
    });
    setHidden(ui.allRow, !browsing);
    ui.sections.forEach(function (s) {
      if (browsing) {
        var mine = s.layer === ui.tab;
        if (mine) fillSection(s);
        setHidden(s.el, !mine);
        if (!s.rows) return;
        setHidden(s.head, true);
        s.subs.forEach(function (sub) { setHidden(sub, false); });
        s.rows.forEach(function (r) { setHidden(r.el, false); setMeta(r, r.entry.meta); });
        setHidden(s.more, true);
        return;
      }
      fillSection(s);
      var shown = 0, total = 0;
      s.rows.forEach(function (r) {
        var note = m ? m.test(r.entry) : null;
        var show = note !== null && shown < SEARCH_CAP;
        if (note !== null) total++;
        if (show) { shown++; setMeta(r, note || r.entry.meta); }
        setHidden(r.el, !show);
      });
      hits += total;
      setHidden(s.el, total === 0);
      setHidden(s.head, false);
      s.subs.forEach(function (sub) { setHidden(sub, true); });
      setHidden(s.more, total <= shown);
      if (total > shown) s.more.textContent = '… ' + (total - shown) + ' more – keep typing';
    });
    setHidden(ui.empty, browsing || hits > 0);
  }

  function setMeta(r, text) {
    if (r.meta.textContent !== text) r.meta.textContent = text;
    setHidden(r.meta, !text);
  }

  function visibleOptions() {
    var ui = _ui;
    var out = [];
    if (!ui.allRow.hidden) out.push(ui.allRow);
    builtRows().forEach(function (r) { if (!r.el.hidden && !r.section.hidden) out.push(r.el); });
    return out;
  }

  function onPanelKey(e) {
    var ui = _ui;
    if (!ui) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      close(true);
      return;
    }
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp' && e.key !== 'Enter') return;
    // A key acts on what the box says now: typed within the debounce, or
    // filled in with no input event (autofill, some IMEs).
    if (normalize(ui.input.value) !== ui.applied) applyFilter();
    var opts = visibleOptions();
    if (e.target === ui.input) {
      if (e.key === 'Enter') {
        if (normalize(ui.input.value) && opts.length) { e.preventDefault(); pickRow(opts[0]._dagiEntry); }
        return;
      }
      if (e.key === 'ArrowDown' && opts.length) { e.preventDefault(); opts[0].focus(); }
      return;
    }
    var i = opts.indexOf(e.target);
    if (i < 0 || e.key === 'Enter') return; // Enter on an option is its own click
    e.preventDefault();
    if (e.key === 'ArrowDown' && i < opts.length - 1) opts[i + 1].focus();
    else if (e.key === 'ArrowUp') (i > 0 ? opts[i - 1] : ui.input).focus();
  }

  function place() {
    var ui = _ui;
    if (!ui || !ui.panel || ui.panel.hidden) return;
    ui.panel.style.top = '';
    if (isSheet()) ui.panel.style.left = '';
    else if (ui.beside) placeBeside(ui.panel, ui.beside, ui.trigger);
    else if (!window.RegionFilter || !window.RegionFilter.placeMenu) ui.panel.style.left = '';
    else window.RegionFilter.placeMenu(ui.panel);
  }

  /** A popover inside a scrolling panel (the Map's controls) would be
   *  clipped by it, so it is fixed (style.css) to the panel's left, level
   *  with the trigger and kept inside the viewport. While open it is not in
   *  that panel's DOM at all (mountBeside): WebKit can clip a fixed
   *  descendant of a rounded overflow container (Safari, #740 follow-up). */
  function placeBeside(panel, anchor, trigger) {
    var a = anchor.getBoundingClientRect();
    var m = panel.getBoundingClientRect();
    var vh = window.innerHeight || document.documentElement.clientHeight;
    var top = Math.min(trigger.getBoundingClientRect().top, vh - BESIDE_GAP - m.height);
    panel.style.left = Math.max(BESIDE_GAP, a.left - m.width - BESIDE_GAP) + 'px';
    panel.style.top = Math.max(BESIDE_GAP, top) + 'px';
  }

  /** On desktop the `beside` popover is moved to <body> while open, out of
   *  the scrolling panel, and unmountBeside() puts it back in the control on
   *  close, so a teardown or a page change leaves nothing on <body>. The
   *  phone sheet (and Nodes, Packets) stay where they are. */
  function mountBeside(ui) {
    if (ui.beside && !isSheet()) document.body.appendChild(ui.panel);
  }
  function unmountBeside(ui) {
    if (ui.panel.parentNode !== ui.wrap) ui.wrap.appendChild(ui.panel);
  }

  function listen(target, type, fn, capture) {
    target.addEventListener(type, fn, capture);
    _ui.offs.push(function () { target.removeEventListener(type, fn, capture); });
  }

  function open() {
    var ui = _ui;
    if (!ui.panel) buildPanel();
    ui.input.value = '';
    // Open on the selection's layer, so its row is in the list.
    var cur = findEntry(_sel);
    if (cur) ui.tab = cur.layer;
    applyFilter();
    mountBeside(ui);
    setHidden(ui.panel, false);
    setHidden(ui.backdrop, false);
    ui.wrap.classList.add('dagi-open');
    ui.trigger.setAttribute('aria-expanded', 'true');
    place();
    // The selection's row in view (Hjørring is far down the Kommune list).
    builtRows().forEach(function (r) {
      if (r.entry === cur && !r.section.hidden && r.el.scrollIntoView) r.el.scrollIntoView({ block: 'nearest' });
    });
    listen(document, 'click', function (e) {
      if (_ui && !_ui.wrap.contains(e.target) && !_ui.panel.contains(e.target)) close(false);
    }, true);
    var timer = null;
    listen(window, 'resize', function () {
      clearTimeout(timer);
      timer = setTimeout(place, 100);
    });
    // #740 M3b follow-up: a `beside` popover is fixed, so it follows its
    // trigger when the panel it sits beside scrolls (scroll events come at
    // most once a frame; place() reads three boxes).
    if (ui.beside) listen(ui.beside, 'scroll', place);
    _ui.offs.push(function () { clearTimeout(timer); });
    // No autofocus in the search box on a touch screen: the keyboard would
    // cover the sheet. The dialog takes focus instead.
    if (isTouch()) ui.panel.focus(); else ui.input.focus();
  }

  function close(returnFocus) {
    var ui = _ui;
    if (!ui) return;
    ui.offs.forEach(function (off) { off(); });
    ui.offs = [];
    if (!ui.panel || ui.panel.hidden) return;
    clearTimeout(ui.timer);
    ui.timer = null;
    setHidden(ui.panel, true);
    setHidden(ui.backdrop, true);
    unmountBeside(ui);
    ui.wrap.classList.remove('dagi-open');
    ui.trigger.setAttribute('aria-expanded', 'false');
    if (returnFocus) ui.trigger.focus();
  }

  function teardown() {
    close(false);
    if (_ui) clearTimeout(_ui.shareTimer);
    _ui = null;
  }

  /** Drop a container's document and window listeners and the module's
   *  hold on its DOM. The host page calls it from destroy(). */
  function release(container) {
    if (_ui && _ui.container === container) teardown();
    if (container && container === _container) _container = null;
  }

  /** Renders the control into container once the config has loaded.
   *  opts.beside (optional): an element the control sits in that scrolls
   *  (the Map's controls panel); on desktop the picker then opens beside
   *  it instead of under the trigger, where the panel would clip it.
   *  opts.share === false: no Share button (#1030 M3's /p link lands on
   *  #/map, so a page without a preview card, such as Live, leaves it out). */
  function initFilter(container, opts) {
    if (_container && _container !== container) release(_container);
    _container = container;
    _opts = opts || null;
    container.style.display = 'none';
    return load().then(function () {
      if (_container === container) render(container, opts);
    });
  }

  // #740 M3d: a customizer change applies at once (customize-v2.js).
  if (typeof window.addEventListener === 'function') window.addEventListener('dagi-settings-changed', onSettingsChanged);

  window.DagiFilter = {
    PARAMS: PARAMS.slice(), // most specific first (live-kiosk.js AREA_PARAMS)
    // #740 M3d: the viewer's settings rule, shared with customize-v2.js.
    SETTINGS: { KEYS: SETTING_KEYS.slice(), DEFAULTS: SETTING_DEFAULTS, valid: validSetting, resolve: settings },
    init: initFilter,
    release: release,
    ready: ready,
    syncFromUrl: syncFromUrl,
    getSelected: getSelected,
    inHash: inHash,
    hashParam: hashParam,
    writeHash: writeHash,
    queryString: queryString,
    polygonQuery: polygonQuery,
    polygonQueryFor: polygonQueryFor,
    decodeRings: decodeRings,
    triggerLabel: triggerLabel,
    enabled: enabled,
    selectedEntry: selectedEntry,
    entryFor: entryFor,
    shareOrCopy: shareOrCopy,
    creditElement: creditElement,
    hiddenNotice: hiddenNotice,
    hiddenShort: hiddenShort,
    hiddenCount: hiddenCount,
    notAppliedNotice: notAppliedNotice,
    search: search,
    findByName: findByName,
    normalize: normalize,
    compareNames: compareNames,
    select: select,
    clear: clear,
    controlShown: controlShown,
    labelFor: labelFor,
    gapLinks: gapLinks,
    onChange: onChange,
    offChange: offChange
  };
})();
