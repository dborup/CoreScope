// #342 M2: favorites follow the account, behind a per-account switch that
// is off by default.
//
// Runs the REAL public/payload-labels.js, roles.js, my-nodes.js,
// favorites.js, app.js, neighbor-list.js, nodes.js, antenna-claims.js,
// account-links.js and account.js in one vm context. account.js boots
// against a stubbed fetch that records every request; the status poller is
// the real one, driven by a timer queue the test flushes.
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

const read = f => fs.readFileSync(path.join(__dirname, 'public', f), 'utf8');
const FAV = 'meshcore-favorites';
const ACCT_FAV = 'meshcore-account-favorites';
const A = 'aa'.repeat(32); // on the account's favorites
const B = 'bb'.repeat(32); // on the account's favorites
const H = 'cc'.repeat(32); // starred in this browser before signing in
const X = 'dd'.repeat(32); // starred while signed in
const L = 'ee'.repeat(32); // on the browser's own My Mesh list
const M = 'f1'.repeat(32); // on the account's My Mesh list

let passed = 0, failed = 0;
async function check(label, fn) {
  try { await fn(); passed++; console.log('  ✅ ' + label); }
  catch (e) { failed++; console.log('  ❌ ' + label + ': ' + (e && e.stack || e)); }
}

function el(tag) {
  const e = {
    tagName: String(tag).toUpperCase(), style: {}, children: [], attrs: {}, textContent: '', className: '', parentNode: null,
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    setAttribute(k, v) { this.attrs[k] = String(v); }, getAttribute(k) { return this.attrs[k] == null ? null : this.attrs[k]; },
    appendChild(c) { c.parentNode = this; this.children.push(c); return c; },
    removeChild(c) { this.children = this.children.filter(x => x !== c); c.parentNode = null; },
    addEventListener() {}, querySelector: () => null, querySelectorAll: () => [],
  };
  return e;
}

function makeCtx(opts) {
  opts = opts || {};
  const store = {};
  const session = {};
  const parses = { n: 0 };
  const gets = { n: 0 };
  const requests = [];
  const timers = [];
  const routes = {
    config: { enabled: true },
    account: { status: 200, body: null },
    write: { status: 202 },      // POST /api/account/favorites and /sync
    applied: { status: 'done' }, // GET /api/account/requests/{id}
  };
  const listeners = [];
  const body = el('body');
  let rid = 0;
  const ctx = {
    console, Date, Math, Array, Object, String, Number, Boolean, RegExp, Error, TypeError,
    Map, Set, Promise, URLSearchParams, Infinity, NaN, parseInt, parseFloat, isNaN, isFinite,
    encodeURIComponent, decodeURIComponent,
    JSON: { parse: function () { parses.n++; return JSON.parse.apply(JSON, arguments); }, stringify: JSON.stringify.bind(JSON) },
    setTimeout: (fn) => { timers.push(fn); return timers.length; }, clearTimeout: () => {},
    setInterval: () => 0, clearInterval: () => {},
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
      createElement: el,
      head: el('head'),
      body,
      getElementById: id => body.children.find(c => c.id === id) || null,
      addEventListener: () => {},
      querySelectorAll: () => [],
      querySelector: () => null,
    },
    fetch: (url, init) => {
      const method = (init && init.method) || 'GET';
      const reqBody = init && init.body ? JSON.parse(init.body) : undefined;
      requests.push({ method, url, body: reqBody });
      const reply = (status, b) => Promise.resolve({ status, ok: status >= 200 && status < 300, json: () => Promise.resolve(b) });
      if (url === '/api/account/config') return reply(200, routes.config);
      if (url === '/api/account') return reply(routes.account.status, routes.account.body || { error: 'signed out' });
      if (method === 'POST' && (url === '/api/account/favorites' || url === '/api/account/sync' || url === '/api/account/my-nodes')) {
        if (routes.write.status === 'network') return Promise.reject(new TypeError('Failed to fetch'));
        rid++;
        return reply(routes.write.status, routes.write.status === 202 ? { requestId: 'f'.repeat(15) + rid.toString(16) } : { error: 'too many account changes right now, please try again later' });
      }
      if (url.indexOf('/api/account/requests/') === 0) return reply(200, routes.applied);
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
  if (!opts.withoutFavoritesJs) load('favorites.js');
  load('app.js');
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
  load('admin-key.js'); // index.html loads it before antenna-claims.js
  load('antenna-claims.js');
  load('account-links.js');
  // flush runs the queued timers (the status poller) and lets the promises
  // they start settle, until nothing is left.
  async function flush() {
    for (let round = 0; round < 50; round++) {
      await new Promise(r => setImmediate(r));
      if (!timers.length) { await new Promise(r => setImmediate(r)); if (!timers.length) return; }
      const run = timers.splice(0);
      run.forEach(fn => { try { fn(); } catch (e) { /* a timer of another module */ } });
    }
  }
  return { ctx, store, session, routes, parses, gets, requests, load, listeners, body, flush };
}

function accountBody(o) {
  o = o || {};
  const prefix = o.prefix || 'a1b2c3d4';
  const ids = o.ids || ['id-a1'];
  return {
    identityPrefix: prefix,
    identities: ids.map((id, i) => ({ id, prefix: i === 0 ? prefix : 'f0f0f0f' + i, addedAt: 1, current: i === 0 })),
    myNodes: (o.myNodes || []).map(pk => ({ pubkey: pk, name: 'n' })),
    sync: { favorites: !!o.sync },
    favorites: o.sync ? (o.favorites || []) : [],
    limits: { maxMyNodes: 50, maxFavorites: o.max || 200 },
  };
}
async function signIn(env, o) {
  env.routes.account = { status: 200, body: accountBody(o) };
  if (!env.ctx.Account) env.load('account.js');
  await env.ctx.Account.boot();
  await env.ctx.Account.refresh();
  assert.equal(env.ctx.MyNodes.signedIn(), true, 'signed in');
}
async function signOut(env) {
  env.routes.account = { status: 401, body: { error: 'unauthorized' } };
  await env.ctx.Account.refresh();
  assert.equal(env.ctx.MyNodes.signedIn(), false, 'signed out');
}
const browserList = env => JSON.parse(env.store[FAV] || '[]');
const favWrites = env => env.requests.filter(r => r.method === 'POST' && (r.url === '/api/account/favorites' || r.url === '/api/account/sync'));
const favs = env => [...env.ctx.getFavorites()].sort();
// settle runs fn (an account call that waits for the ingestor), drives the
// poller, and returns its outcome.
async function settle(env, fn) {
  const p = fn();
  await env.flush();
  return p;
}
const notice = env => {
  const n = env.body.children.find(c => c.attrs['data-testid'] === 'fav-notice');
  return n ? n.textContent : '';
};

(async () => {
  console.log('\n=== #342 M2: favorites follow the account ===');

  await check('signed out: stars are the browser list, nothing is sent', async () => {
    const env = makeCtx();
    env.routes.config = { enabled: true };
    env.store[FAV] = JSON.stringify([H]);
    env.load('account.js');
    env.routes.account = { status: 401, body: {} };
    await env.ctx.Account.boot();
    assert.equal(env.ctx.toggleFavorite(X), true);
    assert.deepEqual(browserList(env), [H, X]);
    assert.deepEqual(favs(env), [H, X].sort());
    assert.equal(favWrites(env).length, 0);
  });

  await check('accounts off: stars stay in the browser, nothing is sent', async () => {
    const env = makeCtx();
    env.routes.config = { enabled: false };
    env.store[ACCT_FAV] = JSON.stringify({ identityPrefix: 'old', identities: [], max: 200, keys: [A] }); // left by an earlier page
    env.load('account.js');
    await env.ctx.Account.boot();
    assert.equal(env.store[ACCT_FAV], undefined, 'a stale account copy is dropped');
    assert.equal(env.ctx.toggleFavorite(X), true);
    assert.deepEqual(browserList(env), [X]);
    assert.equal(favWrites(env).length, 0);
  });

  await check('signed in with the switch off (the default): stars stay in the browser, nothing is sent', async () => {
    const env = makeCtx();
    env.store[FAV] = JSON.stringify([H]);
    await signIn(env, { sync: false });
    assert.equal(env.ctx.Favorites.syncOn(), false);
    assert.equal(env.store[ACCT_FAV], undefined);
    env.ctx.toggleFavorite(X);
    env.ctx.toggleFavorite(H);
    assert.deepEqual(browserList(env), [X]);
    assert.equal(favWrites(env).length, 0, 'no favorites request while the switch is off');
  });

  await check('switch on: the account list is the stars, the browser list is kept apart', async () => {
    const env = makeCtx();
    env.store[FAV] = JSON.stringify([H]);
    await signIn(env, { sync: true, favorites: [A, B] });
    assert.equal(env.ctx.Favorites.syncOn(), true);
    assert.deepEqual(favs(env), [A, B].sort(), 'the browser star H waits for Add all');
    assert.equal(env.ctx.isFavorite(H), false);
    assert.equal(env.ctx.toggleFavorite(X), true);
    assert.equal(env.ctx.toggleFavorite(A), false);
    assert.deepEqual(browserList(env), [H], 'the browser list is untouched');
    assert.deepEqual(JSON.parse(env.store[ACCT_FAV]).keys, [B, X]);
    assert.deepEqual(favWrites(env).map(r => r.body), [{ op: 'add', pubkey: X }, { op: 'remove', pubkey: A }]);
    // Only node keys go out.
    favWrites(env).forEach(r => assert.deepEqual(Object.keys(r.body).sort(), ['op', 'pubkey']));
  });

  await check('the account My Mesh nodes still count as favorites with the switch on (#1480 unchanged)', async () => {
    const env = makeCtx();
    await signIn(env, { sync: true, favorites: [A], myNodes: [M] });
    assert.deepEqual(favs(env), [A, M].sort());
    assert.equal(env.ctx.toggleFavorite(M), false, 'clicked off for this tab');
    assert.equal(favWrites(env).length, 0, 'an account node never stored as a favorite');
  });

  await check('Add all: only the browser stars the account lacks, in one add-all, cut to the room left', async () => {
    const env = makeCtx();
    env.store[FAV] = JSON.stringify([A, H, X]);
    await signIn(env, { sync: true, favorites: [A, B], max: 3 });
    const plan = env.ctx.Favorites.addAllPlan();
    assert.deepEqual([...plan.send], [H], 'room for one');
    assert.deepEqual([...plan.left], [X], 'the rest is named, and stays starred in this browser');
    assert.deepEqual([...env.ctx.Favorites.migrationCandidates()], [H, X]);
    assert.equal(env.ctx.Favorites.migrationDismissed(), false);
    env.ctx.Favorites.dismissMigration();
    assert.equal(env.ctx.Favorites.migrationDismissed(), true);
  });

  await check('sign out: the account copy goes, the browser list is shown again', async () => {
    const env = makeCtx();
    env.store[FAV] = JSON.stringify([H]);
    await signIn(env, { sync: true, favorites: [A, B] });
    env.ctx.toggleFavorite(X);
    await signOut(env);
    assert.equal(env.store[ACCT_FAV], undefined, 'no account favorites left in this browser');
    assert.deepEqual(favs(env), [H]);
    const before = favWrites(env).length;
    env.ctx.toggleFavorite(L);
    assert.equal(favWrites(env).length, before, 'signed out, a star is not sent');
    assert.deepEqual(browserList(env), [H, L]);
  });

  await check('another account signs in on this browser: none of the first account\'s favorites', async () => {
    const env = makeCtx();
    await signIn(env, { sync: true, favorites: [A, B] });
    await signIn(env, { sync: true, favorites: [X], prefix: '99887766', ids: ['id-other'] });
    assert.deepEqual(favs(env), [X]);
    assert.equal(JSON.parse(env.store[ACCT_FAV]).identityPrefix, '99887766');
    await signIn(env, { sync: false, prefix: '55554444', ids: ['id-third'] });
    assert.equal(env.store[ACCT_FAV], undefined);
    assert.deepEqual(favs(env), []);
  });

  await check('turning the switch off: this browser keeps a copy, the account copy goes', async () => {
    const env = makeCtx();
    env.store[FAV] = JSON.stringify([H]);
    await signIn(env, { sync: true, favorites: [A, B] });
    env.routes.account = { status: 200, body: accountBody({ sync: false }) };
    const out = await settle(env, () => env.ctx.Account.setFavoritesSync(false));
    assert.equal(out.ok, true);
    assert.deepEqual(favWrites(env).map(r => r.body), [{ favorites: false }]);
    assert.deepEqual(browserList(env).sort(), [A, B, H].sort(), 'nothing lost on this device');
    assert.equal(env.store[ACCT_FAV], undefined);
    assert.deepEqual(favs(env), [A, B, H].sort());
  });

  await check('turning the switch off fails: nothing changes in this browser', async () => {
    const env = makeCtx();
    env.store[FAV] = JSON.stringify([H]);
    await signIn(env, { sync: true, favorites: [A] });
    env.routes.applied = { status: 'error', error: 'this session has ended, please sign in again' };
    const out = await settle(env, () => env.ctx.Account.setFavoritesSync(false));
    assert.equal(out.ok, false);
    assert.match(out.error, /session has ended/);
    assert.deepEqual(browserList(env), [H]);
    assert.equal(env.ctx.Favorites.syncOn(), true);
  });

  await check('turning the switch on: one sync write, nothing from the browser list', async () => {
    const env = makeCtx();
    env.store[FAV] = JSON.stringify([H, X]);
    await signIn(env, { sync: false });
    env.routes.account = { status: 200, body: accountBody({ sync: true, favorites: [] }) };
    const out = await settle(env, () => env.ctx.Account.setFavoritesSync(true));
    assert.equal(out.ok, true);
    assert.deepEqual(favWrites(env).map(r => r.body), [{ favorites: true }]);
    assert.equal(env.ctx.Favorites.syncOn(), true);
    assert.deepEqual(favs(env), [], 'H and X are offered, never sent on their own');
    const sent = await settle(env, () => env.ctx.Account.addAllFavorites());
    assert.equal(sent.ok, true);
    assert.deepEqual(favWrites(env).map(r => r.body)[1], { op: 'add-all', pubkeys: [H, X] });
  });

  await check('a refused write (429) says it was not saved and reads the account again', async () => {
    const env = makeCtx();
    await signIn(env, { sync: true, favorites: [A] });
    env.routes.write = { status: 429 };
    const reads = env.requests.filter(r => r.url === '/api/account').length;
    // The star on the page, as bindFavStars left it after the click.
    const btn = el('button');
    btn.dataset = { fav: X };
    btn.attrs['aria-pressed'] = 'true';
    env.ctx.document.querySelectorAll = sel => (sel === '.fav-star[data-fav]' ? [btn] : []);
    env.ctx.toggleFavorite(X);
    await env.flush();
    assert.match(notice(env), /Not saved to your account/);
    assert.ok(env.requests.filter(r => r.url === '/api/account').length > reads, 'the account was read again');
    assert.deepEqual(favs(env), [A], 'the server copy is shown again');
    assert.equal(btn.attrs['aria-pressed'], 'false', 'the star on the page is drawn again');
  });

  await check('a write the ingestor refuses (switched off on another device) says so', async () => {
    const env = makeCtx();
    await signIn(env, { sync: true, favorites: [A] });
    env.routes.applied = { status: 'error', error: 'favorites are not kept on this account, turn on Keep my favorites on my account first' };
    env.routes.account = { status: 200, body: accountBody({ sync: false }) };
    env.ctx.toggleFavorite(X);
    await env.flush();
    assert.match(notice(env), /Not saved to your account/);
    assert.match(notice(env), /not kept on this account/);
    assert.equal(env.ctx.Favorites.syncOn(), false, 'the account read again says the switch is off');
  });

  await check('loss of network: not saved, and the notice says so', async () => {
    const env = makeCtx();
    await signIn(env, { sync: true, favorites: [A] });
    env.routes.write = { status: 'network' };
    env.ctx.toggleFavorite(X);
    await env.flush();
    assert.match(notice(env), /Not saved to your account/);
  });

  await check('a full account list refuses the star here, sends nothing and says so', async () => {
    const env = makeCtx();
    await signIn(env, { sync: true, favorites: [A, B], max: 2 });
    assert.equal(env.ctx.toggleFavorite(X), false);
    assert.equal(env.ctx.isFavorite(X), false);
    assert.equal(favWrites(env).length, 0);
    assert.match(notice(env), /at most 2 favorites/);
  });

  await check('the browser My Mesh list is copied into the browser favorites, never to the account', async () => {
    const env = makeCtx();
    env.store['meshcore-my-nodes'] = JSON.stringify([{ pubkey: L, name: 'mine' }]);
    await signIn(env, { sync: true, favorites: [A] });
    env.ctx._nodesSyncClaimedToFavorites();
    assert.deepEqual(browserList(env), [L]);
    assert.equal(favWrites(env).length, 0);
    assert.deepEqual(JSON.parse(env.store[ACCT_FAV]).keys, [A]);
  });

  await check('another tab signs out: this tab shows the browser list at once', async () => {
    const env = makeCtx();
    env.store[FAV] = JSON.stringify([H]);
    await signIn(env, { sync: true, favorites: [A] });
    assert.deepEqual(favs(env), [A]);
    delete env.store[ACCT_FAV]; // the other tab's signedOut()
    delete env.store['meshcore-account-my-nodes'];
    assert.deepEqual(favs(env), [H]);
  });

  await check('the nodes table parses nothing per row with the switch on (2,000 rows)', async () => {
    const env = makeCtx();
    const keys = [];
    for (let i = 0; i < 200; i++) keys.push(i.toString(16).padStart(64, '0'));
    await signIn(env, { sync: true, favorites: keys });
    env.ctx.isFavorite(A); // warm the cache
    env.parses.n = 0;
    for (let i = 0; i < 2000; i++) env.ctx.isFavorite(i.toString(16).padStart(64, '0'));
    assert.equal(env.parses.n, 0, 'JSON.parse calls during 2,000 isFavorite');
  });

  await check('2,000 favStar calls read localStorage at most twice per row: signed out, switch off, switch on', async () => {
    for (const state of ['signed out', 'switch off', 'switch on']) {
      const env = makeCtx();
      env.store[FAV] = JSON.stringify([H]);
      env.load('account.js');
      if (state === 'signed out') { env.routes.account = { status: 401, body: {} }; await env.ctx.Account.boot(); }
      else await signIn(env, { sync: state === 'switch on', favorites: [A, B] });
      env.ctx.isFavorite(A); // warm
      env.gets.n = 0;
      for (let i = 0; i < 2000; i++) env.ctx.favStar(i.toString(16).padStart(64, '0'));
      assert.ok(env.gets.n <= 4000, state + ': localStorage.getItem calls: ' + env.gets.n);
    }
  });

  await check('signed out, an account copy left behind is never shown or written', async () => {
    const env = makeCtx();
    env.store[FAV] = JSON.stringify([H]);
    env.store[ACCT_FAV] = JSON.stringify({ identityPrefix: 'a1b2c3d4', identities: [], max: 200, keys: [A] });
    assert.deepEqual(favs(env), [H]);
    assert.equal(env.ctx.isFavorite(A), false);
    env.ctx.toggleFavorite(X);
    assert.deepEqual(browserList(env), [H, X]);
    assert.deepEqual(JSON.parse(env.store[ACCT_FAV]).keys, [A], 'the left-behind copy is not written');
  });

  await check('an account copy tagged with another account is not shown or written', async () => {
    const env = makeCtx();
    env.store[FAV] = JSON.stringify([H]);
    env.load('account.js');
    await signIn(env, { sync: true, favorites: [A] });
    assert.deepEqual(favs(env), [A]);
    // Another account's copy, as a second tab could leave it for a moment.
    env.store[ACCT_FAV] = JSON.stringify({ identityPrefix: 'ffffffff', identities: [], max: 200, keys: [B] });
    assert.equal(env.ctx.isFavorite(B), false);
    assert.deepEqual(favs(env), [H]);
    env.ctx.toggleFavorite(X);
    assert.deepEqual(JSON.parse(env.store[ACCT_FAV]).keys, [B], 'the other account\'s copy is not written');
    assert.ok(!env.requests.some(r => r.url === '/api/account/favorites' && /"pubkey":"[0-9a-f]+"/.test(r.body || '') && (r.body || '').includes(X)), 'nothing sent for the wrong account');
  });

  await check('without favorites.js (a page missing the file) app.js shows no stars and throws nothing', async () => {
    const env = makeCtx({ withoutFavoritesJs: true });
    env.store[FAV] = JSON.stringify([H]);
    assert.deepEqual([...env.ctx.getFavorites()], []);
    assert.equal(env.ctx.isFavorite(H), false);
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
