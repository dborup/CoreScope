/* test-own-route-map.js — unit tests for public/own-route-map.js:
 * the map in the picker of the owner's own route, on a fake Leaflet.
 * The target, the chain with a solid or a dashed line to it, the choices
 * with a position (those without none), a tap that picks, the view fitted
 * once, a redraw that makes no new marker, remove(), and 2000 repeaters.
 * The real map is tested in a browser by the node page's E2E.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

let passed = 0;
let failed = 0;
function assert(cond, msg) {
  if (cond) { passed++; console.log('  ✓ ' + msg); }
  else { failed++; console.error('  ✗ ' + msg); }
}
function eq(actual, expected, msg) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  assert(ok, msg + (ok ? '' : ' (got ' + JSON.stringify(actual) + ', want ' + JSON.stringify(expected) + ')'));
}

const ctx = { window: {}, console: console };
vm.createContext(ctx);
for (const f of ['public/own-route.js', 'public/own-route-map.js']) {
  vm.runInContext(fs.readFileSync(path.join(__dirname, f), 'utf8'), ctx);
}
const M = ctx.window.OwnRouteMap;

// A Leaflet with only what the module may use, recording it. As Leaflet
// does, a layer added before the map has a view waits for it: it has no
// element until then, and 'add' fires when it gets one.
function fakeL() {
  const log = { maps: [], markers: [], lines: [], renderers: [] };
  function layer(kind, latlngs, opts) {
    return {
      kind, latlngs, opts: Object.assign({}, opts), map: null, handlers: {}, tooltip: null,
      el: { attrs: {}, setAttribute(k, v) { this.attrs[k] = String(v); } },
      addTo(m) {
        this.map = m;
        m.layers.add(this);
        if (m.loaded) this.added(); else m.pending.push(this);
        return this;
      },
      added() { this.drawn = true; if (this.handlers.add) this.handlers.add({}); },
      remove() { if (this.map) this.map.layers.delete(this); this.map = null; this.drawn = false; return this; },
      setStyle(o) { Object.assign(this.opts, o); return this; },
      on(ev, fn) { this.handlers[ev] = fn; return this; },
      bindTooltip(content, o) { this.tooltip = { content, opts: o }; return this; },
      getElement() { return this.map && this.drawn ? this.el : undefined; },
      tap() { if (this.handlers.click) this.handlers.click({}); },
    };
  }
  const L = {
    map(container, opts) {
      const m = {
        container, opts, layers: new Set(), views: [], fits: [], invalidated: 0, removed: false, loaded: false, pending: [],
        load() { if (this.loaded) return; this.loaded = true; this.pending.splice(0).forEach((l) => { if (l.map === this) l.added(); }); },
        setView(c, z) { this.views.push([c, z]); this.load(); return this; },
        fitBounds(b, o) { this.fits.push({ b, o }); this.load(); return this; },
        hasLayer(l) { return this.layers.has(l); },
        invalidateSize() { this.invalidated++; return this; },
        remove() { this.removed = true; },
      };
      log.maps.push(m);
      return m;
    },
    svg(o) { const r = { svg: o }; log.renderers.push(r); return r; },
    circleMarker(ll, o) { const l = layer('circle', ll, o); log.markers.push(l); return l; },
    polyline(lls, o) { const l = layer('line', lls, o); log.lines.push(l); return l; },
  };
  return { L, log };
}
const doc = { createElement: (tag) => ({ tag, textContent: '', className: '' }) };
const VARS = { '--accent': 'A', '--text-muted': 'M', '--border': 'B', '--surface-0': 'S', '--text': 'T' };
function make(o) {
  const f = fakeL();
  const picks = [];
  const tiles = [];
  let observe = null;
  const container = { clientWidth: 375, clientHeight: 240 };
  class RO { constructor(cb) { observe = cb; } observe(el) { this.el = el; } disconnect() { observe = null; } }
  const api = M.create(Object.assign({
    L: f.L, doc, container, pick: (p) => { picks.push(p); return true; },
    target: { lat: 55.65, lon: 12.55, name: 'Hilltop' },
    page: { _applyTilesToNodeMap: (m) => tiles.push(m) }, cssVar: (n) => VARS[n] || '', ResizeObserver: RO,
  }, o || {}));
  return { api, f, picks, tiles, container, resize: () => observe && observe([]) };
}
const C = (prefix, lat, lon, evidence, allowed) => ({ prefix, name: 'R ' + prefix, lat, lon, evidence: !!evidence, allowed: allowed !== false });
const onMap = (t) => t.f.log.markers.filter((m) => m.map && m.opts.className && m.opts.className.indexOf('or-map-choice') >= 0);
const prefixOf = (m) => /or-map-([0-9a-f]{4})/.exec(m.opts.className)[1];

console.log('-- nothing until it is drawn --');
{
  const t = make();
  eq([t.f.log.maps.length, t.tiles.length], [0, 0], 'no map before the first draw');
  t.api.draw({ chain: [], links: [false], choices: [C('3333', 55.6, 12.5, true), C('4444', 55.7, 12.6, false)] });
  const m = t.f.log.maps[0];
  eq([t.f.log.maps.length, t.tiles.length, m.opts.scrollWheelZoom, m.opts.doubleClickZoom, m.opts.attributionControl], [1, 1, false, false, false],
    'one map, its tiles, no zoom by the scroll wheel (the page scrolls) nor by two quick taps, the credit left to the tiles');
  eq(t.tiles[0], m, 'the node page\'s tiles (and their credit) laid on this map');
  assert(t.f.log.renderers.length === 1 && m.opts.renderer === t.f.log.renderers[0], 'an SVG renderer, so each marker is an element');
}

console.log('-- the target and the choices --');
{
  const t = make();
  t.api.draw({ chain: [], links: [false], choices: [C('3333', 55.6, 12.5, true), C('4444', 55.7, 12.6, false), C('5555', 55.8, 12.7, false, false)] });
  const target = t.f.log.markers.filter((m) => /or-map-target/.test(m.opts.className));
  eq([target.length, target[0].latlngs, target[0].opts.interactive, target[0].tooltip.content.textContent, target[0].tooltip.opts.permanent],
    [1, [55.65, 12.55], false, 'Hilltop', true], 'the target where the node is, named, not tapped');
  const ms = onMap(t);
  eq(ms.map(prefixOf), ['3333', '4444', '5555'], 'a marker for each choice with a position');
  eq(ms.map((m) => m.el.attrs['data-state']), ['heard', 'unproven', 'off'], 'heard by the step before, no evidence, not allowed');
  eq(ms.map((m) => m.opts.fillColor), ['A', 'M', 'B'], 'in the accent, muted and border colours');
  eq(ms.map((m) => m.el.attrs['data-prefix']), ['3333', '4444', '5555'], 'each element says its prefix');
  const z = make();
  z.container.clientWidth = 0;
  z.api.draw({ chain: [], links: [false], choices: [C('3333', 55.6, 12.5, true)] });
  eq([onMap(z).length, onMap(z)[0].getElement()], [1, undefined], 'before the map has a view: added, no element yet');
  z.container.clientWidth = 375;
  z.resize();
  eq([onMap(z)[0].el.attrs['data-prefix'], onMap(z)[0].el.attrs['data-state']], ['3333', 'heard'], 'its element marked once it has one');
  eq(ms.map((m) => m.tooltip.content.textContent), ['R 3333 (3333)', 'R 4444 (4444) · no evidence', 'R 5555 (5555) · not allowed here'],
    'each named in words, as text');
  assert(ms.every((m) => m.opts.radius * 2 + m.opts.weight >= 44 && m.opts.opacity === 0), 'a tap area of at least 44 px, its edge unseen');
  assert(ms.every((m) => m.opts.color === m.opts.fillColor), 'the edge has a colour, so it takes taps');
  eq(t.f.log.lines.length, 0, 'no chain, no line');
  eq(t.f.log.maps[0].fits.length, 1, 'fitted once');
  eq(t.f.log.maps[0].fits[0].b, [[55.65, 12.55], [55.6, 12.5]], 'to the target and the choices with evidence');
  const fo = t.f.log.maps[0].fits[0].o;
  assert(fo.paddingTopLeft[0] >= 52 && fo.paddingTopLeft[1] >= 24 && fo.maxZoom === 14, 'clear of the zoom buttons at the top left ' + JSON.stringify(fo));
}

console.log('-- a tap --');
{
  const t = make();
  t.api.draw({ chain: [], links: [false], choices: [C('3333', 55.6, 12.5, true), C('5555', 55.8, 12.7, false, false)] });
  onMap(t)[0].tap();
  eq(t.picks, ['3333'], 'picks its prefix');
  onMap(t)[1].tap();
  eq(t.picks, ['3333'], 'one not allowed is not picked');
  t.api.draw({ chain: [], links: [false], choices: [C('3333', 55.6, 12.5, true)], disabled: true });
  onMap(t)[0].tap();
  eq(t.picks, ['3333'], 'nor anything while the picker is busy');
  eq(onMap(t)[0].el.attrs['data-state'], 'off', 'and it shows as off');
}

console.log('-- the chain --');
{
  const t = make();
  const cs = [C('3333', 55.6, 12.5, true), C('4444', 55.7, 12.6, true), C('6666', 55.5, 12.4, false)];
  t.api.draw({ chain: [], links: [false], choices: cs });
  const made = t.f.log.markers.length;
  t.api.draw({ chain: [{ prefix: '3333', name: 'R 3333', lat: 55.6, lon: 12.5 }], links: [true, false], choices: [cs[1], cs[2]] });
  eq(onMap(t).map(prefixOf), ['4444', '6666'], 'a repeater in the chain is no longer a choice');
  const chain = t.f.log.markers.filter((m) => m.map && /or-map-chain/.test(m.opts.className));
  eq([chain.length, chain[0].latlngs, chain[0].tooltip.content.textContent, chain[0].opts.interactive], [1, [55.6, 12.5], '1', false],
    'the chain numbered from the observer, not tapped');
  const lines = t.f.log.lines.filter((l) => l.map);
  eq(lines.map((l) => [l.latlngs, l.opts.dashArray || '']), [[[[55.6, 12.5], [55.65, 12.55]], '6 6']],
    'a dashed line to the target: no evidence for that link');
  eq(t.f.log.markers.length - made, 1, 'only the chain marker is new');
  t.api.draw({ chain: [{ prefix: '3333', name: 'R 3333', lat: 55.6, lon: 12.5 }, { prefix: '4444', name: 'R 4444', lat: 55.7, lon: 12.6 }],
    links: [true, true, true], choices: [cs[2]] });
  eq(t.f.log.lines.filter((l) => l.map).map((l) => [l.latlngs, l.opts.dashArray || '']),
    [[[[55.6, 12.5], [55.7, 12.6]], ''], [[[55.7, 12.6], [55.65, 12.55]], '']], 'solid lines where each link has evidence');
  eq(t.f.log.markers.filter((m) => m.map && /or-map-chain/.test(m.opts.className)).map((m) => m.tooltip.content.textContent), ['1', '2'], 'two steps');
  t.api.draw({ chain: [{ prefix: '3333', name: 'R 3333', lat: null, lon: null }, { prefix: '4444', name: 'R 4444', lat: 55.7, lon: 12.6 }],
    links: [true, false, true], choices: [] });
  eq(t.f.log.lines.filter((l) => l.map).map((l) => l.latlngs), [[[55.7, 12.6], [55.65, 12.55]]], 'a step without a position has no line to it');
  eq(t.f.log.maps[0].fits.length, 1, 'the view is not fitted again');
}

console.log('-- fitting --');
{
  const t = make();
  t.api.draw({ chain: [], links: [false], choices: [C('4444', 55.7, 12.6, false), C('6666', 55.5, 12.4, false)] });
  eq(t.f.log.maps[0].fits[0].b, [[55.65, 12.55], [55.7, 12.6], [55.5, 12.4]], 'no choice with evidence: all of them');
  const n = make({ target: null });
  n.api.draw({ chain: [], links: [false], choices: [C('4444', 55.7, 12.6, false)] });
  eq([n.f.log.maps[0].fits.length, n.f.log.maps[0].views], [0, [[[55.7, 12.6], 12]]], 'one point: centred on it');
  eq(n.f.log.markers.filter((m) => /or-map-target/.test(m.opts.className)).length, 0, 'a node without a position has no marker');
  const zt = make({ target: { lat: 0, lon: 0, name: 'Nowhere' } });
  zt.api.draw({ chain: [], links: [false], choices: [C('4444', 55.7, 12.6, false)] });
  eq([zt.f.log.markers.filter((m) => /or-map-target/.test(m.opts.className)).length, zt.f.log.maps[0].views],
    [0, [[[55.7, 12.6], 12]]], 'nor one at 0,0, and the view leaves it out');
  const z = make();
  z.container.clientWidth = 0;
  z.api.draw({ chain: [], links: [false], choices: [C('3333', 55.6, 12.5, true)] });
  eq(z.f.log.maps[0].fits.length, 0, 'not fitted while it has no size');
  z.container.clientWidth = 375;
  z.resize();
  eq([z.f.log.maps[0].invalidated, z.f.log.maps[0].fits.length], [1, 1], 'once it has one: resized and fitted');
  z.resize();
  eq([z.f.log.maps[0].invalidated, z.f.log.maps[0].fits.length], [2, 1], 'and fitted only that once');
}

console.log('-- remove --');
{
  const t = make();
  t.api.draw({ chain: [], links: [false], choices: [C('3333', 55.6, 12.5, true)] });
  t.api.remove();
  assert(t.f.log.maps[0].removed, 'the map is removed');
  t.api.draw({ chain: [], links: [false], choices: [C('3333', 55.6, 12.5, true)] });
  eq(t.f.log.maps.length, 1, 'and not made again');
  t.resize();
  eq(t.f.log.maps[0].invalidated, 0, 'no resize after it');
}

console.log('-- forNode --');
{
  const L = fakeL().L;
  eq(M.forNode({ document: doc }, { lat: 55, lon: 12 }), null, 'no Leaflet: no map');
  const f = M.forNode({ L, document: doc, getComputedStyle: () => ({ getPropertyValue: () => ' X ' }), _applyTilesToNodeMap: () => {} }, { lat: 0, lon: 0, name: 'Z' });
  assert(typeof f === 'function', 'with Leaflet: a factory for the picker');
  const api = f({ clientWidth: 300 }, () => true);
  assert(api && typeof api.draw === 'function' && typeof api.remove === 'function', 'which makes the map');
}

console.log('-- 2000 repeaters --');
{
  const t = make();
  const many = [];
  for (let i = 0; i < 2000; i++) many.push(C((0x1000 + i).toString(16), 55 + i / 2000, 12 + i / 2000, i % 3 === 0));
  let at = process.hrtime.bigint();
  t.api.draw({ chain: [], links: [false], choices: many });
  const first = Number(process.hrtime.bigint() - at) / 1e6;
  const made = t.f.log.markers.length;
  at = process.hrtime.bigint();
  t.api.draw({ chain: [{ prefix: many[0].prefix, name: '', lat: many[0].lat, lon: many[0].lon }], links: [true, false], choices: many.slice(1) });
  const next = Number(process.hrtime.bigint() - at) / 1e6;
  console.log('    first draw ' + first.toFixed(1) + ' ms, a tap ' + next.toFixed(1) + ' ms (fake Leaflet: the module\'s own work)');
  eq(t.f.log.markers.length - made, 1, 'a tap makes one marker, the chain\'s');
  assert(next < 50, 'a tap redraws 2000 repeaters in under 50 ms');
}

console.log('\n' + passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
