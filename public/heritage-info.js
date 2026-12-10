/* heritage-info.js — click-for-info on the protected ancient monuments
 * overlay (#723 M2), shared by the Map and Live pages.
 *
 * The overlay itself (map-tile-providers.js, #723 M1) is a WMS image with
 * no feature data. When it is on and the map is at its minZoom (12) or
 * closer, a click on the map asks GET /api/terrain/heritage for that point
 * and shows what the register says in a small popup: every protection
 * zone holding the point or within the server's radius, best first, up to
 * five and then "+N more" (#1033), each with the dataset's own type,
 * dating, status and numbers, and whether the point is inside it. No
 * advice is given (the profile warning is #723 M3), and there is no link:
 * no stable public URL for a monument could be documented.
 *
 * Click precedence — anything else on the map wins:
 *   - nothing happens while the overlay is off, below its minZoom,
 *     outside its bounds (Denmark) or without the server's heritage block,
 *     so no request is made then;
 *   - the host's own modes win (Map: profile picking and dragging A/B,
 *     passed in as isBusy); busy is read at 'preclick' too, so a pick that
 *     disarms the picker in the same click still wins;
 *   - a click on a marker, a path, a popup or a control, or one a layer
 *     stopped, belongs to that layer.
 *
 * One request per click; a new click aborts the previous one and only the
 * latest answer is rendered. Turning the overlay off closes the popup.
 *
 * The popup is built with createElement + textContent only: dataset text
 * is never parsed as HTML. Colours come from style.css variables.
 */
(function (global) {
  'use strict';

  var ENDPOINT = '/api/terrain/heritage';
  // The most zones the popup lists; the server sends no more (#1033).
  var MAX_ZONES = 5;
  // Clicks on these belong to something else on the map.
  var OWNED = '.leaflet-interactive, .leaflet-marker-icon, .leaflet-popup, .leaflet-control';

  function defaultConfig() {
    return typeof global.MC_getHeritageConfig === 'function' ? global.MC_getHeritageConfig() : null;
  }

  // bounds is the overlay's [[south, west], [north, east]]; none: no limit.
  // Also the Skråfoto node action's coverage test (skraafoto.js, #818).
  function inBounds(bounds, lat, lon) {
    if (!Array.isArray(bounds) || bounds.length !== 2) return true;
    return lat >= bounds[0][0] && lat <= bounds[1][0] && lon >= bounds[0][1] && lon <= bounds[1][1];
  }

  // A tap on the map while the layer control is open only closes the
  // control; it is no lookup (#839 finding 7). Leaflet collapses the
  // control on the tap's compatibility mouseleave, before preclick, so the
  // state is read when the finger goes down (attach: pointerdown).
  function layerControlOpen(map) {
    var c = map && map.getContainer && map.getContainer();
    return !!(c && c.querySelector && c.querySelector('.leaflet-control-layers-expanded'));
  }

  function ownedTarget(ev) {
    if (!ev) return false;
    if (ev._stopped) return true;
    var t = ev.target;
    return !!(t && typeof t.closest === 'function' && t.closest(OWNED));
  }

  // ── Popup content ────────────────────────────────────────────────────────

  function el(doc, tag, cls, text) {
    var e = doc.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = String(text);
    return e;
  }

  function wrap(doc) { return el(doc, 'div', 'mc-heritage-info'); }

  function message(doc, text) {
    var w = wrap(doc);
    w.appendChild(el(doc, 'div', 'mc-heritage-msg', text));
    return w;
  }

  function row(doc, dl, label, value) {
    if (value == null || value === '') return;
    dl.appendChild(el(doc, 'dt', null, label));
    dl.appendChild(el(doc, 'dd', null, value));
  }

  function str(v) { return typeof v === 'string' ? v : ''; }

  // One zone: its type as the title, then the dataset's fields.
  function zoneItem(doc, z) {
    var li = el(doc, 'li', 'mc-heritage-zone');
    li.appendChild(el(doc, 'div', 'mc-heritage-title', str(z.type) || 'Protection zone'));
    var dl = el(doc, 'dl', 'mc-heritage-fields');
    row(doc, dl, 'Dating', str(z.dating));
    row(doc, dl, 'Status', str(z.status));
    row(doc, dl, 'Protection no.', str(z.protectionNumber));
    row(doc, dl, 'System no.', str(z.systemNumber));
    row(doc, dl, 'Inside protection zone', z.insideZone === true ? 'Yes' : 'No');
    var d = z.distanceM;
    if (z.insideZone !== true && typeof d === 'number' && isFinite(d)) row(doc, dl, 'Distance to zone', Math.round(d) + ' m');
    li.appendChild(dl);
    return li;
  }

  // The zones to list, best first, at most MAX_ZONES: the answer's zones,
  // or its nearest alone from a server without the list.
  function listedZones(resp) {
    var zs = Array.isArray(resp.zones) ? resp.zones : [resp.nearest];
    var out = [];
    for (var i = 0; i < zs.length && out.length < MAX_ZONES; i++) {
      if (zs[i] && typeof zs[i] === 'object') out.push(zs[i]);
    }
    return out;
  }

  /* buildContent turns one /api/terrain/heritage answer into the popup's
   * element: every zone at the point, up to MAX_ZONES, then "+N more"
   * (#1033). Every value is set as text. */
  function buildContent(doc, resp) {
    if (!resp || typeof resp !== 'object') return message(doc, 'Monument information is unavailable right now.');
    var w = wrap(doc);
    var zones = listedZones(resp);
    var r = Number(resp.radiusM);
    var within = ' within ' + (isFinite(r) ? Math.round(r) : '') + ' m';
    var count = Number(resp.count);
    var total = isFinite(count) && count > zones.length ? Math.floor(count) : zones.length;
    if (!zones.length) {
      w.appendChild(el(doc, 'div', 'mc-heritage-msg', 'No protection zone' + within + ' of this point.'));
    } else {
      if (total > 1) w.appendChild(el(doc, 'div', 'mc-heritage-count', total + ' protection zones' + within));
      var list = el(doc, 'ul', 'mc-heritage-zones');
      for (var i = 0; i < zones.length; i++) list.appendChild(zoneItem(doc, zones[i]));
      w.appendChild(list);
      var more = total - zones.length;
      if (more > 0) w.appendChild(el(doc, 'div', 'mc-heritage-more', '+' + more + ' more zone' + (more === 1 ? '' : 's')));
    }
    if (resp.truncated === true) w.appendChild(el(doc, 'div', 'mc-heritage-note', 'Many zones here: this answer may be incomplete.'));
    if (str(resp.attribution)) w.appendChild(el(doc, 'div', 'mc-heritage-credit', resp.attribution));
    return w;
  }

  function buildFailure(doc, status, retryAfter) {
    if (status === 429) {
      var s = parseInt(retryAfter, 10);
      return message(doc, 'Too many lookups' + (s > 0 ? ': try again in ' + s + ' s.' : '; try again shortly.'));
    }
    return message(doc, 'Monument information is unavailable right now.');
  }

  // ── Map wiring ───────────────────────────────────────────────────────────

  /* attach wires click-for-info to a Leaflet map. opts (all optional):
   *   isBusy()  — true while the host owns map clicks (Map: profile tool);
   *   config()  — the heritage client block (default MC_getHeritageConfig);
   *   layer()   — the overlay layer (default map._mcHeritageLayer, which
   *               map-tile-providers.js keeps);
   *   fetch, document — injected for tests.
   * Returns { detach }. */
  function attach(map, opts) {
    opts = opts || {};
    var isBusy = opts.isBusy || function () { return false; };
    var config = opts.config || defaultConfig;
    var layer = opts.layer || function () { return map._mcHeritageLayer; };
    var doFetch = opts.fetch || function (u, i) { return global.fetch(u, i); };
    var doc = opts.document || global.document;
    var busyAtPress = false;
    var controlOpenAtDown = false;
    var container = map.getContainer ? map.getContainer() : null;
    var seq = 0;
    var ctrl = null;
    var popup = null;

    function overlayOn() {
      var l = layer();
      return !!(l && map.hasLayer(l));
    }

    function abort() {
      seq++;
      if (ctrl) { try { ctrl.abort(); } catch (_) {} }
      ctrl = null;
    }

    function show(latlng, content) {
      if (!popup) {
        popup = global.L.popup({ className: 'mc-heritage-popup', maxWidth: 260, autoPanPadding: [16, 16] });
        popup.on('remove', abort);
      }
      // Room measured before every layout, as for the antenna popup: clear
      // of the zoom/layers column, the gear and the ruler, scrolling inside
      // the map on a phone (#839 finding 2, #841 F6).
      var fit = global.MapChromeFit;
      if (fit) fit.fitPopup(map, popup, latlng);
      popup.setLatLng(latlng).setContent(content);
      if (!popup.isOpen()) popup.openOn(map);
    }

    function onPreclick(e) {
      busyAtPress = !!isBusy() || ownedTarget(e && e.originalEvent) || controlOpenAtDown || layerControlOpen(map);
      controlOpenAtDown = false;
    }

    function onClick(e) {
      var pressedBusy = busyAtPress;
      busyAtPress = false;
      if (pressedBusy || isBusy() || !e || !e.latlng || ownedTarget(e.originalEvent)) return;
      var cfg = config();
      if (!cfg || !overlayOn() || map.getZoom() < cfg.minZoom) return;
      var lat = Number(e.latlng.lat), lon = Number(e.latlng.lng);
      if (!inBounds(cfg.bounds, lat, lon)) return;
      abort();
      var mine = seq;
      ctrl = typeof global.AbortController === 'function' ? new global.AbortController() : null;
      var url = ENDPOINT + '?lat=' + lat.toFixed(6) + '&lon=' + lon.toFixed(6);
      show(e.latlng, message(doc, 'Looking up protected monuments…'));
      doFetch(url, { signal: ctrl ? ctrl.signal : undefined, headers: { Accept: 'application/json' } })
        .then(function (r) {
          if (!r.ok) return { fail: buildFailure(doc, r.status, r.headers && r.headers.get('Retry-After')) };
          return r.json().then(function (body) { return { body: body }; });
        })
        .then(function (res) {
          if (!res || mine !== seq) return;
          show(e.latlng, res.fail || buildContent(doc, res.body));
        })
        .catch(function () {
          if (mine === seq) show(e.latlng, buildFailure(doc, 0));
        });
    }

    function onOverlayRemove(e) {
      if (!e || e.layer !== layer()) return;
      abort();
      if (popup) map.closePopup(popup);
    }

    function onDown() { controlOpenAtDown = layerControlOpen(map); }

    if (container && container.addEventListener) {
      container.addEventListener('pointerdown', onDown, true);
      container.addEventListener('touchstart', onDown, { capture: true, passive: true });
    }
    map.on('preclick', onPreclick);
    map.on('click', onClick);
    map.on('overlayremove', onOverlayRemove);
    return {
      detach: function () {
        abort();
        if (container && container.removeEventListener) {
          container.removeEventListener('pointerdown', onDown, true);
          container.removeEventListener('touchstart', onDown, { capture: true, passive: true });
        }
        map.off('preclick', onPreclick);
        map.off('click', onClick);
        map.off('overlayremove', onOverlayRemove);
        if (popup) map.closePopup(popup);
      }
    };
  }

  global.HeritageInfo = { attach: attach, buildContent: buildContent, inBounds: inBounds };
})(typeof window !== 'undefined' ? window : this);
