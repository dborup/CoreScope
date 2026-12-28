/* === CoreScope — my-mesh-map.js (#1303 M4) ===
 *
 * The opt-in My Mesh map panel: a "Show map" button above the cards, closed
 * by default on every width and deep-linked as map=1 (home.js writes it).
 *
 *   - Nothing of Leaflet runs until the panel is opened: no map, no tile,
 *     no listener. Closing it removes the map (map.remove()), so a closed
 *     panel holds nothing, and destroy() (leaving Home) closes it.
 *   - It draws my nodes, the direct observers that heard them and a line
 *     from each node to each of those observers, from
 *     MyMeshReach.mapData(...): the summary and the /observers index the
 *     page already has, so opening it asks for tiles only.
 *   - The tiles are the node maps' (nodes.js _applyTilesToNodeMap: the
 *     viewer's theme provider and its credit), repainted on a theme change
 *     through ThemeWatch, like the Propagation map (#1111).
 *   - On a coarse pointer one finger does not drag the map, so a swipe that
 *     starts on it scrolls the page (#1111); zoom is on the +/- buttons.
 *   - Tooltips are DOM nodes built with textContent: no node or observer
 *     name reaches an HTML string.
 *
 * create(opts) -> { setData(data), setOpen(open), isOpen(), destroy() }.
 * opts: doc, host (an empty element), open (start open), deps:
 *   { L, applyTiles(map), themeWatch (ThemeWatch or null), coarse() -> bool,
 *     geo (GeoDistance) }, on: { toggle(open) }.
 */
'use strict';

(function (root) {
  var SPRITE = '/icons/phosphor-sprite.svg#';
  var SVG_NS = 'http://www.w3.org/2000/svg';
  // The view when nothing has a position: Denmark, like the Propagation map.
  var EMPTY_VIEW = { center: [56, 11], zoom: 6 };

  // #1751: the tooltips are display only, so a name drops its direction
  // marks (stripDirectionMarks, app.js); without app.js it is as given.
  function el(doc, tag, cls, text) {
    var e = doc.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = typeof root.stripDirectionMarks === 'function' ? root.stripDirectionMarks(text) : String(text);
    return e;
  }
  function icon(doc, glyph) {
    var svg = doc.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('class', 'ph-icon');
    svg.setAttribute('aria-hidden', 'true');
    var use = doc.createElementNS(SVG_NS, 'use');
    use.setAttribute('href', SPRITE + glyph);
    svg.appendChild(use);
    return svg;
  }
  function tip(doc, title, line) {
    var t = el(doc, 'span', 'mm-map-tip');
    t.appendChild(el(doc, 'strong', null, title));
    if (line) { t.appendChild(doc.createElement('br')); t.appendChild(doc.createTextNode(line)); }
    return t;
  }

  /** noteText(data) -> the line under the map: what is drawn and what is not. */
  function noteText(data) {
    var d = data || { nodes: [], observers: [], lines: [], unplaced: 0 };
    var parts = [d.nodes.length + (d.nodes.length === 1 ? ' node' : ' nodes'),
      d.observers.length + (d.observers.length === 1 ? ' observer' : ' observers') + ' with a GPS position heard them directly'];
    var s = parts.join(' · ') + '.';
    if (d.unplaced) s += ' ' + d.unplaced + (d.unplaced === 1 ? ' of your nodes has' : ' of your nodes have') + ' no position and ' + (d.unplaced === 1 ? 'is' : 'are') + ' not drawn.';
    return s;
  }

  function create(opts) {
    var doc = opts.doc || root.document;
    var host = opts.host, deps = opts.deps || {}, on = opts.on || {};
    var data = null, open = false, map = null, group = null, tiles = null, unwatch = null, fitted = false;

    var toggle = el(doc, 'button', 'btn btn-secondary mm-map-toggle');
    toggle.type = 'button';
    toggle.setAttribute('data-testid', 'my-mesh-map-toggle');
    toggle.setAttribute('aria-controls', 'myMeshMapBox');
    var label = el(doc, 'span');
    toggle.append(icon(doc, 'ph-map-trifold'), label);
    var box = el(doc, 'div', 'mm-map-box');
    box.id = 'myMeshMapBox';
    box.hidden = true;
    var canvas = el(doc, 'div', 'mm-map-canvas');
    canvas.setAttribute('role', 'region');
    canvas.setAttribute('aria-label', 'Map of my nodes and the observers that heard them');
    var note = el(doc, 'p', 'mm-map-note');
    box.append(canvas, note);
    host.replaceChildren(toggle, box);
    host.hidden = false;

    function syncButton() {
      toggle.setAttribute('aria-expanded', String(open));
      label.textContent = open ? 'Hide map' : 'Show map';
    }

    function draw() {
      if (!map || !data) return;
      var L = deps.L;
      group.clearLayers();
      // Each tooltip is a DOM node (tip(): textContent), made on its own
      // line, so no name ever reaches bindTooltip as an HTML string.
      data.lines.forEach(function (l) {
        var meta = (l.snr == null ? 'no SNR' : 'SNR ' + l.snr.toFixed(1) + ' dB') + (l.km == null ? '' : ' · ' + deps.geo.formatKm(l.km));
        var lineTip = tip(doc, l.name, meta);
        L.polyline([l.from, l.to], { className: 'mm-map-line', weight: 2, opacity: 0.8 })
          .bindTooltip(lineTip, { sticky: true }).addTo(group);
      });
      data.observers.forEach(function (o) {
        var obsTip = tip(doc, o.name, 'Observer');
        L.circleMarker(o.point, { radius: 5, className: 'mm-map-observer', weight: 2, fillOpacity: 0.9 })
          .bindTooltip(obsTip).addTo(group);
      });
      data.nodes.forEach(function (n) {
        var nodeTip = tip(doc, n.name, 'My node');
        L.circleMarker(n.point, { radius: 8, className: 'mm-map-node', weight: 2, fillOpacity: 0.9 })
          .bindTooltip(nodeTip).addTo(group);
      });
      note.textContent = noteText(data);
      // The first draw of an opened map fits everything; later data (a WS
      // refresh) keeps the reader's view.
      if (!fitted) {
        fitted = true;
        if (data.bounds.length) map.fitBounds(data.bounds, { padding: [24, 24], maxZoom: 12 });
        else map.setView(EMPTY_VIEW.center, EMPTY_VIEW.zoom);
      }
    }

    function applyTiles() {
      if (tiles) { try { map.removeLayer(tiles); } catch (e) { /* already gone */ } }
      tiles = deps.applyTiles ? deps.applyTiles(map) : null;
    }

    function openMap() {
      var L = deps.L;
      if (!L || map) return;
      var coarse = deps.coarse ? !!deps.coarse() : false;
      map = L.map(canvas, { zoomControl: true, scrollWheelZoom: false, dragging: !coarse, tap: false, attributionControl: false });
      applyTiles();
      // #752: made with attributionControl: false, the map takes the
      // registry's compact credit (the tile helper adds it too; the call is
      // idempotent and keeps the credit whatever applyTiles is).
      if (typeof root.MC_ensureAttribution === 'function') root.MC_ensureAttribution(map, { compact: true });
      if (deps.themeWatch && deps.themeWatch.watch) {
        unwatch = deps.themeWatch.watch(function () { return doc.documentElement.getAttribute('data-theme') || ''; }, function () {
          if (map) applyTiles();
        });
      }
      group = L.featureGroup().addTo(map);
      fitted = false;
      if (data) draw(); else map.setView(EMPTY_VIEW.center, EMPTY_VIEW.zoom);
    }

    function closeMap() {
      if (unwatch) { unwatch(); unwatch = null; }
      if (map) {
        // Leaflet 1.9.4 ends an animated zoom from a 250 ms setTimeout that
        // remove() does not cancel; it then reads the removed map pane
        // ("_leaflet_pos"). With the flag cleared that callback returns
        // early (as map.js does). #1303 M6: a customizer change or Reset
        // All can close the panel at any moment, mid-zoom included.
        map._animatingZoom = false;
        map.remove();
        map = null;
      }
      group = null;
      tiles = null;
    }

    function setOpen(v) {
      v = !!v;
      if (v === open) return;
      open = v;
      box.hidden = !open;
      syncButton();
      // The box is shown before the map is made, so Leaflet reads its size.
      if (open) openMap(); else closeMap();
    }

    toggle.addEventListener('click', function () {
      setOpen(!open);
      if (on.toggle) on.toggle(open);
    });

    syncButton();
    if (opts.open) setOpen(true);

    return {
      /** setData(MyMeshReach.mapData(...)): drawn now when open, else kept. */
      setData: function (d) { data = d; if (map) draw(); else note.textContent = noteText(d); },
      setOpen: setOpen,
      isOpen: function () { return open; },
      leaflet: function () { return map; },
      destroy: function () { closeMap(); open = false; host.replaceChildren(); host.hidden = true; }
    };
  }

  root.MyMeshMap = { create: create, noteText: noteText };
})(typeof window !== 'undefined' ? window : this);
