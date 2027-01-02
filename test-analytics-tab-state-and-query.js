/* test-analytics-tab-state-and-query.js
 *
 * #179: the Prefix Tool fetched `/analytics/hash-sizes&region=…` (no `?`)
 *       whenever a region or area filter was active, and got the SPA HTML.
 * #183: leaving #/analytics and coming back without ?tab= marked Overview
 *       active but rendered the tab selected before leaving.
 * #193: a ?tab= value must never reach a selector (a quote threw in init();
 *       a crafted value matched a real button and left the page on
 *       "Loading analytics…"), the remaining #191 test gaps, and the
 *       withQuery(path, frag) contract.
 *
 * Runs the REAL app.js api() and the REAL analytics page in one vm with a
 * fake fetch and a small fake DOM whose tab buttons come from the markup
 * init() writes, so the active button is whatever the page set.
 */
'use strict';

const vm = require('vm');
const fs = require('fs');
const assert = require('assert');

let passed = 0, failed = 0;
function test(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => { passed++; console.log('  ✅ ' + name); })
    .catch((e) => { failed++; console.log('  ❌ ' + name + ': ' + (e && e.message || e)); });
}

const flush = async () => { for (let i = 0; i < 30; i++) await new Promise((r) => setImmediate(r)); };

// Real responses of the CI fixture server for the shared endpoints (#172).
const REAL = JSON.parse(fs.readFileSync('test-fixtures/analytics-tabs-172.json', 'utf8'));
const MARKERS = { overview: /Total Transmissions/, topology: /Per-Observer Reachability/ };

function fakeClassList(initial) {
  const s = new Set(initial);
  return { add: (c) => s.add(c), remove: (c) => s.delete(c), contains: (c) => s.has(c), toggle() {} };
}

function fakeEl(id) {
  let html = '';
  const listeners = {};
  return {
    id, value: '', style: {}, dataset: {}, parentElement: null,
    get innerHTML() { return html; },
    set innerHTML(v) { html = String(v); },
    classList: fakeClassList([]),
    addEventListener(type, fn) { (listeners[type] = listeners[type] || []).push(fn); }, removeEventListener() {},
    dispatch(type, ev) { for (const fn of listeners[type] || []) fn(ev); },
    contains: () => true,
    querySelector: () => null, querySelectorAll: () => [],
    appendChild: (c) => c, insertBefore: (c) => c, setAttribute() {}, getAttribute: () => null,
  };
}

// The one selector shape init() could build from ?tab=: a list of
// [data-tab="…"] attribute selectors. Parsed like a browser would: a stray
// quote is a SyntaxError, a comma starts another selector of the list, and
// querySelector returns the first match in document order.
function parseTabSelector(sel) {
  const open = '[data-tab="';
  const values = [];
  let i = 0;
  for (;;) {
    if (sel.slice(i, i + open.length) !== open) throw new SyntaxError("'" + sel + "' is not a valid selector.");
    i += open.length;
    let v = '';
    while (i < sel.length && sel[i] !== '"') { if (sel[i] === '\\') i++; v += sel[i++]; }
    if (sel[i] !== '"' || sel[i + 1] !== ']') throw new SyntaxError("'" + sel + "' is not a valid selector.");
    i += 2;
    values.push(v);
    if (i === sel.length) return values;
    if (sel[i] !== ',') throw new SyntaxError("'" + sel + "' is not a valid selector.");
    i++;
  }
}

function pageEnv(opts) {
  opts = opts || {};
  const fetchLog = [];
  let region = '', area = '';
  const changeHandlers = [];
  const respond = (body) => ({
    ok: true, status: 200, headers: { get: () => null },
    json: async () => JSON.parse(JSON.stringify(body)),
  });
  // #2114: holds and failures the tests place on a request, by URL.
  const holds = [], fails = [];
  const fetchImpl = async (url) => {
    fetchLog.push(url);
    const hold = holds.find((h) => !h.used && h.re.test(url));
    if (hold) { hold.used = true; await hold.gate; }
    const fail = fails.find((f) => f.times > 0 && f.re.test(url));
    if (fail) { fail.times--; return { ok: false, status: 500, headers: { get: () => null }, json: async () => ({ error: 'boom' }) }; }
    const m = /\/api\/analytics\/(rf|topology|channels|hash-sizes|hash-collisions)(\?|$)/.exec(url);
    const key = m && { rf: 'rfData', topology: 'topoData', channels: 'chanData', 'hash-sizes': 'hashData', 'hash-collisions': 'collisionData' }[m[1]];
    // #2114: ?view=summary carries only the four values Overview draws
    // (opts.wholeSummary answers it with the whole topology instead).
    if (key === 'topoData' && /[?&]view=summary/.test(url) && !opts.wholeSummary) {
      const t = REAL.topoData;
      return respond({ uniqueNodes: t.uniqueNodes, avgHops: t.avgHops, maxHops: t.maxHops, hopDistribution: t.hopDistribution });
    }
    if (key) return respond(REAL[key]);
    // The neighbor-graph tab only needs its request observed; failing it keeps
    // the canvas renderer, which the fake DOM cannot host, out of the run.
    if (/\/api\/analytics\/neighbor-graph/.test(url)) return { ok: false, status: 404, headers: { get: () => null }, json: async () => ({ error: 'not found' }) };
    if (/\/api\/nodes\?/.test(url)) return respond({ nodes: [{ public_key: 'aabbccddeeff', name: 'R1', role: 'repeater' }] });
    return respond({});
  };

  // A new app.innerHTML is a new page: every element below it is new, so
  // listeners of the previous mount are gone, as in a browser.
  let els = {};
  const app = fakeEl('app');
  let appHtml = '';
  Object.defineProperty(app, 'innerHTML', {
    get: () => appHtml,
    set: (v) => { appHtml = String(v); els = {}; buttons = null; },
  });
  let buttons = null;
  const tabButtons = () => {
    if (!buttons) {
      buttons = [];
      const re = /<button class="tab-btn( active)?" data-tab="([^"]+)"/g;
      let m;
      while ((m = re.exec(appHtml))) {
        buttons.push({ dataset: { tab: m[2] }, classList: fakeClassList(m[1] ? ['active'] : []), setAttribute() {} });
      }
    }
    return buttons;
  };
  const el = (id) => {
    if (id === 'app') return app;
    if (!els[id]) {
      els[id] = fakeEl(id);
      if (id === 'analyticsTabs') {
        els[id].querySelectorAll = (sel) => (sel === '.tab-btn' ? tabButtons() : []);
        els[id].querySelector = (sel) => {
          const wanted = parseTabSelector(sel);
          return tabButtons().find((b) => wanted.includes(b.dataset.tab)) || null;
        };
      }
      // The markup ships the area filter hidden; the page shows it per tab.
      if (id === 'analyticsAreaFilter') els[id].style.display = 'none';
    }
    return els[id];
  };

  const pages = {};
  let initError = null;
  const ctx = {
    window: { addEventListener() {}, removeEventListener() {}, dispatchEvent() {} },
    document: {
      readyState: 'complete', body: { appendChild() {} }, head: { appendChild() {} },
      createElement: () => fakeEl(''), getElementById: el, addEventListener() {},
      querySelectorAll: (sel) => (sel === '.tab-btn' ? tabButtons() : []), querySelector: () => null,
      documentElement: fakeEl('html'),
    },
    console: { log() {}, warn() {}, error: console.error }, Date, Infinity, Math, Array, Object, String, Number,
    JSON, RegExp, Error, TypeError, parseInt, parseFloat, isNaN, isFinite, encodeURIComponent, decodeURIComponent,
    setTimeout: () => 0, clearTimeout() {}, setInterval: () => 0, clearInterval() {},
    requestAnimationFrame: () => 0, cancelAnimationFrame() {},
    fetch: fetchImpl, performance: { now: () => 0 },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    location: { hash: '#/analytics' }, history: { replaceState() {} },
    CustomEvent: class CustomEvent {}, Map, Set, Promise, URLSearchParams,
    getComputedStyle: () => ({ getPropertyValue: () => '' }),
    timeAgo: () => 'x ago', initTabBar() {}, makeColumnsResizable() {},
    onWS() {}, offWS() {}, connectWS() {}, invalidateApiCache() {}, IATA_COORDS_GEO: {},
    RegionFilter: { init() {}, onChange(fn) { changeHandlers.push(fn); return fn; }, offChange() {}, regionQueryString: () => region },
    AreaFilter: { init() {}, onChange() {}, areaQueryString: () => area },
  };
  vm.createContext(ctx);
  const load = (f) => { vm.runInContext(fs.readFileSync(f, 'utf8'), ctx); for (const k of Object.keys(ctx.window)) ctx[k] = ctx.window[k]; };
  load('public/payload-labels.js');
  load('public/roles.js');
  try { load('public/app.js'); } catch (e) { /* DOM-only tail */ }
  ctx.registerPage = (name, obj) => { pages[name] = obj; };   // app.js defines its own
  load('public/share-words.js');
  load('public/analytics.js');
  const page = pages.analytics;

  return {
    fetchLog,
    // The next request matching re waits until the returned function is called.
    hold: (re) => { let release; const h = { re, used: false, gate: new Promise((r) => { release = r; }) }; holds.push(h); return async () => { release(); await flush(); }; },
    // The next `times` requests matching re answer 500.
    fail: (re, times) => { fails.push({ re, times: times || 1 }); },
    // A region filter change, as the Region picker makes it.
    changeRegion: async (r) => { region = r ? '&region=' + r : ''; for (const fn of changeHandlers) fn(); await flush(); },
    // The time window picker, as a reader changes it.
    setWindow: async (v) => { const tw = el('analyticsTimeWindow'); tw.value = v; tw.dispatch('change', {}); await flush(); },
    setFilters: (r, a) => { region = r ? '&region=' + r : ''; area = a ? '&area=' + a : ''; },
    async mount(hash) {
      ctx.location.hash = hash;
      initError = null;
      page.init(app).catch((e) => { initError = e; });
      await flush();
    },
    initError: () => initError,
    invalidateApiCache: (prefix) => ctx.invalidateApiCache(prefix),
    withQuery: ctx._analyticsWithQuery,
    areaFilterDisplay: () => el('analyticsAreaFilter').style.display,
    destroy: () => page.destroy(),
    clickTab: async (tab) => {
      const btn = tabButtons().find((b) => b.dataset.tab === tab);
      el('analyticsTabs').dispatch('click', { target: { closest: () => btn } });
      await flush();
    },
    activeTabs: () => tabButtons().filter((b) => b.classList.contains('active')).map((b) => b.dataset.tab),
    content: () => el('analyticsContent').innerHTML,
  };
}

(async () => {
  console.log('\n=== #179: Prefix Tool hash-sizes query ===');

  const hashSizesUrls = (env) => env.fetchLog.filter((u) => /\/api\/analytics\/hash-sizes/.test(u));

  await test('with a region and an area, the Prefix Tool asks for hash-sizes?region=…&area=…', async () => {
    const env = pageEnv();
    env.setFilters('SJC', 'north');
    await env.mount('#/analytics?tab=prefix-tool');
    const urls = hashSizesUrls(env);
    const bad = urls.filter((u) => !/\/api\/analytics\/hash-sizes(\?|$)/.test(u));
    assert.deepStrictEqual(bad, [], 'malformed hash-sizes URL(s)');
    assert.ok(urls.some((u) => /\/api\/analytics\/hash-sizes\?region=SJC&area=north$/.test(u)), 'no hash-sizes?region=SJC&area=north: ' + urls.join(', '));
  });

  await test('with only an area, the query still starts with ?', async () => {
    const env = pageEnv();
    env.setFilters('', 'north');
    await env.mount('#/analytics?tab=prefix-tool');
    const bad = hashSizesUrls(env).filter((u) => !/\/api\/analytics\/hash-sizes(\?|$)/.test(u));
    assert.deepStrictEqual(bad, [], 'malformed hash-sizes URL(s)');
  });

  await test('without filters, the Prefix Tool asks for plain /analytics/hash-sizes', async () => {
    const env = pageEnv();
    await env.mount('#/analytics?tab=prefix-tool');
    const urls = hashSizesUrls(env);
    assert.ok(urls.length > 0, 'no hash-sizes fetch');
    assert.ok(urls.every((u) => /\/api\/analytics\/hash-sizes$/.test(u)), 'unexpected hash-sizes URL(s): ' + urls.join(', '));
  });

  await test('the shared loads keep their query strings (region + area + window)', async () => {
    const env = pageEnv();
    env.setFilters('SJC', 'north');
    await env.mount('#/analytics?window=7d');
    for (const want of [
      '/api/analytics/hash-sizes?region=SJC&area=north&window=7d',
      '/api/analytics/rf?region=SJC&area=north&window=7d',
      '/api/analytics/topology?region=SJC&area=north&window=7d&view=summary',
      '/api/analytics/channels?region=SJC&window=7d',
      '/api/analytics/relay-airtime-share?region=SJC&area=north&window=7d',
    ]) assert.ok(env.fetchLog.includes(want), 'missing ' + want + ' in ' + env.fetchLog.join(', '));
    // #2114: the heavy parts keep their query strings when their tab opens.
    await env.clickTab('topology');
    await env.clickTab('collisions');
    for (const want of [
      '/api/analytics/topology?region=SJC&area=north&window=7d&reach=shown',
      '/api/analytics/hash-collisions?region=SJC&area=north',
    ]) assert.ok(env.fetchLog.includes(want), 'missing ' + want + ' in ' + env.fetchLog.join(', '));
  });

  await test('the shared loads without filters have no query string', async () => {
    const env = pageEnv();
    await env.mount('#/analytics');
    for (const ep of ['hash-sizes', 'rf', 'channels', 'relay-airtime-share']) {
      assert.ok(env.fetchLog.includes('/api/analytics/' + ep), 'missing plain /api/analytics/' + ep);
    }
    // #2114: Overview asks for topology's summary only.
    assert.ok(env.fetchLog.includes('/api/analytics/topology?view=summary'), 'missing /api/analytics/topology?view=summary');
    await env.clickTab('topology');
    await env.clickTab('collisions');
    assert.ok(env.fetchLog.includes('/api/analytics/hash-collisions'), 'missing plain /api/analytics/hash-collisions');
    // #2043: topology carries only the page's short form of the reach rings.
    assert.ok(env.fetchLog.includes('/api/analytics/topology?reach=shown'), 'missing /api/analytics/topology?reach=shown');
  });

  console.log('\n=== #2114: heavy parts load with their tab ===');
  const heavyLog = (env) => env.fetchLog.filter((u) => /\/api\/analytics\/(hash-collisions|topology\?reach=shown)/.test(u));

  await test('a first visit to Overview fetches neither whole topology nor hash collisions', async () => {
    const env = pageEnv();
    await env.mount('#/analytics');
    assert.ok(/Total Transmissions/.test(env.content()), 'Overview did not render');
    assert.deepStrictEqual(heavyLog(env), [], 'heavy parts fetched on Overview');
  });

  await test('Overview from the summary is the same page as from the whole topology', async () => {
    const a = pageEnv(), b = pageEnv({ wholeSummary: true });
    await a.mount('#/analytics');
    await b.mount('#/analytics');
    assert.ok(/Total Transmissions/.test(a.content()), 'Overview did not render');
    assert.strictEqual(a.content(), b.content());
  });

  await test('opening Topology fetches the whole topology once, and it renders', async () => {
    const env = pageEnv();
    await env.mount('#/analytics');
    await env.clickTab('topology');
    assert.ok(MARKERS.topology.test(env.content()), 'Topology did not render');
    await env.clickTab('overview');
    await env.clickTab('topology');
    assert.ok(MARKERS.topology.test(env.content()), 'Topology did not render again');
    assert.deepStrictEqual(heavyLog(env), ['/api/analytics/topology?reach=shown']);
  });

  await test('a link to Topology or Hash Collisions fetches its part with the batch, once', async () => {
    const t = pageEnv();
    await t.mount('#/analytics?tab=topology');
    assert.ok(MARKERS.topology.test(t.content()), 'Topology did not render');
    assert.deepStrictEqual(heavyLog(t), ['/api/analytics/topology?reach=shown']);
    assert.ok(!t.fetchLog.some((u) => /view=summary/.test(u)), 'a summary was fetched beside the whole topology');
    const c = pageEnv();
    await c.mount('#/analytics?tab=collisions');
    assert.ok(/ollision/.test(c.content()), 'Hash Collisions did not render');
    assert.deepStrictEqual(heavyLog(c), ['/api/analytics/hash-collisions']);
  });

  await test('a filter change drops the heavy parts: the open tab asks again with the new filter', async () => {
    const env = pageEnv();
    await env.mount('#/analytics?tab=collisions');
    env.setFilters('SJC');
    env.invalidateApiCache('/analytics');
    await env.mount('#/analytics?tab=collisions');
    assert.ok(env.fetchLog.includes('/api/analytics/hash-collisions?region=SJC'), env.fetchLog.join(', '));
  });

  // A held request keeps its tab's "Loading" line; a drawn tab has its marker.
  const drawn = (env, tab) => MARKERS[tab] ? MARKERS[tab].test(env.content()) : /ollision/.test(env.content());
  const TOPO_WHOLE = /\/api\/analytics\/topology\?[^#]*reach=shown/;

  await test('a late whole-topology answer after a window change draws nothing; the new window asks and draws', async () => {
    const env = pageEnv();
    await env.mount('#/analytics');
    const releaseStale = env.hold(TOPO_WHOLE);
    await env.clickTab('topology');
    assert.ok(!drawn(env, 'topology'), 'Topology drew before its answer');
    const releaseFresh = env.hold(TOPO_WHOLE);
    await env.setWindow('7d');
    assert.ok(env.fetchLog.includes('/api/analytics/topology?window=7d&reach=shown'), 'no new request for the new window: ' + env.fetchLog.join(', '));
    await releaseStale();
    assert.ok(!drawn(env, 'topology'), 'the answer of the old window drew');
    await releaseFresh();
    assert.ok(drawn(env, 'topology'), 'the answer of the new window did not draw');
    assert.strictEqual(env.fetchLog.filter((u) => TOPO_WHOLE.test(u)).length, 2, 'whole topology requests: ' + env.fetchLog.join(', '));
  });

  await test('a late hash-collisions answer after a region change draws nothing; the new region asks and draws', async () => {
    const env = pageEnv();
    await env.mount('#/analytics');
    const releaseStale = env.hold(/hash-collisions/);
    await env.clickTab('collisions');
    const releaseFresh = env.hold(/hash-collisions\?region=SJC/);
    await env.changeRegion('SJC');
    assert.ok(env.fetchLog.includes('/api/analytics/hash-collisions?region=SJC'), 'no new request for the region: ' + env.fetchLog.join(', '));
    await releaseStale();
    assert.ok(!drawn(env, 'collisions'), 'the answer of the old region drew');
    await releaseFresh();
    assert.ok(drawn(env, 'collisions'), 'the answer of the new region did not draw');
  });

  await test('an error on a heavy part shows on its tab, and the next opening asks again and draws', async () => {
    const env = pageEnv();
    await env.mount('#/analytics');
    env.fail(/hash-collisions/, 1);
    await env.clickTab('collisions');
    assert.ok(/Failed to load/.test(env.content()), 'no error line: ' + env.content().slice(0, 120));
    await env.clickTab('overview');
    await env.clickTab('collisions');
    assert.strictEqual(env.fetchLog.filter((u) => /hash-collisions/.test(u)).length, 2, 'the reopening did not ask again');
    assert.ok(drawn(env, 'collisions'), 'Hash Collisions did not draw after the reopening');
    assert.ok(!/Failed to load/.test(env.content()), 'the error stayed');
    const t = pageEnv();
    await t.mount('#/analytics');
    t.fail(TOPO_WHOLE, 1);
    await t.clickTab('topology');
    assert.ok(/Failed to load/.test(t.content()), 'no error line on Topology');
    await t.clickTab('overview');
    await t.clickTab('topology');
    assert.ok(drawn(t, 'topology'), 'Topology did not draw after the reopening');
  });

  await test('an error that lands after the reader left the tab draws no error line over the open one', async () => {
    const env = pageEnv();
    await env.mount('#/analytics');
    env.fail(/hash-collisions/, 1);
    const release = env.hold(/hash-collisions/);
    await env.clickTab('collisions');
    await env.clickTab('overview');
    await release();
    assert.ok(/Total Transmissions/.test(env.content()), 'Overview was replaced: ' + env.content().slice(0, 120));
    assert.ok(!/Failed to load/.test(env.content()), 'an error line over Overview');
  });

  await test('leaving the tab while its part loads: the answer draws nothing over the open tab and is kept for the next opening', async () => {
    for (const [tab, away, re] of [['topology', 'overview', TOPO_WHOLE], ['collisions', 'rf', /hash-collisions/], ['topology', 'collisions', TOPO_WHOLE]]) {
      const env = pageEnv();
      await env.mount('#/analytics');
      const release = env.hold(re);
      await env.clickTab(tab);
      await env.clickTab(away);
      const open = env.content();
      assert.ok(open.length > 200, away + ' did not draw: ' + open.slice(0, 80));
      await release();
      assert.strictEqual(env.content(), open, tab + ' drew over ' + away);
      const asked = env.fetchLog.filter((u) => re.test(u)).length;
      await env.clickTab(tab);
      assert.ok(drawn(env, tab), tab + ' did not draw on reopening');
      assert.strictEqual(env.fetchLog.filter((u) => re.test(u)).length, asked, tab + ' asked again for a part it had');
    }
  });

  await test('Hash Stats says which numbers the window does not change', async () => {
    const env = pageEnv();
    await env.mount('#/analytics?tab=hashsizes&window=1h');
    const html = env.content();
    assert.ok(/unique repeaters across the retained history</.test(html), 'By Repeaters does not say it spans the retained history');
    assert.ok(/2\+ byte hash paths across the retained history\./.test(html), 'Multi-Byte Hash Adopters does not say it spans the retained history');
  });

  await test('the distance tab asks for distance?region=… and plain distance', async () => {
    const env = pageEnv();
    env.setFilters('SJC');
    await env.mount('#/analytics?tab=distance');
    assert.ok(env.fetchLog.includes('/api/analytics/distance?region=SJC'), env.fetchLog.join(', '));
    const env2 = pageEnv();
    await env2.mount('#/analytics?tab=distance');
    assert.ok(env2.fetchLog.includes('/api/analytics/distance'), env2.fetchLog.join(', '));
  });

  console.log('\n=== #183: tab state across leave and return ===');

  await test('select Topology, leave, return without ?tab=: button and content are Overview', async () => {
    const env = pageEnv();
    await env.mount('#/analytics');
    await env.clickTab('topology');
    assert.ok(MARKERS.topology.test(env.content()), 'Topology did not render on click');
    env.destroy();
    await env.mount('#/analytics');
    assert.deepStrictEqual(env.activeTabs(), ['overview'], 'active button');
    assert.ok(MARKERS.overview.test(env.content()), 'content is not Overview: ' + env.content().slice(0, 200));
    assert.ok(!MARKERS.topology.test(env.content()), 'content is still Topology');
  });

  await test('select Topology, leave, return with ?tab=topology: button and content are Topology', async () => {
    const env = pageEnv();
    await env.mount('#/analytics');
    await env.clickTab('topology');
    env.destroy();
    await env.mount('#/analytics?tab=topology');
    assert.deepStrictEqual(env.activeTabs(), ['topology'], 'active button');
    assert.ok(MARKERS.topology.test(env.content()), 'content is not Topology: ' + env.content().slice(0, 200));
  });

  await test('select Topology, then (without destroy) mount with an unknown ?tab=: Overview', async () => {
    const env = pageEnv();
    await env.mount('#/analytics');
    await env.clickTab('topology');
    await env.mount('#/analytics?tab=no-such-tab');
    assert.deepStrictEqual(env.activeTabs(), ['overview'], 'active button');
    assert.ok(MARKERS.overview.test(env.content()), 'content is not Overview: ' + env.content().slice(0, 200));
  });

  console.log('\n=== #193: ?tab= never reaches a selector ===');

  // Each value either throws in a selector (a quote) or builds a selector
  // list that matches a real button ('overview', 'rf'). All must end on
  // Overview, with Overview rendered: _currentTab is a real tab again.
  const hostileTabs = ['x"', 'x"],[data-tab="overview', 'x"],[data-tab="rf', 'overview"]', '\\', '', 'overview', '__proto__'];
  for (const value of hostileTabs) {
    await test('?tab=' + JSON.stringify(value) + ' shows Overview with Overview active, no exception', async () => {
      const env = pageEnv();
      await env.mount('#/analytics?tab=' + encodeURIComponent(value));
      assert.strictEqual(env.initError(), null, 'init() threw: ' + (env.initError() && env.initError().message));
      assert.deepStrictEqual(env.activeTabs(), ['overview'], 'active button');
      assert.ok(MARKERS.overview.test(env.content()), 'content is not Overview: ' + env.content().slice(0, 200));
    });
  }

  await test('a hostile ?tab= after another tab was selected still ends on Overview', async () => {
    const env = pageEnv();
    await env.mount('#/analytics');
    await env.clickTab('topology');
    env.destroy();
    await env.mount('#/analytics?tab=' + encodeURIComponent('x"],[data-tab="topology'));
    assert.strictEqual(env.initError(), null, 'init() threw');
    assert.deepStrictEqual(env.activeTabs(), ['overview'], 'active button');
    assert.ok(MARKERS.overview.test(env.content()) && !MARKERS.topology.test(env.content()), 'content is not Overview');
    await env.clickTab('topology');
    assert.ok(MARKERS.topology.test(env.content()), 'tab switching broken after the hostile mount');
  });

  console.log('\n=== #193: remaining #191 test gaps ===');

  await test('the neighbor-graph tab asks for neighbor-graph?region=…&min_count=1&min_score=0', async () => {
    const env = pageEnv();
    env.setFilters('SJC');
    await env.mount('#/analytics?tab=neighbor-graph');
    assert.ok(env.fetchLog.includes('/api/analytics/neighbor-graph?region=SJC&min_count=1&min_score=0'), env.fetchLog.join(', '));
    const env2 = pageEnv();
    await env2.mount('#/analytics?tab=neighbor-graph');
    assert.ok(env2.fetchLog.includes('/api/analytics/neighbor-graph?min_count=1&min_score=0'), env2.fetchLog.join(', '));
  });

  // Open the Prefix Tool with a window selected elsewhere. Its prefix
  // inventory covers the retained history within the selected geography.
  await test('the Prefix Tool\'s own hash-sizes request carries region and area', async () => {
    const env = pageEnv();
    env.setFilters('SJC', 'north');
    await env.mount('#/analytics?window=7d');
    env.invalidateApiCache('/analytics');
    env.fetchLog.length = 0;
    await env.clickTab('prefix-tool');
    const urls = env.fetchLog.filter((u) => /\/api\/analytics\/hash-sizes/.test(u));
    assert.deepStrictEqual(urls, ['/api/analytics/hash-sizes?region=SJC&area=north']);
  });

  await test('the Prefix Tool\'s own hash-sizes request is plain without filters', async () => {
    const env = pageEnv();
    await env.mount('#/analytics');
    env.invalidateApiCache('/analytics');
    env.fetchLog.length = 0;
    await env.clickTab('prefix-tool');
    assert.deepStrictEqual(env.fetchLog.filter((u) => /\/api\/analytics\/hash-sizes/.test(u)), ['/api/analytics/hash-sizes']);
  });

  await test('the area filter is shown on the mounted tab only where it applies', async () => {
    const env = pageEnv();
    await env.mount('#/analytics');
    assert.strictEqual(env.areaFilterDisplay(), '', 'Overview: area filter not shown');
    await env.mount('#/analytics?tab=prefix-tool');
    assert.strictEqual(env.areaFilterDisplay(), 'none', 'Prefix Tool: area filter not hidden');
    await env.clickTab('rf');
    assert.strictEqual(env.areaFilterDisplay(), '', 'RF: area filter not shown after the switch');
    await env.clickTab('prefix-tool');
    assert.strictEqual(env.areaFilterDisplay(), 'none', 'Prefix Tool: area filter not hidden after the switch');
  });

  await test('returning to a plain #/analytics after a tab without the area filter shows it again', async () => {
    const env = pageEnv();
    await env.mount('#/analytics?tab=prefix-tool');
    env.destroy();
    await env.mount('#/analytics');
    assert.strictEqual(env.areaFilterDisplay(), '');
  });

  console.log('\n=== #193: withQuery(path, frag) contract ===');

  await test('withQuery is exposed for the test', async () => {
    assert.strictEqual(typeof pageEnv().withQuery, 'function', 'window._analyticsWithQuery missing');
  });

  const WQ = [
    // path, fragment, expected
    ['/a', '', '/a'],
    ['/a', undefined, '/a'],
    ['/a', null, '/a'],
    ['/a', '&region=X', '/a?region=X'],
    ['/a', '&region=X&area=Y', '/a?region=X&area=Y'],
    ['/a', '?region=X', '/a?region=X'],
    ['/a', 'region=X', '/a?region=X'],
    ['/a', '&', '/a'],
    ['/a', '?', '/a'],
    ['/a?x=1', '', '/a?x=1'],
    ['/a?x=1', '&region=X', '/a?x=1&region=X'],
    ['/a?x=1', '?region=X', '/a?x=1&region=X'],
    ['/a?x=1', 'region=X', '/a?x=1&region=X'],
    ['/a?x=1', '&', '/a?x=1'],
  ];
  for (const [path, frag, want] of WQ) {
    await test('withQuery(' + JSON.stringify(path) + ', ' + JSON.stringify(frag) + ') = ' + JSON.stringify(want), async () => {
      assert.strictEqual(pageEnv().withQuery(path, frag), want);
    });
  }

  // The pre-#179 call sites built their query strings by hand. The helper
  // must produce exactly those strings for every filter combination.
  await test('withQuery equals the hand-built query strings it replaced (every filter combination)', async () => {
    const { withQuery } = pageEnv();
    const rqsV = ['', '&region=SJC', '&region=' + encodeURIComponent('A,B')];
    const aqsV = ['', '&area=north', '&area=' + encodeURIComponent('a&b')];
    const twV = ['', '&window=7d'];
    const oldSep = (q) => { const t = q.slice(1); return t ? '?' + t : ''; };
    let compared = 0;
    for (const r of rqsV) for (const a of aqsV) for (const t of twV) {
      const cases = [
        [r + a, oldSep(r + a)],                               // hash-collisions, Prefix Tool hash-sizes
        [r + a + t, oldSep(r + a + t)],                       // Hash Stats hash-sizes, rf, topology, relay-airtime-share
        [r + t, oldSep(r + t)],                               // channels
        [r, r ? '?' + r.slice(1) : ''],                       // distance
      ];
      for (const [frag, want] of cases) { assert.strictEqual(withQuery('/x', frag), '/x' + want); compared++; }
      const sep = r ? '?' + r.slice(1) : '';                  // neighbor-graph
      assert.strictEqual(withQuery('/x', r + '&min_count=1&min_score=0'), '/x' + sep + (sep ? '&' : '?') + 'min_count=1&min_score=0');
      compared++;
    }
    assert.strictEqual(compared, 90, 'URL pairs compared');
  });

  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  if (failed > 0) process.exit(1);
})();
