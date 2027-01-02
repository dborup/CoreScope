// test-network-digest-tool.js — vm.createContext sandbox tests for
// public/network-digest.js (Tools > Network Digest page).
'use strict';
const vm = require('vm');
const fs = require('fs');
const assert = require('assert');

let passed = 0, failed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  ✅ ${name}`);
  } catch (e) {
    failed++;
    console.log(`  ❌ ${name}: ${e.message}`);
  }
}

function makeDigest(overrides) {
  return Object.assign({
    window: '7d',
    since: '2026-07-22T10:00:00Z',
    newNodes: 3,
    roleChanges: 1,
    nameChanges: 0,
    positionMoves: 2,
    resurrections: 1,
    areaBreakdown: [{ label: 'Area A', count: 2 }],
  }, overrides);
}

function createSandbox(digestFixture) {
  const docStore = {};
  const apiCalls = [];
  function fakeEl(id) {
    if (!docStore[id]) {
      docStore[id] = {
        id: id,
        innerHTML: '',
        textContent: '',
        value: '',
        dataset: {},
        _listeners: {},
        addEventListener: function (evt, fn) { this._listeners[evt] = fn; },
        querySelectorAll: function () { return []; },
        querySelector: function () { return null; },
      };
    }
    return docStore[id];
  }

  const sandbox = {
    window: { RetryNotice: { show: function (host, text, onRetry) { host.innerHTML = '[retry-notice] ' + text; host.__retry = onRetry; return {}; }, landed: function () { return false; } } },
    document: {
      getElementById: (id) => fakeEl(id),
      querySelectorAll: () => [],
      querySelector: () => null,
    },
    location: { hash: '#/tools/network-digest' },
    api: (path) => {
      apiCalls.push(path);
      return Promise.resolve(typeof digestFixture === 'function' ? digestFixture(path) : digestFixture);
    },
    URLSearchParams: URLSearchParams,
    registerPage: function () {},
    timeAgo: (iso) => 'TIME_AGO(' + iso + ')',
    encodeURIComponent: encodeURIComponent,
    console: console,
    __docStore: docStore,
    __apiCalls: apiCalls,
  };
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;
  const ctx = vm.createContext(sandbox);
  const src = fs.readFileSync(__dirname + '/public/network-digest.js', 'utf8');
  vm.runInContext(src, ctx);
  return sandbox;
}

function initWith(digestFixture) {
  const sb = createSandbox(digestFixture);
  const container = { innerHTML: '' };
  sb.window.NetworkDigestTool.init(container);
  sb.__container = container;
  return sb;
}

function waitForLoad() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

// ---------- #1042 M3 helpers ----------
const { makeDoc } = require('./tests/fake-dom');

// A value from the vm's realm, compared as plain JSON.
function plain(v) { return JSON.parse(JSON.stringify(v)); }

// The sandbox above plus the M3 parts: url-state.js, a location and history
// shared by window and the globals, a fake-dom document for the sections,
// the scope line and the DAGI control's container, and optionally a fake
// DagiFilter (opts.dagi) or the real dagi-filter.js over a stubbed config
// (opts.realDagi).
function createM3Sandbox(digestFixture, opts) {
  opts = opts || {};
  const doc = makeDoc();
  const docStore = {};
  const dom = {
    'network-digest-sections': doc.createElement('div'),
    'network-digest-scope': doc.createElement('div'),
    'network-digest-dagi': doc.createElement('div'),
  };
  function fakeEl(id) {
    if (dom[id]) return dom[id];
    if (!docStore[id]) {
      docStore[id] = {
        id, innerHTML: '', textContent: '', dataset: {}, _listeners: {},
        addEventListener(evt, fn) { this._listeners[evt] = fn; },
      };
    }
    return docStore[id];
  }
  const apiCalls = [];
  const location = { hash: opts.hash || '#/tools/network-digest' };
  const hist = { state: null, pushes: 0, replaceState(s, t, url) { location.hash = url; }, pushState() { this.pushes++; } };
  const sandbox = {
    document: Object.assign(doc, { getElementById: fakeEl, querySelectorAll: () => [], querySelector: () => null }),
    location, history: hist,
    api: (p) => {
      apiCalls.push(p);
      return typeof digestFixture === 'function' ? digestFixture(p) : Promise.resolve(digestFixture);
    },
    URLSearchParams, encodeURIComponent, decodeURIComponent, console, Promise, JSON, Array, Object, String, Number, Math, Date,
    registerPage() {},
    timeAgo: (iso) => 'TIME_AGO(' + iso + ')',
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    fetch: (url) => {
      if (url === '/api/config/dagi') {
        return Promise.resolve({ ok: true, json: () => Promise.resolve({ enabled: true, credit: 'DAGI', source: {},
          layers: [{ layer: 'landsdel', param: 'landsdel', areas: [{ code: '218546', name: 'Østjylland' }, { code: '218540', name: 'Fyn' }] }] }) });
      }
      return Promise.reject(new Error('unexpected fetch ' + url));
    },
    __apiCalls: apiCalls, __docStore: docStore, __dom: dom, __history: hist,
  };
  sandbox.window = sandbox;
  sandbox.RetryNotice = { show: function (host, text, onRetry) { host.innerHTML = '[retry-notice] ' + text; host.__retry = onRetry; return {}; }, landed: function () { return false; } };
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;
  if (opts.dagi) sandbox.DagiFilter = opts.dagi;
  const ctx = vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(__dirname + '/public/url-state.js', 'utf8'), ctx);
  if (opts.realDagi) vm.runInContext(fs.readFileSync(__dirname + '/public/dagi-filter.js', 'utf8'), ctx);
  vm.runInContext(fs.readFileSync(__dirname + '/public/network-digest.js', 'utf8'), ctx);
  sandbox.__container = { innerHTML: '' };
  return sandbox;
}

// A DagiFilter double: queryString() is `qs`; ready() resolves at once or on
// resolve() (later: true); fire() announces a change.
function fakeDagi(o) {
  let resolveReady;
  const readyP = o.later ? new Promise((r) => { resolveReady = r; }) : Promise.resolve();
  const d = {
    qs: o.qs, inits: [], released: [], listeners: [], writeHashes: 0,
    init(c) { d.inits.push(c); return Promise.resolve(); },
    release(c) { d.released.push(c); },
    ready: () => readyP,
    writeHash() { d.writeHashes++; },
    queryString: () => d.qs,
    onChange(fn) { d.listeners.push(fn); return fn; },
    offChange(fn) { d.listeners = d.listeners.filter((f) => f !== fn); },
    fire() { d.listeners.slice().forEach((fn) => fn()); },
    resolve() { resolveReady(); },
  };
  return d;
}

function quietNode(o) {
  return Object.assign({ publicKey: 'aa'.repeat(32), name: 'Quiet Room', role: 'room', lastSeen: '2026-12-03T23:24:24Z', silentSince: '2026-12-06T23:24:24Z' }, o);
}
function quiet(o) {
  return Object.assign({ nodes: [], repeaters: 0, rooms: 0, companions: 0, sensors: 0 }, o);
}
// The three sections in GET /api/analytics/network-digest's shape (curled
// from a local server on the seeded fixture; keys and names synthetic).
function fullDigest() {
  return makeDigest({
    goneQuiet: quiet({
      nodes: [quietNode(), quietNode({ publicKey: 'bb'.repeat(32), name: '', role: 'repeater', lastSeen: '2026-11-29T11:24:24Z',
        silentSince: '2026-12-02T11:24:24Z', inactive: true })],
      repeaters: 1, rooms: 1, companions: 3, sensors: 1,
    }),
    missingObservers: {
      observers: [{ id: 'cc'.repeat(32), name: 'Obs One', lastSeen: '2026-12-05T11:24:24Z', missingSince: '2026-12-06T11:24:54Z' }],
      count: 1, missingBefore: 2, gapList: '#/analytics?tab=dagi-areas&gap=observer&landsdel=218546',
    },
    busiestRepeaters: {
      windowFrom: '2026-12-06T11:24:24Z', windowTo: '2026-12-07T11:24:24Z', partialWindow: false,
      repeaters: [{ publicKey: 'dd'.repeat(32), name: 'Busy One', relayed: 9, passedOn: 4 }, { publicKey: 'ee'.repeat(32), name: 'Busy Two', relayed: 3, passedOn: 3 }],
    },
  });
}
function sectionsKit() {
  const sb = createM3Sandbox(makeDigest());
  return { T: sb.window.NetworkDigestTool, doc: makeDoc() };
}
function section(box, kind) {
  return box.all().find((e) => e.getAttribute('data-section') === kind) || null;
}

(async () => {
  console.log('\n=== network-digest.js: Network Digest tool page ===');

  await test('window.NetworkDigestTool exists with init/destroy', () => {
    const sb = createSandbox(makeDigest());
    assert.strictEqual(typeof sb.window.NetworkDigestTool.init, 'function');
    assert.strictEqual(typeof sb.window.NetworkDigestTool.destroy, 'function');
  });

  await test('init renders window tabs with 7d active by default and requests the 7d window', async () => {
    const sb = initWith(makeDigest());
    await waitForLoad();
    const html = sb.__container.innerHTML;
    assert.ok(html.includes('data-window="7d"'), `expected a 7d tab, got: ${html}`);
    assert.ok(/class="tab-btn active"[^>]*data-window="7d"|data-window="7d"[^>]*class="tab-btn active"/.test(html),
      `expected the 7d tab to be active by default, got: ${html}`);
    assert.ok(sb.__apiCalls[0].includes('window=7d'), `expected the initial load to request window=7d, got: ${sb.__apiCalls[0]}`);
  });

  await test('clicking a different window tab reloads data for that window', async () => {
    const sb = initWith(makeDigest());
    await waitForLoad();
    const tabs = sb.__docStore['network-digest-window-tabs'];
    tabs._listeners.click({ target: { closest: () => ({ dataset: { window: '30d' } }) } });
    await waitForLoad();
    assert.ok(sb.__apiCalls[sb.__apiCalls.length - 1].includes('window=30d'), `expected a reload for window=30d, got: ${sb.__apiCalls}`);
    assert.ok(tabs.innerHTML.includes('data-window="30d"'), 'expected the tabs to re-render');
    assert.ok(/class="tab-btn active"[^>]*data-window="30d"|data-window="30d"[^>]*class="tab-btn active"/.test(tabs.innerHTML),
      `expected the 30d tab to become active, got: ${tabs.innerHTML}`);
  });

  await test('clicking the already-active tab does not trigger a reload', async () => {
    const sb = initWith(makeDigest());
    await waitForLoad();
    const callsBefore = sb.__apiCalls.length;
    const tabs = sb.__docStore['network-digest-window-tabs'];
    tabs._listeners.click({ target: { closest: () => ({ dataset: { window: '7d' } }) } });
    await waitForLoad();
    assert.strictEqual(sb.__apiCalls.length, callsBefore, 'expected no additional api call for a no-op tab click');
  });

  await test('init renders origin tabs with All active by default and requests origin=all', async () => {
    const sb = initWith(makeDigest());
    await waitForLoad();
    const html = sb.__container.innerHTML;
    assert.ok(html.includes('data-origin="all"'), `expected an All tab, got: ${html}`);
    assert.ok(/class="tab-btn active"[^>]*data-origin="all"|data-origin="all"[^>]*class="tab-btn active"/.test(html),
      `expected the All tab to be active by default, got: ${html}`);
    assert.ok(sb.__apiCalls[0].includes('origin=all'), `expected the initial load to request origin=all, got: ${sb.__apiCalls[0]}`);
  });

  await test('clicking a different origin tab reloads data for that origin', async () => {
    const sb = initWith(makeDigest());
    await waitForLoad();
    const tabs = sb.__docStore['network-digest-origin-tabs'];
    tabs._listeners.click({ target: { closest: () => ({ dataset: { origin: 'foreign' } }) } });
    await waitForLoad();
    assert.ok(sb.__apiCalls[sb.__apiCalls.length - 1].includes('origin=foreign'), `expected a reload for origin=foreign, got: ${sb.__apiCalls}`);
    assert.ok(tabs.innerHTML.includes('data-origin="foreign"'), 'expected the tabs to re-render');
    assert.ok(/class="tab-btn active"[^>]*data-origin="foreign"|data-origin="foreign"[^>]*class="tab-btn active"/.test(tabs.innerHTML),
      `expected the Foreign tab to become active, got: ${tabs.innerHTML}`);
  });

  await test('clicking the already-active origin tab does not trigger a reload', async () => {
    const sb = initWith(makeDigest());
    await waitForLoad();
    const callsBefore = sb.__apiCalls.length;
    const tabs = sb.__docStore['network-digest-origin-tabs'];
    tabs._listeners.click({ target: { closest: () => ({ dataset: { origin: 'all' } }) } });
    await waitForLoad();
    assert.strictEqual(sb.__apiCalls.length, callsBefore, 'expected no additional api call for a no-op origin tab click');
  });

  await test('window and origin filters are independent -- switching one keeps the other', async () => {
    const sb = initWith(makeDigest());
    await waitForLoad();
    const windowTabs = sb.__docStore['network-digest-window-tabs'];
    const originTabs = sb.__docStore['network-digest-origin-tabs'];
    originTabs._listeners.click({ target: { closest: () => ({ dataset: { origin: 'domestic' } }) } });
    await waitForLoad();
    windowTabs._listeners.click({ target: { closest: () => ({ dataset: { window: '24h' } }) } });
    await waitForLoad();
    const lastCall = sb.__apiCalls[sb.__apiCalls.length - 1];
    assert.ok(lastCall.includes('window=24h') && lastCall.includes('origin=domestic'),
      `expected the last request to carry both filters, got: ${lastCall}`);
  });

  await test('renders a stat tile for each of the five counts, linking to the right drill-down tool', async () => {
    const sb = initWith(makeDigest());
    await waitForLoad();
    const content = sb.__docStore['network-digest-content'];
    assert.ok(content.innerHTML.includes('href="#/tools/new-nodes"'), 'expected a link to New Nodes');
    assert.ok(content.innerHTML.includes('href="#/tools/node-changes"'), 'expected links to Node Changes');
    assert.ok(content.innerHTML.includes('New Nodes'), 'expected the New Nodes label');
    assert.ok(content.innerHTML.includes('Role Changes'), 'expected the Role Changes label');
    assert.ok(content.innerHTML.includes('Name Changes'), 'expected the Name Changes label');
    assert.ok(content.innerHTML.includes('Position Moves'), 'expected the Position Moves label');
    assert.ok(content.innerHTML.includes('Returned'), 'expected the Returned (resurrections) label');
    assert.ok(content.innerHTML.includes('>3<'), `expected the newNodes value 3 to render, got: ${content.innerHTML}`);
  });

  await test('renders the area breakdown card with the area label and count', async () => {
    const sb = initWith(makeDigest({ areaBreakdown: [{ label: 'Area A', count: 2 }] }));
    await waitForLoad();
    const content = sb.__docStore['network-digest-content'];
    assert.ok(content.innerHTML.includes('Area A'), `expected the area label, got: ${content.innerHTML}`);
    assert.ok(content.innerHTML.includes('2 new nodes'), `expected the pluralized count, got: ${content.innerHTML}`);
  });

  await test('singular "new node" wording when an area count is 1', async () => {
    const sb = initWith(makeDigest({ areaBreakdown: [{ label: 'Area B', count: 1 }] }));
    await waitForLoad();
    const content = sb.__docStore['network-digest-content'];
    assert.ok(content.innerHTML.includes('1 new node') && !content.innerHTML.includes('1 new nodes'),
      `expected singular wording, got: ${content.innerHTML}`);
  });

  await test('renders EVERY area in the breakdown, not just the top one', async () => {
    const sb = initWith(makeDigest({ areaBreakdown: [{ label: 'Area A', count: 5 }, { label: 'Area B', count: 3 }, { label: 'Area C', count: 1 }] }));
    await waitForLoad();
    const content = sb.__docStore['network-digest-content'];
    assert.ok(content.innerHTML.includes('Area A'), 'expected Area A to render');
    assert.ok(content.innerHTML.includes('Area B'), 'expected Area B to render too, not just the winner');
    assert.ok(content.innerHTML.includes('Area C'), 'expected Area C to render too');
  });

  await test('collapses to 10 areas with a "Show all" toggle when there are more than 10', async () => {
    const many = Array.from({ length: 15 }, (_, i) => ({ label: 'Area ' + i, count: 15 - i }));
    const sb = initWith(makeDigest({ areaBreakdown: many }));
    await waitForLoad();
    const content = sb.__docStore['network-digest-content'];
    assert.ok(content.innerHTML.includes('Area 0'), 'expected the top area to render');
    assert.ok(content.innerHTML.includes('Area 9'), 'expected the 10th area (index 9) to render');
    assert.ok(!content.innerHTML.includes('Area 10'), 'expected the 11th area to be collapsed away');
    assert.ok(content.innerHTML.includes('Show all 15 areas'), `expected a "Show all 15 areas" toggle, got: ${content.innerHTML}`);
  });

  await test('no "Show all" toggle when there are 10 or fewer areas', async () => {
    const ten = Array.from({ length: 10 }, (_, i) => ({ label: 'Area ' + i, count: 10 - i }));
    const sb = initWith(makeDigest({ areaBreakdown: ten }));
    await waitForLoad();
    const content = sb.__docStore['network-digest-content'];
    assert.ok(!content.innerHTML.includes('Show all'), `expected no toggle button for exactly 10 areas, got: ${content.innerHTML}`);
  });

  // rerenderAreaBreakdown() (fired by the click handlers below) writes
  // directly into the #network-digest-area-breakdown-list element, not
  // into #network-digest-content's innerHTML -- this sandbox has no real
  // DOM tree, so document.getElementById returns an independent fakeEl
  // per id rather than something nested inside content's own markup.
  // Assert against that element specifically for click-driven updates.

  await test('clicking "Show all" via the delegated listener expands the collapsed areas', async () => {
    const many = Array.from({ length: 12 }, (_, i) => ({ label: 'Area ' + i, count: 12 - i }));
    const sb = initWith(makeDigest({ areaBreakdown: many }));
    await waitForLoad();
    const content = sb.__docStore['network-digest-content'];
    assert.ok(!content.innerHTML.includes('Area 11'), 'expected Area 11 to be collapsed away initially');
    content._listeners.click({ target: { closest: (sel) => (sel === '[data-area-toggle]' ? { dataset: {} } : null) } });
    const list = sb.__docStore['network-digest-area-breakdown-list'];
    assert.ok(list.innerHTML.includes('Area 11'), `expected Area 11 to appear after expanding, got: ${list.innerHTML}`);
    assert.ok(list.innerHTML.includes('Show fewer'), `expected the toggle label to flip to "Show fewer", got: ${list.innerHTML}`);
  });

  await test('clicking an area row reveals the node list with names and node links', async () => {
    const sb = initWith(makeDigest({
      areaBreakdown: [{
        label: 'Area A',
        count: 2,
        nodes: [
          { publicKey: 'aa'.repeat(32), name: 'FirstNode', firstSeen: '2026-07-22T09:00:00Z' },
          { publicKey: 'bb'.repeat(32), name: 'SecondNode', firstSeen: '2026-07-22T08:00:00Z' },
        ],
      }],
    }));
    await waitForLoad();
    const content = sb.__docStore['network-digest-content'];
    assert.ok(!content.innerHTML.includes('FirstNode'), 'expected the node list to be collapsed initially');
    content._listeners.click({ target: { closest: (sel) => (sel === '[data-area-label]' ? { dataset: { areaLabel: 'Area A' } } : null) } });
    const list = sb.__docStore['network-digest-area-breakdown-list'];
    assert.ok(list.innerHTML.includes('FirstNode'), `expected FirstNode to appear after clicking the area, got: ${list.innerHTML}`);
    assert.ok(list.innerHTML.includes('SecondNode'), 'expected SecondNode to appear too');
    assert.ok(list.innerHTML.includes('href="#/nodes/' + 'aa'.repeat(32) + '"'), 'expected a link to the node detail page');
  });

  await test('clicking the same area row again collapses the node list', async () => {
    const sb = initWith(makeDigest({
      areaBreakdown: [{ label: 'Area A', count: 1, nodes: [{ publicKey: 'cc'.repeat(32), name: 'ToggleNode', firstSeen: '2026-07-22T09:00:00Z' }] }],
    }));
    await waitForLoad();
    const content = sb.__docStore['network-digest-content'];
    const clickRow = () => content._listeners.click({ target: { closest: (sel) => (sel === '[data-area-label]' ? { dataset: { areaLabel: 'Area A' } } : null) } });
    clickRow();
    const list = sb.__docStore['network-digest-area-breakdown-list'];
    assert.ok(list.innerHTML.includes('ToggleNode'), 'expected the node list open after the first click');
    clickRow();
    assert.ok(!list.innerHTML.includes('ToggleNode'), `expected the node list closed after a second click, got: ${list.innerHTML}`);
  });

  await test('a node with no known name falls back to a truncated pubkey', async () => {
    const sb = initWith(makeDigest({
      areaBreakdown: [{ label: 'Area A', count: 1, nodes: [{ publicKey: 'deadbeefcafebabe0000000000000000000000000000000000000000000000', name: '', firstSeen: '2026-07-22T09:00:00Z' }] }],
    }));
    await waitForLoad();
    const content = sb.__docStore['network-digest-content'];
    content._listeners.click({ target: { closest: (sel) => (sel === '[data-area-label]' ? { dataset: { areaLabel: 'Area A' } } : null) } });
    const list = sb.__docStore['network-digest-area-breakdown-list'];
    assert.ok(list.innerHTML.includes('deadbeef'), `expected a truncated-pubkey fallback, got: ${list.innerHTML}`);
  });

  await test('expand state resets on a fresh load (window/origin switch)', async () => {
    const sb = initWith(makeDigest({
      areaBreakdown: [{ label: 'Area A', count: 1, nodes: [{ publicKey: 'ee'.repeat(32), name: 'ResetNode', firstSeen: '2026-07-22T09:00:00Z' }] }],
    }));
    await waitForLoad();
    const content = sb.__docStore['network-digest-content'];
    content._listeners.click({ target: { closest: (sel) => (sel === '[data-area-label]' ? { dataset: { areaLabel: 'Area A' } } : null) } });
    const list = sb.__docStore['network-digest-area-breakdown-list'];
    assert.ok(list.innerHTML.includes('ResetNode'), 'expected the node list open before switching windows');

    const windowTabs = sb.__docStore['network-digest-window-tabs'];
    windowTabs._listeners.click({ target: { closest: () => ({ dataset: { window: '30d' } }) } });
    await waitForLoad();
    assert.ok(!content.innerHTML.includes('ResetNode'), `expected the expand state to reset on a fresh load, got: ${content.innerHTML}`);
  });

  await test('omits the area breakdown card entirely when absent', async () => {
    const sb = initWith(makeDigest({ areaBreakdown: null }));
    await waitForLoad();
    const content = sb.__docStore['network-digest-content'];
    assert.ok(!content.innerHTML.includes('Area Breakdown'), `expected no area breakdown card, got: ${content.innerHTML}`);
  });

  await test('shows a neutral "nothing to report" message when every count is zero', async () => {
    const sb = initWith(makeDigest({ newNodes: 0, roleChanges: 0, nameChanges: 0, positionMoves: 0, resurrections: 0, areaBreakdown: null }));
    await waitForLoad();
    const content = sb.__docStore['network-digest-content'];
    assert.ok(content.innerHTML.includes('Nothing to report'), `expected the all-zero message, got: ${content.innerHTML}`);
    assert.ok(!content.innerHTML.includes('stats-grid'), 'should not render the stat tiles when everything is zero');
  });

  await test('appends "+" to the New Nodes tile when newNodesCapped is true', async () => {
    const sb = initWith(makeDigest({ newNodes: 500, newNodesCapped: true }));
    await waitForLoad();
    const content = sb.__docStore['network-digest-content'];
    assert.ok(content.innerHTML.includes('>500+<'), `expected a "500+" value, got: ${content.innerHTML}`);
  });

  await test('does not append "+" when newNodesCapped is false', async () => {
    const sb = initWith(makeDigest({ newNodes: 39, newNodesCapped: false }));
    await waitForLoad();
    const content = sb.__docStore['network-digest-content'];
    assert.ok(content.innerHTML.includes('>39<'), `expected a plain "39" value, got: ${content.innerHTML}`);
    assert.ok(!content.innerHTML.includes('39+'), 'should not append + when not capped');
  });

  await test('appends "+" to all four change tiles when changesCapped is true', async () => {
    const sb = initWith(makeDigest({ roleChanges: 500, nameChanges: 500, positionMoves: 500, resurrections: 500, changesCapped: true }));
    await waitForLoad();
    const content = sb.__docStore['network-digest-content'];
    const plusCount = (content.innerHTML.match(/500\+/g) || []).length;
    assert.strictEqual(plusCount, 4, `expected all 4 change tiles to show "500+", got ${plusCount} in: ${content.innerHTML}`);
  });

  await test('status line notes possible undercounts when a cap was hit', async () => {
    const sb = initWith(makeDigest({ newNodesCapped: true }));
    await waitForLoad();
    const status = sb.__docStore['network-digest-status'];
    assert.ok(status.textContent.includes('may be higher'), `expected a caveat note, got: ${status.textContent}`);
  });

  await test('status line has no caveat note when nothing is capped', async () => {
    const sb = initWith(makeDigest({ newNodesCapped: false, changesCapped: false }));
    await waitForLoad();
    const status = sb.__docStore['network-digest-status'];
    assert.ok(!status.textContent.includes('may be higher'), `expected no caveat note, got: ${status.textContent}`);
  });

  await test('status line reports the since timestamp', async () => {
    const sb = initWith(makeDigest({ since: '2026-07-22T10:00:00Z' }));
    await waitForLoad();
    const status = sb.__docStore['network-digest-status'];
    assert.ok(status.textContent.includes('2026-07-22T10:00:00Z'), `expected the since timestamp, got: ${status.textContent}`);
    assert.ok(status.textContent.includes('TIME_AGO(2026-07-22T10:00:00Z)'), `expected timeAgo formatting, got: ${status.textContent}`);
  });

  await test('a failed load shows an error message, not a stuck loading state', async () => {
    const sb = initWith(() => Promise.reject(new Error('boom')));
    await waitForLoad();
    const status = sb.__docStore['network-digest-status'];
    const content = sb.__docStore['network-digest-content'];
    // #2038: plain words and Try again, not the raw error.
    assert.ok(content.innerHTML.includes('could not be loaded'), `expected a failure line, got: ${content.innerHTML}`);
    assert.ok(!/boom|Failed to load/.test(content.innerHTML + status.textContent), 'no raw error');
    assert.strictEqual(typeof content.__retry, 'function', 'Try again must be offered');
    assert.ok(!content.innerHTML.includes('Loading'), 'should not still show the loading placeholder after failure');
  });

  // ---------- #1042 M3: area picker, regional sections, deep links ----------
  console.log('\n=== network-digest.js: #1042 M3 regional digest ===');

  await test('M3: parseState reads window and origin from the hash; unknown values fall back to the defaults', () => {
    const T = createSandbox(makeDigest()).window.NetworkDigestTool;
    assert.deepStrictEqual(plain(T.parseState('#/tools/network-digest?window=30d&origin=foreign&landsdel=218546')), { window: '30d', origin: 'foreign' });
    assert.deepStrictEqual(plain(T.parseState('#/tools/network-digest')), { window: '7d', origin: 'all' });
    assert.deepStrictEqual(plain(T.parseState('#/tools/network-digest?window=1y&origin=mars')), { window: '7d', origin: 'all' });
    assert.deepStrictEqual(plain(T.parseState('')), { window: '7d', origin: 'all' });
  });

  await test('M3: stateHash writes the state, leaves the defaults out and keeps the DAGI param (round trip)', () => {
    const sb = createM3Sandbox(makeDigest());
    const T = sb.window.NetworkDigestTool;
    const h = T.stateHash({ window: '24h', origin: 'domestic' }, '#/tools/network-digest?landsdel=218546');
    assert.ok(/[?&]window=24h(&|$)/.test(h) && /[?&]origin=domestic(&|$)/.test(h) && /[?&]landsdel=218546(&|$)/.test(h), h);
    assert.deepStrictEqual(plain(T.parseState(h)), { window: '24h', origin: 'domestic' });
    assert.strictEqual(T.stateHash({ window: '7d', origin: 'all' }, '#/tools/network-digest?window=30d&origin=foreign&landsdel=218546'),
      '#/tools/network-digest?landsdel=218546');
  });

  await test('M3: a deep link opens with its window and origin, asks for them and marks their tabs', async () => {
    const sb = createM3Sandbox(makeDigest(), { hash: '#/tools/network-digest?window=24h&origin=foreign' });
    sb.window.NetworkDigestTool.init(sb.__container);
    await waitForLoad();
    assert.ok(/window=24h/.test(sb.__apiCalls[0]) && /origin=foreign/.test(sb.__apiCalls[0]), sb.__apiCalls[0]);
    const html = sb.__container.innerHTML;
    assert.ok(/class="tab-btn active"[^>]*data-window="24h"/.test(html) && /class="tab-btn active"[^>]*data-origin="foreign"/.test(html), html);
  });

  await test('M3: init drops a bad or default value from the URL and keeps every other param', async () => {
    const sb = createM3Sandbox(makeDigest(), { hash: '#/tools/network-digest?window=1y&origin=all&landsdel=218546' });
    sb.window.NetworkDigestTool.init(sb.__container);
    await waitForLoad();
    assert.strictEqual(sb.location.hash, '#/tools/network-digest?landsdel=218546');
  });

  await test('M3: a window or origin tab writes the URL with replaceState (no new history entry per tap)', async () => {
    const sb = createM3Sandbox(makeDigest(), { hash: '#/tools/network-digest?landsdel=218546' });
    sb.window.NetworkDigestTool.init(sb.__container);
    await waitForLoad();
    sb.__docStore['network-digest-window-tabs']._listeners.click({ target: { closest: () => ({ dataset: { window: '30d' } }) } });
    sb.__docStore['network-digest-origin-tabs']._listeners.click({ target: { closest: () => ({ dataset: { origin: 'domestic' } }) } });
    await waitForLoad();
    assert.strictEqual(sb.__history.pushes, 0, 'pushState used');
    assert.ok(/window=30d/.test(sb.location.hash) && /origin=domestic/.test(sb.location.hash) && /landsdel=218546/.test(sb.location.hash), sb.location.hash);
    sb.__docStore['network-digest-window-tabs']._listeners.click({ target: { closest: () => ({ dataset: { window: '7d' } }) } });
    assert.ok(!/window=/.test(sb.location.hash), 'the default window stays in the URL: ' + sb.location.hash);
  });

  await test('M3: with DagiFilter, nothing is asked before ready(); then one request with its query string', async () => {
    const dagi = fakeDagi({ qs: '&landsdel=218546', later: true });
    const sb = createM3Sandbox(makeDigest(), { dagi });
    sb.window.NetworkDigestTool.init(sb.__container);
    await waitForLoad();
    assert.strictEqual(sb.__apiCalls.length, 0, 'asked before ready(): ' + sb.__apiCalls);
    assert.strictEqual(dagi.inits.length, 1);
    assert.strictEqual(dagi.inits[0], sb.__dom['network-digest-dagi'], 'the control is not mounted in its container');
    assert.strictEqual(dagi.writeHashes, 1, 'a saved choice is not written to the link');
    dagi.resolve();
    await waitForLoad();
    assert.strictEqual(sb.__apiCalls.length, 1, String(sb.__apiCalls));
    assert.ok(/&landsdel=218546$/.test(sb.__apiCalls[0]), sb.__apiCalls[0]);
  });

  await test('M3: a tab tapped before ready() still gets the area once it is checked', async () => {
    const dagi = fakeDagi({ qs: '', later: true });
    const sb = createM3Sandbox(makeDigest(), { dagi });
    sb.window.NetworkDigestTool.init(sb.__container);
    sb.__docStore['network-digest-window-tabs']._listeners.click({ target: { closest: () => ({ dataset: { window: '24h' } }) } });
    assert.strictEqual(sb.__apiCalls.length, 1);
    dagi.qs = '&landsdel=218546';
    dagi.resolve();
    await waitForLoad();
    assert.strictEqual(sb.__apiCalls.length, 2, String(sb.__apiCalls));
    assert.ok(/window=24h.*&landsdel=218546$/.test(sb.__apiCalls[1]), sb.__apiCalls[1]);
    const sb2 = createM3Sandbox(makeDigest(), { dagi: fakeDagi({ qs: '&landsdel=1', later: true }) });
    sb2.window.NetworkDigestTool.init(sb2.__container);
    sb2.window.NetworkDigestTool.destroy();
    sb2.DagiFilter.resolve();
    await waitForLoad();
    assert.strictEqual(sb2.__apiCalls.length, 0, 'loaded after destroy()');
  });

  await test('M3: a pick or a clear in the control reloads with the new area; destroy() lets go of the control', async () => {
    const dagi = fakeDagi({ qs: '' });
    const sb = createM3Sandbox(makeDigest(), { dagi });
    sb.window.NetworkDigestTool.init(sb.__container);
    await waitForLoad();
    assert.strictEqual(sb.__apiCalls.length, 1);
    dagi.qs = '&kommune=0751';
    dagi.fire();
    await waitForLoad();
    assert.ok(/&kommune=0751$/.test(sb.__apiCalls[1]), String(sb.__apiCalls));
    sb.window.NetworkDigestTool.destroy();
    assert.strictEqual(dagi.listeners.length, 0, 'onChange listener left behind');
    assert.strictEqual(dagi.released[0], sb.__dom['network-digest-dagi'], 'control not released');
    dagi.fire();
    await waitForLoad();
    assert.strictEqual(sb.__apiCalls.length, 2, 'a change after destroy() still loads');
  });

  await test('M3: the real DagiFilter drops an unknown code: never sent, gone from the URL', async () => {
    const sb = createM3Sandbox(makeDigest(), { hash: '#/tools/network-digest?window=30d&landsdel=999999', realDagi: true });
    sb.window.DagiFilter.syncFromUrl(sb.location.hash); // the router does this before init()
    sb.window.NetworkDigestTool.init(sb.__container);
    for (let i = 0; i < 6; i++) await waitForLoad();
    assert.strictEqual(sb.__apiCalls.length, 1, String(sb.__apiCalls));
    assert.ok(!/999999/.test(sb.__apiCalls[0]) && /window=30d/.test(sb.__apiCalls[0]), sb.__apiCalls[0]);
    assert.strictEqual(sb.location.hash, '#/tools/network-digest?window=30d');
  });

  await test('M3: the real DagiFilter sends a known code once it is checked', async () => {
    const sb = createM3Sandbox(makeDigest(), { hash: '#/tools/network-digest?landsdel=218546', realDagi: true });
    sb.window.DagiFilter.syncFromUrl(sb.location.hash);
    sb.window.NetworkDigestTool.init(sb.__container);
    for (let i = 0; i < 6; i++) await waitForLoad();
    assert.strictEqual(sb.__apiCalls.length, 1, String(sb.__apiCalls));
    assert.ok(/&landsdel=218546$/.test(sb.__apiCalls[0]), sb.__apiCalls[0]);
  });

  await test('M3: an answer that arrives after a newer request was sent is not drawn', async () => {
    const pending = [];
    const sb = createM3Sandbox((p) => new Promise((resolve) => pending.push({ p, resolve })));
    sb.window.NetworkDigestTool.init(sb.__container);
    sb.__docStore['network-digest-window-tabs']._listeners.click({ target: { closest: () => ({ dataset: { window: '30d' } }) } });
    pending[1].resolve(makeDigest({ newNodes: 30, goneQuiet: quiet() }));
    await waitForLoad();
    pending[0].resolve(makeDigest({ newNodes: 7, goneQuiet: quiet({ nodes: [quietNode({ name: 'Stale Answer' })] }) }));
    await waitForLoad();
    assert.ok(sb.__docStore['network-digest-content'].innerHTML.includes('>30<'), 'the newer answer is not shown');
    assert.ok(!sb.__dom['network-digest-sections'].textContent.includes('Stale Answer'), 'the older answer was drawn over the newer');
  });

  // #1216 F2a: a reload that fails leaves no sections of the area before.
  await test('M3: a failed reload clears the previous answer\'s sections and scope line', async () => {
    let n = 0;
    const sb = createM3Sandbox(() => (n++ === 0
      ? Promise.resolve(makeDigest({ scope: { param: 'landsdel', code: '218546', name: 'Østjylland' }, goneQuiet: quiet({ nodes: [quietNode({ name: 'Earlier Area' })] }) }))
      : Promise.reject(new Error('boom'))));
    sb.window.NetworkDigestTool.init(sb.__container);
    await waitForLoad();
    assert.ok(sb.__dom['network-digest-sections'].textContent.includes('Earlier Area'), 'seed check: the first answer is drawn');
    sb.__docStore['network-digest-window-tabs']._listeners.click({ target: { closest: () => ({ dataset: { window: '30d' } }) } });
    await waitForLoad();
    assert.ok(sb.__docStore['network-digest-content'].innerHTML.includes('could not be loaded'), sb.__docStore['network-digest-content'].innerHTML);
    assert.strictEqual(sb.__dom['network-digest-sections'].textContent, '', 'the previous sections stay under the error');
    assert.strictEqual(sb.__dom['network-digest-scope'].textContent, '', 'the previous scope line stays under the error');
  });

  // #1216 F2b: an overtaken request that fails does not wipe the newer answer.
  await test('M3: a failure of a request that a newer one overtook is not shown', async () => {
    const pending = [];
    const sb = createM3Sandbox((p) => new Promise((resolve, reject) => pending.push({ p, resolve, reject })));
    sb.window.NetworkDigestTool.init(sb.__container);
    sb.__docStore['network-digest-window-tabs']._listeners.click({ target: { closest: () => ({ dataset: { window: '30d' } }) } });
    pending[1].resolve(makeDigest({ newNodes: 30, goneQuiet: quiet({ nodes: [quietNode({ name: 'Newer Answer' })] }) }));
    await waitForLoad();
    pending[0].reject(new Error('old request failed'));
    await waitForLoad();
    assert.ok(sb.__docStore['network-digest-content'].innerHTML.includes('>30<'), 'the newer answer was wiped');
    assert.ok(sb.__dom['network-digest-sections'].textContent.includes('Newer Answer'), 'the newer sections were wiped');
    assert.strictEqual(sb.__docStore['network-digest-status'].textContent.includes('Failed'), false, sb.__docStore['network-digest-status'].textContent);
  });

  await test('M3: the scope line names the area and counts the nodes without a position', async () => {
    const sb = createM3Sandbox(makeDigest({ scope: { param: 'landsdel', code: '218546', name: 'Østjylland' }, unpositioned: 18 }));
    sb.window.NetworkDigestTool.init(sb.__container);
    await waitForLoad();
    const t = sb.__dom['network-digest-scope'].textContent;
    assert.ok(t.includes('Landsdel: Østjylland'), t);
    assert.ok(t.includes('18 nodes have no position'), t);
    const sb2 = createM3Sandbox(makeDigest());
    sb2.window.NetworkDigestTool.init(sb2.__container);
    await waitForLoad();
    assert.strictEqual(sb2.__dom['network-digest-scope'].textContent, '', 'a national digest names an area');
  });

  await test('M3: buildSections draws gone quiet, missing observers and busiest repeaters from the answer', () => {
    const { T, doc } = sectionsKit();
    const box = T.buildSections(doc, fullDigest());
    const kinds = box.all().filter((e) => e.getAttribute('data-section')).map((e) => e.getAttribute('data-section'));
    assert.deepStrictEqual(kinds, ['gone-quiet', 'missing-observers', 'busiest']);
    const q = section(box, 'gone-quiet');
    const links = q.all().filter((e) => e.tagName === 'A');
    assert.deepStrictEqual(links.map((a) => a.href), ['#/nodes/' + 'aa'.repeat(32), '#/nodes/' + 'bb'.repeat(32)]);
    assert.deepStrictEqual(links.map((a) => a.textContent), ['Quiet Room', 'bbbbbbbb…']);
    assert.ok(q.textContent.includes('Room') && q.textContent.includes('Repeater'), q.textContent);
    assert.ok(q.textContent.includes('no longer in the node list'), 'inactive marker: ' + q.textContent);
    assert.ok(q.textContent.includes('1 repeater') && q.textContent.includes('1 room'), q.textContent);
    assert.ok(q.textContent.includes('3 companions') && q.textContent.includes('1 sensor') && q.textContent.includes('not listed'), q.textContent);
    assert.ok(q.textContent.includes('TIME_AGO(2026-12-06T23:24:24Z)'), 'silent since: ' + q.textContent);
    const o = section(box, 'missing-observers');
    const oa = o.all().filter((e) => e.tagName === 'A');
    assert.strictEqual(oa[0].href, '#/nodes/' + 'cc'.repeat(32));
    assert.strictEqual(oa[0].textContent, 'Obs One');
    assert.ok(o.textContent.includes('TIME_AGO(2026-12-06T11:24:54Z)'), o.textContent);
    assert.ok(o.textContent.includes('2 more observers were already missing'), o.textContent);
    assert.strictEqual(oa[1].href, '#/analytics?tab=dagi-areas&gap=observer&landsdel=218546');
    const b = section(box, 'busiest');
    const h = b.all().find((e) => e.tagName === 'H3');
    assert.strictEqual(h.textContent, 'Repeaters by packets passed on (24 h)');
    const rows = b.all().filter((e) => e.tagName === 'LI');
    assert.deepStrictEqual(rows.map((li) => li.textContent), ['1.Busy One4 passed on', '2.Busy Two3 passed on']);
    assert.ok(b.textContent.includes('Only packets another repeater carried on count. Only routes that reached an observer are seen.'), b.textContent);
    assert.strictEqual(b.all().find((e) => e.tagName === 'A').href, '#/nodes/' + 'dd'.repeat(32));
  });

  await test('M3: each section has its own empty state', () => {
    const { T, doc } = sectionsKit();
    const box = T.buildSections(doc, makeDigest({ goneQuiet: quiet(), missingObservers: { observers: [], count: 0, missingBefore: 0 },
      busiestRepeaters: { windowFrom: '2026-12-06T11:00:00Z', windowTo: '2026-12-07T11:00:00Z', partialWindow: false, repeaters: [] } }));
    assert.ok(section(box, 'gone-quiet').textContent.includes('No repeater or room went quiet in this window.'));
    assert.ok(section(box, 'missing-observers').textContent.includes('No observer went missing in this window.'));
    assert.ok(section(box, 'busiest').textContent.includes('No repeater had a packet passed on by another repeater here in the last 24 h.'));
    const pend = T.buildSections(doc, makeDigest({ busiestRepeaters: { windowFrom: '2026-12-06T11:00:00Z', windowTo: '2026-12-07T11:00:00Z', partialWindow: false, repeaters: [], pending: true } }));
    assert.ok(/Still counting: this list fills once the server has loaded its data\./.test(section(pend, 'busiest').textContent), section(pend, 'busiest').textContent);
    assert.ok(!section(pend, 'busiest').textContent.includes('No repeater had'), 'pending read as an empty list');
    assert.ok(!section(box, 'missing-observers').textContent.includes('already missing'), 'a zero missingBefore note');
  });

  await test('M3: a section the answer leaves out is not drawn (busiest with DAGI off, all three without a store)', () => {
    const { T, doc } = sectionsKit();
    const d = fullDigest();
    delete d.busiestRepeaters;
    assert.ok(!section(T.buildSections(doc, d), 'busiest'), 'busiest drawn without an answer');
    const none = T.buildSections(doc, makeDigest());
    assert.strictEqual(none.all().filter((e) => e.getAttribute('data-section')).length, 0);
  });

  await test('M3: names and keys are text, never markup (a name with HTML)', () => {
    const { T, doc } = sectionsKit();
    const evil = '<img src=x onerror=alert(1)>';
    const d = fullDigest();
    d.goneQuiet.nodes[0].name = evil;
    d.missingObservers.observers[0].name = evil;
    d.busiestRepeaters.repeaters[0].name = evil;
    const box = T.buildSections(doc, d);
    assert.ok(box.all().every((e) => e.tagName !== 'IMG'), 'an element was made from a name');
    assert.ok(box.all().every((e) => !('innerHTML' in e)), 'innerHTML was written');
    assert.strictEqual(box.all().filter((e) => e.tagName === 'A' && e.textContent === evil).length, 3);
  });

  await test('M3: a gap list route that is not a hash route is not linked', () => {
    const { T, doc } = sectionsKit();
    const d = fullDigest();
    d.missingObservers.gapList = 'javascript:alert(1)';
    const o = section(T.buildSections(doc, d), 'missing-observers');
    assert.ok(o.all().filter((e) => e.tagName === 'A').every((a) => !/javascript/.test(a.href)), 'unsafe link');
    assert.ok(o.textContent.includes('2 more observers were already missing'), 'the count is still said');
  });

  // #1216 F2c: "Showing N of M" only when the count is more than the list.
  await test('M3: missing observers say "Showing N of M" only when more went missing than are listed', () => {
    const { T, doc } = sectionsKit();
    const d = fullDigest(); // one listed, count 1
    assert.ok(!section(T.buildSections(doc, d), 'missing-observers').textContent.includes('Showing'), 'Showing 1 of 1');
    d.missingObservers.count = 2;
    assert.ok(section(T.buildSections(doc, d), 'missing-observers').textContent.includes('Showing 1 of 2.'), 'no "Showing 1 of 2."');
  });

  await test('M3: capped lists and floors say so; a partial busiest window says so', () => {
    const { T, doc } = sectionsKit();
    const d = fullDigest();
    d.goneQuiet.capped = true;
    d.goneQuiet.inactiveCapped = true;
    d.busiestRepeaters.partialWindow = true;
    const box = T.buildSections(doc, d);
    assert.ok(section(box, 'gone-quiet').textContent.includes('Showing the 20 most recent.'), section(box, 'gone-quiet').textContent);
    assert.ok(section(box, 'gone-quiet').textContent.includes('may be higher'), 'inactiveCapped');
    assert.ok(section(box, 'busiest').textContent.includes('less than 24 h'), section(box, 'busiest').textContent);
  });

  await test('M3: with Domestic or Foreign the page says the sections cover every node', async () => {
    const sb = createM3Sandbox(makeDigest(fullDigest()), { hash: '#/tools/network-digest?origin=domestic' });
    sb.window.NetworkDigestTool.init(sb.__container);
    await waitForLoad();
    assert.ok(sb.__dom['network-digest-sections'].textContent.includes('Domestic/Foreign applies to the counts above only'),
      sb.__dom['network-digest-sections'].textContent);
    const sb2 = createM3Sandbox(makeDigest(fullDigest()));
    sb2.window.NetworkDigestTool.init(sb2.__container);
    await waitForLoad();
    assert.ok(!sb2.__dom['network-digest-sections'].textContent.includes('applies to the counts above'), 'note with All');
  });

  await test('M3: an all-zero window still draws the sections (a quiet week can have nodes gone quiet)', async () => {
    const sb = createM3Sandbox(makeDigest(Object.assign(fullDigest(), { newNodes: 0, roleChanges: 0, nameChanges: 0, positionMoves: 0, resurrections: 0, areaBreakdown: null })));
    sb.window.NetworkDigestTool.init(sb.__container);
    await waitForLoad();
    assert.ok(sb.__docStore['network-digest-content'].innerHTML.includes('Nothing to report'));
    assert.ok(section(sb.__dom['network-digest-sections'], 'gone-quiet'), 'sections dropped');
  });

  await test('#1781: the Copy link note follows the scope and whether a preview is handed out', () => {
    const note = createSandbox(makeDigest()).window.NetworkDigestTool.copyNote;
    const DS = (preview) => ({ key: (s) => (!s || s.param !== 'postnr' ? 'k' : ''), previewed: () => preview });
    assert.strictEqual(note(undefined, DS(true)), 'A shared link opens the latest 7 days, all origins.');
    assert.strictEqual(note(null, null), 'A shared link opens the latest 7 days, all origins.');
    assert.strictEqual(note(null, DS(true)), 'Opens the latest 7 days, all origins. A chat may keep an older preview.');
    assert.strictEqual(note({ param: 'kommune', code: '0751' }, DS(false)), 'Opens the latest 7 days, all origins.');
    assert.strictEqual(note({ param: 'postnr', code: '8000' }, DS(true)), 'Links are available for a kommune, landsdel, region or the whole network.');
  });

  console.log('\n════════════════════════════════════════');
  console.log(`  Network Digest tool: ${passed} passed, ${failed} failed`);
  console.log('════════════════════════════════════════');
  process.exit(failed === 0 ? 0 : 1);
})();
