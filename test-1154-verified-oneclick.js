/**
 * #1154 M2 — unit tests for the verified one-click flow,
 * AccountOneClick.runVerifiedLink (plan on #1154 §3.1–§3.3, approved
 * 2026-12-07): admin login → `get name` → the name check → a link code from
 * MeshView (and the wait until the ingestor has stored it) → `set name
 * <code name>` → `advert` → wait for MeshView to prove the link → restore
 * the exact name (`set name <name>`, confirmed by `get name`) → `advert` →
 * logout. Also the restore record, Restore now, and the self-reported
 * fallback.
 *
 * The real account-links.js, node-login.js, node-cli.js and
 * account-oneclick.js are loaded into a vm context. The flow is driven with
 * a fake session (login/logout), a fake CLI channel (a node that keeps a
 * name, with hooks for every way a line can go wrong), a fake MeshView API,
 * a fake storage and a virtual clock. One run goes through the REAL
 * NodeCli channel over a frame-level fake companion, for review N1 on PR
 * #1210 (a late "OK" must not be taken as a restore).
 *
 * The one promise: the node always gets its own name back, or the owner is
 * told exactly which commands put it back (and a record survives the page).
 *
 * Usage: node test-1154-verified-oneclick.js
 */
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

let passed = 0, failed = 0;
const queue = [];
function test(name, fn) { queue.push({ name, fn }); }

function load() {
  const ctx = { crypto: require('crypto').webcrypto, console, Date, JSON, Math, Promise, Uint8Array, DataView, TextEncoder, TextDecoder, Error, TypeError, Object, Array, String, Number, RegExp, isFinite,
    setTimeout, clearTimeout, navigator: {}, isSecureContext: true };
  ctx.window = ctx;
  vm.createContext(ctx);
  for (const f of ['account-links.js', 'node-login.js', 'node-cli.js', 'account-oneclick.js']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, 'public', f), 'utf8'), ctx, { filename: f });
  }
  return ctx;
}
const ctx = load();
const O = ctx.AccountOneClick;
const AL = ctx.AccountLinks;
const K = ctx.NodeCli;

const NODE = '1a2b3c4d5e6f' + '77'.repeat(26);
const NODE_PRE = [0x1a, 0x2b, 0x3c, 0x4d, 0x5e, 0x6f];
const PW = 'Sekret-Hill-91';
const CODE = '7KQ2MX';
const RID = 'abcdef0123456789';
const T0 = Date.UTC(2026, 11, 25, 12, 0, 0);
const T0S = Math.floor(T0 / 1000);
const KEY = 'meshcore-oneclick-restore';

// A virtual clock: run() lets microtasks settle, then jumps to the next timer.
function makeClock(start) {
  let now = start, seq = 0;
  const timers = [];
  return {
    timers,
    now: () => now,
    setTimeout(fn, ms) { const t = { at: now + Math.max(0, ms || 0), fn, id: ++seq }; timers.push(t); return t.id; },
    clearTimeout(id) { const i = timers.findIndex((t) => t.id === id); if (i >= 0) timers.splice(i, 1); },
    async run(promise, untilFn) {
      let done = false, val, err;
      promise.then((v) => { done = true; val = v; }, (e) => { done = true; err = e; });
      for (let guard = 0; guard < 200000; guard++) {
        for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
        if (done) break;
        if (untilFn && untilFn()) return undefined; // the page closes here
        if (!timers.length) throw new Error('nothing left to run, the promise never settled');
        timers.sort((a, b) => a.at - b.at || a.id - b.id);
        const t = timers.shift();
        now = Math.max(now, t.at);
        t.fn();
      }
      if (err) throw err;
      return val;
    },
  };
}

function fakeStorage(o) {
  const opt = o || {};
  const m = new Map();
  const st = {
    map: m,
    getItem(k) { if (opt.throws) throw new Error('denied'); return m.has(k) ? m.get(k) : null; },
    setItem(k, v) { if (opt.throws) throw new Error('denied'); m.set(k, String(v)); },
    removeItem(k) { if (opt.throws) throw new Error('denied'); m.delete(k); },
  };
  return st;
}
function plain(v) { return JSON.parse(JSON.stringify(v)); }
function records(storage) { const v = storage.map.get(KEY); return v ? JSON.parse(v) : []; }

// fakeSession: NodeLogin's session as the flow uses it.
function fakeSession(clock, o, link) {
  const opt = o || {};
  const s = {
    logins: [], logouts: 0, clockSets: 0,
    async setClock() { s.clockSets++; return { set: false }; },
    async login(pw) {
      s.logins.push(pw);
      await new Promise((r) => clock.setTimeout(r, 800));
      if (opt.loginThrows) throw new Error('The device has been lost');
      return opt.login || { ok: true, isAdmin: true, perms: 3, fwLevel: 2 };
    },
    async logout() {
      if (link && link.down) { link.after.push('logout'); throw new Error('NetworkError: The device has been lost.'); }
      s.logouts++;
      if (opt.logoutThrows) throw new Error('gone');
      return true;
    },
  };
  return s;
}

// fakeNode: the node behind a NodeCli channel. It keeps its name (as the
// firmware's node_name), refuses [ ] \ : , ? * in `set name` (CommonCLI.cpp
// :22-28) and records every line. o.on(line, n, node) may return a result
// to give instead, or { throw: Error } (the link dropped mid-line).
function fakeNode(clock, o, link) {
  const opt = o || {};
  const node = { name: opt.name == null ? 'Hilltop' : opt.name, lines: [], adverts: [], disposed: 0 };
  const wait = (ms) => new Promise((r) => clock.setTimeout(r, ms));
  async function line(text, def) {
    // #1864: on a dropped link the browser rejects the write; nothing goes
    // on air. link.after keeps every line the flow still tried.
    if (link && link.down) { link.after.push(text); throw new Error('NetworkError: The device has been lost.'); }
    node.lines.push({ text, at: clock.now() });
    const h = opt.on ? opt.on(text, node.lines.length, node) : null;
    await wait(1500);
    if (h && h.throw) throw h.throw;
    if (h) return h;
    return { ts: Math.floor(clock.now() / 1000), ...def() };
  }
  node.cli = {
    getName: () => line('get name', () => ({ ok: true, name: node.name, attempt: 1 })),
    setName: (x) => line('set name ' + x, () => {
      if (/[[\]\\:,?*]/.test(x)) return { ok: false, reason: 'bad-chars', reply: 'Error, bad chars', attempt: 1 };
      node.name = x;
      return { ok: true, reply: 'OK', attempt: 1 };
    }),
    advert: () => line('advert', () => { node.adverts.push({ at: clock.now(), name: node.name }); return { ok: true, reply: 'OK - Advert sent', attempt: 1 }; }),
    drained: () => (opt.drained || []).slice(),
    dispose: () => { node.disposed++; },
  };
  return node;
}

// fakeApi: MeshView. The code is stored after registerAfterMs; an advert
// whose name carries the code as a whole token is heard after hearMs
// (never with heard: false) and proves the link.
function fakeApi(clock, node, o) {
  const opt = o || {};
  const api = {
    calls: [], issuedAt: null,
    async issueCode(pk) {
      api.calls.push({ fn: 'issueCode', args: [pk] });
      if (opt.issue) return opt.issue(pk);
      api.issuedAt = clock.now();
      api.pk = pk;
      return { requestId: RID, code: CODE, expiresAt: T0 + 86400000,
        nodes: [{ pubkey: pk, name: 'Hilltop', nameBudgetBytes: 23, suggestedName: opt.suggested == null ? 'Hilltop ' + CODE : opt.suggested }] };
    },
    async linkStatus(id) {
      api.calls.push({ fn: 'linkStatus', args: [id], at: clock.now() });
      if (opt.status) return opt.status(id, api);
      if (clock.now() - api.issuedAt < (opt.registerAfterMs || 0)) return { status: 'queued', nodes: [] };
      const heard = opt.heard !== false && node.adverts.some((a) => a.name.split(/\s+/).indexOf(CODE) >= 0 && clock.now() - a.at >= (opt.hearMs || 3000));
      return { status: 'pending', nodes: [{ pubkey: api.pk, status: heard ? 'linked' : (node.adverts.length && opt.nodeStatus) || 'pending' }] };
    },
    async linkAdminLogin(pk, perms, fwLevel) {
      api.calls.push({ fn: 'linkAdminLogin', args: [pk, perms, fwLevel] });
      return { requestId: 'fedcba9876543210' };
    },
    async waitApplied(id) { api.calls.push({ fn: 'waitApplied', args: [id] }); return { status: 'done' }; },
  };
  return api;
}

function setup(o) {
  const opt = o || {};
  const clock = makeClock(T0);
  // The transport as companion-link.js gives it: connected() turns false
  // once the USB read fails or the Bluetooth GATT server disconnects.
  const link = { down: false, after: [], connected: () => !link.down };
  const node = fakeNode(clock, opt.node, link);
  const session = fakeSession(clock, opt.session, link);
  const api = fakeApi(clock, node, opt.api);
  const storage = 'storage' in opt ? opt.storage : fakeStorage();
  const steps = [], warns = [], ticks = [], drops = [];
  const deps = {
    session, cli: node.cli, api, clock, storage, link,
    node: { pubkey: NODE, name: 'Hilltop', role: opt.role || 'repeater' },
    password: opt.password == null ? PW : opt.password,
    waitSeconds: opt.waitSeconds,
    onStep: (id, st) => steps.push(id + ':' + st),
    onWarn: (k) => warns.push(k),
    onCountdown: (s) => ticks.push(s),
    onDrop: (info) => drops.push({ at: clock.now(), info: plain(info) }),
  };
  return { clock, node, session, api, storage, steps, warns, ticks, drops, link, deps };
}
function lines(s) { return s.node.lines.map((l) => l.text); }
function apiFns(s) { return s.api.calls.map((c) => c.fn); }
const HAPPY = ['get name', 'set name Hilltop ' + CODE, 'advert', 'set name Hilltop', 'get name', 'advert'];

console.log('\n=== #1154 M2 verified one-click flow (account-oneclick.js runVerifiedLink) ===\n');

// ── 1. Success ──────────────────────────────────────────────────────────

test('success: the code name, one advert, MeshView proves it, the exact name is restored and confirmed, logout', async () => {
  const s = setup();
  const r = await s.clock.run(O.runVerifiedLink(s.deps));
  assert.strictEqual(r.outcome, 'verified');
  assert.strictEqual(r.restored, true);
  assert.strictEqual(r.originalName, 'Hilltop');
  assert.strictEqual(r.tempName, 'Hilltop ' + CODE);
  assert.deepStrictEqual(lines(s), HAPPY);
  assert.strictEqual(s.node.name, 'Hilltop', 'the node has its own name');
  assert.deepStrictEqual(s.node.adverts.map((a) => a.name), ['Hilltop ' + CODE, 'Hilltop'], 'the restore advert carries the own name');
  assert.strictEqual(s.session.logouts, 1);
  assert.deepStrictEqual(s.session.logins, [PW]);
  assert.deepStrictEqual(records(s.storage), [], 'no record is left');
  assert.ok(!s.storage.map.has(KEY), 'the key is removed');
  assert.deepStrictEqual(s.steps, ['login:active', 'login:done', 'name:active', 'name:done', 'rename:active', 'rename:done', 'advert:active', 'advert:done',
    'wait:active', 'wait:done', 'restore:active', 'restore:done', 'logout:active', 'logout:done']);
  assert.ok(apiFns(s).indexOf('linkAdminLogin') < 0, 'no self-reported link');
});

test('success: the restore starts only after MeshView reports the link (not before the wait)', async () => {
  const s = setup({ api: { hearMs: 12000 } });
  const r = await s.clock.run(O.runVerifiedLink(s.deps));
  assert.strictEqual(r.outcome, 'verified');
  const linkedAt = s.api.calls.filter((c) => c.fn === 'linkStatus').pop().at;
  const restoreAt = s.node.lines[3].at;
  assert.ok(restoreAt >= linkedAt, 'restore after the linked status');
  const advertAt = s.node.adverts[0].at;
  assert.ok(restoreAt - advertAt >= 12000, 'the code name stays until MeshView heard it');
});

test('success: polls every 5 s and counts down', async () => {
  const s = setup({ api: { hearMs: 16000 } });
  await s.clock.run(O.runVerifiedLink(s.deps));
  const polls = s.api.calls.filter((c) => c.fn === 'linkStatus').map((c) => c.at);
  const waitPolls = polls.slice(1); // the first one found the code stored
  for (let i = 1; i < waitPolls.length; i++) assert.strictEqual(waitPolls[i] - waitPolls[i - 1], 5000);
  assert.ok(s.ticks.length >= 3 && s.ticks[0] === 180, 'countdown from 180 s: ' + s.ticks.join(','));
  for (let i = 1; i < s.ticks.length; i++) assert.ok(s.ticks[i] < s.ticks[i - 1]);
});

test('code name: the server\'s suggestedName; the bare code when it has a character `set name` refuses or does not fit', async () => {
  for (const sug of ['Hill:top ' + CODE, 'x'.repeat(32) + ' ' + CODE, '']) {
    const s = setup({ api: { suggested: sug } });
    const r = await s.clock.run(O.runVerifiedLink(s.deps));
    assert.strictEqual(r.outcome, 'verified', sug);
    assert.strictEqual(lines(s)[1], 'set name ' + CODE, sug);
    assert.strictEqual(s.node.name, 'Hilltop');
  }
});

test('code wait: nothing is renamed until the ingestor has stored the code (queued → pending)', async () => {
  const s = setup({ api: { registerAfterMs: 7000 } });
  const r = await s.clock.run(O.runVerifiedLink(s.deps));
  assert.strictEqual(r.outcome, 'verified');
  assert.ok(s.node.lines[1].at - s.api.issuedAt >= 7000, 'set name after the code is stored');
});

test('code wait: a code never stored stops before any change; a refused request too', async () => {
  const s = setup({ api: { registerAfterMs: 10 * 60000 } });
  const r = await s.clock.run(O.runVerifiedLink(s.deps));
  assert.strictEqual(r.outcome, 'code-unconfirmed');
  assert.deepStrictEqual(lines(s), ['get name']);
  assert.strictEqual(s.session.logouts, 1);
  assert.ok(!s.storage.map.has(KEY));
  const e = setup({ api: { status: () => ({ status: 'error', error: 'at the cap', nodes: [] }) } });
  const re = await e.clock.run(O.runVerifiedLink(e.deps));
  assert.deepStrictEqual([re.outcome, re.message], ['code-refused', 'at the cap']);
  assert.deepStrictEqual(lines(e), ['get name']);
});

// ── 2. Stops before any change ──────────────────────────────────────────

test('blank or factory password: refused before anything is sent', async () => {
  for (const pw of ['', 'password']) {
    const s = setup({ password: pw });
    const r = await s.clock.run(O.runVerifiedLink(s.deps));
    assert.strictEqual(r.outcome, pw ? 'default-password' : 'empty-password');
    assert.deepStrictEqual([s.session.logins.length, lines(s).length, s.api.calls.length], [0, 0, 0]);
  }
});

test('login fails or is a guest: no CLI line, no code; a guest logs out', async () => {
  const no = setup({ session: { login: { ok: false, isAdmin: false, reason: 'no-answer' } } });
  assert.strictEqual((await no.clock.run(O.runVerifiedLink(no.deps))).outcome, 'no-answer');
  assert.deepStrictEqual([lines(no).length, no.api.calls.length], [0, 0]);
  const g = setup({ session: { login: { ok: true, isAdmin: false, perms: 0, fwLevel: 2 } } });
  assert.strictEqual((await g.clock.run(O.runVerifiedLink(g.deps))).outcome, 'guest');
  assert.deepStrictEqual([lines(g).length, g.api.calls.length, g.session.logouts], [0, 0, 1]);
  const t = setup({ session: { loginThrows: true } });
  assert.strictEqual((await t.clock.run(O.runVerifiedLink(t.deps))).outcome, 'error');
});

test('code refused by MeshView (404/409/429/503): nothing changed, logout, the account page\'s words', async () => {
  for (const status of [404, 409, 429, 503]) {
    const s = setup({ api: { issue: () => Promise.reject(Object.assign(new Error('nope'), { status })) } });
    const r = await s.clock.run(O.runVerifiedLink(s.deps));
    assert.strictEqual(r.outcome, 'code-refused', String(status));
    assert.strictEqual(r.message, AL.issueError({ status, message: 'nope' }));
    assert.deepStrictEqual(lines(s), ['get name']);
    assert.strictEqual(s.session.logouts, 1);
    assert.ok(!s.storage.map.has(KEY), 'no record');
    assert.strictEqual(r.restored, undefined, 'no restore was needed');
  }
});

test('`get name` silent (3 attempts in the channel): stop before any change, no code asked', async () => {
  const s = setup({ node: { on: (t) => (t === 'get name' ? { ok: false, reason: 'no-answer', attempts: 3 } : null) } });
  const r = await s.clock.run(O.runVerifiedLink(s.deps));
  assert.deepStrictEqual([r.outcome, r.reason], ['name-unread', 'no-answer']);
  assert.deepStrictEqual(lines(s), ['get name']);
  assert.deepStrictEqual(s.api.calls, []);
  assert.strictEqual(s.session.logouts, 1);
  assert.deepStrictEqual(s.steps.slice(2, 4), ['name:active', 'name:failed']);
});

test('`get name` throws (the link dropped): an error, logout tried, nothing changed', async () => {
  const s = setup({ node: { on: (t) => (t === 'get name' ? { throw: new Error('NetworkError') } : null) } });
  const r = await s.clock.run(O.runVerifiedLink(s.deps));
  assert.strictEqual(r.outcome, 'error');
  assert.strictEqual(s.api.calls.length, 0);
  assert.strictEqual(s.session.logouts, 1);
  assert.ok(!s.storage.map.has(KEY));
});

test('a current name with a character `set name` refuses: stop, logout, nothing asked or changed', async () => {
  for (const name of ['Hill:top', 'A,B', 'Q?', 'star*', '[x]', 'back\\slash']) {
    const s = setup({ node: { name } });
    const r = await s.clock.run(O.runVerifiedLink(s.deps));
    assert.deepStrictEqual([r.outcome, r.originalName], ['name-bad-chars', name]);
    assert.deepStrictEqual(lines(s), ['get name']);
    assert.strictEqual(s.api.calls.length, 0);
    assert.strictEqual(s.session.logouts, 1);
  }
});

// ── 3. From the rename on, the restore always runs ──────────────────────

test('`set name` replies "Error, bad chars": the restore runs anyway, no code advert', async () => {
  const s = setup({ node: { on: (t, n) => (n === 2 ? { ok: false, reason: 'bad-chars', reply: 'Error, bad chars' } : null) } });
  const r = await s.clock.run(O.runVerifiedLink(s.deps));
  assert.deepStrictEqual([r.outcome, r.restored], ['set-name-refused', true]);
  assert.deepStrictEqual(lines(s), ['get name', 'set name Hilltop ' + CODE, 'set name Hilltop', 'get name', 'advert']);
  assert.strictEqual(s.node.adverts.filter((a) => a.name.indexOf(CODE) >= 0).length, 0);
  assert.ok(!s.storage.map.has(KEY));
});

test('`set name` gets no reply (it may still have changed the name): the restore runs', async () => {
  const s = setup({ node: { on: (t, n, node) => { if (n === 2) { node.name = 'Hilltop ' + CODE; return { ok: false, reason: 'no-answer' }; } return null; } } });
  const r = await s.clock.run(O.runVerifiedLink(s.deps));
  assert.deepStrictEqual([r.outcome, r.restored], ['set-name-failed', true]);
  assert.strictEqual(s.node.name, 'Hilltop');
});

test('`advert` gets no reply: never resent; the restore runs', async () => {
  const s = setup({ node: { on: (t) => (t === 'advert' ? { ok: false, reason: 'no-answer' } : null) } });
  const r = await s.clock.run(O.runVerifiedLink(s.deps));
  assert.strictEqual(r.outcome, 'advert-failed');
  assert.deepStrictEqual(lines(s), ['get name', 'set name Hilltop ' + CODE, 'advert', 'set name Hilltop', 'get name', 'advert']);
  assert.strictEqual(s.node.name, 'Hilltop');
});

test('timeout: no advert heard in waitSeconds → restored, then the self-reported fallback is offered', async () => {
  const s = setup({ api: { heard: false } });
  const r = await s.clock.run(O.runVerifiedLink(s.deps));
  assert.deepStrictEqual([r.outcome, r.restored], ['not-heard', true]);
  assert.deepStrictEqual(JSON.parse(JSON.stringify(r.fallback)), { perms: 3, fwLevel: 2 });
  const advertAt = s.node.lines[2].at;
  const restoreAt = s.node.lines[3].at;
  assert.ok(restoreAt - advertAt >= 180000, 'waited the default 180 s: ' + (restoreAt - advertAt));
  assert.ok(restoreAt - advertAt < 190000);
  assert.strictEqual(s.node.name, 'Hilltop');
  assert.ok(apiFns(s).indexOf('linkAdminLogin') < 0, 'the fallback is never automatic');
});

test('waitSeconds: the config value, bounded 60–900; a bad value is the default 180', async () => {
  const at = async (ws) => {
    const s = setup({ api: { heard: false }, waitSeconds: ws });
    await s.clock.run(O.runVerifiedLink(s.deps));
    return Math.round((s.node.lines[3].at - s.node.lines[2].at - 1500) / 1000);
  };
  assert.strictEqual(await at(300), 300);
  assert.strictEqual(await at(10), 60);
  assert.strictEqual(await at(5000), 900);
  assert.strictEqual(await at('x'), 180);
  assert.deepStrictEqual([O.waitSeconds(null), O.waitSeconds(0), O.waitSeconds(61.4)], [180, 180, 61]);
});

test('the link is refused or the code expires during the wait: stop waiting, restore', async () => {
  for (const st of ['refused', 'expired']) {
    const s = setup({ api: { heard: false, nodeStatus: st } });
    const r = await s.clock.run(O.runVerifiedLink(s.deps));
    assert.deepStrictEqual([r.outcome, r.status, r.restored], ['link-refused', st, true]);
    assert.ok(s.clock.now() - T0 < 60000, 'did not wait out the window');
  }
});

test('a status read that fails during the wait is retried, not fatal', async () => {
  let n = 0;
  const s = setup();
  const real = s.api.linkStatus;
  s.api.linkStatus = (id) => (++n === 2 ? Promise.reject(new Error('502')) : real(id));
  const r = await s.clock.run(O.runVerifiedLink(s.deps));
  assert.strictEqual(r.outcome, 'verified');
});

const never = () => new Promise(() => {});

test('a status read that never settles during the wait (review F2): the window still ends, the name is restored', async () => {
  const s = setup();
  const real = s.api.linkStatus;
  s.api.linkStatus = (id) => (s.node.adverts.length ? never() : real(id));
  const r = await s.clock.run(O.runVerifiedLink(s.deps));
  assert.deepStrictEqual([r.outcome, r.restored, s.node.name], ['not-heard', true, 'Hilltop']);
  const waited = s.node.lines[3].at - s.node.lines[2].at - 1500;
  assert.ok(waited >= 180000 && waited <= 185000, 'restored at the end of the window: ' + waited);
  assert.strictEqual(s.session.logouts, 1);
});

test('a slow status read inside the window still counts (F2: only a read past the window is a timeout)', async () => {
  const s = setup();
  const real = s.api.linkStatus;
  s.api.linkStatus = (id) => (s.node.adverts.length
    ? new Promise((res) => s.clock.setTimeout(() => res(real(id)), 20000)) : real(id));
  const r = await s.clock.run(O.runVerifiedLink(s.deps));
  assert.deepStrictEqual([r.outcome, r.restored], ['verified', true]);
});

test('the last status read of the window gets a poll interval: a 2 s read started at the end still counts (F2)', async () => {
  const s = setup({ waitSeconds: 60 });
  const real = s.api.linkStatus;
  s.api.linkStatus = (id) => {
    if (!s.node.adverts.length) return real(id);
    const startAt = s.clock.now();
    const linked = startAt - s.node.adverts[0].at >= 60000;
    return new Promise((res) => s.clock.setTimeout(() => res({ status: 'pending', nodes: [{ pubkey: NODE, status: linked ? 'linked' : 'pending' }] }), 2000));
  };
  const r = await s.clock.run(O.runVerifiedLink(s.deps));
  assert.deepStrictEqual([r.outcome, r.restored], ['verified', true]);
});

test('the reads before the rename have a time limit too (F2): a code request or a code read that never settles stops, nothing changed', async () => {
  const cases = [
    { name: 'linkStatus', apply: (s) => { s.api.linkStatus = never; } },
    { name: 'linkStatus after a queued read', apply: (s) => { let n = 0; s.api.linkStatus = () => (++n === 1 ? Promise.resolve({ status: 'queued', nodes: [] }) : never()); } },
    { name: 'issueCode', apply: (s) => { s.api.issueCode = never; } },
  ];
  for (const c of cases) {
    const s = setup();
    c.apply(s);
    const t = s.clock.now();
    const r = await s.clock.run(O.runVerifiedLink(s.deps));
    assert.strictEqual(r.outcome, 'code-unconfirmed', c.name);
    assert.deepStrictEqual(lines(s), ['get name'], c.name);
    assert.ok(!s.storage.map.has(KEY), c.name);
    assert.strictEqual(s.session.logouts, 1, c.name);
    assert.ok(s.clock.now() - t <= 70000, c.name + ': ended in ' + (s.clock.now() - t));
  }
});

// ── 4. The restore record, and a drop ───────────────────────────────────

test('M4 reserves the exact name before asking for a code and warns if the record survives confirmation', async () => {
  const s = setup();
  const issue = s.api.issueCode;
  let record;
  s.api.issueCode = (pk) => { record = O.restoreRecord(s.storage, pk); return issue(pk); };
  s.storage.removeItem = () => { throw new Error('blocked'); };
  const r = await s.clock.run(O.runVerifiedLink(s.deps));
  assert.strictEqual(record && record.originalName, 'Hilltop');
  assert.deepStrictEqual([r.outcome, r.restored, r.recordRetained], ['verified', true, true]);
  assert.strictEqual(s.clock.timers.length, 0);
});

test('M4 a six-character link code at the end may belong to another device', async () => {
  for (const name of [CODE, 'Hilltop ' + CODE]) {
    const s = setup({ node: { name } });
    const r = await s.clock.run(O.runVerifiedLink(s.deps));
    assert.deepStrictEqual([r.outcome, apiFns(s), lines(s)], ['name-has-code', [], ['get name']]);
    assert.match(O.outcomeText(r), /code/);
  }
});

test('M4 the last registration read gets at least two seconds even with only 1 ms left', async () => {
  const s = setup();
  const issue = s.api.issueCode, status = s.api.linkStatus;
  s.api.issueCode = (pk) => new Promise(resolve => s.clock.setTimeout(() => resolve(issue(pk)), 59999));
  s.api.linkStatus = (id) => new Promise(resolve => s.clock.setTimeout(() => resolve(status(id)), 1999));
  assert.strictEqual((await s.clock.run(O.runVerifiedLink(s.deps))).outcome, 'verified');
  assert.strictEqual(s.clock.timers.length, 0);
});

test('M4 failed restore gives the entire CLI name including bytes past 23', async () => {
  const name = 'Hilltop west tower 12345678';
  const s = setup({ node: { name } });
  s.deps.cli.advert = () => { s.deps.cli.setName = () => { throw new Error('drop'); }; throw new Error('drop'); };
  const r = await s.clock.run(O.runVerifiedLink(s.deps));
  assert.deepStrictEqual(plain(r.restoreLines), ['set name ' + name, 'advert']);
  assert.strictEqual(s.clock.timers.length, 0);
});

test('M4 each verified outcome has its own instructions', () => {
  const texts = ['verified', 'not-heard', 'name-unread', 'name-bad-chars', 'code-refused',
    'code-unconfirmed', 'set-name-refused', 'set-name-failed', 'advert-failed', 'record-unwritable',
    'restore-pending', 'restored', 'restore-failed', 'nothing-to-restore'].map(outcome => O.outcomeText({ outcome }));
  assert.strictEqual(new Set(texts).size, texts.length);
  for (const status of ['expired', 'refused']) assert.ok(O.outcomeText({ outcome: 'link-refused', status }).includes(status));
  assert.match(O.outcomeText({ outcome: 'record-unwritable', reason: 'full' }), /dismiss/i);
  assert.match(O.outcomeText({ outcome: 'code-refused', message: 'account limit' }), /account limit/);
});

test('record: written before `set name`, with only {pubkey, originalName, startedAt, attemptId}; no password, no code', async () => {
  const s = setup();
  let seen = null;
  s.deps.cli.setName = ((orig) => (x) => { if (!seen) seen = s.storage.map.get(KEY); return orig(x); })(s.deps.cli.setName);
  await s.clock.run(O.runVerifiedLink(s.deps));
  const rec = JSON.parse(seen);
  assert.deepStrictEqual(rec, [{ pubkey: NODE, originalName: 'Hilltop', startedAt: rec[0].startedAt, attemptId: rec[0].attemptId }]);
  assert.ok(rec[0].startedAt >= T0);
  assert.match(rec[0].attemptId, /^[0-9a-f]{32}$/);
  assert.ok(seen.indexOf(PW) < 0 && seen.indexOf(CODE) < 0);
});

test('the page closes during the wait: the record stays, and the next visit finds it', async () => {
  const s = setup({ api: { heard: false } });
  await s.clock.run(O.runVerifiedLink(s.deps), () => s.node.adverts.length === 1 && s.clock.now() - s.node.adverts[0].at > 30000);
  assert.strictEqual(s.node.name, 'Hilltop ' + CODE, 'the node carries the code');
  const rec = O.restoreRecords(s.storage);
  assert.deepStrictEqual(JSON.parse(JSON.stringify(rec)), [{ pubkey: NODE, originalName: 'Hilltop', startedAt: rec[0].startedAt, attemptId: rec[0].attemptId }]);
  // A new page (a new context) on the same storage sees it too.
  const ctx2 = load();
  assert.strictEqual(ctx2.AccountOneClick.restoreRecord(s.storage, NODE.toUpperCase()).originalName, 'Hilltop');
});

test('a drop after the rename (advert throws): the restore is tried, fails, the record stays and the exact lines are given', async () => {
  let dropped = false;
  const s = setup({ node: { on: (t) => { if (t === 'advert') dropped = true; return dropped ? { throw: new Error('NetworkError: device disconnected') } : null; } } });
  const r = await s.clock.run(O.runVerifiedLink(s.deps));
  assert.strictEqual(r.outcome, 'error');
  assert.strictEqual(r.restored, false);
  assert.deepStrictEqual(Array.from(r.restoreLines), ['set name Hilltop', 'advert']);
  assert.strictEqual(r.tempName, 'Hilltop ' + CODE);
  assert.deepStrictEqual(records(s.storage).map((x) => x.originalName), ['Hilltop']);
  assert.strictEqual(s.session.logouts, 1);
  assert.deepStrictEqual(s.steps.slice(-4), ['restore:active', 'restore:failed', 'logout:active', 'logout:done']);
});

test('restore fails ×3 (no reply each time): 3 attempts, record kept, the lines given, logout', async () => {
  let restoring = false;
  const s = setup({ api: { heard: false }, node: { on: (t, n) => { if (n >= 4) restoring = true; return restoring && t.indexOf('set name') === 0 ? { ok: false, reason: 'no-answer' } : null; } } });
  const r = await s.clock.run(O.runVerifiedLink(s.deps));
  assert.deepStrictEqual([r.outcome, r.restored], ['not-heard', false]);
  const restoreSets = lines(s).slice(3).filter((l) => l === 'set name Hilltop');
  assert.strictEqual(restoreSets.length, 3);
  assert.deepStrictEqual(Array.from(r.restoreLines), ['set name Hilltop', 'advert']);
  assert.strictEqual(records(s.storage).length, 1);
  assert.strictEqual(s.session.logouts, 1);
});

test('another tab dismisses the record during a run whose restore fails: the record is back, and Restore now works from it', async () => {
  let down = false;
  const s = setup({ api: { heard: false }, node: { on: (t, n) => {
    if (t === 'advert' && n < 4) assert.ok(O.dismissRestoreRecord(s.storage, NODE, O.restoreRecord(s.storage, NODE)));
    if (n >= 4) down = true;
    return down ? { ok: false, reason: 'no-answer' } : null;
  } } });
  const r = await s.clock.run(O.runVerifiedLink(s.deps));
  assert.deepStrictEqual([r.outcome, r.restored, s.node.name], ['not-heard', false, 'Hilltop ' + CODE]);
  assert.deepStrictEqual(records(s.storage).map((x) => x.originalName), ['Hilltop']);
});

test('a failed restore never replaces a newer record of the node', async () => {
  const newer = { pubkey: NODE, originalName: 'Valley', startedAt: 5, attemptId: 'ab'.repeat(16) };
  let down = false;
  const s = setup({ api: { heard: false }, node: { on: (t, n) => {
    if (t === 'advert' && n < 4) s.storage.setItem(KEY, JSON.stringify([newer]));
    if (n >= 4) down = true;
    return down ? { ok: false, reason: 'no-answer' } : null;
  } } });
  const r = await s.clock.run(O.runVerifiedLink(s.deps));
  assert.strictEqual(r.originalName, 'Hilltop');
  assert.deepStrictEqual(records(s.storage), [newer]);
});

test('a throw in the middle of the restore: the next attempt restores', async () => {
  let n4 = 0;
  const s = setup({ node: { on: (t, n) => (n === 4 && ++n4 ? { throw: new Error('glitch') } : null) } });
  const r = await s.clock.run(O.runVerifiedLink(s.deps));
  assert.deepStrictEqual([r.outcome, r.restored], ['verified', true]);
  assert.strictEqual(s.node.name, 'Hilltop');
  assert.ok(!s.storage.map.has(KEY));
});

test('a throw in the confirming `get name` of every attempt: not restored (an "OK" is never trusted)', async () => {
  const s = setup({ node: { on: (t, n) => (n > 3 && t === 'get name' ? { throw: new Error('glitch') } : null) } });
  const r = await s.clock.run(O.runVerifiedLink(s.deps));
  assert.strictEqual(r.restored, false);
  assert.deepStrictEqual(Array.from(r.restoreLines), ['set name Hilltop', 'advert']);
  assert.strictEqual(records(s.storage).length, 1);
});

test('restore uses the exact `get name` value, never the heard name or the suggested one', async () => {
  const long = 'Bakketoppen Nord Repeat'; // 23 bytes heard; the node keeps more
  const exact = long + 'er #2';
  const s = setup({ node: { name: exact } });
  s.deps.node.name = long;
  const r = await s.clock.run(O.runVerifiedLink(s.deps));
  assert.strictEqual(r.restored, true);
  assert.strictEqual(s.node.name, exact);
  assert.strictEqual(lines(s)[3], 'set name ' + exact);
});

test('the restored name is confirmed by `get name`: a stale "OK" with the code still in the name is retried', async () => {
  let fooled = 0;
  const s = setup({ node: { on: (t, n, node) => (n === 4 && ++fooled ? { ok: true, reply: 'OK' } : null) } }); // the line is lost; a late OK answers it
  const r = await s.clock.run(O.runVerifiedLink(s.deps));
  assert.strictEqual(r.restored, true);
  assert.deepStrictEqual(lines(s).slice(3), ['set name Hilltop', 'get name', 'set name Hilltop', 'get name', 'advert']);
  assert.strictEqual(s.node.name, 'Hilltop');
});

test('the restore advert fails: the name is back, the record goes, the owner is told to send `advert`', async () => {
  const s = setup({ node: { on: (t, n) => (n === 6 ? { ok: false, reason: 'no-answer' } : null) } });
  const r = await s.clock.run(O.runVerifiedLink(s.deps));
  assert.deepStrictEqual([r.outcome, r.restored, r.advertSent], ['verified', true, false]);
  assert.deepStrictEqual(Array.from(r.restoreLines), ['advert']);
  assert.ok(!s.storage.map.has(KEY));
});

test('a record that cannot be written (review F4): refused before `set name`, nothing changed on the node, logout', async () => {
  const silent = fakeStorage();
  silent.setItem = () => {};
  const quota = fakeStorage();
  quota.setItem = () => { throw new Error('QuotaExceededError'); };
  for (const [name, storage] of [['throws', fakeStorage({ throws: true })], ['quota full', quota], ['not persisted', silent]]) {
    const s = setup({ storage });
    const r = await s.clock.run(O.runVerifiedLink(s.deps));
    assert.deepStrictEqual([r.outcome, r.reason, r.restored], ['record-unwritable', 'storage', undefined], name);
    assert.deepStrictEqual(apiFns(s), [], name + ': no code consumed');
    assert.deepStrictEqual(lines(s), ['get name'], name + ': no `set name`');
    assert.strictEqual(s.node.name, 'Hilltop', name);
    assert.strictEqual(s.session.logouts, 1, name);
    assert.deepStrictEqual(s.steps.slice(-4), ['rename:active', 'rename:failed', 'logout:active', 'logout:done'], name);
  }
  // No storage at all (the browser blocks it): known before anything is sent.
  const s = setup({ storage: null });
  const r = await s.clock.run(O.runVerifiedLink(s.deps));
  assert.deepStrictEqual([r.outcome, r.reason], ['record-unwritable', 'storage']);
  assert.deepStrictEqual([lines(s).length, s.session.logins.length, s.api.calls.length], [0, 0, 0]);
  assert.strictEqual(s.deps.password, null);
  assert.deepStrictEqual(plain(O.restoreRecords(fakeStorage({ throws: true }))), []);
  assert.deepStrictEqual(plain(O.restoreRecords(null)), []);
});

test('page callbacks that throw (review F3) never skip the restore: onStep at restore:active, on every step, onCountdown, onWarn', async () => {
  const boom = () => { throw new Error('UI bug'); };
  const cases = [
    { name: 'onStep at restore:active', apply: (s) => { const o = s.deps.onStep; s.deps.onStep = (id, st) => { o(id, st); if (id === 'restore' && st === 'active') boom(); }; } },
    { name: 'onStep always', apply: (s) => { s.deps.onStep = boom; } },
    { name: 'onCountdown and onWarn', apply: (s) => { s.deps.onCountdown = boom; s.deps.onWarn = boom; s.deps.password = 'x'.repeat(16); }, expectLogin: 'x'.repeat(16) },
  ];
  for (const c of cases) {
    const s = setup({ api: { hearMs: 12000 } });
    c.apply(s);
    const r = await s.clock.run(O.runVerifiedLink(s.deps));
    assert.deepStrictEqual([r.outcome, r.restored, s.node.name], ['verified', true, 'Hilltop'], c.name);
    assert.deepStrictEqual(lines(s), HAPPY, c.name);
    assert.ok(!s.storage.map.has(KEY), c.name);
    assert.strictEqual(s.session.logouts, 1, c.name);
  }
  const st = fakeStorage();
  st.map.set(KEY, JSON.stringify([{ pubkey: NODE, originalName: 'Hilltop', startedAt: T0 }]));
  const s = setup({ storage: st, node: { name: 'Hilltop ' + CODE } });
  s.deps.onStep = boom;
  const r = await s.clock.run(O.restoreNow(s.deps));
  assert.deepStrictEqual([r.outcome, s.node.name], ['restored', 'Hilltop'], 'Restore now');
});

test('a logout that throws does not lose the result', async () => {
  const s = setup({ session: { logoutThrows: true } });
  const r = await s.clock.run(O.runVerifiedLink(s.deps));
  assert.deepStrictEqual([r.outcome, r.restored], ['verified', true]);
  assert.strictEqual(s.steps[s.steps.length - 1], 'logout:failed');
});

test('records: bounded, one per node, garbage ignored, dismiss removes one; a record still needed is never thrown out (review F5)', async () => {
  const st = fakeStorage();
  st.map.set(KEY, '{not json');
  assert.deepStrictEqual(plain(O.restoreRecords(st)), []);
  st.map.set(KEY, JSON.stringify([{ pubkey: 'zz', originalName: 'x', startedAt: 1 }, { pubkey: NODE, originalName: '', startedAt: 1 }, 7]));
  assert.deepStrictEqual(plain(O.restoreRecords(st)), []);
  const pkOf = (i) => i.toString(16).padStart(2, '0') + NODE.slice(2);
  const outcomes = [];
  for (let i = 0; i < 12; i++) {
    const s = setup({ storage: st, api: { heard: false } });
    s.deps.node.pubkey = pkOf(i);
    s.node.cli.setName = () => Promise.reject(new Error('gone')); // never restored
    const r = await s.clock.run(O.runVerifiedLink(s.deps));
    outcomes.push(r.outcome);
    if (i >= O.MAX_RESTORE_RECORDS) {
      assert.deepStrictEqual([r.outcome, r.reason], ['record-unwritable', 'full'], 'run ' + i);
      assert.deepStrictEqual([lines(s).length, s.session.logins.length, s.api.calls.length], [0, 0, 0], 'run ' + i + ': nothing sent');
      assert.strictEqual(s.deps.password, null);
    }
  }
  assert.deepStrictEqual(outcomes.slice(0, O.MAX_RESTORE_RECORDS), Array(O.MAX_RESTORE_RECORDS).fill('error'));
  const list = O.restoreRecords(st);
  assert.deepStrictEqual(list.map((x) => x.pubkey), Array.from({ length: O.MAX_RESTORE_RECORDS }, (_, i) => pkOf(i)), 'the first 8 are all kept');
  O.dismissRestoreRecord(st, list[0].pubkey.toUpperCase());
  assert.strictEqual(O.restoreRecords(st).length, O.MAX_RESTORE_RECORDS - 1);
});

test('the list fills up while the code is fetched (another tab): refused before `set name`, nothing thrown out', async () => {
  const st = fakeStorage();
  const others = Array.from({ length: O.MAX_RESTORE_RECORDS - 1 }, (_, i) => ({ pubkey: (i + 0x80).toString(16) + NODE.slice(2), originalName: 'N' + i, startedAt: T0 }));
  st.map.set(KEY, JSON.stringify(others));
  const s = setup({ storage: st });
  const issue = s.api.issueCode;
  s.api.issueCode = async (pk) => {
    st.map.set(KEY, JSON.stringify(others.concat([{ pubkey: 'ff' + NODE.slice(2), originalName: 'Late', startedAt: T0 }])));
    return issue(pk);
  };
  const r = await s.clock.run(O.runVerifiedLink(s.deps));
  assert.deepStrictEqual([r.outcome, r.reason], ['record-unwritable', 'full']);
  assert.deepStrictEqual(lines(s), ['get name']);
  assert.strictEqual(O.restoreRecords(st).length, O.MAX_RESTORE_RECORDS);
  assert.strictEqual(O.restoreRecord(st, NODE), null);
});

test('a second start while a record exists (review F1): nothing is sent, the record keeps the exact name, the restore lines are given', async () => {
  const st = fakeStorage();
  const rec = JSON.stringify([{ pubkey: NODE, originalName: 'Hilltop', startedAt: T0 - 3600000 }]);
  st.map.set(KEY, rec);
  const s = setup({ storage: st, node: { name: 'Hilltop OLD9ZZ' } });
  s.deps.node.pubkey = NODE.toUpperCase();
  const r = await s.clock.run(O.runVerifiedLink(s.deps));
  assert.deepStrictEqual([r.outcome, r.restored, r.originalName], ['restore-pending', false, 'Hilltop']);
  assert.deepStrictEqual(plain(r.restoreLines), ['set name Hilltop', 'advert']);
  assert.deepStrictEqual([lines(s).length, s.session.logins.length, s.api.calls.length], [0, 0, 0], 'nothing sent');
  assert.strictEqual(s.deps.password, null, 'the password is taken off deps');
  assert.strictEqual(st.map.get(KEY), rec, 'the record is untouched');
  assert.strictEqual(s.node.name, 'Hilltop OLD9ZZ');
  // Restore now then puts the exact name back.
  s.deps.password = PW;
  const back = await s.clock.run(O.restoreNow(s.deps));
  assert.deepStrictEqual([back.outcome, s.node.name], ['restored', 'Hilltop']);
  assert.ok(!st.map.has(KEY));
});

test('two tabs on one node (review F7): a tab removes only the record it wrote itself', async () => {
  const other = { pubkey: NODE, originalName: 'Hilltop', startedAt: T0 + 99999 };
  // The owner dismissed tab A's warning in tab B, and B started its own run.
  const s = setup({ api: { hearMs: 20000 } });
  const real = s.api.linkStatus;
  s.api.linkStatus = (id) => {
    if (s.node.adverts.length === 1) s.storage.map.set(KEY, JSON.stringify([other]));
    return real(id);
  };
  const r = await s.clock.run(O.runVerifiedLink(s.deps));
  assert.deepStrictEqual([r.outcome, r.restored], ['verified', true]);
  assert.deepStrictEqual(records(s.storage), [other], 'tab B\'s record stays');
  // Restore now removes only the record it read.
  const st = fakeStorage();
  st.map.set(KEY, JSON.stringify([{ pubkey: NODE, originalName: 'Hilltop', startedAt: T0 }]));
  const n = setup({ storage: st, node: { name: 'Hilltop ' + CODE } });
  const advert = n.node.cli.advert;
  n.node.cli.advert = () => { st.map.set(KEY, JSON.stringify([other])); return advert(); };
  const back = await n.clock.run(O.restoreNow(n.deps));
  assert.strictEqual(back.outcome, 'restored');
  assert.deepStrictEqual(records(st), [other]);
  // dismissRestoreRecord with a startedAt removes that record only; without
  // one (the owner closes the warning) the node's record.
  O.dismissRestoreRecord(st, NODE, T0);
  assert.deepStrictEqual(records(st), [other]);
  O.dismissRestoreRecord(st, NODE.toUpperCase(), other.startedAt);
  assert.ok(!st.map.has(KEY));
  st.map.set(KEY, JSON.stringify([other]));
  O.dismissRestoreRecord(st, NODE);
  assert.ok(!st.map.has(KEY));
});

test('two tabs on one node (F7): a record another tab wrote while the code was fetched is never overwritten', async () => {
  const other = { pubkey: NODE, originalName: 'Hilltop', startedAt: T0 + 5 };
  const s = setup({ node: { name: 'Hilltop' } });
  const issue = s.api.issueCode;
  s.api.issueCode = async (pk) => { s.storage.map.set(KEY, JSON.stringify([other])); return issue(pk); };
  const r = await s.clock.run(O.runVerifiedLink(s.deps));
  assert.deepStrictEqual([r.outcome, r.originalName], ['restore-pending', 'Hilltop']);
  assert.deepStrictEqual(lines(s), ['get name'], 'no `set name`');
  assert.deepStrictEqual(records(s.storage), [other]);
  assert.strictEqual(s.session.logouts, 1);
});

// ── 5. Restore now ──────────────────────────────────────────────────────

test('F4 same-millisecond replacement survives cleanup, even with the same original name', async () => {
  for (const originalName of ['Replacement', 'Hilltop']) {
    const s = setup();
    const issue = s.api.issueCode;
    let other;
    s.api.issueCode = (pk) => {
      other = { ...records(s.storage)[0], originalName, attemptId: 'another-attempt' };
      s.storage.map.set(KEY, JSON.stringify([other]));
      return issue(pk);
    };
    const r = await s.clock.run(O.runVerifiedLink(s.deps));
    assert.strictEqual(r.outcome, 'restore-pending');
    assert.deepStrictEqual(records(s.storage), [other]);
    assert.deepStrictEqual(lines(s), ['get name']);
  }
});

test('Restore now refuses a changed record and a stored name outside the CLI allowlist', async () => {
  const s = setup();
  const old = { pubkey: NODE, originalName: 'Hilltop', startedAt: T0 };
  s.deps.expectedRecord = old;
  const newer = { ...old, originalName: 'A new name', startedAt: T0 + 1 };
  s.storage.map.set(KEY, JSON.stringify([newer]));
  const r = await s.clock.run(O.restoreNow(s.deps));
  assert.deepStrictEqual([r.outcome, lines(s), s.session.logins], ['restore-pending', [], []]);
  assert.strictEqual(O.restoreRecord(s.storage, NODE).originalName, newer.originalName);
  for (const originalName of ['room\\nreboot', 'm'.repeat(32)]) {
    s.storage.map.set(KEY, JSON.stringify([{ ...old, originalName }]));
    assert.strictEqual(O.restoreRecord(s.storage, NODE), null);
  }
});

test('Restore now: login, `set name <original>`, confirm, `advert`, logout; the record goes', async () => {
  const st = fakeStorage();
  st.map.set(KEY, JSON.stringify([{ pubkey: NODE, originalName: 'Hilltop', startedAt: T0 }]));
  const s = setup({ storage: st, node: { name: 'Hilltop ' + CODE } });
  const r = await s.clock.run(O.restoreNow(s.deps));
  assert.deepStrictEqual([r.outcome, r.restored], ['restored', true]);
  assert.deepStrictEqual(lines(s), ['set name Hilltop', 'get name', 'advert']);
  assert.deepStrictEqual(s.session.logins, [PW]);
  assert.strictEqual(s.session.logouts, 1);
  assert.strictEqual(s.node.name, 'Hilltop');
  assert.deepStrictEqual(plain(O.restoreRecords(st)), []);
  assert.strictEqual(s.api.calls.length, 0, 'nothing goes to MeshView');
  assert.strictEqual(s.deps.password, null, 'the password is taken off deps');
});

test('Restore now: wrong password, a guest or a failed restore keep the record and give the lines', async () => {
  const rec = JSON.stringify([{ pubkey: NODE, originalName: 'Hilltop', startedAt: T0 }]);
  const cases = [
    { session: { login: { ok: false, isAdmin: false, reason: 'no-answer' } }, outcome: 'no-answer', sent: 0 },
    { session: { login: { ok: true, isAdmin: false, perms: 0 } }, outcome: 'guest', sent: 0 },
    { node: { name: 'Hilltop ' + CODE, on: (t) => (t.indexOf('set') === 0 ? { ok: false, reason: 'no-answer' } : null) }, outcome: 'restore-failed', sent: 6 },
  ];
  for (const c of cases) {
    const st = fakeStorage();
    st.map.set(KEY, rec);
    const s = setup(Object.assign({ storage: st }, c));
    const r = await s.clock.run(O.restoreNow(s.deps));
    assert.strictEqual(r.outcome, c.outcome);
    assert.strictEqual(r.restored, false);
    assert.deepStrictEqual(Array.from(r.restoreLines), ['set name Hilltop', 'advert']);
    assert.strictEqual(lines(s).length, c.sent);
    assert.strictEqual(O.restoreRecords(st).length, 1);
  }
});

test('Restore now without a record: nothing is sent', async () => {
  const s = setup();
  const r = await s.clock.run(O.restoreNow(s.deps));
  assert.strictEqual(r.outcome, 'nothing-to-restore');
  assert.deepStrictEqual([s.session.logins.length, lines(s).length], [0, 0]);
  assert.strictEqual(s.deps.password, null);
});

// ── 6. The fallback ─────────────────────────────────────────────────────

test('fallback: "link as admin login" uses the login already done (no second login): perms and fw level', async () => {
  const s = setup({ api: { heard: false } });
  const r = await s.clock.run(O.runVerifiedLink(s.deps));
  const before = s.session.logins.length;
  const lr = await s.clock.run(O.linkSelfReported(s.deps, r.fallback));
  assert.strictEqual(lr.outcome, 'linked');
  assert.deepStrictEqual(JSON.parse(JSON.stringify(s.api.calls.filter((c) => c.fn === 'linkAdminLogin')[0].args)), [NODE, 3, 2]);
  assert.strictEqual(s.session.logins.length, before, 'no second login');
  assert.strictEqual((await s.clock.run(O.linkSelfReported(s.deps, null))).outcome, 'error');
});

test('fallback is offered only when MeshView did not hear the advert', async () => {
  const ok = setup();
  assert.strictEqual((await ok.clock.run(O.runVerifiedLink(ok.deps))).fallback, undefined);
  const bad = setup({ node: { on: (t, n) => (n === 2 ? { ok: false, reason: 'bad-chars' } : null) } });
  assert.strictEqual((await bad.clock.run(O.runVerifiedLink(bad.deps))).fallback, undefined);
});

// ── 7. Containment ──────────────────────────────────────────────────────

test('the admin password reaches only the login: never the API, storage, a result, a step, a log or an error', async () => {
  const runs = [
    setup(), setup({ api: { heard: false } }),
    setup({ node: { on: (t) => (t === 'advert' ? { throw: new Error('NetworkError') } : null) } }),
    setup({ api: { issue: () => Promise.reject(Object.assign(new Error('x'), { status: 409 })) } }),
  ];
  for (const s of runs) {
    const r = await s.clock.run(O.runVerifiedLink(s.deps));
    const blob = JSON.stringify([r, s.api.calls, Array.from(s.storage.map.entries()), s.steps, s.warns, lines(s)]);
    assert.ok(blob.indexOf(PW) < 0, 'the password leaked: ' + r.outcome);
    assert.deepStrictEqual(s.session.logins, [PW], 'it went to the login');
    assert.strictEqual(s.deps.password, null, 'taken off deps');
  }
  const st = fakeStorage();
  st.map.set(KEY, JSON.stringify([{ pubkey: NODE, originalName: 'Hilltop', startedAt: T0 }]));
  const s = setup({ storage: st });
  const r = await s.clock.run(O.restoreNow(s.deps));
  assert.ok(JSON.stringify([r, Array.from(st.map.entries())]).indexOf(PW) < 0);
});

test('drained messages (owner\'s DMs popped by the CLI sync) are in the result, locally', async () => {
  const msg = { kind: 'contact', prefix: 'aabbccddeeff', txtType: 0, text: 'dinner at 7?' };
  const s = setup({ node: { drained: [msg] } });
  const r = await s.clock.run(O.runVerifiedLink(s.deps));
  assert.deepStrictEqual(JSON.parse(JSON.stringify(r.drained)), [msg]);
  assert.ok(JSON.stringify(s.api.calls).indexOf('dinner') < 0, 'never sent to MeshView');
});

test('the long-password warning is given, as in the self-reported flow', async () => {
  const s = setup({ password: 'x'.repeat(16) });
  await s.clock.run(O.runVerifiedLink(s.deps));
  assert.deepStrictEqual(s.warns, ['long-password']);
});

// ── 7b. A dropped radio connection (#1864) ──────────────────────────────
//
// The transport's connected() says when the Bluetooth or USB link dropped.
// From then on the flow sends nothing to the node on its own (no restore
// line, no logout); the owner gets the recovery at once and Restore now
// after a new connection.

const RESTORE = ['set name Hilltop', 'advert'];
const linkedOf = (st) => !!st && Array.isArray(st.nodes) && st.nodes.some((n) => n.status === 'linked');
function statusAfter(s, at) { return s.api.calls.filter((c) => c.fn === 'linkStatus' && c.at > at).length; }
// dropInWait: the link drops dropMs after the code advert went out.
function dropInWait(o, dropMs) {
  const s = setup(o);
  s.dropAt = null;
  const real = s.node.cli.advert;
  s.node.cli.advert = async () => {
    const r = await real();
    s.clock.setTimeout(() => { s.link.down = true; s.dropAt = s.clock.now(); }, dropMs);
    return r;
  };
  return s;
}

test('#1864 a drop before the name was changed (during the code request): no `set name`, the record goes, "nothing changed"', async () => {
  const s = setup({ api: { registerAfterMs: 4000 } });
  const real = s.api.issueCode;
  s.api.issueCode = async (pk) => { s.link.down = true; return real(pk); };
  const r = await s.clock.run(O.runVerifiedLink(s.deps));
  assert.strictEqual(r.outcome, 'dropped');
  assert.deepStrictEqual(lines(s), ['get name']);
  assert.deepStrictEqual(s.link.after, [], 'nothing was tried on the dropped link');
  assert.deepStrictEqual(records(s.storage), [], 'the reservation of this run is removed');
  assert.strictEqual(r.restoreLines, undefined, 'no recovery is needed');
  assert.deepStrictEqual(s.drops, [], 'no recovery box before a change');
  assert.match(O.outcomeText(r), /connection to your companion was lost/);
  assert.match(O.outcomeText(r), /Nothing changed on the node/);
});

test('#1864 a drop during `get name` (the line throws): "nothing changed", no code asked', async () => {
  const s = setup({ node: { on: (t) => { if (t === 'get name') { s.link.down = true; return { throw: new Error('NetworkError') }; } return null; } } });
  const r = await s.clock.run(O.runVerifiedLink(s.deps));
  assert.strictEqual(r.outcome, 'dropped');
  assert.deepStrictEqual(s.api.calls, []);
  assert.deepStrictEqual(s.link.after, [], 'no logout on the dropped link');
  assert.ok(!s.storage.map.has(KEY));
  assert.match(O.outcomeText(r), /Nothing changed on the node/);
});

// A drop between `set name <code>` going out and its reply: the node may
// carry the code, so the page must never say "Nothing changed on the node"
// (review finding 1 on PR #1868). Both are red without `!cx.changed &&` in
// runVerifiedLink.
function assertDroppedMidRename(r, after, storage) {
  assert.doesNotMatch(O.outcomeText(r), /Nothing changed/);
  assert.deepStrictEqual([r.outcome, r.restored, r.dropped], ['error', false, true]);
  assert.deepStrictEqual(plain(r.restoreLines), RESTORE);
  assert.strictEqual(r.originalName, 'Hilltop');
  assert.strictEqual(r.tempName, 'Hilltop ' + CODE);
  assert.deepStrictEqual(after, [], 'no restore line and no logout on the dropped link');
  assert.strictEqual(records(storage)[0].originalName, 'Hilltop', 'the record stays');
  assert.match(O.outcomeText(r), /^The connection to your companion was lost/);
  assert.match(O.outcomeText(r), /The name still has to be restored/);
}

test('#1864 a drop during `set name <code>` (the line throws): the name still has to be restored, never "nothing changed"', async () => {
  const s = setup({ node: { on: (t) => { if (t === 'set name Hilltop ' + CODE) { s.link.down = true; return { throw: new Error('NetworkError') }; } return null; } } });
  const r = await s.clock.run(O.runVerifiedLink(s.deps));
  assert.deepStrictEqual(lines(s), ['get name', 'set name Hilltop ' + CODE]);
  assert.ok(s.steps.indexOf('restore:failed') >= 0);
  assertDroppedMidRename(r, s.link.after, s.storage);
});

test('#1864 a drop after `set name <code>` went out, no reply (real NodeCli: its next read fails on the dead link): never "nothing changed"', async () => {
  const clock = makeClock(T0), storage = fakeStorage(), adverts = [];
  const link = { down: false, after: [], connected: () => !link.down };
  const comp = frameCompanion(clock, (text) => {
    if (text === 'get name') return { reply: '> Hilltop' };
    // The companion took the line (RESP_CODE_SENT), then the link drops:
    // the node's reply never reaches the browser.
    clock.setTimeout(() => { link.down = true; }, 200);
    return null;
  });
  const transport = {
    onFrame: comp.transport.onFrame,
    send(raw) {
      if (link.down) { link.after.push('frame ' + raw[0]); return Promise.reject(new Error('NetworkError: The device has been lost.')); }
      return comp.transport.send(raw);
    },
  };
  const cli = K.createChannel({ transport, pubkey: NODE, clock });
  const drops = [];
  const r = await clock.run(O.runVerifiedLink({ session: fakeSession(clock, {}, link), cli, api: fakeApi(clock, { adverts }, {}), clock, storage, link,
    node: { pubkey: NODE, role: 'repeater' }, password: PW, onDrop: (info) => drops.push(plain(info)) }));
  cli.dispose();
  assert.deepStrictEqual(comp.state.cli, ['get name', 'set name Hilltop ' + CODE], 'one code line, no reply');
  assert.deepStrictEqual(drops, [{ originalName: 'Hilltop', restoreLines: RESTORE, tempName: 'Hilltop ' + CODE }], 'the recovery is shown at once');
  // NodeCli's own read for the reply (frame 10) is the one thing that met
  // the dead link: no restore line, no advert, no logout.
  assert.deepStrictEqual(link.after, ['frame 10']);
  assertDroppedMidRename(r, [], storage);
});

test('#1864 a drop during the wait: the recovery is reported at once, MeshView is still asked, the proof is said, nothing is sent after', async () => {
  const s = dropInWait({ api: { hearMs: 60000 } }, 10000);
  const r = await s.clock.run(O.runVerifiedLink(s.deps));
  assert.ok(s.dropAt, 'the link dropped');
  assert.strictEqual(s.drops.length, 1, 'onDrop once');
  assert.ok(s.drops[0].at - s.dropAt <= 1000, 'at once: ' + (s.drops[0].at - s.dropAt) + ' ms after the drop');
  assert.deepStrictEqual(s.drops[0].info, { originalName: 'Hilltop', restoreLines: RESTORE, tempName: 'Hilltop ' + CODE });
  assert.ok(statusAfter(s, s.drops[0].at) >= 5, 'MeshView is still asked after the drop');
  assert.deepStrictEqual([r.outcome, r.restored, r.dropped], ['verified', false, true]);
  assert.deepStrictEqual(plain(r.restoreLines), RESTORE);
  assert.strictEqual(r.originalName, 'Hilltop');
  assert.strictEqual(r.tempName, 'Hilltop ' + CODE);
  assert.deepStrictEqual(lines(s), ['get name', 'set name Hilltop ' + CODE, 'advert'], 'no restore line');
  assert.deepStrictEqual(s.link.after, [], 'nothing was tried on the dropped link, not even the logout');
  assert.strictEqual(records(s.storage)[0].originalName, 'Hilltop', 'the record stays');
  assert.match(O.outcomeText(r), /^Verified owner/);
  assert.match(O.outcomeText(r), /connection to your companion was lost/);
  assert.match(O.outcomeText(r), /still has to be restored/);
  assert.ok(s.steps.indexOf('restore:active') < 0, 'the restore never started');
});

test('#1864 a drop during the wait with no proof: the window still runs out, the fallback is offered, nothing is sent', async () => {
  const s = dropInWait({ api: { heard: false } }, 5000);
  const r = await s.clock.run(O.runVerifiedLink(s.deps));
  assert.strictEqual(s.drops.length, 1);
  assert.deepStrictEqual([r.outcome, r.restored, r.dropped], ['not-heard', false, true]);
  assert.deepStrictEqual(plain(r.fallback), { perms: 3, fwLevel: 2 });
  assert.ok(s.clock.now() - s.dropAt >= 170000, 'MeshView was asked until the window ended');
  assert.deepStrictEqual(s.link.after, []);
  assert.match(O.outcomeText(r), /still has to be restored/);
});

test('#1864 a drop after the proof, before the restore: no restore line, verified with the name still to restore', async () => {
  const s = setup();
  const real = s.api.linkStatus;
  s.api.linkStatus = async (id) => { const st = await real(id); if (linkedOf(st)) s.link.down = true; return st; };
  const r = await s.clock.run(O.runVerifiedLink(s.deps));
  assert.deepStrictEqual([r.outcome, r.restored, r.dropped], ['verified', false, true]);
  assert.deepStrictEqual(lines(s), ['get name', 'set name Hilltop ' + CODE, 'advert']);
  assert.deepStrictEqual(s.link.after, [], 'no restore line and no logout on the dropped link');
  assert.deepStrictEqual(plain(r.restoreLines), RESTORE);
  assert.strictEqual(records(s.storage)[0].originalName, 'Hilltop');
  assert.match(O.outcomeText(r), /still has to be restored/);
});

test('#1864 a drop during the restore: it stops at once, the record stays, the lines are given', async () => {
  const s = setup({ node: { on: (t, n) => { if (n === 4) { s.link.down = true; return { throw: new Error('NetworkError') }; } return null; } } });
  const r = await s.clock.run(O.runVerifiedLink(s.deps));
  assert.deepStrictEqual([r.outcome, r.restored, r.dropped], ['verified', false, true]);
  assert.deepStrictEqual(lines(s), ['get name', 'set name Hilltop ' + CODE, 'advert', 'set name Hilltop']);
  assert.deepStrictEqual(s.link.after, [], 'no second attempt, no advert, no logout');
  assert.deepStrictEqual(plain(r.restoreLines), RESTORE);
  assert.strictEqual(records(s.storage)[0].originalName, 'Hilltop');
  assert.ok(s.steps.indexOf('restore:failed') >= 0);
});

test('#1864 Restore now after a new connection works as today; a drop during Restore now stops it', async () => {
  const s = dropInWait({ api: { hearMs: 20000 } }, 5000);
  await s.clock.run(O.runVerifiedLink(s.deps));
  const rec = O.restoreRecord(s.storage, NODE);
  assert.strictEqual(rec.originalName, 'Hilltop');
  // A drop during Restore now: one line, then nothing.
  const d = setup({ storage: s.storage, node: { name: 'Hilltop ' + CODE, on: (t) => { if (t === 'set name Hilltop') { d.link.down = true; return { throw: new Error('NetworkError') }; } return null; } } });
  d.deps.expectedRecord = rec;
  const rd = await d.clock.run(O.restoreNow(d.deps));
  assert.deepStrictEqual([rd.outcome, rd.restored], ['restore-failed', false]);
  assert.deepStrictEqual(lines(d), ['set name Hilltop']);
  assert.deepStrictEqual(d.link.after, [], 'no second attempt and no logout after the drop');
  assert.ok(O.restoreRecord(s.storage, NODE), 'the record stays');
  // A new connection: Restore now as today.
  const n = setup({ storage: s.storage, node: { name: 'Hilltop ' + CODE } });
  n.deps.expectedRecord = O.restoreRecord(s.storage, NODE);
  const rn = await n.clock.run(O.restoreNow(n.deps));
  assert.deepStrictEqual([rn.outcome, rn.restored], ['restored', true]);
  assert.deepStrictEqual(lines(n), ['set name Hilltop', 'get name', 'advert']);
  assert.strictEqual(n.node.name, 'Hilltop');
  assert.deepStrictEqual(records(s.storage), []);
});

test('#1864 the record after a drop keeps its rules: another tab\'s dismissal is undone, a newer record is never replaced, a reload finds it', async () => {
  // Another tab dismisses the record during the wait (after the drop).
  const a = dropInWait({ api: { hearMs: 30000 } }, 5000);
  let before = null;
  a.deps.onDrop = () => { before = records(a.storage)[0]; O.dismissRestoreRecord(a.storage, NODE, before); };
  await a.clock.run(O.runVerifiedLink(a.deps));
  assert.deepStrictEqual(records(a.storage), [before], 'the exact record is back');
  // Another tab wrote a newer record for the node: never replaced.
  const b = dropInWait({ api: { hearMs: 30000 } }, 5000);
  const newer = { pubkey: NODE, originalName: 'Other name', startedAt: T0 + 9, attemptId: 'cd'.repeat(16) };
  b.deps.onDrop = () => { b.storage.setItem(KEY, JSON.stringify([newer])); };
  await b.clock.run(O.runVerifiedLink(b.deps));
  assert.deepStrictEqual(records(b.storage), [newer]);
  // A reload: a fresh page reads the same record.
  const fresh = load().AccountOneClick;
  assert.deepStrictEqual(plain(fresh.restoreRecords(a.storage)), [before]);
});

test('#1864 a link without connected() never counts as dropped: the flow is as before', async () => {
  const s = setup();
  s.deps.link = { kind: 'serial' };
  const r = await s.clock.run(O.runVerifiedLink(s.deps));
  assert.deepStrictEqual([r.outcome, r.restored, r.dropped], ['verified', true, undefined]);
  assert.deepStrictEqual(lines(s), HAPPY);
});

test('#1864 words: a verified link whose name is not back says so, also without a drop', () => {
  assert.match(O.outcomeText({ outcome: 'verified', restored: false }), /^Verified owner.*The name still has to be restored/);
  assert.doesNotMatch(O.outcomeText({ outcome: 'verified', restored: false }), /connection/);
  assert.strictEqual(O.outcomeText({ outcome: 'verified', restored: true }), 'Verified owner. MeshView heard the signed advert.');
  assert.match(O.outcomeText({ outcome: 'error', message: 'x', dropped: true, restored: false }), /^The connection to your companion was lost \(x\)\. .*still has to be restored/);
});

// ── 8. Through the real NodeCli channel (review N1 on PR #1210) ─────────

const enc = new TextEncoder();
const dec = new TextDecoder();
function le32(n) { return [n & 255, (n >>> 8) & 255, (n >>> 16) & 255, (n >>> 24) & 255]; }
// A companion for frames 2 and 10 (companion_radio/MyMesh.cpp:1121-1165,
// :427-460, :1406-1414): RESP_CODE_SENT, the node's reply queued with a
// 0x83 tickle, CMD_SYNC_NEXT_MESSAGE pops it. node(text, n) → { reply,
// afterMs } or null.
function frameCompanion(clock, node) {
  const cbs = new Set();
  const q = [];
  const state = { cli: [] };
  const emit = (f, ms) => clock.setTimeout(() => cbs.forEach((cb) => cb(Uint8Array.from(f))), ms || 1);
  return {
    state,
    transport: {
      onFrame(cb) { cbs.add(cb); return () => cbs.delete(cb); },
      async send(raw) {
        const f = Uint8Array.from(raw);
        if (f[0] === 2) {
          const text = dec.decode(f.slice(13));
          state.cli.push(text);
          emit([6, 1, 0, 0, 0, 0, ...le32(2000)]);
          const act = node(text, state.cli.length);
          if (act) {
            const ts = Math.floor(clock.now() / 1000); // Generated at the node, before any delivery delay.
            clock.setTimeout(() => {
              q.push(Uint8Array.from([16, 0x14, 0, 0, ...NODE_PRE, 0xff, 1, ...le32(ts), ...enc.encode(act.reply)]));
              cbs.forEach((cb) => cb(Uint8Array.from([0x83])));
            }, act.afterMs || 1500);
          }
        } else if (f[0] === 10) {
          const top = q.shift();
          emit(top ? Array.from(top) : [10]);
        }
      },
    },
  };
}

test('F1 delayed original read cannot prove restoration after all restore writes and fresh reads are lost', async () => {
  const clock = makeClock(T0), storage = fakeStorage(), adverts = [];
  let name = 'Hilltop';
  const comp = frameCompanion(clock, (text, n) => {
    if (text === 'get name') return n > 2 ? null : { reply: '> ' + name, afterMs: n === 1 ? 30000 : 1500 };
    if (text === 'set name Hilltop') return null;
    if (text === 'advert') { adverts.push({ at: clock.now(), name }); return { reply: 'OK - Advert sent' }; }
    name = text.slice(9);
    return { reply: 'OK' };
  });
  const cli = K.createChannel({ transport: comp.transport, pubkey: NODE, clock });
  const r = await clock.run(O.runVerifiedLink({ session: fakeSession(clock), cli, api: fakeApi(clock, { adverts }, {}),
    clock, storage, node: { pubkey: NODE, role: 'room' }, password: PW }));
  cli.dispose();
  assert.strictEqual(name, 'Hilltop ' + CODE);
  assert.deepStrictEqual([r.outcome, r.restored, adverts.length], ['verified', false, 1]);
  assert.strictEqual(records(storage)[0].originalName, 'Hilltop');
  assert.deepStrictEqual(plain(r.restoreLines), ['set name Hilltop', 'advert']);
});

test('F1 a late OK and a stale, equal or undated name reply never confirm a restore', async () => {
  for (const ts of [undefined, 0, 9, 10]) {
    const s = setup({ node: { on: (t, n) => {
      if (n <= 3) return null;
      return t === 'get name' ? { ok: true, name: 'Hilltop', ts: ts && T0S + ts } : { ok: true, reply: 'OK', ts: T0S + 10 };
    } } });
    const r = await s.clock.run(O.runVerifiedLink(s.deps));
    assert.strictEqual(r.restored, false);
    assert.strictEqual(records(s.storage)[0].originalName, 'Hilltop');
    assert.strictEqual(lines(s).filter(line => line === 'advert').length, 1);
  }
});

test('real channel: the full flow restores the name; a late "OK" to the code rename is not taken as the restore', async () => {
  const clock = makeClock(T0);
  let name = 'Hilltop';
  const adverts = [];
  let lateOk = true;
  const comp = frameCompanion(clock, (text, n) => {
    if (text === 'get name') return { reply: '> ' + name };
    if (text.indexOf('set name ') === 0) {
      const x = text.slice(9);
      // The first restore line is lost on the way, but the code rename's
      // "OK" was held up and arrives during it (review N1).
      if (x === 'Hilltop' && lateOk) { lateOk = false; return { reply: 'OK', afterMs: 2500 }; }
      name = x;
      return { reply: 'OK' };
    }
    if (text === 'advert') { adverts.push({ at: clock.now(), name }); return { reply: 'OK - Advert sent' }; }
    return null;
  });
  const cli = K.createChannel({ transport: comp.transport, pubkey: NODE, clock });
  const node = { adverts };
  const api = fakeApi(clock, node, {});
  const session = fakeSession(clock);
  const r = await clock.run(O.runVerifiedLink({ session, cli, api, clock, storage: fakeStorage(), node: { pubkey: NODE, name: 'Hilltop', role: 'room' }, password: PW }));
  assert.deepStrictEqual([r.outcome, r.restored], ['verified', true]);
  assert.strictEqual(name, 'Hilltop');
  assert.deepStrictEqual(comp.state.cli, ['get name', 'set name Hilltop ' + CODE, 'advert', 'set name Hilltop', 'get name', 'set name Hilltop', 'get name', 'advert']);
  cli.dispose();
});

// ── 9. Static ───────────────────────────────────────────────────────────

test('static: account-oneclick.js builds no HTML, writes no raw frames, and touches storage only for the restore record', () => {
  const src = fs.readFileSync(path.join(__dirname, 'public', 'account-oneclick.js'), 'utf8');
  const code = src.replace(/^\s*\/\/.*$/gm, '');
  assert.ok(!/innerHTML|insertAdjacentHTML|outerHTML|document\.write/.test(code));
  assert.ok(!/CMD_SEND_TXT_MSG|CMD_SYNC_NEXT_MESSAGE|encodeCli|\.send\(/.test(code), 'CLI lines go through the NodeCli channel only');
  assert.ok(!/sessionStorage|indexedDB/.test(code));
  assert.strictEqual((code.match(/localStorage/g) || []).length, 1, 'one storage seam');
  assert.ok(code.indexOf("'" + KEY + "'") >= 0);
  const html = fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8');
  assert.ok(html.indexOf('node-cli.js') > html.indexOf('node-login.js') && html.indexOf('node-cli.js') < html.indexOf('account-oneclick.js'));
});

(async () => {
  for (const t of queue) {
    try { await t.fn(); passed++; console.log('  ✓ ' + t.name); }
    catch (e) { failed++; console.error('  ✗ ' + t.name + ': ' + (e && e.stack || e)); }
  }
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})();
