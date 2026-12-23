// #1480: an account's My Mesh nodes must never be written to the browser's
// favorites (meshcore-favorites). Signed in they count as favorites when
// favorites are read; signing out leaves the stored favorites as they were.
//
// Runs the REAL public/roles.js, my-nodes.js, app.js, nodes.js and
// account.js in one vm context. account.js boots against a stubbed fetch
// (accounts on, signed in with A and B); the sign-out is the real
// signedOut(), reached by a 401 on GET /api/account.
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

const read = f => fs.readFileSync(path.join(__dirname, 'public', f), 'utf8');
const FAV = 'meshcore-favorites';
const A = 'aa'.repeat(32);
const B = 'bb'.repeat(32);
const H = 'cc'.repeat(32); // starred by hand before signing in
const X = 'dd'.repeat(32); // starred by hand while signed in
const L = 'ee'.repeat(32); // on the browser's own My Mesh list

let passed = 0, failed = 0;
async function check(label, fn) {
  try { await fn(); passed++; console.log('  ✅ ' + label); }
  catch (e) { failed++; console.log('  ❌ ' + label + ': ' + e.message); }
}

function makeCtx() {
  const store = {};
  const parses = { n: 0 };
  const countingJSON = {
    parse: function () { parses.n++; return JSON.parse.apply(JSON, arguments); },
    stringify: JSON.stringify.bind(JSON),
  };
  const routes = { config: { enabled: true }, account: { status: 200, body: null } };
  const ctx = {
    console, Date, Math, Array, Object, String, Number, Boolean, RegExp, Error, TypeError,
    Map, Set, Promise, URLSearchParams, Infinity, NaN, parseInt, parseFloat, isNaN, isFinite,
    encodeURIComponent, decodeURIComponent,
    JSON: countingJSON,
    setTimeout: () => 0, clearTimeout: () => {}, setInterval: () => 0, clearInterval: () => {},
    requestAnimationFrame: () => 0,
    performance: { now: () => Date.now() },
    addEventListener: () => {}, removeEventListener: () => {}, dispatchEvent: () => {},
    CustomEvent: class CustomEvent {},
    location: { hash: '' },
    localStorage: {
      getItem: k => (k in store ? store[k] : null),
      setItem: (k, v) => { store[k] = String(v); },
      removeItem: k => { delete store[k]; },
    },
    sessionStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    document: {
      readyState: 'complete',
      createElement: () => ({ style: {}, setAttribute() {}, appendChild() {}, addEventListener() {}, classList: { add() {}, remove() {}, toggle() {} } }),
      head: { appendChild: () => {} },
      body: { appendChild: () => {}, classList: { add() {}, remove() {}, toggle() {}, contains: () => false } },
      getElementById: () => null,
      addEventListener: () => {},
      querySelectorAll: () => [],
      querySelector: () => null,
    },
    fetch: (url) => {
      const reply = (status, body) => Promise.resolve({ status, ok: status >= 200 && status < 300, json: () => Promise.resolve(body) });
      if (url === '/api/account/config') return reply(200, routes.config);
      if (url === '/api/account') return reply(routes.account.status, routes.account.body || { error: 'signed out' });
      return reply(404, {});
    },
  };
  ctx.window = ctx;
  ctx.self = ctx;
  vm.createContext(ctx);
  const load = f => vm.runInContext(read(f), ctx, { filename: f });
  load('payload-labels.js');
  load('roles.js');
  load('my-nodes.js');
  load('app.js');
  // nodes.js needs these page globals at load; none touch favorites.
  ctx.registerPage = () => {};
  ctx.RegionFilter = { init() {}, onChange: () => () => {}, getRegionParam: () => '', offChange() {}, regionQueryString: () => '' };
  ctx.AreaFilter = { init() {}, onChange: () => () => {}, getAreaParam: () => '', offChange() {} };
  ctx.onWS = () => {}; ctx.offWS = () => {}; ctx.debouncedOnWS = fn => fn;
  ctx.invalidateApiCache = () => {};
  ctx.connectWS = () => {};
  ctx.HopResolver = { init() {}, resolve: () => ({}), ready: () => false };
  ctx.api = () => Promise.resolve({ nodes: [], counts: {} });
  ctx.CLIENT_TTL = { nodeList: 90000, nodeDetail: 240000, nodeHealth: 240000, observers: 60000 };
  ctx.initTabBar = () => {};
  ctx.makeColumnsResizable = () => {};
  ctx.debounce = fn => fn;
  load('neighbor-list.js');
  load('nodes.js');
  return { ctx, store, routes, parses, load };
}

// signIn boots the real account.js with the account holding `nodes`.
async function signIn(env, nodes) {
  env.routes.account = { status: 200, body: { identityPrefix: 'a1b2c3d4', myNodes: nodes.map(pk => ({ pubkey: pk, name: 'n' })), limits: { maxMyNodes: 50 } } };
  if (!env.ctx.Account) env.load('account.js');
  await env.ctx.Account.boot();
  if (!env.ctx.Account.signedIn()) await env.ctx.Account.refresh();
  assert.equal(env.ctx.MyNodes.signedIn(), true, 'signed in');
}
// signOut: the session ends (401) and account.js runs its real signedOut().
async function signOut(env) {
  env.routes.account = { status: 401, body: { error: 'unauthorized' } };
  await env.ctx.Account.refresh();
  assert.equal(env.ctx.MyNodes.signedIn(), false, 'signed out');
}
const loadNodesSync = env => env.ctx._nodesSyncClaimedToFavorites();
const stored = env => JSON.parse(env.store[FAV] || '[]');

(async () => {
  console.log('\n=== #1480: account My Mesh nodes and the browser favorites ===');

  await check('sign in with A and B, load Nodes, sign out: meshcore-favorites is unchanged', async () => {
    const env = makeCtx();
    env.store[FAV] = JSON.stringify([H]);
    await signIn(env, [A, B]);
    loadNodesSync(env);
    assert.deepEqual(stored(env), [H], 'nothing written while signed in');
    await signOut(env);
    assert.deepEqual(stored(env), [H]);
    assert.equal(env.ctx.isFavorite(A), false);
    assert.equal(env.ctx.isFavorite(B), false);
    assert.deepEqual([...env.ctx.getFavorites()], [H]);
  });

  await check('signed in, the account nodes count as favorites (star, list, filter)', async () => {
    const env = makeCtx();
    env.store[FAV] = JSON.stringify([H]);
    await signIn(env, [A, B]);
    loadNodesSync(env);
    assert.equal(env.ctx.isFavorite(A), true);
    assert.equal(env.ctx.isFavorite(B), true);
    assert.equal(env.ctx.isFavorite(H), true);
    assert.deepEqual([...env.ctx.getFavorites()].sort(), [A, B, H].sort());
    assert.match(env.ctx.favStar(A), /class="fav-star[^"]* on"/);
    assert.match(env.ctx.favStar(A), /aria-pressed="true"/);
  });

  await check('a star set by hand while signed in survives signing out', async () => {
    const env = makeCtx();
    await signIn(env, [A, B]);
    loadNodesSync(env);
    assert.equal(env.ctx.toggleFavorite(X), true, 'star turns on');
    assert.deepEqual(stored(env), [X]);
    await signOut(env);
    assert.deepEqual(stored(env), [X]);
    assert.equal(env.ctx.isFavorite(X), true);
  });

  await check('stars an older version already copied are never deleted', async () => {
    const env = makeCtx();
    env.store[FAV] = JSON.stringify([A, H]); // A copied by an older version
    await signIn(env, [A, B]);
    loadNodesSync(env);
    await signOut(env);
    assert.deepEqual(stored(env), [A, H]);
  });

  await check('click on an account node star while signed in: it turns off and nothing is stored', async () => {
    const env = makeCtx();
    env.store[FAV] = JSON.stringify([H]);
    await signIn(env, [A, B]);
    loadNodesSync(env);
    assert.equal(env.ctx.toggleFavorite(A), false, 'star turns off, as before');
    assert.equal(env.ctx.isFavorite(A), false);
    assert.doesNotMatch(env.ctx.favStar(A), /class="fav-star[^"]* on"/);
    assert.deepEqual(stored(env), [H]);
    assert.equal(env.ctx.toggleFavorite(A), true, 'a second click turns it on again');
    assert.equal(env.ctx.isFavorite(A), true);
    assert.deepEqual(stored(env), [H], 'the account node is still not stored');
    await signOut(env);
    assert.deepEqual(stored(env), [H]);
  });

  await check('an account node also starred by an older version: a click turns it off and removes the old copy', async () => {
    const env = makeCtx();
    env.store[FAV] = JSON.stringify([A, H]);
    await signIn(env, [A, B]);
    assert.equal(env.ctx.toggleFavorite(A), false);
    assert.equal(env.ctx.isFavorite(A), false);
    assert.deepEqual(stored(env), [H], 'the user removed it, so the stored copy goes');
  });

  await check('a stored star on an account node survives a click off and on again', async () => {
    const env = makeCtx();
    env.store[FAV] = JSON.stringify([A, H]);
    await signIn(env, [A, B]);
    for (let i = 0; i < 2; i++) {
      assert.equal(env.ctx.toggleFavorite(A), false);
      assert.deepEqual(stored(env), [H]);
      assert.equal(env.ctx.toggleFavorite(A), true);
      assert.deepEqual(stored(env), [H, A], 'the star the user had is stored again');
    }
    assert.equal(env.ctx.toggleFavorite(B), false);
    assert.equal(env.ctx.toggleFavorite(B), true);
    assert.deepEqual(stored(env), [H, A], 'B was never stored and is not now');
    await signOut(env);
    assert.equal(env.ctx.isFavorite(A), true);
    assert.equal(env.ctx.isFavorite(B), false);
  });

  await check('a star clicked off belongs to that account: the next account starts with its own', async () => {
    const env = makeCtx();
    await signIn(env, [A]);
    assert.equal(env.ctx.toggleFavorite(A), false);
    await signOut(env); // no favorite is read while signed out
    env.routes.account = { status: 200, body: { identityPrefix: 'ffffffff', myNodes: [{ pubkey: A, name: 'n' }], limits: { maxMyNodes: 50 } } };
    await env.ctx.Account.refresh();
    assert.equal(env.ctx.MyNodes.accountId(), 'ffffffff');
    assert.equal(env.ctx.isFavorite(A), true);
  });

  await check('the same account getting one more node keeps a star clicked off', async () => {
    const env = makeCtx();
    await signIn(env, [A]);
    assert.equal(env.ctx.toggleFavorite(A), false);
    env.routes.account.body = { identityPrefix: 'a1b2c3d4', myNodes: [A, B].map(pk => ({ pubkey: pk, name: 'n' })), limits: { maxMyNodes: 50 } };
    await env.ctx.Account.refresh();
    assert.equal(env.ctx.isFavorite(B), true);
    assert.equal(env.ctx.isFavorite(A), false);
  });

  await check('a caller that changes the list from getFavorites changes nothing else', async () => {
    const env = makeCtx();
    env.store[FAV] = JSON.stringify([H]);
    env.ctx.getFavorites().push(X);
    assert.deepEqual([...env.ctx.getFavorites()], [H]);
  });

  await check('signed out, the browser\'s own My Mesh list is still copied to favorites (as today)', async () => {
    const env = makeCtx();
    env.store['meshcore-my-nodes'] = JSON.stringify([{ pubkey: L, name: 'L' }]);
    env.store[FAV] = JSON.stringify([H]);
    loadNodesSync(env);
    assert.deepEqual(stored(env), [H, L]);
    assert.equal(env.ctx.toggleFavorite(L), false, 'unstar, as today');
    assert.deepEqual(stored(env), [H]);
    assert.equal(env.ctx.toggleFavorite(L), true);
    assert.deepEqual(stored(env), [H, L]);
  });

  await check('signed in, only the browser\'s own list is copied, never the account\'s', async () => {
    const env = makeCtx();
    env.store['meshcore-my-nodes'] = JSON.stringify([{ pubkey: L, name: 'L' }]);
    env.store[FAV] = JSON.stringify([H]);
    await signIn(env, [A]);
    loadNodesSync(env);
    assert.deepEqual(stored(env), [H, L]);
    await signOut(env);
    assert.deepEqual(stored(env), [H, L]);
  });

  await check('the settings export carries only the stored favorites, never the account nodes', async () => {
    const env = makeCtx();
    env.store[FAV] = JSON.stringify([H]);
    await signIn(env, [A, B]);
    loadNodesSync(env);
    env.ctx.SITE_CONFIG = {};
    env.ctx.MutationObserver = class { observe() {} };
    env.ctx.getComputedStyle = () => ({ getPropertyValue: () => '' });
    env.ctx.document.documentElement = { style: { setProperty() {}, removeProperty() {}, getPropertyValue: () => '' }, dataset: {}, getAttribute: () => 'dark' };
    env.ctx.document.readyState = 'loading';
    env.load('customize-v2.js');
    const out = env.ctx._customizerV2.readOverrides();
    assert.deepEqual([...out.favorites], [H]);
  });

  await check('2,000 isFavorite/favStar calls parse the storage at most twice (no parse per row)', async () => {
    const env = makeCtx();
    const favs = []; for (let i = 0; i < 40; i++) favs.push(i.toString(16).padStart(64, '0'));
    env.store[FAV] = JSON.stringify(favs);
    await signIn(env, [A, B]);
    env.ctx.isFavorite(A); // warm
    env.parses.n = 0;
    for (let i = 0; i < 2000; i++) env.ctx.favStar(i.toString(16).padStart(64, '0'));
    assert.ok(env.parses.n <= 2, 'JSON.parse calls: ' + env.parses.n);
    // A write through toggleFavorite or by another tab is seen at once.
    env.store[FAV] = JSON.stringify([X]);
    assert.equal(env.ctx.isFavorite(X), true);
    assert.equal(env.ctx.isFavorite(favs[0]), false);
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
