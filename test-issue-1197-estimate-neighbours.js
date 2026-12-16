/**
 * #1197 M4 — the neighbours behind an estimated observer position, in the
 * ≈ help (its top 3 and a link to the full list) and on My Mesh ("Placed
 * from A, B, C and N more"), from the real public/observer-approx.js (and
 * observer-approx-overlay.js, which now shares its request and lookup)
 * loaded in a vm sandbox with a tiny fake DOM, plus static pins on home.js,
 * home.css and style.css for the wiring.
 *
 * The fake DOM throws on innerHTML / outerHTML / insertAdjacentHTML, so the
 * help's neighbour section must be built with createElement + textContent:
 * a hostile neighbour name stays text.
 *
 * The data is GET /api/observers/approx-neighbors?ids=…&limit=3 (#1197 M1):
 * strongest first, neighborCount over the full list. An observer whose list
 * is withheld (a neighbour hidden since the last rebuild) is absent from
 * the answer; the help then keeps its count line only and My Mesh leaves
 * the row out.
 *
 * Run: node test-issue-1197-estimate-neighbours.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

let passed = 0, failed = 0;
const queue = [];
function t(name, fn) { queue.push([name, fn]); }

function fakeDoc() {
  function el(tag) {
    const node = {
      tagName: tag.toUpperCase(), children: [], attrs: {}, className: '', _text: '', href: '', type: '', id: '', hidden: false,
      listeners: {},
      setAttribute(k, v) { this.attrs[k] = String(v); },
      getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; },
      removeAttribute(k) { delete this.attrs[k]; },
      appendChild(c) { c.parentNode = this; this.children.push(c); return c; },
      removeChild(c) { this.children = this.children.filter(x => x !== c); c.parentNode = null; return c; },
      addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); },
      focus() {},
      close() { this.open = false; (this.listeners.close || []).forEach(fn => fn({})); },
      showModal() { this.open = true; },
      get textContent() { return this._text + this.children.map(c => c.textContent).join(''); },
      set textContent(v) { this._text = String(v); this.children = []; },
      insertAdjacentHTML() { throw new Error('insertAdjacentHTML used'); },
    };
    for (const k of ['innerHTML', 'outerHTML']) {
      Object.defineProperty(node, k, { get() { throw new Error(k + ' read'); }, set() { throw new Error(k + ' set'); } });
    }
    return node;
  }
  const body = el('body');
  return { createElement: el, createTextNode: s => ({ tagName: '#text', children: [], textContent: String(s) }), body, addEventListener() {} };
}

function all(node, pred, out) {
  out = out || [];
  if (pred(node)) out.push(node);
  for (const c of node.children || []) all(c, pred, out);
  return out;
}
const byTestId = (node, id) => all(node, n => n.getAttribute && n.getAttribute('data-testid') === id);

const calls = [];
let reply = null; // (path) -> Promise
const ctx = {
  window: { addEventListener() {}, removeEventListener() {} },
  document: fakeDoc(), Number, Math, String, WeakMap, WeakSet, Map, Set, Promise, Date, Array, Object, JSON,
  encodeURIComponent, decodeURIComponent, URLSearchParams,
};
ctx.window.api = (p, opts) => { calls.push({ path: p, opts }); return reply(p); };
vm.createContext(ctx);
vm.runInContext(fs.readFileSync(path.join(__dirname, 'public/observer-approx.js'), 'utf8'), ctx);
vm.runInContext(fs.readFileSync(path.join(__dirname, 'public/observer-approx-overlay.js'), 'utf8'), ctx);
vm.runInContext(fs.readFileSync(path.join(__dirname, 'public/my-mesh-observers.js'), 'utf8'), ctx);
const P = ctx.window.ObserverPosition;
const O = ctx.window.ObserverApproxOverlay;
const MMO = ctx.window.MyMeshObservers;
const doc = ctx.document;

const HOSTILE = '<img src=x onerror=alert(1)>';
const ID = '1197C10000000000000000000000000000000000000000000000000000000001';
const ID2 = '1197e10000000000000000000000000000000000000000000000000000000001';
const PK = n => '1197b' + String(n).padStart(59, '0');
function nb(i, name, count) { return { pubkey: PK(i), name, count, weightPct: 10, distanceKm: 1, lat: 56.1, lon: 10.2 }; }
// A limit=3 answer: three neighbours, neighborCount over the full list.
function set(id, count, names) {
  return { id, spreadKm: 1.2, neighborCount: count, neighbors: names.map((n, i) => nb(i + 1, n, 40 - i)) };
}
function approxObs(extra) {
  return Object.assign({
    id: ID, name: 'Approx', hasPosition: false,
    positionSource: 'postnummer', approxPostnummer: { code: '8000', name: 'Aarhus C' },
    approxNeighborCount: 5, approxLat: 56.15, approxLon: 10.2,
  }, extra || {});
}
const none = { id: 'n', name: 'None', hasPosition: false };
const gps = { id: 'g', name: 'GPS', hasPosition: true };
const tick = () => new Promise(r => setImmediate(r));
function answer(sets) { reply = () => Promise.resolve({ observers: sets }); }
function reset() { calls.length = 0; P._neighbourCache.clear(); }

console.log('\n=== #1197 M4 estimate neighbours: help top 3 and My Mesh ===');

t('the module exposes the M4 helpers', () => {
  for (const k of ['approxNeighborsPath', 'findNeighbourSet', 'neighbourName', 'topNeighbours', 'placedFromText', 'neighbourCache', 'neighbourSets', 'helpNeighbours']) {
    assert.strictEqual(typeof P[k], 'function', k);
  }
  assert.strictEqual(P.HELP_NEIGHBOURS, 3);
  assert.strictEqual(P.NEIGHBOUR_TTL_MS, 60000);
  assert.strictEqual(P.NEIGHBOUR_CACHE_MAX, 50);
});

t('approxNeighborsPath: ids encoded and comma-joined, the limit', () => {
  assert.strictEqual(P.approxNeighborsPath([ID], 3), '/observers/approx-neighbors?ids=' + ID + '&limit=3');
  assert.strictEqual(P.approxNeighborsPath(['a b', 'c,d'], 3), '/observers/approx-neighbors?ids=a%20b,c%2Cd&limit=3');
});

t('the map overlay shares the request path and the lookup (one implementation)', () => {
  assert.strictEqual(O.requestPath('a b'), '/observers/approx-neighbors?ids=a%20b&limit=20');
  const s = set(ID, 3, ['A']);
  assert.strictEqual(O.findSet({ observers: [s] }, ID.toLowerCase()), s);
  const src = fs.readFileSync(path.join(__dirname, 'public/observer-approx-overlay.js'), 'utf8');
  assert.ok(!/'\/observers\/approx-neighbors\?ids='/.test(src), 'the overlay builds no path of its own');
});

t('findNeighbourSet: case-insensitive; null when absent (withheld) or malformed', () => {
  const s = set(ID, 3, ['A']);
  assert.strictEqual(P.findNeighbourSet({ observers: [s] }, ID.toLowerCase()), s);
  assert.strictEqual(P.findNeighbourSet({ observers: [] }, ID), null);
  assert.strictEqual(P.findNeighbourSet(null, ID), null);
  assert.strictEqual(P.findNeighbourSet({ observers: 'x' }, ID), null);
});

t('topNeighbours: the strongest 3 in order, the rest counted from neighborCount', () => {
  const top = P.topNeighbours(set(ID, 7, ['Strong', 'Middle', 'Weak']), 3);
  assert.deepStrictEqual(Array.from(top.names), ['Strong', 'Middle', 'Weak']);
  assert.strictEqual(top.more, 4);
  assert.strictEqual(top.total, 7);
  const two = P.topNeighbours(set(ID, 2, ['A', 'B']), 3);
  assert.deepStrictEqual([Array.from(two.names), two.more, two.total], [['A', 'B'], 0, 2]);
  // More neighbours than the limit in the answer (the detail's full list).
  const full = P.topNeighbours({ neighborCount: 5, neighbors: ['A', 'B', 'C', 'D', 'E'].map((n, i) => nb(i, n, 9)) }, 3);
  assert.deepStrictEqual([Array.from(full.names), full.more, full.total], [['A', 'B', 'C'], 2, 5]);
});

t('neighbourName: its own name, else the first 8 characters of its key', () => {
  assert.strictEqual(P.neighbourName({ name: HOSTILE, pubkey: PK(1) }), HOSTILE);
  assert.strictEqual(P.neighbourName({ name: '', pubkey: PK(1) }), PK(1).slice(0, 8) + '…');
});

t('placedFromText: "A, B, C and N more"; empty for a withheld or empty set', () => {
  assert.strictEqual(P.placedFromText(set(ID, 5, ['A', 'B', 'C'])), 'A, B, C and 2 more');
  assert.strictEqual(P.placedFromText(set(ID, 3, ['A', 'B', 'C'])), 'A, B, C');
  assert.strictEqual(P.placedFromText(set(ID, 1, [HOSTILE])), HOSTILE);
  assert.strictEqual(P.placedFromText(null), '');
  assert.strictEqual(P.placedFromText({ neighborCount: 3, neighbors: [] }), '');
});

// ---- the cache: per id, 60 s, at most 50 entries ----
function fakeCache(over) {
  const log = [];
  let now = 1000;
  let fail = false;
  const c = P.neighbourCache(Object.assign({
    fetch: p => { log.push(p); if (fail) return Promise.reject(new Error('API 500')); const ids = decodeURIComponent(p.split('ids=')[1].split('&')[0]).split(','); return Promise.resolve({ observers: ids.filter(i => !i.startsWith('w')).map(i => set(i, 4, ['N' + i])) }); },
    now: () => now,
  }, over || {}));
  return { c, log, advance: ms => { now += ms; }, fail: v => { fail = v; } };
}

t('cache: one request for the missing ids (lowercased, deduplicated), limit 3', async () => {
  const f = fakeCache();
  const m = await f.c.get(['AB', 'ab', 'cd', '', null]);
  assert.deepStrictEqual(f.log, ['/observers/approx-neighbors?ids=ab,cd&limit=3']);
  assert.strictEqual(m.get('ab').id, 'ab');
  assert.strictEqual(m.get('cd').id, 'cd');
});

t('cache: a second ask within 60 s makes no request; only the missing id is fetched', async () => {
  const f = fakeCache();
  await f.c.get(['ab']);
  f.advance(59999);
  const m = await f.c.get(['AB', 'cd']);
  assert.deepStrictEqual(f.log, ['/observers/approx-neighbors?ids=ab&limit=3', '/observers/approx-neighbors?ids=cd&limit=3']);
  assert.ok(m.get('ab') && m.get('cd'));
  assert.ok(f.c.peek('Ab'), 'peek sees a fresh entry');
});

t('cache: an entry expires after 60 s and is fetched again', async () => {
  const f = fakeCache();
  await f.c.get(['ab']);
  f.advance(60000);
  assert.strictEqual(f.c.peek('ab'), null, 'expired');
  await f.c.get(['ab']);
  assert.strictEqual(f.log.length, 2);
});

t('cache: a withheld list (absent from the answer) is kept as null, not asked again', async () => {
  const f = fakeCache();
  const m = await f.c.get(['wx']);
  assert.strictEqual(m.get('wx'), null);
  assert.strictEqual(f.c.peek('wx').set, null);
  await f.c.get(['wx']);
  assert.strictEqual(f.log.length, 1);
});

t('cache: a failed request rejects and stores nothing; the next ask retries', async () => {
  const f = fakeCache();
  f.fail(true);
  await assert.rejects(f.c.get(['ab']));
  assert.strictEqual(f.c.size(), 0);
  f.fail(false);
  await f.c.get(['ab']);
  assert.strictEqual(f.log.length, 2);
});

t('cache: a malformed answer is an error, not a withheld list', async () => {
  const c = P.neighbourCache({ fetch: () => Promise.resolve({ nope: 1 }), now: () => 0 });
  await assert.rejects(c.get(['ab']));
  assert.strictEqual(c.size(), 0);
});

t('cache: at most 50 entries, the oldest evicted first', async () => {
  const f = fakeCache();
  for (let i = 0; i < 60; i++) await f.c.get(['id' + i]);
  assert.strictEqual(f.c.size(), 50);
  assert.strictEqual(f.c.peek('id0'), null, 'the oldest went');
  assert.strictEqual(f.c.peek('id9'), null);
  assert.ok(f.c.peek('id10') && f.c.peek('id59'));
});

t('cache: one request carries at most 50 ids', async () => {
  const f = fakeCache();
  const ids = Array.from({ length: 70 }, (_, i) => 'k' + i);
  const m = await f.c.get(ids);
  assert.strictEqual(f.log.length, 1);
  assert.strictEqual(f.log[0].split('ids=')[1].split('&')[0].split(',').length, 50);
  assert.strictEqual(m.size, 50);
});

// ---- the help's section ----
function section(o) { return byTestId(P.helpContent(o, doc), 'obs-help-neighbours')[0] || null; }

t('help: a ≈ observer\'s help asks once, ids=<id>&limit=3, and shows a loading state', async () => {
  reset();
  answer([set(ID, 5, ['Strong ' + HOSTILE, 'Middle', 'Weak'])]);
  const sec = section(approxObs());
  assert.ok(sec, 'a neighbour section');
  assert.strictEqual(sec.getAttribute('data-state'), 'loading');
  assert.strictEqual(sec.getAttribute('aria-busy'), 'true');
  assert.ok(/Loading the neighbours/.test(sec.textContent), sec.textContent);
  assert.strictEqual(calls.length, 1);
  assert.strictEqual(calls[0].path, '/observers/approx-neighbors?ids=' + ID.toLowerCase() + '&limit=3');
  assert.strictEqual(calls[0].opts.retry503, false, 'a help waits on no warm-up retry loop');
  await tick();
  assert.strictEqual(sec.getAttribute('data-state'), 'ready');
  assert.strictEqual(sec.getAttribute('aria-busy'), 'false');
});

t('help: the top 3 as text, and "All N neighbours →" to the detail list', async () => {
  reset();
  answer([set(ID, 5, ['Strong ' + HOSTILE, 'Middle', 'Weak'])]);
  const sec = section(approxObs());
  await tick();
  const names = byTestId(sec, 'obs-help-neighbour-names')[0];
  assert.strictEqual(names.textContent, 'Strongest neighbours: Strong ' + HOSTILE + ', Middle, Weak');
  assert.strictEqual(all(sec, n => n.tagName === 'IMG').length, 0, 'markup in a name stays text');
  const a = all(sec, n => n.tagName === 'A')[0];
  assert.strictEqual(a.getAttribute('href'), '#/observers/' + encodeURIComponent(ID) + '?section=obs-placement');
  assert.strictEqual(a.textContent, 'All 5 neighbours →');
});

t('help: one neighbour reads in the singular', async () => {
  reset();
  answer([set(ID, 1, ['Only'])]);
  const sec = section(approxObs({ approxNeighborCount: 1 }));
  await tick();
  assert.strictEqual(byTestId(sec, 'obs-help-neighbour-names')[0].textContent, 'Strongest neighbour: Only');
  assert.strictEqual(all(sec, n => n.tagName === 'A')[0].textContent, 'All 1 neighbour →');
});

t('help: the section sits right after the estimate line', async () => {
  reset();
  answer([set(ID, 3, ['A', 'B', 'C'])]);
  const body = P.helpContent(approxObs(), doc);
  const i = body.children.findIndex(c => c.getAttribute('data-testid') === 'obs-help-neighbours');
  assert.ok(i > 0, 'present');
  assert.strictEqual(body.children[i - 1].className, 'obs-pos-help-estimate');
  await tick();
});

t('help: a failed request shows the error state; nothing is cached, the next open retries', async () => {
  reset();
  reply = () => Promise.reject(new Error('API 500'));
  const sec = section(approxObs());
  await tick();
  assert.strictEqual(sec.getAttribute('data-state'), 'error');
  assert.strictEqual(sec.getAttribute('aria-busy'), 'false');
  assert.strictEqual(sec.textContent, 'Couldn’t load the neighbours.');
  answer([set(ID, 3, ['A', 'B', 'C'])]);
  const again = section(approxObs());
  await tick();
  assert.strictEqual(calls.length, 2, 'retried');
  assert.strictEqual(again.getAttribute('data-state'), 'ready');
});

t('help: a withheld list hides the section and keeps the count line; not asked again within 60 s', async () => {
  reset();
  answer([]);
  const body = P.helpContent(approxObs(), doc);
  const sec = byTestId(body, 'obs-help-neighbours')[0];
  await tick();
  assert.strictEqual(sec.getAttribute('data-state'), 'withheld');
  assert.strictEqual(sec.hidden, true);
  assert.strictEqual(sec.textContent, '', 'no partial list, no error');
  assert.ok(body.textContent.includes('This is an estimate from 5 neighbours'), 'the count line stays');
  section(approxObs());
  assert.strictEqual(calls.length, 1);
});

t('help: a second open within 60 s is drawn at once from the cache, with no request', async () => {
  reset();
  answer([set(ID, 3, ['A', 'B', 'C'])]);
  section(approxObs());
  await tick();
  const sec = section(approxObs({ id: ID.toLowerCase() }));
  assert.strictEqual(sec.getAttribute('data-state'), 'ready', 'no loading flash');
  assert.strictEqual(calls.length, 1);
});

t('help: the detail record already carries the list (approxNeighbors): no request', () => {
  reset();
  const full = ['A', 'B', 'C', 'D'].map((n, i) => nb(i, n, 9 - i));
  const sec = section(approxObs({ approxNeighbors: full, approxNeighborCount: 4 }));
  assert.strictEqual(calls.length, 0);
  assert.strictEqual(sec.getAttribute('data-state'), 'ready');
  assert.strictEqual(byTestId(sec, 'obs-help-neighbour-names')[0].textContent, 'Strongest neighbours: A, B, C');
  assert.strictEqual(all(sec, n => n.tagName === 'A')[0].textContent, 'All 4 neighbours →');
});

// Review N1: the detail record is GET /api/observers/{id}. The server
// leaves approxNeighbors out there only when the list is withheld, so the
// help on the detail page shows the withheld state and asks nothing (plan
// §7: "the detail uses its existing request").
t('help: a detail record whose list is withheld (no approxNeighbors): withheld at once, no request', async () => {
  reset();
  answer([set(ID, 3, ['A', 'B', 'C'])]);
  const o = approxObs();
  const before = JSON.stringify(o);
  assert.strictEqual(P.markDetailRecord(o), o, 'returns the record');
  assert.strictEqual(JSON.stringify(o), before, 'nothing is added to the record');
  const body = P.helpContent(o, doc);
  const sec = byTestId(body, 'obs-help-neighbours')[0];
  assert.strictEqual(sec.getAttribute('data-state'), 'withheld', 'no Loading… either');
  assert.strictEqual(sec.hidden, true);
  assert.strictEqual(sec.textContent, '');
  assert.ok(body.textContent.includes('This is an estimate from 5 neighbours'), 'the count line stays');
  const dlg = P.openPositionHelp(null, o);
  assert.strictEqual(byTestId(dlg, 'obs-help-neighbours')[0].getAttribute('data-state'), 'withheld');
  dlg.close();
  await tick();
  assert.strictEqual(calls.length, 0, 'the detail asked for neighbours');
  // The same fields on a list record (not marked) still ask once.
  const sec2 = section(approxObs());
  assert.strictEqual(sec2.getAttribute('data-state'), 'loading');
  await tick();
  assert.strictEqual(calls.length, 1);
  assert.strictEqual(sec2.getAttribute('data-state'), 'ready');
});

t('help: a detail record with its list is drawn from it even when marked; a fresh cache entry does not override it', () => {
  reset();
  const full = ['A', 'B', 'C', 'D'].map((n, i) => nb(i, n, 9 - i));
  const o = P.markDetailRecord(approxObs({ approxNeighbors: full, approxNeighborCount: 4 }));
  const sec = section(o);
  assert.strictEqual(sec.getAttribute('data-state'), 'ready');
  assert.strictEqual(all(sec, n => n.tagName === 'A')[0].textContent, 'All 4 neighbours →');
  assert.strictEqual(calls.length, 0);
});

t('help: no section and no request for a GPS or a None observer, or with the placement switched off', () => {
  reset();
  assert.strictEqual(section(none), null);
  assert.strictEqual(section(gps), null);
  ctx.window.EstimatedPositions = { observersEnabled: () => false };
  try { assert.strictEqual(section(approxObs()), null); }
  finally { delete ctx.window.EstimatedPositions; }
  assert.strictEqual(calls.length, 0);
});

t('help: drawing a Position cell or the list makes no request (load on click only)', () => {
  reset();
  P.positionCell(approxObs(), doc);
  P.positionCell(approxObs(), doc, doc.createElement('td'));
  P.positionPass([approxObs(), none, gps], null);
  assert.strictEqual(calls.length, 0);
});

t('help: openPositionHelp puts the sheet on <body>, outside any table, with the section in it', async () => {
  reset();
  answer([set(ID, 3, ['A', 'B', 'C'])]);
  const dlg = P.openPositionHelp(null, approxObs());
  assert.strictEqual(dlg.parentNode, doc.body, 'attached to the body, so a list refresh does not remove it');
  assert.strictEqual(byTestId(dlg, 'obs-help-neighbours').length, 1);
  await tick();
  assert.strictEqual(byTestId(dlg, 'obs-help-neighbours')[0].getAttribute('data-state'), 'ready');
  dlg.close();
});

t('neighbourSets: the shared loader (help and My Mesh) asks once for many ids, then serves both from the cache', async () => {
  reset();
  answer([set(ID, 3, ['A', 'B', 'C']), set(ID2, 5, ['D', 'E', 'F'])]);
  const m = await P.neighbourSets([ID, ID2]);
  assert.strictEqual(calls.length, 1);
  assert.strictEqual(calls[0].path, '/observers/approx-neighbors?ids=' + ID.toLowerCase() + ',' + ID2 + '&limit=3');
  assert.strictEqual(P.placedFromText(m.get(ID2)), 'D, E, F and 2 more');
  const sec = section(approxObs());
  assert.strictEqual(sec.getAttribute('data-state'), 'ready', 'the help reuses My Mesh\'s answer');
  assert.strictEqual(calls.length, 1);
});

// ---- My Mesh wiring (home.js is a page IIFE: pinned statically; the DOM
// behaviour, the escaping included, is in the E2E suite) ----
const homeJs = fs.readFileSync(path.join(__dirname, 'public/home.js'), 'utf8');
const mmo = fs.readFileSync(path.join(__dirname, 'public/my-mesh-observers.js'), 'utf8');

t('My Mesh: one loadPlacements call per grid render, with every matched observer, never per card', () => {
  const load = homeJs.slice(homeJs.indexOf('async function loadMyNodes'), homeJs.indexOf('function observerBadgeHtml'));
  assert.strictEqual((load.match(/loadPlacements\(/g) || []).length, 1, 'one call site');
  assert.ok(!load.includes('neighbourSets('), 'home.js asks only through MyMeshObservers.loadPlacements');
  const cards = load.slice(load.indexOf('const cards'), load.indexOf('grid.innerHTML'));
  assert.ok(!cards.includes('loadPlacements('), 'never per card');
  assert.match(load, /renderId !== myNodesRenderId \|\| !grid\.isConnected/);
});

// Review N2: the real MyMeshObservers.loadPlacements, which home.js uses.
t('My Mesh loadPlacements: only the ≈ observers are asked for; a GPS or None card is never in ids=', async () => {
  reset();
  answer([set(ID, 3, ['A', 'B', 'C'])]);
  const m = await MMO.loadPlacements([gps, approxObs(), none, null]);
  assert.deepStrictEqual(calls.map(c => c.path), ['/observers/approx-neighbors?ids=' + ID.toLowerCase() + '&limit=3']);
  assert.strictEqual(P.placedFromText(m.get(ID.toLowerCase())), 'A, B, C');
});

t('My Mesh loadPlacements: no request when no card is ≈ (GPS, None, empty, or the placement switched off)', async () => {
  reset();
  answer([]);
  for (const list of [[gps], [none], [gps, none], [], null]) {
    const m = await MMO.loadPlacements(list);
    assert.strictEqual(m.size, 0);
  }
  ctx.window.EstimatedPositions = { observersEnabled: () => false };
  try { assert.strictEqual((await MMO.loadPlacements([approxObs()])).size, 0); }
  finally { delete ctx.window.EstimatedPositions; }
  assert.strictEqual(calls.length, 0, JSON.stringify(calls));
});

t('My Mesh loadPlacements: a failed request is an empty Map, never a rejection', async () => {
  reset();
  reply = () => Promise.reject(new Error('boom'));
  const m = await MMO.loadPlacements([approxObs()]);
  assert.strictEqual(m.size, 0);
  assert.strictEqual(calls.length, 1);
});

// #1303 M2: the card is DOM (my-mesh-overview.js): the row is built with
// textContent, so the names never reach an HTML sink.
const overviewJs = fs.readFileSync(path.join(__dirname, 'public/my-mesh-overview.js'), 'utf8');
t('My Mesh: the "Placed from" row is built as text, never as HTML', () => {
  const fill = overviewJs.slice(overviewJs.indexOf('function fillPlaced'), overviewJs.indexOf('var view = {'));
  assert.ok(fill.length > 0, 'fillPlaced exists');
  assert.match(fill, /el\(doc, 'strong', null, deps\.observers\.PLACED_FROM_ROW_LABEL\)/);
  assert.match(fill, /el\(doc, 'span', 'mnc-observer-placed-names', text\)/);
  assert.ok(!/innerHTML/.test(fill), 'no HTML sink in the row');
});

t('My Mesh: the row slot is in the observer panel, only for an approximate observer, after Position', () => {
  const panel = overviewJs.slice(overviewJs.indexOf('function observerPanel'), overviewJs.indexOf('function metric('));
  assert.match(panel, /setAttribute\('data-mnc-placed-slot', ''\);\s*placed\.hidden = true;/);
  const pos = panel.indexOf("'mnc-observer-row mnc-observer-position'"), placed = panel.indexOf("'mnc-observer-row mnc-observer-placed'"), score = panel.indexOf("'mnc-observer-row mnc-observer-score'");
  assert.ok(pos > 0 && pos < placed && placed < score, 'between the Position and the Score rows');
  assert.match(panel, /positionState\(o\) === 'approx'/);
  assert.match(mmo, /var PLACED_FROM_ROW_LABEL = 'Placed from';/);
});

t('CSS: the help link and My Mesh names wrap, and the link is a 44 px target on touch', () => {
  const css = fs.readFileSync(path.join(__dirname, 'public/style.css'), 'utf8');
  assert.ok(/\.obs-pos-help-all\s*\{[^}]*min-height: 44px/.test(css), 'the help link is 44 px on touch');
  assert.ok(/\.obs-pos-help-nbrs[^{]*\{[^}]*overflow-wrap: anywhere/.test(css), 'the help names wrap');
  const hcss = fs.readFileSync(path.join(__dirname, 'public/home.css'), 'utf8');
  assert.ok(/\.mnc-observer-placed-names\s*\{[^}]*overflow-wrap: anywhere/.test(hcss), 'My Mesh names wrap');
});

(async () => {
  for (const [name, fn] of queue) {
    try { await fn(); passed++; console.log('  ✓ ' + name); }
    catch (e) { failed++; console.error('  ✗ ' + name + ': ' + e.message); }
  }
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})();
