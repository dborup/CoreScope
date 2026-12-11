/**
 * #1197 M3 — the Map's overlay for an approximate observer: lines to its
 * neighbours, the spread circle and the "Placed from N neighbours" popup
 * row (public/observer-approx-overlay.js), loaded with the real
 * public/observer-approx.js in a vm sandbox with a fake DOM that throws on
 * innerHTML / outerHTML / insertAdjacentHTML, and a recording Leaflet stub.
 *
 * Covers: one line per neighbour, the circle only for 2 or more, a dot
 * only for a neighbour not on the map, a withheld list (no entry for the
 * observer) drawing nothing, a hostile name kept as text, the colours read
 * from the CSS variables, the fit padding, the ?node= deep-link target,
 * and the open/close lifecycle: one request per open, cleared on close and
 * on another open, a late answer dropped.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

let passed = 0, failed = 0;
const pending = [];
function t(name, fn) {
  try {
    const r = fn();
    if (r && typeof r.then === 'function') {
      pending.push(r.then(() => { passed++; console.log('  ✓ ' + name); },
        (e) => { failed++; console.error('  ✗ ' + name + ': ' + e.message); }));
      return;
    }
    passed++; console.log('  ✓ ' + name);
  } catch (e) { failed++; console.error('  ✗ ' + name + ': ' + e.message); }
}

function fakeDoc() {
  function el(tag) {
    const node = {
      tagName: tag.toUpperCase(), children: [], attrs: {}, className: '', _text: '', href: '',
      setAttribute(k, v) { this.attrs[k] = String(v); },
      getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; },
      parentNode: null,
      appendChild(c) { this.children.push(c); c.parentNode = this; return c; },
      removeChild(c) { this.children = this.children.filter(x => x !== c); c.parentNode = null; return c; },
      get previousElementSibling() { const sib = this.parentNode ? this.parentNode.children : []; const i = sib.indexOf(this); return i > 0 ? sib[i - 1] : null; },
      get textContent() { return this._text + this.children.map(c => c.textContent).join(''); },
      set textContent(v) { this._text = String(v); this.children = []; },
      insertAdjacentHTML() { throw new Error('insertAdjacentHTML used'); },
      // Enough of querySelector for addPopupRow: a tag, or [data-testid="x"].
      querySelector(sel) {
        const m = /^\[data-testid="(.+)"\]$/.exec(sel);
        const pred = m ? (n) => n.attrs && n.attrs['data-testid'] === m[1] : (n) => n.tagName === sel.toUpperCase();
        const walk = (n) => { for (const c of n.children || []) { if (pred(c)) return c; const f = walk(c); if (f) return f; } return null; };
        return walk(this);
      },
    };
    for (const k of ['innerHTML', 'outerHTML']) {
      Object.defineProperty(node, k, { get() { throw new Error(k + ' read'); }, set() { throw new Error(k + ' set'); } });
    }
    return node;
  }
  return { createElement: el, documentElement: { style: {} } };
}

// A recording Leaflet: every shape keeps its points and options; a string
// tooltip is refused (Leaflet would parse it as HTML).
function fakeLeaflet() {
  const made = [];
  function shape(kind, pts, opts) {
    const s = { kind, pts, opts: Object.assign({}, opts), tooltip: null,
      bindTooltip(c, o) { if (typeof c === 'string') throw new Error('string tooltip on ' + kind); this.tooltip = c; this.tooltipOpts = o || {}; return this; },
      addTo(layer) { layer.layers.push(this); return this; } };
    made.push(s);
    return s;
  }
  const L = {
    circle: (c, o) => shape('circle', c, o),
    polyline: (p, o) => shape('polyline', p, o),
    circleMarker: (c, o) => shape('circleMarker', c, o),
    tooltip: (o) => {
      const tt = shape('tooltip', null, o);
      tt.setLatLng = function (ll) { this.pts = ll; return this; };
      tt.setContent = function (c) { if (typeof c === 'string') throw new Error('string tooltip content'); this.content = c; return this; };
      return tt;
    },
  };
  return { L, made, layer: { layers: [] } };
}

const cssVars = { '--obs-approx-line': ' rgb(1, 2, 3) ', '--obs-approx-spread': 'rgb(4, 5, 6)', '--mc-role-observer': 'rgb(9, 9, 9)' };
const ctx = {
  window: {}, document: fakeDoc(), Number, Math, String, Array, Promise, encodeURIComponent, URLSearchParams,
  getComputedStyle: () => ({ getPropertyValue: (k) => cssVars[k] || '' }),
};
vm.createContext(ctx);
vm.runInContext(fs.readFileSync(path.join(__dirname, 'public/observer-approx.js'), 'utf8'), ctx);
vm.runInContext(fs.readFileSync(path.join(__dirname, 'public/observer-approx-overlay.js'), 'utf8'), ctx);
const O = ctx.window.ObserverApproxOverlay;
const A = ctx.window.ObserverApprox;

const OBS = 'abc1197';
const HOSTILE = 'R1 <img src=x onerror="window.__x=1">';
const center = { lat: 56.15, lon: 10.2 };
const nb = (k, lat, lon, name, count) => ({ pubkey: k, name, count, weightPct: 0, distanceKm: 1, lat, lon });
const three = {
  id: OBS, spreadKm: 3.4, neighborCount: 3,
  neighbors: [nb('AA01', 56.16, 10.21, HOSTILE, 40), nb('aa02', 56.155, 10.205, 'R2', 15), nb('aa03', 56.13, 10.17, '', 5)],
};
const one = { id: 'one', spreadKm: 0, neighborCount: 1, neighbors: [nb('bb01', 55.4, 10.39, 'Odense', 8)] };
const onMap = new Set(['aa01', 'aa02']);

console.log('\n=== #1197 M3 observer-approx-overlay ===');

t('module loads and exports its API', () => {
  assert.ok(O, 'window.ObserverApproxOverlay missing');
  for (const k of ['findSet', 'build', 'popupRow', 'addPopupRow', 'colors', 'draw', 'chooseFit', 'circleExtent', 'fitPadding', 'useSheet', 'sheetMode', 'sidePadding', 'sheetOffset', 'sheetBox', 'coversAny', 'deepLinkTarget', 'create', 'requestPath']) {
    assert.strictEqual(typeof O[k] === 'function' || typeof O[k] === 'object', true, k);
  }
});

t('requestPath: one observer, limit 20, id encoded', () => {
  assert.strictEqual(O.requestPath('a b'), '/observers/approx-neighbors?ids=a%20b&limit=20');
});

t('findSet: the observer\'s entry, case-insensitive; null when withheld or absent', () => {
  assert.strictEqual(O.findSet({ observers: [one, three] }, 'ABC1197'), three);
  assert.strictEqual(O.findSet({ observers: [one] }, OBS), null, 'a withheld list is absent from the answer');
  assert.strictEqual(O.findSet({ observers: [] }, OBS), null);
  assert.strictEqual(O.findSet(null, OBS), null);
  assert.strictEqual(O.findSet({ observers: 'x' }, OBS), null);
});

t('build: a line from the marker to each neighbour', () => {
  const m = O.build(center, three, onMap);
  assert.strictEqual(m.lines.length, 3);
  for (const ln of m.lines) assert.deepStrictEqual(Array.from(ln.from), [56.15, 10.2]);
  assert.deepStrictEqual(Array.from(m.lines, l => Array.from(l.to)), [[56.16, 10.21], [56.155, 10.205], [56.13, 10.17]]);
  assert.strictEqual(m.count, 3);
});

t('build: a circle for 2 or more neighbours, radius spread/2, labelled', () => {
  const m = O.build(center, three, onMap);
  assert.ok(m.circle, 'no circle for 3 neighbours');
  assert.strictEqual(m.circle.radiusM, 1700);
  assert.deepStrictEqual([m.circle.lat, m.circle.lon], [56.15, 10.2], 'centred on the marker');
  assert.strictEqual(m.circle.label, 'Neighbours spread over 3.4 km');
  const two = Object.assign({}, three, { neighbors: three.neighbors.slice(0, 2), neighborCount: 2 });
  assert.ok(O.build(center, two, onMap).circle, 'no circle for 2 neighbours');
});

t('build: no circle for 1 neighbour (even with a spread), nor for a 0 spread', () => {
  assert.strictEqual(O.build(center, one, null).circle, null);
  assert.strictEqual(O.build(center, Object.assign({}, one, { spreadKm: 5 }), null).circle, null, 'circle drawn for 1 neighbour');
  assert.strictEqual(O.build(center, Object.assign({}, three, { spreadKm: 0 }), onMap).circle, null);
  // Two in the answer, one of them without a usable position: one line, no circle.
  const half = Object.assign({}, three, { neighbors: [three.neighbors[0], nb('zz', NaN, 10, 'x', 1)] });
  const m = O.build(center, half, onMap);
  assert.strictEqual(m.lines.length, 1);
  assert.strictEqual(m.circle, null);
});

t('build: a dot only for a neighbour not on the map (keys compared lowercase)', () => {
  const m = O.build(center, three, onMap);
  assert.deepStrictEqual(Array.from(m.dots, d => d.pubkey), ['aa03']);
  assert.strictEqual(m.dots[0].name, 'aa03…', 'an unnamed neighbour is its key prefix');
  assert.strictEqual(O.build(center, three, new Set()).dots.length, 3, 'all off the map');
  assert.strictEqual(O.build(center, three, null).dots.length, 3, 'no map keys');
});

t('build: a withheld list (no entry), no neighbours or no centre draws nothing', () => {
  assert.strictEqual(O.build(center, O.findSet({ observers: [one] }, OBS), onMap), null);
  assert.strictEqual(O.build(center, Object.assign({}, three, { neighbors: [] }), onMap), null);
  assert.strictEqual(O.build(center, Object.assign({}, three, { neighbors: null }), onMap), null);
  assert.strictEqual(O.build(null, three, onMap), null);
  assert.strictEqual(O.build({ lat: NaN, lon: 1 }, three, onMap), null);
  // A neighbour at 0,0 or out of range is no position.
  const bad = Object.assign({}, three, { neighbors: [nb('x', 0, 0, 'z', 1), nb('y', 91, 0, 'z', 1), nb('w', '56', 10, 'z', 1)] });
  assert.strictEqual(O.build(center, bad, onMap), null);
});

t('build: never more than 20 lines', () => {
  const many = { id: OBS, spreadKm: 9, neighborCount: 25, neighbors: [] };
  for (let i = 0; i < 25; i++) many.neighbors.push(nb('k' + i, 56 + i / 100, 10, 'n' + i, 1));
  assert.strictEqual(O.build(center, many, null).lines.length, 20);
});

t('draw: lines, circle, its label and dots, in the CSS-variable colours, no HTML', () => {
  const { L, made, layer } = fakeLeaflet();
  const m = O.build(center, three, onMap);
  const fits = O.draw(L, layer, m, O.colors(ctx.document), ctx.document);
  const kinds = made.map(s => s.kind);
  assert.strictEqual(kinds.filter(k => k === 'polyline').length, 3);
  assert.strictEqual(kinds.filter(k => k === 'circle').length, 1);
  assert.strictEqual(kinds.filter(k => k === 'circleMarker').length, 1);
  assert.strictEqual(kinds.filter(k => k === 'tooltip').length, 1);
  assert.strictEqual(layer.layers.length, 6, 'everything goes into the given layer');
  const line = made.find(s => s.kind === 'polyline');
  assert.strictEqual(line.opts.color, 'rgb(1, 2, 3)', 'line colour from --obs-approx-line');
  assert.ok(line.opts.dashArray, 'lines are dashed');
  assert.ok(line.opts.weight <= 2, 'lines are thin');
  const circle = made.find(s => s.kind === 'circle');
  assert.strictEqual(circle.opts.color, 'rgb(4, 5, 6)', 'circle colour from --obs-approx-spread');
  assert.strictEqual(circle.opts.radius, 1700);
  const label = made.find(s => s.kind === 'tooltip');
  assert.strictEqual(label.content.textContent, 'Neighbours spread over 3.4 km');
  // The fit sets, best first: all of the circle, its label point only, the
  // marker and the neighbours alone (PR#1240 review F2).
  assert.strictEqual(fits.length, 3, 'three fit sets');
  const j = (x) => JSON.parse(JSON.stringify(x)); // across the vm realm
  const core = j([[center.lat, center.lon]].concat(m.lines.map(l => l.to)));
  assert.deepStrictEqual(j(fits[2]), core, 'last set: the marker and the three neighbours');
  assert.deepStrictEqual(j(fits[1]), core.concat([j(label.pts)]), 'middle set adds the label point');
  assert.deepStrictEqual(j(fits[0]), core.concat(j(O.circleExtent(m.circle))), 'first set adds the circle extent');
  const dotShape = made.find(s => s.kind === 'circleMarker');
  assert.strictEqual(dotShape.tooltipOpts.direction, 'auto', 'a dot name near the right edge flips left');
  for (const s of made) for (const v of Object.values(s.opts)) assert.ok(!/#[0-9a-f]{3,8}\b/i.test(String(v)), 'hardcoded hex: ' + v);
});

t('draw: a hostile neighbour name stays text in the dot tooltip', () => {
  const { L, made, layer } = fakeLeaflet();
  const m = O.build(center, three, new Set());
  O.draw(L, layer, m, O.colors(ctx.document), ctx.document);
  const dot = made.find(s => s.kind === 'circleMarker' && s.tooltip && s.tooltip.textContent.startsWith('R1'));
  assert.ok(dot, 'no tooltip for the hostile name');
  assert.strictEqual(dot.tooltip.textContent, HOSTILE);
  assert.strictEqual(dot.tooltip.children.length, 0, 'name parsed into elements');
  // Read without a tap: a click on the map closes the popup and the overlay.
  assert.strictEqual(dot.tooltipOpts.permanent, true, 'dot name needs a tap');
  assert.strictEqual(dot.opts.interactive, false, 'dot is interactive');
});

t('draw: one neighbour gives one line and no circle', () => {
  const { L, made, layer } = fakeLeaflet();
  const fits = O.draw(L, layer, O.build(center, one, new Set(['bb01'])), O.colors(ctx.document), ctx.document);
  assert.deepStrictEqual(made.map(s => s.kind), ['polyline']);
  assert.strictEqual(fits.length, 1, 'one fit set without a circle');
  assert.strictEqual(fits[0].length, 2);
});

t('colors: fall back to --mc-role-observer, never a hex', () => {
  const saved = Object.assign({}, cssVars);
  delete cssVars['--obs-approx-line']; delete cssVars['--obs-approx-spread'];
  try {
    assert.deepStrictEqual(Object.assign({}, O.colors(ctx.document)), { line: 'rgb(9, 9, 9)', spread: 'rgb(9, 9, 9)' });
  } finally { Object.assign(cssVars, saved); }
});

t('popupRow: "Placed from" / "N neighbours", singular for one, as text', () => {
  const [dt, dd] = O.popupRow(O.build(center, three, onMap), ctx.document);
  assert.strictEqual(dt.textContent, 'Placed from');
  assert.strictEqual(dd.textContent, '3 neighbours');
  assert.strictEqual(dd.getAttribute('data-testid'), 'obs-approx-placed-from');
  assert.strictEqual(O.popupRow(O.build(center, one, null), ctx.document)[1].textContent, '1 neighbour');
});

t('addPopupRow: into the popup\'s <dl>, once', () => {
  const popup = A.popupElement({ id: OBS, name: 'Obs', positionSource: 'postnummer', approxPostnummer: { code: '8000', name: 'Aarhus C' }, approxNeighborCount: 3, approxLat: 56.15, approxLon: 10.2 }, null, ctx.document);
  const m = O.build(center, three, onMap);
  assert.strictEqual(O.addPopupRow(popup, m, ctx.document), true);
  assert.strictEqual(O.addPopupRow(popup, m, ctx.document), false, 'added twice');
  const dl = popup.querySelector('dl');
  assert.strictEqual(dl.children.filter(c => c.attrs['data-testid'] === 'obs-approx-placed-from').length, 1);
});

t('removePopupRow: takes the row (dt and dd) out again, so a reopened popup starts without it', () => {
  const popup = A.popupElement({ id: OBS, name: 'Obs', positionSource: 'postnummer', approxPostnummer: { code: '8000', name: 'Aarhus C' }, approxNeighborCount: 3, approxLat: 56.15, approxLon: 10.2 }, null, ctx.document);
  const dl = popup.querySelector('dl');
  const before = dl.children.length;
  O.addPopupRow(popup, O.build(center, three, onMap), ctx.document);
  assert.strictEqual(dl.children.length, before + 2);
  assert.strictEqual(O.removePopupRow(popup), true);
  assert.strictEqual(dl.children.length, before, 'row left in the popup');
  assert.ok(!dl.children.some(c => c.className === 'obs-approx-placed-from'));
  assert.strictEqual(O.removePopupRow(popup), false, 'nothing to remove');
  assert.strictEqual(O.removePopupRow(null), false);
  // Added again on the next open.
  assert.strictEqual(O.addPopupRow(popup, O.build(center, one, null), ctx.document), true);
  assert.strictEqual(popup.querySelector('[data-testid="obs-approx-placed-from"]').textContent, '1 neighbour');
});

t('fitPadding: the popup\'s band above its marker is kept free, capped at 60% of the map', () => {
  const p = O.fitPadding(500, 200);
  assert.deepStrictEqual(Array.from(p.paddingTopLeft), [24, 224]);
  assert.deepStrictEqual(Array.from(p.paddingBottomRight), [24, 24]);
  assert.deepStrictEqual(Array.from(O.fitPadding(500, 0).paddingTopLeft), [24, 24], 'no popup: even padding');
  assert.deepStrictEqual(Array.from(O.fitPadding(500, 9999).paddingTopLeft), [24, 324]);
  assert.deepStrictEqual(Array.from(O.fitPadding(500, NaN).paddingTopLeft), [24, 24]);
});

t('fitPadding docked: the sheet\'s measured band is kept free at the bottom, capped at 60%', () => {
  const p = O.fitPadding(450, 175, true);
  assert.deepStrictEqual(Array.from(p.paddingTopLeft), [24, 24]);
  assert.deepStrictEqual(Array.from(p.paddingBottomRight), [24, 199]);
  assert.deepStrictEqual(Array.from(O.fitPadding(450, 9999, true).paddingBottomRight), [24, 294]);
});

t('circleExtent: north/south and east/west points a radius away from the centre', () => {
  const c = { lat: 56, lon: 10, radiusM: 2600 };
  const [n, s, e, w] = O.circleExtent(c);
  const kmLat = 111.32, kmLon = 111.32 * Math.cos(56 * Math.PI / 180);
  assert.ok(Math.abs((n[0] - 56) * kmLat - 2.6) < 1e-9 && n[1] === 10);
  assert.ok(Math.abs((56 - s[0]) * kmLat - 2.6) < 1e-9 && s[1] === 10);
  assert.ok(Math.abs((e[1] - 10) * kmLon - 2.6) < 1e-9 && e[0] === 56);
  assert.ok(Math.abs((10 - w[1]) * kmLon - 2.6) < 1e-9 && w[0] === 56);
});

t('chooseFit: the first set that needs no zoom below the marker\'s unclustered zoom; else the last, clamped', () => {
  const fits = ['all', 'label', 'core'];
  const zooms = { all: 11, label: 12, core: 13 };
  const z = (p) => zooms[p];
  assert.deepStrictEqual(Object.assign({}, O.chooseFit(fits, z, 11)), { pts: 'all', clamp: false });
  assert.deepStrictEqual(Object.assign({}, O.chooseFit(fits, z, 12)), { pts: 'label', clamp: false }, 'circle gives way first');
  assert.deepStrictEqual(Object.assign({}, O.chooseFit(fits, z, 13)), { pts: 'core', clamp: false }, 'then its label');
  assert.deepStrictEqual(Object.assign({}, O.chooseFit(fits, z, 14)), { pts: 'core', clamp: true }, 'nothing fits: the last, clamped');
  assert.deepStrictEqual(Object.assign({}, O.chooseFit(fits, z, -Infinity)), { pts: 'all', clamp: false }, 'no clustering: no limit');
  assert.deepStrictEqual(Object.assign({}, O.chooseFit(['core'], z, NaN)), { pts: 'core', clamp: false });
});

t('useSheet: a phone (max-width 768px) docks the popup; a desktop or no matchMedia does not', () => {
  const win = (m) => ({ matchMedia: (q) => ({ matches: q === '(max-width: 768px)' && m }) });
  assert.strictEqual(O.useSheet(win(true)), true);
  assert.strictEqual(O.useSheet(win(false)), false);
  assert.strictEqual(O.useSheet({}), false);
});

t('sheetOffset: the popup\'s bottom centre goes to the map\'s bottom centre, gap px above the edge', () => {
  // Marker at (196, 280) in a 375x450 map, popup anchor (0, -12), gap 24:
  // bottom centre = marker + anchor + offset = (187.5, 426).
  const [ox, oy] = O.sheetOffset(375, 450, { x: 196, y: 280 }, { x: 0, y: -12 }, 24);
  assert.strictEqual(196 + 0 + ox, 188, 'centred (rounded)');
  assert.strictEqual(280 - 12 + oy, 426, 'bottom at the gap');
  assert.deepStrictEqual(Array.from(O.sheetOffset(100, 100, { x: 50, y: 50 }, null, 0)), [0, 50], 'no anchor');
});

t('sheetOffset with sideW: the popup goes to the map\'s right edge, SHEET_EDGE px in (review N2)', () => {
  // A 640x250 map (a landscape phone), the sheet 270 px wide: its bottom
  // centre at x = 640 - 8 - 135 = 497, its bottom gap px above the edge.
  const [ox, oy] = O.sheetOffset(640, 250, { x: 300, y: 120 }, { x: 0, y: -12 }, 21, 270);
  assert.strictEqual(O.SHEET_EDGE, 8);
  assert.strictEqual(300 + ox, 497, 'right edge');
  assert.strictEqual(120 - 12 + oy, 229, 'bottom at the gap');
  assert.deepStrictEqual(Array.from(O.sheetOffset(640, 250, { x: 300, y: 120 }, null, 0, 0)), [20, 130], 'sideW 0: centred');
});

t('sheetBox: where sheetOffset docks the sheet, centred or at the right edge (#1271)', () => {
  // Centred: a 375x450 map, the sheet 359x200, gap 24.
  assert.deepStrictEqual({ ...O.sheetBox(375, 450, 359, 200, 24, false) }, { left: 8, top: 226, right: 367, bottom: 426 });
  // Side: a 740x300 map, the sheet 270x250, gap 21: right edge 740 - 8.
  assert.deepStrictEqual({ ...O.sheetBox(740, 300, 270, 250, 21, true) }, { left: 462, top: 29, right: 732, bottom: 279 });
  // The same centre as sheetOffset puts the popup's bottom centre at.
  const [ox] = O.sheetOffset(740, 300, { x: 100, y: 100 }, null, 21, 270);
  assert.strictEqual(100 + ox, (462 + 732) / 2);
});

t('coversAny: a box overlapping the sheet covers it; none, an empty one or one at its edge does not (#1271)', () => {
  const sheet = { left: 462, top: 29, right: 732, bottom: 279 };
  // The open Map Controls panel at 740x360 (top right), over the sheet's x.
  assert.strictEqual(O.coversAny(sheet, [{ left: 540, top: 12, right: 728, bottom: 300 }]), true);
  // The zoom buttons top left: clear.
  assert.strictEqual(O.coversAny(sheet, [{ left: 10, top: 10, right: 44, bottom: 74 }]), false);
  // A collapsed panel (display: none) has no box.
  assert.strictEqual(O.coversAny(sheet, [{ left: 0, top: 0, right: 0, bottom: 0 }, { left: 600, top: 50, right: 600, bottom: 90 }]), false);
  // Touching an edge is not overlapping.
  assert.strictEqual(O.coversAny(sheet, [{ left: 732, top: 29, right: 760, bottom: 279 }, { left: 462, top: 0, right: 732, bottom: 29 }]), false);
  // Any one of several is enough.
  assert.strictEqual(O.coversAny(sheet, [{ left: 10, top: 10, right: 44, bottom: 74 }, { left: 700, top: 270, right: 740, bottom: 290 }]), true);
  assert.strictEqual(O.coversAny(sheet, []), false);
  assert.strictEqual(O.coversAny(sheet, null), false);
});

t('sheetMode: side on a short wide map, full on a phone, centre on a desktop (review N2)', () => {
  // The review's maps: 640x250 and 560x265 (landscape phones), a 190 px
  // sheet (169 + its gap) 270 px wide.
  assert.strictEqual(O.sheetMode(640, 250, 270, 190, true), 'side', 'landscape phone');
  assert.strictEqual(O.sheetMode(560, 265, 270, 190, true), 'side', 'landscape phone, 560');
  assert.strictEqual(O.sheetMode(812, 338, 270, 190, false), 'side', 'wider than 768: a landscape phone too');
  assert.strictEqual(O.sheetMode(375, 450, 270, 190, true), 'full', 'portrait phone');
  assert.strictEqual(O.sheetMode(1248, 748, 270, 190, false), 'centre', 'desktop');
  assert.strictEqual(O.sheetMode(1248, 468, 270, 190, false), 'centre', 'a short desktop: under half the height');
  // The boundaries: more than half the height, and 40% of the width left.
  assert.strictEqual(O.sheetMode(1000, 380, 270, 190, false), 'centre', 'exactly half: bottom');
  assert.strictEqual(O.sheetMode(1000, 378, 270, 190, false), 'side');
  assert.strictEqual(O.sheetMode(463, 250, 270, 190, true), 'full', 'side would leave 185 < 40% of 463');
  assert.strictEqual(O.sheetMode(464, 250, 270, 190, true), 'side', 'side leaves 186 >= 185.6');
  assert.strictEqual(O.sheetMode(NaN, NaN, NaN, NaN, false), 'centre');
});

t('sidePadding: the side sheet and its edge kept free at the right, capped at 60% of the map', () => {
  const p = O.sidePadding(640, 270);
  assert.deepStrictEqual(Array.from(p.paddingTopLeft), [24, 24]);
  assert.deepStrictEqual(Array.from(p.paddingBottomRight), [24 + 278, 24]);
  assert.deepStrictEqual(Array.from(O.sidePadding(400, 9999).paddingBottomRight), [24 + 240, 24], 'capped');
  assert.deepStrictEqual(Array.from(O.sidePadding(640, NaN).paddingBottomRight), [24 + 8, 24]);
});

t('build: the popup count is neighborCount when the served list is shorter (review F4)', () => {
  // 7 neighbours placed it; the served list has 3 (top 20 cut, or one
  // without a position): "Placed from" says 7, not the lines drawn.
  const m = O.build(center, Object.assign({}, three, { neighborCount: 7 }), onMap);
  assert.strictEqual(m.lines.length, 3);
  assert.strictEqual(m.count, 7);
  assert.strictEqual(O.popupRow(m, ctx.document)[1].textContent, '7 neighbours');
  assert.strictEqual(O.build(center, Object.assign({}, three, { neighborCount: 1 }), onMap).count, 3, 'never fewer than drawn');
});

t('deepLinkTarget: an approximate observer by id (any case); not a GPS or unplaced one', () => {
  const placed = { id: 'ABC1197', positionSource: 'postnummer', approxPostnummer: { code: '8000', name: 'Aarhus C' }, approxLat: 56.15, approxLon: 10.2 };
  const gps = { id: 'gps1', lat: 55, lon: 12 };
  const list = [gps, placed];
  assert.deepStrictEqual(Object.assign({}, O.deepLinkTarget('abc1197', list, A)), { id: 'ABC1197', lat: 56.15, lon: 10.2 });
  assert.strictEqual(O.deepLinkTarget('gps1', list, A), null);
  assert.strictEqual(O.deepLinkTarget('nope', list, A), null);
  assert.strictEqual(O.deepLinkTarget('', list, A), null);
});

// ---- the lifecycle ----
function harness() {
  const calls = { fetch: [], show: 0, clear: 0 };
  const waiting = [];
  const ctl = O.create({
    fetchSet(id) { calls.fetch.push(id); return new Promise((res) => waiting.push(res)); },
    onMapKeys() { return onMap; },
    show() { calls.show++; },
    clear() { calls.clear++; },
  });
  const popup = () => { const p = { open: true, isOpen() { return this.open; } }; return p; };
  return { ctl, calls, waiting, popup };
}
const tick = () => new Promise((r) => setImmediate(r));

t('lifecycle: one request per open; drawn on the answer', async () => {
  const h = harness();
  const p = h.popup();
  const done = h.ctl.open(p, { id: OBS }, center);
  await tick();
  assert.deepStrictEqual(h.calls.fetch, [OBS]);
  h.waiting[0]({ observers: [three] });
  assert.strictEqual(await done, true);
  assert.strictEqual(h.calls.show, 1);
  assert.strictEqual(h.ctl.isShown(), true);
});

t('lifecycle: cleared on close of its popup, not of another', async () => {
  const h = harness();
  const p = h.popup();
  const done = h.ctl.open(p, { id: OBS }, center);
  await tick();
  h.waiting[0]({ observers: [three] });
  await done;
  h.ctl.close(h.popup());
  assert.strictEqual(h.calls.clear, 0, 'cleared on another popup\'s close');
  h.ctl.close(p);
  assert.strictEqual(h.calls.clear, 1, 'not cleared on close');
  assert.strictEqual(h.ctl.isShown(), false);
});

t('lifecycle: cleared when another popup opens', async () => {
  const h = harness();
  const p = h.popup();
  const done = h.ctl.open(p, { id: OBS }, center);
  await tick();
  h.waiting[0]({ observers: [three] });
  await done;
  h.ctl.open(h.popup(), null, null); // a node popup
  assert.strictEqual(h.calls.clear, 1);
  assert.deepStrictEqual(h.calls.fetch, [OBS], 'a node popup asked for neighbours');
});

t('lifecycle: a late answer for a closed popup is dropped', async () => {
  const h = harness();
  const p = h.popup();
  const done = h.ctl.open(p, { id: OBS }, center);
  await tick();
  p.open = false;
  h.ctl.close(p);
  h.waiting[0]({ observers: [three] });
  assert.strictEqual(await done, false);
  assert.strictEqual(h.calls.show, 0, 'late answer drawn');
});

t('lifecycle: an answer for a popup that is no longer open is dropped, even with no close seen (review F4)', async () => {
  // Leaflet removed the popup without a popupclose reaching close():
  // token and popup still match, only isOpen() says it is gone.
  const h = harness();
  const p = h.popup();
  const done = h.ctl.open(p, { id: OBS }, center);
  await tick();
  p.open = false;
  h.waiting[0]({ observers: [three] });
  assert.strictEqual(await done, false);
  assert.strictEqual(h.calls.show, 0, 'drawn for a closed popup');
  assert.strictEqual(h.ctl.isShown(), false);
});

t('lifecycle: a late answer after another open is dropped; the newer one draws', async () => {
  const h = harness();
  const p1 = h.popup(), p2 = h.popup();
  const d1 = h.ctl.open(p1, { id: OBS }, center);
  await tick();
  const d2 = h.ctl.open(p2, { id: 'one' }, { lat: 55.4, lon: 10.4 });
  await tick();
  h.waiting[1]({ observers: [one] });
  assert.strictEqual(await d2, true);
  h.waiting[0]({ observers: [three] });
  assert.strictEqual(await d1, false, 'the older answer was drawn');
  assert.strictEqual(h.calls.show, 1);
});

t('lifecycle: a withheld list or a failed request draws nothing', async () => {
  const h = harness();
  const d1 = h.ctl.open(h.popup(), { id: OBS }, center);
  await tick();
  h.waiting[0]({ observers: [] });
  assert.strictEqual(await d1, false);
  const h2 = O.create({ fetchSet() { return Promise.reject(new Error('down')); }, show() { throw new Error('drawn'); }, clear() {} });
  assert.strictEqual(await h2.open({ isOpen: () => true }, { id: OBS }, center), false);
  assert.strictEqual(h.calls.show, 0);
});

Promise.all(pending).then(() => {
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
});
