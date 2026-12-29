/**
 * #1018 M2b — unit tests for the one-click link (owner decision 2026-12-02:
 * a successful ADMIN login to the node is the proof, self-reported):
 * public/node-login.js (the companion clock, the admin login and the logout
 * over a companion radio) and public/account-oneclick.js (the flow: refuse
 * a blank or factory password → set the companion's clock when it is behind
 * → admin login → logout → POST /api/account/admin-login-links → wait for
 * the ingestor), loaded into a vm context with #1070's real
 * companion-link.js and driven against tests/fake-companion.js (which
 * follows the firmware for these frames) on a virtual clock.
 *
 *   1. the frame codec and the allowlist (only frames 5, 6, 26, 29: no CLI
 *      line, no message sync, no radio setting);
 *   2. the clock and the node's replay protection: the owner's second
 *      attempt ("no answer" right after a run that had logged in) is
 *      reproduced in the fake and fixed by setClock;
 *   3. login: admin, guest, a room's read-only guest, a legacy node, no
 *      answer (3 attempts, clamp(est+3 s, 5 s, 20 s)), LOGIN_FAIL, not a
 *      contact, a lost answer, a late answer, a busy mesh;
 *   4. the flow: linked; a blank or factory password refused before
 *      anything is sent; no answer and guest never ask MeshView; the
 *      server's refusals; the write not confirmed; a link that drops at the
 *      logout; the long-password warning;
 *   5. containment: the password never reaches the API or the result;
 *   6. the M1b seam: the real companion-link.js over Web Serial and Web
 *      Bluetooth;
 *   7. static checks: no HTML strings, theme variables, no storage.
 *
 * Usage: node test-1018-m2b-oneclick.js
 */
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');
const FakeCompanion = require('./tests/fake-companion');

let passed = 0, failed = 0;
const queue = [];
function test(name, fn) { queue.push({ name, fn }); }

// load: #1070's REAL companion-link.js, account-links.js, node-login.js and
// account-oneclick.js in one context, as index.html loads them; navigator
// and isSecureContext are set per test.
function load() {
  const ctx = { console, Date, JSON, Math, Promise, Uint8Array, DataView, TextEncoder, TextDecoder, Error, TypeError, Object, Array, String, Number, RegExp, isFinite,
    setTimeout, clearTimeout, navigator: {}, isSecureContext: true };
  ctx.window = ctx;
  vm.createContext(ctx);
  for (const f of ['companion-link.js', 'account-links.js', 'node-login.js', 'account-oneclick.js']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, 'public', f), 'utf8'), ctx, { filename: f });
  }
  return ctx;
}
const ctx = load();
const N = ctx.NodeLogin;
const O = ctx.AccountOneClick;
const CL = ctx.CompanionLink;

const NODE = '1a2b3c4d5e6f' + '77'.repeat(26);
const OTHER = 'aabbccddeeff' + '11'.repeat(26);
const PW = 'Hill-top-91';
const T0 = Date.UTC(2026, 11, 2, 12, 0, 0);
const T0S = Math.floor(T0 / 1000);
const RID = 'abcdef0123456789';

// A virtual clock: run() lets microtasks settle, then jumps to the next timer.
function makeClock(start) {
  let now = start, seq = 0;
  const timers = [];
  const clock = {
    now: () => now,
    setTimeout(fn, ms) { const t = { at: now + Math.max(0, ms || 0), fn, id: ++seq }; timers.push(t); return t.id; },
    clearTimeout(id) { const i = timers.findIndex((t) => t.id === id); if (i >= 0) timers.splice(i, 1); },
    async run(promise) {
      let done = false, val, err;
      promise.then((v) => { done = true; val = v; }, (e) => { done = true; err = e; });
      for (let guard = 0; guard < 200000; guard++) {
        for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
        if (done) break;
        if (!timers.length) throw new Error('nothing left to run, the promise never settled');
        timers.sort((a, b) => a.at - b.at || a.id - b.id);
        const t = timers.shift();
        now = Math.max(now, t.at);
        t.fn();
      }
      if (err) throw err;
      return val;
    },
    advance(ms) { now += ms; },
  };
  return clock;
}

function u32le(b, i) { return (b[i] | (b[i + 1] << 8) | (b[i + 2] << 16) | (b[i + 3] << 24)) >>> 0; }
function codes(fake) { return fake.state.sent.map((s) => s.code); }
function wait(clock, ms) { return clock.run(new Promise((r) => clock.setTimeout(r, ms))); }

// setup builds a fake companion, a session and the flow's dependencies.
// opts.post(body) → the 202 or a rejection; opts.applied(id) → the write's
// last status.
function setup(o) {
  const opts = o || {};
  const clock = opts.clock || makeClock(T0);
  const fake = opts.fakeObj || FakeCompanion.create(Object.assign({ clock, nodeKey: NODE, adminPassword: PW }, opts.fake || {}));
  const link = opts.link ? opts.link(fake, clock) : fake.transport;
  const logs = [];
  const session = N.createSession({ transport: link, pubkey: NODE, clock, onLog: (t) => logs.push(t) });
  const api = {
    posted: [], waited: [],
    linkAdminLogin(...args) {
      api.posted.push(JSON.parse(JSON.stringify(args)));
      if (opts.post) return opts.post(args);
      return Promise.resolve({ requestId: RID });
    },
    waitApplied(id) {
      api.waited.push(id);
      return Promise.resolve(opts.applied ? opts.applied(id) : { status: 'done' });
    },
  };
  const steps = [], warns = [];
  const deps = {
    session, api,
    node: { pubkey: NODE, name: 'Hilltop', role: opts.role || 'repeater' },
    password: opts.password == null ? PW : opts.password,
    onStep: (id, st) => steps.push({ id, st, at: clock.now() }),
    onWarn: (kind) => warns.push(kind),
  };
  return { clock, fake, link, session, api, steps, warns, deps, logs };
}
function stepSeq(s) { return s.steps.map((x) => x.id + ':' + x.st); }

console.log('\n=== #1018 M2b one-click link (node-login.js, account-oneclick.js) ===\n');

// ── 1. Codec and allowlist ──────────────────────────────────────────────

test('codec: get-time, set-time, login and logout frames, byte for byte', () => {
  assert.deepStrictEqual(Array.from(N.encodeGetTime()), [5]);
  assert.deepStrictEqual(Array.from(N.encodeSetTime(0x6a2b3c4d)), [6, 0x4d, 0x3c, 0x2b, 0x6a]);
  const login = N.encodeLogin(NODE.toUpperCase(), 'pw');
  assert.strictEqual(login.length, 35);
  assert.strictEqual(login[0], 26);
  assert.deepStrictEqual(Array.from(login.slice(1, 7)), [0x1a, 0x2b, 0x3c, 0x4d, 0x5e, 0x6f]);
  assert.deepStrictEqual(Array.from(login.slice(33)), [0x70, 0x77]);
  const out = N.encodeLogout(NODE);
  assert.strictEqual(out.length, 33);
  assert.strictEqual(out[0], 29);
  assert.throws(() => N.encodeLogin('zz', 'x'), /64 hex/);
});

test('codec: SENT, and LOGIN_SUCCESS: admin only with is_admin 1 AND the admin role in perms', () => {
  const pre = [0x1a, 0x2b, 0x3c, 0x4d, 0x5e, 0x6f];
  assert.deepStrictEqual(JSON.parse(JSON.stringify(N.parseSent(new Uint8Array([6, 0, 1, 2, 3, 4, 0x88, 0x13, 0, 0])))), { flood: false, tag: 0x04030201, estTimeoutMs: 5000 });
  assert.strictEqual(N.parseSent(new Uint8Array([6, 0, 1])), null);
  const push = (isAdmin, perms) => N.parseLoginPush(new Uint8Array([0x85, isAdmin, ...pre, 1, 2, 3, 4, perms, 2]));
  const a = push(1, 3);
  assert.strictEqual(a.ok, true); assert.strictEqual(a.isAdmin, true); assert.strictEqual(a.perms, 3); assert.strictEqual(a.fwLevel, 2);
  assert.strictEqual(a.prefix, NODE.slice(0, 12));
  assert.strictEqual(push(1, 0x83).isAdmin, true, 'other ACL bits above the role');
  assert.strictEqual(push(1, 2).isAdmin, false, 'read-write is not admin');
  assert.strictEqual(push(0, 3).isAdmin, false, 'is_admin 0');
  assert.strictEqual(push(2, 0).isAdmin, false, 'a room\'s read-only guest says 2 (simple_room_server/MyMesh.cpp:387)');
  const legacy = N.parseLoginPush(new Uint8Array([0x85, 0, ...pre]));
  assert.strictEqual(legacy.isAdmin, false); assert.strictEqual(legacy.perms, null);
  assert.strictEqual(N.parseLoginPush(new Uint8Array([0x86, 0, ...pre])).ok, false);
  assert.strictEqual(N.parseLoginPush(new Uint8Array([0x83])), null);
});

test('allowlist: only frames 5, 6, 26 and 29; a CLI line or a message sync throws before it reaches the transport', async () => {
  assert.deepStrictEqual(Array.from(N.ALLOWED_FRAME_CODES), [5, 6, 26, 29]);
  const s = setup();
  for (const code of [2, 3, 10, 11, 7, 14]) {
    await assert.rejects(s.session.request(new Uint8Array([code, 0, 0]), [0]), /Frame not allowed/);
  }
  assert.deepStrictEqual(codes(s.fake), [], 'nothing was written');
});

test('password: blank and the factory "password" are refused; the firmware compares exactly (strcmp)', () => {
  assert.strictEqual(N.passwordRefusal(''), 'empty-password');
  assert.strictEqual(N.passwordRefusal(null), 'empty-password');
  assert.strictEqual(N.passwordRefusal('password'), 'default-password');
  assert.strictEqual(N.DEFAULT_PASSWORD, 'password');
  for (const ok of ['Password', 'password1', ' password', PW]) assert.strictEqual(N.passwordRefusal(ok), '', ok);
});

// ── 2. The clock, and the node's replay protection ──────────────────────

test('clock: a companion behind the browser is set to the browser\'s time (GET, then SET); one ahead or level is left alone', async () => {
  const behind = setup({ fake: { companionAheadS: -3600 } });
  const r = await behind.clock.run(behind.session.setClock());
  assert.strictEqual(r.set, true);
  assert.strictEqual(r.companionS, T0S - 3600);
  assert.deepStrictEqual(codes(behind.fake), [5, 6]);
  assert.deepStrictEqual(behind.fake.state.clockSets.map((x) => [x.secs, x.ok]), [[T0S, true]]);
  assert.strictEqual(behind.fake.companionTime(), Math.floor(behind.clock.now() / 1000));
  assert.strictEqual(N.CLOCK_SLACK_S, 2);
  for (const ahead of [-2, -1, 0, 3600]) {
    const s = setup({ fake: { companionAheadS: ahead } });
    const r2 = await s.clock.run(s.session.setClock());
    assert.strictEqual(r2.set, false, 'ahead ' + ahead);
    assert.deepStrictEqual(codes(s.fake), [5], 'never set back, nor for a second or two: ahead ' + ahead);
  }
  const three = setup({ fake: { companionAheadS: -3 } });
  assert.strictEqual((await three.clock.run(three.session.setClock())).set, true, '3 s behind is set');
});

test('clock: no answer to GET_DEVICE_TIME, or a refused SET, still lets the login go ahead', async () => {
  const silent = setup({ fake: { companionAheadS: -60, answerDelayMs: { 5: 10000 } } });
  const r = await silent.clock.run(silent.session.setClock());
  assert.strictEqual(r.set, false);
  assert.strictEqual(r.companionS, null);
  assert.deepStrictEqual(codes(silent.fake), [5], 'no SET without the companion\'s time');
  const refused = setup({ fake: { companionAheadS: -60 } });
  // The companion's clock jumps past the browser's between GET and SET.
  refused.fake.transport.send = ((send) => (f) => { if (f[0] === 6) refused.fake.state.clockSets.push({ forced: true }); return f[0] === 6 ? send(N.encodeSetTime(0)) : send(f); })(refused.fake.transport.send);
  const r2 = await refused.clock.run(refused.session.setClock());
  assert.strictEqual(r2.set, false, 'an ERR answer is not a set clock');
  const run = await refused.clock.run(O.runLink(refused.deps));
  assert.strictEqual(run.outcome, 'linked', JSON.stringify(run));
});

// A companion without an RTC chip restarts its clock at 15 May 2024 at every
// boot (VolatileRTCClock), and a USB companion with an auto-reset circuit
// boots when the port opens: a login made soon after the boot carries a
// timestamp that is not after the previous run's, and the node drops it as
// a replay without a word (simple_repeater/MyMesh.cpp:114-117). The fake
// follows that; the session WITHOUT setClock shows it on the first attempt.
test('replay: a companion that restarts its clock at connect — the next run\'s first login is dropped by the node as a replay', async () => {
  const clock = makeClock(T0);
  const fake = FakeCompanion.create({ clock, nodeKey: NODE, adminPassword: PW, rtcS: FakeCompanion.VOLATILE_RTC_BOOT, rebootOnConnect: true });
  const once = async (afterBootMs) => {
    await clock.run(fake.transport.connect());
    if (afterBootMs) await wait(clock, afterBootMs);
    const s = N.createSession({ transport: fake.transport, pubkey: NODE, clock });
    const r = await clock.run(s.login(PW));
    await clock.run(s.logout());
    s.dispose();
    await clock.run(fake.transport.close());
    return r;
  };
  assert.strictEqual((await once(20000)).isAdmin, true, 'the first run logs in 20 s after its boot');
  await wait(clock, 30000);
  const second = await once(0);
  assert.deepStrictEqual(fake.state.logins.slice(1).map((l) => l.why), ['replay', 'replay', 'replay'], 'every attempt of the next run is dropped');
  assert.strictEqual(second.reason, 'no-answer', 'the page can only say "wrong password, or out of reach"');
});

test('replay fixed: full runs on a companion that restarts its clock at every connect all link at the first attempt (setClock first)', async () => {
  const clock = makeClock(T0);
  const fake = FakeCompanion.create({ clock, nodeKey: NODE, adminPassword: PW, rtcS: FakeCompanion.VOLATILE_RTC_BOOT, rebootOnConnect: true });
  // A run takes a tap, the picker and the password: seconds apart at least.
  for (const gap of [20000, 2000, 60000]) {
    await clock.run(fake.transport.connect());
    const s = setup({ clock, fakeObj: fake });
    const r = await clock.run(O.runLink(s.deps));
    assert.strictEqual(r.outcome, 'linked', 'gap ' + gap + ': ' + JSON.stringify(r));
    s.session.dispose();
    await clock.run(fake.transport.close());
    await wait(clock, gap);
  }
  assert.deepStrictEqual(fake.state.logins.map((l) => l.answered), [true, true, true], JSON.stringify(fake.state.logins));
  assert.deepStrictEqual(fake.state.clockSets.map((x) => x.ok), [true, true, true], 'the clock was set after every boot');
});

// The other way to the same silence: the node kept a timestamp from this
// companion that is ahead of the companion's clock now (the app set it
// earlier and the companion lost it, or a CLI line stamped with the
// browser's time by the page before this round did it).
test('replay: a node that kept a later timestamp than the companion\'s clock — without setClock no answer; the flow links', async () => {
  const clock = makeClock(T0);
  const opts = { clock, nodeKey: NODE, adminPassword: PW, companionAheadS: -3600, nodeLastTs: T0S - 10 };
  const bare = FakeCompanion.create(opts);
  const s0 = N.createSession({ transport: bare.transport, pubkey: NODE, clock });
  const r0 = await clock.run(s0.login(PW));
  assert.strictEqual(r0.reason, 'no-answer');
  assert.ok(bare.state.logins.every((l) => l.why === 'replay'));
  const s = setup({ clock, fake: opts });
  const r = await clock.run(O.runLink(s.deps));
  assert.strictEqual(r.outcome, 'linked', JSON.stringify(r));
  assert.deepStrictEqual(codes(s.fake), [5, 6, 26, 29]);
});

test('replay: the page stamps nothing itself — every timestamp the node sees is the companion\'s, strictly increasing', async () => {
  const s = setup({ fake: { answerLost: 2 } });
  const r = await s.clock.run(O.runLink(s.deps));
  assert.strictEqual(r.outcome, 'linked');
  const ts = s.fake.state.logins.map((l) => l.ts);
  assert.strictEqual(ts.length, 3);
  assert.ok(ts[0] < ts[1] && ts[1] < ts[2], 'ts ' + ts);
  assert.ok(s.fake.state.sent.every((x) => x.code !== 2), 'no text frame, so no page-made timestamp');
});

// ── 3. Login ────────────────────────────────────────────────────────────

test('login: the admin password logs in as admin with perms 3 and fw level 2', async () => {
  const s = setup();
  const r = await s.clock.run(s.session.login(PW));
  assert.deepStrictEqual(JSON.parse(JSON.stringify(r)), { ok: true, isAdmin: true, perms: 3, fwLevel: 2 });
  assert.deepStrictEqual(s.fake.state.loginPasswords, [PW]);
});

test('login: a guest password, a room\'s read-only guest and a legacy node are not admin', async () => {
  const g = setup({ fake: { guestPassword: 'guest1' } });
  const rg = await g.clock.run(g.session.login('guest1'));
  assert.strictEqual(rg.ok, true); assert.strictEqual(rg.isAdmin, false);
  const room = setup({ fake: { role: 'room', allowReadOnly: true } });
  const rr = await room.clock.run(room.session.login('anything'));
  assert.strictEqual(rr.ok, true); assert.strictEqual(rr.isAdmin, false);
  const legacy = setup({ fake: { loginReply: 'legacy' } });
  const rl = await legacy.clock.run(legacy.session.login(PW));
  assert.strictEqual(rl.ok, true); assert.strictEqual(rl.isAdmin, false); assert.strictEqual(rl.perms, null);
});

test('login: a wrong password gets no answer → 3 attempts, each window clamp(est+3 s, 5 s, 20 s), then "no-answer"', async () => {
  for (const [est, win] of [[400, 5000], [6000, 9000], [40000, 20000]]) {
    const s = setup({ fake: { estMs: est } });
    const t0 = s.clock.now();
    const r = await s.clock.run(s.session.login('wrong'));
    assert.strictEqual(r.reason, 'no-answer');
    const at = s.fake.state.sent.filter((x) => x.code === 26).map((x) => x.at - t0);
    assert.strictEqual(at.length, 3);
    assert.ok(at[1] - at[0] >= win && at[1] - at[0] < win + 200, 'est ' + est + ': ' + at);
    assert.ok(s.fake.state.logins.every((l) => l.why === 'password'));
  }
  assert.strictEqual(N.loginWindowMs(0), 5000);
  assert.strictEqual(N.loginWindowMs(17000), 20000);
});

test('login: LOGIN_FAIL → "fail" at once; not a contact → "not-contact" without retrying; a silent companion → "silent"', async () => {
  const f = setup({ fake: { loginReply: 'fail' } });
  assert.strictEqual((await f.clock.run(f.session.login(PW))).reason, 'fail');
  assert.strictEqual(codes(f.fake).filter((c) => c === 26).length, 1);
  const n = setup({ fake: { contact: false } });
  assert.strictEqual((await n.clock.run(n.session.login(PW))).reason, 'not-contact');
  assert.strictEqual(codes(n.fake).filter((c) => c === 26).length, 1);
  const q = setup({ fake: { answerDelayMs: { 26: 60000 } } });
  assert.strictEqual((await q.clock.run(q.session.login(PW))).reason, 'silent');
});

test('login: the companion refuses the login (ERR, not NOT_FOUND) → no retry; the flow says what the code means, never "connection lost"', async () => {
  const s = setup({ fake: { loginErrors: [3] } });
  const r = await s.clock.run(s.session.login(PW));
  assert.strictEqual(r.reason, 'companion-refused');
  assert.strictEqual(r.code, 3);
  assert.strictEqual(codes(s.fake).filter((c) => c === 26).length, 1);
  for (const [code, re] of [[3, /no room to send/], [1, /firmware does not support/], [4, /refused the login \(error code 4\)/]]) {
    const f = setup({ fake: { loginErrors: [code] } });
    const res = await f.clock.run(O.runLink(f.deps));
    assert.deepStrictEqual(JSON.parse(JSON.stringify(res)), { outcome: 'companion-refused', code });
    assert.deepStrictEqual(f.api.posted, [], 'MeshView never asked');
    const t = O.outcomeText(res);
    assert.ok(re.test(t) && !/connection to your companion was lost/.test(t), t);
  }
});

test('login: an answer lost once → the second attempt (a new login, a new timestamp) logs in', async () => {
  const s = setup({ fake: { answerLost: 1 } });
  const r = await s.clock.run(s.session.login(PW));
  assert.strictEqual(r.isAdmin, true);
  assert.strictEqual(s.fake.state.logins.length, 2);
});

test('login: a late answer to attempt 1 that comes during attempt 2 logs in (the companion pushes one answer per login)', async () => {
  const s = setup({ fake: { loginAnswerMs: 6000 } });
  const r = await s.clock.run(s.session.login(PW));
  assert.strictEqual(r.isAdmin, true);
  assert.strictEqual(codes(s.fake).filter((c) => c === 26).length, 2);
});

test('login: another node\'s answer, or one that came before the attempt, is not this login\'s', async () => {
  const s = setup({ fake: { loginReply: 'none' } });
  const other = [0x85, 1, ...Buffer.from(OTHER.slice(0, 12), 'hex'), 1, 2, 3, 4, 3, 2];
  s.fake.emit(other, 0);
  s.fake.emit([0x85, 1, ...Buffer.from(NODE.slice(0, 12), 'hex'), 1, 2, 3, 4, 3, 2], 0);
  await wait(s.clock, 10);
  const r = await s.clock.run(s.session.login(PW));
  assert.strictEqual(r.reason, 'no-answer', 'a stale answer was taken: ' + JSON.stringify(r));
});

test('login: a busy mesh (RX log and message-waiting pushes) changes nothing; the page never syncs messages', async () => {
  const s = setup({ fake: { noise: true } });
  const r = await s.clock.run(O.runLink(s.deps));
  assert.strictEqual(r.outcome, 'linked');
  assert.deepStrictEqual(codes(s.fake), [5, 26, 29]);
});

test('login: the password is dropped once its frame is built; the frame is zeroed when the login ends', async () => {
  const s = setup();
  const frames = [];
  const send = s.fake.transport.send;
  s.fake.transport.send = (f) => { frames.push(f); return send(new Uint8Array(f)); };
  await s.clock.run(s.session.login(PW));
  const login = frames[s.fake.state.sent.findIndex((x) => x.code === 26)];
  assert.strictEqual(login.length, 33 + PW.length);
  assert.ok(login.every((b) => b === 0), 'the login frame was zeroed');
});

test('logout: CMD_LOGOUT with the node key; the node is not told (its client table keeps the timestamp)', async () => {
  const s = setup();
  await s.clock.run(s.session.login(PW));
  const last = s.fake.state.lastTs;
  assert.strictEqual(await s.clock.run(s.session.logout()), true);
  const f = s.fake.state.sent.find((x) => x.code === 29);
  assert.strictEqual(Buffer.from(f.bytes.slice(1)).toString('hex'), NODE);
  assert.strictEqual(s.fake.state.lastTs, last);
});

// ── 4. The flow ─────────────────────────────────────────────────────────

test('flow: linked — clock, admin login, logout, then ONE POST {pubkey, perms, fwLevel} and the wait for it', async () => {
  const s = setup();
  const r = await s.clock.run(O.runLink(s.deps));
  assert.deepStrictEqual(JSON.parse(JSON.stringify(r)), { outcome: 'linked' });
  assert.deepStrictEqual(stepSeq(s), ['login:active', 'login:done', 'logout:active', 'logout:done', 'link:active', 'link:done']);
  assert.deepStrictEqual(s.api.posted, [[NODE, 3, 2]]);
  assert.deepStrictEqual(s.api.waited, [RID]);
  assert.deepStrictEqual(codes(s.fake), [5, 26, 29]);
  const logoutAt = s.fake.state.sent.find((x) => x.code === 29).at;
  assert.ok(s.steps.find((x) => x.id === 'link').at >= logoutAt, 'the link is asked for after the logout');
  assert.ok(/self-reported/.test(O.outcomeText(r)));
});

test('flow: a blank or the factory password is refused before anything is sent, and the caller\'s reference is dropped', async () => {
  for (const pw of ['', 'password']) {
    const s = setup({ password: pw, fake: { adminPassword: pw } });
    const r = await s.clock.run(O.runLink(s.deps));
    assert.strictEqual(r.outcome, pw ? 'default-password' : 'empty-password');
    assert.deepStrictEqual(codes(s.fake), [], 'nothing reached the companion');
    assert.deepStrictEqual(s.api.posted, []);
    assert.deepStrictEqual(s.steps, []);
    assert.strictEqual(s.deps.password, null);
    assert.ok(/^Change the node’s admin password first\./.test(O.outcomeText(r)), O.outcomeText(r));
  }
});

test('flow: no answer → "wrong password, or out of reach", no logout needed, MeshView never asked', async () => {
  const s = setup({ password: 'wrong-one' });
  const r = await s.clock.run(O.runLink(s.deps));
  assert.strictEqual(r.outcome, 'no-answer');
  assert.deepStrictEqual(stepSeq(s), ['login:active', 'login:failed']);
  assert.deepStrictEqual(s.api.posted, []);
  assert.ok(!codes(s.fake).includes(29));
  assert.ok(/wrong password, or the node is out of reach/.test(O.outcomeText(r)));
});

test('flow: a guest login logs out and stops; MeshView never asked', async () => {
  const s = setup({ password: 'guest1', fake: { guestPassword: 'guest1' } });
  const r = await s.clock.run(O.runLink(s.deps));
  assert.strictEqual(r.outcome, 'guest');
  assert.deepStrictEqual(stepSeq(s), ['login:active', 'login:failed', 'logout:active', 'logout:done']);
  assert.deepStrictEqual(s.api.posted, []);
  assert.ok(codes(s.fake).includes(29));
});

test('flow: MeshView refuses the request (404, 409 with its reason, 429) → said so, after the logout', async () => {
  const cases = [
    [404, 'Not found', /has not heard this node/],
    [409, 'this node already has the maximum number of owners', /maximum number of owners/],
    [429, 'too many', /Too many links/],
    [503, 'x', /not available right now/],
  ];
  for (const [status, msg, re] of cases) {
    const s = setup({ post: () => Promise.reject(Object.assign(new Error(msg), { status })) });
    const r = await s.clock.run(O.runLink(s.deps));
    assert.strictEqual(r.outcome, 'link-error');
    assert.ok(re.test(r.message), status + ': ' + r.message);
    assert.ok(/^You logged in as admin, but MeshView did not link the node: /.test(O.outcomeText(r)));
    assert.deepStrictEqual(stepSeq(s).slice(-2), ['link:active', 'link:failed']);
    assert.deepStrictEqual(s.api.waited, []);
  }
});

test('flow: the ingestor refuses the write (its reason shown), or it is not confirmed in time', async () => {
  const refused = setup({ applied: () => ({ status: 'error', error: 'this node has had too many new owners today, please try again tomorrow' }) });
  const r = await refused.clock.run(O.runLink(refused.deps));
  assert.strictEqual(r.outcome, 'link-refused');
  assert.ok(/too many new owners today/.test(O.outcomeText(r)));
  for (const st of [{ status: 'timeout' }, null, { status: 'gone' }]) {
    const s = setup({ applied: () => st });
    const r2 = await s.clock.run(O.runLink(s.deps));
    assert.strictEqual(r2.outcome, 'link-unconfirmed', JSON.stringify(st));
    assert.deepStrictEqual(stepSeq(s).slice(-1), ['link:failed']);
  }
});

test('flow: the link drops at the logout → the logout step fails, the admin login still links the node', async () => {
  const s = setup({ fake: { dieOn: 29 } });
  const r = await s.clock.run(O.runLink(s.deps));
  assert.strictEqual(r.outcome, 'linked', JSON.stringify(r));
  assert.ok(stepSeq(s).includes('logout:failed'));
});

test('flow: the link drops before the login → "error", MeshView never asked', async () => {
  const s = setup({ fake: { dieOn: 5 } });
  const r = await s.clock.run(O.runLink(s.deps));
  assert.strictEqual(r.outcome, 'error');
  assert.deepStrictEqual(s.api.posted, []);
  assert.ok(/connection to your companion was lost/.test(O.outcomeText(r)));
});

test('warning: a password over 15 bytes (UTF-8) — only the first 15 are sent, and the run warns', async () => {
  assert.strictEqual(N.passwordWarning('x'.repeat(15)), '');
  assert.ok(/16 bytes/.test(N.passwordWarning('ø'.repeat(8))));
  const s = setup({ password: '123456789012345-extra', fake: { adminPassword: '123456789012345' } });
  const r = await s.clock.run(O.runLink(s.deps));
  assert.deepStrictEqual(s.warns, ['long-password']);
  assert.strictEqual(r.outcome, 'linked');
  assert.deepStrictEqual(s.fake.state.loginPasswords, ['123456789012345']);
});

test('candidates: repeaters and rooms in My nodes the account does not own in either tier, and only live ones', () => {
  const a = 'a1'.repeat(32), b = 'b2'.repeat(32), c = 'c3'.repeat(32), d = 'd4'.repeat(32), e = 'e5'.repeat(32);
  const account = {
    myNodes: [{ pubkey: a, role: 'repeater' }, { pubkey: b, role: 'room' }, { pubkey: c, role: 'repeater' }, { pubkey: d, role: 'companion' }, { pubkey: e, role: 'Repeater' }],
    links: [{ pubkey: b, tier: 'self_reported' }, { pubkey: c, tier: 'verified' }],
  };
  assert.deepStrictEqual(O.candidates(account).map((n) => n.pubkey), [a, e]);
  assert.deepStrictEqual(O.candidates(account, [e]).map((n) => n.pubkey), [e], 'a node just removed from My nodes goes at once');
});

// ── 5. Containment ──────────────────────────────────────────────────────

test('containment: the password never reaches the API, the steps or the result', async () => {
  const pw = 'Zz-secret-91';
  for (const o of [{}, { post: () => Promise.reject(Object.assign(new Error('x'), { status: 409 })) }]) {
    const s = setup(Object.assign({ password: pw, fake: { adminPassword: pw } }, o));
    const r = await s.clock.run(O.runLink(s.deps));
    const blob = JSON.stringify([s.api.posted, s.api.waited, r, s.steps, s.logs]);
    assert.ok(!blob.includes(pw), 'leaked: ' + blob);
    assert.strictEqual(s.deps.password, null, 'the run dropped the caller\'s reference to the password');
  }
});

// ── 6. The M1b seam: #1070's real companion-link.js ──────────────────────

function fakeNavigator(fake, o) { return FakeCompanion.browserApis(fake, o); }
function withBrowser(nav, secure, fn) {
  const before = [ctx.navigator, ctx.isSecureContext];
  ctx.navigator = nav; ctx.isSecureContext = secure;
  try { return fn(); } finally { ctx.navigator = before[0]; ctx.isSecureContext = before[1]; }
}

test('seam: the module loaded is #1070\'s public/companion-link.js, and no copy of it is left in tests/', () => {
  assert.strictEqual(typeof CL, 'object', 'CompanionLink namespace');
  for (const k of ['serial', 'bluetooth', 'support', 'errorText']) assert.strictEqual(typeof CL[k], 'function', k);
  assert.ok(!fs.existsSync(path.join(__dirname, 'tests', 'fixtures', 'companion-link-m1b.js')), 'the pre-merge stand-in must stay deleted');
});

test('seam: the fake\'s link has exactly the members of a link from CompanionLink.serial() and .bluetooth()', () => {
  const fake = FakeCompanion.create({ clock: makeClock(T0), nodeKey: NODE });
  const keys = (o) => Object.keys(o).sort();
  for (const kind of ['serial', 'bluetooth']) {
    const real = CL[kind]();
    assert.deepStrictEqual(keys(fake.transport), keys(real), kind);
    for (const k of keys(real)) assert.strictEqual(typeof fake.transport[k], typeof real[k], kind + '.' + k);
    assert.strictEqual(real.kind, kind);
  }
});

test('support: one button per transport the module reports, Bluetooth first; none → kinds []; no module → no section', () => {
  const fake = FakeCompanion.create({ clock: makeClock(T0), nodeKey: NODE });
  const nav = fakeNavigator(fake);
  const sup = (n, secure) => JSON.parse(JSON.stringify(withBrowser(n, secure, () => O.support(ctx))));
  assert.deepStrictEqual(sup(nav, true), { module: true, kinds: ['bluetooth', 'serial'] });
  assert.deepStrictEqual(sup({ serial: nav.serial }, true), { module: true, kinds: ['serial'] });
  assert.deepStrictEqual(sup({ bluetooth: nav.bluetooth }, true), { module: true, kinds: ['bluetooth'] });
  assert.deepStrictEqual(sup({}, true), { module: true, kinds: [] }, 'Safari/Firefox: the one line and the manual flow');
  assert.deepStrictEqual(sup(nav, false), { module: true, kinds: [] }, 'not a secure context');
  assert.deepStrictEqual(JSON.parse(JSON.stringify(O.support({ navigator: nav }))), { module: false, kinds: [] });
  assert.strictEqual(O.support({ navigator: nav, CompanionLink: fake.transport }).module, false);
  assert.strictEqual(O.support({ navigator: nav, CompanionLink: { serial() {}, bluetooth() {}, support() {} } }).module, false, 'errorText is used');
});

test('seam: a silent companion gets CompanionLink.errorText\'s timeout text, with the Bluetooth-firmware hint only on a USB link with Bluetooth offered', () => {
  const fake = FakeCompanion.create({ clock: makeClock(T0), nodeKey: NODE });
  const nav = fakeNavigator(fake);
  const silent = { outcome: 'silent' };
  const text = (n, kind) => withBrowser(n, true, () => O.resultText(ctx, silent, kind));
  const plain = CL.errorText({ timeout: true });
  assert.ok(/did not answer/.test(plain), plain);
  assert.strictEqual(text(nav, 'serial'), CL.errorText({ timeout: true }, 'serial', { serial: true, bluetooth: true }));
  assert.ok(/Bluetooth firmware/.test(text(nav, 'serial')), 'USB link, Bluetooth offered: the hint');
  assert.strictEqual(text(nav, 'bluetooth'), plain, 'Bluetooth link: no hint');
  assert.strictEqual(text({ serial: nav.serial }, 'serial'), plain, 'no Bluetooth in this browser: no hint');
  assert.strictEqual(O.resultText({}, silent, 'serial'), O.outcomeText(silent), 'without the module: the own text');
  assert.strictEqual(O.resultText(ctx, { outcome: 'no-answer' }, 'serial'), O.outcomeText({ outcome: 'no-answer' }), 'other outcomes: outcomeText');
});

test('seam: openLink makes a NEW link of the tapped kind from the factory, and refuses anything that is not a link', () => {
  const a = O.openLink(ctx, 'serial'), b = O.openLink(ctx, 'serial'), c = O.openLink(ctx, 'bluetooth');
  assert.strictEqual(a.kind, 'serial'); assert.strictEqual(c.kind, 'bluetooth');
  assert.notStrictEqual(a, b, 'a new link per tap');
  assert.throws(() => O.openLink(ctx, 'wifi'), /no wifi link/);
  assert.throws(() => O.openLink({ CompanionLink: { serial: () => ({ send() {} }), bluetooth() {}, support() {}, errorText() {} } }, 'serial'), /is not a link/);
  assert.throws(() => O.openLink({}, 'serial'), /no serial link/);
});

for (const kind of ['serial', 'bluetooth']) {
  test(`seam: two runs back to back over #1070's real ${kind} link and the browser's ${kind === 'serial' ? 'Web Serial' : 'Web Bluetooth'} API, on a companion that restarts its clock`, async () => {
    const clock = makeClock(T0);
    const fake = FakeCompanion.create({ clock, nodeKey: NODE, adminPassword: PW, rtcS: FakeCompanion.VOLATILE_RTC_BOOT, rebootOnConnect: kind === 'serial' });
    for (let run = 0; run < 2; run++) {
      const s = setup({ clock, fakeObj: fake, link: (f) => withBrowser(fakeNavigator(f), true, () => O.openLink(ctx, kind)) });
      assert.strictEqual(s.link.kind, kind);
      assert.notStrictEqual(s.link, fake.transport, 'the real module\'s link, not the fake\'s');
      await withBrowser(fakeNavigator(fake), true, () => clock.run(s.link.connect()));
      const r = await clock.run(O.runLink(s.deps));
      assert.strictEqual(r.outcome, 'linked', 'run ' + run + ': ' + JSON.stringify(r));
      s.session.dispose();
      await clock.run(s.link.close());
      assert.strictEqual(s.link.connected(), false);
    }
    assert.ok(fake.state.sent.every((x) => [5, 6, 26, 29].includes(x.code)), 'frames: ' + codes(fake));
  });
}

for (const kind of ['serial', 'bluetooth']) {
  test(`seam (#1864): a drop makes #1070's real ${kind} link say connected() false, and a new connection works again`, async () => {
    const clock = makeClock(T0);
    const fake = FakeCompanion.create({ clock, nodeKey: NODE, adminPassword: PW });
    const open = async () => {
      const link = withBrowser(fakeNavigator(fake), true, () => O.openLink(ctx, kind));
      await withBrowser(fakeNavigator(fake), true, () => clock.run(link.connect()));
      return link;
    };
    const a = await open();
    assert.strictEqual(a.connected(), true);
    fake.drop();
    await clock.run(Promise.resolve());
    assert.strictEqual(a.connected(), false, 'the page hears of the drop through connected()');
    await assert.rejects(a.send(Uint8Array.from([5])), 'a write on the dropped link is refused');
    await clock.run(a.close());
    const b = await open();
    assert.strictEqual(b.connected(), true, 'a new connection to the same companion');
    await clock.run(b.close());
  });
}

test('seam: a closed picker says nothing; a busy USB port and other failures get CompanionLink.errorText', async () => {
  const fake = FakeCompanion.create({ clock: makeClock(T0), nodeKey: NODE });
  const fail = async (kind, errors) => {
    const nav = fakeNavigator(fake, { errors });
    return withBrowser(nav, true, async () => {
      const link = O.openLink(ctx, kind);
      const e = await link.connect().then(() => null, (x) => x);
      assert.ok(e, kind + ' ' + errors + ' connected');
      return O.connectText(ctx, e);
    });
  };
  assert.strictEqual(await fail('serial', ['cancel']), '', 'USB picker closed');
  assert.strictEqual(await fail('bluetooth', ['cancel']), '', 'Bluetooth picker closed');
  assert.ok(/USB port is busy/.test(await fail('serial', ['busy'])), 'busy port');
  assert.ok(O.connectText(ctx, new Error('boom')).length > 0, 'any other failure says something');
  assert.ok(O.connectText({}, new Error('boom')).length > 0, 'without the module too');
});

// ── 7. Static checks ────────────────────────────────────────────────────

test('static: no HTML strings, no storage, no CLI and no message frames in the M2b files; theme variables only', () => {
  for (const f of ['node-login.js', 'account-oneclick.js']) {
    const src = fs.readFileSync(path.join(__dirname, 'public', f), 'utf8');
    const code = src.replace(/^\s*\/\/.*$/gm, '');
    assert.ok(!/innerHTML|insertAdjacentHTML|outerHTML|document\.write/.test(code), f + ' builds HTML from strings');
    assert.ok(!/CMD_SEND_TXT_MSG|CMD_SYNC_NEXT_MESSAGE|TXT_TYPE_CLI_DATA|cliAllowed|onMessage/.test(code), f + ' still has CLI or message code');
    // #1154 M2 lifts the rest for account-oneclick.js only: its verified
    // flow keeps a restore record and names the CLI lines it gives the
    // owner (test-1154-verified-oneclick.js checks that file's limits).
    if (f === 'account-oneclick.js') continue;
    assert.ok(!/localStorage|sessionStorage|indexedDB/.test(code), f + ' keeps something in the browser');
    assert.ok(!/'set name|'advert'/.test(code), f + ' still has CLI code');
  }
  assert.ok(!fs.existsSync(path.join(__dirname, 'public', 'remote-cli.js')), 'remote-cli.js is gone');
  const html = fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8');
  assert.ok(html.indexOf('node-login.js') > 0 && html.indexOf('node-login.js') < html.indexOf('account-oneclick.js'), 'node-login.js loads before account-oneclick.js');
  const css = fs.readFileSync(path.join(__dirname, 'public', 'account.css'), 'utf8');
  const m2b = css.slice(css.indexOf('/* #1018 M2b'));
  assert.ok(css.indexOf('/* #1018 M2b') >= 0, 'the M2b block exists');
  const decls = m2b.replace(/\/\*[\s\S]*?\*\//g, '');
  assert.ok(/var\(--/.test(decls), 'the M2b CSS uses theme variables');
  assert.ok(!/:[^;{}]*(#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(|\b(red|green|blue|orange|white|black)\b)/i.test(decls), 'hardcoded colour in the M2b CSS');
  assert.ok(!/acct-oneclick-(restore|messages|msg)/.test(css), 'the restore and messages styles are gone');
});

test('texts: no status text carries Markdown backticks (they are shown with textContent)', () => {
  const outcomes = ['linked', 'empty-password', 'default-password', 'no-answer', 'silent', 'not-contact', 'fail', 'guest', 'link-error', 'link-refused',
    'link-unconfirmed', 'error'];
  for (const o of outcomes) {
    const t = O.outcomeText({ outcome: o, message: 'x' });
    assert.ok(t && !/`/.test(t), o + ': ' + t);
  }
});

(async () => {
  for (const t of queue) {
    try { await t.fn(); passed++; console.log('  ✓ ' + t.name); }
    catch (e) { failed++; console.error('  ✗ ' + t.name + ': ' + (e && e.stack || e)); }
  }
  console.log('\n' + passed + ' passed, ' + failed + ' failed\n');
  process.exit(failed ? 1 : 0);
})();
