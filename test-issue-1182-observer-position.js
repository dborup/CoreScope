/**
 * #1182 M2 — the observer Position state (GPS / ≈ postnummer / None), its
 * sort rank, the #/observers?position= deep link and the "how to set your
 * position" help, from the real public/observer-approx.js loaded in a vm
 * sandbox with a tiny fake DOM.
 *
 * The fake DOM throws on innerHTML / outerHTML / insertAdjacentHTML, so a
 * builder that parses HTML fails here: the help and the cell must be built
 * with createElement + textContent (a hostile observer or postnummer name
 * stays text).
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
      tagName: tag.toUpperCase(), children: [], attrs: {}, className: '', _text: '', href: '', type: '',
      listeners: {},
      setAttribute(k, v) { this.attrs[k] = String(v); },
      getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; },
      appendChild(c) { this.children.push(c); return c; },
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
const find = (node, pred) => all(node, pred)[0] || null;

const ctx = { window: {}, document: fakeDoc(), Number, Math, String, encodeURIComponent, decodeURIComponent, URLSearchParams };
vm.createContext(ctx);
vm.runInContext(fs.readFileSync(path.join(__dirname, 'public/observer-approx.js'), 'utf8'), ctx);
const P = ctx.window.ObserverPosition;

const HOSTILE = '<img src=x onerror=alert(1)>';
const gps = { id: 'g', name: 'GPS obs', hasPosition: true, lat: 55.6761, lon: 12.5683 };
const approx = {
  id: 'a', name: 'Approx ' + HOSTILE, hasPosition: false, lat: null, lon: null,
  positionSource: 'postnummer', approxPostnummer: { code: '8000', name: 'Aarhus C ' + HOSTILE },
  approxNeighborCount: 3, approxLat: 56.15, approxLon: 10.2,
};
const none = { id: 'n', name: 'None ' + HOSTILE, hasPosition: false, lat: null, lon: null };
// The firmware default for `set lat`/`set lon` is 0: the list sends 0,0 and
// the server says hasPosition false. A client reading lat != null is wrong.
const zero = { id: 'z', name: 'Zero', hasPosition: false, lat: 0, lon: 0 };

console.log('\n=== #1182 M2 observer Position ===');

t('the module exposes ObserverPosition, and ObserverApprox is the same object', () => {
  assert.ok(P, 'window.ObserverPosition');
  assert.strictEqual(ctx.window.ObserverApprox, P);
});

t('positionState: gps, approx, none', () => {
  assert.strictEqual(P.positionState(gps), 'gps');
  assert.strictEqual(P.positionState(approx), 'approx');
  assert.strictEqual(P.positionState(none), 'none');
});

t('positionState: a 0,0 row with hasPosition false is none (not lat != null)', () => {
  assert.strictEqual(P.positionState(zero), 'none');
  assert.strictEqual(P.positionState({ id: 'r', lat: 55.6, lon: 12.5 }), 'none', 'no hasPosition key: none');
});

t('positionState: GPS wins over an approx placement', () => {
  assert.strictEqual(P.positionState(Object.assign({}, approx, { hasPosition: true })), 'gps');
});

t('positionState: a placement with no postnummer code is none', () => {
  assert.strictEqual(P.positionState(Object.assign({}, approx, { approxPostnummer: { name: 'x' } })), 'none');
  assert.strictEqual(P.positionState(Object.assign({}, approx, { approxPostnummer: null })), 'none');
});

t('positionState: only hasPosition === true counts (cast at the boundary)', () => {
  for (const v of ['true', 1, 'yes', {}, null, undefined]) {
    assert.strictEqual(P.positionState({ hasPosition: v }), 'none', JSON.stringify(v));
  }
  assert.strictEqual(P.positionState(null), 'none');
  assert.strictEqual(P.positionState(undefined), 'none');
});

t('positionState: the estimated-positions switch off turns approx into none', () => {
  ctx.window.EstimatedPositions = { observersEnabled: () => false };
  try {
    assert.strictEqual(P.positionState(approx), 'none');
    assert.strictEqual(P.positionState(gps), 'gps');
  } finally { delete ctx.window.EstimatedPositions; }
});

t('positionRank: gps 2, approx 1, none 0; ascending sort puts none first', () => {
  assert.strictEqual(P.positionRank(gps), 2);
  assert.strictEqual(P.positionRank(approx), 1);
  assert.strictEqual(P.positionRank(none), 0);
  const sorted = [gps, none, approx, zero].slice().sort((a, b) => P.positionRank(a) - P.positionRank(b));
  assert.deepStrictEqual(sorted.map(o => o.id), ['n', 'z', 'a', 'g']);
});

t('positionCounts: one pass over the list', () => {
  const c = P.positionCounts([gps, approx, none, zero, null]);
  assert.deepStrictEqual(JSON.parse(JSON.stringify(c)), { gps: 1, approx: 1, none: 3 });
});

t('parsePositionFilter: none, gps, approx from the hash; garbage is null', () => {
  assert.strictEqual(P.parsePositionFilter('#/observers?position=none'), 'none');
  assert.strictEqual(P.parsePositionFilter('#/observers?region=CPH&position=gps'), 'gps');
  assert.strictEqual(P.parsePositionFilter('#/observers?position=approx&region=CPH'), 'approx');
  assert.strictEqual(P.parsePositionFilter('#/observers?position=None'), 'none', 'case-insensitive');
  for (const h of ['#/observers', '#/observers?position=', '#/observers?position=nowhere',
    '#/observers?position=__proto__', '#/observers?position=none%3Cscript', '', null, undefined]) {
    assert.strictEqual(P.parsePositionFilter(h), null, String(h));
  }
});

t('withPositionFilter: sets, replaces and clears the param, keeping the others', () => {
  assert.strictEqual(P.withPositionFilter('#/observers', 'none'), '#/observers?position=none');
  assert.strictEqual(P.withPositionFilter('#/observers?region=CPH', 'none'), '#/observers?region=CPH&position=none');
  assert.strictEqual(P.withPositionFilter('#/observers?position=gps&region=CPH', 'none'), '#/observers?position=none&region=CPH');
  assert.strictEqual(P.withPositionFilter('#/observers?position=gps&region=CPH', null), '#/observers?region=CPH');
  assert.strictEqual(P.withPositionFilter('#/observers?position=gps', null), '#/observers');
  assert.strictEqual(P.withPositionFilter('#/observers', 'bogus'), '#/observers', 'unknown values are not written');
});

t('matchesPosition: no filter matches everything; a filter matches its state only', () => {
  for (const o of [gps, approx, none, zero]) assert.strictEqual(P.matchesPosition(o, null), true);
  assert.deepStrictEqual([gps, approx, none, zero].filter(o => P.matchesPosition(o, 'none')).map(o => o.id), ['n', 'z']);
  assert.deepStrictEqual([gps, approx, none, zero].filter(o => P.matchesPosition(o, 'gps')).map(o => o.id), ['g']);
  assert.deepStrictEqual([gps, approx, none, zero].filter(o => P.matchesPosition(o, 'approx')).map(o => o.id), ['a']);
});

t('positionCell: GPS is an icon + "GPS" text, no button', () => {
  const cell = P.positionCell(gps, ctx.document);
  assert.strictEqual(cell.getAttribute('data-position'), 'gps');
  assert.ok(cell.textContent.includes('GPS'));
  assert.ok(!find(cell, n => n.tagName === 'BUTTON'));
});

t('positionCell: approx is the ≈ badge as a help button', () => {
  const cell = P.positionCell(approx, ctx.document);
  assert.strictEqual(cell.getAttribute('data-position'), 'approx');
  const badge = find(cell, n => n.className === 'obs-approx-badge');
  assert.ok(badge, 'the ≈ chip');
  assert.ok(badge.textContent.startsWith('≈ 8000 Aarhus C'));
  const btn = find(cell, n => n.tagName === 'BUTTON');
  assert.ok(btn && btn.type === 'button', 'a real <button type=button>');
  assert.ok(!find(cell, n => n.tagName === 'IMG'), 'a hostile name stays text');
});

t('positionCell: None is a real button with a warning icon, text and accessible name', () => {
  const cell = P.positionCell(none, ctx.document);
  assert.strictEqual(cell.getAttribute('data-position'), 'none');
  const btn = find(cell, n => n.tagName === 'BUTTON');
  assert.ok(btn, 'a <button>');
  assert.strictEqual(btn.type, 'button');
  assert.ok((' ' + btn.className + ' ').includes(' obs-position-none '));
  assert.strictEqual(btn.getAttribute('aria-label'), 'No position — how to set it');
  assert.ok(btn.textContent.includes('None'), 'colour is never the only signal');
  assert.ok(find(btn, n => n.tagName === 'svg' || n.tagName === 'SVG'), 'the warning icon');
  assert.ok(btn.listeners.click && btn.listeners.click.length, 'click opens the help');
  assert.ok(btn.listeners.keydown && btn.listeners.keydown.length, 'Enter/Space must not reach the row');
});

t('the None click and keydown are stopped from reaching the row', () => {
  const btn = find(P.positionCell(none, ctx.document), n => n.tagName === 'BUTTON');
  let opened = 0;
  const orig = P._open;
  P._open = function () { opened++; };
  try {
    const ev = { stopped: 0, prevented: 0, stopPropagation() { this.stopped++; }, preventDefault() { this.prevented++; } };
    btn.listeners.click.forEach(fn => fn(ev));
    assert.ok(ev.stopped > 0, 'click stopPropagation');
    assert.strictEqual(opened, 1, 'the help opened once');
    const kev = { key: 'Enter', stopped: 0, stopPropagation() { this.stopped++; }, preventDefault() {} };
    btn.listeners.keydown.forEach(fn => fn(kev));
    assert.ok(kev.stopped > 0, 'Enter keydown stopPropagation (the row would navigate)');
    const sev = { key: ' ', stopped: 0, stopPropagation() { this.stopped++; }, preventDefault() {} };
    btn.listeners.keydown.forEach(fn => fn(sev));
    assert.ok(sev.stopped > 0, 'Space keydown stopPropagation');
  } finally { P._open = orig; }
});

function helpText(o) { return P.helpContent(o, ctx.document); }

t('helpContent: the verified steps, as DOM text', () => {
  const h = helpText(none);
  const txt = h.textContent;
  for (const s of ['set lat', 'set lon', 'decimal degrees', 'config.meshcore.io', 'advert', '12 h',
    'get advert.loc', 'set advert.loc prefs', 'sharing your location in adverts', 'IATA', 'region, not a position']) {
    assert.ok(txt.includes(s), 'help mentions ' + JSON.stringify(s));
  }
  assert.ok(txt.includes('not on the map'), 'why it matters');
});

t('helpContent: the full guide link points at the owner-guide section', () => {
  const h = helpText(none);
  const links = all(h, n => n.tagName === 'A');
  const guide = links.find(a => /owner-guide\.md#set-your-observers-position$/.test(a.href));
  assert.ok(guide, 'Full guide link: ' + links.map(a => a.href).join(', '));
  assert.ok(guide.textContent.includes('Full guide'));
  assert.strictEqual(guide.getAttribute('rel'), 'noopener noreferrer');
});

t('helpContent: an operator observerGuideUrl adds "Set up an observer"; javascript: is refused', () => {
  const ok = P.helpContent(none, ctx.document, { observerGuideUrl: 'https://example.org/observer' });
  assert.ok(all(ok, n => n.tagName === 'A').some(a => a.href === 'https://example.org/observer' && a.textContent === 'Set up an observer'));
  const bad = P.helpContent(none, ctx.document, { observerGuideUrl: 'javascript:alert(1)' });
  assert.ok(!all(bad, n => n.tagName === 'A').some(a => /javascript/i.test(a.href)));
});

t('helpContent: the approx row adds the estimate line; none does not', () => {
  assert.ok(helpText(approx).textContent.includes('This is an estimate from 3 neighbours; set a real position to replace it.'));
  assert.ok(!helpText(none).textContent.includes('This is an estimate'));
});

t('helpContent: hostile observer and postnummer names stay text', () => {
  for (const o of [none, approx]) {
    const h = helpText(o);
    assert.ok(h.textContent.includes(HOSTILE), 'the name is shown as text');
    assert.ok(!find(h, n => n.tagName === 'IMG'), 'no element parsed from a name');
  }
});

t('the None colour is a theme variable mapped in the customizer, no hardcoded colour', () => {
  const css = fs.readFileSync(path.join(__dirname, 'public/style.css'), 'utf8');
  assert.match(css, /--obs-position-none:\s*var\(--warning\);/);
  const rule = css.match(/\.obs-position-none\s*\{([^}]*)\}/);
  assert.ok(rule, '.obs-position-none rule');
  assert.match(rule[1], /color:\s*var\(--obs-position-none\)/);
  assert.ok(!/#[0-9a-f]{3,8}\b|rgba?\(/i.test(rule[1]), 'no hardcoded colour: ' + rule[1]);
  const cz = fs.readFileSync(path.join(__dirname, 'public/customize-v2.js'), 'utf8');
  assert.match(cz, /obsPositionNone: '--obs-position-none'/);
  assert.match(cz, /obsPositionNone: 'Observer No Position'/);
  assert.match(cz, /var ADVANCED_KEYS = \[[^\]]*'obsPositionNone'/);
});

t('the owner guide has the section the help links to, with the same verified steps', () => {
  const md = fs.readFileSync(path.join(__dirname, 'docs/user-guide/owner-guide.md'), 'utf8');
  const heading = md.split('\n').find(l => /^## Set your observer/.test(l));
  assert.ok(heading, 'the guide section');
  // GitHub's anchor: lower case, punctuation dropped, spaces to hyphens.
  const slug = heading.replace(/^##\s+/, '').toLowerCase().replace(/[^a-z0-9 -]/g, '').replace(/ /g, '-');
  assert.strictEqual(P.GUIDE_URL.split('#')[1], slug);
  const sec = md.slice(md.indexOf(heading), md.indexOf('\n## ', md.indexOf(heading) + 3));
  for (const s of ['set lat 55.6761', 'set lon 12.5683', 'config.meshcore.io', '`advert`', '12 hours',
    'get advert.loc', 'set advert.loc prefs', 'off by default', 'IATA', 'region, not a position', '0, 0',
    '#/observers?position=none', 'a292187']) {
    assert.ok(sec.includes(s), 'guide mentions ' + JSON.stringify(s));
  }
});

t('My Mesh: the Position row label and tip are module constants', () => {
  const c2 = { window: {} };
  vm.createContext(c2);
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'public/my-mesh-observers.js'), 'utf8'), c2);
  const M = c2.window.MyMeshObservers;
  assert.strictEqual(M.POSITION_ROW_LABEL, 'Position');
  assert.ok(/GPS/.test(M.POSITION_TIP) && /None/.test(M.POSITION_TIP) && /≈/.test(M.POSITION_TIP));
  const home = fs.readFileSync(path.join(__dirname, 'public/home.js'), 'utf8');
  assert.match(home, /MyMeshObservers\.POSITION_ROW_LABEL/);
  assert.match(home, /P\.positionCell\(observer, document\)/, 'the card uses the shared helper');
});

t('detail page: one Position card from the shared helper, for every state', () => {
  const src = fs.readFileSync(path.join(__dirname, 'public/observer-detail.js'), 'utf8');
  assert.match(src, /function appendPositionCard\(el, obs\)/);
  assert.match(src, /P\.positionCell\(obs, document\)/);
  assert.ok(!/isApprox\(obs\)/.test(src), 'no longer only for an estimate');
});

t('perf: classifying and filtering 5 000 observers takes < 20 ms', () => {
  const list = [];
  for (let i = 0; i < 5000; i++) list.push(i % 3 === 0 ? gps : (i % 3 === 1 ? approx : none));
  // Warm the JIT once, then time.
  list.filter(o => P.matchesPosition(o, 'none'));
  const t0 = process.hrtime.bigint();
  const counts = P.positionCounts(list);
  const kept = list.filter(o => P.matchesPosition(o, 'none'));
  list.slice().sort((a, b) => P.positionRank(a) - P.positionRank(b));
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  console.log('    (5 000 observers: counts + filter + sort in ' + ms.toFixed(2) + ' ms)');
  assert.strictEqual(counts.none, kept.length);
  assert.ok(ms < 20, ms + ' ms');
});

console.log('\n' + passed + ' passed, ' + failed + ' failed');
if (failed) process.exit(1);
