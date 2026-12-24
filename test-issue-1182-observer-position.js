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
const find = (node, pred) => all(node, pred)[0] || null;

// The repository URL comes from nav-drawer.js (window.SOURCE_REPO_URL), the
// one place it lives (#1182 review F4); read it from the real file.
const NAV_SRC = fs.readFileSync(path.join(__dirname, 'public/nav-drawer.js'), 'utf8');
const REPO = (NAV_SRC.match(/window\.SOURCE_REPO_URL = '([^']+)'/) || [])[1];
const ctx = { window: { SOURCE_REPO_URL: REPO }, document: fakeDoc(), Number, Math, String, WeakMap, encodeURIComponent, decodeURIComponent, URLSearchParams };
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

t('positionPass: counts are over the whole list, so the None count survives ?position=gps/approx (review F2)', () => {
  const list = [gps, approx, none, zero, gps];
  for (const f of [null, 'none', 'gps', 'approx']) {
    const r = P.positionPass(list, f);
    assert.deepStrictEqual(JSON.parse(JSON.stringify(r.counts)), { gps: 2, approx: 1, none: 2 }, 'counts under ' + f);
    assert.deepStrictEqual(r.rows.map(o => o.id), list.filter(o => !f || P.positionState(o) === f).map(o => o.id), 'rows under ' + f);
  }
  assert.strictEqual(P.positionPass(list, null).rows, list, 'no filter: the list itself, no copy');
  assert.deepStrictEqual(JSON.parse(JSON.stringify(P.positionPass(null, 'gps'))), { rows: [], counts: { gps: 0, approx: 0, none: 0 } });
});

t('positionCounts and positionState share one rule (switch off: approx counts as none)', () => {
  ctx.window.EstimatedPositions = { observersEnabled: () => false };
  try {
    assert.deepStrictEqual(JSON.parse(JSON.stringify(P.positionCounts([gps, approx, none]))), { gps: 1, approx: 0, none: 2 });
  } finally { delete ctx.window.EstimatedPositions; }
});

t('observers.js render() runs the shared positionPass, with no inline position loop (review F3)', () => {
  const src = fs.readFileSync(path.join(__dirname, 'public/observers.js'), 'utf8');
  const body = src.slice(src.indexOf('  function render() {'), src.indexOf('  function fillPositionCells('));
  assert.match(body, /P\.positionPass\(inRegion, positionFilter\)/);
  assert.match(body, /positionSummary = pass\.counts \? \{ none: pass\.counts\.none/);
  assert.ok(!/positionState\(/.test(body), 'render() must not classify on its own');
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

t('positionCell: GPS is "GPS" text (its icon is CSS), no button', () => {
  const cell = P.positionCell(gps, ctx.document);
  assert.strictEqual(cell.getAttribute('data-position'), 'gps');
  assert.strictEqual(cell.className, 'obs-position obs-position-is-gps');
  assert.strictEqual(cell.textContent, 'GPS');
  assert.ok(!find(cell, n => n.tagName === 'BUTTON'));
});

t('the cell is cheap to lay out: no <svg> per row, no flex; icons are CSS masks (review F1)', () => {
  for (const o of [gps, approx, none, zero]) {
    assert.ok(!find(P.positionCell(o, ctx.document), n => /^svg$/i.test(n.tagName)), 'an <svg> in the ' + o.id + ' cell');
  }
  const css = fs.readFileSync(path.join(__dirname, 'public/style.css'), 'utf8');
  const rules = css.slice(css.indexOf('.obs-position { '), css.indexOf('.obs-position-stat {'));
  assert.ok(rules.length > 0 && !/inline-flex|display:\s*flex/.test(rules), 'flex in the cell rules');
  assert.match(rules, /\.obs-position-is-gps::before, \.obs-position-none::before \{[^}]*mask: var\(--obs-icon-gps\)/);
  assert.match(rules, /\.obs-position-none::before \{[^}]*mask-image: var\(--obs-icon-none\)/);
  for (const v of ['--obs-icon-gps', '--obs-icon-none']) assert.match(css, new RegExp(v + ': url\\("data:image/svg\\+xml'));
});

t('positionCell with a host (the table cell): content straight into it, lean, no wrapper (review F1)', () => {
  for (const [o, state] of [[gps, 'gps'], [approx, 'approx'], [none, 'none'], [zero, 'none']]) {
    const td = ctx.document.createElement('td');
    const r = P.positionCell(o, ctx.document, td);
    assert.strictEqual(r, td, 'returns the host');
    assert.strictEqual(td.className, 'obs-position-lean', 'only the lean class: no .obs-position rules, no icon');
    assert.strictEqual(td.getAttribute('data-position'), state);
    assert.ok(!find(td, n => n.tagName === 'SPAN' && / obs-position /.test(' ' + n.className + ' ')), 'no wrapper');
  }
  const td = ctx.document.createElement('td');
  P.positionCell(gps, ctx.document, td);
  assert.strictEqual(td.textContent, 'GPS');
  const tn = ctx.document.createElement('td');
  P.positionCell(none, ctx.document, tn);
  const btn = find(tn, n => n.tagName === 'BUTTON');
  assert.ok(btn && btn.textContent === 'None' && btn.getAttribute('aria-label') === 'No position — how to set it', 'still a real help button');
  const css = fs.readFileSync(path.join(__dirname, 'public/style.css'), 'utf8');
  assert.match(css, /\.obs-position-lean \.obs-position-none::before \{ content: none; \}/, 'no icon box in the table');
});

t('observers.js fills the cells with the host form, before makeColumnsResizable measures them', () => {
  const src = fs.readFileSync(path.join(__dirname, 'public/observers.js'), 'utf8');
  assert.match(src, /P\.positionCell\(list\[i\], document, cells\[i\]\)/);
  const fill = src.indexOf('    fillPositionCells(obsTbl, filtered);');
  const measure = src.indexOf("    makeColumnsResizable('#obsTable', 'meshcore-obs-col-widths');");
  assert.ok(fill > 0 && measure > fill, 'fill before the measuring layout');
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
  assert.strictEqual(btn.textContent, 'None', 'colour is never the only signal (the warning icon is CSS)');
  assert.deepStrictEqual(Object.keys(btn.listeners), [], 'no listener per button: one delegated listener handles them');
});

t('the delegated handler: a click opens the help for its observer; the click and Enter/Space are stopped', () => {
  const cell = P.positionCell(none, ctx.document);
  const btn = find(cell, n => n.tagName === 'BUTTON');
  const ab = find(P.positionCell(approx, ctx.document), n => n.tagName === 'BUTTON');
  const inner = find(ab, n => n.className === 'sr-only');
  const opened = [];
  const orig = P._open;
  P._open = function (b, o) { opened.push([b, o]); };
  const ev = (type, target, key) => ({ type, target, key, stopped: 0, prevented: 0, stopPropagation() { this.stopped++; }, preventDefault() { this.prevented++; } });
  try {
    const c = ev('click', btn);
    P._onHelpEvent(c);
    assert.ok(c.stopped > 0 && c.prevented > 0, 'click stopped');
    assert.deepStrictEqual(opened.map(x => [x[0] === btn, x[1] === none]), [[true, true]], 'the help opened once, for this observer');
    const ci = ev('click', inner);
    P._onHelpEvent(ci);
    assert.ok(ci.stopped > 0, 'a click on the chip text inside the button');
    assert.ok(opened[1][0] === ab && opened[1][1] === approx, 'the ≈ button and its observer');
    for (const k of ['Enter', ' ']) {
      const kev = ev('keydown', btn, k);
      P._onHelpEvent(kev);
      assert.ok(kev.stopped > 0, JSON.stringify(k) + ' keydown stopPropagation (the row would navigate)');
    }
    const tab = ev('keydown', btn, 'Tab');
    P._onHelpEvent(tab);
    assert.strictEqual(tab.stopped, 0, 'Tab passes');
    const other = ev('click', cell);
    P._onHelpEvent(other);
    assert.strictEqual(other.stopped, 0, 'a click beside the button reaches the row');
    P._onHelpEvent(ev('click', null));
    assert.strictEqual(opened.length, 2, 'keys open nothing on their own');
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
  assert.strictEqual(guide.href, REPO + '/blob/HEAD/docs/user-guide/owner-guide.md#set-your-observers-position');
  assert.ok(guide.textContent.includes('Full guide'));
  assert.strictEqual(guide.getAttribute('rel'), 'noopener noreferrer');
});

t('the guide URL comes from the shared SOURCE_REPO_URL, the same constant as the drawer releases link (review F4)', () => {
  assert.ok(REPO && /^https:\/\/github\.com\//.test(REPO), 'nav-drawer.js defines window.SOURCE_REPO_URL');
  assert.match(NAV_SRC, /var RELEASES_URL = window\.SOURCE_REPO_URL \+ '\/releases';/);
  const approxSrc = fs.readFileSync(path.join(__dirname, 'public/observer-approx.js'), 'utf8');
  assert.ok(!approxSrc.includes('github.com/'), 'observer-approx.js hardcodes no repository URL');
  assert.strictEqual(P.guideUrl(), REPO + P.GUIDE_PATH);
  const saved = ctx.window.SOURCE_REPO_URL;
  try {
    ctx.window.SOURCE_REPO_URL = undefined;
    assert.strictEqual(P.guideUrl(), '');
    assert.ok(!all(helpText(none), n => n.tagName === 'A').some(a => /owner-guide/.test(a.href)), 'no broken link without it');
    ctx.window.SOURCE_REPO_URL = 'javascript:alert(1)//';
    assert.strictEqual(P.guideUrl(), '', 'only an https URL');
  } finally { ctx.window.SOURCE_REPO_URL = saved; }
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
  assert.strictEqual(P.GUIDE_PATH.split('#')[1], slug);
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
  // #1303 M2: the card is drawn by my-mesh-overview.js (O = MyMeshObservers).
  const home = fs.readFileSync(path.join(__dirname, 'public/my-mesh-overview.js'), 'utf8');
  assert.match(home, /O\.POSITION_ROW_LABEL/);
  assert.match(home, /var O = c\.deps\.observers/);
  // #1221: the card keeps plain "GPS" (no town), still through the shared helper.
  assert.match(home, /P\.positionCell\(o, doc, null, \{ gpsArea: false \}\)/, 'the card uses the shared helper');
});

t('detail page: one Position card from the shared helper, for every state', () => {
  const src = fs.readFileSync(path.join(__dirname, 'public/observer-detail.js'), 'utf8');
  assert.match(src, /function appendPositionCard\(el, obs\)/);
  assert.match(src, /P\.positionCell\(obs, document, null, \{ mapLink: true \}\)/);
  assert.ok(!/isApprox\(obs\)/.test(src), 'no longer only for an estimate');
});

// ── Performance (#1646) ──
// The verdict is relative, so the runner is not part of it: one pass over
// 5 000 observers against five passes over 1 000. A linear pass does the
// same work in both (the rank sort's log factor adds a little), a
// quadratic one five times as much. Both samples are the same length and
// run interleaved, so a runner k times slower scales both; the clock is
// this process's CPU time, so a preemption by another process (a loaded CI
// runner) is not counted; and a stall only adds time, so the best of
// GROWTH_ROUNDS is kept on each side. Where the CPU clock is coarse
// (Windows moves it in ~16 ms steps) the wall clock is used instead.
// Readings on a dev machine: about 1.0, 1.14 at most in 120 runs with the
// test's cores overloaded 3x; a quadratic pass (counts recomputed per row)
// 4.5. A fixed limit in ms (20 before #1646) failed on a slow runner while
// the pass was linear.
const GROWTH_LIMIT = 2;
const GROWTH_ROUNDS = 9;
const GROWTH_SMALL = 1000, GROWTH_FACTOR = 5;

function cpuMs() { const u = process.cpuUsage(); return (u.user + u.system) / 1000; }
function wallMs() { return Number(process.hrtime.bigint()) / 1e6; }
// The CPU clock's step: spin until it moves (at most 50 ms of wall time).
function cpuStepMs() {
  const a = cpuMs(), end = wallMs() + 50;
  let b = a;
  while (b === a && wallMs() < end) b = cpuMs();
  return b - a;
}
const GROWTH_CLOCK = (() => { const step = cpuStepMs(); return step > 0 && step < 0.5 ? { name: 'CPU', now: cpuMs } : { name: 'wall', now: wallMs }; })();

// growthVerdict(smallMs, bigMs, limit): pure. smallMs / bigMs are the
// samples of each side (ms); the best of each is kept.
function growthVerdict(smallMs, bigMs, limit) {
  if (!smallMs.length || !bigMs.length) throw new Error('no samples');
  const small = Math.min.apply(null, smallMs), big = Math.min.apply(null, bigMs);
  return { small, big, ratio: big / small, ok: big / small < limit };
}

// growthSamples(work, makeList, rounds): ms of work() on GROWTH_CLOCK over
// GROWTH_FACTOR lists of GROWTH_SMALL items, and over one list of
// GROWTH_FACTOR times as many, after one warm-up of each, interleaved.
function growthSamples(work, makeList, rounds) {
  const smalls = [];
  for (let k = 0; k < GROWTH_FACTOR; k++) smalls.push(makeList(GROWTH_SMALL));
  const big = makeList(GROWTH_SMALL * GROWTH_FACTOR);
  const now = GROWTH_CLOCK.now;
  const timeSmall = () => { const t0 = now(); for (const l of smalls) work(l); return now() - t0; };
  const timeBig = () => { const t0 = now(); work(big); return now() - t0; };
  timeSmall(); timeBig();
  const smallMs = [], bigMs = [];
  for (let k = 0; k < rounds; k++) { smallMs.push(timeSmall()); bigMs.push(timeBig()); }
  return { smallMs, bigMs };
}

// One object per observer, as the page has: a pass that looks rows up in
// the list cannot hit the first entry every time.
function observerList(n) {
  const list = [];
  for (let i = 0; i < n; i++) list.push(Object.assign({}, i % 3 === 0 ? gps : (i % 3 === 1 ? approx : none), { id: 'o' + i }));
  return list;
}

// The page pass as render() runs it, and the Position column's rank sort.
function pagePass(list) {
  const r = P.positionPass(list, 'none');
  list.slice().sort((a, b) => P.positionRank(a) - P.positionRank(b));
  assert.strictEqual(r.counts.none, r.rows.length);
  return r;
}

t('perf verdict: a runner 0.25x to 8x as fast gives the same verdict; quadratic growth fails; a stall does not count', () => {
  // Readings of a linear pass (ratio about 1.0) and of a quadratic one (5).
  const lin = { s: [7.6, 7.7, 8.1], b: [7.7, 7.8, 7.9] };
  for (const k of [0.25, 0.5, 2, 3, 4, 8]) {
    const scale = a => a.map(x => x * k);
    const v = growthVerdict(scale(lin.s), scale(lin.b), GROWTH_LIMIT);
    assert.ok(v.ok && Math.abs(v.ratio - 7.7 / 7.6) < 1e-9, 'linear on a runner x' + k + ': ' + v.ratio);
    assert.ok(!growthVerdict(scale(lin.s), scale(lin.b).map(x => x * GROWTH_FACTOR), GROWTH_LIMIT).ok, 'quadratic on a runner x' + k);
  }
  // A stall in some samples of either side leaves the best of each.
  // Stalls on the big side only: a mean reads 3.1 and a maximum 5.1.
  assert.ok(growthVerdict([7.6, 7.7, 7.9], [40, 7.7, 25], GROWTH_LIMIT).ok);
  assert.throws(() => growthVerdict([], [1], GROWTH_LIMIT), /no samples/);
});

t('perf meter: O(n^2) work reads about ' + GROWTH_FACTOR + 'x as long on the big list, past the limit', () => {
  // A plain nested loop, not app code: if the meter stopped comparing one
  // list of 5 000 with five of 1 000 (say both sides got the same list),
  // this fails.
  const quad = list => { let s = 0; for (let i = 0; i < list.length; i++) for (let j = 0; j < list.length; j++) s += (list[i].id < list[j].id) ? 1 : 0; return s; };
  const s = growthSamples(quad, observerList, 3);
  const v = growthVerdict(s.smallMs, s.bigMs, GROWTH_LIMIT);
  console.log('    (O(n^2) control: ' + GROWTH_FACTOR + ' x ' + GROWTH_SMALL + ' in ' + v.small.toFixed(2) + ' ms, 1 x ' + GROWTH_FACTOR * GROWTH_SMALL + ' in ' + v.big.toFixed(2) + ' ms, ratio ' + v.ratio.toFixed(2) + ')');
  assert.ok(!v.ok, 'ratio ' + v.ratio.toFixed(2) + ' < ' + GROWTH_LIMIT);
});

t('perf: the page pass (positionPass, as render() runs it) + rank sort grows linearly: 5 000 observers in < ' + GROWTH_LIMIT + 'x the time of 5 x 1 000 (best of ' + GROWTH_ROUNDS + ')', () => {
  const s = growthSamples(pagePass, observerList, GROWTH_ROUNDS);
  const v = growthVerdict(s.smallMs, s.bigMs, GROWTH_LIMIT);
  console.log('    (5 x 1 000 observers in ' + v.small.toFixed(2) + ' ms, 1 x 5 000 in ' + v.big.toFixed(2) + ' ms ' + GROWTH_CLOCK.name + ', ratio ' + v.ratio.toFixed(3) + ')');
  assert.ok(v.ok, 'ratio ' + v.ratio.toFixed(3) + ' >= ' + GROWTH_LIMIT + ' (best ' + v.big.toFixed(2) + ' ms / best ' + v.small.toFixed(2) + ' ms)');
});

console.log('\n' + passed + ' passed, ' + failed + ' failed');
if (failed) process.exit(1);
