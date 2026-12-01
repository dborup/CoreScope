/* tests/fake-leaflet.js — a recording Leaflet stub for the #1002 M3
 * choropleth tests (test-dagi-choropleth.js, test-analytics-dagi-areas-map.js):
 * L.polygon and L.featureGroup record their rings, style, setStyle calls,
 * tooltip and handlers; the map records layers, removals and fitBounds.
 */
'use strict';

function fakeLeaflet() {
  const made = [];
  const L = {
    polygon(rings, style) {
      const p = {
        rings, style: Object.assign({}, style), handlers: {}, tooltip: null, onMap: false,
        setStyle(s) { Object.assign(this.style, s); this.styleCalls = (this.styleCalls || 0) + 1; return this; },
        bindTooltip(el) { this.tooltip = el; return this; },
        on(ev, fn) { this.handlers[ev] = fn; return this; },
        addTo(m) { m.layers.push(this); this.onMap = true; return this; },
      };
      made.push(p);
      return p;
    },
    featureGroup(list, o) {
      const g = { list, attribution: (o && o.attribution) || null, onMap: false,
        addTo(m) { m.layers.push(this); this.onMap = true; return this; },
        getAttribution() { return this.attribution; } };
      return g;
    },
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
