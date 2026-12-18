/**
 * #1303 M2: api(path, { post }) sends a JSON POST (the My Mesh summary) and
 * keys its cache and in-flight entry by the path plus the body, so two key
 * sets never share an answer, the same set does, and a path-prefix
 * invalidateApiCache still drops it. A GET is unchanged.
 *
 * Loads the real public/app.js in a vm sandbox (the #243 harness); only
 * fetch is stubbed.
 *
 * Usage: node test-issue-1303-api-post.js
 */
'use strict';

const vm = require('vm');
const fs = require('fs');
const path = require('path');
const assert = require('assert');

const APP_JS_PATH = path.join(__dirname, 'public', 'app.js');

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function flush(n) {
  let p = Promise.resolve();
  for (let i = 0; i < (n || 10); i++) p = p.then(() => new Promise((r) => setImmediate(r)));
  return p;
}

function makeSandbox() {
  const parked = [];
  const ctx = {
    window: { addEventListener: () => {}, dispatchEvent: () => {} },
    document: {
      readyState: 'complete',
      getElementById: () => null,
      addEventListener: () => {},
      querySelectorAll: () => [],
      querySelector: () => null,
      createElement: () => ({ style: {} }),
      head: { appendChild: () => {} },
    },
    console, Date, Promise, Map, Set, JSON, Math, Error, TypeError, Array, Object, String, Number, RegExp,
    parseInt, parseFloat, isNaN, isFinite, encodeURIComponent, decodeURIComponent,
    setTimeout: (fn) => setTimeout(fn, 0), clearTimeout: () => {},
    setInterval: () => 1, clearInterval: () => {},
    performance: { now: () => Date.now() },
    location: { hash: '' },
    addEventListener: () => {},
    dispatchEvent: () => {},
  };
  ctx.fetch = function (url, init) {
    // app.js's own top-level config fetch is answered at once.
    if (url.indexOf('/api/config/') === 0) return Promise.resolve({ ok: true, status: 200, json: async () => ({}), headers: { get: () => null } });
    const d = deferred();
    parked.push({ url, init, d });
    return d.promise;
  };
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(APP_JS_PATH, 'utf8'), ctx, { filename: APP_JS_PATH });
  for (const k of Object.keys(ctx.window)) ctx[k] = ctx.window[k];
  return {
    api: ctx.api,
    invalidateApiCache: ctx.invalidateApiCache,
    parked,
    fetchesFor: (p) => parked.filter((f) => f.url === '/api' + p),
    answer: (entry, body) => entry.d.resolve({ ok: true, status: 200, json: async () => body, headers: { get: () => null } }),
  };
}

let passed = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log('  ✅ ' + name); }
  catch (e) { failed++; console.log('  ❌ ' + name + ': ' + (e && e.message)); }
}

(async () => {
  console.log('\n=== #1303 M2: api(path, { post }) ===');

  await test('a post is a JSON POST of the body', async () => {
    const h = makeSandbox();
    const p = h.api('/my-mesh/summary', { post: { keys: ['a'] } });
    await flush();
    const f = h.fetchesFor('/my-mesh/summary');
    assert.strictEqual(f.length, 1);
    assert.strictEqual(f[0].init.method, 'POST');
    assert.strictEqual(f[0].init.headers['Content-Type'], 'application/json');
    assert.strictEqual(f[0].init.body, JSON.stringify({ keys: ['a'] }));
    h.answer(f[0], { nodes: [] });
    assert.deepStrictEqual(await p, { nodes: [] });
  });

  await test('a GET still sends no init (unchanged)', async () => {
    const h = makeSandbox();
    h.api('/stats');
    await flush();
    assert.strictEqual(h.fetchesFor('/stats')[0].init, undefined);
  });

  await test('in flight: the same body joins, another body fetches', async () => {
    const h = makeSandbox();
    const a1 = h.api('/my-mesh/summary', { ttl: 60000, post: { keys: ['a'] } });
    const a2 = h.api('/my-mesh/summary', { ttl: 60000, post: { keys: ['a'] } });
    const b = h.api('/my-mesh/summary', { ttl: 60000, post: { keys: ['b'] } });
    await flush();
    const f = h.fetchesFor('/my-mesh/summary');
    assert.strictEqual(f.length, 2, 'one fetch per body (got ' + f.length + ')');
    h.answer(f[0], { v: 'a' });
    h.answer(f[1], { v: 'b' });
    assert.deepStrictEqual([await a1, await a2, await b], [{ v: 'a' }, { v: 'a' }, { v: 'b' }]);
  });

  await test('cached per body; a /my-mesh prefix invalidation drops it; bust fetches', async () => {
    const h = makeSandbox();
    const first = h.api('/my-mesh/summary', { ttl: 60000, post: { keys: ['a'] } });
    await flush();
    h.answer(h.fetchesFor('/my-mesh/summary')[0], { v: 1 });
    await first;
    await h.api('/my-mesh/summary', { ttl: 60000, post: { keys: ['a'] } });
    assert.strictEqual(h.fetchesFor('/my-mesh/summary').length, 1, 'the same body is served from the cache');
    const other = h.api('/my-mesh/summary', { ttl: 60000, post: { keys: ['a', 'b'] } });
    await flush();
    assert.strictEqual(h.fetchesFor('/my-mesh/summary').length, 2, 'another body is not');
    h.answer(h.fetchesFor('/my-mesh/summary')[1], { v: 2 });
    await other;
    h.invalidateApiCache('/my-mesh');
    h.api('/my-mesh/summary', { ttl: 60000, post: { keys: ['a'] } });
    await flush();
    assert.strictEqual(h.fetchesFor('/my-mesh/summary').length, 3, 'invalidated by the path prefix');
    h.api('/my-mesh/summary', { ttl: 60000, bust: true, post: { keys: ['a', 'b'] } });
    await flush();
    assert.strictEqual(h.fetchesFor('/my-mesh/summary').length, 4, 'bust asks again');
  });

  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})();
