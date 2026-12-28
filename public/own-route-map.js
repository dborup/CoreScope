/* === CoreScope — own-route-map.js (gateway downlink) ===
 *
 * The map in the picker of an owner's own route, on the node page only:
 * the node itself, the repeaters chosen so far in order with a line to the
 * node (solid where MeshView has evidence for the link, dashed where it has
 * none), and every repeater the next step may go to that has a position.
 * A tap on one picks it, by the same rules as its button in the list; the
 * list and the search stay the way with a keyboard or a screen reader.
 *
 * The positions come with the hops call's answer (OwnRoute.index), so the
 * map makes no call of its own. The observer has no position there: the
 * line starts at the first repeater.
 *
 * Leaflet, the page and the colours are given in, so a test runs it on a
 * fake Leaflet. Names go into tooltips as text nodes, never as HTML.
 *
 *   OwnRouteMap.create(o) → { draw(view), remove() }
 *     o.L, o.doc        Leaflet and the page's DOM
 *     o.container       the element the map fills
 *     o.pick(prefix)    a tap on a repeater
 *     o.target          { lat, lon, name } of the node, or null
 *     o.page            the window: its _applyTilesToNodeMap(map) lays the
 *                       node page's own tiles and credits them, as for the
 *                       page's other small maps
 *     o.cssVar(name)    a CSS variable's value, for the colours
 *     o.ResizeObserver  to follow the container's size (optional)
 *   view = { chain: [{ prefix, name, lat, lon }], links: [bool, …],
 *            choices: [{ prefix, name, lat, lon, evidence, allowed }],
 *            disabled }
 *     links is OwnRoute.linksOf as booleans: observer → hop … → the node.
 *
 *   OwnRouteMap.forNode(root, n) → the picker's opts.map for node n, or
 *     null without Leaflet.
 */
(function (root) {
  'use strict';

  // The dot and the unseen edge around it: 2 × 8 + 28 = a 44 px tap area.
  var RADIUS = 8;
  var EDGE = 28;
  var DASH = '6 6';
  // The first view keeps clear of the zoom buttons in its top left corner,
  // so no marker it was fitted to lies under them.
  var FIT = { paddingTopLeft: [56, 28], paddingBottomRight: [28, 28], maxZoom: 14 };

  function create(o) {
    var L = o.L;
    var doc = o.doc;
    var cssVar = typeof o.cssVar === 'function' ? o.cssVar : function () { return ''; };
    var map = null, renderer = null, observer = null, dead = false, fitted = false, last = null;
    // prefix → { marker, name, state, allowed } for every repeater drawn once.
    var markers = {};
    var chainLayers = [];

    // Every label is a span holding text, never an HTML string; it is made on
    // its own line and handed to Leaflet, the way the XSS check reads safely.
    // #1751: a name in a label drops its direction marks (stripDirectionMarks,
    // app.js); without app.js (unit tests) it is as given.
    function plain(t) {
      return typeof root.stripDirectionMarks === 'function' ? root.stripDirectionMarks(t) : t;
    }
    function textNode(t) {
      var e = doc.createElement('span');
      e.textContent = plain(t);
      return e;
    }
    function at(p) { return root.OwnRoute.position(p && p.lat, p && p.lon); }

    function make() {
      renderer = L.svg({ padding: 0.5 });
      // No zoom by the scroll wheel (the page scrolls past the map) nor by a
      // double tap: Leaflet takes two taps within 200 ms anywhere on the map
      // for one, so picking two repeaters quickly zoomed in. The buttons and
      // a pinch zoom.
      map = L.map(o.container, { renderer: renderer, zoomControl: true, attributionControl: false, scrollWheelZoom: false,
        doubleClickZoom: false });
      // The tiles the viewer chose, with the compact credit their provider
      // requires (the map is made without Leaflet's own control).
      if (o.page && typeof o.page._applyTilesToNodeMap === 'function') o.page._applyTilesToNodeMap(map);
      var t = at(o.target);
      if (t) {
        var targetLabel = textNode(o.target.name || 'This repeater');
        L.circleMarker(t, { renderer: renderer, radius: 9, color: cssVar('--surface-0'), weight: 3, opacity: 1,
          fillColor: cssVar('--text'), fillOpacity: 1, interactive: false, className: 'or-map-target' })
          .bindTooltip(targetLabel, { permanent: true, direction: 'top' })
          .addTo(map);
      }
      if (typeof o.ResizeObserver === 'function') {
        observer = new o.ResizeObserver(function () {
          if (dead) return;
          map.invalidateSize();
          if (!fitted && last) fit(last);
        });
        observer.observe(o.container);
      }
    }

    // The first time the map has a size: the node, the chain and the
    // choices with evidence (all of them when none has). Never again, so
    // the view stays where the reader moved it.
    function fit(view) {
      if (!o.container || !(o.container.clientWidth > 0)) return;
      var pts = [];
      var t = at(o.target);
      if (t) pts.push(t);
      view.chain.forEach(function (c) { var p = at(c); if (p) pts.push(p); });
      var heard = view.choices.filter(function (c) { return c.evidence; });
      (heard.length ? heard : view.choices).forEach(function (c) { var p = at(c); if (p) pts.push(p); });
      if (!pts.length) return;
      fitted = true;
      if (pts.length === 1) map.setView(pts[0], 12);
      else map.fitBounds(pts, FIT);
    }

    function stateOf(c, disabled) {
      if (!c.allowed || disabled) return 'off';
      return c.evidence ? 'heard' : 'unproven';
    }
    var COLOUR = { heard: '--accent', unproven: '--text-muted', off: '--border' };
    var FILL = { heard: 0.9, unproven: 0.6, off: 0.5 };

    function choice(c, disabled) {
      var m = markers[c.prefix];
      var state = stateOf(c, disabled);
      var colour = cssVar(COLOUR[state]);
      var style = { color: colour, fillColor: colour, fillOpacity: FILL[state] };
      if (!m) {
        m = markers[c.prefix] = { prefix: c.prefix, label: textNode(''), state: '', allowed: false };
        m.marker = L.circleMarker(at(c), Object.assign({ renderer: renderer, radius: RADIUS, weight: EDGE, opacity: 0,
          className: 'or-map-choice or-map-' + c.prefix }, style));
        m.marker.bindTooltip(m.label, { direction: 'top' });
        m.marker.on('click', function () {
          if (!dead && m.state !== 'off' && m.allowed) o.pick(c.prefix);
        });
        // Leaflet makes the element only once the map has a view, and anew
        // each time the marker is added: mark it then too.
        m.marker.on('add', function () { mark(m); });
      } else if (m.state !== state) {
        m.marker.setStyle(style);
      }
      m.state = state;
      m.allowed = c.allowed;
      m.label.textContent = plain(c.name || c.prefix) + ' (' + c.prefix + ')' +
        (!c.allowed ? ' · not allowed here' : !c.evidence ? ' · no evidence' : '');
      if (!map.hasLayer(m.marker)) m.marker.addTo(map);
      mark(m);
      return m;
    }

    // The element says its prefix and its state, for the page's tests.
    function mark(m) {
      var e = m.marker.getElement();
      if (!e) return;
      e.setAttribute('data-prefix', m.prefix);
      e.setAttribute('data-state', m.state);
    }

    // The chain's few layers are made anew each time: at most four steps.
    function chain(view) {
      chainLayers.forEach(function (l) { l.remove(); });
      chainLayers = [];
      var accent = cssVar('--accent');
      var pts = view.chain.map(at);
      pts.push(at(o.target));
      for (var i = 1; i < pts.length; i++) {
        if (!pts[i - 1] || !pts[i]) continue;
        // links[0] is observer → first hop; links[i] ends at pts[i].
        var proven = view.links[i] === true;
        chainLayers.push(L.polyline([pts[i - 1], pts[i]], { renderer: renderer, color: accent, weight: 3, opacity: 0.9,
          dashArray: proven ? null : DASH, interactive: false, className: 'or-map-link' + (proven ? '' : ' or-map-unproven') }).addTo(map));
      }
      view.chain.forEach(function (c, n) {
        var p = pts[n];
        if (!p) return;
        chainLayers.push(L.circleMarker(p, { renderer: renderer, radius: 11, color: cssVar('--surface-0'), weight: 3, opacity: 1,
          fillColor: accent, fillOpacity: 1, interactive: false, className: 'or-map-chain' })
          .bindTooltip(textNode(String(n + 1)), { permanent: true, direction: 'center', className: 'or-map-step' })
          .addTo(map));
      });
    }

    function draw(view) {
      if (dead || !view) return;
      if (!map) make();
      last = view;
      var shown = {};
      view.choices.forEach(function (c) {
        if (!at(c)) return;
        shown[c.prefix] = true;
        choice(c, view.disabled === true);
      });
      Object.keys(markers).forEach(function (p) {
        if (!shown[p] && map.hasLayer(markers[p].marker)) markers[p].marker.remove();
      });
      chain(view);
      if (!fitted) fit(view);
    }

    function remove() {
      if (dead) return;
      dead = true;
      if (observer) observer.disconnect();
      observer = null;
      if (map) map.remove();
      map = null;
      markers = {};
      chainLayers = [];
    }

    return { draw: draw, remove: remove };
  }

  function num(v) {
    if (v == null || v === '') return null;
    var n = Number(v);
    return isFinite(n) ? n : null;
  }

  function forNode(r, n) {
    if (!r || !r.L || typeof r.L.map !== 'function' || !root.OwnRoute) return null;
    var doc = r.document;
    var target = n ? { lat: num(n.lat), lon: num(n.lon), name: typeof n.name === 'string' ? n.name : '' } : null;
    return function (container, pick) {
      return create({
        L: r.L, doc: doc, container: container, pick: pick, target: target,
        page: r,
        cssVar: function (name) {
          try { return String(r.getComputedStyle(doc.documentElement).getPropertyValue(name)).trim(); } catch (e) { return ''; }
        },
        ResizeObserver: r.ResizeObserver,
      });
    };
  }

  root.OwnRouteMap = { create: create, forNode: forNode, RADIUS: RADIUS, EDGE: EDGE, FIT: FIT };
})(typeof window !== 'undefined' ? window : this);
