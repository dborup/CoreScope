/**
 * Unit tests for public/dagi-filter.js (#740 M3a), the Danish areas filter.
 *
 * The real file (and the real url-state.js) runs in a vm sandbox with a
 * small DOM below: elements with bubbling events, a document whose capture
 * listeners run first, a location/history pair and a fake clock for the
 * search debounce. fetch answers GET /api/config/dagi in the server's shape
 * (M2, curled from a local server; synthetic areas here).
 */
'use strict';
const vm = require('vm');
const fs = require('fs');
const assert = require('assert');

let passed = 0, failed = 0;
const queue = [];
function test(name, fn) { queue.push([name, fn]); }
// Values from the vm realm compared as plain data.
const plain = (v) => (v === undefined ? v : JSON.parse(JSON.stringify(v)));
const same = (a, b, m) => assert.deepStrictEqual(plain(a), plain(b), m);
// Element identity with a short message. A failing assert.strictEqual on two
// fake-DOM elements renders both whole object graphs (the document, every
// listener) and can exhaust memory; this names them instead.
const desc = (n) => (n && n.tagName ? n.tagName.toLowerCase() + (n.className ? '.' + n.className.split(' ').join('.') : '') + ' "' + String(n.textContent).slice(0, 40) + '"' : String(n));
function sameEl(a, b, m) { if (a !== b) throw new assert.AssertionError({ message: (m ? m + ': ' : '') + desc(a) + ' is not ' + desc(b) }); }

/* ---------- a small DOM ---------- */

class Node {
  constructor(doc, tag) {
    this.ownerDocument = doc; this.tagName = String(tag).toUpperCase();
    this.children = []; this.parentNode = null; this.attrs = {}; this.className = '';
    this.hidden = false; this.style = {}; this._text = ''; this.listeners = [];
    this.type = ''; this.value = ''; this.href = ''; this.target = ''; this.rel = ''; this.tabIndex = 0;
  }
  get classList() {
    const self = this;
    const list = () => self.className.split(/\s+/).filter(Boolean);
    return {
      contains: (c) => list().includes(c),
      add: (c) => { if (!list().includes(c)) self.className = list().concat(c).join(' '); },
      remove: (c) => { self.className = list().filter((x) => x !== c).join(' '); },
    };
  }
  get textContent() { return this._text + this.children.map((c) => c.textContent).join(''); }
  set textContent(v) { this.children.forEach((c) => { c.parentNode = null; }); this.children = []; this._text = String(v); }
  get firstChild() { return this.children[0] || null; }
  appendChild(c) { if (c.parentNode) c.parentNode.removeChild(c); c.parentNode = this; this.children.push(c); return c; }
  insertBefore(c, ref) {
    if (c.parentNode) c.parentNode.removeChild(c);
    const i = ref ? this.children.indexOf(ref) : -1;
    c.parentNode = this;
    if (i < 0) this.children.push(c); else this.children.splice(i, 0, c);
    return c;
  }
  removeChild(c) { const i = this.children.indexOf(c); if (i !== -1) this.children.splice(i, 1); c.parentNode = null; return c; }
  contains(o) { for (let n = o; n; n = n.parentNode) if (n === this) return true; return false; }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; }
  addEventListener(t, fn, capture) { this.listeners.push({ t, fn, capture: !!capture }); }
  removeEventListener(t, fn, capture) {
    const i = this.listeners.findIndex((l) => l.t === t && l.fn === fn && l.capture === !!capture);
    if (i !== -1) this.listeners.splice(i, 1);
  }
  count(t) { return this.listeners.filter((l) => !t || l.t === t).length; }
  focus() { this.ownerDocument.activeElement = this; }
  scrollIntoView(o) { this.ownerDocument.scrolled.push([this, o && o.block]); }
  getBoundingClientRect() { return { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }; }
  all() { return [this].concat(...this.children.map((c) => c.all())); }
  find(cls) { return this.all().filter((e) => e.classList.contains(cls)); }
  /** Shown: neither it nor an ancestor is hidden. */
  get shown() { for (let n = this; n; n = n.parentNode) if (n.hidden) return false; return true; }
}

function makeDom() {
  const doc = new Node(null, '#document');
  doc.ownerDocument = doc;
  doc.createElement = (t) => new Node(doc, t);
  doc.createElementNS = (ns, t) => Object.assign(new Node(doc, t), { namespaceURI: ns });
  doc.body = doc.appendChild(new Node(doc, 'body'));
  doc.documentElement = { clientWidth: 1280 };
  doc.activeElement = doc.body;
  doc.scrolled = [];
  const win = new Node(doc, '#window');
  // dispatch: document capture listeners, then the target and its
  // ancestors, then document bubble listeners; stopPropagation stops it.
  function dispatch(target, type, props) {
    const e = Object.assign({ type, target, stopped: false, defaultPrevented: false,
      stopPropagation() { this.stopped = true; }, preventDefault() { this.defaultPrevented = true; } }, props || {});
    const run = (n, capture) => n.listeners.filter((l) => l.t === type && l.capture === capture).forEach((l) => { if (!e.stopped) l.fn(e); });
    run(doc, true);
    for (let n = target; n && n !== doc && !e.stopped; n = n.parentNode) run(n, false);
    if (!e.stopped) run(doc, false);
    return e;
  }
  return { doc, win, dispatch };
}

function makeClock() {
  let seq = 0; const pending = new Map(); const delays = [];
  return {
    delays,
    setTimeout: (fn, ms) => { const id = ++seq; pending.set(id, fn); delays.push(ms); return id; },
    clearTimeout: (id) => { pending.delete(id); },
    flush() { const fns = Array.from(pending.values()); pending.clear(); fns.forEach((f) => f()); },
    get size() { return pending.size; },
  };
}

/* ---------- the sandbox ---------- */

const flush = () => new Promise((r) => setImmediate(r));

// A config in M2's shape: kommune (with Christiansø), landsdel, region and
// postnummer with one street-postcode group of 232 synthetic members.
function groupCodes() {
  const out = ['1050'];
  for (let c = 1051; out.length < 231; c++) out.push(String(c));
  out.push('1473');
  return out;
}
function makeConfig(over) {
  return Object.assign({
    enabled: true,
    credit: 'Indeholder data fra Klimadatastyrelsen, DAGI, november 2026, CC BY 4.0 — data bearbejdet',
    source: { licenseUrl: 'https://creativecommons.org/licenses/by/4.0/', termsUrl: 'https://dataforsyningen.dk/terms' },
    layers: [
      { layer: 'kommune', param: 'kommune', areas: [
        { code: '0101', name: 'København' }, { code: '0400', name: 'Bornholm' },
        { code: '0411', name: 'Christiansø', outsideKommune: true }, { code: '0492', name: 'Ærø' },
        { code: '0751', name: 'Aarhus' }, { code: '0860', name: 'Hjørring' }, { code: '0390', name: 'Vordingborg' },
      ] },
      { layer: 'landsdel', param: 'landsdel', areas: [{ code: '218546', name: 'Østjylland' }, { code: '218544', name: 'Vest- og Sydsjælland' }] },
      { layer: 'region', param: 'dkregion', areas: [{ code: '1082', name: 'Region Midtjylland' }, { code: '1084', name: 'Region Hovedstaden' }] },
      { layer: 'postnummer', param: 'postnr', areas: [
        { code: '1050', name: 'København K', codes: groupCodes() },
        { code: '2100', name: 'København Ø' }, { code: '8000', name: 'Aarhus C' }, { code: '8200', name: 'Aarhus N' },
        { code: '6960', name: 'Hvide Sande' },
      ] },
    ],
  }, over || {});
}

function load(opts) {
  opts = opts || {};
  const { doc, win, dispatch } = makeDom();
  const clock = makeClock();
  const storage = Object.create(null);
  if (opts.stored !== undefined) storage['meshcore-dagi-filter'] = typeof opts.stored === 'string' ? opts.stored : JSON.stringify(opts.stored);
  const localStorage = {
    getItem: (k) => (k in storage ? storage[k] : null),
    setItem: (k, v) => { storage[k] = String(v); },
    removeItem: (k) => { delete storage[k]; },
  };
  const requests = [];
  let response = opts.response === undefined ? makeConfig() : opts.response;
  let release = null;
  const fetch = (url) => {
    requests.push(url);
    if (opts.hold) return new Promise((r) => { release = () => r({ ok: true, json: () => Promise.resolve(response) }); });
    if (response instanceof Error) return Promise.reject(response);
    if (typeof response === 'number') return Promise.resolve({ ok: false, status: response, json: () => Promise.resolve({}) });
    return Promise.resolve({ ok: true, json: () => Promise.resolve(response) });
  };
  const location = { hash: opts.hash || '', origin: 'https://mesh.example' };
  const replaced = [];
  const history = { state: opts.historyState || null, replaceState(st, _t, url) { this.state = st; location.hash = url; replaced.push(url); } };
  const media = { sheet: !!opts.sheet, touch: !!opts.touch };
  const placed = [];
  // #1030 M3: the Share button's world. copyToClipboard is roles.js's
  // (stubbed: it records and succeeds unless copyFails); AreaShare is the
  // real node-share.js, with the real terrain-profile.js for the switch.
  const copied = [];
  const shared = [];
  const nav = {};
  if (opts.share !== undefined) nav.share = (data) => { shared.push(plain(data)); return opts.share(data); };
  Object.assign(win, {
    navigator: nav,
    MC_SHARE_CFG: opts.shareCfg === undefined ? { nodes: false, areas: true } : opts.shareCfg,
    SITE_CONFIG: opts.siteConfig || null,
    copyToClipboard: (t, ok, fail) => { copied.push(t); if (opts.copyFails) { if (fail) fail(); } else if (ok) ok(); },
  });
  Object.assign(win, {
    location, history,
    matchMedia: (q) => ({ matches: /max-width/.test(q) ? media.sheet : /coarse/.test(q) ? media.touch : false }),
    RegionFilter: { placeMenu: (m) => placed.push(m) },
  });
  const ctx = {
    window: win, document: doc, localStorage, fetch, console, Promise, JSON, String, Number, Array, Object,
    Intl, encodeURIComponent, decodeURIComponent, URLSearchParams, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout,
  };
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync('public/url-state.js', 'utf8'), ctx, { filename: 'public/url-state.js' });
  win.URLState = ctx.URLState || win.URLState;
  ['antenna-height.js', 'terrain-profile.js', 'node-share.js'].forEach((f) => {
    vm.runInContext(fs.readFileSync('public/' + f, 'utf8'), ctx, { filename: 'public/' + f });
  });
  vm.runInContext(fs.readFileSync('public/dagi-filter.js', 'utf8'), ctx, { filename: 'public/dagi-filter.js' });
  return { DF: win.DagiFilter, doc, win, dispatch, clock, storage, requests, location, replaced, media, placed, copied, shared,
    setResponse: (r) => { response = r; }, release: () => release && release() };
}

async function mount(s) {
  const c = s.doc.body.appendChild(s.doc.createElement('div'));
  await s.DF.init(c);
  await flush();
  return c;
}
function one(root, cls) { const l = root.find(cls); assert.ok(l.length, 'no .' + cls); return l[0]; }
function shownRows(c) { return c.find('dagi-option').filter((r) => r.shown).map((r) => one(r, 'dagi-option-label').textContent); }
function rowByLabel(c, label) {
  const r = c.find('dagi-option').find((x) => one(x, 'dagi-option-label').textContent === label);
  assert.ok(r, 'no row ' + label);
  return r;
}
function type(s, c, text) {
  const input = one(c, 'dagi-search');
  input.value = text;
  s.dispatch(input, 'input');
  s.clock.flush();
}
function key(s, target, k) { return s.dispatch(target, 'keydown', { key: k }); }

/* ---------- state, links and storage ---------- */

test('no selection: "Denmark: All", no params, and ready() resolves without a request', async () => {
  const s = load();
  assert.strictEqual(s.DF.getSelected(), null);
  assert.strictEqual(s.DF.hashParam(), '');
  assert.strictEqual(s.DF.queryString(), '');
  assert.strictEqual(s.DF.triggerLabel(), 'Denmark: All');
  await s.DF.ready();
  same(s.requests, []);
});

test('a link param wins over the saved choice on its page; #2069: it is not saved', async () => {
  const s = load({ stored: { param: 'kommune', code: '0860' } });
  assert.strictEqual(s.DF.syncFromUrl('#/nodes?kommune=0751'), true);
  same(s.DF.getSelected(), { param: 'kommune', code: '0751' });
  same(JSON.parse(s.storage['meshcore-dagi-filter']), { param: 'kommune', code: '0860' });
});

test('#1039 nit 3: keep names a param the page owns: the rest is applied (#2069: not saved), the kept one stays in the URL', async () => {
  const s = load({ hash: '#/home?postnr=8000&kommune=0751' });
  assert.strictEqual(s.DF.syncFromUrl(s.location.hash, 'postnr'), true);
  same(s.DF.getSelected(), { param: 'kommune', code: '0751' });
  assert.strictEqual(s.storage['meshcore-dagi-filter'], undefined);
  assert(/postnr=8000/.test(s.location.hash), 'postnr stays in the hash: ' + s.location.hash);
  assert(/kommune=0751/.test(s.location.hash), 'kommune stays in the hash: ' + s.location.hash);
});

test('#1039 keep + #1040 putInUrl: a rewritten link keeps the page\'s own param where it was written', async () => {
  // Two DAGI params besides postnr, so the link is rewritten (not "alone").
  const s = load({ hash: '#/home?postnr=8000&landsdel=1081&kommune=0751&tab=x' });
  assert.strictEqual(s.DF.syncFromUrl(s.location.hash, 'postnr'), true);
  same(s.DF.getSelected(), { param: 'kommune', code: '0751' });
  assert.strictEqual(s.location.hash, '#/home?postnr=8000&kommune=0751&tab=x');
});

test('#1211 H1: leaving kiosk onto a kept-param link keeps that param when the restored choice is unknown', async () => {
  // A stale saved choice, never checked: the config loads while a kiosk
  // link shows its own area. Home's link then restores it, validate()
  // drops it, and the URL rewrite must leave postnr= for Home's init().
  const s = load({ stored: { param: 'kommune', code: '9999' }, hash: '#/live?kiosk=1&kommune=0751' });
  s.DF.syncFromUrl(s.location.hash);
  await s.DF.enabled();
  same(s.DF.getSelected(), { param: 'kommune', code: '0751' });
  s.location.hash = '#/home?postnr=8000';
  s.DF.syncFromUrl(s.location.hash, 'postnr');
  assert.strictEqual(s.DF.getSelected(), null);
  assert.strictEqual(s.location.hash, '#/home?postnr=8000');
});

test('#1039 nit 3: a link with only the kept param sets and saves nothing', async () => {
  const s = load({ hash: '#/home?postnr=8000' });
  assert.strictEqual(s.DF.syncFromUrl(s.location.hash, 'postnr'), false);
  assert.strictEqual(s.DF.getSelected(), null);
  assert.strictEqual(s.storage['meshcore-dagi-filter'], undefined);
  assert.strictEqual(s.location.hash, '#/home?postnr=8000');
});

test('no DAGI param in the link keeps the saved choice', async () => {
  const s = load({ stored: { param: 'dkregion', code: '1082' } });
  assert.strictEqual(s.DF.syncFromUrl('#/nodes?tab=repeater&region=AAR'), false);
  same(s.DF.getSelected(), { param: 'dkregion', code: '1082' });
  assert.strictEqual(s.DF.hashParam(), 'dkregion=1082');
});

test('#1781: link-owned area does not inherit or replace the saved choice', async () => {
  const saved = { param: 'kommune', code: '0751' };
  const s = load({ stored: saved, hash: '#/tools/network-digest?areaMode=link' });
  assert.strictEqual(s.DF.syncFromUrl(s.location.hash, undefined, { linkOnly: true }), true);
  assert.strictEqual(s.DF.getSelected(), null);
  assert.strictEqual(s.DF.queryString(), '');
  same(JSON.parse(s.storage['meshcore-dagi-filter']), saved);
  s.location.hash = '#/tools/network-digest?areaMode=link&kommune=0860';
  s.DF.syncFromUrl(s.location.hash, undefined, { linkOnly: true });
  await s.DF.ready();
  assert.strictEqual(s.DF.queryString(), '&kommune=0860');
  same(JSON.parse(s.storage['meshcore-dagi-filter']), saved);
  s.DF.syncFromUrl('#/nodes');
  same(s.DF.getSelected(), saved);
});

test('#1781 F1: the visitor\'s own pick on a link-owned page is saved and ends link mode', async () => {
  const saved = { param: 'landsdel', code: '218540' };
  const s = load({ stored: saved, hash: '#/tools/network-digest?areaMode=link&kommune=0751' });
  s.DF.syncFromUrl(s.location.hash, undefined, { linkOnly: true });
  await mount(s);
  same(s.DF.getSelected(), { param: 'kommune', code: '0751' });
  same(JSON.parse(s.storage['meshcore-dagi-filter']), saved, 'opening the link saved its area');
  assert.strictEqual(s.DF.select({ param: 'kommune', code: '0860' }), true);
  same(JSON.parse(s.storage['meshcore-dagi-filter']), { param: 'kommune', code: '0860' }, 'the pick was not saved');
  assert.strictEqual(s.location.hash, '#/tools/network-digest?kommune=0860');
  s.DF.syncFromUrl('#/nodes');
  same(s.DF.getSelected(), { param: 'kommune', code: '0860' });
});

test('#1781 F1: a pick in a kiosk still saves nothing', async () => {
  const saved = { param: 'landsdel', code: '218540' };
  const s = load({ stored: saved, hash: '#/live?kiosk=1&kommune=0751' });
  s.DF.syncFromUrl(s.location.hash);
  await mount(s);
  assert.strictEqual(s.DF.select({ param: 'kommune', code: '0860' }), true);
  same(JSON.parse(s.storage['meshcore-dagi-filter']), saved);
  assert.ok(/kiosk=1/.test(s.location.hash), s.location.hash);
});

test('an empty DAGI param in the link keeps the saved choice', async () => {
  const s = load({ stored: { param: 'kommune', code: '0751' } });
  assert.strictEqual(s.DF.syncFromUrl('#/nodes?kommune='), false);
  same(s.DF.getSelected(), { param: 'kommune', code: '0751' });
});

test('a link value is trimmed, and a blank one keeps the saved choice', async () => {
  const s = load({ hash: '#/nodes?kommune=%200751%20&tab=repeater' });
  assert.strictEqual(s.DF.syncFromUrl(s.location.hash), true);
  same(s.DF.getSelected(), { param: 'kommune', code: '0751' });
  assert.strictEqual(s.storage['meshcore-dagi-filter'], undefined, '#2069: a link is not saved');
  assert.strictEqual(s.location.hash, '#/nodes?kommune=0751&tab=repeater');
  await s.DF.ready();
  assert.strictEqual(s.DF.queryString(), '&kommune=0751', 'the trimmed code is the known one');
  const t = load({ stored: { param: 'kommune', code: '0751' } });
  assert.strictEqual(t.DF.syncFromUrl('#/nodes?kommune=%20%20'), false);
  same(t.DF.getSelected(), { param: 'kommune', code: '0751' });
});

test('a saved value that is not a {param, code} pair is ignored', async () => {
  for (const stored of ['not json', { param: 'area', code: 'X' }, { param: 'kommune', code: '' }, { param: 'kommune', code: 751 }]) {
    const s = load({ stored });
    assert.strictEqual(s.DF.getSelected(), null, JSON.stringify(stored));
  }
});

test('several DAGI params: the most specific wins and the others leave the URL', async () => {
  const s = load({ hash: '#/nodes?dkregion=1082&kommune=0751&tab=repeater&landsdel=218546&postnr=8000' });
  s.DF.syncFromUrl(s.location.hash);
  same(s.DF.getSelected(), { param: 'postnr', code: '8000' });
  assert.strictEqual(s.location.hash, '#/nodes?tab=repeater&postnr=8000');
  const t = load({ hash: '#/nodes?dkregion=1082&landsdel=218546' });
  t.DF.syncFromUrl(t.location.hash);
  same(t.DF.getSelected(), { param: 'landsdel', code: '218546' });
  const u = load({ hash: '#/nodes?dkregion=1082&kommune=0751' });
  u.DF.syncFromUrl(u.location.hash);
  same(u.DF.getSelected(), { param: 'kommune', code: '0751' });
  assert.strictEqual(u.location.hash, '#/nodes?kommune=0751');
});

test('a repeated param keeps its first value', async () => {
  const s = load();
  s.DF.syncFromUrl('#/nodes?kommune=0751&kommune=0860');
  same(s.DF.getSelected(), { param: 'kommune', code: '0751' });
});

test('ready() gates the query string until the config has checked the code', async () => {
  const s = load({ hash: '#/nodes?kommune=0751', hold: true });
  s.DF.syncFromUrl(s.location.hash);
  assert.strictEqual(s.DF.queryString(), '', 'sent before the check');
  assert.strictEqual(s.DF.hashParam(), 'kommune=0751', 'a pending link must survive a URL rewrite');
  let done = false;
  const p = s.DF.ready().then(() => { done = true; });
  await flush();
  assert.strictEqual(done, false, 'ready() resolved before the config loaded');
  s.release();
  await p;
  assert.strictEqual(s.DF.queryString(), '&kommune=0751');
  same(s.requests, ['/api/config/dagi']);
});

test('an unknown code is dropped from the selection, the storage and the URL, and never sent', async () => {
  const s = load({ hash: '#/nodes?tab=room&kommune=9999' });
  let heard = 0;
  s.DF.onChange(() => heard++);
  s.DF.syncFromUrl(s.location.hash);
  heard = 0;
  await s.DF.ready();
  assert.strictEqual(s.DF.getSelected(), null);
  assert.strictEqual(s.DF.queryString(), '');
  assert.ok(!('meshcore-dagi-filter' in s.storage), 'unknown code still saved');
  assert.strictEqual(s.location.hash, '#/nodes?tab=room');
  assert.strictEqual(heard, 0, 'nothing was sent with it, so nobody is told');
});

test('a code in the wrong layer is unknown', async () => {
  const s = load({ stored: { param: 'dkregion', code: '0751' } });
  await s.DF.ready();
  assert.strictEqual(s.DF.getSelected(), null);
});

test('a saved code is checked too (an old landsdel id after a rebuild)', async () => {
  const s = load({ stored: { param: 'landsdel', code: '111111' } });
  await s.DF.ready();
  assert.strictEqual(s.DF.getSelected(), null);
  assert.ok(!('meshcore-dagi-filter' in s.storage));
});

test('a link after the config has loaded is checked at once', async () => {
  const s = load();
  await mount(s);
  assert.strictEqual(s.DF.syncFromUrl('#/nodes?kommune=9999'), false);
  assert.strictEqual(s.DF.getSelected(), null);
  assert.strictEqual(s.DF.syncFromUrl('#/nodes?kommune=0751'), true);
  assert.strictEqual(s.DF.queryString(), '&kommune=0751');
});

test('a link that replaces a known choice with an unknown one tells the listeners', async () => {
  const s = load({ stored: { param: 'kommune', code: '0751' } });
  await mount(s);
  const heard = [];
  s.DF.onChange((v) => heard.push(v));
  s.DF.syncFromUrl('#/nodes?kommune=9999');
  same(heard, [null]);
});

test('#1002 M2 select(): a known area is picked like a panel pick; unknown or early does nothing', async () => {
  const s = load({ hash: '#/analytics?tab=dagi-areas&layer=kommune' });
  assert.strictEqual(s.DF.select({ param: 'kommune', code: '0751' }), false, 'before the config: nothing');
  assert.strictEqual(s.DF.getSelected(), null);
  await mount(s);
  const heard = [];
  s.DF.onChange((v) => heard.push(v));
  assert.strictEqual(s.DF.select({ param: 'kommune', code: '9999' }), false, 'an unknown code');
  assert.strictEqual(s.DF.select({ param: 'nope', code: '0751' }), false, 'an unknown param');
  same(heard, []);
  assert.strictEqual(s.DF.select({ param: 'kommune', code: '0751' }), true);
  same(heard, [{ param: 'kommune', code: '0751' }]);
  assert.strictEqual(s.DF.queryString(), '&kommune=0751');
  assert.ok(/kommune=0751/.test(s.location.hash) && /layer=kommune/.test(s.location.hash), s.location.hash);
  same(JSON.parse(s.storage['meshcore-dagi-filter']), { param: 'kommune', code: '0751' });
  assert.strictEqual(s.DF.select({ param: 'kommune', code: '0751' }), false, 'the same area again');
  assert.strictEqual(heard.length, 1);
  assert.ok(s.DF.compareNames({ name: 'Ærø' }, { name: 'Aabenraa' }) < 0, 'Danish collation: aa is å');
});

test('#1002 M2 labelFor(): the control\'s own label per param and code, one map per param', async () => {
  const s = load({});
  assert.strictEqual(s.DF.labelFor('postnr', '1050'), '', 'before the config: empty');
  await mount(s);
  assert.strictEqual(s.DF.labelFor('postnr', '1050'), '1050–1473 København K', 'a street-postcode group');
  assert.strictEqual(s.DF.labelFor('postnr', '8000'), '8000 Aarhus C', 'a postnummer');
  assert.strictEqual(s.DF.labelFor('kommune', '0411'), 'Christiansø (outside the kommune division)');
  assert.strictEqual(s.DF.labelFor('kommune', '0492'), 'Ærø');
  assert.strictEqual(s.DF.labelFor('kommune', 492), '', 'codes are strings, as in the config');
  assert.strictEqual(s.DF.labelFor('postnr', '1051'), '', 'a group member is not a row');
  assert.strictEqual(s.DF.labelFor('nope', '0492'), '', 'an unknown param');
  // The label is the one the trigger shows for the same pick.
  s.DF.select({ param: 'postnr', code: '1050' });
  assert.strictEqual(s.DF.triggerLabel(), 'Postnr: ' + s.DF.labelFor('postnr', '1050'));
});

test('a street-postcode member selects its group and keeps its code', async () => {
  const s = load({ hash: '#/nodes?postnr=1051' });
  s.DF.syncFromUrl(s.location.hash);
  await s.DF.ready();
  assert.strictEqual(s.DF.queryString(), '&postnr=1051');
  assert.strictEqual(s.DF.triggerLabel(), 'Postnr: 1050–1473 København K');
});

test('DAGI off (enabled:false): the saved choice is dropped and the control hidden', async () => {
  const s = load({ stored: { param: 'kommune', code: '0751' }, response: { enabled: false, layers: [] } });
  const c = await mount(s);
  assert.strictEqual(s.DF.getSelected(), null);
  assert.strictEqual(c.style.display, 'none');
  assert.strictEqual(c.children.length, 0);
});

test('enabled:false is off even if layers came along', async () => {
  const s = load({ stored: { param: 'kommune', code: '0751' }, response: makeConfig({ enabled: false }) });
  const c = await mount(s);
  assert.strictEqual(s.DF.getSelected(), null);
  assert.strictEqual(c.style.display, 'none');
});

test('a failed config request keeps the saved choice unsent, hides the control, and is retried', async () => {
  const s = load({ stored: { param: 'kommune', code: '0751' }, response: new Error('offline') });
  const c = await mount(s);
  same(s.DF.getSelected(), { param: 'kommune', code: '0751' });
  assert.strictEqual(s.DF.queryString(), '');
  assert.strictEqual(c.style.display, 'none');
  s.setResponse(makeConfig());
  await s.DF.ready();
  assert.strictEqual(s.DF.queryString(), '&kommune=0751');
  assert.strictEqual(s.requests.length, 2);
});

test('an HTTP error is a failed request, not DAGI off', async () => {
  const s = load({ stored: { param: 'kommune', code: '0751' }, response: 503 });
  await s.DF.ready();
  same(s.DF.getSelected(), { param: 'kommune', code: '0751' });
  assert.strictEqual(s.DF.queryString(), '');
});

test('the config is fetched once for init() and ready() together', async () => {
  const s = load({ stored: { param: 'kommune', code: '0751' } });
  const c = s.doc.body.appendChild(s.doc.createElement('div'));
  await Promise.all([s.DF.init(c), s.DF.ready(), s.DF.ready()]);
  same(s.requests, ['/api/config/dagi']);
});

/* ---------- search ---------- */

/* ---------- #1002 M1: helpers the Analytics Areas (DAGI) tab reuses ---------- */

test('enabled(): true with layers, false when off or the request fails', async () => {
  assert.strictEqual(await load().DF.enabled(), true);
  assert.strictEqual(await load({ response: { enabled: false, layers: [] } }).DF.enabled(), false);
  assert.strictEqual(await load({ response: new Error('offline') }).DF.enabled(), false);
});

test('#1034 gapLinks(): the config\'s dagi.gapLinks, strings only; empty by default and before the config', async () => {
  const none = load();
  same(none.DF.gapLinks(), { observerGuideUrl: '', hardwareUrl: '' }, 'before the config');
  await none.DF.enabled();
  same(none.DF.gapLinks(), { observerGuideUrl: '', hardwareUrl: '' }, 'no gapLinks in the config');
  const set = load({ response: Object.assign(makeConfig(), { gapLinks: { observerGuideUrl: '/observer/', hardwareUrl: 'https://x.example/hw' } }) });
  await set.DF.enabled();
  same(set.DF.gapLinks(), { observerGuideUrl: '/observer/', hardwareUrl: 'https://x.example/hw' });
  const bad = load({ response: Object.assign(makeConfig(), { gapLinks: { observerGuideUrl: 7, hardwareUrl: { x: 1 } } }) });
  await bad.DF.enabled();
  same(bad.DF.gapLinks(), { observerGuideUrl: '', hardwareUrl: '' }, 'a non-string kept');
  const notObj = load({ response: Object.assign(makeConfig(), { gapLinks: 'javascript:alert(1)' }) });
  await notObj.DF.enabled();
  same(notObj.DF.gapLinks(), { observerGuideUrl: '', hardwareUrl: '' });
});

test('selectedEntry(): null before the check, then the entry; a street member gives its group', async () => {
  const s = load({ hash: '#/analytics?tab=dagi-areas&kommune=0751', hold: true });
  s.DF.syncFromUrl(s.location.hash);
  assert.strictEqual(s.DF.selectedEntry(), null, 'an entry before the config checked the code');
  const p = s.DF.ready();
  s.release();
  await p;
  same(s.DF.selectedEntry(), { layer: 'kommune', param: 'kommune', code: '0751', name: 'Aarhus', label: 'Aarhus', title: 'Kommune' });
  const g = load({ hash: '#/analytics?postnr=1051' });
  g.DF.syncFromUrl(g.location.hash);
  await g.DF.ready();
  same(g.DF.selectedEntry(), { layer: 'postnummer', param: 'postnr', code: '1050', name: 'København K', label: '1050–1473 København K', title: 'Postnr' });
  const none = load();
  await none.DF.ready();
  assert.strictEqual(none.DF.selectedEntry(), null);
});

test('creditElement(): a new credit line with the https links each call, null before the config', async () => {
  const s = load();
  assert.strictEqual(s.DF.creditElement(), null);
  await s.DF.enabled();
  const a = s.DF.creditElement(), b = s.DF.creditElement();
  assert.ok(a && b && a !== b, 'one element per call');
  assert.ok(a.textContent.startsWith('Indeholder data fra Klimadatastyrelsen'), a.textContent);
  same(a.find('dagi-credit-link').map((l) => l.href), ['https://creativecommons.org/licenses/by/4.0/', 'https://dataforsyningen.dk/terms']);
});

test('normalize(): case, æ/ø/å, other accents and punctuation', () => {
  const s = load();
  assert.strictEqual(s.DF.normalize('Ærø'), 'aeroe');
  assert.strictEqual(s.DF.normalize('ÅRHUS'), 'aarhus');
  assert.strictEqual(s.DF.normalize('Vest- og Sydsjælland'), 'vest og sydsjaelland');
  assert.strictEqual(s.DF.normalize('Tønder Ø'), 'toender oe');
  assert.strictEqual(s.DF.normalize('Café'), 'cafe');
  assert.strictEqual(s.DF.normalize(null), '');
});

async function loaded(opts) { const s = load(opts); await s.DF.init(s.doc.body.appendChild(s.doc.createElement('div'))); return s; }
const labels = (res, layer) => { const l = res.find((x) => x.layer === layer); return l ? l.hits.map((h) => h.label) : []; };

test('search: a word start in any layer, æ/aa-insensitive', async () => {
  const s = await loaded();
  const r = s.DF.search('aar');
  same(labels(r, 'kommune'), ['Aarhus']);
  same(labels(r, 'postnummer'), ['8000 Aarhus C', '8200 Aarhus N']);
  // #1040 M3: each layer names its link param (the TV mode dialog writes it).
  same(r.map((l) => l.layer + ':' + l.param).sort(), ['kommune:kommune', 'postnummer:postnr']);
  same(labels(s.DF.search('århus'), 'kommune'), ['Aarhus']);
  same(labels(s.DF.search('aero'), 'kommune'), ['Ærø']);
  same(labels(s.DF.search('ÆRØ'), 'kommune'), ['Ærø']);
  same(labels(s.DF.search('sydsj'), 'landsdel'), ['Vest- og Sydsjælland'], 'a later word');
  same(labels(s.DF.search('rhus'), 'kommune'), [], 'not a word start');
  same(s.DF.search('   '), []);
});

test('search: a code prefix, and a member code finds its group with "includes"', async () => {
  const s = await loaded();
  same(labels(s.DF.search('800'), 'postnummer'), ['8000 Aarhus C']);
  const g = s.DF.search('1051').find((x) => x.layer === 'postnummer').hits;
  same(g, [{ code: '1050', label: '1050–1473 København K', note: 'includes 1051' }]);
  const p = s.DF.search('105').find((x) => x.layer === 'postnummer').hits;
  same(p.map((h) => h.note), [''], 'a prefix is no "includes"');
  same(s.DF.search('1050').find((x) => x.layer === 'postnummer').hits[0].note, '', 'the group code itself');
  same(labels(s.DF.search('0751'), 'kommune'), ['Aarhus']);
  same(labels(s.DF.search('99'), 'postnummer'), []);
});

test('search: at most 30 hits per layer, with the rest counted', async () => {
  const areas = [];
  for (let i = 0; i < 45; i++) areas.push({ code: String(5000 + i), name: 'Odense ' + i });
  const s = await loaded({ response: makeConfig({ layers: [{ layer: 'postnummer', param: 'postnr', areas }] }) });
  const r = s.DF.search('odense');
  assert.strictEqual(r[0].hits.length, 30);
  assert.strictEqual(r[0].more, 15);
});

test('group labels: min–max and the member count, from the codes', async () => {
  const s = await loaded({ response: makeConfig({ layers: [{ layer: 'postnummer', param: 'postnr', areas: [
    { code: '1800', name: 'Frederiksberg C', codes: ['1974', '1800', '1801'] }, { code: '1799', name: 'København V' }] }] }) });
  const c = await mount(s);
  s.dispatch(one(c, 'dagi-trigger'), 'click');
  type(s, c, '18');
  const row = rowByLabel(c, '1800–1974 Frederiksberg C');
  assert.strictEqual(one(row, 'dagi-option-meta').textContent, '3 street postcodes');
  type(s, c, '1799');
  same(shownRows(c), ['1799 København V'], 'a regular postcode is no group');
});

test('Christiansø is listed as outside the kommune division', async () => {
  const s = await loaded();
  same(labels(s.DF.search('christ'), 'kommune'), ['Christiansø (outside the kommune division)']);
  s.DF.syncFromUrl('#/nodes?kommune=0411');
  assert.strictEqual(s.DF.triggerLabel(), 'Kommune: Christiansø (outside the kommune division)');
});

test('sorting: kommuner by Danish collation, postcodes by code', async () => {
  const s = load();
  const c = await mount(s);
  s.dispatch(one(c, 'dagi-trigger'), 'click');
  same(shownRows(c), ['All of Denmark', 'Bornholm', 'Christiansø (outside the kommune division)',
    'Hjørring', 'København', 'Vordingborg', 'Ærø', 'Aarhus'], 'Danish: Æ, Ø, then Å and Aa');
  s.dispatch(c.find('dagi-tab').find((t) => t.textContent.indexOf('Postnr') === 0), 'click');
  same(shownRows(c).slice(1), ['1050–1473 København K', '2100 København Ø', '6960 Hvide Sande', '8000 Aarhus C', '8200 Aarhus N']);
  same(c.find('dagi-subhead').filter((h) => h.shown).map((h) => h.textContent), ['1000–1999', '2000–2999', '6000–6999', '8000–8999']);
});

/* ---------- the control ---------- */

test('trigger: "Denmark: All", then "Kommune: Aarhus" with a ✕ that clears', async () => {
  const s = load();
  const c = await mount(s);
  const trig = one(c, 'dagi-trigger');
  assert.strictEqual(one(c, 'dagi-trigger-label').textContent, 'Denmark: All');
  assert.strictEqual(one(c, 'dagi-clear').hidden, true);
  s.DF.syncFromUrl('#/nodes?kommune=0751');
  assert.strictEqual(one(c, 'dagi-trigger-label').textContent, 'Kommune: Aarhus');
  assert.strictEqual(one(c, 'dagi-clear').hidden, false);
  assert.ok(one(c, 'dagi-filter-wrap').classList.contains('dagi-active'));
  assert.strictEqual(trig.getAttribute('aria-haspopup'), 'dialog');
});

test('the clear and close buttons use the Phosphor x icon with a label, not an emoji (#1648)', async () => {
  const s = load({ stored: { param: 'kommune', code: '0751' } });
  const c = await mount(s);
  s.dispatch(one(c, 'dagi-trigger'), 'click');
  for (const cls of ['dagi-clear', 'dagi-close']) {
    const b = one(c, cls);
    assert.strictEqual(b.textContent, '', cls + ' has text');
    const svg = b.children[0];
    assert.ok(svg && svg.namespaceURI === 'http://www.w3.org/2000/svg' && svg.getAttribute('class') === 'ph-icon' && svg.getAttribute('aria-hidden') === 'true', cls + ' icon');
    assert.strictEqual(svg.children[0].getAttribute('href'), '/icons/phosphor-sprite.svg#ph-x');
    assert.ok(b.getAttribute('aria-label'), cls + ' has no label');
  }
});

test('trigger labels per layer', async () => {
  const s = await loaded();
  for (const [hash, want] of [['landsdel=218546', 'Landsdel: Østjylland'], ['dkregion=1082', 'Region: Region Midtjylland'], ['postnr=8000', 'Postnr: 8000 Aarhus C']]) {
    s.DF.syncFromUrl('#/nodes?' + hash);
    assert.strictEqual(s.DF.triggerLabel(), want);
  }
});

test('open: Kommune tab by default, tabs with counts, credit with https links', async () => {
  const s = load();
  const c = await mount(s);
  s.dispatch(one(c, 'dagi-trigger'), 'click');
  const panel = one(c, 'dagi-panel');
  assert.strictEqual(panel.hidden, false);
  assert.strictEqual(one(c, 'dagi-trigger').getAttribute('aria-expanded'), 'true');
  same(c.find('dagi-tab').map((t) => t.textContent), ['Region2', 'Landsdel2', 'Kommune7', 'Postnr5']);
  assert.strictEqual(c.find('dagi-tab-active')[0].textContent, 'Kommune7');
  const credit = one(c, 'dagi-credit');
  assert.ok(credit.textContent.indexOf('Indeholder data fra Klimadatastyrelsen, DAGI') === 0);
  same(credit.find('dagi-credit-link').map((a) => [a.textContent, a.href, a.rel]), [
    ['Licence', 'https://creativecommons.org/licenses/by/4.0/', 'noopener noreferrer'],
    ['Terms', 'https://dataforsyningen.dk/terms', 'noopener noreferrer']]);
  sameEl(s.doc.activeElement, one(c, 'dagi-search'), 'desktop focuses the search');
  assert.ok(s.placed.length === 1 && s.placed[0] === panel, 'desktop popover is kept inside the viewport');
});

test('open: the selected row is scrolled into view, and nothing else', async () => {
  const s = load({ stored: { param: 'kommune', code: '0860' } });
  const c = await mount(s);
  s.dispatch(one(c, 'dagi-trigger'), 'click');
  assert.strictEqual(s.doc.scrolled.length, 1);
  sameEl(s.doc.scrolled[0][0], rowByLabel(c, 'Hjørring'));
  assert.strictEqual(s.doc.scrolled[0][1], 'nearest');
  const t = load();
  const d = await mount(t);
  t.dispatch(one(d, 'dagi-trigger'), 'click');
  assert.strictEqual(t.doc.scrolled.length, 0);
});

test('open: a selection in another layer opens on its tab with its row in view', async () => {
  const s = load({ stored: { param: 'postnr', code: '8200' } });
  const c = await mount(s);
  s.dispatch(one(c, 'dagi-trigger'), 'click');
  assert.strictEqual(c.find('dagi-tab-active')[0].textContent, 'Postnr5');
  assert.strictEqual(s.doc.scrolled.length, 1);
  sameEl(s.doc.scrolled[0][0], rowByLabel(c, '8200 Aarhus N'));
  assert.strictEqual(rowByLabel(c, '8200 Aarhus N').getAttribute('aria-selected'), 'true');
});

test('rows are made per layer on first use: the open tab first, the rest on a search or a tab click', async () => {
  const s = load();
  const c = await mount(s);
  s.dispatch(one(c, 'dagi-trigger'), 'click');
  assert.strictEqual(c.find('dagi-option').length, 1 + 7, 'All of Denmark + the 7 kommuner only');
  s.dispatch(c.find('dagi-tab')[0], 'click');
  assert.strictEqual(c.find('dagi-option').length, 1 + 7 + 2);
  type(s, c, 'aar');
  assert.strictEqual(c.find('dagi-option').length, 1 + 7 + 2 + 2 + 5);
  assert.deepStrictEqual(shownRows(c), ['Aarhus', '8000 Aarhus C', '8200 Aarhus N'], 'list order kept');
  type(s, c, '');
  s.dispatch(c.find('dagi-tab')[3], 'click');
  assert.strictEqual(c.find('dagi-subhead').length, 4, 'thousand headers made once');
  s.DF.syncFromUrl('#/nodes?postnr=6960');
  assert.strictEqual(rowByLabel(c, '6960 Hvide Sande').getAttribute('aria-selected'), 'true');
});

// #1031: buildCredit fed the source block the embedded asset really carries
// (the shape /api/config/dagi serves): a Licence and a Terms link to live
// pages, and no dataset link (dataforsyningen.dk has no DAGI page).
test('credit: the asset\'s own source block gives the live Licence and Terms links only', async () => {
  const fs = require('fs');
  const asset = JSON.parse(fs.readFileSync(require('path').join(__dirname, 'internal/dagi/dagi/dagi-kommune.json'), 'utf8'));
  const src = { owner: asset.owner, dataset: asset.dataset, license: asset.license,
    licenseUrl: asset.licenseUrl, termsUrl: asset.termsUrl, datasetUrl: asset.datasetUrl };
  assert.strictEqual(asset.termsUrl, 'https://dataforsyningen.dk/terms');
  assert.strictEqual(asset.licenseUrl, 'https://creativecommons.org/licenses/by/4.0/');
  assert.strictEqual('datasetUrl' in asset, false, 'the asset has no dataset link');
  const s = load({ response: makeConfig({ source: src }) });
  const c = await mount(s);
  s.dispatch(one(c, 'dagi-trigger'), 'click');
  same(one(c, 'dagi-credit').find('dagi-credit-link').map((a) => [a.textContent, a.href]), [
    ['Licence', 'https://creativecommons.org/licenses/by/4.0/'],
    ['Terms', 'https://dataforsyningen.dk/terms']]);
});

test('credit: a link that is not https:// stays out', async () => {
  const s = load({ response: makeConfig({ source: { licenseUrl: 'javascript:alert(1)', termsUrl: 'http://x' } }) });
  const c = await mount(s);
  s.dispatch(one(c, 'dagi-trigger'), 'click');
  assert.strictEqual(one(c, 'dagi-credit').find('dagi-credit-link').length, 0);
});

test('phone: a sheet with no autofocus in the search, not placed as a popover; the backdrop closes it', async () => {
  const s = load({ sheet: true, touch: true });
  const c = await mount(s);
  s.dispatch(one(c, 'dagi-trigger'), 'click');
  const panel = one(c, 'dagi-panel');
  sameEl(s.doc.activeElement, panel, 'touch: the dialog takes focus, not the search box');
  assert.strictEqual(s.placed.length, 0);
  assert.strictEqual(one(c, 'dagi-backdrop').hidden, false);
  assert.ok(one(c, 'dagi-filter-wrap').classList.contains('dagi-open'));
  s.dispatch(one(c, 'dagi-backdrop'), 'click');
  assert.strictEqual(panel.hidden, true);
  assert.strictEqual(one(c, 'dagi-backdrop').hidden, true);
});

test('beside (#740 M3b): inside a scrolling panel the desktop picker is fixed to its left, level with the trigger, inside the viewport', async () => {
  const s = load();
  s.win.innerHeight = 900;
  const anchor = s.doc.body.appendChild(s.doc.createElement('div'));
  anchor.getBoundingClientRect = () => ({ left: 1156, top: 64, right: 1396, bottom: 871, width: 240, height: 807 });
  const c = anchor.appendChild(s.doc.createElement('div'));
  await s.DF.init(c, { beside: anchor });
  await flush();
  one(c, 'dagi-trigger').getBoundingClientRect = () => ({ left: 1172, top: 460, right: 1278, bottom: 494, width: 106, height: 34 });
  s.dispatch(one(c, 'dagi-trigger'), 'click');
  // Open, it is on <body>, out of the scrolling panel (#740 Safari fix).
  const panel = one(s.doc.body, 'dagi-panel');
  assert.strictEqual(panel.parentNode, s.doc.body, 'the open popover is not on <body>');
  assert.ok(!anchor.contains(panel), 'the open popover is inside the scrolling panel');
  panel.getBoundingClientRect = () => ({ left: 0, top: 0, right: 360, bottom: 480, width: 360, height: 480 });
  s.win.listeners.filter((l) => l.t === 'resize').forEach((l) => l.fn({}));
  s.clock.flush();
  assert.ok(panel.classList.contains('dagi-panel-beside'), 'not marked as a beside popover');
  assert.strictEqual(s.placed.length, 0, 'placed under the trigger, where the panel clips it');
  assert.strictEqual(panel.style.left, (1156 - 360 - 8) + 'px');
  assert.strictEqual(panel.style.top, (900 - 8 - 480) + 'px', 'not kept inside the viewport');
  one(c, 'dagi-trigger').getBoundingClientRect = () => ({ left: 1172, top: 200, right: 1278, bottom: 234, width: 106, height: 34 });
  s.win.listeners.filter((l) => l.t === 'resize').forEach((l) => l.fn({}));
  s.clock.flush();
  assert.strictEqual(panel.style.top, '200px', 'not level with the trigger');
  // The phone sheet ignores it: no inline position.
  s.media.sheet = true;
  s.win.listeners.filter((l) => l.t === 'resize').forEach((l) => l.fn({}));
  s.clock.flush();
  assert.strictEqual(panel.style.left, '');
  assert.strictEqual(panel.style.top, '');
  // Without the option, nothing changes: a plain popover.
  const t = load();
  const d = await mount(t);
  t.dispatch(one(d, 'dagi-trigger'), 'click');
  assert.ok(!one(d, 'dagi-panel').classList.contains('dagi-panel-beside'));
  assert.strictEqual(t.placed.length, 1);
});

test('beside (#740 M3b follow-up): the popover follows its trigger when the panel scrolls, and stops listening once closed', async () => {
  const s = load();
  s.win.innerHeight = 600;
  const anchor = s.doc.body.appendChild(s.doc.createElement('div'));
  anchor.getBoundingClientRect = () => ({ left: 1156, top: 64, right: 1396, bottom: 571, width: 240, height: 507 });
  const c = anchor.appendChild(s.doc.createElement('div'));
  await s.DF.init(c, { beside: anchor });
  await flush();
  const trigger = one(c, 'dagi-trigger');
  trigger.getBoundingClientRect = () => ({ left: 1172, top: 460, right: 1278, bottom: 494, width: 106, height: 34 });
  s.dispatch(trigger, 'click');
  const panel = one(s.doc.body, 'dagi-panel');
  panel.getBoundingClientRect = () => ({ left: 0, top: 0, right: 360, bottom: 300, width: 360, height: 300 });
  s.win.listeners.filter((l) => l.t === 'resize').forEach((l) => l.fn({}));
  s.clock.flush();
  assert.strictEqual(panel.style.top, (600 - 8 - 300) + 'px');
  const scrolls = () => anchor.listeners.filter((l) => l.t === 'scroll');
  assert.strictEqual(scrolls().length, 1, 'no scroll listener on the scrolling panel');
  // The panel scrolls: the trigger moves up 200 px, the popover with it.
  trigger.getBoundingClientRect = () => ({ left: 1172, top: 260, right: 1278, bottom: 294, width: 106, height: 34 });
  scrolls().forEach((l) => l.fn({ target: anchor }));
  s.clock.flush();
  assert.strictEqual(panel.style.top, '260px', 'the popover stayed where it was');
  assert.strictEqual(panel.style.left, (1156 - 360 - 8) + 'px');
  s.dispatch(one(s.doc.body, 'dagi-close'), 'click');
  assert.strictEqual(panel.hidden, true);
  assert.strictEqual(scrolls().length, 0, 'a closed popover still listens to the panel');
  // Without beside, nothing listens for a scroll.
  const t = load();
  const d = await mount(t);
  t.dispatch(one(d, 'dagi-trigger'), 'click');
  assert.strictEqual(t.doc.body.all().reduce((n, e) => n + e.listeners.filter((l) => l.t === 'scroll').length, 0), 0);
});

test('beside (#740 Safari fix): the open popover is on <body>, out of the scrolling panel, and goes back on every close', async () => {
  const s = load();
  const anchor = s.doc.body.appendChild(s.doc.createElement('div'));
  anchor.getBoundingClientRect = () => ({ left: 1156, top: 64, right: 1396, bottom: 871, width: 240, height: 807 });
  const c = anchor.appendChild(s.doc.createElement('div'));
  await s.DF.init(c, { beside: anchor });
  await flush();
  const trigger = one(c, 'dagi-trigger');
  const wrap = one(c, 'dagi-filter-wrap');
  const open = () => { s.dispatch(trigger, 'click'); return one(s.doc.body, 'dagi-panel'); };
  const onBody = () => s.doc.body.children.filter((e) => e.classList.contains('dagi-panel')).length;
  let panel = open();
  assert.strictEqual(panel.parentNode, s.doc.body);
  assert.strictEqual(panel.hidden, false);
  // A click inside the moved popover (its search box, a tab) is not an outside click.
  s.dispatch(one(panel, 'dagi-search'), 'click');
  s.dispatch(one(panel, 'dagi-tab'), 'click');
  assert.strictEqual(panel.hidden, false, 'a click inside the popover closed it');
  // Escape: closed, back in the control, focus on the trigger.
  s.dispatch(one(panel, 'dagi-search'), 'keydown', { key: 'Escape' });
  assert.strictEqual(panel.hidden, true);
  assert.strictEqual(panel.parentNode, wrap, 'Escape left the popover on <body>');
  assert.strictEqual(s.doc.activeElement, trigger);
  // An outside click, a pick and the trigger itself put it back too.
  panel = open();
  s.dispatch(s.doc.body, 'click');
  assert.strictEqual(panel.hidden, true);
  assert.strictEqual(panel.parentNode, wrap, 'an outside click left the popover on <body>');
  panel = open();
  s.dispatch(one(panel, 'dagi-option'), 'click');
  assert.strictEqual(panel.parentNode, wrap, 'a pick left the popover on <body>');
  panel = open();
  s.dispatch(trigger, 'click');
  assert.strictEqual(panel.parentNode, wrap, 'the trigger left the popover on <body>');
  // The host page's teardown while it is open leaves nothing on <body>.
  panel = open();
  s.DF.release(c);
  assert.strictEqual(onBody(), 0, 'release() left the popover on <body>');
  assert.strictEqual(s.doc.listeners.length, 0, 'release() left a document listener');
  // The phone sheet stays in the control.
  const t = load({ sheet: true, touch: true });
  const a2 = t.doc.body.appendChild(t.doc.createElement('div'));
  const d = a2.appendChild(t.doc.createElement('div'));
  await t.DF.init(d, { beside: a2 });
  await flush();
  t.dispatch(one(d, 'dagi-trigger'), 'click');
  assert.strictEqual(one(d, 'dagi-panel').parentNode, one(d, 'dagi-filter-wrap'), 'the phone sheet left the control');
  assert.strictEqual(one(d, 'dagi-panel').hidden, false);
});

test('search box: debounced, matching rows shown, tabs hidden, "N more" and "no match"', async () => {
  const s = load();
  const c = await mount(s);
  s.dispatch(one(c, 'dagi-trigger'), 'click');
  const input = one(c, 'dagi-search');
  input.value = 'aar';
  s.dispatch(input, 'input');
  assert.strictEqual(shownRows(c)[0], 'All of Denmark', 'filtered before the debounce');
  s.clock.flush();
  same(shownRows(c), ['Aarhus', '8000 Aarhus C', '8200 Aarhus N']);
  assert.strictEqual(one(c, 'dagi-tabs').hidden, true);
  same(c.find('dagi-section-head').filter((h) => h.shown).map((h) => h.textContent), ['Kommune', 'Postnr']);
  type(s, c, '1051');
  const g = rowByLabel(c, '1050–1473 København K');
  assert.strictEqual(one(g, 'dagi-option-meta').textContent, 'includes 1051');
  type(s, c, 'zzz');
  same(shownRows(c), []);
  assert.strictEqual(one(c, 'dagi-empty').hidden, false);
  type(s, c, '');
  assert.strictEqual(one(c, 'dagi-tabs').hidden, false);
  assert.strictEqual(one(c, 'dagi-empty').hidden, true);
  assert.strictEqual(one(g, 'dagi-option-meta').textContent, '232 street postcodes', 'browse mode restores the meta');
});

// #1326 M2 (owner decision 4): the control's search box takes the same
// spellings as Home's Find your area: ø typed as "o", å as "a", the
// aliases Copenhagen and Kbh, and a trailing "kommune".
test('search box: the loose spelling, the aliases and "… Kommune" (#1326 M2)', async () => {
  const s = load();
  const c = await mount(s);
  s.dispatch(one(c, 'dagi-trigger'), 'click');
  type(s, c, 'Kobenhavn');
  same(shownRows(c), ['København', '1050–1473 København K', '2100 København Ø']);
  type(s, c, 'Copenhagen');
  same(shownRows(c), ['København', '1050–1473 København K', '2100 København Ø']);
  type(s, c, 'kbh');
  same(shownRows(c), ['København', '1050–1473 København K', '2100 København Ø']);
  type(s, c, 'Hjorring');
  same(shownRows(c), ['Hjørring']);
  type(s, c, 'Arhus Kommune');
  same(shownRows(c), ['Aarhus', '8000 Aarhus C', '8200 Aarhus N']);
  type(s, c, 'aar');
  same(shownRows(c), ['Aarhus', '8000 Aarhus C', '8200 Aarhus N'], 'the exact key, as before');
  type(s, c, 'zzz');
  assert.strictEqual(one(c, 'dagi-empty').hidden, false);
});

test('search box: more than 30 hits show "… N more – keep typing"', async () => {
  const areas = [];
  for (let i = 0; i < 33; i++) areas.push({ code: String(5000 + i), name: 'Odense ' + i });
  const s = load({ response: makeConfig({ layers: [{ layer: 'postnummer', param: 'postnr', areas }] }) });
  const c = await mount(s);
  s.dispatch(one(c, 'dagi-trigger'), 'click');
  type(s, c, 'odense');
  assert.strictEqual(shownRows(c).length, 30);
  const more = one(c, 'dagi-more');
  assert.strictEqual(more.hidden, false);
  assert.strictEqual(more.textContent, '… 3 more – keep typing');
});

test('pick: saved, in the URL with the other params kept, announced once, popover closed', async () => {
  const s = load({ hash: '#/nodes?tab=repeater&search=x' });
  const c = await mount(s);
  const heard = [];
  s.DF.onChange((v) => heard.push(v));
  s.dispatch(one(c, 'dagi-trigger'), 'click');
  s.dispatch(one(rowByLabel(c, 'Aarhus'), 'dagi-option-label'), 'click'); // a tap on the label bubbles to the row
  same(heard, [{ param: 'kommune', code: '0751' }]);
  assert.strictEqual(s.location.hash, '#/nodes?tab=repeater&search=x&kommune=0751');
  same(JSON.parse(s.storage['meshcore-dagi-filter']), { param: 'kommune', code: '0751' });
  assert.strictEqual(s.DF.queryString(), '&kommune=0751');
  assert.strictEqual(one(c, 'dagi-panel').hidden, true);
  assert.strictEqual(one(c, 'dagi-trigger-label').textContent, 'Kommune: Aarhus');
  sameEl(s.doc.activeElement, one(c, 'dagi-trigger'));
  assert.strictEqual(rowByLabel(c, 'Aarhus').getAttribute('aria-selected'), 'true');
  // the same pick again changes nothing
  s.dispatch(one(c, 'dagi-trigger'), 'click');
  s.dispatch(rowByLabel(c, 'Aarhus'), 'click');
  assert.strictEqual(heard.length, 1);
});

test('pick in another layer replaces the param; "All of Denmark" and ✕ clear it', async () => {
  const s = load({ hash: '#/nodes?kommune=0751' });
  s.DF.syncFromUrl(s.location.hash);
  const c = await mount(s);
  const heard = [];
  s.DF.onChange((v) => heard.push(v));
  s.dispatch(one(c, 'dagi-trigger'), 'click');
  type(s, c, '8000');
  s.dispatch(rowByLabel(c, '8000 Aarhus C'), 'click');
  assert.strictEqual(s.location.hash, '#/nodes?postnr=8000');
  s.dispatch(one(c, 'dagi-trigger'), 'click');
  s.dispatch(rowByLabel(c, 'All of Denmark'), 'click');
  assert.strictEqual(s.location.hash, '#/nodes');
  assert.strictEqual(s.DF.getSelected(), null);
  s.DF.syncFromUrl('#/nodes?dkregion=1082');
  s.location.hash = '#/nodes?dkregion=1082';
  s.dispatch(one(c, 'dagi-clear'), 'click');
  assert.strictEqual(s.location.hash, '#/nodes');
  assert.ok(!('meshcore-dagi-filter' in s.storage));
  same(heard, [{ param: 'postnr', code: '8000' }, null, { param: 'dkregion', code: '1082' }, null]);
});

test('the URL is only written on a #/ route', async () => {
  const s = load({ hash: '' });
  const c = await mount(s);
  s.dispatch(one(c, 'dagi-trigger'), 'click');
  s.dispatch(rowByLabel(c, 'Aarhus'), 'click');
  assert.strictEqual(s.location.hash, '');
  same(s.replaced, []);
});

test('keyboard: ArrowDown from the search, arrows between rows, Enter in the search picks the first hit, Escape closes', async () => {
  const s = load();
  const c = await mount(s);
  const trig = one(c, 'dagi-trigger');
  s.dispatch(trig, 'click');
  const input = one(c, 'dagi-search');
  key(s, input, 'ArrowDown');
  sameEl(s.doc.activeElement, rowByLabel(c, 'All of Denmark'));
  key(s, s.doc.activeElement, 'ArrowDown');
  sameEl(s.doc.activeElement, rowByLabel(c, 'Bornholm'));
  key(s, s.doc.activeElement, 'ArrowUp');
  key(s, s.doc.activeElement, 'ArrowUp');
  sameEl(s.doc.activeElement, input, 'ArrowUp from the first row goes back to the search');
  const esc = key(s, input, 'Escape');
  assert.ok(esc.defaultPrevented);
  assert.strictEqual(one(c, 'dagi-panel').hidden, true);
  sameEl(s.doc.activeElement, trig);
  s.dispatch(trig, 'click');
  input.value = 'hvide';
  s.dispatch(input, 'input'); // Enter before the debounce fires still sees the query
  const e = key(s, input, 'Enter');
  assert.ok(e.defaultPrevented);
  same(s.DF.getSelected(), { param: 'postnr', code: '6960' });
  s.dispatch(trig, 'click');
  key(s, one(c, 'dagi-search'), 'Enter');
  same(s.DF.getSelected(), { param: 'postnr', code: '6960' }, 'Enter in an empty search picks nothing');
});

test('keyboard: ArrowDown typed within the debounce goes to the first hit, not the old list', async () => {
  const s = load();
  const c = await mount(s);
  s.dispatch(one(c, 'dagi-trigger'), 'click');
  const input = one(c, 'dagi-search');
  input.value = 'hjoer';
  s.dispatch(input, 'input');
  key(s, input, 'ArrowDown');
  sameEl(s.doc.activeElement, rowByLabel(c, 'Hjørring'));
  assert.strictEqual(s.clock.size, 0, 'the debounce still pending');
});

test('keyboard: Enter with a value that fired no input event (autofill) still picks its first hit', async () => {
  const s = load();
  const c = await mount(s);
  s.dispatch(one(c, 'dagi-trigger'), 'click');
  one(c, 'dagi-search').value = 'vording';
  key(s, one(c, 'dagi-search'), 'Enter');
  same(s.DF.getSelected(), { param: 'kommune', code: '0390' });
});

test('an outside click closes the popover; a click inside does not', async () => {
  const s = load();
  const c = await mount(s);
  s.dispatch(one(c, 'dagi-trigger'), 'click');
  s.dispatch(one(c, 'dagi-search'), 'click');
  assert.strictEqual(one(c, 'dagi-panel').hidden, false);
  s.dispatch(s.doc.body, 'click');
  assert.strictEqual(one(c, 'dagi-panel').hidden, true);
  s.dispatch(one(c, 'dagi-trigger'), 'click');
  s.dispatch(one(c, 'dagi-trigger'), 'click');
  assert.strictEqual(one(c, 'dagi-panel').hidden, true, 'the trigger toggles');
});

test('a tab click shows that layer only', async () => {
  const s = load();
  const c = await mount(s);
  s.dispatch(one(c, 'dagi-trigger'), 'click');
  s.dispatch(one(c.find('dagi-tab')[0], 'dagi-tab-count'), 'click'); // Region, via a child
  same(shownRows(c), ['All of Denmark', 'Region Hovedstaden', 'Region Midtjylland']);
  assert.strictEqual(c.find('dagi-tab')[0].getAttribute('aria-selected'), 'true');
});

test('XSS: a hostile name is text, never markup', async () => {
  const evil = '<img src=x onerror=alert(1)>';
  const s = load({ response: makeConfig({ credit: '<b>credit</b>', layers: [{ layer: 'kommune', param: 'kommune', areas: [{ code: '0101', name: evil }] }] }) });
  const c = await mount(s);
  s.DF.syncFromUrl('#/nodes?kommune=0101');
  s.dispatch(one(c, 'dagi-trigger'), 'click');
  assert.strictEqual(one(c, 'dagi-trigger-label').textContent, 'Kommune: ' + evil);
  assert.strictEqual(one(rowByLabel(c, evil), 'dagi-option-label').textContent, evil);
  assert.strictEqual(one(c, 'dagi-credit-text').textContent, '<b>credit</b>');
  assert.ok(c.all().every((n) => !Object.prototype.hasOwnProperty.call(n, 'innerHTML')), 'innerHTML was set');
  const src = fs.readFileSync('public/dagi-filter.js', 'utf8').replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '');
  assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML/.test(src), 'an HTML sink in the source');
});

// #740 M3d: the module listens for the customizer's settings event once, at
// load, for the page's life; every other window listener is the panel's.
const SETTINGS_EVENT = 'dagi-settings-changed';
const panelCount = (win) => win.listeners.filter((l) => l.t !== SETTINGS_EVENT).length;

test('release(): document and window listeners go, the container is let go, a later init() works', async () => {
  const s = load();
  const c = await mount(s);
  s.dispatch(one(c, 'dagi-trigger'), 'click');
  assert.strictEqual(s.doc.count('click'), 1);
  assert.strictEqual(s.win.count('resize'), 1);
  s.DF.release(c);
  assert.strictEqual(s.doc.count(), 0);
  assert.strictEqual(panelCount(s.win), 0);
  assert.strictEqual(s.win.count(SETTINGS_EVENT), 1, 'the module\'s settings listener is one, for the page\'s life');
  assert.strictEqual(s.clock.size, 0, 'a pending timer outlived release()');
  // a sync after release must not touch the old DOM
  s.DF.syncFromUrl('#/nodes?kommune=0751');
  assert.strictEqual(one(c, 'dagi-trigger-label').textContent, 'Denmark: All');
  const c2 = await mount(s);
  assert.strictEqual(one(c2, 'dagi-trigger-label').textContent, 'Kommune: Aarhus');
});

test('close() drops the listeners open() added; reopening does not stack them', async () => {
  const s = load();
  const c = await mount(s);
  for (let i = 0; i < 3; i++) { s.dispatch(one(c, 'dagi-trigger'), 'click'); s.dispatch(s.doc.body, 'click'); }
  assert.strictEqual(s.doc.count(), 0);
  assert.strictEqual(panelCount(s.win), 0);
  s.dispatch(one(c, 'dagi-trigger'), 'click');
  s.dispatch(s.win, 'resize');
  assert.strictEqual(s.clock.size, 1);
  s.dispatch(s.doc.body, 'click');
  assert.strictEqual(s.clock.size, 0, 'the resize timer outlived close()');
});

test('init() on a new container releases the old one', async () => {
  const s = load();
  const a = await mount(s);
  s.dispatch(one(a, 'dagi-trigger'), 'click');
  const b = await mount(s);
  assert.strictEqual(s.doc.count(), 0);
  assert.strictEqual(one(b, 'dagi-trigger-label').textContent, 'Denmark: All');
  s.DF.syncFromUrl('#/nodes?kommune=0751');
  assert.strictEqual(one(a, 'dagi-trigger-label').textContent, 'Denmark: All', 'the old container still updated');
  assert.strictEqual(one(b, 'dagi-trigger-label').textContent, 'Kommune: Aarhus');
});

test('offChange() stops the announcements', async () => {
  const s = await loaded();
  let n = 0;
  const fn = s.DF.onChange(() => n++);
  s.DF.syncFromUrl('#/nodes?kommune=0751');
  s.DF.offChange(fn);
  s.DF.syncFromUrl('#/nodes?kommune=0860');
  assert.strictEqual(n, 1);
});

/* ---------- the hidden-count notice ---------- */

test('hiddenNotice(): none for 0, singular and plural, and says the count is the whole list', () => {
  const s = load();
  assert.strictEqual(s.DF.hiddenNotice(0), '');
  assert.strictEqual(s.DF.hiddenNotice(undefined), '');
  assert.strictEqual(s.DF.hiddenNotice(1), '1 node has no position, so no Danish-area filter can include it. The count covers all nodes, before the other filters.');
  assert.strictEqual(s.DF.hiddenNotice(18), '18 nodes have no position, so no Danish-area filter can include them. The count covers all nodes, before the other filters.');
});

/* ---------- performance ---------- */

test('perf: parsing and normalising 720 areas, and one search over them, each under 50 ms', async () => {
  const areas = [];
  for (let i = 0; i < 605; i++) areas.push({ code: String(1000 + i * 14), name: 'Ærøskøbing Østre Å ' + i });
  const kom = [];
  for (let i = 0; i < 99; i++) kom.push({ code: String(i).padStart(4, '0'), name: 'Kommune Ø' + i });
  const cfg = makeConfig({ layers: [{ layer: 'kommune', param: 'kommune', areas: kom }, { layer: 'postnummer', param: 'postnr', areas }] });
  const s = load({ response: cfg });
  let t0 = process.hrtime.bigint();
  await s.DF.ready.call(null);
  const c = await mount(s);
  const loadMs = Number(process.hrtime.bigint() - t0) / 1e6;
  s.dispatch(one(c, 'dagi-trigger'), 'click');
  t0 = process.hrtime.bigint();
  type(s, c, 'aeroesk');
  const searchMs = Number(process.hrtime.bigint() - t0) / 1e6;
  console.log(`    (load+render ${loadMs.toFixed(1)} ms, open+search ${searchMs.toFixed(1)} ms over 704 rows)`);
  assert.ok(loadMs < 50 && searchMs < 50, `load ${loadMs} ms, search ${searchMs} ms`);
});

/* ---------- wiring: router and nodes.js ---------- */

test('app.js: the router syncs DAGI links right after the region links, before init()', () => {
  const src = fs.readFileSync('public/app.js', 'utf8');
  const region = src.indexOf('RegionFilter.syncFromUrl(location.hash)');
  const dagi = src.indexOf('DagiFilter.syncFromUrl(location.hash, ');
  const init = src.indexOf('pages[basePage].init(app, routeParam)');
  assert.ok(region > 0 && dagi > region && dagi < init, `region ${region}, dagi ${dagi}, init ${init}`);
});

test('index.html: dagi-filter.js loads beside area-filter.js and before nodes.js, with __BUST__', () => {
  const html = fs.readFileSync('public/index.html', 'utf8');
  const at = (f) => html.indexOf('<script src="' + f + '?v=__BUST__"');
  assert.ok(at('dagi-filter.js') > 0, 'no script tag');
  assert.ok(at('dagi-filter.js') < at('nodes.js'));
});

function loadNodes(dagi) {
  const ctx = {
    console, Promise, JSON, String, Number, Array, Object, Map, Set, Date, Math, RegExp,
    encodeURIComponent, URLSearchParams, setTimeout, clearTimeout,
    registerPage: () => {}, location: { hash: '#/nodes' }, history: { replaceState() {} },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    document: { addEventListener() {}, removeEventListener() {}, getElementById: () => null, querySelector: () => null, querySelectorAll: () => [] },
  };
  ctx.window = ctx; // as in a browser, window is the global object
  if (dagi) ctx.DagiFilter = dagi;
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync('public/url-state.js', 'utf8'), ctx);
  vm.runInContext(fs.readFileSync('public/nodes.js', 'utf8'), ctx, { filename: 'public/nodes.js' });
  return ctx;
}

test('nodes.js: buildNodesQuery keeps the DAGI param, so a tab, search or sort rewrite does not erase it', () => {
  const w = loadNodes({ hashParam: () => 'kommune=0751' });
  assert.strictEqual(w.buildNodesQuery('all', ''), '?kommune=0751');
  assert.strictEqual(w.buildNodesQuery('repeater', 'ab c'), '?tab=repeater&search=ab%20c&kommune=0751');
  const none = loadNodes({ hashParam: () => '' });
  assert.strictEqual(none.buildNodesQuery('repeater', ''), '?tab=repeater');
  const absent = loadNodes(null);
  assert.strictEqual(absent.buildNodesQuery('all', 'x'), '?search=x', 'no DagiFilter loaded');
});

test('nodes.js: the list waits for ready(), sends queryString(), shows the notice and releases the control', () => {
  const src = fs.readFileSync('public/nodes.js', 'utf8');
  const load = src.slice(src.indexOf('async function loadNodes('), src.indexOf('// window.MC_GEO_FILTER is set asynchronously'));
  const ready = load.indexOf('await DagiFilter.ready()');
  const qs = load.indexOf('DagiFilter.queryString()');
  const first = load.indexOf("await api('/nodes?'");
  assert.ok(ready > 0 && qs > ready && first > qs, `ready ${ready}, queryString ${qs}, first request ${first}`);
  assert.ok(/data\.dagi/.test(load), 'the hidden count is not read from the response');
  const destroy = src.slice(src.indexOf('function destroy() {'), src.indexOf('let _themeRefreshHandler'));
  assert.ok(/DagiFilter\.release\(/.test(destroy) && /DagiFilter\.offChange\(/.test(destroy), 'destroy() keeps the control');
  assert.ok(/id="nodesDagiFilter"/.test(src) && /id="nodesDagiNotice"[^>]*role="status"/.test(src), 'containers missing');
});

/* ---------- #1030 M3: the Share button ---------- */

const iconOf = (b) => { assert.strictEqual(b.children.length, 1, 'one icon'); return b.children[0].children[0].getAttribute('href'); };
const SHARE_ICON = '/icons/phosphor-sprite.svg#ph-share-network';
const CHECK_ICON = '/icons/phosphor-sprite.svg#ph-check-circle';

test('Share: shown only while a checked area is selected, between the trigger and the clear button', async () => {
  const s = load();
  const c = await mount(s);
  const b = one(c, 'dagi-share');
  assert.strictEqual(b.hidden, true, 'shown with no selection');
  s.DF.syncFromUrl('#/nodes?kommune=0751');
  assert.strictEqual(b.hidden, false, 'hidden with a selection');
  const kids = one(c, 'dagi-filter-wrap').children;
  sameEl(kids[0], one(c, 'dagi-trigger'), 'first');
  sameEl(kids[1], b, 'second');
  sameEl(kids[2], one(c, 'dagi-clear'), 'third');
  s.DF.syncFromUrl('#/nodes?kommune=9999');
  assert.strictEqual(b.hidden, true, 'shown for an unknown code');
  s.DF.syncFromUrl('#/nodes?kommune=0751');
  s.dispatch(one(c, 'dagi-clear'), 'click');
  assert.strictEqual(b.hidden, true, 'shown after clear');
});

test('Share: init(c, { share: false }) never shows it, and a click on it copies nothing (#1055 M2 review N6: Live)', async () => {
  const s = load({ stored: { param: 'kommune', code: '0751' }, share: () => Promise.resolve() });
  const c = s.doc.body.appendChild(s.doc.createElement('div'));
  await s.DF.init(c, { share: false });
  await flush();
  const b = one(c, 'dagi-share');
  assert.strictEqual(b.hidden, true, 'shown with a selection');
  assert.strictEqual(one(c, 'dagi-clear').hidden, false, 'the clear button went with it');
  // Clicked while 0751 is selected, which the stub can share: only the
  // noShare guard stops the copy (review n1).
  s.dispatch(b, 'click');
  await flush();
  same(s.copied, []);
  same(s.shared, []);
  s.DF.syncFromUrl('#/live?kommune=0461');
  assert.strictEqual(b.hidden, true, 'shown after a new selection');
});

test('Share: a labelled button with the Phosphor share icon, no text', async () => {
  const s = load({ stored: { param: 'kommune', code: '0751' } });
  const c = await mount(s);
  const b = one(c, 'dagi-share');
  assert.strictEqual(b.tagName, 'BUTTON');
  assert.strictEqual(b.type, 'button');
  assert.strictEqual(b.getAttribute('aria-label'), 'Share a link to this area on the map');
  assert.strictEqual(b.getAttribute('title'), 'Share a link to this area on the map');
  assert.strictEqual(b.textContent, '');
  assert.strictEqual(iconOf(b), SHARE_ICON);
  const st = one(c, 'dagi-share-status');
  assert.strictEqual(st.getAttribute('role'), 'status');
  assert.ok(st.classList.contains('sr-only'));
});

test('Share on desktop: copies /p?kommune=, swaps to a check for 1.5 s and says so', async () => {
  const s = load({ stored: { param: 'kommune', code: '0751' }, share: () => Promise.resolve() });
  const c = await mount(s);
  const b = one(c, 'dagi-share');
  const e = s.dispatch(b, 'click');
  assert.ok(e.stopped, 'the click reaches the document (would close/open the picker)');
  same(s.copied, ['https://mesh.example/p?kommune=0751']);
  same(s.shared, [], 'the share sheet opened on desktop');
  assert.strictEqual(iconOf(b), CHECK_ICON);
  assert.strictEqual(one(c, 'dagi-share-status').textContent, 'Link copied');
  assert.strictEqual(s.clock.delays[s.clock.delays.length - 1], 1500);
  s.clock.flush();
  assert.strictEqual(iconOf(b), SHARE_ICON);
  assert.strictEqual(one(c, 'dagi-share-status').textContent, '');
});

test('Share: each previewed layer gets its /p key', async () => {
  for (const [q, want] of [['landsdel=218546', '/p?landsdel=218546'], ['dkregion=1082', '/p?dkregion=1082'], ['postnr=8000', '/p?postnr=8000']]) {
    const s = load({ hash: '#/map?' + q });
    s.DF.syncFromUrl('#/map?' + q);
    const c = await mount(s);
    s.dispatch(one(c, 'dagi-share'), 'click');
    same(s.copied, ['https://mesh.example' + want], q);
  }
});

test('Share (#1030 M4): a postnummer is previewed like any area, with the one tooltip', async () => {
  const s = load({ stored: { param: 'kommune', code: '0751' } });
  const c = await mount(s);
  const b = one(c, 'dagi-share');
  s.DF.syncFromUrl('#/nodes?postnr=8000');
  assert.strictEqual(b.hidden, false);
  assert.strictEqual(b.getAttribute('title'), 'Share a link to this area on the map');
  s.dispatch(b, 'click');
  same(s.copied, ['https://mesh.example/p?postnr=8000']);
  s.DF.syncFromUrl('#/nodes?kommune=0751');
  assert.strictEqual(b.getAttribute('title'), 'Share a link to this area on the map');
});

test('Share: share.areas off, or the viewer switch off, copies the plain map link', async () => {
  for (const o of [{ shareCfg: null }, { shareCfg: { nodes: true } }, { siteConfig: { terrain: { shareLinks: false } } }]) {
    const s = load(Object.assign({ stored: { param: 'kommune', code: '0751' } }, o));
    const c = await mount(s);
    s.dispatch(one(c, 'dagi-share'), 'click');
    same(s.copied, ['https://mesh.example/#/map?kommune=0751'], JSON.stringify(o));
  }
});

test('Share: the link is read at click time, not at render', async () => {
  const s = load({ stored: { param: 'kommune', code: '0751' }, shareCfg: null });
  const c = await mount(s);
  s.win.MC_SHARE_CFG = { areas: true };
  s.dispatch(one(c, 'dagi-share'), 'click');
  same(s.copied, ['https://mesh.example/p?kommune=0751']);
});

test('Share on a touch device with navigator.share: the share sheet, not a copy', async () => {
  const s = load({ stored: { param: 'kommune', code: '0751' }, touch: true, share: () => Promise.resolve() });
  const c = await mount(s);
  s.dispatch(one(c, 'dagi-share'), 'click');
  await flush();
  same(s.shared, [{ title: 'Kommune: Aarhus', url: 'https://mesh.example/p?kommune=0751' }]);
  same(s.copied, []);
  assert.strictEqual(iconOf(one(c, 'dagi-share')), SHARE_ICON, 'a check after the share sheet');
});

test('Share on touch: a cancelled sheet (AbortError) does nothing; any other failure copies', async () => {
  const abort = load({ stored: { param: 'kommune', code: '0751' }, touch: true,
    share: () => Promise.reject(Object.assign(new Error('x'), { name: 'AbortError' })) });
  let c = await mount(abort);
  abort.dispatch(one(c, 'dagi-share'), 'click');
  await flush();
  same(abort.copied, [], 'AbortError copied');
  for (const share of [() => Promise.reject(Object.assign(new Error('x'), { name: 'NotAllowedError' })), () => { throw new TypeError('bad'); }]) {
    const s = load({ stored: { param: 'kommune', code: '0751' }, touch: true, share });
    c = await mount(s);
    s.dispatch(one(c, 'dagi-share'), 'click');
    await flush();
    same(s.copied, ['https://mesh.example/p?kommune=0751']);
    assert.strictEqual(iconOf(one(c, 'dagi-share')), CHECK_ICON);
  }
});

test('Share on touch without navigator.share copies', async () => {
  const s = load({ stored: { param: 'kommune', code: '0751' }, touch: true });
  const c = await mount(s);
  s.dispatch(one(c, 'dagi-share'), 'click');
  same(s.copied, ['https://mesh.example/p?kommune=0751']);
});

test('Share: a failed copy shows no check', async () => {
  const s = load({ stored: { param: 'kommune', code: '0751' }, copyFails: true });
  const c = await mount(s);
  s.dispatch(one(c, 'dagi-share'), 'click');
  assert.strictEqual(s.copied.length, 1);
  assert.strictEqual(iconOf(one(c, 'dagi-share')), SHARE_ICON);
  assert.strictEqual(one(c, 'dagi-share-status').textContent, '');
});

/* ---------- #1039 M1: entryFor and shareOrCopy, for Home's Find your area ---------- */

test('#1039 entryFor: any code to its entry without touching the selection; a member gives its group', async () => {
  const s = load({ stored: { param: 'kommune', code: '0751' } });
  assert.strictEqual(s.DF.entryFor({ param: 'postnr', code: '8000' }), null, 'null before the config');
  await s.DF.enabled();
  same(s.DF.entryFor({ param: 'postnr', code: '8000' }),
    { layer: 'postnummer', param: 'postnr', code: '8000', name: 'Aarhus C', label: '8000 Aarhus C', title: 'Postnr', codes: null });
  const g = s.DF.entryFor({ param: 'postnr', code: '1200' });
  assert.strictEqual(g.code, '1050', 'a street-postcode member gives its group key');
  assert.ok(g.label.startsWith('1050–') && g.label.endsWith(' København K'), g.label);
  assert.ok(Array.isArray(g.codes) && g.codes.includes('1200'));
  assert.strictEqual(s.DF.entryFor({ param: 'postnr', code: '9999' }), null);
  assert.strictEqual(s.DF.entryFor({ param: 'nope', code: '8000' }), null);
  assert.strictEqual(s.DF.entryFor(null), null);
  same(s.DF.getSelected(), { param: 'kommune', code: '0751' }, 'the selection is untouched');
  same(JSON.parse(s.storage['meshcore-dagi-filter']), { param: 'kommune', code: '0751' }, 'the storage is untouched');
  same(s.replaced, [], 'the URL is untouched');
});

test('#1039 shareOrCopy: copies with a callback on desktop; touch with navigator.share opens the sheet', async () => {
  const s = load();
  let ok = 0;
  s.DF.shareOrCopy('https://mesh.example/p?postnr=8000', '8000 Aarhus C', () => { ok++; });
  same(s.copied, ['https://mesh.example/p?postnr=8000']);
  assert.strictEqual(ok, 1);
  const t = load({ touch: true, share: () => Promise.resolve() });
  t.DF.shareOrCopy('https://mesh.example/p?postnr=8000', '8000 Aarhus C', () => { ok++; });
  await flush();
  same(t.shared, [{ title: '8000 Aarhus C', url: 'https://mesh.example/p?postnr=8000' }]);
  same(t.copied, []);
  const f = load({ touch: true, share: () => Promise.reject(new Error('no')) });
  f.DF.shareOrCopy('https://mesh.example/p?postnr=8000', 'x', null);
  await flush();
  same(f.copied, ['https://mesh.example/p?postnr=8000'], 'a failed sheet copies');
});

/* ---------- run ---------- */

(async () => {
  console.log('\n=== dagi-filter.js (#740 M3a) ===');
  for (const [name, fn] of queue) {
    try { await fn(); passed++; console.log(`  ✓ ${name}`); }
    catch (e) { failed++; console.error(`  ✗ ${name}: ${e.message}`); }
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
