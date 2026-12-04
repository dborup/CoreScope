/* === CoreScope — dagi-choropleth.js (the Areas (DAGI) choropleth, #1002 M3) === */
'use strict';

/*
 * Colours every area of one DAGI layer by a comparison metric on a Leaflet
 * map (Analytics › Areas (DAGI), "Show map").
 *
 * create({ L, map, doc, fetchJson, decode, readVar, escape, onPick }):
 *   fetchJson(query)  a Promise of GET /api/config/dagi/polygons?<query>
 *                     (the browser caches it: max-age plus an ETag).
 *   decode(resp, vertex)  DagiFilter.decodeRings, called once per area with
 *                     that area's features (no second decoder); vertex makes
 *                     Leaflet's own LatLngs.
 *   readVar(name)     a CSS variable's value (--dagi-choro-1…5, -none).
 *   escape(s)         HTML-escapes the credit, which Leaflet's attribution
 *                     control renders as HTML.
 *   onPick(key)       a click on an area: its row key.
 *
 * The instance:
 *   show(layer, rows, valueOf, fmt)  fetches the layer's polygons once
 *       (a second call during the load waits on the same request),
 *       draws one shape per row key (a street-postcode group's features are
 *       one shape) and colours it. Only the latest call draws.
 *   restyle(rows, valueOf, fmt)      a metric or theme change: setStyle
 *       (fill and outline) on the same shapes, no request.
 *   themeSignature()  the current values of every colour variable it reads,
 *       for ThemeWatch.watch (the tab restyles when it changes).
 *   legend(fmt)   the current scale's legend items.
 *   timing()      {layer, decodeMs, drawMs, paintMs, shapes} of the last
 *                 draw; paintMs (to the first frame after it) is set two
 *                 animation frames later, null until then.
 *
 * The scale: five quantile classes of the rows' unrounded values. A row
 * with no value, and Christiansø (outsideKommune: 0.35 km², one node there
 * is 286 per 100 km²), are left out of the scale and drawn in the no-data
 * colour (#1002 owner decision 5). Zero is a value.
 *
 * #1034 M2, the gap mode: show() and restyle() take a fifth argument
 * {gap: true}. Then valueOf(r) is 1 for an area of the gap list and 0 for
 * any other, and the map has two colours: --dagi-gap for the gap areas
 * (Christiansø too: it is a kommune like any other here) and the no-data
 * colour for the rest. The same shapes are restyled; nothing is fetched.
 *
 * #1119: the tooltip's third line is the area's population ("Population:
 * 63,214", "—" when unknown), from the rows' `population` (the server sums
 * landsdel and region from their kommuner): no request of its own.
 */
(function () {
  var STEPS = 5;
  var NO_DATA = '--dagi-choro-none';
  // #1034 M2: the gap mode's one colour, and its slot (not a ramp step).
  var GAP_VAR = '--dagi-gap';
  var GAP_SLOT = 'gap';

  /* ---------- pure helpers (tested) ---------- */

  /** The tooltip's population line: grouped as en-US, a dash for none. */
  function popText(v) {
    var n = num(v);
    return 'Population: ' + (n == null || n < 0 ? '\u2014' : Math.round(n).toLocaleString('en-US'));
  }

  function num(v) {
    if (v == null || v === '' || typeof v === 'boolean') return null;
    var n = Number(v);
    return isFinite(n) ? n : null;
  }

  /** Upper-inclusive class edges for k quantile classes: ascending, no
   *  repeats, none at or above the largest value (so no class is empty). */
  function quantileEdges(values, k) {
    var s = values.slice().sort(function (a, b) { return a - b; });
    var n = s.length, out = [];
    if (!n) return out;
    var max = s[n - 1];
    for (var i = 1; i < k; i++) {
      var e = s[Math.ceil((i * n) / k) - 1];
      if (e < max && (!out.length || e > out[out.length - 1])) out.push(e);
    }
    return out;
  }

  /** The class of v: how many edges lie below it. */
  function classOf(v, edges) {
    var c = 0;
    while (c < edges.length && edges[c] < v) c++;
    return c;
  }

  /** The ramp step (1..STEPS) of class b of `classes`, spread evenly; a
   *  single class takes the middle step. */
  function rampSlot(b, classes) {
    if (classes <= 1) return Math.ceil(STEPS / 2);
    return 1 + Math.round((b * (STEPS - 1)) / (classes - 1));
  }

  function colorVar(slot) {
    if (slot === GAP_SLOT) return GAP_VAR;
    return slot >= 1 && slot <= STEPS && slot === Math.floor(slot) ? '--dagi-choro-' + slot : NO_DATA;
  }

  function rowKey(r) { return String(r && r.code); }

  /** The scale of rows: {values, edges, classes, max, slotOf: key → slot
   *  (0 = no data), lows/highs per class}. */
  function scale(rows, valueOf) {
    var values = [], slotOf = new Map();
    var vals = [];
    (rows || []).forEach(function (r) {
      var v = r && !r.outsideKommune ? num(valueOf(r)) : null;
      vals.push(v);
      if (v != null) values.push(v);
    });
    var edges = quantileEdges(values, STEPS);
    var classes = values.length ? edges.length + 1 : 0;
    var lows = [], highs = [];
    (rows || []).forEach(function (r, i) {
      var v = vals[i];
      if (v == null) { slotOf.set(rowKey(r), 0); return; }
      var c = classOf(v, edges);
      if (lows[c] == null || v < lows[c]) lows[c] = v;
      if (highs[c] == null || v > highs[c]) highs[c] = v;
      slotOf.set(rowKey(r), rampSlot(c, classes));
    });
    var max = values.length ? Math.max.apply(null, values) : null;
    return { values: values, edges: edges, classes: classes, max: max, lows: lows, highs: highs, slotOf: slotOf };
  }

  /** #1034 M2: the gap mode's scale: a gap area (valueOf 1) takes
   *  GAP_SLOT, any other area the no-data slot. count: the gap areas. */
  function gapScale(rows, valueOf) {
    var slotOf = new Map(), count = 0;
    (rows || []).forEach(function (r) {
      var on = num(valueOf(r)) > 0;
      if (on) count++;
      slotOf.set(rowKey(r), on ? GAP_SLOT : 0);
    });
    return { gap: true, count: count, values: [], edges: [], classes: 0, max: null, lows: [], highs: [], slotOf: slotOf };
  }

  /** Legend items [{cssVar, from, to, label}], one per class, then no data.
   *  fmt is the metric's own format (the comparison's convention). In the
   *  gap mode: the gap colour (fmt(1) and how many), then the rest (fmt(0)). */
  function legend(s, fmt) {
    if (s.gap) {
      return [{ cssVar: GAP_VAR, from: 1, to: 1, label: fmt(1) + ' (' + s.count + ')' },
        { cssVar: NO_DATA, from: 0, to: 0, label: fmt(0) }];
    }
    var out = [];
    for (var c = 0; c < s.classes; c++) {
      var from = s.lows[c], to = s.highs[c];
      if (from == null) continue;
      out.push({ cssVar: colorVar(rampSlot(c, s.classes)), from: from, to: to,
        label: from === to ? fmt(from) : fmt(from) + ' – ' + fmt(to) });
    }
    out.push({ cssVar: NO_DATA, from: null, to: null, label: 'No data' });
    return out;
  }

  /** Every CSS variable the map's colours come from. */
  var THEME_VARS = (function () {
    var v = [];
    for (var i = 1; i <= STEPS; i++) v.push(colorVar(i));
    return v.concat([NO_DATA, GAP_VAR, '--border', '--text-muted']);
  })();

  /* ---------- the layer ---------- */

  /**
   * Leaflet's Polygon and FeatureGroup, minus work a choropleth of 605
   * postnummer shapes (44K vertices) does not need; what they draw is what
   * L.polygon draws (the E2E compares every path's d on one map):
   *
   *  Shape(rings, options, bounds): rings of L.LatLng from the decoder, and
   *    its bounds. Leaflet's _setLatLngs converts and bounds every vertex
   *    again; this keeps them (the decoder's rings leave the closing vertex
   *    implicit, so there is none to drop).
   *    _projectLatlngs makes the same points in the same order as
   *    latLngToLayerPoint (project, transform at the zoom's scale, round,
   *    minus the pixel origin) without the per-vertex scale and origin
   *    lookups. _clipPoints skips the clipping pass for a shape that lies
   *    inside the clip box (the fitted map): there every point is inside,
   *    and the clipper hands back the same points. The shapes keep
   *    Leaflet's focus listeners: Chromium makes an SVG path focusable
   *    once it has them, which is what puts every shape in the Tab order
   *    and gives a tapped one its focus ring.
   *  Group: the map's one tooltip (one per shape cost a tooltip and its
   *    listeners per shape). Leaflet marks every shape of a group as
   *    described by the tooltip when it opens; this marks the one under the
   *    pointer, as a shape's own tooltip does.
   */
  function shapeClasses(L) {
    var Polygon = L.Polygon, LatLng = L.LatLng;
    var Shape = Polygon.extend({
      initialize: function (rings, options, bounds) {
        this._decodedBounds = bounds;
        Polygon.prototype.initialize.call(this, rings, options);
      },
      _setLatLngs: function (rings) {
        var b = this._decodedBounds;
        this._decodedBounds = null;
        if (!b) return Polygon.prototype._setLatLngs.call(this, rings); // a later setLatLngs
        this._bounds = L.latLngBounds(b[0], b[1]);
        this._latlngs = rings; // the decoder's rings never repeat their first vertex
      },
      _projectLatlngs: function (latlngs, result, pxBounds) {
        if (!(latlngs[0] && latlngs[0][0] instanceof LatLng)) {
          return Polygon.prototype._projectLatlngs.call(this, latlngs, result, pxBounds);
        }
        var m = this._map, crs = m.options.crs, proj = crs.projection, tr = crs.transformation;
        var scale = crs.scale(m.getZoom()), origin = m.getPixelOrigin();
        for (var r = 0; r < latlngs.length; r++) {
          var src = latlngs[r], ring = new Array(src.length);
          for (var i = 0; i < src.length; i++) {
            ring[i] = tr._transform(proj.project(src[i]), scale)._round()._subtract(origin);
            pxBounds.extend(ring[i]);
          }
          result.push(ring);
        }
      },
      _clipPoints: function () {
        var b = this._renderer._bounds, w = this.options.weight, r = this._rawPxBounds;
        if (r && r.min.x >= b.min.x - w && r.min.y >= b.min.y - w && r.max.x <= b.max.x + w && r.max.y <= b.max.y + w) {
          this._parts = this._rings.slice();
          return;
        }
        Polygon.prototype._clipPoints.call(this);
      },
    });
    var Group = L.FeatureGroup.extend({
      _setAriaDescribedByOnLayer: function (layer) {
        if (this._tooltip && layer === this._tooltip._source) L.FeatureGroup.prototype._setAriaDescribedByOnLayer.call(this, layer);
      },
    });
    return { Shape: Shape, Group: Group };
  }

  /** The scale for a draw: the gap mode's two colours, else the quantiles. */
  function scaleFor(rows, valueOf, mode) {
    return mode && mode.gap ? gapScale(rows, valueOf) : scale(rows, valueOf);
  }

  function now() {
    return typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now();
  }

  function create(opts) {
    var L = opts.L, map = opts.map, doc = opts.doc || document;
    var cls = shapeClasses(L);
    function latLng(lat, lon) { return new L.LatLng(lat, lon); }
    // layer → the Promise of its polygon answer, set when the request starts,
    // so a second show() during the load waits on the same request (one
    // entry per layer seen, at most the 4 layers; a failure drops it).
    var cache = new Map();
    var group = null, shapes = new Map(), current = '', generation = 0;
    var lastScale = null, lastTiming = null;

    /** Their current values, joined: ThemeWatch compares it to tell a
     *  change that moves the map's colours from one that does not. */
    function themeSignature() { return THEME_VARS.map(function (n) { return opts.readVar(n) || ''; }).join('|'); }

    function color(slot) {
      var v = opts.readVar(colorVar(slot));
      if (!v && !slot) v = opts.readVar('--border');
      return v;
    }

    function load(layer) {
      if (cache.has(layer)) return cache.get(layer);
      var p = Promise.resolve(opts.fetchJson('layer=' + encodeURIComponent(layer)));
      cache.set(layer, p);
      p.catch(function () { if (cache.get(layer) === p) cache.delete(layer); }); // asked again next time
      return p;
    }

    function outline() { return opts.readVar('--text-muted') || undefined; }

    function remove() {
      if (group) map.removeLayer(group);
      group = null;
      shapes = new Map();
    }

    /** The tooltip of shape sh, built when it opens (Leaflet calls the
     *  group's content function then, with the shape under the pointer),
     *  so a draw makes no tooltip DOM: name, value and population (#1119)
     *  as textContent, so an area name cannot inject markup. */
    function tooltipOf(sh) {
      var tip = doc.createElement('div');
      tip.className = 'dagi-choro-tip';
      tip.appendChild(doc.createElement('strong')).textContent = sh.name;
      tip.appendChild(doc.createElement('div')).textContent = sh.label;
      tip.appendChild(doc.createElement('div')).textContent = popText(sh.pop);
      return tip;
    }

    /** Every colour the map uses, read once: the ramp slots 0 (no data)
     *  to STEPS and the outline. A read per shape cost 12 ms of a
     *  4x-throttled postnummer draw. */
    function colours() {
      var pal = [];
      for (var i = 0; i <= STEPS; i++) pal.push(color(i));
      pal[GAP_SLOT] = color(GAP_SLOT);
      return { pal: pal, line: outline() };
    }

    /** Draws resp's shapes already in their colours: col and sc are read
     *  before the paths exist, so reading them forces no style recalc of
     *  605 new paths, and no setStyle pass follows the draw. */
    function draw(layer, resp, col, sc) {
      var t0 = now();
      var byKey = new Map(); // row key → {name, features}
      (resp.features || []).forEach(function (f) {
        var k = String(f.group || f.code);
        var e = byKey.get(k);
        if (!e) byKey.set(k, e = { name: f.name || k, features: [] });
        e.features.push(f);
      });
      var decoded = [];
      byKey.forEach(function (e, k) {
        var d = opts.decode({ quantum: resp.quantum, features: e.features }, latLng);
        if (d.rings.length) decoded.push({ key: k, name: e.name, d: d });
      });
      var t1 = now();
      var list = [];
      var s = Infinity, w = Infinity, n = -Infinity, ea = -Infinity;
      decoded.forEach(function (x) {
        var sh = { poly: null, name: x.name, label: '', pop: null };
        var p = sh.poly = new cls.Shape(x.d.rings, { weight: 0.6, opacity: 0.9, fillOpacity: 0.72, className: 'dagi-choro-shape dagi-choro-k-' + String(x.key).replace(/[^\w-]/g, ''), color: col.line, fillColor: col.pal[sc.slotOf.get(x.key) || 0] }, x.d.bounds);
        p.key = x.key;
        p.on('click', function () { if (opts.onPick) opts.onPick(x.key); });
        shapes.set(x.key, sh);
        list.push(p);
        var b = x.d.bounds;
        if (b[0][0] < s) s = b[0][0]; if (b[0][1] < w) w = b[0][1];
        if (b[1][0] > n) n = b[1][0]; if (b[1][1] > ea) ea = b[1][1];
      });
      var gopts = {};
      if (typeof resp.credit === 'string' && resp.credit) gopts.attribution = opts.escape(resp.credit);
      group = new cls.Group(list, gopts);
      group.bindTooltip(function (layer) { return tooltipOf(shapes.get(layer.key)); }, { sticky: true });
      group.addTo(map);
      if (list.length && map.fitBounds) map.fitBounds([[s, w], [n, ea]], { padding: [8, 8] });
      var t = lastTiming = { layer: layer, decodeMs: t1 - t0, drawMs: now() - t1, shapes: list.length, paintMs: null };
      // paintMs: decode, draw and the first frame after it (two frames: the
      // one that paints, then the next one starts).
      if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(function () { requestAnimationFrame(function () { t.paintMs = now() - t0; }); });
      }
    }

    /** The shapes' tooltip labels for rows, and with col their colours. */
    function apply(rows, valueOf, fmt, sc, col) {
      var byKey = new Map();
      (rows || []).forEach(function (r) { byKey.set(rowKey(r), r); });
      shapes.forEach(function (sh, k) {
        if (col) sh.poly.setStyle({ fillColor: col.pal[sc.slotOf.get(k) || 0], color: col.line });
        var r = byKey.get(k);
        var v = r ? num(valueOf(r)) : null;
        var label = v == null ? 'No data' : fmt(v);
        if (r && r.outsideKommune && !sc.gap) label += ' (outside the colour scale)';
        sh.name = (r && r.name) || sh.name;
        sh.label = label;
        sh.pop = r ? r.population : null;
      });
      lastScale = sc;
      return sc;
    }

    /** A metric or theme change: every colour is read again (the fills and
     *  the outline), so the map and the legend use the same ramp. */
    function restyle(rows, valueOf, fmt, mode) {
      return apply(rows, valueOf, fmt, scaleFor(rows, valueOf, mode), colours());
    }

    function show(layer, rows, valueOf, fmt, mode) {
      var gen = ++generation;
      if (layer === current && group) { restyle(rows, valueOf, fmt, mode); return Promise.resolve(); }
      remove();
      current = layer;
      return load(layer).then(function (resp) {
        if (gen !== generation) return;
        var sc = scaleFor(rows, valueOf, mode);
        draw(layer, resp, colours(), sc);
        apply(rows, valueOf, fmt, sc, null);
      }, function (err) {
        if (gen === generation) current = ''; // not cached: the next show() asks again
        throw err;
      });
    }

    return {
      show: show,
      restyle: restyle,
      legend: function (fmt) { return lastScale ? legend(lastScale, fmt) : []; },
      layer: function () { return current; },
      timing: function () { return lastTiming; },
      themeSignature: themeSignature,
      destroy: function () { generation++; current = ''; remove(); },
    };
  }

  window.DagiChoropleth = {
    create: create,
    THEME_VARS: THEME_VARS,
    _test: { popText: popText, shapeClasses: shapeClasses, quantileEdges: quantileEdges, classOf: classOf, rampSlot: rampSlot, colorVar: colorVar, scale: scale, legend: legend, gapScale: gapScale, scaleFor: scaleFor },
  };
})();
