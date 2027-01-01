/* === CoreScope — roles.js (shared config module) === */
'use strict';

/*
 * Centralized roles, thresholds, tile URLs, and UI constants.
 * Loaded BEFORE all page scripts via index.html.
 * Defaults are set synchronously; server config overrides arrive via fetch.
 */

(function () {
  // ─── Role definitions ───
  // #1407 — Wong palette defaults that match the unscoped --mc-role-* CSS
  // vars in :root of style.css. These are FALLBACKS only — the live getter
  // below reads --mc-role-* from documentElement on every access, so any
  // preset switch (cb-presets.js) is reflected immediately without per-page
  // listener wiring. The legacy April palette (#dc2626 etc.) was the bug.
  var WONG_ROLE_DEFAULTS = {
    repeater:  '#D55E00',
    companion: '#56B4E9',
    room:      '#009E73',
    sensor:    '#F0E442',
    observer:  '#CC79A7',
    unknown:   '#6b7280'
  };
  var PILL_ROLES = ['repeater', 'companion', 'room', 'sensor', 'observer'];

  // #1265 — the ONE WCAG contrast helper for colours known only at run
  // time (server-config nodeColors, a customizer pick, a CB preset).
  // _parseColor takes #rgb, #rrggbb and rgb()/rgba() (alpha ignored: the
  // role fills are opaque); anything else returns null.
  function _parseColor(c) {
    var s = String(c == null ? '' : c).trim().toLowerCase();
    var m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/.exec(s);
    if (m) {
      var h = m[1].length === 3 ? m[1].replace(/./g, '$&$&') : m[1];
      return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
    }
    m = /^rgba?\(\s*(\d{1,3})\s*[, ]\s*(\d{1,3})\s*[, ]\s*(\d{1,3})/.exec(s);
    if (m) return [Math.min(255, +m[1]), Math.min(255, +m[2]), Math.min(255, +m[3])];
    return null;
  }
  function _relLum(rgb) {
    var lin = function (v) { var s = v / 255; return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4); };
    return 0.2126 * lin(rgb[0]) + 0.7152 * lin(rgb[1]) + 0.0722 * lin(rgb[2]);
  }
  function _contrastRgb(a, b) {
    var l1 = _relLum(a), l2 = _relLum(b);
    return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
  }
  // The one text pick: white or `dark`, whichever contrasts more with the
  // opaque background rgb. Every fg pick in this codebase goes through it.
  var _WHITE = [255, 255, 255], _BLACK = [0, 0, 0];
  function _pickTextRgb(bgRgb, dark) {
    return _contrastRgb(_WHITE, bgRgb) > _contrastRgb(dark, bgRgb) ? _WHITE : dark;
  }
  // Text colour for an opaque background: black or white, whichever
  // contrasts more. One of the two always reaches √21 ≈ 4.58:1, so every
  // background gets AA text (4.5:1). `fallback` (default null) for an
  // unparsable colour.
  function readableTextOn(bg, fallback) {
    var rgb = _parseColor(bg);
    if (!rgb) return fallback === undefined ? null : fallback;
    return _pickTextRgb(rgb, _BLACK) === _WHITE ? '#ffffff' : '#000000';
  }
  window.MCContrast = {
    parse: _parseColor,
    luminance: function (c) {
      var rgb = _parseColor(c);
      return rgb ? _relLum(rgb) : null;
    },
    ratio: function (a, b) {
      var x = _parseColor(a), y = _parseColor(b);
      return x && y ? _contrastRgb(x, y) : null;
    },
    readableTextOn: readableTextOn
  };

  function _readCssVar(name, fallback) {
    try {
      if (typeof document === 'undefined' || !document.documentElement) return fallback;
      var v = '';
      if (typeof getComputedStyle === 'function') {
        // Resolve on <body>, not documentElement: an active CB preset delivers
        // its colours through body[data-cb-preset="X"] (style.css), and since
        // #1449 customize-v2 no longer mirrors them onto documentElement.
        // <body> inherits every :root value, so non-preset reads are unchanged.
        v = getComputedStyle(document.body || document.documentElement).getPropertyValue(name);
      }
      if (!v && document.documentElement.style && typeof document.documentElement.style.getPropertyValue === 'function') {
        v = document.documentElement.style.getPropertyValue(name);
      }
      v = (v || '').trim();
      return v || fallback;
    } catch (e) { return fallback; }
  }

  // #1265 — derive every --mc-role-X-text from the role colour actually in
  // effect, so the map's cluster pills (and anything else reading the var)
  // stay AA for server-config nodeColors, a customizer pick or a CB preset.
  // Written inline on <body>: that beats the body[data-cb-preset] rules in
  // style.css, and every pill is a descendant. A colour that is not hex or
  // rgb() (a CSS name) is resolved through a probe element; an unresolvable
  // one drops the inline value so the style.css default applies again.
  // Five getComputedStyle reads, run only when role colours change.
  function syncRoleTextColors() {
    for (var i = 0; i < PILL_ROLES.length; i++) syncTextColorVar('--mc-role-' + PILL_ROLES[i]);
  }
  // syncTextColorVar('--x') -> '#ffffff' | '#000000' | null: the single-var
  // step of syncRoleTextColors, also used by other fills known only at run
  // time (#1247 M3: the Observers list's --obs-exitnode badge). Reads `name`
  // as <body> sees it and writes `name`-text inline on <body>, or drops it
  // for an unreadable colour so the style.css default applies.
  function syncTextColorVar(name) {
    if (typeof document === 'undefined' || !document.body) return null;
    var style = document.body.style;
    if (!style || typeof style.setProperty !== 'function' || typeof style.removeProperty !== 'function') return null;
    var bg = _readCssVar(name, '');
    var text = readableTextOn(bg) || readableTextOn(_resolveNamedColor(bg));
    // A plain inline declaration on <body> already beats the
    // body[data-cb-preset="X"] rules (none of them is !important).
    if (text) style.setProperty(name + '-text', text);
    else style.removeProperty(name + '-text');
    return text;
  }
  function _resolveNamedColor(c) {
    if (!c || typeof getComputedStyle !== 'function' || !document.createElement) return null;
    try {
      var probe = document.createElement('span');
      probe.style.color = c;
      if (!probe.style.color) return null;
      probe.style.display = 'none';
      document.body.appendChild(probe);
      var out = getComputedStyle(probe).color;
      document.body.removeChild(probe);
      return out;
    } catch (e) { return null; }
  }
  window.syncRoleTextColors = syncRoleTextColors;
  window.syncTextColorVar = syncTextColorVar;
  if (typeof window.addEventListener === 'function') {
    window.addEventListener('cb-preset-changed', syncRoleTextColors);
    if (typeof document !== 'undefined' && document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', syncRoleTextColors);
    } else {
      syncRoleTextColors();
    }
  }

  // Server-config overrides go into this object; the getter prefers them
  // when present so backend-pushed role colors still win over CSS vars.
  var _roleOverrides = {};

  function _liveRoleColors() {
    var base = {};
    var roles = ['repeater', 'companion', 'room', 'sensor', 'observer'];
    for (var i = 0; i < roles.length; i++) {
      var k = roles[i];
      base[k] = _roleOverrides[k] || _readCssVar('--mc-role-' + k, WONG_ROLE_DEFAULTS[k]);
    }
    base.unknown = _roleOverrides.unknown || WONG_ROLE_DEFAULTS.unknown;
    // Wrap in a Proxy so per-key assignment by legacy callers (customizer:
    //   `window.ROLE_COLORS[key] = inp.value`) lands in _roleOverrides and
    //   is visible on the NEXT read. Without this, the mutation would be
    //   thrown away when the snapshot is GC'd. Falls back to a plain object
    //   in environments without Proxy (none we ship to, but cheap).
    if (typeof Proxy === 'function') {
      return new Proxy(base, {
        set: function (t, prop, value) {
          _roleOverrides[prop] = value;
          t[prop] = value;
          return true;
        }
      });
    }
    return base;
  }

  Object.defineProperty(window, 'ROLE_COLORS', {
    configurable: true,
    enumerable: true,
    get: function () { return _liveRoleColors(); },
    // Setter accepts per-key writes — older callers do
    //   `ROLE_COLORS.repeater = '#xxx'`
    // which on a getter-only object would silently no-op in strict mode.
    // We treat any whole-object assignment as an override merge so the
    // legacy customizer code path still works.
    set: function (v) {
      if (v && typeof v === 'object') {
        for (var k in v) if (Object.prototype.hasOwnProperty.call(v, k)) _roleOverrides[k] = v[k];
      }
    }
  });
  // Per-key writes via Proxy not portable enough — expose helper for callers
  // that want to override at runtime (customizer "node colors" path).
  // #1438: snapshot of the cb-preset (or initial) CSS-var value per role
  // so that clearing an override restores the preset, not nothing.
  // We write the override to BOTH documentElement and body inline styles
  // because cb-presets ships stylesheet rules of the form
  //   body[data-cb-preset="deut"] { --mc-role-X: #...; }
  // which beats inheritance from :root. Body inline beats both.
  var _presetCssSnapshot = {};
  function _styleTargets() {
    var t = [];
    try { if (document.documentElement && document.documentElement.style) t.push(document.documentElement.style); } catch (e) {}
    try { if (document.body && document.body.style) t.push(document.body.style); } catch (e) {}
    return t.filter(function (s) { return s && typeof s.setProperty === 'function'; });
  }
  window.setRoleColorOverride = function (role, hex) {
    if (!role) return;
    var targets = _styleTargets();
    var varName = '--mc-role-' + role;

    if (hex == null || hex === '') {
      // Clear override → restore prior CSS var values captured at
      // first-override time, so CSS-var consumers see the preset color
      // again (matches JS getter behavior, preserves #1412 contract).
      delete _roleOverrides[role];
      if (Object.prototype.hasOwnProperty.call(_presetCssSnapshot, role)) {
        var snap = _presetCssSnapshot[role] || {};
        targets.forEach(function (s, i) {
          var prior = snap[i];
          if (prior && prior.length) s.setProperty(varName, prior);
          else s.removeProperty(varName);
        });
        delete _presetCssSnapshot[role];
      } else {
        targets.forEach(function (s) { s.removeProperty(varName); });
      }
      syncRoleTextColors();
      return;
    }
    // Capture the current per-target CSS var values before overwriting,
    // but only on the first override for this role so repeated picks
    // don't lose the original preset value.
    if (!Object.prototype.hasOwnProperty.call(_presetCssSnapshot, role)) {
      _presetCssSnapshot[role] = targets.map(function (s) {
        return s.getPropertyValue ? (s.getPropertyValue(varName) || '').trim() : '';
      });
    }
    _roleOverrides[role] = hex;
    // #1438: drive the CSS var so CSS-var consumers (cluster pills,
    // route lines, all marker SVGs that use fill="var(--mc-role-X)")
    // pick up the operator's hex without a page reload. Writing to
    // body inline style is necessary because body[data-cb-preset="..."]
    // selectors beat :root inheritance.
    //
    // #1446: write with !important so the inline body declaration also
    // beats the body[data-cb-preset="X"] CSS rule on equal specificity.
    // Without !important, the cascade order picks the later-defined
    // stylesheet rule in some browser versions even though specificity
    // (1,0,1) matches the inline body style — operator pick visibly
    // loses to active preset (root cause of #1444).
    targets.forEach(function (s) {
      // documentElement gets the value without !important (used as the
      // canonical readout for the JS getter); body gets !important so it
      // wins the CSS cascade against body[data-cb-preset="X"].
      if (s === (document.body && document.body.style)) {
        s.setProperty(varName, hex, 'important');
      } else {
        s.setProperty(varName, hex);
      }
    });
    syncRoleTextColors();
  };
  // Back-compat: also export the writable override map so customize.js's
  // `window.ROLE_COLORS[key] = inp.value` style mutation works.
  // We intercept by replacing the getter target with a Proxy on access.
  Object.defineProperty(window, 'ROLE_COLORS_OVERRIDES', {
    value: _roleOverrides, writable: false, enumerable: false, configurable: false
  });

  // PR #1804 r1 item 4 (tufte4+adv5): ACK and UNKNOWN deliberately share
  // the neutral #6b7280 swatch (both render as the "Other" bucket). The
  // legend now identifies rows via data-enum="<ENUM>", so the reverse
  // color→enum lookup is no longer needed for tests or for the runtime
  // — the prior insertion-order workaround is gone, restoring natural
  // declaration order.
  window.TYPE_COLORS = {
    ADVERT: '#22c55e', GRP_TXT: '#3b82f6', GRP_DATA: '#8b5cf6', TXT_MSG: '#f59e0b',
    ACK: '#6b7280',
    REQ: '#a855f7', RESPONSE: '#06b6d4', TRACE: '#ec4899', PATH: '#14b8a6',
    ANON_REQ: '#f43f5e', MULTIPART: '#0d9488', CONTROL: '#b45309', RAW_CUSTOM: '#c026d3',
    UNKNOWN: '#6b7280'
  };

  // Badge CSS class name mapping
  const TYPE_BADGE_MAP = {
    ADVERT: 'advert', GRP_TXT: 'grp-txt', GRP_DATA: 'grp-data', TXT_MSG: 'txt-msg', ACK: 'ack',
    REQ: 'req', RESPONSE: 'response', TRACE: 'trace', PATH: 'path',
    ANON_REQ: 'anon-req', MULTIPART: 'multipart', CONTROL: 'control', RAW_CUSTOM: 'raw-custom',
    UNKNOWN: 'unknown'
  };

  // #1668-M4 / #1668 M5 — an AA-safe badge colour pair for one colour:
  // the text is white or a near-black (#1a1a2e), whichever contrasts more
  // (the shared WCAG pick above); if even that stays under 4.5:1 the badge
  // background — never the source colour — is darkened (white text) or
  // lightened (dark text) in 8% steps until it clears AA. Preserves hue.
  // The ratio is checked on the rounded colour that is painted, not on the
  // float step: a step at 4.50 as floats can round to 4.49 (#1265 nit).
  // An unparsable colour badges as mid-grey.
  var _BADGE_DARK = [26, 26, 46];
  function _roundRgb(rgb) {
    return rgb.map(function(v){ return Math.max(0, Math.min(255, Math.round(v))); });
  }
  function _rgbToHex(rgb) {
    return '#' + _roundRgb(rgb).map(function(v){ var s = v.toString(16); return s.length===1?'0'+s:s; }).join('');
  }
  function _aaBadgePair(color) {
    var bg = _parseColor(color) || [128, 128, 128];
    var fg = _pickTextRgb(bg, _BADGE_DARK);
    var darkening = fg === _WHITE;
    var painted = bg;
    for (var i = 0; i < 12 && _contrastRgb(fg, painted) < 4.5; i++) {
      bg = bg.map(function(v){ return darkening ? v*0.92 : v + (255-v)*0.08; });
      painted = _roundRgb(bg);
    }
    return { bg: _rgbToHex(painted), fg: 'rgb(' + fg.join(',') + ')' };
  }

  // Generate badge CSS from TYPE_COLORS — single source of truth. The
  // legacy translucent wash `${color}20` with `color: ${color}` failed AA
  // for all 14 payload types (M1 audit; ratios 1.0–4.25, BLOCKER). Only
  // the badge gets the adjusted bg: TYPE_COLORS itself is untouched, so
  // map dots / markers / live-feed dots keep their full-saturation hue.
  window.syncBadgeColors = function() {
    var el = document.getElementById('type-color-badges');
    if (!el) { el = document.createElement('style'); el.id = 'type-color-badges'; document.head.appendChild(el); }
    var css = '';
    for (var type in TYPE_BADGE_MAP) {
      var color = window.TYPE_COLORS[type];
      if (!color) continue;
      var pair = _aaBadgePair(color);
      css += '.badge-' + TYPE_BADGE_MAP[type] + ' { background: ' + pair.bg + '; color: ' + pair.fg + '; }\n';
    }
    el.textContent = css;
  };

  // #1668 M5 — the same pair as an inline style, for callers that render a
  // badge whose colour is known only at run time (analytics.js / nodes.js
  // role badges; role colours come from server config).
  window.aaBadgeStyle = function(color) {
    if (!color) return '';
    var pair = _aaBadgePair(color);
    return 'background:' + pair.bg + ';color:' + pair.fg;
  };

  // Auto-sync on load
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', window.syncBadgeColors);
  } else {
    window.syncBadgeColors();
  }

  window.ROLE_LABELS = {
    repeater: 'Repeaters', companion: 'Companions', room: 'Room Servers',
    sensor: 'Sensors', observer: 'Observers'
  };

  // #1293 — Marker shape per role (WCAG 1.4.1 — shape, not only colour).
  // Single source of truth; ROLE_STYLE.shape is derived from this map.
  window.ROLE_SHAPES = {
    repeater:  'circle',
    companion: 'square',
    room:      'hexagon',
    sensor:    'triangle',
    observer:  'diamond'
  };

  // #1407 — ROLE_STYLE.color reads live (matches ROLE_COLORS getter).
  // The shape/radius/weight stay static. Stored overrides survive across
  // reads via the closure above.
  // #1033 — the shape itself comes from ROLE_SHAPES (read on every build),
  // so the map markers and the map legend can never disagree.
  var _styleShapes = {
    repeater:  { radius: 8, weight: 2 },
    companion: { radius: 8, weight: 2 },
    room:      { radius: 9, weight: 2 },
    sensor:    { radius: 8, weight: 2 },
    observer:  { radius: 9, weight: 2 }
  };
  function _buildRoleStyle() {
    var out = {};
    var live = _liveRoleColors();
    for (var role in _styleShapes) {
      var s = _styleShapes[role];
      out[role] = {
        color:  _roleOverrides[role] || live[role],
        shape:  (window.ROLE_SHAPES && window.ROLE_SHAPES[role]) || 'circle',
        radius: s.radius,
        weight: s.weight
      };
    }
    return out;
  }
  Object.defineProperty(window, 'ROLE_STYLE', {
    configurable: true,
    enumerable: true,
    get: function () { return _buildRoleStyle(); },
    set: function (v) {
      // Legacy whole-object assignment: copy color overrides only.
      if (v && typeof v === 'object') {
        for (var k in v) if (v[k] && v[k].color) _roleOverrides[k] = v[k].color;
      }
    }
  });

  // Glyphs mirror the ROLE_SHAPES (used in tooltips, legends, lists).
  window.ROLE_EMOJI = {
    repeater: '●', companion: '■', room: '⬢', sensor: '▲', observer: '◆'
  };

  /**
   * #1293 — Shared SVG marker generator. Returns a self-contained
   * <svg>...</svg> string for the given role/colour/size, with white
   * stroke for contrast (works on both dark + light tiles). Used by:
   *   - public/live.js  → addNodeMarker (L.divIcon)
   *   - public/live.js  → role legend swatches
   *   - public/map.js   → makeMarkerIcon (legacy switch retained for
   *                       per-role overrides + observer star overlay)
   *
   * Reads ROLE_SHAPES for the role's geometry; falls back to circle.
   * Caller controls colour to allow theming overrides (matrix mode,
   * stale dim, etc.) without rebuilding the marker.
   */
  window.makeRoleMarkerSVG = function (role, color, size) {
    var shape = (window.ROLE_SHAPES && window.ROLE_SHAPES[role]) || 'circle';
    size = size || 16;
    var c = size / 2;
    // #1438: default fill resolves through the live CSS var so existing
    // mounted SVG markers recolor when cb-preset switches or the
    // operator picks a per-role override via the customizer. Callers
    // that need a fixed tint (matrix mode, stale dim) keep passing
    // their explicit colour.
    var fill = color || ('var(--mc-role-' + (role || 'companion') + ')');
    // #1488 — stroke routed through CSS vars so operators can dial
    // colour/width without code edits (customizer Colors → Marker Stroke).
    var strokeAttr = ' stroke="var(--mc-marker-stroke-color)" stroke-width="var(--mc-marker-stroke-width)" stroke-opacity="var(--mc-marker-stroke-opacity)"';
    var path;
    switch (shape) {
      case 'square':
        path = '<rect x="3" y="3" width="' + (size - 6) + '" height="' + (size - 6) +
               '" fill="' + fill + '"' + strokeAttr + '/>';
        break;
      case 'triangle':
        path = '<polygon points="' + c + ',2 ' + (size - 2) + ',' + (size - 2) +
               ' 2,' + (size - 2) + '" fill="' + fill + '"' + strokeAttr + '/>';
        break;
      case 'diamond':
        path = '<polygon points="' + c + ',2 ' + (size - 2) + ',' + c + ' ' +
               c + ',' + (size - 2) + ' 2,' + c +
               '" fill="' + fill + '"' + strokeAttr + '/>';
        break;
      case 'hexagon': {
        // Pointy-top hexagon centred at (c,c), inscribed radius ≈ c-1.5
        var r = c - 1.5;
        var pts = '';
        for (var i = 0; i < 6; i++) {
          var a = (i * 60 - 90) * Math.PI / 180;
          pts += (c + r * Math.cos(a)).toFixed(2) + ',' +
                 (c + r * Math.sin(a)).toFixed(2) + ' ';
        }
        path = '<polygon points="' + pts.trim() + '" fill="' + fill +
               '"' + strokeAttr + '/>';
        break;
      }
      case 'star': {
        var cx = c, cy = c, outer = c - 1, inner = outer * 0.4;
        var spts = '';
        for (var j = 0; j < 5; j++) {
          var aO = (j * 72 - 90) * Math.PI / 180;
          var aI = ((j * 72) + 36 - 90) * Math.PI / 180;
          spts += (cx + outer * Math.cos(aO)) + ',' + (cy + outer * Math.sin(aO)) + ' ';
          spts += (cx + inner * Math.cos(aI)) + ',' + (cy + inner * Math.sin(aI)) + ' ';
        }
        path = '<polygon points="' + spts.trim() + '" fill="' + fill +
               '"' + strokeAttr + '/>';
        break;
      }
      default: // circle
        path = '<circle cx="' + c + '" cy="' + c + '" r="' + (c - 2) +
               '" fill="' + fill + '"' + strokeAttr + '/>';
    }
    return '<svg width="' + size + '" height="' + size +
           '" viewBox="0 0 ' + size + ' ' + size +
           '" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">' + path + '</svg>';
  };

  window.ROLE_SORT = ['repeater', 'companion', 'room', 'sensor', 'observer'];

  // #1219 — Intl.Collator throws RangeError on a non-BCP-47 tag. Some browsers
  // report a POSIX-style language (Chromium on arm64 Linux with LANG=C.UTF-8
  // reports "en-US@posix"). Keep every valid tag as given, repair a POSIX
  // suffix ("en-US@posix" → "en-US"), drop what is still invalid, and fall back
  // to the default locale. Validation needs no Collator, so it is cheap.
  function _validLocaleTag(tag) {
    if (typeof tag !== 'string' || !tag) return null;
    var candidates = [tag, tag.replace(/[.@].*$/, '').replace(/_/g, '-')];
    for (var i = 0; i < candidates.length; i++) {
      try { Intl.getCanonicalLocales(candidates[i]); return candidates[i]; } catch (e) { /* try next */ }
    }
    return null;
  }
  window.safeCollator = function (locales, opts) {
    var list = locales == null ? [] : (typeof locales === 'string' ? [locales] : Array.prototype.slice.call(locales));
    var valid = [];
    for (var i = 0; i < list.length; i++) {
      var tag = _validLocaleTag(list[i]);
      if (tag) valid.push(tag);
    }
    return new Intl.Collator(valid.length ? valid : undefined, opts);
  };

  // ─── Health thresholds (ms) ───
  window.HEALTH_THRESHOLDS = {
    infraDegradedMs: 86400000,   // 24h
    infraSilentMs:   259200000,  // 72h
    nodeDegradedMs:  3600000,    // 1h
    nodeSilentMs:    86400000    // 24h
  };

  // Helper: get degraded/silent thresholds for a role (backward compat)
  window.getHealthThresholds = function (role) {
    var isInfra = role === 'repeater' || role === 'room';
    return {
      degradedMs: isInfra ? HEALTH_THRESHOLDS.infraDegradedMs : HEALTH_THRESHOLDS.nodeDegradedMs,
      silentMs:   isInfra ? HEALTH_THRESHOLDS.infraSilentMs   : HEALTH_THRESHOLDS.nodeSilentMs
    };
  };

  // Three-state health only applies the existing role thresholds. Callers
  // choose their evidence; this never turns a guessed relay into activity.
  function _healthTimestamp(value) {
    var stamp = _parseFreshnessCandidate(value);
    return stamp !== null && stamp > 0 ? stamp : null;
  }

  window.getHealthStatus = function (role, heard, nowMs) {
    var stamp = _healthTimestamp(heard);
    if (stamp === null) return null;
    var now = _resolveNow(nowMs);
    if (stamp > now + NODE_FRESHNESS_FUTURE_TOLERANCE_MS) return null;
    var age = Math.max(0, now - stamp);
    var thresholds = getHealthThresholds(role);
    return age < thresholds.degradedMs ? 'healthy'
      : age < thresholds.silentMs ? 'degraded' : 'silent';
  };

  // Health APIs explicitly return null when there is no identity-safe
  // activity. Never fall back from that null to relay-touched directory
  // timestamps. Only legacy responses missing lastHeard use directory data.
  window.getHealthLastHeard = function (node, stats) {
    if (stats && Object.prototype.hasOwnProperty.call(stats, 'lastHeard')) {
      return _healthTimestamp(stats.lastHeard) !== null ? stats.lastHeard : null;
    }
    if (node && _healthTimestamp(node.last_heard) !== null) return node.last_heard;
    return node && _healthTimestamp(node.last_seen) !== null ? node.last_seen : null;
  };

  // ─── #902: observer reporting and per-role wording ───
  // A node whose public key is also an observer that reported within
  // healthThresholds.observerOnlineMinutes (sent to the client as
  // observerOnlineMs) is running right now: that report is direct evidence,
  // so three-state health classifies it as healthy whatever its role. The
  // 30 s tolerance and the 60 min default match the Observers page's own
  // "Online" classifier (observers.js healthStatus), so both pages agree.
  var OBSERVER_REPORT_TOLERANCE_MS = 30000;
  var OBSERVER_ONLINE_DEFAULT_MS = 3600000;
  var OBSERVER_STALE_DEFAULT_MS = 86400000;

  // The observer Online/Stale thresholds: the operator's
  // (healthThresholds.observerOnlineMinutes / observerStaleMinutes, merged
  // into HEALTH_THRESHOLDS from /api/config/client) or the defaults, 60 min
  // and 24 h, resolved as observers.js healthStatus does for any value the
  // server sends. Used by the credit below and the customizer's read-only
  // Observer score block (#1183 M4).
  window.observerStatusThresholds = function () {
    var th = window.HEALTH_THRESHOLDS || {};
    var on = Number(th.observerOnlineMs);
    var stale = Number(th.observerStaleMs);
    return { onlineMs: on > 0 ? on : OBSERVER_ONLINE_DEFAULT_MS, staleMs: stale > 0 ? stale : OBSERVER_STALE_DEFAULT_MS };
  };

  window.getObserverReportCredit = function (reportedAt, nowMs) {
    var stamp = _healthTimestamp(reportedAt);
    if (stamp === null) return null;
    var now = _resolveNow(nowMs);
    if (stamp > now + NODE_FRESHNESS_FUTURE_TOLERANCE_MS) return null;
    var onlineMs = window.observerStatusThresholds().onlineMs;
    return now - stamp < onlineMs + OBSERVER_REPORT_TOLERANCE_MS ? reportedAt : null;
  };

  // The single entry point for three-state health. `heard` is the node's own
  // radio evidence (getHealthLastHeard); `observerReportedAt` is the matching
  // observer's last_seen, or null when the node is not an observer.
  // Returns { status, source: 'heard' | 'observer' | null, at }.
  window.getNodeHealth = function (role, heard, observerReportedAt, nowMs) {
    var status = getHealthStatus(role, heard, nowMs);
    if (status !== 'healthy') {
      var credit = getObserverReportCredit(observerReportedAt, nowMs);
      if (credit !== null) return { status: 'healthy', source: 'observer', at: credit };
    }
    return status ? { status: status, source: 'heard', at: heard } : { status: null, source: null, at: null };
  };

  // Companions and sensors are not expected to transmit continuously, so
  // their middle state reads "Quiet" in a neutral colour instead of the
  // "Degraded" warning. Thresholds are unchanged; only wording and colour.
  var QUIET_HEALTH_ROLES = { companion: true, sensor: true };
  window.isQuietHealthRole = function (role) {
    return typeof role === 'string' && QUIET_HEALTH_ROLES.hasOwnProperty(role);
  };
  window.getHealthLabel = function (role, status) {
    if (status === 'healthy') return 'Active';
    if (status === 'degraded') return isQuietHealthRole(role) ? 'Quiet' : 'Degraded';
    if (status === 'silent') return 'Silent';
    return null;
  };
  window.getHealthStatusClass = function (role, status) {
    if (status === 'healthy') return 'status-ok';
    if (status === 'degraded') return isQuietHealthRole(role) ? 'status-muted' : 'status-warn';
    return 'status-err';
  };

  function _nodeStaleMs(role) {
    var isInfra = role === 'repeater' || role === 'room';
    return isInfra ? HEALTH_THRESHOLDS.infraSilentMs : HEALTH_THRESHOLDS.nodeSilentMs;
  }

  function _statusFromAge(ageMs, staleMs) {
    return ageMs < staleMs ? 'active' : 'stale';
  }

  // The full, fixed candidate set for getNodeFreshness, in tie-break
  // priority order (first listed wins when two candidates parse to the
  // identical timestamp). last_relayed is deliberately absent and there
  // is NO way for a caller to add it or any other field: the public
  // signature only exposes a boolean includeLiveSeen option, never an
  // arbitrary field list -- the backend's RepeaterRelayInfo.LastRelayed
  // can currently be sourced from a 1-byte wire-prefix collision bucket
  // (cmd/server/repeater_liveness.go collectRelayEntriesLocked's
  // fromPrefix fallback), so it must never be reachable as a candidate.
  var NODE_FRESHNESS_FIELDS = ['_liveSeen', '_lastHeard', 'last_heard', 'last_seen'];
  // Used when { includeLiveSeen: false } is passed -- see getNodeFreshness.
  var NODE_FRESHNESS_FIELDS_NO_LIVESEEN = ['_lastHeard', 'last_heard', 'last_seen'];

  // Tolerance for a candidate timestamp landing after `nowMs` (client/server
  // clock drift, not malicious data). Reuses the 30000ms magnitude already
  // established in observers.js's healthStatus() for the same class of
  // problem (comparing a server-issued timestamp against the client's
  // Date.now()) -- this is an independent implementation, not shared code
  // or a shared policy with that helper.
  var NODE_FRESHNESS_FUTURE_TOLERANCE_MS = 30000;

  // Parses a single freshness candidate value. Accepts a finite number
  // (milliseconds) or a non-empty string (parsed via Date). Everything
  // else -- null, undefined, '', boolean, object, array -- is rejected
  // explicitly by type, never handed to `new Date()` for implicit
  // coercion (e.g. `new Date(true).getTime()` is 1, a finite but bogus
  // result that a bare truthy-check would let through).
  function _parseFreshnessCandidate(value) {
    if (typeof value === 'number') {
      return isFinite(value) ? value : null;
    }
    if (typeof value === 'string' && value !== '') {
      var t = new Date(value).getTime();
      return isFinite(t) ? t : null;
    }
    return null;
  }

  // Resolves the "now" instant used for both future-tolerance clamping and
  // (by callers) age calculation. Only a finite number is honored; NaN,
  // +/-Infinity, or any non-number falls back to Date.now() rather than
  // being rejected -- keeps the contract permissive for callers that don't
  // care about determinism, while still being fully overridable by tests.
  function _resolveNow(nowMs) {
    return (typeof nowMs === 'number' && isFinite(nowMs)) ? nowMs : Date.now();
  }

  // getNodeFreshness(node, nowMs, options?) -> { timestampMs, source } | null
  //
  // Returns the NEWEST valid, safe timestamp found across a FIXED candidate
  // set, or null if none parsed. Selection is by max value, not
  // first-truthy-field -- an older but present field never masks a newer
  // one. The candidate set cannot be extended or replaced by the caller;
  // the only option is:
  //   { includeLiveSeen: false } -- excludes _liveSeen, leaving
  //     _lastHeard/last_heard/last_seen. Used by nodes.js's "Last
  //     activity" display text, since live.js stamps _liveSeen =
  //     Date.now() for every API-loaded node regardless of true recency
  //     -- a valid STATUS signal but not a safe DISPLAY signal.
  // Default (options omitted or includeLiveSeen not false) includes
  // _liveSeen. last_relayed is NEVER a candidate, under any options.
  //
  // Future timestamps: a candidate within NODE_FRESHNESS_FUTURE_TOLERANCE_MS
  // of `nowMs` is accepted and clamped to `nowMs`; a candidate further out
  // is dropped entirely (never allowed to win, clamped or not).
  //
  // Tie-break: when two candidates parse to the identical millisecond
  // value, the one appearing earlier in the candidate set wins
  // (deterministic).
  //
  // `nowMs` must be a finite number to be honored (see _resolveNow);
  // callers that need deterministic behavior (tests) must pass one.
  window.getNodeFreshness = function (node, nowMs, options) {
    if (!node || typeof node !== 'object') return null;
    var now = _resolveNow(nowMs);
    var includeLiveSeen = !(options && options.includeLiveSeen === false);
    var candidateFields = includeLiveSeen ? NODE_FRESHNESS_FIELDS : NODE_FRESHNESS_FIELDS_NO_LIVESEEN;
    var best = null;
    for (var i = 0; i < candidateFields.length; i++) {
      var field = candidateFields[i];
      var t = _parseFreshnessCandidate(node[field]);
      if (t === null) continue;
      if (t > now + NODE_FRESHNESS_FUTURE_TOLERANCE_MS) continue;
      if (t > now) t = now;
      if (best === null || t > best.timestampMs) {
        best = { timestampMs: t, source: field };
      }
    }
    return best;
  };

  // Classifies an ALREADY-COMPUTED getNodeFreshness result against a role
  // and a fixed `now`, sharing the exact threshold table and boundary
  // comparison (age < staleMs is active, else stale) that getNodeStatus
  // uses -- without recomputing freshness. Exposed on window (not just
  // closure-local) so live.js's pruneStaleNodes, which lives in a
  // separate file/closure, can reuse it with the SAME now it already
  // resolved for the freshness lookup, instead of parsing/validating the
  // timestamp against a second, potentially different Date.now() call.
  // `role` is used as-is (not normalized) -- callers decide normalization.
  function _statusFromFreshness(fresh, role, now) {
    var age = fresh ? (now - fresh.timestampMs) : Infinity;
    return _statusFromAge(age, _nodeStaleMs(role));
  }
  window._nodeStatusFromFreshness = _statusFromFreshness;

  // getNodeStatus(role, lastSeenMs) -> 'active' | 'stale'
  //   Legacy two-arg signature. Exact prior semantics preserved verbatim
  //   -- same age expression, same threshold table, same boundary
  //   comparison, role used as-is (no normalization). No new parsing or
  //   future-timestamp handling applies here.
  // getNodeStatus(node, nowMs?) -> 'active' | 'stale'
  //   Full-node form. `now` is resolved exactly once (via _resolveNow) and
  //   used for BOTH the getNodeFreshness lookup and the age calculation,
  //   so the result can't straddle two different Date.now() reads. role is
  //   lowercased before threshold selection (isolated to this form only --
  //   the legacy form above is untouched). nowMs is optional; omitted or
  //   non-finite falls back to Date.now(), matching getNodeFreshness.
  window.getNodeStatus = function (roleOrNode, lastSeenMsOrNowMs) {
    if (roleOrNode && typeof roleOrNode === 'object') {
      var node = roleOrNode;
      var now = _resolveNow(lastSeenMsOrNowMs);
      var role = typeof node.role === 'string' ? node.role.toLowerCase() : 'companion';
      var fresh = window.getNodeFreshness(node, now);
      return _statusFromFreshness(fresh, role, now);
    }
    var ageLegacy = typeof lastSeenMsOrNowMs === 'number' ? (Date.now() - lastSeenMsOrNowMs) : Infinity;
    return _statusFromAge(ageLegacy, _nodeStaleMs(roleOrNode));
  };

  // ─── Hash size ───
  // getKnownHashSize(node) -> 1 | 2 | 3 | null
  //   The node's path hash size only when the server actually knows it
  //   (hash_size on /api/nodes: from an advert in the packet-store window, or
  //   the node's last known advert, #807). null means unknown, and callers
  //   must not read it as 1-byte. 4 is reserved by the firmware (#1211) and
  //   is treated as unknown. Cast at the boundary: "2" -> 2.
  window.getKnownHashSize = function (node) {
    var hs = node ? Number(node.hash_size) : NaN;
    return (hs === 1 || hs === 2 || hs === 3) ? hs : null;
  };

  // ─── Tile URLs ───
  // #332 — these are the LAST-RESORT templates, used only when
  // map-tile-providers.js has not loaded (standalone pages, unit tests) or
  // when the active style is malformed. They must not be CARTO: keyless
  // CARTO raster tiles have been stamped "API KEY REQUIRED" since August
  // 2026, so a CARTO default produced watermarked maps on every instance
  // that had not changed providers. Keyless OSM Standard is the baseline
  // the rest of the app already uses for its registry-less maps.
  // Operators can still override both via the legacy `tiles.dark` /
  // `tiles.light` and `map.tiles.darkUrl` / `lightUrl` config keys.
  window.TILE_DARK  = 'https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png';
  window.TILE_LIGHT = 'https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png';
  // Runtime metadata for the registry, not a new config setting. An
  // implicit provider fallback must not mask the operator's legacy URL.
  // #390 — dark needs the same treatment as light got in #366: before it,
  // `tiles.dark` / `map.tiles.darkUrl` were silently masked by whichever
  // dark style the registry defaulted to.
  window.MC_LIGHT_TILE_URL_OVERRIDE = null;
  window.MC_DARK_TILE_URL_OVERRIDE  = null;

  function _tileThemeIsDark() {
    return document.documentElement.getAttribute('data-theme') === 'dark' ||
      (document.documentElement.getAttribute('data-theme') !== 'light' &&
       window.matchMedia('(prefers-color-scheme: dark)').matches);
  }

  /* #332 — resolve the configured provider for the current theme.
   * Returns the registry style object, or null when no registry applies.
   * Both themes are honoured: before #332 only dark consulted the
   * registry, so a light-mode map ignored map.tiles.lightDefault entirely
   * and fell through to the hard-coded CARTO template above. */
  function _activeTileStyle() {
    var isDark = _tileThemeIsDark();
    try {
      var reg = window.MC_TILE_PROVIDERS;
      if (!reg) return null;
      var getId = isDark ? window.MC_getDarkTileProvider : window.MC_getLightTileProvider;
      if (typeof getId !== 'function') return null;
      return reg[getId()] || null;
    } catch (_e) { return null; }
  }

  window.getTileUrl = function () {
    var isDark = _tileThemeIsDark();
    try {
      // Preferred path: the registry's own resolver already invokes lazy
      // `url` functions and picks the right provider per theme.
      if (typeof window.MC_getTileSpec === 'function') {
        var spec = window.MC_getTileSpec(isDark ? 'dark' : 'light');
        if (spec && spec.url) return spec.url;
      }
      // Older/partial registries (and tests that mock only the accessors)
      // expose MC_TILE_PROVIDERS + MC_get*TileProvider without getTileSpec.
      var p = _activeTileStyle();
      if (p && (p.url || p.baseUrl)) {
        // #1614: providers added in #1533 (carto/osm/stamen) declare
        // `url` as a function for lazy config resolution. Invoke it so
        // we always return a string URL template; L.tileLayer otherwise
        // stringifies the function source and every tile request 404s.
        var u = p.url || p.baseUrl;
        return (typeof u === 'function') ? u() : u;
      }
    } catch (_e) {}
    return isDark ? TILE_DARK : TILE_LIGHT;
  };
  /* Helper: get the full provider object (for callers that also need the
   * invertFilter or refUrl/attribution). Returns null when no registry
   * provider applies. #332: light mode resolves too, so the node-detail
   * inset map credits the configured light provider instead of a generic
   * fallback. */
  window.getActiveTileProvider = function () {
    // A legacy URL has no registry vendor/overlay/filter to borrow. Inset
    // maps retain their historical generic attribution and clear filters.
    try {
      if (typeof window.MC_getTileSpec === 'function' &&
          window.MC_getTileSpec(_tileThemeIsDark() ? 'dark' : 'light').id === null) return null;
    } catch (_e) {}
    return _activeTileStyle();
  };

  // ─── SNR thresholds ───
  window.SNR_THRESHOLDS = { excellent: 6, good: 0 };

  // ─── Distance thresholds (km) ───
  window.DIST_THRESHOLDS = { local: 50, regional: 200 };

  // ─── MAX_HOP_DIST (degrees, ~200km ≈ 1.8°) ───
  window.MAX_HOP_DIST = 1.8;

  // ─── Result limits ───
  window.LIMITS = {
    topNodes: 15,
    topPairs: 12,
    topRingNodes: 8,
    topSenders: 10,
    topCollisionNodes: 10,
    recentReplay: 8,
    feedMax: 25
  };

  // ─── Performance thresholds ───
  window.PERF_SLOW_MS = 100;

  // ─── WebSocket reconnect delay (ms) ───
  window.WS_RECONNECT_MS = 3000;

  // ─── Propagation buffer (ms) for realistic mode ───
  window.PROPAGATION_BUFFER_MS = 5000;

  // ─── Cache invalidation debounce (ms) ───
  window.CACHE_INVALIDATE_MS = 5000;

  // #1574 — operator-configurable cap on /live map node fetch (overridden
  // from /api/config/client below). Default mirrors the historical
  // hardcoded literal in public/live.js.
  window.LIVE_MAP_MAX_NODES = 2000;

  // ─── External URLs ───
  window.EXTERNAL_URLS = {
    flasher: 'https://flasher.meshcore.io/'
  };

  // One operator-owned policy for every estimated-position surface. Local
  // preferences and deep links cannot enable it; older servers default on.
  var estimatedPositionsEnabled = true;
  // #1122: the postnummer placement of observers has its own switch,
  // estimatedPositions.observers (missing: it follows enabled), so an
  // instance can place observers and show no other estimate.
  var observerPlacementEnabled = true;
  window.EstimatedPositions = {
    enabled: function (response) {
      return estimatedPositionsEnabled && (!response || response.estimatedPositionsEnabled !== false);
    },
    observersEnabled: function () {
      return observerPlacementEnabled;
    },
    disabledMessage: 'Estimated positions are disabled by the instance operator.',
    // #1033 E: every surface says it neutrally to visitors; an admin who
    // unlocked the customizer (SiteAdmin, in admin-key.js) reads the
    // operator explanation. `where` picks the visitor text: 'node' (node
    // page/pane), 'path' (relay path) or 'feature' (Areas, the tools, the
    // map's ?estimatedNodes=1 label).
    disabledText: function (where) {
      if (window.SiteAdmin && window.SiteAdmin.isAdmin()) return window.EstimatedPositions.disabledMessage;
      return ESTIMATE_VISITOR_TEXT[where] || ESTIMATE_VISITOR_TEXT.node;
    },
    disabledHTML: function (where) {
      return '<p class="text-muted estimated-positions-note" data-estimated-positions-disabled>' + window.EstimatedPositions.disabledText(where) + '</p>';
    }
  };
  // Constant strings only: disabledHTML puts them into markup unescaped.
  var ESTIMATE_VISITOR_TEXT = {
    node: 'Position unknown',
    path: 'Position unknown for hops that send no GPS position.',
    feature: 'Estimated positions are not shown on this site.'
  };

  // ─── #969 Operator display defaults ───
  // config.json `timestamps` and `moments.display` arrive on
  // /api/config/client, their only source; /api/config/theme carries
  // neither. app.js's bootSiteConfig hands them to the customizer as its
  // server defaults, so the customizer's own merge gives the precedence
  // viewer > operator > built-in (and a ?moments= link above all for
  // Moments on/off, in live.js).
  var TS_BUILTIN = { defaultMode: 'ago', timezone: 'local', formatPreset: 'iso', customFormat: '', allowCustomFormat: false };
  function oneOf(v, list, dflt) { return list.indexOf(v) >= 0 ? v : dflt; }
  // Cast at the boundary: an unknown value is the built-in.
  function normalizeTimestampConfig(ts) {
    var t = ts && typeof ts === 'object' ? ts : {};
    return {
      defaultMode: oneOf(t.defaultMode, ['ago', 'absolute'], TS_BUILTIN.defaultMode),
      timezone: oneOf(t.timezone, ['local', 'utc'], TS_BUILTIN.timezone),
      formatPreset: oneOf(t.formatPreset, ['iso', 'iso-seconds', 'locale'], TS_BUILTIN.formatPreset),
      customFormat: typeof t.customFormat === 'string' ? t.customFormat : '',
      allowCustomFormat: t.allowCustomFormat === true
    };
  }
  // The operator's sections from a /api/config/client body. moments is
  // null unless the server has Moments on and the operator set a default.
  function operatorDisplayDefaults(cfg) {
    var c = cfg && typeof cfg === 'object' ? cfg : {};
    var m = c.moments;
    var display = m && m.enabled === true && m.display && typeof m.display === 'object' && !Array.isArray(m.display)
      ? Object.assign({}, m.display) : null;
    return { timestamps: normalizeTimestampConfig(c.timestamps), moments: display };
  }
  // The theme body with the operator's sections in place of anything it
  // carries under those names; without operator values (the client config
  // failed), the timestamps built-ins. themeCfg is not changed.
  function withOperatorDisplayDefaults(themeCfg, operator) {
    var cfg = Object.assign({}, themeCfg && typeof themeCfg === 'object' ? themeCfg : {});
    var op = operator && typeof operator === 'object' ? operator : {};
    cfg.timestamps = normalizeTimestampConfig(op.timestamps);
    if (op.moments && typeof op.moments === 'object') cfg.moments = Object.assign({}, op.moments);
    else delete cfg.moments;
    return cfg;
  }
  window.normalizeTimestampConfig = normalizeTimestampConfig;
  window.operatorDisplayDefaults = operatorDisplayDefaults;
  window.withOperatorDisplayDefaults = withOperatorDisplayDefaults;
  window.MC_OPERATOR_DISPLAY = null;

  // ─── Fetch server overrides ───
  window.MeshConfigReady = fetch('/api/config/client').then(function (r) {
    // An error answer with a JSON body is not a config: keep the defaults,
    // as after a failed request (#1844).
    if (r.ok === false) throw new Error('config/client: HTTP ' + r.status);
    return r.json();
  }).then(function (cfg) {
    var ep = cfg.estimatedPositions;
    estimatedPositionsEnabled = !ep || ep.enabled !== false;
    observerPlacementEnabled = ep && typeof ep.observers === 'boolean' ? ep.observers : estimatedPositionsEnabled;
    window.MC_CLIENT_RX_COVERAGE = cfg.clientRxCoverage === true;
    window.MC_WIRE_ENABLED = cfg.wireEnabled === true;
    // #1726: request statistics are on unless the server says off (an
    // older server does not say).
    window.MC_REQUEST_STATS = cfg.requestStats !== false;
    // Coverage is opt-in: the nav link is NOT in static HTML (so the default-off
    // nav matches upstream and the nav-overflow tests). Inject it after Analytics
    // only when enabled, then nudge applyNavPriority (it re-runs on 'resize').
    if (window.MC_CLIENT_RX_COVERAGE && !document.querySelector('.nav-links [data-route="rx-coverage"]')) {
      var navAnchor = document.querySelector('.nav-links [data-route="analytics"]');
      if (navAnchor) {
        var covLink = document.createElement('a');
        covLink.href = '#/rx-coverage';
        covLink.className = 'nav-link';
        covLink.setAttribute('data-route', 'rx-coverage');
        covLink.innerHTML = '<svg class="ph-icon" aria-hidden="true" focusable="false"><use href="/icons/phosphor-sprite.svg#ph-broadcast"></use></svg> Coverage';
        navAnchor.insertAdjacentElement('afterend', covLink);
        window.dispatchEvent(new Event('resize'));
      }
    }
    // #/privacy page (opt-in, mirrors the rx-coverage pattern above): the
    // nav link is NOT in static HTML so the default-off nav matches
    // upstream and the nav-overflow tests. Appended last so it sits at the
    // end of the nav and overflows into the "More" menu first. The server
    // omits cfg.privacy entirely unless privacy.enabled is true, so a
    // simple presence check gates both the link and the page content
    // (public/privacy.js reads window.MC_PRIVACY).
    window.MC_PRIVACY = (cfg.privacy && typeof cfg.privacy === 'object') ? cfg.privacy : null;
    if (window.MC_PRIVACY && !document.querySelector('.nav-links [data-route="privacy"]')) {
      var navLinksEl = document.querySelector('.nav-links');
      if (navLinksEl) {
        var privLink = document.createElement('a');
        privLink.href = '#/privacy';
        privLink.className = 'nav-link';
        privLink.setAttribute('data-route', 'privacy');
        privLink.innerHTML = '<svg class="ph-icon" aria-hidden="true" focusable="false"><use href="/icons/phosphor-sprite.svg#ph-lock"></use></svg> Privacy';
        navLinksEl.appendChild(privLink);
        window.dispatchEvent(new Event('resize'));
      }
    }
    if (cfg.roles) {
      if (cfg.roles.colors) {
        // #1407 — ROLE_COLORS is now a live getter; merge into the override map.
        for (var rk in cfg.roles.colors) _roleOverrides[rk] = cfg.roles.colors[rk];
      }
      if (cfg.roles.labels) Object.assign(ROLE_LABELS, cfg.roles.labels);
      if (cfg.roles.style) {
        // Same: merge color overrides only; shape/radius/weight come from _styleShapes.
        for (var sk in cfg.roles.style) {
          if (cfg.roles.style[sk] && cfg.roles.style[sk].color) _roleOverrides[sk] = cfg.roles.style[sk].color;
        }
      }
      if (cfg.roles.emoji) Object.assign(ROLE_EMOJI, cfg.roles.emoji);
      if (cfg.roles.sort) window.ROLE_SORT = cfg.roles.sort;
    }
    if (cfg.healthThresholds) Object.assign(HEALTH_THRESHOLDS, cfg.healthThresholds);
    // #1183: the observer score's weights and thresholds (public/observer-score.js).
    window.OBSERVER_SCORE_CONFIG = cfg.observerScore || null;
    // #1243 N1: whether config.json has a usable observerScore section;
    // the block above is the defaults whenever it is false.
    window.OBSERVER_SCORE_SET = cfg.observerScoreSet === true;
    // #1282: the exit-node hint's resolved thresholds (public/exit-node-hint.js).
    window.EXIT_NODE_HINT_CONFIG = cfg.exitNodeHint || null;
    if (cfg.map) {
      window.MC_MAP_CFG = cfg.map;
    } else {
      // Fallback for older configs
      window.MC_MAP_CFG = { tiles: { providers: {} } };
    }
    // Backward compat for older tile URL overrides
    if (cfg.tiles) {
      if (cfg.tiles.dark) window.TILE_DARK = cfg.tiles.dark;
      if (cfg.tiles.light) window.TILE_LIGHT = cfg.tiles.light;
    } else if (cfg.map && cfg.map.tiles) {
      if (cfg.map.tiles.darkUrl) window.TILE_DARK = cfg.map.tiles.darkUrl;
      if (cfg.map.tiles.lightUrl) window.TILE_LIGHT = cfg.map.tiles.lightUrl;
    }
    window.MC_LIGHT_TILE_URL_OVERRIDE = cfg.tiles ? (cfg.tiles.light || null) :
      (cfg.map && cfg.map.tiles && cfg.map.tiles.lightUrl) || null;
    window.MC_DARK_TILE_URL_OVERRIDE = cfg.tiles ? (cfg.tiles.dark || null) :
      (cfg.map && cfg.map.tiles && cfg.map.tiles.darkUrl) || null;
    // #680 — terrain overlay offer; absent unless the server's DHM proxy is on.
    window.MC_DHM_CFG = cfg.dhm || null;
    // #1065 M6 — GeoDanmark's handle and terms page, for the Skærmkort credit.
    window.MC_GEODANMARK_CFG = cfg.geoDanmark || null;
    // #811 M4 — node share links (public/node-share.js); absent unless
    // share.nodes.enabled is on.
    window.MC_SHARE_CFG = cfg.share || null;
    window.MC_GROWTH_EVENTS = cfg.growth && Array.isArray(cfg.growth.events) ? cfg.growth.events : [];
    // #1039 M1 — whether the DAGI endpoints answer (Home's Find your area).
    window.MC_DAGI = cfg.dagi === true;
    // #1780 — whether GET /api/analytics/node-badges answers; false (DAGI
    // off, nodeBadges.enabled false, an older server): no request at all.
    window.MC_NODE_BADGES = cfg.nodeBadges === true;
    // #1326 M4 — whether /api/known-channels has meshguide suggestions; absent
    // unless meshguideChatsPath is set, and Channels then stays as before.
    window.MC_CHANNEL_SUGGESTIONS = cfg.channelSuggestions === true;
    // #1986 — Channels pictures (channelPictures.enabled, on by default);
    // false or an older server: picture texts stay plain text and the
    // decoder (public/channel-picture.js) is never loaded.
    window.MC_CHANNEL_PICTURES = cfg.channelPictures === true;
    // #2057 — the time on air of one transmission of an n-byte frame, in ms
    // (lora.TimeOnAir under analytics.loraPreset); absent while pictures are
    // off. A picture's "On the air" line reads its airtime from it.
    window.MC_FRAME_AIRTIME_MS = Array.isArray(cfg.frameAirtimeMs) ? cfg.frameAirtimeMs : null;
    // #1034 M3 — dagi.gapLinks for the Home recruiting card; absent unless
    // DAGI is on and a link is set (checked again by the card).
    window.MC_DAGI_GAP_LINKS = cfg.dagiGapLinks || null;
    // #723 — protected ancient monuments overlay; absent unless map.heritage is on.
    window.MC_HERITAGE_CFG = cfg.heritage || null;
    // #724 — antenna sites overlay; absent unless map.masts is on.
    window.MC_MASTS_CFG = cfg.masts || null;
    // #737 — oblique aerial photos (public/skraafoto.js); absent unless the
    // server's Skråfoto proxy is on. Never carries the token.
    window.MC_SKRAAFOTO_CFG = cfg.skraafoto || null;
    // #941 — Predicted reach (public/coverage.js); absent unless the
    // server's map.coverage is on and has terrain.
    window.MC_COVERAGE_CFG = cfg.coverage || null;
    // #881 — Live moments; absent unless the server's moments.enabled is on.
    window.MC_MOMENTS_CFG = (cfg.moments && cfg.moments.enabled === true) ? cfg.moments : null;
    window.MC_OPERATOR_DISPLAY = operatorDisplayDefaults(cfg);
    // #1044 — how long packets are kept (days, 0 = no limit); the Channels
    // header tooltip says so.
    window.MC_PACKET_RETENTION_DAYS = (cfg.retention && Number(cfg.retention.packetDays) > 0) ? Number(cfg.retention.packetDays) : 0;
    // #968 M1 — the operator kiosk preset (config.json "kiosk", resolved by
    // the server); it fills what a #/live?kiosk=1 link does not say. null
    // when the server has none (undefined until this fetch resolves).
    window.MC_KIOSK_CFG = cfg.kiosk || null;
    // Live seasonal overlay (public/live-seasonal.js): config.json
    // live.seasonal { enabled, santa: {...}, snow: {...} }, resolved by the server.
    window.MC_SEASONAL_CFG = cfg.seasonal || null;
    // #1076 — the recommended advert settings check (public/recommended-adverts.js);
    // absent unless nodes.recommendedAdverts.enabled is on.
    window.MC_RECOMMENDED_ADVERTS_CFG = (cfg.nodes && cfg.nodes.recommendedAdverts) || null;
    // Gateway telemetry — a repeater's public Telemetry section (node-telemetry.js)
    // asks for readings only while the server collects them.
    window.MC_GATEWAY_TELEMETRY = cfg.gatewayTelemetry === true;
    // Gateway updates — a site admin's node page (node-scout-update.js)
    // reads a Scout's update state only while updates through MeshView are on.
    window.MC_GATEWAY_UPDATES = cfg.gatewayUpdates === true;
    // #1645 M2 — Analytics › Automatic senders shows, and asks its
    // endpoint, only while the server has automaticSenders.enabled on.
    window.MC_AUTOMATIC_SENDERS = cfg.automaticSenders === true;
    if (typeof window.MC_initTileRegistry === 'function') window.MC_initTileRegistry(true);
    if (cfg.snrThresholds) Object.assign(SNR_THRESHOLDS, cfg.snrThresholds);
    // #1397: the SF and SNR threshold the packet view's link margin uses.
    if (window.LinkMargin) window.LinkMargin.configure(cfg.linkMargin);
    if (cfg.distThresholds) Object.assign(DIST_THRESHOLDS, cfg.distThresholds);
    if (cfg.maxHopDist != null) window.MAX_HOP_DIST = cfg.maxHopDist;
    if (cfg.limits) Object.assign(LIMITS, cfg.limits);
    if (cfg.perfSlowMs != null) window.PERF_SLOW_MS = cfg.perfSlowMs;
    if (cfg.wsReconnectMs != null) window.WS_RECONNECT_MS = cfg.wsReconnectMs;
    if (cfg.cacheInvalidateMs != null) window.CACHE_INVALIDATE_MS = cfg.cacheInvalidateMs;
    if (cfg.externalUrls) Object.assign(EXTERNAL_URLS, cfg.externalUrls);
    if (cfg.propagationBufferMs != null) window.PROPAGATION_BUFFER_MS = cfg.propagationBufferMs;
    // #1508 — expose operator-side customizer knobs to customize-v2.js.
    // Default to an empty disabledTabs list so the .indexOf() guard in
    // _renderTabs is a no-op when the field is absent.
    // #912 M2 — oneByteHopsDefault is the operator's 1-byte hop mode for
    // visitors who never picked one; hop-filter.js validates it.
    window.MC_CUSTOMIZER_CFG = (cfg.customizer && typeof cfg.customizer === 'object')
      ? {
          disabledTabs: Array.isArray(cfg.customizer.disabledTabs) ? cfg.customizer.disabledTabs : [],
          oneByteHopsDefault: cfg.customizer.oneByteHopsDefault
        }
      : { disabledTabs: [] };
    if (typeof window.MC_set1ByteHopsDefault === 'function') window.MC_set1ByteHopsDefault(window.MC_CUSTOMIZER_CFG.oneByteHopsDefault);
    // #1574 — operator-configurable cap on /live map node count.
    if (cfg.liveMapMaxNodes != null) window.LIVE_MAP_MAX_NODES = cfg.liveMapMaxNodes;
    // Configured geo_filter box/polygon (#730), for classifying domestic
    // vs foreign nodes directly from lat/lon — see ClientConfigResponse.GeoFilter
    // doc (cmd/server/types.go) for why the `foreign` flag alone isn't enough.
    window.MC_GEO_FILTER = cfg.geoFilter || null;
    // #1023 M4: the hidden-name prefixes the server enforces; the Nodes page
    // drops a node whose WS advert renames it into hiding.
    window.MC_HIDDEN_NAME_PREFIXES = Array.isArray(cfg.hiddenNamePrefixes)
      ? cfg.hiddenNamePrefixes.filter(function (p) { return typeof p === 'string' && p; })
      : [];
    // Sync ROLE_STYLE colors with ROLE_COLORS
    // #1407 — both are now live getters; no manual sync needed. Kept as no-op for clarity.
  }).catch(function () { /* use defaults */ });
  // Set as soon as the config above has settled (it never rejects). This
  // callback is registered first, so it runs before anyone else's.
  var meshConfigSettled = false;
  Promise.resolve(window.MeshConfigReady).then(function () { meshConfigSettled = true; });

  /* #1243 N2 — MeshConfigReady, but given up after ms (default
   * MESH_CONFIG_WAIT_MS): resolves true once the client config has settled,
   * false when ms passed first. MeshConfigReady never rejects, but its fetch
   * has no deadline, so a page that must not wait forever on a hanging
   * /api/config/client (the Observers table) waits through this. */
  var MESH_CONFIG_WAIT_MS = 8000;
  window.meshConfigReadyWithin = function (ms) {
    if (meshConfigSettled) return Promise.resolve(true);
    return new Promise(function (resolve) {
      var timer = setTimeout(function () { resolve(false); }, ms > 0 ? ms : MESH_CONFIG_WAIT_MS);
      Promise.resolve(window.MeshConfigReady).then(function () { clearTimeout(timer); resolve(true); });
    });
  };

  /* Node actions owned by other modules: #681 M5 "Terrain profile"
   * (terrain-profile.js) and #941 "Predicted reach" (coverage.js), in node
   * detail's order. Each module owns its button and its gate (feature
   * switched on, node has a fix); build() reads the client config when it
   * runs, so mount it with mountConfigAction. Node detail and the Map page
   * popup (#959) both list them here, so each shows the same actions. */
  window.nodeToolActions = function (node, env) {
    var w = env || window, out = [];
    var tp = w.TerrainProfile, pr = w.PredictedReach;
    if (tp && typeof tp.nodeEntryAction === 'function') {
      out.push({ testid: 'node-terrain-profile', build: function () { return tp.nodeEntryAction(node, w.MC_DHM_CFG); } });
    }
    if (pr && typeof pr.nodeEntryAction === 'function') {
      out.push({ testid: 'node-predicted-reach', build: function () { return pr.nodeEntryAction(node, w.MC_COVERAGE_CFG); } });
    }
    return out;
  };

  /* mountConfigAction waits for the client config and appends what build()
   * hands back. A row that left the page, or already holds that test id,
   * gets nothing. Resolves to the appended action, or null.
   * Once the config has settled the action goes in at once, in the caller's
   * task: a re-render of the node page (theme-refresh, which only fires
   * after the config) puts the reader's scrollTop back at its end, and a
   * chip that came a microtask later wrapped the phone's action row onto a
   * new line above the reader and moved the page under them. */
  window.mountConfigAction = function (row, testid, build) {
    function append() {
      if (!row.isConnected || row.querySelector('[data-testid="' + testid + '"]')) return null;
      var action = build();
      if (action) row.appendChild(action);
      return action || null;
    }
    if (meshConfigSettled) {
      // A build() that throws rejects the mount, as it did when the append
      // always came a microtask later; the caller's task goes on.
      try { return Promise.resolve(append()); } catch (e) { return Promise.reject(e); }
    }
    return Promise.resolve(window.MeshConfigReady).catch(function () {}).then(append);
  };

  // ─── Built-in IATA airport code → city name mapping ───
  window.IATA_CITIES = {
    // United States
    'SEA': 'Seattle, WA',
    'SFO': 'San Francisco, CA',
    'PDX': 'Portland, OR',
    'LAX': 'Los Angeles, CA',
    'DEN': 'Denver, CO',
    'SLC': 'Salt Lake City, UT',
    'PHX': 'Phoenix, AZ',
    'DFW': 'Dallas, TX',
    'ATL': 'Atlanta, GA',
    'ORD': 'Chicago, IL',
    'JFK': 'New York, NY',
    'LGA': 'New York, NY',
    'BOS': 'Boston, MA',
    'MIA': 'Miami, FL',
    'FLL': 'Fort Lauderdale, FL',
    'IAH': 'Houston, TX',
    'HOU': 'Houston, TX',
    'MSP': 'Minneapolis, MN',
    'DTW': 'Detroit, MI',
    'CLT': 'Charlotte, NC',
    'EWR': 'Newark, NJ',
    'IAD': 'Washington, DC',
    'DCA': 'Washington, DC',
    'BWI': 'Baltimore, MD',
    'LAS': 'Las Vegas, NV',
    'MCO': 'Orlando, FL',
    'TPA': 'Tampa, FL',
    'BNA': 'Nashville, TN',
    'AUS': 'Austin, TX',
    'SAT': 'San Antonio, TX',
    'RDU': 'Raleigh, NC',
    'SAN': 'San Diego, CA',
    'OAK': 'Oakland, CA',
    'SJC': 'San Jose, CA',
    'SMF': 'Sacramento, CA',
    'PHL': 'Philadelphia, PA',
    'PIT': 'Pittsburgh, PA',
    'CLE': 'Cleveland, OH',
    'CMH': 'Columbus, OH',
    'CVG': 'Cincinnati, OH',
    'IND': 'Indianapolis, IN',
    'MCI': 'Kansas City, MO',
    'STL': 'St. Louis, MO',
    'MSY': 'New Orleans, LA',
    'MEM': 'Memphis, TN',
    'SDF': 'Louisville, KY',
    'JAX': 'Jacksonville, FL',
    'RIC': 'Richmond, VA',
    'ORF': 'Norfolk, VA',
    'BDL': 'Hartford, CT',
    'PVD': 'Providence, RI',
    'ABQ': 'Albuquerque, NM',
    'OKC': 'Oklahoma City, OK',
    'TUL': 'Tulsa, OK',
    'OMA': 'Omaha, NE',
    'BOI': 'Boise, ID',
    'GEG': 'Spokane, WA',
    'ANC': 'Anchorage, AK',
    'HNL': 'Honolulu, HI',
    'OGG': 'Maui, HI',
    'BUF': 'Buffalo, NY',
    'SYR': 'Syracuse, NY',
    'ROC': 'Rochester, NY',
    'ALB': 'Albany, NY',
    'BTV': 'Burlington, VT',
    'PWM': 'Portland, ME',
    'MKE': 'Milwaukee, WI',
    'DSM': 'Des Moines, IA',
    'LIT': 'Little Rock, AR',
    'BHM': 'Birmingham, AL',
    'CHS': 'Charleston, SC',
    'SAV': 'Savannah, GA',
    // Canada
    'YVR': 'Vancouver, BC',
    'YYZ': 'Toronto, ON',
    'YUL': 'Montreal, QC',
    'YOW': 'Ottawa, ON',
    'YYC': 'Calgary, AB',
    'YEG': 'Edmonton, AB',
    'YWG': 'Winnipeg, MB',
    'YHZ': 'Halifax, NS',
    'YQB': 'Quebec City, QC',
    // Europe
    'LHR': 'London, UK',
    'LGW': 'London, UK',
    'STN': 'London, UK',
    'CDG': 'Paris, FR',
    'ORY': 'Paris, FR',
    'FRA': 'Frankfurt, DE',
    'MUC': 'Munich, DE',
    'BER': 'Berlin, DE',
    'AMS': 'Amsterdam, NL',
    'MAD': 'Madrid, ES',
    'BCN': 'Barcelona, ES',
    'FCO': 'Rome, IT',
    'MXP': 'Milan, IT',
    'ZRH': 'Zurich, CH',
    'GVA': 'Geneva, CH',
    'VIE': 'Vienna, AT',
    'CPH': 'Copenhagen, DK',
    'ARN': 'Stockholm, SE',
    'OSL': 'Oslo, NO',
    'HEL': 'Helsinki, FI',
    'DUB': 'Dublin, IE',
    'LIS': 'Lisbon, PT',
    'ATH': 'Athens, GR',
    'IST': 'Istanbul, TR',
    'WAW': 'Warsaw, PL',
    'PRG': 'Prague, CZ',
    'BUD': 'Budapest, HU',
    'OTP': 'Bucharest, RO',
    'SOF': 'Sofia, BG',
    'ZAG': 'Zagreb, HR',
    'BEG': 'Belgrade, RS',
    'KBP': 'Kyiv, UA',
    'LED': 'St. Petersburg, RU',
    'SVO': 'Moscow, RU',
    'BRU': 'Brussels, BE',
    'EDI': 'Edinburgh, UK',
    'MAN': 'Manchester, UK',
    // Asia
    'NRT': 'Tokyo, JP',
    'HND': 'Tokyo, JP',
    'KIX': 'Osaka, JP',
    'ICN': 'Seoul, KR',
    'PEK': 'Beijing, CN',
    'PVG': 'Shanghai, CN',
    'HKG': 'Hong Kong',
    'TPE': 'Taipei, TW',
    'SIN': 'Singapore',
    'BKK': 'Bangkok, TH',
    'KUL': 'Kuala Lumpur, MY',
    'CGK': 'Jakarta, ID',
    'MNL': 'Manila, PH',
    'DEL': 'New Delhi, IN',
    'BOM': 'Mumbai, IN',
    'BLR': 'Bangalore, IN',
    'CCU': 'Kolkata, IN',
    'SGN': 'Ho Chi Minh City, VN',
    'HAN': 'Hanoi, VN',
    'DOH': 'Doha, QA',
    'DXB': 'Dubai, AE',
    'AUH': 'Abu Dhabi, AE',
    'TLV': 'Tel Aviv, IL',
    // Oceania
    'SYD': 'Sydney, AU',
    'MEL': 'Melbourne, AU',
    'BNE': 'Brisbane, AU',
    'PER': 'Perth, AU',
    'AKL': 'Auckland, NZ',
    'WLG': 'Wellington, NZ',
    'CHC': 'Christchurch, NZ',
    // South America
    'GRU': 'São Paulo, BR',
    'GIG': 'Rio de Janeiro, BR',
    'EZE': 'Buenos Aires, AR',
    'SCL': 'Santiago, CL',
    'BOG': 'Bogota, CO',
    'LIM': 'Lima, PE',
    'UIO': 'Quito, EC',
    'CCS': 'Caracas, VE',
    'MVD': 'Montevideo, UY',
    // Africa
    'JNB': 'Johannesburg, ZA',
    'CPT': 'Cape Town, ZA',
    'CAI': 'Cairo, EG',
    'NBO': 'Nairobi, KE',
    'ADD': 'Addis Ababa, ET',
    'CMN': 'Casablanca, MA',
    'LOS': 'Lagos, NG'
  };

  // Copy text to clipboard with fallback for Firefox and older browsers
  window.copyToClipboard = function(text, onSuccess, onFail) {
    function fallback() {
      var ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.left = '-9999px';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.focus();
      ta.select();
      try {
        var ok = document.execCommand('copy');
        document.body.removeChild(ta);
        if (ok && onSuccess) onSuccess();
        else if (!ok && onFail) onFail();
      } catch (e) {
        document.body.removeChild(ta);
        if (onFail) onFail();
      }
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(
        function() { if (onSuccess) onSuccess(); },
        function() { fallback(); }
      );
    } else {
      fallback();
    }
  };

  // #1981: "Copied!" is shorter than "Copy short URL"; a chip that shrinks
  // for a moment pulls the chips after it along. The chip keeps the width it
  // has now until ms have passed (the caller's own timer restores its label).
  window.holdChipWidth = function(btn, ms) {
    if (!btn) return;
    btn.style.minWidth = btn.getBoundingClientRect().width + 'px';
    setTimeout(function() { btn.style.minWidth = ''; }, ms);
  };

  /* #368 — attribute escape for the Markdown link destination below.
     Same 5-char-minus-&<> set as the escapeAttr helpers in public/home.js and
     public/path-inspector.js: by the time miniMarkdown() captures a
     destination it has already turned & < > into entities, so the only
     characters that can still leave a double-quoted href are the two quote
     characters. Exported so the Home render path has one shared copy. */
  function escapeAttr(s) {
    return String(s == null ? '' : s).replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  window.escapeAttr = escapeAttr;

  /* #368 — scheme allowlist for Markdown link destinations.
     Home checklist/step text is site-customization content, which is
     importable and therefore untrusted, so a destination may not be able to
     pick its own URL scheme. Only these are anchored; everything without a
     scheme (relative paths, #fragments, ?query) is left alone. mailto: is not
     in the list because nothing in the product emits one today — adding it is
     a product decision, not a security one. */
  var SAFE_LINK_SCHEMES = ['http', 'https'];
  /* RFC 3986 scheme grammar, lowercased before matching. */
  var LINK_SCHEME_RE = /^([a-z][a-z0-9+.\-]*):/;

  /* True when `url` may become a link or resource URL: it carries no scheme
     (relative path, #fragment, ?query) or an allowlisted one. Normalisation
     mirrors what a browser does before it resolves a scheme: ASCII controls
     and ASCII whitespace are ignored, and the scheme is case-insensitive. So
     `JaVa\tScRiPt:alert(1)` is rejected for the same reason
     `javascript:alert(1)` is. #429: exported as the one scheme check for
     every customization-fed URL sink (Home footer links, branding logo and
     favicon), so no sink grows an allowlist of its own. */
  function linkUrlProbe(url) {
    return String(url == null ? '' : url).replace(/[\u0000-\u0020\u007f]/g, '').toLowerCase();
  }
  function isSafeLinkUrl(url) {
    var probe = linkUrlProbe(url);
    if (!probe) return false;
    var m = LINK_SCHEME_RE.exec(probe);
    return !m || SAFE_LINK_SCHEMES.indexOf(m[1]) !== -1;
  }
  window.isSafeLinkUrl = isSafeLinkUrl;
  /* #429 — image sinks (branding logo, favicon) take the same check plus
     inline data:image/ URLs: an <img> or icon never runs script from its URL,
     and the customizer has always accepted an inline logo. */
  window.isSafeImageUrl = function(url) {
    return isSafeLinkUrl(url) || linkUrlProbe(url).indexOf('data:image/') === 0;
  };

  /* Returns the escaped href for `dest`, or '' when the destination must not
     become a link. `dest` is already & < > escaped (see miniMarkdown). */
  function safeLinkHref(dest) {
    var raw = String(dest == null ? '' : dest);
    return isSafeLinkUrl(raw) ? escapeAttr(raw) : '';
  }

  /* #429 — the same check for a RAW url headed for a quoted HTML attribute:
     returns the fully escaped value (& < > " '), or '' when it must not
     become a link. '&' matters here: left alone, `&#106;avascript:` carries
     no scheme for the check but is decoded back into `javascript:` while the
     browser parses the attribute. */
  window.safeUrlAttr = function(url) {
    return safeLinkHref(String(url == null ? '' : url)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'));
  };
  // Simple markdown → HTML (bold, italic, links, code, lists, line breaks)
  window.miniMarkdown = function(text) {
    if (!text) return '';
    var html = text
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
      .replace(/\*(.+?)\*/g, '<em>$1</em>')
      .replace(/`(.+?)`/g, '<code>$1</code>')
      /* #368: a replacement function, not a '$2' template — a '$&'/"$'" in the
         destination would otherwise be re-expanded by String.replace. A
         rejected destination degrades to its already-escaped label text. */
      .replace(/\[([^\]]+)\]\(([^)]+)\)/g, function(_m, label, dest) {
        var href = safeLinkHref(dest);
        if (!href) return label;
        return '<a href="' + href + '" target="_blank" rel="noopener" style="color:var(--link-color)">' + label + '</a>';
      })
      .replace(/^- (.+)/gm, '<li>$1</li>')
      .replace(/\n/g, '<br>');
    // Wrap consecutive <li> in <ul>
    html = html.replace(/((?:<li>.*?<\/li><br>?)+)/g, function(m) {
      return '<ul>' + m.replace(/<br>/g, '') + '</ul>';
    });
    return html;
  };

  // #690 — Clock Skew shared helpers
  var SKEW_SEVERITY_COLORS = {
    ok: 'var(--status-green)',
    warning: 'var(--status-yellow)',
    critical: 'var(--status-orange)',
    absurd: 'var(--status-purple)',
    bimodal_clock: 'var(--status-amber)',
    no_clock: 'var(--text-muted)'
  };
  var SKEW_SEVERITY_LABELS = {
    ok: 'OK', warning: 'Warning', critical: 'Critical', absurd: 'Absurd', bimodal_clock: 'Bimodal', no_clock: 'No Clock'
  };
  var SKEW_SEVERITY_ORDER = { no_clock: 0, bimodal_clock: 1, absurd: 2, critical: 3, warning: 4, ok: 5 };

  window.SKEW_SEVERITY_COLORS = SKEW_SEVERITY_COLORS;
  window.SKEW_SEVERITY_LABELS = SKEW_SEVERITY_LABELS;
  window.SKEW_SEVERITY_ORDER = SKEW_SEVERITY_ORDER;

  /** Format skew seconds into human-readable string like "+2m 34s" or "-15h 22m" */
  window.formatSkew = function(sec) {
    if (sec == null) return '—';
    var abs = Math.abs(sec);
    var sign = sec >= 0 ? '+' : '-';
    if (abs < 60) return sign + Math.round(abs) + 's';
    if (abs < 3600) return sign + Math.floor(abs / 60) + 'm ' + Math.round(abs % 60) + 's';
    if (abs < 86400) return sign + Math.floor(abs / 3600) + 'h ' + Math.round((abs % 3600) / 60) + 'm';
    return sign + Math.floor(abs / 86400) + 'd ' + Math.round((abs % 86400) / 3600) + 'h';
  };

  /** Format drift rate as "+X.Xs/day" or "—" if falsy */
  window.formatDrift = function(secPerDay) {
    if (!secPerDay) return '—';
    return (secPerDay >= 0 ? '+' : '') + secPerDay.toFixed(1) + ' s/day';
  };

  /** Pick the skew value that drives current-health UI: prefer the
   *  recent-window median (#789, current health) over the all-time median
   *  (poisoned by historical bad samples). Falls back gracefully if the
   *  field isn't present (older API responses). */
  window.currentSkewValue = function(cs) {
    if (!cs) return null;
    return cs.recentMedianSkewSec != null ? cs.recentMedianSkewSec : cs.medianSkewSec;
  };

  /** Render a clock skew badge HTML */
  window.renderSkewBadge = function(severity, skewSec, cs) {
    if (!severity) return '';
    var cls = 'skew-badge skew-badge--' + severity;
    if (severity === 'no_clock') {
      return '<span class="' + cls + '" title="Uninitialized RTC — no valid clock"><svg class="ph-icon" aria-hidden="true" focusable="false"><use href="/icons/phosphor-sprite.svg#ph-prohibit"/></svg> No Clock</span>';
    }
    if (severity === 'bimodal_clock' && cs) {
      var badPct = cs.goodFraction != null ? Math.round((1 - cs.goodFraction) * 100) : '?';
      var label = '⏰ ' + window.formatSkew(skewSec);
      return '<span class="' + cls + '" title="Clock skew: ' + window.formatSkew(skewSec) + ' (bimodal: ' + badPct + '% of recent adverts have nonsense timestamps)">' + label + '</span>';
    }
    var label = severity === 'ok' ? '⏰' : '⏰ ' + window.formatSkew(skewSec);
    return '<span class="' + cls + '" title="Clock skew: ' + window.formatSkew(skewSec) + ' (' + (SKEW_SEVERITY_LABELS[severity] || severity) + ')">' + label + '</span>';
  };

  /** The clock badge's limits (seconds), also the observer score's Clock
   *  deductions and shown in the customizer (#1183 M4). */
  window.OBSERVER_SKEW_LIMITS_SEC = { warning: 300, critical: 3600 };

  /** Compute severity for an observer's clock offset (seconds). */
  window.observerSkewSeverity = function(offsetSec) {
    var abs = Math.abs(offsetSec);
    var lim = window.OBSERVER_SKEW_LIMITS_SEC;
    return abs >= lim.critical ? 'critical' : abs >= lim.warning ? 'warning' : 'ok';
  };

  /** Render a skew sparkline SVG (inline, word-sized) */
  window.renderSkewSparkline = function(samples, w, h) {
    w = w || 120; h = h || 24;
    if (!samples || samples.length < 2) return '';
    var values = samples.map(function(s) { return s.skew; });
    var max = Math.max.apply(null, values.map(function(v) { return Math.abs(v); }).concat([1]));
    var pts = values.map(function(v, i) {
      var x = i * (w / Math.max(values.length - 1, 1));
      var y = h / 2 - (v / max) * (h / 2 - 2);
      return x.toFixed(1) + ',' + y.toFixed(1);
    }).join(' ');
    // Zero line
    var zeroY = h / 2;
    return '<svg viewBox="0 0 ' + w + ' ' + h + '" style="width:' + w + 'px;height:' + h + 'px" role="img" aria-label="Clock skew sparkline">' +
      '<title>Clock skew over time</title>' +
      '<line x1="0" y1="' + zeroY + '" x2="' + w + '" y2="' + zeroY + '" stroke="var(--border)" stroke-width="0.5" stroke-dasharray="2"/>' +
      '<polyline points="' + pts + '" fill="none" stroke="var(--accent)" stroke-width="1.5"/></svg>';
  };

  // #1881, #2112: only the newest request may draw. take() hands out a
  // ticket for a new request; the ticket returns true while no newer one
  // was taken, retire() was not called since, and `stillShown` (optional)
  // says the page or tab is still open. Check it after every await, also in
  // catch and finally, before anything is drawn, stored, shown as an error
  // or a spinner is stopped. Made from analytics.js's _takeDrawTicket.
  window.createDrawTickets = function () {
    var newest = 0;
    return {
      take: function (stillShown) {
        var t = ++newest;
        return function () { return t === newest && (!stillShown || !!stillShown()); };
      },
      retire: function () { newest++; }
    };
  };
})();
