/**
 * #1018 M2b — unit tests for the one-click link: public/remote-cli.js (the
 * remote CLI over a companion radio) and public/account-oneclick.js (the
 * flow: admin login → read the name → `set name <name> <code>` → `advert`
 * → wait for MeshView's proof → restore the name → a second `advert` ≥ 2 s
 * later → logout), loaded into a vm context and driven against
 * tests/fake-companion.js on a virtual clock.
 *
 *   1. the frame codec and the command allowlist (radio settings are never
 *      touched: only frames 2, 5, 10, 26, 29 and the CLI lines `get name`,
 *      `set name …`, `advert`);
 *   2. login: admin, guest, no answer (3 attempts, clamp(est+3 s, 5 s, 20 s)),
 *      LOGIN_FAIL, not a contact; the password is not kept;
 *   3. the retry rules: TXT_TYPE_PLAIN with a monotonic timestamp, a resend
 *      keeps the timestamp, acked-but-no-reply is never resent; a room
 *      server gets CLI_DATA (PLAIN is a room post there) and `advert` once;
 *   4. messages drained from the companion's queue go to the page, old CLI
 *      replies of the node do not;
 *   5. the flow: the happy path, the second advert ≥ 2 s after the restore,
 *      the proof timeout (one more advert at 60 s, give up at 3 min) still
 *      restores, a failure after the rename restores, a link that drops
 *      keeps the restore record and the restore-only run uses it, no answer,
 *      guest, a refused code, cancel, a name the CLI refuses;
 *   6. the warnings: the default password `password` (local only, after an
 *      admin login) and a password over 15 bytes;
 *   7. the password never reaches the API, the store or the session.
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

// load: #1070's REAL companion-link.js, remote-cli.js and
// account-oneclick.js in one context, as index.html loads them; navigator and isSecureContext are set per test.
function load() {
  const ctx = { console, Date, JSON, Math, Promise, Uint8Array, DataView, TextEncoder, TextDecoder, Error, TypeError, Object, Array, String, Number, RegExp, isFinite,
    setTimeout, clearTimeout, navigator: {}, isSecureContext: true };
  ctx.window = ctx;
  vm.createContext(ctx);
  for (const f of ['companion-link.js', 'remote-cli.js', 'account-oneclick.js']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, 'public', f), 'utf8'), ctx, { filename: f });
  }
  return ctx;
}
const ctx = load();
const R = ctx.RemoteCli;
const O = ctx.AccountOneClick;
const CL = ctx.CompanionLink;

const NODE = '1a2b3c4d5e6f' + '77'.repeat(26);
const CODE = '7KX9QM';
const T0 = Date.UTC(2026, 11, 1, 12, 0, 0);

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
  };
  return clock;
}

function bytesOf(f) { return Array.from(f); }
function cliSent(fake) {
  return fake.state.sent.filter((s) => s.code === 2).map((s) => ({ at: s.at, txtType: s.bytes[1], attempt: s.bytes[2],
    ts: (s.bytes[3] | (s.bytes[4] << 8) | (s.bytes[5] << 16) | (s.bytes[6] << 24)) >>> 0, text: new TextDecoder().decode(s.bytes.slice(13)) }));
}

function u32le(b, i) { return (b[i] | (b[i + 1] << 8) | (b[i + 2] << 16) | (b[i + 3] << 24)) >>> 0; }
function wait(clock, ms) { return clock.run(new Promise((r) => clock.setTimeout(r, ms))); }
const ROOM_POST = 'Coffee at 10?';

// setup builds a fake companion, a session and the flow's dependencies.
function setup(o) {
  const opts = o || {};
  const clock = makeClock(T0);
  const fake = FakeCompanion.create(Object.assign({ clock, nodeKey: NODE, name: 'Hilltop' }, opts.fake || {}));
  const messages = [];
  const link = opts.link ? opts.link(fake, clock) : fake.transport;
  const session = R.createSession({ transport: link, pubkey: NODE, role: opts.role || 'repeater', clock, onMessage: (m) => messages.push(m) });
  const api = {
    issued: [], polls: 0,
    issue(...args) {
      api.issued.push(JSON.parse(JSON.stringify(args)));
      const pk = args[0];
      if (opts.issueError) return Promise.reject(Object.assign(new Error(opts.issueError.message || 'no'), { status: opts.issueError.status }));
      return Promise.resolve({ requestId: 'abcdef0123456789', code: CODE, expiresAt: T0 + 86400000,
        nodes: [{ pubkey: NODE, name: 'Hilltop', nameBudgetBytes: 23, suggestedName: opts.suggested || 'Hilltop ' + CODE }] });
    },
    status(id) {
      api.polls++;
      if (opts.status) return Promise.resolve(opts.status(api.polls, fake, clock));
      // MeshView "hears" the coded advert once it has gone out.
      const heard = fake.state.adverts.some((a) => a.name.indexOf(CODE) >= 0 && a.at <= clock.now());
      return Promise.resolve({ status: 'pending', nodes: [{ pubkey: NODE, status: heard ? 'linked' : 'pending' }] });
    },
  };
  const mem = {};
  const storage = { getItem: (k) => (k in mem ? mem[k] : null), setItem: (k, v) => { mem[k] = String(v); }, removeItem: (k) => { delete mem[k]; } };
  const store = O.createStore(storage);
  const steps = [], warns = [];
  const deps = {
    session, api, store, clock,
    node: { pubkey: NODE, name: 'Hilltop', role: opts.role || 'repeater' },
    password: opts.password == null ? 'password' : opts.password,
    onStep: (id, st, detail) => steps.push({ id, st, detail, at: clock.now() }),
    onWarn: (kind) => warns.push(kind),
    isCancelled: opts.isCancelled || (() => false),
  };
  return { clock, fake, link, session, api, store, storage, mem, steps, warns, deps, messages };
}

console.log('\n=== #1018 M2b one-click link (remote-cli.js, account-oneclick.js) ===\n');

// ── 1. Codec and allowlist ──────────────────────────────────────────────

test('codec: login, text, sync, logout and get-time frames, byte for byte', () => {
  const login = bytesOf(R.encodeLogin(NODE, 'pw'));
  assert.strictEqual(login[0], 26);
  assert.strictEqual(login.length, 33 + 2);
  assert.strictEqual(FakeCompanion.create({ clock: makeClock(0), nodeKey: NODE }).hex(login.slice(1, 33)), NODE);
  assert.deepStrictEqual(login.slice(33), [112, 119]);
  const t = bytesOf(R.encodeText(NODE, 'get name', { txtType: 0, attempt: 2, timestamp: 0x01020304 }));
  assert.deepStrictEqual(t.slice(0, 7), [2, 0, 2, 4, 3, 2, 1]);
  assert.deepStrictEqual(t.slice(7, 13), [0x1a, 0x2b, 0x3c, 0x4d, 0x5e, 0x6f]);
  assert.strictEqual(new TextDecoder().decode(new Uint8Array(t.slice(13))), 'get name');
  assert.deepStrictEqual(bytesOf(R.encodeSync()), [10]);
  assert.deepStrictEqual(bytesOf(R.encodeGetTime()), [5]);
  const out = bytesOf(R.encodeLogout(NODE));
  assert.strictEqual(out[0], 29);
  assert.strictEqual(out.length, 33);
});

test('codec: parses SENT, the ack, LOGIN_SUCCESS and v1/v3/channel messages', () => {
  assert.deepStrictEqual(JSON.parse(JSON.stringify(R.parseSent(new Uint8Array([6, 1, 1, 0, 0, 0, 0x88, 0x13, 0, 0])))), { flood: true, ack: 1, estTimeoutMs: 5000 });
  assert.strictEqual(R.parseSent(new Uint8Array([1, 2])), null);
  assert.strictEqual(R.parseAck(new Uint8Array([0x82, 7, 0, 0, 0, 9, 0, 0, 0])).ack, 7);
  const ls = R.parseLoginPush(new Uint8Array([0x85, 1, 0x1a, 0x2b, 0x3c, 0x4d, 0x5e, 0x6f, 0, 0, 0, 0, 3, 2]));
  assert.strictEqual(ls.ok, true); assert.strictEqual(ls.isAdmin, true); assert.strictEqual(ls.prefix, NODE.slice(0, 12));
  assert.strictEqual(ls.perms, 3); assert.strictEqual(ls.fwLevel, 2);
  const enc = new TextEncoder();
  const v3 = new Uint8Array([16, 40, 0, 0, 0x1a, 0x2b, 0x3c, 0x4d, 0x5e, 0x6f, 0xFF, 1, 1, 0, 0, 0].concat(Array.from(enc.encode('OK'))));
  const m3 = R.parseMessage(v3);
  assert.strictEqual(m3.kind, 'direct'); assert.strictEqual(m3.prefix, NODE.slice(0, 12)); assert.strictEqual(m3.txtType, 1); assert.strictEqual(m3.text, 'OK');
  const v1 = new Uint8Array([7, 0x1a, 0x2b, 0x3c, 0x4d, 0x5e, 0x6f, 0xFF, 0, 1, 0, 0, 0].concat(Array.from(enc.encode('hi'))));
  assert.strictEqual(R.parseMessage(v1).text, 'hi');
  const ch = new Uint8Array([17, 40, 0, 0, 3, 0xFF, 0, 1, 0, 0, 0].concat(Array.from(enc.encode('Bo: hej'))));
  const mc = R.parseMessage(ch);
  assert.strictEqual(mc.kind, 'channel'); assert.strictEqual(mc.channel, 3); assert.strictEqual(mc.text, 'Bo: hej');
  assert.strictEqual(R.parseMessage(new Uint8Array([10])), null);
  const bad = R.parseReply('Error, bad chars');
  assert.strictEqual(bad.ok, false); assert.strictEqual(bad.value, null);
  assert.strictEqual(R.parseReply('Unknown command').ok, false);
  assert.strictEqual(R.parseReply('> Hilltop 7KX9QM').value, 'Hilltop 7KX9QM');
  assert.strictEqual(R.parseReply('>').value, '');
  assert.strictEqual(R.parseReply('OK - Advert sent').ok, true);
  assert.strictEqual(R.parseReply('OK').value, null);
});

test('allowlist: only get name, set name <valid name ≤ 31 bytes> and advert', () => {
  ['get name', 'advert', 'set name Hilltop 7KX9QM', 'set name ' + 'x'.repeat(31), 'set name Søby 7KX9QM'].forEach((c) => {
    assert.strictEqual(R.cliAllowed(c), true, c);
  });
  ['set freq 869.5', 'password hunter2', 'set password x', 'tempradio 869 250 11 5 10', 'set radio 869,250,11,5', 'set tx 22',
    'set repeat off', 'set lat 55', 'advert.zerohop', 'reboot', 'erase', 'get name; reboot', 'set name a,b', 'set name a:b',
    'set name ' + 'x'.repeat(32), 'set name ' + 'ø'.repeat(16), 'set name ', 'get prv.key', 'advert ', ' advert', 'set name a\nreboot'].forEach((c) => {
    assert.strictEqual(R.cliAllowed(c), false, c);
  });
});

test('allowlist: a frame or CLI line outside it throws before it reaches the transport', async () => {
  const s = setup();
  await s.clock.run(s.session.login('password'));
  const before = s.fake.state.sent.length;
  for (const c of ['set freq 869.5', 'password x', 'tempradio 869 250 11 5 10', 'set radio 869,250,11,5']) {
    let threw = false;
    try { await s.clock.run(s.session.command(c)); } catch (e) { threw = /not allowed/i.test(e.message); }
    assert.ok(threw, 'refused: ' + c);
  }
  for (const code of [11, 12, 9, 50, 6, 8, 14, 19, 51, 57, 61]) {
    let threw = false;
    try { await s.clock.run(s.session.request(new Uint8Array([code, 0, 0, 0]), [0, 1])); } catch (e) { threw = /not allowed/i.test(e.message); }
    assert.ok(threw, 'frame code refused: ' + code);
  }
  assert.strictEqual(s.fake.state.sent.length, before, 'nothing was written');
  assert.deepStrictEqual(Array.from(R.ALLOWED_FRAME_CODES).sort((a, b) => a - b), [2, 5, 10, 26, 29]);
});

// ── 2. Login ────────────────────────────────────────────────────────────

test('login: the admin password logs in as admin; the session keeps no password', async () => {
  const s = setup();
  const r = await s.clock.run(s.session.login('password'));
  assert.strictEqual(r.ok, true); assert.strictEqual(r.isAdmin, true); assert.strictEqual(r.fwLevel, 2);
  assert.ok(!JSON.stringify(Object.keys(s.session).map((k) => typeof s.session[k] === 'function' ? '' : s.session[k])).includes('password'));
  assert.strictEqual(s.fake.state.sent.filter((x) => x.code === 26).length, 1);
});

test('login: guest password → logged in, not admin', async () => {
  const s = setup({ fake: { guestPassword: 'guest' } });
  const r = await s.clock.run(s.session.login('guest'));
  assert.strictEqual(r.ok, true); assert.strictEqual(r.isAdmin, false);
});

test('login: a wrong password gets no answer → 3 attempts, each window clamp(est+3 s, 5 s, 20 s), then "no-answer"', async () => {
  const s = setup();
  const t0 = s.clock.now();
  const r = await s.clock.run(s.session.login('wrong'));
  assert.strictEqual(r.ok, false); assert.strictEqual(r.reason, 'no-answer');
  const logins = s.fake.state.sent.filter((x) => x.code === 26);
  assert.strictEqual(logins.length, 3, 'three attempts');
  // est 400 ms + 3 s < 5 s → the window is 5 s.
  assert.ok(logins[1].at - logins[0].at >= 5000 && logins[1].at - logins[0].at < 6000, 'window ' + (logins[1].at - logins[0].at));
  assert.ok(s.clock.now() - t0 >= 15000 && s.clock.now() - t0 < 17000, 'total ' + (s.clock.now() - t0));
  assert.strictEqual(R.loginWindowMs(400), 5000);
  assert.strictEqual(R.loginWindowMs(9000), 12000);
  assert.strictEqual(R.loginWindowMs(60000), 20000);
});

test('login: LOGIN_FAIL → "fail" at once; not a contact → "not-contact" without retrying', async () => {
  const a = setup({ fake: { loginReply: 'fail' } });
  const r = await a.clock.run(a.session.login('password'));
  assert.strictEqual(r.reason, 'fail');
  assert.strictEqual(a.fake.state.sent.filter((x) => x.code === 26).length, 1);
  const b = setup({ fake: { contact: false } });
  const r2 = await b.clock.run(b.session.login('password'));
  assert.strictEqual(r2.reason, 'not-contact');
  assert.strictEqual(b.fake.state.sent.filter((x) => x.code === 26).length, 1);
});

test('login: a login answer from ANOTHER node is not this node\'s (a wrong password still ends in "no-answer")', async () => {
  const s = setup();
  const other = [0x99, 0x88, 0x77, 0x66, 0x55, 0x44];
  s.clock.setTimeout(() => s.fake.emit([0x85, 1].concat(other, [0, 0, 0, 0, 3, 2]), 0), 1000);
  const r = await s.clock.run(s.session.login('wrong'));
  assert.strictEqual(r.ok, false, JSON.stringify(r));
  assert.strictEqual(r.reason, 'no-answer');
});

test('login: a login answer that arrived BEFORE the attempt (an earlier run\'s late answer) is not this login\'s', async () => {
  // A guest answer, then a LOGIN_FAIL, reach the session before it logs in
  // (e.g. the last attempt of the run before, answered late). This login,
  // with the admin password, must wait for its own answer.
  const prefix = Array.from(Buffer.from(NODE.slice(0, 12), 'hex'));
  for (const stale of [[0x85, 0].concat(prefix, [0, 0, 0, 0, 0, 2]), [0x86, 0].concat(prefix)]) {
    const s = setup();
    s.fake.emit(stale, 0);
    await wait(s.clock, 5);
    await s.clock.run(s.session.syncClock());
    const r = await s.clock.run(s.session.login('password'));
    assert.strictEqual(r.ok, true, 'stale 0x' + stale[0].toString(16) + ': ' + JSON.stringify(r));
    assert.strictEqual(r.isAdmin, true, 'stale 0x' + stale[0].toString(16) + ' taken as the answer: ' + JSON.stringify(r));
  }
});

test('login: the password is dropped once its frame is built; the frame is zeroed when the login ends', async () => {
  const s = setup({ fake: { adminPassword: 'other' } });
  const written = [];
  const tr = { onFrame: (cb) => s.fake.transport.onFrame(cb), send: (f) => { written.push({ code: f[0], f }); return s.fake.transport.send(f); } };
  const session = R.createSession({ transport: tr, pubkey: NODE, role: 'repeater', clock: s.clock });
  const r = await s.clock.run(session.login('wrong-pw'));
  assert.strictEqual(r.reason, 'no-answer');
  const logins = written.filter((w) => w.code === 26);
  assert.strictEqual(logins.length, 3, 'three attempts');
  assert.ok(logins.every((w) => w.f === logins[0].f), 'every attempt resends the same frame');
  assert.ok(Array.from(logins[0].f).every((b) => b === 0), 'the login frame is zeroed afterwards');
  assert.deepStrictEqual(s.fake.state.loginPasswords, ['wrong-pw', 'wrong-pw', 'wrong-pw'], 'the bytes on air were the password');
});

// ── 3. Retry rules ──────────────────────────────────────────────────────

test('cli: TXT_TYPE_PLAIN to a repeater, timestamps strictly increasing, the reply parsed', async () => {
  const s = setup();
  await s.clock.run(s.session.login('password'));
  const a = await s.clock.run(s.session.command('get name'));
  const b = await s.clock.run(s.session.command('get name'));
  assert.strictEqual(a.ok, true); assert.strictEqual(a.value, 'Hilltop');
  const sent = cliSent(s.fake);
  assert.ok(sent.every((x) => x.txtType === 0), 'PLAIN');
  assert.ok(sent[1].ts > sent[0].ts, 'monotonic');
  assert.strictEqual(b.value, 'Hilltop');
});

test('cli: a companion clock ahead of the browser still gets its commands run (timestamp ≥ the login\'s)', async () => {
  const s = setup({ fake: { companionAheadS: 90 } });
  await s.clock.run(s.session.syncClock());
  await s.clock.run(s.session.login('password'));
  const a = await s.clock.run(s.session.command('get name'));
  assert.strictEqual(a.ok, true, 'executed: ' + JSON.stringify(s.fake.state.cli));
  assert.ok(s.fake.state.cli.every((c) => !c.replay));
});

test('cli: a login stamped by getCurrentTimeUnique() a second ahead still lets the commands run', async () => {
  const s = setup({ fake: { uniqueAheadS: 1 } });
  await s.clock.run(s.session.syncClock());
  await s.clock.run(s.session.login('password'));
  const a = await s.clock.run(s.session.command('get name'));
  assert.strictEqual(a.ok, true, 'executed: ' + JSON.stringify(s.fake.state.cli));
});

test('cli: a send that never arrives is resent with the SAME timestamp and the next attempt number', async () => {
  const s = setup({ fake: { lose: { 'get name': 1 } } });
  await s.clock.run(s.session.login('password'));
  const r = await s.clock.run(s.session.command('get name'));
  assert.strictEqual(r.ok, true);
  const sent = cliSent(s.fake);
  assert.strictEqual(sent.length, 2);
  assert.strictEqual(sent[0].ts, sent[1].ts, 'same timestamp');
  assert.deepStrictEqual([sent[0].attempt, sent[1].attempt], [0, 1]);
});

test('cli: acked but no reply → wait one more window, never resend (an advert is not sent twice)', async () => {
  const s = setup({ fake: { replyLost: { advert: 1 } } });
  await s.clock.run(s.session.login('password'));
  const r = await s.clock.run(s.session.command('advert'));
  assert.strictEqual(r.ok, false); assert.strictEqual(r.acked, true); assert.strictEqual(r.timedOut, true);
  assert.strictEqual(cliSent(s.fake).length, 1, 'sent once');
  assert.strictEqual(s.fake.state.adverts.length, 1, 'one advert');
});

test('cli: a reply lost without an ack is resent as a retry: acked, not executed twice', async () => {
  const s = setup({ fake: { replyLost: { advert: 1 }, ackLost: { advert: 1 } } });
  await s.clock.run(s.session.login('password'));
  await s.clock.run(s.session.command('advert'));
  assert.strictEqual(cliSent(s.fake).length, 2, 'resent');
  assert.strictEqual(s.fake.state.adverts.length, 1, 'the retry was not run again');
});

test('cli: a room server gets CLI_DATA (PLAIN would be a room post) and `advert` only once', async () => {
  const s = setup({ role: 'room', fake: { role: 'room', lose: { advert: 1 } } });
  await s.clock.run(s.session.login('password'));
  const n = await s.clock.run(s.session.command('get name'));
  assert.strictEqual(n.value, 'Hilltop');
  const r = await s.clock.run(s.session.command('advert'));
  assert.strictEqual(r.ok, false);
  const sent = cliSent(s.fake);
  assert.ok(sent.every((x) => x.txtType === 1), 'CLI_DATA');
  assert.strictEqual(sent.filter((x) => x.text === 'advert').length, 1, 'advert never resent on a room');
  assert.deepStrictEqual(s.fake.state.posts, [], 'nothing posted to the room');
  assert.strictEqual(R.textTypeFor('room'), 1);
  assert.strictEqual(R.textTypeFor('repeater'), 0);
});

test('cli: a room post pushed while a command waits is not its reply (it is a message for the page)', async () => {
  // After a login a room server pushes its stored posts, TXT_TYPE_SIGNED_PLAIN
  // from its own prefix (simple_room_server/MyMesh.cpp:69-91). Only a
  // CLI_DATA text from the node is a CLI reply.
  const line = 'set name Club room';
  const s = setup({ role: 'room', fake: { role: 'room', replyLost: { [line]: 3 }, pushPostOn: { [line]: ROOM_POST } } });
  await s.clock.run(s.session.login('password'));
  const r = await s.clock.run(s.session.command(line));
  assert.strictEqual(r.ok, false, 'a post is not an OK: ' + JSON.stringify(r));
  assert.strictEqual(r.timedOut, true);
  assert.deepStrictEqual(s.messages.map((m) => [m.text, m.txtType]), [[ROOM_POST, 2]], 'the post reached the page');
  assert.deepStrictEqual(s.fake.state.posts, [], 'nothing posted to the room');
});

test('request: a late answer to an earlier request is not taken as the answer to the next one', async () => {
  const s = setup({ fake: { answerDelayMs: { 5: 4000 } } });
  const first = await s.clock.run(s.session.request(R.encodeGetTime(), [9]));
  assert.strictEqual(first, null, 'the first answer came after 3 s');
  await wait(s.clock, 2000); // the late answer has arrived meanwhile
  const sentAt = s.clock.now();
  const second = await s.clock.run(s.session.request(R.encodeGetTime(), [9]));
  assert.ok(second === null || u32le(second, 1) >= Math.floor(sentAt / 1000), 'the stale answer was taken: ' + (second && u32le(second, 1)));
});

// ── 4. Drained messages ─────────────────────────────────────────────────

test('drain: other messages in the queue go to the page; an old CLI reply of the node is dropped, not taken as the answer', async () => {
  const s = setup();
  await s.clock.run(s.session.login('password'));
  s.fake.inject({ from: 'bb'.repeat(32), text: 'Are you coming?' });
  s.fake.inject({ kind: 'channel', channel: 0, text: 'Bo: morning' });
  s.fake.inject({ from: NODE, txtType: 1, text: 'OK - stale' });
  const r = await s.clock.run(s.session.command('get name'));
  assert.strictEqual(r.value, 'Hilltop');
  const texts = s.messages.map((m) => m.text);
  assert.deepStrictEqual(texts, ['Are you coming?', 'Bo: morning']);
  assert.strictEqual(s.messages[0].kind, 'direct'); assert.strictEqual(s.messages[1].kind, 'channel');
  assert.strictEqual(s.session.stats.stale, 1);
});

test('logout sends CMD_LOGOUT with the node key', async () => {
  const s = setup();
  await s.clock.run(s.session.login('password'));
  await s.clock.run(s.session.logout());
  const out = s.fake.state.sent.filter((x) => x.code === 29);
  assert.strictEqual(out.length, 1);
  assert.strictEqual(FakeCompanion.create({ clock: s.clock, nodeKey: NODE }).hex(out[0].bytes.slice(1, 33)), NODE);
  assert.strictEqual(s.fake.state.loggedIn, false);
});

// ── 5. The flow ─────────────────────────────────────────────────────────

test('flow: happy path — login, code, get name, set name, advert, proof, restore, advert, logout', async () => {
  const s = setup();
  const r = await s.clock.run(O.runLink(s.deps));
  assert.strictEqual(r.outcome, 'linked', JSON.stringify(r));
  assert.strictEqual(r.restored, true);
  const texts = cliSent(s.fake).map((x) => x.text);
  assert.deepStrictEqual(texts, ['get name', 'set name Hilltop ' + CODE, 'advert', 'set name Hilltop', 'advert']);
  assert.strictEqual(s.fake.state.name, 'Hilltop');
  assert.deepStrictEqual(s.fake.state.adverts.map((a) => a.name), ['Hilltop ' + CODE, 'Hilltop']);
  const codes = s.fake.state.sent.map((x) => x.code);
  assert.strictEqual(codes[0], 5, 'the companion clock first');
  assert.strictEqual(codes[codes.length - 1], 29, 'logout last');
  assert.ok(codes.every((c) => [2, 5, 10, 26, 29].includes(c)), 'only allowed frames: ' + codes.join(','));
  assert.strictEqual(s.store.get(NODE), null, 'the restore record is cleared');
  assert.deepStrictEqual(s.api.issued, [[NODE]], 'the code is asked for with the node key only');
  const done = s.steps.filter((x) => x.st === 'done').map((x) => x.id);
  assert.deepStrictEqual(done, ['login', 'code', 'rename', 'advert', 'proof', 'restore', 'advert2', 'logout']);
});

test('flow: the second advert goes out ≥ 2 s after the restore and ≥ 2 s after the first advert', async () => {
  const s = setup({ fake: { rttMs: 40, latencyMs: 5 } });
  const r = await s.clock.run(O.runLink(s.deps));
  assert.strictEqual(r.outcome, 'linked');
  const sent = cliSent(s.fake);
  const restore = sent.find((x) => x.text === 'set name Hilltop');
  const adverts = sent.filter((x) => x.text === 'advert');
  assert.strictEqual(adverts.length, 2);
  assert.ok(adverts[1].at - restore.at >= 2000, 'after the restore: ' + (adverts[1].at - restore.at));
  assert.ok(adverts[1].at - adverts[0].at >= 2000, 'after the first advert: ' + (adverts[1].at - adverts[0].at));
});

test('flow: no proof → one more advert at 60 s, give up at 3 min, the name is still restored', async () => {
  const s = setup({ status: () => ({ status: 'pending', nodes: [{ pubkey: NODE, status: 'pending' }] }) });
  const r = await s.clock.run(O.runLink(s.deps));
  assert.strictEqual(r.outcome, 'timeout');
  assert.strictEqual(r.restored, true);
  const sent = cliSent(s.fake);
  const adverts = sent.filter((x) => x.text === 'advert');
  assert.strictEqual(adverts.length, 3, 'coded, the 60 s repeat, the restore advert');
  assert.ok(adverts[1].at - adverts[0].at >= 60000 && adverts[1].at - adverts[0].at < 70000, 'repeat at 60 s: ' + (adverts[1].at - adverts[0].at));
  const renameAt = sent.find((x) => x.text.indexOf('set name Hilltop ' + CODE) === 0).at;
  const restoreAt = sent.find((x) => x.text === 'set name Hilltop').at;
  assert.ok(restoreAt - renameAt >= 180000 && restoreAt - renameAt < 200000, 'gave up at 3 min: ' + (restoreAt - renameAt));
  assert.strictEqual(s.fake.state.name, 'Hilltop');
});

test('flow: refused (the node has 5 owners) or an expired code → stop waiting and restore', async () => {
  for (const st of ['refused', 'expired']) {
    const s = setup({ status: () => ({ status: 'pending', nodes: [{ pubkey: NODE, status: st, refusal: 'cap' }] }) });
    const r = await s.clock.run(O.runLink(s.deps));
    assert.strictEqual(r.outcome, st);
    assert.strictEqual(r.restored, true);
    assert.strictEqual(s.fake.state.name, 'Hilltop');
    assert.strictEqual(s.api.polls, 1);
  }
});

test('flow: the advert gets no reply at all → restore, outcome "no-reply"', async () => {
  const s = setup({ fake: { lose: { advert: 3 } } });
  const r = await s.clock.run(O.runLink(s.deps));
  assert.strictEqual(r.outcome, 'no-reply');
  assert.strictEqual(r.restored, true);
  assert.strictEqual(s.fake.state.name, 'Hilltop');
  assert.strictEqual(s.api.polls, 0, 'no proof wait without an advert');
});

test('flow: `set name` ran but its reply was lost → the name is restored anyway', async () => {
  const name = 'set name Hilltop ' + CODE;
  const s = setup({ fake: { replyLost: { [name]: 1 } } });
  const r = await s.clock.run(O.runLink(s.deps));
  assert.strictEqual(r.outcome, 'no-reply');
  assert.strictEqual(r.restored, true);
  assert.strictEqual(s.fake.state.name, 'Hilltop');
});

test('flow: the link drops after the rename → the restore record stays; the restore-only run uses it', async () => {
  const s = setup({ fake: { dieAfter: 'advert' } });
  const r = await s.clock.run(O.runLink(s.deps));
  assert.strictEqual(r.outcome, 'error');
  assert.strictEqual(r.restored, false);
  assert.strictEqual(s.fake.state.name, 'Hilltop ' + CODE, 'the node kept the code');
  const rec = s.store.get(NODE);
  assert.strictEqual(rec.originalName, 'Hilltop');
  assert.ok(!JSON.stringify(s.mem).includes('password'), 'no password stored');
  // A new connection; the node still has the coded name.
  const fake2 = FakeCompanion.create({ clock: s.clock, nodeKey: NODE, name: 'Hilltop ' + CODE });
  const session2 = R.createSession({ transport: fake2.transport, pubkey: NODE, role: 'repeater', clock: s.clock });
  const steps = [];
  const r2 = await s.clock.run(O.runRestore({ session: session2, store: s.store, clock: s.clock, node: s.deps.node, password: 'password',
    onStep: (id, st) => steps.push(id + ':' + st), onWarn: () => {} }));
  assert.strictEqual(r2.restored, true, JSON.stringify(r2));
  assert.strictEqual(fake2.state.name, 'Hilltop');
  const sent = cliSent(fake2);
  assert.deepStrictEqual(sent.map((x) => x.text), ['set name Hilltop', 'advert']);
  assert.ok(sent[1].at - sent[0].at >= 2000);
  assert.strictEqual(s.store.get(NODE), null);
});

test('flow: a companion 1 h behind the browser, the link drops after `advert` → reconnect, Restore name on the SAME node works', async () => {
  // The node keeps the companion's last timestamp across logins, and the
  // companion stamps the login with ITS clock (BaseChatMesh.cpp:577,
  // simple_repeater/MyMesh.cpp:114-117). A companion without an RTC boots in
  // 2024 (ArduinoHelpers.h VolatileRTCClock): the CLI must follow its clock.
  const s = setup({ fake: { companionAheadS: -3600, dieAfter: 'advert' } });
  const r = await s.clock.run(O.runLink(s.deps));
  assert.strictEqual(r.restored, false);
  assert.strictEqual(s.fake.state.name, 'Hilltop ' + CODE);
  s.session.dispose();
  for (const later of [30000, 600000]) {
    await wait(s.clock, later);
    await s.clock.run(s.fake.transport.connect());
    const session2 = R.createSession({ transport: s.fake.transport, pubkey: NODE, role: 'repeater', clock: s.clock });
    const r2 = await s.clock.run(O.runRestore({ session: session2, store: s.store, clock: s.clock, node: s.deps.node, password: 'password' }));
    session2.dispose();
    assert.strictEqual(r2.outcome, 'restored', 'after ' + later / 1000 + ' s: ' + JSON.stringify(r2) + ' cli ' + JSON.stringify(s.fake.state.cli.slice(-2)));
    assert.strictEqual(s.fake.state.name, 'Hilltop');
    s.fake.state.name = 'Hilltop ' + CODE; // for the next round
    s.store.save({ pubkey: NODE, nodeName: 'Hilltop', originalName: 'Hilltop', role: 'repeater', at: s.clock.now() });
  }
});

test('flow: a companion 1 h behind the browser can log in again 60 s after a full link', async () => {
  const s = setup({ fake: { companionAheadS: -3600 } });
  const r = await s.clock.run(O.runLink(s.deps));
  assert.strictEqual(r.outcome, 'linked', JSON.stringify(r));
  assert.ok(s.fake.state.cli.every((c) => c.executed), 'every line ran: ' + JSON.stringify(s.fake.state.cli));
  s.session.dispose();
  await wait(s.clock, 60000);
  const session2 = R.createSession({ transport: s.fake.transport, pubkey: NODE, role: 'repeater', clock: s.clock });
  await s.clock.run(session2.syncClock());
  const l = await s.clock.run(session2.login('password'));
  assert.strictEqual(l.ok, true, 'login refused as a replay: ' + JSON.stringify(l));
  const g = await s.clock.run(session2.command('get name'));
  assert.strictEqual(g.value, 'Hilltop');
});

test('flow: a room server pushing a post during the flow — the post is shown, the CLI replies are the node\'s', async () => {
  const s = setup({ role: 'room', fake: { role: 'room', pushPostOn: { 'get name': ROOM_POST } } });
  const r = await s.clock.run(O.runLink(s.deps));
  assert.strictEqual(r.outcome, 'linked', JSON.stringify(r));
  assert.strictEqual(r.restored, true);
  assert.strictEqual(s.fake.state.name, 'Hilltop');
  assert.deepStrictEqual(s.messages.map((m) => m.text), [ROOM_POST]);
  assert.deepStrictEqual(s.fake.state.posts, [], 'nothing posted to the room');
  assert.ok(cliSent(s.fake).every((x) => x.txtType === 1), 'CLI_DATA on a room');
});

test('flow: the node refuses the new name → nothing renamed, no restore sent, and no "Restore name" left behind', async () => {
  const line = 'set name Hilltop ' + CODE;
  const s = setup({ fake: { refuse: { [line]: 'Error, bad chars' } } });
  const r = await s.clock.run(O.runLink(s.deps));
  assert.strictEqual(r.outcome, 'rename-refused', JSON.stringify(r));
  assert.strictEqual(r.restored, null);
  assert.strictEqual(s.fake.state.name, 'Hilltop');
  assert.deepStrictEqual(cliSent(s.fake).map((x) => x.text), ['get name', line]);
  assert.strictEqual(s.store.get(NODE), null, 'a stale restore record');
  assert.ok(/Error, bad chars/.test(O.outcomeText(r)) && /Nothing was changed/.test(O.outcomeText(r)), O.outcomeText(r));
});

test('restore: the record keeps the node\'s role; a room no longer in My nodes is restored with CLI_DATA, never posted to', async () => {
  const s = setup({ role: 'room', fake: { role: 'room', dieAfter: 'advert' } });
  const r = await s.clock.run(O.runLink(s.deps));
  assert.strictEqual(r.restored, false);
  assert.strictEqual(s.store.get(NODE).role, 'room');
  s.session.dispose();
  // The offer takes the node from the record alone, not from My nodes.
  const node = O.restoreTarget(s.store.get(NODE));
  assert.deepStrictEqual(JSON.parse(JSON.stringify(node)), { pubkey: NODE, name: 'Hilltop', role: 'room' });
  await wait(s.clock, 30000);
  await s.clock.run(s.fake.transport.connect());
  const session2 = R.createSession({ transport: s.fake.transport, pubkey: NODE, role: node.role, clock: s.clock });
  const r2 = await s.clock.run(O.runRestore({ session: session2, store: s.store, clock: s.clock, node, password: 'password' }));
  assert.strictEqual(r2.outcome, 'restored', JSON.stringify(r2));
  assert.strictEqual(s.fake.state.name, 'Hilltop');
  assert.deepStrictEqual(s.fake.state.posts, [], 'posted to the room');
});

test('restore: a record without a known role, or with another role than the session\'s, is refused before anything is sent', async () => {
  for (const [recRole, nodeRole] of [[undefined, 'repeater'], ['companion', 'repeater'], ['room', 'repeater'], ['repeater', 'room']]) {
    const s = setup({ role: nodeRole, fake: { role: 'room', name: 'Club ' + CODE } });
    s.mem[O.STORE_KEY] = JSON.stringify({ [NODE]: { pubkey: NODE, nodeName: 'Club', originalName: 'Club', role: recRole, at: 1 } });
    if (recRole !== 'room' && recRole !== 'repeater') assert.strictEqual(O.restoreTarget(s.store.get(NODE)), null, 'no target for role ' + recRole);
    const r = await s.clock.run(O.runRestore(Object.assign({}, s.deps, { node: { pubkey: NODE, name: 'Club', role: nodeRole } })));
    assert.strictEqual(r.outcome, 'role-unknown', recRole + '/' + nodeRole + ': ' + JSON.stringify(r));
    assert.strictEqual(s.fake.state.sent.length, 0, 'nothing written to the companion');
    assert.ok(s.store.get(NODE), 'the record stays');
    const t = O.outcomeText(r);
    assert.ok(/repeater or a room server/.test(t) && /set name Club/.test(t) && /advert/.test(t), t);
    assert.ok(!/Restore name/.test(t), 'does not send the owner back to Restore name: ' + t);
  }
});

test('flow: a node still carrying a code from an earlier run is restored to the stored original name', async () => {
  const s = setup({ fake: { name: 'Hilltop OLD123' } });
  s.store.save({ pubkey: NODE, nodeName: 'Hilltop', originalName: 'Hilltop', at: T0 - 1000 });
  const r = await s.clock.run(O.runLink(s.deps));
  assert.strictEqual(r.outcome, 'linked');
  assert.strictEqual(s.fake.state.name, 'Hilltop');
});

test('flow: no answer to the login → "wrong password or out of reach", no code, nothing renamed', async () => {
  const s = setup({ password: 'nope' });
  const r = await s.clock.run(O.runLink(s.deps));
  assert.strictEqual(r.outcome, 'no-answer');
  assert.deepStrictEqual(s.api.issued, []);
  assert.strictEqual(cliSent(s.fake).length, 0);
  const text = O.outcomeText(r);
  assert.ok(/no answer/i.test(text) && /wrong password/i.test(text) && /out of reach/i.test(text), text);
  assert.ok(!/^wrong password/i.test(text));
});

test('flow: a guest login stops before anything changes, and logs out', async () => {
  const s = setup({ password: 'guest', fake: { guestPassword: 'guest' } });
  const r = await s.clock.run(O.runLink(s.deps));
  assert.strictEqual(r.outcome, 'guest');
  assert.strictEqual(cliSent(s.fake).length, 0);
  assert.strictEqual(s.fake.state.sent.filter((x) => x.code === 29).length, 1);
  assert.ok(/admin/i.test(O.outcomeText(r)));
});

test('flow: the code cannot be issued → logout, nothing renamed, the server\'s reason shown', async () => {
  const s = setup({ issueError: { status: 409, message: 'this node already has the maximum number of owners' } });
  const r = await s.clock.run(O.runLink(s.deps));
  assert.strictEqual(r.outcome, 'issue-error');
  assert.strictEqual(cliSent(s.fake).length, 0);
  assert.strictEqual(s.fake.state.sent.filter((x) => x.code === 29).length, 1);
  assert.ok(/maximum number of owners/.test(O.outcomeText(r)));
});

test('flow: a current name the CLI refuses (`,`) stops before the rename: it could not be restored', async () => {
  const s = setup({ fake: { name: 'Hill, top' } });
  const r = await s.clock.run(O.runLink(s.deps));
  assert.strictEqual(r.outcome, 'name-chars');
  assert.deepStrictEqual(cliSent(s.fake).map((x) => x.text), ['get name']);
  assert.strictEqual(s.store.get(NODE), null);
});

test('flow: cancel while waiting for the proof → the name is restored', async () => {
  let cancel = false;
  const s = setup({ isCancelled: () => cancel, status: (n) => { if (n >= 2) cancel = true; return { status: 'pending', nodes: [{ pubkey: NODE, status: 'pending' }] }; } });
  const r = await s.clock.run(O.runLink(s.deps));
  assert.strictEqual(r.outcome, 'cancelled');
  assert.strictEqual(r.restored, true);
  assert.strictEqual(s.fake.state.name, 'Hilltop');
});

test('flow: messages drained during the flow reach the page', async () => {
  const s = setup({ status: (n, fake) => {
    if (n === 1) fake.inject({ from: 'cc'.repeat(32), text: 'Coffee?' });
    const heard = n >= 2;
    return { status: 'pending', nodes: [{ pubkey: NODE, status: heard ? 'linked' : 'pending' }] };
  } });
  const r = await s.clock.run(O.runLink(s.deps));
  assert.strictEqual(r.outcome, 'linked');
  assert.deepStrictEqual(s.messages.map((m) => m.text), ['Coffee?']);
});

// ── 6. Warnings ─────────────────────────────────────────────────────────

test('warning: the factory password `password` is flagged locally after an admin login, and only then', async () => {
  const a = setup({ password: 'password' });
  await a.clock.run(O.runLink(a.deps));
  assert.deepStrictEqual(a.warns, ['default-password']);
  const b = setup({ password: 'S3cret!', fake: { adminPassword: 'S3cret!' } });
  await b.clock.run(O.runLink(b.deps));
  assert.deepStrictEqual(b.warns, []);
  const c = setup({ password: 'password', fake: { adminPassword: 'other' } });
  await c.clock.run(O.runLink(c.deps));
  assert.deepStrictEqual(c.warns, [], 'not after a failed login');
  assert.strictEqual(R.isDefaultPassword('password'), true);
  assert.strictEqual(R.isDefaultPassword('Password'), false);
});

test('warning: a password over 15 bytes (UTF-8) — only the first 15 are sent', async () => {
  assert.strictEqual(R.passwordBytes('æøå'), 6);
  assert.strictEqual(R.passwordWarning('123456789012345'), '');
  assert.ok(/15/.test(R.passwordWarning('1234567890123456')));
  assert.ok(/15/.test(R.passwordWarning('æøæøæøæø')), '16 bytes in 8 characters');
  // The flow warns and still tries: a node that stored the same first 15 bytes logs in.
  const s = setup({ password: '123456789012345-extra', fake: { adminPassword: '123456789012345' } });
  const r = await s.clock.run(O.runLink(s.deps));
  assert.deepStrictEqual(s.warns, ['long-password']);
  assert.strictEqual(r.outcome, 'linked');
  assert.deepStrictEqual(s.fake.state.loginPasswords, ['123456789012345']);
});

// ── 7. Containment and static checks ────────────────────────────────────

test('containment: the password never reaches the API, the store or the result', async () => {
  const pw = 'Zz-secret-91';
  const s = setup({ password: pw, fake: { adminPassword: pw, dieAfter: 'advert' } });
  const r = await s.clock.run(O.runLink(s.deps));
  const blob = JSON.stringify([s.api.issued, s.mem, r, s.steps.map((x) => [x.id, x.st, x.detail])]);
  assert.ok(!blob.includes(pw), 'leaked: ' + blob);
  assert.strictEqual(s.deps.password, null, 'the run dropped the caller\'s reference to the password');
});

test('restore offer: the text says where to find it (Done, then Restore name), never "below"', () => {
  const t = O.outcomeText({ outcome: 'error', restored: false });
  assert.ok(/Tap Done, then Restore name/.test(t), t);
  assert.ok(!/\b(below|above)\b/.test(t), t);
});

test('containment: a restore-only run drops the caller\'s reference too, also when it refuses', async () => {
  const s = setup({ fake: { dieAfter: 'advert' } });
  await s.clock.run(O.runLink(s.deps));
  const d = { session: R.createSession({ transport: s.fake.transport, pubkey: NODE, role: 'repeater', clock: s.clock }), store: s.store, clock: s.clock, node: s.deps.node, password: 'password' };
  await s.clock.run(s.fake.transport.connect());
  await s.clock.run(O.runRestore(d));
  assert.strictEqual(d.password, null);
  const d2 = Object.assign({}, d, { node: Object.assign({}, d.node, { role: 'room' }), password: 'x' });
  s.store.save({ pubkey: NODE, nodeName: 'Hilltop', originalName: 'Hilltop', role: 'repeater', at: 1 });
  await s.clock.run(O.runRestore(d2));
  assert.strictEqual(d2.password, null);
});

test('store: keeps only {pubkey, nodeName, originalName, role, at}, at most 20 records', () => {
  const mem = {};
  const st = O.createStore({ getItem: (k) => (k in mem ? mem[k] : null), setItem: (k, v) => { mem[k] = String(v); }, removeItem: (k) => { delete mem[k]; } });
  st.save({ pubkey: NODE.toUpperCase(), nodeName: 'Hilltop', originalName: 'Hilltop', role: 'Room', at: 5, password: 'x', code: CODE });
  assert.deepStrictEqual(JSON.parse(JSON.stringify(st.get(NODE))), { pubkey: NODE, nodeName: 'Hilltop', originalName: 'Hilltop', role: 'room', at: 5 });
  st.save({ pubkey: NODE, nodeName: 'Hilltop', originalName: 'Hilltop', role: 'sensor', at: 5 });
  assert.strictEqual(st.get(NODE).role, '', 'only repeater or room is kept as a role');
  for (let i = 0; i < 25; i++) st.save({ pubkey: String(i).padStart(2, '0').repeat(32), nodeName: 'n' + i, originalName: 'n' + i, at: 10 + i });
  assert.strictEqual(st.all().length, 20);
  assert.strictEqual(st.get(NODE), null, 'the oldest went first');
  st.clear('24'.repeat(32));
  assert.strictEqual(st.all().length, 19);
  const broken = O.createStore({ getItem: () => '{not json', setItem: () => { throw new Error('quota'); }, removeItem: () => {} });
  assert.strictEqual(broken.get(NODE), null);
  broken.save({ pubkey: NODE, originalName: 'x' });
});

test('static: no HTML strings from data, no hardcoded colours in the M2b CSS', () => {
  for (const f of ['remote-cli.js', 'account-oneclick.js']) {
    const src = fs.readFileSync(path.join(__dirname, 'public', f), 'utf8');
    assert.ok(!/innerHTML|insertAdjacentHTML|outerHTML|document\.write/.test(src), f + ' builds HTML from strings');
  }
  const css = fs.readFileSync(path.join(__dirname, 'public', 'account.css'), 'utf8');
  const m2b = css.slice(css.indexOf('/* #1018 M2b'));
  assert.ok(css.indexOf('/* #1018 M2b') >= 0, 'the M2b block exists');
  const decls = m2b.replace(/\/\*[\s\S]*?\*\//g, '');
  assert.ok(/var\(--/.test(decls), 'the M2b CSS uses theme variables');
  assert.ok(!/:[^;{}]*(#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(|\b(red|green|blue|orange|white|black)\b)/i.test(decls), 'hardcoded colour in the M2b CSS');
});

// ── 8. The M1b seam: #1070's real companion-link.js ──────────────────────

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
  // The shape before this fix: a link object AS window.CompanionLink (#1067
  // review G1) is not the module, and neither is a half namespace.
  assert.strictEqual(O.support({ navigator: nav, CompanionLink: fake.transport }).module, false);
  assert.strictEqual(O.support({ navigator: nav, CompanionLink: { serial() {}, bluetooth() {}, support() {} } }).module, false, 'errorText is used');
});

test('seam: a silent companion gets CompanionLink.errorText\'s timeout text, with the Bluetooth-firmware hint only on a USB link with Bluetooth offered', () => {
  const fake = FakeCompanion.create({ clock: makeClock(T0), nodeKey: NODE });
  const nav = fakeNavigator(fake);
  const silent = { outcome: 'silent', restored: null };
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
  test(`seam: the whole link and a restore run over #1070's real ${kind} link and the browser's ${kind === 'serial' ? 'Web Serial' : 'Web Bluetooth'} API`, async () => {
    const s = setup({ fake: { dieAfter: 'advert' }, link: (fake) => withBrowser(fakeNavigator(fake), true, () => O.openLink(ctx, kind)) });
    assert.strictEqual(s.link.kind, kind);
    assert.notStrictEqual(s.link, s.fake.transport, 'the real module\'s link, not the fake\'s');
    s.fake.state.sent.length = 0;
    await withBrowser(fakeNavigator(s.fake), true, () => s.clock.run(s.link.connect()));
    assert.strictEqual(s.link.connected(), true);
    const r = await s.clock.run(O.runLink(s.deps));
    assert.strictEqual(r.outcome, 'error', JSON.stringify(r));
    assert.strictEqual(r.restored, false);
    assert.deepStrictEqual(s.fake.state.cli.map((c) => c.text), ['get name', 'set name Hilltop ' + CODE, 'advert']);
    await s.clock.run(s.link.close());
    // The restore: a new tap, a new link, the same radio.
    const link2 = withBrowser(fakeNavigator(s.fake), true, () => O.openLink(ctx, kind));
    await withBrowser(fakeNavigator(s.fake), true, () => s.clock.run(link2.connect()));
    const d = { session: R.createSession({ transport: link2, pubkey: NODE, role: 'repeater', clock: s.clock }), store: s.store, clock: s.clock, node: s.deps.node, password: 'password' };
    const r2 = await s.clock.run(O.runRestore(d));
    assert.strictEqual(r2.outcome, 'restored', JSON.stringify(r2));
    assert.strictEqual(s.fake.state.name, 'Hilltop');
    assert.ok(s.fake.state.sent.every((x) => [2, 5, 10, 26, 29].includes(x.code)), 'frames: ' + s.fake.state.sent.map((x) => x.code));
    await s.clock.run(link2.close());
    assert.strictEqual(link2.connected(), false);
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

test('fake: a message the companion RECEIVES does not move its unique clock (3 queued before the login, the commands still run)', async () => {
  // #1067 review G2: the firmware's getCurrentTimeUnique() moves only when
  // the companion sends; a message from someone else keeps its sender's
  // timestamp. Stamping injected messages with it pushed the login ahead of
  // the first CLI line, which the node then dropped as a retry.
  const s = setup();
  for (let i = 0; i < 3; i++) s.fake.inject({ from: 'cc'.repeat(32), text: 'Message ' + i });
  const r = await s.clock.run(O.runLink(s.deps));
  assert.strictEqual(r.outcome, 'linked', JSON.stringify(r));
  assert.ok(s.fake.state.cli.every((c) => c.executed), 'cli: ' + JSON.stringify(s.fake.state.cli));
  assert.strictEqual(s.messages.length, 3);
});

test('texts: no status text carries Markdown backticks (they are shown with textContent)', () => {
  const outcomes = ['linked', 'restored', 'no-answer', 'silent', 'not-contact', 'fail', 'guest', 'issue-error', 'name-chars', 'rename-refused',
    'no-reply', 'refused', 'expired', 'timeout', 'cancelled', 'role-unknown', 'error'];
  for (const o of outcomes) {
    for (const restored of [null, true, false]) {
      const t = O.outcomeText({ outcome: o, restored, original: 'Hilltop', message: 'x' });
      assert.ok(!/`/.test(t), o + '/' + restored + ': ' + t);
    }
  }
  assert.ok(/run “set name Hilltop”, then “advert”/.test(O.outcomeText({ outcome: 'role-unknown', original: 'Hilltop' })));
});

(async () => {
  for (const t of queue) {
    try { await t.fn(); passed++; console.log('  ✓ ' + t.name); }
    catch (e) { failed++; console.error('  ✗ ' + t.name + ': ' + (e && e.stack || e)); }
  }
  console.log('\n' + passed + ' passed, ' + failed + ' failed\n');
  process.exit(failed ? 1 : 0);
})();
