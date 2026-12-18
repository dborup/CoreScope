/* === CoreScope — my-mesh-settings.js (#1303 M6, AGENTS rule 8) ===
 *
 * The viewer's My Mesh values, as one rule shared by the customizer
 * (Customize → Display → "My Mesh (Home)", section `myMesh` in
 * cs-theme-overrides) and the page (home.js), so the customizer stores
 * exactly what Home reads. No DOM, no request; test-issue-1303-m6-settings.js
 * runs it in Node.
 *
 *   key          values                       default    read by
 *   defaultView  overview | list              overview   my-mesh-view-state.js (an omitted view=)
 *   mapOpen      true | false                 false      my-mesh-view-state.js (an omitted map=)
 *   trends       both | 24h | 7d              both       my-mesh-list.js (the List's trend columns)
 *   skewFloor    warning | critical | absurd  warning    my-mesh-attention.js (clock items)
 *   scoreFloor   whole number 0–100           60         my-mesh-attention.js (score items)
 *
 * The defaults are the M2–M5 behaviour. A link's own view= and map= still
 * win over the defaults. Per browser only: no operator value in config.json.
 * Loaded before app.js, because the customizer validates the section with
 * it when the boot pipeline first writes.
 */
'use strict';

(function (root) {
  var KEYS = ['defaultView', 'mapOpen', 'trends', 'skewFloor', 'scoreFloor'];
  var VIEWS = ['overview', 'list'];
  var TRENDS = ['both', '24h', '7d'];
  // Lowest first: a floor lists its own severity and every worse one.
  var SKEW_FLOORS = ['warning', 'critical', 'absurd'];
  var DEFAULTS = { defaultView: 'overview', mapOpen: false, trends: 'both', skewFloor: 'warning', scoreFloor: 60 };
  var LIMITS = { scoreFloor: [0, 100] };
  var LABELS = {
    defaultView: { overview: 'Overview (cards)', list: 'List (wide screens)' },
    trends: { both: '24 hours and 7 days', '24h': '24 hours only', '7d': '7 days only (packets and SNR)' },
    skewFloor: {
      warning: 'Off by minutes or more',
      critical: 'Off by hours or more',
      absurd: 'Off by more than 30 days'
    }
  };
  // The List columns each trend window hides (my-mesh-list.js COLUMNS ids).
  // The SNR trend is the 7 daily means, so it goes with the 7 d window.
  var HIDDEN_COLUMNS = { both: [], '24h': ['d7', 'snr'], '7d': ['h24'] };

  function valid(key, val) {
    switch (key) {
      case 'defaultView': return VIEWS.indexOf(val) >= 0;
      case 'mapOpen': return val === true || val === false;
      case 'trends': return TRENDS.indexOf(val) >= 0;
      case 'skewFloor': return SKEW_FLOORS.indexOf(val) >= 0;
      case 'scoreFloor':
        return typeof val === 'number' && Number.isInteger(val) && val >= LIMITS.scoreFloor[0] && val <= LIMITS.scoreFloor[1];
      default: return false;
    }
  }

  /** resolve(section) -> every key: the section's valid value, else the default. */
  function resolve(section) {
    var src = section && typeof section === 'object' ? section : {};
    var out = {};
    KEYS.forEach(function (k) {
      out[k] = Object.prototype.hasOwnProperty.call(src, k) && valid(k, src[k]) ? src[k] : DEFAULTS[k];
    });
    return out;
  }

  /**
   * current(cfg, stored) -> the effective settings. cfg is SITE_CONFIG
   * (the customizer's merged config); stored the viewer's saved myMesh
   * section. A cold Home can render before the boot pipeline has filled
   * SITE_CONFIG; the stored values apply then, and SITE_CONFIG wins once
   * it carries them (the two agree after every pipeline run).
   */
  function current(cfg, stored) {
    var a = stored && typeof stored === 'object' ? stored : {};
    var b = cfg && cfg.myMesh && typeof cfg.myMesh === 'object' ? cfg.myMesh : {};
    var merged = {};
    KEYS.forEach(function (k) {
      if (Object.prototype.hasOwnProperty.call(b, k) && valid(k, b[k])) merged[k] = b[k];
      else if (Object.prototype.hasOwnProperty.call(a, k)) merged[k] = a[k];
    });
    return resolve(merged);
  }

  /** The defaults MyMeshViewState.parse takes for an omitted view= / map=. */
  function viewDefaults(s) { return { view: s.defaultView, map: s.mapOpen }; }
  /** The floors MyMeshAttention.build takes. */
  function floors(s) { return { skewFloor: s.skewFloor, scoreFloor: s.scoreFloor }; }
  /** The List column ids a trend window hides. */
  function hiddenColumns(trends) { return (HIDDEN_COLUMNS[trends] || []).slice(); }
  /** Equal settings, equal string: Home re-renders only on a change. */
  function signature(s) { return JSON.stringify(KEYS.map(function (k) { return s[k]; })); }
  /**
   * changes(before, after) -> what a settings change touches, so Home does
   * only that work: floors (a model rebuild), trends (a class on the List
   * table), view (default view or map). No before: everything.
   */
  function changes(before, after) {
    if (!before) return { floors: true, trends: true, view: true };
    return {
      floors: before.skewFloor !== after.skewFloor || before.scoreFloor !== after.scoreFloor,
      trends: before.trends !== after.trends,
      view: before.defaultView !== after.defaultView || before.mapOpen !== after.mapOpen
    };
  }

  root.MyMeshSettings = {
    SETTINGS: {
      KEYS: KEYS, DEFAULTS: DEFAULTS, LIMITS: LIMITS, LABELS: LABELS,
      VIEWS: VIEWS, TRENDS: TRENDS, SKEW_FLOORS: SKEW_FLOORS,
      valid: valid, resolve: resolve
    },
    current: current,
    viewDefaults: viewDefaults,
    floors: floors,
    hiddenColumns: hiddenColumns,
    signature: signature,
    changes: changes
  };
})(typeof window !== 'undefined' ? window : this);
