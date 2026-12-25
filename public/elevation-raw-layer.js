/* #1124 M2 — colour by elevation in the browser, from raw heights.
 *
 * The server's elevation-raw tile (internal/dhm/elevation_raw.go, encoding
 * dm16-v1) is the elevation id's DTM raster as heights, not colours: a
 * 256×256 RGBA PNG where an opaque pixel (alpha 255) holds the height in
 * decimetres as a big-endian int16 in R and G, and alpha 0 is no height
 * (nodata, the sea, outside Denmark). This file decodes each tile once
 * into an Int16Array and colours it on a canvas, so a new ramp or range
 * (M3) recolours the cached arrays with no server request.
 *
 * The ramp is the one the server colours the elevation id with (#860): its
 * stops are the elevation entry's legendM from /api/config/client and its
 * colours the --dhm-elevation-<m> CSS variables in public/style.css, which
 * cmd/server's TestDHM792_LegendCSSMatchesTheRamp pins to dhm.ElevationRamp.
 * Between stops a whole metre is the linear mix rounded per channel, the
 * server's rampPalette; a height is coloured by its whole metre
 * floor((dm+5)/10), clamped to the ramp, which the encoding makes equal to
 * the server's math.Round. So a tile drawn here is the server-rendered
 * elevation tile pixel for pixel (test-issue-1124-elevation-raw.js, on
 * fixtures the Go encoder wrote).
 *
 * Perf: decode is one pass over 65 536 pixels per tile, once per tile; a
 * colour pass is one table lookup per pixel (a 65 536-entry Uint32 table
 * indexed by the decimetre value, built once per ramp), written through a
 * Uint32 view of one shared ImageData. The arrays (128 KiB each) live in an
 * LRU with an explicit cap (CACHE_TILES) and are dropped when Leaflet
 * unloads their tile (pruned) or aborts it (dropped by a zoom while
 * loading: its fetch is cancelled and nothing it decodes is kept), so the
 * cache holds the live tiles and the cap is only a backstop.
 *
 * Pure functions are exported for Node tests (module.exports); in the
 * browser the API is window.ElevationRaw. The Leaflet layer is built only
 * when Leaflet is there. Until #1124 M3 brings controls, the page uses it
 * only behind a flag (map-tile-providers.js, localStorage mc-elevation-raw).
 */
(function (root) {
  'use strict';

  var TILE = 256;
  var PIXELS = TILE * TILE;
  // No height in a decoded array. An encoded -32768 (-3276.8 m, the
  // clamp) decodes as -32767 so it stays a height.
  var NODATA = -32768;
  // The LRU's cap: 128 arrays of 128 KiB = 16 MiB. A 1920×1080 view at one
  // zoom shows at most 9×6 = 54 tiles, plus Leaflet's keepBuffer.
  var CACHE_TILES = 128;

  var LITTLE_ENDIAN = new Uint8Array(new Uint32Array([0x01020304]).buffer)[0] === 4;

  /** Decodes one tile's RGBA bytes (getImageData order) into decimetres:
   *  an Int16Array of 65 536, NODATA where alpha is not 255. */
  function decode(rgba, out) {
    var h = out || new Int16Array(PIXELS);
    for (var i = 0, p = 0; i < PIXELS; i++, p += 4) {
      if (rgba[p + 3] !== 255) { h[i] = NODATA; continue; }
      var v = (rgba[p] << 8) | rgba[p + 1];
      if (v >= 32768) v -= 65536;
      h[i] = v === NODATA ? NODATA + 1 : v;
    }
    return h;
  }

  /** The colour of every whole metre 0..top of a ramp: stops [{m, r, g, b}]
   *  rising from 0 m, as RGB triplets. The server's rampPalette: between
   *  stops the linear mix, rounded per channel. */
  function metreColours(stops) {
    var top = stops[stops.length - 1].m;
    var out = new Uint8Array((top + 1) * 3);
    for (var m = 0; m <= top; m++) {
      var i = 1;
      while (i < stops.length - 1 && stops[i].m < m) i++;
      var a = stops[i - 1], b = stops[i];
      var t = (m - a.m) / (b.m - a.m);
      out[3 * m] = Math.round(a.r + (b.r - a.r) * t);
      out[3 * m + 1] = Math.round(a.g + (b.g - a.g) * t);
      out[3 * m + 2] = Math.round(a.b + (b.b - a.b) * t);
    }
    return out;
  }

  function _pack(r, g, b, a) {
    return (LITTLE_ENDIAN ? ((a << 24) | (b << 16) | (g << 8) | r) : ((r << 24) | (g << 16) | (b << 8) | a)) >>> 0;
  }

  /** The colour table of a ramp: for every int16 decimetre value dm (at
   *  index dm + 32768) its colour as one Uint32 in the platform's byte
   *  order, ready for a Uint32 view of ImageData; NODATA is transparent.
   *  The whole metre is floor((dm+5)/10) (the server's math.Round of the
   *  height, by the encoding), clamped to 0..top. */
  function rampTable(stops) {
    var colours = metreColours(stops);
    var top = colours.length / 3 - 1;
    var lut = new Uint32Array(65536);
    for (var dm = NODATA + 1; dm <= 32767; dm++) {
      var m = Math.floor((dm + 5) / 10);
      if (m < 0) m = 0; else if (m > top) m = top;
      lut[dm + 32768] = _pack(colours[3 * m], colours[3 * m + 1], colours[3 * m + 2], 255);
    }
    return lut;
  }

  /** Colours decimetres h into out32 (a Uint32 view of RGBA pixels). */
  function colour(h, lut, out32) {
    for (var i = 0; i < PIXELS; i++) out32[i] = lut[h[i] + 32768];
    return out32;
  }

  /** '#rrggbb' (or '#rgb') → [r, g, b]; null for anything else. */
  function parseHex(s) {
    var v = String(s == null ? '' : s).trim();
    var m = /^#([0-9a-f]{6})$/i.exec(v);
    if (m) return [parseInt(m[1].slice(0, 2), 16), parseInt(m[1].slice(2, 4), 16), parseInt(m[1].slice(4, 6), 16)];
    m = /^#([0-9a-f]{3})$/i.exec(v);
    if (m) return [0, 1, 2].map(function (i) { return parseInt(m[1][i] + m[1][i], 16); });
    return null;
  }

  /** The ramp's stops from legendM and a reader of the CSS variables
   *  (name → value): [{m, r, g, b}], or null if any colour is missing. */
  function stopsFromCSS(legendM, readVar) {
    var out = [];
    for (var i = 0; i < legendM.length; i++) {
      var c = parseHex(readVar('--dhm-elevation-' + legendM[i]));
      if (!c) return null;
      out.push({ m: legendM[i], r: c[0], g: c[1], b: c[2] });
    }
    return out;
  }

  /** A least-recently-used map with a cap; evicted values are dropped. */
  function LRU(cap) {
    this.cap = cap;
    this.map = new Map();
  }
  LRU.prototype.get = function (k) {
    var v = this.map.get(k);
    if (v !== undefined) { this.map.delete(k); this.map.set(k, v); }
    return v;
  };
  LRU.prototype.set = function (k, v) {
    this.map.delete(k);
    this.map.set(k, v);
    while (this.map.size > this.cap) this.map.delete(this.map.keys().next().value);
  };
  LRU.prototype.delete = function (k) { this.map.delete(k); };
  LRU.prototype.clear = function () { this.map.clear(); };
  Object.defineProperty(LRU.prototype, 'size', { get: function () { return this.map.size; } });

  /* ── The Leaflet layer ─────────────────────────────────────────────────
   * A WMS tile layer (so its tile URLs are exactly the elevation id's
   * shape, with layers=elevation-raw and the encoding id as styles) whose
   * tiles are canvases. Each tile is fetched once, decoded into the LRU and
   * coloured; recolour() repaints every live tile from its array. */
  var _Layer = null;

  function _layerClass(L) {
    if (_Layer) return _Layer;
    _Layer = L.TileLayer.WMS.extend({
      initialize: function (url, options, lut) {
        L.TileLayer.WMS.prototype.initialize.call(this, url, options);
        this._mcLut = lut;
        this._mcCache = new LRU(CACHE_TILES);
        this._mcImage = null; // the shared ImageData colour passes write into
        this._mcScratch = null; // the 2D context tiles are decoded on
        // A pruned tile fires tileunload; one of another zoom dropped while
        // loading fires only tileabort (TileLayer._abortLoading). Either
        // way it is gone: its array leaves the cache, its fetch is
        // cancelled, and a load still on its way keeps nothing (#1141 F3).
        this.on('tileunload tileabort', function (e) {
          var tile = e.tile;
          if (!tile) return;
          tile._mcGone = true;
          this._mcCache.delete(tile._mcKey);
          if (tile._mcAbort) tile._mcAbort.abort();
          this._mcSettleSoon();
        }, this);
      },
      // Leaflet ends a loading round (isLoading() false, `load`) only when
      // a tile finishes loading. A tile that leaves before it loads (a zoom
      // aborts it, a pan prunes it) never finishes here, so when the last
      // pending tile leaves that way the round would never end (#1141 N3).
      // After the synchronous move that dropped it (its _update may queue
      // new tiles), end the round as Leaflet's _tileReady does if no tile
      // is left loading.
      _mcSettleSoon: function () {
        if (this._mcSettlePending) return;
        this._mcSettlePending = true;
        var self = this;
        Promise.resolve().then(function () {
          self._mcSettlePending = false;
          if (!self._loading) return;
          if (!self._map) { self._loading = false; return; }
          if (!self._noTilesToLoad()) return;
          self._loading = false;
          self.fire('load');
          if (!self._map._fadeAnimated) L.Util.requestAnimFrame(self._pruneTiles, self);
          else setTimeout(L.Util.bind(self._pruneTiles, self), 250);
        });
      },
      createTile: function (coords, done) {
        var tile = document.createElement('canvas');
        tile.width = tile.height = TILE;
        tile._mcKey = this._tileCoordsToKey(coords);
        tile._mcUrl = this.getTileUrl(coords);
        // TileLayer._abortLoading drops a tile of another zoom unless it is
        // `complete` (an <img>'s flag): set when it has loaded, so a zoom
        // animation keeps the painted tiles as it keeps loaded images.
        tile.complete = false;
        this._mcLoad(tile, done);
        return tile;
      },
      /** Loads tile again, from the same URL: the one retry of a DHM
       *  placeholder, which map-tile-providers.js' retryPlaceholderTiles
       *  schedules for this layer as for the image overlays (#728 N3). */
      reloadTile: function (tile) { this._mcLoad(tile, null); },
      // Fetches, decodes, caches and paints tile. A DHM placeholder (a 1×1
      // PNG: busy, unavailable, outside) is a loaded, transparent tile
      // marked _mcPlaceholder, which the retry above accepts; a non-OK
      // answer or a network error is a tile error, as for an <img>.
      _mcLoad: function (tile, done) {
        var self = this;
        var ctl = typeof AbortController === 'function' ? new AbortController() : null;
        tile._mcAbort = ctl;
        fetch(tile._mcUrl, { credentials: 'same-origin', signal: ctl ? ctl.signal : undefined })
          .then(function (r) {
            if (!r.ok) throw new Error('HTTP ' + r.status);
            return r.blob();
          })
          .then(function (blob) { return tile._mcGone ? null : self._mcDecode(blob); })
          .then(function (h) {
            if (tile._mcGone) return;
            tile._mcPlaceholder = !h;
            if (h) {
              self._mcCache.set(tile._mcKey, h);
              self._mcPaint(tile, h);
            }
            tile.complete = true;
            if (done) done(null, tile);
          })
          .catch(function (err) {
            // A tile that left (its fetch aborted) is no tile error (F6).
            if (tile._mcGone || (err && err.name === 'AbortError')) return;
            tile.complete = true;
            if (done) done(err, tile);
          });
      },
      // The decimetres of a fetched tile, or null for anything but a
      // 256×256 image (a DHM placeholder is 1×1).
      _mcDecode: function (blob) {
        var self = this;
        var bitmap = typeof createImageBitmap === 'function'
          ? createImageBitmap(blob, { premultiplyAlpha: 'none', colorSpaceConversion: 'none' })
          : new Promise(function (resolve, reject) {
              var img = new Image(), u = URL.createObjectURL(blob);
              img.onload = function () { URL.revokeObjectURL(u); resolve(img); };
              img.onerror = function () { URL.revokeObjectURL(u); reject(new Error('decode')); };
              img.src = u;
            });
        return bitmap.then(function (b) {
          var h = null;
          if (b.width === TILE && b.height === TILE) {
            if (!self._mcScratch) {
              var c = document.createElement('canvas');
              c.width = c.height = TILE;
              self._mcScratch = c.getContext('2d', { willReadFrequently: true });
            }
            var ctx = self._mcScratch;
            ctx.clearRect(0, 0, TILE, TILE);
            ctx.drawImage(b, 0, 0);
            h = decode(ctx.getImageData(0, 0, TILE, TILE).data);
          }
          if (b.close) b.close();
          return h;
        });
      },
      _mcPaint: function (tile, h) {
        var ctx = tile.getContext('2d');
        if (!this._mcImage) this._mcImage = ctx.createImageData(TILE, TILE);
        colour(h, this._mcLut, new Uint32Array(this._mcImage.data.buffer));
        ctx.putImageData(this._mcImage, 0, 0);
      },
      /** Repaints every live tile from its cached heights, with lut if
       *  given (it then stays the layer's); no request. Returns how many
       *  tiles were painted. */
      recolour: function (lut) {
        if (lut) this._mcLut = lut;
        var n = 0;
        for (var key in this._tiles) {
          var el = this._tiles[key].el, h = this._mcCache.get(key);
          if (h && el) { this._mcPaint(el, h); n++; }
        }
        return n;
      },
      cachedTiles: function () { return this._mcCache.size; },
      /** #1124 M3: the cached heights of tile key, or null; does not
       *  refresh the key's place in the LRU. */
      heights: function (key) { return this._mcCache.map.get(key) || null; }
    });
    return _Layer;
  }

  /** The canvas layer: url and WMS options as L.tileLayer.wms takes them
   *  (layers elevation-raw, styles its encoding id), coloured by lut. */
  function layer(url, options, lut) {
    var L = root.L;
    if (!L || !L.TileLayer || !L.TileLayer.WMS) return null;
    var C = _layerClass(L);
    return new C(url, options, lut);
  }

  var api = {
    TILE: TILE, NODATA: NODATA, CACHE_TILES: CACHE_TILES,
    decode: decode, metreColours: metreColours, rampTable: rampTable, colour: colour, pack: _pack,
    parseHex: parseHex, stopsFromCSS: stopsFromCSS, LRU: LRU, layer: layer
  };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.ElevationRaw = api;
})(typeof window !== 'undefined' ? window : this);
