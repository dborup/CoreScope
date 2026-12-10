/* === CoreScope — dagi-outline.js (the selected Danish area on a map, #740 M3b) === */
'use strict';

/*
 * Draws the DAGI filter's selected area as one outline on a Leaflet map.
 *
 * create({ L, map, fetchJson, decode, color, escape }):
 *   fetchJson(query)  a Promise of GET /api/config/dagi/polygons?<query>
 *                     (the browser caches it: max-age plus an ETag).
 *   decode(resp)      DagiFilter.decodeRings.
 *   color()           the outline colour from a CSS variable; '' leaves
 *                     Leaflet's default.
 *   escape(s)         HTML-escapes the credit, which Leaflet's attribution
 *                     control renders as HTML.
 *   className         optional (#1221): the path's class, 'dagi-outline'
 *                     by default (the Map's link outline adds its own).
 *   fitTo(bounds)     optional (#1040 M1): does the fit in place of the
 *                     map's own fitBounds with 24 px padding (Live's kiosk
 *                     fits with its safe-area inset and refits on resize).
 *
 * The instance:
 *   show(query, {fit})  draws query's area, replacing any other outline at
 *                       once. fit: zoom to it, once it has loaded (a user's
 *                       pick, or the first outline of a page that fitOnLoad()
 *                       says fits). Only the latest
 *                       area draws or fits; a call for the area still
 *                       loading joins that load, and a fit asked by either
 *                       call is kept.
 *   clear()             removes the outline; an answer still in flight is
 *                       dropped.
 *   query()             the area drawn or loading, '' for none.
 *   setVisible(v)       the Map's "Selected area outline" checkbox: a hidden
 *                       outline is still loaded and fitted, but off the map.
 *   bounds()            a Promise of the drawn area's [[s, w], [n, e]] once
 *                       the load in flight has settled; null for none or a
 *                       failed load (#1221: the Map's ?observer= fit).
 *
 * chooseBoundary({ area, dagi, linkArea }) — the Map draws one selected
 * boundary at a time (#740 plan §4.6): 'area' when an Area with an outline
 * is selected (area: true), otherwise 'dagi' when DAGI has a polygon query,
 * else 'none'. linkArea: the page's link names a Danish area, which then
 * holds the slot over a saved Area while DAGI has a query (#740 owner
 * decision of 2026-12-10, "the address always decides": a saved Area is not
 * in the address). The page drops it once the viewer picks an Area.
 *
 * applyBoundary({ map, areaLayer, areaPending, outline, dagiQuery, on, fit,
 * linkArea })
 * puts chooseBoundary's answer on a map (Map and Live, #1055 M2): the Area
 * layer (a Leaflet layer or null) is added or removed, the DAGI outline (a
 * create() instance or null) shown or cleared; on is the outline checkbox,
 * fit a user's pick or fitOnLoad()'s answer, linkArea as chooseBoundary's.
 * Returns whether a boundary is
 * drawable, i.e. whether the checkbox should show.
 *
 * fitOnLoad({ linkArea, ownView, kiosk }) — whether the first outline a Map
 * or Live mount draws (after DagiFilter.ready()) fits the map to the area.
 * #740 owner decision of 2026-12-10, which replaces decision 7: yes when
 * the link the page was opened with names an area (linkArea, so on a cold
 * start and an in-app link alike), even over a saved map view and with the
 * outline hidden; not when that link also carries a view of its own
 * (ownView: lat/lon/zoom, a node, a path profile, a reach, a followed
 * packet), which it states more precisely; always in Live's kiosk, whose
 * fitTo does the fit. The address decides: a saved choice draws where the
 * map already looks while it is not in the link, and fits like any link
 * once it is (Live writes it into the hash, so a reload fits). Later
 * refreshes pass fit false, so a pan or zoom after the fit holds until the
 * next load.
 *
 * create()'s opts.onFit(), if given, runs after each fit: Live restores its
 * saved view only when the outline has not fitted the map first.
 *
 * One request per area: decoded areas are kept (at most CACHE_MAX), and
 * nothing is fetched on a pan or a zoom.
 */
(function () {
  var CACHE_MAX = 4;

  function create(opts) {
    var L = opts.L, map = opts.map;
    var cache = new Map(); // query → decoded area, oldest first
    var layer = null;
    var current = '';
    var pending = null; // the load of current in flight: {fit, done}
    var generation = 0;
    var visible = true;

    function load(query) {
      if (cache.has(query)) return Promise.resolve(cache.get(query));
      return Promise.resolve(opts.fetchJson(query)).then(function (resp) {
        var area = opts.decode(resp);
        area.credit = resp && typeof resp.credit === 'string' ? resp.credit : '';
        cache.set(query, area);
        if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value);
        return area;
      });
    }

    function remove() {
      if (layer) map.removeLayer(layer);
      layer = null;
    }

    function draw(area) {
      var style = { weight: 2, opacity: 0.9, fillOpacity: 0.06, interactive: false, className: opts.className || 'dagi-outline' };
      var c = opts.color();
      if (c) { style.color = c; style.fillColor = c; }
      if (area.credit) style.attribution = opts.escape(area.credit);
      layer = L.polygon(area.rings, style);
      if (visible) layer.addTo(map);
    }

    function setVisible(v) {
      visible = !!v;
      if (!layer) return;
      if (visible && !map.hasLayer(layer)) layer.addTo(map);
      else if (!visible && map.hasLayer(layer)) map.removeLayer(layer);
    }

    function show(query, o) {
      var fit = !!(o && o.fit);
      if (query === current && layer) {
        generation++;
        if (fit) fitArea(cache.get(query));
        return Promise.resolve();
      }
      // The same area still loading: join that load and keep its fit. A
      // redraw of the slot meanwhile (Live's Area outline init, #1040
      // review F1) would otherwise drop a pick's or a kiosk's fit.
      if (query === current && pending) {
        pending.fit = pending.fit || fit;
        return pending.done;
      }
      var gen = ++generation;
      var p = { fit: fit, done: null };
      remove();
      current = query;
      pending = p;
      p.done = load(query).then(function (area) {
        if (gen !== generation) return;
        pending = null;
        if (!area.rings.length) return;
        draw(area);
        if (p.fit) fitArea(area);
      }, function () {
        if (gen !== generation) return;
        pending = null;
        current = ''; // not cached: the next show() asks again
      });
      return p.done;
    }

    function fitArea(area) {
      if (!area || !area.bounds) return;
      if (opts.fitTo) opts.fitTo(area.bounds);
      else map.fitBounds(area.bounds, { padding: [24, 24] });
      if (opts.onFit) opts.onFit();
    }

    function clear() {
      generation++;
      current = '';
      remove();
    }

    // #1221: the drawn area's bounds ([[s, w], [n, e]]) once the load in
    // flight (if any) has settled; null with no area or a failed load.
    function bounds() {
      var wait = pending ? pending.done : Promise.resolve();
      return wait.then(function () {
        var area = current && cache.get(current);
        return (area && area.bounds) || null;
      });
    }

    return {
      show: show,
      clear: clear,
      bounds: bounds,
      setVisible: setVisible,
      query: function () { return current; },
      cacheSize: function () { return cache.size; },
    };
  }

  function chooseBoundary(sel) {
    if (sel && sel.linkArea && sel.dagi) return 'dagi';
    if (sel && sel.area) return 'area';
    if (sel && sel.dagi) return 'dagi';
    return 'none';
  }

  function fitOnLoad(o) {
    return !!(o && (o.kiosk || (o.linkArea && !o.ownView)));
  }

  function applyBoundary(o) {
    var which = chooseBoundary({ area: !!o.areaLayer || !!o.areaPending, dagi: o.dagiQuery, linkArea: !!o.linkArea });
    if (o.areaLayer) {
      if (which === 'area' && o.on) o.areaLayer.addTo(o.map);
      else o.map.removeLayer(o.areaLayer);
    }
    if (o.outline) {
      if (which === 'dagi') {
        o.outline.setVisible(o.on);
        o.outline.show(o.dagiQuery, { fit: !!o.fit });
      } else {
        o.outline.clear();
      }
    }
    return which === 'dagi' || (which === 'area' && !!o.areaLayer);
  }

  window.DagiOutline = { create: create, chooseBoundary: chooseBoundary, applyBoundary: applyBoundary, fitOnLoad: fitOnLoad };
})();
