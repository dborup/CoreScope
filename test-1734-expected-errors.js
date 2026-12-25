// #1734: two answers an ordinary page expects showed as console errors.
//
// 1. Antenna heights: with the terrain profile off, GET /api/nodes/{pk}/antenna
//    is 503. GET /api/antenna-claims/config, which the node page reads
//    first anyway, now says so (antennaHeights), and the page does not ask.
// 2. Signed out: GET /api/account is 401. GET /api/account/config now says
//    whether the request carried a session cookie (sessionCookie, presence
//    only); false skips the read. The page's own read sends
//    X-Account-Optional: 1, so a stale cookie gets 200 {"signedIn":false}.
//
// The REAL public/my-nodes.js, favorites.js, account.js, admin-key.js and
// antenna-claims.js in vm contexts against a stubbed fetch.
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

const read = f => fs.readFileSync(path.join(__dirname, 'public', f), 'utf8');
const PK = 'ab'.repeat(32);

let passed = 0, failed = 0;
const queue = [];
function test(label, fn) { queue.push([label, fn]); }

function baseCtx(fetchImpl) {
  const store = {};
  const ctx = {
    console, Date, Math, Array, Object, String, Number, Boolean, RegExp, Error, TypeError, JSON,
    Map, Set, Promise, URLSearchParams, Infinity, NaN, parseInt, parseFloat, isNaN, isFinite,
    encodeURIComponent, decodeURIComponent,
    setTimeout: () => 0, clearTimeout: () => {}, setInterval: () => 0, clearInterval: () => {},
    requestAnimationFrame: () => 0,
    addEventListener: () => {}, removeEventListener: () => {}, dispatchEvent: () => {},
    CustomEvent: class CustomEvent {},
    location: { hash: '' },
    localStorage: {
      getItem: k => (k in store ? store[k] : null),
      setItem: (k, v) => { store[k] = String(v); },
      removeItem: k => { delete store[k]; },
    },
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    document: {
      readyState: 'complete',
      createElement: () => ({ style: {}, setAttribute() {}, appendChild() {}, addEventListener() {}, classList: { add() {}, remove() {}, toggle() {} } }),
      head: { appendChild() {} },
      body: { appendChild() {}, classList: { add() {}, remove() {}, toggle() {}, contains: () => false } },
      getElementById: () => null, addEventListener() {}, querySelectorAll: () => [], querySelector: () => null,
    },
    fetch: fetchImpl,
  };
  ctx.window = ctx;
  ctx.self = ctx;
  vm.createContext(ctx);
  return ctx;
}

function reply(status, body) {
  return Promise.resolve({ status, ok: status >= 200 && status < 300, json: () => Promise.resolve(body), text: () => Promise.resolve(JSON.stringify(body)) });
}

// ── Accounts ─────────────────────────────────────────────────────────────

const ACCOUNT = {
  identityPrefix: 'a1b2c3d4',
  identities: [{ id: 'id-a1', prefix: 'a1b2c3d4', addedAt: 1, current: true }],
  myNodes: [{ pubkey: PK, name: 'n' }],
  limits: { maxMyNodes: 50 },
};

// page boots the real account.js. routes.config is GET /api/account/config;
// routes.account(headers) answers GET /api/account. calls records every
// request (url and headers).
function page(routes) {
  const calls = [];
  const ctx = baseCtx((url, init) => {
    const headers = (init && init.headers) || {};
    const call = { url, method: (init && init.method) || 'GET', headers, status: 0 };
    calls.push(call);
    let r;
    if (url === '/api/account/config') r = reply(200, routes.config);
    else if (url === '/api/account') r = routes.account(headers);
    else r = reply(404, {});
    return r.then((res) => { call.status = res.status; return res; });
  });
  for (const f of ['my-nodes.js', 'favorites.js', 'account.js']) vm.runInContext(read(f), ctx, { filename: f });
  return { ctx, calls, accountReads: () => calls.filter(c => c.url === '/api/account'), failures: () => calls.filter(c => c.status >= 400) };
}

// server is today's GET /api/account: 200 with the account when signed in;
// signed out 401, or 200 {"signedIn":false} when the page opts in.
function server(state) {
  return (headers) => {
    if (state.signedIn) return reply(200, ACCOUNT);
    if (state.optional !== false && headers['X-Account-Optional'] === '1') return reply(200, { signedIn: false });
    return reply(401, { error: 'not signed in' });
  };
}

test('signed out: boot asks the config only, never GET /api/account', async () => {
  const p = page({ config: { enabled: true, sessionCookie: false }, account: server({ signedIn: false }) });
  // The browser expired the cookie but still keeps the account's list: the
  // skipped read must still sign this page out.
  p.ctx.MyNodes.setAccount('a1b2c3d4', [{ pubkey: PK, name: 'n' }], 50, ['id-a1'], false);
  assert.equal(p.ctx.MyNodes.signedIn(), true, 'seeded as signed in');
  // #342: the browser's own stars stay, the account's copy goes.
  const ls = p.ctx.localStorage;
  ls.setItem('meshcore-favorites', JSON.stringify([PK]));
  ls.setItem('meshcore-account-favorites', JSON.stringify({ account: 'a1b2c3d4', favorites: [PK] }));
  await p.ctx.Account.boot();
  assert.deepEqual(p.calls.map(c => c.url), ['/api/account/config']);
  assert.equal(p.ctx.Account.signedIn(), false);
  assert.equal(p.ctx.MyNodes.signedIn(), false);
  assert.equal(ls.getItem('meshcore-favorites'), JSON.stringify([PK]), 'own stars stay');
  assert.equal(ls.getItem('meshcore-account-favorites'), null, "the account's stars are gone");
});

test('signed in: one GET /api/account with X-Account-Optional: 1, the account is read', async () => {
  const p = page({ config: { enabled: true, sessionCookie: true }, account: server({ signedIn: true }) });
  await p.ctx.Account.boot();
  const reads = p.accountReads();
  assert.equal(reads.length, 1);
  assert.equal(reads[0].headers['X-Account-Optional'], '1');
  assert.equal(p.ctx.Account.signedIn(), true);
  assert.equal(p.ctx.MyNodes.signedIn(), true);
});

test('expired or revoked session: the cookie is there, the answer is 200 "not signed in": signed out', async () => {
  const p = page({ config: { enabled: true, sessionCookie: true }, account: server({ signedIn: false }) });
  await p.ctx.Account.boot();
  assert.equal(p.accountReads().length, 1);
  assert.deepEqual(p.failures(), [], 'no answer that is an error');
  assert.equal(p.ctx.Account.signedIn(), false);
  assert.equal(p.ctx.MyNodes.signedIn(), false);
});

test('signed out in another tab: the next read is "not signed in" and signs this page out', async () => {
  const st = { signedIn: true };
  const p = page({ config: { enabled: true, sessionCookie: true }, account: server(st) });
  await p.ctx.Account.boot();
  assert.equal(p.ctx.MyNodes.signedIn(), true);
  st.signedIn = false;
  const r = await p.ctx.Account.refresh();
  assert.equal(r, null);
  assert.deepEqual(p.failures(), [], 'no answer that is an error');
  assert.equal(p.ctx.Account.signedIn(), false);
  assert.equal(p.ctx.MyNodes.signedIn(), false);
});

test('signed in in another tab after a signed-out boot: a later read finds the account', async () => {
  const st = { signedIn: false };
  const p = page({ config: { enabled: true, sessionCookie: false }, account: server(st) });
  await p.ctx.Account.boot();
  st.signedIn = true;
  await p.ctx.Account.refresh();
  assert.equal(p.ctx.Account.signedIn(), true);
});

test('older server (no sessionCookie, no optional answer): reads the account, a 401 signs out as before', async () => {
  const p = page({ config: { enabled: true }, account: server({ signedIn: false, optional: false }) });
  await p.ctx.Account.boot();
  assert.equal(p.accountReads().length, 1);
  assert.equal(p.ctx.Account.signedIn(), false);
  assert.equal(p.ctx.MyNodes.signedIn(), false);
  const q = page({ config: { enabled: true }, account: server({ signedIn: true, optional: false }) });
  await q.ctx.Account.boot();
  assert.equal(q.ctx.Account.signedIn(), true);
});

test('accounts off: no account read at all (as before)', async () => {
  const p = page({ config: { enabled: false, sessionCookie: false }, account: server({ signedIn: false }) });
  await p.ctx.Account.boot();
  assert.deepEqual(p.calls.map(c => c.url), ['/api/account/config']);
});

// ── Antenna heights ──────────────────────────────────────────────────────

// antennaPage loads the real antenna-claims.js; claimsConfig is GET
// /api/antenna-claims/config's answer (a number: that error status).
function antennaPage(claimsConfig) {
  const asked = [];
  const ctx = baseCtx((url) => {
    asked.push(url);
    if (url === '/api/antenna-claims/config') {
      return typeof claimsConfig === 'number' ? reply(claimsConfig, { error: 'x' }) : reply(200, claimsConfig);
    }
    return reply(200, { antennaM: 10, antennaSource: 'role-default' });
  });
  for (const f of ['antenna-height.js', 'admin-key.js', 'hardware.js', 'station-photos.js', 'antenna-claims.js']) {
    vm.runInContext(read(f), ctx, { filename: f });
  }
  return { AC: ctx.AntennaClaims, asked: () => asked.filter(u => /\/antenna$/.test(u)), all: asked };
}
const NODE = { public_key: PK, role: 'repeater', lat: 55.6, lon: 12.5 };

test('antennaServed: off only when the claims config says antennaHeights false', () => {
  const { AC } = antennaPage({ enabled: true });
  assert.equal(AC.antennaServed(null), true, 'config not read');
  assert.equal(AC.antennaServed({ enabled: true }), true, 'an older server does not say');
  assert.equal(AC.antennaServed({ enabled: true, antennaHeights: true }), true);
  assert.equal(AC.antennaServed({ enabled: true, antennaHeights: false }), false);
});

test('terrain profile off: the node page asks no /antenna; the view is what the 503 left', async () => {
  const p = antennaPage({ enabled: true, antennaHeights: false });
  const view = {};
  assert.equal(await p.AC.loadAntenna(NODE, view), null);
  assert.equal(await p.AC.loadAntenna(NODE, view), null);
  assert.deepEqual(p.asked(), []);
  assert.equal(view.antennaStatus, 503);
  assert.deepEqual(p.all, ['/api/antenna-claims/config'], 'the one config read the page makes anyway');
});

test('terrain profile on: one /antenna per view, as before', async () => {
  const p = antennaPage({ enabled: true, antennaHeights: true });
  const view = {};
  const r = await p.AC.loadAntenna(NODE, view);
  await p.AC.loadAntenna(NODE, view);
  assert.equal(r.antennaM, 10);
  assert.deepEqual(p.asked(), ['/api/nodes/' + PK + '/antenna']);
  assert.equal(view.antennaStatus, 0);
});

test('older server (no antennaHeights) or an unreadable config: asks, as before', async () => {
  for (const [label, cfg] of [['older server', { enabled: true }], ['config 500', 500]]) {
    const p = antennaPage(cfg);
    await p.AC.loadAntenna(NODE, {});
    assert.equal(p.asked().length, 1, label);
  }
});

(async () => {
  for (const [label, fn] of queue) {
    try { await fn(); passed++; console.log('  ✅ ' + label); }
    catch (e) { failed++; console.log('  ❌ ' + label + ': ' + (e && e.stack || e)); }
  }
  console.log('\ntest-1734-expected-errors: ' + passed + ' passed, ' + failed + ' failed');
  if (failed) process.exit(1);
})();
