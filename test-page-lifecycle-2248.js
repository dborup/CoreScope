'use strict';

// Controlled promises exercise the shipped pages, not copies of their loaders.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const flush = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
let passed = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (error) { failed++; console.error('  ✗ ' + name + ': ' + error.message); }
}
function deferred() {
  let resolve, reject;
  const promise = new Promise((a, b) => { resolve = a; reject = b; });
  return { promise, resolve, reject };
}
function element(id) {
  const listeners = new Map();
  let html = '', buttons = [];
  return {
    id, value: '', textContent: '', style: {}, dataset: {},
    classList: { add() {}, remove() {}, contains: () => false },
    set innerHTML(value) {
      html = String(value);
      buttons = [...html.matchAll(/<button data-days="(\d+)"/g)].map(match => {
        const button = element('day-' + match[1]); button.dataset.days = match[1]; return button;
      });
    },
    get innerHTML() { return html; },
    addEventListener(type, fn) { listeners.set(type, fn); },
    removeEventListener(type) { listeners.delete(type); },
    dispatch(type, event = {}) { return listeners.get(type)?.(event); },
    querySelectorAll(selector) { return selector === '#timeRangeBtns button' ? buttons : []; },
    querySelector: () => null, setAttribute() {}, appendChild() {},
  };
}
function nodeData(name) {
  return {
    node: { name, public_key: 'ab'.repeat(32), role: 'repeater' },
    computedStats: {}, peerInteractions: [], activityTimeline: [], snrTrend: [],
    packetTypeBreakdown: [], observerCoverage: [], hopDistribution: [], uptimeHeatmap: [],
  };
}
function nodeEnvironment() {
  const app = element('app'), requests = [], elements = {};
  ['batteryStatusBadge', 'batteryEmpty', 'hopAnalyticsEmpty', 'hopAnalyticsSummary'].forEach(id => { elements[id] = element(id); });
  let page;
  const context = {
    console, Date, Math, JSON, Set, Map, Promise, URLSearchParams,
    document: { documentElement: {}, getElementById: id => elements[id] || null },
    getComputedStyle: () => ({ getPropertyValue: () => '' }),
    Chart: Object.assign(function () {}, { defaults: {} }),
    CLIENT_TTL: {}, escapeHtml: value => String(value).replace(/</g, '&lt;'),
    timeAgo: () => '', registerPage: (_name, p) => { page = p; },
    api: path => { const request = { path, ...deferred() }; requests.push(request); return request.promise; },
  };
  context.window = context;
  vm.runInNewContext(fs.readFileSync('public/node-analytics.js', 'utf8'), context);
  return { app, page, requests, elements, context, start: () => page.init(app, 'ab'.repeat(32) + '/analytics') };
}
function filter() {
  const listeners = new Set();
  return { init() {}, onChange(fn) { listeners.add(fn); return fn; }, offChange(fn) { listeners.delete(fn); },
    regionQueryString: () => '', areaQueryString: () => '', fire() { for (const fn of [...listeners]) fn(); }, listeners };
}
function analyticsEnvironment() {
  const app = element('app'), elements = {}, requests = [], RegionFilter = filter(), AreaFilter = filter();
  const el = id => elements[id] || (elements[id] = element(id));
  const windowListeners = new Map();
  let page;
  const context = {
    console, Date, Math, JSON, Set, Map, Promise, URLSearchParams, location: { hash: '#/analytics' },
    document: { documentElement: {}, getElementById: el, querySelectorAll: () => [], querySelector: () => null, createElement: () => element('') },
    getComputedStyle: () => ({ getPropertyValue: () => '' }),
    addEventListener: (type, fn) => windowListeners.set(type, fn), removeEventListener: type => windowListeners.delete(type),
    requestAnimationFrame() {}, cancelAnimationFrame() {}, setTimeout() {}, clearTimeout() {}, setInterval() {}, clearInterval() {},
    localStorage: { getItem: () => null, setItem() {} }, CLIENT_TTL: {}, RegionFilter, AreaFilter, initTabBar() {},
    escapeHtml: value => String(value).replace(/</g, '&lt;'),
    registerPage: (_name, p) => { page = p; },
    api: path => { const request = { path, ...deferred() }; requests.push(request); return request.promise; },
    fetchAllNodes: () => new Promise(() => {}), fetch: () => new Promise(() => {}),
  };
  context.window = context;
  vm.createContext(context);
  // index.html loads roles.js (window.safeCollator, #1219) before analytics.js.
  vm.runInContext(fs.readFileSync('public/roles.js', 'utf8'), context);
  vm.runInContext(fs.readFileSync('public/share-words.js', 'utf8'), context);
  vm.runInContext(fs.readFileSync('public/analytics.js', 'utf8'), context);
  return { page, app, requests, el, RegionFilter, AreaFilter, context, windowListeners };
}

(async () => {
  for (const rejects of [false, true]) {
    await test('node analytics drops late ' + (rejects ? 'error' : 'success') + ' after leaving', async () => {
      const env = nodeEnvironment(); env.start(); env.page.destroy(); env.app.innerHTML = 'Nodes list';
      if (rejects) env.requests[0].reject(new Error('old request')); else env.requests[0].resolve(nodeData('Old node'));
      await flush();
      assert.equal(env.app.innerHTML, 'Nodes list');
      assert.equal(env.requests.length, 1, 'a stale result must not start child requests');
    });
  }
  await test('same-node re-entry does not revive an earlier visit', async () => {
    const env = nodeEnvironment(); env.start(); env.page.destroy(); env.start();
    env.requests[1].resolve(nodeData('Current visit')); await flush();
    env.requests[0].resolve(nodeData('Earlier visit')); await flush();
    assert.match(env.app.innerHTML, /Current visit/); assert.doesNotMatch(env.app.innerHTML, /Earlier visit/);
  });
  await test('latest time range wins when the previous range arrives last', async () => {
    const env = nodeEnvironment(); env.start(); env.requests[0].resolve(nodeData('Initial')); await flush();
    const buttons = env.app.querySelectorAll('#timeRangeBtns button');
    buttons.find(button => button.dataset.days === '1').dispatch('click');
    buttons.find(button => button.dataset.days === '30').dispatch('click');
    env.requests.find(request => /analytics\?days=30$/.test(request.path)).resolve(nodeData('Thirty days')); await flush();
    env.requests.find(request => /analytics\?days=1$/.test(request.path)).resolve(nodeData('One day')); await flush();
    assert.match(env.app.innerHTML, /Thirty days/); assert.doesNotMatch(env.app.innerHTML, /One day/);
  });
  for (const child of ['battery', 'hop_analytics']) {
    for (const rejects of [false, true]) {
      await test(child + ' drops a late ' + (rejects ? 'error' : 'success') + ' after destroy', async () => {
        const env = nodeEnvironment(); env.start(); env.requests[0].resolve(nodeData('Current')); await flush();
        const request = env.requests.find(item => item.path.includes('/' + child + '?'));
        assert.ok(request, 'child request must actually run');
        env.page.destroy();
        Object.values(env.elements).forEach(item => { item.innerHTML = 'New page'; item.textContent = 'New page'; });
        if (rejects) request.reject(new Error('earlier child')); else request.resolve({ samples: [], packets: [] });
        await flush();
        for (const item of Object.values(env.elements)) {
          assert.equal(item.innerHTML, 'New page'); assert.equal(item.textContent, 'New page');
        }
      });
    }
  }
  await test('current node success and current errors still render', async () => {
    const env = nodeEnvironment(); env.start(); env.requests[0].resolve(nodeData('Current node')); await flush();
    assert.match(env.app.innerHTML, /Current node/); assert.equal(env.requests.length, 3);
    env.page.destroy(); env.start(); env.requests[3].reject(new Error('current failure')); await flush();
    assert.match(env.app.innerHTML, /current failure/);
  });
  await test('Analytics unregisters both filters, remains inactive after destroy, and remounts once', async () => {
    // #2114: Overview's batch is five requests (topology summary, no hash collisions).
    const env = analyticsEnvironment(); await env.page.init(env.app); assert.equal(env.requests.length, 5);
    assert.equal(env.RegionFilter.listeners.size, 1); assert.equal(env.AreaFilter.listeners.size, 1);
    env.page.destroy();
    assert.equal(env.RegionFilter.listeners.size, 0); assert.equal(env.AreaFilter.listeners.size, 0);
    env.RegionFilter.fire(); env.AreaFilter.fire(); assert.equal(env.requests.length, 5);
    await env.page.init(env.app); env.RegionFilter.fire();
    assert.equal(env.requests.length, 15, 'one mount and one filter change, not leaked callbacks');
    env.page.destroy();
  });
  await test('a self-loading deep-linked tab defers the shared batch and is not restarted by its answers', async () => {
    const env = analyticsEnvironment(); env.context.location.hash = '#/analytics?tab=prefix-tool';
    // The tab buttons are actual known buttons, not a selector derived from URL text.
    const tabs = ['overview', 'rf', 'prefix-tool'].map(tab => ({ dataset: { tab }, classList: { add() {}, remove() {} } }));
    env.el('analyticsTabs').querySelectorAll = () => tabs;
    const click = tab => env.el('analyticsTabs').dispatch('click', { target: { closest: () => tabs.find(btn => btn.dataset.tab === tab) } });
    const paths = () => env.requests.map(request => request.path);
    await env.page.init(env.app);
    assert.match(env.el('analyticsContent').innerHTML, /Loading prefix data/);
    assert.deepEqual(paths(), ['/analytics/hash-sizes'], 'only the independent tab makes a request');

    env.AreaFilter.areaQueryString = () => '&area=A';
    env.AreaFilter.fire();
    assert.deepEqual(paths(), ['/analytics/hash-sizes', '/analytics/hash-sizes?area=A'], 'filter change refreshes only the independent tab');

    click('overview');
    assert.equal(env.requests.length, 7, 'first shared tab starts one five-request batch (#2114)');
    const firstBatch = env.requests.slice(2);
    const sharedEndpoints = ['hash-sizes', 'rf', 'topology', 'channels', 'relay-airtime-share'];
    // #2114: Overview asks for topology's summary; Topology's whole answer
    // and the hash collisions wait for their tab.
    const batchPaths = area => sharedEndpoints.map(endpoint => '/analytics/' + endpoint +
      (endpoint === 'channels' ? '' : '?area=' + area) + (endpoint === 'topology' ? '&view=summary' : ''));
    assert.deepEqual(firstBatch.map(request => request.path), batchPaths('A'), 'the deferred batch uses the current filter');
    click('rf');
    assert.equal(env.requests.length, 7, 'another shared tab joins the in-flight batch');

    click('prefix-tool');
    assert.equal(env.requests.length, 8, 'the independent tab starts its own request again');
    const content = env.el('analyticsContent');
    const prefixHtml = content.innerHTML;
    const bulk = JSON.parse(fs.readFileSync('test-fixtures/analytics-tabs-172.json', 'utf8'));
    const key = { 'hash-sizes': 'hashData', rf: 'rfData', topology: 'topoData', channels: 'chanData', 'hash-collisions': 'collisionData' };
    const resolveBatch = async requests => {
      for (const request of requests) {
        const name = request.path.split('/').pop().split('?')[0];
        request.resolve(name === 'relay-airtime-share' ? { rows: [] } : bulk[key[name]]);
      }
      await flush();
    };
    await resolveBatch(firstBatch);
    assert.equal(env.requests.length, 8, 'a bulk success must not start the independent tab again');
    assert.equal(content.innerHTML, prefixHtml, 'a bulk success must not redraw the independent tab');
    click('overview');
    assert.equal(env.requests.length, 8, 'the shared tab reuses the loaded batch');
    assert.match(content.innerHTML, /Total Transmissions/);

    click('prefix-tool');
    assert.equal(env.requests.length, 9);
    env.AreaFilter.areaQueryString = () => '&area=B';
    env.AreaFilter.fire();
    assert.equal(env.requests.length, 10, 'changing the filter discards the old batch but does not eagerly reload it');
    click('overview');
    assert.equal(env.requests.length, 15);
    const secondBatch = env.requests.slice(10);
    assert.deepEqual(secondBatch.map(request => request.path), batchPaths('B'));
    env.page.destroy();
    content.innerHTML = 'New page';
    await resolveBatch(secondBatch);
    assert.equal(content.innerHTML, 'New page', 'a bulk success after destroy must not render');
    assert.equal(env.requests.length, 15);
  });
  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed) process.exitCode = 1;
})().catch(error => { console.error(error); process.exitCode = 1; });
