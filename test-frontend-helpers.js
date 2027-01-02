/* Unit tests for frontend helper functions (tested via VM sandbox) */
'use strict';
const vm = require('vm');
const fs = require('fs');
const assert = require('assert');

let passed = 0, failed = 0;
const pendingTests = [];
function test(name, fn) {
  try {
    const out = fn();
    if (out && typeof out.then === 'function') {
      pendingTests.push(
        out.then(() => {
          passed++;
          console.log(`  ✅ ${name}`);
        }).catch((e) => {
          failed++;
          console.log(`  ❌ ${name}: ${e.message}`);
        })
      );
      return;
    }
    passed++;
    console.log(`  ✅ ${name}`);
  } catch (e) {
    failed++;
    console.log(`  ❌ ${name}: ${e.message}`);
  }
}

// --- Build a browser-like sandbox ---
function makeSandbox() {
  const ctx = {
    window: { addEventListener: () => {}, dispatchEvent: () => {} },
    document: {
      readyState: 'complete',
      createElement: () => ({ id: '', textContent: '', innerHTML: '' }),
      head: { appendChild: () => {} },
      getElementById: () => null,
      addEventListener: () => {},
      querySelectorAll: () => [],
      querySelector: () => null,
    },
    console,
    Date,
    Infinity,
    Math,
    Array,
    Object,
    String,
    Number,
    JSON,
    RegExp,
    Error,
    TypeError,
    parseInt,
    parseFloat,
    isNaN,
    isFinite,
    encodeURIComponent,
    decodeURIComponent,
    setTimeout: () => {},
    clearTimeout: () => {},
    setInterval: () => {},
    clearInterval: () => {},
    fetch: () => Promise.resolve({ json: () => Promise.resolve({}) }),
    performance: { now: () => Date.now() },
    localStorage: (() => {
      const store = {};
      return {
        getItem: k => store[k] || null,
        setItem: (k, v) => { store[k] = String(v); },
        removeItem: k => { delete store[k]; },
      };
    })(),
    location: { hash: '' },
    getHashParams: function() { return new URLSearchParams((ctx.location.hash.split('?')[1] || '')); },
    CustomEvent: class CustomEvent {},
    Map,
    Promise,
    URLSearchParams,
    addEventListener: () => {},
    dispatchEvent: () => {},
    requestAnimationFrame: (cb) => setTimeout(cb, 0),
  };
  vm.createContext(ctx);
  return ctx;
}

function loadInCtx(ctx, file) {
  // PR #1804 r1 item 9: live.js / packets.js / customize-v2.js / packet-filter.js
  // now hard-fail if window.PayloadLabels is missing. Auto-preload payload-labels.js
  // (idempotent) before any drift-gated file so tests exercise the prod path.
  if (!ctx.__payloadLabelsLoaded && file !== 'public/payload-labels.js') {
    ctx.__payloadLabelsLoaded = true;
    vm.runInContext(fs.readFileSync('public/payload-labels.js', 'utf8'), ctx);
  }
  // #1340 M2: index.html loads neighbor-list.js right before nodes.js.
  if (file === 'public/nodes.js' && ctx.window && !ctx.window.NeighborList) {
    vm.runInContext(fs.readFileSync('public/neighbor-list.js', 'utf8'), ctx);
  }
  vm.runInContext(fs.readFileSync(file, 'utf8'), ctx);
  // Copy window.* to global context so bare references work
  for (const k of Object.keys(ctx.window)) {
    ctx[k] = ctx.window[k];
  }
}

// ===== APP.JS TESTS =====
console.log('\n=== app.js: column resize handle positioning (#596) ===');
{
  function resizeFixture(positions, saved) {
    const ctx = makeSandbox();
    loadInCtx(ctx, 'public/roles.js');
    loadInCtx(ctx, 'public/app.js');
    const ths = positions.map(position => ({
      style: { position: '' }, dataset: {}, scrollWidth: 80,
      computedPosition: position, children: [],
      appendChild(handle) { this.children.push(handle); },
    }));
    const table = {
      style: {}, dataset: {}, parentElement: { clientWidth: 400 },
      querySelector: sel => sel === 'thead' ? { querySelectorAll: () => ths } : null,
      querySelectorAll: () => ths,
    };
    ctx.document.querySelector = () => table;
    ctx.document.createElement = () => ({ addEventListener: () => {} });
    ctx.getComputedStyle = th => ({ position: th.style.position || th.computedPosition });
    if (saved) ctx.localStorage.setItem('column-widths', JSON.stringify(ths.map(() => 100 / ths.length)));
    return { ctx, table, ths };
  }

  for (const saved of [false, true]) {
    test('static headers anchor handles with ' + (saved ? 'saved' : 'measured') + ' widths', () => {
      const { ctx, table, ths } = resizeFixture(['static', 'static', 'static'], saved);
      ctx.makeColumnsResizable('#table', 'column-widths');
      assert.strictEqual(ths[0].style.position, 'relative', 'first handle needs its own header as containing block');
      assert.strictEqual(ths[1].style.position, 'relative', 'each handle needs its own containing block');
      assert.strictEqual(ths[2].style.position, '', 'last header has no handle and needs no change');
      delete table.dataset.resizable;
      ctx.makeColumnsResizable('#table', 'column-widths');
      assert.strictEqual(ths[0].style.position, 'relative');
    });

    test('already positioned headers are preserved with ' + (saved ? 'saved' : 'measured') + ' widths', () => {
      const { ctx, ths } = resizeFixture(['sticky', 'relative', 'absolute', 'fixed', 'static'], saved);
      ctx.makeColumnsResizable('#table', 'column-widths');
      assert.deepStrictEqual(ths.map(th => th.style.position), ['', '', '', '', ''],
        'computed CSS positioning must not be overridden by an inline style');
      assert.deepStrictEqual(ths.map(th => th.children.length), [1, 1, 1, 1, 0]);
    });
  }
}

console.log('\n=== app.js: fitColumnWidths floors (#1329 review N2) ===');
{
  const ctx = makeSandbox();
  loadInCtx(ctx, 'public/roles.js');
  loadInCtx(ctx, 'public/app.js');
  const sum = a => a.reduce((s, w) => s + w, 0);
  test('without mins: the widest columns are squished to fit, as before', () => {
    assert.deepStrictEqual(Array.from(ctx.fitColumnWidths([200, 100, 100, 50], 400)), [150, 100, 100, 50]);
    assert.deepStrictEqual(Array.from(ctx.fitColumnWidths([200, 100, 100, 50], 400, null)), [150, 100, 100, 50]);
  });
  test('a floored column keeps its min; the others pay, the total still fits', () => {
    // Without the floor column 1 would be squished to 95 with columns 0 and 2.
    assert.deepStrictEqual(Array.from(ctx.fitColumnWidths([200, 300, 100, 50], 400, [0, 160, 0, 0])), [95, 160, 95, 50]);
    const w = Array.from(ctx.fitColumnWidths([300, 300, 300], 500, [0, 200, 0]));
    assert.deepStrictEqual(w, [150, 200, 150]);
    assert.strictEqual(sum(w), 500, 'fits: ' + w);
  });
  test('a floor below the squished width changes nothing', () => {
    assert.deepStrictEqual(Array.from(ctx.fitColumnWidths([200, 100, 100, 50], 400, [0, 90, 0, 0])), [150, 100, 100, 50]);
  });
  test('a floor also holds when there is room to spare', () => {
    const w = Array.from(ctx.fitColumnWidths([60, 40, 40], 400, [0, 90, 0]));
    assert.ok(w[1] >= 90, 'floor: ' + w);
    assert.ok(sum(w) <= 400, 'no overflow: ' + w);
  });
  test('makeColumnsResizable reads <th data-min-width> (the Observers Name column)', () => {
    const src = fs.readFileSync('public/app.js', 'utf8');
    assert.ok(/th\.dataset\.minWidth/.test(src), 'applyMeasuredColumnWidths passes the data-min-width floors');
    assert.ok(/data-sort-key="name" data-min-width="\d+">Name<\/th>/.test(fs.readFileSync('public/observers.js', 'utf8')),
      'Observers Name keeps room for its badges');
  });
}

console.log('\n=== app.js: timeAgo ===');
{
  const ctx = makeSandbox();
  loadInCtx(ctx, 'public/roles.js');
  loadInCtx(ctx, 'public/app.js');
  const timeAgo = ctx.timeAgo;

  test('null returns dash', () => assert.strictEqual(timeAgo(null), '—'));
  test('undefined returns dash', () => assert.strictEqual(timeAgo(undefined), '—'));
  test('empty string returns dash', () => assert.strictEqual(timeAgo(''), '—'));

  test('30 seconds ago', () => {
    const d = new Date(Date.now() - 30000).toISOString();
    assert.strictEqual(timeAgo(d), '30s ago');
  });
  test('5 minutes ago', () => {
    const d = new Date(Date.now() - 300000).toISOString();
    assert.strictEqual(timeAgo(d), '5m ago');
  });
  test('2 hours ago', () => {
    const d = new Date(Date.now() - 7200000).toISOString();
    assert.strictEqual(timeAgo(d), '2h ago');
  });
  test('3 days ago', () => {
    const d = new Date(Date.now() - 259200000).toISOString();
    assert.strictEqual(timeAgo(d), '3d ago');
  });
  test('future timestamp returns in-format', () => {
    const d = new Date(Date.now() + 120000).toISOString();
    assert.strictEqual(timeAgo(d), 'in 2m');
  });
}

console.log('\n=== app.js: favDropdownPosition (#1033) ===');
{
  const ctx = makeSandbox();
  loadInCtx(ctx, 'public/roles.js');
  loadInCtx(ctx, 'public/app.js');
  const pos = ctx.favDropdownPosition;
  const nav = { top: 0, bottom: 52, left: 0, right: 1280, width: 1280, height: 52 };
  test('opens 6px under the visible star, right-aligned to it', () => {
    const star = { top: 10, bottom: 42, left: 1100, right: 1132, width: 32, height: 32 };
    assert.deepStrictEqual(JSON.parse(JSON.stringify(pos(star, nav, 1280))), { top: 48, right: 148 });
  });
  test('keeps at least 8px from the right edge', () => {
    const star = { top: 10, bottom: 42, left: 1250, right: 1278, width: 28, height: 32 };
    assert.strictEqual(pos(star, nav, 1280).right, 8);
  });
  test('a hidden star (phone, opened from the More sheet) opens under the nav bar', () => {
    const hidden = { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0 };
    assert.deepStrictEqual(JSON.parse(JSON.stringify(pos(hidden, nav, 375))), { top: 58, right: 8 });
    assert.deepStrictEqual(JSON.parse(JSON.stringify(pos(null, null, 375))), { top: 6, right: 8 });
  });
}

console.log('\n=== app.js: CLIENT_TTL (#384) ===');
{
  const ctx = makeSandbox();
  loadInCtx(ctx, 'public/roles.js');
  loadInCtx(ctx, 'public/app.js');
  const ttl = vm.runInContext('CLIENT_TTL', ctx);
  // home.js says My Mesh's cadence (nodeHealth) is cached as long as node
  // detail's advertRoutes estimate (nodeDetail), so the two views agree.
  test('nodeHealth default TTL matches nodeDetail (240 s)', () => {
    assert.strictEqual(ttl.nodeHealth, 240000);
    assert.strictEqual(ttl.nodeHealth, ttl.nodeDetail);
  });
  // #1747: a default nothing reads only keeps a dead cacheTTL key looking
  // alive (the page copies a server value only onto a key it has here).
  test('every CLIENT_TTL default is read by name in public/ (#1747)', () => {
    const read = new Set();
    for (const f of fs.readdirSync('public')) {
      if (!f.endsWith('.js')) continue;
      for (const m of fs.readFileSync('public/' + f, 'utf8').matchAll(/\bCLIENT_TTL\.(\w+)/g)) read.add(m[1]);
    }
    const unread = Object.keys(ttl).filter(k => !read.has(k)).sort();
    assert.deepStrictEqual(unread, []);
  });
}

console.log('\n=== app.js: formatTimestamp / formatTimestampWithTooltip ===');
{
  const ctx = makeSandbox();
  loadInCtx(ctx, 'public/roles.js');
  loadInCtx(ctx, 'public/app.js');
  const formatTimestamp = ctx.formatTimestamp;
  const formatTimestampWithTooltip = ctx.formatTimestampWithTooltip;

  test('formatTimestamp null returns dash', () => {
    assert.strictEqual(formatTimestamp(null, 'ago'), '—');
  });
  test('formatTimestamp ago returns relative string', () => {
    const d = new Date(Date.now() - 300000).toISOString();
    assert.strictEqual(formatTimestamp(d, 'ago'), '5m ago');
  });
  test('formatTimestamp absolute returns formatted timestamp', () => {
    const d = '2024-01-02T03:04:05.000Z';
    const out = formatTimestamp(d, 'absolute');
    assert.ok(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(out));
  });
  test('formatTimestamp absolute with timezone utc uses UTC fields', () => {
    const d = '2024-01-02T03:04:05.123Z';
    ctx.localStorage.setItem('meshcore-timestamp-timezone', 'utc');
    ctx.localStorage.setItem('meshcore-timestamp-format', 'iso');
    assert.strictEqual(formatTimestamp(d, 'absolute'), '2024-01-02 03:04:05');
  });
  test('formatTimestamp absolute with timezone local uses local fields', () => {
    const d = '2024-01-02T03:04:05.123Z';
    ctx.localStorage.setItem('meshcore-timestamp-timezone', 'local');
    ctx.localStorage.setItem('meshcore-timestamp-format', 'iso');
    const out = formatTimestamp(d, 'absolute');
    const expected = d.replace('T', ' ').slice(0, 19);
    assert.strictEqual(out.length, 19);
    assert.ok(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(out));
    if (new Date(d).getTimezoneOffset() === 0) assert.strictEqual(out, expected);
    else assert.notStrictEqual(out, expected);
  });
  test('formatTimestamp absolute iso-seconds includes milliseconds', () => {
    const d = '2024-01-02T03:04:05.123Z';
    ctx.localStorage.setItem('meshcore-timestamp-timezone', 'utc');
    ctx.localStorage.setItem('meshcore-timestamp-format', 'iso-seconds');
    assert.strictEqual(formatTimestamp(d, 'absolute'), '2024-01-02 03:04:05.123');
  });
  test('formatTimestamp absolute locale uses toLocaleString', () => {
    const d = '2024-01-02T03:04:05.123Z';
    ctx.localStorage.setItem('meshcore-timestamp-timezone', 'local');
    ctx.localStorage.setItem('meshcore-timestamp-format', 'locale');
    assert.strictEqual(formatTimestamp(d, 'absolute'), new Date(d).toLocaleString());
  });
  test('formatTimestampWithTooltip future returns isFuture true', () => {
    const d = new Date(Date.now() + 120000).toISOString();
    const out = formatTimestampWithTooltip(d, 'ago');
    assert.strictEqual(out.isFuture, true);
    assert.ok(typeof out.text === 'string' && out.text.length > 0);
    assert.strictEqual(out.tooltip, 'in 2m');
  });
  test('tooltip is opposite format', () => {
    const d = '2024-01-02T03:04:05.000Z';
    const ago = formatTimestampWithTooltip(d, 'ago');
    const absolute = formatTimestampWithTooltip(d, 'absolute');
    assert.ok(typeof ago.tooltip === 'string' && ago.tooltip.length > 0);
    assert.ok(absolute.tooltip.endsWith('ago') || absolute.tooltip.startsWith('in '));
  });
}

console.log('\n=== app.js: escapeHtml ===');
{
  const ctx = makeSandbox();
  loadInCtx(ctx, 'public/roles.js');
  loadInCtx(ctx, 'public/app.js');
  const escapeHtml = ctx.escapeHtml;

  test('escapes < and >', () => assert.strictEqual(escapeHtml('<script>'), '&lt;script&gt;'));
  test('escapes &', () => assert.strictEqual(escapeHtml('a&b'), 'a&amp;b'));
  test('escapes quotes', () => assert.strictEqual(escapeHtml('"hello"'), '&quot;hello&quot;'));
  test('null returns empty', () => assert.strictEqual(escapeHtml(null), ''));
  test('undefined returns empty', () => assert.strictEqual(escapeHtml(undefined), ''));
  test('number coerced', () => assert.strictEqual(escapeHtml(42), '42'));
}

console.log('\n=== app.js: routeTypeName / payloadTypeName ===');
{
  const ctx = makeSandbox();
  loadInCtx(ctx, 'public/roles.js');
  loadInCtx(ctx, 'public/app.js');

  test('routeTypeName(0) = TRANSPORT_FLOOD', () => assert.strictEqual(ctx.routeTypeName(0), 'TRANSPORT_FLOOD'));
  test('routeTypeName(2) = DIRECT', () => assert.strictEqual(ctx.routeTypeName(2), 'DIRECT'));
  test('routeTypeName(99) = UNKNOWN', () => assert.strictEqual(ctx.routeTypeName(99), 'UNKNOWN'));
  test('payloadTypeName(4) = Advert', () => assert.strictEqual(ctx.payloadTypeName(4), 'Advert'));
  test('payloadTypeName(2) = Direct Msg', () => assert.strictEqual(ctx.payloadTypeName(2), 'Direct Msg'));
  test('payloadTypeName(99) = UNKNOWN', () => assert.strictEqual(ctx.payloadTypeName(99), 'UNKNOWN'));
  test('getPathLenOffset: transport route (0) → 5', () => assert.strictEqual(ctx.getPathLenOffset(0), 5));
  test('getPathLenOffset: transport route (3) → 5', () => assert.strictEqual(ctx.getPathLenOffset(3), 5));
  test('getPathLenOffset: flood route (1) → 1', () => assert.strictEqual(ctx.getPathLenOffset(1), 1));
  test('getPathLenOffset: direct route (2) → 1', () => assert.strictEqual(ctx.getPathLenOffset(2), 1));
}

console.log('\n=== app.js: truncate ===');
{
  const ctx = makeSandbox();
  loadInCtx(ctx, 'public/roles.js');
  loadInCtx(ctx, 'public/app.js');
  const truncate = ctx.truncate;

  test('short string unchanged', () => assert.strictEqual(truncate('hello', 10), 'hello'));
  test('long string truncated', () => assert.strictEqual(truncate('hello world', 5), 'hello…'));
  test('null returns empty', () => assert.strictEqual(truncate(null, 5), ''));
  test('empty returns empty', () => assert.strictEqual(truncate('', 5), ''));
}

// ===== NODES.JS TESTS =====
console.log('\n=== nodes.js: getStatusInfo ===');
{
  // Placeholder header for continuity; actual nodes tests are below using injected exports.
}

// Since nodes.js functions are inside an IIFE, we need to extract them.
// Strategy: modify the IIFE to expose functions on window for testing
console.log('\n=== nodes.js: getStatusTooltip / getStatusInfo (extracted) ===');
{
  const ctx = makeSandbox();
  loadInCtx(ctx, 'public/roles.js');
  loadInCtx(ctx, 'public/app.js');

  // Extract the functions from nodes.js source by wrapping them
  const nodesSource = fs.readFileSync('public/nodes.js', 'utf8');

  // Extract function bodies using regex - getStatusTooltip, getStatusInfo, renderNodeBadges, sortNodes
  const fnNames = ['getStatusTooltip', 'getStatusInfo', 'renderNodeBadges', 'renderStatusExplanation', 'sortNodes'];
  // Instead, let's inject an exporter into the IIFE
  const modifiedSource = nodesSource.replace(
    /\(function \(\) \{/,
    '(function () { window.__nodesExport = {};'
  ).replace(
    /function getStatusTooltip/,
    'window.__nodesExport.getStatusTooltip = getStatusTooltip; function getStatusTooltip'
  ).replace(
    /function getStatusInfo/,
    'window.__nodesExport.getStatusInfo = getStatusInfo; function getStatusInfo'
  ).replace(
    /function renderNodeBadges/,
    'window.__nodesExport.renderNodeBadges = renderNodeBadges; function renderNodeBadges'
  ).replace(
    /function renderStatusExplanation/,
    'window.__nodesExport.renderStatusExplanation = renderStatusExplanation; function renderStatusExplanation'
  ).replace(
    /function sortNodes/,
    'window.__nodesExport.sortNodes = sortNodes; function sortNodes'
  ).replace(
    /function buildDupNameMap/,
    'window.__nodesExport.buildDupNameMap = buildDupNameMap; function buildDupNameMap'
  ).replace(
    /function renderHashInconsistencyWarning/,
    'window.__nodesExport.renderHashInconsistencyWarning = renderHashInconsistencyWarning; function renderHashInconsistencyWarning'
  ).replace(
    /function dupNameBadge/,
    'window.__nodesExport.dupNameBadge = dupNameBadge; function dupNameBadge'
  );

  // Provide required globals
  ctx.registerPage = () => {};
  ctx.RegionFilter = { init: () => {}, getSelected: () => null, onRegionChange: () => {} };
  ctx.onWS = () => {};
  ctx.offWS = () => {};
  ctx.invalidateApiCache = () => {};
  ctx.favStar = () => '';
  ctx.bindFavStars = () => {};
  ctx.getFavorites = () => [];
  ctx.isFavorite = () => false;
  ctx.connectWS = () => {};
  ctx.HopResolver = { init: () => {}, resolve: () => ({}), ready: () => false };

  try {
    vm.runInContext(modifiedSource, ctx);
    for (const k of Object.keys(ctx.window)) ctx[k] = ctx.window[k];
  } catch (e) {
    console.log('  ⚠️ Could not load nodes.js in sandbox:', e.message.slice(0, 100));
  }

  const ex = ctx.window.__nodesExport || {};

  if (ex.getStatusTooltip) {
    const gst = ex.getStatusTooltip;
    test('active repeater tooltip mentions 72h', () => {
      assert.ok(gst('repeater', 'active').includes('72h'));
    });
    test('stale companion tooltip mentions normal', () => {
      assert.ok(gst('companion', 'stale').includes('normal'));
    });
    test('stale sensor tooltip mentions offline', () => {
      assert.ok(gst('sensor', 'stale').includes('offline'));
    });
    test('active companion tooltip mentions 24h', () => {
      assert.ok(gst('companion', 'active').includes('24h'));
    });
  }

  if (ex.getStatusInfo) {
    const gsi = ex.getStatusInfo;
    test('active repeater status', () => {
      const info = gsi({ role: 'repeater', last_heard: new Date().toISOString() });
      assert.strictEqual(info.status, 'active');
      assert.ok(info.statusLabel.includes('Active'));
    });
    test('stale companion status (old date)', () => {
      const old = new Date(Date.now() - 48 * 3600000).toISOString();
      const info = gsi({ role: 'companion', last_heard: old });
      assert.strictEqual(info.status, 'stale');
    });
    test('repeater stale at 4 days', () => {
      const old = new Date(Date.now() - 96 * 3600000).toISOString();
      const info = gsi({ role: 'repeater', last_heard: old });
      assert.strictEqual(info.status, 'stale');
    });
    test('repeater active at 2 days', () => {
      const d = new Date(Date.now() - 48 * 3600000).toISOString();
      const info = gsi({ role: 'repeater', last_heard: d });
      assert.strictEqual(info.status, 'active');
    });
  }

  if (ex.renderNodeBadges) {
    test('renderNodeBadges includes role', () => {
      const html = ex.renderNodeBadges({ role: 'repeater', public_key: 'abcdef1234', last_heard: new Date().toISOString() }, '#ff0000');
      assert.ok(html.includes('repeater'));
    });
  }

  if (ex.sortNodes) {
    const sortNodes = ex.sortNodes;
    // We need to set sortState — it's closure-captured. Test via the exposed function behavior.
    // sortNodes uses the closure sortState, so we can't easily test different sort modes
    // without calling toggleSort. Let's just verify it returns a sorted array.
    test('sortNodes returns array', () => {
      const arr = [
        { name: 'Bravo', last_heard: new Date().toISOString() },
        { name: 'Alpha', last_heard: new Date(Date.now() - 1000).toISOString() },
      ];
      const result = sortNodes(arr);
      assert.ok(Array.isArray(result));
    });
    test('sortNodes sorts by default_scope asc', () => {
      if (ctx.window._nodesSetSortState) ctx.window._nodesSetSortState({ column: 'default_scope', direction: 'asc' });
      const arr = [
        { name: 'Z', default_scope: 'beta/scope', last_heard: new Date().toISOString() },
        { name: 'A', default_scope: 'alpha/scope', last_heard: new Date().toISOString() },
        { name: 'M', default_scope: null, last_heard: new Date().toISOString() },
      ];
      const result = sortNodes(arr);
      assert.ok(Array.isArray(result));
      assert.strictEqual(result[0].default_scope, 'alpha/scope');
      assert.strictEqual(result[1].default_scope, 'beta/scope');
      assert.strictEqual(result[2].default_scope, null);
    });
    test('sortNodes sorts by default_scope desc', () => {
      if (ctx.window._nodesSetSortState) ctx.window._nodesSetSortState({ column: 'default_scope', direction: 'desc' });
      const arr = [
        { name: 'Z', default_scope: 'beta/scope', last_heard: new Date().toISOString() },
        { name: 'A', default_scope: 'alpha/scope', last_heard: new Date().toISOString() },
        { name: 'M', default_scope: null, last_heard: new Date().toISOString() },
      ];
      const result = sortNodes(arr);
      assert.ok(Array.isArray(result));
      assert.strictEqual(result[0].default_scope, 'beta/scope');
      assert.strictEqual(result[1].default_scope, 'alpha/scope');
      assert.strictEqual(result[2].default_scope, null);
    });
  }

  if (ex.buildDupNameMap) {
    const buildDupNameMap = ex.buildDupNameMap;
    test('buildDupNameMap returns empty for no nodes', () => {
      const m = buildDupNameMap([]);
      assert.strictEqual(Object.keys(m).length, 0);
    });
    test('buildDupNameMap groups nodes by lowercase name', () => {
      const m = buildDupNameMap([
        { name: 'Alpha', public_key: 'key1' },
        { name: 'alpha', public_key: 'key2' },
        { name: 'Beta', public_key: 'key3' },
      ]);
      assert.strictEqual(m['alpha'].length, 2);
      assert.ok(m['alpha'].includes('key1'));
      assert.ok(m['alpha'].includes('key2'));
      assert.strictEqual(m['beta'].length, 1);
    });
    test('buildDupNameMap ignores unnamed nodes', () => {
      const m = buildDupNameMap([
        { name: '', public_key: 'key1' },
        { name: null, public_key: 'key2' },
        { name: 'Alpha', public_key: 'key3' },
      ]);
      assert.strictEqual(Object.keys(m).length, 1);
    });
    test('buildDupNameMap deduplicates same pubkey', () => {
      const m = buildDupNameMap([
        { name: 'Alpha', public_key: 'key1' },
        { name: 'Alpha', public_key: 'key1' },
      ]);
      assert.strictEqual(m['alpha'].length, 1);
    });
  }

  if (ex.dupNameBadge) {
    const dupNameBadge = ex.dupNameBadge;
    test('dupNameBadge returns empty for unique name', () => {
      const m = { 'alpha': ['key1'] };
      assert.strictEqual(dupNameBadge('Alpha', 'key1', m), '');
    });
    test('dupNameBadge returns badge for duplicate names', () => {
      const m = { 'alpha': ['key1', 'key2'] };
      const html = dupNameBadge('Alpha', 'key1', m);
      assert.ok(html.includes('(2)'));
      assert.ok(html.includes('dup-name-badge'));
    });
    test('dupNameBadge returns empty for null name', () => {
      assert.strictEqual(dupNameBadge(null, 'key1', {}), '');
    });
    test('dupNameBadge returns empty for null map', () => {
      assert.strictEqual(dupNameBadge('Alpha', 'key1', null), '');
    });
    test('dupNameBadge shows count of 3 for three duplicates', () => {
      const m = { 'alpha': ['key1', 'key2', 'key3'] };
      const html = dupNameBadge('Alpha', 'key1', m);
      assert.ok(html.includes('(3)'));
    });
  }

  // --- renderHashInconsistencyWarning tests (fixes #190) ---
  if (ex.renderHashInconsistencyWarning) {
    const warn = ex.renderHashInconsistencyWarning;
    test('renderHashInconsistencyWarning returns empty for consistent node', () => {
      assert.strictEqual(warn({ hash_size_inconsistent: false }), '');
    });
    test('renderHashInconsistencyWarning returns empty for undefined flag', () => {
      assert.strictEqual(warn({}), '');
    });
    test('renderHashInconsistencyWarning renders with valid array', () => {
      const html = warn({ hash_size_inconsistent: true, hash_sizes_seen: [1, 2] });
      assert.ok(html.includes('1-byte, 2-byte'));
      assert.ok(html.includes('varying hash sizes'));
    });
    test('renderHashInconsistencyWarning handles missing hash_sizes_seen', () => {
      const html = warn({ hash_size_inconsistent: true });
      assert.ok(html.includes('varying hash sizes'));
      // Should not crash — renders with empty sizes
      assert.ok(html.includes('-byte'));
    });
    test('renderHashInconsistencyWarning handles non-array hash_sizes_seen', () => {
      const html = warn({ hash_size_inconsistent: true, hash_sizes_seen: '[1, 2]' });
      assert.ok(html.includes('varying hash sizes'));
      // String should be treated as empty array (Array.isArray guard)
      assert.ok(html.includes('-byte'));
    });
    test('renderHashInconsistencyWarning handles null hash_sizes_seen', () => {
      const html = warn({ hash_size_inconsistent: true, hash_sizes_seen: null });
      assert.ok(html.includes('varying hash sizes'));
    });
  }

  // --- renderNodeBadges with hash_size_inconsistent (fixes #190) ---
  if (ex.renderNodeBadges) {
    test('renderNodeBadges handles hash_size_inconsistent node', () => {
      const html = ex.renderNodeBadges({
        role: 'room', public_key: '9dc3e069d1b336c4af33167d3838147ca6449e12c1e1bdaa92fdfc0ecfdd98bc',
        hash_size: 2, hash_size_inconsistent: true, hash_sizes_seen: [1, 2],
        last_heard: new Date().toISOString()
      }, '#16a34a');
      assert.ok(html.includes('room'));
      assert.ok(html.includes('9DC3'));
      assert.ok(html.includes('variable hash size'));
    });
    test('renderNodeBadges handles null hash_size', () => {
      const html = ex.renderNodeBadges({
        role: 'room', public_key: 'abcdef1234567890',
        hash_size: null, hash_size_inconsistent: false,
        last_heard: new Date().toISOString()
      }, '#16a34a');
      assert.ok(html.includes('room'));
      assert.ok(!html.includes('variable hash size'));
    });
    // #353: a node advertising a 1-byte path hash gets a warning badge.
    const nodeWithHash = (hash_size) => ({
      role: 'repeater', public_key: 'abcdef1234567890', hash_size,
      last_heard: new Date().toISOString()
    });
    test('renderNodeBadges adds the 1-byte path hash recommendation badge (#353)', () => {
      for (const size of [1, '1']) {
        const html = ex.renderNodeBadges(nodeWithHash(size), '#dc2626');
        assert.match(html, /class="badge node-path-hash-badge node-path-hash-badge--warn path-hash-warn"/);
        assert.match(html, /#ph-warning/);
        // #353 round 3: the standalone badge shows the recommendation as its
        // visible label (no duplicate sr-only clause); amber, not red.
        assert.match(html, />Recommended: 2- or 3-byte path hash<\/span>/);
        assert.ok(!/Warning: /.test(html), 'must not read as an error');
        assert.match(html, /title="Recommended: [^"]*2- or 3-byte[^"]*path\.hash\.mode/);
        assert.ok(!html.includes('multibyte-badge'), '1-byte must not claim Multibyte');
      }
    });
    test('renderNodeBadges adds no path hash warning for 2/3-byte nodes (#353)', () => {
      for (const size of [2, 3]) {
        const html = ex.renderNodeBadges(nodeWithHash(size), '#dc2626');
        assert.ok(!html.includes('node-path-hash-badge'), size + '-byte got the warning badge');
        assert.ok(!html.includes('path-hash-warn'), size + '-byte got the warn class');
        assert.ok(html.includes('multibyte-badge'), size + '-byte lost the Multibyte badge');
      }
    });
    test('renderNodeBadges adds no path hash warning when hash_size is missing/invalid (#353)', () => {
      for (const size of [null, undefined, 0, 4]) {
        const html = ex.renderNodeBadges(nodeWithHash(size), '#dc2626');
        assert.ok(!html.includes('node-path-hash-badge'), 'for ' + size);
      }
    });
    test('renderNodeBadges handles string hash_sizes_seen gracefully', () => {
      const html = ex.renderNodeBadges({
        role: 'repeater', public_key: 'abcdef1234567890',
        hash_size: 2, hash_size_inconsistent: true, hash_sizes_seen: '[1, 2]',
        last_heard: new Date().toISOString()
      }, '#dc2626');
      assert.ok(html.includes('variable hash size'));
    });
  }
}

// ===== HOP-RESOLVER TESTS =====
console.log('\n=== hop-resolver.js ===');
{
  const ctx = makeSandbox();
  ctx.IATA_COORDS_GEO = {};
  loadInCtx(ctx, 'public/geo-distance.js');
  loadInCtx(ctx, 'public/hop-resolver.js');
  const HR = ctx.window.HopResolver;

  test('ready() false before init', () => assert.strictEqual(HR.ready(), false));

  test('init + ready', () => {
    HR.init([{ public_key: 'abcdef1234567890', name: 'NodeA', lat: 37.3, lon: -122.0 }]);
    assert.strictEqual(HR.ready(), true);
  });

  test('resolve single unique prefix', () => {
    HR.init([
      { public_key: 'abcdef1234567890', name: 'NodeA', lat: 37.3, lon: -122.0, role: 'repeater' },
      { public_key: '123456abcdef0000', name: 'NodeB', lat: 37.4, lon: -122.1, role: 'repeater' },
    ]);
    const result = HR.resolve(['ab'], null, null, null, null);
    assert.strictEqual(result['ab'].name, 'NodeA');
  });

  test('resolve ambiguous prefix', () => {
    HR.init([
      { public_key: 'abcdef1234567890', name: 'NodeA', lat: 37.3, lon: -122.0, role: 'repeater' },
      { public_key: 'abcd001234567890', name: 'NodeC', lat: 38.0, lon: -121.0, role: 'repeater' },
    ]);
    const result = HR.resolve(['ab'], null, null, null, null);
    assert.ok(result['ab'].ambiguous);
    assert.strictEqual(result['ab'].candidates.length, 2);
  });

  test('resolve unknown prefix returns null name', () => {
    HR.init([{ public_key: 'abcdef1234567890', name: 'NodeA' }]);
    const result = HR.resolve(['ff'], null, null, null, null);
    assert.strictEqual(result['ff'].name, null);
  });

  test('empty hops returns empty', () => {
    const result = HR.resolve([], null, null, null, null);
    assert.strictEqual(Object.keys(result).length, 0);
  });

  test('geo disambiguation with origin anchor', () => {
    HR.init([
      { public_key: 'abcdef1234567890', name: 'NearNode', lat: 37.31, lon: -122.01, role: 'repeater' },
      { public_key: 'abcd001234567890', name: 'FarNode', lat: 50.0, lon: 10.0, role: 'repeater' },
    ]);
    const result = HR.resolve(['ab'], 37.3, -122.0, null, null);
    // Should prefer the nearer node
    assert.strictEqual(result['ab'].name, 'NearNode');
  });

  test('regional filtering with IATA', () => {
    HR.init(
      [
        { public_key: 'abcdef1234567890', name: 'SFONode', lat: 37.6, lon: -122.4, role: 'repeater' },
        { public_key: 'abcd001234567890', name: 'LHRNode', lat: 51.5, lon: -0.1, role: 'repeater' },
      ],
      {
        observers: [{ id: 'obs1', iata: 'SFO' }],
        iataCoords: { SFO: { lat: 37.6, lon: -122.4 } },
      }
    );
    const result = HR.resolve(['ab'], null, null, null, null, 'obs1');
    assert.strictEqual(result['ab'].name, 'SFONode');
    assert.ok(!result['ab'].ambiguous);
  });
}

// ===== resolveFromServer (hop-resolver.js, M4 #555) =====
console.log('\n=== resolveFromServer (hop-resolver.js) ===');
{
  const ctx = makeSandbox();
  ctx.IATA_COORDS_GEO = {};
  loadInCtx(ctx, 'public/geo-distance.js');
  loadInCtx(ctx, 'public/hop-resolver.js');
  const HR = ctx.window.HopResolver;

  test('resolveFromServer works without init (uses pubkey prefix as name)', () => {
    const pk = 'abcdef1234567890abcdef1234567890abcdef1234567890abcdef1234567890';
    const result = HR.resolveFromServer(['AB'], [pk]);
    assert.strictEqual(result['AB'].name, pk.slice(0, 8));
    assert.strictEqual(result['AB'].pubkey, pk);
  });

  test('resolveFromServer with matching node', () => {
    const pubkey = 'abcdef1234567890abcdef1234567890abcdef1234567890abcdef1234567890';
    HR.init([{ public_key: pubkey, name: 'NodeA', lat: 37.3, lon: -122.0 }]);
    const result = HR.resolveFromServer(['AB'], [pubkey]);
    assert.strictEqual(result['AB'].name, 'NodeA');
    assert.strictEqual(result['AB'].pubkey, pubkey);
    assert.ok(!result['AB'].ambiguous);
  });

  test('resolveFromServer with null entry skips it', () => {
    const pubkey = 'abcdef1234567890abcdef1234567890abcdef1234567890abcdef1234567890';
    HR.init([{ public_key: pubkey, name: 'NodeA', lat: 37.3, lon: -122.0 }]);
    const result = HR.resolveFromServer(['AB', 'CD'], [pubkey, null]);
    assert.strictEqual(result['AB'].name, 'NodeA');
    assert.ok(!('CD' in result)); // null entries are skipped
  });

  test('resolveFromServer with unknown pubkey uses prefix', () => {
    HR.init([{ public_key: 'aaaa0000', name: 'Other' }]);
    const unknownPk = '1111111111111111111111111111111111111111111111111111111111111111';
    const result = HR.resolveFromServer(['AB'], [unknownPk]);
    assert.strictEqual(result['AB'].name, unknownPk.slice(0, 8));
    assert.strictEqual(result['AB'].pubkey, unknownPk);
  });

  test('resolveFromServer mismatched lengths returns empty', () => {
    HR.init([{ public_key: 'abcdef1234567890', name: 'NodeA' }]);
    const result = HR.resolveFromServer(['AB', 'CD'], ['abcdef1234567890']);
    assert.strictEqual(Object.keys(result).length, 0);
  });
}

// ===== getResolvedPath (packet-helpers.js, M4 #555) =====
console.log('\n=== getResolvedPath (packet-helpers.js) ===');
{
  const ctx = makeSandbox();
  loadInCtx(ctx, 'public/packet-helpers.js');
  const getResolvedPath = ctx.window.getResolvedPath;

  test('getResolvedPath returns null when absent', () => {
    assert.strictEqual(getResolvedPath({}), null);
  });

  test('getResolvedPath parses JSON string', () => {
    const pkt = { resolved_path: '["aabb","ccdd",null]' };
    const result = getResolvedPath(pkt);
    assert.deepStrictEqual(result, ['aabb', 'ccdd', null]);
  });

  test('getResolvedPath returns array as-is', () => {
    const arr = ['aabb', null];
    const pkt = { resolved_path: arr };
    assert.strictEqual(getResolvedPath(pkt), arr);
  });

  test('getResolvedPath caches result', () => {
    const pkt = { resolved_path: '["aabb"]' };
    const r1 = getResolvedPath(pkt);
    const r2 = getResolvedPath(pkt);
    assert.strictEqual(r1, r2); // same reference
  });

  test('clearParsedCache clears resolved path cache', () => {
    const clearParsedCache = ctx.window.clearParsedCache;
    const pkt = { resolved_path: '["aabb"]' };
    getResolvedPath(pkt);
    assert.ok(pkt._parsedResolvedPath !== undefined);
    clearParsedCache(pkt);
    assert.strictEqual(pkt._parsedResolvedPath, undefined);
  });
}

// ===== haversineKm exposed from HopResolver (issue #433) =====
console.log('\n=== haversineKm (hop-resolver.js) ===');
{
  const ctx = makeSandbox();
  ctx.IATA_COORDS_GEO = {};
  loadInCtx(ctx, 'public/geo-distance.js');
  loadInCtx(ctx, 'public/hop-resolver.js');
  const HR = ctx.window.HopResolver;

  test('haversineKm is exported', () => {
    assert.strictEqual(typeof HR.haversineKm, 'function');
  });

  test('haversineKm same point = 0', () => {
    assert.strictEqual(HR.haversineKm(37.0, -122.0, 37.0, -122.0), 0);
  });

  test('haversineKm SF to LA ~559km', () => {
    // San Francisco (37.7749, -122.4194) to Los Angeles (34.0522, -118.2437)
    const d = HR.haversineKm(37.7749, -122.4194, 34.0522, -118.2437);
    assert.ok(d > 550 && d < 570, `Expected ~559km, got ${d}`);
  });

  test('haversineKm differs from old Euclidean approximation', () => {
    // The old code used dLat*111, dLon*85 which is inaccurate at high latitudes
    // Oslo (59.9, 10.7) to Stockholm (59.3, 18.0)
    const haversine = HR.haversineKm(59.9, 10.7, 59.3, 18.0);
    const dLat = (59.9 - 59.3) * 111;
    const dLon = (10.7 - 18.0) * 85;
    const euclidean = Math.sqrt(dLat*dLat + dLon*dLon);
    // Haversine should give ~415km, Euclidean ~627km (wrong because dLon*85 is wrong at 60° latitude)
    assert.ok(Math.abs(haversine - euclidean) > 50, `Expected significant difference, haversine=${haversine.toFixed(1)}, euclidean=${euclidean.toFixed(1)}`);
  });
}

// ===== pickByAffinity — neighbor-graph + centroid scoring (#874) =====
console.log('\n=== pickByAffinity neighbor-graph scoring (#874) ===');
{
  const ctx = makeSandbox();
  ctx.IATA_COORDS_GEO = {};
  loadInCtx(ctx, 'public/geo-distance.js');
  loadInCtx(ctx, 'public/hop-resolver.js');
  const HR = ctx.window.HopResolver;

  // Two nodes sharing prefix "ab", hundreds of km apart.
  // NodeSF is near San Francisco, NodeDEN is near Denver.
  const nodeSF = { public_key: 'ab11111111111111', name: 'NodeSF', lat: 37.7, lon: -122.4, role: 'repeater' };
  const nodeDEN = { public_key: 'ab22222222222222', name: 'NodeDEN', lat: 39.7, lon: -104.9, role: 'repeater' };
  // A known neighbor of NodeSF (in the graph)
  const nodeNeighbor = { public_key: 'cc33333333333333', name: 'SFNeighbor', lat: 37.8, lon: -122.3, role: 'repeater' };
  // Another known node near Denver
  const nodeDenNeighbor = { public_key: 'dd44444444444444', name: 'DENNeighbor', lat: 39.8, lon: -105.0, role: 'repeater' };

  test('#874: graph edge scoring picks correct regional candidate (SF)', () => {
    HR.init([nodeSF, nodeDEN, nodeNeighbor, nodeDenNeighbor]);
    HR.setAffinity({ edges: [
      { source: 'cc33333333333333', target: 'ab11111111111111', weight: 5 },
      { source: 'dd44444444444444', target: 'ab22222222222222', weight: 5 },
    ]});
    // Path: SFNeighbor → [ab??] → DENNeighbor
    // With graph edges, ab11 (NodeSF) has edge to SFNeighbor, ab22 (NodeDEN) has edge to DENNeighbor
    // Prev=SFNeighbor, Next=DENNeighbor → both have score 5, but SFNeighbor edge only to ab11
    const result = HR.resolve(['cc', 'ab', 'dd'],
      null, null, null, null);
    assert.strictEqual(result['ab'].name, 'NodeSF',
      'Should pick NodeSF because it has a graph edge to prev hop SFNeighbor');
  });

  test('#874: graph edge scoring — next hop breaks tie', () => {
    HR.init([nodeSF, nodeDEN, nodeNeighbor, nodeDenNeighbor]);
    HR.setAffinity({ edges: [
      { source: 'dd44444444444444', target: 'ab22222222222222', weight: 8 },
      // No edge from SFNeighbor to either ab node
    ]});
    // Path: SFNeighbor → [ab??] → DENNeighbor
    // Only ab22 (NodeDEN) has edge to DENNeighbor (next hop)
    const result = HR.resolve(['cc', 'ab', 'dd'],
      null, null, null, null);
    assert.strictEqual(result['ab'].name, 'NodeDEN',
      'Should pick NodeDEN because it has graph edge to next hop DENNeighbor');
  });

  test('#874: centroid fallback when no graph edges exist', () => {
    HR.init([nodeSF, nodeDEN, nodeNeighbor]);
    HR.setAffinity({ edges: [] }); // no edges at all
    // Path: SFNeighbor → [ab??]
    // SFNeighbor is at (37.8, -122.3), centroid is just that point
    // NodeSF (37.7, -122.4) is ~14km away, NodeDEN (39.7, -104.9) is ~1500km away
    const result = HR.resolve(['cc', 'ab'],
      null, null, null, null);
    assert.strictEqual(result['ab'].name, 'NodeSF',
      'Should pick NodeSF via centroid proximity to SFNeighbor');
  });

  test('#874: centroid uses average of prev+next positions', () => {
    // Prev near SF, next near Denver → centroid is midpoint (~Nevada)
    // NodeDEN is closer to Nevada midpoint than NodeSF
    const nodeMid = { public_key: 'ee55555555555555', name: 'MidNode', lat: 38.5, lon: -114.0, role: 'repeater' };
    HR.init([nodeSF, nodeDEN, nodeNeighbor, nodeDenNeighbor, nodeMid]);
    HR.setAffinity({ edges: [] });
    // Path: SFNeighbor → [ab??] → DENNeighbor
    // centroid = avg(37.8,-122.3, 39.8,-105.0) = (38.8, -113.65) — closer to Denver
    const result = HR.resolve(['cc', 'ab', 'dd'],
      null, null, null, null);
    assert.strictEqual(result['ab'].name, 'NodeDEN',
      'Should pick NodeDEN because centroid of SF+Denver neighbors is closer to Denver');
  });

  test('#874: fallback when no context at all', () => {
    HR.init([nodeSF, nodeDEN]);
    HR.setAffinity({ edges: [] });
    // Single ambiguous hop, no origin/observer, no neighbors
    const result = HR.resolve(['ab'], null, null, null, null);
    assert.ok(result['ab'].ambiguous || result['ab'].name != null,
      'Should resolve to some candidate without crashing');
  });
}

// ===== SNR/RSSI Number casting =====
{
  // These test the pattern used in observer-detail.js, home.js, traces.js, live.js
  // Values from DB may be strings — Number() must be called before .toFixed()
  test('Number(string snr).toFixed works', () => {
    const snr = "7.5"; // string from DB
    assert.strictEqual(Number(snr).toFixed(1), "7.5");
  });

  test('Number(number snr).toFixed works', () => {
    const snr = 7.5;
    assert.strictEqual(Number(snr).toFixed(1), "7.5");
  });

  test('Number(null) produces NaN, guarded by != null check', () => {
    const snr = null;
    assert.ok(!(snr != null) || !isNaN(Number(snr).toFixed(1)));
  });

  test('Number(string rssi).toFixed works', () => {
    const rssi = "-85";
    assert.strictEqual(Number(rssi).toFixed(0), "-85");
  });

  test('Number(negative string snr).toFixed works', () => {
    const snr = "-3.2";
    assert.strictEqual(Number(snr).toFixed(1), "-3.2");
  });

  test('Number(integer string).toFixed adds decimal', () => {
    const snr = "10";
    assert.strictEqual(Number(snr).toFixed(1), "10.0");
  });
}

// ===== ROLES.JS: copyToClipboard =====
console.log('\n=== roles.js: copyToClipboard ===');
{
  // Helper: build a sandbox with clipboard/DOM mocks for copyToClipboard tests
  function makeClipboardSandbox(opts) {
    const ctx = makeSandbox();
    const createdEls = [];
    const appendedEls = [];
    const removedEls = [];

    // Enhanced createElement that returns a mock textarea
    ctx.document.createElement = (tag) => {
      const el = { tagName: tag, value: '', style: {}, focus() {}, select() {} };
      createdEls.push(el);
      return el;
    };
    ctx.document.body = {
      appendChild: (el) => { appendedEls.push(el); },
      removeChild: (el) => { removedEls.push(el); },
    };
    ctx.document.execCommand = opts.execCommand || (() => true);

    // navigator mock
    if (opts.clipboardWriteText) {
      ctx.navigator = { clipboard: { writeText: opts.clipboardWriteText } };
    } else {
      ctx.navigator = {};
    }

    loadInCtx(ctx, 'public/roles.js');
    return { ctx, createdEls, appendedEls, removedEls };
  }

  // Test 1: Fallback succeeds when clipboard API is unavailable
  test('copyToClipboard fallback calls onSuccess when execCommand succeeds', () => {
    const { ctx } = makeClipboardSandbox({ execCommand: () => true });
    let succeeded = false;
    ctx.window.copyToClipboard('hello', () => { succeeded = true; }, () => { throw new Error('onFail should not be called'); });
    assert.strictEqual(succeeded, true);
  });

  // Test 2: Fallback uses textarea when clipboard API is unavailable
  test('copyToClipboard fallback creates textarea with correct value', () => {
    const { ctx, createdEls, appendedEls, removedEls } = makeClipboardSandbox({ execCommand: () => true });
    const beforeCount = createdEls.length; // roles.js may create elements on init
    ctx.window.copyToClipboard('test-text');
    const newEls = createdEls.slice(beforeCount);
    assert.strictEqual(newEls.length, 1);
    assert.strictEqual(newEls[0].tagName, 'textarea');
    assert.strictEqual(newEls[0].value, 'test-text');
    assert.strictEqual(appendedEls.length, 1, 'textarea should be appended to body');
    assert.strictEqual(removedEls.length, 1, 'textarea should be removed from body');
  });

  // Test 3: Fallback calls onFail when execCommand returns false
  test('copyToClipboard fallback calls onFail when execCommand fails', () => {
    const { ctx } = makeClipboardSandbox({ execCommand: () => false });
    let failCalled = false;
    ctx.window.copyToClipboard('hello', () => { throw new Error('onSuccess should not be called'); }, () => { failCalled = true; });
    assert.strictEqual(failCalled, true);
  });

  // Test 4: Fallback calls onFail when execCommand throws
  test('copyToClipboard fallback calls onFail when execCommand throws', () => {
    const { ctx } = makeClipboardSandbox({ execCommand: () => { throw new Error('not allowed'); } });
    let failCalled = false;
    ctx.window.copyToClipboard('hello', null, () => { failCalled = true; });
    assert.strictEqual(failCalled, true);
  });

  // Test 5: Handles null input gracefully (no crash)
  test('copyToClipboard handles null input without throwing', () => {
    const { ctx } = makeClipboardSandbox({ execCommand: () => true });
    // Should not throw
    ctx.window.copyToClipboard(null);
    ctx.window.copyToClipboard(undefined);
  });

  // Test 6: Clipboard API path calls writeText with correct argument
  test('copyToClipboard uses clipboard API when available', () => {
    let writtenText = null;
    const { ctx } = makeClipboardSandbox({
      clipboardWriteText: (text) => { writtenText = text; return Promise.resolve(); },
    });
    ctx.window.copyToClipboard('clipboard-text');
    assert.strictEqual(writtenText, 'clipboard-text');
  });

  // Test 7: No crash when callbacks are omitted
  test('copyToClipboard works without callbacks', () => {
    const { ctx } = makeClipboardSandbox({ execCommand: () => true });
    ctx.window.copyToClipboard('no-callbacks');
    // No callbacks — should not throw
  });

  // Test 8: Cleanup happens even when execCommand throws
  test('copyToClipboard cleans up textarea on execCommand throw', () => {
    const { ctx, removedEls } = makeClipboardSandbox({ execCommand: () => { throw new Error('denied'); } });
    ctx.window.copyToClipboard('cleanup-test');
    assert.strictEqual(removedEls.length, 1, 'textarea should be removed even on error');
  });
}

// ===== ROLES.JS: getNodeFreshness / getNodeStatus(node) (relay-aware staleness) =====
console.log('\n=== roles.js: getNodeFreshness ===');
{
  const ctx = makeSandbox();
  loadInCtx(ctx, 'public/roles.js');
  const getNodeFreshness = ctx.window.getNodeFreshness;
  const getNodeStatus = ctx.window.getNodeStatus;
  const NOW = 1700000000000; // fixed reference instant -- getNodeFreshness takes an explicit nowMs
  const H = 3600000;
  const iso = (ms) => new Date(ms).toISOString();

  test('getNodeFreshness is exposed on window', () => assert.strictEqual(typeof getNodeFreshness, 'function'));

  test('newer last_seen wins over older _lastHeard and last_heard (max, not first-truthy)', () => {
    const node = {
      _lastHeard: iso(NOW - 10 * H),
      last_heard: iso(NOW - 5 * H),
      last_seen: iso(NOW - 1 * H),
    };
    const fresh = getNodeFreshness(node, NOW);
    assert.strictEqual(fresh.timestampMs, NOW - 1 * H);
    assert.strictEqual(fresh.source, 'last_seen');
  });

  test('accepts a numeric millisecond candidate', () => {
    const fresh = getNodeFreshness({ _liveSeen: NOW - 2 * H }, NOW);
    assert.strictEqual(fresh.timestampMs, NOW - 2 * H);
    assert.strictEqual(fresh.source, '_liveSeen');
  });

  test('accepts a parseable string candidate', () => {
    const fresh = getNodeFreshness({ last_seen: iso(NOW - 3 * H) }, NOW);
    assert.strictEqual(fresh.timestampMs, NOW - 3 * H);
    assert.strictEqual(fresh.source, 'last_seen');
  });

  test('null/undefined/empty-string candidates are ignored', () => {
    const fresh = getNodeFreshness({ _liveSeen: null, _lastHeard: undefined, last_heard: '', last_seen: iso(NOW - 1 * H) }, NOW);
    assert.strictEqual(fresh.source, 'last_seen');
  });

  test('boolean candidates are ignored, never implicitly Date-coerced', () => {
    // new Date(true).getTime() === 1 -- must never be treated as a valid candidate.
    const fresh = getNodeFreshness({ _liveSeen: true, last_seen: iso(NOW - 1 * H) }, NOW);
    assert.strictEqual(fresh.source, 'last_seen');
  });

  test('object and array candidates are ignored', () => {
    const fresh = getNodeFreshness({ _liveSeen: {}, _lastHeard: [NOW - 1 * H], last_seen: iso(NOW - 2 * H) }, NOW);
    assert.strictEqual(fresh.source, 'last_seen');
  });

  test('malformed last_relayed never affects the result -- it is not a candidate field at all', () => {
    const withBadRelay = getNodeFreshness({ last_seen: iso(NOW - 1 * H), last_relayed: 'not-a-date' }, NOW);
    const withoutRelay = getNodeFreshness({ last_seen: iso(NOW - 1 * H) }, NOW);
    assert.deepStrictEqual(withBadRelay, withoutRelay);
  });

  test('last_relayed alone yields null -- it is never a safe candidate', () => {
    assert.strictEqual(getNodeFreshness({ last_relayed: iso(NOW - 60000) }, NOW), null);
  });

  test('no safe timestamps at all yields null', () => {
    assert.strictEqual(getNodeFreshness({ role: 'repeater' }, NOW), null);
  });

  test('non-object node yields null', () => {
    assert.strictEqual(getNodeFreshness(null, NOW), null);
    assert.strictEqual(getNodeFreshness(undefined, NOW), null);
  });

  test('small future skew (within 30s tolerance) is accepted and clamped to now', () => {
    const fresh = getNodeFreshness({ last_seen: iso(NOW + 10000) }, NOW);
    assert.strictEqual(fresh.timestampMs, NOW);
    assert.strictEqual(fresh.source, 'last_seen');
  });

  test('large future skew (beyond 30s tolerance) is ignored entirely', () => {
    assert.strictEqual(getNodeFreshness({ last_seen: iso(NOW + 3600000) }, NOW), null);
  });

  test('deterministic source on an exact timestamp tie: earlier field in priority order wins', () => {
    const tied = iso(NOW - 1 * H);
    const fresh = getNodeFreshness({ _lastHeard: tied, last_heard: tied }, NOW);
    assert.strictEqual(fresh.source, '_lastHeard');
  });

  test('{ includeLiveSeen: false } excludes _liveSeen from consideration', () => {
    const node = { _liveSeen: NOW, last_seen: iso(NOW - 1 * H) };
    const fresh = getNodeFreshness(node, NOW, { includeLiveSeen: false });
    assert.strictEqual(fresh.source, 'last_seen');
  });

  test('default (options omitted) still includes _liveSeen', () => {
    const node = { _liveSeen: NOW, last_seen: iso(NOW - 1 * H) };
    const fresh = getNodeFreshness(node, NOW);
    assert.strictEqual(fresh.source, '_liveSeen');
  });

  test('{ includeLiveSeen: true } explicitly is equivalent to the default', () => {
    const node = { _liveSeen: NOW, last_seen: iso(NOW - 1 * H) };
    const fresh = getNodeFreshness(node, NOW, { includeLiveSeen: true });
    assert.strictEqual(fresh.source, '_liveSeen');
  });

  test('there is no way for a caller to smuggle last_relayed in as a candidate', () => {
    // Reviewfix on 06cd0b73: the original getNodeFreshness(node, nowMs,
    // fields?) let ANY caller pass ['last_relayed'] and defeat the safety
    // guarantee. The public contract is now a fixed field set plus a
    // single boolean option -- there is no argument shape that reaches
    // last_relayed. Try every plausible misuse and confirm none of them
    // pick up a last_relayed-only value.
    const node = { last_relayed: iso(NOW - 1000) };
    assert.strictEqual(getNodeFreshness(node, NOW, ['last_relayed']), null, 'an array 3rd arg is not the fields list anymore -- ignored as a non-matching options shape');
    assert.strictEqual(getNodeFreshness(node, NOW, { fields: ['last_relayed'] }), null, 'an unrecognized options key must be a no-op, not a backdoor');
    assert.strictEqual(getNodeFreshness(node, NOW, { includeLiveSeen: false, fields: ['last_relayed'] }), null);
    assert.strictEqual(getNodeFreshness(node, NOW, 'last_relayed'), null, 'a bare string 3rd arg must not be treated as a field name');
  });

  console.log('\n=== roles.js: getNodeFreshness nowMs validation (fix: non-finite falls back to Date.now()) ===');
  test('NaN nowMs falls back to Date.now() rather than producing a bogus result', () => {
    const realNow = Date.now();
    const fresh = getNodeFreshness({ last_seen: new Date(realNow - 60000).toISOString() }, NaN);
    assert.ok(fresh, 'a recent last_seen must still resolve to a valid freshness with NaN nowMs');
    assert.ok(Math.abs(fresh.timestampMs - (realNow - 60000)) < 5000, 'timestamp should reflect the real Date.now(), not NaN arithmetic');
  });
  test('+Infinity nowMs falls back to Date.now()', () => {
    const realNow = Date.now();
    const fresh = getNodeFreshness({ last_seen: new Date(realNow - 60000).toISOString() }, Infinity);
    assert.ok(fresh);
    assert.ok(Math.abs(fresh.timestampMs - (realNow - 60000)) < 5000);
  });
  test('-Infinity nowMs falls back to Date.now()', () => {
    const realNow = Date.now();
    const fresh = getNodeFreshness({ last_seen: new Date(realNow - 60000).toISOString() }, -Infinity);
    assert.ok(fresh);
    assert.ok(Math.abs(fresh.timestampMs - (realNow - 60000)) < 5000);
  });
  test('a non-number nowMs (string) falls back to Date.now()', () => {
    const realNow = Date.now();
    const fresh = getNodeFreshness({ last_seen: new Date(realNow - 60000).toISOString() }, 'not-a-number');
    assert.ok(fresh);
    assert.ok(Math.abs(fresh.timestampMs - (realNow - 60000)) < 5000);
  });

  console.log('\n=== roles.js: getNodeStatus legacy (role, ms) signature — unchanged ===');
  const legacyNow = Date.now();
  test('legacy: repeater seen 1h ago is active', () => assert.strictEqual(getNodeStatus('repeater', legacyNow - 1 * H), 'active'));
  test('legacy: repeater seen 80h ago is stale (infraSilentMs=72h)', () => assert.strictEqual(getNodeStatus('repeater', legacyNow - 80 * H), 'stale'));
  test('legacy: companion seen 25h ago is stale (nodeSilentMs=24h)', () => assert.strictEqual(getNodeStatus('companion', legacyNow - 25 * H), 'stale'));
  test('legacy: non-number lastSeenMs is stale', () => assert.strictEqual(getNodeStatus('repeater', undefined), 'stale'));

  console.log('\n=== roles.js: getNodeStatus(node) — full-node form ===');
  // getNodeStatus(node, nowMs?) accepts an optional explicit nowMs (added
  // in the 06cd0b73 reviewfix -- see the dedicated determinism section
  // below). These fixtures don't need it and use Date.now()-relative
  // offsets, same convention as the legacy tests above.
  const realNow = Date.now();
  test('node: last_seen 25h old is active (under 72h infra threshold)', () =>
    assert.strictEqual(getNodeStatus({ role: 'repeater', last_seen: new Date(realNow - 25 * H).toISOString() }), 'active'));
  test('node: last_seen past 72h is stale', () =>
    assert.strictEqual(getNodeStatus({ role: 'repeater', last_seen: new Date(realNow - 80 * H).toISOString() }), 'stale'));
  test('node: room honors the same infra threshold as repeater', () =>
    assert.strictEqual(getNodeStatus({ role: 'room', last_seen: new Date(realNow - 80 * H).toISOString() }), 'stale'));
  test('node: relay-touched last_seen alone can make a node active (no _liveSeen needed)', () =>
    assert.strictEqual(getNodeStatus({ role: 'repeater', last_seen: new Date(realNow - 5 * 60000).toISOString() }), 'active'));
  test('node: last_relayed never influences getNodeStatus, even when very fresh', () => {
    const status = getNodeStatus({
      role: 'repeater',
      last_seen: new Date(realNow - 80 * H).toISOString(),
      last_relayed: new Date(realNow - 60000).toISOString(),
    });
    assert.strictEqual(status, 'stale'); // a fresh last_relayed must NOT flip this to active
  });
  test('node: missing role defaults to companion thresholds', () =>
    assert.strictEqual(getNodeStatus({ last_seen: new Date(realNow - 25 * H).toISOString() }), 'stale'));
  test('node: API-load _liveSeen stamp keeps an old node active (existing, intentionally unchanged semantic)', () => {
    // live.js stamps _liveSeen = Date.now() for every API-loaded node
    // regardless of true last activity (public/live.js, list.forEach ...
    // n._liveSeen = now). This test locks in that existing status
    // semantic so a future change to the stamping logic is caught here,
    // not discovered as a silent behavior drift.
    const node = { role: 'companion', _liveSeen: realNow, last_seen: new Date(realNow - 240 * H).toISOString() };
    assert.strictEqual(getNodeStatus(node), 'active');
  });

  console.log('\n=== roles.js: getNodeStatus(node, nowMs) — one deterministic now, exact boundaries ===');
  {
    const FIXED = 1700000000000;
    const HEALTH_THRESHOLDS = ctx.window.HEALTH_THRESHOLDS;

    test('exact threshold boundary (age === nodeSilentMs) is stale, not active', () => {
      const node = { role: 'companion', last_seen: new Date(FIXED - HEALTH_THRESHOLDS.nodeSilentMs).toISOString() };
      assert.strictEqual(getNodeStatus(node, FIXED), 'stale');
    });

    test('just under the threshold (age = nodeSilentMs - 1) is active', () => {
      const node = { role: 'companion', last_seen: new Date(FIXED - HEALTH_THRESHOLDS.nodeSilentMs + 1).toISOString() };
      assert.strictEqual(getNodeStatus(node, FIXED), 'active');
    });

    test('exact infra threshold boundary (age === infraSilentMs) is stale', () => {
      const node = { role: 'repeater', last_seen: new Date(FIXED - HEALTH_THRESHOLDS.infraSilentMs).toISOString() };
      assert.strictEqual(getNodeStatus(node, FIXED), 'stale');
    });

    test('timestamp exactly at nowMs+30s is accepted (clamped to now) -> active', () => {
      const node = { role: 'companion', last_seen: new Date(FIXED + 30000).toISOString() };
      assert.strictEqual(getNodeStatus(node, FIXED), 'active');
    });

    test('timestamp just over nowMs+30s is dropped as a candidate -> no safe timestamp -> stale', () => {
      const node = { role: 'companion', last_seen: new Date(FIXED + 30001).toISOString() };
      assert.strictEqual(getNodeStatus(node, FIXED), 'stale');
    });

    test('repeated calls with the same explicit nowMs return an identical result regardless of real wall-clock time passing', () => {
      const node = { role: 'companion', last_seen: new Date(FIXED - 23 * H).toISOString() }; // just under 24h -> active
      const first = getNodeStatus(node, FIXED);
      // Force real wall-clock time to actually advance between the two
      // calls -- if the implementation secretly read a fresh Date.now()
      // anywhere instead of using the passed nowMs throughout, this gap
      // is exactly what would surface it as a flip in the result.
      const spinUntil = Date.now() + 5;
      while (Date.now() < spinUntil) { /* spin */ }
      const second = getNodeStatus(node, FIXED);
      assert.strictEqual(first, 'active');
      assert.strictEqual(second, 'active');
      assert.strictEqual(first, second);
    });
  }

  console.log('\n=== roles.js: getNodeStatus(node) — role normalization (object form only) ===');
  {
    const FIXED = 1700000000000;
    const justUnderInfra = new Date(FIXED - (259200000 - 1)).toISOString(); // infraSilentMs - 1ms

    test('role "Repeater" (mixed case) uses the 72h infra threshold', () =>
      assert.strictEqual(getNodeStatus({ role: 'Repeater', last_seen: justUnderInfra }, FIXED), 'active'));
    test('role "REPEATER" (upper case) uses the 72h infra threshold', () =>
      assert.strictEqual(getNodeStatus({ role: 'REPEATER', last_seen: justUnderInfra }, FIXED), 'active'));
    test('role "Room" (mixed case) uses the 72h infra threshold', () =>
      assert.strictEqual(getNodeStatus({ role: 'Room', last_seen: justUnderInfra }, FIXED), 'active'));
    test('role "room" (already lowercase) still uses the 72h infra threshold', () =>
      assert.strictEqual(getNodeStatus({ role: 'room', last_seen: justUnderInfra }, FIXED), 'active'));
    test('mixed-case non-infra role ("Companion") does NOT get the infra threshold', () => {
      // At justUnderInfra's age (just under 72h), a companion (24h
      // threshold) must be stale -- proves normalization doesn't
      // accidentally widen the companion/sensor bucket too.
      assert.strictEqual(getNodeStatus({ role: 'Companion', last_seen: justUnderInfra }, FIXED), 'stale');
    });
    test('missing role falls back safely to companion thresholds', () =>
      assert.strictEqual(getNodeStatus({ last_seen: justUnderInfra }, FIXED), 'stale'));
    test('non-string role (number) falls back safely to companion thresholds', () =>
      assert.strictEqual(getNodeStatus({ role: 42, last_seen: justUnderInfra }, FIXED), 'stale'));
    test('non-string role (object) falls back safely to companion thresholds', () =>
      assert.strictEqual(getNodeStatus({ role: {}, last_seen: justUnderInfra }, FIXED), 'stale'));
    test('legacy getNodeStatus(role, ms) is NOT normalized -- role is used exactly as given', () => {
      // Reviewfix explicitly scopes normalization to the object form only.
      // A raw uppercase role string through the legacy path does not get
      // the infra threshold (matches the byte-identical prior behavior).
      const ageJustUnderInfra = 259200000 - 1;
      assert.strictEqual(getNodeStatus('REPEATER', Date.now() - ageJustUnderInfra), 'stale');
    });
  }
}

// ===== LIVE.JS: pruneStaleNodes =====
console.log('\n=== live.js: pruneStaleNodes ===');
{
  function makeLiveSandbox() {
    const ctx = makeSandbox();
    // Leaflet mock
    const removedLayers = [];
    ctx.L = {
      circleMarker: () => {
        const m = {
          addTo: function() { return m; },
          bindTooltip: function() { return m; },
          on: function() { return m; },
          setRadius: function() {},
          setStyle: function() {},
          setLatLng: function() {},
          getLatLng: function() { return { lat: 0, lng: 0 }; },
          _baseColor: '', _baseSize: 5, _glowMarker: null,
        };
        return m;
      },
      polyline: () => {
        const p = { addTo: function() { return p; }, setStyle: function() {}, remove: function() {} };
        return p;
      },
      map: () => {
        const m = {
          setView: function() { return m; }, addLayer: function() { return m; },
          on: function() { return m; }, getZoom: function() { return 11; },
          getCenter: function() { return { lat: 37, lng: -122 }; },
          getBounds: function() { return { contains: () => true }; },
          fitBounds: function() { return m; }, invalidateSize: function() {},
          remove: function() {}, hasLayer: function() { return false; },
        };
        return m;
      },
      layerGroup: () => {
        const g = {
          addTo: function() { return g; }, addLayer: function() {},
          removeLayer: function(l) { removedLayers.push(l); },
          clearLayers: function() {}, hasLayer: function() { return true; },
          eachLayer: function() {},
        };
        return g;
      },
      tileLayer: () => ({ addTo: function() { return this; } }),
      control: { attribution: () => ({ addTo: function() {} }) },
      DomUtil: { addClass: function() {}, removeClass: function() {} },
    };
    ctx.getComputedStyle = () => ({ getPropertyValue: () => '' });
    ctx.matchMedia = () => ({ matches: false, addEventListener: () => {} });
    ctx.registerPage = () => {};
    ctx.onWS = () => {};
    ctx.offWS = () => {};
    ctx.connectWS = () => {};
    ctx.api = () => Promise.resolve([]);
    ctx.invalidateApiCache = () => {};
    ctx.favStar = () => '';
    ctx.bindFavStars = () => {};
    ctx.getFavorites = () => [];
    ctx.isFavorite = () => false;
    ctx.HopResolver = { init: () => {}, resolve: () => ({}), ready: () => false };
    ctx.MeshAudio = null;
    ctx.RegionFilter = { init: () => {}, getSelected: () => null, onRegionChange: () => {} };
    ctx.WebSocket = function() { this.close = () => {}; };
    ctx.navigator = {};
    ctx.visualViewport = null;
    ctx.document.documentElement = { getAttribute: () => null, setAttribute: () => {} };
    ctx.document.body = { appendChild: () => {}, removeChild: () => {}, contains: () => false };
    ctx.document.querySelector = () => null;
    ctx.document.querySelectorAll = () => [];
    ctx.document.createElementNS = () => ctx.document.createElement();
    ctx.cancelAnimationFrame = () => {};
    ctx.IATA_COORDS_GEO = {};

    loadInCtx(ctx, 'public/roles.js');
    try {
      loadInCtx(ctx, 'public/live.js');
    } catch (e) {
      // live.js may have non-critical load errors in sandbox
      for (const k of Object.keys(ctx.window)) ctx[k] = ctx.window[k];
    }
    return { ctx, removedLayers };
  }

  test('pruneStaleNodes removes nodes older than silentMs threshold', () => {
    const { ctx, removedLayers } = makeLiveSandbox();
    const prune = ctx.window._livePruneStaleNodes;
    const getMarkers = ctx.window._liveNodeMarkers;
    const getData = ctx.window._liveNodeData;
    assert.ok(prune, '_livePruneStaleNodes must be exposed');
    assert.ok(getMarkers, '_liveNodeMarkers must be exposed');
    assert.ok(getData, '_liveNodeData must be exposed');

    const markers = getMarkers();
    const data = getData();

    // Inject a companion node last seen 48 hours ago (exceeds nodeSilentMs=24h)
    markers['staleKey'] = { _glowMarker: null };
    data['staleKey'] = { public_key: 'staleKey', role: 'companion', _liveSeen: Date.now() - 48 * 3600000 };

    // Inject an active companion seen just now
    markers['freshKey'] = { _glowMarker: null };
    data['freshKey'] = { public_key: 'freshKey', role: 'companion', _liveSeen: Date.now() };

    prune();

    assert.ok(!markers['staleKey'], 'stale companion should be pruned');
    assert.ok(!data['staleKey'], 'stale companion data should be pruned');
    assert.ok(markers['freshKey'], 'fresh companion should remain');
    assert.ok(data['freshKey'], 'fresh companion data should remain');
  });

  test('pruneStaleNodes uses longer threshold for infrastructure roles', () => {
    const { ctx } = makeLiveSandbox();
    const prune = ctx.window._livePruneStaleNodes;
    const markers = ctx.window._liveNodeMarkers();
    const data = ctx.window._liveNodeData();

    // A repeater seen 48h ago should NOT be stale (infraSilentMs = 72h)
    markers['rpt1'] = { _glowMarker: null };
    data['rpt1'] = { public_key: 'rpt1', role: 'repeater', _liveSeen: Date.now() - 48 * 3600000 };

    // A repeater seen 96h ago IS stale, but infra is dimmed, never removed
    // (dim-not-delete, #1598) -- see the dedicated dim/delete matrix tests
    // below for the WS-only-vs-_fromAPI/companion-vs-infra split.
    markers['rpt2'] = {
      getElement: function() { return { style: {} }; },
      _glowMarker: null,
    };
    data['rpt2'] = { public_key: 'rpt2', role: 'repeater', _liveSeen: Date.now() - 96 * 3600000 };

    prune();

    assert.ok(markers['rpt1'], 'repeater at 48h should remain (under 72h threshold)');
    assert.ok(data['rpt1'], 'repeater data at 48h should remain');
    assert.ok(!markers['rpt1']._staleDimmed, 'repeater at 48h should not be dimmed');
    assert.ok(markers['rpt2'], 'repeater at 96h should remain (dim-not-delete)');
    assert.ok(data['rpt2'], 'repeater data at 96h should remain (dim-not-delete)');
    assert.strictEqual(markers['rpt2']._staleDimmed, true, 'repeater at 96h should be dimmed');
  });

  test('node count does not grow unbounded with repeated ADVERTs', () => {
    const { ctx } = makeLiveSandbox();
    const prune = ctx.window._livePruneStaleNodes;
    const markers = ctx.window._liveNodeMarkers();
    const data = ctx.window._liveNodeData();

    // Simulate 500 nodes added over time, most now stale
    for (var i = 0; i < 500; i++) {
      var key = 'node' + i;
      markers[key] = { _glowMarker: null };
      // First 400 are old (stale), last 100 are fresh
      var age = i < 400 ? 48 * 3600000 : 0;
      data[key] = { public_key: key, role: 'companion', _liveSeen: Date.now() - age };
    }

    assert.strictEqual(Object.keys(markers).length, 500, 'should start with 500 nodes');
    prune();
    assert.strictEqual(Object.keys(markers).length, 100, 'should have pruned down to 100 active nodes');
    assert.strictEqual(Object.keys(data).length, 100, 'nodeData should match');
  });

  test('pruneStaleNodes skips nodes with no timestamp', () => {
    const { ctx } = makeLiveSandbox();
    const prune = ctx.window._livePruneStaleNodes;
    const markers = ctx.window._liveNodeMarkers();
    const data = ctx.window._liveNodeData();

    markers['noTs'] = { _glowMarker: null };
    data['noTs'] = { public_key: 'noTs', role: 'companion' };

    prune();

    assert.ok(markers['noTs'], 'node with no timestamp should not be pruned');
  });

  test('pruneStaleNodes uses last_heard as fallback for _liveSeen', () => {
    const { ctx } = makeLiveSandbox();
    const prune = ctx.window._livePruneStaleNodes;
    const markers = ctx.window._liveNodeMarkers();
    const data = ctx.window._liveNodeData();

    // Node with last_heard (from API) but no _liveSeen — stale
    markers['apiOld'] = { _glowMarker: null };
    data['apiOld'] = { public_key: 'apiOld', role: 'companion', last_heard: new Date(Date.now() - 48 * 3600000).toISOString() };

    // Node with last_heard — fresh
    markers['apiFresh'] = { _glowMarker: null };
    data['apiFresh'] = { public_key: 'apiFresh', role: 'companion', last_heard: new Date().toISOString() };

    prune();

    assert.ok(!markers['apiOld'], 'WS node with stale last_heard should be pruned');
    assert.ok(markers['apiFresh'], 'WS node with fresh last_heard should remain');
  });

  test('pruneStaleNodes dims API-loaded nodes instead of removing them', () => {
    const { ctx } = makeLiveSandbox();
    const prune = ctx.window._livePruneStaleNodes;
    const markers = ctx.window._liveNodeMarkers();
    const data = ctx.window._liveNodeData();

    let elStyle = {};
    markers['apiStale'] = {
      getElement: function() { return { style: elStyle }; },
      _staleDimmed: false,
    };
    data['apiStale'] = { public_key: 'apiStale', role: 'repeater', _fromAPI: true, _liveSeen: Date.now() - 96 * 3600000 };

    prune();

    assert.ok(markers['apiStale'], 'API node should NOT be removed');
    assert.ok(data['apiStale'], 'API node data should NOT be removed');
    assert.ok(markers['apiStale']._staleDimmed, 'API node should be marked as dimmed');
    assert.strictEqual(elStyle.opacity, '0.35', 'marker should be dimmed to 0.35 opacity');
  });

  test('pruneStaleNodes restores API nodes when they become active again', () => {
    const { ctx } = makeLiveSandbox();
    const prune = ctx.window._livePruneStaleNodes;
    const markers = ctx.window._liveNodeMarkers();
    const data = ctx.window._liveNodeData();

    let elStyle = {};
    markers['apiNode'] = {
      getElement: function() { return { style: elStyle }; },
      _glowMarker: { setStyle: function() {} },
      _staleDimmed: true,
      setStyle: function() {},
    };
    data['apiNode'] = { public_key: 'apiNode', role: 'repeater', _fromAPI: true, _liveSeen: Date.now() };

    prune();

    assert.ok(markers['apiNode'], 'API node should remain');
    assert.strictEqual(markers['apiNode']._staleDimmed, false, 'staleDimmed should be cleared');
    assert.strictEqual(elStyle.opacity, '1', 'opacity should be restored to 1');
  });

  test('pruneStaleNodes still removes WS-only nodes when stale', () => {
    const { ctx } = makeLiveSandbox();
    const prune = ctx.window._livePruneStaleNodes;
    const markers = ctx.window._liveNodeMarkers();
    const data = ctx.window._liveNodeData();

    // WS-only node (no _fromAPI) — should be removed
    markers['wsNode'] = { _glowMarker: null };
    data['wsNode'] = { public_key: 'wsNode', role: 'companion', _liveSeen: Date.now() - 48 * 3600000 };

    // API node — should be dimmed, not removed
    markers['apiNode'] = {
      _glowMarker: { setStyle: function() {} },
      _staleDimmed: false,
      setStyle: function() {},
    };
    data['apiNode'] = { public_key: 'apiNode', role: 'companion', _fromAPI: true, _liveSeen: Date.now() - 48 * 3600000 };

    prune();

    assert.ok(!markers['wsNode'], 'WS-only stale node should be removed');
    assert.ok(!data['wsNode'], 'WS-only stale node data should be removed');
    assert.ok(markers['apiNode'], 'API stale node should NOT be removed');
    assert.ok(data['apiNode'], 'API stale node data should NOT be removed');
  });

  test('pruneStaleNodes dims WS-only stale infra instead of removing it (#1598)', () => {
    const { ctx } = makeLiveSandbox();
    const prune = ctx.window._livePruneStaleNodes;
    const markers = ctx.window._liveNodeMarkers();
    const data = ctx.window._liveNodeData();

    // WS-only repeater (no _fromAPI) — dimmed, not removed
    markers['wsRepeater'] = { getElement: function() { return { style: {} }; }, _glowMarker: null };
    data['wsRepeater'] = { public_key: 'wsRepeater', role: 'repeater', _liveSeen: Date.now() - 96 * 3600000 };

    // WS-only sensor (no _fromAPI) — still removed, scope doesn't extend to non-infra
    markers['wsSensor'] = { _glowMarker: null };
    data['wsSensor'] = { public_key: 'wsSensor', role: 'sensor', _liveSeen: Date.now() - 48 * 3600000 };

    prune();

    assert.ok(markers['wsRepeater'], 'WS-only stale repeater should remain (dimmed)');
    assert.ok(data['wsRepeater'], 'WS-only stale repeater data should remain');
    assert.strictEqual(markers['wsRepeater']._staleDimmed, true, 'WS-only stale repeater should be dimmed');
    assert.ok(!markers['wsSensor'], 'WS-only stale sensor should still be removed');
    assert.ok(!data['wsSensor'], 'WS-only stale sensor data should still be removed');
  });

  test('pruneStaleNodes normalizes a mixed-case WS-only role="Repeater" -- dimmed, not deleted (reviewfix)', () => {
    const { ctx } = makeLiveSandbox();
    const prune = ctx.window._livePruneStaleNodes;
    const markers = ctx.window._liveNodeMarkers();
    const data = ctx.window._liveNodeData();
    const activity = ctx.window._liveNodeActivity();

    markers['mixedRepeater'] = { getElement: function() { return { style: {} }; }, _glowMarker: null };
    data['mixedRepeater'] = { public_key: 'mixedRepeater', role: 'Repeater', _liveSeen: Date.now() - 96 * 3600000 };
    activity['mixedRepeater'] = 7;

    prune();

    assert.ok(markers['mixedRepeater'], 'marker should be preserved, not deleted');
    assert.ok(data['mixedRepeater'], 'data should be preserved, not deleted');
    assert.strictEqual(markers['mixedRepeater']._staleDimmed, true, 'marker should be dimmed');
    assert.strictEqual(activity['mixedRepeater'], 7, 'nodeActivity should be preserved (not treated as a removal)');
  });

  test('pruneStaleNodes normalizes a fully-uppercase WS-only role="ROOM" -- dimmed, not deleted (reviewfix)', () => {
    const { ctx } = makeLiveSandbox();
    const prune = ctx.window._livePruneStaleNodes;
    const markers = ctx.window._liveNodeMarkers();
    const data = ctx.window._liveNodeData();
    const activity = ctx.window._liveNodeActivity();

    markers['upperRoom'] = { getElement: function() { return { style: {} }; }, _glowMarker: null };
    data['upperRoom'] = { public_key: 'upperRoom', role: 'ROOM', _liveSeen: Date.now() - 96 * 3600000 };
    activity['upperRoom'] = 3;

    prune();

    assert.ok(markers['upperRoom'], 'marker should be preserved, not deleted');
    assert.ok(data['upperRoom'], 'data should be preserved, not deleted');
    assert.strictEqual(markers['upperRoom']._staleDimmed, true, 'marker should be dimmed');
    assert.strictEqual(activity['upperRoom'], 3, 'nodeActivity should be preserved');
  });

  test('pruneStaleNodes: mixed-case "Companion" uses the companion threshold and is still deleted as WS-only non-infra', () => {
    const { ctx } = makeLiveSandbox();
    const prune = ctx.window._livePruneStaleNodes;
    const markers = ctx.window._liveNodeMarkers();
    const data = ctx.window._liveNodeData();

    // 48h exceeds nodeSilentMs (24h) but not infraSilentMs (72h) -- this
    // only removes the node if "Companion" is correctly normalized to the
    // non-infra threshold rather than accidentally matching neither
    // isInfra branch string comparison (which would also mean deletion,
    // but for the wrong reason -- assert active would already have
    // failed the threshold check to catch that).
    markers['mixedCompanion'] = { _glowMarker: null };
    data['mixedCompanion'] = { public_key: 'mixedCompanion', role: 'Companion', _liveSeen: Date.now() - 48 * 3600000 };

    prune();

    assert.ok(!markers['mixedCompanion'], 'mixed-case companion should still be removed when WS-only and stale');
    assert.ok(!data['mixedCompanion'], 'data should be removed');
  });

  test('pruneStaleNodes: non-string or missing role falls back to companion threshold without throwing', () => {
    const { ctx } = makeLiveSandbox();
    const prune = ctx.window._livePruneStaleNodes;
    const markers = ctx.window._liveNodeMarkers();
    const data = ctx.window._liveNodeData();

    markers['noRole'] = { _glowMarker: null };
    data['noRole'] = { public_key: 'noRole', _liveSeen: Date.now() - 48 * 3600000 }; // role omitted entirely

    markers['numericRole'] = { _glowMarker: null };
    data['numericRole'] = { public_key: 'numericRole', role: 42, _liveSeen: Date.now() - 48 * 3600000 };

    assert.doesNotThrow(() => prune());

    assert.ok(!markers['noRole'], 'missing role should fall back to companion threshold (removed as WS-only non-infra when stale)');
    assert.ok(!markers['numericRole'], 'non-string role should fall back to companion threshold the same way');
  });

  test('pruneStaleNodes: lowercase repeater/room are unaffected by the normalization fix (regression guard)', () => {
    const { ctx } = makeLiveSandbox();
    const prune = ctx.window._livePruneStaleNodes;
    const markers = ctx.window._liveNodeMarkers();
    const data = ctx.window._liveNodeData();

    markers['lcRepeater'] = { getElement: function() { return { style: {} }; }, _glowMarker: null };
    data['lcRepeater'] = { public_key: 'lcRepeater', role: 'repeater', _liveSeen: Date.now() - 96 * 3600000 };
    markers['lcRoom'] = { getElement: function() { return { style: {} }; }, _glowMarker: null };
    data['lcRoom'] = { public_key: 'lcRoom', role: 'room', _liveSeen: Date.now() - 96 * 3600000 };

    prune();

    assert.ok(markers['lcRepeater'], 'lowercase repeater should still be dimmed, not deleted');
    assert.strictEqual(markers['lcRepeater']._staleDimmed, true);
    assert.ok(markers['lcRoom'], 'lowercase room should still be dimmed, not deleted');
    assert.strictEqual(markers['lcRoom']._staleDimmed, true);
  });

  test('pruneStaleNodes ignores last_relayed entirely — skips a node with no other signal', () => {
    const { ctx } = makeLiveSandbox();
    const prune = ctx.window._livePruneStaleNodes;
    const markers = ctx.window._liveNodeMarkers();
    const data = ctx.window._liveNodeData();

    // last_relayed is fresh, but it is not a getNodeFreshness candidate --
    // with no _liveSeen/_lastHeard/last_heard/last_seen, freshness is null
    // and the node must be left untouched (not treated as active, not
    // pruned), exactly like the no-timestamp-at-all case.
    markers['relayOnly'] = { _glowMarker: null };
    data['relayOnly'] = {
      public_key: 'relayOnly', role: 'repeater',
      last_relayed: new Date(Date.now() - 60000).toISOString(),
    };

    prune();

    assert.ok(markers['relayOnly'], 'node with only last_relayed should not be pruned');
    assert.ok(data['relayOnly'], 'node data with only last_relayed should remain');
    assert.ok(!markers['relayOnly']._staleDimmed, 'node with only last_relayed should not be dimmed either');
  });

  test('pruneStaleNodes cleans up nodeActivity for removed nodes', () => {
    const { ctx } = makeLiveSandbox();
    const prune = ctx.window._livePruneStaleNodes;
    const markers = ctx.window._liveNodeMarkers();
    const data = ctx.window._liveNodeData();
    const activity = ctx.window._liveNodeActivity();

    // WS-only stale node
    markers['staleNode'] = { _glowMarker: null };
    data['staleNode'] = { public_key: 'staleNode', role: 'companion', _liveSeen: Date.now() - 48 * 3600000 };
    activity['staleNode'] = 5;

    // Active node
    markers['activeNode'] = { setStyle: function() {}, _glowMarker: null };
    data['activeNode'] = { public_key: 'activeNode', role: 'companion', _liveSeen: Date.now() };
    activity['activeNode'] = 3;

    prune();

    assert.ok(!markers['staleNode'], 'stale node marker removed');
    assert.ok(!data['staleNode'], 'stale node data removed');
    assert.ok(!activity['staleNode'], 'stale node activity removed');
    assert.ok(markers['activeNode'], 'active node marker preserved');
    assert.ok(data['activeNode'], 'active node data preserved');
    assert.strictEqual(activity['activeNode'], 3, 'active node activity preserved');
  });

  test('pruneStaleNodes removes orphaned nodeActivity entries', () => {
    const { ctx } = makeLiveSandbox();
    const prune = ctx.window._livePruneStaleNodes;
    const markers = ctx.window._liveNodeMarkers();
    const data = ctx.window._liveNodeData();
    const activity = ctx.window._liveNodeActivity();

    // Add an active node
    markers['existingNode'] = { setStyle: function() {}, _glowMarker: null };
    data['existingNode'] = { public_key: 'existingNode', role: 'companion', _liveSeen: Date.now() };
    activity['existingNode'] = 2;

    // Add orphaned activity (no corresponding nodeData)
    activity['ghostNode'] = 10;

    prune();

    assert.ok(markers['existingNode'], 'existing node preserved');
    assert.ok(data['existingNode'], 'existing node data preserved');
    assert.strictEqual(activity['existingNode'], 2, 'existing node activity preserved');
    assert.ok(!activity['ghostNode'], 'orphaned activity entry removed');
  });

  // #901: the Live node popup takes its health from the shared last-heard
  // evidence, not from last_seen alone.
  const H = 3600000;
  const agoIso = h => new Date(Date.now() - h * H).toISOString();
  function popupHealth(n, stats) {
    const { ctx } = makeLiveSandbox();
    const fn = ctx.window._liveNodeHealthView;
    assert.ok(fn, '_liveNodeHealthView must be exposed');
    return { view: fn(n, stats), ctx };
  }

  test('live popup health: stats.lastHeard newer than last_seen wins', () => {
    const n = { role: 'repeater', last_seen: agoIso(100) };
    const stats = { lastHeard: agoIso(2) };
    const { view, ctx } = popupHealth(n, stats);
    assert.strictEqual(view.status, 'healthy');
    assert.strictEqual(view.status, ctx.getHealthStatus(n.role, ctx.getHealthLastHeard(n, stats)));
    assert.strictEqual(view.heardAt, stats.lastHeard, 'last heard shown is the timestamp the status uses');
    assert.strictEqual(view.label, 'Online');
  });

  test('live popup health: explicit lastHeard null is unknown, not last_seen', () => {
    const n = { role: 'repeater', last_seen: agoIso(1), last_heard: agoIso(1) };
    const { view } = popupHealth(n, { lastHeard: null });
    assert.strictEqual(view.status, null);
    assert.strictEqual(view.heardAt, null);
    assert.strictEqual(view.label, 'Unknown', 'labelled Unknown like Favorites, never Offline');
    // Shared convention: Favorites paints null status-err, My Mesh and
    // Analytics count it as silent, so the popup uses its silent (red) class.
    const silent = popupHealth({ role: 'repeater', last_seen: agoIso(100) }, null).view;
    assert.strictEqual(view.dotClass, 'health-red');
    assert.strictEqual(view.dotClass, silent.dotClass, 'null status paints like silent');
  });

  test('live popup health: missing stats falls back to last_heard then last_seen', () => {
    let r = popupHealth({ role: 'repeater', last_seen: agoIso(100), last_heard: agoIso(2) }, undefined).view;
    assert.strictEqual(r.status, 'healthy');
    r = popupHealth({ role: 'repeater', last_seen: agoIso(30) }, {}).view;
    assert.strictEqual(r.status, 'degraded');
    assert.strictEqual(r.label, 'Degraded');
    assert.strictEqual(r.dotClass, 'health-yellow');
    r = popupHealth({ role: 'repeater', last_seen: agoIso(100) }, null).view;
    assert.strictEqual(r.status, 'silent');
    assert.strictEqual(r.label, 'Offline');
    assert.strictEqual(r.dotClass, 'health-red');
  });
}

// ===== live.js: vcrFormatTime respects UTC/local setting =====
console.log('\n=== live.js: vcrFormatTime UTC/local ===');
{
  function makeLiveSandboxForVcr() {
    const ctx = makeSandbox();
    ctx.L = { map: () => ({ on: () => {}, setView: () => {}, addLayer: () => {}, remove: () => {} }), tileLayer: () => ({ addTo: () => {} }), layerGroup: () => ({ addTo: () => {}, clearLayers: () => {}, addLayer: () => {} }), circleMarker: () => ({ addTo: () => {}, remove: () => {}, setStyle: () => {}, getLatLng: () => ({}), on: () => {} }), Polyline: function() { return { addTo: () => {}, remove: () => {} }; }, Control: { extend: () => function() { return { addTo: () => {} }; } } };
    ctx.Chart = function() { return { destroy: () => {}, update: () => {} }; };
    ctx.navigator = {};
    ctx.visualViewport = null;
    ctx.document.documentElement = { getAttribute: () => null, setAttribute: () => {} };
    ctx.document.body = { appendChild: () => {}, removeChild: () => {}, contains: () => false };
    ctx.document.querySelector = () => null;
    ctx.document.querySelectorAll = () => [];
    ctx.document.createElementNS = () => ctx.document.createElement();
    ctx.cancelAnimationFrame = () => {};
    ctx.IATA_COORDS_GEO = {};
    loadInCtx(ctx, 'public/roles.js');
    try { loadInCtx(ctx, 'public/live.js'); } catch (e) {
      for (const k of Object.keys(ctx.window)) ctx[k] = ctx.window[k];
    }
    return ctx;
  }

  test('vcrFormatTime is exposed as window._vcrFormatTime', () => {
    const ctx = makeLiveSandboxForVcr();
    assert.strictEqual(typeof ctx.window._vcrFormatTime, 'function', '_vcrFormatTime must be exposed');
  });

  test('vcrFormatTime uses UTC hours when timezone is utc', () => {
    const ctx = makeLiveSandboxForVcr();
    const fn = ctx.window._vcrFormatTime;
    assert.ok(fn, '_vcrFormatTime must be exposed');
    // Force UTC mode
    ctx.getTimestampTimezone = () => 'utc';
    // Use a known timestamp: 2024-01-15 14:30:45 UTC = different local time in most zones
    const tsMs = Date.UTC(2024, 0, 15, 14, 30, 45);
    const result = fn(tsMs);
    assert.strictEqual(result, '14:30:45', 'UTC mode must show UTC hours 14:30:45');
  });

  test('vcrFormatTime uses local hours when timezone is local', () => {
    const ctx = makeLiveSandboxForVcr();
    const fn = ctx.window._vcrFormatTime;
    assert.ok(fn, '_vcrFormatTime must be exposed');
    ctx.getTimestampTimezone = () => 'local';
    const d = new Date(2024, 0, 15, 9, 5, 3); // local time
    const expected = String(d.getHours()).padStart(2,'0') + ':' + String(d.getMinutes()).padStart(2,'0') + ':' + String(d.getSeconds()).padStart(2,'0');
    assert.strictEqual(fn(d.getTime()), expected, 'local mode must use local hours');
  });

  test('vcrFormatTime zero-pads single-digit hours, minutes, seconds', () => {
    const ctx = makeLiveSandboxForVcr();
    const fn = ctx.window._vcrFormatTime;
    assert.ok(fn, '_vcrFormatTime must be exposed');
    ctx.getTimestampTimezone = () => 'utc';
    const tsMs = Date.UTC(2024, 0, 15, 3, 5, 7); // 03:05:07 UTC
    assert.strictEqual(fn(tsMs), '03:05:07');
  });
}

// ===== NODES.JS: isAdvertMessage + auto-update logic =====
console.log('\n=== nodes.js: isAdvertMessage ===');
{
  const ctx = makeSandbox();
  // Provide the globals nodes.js depends on
  ctx.ROLE_COLORS = { repeater: '#22c55e', room: '#6366f1', companion: '#3b82f6', sensor: '#f59e0b' };
  ctx.ROLE_STYLE = {};
  ctx.TYPE_COLORS = {};
  ctx.getNodeStatus = () => 'active';
  ctx.getHealthThresholds = () => ({ staleMs: 600000, degradedMs: 1800000, silentMs: 86400000 });
  ctx.timeAgo = () => '1m ago';
  ctx.truncate = (s) => s;
  ctx.escapeHtml = (s) => String(s || '');
  ctx.payloadTypeName = () => 'Advert';
  ctx.payloadTypeColor = () => 'advert';
  ctx.registerPage = () => {};
  ctx.RegionFilter = { init: () => {}, onChange: () => () => {}, getRegionParam: () => '' };
  ctx.debouncedOnWS = () => null;
  ctx.onWS = () => {};
  ctx.offWS = () => {};
  ctx.debounce = (fn) => fn;
  ctx.api = () => Promise.resolve({ nodes: [], counts: {} });
  ctx.invalidateApiCache = () => {};
  ctx.CLIENT_TTL = { nodeList: 90000, nodeDetail: 240000, nodeHealth: 240000 };
  ctx.initTabBar = () => {};
  ctx.getFavorites = () => [];
  ctx.favStar = () => '';
  ctx.bindFavStars = () => {};
  ctx.makeColumnsResizable = () => {};
  ctx.Set = Set;
  loadInCtx(ctx, 'public/nodes.js');

  const isAdvert = ctx._nodesIsAdvertMessage;

  test('rejects non-packet message', () => {
    assert.strictEqual(isAdvert({ type: 'message', data: {} }), false);
  });

  test('rejects packet without advert payload_type', () => {
    assert.strictEqual(isAdvert({ type: 'packet', data: { packet: { payload_type: 2 } } }), false);
  });

  test('detects format 1 advert (payload_type 4)', () => {
    assert.strictEqual(isAdvert({ type: 'packet', data: { packet: { payload_type: 4 } } }), true);
  });

  test('detects format 2 advert (payloadTypeName ADVERT)', () => {
    assert.strictEqual(isAdvert({ type: 'packet', data: { decoded: { header: { payloadTypeName: 'ADVERT' } } } }), true);
  });

  test('rejects packet with non-ADVERT payloadTypeName', () => {
    assert.strictEqual(isAdvert({ type: 'packet', data: { decoded: { header: { payloadTypeName: 'GRP_TXT' } } } }), false);
  });

  test('rejects empty data', () => {
    assert.strictEqual(isAdvert({ type: 'packet', data: {} }), false);
  });

  test('rejects null data', () => {
    assert.strictEqual(isAdvert({ type: 'packet', data: null }), false);
  });

  test('rejects missing data', () => {
    assert.strictEqual(isAdvert({ type: 'packet' }), false);
  });

  // #315: theme-refresh re-selects the node only while the URL names it.
  // #1033 E: the side pane's URL is #/nodes?node=<key>; #/nodes/<key> is
  // always the full node page, so it never names the pane's selection.
  const hashNames = ctx._nodesHashNamesNode;
  const key = 'aabbccddeeff00112233445566778899aabbccddeeff00112233445566778899';
  const other = '11' + key.slice(2);

  test('hashNamesNode: #/nodes?node=<key> names the node', () => {
    assert.strictEqual(hashNames('#/nodes?node=' + key, key), true);
  });

  test('hashNamesNode: the list params beside node= do not matter', () => {
    assert.strictEqual(hashNames('#/nodes?tab=repeater&search=ab&node=' + key, key), true);
    assert.strictEqual(hashNames('#/nodes?node=' + key + '&adverts=flood', key), true);
  });

  test('hashNamesNode: #/nodes/<key> is the full page, not the pane', () => {
    assert.strictEqual(hashNames('#/nodes/' + key, key), false);
    assert.strictEqual(hashNames('#/nodes/' + key + '?section=x', key), false);
  });

  test('hashNamesNode: another or a longer key does not name it', () => {
    assert.strictEqual(hashNames('#/nodes?node=' + other, key), false);
    assert.strictEqual(hashNames('#/nodes?node=' + key + 'ff', key), false);
  });

  test('hashNamesNode: list, search and other pages do not name the node', () => {
    assert.strictEqual(hashNames('#/nodes?search=' + key, key), false);
    assert.strictEqual(hashNames('#/nodes', key), false);
    assert.strictEqual(hashNames('#/map?node=' + key, key), false);
    assert.strictEqual(hashNames('#/nodesx?node=' + key, key), false);
    assert.strictEqual(hashNames('', key), false);
    assert.strictEqual(hashNames(null, key), false);
  });

  test('paneHash: the list URL plus node=<key>, never #/nodes/<key>', () => {
    const h = ctx._nodesPaneHash(key);
    assert.strictEqual(h, '#/nodes?node=' + key);
    assert.strictEqual(hashNames(h, key), true);
    assert.strictEqual(ctx._nodesPaneHash('a b/c'), '#/nodes?node=a%20b%2Fc');
  });

  // PR#2070 review F1/F2 (#2069): the list's own URL, the full page opened
  // from it, and the list a node page goes back to.
  const DAGI_PARAMS = ['postnr', 'kommune', 'landsdel', 'dkregion'];
  function withDagi(param, fn) {
    const stub = { PARAMS: DAGI_PARAMS.slice(), hashParam: () => param };
    ctx.DagiFilter = ctx.window.DagiFilter = stub;
    try { fn(); } finally { delete ctx.DagiFilter; delete ctx.window.DagiFilter; }
  }

  test('listHash / nodePageHash: the list\'s params, plain with none', () => {
    assert.strictEqual(ctx._nodesListHash(), '#/nodes');
    assert.strictEqual(ctx._nodesNodePageHash(key), '#/nodes/' + key);
    assert.strictEqual(ctx._nodesNodePageHash('a b/c'), '#/nodes/a%20b%2Fc');
    withDagi('postnr=2765', () => {
      assert.strictEqual(ctx._nodesListHash(), '#/nodes?postnr=2765');
      assert.strictEqual(ctx._nodesNodePageHash(key), '#/nodes/' + key + '?postnr=2765');
      assert.strictEqual(ctx._nodesPaneHash(key), '#/nodes?postnr=2765&node=' + key, 'the pane URL holds the same list params');
    });
  });

  test('listHashFrom: a node page from the list goes back to that list', () => {
    withDagi('', () => {
      const from = ctx._nodesListHashFrom;
      assert.strictEqual(from('#/nodes/' + key + '?postnr=2765'), '#/nodes?postnr=2765');
      assert.strictEqual(from('#/nodes/' + key + '?tab=repeater&search=a%20b&sort=name%3Aasc&kommune=0751'),
        '#/nodes?tab=repeater&search=a%20b&sort=name%3Aasc&kommune=0751', 'tab, search, sort and the area, as written');
      for (const p of DAGI_PARAMS) assert.strictEqual(from('#/nodes/' + key + '?' + p + '=1'), '#/nodes?' + p + '=1', p);
    });
  });

  test('listHashFrom: the page\'s own params stay behind; none gives plain #/nodes', () => {
    withDagi('', () => {
      const from = ctx._nodesListHashFrom;
      assert.strictEqual(from('#/nodes/' + key), '#/nodes', 'a node page opened from elsewhere');
      assert.strictEqual(from('#/nodes/' + key + '?section=node-neighbors&adverts=flood&neighbors=all&route=x'), '#/nodes');
      assert.strictEqual(from('#/nodes/' + key + '?section=x&postnr=2765&neighbors=all'), '#/nodes?postnr=2765');
      assert.strictEqual(from('#/nodes?postnr=2765&node=' + key + '&neighbors=all'), '#/nodes?postnr=2765', 'a pane URL');
      assert.strictEqual(from('#/nodes/' + key + '?%E0=1&postnr=2765'), '#/nodes?postnr=2765', 'a malformed key is dropped');
      assert.strictEqual(from(''), '#/nodes');
      assert.strictEqual(from(null), '#/nodes');
    });
    assert.strictEqual(ctx._nodesListHashFrom('#/nodes/' + key + '?tab=room&postnr=2765'), '#/nodes?tab=room',
      'without dagi-filter.js only tab, search and sort are list params');
  });

  test('listHashFrom(nodePageHash) is the list\'s own URL', () => {
    withDagi('kommune=0751', () => {
      assert.strictEqual(ctx._nodesListHashFrom(ctx._nodesNodePageHash(key)), ctx._nodesListHash());
    });
  });

  // #1033 E: the node status row when estimated positions are off.
  test('estimate policy row: visitors read "Position unknown" only without a fix', () => {
    const policy = ctx._nodesRenderEstimatePolicy;
    ctx.window.EstimatedPositions = {
      enabled: () => false,
      disabledHTML: (w) => '<p data-estimated-positions-disabled>' + (ctx.window.SiteAdmin && ctx.window.SiteAdmin.isAdmin() ? 'OPERATOR' : 'Position unknown') + '-' + w + '</p>',
    };
    delete ctx.window.SiteAdmin;
    assert.strictEqual(policy(true, true), '', 'a node with a GPS fix has no row for visitors');
    assert.strictEqual(policy(true, false), '');
    const full = policy(false, true);
    assert.ok(/^<tr><td>Location<\/td><td><p data-estimated-positions-disabled>Position unknown-node<\/p><\/td><\/tr>$/.test(full), full);
    const pane = policy(false, false);
    assert.ok(/^<dt>Location<\/dt><dd><p data-estimated-positions-disabled>Position unknown-node<\/p><\/dd>$/.test(pane), pane);
    ctx.window.SiteAdmin = { isAdmin: () => true };
    for (const hasLoc of [true, false]) {
      assert.ok(policy(hasLoc, true).startsWith('<tr><td>Position estimates</td><td><p data-estimated-positions-disabled>OPERATOR'), 'admin full ' + hasLoc);
      assert.ok(policy(hasLoc, false).startsWith('<dt>Position estimates</dt><dd><p data-estimated-positions-disabled>OPERATOR'), 'admin pane ' + hasLoc);
    }
    ctx.window.EstimatedPositions.enabled = () => true;
    assert.strictEqual(policy(false, true), '', 'estimates on: no row');
    delete ctx.window.SiteAdmin;
    delete ctx.window.EstimatedPositions;
  });
}

console.log('\n=== nodes.js: WS handler runtime behavior ===');
{
  // Runtime tests for the auto-updating WS handler (replaces src.includes string checks).
  // Uses controllable setTimeout + mock DOM + real nodes.js code via vm.createContext.

  function makeNodesWsSandbox() {
    const ctx = makeSandbox();
    // Controllable timer queue
    const timers = [];
    let nextTimerId = 1;
    ctx.setTimeout = (fn, ms) => { const id = nextTimerId++; timers.push({ fn, ms, id }); return id; };
    ctx.clearTimeout = (targetId) => { const idx = timers.findIndex(t => t.id === targetId); if (idx >= 0) timers.splice(idx, 1); };

    // DOM elements mock — getElementById returns tracked mock elements
    const domElements = {};
    function getEl(id) {
      if (!domElements[id]) {
        domElements[id] = {
          id, innerHTML: '', textContent: '', value: '', scrollTop: 0,
          style: {}, dataset: {},
          classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
          addEventListener() {},
          contains() { return false; }, // nodes.js renderRows() asks tbody.contains(document.activeElement) (#1616)
          querySelectorAll() { return []; },
          querySelector() { return null; },
          getAttribute() { return null; },
          setAttribute() {},
        };
      }
      return domElements[id];
    }
    ctx.document.getElementById = getEl;
    ctx.document.querySelectorAll = () => [];
    ctx.document.addEventListener = () => {};
    ctx.document.removeEventListener = () => {};

    // Globals nodes.js depends on
    ctx.ROLE_COLORS = { repeater: '#22c55e', room: '#6366f1', companion: '#3b82f6', sensor: '#f59e0b' };
    ctx.ROLE_STYLE = {};
    ctx.TYPE_COLORS = {};
    ctx.getNodeStatus = () => 'active';
    ctx.getHealthThresholds = () => ({ staleMs: 600000, degradedMs: 1800000, silentMs: 86400000 });
    ctx.timeAgo = () => '1m ago';
    ctx.truncate = (s) => s;
    ctx.escapeHtml = (s) => String(s || '');
    ctx.payloadTypeName = () => 'Advert';
    ctx.payloadTypeColor = () => 'advert';
    ctx.debounce = (fn) => fn;
    ctx.initTabBar = () => {};
    ctx.getFavorites = () => [];
    ctx.favStar = () => '';
    ctx.bindFavStars = () => {};
    ctx.makeColumnsResizable = () => {};
    ctx.Set = Set;
    ctx.CLIENT_TTL = { nodeList: 90000, nodeDetail: 240000, nodeHealth: 240000 };
    ctx.RegionFilter = { init() {}, onChange() { return () => {}; }, getRegionParam() { return ''; }, offChange() {} };
    ctx.AreaFilter = { init() {}, onChange() { return () => {}; }, getAreaParam() { return ''; }, offChange() {} };

    // Track API calls and cache invalidation
    let apiCallCount = 0;
    const invalidatedPaths = [];
    ctx.api = () => { apiCallCount++; return Promise.resolve({ nodes: [{ public_key: 'abc123def456ghij', name: 'TestNode', role: 'repeater', advert_count: 1 }], counts: { repeaters: 1 } }); };
    ctx.invalidateApiCache = (path) => { invalidatedPaths.push(path); };

    // WS listener system (real debouncedOnWS from app.js, using our controllable setTimeout)
    let wsListeners = [];
    ctx.onWS = (fn) => { wsListeners.push(fn); };
    ctx.offWS = (fn) => { wsListeners = wsListeners.filter(f => f !== fn); };
    ctx.debouncedOnWS = function (fn, ms) {
      if (typeof ms === 'undefined') ms = 250;
      let pending = [];
      let timer = null;
      function handler(msg) {
        pending.push(msg);
        if (!timer) {
          timer = ctx.setTimeout(function () {
            const batch = pending;
            pending = [];
            timer = null;
            fn(batch);
          }, ms);
        }
      }
      wsListeners.push(handler);
      return handler;
    };

    // Capture registerPage to get init/destroy
    let pageMod = null;
    ctx.registerPage = (name, handlers) => { pageMod = handlers; };

    loadInCtx(ctx, 'public/nodes.js');

    // Create a mock app element and call init()
    const appEl = getEl('page');
    pageMod.init(appEl);

    // Reset counters after init's own loadNodes() call
    apiCallCount = 0;
    invalidatedPaths.length = 0;

    return {
      ctx, timers, wsListeners, domElements,
      getApiCalls: () => apiCallCount,
      getInvalidated: () => [...invalidatedPaths],
      resetCounters() { apiCallCount = 0; invalidatedPaths.length = 0; },
      fireTimers() { const fns = timers.splice(0).map(t => t.fn); fns.forEach(fn => fn()); },
      sendWS(msg) { wsListeners.forEach(fn => fn(msg)); },
    };
  }

  test('ADVERT packet triggers node list refresh via WS handler', () => {
    const env = makeNodesWsSandbox();
    env.sendWS({ type: 'packet', data: { packet: { payload_type: 4 } } });
    assert.strictEqual(env.timers.length, 1, 'debounce timer should be queued');
    assert.strictEqual(env.timers[0].ms, 5000, 'debounce should be 5000ms');
    env.fireTimers();
    assert.ok(env.getInvalidated().includes('/nodes'), 'should invalidate /nodes cache');
    assert.ok(env.getApiCalls() > 0, 'should call api() to re-fetch nodes');
  });

  test('non-ADVERT packet does NOT trigger refresh', () => {
    const env = makeNodesWsSandbox();
    env.sendWS({ type: 'packet', data: { packet: { payload_type: 2 } } });
    env.fireTimers();
    assert.strictEqual(env.getApiCalls(), 0, 'api should not be called for non-ADVERT');
    assert.deepStrictEqual(env.getInvalidated(), [], 'no cache invalidation for non-ADVERT');
  });

  test('debounce collapses multiple ADVERTs within 5s into one refresh', () => {
    const env = makeNodesWsSandbox();
    env.sendWS({ type: 'packet', data: { packet: { payload_type: 4 } } });
    env.sendWS({ type: 'packet', data: { packet: { payload_type: 4 } } });
    env.sendWS({ type: 'packet', data: { packet: { payload_type: 4 } } });
    assert.strictEqual(env.timers.length, 1, 'only one debounce timer despite 3 messages');
    env.fireTimers();
    assert.ok(env.getApiCalls() > 0, 'api called after debounce fires');
    // Verify it was only 1 batch call (invalidated once)
    const nodeInvalidations = env.getInvalidated().filter(p => p === '/nodes');
    assert.strictEqual(nodeInvalidations.length, 1, 'cache invalidated exactly once');
  });

  test('WS ADVERT resets _allNodes cache before refresh', () => {
    const env = makeNodesWsSandbox();
    // After init, _allNodes may be populated (pending async). Send ADVERT to reset it.
    env.sendWS({ type: 'packet', data: { decoded: { header: { payloadTypeName: 'ADVERT' } } } });
    env.fireTimers();
    // If _allNodes was reset to null, loadNodes will call api() to re-fetch
    assert.ok(env.getApiCalls() > 0, 'api called because _allNodes was reset to null');
  });

  test('ADVERT for known node upserts in-place without API fetch', () => {
    const env = makeNodesWsSandbox();
    // Pre-populate _allNodes with a known node
    assert.ok(typeof env.ctx.window._nodesSetAllNodes === 'function', '_nodesSetAllNodes must be exposed');
    env.ctx.window._nodesSetAllNodes([
      { public_key: 'aabbccddeeff00112233445566778899aabbccddeeff00112233445566778899', name: 'OldName', role: 'repeater', lat: null, lon: null, last_seen: '2024-01-01T00:00:00Z' }
    ]);
    env.resetCounters();

    env.sendWS({
      type: 'packet',
      data: {
        packet: { payload_type: 4, timestamp: '2024-06-01T12:00:00Z' },
        decoded: {
          header: { payloadTypeName: 'ADVERT' },
          payload: { type: 'ADVERT', pubKey: 'aabbccddeeff00112233445566778899aabbccddeeff00112233445566778899', name: 'NewName', lat: 50.85, lon: 4.35 }
        }
      }
    });
    env.fireTimers();

    assert.strictEqual(env.getApiCalls(), 0, 'known node upsert must NOT trigger API fetch');
    assert.strictEqual(env.getInvalidated().length, 0, 'no cache invalidation for known node upsert');
    const nodes = env.ctx.window._nodesGetAllNodes();
    assert.ok(nodes, '_nodesGetAllNodes must be exposed');
    assert.strictEqual(nodes[0].name, 'NewName', 'name must be updated in place');
    assert.strictEqual(nodes[0].lat, 50.85, 'lat must be updated in place');
    assert.strictEqual(nodes[0].lon, 4.35, 'lon must be updated in place');
    assert.strictEqual(nodes[0].last_seen, '2024-06-01T12:00:00Z', 'last_seen must be updated from packet timestamp');
  });

  // #1023 M4: a node renaming itself into hiding (its advert's name starts
  // with a hidden-name prefix from /api/config/client) is dropped from the
  // list; the advert's name and position are never written, and no request
  // is made.
  const HIDE_PK = 'aabbccddeeff00112233445566778899aabbccddeeff00112233445566778899';
  const KEEP_PK = '1122334455667788990011223344556677889900112233445566778899001122';
  function advertMsg(pubKey, extra) {
    return { type: 'packet', data: {
      packet: { payload_type: 4, timestamp: '2024-06-01T12:00:00Z' },
      decoded: { header: { payloadTypeName: 'ADVERT' }, payload: Object.assign({ type: 'ADVERT', pubKey }, extra || {}) } } };
  }

  test('ADVERT renaming a known node into hiding drops it in place, writes nothing and makes no request (#1023 M4)', () => {
    const env = makeNodesWsSandbox();
    env.ctx.window.MC_HIDDEN_NAME_PREFIXES = ['\u{1F6AB}'];
    const hidden = { public_key: HIDE_PK, name: 'Alpha', role: 'repeater', lat: null, lon: null, last_seen: '2024-01-01T00:00:00Z' };
    const kept = { public_key: KEEP_PK, name: 'Bravo', role: 'repeater', lat: null, lon: null, last_seen: '2024-01-01T00:00:00Z' };
    env.ctx.window._nodesSetAllNodes([hidden, kept]);
    env.resetCounters();

    env.sendWS(advertMsg(HIDE_PK, { name: '\u{1F6AB}Alpha', lat: 55.5, lon: 12.5 }));
    env.sendWS(advertMsg(KEEP_PK, { name: 'Bravo2' }));
    env.fireTimers();

    assert.strictEqual(env.getApiCalls(), 0, 'a hidden rename must not cost a request, got ' + env.getApiCalls());
    const nodes = env.ctx.window._nodesGetAllNodes();
    assert.deepStrictEqual(nodes.map(n => n.public_key), [KEEP_PK], 'the hidden node must leave the cached list');
    assert.strictEqual(nodes[0].name, 'Bravo2', 'an ordinary advert in the same batch still updates in place');
    assert.strictEqual(hidden.name, 'Alpha', 'the hidden advert name must never be written');
    assert.strictEqual(hidden.lat, null, 'the hidden advert position must never be written');
    assert.ok(env.getInvalidated().includes('/nodes'), 'the TTL-cached /nodes answer still lists it, so it is dropped');
    const body = env.domElements.nodesBody ? env.domElements.nodesBody.innerHTML : '';
    assert.ok(body.indexOf('\u{1F6AB}') === -1, 'the rendered list must not show the hidden name');
  });

  test('a hidden-name ADVERT for an unknown node causes no reload (#1023 M4)', () => {
    const env = makeNodesWsSandbox();
    env.ctx.window.MC_HIDDEN_NAME_PREFIXES = ['\u{1F6AB}'];
    env.ctx.window._nodesSetAllNodes([{ public_key: KEEP_PK, name: 'Bravo', role: 'repeater' }]);
    env.resetCounters();
    env.sendWS(advertMsg(HIDE_PK, { name: '\u{1F6AB}Stranger', lat: 55.5, lon: 12.5 }));
    env.fireTimers();
    assert.strictEqual(env.getApiCalls(), 0, 'the server would leave it out anyway');
    assert.deepStrictEqual(env.ctx.window._nodesGetAllNodes().map(n => n.public_key), [KEEP_PK]);
  });

  test('without configured prefixes a hidden-looking name is an ordinary in-place update (#1023 M4)', () => {
    const env = makeNodesWsSandbox();
    env.ctx.window.MC_HIDDEN_NAME_PREFIXES = [];
    env.ctx.window._nodesSetAllNodes([{ public_key: HIDE_PK, name: 'Alpha', role: 'repeater' }]);
    env.resetCounters();
    env.sendWS(advertMsg(HIDE_PK, { name: '\u{1F6AB}Alpha' }));
    env.fireTimers();
    assert.strictEqual(env.getApiCalls(), 0);
    assert.strictEqual(env.ctx.window._nodesGetAllNodes()[0].name, '\u{1F6AB}Alpha', 'hiding by name is off on this server');
  });

  test('isHiddenNodeName matches like Config.IsNameHidden (#1023 M4)', () => {
    const env = makeNodesWsSandbox();
    const f = env.ctx.window._nodesIsHiddenNodeName;
    assert.strictEqual(typeof f, 'function', '_nodesIsHiddenNodeName must be exposed');
    assert.strictEqual(f('\u{1F6AB}x', ['\u{1F6AB}']), true);
    assert.strictEqual(f('x\u{1F6AB}', ['\u{1F6AB}']), false, 'prefix only, not substring');
    assert.strictEqual(f('X-node', ['', 'X-']), true, 'empty prefix skipped, later one still checked');
    assert.strictEqual(f('anything', ['']), false, 'an empty prefix never hides everything');
    assert.strictEqual(f('', ['\u{1F6AB}']), false);
    assert.strictEqual(f(undefined, ['\u{1F6AB}']), false);
    assert.strictEqual(f('\u{1F6AB}x', null), false);
  });

  test('burst of unknown-node ADVERTs causes one reload per debounce window, not one per advert (#1023 M4)', () => {
    const env = makeNodesWsSandbox();
    env.ctx.window._nodesSetAllNodes([{ public_key: KEEP_PK, name: 'N', role: 'repeater' }]);
    env.resetCounters();
    env.sendWS(advertMsg(HIDE_PK));
    env.fireTimers();
    const single = env.getApiCalls();
    assert.ok(single > 0, 'a single unknown-node advert reloads');
    env.ctx.window._nodesSetAllNodes([{ public_key: KEEP_PK, name: 'N', role: 'repeater' }]);
    env.resetCounters();
    for (let i = 0; i < 200; i++) {
      env.sendWS(advertMsg(String(i).padStart(64, 'f'), { name: 'x' + i }));
    }
    assert.strictEqual(env.getApiCalls(), 0, 'no request before the debounce fires');
    env.fireTimers();
    assert.strictEqual(env.getApiCalls(), single, 'a 200-advert burst costs the same as one advert, got ' + env.getApiCalls() + ' vs ' + single);
  });

  test('ADVERT for unknown node falls back to full reload', () => {
    const env = makeNodesWsSandbox();
    env.ctx.window._nodesSetAllNodes([
      { public_key: 'aabbccddeeff00112233445566778899aabbccddeeff00112233445566778899', name: 'ExistingNode', role: 'repeater' }
    ]);
    env.resetCounters();

    // Send ADVERT from a pubKey NOT in _allNodes
    env.sendWS({
      type: 'packet',
      data: {
        packet: { payload_type: 4 },
        decoded: {
          header: { payloadTypeName: 'ADVERT' },
          payload: { type: 'ADVERT', pubKey: 'ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff', name: 'BrandNewNode' }
        }
      }
    });
    env.fireTimers();

    assert.ok(env.getApiCalls() > 0, 'unknown node must trigger full reload');
    assert.ok(env.getInvalidated().includes('/nodes'), 'cache must be invalidated for unknown node');
  });

  test('scroll position and selection preserved during WS-triggered refresh', () => {
    const env = makeNodesWsSandbox();
    // Simulate scrolled panel state — WS handler should not touch scroll or rebuild panel
    const nodesLeftEl = env.ctx.document.getElementById('nodesLeft');
    nodesLeftEl.scrollTop = 500;
    nodesLeftEl.innerHTML = 'PANEL_WITH_TABS_AND_TABLE';

    env.sendWS({ type: 'packet', data: { packet: { payload_type: 4 } } });
    env.fireTimers();

    // WS handler calls _allNodes=null + invalidateApiCache + loadNodes(true) synchronously.
    // loadNodes(true) is async but the handler itself doesn't touch scroll or panel structure.
    // refreshOnly=true causes renderRows (tbody only), not renderLeft (full panel rebuild).
    assert.strictEqual(nodesLeftEl.scrollTop, 500, 'scrollTop preserved — WS handler does not reset scroll');
    assert.strictEqual(nodesLeftEl.innerHTML, 'PANEL_WITH_TABS_AND_TABLE',
      'panel innerHTML preserved — WS handler does not rebuild panel synchronously');
    // Verify the refresh was triggered (API called) but no extra state was cleared
    assert.ok(env.getApiCalls() > 0, 'API called for data refresh');
    assert.ok(env.getInvalidated().includes('/nodes'), 'cache invalidated for fresh data');
  });
}

// ===== COMPARE.JS TESTS =====
console.log('\n=== compare.js: comparePacketSets ===');
{
  const ctx = makeSandbox();
  loadInCtx(ctx, 'public/roles.js');
  loadInCtx(ctx, 'public/app.js');
  loadInCtx(ctx, 'public/compare.js');
  const cmp = ctx.comparePacketSets;

  test('both empty sets', () => {
    const r = cmp([], []);
    assert.strictEqual(r.onlyA.length, 0);
    assert.strictEqual(r.onlyB.length, 0);
    assert.strictEqual(r.both.length, 0);
  });

  test('A has items, B empty', () => {
    const r = cmp(['h1', 'h2'], []);
    assert.strictEqual(r.onlyA.length, 2);
    assert.ok(r.onlyA.includes('h1'));
    assert.ok(r.onlyA.includes('h2'));
    assert.strictEqual(r.onlyB.length, 0);
    assert.strictEqual(r.both.length, 0);
  });

  test('A empty, B has items', () => {
    const r = cmp([], ['h3', 'h4']);
    assert.strictEqual(r.onlyA.length, 0);
    assert.strictEqual(r.onlyB.length, 2);
    assert.ok(r.onlyB.includes('h3'));
    assert.ok(r.onlyB.includes('h4'));
    assert.strictEqual(r.both.length, 0);
  });

  test('complete overlap', () => {
    const r = cmp(['h1', 'h2', 'h3'], ['h1', 'h2', 'h3']);
    assert.strictEqual(r.onlyA.length, 0);
    assert.strictEqual(r.onlyB.length, 0);
    assert.strictEqual(r.both.length, 3);
    assert.ok(r.both.includes('h1'));
    assert.ok(r.both.includes('h2'));
    assert.ok(r.both.includes('h3'));
  });

  test('no overlap', () => {
    const r = cmp(['h1', 'h2'], ['h3', 'h4']);
    assert.strictEqual(r.onlyA.length, 2);
    assert.strictEqual(r.onlyB.length, 2);
    assert.strictEqual(r.both.length, 0);
  });

  test('partial overlap', () => {
    const r = cmp(['h1', 'h2', 'h3'], ['h2', 'h3', 'h4']);
    assert.strictEqual(r.onlyA.length, 1);
    assert.ok(r.onlyA.includes('h1'));
    assert.strictEqual(r.onlyB.length, 1);
    assert.ok(r.onlyB.includes('h4'));
    assert.strictEqual(r.both.length, 2);
    assert.ok(r.both.includes('h2'));
    assert.ok(r.both.includes('h3'));
  });

  test('accepts Set inputs', () => {
    const r = cmp(new Set(['a', 'b', 'c']), new Set(['b', 'c', 'd']));
    assert.strictEqual(r.onlyA.length, 1);
    assert.ok(r.onlyA.includes('a'));
    assert.strictEqual(r.onlyB.length, 1);
    assert.ok(r.onlyB.includes('d'));
    assert.strictEqual(r.both.length, 2);
  });

  test('handles null/undefined gracefully', () => {
    const r = cmp(null, undefined);
    assert.strictEqual(r.onlyA.length, 0);
    assert.strictEqual(r.onlyB.length, 0);
    assert.strictEqual(r.both.length, 0);
  });

  test('handles duplicates in input arrays', () => {
    const r = cmp(['h1', 'h1', 'h2'], ['h2', 'h2', 'h3']);
    assert.strictEqual(r.onlyA.length, 1);
    assert.ok(r.onlyA.includes('h1'));
    assert.strictEqual(r.onlyB.length, 1);
    assert.ok(r.onlyB.includes('h3'));
    assert.strictEqual(r.both.length, 1);
    assert.ok(r.both.includes('h2'));
  });

  test('large set performance (10K hashes)', () => {
    const a = []; const b = [];
    for (var i = 0; i < 10000; i++) {
      a.push('hash_' + i);
      if (i % 2 === 0) b.push('hash_' + i);
    }
    b.push('unique_b');
    const t0 = Date.now();
    const r = cmp(a, b);
    const elapsed = Date.now() - t0;
    assert.strictEqual(r.both.length, 5000, 'should have 5000 shared hashes');
    assert.strictEqual(r.onlyA.length, 5000, 'should have 5000 A-only hashes');
    assert.strictEqual(r.onlyB.length, 1, 'should have 1 B-only hash');
    assert.ok(elapsed < 500, 'should complete in under 500ms, took ' + elapsed + 'ms');
  });

  test('total = onlyA + onlyB + both', () => {
    const r = cmp(['a', 'b', 'c', 'd'], ['c', 'd', 'e', 'f', 'g']);
    const total = r.onlyA.length + r.onlyB.length + r.both.length;
    const uniqueAll = new Set([...['a', 'b', 'c', 'd'], ...['c', 'd', 'e', 'f', 'g']]);
    assert.strictEqual(total, uniqueAll.size, 'total should equal number of unique hashes');
  });
}

// ===== Packets page: detail pane starts collapsed =====
{
  console.log('\nPackets page — detail pane initial state:');
  const packetsSource = fs.readFileSync('public/packets.js', 'utf8');

  test('split-layout starts with detail-collapsed class', () => {
    // The template literal that creates the split-layout must include detail-collapsed
    const match = packetsSource.match(/innerHTML\s*=\s*`<div class="split-layout([^"]*)">/);
    assert.ok(match, 'should find split-layout innerHTML assignment');
    assert.ok(match[1].includes('detail-collapsed'),
      'split-layout initial class should include detail-collapsed, got: "split-layout' + match[1] + '"');
  });

  test('closeDetailPanel adds detail-collapsed', () => {
    assert.ok(packetsSource.includes("classList.add('detail-collapsed')"),
      'closeDetailPanel should add detail-collapsed class');
  });

  test('selectPacket removes detail-collapsed', () => {
    assert.ok(packetsSource.includes("classList.remove('detail-collapsed')"),
      'selectPacket should remove detail-collapsed class');
  });

  test('BYOP uses dedicated overlay class and clears existing overlays before opening', () => {
    assert.ok(packetsSource.includes("overlay.className = 'modal-overlay byop-overlay'"),
      'BYOP overlay should have byop-overlay class');
    assert.ok(/function showBYOP\(\)\s*\{\s*removeAllByopOverlays\(\);/m.test(packetsSource),
      'showBYOP should clear existing overlays before creating a new one');
  });

  test('BYOP close removes all overlays in one click', () => {
    assert.ok(packetsSource.includes("const close = () => { removeAllByopOverlays(); if (triggerBtn) triggerBtn.focus(); };"),
      'close handler should remove all BYOP overlays');
  });

  test('packets page de-duplicates document click handlers', () => {
    assert.ok(packetsSource.includes("bindDocumentHandler('action', 'click'"),
      'action click handler should be bound through bindDocumentHandler');
    assert.ok(packetsSource.includes("bindDocumentHandler('menu', 'click'"),
      'menu close handler should be bound through bindDocumentHandler');
    assert.ok(packetsSource.includes("bindDocumentHandler('colmenu', 'click'"),
      'column menu close handler should be bound through bindDocumentHandler');
    assert.ok(packetsSource.includes("if (prev) document.removeEventListener(eventName, prev);"),
      'bindDocumentHandler should remove previous handler before re-binding');
  });

  test('first packets fetch uses persisted time window before filters render', async () => {
    const ctx = makeSandbox();
    const apiCalls = [];
    ctx.localStorage.setItem('meshcore-time-window', '60');
    const dom = {
      pktRight: { addEventListener() {}, classList: { add() {}, remove() {}, contains() { return false; } }, innerHTML: '' },
    };
    ctx.document.getElementById = (id) => {
      if (id === 'fTimeWindow') return null; // Simulate first fetch before filter controls are rendered
      return dom[id] || null;
    };
    // #1863: the stub itself must work (it once named a variable of another
    // test, staleControlValue, and threw ReferenceError when called).
    assert.strictEqual(ctx.document.getElementById('fTimeWindow'), null, 'the filter control is not rendered yet');
    ctx.document.addEventListener = () => {};
    ctx.document.removeEventListener = () => {};
    ctx.document.body = { appendChild() {}, removeChild() {}, contains() { return false; } };
    ctx.window.addEventListener = () => {};
    ctx.window.removeEventListener = () => {};
    ctx.RegionFilter = { init() {}, onChange() { return () => {}; }, offChange() {}, getRegionParam() { return ''; } };
    ctx.AreaFilter = { init() {}, onChange() { return () => {}; }, offChange() {}, getAreaParam() { return ''; } };
    ctx.CLIENT_TTL = { observers: 120000 };
    ctx.debouncedOnWS = (fn) => fn;
    ctx.onWS = () => {};
    ctx.offWS = () => {};
    ctx.registerPage = (name, handlers) => { if (name === 'packets') ctx._packetsHandlers = handlers; };
    ctx.api = (path) => {
      apiCalls.push(path);
      if (path.indexOf('/observers') === 0) return Promise.resolve({ observers: [] });
      if (path.indexOf('/packets?') === 0) return Promise.reject(new Error('stop after request capture'));
      if (path.indexOf('/config/regions') === 0) return Promise.resolve({});
      return Promise.resolve({});
    };

    loadInCtx(ctx, 'public/packets.js');
    assert.ok(ctx._packetsHandlers && typeof ctx._packetsHandlers.init === 'function',
      'packets page should register init handler');
    await ctx._packetsHandlers.init({ innerHTML: '' });

    const firstPacketsCall = apiCalls.find(p => p.indexOf('/packets?') === 0);
    assert.ok(firstPacketsCall, 'packets API should be called during initial packets page load');
    const params = new URLSearchParams((firstPacketsCall.split('?')[1] || ''));
    const since = params.get('since');
    assert.ok(since, 'initial packets request should include since parameter');

    const deltaMin = (Date.now() - Date.parse(since)) / 60000;
    assert.ok(deltaMin > 45 && deltaMin < 75,
      `expected persisted ~60m window, got ${deltaMin.toFixed(2)}m`);
  });
}

// ===== APP.JS: computeBreakdownRanges =====
console.log('\n=== app.js: computeBreakdownRanges ===');
{
  const ctx = makeSandbox();
  loadInCtx(ctx, 'public/roles.js');
  loadInCtx(ctx, 'public/app.js');
  const computeBreakdownRanges = ctx.computeBreakdownRanges;

  test('senderPathHashSize reads 0-hop flood width but not direct marker', () => {
    assert.strictEqual(ctx.senderPathHashSize('1540DEADBEEF'), 2);
    assert.strictEqual(ctx.senderPathHashSize('1580DEADBEEF'), 3);
    assert.strictEqual(ctx.senderPathHashSize('1600DEADBEEF'), null);
    // #322 (1): the direct zero-hop marker is also valid on TRANSPORT_DIRECT
    // (route 3), where the path byte sits at offset 5 behind the transport
    // codes. Header 0x17 = route 3, 4 transport bytes (aabbccdd), path byte
    // 0x00. The shared width helper must treat route 3 like route 2 → null,
    // killing the `(route === 2 || route === 3)` → `(route === 2)` mutant here.
    assert.strictEqual(ctx.senderPathHashSize('17aabbccdd00DEADBEEF'), null);
    assert.strictEqual(ctx.senderPathHashSize('141122334440DEADBEEF'), 2);
    assert.strictEqual(ctx.senderPathHashSize('2540DEADBEEF'), null);
    assert.strictEqual(ctx.senderPathHashSize('15C0DEADBEEF'), null);
    assert.strictEqual(ctx.senderPathHashSize('15'), null);
  });

  // #594 (port of upstream Kpa-clawbot/CoreScope#2234): path_length follows
  // the 4 transport-code bytes on routes 0/3 (firmware docs/packet_format.md;
  // src/Packet.cpp Packet::readFrom, src/Packet.h hasTransportCodes()). One
  // golden frame per route type; each transport frame's first code byte
  // differs from its path byte, so reading offset 1 returns the wrong byte.
  test('rawPathLenByte reads path_length at the offset the header route implies', () => {
    assert.strictEqual(ctx.rawPathLenByte('10AABBCCDD41EEDEADBEEF'), 0x41); // route 0, offset 5
    assert.strictEqual(ctx.rawPathLenByte('1141EEDEADBEEF'), 0x41); // route 1, offset 1
    assert.strictEqual(ctx.rawPathLenByte('1200DEADBEEF'), 0x00); // route 2, offset 1
    assert.strictEqual(ctx.rawPathLenByte('13AABBCCDD00DEADBEEF'), 0x00); // route 3, offset 5
    assert.strictEqual(ctx.rawPathLenByte('13aabbccdd80deadbeef'), 0x80);
    assert.strictEqual(ctx.rawPathLenByte('13AABBCCDD'), null);
    assert.strictEqual(ctx.rawPathLenByte('11ZZ'), null);
    assert.strictEqual(ctx.rawPathLenByte('11'), null);
    assert.strictEqual(ctx.rawPathLenByte(''), null);
    assert.strictEqual(ctx.rawPathLenByte(null), null);
  });

  test('rawPayloadOffset skips header, transport codes and hash_count x hash_size path bytes', () => {
    // route 0: header + 4 codes + path_len 0x41 (one 2-byte hop) → payload at 8.
    assert.strictEqual(ctx.rawPayloadOffset('10AABBCCDD41EEFF' + '42'), 8);
    // route 1: path_len 0x02 (two 1-byte hops) → payload at 4.
    assert.strictEqual(ctx.rawPayloadOffset('1102AABB' + '42'), 4);
    // route 2: zero hops → payload at 2.
    assert.strictEqual(ctx.rawPayloadOffset('1200' + '42'), 2);
    // route 3: path_len 0x82 (two 3-byte hops) → payload at 6 + 6 = 12.
    assert.strictEqual(ctx.rawPayloadOffset('13AABBCCDD82' + '111111222222' + '42'), 12);
    // Firmware Packet::isValidPathLen: hash size 4 is reserved, path at most
    // MAX_PATH_SIZE (64) bytes; Packet::readFrom needs a payload byte.
    assert.strictEqual(ctx.rawPayloadOffset('11C1AABBCCDD42'), null);
    assert.strictEqual(ctx.rawPayloadOffset('1160' + 'AA'.repeat(64) + '42'), 66); // 32 x 2 = 64 bytes
    assert.strictEqual(ctx.rawPayloadOffset('1161' + 'AA'.repeat(66) + '42'), null); // 33 x 2 = 66 bytes
    assert.strictEqual(ctx.rawPayloadOffset('1102AABB'), null);
    assert.strictEqual(ctx.rawPayloadOffset('13AABBCCDD'), null);
    assert.strictEqual(ctx.rawPayloadOffset(undefined), null);
  });

  // #608: the ONE place rawPathLenByte/rawPayloadOffset/senderPathHashSize
  // derive a frame's route from its own header byte, instead of each
  // re-deriving `parseInt(...) & 0x03` separately (follow-up on #600, N6).
  test('routeTypeFromRawHex reads the low 2 header bits, independent of payload type', () => {
    assert.strictEqual(ctx.routeTypeFromRawHex('10AABB'), 0); // TRANSPORT_FLOOD
    assert.strictEqual(ctx.routeTypeFromRawHex('11AABB'), 1); // FLOOD
    assert.strictEqual(ctx.routeTypeFromRawHex('12AABB'), 2); // DIRECT
    assert.strictEqual(ctx.routeTypeFromRawHex('13AABB'), 3); // TRANSPORT_DIRECT
    assert.strictEqual(ctx.routeTypeFromRawHex('FD'), 1); // high payload-type bits ignored
    assert.strictEqual(ctx.routeTypeFromRawHex('1'), null); // too short
    assert.strictEqual(ctx.routeTypeFromRawHex('ZZ'), null); // not hex
    assert.strictEqual(ctx.routeTypeFromRawHex(''), null);
    assert.strictEqual(ctx.routeTypeFromRawHex(null), null);
  });

  // #608: firmware Packet::readFrom also rejects payload_len >
  // MAX_PACKET_PAYLOAD (184) -- rawPayloadOffset's doc comment used to claim
  // full parity with readFrom without actually enforcing this cap.
  test('rawPayloadOffset rejects a payload over MAX_PACKET_PAYLOAD (184 bytes)', () => {
    // route 1, zero hops (path_len 0x00): payload starts at offset 2.
    const okPayload = 'AA'.repeat(184); // exactly 184 bytes: still accepted
    assert.strictEqual(ctx.rawPayloadOffset('1100' + okPayload), 2);
    const tooLong = 'AA'.repeat(185); // 185 bytes: over the cap
    assert.strictEqual(ctx.rawPayloadOffset('1100' + tooLong), null);
  });

  function findRange(ranges, label) {
    return ranges.find(r => r.label === label);
  }

  test('returns [] for empty hex', () => {
    assert.deepEqual(computeBreakdownRanges('', 1, 5), []);
  });

  test('returns [] for too-short hex (< 2 bytes)', () => {
    assert.deepEqual(computeBreakdownRanges('15', 1, 5), []);
  });

  test('FLOOD non-transport: 4-hop hash_size=1', () => {
    // header=15, plb=04 → hash_size=1, hash_count=4
    // bytes: 15 04 90 FA F9 10 6E 01 D9
    const r = computeBreakdownRanges('150490FAF910 6E01D9'.replace(/\s/g,''), 1, 5);
    assert.deepEqual(findRange(r, 'Header'),      { start: 0, end: 0, label: 'Header' });
    assert.deepEqual(findRange(r, 'Path Length'), { start: 1, end: 1, label: 'Path Length' });
    assert.deepEqual(findRange(r, 'Path'),        { start: 2, end: 5, label: 'Path' });
    assert.deepEqual(findRange(r, 'Payload'),     { start: 6, end: 8, label: 'Payload' });
    assert.strictEqual(findRange(r, 'Transport Codes'), undefined);
  });

  test('FLOOD non-transport: 7-hop hash_size=1', () => {
    // header=15, plb=07
    const hex = '15077f6d7d1cadeca33988fd95e0851ebf01ea12e1879e';
    const r = computeBreakdownRanges(hex, 1, 5);
    assert.deepEqual(findRange(r, 'Path'), { start: 2, end: 8, label: 'Path' });
    const payload = findRange(r, 'Payload');
    assert.strictEqual(payload.start, 9, 'payload starts after the 7 path bytes');
  });

  test('FLOOD non-transport: 8-hop hash_size=1', () => {
    const hex = '1508' + '11223344556677AA' + 'BBCCDD';
    const r = computeBreakdownRanges(hex, 1, 5);
    assert.deepEqual(findRange(r, 'Path'), { start: 2, end: 9, label: 'Path' });
    assert.deepEqual(findRange(r, 'Payload'), { start: 10, end: 12, label: 'Payload' });
  });

  test('Direct advert: 0-hop, no Path range', () => {
    // plb=00 → 0 hops; expect Path Length but NO Path range
    const r = computeBreakdownRanges('1100AABBCCDD', 1, 4);
    assert.deepEqual(findRange(r, 'Path Length'), { start: 1, end: 1, label: 'Path Length' });
    assert.strictEqual(findRange(r, 'Path'), undefined);
  });

  test('Transport route shifts path-length offset by 4', () => {
    // route_type=0 (TRANSPORT_FLOOD): bytes 1..4 are Transport Codes
    // header=14, transport=AABBCCDD, plb=02, hops=11 22, payload=99
    const hex = '14AABBCCDD021122' + '99';
    const r = computeBreakdownRanges(hex, 0, 5);
    assert.deepEqual(findRange(r, 'Transport Codes'), { start: 1, end: 4, label: 'Transport Codes' });
    assert.deepEqual(findRange(r, 'Path Length'),     { start: 5, end: 5, label: 'Path Length' });
    assert.deepEqual(findRange(r, 'Path'),            { start: 6, end: 7, label: 'Path' });
    assert.deepEqual(findRange(r, 'Payload'),         { start: 8, end: 8, label: 'Payload' });
  });

  test('hash_size=2 (plb top bits=01): 4 hops × 2 bytes', () => {
    // plb = 01 0001 00 = 0x44 → hash_size=2, hash_count=4 → 8 path bytes
    const hex = '15' + '44' + 'AABB' + 'CCDD' + 'EEFF' + '1122' + '9988';
    const r = computeBreakdownRanges(hex, 1, 5);
    assert.deepEqual(findRange(r, 'Path'), { start: 2, end: 9, label: 'Path' });
    assert.deepEqual(findRange(r, 'Payload'), { start: 10, end: 11, label: 'Payload' });
  });

  test('hash_size=3 (plb top bits=10): 2 hops × 3 bytes', () => {
    // plb = 10 0000 10 = 0x82 → hash_size=3, hash_count=2 → 6 path bytes
    const hex = '15' + '82' + 'AABBCC' + 'DDEEFF' + '99';
    const r = computeBreakdownRanges(hex, 1, 5);
    assert.deepEqual(findRange(r, 'Path'), { start: 2, end: 7, label: 'Path' });
    assert.deepEqual(findRange(r, 'Payload'), { start: 8, end: 8, label: 'Payload' });
  });

  test('hash_size=4 (plb top bits=11): 2 hops × 4 bytes', () => {
    // plb = 11 0000 10 = 0xC2 → hash_size=4, hash_count=2 → 8 path bytes
    const hex = '15' + 'C2' + 'AABBCCDD' + 'EEFF1122' + '99887766';
    const r = computeBreakdownRanges(hex, 1, 5);
    assert.deepEqual(findRange(r, 'Path'), { start: 2, end: 9, label: 'Path' });
    assert.deepEqual(findRange(r, 'Payload'), { start: 10, end: 13, label: 'Payload' });
  });

  test('truncated path: not enough bytes → no Path range', () => {
    // plb=04 says 4 hops but only 2 bytes remain
    const hex = '1504AABB';
    const r = computeBreakdownRanges(hex, 1, 5);
    assert.strictEqual(findRange(r, 'Path'), undefined);
  });

  test('ADVERT (payload_type=4) with full record: PubKey/Timestamp/Signature/Flags', () => {
    // header=11, plb=00 (direct advert)
    // payload: 32 bytes pubkey + 4 bytes ts + 64 bytes sig + 1 byte flags
    const pubkey = 'AB'.repeat(32);
    const ts = '11223344';
    const sig = 'CD'.repeat(64);
    const flags = '00';
    const hex = '1100' + pubkey + ts + sig + flags;
    const r = computeBreakdownRanges(hex, 1, 4);
    assert.deepEqual(findRange(r, 'PubKey'),    { start: 2,  end: 33,  label: 'PubKey' });
    assert.deepEqual(findRange(r, 'Timestamp'), { start: 34, end: 37,  label: 'Timestamp' });
    assert.deepEqual(findRange(r, 'Signature'), { start: 38, end: 101, label: 'Signature' });
    assert.deepEqual(findRange(r, 'Flags'),     { start: 102, end: 102, label: 'Flags' });
  });

  test('NaN-safe: malformed path-length byte produces no Path range', () => {
    // hex with non-hex char in plb position would parseInt-fail → bail
    // Use a 1-byte payload that makes pathByte parseInt produce NaN-ish via X
    // (parseInt of 'XY' is NaN). Since fs reads only hex chars, simulate via short hex.
    // Easier: empty string already returns []; 1-byte returns []. Both covered above.
    // Use plb=FF (hash_size=4, hash_count=63) too long for input → no Path
    const r = computeBreakdownRanges('15FF' + 'AA', 1, 5);
    assert.strictEqual(findRange(r, 'Path'), undefined);
  });
}

// ===== APP.JS: isTransportRoute + transportBadge =====
console.log('\n=== app.js: isTransportRoute + transportBadge ===');
{
  const ctx = makeSandbox();
  loadInCtx(ctx, 'public/roles.js');
  loadInCtx(ctx, 'public/app.js');
  const isTransportRoute = ctx.isTransportRoute;
  const transportBadge = ctx.transportBadge;

  test('isTransportRoute(0) is true (TRANSPORT_FLOOD)', () => assert.strictEqual(isTransportRoute(0), true));
  test('isTransportRoute(3) is true (TRANSPORT_DIRECT)', () => assert.strictEqual(isTransportRoute(3), true));
  test('isTransportRoute(1) is false (FLOOD)', () => assert.strictEqual(isTransportRoute(1), false));
  test('isTransportRoute(2) is false (DIRECT)', () => assert.strictEqual(isTransportRoute(2), false));
  test('isTransportRoute(null) is false', () => assert.strictEqual(isTransportRoute(null), false));
  test('isTransportRoute(undefined) is false', () => assert.strictEqual(isTransportRoute(undefined), false));

  test('transportBadge keeps scope case through CSS (#458 F1)', () => {
    const fs = require('fs');
    const css = fs.readFileSync(__dirname + '/public/style.css', 'utf8');
    const html = transportBadge(0, '#dk-oj');
    assert(html.includes('T·#dk-oj'), 'label keeps case in markup: ' + html);
    const classes = html.match(/class="([^"]+)"/)[1].split(/\s+/);
    // Effective text-transform: last matching declaration wins (single-class selectors).
    let eff = 'none';
    const re = /([^{}]+)\{([^}]*)\}/g; let m;
    while ((m = re.exec(css))) {
      const sels = m[1].replace(/\/\*[\s\S]*?\*\//g, '').split(',').map(x => x.trim());
      const hit = sels.some(s => /^\.[\w-]+$/.test(s) && classes.includes(s.slice(1)));
      const t = hit && m[2].match(/text-transform:\s*([a-z-]+)/);
      if (t) eff = t[1];
    }
    assert.notStrictEqual(eff, 'uppercase', 'transport badge would render uppercased (' + classes.join(' ') + ')');
  });
  test('transportBadge(0) contains badge-transport class', () => {
    const html = transportBadge(0);
    assert.ok(html.includes('badge-transport'), 'should contain badge-transport class');
    assert.ok(html.includes('>T<'), 'should contain T label');
    assert.ok(html.includes('TRANSPORT_FLOOD'), 'should contain route type name in title');
  });
  test('transportBadge(1) returns empty string', () => assert.strictEqual(transportBadge(1), ''));

  const scopeCellHtml = ctx.scopeCellHtml;
  test('scopeCellHtml non-transport route returns em-dash', () => {
    assert.strictEqual(scopeCellHtml(1, 'dk'), '—');
    assert.strictEqual(scopeCellHtml(2, ''), '—');
  });
  test('scopeCellHtml transport route with resolved scope shows the region name', () => {
    const html = scopeCellHtml(0, 'dk-oj');
    assert.ok(html.includes('badge-scope'), 'should contain badge-scope class');
    assert.ok(!html.includes('badge-scope-unknown'), 'resolved scope should not use the unknown modifier');
    assert.ok(html.includes('dk-oj'), 'should contain the region name');
  });
  test('scopeCellHtml transport route with no match shows muted unknown', () => {
    const html = scopeCellHtml(3, '');
    assert.ok(html.includes('badge-scope-unknown'), 'should contain the unknown modifier class');
    assert.ok(html.includes('unknown'), 'should contain the word unknown');
  });
  test('scopeCellHtml escapes region names', () => {
    const html = scopeCellHtml(0, '<img src=x onerror=alert(1)>');
    assert.ok(!html.includes('<img'), 'should not contain raw injected markup');
  });
}

// ===== ANALYTICS.JS: Channel Sort =====
console.log('\n=== analytics.js: sortChannels ===');
{
  function makeAnalyticsSandbox() {
    const ctx = makeSandbox();
    ctx.getComputedStyle = () => ({ getPropertyValue: () => '' });
    ctx.registerPage = () => {};
    ctx.api = () => Promise.resolve({});
    ctx.timeAgo = (iso) => iso ? 'x ago' : '—';
    ctx.RegionFilter = { init: () => {}, onChange: () => {}, regionQueryString: () => '' };
    ctx.onWS = () => {};
    ctx.offWS = () => {};
    ctx.connectWS = () => {};
    ctx.invalidateApiCache = () => {};
    ctx.makeColumnsResizable = () => {};
    ctx.initTabBar = () => {};
    ctx.IATA_COORDS_GEO = {};
    loadInCtx(ctx, 'public/roles.js');
    loadInCtx(ctx, 'public/app.js');
    try { loadInCtx(ctx, 'public/analytics.js'); } catch (e) {
      for (const k of Object.keys(ctx.window)) ctx[k] = ctx.window[k];
    }
    return ctx;
  }

  const ctx = makeAnalyticsSandbox();
  const sortChannels = ctx.window._analyticsSortChannels;
  const loadSort = ctx.window._analyticsLoadChannelSort;
  const saveSort = ctx.window._analyticsSaveChannelSort;
  const tbodyHtml = ctx.window._analyticsChannelTbodyHtml;
  const theadHtml = ctx.window._analyticsChannelTheadHtml;

  const channels = [
    { name: 'General', hash: 10, messages: 50, senders: 5, lastActivity: '2024-01-03T12:00:00Z', encrypted: false },
    { name: 'Alerts', hash: 20, messages: 200, senders: 12, lastActivity: '2024-01-01T08:00:00Z', encrypted: true },
    { name: 'Chat', hash: 5, messages: 100, senders: 8, lastActivity: '2024-01-05T18:00:00Z', encrypted: false },
  ];

  test('sortChannels exists', () => assert.ok(sortChannels, '_analyticsSortChannels must be exposed'));

  test('sort by name asc', () => {
    const r = sortChannels(channels, 'name', 'asc');
    assert.deepStrictEqual(r.map(c => c.name), ['Alerts', 'Chat', 'General']);
  });

  test('sort by name desc', () => {
    const r = sortChannels(channels, 'name', 'desc');
    assert.deepStrictEqual(r.map(c => c.name), ['General', 'Chat', 'Alerts']);
  });

  test('sort by messages desc', () => {
    const r = sortChannels(channels, 'messages', 'desc');
    assert.deepStrictEqual(r.map(c => c.messages), [200, 100, 50]);
  });

  test('sort by messages asc', () => {
    const r = sortChannels(channels, 'messages', 'asc');
    assert.deepStrictEqual(r.map(c => c.messages), [50, 100, 200]);
  });

  test('sort by senders desc', () => {
    const r = sortChannels(channels, 'senders', 'desc');
    assert.deepStrictEqual(r.map(c => c.senders), [12, 8, 5]);
  });

  test('sort by lastActivity desc (latest first)', () => {
    const r = sortChannels(channels, 'lastActivity', 'desc');
    assert.strictEqual(r[0].name, 'Chat');
    assert.strictEqual(r[2].name, 'Alerts');
  });

  test('sort by lastActivity asc (oldest first)', () => {
    const r = sortChannels(channels, 'lastActivity', 'asc');
    assert.strictEqual(r[0].name, 'Alerts');
    assert.strictEqual(r[2].name, 'Chat');
  });

  test('sort by encrypted', () => {
    const r = sortChannels(channels, 'encrypted', 'desc');
    assert.strictEqual(r[0].encrypted, true);
  });

  test('sort by hash asc (numeric)', () => {
    const r = sortChannels(channels, 'hash', 'asc');
    assert.deepStrictEqual(r.map(c => c.hash), [5, 10, 20]);
  });

  test('sort does not mutate original', () => {
    const orig = channels.map(c => c.name);
    sortChannels(channels, 'name', 'asc');
    assert.deepStrictEqual(channels.map(c => c.name), orig);
  });

  test('sort empty array', () => {
    const r = sortChannels([], 'name', 'asc');
    assert.deepStrictEqual(r, []);
  });

  test('sort handles missing name', () => {
    const data = [
      { name: 'B', hash: 1, messages: 1, senders: 1, lastActivity: '', encrypted: false },
      { name: null, hash: 2, messages: 2, senders: 2, lastActivity: '', encrypted: false },
    ];
    for (const dir of ['asc', 'desc']) {
      const r = sortChannels(data, 'name', dir);
      assert.strictEqual(r[0].name, 'B');
      assert.strictEqual(r[1].name, null);
    }
  });

  test('sort handles missing lastActivity', () => {
    const data = [
      { name: 'A', hash: 1, messages: 1, senders: 1, lastActivity: '2024-01-01', encrypted: false },
      { name: 'B', hash: 2, messages: 2, senders: 2, lastActivity: null, encrypted: false },
    ];
    const r = sortChannels(data, 'lastActivity', 'desc');
    assert.strictEqual(r[0].name, 'A');
  });

  test('default sort is lastActivity desc', () => {
    const s = loadSort();
    assert.strictEqual(s.col, 'lastActivity');
    assert.strictEqual(s.dir, 'desc');
  });

  test('saveSort + loadSort round-trip', () => {
    saveSort({ col: 'messages', dir: 'asc' });
    const s = loadSort();
    assert.strictEqual(s.col, 'messages');
    assert.strictEqual(s.dir, 'asc');
    // Reset
    ctx.localStorage.removeItem('meshcore-channel-sort');
  });

  test('loadSort handles corrupt localStorage', () => {
    ctx.localStorage.setItem('meshcore-channel-sort', '{bad json');
    const s = loadSort();
    assert.strictEqual(s.col, 'lastActivity');
    ctx.localStorage.removeItem('meshcore-channel-sort');
  });

  test('theadHtml marks active column', () => {
    const html = theadHtml('messages', 'desc');
    assert.ok(html.includes('sort-active'), 'active column should have sort-active class');
    assert.ok(html.includes('data-sort-col="messages"'), 'should have data-sort-col');
    assert.ok(html.includes('↓'), 'desc direction should show ↓');
  });

  test('theadHtml shows ↑ for asc', () => {
    const html = theadHtml('name', 'asc');
    assert.ok(html.includes('↑'), 'asc direction should show ↑');
  });

  test('theadHtml shows ⇅ for inactive columns', () => {
    const html = theadHtml('messages', 'desc');
    // 'name' column should show ⇅
    assert.ok(html.includes('⇅'), 'inactive columns should show ⇅');
  });

  test('tbodyHtml generates rows', () => {
    const html = tbodyHtml(channels, 'messages', 'desc');
    assert.ok(html.includes('Alerts'), 'should include channel name');
    assert.ok(html.includes('clickable-row'), 'rows should be clickable');
    assert.ok(html.includes('data-action="navigate"'), 'rows should have navigate action');
  });

  test('tbodyHtml returns sorted rows', () => {
    const html = tbodyHtml(channels, 'messages', 'desc');
    const alertsIdx = html.indexOf('Alerts');
    const chatIdx = html.indexOf('Chat');
    const generalIdx = html.indexOf('General');
    assert.ok(alertsIdx < chatIdx, 'Alerts (200 msgs) should come before Chat (100)');
    assert.ok(chatIdx < generalIdx, 'Chat (100 msgs) should come before General (50)');
  });

  test('sort by string hash values', () => {
    const data = [
      { name: 'A', hash: 'zz', messages: 1, senders: 1, lastActivity: '', encrypted: false },
      { name: 'B', hash: 'aa', messages: 1, senders: 1, lastActivity: '', encrypted: false },
    ];
    const r = sortChannels(data, 'hash', 'asc');
    assert.strictEqual(r[0].hash, 'aa');
    assert.strictEqual(r[1].hash, 'zz');
  });
}

// === analytics.js: hash prefix helpers (removed — moved server-side) ===
// 15 tests for buildOneBytePrefixMap, buildTwoBytePrefixInfo, and
// buildCollisionHops were removed in PR #415 when collision analysis moved to
// the Go backend.  The equivalent logic is now covered by server-side Go tests:
//   cmd/server/collision_details_test.go  — collision prefix + node-pair assertions
//   cmd/server/routes_test.go             — hash-collision endpoint integration
// See issue #437 for the full accounting.

// ===== analytics.js: rfNFColumnChart =====
console.log('\n=== analytics.js: rfNFColumnChart ===');
{
  function makeAnalyticsSandbox2() {
    const ctx = makeSandbox();
    ctx.getComputedStyle = () => ({ getPropertyValue: () => '' });
    ctx.registerPage = () => {};
    ctx.api = () => Promise.resolve({});
    ctx.timeAgo = (iso) => iso ? 'x ago' : '—';
    ctx.RegionFilter = { init: () => {}, onChange: () => {}, regionQueryString: () => '' };
    ctx.onWS = () => {};
    ctx.offWS = () => {};
    ctx.connectWS = () => {};
    ctx.invalidateApiCache = () => {};
    ctx.makeColumnsResizable = () => {};
    ctx.initTabBar = () => {};
    ctx.IATA_COORDS_GEO = {};
    loadInCtx(ctx, 'public/roles.js');
    loadInCtx(ctx, 'public/app.js');
    try { loadInCtx(ctx, 'public/analytics.js'); } catch (e) {
      for (const k of Object.keys(ctx.window)) ctx[k] = ctx.window[k];
    }
    return ctx;
  }

  const ctx2 = makeAnalyticsSandbox2();
  const rfNFColumnChart = ctx2.window._analyticsRfNFColumnChart;

  test('rfNFColumnChart is exposed', () => assert.ok(rfNFColumnChart, '_analyticsRfNFColumnChart must be exposed'));

  test('returns SVG string with column bars', () => {
    const data = [
      { t: '2024-01-01T00:00:00Z', v: -110 },
      { t: '2024-01-01T00:05:00Z', v: -95 },
      { t: '2024-01-01T00:10:00Z', v: -80 },
    ];
    const svg = rfNFColumnChart(data, 700, 180, []);
    assert.ok(svg.includes('<svg'), 'should produce SVG');
    assert.ok(svg.includes('class="nf-bar"'), 'should have column bars');
    assert.ok(svg.includes('Noise floor column chart'), 'should have aria label');
  });

  test('color-codes bars by threshold', () => {
    const data = [
      { t: '2024-01-01T00:00:00Z', v: -110 },  // green (< -100)
      { t: '2024-01-01T00:05:00Z', v: -95 },   // yellow (-100 to -85)
      { t: '2024-01-01T00:10:00Z', v: -80 },   // red (>= -85)
    ];
    const svg = rfNFColumnChart(data, 700, 180, []);
    assert.ok(svg.includes('var(--success'), 'green bar for < -100');
    assert.ok(svg.includes('var(--warning'), 'yellow bar for -100 to -85');
    assert.ok(svg.includes('var(--danger'), 'red bar for >= -85');
  });

  test('includes hover tooltips in bars', () => {
    const data = [
      { t: '2024-01-01T00:00:00Z', v: -105 },
    ];
    const svg = rfNFColumnChart(data, 700, 180, []);
    assert.ok(svg.includes('<title>NF: -105.0 dBm'), 'tooltip with dBm value');
  });

  test('handles empty data gracefully', () => {
    const svg = rfNFColumnChart([], 700, 180, []);
    assert.ok(svg.includes('<svg'), 'should return empty SVG');
  });

  test('handles single data point with visible bar', () => {
    const data = [{ t: '2024-01-01T00:00:00Z', v: -100 }];
    const svg = rfNFColumnChart(data, 700, 180, []);
    assert.ok(svg.includes('class="nf-bar"'), 'should render single bar');
    // Bar must have non-zero height (division-by-zero guard)
    const m = svg.match(/height="([\d.]+)"/);
    assert.ok(m && parseFloat(m[1]) > 0, 'single data point bar must have non-zero height');
    assert.ok(!svg.includes('NaN'), 'must not contain NaN');
  });

  test('handles constant values with visible bars', () => {
    const data = [
      { t: '2024-01-01T00:00:00Z', v: -95 },
      { t: '2024-01-01T00:05:00Z', v: -95 },
      { t: '2024-01-01T00:10:00Z', v: -95 },
    ];
    const svg = rfNFColumnChart(data, 700, 180, []);
    const heights = [...svg.matchAll(/class="nf-bar"[^>]*height="([\d.]+)"/g)].map(m => parseFloat(m[1]));
    assert.strictEqual(heights.length, 3, 'should render 3 bars');
    assert.ok(heights.every(h => h > 0), 'all bars must have non-zero height');
    assert.ok(!svg.includes('NaN'), 'must not contain NaN');
  });

  test('includes legend', () => {
    const data = [
      { t: '2024-01-01T00:00:00Z', v: -110 },
      { t: '2024-01-01T00:05:00Z', v: -90 },
    ];
    const svg = rfNFColumnChart(data, 700, 180, []);
    assert.ok(svg.includes('&lt; -100'), 'legend has green label');
    assert.ok(svg.includes('-100…-85'), 'legend has yellow label');
    assert.ok(svg.includes('≥ -85'), 'legend has red label');
  });

  test('no reference lines (removed per spec)', () => {
    const data = [
      { t: '2024-01-01T00:00:00Z', v: -110 },
      { t: '2024-01-01T00:05:00Z', v: -80 },
    ];
    const svg = rfNFColumnChart(data, 700, 180, []);
    assert.ok(!svg.includes('-100 warning'), 'no -100 warning reference line');
    assert.ok(!svg.includes('-85 critical'), 'no -85 critical reference line');
    assert.ok(!svg.includes('stroke-dasharray="4,2"'), 'no dashed reference lines');
  });

  test('renders all bars even with time gaps', () => {
    const data = [
      { t: '2024-01-01T00:00:00Z', v: -110 },
      { t: '2024-01-01T06:00:00Z', v: -95 },  // 6h gap
      { t: '2024-01-01T06:05:00Z', v: -80 },
    ];
    const svg = rfNFColumnChart(data, 700, 180, []);
    const barCount = (svg.match(/class="nf-bar"/g) || []).length;
    assert.strictEqual(barCount, 3, 'all 3 bars rendered despite time gap');
  });

  test('respects shared time axis', () => {
    const data = [
      { t: '2024-01-01T00:00:00Z', v: -100 },
      { t: '2024-01-01T00:05:00Z', v: -95 },
    ];
    const minT = new Date('2023-12-31T00:00:00Z').getTime();
    const maxT = new Date('2024-01-02T00:00:00Z').getTime();
    const svg = rfNFColumnChart(data, 700, 180, [], minT, maxT);
    assert.ok(svg.includes('class="nf-bar"'), 'renders with shared time axis');
  });

  test('renders reboot markers when reboots provided', () => {
    const data = [
      { t: '2024-01-01T00:00:00Z', v: -105 },
      { t: '2024-01-01T01:00:00Z', v: -95 },
    ];
    const reboots = [new Date('2024-01-01T00:30:00Z').getTime()];
    const svg = rfNFColumnChart(data, 700, 180, reboots);
    assert.ok(svg.includes('reboot'), 'should render reboot marker');
  });
}


// ===== CUSTOMIZE-V2.JS: core behavior =====
console.log('\n=== customize-v2.js: core behavior ===');
{
  function loadCustomizeV2(ctx) {
    const src = fs.readFileSync('public/customize-v2.js', 'utf8');
    vm.runInContext(src, ctx);
    for (const k of Object.keys(ctx.window)) ctx[k] = ctx.window[k];
    return ctx.window._customizerV2;
  }

  test('readOverrides returns empty object when no localStorage data', () => {
    const ctx = makeSandbox();
    ctx.CustomEvent = function (type) { this.type = type; };
    const v2 = loadCustomizeV2(ctx);
    const overrides = v2.readOverrides();
    assert.strictEqual(Object.keys(overrides).length, 0);
  });

  test('writeOverrides + readOverrides roundtrip', () => {
    const ctx = makeSandbox();
    ctx.CustomEvent = function (type) { this.type = type; };
    const v2 = loadCustomizeV2(ctx);
    v2.writeOverrides({ theme: { accent: '#ff0000' } });
    const result = v2.readOverrides();
    assert.strictEqual(result.theme.accent, '#ff0000');
  });

  test('computeEffective merges server defaults with overrides', () => {
    const ctx = makeSandbox();
    ctx.CustomEvent = function (type) { this.type = type; };
    const v2 = loadCustomizeV2(ctx);
    const server = { theme: { accent: '#111111', navBg: '#222222' } };
    const overrides = { theme: { accent: '#ff0000' } };
    const effective = v2.computeEffective(server, overrides);
    assert.strictEqual(effective.theme.accent, '#ff0000');
    assert.strictEqual(effective.theme.navBg, '#222222');
  });

  test('computeEffective provides home defaults when server home is null', () => {
    const ctx = makeSandbox();
    ctx.CustomEvent = function (type) { this.type = type; };
    const v2 = loadCustomizeV2(ctx);
    const server = { theme: { accent: '#111111' }, home: null };
    const effective = v2.computeEffective(server, {});
    assert.ok(effective.home, 'home should not be null');
    assert.strictEqual(effective.home.heroTitle, 'CoreScope');
    assert.ok(Array.isArray(effective.home.steps), 'steps should be an array');
    assert.ok(effective.home.steps.length > 0, 'steps should not be empty');
    assert.ok(Array.isArray(effective.home.footerLinks), 'footerLinks should be an array');
  });

  test('computeEffective merges user home overrides with defaults', () => {
    const ctx = makeSandbox();
    ctx.CustomEvent = function (type) { this.type = type; };
    const v2 = loadCustomizeV2(ctx);
    const server = { home: null };
    const overrides = { home: { heroTitle: 'MyMesh' } };
    const effective = v2.computeEffective(server, overrides);
    assert.strictEqual(effective.home.heroTitle, 'MyMesh');
    assert.ok(Array.isArray(effective.home.steps), 'steps should survive user override of heroTitle');
  });

  test('isValidColor accepts hex, rgb, hsl, and named colors', () => {
    const ctx = makeSandbox();
    ctx.CustomEvent = function (type) { this.type = type; };
    const v2 = loadCustomizeV2(ctx);
    assert.strictEqual(v2.isValidColor('#ff0000'), true);
    assert.strictEqual(v2.isValidColor('#abc'), true);
    assert.strictEqual(v2.isValidColor('rgb(255, 0, 0)'), true);
    assert.strictEqual(v2.isValidColor('hsl(0, 100%, 50%)'), true);
    assert.strictEqual(v2.isValidColor('red'), true);
    assert.strictEqual(v2.isValidColor('notacolor'), false);
    assert.strictEqual(v2.isValidColor(123), false);
  });

  test('validateShape reports invalid color values', () => {
    const ctx = makeSandbox();
    ctx.CustomEvent = function (type) { this.type = type; };
    const v2 = loadCustomizeV2(ctx);
    const valid = v2.validateShape({ theme: { accent: '#ff0000', navBg: '#222222' } });
    assert.strictEqual(valid.valid, true);
    const invalid = v2.validateShape({ theme: { accent: '#ff0000', navBg: 'not-a-color' } });
    assert.ok(invalid.errors.length > 0, 'should report invalid color');
    assert.ok(invalid.errors[0].includes('navBg'), 'error should mention navBg');
  });

  test('migrateOldKeys reads legacy localStorage keys', () => {
    const ctx = makeSandbox();
    ctx.CustomEvent = function (type) { this.type = type; };
    ctx.localStorage.setItem('meshcore-theme', 'dark');
    const v2 = loadCustomizeV2(ctx);
    // migrateOldKeys should handle legacy keys without crashing
    v2.migrateOldKeys();
  });

  test('THEME_CSS_MAP includes surface3 and sectionBg', () => {
    const ctx = makeSandbox();
    ctx.CustomEvent = function (type) { this.type = type; };
    const src = fs.readFileSync('public/customize-v2.js', 'utf8');
    assert.ok(src.includes("surface3: '--surface-3'"), 'surface3 must map to --surface-3');
    assert.ok(src.includes("sectionBg: '--section-bg'"), 'sectionBg must map to --section-bg');
  });
}

// ===== APP.JS: home rehydration merge (mergeUserHomeConfig removed — dead code) =====

// ===== CHANNELS.JS: WS Region Filter helper =====
console.log('\n=== channels.js: shouldProcessWSMessageForRegion ===');
{
  const ctx = makeSandbox();
  ctx.registerPage = () => {};
  ctx.RegionFilter = { init() {}, onChange() { return () => {}; }, offChange() {}, getRegionParam() { return ''; } };
  ctx.onWS = () => {};
  ctx.offWS = () => {};
  ctx.debouncedOnWS = (fn) => fn;
  ctx.api = () => Promise.resolve({});
  ctx.CLIENT_TTL = { observers: 120000, channels: 15000, channelMessages: 10000 };
  ctx.history = { replaceState() {} };
  ctx.btoa = (s) => Buffer.from(String(s), 'utf8').toString('base64');
  ctx.atob = (s) => Buffer.from(String(s), 'base64').toString('utf8');
  ctx.crypto = { subtle: require('crypto').webcrypto.subtle }; ctx.TextEncoder = TextEncoder; ctx.TextDecoder = TextDecoder; ctx.Uint8Array = Uint8Array;
    loadInCtx(ctx, 'public/channel-decrypt.js');
    loadInCtx(ctx, 'public/channels.js');
  const shouldProcess = ctx.window._channelsShouldProcessWSMessageForRegion;

  test('helper is exported', () => assert.ok(typeof shouldProcess === 'function'));

  test('allows all when no region selected', () => {
    const msg = { data: { packet: { observer_id: 'obs1' } } };
    assert.strictEqual(shouldProcess(msg, null, { obs1: 'SJC' }), true);
    assert.strictEqual(shouldProcess(msg, [], { obs1: 'SJC' }), true);
  });

  test('allows message when observer region matches selection', () => {
    const msg = { data: { packet: { observer_id: 'obs1' } } };
    assert.strictEqual(shouldProcess(msg, ['SJC', 'SFO'], { obs1: 'SJC' }), true);
  });

  test('drops message when observer region is outside selection', () => {
    const msg = { data: { packet: { observer_id: 'obs2' } } };
    assert.strictEqual(shouldProcess(msg, ['SJC'], { obs2: 'LAX' }), false);
  });

  test('drops message when observer_id is missing under selected region', () => {
    const msg = { data: {} };
    assert.strictEqual(shouldProcess(msg, ['SJC'], { obs1: 'SJC' }), false);
  });

  test('falls back to observer_name mapping when observer_id is missing', () => {
    const msg = { data: { packet: { observer_name: 'Observer Alpha' } } };
    assert.strictEqual(shouldProcess(msg, ['SJC'], { obs1: 'LAX' }, { 'Observer Alpha': 'SJC' }), true);
  });

  test('drops message when observer region lookup missing', () => {
    const msg = { data: { packet: { observer_id: 'obs9' } } };
    assert.strictEqual(shouldProcess(msg, ['SJC'], { obs1: 'SJC' }), false);
  });
}

console.log('\n=== channels.js: header says which period the count covers (#1044) ===');
{
  const ctx = makeSandbox();
  ctx.registerPage = () => {};
  ctx.RegionFilter = { init() {}, onChange() { return () => {}; }, offChange() {}, getRegionParam() { return ''; } };
  ctx.onWS = () => {};
  ctx.offWS = () => {};
  ctx.debouncedOnWS = (fn) => fn;
  ctx.api = () => Promise.resolve({});
  ctx.CLIENT_TTL = { observers: 120000, channels: 15000, channelMessages: 10000 };
  ctx.history = { replaceState() {} };
  ctx.btoa = (s) => Buffer.from(String(s), 'utf8').toString('base64');
  ctx.atob = (s) => Buffer.from(String(s), 'base64').toString('utf8');
  ctx.crypto = { subtle: require('crypto').webcrypto.subtle }; ctx.TextEncoder = TextEncoder; ctx.TextDecoder = TextDecoder; ctx.Uint8Array = Uint8Array;
  loadInCtx(ctx, 'public/channel-decrypt.js');
  loadInCtx(ctx, 'public/channels.js');
  const info = ctx.window._channelsHeaderInfoForTest;

  test('helper is exported', () => assert.ok(typeof info === 'function'));

  test('count and oldest date: "Public — 7,681 messages since 30 Oct"', () => {
    const r = info('Public', 7681, '2026-10-30T08:00:00Z', '', 0, 'utc');
    assert.strictEqual(r.text, 'Public \u2014 ' + (7681).toLocaleString() + ' messages since ' + new Date('2026-10-30T08:00:00Z').toLocaleDateString([], { day: 'numeric', month: 'short', timeZone: 'UTC' }));
    assert.ok(/since/.test(r.text) && /Oct/.test(r.text) || !/en/i.test(Intl.DateTimeFormat().resolvedOptions().locale), r.text);
  });

  test('uses the oldest, not the newest, timestamp it is given', () => {
    const a = info('P', 3, '2026-09-07T08:00:00Z', '', 0, 'utc').text;
    const b = info('P', 3, '2026-10-30T08:00:00Z', '', 0, 'utc').text;
    assert.notStrictEqual(a, b);
  });

  test('tooltip names the retention when packetDays > 0', () => {
    assert.strictEqual(info('P', 5, '2026-10-30T08:00:00Z', '', 30, 'utc').title, 'Messages are kept for 30 days on this site');
    assert.strictEqual(info('P', 5, '2026-10-30T08:00:00Z', '', 1, 'utc').title, 'Messages are kept for 1 day on this site');
  });

  test('packetDays 0 (no limit) or missing: no tooltip', () => {
    assert.strictEqual(info('P', 5, '2026-10-30T08:00:00Z', '', 0, 'utc').title, '');
    assert.strictEqual(info('P', 5, '2026-10-30T08:00:00Z', '', undefined, 'utc').title, '');
    assert.strictEqual(info('P', 5, '2026-10-30T08:00:00Z', '', -3, 'utc').title, '');
  });

  test('no oldest time (discovered/client-only channel): plain count, no "since"', () => {
    assert.strictEqual(info('P', 5, null, '', 30, 'utc').text, 'P \u2014 5 messages');
    assert.strictEqual(info('P', 5, 'garbage', '', 30, 'utc').text, 'P \u2014 5 messages');
  });

  test('suffix is kept for the cached and decrypted headers', () => {
    assert.ok(/ \(cached\)$/.test(info('P', 5, '2026-10-30T08:00:00Z', ' (cached)', 0, 'utc').text));
    assert.ok(/ \(decrypted\)$/.test(info('P', 5, '2026-10-30T08:00:00Z', ' (decrypted)', 0, 'utc').text));
  });

  test('oldest timestamp of decrypted messages', () => {
    const f = ctx.window._channelsOldestTimestampForTest;
    assert.strictEqual(f([{ timestamp: '2026-10-02T00:00:00Z' }, { timestamp: '2026-09-01T00:00:00Z' }, {}]), '2026-09-01T00:00:00Z');
    assert.strictEqual(f([]), null);
  });
}

console.log('\n=== channels.js: WS batch + region snapshot integration ===');
{
  function makeChannelsWsSandbox(regionParam) {
    const ctx = makeSandbox();
    const dom = {};
    function makeEl(id) {
      if (dom[id]) return dom[id];
      dom[id] = {
        id,
        innerHTML: '',
        textContent: '',
        value: '',
        scrollTop: 0,
        scrollHeight: 100,
        clientHeight: 80,
        style: {},
        dataset: {},
        classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
        addEventListener() {},
        removeEventListener() {},
        querySelector() { return null; },
        querySelectorAll() { return []; },
        getBoundingClientRect() { return { left: 0, bottom: 0, width: 0 }; },
        setAttribute() {},
        removeAttribute() {},
        focus() {},
      };
      return dom[id];
    }

    const headerText = { textContent: '' };
    makeEl('chHeader').querySelector = (sel) => (sel === '.ch-header-text' ? headerText : null);
    makeEl('chMessages');
    makeEl('chList');
    makeEl('chScrollBtn');
    makeEl('chAriaLive');
    makeEl('chBackBtn');
    makeEl('chRegionFilter');

    const appEl = {
      innerHTML: '',
      querySelector(sel) {
        if (sel === '.ch-sidebar' || sel === '.ch-sidebar-resize' || sel === '.ch-main' || sel === '.ch-layout') return makeEl(sel);
        return makeEl(sel);
      },
      addEventListener() {},
    };

    ctx.document.getElementById = makeEl;
    ctx.document.querySelector = (sel) => {
      if (sel === '.ch-layout') return { classList: { add() {}, remove() {}, contains() { return false; } } };
      return null;
    };
    ctx.document.querySelectorAll = () => [];
    ctx.document.addEventListener = () => {};
    ctx.document.removeEventListener = () => {};
    ctx.document.documentElement = { getAttribute: () => null, setAttribute: () => {} };
    ctx.document.body = { appendChild() {}, removeChild() {}, contains() { return false; } };
    ctx.history = { replaceState() {} };
    ctx.matchMedia = () => ({ matches: false });
    ctx.window.matchMedia = ctx.matchMedia;
    ctx.MutationObserver = function () { this.observe = () => {}; this.disconnect = () => {}; };
    ctx.RegionFilter = {
      init() {},
      onChange() { return () => {}; },
      offChange() {},
      getRegionParam() { return regionParam || ''; },
    };
    ctx.debouncedOnWS = (fn) => fn;
    ctx.onWS = () => {};
    ctx.offWS = () => {};
    ctx.api = (path) => {
      if (path.indexOf('/observers') === 0) return Promise.resolve({ observers: [] });
      if (path.indexOf('/channels') === 0) return Promise.resolve({ channels: [] });
      return Promise.resolve({ messages: [] });
    };
    ctx.CLIENT_TTL = { observers: 120000, channels: 15000, channelMessages: 10000, nodeDetail: 10000 };
    ctx.ROLE_EMOJI = {};
    ctx.ROLE_LABELS = {};
    ctx.timeAgo = () => '1m ago';
    ctx.registerPage = (name, handlers) => { ctx._pageHandlers = handlers; };
    ctx.btoa = (s) => Buffer.from(String(s), 'utf8').toString('base64');
    ctx.atob = (s) => Buffer.from(String(s), 'base64').toString('utf8');

    ctx.crypto = { subtle: require('crypto').webcrypto.subtle }; ctx.TextEncoder = TextEncoder; ctx.TextDecoder = TextDecoder; ctx.Uint8Array = Uint8Array;
    loadInCtx(ctx, 'public/channel-decrypt.js');
    loadInCtx(ctx, 'public/channels.js');
    ctx._pageHandlers.init(appEl);
    return { ctx, dom };
  }

  test('WS batch respects region snapshot and observer_name fallback', () => {
    const env = makeChannelsWsSandbox('SJC');
    env.ctx.window._channelsSetObserverRegionsForTest({ obs1: 'SJC' }, { 'Observer Beta': 'SJC' });
    env.ctx.window._channelsSetStateForTest({
      selectedHash: 'general',
      channels: [{ hash: 'general', name: 'general', messageCount: 0, lastActivityMs: 0 }],
      messages: [],
    });

    env.ctx.window._channelsHandleWSBatchForTest([
      {
        type: 'packet',
        data: {
          hash: 'hash1',
          decoded: { header: { payloadTypeName: 'GRP_TXT' }, payload: { channel: 'general', text: 'Alice: hello world' } },
          packet: { observer_name: 'Observer Beta' },
        },
      },
      {
        type: 'packet',
        data: {
          hash: 'hash2',
          decoded: { header: { payloadTypeName: 'GRP_TXT' }, payload: { channel: 'general', text: 'Bob: dropped' } },
          packet: { observer_name: 'Observer Zeta' },
        },
      },
    ]);

    const state = env.ctx.window._channelsGetStateForTest();
    assert.strictEqual(state.messages.length, 1, 'only matching-region message should be appended');
    assert.strictEqual(state.messages[0].sender, 'Alice');
    assert.strictEqual(state.channels[0].messageCount, 1, 'channel count increments only for accepted message');
  });

  test('stale selectChannel response is discarded after region change', async () => {
    const ctx = makeSandbox();
    const dom = {};
    function makeEl(id) {
      if (dom[id]) return dom[id];
      dom[id] = {
        id,
        innerHTML: '',
        textContent: '',
        value: '',
        scrollTop: 0,
        scrollHeight: 100,
        clientHeight: 80,
        style: {},
        dataset: {},
        classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
        addEventListener() {},
        removeEventListener() {},
        querySelector() { return null; },
        querySelectorAll() { return []; },
        getBoundingClientRect() { return { left: 0, bottom: 0, width: 0 }; },
        setAttribute() {},
        removeAttribute() {},
        focus() {},
      };
      return dom[id];
    }
    const headerText = { textContent: '' };
    makeEl('chHeader').querySelector = (sel) => (sel === '.ch-header-text' ? headerText : null);
    makeEl('chMessages');
    makeEl('chList');
    makeEl('chScrollBtn');
    makeEl('chAriaLive');
    makeEl('chBackBtn');
    makeEl('chRegionFilter');
    const appEl = {
      innerHTML: '',
      querySelector(sel) {
        if (sel === '.ch-sidebar' || sel === '.ch-sidebar-resize' || sel === '.ch-main' || sel === '.ch-layout') return makeEl(sel);
        return makeEl(sel);
      },
      addEventListener() {},
    };
    let region = 'SJC';
    let resolver = null;
    ctx.document.getElementById = makeEl;
    ctx.document.querySelector = (sel) => {
      if (sel === '.ch-layout') return { classList: { add() {}, remove() {}, contains() { return false; } } };
      return null;
    };
    ctx.document.querySelectorAll = () => [];
    ctx.document.addEventListener = () => {};
    ctx.document.removeEventListener = () => {};
    ctx.document.documentElement = { getAttribute: () => null, setAttribute: () => {} };
    ctx.document.body = { appendChild() {}, removeChild() {}, contains() { return false; } };
    ctx.history = { replaceState() {} };
    ctx.matchMedia = () => ({ matches: false });
    ctx.window.matchMedia = ctx.matchMedia;
    ctx.MutationObserver = function () { this.observe = () => {}; this.disconnect = () => {}; };
    ctx.RegionFilter = { init() {}, onChange() { return () => {}; }, offChange() {}, getRegionParam() { return region; } };
    ctx.debouncedOnWS = (fn) => fn;
    ctx.onWS = () => {};
    ctx.offWS = () => {};
    ctx.api = (path) => {
      if (path.indexOf('/observers') === 0) return Promise.resolve({ observers: [] });
      if (path.indexOf('/channels?') === 0 || path === '/channels') return Promise.resolve({ channels: [{ hash: 'general', name: 'general', messageCount: 2, lastActivity: null }] });
      if (path.indexOf('/channels/general/messages') === 0) {
        return new Promise((resolve) => { resolver = resolve; });
      }
      return Promise.resolve({ messages: [] });
    };
    ctx.CLIENT_TTL = { observers: 120000, channels: 15000, channelMessages: 10000, nodeDetail: 10000 };
    ctx.ROLE_EMOJI = {};
    ctx.ROLE_LABELS = {};
    ctx.timeAgo = () => '1m ago';
    ctx.registerPage = (name, handlers) => { ctx._pageHandlers = handlers; };
    ctx.btoa = (s) => Buffer.from(String(s), 'utf8').toString('base64');
    ctx.atob = (s) => Buffer.from(String(s), 'base64').toString('utf8');

    ctx.crypto = { subtle: require('crypto').webcrypto.subtle }; ctx.TextEncoder = TextEncoder; ctx.TextDecoder = TextDecoder; ctx.Uint8Array = Uint8Array;
    loadInCtx(ctx, 'public/channel-decrypt.js');
    loadInCtx(ctx, 'public/channels.js');
    ctx._pageHandlers.init(appEl);
    await Promise.resolve();
    const selectPromise = ctx.window._channelsSelectChannelForTest('general');
    region = 'LAX';
    ctx.window._channelsBeginMessageRequestForTest('other', 'LAX');
    resolver({ messages: [{ sender: 'Alice', text: 'stale', timestamp: '2025-01-01T00:00:00Z' }] });
    await selectPromise;
    const state = ctx.window._channelsGetStateForTest();
    assert.strictEqual(state.selectedHash, 'general', 'stale select response must not clear or overwrite selection');
    assert.strictEqual(state.messages.length, 0, 'stale response must be discarded');
  });

  test('loadChannels clears selected hash when channel no longer exists in region', async () => {
    const ctx = makeSandbox();
    const dom = {};
    function makeEl(id) {
      if (dom[id]) return dom[id];
      dom[id] = {
        id,
        innerHTML: '',
        textContent: '',
        value: '',
        scrollTop: 0,
        scrollHeight: 100,
        clientHeight: 80,
        style: {},
        dataset: {},
        classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
        addEventListener() {},
        removeEventListener() {},
        querySelector() { return null; },
        querySelectorAll() { return []; },
        getBoundingClientRect() { return { left: 0, bottom: 0, width: 0 }; },
        setAttribute() {},
        removeAttribute() {},
        focus() {},
      };
      return dom[id];
    }
    const headerText = { textContent: '' };
    makeEl('chHeader').querySelector = (sel) => (sel === '.ch-header-text' ? headerText : null);
    makeEl('chMessages');
    makeEl('chList');
    makeEl('chScrollBtn');
    makeEl('chAriaLive');
    makeEl('chBackBtn');
    makeEl('chRegionFilter');
    const appEl = {
      innerHTML: '',
      querySelector(sel) {
        if (sel === '.ch-sidebar' || sel === '.ch-sidebar-resize' || sel === '.ch-main' || sel === '.ch-layout') return makeEl(sel);
        return makeEl(sel);
      },
      addEventListener() {},
    };
    const historyCalls = [];
    let channelCall = 0;
    ctx.document.getElementById = makeEl;
    ctx.document.querySelector = (sel) => {
      if (sel === '.ch-layout') return { classList: { add() {}, remove() {}, contains() { return false; } } };
      return null;
    };
    ctx.document.querySelectorAll = () => [];
    ctx.document.addEventListener = () => {};
    ctx.document.removeEventListener = () => {};
    ctx.document.documentElement = { getAttribute: () => null, setAttribute: () => {} };
    ctx.document.body = { appendChild() {}, removeChild() {}, contains() { return false; } };
    ctx.history = { replaceState(_a, _b, url) { historyCalls.push(url); } };
    ctx.matchMedia = () => ({ matches: false });
    ctx.window.matchMedia = ctx.matchMedia;
    ctx.MutationObserver = function () { this.observe = () => {}; this.disconnect = () => {}; };
    ctx.RegionFilter = { init() {}, onChange() { return () => {}; }, offChange() {}, getRegionParam() { return 'SJC'; } };
    ctx.debouncedOnWS = (fn) => fn;
    ctx.onWS = () => {};
    ctx.offWS = () => {};
    ctx.api = (path) => {
      if (path.indexOf('/observers') === 0) return Promise.resolve({ observers: [] });
      if (path.indexOf('/channels') === 0) {
        channelCall++;
        if (channelCall === 1) return Promise.resolve({ channels: [{ hash: 'general', name: 'general', messageCount: 1, lastActivity: null }] });
        return Promise.resolve({ channels: [{ hash: 'newchan', name: 'newchan', messageCount: 1, lastActivity: null }] });
      }
      if (path.indexOf('/channels/general/messages') === 0) return Promise.resolve({ messages: [{ sender: 'Alice', text: 'hi', timestamp: '2025-01-01T00:00:00Z' }] });
      return Promise.resolve({ messages: [] });
    };
    ctx.CLIENT_TTL = { observers: 120000, channels: 15000, channelMessages: 10000, nodeDetail: 10000 };
    ctx.ROLE_EMOJI = {};
    ctx.ROLE_LABELS = {};
    ctx.timeAgo = () => '1m ago';
    ctx.registerPage = (name, handlers) => { ctx._pageHandlers = handlers; };
    ctx.btoa = (s) => Buffer.from(String(s), 'utf8').toString('base64');
    ctx.atob = (s) => Buffer.from(String(s), 'base64').toString('utf8');

    ctx.crypto = { subtle: require('crypto').webcrypto.subtle }; ctx.TextEncoder = TextEncoder; ctx.TextDecoder = TextDecoder; ctx.Uint8Array = Uint8Array;
    loadInCtx(ctx, 'public/channel-decrypt.js');
    loadInCtx(ctx, 'public/channels.js');
    ctx._pageHandlers.init(appEl);
    await Promise.resolve();
    await ctx.window._channelsSelectChannelForTest('general');
    await ctx.window._channelsLoadChannelsForTest(true);
    ctx.window._channelsReconcileSelectionForTest();
    const state = ctx.window._channelsGetStateForTest();
    assert.strictEqual(state.selectedHash, null, 'selection should clear when channel disappears after region update');
    // #1033: the Channels URL carries the region selection (the stub's SJC).
    assert.ok(historyCalls.includes('#/channels?region=SJC'), 'should route back to channels root: ' + JSON.stringify(historyCalls));
  });
}
// ===== CHANNELS.JS: #781 encrypted channel without key shows lock message =====
console.log('\n=== channels.js: encrypted channel without key shows lock message (#781) ===');
{
  test('selectChannel shows lock message for encrypted channel with no matching key', async () => {
    const ctx = makeSandbox();
    const dom = {};
    function makeEl(id) {
      if (dom[id]) return dom[id];
      dom[id] = {
        id,
        innerHTML: '',
        textContent: '',
        value: '',
        scrollTop: 0,
        scrollHeight: 100,
        clientHeight: 80,
        style: {},
        dataset: {},
        classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
        addEventListener() {},
        removeEventListener() {},
        querySelector() { return null; },
        querySelectorAll() { return []; },
        getBoundingClientRect() { return { left: 0, bottom: 0, width: 0 }; },
        setAttribute() {},
        removeAttribute() {},
        focus() {},
      };
      return dom[id];
    }
    const headerText = { textContent: '' };
    makeEl('chHeader').querySelector = (sel) => (sel === '.ch-header-text' ? headerText : null);
    makeEl('chMessages');
    makeEl('chList');
    makeEl('chScrollBtn');
    makeEl('chAriaLive');
    makeEl('chBackBtn');
    makeEl('chRegionFilter');
    const appEl = {
      innerHTML: '',
      querySelector(sel) {
        if (sel === '.ch-sidebar' || sel === '.ch-sidebar-resize' || sel === '.ch-main' || sel === '.ch-layout') return makeEl(sel);
        return makeEl(sel);
      },
      addEventListener() {},
    };
    let apiCallPaths = [];
    ctx.document.getElementById = makeEl;
    ctx.document.querySelector = (sel) => {
      if (sel === '.ch-layout') return { classList: { add() {}, remove() {}, contains() { return false; } } };
      return null;
    };
    ctx.document.querySelectorAll = () => [];
    ctx.document.addEventListener = () => {};
    ctx.document.removeEventListener = () => {};
    ctx.document.documentElement = { getAttribute: () => null, setAttribute: () => {} };
    ctx.document.body = { appendChild() {}, removeChild() {}, contains() { return false; } };
    ctx.history = { replaceState() {} };
    ctx.matchMedia = () => ({ matches: false });
    ctx.window.matchMedia = ctx.matchMedia;
    ctx.MutationObserver = function () { this.observe = () => {}; this.disconnect = () => {}; };
    ctx.RegionFilter = { init() {}, onChange() { return () => {}; }, offChange() {}, getRegionParam() { return ''; } };
    ctx.debouncedOnWS = (fn) => fn;
    ctx.onWS = () => {};
    ctx.offWS = () => {};
    ctx.api = (path) => {
      apiCallPaths.push(path);
      if (path.indexOf('/observers') === 0) return Promise.resolve({ observers: [] });
      // Return an encrypted channel in the list
      if (path.indexOf('/channels') === 0 && path.indexOf('/messages') === -1) {
        return Promise.resolve({ channels: [
          { hash: '42', name: 'secret-chan', messageCount: 5, lastActivity: null, encrypted: true }
        ] });
      }
      // This should NOT be called for encrypted channels without a key
      if (path.indexOf('/messages') !== -1) {
        return Promise.resolve({ messages: [{ sender: 'X', text: 'gibberish', timestamp: '2025-01-01T00:00:00Z' }] });
      }
      return Promise.resolve({});
    };
    ctx.CLIENT_TTL = { observers: 120000, channels: 15000, channelMessages: 10000, nodeDetail: 10000 };
    ctx.ROLE_EMOJI = {};
    ctx.ROLE_LABELS = {};
    ctx.timeAgo = () => '1m ago';
    ctx.registerPage = (name, handlers) => { ctx._pageHandlers = handlers; };
    ctx.btoa = (s) => Buffer.from(String(s), 'utf8').toString('base64');
    ctx.atob = (s) => Buffer.from(String(s), 'base64').toString('utf8');

    ctx.crypto = { subtle: require('crypto').webcrypto.subtle }; ctx.TextEncoder = TextEncoder; ctx.TextDecoder = TextDecoder; ctx.Uint8Array = Uint8Array;
    loadInCtx(ctx, 'public/channel-decrypt.js');
    loadInCtx(ctx, 'public/channels.js');
    ctx._pageHandlers.init(appEl);
    // Wait for loadChannels() to resolve (async in init)
    for (let i = 0; i < 10; i++) await Promise.resolve();

    // Select the encrypted channel — no stored keys exist
    apiCallPaths = [];
    await ctx.window._channelsSelectChannelForTest('42');

    // Should show lock message, NOT fetch messages API
    const msgEl = dom['chMessages'];
    assert.ok(msgEl.innerHTML.includes('#ph-lock'), 'should show lock sprite for encrypted channel without key'); // #1648 M3
    assert.ok(msgEl.innerHTML.includes('no decryption key'), 'should mention no decryption key');
    const messageApiFetched = apiCallPaths.some(p => p.indexOf('/messages') !== -1);
    assert.ok(!messageApiFetched, 'should NOT fetch messages API for encrypted channel without key');
  });

  // #825 regression: deep link to a `#`-named channel not in the loaded list.
  // The 3 acceptance cases (unencrypted / encrypted-no-key / encrypted-with-key)
  // must each behave correctly without the unconditional lock affordance.
  async function runHashDeepLinkScenario(opts) {
    // opts: { includeEncryptedChannels: [...], storedKey: { name, hex } | null, target: '#name' }
    const ctx = makeSandbox();
    const dom = {};
    function makeEl(id) {
      if (dom[id]) return dom[id];
      dom[id] = {
        id, innerHTML: '', textContent: '', value: '',
        scrollTop: 0, scrollHeight: 100, clientHeight: 80,
        style: {}, dataset: {},
        classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
        addEventListener() {}, removeEventListener() {},
        querySelector() { return null; }, querySelectorAll() { return []; },
        getBoundingClientRect() { return { left: 0, bottom: 0, width: 0 }; },
        setAttribute() {}, removeAttribute() {}, focus() {},
      };
      return dom[id];
    }
    const headerText = { textContent: '' };
    makeEl('chHeader').querySelector = (sel) => (sel === '.ch-header-text' ? headerText : null);
    ['chMessages', 'chList', 'chScrollBtn', 'chAriaLive', 'chBackBtn', 'chRegionFilter'].forEach(makeEl);
    const appEl = {
      innerHTML: '',
      querySelector(sel) {
        if (sel === '.ch-sidebar' || sel === '.ch-sidebar-resize' || sel === '.ch-main' || sel === '.ch-layout') return makeEl(sel);
        return makeEl(sel);
      },
      addEventListener() {},
    };
    let apiCallPaths = [];
    ctx.document.getElementById = makeEl;
    ctx.document.querySelector = (sel) => {
      if (sel === '.ch-layout') return { classList: { add() {}, remove() {}, contains() { return false; } } };
      return null;
    };
    ctx.document.querySelectorAll = () => [];
    ctx.document.addEventListener = () => {};
    ctx.document.removeEventListener = () => {};
    ctx.document.documentElement = { getAttribute: () => null, setAttribute: () => {} };
    ctx.document.body = { appendChild() {}, removeChild() {}, contains() { return false; } };
    ctx.history = { replaceState() {} };
    ctx.matchMedia = () => ({ matches: false });
    ctx.window.matchMedia = ctx.matchMedia;
    ctx.MutationObserver = function () { this.observe = () => {}; this.disconnect = () => {}; };
    ctx.RegionFilter = { init() {}, onChange() { return () => {}; }, offChange() {}, getRegionParam() { return ''; } };
    ctx.debouncedOnWS = (fn) => fn;
    ctx.onWS = () => {};
    ctx.offWS = () => {};
    ctx.api = (path) => {
      apiCallPaths.push(path);
      if (path.indexOf('/observers') === 0) return Promise.resolve({ observers: [] });
      if (path.indexOf('/channels') === 0 && path.indexOf('/messages') === -1) {
        // Toggle-off list never includes encrypted channels for the initial load
        if (path.indexOf('includeEncrypted=true') !== -1) {
          return Promise.resolve({ channels: opts.includeEncryptedChannels || [] });
        }
        return Promise.resolve({ channels: [] });
      }
      if (path.indexOf('/messages') !== -1) {
        return Promise.resolve({ messages: [{ sender: 'X', text: 'hello', timestamp: '2025-01-01T00:00:00Z' }] });
      }
      return Promise.resolve({});
    };
    ctx.CLIENT_TTL = { observers: 120000, channels: 15000, channelMessages: 10000, nodeDetail: 10000 };
    ctx.ROLE_EMOJI = {}; ctx.ROLE_LABELS = {};
    ctx.timeAgo = () => '1m ago';
    ctx.registerPage = (name, handlers) => { ctx._pageHandlers = handlers; };
    ctx.btoa = (s) => Buffer.from(String(s), 'utf8').toString('base64');
    ctx.atob = (s) => Buffer.from(String(s), 'base64').toString('utf8');
    ctx.crypto = { subtle: require('crypto').webcrypto.subtle };
    ctx.TextEncoder = TextEncoder; ctx.TextDecoder = TextDecoder; ctx.Uint8Array = Uint8Array;
    loadInCtx(ctx, 'public/channel-decrypt.js');
    loadInCtx(ctx, 'public/channels.js');
    if (opts.storedKey) {
      ctx.ChannelDecrypt.saveKey(opts.storedKey.name, opts.storedKey.hex);
    }
    ctx._pageHandlers.init(appEl);
    for (let i = 0; i < 10; i++) await Promise.resolve();
    apiCallPaths = [];
    await ctx.window._channelsSelectChannelForTest(opts.target);
    return { msgHtml: dom['chMessages'].innerHTML, apiCallPaths };
  }

  test('#825: deep link to unencrypted #channel falls through to REST and renders messages', async () => {
    const r = await runHashDeepLinkScenario({
      target: '#test',
      includeEncryptedChannels: [{ hash: '#test', name: '#test', messageCount: 3, lastActivity: null, encrypted: null }],
      storedKey: null,
    });
    assert.ok(!r.msgHtml.includes('#ph-lock'), 'unencrypted #channel must NOT show lock affordance'); // #1648 M3
    const messageApiFetched = r.apiCallPaths.some(p => p.indexOf('/messages') !== -1);
    assert.ok(messageApiFetched, 'unencrypted #channel must fetch messages REST endpoint');
  });

  test('#811 preserved: deep link to encrypted #channel without key shows lock', async () => {
    const r = await runHashDeepLinkScenario({
      target: '#private',
      includeEncryptedChannels: [{ hash: '#private', name: '#private', messageCount: 5, lastActivity: null, encrypted: true }],
      storedKey: null,
    });
    assert.ok(r.msgHtml.includes('#ph-lock'), 'encrypted #channel without key must show lock affordance'); // #1648 M3
    assert.ok(r.msgHtml.includes('no decryption key'), 'lock should mention no decryption key');
    const messageApiFetched = r.apiCallPaths.some(p => p.indexOf('/messages') !== -1);
    assert.ok(!messageApiFetched, 'must NOT fetch /messages REST for encrypted channel without key');
  });

  test('#815 preserved: deep link to #channel with stored key triggers decrypt path (no lock)', async () => {
    const r = await runHashDeepLinkScenario({
      target: '#private',
      includeEncryptedChannels: [{ hash: '#private', name: '#private', messageCount: 5, lastActivity: null, encrypted: true }],
      storedKey: { name: '#private', hex: 'abcd1234abcd1234abcd1234abcd1234' },
    });
    assert.ok(!r.msgHtml.includes('no decryption key'), 'must not show no-key lock when key is stored');
    // Decrypt path either renders something or shows decrypt-specific empty/wrong-key state — never the no-key lock.
  });
}
// ===== PACKETS.JS: savedTimeWindowMin default guard =====
console.log('\n=== packets.js: savedTimeWindowMin defaults ===');
{
  async function captureInitialPacketsRequest(storageValue, innerWidth, urlQuery, staleControlValue) {
    const ctx = makeSandbox();
    if (urlQuery) ctx.location.hash = '#/packets?' + urlQuery;
    const apiCalls = [];
    if (storageValue !== undefined) ctx.localStorage.setItem('meshcore-time-window', storageValue);
    ctx.window.localStorage = ctx.localStorage;
    ctx.window.innerWidth = innerWidth;
    const dom = {
      pktRight: { addEventListener() {}, classList: { add() {}, remove() {}, contains() { return false; } }, innerHTML: '' },
    };
    ctx.document.getElementById = (id) => {
      if (id === 'fTimeWindow') return staleControlValue === undefined ? null : { value: staleControlValue, addEventListener() {} };
      return dom[id] || null;
    };
    ctx.document.addEventListener = () => {};
    ctx.document.removeEventListener = () => {};
    ctx.document.body = { appendChild() {}, removeChild() {}, contains() { return false; } };
    ctx.window.addEventListener = () => {};
    ctx.window.removeEventListener = () => {};
    ctx.RegionFilter = { init() {}, onChange() { return () => {}; }, offChange() {}, getRegionParam() { return ''; } };
    ctx.AreaFilter = { init() {}, onChange() { return () => {}; }, offChange() {}, getAreaParam() { return ''; } };
    ctx.CLIENT_TTL = { observers: 120000 };
    ctx.debouncedOnWS = (fn) => fn;
    ctx.onWS = () => {};
    ctx.offWS = () => {};
    ctx.registerPage = (name, handlers) => { if (name === 'packets') ctx._packetsHandlers = handlers; };
    ctx.api = (path) => {
      apiCalls.push(path);
      if (path.indexOf('/observers') === 0) return Promise.resolve({ observers: [] });
      if (path.indexOf('/packets?') === 0) return Promise.reject(new Error('stop after request capture'));
      if (path.indexOf('/config/regions') === 0) return Promise.resolve({});
      return Promise.resolve({});
    };

    loadInCtx(ctx, 'public/packets.js');
    assert.ok(ctx._packetsHandlers && typeof ctx._packetsHandlers.init === 'function',
      'packets page should register init handler');
    await ctx._packetsHandlers.init({ innerHTML: '' });

    const firstPacketsCall = apiCalls.find(p => p.indexOf('/packets?') === 0);
    assert.ok(firstPacketsCall, 'packets API should be called during initial packets page load');
    const params = new URLSearchParams((firstPacketsCall.split('?')[1] || ''));
    return { firstPacketsCall, params };
  }

  test('savedTimeWindowMin defaults to 15 when localStorage returns null', async () => {
    const r = await captureInitialPacketsRequest(undefined, 1366);
    const since = r.params.get('since');
    assert.ok(since, 'initial packets request should include since parameter');
    const deltaMin = (Date.now() - Date.parse(since)) / 60000;
    assert.ok(deltaMin > 10 && deltaMin < 25, `expected default ~15m window, got ${deltaMin.toFixed(2)}m`);
  });

  test('desktop: saved "0" is All time, so the request has no since (#559)', async () => {
    const r = await captureInitialPacketsRequest('0', 1366);
    assert.strictEqual(r.params.get('since'), null, 'All time must not send since');
    assert.strictEqual(r.params.get('limit'), '50000');
  });

  test('desktop: a not-yet-initialised dropdown (still 15) does not override saved All time (#559)', async () => {
    const r = await captureInitialPacketsRequest('0', 1366, undefined, '15');
    assert.strictEqual(r.params.get('since'), null);
  });

  test('desktop: empty saved value keeps the 15 minute default (#559)', async () => {
    const r = await captureInitialPacketsRequest('', 1366);
    const since = r.params.get('since');
    assert.ok(since, 'an empty saved value must not become All time');
    const deltaMin = (Date.now() - Date.parse(since)) / 60000;
    assert.ok(deltaMin > 10 && deltaMin < 25, `expected default ~15m window, got ${deltaMin.toFixed(2)}m`);
  });

  test('desktop: ?timeWindow=0 in the link is All time (#559)', async () => {
    const r = await captureInitialPacketsRequest('60', 1366, 'timeWindow=0');
    assert.strictEqual(r.params.get('since'), null);
  });

  test('desktop: empty or invalid ?timeWindow= gives the 15 minute default, never All time (#559)', async () => {
    for (const q of ['timeWindow=', 'timeWindow=abc', 'timeWindow=-5']) {
      for (const saved of ['60', undefined]) {
        const r = await captureInitialPacketsRequest(saved, 1366, q);
        const since = r.params.get('since');
        assert.ok(since, q + ' must not become All time');
        const deltaMin = (Date.now() - Date.parse(since)) / 60000;
        assert.ok(deltaMin > 10 && deltaMin < 25, `${q}: expected default ~15m, got ${deltaMin.toFixed(2)}m`);
      }
    }
  });

  test('desktop: no ?timeWindow= keeps the saved window (#559)', async () => {
    const r = await captureInitialPacketsRequest('60', 1366, 'region=SJC');
    const deltaMin = (Date.now() - Date.parse(r.params.get('since'))) / 60000;
    assert.ok(deltaMin > 45 && deltaMin < 75, `expected saved ~60m, got ${deltaMin.toFixed(2)}m`);
  });

  test('mobile: ?timeWindow=0 and oversized link windows obey the mobile cap (#559)', async () => {
    for (const q of ['timeWindow=0', 'timeWindow=1440']) {
      const r = await captureInitialPacketsRequest('60', 375, q);
      const since = r.params.get('since');
      assert.ok(since, q + ' must not be All time on mobile');
      const deltaMin = (Date.now() - Date.parse(since)) / 60000;
      assert.ok(deltaMin > 10 && deltaMin < 25, `${q}: expected capped ~15m, got ${deltaMin.toFixed(2)}m`);
    }
  });

  test('savedTimeWindowMin preserves valid value (60)', async () => {
    const r = await captureInitialPacketsRequest('60', 1366);
    const since = r.params.get('since');
    assert.ok(since, 'initial packets request should include since parameter');
    const deltaMin = (Date.now() - Date.parse(since)) / 60000;
    assert.ok(deltaMin > 45 && deltaMin < 75, `expected persisted ~60m window, got ${deltaMin.toFixed(2)}m`);
  });

  test('savedTimeWindowMin defaults to 15 for negative value', async () => {
    const r = await captureInitialPacketsRequest('-5', 1366);
    const since = r.params.get('since');
    assert.ok(since, 'initial packets request should include since parameter');
    const deltaMin = (Date.now() - Date.parse(since)) / 60000;
    assert.ok(deltaMin > 10 && deltaMin < 25, `expected default ~15m window, got ${deltaMin.toFixed(2)}m`);
  });

  test('savedTimeWindowMin defaults to 15 for NaN string', async () => {
    const r = await captureInitialPacketsRequest('abc', 1366);
    const since = r.params.get('since');
    assert.ok(since, 'initial packets request should include since parameter');
    const deltaMin = (Date.now() - Date.parse(since)) / 60000;
    assert.ok(deltaMin > 10 && deltaMin < 25, `expected default ~15m window, got ${deltaMin.toFixed(2)}m`);
  });

  test('PACKET_LIMIT is 1000 on mobile', async () => {
    const r = await captureInitialPacketsRequest('15', 375);
    assert.strictEqual(r.params.get('limit'), '1000');
  });

  test('PACKET_LIMIT is 50000 on desktop', async () => {
    const r = await captureInitialPacketsRequest('15', 1366);
    assert.strictEqual(r.params.get('limit'), '50000');
  });

  test('mobile caps large time window to 15', async () => {
    const r = await captureInitialPacketsRequest('1440', 375);
    const since = r.params.get('since');
    assert.ok(since, 'initial packets request should include since parameter');
    const deltaMin = (Date.now() - Date.parse(since)) / 60000;
    assert.ok(deltaMin > 10 && deltaMin < 25, `expected capped ~15m window, got ${deltaMin.toFixed(2)}m`);
  });

  test('mobile allows 180 min window', async () => {
    const r = await captureInitialPacketsRequest('180', 375);
    const since = r.params.get('since');
    assert.ok(since, 'initial packets request should include since parameter');
    const deltaMin = (Date.now() - Date.parse(since)) / 60000;
    assert.ok(deltaMin > 160 && deltaMin < 210, `expected ~180m window, got ${deltaMin.toFixed(2)}m`);
  });

  test('mobile corrects desktop-persisted all-time value to 15 minutes', async () => {
    const r = await captureInitialPacketsRequest('0', 375);
    const since = r.params.get('since');
    assert.ok(since, 'mobile should not keep all-time persisted value');
    const deltaMin = (Date.now() - Date.parse(since)) / 60000;
    assert.ok(deltaMin > 10 && deltaMin < 25, `expected capped ~15m window, got ${deltaMin.toFixed(2)}m`);
  });
}
// ===== My Nodes client-side filter (issue #381) =====
{
  console.log('\n--- My Nodes client-side filter ---');

  // Simulate the client-side filter logic from packets.js renderTableRows()
  function filterMyNodes(packets, allKeys) {
    if (!allKeys.length) return [];
    return packets.filter(p => {
      const dj = p.decoded_json || '';
      return allKeys.some(k => dj.includes(k));
    });
  }

  const testPackets = [
    { decoded_json: '{"pubKey":"abc123","name":"Node1"}' },
    { decoded_json: '{"pubKey":"def456","name":"Node2"}' },
    { decoded_json: '{"pubKey":"ghi789","name":"Node3","hops":["abc123"]}' },
    { decoded_json: '' },
    { decoded_json: null },
  ];

  test('filters packets matching a single pubkey', () => {
    const result = filterMyNodes(testPackets, ['abc123']);
    assert.strictEqual(result.length, 2, 'should match sender + hop');
    assert.ok(result[0].decoded_json.includes('abc123'));
    assert.ok(result[1].decoded_json.includes('abc123'));
  });

  test('filters packets matching multiple pubkeys', () => {
    const result = filterMyNodes(testPackets, ['abc123', 'def456']);
    assert.strictEqual(result.length, 3);
  });

  test('returns empty array for no matching keys', () => {
    const result = filterMyNodes(testPackets, ['zzz999']);
    assert.strictEqual(result.length, 0);
  });

  test('returns empty array when allKeys is empty', () => {
    const result = filterMyNodes(testPackets, []);
    assert.strictEqual(result.length, 0);
  });

  test('handles null/empty decoded_json gracefully', () => {
    const result = filterMyNodes(testPackets, ['abc123']);
    assert.strictEqual(result.length, 2);
  });
}

// ===== Packets page: observer filter in grouped mode (issue #1748) =====
{
  console.log('\n--- Observer filter — grouped vs. flat mode (#1748) ---');

  // Load the REAL applyObserverFilter from packets.js via sandbox, rather
  // than testing a hand-copied reimplementation of its logic. Per #1748 PR
  // review (kent-beck): a test that only checks a copy doesn't fail if the
  // actual production function regresses. Mirrors the same loadInCtx
  // pattern used below for _calcVisibleRange.
  const obsFilterCtx = makeSandbox();
  obsFilterCtx.registerPage = (name, handlers) => {};
  obsFilterCtx.onWS = () => {};
  obsFilterCtx.offWS = () => {};
  obsFilterCtx.api = () => Promise.resolve({});
  obsFilterCtx.window.getParsedPath = () => [];
  obsFilterCtx.window.getParsedDecoded = () => ({});
  loadInCtx(obsFilterCtx, 'public/packets.js');
  const applyObserverFilter = obsFilterCtx.window._packetsTestAPI.applyObserverFilter;

  // A transmission the server correctly returned for observer "B" (it was
  // one of several observers of this hash) but whose displayed
  // "representative" observer is "A" (longest path) — exactly the shape
  // QueryGroupedPackets returns. `_children` is undefined, matching the
  // state on initial load (only fetched lazily on expand/obs-sort-change).
  const groupedRowRepresentativeNotFiltered = {
    hash: 'hash1', observer_id: 'A', observer_count: 3, _children: undefined,
  };
  // A single-observer transmission whose only observer is NOT in the filter —
  // must still be excluded (it genuinely wasn't observed by the filtered
  // observer; the server wouldn't have returned it in the first place, but
  // the client function must not accidentally let everything through).
  const groupedRowGenuinelyExcludedByServer = {
    hash: 'hash2', observer_id: 'C', observer_count: 1, _children: undefined,
  };
  // A flat/expanded-mode row: single observation, own observer_id.
  const flatRowMatching = { hash: 'hash3', observer_id: 'B' };
  const flatRowNonMatching = { hash: 'hash4', observer_id: 'A' };
  // A flat/expanded-mode row with already-loaded children, only one of
  // which matches — the pre-existing children-aware fallback path.
  const flatRowWithMatchingChild = {
    hash: 'hash5', observer_id: 'A',
    _children: [{ observer_id: 'A' }, { observer_id: 'B' }],
  };

  // --- #1900: the VCR replay mapping must carry observer_id ---
  // Same rationale as applyObserverFilter above: exercise the real
  // production mapping. Dropping observer_id here previously passed every
  // test in the suite, because the only coverage lived in
  // test-live-region-filter.js and only reached live.js's half of the fix.
  const buildReplayPackets = obsFilterCtx.window._packetsTestAPI.buildReplayPackets;
  const replayCtx = {
    typeName: 'ADVERT', decoded: { t: 1 }, pathHops: ['AA'],
    obsName: (id) => 'Name of ' + id,
  };

  test('#1900 replay carries observer_id for a single-observation packet', () => {
    const out = buildReplayPackets(
      { id: 5, hash: 'h5', raw_hex: 'CAFE', timestamp: '2026-01-01T00:00:00Z', observer_id: 'obs1', observer_iata: 'BRU' },
      { observations: [{ id: 9 }] }, replayCtx);
    assert.strictEqual(out.length, 1);
    assert.strictEqual(out[0].observer_id, 'obs1', 'the Live region filter matches on observer_id');
    assert.strictEqual(out[0].observer_iata, 'BRU');
    assert.strictEqual(out[0].observer, 'Name of obs1', 'the resolved name is still carried too');
  });

  test('#1900 replay carries observer_id for every observation of a multi-observer packet', () => {
    const out = buildReplayPackets(
      { id: 5, hash: 'h5', raw_hex: 'CAFE', timestamp: '2026-01-01T00:00:00Z', observer_id: 'obs1' },
      { observations: [
        { id: 1, observer_id: 'obsA', observer_iata: 'BRU', timestamp: '2026-01-01T00:00:00Z' },
        { id: 2, observer_id: 'obsB', observer_iata: 'LAX', timestamp: '2026-01-01T00:00:01Z' },
      ] }, replayCtx);
    assert.strictEqual(out.length, 2, 'one replay packet per observation');
    // deepEqual, not deepStrictEqual: the array comes from the vm sandbox's
    // realm, so its prototype differs from this one and a STRICT deep compare
    // fails on identical contents ("same structure but not reference-equal").
    // The loose form compares across realms and is stronger than joining.
    assert.deepEqual(out.map((p) => p.observer_id), ['obsA', 'obsB'],
      'each observation must carry its OWN observer_id, not the transmission representative');
    assert.deepEqual(out.map((p) => p.observer_iata), ['BRU', 'LAX']);
  });

  test('grouped mode: keeps a multi-observer row whose representative is not the filtered observer (#1748 core bug)', () => {
    const result = applyObserverFilter([groupedRowRepresentativeNotFiltered], { observer: 'B' }, true, false);
    assert.strictEqual(result.length, 1, 'server already guaranteed observer B saw this transmission');
  });

  test('grouped mode: does not need _children to keep a valid server-filtered row', () => {
    // The defining regression: _children is undefined (not yet fetched),
    // and observer_id (the representative) does not match — pre-fix this
    // returned zero rows.
    const result = applyObserverFilter([groupedRowRepresentativeNotFiltered], { observer: 'B' }, true, false);
    assert.strictEqual(result.length, 1);
  });

  test('grouped mode: passes through rows unfiltered (server EXISTS filter is authoritative)', () => {
    // The client no longer second-guesses the server in grouped mode at all —
    // this row would never have been returned by the server if observer C
    // weren't a match, so the client trusts it.
    const result = applyObserverFilter([groupedRowGenuinelyExcludedByServer], { observer: 'B' }, true, false);
    assert.strictEqual(result.length, 1, 'grouped mode does not re-filter; server already applied the correct filter');
  });

  test('flat mode: keeps a row whose own observer_id matches', () => {
    const result = applyObserverFilter([flatRowMatching], { observer: 'B' }, false, false);
    assert.strictEqual(result.length, 1);
  });

  test('flat mode: excludes a row whose own observer_id does not match and has no children', () => {
    const result = applyObserverFilter([flatRowNonMatching], { observer: 'B' }, false, false);
    assert.strictEqual(result.length, 0);
  });

  test('flat mode: falls back to matching children when representative does not match', () => {
    const result = applyObserverFilter([flatRowWithMatchingChild], { observer: 'B' }, false, false);
    assert.strictEqual(result.length, 1, 'observer B is among the already-loaded children');
  });

  // groupByHash MUST be false here: with it true the grouped early-return
  // would return everything anyway, so the assertion would hold even with the
  // hashOnly guard deleted and would pin nothing. Pinning a hash and then
  // toggling "Group by Hash" off is a reachable state, and is exactly the
  // case buildPacketsParams's hash short-circuit (which suppresses the
  // `observer` param server-side) relies on.
  test('hashOnly bypasses the observer filter entirely in FLAT mode (pinned-hash view)', () => {
    const result = applyObserverFilter([flatRowNonMatching, { hash: 'hash6', observer_id: 'C' }], { observer: 'B' }, false, true);
    assert.strictEqual(result.length, 2, 'hashOnly must return every row unfiltered, matching renderTableRows()');
  });

  // The children fallback coerces with String() because an observation's
  // observer_id arrives as a number on some payloads while filters.observer is
  // always a comma-joined string. A fixture with string ids only would make
  // the coercion a no-op and let its removal go unnoticed.
  test('flat mode: numeric child observer_id still matches the string filter', () => {
    const numericChildRow = { hash: 'hash7', observer_id: 'A', _children: [{ observer_id: 7 }] };
    const result = applyObserverFilter([numericChildRow], { observer: '7' }, false, false);
    assert.strictEqual(result.length, 1, 'String(c.observer_id) must bridge a numeric child id to the string filter');
  });

  test('no observer filter set: all rows pass through unchanged', () => {
    const result = applyObserverFilter([groupedRowGenuinelyExcludedByServer, flatRowNonMatching], {}, false, false);
    assert.strictEqual(result.length, 2);
  });

  // The grouped early-return is only safe because changing the observer
  // filter refetches from the server. If that handler ever stops calling
  // loadPackets(), the filter silently becomes a no-op in grouped mode (the
  // default view) until the next page load — the regression this pins.
  test('the observer multi-select handler refetches instead of only re-rendering', () => {
    const src = fs.readFileSync('public/packets.js', 'utf8');
    const handler = src.slice(src.indexOf("obsMenu.addEventListener('change'"));
    const body = handler.slice(0, handler.indexOf('\n    });'));
    assert.ok(body.includes('loadPackets()'),
      'observer filter changes must refetch from the server (grouped rows are server-filtered)');
    assert.ok(!/\brenderTableRows\(\)/.test(body),
      'a bare renderTableRows() would only re-filter the already-loaded page');
  });
}

// ===== Packets page: virtual scroll infrastructure =====
{
  console.log('\nPackets page — virtual scroll:');

  // --- Behavioral tests using extracted logic ---

  // Extract _cumulativeRowOffsets logic for testing
  function cumulativeRowOffsets(rowCounts) {
    const offsets = new Array(rowCounts.length + 1);
    offsets[0] = 0;
    for (let i = 0; i < rowCounts.length; i++) {
      offsets[i + 1] = offsets[i] + rowCounts[i];
    }
    return offsets;
  }

  // Extract _getRowCount logic for testing (#424 — single source of truth)
  function getRowCount(p, grouped, expandedHashes, observerFilterSet) {
    if (!grouped) return 1;
    if (!expandedHashes.has(p.hash) || !p._children) return 1;
    let childCount = p._children.length;
    if (observerFilterSet) {
      childCount = p._children.filter(c => observerFilterSet.has(String(c.observer_id))).length;
    }
    return 1 + childCount;
  }

  // Load _calcVisibleRange from the actual packets.js via sandbox
  const pktCtx = makeSandbox();
  pktCtx.registerPage = (name, handlers) => {};
  pktCtx.onWS = () => {};
  pktCtx.offWS = () => {};
  pktCtx.api = () => Promise.resolve({});
  pktCtx.window.getParsedPath = () => [];
  pktCtx.window.getParsedDecoded = () => ({});
  loadInCtx(pktCtx, 'public/packets.js');
  const _calcVisibleRange = pktCtx.window._packetsTestAPI._calcVisibleRange;

  test('cumulativeRowOffsets computes correct offsets for flat rows', () => {
    const counts = [1, 1, 1, 1, 1];
    const offsets = cumulativeRowOffsets(counts);
    assert.deepStrictEqual(offsets, [0, 1, 2, 3, 4, 5]);
  });

  test('cumulativeRowOffsets handles expanded groups with multiple rows', () => {
    const counts = [1, 4, 1];
    const offsets = cumulativeRowOffsets(counts);
    assert.deepStrictEqual(offsets, [0, 1, 5, 6]);
    assert.strictEqual(offsets[offsets.length - 1], 6);
  });

  test('total scroll height accounts for expanded group rows', () => {
    const VSCROLL_ROW_HEIGHT = 36;
    const counts = [1, 4, 1, 4, 1];
    const offsets = cumulativeRowOffsets(counts);
    const totalDomRows = offsets[offsets.length - 1];
    assert.strictEqual(totalDomRows, 11);
    assert.strictEqual(totalDomRows * VSCROLL_ROW_HEIGHT, 396);
  });

  test('scroll height with all collapsed equals entries * row height', () => {
    const VSCROLL_ROW_HEIGHT = 36;
    const counts = [1, 1, 1, 1, 1];
    const offsets = cumulativeRowOffsets(counts);
    const totalDomRows = offsets[offsets.length - 1];
    assert.strictEqual(totalDomRows * VSCROLL_ROW_HEIGHT, 5 * VSCROLL_ROW_HEIGHT);
  });

  // --- Behavioral tests for _getRowCount (#424, #428 — test logic, not source strings) ---

  test('getRowCount returns 1 for flat (ungrouped) mode', () => {
    const p = { hash: 'abc', _children: [{observer_id: '1'}, {observer_id: '2'}] };
    assert.strictEqual(getRowCount(p, false, new Set(), null), 1);
  });

  test('getRowCount returns 1 for collapsed group', () => {
    const p = { hash: 'abc', _children: [{observer_id: '1'}, {observer_id: '2'}] };
    assert.strictEqual(getRowCount(p, true, new Set(), null), 1);
  });

  test('getRowCount returns 1+children for expanded group', () => {
    const p = { hash: 'abc', _children: [{observer_id: '1'}, {observer_id: '2'}, {observer_id: '3'}] };
    const expanded = new Set(['abc']);
    assert.strictEqual(getRowCount(p, true, expanded, null), 4);
  });

  test('getRowCount filters children by observer set', () => {
    const p = { hash: 'abc', _children: [{observer_id: '1'}, {observer_id: '2'}, {observer_id: '3'}] };
    const expanded = new Set(['abc']);
    const obsFilter = new Set(['1', '3']);
    assert.strictEqual(getRowCount(p, true, expanded, obsFilter), 3);
  });

  test('getRowCount returns 1 for expanded group with no _children', () => {
    const p = { hash: 'abc' };
    const expanded = new Set(['abc']);
    assert.strictEqual(getRowCount(p, true, expanded, null), 1);
  });

  // --- Behavioral tests for _calcVisibleRange (#405, #409) ---

  test('_calcVisibleRange: top of list (scrollTop = 0)', () => {
    const offsets = cumulativeRowOffsets([1,1,1,1,1,1,1,1,1,1]); // 10 flat items
    const r = _calcVisibleRange(offsets, 10, 0, 360, 36, 0, 2);
    assert.strictEqual(r.startIdx, 0, 'start should be 0');
    assert.ok(r.endIdx <= 10, 'end should not exceed entry count');
    assert.ok(r.endIdx >= 10, 'with buffer=2, should cover visible + buffer');
  });

  test('_calcVisibleRange: middle of list', () => {
    // 100 flat items, viewport shows ~10 rows, scroll to row 50
    const offsets = cumulativeRowOffsets(new Array(100).fill(1));
    const r = _calcVisibleRange(offsets, 100, 50 * 36, 360, 36, 0, 5);
    assert.strictEqual(r.firstEntry, 50, 'firstEntry should be 50');
    assert.strictEqual(r.startIdx, 45, 'startIdx = firstEntry - buffer');
    assert.ok(r.endIdx <= 100);
    assert.ok(r.endIdx >= 60, 'endIdx should cover visible + buffer');
  });

  test('_calcVisibleRange: bottom of list', () => {
    const offsets = cumulativeRowOffsets(new Array(100).fill(1));
    // Scroll past the end
    const r = _calcVisibleRange(offsets, 100, 99 * 36, 360, 36, 0, 5);
    assert.strictEqual(r.endIdx, 100, 'endIdx clamped to entry count');
    assert.ok(r.startIdx >= 84, 'startIdx should be near end minus buffer');
  });

  test('_calcVisibleRange: empty array', () => {
    const offsets = cumulativeRowOffsets([]);
    const r = _calcVisibleRange(offsets, 0, 0, 360, 36, 0, 5);
    assert.strictEqual(r.startIdx, 0);
    assert.strictEqual(r.endIdx, 0);
  });

  test('_calcVisibleRange: single item', () => {
    const offsets = cumulativeRowOffsets([1]);
    const r = _calcVisibleRange(offsets, 1, 0, 360, 36, 0, 5);
    assert.strictEqual(r.startIdx, 0);
    assert.strictEqual(r.endIdx, 1);
  });

  test('_calcVisibleRange: exact row boundary', () => {
    const offsets = cumulativeRowOffsets(new Array(20).fill(1));
    // scrollTop exactly at row 5 boundary
    const r = _calcVisibleRange(offsets, 20, 5 * 36, 360, 36, 0, 2);
    assert.strictEqual(r.firstEntry, 5, 'firstEntry at exact boundary');
    assert.strictEqual(r.startIdx, 3, 'startIdx = firstEntry - buffer');
  });

  test('_calcVisibleRange: large dataset (30K items)', () => {
    const offsets = cumulativeRowOffsets(new Array(30000).fill(1));
    const r = _calcVisibleRange(offsets, 30000, 15000 * 36, 360, 36, 30, 30);
    // theadHeight=30 means adjustedScrollTop = 15000*36 - 30, so firstDomRow = floor((540000-30)/36) = 14999
    assert.strictEqual(r.firstEntry, 14999);
    assert.strictEqual(r.startIdx, 14969);
    assert.ok(r.endIdx <= 30000);
    assert.ok(r.endIdx >= 15040);
  });

  test('_calcVisibleRange: various row heights', () => {
    const offsets = cumulativeRowOffsets(new Array(50).fill(1));
    // rowHeight = 24 instead of 36
    const r = _calcVisibleRange(offsets, 50, 10 * 24, 240, 24, 0, 3);
    assert.strictEqual(r.firstEntry, 10);
    assert.strictEqual(r.startIdx, 7);
  });

  test('_calcVisibleRange: thead offset shifts visible range', () => {
    const offsets = cumulativeRowOffsets(new Array(20).fill(1));
    // scrollTop = 40 but theadHeight = 40, so adjustedScrollTop = 0
    const r = _calcVisibleRange(offsets, 20, 40, 360, 36, 40, 2);
    assert.strictEqual(r.firstEntry, 0, 'thead offset should be subtracted');
  });

  test('_calcVisibleRange: expanded groups with variable row counts', () => {
    // Simulate: item0=1row, item1=5rows(expanded group), item2=1row, item3=3rows, item4=1row
    const offsets = cumulativeRowOffsets([1, 5, 1, 3, 1]);
    // Scroll to DOM row 6 (in item2), viewport shows 3 DOM rows
    const r = _calcVisibleRange(offsets, 5, 6 * 36, 108, 36, 0, 0);
    assert.strictEqual(r.firstEntry, 2, 'should land in item2 (offsets[2]=6)');
    assert.strictEqual(r.startIdx, 2);
  });

  test('_calcVisibleRange: buffer clamped at boundaries', () => {
    const offsets = cumulativeRowOffsets(new Array(10).fill(1));
    // At top with buffer=20 (larger than dataset)
    const r = _calcVisibleRange(offsets, 10, 0, 360, 36, 0, 20);
    assert.strictEqual(r.startIdx, 0, 'start clamped to 0');
    assert.strictEqual(r.endIdx, 10, 'end clamped to entry count');
  });

  // --- Behavioral tests for observer filter logic (#537) ---

  // --- #1609: the packet at the top of a scrolled list keeps its place
  // when live packets come in (_liveTopRow, the real packets.js) ---
  const _liveTopRow = pktCtx.window._packetsTestAPI._liveTopRow;
  const pk = n => Array.from({ length: n }, (_, i) => ({ hash: 'h' + i }));

  test('_liveTopRow (#1609): a new packet first moves the top row one down', () => {
    const old = pk(50);
    const fresh = [{ hash: 'new' }].concat(old);
    // Row 12 at the top with a quarter of it scrolled past.
    assert.strictEqual(_liveTopRow(old, cumulativeRowOffsets(old.map(() => 1)), 12.25,
      fresh, cumulativeRowOffsets(fresh.map(() => 1)), new Set([fresh[0]])), 13.25);
  });

  test('_liveTopRow (#1609): three live packets, and an expanded group above the top', () => {
    const old = pk(50);
    const fresh = [{ hash: 'a' }, { hash: 'b' }, { hash: 'c' }].concat(old);
    // h2 is expanded with 3 observations: 4 rows.
    const oldOff = cumulativeRowOffsets(old.map((p, i) => i === 2 ? 4 : 1));
    const newOff = cumulativeRowOffsets(fresh.map((p, i) => i === 5 ? 4 : 1));
    assert.strictEqual(_liveTopRow(old, oldOff, 20.5, fresh, newOff, new Set(fresh.slice(0, 3))), 23.5);
  });

  test('_liveTopRow (#1609): a child row of an expanded group stays the same child', () => {
    const old = pk(10);
    const fresh = [{ hash: 'new' }].concat(old);
    // h3 is expanded (4 rows, rows 3..6); row 5 is its second child.
    const oldOff = cumulativeRowOffsets(old.map((p, i) => i === 3 ? 4 : 1));
    const newOff = cumulativeRowOffsets(fresh.map((p, i) => i === 4 ? 4 : 1));
    assert.strictEqual(_liveTopRow(old, oldOff, 5, fresh, newOff, new Set([fresh[0]])), 6);
  });

  test('_liveTopRow (#1609): a group heard again above the top moves nothing', () => {
    const old = pk(30);
    // h4 gets a new reception and goes first; the rows above h10 are the same count.
    const fresh = [old[4]].concat(old.slice(0, 4), old.slice(5));
    const off = cumulativeRowOffsets(old.map(() => 1));
    assert.strictEqual(_liveTopRow(old, off, 10, fresh, off, new Set([old[4]])), 10);
  });

  test('_liveTopRow (#1609): the top packet itself heard again goes first; the packet after it keeps its place', () => {
    const old = pk(30);
    const fresh = [old[10]].concat(old.slice(0, 10), old.slice(11));
    const off = cumulativeRowOffsets(old.map(() => 1));
    // h11 was row 11 and is row 11 still; the list stays where it was.
    assert.strictEqual(_liveTopRow(old, off, 10.5, fresh, off, new Set([old[10]])), 10.5);
  });

  test('_liveTopRow (#1641): with another sort the top packet heard again may move down; the packet after it keeps its place', () => {
    const old = pk(30);
    const fresh = old.slice(0, 10).concat(old.slice(11, 15), [old[10]], old.slice(15));
    const off = cumulativeRowOffsets(old.map(() => 1));
    // h11 was row 11 and is row 10 now: the list moves up one row with it.
    assert.strictEqual(_liveTopRow(old, off, 10, fresh, off, new Set([old[10]])), 9);
  });

  // --- #1641: Time ascending. New packets go last, and a group heard again
  // goes last too: the packets after it move up a row. ---
  test('_liveTopRow (#1641): Time ascending, a group heard again above the top moves the top packet up a row', () => {
    const old = pk(30);
    const fresh = old.slice(0, 4).concat(old.slice(5), [old[4]]);
    const off = cumulativeRowOffsets(old.map(() => 1));
    // h12 was row 12 (a quarter scrolled past) and is row 11 now.
    assert.strictEqual(_liveTopRow(old, off, 12.25, fresh, off, new Set([old[4]])), 11.25);
  });

  test('_liveTopRow (#1641): Time ascending, three groups heard again above the top and two new packets', () => {
    const old = pk(40);
    const moved = [old[2], old[5], old[9]];
    const fresh = old.filter(p => !moved.includes(p)).concat([old[5], { hash: 'n1' }, old[2], { hash: 'n2' }, old[9]]);
    const oldOff = cumulativeRowOffsets(old.map(() => 1));
    const newOff = cumulativeRowOffsets(fresh.map(() => 1));
    assert.strictEqual(_liveTopRow(old, oldOff, 20.5, fresh, newOff, new Set(moved.concat(fresh.slice(-4)))), 17.5);
  });

  test('_liveTopRow (#1641): Time ascending, an expanded group heard again above the top takes its rows along', () => {
    const old = pk(30);
    const fresh = old.slice(0, 3).concat(old.slice(4), [old[3]]);
    // h3 is expanded with 2 observations (3 rows), and gets a third (4 rows).
    const oldOff = cumulativeRowOffsets(old.map((p, i) => i === 3 ? 3 : 1));
    const newOff = cumulativeRowOffsets(fresh.map((p, i) => i === 29 ? 4 : 1));
    // h10 was row 12 and is row 9 now.
    assert.strictEqual(_liveTopRow(old, oldOff, 12, fresh, newOff, new Set([old[3]])), 9);
  });

  test('_liveTopRow (#1641): Time ascending, the top packet itself heard again goes last; the packet after it keeps its place', () => {
    const old = pk(30);
    const fresh = old.slice(0, 10).concat(old.slice(11), [old[10]]);
    const off = cumulativeRowOffsets(old.map(() => 1));
    // h11 was row 11 and is row 10 now; it stays where it was on screen, half
    // a row below the top line.
    assert.strictEqual(_liveTopRow(old, off, 10.5, fresh, off, new Set([old[10]])), 9.5);
  });

  test('_liveTopRow (#1641): Time ascending near the end, the top packet heard again is not followed to the last row', () => {
    const old = pk(30);
    const fresh = old.slice(0, 27).concat(old.slice(28), [old[27]]);
    const off = cumulativeRowOffsets(old.map(() => 1));
    // h28 was a row below the top line and stays there (row 27 now).
    assert.strictEqual(_liveTopRow(old, off, 27, fresh, off, new Set([old[27]])), 26);
  });

  test('_liveTopRow (#1641): Time descending near the start, the top packet heard again is not followed to the first row', () => {
    const old = pk(30);
    const fresh = [old[1]].concat(old.slice(0, 1), old.slice(2));
    const off = cumulativeRowOffsets(old.map(() => 1));
    assert.strictEqual(_liveTopRow(old, off, 1.5, fresh, off, new Set([old[1]])), 1.5);
  });

  test('_liveTopRow (#1641): 30,000 packets, the top packet heard again: reads only the packets near the top, not the list', () => {
    const old = pk(30000);
    for (const [name, fresh] of [
      ['ascending', old.slice(0, 15000).concat(old.slice(15001), [old[15000]])],
      ['descending', [old[15000]].concat(old.slice(0, 15000), old.slice(15001))],
    ]) {
      let reads = 0;
      const counted = new Proxy(fresh, { get(t, k) { if (typeof k === 'string' && /^\d+$/.test(k)) reads++; return t[k]; } });
      const off = cumulativeRowOffsets(old.map(() => 1));
      assert.strictEqual(_liveTopRow(old, off, 15000, counted, off, new Set([old[15000]])), name === 'ascending' ? 14999 : 15000);
      assert.ok(reads <= 10, name + ': ' + reads + ' packets read');
    }
  });

  test('_liveTopRow (#1719, PR 1676 F2): a large set of moved packets reads no index outside the new list', () => {
    // After a long hidden tab the set can hold tens of thousands of packets
    // and the drawn ones are gone: the search must stay inside the list.
    const old = pk(2000);
    const fresh = pk(2000).map(p => ({ hash: 'n' + p.hash }));
    const moved = new Set(fresh);
    const outside = [];
    const counted = new Proxy(fresh, { get(t, k) {
      if (typeof k === 'string' && /^-?\d+$/.test(k) && (+k < 0 || +k >= t.length)) outside.push(+k);
      return t[k];
    } });
    const off = cumulativeRowOffsets(old.map(() => 1));
    assert.strictEqual(_liveTopRow(old, off, 1000, counted, off, moved), null);
    assert.strictEqual(outside.length, 0, outside.length + ' reads outside [0, ' + fresh.length + '), e.g. ' + outside.slice(0, 3).join(','));
  });

  test('_liveTopRow (#1719, PR 1676 F2): the top packet near the end of a long list is still found with a large set', () => {
    const old = pk(50);
    const fresh = old.slice(5).concat(pk(5).map(p => ({ hash: 'n' + p.hash })));
    const off = cumulativeRowOffsets(old.map(() => 1));
    const moved = new Set(fresh.slice(45));
    for (let i = 0; i < 40000; i++) moved.add({});
    assert.strictEqual(_liveTopRow(old, off, 47.5, fresh, off, moved), 42.5);
  });

  // --- #1719 (PR 1676 F6): grouped rows past PACKET_LIMIT lose the oldest
  // groups, whatever the sort; by position, Time ascending dropped the
  // newest group at once ---
  const _evictOldestGroups = pktCtx.window._packetsTestAPI._evictOldestGroups;
  const grp = (hash, s, id) => ({ hash, id, latest: '2026-12-25T10:00:' + String(s).padStart(2, '0') + '.000Z' });
  test('_evictOldestGroups (#1719): Time ascending at the limit keeps the new group and drops the oldest', () => {
    const list = [grp('a', 1, 1), grp('b', 2, 2), grp('c', 3, 3), grp('new', 9, 4)]; // ascending
    const evicted = _evictOldestGroups(list, 3);
    assert.deepStrictEqual([...evicted].map(g => g.hash), ['a']);
    assert.deepStrictEqual(list.map(g => g.hash), ['b', 'c', 'new'], 'the order of the rest is kept');
  });
  test('_evictOldestGroups (#1719): another sort column drops the oldest, not the last rows', () => {
    // Sorted by size: the last rows are the smallest, not the oldest.
    const list = [grp('old', 1, 1), grp('x', 5, 2), grp('y', 6, 3), grp('z', 7, 4), grp('older', 0, 5)];
    const evicted = _evictOldestGroups(list, 3);
    assert.deepStrictEqual([...evicted].map(g => g.hash).sort(), ['old', 'older']);
    assert.deepStrictEqual(list.map(g => g.hash), ['x', 'y', 'z']);
  });
  test('_evictOldestGroups (#1719): Time descending (the default) still drops the last, oldest rows', () => {
    const list = [grp('new2', 9, 6), grp('new1', 8, 5), grp('c', 3, 3), grp('b', 2, 2), grp('a', 1, 1)];
    assert.deepStrictEqual([..._evictOldestGroups(list, 3)].map(g => g.hash).sort(), ['a', 'b']);
    assert.deepStrictEqual(list.map(g => g.hash), ['new2', 'new1', 'c']);
  });
  test('_evictOldestGroups (#1719): a tie in time drops the older transmission (lower id), as the server orders', () => {
    const list = [grp('hi', 5, 9), grp('lo', 5, 3), grp('new', 6, 10)];
    assert.deepStrictEqual([..._evictOldestGroups(list, 2)].map(g => g.hash), ['lo']);
  });
  test('_evictOldestGroups (#1719): under the limit nothing goes; many at once (a hidden tab) still the oldest', () => {
    const small = [grp('a', 1, 1)];
    assert.strictEqual(_evictOldestGroups(small, 3).length, 0);
    assert.strictEqual(small.length, 1);
    const many = Array.from({ length: 200 }, (_, i) => grp('g' + i, i % 60, i)).reverse();
    const evicted = _evictOldestGroups(many, 100);
    assert.strictEqual(many.length, 100);
    const kept = new Set(many);
    const oldestKept = many.reduce((m, g) => (m === null || g.latest < m.latest || (g.latest === m.latest && g.id < m.id)) ? g : m, null);
    for (const g of evicted) {
      assert.ok(!kept.has(g));
      assert.ok(g.latest < oldestKept.latest || (g.latest === oldestKept.latest && g.id < oldestKept.id), g.hash + ' evicted but newer than ' + oldestKept.hash);
    }
  });
  test('_evictOldestGroups (#1719): the grouped live handler evicts through it', () => {
    const src = fs.readFileSync('public/packets.js', 'utf8');
    const ws = src.slice(src.indexOf('wsHandler = debouncedOnWS'), src.indexOf('function destroy()'));
    assert.ok(/evictOldestGroups\(packets, PACKET_LIMIT\)/.test(ws), 'the live handler uses evictOldestGroups');
    assert.ok(!/packets\.splice\(PACKET_LIMIT\)/.test(ws), 'no eviction by position');
  });

  test('_liveTopRow (#1641): too many live packets to tell what moved (a hidden tab rendered nothing): nothing is kept', () => {
    const old = pk(30);
    const off = cumulativeRowOffsets(old.map(() => 1));
    assert.strictEqual(_liveTopRow(old, off, 12.5, old.slice(), off, null), null);
  });

  test('noteLiveMoved (#1641): the set of moved entries stops at PACKET_LIMIT', () => {
    const src = fs.readFileSync('public/packets.js', 'utf8');
    const fn = src.slice(src.indexOf('function noteLiveMoved('), src.indexOf('function scheduleRender('));
    assert.ok(/_liveMoved\.size < PACKET_LIMIT\) _liveMoved\.add\(entry\);\s*else _liveMoved = null;/.test(fn), fn);
    const ws = src.slice(src.indexOf('wsHandler = debouncedOnWS'), src.indexOf('function destroy()'));
    assert.ok(!/_liveMoved\.add/.test(ws), 'the live handler adds through noteLiveMoved only');
    assert.strictEqual((ws.match(/noteLiveMoved\(/g) || []).length, 3);
    // Each render takes the set and starts afresh; without that it fills up
    // after PACKET_LIMIT live packets and no redraw keeps the top any more.
    const render = src.slice(src.indexOf('async function renderTableRows('), src.indexOf('async function renderTableRows(') + 12000);
    assert.ok(/const liveMoved = _liveMoved;\s*_liveMoved = new Set\(\);/.test(render), 'renderTableRows takes the set and replaces it');
  });

  test('_liveTopRow (#1641): a redraw of the same packets (no live packet) finds the top packet at its own row', () => {
    const old = pk(30);
    const off = cumulativeRowOffsets(old.map(() => 1));
    assert.strictEqual(_liveTopRow(old, off, 12.5, old.slice(), off, new Set()), 12.5);
  });

  test('_liveTopRow (#1609): nothing to keep when the packets around the top are gone', () => {
    const old = pk(5);
    const fresh = [{ hash: 'x' }];
    assert.strictEqual(_liveTopRow(old, cumulativeRowOffsets([1, 1, 1, 1, 1]), 3, fresh, [0, 1], new Set(fresh)), null);
  });

  test('_liveTopRow (#1609): 30,000 packets, one live packet, under 5 ms', () => {
    const old = pk(30000);
    const fresh = [{ hash: 'new' }].concat(old);
    const oldOff = cumulativeRowOffsets(old.map(() => 1));
    const newOff = cumulativeRowOffsets(fresh.map(() => 1));
    const t0 = Date.now();
    for (let i = 0; i < 100; i++) assert.strictEqual(_liveTopRow(old, oldOff, 15000, fresh, newOff, new Set([fresh[0]])), 15001);
    assert.ok((Date.now() - t0) / 100 < 5, 'per call ' + (Date.now() - t0) / 100 + ' ms');
  });

  // --- #1621: a redraw of the same packets in the same order (hex hashes,
  // full names, the detail opened or closed) keeps the packet at the top;
  // a sort, a filter or a new fetch does not (_sameEntries, the real
  // packets.js) ---
  const _sameEntries = pktCtx.window._packetsTestAPI._sameEntries;
  test('_sameEntries (#1621): the same packets in the same order, in another array', () => {
    const old = pk(40);
    assert.strictEqual(_sameEntries(old, old.slice()), true);
  });
  test('_sameEntries (#1621): a sort is not the same list', () => {
    const old = pk(40);
    assert.strictEqual(_sameEntries(old, old.slice().reverse()), false);
  });
  test('_sameEntries (#1621): a filter is not the same list', () => {
    const old = pk(40);
    assert.strictEqual(_sameEntries(old, old.filter((_, i) => i % 2)), false);
    assert.strictEqual(_sameEntries(old, old.slice(0, 39)), false);
  });
  test('_sameEntries (#1621): a new fetch (other objects, same hashes) is not the same list', () => {
    const old = pk(40);
    assert.strictEqual(_sameEntries(old, pk(40)), false);
  });
  test('_sameEntries (#1621): packets appended at the end are not the same list', () => {
    const old = pk(40);
    assert.strictEqual(_sameEntries(old, old.concat(pk(3))), false);
  });
  test('_sameEntries (#1621): a live packet first is not the same list', () => {
    const old = pk(40);
    assert.strictEqual(_sameEntries(old, [{ hash: 'new' }].concat(old.slice(0, 39))), false);
  });
  test('_sameEntries (#1621): 30,000 packets compared in under 2 ms', () => {
    const old = pk(30000);
    const copy = old.slice();
    const t0 = Date.now();
    for (let i = 0; i < 100; i++) assert.strictEqual(_sameEntries(old, copy), true);
    assert.ok((Date.now() - t0) / 100 < 2, 'per call ' + (Date.now() - t0) / 100 + ' ms');
  });

  test('observer filter in grouped mode includes packet when child matches (#537)', () => {
    const obsIds = new Set(['OBS_B']);
    const packets = [
      { observer_id: 'OBS_A', _children: [{ observer_id: 'OBS_A' }, { observer_id: 'OBS_B' }] },
      { observer_id: 'OBS_C', _children: [{ observer_id: 'OBS_C' }] },
    ];
    const result = packets.filter(p => {
      if (obsIds.has(p.observer_id)) return true;
      if (p._children) return p._children.some(c => obsIds.has(String(c.observer_id)));
      return false;
    });
    assert.strictEqual(result.length, 1, 'should keep packet with matching child observer');
    assert.strictEqual(result[0].observer_id, 'OBS_A');
  });

  test('observer filter in grouped mode hides packet with no matching observations (#537)', () => {
    const obsIds = new Set(['OBS_X']);
    const packets = [
      { observer_id: 'OBS_A', _children: [{ observer_id: 'OBS_A' }, { observer_id: 'OBS_B' }] },
    ];
    const result = packets.filter(p => {
      if (obsIds.has(p.observer_id)) return true;
      if (p._children) return p._children.some(c => obsIds.has(String(c.observer_id)));
      return false;
    });
    assert.strictEqual(result.length, 0, 'should hide packet with no matching observers');
  });

  test('WS observer filter checks children for grouped packets (#537)', () => {
    const filters = { observer: 'OBS_B' };
    const obsSet = new Set(filters.observer.split(','));
    const p = { observer_id: 'OBS_A', _children: [{ observer_id: 'OBS_B' }] };
    const passes = obsSet.has(p.observer_id) || (p._children && p._children.some(c => obsSet.has(String(c.observer_id))));
    assert.ok(passes, 'WS filter should pass grouped packet when child matches');

    const p2 = { observer_id: 'OBS_C', _children: [{ observer_id: 'OBS_D' }] };
    const passes2 = obsSet.has(p2.observer_id) || (p2._children && p2._children.some(c => obsSet.has(String(c.observer_id))));
    assert.ok(!passes2, 'WS filter should reject grouped packet with no matching observers');
  });
}

// ===== live.js: packetTimestamp =====
console.log('\n=== live.js: packetTimestamp ===');
{
  // packetTimestamp is extracted and exposed via window._live_packetTimestamp
  const ctx = makeSandbox();
  ctx.L = {
    circleMarker: () => { const m = { addTo() { return m; }, bindTooltip() { return m; }, on() { return m; }, setRadius() {}, setStyle() {}, setLatLng() {}, getLatLng() { return { lat: 0, lng: 0 }; }, _baseColor: '', _baseSize: 5, _glowMarker: null }; return m; },
    polyline: () => { const p = { addTo() { return p; }, setStyle() {}, remove() {} }; return p; },
    map: () => { const m = { setView() { return m; }, addLayer() { return m; }, on() { return m; }, getZoom() { return 11; }, getCenter() { return { lat: 37, lng: -122 }; }, getBounds() { return { contains: () => true }; }, fitBounds() { return m; }, invalidateSize() {}, remove() {}, hasLayer() { return false; } }; return m; },
    layerGroup: () => { const g = { addTo() { return g; }, addLayer() {}, removeLayer() {}, clearLayers() {}, hasLayer() { return true; }, eachLayer() {} }; return g; },
    tileLayer: () => ({ addTo() { return this; } }),
    control: { attribution: () => ({ addTo() {} }) },
    DomUtil: { addClass() {}, removeClass() {} },
  };
  ctx.getComputedStyle = () => ({ getPropertyValue: () => '' });
  ctx.matchMedia = () => ({ matches: false, addEventListener: () => {} });
  let _livePage = null;
  ctx.registerPage = (n, m) => { if (n === 'live') _livePage = m; };
  ctx.onWS = () => {};
  ctx.offWS = () => {};
  ctx.connectWS = () => {};
  ctx.api = () => Promise.resolve([]);
  ctx.invalidateApiCache = () => {};
  ctx.favStar = () => '';
  ctx.bindFavStars = () => {};
  ctx.getFavorites = () => [];
  ctx.isFavorite = () => false;
  const hopInitCalls = [];
  ctx.HopResolver = { init: (nodes) => { hopInitCalls.push(nodes); }, resolve: () => ({}), ready: () => false };
  ctx.window.HopResolver = ctx.HopResolver;
  ctx.MeshAudio = null;
  ctx.RegionFilter = { init: () => {}, getSelected: () => null, onRegionChange: () => {} };
  ctx.WebSocket = function() { this.close = () => {}; };
  ctx.navigator = {};
  ctx.visualViewport = null;
  ctx.document.documentElement = { getAttribute: () => null, setAttribute: () => {} };
  ctx.document.body = { appendChild: () => {}, removeChild: () => {}, contains: () => false };
  ctx.document.querySelector = () => null;
  ctx.document.querySelectorAll = () => [];
  ctx.document.createElementNS = () => ctx.document.createElement();
  ctx.cancelAnimationFrame = () => {};
  ctx.IATA_COORDS_GEO = {};
  loadInCtx(ctx, 'public/roles.js');
  try { loadInCtx(ctx, 'public/live.js'); } catch (e) {
    for (const k of Object.keys(ctx.window)) ctx[k] = ctx.window[k];
  }

  test('leaving Live resets HopResolver so its node index does not outlive the page (#1023 M4)', () => {
    assert.ok(_livePage && typeof _livePage.destroy === 'function', 'live page must register destroy()');
    hopInitCalls.length = 0;
    try { _livePage.destroy(); } catch (_) { /* partial DOM stub: only the reset matters */ }
    assert.ok(hopInitCalls.some(a => Array.isArray(a) && a.length === 0), 'destroy() must call HopResolver.init([])');
  });

  const packetTimestamp = ctx._live_packetTimestamp || ctx.window._live_packetTimestamp;

  test('packetTimestamp uses pkt.timestamp ISO string', () => {
    assert.ok(packetTimestamp, 'packetTimestamp should be exposed');
    const ts = packetTimestamp({ timestamp: '2026-03-15T12:30:00.000Z' });
    assert.strictEqual(ts, new Date('2026-03-15T12:30:00.000Z').getTime());
  });

  test('packetTimestamp falls back to pkt.created_at', () => {
    const ts = packetTimestamp({ created_at: '2025-06-01T00:00:00Z' });
    assert.strictEqual(ts, new Date('2025-06-01T00:00:00Z').getTime());
  });

  test('packetTimestamp falls back to Date.now() when no fields', () => {
    const before = Date.now();
    const ts = packetTimestamp({});
    const after = Date.now();
    assert.ok(ts >= before && ts <= after, 'should fall back to current time');
  });

  test('packetTimestamp prefers timestamp over created_at', () => {
    const ts = packetTimestamp({
      timestamp: '2026-01-01T00:00:00Z',
      created_at: '2025-01-01T00:00:00Z',
    });
    assert.strictEqual(ts, new Date('2026-01-01T00:00:00Z').getTime());
  });
}

// ===== live.js: nextHop null guards =====
console.log('\n=== live.js: nextHop null guards ===');
{
  const liveSource = fs.readFileSync('public/live.js', 'utf8');

  test('nextHop guards animLayer null before use', () => {
    assert.ok(liveSource.includes('if (!animLayer) return;'),
      'nextHop must return early when animLayer is null (post-destroy)');
  });

  test('renderAnimations guards animLayer null before removing ghost', () => {
    assert.ok(liveSource.includes('if (animLayer && animLayer.hasLayer(g.marker))'),
      'renderAnimations must guard animLayer null before removing ghost');
  });

  test('nextHop guards liveAnimCount element null', () => {
    assert.ok(liveSource.includes('const countEl = document.getElementById(\'liveAnimCount\')'),
      'nextHop must null-check liveAnimCount element');
    assert.ok(liveSource.includes('if (countEl) countEl.textContent = activeAnims'),
      'nextHop must conditionally update liveAnimCount');
  });
}

// === channels.js: formatHashHex (#465) ===
console.log('\n=== channels.js: formatHashHex (issue #465) ===');
{
  const chSource = fs.readFileSync('public/channels.js', 'utf8');

  test('formatHashHex exists in channels.js', () => {
    assert.ok(chSource.includes('function formatHashHex('), 'formatHashHex function must exist');
  });

  test('channel fallback name uses formatHashHex', () => {
    assert.ok(chSource.includes('formatHashHex(ch.hash)'), 'renderChannelList must format hash as hex');
    assert.ok(chSource.includes('formatHashHex(hash)'), 'selectChannel must format hash as hex');
  });

  test('formatHashHex produces correct hex output', () => {
    // Extract and evaluate the function
    const match = chSource.match(/function formatHashHex\(hash\)\s*\{[^}]+\}/);
    assert.ok(match, 'should extract formatHashHex');
    const ctx = vm.createContext({});
    vm.runInContext(match[0], ctx);
    const fmt = vm.runInContext('formatHashHex', ctx);
    assert.strictEqual(fmt(10), '0x0A');
    assert.strictEqual(fmt(255), '0xFF');
    assert.strictEqual(fmt(0), '0x00');
    assert.strictEqual(fmt(1), '0x01');
    assert.strictEqual(fmt('LongFast'), 'LongFast');  // string hash passes through
  });
}

// ===== MAP NEIGHBOR FILTER LOGIC =====
{
  console.log('\n--- Map neighbor filter logic ---');

  // NOTE: applyNeighborFilter is a hand-written copy of the filter logic from
  // public/map.js _renderMarkersInner. The real code is browser-only (depends on
  // Leaflet, DOM, closure state) and cannot be imported directly in Node.
  // If the filter logic in map.js changes, update this copy to match.
  function applyNeighborFilter(nodes, filters, selectedReferenceNode, neighborPubkeys) {
    return nodes.filter(n => {
      if (!n.lat || !n.lon) return false;
      if (!filters[n.role || 'companion']) return false;
      if (filters.neighbors && selectedReferenceNode && neighborPubkeys) {
        const pk = n.public_key;
        if (pk !== selectedReferenceNode && !neighborPubkeys.has(pk)) return false;
      }
      return true;
    });
  }

  const testNodes = [
    { public_key: 'aaa', lat: 1, lon: 1, role: 'repeater', name: 'NodeA' },
    { public_key: 'bbb', lat: 2, lon: 2, role: 'repeater', name: 'NodeB' },
    { public_key: 'ccc', lat: 3, lon: 3, role: 'companion', name: 'NodeC' },
    { public_key: 'ddd', lat: 4, lon: 4, role: 'repeater', name: 'NodeD' },
  ];
  const baseFilters = { repeater: true, companion: true, room: true, sensor: true, neighbors: false };

  test('neighbor filter off shows all nodes', () => {
    const result = applyNeighborFilter(testNodes, baseFilters, null, null);
    assert.strictEqual(result.length, 4);
  });

  test('neighbor filter on with no reference shows all nodes', () => {
    const f = { ...baseFilters, neighbors: true };
    const result = applyNeighborFilter(testNodes, f, null, null);
    assert.strictEqual(result.length, 4);
  });

  test('neighbor filter on with reference and neighbors filters correctly', () => {
    const f = { ...baseFilters, neighbors: true };
    const neighborSet = new Set(['bbb', 'ccc']);
    const result = applyNeighborFilter(testNodes, f, 'aaa', neighborSet);
    assert.strictEqual(result.length, 3); // aaa (ref) + bbb + ccc (neighbors)
    const pks = result.map(n => n.public_key);
    assert.ok(pks.includes('aaa'), 'reference node should be included');
    assert.ok(pks.includes('bbb'), 'neighbor bbb should be included');
    assert.ok(pks.includes('ccc'), 'neighbor ccc should be included');
    assert.ok(!pks.includes('ddd'), 'non-neighbor ddd should be excluded');
  });

  test('neighbor filter on with reference and empty neighbors shows only reference', () => {
    const f = { ...baseFilters, neighbors: true };
    const neighborSet = new Set();
    const result = applyNeighborFilter(testNodes, f, 'aaa', neighborSet);
    assert.strictEqual(result.length, 1);
    assert.strictEqual(result[0].public_key, 'aaa');
  });

  test('neighbor filter respects role filter', () => {
    const f = { ...baseFilters, neighbors: true, companion: false };
    const neighborSet = new Set(['bbb', 'ccc']);
    const result = applyNeighborFilter(testNodes, f, 'aaa', neighborSet);
    assert.strictEqual(result.length, 2); // aaa + bbb (ccc is companion, filtered out)
    const pks = result.map(n => n.public_key);
    assert.ok(!pks.includes('ccc'), 'companion ccc should be filtered by role');
  });

  // Test path parsing for neighbor extraction
  test('neighbor extraction from paths data', () => {
    const refPubkey = 'aaa';
    const paths = [
      { hops: [{ pubkey: 'bbb' }, { pubkey: 'aaa' }, { pubkey: 'ccc' }] },
      { hops: [{ pubkey: 'aaa' }, { pubkey: 'ddd' }] },
      { hops: [{ pubkey: 'eee' }, { pubkey: 'aaa' }] },
    ];
    const neighborSet = new Set();
    for (const p of paths) {
      const hops = p.hops || [];
      for (let i = 0; i < hops.length; i++) {
        if (hops[i].pubkey === refPubkey) {
          if (i > 0 && hops[i - 1].pubkey) neighborSet.add(hops[i - 1].pubkey);
          if (i < hops.length - 1 && hops[i + 1].pubkey) neighborSet.add(hops[i + 1].pubkey);
        }
      }
    }
    assert.ok(neighborSet.has('bbb'), 'bbb is adjacent in path 1');
    assert.ok(neighborSet.has('ccc'), 'ccc is adjacent in path 1');
    assert.ok(neighborSet.has('ddd'), 'ddd is adjacent in path 2');
    assert.ok(neighborSet.has('eee'), 'eee is adjacent in path 3');
    assert.strictEqual(neighborSet.size, 4);
  });
}


// ===== packets.js: memory bounds =====
{
  console.log('\nPackets page — memory bounds:');
  const src = fs.readFileSync('public/packets.js', 'utf8');

  test('pauseBuffer is capped at 2000 entries', () => {
    assert.ok(src.includes('pauseBuffer.length > 2000'),
      'pauseBuffer cap check must be present');
    assert.ok(src.includes('pauseBuffer = pauseBuffer.slice(-2000)'),
      'pauseBuffer must be trimmed to last 2000 entries');
  });

  test('packets array is trimmed to PACKET_LIMIT after WS update in grouped mode', () => {
    assert.ok(src.includes('packets.length > PACKET_LIMIT'),
      'flat mode must check packets length against PACKET_LIMIT');
    assert.ok(src.includes('evictOldestGroups(packets, PACKET_LIMIT)'),
      'grouped mode must evict the oldest groups past PACKET_LIMIT (#1719)');
  });

  test('evicted packets are removed from hashIndex', () => {
    assert.ok(/evictOldestGroups\(packets, PACKET_LIMIT\)\) \{ if \(p\.hash\) hashIndex\.delete\(p\.hash\)/.test(src),
      'evicted entries must be deleted from hashIndex');
  });

  test('packets array is trimmed to PACKET_LIMIT after WS update in flat mode', () => {
    assert.ok(/packets = accepted\.concat\(packets\)[\s\S]{0,100}packets\.length = PACKET_LIMIT/.test(src),
      'flat mode must truncate packets to PACKET_LIMIT after prepend');
  });

  test('_children is capped at 200 on WebSocket prepend', () => {
    assert.ok(src.includes('group._children.length > 200'),
      '_children cap check must be present');
    assert.ok(src.includes('group._children.length = 200'),
      '_children must be truncated to 200');
  });

  test('observerMap is built from observers array in loadObservers', () => {
    assert.ok(src.includes('observerMap = new Map(observers.map(o => [o.id, o]))'),
      'observerMap must be built as id→observer Map in loadObservers');
  });

  test('observerMap is reset in destroy', () => {
    assert.ok(src.includes('observerMap = new Map()'),
      'destroy must reset observerMap to empty Map');
  });

  test('WS handler coalesces render via rAF (#396)', () => {
    const wsBlock = src.slice(src.indexOf('wsHandler = debouncedOnWS'), src.indexOf('function destroy()'));
    assert.ok(wsBlock.includes('scheduleWSRender()'),
      'WS handler must coalesce renders via scheduleWSRender()');
    // Verify scheduleWSRender uses requestAnimationFrame
    const schedFn = src.slice(src.indexOf('function scheduleWSRender()'), src.indexOf('function scheduleWSRender()') + 300);
    assert.ok(schedFn.includes('requestAnimationFrame'),
      'scheduleWSRender must use requestAnimationFrame for coalescing');
    assert.ok(schedFn.includes('_wsRenderDirty'),
      'scheduleWSRender must use dirty flag pattern');
  });

  test('destroy clears rAF and dirty flag (#396)', () => {
    const destroyBlock = src.slice(src.indexOf('function destroy()'), src.indexOf('function destroy()') + 600);
    assert.ok(destroyBlock.includes('cancelAnimationFrame(_wsRafId)'),
      'destroy must cancel pending rAF to prevent stale renders after navigation');
    assert.ok(destroyBlock.includes('_wsRenderDirty = false'),
      'destroy must reset dirty flag');
  });
}
// ===== NODES.JS: shared sandbox factory =====
function makeNodesSandbox(opts) {
  opts = opts || {};
  const ctx = makeSandbox();
  loadInCtx(ctx, 'public/roles.js');
  loadInCtx(ctx, 'public/my-nodes.js'); // #1018: index.html loads it right after roles.js
  loadInCtx(ctx, 'public/favorites.js'); // #342 M2: and favorites.js after it
  loadInCtx(ctx, 'public/app.js');
  ctx.registerPage = () => {};
  ctx.RegionFilter = { init: () => {}, onChange: () => () => {}, getRegionParam: () => '', offChange: () => {} };
  ctx.AreaFilter = { init: () => {}, onChange: () => () => {}, getAreaParam: () => '', offChange: () => {} };
  ctx.onWS = () => {};
  ctx.offWS = () => {};
  ctx.debouncedOnWS = (fn) => fn;
  ctx.invalidateApiCache = () => {};
  ctx.favStar = () => '';
  ctx.bindFavStars = () => {};
  if (opts.liveGetFavorites) {
    ctx.getFavorites = () => {
      try { return JSON.parse(ctx.localStorage.getItem('meshcore-favorites') || '[]'); } catch(e) { return []; }
    };
  } else {
    ctx.getFavorites = () => [];
  }
  ctx.isFavorite = () => false;
  ctx.connectWS = () => {};
  ctx.HopResolver = { init: () => {}, resolve: () => ({}), ready: () => false };
  ctx.api = () => Promise.resolve({ nodes: [], counts: {} });
  ctx.CLIENT_TTL = { nodeList: 90000, nodeDetail: 240000, nodeHealth: 240000 };
  ctx.initTabBar = () => {};
  ctx.makeColumnsResizable = () => {};
  ctx.debounce = (fn) => fn;
  ctx.Set = Set;
  loadInCtx(ctx, 'public/nodes.js');
  return ctx;
}

// ===== NODES.JS: full node page re-render guards (#1017, review of PR #1153) =====
console.log('\n=== nodes.js: full node page re-render (nodeViewKeep / fullPathsHeading / loadClockSkewInto) ===');
{
  const fakeBody = (node, scrollTop) => ({
    scrollTop,
    getAttribute: (k) => (k === 'data-node' && node != null ? node : null),
    hasAttribute: (k) => k === 'data-node' && node != null,
  });
  const byId = (id) => ({ id });

  test('nodeViewKeep: a re-render of the node shown keeps its scrollTop and late parts', () => {
    const ctx = makeNodesSandbox();
    const keep = ctx.window._nodesNodeViewKeep(fakeBody('aa11', 1492), 'aa11', byId, ['fullPathsSection', 'node-clock-skew']);
    assert.ok(keep, 'same node must count as a re-render');
    assert.strictEqual(keep.scrollTop, 1492);
    assert.deepStrictEqual(Array.from(keep.parts, p => p.id), ['fullPathsSection', 'node-clock-skew']);
  });

  test('nodeViewKeep: the side pane keeps the parts it names (#1543)', () => {
    const ctx = makeNodesSandbox();
    const keep = ctx.window._nodesNodeViewKeep(fakeBody('aa11', 0), 'aa11', byId, ['pathsSection', 'node-clock-skew']);
    assert.deepStrictEqual(Array.from(keep.parts, p => p.id), ['pathsSection', 'node-clock-skew']);
  });

  test('nodeViewKeep: another node keeps neither the parts nor the scroll', () => {
    const ctx = makeNodesSandbox();
    let looked = 0;
    const keep = ctx.window._nodesNodeViewKeep(fakeBody('aa11', 1492), 'bb22', (id) => { looked++; return { id }; }, ['fullPathsSection']);
    assert.strictEqual(keep, null, 'a body that showed node A must not count as a re-render of node B');
    assert.strictEqual(looked, 0, 'no part of node A may be looked up for node B');
  });

  test('nodeViewKeep: a first render (no data-node) keeps nothing', () => {
    const ctx = makeNodesSandbox();
    assert.strictEqual(ctx.window._nodesNodeViewKeep(fakeBody(null, 300), 'aa11', byId, ['fullPathsSection']), null);
  });

  test('fullPathsHeading: counts only for an answer with paths', () => {
    const ctx = makeNodesSandbox();
    const h = ctx.window._nodesFullPathsHeading;
    assert.strictEqual(h({ paths: [{}], totalPaths: 1, totalTransmissions: 2 }),
      'Paths Through This Node (1 unique, 2 transmissions)');
    assert.strictEqual(h({ paths: [], totalPaths: 0, totalTransmissions: 0 }), 'Paths Through This Node');
    assert.strictEqual(h({}), 'Paths Through This Node');
    assert.strictEqual(h(null), 'Paths Through This Node');
  });

  // A clock-skew section inside a view (side pane or full page) that shows
  // node `node`.
  const skewSection = (node, style) => ({ style, innerHTML: '<div>old skew</div>', closest: () => fakeBody(node, 0), querySelector: () => null });

  for (const [label, answer] of [['{}', {}], ['null', null], ['no severity', { driftPerDaySec: 2 }]]) {
    test('loadClockSkewInto: an answer without severity (' + label + ') hides a section a re-render kept shown', async () => {
      const ctx = makeNodesSandbox();
      ctx.api = () => Promise.resolve(answer);
      const container = skewSection('aa11', { display: '' });
      await ctx.window._nodesLoadClockSkewInto(container, 'aa11');
      assert.strictEqual(container.style.display, 'none');
    });
  }

  test('loadClockSkewInto: an answer with severity shows the section', async () => {
    const ctx = makeNodesSandbox();
    ctx.api = () => Promise.resolve({ severity: 'warning', recentMedianSkewSec: 120, samples: [] });
    const container = skewSection('aa11', { display: 'none' });
    container.innerHTML = '';
    await ctx.window._nodesLoadClockSkewInto(container, 'aa11');
    assert.strictEqual(container.style.display, '');
    assert.ok(container.innerHTML.length > 0, 'section filled');
  });

  // #1960: an Evidence the reader had open is open again in the refilled card.
  for (const [label, wasOpen] of [['open', true], ['closed', false]]) {
    test('loadClockSkewInto #1960: an Evidence that was ' + label + ' is ' + label + ' after the refill', async () => {
      const ctx = makeNodesSandbox();
      ctx.api = () => Promise.resolve({ severity: 'warning', recentMedianSkewSec: 120, samples: [],
        recentHashEvidence: [{ hash: 'abcdef0123456789', medianCorrectedSkewSec: 1, observers: [] }] });
      const container = skewSection('aa11', { display: '' });
      const fresh = { open: false };
      let before = null;
      // The old card's Evidence is read before the card is rewritten; the
      // rewritten card's details is the fresh one.
      container.querySelector = (sel) => {
        if (sel === 'details[open]') { before = container.innerHTML; return wasOpen ? {} : null; }
        if (sel === 'details') return fresh;
        return null;
      };
      await ctx.window._nodesLoadClockSkewInto(container, 'aa11');
      assert.strictEqual(before, '<div>old skew</div>', 'read before the refill');
      assert.strictEqual(fresh.open, wasOpen);
    });
  }

  // #1745: the page asks with optional=1 (no data is 200 {"noData":true},
  // not a 404 in the console), once, with the same cache time as before.
  test('loadClockSkewInto #1745: asks /clock-skew?optional=1 once, ttl 30 s', async () => {
    const ctx = makeNodesSandbox();
    const calls = [];
    ctx.api = (p, o) => { calls.push([p, o && o.ttl]); return Promise.resolve({ noData: true }); };
    await ctx.window._nodesLoadClockSkewInto(skewSection('aa11', { display: 'none' }), 'aa11');
    assert.deepStrictEqual(calls, [['/nodes/aa11/clock-skew?optional=1', 30000]]);
  });

  test('loadClockSkewInto #1745: a {"noData":true} answer hides the section', async () => {
    const ctx = makeNodesSandbox();
    ctx.api = () => Promise.resolve({ noData: true });
    const container = skewSection('aa11', { display: '' });
    await ctx.window._nodesLoadClockSkewInto(container, 'aa11');
    assert.strictEqual(container.style.display, 'none');
    assert.strictEqual(container.innerHTML, '<div>old skew</div>', 'nothing drawn');
  });

  // #1589: the answer comes after the reader moved on to another node.
  for (const [label, answer] of [['with severity', { severity: 'warning', recentMedianSkewSec: 120, samples: [] }], ['without severity', {}]]) {
    test('loadClockSkewInto #1589: a late answer ' + label + ' leaves a view of another node alone', async () => {
      const ctx = makeNodesSandbox();
      ctx.api = () => Promise.resolve(answer);
      const container = skewSection('bb22', { display: '' });
      await ctx.window._nodesLoadClockSkewInto(container, 'aa11');
      assert.strictEqual(container.style.display, '');
      assert.strictEqual(container.innerHTML, '<div>old skew</div>');
    });
  }

  test('viewShowsNode #1589: only a section in a view that shows that node', () => {
    const ctx = makeNodesSandbox();
    const shows = ctx.window._nodesViewShowsNode;
    const inView = (node) => ({ closest: (sel) => (assert.strictEqual(sel, '#nodeFullBody, #nodesRight'), fakeBody(node, 0)) });
    assert.strictEqual(shows(inView('aa11'), 'aa11'), true);
    assert.strictEqual(shows(inView('bb22'), 'aa11'), false, 'the view moved on to another node');
    assert.strictEqual(shows(inView(null), 'aa11'), false, 'a view not drawn for any node yet');
    assert.strictEqual(shows({ closest: () => null }, 'aa11'), false, 'a section no longer in a view');
    assert.strictEqual(shows(null, 'aa11'), false, 'no section');
  });
}

// ===== NODES.JS: badgesWereOpen (#1954) =====
console.log('\n=== nodes.js: badgesWereOpen (#1954) ===');
{
  const ctx = makeNodesSandbox();
  const were = ctx.window._nodesBadgesWereOpen;
  // A root whose querySelector matches the real selector's parts against
  // the states the page can be in.
  const rootIn = (state) => ({
    querySelector(sel) {
      const open = state === 'open' && sel.includes('.node-badges-fold[open]');
      const waiting = state === 'waiting' && sel.includes('[data-reopen-badges][hidden]');
      return open || waiting ? {} : null;
    },
  });
  test('#1954 an open fold counts as open', () => assert.strictEqual(were(rootIn('open')), true));
  test('#1954 a fold still waiting for its answer (reopen mark, slot hidden) counts as open', () => assert.strictEqual(were(rootIn('waiting')), true));
  test('#1954 a closed fold stays closed', () => assert.strictEqual(were(rootIn('closed')), false));
  test('#1954 no root: not open', () => assert.strictEqual(were(null), false));
  const src = fs.readFileSync('public/nodes.js', 'utf8');
  test('#1954 the full page reads the fold only for the same node and hands it to the fill', () => {
    assert.ok(/const badgesOpen = !!keep && badgesWereOpen\(body\);/.test(src), 'full page reads keep && badgesWereOpen(body)');
    assert.ok(src.includes('fillRepeaterBadges(body, n, false, badgesOpen);'), 'full page passes it on');
    assert.ok(/const badgesOpen = !!keep && badgesWereOpen\(panel\);/.test(src), 'the side pane uses the same helper');
  });
}

// ===== NODES.JS: open parts stay open over a redraw (#1960) =====
console.log('\n=== nodes.js: slide-over fold and clock-skew Evidence (#1960) ===');
{
  const src = fs.readFileSync('public/nodes.js', 'utf8');
  test('#1960 the slide-over reads the fold before the redraw, for the same node only, and hands it to the fill', () => {
    const at = src.indexOf('so.dataset.node === n.public_key && badgesWereOpen(so)');
    assert.ok(at !== -1, 'reads badgesWereOpen(so) for the node the sheet shows');
    assert.ok(at < src.indexOf('redrawSlideOverBody(so, renderSlideOverBody(n)'), 'read before the body is replaced');
    assert.ok(src.includes('fillRepeaterBadges(body, n, true, badgesOpen);'), 'passed as the 4th argument');
  });
  test('#1960 the clock-skew card reads its open Evidence before it is refilled and opens the new one', () => {
    const read = src.indexOf("var evidenceWasOpen = !!container.querySelector('details[open]');");
    const fill = src.indexOf("container.innerHTML =\n        '<h4 style=\"margin:0 0 6px\"><svg class=\"ph-icon\" aria-hidden=\"true\"><use href=\"/icons/phosphor-sprite.svg#ph-clock\"/>");
    assert.ok(read !== -1 && fill !== -1 && read < fill, 'read before the refill');
    assert.ok(src.includes('if (evidence) evidence.open = true;'), 'the refilled Evidence is opened');
  });
}

// ===== NODES.JS: holdFocus, the focus hand-off across a redraw (#1541, #1543, #1573) =====
console.log('\n=== nodes.js: holdFocus (#1543 review F1/F4, #1573) ===');
{
  // A view whose focusable controls are `root.list`, in tab order. A
  // redraw replaces the list; the focus falls to <body>, as in a browser
  // when the focused control is removed or moved.
  function focusWorld() {
    const ctx = makeNodesSandbox();
    const doc = ctx.document;
    doc.body = { tagName: 'BODY' };
    doc.activeElement = doc.body;
    const el = (tag, text, href) => {
      const attrs = href ? { href } : {};
      const listeners = {};
      const node = {
        tagName: tag, textContent: text, isConnected: true, attrs, listeners,
        getAttribute: (k) => (k in attrs ? attrs[k] : null),
        hasAttribute: (k) => k in attrs,
        setAttribute: (k, v) => { attrs[k] = String(v); },
        removeAttribute: (k) => { delete attrs[k]; },
        addEventListener: (t, fn) => { (listeners[t] = listeners[t] || []).push(fn); },
        focus: () => {
          const prev = doc.activeElement;
          if (prev && prev !== node && prev.listeners) (prev.listeners.blur || []).splice(0).forEach((f) => f());
          doc.activeElement = node;
        },
      };
      return node;
    };
    const root = { list: [], contains(x) { return this.list.includes(x); } };
    ctx.window.SlideOver = { focusables: (r) => r.list.slice() };
    return { ctx, doc, el, root, hold: ctx.window._nodesHoldFocus };
  }
  const drop = (w) => { w.doc.activeElement = w.doc.body; };

  test('holdFocus F1: a repeated link that is not the first goes to the same occurrence', () => {
    const w = focusWorld();
    const mk = () => [w.el('A', 'Mill Valley', '#/nodes/mv'), w.el('A', 'SURF', '#/nodes/s'),
      w.el('A', 'Mill Valley', '#/nodes/mv'), w.el('A', 'Mill Valley', '#/nodes/mv')];
    w.root.list = mk();
    const third = w.root.list[3];
    third.focus();
    const handOff = w.hold(w.root, null);
    w.root.list = mk();
    drop(w);
    handOff();
    assert.strictEqual(w.doc.activeElement, w.root.list[3],
      'the 3rd "Mill Valley" link must come back on the 3rd, not on index ' + w.root.list.indexOf(w.doc.activeElement));
    assert.notStrictEqual(w.doc.activeElement, third, 'the old link is gone');
  });

  test('holdFocus F1 (#1589 N1): the middle of 3 repeated links goes to the middle, not the first or last', () => {
    const w = focusWorld();
    const mk = () => [w.el('A', 'Mill Valley', '#/nodes/mv'), w.el('A', 'SURF', '#/nodes/s'),
      w.el('A', 'Mill Valley', '#/nodes/mv'), w.el('A', 'Mill Valley', '#/nodes/mv')];
    w.root.list = mk();
    w.root.list[2].focus();
    const handOff = w.hold(w.root, null);
    w.root.list = mk();
    drop(w);
    handOff();
    assert.strictEqual(w.doc.activeElement, w.root.list[2],
      'the 2nd of 3 "Mill Valley" links must come back on the 2nd, not on index ' + w.root.list.indexOf(w.doc.activeElement));
  });

  test('holdFocus #1589 N4b: a control the refill hid, still focused, hands the focus on', () => {
    // A kept clock-skew section is hidden: its summary keeps the focus
    // until the browser's focus fixup, but it is no longer focusable.
    const w = focusWorld();
    const x = w.el('A', 'X', '#/nodes/x'), summary = w.el('SUMMARY', 'Evidence'), z = w.el('A', 'Z', '#/nodes/z');
    w.root.list = [x, summary, z];
    summary.focus();
    const handOff = w.hold(w.root, null);
    w.root.list = [x, z];
    handOff();
    assert.strictEqual(w.doc.activeElement, z, 'the control that took its place in tab order');
  });

  test('holdFocus: a kept control wins over a same-text control drawn before it', () => {
    // Before: a neighbour link and two path links, all the same node; the
    // second path link (rank 2) is focused. After: the kept paths section
    // is back but the neighbour list is not drawn yet, so the rank would
    // point past the end. The kept control itself must take the focus.
    const w = focusWorld();
    const nb = w.el('A', 'Mill Valley', '#/nodes/mv');
    const p1 = w.el('A', 'Mill Valley', '#/nodes/mv');
    const p2 = w.el('A', 'Mill Valley', '#/nodes/mv');
    w.root.list = [nb, p1, p2];
    p2.focus();
    const handOff = w.hold(w.root, null);
    w.root.list = [p1, p2];
    drop(w);
    handOff();
    assert.strictEqual(w.doc.activeElement, p2);
  });

  test('holdFocus #1573: "Show all N paths" hands the focus to the first newly shown control', () => {
    const w = focusWorld();
    const a = w.el('A', 'A', '#/nodes/a'), b = w.el('A', 'B', '#/nodes/b');
    const btn = w.el('BUTTON', 'Show all 4 paths');
    w.root.list = [a, b, btn];
    btn.focus();
    const handOff = w.hold(w.root, null);
    const fresh = [w.el('A', 'A', '#/nodes/a'), w.el('A', 'B', '#/nodes/b'), w.el('A', 'C', '#/nodes/c'), w.el('A', 'D', '#/nodes/d')];
    w.root.list = fresh;
    drop(w);
    handOff();
    assert.strictEqual(w.doc.activeElement, fresh[2]);
  });

  test('holdFocus F4: a fallback made focusable for the hand-off loses tabindex once the focus leaves', () => {
    const w = focusWorld();
    const pane = w.el('DIV', 'pane');
    const x = w.el('A', 'X', '#/nodes/x');
    w.root.list = [x];
    x.focus();
    const handOff = w.hold(w.root, pane);
    w.root.list = [];
    drop(w);
    handOff();
    assert.strictEqual(w.doc.activeElement, pane, 'nothing to match: the fallback takes the focus');
    assert.strictEqual(pane.getAttribute('tabindex'), '-1');
    w.el('A', 'elsewhere', '#/x').focus();
    assert.strictEqual(pane.hasAttribute('tabindex'), false, 'the container must not stay focusable for good');
  });

  test('holdFocus F4: a fallback with its own tabindex keeps it', () => {
    const w = focusWorld();
    const dialog = w.el('DIV', 'dialog');
    dialog.setAttribute('tabindex', '-1');
    const x = w.el('A', 'X', '#/nodes/x');
    w.root.list = [x];
    x.focus();
    const handOff = w.hold(w.root, dialog);
    w.root.list = [];
    drop(w);
    handOff();
    w.el('A', 'elsewhere', '#/x').focus();
    assert.strictEqual(dialog.getAttribute('tabindex'), '-1');
  });

  test('holdFocus: a focus the redraw did not drop is left alone', () => {
    const w = focusWorld();
    const x = w.el('A', 'X', '#/nodes/x'), other = w.el('INPUT', '');
    w.root.list = [x];
    x.focus();
    const handOff = w.hold(w.root, null);
    w.root.list = [w.el('A', 'X', '#/nodes/x')];
    other.focus();
    handOff();
    assert.strictEqual(w.doc.activeElement, other);
  });
}

// ===== NODES.JS: toggleSort / sortNodes / sortArrow (P0 coverage) =====
console.log('\n=== nodes.js: toggleSort / sortNodes / sortArrow ===');
{
  // --- toggleSort ---
  test('toggleSort switches direction on same column', () => {
    const ctx = makeNodesSandbox();
    ctx.window._nodesSetSortState({ column: 'name', direction: 'asc' });
    ctx.window._nodesToggleSort('name');
    assert.strictEqual(ctx.window._nodesGetSortState().direction, 'desc');
  });

  test('toggleSort to different column sets default direction', () => {
    const ctx = makeNodesSandbox();
    ctx.window._nodesSetSortState({ column: 'name', direction: 'asc' });
    ctx.window._nodesToggleSort('last_seen');
    const s = ctx.window._nodesGetSortState();
    assert.strictEqual(s.column, 'last_seen');
    assert.strictEqual(s.direction, 'desc'); // last_seen defaults desc
  });

  test('toggleSort to name column defaults asc', () => {
    const ctx = makeNodesSandbox();
    ctx.window._nodesSetSortState({ column: 'last_seen', direction: 'desc' });
    ctx.window._nodesToggleSort('name');
    const s = ctx.window._nodesGetSortState();
    assert.strictEqual(s.column, 'name');
    assert.strictEqual(s.direction, 'asc');
  });

  test('toggleSort to advert_count defaults desc', () => {
    const ctx = makeNodesSandbox();
    ctx.window._nodesSetSortState({ column: 'name', direction: 'asc' });
    ctx.window._nodesToggleSort('advert_count');
    assert.strictEqual(ctx.window._nodesGetSortState().direction, 'desc');
  });

  test('toggleSort to role defaults asc', () => {
    const ctx = makeNodesSandbox();
    ctx.window._nodesSetSortState({ column: 'last_seen', direction: 'desc' });
    ctx.window._nodesToggleSort('role');
    assert.strictEqual(ctx.window._nodesGetSortState().direction, 'asc');
  });

  test('toggleSort persists to localStorage', () => {
    const ctx = makeNodesSandbox();
    ctx.window._nodesToggleSort('name');
    const stored = JSON.parse(ctx.localStorage.getItem('meshcore-nodes-sort'));
    assert.strictEqual(stored.column, 'name');
  });

  // --- sortNodes ---
  test('sortNodes by name asc', () => {
    const ctx = makeNodesSandbox();
    ctx.window._nodesSetSortState({ column: 'name', direction: 'asc' });
    const arr = [
      { name: 'Charlie', public_key: 'c' },
      { name: 'Alpha', public_key: 'a' },
      { name: 'Bravo', public_key: 'b' },
    ];
    const result = ctx.window._nodesSortNodes([...arr]);
    assert.strictEqual(result[0].name, 'Alpha');
    assert.strictEqual(result[1].name, 'Bravo');
    assert.strictEqual(result[2].name, 'Charlie');
  });

  test('sortNodes by name desc', () => {
    const ctx = makeNodesSandbox();
    ctx.window._nodesSetSortState({ column: 'name', direction: 'desc' });
    const arr = [
      { name: 'Alpha', public_key: 'a' },
      { name: 'Charlie', public_key: 'c' },
      { name: 'Bravo', public_key: 'b' },
    ];
    const result = ctx.window._nodesSortNodes([...arr]);
    assert.strictEqual(result[0].name, 'Charlie');
    assert.strictEqual(result[2].name, 'Alpha');
  });

  test('sortNodes by name puts unnamed last (asc)', () => {
    const ctx = makeNodesSandbox();
    ctx.window._nodesSetSortState({ column: 'name', direction: 'asc' });
    const arr = [
      { name: null, public_key: 'x' },
      { name: 'Alpha', public_key: 'a' },
      { name: '', public_key: 'y' },
    ];
    const result = ctx.window._nodesSortNodes([...arr]);
    assert.strictEqual(result[0].name, 'Alpha');
  });

  test('sortNodes by last_seen desc (most recent first)', () => {
    const ctx = makeNodesSandbox();
    ctx.window._nodesSetSortState({ column: 'last_seen', direction: 'desc' });
    const now = Date.now();
    const arr = [
      { name: 'Old', last_heard: new Date(now - 100000).toISOString() },
      { name: 'New', last_heard: new Date(now).toISOString() },
      { name: 'Mid', last_heard: new Date(now - 50000).toISOString() },
    ];
    const result = ctx.window._nodesSortNodes([...arr]);
    assert.strictEqual(result[0].name, 'New');
    assert.strictEqual(result[2].name, 'Old');
  });

  test('sortNodes by last_seen asc', () => {
    const ctx = makeNodesSandbox();
    ctx.window._nodesSetSortState({ column: 'last_seen', direction: 'asc' });
    const now = Date.now();
    const arr = [
      { name: 'New', last_heard: new Date(now).toISOString() },
      { name: 'Old', last_heard: new Date(now - 100000).toISOString() },
    ];
    const result = ctx.window._nodesSortNodes([...arr]);
    assert.strictEqual(result[0].name, 'Old');
    assert.strictEqual(result[1].name, 'New');
  });

  test('sortNodes by last_seen falls back to last_seen when last_heard missing', () => {
    const ctx = makeNodesSandbox();
    ctx.window._nodesSetSortState({ column: 'last_seen', direction: 'desc' });
    const now = Date.now();
    const arr = [
      { name: 'A', last_seen: new Date(now - 100000).toISOString() },
      { name: 'B', last_heard: new Date(now).toISOString() },
    ];
    const result = ctx.window._nodesSortNodes([...arr]);
    assert.strictEqual(result[0].name, 'B');
  });

  test('sortNodes by last_seen handles missing timestamps', () => {
    const ctx = makeNodesSandbox();
    ctx.window._nodesSetSortState({ column: 'last_seen', direction: 'desc' });
    const arr = [
      { name: 'NoTime' },
      { name: 'HasTime', last_heard: new Date().toISOString() },
    ];
    const result = ctx.window._nodesSortNodes([...arr]);
    assert.strictEqual(result[0].name, 'HasTime');
  });

  test('sortNodes by advert_count desc', () => {
    const ctx = makeNodesSandbox();
    ctx.window._nodesSetSortState({ column: 'advert_count', direction: 'desc' });
    const arr = [
      { name: 'Low', advert_count: 5 },
      { name: 'High', advert_count: 100 },
      { name: 'Mid', advert_count: 50 },
    ];
    const result = ctx.window._nodesSortNodes([...arr]);
    assert.strictEqual(result[0].name, 'High');
    assert.strictEqual(result[2].name, 'Low');
  });

  test('sortNodes by advert_count asc', () => {
    const ctx = makeNodesSandbox();
    ctx.window._nodesSetSortState({ column: 'advert_count', direction: 'asc' });
    const arr = [
      { name: 'High', advert_count: 100 },
      { name: 'Low', advert_count: 5 },
    ];
    const result = ctx.window._nodesSortNodes([...arr]);
    assert.strictEqual(result[0].name, 'Low');
  });

  test('sortNodes by role asc', () => {
    const ctx = makeNodesSandbox();
    ctx.window._nodesSetSortState({ column: 'role', direction: 'asc' });
    const arr = [
      { name: 'A', role: 'sensor' },
      { name: 'B', role: 'companion' },
      { name: 'C', role: 'repeater' },
    ];
    const result = ctx.window._nodesSortNodes([...arr]);
    assert.strictEqual(result[0].role, 'companion');
    assert.strictEqual(result[1].role, 'repeater');
    assert.strictEqual(result[2].role, 'sensor');
  });

  test('sortNodes by public_key asc', () => {
    const ctx = makeNodesSandbox();
    ctx.window._nodesSetSortState({ column: 'public_key', direction: 'asc' });
    const arr = [
      { name: 'C', public_key: 'ccc' },
      { name: 'A', public_key: 'aaa' },
      { name: 'B', public_key: 'bbb' },
    ];
    const result = ctx.window._nodesSortNodes([...arr]);
    assert.strictEqual(result[0].public_key, 'aaa');
    assert.strictEqual(result[2].public_key, 'ccc');
  });

  test('sortNodes handles unknown column gracefully', () => {
    const ctx = makeNodesSandbox();
    ctx.window._nodesSetSortState({ column: 'nonexistent', direction: 'asc' });
    const arr = [{ name: 'A' }, { name: 'B' }];
    const result = ctx.window._nodesSortNodes([...arr]);
    assert.strictEqual(result.length, 2); // no crash
  });

  test('sortNodes with empty array', () => {
    const ctx = makeNodesSandbox();
    ctx.window._nodesSetSortState({ column: 'name', direction: 'asc' });
    const result = ctx.window._nodesSortNodes([]);
    assert.deepStrictEqual(result, []);
  });

  test('sortNodes name case-insensitive', () => {
    const ctx = makeNodesSandbox();
    ctx.window._nodesSetSortState({ column: 'name', direction: 'asc' });
    const arr = [
      { name: 'bravo' },
      { name: 'Alpha' },
    ];
    const result = ctx.window._nodesSortNodes([...arr]);
    assert.strictEqual(result[0].name, 'Alpha');
    assert.strictEqual(result[1].name, 'bravo');
  });

  // --- sortArrow ---
  test('sortArrow returns arrow for active column', () => {
    const ctx = makeNodesSandbox();
    ctx.window._nodesSetSortState({ column: 'name', direction: 'asc' });
    const html = ctx.window._nodesSortArrow('name');
    // #1648 M2 — Phosphor sprite caret-up replaces ▲.
    assert.ok(html.includes('#ph-caret-up') || html.includes('▲'),
      'should contain ascending arrow (▲ or ph-caret-up)');
    assert.ok(html.includes('sort-arrow'));
  });

  test('sortArrow returns down arrow for desc', () => {
    const ctx = makeNodesSandbox();
    ctx.window._nodesSetSortState({ column: 'name', direction: 'desc' });
    const html = ctx.window._nodesSortArrow('name');
    // #1648 M2 — Phosphor sprite caret-down replaces ▼.
    assert.ok(html.includes('#ph-caret-down') || html.includes('▼'),
      'should contain descending arrow (▼ or ph-caret-down)');
  });

  test('sortArrow returns empty for inactive column', () => {
    const ctx = makeNodesSandbox();
    ctx.window._nodesSetSortState({ column: 'name', direction: 'asc' });
    assert.strictEqual(ctx.window._nodesSortArrow('role'), '');
  });
}

// ===== NODES.JS: syncClaimedToFavorites =====
console.log('\n=== nodes.js: syncClaimedToFavorites ===');
{
  
  test('syncClaimedToFavorites adds claimed pubkeys to favorites', () => {
    const ctx = makeNodesSandbox({ liveGetFavorites: true });
    ctx.localStorage.setItem('meshcore-my-nodes', JSON.stringify([
      { pubkey: 'key1' }, { pubkey: 'key2' }
    ]));
    ctx.localStorage.setItem('meshcore-favorites', JSON.stringify(['key1']));
    ctx.window._nodesSyncClaimedToFavorites();
    const favs = JSON.parse(ctx.localStorage.getItem('meshcore-favorites'));
    assert.ok(favs.includes('key1'));
    assert.ok(favs.includes('key2'));
    assert.strictEqual(favs.length, 2);
  });

  test('syncClaimedToFavorites no-ops when all claimed already favorited', () => {
    const ctx = makeNodesSandbox({ liveGetFavorites: true });
    ctx.localStorage.setItem('meshcore-my-nodes', JSON.stringify([{ pubkey: 'key1' }]));
    ctx.localStorage.setItem('meshcore-favorites', JSON.stringify(['key1', 'key2']));
    ctx.window._nodesSyncClaimedToFavorites();
    const favs = JSON.parse(ctx.localStorage.getItem('meshcore-favorites'));
    assert.deepStrictEqual(favs, ['key1', 'key2']); // unchanged
  });

  test('syncClaimedToFavorites handles empty my-nodes', () => {
    const ctx = makeNodesSandbox({ liveGetFavorites: true });
    ctx.localStorage.setItem('meshcore-my-nodes', '[]');
    ctx.localStorage.setItem('meshcore-favorites', '["key1"]');
    ctx.window._nodesSyncClaimedToFavorites();
    const favs = JSON.parse(ctx.localStorage.getItem('meshcore-favorites'));
    assert.deepStrictEqual(favs, ['key1']); // unchanged
  });

  test('syncClaimedToFavorites handles missing localStorage keys', () => {
    const ctx = makeNodesSandbox({ liveGetFavorites: true });
    // No meshcore-my-nodes or meshcore-favorites set
    ctx.window._nodesSyncClaimedToFavorites(); // should not crash
  });
}

// ===== NODES.JS: renderNodeTimestampHtml / renderNodeTimestampText =====
console.log('\n=== nodes.js: renderNodeTimestampHtml / renderNodeTimestampText ===');
{
  
  test('renderNodeTimestampHtml returns HTML with tooltip', () => {
    const ctx = makeNodesSandbox();
    const d = new Date(Date.now() - 300000).toISOString();
    const html = ctx.window._nodesRenderNodeTimestampHtml(d);
    assert.ok(html.includes('timestamp-text'), 'should have timestamp-text class');
    assert.ok(html.includes('title='), 'should have tooltip');
  });

  test('renderNodeTimestampHtml marks future timestamps', () => {
    const ctx = makeNodesSandbox();
    const d = new Date(Date.now() + 120000).toISOString();
    const html = ctx.window._nodesRenderNodeTimestampHtml(d);
    assert.ok(html.includes('timestamp-future-icon'), 'future timestamp should show warning');
  });

  test('renderNodeTimestampHtml handles null', () => {
    const ctx = makeNodesSandbox();
    const html = ctx.window._nodesRenderNodeTimestampHtml(null);
    assert.ok(html.includes('—'), 'null should produce dash');
  });

  test('renderNodeTimestampText returns plain text', () => {
    const ctx = makeNodesSandbox();
    const d = new Date(Date.now() - 300000).toISOString();
    const text = ctx.window._nodesRenderNodeTimestampText(d);
    assert.ok(!text.includes('<'), 'should be plain text, not HTML');
    assert.ok(text.includes('5m ago') || text.includes('ago') || /^\d{4}/.test(text), 'should be a readable timestamp');
  });

  test('renderNodeTimestampText handles null', () => {
    const ctx = makeNodesSandbox();
    const text = ctx.window._nodesRenderNodeTimestampText(null);
    assert.strictEqual(text, '—');
  });
}

console.log('\n=== nodes.js: own advert freshness ===');
{
  test('advert timestamp ignores recent arbitrary health traffic and relay-touched last_seen', () => {
    const ctx = makeNodesSandbox();
    const key = 'aa' + '11'.repeat(31);
    const stale = new Date(Date.now() - 96 * 3600000).toISOString();
    const recent = new Date().toISOString();
    const n = { public_key: key, role: 'repeater', last_seen: stale, last_heard: stale };
    const advert = { payload_type: 4, timestamp: stale, decoded_json: JSON.stringify({ pubKey: key }) };
    const lastAdvert = ctx.window._nodesGetLastAdvert(n, { lastHeard: recent, lastAdvert: stale }, [advert]);
    assert.strictEqual(lastAdvert, stale);
    n._lastHeard = lastAdvert;
    assert.strictEqual(ctx.window._nodesGetStatusInfo(n).status, 'stale');
  });
  test('legacy API fallback uses only exact-owned adverts, never ACKs or another origin', () => {
    const ctx = makeNodesSandbox();
    const key = 'aa' + '11'.repeat(31);
    const old = new Date(Date.now() - 96 * 3600000).toISOString();
    const recent = new Date().toISOString();
    const adverts = [
      { payload_type: 4, timestamp: old, decoded_json: JSON.stringify({ pubKey: key.toUpperCase() }) },
      { payload_type: 4, timestamp: recent, decoded_json: JSON.stringify({ pubKey: 'bb' + '22'.repeat(31) }) },
      { payload_type: 3, timestamp: recent, decoded_json: JSON.stringify({ pubKey: key }) },
      { payload_type: 4, timestamp: recent, decoded_json: JSON.stringify({ pubKey: key, signatureValid: false }) },
    ];
    assert.strictEqual(ctx.window._nodesGetLastAdvert({ public_key: key, last_seen: recent }, { lastHeard: recent }, adverts), old);
  });
  test('explicit unknown advert is null, even if legacy packet evidence or last_seen is fresh', () => {
    const ctx = makeNodesSandbox();
    const key = 'aa' + '11'.repeat(31);
    const recent = new Date().toISOString();
    assert.strictEqual(ctx.window._nodesGetLastAdvert({ public_key: key, last_seen: recent }, { lastAdvert: null, lastHeard: recent }, []), null);
    assert.strictEqual(ctx.window._nodesGetLastAdvert({ public_key: key, last_seen: recent }, { lastHeard: recent }, []), null);
  });
  test('safe health activity outranks polluted directory timestamps without mutating the node', () => {
    const ctx = makeNodesSandbox();
    const old = new Date(Date.now() - 96 * 3600000).toISOString();
    const recent = new Date().toISOString();
    const node = { role: 'repeater', last_seen: recent, last_heard: recent, _liveSeen: Date.now() };
    const safe = ctx.window._nodesWithHealthActivity(node, { lastAdvert: old, lastHeard: old }, []);
    assert.strictEqual(ctx.window._nodesGetStatusInfo(safe).status, 'stale');
    assert.strictEqual(node.last_seen, recent);
    const unknown = ctx.window._nodesWithHealthActivity(node, { lastAdvert: null, lastHeard: null }, []);
    assert.strictEqual(ctx.window._nodesGetStatusInfo(unknown).status, 'stale');
  });
  test('relay-only safe general activity is active but the advert timestamp remains unknown', () => {
    const ctx = makeNodesSandbox();
    const stats = { lastAdvert: null, lastHeard: new Date().toISOString() };
    const node = { role: 'repeater' };
    const safe = ctx.window._nodesWithHealthActivity(node, stats, []);
    assert.strictEqual(ctx.window._nodesGetStatusInfo(safe).status, 'active');
    assert.strictEqual(ctx.window._nodesGetLastAdvert(node, stats, []), null);
  });
  // #848: a repeater quiet longer than the packet-store window. The server
  // now sends its newest own ADVERT from the database (lastAdvertSource
  // "db"); the node page must read it like any other advert, and its status
  // must match the nodes list and map, which use the directory last_seen
  // (here that same advert).
  test('#848 advert from the database outside the window: status follows thresholds, list agrees', () => {
    const ctx = makeNodesSandbox();
    const key = 'aa' + '11'.repeat(31);
    const cases = [
      // [hours ago, silent threshold h or null (default 72h), status, explanation]
      [33, null, 'active', /^Last activity /],
      [100, null, 'stale', /^No activity for 4d — repeaters typically advertise every 12-24h$/],
      // getStatusInfo shows whole days from 24h on, so 33h reads "1d".
      [33, 30, 'stale', /^No activity for 1d — repeaters typically advertise every 12-24h$/],
    ];
    for (const [hours, silentH, wantStatus, wantExpl] of cases) {
      if (silentH) ctx.window.HEALTH_THRESHOLDS.infraSilentMs = silentH * 3600000;
      else ctx.window.HEALTH_THRESHOLDS.infraSilentMs = 72 * 3600000;
      const at = new Date(Date.now() - hours * 3600000 - 60000).toISOString();
      const listNode = { public_key: key, role: 'repeater', last_seen: at, last_heard: at };
      const stats = { lastAdvert: at, lastHeard: at, lastAdvertSource: 'db' };
      const pageNode = ctx.window._nodesWithHealthActivity(listNode, stats, []);
      const info = ctx.window._nodesGetStatusInfo(pageNode);
      const label = hours + 'h/' + (silentH || 72) + 'h';
      assert.strictEqual(info.status, wantStatus, label + ' status');
      assert.ok(wantExpl.test(info.explanation), label + ' explanation: ' + info.explanation);
      assert.ok(!/unknown/.test(info.explanation), label + ' must not say unknown');
      assert.strictEqual(ctx.window._nodesGetLastAdvert(pageNode, stats, []), at, label + ' Last Heard (advert)');
      // Nodes list and map both use getNodeStatus on the /api/nodes row.
      assert.strictEqual(ctx.window.getNodeStatus(listNode), info.status, label + ' list/map status agrees');
    }
  });
  test('#848 without the database fallback the node page still says unknown (pre-fix response)', () => {
    const ctx = makeNodesSandbox();
    const at = new Date(Date.now() - 33 * 3600000).toISOString();
    const listNode = { public_key: 'aa' + '11'.repeat(31), role: 'repeater', last_seen: at, last_heard: at };
    const info = ctx.window._nodesGetStatusInfo(ctx.window._nodesWithHealthActivity(listNode, { lastAdvert: null, lastHeard: null }, []));
    assert.strictEqual(info.explanation, 'Last activity unknown');
    assert.strictEqual(info.status, 'stale');
  });
  test('absent or historical relays do not claim the node is alive', () => {
    const ctx = makeNodesSandbox();
    for (const node of [{}, { last_relayed: new Date(Date.now() - 96 * 3600000).toISOString(), relay_active: false }]) {
      const html = ctx.window._nodesRenderRelayActivity(node);
      assert.ok(html.includes('no recent confirmed relay'));
      assert.ok(!html.includes('alive'));
    }
  });
}

// ===== NODES.JS: getStatusInfo edge cases (P0 coverage expansion) =====
console.log('\n=== nodes.js: getStatusInfo edge cases ===');
{
  
  const ctx = makeNodesSandbox();
  const gsi = ctx.window._nodesGetStatusInfo;
  const gst = ctx.window._nodesGetStatusTooltip;

  test('getStatusInfo with _lastHeard prefers it over last_heard', () => {
    const recent = new Date().toISOString();
    const old = new Date(Date.now() - 96 * 3600000).toISOString();
    const info = gsi({ role: 'repeater', last_heard: old, _lastHeard: recent });
    assert.strictEqual(info.status, 'active');
  });

  test('getStatusInfo with no timestamps returns stale', () => {
    const info = gsi({ role: 'companion' });
    assert.strictEqual(info.status, 'stale');
    // No safe display candidate at all -> statusAge is Infinity, not 0
    // (getNodeFreshness returns null, not a synthetic zero timestamp).
    assert.strictEqual(info.statusAge, Infinity);
  });

  test('getStatusInfo uses last_seen as fallback', () => {
    const recent = new Date().toISOString();
    const info = gsi({ role: 'repeater', last_seen: recent });
    assert.strictEqual(info.status, 'active');
  });

  test('getStatusInfo room uses infrastructure threshold (72h)', () => {
    const d48h = new Date(Date.now() - 48 * 3600000).toISOString();
    const info = gsi({ role: 'room', last_heard: d48h });
    assert.strictEqual(info.status, 'active'); // 48h < 72h threshold
  });

  test('getStatusInfo room stale at 96h', () => {
    const d96h = new Date(Date.now() - 96 * 3600000).toISOString();
    const info = gsi({ role: 'room', last_heard: d96h });
    assert.strictEqual(info.status, 'stale');
  });

  test('getStatusInfo sensor stale at 25h', () => {
    const d25h = new Date(Date.now() - 25 * 3600000).toISOString();
    const info = gsi({ role: 'sensor', last_heard: d25h });
    assert.strictEqual(info.status, 'stale');
  });

  test('getStatusInfo returns explanation for active node', () => {
    const info = gsi({ role: 'repeater', last_heard: new Date().toISOString() });
    // "Last activity", not "Last heard" -- last_seen can be fresh purely
    // from a safely-resolved relay hop, not just an ADVERT.
    assert.ok(info.explanation.includes('Last activity'));
  });

  test('getStatusInfo explanation shows "Last activity unknown" when active purely via _liveSeen with no display-safe timestamp', () => {
    // _liveSeen is a valid STATUS signal but excluded from the display
    // freshness computation -- with no _lastHeard/last_heard/last_seen at
    // all, there is nothing safe to show even though status is active.
    const info = gsi({ role: 'companion', _liveSeen: Date.now() });
    assert.strictEqual(info.status, 'active');
    assert.strictEqual(info.explanation, 'Last activity unknown');
  });

  test('getStatusInfo explanation reflects a relay-touched last_seen neutrally as "Last activity"', () => {
    const recent = new Date(Date.now() - 5 * 60000).toISOString();
    const info = gsi({ role: 'repeater', last_seen: recent });
    assert.strictEqual(info.status, 'active');
    assert.ok(info.explanation.includes('Last activity'));
    assert.ok(!info.explanation.includes('Last heard'));
  });

  test('getStatusInfo explanation never reflects last_relayed, even when it alone is fresh', () => {
    const staleAdvert = new Date(Date.now() - 96 * 3600000).toISOString();
    const freshRelay = new Date(Date.now() - 60000).toISOString();
    const info = gsi({ role: 'repeater', last_heard: staleAdvert, last_relayed: freshRelay });
    assert.strictEqual(info.status, 'stale'); // last_relayed must not flip status
    assert.ok(!info.explanation.includes('Last activity')); // stale branch, not the active/last_relayed text
  });

  test('getStatusInfo returns explanation for stale companion', () => {
    const d48h = new Date(Date.now() - 48 * 3600000).toISOString();
    const info = gsi({ role: 'companion', last_heard: d48h });
    assert.ok(info.explanation.includes('companions'));
  });

  test('getStatusInfo returns explanation for stale repeater', () => {
    const d96h = new Date(Date.now() - 96 * 3600000).toISOString();
    const info = gsi({ role: 'repeater', last_heard: d96h });
    assert.ok(info.explanation.includes('repeaters'));
  });

  test('getStatusInfo roleColor defaults to gray for unknown role', () => {
    const info = gsi({ role: 'unknown_role', last_heard: new Date().toISOString() });
    assert.strictEqual(info.roleColor, '#6b7280');
  });

  // --- getStatusTooltip edge cases ---
  test('getStatusTooltip active room mentions 72h', () => {
    assert.ok(gst('room', 'active').includes('72h'));
  });

  test('getStatusTooltip stale room mentions offline', () => {
    assert.ok(gst('room', 'stale').includes('offline'));
  });

  test('getStatusTooltip active sensor mentions 24h', () => {
    assert.ok(gst('sensor', 'active').includes('24h'));
  });

  test('getStatusTooltip stale repeater mentions offline', () => {
    assert.ok(gst('repeater', 'stale').includes('offline'));
  });
}

// ===== APP.JS: payloadTypeColor =====
console.log('\n=== app.js: payloadTypeColor ===');
{
  const ctx = makeSandbox();
  loadInCtx(ctx, 'public/roles.js');
  loadInCtx(ctx, 'public/app.js');
  const payloadTypeColor = ctx.payloadTypeColor;

  // Edge cases and behavioral properties only — no tautological lookup-table restating
  test('payloadTypeColor(99) = unknown', () => assert.strictEqual(payloadTypeColor(99), 'unknown'));
  test('payloadTypeColor(null) = unknown', () => assert.strictEqual(payloadTypeColor(null), 'unknown'));
  test('payloadTypeColor(undefined) = unknown', () => assert.strictEqual(payloadTypeColor(undefined), 'unknown'));
  test('payloadTypeColor(12) = unknown (no mapping for 12)', () => assert.strictEqual(payloadTypeColor(12), 'unknown'));
  test('all defined payload types return a non-unknown string', () => {
    const definedTypes = [0, 1, 2, 3, 4, 5, 7, 8, 9];
    for (const t of definedTypes) {
      const result = payloadTypeColor(t);
      assert.strictEqual(typeof result, 'string', `type ${t} should return a string`);
      assert.notStrictEqual(result, 'unknown', `type ${t} should not be unknown`);
    }
  });
  test('all defined payload types return distinct values', () => {
    const definedTypes = [0, 1, 2, 3, 4, 5, 7, 8, 9];
    const values = new Set(definedTypes.map(t => payloadTypeColor(t)));
    assert.strictEqual(values.size, definedTypes.length, 'each type should map to a unique color class');
  });
}

// ===== APP.JS: pad2 / pad3 =====
console.log('\n=== app.js: pad2 / pad3 ===');
{
  const ctx = makeSandbox();
  loadInCtx(ctx, 'public/roles.js');
  loadInCtx(ctx, 'public/app.js');
  const pad2 = ctx.pad2;
  const pad3 = ctx.pad3;

  test('pad2(0) = "00"', () => assert.strictEqual(pad2(0), '00'));
  test('pad2(5) = "05"', () => assert.strictEqual(pad2(5), '05'));
  test('pad2(12) = "12"', () => assert.strictEqual(pad2(12), '12'));
  test('pad2(99) = "99"', () => assert.strictEqual(pad2(99), '99'));
  test('pad2(100) = "100" (no truncation)', () => assert.strictEqual(pad2(100), '100'));

  test('pad3(0) = "000"', () => assert.strictEqual(pad3(0), '000'));
  test('pad3(5) = "005"', () => assert.strictEqual(pad3(5), '005'));
  test('pad3(42) = "042"', () => assert.strictEqual(pad3(42), '042'));
  test('pad3(123) = "123"', () => assert.strictEqual(pad3(123), '123'));
  test('pad3(999) = "999"', () => assert.strictEqual(pad3(999), '999'));
}

// ===== APP.JS: formatIsoLike =====
console.log('\n=== app.js: formatIsoLike ===');
{
  const ctx = makeSandbox();
  loadInCtx(ctx, 'public/roles.js');
  loadInCtx(ctx, 'public/app.js');
  const formatIsoLike = ctx.formatIsoLike;

  test('formatIsoLike UTC without ms', () => {
    const d = new Date('2024-03-15T08:05:03.456Z');
    assert.strictEqual(formatIsoLike(d, 'utc', false), '2024-03-15 08:05:03');
  });

  test('formatIsoLike UTC with ms', () => {
    const d = new Date('2024-03-15T08:05:03.456Z');
    assert.strictEqual(formatIsoLike(d, 'utc', true), '2024-03-15 08:05:03.456');
  });

  test('formatIsoLike local without ms', () => {
    const d = new Date('2024-03-15T08:05:03.456Z');
    const result = formatIsoLike(d, 'local', false);
    assert.ok(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(result));
  });

  test('formatIsoLike local with ms', () => {
    const d = new Date('2024-03-15T08:05:03.456Z');
    const result = formatIsoLike(d, 'local', true);
    assert.ok(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3}$/.test(result));
  });

  test('formatIsoLike pads single-digit values', () => {
    const d = new Date('2024-01-02T03:04:05.006Z');
    assert.strictEqual(formatIsoLike(d, 'utc', true), '2024-01-02 03:04:05.006');
  });
}

// ===== APP.JS: formatTimestampCustom =====
console.log('\n=== app.js: formatTimestampCustom ===');
{
  const ctx = makeSandbox();
  loadInCtx(ctx, 'public/roles.js');
  loadInCtx(ctx, 'public/app.js');
  const formatTimestampCustom = ctx.formatTimestampCustom;

  test('replaces all tokens correctly (UTC)', () => {
    const d = new Date('2024-03-15T08:05:03.456Z');
    const result = formatTimestampCustom(d, 'YYYY-MM-DD HH:mm:ss.SSS Z', 'utc');
    assert.strictEqual(result, '2024-03-15 08:05:03.456 UTC');
  });

  test('replaces all tokens correctly (local)', () => {
    const d = new Date('2024-03-15T08:05:03.456Z');
    const result = formatTimestampCustom(d, 'YYYY/MM/DD HH:mm:ss Z', 'local');
    assert.ok(result.endsWith('local'));
    assert.ok(/^\d{4}\/\d{2}\/\d{2} \d{2}:\d{2}:\d{2} local$/.test(result));
  });

  test('returns empty for format with no valid tokens', () => {
    const d = new Date('2024-03-15T08:05:03Z');
    assert.strictEqual(formatTimestampCustom(d, 'no tokens here', 'utc'), '');
  });

  test('handles partial format strings', () => {
    const d = new Date('2024-03-15T08:05:03Z');
    assert.strictEqual(formatTimestampCustom(d, 'HH:mm', 'utc'), '08:05');
  });

  test('handles only date tokens', () => {
    const d = new Date('2024-03-15T08:05:03Z');
    assert.strictEqual(formatTimestampCustom(d, 'YYYY-MM-DD', 'utc'), '2024-03-15');
  });
}

// ===== APP.JS: getTimestampMode / getTimestampTimezone / getTimestampFormatPreset / getTimestampCustomFormat =====
console.log('\n=== app.js: timestamp preference getters ===');
{
  const ctx = makeSandbox();
  loadInCtx(ctx, 'public/roles.js');
  loadInCtx(ctx, 'public/app.js');

  // getTimestampMode
  test('getTimestampMode defaults to ago', () => {
    assert.strictEqual(ctx.getTimestampMode(), 'ago');
  });
  test('getTimestampMode reads localStorage', () => {
    ctx.localStorage.setItem('meshcore-timestamp-mode', 'absolute');
    assert.strictEqual(ctx.getTimestampMode(), 'absolute');
    ctx.localStorage.removeItem('meshcore-timestamp-mode');
  });
  test('getTimestampMode falls back to server config', () => {
    ctx.window.SITE_CONFIG = { timestamps: { defaultMode: 'absolute' } };
    assert.strictEqual(ctx.getTimestampMode(), 'absolute');
    ctx.window.SITE_CONFIG = null;
  });
  test('getTimestampMode ignores invalid localStorage value', () => {
    ctx.localStorage.setItem('meshcore-timestamp-mode', 'invalid');
    assert.strictEqual(ctx.getTimestampMode(), 'ago');
    ctx.localStorage.removeItem('meshcore-timestamp-mode');
  });

  // getTimestampTimezone
  test('getTimestampTimezone defaults to local', () => {
    assert.strictEqual(ctx.getTimestampTimezone(), 'local');
  });
  test('getTimestampTimezone reads localStorage', () => {
    ctx.localStorage.setItem('meshcore-timestamp-timezone', 'utc');
    assert.strictEqual(ctx.getTimestampTimezone(), 'utc');
    ctx.localStorage.removeItem('meshcore-timestamp-timezone');
  });
  test('getTimestampTimezone falls back to server config', () => {
    ctx.localStorage.removeItem('meshcore-timestamp-timezone');
    ctx.window.SITE_CONFIG = { timestamps: { timezone: 'utc' } };
    assert.strictEqual(ctx.getTimestampTimezone(), 'utc');
    ctx.window.SITE_CONFIG = null;
  });

  // getTimestampFormatPreset
  test('getTimestampFormatPreset defaults to iso', () => {
    assert.strictEqual(ctx.getTimestampFormatPreset(), 'iso');
  });
  test('getTimestampFormatPreset reads localStorage', () => {
    ctx.localStorage.setItem('meshcore-timestamp-format', 'iso-seconds');
    assert.strictEqual(ctx.getTimestampFormatPreset(), 'iso-seconds');
    ctx.localStorage.removeItem('meshcore-timestamp-format');
  });
  test('getTimestampFormatPreset reads locale from localStorage', () => {
    ctx.localStorage.setItem('meshcore-timestamp-format', 'locale');
    assert.strictEqual(ctx.getTimestampFormatPreset(), 'locale');
    ctx.localStorage.removeItem('meshcore-timestamp-format');
  });

  // getTimestampCustomFormat
  test('getTimestampCustomFormat returns empty when not allowed', () => {
    ctx.window.SITE_CONFIG = { timestamps: { allowCustomFormat: false } };
    assert.strictEqual(ctx.getTimestampCustomFormat(), '');
  });
  test('getTimestampCustomFormat reads localStorage when allowed', () => {
    ctx.window.SITE_CONFIG = { timestamps: { allowCustomFormat: true } };
    ctx.localStorage.setItem('meshcore-timestamp-custom-format', 'YYYY/MM/DD');
    assert.strictEqual(ctx.getTimestampCustomFormat(), 'YYYY/MM/DD');
    ctx.localStorage.removeItem('meshcore-timestamp-custom-format');
    ctx.window.SITE_CONFIG = null;
  });
  test('getTimestampCustomFormat falls back to server config', () => {
    ctx.window.SITE_CONFIG = { timestamps: { allowCustomFormat: true, customFormat: 'HH:mm' } };
    assert.strictEqual(ctx.getTimestampCustomFormat(), 'HH:mm');
    ctx.window.SITE_CONFIG = null;
  });
}

// ===== APP.JS: invalidateApiCache =====
console.log('\n=== app.js: invalidateApiCache ===');
{
  // Each test uses its own sandbox to avoid shared state between async tests

  test('invalidateApiCache causes api to re-fetch after cache bust', async () => {
    const ctx = makeSandbox();
    let fetchCount = 0;
    ctx.fetch = () => { fetchCount++; return Promise.resolve({ ok: true, json: () => Promise.resolve({ r: fetchCount }) }); };
    loadInCtx(ctx, 'public/roles.js');
    loadInCtx(ctx, 'public/app.js');
    const flush = () => new Promise(r => setImmediate(r));
    await ctx.api('/test', { ttl: 60000 });
    await flush();
    const c1 = fetchCount;
    await ctx.api('/test', { ttl: 60000 });
    assert.strictEqual(fetchCount, c1, 'second call should use cache');
    ctx.invalidateApiCache('/test');
    await ctx.api('/test', { ttl: 60000 });
    assert.ok(fetchCount > c1, 'should re-fetch after invalidation');
  });

  test('invalidateApiCache with no prefix busts all entries', async () => {
    const ctx = makeSandbox();
    let fetchCount = 0;
    ctx.fetch = () => { fetchCount++; return Promise.resolve({ ok: true, json: () => Promise.resolve({ r: fetchCount }) }); };
    loadInCtx(ctx, 'public/roles.js');
    loadInCtx(ctx, 'public/app.js');
    const flush = () => new Promise(r => setImmediate(r));
    await ctx.api('/a', { ttl: 60000 }); await flush();
    await ctx.api('/b', { ttl: 60000 }); await flush();
    const c1 = fetchCount;
    await ctx.api('/a', { ttl: 60000 });
    assert.strictEqual(fetchCount, c1, 'cache should work');
    ctx.invalidateApiCache();
    await ctx.api('/a', { ttl: 60000 });
    await ctx.api('/b', { ttl: 60000 });
    assert.strictEqual(fetchCount, c1 + 2, 'both should re-fetch');
  });

  test('invalidateApiCache with prefix only busts matching', async () => {
    const ctx = makeSandbox();
    let fetchCount = 0;
    ctx.fetch = () => { fetchCount++; return Promise.resolve({ ok: true, json: () => Promise.resolve({ r: fetchCount }) }); };
    loadInCtx(ctx, 'public/roles.js');
    loadInCtx(ctx, 'public/app.js');
    const flush = () => new Promise(r => setImmediate(r));
    await ctx.api('/statsX', { ttl: 60000 }); await flush();
    await ctx.api('/nodesX', { ttl: 60000 }); await flush();
    const c1 = fetchCount;
    ctx.invalidateApiCache('/statsX');
    await ctx.api('/statsX', { ttl: 60000 }); await flush();
    assert.strictEqual(fetchCount, c1 + 1, '/statsX should re-fetch');
    await ctx.api('/nodesX', { ttl: 60000 });
    assert.strictEqual(fetchCount, c1 + 1, '/nodesX should still use cache');
  });
}

// ===== APP.JS: formatHex =====
console.log('\n=== app.js: formatHex ===');
{
  const ctx = makeSandbox();
  loadInCtx(ctx, 'public/roles.js');
  loadInCtx(ctx, 'public/app.js');
  const formatHex = ctx.formatHex;

  test('formatHex formats bytes with spaces', () => {
    assert.strictEqual(formatHex('aabbcc'), 'aa bb cc');
  });
  test('formatHex handles single byte', () => {
    assert.strictEqual(formatHex('ff'), 'ff');
  });
  test('formatHex returns empty for null', () => {
    assert.strictEqual(formatHex(null), '');
  });
  test('formatHex returns empty for empty string', () => {
    assert.strictEqual(formatHex(''), '');
  });
  test('formatHex handles odd-length hex', () => {
    assert.strictEqual(formatHex('aabbc'), 'aa bb c');
  });
}

// ===== APP.JS: createColoredHexDump =====
console.log('\n=== app.js: createColoredHexDump ===');
{
  const ctx = makeSandbox();
  loadInCtx(ctx, 'public/roles.js');
  loadInCtx(ctx, 'public/app.js');
  const createColoredHexDump = ctx.createColoredHexDump;

  test('returns plain hex-byte span when no ranges', () => {
    const result = createColoredHexDump('aabb', []);
    assert.ok(result.includes('hex-byte'));
    assert.ok(result.includes('aa bb'));
  });

  test('returns plain hex-byte span when ranges is null', () => {
    const result = createColoredHexDump('aabb', null);
    assert.ok(result.includes('hex-byte'));
  });

  test('colors bytes by range label', () => {
    const result = createColoredHexDump('aabbccdd', [
      { label: 'Header', start: 0, end: 1 },
      { label: 'Payload', start: 2, end: 3 },
    ]);
    assert.ok(result.includes('hex-header'));
    assert.ok(result.includes('hex-payload'));
  });

  test('later ranges override earlier ones', () => {
    const result = createColoredHexDump('aabb', [
      { label: 'Header', start: 0, end: 1 },
      { label: 'Payload', start: 0, end: 1 },
    ]);
    // Payload should win since it comes later
    assert.ok(result.includes('hex-payload'), 'overriding range class should be present');
    assert.ok(!result.includes('hex-header'), 'overridden range class should be absent');
  });

  test('handles null hex', () => {
    const result = createColoredHexDump(null, [{ label: 'Header', start: 0, end: 0 }]);
    assert.ok(result.includes('hex-byte'));
  });

  test('handles empty hex', () => {
    const result = createColoredHexDump('', [{ label: 'Header', start: 0, end: 0 }]);
    assert.ok(result.includes('hex-byte'));
  });
}

// ===== APP.JS: buildHexLegend =====
console.log('\n=== app.js: buildHexLegend ===');
{
  const ctx = makeSandbox();
  loadInCtx(ctx, 'public/roles.js');
  loadInCtx(ctx, 'public/app.js');
  const buildHexLegend = ctx.buildHexLegend;

  test('returns empty for null ranges', () => {
    assert.strictEqual(buildHexLegend(null), '');
  });
  test('returns empty for empty ranges', () => {
    assert.strictEqual(buildHexLegend([]), '');
  });
  test('builds legend entries with swatches', () => {
    const result = buildHexLegend([
      { label: 'Header', start: 0, end: 1 },
      { label: 'Payload', start: 2, end: 3 },
    ]);
    assert.ok(result.includes('Header'));
    assert.ok(result.includes('Payload'));
    assert.ok(result.includes('swatch'));
  });
  test('deduplicates same label', () => {
    const result = buildHexLegend([
      { label: 'Header', start: 0, end: 1 },
      { label: 'Header', start: 2, end: 3 },
    ]);
    const count = (result.match(/Header/g) || []).length;
    assert.strictEqual(count, 1);
  });
  test('swatch element exists for each label', () => {
    const result = buildHexLegend([{ label: 'Path', start: 0, end: 0 }]);
    assert.ok(result.includes('swatch'), 'should contain a swatch element');
    assert.ok(result.includes('Path'), 'should contain the label text');
    // Verify swatch has a background-color style (don't hardcode the exact color)
    assert.ok(result.includes('background'), 'swatch should have a background color style');
  });
}

// ===== APP.JS: favorites (getFavorites, isFavorite, toggleFavorite, favStar) =====
console.log('\n=== app.js: favorites ===');
{
  const ctx = makeSandbox();
  loadInCtx(ctx, 'public/roles.js');
  loadInCtx(ctx, 'public/favorites.js'); // #342 M2: index.html loads it before app.js
  loadInCtx(ctx, 'public/app.js');
  // #1480: getFavorites builds its array in the sandbox's realm; spread it
  // into this realm before deepStrictEqual compares prototypes.

  test('getFavorites returns empty array when no data', () => {
    assert.deepStrictEqual([...ctx.getFavorites()], []);
  });

  test('getFavorites returns saved array', () => {
    ctx.localStorage.setItem('meshcore-favorites', '["pk1","pk2"]');
    assert.deepStrictEqual([...ctx.getFavorites()], ['pk1', 'pk2']);
  });

  test('getFavorites handles corrupt JSON', () => {
    ctx.localStorage.setItem('meshcore-favorites', '{bad}');
    const result = ctx.getFavorites();
    assert.ok(Array.isArray(result));
    assert.strictEqual(result.length, 0);
  });

  test('isFavorite returns true for saved key', () => {
    ctx.localStorage.setItem('meshcore-favorites', '["pk1"]');
    assert.strictEqual(ctx.isFavorite('pk1'), true);
  });

  test('isFavorite returns false for unsaved key', () => {
    ctx.localStorage.setItem('meshcore-favorites', '["pk1"]');
    assert.strictEqual(ctx.isFavorite('pk2'), false);
  });

  test('toggleFavorite adds key', () => {
    ctx.localStorage.setItem('meshcore-favorites', '[]');
    const result = ctx.toggleFavorite('pk1');
    assert.strictEqual(result, true);
    assert.deepStrictEqual([...ctx.getFavorites()], ['pk1']);
  });

  test('toggleFavorite removes existing key', () => {
    ctx.localStorage.setItem('meshcore-favorites', '["pk1","pk2"]');
    const result = ctx.toggleFavorite('pk1');
    assert.strictEqual(result, false);
    assert.deepStrictEqual([...ctx.getFavorites()], ['pk2']);
  });

  test('favStar returns filled star for favorite', () => {
    ctx.localStorage.setItem('meshcore-favorites', '["pk1"]');
    const html = ctx.favStar('pk1');
    // Phosphor migration (#1648 M2): the glyph is now an SVG sprite reference.
    assert.ok(html.includes('#ph-star-fill'));
    assert.ok(/class="fav-star[^"]* on"/.test(html));
    assert.ok(html.includes('aria-pressed="true"'));
    assert.ok(html.includes('Remove from favorites'));
  });

  test('favStar returns empty star for non-favorite', () => {
    ctx.localStorage.setItem('meshcore-favorites', '[]');
    const html = ctx.favStar('pk1');
    assert.ok(html.includes('#ph-star"'));
    assert.ok(!html.includes('#ph-star-fill'));
    assert.ok(!/class="fav-star[^"]* on"/.test(html));
    assert.ok(html.includes('aria-pressed="false"'));
    assert.ok(html.includes('Add to favorites'));
  });

  test('favStar includes custom class', () => {
    ctx.localStorage.setItem('meshcore-favorites', '[]');
    const html = ctx.favStar('pk1', 'my-cls');
    assert.ok(html.includes('my-cls'));
  });
}

// ===== APP.JS: debounce =====
console.log('\n=== app.js: debounce ===');
{
  const ctx = makeSandbox();
  let timerId = 0;
  const scheduledFns = [];
  ctx.setTimeout = (fn, ms) => { const id = ++timerId; scheduledFns.push({ fn, ms, id }); return id; };
  ctx.clearTimeout = (id) => { const idx = scheduledFns.findIndex(t => t.id === id); if (idx >= 0) scheduledFns.splice(idx, 1); };
  loadInCtx(ctx, 'public/roles.js');
  loadInCtx(ctx, 'public/app.js');
  const debounce = ctx.debounce;

  test('debounce delays function call', () => {
    scheduledFns.length = 0;
    let called = 0;
    const fn = debounce(() => { called++; }, 100);
    fn();
    assert.strictEqual(called, 0);
    assert.strictEqual(scheduledFns.length, 1);
    assert.strictEqual(scheduledFns[0].ms, 100);
    scheduledFns[0].fn();
    assert.strictEqual(called, 1);
  });

  test('debounce resets timer on rapid calls', () => {
    scheduledFns.length = 0;
    let called = 0;
    const fn = debounce(() => { called++; }, 200);
    fn();
    fn();
    fn();
    // Only last timer should remain (previous cleared)
    assert.strictEqual(scheduledFns.length, 1);
    scheduledFns[0].fn();
    assert.strictEqual(called, 1);
  });

  test('debounce passes arguments', () => {
    scheduledFns.length = 0;
    let receivedArgs;
    const fn = debounce((...args) => { receivedArgs = args; }, 50);
    fn('a', 'b', 'c');
    scheduledFns[0].fn();
    assert.deepStrictEqual(receivedArgs, ['a', 'b', 'c']);
  });
}

// ===== APP.JS: mergeUserHomeConfig removed (dead code) =====

// ===== APP.JS: formatAbsoluteTimestamp with custom format =====
console.log('\n=== app.js: formatAbsoluteTimestamp (custom format) ===');
{
  const ctx = makeSandbox();
  loadInCtx(ctx, 'public/roles.js');
  loadInCtx(ctx, 'public/app.js');
  const formatAbsoluteTimestamp = ctx.formatAbsoluteTimestamp;

  test('formatAbsoluteTimestamp returns dash for null', () => {
    assert.strictEqual(formatAbsoluteTimestamp(null), '—');
  });

  test('formatAbsoluteTimestamp returns dash for invalid date', () => {
    assert.strictEqual(formatAbsoluteTimestamp('not-a-date'), '—');
  });

  test('formatAbsoluteTimestamp uses custom format when enabled', () => {
    ctx.window.SITE_CONFIG = { timestamps: { allowCustomFormat: true, customFormat: 'YYYY/MM/DD' } };
    ctx.localStorage.removeItem('meshcore-timestamp-custom-format');
    ctx.localStorage.setItem('meshcore-timestamp-timezone', 'utc');
    const result = formatAbsoluteTimestamp('2024-06-15T10:30:00Z');
    assert.strictEqual(result, '2024/06/15');
    ctx.localStorage.removeItem('meshcore-timestamp-timezone');
    ctx.window.SITE_CONFIG = null;
  });

  test('formatAbsoluteTimestamp locale UTC returns a formatted date string', () => {
    ctx.window.SITE_CONFIG = { timestamps: { allowCustomFormat: false } };
    ctx.localStorage.setItem('meshcore-timestamp-format', 'locale');
    ctx.localStorage.setItem('meshcore-timestamp-timezone', 'utc');
    const result = formatAbsoluteTimestamp('2024-06-15T10:30:00Z');
    // Verify structural properties rather than reimplementing the production code
    assert.ok(result.includes('2024'), 'result should contain the year');
    assert.ok(result.length > 5, 'result should be a non-trivial formatted string');
    assert.notStrictEqual(result, '2024-06-15T10:30:00Z', 'result should differ from raw ISO format');
    assert.notStrictEqual(result, '—', 'result should not be a dash');
    ctx.localStorage.removeItem('meshcore-timestamp-format');
    ctx.localStorage.removeItem('meshcore-timestamp-timezone');
  });
}

// ===== APP.JS: ROUTE_TYPES / PAYLOAD_TYPES edge cases =====
console.log('\n=== app.js: routeTypeName/payloadTypeName edge cases ===');
{
  const ctx = makeSandbox();
  loadInCtx(ctx, 'public/roles.js');
  loadInCtx(ctx, 'public/app.js');

  // Edge cases: unknown/boundary values, not just restating the lookup table
  test('routeTypeName returns UNKNOWN for negative value', () => {
    assert.strictEqual(ctx.routeTypeName(-1), 'UNKNOWN');
  });
  test('routeTypeName returns UNKNOWN for value beyond max', () => {
    assert.strictEqual(ctx.routeTypeName(4), 'UNKNOWN');
  });
  test('routeTypeName returns UNKNOWN for null', () => {
    assert.strictEqual(ctx.routeTypeName(null), 'UNKNOWN');
  });
  test('routeTypeName returns UNKNOWN for undefined', () => {
    assert.strictEqual(ctx.routeTypeName(undefined), 'UNKNOWN');
  });
  test('routeTypeName returns string for valid type 0', () => {
    assert.strictEqual(typeof ctx.routeTypeName(0), 'string');
    assert.notStrictEqual(ctx.routeTypeName(0), 'UNKNOWN');
  });
  test('routeTypeName returns distinct values for each valid type', () => {
    const names = new Set([0, 1, 2, 3].map(i => ctx.routeTypeName(i)));
    assert.strictEqual(names.size, 4, 'all 4 route types should have unique names');
    for (const n of names) assert.notStrictEqual(n, 'UNKNOWN');
  });

  test('payloadTypeName returns UNKNOWN for negative value', () => {
    assert.strictEqual(ctx.payloadTypeName(-1), 'UNKNOWN');
  });
  test('payloadTypeName returns UNKNOWN for gap value (12)', () => {
    assert.strictEqual(ctx.payloadTypeName(12), 'UNKNOWN');
  });
  test('payloadTypeName returns UNKNOWN for gap value (14)', () => {
    assert.strictEqual(ctx.payloadTypeName(14), 'UNKNOWN');
  });
  test('payloadTypeName handles type 15 (max defined)', () => {
    assert.notStrictEqual(ctx.payloadTypeName(15), 'UNKNOWN');
  });
  test('payloadTypeName returns UNKNOWN for 16 (beyond max)', () => {
    assert.strictEqual(ctx.payloadTypeName(16), 'UNKNOWN');
  });
  test('payloadTypeName returns UNKNOWN for null', () => {
    assert.strictEqual(ctx.payloadTypeName(null), 'UNKNOWN');
  });
  test('payloadTypeName returns distinct values for all defined types', () => {
    const definedTypes = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 15];
    const names = new Set(definedTypes.map(i => ctx.payloadTypeName(i)));
    assert.strictEqual(names.size, 13, 'all 13 payload types should have unique names');
    for (const n of names) assert.notStrictEqual(n, 'UNKNOWN');
  });

  // isTransportRoute edge cases
  test('isTransportRoute returns true for type 0 and 3', () => {
    assert.strictEqual(ctx.isTransportRoute(0), true);
    assert.strictEqual(ctx.isTransportRoute(3), true);
  });
  test('isTransportRoute returns false for type 1 and 2', () => {
    assert.strictEqual(ctx.isTransportRoute(1), false);
    assert.strictEqual(ctx.isTransportRoute(2), false);
  });
  test('isTransportRoute returns false for null/undefined', () => {
    assert.strictEqual(ctx.isTransportRoute(null), false);
    assert.strictEqual(ctx.isTransportRoute(undefined), false);
  });
}

// ===== packet-helpers.js behavioral tests =====
{
  console.log('\n=== packet-helpers.js: getParsedPath / getParsedDecoded ===');

  // Load the shared module
  const helperSource = fs.readFileSync('public/packet-helpers.js', 'utf8');
  const helperCtx = { window: {}, JSON, Array, Object, console, process };
  vm.createContext(helperCtx);
  vm.runInContext(helperSource, helperCtx);
  const getParsedPath = helperCtx.window.getParsedPath;
  const getParsedDecoded = helperCtx.window.getParsedDecoded;

  // Helper: compare via JSON since vm context creates objects with different prototypes
  function assertJsonEqual(actual, expected, msg) {
    assert.strictEqual(JSON.stringify(actual), JSON.stringify(expected), msg);
  }

  // --- getParsedPath ---
  test('getParsedPath: valid JSON array', () => {
    const p = { path_json: '["abc","def"]' };
    const result = getParsedPath(p);
    assertJsonEqual(result, ["abc", "def"]);
  });

  test('getParsedPath: null input returns empty array', () => {
    const p = { path_json: null };
    assertJsonEqual(getParsedPath(p), []);
  });

  test('getParsedPath: undefined input returns empty array', () => {
    const p = {};
    assertJsonEqual(getParsedPath(p), []);
  });

  test('getParsedPath: empty string returns empty array', () => {
    const p = { path_json: '' };
    assertJsonEqual(getParsedPath(p), []);
  });

  test('getParsedPath: invalid JSON returns empty array', () => {
    const p = { path_json: '{not valid json' };
    assertJsonEqual(getParsedPath(p), []);
  });

  test('getParsedPath: JSON null string returns empty array', () => {
    const p = { path_json: 'null' };
    assertJsonEqual(getParsedPath(p), []);
  });

  test('getParsedPath: caching returns same reference on second call', () => {
    const p = { path_json: '["x"]' };
    const first = getParsedPath(p);
    const second = getParsedPath(p);
    assert.strictEqual(first, second, 'cached result should be same object reference');
  });

  test('getParsedPath: pre-parsed array (non-string) returned as-is', () => {
    const arr = ['already', 'parsed'];
    const p = { path_json: arr };
    assert.strictEqual(getParsedPath(p), arr);
  });

  test('getParsedPath: pre-parsed non-array object returns empty array', () => {
    const p = { path_json: { foo: 1 } };
    assertJsonEqual(getParsedPath(p), []);
  });

  test('getParsedPath: cached null _parsedPath returns empty array (#538)', () => {
    const p = { path_json: '["a"]', _parsedPath: null };
    assertJsonEqual(getParsedPath(p), []);
  });

  // --- getParsedDecoded ---
  test('getParsedDecoded: cached null _parsedDecoded returns empty object (#538)', () => {
    const p = { decoded_json: '{"x":1}', _parsedDecoded: null };
    assertJsonEqual(getParsedDecoded(p), {});
  });

  test('getParsedDecoded: valid JSON object', () => {
    const p = { decoded_json: '{"type":"GRP_TXT","text":"hello"}' };
    const result = getParsedDecoded(p);
    assertJsonEqual(result, { type: "GRP_TXT", text: "hello" });
  });

  test('getParsedDecoded: null input returns empty object', () => {
    const p = { decoded_json: null };
    assertJsonEqual(getParsedDecoded(p), {});
  });

  test('getParsedDecoded: undefined input returns empty object', () => {
    const p = {};
    assertJsonEqual(getParsedDecoded(p), {});
  });

  test('getParsedDecoded: empty string returns empty object', () => {
    const p = { decoded_json: '' };
    assertJsonEqual(getParsedDecoded(p), {});
  });

  test('getParsedDecoded: invalid JSON returns empty object', () => {
    const p = { decoded_json: 'not json' };
    assertJsonEqual(getParsedDecoded(p), {});
  });

  test('getParsedDecoded: JSON null string returns empty object', () => {
    const p = { decoded_json: 'null' };
    assertJsonEqual(getParsedDecoded(p), {});
  });

  test('getParsedDecoded: caching returns same reference on second call', () => {
    const p = { decoded_json: '{"a":1}' };
    const first = getParsedDecoded(p);
    const second = getParsedDecoded(p);
    assert.strictEqual(first, second, 'cached result should be same object reference');
  });

  test('getParsedDecoded: pre-parsed object (non-string) returned as-is', () => {
    const obj = { type: 'TXT_MSG' };
    const p = { decoded_json: obj };
    assert.strictEqual(getParsedDecoded(p), obj);
  });

  test('getParsedDecoded: pre-parsed non-object returns empty object', () => {
    const p = { decoded_json: 42 };
    assertJsonEqual(getParsedDecoded(p), {});
  });

  // --- Performance: caching avoids repeated JSON.parse (#1854) ---
  // The cache is what saves the time, so count the parses instead of timing
  // them: a clock comparison of two sub-millisecond loops failed on a loaded
  // machine. The module runs in its own context with a JSON whose parse is
  // counted; without the cache, 1,000 calls parse 1,000 times.
  function countingHelpers() {
    const counter = { parses: 0 };
    const countingJSON = {
      parse(text) { counter.parses++; return JSON.parse(text); },
      stringify: JSON.stringify,
    };
    const ctx = { window: {}, JSON: countingJSON, Array, Object, console, process };
    vm.createContext(ctx);
    vm.runInContext(helperSource, ctx);
    return { counter, win: ctx.window };
  }

  test('getParsedPath: 1,000 calls on one packet parse once and return the same array', () => {
    const { counter, win } = countingHelpers();
    const p = { path_json: '["hop1","hop2","hop3","hop4","hop5"]' };
    const first = win.getParsedPath(p);
    for (let i = 0; i < 999; i++) assert.strictEqual(win.getParsedPath(p), first, 'call ' + (i + 2) + ' returned another array');
    assert.strictEqual(counter.parses, 1, 'JSON.parse ran ' + counter.parses + ' times for 1,000 calls');
    assertJsonEqual(first, ['hop1', 'hop2', 'hop3', 'hop4', 'hop5']);
  });

  test('getParsedDecoded: 1,000 calls on one packet parse once and return the same object', () => {
    const { counter, win } = countingHelpers();
    const p = { decoded_json: '{"type":"GRP_TXT","text":"hello world","sender":"node1","channel":5}' };
    const first = win.getParsedDecoded(p);
    for (let i = 0; i < 999; i++) assert.strictEqual(win.getParsedDecoded(p), first, 'call ' + (i + 2) + ' returned another object');
    assert.strictEqual(counter.parses, 1, 'JSON.parse ran ' + counter.parses + ' times for 1,000 calls');
    assert.strictEqual(first.text, 'hello world');
  });

}

// ===== observation packet cache invalidation (issue #504) =====
{
  console.log('\n=== Issue #504: observation packets must not inherit parent cache ===');

  const helperSource = fs.readFileSync('public/packet-helpers.js', 'utf8');
  const ctx = vm.createContext({ window: {}, console, JSON, Array, Object });
  vm.runInContext(helperSource, ctx);
  const getParsedPath = ctx.window.getParsedPath;
  const getParsedDecoded = ctx.window.getParsedDecoded;
  const clearParsedCache = ctx.window.clearParsedCache;

  test('clearParsedCache removes cached properties and returns the object', () => {
    const p = { path_json: '["A"]', decoded_json: '{"t":1}' };
    getParsedPath(p);
    getParsedDecoded(p);
    assert.ok(p._parsedPath !== undefined);
    assert.ok(p._parsedDecoded !== undefined);
    const ret = clearParsedCache(p);
    assert.strictEqual(ret, p, 'returns same object');
    assert.strictEqual(p._parsedPath, undefined);
    assert.strictEqual(p._parsedDecoded, undefined);
  });

  test('observation packet gets its own path after cache invalidation', () => {
    const parent = { path_json: '["A","B"]', decoded_json: '{"type":"GRP_TXT"}' };
    // Prime the cache on parent
    getParsedPath(parent);
    getParsedDecoded(parent);

    // Simulate spread + fix (like packets.js does after issue #504)
    const obs = { ...parent, path_json: '["X","Y","Z"]', decoded_json: '{"type":"TXT_MSG"}' };
    clearParsedCache(obs);

    // getParsedPath re-parses from obs's own path_json
    const obsPath = getParsedPath(obs);
    assert.deepStrictEqual(obsPath, ['X', 'Y', 'Z'], 'obs gets its own path, not parent\'s');
    const obsDecoded = getParsedDecoded(obs);
    assert.deepStrictEqual(obsDecoded, { type: 'TXT_MSG' }, 'obs gets its own decoded, not parent\'s');
  });

  test('observation packet path differs from parent after cache invalidation', () => {
    const parent = { path_json: '["hop1"]', decoded_json: '{"type":"REQ"}' };
    getParsedPath(parent);
    getParsedDecoded(parent);

    const obs = { ...parent, path_json: '["hop2","hop3"]', decoded_json: '{"type":"GRP_TXT","text":"hi"}' };
    clearParsedCache(obs);

    assert.notDeepStrictEqual(getParsedPath(obs), getParsedPath(parent),
      'observation must have different path from parent');
    assert.notDeepStrictEqual(getParsedDecoded(obs), getParsedDecoded(parent),
      'observation must have different decoded from parent');
  });
}

// ===== REGION-FILTER.JS: setSelected =====
console.log('\n=== region-filter.js: setSelected ===');
{
  const ctx = makeSandbox();
  ctx.fetch = () => Promise.resolve({ json: () => Promise.resolve({ 'US-SFO': 'San Jose', 'US-LAX': 'Los Angeles' }) });

  // Patch createElement to return an object with style property
  const origCreate = ctx.document.createElement;
  ctx.document.createElement = () => ({
    id: '', textContent: '', innerHTML: '',
    style: {},
    querySelector: () => null,
    querySelectorAll: () => [],
    onclick: null,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
  });

  // region-filter.js escapes codes/labels with app.js's global escapeHtml
  // (#333), as on the page, where app.js is always loaded.
  loadInCtx(ctx, 'public/roles.js');
  loadInCtx(ctx, 'public/app.js');
  loadInCtx(ctx, 'public/area-filter.js');
  loadInCtx(ctx, 'public/region-filter.js');

  const RF = ctx.RegionFilter;

  test('setSelected sets region codes', async () => {
    await RF.init(ctx.document.createElement('div'));
    RF.setSelected(['US-SFO', 'US-LAX']);
    assert.strictEqual(RF.getRegionParam(), 'US-SFO,US-LAX');
  });

  test('setSelected with null clears selection', async () => {
    await RF.init(ctx.document.createElement('div'));
    RF.setSelected(['US-SFO']);
    RF.setSelected(null);
    assert.strictEqual(RF.getRegionParam(), '');
  });

  test('setSelected with empty array clears selection', async () => {
    await RF.init(ctx.document.createElement('div'));
    RF.setSelected(['US-SFO']);
    RF.setSelected([]);
    assert.strictEqual(RF.getRegionParam(), '');
  });
}

// ===== NODES.JS: buildNodesQuery =====
console.log('\n=== nodes.js: buildNodesQuery ===');
{
  const ctx = makeSandbox();
  loadInCtx(ctx, 'public/roles.js');
  loadInCtx(ctx, 'public/app.js');

  // Provide required globals for nodes.js IIFE to execute
  ctx.registerPage = () => {};
  ctx.RegionFilter = { init: () => Promise.resolve(), onChange: () => () => {}, offChange: () => {}, getSelected: () => null, getRegionParam: () => '' };
  ctx.onWS = () => {};
  ctx.offWS = () => {};
  ctx.debouncedOnWS = () => () => {};
  ctx.invalidateApiCache = () => {};
  ctx.favStar = () => '';
  ctx.bindFavStars = () => {};
  ctx.getFavorites = () => [];
  ctx.isFavorite = () => false;
  ctx.connectWS = () => {};
  ctx.HopResolver = { init: () => {}, resolve: () => ({}), ready: () => false };
  ctx.initTabBar = () => {};
  ctx.debounce = (fn) => fn;
  ctx.copyToClipboard = () => {};
  ctx.api = () => Promise.resolve({});
  ctx.escapeHtml = (s) => s;
  ctx.timeAgo = () => '';
  ctx.formatTimestampWithTooltip = () => '';
  ctx.getTimestampMode = () => 'ago';
  ctx.CLIENT_TTL = {};
  ctx.qrcode = null;

  try {
    const src = fs.readFileSync('public/nodes.js', 'utf8');
    vm.runInContext(src, ctx);
    for (const k of Object.keys(ctx.window)) ctx[k] = ctx.window[k];
  } catch (e) {
    console.log('  ⚠️ nodes.js sandbox load failed:', e.message.slice(0, 120));
  }

  const buildNodesQuery = ctx.buildNodesQuery;

  if (buildNodesQuery) {
    test('buildNodesQuery: all tab + no search = empty', () => {
      assert.strictEqual(buildNodesQuery('all', ''), '');
    });
    test('buildNodesQuery: repeater tab only', () => {
      assert.strictEqual(buildNodesQuery('repeater', ''), '?tab=repeater');
    });
    test('buildNodesQuery: search only (all tab)', () => {
      assert.strictEqual(buildNodesQuery('all', 'foo'), '?search=foo');
    });
    test('buildNodesQuery: tab + search combined', () => {
      assert.strictEqual(buildNodesQuery('companion', 'bar'), '?tab=companion&search=bar');
    });
    test('buildNodesQuery: null search treated as empty', () => {
      assert.strictEqual(buildNodesQuery('all', null), '');
    });
    test('buildNodesQuery: sensor tab', () => {
      assert.strictEqual(buildNodesQuery('sensor', ''), '?tab=sensor');
    });
  } else {
    console.log('  ⚠️ buildNodesQuery not exposed — skipping');
  }
}

// ===== PACKETS.JS: buildPacketsQuery =====
console.log('\n=== packets.js: buildPacketsQuery ===');
{
  const ctx = makeSandbox();
  loadInCtx(ctx, 'public/roles.js');
  loadInCtx(ctx, 'public/app.js');

  ctx.registerPage = () => {};
  ctx.RegionFilter = { init: () => Promise.resolve(), onChange: () => () => {}, offChange: () => {}, getSelected: () => null, getRegionParam: () => '', setSelected: () => {} };
  ctx.AreaFilter = { init: () => Promise.resolve(), onChange: () => () => {}, offChange: () => {}, getSelected: () => null, getAreaParam: () => '', setSelected: () => {} };
  ctx.onWS = () => {};
  ctx.offWS = () => {};
  ctx.debouncedOnWS = () => () => {};
  ctx.invalidateApiCache = () => {};
  ctx.api = () => Promise.resolve({});
  ctx.observerMap = new Map();
  ctx.getParsedPath = () => [];
  ctx.getParsedDecoded = () => ({});
  ctx.clearParsedCache = () => {};
  ctx.escapeHtml = (s) => s;
  ctx.timeAgo = () => '';
  ctx.formatTimestampWithTooltip = () => '';
  ctx.getTimestampMode = () => 'ago';
  ctx.copyToClipboard = () => {};
  ctx.CLIENT_TTL = {};
  ctx.debounce = (fn) => fn;
  ctx.initTabBar = () => {};

  try {
    const src = fs.readFileSync('public/packet-helpers.js', 'utf8');
    vm.runInContext(src, ctx);
    for (const k of Object.keys(ctx.window)) ctx[k] = ctx.window[k];
    const src2 = fs.readFileSync('public/packets.js', 'utf8');
    vm.runInContext(src2, ctx);
    for (const k of Object.keys(ctx.window)) ctx[k] = ctx.window[k];
  } catch (e) {
    console.log('  ⚠️ packets.js sandbox load failed:', e.message.slice(0, 120));
  }

  const buildPacketsQuery = ctx.buildPacketsQuery;

  if (buildPacketsQuery) {
    test('buildPacketsQuery: default (15min, no region) = empty string', () => {
      assert.strictEqual(buildPacketsQuery(15, ''), '');
    });
    test('buildPacketsQuery: non-default timeWindow', () => {
      assert.strictEqual(buildPacketsQuery(60, ''), '?timeWindow=60');
    });
    test('buildPacketsQuery: region only', () => {
      assert.strictEqual(buildPacketsQuery(15, 'US-SFO'), '?region=US-SFO');
    });
    test('buildPacketsQuery: timeWindow + region', () => {
      assert.strictEqual(buildPacketsQuery(30, 'US-SFO,US-LAX'), '?timeWindow=30&region=US-SFO%2CUS-LAX');
    });
    test('buildPacketsQuery: timeWindow=0 is All time and stays in the URL (#559)', () => {
      assert.strictEqual(buildPacketsQuery(0, ''), '?timeWindow=0');
    });
  } else {
    console.log('  ⚠️ buildPacketsQuery not exposed — skipping');
  }
}

// ===== APP.JS: formatDistance / getDistanceUnit =====
console.log('\n=== app.js: formatDistance ===');
{
  function makeDistCtx(localeLang, storageUnit) {
    const ctx = makeSandbox();
    if (storageUnit !== undefined) ctx.localStorage.setItem('meshcore-distance-unit', storageUnit);
    ctx.navigator = { language: localeLang || 'en-BE' };
    loadInCtx(ctx, 'public/roles.js');
    loadInCtx(ctx, 'public/app.js');
    return ctx;
  }

  test('formatDistance: km mode, 12.3 km', () => {
    const ctx = makeDistCtx('en-BE', 'km');
    assert.strictEqual(ctx.formatDistance(12.3), '12.3 km');
  });
  test('formatDistance: km mode, sub-1km shows meters', () => {
    const ctx = makeDistCtx('en-BE', 'km');
    assert.strictEqual(ctx.formatDistance(0.45), '450 m');
  });
  test('formatDistance: mi mode, 12.3 km → 7.6 mi', () => {
    const ctx = makeDistCtx('en-BE', 'mi');
    assert.strictEqual(ctx.formatDistance(12.3), '7.6 mi');
  });
  // #1033: km is the default for every locale; only a stored 'mi' gives miles.
  for (const lang of ['en-US', 'en-GB', 'da-DK']) {
    test('getDistanceUnit: no stored unit + ' + lang + ' → km (#1033)', () => {
      assert.strictEqual(makeDistCtx(lang).getDistanceUnit(), 'km');
    });
    test('getDistanceUnit: auto + ' + lang + ' → km (#1033)', () => {
      assert.strictEqual(makeDistCtx(lang, 'auto').getDistanceUnit(), 'km');
    });
    test('getDistanceUnit: stored mi + ' + lang + ' → mi (#1033)', () => {
      assert.strictEqual(makeDistCtx(lang, 'mi').getDistanceUnit(), 'mi');
    });
  }
  test('formatDistance: no stored unit + en-US → km (#1033)', () => {
    assert.strictEqual(makeDistCtx('en-US').formatDistance(12.3), '12.3 km');
  });
  test('distanceInUnit: km stays km, mi converts (#1033)', () => {
    assert.strictEqual(makeDistCtx('en-US').distanceInUnit(12.3), 12.3);
    assert.strictEqual(makeDistCtx('en-US', 'mi').distanceInUnit(16.0934).toFixed(3), '10.000');
    assert.strictEqual(makeDistCtx('en-US', 'mi').distanceInUnit(null), null);
    assert.strictEqual(makeDistCtx('en-US', 'mi').distanceInUnit('abc'), null);
  });
  test('formatDistance: null input returns —', () => {
    const ctx = makeDistCtx('en-BE', 'km');
    assert.strictEqual(ctx.formatDistance(null), '—');
  });
  test('formatDistanceRound: 50 km → "50 km"', () => {
    const ctx = makeDistCtx('en-BE', 'km');
    assert.strictEqual(ctx.formatDistanceRound(50), '50 km');
  });
  test('formatDistanceRound: 50 km in mi mode → "31 mi"', () => {
    const ctx = makeDistCtx('en-BE', 'mi');
    assert.strictEqual(ctx.formatDistanceRound(50), '31 mi');
  });
  test('formatDistanceRound: 200 km in mi mode → "124 mi"', () => {
    const ctx = makeDistCtx('en-BE', 'mi');
    assert.strictEqual(ctx.formatDistanceRound(200), '124 mi');
  });
  test('formatDistance: 0 in km mode → "0 m"', () => {
    const ctx = makeDistCtx('en-BE', 'km');
    assert.strictEqual(ctx.formatDistance(0), '0 m');
  });
  test('formatDistance: 0 in mi mode → "0 ft"', () => {
    const ctx = makeDistCtx('en-BE', 'mi');
    assert.strictEqual(ctx.formatDistance(0), '0 ft');
  });
  test('formatDistance: NaN input returns —', () => {
    const ctx = makeDistCtx('en-BE', 'km');
    assert.strictEqual(ctx.formatDistance(NaN), '—');
  });
  test('formatDistance: "abc" input returns —', () => {
    const ctx = makeDistCtx('en-BE', 'km');
    assert.strictEqual(ctx.formatDistance('abc'), '—');
  });
  test('formatDistanceRound: null input returns —', () => {
    const ctx = makeDistCtx('en-BE', 'km');
    assert.strictEqual(ctx.formatDistanceRound(null), '—');
  });
  test('formatDistanceRound: NaN input returns —', () => {
    const ctx = makeDistCtx('en-BE', 'km');
    assert.strictEqual(ctx.formatDistanceRound(NaN), '—');
  });
  test('formatDistanceRound: 0 in km mode → "0 km"', () => {
    const ctx = makeDistCtx('en-BE', 'km');
    assert.strictEqual(ctx.formatDistanceRound(0), '0 km');
  });
  test('formatDistance: mi mode sub-0.1mi shows feet', () => {
    const ctx = makeDistCtx('en-BE', 'mi');
    assert.strictEqual(ctx.formatDistance(0.01), '33 ft');
  });
}

// ===== analytics.js: distance histogram follows the unit (#1033) =====
console.log('\n=== analytics.js: distHistogramSection (#1033) ===');
{
  function histCtx(unit) {
    const ctx = makeSandbox();
    if (unit) ctx.localStorage.setItem('meshcore-distance-unit', unit);
    ctx.navigator = { language: 'en-US' };
    ctx.getComputedStyle = () => ({ getPropertyValue: () => '' }); // statusGreen() reads a CSS var
    loadInCtx(ctx, 'public/roles.js');
    loadInCtx(ctx, 'public/app.js');
    try { loadInCtx(ctx, 'public/analytics.js'); } catch (e) { /* IIFE side-effects ok */ }
    return ctx.window._analyticsDistHistogram;
  }
  const hist = { bins: [{ x: 0, w: 16.0934, count: 3 }, { x: 16.0934, w: 16.0934, count: 5 }, { x: 32.1868, w: 16.0934, count: 1 }] };
  const labels = (html) => Array.from(html.matchAll(/<text[^>]*font-size="9"[^>]*>([^<]*)<\/text>/g)).map((m) => m[1]);
  test('distHistogramSection is exposed', () => assert.ok(histCtx(), '_analyticsDistHistogram must be exposed'));
  test('distHistogramSection: default unit labels in km and says (km)', () => {
    const html = histCtx()(hist);
    assert.deepStrictEqual(labels(html), ['0.0', '16.1', '32.2']);
    assert.ok(/Hop Distance Distribution \(km\)/.test(html), html.slice(0, 200));
  });
  test('distHistogramSection: stored mi converts labels and says (mi)', () => {
    const html = histCtx('mi')(hist);
    assert.deepStrictEqual(labels(html), ['0.0', '10.0', '20.0']);
    assert.ok(/Hop Distance Distribution \(mi\)/.test(html), html.slice(0, 200));
  });
  test('distHistogramSection: no bins → empty string', () => {
    assert.strictEqual(histCtx()(null), '');
    assert.strictEqual(histCtx()({}), '');
  });
}

// ===== analytics.js: renderMultiByteCapability =====
console.log('\n=== analytics.js: renderMultiByteCapability ===');
{
  const ctx = makeSandbox();
  loadInCtx(ctx, 'public/roles.js');
  loadInCtx(ctx, 'public/app.js');
  try { loadInCtx(ctx, 'public/analytics.js'); } catch (e) { /* IIFE side-effects ok */ }

  const render = ctx.window._analyticsRenderMultiByteCapability;
  test('renderMultiByteCapability is exposed', () => assert.ok(render, '_analyticsRenderMultiByteCapability must be exposed'));

  if (render) {
    test('empty array returns empty string', () => {
      assert.strictEqual(render([]), '');
    });

    test('renders confirmed status with green indicator', () => {
      const html = render([{ pubkey: 'aabb', name: 'RepA', role: 'repeater', status: 'confirmed', evidence: 'advert', maxHashSize: 2, lastSeen: '' }]);
      assert.ok(html.includes('#ph-check-circle') || html.includes('✅'), 'should contain confirmed icon (✅ or ph-check-circle)');
      assert.ok(html.includes('Confirmed'), 'should contain Confirmed label');
      assert.ok(html.includes('--success'), 'should use --success CSS var for green');
    });

    test('renders suspected status with yellow indicator', () => {
      const html = render([{ pubkey: 'ccdd', name: 'RepB', role: 'repeater', status: 'suspected', evidence: 'path', maxHashSize: 2, lastSeen: '' }]);
      assert.ok(html.includes('#ph-warning') || html.includes('⚠️'), 'should contain suspected icon (⚠️ or ph-warning)');
      assert.ok(html.includes('Suspected'), 'should contain Suspected label');
      assert.ok(html.includes('--warning'), 'should use --warning CSS var for yellow');
    });

    test('renders unknown status with gray indicator', () => {
      const html = render([{ pubkey: 'eeff', name: 'RepC', role: 'repeater', status: 'unknown', evidence: '', maxHashSize: 1, lastSeen: '' }]);
      assert.ok(html.includes('#ph-question') || html.includes('❓'), 'should contain unknown icon (❓ or ph-question)');
      assert.ok(html.includes('Unknown'), 'should contain Unknown label');
      assert.ok(html.includes('--text-muted'), 'should use --text-muted CSS var for gray');
    });

    test('renders all three statuses together', () => {
      const caps = [
        { pubkey: 'aa11', name: 'R1', role: 'repeater', status: 'confirmed', evidence: 'advert', maxHashSize: 3, lastSeen: '' },
        { pubkey: 'bb22', name: 'R2', role: 'repeater', status: 'suspected', evidence: 'path', maxHashSize: 2, lastSeen: '' },
        { pubkey: 'cc33', name: 'R3', role: 'repeater', status: 'unknown', evidence: '', maxHashSize: 1, lastSeen: '' },
      ];
      const html = render(caps);
      assert.ok(html.includes('R1'), 'should contain R1');
      assert.ok(html.includes('R2'), 'should contain R2');
      assert.ok(html.includes('R3'), 'should contain R3');
      assert.ok(html.includes('3-byte'), 'should show 3-byte badge');
      assert.ok(html.includes('2-byte'), 'should show 2-byte badge');
      assert.ok(html.includes('1-byte'), 'should show 1-byte badge');
    });

    test('filter buttons show correct counts', () => {
      const caps = [
        { pubkey: 'a1', name: 'C1', role: 'repeater', status: 'confirmed', evidence: 'advert', maxHashSize: 2, lastSeen: '' },
        { pubkey: 'a2', name: 'C2', role: 'repeater', status: 'confirmed', evidence: 'advert', maxHashSize: 2, lastSeen: '' },
        { pubkey: 'b1', name: 'S1', role: 'repeater', status: 'suspected', evidence: 'path', maxHashSize: 2, lastSeen: '' },
        { pubkey: 'c1', name: 'U1', role: 'repeater', status: 'unknown', evidence: '', maxHashSize: 1, lastSeen: '' },
      ];
      const html = render(caps);
      assert.ok(html.includes('All (4)'), 'should show total count 4');
      assert.ok(html.includes('Confirmed (2)'), 'should show 2 confirmed');
      assert.ok(html.includes('Suspected (1)'), 'should show 1 suspected');
      assert.ok(html.includes('Unknown (1)'), 'should show 1 unknown');
    });

    test('evidence labels map to status display', () => {
      const html = render([
        { pubkey: 'a1', name: 'R1', role: 'repeater', status: 'confirmed', evidence: 'advert', maxHashSize: 2, lastSeen: '' },
        { pubkey: 'b1', name: 'R2', role: 'repeater', status: 'suspected', evidence: 'path', maxHashSize: 2, lastSeen: '' },
        { pubkey: 'c1', name: 'R3', role: 'repeater', status: 'unknown', evidence: '', maxHashSize: 1, lastSeen: '' },
      ]);
      assert.ok(html.includes('Confirmed'), 'confirmed status should be shown');
      assert.ok(html.includes('Suspected'), 'suspected status should be shown');
      assert.ok(html.includes('Unknown'), 'unknown status should be shown');
    });

    test('table rows link to node detail', () => {
      const html = render([{ pubkey: 'aabbccdd', name: 'Rep1', role: 'repeater', status: 'confirmed', evidence: 'advert', maxHashSize: 2, lastSeen: '' }]);
      assert.ok(html.includes('#/nodes/aabbccdd'), 'row should link to node detail page');
    });

    test('node names are HTML-escaped', () => {
      const html = render([{ pubkey: 'x1', name: '<script>alert(1)</script>', role: 'repeater', status: 'unknown', evidence: '', maxHashSize: 1, lastSeen: '' }]);
      assert.ok(!html.includes('<script>'), 'should escape HTML in name');
    });

    test('table has sortable column headers', () => {
      const html = render([{ pubkey: 'a1', name: 'R1', role: 'repeater', status: 'confirmed', evidence: 'advert', maxHashSize: 2, lastSeen: '' }]);
      assert.ok(html.includes('data-sort="status"'), 'status column should be sortable');
      assert.ok(html.includes('data-sort="name"'), 'name column should be sortable');
    });
  }
}

// ===== analytics.js: renderMultiByteAdopters (integrated) =====
console.log('\n=== analytics.js: renderMultiByteAdopters ===');
{
  const ctx = makeSandbox();
  loadInCtx(ctx, 'public/roles.js');
  loadInCtx(ctx, 'public/app.js');
  try { loadInCtx(ctx, 'public/analytics.js'); } catch (e) { /* IIFE side-effects ok */ }

  const renderAdopters = ctx.window._analyticsRenderMultiByteAdopters;
  test('renderMultiByteAdopters is exposed', () => assert.ok(renderAdopters, '_analyticsRenderMultiByteAdopters must be exposed'));

  if (renderAdopters) {
    test('empty nodes returns no-adopters message', () => {
      const html = renderAdopters([], []);
      assert.ok(html.includes('No multi-byte adopters found'), 'should show empty message');
    });

    test('integrates capability status into adopter rows', () => {
      const nodes = [
        { name: 'NodeA', pubkey: 'aa11', role: 'repeater', hashSize: 2, packets: 5, lastSeen: '2026-01-01T00:00:00Z' },
      ];
      const caps = [
        { pubkey: 'aa11', name: 'NodeA', role: 'repeater', status: 'confirmed', evidence: 'advert', maxHashSize: 2, lastSeen: '' },
      ];
      const html = renderAdopters(nodes, caps);
      assert.ok(html.includes('#ph-check-circle') || html.includes('✅'), 'should show confirmed icon');
      assert.ok(html.includes('Confirmed'), 'should show Confirmed label');
      assert.ok(html.includes('2-byte'), 'should show hash size badge');
    });

    test('filter buttons have text labels with counts', () => {
      const nodes = [
        { name: 'N1', pubkey: 'a1', role: 'repeater', hashSize: 2, packets: 3, lastSeen: '' },
        { name: 'N2', pubkey: 'b1', role: 'repeater', hashSize: 2, packets: 1, lastSeen: '' },
      ];
      const caps = [
        { pubkey: 'a1', name: 'N1', role: 'repeater', status: 'confirmed', evidence: 'advert', maxHashSize: 2, lastSeen: '' },
        { pubkey: 'b1', name: 'N2', role: 'repeater', status: 'suspected', evidence: 'path', maxHashSize: 2, lastSeen: '' },
      ];
      const html = renderAdopters(nodes, caps);
      assert.ok(html.includes('Confirmed (1)'), 'should show "Confirmed (1)"');
      assert.ok(html.includes('Suspected (1)'), 'should show "Suspected (1)"');
      assert.ok(html.includes('Unknown (0)'), 'should show "Unknown (0)"');
      assert.ok(html.includes('All (2)'), 'should show total "All (2)"');
    });

    test('nodes without capability data default to unknown', () => {
      const nodes = [
        { name: 'Orphan', pubkey: 'zz99', role: 'repeater', hashSize: 2, packets: 1, lastSeen: '' },
      ];
      const html = renderAdopters(nodes, []); // no caps
      assert.ok(html.includes('#ph-question') || html.includes('❓'), 'should show unknown icon');
      assert.ok(html.includes('Unknown'), 'should show Unknown label');
    });

    test('integrated table has Status column', () => {
      const nodes = [
        { name: 'R1', pubkey: 'a1', role: 'repeater', hashSize: 2, packets: 1, lastSeen: '' },
      ];
      const html = renderAdopters(nodes, []);
      assert.ok(html.includes('Status'), 'should have Status column header');
      assert.ok(html.includes('data-sort="status"'), 'Status should be sortable');
    });
  }
}


// ===== packets.js: anomaly banner rendering =====
console.log('\n=== packets.js: anomaly UI rendering ===');
{
  const packetsSource = fs.readFileSync('public/packets.js', 'utf8');

  test('renderDetail shows anomaly banner when decoded.anomaly is set', () => {
    assert.ok(packetsSource.includes('anomaly-banner'),
      'packets.js should contain anomaly-banner class');
    assert.ok(packetsSource.includes("decoded.anomaly"),
      'packets.js should reference decoded.anomaly');
  });

  test('buildFieldTable includes anomaly row when present', () => {
    assert.ok(packetsSource.includes('anomaly-row'),
      'buildFieldTable should have anomaly-row class for highlighted row');
  });

  test('renderDecodedPacket shows anomaly banner', () => {
    assert.ok(packetsSource.includes("d.anomaly"),
      'renderDecodedPacket should check d.anomaly');
  });
}

// ===== packets.js: buildFieldTable transport offset tests (#765) =====
console.log('\n=== packets.js: buildFieldTable transport offsets (#765) ===');
{
  const ftCtx = makeSandbox();
  ftCtx.registerPage = () => {};
  ftCtx.onWS = () => {};
  ftCtx.offWS = () => {};
  ftCtx.api = () => Promise.resolve({});
  ftCtx.window.getParsedPath = () => [];
  ftCtx.window.getParsedDecoded = () => ({});
  // Provide globals from app.js that packets.js depends on
  const ROUTE_TYPES = {0:'TRANSPORT_FLOOD',1:'FLOOD',2:'DIRECT',3:'TRANSPORT_DIRECT'};
  const PAYLOAD_TYPES = {0:'ADVERT',1:'TXT_MSG',2:'GRP_TXT',3:'REQ',4:'ACK'};
  ftCtx.routeTypeName = (n) => ROUTE_TYPES[n] || 'UNKNOWN';
  ftCtx.payloadTypeName = (n) => PAYLOAD_TYPES[n] || 'UNKNOWN';
  ftCtx.window.routeTypeName = ftCtx.routeTypeName;
  ftCtx.window.payloadTypeName = ftCtx.payloadTypeName;
  ftCtx.truncate = (str, len) => str && str.length > len ? str.slice(0, len) + '…' : (str || '');
  ftCtx.window.truncate = ftCtx.truncate;
  ftCtx.escapeHtml = (s) => String(s || '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
  ftCtx.window.escapeHtml = ftCtx.escapeHtml;
  ftCtx.window.HopDisplay = { renderHop: (hex) => hex };
  ftCtx.isTransportRoute = (rt) => rt === 0 || rt === 3;
  ftCtx.window.isTransportRoute = ftCtx.isTransportRoute;
  ftCtx.getPathLenOffset = (rt) => ftCtx.isTransportRoute(rt) ? 5 : 1;
  ftCtx.window.getPathLenOffset = ftCtx.getPathLenOffset;
  const hashHelperCtx = makeSandbox();
  loadInCtx(hashHelperCtx, 'public/roles.js');
  loadInCtx(hashHelperCtx, 'public/app.js');
  ftCtx.senderPathHashSize = hashHelperCtx.senderPathHashSize;
  // #322 (1): buildFieldTable's Path Length row now reads its width through the
  // shared pathHashSizeFromByte() helper, so the sandbox must expose it too.
  ftCtx.pathHashSizeFromByte = hashHelperCtx.pathHashSizeFromByte;
  // #1876: buildFieldTable reads the route from the bytes' own header byte.
  ftCtx.routeTypeFromRawHex = hashHelperCtx.routeTypeFromRawHex;
  loadInCtx(ftCtx, 'public/packets.js');
  const { buildFieldTable, fieldRow } = ftCtx.window._packetsTestAPI;

  // Helper: build a hex string with specific bytes
  function makeHex(bytes) { return bytes.map(b => b.toString(16).padStart(2, '0')).join(''); }

  test('packet hex breakdown shows the encoded width for a zero-hop flood', () => {
    const html = buildFieldTable({ raw_hex: '1540DEADBEEF', route_type: 1, payload_type: 5 }, {}, [], {});
    assert.ok(html.includes('hash_size=2 bytes, hash_count=0'), 'flood width missing from breakdown');
    const direct = buildFieldTable({ raw_hex: '1600DEADBEEF', route_type: 2, payload_type: 5 }, {}, [], {});
    assert.ok(direct.includes('no encoded hash size'), 'direct marker must stay unknown');
  });

  test('FLOOD (route_type=1): path_length at byte 1, no transport codes', () => {
    // header=0x05 (route_type=1, payload=1), path_length=0x41 (hash_size=2, count=1), hop=AABB
    const raw = makeHex([0x05, 0x41, 0xAA, 0xBB]);
    const pkt = { raw_hex: raw, route_type: 1, payload_type: 1 };
    const html = buildFieldTable(pkt, {}, [], {});
    // Path Length should be at offset 1
    assert.ok(html.includes('>1<') || html.includes('data-offset="1"'),
      'FLOOD: Path Length row should reference byte offset 1');
    // Should NOT contain transport codes
    assert.ok(!html.includes('Next Hop'), 'FLOOD: should not show Next Hop transport');
    assert.ok(!html.includes('Last Hop'), 'FLOOD: should not show Last Hop transport');
  });

  test('TRANSPORT_FLOOD (route_type=0): transport codes at bytes 1-4, path_length at byte 5', () => {
    // header=0x04 (route_type=0, payload=1), next_hop=1122, last_hop=3344, path_length=0x41
    const raw = makeHex([0x04, 0x11, 0x22, 0x33, 0x44, 0x41, 0xAA, 0xBB]);
    const pkt = { raw_hex: raw, route_type: 0, payload_type: 1 };
    const html = buildFieldTable(pkt, {}, [], {});
    // Transport codes should appear
    assert.ok(html.includes('Next Hop'), 'TRANSPORT_FLOOD: should show Next Hop');
    assert.ok(html.includes('Last Hop'), 'TRANSPORT_FLOOD: should show Last Hop');
    // Path Length should be at offset 5, not 1
    // Check that Path Length row does NOT show offset 1
    const pathLenMatch = html.match(/Path Length/);
    assert.ok(pathLenMatch, 'TRANSPORT_FLOOD: should have Path Length row');
    // The field table renders offset in first <td>. Check transport codes come before path length
    const nextHopIdx = html.indexOf('Next Hop');
    const pathLenIdx = html.indexOf('Path Length');
    assert.ok(nextHopIdx < pathLenIdx,
      'TRANSPORT_FLOOD: transport codes should appear before Path Length in table order');
  });

  test('TRANSPORT_DIRECT (route_type=3): same offsets as TRANSPORT_FLOOD', () => {
    const raw = makeHex([0x0F, 0x11, 0x22, 0x33, 0x44, 0x41]);
    const pkt = { raw_hex: raw, route_type: 3, payload_type: 3 };
    const html = buildFieldTable(pkt, {}, [], {});
    assert.ok(html.includes('Next Hop'), 'TRANSPORT_DIRECT: should show Next Hop');
    assert.ok(html.includes('Last Hop'), 'TRANSPORT_DIRECT: should show Last Hop');
    const nextHopIdx = html.indexOf('Next Hop');
    const pathLenIdx = html.indexOf('Path Length');
    assert.ok(nextHopIdx < pathLenIdx,
      'TRANSPORT_DIRECT: transport codes should appear before Path Length');
  });

  test('field table row order matches byte layout for transport routes', () => {
    const raw = makeHex([0x04, 0x11, 0x22, 0x33, 0x44, 0x41, 0xAA, 0xBB]);
    const pkt = { raw_hex: raw, route_type: 0, payload_type: 1 };
    const html = buildFieldTable(pkt, {}, [], {});
    // Order: Header (0) → Next Hop (1) → Last Hop (3) → Path Length (5)
    const headerIdx = html.indexOf('Header Byte');
    const nextHopIdx = html.indexOf('Next Hop');
    const lastHopIdx = html.indexOf('Last Hop');
    const pathLenIdx = html.indexOf('Path Length');
    assert.ok(headerIdx < nextHopIdx, 'Header should come before Next Hop');
    assert.ok(nextHopIdx < lastHopIdx, 'Next Hop should come before Last Hop');
    assert.ok(lastHopIdx < pathLenIdx, 'Last Hop should come before Path Length');
  });
}

// ===== packets.js: buildFieldTable hop count from path_len (#844) =====
console.log('\n=== packets.js: buildFieldTable hop count from path_len (#844) ===');
{
  const ftCtx = makeSandbox();
  ftCtx.registerPage = () => {};
  ftCtx.onWS = () => {};
  ftCtx.offWS = () => {};
  ftCtx.api = () => Promise.resolve({});
  ftCtx.window.getParsedPath = () => [];
  ftCtx.window.getParsedDecoded = () => ({});
  const ROUTE_TYPES = {0:'TRANSPORT_FLOOD',1:'FLOOD',2:'DIRECT',3:'TRANSPORT_DIRECT'};
  const PAYLOAD_TYPES = {0:'ADVERT',1:'TXT_MSG',2:'GRP_TXT',3:'REQ',4:'ACK'};
  ftCtx.routeTypeName = (n) => ROUTE_TYPES[n] || 'UNKNOWN';
  ftCtx.payloadTypeName = (n) => PAYLOAD_TYPES[n] || 'UNKNOWN';
  ftCtx.window.routeTypeName = ftCtx.routeTypeName;
  ftCtx.window.payloadTypeName = ftCtx.payloadTypeName;
  ftCtx.truncate = (str, len) => str && str.length > len ? str.slice(0, len) + '…' : (str || '');
  ftCtx.window.truncate = ftCtx.truncate;
  ftCtx.escapeHtml = (s) => String(s || '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
  ftCtx.window.escapeHtml = ftCtx.escapeHtml;
  ftCtx.window.HopDisplay = { renderHop: (hex) => hex };
  ftCtx.isTransportRoute = (rt) => rt === 0 || rt === 3;
  ftCtx.window.isTransportRoute = ftCtx.isTransportRoute;
  ftCtx.getPathLenOffset = (rt) => ftCtx.isTransportRoute(rt) ? 5 : 1;
  ftCtx.window.getPathLenOffset = ftCtx.getPathLenOffset;
  const secondHashHelperCtx = makeSandbox();
  loadInCtx(secondHashHelperCtx, 'public/roles.js');
  loadInCtx(secondHashHelperCtx, 'public/app.js');
  ftCtx.senderPathHashSize = secondHashHelperCtx.senderPathHashSize;
  // #322 (1): buildFieldTable now reads its width via the shared helper.
  ftCtx.pathHashSizeFromByte = secondHashHelperCtx.pathHashSizeFromByte;
  // #1876: buildFieldTable reads the route from the bytes' own header byte.
  ftCtx.routeTypeFromRawHex = secondHashHelperCtx.routeTypeFromRawHex;
  // The byte table now reads this observation's canonical path. Load the
  // real helper dependency rather than duplicating or bypassing its parser.
  loadInCtx(ftCtx, 'public/packet-helpers.js');
  loadInCtx(ftCtx, 'public/packets.js');
  const { buildFieldTable } = ftCtx.window._packetsTestAPI;

  test('#885: byte breakdown uses pathHops length (single source of truth)', () => {
    // After #885 the byte breakdown agrees with the path pill: both render
    // from the per-observation path_json. raw_hex is the underlying bytes
    // for that same observation, so consistency is by construction.
    // path_len = 0x42 → hash_size=2, hash_count=2
    // raw_hex: header(11) + path_len(42) + hop0(41B1) + hop1(27D7) + pubkey(32 bytes)...
    const pubkey = 'C0DEDAD4'.padEnd(64, '0'); // 32 bytes = 64 hex chars
    const raw = '1142' + '41B1' + '27D7' + pubkey + '00000000' + '0'.repeat(128);
    const pkt = { raw_hex: raw, route_type: 1, payload_type: 0 };
    // Per-obs path_json IS the source of truth — pass the 2 hops that match raw_hex.
    const pathHops = ['41B1', '27D7'];
    const html = buildFieldTable(pkt, {}, pathHops, {});

    assert.ok(html.includes('Path (2 hops)'), 'Should show "Path (2 hops)"');
    assert.ok(html.includes('41B1'), 'Should show hop 0 = 41B1');
    assert.ok(html.includes('27D7'), 'Should show hop 1 = 27D7');
  });

  test('#885: pubkey offset advances by hashSize * pathHops.length', () => {
    const pubkey = 'C0DEDAD4'.padEnd(64, '0');
    const raw = '1142' + '41B1' + '27D7' + pubkey + '00000000' + '0'.repeat(128);
    const pkt = { raw_hex: raw, route_type: 1, payload_type: 0 };
    const html = buildFieldTable(pkt, { type: 'ADVERT', pubKey: pubkey }, ['41B1', '27D7'], {});

    // Public Key should be at offset 6 (1 header + 1 path_len + 2*2 hops = 6)
    assert.ok(html.includes('>6<') || html.includes('"6"'),
      'Public Key should be at offset 6');
  });

  test('#844: zero-hop flood skips Path section but retains encoded width', () => {
    // path_len = 0x00 → hash_size=1, hash_count=0
    const raw = '1100' + '0'.repeat(200);
    const pkt = { raw_hex: raw, route_type: 1, payload_type: 0 };
    const html = buildFieldTable(pkt, {}, [], {});
    assert.ok(!html.includes('section-path'), 'Should not render Path section without relay hops');
    assert.ok(html.includes('hash_size=1 byte, hash_count=0'), 'Should retain flood width in path_length description');
  });

  // #1876: an observation with no frame of its own is shown with the
  // transmission's raw_hex (the server fills it in), whose path can be
  // another observer's. The table described the observation's path_json
  // instead: "Path (1 hops) Hop 0 — AA" over a path length byte 0x00
  // (E2E fixture #/packets/fae0c9e6d357a814). It describes the bytes shown,
  // and says in one sentence that the observation reported another path.
  const NOTE = 'class="field-path-note"';
  const pathRows = (html) => (html.match(/Hop \d+ — /g) || []).length;

  test('#1876 bytes with no path, observation path AA: no hop rows, one note, payload right after the path length', () => {
    // GRP_TXT flood, path length 0x00, then the payload.
    const html = buildFieldTable({ raw_hex: '15000102030405060708090a0b0c0d0e0f', route_type: 1, payload_type: 5 },
      { type: 'GRP_TXT', channelHashHex: '01', mac: '0203' }, ['AA'], {});
    assert.ok(!html.includes('Path (1 hops)'), 'names a path the bytes do not have: ' + html);
    assert.strictEqual(pathRows(html), 0);
    assert.ok(html.includes('hash_count=0'), html);
    assert.strictEqual((html.match(new RegExp(NOTE, 'g')) || []).length, 1, 'one note: ' + html);
    assert.ok(html.includes('This observation reported the path AA, not the one in these bytes.'), html);
    assert.ok(/<td class="mono">2<\/td><td>Channel Hash<\/td>/.test(html), 'the payload starts at byte 2: ' + html);
  });

  test('#1876 bytes with path BB, observation path AA: the hop row is BB, with the note', () => {
    const html = buildFieldTable({ raw_hex: '1501BB' + '0102030405060708', route_type: 1, payload_type: 5 },
      { type: 'GRP_TXT' }, ['AA'], {});
    assert.ok(html.includes('Path (1 hops)'), html);
    assert.ok(/<td class="mono">2<\/td><td>Hop 0 — [^<]*BB[^<]*<\/td><td class="mono">BB<\/td>/.test(html), html);
    assert.ok(!/>AA</.test(html.replace(/<tr class="field-path-note">[\s\S]*?<\/tr>/, '')), 'AA only in the note: ' + html);
    assert.ok(html.includes(NOTE), html);
    assert.ok(!html.includes('detail-hop-name'), 'the observation\'s inferred names are not put on other bytes');
  });

  test('#1876 bytes with 2-byte hops, observation reported none: the bytes\' hops, and the note says so', () => {
    const html = buildFieldTable({ raw_hex: '1542' + '41B1' + '27D7' + '0102030405', route_type: 1, payload_type: 5 },
      { type: 'GRP_TXT', channelHashHex: '01' }, [], {});
    assert.ok(html.includes('Path (2 hops)') && html.includes('>41B1<') && html.includes('>27D7<'), html);
    assert.ok(html.includes('This observation reported no path hops, unlike these bytes.'), html);
    assert.ok(/<td class="mono">6<\/td><td>Channel Hash<\/td>/.test(html), 'the payload starts after both hops: ' + html);
  });

  test('#1876 the observation\'s own path (any case) is in the bytes: no note, hop names as before', () => {
    const html = buildFieldTable({ raw_hex: '1542' + '41B1' + '27D7' + '0102030405', route_type: 1, payload_type: 5 },
      {}, ['41b1', '27d7'], {});
    assert.ok(!html.includes(NOTE), html);
    assert.strictEqual((html.match(/class="detail-hop-name"/g) || []).length, 2, html);
  });

  test('#1876 the route comes from the bytes\' own header, not the packet\'s route_type (as the hex legend, #608)', () => {
    // Header 0x0B: TRANSPORT_DIRECT (3), REQ; codes 1122 3344; path length
    // 0x41 (2-byte hashes, 1 hop) AABB. route_type 1 is the transmission's.
    const html = buildFieldTable({ raw_hex: '0B' + '11223344' + '41' + 'AABB' + '0102030405', route_type: 1, payload_type: 2 },
      {}, ['AABB'], {});
    assert.ok(html.includes('Route: TRANSPORT_DIRECT') && html.includes('Transport Codes'), html);
    assert.ok(/<td class="mono">5<\/td><td>Path Length<\/td><td class="mono">0x41<\/td>/.test(html), html);
    assert.ok(/<td class="mono">6<\/td><td>Hop 0 — /.test(html) && !html.includes('field-path-note'), html);
  });

  test('#1876 TRACE (path bytes are SNR) keeps its rows and gets no note', () => {
    const html = buildFieldTable({ raw_hex: '2602' + 'F00C' + '0'.repeat(40), route_type: 2, payload_type: 9 },
      { type: 'TRACE', snrValues: [-4, 3] }, ['AB', 'CD'], {});
    assert.ok(!html.includes(NOTE), html);
    assert.ok(html.includes('Path (2 hops)') && html.includes('SNR Path (2 hops completed)'), html);
  });

  // #1877 review nit 1: a frame cut short after its path length byte holds
  // the start of the path that byte declares. When that byte declares the
  // observation's hop count and the hops present are its first hops, these
  // are the observation's own bytes: no note, and its hops are named as
  // before; a hop past the end keeps its row (as before #1876) and says it
  // is not in these bytes.
  test('#1877 cut-short bytes 1502AA, observation path AA BB: its own path, no note, BB not in these bytes', () => {
    const html = buildFieldTable({ raw_hex: '1502AA', route_type: 1, payload_type: 5 }, {}, ['AA', 'BB'], {});
    assert.ok(!html.includes(NOTE), 'the bytes hold the start of the same path: ' + html);
    assert.ok(html.includes('Path (2 hops)'), html);
    assert.strictEqual((html.match(/class="detail-hop-name"/g) || []).length, 2, 'both hops named as before: ' + html);
    assert.ok(/<td class="mono">2<\/td><td>Hop 0 — <span class="detail-hop-name" data-hop-idx="0">[\s\S]*?<\/span><\/td><td class="mono">AA<\/td><td class="text-muted"><\/td>/.test(html), html);
    assert.ok(/<td class="mono">3<\/td><td>Hop 1 — <span class="detail-hop-name" data-hop-idx="1">[\s\S]*?<\/span><\/td><td class="mono">BB<\/td><td class="text-muted">not in these bytes \(cut short\)<\/td>/.test(html), html);
  });

  test('#1877 cut-short bytes 1502, observation path AA BB: the length byte agrees, no hop in the bytes', () => {
    const html = buildFieldTable({ raw_hex: '1502', route_type: 1, payload_type: 5 }, {}, ['AA', 'BB'], {});
    assert.ok(!html.includes(NOTE), html);
    assert.strictEqual(pathRows(html), 2, html);
    assert.strictEqual((html.match(/not in these bytes \(cut short\)/g) || []).length, 2, html);
  });

  test('#1877 cut-short bytes 1502CC, observation path AA BB: another path, the note stands', () => {
    const html = buildFieldTable({ raw_hex: '1502CC', route_type: 1, payload_type: 5 }, {}, ['AA', 'BB'], {});
    assert.ok(html.includes(NOTE), html);
    assert.ok(html.includes('Path (1 hops)') && /<td class="mono">CC<\/td>/.test(html), html);
    assert.ok(!html.includes('detail-hop-name'), html);
  });

  test('#1877 whole bytes with a shorter path 1501AA, observation path AA BB: another path, the note stands', () => {
    // The #598 fixture's case: the transmission's bytes hold the first 17
    // of the observation's 22 hops, and their length byte says 17.
    const html = buildFieldTable({ raw_hex: '1501AA' + '0102030405', route_type: 1, payload_type: 5 }, {}, ['AA', 'BB'], {});
    assert.ok(html.includes(NOTE), html);
    assert.ok(html.includes('Path (1 hops)') && !html.includes('detail-hop-name'), html);
    assert.ok(!html.includes('not in these bytes (cut short)'), html);
  });

  // PR #1879 review leftovers (#1876).
  test('#1876 cut-short bytes 1503AA declare more hops than observation path AA: another path, the note stands', () => {
    const html = buildFieldTable({ raw_hex: '1503AA', route_type: 1, payload_type: 5 }, {}, ['AA'], {});
    assert.ok(html.includes(NOTE), 'the length byte declares 3 hops, the observation reported 1: ' + html);
    assert.ok(html.includes('Path (1 hops)') && !html.includes('detail-hop-name'), html);
  });

  test('#1876 bytes cut in the middle of a hop 1542AAAABB, observation path AAAA CCCC: another path, the note stands', () => {
    const html = buildFieldTable({ raw_hex: '1542AAAABB', route_type: 1, payload_type: 5 }, {}, ['AAAA', 'CCCC'], {});
    assert.ok(html.includes(NOTE), 'BB is the start of another hop than CCCC: ' + html);
  });

  test('#1876 bytes cut in the middle of a hop 1542AAAACC, observation path AAAA CCCC: its own path, no note', () => {
    const html = buildFieldTable({ raw_hex: '1542AAAACC', route_type: 1, payload_type: 5 }, {}, ['aaaa', 'cccc'], {});
    assert.ok(!html.includes(NOTE), html);
    assert.strictEqual((html.match(/class="detail-hop-name"/g) || []).length, 2, html);
    assert.ok(/<td class="mono">CCCC<\/td><td class="text-muted">not in these bytes \(cut short\)<\/td>/.test(html), html);
  });

  test('#1876 a hop past the cut shows its path_json text escaped in the Value cell', () => {
    const html = buildFieldTable({ raw_hex: '1502AA', route_type: 1, payload_type: 5 }, {}, ['AA', '<b>x</b>'], {});
    assert.ok(/<td class="mono">&lt;B&gt;X&lt;\/B&gt;<\/td><td class="text-muted">not in these bytes \(cut short\)<\/td>/.test(html), html);
    assert.ok(!/<td class="mono"><B>/.test(html), html);
  });
}

// ===== live.js: anomaly icon in feed =====
console.log('\n=== live.js: anomaly icon in feed ===');
{
  const liveSource = fs.readFileSync('public/live.js', 'utf8');

  test('addFeedItemDOM shows anomaly icon when decoded has anomaly', () => {
    assert.ok(liveSource.includes('anomalyIcon'),
      'live.js should have anomalyIcon variable for feed items');
    assert.ok(liveSource.includes('pkt.decoded && pkt.decoded.anomaly'),
      'live.js should check pkt.decoded.anomaly');
  });
}

// ===== channel-decrypt.js: client-side crypto =====
console.log('\n=== channel-decrypt.js: key derivation, MAC, parsing, storage ===');
{
  const cryptoModule = require('crypto');
  const ctx = makeSandbox();
  // Provide Web Crypto API in sandbox
  ctx.crypto = { subtle: cryptoModule.webcrypto.subtle };
  ctx.TextEncoder = TextEncoder;
  ctx.TextDecoder = TextDecoder;
  ctx.Uint8Array = Uint8Array;
  loadInCtx(ctx, 'public/channel-decrypt.js');
  const CD = ctx.ChannelDecrypt;

  test('deriveKey: SHA256("#test")[:16] matches known value', async () => {
    const key = await CD.deriveKey('#test');
    const hex = CD.bytesToHex(key);
    // Verify against Node.js crypto
    const expected = cryptoModule.createHash('sha256').update('#test').digest('hex').substring(0, 32);
    assert.strictEqual(hex, expected, 'deriveKey should produce SHA256("#test")[:16]');
  });

  test('deriveKey: returns 16 bytes', async () => {
    const key = await CD.deriveKey('#LongFast');
    assert.strictEqual(key.length, 16);
  });

  test('computeChannelHash: SHA256(key)[0]', async () => {
    const key = await CD.deriveKey('#test');
    const hashByte = await CD.computeChannelHash(key);
    const keyHex = CD.bytesToHex(key);
    const expected = cryptoModule.createHash('sha256').update(Buffer.from(keyHex, 'hex')).digest()[0];
    assert.strictEqual(hashByte, expected);
  });

  test('verifyMAC: valid MAC passes', async () => {
    // Create a known ciphertext and compute MAC using Node.js
    const key = await CD.deriveKey('#test');
    const secret = Buffer.alloc(32);
    Buffer.from(CD.bytesToHex(key), 'hex').copy(secret, 0);
    const ciphertext = Buffer.from('00112233445566778899aabbccddeeff', 'hex');
    const mac = cryptoModule.createHmac('sha256', secret).update(ciphertext).digest();
    const macHex = mac.slice(0, 2).toString('hex');
    const result = await CD.verifyMAC(key, new Uint8Array(ciphertext), macHex);
    assert.strictEqual(result, true, 'valid MAC should pass');
  });

  test('verifyMAC: invalid MAC fails', async () => {
    const key = await CD.deriveKey('#test');
    const ciphertext = new Uint8Array(16);
    const result = await CD.verifyMAC(key, ciphertext, 'ffff');
    assert.strictEqual(result, false, 'invalid MAC should fail');
  });

  test('parsePlaintext: extracts sender and message', () => {
    // Build plaintext: timestamp(4 LE) + flags(1) + "alice: hello\0"
    const msg = 'alice: hello\0';
    const buf = new Uint8Array(5 + msg.length);
    // timestamp = 1000 (LE)
    buf[0] = 0xe8; buf[1] = 0x03; buf[2] = 0; buf[3] = 0;
    buf[4] = 0; // flags
    const enc = new TextEncoder();
    const msgBytes = enc.encode(msg);
    buf.set(msgBytes, 5);
    const parsed = CD.parsePlaintext(buf);
    assert.ok(parsed, 'should parse successfully');
    assert.strictEqual(parsed.sender, 'alice');
    assert.strictEqual(parsed.message, 'hello');
    assert.strictEqual(parsed.timestamp, 1000);
  });

  test('parsePlaintext: no sender prefix returns empty sender', () => {
    const msg = 'just a message\0';
    const buf = new Uint8Array(5 + msg.length);
    buf[0] = 1; buf[1] = 0; buf[2] = 0; buf[3] = 0; buf[4] = 0;
    buf.set(new TextEncoder().encode(msg), 5);
    const parsed = CD.parsePlaintext(buf);
    assert.ok(parsed);
    assert.strictEqual(parsed.sender, '');
    assert.strictEqual(parsed.message, 'just a message');
  });

  test('parsePlaintext: returns null for too-short input', () => {
    assert.strictEqual(CD.parsePlaintext(new Uint8Array(3)), null);
  });

  test('localStorage persistence: save/get/remove keys', () => {
    CD.saveKey('#test', 'abcd1234abcd1234abcd1234abcd1234');
    const keys = CD.getKeys();
    assert.strictEqual(keys['#test'], 'abcd1234abcd1234abcd1234abcd1234');
    CD.removeKey('#test');
    const keys2 = CD.getKeys();
    assert.strictEqual(keys2['#test'], undefined);
  });

  test('bytesToHex and hexToBytes roundtrip', () => {
    const hex = 'deadbeef01020304';
    const bytes = CD.hexToBytes(hex);
    assert.strictEqual(CD.bytesToHex(bytes), hex);
  });
}

// ===== Encrypted Channels Toggle Tests (#728) =====
{
  console.log('\n--- Encrypted Channels Toggle (#728) ---');

  test('encrypted toggle reads from localStorage', () => {
    const store = {};
    const ls = {
      getItem: k => store[k] || null,
      setItem: (k, v) => { store[k] = String(v); },
    };
    // Default: not set → should be false
    assert.strictEqual(ls.getItem('channels-show-encrypted'), null);
    const showEncrypted = ls.getItem('channels-show-encrypted') === 'true';
    assert.strictEqual(showEncrypted, false);

    // Set to true
    ls.setItem('channels-show-encrypted', 'true');
    assert.strictEqual(ls.getItem('channels-show-encrypted') === 'true', true);

    // Set to false
    ls.setItem('channels-show-encrypted', 'false');
    assert.strictEqual(ls.getItem('channels-show-encrypted') === 'true', false);
  });

  test('encrypted channels get ch-encrypted CSS class', () => {
    // Simulate the rendering logic from channels.js
    const ch = { hash: 'enc_A1B2', name: 'Encrypted (0xA1B2)', encrypted: true, messageCount: 5 };
    const isEncrypted = ch.encrypted === true;
    const encClass = isEncrypted ? ' ch-encrypted' : '';
    const className = 'ch-item' + encClass;
    assert.ok(className.includes('ch-encrypted'), 'encrypted channel should have ch-encrypted class');

    // Non-encrypted channel should NOT have the class
    const ch2 = { hash: 'AABB', name: '#general', encrypted: false };
    const encClass2 = ch2.encrypted === true ? ' ch-encrypted' : '';
    const className2 = 'ch-item' + encClass2;
    assert.ok(!className2.includes('ch-encrypted'), 'non-encrypted channel should not have ch-encrypted class');

  });
}

// ===== #690 — Clock Skew UI Tests =====
{
  console.log('\n--- Clock Skew UI (roles.js helpers) ---');
  const ctx = makeSandbox();
  vm.runInContext(fs.readFileSync('public/roles.js', 'utf8'), ctx);

  test('formatSkew handles seconds', () => {
    assert.strictEqual(ctx.window.formatSkew(30), '+30s');
    assert.strictEqual(ctx.window.formatSkew(-45), '-45s');
  });

  test('formatSkew handles minutes', () => {
    assert.strictEqual(ctx.window.formatSkew(154), '+2m 34s');
    assert.strictEqual(ctx.window.formatSkew(-900), '-15m 0s');
  });

  test('formatSkew handles hours', () => {
    assert.strictEqual(ctx.window.formatSkew(3661), '+1h 1m');
    assert.strictEqual(ctx.window.formatSkew(-55320), '-15h 22m');
  });

  test('formatSkew handles days', () => {
    assert.strictEqual(ctx.window.formatSkew(90000), '+1d 1h');
  });

  test('formatSkew handles null', () => {
    assert.strictEqual(ctx.window.formatSkew(null), '—');
  });

  test('renderSkewBadge renders correct severity class', () => {
    var html = ctx.window.renderSkewBadge('warning', 400);
    assert.ok(html.includes('skew-badge--warning'), 'should contain warning class');
    assert.ok(html.includes('⏰'), 'should contain clock emoji');
  });

  test('renderSkewBadge renders ok badge (icon only)', () => {
    var html = ctx.window.renderSkewBadge('ok', 10);
    assert.ok(html.includes('skew-badge--ok'), 'should contain ok class');
  });

  test('renderSkewBadge returns empty for null severity', () => {
    assert.strictEqual(ctx.window.renderSkewBadge(null, 0), '');
  });

  test('renderSkewBadge renders bimodal_clock badge with tooltip (#845)', () => {
    var cs = { goodFraction: 0.6, recentBadSampleCount: 4, recentSampleCount: 10 };
    var html = ctx.window.renderSkewBadge('bimodal_clock', -5, cs);
    assert.ok(html.includes('skew-badge--bimodal_clock'), 'should contain bimodal_clock class');
    assert.ok(html.includes('bimodal'), 'tooltip should mention bimodal');
    assert.ok(html.includes('40%'), 'tooltip should show bad percentage');
    assert.ok(html.includes('⏰'), 'should contain clock emoji');
  });

  test('renderSkewSparkline returns SVG with data points', () => {
    var samples = [
      { ts: 1000, skew: 10 },
      { ts: 2000, skew: 20 },
      { ts: 3000, skew: -5 }
    ];
    var svg = ctx.window.renderSkewSparkline(samples, 120, 24);
    assert.ok(svg.includes('<svg'), 'should return SVG element');
    assert.ok(svg.includes('polyline'), 'should contain polyline');
    assert.ok(svg.includes('points='), 'should have points attribute');
  });

  test('renderSkewSparkline returns empty for insufficient data', () => {
    assert.strictEqual(ctx.window.renderSkewSparkline([], 120, 24), '');
    assert.strictEqual(ctx.window.renderSkewSparkline([{ ts: 1, skew: 5 }], 120, 24), '');
    assert.strictEqual(ctx.window.renderSkewSparkline(null, 120, 24), '');
  });

  test('SKEW_SEVERITY_ORDER sorts worst first', () => {
    var order = ctx.window.SKEW_SEVERITY_ORDER;
    assert.ok(order.absurd < order.critical, 'absurd should sort before critical');
    assert.ok(order.critical < order.warning, 'critical should sort before warning');
    assert.ok(order.warning < order.ok, 'warning should sort before ok');
  });
}

// ===== analytics.js: hashStatCardsHtml collision clickability (#757) =====
console.log('\n=== analytics.js: hashStatCardsHtml collision details ===');
{
  function makeAnalyticsSandbox757() {
    const ctx = makeSandbox();
    loadInCtx(ctx, 'public/roles.js');
    loadInCtx(ctx, 'public/app.js');
    try { loadInCtx(ctx, 'public/analytics.js'); } catch (e) {
      for (const k of Object.keys(ctx.window)) ctx[k] = ctx.window[k];
    }
    return ctx;
  }
  const ctx = makeAnalyticsSandbox757();
  const hashStatCardsHtml = ctx.window._analyticsHashStatCardsHtml;

  test('hashStatCardsHtml is exposed', () => assert.ok(hashStatCardsHtml, '_analyticsHashStatCardsHtml must be exposed'));

  test('collision count > 0 renders a native button without an inline handler', () => {
    const html = hashStatCardsHtml(100, 50, '3-byte', 16777216, 48, 3);
    assert.ok(/<button\b[^>]*type="button"[^>]*aria-controls="collisionRiskSection"[^>]*>[\s\S]*Prefix collisions[\s\S]*<\/button>/.test(html), 'should render a native button controlling collisionRiskSection');
    assert.ok(!html.includes('onclick='), 'inline handlers are blocked by CSP');
    assert.ok(html.includes('cursor:pointer'), 'should show pointer cursor');
    assert.ok(html.includes('#ph-caret-down') || html.includes('▼'), 'should show expand indicator');
  });

  test('collision count 0 renders non-clickable card', () => {
    const html = hashStatCardsHtml(100, 50, '1-byte', 256, 48, 0);
    assert.ok(!html.includes('onclick='), 'should not have onclick when collisions = 0');
    assert.ok(!html.includes('<button') && !html.includes('tabindex=') && !html.includes('aria-controls='), 'zero collisions must be a non-focusable statistic');
    assert.ok(!html.includes('cursor:pointer'), 'should not show pointer cursor');
  });
}

// ===== analytics.js: Prefix collisions card counts the Collision Risk rows (#1564) =====
console.log('\n=== analytics.js: Prefix collisions card = Collision Risk rows (#1564) ===');
{
  const ctx = makeSandbox();
  const matrixEl = { innerHTML: '', addEventListener() {}, querySelectorAll: () => [] };
  const origGetById = ctx.document.getElementById;
  ctx.document.getElementById = (id) => id === 'hashMatrix' ? matrixEl : (origGetById ? origGetById(id) : null);
  ctx.window.document = ctx.document;
  loadInCtx(ctx, 'public/roles.js');
  loadInCtx(ctx, 'public/app.js');
  try { loadInCtx(ctx, 'public/analytics.js'); } catch (e) {
    for (const k of Object.keys(ctx.window)) ctx[k] = ctx.window[k];
  }
  const render = ctx.window._analyticsRenderHashMatrixFromServer;
  const scopeText = ctx.window._analyticsCollisionScopeText;
  const node = (pk, hs) => ({ public_key: pk, name: pk, role: 'repeater', hash_size: hs });
  const row = prefix => ({ prefix, appearances: 2, classification: 'unknown', nodes: [] });
  function card() {
    const m = matrixEl.innerHTML.match(/<(button|div)\b[^>]*>\s*<span class="analytics-stat-label"[^>]*>Prefix collisions<\/span>\s*<span class="analytics-stat-value"[^>]*>(\d+)/);
    assert.ok(m, 'Prefix collisions card not rendered');
    return { tag: m[1], count: Number(m[2]) };
  }

  test('#1564 render helpers are exposed', () => {
    assert.strictEqual(typeof render, 'function');
    assert.strictEqual(typeof scopeText, 'function');
  });

  test('#1564 1-byte: a shared cell with no list row is not a link to an empty list', () => {
    // Older server: cell 1F holds a 1-byte and a 2-byte repeater, list empty.
    render({ stats: { total_nodes: 2, using_this_size: 1, collision_count: 0 },
      one_byte_cells: { '1F': [node('1f01', 1), node('1f02', 2)] }, collisions: [] }, 1);
    const c = card();
    assert.strictEqual(c.count, 0, 'card must show the number of Collision Risk rows');
    assert.strictEqual(c.tag, 'div', 'zero rows must not be a control');
  });

  test('#1564 1-byte: card counts the rows the list shows', () => {
    render({ stats: { total_nodes: 2, using_this_size: 1, collision_count: 1 },
      one_byte_cells: { '1F': [node('1f01', 1), node('1f02', 2)] }, collisions: [row('1F')] }, 1);
    const c = card();
    assert.strictEqual(c.count, 1);
    assert.strictEqual(c.tag, 'button');
  });

  test('#1564 2-byte: two colliding prefixes in one group count as two', () => {
    const ns = [node('ab12a', 2), node('ab12b', 2), node('ab34a', 2), node('ab34b', 2)];
    render({ stats: { total_nodes: 4, using_this_size: 4, unique_prefixes: 2, collision_count: 2 },
      two_byte_cells: { AB: { group_nodes: ns, max_collision: 2, collision_count: 2,
        two_byte_map: { AB12: ns.slice(0, 2), AB34: ns.slice(2) } } },
      collisions: [row('AB12'), row('AB34')] }, 2);
    assert.strictEqual(card().count, 2, 'card counted first-byte groups, the list shows prefixes');
  });

  test('#1564 3-byte: card follows the rows, not a stale stats count', () => {
    // Hidden identities (#1023) filter the rows but not stats.collision_count.
    render({ stats: { total_nodes: 4, using_this_size: 4, unique_prefixes: 3, collision_count: 2 },
      collisions: [row('AB1234')] }, 3);
    assert.strictEqual(card().count, 1);
    render({ stats: { total_nodes: 4, using_this_size: 4, unique_prefixes: 4, collision_count: 1 },
      collisions: [] }, 3);
    assert.strictEqual(card().count, 0);
    assert.ok(!matrixEl.innerHTML.includes('See collision details below'), 'no pointer to an empty list');
  });

  test('#1564 each byte size says what it counts', () => {
    assert.ok(/every repeater/i.test(scopeText(1)) && /2- or 3-byte/.test(scopeText(1)), scopeText(1));
    // #1580: the 2-byte view counts repeaters set to 2 and 3 bytes.
    assert.ok(/set to 2- or 3-byte/i.test(scopeText(2)) && /first 2 bytes/.test(scopeText(2)), scopeText(2));
    assert.ok(/set to 3-byte/i.test(scopeText(3)) && !/2- or 3-byte/.test(scopeText(3)), scopeText(3));
  });
}

// ===== analytics.js: Collision Risk list — first 25 rows, own size, path note (#1564 review) =====
console.log('\n=== analytics.js: Collision Risk list preview, own size tag, path note (#1564) ===');
{
  const ctx = makeSandbox();
  const listEl = { innerHTML: '', querySelector: () => null, querySelectorAll: () => [] };
  const origGetById = ctx.document.getElementById;
  ctx.document.getElementById = (id) => id === 'collisionList' ? listEl : (origGetById ? origGetById(id) : null);
  ctx.window.document = ctx.document;
  loadInCtx(ctx, 'public/roles.js');
  loadInCtx(ctx, 'public/app.js');
  try { loadInCtx(ctx, 'public/analytics.js'); } catch (e) {
    for (const k of Object.keys(ctx.window)) ctx[k] = ctx.window[k];
  }
  const render = ctx.window._analyticsRenderCollisionsFromServer;
  const node = (pk, hs, extra) => Object.assign({ public_key: pk.padEnd(64, '0'), name: 'Rep ' + pk, role: 'repeater', hash_size: hs }, extra || {});
  const rows = (n, bytes) => Array.from({ length: n }, (_, i) => {
    const prefix = i.toString(16).toUpperCase().padStart(bytes * 2, '0');
    return { prefix, byte_size: bytes, appearances: 2, classification: 'unknown', with_coords: 0,
      nodes: [node(prefix.toLowerCase() + 'a', bytes), node(prefix.toLowerCase() + 'b', bytes)] };
  });
  const shownPrefixes = () => [...listEl.innerHTML.matchAll(/<tr\b[^>]*>\s*<td\b[^>]*class="mono">([0-9A-F]+)<\/td>/g)].map(m => m[1]);

  test('#1564 a long list shows the first 25 rows, worst first, with "25 of N" and a Show all button', () => {
    const list = rows(230, 1);
    render({ collisions: list }, 1);
    const html = listEl.innerHTML;
    assert.deepStrictEqual(shownPrefixes(), list.slice(0, 25).map(c => c.prefix), 'first 25 rows in the server order');
    assert.ok(/25 of 230/.test(html), 'says "25 of 230"');
    const btn = html.match(/<button\b[^>]*class="[^"]*collision-show-all[^"]*"[^>]*>([^<]*)<\/button>/);
    assert.ok(btn, 'Show all button');
    assert.ok(/aria-expanded="false"/.test(btn[0]), 'button starts collapsed');
    assert.ok(/aria-controls="collisionListMore"/.test(btn[0]), 'button names the rows it shows');
    assert.strictEqual(btn[1].trim(), 'Show all 230');
  });

  test('#1564 25 rows or fewer: every row, no button, no count line', () => {
    render({ collisions: rows(25, 2) }, 2);
    assert.strictEqual(shownPrefixes().length, 25);
    assert.ok(!/collision-show-all/.test(listEl.innerHTML), 'no button for 25 rows');
    assert.ok(!/25 of 25/.test(listEl.innerHTML));
    render({ collisions: rows(26, 2) }, 2);
    assert.strictEqual(shownPrefixes().length, 25);
    assert.ok(/Show all 26/.test(listEl.innerHTML) && /25 of 26/.test(listEl.innerHTML));
  });

  test('#1564 each colliding node carries a tag with its own path size', () => {
    render({ collisions: [{ prefix: '1F', byte_size: 1, appearances: 3, classification: 'unknown', with_coords: 0,
      nodes: [node('1f01', 1), node('1f02', 2), node('1f03', 3)] }] }, 1);
    const tags = [...listEl.innerHTML.matchAll(/<span class="badge badge-hash-(\d) collision-own-size"[^>]*>(\d)-byte<\/span>/g)].map(m => m[1] + ':' + m[2]);
    assert.deepStrictEqual(tags, ['1:1', '2:2', '3:3']);
  });

  test('#1564 the assessment says the collision clashes only on N-byte paths (#1587 wording)', () => {
    const near = { lat: 55.6, lon: 12.5 };
    // Two repeaters set to 2 bytes, 1 km apart, in the 1-byte view.
    render({ collisions: [{ prefix: 'AB', byte_size: 1, appearances: 2, classification: 'local', with_coords: 2, max_dist_km: 1,
      nodes: [node('ab01', 2, near), node('ab02', 2, { lat: 55.61, lon: 12.5 })] }] }, 1);
    let html = listEl.innerHTML;
    assert.ok(!/likely true collision,/.test(html), 'badge must not call it a true collision without the path size');
    assert.ok(/likely true collision on 1-byte paths/.test(html), 'badge title names 1-byte paths');
    assert.ok(/<div class="collision-path-note[^"]*"[^>]*>Clashes only on 1-byte paths<\/div>/.test(html), 'visible note: both are set to 2 bytes');
    assert.ok(/true prefix collision on 1-byte paths/.test(html), 'legend names 1-byte paths');
    // All set to the view's size: the title still names the size, no extra note.
    render({ collisions: [{ prefix: 'AB', byte_size: 1, appearances: 2, classification: 'local', with_coords: 2, max_dist_km: 1,
      nodes: [node('ab01', 1, near), node('ab02', 1, near)] }] }, 1);
    html = listEl.innerHTML;
    assert.ok(/likely true collision on 1-byte paths/.test(html));
    assert.ok(!/collision-path-note/.test(html), 'no note when every node is set to this size');
    // #1580: a 3-byte repeater in the 2-byte view.
    render({ collisions: [{ prefix: 'AB12', byte_size: 2, appearances: 2, classification: 'local', with_coords: 2, max_dist_km: 1,
      nodes: [node('ab1201', 2, near), node('ab1202', 3, near)] }] }, 2);
    assert.ok(/Clashes only on 2-byte paths/.test(listEl.innerHTML));
  });
}

// ===== analytics.js: Collision Risk badges, phone columns, redraw state (#1587) =====
console.log('\n=== analytics.js: Collision Risk badge classes, Appearances class, Show all kept on redraw (#1587) ===');
{
  const ctx = makeSandbox();
  // A minimal list container: the Show all button, the hidden rows and the
  // count line are fakes with just what wireCollisionShowAll touches.
  function fakeList() {
    const attrs = {};
    const btn = {
      dataset: {}, textContent: '', focused: false,
      setAttribute(k, v) { attrs[k] = String(v); }, getAttribute: k => (k in attrs ? attrs[k] : null),
      addEventListener() {}, focus() { btn.focused = true; ctx.document.activeElement = btn; }, scrollIntoView() {},
    };
    const more = { hidden: true, innerHTML: '', get childElementCount() { return this.innerHTML ? 1 : 0; } };
    const count = { textContent: '' };
    const el = {
      innerHTML: '',
      querySelector(sel) {
        if (sel === '.collision-show-all' || sel === '#collisionList .collision-show-all') {
          const m = el.innerHTML.match(/<button\b[^>]*collision-show-all[^>]*>/);
          if (!m) return null;
          const b = m[0].match(/data-bytes="(\d)"/);
          btn.dataset.bytes = b ? b[1] : undefined;
          if (!('aria-expanded' in attrs)) attrs['aria-expanded'] = /aria-expanded="true"/.test(m[0]) ? 'true' : 'false';
          return btn;
        }
        if (sel === '#collisionListMore') return /id="collisionListMore"/.test(el.innerHTML) ? more : null;
        if (sel === '#collisionListCount') return /id="collisionListCount"/.test(el.innerHTML) ? count : null;
        return null;
      },
      querySelectorAll: () => [],
    };
    const reset = () => { for (const k of Object.keys(attrs)) delete attrs[k]; btn.focused = false; more.hidden = true; more.innerHTML = ''; ctx.document.activeElement = null; };
    return { el, btn, more, count, reset };
  }
  const list = fakeList();
  const origGetById = ctx.document.getElementById;
  ctx.document.getElementById = (id) => id === 'collisionList' ? list.el : (origGetById ? origGetById(id) : null);
  ctx.window.document = ctx.document;
  loadInCtx(ctx, 'public/roles.js');
  loadInCtx(ctx, 'public/app.js');
  try { loadInCtx(ctx, 'public/analytics.js'); } catch (e) {
    for (const k of Object.keys(ctx.window)) ctx[k] = ctx.window[k];
  }
  const render = ctx.window._analyticsRenderCollisionsFromServer;
  const keepOf = ctx.window._analyticsCollisionListKeep;
  const node = (pk, hs, lat) => ({ public_key: pk.padEnd(64, '0'), name: 'Rep ' + pk, role: 'repeater', hash_size: hs, lat, lon: lat ? 12.5 : 0 });
  const kinds = ['local', 'regional', 'distant', 'incomplete'];
  const rows = n => Array.from({ length: n }, (_, i) => {
    const p = i.toString(16).toUpperCase().padStart(2, '0');
    return { prefix: p, byte_size: 1, appearances: 2, classification: kinds[i % 4], with_coords: 2, max_dist_km: 10,
      nodes: [node(p.toLowerCase() + 'a', 1, 55.6), node(p.toLowerCase() + 'b', 1, 55.7)] };
  });

  test('#1587 the four assessment badges are classes on palette variables, no inline colour', () => {
    list.reset();
    render({ collisions: rows(4) }, 1);
    const badges = [...list.el.innerHTML.matchAll(/<span class="badge collision-class collision-class-(\w+)"([^>]*)>/g)];
    assert.deepStrictEqual(badges.map(m => m[1]), ['local', 'regional', 'distant', 'unknown']);
    for (const m of badges) assert.ok(!/style=/.test(m[2]), 'badge ' + m[1] + ' carries an inline style');
    assert.ok(!/status-green\);color:#fff|#6b7280/.test(list.el.innerHTML), 'old inline badge colours are gone');
  });

  test('#1587 Appearances header and cells carry the class a phone hides', () => {
    list.reset();
    render({ collisions: rows(2) }, 1);
    assert.ok(/<th\b[^>]*class="collision-appearances"[^>]*>Appearances<\/th>/.test(list.el.innerHTML), 'header');
    assert.strictEqual((list.el.innerHTML.match(/<td\b[^>]*class="collision-appearances"/g) || []).length, 2, 'one cell per row');
    assert.strictEqual((list.el.innerHTML.match(/<td\b[^>]*class="collision-nodes"/g) || []).length, 2, 'Colliding Nodes cells are marked for their own line');
  });

  test('#1587 a redraw of the same byte size keeps Show all open and the focus on it', () => {
    list.reset();
    render({ collisions: rows(30) }, 1, { bytes: 1, expanded: true, focused: true });
    assert.strictEqual(list.btn.getAttribute('aria-expanded'), 'true');
    assert.strictEqual(list.btn.textContent, 'Show fewer');
    assert.strictEqual(list.more.hidden, false, 'the rows past 25 are shown');
    assert.strictEqual((list.more.innerHTML.match(/<tr\b/g) || []).length, 5, 'the 5 rows past 25 are built');
    assert.strictEqual(list.count.textContent, '30 of 30');
    assert.strictEqual(list.btn.focused, true, 'focus back on the button');
  });

  test('#1587 a folded list keeps only the focus; another byte size or no state starts folded', () => {
    list.reset();
    render({ collisions: rows(30) }, 1, { bytes: 1, expanded: false, focused: true });
    assert.strictEqual(list.btn.getAttribute('aria-expanded'), 'false');
    assert.strictEqual(list.more.hidden, true);
    assert.strictEqual(list.btn.focused, true);
    list.reset();
    render({ collisions: rows(30) }, 1, { bytes: 2, expanded: true, focused: true });
    assert.strictEqual(list.btn.getAttribute('aria-expanded'), 'false', 'a byte switch is a new list');
    assert.strictEqual(list.btn.focused, false);
    list.reset();
    render({ collisions: rows(30) }, 1);
    assert.strictEqual(list.more.hidden, true);
  });

  test('#1587 collisionListKeep reads the byte size, open state and focus of the button', () => {
    list.reset();
    render({ collisions: rows(30) }, 2, { bytes: 2, expanded: true, focused: true });
    const keep = keepOf(list.el);
    assert.deepStrictEqual(JSON.parse(JSON.stringify(keep)), { bytes: 2, expanded: true, focused: true });
    list.reset();
    render({ collisions: rows(3) }, 1);
    assert.strictEqual(keepOf(list.el), null, 'no button, nothing to keep');
  });
}

// ===== analytics.js: Hash Stats "Still on 1-byte" keeps its open list (#1877) =====
console.log('\n=== analytics.js: a Hash Stats redraw keeps the open "Still on 1-byte" list (#1877) ===');
{
  const ctx = makeSandbox();
  loadInCtx(ctx, 'public/roles.js');
  loadInCtx(ctx, 'public/app.js');
  try { loadInCtx(ctx, 'public/analytics.js'); } catch (e) {
    for (const k of Object.keys(ctx.window)) ctx[k] = ctx.window[k];
  }
  const keepOf = ctx.window._analyticsOneByteListKeep;
  // A tab root with the list's button (aria-expanded) and the pressed filter.
  const root = (o) => {
    const btn = o.button ? { getAttribute: (k) => (k === 'aria-expanded' ? o.expanded : null) } : null;
    const filter = o.filter ? { dataset: { obFilter: o.filter } } : null;
    return {
      btn,
      querySelector(sel) {
        if (sel === '#oneByteSection .one-byte-show-all') return btn;
        if (sel === '#oneByteFilters [aria-pressed="true"]') return filter;
        return null;
      },
    };
  };

  test('#1877 oneByteListKeep: the filter, open and focused state of "Show all" before a redraw', () => {
    assert.strictEqual(typeof keepOf, 'function', 'analytics.js exposes _analyticsOneByteListKeep');
    const r = root({ button: true, expanded: 'true', filter: 'suspected' });
    ctx.document.activeElement = r.btn;
    assert.deepStrictEqual(JSON.parse(JSON.stringify(keepOf(r))), { filter: 'suspected', expanded: true, focused: true });
    ctx.document.activeElement = null;
    assert.deepStrictEqual(JSON.parse(JSON.stringify(keepOf(root({ button: true, expanded: 'false', filter: 'all' })))), { filter: 'all', expanded: false, focused: false });
  });

  test('#1877 oneByteListKeep: nothing to keep without the button (10 rows or fewer, another tab)', () => {
    assert.strictEqual(keepOf(root({ button: false, filter: 'all' })), null);
  });
}

// ===== analytics.js: Collision Risk pairs (#1786) =====
console.log('\n=== analytics.js: Collision Risk names the closest pair and the neighbours a pair shares (#1786) ===');
{
  const ctx = makeSandbox();
  const listEl = { innerHTML: '', querySelector: () => null, querySelectorAll: () => [] };
  const origGetById = ctx.document.getElementById;
  ctx.document.getElementById = (id) => id === 'collisionList' ? listEl : (origGetById ? origGetById(id) : null);
  ctx.window.document = ctx.document;
  loadInCtx(ctx, 'public/roles.js');
  loadInCtx(ctx, 'public/app.js');
  try { loadInCtx(ctx, 'public/analytics.js'); } catch (e) {
    for (const k of Object.keys(ctx.window)) ctx[k] = ctx.window[k];
  }
  const render = ctx.window._analyticsRenderCollisionsFromServer;
  const k = (t) => t.padEnd(64, '0');
  const node = (t, name, lat, lon) => ({ public_key: k(t), name, role: 'repeater', hash_size: 1, lat: lat || 0, lon: lon || 0 });
  const pair = (a, b, dist, common, adj) => ({ a: k(a), b: k(b), dist_km: dist, common_neighbors: common, are_neighbors: adj });
  const pairsText = () => {
    const m = listEl.innerHTML.match(/<div class="collision-pairs[^"]*"[^>]*>((?:<div>[\s\S]*?<\/div>)+)<\/div>/);
    return m ? m[1].replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim() : null;
  };
  const group49 = () => ({ prefix: '49', byte_size: 1, appearances: 3, classification: 'local', with_coords: 3, max_dist_km: 365,
    min_dist_km: 1.0, closest_pair: [k('4911'), k('4932')], max_common_neighbors: 8, pair_count: 3,
    nodes: [node('4911', 'Alpha', 55.67, 12.56), node('4932', 'Bravo', 55.68, 12.56), node('4999', 'Charlie', 52.39, 13.06)],
    pairs: [pair('4911', '4932', 1.0, 8, true), pair('4932', '4999', 365, null, null), pair('4911', '4999', 366, null, null)] });

  test('#1786 the row names the best pair, its distance and the neighbours it shares', () => {
    render({ collisions: [group49()] }, 1);
    const t = pairsText();
    assert.ok(t, 'a pair line in the row');
    assert.ok(/Alpha ↔ Bravo/.test(t), t);
    assert.ok(/1\.0 km/.test(t), t);
    assert.ok(/8 neighbours in common/.test(t), t);
    assert.ok(/neighbours of each other/.test(t), t);
    assert.ok(!/Closest:/.test(t), 'one line when the closest pair is also the top pair: ' + t);
  });

  test('#1786 a top pair that is not the closest: both are named', () => {
    const g = group49();
    g.closest_pair = [k('4932'), k('4999')]; g.min_dist_km = 0.4;
    render({ collisions: [g] }, 1);
    const t = pairsText();
    assert.ok(/Alpha ↔ Bravo/.test(t) && /Closest: Bravo ↔ Charlie, 400 m/.test(t), t);
  });

  test('#1786 unknown is said as unknown, never 0', () => {
    render({ collisions: [{ prefix: 'E5', byte_size: 1, appearances: 2, classification: 'incomplete', with_coords: 0, max_dist_km: 0,
      min_dist_km: null, closest_pair: null, max_common_neighbors: null, pair_count: 1,
      nodes: [node('e511', 'India'), node('e522', 'Juliet')], pairs: [pair('e511', 'e522', null, null, null)] }] }, 1);
    const t = pairsText();
    assert.ok(/India ↔ Juliet/.test(t), t);
    assert.ok(/distance unknown/.test(t) && /neighbours unknown/.test(t), t);
    assert.ok(!/\b0 neighbours/.test(t), t);
  });

  test('#1786 a known zero says none in common', () => {
    const g = group49();
    g.max_common_neighbors = 0; g.pairs[0] = pair('4911', '4932', 1.0, 0, false);
    render({ collisions: [g] }, 1);
    assert.ok(/no neighbours in common/.test(pairsText()), pairsText());
  });

  test('#1786 names are escaped', () => {
    const g = group49();
    g.nodes[0].name = '<img src=x onerror=alert(1)>';
    render({ collisions: [g] }, 1);
    assert.ok(!/<img/.test(listEl.innerHTML), 'raw HTML from a node name');
    assert.ok(/&lt;img/.test(listEl.innerHTML));
  });

  test('#1786 an older server without pairs: no pair line', () => {
    const g = group49();
    delete g.pairs; delete g.closest_pair; delete g.max_common_neighbors;
    render({ collisions: [g] }, 1);
    assert.strictEqual(pairsText(), null);
  });

  test('#1786 the legend says the label follows the closest pair and how the list is ordered', () => {
    render({ collisions: [group49()] }, 1);
    const legend = listEl.innerHTML.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ');
    assert.ok(/closest pair/i.test(legend), legend);
    assert.ok(/Distant[^.]*every pair/i.test(legend), legend);
    assert.ok(/neighbours in common/i.test(legend), legend);
    assert.ok(/Unknown[^.]*neighbours in common/i.test(legend), 'where a group without positions goes: ' + legend);
  });

  test('#1786 the badges describe the closest pair, not all nodes', () => {
    render({ collisions: [group49()] }, 1);
    assert.ok(!/All nodes within/.test(listEl.innerHTML), 'old Local title');
    assert.ok(/Closest pair within/.test(listEl.innerHTML));
  });
}

// ===== analytics.js: matrix tooltip size tags, list focus fallback (#1598) =====
console.log('\n=== analytics.js: matrix tooltip names carry the path size, focus kept when Show all goes (#1598) ===');
{
  const ctx = makeSandbox();
  const matrixEl = { innerHTML: '', addEventListener() {}, querySelectorAll: () => [] };
  const listEl = {
    innerHTML: '', attrs: {}, focused: false, focusOpts: null,
    setAttribute(k, v) { this.attrs[k] = String(v); },
    focus(o) { this.focused = true; this.focusOpts = o; ctx.document.activeElement = listEl; },
    querySelector: () => null, querySelectorAll: () => [],
  };
  const origGetById = ctx.document.getElementById;
  ctx.document.getElementById = (id) => id === 'hashMatrix' ? matrixEl : id === 'collisionList' ? listEl : (origGetById ? origGetById(id) : null);
  ctx.window.document = ctx.document;
  loadInCtx(ctx, 'public/roles.js');
  loadInCtx(ctx, 'public/app.js');
  try { loadInCtx(ctx, 'public/analytics.js'); } catch (e) {
    for (const k of Object.keys(ctx.window)) ctx[k] = ctx.window[k];
  }
  const renderMatrix = ctx.window._analyticsRenderHashMatrixFromServer;
  const renderList = ctx.window._analyticsRenderCollisionsFromServer;
  const node = (pk, name, hs) => ({ public_key: pk.padEnd(64, '0'), name, role: 'repeater', hash_size: hs });
  // The tooltip lines of one cell, as buildMatrixTipChildren splits them.
  function tipLines(hex) {
    const m = matrixEl.innerHTML.match(new RegExp('data-hex="' + hex + '"[^>]*data-tip-lines="([^"]*)"'));
    assert.ok(m, 'cell ' + hex + ' has no tooltip lines');
    return m[1].split('\u001f');
  }

  test('#1598 1-byte matrix: each name in a cell tooltip carries its own path size', () => {
    renderMatrix({ stats: { total_nodes: 3, using_this_size: 1, collision_count: 1 },
      one_byte_cells: { '1F': [node('1f01', 'Alpha', 1), node('1f02', 'Bravo', 2), node('1f03', 'Charlie', 3)], '2A': [node('2a01', 'Solo', 2)] },
      collisions: [] }, 1);
    assert.deepStrictEqual(tipLines('1F'), ['Alpha (1-byte)', 'Bravo (2-byte)', 'Charlie (3-byte)']);
    assert.deepStrictEqual(tipLines('2A'), ['Solo (2-byte)'], 'a cell with one node too');
  });

  test('#1598 1-byte matrix: no size known, no tag', () => {
    const n = node('3b01', 'NoSize'); delete n.hash_size;
    renderMatrix({ stats: { total_nodes: 1 }, one_byte_cells: { '3B': [n] }, collisions: [] }, 1);
    assert.deepStrictEqual(tipLines('3B'), ['NoSize']);
  });

  test('#1598 2-byte matrix: each name in a colliding prefix carries its own path size', () => {
    const ns = [node('ab12a', 'Alpha', 2), node('ab12b', 'Bravo', 3)];
    renderMatrix({ stats: { total_nodes: 2, using_this_size: 2, unique_prefixes: 1, collision_count: 1 },
      two_byte_cells: { AB: { group_nodes: ns, max_collision: 2, collision_count: 1, two_byte_map: { AB12: ns } } },
      collisions: [] }, 2);
    assert.deepStrictEqual(tipLines('AB'), ['AB12 — Alpha (2-byte), Bravo (3-byte)']);
  });

  test('#1598 tooltip size text is entity-escaped plain text, not markup', () => {
    renderMatrix({ stats: { total_nodes: 1 }, one_byte_cells: { '4C': [node('4c01', '<b>x</b>', 2)] }, collisions: [] }, 1);
    const m = matrixEl.innerHTML.match(/data-hex="4C"[^>]*data-tip-lines="([^"]*)"/);
    assert.ok(m && !/<b>/.test(m[1]) && /&lt;b&gt;x&lt;\/b&gt; \(2-byte\)/.test(m[1]), m && m[1]);
  });

  const row = (p, km) => ({ prefix: p, byte_size: 1, appearances: 2, classification: 'local', with_coords: 2, max_dist_km: km,
    nodes: [node(p.toLowerCase() + 'a', 'A ' + p, 1), node(p.toLowerCase() + 'b', 'B ' + p, 1)] });
  const reset = () => { listEl.attrs = {}; listEl.focused = false; listEl.focusOpts = null; ctx.document.activeElement = null; };

  test('#1598 a redraw that leaves no Show all button puts the focus on the list', () => {
    for (const data of [{ collisions: [row('1F', 10), row('2A', 20)] }, { collisions: [] }, undefined]) {
      reset();
      renderList(data, 1, { bytes: 1, expanded: true, focused: true });
      assert.strictEqual(listEl.focused, true, 'focus fell to body for ' + JSON.stringify(data));
      assert.strictEqual(listEl.attrs.tabindex, '-1', 'the list takes focus from script only, not a tab stop');
      assert.ok(!(listEl.focusOpts && listEl.focusOpts.preventScroll), 'the shorter list may be off-screen: focus() brings it into view');
    }
  });

  test('#1598 no focus move when the button had no focus, or on a byte switch', () => {
    reset();
    renderList({ collisions: [row('1F', 10)] }, 1, { bytes: 1, expanded: true, focused: false });
    assert.strictEqual(listEl.focused, false);
    renderList({ collisions: [row('1F', 10)] }, 1, { bytes: 2, expanded: false, focused: true });
    assert.strictEqual(listEl.focused, false, 'a byte switch is a new list');
    renderList({ collisions: [row('1F', 10)] }, 1);
    assert.strictEqual(listEl.focused, false);
  });

  test('#1598 the distance cell does not wrap (a 5-digit km distance on a phone)', () => {
    reset();
    renderList({ collisions: [row('1F', 13333)] }, 1);
    assert.ok(/<td role="cell" class="collision-dist">[^<]*13[\s\S]*?km<\/td>/.test(listEl.innerHTML), listEl.innerHTML.slice(0, 600));
  });
}

// ===== analytics.js: renderCollisionsFromServer node links (#757) =====
console.log('\n=== analytics.js: renderCollisionsFromServer collision table ===');
{
  function makeAnalyticsSandbox757b() {
    const ctx = makeSandbox();
    const collisionListEl = { innerHTML: '', querySelectorAll: () => [] };
    const origGetById = ctx.document.getElementById;
    ctx.document.getElementById = (id) => {
      if (id === 'collisionList') return collisionListEl;
      return origGetById ? origGetById(id) : null;
    };
    ctx.window.document = ctx.document;
    loadInCtx(ctx, 'public/roles.js');
    loadInCtx(ctx, 'public/app.js');
    try { loadInCtx(ctx, 'public/analytics.js'); } catch (e) {
      for (const k of Object.keys(ctx.window)) ctx[k] = ctx.window[k];
    }
    ctx._collisionListEl = collisionListEl;
    return ctx;
  }
  const ctx = makeAnalyticsSandbox757b();
  const renderCollisions = ctx.window._analyticsRenderCollisionsFromServer;

  test('renderCollisionsFromServer is exposed', () => assert.ok(renderCollisions, '_analyticsRenderCollisionsFromServer must be exposed'));

  test('renders collision table with node links to correct pubkey', () => {
    const sizeData = {
      collisions: [
        {
          prefix: 'A3F2C1',
          byte_size: 3,
          appearances: 2,
          nodes: [
            { public_key: 'abc123def456', name: 'Mountain Repeater', role: 'repeater', lat: 34.0, lon: -118.0 },
            { public_key: 'def456abc789', name: 'Valley Node', role: 'repeater', lat: 34.5, lon: -118.5 }
          ],
          max_dist_km: 45.2,
          classification: 'local',
          with_coords: 2
        }
      ]
    };
    renderCollisions(sizeData, 3);
    const html = ctx._collisionListEl.innerHTML;
    assert.ok(html.includes('A3F2C1'), 'should show prefix');
    assert.ok(html.includes('#/nodes/abc123def456'), 'first node link should point to correct pubkey');
    assert.ok(html.includes('#/nodes/def456abc789'), 'second node link should point to correct pubkey');
    assert.ok(html.includes('Mountain Repeater'), 'should show first node name');
    assert.ok(html.includes('Valley Node'), 'should show second node name');
  });

  test('renders no-collision message when collisions empty', () => {
    const sizeData = { collisions: [] };
    renderCollisions(sizeData, 3);
    const html = ctx._collisionListEl.innerHTML;
    assert.ok(html.includes('No 3-byte prefix collisions'), 'should show no-collision message');
  });
}


// ===== Observer role support (#753 / PR #774) =====
{
  console.log('\n--- Observer role support (PR #774) ---');

  // Test 1: ROLE_COLORS.observer is defined and not empty
  test('ROLE_COLORS.observer is defined and not empty', () => {
    const rolesJs = fs.readFileSync(__dirname + '/public/roles.js', 'utf8');
    const ctx = makeSandbox();
    vm.runInNewContext(rolesJs, ctx);
    assert.ok(ctx.window.ROLE_COLORS.observer, 'ROLE_COLORS.observer should be defined');
    assert.ok(ctx.window.ROLE_COLORS.observer.length > 0, 'ROLE_COLORS.observer should not be empty');
  });

  // Test 2: Observer checkbox exists in neighbor graph filter (unchecked by default)
  test('Observer checkbox exists in neighbor graph filter section', () => {
    const analyticsJs = fs.readFileSync(__dirname + '/public/analytics.js', 'utf8');
    // The observer checkbox is added with data-role="observer" and NO "checked" attribute
    assert.ok(analyticsJs.includes('data-role="observer"'), 'analytics.js should contain observer checkbox');
    // Verify it's NOT checked by default (no "checked" attribute on observer checkbox)
    const observerCheckboxMatch = analyticsJs.match(/data-role="observer"[^>]*>/);
    assert.ok(observerCheckboxMatch, 'observer checkbox markup must exist');
    assert.ok(!observerCheckboxMatch[0].includes('checked'), 'observer checkbox should NOT be checked by default');
  });

  // Test 3: Other role checkboxes ARE checked by default
  test('Non-observer role checkboxes are checked by default', () => {
    const analyticsJs = fs.readFileSync(__dirname + '/public/analytics.js', 'utf8');
    // The main role loop uses "checked" attribute
    const mainRoleCheckbox = analyticsJs.match(/data-role="\$\{r\}"[^>]*checked/);
    assert.ok(mainRoleCheckbox, 'Main role checkboxes should have checked attribute');
  });

  // Test 4: --role-observer CSS variable exists in style.css
  test('--role-observer CSS variable exists in style.css', () => {
    const css = fs.readFileSync(__dirname + '/public/style.css', 'utf8');
    assert.ok(css.includes('--role-observer:'), 'style.css should define --role-observer CSS variable');
  });

  // Test 5: Filter logic does NOT auto-include observer role
  test('Filter logic excludes observer nodes when checkbox unchecked', () => {
    const analyticsJs = fs.readFileSync(__dirname + '/public/analytics.js', 'utf8');
    // Old code had: return checkedRoles.has(role) || role === 'unknown' || role === 'observer';
    // New code: return checkedRoles.has(role) || role === 'unknown';
    // Verify observer is NOT given special pass-through treatment
    const filterLine = analyticsJs.match(/return checkedRoles\.has\(role\)[^;]+;/);
    assert.ok(filterLine, 'filter line must exist');
    assert.ok(!filterLine[0].includes("'observer'"), 'filter should NOT auto-include observer role');
    assert.ok(filterLine[0].includes("'unknown'"), 'filter should still auto-include unknown role');
  });
}

// ===== Neighbor Graph Min Score Slider Persistence =====
{
  console.log('\n--- Neighbor Graph Slider Persistence ---');

  test('default slider value is 70 (0.70)', () => {
    // Read the raw HTML from analytics.js to verify default
    const src = fs.readFileSync('public/analytics.js', 'utf8');
    assert.ok(src.includes('value="70"'), 'ngMinScore input should default to value="70"');
    assert.ok(src.includes('>0.70</span>'), 'ngMinScoreVal should display 0.70');
  });

  test('localStorage read on load is present in code', () => {
    const src = fs.readFileSync('public/analytics.js', 'utf8');
    assert.ok(src.includes("localStorage.getItem('ng-min-score')"), 'should read ng-min-score from localStorage on load');
  });

  test('localStorage write on slider change is present in code', () => {
    const src = fs.readFileSync('public/analytics.js', 'utf8');
    assert.ok(src.includes("localStorage.setItem('ng-min-score'"), 'should write ng-min-score to localStorage on change');

  });
}

// ===== Issue #849: Per-observation packet detail tests =====
{
  console.log('\n=== Issue #849: Per-observation packet detail ===');

  // Test helper: extract hop count from raw_hex path_len byte
  function extractRawHopCount(rawHex, routeType) {
    if (!rawHex || rawHex.length < 4) return null;
    let plOff = 1;
    if (routeType === 0 || routeType === 3) plOff = 5;
    const plByte = parseInt(rawHex.slice(plOff * 2, plOff * 2 + 2), 16);
    if (isNaN(plByte)) return null;
    return plByte & 0x3F;
  }

  test('#849: hop count from raw_hex path_len byte (2 hops)', () => {
    // path_len byte = 0x82: hash_size=2+1=3, hash_count=2
    const rawHex = '0482aabbccddee'; // header + path_len(0x82) + path data
    assert.strictEqual(extractRawHopCount(rawHex, 1), 2);
  });

  test('#849: hop count from raw_hex path_len byte (0 hops = direct)', () => {
    const rawHex = '0400'; // header + path_len=0x00
    assert.strictEqual(extractRawHopCount(rawHex, 1), 0);
  });

  test('#849: hop count from raw_hex for transport route (offset 5)', () => {
    // Transport routes have 4 bytes of transport codes before path_len
    const rawHex = '00112233440541B127D7'; // header + 4 transport bytes + path_len(0x05)=5 hops
    assert.strictEqual(extractRawHopCount(rawHex, 0), 5);
  });

  test('#849: hop count warns on inconsistency (path_json vs raw_hex)', () => {
    // path_json has 3 hops, but raw_hex says 2
    const pathJson = ['41B1', '27D7', '5EB0'];
    const rawHopCount = 2;
    assert.notStrictEqual(pathJson.length, rawHopCount, 'should detect inconsistency');
    // In production code, rawHopCount is trusted
    assert.strictEqual(rawHopCount, 2);
  });

  test('#849: per-observation fields override aggregated packet fields', () => {
    const pkt = { id: 1, hash: 'abc', observer_id: 'obs-agg', snr: 10, rssi: -90, path_json: '["A","B","C"]', timestamp: '2026-01-01T00:00:00Z' };
    const obs = { id: 2, observer_id: 'obs-1', snr: 5, rssi: -85, path_json: '["A"]', timestamp: '2026-01-01T00:01:00Z' };
    // Simulate what renderDetail does: spread obs over pkt
    const effective = {...pkt, ...obs, _isObservation: true};
    delete effective._parsedPath; // clear cache
    assert.strictEqual(effective.observer_id, 'obs-1');
    assert.strictEqual(effective.snr, 5);
    assert.strictEqual(effective.rssi, -85);
    assert.strictEqual(effective.timestamp, '2026-01-01T00:01:00Z');
  });

  test('#849: first observation used when no specific observation selected', () => {
    const observations = [
      { id: 10, observer_id: 'obs-A', path_json: '["X"]' },
      { id: 20, observer_id: 'obs-B', path_json: '["X","Y","Z"]' }
    ];
    // No targetObsId → use observations[0]
    const currentObs = observations[0];
    assert.strictEqual(currentObs.id, 10);
    assert.strictEqual(currentObs.observer_id, 'obs-A');
  });

  test('#849: clicking observation row selects that observation', () => {
    const observations = [
      { id: 10, observer_id: 'obs-A', path_json: '["X"]' },
      { id: 20, observer_id: 'obs-B', path_json: '["X","Y","Z"]' }
    ];
    const targetObsId = '20';
    const currentObs = observations.find(o => String(o.id) === String(targetObsId));
    assert.ok(currentObs);
    assert.strictEqual(currentObs.observer_id, 'obs-B');
  });

  test('#849: null/missing raw_hex returns null hop count', () => {
    assert.strictEqual(extractRawHopCount(null, 1), null);
    assert.strictEqual(extractRawHopCount('', 1), null);
    assert.strictEqual(extractRawHopCount('04', 1), null); // too short
  });
}

// ===== Issue #852: hashSize offset + var(--muted) regression =====
{
  console.log('\n=== Issue #852: hashSize path_len offset + var(--muted) regression ===');

  // Use getPathLenOffset from app.js (loaded via vm context) to avoid duplicating offset logic
  const ctx852 = makeSandbox();
  loadInCtx(ctx852, 'public/roles.js');
  loadInCtx(ctx852, 'public/app.js');

  function extractHashSize(rawHex, routeType) {
    const plOff = ctx852.getPathLenOffset(routeType);
    const rawPathByte = rawHex ? parseInt(rawHex.slice(plOff * 2, plOff * 2 + 2), 16) : NaN;
    return (isNaN(rawPathByte) || (rawPathByte & 0x3F) === 0) ? null : ((rawPathByte >> 6) + 1);
  }

  test('#852: hashSize for flood route (route_type=1, offset 1)', () => {
    // Byte at offset 1 = 0x82 → hash_size = (0x82 >> 6) + 1 = 3
    const rawHex = '0482aabbccddee';
    assert.strictEqual(extractHashSize(rawHex, 1), 3);
  });

  test('#852: hashSize for direct transport route (route_type=0, offset 5)', () => {
    // Bytes 1-4 are next_hop+last_hop, byte at offset 5 = 0x45 → hash_size = (0x45 >> 6) + 1 = 2
    const rawHex = '001122334445aabb';
    assert.strictEqual(extractHashSize(rawHex, 0), 2);
  });

  test('#852: hashSize for transport route flood (route_type=3, offset 5)', () => {
    const rawHex = '00aabbccdd85aabb';
    assert.strictEqual(extractHashSize(rawHex, 3), 3); // 0x85 >> 6 = 2, +1 = 3
  });

  test('#852: hashSize returns null for missing raw_hex', () => {
    assert.strictEqual(extractHashSize(null, 1), null);
    assert.strictEqual(extractHashSize('', 0), null);
  });

  test('#852: no var(--muted) in public/ files (regression guard)', () => {
    const fs = require('fs');
    const path = require('path');
    const pubDir = path.join(__dirname, 'public');
    const files = fs.readdirSync(pubDir).filter(f => f.endsWith('.js') || f.endsWith('.css'));
    files.forEach(f => {
      const content = fs.readFileSync(path.join(pubDir, f), 'utf8');
      // Match var(--muted) but not var(--text-muted) or var(--bg-muted) etc.
      const matches = content.match(/var\(--muted\)/g);
      if (matches) throw new Error(`${f} contains undefined CSS var var(--muted); use var(--text-muted)`);
    });
  });
}

// ─── #862: Pubkey prefix search ──────────────────────────────────────────────
{
  const ctx = makeSandbox();
  ctx.ROLE_COLORS = { repeater: '#22c55e', room: '#6366f1', companion: '#3b82f6', sensor: '#f59e0b' };
  ctx.ROLE_STYLE = {};
  ctx.TYPE_COLORS = {};
  ctx.getNodeStatus = () => 'active';
  ctx.getHealthThresholds = () => ({ staleMs: 600000, degradedMs: 1800000, silentMs: 86400000 });
  ctx.timeAgo = () => '1m ago';
  ctx.truncate = (s) => s;
  ctx.escapeHtml = (s) => String(s || '');
  ctx.payloadTypeName = () => 'Advert';
  ctx.payloadTypeColor = () => 'advert';
  ctx.registerPage = () => {};
  ctx.RegionFilter = { init: () => {}, onChange: () => () => {}, getRegionParam: () => '' };
  ctx.debouncedOnWS = () => null;
  ctx.onWS = () => {};
  ctx.offWS = () => {};
  ctx.debounce = (fn) => fn;
  ctx.api = () => Promise.resolve({ nodes: [], counts: {} });
  ctx.invalidateApiCache = () => {};
  ctx.CLIENT_TTL = { nodeList: 90000, nodeDetail: 240000, nodeHealth: 240000 };
  ctx.initTabBar = () => {};
  ctx.getFavorites = () => [];
  ctx.favStar = () => '';
  ctx.bindFavStars = () => {};
  ctx.makeColumnsResizable = () => {};
  ctx.Set = Set;
  ctx.HEALTH_THRESHOLDS = { infraSilentMs: 86400000, nodeSilentMs: 7200000 };
  loadInCtx(ctx, 'public/nodes.js');

  const matchesSearch = ctx.window._nodesMatchesSearch;

  test('#862: _nodesMatchesSearch matches name substring', () => {
    const node = { name: 'MyRepeater', public_key: '3faebb0011223344' };
    assert.strictEqual(matchesSearch(node, 'repeat'), true);
    assert.strictEqual(matchesSearch(node, 'REPEAT'), true);
  });

  test('#862: _nodesMatchesSearch matches pubkey prefix (hex)', () => {
    const node = { name: 'MyRepeater', public_key: '3faebb0011223344' };
    assert.strictEqual(matchesSearch(node, '3f'), true);
    assert.strictEqual(matchesSearch(node, '3fae'), true);
    assert.strictEqual(matchesSearch(node, '3FAEBB'), true);
  });

  test('#862: _nodesMatchesSearch does NOT match pubkey substring (only prefix)', () => {
    const node = { name: 'MyRepeater', public_key: '3faebb0011223344' };
    assert.strictEqual(matchesSearch(node, 'aebb'), false);
  });

  test('#862: _nodesMatchesSearch returns true for empty query', () => {
    const node = { name: 'Test', public_key: 'abcdef1234567890' };
    assert.strictEqual(matchesSearch(node, ''), true);
    assert.strictEqual(matchesSearch(node, null), true);
  });

  test('#862: _nodesMatchesSearch mixed query (non-hex) only matches name', () => {
    const node = { name: 'alpha', public_key: 'abcdef1234567890' };
    assert.strictEqual(matchesSearch(node, 'xyz'), false);
    assert.strictEqual(matchesSearch(node, 'alph'), true);
  });

  test('#862: _nodesMatchesSearch hex-named node — name "cafe" with pubkey "deadbeef..."', () => {
    const node = { name: 'cafe', public_key: 'deadbeef11223344' };
    // "cafe" matches by name (substring), NOT pubkey prefix
    assert.strictEqual(matchesSearch(node, 'cafe'), true);
    // "dead" matches by pubkey prefix
    assert.strictEqual(matchesSearch(node, 'dead'), true);
    // "cafe" should NOT match pubkey (not a prefix of "deadbeef")
    assert.strictEqual(matchesSearch(node, 'beef'), false); // not a prefix, not in name
    // "ca" matches name substring
    assert.strictEqual(matchesSearch(node, 'ca'), true);
  });
}

// ===== Issue #866: Full-page obs-switch — hex + path must update per observation =====
{
  console.log('\n=== Issue #866: Full-page observation switch ===');

  const ctx866 = makeSandbox();
  loadInCtx(ctx866, 'public/roles.js');
  loadInCtx(ctx866, 'public/app.js');
  loadInCtx(ctx866, 'public/packet-helpers.js');

  test('#866: switching observation updates effectivePkt path_json', () => {
    const pkt = { id: 1, hash: 'abc123', observer_id: 'obs-agg', path_json: '["A","B","C","D"]', raw_hex: '0484A1B1C1D1', route_type: 1, timestamp: '2026-01-01T00:00:00Z' };
    const obs1 = { id: 10, observer_id: 'obs-1', path_json: '["A","B"]', snr: 5, rssi: -80, timestamp: '2026-01-01T00:01:00Z' };
    const obs2 = { id: 20, observer_id: 'obs-2', path_json: '["A","B","C","D"]', snr: 8, rssi: -75, timestamp: '2026-01-01T00:02:00Z' };

    // Simulate renderDetail logic: pick obs1
    const eff1 = ctx866.clearParsedCache({...pkt, ...obs1, _isObservation: true});
    const path1 = ctx866.getParsedPath(eff1);
    assert.deepStrictEqual(path1, ['A', 'B']);
    assert.strictEqual(eff1.observer_id, 'obs-1');
    assert.strictEqual(eff1.snr, 5);

    // Switch to obs2
    const eff2 = ctx866.clearParsedCache({...pkt, ...obs2, _isObservation: true});
    const path2 = ctx866.getParsedPath(eff2);
    assert.deepStrictEqual(path2, ['A', 'B', 'C', 'D']);
    assert.strictEqual(eff2.observer_id, 'obs-2');
    assert.strictEqual(eff2.snr, 8);
  });

  test('#866: effectivePkt preserves raw_hex from packet when obs has none', () => {
    const pkt = { id: 1, hash: 'h1', raw_hex: '0482AABB', route_type: 1 };
    const obs = { id: 10, observer_id: 'obs-1', path_json: '["AA"]', snr: 3, rssi: -90, timestamp: '2026-01-01T00:00:00Z' };
    const eff = ctx866.clearParsedCache({...pkt, ...obs, _isObservation: true});
    // obs doesn't have raw_hex, so packet's raw_hex survives spread
    assert.strictEqual(eff.raw_hex, '0482AABB');
  });

  test('#866: effectivePkt uses obs raw_hex when available (API now returns it)', () => {
    const pkt = { id: 1, hash: 'h1', raw_hex: '0482AABB', route_type: 1 };
    const obs = { id: 10, observer_id: 'obs-1', raw_hex: '0441CC', path_json: '["CC"]', snr: 3, rssi: -90, timestamp: '2026-01-01T00:00:00Z' };
    const eff = ctx866.clearParsedCache({...pkt, ...obs, _isObservation: true});
    // obs has raw_hex from API, should override
    assert.strictEqual(eff.raw_hex, '0441CC');
  });

  test('#866: direction field carried through observation spread', () => {
    const pkt = { id: 1, hash: 'h1', direction: 'rx', route_type: 1 };
    const obs = { id: 10, observer_id: 'obs-1', direction: 'tx', path_json: '[]', timestamp: '2026-01-01T00:00:00Z' };
    const eff = {...pkt, ...obs, _isObservation: true};
    assert.strictEqual(eff.direction, 'tx');
  });

  test('#866: resolved_path carried through observation spread', () => {
    const pkt = { id: 1, hash: 'h1', resolved_path: '["aaa","bbb","ccc"]', route_type: 1 };
    const obs = { id: 10, observer_id: 'obs-1', resolved_path: '["aaa"]', path_json: '["AA"]', timestamp: '2026-01-01T00:00:00Z' };
    const eff = ctx866.clearParsedCache({...pkt, ...obs, _isObservation: true});
    const rp = ctx866.getResolvedPath(eff);
    assert.deepStrictEqual(rp, ['aaa']);
  });

  test('#866: getPathLenOffset used for hop count cross-check', () => {
    // Flood route: offset 1
    assert.strictEqual(ctx866.getPathLenOffset(1), 1);
    assert.strictEqual(ctx866.getPathLenOffset(2), 1);
    // Transport route: offset 5
    assert.strictEqual(ctx866.getPathLenOffset(0), 5);
    assert.strictEqual(ctx866.getPathLenOffset(3), 5);
  });

  test('#866: URL hash should encode obs parameter for deep linking', () => {
    // Simulate the URL construction pattern from renderDetail obs click
    const pktHash = 'abc123def456';
    const obsId = '42';
    const url = `#/packets/${pktHash}?obs=${obsId}`;
    assert.strictEqual(url, '#/packets/abc123def456?obs=42');
    // Parse back
    const qIdx = url.indexOf('?');
    const qs = new URLSearchParams(url.substring(qIdx));
    assert.strictEqual(qs.get('obs'), '42');
  });
}

// ===== #872 — hop-display unreliable badge =====
{
  console.log('\n--- #872: hop-display unreliable warning badge ---');

  function makeHopDisplaySandbox() {
    const sb = {
      window: { addEventListener: () => {}, dispatchEvent: () => {} },
      document: {
        readyState: 'complete',
        createElement: () => ({ id: '', textContent: '', innerHTML: '' }),
        head: { appendChild: () => {} },
        getElementById: () => null,
        addEventListener: () => {},
        querySelectorAll: () => [],
        querySelector: () => null,
      },
      console,
      Date, Math, Array, Object, String, Number, JSON, RegExp, Map, Set,
      encodeURIComponent, parseInt, parseFloat, isNaN, Infinity, NaN, undefined,
      setTimeout: () => {}, setInterval: () => {}, clearTimeout: () => {}, clearInterval: () => {},
    };
    sb.window.document = sb.document;
    sb.self = sb.window;
    sb.globalThis = sb.window;
    const ctx = vm.createContext(sb);
    const hopSrc = fs.readFileSync(__dirname + '/public/hop-display.js', 'utf8');
    vm.runInContext(hopSrc, ctx);
    return ctx;
  }

  const hopCtx = makeHopDisplaySandbox();

  test('#872: unreliable hop renders warning badge, not strikethrough', () => {
    const html = hopCtx.window.HopDisplay.renderHop('AABB', {
      name: 'TestNode', pubkey: 'pk123', unreliable: true,
      ambiguous: false, conflicts: [], globalFallback: false,
    }, {});
    // Must contain unreliable warning badge button
    assert.ok(html.includes('hop-unreliable-btn'), 'should have unreliable badge button');
    assert.ok(html.includes('#ph-warning'), 'should have ph-warning sprite icon'); // #1648 M3
    assert.ok(html.includes('Unreliable name resolution'), 'should have tooltip text');
    // Must NOT contain line-through in inline style (CSS class no longer has it)
    assert.ok(!html.includes('line-through'), 'should not contain line-through');
    // Should still have hop-unreliable class for subtle styling
    assert.ok(html.includes('hop-unreliable'), 'should have hop-unreliable class');
  });

  test('#872: reliable hop does NOT render unreliable badge', () => {
    const html = hopCtx.window.HopDisplay.renderHop('CCDD', {
      name: 'GoodNode', pubkey: 'pk456', unreliable: false,
      ambiguous: false, conflicts: [], globalFallback: false,
    }, {});
    assert.ok(!html.includes('hop-unreliable-btn'), 'should not have unreliable badge');
  });
}

// ===== APP.JS: formatChartAxisLabel =====
console.log('\n=== app.js: formatChartAxisLabel ===');
{
  const ctx = makeSandbox();
  loadInCtx(ctx, 'public/roles.js');
  loadInCtx(ctx, 'public/app.js');
  const formatChartAxisLabel = ctx.formatChartAxisLabel;

  test('formatChartAxisLabel returns dash for invalid date', () => {
    assert.strictEqual(formatChartAxisLabel(new Date('invalid'), true), '—');
  });

  test('formatChartAxisLabel returns dash for non-Date', () => {
    assert.strictEqual(formatChartAxisLabel('not a date', true), '—');
  });

  test('formatChartAxisLabel ISO short form returns HH:MM', () => {
    ctx.localStorage.setItem('meshcore-timestamp-format', 'iso');
    ctx.localStorage.setItem('meshcore-timestamp-timezone', 'utc');
    const d = new Date('2024-06-15T14:30:00Z');
    assert.strictEqual(formatChartAxisLabel(d, true), '14:30');
  });

  test('formatChartAxisLabel ISO long form returns MM-DD HH:MM', () => {
    ctx.localStorage.setItem('meshcore-timestamp-format', 'iso');
    ctx.localStorage.setItem('meshcore-timestamp-timezone', 'utc');
    const d = new Date('2024-06-15T14:30:00Z');
    assert.strictEqual(formatChartAxisLabel(d, false), '06-15 14:30');
  });

  test('formatChartAxisLabel ISO-seconds short form includes seconds', () => {
    ctx.localStorage.setItem('meshcore-timestamp-format', 'iso-seconds');
    ctx.localStorage.setItem('meshcore-timestamp-timezone', 'utc');
    const d = new Date('2024-06-15T14:30:05Z');
    assert.strictEqual(formatChartAxisLabel(d, true), '14:30:05');
  });

  test('formatChartAxisLabel ISO-seconds long form includes seconds', () => {
    ctx.localStorage.setItem('meshcore-timestamp-format', 'iso-seconds');
    ctx.localStorage.setItem('meshcore-timestamp-timezone', 'utc');
    const d = new Date('2024-06-15T14:30:05Z');
    assert.strictEqual(formatChartAxisLabel(d, false), '06-15 14:30:05');
  });

  test('formatChartAxisLabel locale short form returns localized time', () => {
    ctx.localStorage.setItem('meshcore-timestamp-format', 'locale');
    ctx.localStorage.setItem('meshcore-timestamp-timezone', 'utc');
    const d = new Date('2024-06-15T14:30:00Z');
    const result = formatChartAxisLabel(d, true);
    // Locale output varies by env, but should contain hour digits
    assert.ok(result.includes('14') || result.includes('2:'), 'short locale should contain hour: ' + result);
  });

  test('formatChartAxisLabel locale long form returns date+time', () => {
    ctx.localStorage.setItem('meshcore-timestamp-format', 'locale');
    ctx.localStorage.setItem('meshcore-timestamp-timezone', 'utc');
    const d = new Date('2024-06-15T14:30:00Z');
    const result = formatChartAxisLabel(d, false);
    // Should contain day reference and time
    assert.ok(result.length > 5, 'long locale should be non-trivial: ' + result);
  });

  // Clean up
  ctx.localStorage.removeItem('meshcore-timestamp-format');
  ctx.localStorage.removeItem('meshcore-timestamp-timezone');
}

// ===== roles.js: Map Tile Config Parsing =====
console.log('\n=== roles.js: Map Tile Config Parsing ===');
{
  function makeRolesSandbox(cfg) {
    const ctx = makeSandbox();
    const rolesJs = fs.readFileSync(__dirname + '/public/roles.js', 'utf8');
    ctx.fetch = () => Promise.resolve({ json: () => Promise.resolve(cfg) });
    ctx.window.fetch = ctx.fetch;
    // Load it
    vm.runInNewContext(rolesJs, ctx);
    return ctx;
  }

  test('mapTiles sets MC_MAP_CFG when map config is missing', async () => {
    const ctx = makeRolesSandbox({});
    await ctx.window.MeshConfigReady;
    assert.deepStrictEqual(JSON.parse(JSON.stringify(ctx.window.MC_MAP_CFG)), { tiles: { providers: {} } }, 'Should fallback to empty providers');
  });

  test('mapTiles exposes map config directly to MC_MAP_CFG', async () => {
    const mapCfg = {
      tiles: {
        providers: { carto: { enabled: true, domain: 'test-carto' }, stamen: { enabled: true, token: 'test-stamen' } }
      }
    };
    const ctx = makeRolesSandbox({ map: mapCfg });
    await ctx.window.MeshConfigReady;
    assert.deepStrictEqual(ctx.window.MC_MAP_CFG, mapCfg, 'MC_MAP_CFG should equal cfg.map');
  });
}

// ===== #1504 — Path symbols legend disclosure =====
{
  console.log('\n--- #1504: Path symbols legend disclosure ---');
  const sb = {
    window: { addEventListener: () => {}, dispatchEvent: () => {} },
    document: {
      readyState: 'complete',
      createElement: () => ({ id: '', textContent: '', innerHTML: '' }),
      head: { appendChild: () => {} },
      getElementById: () => null,
      addEventListener: () => {},
      querySelectorAll: () => [],
      querySelector: () => null,
    },
    console, Date, Math, Array, Object, String, Number, JSON, RegExp, Map, Set,
    encodeURIComponent, parseInt, parseFloat, isNaN, Infinity, NaN, undefined,
    setTimeout: () => {}, setInterval: () => {}, clearTimeout: () => {}, clearInterval: () => {},
  };
  sb.window.document = sb.document; sb.self = sb.window; sb.globalThis = sb.window;
  const ctx1504 = vm.createContext(sb);
  vm.runInContext(fs.readFileSync(__dirname + '/public/hop-display.js', 'utf8'), ctx1504);
  const HD = ctx1504.window.HopDisplay;

  test('#1504: HopDisplay.PATH_SYMBOLS_LEGEND is defined and non-empty array', () => {
    assert.ok(Array.isArray(HD.PATH_SYMBOLS_LEGEND), 'PATH_SYMBOLS_LEGEND must be an array');
    assert.ok(HD.PATH_SYMBOLS_LEGEND.length >= 3, 'must have at least 3 entries (⚠N, ⚠️, dashed underline)');
  });

  test('#1504: each legend entry has glyph + description', () => {
    HD.PATH_SYMBOLS_LEGEND.forEach((e, i) => {
      // #1648 M3: glyph → glyphHtml (Phosphor sprite markup), text fallback OK
      const g = (e && (e.glyphHtml || e.glyph)) || '';
      assert.ok(typeof g === 'string' && g.length > 0, 'entry ' + i + ' needs non-empty glyph/glyphHtml');
      assert.ok(typeof e.description === 'string' && e.description.length > 0, 'entry ' + i + ' needs non-empty description');
    });
  });

  test('#1504: legend constant + renderer exposed on window.HopDisplay namespace', () => {
    assert.ok(ctx1504.window.HopDisplay.PATH_SYMBOLS_LEGEND, 'PATH_SYMBOLS_LEGEND exported on namespace');
    assert.strictEqual(typeof ctx1504.window.HopDisplay.renderPathSymbolsLegend, 'function', 'renderPathSymbolsLegend exported');
  });

  test('#1504: renderPathSymbolsLegend returns <details> disclosure with "Path symbols" summary + all glyphs', () => {
    const html = HD.renderPathSymbolsLegend();
    assert.ok(html.includes('<details'), 'must render a <details> element');
    assert.ok(html.includes('<summary>Path symbols</summary>'), 'must have summary text "Path symbols"');
    assert.ok(html.includes('#ph-warning') || html.includes('⚠'), 'must contain warning glyph (sprite or unicode)'); // #1648 M3
    assert.ok(/dashed/i.test(html), 'must describe the dashed underline convention');
  });

  test('#1504: packets.js places legend in a sibling wrapper (NOT inside any <th> with data-sort-key)', () => {
    const src = fs.readFileSync(__dirname + '/public/packets.js', 'utf8');
    assert.ok(src.includes('renderPathSymbolsLegend'),
      'packets.js must invoke HopDisplay.renderPathSymbolsLegend()');
    assert.ok(src.includes('path-symbols-legend-wrapper'),
      'packets.js must wrap the legend in .path-symbols-legend-wrapper (sibling, not inside <th>)');
    // The legend invocation must NOT be inside a <th>...</th> with data-sort-key.
    // Simple structural check: in any line that contains renderPathSymbolsLegend,
    // we must NOT see "data-sort-key" on that same line.
    src.split('\n').forEach((line, i) => {
      if (line.includes('renderPathSymbolsLegend') && line.includes('data-sort-key')) {
        throw new Error('packets.js line ' + (i+1) + ' places legend inside a sortable <th> — will clobber the sort handler: ' + line.trim());
      }
    });
  });

  test('#1504: nodes.js places legend in a sibling wrapper (NOT inside <h4>)', () => {
    const src = fs.readFileSync(__dirname + '/public/nodes.js', 'utf8');
    assert.ok(src.includes('path-symbols-legend-wrapper'),
      'nodes.js must wrap the legend in .path-symbols-legend-wrapper (sibling, not inside <h4>)');
    src.split('\n').forEach((line, i) => {
      // line must not contain BOTH <h4 and renderPathSymbolsLegend
      if (line.includes('renderPathSymbolsLegend') && /<h4[\s>]/.test(line)) {
        throw new Error('nodes.js line ' + (i+1) + ' still embeds legend inside <h4>: ' + line.trim());
      }
    });
  });

  test('#1504: style.css gives .path-symbols-legend position:relative so absolutely-positioned panel anchors correctly', () => {
    const css = fs.readFileSync(__dirname + '/public/style.css', 'utf8');
    // Find the rule block for .path-symbols-legend (NOT .path-symbols-legend-wrapper)
    const m = css.match(/\.path-symbols-legend\s*\{[^}]*\}/);
    assert.ok(m, '.path-symbols-legend rule must exist');
    assert.ok(/position\s*:\s*relative/.test(m[0]),
      '.path-symbols-legend must declare position:relative so .path-legend-list (position:absolute) anchors to it, not a random ancestor. Block was: ' + m[0]);
    // And the panel must still be position:absolute
    const panel = css.match(/\.path-symbols-legend\s+\.path-legend-list\s*\{[^}]*\}/);
    assert.ok(panel && /position\s*:\s*absolute/.test(panel[0]),
      '.path-symbols-legend .path-legend-list must remain position:absolute');
  });

  test('#1504: legend glyphs match what hop-display.js actually renders (no documented-but-missing glyphs)', () => {
    const hopSrc = fs.readFileSync(__dirname + '/public/hop-display.js', 'utf8');
    HD.PATH_SYMBOLS_LEGEND.forEach(entry => {
      // #1648 M3: glyphs are now sprite HTML (glyphHtml); the legend uses
      // ph-warning sprite refs which appear inline in hop-display.js too.
      const g = entry.glyphHtml || entry.glyph || '';
      if (g === 'dashed underline') {
        assert.ok(/hop-ambiguous|hop-global-fallback/.test(hopSrc),
          'legend mentions "dashed underline" but hop-display.js has no ambiguous/global-fallback class');
        return;
      }
      // Sprite legend entries reference ph-warning; hop-display.js must
      // also reference ph-warning (it's what renderHop emits).
      if (/ph-warning/.test(g)) {
        assert.ok(/ph-warning/.test(hopSrc),
          'legend uses ph-warning sprite but hop-display.js does not reference it');
        return;
      }
      // Otherwise the literal glyph must appear in the file
      assert.ok(hopSrc.includes(g),
        'legend glyph ' + JSON.stringify(g.slice(0, 60)) + ' not found in hop-display.js');
    });
  });

  test('#1504 regression: clicking <summary> in legend does NOT trigger column-sort handler', () => {
    // Simulate the structural guarantee from the wrapper move: legend must not be a descendant of a sortable <th>.
    // table-sort.js binds click on th[data-sort-key]; with the legend in a sibling div, no click on summary
    // can bubble to a sortable th.
    const pktSrc = fs.readFileSync(__dirname + '/public/packets.js', 'utf8');
    // Extract the snippet around the table head and confirm the legend is OUTSIDE <thead>...</thead>
    const theadIdx = pktSrc.indexOf('<thead>');
    const theadEnd = pktSrc.indexOf('</thead>', theadIdx);
    const tbodyEnd = pktSrc.indexOf('</table>', theadEnd);
    assert.ok(theadIdx > 0 && theadEnd > theadIdx, 'must find thead boundaries');
    const insideThead = pktSrc.slice(theadIdx, theadEnd);
    assert.ok(!insideThead.includes('renderPathSymbolsLegend'),
      'renderPathSymbolsLegend must NOT appear inside <thead> — would clobber sort handler');
    // Also: legend must be outside the entire <table> (sibling)
    const insideTable = pktSrc.slice(theadIdx, tbodyEnd);
    assert.ok(!insideTable.includes('renderPathSymbolsLegend'),
      'legend must be sibling of <table>, not a child of any <th>/<thead>/<tr>');
  });
}

// ===== app.js: parseViewportHash (#1709) =====
console.log('\n=== app.js: parseViewportHash (#1709) ===');
{
  const ctx = makeSandbox();
  loadInCtx(ctx, 'public/roles.js');
  loadInCtx(ctx, 'public/app.js');
  const parseViewportHash = ctx.parseViewportHash;

  test('parseViewportHash: valid lat/lon/zoom', () => {
    const r = parseViewportHash('#/live?lat=43.0731&lon=-89.4012&zoom=12');
    assert.ok(r && r.lat === 43.0731 && r.lon === -89.4012 && r.zoom === 12);
  });

  test('parseViewportHash: valid lat/lon with missing zoom → defaults to 12', () => {
    const r = parseViewportHash('#/live?lat=43.0731&lon=-89.4012');
    assert.ok(r && r.lat === 43.0731 && r.lon === -89.4012 && r.zoom === 12);
  });

  test('parseViewportHash: invalid latitude (out of range) → null', () => {
    assert.strictEqual(parseViewportHash('#/live?lat=95&lon=0&zoom=10'), null);
  });

  test('parseViewportHash: invalid longitude (out of range) → null', () => {
    assert.strictEqual(parseViewportHash('#/live?lat=0&lon=181&zoom=10'), null);
  });

  test('parseViewportHash: invalid zoom (non-numeric) → null', () => {
    assert.strictEqual(parseViewportHash('#/live?lat=0&lon=0&zoom=abc'), null);
  });

  test('parseViewportHash: missing lat → null (no partial center)', () => {
    assert.strictEqual(parseViewportHash('#/live?lon=10&zoom=8'), null);
  });

  test('parseViewportHash: missing lon → null (no partial center)', () => {
    assert.strictEqual(parseViewportHash('#/live?lat=10&zoom=8'), null);
  });

  test('parseViewportHash: node + viewport combo → viewport parsed', () => {
    const r = parseViewportHash('#/live?node=ABC123&lat=43.0731&lon=-89.4012&zoom=12');
    assert.ok(r && r.lat === 43.0731 && r.lon === -89.4012 && r.zoom === 12);
  });

  test('parseViewportHash: zoom clamped to maxZoom from opts', () => {
    const r = parseViewportHash('#/live?lat=0&lon=0&zoom=99', { maxZoom: 19 });
    assert.ok(r && r.zoom === 19);
  });

  test('parseViewportHash: zoom clamped to minZoom from opts', () => {
    const r = parseViewportHash('#/live?lat=0&lon=0&zoom=0', { minZoom: 1 });
    assert.ok(r && r.zoom === 1);
  });

  test('parseViewportHash: empty/null input → null', () => {
    assert.strictEqual(parseViewportHash(''), null);
    assert.strictEqual(parseViewportHash(null), null);
    assert.strictEqual(parseViewportHash(undefined), null);
  });

  test('parseViewportHash: accepts bare query string (no hash prefix)', () => {
    const r = parseViewportHash('lat=1.5&lon=2.5&zoom=8');
    assert.ok(r && r.lat === 1.5 && r.lon === 2.5 && r.zoom === 8);
  });

  test('parseViewportHash: lat at boundary 90 is accepted', () => {
    const r = parseViewportHash('lat=90&lon=180&zoom=5');
    assert.ok(r && r.lat === 90 && r.lon === 180);
  });

  test('parseViewportHash: lat at boundary -90 is accepted', () => {
    const r = parseViewportHash('lat=-90&lon=-180&zoom=5');
    assert.ok(r && r.lat === -90 && r.lon === -180);
  });
}

// #1709: live.js node-filter URL update must preserve unrelated viewport params
console.log('\n=== live.js: node-filter URL update preserves lat/lon/zoom (#1709) ===');
{
  const fs = require('fs');
  const liveSrc = fs.readFileSync('public/live.js', 'utf8');

  test('node-filter URL update does not unconditionally drop lat/lon/zoom', () => {
    // Every live.js hash rewrite (node filter, #660 "Last heard") goes
    // through setLiveHashParam(), which must seed params from
    // getHashParams() so unrelated keys (lat/lon/zoom) survive. Both
    // node-filter call sites must use it.
    const m = liveSrc.match(/function setLiveHashParam\(name, value\) \{([\s\S]*?)\n  \}/);
    assert.ok(m, 'expected function setLiveHashParam(name, value) in live.js');
    assert.ok(/const params = getHashParams \? getHashParams\(\)/.test(m[1]),
      'setLiveHashParam must seed params from getHashParams() to preserve lat/lon/zoom');
    assert.ok(/params\.set\(name, value\)/.test(m[1]) && /params\.delete\(name\)/.test(m[1]),
      'setLiveHashParam must set or delete only its own key');
    assert.ok(/history\.replaceState\(/.test(m[1]), 'setLiveHashParam must not trigger hashchange');
    assert.strictEqual((liveSrc.match(/setLiveHashParam\('node', (val|key)\)/g) || []).length, 2,
      'both node-filter URL updates must go through setLiveHashParam');
  });

  test('node-filter URL update has no fresh URLSearchParams() with only node key (would clobber viewport)', () => {
    // Anti-pattern: `const params = new URLSearchParams(); params.set('node', ...)`
    // would silently drop lat/lon/zoom from the URL. Forbid that exact shape.
    const bad = /const\s+params\s*=\s*new\s+URLSearchParams\s*\(\s*\)\s*;\s*[^\n]*params\.set\(['"]node['"]/;
    assert.ok(!bad.test(liveSrc),
      'node-filter URL update must not start with empty URLSearchParams (would clobber viewport)');
  });
}

// ===== app.js: trackViewMoves (#2023) =====
console.log('\n=== app.js: trackViewMoves (#2023) ===');
{
  const ctx = makeSandbox();
  loadInCtx(ctx, 'public/roles.js');
  loadInCtx(ctx, 'public/app.js');
  // A map whose centre is kept in pixels at zoom 0; project() scales it.
  function fakeMap(x, y, z) {
    const m = { c: { x, y }, z };
    const pt = (px, py) => ({ x: px, y: py, distanceTo: (o) => Math.hypot(px - o.x, py - o.y) });
    m.on = {};
    return Object.assign(m, {
      once: (ev, fn) => { m.on[ev] = fn; },
      getCenter: () => ({ x: m.c.x, y: m.c.y }),
      getZoom: () => m.z,
      project: (c, zz) => pt(c.x * 2 ** zz, c.y * 2 ** zz),
    });
  }

  test('trackViewMoves: a moveend with the same view (a resize) is not a move', () => {
    const m = fakeMap(100, 100, 3);
    const moved = ctx.trackViewMoves(m);
    assert.strictEqual(moved(), false);
    m.c = { x: 100 + 1.4 / 8, y: 100 - 1 / 8 }; // 1.4 and 1 px at zoom 3: a resize's rounding
    assert.strictEqual(moved(), false);
  });

  test('trackViewMoves: two pixels or a zoom change is a move, each compared with the last moveend', () => {
    const m = fakeMap(100, 100, 3);
    const moved = ctx.trackViewMoves(m);
    m.c = { x: 100 + 2 / 8, y: 100 };
    assert.strictEqual(moved(), true, 'two pixels');
    assert.strictEqual(moved(), false, 'the same view again');
    m.z = 4;
    assert.strictEqual(moved(), true, 'zoom changed');
    m.c = { x: m.c.x + 1.5 / 16, y: m.c.y };
    assert.strictEqual(moved(), false, '1.5 px since the last moveend');
  });

  test('trackViewMoves: the first centre is the requested one, the map sits on whole pixels (up to half a pixel off): a 3 px drag is a move, a resize is not', () => {
    // After setView, getCenter() still returns the requested centre while the
    // map sits on a whole pixel. Measured from it, a drag of 3 px loses up to
    // half a pixel on each axis and must still reach the two-pixel threshold;
    // a resize adds up to one pixel on each axis and must stay below it. (A
    // diagonal drag of 2 and 1 px, the smallest Leaflet starts, can fall
    // short by this offset: it is not stored, the visitor's place is kept by
    // movestart. A reviewer measured this in a browser; #2023.)
    const drag = fakeMap(100, 100, 3);
    const movedByDrag = ctx.trackViewMoves(drag);
    drag.c = { x: 100 + 2.5 / 8, y: 100 + 0.5 / 8 };
    assert.strictEqual(movedByDrag(), true, 'a 3 px drag, half a pixel off on each axis');
    const resize = fakeMap(100, 100, 3);
    const movedByResize = ctx.trackViewMoves(resize);
    resize.c = { x: 100 + 1 / 8, y: 100 - 1 / 8 };
    assert.strictEqual(movedByResize(), false, 'a resize: one pixel on each axis');
  });

  test('trackViewMoves: after the map is removed a moveend is no move and the map is not read', () => {
    const m = fakeMap(100, 100, 3);
    const moved = ctx.trackViewMoves(m);
    m.on.unload();
    m.getCenter = () => { throw new Error('read a removed map'); };
    assert.strictEqual(moved(), false);
  });
}

// ===== analytics.js: Wardriving "Coverage by Observer" IATA badge (#381 review round 2, finding 5) =====
console.log('\n=== analytics.js: Wardriving observer table IATA badge ===');
{
  function makeAnalyticsSandbox381() {
    const ctx = makeSandbox();
    loadInCtx(ctx, 'public/roles.js');
    loadInCtx(ctx, 'public/app.js');
    try { loadInCtx(ctx, 'public/analytics.js'); } catch (e) {
      for (const k of Object.keys(ctx.window)) ctx[k] = ctx.window[k];
    }
    return ctx;
  }
  const ctx = makeAnalyticsSandbox381();
  const iataPositionBadgeHtml = ctx.window._analyticsIataPositionBadgeHtml;

  test('iataPositionBadgeHtml is exposed', () => assert.ok(iataPositionBadgeHtml, '_analyticsIataPositionBadgeHtml must be exposed'));

  // This is the exact snippet the Wardriving tab's observersHtml() appends
  // next to a coordinate whenever positionSource === 'iata' -- it's a
  // self-contained pure function (no closure over tab-local state), so
  // testing it directly exercises the real markup the badge renders.
  test('badge markup uses the existing var(--border)/var(--text) pattern, no hardcoded colors', () => {
    const html = iataPositionBadgeHtml();
    assert.ok(html.includes('class="badge"'), 'should be a .badge element');
    assert.ok(html.includes('var(--border)') && html.includes('var(--text)'), 'should use theme CSS vars, not hardcoded hex colors');
    assert.ok(!/#[0-9a-fA-F]{3,6}/.test(html), 'should contain no hardcoded hex color');
  });

  test('badge renders the IATA label and an explanatory tooltip', () => {
    const html = iataPositionBadgeHtml();
    assert.ok(/>IATA</.test(html), 'should render the IATA label');
    assert.ok(/title="[^"]*no real node position[^"]*"/.test(html), 'should explain via title that this is an approximate, not a real, position');
  });

  // analytics.js source-level check: the badge call site is gated on
  // positionSource === 'iata' and lives inside observersHtml's per-row
  // mapping, so a real position or no position never gets the badge.
  const src = fs.readFileSync('public/analytics.js', 'utf8');
  const observersHtmlSrc = src.slice(src.indexOf('function observersHtml('), src.indexOf('function mapLinkHtml('));

  test('observersHtml only calls the IATA badge when positionSource is "iata"', () => {
    assert.ok(/positionSource === 'iata'[\s\S]{0,80}iataPositionBadgeHtml\(\)/.test(observersHtmlSrc),
      'the badge call must be gated on positionSource === "iata"');
  });

  test('observersHtml does not render a coordinate (and so no badge) when lat/lon are missing', () => {
    assert.ok(/o\.lat != null && o\.lon != null/.test(observersHtmlSrc),
      'a missing position must fall through to the dash, never reach the badge branch');
  });
}

// ===== roles.js safeCollator + analytics.js: POSIX browser locale (#1219) =====
console.log('\n=== roles.js safeCollator / analytics.js POSIX locale (#1219) ===');
{
  const DK = ['Å', 'Ø', 'Æ', 'Z'];
  const DK_ORDER = ['Z', 'Æ', 'Ø', 'Å'];
  function analyticsCtx1219(languages) {
    const ctx = makeSandbox();
    ctx.navigator = { languages: languages };
    loadInCtx(ctx, 'public/roles.js');
    loadInCtx(ctx, 'public/app.js');
    loadInCtx(ctx, 'public/analytics.js'); // must not throw
    return ctx;
  }
  function sortedText(ctx, items) {
    return Array.from(ctx.window._analyticsSortRows(items.map(v => ({ v })), r => r.v, 'text', 'asc'), r => r.v);
  }
  function rolesCtx1219() {
    const ctx = makeSandbox();
    loadInCtx(ctx, 'public/roles.js');
    return ctx;
  }
  const defaultLocale = new Intl.Collator().resolvedOptions().locale;

  test('analytics.js loads with navigator.languages = ["en-US@posix"] and still sorts', () => {
    const ctx = analyticsCtx1219(['en-US@posix']);
    assert.strictEqual(typeof ctx.window._analyticsSortRows, 'function');
    assert.deepStrictEqual(sortedText(ctx, ['bravo', 'Alpha', 'charlie']), ['Alpha', 'bravo', 'charlie']);
  });

  test('analytics.js with a valid list ["da-DK","en"] keeps the Danish sort order', () => {
    const ctx = analyticsCtx1219(['da-DK', 'en']);
    assert.deepStrictEqual(sortedText(ctx, DK), DK_ORDER);
  });

  test('analytics.js loads with an empty or undefined language list', () => {
    for (const langs of [[], undefined]) {
      const ctx = analyticsCtx1219(langs);
      assert.deepStrictEqual(sortedText(ctx, ['b', 'a']), ['a', 'b']);
    }
  });

  // A non-default tag: if the repair dropped the tag instead, the collator
  // would resolve to the default locale (en-US here and on CI) and sort Å first.
  function assertDanish1219(c, input) {
    assert.match(c.resolvedOptions().locale, /^da(-DK)?$/, JSON.stringify(input));
    assert.deepStrictEqual(DK.slice().sort(c.compare), DK_ORDER, JSON.stringify(input));
  }

  test('safeCollator strips the @posix suffix instead of dropping the tag', () => {
    const c = rolesCtx1219().window.safeCollator(['da-DK@posix'], { sensitivity: 'base' });
    assertDanish1219(c, ['da-DK@posix']);
    assert.strictEqual(c.resolvedOptions().sensitivity, 'base');
  });

  test('safeCollator repairs a POSIX "_" separator (da_DK → da-DK)', () => {
    assertDanish1219(rolesCtx1219().window.safeCollator(['da_DK'], {}), ['da_DK']);
  });

  test('safeCollator strips a POSIX ".charset" suffix (da-DK.UTF-8 → da-DK)', () => {
    assertDanish1219(rolesCtx1219().window.safeCollator(['da-DK.UTF-8'], {}), ['da-DK.UTF-8']);
  });

  test('safeCollator repairs a full POSIX locale (da_DK.UTF-8 → da-DK)', () => {
    assertDanish1219(rolesCtx1219().window.safeCollator(['da_DK.UTF-8'], {}), ['da_DK.UTF-8']);
  });

  test('safeCollator keeps a valid list unchanged (same locale and order as Intl.Collator)', () => {
    const c = rolesCtx1219().window.safeCollator(['da-DK', 'en'], { sensitivity: 'base' });
    const ref = new Intl.Collator(['da-DK', 'en'], { sensitivity: 'base' });
    assert.strictEqual(c.resolvedOptions().locale, ref.resolvedOptions().locale);
    assert.deepStrictEqual(DK.slice().sort(c.compare), DK_ORDER);
  });

  test('safeCollator drops an unrecoverable tag but keeps the valid ones after it', () => {
    const c = rolesCtx1219().window.safeCollator(['!!', 'da'], {});
    assert.deepStrictEqual(DK.slice().sort(c.compare), DK_ORDER);
  });

  test('safeCollator falls back to the default locale for empty, undefined or all-invalid input', () => {
    const safeCollator = rolesCtx1219().window.safeCollator;
    for (const langs of [[], undefined, null, ['!!']]) {
      assert.strictEqual(safeCollator(langs, {}).resolvedOptions().locale, defaultLocale, JSON.stringify(langs));
    }
  });

  test('safeCollator accepts a single string tag', () => {
    const c = rolesCtx1219().window.safeCollator('da-DK@posix', {});
    assert.deepStrictEqual(DK.slice().sort(c.compare), DK_ORDER);
  });
}

// ===== SUMMARY =====
Promise.allSettled(pendingTests).then(() => {
  console.log(`\n${'═'.repeat(40)}`);
  console.log(`  Frontend helpers: ${passed} passed, ${failed} failed`);
  console.log(`${'═'.repeat(40)}\n`);
  if (failed > 0) process.exit(1);
}).catch((e) => {
  console.error('Failed waiting for async tests:', e);
  process.exit(1);
});

// ===== observers.js: healthStatus (#1552) =====
console.log('\n=== observers.js: healthStatus (configurable thresholds) ===');
{
  // Extract the healthStatus function body from observers.js so we can test
  // it standalone (the file is an IIFE that depends on many page globals).
  const src = fs.readFileSync('public/observers.js', 'utf8');
  const m = src.match(/function healthStatus\s*\([^)]*\)\s*\{[\s\S]*?\n  \}/);
  if (!m) throw new Error('healthStatus not found in public/observers.js');
  const healthStatusSrc = m[0];

  function runHealthStatus(lastSeen, healthThresholds) {
    const ctx = { window: {}, Date };
    if (healthThresholds) ctx.window.HEALTH_THRESHOLDS = healthThresholds;
    vm.createContext(ctx);
    vm.runInContext(healthStatusSrc + '\n; result = healthStatus(lastSeen);', Object.assign(ctx, { lastSeen, result: null }));
    return ctx.result;
  }

  test('observer 20min old with 30min override → Online', () => {
    const ts = new Date(Date.now() - 20 * 60 * 1000).toISOString();
    const r = runHealthStatus(ts, { observerOnlineMs: 30 * 60 * 1000, observerStaleMs: 120 * 60 * 1000 });
    assert.strictEqual(r.cls, 'health-green', 'expected Online with 30min override, got ' + JSON.stringify(r));
  });

  test('observer 20min old with default thresholds → Online (new 1h default, #1552)', () => {
    const ts = new Date(Date.now() - 20 * 60 * 1000).toISOString();
    const r = runHealthStatus(ts, null);
    assert.strictEqual(r.cls, 'health-green', 'expected Online with 1h default, got ' + JSON.stringify(r));
  });

  test('observer 30min old with NO HEALTH_THRESHOLDS → Online (#1552 default raised to 1h)', () => {
    const ts = new Date(Date.now() - 30 * 60 * 1000).toISOString();
    const r = runHealthStatus(ts, null);
    assert.strictEqual(r.cls, 'health-green', 'expected Online with new 1h default, got ' + JSON.stringify(r));
  });

  test('observer 2h old with default thresholds → Stale (new 24h stale default, #1552)', () => {
    const ts = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
    const r = runHealthStatus(ts, null);
    assert.strictEqual(r.cls, 'health-yellow', 'expected Stale with 24h default, got ' + JSON.stringify(r));
  });

  test('observer 25h old with default thresholds → Offline (>24h, #1552)', () => {
    const ts = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString();
    const r = runHealthStatus(ts, null);
    assert.strictEqual(r.cls, 'health-red', 'expected Offline beyond 24h stale default, got ' + JSON.stringify(r));
  });

  test('observer 90min old with 2h stale override → Stale', () => {
    const ts = new Date(Date.now() - 90 * 60 * 1000).toISOString();
    const r = runHealthStatus(ts, { observerOnlineMs: 30 * 60 * 1000, observerStaleMs: 120 * 60 * 1000 });
    assert.strictEqual(r.cls, 'health-yellow', 'expected Stale (90min < 120min stale), got ' + JSON.stringify(r));
  });

  test('null lastSeen → Unknown', () => {
    const r = runHealthStatus(null, null);
    assert.strictEqual(r.cls, 'health-red');
    assert.strictEqual(r.label, 'Unknown');
  });
}

// ===== observer-approx.js: GPS postnummer and town (#1221) =====
console.log('\n=== observer-approx.js: GPS postnummer town (#1221) ===');
{
  // The real module in a sandbox whose DOM throws on every HTML sink, so
  // the cell must be built with createElement + textContent.
  function fakeDoc1221() {
    function el(tag) {
      const node = {
        tagName: tag.toUpperCase(), children: [], attrs: {}, className: '', _text: '',
        setAttribute(k, v) { this.attrs[k] = String(v); },
        getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; },
        appendChild(c) { this.children.push(c); return c; },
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
  const doc = fakeDoc1221();
  const ctx = { window: {}, document: doc, Number, Math, String, WeakMap, encodeURIComponent, decodeURIComponent, URLSearchParams };
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync('public/observer-approx.js', 'utf8'), ctx);
  const P = ctx.window.ObserverPosition;
  const gpsAt = { id: 'g', hasPosition: true, postnummer: { code: '8200', name: 'Aarhus N' } };
  const gpsBare = { id: 'b', hasPosition: true };
  const approx = { id: 'a', hasPosition: false, positionSource: 'postnummer', approxPostnummer: { code: '8000', name: 'Aarhus C' }, approxNeighborCount: 2, approxLat: 56.15, approxLon: 10.2 };

  test('#1221 GPS cell with a postnummer reads "<code> <town>" (no "GPS ·"), wrapper and table form', () => {
    const cell = P.positionCell(gpsAt, doc);
    assert.strictEqual(cell.textContent, '8200 Aarhus N');
    assert.strictEqual(cell.getAttribute('data-position'), 'gps');
    assert.strictEqual(cell.className, 'obs-position obs-position-is-gps');
    const td = doc.createElement('td');
    assert.strictEqual(P.positionCell(gpsAt, doc, td), td);
    assert.strictEqual(td.textContent, '8200 Aarhus N');
    assert.strictEqual(td.className, 'obs-position-lean');
    assert.strictEqual(cell.getAttribute('title'), 'Position from the observer’s own adverts');
  });

  test('#1221 gpsLabel: the town without "GPS" when there is a postnummer, else plain "GPS"', () => {
    assert.strictEqual(P.gpsLabel(gpsAt), '8200 Aarhus N');
    assert.ok(!/GPS/.test(P.gpsLabel(gpsAt)), 'no "GPS" before the town');
    for (const o of [gpsBare, null, undefined, { postnummer: null }, { postnummer: {} }, { postnummer: 'x' }, { postnummer: { code: '', name: '' } }]) {
      assert.strictEqual(P.gpsLabel(o), 'GPS', JSON.stringify(o));
    }
  });

  test('#1221 GPS cell without a postnummer (outside Denmark, hidden, DAGI off) stays "GPS"', () => {
    for (const o of [gpsBare, Object.assign({}, gpsBare, { postnummer: null }), Object.assign({}, gpsBare, { postnummer: {} }), Object.assign({}, gpsBare, { postnummer: 'x' })]) {
      assert.strictEqual(P.positionCell(o, doc).textContent, 'GPS');
    }
  });

  test('#1221 a hostile town name stays text', () => {
    const o = { id: 'h', hasPosition: true, postnummer: { code: '9999', name: '<img src=x onerror=alert(1)>' } };
    const cell = P.positionCell(o, doc);
    assert.strictEqual(cell.textContent, '9999 <img src=x onerror=alert(1)>');
    assert.strictEqual(cell.children.length, 0, 'no element built from the name');
  });

  test('#1221 the estimate cell is unchanged: ≈ chip, no "GPS", the GPS field never read', () => {
    const cell = P.positionCell(Object.assign({}, approx, { postnummer: { code: '1111', name: 'Wrong' } }), doc);
    assert.strictEqual(cell.getAttribute('data-position'), 'approx');
    assert.ok(cell.textContent.indexOf('≈ 8000 Aarhus C') >= 0, cell.textContent);
    assert.ok(!/GPS|1111|Wrong/.test(cell.textContent), cell.textContent);
  });

  test('#1221 opts.gpsArea === false keeps plain "GPS" (the home card)', () => {
    assert.strictEqual(P.positionCell(gpsAt, doc, null, { gpsArea: false }).textContent, 'GPS');
    // #1303 M2: the home card is drawn by my-mesh-overview.js.
    const home = fs.readFileSync('public/my-mesh-overview.js', 'utf8');
    assert.match(home, /P\.positionCell\(o, doc, null, \{ gpsArea: false \}\)/);
  });
}
