/**
 * #1221 — the Position town opens the Map: ObserverPosition.positionMapHash
 * (the link builder) and positionCell's { mapLink: true } <a>, from the real
 * public/observer-approx.js in a vm sandbox with a tiny fake DOM that throws
 * on innerHTML, so the link is built with createElement + textContent.
 *
 *   GPS with a postnummer -> #/map?postnr=<code>&observer=<id>
 *   GPS without a town    -> #/map?observer=<id> (no area)
 *   ≈ estimate, None      -> null; the cell keeps its help button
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
  assert.strictEqual(P.positionMapHash(town), '#/map?postnr=4760&observer=' + ID);
});

t('GPS without a postnummer: the observer, no area', () => {
  const h = P.positionMapHash(plain);
  assert.strictEqual(h, '#/map?observer=abc');
  assert.ok(!params(h).has('postnr'));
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
  assert.strictEqual(q.get('postnr'), '47&60');
  assert.ok(!/#d/.test(h.slice(1)), 'a raw # would end the hash: ' + h);
});

t('positionCell { mapLink: true }: GPS town is an <a href> with the town as its text', () => {
  const cell = P.positionCell(town, ctx.document, null, { mapLink: true });
  const links = all(cell, n => n.tagName === 'A');
  assert.strictEqual(links.length, 1);
  const a = links[0];
  assert.strictEqual(a.getAttribute('href'), '#/map?postnr=4760&observer=' + ID);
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

console.log('\n' + passed + ' passed, ' + failed + ' failed');
if (failed) process.exit(1);
