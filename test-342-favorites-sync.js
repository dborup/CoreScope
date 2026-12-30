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
      if (url === '/api/account/config') return routes.config === 'network' ? Promise.reject(new TypeError('Failed to fetch')) : reply(200, routes.config);
      if (url === '/api/account') {
        if (routes.account.status === 'network') return Promise.reject(new TypeError('Failed to fetch'));
        return reply(routes.account.status, routes.account.body || { error: 'signed out' });
      }
      if (method === 'POST' && (url === '/api/account/favorites' || url === '/api/account/sync' || url === '/api/account/my-nodes')) {
        if (routes.write.status === 'network') return Promise.reject(new TypeError('Failed to fetch'));
        // The reply is lost on the way back, but the server queued it.
        if (routes.write.status === 'lost') { rid++; return Promise.reject(new TypeError('Failed to fetch')); }
        rid++;
        return reply(routes.write.status, routes.write.status === 202 ? { requestId: 'f'.repeat(15) + rid.toString(16) } : { error: 'too many account changes right now, please try again later' });
      }
      if (url.indexOf('/api/account/requests/') === 0) return routes.applied === 404 ? reply(404, { error: 'Not found' }) : reply(200, routes.applied);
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
  async function flush(rounds) {
    for (let round = 0; round < (rounds || 50); round++) {
      await new Promise(r => setImmediate(r));
      if (!timers.length) { await new Promise(r => setImmediate(r)); if (!timers.length) return; }
      const run = timers.splice(0);
      run.forEach(fn => { try { fn(); } catch (e) { /* a timer of another module */ } });
    }
  }
  return { ctx, store, session, routes, parses, gets, requests, load, listeners, body, flush, timers };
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
// findEl: the first element under root (depth first) that matches.
function findEl(root, match) {
  for (const c of root.children) {
    if (match(c)) return c;
    const d = findEl(c, match);
    if (d) return d;
  }
  return null;
}
const noticeEl = env => findEl(env.body, c => c.attrs['data-testid'] === 'fav-notice');
const notice = env => {
  const n = noticeEl(env);
  return n ? n.textContent : '';
};

// coldStart (review F2): a page load with this browser's records from a
// signed-in visit (o), while the account API cannot be reached.
async function coldStart(o) {
  const first = makeCtx();
  first.store[FAV] = JSON.stringify([H]);
  await signIn(first, o);
  const env = makeCtx();
  Object.assign(env.store, first.store);
  env.routes.config = 'network';
  env.routes.account = { status: 'network' };
  env.load('account.js');
  await env.ctx.Account.boot();
  await env.flush();
  return env;
}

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
    // Review F5: the request log keeps each body as an object.
    assert.ok(!env.requests.some(r => r.url === '/api/account/favorites' && JSON.stringify(r.body || {}).includes(X)), 'nothing sent for the wrong account');
  });

  // ── Review F1: no star is lost when the switch is turned off ─────────

  await check('F1: turning it off keeps a favorite another device added after this page read the account', async () => {
    const env = makeCtx();
    env.store[FAV] = JSON.stringify([H]);
    await signIn(env, { sync: true, favorites: [A, B] });
    // Another device starred X since: the ingestor deletes A, B and X.
    env.routes.applied = { status: 'done', favoritesDeleted: [A, B, X] };
    env.routes.account = { status: 200, body: accountBody({ sync: false }) };
    const out = await settle(env, () => env.ctx.Account.setFavoritesSync(false));
    assert.equal(out.ok, true);
    assert.deepEqual(browserList(env).sort(), [A, B, H, X].sort(), 'X is kept in this browser');
    assert.deepEqual(favs(env), [A, B, H, X].sort());
  });

  await check('F1 (R2): the reply to Turn off is lost but the server applied it: this browser keeps them', async () => {
    const env = makeCtx();
    env.store[FAV] = JSON.stringify([H]);
    await signIn(env, { sync: true, favorites: [A, B] });
    env.routes.write = { status: 'lost' };
    env.routes.account = { status: 200, body: accountBody({ sync: false }) };
    const out = await settle(env, () => env.ctx.Account.setFavoritesSync(false));
    assert.equal(out.ok, false);
    assert.equal(out.unknown, true, 'a lost reply is not a refusal');
    assert.deepEqual(browserList(env).sort(), [A, B, H].sort());
    assert.equal(env.store[ACCT_FAV], undefined, 'the account read again says it is off');
    assert.deepEqual(favs(env), [A, B, H].sort());
  });

  await check('F1 (R3): the poller gives up and the ingestor applies Turn off later: this browser keeps them', async () => {
    const env = makeCtx();
    env.store[FAV] = JSON.stringify([H]);
    await signIn(env, { sync: true, favorites: [A, B] });
    env.routes.applied = { status: 'queued' };
    const p = env.ctx.Account.setFavoritesSync(false);
    await env.flush(400);
    const out = await p;
    assert.equal(out.unknown, true, 'not confirmed');
    // Applied after the page stopped asking; the next read says so.
    env.routes.account = { status: 200, body: accountBody({ sync: false }) };
    await env.ctx.Account.refresh();
    assert.deepEqual(browserList(env).sort(), [A, B, H].sort());
    assert.deepEqual(favs(env), [A, B, H].sort());
  });

  await check('F1 (R4): a page that read the account earlier, a star from another device, and a lost reply: it is kept', async () => {
    const env = makeCtx();
    env.store[FAV] = JSON.stringify([H]);
    await signIn(env, { sync: true, favorites: [A] });
    // Another device stars X after this page read the account.
    env.routes.account = { status: 200, body: accountBody({ sync: true, favorites: [A, X] }) };
    env.routes.write = { status: 'lost' };
    const out = await settle(env, () => env.ctx.Account.setFavoritesSync(false));
    assert.equal(out.unknown, true);
    assert.deepEqual(browserList(env).sort(), [A, H, X].sort());
  });

  await check('F1: a refusal of Turn off after another tab turned it off takes nothing back', async () => {
    const env = makeCtx();
    env.store[FAV] = JSON.stringify([H]);
    await signIn(env, { sync: true, favorites: [A, B] });
    env.routes.account = { status: 200, body: accountBody({ sync: false }) };
    env.routes.write = { status: 429 };
    const out = await settle(env, () => env.ctx.Account.setFavoritesSync(false));
    assert.equal(out.ok, false);
    assert.deepEqual(browserList(env).sort(), [A, B, H].sort());
  });

  await check('F1: signed out when Turn off is sent: none of the account\'s stars stay in this browser', async () => {
    const env = makeCtx();
    env.store[FAV] = JSON.stringify([H]);
    await signIn(env, { sync: true, favorites: [A, B] });
    env.routes.account = { status: 401, body: {} };
    env.routes.write = { status: 401 };
    const out = await settle(env, () => env.ctx.Account.setFavoritesSync(false));
    assert.equal(out.ok, false);
    assert.deepEqual(browserList(env), [H]);
    assert.equal(env.store[ACCT_FAV], undefined);
    assert.deepEqual(favs(env), [H]);
  });

  await check('F1: a refusal also takes back what the second read added', async () => {
    const env = makeCtx();
    env.store[FAV] = JSON.stringify([H]);
    await signIn(env, { sync: true, favorites: [A] });
    env.routes.account = { status: 200, body: accountBody({ sync: true, favorites: [A, X] }) };
    env.routes.write = { status: 429 };
    await settle(env, () => env.ctx.Account.setFavoritesSync(false));
    assert.deepEqual(browserList(env), [H]);
    assert.deepEqual(favs(env).sort(), [A, X].sort(), 'the account still has them');
  });

  await check('a star refused with a 401 never changes this browser\'s own list', async () => {
    const env = makeCtx();
    env.store[FAV] = JSON.stringify([H, X]);
    await signIn(env, { sync: true, favorites: [] });
    env.routes.write = { status: 401 };
    env.routes.account = { status: 401, body: {} };
    await settle(env, () => env.ctx.toggleFavorite(X));
    assert.deepEqual(browserList(env).sort(), [H, X].sort());
    assert.equal(env.store[ACCT_FAV], undefined, 'no copy of the account is left behind');
    assert.deepEqual(favs(env), [H, X].sort());
  });

  await check('F1: this browser keeps them from the moment Turn off is confirmed (a tab closed while it saves)', async () => {
    const env = makeCtx();
    env.store[FAV] = JSON.stringify([H]);
    await signIn(env, { sync: true, favorites: [A, B] });
    env.ctx.Account.setFavoritesSync(false); // not awaited: the tab goes away
    assert.deepEqual(browserList(env).sort(), [A, B, H].sort());
  });

  await check('F1: an explicit refusal of Turn off (429) takes back only what it added', async () => {
    const env = makeCtx();
    env.store[FAV] = JSON.stringify([H, A]);
    await signIn(env, { sync: true, favorites: [A, B] });
    env.routes.write = { status: 429 };
    const out = await settle(env, () => env.ctx.Account.setFavoritesSync(false));
    assert.equal(out.ok, false);
    assert.equal(out.unknown, false);
    assert.deepEqual(browserList(env), [H, A], 'A was this browser\'s own star before');
    assert.equal(env.ctx.Favorites.syncOn(), true);
  });

  // ── Review F2: a star never looks saved when it is not ───────────────

  await check('F2 (R1): cold start with the account API down: a star is refused with a notice, nothing looks saved', async () => {
    const env = await coldStart({ sync: true, favorites: [A] });
    assert.equal(env.ctx.Favorites.syncOn(), true, 'the cached record still says the switch is on');
    assert.equal(env.ctx.toggleFavorite(X), false, 'the star is not drawn on');
    await env.flush();
    assert.equal(env.ctx.isFavorite(X), false);
    assert.match(notice(env), /Not saved to your account/);
    assert.match(notice(env), /cannot be reached/);
    assert.deepEqual(JSON.parse(env.store[ACCT_FAV]).keys, [A], 'the account copy is unchanged');
    assert.deepEqual(browserList(env), [H], 'and the browser list too');
    assert.equal(favWrites(env).length, 0);
    // Clearing a star is refused the same way.
    assert.equal(env.ctx.toggleFavorite(A), true, 'A stays starred');
    await env.flush();
    assert.equal(env.ctx.isFavorite(A), true);
  });

  await check('F2: once the account can be reached again, the next star is read through and sent', async () => {
    const env = await coldStart({ sync: true, favorites: [A] });
    env.routes.config = { enabled: true };
    env.routes.account = { status: 200, body: accountBody({ sync: true, favorites: [A] }) };
    env.ctx.toggleFavorite(X);
    // The read and the POST, before the status poller runs (this stub's
    // account does not apply writes, so its read after would drop X).
    for (let i = 0; i < 8; i++) await new Promise(r => setImmediate(r));
    assert.equal(env.ctx.isFavorite(X), true);
    assert.equal(env.ctx.Account.enabled(), true, 'the config is read again too');
    assert.deepEqual(favWrites(env).map(r => r.body), [{ op: 'add', pubkey: X }]);
    assert.equal(notice(env), '');
  });

  await check('F2: cold start, and the session ended meanwhile: the star goes to this browser\'s own list', async () => {
    const env = await coldStart({ sync: true, favorites: [A] });
    env.routes.config = { enabled: true };
    env.routes.account = { status: 401, body: { error: 'not signed in' } };
    env.ctx.toggleFavorite(X);
    await env.flush();
    assert.deepEqual(browserList(env), [H, X]);
    assert.equal(env.ctx.isFavorite(X), true);
    assert.equal(favWrites(env).length, 0);
  });

  await check('F2: a refused star is taken back at once, also when the account cannot be read again', async () => {
    const env = makeCtx();
    await signIn(env, { sync: true, favorites: [A] });
    env.routes.write = { status: 429 };
    env.routes.account = { status: 'network' };
    env.ctx.toggleFavorite(X);
    await env.flush();
    assert.equal(env.ctx.isFavorite(X), false);
    assert.match(notice(env), /Not saved to your account/);
    env.routes.write = { status: 'network' };
    env.ctx.toggleFavorite(A);
    await env.flush();
    assert.equal(env.ctx.isFavorite(A), true, 'a clear that did not go out is taken back');
  });

  await check('F2: a single star the poller gives up on says it is not confirmed', async () => {
    const env = makeCtx();
    await signIn(env, { sync: true, favorites: [A] });
    env.routes.applied = { status: 'queued' };
    env.ctx.toggleFavorite(X);
    await env.flush(400);
    assert.match(notice(env), /Not confirmed/);
  });

  await check('F2: a single star whose request is gone (404) says it is not confirmed', async () => {
    const env = makeCtx();
    await signIn(env, { sync: true, favorites: [A] });
    env.routes.applied = 404;
    env.ctx.toggleFavorite(X);
    await env.flush();
    assert.match(notice(env), /Not confirmed/);
  });

  // ── Review F4 (JM8): clearing a star with the switch on ──────────────

  await check('F4: clearing a star with the switch on leaves this browser\'s own star alone', async () => {
    const env = makeCtx();
    env.store[FAV] = JSON.stringify([H, A]);
    await signIn(env, { sync: true, favorites: [A, B] });
    assert.equal(env.ctx.toggleFavorite(A), false);
    assert.deepEqual(browserList(env), [H, A]);
    assert.deepEqual(JSON.parse(env.store[ACCT_FAV]).keys, [B]);
  });

  // ── #1670: My Mesh shares the read-through ───────────────────────────

  const myNodesWrites = env => env.requests.filter(r => r.method === 'POST' && r.url === '/api/account/my-nodes');
  const myKeys = env => JSON.parse(JSON.stringify(env.ctx.MyNodes.keys()));
  const coldMyMesh = () => coldStart({ myNodes: [M] });

  await check('#1670: cold start with the account API down: a My Mesh add or remove says Not saved and changes nothing', async () => {
    const env = await coldMyMesh();
    assert.equal(env.ctx.MyNodes.signedIn(), true, 'the cached record still says signed in');
    let changes = 0;
    env.ctx.MyNodes.onChange(() => changes++);
    assert.notEqual(env.ctx.MyNodes.add(X, 'New'), true, 'the add is not done yet');
    assert.equal(env.ctx.MyNodes.has(X), false, 'nothing looks saved, not even before the read');
    await env.flush();
    assert.equal(env.ctx.MyNodes.has(X), false);
    assert.match(notice(env), /^Not saved to your account\. It cannot be reached right now, try again in a moment\.$/);
    env.ctx.MyNodes.remove(M);
    assert.equal(env.ctx.MyNodes.has(M), true, 'the remove is not done before the read');
    await env.flush();
    assert.deepEqual(myKeys(env), [M], 'the list shows the old state');
    assert.equal(changes, 0, 'no re-render with a change that was not made');
    assert.equal(myNodesWrites(env).length, 0, 'nothing is sent');
  });

  await check('#1670: once the account can be reached again, the next My Mesh change is read through and sent', async () => {
    const env = await coldMyMesh();
    env.routes.config = { enabled: true };
    env.routes.account = { status: 200, body: accountBody({ myNodes: [M] }) };
    env.ctx.MyNodes.add(X, 'New');
    for (let i = 0; i < 8; i++) await new Promise(r => setImmediate(r));
    assert.equal(env.ctx.MyNodes.has(X), true);
    assert.deepEqual(myNodesWrites(env).map(r => r.body.op), ['add']);
    assert.equal(myNodesWrites(env)[0].body.nodes[0].pubkey, X);
    assert.equal(notice(env), '');
    env.ctx.MyNodes.remove(M);
    assert.equal(env.ctx.MyNodes.has(M), false, 'with the account read, a remove is made at once');
    assert.deepEqual(myNodesWrites(env).map(r => r.body), [myNodesWrites(env)[0].body, { op: 'remove', pubkey: M }]);
  });

  await check('#1670: cold start, and the session ended meanwhile: the My Mesh add goes to this browser\'s own list', async () => {
    const env = await coldMyMesh();
    env.routes.config = { enabled: true };
    env.routes.account = { status: 401, body: { error: 'not signed in' } };
    env.ctx.MyNodes.add(X, 'New');
    await env.flush();
    assert.equal(env.ctx.MyNodes.signedIn(), false);
    assert.deepEqual(JSON.parse(JSON.stringify(env.ctx.MyNodes.localList().map(n => n.pubkey))), [X]);
    assert.equal(myNodesWrites(env).length, 0);
  });

  await check('#1670: signed out, a My Mesh add or remove is the browser list at once and sends nothing', async () => {
    const env = makeCtx();
    env.store['meshcore-my-nodes'] = JSON.stringify([{ pubkey: L, name: 'L' }]);
    env.routes.account = { status: 401, body: {} };
    env.load('account.js');
    await env.ctx.Account.boot();
    assert.equal(env.ctx.MyNodes.add(X, 'New'), true);
    env.ctx.MyNodes.remove(L);
    assert.deepEqual(myKeys(env), [X]);
    await env.flush();
    assert.deepEqual(myKeys(env), [X]);
    assert.equal(myNodesWrites(env).length, 0);
    assert.equal(notice(env), '');
  });

  await check('#1670: a sign-in in another tab (no account read on this page) still reaches the writer', async () => {
    const env = makeCtx();
    env.routes.account = { status: 401, body: {} };
    env.load('account.js');
    await env.ctx.Account.boot();
    // Another tab signs in: the shared storage now holds the account copy.
    env.ctx.MyNodes.setAccount('a1b2c3d4', [{ pubkey: M, name: 'm' }], 50, ['id-a1']);
    env.routes.account = { status: 200, body: accountBody({ myNodes: [M] }) };
    env.ctx.MyNodes.add(X, 'New');
    await env.flush();
    assert.deepEqual(myNodesWrites(env).map(r => r.body.op), ['add'], 'read through and sent, not kept here only');
  });

  // ── #1685: a refused My Mesh change is taken back ───────────────────

  // ticks lets the promises of a POST and its failure settle without
  // running the status poller's timers.
  const ticks = async () => { for (let i = 0; i < 10; i++) await new Promise(r => setImmediate(r)); };
  const signedInMyMesh = async () => { const env = makeCtx(); await signIn(env, { myNodes: [M] }); return env; };
  const NOT_SAVED_RE = /^Not saved to your account\. /;

  for (const status of [500, 503, 429]) {
    await check('#1685: a ' + status + ' takes a My Mesh add and a remove back and says Not saved', async () => {
      const env = await signedInMyMesh();
      env.routes.write = { status };
      env.routes.account = { status: 'network' }; // taken back even when it cannot be read again
      assert.equal(env.ctx.MyNodes.add(X, 'New'), true);
      assert.equal(env.ctx.MyNodes.has(X), true, 'shown at once, as before');
      await env.flush();
      assert.equal(env.ctx.MyNodes.has(X), false, 'the add is taken back');
      assert.match(notice(env), NOT_SAVED_RE);
      env.ctx.MyNodes.remove(M);
      assert.equal(env.ctx.MyNodes.has(M), false);
      await env.flush();
      assert.deepEqual(myKeys(env), [M], 'the remove is taken back');
      assert.equal(env.ctx.MyNodes.list()[0].name, 'n', 'with its name');
    });
  }

  await check('#1685: a My Mesh change the ingestor refuses is taken back and says why', async () => {
    const env = await signedInMyMesh();
    env.routes.applied = { status: 'error', error: 'this node is already on another list' };
    env.ctx.MyNodes.add(X, 'New');
    await env.flush();
    assert.equal(env.ctx.MyNodes.has(X), false);
    assert.equal(notice(env), 'Not saved to your account. This node is already on another list.');
  });

  await check('#1685: a My Mesh change whose reply is lost says it is not confirmed and keeps it', async () => {
    const env = await signedInMyMesh();
    env.routes.write = { status: 'lost' };
    env.ctx.MyNodes.add(X, 'New');
    await env.flush();
    assert.equal(notice(env), 'Not confirmed by your account yet. Reload the page in a moment to check.');
    assert.equal(env.ctx.MyNodes.has(X), true, 'it may be saved: not taken back');
  });

  await check('#1685: a My Mesh change the poller gives up on, or whose request is gone, says it is not confirmed', async () => {
    for (const applied of [{ status: 'queued' }, 404]) {
      const env = await signedInMyMesh();
      env.routes.applied = applied;
      env.ctx.MyNodes.add(X, 'New');
      await env.flush(400);
      assert.match(notice(env), /^Not confirmed by your account yet/, JSON.stringify(applied));
    }
  });

  await check('#1685: two quick changes to different nodes: the failure of one leaves the other alone', async () => {
    const Y = '9a'.repeat(32);
    for (const second of ['add', 'remove']) {
      const env = await signedInMyMesh();
      // X's add is refused while the other change is still on its way
      // (its reply is held until release), then queued; the account the
      // server reads back has not applied it yet.
      const realFetch = env.ctx.fetch;
      let release;
      const held = new Promise(r => { release = r; });
      env.ctx.fetch = (url, init) => {
        const b = init && init.body ? JSON.parse(init.body) : null;
        if (b && url === '/api/account/my-nodes' && b.op === 'add' && b.nodes[0].pubkey === X) {
          env.requests.push({ method: 'POST', url, body: b });
          return Promise.resolve({ status: 500, ok: false, json: () => Promise.resolve({ error: 'internal error' }) });
        }
        if (b && url === '/api/account/my-nodes') return held.then(() => realFetch(url, init));
        return realFetch(url, init);
      };
      env.routes.applied = { status: 'queued' };
      env.ctx.MyNodes.add(X, 'New');
      if (second === 'add') env.ctx.MyNodes.add(Y, 'Other'); else env.ctx.MyNodes.remove(M);
      await ticks();
      assert.equal(env.ctx.MyNodes.has(X), false, second + ': X is taken back');
      if (second === 'add') assert.equal(env.ctx.MyNodes.has(Y), true, 'Y stays while its reply is on its way');
      else assert.equal(env.ctx.MyNodes.has(M), false, 'M stays removed while its reply is on its way');
      release();
      await ticks();
      if (second === 'add') assert.equal(env.ctx.MyNodes.has(Y), true, 'Y stays');
      else assert.equal(env.ctx.MyNodes.has(M), false, 'M stays removed');
      assert.match(notice(env), NOT_SAVED_RE);
      // The other one is applied: the read after it shows it.
      env.routes.applied = { status: 'done' };
      env.routes.account = { status: 200, body: accountBody({ myNodes: second === 'add' ? [M, Y] : [] }) };
      await env.flush();
      assert.deepEqual(myKeys(env), second === 'add' ? [M, Y] : [], second + ': after the read');
    }
  });

  await check('#1685: a late refusal leaves a newer change to the same node alone', async () => {
    const env = await signedInMyMesh();
    const realFetch = env.ctx.fetch;
    let refuse, held = new Promise(r => { refuse = r; }), first = true;
    env.ctx.fetch = (url, init) => {
      if (url === '/api/account/my-nodes' && first) {
        first = false;
        return held.then(() => ({ status: 500, ok: false, json: () => Promise.resolve({ error: 'internal error' }) }));
      }
      return realFetch(url, init);
    };
    env.routes.applied = { status: 'queued' }; // the newer changes are not read back yet
    env.ctx.MyNodes.add(X, 'New');
    env.ctx.MyNodes.remove(X);
    env.ctx.MyNodes.add(X, 'New');
    await ticks();
    refuse();
    await ticks();
    assert.match(notice(env), NOT_SAVED_RE, 'the refusal is said');
    assert.equal(env.ctx.MyNodes.has(X), true, 'the newer add stays');
  });

  await check('#1685: after a lost reply or a refusal the next account read is adopted', async () => {
    const Y = '9a'.repeat(32);
    for (const status of ['lost', 500]) {
      const env = await signedInMyMesh();
      env.routes.write = { status };
      env.ctx.MyNodes.add(X, 'New');
      await ticks();
      env.routes.account = { status: 200, body: accountBody({ myNodes: [Y] }) };
      await env.ctx.Account.refresh();
      assert.deepEqual(myKeys(env), [Y], String(status));
    }
  });

  // Review of PR 1684: three small additions.

  await check('#1685: a double tap on a card\'s remove while the account read is pending sends one remove', async () => {
    const env = await coldMyMesh();
    env.routes.config = { enabled: true };
    env.routes.account = { status: 200, body: accountBody({ myNodes: [M] }) };
    env.ctx.MyNodes.remove(M);
    env.ctx.MyNodes.remove(M);
    await ticks();
    assert.deepEqual(myNodesWrites(env).map(r => r.body), [{ op: 'remove', pubkey: M }]);
    assert.equal(env.ctx.MyNodes.has(M), false);
  });

  await check('#1685: an add that waits for the account read and finds the list full says List full', async () => {
    const env = await coldMyMesh();
    env.routes.config = { enabled: true };
    const b = accountBody({ myNodes: [M] });
    b.limits.maxMyNodes = 1;
    env.routes.account = { status: 200, body: b };
    assert.equal(env.ctx.MyNodes.add(X, 'New'), null, 'waits for the read');
    await env.flush();
    assert.equal(env.ctx.MyNodes.has(X), false);
    assert.equal(notice(env), 'List full. Your account keeps at most 1 node in My Mesh. Remove one to add another.');
    assert.equal(myNodesWrites(env).length, 0);
  });

  await check('#1685: the notice\'s status region is there, empty, from load, and a second notice with the same text is shown again', async () => {
    const env = makeCtx();
    env.load('account.js');
    const region = findEl(env.body, c => c.attrs.role === 'status');
    assert.ok(region, 'a role=status region at load');
    assert.equal(region.textContent, '');
    assert.equal(region.children.length, 0, 'empty');
    await signIn(env, { myNodes: [M] });
    env.routes.write = { status: 500 };
    env.ctx.MyNodes.add(X, 'New');
    await ticks();
    const n = noticeEl(env);
    assert.ok(n && n.parentNode === region, 'the notice is inside the region');
    assert.equal(n.hidden, false);
    const text = n.textContent;
    assert.match(text, NOT_SAVED_RE);
    assert.equal(findEl(env.body, c => c.attrs.role === 'status' && c !== region), null, 'one region only');
    // The same text again while it is shown: it goes and comes back, so a
    // screen reader says it again.
    env.ctx.MyNodes.add(X, 'New');
    await ticks();
    assert.equal(n.hidden, true, 'hidden for a moment');
    env.timers.splice(0).forEach(fn => fn());
    assert.equal(n.hidden, false, 'and shown again');
    assert.equal(n.textContent, text);
  });

  // ── Review F6: the texts ─────────────────────────────────────────────

  await check('F6: turning it on says this browser\'s stars are hidden while it is on, and only the key is sent', async () => {
    const env = makeCtx();
    env.load('account.js');
    const T = env.ctx.Account.FAV_TEXT;
    const q = T.confirmOn(2);
    assert.match(q, /only the node's public key/);
    assert.match(q, /hidden while this is on/);
    assert.match(q, /come back if you turn it off/);
    assert.doesNotMatch(q, /the time/);
    assert.doesNotMatch(T.hint, /when you starred it/);
    assert.match(T.hint, /when it received it/);
    assert.match(T.local(3, true), /3 stars in this browser only/);
    assert.match(T.local(1, true), /1 star in this browser only/);
  });

  // #1971: the favourites menu finds a row by its key (the first one), so a
  // key must never reach it twice. The stored list and getFavorites() both
  // keep each key once, in the order stored.
  await check('a key stored twice reaches the favourites menu once', async () => {
    const env = makeCtx();
    env.store[FAV] = JSON.stringify([H, X, H]);
    assert.deepEqual([...env.ctx.getFavorites()], [H, X]);
    const env2 = makeCtx();
    env2.store[FAV] = JSON.stringify([X, H, X, H, X]);
    assert.deepEqual([...env2.ctx.getFavorites()], [X, H]);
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
