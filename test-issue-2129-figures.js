// test-issue-2129-figures.js — #2129: four figures a visitor read wrongly.
// vm.createContext on the real files; the counts are made here.
'use strict';
const vm = require('vm');
const fs = require('fs');
const assert = require('assert');

let passed = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log('  ✅ ' + name); }
  catch (e) { failed++; console.log('  ❌ ' + name + ': ' + e.message); }
}
const flush = () => new Promise((r) => setTimeout(r, 0));
const read = (f) => fs.readFileSync(__dirname + '/public/' + f, 'utf8');

function fakeEl(id) {
  return { id, innerHTML: '', textContent: '', value: '', dataset: {}, _listeners: {},
    addEventListener(e, fn) { this._listeners[e] = fn; },
    querySelectorAll() { return []; }, querySelector() { return null; } };
}

// ---- point 1: Clock Health chips ------------------------------------------
function analyticsSandbox(rows) {
  const sb = {
    window: {}, document: { getElementById: () => null, querySelectorAll: () => [], querySelector: () => null,
      addEventListener() {}, createElement: () => ({ style: {}, setAttribute() {}, appendChild() {} }), documentElement: { style: {}, setAttribute() {} } },
    location: { hash: '#/analytics', search: '' }, console, localStorage: { getItem: () => null, setItem() {} },
    navigator: {}, setTimeout, clearTimeout, setInterval() {}, clearInterval() {},
    fetch: () => Promise.resolve({ json: () => Promise.resolve(rows), ok: true }),
    requestAnimationFrame() {}, cancelAnimationFrame() {},
    registerPage() {}, api: () => Promise.resolve({}), timeAgo: () => 'x', onWS() {}, offWS() {}, connectWS() {},
    invalidateApiCache() {}, makeColumnsResizable() {}, initTabBar() {}, IATA_COORDS_GEO: {},
    AreaFilter: { areaQueryString: () => '', init() {}, onChange() {} },
    RegionFilter: { init() {}, onChange() {}, regionQueryString: () => '' },
    URLSearchParams, encodeURIComponent, Intl, Date, Math, JSON, Map, Set, Promise,
  };
  sb.self = sb; sb.globalThis = sb;
  // roles.js's createDrawTickets (#2112): one request per case, always the newest.
  sb.window.createDrawTickets = () => ({ take: () => () => true, retire() {} });
  sb.window.SKEW_SEVERITY_COLORS = { ok: 'g', warning: 'y', critical: 'o', absurd: 'p', bimodal_clock: 'a', no_clock: 'm' };
  sb.SKEW_SEVERITY_COLORS = sb.window.SKEW_SEVERITY_COLORS;
  sb.SKEW_SEVERITY_LABELS = sb.window.SKEW_SEVERITY_LABELS = { ok: 'OK', warning: 'Warning', critical: 'Critical', absurd: 'Absurd', bimodal_clock: 'Bimodal', no_clock: 'No Clock' };
  sb.SKEW_SEVERITY_ORDER = { no_clock: 0, bimodal_clock: 1, absurd: 2, critical: 3, warning: 4, ok: 5 };
  sb.window.safeCollator = () => new Intl.Collator();
  sb.window.currentSkewValue = () => 0; sb.currentSkewValue = () => 0;
  sb.window.formatSkew = sb.formatSkew = () => '0s';
  sb.renderSkewBadge = () => ''; sb.esc = (s) => String(s);
  const ctx = vm.createContext(sb);
  try { vm.runInContext(read('analytics.js'), ctx); } catch (e) { sb.__loadError = e; }
  return sb;
}

(async () => {
  console.log('\n=== #2129 point 1: Clock Health chips ===');
  const sev = (s, n) => Array.from({ length: n }, (_, i) => ({ pubkey: s + i, nodeName: s + i, severity: s, driftPerDaySec: 0 }));
  const rows = [].concat(sev('ok', 4), sev('warning', 2), sev('no_clock', 7), sev('bimodal_clock', 3));
  await test('the chips count no_clock and bimodal_clock, and add up to All', async () => {
    const sb = analyticsSandbox(rows);
    if (sb.__loadError) throw sb.__loadError;
    const render = sb.window._analyticsRenderClockHealthTab;
    assert.strictEqual(typeof render, 'function', '_analyticsRenderClockHealthTab must be exposed');
    sb.window._analyticsSetCurrentTab('clock-health');
    const el = fakeEl('x');
    await render(el);
    const html = el.innerHTML;
    const chip = (label) => { const m = html.match(new RegExp(label + ' \\((\\d+)\\)<\\/button>')); return m ? Number(m[1]) : null; };
    assert.strictEqual(chip('All'), 16, String(html).slice(0, 400));
    assert.strictEqual(chip('No Clock'), 7, 'No Clock chip: ' + html.slice(0, 600));
    assert.strictEqual(chip('Bimodal'), 3, 'Bimodal chip');
    const sum = ['OK', 'Warning', 'Critical', 'Absurd', 'Bimodal', 'No Clock'].reduce((a, l) => a + (chip(l) || 0), 0);
    assert.strictEqual(sum, 16, 'chips add up to All');
  });
  await test('a bimodal chip only appears when some node is bimodal', async () => {
    const sb = analyticsSandbox(sev('ok', 2));
    sb.window._analyticsSetCurrentTab('clock-health');
    const el = fakeEl('x');
    await sb.window._analyticsRenderClockHealthTab(el);
    assert.ok(!/Bimodal/.test(el.innerHTML));
    assert.ok(/No Clock \(0\)/.test(el.innerHTML));
  });

  // ---- point 2: Home figures --------------------------------------------
  console.log('\n=== #2129 point 2: Home figures ===');
  function homeHtml(stats) {
    const el = fakeEl('homeStats');
    const sb = {
      window: {}, document: { getElementById: (id) => (id === 'homeStats' ? el : null), addEventListener() {}, querySelectorAll: () => [], querySelector: () => null },
      console, location: { hash: '' }, localStorage: { getItem: () => null, setItem() {} }, navigator: {},
      setTimeout, clearTimeout, setInterval() {}, clearInterval() {},
      api: () => Promise.resolve(stats), registerPage() {}, CLIENT_TTL: { nodeSearch: 1 }, Intl, Date, Math, JSON, Map, Set, Promise,
    };
    sb.self = sb; sb.globalThis = sb;
    const ctx = vm.createContext(sb);
    try { vm.runInContext(read('home.js'), ctx); } catch (e) { /* seams are set at the end of the IIFE */ }
    return { sb, el };
  }
  await test('Home names packets and receptions, with thousands separators', async () => {
    const { sb, el } = homeHtml({ totalTransmissions: 295163, packetsLast24h: 857908, totalNodes: 2018, totalObservers: 31 });
    assert.strictEqual(typeof sb.window._homeLoadStatsForTest, 'function', '_homeLoadStatsForTest must be exposed');
    await sb.window._homeLoadStatsForTest(); await flush();
    const h = el.innerHTML;
    assert.ok(h.includes('295,163'), h);
    assert.ok(h.includes('857,908'), h);
    assert.ok(/Packets stored/.test(h), 'first figure says packets');
    assert.ok(/Receptions 24h/.test(h), 'second figure says receptions');
    assert.ok(!/>Transmissions</.test(h) && !/>Last 24h</.test(h), 'old labels gone');
    assert.ok(h.includes('>2018<') && h.includes('>31<'), 'Nodes and Observers unchanged');
  });
  await test('Home shows a dash when a figure is missing', async () => {
    const { sb, el } = homeHtml({});
    await sb.window._homeLoadStatsForTest(); await flush();
    assert.ok((el.innerHTML.match(/—/g) || []).length === 4, el.innerHTML);
  });

  // ---- point 3: New Nodes / Node Changes --------------------------------
  console.log('\n=== #2129 point 3: newest 200 ===');
  function toolSandbox(file, key, fixtureKey, rows) {
    const store = {};
    const get = (id) => store[id] || (store[id] = fakeEl(id));
    const asked = [];
    const sb = { window: {}, document: { getElementById: get, querySelectorAll: () => [], querySelector: () => null },
      location: { hash: '' }, api: (p) => { asked.push(p); return Promise.resolve({ [fixtureKey]: rows }); },
      URLSearchParams, registerPage() {}, timeAgo: (s) => s, encodeURIComponent, console, makeColumnsResizable() {} };
    sb.self = sb; sb.globalThis = sb;
    const ctx = vm.createContext(sb);
    vm.runInContext(read('list-cap-note.js'), ctx);
    vm.runInContext(read(file), ctx);
    return { sb, store, asked, start: async () => { sb.window[key].init({ innerHTML: '' }); await flush(); } };
  }
  const nn = (n, from) => Array.from({ length: n }, (_, i) => ({ publicKey: 'k'.repeat(60) + String(i).padStart(4, '0'), name: 'N' + i, role: 'repeater', areas: [], foreign: false, firstSeen: new Date(Date.parse(from) + i * 3600e3).toISOString() }));
  await test('New Nodes: a full 200 says newest 200 and since when', async () => {
    const t = toolSandbox('new-nodes.js', 'NewNodesTool', 'newNodes', nn(200, '2026-11-03T00:00:00Z'));
    await t.start();
    const s = t.store['new-nodes-status'].textContent;
    assert.ok(/200 of the newest 200 new nodes, since 2026-11-03/.test(s), s);
    assert.ok(t.asked[0].endsWith('limit=200'));
  });
  await test('New Nodes: fewer than 200 is complete, text unchanged', async () => {
    const t = toolSandbox('new-nodes.js', 'NewNodesTool', 'newNodes', nn(12, '2026-11-03T00:00:00Z'));
    await t.start();
    assert.strictEqual(t.store['new-nodes-status'].textContent, '12 of 12 new nodes');
  });
  const nc = (n, from) => Array.from({ length: n }, (_, i) => ({ id: i, publicKey: 'k'.repeat(60) + String(i).padStart(4, '0'), name: 'N' + i, role: 'repeater', foreign: false, changeType: 'role', oldValue: 'a', newValue: 'b', detectedAt: new Date(Date.parse(from) + i * 3600e3).toISOString() }));
  await test('Node Changes: a full 200 says newest 200 and since when', async () => {
    const t = toolSandbox('node-changes.js', 'NodeChangesTool', 'nodeChanges', nc(200, '2026-10-01T00:00:00Z'));
    await t.start();
    const s = t.store['node-changes-status'].textContent;
    assert.ok(/200 of the newest 200 changes, since 2026-10-01/.test(s), s);
  });
  await test('Node Changes: fewer than 200 is complete, text unchanged', async () => {
    const t = toolSandbox('node-changes.js', 'NodeChangesTool', 'nodeChanges', nc(1, '2026-10-01T00:00:00Z'));
    await t.start();
    assert.strictEqual(t.store['node-changes-status'].textContent, '1 of 1 change');
  });
  await test('listCapSince: the date is the oldest row, not the first', () => {
    const t = toolSandbox('new-nodes.js', 'NewNodesTool', 'newNodes', []);
    const rows = [{ d: '2026-05-02T00:00:00Z' }, { d: '2026-05-01T23:00:00Z' }, { d: '2026-05-03T00:00:00Z' }];
    assert.strictEqual(t.sb.window.listCapSince(rows, 3, 'd'), '2026-05-01');
    assert.strictEqual(t.sb.window.listCapSince(rows, 4, 'd'), null);
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
