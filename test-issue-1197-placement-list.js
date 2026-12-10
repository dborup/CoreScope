/**
 * #1197 M2 — "Estimated from N neighbours" on the observer detail page:
 * the row builder in the real public/observer-approx.js, loaded in a vm
 * sandbox with a tiny fake DOM, and the ?section=obs-placement deep link in
 * the real public/observer-detail.js.
 *
 * The fake DOM throws on innerHTML / outerHTML / insertAdjacentHTML, so the
 * list must be built with createElement + textContent: a hostile neighbour
 * name stays text.
 *
 * The data is GET /api/observers/{id}'s approxNeighbors / approxSpreadKm
 * (#1197 M1): weightPct is whole per cent, distanceKm is from the marker
 * shown. A withheld list is an absent approxNeighbors with
 * approxNeighborCount still set: the card then keeps the count only.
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
      tagName: tag.toUpperCase(), children: [], attrs: {}, className: '', _text: '', open: false, id: '',
      listeners: {},
      setAttribute(k, v) { this.attrs[k] = String(v); },
      getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; },
      appendChild(c) { c.parentNode = this; this.children.push(c); return c; },
      addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); },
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
const byClass = (node, cls) => all(node, n => (' ' + (n.className || '') + ' ').includes(' ' + cls + ' '));

const ctx = { window: {}, document: fakeDoc(), Number, Math, String, WeakMap, encodeURIComponent, decodeURIComponent, URLSearchParams };
vm.createContext(ctx);
vm.runInContext(fs.readFileSync(path.join(__dirname, 'public/observer-approx.js'), 'utf8'), ctx);
const P = ctx.window.ObserverPosition;
const doc = ctx.document;

const HOSTILE = '<img src=x onerror=alert(1)>';
const PK1 = '1197b10000000000000000000000000000000000000000000000000000000001';
const PK2 = '1197b20000000000000000000000000000000000000000000000000000000002';
const PK3 = '1197b30000000000000000000000000000000000000000000000000000000003';
function approxObs(extra) {
  return Object.assign({
    id: '1197c1', name: 'Approx', hasPosition: false,
    positionSource: 'postnummer', approxPostnummer: { code: '8000', name: 'Aarhus C' },
    approxNeighborCount: 3, approxLat: 56.15, approxLon: 10.2,
    approxSpreadKm: 1.25,
    approxNeighbors: [
      { pubkey: PK1, name: 'Strong ' + HOSTILE, count: 40, weightPct: 67, distanceKm: 0.4, lat: 56.1, lon: 10.2 },
      { pubkey: PK2, name: 'Middle', count: 15, weightPct: 25, distanceKm: 1.25, lat: 56.1, lon: 10.2 },
      { pubkey: PK3, name: '', count: 1, weightPct: 8, distanceKm: 12, lat: 56.1, lon: 10.2 },
    ],
  }, extra || {});
}

console.log('\n=== #1197 M2 placement list ===');

t('the module exposes placementList', () => {
  assert.strictEqual(typeof P.placementList, 'function');
});

t('summary: "Estimated from N neighbours · spread X km"', () => {
  assert.strictEqual(P.placementSummary(approxObs()), 'Estimated from 3 neighbours · spread 1.3 km');
  assert.strictEqual(P.placementSummary(approxObs({ approxSpreadKm: 0.04 })), 'Estimated from 3 neighbours · spread 0.0 km');
});

t('a <details>, closed by default, with the summary and one row per neighbour', () => {
  const d = P.placementList(approxObs(), doc);
  assert.ok(d, 'a list');
  assert.strictEqual(d.tagName, 'DETAILS');
  assert.strictEqual(d.open, false, 'closed by default');
  assert.strictEqual(d.id, 'obs-placement');
  assert.strictEqual(d.getAttribute('data-testid'), 'obs-placement');
  const summary = all(d, n => n.tagName === 'SUMMARY');
  assert.strictEqual(summary.length, 1);
  assert.strictEqual(summary[0].textContent, 'Estimated from 3 neighbours · spread 1.3 km');
  assert.strictEqual(byClass(d, 'obs-placement-row').length, 3);
});

t('a row: name linking to #/nodes/{pubkey}, packets heard, weight %, km from the marker', () => {
  const d = P.placementList(approxObs(), doc);
  const rows = byClass(d, 'obs-placement-row');
  const link = all(rows[1], n => n.tagName === 'A')[0];
  assert.strictEqual(link.getAttribute('href'), '#/nodes/' + PK2);
  assert.strictEqual(link.textContent, 'Middle');
  const meta = byClass(rows[1], 'obs-placement-meta')[0].textContent;
  assert.strictEqual(meta, '15 packets heard · 25% · 1.3 km from the marker');
  assert.strictEqual(byClass(rows[2], 'obs-placement-meta')[0].textContent, '1 packet heard · 8% · 12.0 km from the marker');
});

t('weights are shown as whole per cent (weightPct), not as a fraction or a count', () => {
  const rows = byClass(P.placementList(approxObs(), doc), 'obs-placement-row');
  const pcts = rows.map(r => (byClass(r, 'obs-placement-meta')[0].textContent.match(/· (\d+)% ·/) || [])[1]);
  assert.deepStrictEqual(pcts, ['67', '25', '8']);
});

t('a hostile name stays text (no HTML is parsed) and keeps its own link', () => {
  const d = P.placementList(approxObs(), doc);
  const link = all(byClass(d, 'obs-placement-row')[0], n => n.tagName === 'A')[0];
  assert.strictEqual(link.textContent, 'Strong ' + HOSTILE);
  assert.strictEqual(link.children.length, 0, 'the name is one text value, not parsed children');
  assert.ok(!all(d, n => n.tagName === 'IMG').length, 'an <img> element was built');
});

t('a neighbour without a name shows its short key', () => {
  const link = all(byClass(P.placementList(approxObs(), doc), 'obs-placement-row')[2], n => n.tagName === 'A')[0];
  assert.strictEqual(link.textContent, PK3.slice(0, 8) + '…');
  assert.strictEqual(link.getAttribute('href'), '#/nodes/' + PK3);
});

t('the note: the marker is the postnummer\'s point, not the raw estimate', () => {
  const note = byClass(P.placementList(approxObs(), doc), 'obs-placement-note');
  assert.strictEqual(note.length, 1);
  assert.ok(/postnummer/.test(note[0].textContent) && /not the raw estimate/.test(note[0].textContent), note[0].textContent);
});

t('one neighbour: singular wording and no spread', () => {
  const o = approxObs({ approxNeighborCount: 1, approxSpreadKm: 0, approxNeighbors: [approxObs().approxNeighbors[0]] });
  o.approxNeighbors[0] = Object.assign({}, o.approxNeighbors[0], { weightPct: 100 });
  const d = P.placementList(o, doc);
  assert.strictEqual(all(d, n => n.tagName === 'SUMMARY')[0].textContent, 'Estimated from 1 neighbour');
  const rows = byClass(d, 'obs-placement-row');
  assert.strictEqual(rows.length, 1);
  assert.ok(byClass(rows[0], 'obs-placement-meta')[0].textContent.includes('· 100% ·'));
});

t('withheld (no approxNeighbors, count kept): no list, no rows', () => {
  const o = approxObs();
  delete o.approxNeighbors;
  delete o.approxSpreadKm;
  assert.strictEqual(P.placementList(o, doc), null);
  assert.strictEqual(P.placementList(approxObs({ approxNeighbors: null }), doc), null);
});

t('zero neighbours (an empty list): no list', () => {
  assert.strictEqual(P.placementList(approxObs({ approxNeighbors: [] }), doc), null);
});

t('not approx (GPS, None, the switch off): no list', () => {
  assert.strictEqual(P.placementList({ id: 'g', hasPosition: true, lat: 55, lon: 12, approxNeighbors: approxObs().approxNeighbors }, doc), null);
  assert.strictEqual(P.placementList({ id: 'n', hasPosition: false }, doc), null);
  ctx.window.EstimatedPositions = { observersEnabled: () => false };
  try { assert.strictEqual(P.placementList(approxObs(), doc), null); }
  finally { delete ctx.window.EstimatedPositions; }
});

t('garbage numbers do not print NaN', () => {
  const o = approxObs({ approxSpreadKm: 'x', approxNeighbors: [{ pubkey: PK1, name: 'A', count: 'x', weightPct: null, distanceKm: undefined }] });
  const d = P.placementList(o, doc);
  assert.ok(!/NaN|undefined|null/.test(d.textContent), d.textContent);
});

t('opened: the deep link opens it (open: true)', () => {
  assert.strictEqual(P.placementList(approxObs(), doc, { open: true }).open, true);
});

// #1197 review N2: the deep link focuses #obs-placement; a <details> takes
// focus from a script only with a tabindex.
t('the list can take focus from the deep link (tabindex -1)', () => {
  const det = P.placementList(approxObs(), doc);
  assert.strictEqual(det.id, 'obs-placement');
  assert.strictEqual(det.getAttribute('tabindex'), '-1');
});

// The deep link in observer-detail.js: the same SECTION_IDS map as
// ?section=neighbors, loaded from the real file.
console.log('\n=== #1197 M2 ?section=obs-placement ===');
const dctx = {
  window: {}, document: { addEventListener() {} }, URLSearchParams, Object, String, console,
  registerPage() {}, setTimeout, clearTimeout,
};
vm.createContext(dctx);
vm.runInContext(fs.readFileSync(path.join(__dirname, 'public/observer-detail.js'), 'utf8'), dctx);
const sectionId = dctx.window.observerDetailSectionId;

t('?section=obs-placement maps to the list', () => {
  assert.strictEqual(sectionId('#/observers/abc?section=obs-placement'), 'obs-placement');
  assert.strictEqual(sectionId('#/observers/abc?section=neighbors'), 'obsNeighborsHeading', 'the existing section still works');
  assert.strictEqual(sectionId('#/observers/abc?section=__proto__'), null);
  assert.strictEqual(sectionId('#/observers/abc'), null);
});

t('placementOpenFromHash: only ?section=obs-placement opens the list', () => {
  assert.strictEqual(dctx.window.observerPlacementOpen('#/observers/abc?section=obs-placement'), true);
  assert.strictEqual(dctx.window.observerPlacementOpen('#/observers/abc?section=neighbors'), false);
  assert.strictEqual(dctx.window.observerPlacementOpen('#/observers/abc'), false);
});

// #1197 review N1: the URL follows the list, through replaceState.
dctx.window.ObserverPosition = P;
const sectionHash = dctx.window.observerPlacementSectionHash;
t('opening the list sets ?section=obs-placement, closing drops it', () => {
  assert.strictEqual(sectionHash('#/observers/abc', true), '#/observers/abc?section=obs-placement');
  assert.strictEqual(sectionHash('#/observers/abc?section=obs-placement', false), '#/observers/abc');
  assert.strictEqual(sectionHash('#/observers/abc?x=1&section=obs-placement', false), '#/observers/abc?x=1', 'other params stay');
  assert.strictEqual(sectionHash('#/observers/abc?section=neighbors', true), '#/observers/abc?section=obs-placement', 'the open list is the section now');
});
t('the hash already says so: no write', () => {
  assert.strictEqual(sectionHash('#/observers/abc?section=obs-placement', true), null);
  assert.strictEqual(sectionHash('#/observers/abc', false), null);
  assert.strictEqual(sectionHash('#/observers/abc?section=neighbors', false), null, 'closing leaves another section alone');
});
t('not an observer detail page: no write', () => {
  assert.strictEqual(sectionHash('#/observers', true), null);
  assert.strictEqual(sectionHash('#/observers?position=approx', true), null);
  assert.strictEqual(sectionHash('#/nodes/abc', true), null);
  assert.strictEqual(sectionHash('', true), null);
});

console.log('\n' + passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
