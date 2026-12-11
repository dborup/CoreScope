/**
 * test-issue-1033-map-legend.js — #1033 items 1 and 1b, unit level.
 *
 * 1b: the Map legend's role icons were hard-coded Phosphor glyphs
 *     (`shapeMap` in buildRoleChecks) that did not match the markers
 *     (repeater ◇ vs a drawn circle, companion ● vs a square, …). Each icon
 *     is now the marker's own shape from roles.js ROLE_SHAPES.
 * 1:  Mastedatabasen antenna sites were filled dots like a repeater. They
 *     are now an open mast symbol (MastsLayer.GLYPH), the same strokes on
 *     the map's canvas and in the legend's "Antenna sites" row.
 *
 * Runs the REAL public/roles.js, public/masts-layer.js and public/map.js in
 * a vm sandbox (the pattern of test-important-links-byte-filter.js).
 */
'use strict';

const vm = require('vm');
const fs = require('fs');
const path = require('path');
const assert = require('assert');

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ✅ ' + name); }
  catch (e) { failed++; console.log('  ❌ ' + name + ': ' + e.message); }
}

const ROOT = path.join(__dirname, 'public');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
const ROLES = ['repeater', 'companion', 'room', 'sensor', 'observer'];
const CSS = { '--mast-site': '#0e7490', '--mast-interference': '#b45309', '--mc-marker-stroke-color': '#fff' };

// The geometry an SVG string draws first: the same rule the E2E applies to
// the live DOM (a polygon is named by its corner count).
function shapeOf(svg) {
  const m = /<(circle|rect|polygon|path)\b([^>]*)>/.exec(svg);
  if (!m) return 'none';
  if (m[1] === 'circle') return 'circle';
  if (m[1] === 'rect') return 'square';
  if (m[1] === 'path') return 'path';
  const pts = /points="([^"]*)"/.exec(m[2])[1].trim().split(/\s+/).length;
  return { 3: 'triangle', 4: 'diamond', 6: 'hexagon', 10: 'star' }[pts] || 'polygon' + pts;
}

function fakeEl() {
  const el = {
    hidden: false, dataset: {}, className: '', innerHTML: '', _kids: [], _attrs: {},
    setAttribute(k, v) { this._attrs[k] = v; },
    append(...k) { this._kids.push(...k); },
  };
  Object.defineProperty(el, 'textContent', {
    get() { return this._kids.map((k) => (typeof k === 'string' ? k : k.textContent || '')).join(''); },
    set(v) { this._kids = v ? [String(v)] : []; },
  });
  return el;
}

function makeSandbox(elements) {
  const L = {
    divIcon: (opts) => ({ options: opts }), point: (x, y) => ({ x, y }),
    layerGroup: () => ({ addLayer() { return this; }, on() { return this; } }),
  };
  const doc = {
    documentElement: { style: {} },
    getElementById: (id) => elements[id] || null,
    createElement: () => fakeEl(),
    querySelector: () => null, querySelectorAll: () => [], addEventListener() {},
    head: { appendChild() {} }, body: { appendChild() {} },
  };
  const ctx = {
    window: {}, document: doc, console, Math, String, Number, JSON, Promise, Error, Date, Map, Set,
    setTimeout, clearTimeout, parseInt, parseFloat, isFinite, isNaN, Array, Object, Intl,
    getComputedStyle: () => ({ getPropertyValue: (n) => CSS[n] || '' }),
    escapeHtml: (s) => (s == null ? '' : String(s)),
    api: () => new Promise(() => {}), CLIENT_TTL: {},
    registerPage() {}, onWS() {}, offWS() {}, addEventListener() {}, dispatchEvent() {},
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    navigator: { userAgent: '' }, L,
    fetch: () => new Promise(() => {}),
  };
  ctx.window = ctx;
  vm.createContext(ctx);
  for (const f of ['roles.js', 'masts-layer.js', 'map.js']) vm.runInContext(read(f), ctx, { filename: f });
  return ctx;
}

const ctx = makeSandbox({});
const mi = ctx.__meshcoreMapInternals;
const ML = ctx.MastsLayer;

console.log('\n=== 1b: legend icons come from the markers\' shape source ===');
test('the legend builder has no hard-coded shape table any more', () => {
  const src = read('map.js');
  assert.ok(!/shapeMap/.test(src), 'map.js still has a shapeMap');
  const body = src.slice(src.indexOf('function buildRoleChecks('), src.indexOf('function nodePassesByteSizeFilter('));
  assert.ok(/roleLegendIcon\(role\)/.test(body), 'buildRoleChecks must draw each icon with roleLegendIcon(role)');
  assert.ok(!/phosphor-sprite/.test(body), 'buildRoleChecks must not use a Phosphor glyph as a role icon');
});
for (const role of ROLES) {
  test(`${role}: legend icon shape = ROLE_SHAPES = drawn marker shape`, () => {
    const legend = shapeOf(mi.roleLegendIcon(role));
    const marker = shapeOf(mi.makeMarkerIcon(role, false, false).options.html);
    assert.strictEqual(legend, ctx.ROLE_SHAPES[role], 'legend');
    assert.strictEqual(marker, ctx.ROLE_SHAPES[role], 'marker');
  });
  test(`${role}: legend icon is filled with the role's live colour variable`, () => {
    assert.ok(mi.roleLegendIcon(role).includes(`fill="var(--mc-role-${role})"`));
  });
}
test('one source: changing ROLE_SHAPES moves the legend AND the marker', () => {
  const ctx2 = makeSandbox({});
  ctx2.ROLE_SHAPES.repeater = 'triangle';
  ctx2.ROLE_SHAPES.observer = 'square';
  for (const role of ['repeater', 'observer']) {
    assert.strictEqual(shapeOf(ctx2.__meshcoreMapInternals.roleLegendIcon(role)), ctx2.ROLE_SHAPES[role], role + ' legend');
    assert.strictEqual(shapeOf(ctx2.__meshcoreMapInternals.makeMarkerIcon(role).options.html), ctx2.ROLE_SHAPES[role], role + ' marker');
  }
});
test('the legend icons are five different shapes', () => {
  assert.strictEqual(new Set(ROLES.map((r) => shapeOf(mi.roleLegendIcon(r)))).size, 5);
});

console.log('\n=== 1: the antenna-site symbol ===');
test('the site style is open line work in --mast-site with the marker halo', () => {
  const s = ML.styles().sites;
  assert.strictEqual(s.fill, false, 'a site must not be a filled shape');
  assert.strictEqual(s.color, CSS['--mast-site']);
  assert.strictEqual(s.haloColor, CSS['--mc-marker-stroke-color']);
  assert.strictEqual(s.radius, ML.GLYPH_BOX / 2, 'hit area = the glyph');
});
test('the legend glyph is the canvas glyph: same strokes, theme colours, no fill', () => {
  const svg = ML.glyphSVG(14);
  const d = ML.glyphPath();
  assert.ok(d.startsWith(ML.GLYPH.lines.map((l) => `M${l[0]} ${l[1]}L${l[2]} ${l[3]}`).join('')), 'the path starts with the mast lines');
  assert.strictEqual((d.match(/A/g) || []).length, ML.GLYPH.arcs.length, 'one SVG arc per radio arc');
  assert.ok(svg.includes(`class="mc-mast-glyph-frame" d="${d}" fill="none" stroke="var(--mast-site)"`), svg);
  assert.ok(svg.includes(`cx="${ML.GLYPH.dot[0]}" cy="${ML.GLYPH.dot[1]}" r="${ML.GLYPH.dot[2]}" fill="var(--mast-site)"`));
  assert.ok(!/#[0-9a-f]{3,6}/i.test(svg), 'no hard-coded colour');
  assert.ok(!ROLES.map((r) => ctx.ROLE_SHAPES[r]).includes(shapeOf(svg)), 'drawn like a role marker: ' + shapeOf(svg));
});

// A canvas context that records what is painted, to check the centre.
function recordingCtx() {
  const ops = [];
  let cur = [];
  return {
    ops,
    beginPath() { cur = []; }, moveTo(x, y) { cur.push(['M', x, y]); }, lineTo(x, y) { cur.push(['L', x, y]); },
    arc(x, y, r, a0, a1) { cur.push(['A', x, y, r, a0, a1]); },
    stroke() { ops.push({ kind: 'stroke', path: cur.slice(), width: this.lineWidth, color: this.strokeStyle }); },
    fill() { ops.push({ kind: 'fill', path: cur.slice(), color: this.fillStyle }); },
  };
}
function segDist(px, py, ax, ay, bx, by) {
  const dx = bx - ax, dy = by - ay;
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy)));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}
test('drawGlyph leaves the site\'s centre unpainted (a filled dot would not)', () => {
  const c = recordingCtx();
  const X = 100, Y = 50, SIZE = 16;
  ML.drawGlyph(c, X, Y, SIZE, '#0e7490', '#fff');
  assert.ok(c.ops.length >= 3, 'halo, frame and antenna are painted');
  for (const op of c.ops) {
    for (let i = 0; i < op.path.length; i++) {
      const p = op.path[i];
      if (p[0] === 'A') {
        // The nearest of 64 points along the arc (a full circle for the antenna).
        const a0 = p[4] === undefined ? 0 : p[4], a1 = p[5] === undefined ? 2 * Math.PI : p[5];
        let near = Infinity;
        for (let t = 0; t <= 64; t++) {
          const a = a0 + (a1 - a0) * t / 64;
          near = Math.min(near, Math.hypot(X - (p[1] + p[3] * Math.cos(a)), Y - (p[2] + p[3] * Math.sin(a))));
        }
        if (op.kind === 'fill') near = Math.hypot(X - p[1], Y - p[2]) - p[3];
        const pad = op.kind === 'stroke' ? op.width / 2 : 0;
        assert.ok(near > pad + 0.5, `${op.kind} arc within ${pad} px of the centre`);
      } else if (p[0] === 'L') {
        const a = op.path[i - 1];
        assert.ok(segDist(X, Y, a[1], a[2], p[1], p[2]) > op.width / 2 + 0.5, `${op.kind} line within ${op.width / 2} px of the centre`);
      }
    }
  }
  assert.ok(c.ops.some((o) => o.kind === 'stroke' && o.color === '#0e7490'), 'the frame is stroked in the site colour');
  assert.ok(c.ops.filter((o) => o.kind === 'fill').every((o) => o.path.length === 1 && o.path[0][0] === 'A' && o.path[0][2] < Y - 3 && o.path[0][5] - o.path[0][4] >= 2 * Math.PI - 1e-9),
    'the only fill is the antenna at the top');
});

console.log('\n=== 1: the site symbol is painted from a cached sprite (perf) ===');
// A sandbox whose document makes canvases with a recording 2D context.
function spriteSandbox() {
  const made = [];
  const s = makeSandbox({});
  s.document.createElement = (tag) => {
    if (tag !== 'canvas') return fakeEl();
    const c = { width: 0, height: 0, _ctx: Object.assign(recordingCtx(), { scale(x, y) { this.scaled = [x, y]; } }) };
    c.getContext = () => c._ctx;
    made.push(c);
    return c;
  };
  return { ML: s.MastsLayer, made, s };
}
test('one sprite per size, colour, halo and pixel ratio, reused for every site', () => {
  const { ML: M, made } = spriteSandbox();
  const a = M.glyphSprite(16, '#0e7490', '#fff', 1);
  assert.ok(a && a.canvas === made[0], 'a sprite is a canvas');
  assert.strictEqual(M.glyphSprite(16, '#0e7490', '#fff', 1), a, 'the same key reuses the sprite');
  assert.strictEqual(made.length, 1, 'no second canvas for the same key');
  for (const args of [[16, '#ff0000', '#fff', 1], [16, '#0e7490', '#000', 1], [16, '#0e7490', '#fff', 2], [20, '#0e7490', '#fff', 1]]) {
    assert.notStrictEqual(M.glyphSprite(...args), a, 'a new sprite for ' + args.join(' '));
  }
  assert.strictEqual(made.length, 5);
  const big = M.glyphSprite(16, '#0e7490', '#fff', 2);
  assert.strictEqual(big.canvas.width, Math.ceil(big.size * 2), 'drawn at the pixel ratio');
  assert.deepStrictEqual(big.canvas._ctx.scaled, [2, 2]);
  assert.ok(big.size > 16, 'padded so the halo and arcs are not clipped');
});
test('the sprite holds the same strokes, centred in it', () => {
  const { ML: M } = spriteSandbox();
  const sp = M.glyphSprite(16, '#0e7490', '#fff', 1);
  const direct = recordingCtx();
  const off = (16 - sp.size) / 2; // drawGlyph at the box centre vs the sprite centre
  M.drawGlyph(direct, 8 - off, 8 - off, 16, '#0e7490', '#fff');
  assert.deepStrictEqual(sp.canvas._ctx.ops, direct.ops);
});
test('the sprite cache is bounded', () => {
  const { ML: M, made } = spriteSandbox();
  for (let i = 0; i < 3 * M.SPRITE_CAP; i++) M.glyphSprite(16, 'rgb(' + i + ',0,0)', '#fff', 1);
  const first = M.glyphSprite(16, 'rgb(0,0,0)', '#fff', 1);
  assert.strictEqual(made[made.length - 1], first.canvas, 'an old key was evicted and redrawn');
});
test('paintSite copies the sprite once, snapped to a device pixel, centred on the site', () => {
  const { ML: M } = spriteSandbox();
  const calls = [];
  const target = { drawImage(...a) { calls.push(a); } };
  M.paintSite(target, 100.3, 50.6, 16, '#0e7490', '#fff', 2);
  assert.strictEqual(calls.length, 1, 'one drawImage per site');
  const [img, x, y, w, h] = calls[0];
  assert.strictEqual(img, M.glyphSprite(16, '#0e7490', '#fff', 2).canvas);
  assert.strictEqual(w, h);
  assert.ok(Math.abs(x + w / 2 - 100.3) <= 0.25 && Math.abs(y + h / 2 - 50.6) <= 0.25, 'centred on the site');
  assert.strictEqual((x * 2) % 1, 0, 'x on a device pixel');
  assert.strictEqual((y * 2) % 1, 0, 'y on a device pixel');
});
test('paintSite falls back to the strokes without a canvas', () => {
  const c = recordingCtx();
  ML.paintSite(c, 100, 50, 16, '#0e7490', '#fff', 1); // the main sandbox has no canvas
  assert.ok(c.ops.some((o) => o.kind === 'stroke' && o.color === '#0e7490'));
});
test('the map\'s site marker paints through paintSite, not the strokes', () => {
  const src = read('masts-layer.js');
  const body = src.slice(src.indexOf('MastMarker = L.CircleMarker.extend('), src.indexOf('return new MastMarker('));
  assert.ok(/paintSite\(ctx,/.test(body), 'the marker must use the sprite');
  assert.ok(!/drawGlyph\(/.test(body), 'the marker must not trace the strokes per site');
});

// A stand-in for Leaflet's CircleMarker: enough for MastMarker's
// _updatePath (the real canvas renderer is in the E2E).
function fakeLeaflet(retina) {
  function CircleMarker() {}
  CircleMarker.prototype._updatePath = function () { throw new Error('the circle was drawn'); };
  CircleMarker.extend = (proto) => {
    function M(ll, opts) { this.options = opts; }
    M.prototype = Object.assign(Object.create(CircleMarker.prototype), proto);
    return M;
  };
  return { CircleMarker, Browser: { retina } };
}
for (const retina of [true, false]) {
  const ratio = retina ? 2 : 1;
  test(`the site marker paints a ${ratio}x sprite on a ${retina ? 'retina' : 'standard'} screen (the renderer's ratio)`, () => {
    const { ML: M, made, s } = spriteSandbox();
    s.L = fakeLeaflet(retina);
    const calls = [];
    const m = M.mastMarker([56.45, 9.4], M.styles().sites);
    m._renderer = { _drawing: true, _ctx: { save() {}, restore() {}, drawImage(...a) { calls.push(a); } } };
    m._empty = () => false;
    m._point = { x: 100, y: 50 };
    m._radius = M.GLYPH_BOX / 2;
    m._updatePath();
    assert.strictEqual(calls.length, 1, 'one drawImage');
    const sp = made.find((c) => c === calls[0][0]);
    assert.ok(sp, 'the image is a sprite');
    assert.deepStrictEqual(sp._ctx.scaled, [ratio, ratio], 'sprite drawn at ' + ratio + 'x');
    assert.strictEqual(calls[0][3], M.GLYPH_BOX + 4, 'copied at its CSS size');
    assert.strictEqual(sp.width, Math.ceil(calls[0][3] * ratio), 'backed at ' + ratio + ' device px per CSS px');
  });
}

console.log('\n=== 1: the legend\'s "Antenna sites" row ===');
test('hidden while the sites overlay is off, shown with the zoom gate while on', () => {
  const row = fakeEl();
  row.hidden = true;
  const ctx3 = makeSandbox({ mcLegendMasts: row });
  const m3 = ctx3.__meshcoreMapInternals;
  m3.renderMastsLegend(true, 13);
  assert.strictEqual(row.hidden, false);
  assert.strictEqual(row.textContent.replace(/\s+/g, ' ').trim(), 'Antenna sites (zoom 13+)');
  assert.ok(row._kids[0].innerHTML.includes('mc-mast-glyph-frame'), 'the row carries the sites\' own symbol');
  m3.renderMastsLegend(false, 13);
  assert.strictEqual(row.hidden, true);
  m3.renderMastsLegend(true, 15);
  assert.ok(row.textContent.includes('(zoom 15+)'), 'a raised gate is shown');
});
test('the masts controller announces the sites overlay to the map', () => {
  const src = read('masts-layer.js');
  assert.ok(/groups\.sites\.on\('add remove', announce\)/.test(src));
  assert.ok(/map\.fire\('mcmastssites'/.test(src));
  assert.ok(/map\.on\('mcmastssites'/.test(read('map.js')));
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
