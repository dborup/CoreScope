/**
 * #1033 item 4 — the region dropdown's checkboxes toggle.
 *
 * In dropdown mode (more than 4 regions, or a page that forces it) every
 * region is a real checkbox:
 *   - with all regions selected every box is ticked, so unticking one keeps
 *     all the others (it used to select ONLY the unticked region);
 *   - after that each click ticks or unticks that one code;
 *   - unticking the last code, or ticking every code, is all regions;
 *   - "All" selects all regions; each row's "Only this" selects one;
 *   - a change keeps the menu open: the checks, the trigger label and the
 *     quick picks are updated in place instead of a full re-render, which
 *     rebuilt the menu hidden;
 *   - syncUrlRegion({ add: true }) (Channels) adds ?region= to a hash that
 *     has none; a plain sync only follows one that is already there.
 *   - a change does not move the open menu on the screen, even when the
 *     page re-lays out around its trigger (G1);
 *   - Channels puts the selection in ?region= when its region load ends,
 *     but not after the user has left Channels (G2, real channels.js in
 *     the #314 harness).
 * The pill bar (4 regions or fewer) keeps its gesture: from All, a pill
 * click selects that region only.
 *
 * Runs the real public/region-filter.js in a vm sandbox with a small DOM
 * stand-in for the container.
 *
 * Usage: node test-issue-1033-region-toggle.js
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const vm = require('vm');

let passed = 0, failed = 0;
const queue = [];
function test(name, fn) { queue.push({ name, fn }); }

const SIX = { AAR: 'Aarhus', CPH: 'Copenhagen', BLL: 'Billund', AAL: 'Aalborg', EBJ: 'Esbjerg', ODE: 'Odense' };
const FOUR = { SJC: 'San Jose', SFO: 'San Francisco', OAK: 'Oakland', MRY: 'Monterey' };
const CODES = Object.keys(SIX);

const escapeHtml = (s) => String(s)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
const unescape = (s) => s.replace(/&quot;/g, '"').replace(/&#39;/g, "'")
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

// The container stand-in parses the markup the component writes into the
// few elements it touches: the trigger, the menu, its checkboxes and the
// quick-pick buttons. Writing innerHTML builds fresh elements, as a browser
// does, so a full re-render is visible as new objects (and a hidden menu).
function makeContainer() {
  const classes = new Set();
  const c = {
    style: {}, onclick: null, renders: 0,
    classList: {
      add: (x) => classes.add(x), remove: (x) => classes.delete(x),
      contains: (x) => classes.has(x),
    },
    _html: '',
    get innerHTML() { return this._html; },
    set innerHTML(v) { this._html = v; this.renders++; build(this, v); },
    querySelector(sel) {
      if (sel === '.region-dropdown-menu') return this._menu || null;
      if (sel === '.region-dropdown-trigger') return this._trigger || null;
      return null;
    },
    querySelectorAll(sel) {
      if (sel === '[data-region-group]') return this._picks || [];
      return [];
    },
    contains(el) { return !!el && el === this._menu; },
  };
  return c;
}

function build(c, html) {
  c._trigger = null; c._menu = null; c._picks = [];
  const trig = html.match(/<button class="region-dropdown-trigger"[^>]*>([^<]*)<\/button>/);
  if (trig) {
    c._trigger = { textContent: unescape(trig[1]), setAttribute() {}, onclick: null };
    const inputs = [];
    const re = /<input type="checkbox" data-region="([^"]*)"( checked)?>/g;
    let m;
    while ((m = re.exec(html))) inputs.push({ dataset: { region: unescape(m[1]) }, checked: !!m[2] });
    c._menu = {
      hidden: /class="region-dropdown-menu"[^>]* hidden/.test(html),
      onchange: null, inputs,
      querySelectorAll: (sel) => (sel === 'input[data-region]' ? inputs : []),
    };
  }
  const pre = /data-region-group="(\d+)" aria-pressed="(true|false)"/g;
  let p;
  while ((p = pre.exec(html))) {
    const attrs = { 'aria-pressed': p[2] };
    const cls = new Set();
    c._picks.push({
      dataset: { regionGroup: p[1] }, attrs,
      setAttribute: (k, v) => { attrs[k] = v; },
      classList: { toggle: (x, on) => { if (on) cls.add(x); else cls.delete(x); } },
    });
  }
}

function load(opts) {
  opts = opts || {};
  const store = {};
  if (opts.stored) store['meshcore-region-filter'] = JSON.stringify(opts.stored);
  const regions = opts.regions || SIX;
  const groups = opts.groups || [];
  const ctx = {
    addEventListener() {}, removeEventListener() {},
    document: { addEventListener() {}, removeEventListener() {}, documentElement: {} },
    getComputedStyle: () => ({ getPropertyValue: () => '8' }),
    location: { hash: opts.hash || '' },
    history: { state: null, replaceState(s, t, url) { ctx.history.state = s; if (url != null) ctx.location.hash = url; } },
    URLSearchParams,
    localStorage: {
      getItem: (k) => (k in store ? store[k] : null),
      setItem: (k, v) => { store[k] = String(v); },
      removeItem: (k) => { delete store[k]; },
    },
    sessionStorage: { getItem: () => null, setItem() {} },
    fetch: async (url) => ({ json: async () => (String(url).indexOf('/groups') >= 0 ? groups : regions) }),
    escapeHtml, console, setTimeout, clearTimeout,
  };
  ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(__dirname + '/public/url-state.js', 'utf8'), ctx, { filename: 'url-state.js' });
  vm.runInContext(fs.readFileSync(__dirname + '/public/region-filter.js', 'utf8'), ctx, { filename: 'region-filter.js' });
  const RF = ctx.RegionFilter;
  const calls = [];
  RF.onChange((s) => calls.push(s ? Array.from(s) : null));
  return { RF, store, calls, ctx, container: makeContainer() };
}

// A checkbox click as the browser delivers it: the box flips itself, then
// change bubbles to the menu.
function tick(c, code) {
  const input = c._menu.inputs.find((i) => i.dataset.region === code);
  assert.ok(input, 'no checkbox for ' + code);
  input.checked = !input.checked;
  c._menu.onchange({ target: input });
}
function only(c, code) {
  c.onclick({ target: { closest: (sel) => (sel === '[data-region-only]' ? { dataset: { regionOnly: code } } : null) } });
}
function pill(c, code) {
  c.onclick({ target: { closest: (sel) => (sel === '[data-region]' ? { dataset: { region: code } } : null) } });
}
const sel = (RF) => { const s = RF.getSelected(); return s ? Array.from(s).sort() : null; };
const checked = (c) => c._menu.inputs.filter((i) => i.checked).map((i) => i.dataset.region).sort();
const saved = (store) => (store['meshcore-region-filter'] ? JSON.parse(store['meshcore-region-filter']).sort() : null);
const without = (code) => CODES.filter((x) => x !== code).sort();

async function openDropdown(opts) {
  const t = load(opts);
  await t.RF.init(t.container);
  assert.ok(t.container._menu, 'dropdown mode expected for 6 regions');
  t.container._menu.hidden = false; // the user opened it
  return t;
}

test('from all regions, unticking one keeps the other five', async () => {
  const t = await openDropdown();
  tick(t.container, 'AAR');
  assert.deepStrictEqual(sel(t.RF), without('AAR'));
  assert.deepStrictEqual(saved(t.store), without('AAR'));
  assert.deepStrictEqual(checked(t.container), without('AAR'), 'All and AAR unticked, the rest ticked');
  assert.strictEqual(t.container._trigger.textContent, '5 Regions ▾');
  assert.strictEqual(t.calls.length, 1, 'one change announced');
});

test('a change keeps the menu open: no re-render, the same elements', async () => {
  const t = await openDropdown();
  const menu = t.container._menu;
  const renders = t.container.renders;
  tick(t.container, 'AAR');
  tick(t.container, 'CPH');
  assert.strictEqual(t.container.renders, renders, 'the markup must not be rebuilt');
  assert.strictEqual(t.container._menu, menu);
  assert.strictEqual(menu.hidden, false, 'the menu stays open');
});

test('each later click toggles one code', async () => {
  const t = await openDropdown();
  tick(t.container, 'AAR');
  tick(t.container, 'CPH');
  assert.deepStrictEqual(sel(t.RF), ['AAL', 'BLL', 'EBJ', 'ODE']);
  tick(t.container, 'AAR');
  assert.deepStrictEqual(sel(t.RF), ['AAL', 'AAR', 'BLL', 'EBJ', 'ODE']);
  assert.deepStrictEqual(checked(t.container), ['AAL', 'AAR', 'BLL', 'EBJ', 'ODE']);
});

test('ticking the last missing code is all regions again', async () => {
  const t = await openDropdown();
  tick(t.container, 'AAR');
  tick(t.container, 'AAR');
  assert.strictEqual(t.RF.getSelected(), null);
  assert.strictEqual(saved(t.store), null);
  assert.deepStrictEqual(checked(t.container), ['__all__'].concat(CODES).sort());
  assert.strictEqual(t.container._trigger.textContent, 'All Regions ▾');
});

test('unticking the last selected code is all regions', async () => {
  const t = await openDropdown({ stored: ['AAR'] });
  tick(t.container, 'AAR');
  assert.strictEqual(t.RF.getSelected(), null);
  assert.ok(checked(t.container).indexOf('__all__') >= 0);
});

test('"Only this" selects one region and keeps the menu open', async () => {
  const t = await openDropdown();
  only(t.container, 'BLL');
  assert.deepStrictEqual(sel(t.RF), ['BLL']);
  assert.deepStrictEqual(checked(t.container), ['BLL']);
  assert.strictEqual(t.container._trigger.textContent, 'BLL ▾');
  assert.strictEqual(t.container._menu.hidden, false);
});

test('"All" selects all regions; unticking a ticked "All" changes nothing', async () => {
  const t = await openDropdown({ stored: ['AAR', 'CPH'] });
  tick(t.container, '__all__');
  assert.strictEqual(t.RF.getSelected(), null);
  assert.strictEqual(t.calls.length, 1);
  tick(t.container, '__all__'); // the box unticks itself
  assert.strictEqual(t.RF.getSelected(), null);
  assert.strictEqual(t.calls.length, 1, 'no second announcement');
  assert.ok(checked(t.container).indexOf('__all__') >= 0, 'the check is put back');
});

test('every row has an escaped "Only this" button beside its label', async () => {
  const t = load({ regions: Object.assign({ 'X"<b>': 'odd' }, SIX) });
  await t.RF.init(t.container);
  const html = t.container.innerHTML;
  assert.strictEqual((html.match(/class="region-only-btn"/g) || []).length, 7);
  assert.ok(html.indexOf('data-region-only="X&quot;&lt;b&gt;"') >= 0, 'code escaped in the attribute');
  assert.ok(!/<label[^>]*>(?:(?!<\/label>)[\s\S])*region-only-btn/.test(html), 'the button must not sit inside the label');
});

test('the URL ?region= follows each toggle', async () => {
  const t = await openDropdown({ hash: '#/channels?region=AAR,CPH' });
  t.RF.syncFromUrl(t.ctx.location.hash);
  tick(t.container, 'BLL');
  const params = new URLSearchParams(String(t.ctx.location.hash).split('?')[1] || '');
  assert.strictEqual(params.get('region'), 'AAR,CPH,BLL');
});

test('syncUrlRegion({ add: true }) adds ?region= that a plain sync leaves out', async () => {
  const t = load({ stored: ['AAR', 'CPH'], hash: '#/channels/%23test?node=Bob' });
  await t.RF.init(t.container);
  t.RF.syncUrlRegion();
  assert.strictEqual(t.ctx.location.hash, '#/channels/%23test?node=Bob', 'without add, a hash with no region is left alone');
  t.RF.syncUrlRegion({ add: true });
  const params = new URLSearchParams(String(t.ctx.location.hash).split('?')[1] || '');
  assert.strictEqual(params.get('region'), 'AAR,CPH');
  assert.strictEqual(params.get('node'), 'Bob', 'other parameters are kept');
  assert.ok(String(t.ctx.location.hash).startsWith('#/channels/%23test?'), 'route kept: ' + t.ctx.location.hash);
  const all = load({ hash: '#/channels' });
  await all.RF.init(all.container);
  all.RF.syncUrlRegion({ add: true });
  assert.strictEqual(all.ctx.location.hash, '#/channels', 'all regions adds no parameter');
});

test('quick picks follow a toggle in place', async () => {
  const t = await openDropdown({ groups: [{ name: 'West', codes: ['BLL', 'EBJ'] }] });
  only(t.container, 'BLL');
  tick(t.container, 'EBJ');
  assert.strictEqual(t.container._picks[0].attrs['aria-pressed'], 'true');
  tick(t.container, 'EBJ');
  assert.strictEqual(t.container._picks[0].attrs['aria-pressed'], 'false');
});

test('pill bar keeps its gesture: from All, a pill selects that region only', async () => {
  const t = load({ regions: FOUR });
  await t.RF.init(t.container);
  assert.ok(!t.container._menu, 'pill mode expected for 4 regions');
  pill(t.container, 'OAK');
  assert.deepStrictEqual(sel(t.RF), ['OAK']);
  pill(t.container, 'SJC');
  assert.deepStrictEqual(sel(t.RF), ['OAK', 'SJC']);
});

// #1033 G1: the menu's spot on the screen, modelled as where CSS puts it
// (100, 200) plus how far the trigger has moved plus the menu's own
// left/top offsets, as getBoundingClientRect() reports it in a browser.
function placeableMenu(t) {
  const menu = t.container._menu;
  const moved = { x: 0, y: 0 };
  menu.style = {};
  menu.getBoundingClientRect = () => ({
    left: 100 + moved.x + (parseFloat(menu.style.left) || 0),
    top: 200 + moved.y + (parseFloat(menu.style.top) || 0),
  });
  t.ctx.getComputedStyle = (el) => ({
    left: (el.style && el.style.left) || '0px',
    top: (el.style && el.style.top) || '0px',
    getPropertyValue: () => '8',
  });
  const spot = () => { const r = menu.getBoundingClientRect(); return [r.left, r.top]; };
  return { moved, spot };
}

test('an open menu stays put when a change moves its trigger (G1)', async () => {
  const t = await openDropdown();
  const m = placeableMenu(t);
  // A page listener re-lays out around the trigger: Packets shows "Clear"
  // (48 px down), Channels' right-aligned trigger narrows (32 px across).
  t.RF.onChange(() => { m.moved.x += 32; m.moved.y += 48; });
  tick(t.container, 'AAR');
  assert.deepStrictEqual(m.spot(), [100, 200], 'after a toggle');
  only(t.container, 'CPH');
  assert.deepStrictEqual(m.spot(), [100, 200], 'after "Only this"');
  assert.deepStrictEqual(sel(t.RF), ['CPH']);
});

test('a closed menu is not moved by a change (G1)', async () => {
  const t = await openDropdown();
  const m = placeableMenu(t);
  t.container._menu.hidden = true;
  t.RF.onChange(() => { m.moved.y += 48; });
  tick(t.container, 'AAR');
  assert.strictEqual(t.container._menu.style.top, undefined, 'no offset written on a closed menu');
});

// #1033 G2: Channels puts the selection in ?region= once the region list has
// loaded, but only while Channels is still the route. Driven through the
// real channels.js in the #314 harness, with a region load that the test
// finishes by hand.
const { makeHarness } = require('./test-issue-314-chscroll-listener.js');
async function settle() { for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0)); }
async function channelsWithSlowRegions() {
  const h = makeHarness();
  const syncs = [];
  let finish = null;
  h.ctx.RegionFilter.init = () => new Promise((r) => { finish = r; });
  h.ctx.RegionFilter.syncUrlRegion = (o) => syncs.push({ hash: h.ctx.location.hash, add: !!(o && o.add) });
  await h.init();
  assert.ok(finish, 'Channels asked RegionFilter to load');
  return { h, syncs, finish: async () => { finish(); await settle(); } };
}

test('Channels: a region load that ends on Channels puts the selection in the URL (G2)', async () => {
  const c = await channelsWithSlowRegions();
  c.h.ctx.location.hash = '#/channels/%23test?node=Bob';
  await c.finish();
  assert.deepStrictEqual(c.syncs, [{ hash: '#/channels/%23test?node=Bob', add: true }]);
});

test('Channels: a region load that ends after leaving Channels leaves the URL alone (G2)', async () => {
  const c = await channelsWithSlowRegions();
  c.h.page.destroy();
  c.h.navigateAway();
  for (const hash of ['#/packets', '#/channel-stats?x=1', '#/nodes/abc']) {
    c.h.ctx.location.hash = hash;
    await c.finish();
  }
  assert.deepStrictEqual(c.syncs, [], 'synced on another page: ' + JSON.stringify(c.syncs));
});

// #1903 review F2: a host can leave (release()) while init() still waits
// for the regions, e.g. Live on a slow server. The late init must not
// render into that container: render() wires window/document listeners
// (menu placement, outside click) that nothing would release.
function slowRegions(t) {
  let open;
  const gate = new Promise((r) => { open = r; });
  const fetchNow = t.ctx.fetch;
  t.ctx.fetch = async (url) => { await gate; return fetchNow(url); };
  let bound = 0;
  t.ctx.addEventListener = () => { bound++; };
  t.ctx.document.addEventListener = () => { bound++; };
  return { open, bound: () => bound };
}

test('an init that ends after release() renders and binds nothing (#1903 F2)', async () => {
  const t = load();
  const slow = slowRegions(t);
  const pending = t.RF.init(t.container, { dropdown: true });
  t.RF.release(t.container);
  slow.open();
  await pending;
  assert.strictEqual(t.container.renders, 0, 'rendered into a released container');
  assert.strictEqual(slow.bound(), 0, 'bound listeners for a released container');
});

test('an init that another page\'s init overtook renders only the new container (#1903 F2)', async () => {
  const t = load();
  const slow = slowRegions(t);
  const second = makeContainer();
  const first = t.RF.init(t.container, { dropdown: true });
  const next = t.RF.init(second);
  slow.open();
  await Promise.all([first, next]);
  assert.strictEqual(t.container.renders, 0, 'the old page\'s container was rendered');
  assert.ok(second._menu, 'the new page\'s container must render');
});

test('an init that is not overtaken still renders after a slow region load', async () => {
  const t = load();
  const slow = slowRegions(t);
  const pending = t.RF.init(t.container);
  slow.open();
  await pending;
  assert.ok(t.container._menu, 'the dropdown must render');
});

(async () => {
  for (const t of queue) {
    try { await t.fn(); passed++; console.log('  ✓ ' + t.name); }
    catch (e) { failed++; console.log('  ✗ ' + t.name + ': ' + e.message); }
  }
  console.log('\n#1033 region toggle: ' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})();
