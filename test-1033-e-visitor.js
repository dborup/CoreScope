/* #1033 E — unit tests (vm, the real files, no copies):
 *  - SiteAdmin (admin-key.js): the tab's admin state, unlocked only by a key
 *    GET /api/admin/check accepts; the key itself is never kept.
 *  - EstimatedPositions (roles.js): visitors read a neutral "Position
 *    unknown", admins the operator explanation.
 *  - AntennaClaims.currentHeight: one line naming the height's source.
 *  - Customizer: Branding, Home and GeoFilter only for an unlocked admin.
 * The node-page parts (side-pane URL, section order) are in
 * test-frontend-helpers.js and test-issue-1033-e-e2e.js.
 */
'use strict';
const vm = require('vm');
const fs = require('fs');
const assert = require('assert');

let passed = 0, failed = 0;
const pending = [];
function test(name, fn) {
  pending.push((async () => {
    try { await fn(); passed++; console.log('  ✅ ' + name); }
    catch (e) { failed++; console.log('  ❌ ' + name + ': ' + (e && e.stack || e)); }
  })());
}

const OPERATOR = 'Estimated positions are disabled by the instance operator.';

// A window with fetch, CustomEvent and an event log; admin-key.js and
// roles.js load into it as on the page (roles.js first).
function pageCtx(answer) {
  const events = [];
  const calls = [];
  const win = {
    addEventListener() {}, removeEventListener() {},
    dispatchEvent(e) { events.push(e.type); return true; },
  };
  const ctx = {
    window: win, console, Promise, URLSearchParams, JSON, Object, String, Number, Array, Math, Date, isFinite,
    CustomEvent: class CustomEvent { constructor(type, opts) { this.type = type; this.detail = opts && opts.detail; } },
    fetch(url, opts) {
      calls.push({ url, opts });
      if (url === '/api/config/client') return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ estimatedPositions: { enabled: false } }) });
      const a = typeof answer === 'function' ? answer(url, opts) : answer;
      if (a instanceof Error) return Promise.reject(a);
      return Promise.resolve({ ok: a >= 200 && a < 300, status: a, text: () => Promise.resolve(a === 200 ? '{"ok":true}' : '{"error":"unauthorized"}') });
    },
    document: {
      getElementById: () => null, querySelector: () => null, querySelectorAll: () => [], addEventListener() {},
      createElement: () => ({ style: {}, setAttribute() {}, appendChild() {} }), head: { appendChild() {} },
      documentElement: { style: { setProperty() {}, getPropertyValue: () => '' }, getAttribute: () => 'light', dataset: {} },
    },
    getComputedStyle: () => ({ getPropertyValue: () => '' }),
    location: { hash: '' }, registerPage() {}, setTimeout, clearTimeout,
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
  };
  ctx.self = win;
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync('public/roles.js', 'utf8'), ctx, { filename: 'roles.js' });
  vm.runInContext(fs.readFileSync('public/admin-key.js', 'utf8'), ctx, { filename: 'admin-key.js' });
  return { ctx, win, events, calls };
}

console.log('\n#1033 E — SiteAdmin');

test('a visitor is no admin until a key is accepted', async () => {
  const { win, events, calls } = pageCtx(200);
  assert.strictEqual(win.SiteAdmin.isAdmin(), false);
  assert.strictEqual(await win.SiteAdmin.unlock('the-right-key-1033'), true);
  assert.strictEqual(win.SiteAdmin.isAdmin(), true);
  const call = calls.find(c => c.url === '/api/admin/check');
  assert.ok(call, 'GET /api/admin/check');
  assert.strictEqual((call.opts.method || 'GET'), 'GET');
  assert.strictEqual(call.opts.headers['X-API-Key'], 'the-right-key-1033');
  assert.strictEqual(call.opts.cache, 'no-store');
  assert.deepStrictEqual(events, ['site-admin-changed']);
  win.SiteAdmin.lock();
  assert.strictEqual(win.SiteAdmin.isAdmin(), false);
  assert.deepStrictEqual(events, ['site-admin-changed', 'site-admin-changed']);
});

test('a refused key (401, 403) or a failed request leaves the visitor a visitor', async () => {
  for (const a of [401, 403, 500, new Error('offline')]) {
    const { win, events } = pageCtx(a);
    assert.strictEqual(await win.SiteAdmin.unlock('wrong'), false, String(a));
    assert.strictEqual(win.SiteAdmin.isAdmin(), false, String(a));
    assert.deepStrictEqual(events, [], String(a));
  }
  const { win, calls } = pageCtx(200);
  for (const k of ['', null, undefined]) assert.strictEqual(await win.SiteAdmin.unlock(k), false);
  assert.strictEqual(calls.filter(c => c.url === '/api/admin/check').length, 0, 'no request without a key');
});

test('the key is not kept: not on SiteAdmin, not in any global', async () => {
  const { win, ctx } = pageCtx(200);
  await win.SiteAdmin.unlock('secret-key-1033-zz');
  const seen = JSON.stringify(Object.keys(win.SiteAdmin).map(k => typeof win.SiteAdmin[k] === 'function' ? k : win.SiteAdmin[k]));
  assert.ok(!seen.includes('secret-key-1033-zz'), seen);
  for (const k of Object.keys(win)) {
    let v; try { v = JSON.stringify(win[k]); } catch (_) { continue; }
    assert.ok(!(v || '').includes('secret-key-1033-zz'), 'window.' + k);
  }
  assert.ok(!Object.keys(ctx).some(k => { try { return String(JSON.stringify(ctx[k])).includes('secret-key-1033-zz'); } catch (_) { return false; } }));
});

test('a refused key locks an unlocked tab again', async () => {
  let a = 200;
  const { win } = pageCtx(() => a);
  await win.SiteAdmin.unlock('k1-strong-1033');
  a = 401;
  assert.strictEqual(await win.SiteAdmin.unlock('k2'), false);
  assert.strictEqual(win.SiteAdmin.isAdmin(), false);
});

console.log('\n#1033 E — EstimatedPositions visitor text');

test('visitors read "Position unknown", admins the operator explanation', async () => {
  const { win } = pageCtx(200);
  const EP = win.EstimatedPositions;
  for (const where of ['node', 'path']) {
    const t = EP.disabledText(where);
    assert.ok(/^Position unknown/.test(t), where + ': ' + t);
    assert.ok(!/operator/i.test(t), where + ': ' + t);
    const h = EP.disabledHTML(where);
    assert.ok(h.includes('data-estimated-positions-disabled'), h);
    assert.ok(h.includes(t) && !h.includes('instance operator'), h);
    assert.ok(/class="text-muted estimated-positions-note"/.test(h), h);
  }
  await win.SiteAdmin.unlock('k-strong-1033');
  for (const where of ['node', 'path']) {
    assert.strictEqual(EP.disabledText(where), OPERATOR, where);
    assert.ok(EP.disabledHTML(where).includes(OPERATOR), where);
  }
  assert.strictEqual(EP.disabledMessage, OPERATOR);
  // F3: Areas, the tools and the map label use the same helper.
  assert.strictEqual(EP.disabledText('feature'), OPERATOR);
  win.SiteAdmin.lock();
  assert.strictEqual(EP.disabledText('feature'), 'Estimated positions are not shown on this site.');
});

test('F3: no page shows the operator sentence except through disabledText/disabledHTML', () => {
  const offenders = [];
  for (const f of fs.readdirSync('public').filter(n => n.endsWith('.js') && n !== 'roles.js')) {
    const src = fs.readFileSync('public/' + f, 'utf8');
    if (/EstimatedPositions\.disabled(Message|NoticeHTML)|disabled by the instance operator/.test(src)) offenders.push(f);
  }
  assert.deepStrictEqual(offenders, []);
});

test('N7: the map\'s ?estimatedNodes=1 label reads the feature text (visitor, then admin)', async () => {
  // The real showEstimatedPositionsDisabled from map.js (an IIFE closure),
  // run against the real roles.js/admin-key.js with a stub map container.
  const src = fs.readFileSync('public/map.js', 'utf8');
  const m = src.match(/\n  function showEstimatedPositionsDisabled\(\) \{[\s\S]*?\n  \}\n/);
  assert.ok(m, 'showEstimatedPositionsDisabled in map.js');
  const { win, ctx } = pageCtx(200);
  let label = null;
  ctx.map = { getContainer: () => ({ querySelector: () => label, appendChild: (e) => { label = e; } }) };
  ctx.document.createElement = () => ({ style: {} });
  vm.runInContext(m[0] + ';this.__show = showEstimatedPositionsDisabled;', ctx, { filename: 'map.js#showEstimatedPositionsDisabled' });
  ctx.__show();
  assert.strictEqual(label.className, 'mc-estimated-nodes-label');
  assert.strictEqual(label.textContent, 'Estimated positions are not shown on this site.');
  await win.SiteAdmin.unlock('k-strong-1033');
  ctx.__show();
  assert.strictEqual(label.textContent, OPERATOR);
});

test('N6: nodes.js names the phone breakpoint once, for init and selectNode', () => {
  const src = fs.readFileSync('public/nodes.js', 'utf8');
  assert.strictEqual((src.match(/innerWidth\s*<=\s*\d+/g) || []).length, 1, 'one inline breakpoint');
  assert.ok(/function isPhoneLayout\(\) \{ return window\.innerWidth <= 640; \}/.test(src));
  const body = (name) => { const i = src.indexOf('function ' + name + '('); return src.slice(i, src.indexOf('\n  }\n', i)); };
  assert.ok(body('init').includes('isPhoneLayout()'), 'init');
  assert.ok(body('selectNode').includes('isPhoneLayout()'), 'selectNode');
});

console.log('\n#1033 E — the owner section\'s height line');

{
  const ctx = { window: {}, console, Promise, URLSearchParams, setTimeout, clearTimeout };
  ctx.self = ctx.window;
  vm.createContext(ctx);
  for (const f of ['antenna-height.js', 'admin-key.js', 'hardware.js', 'station-photos.js', 'antenna-claims.js']) {
    vm.runInContext(fs.readFileSync('public/' + f, 'utf8'), ctx, { filename: f });
  }
  const AC = ctx.window.AntennaClaims;
  const TP = { heightBadge: () => null, sourceLabel: (s) => ({ owner: 'set by the node owner', 'role-default': 'role default for this node type' })[s] || '' };

  test('one sentence that names the source', () => {
    const o = AC.currentHeight({ antennaM: 18.5, antennaSource: 'owner' }, TP);
    assert.strictEqual(o.text, 'This site’s height: 18.5 m, source: set by the node owner.');
    const p = AC.currentHeight({ antennaM: 10, antennaSource: 'role-default', estimatePending: true }, TP);
    assert.strictEqual(p.text, 'This site’s height: 10 m, source: role default for this node type (a path profile may raise it to a surface estimate).');
    // No second or third sentence: the viewer note is the line's tooltip.
    for (const c of [o, p]) assert.strictEqual(c.text.split('. ').length, 1, c.text);
    assert.ok(/Prefer owner heights/.test(o.viewer), 'the viewer note is still there, for the tooltip');
  });
}

console.log('\n#1033 E — customizer tabs');

function loadCustomizer(admin) {
  const ctx = {
    window: { addEventListener() {}, dispatchEvent() {}, SITE_CONFIG: {}, _SITE_CONFIG_ORIGINAL_HOME: null,
      SiteAdmin: { isAdmin: () => admin.value } },
    document: {
      readyState: 'loading',
      createElement: () => ({ setAttribute() {}, appendChild() {}, style: {}, addEventListener() {}, querySelectorAll: () => [], querySelector: () => null }),
      head: { appendChild() {} }, getElementById: () => null, addEventListener() {},
      querySelectorAll: () => [], querySelector: () => null,
      documentElement: { style: { setProperty() {}, removeProperty() {}, getPropertyValue: () => '' }, dataset: { theme: 'dark' }, getAttribute: () => 'dark' },
    },
    console, setTimeout: (fn) => fn(), clearTimeout() {},
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    Date, Math, Array, Object, JSON, String, Number, Boolean, parseInt, parseFloat, isNaN, Infinity, NaN, undefined,
    MutationObserver: class { observe() {} }, HashChangeEvent: class {},
    CustomEvent: class { constructor(t) { this.type = t; } },
    getComputedStyle: () => ({ getPropertyValue: () => '' }),
  };
  ctx.window.localStorage = ctx.localStorage;
  ctx.self = ctx.window;
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync('public/payload-labels.js', 'utf8'), ctx);
  vm.runInContext(fs.readFileSync('public/my-nodes.js', 'utf8'), ctx);
  vm.runInContext(fs.readFileSync('public/customize-v2.js', 'utf8'), ctx);
  return ctx.window;
}

test('visitors: no Branding, Home or GeoFilter tab; their own display tabs stay', () => {
  const admin = { value: false };
  const w = loadCustomizer(admin);
  assert.deepStrictEqual(Array.from(w._customizerV2.visibleTabIds()), ['theme', 'nodes', 'display', 'export']);
  admin.value = true;
  assert.deepStrictEqual(Array.from(w._customizerV2.visibleTabIds()), ['branding', 'theme', 'nodes', 'home', 'display', 'geofilter', 'export']);
});

test('the operator\'s disabledTabs still apply to an admin', () => {
  const admin = { value: true };
  const w = loadCustomizer(admin);
  w.MC_CUSTOMIZER_CFG = { disabledTabs: ['geofilter', 'display'] };
  assert.deepStrictEqual(Array.from(w._customizerV2.visibleTabIds()), ['branding', 'theme', 'nodes', 'home', 'export']);
  admin.value = false;
  assert.deepStrictEqual(Array.from(w._customizerV2.visibleTabIds()), ['theme', 'nodes', 'export']);
});

test('F1: the GeoFilter Builder and config.json keys are for admins only', () => {
  const admin = { value: false };
  const w = loadCustomizer(admin);
  assert.strictEqual(w._customizerV2.renderServerTools(), '');
  admin.value = true;
  const html = w._customizerV2.renderServerTools();
  assert.ok(html.includes('geofilter-builder.html') && html.includes('geo_filter'), html);
});

test('without SiteAdmin loaded nobody is an admin', () => {
  const w = loadCustomizer({ value: true });
  delete w.SiteAdmin;
  assert.ok(!Array.from(w._customizerV2.visibleTabIds()).includes('branding'));
});

Promise.all(pending).then(() => {
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  if (failed) process.exit(1);
});
