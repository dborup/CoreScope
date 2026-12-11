/* #1197 M3 — what an approximate observer's map marker rests on.
 *
 * When the popup of an approximate (#1122 postnummer) observer opens, the
 * Map asks GET /api/observers/approx-neighbors?ids=<id>&limit=20 (#1197 M1)
 * once, and draws into its route layer:
 *   - a thin dashed line from the marker to each neighbour;
 *   - a circle centred on the marker with a diameter equal to the spread
 *     (the widest distance between two neighbours), labelled "Neighbours
 *     spread over X km", only for 2 or more neighbours (owner decision on
 *     #1197: it shows how far apart they are, not a precision);
 *   - a small dot for a neighbour that is not on the map (outside the
 *     filters), labelled with its name, so every line ends on something.
 * The popup gains a "Placed from N neighbours" row. Everything is cleared
 * when the popup closes or another one opens, and an answer that comes
 * after that is dropped.
 *
 * The server leaves an observer out of the answer when its list is
 * withheld (a neighbour hidden or blacklisted since the last rebuild,
 * #1197 M1): nothing is drawn then and the popup keeps its count only.
 * Hidden neighbours are never in a served list, so they are never drawn.
 *
 * Every text (a neighbour's name, the labels) goes in with textContent:
 * no HTML is parsed. Colours are the CSS variables --obs-approx-line and
 * --obs-approx-spread (style.css, customizer obsApproxLine/obsApproxSpread),
 * read when the overlay is drawn.
 *
 * Cost: one request per popup open, none per marker or render; building
 * and drawing is O(neighbours), at most 20.
 */
(function () {
  'use strict';

  var LIMIT = 20;
  var KM_PER_DEG_LAT = 111.32;
  var SHEET_EDGE = 8; // px between a docked sheet and the map's side edge

  function num(v) {
    var n = Number(v);
    return Number.isFinite(n) ? n : 0;
  }

  function validPoint(lat, lon) {
    return typeof lat === 'number' && typeof lon === 'number' && Number.isFinite(lat) && Number.isFinite(lon) &&
      lat >= -90 && lat <= 90 && lon >= -180 && lon <= 180 && !(lat === 0 && lon === 0);
  }

  // requestPath is the one request a popup open makes.
  function requestPath(id) {
    return '/observers/approx-neighbors?ids=' + encodeURIComponent(String(id || '')) + '&limit=' + LIMIT;
  }

  // findSet is id's entry in an approx-neighbors answer, or null (the list
  // is withheld, or the observer is unknown, hidden or not placed).
  function findSet(resp, id) {
    var list = resp && Array.isArray(resp.observers) ? resp.observers : [];
    var want = String(id || '').toLowerCase();
    for (var i = 0; i < list.length; i++) {
      if (list[i] && String(list[i].id || '').toLowerCase() === want) return list[i];
    }
    return null;
  }

  // neighbourName is the name shown for a neighbour: its own, or the first
  // 8 characters of its key.
  function neighbourName(nb) {
    if (nb.name) return String(nb.name);
    return String(nb.pubkey || '').slice(0, 8) + '…';
  }

  // build is what the overlay draws for the marker at center from set, or
  // null when there is nothing to draw (no set, or no neighbour with a
  // position). onMapKeys holds the lowercase keys of the markers on the map.
  //   lines:  [{from: [lat, lon], to: [lat, lon], pubkey, name}]
  //   dots:   [{lat, lon, pubkey, name}] the neighbours not on the map
  //   circle: {lat, lon, radiusM, spreadKm, label} or null (fewer than 2)
  //   count:  the placement's neighbour count, for the popup row
  function build(center, set, onMapKeys) {
    if (!center || !validPoint(center.lat, center.lon) || !set || !Array.isArray(set.neighbors)) return null;
    var from = [center.lat, center.lon];
    var lines = [], dots = [];
    for (var i = 0; i < set.neighbors.length && i < LIMIT; i++) {
      var nb = set.neighbors[i];
      if (!nb || !validPoint(nb.lat, nb.lon)) continue;
      var key = String(nb.pubkey || '').toLowerCase();
      var name = neighbourName(nb);
      lines.push({ from: from, to: [nb.lat, nb.lon], pubkey: key, name: name });
      if (!onMapKeys || !onMapKeys.has(key)) dots.push({ lat: nb.lat, lon: nb.lon, pubkey: key, name: name });
    }
    if (!lines.length) return null;
    var spreadKm = num(set.spreadKm);
    var circle = null;
    if (lines.length >= 2 && spreadKm > 0) {
      circle = { lat: center.lat, lon: center.lon, radiusM: spreadKm * 1000 / 2, spreadKm: spreadKm,
        label: 'Neighbours spread over ' + spreadKm.toFixed(1) + ' km' };
    }
    var count = Math.max(lines.length, Math.floor(num(set.neighborCount)));
    return { center: from, lines: lines, dots: dots, circle: circle, count: count };
  }

  // popupRow is the popup's "Placed from N neighbours" row: [dt, dd].
  function popupRow(model, doc) {
    var d = doc || document;
    var dt = d.createElement('dt');
    dt.className = 'obs-approx-placed-from';
    dt.textContent = 'Placed from';
    var dd = d.createElement('dd');
    dd.className = 'obs-approx-placed-from';
    dd.setAttribute('data-testid', 'obs-approx-placed-from');
    dd.textContent = model.count + (model.count === 1 ? ' neighbour' : ' neighbours');
    return [dt, dd];
  }

  // addPopupRow puts the row into the popup element's <dl>, once. Returns
  // whether it added it.
  function addPopupRow(box, model, doc) {
    var dl = box && box.querySelector && box.querySelector('dl');
    if (!dl || dl.querySelector('[data-testid="obs-approx-placed-from"]')) return false;
    var row = popupRow(model, doc);
    dl.appendChild(row[0]);
    dl.appendChild(row[1]);
    return true;
  }

  // removePopupRow takes the row out again. Leaflet keeps a marker's popup
  // content between opens, so a row left in would show on a later open
  // whose list is withheld.
  function removePopupRow(box) {
    var dd = box && box.querySelector && box.querySelector('[data-testid="obs-approx-placed-from"]');
    if (!dd || !dd.parentNode) return false;
    var dt = dd.previousElementSibling;
    if (dt && dt.className === 'obs-approx-placed-from') dt.parentNode.removeChild(dt);
    dd.parentNode.removeChild(dd);
    return true;
  }

  // colors reads the overlay's CSS variables now, so a theme switch or a
  // customizer edit shows on the next open.
  function colors(doc) {
    var d = doc || document;
    var cs = d && d.documentElement && typeof getComputedStyle === 'function' ? getComputedStyle(d.documentElement) : null;
    function v(name) { return cs ? String(cs.getPropertyValue(name) || '').trim() : ''; }
    var role = v('--mc-role-observer');
    return { line: v('--obs-approx-line') || role || 'currentColor', spread: v('--obs-approx-spread') || role || 'currentColor' };
  }

  function textEl(d, cls, text) {
    var el = d.createElement('span');
    el.className = cls;
    el.textContent = text;
    return el;
  }

  // circleExtent is the circle's north, south, east and west points, so the
  // fitted view shows all of it (PR#1240 review F2).
  function circleExtent(c) {
    var dLat = c.radiusM / 1000 / KM_PER_DEG_LAT;
    var cos = Math.cos(c.lat * Math.PI / 180);
    var dLon = cos > 1e-6 ? dLat / cos : 0;
    return [[c.lat + dLat, c.lon], [c.lat - dLat, c.lon], [c.lat, c.lon + dLon], [c.lat, c.lon - dLon]];
  }

  // draw adds the model's shapes to layer (a Leaflet LayerGroup) with the
  // Leaflet namespace L; returns the point sets to fit the view to, best
  // first (chooseFit): the marker, the neighbours and all of the circle;
  // then with only the circle's label point; then the marker and the
  // neighbours alone. Without a circle there is one set.
  function draw(L, layer, model, col, doc) {
    var d = doc || document;
    var pts = [model.center], circlePts = null, labelPt = null;
    if (model.circle) {
      var c = model.circle;
      L.circle([c.lat, c.lon], {
        radius: c.radiusM, color: col.spread, weight: 1, opacity: 0.7, dashArray: '2 6',
        fillColor: col.spread, fillOpacity: 0.06, interactive: false, className: 'obs-approx-spread',
      }).addTo(layer);
      var north = [c.lat + c.radiusM / 1000 / KM_PER_DEG_LAT, c.lon];
      L.tooltip({ permanent: true, direction: 'top', className: 'obs-approx-spread-label', interactive: false })
        .setLatLng(north).setContent(textEl(d, 'obs-approx-spread-text', c.label)).addTo(layer);
      circlePts = circleExtent(c);
      labelPt = north;
    }
    for (var i = 0; i < model.lines.length; i++) {
      var ln = model.lines[i];
      L.polyline([ln.from, ln.to], {
        color: col.line, weight: 2, opacity: 0.9, dashArray: '5 5', interactive: false, className: 'obs-approx-line',
      }).addTo(layer);
      pts.push(ln.to);
    }
    for (var j = 0; j < model.dots.length; j++) {
      var dt = model.dots[j];
      // An element, not a string: Leaflet would parse a string as HTML.
      var tip = textEl(d, 'obs-approx-nb-name', dt.name);
      // The name is a permanent label: any click on the map, a vector's
      // too, closes the open popup (Leaflet's preclick) and with it this
      // overlay, so nothing here may need a tap to be read.
      L.circleMarker([dt.lat, dt.lon], {
        radius: 4, color: col.line, weight: 1, fillColor: col.line, fillOpacity: 0.9, className: 'obs-approx-nb-dot', interactive: false,
      }).bindTooltip(tip, { permanent: true, direction: 'auto', className: 'obs-approx-nb-label', interactive: false }).addTo(layer);
    }
    if (!circlePts) return [pts];
    return [pts.concat(circlePts), pts.concat([labelPt]), pts];
  }

  // chooseFit is the first of fits (draw) whose fitted zoom, zoomFor(pts),
  // is minZoom or more, as {pts, clamp: false}; else the last at minZoom,
  // {pts, clamp: true}. With clustering on, a zoom out that clusters the
  // popup's marker closes the popup and the overlay with it (#979), so the
  // fit never goes below the zoom the marker stands alone at: the circle
  // gives way first, then its label.
  function chooseFit(fits, zoomFor, minZoom) {
    var min = Number.isFinite(minZoom) ? minZoom : -Infinity;
    for (var i = 0; i < fits.length; i++) {
      if (zoomFor(fits[i]) >= min) return { pts: fits[i], clamp: false };
    }
    return { pts: fits[fits.length - 1], clamp: true };
  }

  // fitPadding is the fitBounds padding for a map of mapH px whose open
  // popup takes popupPx px of it. Docked as a sheet at the map's bottom
  // (sheetOffset), the band is the sheet's measured height at the bottom,
  // and every line, dot and the circle are fitted above it. Above its
  // marker (only when it could not be docked) the popup's band is kept
  // free at the top. At most 60% of the map goes to it.
  function fitPadding(mapH, popupPx, docked) {
    var pad = 24;
    var cover = Math.max(0, Math.min(Math.floor(num(popupPx)), Math.floor(num(mapH) * 0.6)));
    if (docked) return { paddingTopLeft: [pad, pad], paddingBottomRight: [pad, pad + cover] };
    return { paddingTopLeft: [pad, pad + cover], paddingBottomRight: [pad, pad] };
  }

  // useSheet is whether the docked popup spans the map's width: on a phone
  // (the popup's finger-size width, style.css), where it is shorter so. A
  // popup sits above its marker, so it covers whatever lies north of it,
  // whatever the zoom: on a phone's short map that was most of the lines
  // (PR#1240 review F2), so it docks on every screen: at the map's bottom,
  // or at its right edge on a short wide map (sheetMode).
  function useSheet(win) {
    var w = win || (typeof window !== 'undefined' ? window : null);
    return !!(w && typeof w.matchMedia === 'function' && w.matchMedia('(max-width: 768px)').matches);
  }

  // sheetMode is where the docked popup goes on a mapW x mapH map, from
  // its own size as laid out at its usual width (sheetW x sheetH, the gap
  // under it included):
  //   'side'   at the map's right edge, the overlay fitted to its left,
  //            when a bottom sheet would take more than half the map's
  //            height and the side still leaves 40% of its width: a
  //            landscape phone, where a bottom sheet left the lines a
  //            strip of a few px (PR#1240 review N2);
  //   'full'   a bottom sheet across the map's width, on a phone (useSheet);
  //   'centre' a bottom sheet of its own width, centred.
  function sheetMode(mapW, mapH, sheetW, sheetH, phone) {
    var w = num(mapW), h = num(mapH);
    if (num(sheetH) > h * 0.5 && w - num(sheetW) - SHEET_EDGE >= w * 0.4) return 'side';
    return phone ? 'full' : 'centre';
  }

  // sidePadding is the fitBounds padding beside a side sheet sheetW px
  // wide on a map mapW px wide: the sheet's band and its edge are kept
  // free at the right, at most 60% of the map.
  function sidePadding(mapW, sheetW) {
    var pad = 24;
    var cover = Math.max(0, Math.min(Math.floor(num(sheetW)) + SHEET_EDGE, Math.floor(num(mapW) * 0.6)));
    return { paddingTopLeft: [pad, pad], paddingBottomRight: [pad + cover, pad] };
  }

  // sheetOffset is the popup offset that puts a popup anchored at marker
  // (container px; anchor is its marker's popup anchor) at the bottom of a
  // mapW x mapH map, its bottom gap px above the map's bottom edge:
  // centred, or with sideW (its width, px) at the right edge, SHEET_EDGE
  // px in. Leaflet places a popup's bottom centre at marker + anchor +
  // offset.
  function sheetOffset(mapW, mapH, marker, anchor, gap, sideW) {
    var ax = anchor ? num(anchor.x) : 0, ay = anchor ? num(anchor.y) : 0;
    return [Math.round(sheetCentreX(mapW, sideW) - num(marker.x) - ax), Math.round(num(mapH) - num(gap) - num(marker.y) - ay)];
  }
  // sheetCentreX is the x (container px) of a docked sheet's centre on a
  // map mapW px wide: the map's centre, or with sideW (the sheet's width)
  // SHEET_EDGE px in from its right edge.
  function sheetCentreX(mapW, sideW) {
    return num(sideW) > 0 ? num(mapW) - SHEET_EDGE - num(sideW) / 2 : num(mapW) / 2;
  }

  // sheetBox is the box (container px) a sheet sheetW x sheetH px takes
  // once docked (sheetOffset) on a mapW x mapH map, its bottom gap px
  // above the map's bottom edge: centred, or at the right edge with side.
  function sheetBox(mapW, mapH, sheetW, sheetH, gap, side) {
    var w = num(sheetW), cx = sheetCentreX(mapW, side ? w : 0), bottom = num(mapH) - num(gap);
    return { left: cx - w / 2, top: bottom - num(sheetH), right: cx + w / 2, bottom: bottom };
  }

  // coversAny is whether any of boxes ({left, top, right, bottom}, in the
  // same px as box) overlaps box. A box with no area (an element that is
  // not laid out, such as a collapsed panel) covers nothing, nor does one
  // that only touches box's edge. #1271: the map's chrome stacks above
  // every popup, so a docked sheet under any of it had its x covered.
  function coversAny(box, boxes) {
    for (var i = 0; i < (boxes ? boxes.length : 0); i++) {
      var b = boxes[i];
      if (!b || !(b.right > b.left) || !(b.bottom > b.top)) continue;
      if (b.left < box.right && b.right > box.left && b.top < box.bottom && b.bottom > box.top) return true;
    }
    return false;
  }

  // deepLinkTarget is the approximate observer #/map?node=<key> names, as
  // {id, lat, lon}, or null. Only an observer the Map draws as approximate
  // (ObserverApprox.mapEntries) counts.
  function deepLinkTarget(key, observers, OA) {
    var A = OA || (typeof window !== 'undefined' && window.ObserverApprox);
    if (!key || !A || typeof A.mapEntries !== 'function') return null;
    var want = String(key).toLowerCase();
    var list = A.mapEntries(observers || [], null);
    for (var i = 0; i < list.length; i++) {
      var o = list[i].obs;
      if (o && String(o.id || '').toLowerCase() === want) return { id: String(o.id), lat: list[i].lat, lon: list[i].lon };
    }
    return null;
  }

  // create is the open/close lifecycle, with its I/O injected:
  //   fetchSet(id) -> Promise of the approx-neighbors answer
  //   onMapKeys()  -> Set of lowercase marker keys on the map now
  //   show(model, popup) draws the model (and fits the view)
  //   clear()      removes what show drew
  // open(popup, obs, center) starts one request for an approximate
  // observer's popup (anything else only clears); close(popup) clears when
  // it is the overlay's popup. An answer for a popup that has closed, or
  // after another open, is dropped.
  function create(deps) {
    var seq = 0, current = null, shown = false;
    function reset() {
      seq++;
      current = null;
      if (shown) { shown = false; deps.clear(); }
    }
    function open(popup, obs, center) {
      reset();
      if (!popup || !obs || !obs.id || !center) return null;
      var token = seq;
      current = popup;
      return Promise.resolve().then(function () { return deps.fetchSet(obs.id); }).then(function (resp) {
        if (token !== seq || current !== popup || (popup.isOpen && !popup.isOpen())) return false;
        var model = build(center, findSet(resp, obs.id), deps.onMapKeys ? deps.onMapKeys() : null);
        if (!model) return false;
        shown = true;
        deps.show(model, popup);
        return true;
      }, function () { return false; });
    }
    function close(popup) {
      if (popup && popup === current) reset();
    }
    return { open: open, close: close, clear: reset, isShown: function () { return shown; } };
  }

  var api = {
    LIMIT: LIMIT, requestPath: requestPath, findSet: findSet, build: build, popupRow: popupRow, addPopupRow: addPopupRow, removePopupRow: removePopupRow,
    colors: colors, draw: draw, chooseFit: chooseFit, circleExtent: circleExtent, fitPadding: fitPadding, useSheet: useSheet, sheetMode: sheetMode, sidePadding: sidePadding,
    sheetOffset: sheetOffset, sheetBox: sheetBox, coversAny: coversAny, SHEET_EDGE: SHEET_EDGE,
    deepLinkTarget: deepLinkTarget, create: create,
  };
  if (typeof window !== 'undefined') window.ObserverApproxOverlay = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
