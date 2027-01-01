/* test-issue-2069-link-area.js
 * #2069 — an area that comes from a link filters only the page the link
 * opens and is never saved; only a choice in the control is remembered.
 *
 * Unit tests for the real public/dagi-filter.js and public/region-filter.js
 * in vm sandboxes. `go(hash)` is the router: the hash changes, then the
 * filter's syncFromUrl (app.js navigate()). One test per row of the PR's
 * table: a tap on a place, a shared link opened cold, a reload and
 * Back/Forward on the linked page, going on from the menu, a detail page and
 * Back, a change or a clear in the control, two tabs, a link to the saved
 * area, an unknown code, the control switched off; then kiosk and Digest
 * links as before, and the same rule for ?region=.
 *
 * Run: node test-issue-2069-link-area.js
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const vm = require('vm');

const read = (f) => fs.readFileSync(__dirname + '/' + f, 'utf8');
let passed = 0, failed = 0;
const queue = [];
function test(name, fn) { queue.push({ name, fn }); }
function section(title) { queue.push({ title }); }
const same = (a, b, msg) => assert.deepStrictEqual(JSON.parse(JSON.stringify(a)), b, msg);

// Two kommuner and one postnummer.
const CONFIG = { enabled: true, layers: [
  { layer: 'kommune', param: 'kommune', areas: [{ code: '0751', name: 'Aarhus' }, { code: '0860', name: 'Hjørring' }] },
  { layer: 'postnummer', param: 'postnr', areas: [{ code: '2765', name: 'Smørum' }] },
] };
const LS = 'meshcore-dagi-filter';

/* The real dagi-filter.js. `storage` may be shared by two loads (two tabs
 * of one browser). `writes` logs every storage write. */
function loadDagi(opts) {
  opts = opts || {};
  const storage = opts.storage || {};
  if (opts.stored !== undefined) storage[LS] = JSON.stringify(opts.stored);
  const writes = [];
  const location = { hash: opts.hash || '' };
  const ctx = {
    console, Promise, JSON, String, Number, Array, Object, encodeURIComponent, decodeURIComponent, URLSearchParams,
    localStorage: {
      getItem: (k) => (k in storage ? storage[k] : null),
      setItem: (k, v) => { if (k === LS) writes.push(['set', JSON.parse(v)]); storage[k] = String(v); },
      removeItem: (k) => { if (k === LS) writes.push(['remove']); delete storage[k]; },
    },
    fetch: () => Promise.resolve({ ok: true, json: () => Promise.resolve(CONFIG) }),
    document: {},
    setTimeout, clearTimeout,
  };
  const events = {};
  ctx.window = { location, history: { state: null, replaceState(_s, _t, url) { location.hash = url; } },
    addEventListener: (type, fn) => { events[type] = fn; } };
  if (opts.controlOff) ctx.window.SITE_CONFIG = { dagi: { showControl: false } };
  vm.createContext(ctx);
  vm.runInContext(read('public/url-state.js'), ctx);
  ctx.window.URLState = ctx.URLState || ctx.window.URLState;
  vm.runInContext(read('public/dagi-filter.js'), ctx);
  const DF = ctx.window.DagiFilter;
  const go = (h, keep, options) => { location.hash = h; return DF.syncFromUrl(h, keep, options); };
  const saved = () => (LS in storage ? JSON.parse(storage[LS]) : null);
  // The customizer's showControl switch (customize-v2.js fires the event).
  const showControl = (on) => { ctx.window.SITE_CONFIG = { dagi: { showControl: on } }; events['dagi-settings-changed'](); };
  return { DF, location, storage, writes, go, saved, showControl };
}

const P2765 = { param: 'postnr', code: '2765' };
const AARHUS = { param: 'kommune', code: '0751' };
const HJORRING = { param: 'kommune', code: '0860' };

section('=== #2069 DAGI: a link filters its page, is never saved ===');

test('a tap on a place (nothing saved): the list is filtered, nothing is written', async () => {
  const s = loadDagi({ hash: '#/nodes/abc' });
  s.go('#/nodes/abc');
  assert.strictEqual(s.go('#/nodes?postnr=2765'), true);
  same(s.DF.getSelected(), P2765);
  await s.DF.ready();
  assert.strictEqual(s.DF.queryString(), '&postnr=2765', 'the page is filtered by the link');
  same(s.writes, [], 'opening the link wrote to the storage');
  assert.strictEqual(s.saved(), null);
});

test('a shared link opened cold, over a saved area: the link filters, the saved area stays', async () => {
  const s = loadDagi({ stored: AARHUS, hash: '#/live?postnr=2765' });
  s.go('#/live?postnr=2765');
  same(s.DF.getSelected(), P2765);
  await s.DF.ready();
  assert.strictEqual(s.DF.queryString(), '&postnr=2765');
  same(s.saved(), AARHUS, 'the saved area was replaced');
  same(s.writes, []);
});

test('a reload of the linked page keeps the link\'s area (it is in the URL), still unsaved', async () => {
  const storage = {};
  const first = loadDagi({ storage, stored: AARHUS, hash: '#/packets?postnr=2765' });
  first.go('#/packets?postnr=2765');
  const again = loadDagi({ storage, hash: '#/packets?postnr=2765' });
  again.go('#/packets?postnr=2765');
  same(again.DF.getSelected(), P2765);
  same(again.saved(), AARHUS);
  same(again.writes, []);
});

test('Back and Forward to the linked page: the link\'s area again, the saved one between', () => {
  const s = loadDagi({ stored: AARHUS });
  s.go('#/nodes?postnr=2765');
  s.go('#/live');
  same(s.DF.getSelected(), AARHUS, 'the menu link did not bring the saved area back');
  s.go('#/nodes?postnr=2765'); // Back
  same(s.DF.getSelected(), P2765);
  s.go('#/live'); // Forward
  same(s.DF.getSelected(), AARHUS);
  same(s.writes, []);
});

test('going on from the menu: the link\'s area is gone; with nothing saved, nothing is selected', () => {
  const s = loadDagi();
  s.go('#/nodes?postnr=2765');
  for (const h of ['#/live', '#/packets', '#/map']) {
    s.go(h);
    assert.strictEqual(s.DF.getSelected(), null, h + ' kept the link\'s area');
    assert.strictEqual(s.DF.hashParam(), '', h + ' would write the link\'s area into its hash');
  }
  assert.strictEqual(s.saved(), null);
});

test('going on from the menu: the reader\'s own saved area is back, and Live writes that one', () => {
  const s = loadDagi({ stored: HJORRING });
  s.go('#/nodes?postnr=2765');
  assert.strictEqual(s.go('#/live'), true, 'the change back was not announced');
  same(s.DF.getSelected(), HJORRING);
  s.DF.writeHash(); // Live's init()
  assert.strictEqual(s.location.hash, '#/live?kommune=0860');
});

test('a detail page from the filtered list keeps the area while its URL has it; Back restores the list', () => {
  const s = loadDagi({ stored: AARHUS });
  s.go('#/packets?postnr=2765');
  s.go('#/packets/abcd?postnr=2765'); // the page's own URL builder keeps it
  same(s.DF.getSelected(), P2765);
  s.go('#/nodes/abc'); // a detail URL without the area: the saved one
  same(s.DF.getSelected(), AARHUS);
  s.go('#/packets/abcd?postnr=2765'); // Back
  same(s.DF.getSelected(), P2765);
  same(s.saved(), AARHUS);
});

test('a change in the control on the linked page is a choice: saved, and kept from the menu', async () => {
  const s = loadDagi({ stored: AARHUS });
  s.go('#/nodes?postnr=2765');
  await s.DF.enabled();
  assert.strictEqual(s.DF.select(HJORRING), true);
  same(s.saved(), HJORRING);
  assert.strictEqual(s.location.hash, '#/nodes?kommune=0860');
  s.go('#/live');
  same(s.DF.getSelected(), HJORRING);
});

test('a clear in the control on the linked page is a choice: the saved area is removed', async () => {
  const s = loadDagi({ stored: AARHUS });
  s.go('#/nodes?postnr=2765');
  await s.DF.enabled();
  assert.strictEqual(s.DF.clear(), true);
  assert.strictEqual(s.saved(), null);
  assert.strictEqual(s.location.hash, '#/nodes');
  s.go('#/live');
  assert.strictEqual(s.DF.getSelected(), null);
});

test('picking the area the link already shows is a choice too: saved', async () => {
  const s = loadDagi({ stored: AARHUS });
  s.go('#/nodes?postnr=2765');
  await s.DF.enabled();
  assert.strictEqual(s.DF.select(P2765), false, 'the selection did not change');
  same(s.saved(), P2765);
  s.go('#/live');
  same(s.DF.getSelected(), P2765);
});

test('clear() with nothing selected changes nothing; with the control off it does nothing', async () => {
  const s = loadDagi();
  await s.DF.enabled();
  assert.strictEqual(s.DF.clear(), false);
  same(s.writes, []);
  const off = loadDagi({ stored: AARHUS, controlOff: true });
  await off.DF.enabled();
  assert.strictEqual(off.DF.clear(), false);
  same(off.saved(), AARHUS);
});

test('two tabs: a link in one tab writes nothing the other reads; the other tab\'s pick is what the first goes back to', async () => {
  const storage = {};
  const a = loadDagi({ storage, stored: AARHUS });
  const b = loadDagi({ storage });
  b.go('#/live');
  a.go('#/nodes?postnr=2765');
  same(JSON.parse(storage[LS]), AARHUS, 'tab A\'s link reached the shared storage');
  await b.DF.enabled();
  b.DF.select(HJORRING);
  a.go('#/live');
  same(a.DF.getSelected(), HJORRING);
});

test('a link to the saved area: the same area, and it is still there from the menu', () => {
  const s = loadDagi({ stored: P2765 });
  s.go('#/nodes?postnr=2765');
  same(s.DF.getSelected(), P2765);
  s.go('#/live');
  same(s.DF.getSelected(), P2765);
  same(s.saved(), P2765);
});

test('an unknown code: nothing is filtered, the param leaves the URL, the saved area survives', async () => {
  const s = loadDagi({ stored: AARHUS });
  s.go('#/nodes?tab=repeater&kommune=9999');
  await s.DF.ready();
  assert.strictEqual(s.DF.getSelected(), null);
  assert.strictEqual(s.DF.queryString(), '');
  assert.strictEqual(s.location.hash, '#/nodes?tab=repeater');
  same(s.saved(), AARHUS, 'an unknown link code wiped the saved area');
  s.go('#/live');
  same(s.DF.getSelected(), AARHUS);
});

test('the control switched off: the link is stripped and ignored, nothing written', async () => {
  const s = loadDagi({ stored: AARHUS, controlOff: true });
  s.go('#/nodes?postnr=2765');
  assert.strictEqual(s.DF.getSelected(), null);
  assert.strictEqual(s.location.hash, '#/nodes');
  same(s.writes, []);
  same(s.saved(), AARHUS);
});

test('the control turned on again after a link: the saved area comes back (the link left the URL with the control)', async () => {
  // Off while the link opened: its param was stripped and ignored.
  const s = loadDagi({ stored: AARHUS, controlOff: true });
  s.go('#/live?postnr=2765');
  s.showControl(true);
  same(s.DF.getSelected(), AARHUS, 'turned on after an ignored link');
  // On while the link opened, then off (the param leaves the URL) and on.
  const t = loadDagi({ stored: AARHUS });
  t.go('#/map?postnr=2765');
  same(t.DF.getSelected(), P2765);
  t.showControl(false);
  assert.strictEqual(t.location.hash, '#/map');
  t.showControl(true);
  same(t.DF.getSelected(), AARHUS, 'turned off and on again on a linked page');
  same(t.saved(), AARHUS);
  // A Digest link keeps areaMode=link in the URL, so it still owns its area: none.
  const d = loadDagi({ stored: AARHUS });
  d.go('#/tools/network-digest?areaMode=link&postnr=2765', undefined, { linkOnly: true });
  d.showControl(false);
  d.showControl(true);
  assert.strictEqual(d.DF.getSelected(), null, 'a Digest link took the saved area');
});

test('Home\'s own ?postnr= is not the filter; Home\'s ?kommune= link filters and is not saved', () => {
  const s = loadDagi({ stored: HJORRING });
  assert.strictEqual(s.go('#/home?postnr=8000', 'postnr'), false);
  same(s.DF.getSelected(), HJORRING);
  s.go('#/home?postnr=8000&kommune=0751', 'postnr');
  same(s.DF.getSelected(), AARHUS);
  same(s.saved(), HJORRING);
  assert.ok(/postnr=8000/.test(s.location.hash), s.location.hash);
});

test('kiosk and Digest links work as before', async () => {
  const s = loadDagi({ stored: AARHUS });
  s.go('#/live?kiosk=1&kommune=0860');
  same(s.DF.getSelected(), HJORRING);
  s.go('#/map');
  same(s.DF.getSelected(), AARHUS);
  s.go('#/tools/network-digest?areaMode=link', undefined, { linkOnly: true });
  assert.strictEqual(s.DF.getSelected(), null, 'a Digest link with no area owns "no area"');
  s.go('#/tools/network-digest?areaMode=link&postnr=2765', undefined, { linkOnly: true });
  same(s.DF.getSelected(), P2765);
  s.go('#/packets');
  same(s.DF.getSelected(), AARHUS);
  same(s.writes, []);
});

/* ---------- ?region= ---------- */

const REGIONS = { SJC: 'San Jose', SFO: 'San Francisco', OAK: 'Oakland', MRY: 'Monterey' };
const RLS = 'meshcore-region-filter';
function loadRegion(opts) {
  opts = opts || {};
  const store = opts.store || {};
  if (opts.stored) store[RLS] = JSON.stringify(opts.stored);
  const writes = [];
  const session = {};
  const ctx = {
    document: { addEventListener() {}, removeEventListener() {} },
    location: { hash: opts.hash || '' },
    history: {
      state: null,
      replaceState(state, _t, url) { ctx.history.state = state == null ? null : JSON.parse(JSON.stringify(state)); if (url !== undefined) ctx.location.hash = url; },
    },
    URLSearchParams,
    localStorage: {
      getItem: (k) => (k in store ? store[k] : null),
      setItem: (k, v) => { if (k === RLS) writes.push(['set', JSON.parse(v)]); store[k] = String(v); },
      removeItem: (k) => { if (k === RLS) writes.push(['remove']); delete store[k]; },
    },
    sessionStorage: {
      getItem: (k) => (k in session ? session[k] : null),
      setItem: (k, v) => { session[k] = String(v); },
      removeItem: (k) => { delete session[k]; },
    },
    fetch: async (u) => ({ json: async () => (/groups/.test(u) ? [] : REGIONS) }),
    escapeHtml: (s) => String(s),
    console, setTimeout, clearTimeout,
  };
  ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(read('public/region-filter.js'), ctx);
  vm.runInContext(read('public/url-state.js'), ctx);
  const RF = ctx.RegionFilter;
  const calls = [];
  RF.onChange((sel) => calls.push(sel ? Array.from(sel) : null));
  // A new history entry each time, as a link or a menu tap makes.
  const go = (h) => { ctx.location.hash = h; ctx.history.state = null; return RF.syncFromUrl(h); };
  const container = { innerHTML: '', style: {}, onclick: null, querySelector: () => null, contains: () => true };
  const saved = () => (RLS in store ? JSON.parse(store[RLS]) : null);
  return { RF, store, writes, calls, ctx, go, container, saved };
}
const click = (container, code) => container.onclick({ target: { closest: () => ({ dataset: { region: code } }) } });

section('\n=== #2069 ?region=: the same rule ===');

test('a region link over a saved region: the link filters, the saved one stays', () => {
  const t = loadRegion({ stored: ['SFO'] });
  assert.strictEqual(t.go('#/packets?region=SJC'), true);
  same(t.RF.getSelected(), ['SJC']);
  same(t.saved(), ['SFO']);
  same(t.writes, []);
});

test('going on from the menu brings the saved region back, once announced', () => {
  const t = loadRegion({ stored: ['SFO'] });
  t.go('#/packets?region=SJC');
  assert.strictEqual(t.go('#/live'), true);
  same(t.RF.getSelected(), ['SFO']);
  same(t.calls, [['SJC'], ['SFO']]);
  const n = loadRegion();
  n.go('#/packets?region=SJC');
  n.go('#/live');
  assert.strictEqual(n.RF.getSelected(), null);
});

test('?region=All over a saved region: all regions on that page, the saved one kept', () => {
  const t = loadRegion({ stored: ['SFO'] });
  t.go('#/nodes?region=All');
  assert.strictEqual(t.RF.getSelected(), null);
  same(t.saved(), ['SFO']);
  t.go('#/live');
  same(t.RF.getSelected(), ['SFO']);
});

test('a reload of the linked page keeps the link\'s region, still unsaved', () => {
  const store = {};
  loadRegion({ store, stored: ['SFO'] }).go('#/packets?region=SJC');
  const t = loadRegion({ store });
  t.go('#/packets?region=SJC');
  same(t.RF.getSelected(), ['SJC']);
  same(t.saved(), ['SFO']);
});

test('a link to the saved region changes nothing and is still there from the menu', () => {
  const t = loadRegion({ stored: ['SJC'] });
  assert.strictEqual(t.go('#/packets?region=SJC'), false);
  t.go('#/live');
  same(t.RF.getSelected(), ['SJC']);
});

test('a pick in the control on the linked page is a choice: saved and kept from the menu', async () => {
  const t = loadRegion({ stored: ['SFO'] });
  t.go('#/packets?region=SJC');
  await t.RF.init(t.container);
  click(t.container, 'OAK');
  same(t.saved(), ['SJC', 'OAK']);
  t.go('#/live');
  same(t.RF.getSelected(), ['SJC', 'OAK']);
});

test('regions load while a link is shown: unknown link codes leave it, the saved region is not touched', async () => {
  const t = loadRegion({ stored: ['SFO'] });
  t.go('#/packets?region=SJC,XXX');
  await t.RF.init(t.container);
  same(t.RF.getSelected(), ['SJC']);
  same(t.saved(), ['SFO']);
  const u = loadRegion({ stored: ['SFO'] });
  u.go('#/packets?region=XXX');
  await u.RF.init(u.container);
  assert.strictEqual(u.RF.getSelected(), null, 'only unknown codes: all regions on this page');
  same(u.saved(), ['SFO']);
  u.go('#/live');
  same(u.RF.getSelected(), ['SFO']);
});

test('#556 kept: after a choice, Back to an older link\'s entry shows the saved choice, also over a newer link', async () => {
  const t = loadRegion({ stored: ['SFO'] });
  await t.RF.init(t.container);
  t.go('#/nodes?region=SJC');
  const older = JSON.parse(JSON.stringify(t.ctx.history.state));
  t.go('#/channels');
  click(t.container, 'OAK');
  click(t.container, 'SFO');
  same(t.saved(), ['OAK']);
  t.go('#/packets?region=MRY');
  same(t.RF.getSelected(), ['MRY'], 'a new link on a new entry still filters');
  t.ctx.location.hash = '#/nodes?region=SJC';
  t.ctx.history.state = older; // Back
  assert.strictEqual(t.RF.syncFromUrl(t.ctx.location.hash), true);
  same(t.RF.getSelected(), ['OAK']);
  same(t.saved(), ['OAK']);
});

(async () => {
  for (const t of queue) {
    if (t.title) { console.log(t.title); continue; }
    try { await t.fn(); passed++; console.log('  ✓ ' + t.name); }
    catch (e) { failed++; console.error('  ✗ ' + t.name + ': ' + e.message); }
  }
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})();
