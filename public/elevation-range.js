/* #1124 M3 — the elevation colours' range and steps, chosen in the
 * elevation legend, for the canvas layer of public/elevation-raw-layer.js
 * (behind its flag, localStorage mc-elevation-raw). Every change recolours
 * the cached height arrays: no tile is fetched again.
 *
 * Range (mode):
 *   - fixed: the national ramp of #860, 0 to 175 m, exactly the server's
 *     colours (M2's pixel parity). The default: the map looks as before
 *     until the viewer picks something else.
 *   - auto: from zoom AUTO_MIN_ZOOM (12) the ramp spans the heights on
 *     screen, p2 to p98 of the loaded tiles' pixels inside the view,
 *     widened to whole AUTO_QUANTUM_M (2.5 m, the contour interval).
 *     Below zoom 12 the fixed ramp.
 *   - manual: the ramp spans the two handles' heights.
 *   In auto and manual the ramp's stops are spread evenly over the range,
 *   as the legend bar always draws them (one equal share per stop).
 * Steps: none, 2.5 m or 5 m. Each band is [k·step, (k+1)·step) in whole
 *   decimetres, so every band edge is a multiple of 2.5 m and falls on a
 *   contour line (dhm_kurve_traditionel, 2.5 m). A band takes the colour
 *   of its middle height.
 *
 * No flicker (the auto rule): the view is never recoloured while the map
 *   moves. The auto range is worked out again when the map stops (moveend,
 *   or the end of a tile loading round while the map is still), and the
 *   tiles recolour only if an end of the range moved by at least
 *   max(AUTO_QUANTUM_M, NOTICE_FRACTION × the current span): 2.5 m, or a
 *   tenth of the span, whichever is more. Tiles that load meanwhile are
 *   painted with the colours on screen.
 *
 * State: `elev=` in the address (formatState: fixed, auto, or min_max in
 *   metres, then _s2.5 or _s5 for steps), and the same string kept in this
 *   browser (STORAGE_KEY). The link wins over the kept choice; the default
 *   (fixed, no steps) writes neither. The caller reads and writes them
 *   (map-tile-providers.js), so this file touches no global state.
 *
 * Perf: a colour table is 65 536 entries, built once per change; a
 *   recolour is the layer's one lookup per pixel. Slider input is coalesced
 *   to one recolour per animation frame. The auto range samples every
 *   SAMPLE_STRIDE-th pixel both ways into one reused histogram (Uint32 ×
 *   65 536), once when the map stops.
 *
 * Pure functions and the controller are exported for Node tests
 * (module.exports); in the browser the API is window.ElevationRange. */
(function (root) {
  'use strict';

  var AUTO_MIN_ZOOM = 12;
  var AUTO_QUANTUM_M = 2.5;
  var AUTO_PCT = [0.02, 0.98];
  var NOTICE_FRACTION = 0.1;
  var SAMPLE_STRIDE = 2;
  // Fewer sampled heights than this (a view of sea) gives no auto range.
  var MIN_SAMPLES = 64;
  var STEPS_M = [0, 2.5, 5];
  var SLIDER = { min: -10, max: 180, step: 0.5 };
  var MIN_SPAN_M = 1;
  var STORAGE_KEY = 'mc-elevation-range';
  var HASH_PARAM = 'elev';
  var DEFAULT_STATE = { mode: 'fixed', step: 0 };
  var NODATA = -32768;
  var TILE = 256;

  function _R() { return root.ElevationRaw; }

  /* ── State: the elev= string ──────────────────────────────────────────── */

  var STEP_TOKENS = { 's2.5': 2.5, 's5': 5 };

  // A height in metres from the address: -10 to 180, in half metres.
  function _metres(t) {
    if (!/^-?\d{1,3}(\.\d)?$/.test(t)) return null;
    var v = Number(t);
    if (v < SLIDER.min || v > SLIDER.max || Math.round(v * 2) !== v * 2) return null;
    return v === 0 ? 0 : v;
  }

  /** The state of an elev= string, or null for anything else:
   *  {mode: 'fixed'|'auto', step} or {mode: 'manual', min, max, step}. */
  function parseState(s) {
    if (typeof s !== 'string' || !s || s.length > 32) return null;
    var parts = s.split('_'), step = 0;
    if (parts.length > 1 && parts[parts.length - 1].charAt(0) === 's') {
      step = STEP_TOKENS[parts.pop()];
      if (step === undefined) return null;
    }
    if (parts.length === 1 && (parts[0] === 'fixed' || parts[0] === 'auto')) return { mode: parts[0], step: step };
    if (parts.length !== 2) return null;
    var a = _metres(parts[0]), b = _metres(parts[1]);
    if (a === null || b === null || b - a < MIN_SPAN_M) return null;
    return { mode: 'manual', min: a, max: b, step: step };
  }

  function formatState(st) {
    var s = st.mode === 'manual' ? String(st.min) + '_' + String(st.max) : st.mode;
    return st.step ? s + '_s' + st.step : s;
  }

  function isDefault(st) { return st.mode === DEFAULT_STATE.mode && !st.step; }

  /* ── Colours ──────────────────────────────────────────────────────────── */

  /** The ramp's colour at t (0..1), its stops spread evenly: out = [r, g, b]. */
  function rampAt(stops, t, out) {
    out = out || [0, 0, 0];
    var n = stops.length;
    var x = (t <= 0 ? 0 : t >= 1 ? 1 : t) * (n - 1);
    var i = Math.min(Math.floor(x), n - 2), f = x - i, a = stops[i], b = stops[i + 1];
    out[0] = Math.round(a.r + (b.r - a.r) * f);
    out[1] = Math.round(a.g + (b.g - a.g) * f);
    out[2] = Math.round(a.b + (b.b - a.b) * f);
    return out;
  }

  // A colour table (ElevationRaw.rampTable's shape) from colourAt(dm, out):
  // with stepDm, every decimetre is coloured as its band's middle height.
  function _table(colourAt, stepDm) {
    var R = _R(), lut = new Uint32Array(65536), c = [0, 0, 0];
    for (var dm = NODATA + 1; dm <= 32767; dm++) {
      var rep = stepDm ? Math.floor(dm / stepDm) * stepDm + stepDm / 2 : dm;
      colourAt(rep, c);
      lut[dm + 32768] = R.pack(c[0], c[1], c[2], 255);
    }
    return lut;
  }

  /** The colour table of a range minM..maxM (metres) and a step (0, 2.5
   *  or 5 m). Without steps a height's place in the range picks its
   *  colour; with steps its band's middle does, and the first and last
   *  band of an aligned range take the ramp's two ends. */
  function rangeTable(stops, minM, maxM, stepM) {
    var stepDm = Math.round((stepM || 0) * 10);
    if (!stepDm) {
      return _table(function (dm, out) { rampAt(stops, (dm - minM * 10) / ((maxM - minM) * 10), out); }, 0);
    }
    var b = _bands(minM, maxM, stepM);
    return _table(function (rep, out) { rampAt(stops, _bandT(Math.floor(rep / stepDm), b), out); }, stepDm);
  }

  // The bands a range covers: k0 (the band holding min) to k1 (the one
  // holding max, or ending at it).
  function _bands(minM, maxM, stepM) {
    return { k0: Math.floor(minM / stepM + 1e-9), k1: Math.ceil(maxM / stepM - 1e-9) - 1 };
  }

  // A band's place on the ramp: the first band of the range 0, its last 1,
  // evenly between; below the range 0, above it 1. A range inside one band
  // gives that band the ramp's middle, so the ground around it still
  // differs (#1124 M3 review F1).
  function _bandT(k, b) {
    if (k <= b.k0 && k < b.k1) return 0;
    if (b.k1 <= b.k0) return k < b.k0 ? 0 : k > b.k0 ? 1 : 0.5;
    return (k - b.k0) / (b.k1 - b.k0);
  }

  /** The fixed (national) ramp in steps: each band the server's colour
   *  of its middle height. Without steps use ElevationRaw.rampTable. */
  function fixedSteppedTable(stops, stepM) {
    var colours = _R().metreColours(stops), top = colours.length / 3 - 1;
    return _table(function (dm, out) {
      var m = Math.floor((dm + 5) / 10);
      if (m < 0) m = 0; else if (m > top) m = top;
      out[0] = colours[3 * m]; out[1] = colours[3 * m + 1]; out[2] = colours[3 * m + 2];
    }, Math.round(stepM * 10));
  }

  /* ── The auto range ───────────────────────────────────────────────────── */

  /** Counts the heights of h (a decoded tile) in pixels [x0, x1) × [y0,
   *  y1), every stride-th both ways, into hist (index dm + 32768).
   *  Returns how many were counted. */
  function addHeights(hist, h, x0, y0, x1, y1, stride) {
    var n = 0;
    for (var y = y0; y < y1; y += stride) {
      for (var i = y * TILE + x0, end = y * TILE + x1; i < end; i += stride) {
        var v = h[i];
        if (v !== NODATA) { hist[v + 32768]++; n++; }
      }
    }
    return n;
  }

  /** The decimetre value at fraction p of n counted heights. */
  function percentileDm(hist, n, p) {
    var rank = Math.floor(p * (n - 1)), seen = 0;
    for (var i = 0; i < hist.length; i++) {
      seen += hist[i];
      if (seen > rank) return i - 32768;
    }
    return 32767;
  }

  /** loDm..hiDm widened to whole AUTO_QUANTUM_M, at least one quantum. */
  function snapOut(loDm, hiDm) {
    var q = AUTO_QUANTUM_M * 10;
    var min = Math.floor(loDm / q) * AUTO_QUANTUM_M, max = Math.ceil(hiDm / q) * AUTO_QUANTUM_M;
    if (max - min < AUTO_QUANTUM_M) max = min + AUTO_QUANTUM_M;
    return { min: min, max: max };
  }

  /** Whether the auto range next differs enough from cur to recolour. */
  function noticeable(cur, next) {
    var thr = Math.max(AUTO_QUANTUM_M, NOTICE_FRACTION * (cur.max - cur.min));
    return Math.abs(next.min - cur.min) >= thr - 1e-9 || Math.abs(next.max - cur.max) >= thr - 1e-9;
  }

  /** The colours in use: {kind: 'fixed', step} or {kind: 'range', min,
   *  max, step}. auto is the last auto range (or null). */
  function effective(st, zoom, auto) {
    if (st.mode === 'manual') return { kind: 'range', min: st.min, max: st.max, step: st.step };
    if (st.mode === 'auto' && zoom >= AUTO_MIN_ZOOM && auto) return { kind: 'range', min: auto.min, max: auto.max, step: st.step };
    return { kind: 'fixed', step: st.step };
  }

  function _effKey(e) { return e.kind === 'range' ? 'r|' + e.min + '|' + e.max + '|' + e.step : 'f|' + e.step; }

  /* ── The controller: one per canvas layer ─────────────────────────────── *
   * opts: stops (the ramp), fixedLut (ElevationRaw.rampTable(stops), the
   * layer's own), read() → the kept elev= string or null (link first),
   * write(string|null), and optionally schedule(fn) for one call on the
   * next frame (default requestAnimationFrame). */
  function Controller(layer, opts) {
    this.layer = layer;
    this.stops = opts.stops;
    this.fixedLut = opts.fixedLut;
    this._write = opts.write || function () {};
    this._schedule = opts.schedule || function (fn) {
      return typeof root.requestAnimationFrame === 'function' ? root.requestAnimationFrame(fn) : setTimeout(fn, 0);
    };
    var read = opts.read ? opts.read() : null;
    this.state = parseState(read) || _copy(DEFAULT_STATE);
    this.auto = null;
    this.moving = false;
    this.appliedKey = 'f|0'; // the layer starts with the fixed ramp
    this.lut = this.fixedLut;
    this._pending = false;
    this._listener = null;
    this._hist = null;
    var self = this;
    this._onMoveStart = function () { self.moving = true; };
    this._onMoveEnd = function () {
      self.moving = false;
      // A loading round still running ends with `load`, which looks then.
      if (!(self.layer.isLoading && self.layer.isLoading())) self.refresh();
    };
    this._onLoad = function () { if (!self.moving) self.refresh(); };
    if (layer.on) {
      layer.on('add', function () {
        var map = self.layer._map;
        map.on('movestart', self._onMoveStart);
        map.on('moveend', self._onMoveEnd);
        self.layer.on('load', self._onLoad);
        self.moving = false;
        self.refresh();
      });
      layer.on('remove', function () {
        var map = self.layer._map;
        if (map) { map.off('movestart', self._onMoveStart); map.off('moveend', self._onMoveEnd); }
        self.layer.off('load', self._onLoad);
      });
    }
  }

  function _copy(o) { var c = {}; for (var k in o) c[k] = o[k]; return c; }

  /** The auto range of the heights on screen, or null without enough. */
  Controller.prototype.autoRange = function () {
    var layer = this.layer, map = layer._map;
    var tz = layer._tileZoom;
    if (!map || tz == null || !layer._tiles || !layer.heights) return null;
    var scale = map.getZoomScale(map.getZoom(), tz), pb = map.getPixelBounds();
    var vx0 = pb.min.x / scale, vy0 = pb.min.y / scale, vx1 = pb.max.x / scale, vy1 = pb.max.y / scale;
    var hist = this._hist || (this._hist = new Uint32Array(65536));
    hist.fill(0);
    var n = 0;
    for (var key in layer._tiles) {
      var t = layer._tiles[key];
      if (!t.current || t.coords.z !== tz) continue;
      var h = layer.heights(key);
      if (!h) continue;
      var tx = t.coords.x * TILE, ty = t.coords.y * TILE;
      var x0 = Math.max(0, Math.floor(vx0 - tx)), x1 = Math.min(TILE, Math.ceil(vx1 - tx));
      var y0 = Math.max(0, Math.floor(vy0 - ty)), y1 = Math.min(TILE, Math.ceil(vy1 - ty));
      if (x0 >= x1 || y0 >= y1) continue;
      n += addHeights(hist, h, x0, y0, x1, y1, SAMPLE_STRIDE);
    }
    if (n < MIN_SAMPLES) return null;
    return snapOut(percentileDm(hist, n, AUTO_PCT[0]), percentileDm(hist, n, AUTO_PCT[1]));
  };

  Controller.prototype.zoom = function () { var m = this.layer._map; return m ? m.getZoom() : 0; };

  Controller.prototype.effective = function () { return effective(this.state, this.zoom(), this.auto); };

  /** Applies the colours now in use if they changed, and works out the
   *  auto range again unless the map moves. The map's events call it only
   *  once the map is still; a viewer's change calls it at any time.
   *  Returns whether the layer was recoloured. */
  Controller.prototype.refresh = function () {
    if (!this.layer._map) return false;
    if (this.state.mode === 'auto' && this.zoom() >= AUTO_MIN_ZOOM && !this.moving) {
      var next = this.autoRange();
      if (next && (!this.auto || noticeable(this.auto, next))) this.auto = next;
    }
    var eff = this.effective(), key = _effKey(eff);
    if (key === this.appliedKey) { this._notify(eff); return false; }
    this.appliedKey = key;
    this.lut = eff.kind === 'fixed'
      ? (eff.step ? fixedSteppedTable(this.stops, eff.step) : this.fixedLut)
      : rangeTable(this.stops, eff.min, eff.max, eff.step);
    this.layer.recolour(this.lut);
    this._notify(eff);
    return true;
  };

  /** Sets the viewer's choice; persist keeps it (address and browser).
   *  The recolour follows on the next frame, at most one per frame. */
  Controller.prototype.set = function (st, persist) {
    this.state = _copy(st);
    if (persist) this.persist();
    var self = this;
    if (this._pending) return;
    this._pending = true;
    this._schedule(function () { self._pending = false; self.refresh(); });
  };

  Controller.prototype.persist = function () {
    this._write(isDefault(this.state) ? null : formatState(this.state));
  };

  /** One listener (the legend on screen) gets the colours in use after
   *  every refresh; a new one replaces it. */
  Controller.prototype.listen = function (fn) { this._listener = fn; };
  Controller.prototype._notify = function (eff) { if (this._listener) this._listener(eff, this.state); };

  function attach(layer, opts) {
    if (!layer || typeof layer.recolour !== 'function') return null;
    layer._mcRange = new Controller(layer, opts);
    return layer._mcRange;
  }

  /* ── The legend with its controls ─────────────────────────────────────── *
   * Built with createElement and textContent only. fixedKey(doc) builds the
   * fixed ramp's key (map-tile-providers.js buildElevationLegend). */

  function _fmt(m) { return String(Math.round(m * 10) / 10); }

  /** The key of a range: the ramp bar (stops evenly spread, or one hard
   *  band per step) and the metres at both ends and the middle. */
  function buildRangeKey(doc, eff, stops) {
    var box = doc.createElement('div');
    box.className = 'mc-elev-legend-key';
    box.setAttribute('role', 'img');
    box.setAttribute('aria-label', 'Elevation colours from ' + _fmt(eff.min) + ' to ' + _fmt(eff.max) + ' m' +
      (eff.step ? ', in ' + eff.step + ' m steps' : ''));
    var bar = doc.createElement('div');
    bar.className = 'mc-elev-legend-bar';
    var parts = [];
    if (eff.step) {
      var bands = _bands(eff.min, eff.max, eff.step);
      var span = eff.max - eff.min, c = [0, 0, 0];
      for (var k = bands.k0; k <= bands.k1; k++) {
        rampAt(stops, _bandT(k, bands), c);
        var a = Math.max(0, (k * eff.step - eff.min) / span), b = Math.min(1, ((k + 1) * eff.step - eff.min) / span);
        var col = 'rgb(' + c.join(', ') + ')';
        parts.push(col + ' ' + (a * 100) + '%', col + ' ' + (b * 100) + '%');
      }
    } else {
      for (var i = 0; i < stops.length; i++) parts.push('var(--dhm-elevation-' + stops[i].m + ') ' + (i / (stops.length - 1) * 100) + '%');
    }
    bar.style.background = 'linear-gradient(to right, ' + parts.join(', ') + ')';
    box.appendChild(bar);
    var scale = doc.createElement('div');
    scale.className = 'mc-elev-legend-scale';
    [[eff.min, 0, ''], [(eff.min + eff.max) / 2, 50, 'translateX(-50%)'], [eff.max, 100, 'translateX(-100%)']].forEach(function (l, j) {
      var t = doc.createElement('span');
      t.textContent = j === 2 ? _fmt(l[0]) + ' m' : _fmt(l[0]);
      t.style.left = l[1] + '%';
      if (l[2]) t.style.transform = l[2];
      scale.appendChild(t);
    });
    box.appendChild(scale);
    return box;
  }

  /** The fixed legend bar's background in steps: each band in the
   *  server's colour of its middle height, at its place on the bar (one
   *  equal share per stop, as buildElevationLegend draws it). */
  function fixedSteppedBar(stops, stepM) {
    var colours = _R().metreColours(stops), top = stops[stops.length - 1].m, n = stops.length;
    function pos(m) {
      for (var i = 0; i < n - 1; i++) if (m <= stops[i + 1].m) return (i + (m - stops[i].m) / (stops[i + 1].m - stops[i].m)) / (n - 1);
      return 1;
    }
    var parts = [];
    for (var a = 0; a < top; a += stepM) {
      var m = Math.min(top, Math.floor(((a + stepM / 2) * 10 + 5) / 10));
      var col = 'rgb(' + colours[3 * m] + ', ' + colours[3 * m + 1] + ', ' + colours[3 * m + 2] + ')';
      parts.push(col + ' ' + (pos(a) * 100) + '%', col + ' ' + (pos(Math.min(top, a + stepM)) * 100) + '%');
    }
    return 'linear-gradient(to right, ' + parts.join(', ') + ')';
  }

  var _uid = 0;

  // A radio group: a visible name (its accessible name too) and one
  // labelled radio per choice [value, text, title].
  function _radios(doc, legendText, name, choices, onPick) {
    var fs = doc.createElement('div');
    fs.className = 'mc-elev-range-choice';
    fs.setAttribute('role', 'radiogroup');
    var lg = doc.createElement('span');
    lg.className = 'mc-elev-range-choice-name';
    lg.id = name + '-name';
    lg.textContent = legendText;
    fs.setAttribute('aria-labelledby', lg.id);
    fs.appendChild(lg);
    var inputs = [];
    choices.forEach(function (ch) {
      var label = doc.createElement('label');
      var input = doc.createElement('input');
      input.type = 'radio';
      input.name = name;
      input.value = ch[0];
      input.addEventListener('change', function () { if (input.checked) onPick(ch[0]); });
      label.appendChild(input);
      var s = doc.createElement('span');
      s.textContent = ch[1];
      label.appendChild(s);
      if (ch[2]) label.title = ch[2];
      fs.appendChild(label);
      inputs.push(input);
    });
    return { el: fs, inputs: inputs };
  }

  /* The handles' scale: the track is split into equal shares, one per
   * ramp stop as on the legend bar (#860: most of Denmark lies below 50 m),
   * plus one share from SLIDER.min up to the first stop and, if the ramp
   * ends lower, one up to SLIDER.max. So the low ground a flat view spans
   * gets most of the track. A handle's value is its place 0..POS_MAX; its
   * height is that place on the scale, in half metres. */
  var POS_MAX = 1000;

  function sliderScale(stops) {
    var knots = [SLIDER.min];
    for (var i = 0; i < stops.length; i++) if (stops[i].m > knots[knots.length - 1]) knots.push(stops[i].m);
    if (knots[knots.length - 1] < SLIDER.max) knots.push(SLIDER.max);
    var seg = POS_MAX / (knots.length - 1);
    return {
      toM: function (pos) {
        var x = Math.max(0, Math.min(POS_MAX, pos)) / seg, k = Math.min(Math.floor(x), knots.length - 2);
        var m = knots[k] + (knots[k + 1] - knots[k]) * (x - k);
        return Math.round(m * 2) / 2;
      },
      toPos: function (m) {
        if (m <= knots[0]) return 0;
        for (var k = 0; k < knots.length - 1; k++) {
          if (m <= knots[k + 1]) return Math.round((k + (m - knots[k]) / (knots[k + 1] - knots[k])) * seg);
        }
        return POS_MAX;
      }
    };
  }

  // Keys move a handle by half a metre (Page keys 5 m), not by one place.
  var KEY_STEP = { ArrowLeft: -0.5, ArrowDown: -0.5, ArrowRight: 0.5, ArrowUp: 0.5, PageDown: -5, PageUp: 5 };

  function _handle(doc, cls, label) {
    var input = doc.createElement('input');
    input.type = 'range';
    input.className = cls;
    input.min = '0';
    input.max = String(POS_MAX);
    input.step = '1';
    input.setAttribute('aria-label', label);
    return input;
  }

  /** The elevation legend with its controls: the key of the colours in use
   *  and, under it, the range (fixed, auto, manual), the two handles in
   *  metres and the steps. Keeps itself current through ctrl.listen. */
  function buildLegend(doc, ctrl, fixedKey) {
    var id = ++_uid, top = ctrl.stops[ctrl.stops.length - 1].m;
    var box = doc.createElement('div');
    box.className = 'mc-elev-legend mc-elev-legend-range';
    var keySlot = doc.createElement('div');
    keySlot.className = 'mc-elev-legend-keyslot';
    box.appendChild(keySlot);

    var panel = doc.createElement('div');
    panel.className = 'mc-elev-range';
    var mode = _radios(doc, 'Range', 'mc-elev-mode-' + id, [
      ['fixed', 'Fixed', 'The national ramp, 0 to ' + top + ' m'],
      ['auto', 'Auto', 'The heights on screen, from zoom ' + AUTO_MIN_ZOOM],
      ['manual', 'Manual', 'Between the two handles']
    ], function (v) {
      var st = _copy(ctrl.state);
      if (v === 'manual') {
        var r = _shownRange(ctrl.effective(), ctrl.stops);
        st = { mode: 'manual', min: r.min, max: r.max, step: st.step };
      } else st = { mode: v, step: st.step };
      ctrl.set(st, true);
    });
    panel.appendChild(mode.el);

    var slider = doc.createElement('div');
    slider.className = 'mc-elev-range-slider';
    var track = doc.createElement('div');
    track.className = 'mc-elev-range-track';
    var fill = doc.createElement('div');
    fill.className = 'mc-elev-range-fill';
    track.appendChild(fill);
    slider.appendChild(track);
    var lo = _handle(doc, 'mc-elev-range-min', 'Lowest height');
    var hi = _handle(doc, 'mc-elev-range-max', 'Highest height');
    slider.appendChild(lo);
    slider.appendChild(hi);
    panel.appendChild(slider);

    var readout = doc.createElement('div');
    readout.className = 'mc-elev-range-value';
    panel.appendChild(readout);

    var steps = _radios(doc, 'Steps', 'mc-elev-step-' + id, [
      ['0', 'None'], ['2.5', '2.5 m', 'Band edges on the 2.5 m contour lines'], ['5', '5 m', 'Band edges on every second contour line']
    ], function (v) {
      var st = _copy(ctrl.state);
      st.step = Number(v);
      ctrl.set(st, true);
    });
    panel.appendChild(steps.el);
    box.appendChild(panel);

    var scale = sliderScale(ctrl.stops);
    // The heights of both handles, kept MIN_SPAN_M apart by moving the
    // other one; which is the handle that moved.
    // The handles' heights in metres: read back from a handle's place they
    // would round where the scale is coarser than 0.5 m (review F2).
    var shown = { min: 0, max: 0 };
    function setHandles(which, m, persist) {
      var a = which === lo ? m : shown.min;
      var b = which === hi ? m : shown.max;
      a = Math.max(SLIDER.min, Math.min(SLIDER.max - MIN_SPAN_M, a));
      b = Math.max(SLIDER.min + MIN_SPAN_M, Math.min(SLIDER.max, b));
      if (b - a < MIN_SPAN_M) { if (which === lo) b = a + MIN_SPAN_M; else a = b - MIN_SPAN_M; }
      ctrl.set({ mode: 'manual', min: a, max: b, step: ctrl.state.step }, persist);
      showHandles({ min: a, max: b });
    }
    [lo, hi].forEach(function (h) {
      h.addEventListener('input', function () { setHandles(h, scale.toM(Number(h.value)), false); });
      h.addEventListener('change', function () { setHandles(h, scale.toM(Number(h.value)), true); });
      h.addEventListener('keydown', function (e) {
        var d = KEY_STEP[e.key];
        var cur = h === lo ? shown.min : shown.max;
        var next = d ? cur + d : e.key === 'Home' ? SLIDER.min : e.key === 'End' ? SLIDER.max : null;
        if (next === null) return;
        e.preventDefault();
        setHandles(h, next, true);
      });
    });

    function showHandles(r) {
      shown = { min: r.min, max: r.max };
      lo.value = String(scale.toPos(r.min)); hi.value = String(scale.toPos(r.max));
      lo.setAttribute('aria-valuetext', _fmt(r.min) + ' m');
      hi.setAttribute('aria-valuetext', _fmt(r.max) + ' m');
      var p0 = scale.toPos(r.min) / POS_MAX, p1 = scale.toPos(r.max) / POS_MAX;
      fill.style.left = (p0 * 100) + '%';
      fill.style.width = (Math.max(0, p1 - p0) * 100) + '%';
      // The high handle on top, but the low one when both sit near the top
      // end, so it can still be moved down.
      hi.style.zIndex = '2';
      lo.style.zIndex = p0 > 0.9 ? '3' : '1';
    }

    function render(eff, st) {
      while (keySlot.firstChild) keySlot.removeChild(keySlot.firstChild);
      var key = eff.kind === 'range' ? buildRangeKey(doc, eff, ctrl.stops) : fixedKey(doc);
      if (eff.kind !== 'range') {
        key.className = 'mc-elev-legend-key';
        if (eff.step) {
          key.setAttribute('aria-label', key.getAttribute('aria-label') + ', in ' + eff.step + ' m steps');
          for (var i = 0; i < key.children.length; i++) {
            if (key.children[i].className === 'mc-elev-legend-bar') key.children[i].style.background = fixedSteppedBar(ctrl.stops, eff.step);
          }
        }
      }
      keySlot.appendChild(key);
      mode.inputs.forEach(function (i) { i.checked = i.value === st.mode; });
      steps.inputs.forEach(function (i) { i.checked = Number(i.value) === (st.step || 0); });
      var r = _shownRange(eff, ctrl.stops);
      showHandles(r);
      var what = st.mode === 'auto' && eff.kind !== 'range'
        ? 'Auto from zoom ' + AUTO_MIN_ZOOM + ': ' : '';
      readout.textContent = what + _fmt(r.min) + ' – ' + _fmt(r.max) + ' m';
    }
    ctrl.listen(render);
    render(ctrl.effective(), ctrl.state);
    return box;
  }

  // The range the handles show: the fixed ramp's 0..top, or the range's.
  function _shownRange(eff, stops) {
    if (eff.kind === 'range') return { min: eff.min, max: eff.max };
    return { min: stops[0].m, max: Math.min(SLIDER.max, stops[stops.length - 1].m) };
  }

  var api = {
    AUTO_MIN_ZOOM: AUTO_MIN_ZOOM, AUTO_QUANTUM_M: AUTO_QUANTUM_M, AUTO_PCT: AUTO_PCT, NOTICE_FRACTION: NOTICE_FRACTION,
    SAMPLE_STRIDE: SAMPLE_STRIDE, STEPS_M: STEPS_M, SLIDER: SLIDER, MIN_SPAN_M: MIN_SPAN_M,
    STORAGE_KEY: STORAGE_KEY, HASH_PARAM: HASH_PARAM, DEFAULT_STATE: DEFAULT_STATE, POS_MAX: POS_MAX, sliderScale: sliderScale,
    parseState: parseState, formatState: formatState, isDefault: isDefault,
    rampAt: rampAt, rangeTable: rangeTable, fixedSteppedTable: fixedSteppedTable,
    addHeights: addHeights, percentileDm: percentileDm, snapOut: snapOut, noticeable: noticeable, effective: effective,
    Controller: Controller, attach: attach, buildRangeKey: buildRangeKey, buildLegend: buildLegend
  };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.ElevationRange = api;
})(typeof window !== 'undefined' ? window : this);
