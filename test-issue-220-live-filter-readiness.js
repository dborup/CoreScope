'use strict';
const assert = require('assert');
const fs = require('fs');
const vm = require('vm');
const src = fs.readFileSync(__dirname + '/public/live.js', 'utf8');

(async () => {
  const input = src.match(/<input[^>]*id="liveNodeFilterInput"[^>]*>/)[0];
  assert(/\sdisabled(?:\s|>)/.test(input), 'node filter must render disabled before asynchronous initialization');
  assert(input.includes('aria-busy="true"'), 'loading state must be accessible');
  const wiring = src.slice(src.indexOf('// Node filter input'), src.indexOf('// Geo filter overlay'));
  assert(wiring.indexOf('nodeFilterInput.disabled = false') > wiring.lastIndexOf("addEventListener('click'"),
    'enable the input only after all input and clear handlers are installed');

  let releaseConfig;
  const configCtx = {
    liveGeneration: 0, window: {}, buildLegendHtml: () => '', wireLiveControls() {}, setTimeout: () => 0, MAP_CONFIG_WAIT_MS: 250,
    // #1905: the header toggle and the panel corners are bound before the first await too.
    initPanelPositions() {}, wireLiveCollapseToggles() {},
    fetch: () => new Promise(resolve => { releaseConfig = resolve; }),
    location: { hash: '#/live' }, continued: false,
    // #1055 M3: init reads the area rule from the hash before its first await.
    ScopeMemberFilter: { AREA_RULE_PARAM: 'areaRule', parseAreaRule: () => 'from' },
    getHashParams: () => new URLSearchParams(''),
  };
  vm.createContext(configCtx);
  // Stop immediately before Leaflet construction; everything before that is
  // the actual initialization code, including its first asynchronous boundary.
  const initStart = src.indexOf('  async function init(app)');
  const mapStart = src.indexOf("    map = L.map('liveMap'", initStart);
  vm.runInContext(src.slice(initStart, mapStart) + 'continued = true; }', configCtx);
  const oldInit = configCtx.init({ innerHTML: '' });
  configCtx.liveGeneration++;
  releaseConfig({ json: async () => ({ center: [1, 1], zoom: 9 }) });
  await oldInit;
  assert.strictEqual(configCtx.continued, false, 'stale config response must not construct a map');

  // Execute the real loader with a deferred response. A departed mount must
  // not populate a new mount's shared node state or start background timers.
  const start = src.indexOf('  function loadNodes(');
  const end = src.indexOf('  // #984 — the neighbor-graph (hop affinity) poller', start);
  let release;
  let updates = 0;
  const ctx = {
    liveGeneration: 1, loadNodesSeq: 0, newestNodesLoad: null, AreaFilter: { areaQueryString: () => '' }, window: {},
    nodesLayer: { clearLayers() {} }, nodeMarkers: {}, nodeData: {},
    fetchAllNodes: () => new Promise(resolve => { release = resolve; }),
    document: { getElementById() { updates++; return null; } },
    addNodeMarker() { updates++; }, startAffinityRefresh() { updates++; }, console, Date,
    // #1055 M2: loadNodes also retries a failed member set (no selection here).
    syncLiveMemberScopes() { return Promise.resolve(); },
  };
  vm.createContext(ctx);
  vm.runInContext(src.slice(start, end), ctx);
  const pending = ctx.loadNodes();
  ctx.liveGeneration++;
  release({ nodes: [{ public_key: 'new', lat: 1, lon: 1 }] });
  await pending;
  assert.strictEqual(updates, 0, 'stale node response must not touch DOM, markers or timers');
  assert.deepStrictEqual(Object.keys(ctx.nodeData), []);

  // #1903: the controls work while the nodes load, so a filter change can
  // start a second load before the first answers. The newest one wins: the
  // older answer, arriving last, must not add its nodes.
  const releases = [];
  const added = [];
  const seqCtx = {
    liveGeneration: 1, loadNodesSeq: 0, newestNodesLoad: null, AreaFilter: { areaQueryString: () => '' }, window: {},
    nodesLayer: { clearLayers() {} }, nodeMarkers: {}, nodeData: {},
    fetchAllNodes: () => new Promise(resolve => { releases.push(resolve); }),
    document: { getElementById() { return null; } },
    addNodeMarker(n) { added.push(n.public_key); }, startAffinityRefresh() {}, applyHeardFilter() {}, minePicker: null,
    console, Date, syncLiveMemberScopes() { return Promise.resolve(); },
  };
  vm.createContext(seqCtx);
  vm.runInContext(src.slice(start, end), seqCtx);
  const firstLoad = seqCtx.loadNodes();
  const secondLoad = seqCtx.loadNodes();
  releases[1]({ nodes: [{ public_key: 'newer', lat: 1, lon: 1 }] });
  await secondLoad;
  releases[0]({ nodes: [{ public_key: 'older', lat: 2, lon: 2 }] });
  await firstLoad;
  assert.deepStrictEqual(added, ['newer'], 'a superseded node load must not draw its late answer');
  assert.deepStrictEqual(Object.keys(seqCtx.nodeData), ['newer']);

  // #1903 review F1: what init() awaits ends only when the newest load has
  // drawn (or failed), not when a superseded one returns early; leaving the
  // page ends it too.
  const waitCtx = Object.assign({}, seqCtx, { loadNodesSeq: 0, newestNodesLoad: null, nodeData: {}, nodeMarkers: {} });
  releases.length = 0; added.length = 0;
  vm.createContext(waitCtx);
  vm.runInContext(src.slice(start, end), waitCtx);
  waitCtx.loadNodes();
  let waited = false;
  const waiting = waitCtx.newestNodesLoaded(1).then(() => { waited = true; });
  waitCtx.loadNodes(); // a region change during the first load
  releases[0]({ nodes: [{ public_key: 'older', lat: 2, lon: 2 }] });
  await new Promise((r) => setImmediate(r));
  assert.strictEqual(waited, false, 'init went on after a superseded load, with no nodes drawn');
  releases[1]({ nodes: [{ public_key: 'newer', lat: 1, lon: 1 }] });
  await waiting;
  assert.deepStrictEqual(added, ['newer'], 'the wait ended before the newest load drew');
  // A failed newest load also ends it.
  const failCtx = Object.assign({}, waitCtx, { loadNodesSeq: 0, newestNodesLoad: null,
    fetchAllNodes: () => Promise.reject(new Error('down')), console: { error() {} } });
  vm.createContext(failCtx);
  vm.runInContext(src.slice(start, end), failCtx);
  failCtx.loadNodes();
  await failCtx.newestNodesLoaded(1);
  // Leaving ends the wait although a newer mount's load is still out.
  releases.length = 0;
  const leaveCtx = Object.assign({}, waitCtx, { loadNodesSeq: 0, newestNodesLoad: null });
  vm.createContext(leaveCtx);
  vm.runInContext(src.slice(start, end), leaveCtx);
  leaveCtx.loadNodes();
  let left = false;
  const leaving = leaveCtx.newestNodesLoaded(1).then(() => { left = true; });
  leaveCtx.liveGeneration = 2;
  leaveCtx.loadNodes(); // the next mount's first load, held
  releases[0]({ nodes: [] });
  await Promise.race([leaving, new Promise((r) => setTimeout(r, 1000))]);
  assert.strictEqual(left, true, 'the wait outlived the mount');
  console.log('Live filter readiness: markup, wiring and stale loader guards passed');
})().catch(err => { console.error(err); process.exitCode = 1; });
