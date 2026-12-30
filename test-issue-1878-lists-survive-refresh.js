/**
 * #1878 — Analytics: an open list folds at the 60 s refresh.
 *
 * Foreign Traffic, Wardriving and Areas fold each list to its top 10 rows
 * behind a "Show all N" button and draw the whole tab again every 60 s and
 * on theme-refresh; the Prefix Tool draws itself again on theme-refresh.
 * Each redraw folded what the reader had opened. These tests drive the real
 * public/analytics.js (vm.createContext) with a stubbed api() and a small
 * fake page: what the redraw reads before it replaces the tab, and the HTML
 * it writes from that (rows, "Show fewer", the new count). Clicks, focus
 * and the reader's place are covered in a browser by
 * test-issue-1878-lists-survive-refresh-e2e.js.
 */
'use strict';

const vm = require('vm');
const fs = require('fs');
const assert = require('assert');

let passed = 0, failed = 0;
async function testAsync(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  ✅ ${name}`);
  } catch (e) {
    failed++;
    console.log(`  ❌ ${name}: ${e.message}`);
  }
}

function makeSandbox() {
  const ctx = {
    window: { addEventListener: () => {}, dispatchEvent: () => {} },
    document: {
      readyState: 'complete',
      activeElement: null,
      createElement: () => ({ id: '', textContent: '', innerHTML: '' }),
      head: { appendChild: () => {} },
      getElementById: () => null,
      addEventListener: () => {},
      querySelectorAll: () => [],
      querySelector: () => null,
      documentElement: { style: {} },
    },
    console, Date, Infinity, Math, Array, Object, String, Number, JSON, RegExp,
    Error, TypeError, parseInt, parseFloat, isNaN, isFinite,
    encodeURIComponent, decodeURIComponent,
    setTimeout: () => {}, clearTimeout: () => {},
    fetch: () => Promise.resolve({ json: () => Promise.resolve({}) }),
    performance: { now: () => Date.now() },
    localStorage: (() => { const s = {}; return { getItem: k => s[k] || null, setItem: (k, v) => { s[k] = String(v); }, removeItem: k => { delete s[k]; } }; })(),
    location: { hash: '' },
    getHashParams: function () { return new URLSearchParams((ctx.location.hash.split('?')[1] || '')); },
    CustomEvent: class CustomEvent {},
    Map, Set, Promise, URLSearchParams,
    addEventListener: () => {},
    dispatchEvent: () => {},
    requestAnimationFrame: () => {},
  };
  // The tab's 60 s refresh: kept so a test can run it as the page would.
  ctx.__intervals = [];
  ctx.setInterval = function (fn) { ctx.__intervals.push(fn); return ctx.__intervals.length; };
  ctx.clearInterval = function () {};
  vm.createContext(ctx);
  return ctx;
}

function loadInCtx(ctx, file) {
  if (!ctx.__payloadLabelsLoaded && file !== 'public/payload-labels.js') {
    ctx.__payloadLabelsLoaded = true;
    vm.runInContext(fs.readFileSync('public/payload-labels.js', 'utf8'), ctx);
  }
  vm.runInContext(fs.readFileSync(file, 'utf8'), ctx);
  for (const k of Object.keys(ctx.window)) ctx[k] = ctx.window[k];
}

function makeAnalyticsSandbox(apiStub, nodes) {
  const ctx = makeSandbox();
  ctx.getComputedStyle = () => ({ getPropertyValue: () => '' });
  ctx.registerPage = () => {};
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
  ctx.__nodes = nodes || [];
  ctx.fetchAllNodes = async () => ({ nodes: ctx.__nodes });
  ctx.api = apiStub || (() => Promise.resolve({}));
  try { loadInCtx(ctx, 'public/analytics.js'); } catch (e) {
    for (const k of Object.keys(ctx.window)) ctx[k] = ctx.window[k];
  }
  // roles.js fetches its geo filter on load; none here, so every node passes.
  ctx.window.MC_GEO_FILTER = null;
  return ctx;
}

// A focusable control in a fake list: matches() answers for the one
// selector the tab passes, attributes answer by name.
function fakeControl(o) {
  const attrs = o.attrs || {};
  return {
    matches: (sel) => !!o.toggleSel && sel === o.toggleSel,
    hasAttribute: (a) => Object.prototype.hasOwnProperty.call(attrs, a),
    getAttribute: (a) => (Object.prototype.hasOwnProperty.call(attrs, a) ? attrs[a] : null),
  };
}

// A list container as a redraw finds it: whether it is open, its sorted
// header (Areas) and the control in it that has the focus.
function fakeList(o) {
  return {
    dataset: { listOpen: o.open ? 'true' : 'false' },
    querySelector(sel) {
      if (o.sort && sel.indexOf('th[data-sort-col]') === 0) {
        return { dataset: { sortCol: o.sort.col }, getAttribute: (k) => (k === 'aria-sort' ? (o.sort.dir === 'asc' ? 'ascending' : 'descending') : null) };
      }
      return null;
    },
    querySelectorAll: () => [],
    contains: (n) => !!o.focus && n === o.focus,
  };
}

// The tab's root (#analyticsContent): its list containers by id.
function fakeRoot(lists) {
  return {
    innerHTML: '',
    querySelector(sel) {
      const m = /^#([\w-]+)$/.exec(sel);
      return (m && lists && lists[m[1]]) || null;
    },
    querySelectorAll: () => [],
  };
}

function section(html, id) {
  const start = html.indexOf('id="' + id + '"');
  assert.ok(start > -1, 'section ' + id + ' is drawn');
  const next = html.indexOf('<h4', start);
  return html.slice(start, next > -1 ? next : undefined);
}

// Runs the tab's 60 s refresh as its timer does (the callback does not
// return the load), then lets the load's promises settle.
// The timer stops itself unless its tab is the one shown, in the page.
async function runRefresh(ctx, tab, el) {
  ctx.window._analyticsSetCurrentTab(tab);
  ctx.document.getElementById = (id) => (id === 'analyticsContent' ? el : null);
  ctx.__intervals[ctx.__intervals.length - 1]();
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
}

// Opens the tab, then draws it: renderTab only draws the open tab, and a
// tab's answer draws only while its tab is open (#1881).
const RENDER = { 'foreign-traffic': 'ForeignTraffic', wardriving: 'Wardriving', areas: 'Areas' };
function renderOpen(ctx, tab, el, redraw) {
  ctx.window._analyticsSetCurrentTab(tab);
  return ctx.window['_analyticsRender' + RENDER[tab] + 'Tab'](el, redraw);
}

const range = (n) => Array.from({ length: n }, (_, i) => i);

(async () => {
  console.log('\n=== #1878 topNListKeep: what a redraw keeps of the "Show all" lists ===');

  await testAsync('#1878 topNListKeep: per list, open, sort and the focused control', async () => {
    const ctx = makeAnalyticsSandbox();
    const keepOf = ctx.window._analyticsTopNListKeep;
    assert.strictEqual(typeof keepOf, 'function', 'analytics.js exposes _analyticsTopNListKeep');
    const toggle = fakeControl({ toggleSel: '[data-x-toggle]' });
    const header = fakeControl({ attrs: { 'data-sort-col': 'total' } });
    const sender = fakeControl({ attrs: { 'data-wd-sender': 'Alice', 'data-wd-since': 'S', 'data-wd-until': 'U' } });
    const root = fakeRoot({
      a: fakeList({ open: true, focus: toggle }),
      b: fakeList({ open: false, sort: { col: 'area', dir: 'asc' }, focus: header }),
      c: fakeList({ open: true, focus: sender }),
    });
    ctx.document.activeElement = toggle;
    let k = JSON.parse(JSON.stringify(keepOf(root, ['a', 'b', 'c', 'gone'], '[data-x-toggle]')));
    assert.deepStrictEqual(k.a, { expanded: true, sort: null, focus: { toggle: true } });
    assert.deepStrictEqual(k.b, { expanded: false, sort: { col: 'area', dir: 'asc' }, focus: null });
    assert.ok(!('gone' in k), 'a list not on the page is not kept');
    ctx.document.activeElement = header;
    k = JSON.parse(JSON.stringify(keepOf(root, ['b'], '[data-x-toggle]')));
    assert.deepStrictEqual(k.b.focus, { attrs: { 'data-sort-col': 'total' } });
    // A Wardriving Session by its sender and start, not its end, which an
    // ongoing session moves on at each refresh.
    ctx.document.activeElement = sender;
    k = JSON.parse(JSON.stringify(keepOf(root, ['c'], '[data-x-toggle]')));
    assert.deepStrictEqual(k.c.focus, { attrs: { 'data-wd-sender': 'Alice', 'data-wd-since': 'S' } });
  });

  await testAsync('#1878 topNListKeep: null on another tab (none of the lists on the page)', async () => {
    const ctx = makeAnalyticsSandbox();
    assert.strictEqual(ctx.window._analyticsTopNListKeep(fakeRoot({}), ['a', 'b'], '[data-x-toggle]'), null);
  });

  console.log('\n=== #1878 Foreign Traffic ===');

  // 12 repeaters relaying unscoped traffic, 12 foreign nodes (nothing passes
  // a geo filter of a 1 m box far away).
  const ftNodes = (n) => range(n).map((i) => ({
    public_key: 'pk' + String(i).padStart(4, '0'), name: 'Relay' + i, role: 'repeater',
    unscoped_relay_count_24h: 100 - i, relay_count_24h: 200, lat: 10, lon: 10, last_seen: '2026-12-01T00:00:00Z',
  }));

  await testAsync('#1878 Foreign Traffic: the 60 s refresh keeps an open list open, with the new rows and count', async () => {
    const ctx = makeAnalyticsSandbox(() => Promise.resolve(null), ftNodes(12));
    const el = fakeRoot({});
    await renderOpen(ctx, 'foreign-traffic', el);
    assert.ok(section(el.innerHTML, 'foreignTrafficRelays').includes('Show all 12 repeaters'), 'folded at first');
    assert.strictEqual(ctx.__intervals.length, 1, 'the tab starts its 60 s refresh');
    // The reader opened the relays list; 13 repeaters now.
    const html0 = el.innerHTML;
    Object.assign(el, fakeRoot({ foreignTrafficRelays: fakeList({ open: true }), foreignTrafficFlaggedNodes: fakeList({ open: false }) }));
    el.innerHTML = html0;
    ctx.__nodes = ftNodes(13);
    await runRefresh(ctx, 'foreign-traffic', el);
    const relays = section(el.innerHTML, 'foreignTrafficRelays');
    assert.ok(relays.includes('Relay12'), 'every row of the new answer is shown: ' + relays.length);
    assert.ok(relays.includes('Show fewer') && relays.includes('aria-expanded="true"'), 'the list is still open');
  });

  await testAsync('#1878 Foreign Traffic: a folded list stays folded, and its count is the new one', async () => {
    const ctx = makeAnalyticsSandbox(() => Promise.resolve(null), ftNodes(12));
    const el = fakeRoot({ foreignTrafficRelays: fakeList({ open: false }) });
    await renderOpen(ctx, 'foreign-traffic', el);
    ctx.__nodes = ftNodes(14);
    await runRefresh(ctx, 'foreign-traffic', el);
    const relays = section(el.innerHTML, 'foreignTrafficRelays');
    assert.ok(relays.includes('Show all 14 repeaters') && !relays.includes('Relay12'), relays.slice(-400));
  });

  await testAsync('#1878 Foreign Traffic: theme-refresh (redraw) keeps the list open and the old tab until the answer', async () => {
    let release;
    const gate = new Promise((r) => { release = r; });
    const ctx = makeAnalyticsSandbox(() => Promise.resolve(null), ftNodes(12));
    ctx.fetchAllNodes = async () => { await gate; return { nodes: ctx.__nodes }; };
    const el = fakeRoot({ foreignTrafficRelays: fakeList({ open: true }) });
    el.innerHTML = 'OLD TAB';
    const done = renderOpen(ctx, 'foreign-traffic', el, true);
    assert.strictEqual(el.innerHTML, 'OLD TAB', 'no "Loading" placeholder over the tab while the new answer is on its way');
    release();
    await done;
    assert.ok(section(el.innerHTML, 'foreignTrafficRelays').includes('Relay11'), 'open after the redraw');
  });

  await testAsync('#1878 Foreign Traffic: coming back to the tab (no redraw) starts folded, with the placeholder', async () => {
    let release;
    const gate = new Promise((r) => { release = r; });
    const ctx = makeAnalyticsSandbox(() => Promise.resolve(null), ftNodes(12));
    ctx.fetchAllNodes = async () => { await gate; return { nodes: ctx.__nodes }; };
    const el = fakeRoot({ foreignTrafficRelays: fakeList({ open: true }) });
    const done = renderOpen(ctx, 'foreign-traffic', el);
    assert.ok(el.innerHTML.includes('Loading repeater relay stats'), 'placeholder as before');
    release();
    await done;
    assert.ok(!section(el.innerHTML, 'foreignTrafficRelays').includes('Relay11'), 'folded');
  });

  console.log('\n=== #1878 Wardriving ===');

  const wdResp = (nSenders, nSessions) => ({
    window: '24h', totalMessages: 100, timeSeries: [], signalTimeSeries: [],
    topSenders: range(nSenders).map((i) => ({ sender: 'S' + i, count: 50 - i })),
    sessions: range(nSessions).map((i) => ({ sender: 'S' + i, startTime: '2026-12-01T0' + (i % 10) + ':00:00Z', endTime: '2026-12-01T0' + (i % 10) + ':10:00Z', durationMinutes: 10, messageCount: 2, entryPointCount: 1, observerCount: 1, airtimeMs: 10 })),
    entryPoints: [], observers: [], gpsShares: [],
    discovery: { requests: 0, answers: 0, observerCount: 11, repeaterCount: 0, observers: range(11).map((i) => ({ observerName: 'Obs' + i, iata: 'X', requests: 20 - i })), repeaters: [], timeSeries: [], fixedStationsChecked: false },
  });

  await testAsync('#1878 Wardriving: the 60 s refresh keeps open lists open (senders, discovery observers), with the new rows', async () => {
    let resp = wdResp(12, 12);
    const ctx = makeAnalyticsSandbox((p) => Promise.resolve(p.indexOf('/analytics/wardriving') === 0 ? resp : { resolved: {} }));
    const el = fakeRoot({});
    await renderOpen(ctx, 'wardriving', el);
    const html0 = el.innerHTML;
    Object.assign(el, fakeRoot({
      wardrivingSenders: fakeList({ open: true }), wardrivingSessions: fakeList({ open: false }),
      wardrivingDiscoveryObservers: fakeList({ open: true }),
    }));
    el.innerHTML = html0;
    resp = wdResp(13, 13);
    await runRefresh(ctx, 'wardriving', el);
    const senders = section(el.innerHTML, 'wardrivingSenders');
    assert.ok(senders.includes('>S12<') && senders.includes('Show fewer'), 'senders open with the new 13th row');
    const sessions = section(el.innerHTML, 'wardrivingSessions');
    assert.ok(sessions.includes('Show all 13 sessions') && !sessions.includes('>S12<'), 'sessions folded, new count');
    const disc = el.innerHTML.slice(el.innerHTML.indexOf('id="wardrivingDiscoveryObservers"'), el.innerHTML.indexOf('id="wardrivingDiscoveryRepeaters"'));
    assert.ok(disc.includes('Obs10') && disc.includes('Show fewer'), 'discovery observers open');
  });

  await testAsync('#1878 Wardriving: coming back to the tab (no redraw) starts folded', async () => {
    const ctx = makeAnalyticsSandbox((p) => Promise.resolve(p.indexOf('/analytics/wardriving') === 0 ? wdResp(12, 12) : { resolved: {} }));
    const el = fakeRoot({ wardrivingSenders: fakeList({ open: true }) });
    await renderOpen(ctx, 'wardriving', el);
    assert.ok(section(el.innerHTML, 'wardrivingSenders').includes('Show all 12 senders'));
  });

  await testAsync('#1878 Wardriving: theme-refresh (redraw) keeps an open list open', async () => {
    const ctx = makeAnalyticsSandbox((p) => Promise.resolve(p.indexOf('/analytics/wardriving') === 0 ? wdResp(12, 12) : { resolved: {} }));
    const el = fakeRoot({ wardrivingSessions: fakeList({ open: true }) });
    await renderOpen(ctx, 'wardriving', el, true);
    assert.ok(section(el.innerHTML, 'wardrivingSessions').includes('Show fewer'));
  });

  console.log('\n=== #1878 Areas ===');

  const areasResp = (n) => ({
    density: range(n).map((i) => ({ areaKey: 'A' + i, label: 'Area' + String(i).padStart(2, '0'), total: 10 + i, active: 10, degraded: 0, silent: i % 3, roleCounts: {} })),
    bridgeNodes: [], positionGaps: [], unpositionedTotal: 0, unpositionedNoNeighborFix: 0, estimatedNodes: [],
  });

  await testAsync('#1878 Areas: the 60 s refresh keeps the open list and the chosen sort', async () => {
    let resp = areasResp(12);
    const ctx = makeAnalyticsSandbox((p) => Promise.resolve(p.indexOf('/analytics/areas') === 0 ? resp : {}));
    const el = fakeRoot({});
    await renderOpen(ctx, 'areas', el);
    const html0 = el.innerHTML;
    Object.assign(el, fakeRoot({ areasDensity: fakeList({ open: true, sort: { col: 'area', dir: 'asc' } }) }));
    el.innerHTML = html0;
    resp = areasResp(13);
    await runRefresh(ctx, 'areas', el);
    const d = section(el.innerHTML, 'areasDensity');
    assert.ok(d.includes('Area12') && d.includes('Show fewer'), 'open, with the 13th area');
    assert.ok(/data-sort-col="area"[^>]*aria-sort="ascending"/.test(d), 'sorted by Area, ascending');
    assert.ok(d.indexOf('Area00') < d.indexOf('Area01') && d.indexOf('Area01') < d.indexOf('Area12'), 'rows in Area order');
  });

  await testAsync('#1878 Areas: theme-refresh (redraw) keeps the sort without a placeholder; no redraw starts over', async () => {
    const ctx = makeAnalyticsSandbox((p) => Promise.resolve(p.indexOf('/analytics/areas') === 0 ? areasResp(12) : {}));
    const kept = () => fakeRoot({ areasDensity: fakeList({ open: false, sort: { col: 'total', dir: 'asc' } }) });
    let el = kept();
    el.innerHTML = 'OLD TAB';
    const p = renderOpen(ctx, 'areas', el, true);
    assert.strictEqual(el.innerHTML, 'OLD TAB', 'no placeholder over the tab');
    await p;
    assert.ok(/data-sort-col="total"[^>]*aria-sort="ascending"/.test(section(el.innerHTML, 'areasDensity')), 'sort kept');
    el = kept();
    await renderOpen(ctx, 'areas', el);
    assert.ok(!/aria-sort="ascending"/.test(section(el.innerHTML, 'areasDensity')), 'back to the default sort');
  });

  console.log('\n=== #1878 Prefix Tool ===');

  await testAsync('#1878 prefixPanelsKeep: the open overview, the open colliding-slices panels and the focused toggle', async () => {
    const ctx = makeAnalyticsSandbox();
    const keepOf = ctx.window._analyticsPrefixPanelsKeep;
    assert.strictEqual(typeof keepOf, 'function', 'analytics.js exposes _analyticsPrefixPanelsKeep');
    const btnOp1 = { dataset: { ptCollideToggle: 'op-1' } };
    const panels = [
      { dataset: { ptCollidePanel: 'op-1' }, style: { display: 'block' } },
      { dataset: { ptCollidePanel: 'theo-1' }, style: { display: 'none' } },
      { dataset: { ptCollidePanel: 'op-2' }, style: { display: 'block' } },
    ];
    const root = {
      querySelector: (sel) => (sel === '#ptOverviewBody' ? { style: { display: '' } } : null),
      querySelectorAll: (sel) => (sel === '[data-pt-collide-panel]' ? panels : []),
    };
    ctx.document.activeElement = btnOp1;
    assert.deepStrictEqual(JSON.parse(JSON.stringify(keepOf(root))), { overview: true, panels: ['op-1', 'op-2'], focus: 'op-1' });
    ctx.document.activeElement = null;
    const closed = {
      querySelector: (sel) => (sel === '#ptOverviewBody' ? { style: { display: 'none' } } : null),
      querySelectorAll: () => [],
    };
    assert.deepStrictEqual(JSON.parse(JSON.stringify(keepOf(closed))), { overview: false, panels: [], focus: null });
    assert.strictEqual(keepOf({ querySelector: () => null, querySelectorAll: () => [] }), null, 'nothing to keep before the tool is drawn');
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
})();
