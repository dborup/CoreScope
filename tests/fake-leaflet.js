/* tests/fake-leaflet.js — a recording Leaflet stub for the #1002 M3
 * choropleth tests (test-dagi-choropleth.js, test-analytics-dagi-areas-map.js):
 * polygons and feature groups record their rings, bounds, style, setStyle
 * calls, tooltip and handlers; the map records layers, removals and fitBounds.
 *
 * L.Polygon.extend and L.FeatureGroup.extend return constructors that make
 * the same recording objects and keep the subclass's overrides on `proto`:
 * the overridden Leaflet internals (projection, clipping) never run here;
 * the real-Leaflet E2E checks what they draw.
 */
'use strict';

function fakeLeaflet() {
  const made = [];
  function LatLng(lat, lng) { this.lat = +lat; this.lng = +lng; }
  LatLng.prototype.equals = function (o) { return Math.max(Math.abs(this.lat - o.lat), Math.abs(this.lng - o.lng)) <= 1e-9; };
  function polygon(rings, style, bounds, proto) {
    const p = {
      rings, bounds: bounds || null, proto: proto || null, style: Object.assign({}, style), handlers: {}, tooltip: null, onMap: false,
      setStyle(s) { Object.assign(this.style, s); this.styleCalls = (this.styleCalls || 0) + 1; return this; },
      bindTooltip(el) { this.tooltip = el; return this; },
      on(ev, fn) { this.handlers[ev] = fn; return this; },
      addTo(m) { m.layers.push(this); this.onMap = true; return this; },
    };
    made.push(p);
    return p;
  }
  function featureGroup(list, o, proto) {
    return { list, attribution: (o && o.attribution) || null, onMap: false, proto: proto || null,
      tooltip: null, tooltipOptions: null, handlers: {},
      bindTooltip(fn, opts) { this.tooltip = fn; this.tooltipOptions = opts || null; return this; },
      on(ev, fn) { this.handlers[ev] = fn; return this; },
      addTo(m) { m.layers.push(this); this.onMap = true; return this; },
      getAttribution() { return this.attribution; } };
  }
  const L = {
    LatLng,
    polygon(rings, style) { return polygon(rings, style); },
    featureGroup(list, o) { return featureGroup(list, o); },
    Polygon: { extend(proto) { return function Shape(rings, style, bounds) { return polygon(rings, style, bounds, proto); }; } },
    FeatureGroup: { extend(proto) { return function Group(list, o) { return featureGroup(list, o, proto); }; } },
  };
  const map = { layers: [], fitted: null, removed: [], invalidated: 0, gone: false,
    invalidateSize() { this.invalidated++; },
    remove() { this.gone = true; },
    removeLayer(l) { this.removed.push(l); this.layers = this.layers.filter((x) => x !== l); },
    fitBounds(b) { this.fitted = b; },
    attributionControl: { added: [], removed: [], addAttribution(t) { this.added.push(t); }, removeAttribution(t) { this.removed.push(t); } } };
  return { L, map, made };
}

module.exports = { fakeLeaflet };
