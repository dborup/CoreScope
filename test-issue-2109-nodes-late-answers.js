/* test-issue-2109-nodes-late-answers.js
 *
 * #2109: only the newest loadNodes() call of the Nodes page may write the
 * list, its cache and key, the counts, the progress line, the error line and
 * the loaded state. Runs the REAL public/nodes.js in a vm with a fake DOM
 * and an api() whose answers the test releases one by one, in any order.
 *
 *   1. slow old answer: "all regions" answers after region SFO did;
 *   2. slow old failure: the old request fails after SFO's list is drawn;
 *   3. A -> B -> A: the first "all regions" answer comes last (filter
 *      equality is not enough);
 *   4. leaving the page (destroy) while a request is in flight;
 *   5. a slow old later page writes no progress line over the new list;
 *   6. the newest load still writes everything (counts, key, loaded state)
 *      and a favourite that the list left out is still fetched and shown;
 *   7-10. each await of loadNodes (the DAGI check, a list page, the clock
 *      skew, the client config, a favourite) holds the old load while a
 *      newer one runs: it then sends nothing and writes nothing;
 *   11. (PR#2116 review F1) a full load (here a region change) that an
 *      advert's refresh supersedes hands its renderLeft() on: the refresh
 *      redraws the whole pane, not only the rows.
 *
 * NODES_JS=<path> runs it against another copy (e.g. master's) for the red
 * run. Usage: node test-issue-2109-nodes-late-answers.js
 */
'use strict';
const vm = require('vm');
const fs = require('fs');
const assert = require('assert');

const NODES_JS = process.env.NODES_JS || 'public/nodes.js';
let passed = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log('  ✅ ' + name); }
  catch (e) { failed++; console.log('  ❌ ' + name + ': ' + (e && e.message || e)); }
}
const flush = async () => { for (let i = 0; i < 30; i++) await new Promise((r) => setImmediate(r)); };

// A list of `n` listable nodes whose names start with `tag`.
function nodeList(tag, n, role) {
  const nodes = [];
  for (let i = 0; i < n; i++) {
    const pk = (tag.toLowerCase().replace(/[^0-9a-f]/g, 'a') + 'f'.repeat(64)).slice(0, 56) + String(i).padStart(8, '0');
    nodes.push({ public_key: pk, name: tag + '-' + i, role: role || 'repeater', advert_count: 1, last_seen: new Date().toISOString() });
  }
  return nodes;
}
function page(nodes, total) {
  return { nodes, total: total == null ? nodes.length : total, counts: { repeaters: nodes.length, rooms: 0, companions: 0, sensors: 0 } };
}

function makeEnv(opts) {
  opts = opts || {};
  const els = {};
  const writes = [];
  function el(id) {
    if (!els[id]) {
      const attrs = {};
      let html = '';
      const listeners = {};
      els[id] = {
        // Every write is kept, so a stale write that a later one covers
        // still fails the case.
        get innerHTML() { return html; },
        set innerHTML(v) { html = String(v); writes.push(id + ':' + html); },
        id, textContent: '', value: '', scrollTop: 0, style: {}, dataset: {}, hidden: false, disabled: false,
        classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
        addEventListener(type, fn) { (listeners[type] = listeners[type] || []).push(fn); },
        dispatch(type, ev) { (listeners[type] || []).forEach((fn) => fn(ev)); },
        removeEventListener() {}, contains() { return false; },
        querySelectorAll() { return []; }, querySelector() { return null; },
        getAttribute(k) { return k in attrs ? attrs[k] : null; }, setAttribute(k, v) { attrs[k] = String(v); },
        removeAttribute(k) { delete attrs[k]; }, attrs,
      };
    }
    return els[id];
  }
  const store = {};
  const calls = []; // { path, resolve, reject }
  let wsFn = null; // the page's advert handler (debouncedOnWS without the delay)
  let region = '';
  let regionHandler = null;
  // A held DagiFilter.ready() / MeshConfigReady when the case asks for one.
  const held = {};
  const deferred = (name) => { let r; const p = new Promise((res) => { r = res; }); held[name] = r; return p; };
  // window listeners (theme-refresh, #2023), so a case can send the event.
  const winListeners = {};
  const ctx = {
    window: {
      addEventListener(type, fn) { (winListeners[type] = winListeners[type] || []).push(fn); },
      removeEventListener(type, fn) { winListeners[type] = (winListeners[type] || []).filter((f) => f !== fn); },
      dispatchEvent() {},
    },
    document: {
      readyState: 'complete', getElementById: el, querySelectorAll: () => [], querySelector: () => null,
      addEventListener() {}, removeEventListener() {}, createElement: () => el('x' + Math.random()),
      head: { appendChild() {} }, body: { appendChild() {}, contains() { return false; } },
    },
    console: process.env.DEBUG2109 ? console : { log() {}, warn() {}, error() {} },
    location: { hash: '#/nodes' }, history: { replaceState() {}, pushState() {} },
    getHashParams: () => new URLSearchParams(ctx.location.hash.split('?')[1] || ''),
    CustomEvent: class CustomEvent {}, addEventListener() {}, dispatchEvent() {},
    localStorage: { getItem: (k) => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v); }, removeItem: (k) => { delete store[k]; } },
    setTimeout: () => 0, clearTimeout() {}, setInterval: () => 0, clearInterval() {},
    requestAnimationFrame: () => 0, cancelAnimationFrame() {},
    performance: { now: () => Date.now() },
    URLSearchParams, Map, Set, Promise, Date, Math, JSON, Array, Object, String, Number, RegExp, Error,
    encodeURIComponent, decodeURIComponent, parseInt, parseFloat, isNaN, isFinite,
    ROLE_COLORS: { repeater: '#22c55e', room: '#6366f1', companion: '#3b82f6', sensor: '#f59e0b' },
    ROLE_STYLE: {}, TYPE_COLORS: {},
    getNodeStatus: () => 'active',
    getHealthThresholds: () => ({ staleMs: 600000, degradedMs: 1800000, silentMs: 86400000 }),
    timeAgo: () => '1m ago', truncate: (s) => s, escapeHtml: (s) => String(s == null ? '' : s),
    payloadTypeName: () => 'Advert', payloadTypeColor: () => 'advert',
    debounce: (fn) => fn, initTabBar() {}, getFavorites: () => [], favStar: () => '', bindFavStars() {},
    makeColumnsResizable() {}, invalidateApiCache() {},
    debouncedOnWS: (fn) => { wsFn = fn; return fn; }, onWS() {}, offWS() {},
    CLIENT_TTL: { nodeList: 90000, nodeDetail: 240000, nodeHealth: 240000 },
    RegionFilter: {
      init() {}, offChange() { regionHandler = null; }, getRegionParam: () => region,
      onChange(fn) { regionHandler = fn; return fn; }, regionQueryString: () => (region ? '&region=' + region : ''),
    },
    AreaFilter: { init() {}, onChange(fn) { return fn; }, offChange() {}, getAreaParam: () => '', getSelected: () => null, areaQueryString: () => '' },
    api(path) {
      return new Promise((resolve, reject) => { calls.push({ path, resolve, reject }); });
    },
  };
  let pageMod = null;
  ctx.registerPage = (name, handlers) => { if (name === 'nodes') pageMod = handlers; };
  if (opts.holdDagi) {
    const ready = deferred('dagi');
    ctx.window.DagiFilter = {
      init() {}, onChange(fn) { return fn; }, offChange() {}, release() {}, ready: () => ready,
      queryString: () => '', hashParam: () => '', hiddenNotice: () => '',
    };
  }
  if (opts.holdConfig) ctx.window.MeshConfigReady = deferred('config');
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync('public/payload-labels.js', 'utf8'), ctx);
  vm.runInContext(fs.readFileSync('public/neighbor-list.js', 'utf8'), ctx);
  // app.js's real nextNodesOffset (#1057), without the rest of app.js.
  const appSrc = fs.readFileSync('public/app.js', 'utf8');
  const nno = appSrc.match(/\nfunction nextNodesOffset\([^]*?\n}\n/);
  assert.ok(nno, 'app.js defines nextNodesOffset');
  vm.runInContext(nno[0], ctx);
  if (opts.myNodes) store['meshcore-my-nodes'] = JSON.stringify(opts.myNodes);
  vm.runInContext(fs.readFileSync('public/my-nodes.js', 'utf8'), ctx);
  ctx.MyNodes = ctx.window.MyNodes;
  vm.runInContext(fs.readFileSync(NODES_JS, 'utf8'), ctx);
  for (const k of Object.keys(ctx.window)) ctx[k] = ctx.window[k];
  assert.ok(pageMod, 'nodes.js registers the nodes page');
  return {
    ctx, els, el, calls, held, writes,
    // Every write so far to the list, its rows and the counts.
    // (nodesLoadFailure: the failure slot at the top of the pane, #2023.)
    wrote: (tag) => writes.some((w) => /^(nodesLeft|nodesBody|nodeCounts|nodesLoadFailure):/.test(w) && w.indexOf(tag) >= 0),
    init() { pageMod.init(el('page')); },
    destroy() { pageMod.destroy(); },
    setRegion(r) { region = r; if (regionHandler) regionHandler(); },
    // A window event as app.js sends it (theme-refresh: no detail on a cold load).
    fire(type, ev) { (winListeners[type] || []).slice().forEach((fn) => fn(ev || {})); },
    // One ADVERT over the socket, as the page's debounced handler gets it.
    advert(pubKey) {
      wsFn([{ type: 'packet', data: { packet: { payload_type: 4 }, decoded: { header: { payloadTypeName: 'ADVERT' }, payload: { pubKey, name: 'Adv' } } } }]);
    },
    // The list requests (/nodes?...) made so far.
    listCalls: () => calls.filter((c) => /^\/nodes\?/.test(c.path)),
    shown: () => el('nodesLeft').innerHTML + el('nodesLoadFailure').innerHTML + el('nodesBody').innerHTML,
    cached: () => (ctx.window._nodesGetAllNodes() || []).map((n) => n.name),
    loaded: () => (el('nodesLeft').getAttribute('data-loaded') || el('nodesBody').getAttribute('data-loaded')),
  };
}

// Answer every request that is not a list page (clock skew, one node).
function answerSide(env, byKey, holdSkew) {
  for (const c of env.calls) {
    if (c.done) continue;
    if (c.path.indexOf('/nodes/clock-skew') === 0) { if (!holdSkew) { c.done = true; c.resolve([]); } }
    else if (/^\/nodes\/[^?]/.test(c.path)) { c.done = true; c.resolve(byKey ? byKey(c.path) : null); }
  }
}
async function settle(env, byKey, holdSkew) { await flush(); answerSide(env, byKey, holdSkew); await flush(); }

(async () => {
  console.log('\n=== #2109 Nodes: a late answer of an older load writes nothing (' + NODES_JS + ') ===');

  await test('1. slow old answer: "all regions" arriving after SFO writes no rows, counts or cache', async () => {
    const env = makeEnv();
    env.init();
    await settle(env);
    const [all] = env.listCalls();
    assert.ok(all && all.path.indexOf('region=') < 0, 'the first list request is for all regions');
    env.setRegion('SFO');
    await settle(env);
    const sfo = env.listCalls()[1];
    assert.ok(sfo && /region=SFO/.test(sfo.path), 'the region change requests SFO');
    sfo.resolve(page(nodeList('Sfo', 3)));
    await settle(env);
    assert.ok(env.shown().indexOf('Sfo-0') >= 0, 'SFO is drawn');
    all.resolve(page(nodeList('AllOld', 5)));
    await settle(env);
    assert.ok(!env.wrote('AllOld'), 'the late all-regions rows must never be drawn');
    assert.deepStrictEqual(env.cached(), ['Sfo-0', 'Sfo-1', 'Sfo-2'], 'the cache keeps SFO');
    assert.ok(env.el('nodeCounts').innerHTML.indexOf('>3 Repeaters') >= 0, 'counts stay SFO\'s: ' + env.el('nodeCounts').innerHTML);
  });

  await test('2. slow old failure: the old request failing after SFO is drawn leaves SFO\'s rows', async () => {
    const env = makeEnv();
    env.init();
    await settle(env);
    const [all] = env.listCalls();
    env.setRegion('SFO');
    await settle(env);
    env.listCalls()[1].resolve(page(nodeList('Sfo', 2)));
    await settle(env);
    all.reject(new Error('API 500: /nodes'));
    await settle(env);
    assert.ok(!env.wrote('Failed to load nodes'), 'no error line for a superseded request, ever');
    assert.ok(env.shown().indexOf('Sfo-1') >= 0, 'SFO stays drawn');
  });

  await test('3. A -> B -> A: the first "all regions" answer arriving last is dropped', async () => {
    const env = makeEnv();
    env.init();
    await settle(env);
    env.setRegion('SFO');
    await settle(env);
    env.setRegion('');
    await settle(env);
    const [a1, b, a2] = env.listCalls();
    assert.ok(a2 && a2.path === a1.path, 'the third load asks for all regions again');
    a2.resolve(page(nodeList('AllNew', 4)));
    await settle(env);
    b.resolve(page(nodeList('Sfo', 2)));
    a1.resolve(page(nodeList('AllOld', 6)));
    await settle(env);
    const shown = env.shown();
    assert.ok(shown.indexOf('AllNew-3') >= 0, 'the newest answer stays drawn');
    assert.ok(!env.wrote('Sfo') && !env.wrote('AllOld'), 'no older answer is ever drawn');
    assert.strictEqual(env.cached().join(), 'AllNew-0,AllNew-1,AllNew-2,AllNew-3', 'the cache holds the newest answer');
  });

  await test('4. leaving the page: an answer or error in flight writes nothing after destroy()', async () => {
    const env = makeEnv();
    env.init();
    await settle(env);
    const [first] = env.listCalls();
    env.destroy();
    env.el('nodesLeft').innerHTML = '';
    env.el('nodesBody').innerHTML = '';
    env.el('nodesLeft').removeAttribute('data-loaded');
    first.resolve(page(nodeList('Gone', 3)));
    await settle(env);
    assert.ok(env.shown() === '', 'nothing drawn into a left page');
    assert.strictEqual(env.loaded(), null, 'no loaded state for a left page');
    assert.strictEqual(env.ctx.window._nodesGetAllNodes(), null, 'no cache written by a left page');
    // and the same for an error
    const env2 = makeEnv();
    env2.init();
    await settle(env2);
    const [f2] = env2.listCalls();
    env2.destroy();
    env2.el('nodesBody').innerHTML = '';
    f2.reject(new Error('API 500: /nodes'));
    await settle(env2);
    assert.strictEqual(env2.el('nodesBody').innerHTML, '', 'no error line in a left page');
  });

  await test('5. a slow old second page writes no progress line over the newer list', async () => {
    const env = makeEnv();
    env.init();
    await settle(env);
    const [p0] = env.listCalls();
    p0.resolve(page(nodeList('Big', 500), 900)); // a full page: a second one follows
    await settle(env);
    const p1 = env.listCalls()[1];
    assert.ok(p1 && /offset=500/.test(p1.path), 'the old load asks for its second page');
    env.setRegion('SFO');
    await settle(env);
    env.listCalls()[2].resolve(page(nodeList('Sfo', 2)));
    await settle(env);
    p1.resolve(page(nodeList('Big2', 500), 900)); // full again: would also ask for a third
    await settle(env);
    assert.ok(env.el('nodesBody').innerHTML.indexOf('Loading nodes') < 0, 'no progress line from the old load');
    assert.strictEqual(env.listCalls().length, 3, 'the old load stops: no third page requested');
    assert.ok(env.shown().indexOf('Sfo-1') >= 0, 'SFO stays drawn');
  });

  await test('6. the newest load writes list, counts, key and loaded state, and fetches a left-out favourite', async () => {
    const fav = nodeList('Fav', 1)[0];
    const env = makeEnv({ myNodes: [{ pubkey: fav.public_key, name: fav.name }] });
    env.init();
    await settle(env);
    env.listCalls()[0].resolve(page(nodeList('Only', 2)));
    await settle(env, (p) => (p.indexOf(encodeURIComponent(fav.public_key)) >= 0 ? fav : null));
    const shown = env.shown();
    assert.ok(shown.indexOf('Only-1') >= 0, 'the list is drawn');
    assert.ok(shown.indexOf('Fav-0') >= 0, 'the favourite the list left out is fetched and drawn');
    assert.ok(env.el('nodeCounts').innerHTML.indexOf('>2 Repeaters') >= 0, 'counts are written');
    assert.strictEqual(env.loaded(), 'true', 'the loaded state is set');
  });

  // 7-10: each await of loadNodes holds the old load while a newer one
  // finishes; the old one must write nothing (and send nothing) after it.
  await test('7. held DagiFilter.ready(): the old load sends no list request and writes nothing', async () => {
    const env = makeEnv({ holdDagi: true });
    env.init();
    await settle(env);
    env.setRegion('SFO');
    await settle(env);
    assert.strictEqual(env.listCalls().length, 0, 'both loads wait for the DAGI check');
    env.held.dagi();
    await settle(env);
    const lists = env.listCalls();
    assert.strictEqual(lists.length, 1, 'only the newest load asks: ' + lists.map((c) => c.path).join(' '));
    assert.ok(/region=SFO/.test(lists[0].path), 'and it asks for SFO');
    lists[0].resolve(page(nodeList('Sfo', 2)));
    await settle(env);
    assert.ok(env.shown().indexOf('Sfo-1') >= 0, 'SFO is drawn');
  });

  // 8, 9: the old load resumes while the newer one is still fetching. The
  // region change dropped the cache, so without the check the old load
  // read a null list and drew the error line (a real failure on master).
  await test('8. held clock skew: the old load resuming mid-fetch of the new one writes nothing', async () => {
    const env = makeEnv();
    env.init();
    await settle(env, null, true);
    env.listCalls()[0].resolve(page(nodeList('AllOld', 3)));
    await settle(env, null, true); // the old load now waits for its skew
    env.setRegion('SFO');
    await settle(env, null, true);
    const sfo = env.listCalls()[1];
    const oldSkew = env.calls.find((c) => !c.done && c.path.indexOf('/nodes/clock-skew') === 0);
    oldSkew.done = true;
    oldSkew.resolve([]); // SFO's list is still in flight
    await flush();
    assert.ok(!env.wrote('Failed to load nodes') && !env.wrote('AllOld'), 'the old load writes nothing: ' + env.writes.slice(-1));
    sfo.resolve(page(nodeList('Sfo', 2)));
    await settle(env);
    assert.ok(env.shown().indexOf('Sfo-1') >= 0, 'SFO is drawn');
  });

  await test('9. held MeshConfigReady: the old load resuming mid-fetch of the new one writes nothing', async () => {
    const env = makeEnv({ holdConfig: true });
    env.init();
    await settle(env);
    env.listCalls()[0].resolve(page(nodeList('AllOld', 3)));
    await settle(env); // the old load now waits for the client config
    env.setRegion('SFO');
    await settle(env);
    const sfo = env.listCalls()[1];
    env.held.config(); // SFO's list is still in flight
    await flush();
    assert.ok(!env.wrote('Failed to load nodes') && !env.wrote('AllOld'), 'the old load writes nothing: ' + env.writes.slice(-1));
    sfo.resolve(page(nodeList('Sfo', 2)));
    await settle(env);
    assert.ok(env.shown().indexOf('Sfo-1') >= 0, 'SFO is drawn');
  });

  await test('9b. held MeshConfigReady, same selection (search typed): only the newest load draws', async () => {
    const env = makeEnv({ holdConfig: true });
    env.init();
    await settle(env);
    env.listCalls()[0].resolve(page(nodeList('Only', 3)));
    await settle(env); // the old load waits for the client config, its list cached
    env.el('nodeSearch').dispatch('input', { target: { value: 'Only-1' } });
    await settle(env);
    assert.strictEqual(env.listCalls().length, 1, 'the search needs no request');
    const before = env.writes.length;
    env.held.config(); // both resume, the old one first
    await settle(env);
    const lefts = env.writes.slice(before).filter((w) => w.indexOf('nodesLeft:') === 0);
    assert.strictEqual(lefts.length, 1, 'one draw, by the newest load: ' + lefts.length);
    // The rows too (PR#2116 review N2): an older load that drew first would
    // hand the newest one a renderRows() and leave the pane count at 1.
    const rows = env.writes.slice(before).filter((w) => w.indexOf('nodesBody:') === 0);
    assert.strictEqual(rows.length, 1, 'the rows are drawn once, by the newest load: ' + rows.length);
    assert.ok(env.shown().indexOf('Only-1') >= 0, 'the search result is drawn');
  });

  await test('10. held favourite fetch: the old load writes nothing once it lands', async () => {
    const fav = nodeList('Fav', 1)[0];
    const favPath = '/nodes/' + encodeURIComponent(fav.public_key);
    const env = makeEnv({ myNodes: [{ pubkey: fav.public_key, name: fav.name }] });
    env.init();
    await settle(env);
    env.listCalls()[0].resolve(page(nodeList('AllOld', 3)));
    await flush(); // the old load now waits for its favourite
    const oldFav = env.calls.find((c) => !c.done && c.path === favPath);
    assert.ok(oldFav, 'the old load asks for the favourite');
    oldFav.done = true; // held: settle() leaves it alone
    env.setRegion('SFO');
    await settle(env);
    env.listCalls()[1].resolve(page(nodeList('Sfo', 2)));
    await settle(env, (p) => (p === favPath ? fav : null));
    assert.ok(env.shown().indexOf('Sfo-1') >= 0 && env.shown().indexOf('Fav-0') >= 0, 'SFO and the favourite are drawn');
    oldFav.resolve(fav);
    await settle(env);
    assert.ok(!env.wrote('AllOld'), 'the old list is never drawn');
  });

  await test('11. a region change that an advert\'s refresh supersedes still ends with the whole pane drawn (PR#2116 review F1)', async () => {
    const env = makeEnv();
    env.init();
    await settle(env);
    env.listCalls()[0].resolve(page(nodeList('First', 2)));
    await settle(env);
    assert.ok(env.shown().indexOf('First-1') >= 0, 'the first list is drawn');
    env.setRegion('SFO'); // a full load: it would end with renderLeft()
    await settle(env);
    const sfo = env.listCalls()[1];
    assert.ok(sfo && /region=SFO/.test(sfo.path), 'the region change asks for SFO');
    env.advert('ab'.repeat(32)); // the list is not cached: a refresh that fetches
    await settle(env);
    const refresh = env.listCalls()[2];
    assert.ok(refresh && /region=SFO/.test(refresh.path), 'the refresh asks for SFO too');
    const before = env.writes.length;
    refresh.resolve(page(nodeList('Fresh', 3)));
    sfo.resolve(page(nodeList('Overtaken', 3)));
    await settle(env);
    const lefts = env.writes.slice(before).filter((w) => w.indexOf('nodesLeft:') === 0);
    assert.strictEqual(lefts.length, 1, 'the refresh redraws the pane (tab bar, filters, table) once: ' + lefts.length);
    assert.ok(lefts[0].indexOf('nodes-tabs-bar') >= 0, 'with its tab bar');
    assert.ok(env.shown().indexOf('Fresh-2') >= 0, 'the refresh\'s rows are drawn');
    assert.ok(!env.wrote('Overtaken'), 'the superseded load draws nothing');
    // A later refresh owes nothing: it refills the rows only.
    env.advert(nodeList('Fresh', 1)[0].public_key);
    await settle(env);
    const after = env.writes.length;
    env.advert(nodeList('Fresh', 1)[0].public_key);
    await settle(env);
    assert.strictEqual(env.writes.slice(after).filter((w) => w.indexOf('nodesLeft:') === 0).length, 0, 'an ordinary refresh does not rebuild the pane');
  });

  await test('12. a full load that fails draws the pane it owes, so the next refresh only fills the rows (PR#2116 review N1)', async () => {
    const env = makeEnv();
    env.init();
    await settle(env);
    env.listCalls()[0].resolve(page(nodeList('First', 2)));
    await settle(env);
    assert.ok(env.shown().indexOf('First-1') >= 0, 'the first list is drawn');
    env.setRegion('SFO'); // a full load, with a table on screen
    await settle(env);
    const sfo = env.listCalls()[1];
    assert.ok(sfo && /region=SFO/.test(sfo.path), 'the region change asks for SFO');
    const before = env.writes.length;
    sfo.reject(new Error('down 2116'));
    await settle(env);
    const failLefts = env.writes.slice(before).filter((w) => w.indexOf('nodesLeft:') === 0);
    assert.strictEqual(failLefts.length, 1, 'the failing full load draws its pane once: ' + failLefts.length);
    assert.ok(failLefts[0].indexOf('nodes-tabs-bar') >= 0, 'with its tab bar');
    assert.ok(env.el('nodesBody').innerHTML.indexOf('Failed to load nodes') >= 0, 'and its error line in the table');
    // An advert's refresh after the failure: it fetches (nothing cached) and
    // must refill the rows only, so focus and open menus in the pane stay.
    const mid = env.writes.length;
    env.advert('cd'.repeat(32));
    await settle(env);
    const refresh = env.listCalls()[2];
    assert.ok(refresh && /region=SFO/.test(refresh.path), 'the refresh asks for SFO');
    refresh.resolve(page(nodeList('Back', 2)));
    await settle(env);
    const lefts = env.writes.slice(mid).filter((w) => w.indexOf('nodesLeft:') === 0);
    assert.strictEqual(lefts.length, 0, 'the refresh after a failed load does not rebuild the pane: ' + lefts.length);
    assert.ok(env.shown().indexOf('Back-1') >= 0, 'the refresh\'s rows are drawn');
  });

  await test('13. a failed first load keeps its failure line and Try again through the startup theme-refresh (#2023)', async () => {
    const env = makeEnv();
    env.init();
    await settle(env);
    env.listCalls()[0].reject(new Error('down 2023'));
    await settle(env);
    // With no list the line sits in the slot at the top of the pane (a phone
    // shows it at once), and the table stays empty.
    const slot = () => env.el('nodesLoadFailure');
    const body = () => env.el('nodesBody').innerHTML;
    const failing = () => !slot().hidden && slot().innerHTML.indexOf('Failed to load nodes') >= 0 && slot().innerHTML.indexOf('nodesRetryBtn') >= 0;
    assert.ok(failing(), 'the failure line with Try again in the slot: ' + slot().innerHTML);
    assert.ok(body().indexOf('No nodes found') < 0, 'no "No nodes found" under it: ' + body());
    // app.js sends one theme-refresh 300 ms after a cold load; the handler
    // redraws the rows, and with no list it drew "No nodes found" over the line.
    env.fire('theme-refresh');
    await settle(env);
    assert.ok(body().indexOf('No nodes found') < 0, 'the theme-refresh drew "No nodes found" over the failure: ' + body());
    assert.ok(failing(), 'the failure line and Try again stay: ' + slot().innerHTML);
    // Once a load works, the rows are drawn again, and a theme-refresh keeps them.
    env.advert('ef'.repeat(32));
    await settle(env);
    env.listCalls()[1].resolve(page(nodeList('Back', 2)));
    await settle(env);
    assert.ok(env.shown().indexOf('Back-1') >= 0, 'the list is drawn after the server is back');
    assert.ok(!failing(), 'the failure line is gone: ' + slot().innerHTML);
    env.fire('theme-refresh');
    await settle(env);
    assert.ok(env.shown().indexOf('Back-1') >= 0 && env.shown().indexOf('Failed to load nodes') < 0, 'a later theme-refresh draws the rows: ' + env.shown());
  });

  await test('14. a load that works after a failure clears it, also with an empty list: "No nodes found", no failure line (#2023)', async () => {
    const env = makeEnv();
    env.init();
    await settle(env);
    env.listCalls()[0].reject(new Error('down 2023'));
    await settle(env);
    assert.ok(env.shown().indexOf('Failed to load nodes') >= 0, 'the failure line first');
    env.advert('ef'.repeat(32));
    await settle(env);
    env.listCalls()[1].resolve(page([]));
    await settle(env);
    const body = env.el('nodesBody').innerHTML;
    assert.ok(body.indexOf('No nodes found') >= 0, 'an empty answer says "No nodes found": ' + body);
    assert.ok(env.shown().indexOf('Failed to load nodes') < 0, 'and no failure line stays: ' + env.shown());
    env.fire('theme-refresh');
    await settle(env);
    assert.ok(env.shown().indexOf('Failed to load nodes') < 0, 'not after a redraw either: ' + env.shown());
  });

  await test('15. a failed refresh over a drawn list never hides that list for good: the next redraw draws it again (#2023)', async () => {
    const env = makeEnv();
    env.init();
    await settle(env);
    env.listCalls()[0].resolve(page(nodeList('Kept', 2)));
    await settle(env);
    assert.ok(env.shown().indexOf('Kept-1') >= 0, 'the list is drawn');
    env.advert('ef'.repeat(32)); // not in the list: a refresh that fetches
    await settle(env);
    env.listCalls()[1].reject(new Error('down 2023'));
    await settle(env);
    assert.ok(env.el('nodesBody').innerHTML.indexOf('Failed to load nodes') >= 0, 'the failed refresh shows its line in the table, as before');
    env.fire('theme-refresh');
    await settle(env);
    assert.ok(env.el('nodesBody').innerHTML.indexOf('Kept-1') >= 0, 'the redraw draws the list that did load: ' + env.el('nodesBody').innerHTML);
    assert.ok(env.shown().indexOf('Failed to load nodes') < 0, 'and the failure line is not kept over it: ' + env.shown());
  });

  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})();
