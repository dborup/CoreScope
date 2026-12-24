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

// makeCtx(shared): pass another env's { store, session } to load the page
// again on the same browser tab (a reload, #1495).
function makeCtx(shared) {
  const store = shared ? shared.store : {};
  const session = shared ? shared.session : {};
  const parses = { n: 0 };
  const gets = { n: 0 };
  const countingJSON = {
    parse: function () { parses.n++; return JSON.parse.apply(JSON, arguments); },
    stringify: JSON.stringify.bind(JSON),
  };
  const routes = { config: { enabled: true }, account: { status: 200, body: null } };
  const listeners = []; // window listeners, so a test can fire another tab's storage event
  const ctx = {
    console, Date, Math, Array, Object, String, Number, Boolean, RegExp, Error, TypeError,
    Map, Set, Promise, URLSearchParams, Infinity, NaN, parseInt, parseFloat, isNaN, isFinite,
    encodeURIComponent, decodeURIComponent,
    JSON: countingJSON,
    setTimeout: () => 0, clearTimeout: () => {}, setInterval: () => 0, clearInterval: () => {},
    requestAnimationFrame: () => 0,
    performance: { now: () => Date.now() },
    addEventListener: (type, fn) => { listeners.push({ type, fn }); },
    removeEventListener: () => {}, dispatchEvent: () => {},
    CustomEvent: class CustomEvent {},
    location: { hash: '' },
    localStorage: {
      getItem: k => { gets.n++; return k in store ? store[k] : null; },
      setItem: (k, v) => { store[k] = String(v); },
      removeItem: k => { delete store[k]; },
    },
    sessionStorage: {
      getItem: k => (k in session ? session[k] : null),
      setItem: (k, v) => { session[k] = String(v); },
      removeItem: k => { delete session[k]; },
    },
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
  load('favorites.js'); // #342 M2: index.html loads it before app.js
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
  return { ctx, store, session, routes, parses, gets, load, listeners };
}
// otherTab: another tab of this browser writes (or removes, v === null)
// localStorage key k; this tab gets the storage event.
function otherTab(env, k, v) {
  const oldValue = k in env.store ? env.store[k] : null;
  if (v === null) delete env.store[k]; else env.store[k] = v;
  const ev = { key: k, oldValue, newValue: v, storageArea: env.ctx.localStorage };
  env.listeners.filter(l => l.type === 'storage').forEach(l => l.fn(ev));
}

// accountBody is GET /api/account's shape: the companion this session signed
// in with (prefix) and every companion of the account (ids, #1129).
function accountBody(nodes, prefix, ids) {
  prefix = prefix || 'a1b2c3d4';
  ids = ids || ['id-a1'];
  return {
    identityPrefix: prefix,
    identities: ids.map((id, i) => ({ id, prefix: i === 0 ? prefix : 'f0f0f0f' + i, addedAt: 1, current: i === 0 })),
    myNodes: nodes.map(pk => ({ pubkey: pk, name: 'n' })),
    limits: { maxMyNodes: 50 },
  };
}
// signIn boots the real account.js with the account holding `nodes`.
async function signIn(env, nodes, prefix, ids) {
  env.routes.account = { status: 200, body: accountBody(nodes, prefix, ids) };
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
    env.routes.account = { status: 200, body: accountBody([A], 'ffffffff', ['id-other']) };
    await env.ctx.Account.refresh();
    assert.equal(JSON.parse(env.store[env.ctx.MyNodes.ACCOUNT_KEY]).identityPrefix, 'ffffffff');
    assert.equal(env.ctx.isFavorite(A), true);
  });

  await check('the same account getting one more node keeps a star clicked off', async () => {
    const env = makeCtx();
    await signIn(env, [A]);
    assert.equal(env.ctx.toggleFavorite(A), false);
    env.routes.account.body = accountBody([A, B]);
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

  console.log('\n=== #1495: clicked-off account stars across a reload, a companion change and sign-out ===');

  await check('#1495 1: a hand-set star on an account node survives off, reload, on, sign out', async () => {
    const env = makeCtx();
    env.store[FAV] = JSON.stringify([A, H]);
    await signIn(env, [A, B]);
    assert.equal(env.ctx.toggleFavorite(A), false);
    assert.deepEqual(stored(env), [H], 'the off click removed the stored copy');
    const env2 = makeCtx(env); // reload, same tab
    await signIn(env2, [A, B]);
    assert.equal(env2.ctx.isFavorite(A), false, 'still off after the reload, as before it');
    assert.equal(env2.ctx.toggleFavorite(A), true);
    assert.deepEqual(stored(env2), [H, A], 'the star set by hand is stored again');
    await signOut(env2);
    assert.equal(env2.ctx.isFavorite(A), true);
  });

  await check('#1495 1: the issue\'s order (off, reload, off, on, sign out) keeps the hand-set star', async () => {
    const env = makeCtx();
    env.store[FAV] = JSON.stringify([A, H]);
    await signIn(env, [A, B]);
    env.ctx.toggleFavorite(A); // off: removes the stored copy
    const env2 = makeCtx(env);
    await signIn(env2, [A, B]);
    if (env2.ctx.isFavorite(A)) env2.ctx.toggleFavorite(A); // off, if it shows on
    assert.equal(env2.ctx.toggleFavorite(A), true);
    await signOut(env2);
    assert.equal(env2.ctx.isFavorite(A), true);
    assert.deepEqual(stored(env2), [H, A]);
  });

  await check('#1495 1: an account node never stored is still not stored across a reload', async () => {
    const env = makeCtx();
    env.store[FAV] = JSON.stringify([H]);
    await signIn(env, [A, B]);
    assert.equal(env.ctx.toggleFavorite(B), false);
    const env2 = makeCtx(env);
    await signIn(env2, [A, B]);
    assert.equal(env2.ctx.isFavorite(B), false, 'still off after the reload');
    assert.equal(env2.ctx.toggleFavorite(B), true);
    assert.deepEqual(stored(env2), [H]);
    await signOut(env2);
    assert.equal(env2.ctx.isFavorite(B), false);
  });

  await check('#1495 1: after a reload the clicked-off stars of one account do not reach another account', async () => {
    const env = makeCtx();
    await signIn(env, [B]);
    env.ctx.toggleFavorite(B);
    const env2 = makeCtx(env);
    env2.store[env2.ctx.MyNodes.ACCOUNT_KEY] = JSON.stringify({ identityPrefix: 'ffffffff', identities: ['id-other'], max: 50, nodes: [{ pubkey: B, name: 'n' }] });
    assert.equal(env2.ctx.isFavorite(B), true, 'another account (other companion, no shared id) sees its own star');
  });

  await check('#1495 2: the same account through another companion keeps the clicked-off stars', async () => {
    const env = makeCtx();
    env.store[FAV] = JSON.stringify([A, H]);
    await signIn(env, [A, B], 'a1b2c3d4', ['id-a1', 'id-a2']);
    env.ctx.toggleFavorite(A); // off, removes the stored copy
    env.ctx.toggleFavorite(B); // off, never stored
    env.routes.account = { status: 200, body: accountBody([A, B], '99999999', ['id-a2', 'id-a1']) };
    await env.ctx.Account.refresh();
    assert.equal(JSON.parse(env.store[env.ctx.MyNodes.ACCOUNT_KEY]).identityPrefix, '99999999');
    assert.equal(env.ctx.isFavorite(A), false, 'A stays off');
    assert.equal(env.ctx.isFavorite(B), false, 'B stays off');
    assert.equal(env.ctx.toggleFavorite(A), true);
    assert.deepEqual(stored(env), [H, A], 'the hand-set star is restored');
  });

  await check('#1495 2: another account (no shared companion) still starts with its own stars', async () => {
    const env = makeCtx();
    await signIn(env, [A], 'a1b2c3d4', ['id-a1']);
    env.ctx.toggleFavorite(A);
    env.routes.account = { status: 200, body: accountBody([A], '99999999', ['id-b1']) };
    await env.ctx.Account.refresh();
    assert.equal(env.ctx.isFavorite(A), true);
  });

  await check('#1495 3: signing out forgets the clicked-off stars at once, even with no read in between', async () => {
    const env = makeCtx();
    env.store[FAV] = JSON.stringify([H]);
    await signIn(env, [A]);
    assert.equal(env.ctx.toggleFavorite(A), false);
    await signOut(env); // no favorite is read while signed out
    assert.deepEqual(Object.keys(env.session).filter(k => /favorites/.test(k)), [], 'nothing left in sessionStorage');
    await signIn(env, [A]); // the same account and companion again
    assert.equal(env.ctx.isFavorite(A), true, 'the star shows again, through the account');
    const env2 = makeCtx(env); // nor after a reload
    await signIn(env2, [A]);
    assert.equal(env2.ctx.isFavorite(A), true);
  });

  await check('#1495 1: an account node never stored, off, reload, on, reload, stays on (F2)', async () => {
    const env = makeCtx();
    env.store[FAV] = JSON.stringify([H]);
    await signIn(env, [A, B]);
    assert.equal(env.ctx.toggleFavorite(B), false);
    const env2 = makeCtx(env);
    await signIn(env2, [A, B]);
    assert.equal(env2.ctx.isFavorite(B), false, 'still off after the first reload');
    assert.equal(env2.ctx.toggleFavorite(B), true);
    const hidden = env2.session['meshcore-favorites-account-hidden'];
    assert.ok(!hidden || !JSON.parse(hidden).keys.some(e => e[0] === B), 'the on click is written back: ' + hidden);
    const env3 = makeCtx(env2);
    await signIn(env3, [A, B]);
    assert.equal(env3.ctx.isFavorite(B), true, 'still on after the second reload');
    assert.deepEqual(stored(env3), [H], 'and never stored');
  });

  await check('#1495 2: the same prefix with companion ids on both sides and none shared is another account (F3)', async () => {
    const env = makeCtx();
    env.store[FAV] = JSON.stringify([A, H]);
    await signIn(env, [A], 'a1b2c3d4', ['id-a1']);
    assert.equal(env.ctx.toggleFavorite(A), false); // removes A's hand star
    // The companion is moved to account X (a fresh link id), X signs in.
    const env2 = makeCtx(env); // reload
    await signIn(env2, [A], 'a1b2c3d4', ['id-x1']);
    assert.equal(env2.ctx.isFavorite(A), true, 'X starts with its own star on');
    assert.equal(env2.ctx.toggleFavorite(A), false);
    assert.equal(env2.ctx.toggleFavorite(A), true);
    assert.deepEqual(stored(env2), [H], 'X does not restore the star A clicked off');
  });

  await check('#1495 2: an older record without companion ids still matches by prefix (F3)', async () => {
    const env = makeCtx();
    await signIn(env, [B], 'a1b2c3d4', ['id-a1']);
    env.ctx.toggleFavorite(B);
    const v = JSON.parse(env.session['meshcore-favorites-account-hidden']);
    v.ids = []; // written before the ids were known
    env.session['meshcore-favorites-account-hidden'] = JSON.stringify(v);
    const env2 = makeCtx(env);
    await signIn(env2, [B], 'a1b2c3d4', ['id-a1']);
    assert.equal(env2.ctx.isFavorite(B), false, 'kept: one side has no ids');
  });

  await check('#1495 2: a prefix match adopts the companion ids, so a later move is seen (F3)', async () => {
    const env = makeCtx();
    await signIn(env, [B], 'a1b2c3d4', ['id-a1']);
    env.ctx.toggleFavorite(B);
    const v = JSON.parse(env.session['meshcore-favorites-account-hidden']);
    v.ids = [];
    env.session['meshcore-favorites-account-hidden'] = JSON.stringify(v);
    const env2 = makeCtx(env);
    await signIn(env2, [B], 'a1b2c3d4', ['id-a1']);
    assert.equal(env2.ctx.isFavorite(B), false);
    assert.deepEqual(JSON.parse(env2.session['meshcore-favorites-account-hidden']).ids, ['id-a1'], 'the ids are adopted');
    const env3 = makeCtx(env2); // the companion now belongs to another account
    await signIn(env3, [B], 'a1b2c3d4', ['id-x1']);
    assert.equal(env3.ctx.isFavorite(B), true, 'the other account starts with its own star on');
  });

  await check('#1495 3: a sign-out in another tab forgets this tab\'s clicked-off stars (F4)', async () => {
    const env = makeCtx();
    env.store[FAV] = JSON.stringify([A, H]);
    await signIn(env, [A, B]);
    assert.equal(env.ctx.toggleFavorite(A), false);
    assert.equal(env.ctx.toggleFavorite(B), false);
    const KEY = env.ctx.MyNodes.ACCOUNT_KEY;
    const acct = env.store[KEY];
    otherTab(env, KEY, null); // the other tab signs out
    assert.deepEqual(Object.keys(env.session).filter(k => /favorites/.test(k)), [], 'nothing left in sessionStorage');
    otherTab(env, KEY, acct); // and the same account signs in again there
    assert.equal(env.ctx.isFavorite(A), true, 'A shows again, through the account');
    assert.equal(env.ctx.isFavorite(B), true, 'B shows again, through the account');
    assert.deepEqual(stored(env), [H]);
    const env2 = makeCtx(env); // nor after a reload
    assert.equal(env2.ctx.isFavorite(B), true);
    // Other keys, or the account changing in another tab, are not a sign-out.
    env2.ctx.toggleFavorite(B);
    otherTab(env2, 'meshcore-theme', 'dark');
    otherTab(env2, 'meshcore-theme', null);
    otherTab(env2, KEY, acct.replace('"max":50', '"max":51'));
    assert.equal(env2.ctx.isFavorite(B), false, 'still off');
    // One listener for the page, none added per row or per click.
    const count = () => env2.listeners.filter(l => l.type === 'storage').length;
    const before = count();
    for (let i = 0; i < 100; i++) env2.ctx.favStar(i.toString(16).padStart(64, '0'));
    env2.ctx.toggleFavorite(B); env2.ctx.toggleFavorite(B);
    otherTab(env2, KEY, null);
    assert.equal(count(), before, 'storage listeners: ' + before + ' -> ' + count());
  });

  await check('#1495 3: localStorage.clear() in another tab forgets them too (F4)', async () => {
    const env = makeCtx();
    await signIn(env, [B]);
    assert.equal(env.ctx.toggleFavorite(B), false);
    Object.keys(env.store).forEach(k => { delete env.store[k]; });
    env.listeners.filter(l => l.type === 'storage').forEach(l => l.fn({ key: null, newValue: null }));
    assert.deepEqual(Object.keys(env.session).filter(k => /favorites/.test(k)), [], 'nothing left in sessionStorage');
  });

  await check('#1495 4: 2,000 favStar calls read localStorage at most twice per row', async () => {
    for (const signedIn of [false, true]) {
      const env = makeCtx();
      env.store[FAV] = JSON.stringify([H]);
      if (signedIn) await signIn(env, [A, B]);
      env.ctx.isFavorite(A); // warm
      env.gets.n = 0;
      for (let i = 0; i < 2000; i++) env.ctx.favStar(i.toString(16).padStart(64, '0'));
      assert.ok(env.gets.n <= 4000, (signedIn ? 'signed in' : 'signed out') + ': localStorage.getItem calls: ' + env.gets.n);
    }
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
