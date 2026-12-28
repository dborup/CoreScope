/* #941 M1 — Predicted reach: where a radio at a node or a map point is
 * predicted to be heard, as a coloured layer on the Map page.
 *
 * Self-contained, like terrain-profile.js: map.js passes in the map, a
 * mount point and a node resolver, and gets back a controller that owns
 * the toggle button, the panel, the requests to GET /api/terrain/coverage
 * and its raster, the canvas overlay and the #/map?reach=… deep link.
 *
 * The server computes the path loss in dB (cmd/server/terrain_coverage.go)
 * and sends it as one byte per pixel. Everything that only shifts the
 * margin — transmit power, both antenna gains, cable loss, sensitivity
 * and the environment loss (#962) — is applied here, through a 256-entry
 * lookup table built from CSS variables, so moving those sliders
 * recolours the same pixels without a request. Heights, radius and the
 * model (Bullington or delta-Bullington, #941 M2) change the loss, so they
 * ask again, but only when the viewer presses Calculate or Enter in a
 * field (#1778): new predictions are rate limited per client and run one
 * at a time on the server, so a change is never sent by itself. A point,
 * a node or a link still asks at once.
 *
 * #941 M2 — nodes in reach: the response lists the repeaters and rooms
 * inside the radius with their predicted path loss. The panel counts them
 * per margin class and lists them (each a link to its node page); the
 * same budget sliders recount and recolour that list in place, with no
 * request. Hidden nodes are in no list and no count: the server leaves
 * them out of all of them.
 *
 * #1017 M4 — the owner's station: for a node centre with approved station
 * details, the response's `station` block holds the owner's TX power,
 * antenna gain, cable loss and, for a yagi or a panel, its direction. They
 * are the panel's starting values (a slider wins, then the owner, then the
 * operator), and a direction colours the raster and recounts the list
 * through the antenna pattern (PATTERN): each pixel's bearing bin, built
 * once per raster, picks one of 720 colour tables, so a slider move is
 * still one lookup per pixel. The viewer can turn the owner's values off
 * ("Use the owner's values", remembered per browser).
 *
 * Nothing is fetched until the tool is armed or a link opens it. All DOM is
 * built with createElement/textContent: no server or node field ever passes
 * through an HTML string.
 */
(function (global) {
  'use strict';

  var ENDPOINT = '/api/terrain/coverage';
  var HASH_PARAM = 'reach';
  // The other keys of a reach link. They are namespaced (r…) because the
  // profile's link already uses ha and freq on the same #/map hash.
  var KEYS = {
    tx: 'rtx', rx: 'rrx', radius: 'rkm',
    power: 'rpwr', txGain: 'rgtx', rxGain: 'rgrx', loss: 'rloss', sens: 'rsens', env: 'renv'
  };
  // The link's two words (#941 M2): the model, and which nodes in reach
  // the list shows.
  // #960: the frequency is the server's (firmware, else the default), shown
  // read-only. Old links may carry rmhz: it is ignored and dropped.
  var LEGACY_KEYS = ['rmhz'];
  var MODEL_KEY = 'rmodel', LIST_KEY = 'rlist';
  var MODELS = { bullington: 'Bullington (P.526 §4.5.1)', delta: 'Delta-Bullington (P.526 §4.5.2)' };
  var LIST_FILTERS = ['good', 'marginal', 'weak', 'all'];
  // [min, max, decimals]. Request bounds mirror cmd/server's grammar;
  // budget bounds mirror resolveCoverageRadio. Exported: the customizer
  // reads env from here (#968 M3), and Go's
  // TestCoverage968_EnvBoundsMatchTheClient pins it to the server.
  var BOUNDS = {
    tx: [0, 100, 1], rx: [0, 100, 1], radius: [1, 60, 1],
    power: [-10, 30, 1], txGain: [-10, 20, 1], rxGain: [-10, 20, 1], loss: [0, 30, 1], sens: [-150, -80, 1],
    env: [0, 60, 1]
  };
  var REQUEST_FIELDS = ['tx', 'rx', 'radius'];
  var BUDGET_FIELDS = ['power', 'txGain', 'rxGain', 'loss', 'sens', 'env'];
  var RADIO_KEYS = { power: 'txPowerDbm', txGain: 'antennaGainDbi', rxGain: 'rxGainDbi', loss: 'lossDb', sens: 'sensitivityDbm',
    env: 'environmentLossDb' };
  // The environment loss (#962): the buildings, trees and other clutter the
  // terrain model does not include. map.coverage.environmentLossDb sets it
  // (cmd/server's coverageEnvLossDefaultDb is the same 25 dB).
  var DEFAULT_ENV_LOSS_DB = 25;
  var DEFAULT_RADIO = { txPowerDbm: 22, antennaGainDbi: 3, rxGainDbi: 3, lossDb: 0, sensitivityDbm: -125,
    environmentLossDb: DEFAULT_ENV_LOSS_DB };

  // #968 M3 — the viewer's default environment loss: the customizer's
  // `reach` section (Customize → Display → Predicted reach), stored per
  // browser. A link's renv wins over it, it wins over the operator's value.
  // Like renv it stays in the browser: never a request field. null (empty)
  // is the operator's value. The customizer validates with this rule, so it
  // stores exactly what the panel uses.
  var SETTINGS = {
    SECTION: 'reach',
    KEYS: ['environmentLossDb'],
    DEFAULTS: { environmentLossDb: null },
    // A number in BOUNDS.env, in the renv grammar (its decimals).
    valid: function (key, v) {
      return key === 'environmentLossDb' && typeof v === 'number' && boundedNumber('env', v) === v;
    },
    resolve: function (sec) {
      var out = {};
      SETTINGS.KEYS.forEach(function (k) {
        out[k] = sec && typeof sec === 'object' && Object.prototype.hasOwnProperty.call(sec, k) && SETTINGS.valid(k, sec[k])
          ? sec[k] : SETTINGS.DEFAULTS[k];
      });
      return out;
    }
  };

  // The margin classes of M0 §3.5 (owner decision 7), in dB, best first.
  // Their colours are the CSS variables; the customizer gets them in M4.
  // #1833: words says what the class means for a link, beside its range.
  var CLASSES = [
    { id: 'good', min: 10, label: 'Good', words: 'should work well', range: '≥ 10 dB', cssVar: '--reach-good' },
    { id: 'marginal', min: 3, label: 'Marginal', words: 'may drop out at times', range: '3–10 dB', cssVar: '--reach-marginal' },
    { id: 'weak', min: 0, label: 'Weak', words: 'may only work now and then', range: '0–3 dB', cssVar: '--reach-weak' }
  ];
  // #1833 — the panel shows the antenna height, the radius and Calculate;
  // these fields fold out under Advanced (counted in this order; the panel
  // shows the instant budget first, then the receiver and the model).
  var ADVANCED_FIELDS = ['rx', 'model', 'power', 'txGain', 'rxGain', 'loss', 'sens', 'env'];
  // Each field's "i": one or two short sentences in plain English.
  var HELP = {
    tx: 'How high the radio\'s antenna is above the ground. Higher usually reaches further.',
    radius: 'How far from the radio the reach is calculated. A larger radius takes longer.',
    rx: 'How high the other radio\'s antenna is above the ground, for example 2 m for a radio held in the hand.',
    model: 'How the loss over hills and other terrain is calculated. Delta-Bullington is the newer, recommended method.',
    power: 'How strong a signal the radio sends, as set on the radio.',
    txGain: 'How much the radio\'s antenna adds to the signal, from its data sheet. A simple whip antenna is about 2 to 3 dBi.',
    rxGain: 'How much the other radio\'s antenna adds to the signal. A simple whip antenna is about 2 to 3 dBi.',
    loss: 'What the cable and plugs between the radio and its antenna take from the signal. A short cable is close to 0 dB.',
    sens: 'How weak a signal the receiver can still hear. -125 dBm suits most places. With a lot of radio noise, try -120.',
    env: 'What houses, trees and other things on the way take from the signal.'
  };
  // #1017 M4 — the directional antenna's horizontal pattern, A(φ) =
  // −min(12·(φ/θ3dB)², Am) dB relative to boresight, and the beamwidth a
  // yagi or panel without a stated one is modelled with. Operator constants
  // (the customizer may expose them later); the server's are the same
  // (cmd/server station_radio.go, TestStationPattern1017M4_MatchesTheClient).
  var PATTERN = {
    floorDb: 20,
    beamwidthDeg: { yagi: 60, panel: 90 }
  };
  // Bearing bins of a directional raster: 0.5° each.
  var BIN_COUNT = 720;
  var OWNER_KEY = 'mc-reach-owner';
  var HASH_DEBOUNCE_MS = 250;
  var OPACITY_KEY = 'mc-reach-opacity';
  var DEFAULT_OPACITY = 0.6;
  var MAX_PARAM = 200;

  // The profile's grammars (terrain-profile.js; the server mirrors them).
  var PUBKEY_RE = /^[0-9a-f]{64}$/;
  var COORD_RE = /^-?[0-9]{1,3}(\.[0-9]{1,10})?$/;
  var DECIMAL_RE = /^-?[0-9]{1,6}(\.[0-9]{1,10})?$/;

  function round(v, places) { var f = Math.pow(10, places); return Math.round(v * f) / f; }

  /* isDecimal: a string in the plain decimal grammar of a link value.
   * Exported: the customizer's field checks the grammar with it and leaves
   * the bounds to SETTINGS.valid (#968 M3). */
  function isDecimal(s) { return typeof s === 'string' && DECIMAL_RE.test(s); }

  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined && text !== null) e.textContent = String(text);
    return e;
  }

  // ── Deep link ────────────────────────────────────────────────────────────

  /* parseAt reads the centre: a 64-hex public key or "lat,lon". */
  function parseAt(s) {
    if (typeof s !== 'string' || !s || s.length > MAX_PARAM) return null;
    var pk = s.toLowerCase();
    if (PUBKEY_RE.test(pk)) return { kind: 'node', pubkey: pk };
    var parts = s.split(',');
    if (parts.length !== 2 || !COORD_RE.test(parts[0]) || !COORD_RE.test(parts[1])) return null;
    var lat = Number(parts[0]), lon = Number(parts[1]);
    if (!(lat >= -90 && lat <= 90 && lon >= -180 && lon <= 180)) return null;
    return { kind: 'point', lat: round(lat, 5), lon: round(lon, 5) };
  }

  function atString(at) {
    return at.kind === 'node' ? at.pubkey : round(at.lat, 5) + ',' + round(at.lon, 5);
  }

  /* boundedNumber is a field's value from a link or an input: the plain
   * decimal grammar, inside its bounds, rounded; null otherwise. */
  function boundedNumber(field, v) {
    var b = BOUNDS[field];
    if (!b || v === null || v === undefined || v === '' || typeof v === 'object' || typeof v === 'boolean') return null;
    if (typeof v === 'string' && !isDecimal(v)) return null;
    var n = Number(v);
    if (!isFinite(n) || n < b[0] || n > b[1]) return null;
    return round(n, b[2]);
  }

  /* parseState reads a #/map query string. null unless it names a valid
   * centre; an invalid optional value is dropped, the rest is kept. */
  function parseState(qs) {
    var params = new URLSearchParams(String(qs || ''));
    var at = parseAt(params.get(HASH_PARAM));
    if (!at) return null;
    var st = { at: at };
    Object.keys(KEYS).forEach(function (f) {
      var v = boundedNumber(f, params.get(KEYS[f]));
      if (v !== null) st[f] = v;
    });
    var m = params.get(MODEL_KEY);
    if (m && Object.prototype.hasOwnProperty.call(MODELS, m)) st.model = m;
    var l = params.get(LIST_KEY);
    if (l && LIST_FILTERS.indexOf(l) >= 0) st.list = l;
    return st;
  }

  /* invalidLink: the query has a reach parameter that cannot be read. */
  function invalidLink(qs) {
    var params = new URLSearchParams(String(qs || ''));
    return params.has(HASH_PARAM) && !parseState(qs);
  }

  /* serializeState is the link's parameters, in a fixed order; a field the
   * state does not set stays out, so the server's default applies. */
  function serializeState(st) {
    var out = {};
    if (!st || !st.at) return out;
    out[HASH_PARAM] = atString(st.at);
    Object.keys(KEYS).forEach(function (f) {
      if (typeof st[f] === 'number' && isFinite(st[f])) out[KEYS[f]] = String(st[f]);
    });
    if (st.model && Object.prototype.hasOwnProperty.call(MODELS, st.model)) out[MODEL_KEY] = st.model;
    if (st.list && LIST_FILTERS.indexOf(st.list) >= 0) out[LIST_KEY] = st.list;
    return out;
  }

  /* withReachParams replaces the reach parameters of a hash, keeping the
   * others (the view, the base map, …). */
  function withReachParams(hash, ser) {
    hash = String(hash || '');
    var qi = hash.indexOf('?');
    var base = qi >= 0 ? hash.slice(0, qi) : hash;
    var params = new URLSearchParams(qi >= 0 ? hash.slice(qi + 1) : '');
    params.delete(HASH_PARAM);
    params.delete(MODEL_KEY);
    params.delete(LIST_KEY);
    Object.keys(KEYS).forEach(function (f) { params.delete(KEYS[f]); });
    LEGACY_KEYS.forEach(function (k) { params.delete(k); });
    Object.keys(ser || {}).forEach(function (k) { params.set(k, ser[k]); });
    var qs = params.toString();
    return qs ? (base || '#') + '?' + qs : base;
  }

  /* requestURL is the computation's request: the centre and the fields
   * that change the loss. The budget never reaches the server. */
  function requestURL(st) {
    var q = 'at=' + encodeURIComponent(atString(st.at));
    var server = { tx: 'ha', rx: 'hr', radius: 'r' };
    REQUEST_FIELDS.forEach(function (f) {
      if (typeof st[f] === 'number') q += '&' + server[f] + '=' + encodeURIComponent(String(st[f]));
    });
    if (st.model && Object.prototype.hasOwnProperty.call(MODELS, st.model)) q += '&model=' + st.model;
    return ENDPOINT + '?' + q;
  }

  function numOrNull(v) { return typeof v === 'number' && isFinite(v) ? v : null; }

  /* changedSince (#1778): whether st asks the server something other than
   * calc, the last good result: {st, the state it was asked with;
   * resolved, the server's tx, rx and radius (resolvedOf)}. A value set
   * back to the calculated one is no change, and so is a value equal to
   * the one the server resolved for a field calc left to it. A field st
   * leaves to the server that calc did not is a change. True without a
   * result. */
  function changedSince(st, calc, defModel) {
    if (!st || !st.at) return false;
    if (!calc || !calc.st || !calc.st.at) return true;
    var c = calc.st, r = calc.resolved || {};
    if (atString(st.at) !== atString(c.at) || (st.model || defModel || '') !== (c.model || defModel || '')) return true;
    return REQUEST_FIELDS.some(function (f) {
      var a = numOrNull(st[f]), b = numOrNull(c[f]);
      if (b === null) return a !== null && a !== numOrNull(r[f]);
      return a !== b;
    });
  }

  /* resolvedOf is a response's tx, rx and radius, for changedSince. */
  function resolvedOf(params) {
    var p = params || {};
    return { tx: p.txHeightM, rx: p.rxHeightM, radius: p.radiusKm };
  }

  /* sameGeometry: two states ask the server the same question. */
  function sameGeometry(a, b) {
    return !!(a && b && a.at && b.at) && atString(a.at) === atString(b.at) && (a.model || '') === (b.model || '')
      && REQUEST_FIELDS.every(function (f) { return a[f] === b[f]; });
  }

  // ── Link budget and colours ──────────────────────────────────────────────

  /* budgetOf is the maximum path loss the link tolerates, in dB: power +
   * both gains − cable loss − sensitivity − environment loss, each from the
   * state, else the radio's (defaultRadio: the viewer's environment loss,
   * else the operator's values), else the shipped defaults. */
  function budgetOf(st, radio) {
    var v = budgetValues(st, radio);
    return v.power + v.txGain + v.rxGain - v.loss - v.sens - v.env;
  }

  /* operatorRadio is the operator's budget: the client config's radio
   * block and its coverage.environmentLossDb (#962). */
  function operatorRadio(cfg) {
    var out = Object.assign({}, cfg && cfg.radio);
    out.environmentLossDb = cfg && typeof cfg.environmentLossDb === 'number' && isFinite(cfg.environmentLossDb)
      ? cfg.environmentLossDb : DEFAULT_ENV_LOSS_DB;
    return out;
  }

  /* defaultRadio is the budget a link without renv starts from (#968 M3):
   * the operator's, with the viewer's environment loss (their `reach`
   * section) over the operator's when it is valid. */
  function defaultRadio(cfg, viewer) {
    var out = operatorRadio(cfg);
    var v = SETTINGS.resolve(viewer).environmentLossDb;
    if (v !== null) out.environmentLossDb = v;
    return out;
  }

  function budgetValues(st, radio) {
    var out = {};
    BUDGET_FIELDS.forEach(function (f) {
      var r = radio && typeof radio[RADIO_KEYS[f]] === 'number' ? radio[RADIO_KEYS[f]] : DEFAULT_RADIO[RADIO_KEYS[f]];
      out[f] = st && typeof st[f] === 'number' ? st[f] : r;
    });
    return out;
  }

  /* startValues (#1833) are the advanced values a panel starts with: the
   * operator's receiver height, the default model and the budget of radio
   * (the operator's, the viewer's environment loss, the owner's values
   * when they are used: create's radio()). */
  function startValues(cfg, model, radio) {
    var out = budgetValues(null, radio);
    out.rx = cfg && finiteNum(cfg.rxHeightM) ? cfg.rxHeightM : null;
    out.model = model;
    return out;
  }

  /* advancedChanged (#1833) lists the advanced fields whose value in st
   * differs from start, in ADVANCED_FIELDS order. A value set back to its
   * start is no change. */
  function advancedChanged(st, start) {
    return ADVANCED_FIELDS.filter(function (f) {
      if (f === 'model') return !!(st && st.model) && st.model !== start.model;
      return !!st && typeof st[f] === 'number' && st[f] !== start[f];
    });
  }

  /* marginClass is the class of a margin in dB; a boundary belongs to the
   * better class. 'none' below 0 dB. */
  function marginClass(m) {
    if (!(typeof m === 'number' && isFinite(m))) return 'none';
    for (var i = 0; i < CLASSES.length; i++) if (m >= CLASSES[i].min) return CLASSES[i].id;
    return 'none';
  }

  /* parseColor reads a computed CSS colour: #rgb, #rrggbb or rgb()/rgba().
   * null for anything else. */
  function parseColor(s) {
    s = String(s || '').trim();
    var m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(s);
    if (m) {
      var h = m[1];
      if (h.length === 3) h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
      return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
    }
    m = /^rgba?\(\s*([0-9.]+)[\s,]+([0-9.]+)[\s,]+([0-9.]+)/i.exec(s);
    if (m) return [Math.round(Number(m[1])), Math.round(Number(m[2])), Math.round(Number(m[3]))];
    return null;
  }

  /* themeColors reads the class colours from the CSS variables on the
   * page (getVar defaults to the document's computed style). */
  function themeColors(getVar) {
    getVar = getVar || function (name) {
      return global.getComputedStyle(global.document.documentElement).getPropertyValue(name);
    };
    var out = {};
    CLASSES.forEach(function (c) { out[c.id] = parseColor(getVar(c.cssVar)); });
    return out;
  }

  /* byteClass is the class of raster byte v at a budget: byte v is the loss
   * meta.lossBaseDb + v·meta.lossStepDb, its margin budget − loss. null for
   * meta.noData (no prediction). The byte below noData is every loss at or
   * above its value (the server clamps there), so its margin is unknown and
   * it is 'none' at every budget. */
  function byteClass(v, budget, meta) {
    var base = Number(meta && meta.lossBaseDb), step = Number(meta && meta.lossStepDb);
    var noData = meta && typeof meta.noData === 'number' ? meta.noData : 255;
    if (v === noData) return null;
    if (v === noData - 1 || !isFinite(base) || !isFinite(step)) return 'none';
    return marginClass(budget - (base + v * step));
  }

  /* buildLut is the 256-entry RGBA table of a raster, coloured by
   * byteClass; no reach, no data and the clamped byte are transparent. */
  function buildLut(budget, meta, colors) {
    var lut = new Uint8ClampedArray(256 * 4);
    for (var v = 0; v < 256; v++) {
      var c = colors && colors[byteClass(v, budget, meta)];
      if (!c) continue;
      lut[4 * v] = c[0];
      lut[4 * v + 1] = c[1];
      lut[4 * v + 2] = c[2];
      lut[4 * v + 3] = 255;
    }
    return lut;
  }

  /* paint fills an RGBA pixel buffer from the raster through the table,
   * four bytes at a time. */
  function paint(rgba, raster, lut) {
    var out = new Uint32Array(rgba.buffer, rgba.byteOffset, raster.length);
    var table = new Uint32Array(lut.buffer, lut.byteOffset, 256);
    for (var i = 0; i < raster.length; i++) out[i] = table[raster[i]];
    return rgba;
  }

  /* classShares counts the raster's pixels per class at a budget, for the
   * legend's percentages: one pass, a 256-entry histogram. */
  function classShares(raster, budget, meta) {
    var hist = new Uint32Array(256);
    for (var i = 0; i < raster.length; i++) hist[raster[i]]++;
    var out = { good: 0, marginal: 0, weak: 0, none: 0, total: 0 };
    for (var v = 0; v < 256; v++) {
      var cls = hist[v] ? byteClass(v, budget, meta) : null;
      if (!cls) continue;
      out[cls] += hist[v];
      out.total += hist[v];
    }
    return out;
  }

  // ── The owner's station (#1017 M4) ───────────────────────────────────────

  /* patternDb is the gain, relative to boresight, offDeg degrees off the
   * azimuth of an antenna with a beamwidthDeg −3 dB beam: 0 on boresight,
   * −3 dB at ±beamwidth/2, never below −PATTERN.floorDb. Any angle; it is
   * wrapped to [−180°, 180°]. */
  function patternDb(offDeg, beamwidthDeg) {
    var phi = offDeg % 360;
    if (phi > 180) phi -= 360; else if (phi < -180) phi += 360;
    var r = phi / beamwidthDeg;
    return -Math.min(12 * r * r, PATTERN.floorDb);
  }

  function finiteNum(v) { return typeof v === 'number' && isFinite(v); }

  /* stationOf reads a response's station block: the owner's stated values
   * (each only when a finite number) and, with an azimuth, the beamwidth
   * (the owner's, else the server's resolved default). null without any. */
  function stationOf(data) {
    var s = data && data.station;
    if (!s || typeof s !== 'object') return null;
    var out = {};
    ['txPowerDbm', 'antennaGainDbi', 'lossDb'].forEach(function (k) { if (finiteNum(s[k])) out[k] = s[k]; });
    if (finiteNum(s.azimuthDeg) && finiteNum(s.beamwidthDeg) && s.beamwidthDeg > 0) {
      out.azimuthDeg = s.azimuthDeg;
      out.beamwidthDeg = s.beamwidthDeg;
      out.beamwidthAssumed = s.beamwidthAssumed === true;
    }
    return Object.keys(out).length ? out : null;
  }

  /* directional: the station has a direction the pattern applies to. */
  function directional(station) {
    return !!(station && finiteNum(station.azimuthDeg) && finiteNum(station.beamwidthDeg));
  }

  /* withOwner is the radio a panel starts from (precedence: the viewer's
   * slider, then the owner, then the operator — budgetValues applies the
   * slider): radio with the station's stated values over it, unless the
   * viewer turned the owner's values off. Mutates nothing. */
  function withOwner(radio, station, useOwner) {
    var out = Object.assign({}, radio);
    if (!useOwner || !station) return out;
    ['txPowerDbm', 'antennaGainDbi', 'lossDb'].forEach(function (k) { if (finiteNum(station[k])) out[k] = station[k]; });
    return out;
  }

  /* ownerFields: the budget fields whose starting value is the owner's. */
  function ownerFields(station, useOwner) {
    var out = {};
    if (!useOwner || !station) return out;
    if (finiteNum(station.txPowerDbm)) out.power = true;
    if (finiteNum(station.antennaGainDbi)) out.txGain = true;
    if (finiteNum(station.lossDb)) out.loss = true;
    return out;
  }

  /* ownerInUse: whether the panel uses any of the owner's values now —
   * the direction, or a stated value no slider has replaced. The panel's
   * header line says so (#1093 review F3), so a phone shows it in the
   * first view. */
  function ownerInUse(station, useOwner, st) {
    if (!useOwner || !station) return false;
    if (directional(station)) return true;
    var own = ownerFields(station, useOwner);
    return Object.keys(own).some(function (f) { return !(st && typeof st[f] === 'number'); });
  }

  /* ownerOverridden: whether a slider has replaced a value the owner stated. */
  function ownerOverridden(station, useOwner, st) {
    var own = ownerFields(station, useOwner);
    return Object.keys(own).some(function (f) { return !!st && typeof st[f] === 'number'; });
  }

  function mercY(latDeg) {
    var r = latDeg * Math.PI / 180;
    return Math.log(Math.tan(Math.PI / 4 + r / 2));
  }

  /* bearingBins is the bearing bin (0.5°, 0 = north, clockwise) of each
   * pixel of a raster with meta's size and Web Mercator bounds, seen from
   * centre {lat, lon}. Mercator is conformal, so its grid angle is the
   * bearing. Built once per raster: a Uint16Array of width × height. */
  function bearingBins(meta, centre) {
    var w = meta.width, h = meta.height, b = meta.bounds;
    var bins = new Uint16Array(w * h);
    var rad = Math.PI / 180;
    var x0 = b[0][1] * rad, x1 = b[1][1] * rad, yS = mercY(b[0][0]), yN = mercY(b[1][0]);
    var xc = centre.lon * rad, yc = mercY(centre.lat);
    var dx = new Float64Array(w);
    for (var c = 0; c < w; c++) dx[c] = x0 + (c + 0.5) * (x1 - x0) / w - xc;
    var scale = BIN_COUNT / (2 * Math.PI);
    for (var r = 0, i = 0; r < h; r++) {
      var dy = yN - (r + 0.5) * (yN - yS) / h - yc;
      for (c = 0; c < w; c++, i++) {
        var a = Math.atan2(dx[c], dy);
        if (a < 0) a += 2 * Math.PI;
        var k = Math.floor(a * scale);
        bins[i] = k >= BIN_COUNT ? 0 : k;
      }
    }
    return bins;
  }

  /* binCounts counts a raster's pixels per (bearing bin, byte), once per
   * raster, as running sums: cum[k·257 + v] is the number of bin k's pixels
   * with a byte below v. A bin's pixels in a byte range are then one
   * subtraction, so the directional legend's shares take a few lookups per
   * bin on a slider move, whatever the raster's size. */
  function binCounts(raster, bins) {
    var cum = new Uint32Array(BIN_COUNT * 257);
    for (var i = 0; i < raster.length; i++) cum[bins[i] * 257 + raster[i] + 1]++;
    for (var k = 0; k < BIN_COUNT; k++) {
      for (var v = 1, o = k * 257; v <= 256; v++) cum[o + v] += cum[o + v - 1];
    }
    return cum;
  }

  // A cell's class code: 1 + its index here; 0 for no data. CLASSES' order,
  // then 'none'.
  var CLASS_IDS = ['good', 'marginal', 'weak', 'none'];
  var NONE_CODE = CLASS_IDS.length;

  function noDataOf(meta) { return meta && typeof meta.noData === 'number' ? meta.noData : 255; }

  /* rowCuts is a colour-table row in CLASSES.length numbers: at budget b,
   * byte v is CLASSES[i] for the first i with v < cuts[i], else 'none'
   * (the noData bytes aside, as in byteClass). The margin b − (base + v·step)
   * never rises with v when step ≥ 0, so each cut is a binary search over
   * the very expression byteClass evaluates: the same classes, from ~8
   * evaluations per class instead of 256 per row. null when that does not
   * hold (a negative step, a margin that is not finite): the row is then
   * classed byte by byte. */
  function rowCuts(b, meta) {
    var base = Number(meta && meta.lossBaseDb), step = Number(meta && meta.lossStepDb);
    var cuts = [], i;
    if (!isFinite(base) || !isFinite(step)) {
      for (i = 0; i < CLASSES.length; i++) cuts.push(0);
      return cuts;
    }
    if (!(step >= 0) || !isFinite(b - base) || !isFinite(b - (base + 255 * step))) return null;
    for (i = 0; i < CLASSES.length; i++) {
      var lo = 0, hi = 256, t = CLASSES[i].min;
      while (lo < hi) {
        var mid = (lo + hi) >> 1;
        if (b - (base + mid * step) >= t) lo = mid + 1; else hi = mid;
      }
      cuts.push(lo);
    }
    return cuts;
  }

  /* classWords is the RGBA word, as paint reads it, of each class code,
   * coloured as buildLut colours it (code 0 and an uncoloured class are
   * transparent). */
  function classWords(colors) {
    var px = new Uint8ClampedArray(4), word = new Uint32Array(px.buffer), out = [0];
    CLASS_IDS.forEach(function (id) {
      var c = colors && colors[id];
      px[0] = px[1] = px[2] = px[3] = 0;
      if (c) { px[0] = c[0]; px[1] = c[1]; px[2] = c[2]; px[3] = 255; }
      out.push(word[0]);
    });
    return out;
  }

  /* fillRow writes row k of a table from its cuts: one fill per class, then
   * the noData byte (no data) and the byte below it ('none'). */
  function fillRow(words, cls, k, cuts, meta, wordOf) {
    var o = k * 256, from = 0;
    for (var i = 0; i <= cuts.length; i++) {
      var to = i < cuts.length ? cuts[i] : 256;
      if (to > from) {
        words.fill(wordOf[i + 1], o + from, o + to);
        cls.fill(i + 1, o + from, o + to);
        from = to;
      }
    }
    var nd = noDataOf(meta);
    if (nd === Math.floor(nd) && nd >= 1 && nd <= 256) { words[o + nd - 1] = wordOf[NONE_CODE]; cls[o + nd - 1] = NONE_CODE; }
    if (nd === Math.floor(nd) && nd >= 0 && nd <= 255) { words[o + nd] = 0; cls[o + nd] = 0; }
  }

  /* directionalTable is the 720 × 256 colour table of a directional
   * station at a budget: row k is buildLut at budget + the pattern at bin
   * k's centre bearing, cell for cell. cls holds each cell's class code
   * (1 + its index in CLASS_IDS; 0 for no data) and cuts each row's
   * rowCuts (−1s for a row classed byte by byte). A row is keyed by its
   * cuts, so each distinct row is built once (a few dozen of the 720) and
   * copied; the last table is kept, so a repaint at the same budget,
   * pattern and colours builds nothing. */
  var lastTable = null;
  function directionalTable(budget, meta, colors, azimuthDeg, beamwidthDeg) {
    var key = [budget, azimuthDeg, beamwidthDeg, meta && meta.lossBaseDb, meta && meta.lossStepDb, noDataOf(meta), JSON.stringify(colors || null)].join('|');
    if (lastTable && lastTable.key === key) return lastTable.table;
    var n = CLASSES.length;
    var lut = new Uint8ClampedArray(BIN_COUNT * 256 * 4);
    var words = new Uint32Array(lut.buffer);
    var cls = new Uint8Array(BIN_COUNT * 256);
    var cutsAll = new Int16Array(BIN_COUNT * n).fill(-1);
    var wordOf = classWords(colors), built = {};
    for (var k = 0; k < BIN_COUNT; k++) {
      var b = budget + patternDb((k + 0.5) * 360 / BIN_COUNT - azimuthDeg, beamwidthDeg);
      var cuts = rowCuts(b, meta);
      if (cuts) cutsAll.set(cuts, k * n);
      var rowKey = cuts ? cuts.join(',') : 'b' + b;
      var first = built[rowKey];
      if (first !== undefined) {
        words.copyWithin(k * 256, first * 256, first * 256 + 256);
        cls.copyWithin(k * 256, first * 256, first * 256 + 256);
        continue;
      }
      built[rowKey] = k;
      if (cuts) { fillRow(words, cls, k, cuts, meta, wordOf); continue; }
      for (var v = 0; v < 256; v++) {
        var c = byteClass(v, b, meta), code = c ? CLASS_IDS.indexOf(c) + 1 : 0;
        cls[k * 256 + v] = code;
        words[k * 256 + v] = wordOf[code];
      }
    }
    var table = { lut: lut, cls: cls, cuts: cutsAll };
    lastTable = { key: key, table: table };
    return table;
  }

  /* paintDirectional fills an RGBA buffer through the directional table:
   * still one lookup per pixel, at (bin, byte). */
  function paintDirectional(rgba, raster, bins, lut) {
    var out = new Uint32Array(rgba.buffer, rgba.byteOffset, raster.length);
    var table = new Uint32Array(lut.buffer, lut.byteOffset, BIN_COUNT * 256);
    for (var i = 0; i < raster.length; i++) out[i] = table[(bins[i] << 8) | raster[i]];
    return rgba;
  }

  /* directionalShares is classShares from a raster's binCounts and a
   * directionalTable: per bin, one subtraction per class range from the
   * row's cuts, then the two noData bytes moved to their own class; a row
   * without cuts is summed byte by byte. */
  function directionalShares(cum, table, meta) {
    var acc = [0, 0, 0, 0, 0], n = CLASSES.length, nd = noDataOf(meta);
    var special = [];
    if (nd === Math.floor(nd) && nd >= 1 && nd <= 256) special.push(nd - 1);
    if (nd === Math.floor(nd) && nd >= 0 && nd <= 255) special.push(nd);
    for (var k = 0; k < BIN_COUNT; k++) {
      var o = k * 257, v;
      if (!cum[o + 256]) continue;
      if (table.cuts[k * n] < 0) {
        for (v = 0; v < 256; v++) acc[table.cls[k * 256 + v]] += cum[o + v + 1] - cum[o + v];
        continue;
      }
      var from = 0, i;
      for (i = 0; i <= n; i++) {
        var to = i < n ? table.cuts[k * n + i] : 256;
        acc[i + 1] += cum[o + to] - cum[o + from];
        from = to;
      }
      for (var s = 0; s < special.length; s++) {
        v = special[s];
        var cnt = cum[o + v + 1] - cum[o + v];
        if (!cnt) continue;
        for (i = 0; i < n && v >= table.cuts[k * n + i]; i++) { /* the range v was summed in */ }
        acc[i + 1] -= cnt;
        acc[table.cls[k * 256 + v]] += cnt;
      }
    }
    var out = { good: acc[1], marginal: acc[2], weak: acc[3], none: acc[4], total: 0 };
    out.total = out.good + out.marginal + out.weak + out.none;
    return out;
  }

  /* recolourPixels paints rgba from the raster at a budget and returns the
   * legend's class shares. dir, for a directional station, is {bins, cum,
   * azimuthDeg, beamwidthDeg}: the raster's bearing bins and binCounts,
   * built once per raster, so a budget change builds only the table. */
  function recolourPixels(rgba, raster, budget, meta, colors, dir) {
    if (!dir) {
      paint(rgba, raster, buildLut(budget, meta, colors));
      return classShares(raster, budget, meta);
    }
    var t = directionalTable(budget, meta, colors, dir.azimuthDeg, dir.beamwidthDeg);
    paintDirectional(rgba, raster, dir.bins, t.lut);
    return directionalShares(dir.cum, t, meta);
  }

  /* directionText describes a directional station for the panel. */
  function directionText(station) {
    if (!directional(station)) return '';
    return 'Owner\'s antenna points ' + Math.round(station.azimuthDeg) + '° with a ' + Math.round(station.beamwidthDeg) + '° beam'
      + (station.beamwidthAssumed ? ' (assumed for its type)' : '') + '; the colours and the list follow its pattern.';
  }

  // ── Nodes in reach ───────────────────────────────────────────────────────

  /* nodeHref is a listed node's page; null for anything but a 64-hex key. */
  function nodeHref(pk) {
    var k = String(pk || '').toLowerCase();
    return PUBKEY_RE.test(k) ? '#/nodes/' + k : null;
  }

  /* reachRows is the server's list at a budget, in its order (lowest loss
   * first, so a budget change never reorders it): each node with its
   * margin and class. Entries without a valid key or a finite loss are
   * dropped. station (#1017 M4): a directional station adds its pattern
   * toward each node's bearingDeg to the margin; the order stays. */
  function reachRows(reach, budget, station) {
    var nodes = reach && Array.isArray(reach.nodes) ? reach.nodes : [];
    var out = [];
    for (var i = 0; i < nodes.length; i++) {
      var n = nodes[i] || {};
      var loss = typeof n.lossDb === 'number' ? n.lossDb : NaN;
      if (!nodeHref(n.pubkey) || !isFinite(loss)) continue;
      var margin = budget - loss;
      if (directional(station) && finiteNum(n.bearingDeg)) margin += patternDb(n.bearingDeg - station.azimuthDeg, station.beamwidthDeg);
      out.push({ pubkey: String(n.pubkey).toLowerCase(), name: typeof n.name === 'string' ? n.name : '', role: String(n.role || ''),
        distanceKm: Number(n.distanceKm), heightM: Number(n.heightM), lossDb: loss, margin: margin, cls: marginClass(margin) });
    }
    return out;
  }

  /* reachCounts counts reachRows per class. */
  function reachCounts(rows) {
    var out = { good: 0, marginal: 0, weak: 0, none: 0 };
    for (var i = 0; i < rows.length; i++) out[rows[i].cls]++;
    return out;
  }

  /* listShows: whether the list filter shows a node of class cls. "all"
   * is every node in reach; below 0 dB is never listed. */
  function listShows(filter, cls) {
    if (!filter || cls === 'none') return false;
    return filter === 'all' || filter === cls;
  }

  function signedDb(m) { return (m >= 0 ? '+' : '−') + Math.abs(m).toFixed(0) + ' dB'; }

  /* reachNote is the line under the list: how many of the listed nodes
   * are in reach at the budget the rows were made at, and what the list
   * leaves out (below 0 dB, past its bound, without terrain). The server
   * leaves hidden nodes out of every count, and nothing here counts them:
   * a count of hidden nodes would place one. */
  function reachNote(reach, rows, counts, filter, shown) {
    var inReach = counts.good + counts.marginal + counts.weak;
    var note = [inReach ? inReach + ' of ' + rows.length + ' repeaters and rooms in the radius are in reach'
      : (rows.length ? 'None of the ' + rows.length + ' repeaters and rooms in the radius is in reach' : 'No repeater or room with a position in the radius')];
    if (counts.none) note.push(counts.none + ' below 0 dB');
    var o = Number(reach && reach.omitted);
    if (o > 0) note.push(o + ' more beyond the list');
    var nt = Number(reach && reach.noTerrain);
    if (nt > 0) note.push(nt + ' without terrain data');
    if (filter && !shown && inReach === 0) note.push('nothing to list');
    return note.join(' · ') + '.';
  }

  // ── Gates ────────────────────────────────────────────────────────────────

  function offered(cfg) { return !!(cfg && cfg.enabled === true); }

  /* hasFix: both coordinates present, in range, and not the 0,0 no-lock
   * sentinel (the node-detail rule, terrain-profile.js). */
  function hasFix(node) {
    if (!node || node.lat === null || node.lat === undefined || node.lat === ''
      || node.lon === null || node.lon === undefined || node.lon === '') return false;
    var lat = Number(node.lat), lon = Number(node.lon);
    if (!isFinite(lat) || !isFinite(lon) || lat < -90 || lat > 90 || lon < -180 || lon > 180) return false;
    return !(lat === 0 && lon === 0);
  }

  /* nodeEntryHash is node detail's link: the Map page with the reach of
   * this node. null means "offer nothing". */
  function nodeEntryHash(node, cfg) {
    if (!offered(cfg) || !hasFix(node)) return null;
    var pk = String(node.public_key || '').toLowerCase();
    if (!PUBKEY_RE.test(pk)) return null;
    return '#/map?' + HASH_PARAM + '=' + pk;
  }

  /* nodeEntryAction is the node-detail chip, built as DOM. */
  function nodeEntryAction(node, cfg) {
    var href = nodeEntryHash(node, cfg);
    if (!href) return null;
    var a = el('a', 'btn-primary node-action-chip');
    a.setAttribute('href', href);
    a.setAttribute('data-testid', 'node-predicted-reach');
    a.setAttribute('title', 'Predicted reach: where this node is predicted to be heard, from the terrain. A prediction, not a measurement.');
    var icon = el('span', 'node-terrain-icon');
    icon.setAttribute('aria-hidden', 'true');
    // Static markup, no interpolation: the Phosphor sprite icon.
    icon.innerHTML = '<svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-broadcast"/></svg>';
    a.appendChild(icon);
    a.appendChild(el('span', null, 'Predicted reach'));
    return a;
  }

  // ── Messages ─────────────────────────────────────────────────────────────

  /* refusal is the panel's words for a failed request: a status and the
   * server's fixed error. Nothing from the body is shown verbatim except
   * the radius limit, as a number. */
  function refusal(status, body, retryAfter, cfg) {
    var err = body && typeof body.error === 'string' ? body.error : '';
    var wait = Number(retryAfter);
    var later = isFinite(wait) && wait > 0 ? ' Try again in ' + Math.ceil(wait) + ' s.' : ' Try again shortly.';
    if (status === 400 && err === 'radius too large') {
      var lim = Number(body.maxRadiusKm);
      return 'The radius is limited to ' + (isFinite(lim) ? lim : '?') + ' km on this server.';
    }
    if (status === 400 && err === 'point not covered') {
      return cfg && cfg.fill ? 'No terrain data there. Pick a point in Denmark or near it.' : 'No terrain data there. Pick a point in Denmark.';
    }
    if (status === 404) return 'That node is unknown, hidden or has no position.';
    if (status === 429) return 'Too many new predictions from here.' + later;
    if (status === 503) return 'The server is busy predicting another reach.' + later;
    if (status === 504) return 'The terrain data timed out. The tiles that arrived are kept, so trying again is faster.';
    if (status === 502) return 'The terrain data is unavailable right now.';
    return 'The prediction failed.';
  }

  function fmt(v, places) { return Number(v).toFixed(places); }

  /* fillShortCredit is the Copernicus credit line of a reach that used
   * the fill. The server's short credit says "Outside Denmark"; without
   * DHM the fill is the terrain everywhere, so it names the dataset and
   * its licence alone (the marks the credit walker links). */
  function fillShortCredit(cfg) {
    var fc = cfg && cfg.fill;
    if (!fc) return '';
    return cfg.dhm ? String(fc.credit || '') : 'Terrain: ' + fc.datasetName + ' (' + fc.licenseName + ')';
  }

  // ── Controller ───────────────────────────────────────────────────────────

  var CanvasOverlay = null;

  /* canvasOverlay is an L.imageOverlay drawn on a canvas, so recolouring
   * is a putImageData on the same element: no encode, no request. */
  function canvasOverlay(L, canvas, bounds, opts) {
    if (!CanvasOverlay) {
      CanvasOverlay = L.ImageOverlay.extend({
        _initImage: function () {
          var img = this._image = this._url;
          L.DomUtil.addClass(img, 'leaflet-image-layer');
          if (this._zoomAnimated) L.DomUtil.addClass(img, 'leaflet-zoom-animated');
          if (this.options.className) L.DomUtil.addClass(img, this.options.className);
          img.onselectstart = L.Util.falseFn;
          img.onmousemove = L.Util.falseFn;
        }
      });
    }
    return new CanvasOverlay(canvas, bounds, opts);
  }

  function storage() {
    try { return global.localStorage || null; } catch (_) { return null; }
  }

  /* create builds the tool. opts: map, mount (the map's wrapper), cfg (the
   * client config's coverage block), dhm (its dhm block, for the credit),
   * resolveNode(pubkey) → {name, lat, lon}, fetchFn (tests), onArm and
   * onOpen (the host puts its other map tools away), linkMove(move) (the
   * host runs a link's fit without saving it as the viewer's view),
   * viewerSettings() → the viewer's `reach` section (#968 M3), read each
   * time the budget is used so a customizer change applies. */
  function create(opts) {
    var map = opts.map, L = global.L, cfg = opts.cfg || {};
    function viewer() { return opts.viewerSettings ? opts.viewerSettings() : null; }
    // #1017 M4: the owner's values are on unless this viewer turned them
    // off (remembered per browser, like the opacity).
    var useOwner = true;
    try { useOwner = !(storage() && storage().getItem(OWNER_KEY) === '0'); } catch (_) { /* on */ }
    /* station is the owner's station of the current response, when the
     * viewer uses the owner's values. */
    function station() { return useOwner ? stationOf(data) : null; }
    function radio() { return withOwner(defaultRadio(cfg, viewer()), stationOf(data), useOwner); }
    // The bearing bins and histogram of the current raster: built once per
    // raster, only for a directional station, dropped with the raster.
    var dirFor = null, dirBins = null, dirCum = null, binBuilds = 0;
    var fetchFn = opts.fetchFn || (global.fetch ? global.fetch.bind(global) : null);
    var state = null, armed = false, panel = null, ui = {}, btn = null, hint = null;
    var overlay = null, canvas = null, centreDot = null, raster = null, meta = null, data = null;
    var generation = 0, aborter = null, hashTimer = null, fitPending = false;
    // #1778: calc is the last good result ({st, resolved}, changedSince;
    // data and status, the body and status line it was shown with),
    // running the state of the request on its way, badFields the request
    // fields whose text is not a value, retryUntil the end of a refusal's
    // Retry-After (Date.now ms; 0 for none) and retryTimer its countdown.
    var calc = null, running = null, badFields = {}, retryUntil = 0, retryTimer = null;
    var opacity = DEFAULT_OPACITY;
    try {
      var saved = Number(storage() && storage().getItem(OPACITY_KEY));
      if (saved >= 0.1 && saved <= 1) opacity = saved;
    } catch (_) { /* the default stands */ }

    function buildToggle() {
      if (!opts.mount || btn) return;
      btn = el('button', 'map-reach-toggle');
      btn.type = 'button';
      btn.setAttribute('data-testid', 'map-reach-toggle');
      btn.setAttribute('aria-pressed', 'false');
      btn.setAttribute('aria-label', 'Predicted reach');
      btn.title = 'Predicted reach — where a radio here is predicted to be heard';
      // Static markup, no interpolation.
      btn.innerHTML = '<svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-broadcast"/></svg>';
      btn.addEventListener('click', function () { if (armed) disarm(); else arm(); });
      opts.mount.appendChild(btn);
      hint = el('div', 'map-profile-hint reach-hint');
      hint.setAttribute('data-testid', 'reach-hint');
      hint.setAttribute('role', 'status');
      hint.hidden = true;
      opts.mount.appendChild(hint);
    }

    function syncButton() {
      if (!btn) return;
      btn.classList.toggle('active', armed);
      btn.setAttribute('aria-pressed', armed ? 'true' : 'false');
    }

    function showHint(text, isError) {
      if (!hint) return;
      hint.textContent = text;
      hint.classList.toggle('is-error', !!isError);
      hint.hidden = false;
    }

    function arm() {
      if (armed || !map) return;
      if (opts.onArm) opts.onArm();
      armed = true;
      map.getContainer().classList.add('reach-picking');
      map.on('click', onMapClick);
      syncButton();
      showHint('Click the map where the radio is. Escape cancels.');
    }

    function disarm() {
      if (!armed) return;
      armed = false;
      if (map) {
        map.off('click', onMapClick);
        map.getContainer().classList.remove('reach-picking');
      }
      if (hint) hint.hidden = true;
      syncButton();
    }

    function onMapClick(e) {
      if (!armed || !e || !e.latlng) return;
      disarm();
      var at = parseAt(round(e.latlng.lat, 5) + ',' + round(e.latlng.lng, 5));
      if (at) open(Object.assign({}, state || {}, { at: at }));
    }

    function onKey(e) {
      if (e.key !== 'Escape') return;
      if (armed) disarm();
    }

    // ── Panel ──

    /* field adds a row: the label, the value, the control (kind: number,
     * range or select) and its "i" (#1833: a button that shows help, the
     * field's HELP text, under the row). f names it in ui. */
    function field(parent, f, label, unit, kind, testid, help) {
      var row = el('div', 'reach-field');
      var lab = el('label', 'reach-field-label', label);
      lab.setAttribute('for', testid);
      row.appendChild(lab);
      var tip = el('button', 'reach-help');
      tip.type = 'button';
      tip.setAttribute('data-testid', testid + '-help');
      tip.setAttribute('aria-label', 'About ' + label);
      tip.setAttribute('aria-expanded', 'false');
      tip.setAttribute('aria-controls', testid + '-help-text');
      tip.appendChild(el('span', 'reach-help-mark', 'i')).setAttribute('aria-hidden', 'true');
      var out = el('span', 'reach-field-value');
      out.setAttribute('data-testid', testid + '-value');
      row.appendChild(out);
      var input = el(kind === 'select' ? 'select' : 'input', 'reach-input');
      if (kind !== 'select') {
        var b = BOUNDS[f];
        input.type = kind;
        input.min = String(f === 'radius' ? 1 : b[0]);
        input.max = String(f === 'radius' ? (cfg.maxRadiusKm || b[1]) : b[1]);
        input.step = kind === 'range' ? '1' : '0.5';
      }
      input.setAttribute('id', testid);
      input.setAttribute('data-testid', testid);
      input.setAttribute('aria-label', label + (unit ? ' (' + unit + ')' : ''));
      row.appendChild(input);
      row.appendChild(tip); // after the control: the tab order follows the row
      var text = el('p', 'reach-help-text', help);
      text.setAttribute('id', testid + '-help-text');
      text.setAttribute('data-testid', testid + '-help-text');
      text.hidden = true;
      row.appendChild(text);
      tip.addEventListener('click', function () {
        text.hidden = !text.hidden;
        tip.setAttribute('aria-expanded', text.hidden ? 'false' : 'true');
      });
      parent.appendChild(row);
      ui[f] = input;
      ui[f + 'Out'] = out;
      ui[f + 'Unit'] = unit;
      ui[f + 'Label'] = label;
      return input;
    }

    function buildPanel() {
      if (panel) return;
      panel = el('section', 'reach-panel');
      panel.setAttribute('data-testid', 'reach-panel');
      panel.setAttribute('aria-label', 'Predicted reach');
      var head = el('div', 'reach-head');
      head.appendChild(el('h2', 'reach-title', 'Predicted reach'));
      var close = el('button', 'reach-close', '×');
      close.type = 'button';
      close.setAttribute('aria-label', 'Close predicted reach');
      close.setAttribute('data-testid', 'reach-close');
      close.addEventListener('click', function () { closePanel(); });
      head.appendChild(close);
      panel.appendChild(head);

      ui.centre = el('p', 'reach-centre');
      ui.centre.setAttribute('data-testid', 'reach-centre');
      panel.appendChild(ui.centre);
      ui.status = el('p', 'reach-status');
      ui.status.setAttribute('data-testid', 'reach-status');
      ui.status.setAttribute('role', 'status');
      panel.appendChild(ui.status);

      ui.legend = el('div', 'reach-legend');
      ui.legend.setAttribute('data-testid', 'reach-legend');
      CLASSES.forEach(function (c) {
        var row = el('div', 'reach-legend-row');
        row.setAttribute('data-class', c.id);
        var sw = el('span', 'reach-swatch reach-swatch-' + c.id);
        sw.setAttribute('aria-hidden', 'true');
        row.appendChild(sw);
        row.appendChild(el('span', 'reach-legend-label', c.label + ' — ' + c.words + ' (' + c.range + ')'));
        var pct = el('span', 'reach-legend-pct');
        pct.setAttribute('data-testid', 'reach-share-' + c.id);
        row.appendChild(pct);
        ui.legend.appendChild(row);
      });
      ui.legend.appendChild(el('p', 'reach-legend-note', 'Uncoloured: below 0 dB margin, outside the radius, or no terrain data.'));
      panel.appendChild(ui.legend);
      buildNodeSection();

      var geo = el('fieldset', 'reach-group');
      ui.geoLegend = el('legend', null, 'Geometry');
      geo.appendChild(ui.geoLegend);
      // #1833: the simple view, antenna height, radius and Calculate; the
      // other fields fold out under Advanced below.
      field(geo, 'tx', 'Antenna height', 'm', 'number', 'reach-tx', HELP.tx);
      field(geo, 'radius', 'Radius', 'km', 'number', 'reach-radius', HELP.radius);
      ui.adv = el('details', 'reach-advanced');
      ui.adv.setAttribute('data-testid', 'reach-advanced');
      ui.adv.open = false; // closed, also for a link with its own values
      ui.advSummary = el('summary', 'reach-advanced-summary', 'Advanced');
      ui.advSummary.setAttribute('data-testid', 'reach-advanced-summary');
      ui.advCount = el('span', 'reach-advanced-count');
      ui.advCount.setAttribute('data-testid', 'reach-advanced-count');
      ui.advSummary.appendChild(ui.advCount);
      ui.adv.appendChild(ui.advSummary);
      var advGeo = el('fieldset', 'reach-group');
      ui.advGeoLegend = el('legend', null, 'Receiver and model');
      advGeo.appendChild(ui.advGeoLegend);
      field(advGeo, 'rx', 'Receiver height', 'm', 'number', 'reach-rx', HELP.rx);
      REQUEST_FIELDS.forEach(function (f) {
        ui[f].addEventListener('input', onGeometryInput);
        ui[f].addEventListener('keydown', onGeometryKey);
        ui[f].setAttribute('enterkeyhint', 'go'); // a phone's keyboard shows Go; Enter calculates
      });
      // modelSelect, not model: ui.model is the model's description line.
      field(advGeo, 'modelSelect', 'Model', '', 'select', 'reach-model-select', HELP.model);
      ui.modelSelect.classList.add('reach-model-select');
      ui.modelSelect.setAttribute('aria-label', 'Propagation model');
      offeredModels().forEach(function (m) {
        var o = el('option', null, MODELS[m]);
        o.value = m;
        ui.modelSelect.appendChild(o);
      });
      ui.modelSelect.addEventListener('change', onModelChange);
      ui.freqUsed = el('p', 'reach-freq-used');
      ui.freqUsed.setAttribute('data-testid', 'reach-freq-used');
      geo.appendChild(ui.freqUsed);
      // #1778: the button and, beside it, why it is off or what it would do.
      var crow = el('div', 'reach-calc-row');
      ui.calc = el('button', 'reach-calc', 'Calculate');
      ui.calc.type = 'button';
      ui.calc.setAttribute('data-testid', 'reach-calculate');
      ui.calc.setAttribute('aria-describedby', 'reach-calc-note');
      ui.calc.addEventListener('click', onCalculate);
      crow.appendChild(ui.calc);
      ui.calcNote = el('p', 'reach-calc-note');
      ui.calcNote.setAttribute('id', 'reach-calc-note');
      ui.calcNote.setAttribute('data-testid', 'reach-calc-note');
      crow.appendChild(ui.calcNote);
      geo.appendChild(crow);
      panel.appendChild(geo);

      var bud = el('fieldset', 'reach-group');
      bud.appendChild(el('legend', null, 'Link budget — instant'));
      field(bud, 'power', 'TX power', 'dBm', 'range', 'reach-power', HELP.power);
      field(bud, 'txGain', 'TX antenna gain', 'dBi', 'range', 'reach-txgain', HELP.txGain);
      field(bud, 'rxGain', 'RX antenna gain', 'dBi', 'range', 'reach-rxgain', HELP.rxGain);
      field(bud, 'loss', 'Cable loss', 'dB', 'range', 'reach-loss', HELP.loss);
      field(bud, 'sens', 'Sensitivity', 'dBm', 'range', 'reach-sens', HELP.sens);
      field(bud, 'env', 'Environment loss', 'dB', 'range', 'reach-env', HELP.env);
      var envHint = el('p', 'reach-field-hint', 'Buildings, trees and other clutter the terrain model does not include. ');
      envHint.setAttribute('data-testid', 'reach-env-hint');
      ui.envReset = el('button', 'reach-env-reset', 'Reset');
      ui.envReset.type = 'button';
      ui.envReset.setAttribute('data-testid', 'reach-env-reset');
      ui.envReset.addEventListener('click', onEnvReset);
      envHint.appendChild(ui.envReset);
      bud.appendChild(envHint);
      BUDGET_FIELDS.forEach(function (f) { ui[f].addEventListener('input', onBudgetInput); });
      BUDGET_FIELDS.forEach(function (f) { guardRangeTouch(ui[f], f); });
      // #1017 M4: the owner's station, shown only when the response has one.
      // #1833: outside Advanced, so a phone sees whose values are in use.
      ui.owner = el('div', 'reach-owner');
      ui.owner.setAttribute('data-testid', 'reach-owner');
      ui.owner.hidden = true;
      var orow = el('label', 'reach-owner-toggle');
      ui.ownerToggle = el('input');
      ui.ownerToggle.type = 'checkbox';
      ui.ownerToggle.setAttribute('data-testid', 'reach-owner-toggle');
      ui.ownerToggle.addEventListener('change', onOwnerToggle);
      orow.appendChild(ui.ownerToggle);
      orow.appendChild(el('span', null, 'Use the owner\'s values for this node'));
      ui.owner.appendChild(orow);
      ui.ownerReset = el('button', 'reach-owner-reset', 'Reset to the owner\'s values');
      ui.ownerReset.type = 'button';
      ui.ownerReset.setAttribute('data-testid', 'reach-owner-reset');
      ui.ownerReset.addEventListener('click', onOwnerReset);
      ui.owner.appendChild(ui.ownerReset);
      ui.direction = el('p', 'reach-field-hint');
      ui.direction.setAttribute('data-testid', 'reach-direction');
      ui.owner.appendChild(ui.direction);
      panel.appendChild(ui.owner);
      ui.budget = el('p', 'reach-budget');
      ui.budget.setAttribute('data-testid', 'reach-budget');
      bud.appendChild(ui.budget);
      // The instant budget first; the receiver and the model need Calculate.
      ui.adv.appendChild(bud);
      ui.adv.appendChild(advGeo);
      // #1833: one button back to the values the panel starts with.
      ui.advReset = el('button', 'reach-advanced-reset', 'Reset advanced settings');
      ui.advReset.type = 'button';
      ui.advReset.setAttribute('data-testid', 'reach-advanced-reset');
      ui.advReset.addEventListener('click', onAdvancedReset);
      ui.adv.appendChild(ui.advReset);
      panel.appendChild(ui.adv);

      var op = el('label', 'reach-field');
      op.appendChild(el('span', 'reach-field-label', 'Opacity'));
      ui.opacity = el('input', 'reach-input');
      ui.opacity.type = 'range';
      ui.opacity.min = '0.1';
      ui.opacity.max = '1';
      ui.opacity.step = '0.05';
      ui.opacity.value = String(opacity);
      ui.opacity.setAttribute('data-testid', 'reach-opacity');
      ui.opacity.setAttribute('aria-label', 'Layer opacity');
      ui.opacity.addEventListener('input', function () {
        opacity = Number(ui.opacity.value);
        if (overlay) overlay.setOpacity(opacity);
        try { storage() && storage().setItem(OPACITY_KEY, String(opacity)); } catch (_) { /* per-viewer only */ }
      });
      guardRangeTouch(ui.opacity, 'opacity');
      op.appendChild(ui.opacity);
      panel.appendChild(op);

      ui.model = el('p', 'reach-model');
      ui.model.setAttribute('data-testid', 'reach-model');
      panel.appendChild(ui.model);
      ui.credit = el('div', 'reach-credit');
      ui.credit.setAttribute('data-testid', 'reach-credit');
      panel.appendChild(ui.credit);
      opts.mount.appendChild(panel);
    }

    /* offeredModels: the server's models we know how to name. */
    function offeredModels() {
      var list = Array.isArray(cfg.models) && cfg.models.length ? cfg.models : ['bullington', 'delta'];
      return list.filter(function (m) { return Object.prototype.hasOwnProperty.call(MODELS, m); });
    }

    function defaultModel() {
      return Object.prototype.hasOwnProperty.call(MODELS, cfg.model) ? cfg.model : 'delta';
    }

    function onModelChange() {
      var v = ui.modelSelect.value;
      if (!state || !Object.prototype.hasOwnProperty.call(MODELS, v)) return;
      if (v === defaultModel()) delete state.model; else state.model = v;
      writeHash();
      syncAdvanced();
      syncCalc();
    }

    /* The nodes-in-reach section: class chips that open the list, a note,
     * and the list itself, filled per response (fillNodeList) and
     * recoloured in place (syncNodeList). */
    function buildNodeSection() {
      ui.nodes = el('section', 'reach-nir');
      ui.nodes.setAttribute('data-testid', 'reach-nir');
      ui.nodes.setAttribute('aria-label', 'Nodes in reach');
      ui.nodes.appendChild(el('h3', 'reach-nir-title', 'Nodes in reach'));
      var chips = el('div', 'reach-nir-chips');
      chips.setAttribute('role', 'group');
      chips.setAttribute('aria-label', 'List the nodes in reach by class');
      ui.chips = {};
      CLASSES.concat([{ id: 'all', label: 'All' }]).forEach(function (c) {
        var b = el('button', 'reach-nir-chip');
        b.type = 'button';
        b.setAttribute('data-class', c.id);
        b.setAttribute('data-testid', 'reach-nir-' + c.id);
        b.setAttribute('aria-pressed', 'false');
        if (c.id !== 'all') {
          var sw = el('span', 'reach-swatch reach-swatch-' + c.id);
          sw.setAttribute('aria-hidden', 'true');
          b.appendChild(sw);
        }
        b.appendChild(el('span', 'reach-nir-chip-label', c.label));
        var n = el('span', 'reach-nir-count');
        n.setAttribute('data-testid', 'reach-nir-count-' + c.id);
        b.appendChild(n);
        b.addEventListener('click', function () { onChip(c.id); });
        chips.appendChild(b);
        ui.chips[c.id] = { btn: b, count: n };
      });
      ui.nodes.appendChild(chips);
      ui.nodesNote = el('p', 'reach-nir-note');
      ui.nodesNote.setAttribute('data-testid', 'reach-nir-note');
      ui.nodes.appendChild(ui.nodesNote);
      ui.nodesList = el('ol', 'reach-nir-list');
      ui.nodesList.setAttribute('data-testid', 'reach-nir-list');
      ui.nodesList.hidden = true;
      ui.nodes.appendChild(ui.nodesList);
      ui.nodes.hidden = true;
      panel.appendChild(ui.nodes);
    }

    function onChip(id) {
      if (!state) return;
      if (state.list === id) delete state.list; else state.list = id;
      syncNodeList();
      writeHash();
    }

    /* fillNodeList builds one item per listed node of the response, in the
     * server's order. Only DOM: the name and the key go through
     * textContent and a checked href. */
    function fillNodeList() {
      if (!ui.nodesList) return;
      ui.nodesList.textContent = '';
      ui.nodeItems = [];
      var reach = data && data.reach;
      ui.nodes.hidden = !data;
      if (!reach) return;
      reachRows(reach, 0).forEach(function (r) {
        var li = el('li', 'reach-nir-item');
        li.setAttribute('data-testid', 'reach-nir-item');
        var sw = el('span', 'reach-swatch');
        sw.setAttribute('aria-hidden', 'true');
        li.appendChild(sw);
        var a = el('a', 'reach-nir-link', r.name || (r.pubkey.slice(0, 8) + '…'));
        // reachRows kept only keys nodeHref accepts: '#/nodes/' + 64 hex.
        var href = nodeHref(r.pubkey);
        a.setAttribute('href', href);
        li.appendChild(a);
        var meta = [r.role, isFinite(r.distanceKm) ? r.distanceKm.toFixed(1) + ' km' : '', isFinite(r.heightM) ? r.heightM + ' m mast' : '']
          .filter(Boolean).join(' · ');
        li.appendChild(el('span', 'reach-nir-meta', meta));
        var m = el('span', 'reach-nir-margin');
        li.appendChild(m);
        ui.nodesList.appendChild(li);
        ui.nodeItems.push({ li: li, swatch: sw, margin: m });
      });
    }

    /* syncNodeList recounts and recolours the list at the current budget:
     * text, classes and visibility of the existing items, no rebuild. */
    function syncNodeList() {
      if (!ui.nodes || !state) return;
      var reach = data && data.reach;
      if (!data) { ui.nodes.hidden = true; return; }
      ui.nodes.hidden = false;
      if (!reach) {
        Object.keys(ui.chips).forEach(function (k) { ui.chips[k].btn.hidden = true; });
        ui.nodesNote.textContent = 'Nodes in reach are not available for this prediction yet. Try again in a few minutes.';
        ui.nodesList.hidden = true;
        return;
      }
      var rows = reachRows(reach, budgetOf(state, radio()), station());
      var counts = reachCounts(rows);
      var inReach = counts.good + counts.marginal + counts.weak;
      Object.keys(ui.chips).forEach(function (k) {
        var c = ui.chips[k];
        c.btn.hidden = false;
        c.count.textContent = String(k === 'all' ? inReach : counts[k]);
        c.btn.setAttribute('aria-pressed', state.list === k ? 'true' : 'false');
        c.btn.classList.toggle('active', state.list === k);
      });
      var shown = 0;
      for (var i = 0; i < rows.length && i < ui.nodeItems.length; i++) {
        var it = ui.nodeItems[i], r = rows[i];
        it.li.setAttribute('data-class', r.cls);
        it.swatch.className = 'reach-swatch reach-swatch-' + r.cls;
        it.margin.textContent = signedDb(r.margin);
        it.li.hidden = !listShows(state.list, r.cls);
        if (!it.li.hidden) shown++;
      }
      ui.nodesList.hidden = !shown;
      ui.nodesNote.textContent = reachNote(reach, rows, counts, state.list, shown);
    }

    function setStatus(text, isError) {
      if (!ui.status) return;
      ui.status.textContent = text || '';
      ui.status.hidden = !text;
      ui.status.classList.toggle('is-error', !!isError);
    }

    /* syncInputs shows the state, or what the server resolved for a field
     * the state leaves to it. */
    function syncInputs() {
      if (!panel || !state) return;
      var p = data && data.params;
      var resolved = { tx: p && p.txHeightM, rx: p && p.rxHeightM, radius: p && p.radiusKm };
      var before = { tx: null, rx: cfg.rxHeightM, radius: cfg.radiusKm };
      if (!p) resolved = before;
      // A result asked with a value the state now leaves to the server (the
      // advanced reset, #1833) resolved that value, not the server's own.
      var asked = calc && calc.data === data ? calc.st : null;
      REQUEST_FIELDS.forEach(function (f) {
        var v = typeof state[f] === 'number' ? state[f]
          : asked && typeof asked[f] === 'number' ? before[f] : resolved[f];
        if (global.document.activeElement === ui[f]) return;
        ui[f].value = v === null || v === undefined ? '' : String(v);
        delete badFields[f];
        ui[f].classList.toggle('is-invalid', false);
      });
      ui.freqUsed.textContent = p && typeof p.freqMHz === 'number'
        ? 'Frequency ' + fmt(p.freqMHz, 3) + ' MHz' + (p.freqSource ? ' (' + p.freqSource + ')' : '')
        : '';
      var r = radio();
      var bv = budgetValues(state, r);
      var fromOwner = ownerFields(stationOf(data), useOwner);
      BUDGET_FIELDS.forEach(function (f) {
        if (global.document.activeElement !== ui[f]) ui[f].value = String(bv[f]);
        // A value the slider has not moved, and the owner stated, is marked.
        var own = fromOwner[f] && typeof state[f] !== 'number';
        // The owner's values are on a 0.1 grid: shown as stated.
        ui[f + 'Out'].textContent = fmt(bv[f], own && bv[f] % 1 ? 1 : 0) + ' ' + ui[f + 'Unit'] + (own ? ' (owner)' : '');
        ui[f + 'Out'].classList.toggle('is-owner', !!own);
      });
      var st = stationOf(data);
      ui.owner.hidden = !st;
      ui.ownerToggle.checked = useOwner;
      ui.direction.textContent = useOwner ? directionText(st) : '';
      ui.direction.hidden = !ui.direction.textContent;
      ui.budget.textContent = 'Maximum path loss ' + fmt(budgetOf(state, r), 0) + ' dB';
      ui.envReset.disabled = typeof state.env !== 'number';
      ui.ownerReset.disabled = !ownerOverridden(stationOf(data), useOwner, state);
      // Whose value the reset returns to: the viewer's default, else the
      // server's.
      ui.envReset.setAttribute('aria-label', 'Reset the environment loss to '
        + (SETTINGS.resolve(viewer()).environmentLossDb !== null ? 'your default, ' : 'the server default, ')
        + fmt(r.environmentLossDb, 0) + ' dB');
      if (ui.modelSelect && global.document.activeElement !== ui.modelSelect) ui.modelSelect.value = state.model || defaultModel();
      syncAdvanced();
      syncCalc();
    }

    // ── Calculate (#1778) ──

    var NOT_CALCULATED = 'Settings changed, not calculated yet.';

    function retryLeft() {
      var ms = retryUntil - Date.now();
      return ms > 0 ? Math.ceil(ms / 1000) : 0;
    }

    function badList() { return REQUEST_FIELDS.filter(function (f) { return badFields[f]; }); }

    /* canCalculate: something to calculate, nothing running or waiting,
     * and every field a value. A failed attempt never becomes calc, so its
     * values still differ from it. */
    function canCalculate() {
      return !!state && !running && !retryLeft() && !badList().length && changedSince(state, calc, defaultModel());
    }

    function setText(e, text) { if (e.textContent !== text) e.textContent = text; }

    /* syncCalc shows the button and its note. The countdown is the
     * button's text only: the live status region is never written by it. */
    function syncCalc() {
      if (!ui.calc) return;
      var left = retryLeft(), bad = badList();
      setText(ui.calc, running ? 'Calculating…' : left ? 'Calculate in ' + left + ' s' : 'Calculate');
      ui.calc.setAttribute('aria-disabled', canCalculate() ? 'false' : 'true');
      var note = '';
      if (bad.length) {
        note = bad.map(function (f) {
          return ui[f + 'Label'] + ': enter a number from ' + ui[f].min + ' to ' + ui[f].max + ' ' + ui[f + 'Unit'] + '.';
        }).join(' ');
      } else if (state && (running ? changedSince(state, { st: running }, defaultModel())
        : raster && changedSince(state, calc, defaultModel()))) {
        note = NOT_CALCULATED;
      }
      setText(ui.calcNote, note);
      ui.calcNote.hidden = !note;
      // On a phone the button is below the keyboard while a field is typed
      // in, so the group's own heading says it too.
      setText(ui.geoLegend, note === NOT_CALCULATED ? 'Geometry (not calculated yet)' : 'Geometry');
      setText(ui.advGeoLegend, note === NOT_CALCULATED ? 'Receiver and model (not calculated yet)' : 'Receiver and model');
    }

    function onCalculate() {
      if (canCalculate()) request();
    }

    /* Enter in a number field is the button; never a submit. */
    function onGeometryKey(e) {
      if (e.key !== 'Enter') return;
      e.preventDefault();
      onCalculate();
    }

    function stopRetryWait() {
      clearTimeout(retryTimer);
      retryTimer = null;
      retryUntil = 0;
    }

    /* startRetryWait counts a refusal's Retry-After down in the button,
     * on each whole second left, then makes it active. No retry by itself. */
    function startRetryWait(seconds) {
      stopRetryWait();
      retryUntil = Date.now() + seconds * 1000;
      tickRetry();
    }

    function tickRetry() {
      retryTimer = null;
      var ms = retryUntil - Date.now();
      if (ms <= 0) retryUntil = 0;
      syncCalc();
      if (ms > 0) retryTimer = setTimeout(tickRetry, ms % 1000 || 1000);
    }

    function syncCentre() {
      if (!ui.centre || !state) return;
      var at = state.at, label;
      if (at.kind === 'node') {
        var n = opts.resolveNode ? opts.resolveNode(at.pubkey) : null;
        label = 'From ' + ((n && n.name) || (at.pubkey.slice(0, 8) + '…'));
      } else {
        label = 'From ' + fmt(at.lat, 4) + ', ' + fmt(at.lon, 4);
      }
      if (data && data.center && typeof data.center.groundM === 'number') label += ' · ground ' + fmt(data.center.groundM, 0) + ' m';
      if (data && data.params) {
        label += ' · antenna ' + data.params.txHeightM + ' m' + (data.params.txAssumed ? ' (assumed)' : '');
      }
      if (ownerInUse(stationOf(data), useOwner, state)) label += ' · Owner\'s radio in use';
      ui.centre.textContent = label;
    }

    function syncModel() {
      if (!ui.model) return;
      if (!data) { ui.model.textContent = ''; return; }
      var p = data.params || {};
      var dsm = (data.sources || []).some(function (s) { return s && s.model === 'dsm'; });
      var delta = typeof p.model === 'string' && p.model.indexOf('delta') === 0;
      ui.model.textContent = (delta
        ? 'Free-space loss plus delta-Bullington diffraction over the terrain (ITU-R P.526 §4.5.2: Bullington plus the smooth-earth term), '
        : 'Free-space loss plus Bullington diffraction over the terrain (ITU-R P.526), ')
        + p.resolutionM + ' m grid, k ' + fmt(p.k, 2) + ', ' + fmt(p.freqMHz, 3) + ' MHz. '
        + (dsm ? 'Outside Denmark the terrain includes trees and buildings. ' : '')
        + 'No buildings or trees in Denmark yet: a prediction, not a measurement.';
    }

    function syncCredit() {
      if (!ui.credit) return;
      ui.credit.textContent = '';
      if (!data) return;
      var dhm = opts.dhm;
      if (data.attribution && dhm && typeof global.MC_appendCredit === 'function' && typeof global.MC_creditLinks === 'function') {
        var p = el('p', 'reach-credit-line');
        p.setAttribute('data-testid', 'reach-credit-dhm');
        global.MC_appendCredit(p, data.attribution, global.MC_creditLinks(dhm), function (a) { a.className = 'tp-credit-link'; });
        ui.credit.appendChild(p);
      } else if (data.attribution) {
        var plain = el('p', 'reach-credit-line', data.attribution);
        plain.setAttribute('data-testid', 'reach-credit-dhm');
        ui.credit.appendChild(plain);
      }
      if (data.attributionFill) {
        var f = el('p', 'reach-credit-line');
        f.setAttribute('data-testid', 'reach-credit-fill');
        var fc = cfg.fill;
        if (fc && typeof fc.credit === 'string' && typeof global.MC_appendCredit === 'function' && typeof global.MC_creditLinks === 'function') {
          global.MC_appendCredit(f, fillShortCredit(cfg), global.MC_creditLinks(fc), function (a) { a.className = 'tp-credit-link'; });
          var more = el('details', 'tp-credit-full');
          more.appendChild(el('summary', 'tp-credit-more', 'Full credit'));
          more.appendChild(el('p', 'tp-credit-line', data.attributionFill));
          f.appendChild(more);
        } else {
          f.textContent = data.attributionFill;
        }
        ui.credit.appendChild(f);
      }
    }

    // ── Drawing ──

    /* dirOf is the directional pass of the current raster, or null: the
     * bearing bins and histogram are built the first time a directional
     * station needs them for this raster, and never on a slider move. */
    function dirOf(st) {
      if (!directional(st) || !data || !data.center) return null;
      if (dirFor !== raster) {
        dirBins = bearingBins(meta, data.center);
        dirCum = binCounts(raster, dirBins);
        dirFor = raster;
        binBuilds++;
      }
      return { bins: dirBins, cum: dirCum, azimuthDeg: st.azimuthDeg, beamwidthDeg: st.beamwidthDeg };
    }

    function recolor() {
      if (!canvas || !raster || !meta) return;
      var ctx = canvas.getContext('2d');
      var img = ctx.createImageData(meta.width, meta.height);
      var budget = budgetOf(state, radio());
      var share = recolourPixels(img.data, raster, budget, meta, themeColors(), dirOf(station()));
      ctx.putImageData(img, 0, 0);
      CLASSES.forEach(function (c) {
        var cell = ui.legend && ui.legend.querySelector('[data-testid="reach-share-' + c.id + '"]');
        if (cell) cell.textContent = share.total ? Math.round(100 * share[c.id] / share.total) + ' %' : '';
      });
      syncNodeList();
    }

    function draw() {
      if (!map || !L || !meta) return;
      if (!canvas) {
        canvas = global.document.createElement('canvas');
        canvas.setAttribute('data-testid', 'reach-canvas');
      }
      canvas.width = meta.width;
      canvas.height = meta.height;
      var b = meta.bounds;
      var bounds = L.latLngBounds([b[0][0], b[0][1]], [b[1][0], b[1][1]]);
      if (!overlay) {
        overlay = canvasOverlay(L, canvas, bounds, { opacity: opacity, interactive: false, className: 'reach-layer' });
        overlay.addTo(map);
      } else {
        overlay.setBounds(bounds);
        if (!map.hasLayer(overlay)) overlay.addTo(map);
      }
      recolor();
      var c = data && data.center;
      if (c) {
        if (!centreDot) centreDot = L.circleMarker([c.lat, c.lon], { className: 'reach-centre-dot', radius: 6, weight: 2, fillOpacity: 1, interactive: false });
        else centreDot.setLatLng([c.lat, c.lon]);
        if (!map.hasLayer(centreDot)) centreDot.addTo(map);
      }
      if (fitPending) {
        fitPending = false;
        var fit = function () { map.fitBounds(bounds, { padding: [20, 20], animate: false }); };
        // The host keeps a link's fit out of the viewer's saved view.
        if (opts.linkMove) opts.linkMove(fit); else fit();
      }
    }

    function clearLayer() {
      if (map && overlay && map.hasLayer(overlay)) map.removeLayer(overlay);
      if (map && centreDot && map.hasLayer(centreDot)) map.removeLayer(centreDot);
      raster = null;
      meta = null;
      dirFor = dirBins = dirCum = null;
    }

    // ── Requests ──

    function request() {
      if (!state || !fetchFn) return;
      var gen = ++generation;
      if (aborter) try { aborter.abort(); } catch (_) { /* gone */ }
      stopRetryWait();
      running = Object.assign({}, state);
      aborter = typeof global.AbortController === 'function' ? new global.AbortController() : null;
      var signal = aborter ? aborter.signal : undefined;
      setStatus('Predicting the reach… a cold area can take up to half a minute.');
      panel && panel.classList.add('is-busy');
      syncCalc();
      fetchFn(requestURL(state), { signal: signal, credentials: 'same-origin' }).then(function (resp) {
        if (gen !== generation) return null;
        return resp.json().catch(function () { return null; }).then(function (body) {
          if (gen !== generation) return null;
          if (!resp.ok) {
            var retry = resp.headers && resp.headers.get ? resp.headers.get('Retry-After') : null;
            var wait = Number(retry);
            throw { shown: refusal(resp.status, body, retry, cfg),
              retry: (resp.status === 429 || resp.status === 503) && isFinite(wait) && wait > 0 ? Math.ceil(wait) : 0 };
          }
          // An answer that is not JSON must not leave the button running.
          if (!body) throw { shown: 'The prediction failed.' };
          return body;
        });
      }).then(function (body) {
        if (!body || gen !== generation) return null;
        var r = body.raster;
        if (!r || typeof r.url !== 'string' || r.url.indexOf(ENDPOINT + '/raster?key=') !== 0
          || !(r.width > 0 && r.height > 0 && r.width * r.height <= 4e6)) {
          throw { shown: 'The prediction failed.' };
        }
        return fetchFn(r.url, { signal: signal, credentials: 'same-origin' }).then(function (resp) {
          if (gen !== generation) return null;
          if (!resp.ok) throw { shown: 'The prediction expired before it arrived. Try again.' };
          return resp.arrayBuffer();
        }).then(function (buf) {
          if (!buf || gen !== generation) return;
          var bytes = new Uint8Array(buf);
          if (bytes.length !== r.width * r.height) throw { shown: 'The prediction failed.' };
          data = body;
          raster = bytes;
          var covered = r.coveredPct < 100 ? 'Terrain data covers ' + Math.round(r.coveredPct) + ' % of the area.' : '';
          calc = { st: running, resolved: resolvedOf(body.params), data: body, status: covered };
          running = null;
          meta = { width: r.width, height: r.height, bounds: r.bounds, lossBaseDb: r.lossBaseDb, lossStepDb: r.lossStepDb, noData: r.noData };
          setStatus(covered);
          panel && panel.classList.remove('is-busy');
          fillNodeList();
          draw();
          syncInputs();
          syncCentre();
          syncModel();
          syncCredit();
        });
      }).catch(function (e) {
        if (gen !== generation) return;
        if (e && e.name === 'AbortError') return;
        running = null;
        panel && panel.classList.remove('is-busy');
        setStatus(e && e.shown ? e.shown : 'The prediction failed: network error.', true);
        if (e && e.retry) startRetryWait(e.retry); else syncCalc();
      });
    }

    function writeHash() {
      clearTimeout(hashTimer);
      hashTimer = setTimeout(function () {
        if (!global.location || !global.history) return;
        if (String(global.location.hash || '').indexOf('#/map') !== 0) return;
        try {
          global.history.replaceState(global.history.state, '', global.location.pathname + global.location.search
            + withReachParams(global.location.hash, serializeState(state)));
        } catch (_) { /* the view still works */ }
      }, HASH_DEBOUNCE_MS);
    }

    /* A navigation (a link, back/forward) changes the address and fires
     * popstate in one task; hashchange, which rebuilds the page and
     * destroys this tool, follows in a later task. A write still pending
     * belongs to the entry being left: run in between, it would copy this
     * reach into the new address (#/map?profile=… gained reach=…), and the
     * next mount would open the reach and put the profile away. */
    function onPopState() {
      clearTimeout(hashTimer);
      hashTimer = null;
    }

    function onGeometryInput(e) {
      var f = REQUEST_FIELDS.filter(function (k) { return ui[k] === e.target; })[0];
      var v = boundedNumber(f, e.target.value);
      if (f === 'radius' && v !== null && cfg.maxRadiusKm && v > cfg.maxRadiusKm) v = null;
      // #1778: an empty field is not a value either; Calculate is off.
      e.target.classList.toggle('is-invalid', v === null);
      if (v === null) badFields[f] = true; else delete badFields[f];
      if (v !== null) {
        state[f] = v;
        writeHash();
      }
      syncAdvanced();
      syncCalc();
    }

    /* guardRangeTouch keeps a vertical scroll from moving a slider (#1093
     * review F6). Chromium puts a range input's value under the finger the
     * moment a touch lands, even when it turns into a scroll, so the value
     * the slider had at touchstart is put back once the gesture is more
     * vertical than horizontal. A tap and a horizontal drag stay as they are. */
    var SCROLL_SLOP_PX = 8;
    function guardRangeTouch(input, f) {
      var g = null;
      function restore() {
        if (!g || !g.vertical) return;
        if (f !== 'opacity') {
          if (g.had) state[f] = g.prev; else delete state[f];
        }
        if (input.value === g.value) return;
        input.value = g.value;
        if (f === 'opacity') input.dispatchEvent(new global.Event('input'));
        else budgetChanged();
      }
      input.addEventListener('touchstart', function (e) {
        var t = e.touches && e.touches.length === 1 ? e.touches[0] : null;
        g = t ? { x: t.clientX, y: t.clientY, value: input.value, vertical: false,
          had: !!state && f !== 'opacity' && typeof state[f] === 'number', prev: state && state[f] } : null;
      }, { passive: true });
      input.addEventListener('touchmove', function (e) {
        var t = g && e.touches && e.touches[0];
        if (!t) return;
        var dx = Math.abs(t.clientX - g.x), dy = Math.abs(t.clientY - g.y);
        if (!g.vertical && dy > SCROLL_SLOP_PX && dy > dx) g.vertical = true;
        restore();
      }, { passive: true });
      ['touchend', 'touchcancel'].forEach(function (name) {
        input.addEventListener(name, function () { restore(); g = null; }, { passive: true });
      });
    }

    var recolorFrame = 0;
    function onBudgetInput(e) {
      var f = BUDGET_FIELDS.filter(function (k) { return ui[k] === e.target; })[0];
      var v = boundedNumber(f, e.target.value);
      if (v === null) return;
      state[f] = v;
      budgetChanged();
    }

    /* onOwnerToggle turns the owner's values on or off for this viewer:
     * the starting values and the direction follow, with no request. */
    function onOwnerToggle() {
      useOwner = !!ui.ownerToggle.checked;
      if (useOwner) dropOwnerSliders();
      try { storage() && storage().setItem(OWNER_KEY, useOwner ? '1' : '0'); } catch (_) { /* this page only */ }
      budgetChanged();
    }

    /* dropOwnerSliders: the sliders on a value the owner stated go back to
     * the owner's (state drops them, so the link and the "(owner)" label do). */
    function dropOwnerSliders() {
      if (!state) return;
      Object.keys(ownerFields(stationOf(data), true)).forEach(function (f) { delete state[f]; });
    }

    /* onOwnerReset returns the owner's stated values after a slider moved. */
    function onOwnerReset() {
      dropOwnerSliders();
      budgetChanged();
    }

    /* onEnvReset returns the environment loss to the operator's value:
     * the link drops renv. */
    function onEnvReset() {
      if (!state) return;
      delete state.env;
      budgetChanged();
    }

    /* onAdvancedReset (#1833) returns every advanced field to the value
     * the panel starts with: the link drops them. The receiver height and
     * the model change the question, so Calculate asks it; nothing is sent. */
    function onAdvancedReset() {
      if (!state) return;
      ADVANCED_FIELDS.forEach(function (f) { delete state[f]; });
      delete badFields.rx;
      budgetChanged();
    }

    /* syncAdvanced (#1833): the summary counts the changed advanced values,
     * which the reset is for. */
    function syncAdvanced() {
      if (!ui.adv || !state) return;
      var n = advancedChanged(state, startValues(cfg, defaultModel(), radio())).length;
      ui.advCount.textContent = n ? ' · ' + n + ' changed' : '';
      // A receiver height that is not a value is one the reset clears too.
      ui.advReset.disabled = !n && !badFields.rx;
    }

    function budgetChanged() {
      syncInputs();
      syncCentre();
      writeHash();
      // One repaint per frame, however fast the slider moves.
      if (recolorFrame) return;
      var raf = global.requestAnimationFrame || function (fn) { return setTimeout(fn, 16); };
      recolorFrame = raf(function () { recolorFrame = 0; recolor(); });
    }

    // ── Open / close ──

    /* open shows the reach of st (a parseState result): the panel, one
     * request, the hash. fit: bring the disk into view when it arrives. */
    function open(st, o) {
      if (!st || !st.at) return;
      if (opts.onOpen) opts.onOpen();
      buildPanel();
      // On the map already: the last good result asked the same question.
      // On its way: the request running asks it (#1778: never sent twice).
      var shown = !!raster && !changedSince(st, calc, defaultModel());
      var onItsWay = !shown && !!running && !changedSince(st, { st: running }, defaultModel());
      state = Object.assign({}, st);
      fitPending = !!(o && o.fit);
      panel.hidden = false;
      if (shown) {
        // A failed open of another reach may have dropped its body or left
        // its error: the shown result comes back whole, and an answer for
        // another reach still on its way is no longer wanted.
        if (running) dropRunning();
        if (data !== calc.data) { data = calc.data; fillNodeList(); }
        setStatus(calc.status);
      } else if (!onItsWay) {
        data = null;
        fillNodeList();
      }
      syncInputs();
      syncCentre();
      writeHash();
      if (shown) { syncModel(); syncCredit(); recolor(); return; }
      if (onItsWay) return;
      request();
    }

    /* dropRunning stops waiting for the request on its way. */
    function dropRunning() {
      generation++;
      if (aborter) try { aborter.abort(); } catch (_) { /* gone */ }
      running = null;
      panel && panel.classList.remove('is-busy');
    }

    function closePanel() {
      generation++;
      if (aborter) try { aborter.abort(); } catch (_) { /* gone */ }
      running = null;
      calc = null;
      badFields = {};
      stopRetryWait();
      disarm();
      clearLayer();
      state = null;
      data = null;
      fillNodeList();
      if (panel) panel.hidden = true;
      // #1833: Advanced's open state lasts only while the panel is open.
      if (ui.adv) ui.adv.open = false;
      writeHash();
    }

    // A customizer change (theme-changed → theme-refresh) may move the
    // viewer's default environment loss: the inputs follow it, and a link's
    // renv still wins.
    function onThemeChange() { syncInputs(); recolor(); }

    buildToggle();
    global.document.addEventListener('keydown', onKey);
    global.addEventListener('theme-refresh', onThemeChange);
    global.addEventListener('popstate', onPopState);

    return {
      arm: arm,
      disarm: disarm,
      isArmed: function () { return armed; },
      open: open,
      close: closePanel,
      isOpen: function () { return !!(panel && !panel.hidden && state); },
      getState: function () { return state ? Object.assign({}, state) : null; },
      el: function () { return panel; },
      destroy: function () {
        closePanel();
        clearTimeout(hashTimer);
        global.document.removeEventListener('keydown', onKey);
        global.removeEventListener('theme-refresh', onThemeChange);
        global.removeEventListener('popstate', onPopState);
        if (panel && panel.parentNode) panel.parentNode.removeChild(panel);
        if (btn && btn.parentNode) btn.parentNode.removeChild(btn);
        if (hint && hint.parentNode) hint.parentNode.removeChild(hint);
        panel = btn = hint = null;
        overlay = canvas = centreDot = null;
        ui = {};
      },
      // Test seam: repaint now, as a slider would on the next frame.
      recolorForTests: recolor,
      // Test seam (#1017 M4): how often bearing bins were built.
      binBuildsForTests: function () { return binBuilds; }
    };
  }

  global.PredictedReach = {
    ENDPOINT: ENDPOINT,
    HASH_PARAM: HASH_PARAM,
    KEYS: KEYS,
    BOUNDS: BOUNDS,
    SETTINGS: SETTINGS,
    isDecimal: isDecimal,
    CLASSES: CLASSES,
    ADVANCED_FIELDS: ADVANCED_FIELDS,
    HELP: HELP,
    startValues: startValues,
    advancedChanged: advancedChanged,
    parseState: parseState,
    invalidLink: invalidLink,
    serializeState: serializeState,
    withReachParams: withReachParams,
    requestURL: requestURL,
    sameGeometry: sameGeometry,
    changedSince: changedSince,
    MODELS: MODELS,
    LIST_FILTERS: LIST_FILTERS,
    nodeHref: nodeHref,
    reachRows: reachRows,
    reachCounts: reachCounts,
    reachNote: reachNote,
    listShows: listShows,
    budgetOf: budgetOf,
    operatorRadio: operatorRadio,
    defaultRadio: defaultRadio,
    DEFAULT_ENV_LOSS_DB: DEFAULT_ENV_LOSS_DB,
    marginClass: marginClass,
    PATTERN: PATTERN,
    BIN_COUNT: BIN_COUNT,
    patternDb: patternDb,
    stationOf: stationOf,
    withOwner: withOwner,
    ownerFields: ownerFields,
    ownerInUse: ownerInUse,
    ownerOverridden: ownerOverridden,
    bearingBins: bearingBins,
    binCounts: binCounts,
    rowCuts: rowCuts,
    directionalTable: directionalTable,
    paintDirectional: paintDirectional,
    directionalShares: directionalShares,
    recolourPixels: recolourPixels,
    directionText: directionText,
    parseColor: parseColor,
    themeColors: themeColors,
    buildLut: buildLut,
    byteClass: byteClass,
    paint: paint,
    classShares: classShares,
    refusal: refusal,
    fillShortCredit: fillShortCredit,
    offered: offered,
    hasFix: hasFix,
    nodeEntryHash: nodeEntryHash,
    nodeEntryAction: nodeEntryAction,
    create: create
  };
})(typeof window !== 'undefined' ? window : this);
