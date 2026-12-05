/**
 * #1122 M2 — the approximate (postnummer) observer marker and label,
 * public/observer-approx.js, loaded in a vm sandbox with a tiny fake DOM.
 *
 * The fake DOM throws on any innerHTML / outerHTML / insertAdjacentHTML, so
 * a builder that parses HTML fails here: every node must be built with
 * createElement + textContent (the XSS gate for this feature).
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
      tagName: tag.toUpperCase(), children: [], attrs: {}, className: '', _text: '', href: '',
      setAttribute(k, v) { this.attrs[k] = String(v); },
      getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; },
      appendChild(c) { this.children.push(c); return c; },
      get textContent() { return this._text + this.children.map(c => c.textContent).join(''); },
      set textContent(v) { this._text = String(v); this.children = []; },
      insertAdjacentHTML() { throw new Error('insertAdjacentHTML used'); },
    };
    for (const k of ['innerHTML', 'outerHTML']) {
      Object.defineProperty(node, k, { get() { throw new Error(k + ' read'); }, set() { throw new Error(k + ' set'); } });
    }
    return node;
  }
  return { createElement: el };
}

function find(node, pred) {
  if (pred(node)) return node;
  for (const c of node.children || []) { const f = find(c, pred); if (f) return f; }
  return null;
}
const byClass = (node, cls) => find(node, n => (' ' + n.className + ' ').includes(' ' + cls + ' '));

const ctx = { window: {}, document: fakeDoc(), Number, Math, String, encodeURIComponent };
vm.createContext(ctx);
vm.runInContext(fs.readFileSync(path.join(__dirname, 'public/observer-approx.js'), 'utf8'), ctx);
const A = ctx.window.ObserverApprox;

const placed = {
  id: 'abc123', name: 'Obs <img src=x onerror=alert(1)>', last_seen: '2026-12-03T10:00:00Z',
  lat: null, lon: null,
  positionSource: 'postnummer', approxPostnummer: { code: '8000', name: 'Aarhus C' },
  approxNeighborCount: 3, approxLat: 56.15, approxLon: 10.2,
};
const single = Object.assign({}, placed, { id: 'one', approxNeighborCount: 1, approxPostnummer: { code: '5000', name: 'Odense C' } });

console.log('\n=== #1122 M2 observer-approx ===');

t('isApprox: a full placement', () => assert.strictEqual(A.isApprox(placed), true));
t('isApprox: real, IATA, none and partial are not', () => {
  for (const o of [null, {}, { lat: 55, lon: 12 },
    Object.assign({}, placed, { positionSource: 'iata' }),
    Object.assign({}, placed, { positionSource: undefined }),
    Object.assign({}, placed, { approxPostnummer: null }),
    Object.assign({}, placed, { approxPostnummer: { code: '', name: 'x' } }),
    Object.assign({}, placed, { approxLat: undefined }),
    Object.assign({}, placed, { approxLon: NaN }),
    Object.assign({}, placed, { approxLat: '56.1' })]) {
    assert.strictEqual(A.isApprox(o), false, JSON.stringify(o));
  }
});
t('label: "≈ <code> <town>"', () => {
  assert.strictEqual(A.label(placed), '≈ 8000 Aarhus C');
  assert.strictEqual(A.label(single), '≈ 5000 Odense C');
});
t('tooltip: estimated from N neighbours, singular for one', () => {
  assert.strictEqual(A.tooltip(placed), 'Approximate position: estimated from 3 neighbours');
  assert.strictEqual(A.tooltip(single), 'Approximate position: estimated from 1 neighbour');
  assert.strictEqual(A.neighbours(Object.assign({}, placed, { approxNeighborCount: '2' })), '2 neighbours');
  assert.strictEqual(A.neighbours(Object.assign({}, placed, { approxNeighborCount: undefined })), '0 neighbours');
});
t('badge: text, title and screen-reader text, no HTML parsed', () => {
  const b = A.badge(placed, ctx.document);
  assert.strictEqual(b.className, 'obs-approx-badge');
  assert.strictEqual(b.getAttribute('title'), 'Approximate position: estimated from 3 neighbours');
  assert.strictEqual(b._text, '≈ 8000 Aarhus C');
  assert.ok(b.textContent.includes('estimated from 3 neighbours'));
});
t('badge: a hostile DAGI name stays text', () => {
  const o = Object.assign({}, placed, { approxPostnummer: { code: '<b>1</b>', name: '<img src=x onerror=alert(1)>' } });
  const b = A.badge(o, ctx.document);
  assert.strictEqual(b._text, '≈ <b>1</b> <img src=x onerror=alert(1)>');
  assert.strictEqual(b.children.filter(c => c.tagName === 'IMG' || c.tagName === 'B').length, 0);
});
t('markerElement: dashed dot plus label, tooltip on the marker', () => {
  const m = A.markerElement(placed, ctx.document);
  assert.strictEqual(m.className, 'obs-approx-marker');
  assert.ok(byClass(m, 'obs-approx-dot'), 'dot');
  assert.strictEqual(byClass(m, 'obs-approx-label').textContent, '≈ 8000 Aarhus C');
  assert.strictEqual(m.getAttribute('title'), 'Approximate position: estimated from 3 neighbours');
});
t('popupElement: name as text, code, neighbours, link; no coordinates', () => {
  const p = A.popupElement(placed, () => '5m ago', ctx.document);
  const text = p.textContent;
  assert.ok(text.includes('Obs <img src=x onerror=alert(1)>'), 'name kept as text');
  assert.ok(text.includes('≈ 8000 Aarhus C'));
  assert.ok(text.includes('from 3 neighbours'));
  assert.ok(text.includes('5m ago'));
  assert.ok(!/56\.15|10\.2\b|56,15/.test(text), 'no coordinates: ' + text);
  const a = byClass(p, 'obs-approx-link');
  assert.strictEqual(a.href, '#/observers/abc123');
  assert.ok(!find(p, n => n.tagName === 'IMG'), 'no element from the name');
});
t('popupElement: an id with markup is URL-encoded', () => {
  const p = A.popupElement(Object.assign({}, placed, { id: '"><x' }), null, ctx.document);
  assert.strictEqual(byClass(p, 'obs-approx-link').href, '#/observers/%22%3E%3Cx');
});
t('mapEntries: approximate observers only, skipping real and shown nodes', () => {
  const real = { id: 'r', lat: 55, lon: 12, positionSource: 'postnummer', approxPostnummer: { code: '1', name: 'x' }, approxLat: 1, approxLon: 1 };
  const shown = Object.assign({}, placed, { id: 'SHOWN' });
  const out = A.mapEntries([placed, single, real, shown, { id: 'none' }], new Set(['shown']));
  assert.strictEqual(JSON.stringify(out.map(e => [e.obs.id, e.lat, e.lon])), JSON.stringify([['abc123', 56.15, 10.2], ['one', 56.15, 10.2]]));
});
t('mapEntries: empty and missing input', () => {
  assert.strictEqual(A.mapEntries(null, null).length, 0);
  assert.strictEqual(A.mapEntries([], new Set()).length, 0);
});
t('perf: 10,000 observers classified in under 50 ms', () => {
  const many = [];
  for (let i = 0; i < 10000; i++) many.push(i % 4 ? { id: 'r' + i, lat: 55, lon: 12 } : Object.assign({}, placed, { id: 'p' + i }));
  const t0 = Date.now();
  const out = A.mapEntries(many, new Set());
  const ms = Date.now() - t0;
  assert.strictEqual(out.length, 2500);
  assert.ok(ms < 50, ms + ' ms');
});

// ── #1122 M3: an IATA code does not keep an observer off the placement ──
console.log('\n=== #1122 M3 postnummer before IATA ===');

const iataPlaced = Object.assign({}, placed, { id: 'cph1', iata: 'CPH' });
// A wardriving observer row: the placement without coordinates.
const wdRow = { observerId: '7', observerName: 'WD <b>x</b>', iata: 'CPH', positionSource: 'postnummer',
  approxPostnummer: { code: '8000', name: 'Aarhus C' }, approxNeighborCount: 2 };

// Documentation only, not red→green: isApprox and mapEntries never read the
// IATA code, so these two assertions passed before M3 too. The M3 change
// (an IATA code no longer keeps an observer off the placement) is
// server-side and is pinned by TestObserverPostnummerIATACodePlaced in
// cmd/server. They stay as a guard that the frontend does not start
// dropping an IATA-coded observer's placement on its own.
t('[documentation only] isApprox/mapEntries ignore the IATA code: an IATA-coded observer with a placement is approximate', () => {
  assert.strictEqual(A.isApprox(iataPlaced), true);
  assert.strictEqual(A.mapEntries([iataPlaced], new Set()).length, 1);
  assert.strictEqual(A.label(iataPlaced), '≈ 8000 Aarhus C');
});
t('hasPlacement: a placement with or without coordinates; IATA rows are not', () => {
  assert.strictEqual(A.hasPlacement(placed), true);
  assert.strictEqual(A.hasPlacement(wdRow), true);
  assert.strictEqual(A.isApprox(wdRow), false, 'no coordinates: never a map marker');
  for (const o of [null, {}, { positionSource: 'iata', lat: 55.6, lon: 12.6 },
    Object.assign({}, wdRow, { approxPostnummer: null }),
    Object.assign({}, wdRow, { approxPostnummer: { code: '' } })]) {
    assert.strictEqual(A.hasPlacement(o), false, JSON.stringify(o));
  }
});

function fakeRoot(slotIdx) {
  const slots = slotIdx.map(i => { const s = ctx.document.createElement('span'); s.setAttribute('data-obs-approx-slot', i); return s; });
  return { slots, querySelectorAll(sel) { assert.strictEqual(sel, '[data-obs-approx-slot]'); return slots; } };
}
t('fillSlots: each slot gets its row\'s chip, built as DOM', () => {
  const rows = [{ positionSource: 'real' }, wdRow, Object.assign({}, wdRow, { approxNeighborCount: 1, approxPostnummer: { code: '5000', name: '<img src=x>' } })];
  const root = fakeRoot(['1', '2']);
  assert.strictEqual(A.fillSlots(root, rows, ctx.document), 2);
  const b1 = root.slots[0].children[0], b2 = root.slots[1].children[0];
  assert.strictEqual(b1.className, 'obs-approx-badge');
  assert.strictEqual(b1._text, '≈ 8000 Aarhus C');
  assert.strictEqual(b1.getAttribute('title'), 'Approximate position: estimated from 2 neighbours');
  assert.strictEqual(b2._text, '≈ 5000 <img src=x>');
  assert.strictEqual(b2.getAttribute('title'), 'Approximate position: estimated from 1 neighbour');
  assert.ok(!find(b2, n => n.tagName === 'IMG'), 'a hostile name stays text');
});
// #1167 review: on touch there is no hover title, so each wardriving chip
// also gets the explanation as visible text, the same note the Observers
// page spells out. Hidden where a pointer can hover (the title is there),
// aria-hidden because the chip's .sr-only text already says it.
t('estimateNote: "Estimated from N neighbours (no GPS)"', () => {
  assert.strictEqual(A.estimateNote(wdRow), 'Estimated from 2 neighbours (no GPS)');
  assert.strictEqual(A.estimateNote(single), 'Estimated from 1 neighbour (no GPS)');
});
t('fillSlots: each chip has the touch note after it, built as DOM', () => {
  const rows = [wdRow, Object.assign({}, wdRow, { approxNeighborCount: 1, approxPostnummer: { code: '5000', name: '<img src=x>' } })];
  const root = fakeRoot(['0', '1']);
  assert.strictEqual(A.fillSlots(root, rows, ctx.document), 2);
  const want = ['Estimated from 2 neighbours (no GPS)', 'Estimated from 1 neighbour (no GPS)'];
  root.slots.forEach((slot, i) => {
    assert.strictEqual(slot.children.length, 2, 'chip and note');
    const note = slot.children[1];
    assert.strictEqual(note.tagName, 'SPAN');
    assert.strictEqual(note.className, 'text-muted obs-approx-note obs-approx-touch-note');
    assert.strictEqual(note.getAttribute('aria-hidden'), 'true');
    assert.strictEqual(note._text, want[i]);
    assert.strictEqual(note.children.length, 0);
  });
});
t('style.css: the touch note shows only where a pointer cannot hover', () => {
  const css = fs.readFileSync(path.join(__dirname, 'public/style.css'), 'utf8');
  assert.ok(/(^|\n)\.obs-approx-touch-note\s*\{\s*display:\s*none;?\s*\}/.test(css), 'not hidden by default');
  const m = css.match(/@media \(hover: none\), \(pointer: coarse\)\s*\{\s*\.obs-approx-touch-note\s*\{([^}]*)\}/);
  assert.ok(m && /display:\s*block/.test(m[1]), 'not shown on touch');
  assert.ok(!/#[0-9a-f]{3,8}\b/i.test(m[1]), 'hard-coded colour');
});
t('fillSlots: a bad index or a row without a placement gets a dash', () => {
  const root = fakeRoot(['0', '9', 'x', '-1']);
  assert.strictEqual(A.fillSlots(root, [{ positionSource: 'iata' }], ctx.document), 0);
  for (const s of root.slots) assert.strictEqual(s.textContent, '—');
  assert.strictEqual(A.fillSlots(null, [wdRow], ctx.document), 0);
});

console.log('\n' + passed + ' passed, ' + failed + ' failed');
if (failed) process.exit(1);
