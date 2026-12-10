/**
 * #1221 — the Position town opens the Map: ObserverPosition.positionMapHash
 * (the link builder) and positionCell's { mapLink: true } <a>, from the real
 * public/observer-approx.js in a vm sandbox with a tiny fake DOM that throws
 * on innerHTML, so the link is built with createElement + textContent.
 *
 *   GPS with a postnummer -> #/map?observer=<id>&showpostnr=<code>
 *                            (show only: never a DAGI filter param, F5)
 *   GPS without a town    -> #/map?observer=<id> (no area)
 *   ≈ estimate, None      -> null; the cell keeps its help button
 *
 * The owner guide documents the link (review F6).
 *
 * And public/dagi-outline.js (review F1): bounds() waits for the load in
 * flight (the Map's fit must not run before the outline is in), is null
 * for none or a failed load, and create({ className }) names the path.
 *
 * Review r2 R4: the shown area's outline is dashed in its own colour
 * (--geo-show-color, in style.css and the customizer's THEME_CSS_MAP).
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

let passed = 0, failed = 0;
function t(name, fn) {
  try { fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + e.message); }
}

function fakeDoc() {
  function el(tag) {
    const node = {
      tagName: tag.toUpperCase(), children: [], attrs: {}, className: '', _text: '', type: '',
      setAttribute(k, v) { this.attrs[k] = String(v); },
      getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; },
      appendChild(c) { c.parentNode = this; this.children.push(c); return c; },
      addEventListener() {},
      get textContent() { return this._text + this.children.map(c => c.textContent).join(''); },
      set textContent(v) { this._text = String(v); this.children = []; },
      insertAdjacentHTML() { throw new Error('insertAdjacentHTML used'); },
    };
    for (const k of ['innerHTML', 'outerHTML']) {
      Object.defineProperty(node, k, { get() { throw new Error(k + ' read'); }, set() { throw new Error(k + ' set'); } });
    }
    return node;
  }
  return { createElement: el, createTextNode: s => ({ tagName: '#text', children: [], textContent: String(s) }) };
}
function all(node, pred, out) {
  out = out || [];
  if (pred(node)) out.push(node);
  for (const c of node.children || []) all(c, pred, out);
  return out;
}

const ctx = { window: {}, document: fakeDoc(), Number, Math, String, WeakMap, encodeURIComponent, decodeURIComponent, URLSearchParams };
vm.createContext(ctx);
vm.runInContext(fs.readFileSync(path.join(__dirname, 'public/observer-approx.js'), 'utf8'), ctx);
const P = ctx.window.ObserverPosition;

const ID = '12052057E2C18EC7B3DDD0104AE87363E8909F9D9719119D985249923BD87702';
const town = { id: ID, name: 'Vordingborg obs', hasPosition: true, postnummer: { code: '4760', name: 'Vordingborg' } };
const plain = { id: 'abc', name: 'Berlin obs', hasPosition: true };
const approx = {
  id: 'a', hasPosition: false, positionSource: 'postnummer', approxPostnummer: { code: '8000', name: 'Aarhus C' },
  approxNeighborCount: 2, approxLat: 56.15, approxLon: 10.2,
};
const none = { id: 'n', hasPosition: false };
const params = h => new URLSearchParams(h.slice(h.indexOf('?') + 1));

console.log('\n=== #1221 Position opens the Map ===');

t('positionMapHash is exported', () => {
  assert.strictEqual(typeof P.positionMapHash, 'function');
});

t('GPS with a postnummer: #/map with the area and the observer', () => {
  assert.strictEqual(P.positionMapHash(town), '#/map?observer=' + ID + '&showpostnr=4760');
});

t('F5: the link only shows the area: it carries no DAGI filter param', () => {
  // postnr/kommune/landsdel/dkregion are the DAGI filter's own params
  // (dagi-filter.js PARAMS); the router would select and save them.
  const q = params(P.positionMapHash(town));
  for (const k of ['postnr', 'kommune', 'landsdel', 'dkregion']) assert.ok(!q.has(k), k + ' in ' + q);
  assert.strictEqual(q.get('showpostnr'), '4760');
});

t('GPS without a postnummer: the observer, no area', () => {
  const h = P.positionMapHash(plain);
  assert.strictEqual(h, '#/map?observer=abc');
  assert.ok(!params(h).has('postnr') && !params(h).has('showpostnr'));
  // An empty or malformed postnummer is the same as none.
  assert.strictEqual(P.positionMapHash(Object.assign({}, plain, { postnummer: { code: '', name: 'x' } })), '#/map?observer=abc');
  assert.strictEqual(P.positionMapHash(Object.assign({}, plain, { postnummer: 'oops' })), '#/map?observer=abc');
});

t('≈ estimate and None: no link', () => {
  assert.strictEqual(P.positionMapHash(approx), null);
  assert.strictEqual(P.positionMapHash(none), null);
  assert.strictEqual(P.positionMapHash(null), null);
  // A GPS record with no id has nothing to point at.
  assert.strictEqual(P.positionMapHash({ hasPosition: true }), null);
});

t('the id and the code are URL-encoded, never raw', () => {
  const h = P.positionMapHash({ id: 'a&b=c#d', hasPosition: true, postnummer: { code: '47&60', name: 'x' } });
  const q = params(h);
  assert.strictEqual(q.get('observer'), 'a&b=c#d');
  assert.strictEqual(q.get('showpostnr'), '47&60');
  assert.ok(!/#d/.test(h.slice(1)), 'a raw # would end the hash: ' + h);
});

t('positionCell { mapLink: true }: GPS town is an <a href> with the town as its text', () => {
  const cell = P.positionCell(town, ctx.document, null, { mapLink: true });
  const links = all(cell, n => n.tagName === 'A');
  assert.strictEqual(links.length, 1);
  const a = links[0];
  assert.strictEqual(a.getAttribute('href'), '#/map?observer=' + ID + '&showpostnr=4760');
  assert.strictEqual(a.textContent, '4760 Vordingborg');
  assert.strictEqual(cell.textContent, '4760 Vordingborg');
  assert.strictEqual(cell.getAttribute('data-position'), 'gps');
  assert.ok(/obs-position-map-link/.test(a.className));
  assert.ok(/map/i.test(a.getAttribute('aria-label') || ''), 'the link says it opens the map');
  assert.ok((a.getAttribute('aria-label') || '').includes('4760 Vordingborg'), 'the label keeps the visible text');
});

t('positionCell { mapLink: true }: plain GPS links without an area', () => {
  const a = all(P.positionCell(plain, ctx.document, null, { mapLink: true }), n => n.tagName === 'A')[0];
  assert.ok(a, 'plain GPS is a link too');
  assert.strictEqual(a.getAttribute('href'), '#/map?observer=abc');
  assert.strictEqual(a.textContent, 'GPS');
});

t('positionCell { mapLink: true }: ≈ and None keep their help buttons, no link', () => {
  for (const o of [approx, none]) {
    const cell = P.positionCell(o, ctx.document, null, { mapLink: true });
    assert.strictEqual(all(cell, n => n.tagName === 'A').length, 0, o.id);
    assert.strictEqual(all(cell, n => n.tagName === 'BUTTON').length, 1, o.id);
  }
});

t('no mapLink (the table cell, My Mesh): plain text, no link', () => {
  assert.strictEqual(all(P.positionCell(town, ctx.document), n => n.tagName === 'A').length, 0);
  const td = ctx.document.createElement('td');
  P.positionCell(town, ctx.document, td);
  assert.strictEqual(all(td, n => n.tagName === 'A').length, 0);
  assert.strictEqual(td.textContent, '4760 Vordingborg');
  const mm = P.positionCell(town, ctx.document, null, { gpsArea: false });
  assert.strictEqual(all(mm, n => n.tagName === 'A').length, 0);
  assert.strictEqual(mm.textContent, 'GPS');
});

t('the detail card and the slide-over ask for the link', () => {
  const det = fs.readFileSync(path.join(__dirname, 'public/observer-detail.js'), 'utf8');
  const obs = fs.readFileSync(path.join(__dirname, 'public/observers.js'), 'utf8');
  assert.ok(/positionCell\(obs, document, null, \{ mapLink: true \}\)/.test(det), 'observer-detail.js');
  assert.ok(/positionCell\(o, document, null, \{ mapLink: true \}\)/.test(obs), 'observers.js slide-over');
});

t('F6: the owner guide documents the clickable town and ?observer=', () => {
  const g = fs.readFileSync(path.join(__dirname, 'docs/user-guide/owner-guide.md'), 'utf8');
  const sec = g.slice(g.indexOf("## Set your observer's position"), g.indexOf('## Observer score'));
  assert.ok(sec.length > 100, 'no position section');
  assert.ok(sec.includes('#/map?observer=<id>&showpostnr=<postnummer>'), 'the link');
  assert.ok(sec.includes('#/map?observer=<id>`'), 'the observer-only link');
  assert.ok(/only shows the area/.test(sec), 'show only (F5)');
  assert.ok(/\*\*GPS\*\*/.test(sec) && /8200 Aarhus N/.test(sec), 'the town label');
});

// ---- dagi-outline.js bounds() (review F1) ----
const octx = { window: {}, Promise, Map };
vm.createContext(octx);
vm.runInContext(fs.readFileSync(path.join(__dirname, 'public/dagi-outline.js'), 'utf8'), octx);
const DO = octx.window.DagiOutline;
const B8200 = [[56.17, 10.12], [56.24, 10.22]];
function outlineWith(fetchJson, extra) {
  const onMap = new Set();
  const polys = [];
  const map = { removeLayer(l) { onMap.delete(l); }, hasLayer(l) { return onMap.has(l); }, fitBounds() { throw new Error('bounds() must not fit'); } };
  const L = { polygon(rings, style) { const p = { rings, style, addTo() { onMap.add(p); return p; } }; polys.push(p); return p; } };
  const o = DO.create(Object.assign({ L, map, fetchJson, decode: r => ({ rings: r.rings, bounds: r.bounds }), color: () => '', escape: x => x }, extra));
  return { o, polys, onMap };
}
function deferred() { let res, rej; const p = new Promise((a, b) => { res = a; rej = b; }); return { p, res, rej }; }
const tests = [];
function ta(name, fn) { tests.push([name, fn]); }

ta('bounds() with no area: null', async () => {
  const { o } = outlineWith(() => { throw new Error('no fetch'); });
  assert.strictEqual(await o.bounds(), null);
});

ta('bounds() waits for the load in flight, then gives the area\'s bounds', async () => {
  const d = deferred();
  const { o, polys } = outlineWith(() => d.p);
  o.show('layer=postnr&code=8200', { fit: false });
  let got = 'pending';
  const b = o.bounds().then(v => { got = v; });
  await new Promise(r => setTimeout(r, 20));
  assert.strictEqual(got, 'pending', 'bounds() settled before the outline loaded');
  d.res({ rings: [[[56.17, 10.12], [56.24, 10.22], [56.2, 10.15]]], bounds: B8200 });
  await b;
  assert.deepStrictEqual(got, B8200);
  assert.strictEqual(polys.length, 1, 'the outline is drawn by the time bounds() resolves');
});

ta('bounds() after a failed load: null', async () => {
  const { o } = outlineWith(() => Promise.reject(new Error('HTTP 502')));
  o.show('layer=postnr&code=8200');
  assert.strictEqual(await o.bounds(), null);
});

ta('bounds() of a cached area: at once, no new request', async () => {
  let calls = 0;
  const { o } = outlineWith(() => { calls++; return Promise.resolve({ rings: [[[1, 2], [3, 4], [5, 6]]], bounds: B8200 }); });
  await o.show('layer=postnr&code=8200');
  assert.deepStrictEqual(await o.bounds(), B8200);
  o.clear();
  assert.strictEqual(await o.bounds(), null, 'cleared: none');
  await o.show('layer=postnr&code=8200');
  assert.deepStrictEqual(await o.bounds(), B8200);
  assert.strictEqual(calls, 1);
});

ta('create({ className }) names the path; the default stays dagi-outline', async () => {
  const resp = { rings: [[[1, 2], [3, 4], [5, 6]]], bounds: B8200 };
  const a = outlineWith(() => Promise.resolve(resp));
  await a.o.show('q');
  assert.strictEqual(a.polys[0].style.className, 'dagi-outline');
  const b = outlineWith(() => Promise.resolve(resp), { className: 'dagi-outline dagi-outline-link' });
  await b.o.show('q');
  assert.strictEqual(b.polys[0].style.className, 'dagi-outline dagi-outline-link');
});

// Review r2 R4: the shown area's outline has its own colour token, dashed,
// apart from the selected area's --geo-filter-color, and the customizer
// maps the token (outside preset detection), per mode.
ta('--geo-show-color: defined in :root and both dark blocks, used dashed by path.dagi-outline-link', async () => {
  const css = fs.readFileSync(path.join(__dirname, 'public/style.css'), 'utf8');
  const defs = css.match(/--geo-show-color:\s*(#[0-9a-fA-F]{3,8});/g) || [];
  assert.strictEqual(defs.length, 3, 'expected :root + two dark definitions: ' + defs.length);
  const filter = (css.match(/--geo-filter-color:\s*(#[0-9a-fA-F]{3,8});/) || [])[1];
  defs.forEach(d => assert.notStrictEqual(d.split(':')[1].trim().replace(';', '').toLowerCase(), String(filter).toLowerCase(), 'same as --geo-filter-color'));
  const rule = (css.match(/path\.dagi-outline-link\s*\{([^}]*)\}/) || [])[1] || '';
  assert.ok(/stroke:\s*var\(--geo-show-color\)/.test(rule), 'stroke: ' + rule);
  assert.ok(/stroke-dasharray:\s*\d/.test(rule), 'not dashed: ' + rule);
  assert.ok(!/#[0-9a-fA-F]{3,8}\b|rgba?\(/.test(rule), 'a literal colour in the rule');
  assert.ok(!/path\.dagi-outline(?!-link)[^{]*\{[^}]*stroke-dasharray/.test(css), 'the selected outline is dashed too');
});

ta('customizer: geoShowColor maps --geo-show-color, labelled, outside preset detection, applied per mode', async () => {
  const { loadCustomizer } = require('./tests/customizer-sandbox');
  const src = fs.readFileSync(path.join(__dirname, 'public/customize-v2.js'), 'utf8');
  const light = loadCustomizer({});
  assert.strictEqual(light.api.THEME_CSS_MAP.geoShowColor, '--geo-show-color');
  assert.deepStrictEqual(JSON.parse(JSON.stringify(light.api.MAP_AREA_COLOR_KEYS)), ['geoShowColor']);
  assert.ok((src.match(/\bgeoShowColor: '/g) || []).length >= 3, 'no label or description');
  assert.ok(/class="cust-map-area-colors"/.test(src), 'no Theme tab group');
  const detect = src.slice(src.indexOf('var THEME_COLOR_KEYS = Object.keys(THEME_CSS_MAP)'), src.indexOf('// ── Brand logo swap helper'));
  assert.ok(/MAP_AREA_COLOR_KEYS\.indexOf\(k\) === -1/.test(detect), 'the token is in preset detection');
  light.api.init({});
  light.api.writeOverrides({ theme: { geoShowColor: '#112233' }, themeDark: { geoShowColor: '#445566' } });
  light.api.applyCSS(light.api.computeEffective({}, light.api.readOverrides()), light.api.readOverrides());
  assert.strictEqual(light.rootStyle._props['--geo-show-color'], '#112233');
  const dark = loadCustomizer({ theme: 'dark' });
  dark.api.init({});
  dark.api.writeOverrides({ theme: { geoShowColor: '#112233' }, themeDark: { geoShowColor: '#445566' } });
  dark.api.applyCSS(dark.api.computeEffective({}, dark.api.readOverrides()), dark.api.readOverrides());
  assert.strictEqual(dark.rootStyle._props['--geo-show-color'], '#445566');
});

(async () => {
  for (const [name, fn] of tests) {
    try { await fn(); passed++; console.log('  ✓ ' + name); }
    catch (e) { failed++; console.error('  ✗ ' + name + ': ' + e.message); }
  }
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  if (failed) process.exit(1);
})();
