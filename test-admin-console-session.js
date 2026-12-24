#!/usr/bin/env node
/* Unit tests for admin-console/session.js (gateway phase 2): one access check, CLI commands and key removal, with this
 * browser's stable key, run against a simulated
 * repeater (tests/fake-repeater.js) behind a fake gateway, with the real key
 * store (admin-console/keystore.js) in memory and the console's API faked.
 *
 * A "world" is what outlives a page: the key store's records, the repeater,
 * the server's reports and the WebSocket. A "page" is one key store and one
 * session over it, so a second page sees only what the first one saved.
 */
'use strict';

const assert = require('assert');
const MC = require('./public/mesh-crypto.js');
const MR = require('./public/mesh-remote.js');
const MS = require('./public/mesh-session.js');
const RM = require('./admin-console/remove.js');
const KS = require('./admin-console/keystore.js');
const SES = require('./admin-console/session.js');
const { createFakeRepeater, SEED_B } = require('./tests/fake-repeater.js');

const webcrypto = globalThis.crypto;
const mc = MC.createMeshCrypto(MC.webCryptoProvider(webcrypto));
const { fromHex, toHex } = MC;

const OBSERVER = 'b0'.repeat(32);
const ACCOUNT = '0123456789abcdef0123456789abcdef';
const ANSWER = 400;

let passed = 0, failed = 0;
const tests = [];
function test(name, fn) { tests.push([name, fn]); }

function memStore() {
  const m = new Map();
  return {
    async get(id) { const r = m.get(id); return r === undefined ? undefined : structuredClone(r); },
    async put(rec) { m.set(rec.id, structuredClone(rec)); },
    async del(id) { m.delete(id); },
    async all() { return Array.from(m.values(), (r) => structuredClone(r)); },
  };
}

// The key store's exclusive lock: one holder per name at a time.
function chainLock() {
  const chains = new Map();
  return function (name, fn) {
    const run = (chains.get(name) || Promise.resolve()).then(() => fn());
    chains.set(name, run.catch(() => {}));
    return run;
  };
}

async function identity(c) { return mc.identityFromSeed(fromHex(c.repeat(32))); }

// The server's matching of a list (cmd/server/accounts_adminkeys.go,
// explainAccessList, tested in Go): each entry to the first known key with
// its prefix that explains no earlier entry: telemetry, companions, reports.
function explain(w, hex) {
  const known = [];
  if (w.telemetry) known.push({ key: w.telemetry, known: 'telemetry' });
  w.companions.forEach((k) => known.push({ key: k, known: 'companion' }));
  w.reported.forEach((r) => known.push({ key: r.key, known: 'reported', report: r }));
  const used = known.map(() => false);
  const out = [];
  for (let i = 0; i < hex.length; i += 14) {
    const prefix = hex.slice(i, i + 12);
    const perms = parseInt(hex.slice(i + 12, i + 14), 16);
    const x = { prefix, perms, admin: (perms & 3) === 3, known: '', backAfterRemoval: false };
    for (let j = 0; j < known.length; j++) {
      if (used[j] || !known[j].key.startsWith(prefix)) continue;
      used[j] = true;
      x.known = known[j].known;
      x.key = known[j].key;
      if (known[j].report) {
        x.status = known[j].report.status;
        x.backAfterRemoval = known[j].report.status === 'removed' && known[j].report.reportedAt < Date.now();
      }
      break;
    }
    out.push(x);
  }
  return out;
}

// opts.clock: a fakeClock() for the session's timers and the repeater's
// copies (page() gives it to the session); real time without it.
async function world(opts) {
  opts = opts || {};
  const B = await mc.identityFromSeed(fromHex(SEED_B));
  const w = {
    B, node: toHex(B.pubKey), clock: opts.clock || null, store: memStore(), listeners: [], posts: [], calls: [], reports: [], heard: [],
    held: new Set(), telemetry: '', companions: [], reported: [], prevList: null, coOwners: false,
    storeLists: false, status: {}, onPost: null, ids: 0, lose: null, losing: false, drop: null, unsure: null, unaired: null,
    handling: Promise.resolve(),
  };
  let hashSeq = 0;
  w.emit = (msg) => w.listeners.slice().forEach((fn) => fn(msg));
  w.packet = (raw, hash) => {
    w.heard.push(raw);
    w.emit({ type: 'packet', data: { hash: hash || ('h' + (++hashSeq)), raw_hex: toHex(raw) } });
  };
  // w.lose: the numbers of the posts whose answers are lost on air.
  // The repeater still handles each such packet, as when no observer hears
  // its answer on a busy channel.
  w.fake = createFakeRepeater({ mc, MC, MR, identity: B, emit: (raw, hash) => { if (!w.losing) w.packet(raw, hash); },
    setTimer: w.clock ? w.clock.setTimer : undefined, opts: opts.fake || {} });
  w.listen = (fn) => {
    w.listeners.push(fn);
    return () => { w.listeners = w.listeners.filter((f) => f !== fn); };
  };
  w.tryLock = (name, fn) => {
    if (w.held.has(name)) return Promise.resolve(SES.BUSY);
    w.held.add(name);
    return Promise.resolve().then(fn).finally(() => w.held.delete(name));
  };
  const base = '/api/console/nodes/' + w.node + '/';
  w.api = async (method, path, body) => {
    w.calls.push([method, path]);
    if (method === 'GET' && path === base + 'admin-keys') {
      if (w.status.adminKeys) return { status: w.status.adminKeys, data: { error: 'no' } };
      return { status: 200, data: { keys: w.reported.map((r) => ({ key: r.key, status: r.status })), accessList: w.prevList, coOwners: w.coOwners, max: 20 } };
    }
    if (method === 'POST' && path === '/api/gateway/tx') {
      w.posts.push(body);
      const n = w.posts.length;
      if (w.refuse && w.refuse[n]) return w.refuse[n];
      const id = 'c' + (++w.ids) + '0'.repeat(31);
      // w.unsure: post number → how its result goes astray with no final
      // status, so the page cannot tell whether it went on air:
      // 'published' (the observer took it and never reported), 'unconfirmed'
      // (no PUBACK in time), 'gap' (the live feed dropped meanwhile),
      // 'unknown' (the observer could not tell), 'connlost' (the publish
      // failed after the PUBLISH was written), 'silent' (no status at
      // all), 'lost' (the POST's answer is lost), 'proxy504' (a proxy
      // answers 504 for a request CoreScope queued) or 'proxy503' (a proxy
      // answers 503 with a JSON error of its own for one). 'nosource':
      // CoreScope had no connection to the broker, so it never went out.
      // 'busy503': CoreScope's own queue-full 503, marked queued: false, so
      // nothing was queued.
      // w.unaired: the numbers of those that really did not go on air.
      const unsure = w.unsure && w.unsure[n];
      if (unsure === 'busy503') return { status: 503, data: { error: 'the gateway is busy, please try again', queued: false } };
      setTimeout(async () => {
        if (!['silent', 'lost', 'proxy504', 'proxy503'].includes(unsure)) w.emit({ type: 'downlink_result', data: { id, status: 'published' } });
        // w.drop: the numbers of the posts the observer drops, never on air.
        if (w.drop && w.drop.has(n)) { w.emit({ type: 'downlink_result', data: { id, status: 'dropped', reason: 'budget' } }); return; }
        if (unsure === 'nosource') { w.emit({ type: 'downlink_result', data: { id, status: 'publish_failed', reason: 'source_not_connected' } }); return; }
        if (unsure === 'connlost') w.emit({ type: 'downlink_result', data: { id, status: 'publish_failed', reason: 'publish_failed' } });
        if (unsure === 'unconfirmed') w.emit({ type: 'downlink_result', data: { id, status: 'publish_failed', reason: 'publish_timeout' } });
        if (unsure === 'gap') w.emit({ type: MS.FEED_GAP });
        if (unsure === 'unknown') w.emit({ type: 'downlink_result', data: { id, status: 'unknown' } });
        if (w.unaired && w.unaired.has(n)) return;
        if (!unsure) w.emit({ type: 'downlink_result', data: { id, status: 'sent' } });
        // The repeater handles one packet at a time, as the firmware's loop
        // does. w.losing is one flag, so a post whose handling ended while
        // the next one was handled cleared it, and let through an answer
        // that was meant to be lost.
        const handled = w.handling.then(async () => {
          if (w.onPost) await w.onPost(n, fromHex(body.tx));
          w.losing = !!(w.lose && w.lose.has(n));
          try { await w.fake.handle(fromHex(body.tx)); } finally { w.losing = false; }
        });
        w.handling = handled.catch(() => {});
        await handled;
      }, 5);
      if (unsure === 'lost') throw new Error('the answer was lost');
      if (unsure === 'proxy504') return { status: 504, data: null };
      if (unsure === 'proxy503') return { status: 503, data: { error: 'Upstream unavailable' } };
      return { status: 202, data: { id } };
    }
    if (method === 'POST' && path === base + 'explain-access-list') {
      if (w.status.explain) return { status: w.status.explain, data: w.status.explainData || null };
      return { status: 200, data: { entries: explain(w, body.entries), coOwners: w.coOwners } };
    }
    if (method === 'POST' && (path === base + 'admin-keys' || path === base + 'access-list')) {
      const what = path.slice(base.length);
      w.reports.push([what, body]);
      if (w.status.report === 'throw') throw new Error('offline');
      if (what === 'access-list' && w.storeLists) {
        w.prevList = { readAt: Date.now(), entries: explain(w, body.entries) };
      }
      return { status: w.status.report || 202, data: { requestId: 'r' + w.reports.length } };
    }
    throw new Error('unexpected ' + method + ' ' + path);
  };
  return w;
}

// The Web Lock a page's session takes for the node: by the node and the
// key, not the account.
// p.key is ensureKey's summary: its pubKey is already hex.
function sessionLock(w, p) { return 'mv-node-session:' + w.node + ':' + p.key.pubKey; }

// One page: a key store over the world's records, unlocked, with this
// browser's key for the repeater, and a session. account: the console's
// account for the page (ACCOUNT unless given).
async function page(w, over, account) {
  const ks = KS.create({ crypto: webcrypto, meshCrypto: MC, store: w.store, lock: chainLock() });
  // The same admin passkey on every page: the same key for the repeater.
  const handle = await ks.unlock(account || ACCOUNT, new Uint8Array(32).fill(0x5a));
  const key = await handle.ensureKey(w.node);
  const p = { ks, handle, key, said: [] };
  const clock = w.clock || { now: Date.now, setTimer: setTimeout, clearTimer: clearTimeout };
  p.session = SES.create(Object.assign({
    handle, node: w.node, api: w.api, tryLock: w.tryLock, listen: w.listen,
    now: clock.now, sleep: () => Promise.resolve(), setTimer: clock.setTimer, clearTimer: clock.clearTimer,
    random: async (n) => webcrypto.getRandomValues(new Uint8Array(n)), answerMs: ANSWER, // a Promise, as the page's may be
  }, over));
  // full: log in also with a key enrolled here.
  p.check = (full) => p.session.check(OBSERVER, 3000, (text, kind) => p.said.push([kind, text]), full);
  p.command = (text, pathFirst) => p.session.command(OBSERVER, text, 3000, (t, kind) => p.said.push([kind, t]), pathFirst);
  p.remove = (rows, prefixes, pathFirst) => p.session.remove(OBSERVER, rows, prefixes, 3000, (t, kind) => p.said.push([kind, t]), pathFirst);
  p.checks = async () => SES.decodeChecks((await handle.updateState(w.node, (c) => c)).checks);
  p.status = async () => (await handle.listKeys()).filter((k) => k.nodePub === w.node)[0].status;
  return p;
}

// What a packet the console sent says, opened with the repeater's side.
async function opened(w, p, i) {
  const pkt = MR.parsePacket(fromHex(w.posts[i].tx));
  const secret = await mc.sharedSecret(w.B, fromHex(p.key.pubKey));
  const off = pkt.payloadType === MR.PAYLOAD.ANON_REQ ? 33 : 2;
  return { pkt, plain: await mc.macThenDecrypt(secret, pkt.payload.subarray(off)) };
}

test('a first check: PATH, blank login, access list; the key counts as enrolled and is reported', async () => {
  const w = await world();
  const companion = await identity('c1');
  const tele = await identity('d1');
  w.companions = [toHex(companion.pubKey)];
  w.telemetry = toHex(tele.pubKey);
  const p = await page(w);
  await w.fake.setperm(toHex(companion.pubKey), 3);
  await w.fake.setperm(toHex(tele.pubKey), 1);
  await w.fake.setperm(p.key.pubKey, 3); // the owner's setperm
  assert.strictEqual(await p.status(), 'pending');
  const out = await p.check();
  assert.strictEqual(out.outcome, 'list', JSON.stringify(out));
  assert.deepStrictEqual([out.blocked, out.enrolled, out.enrolledNow, out.coOwners], [false, true, true, false]);
  assert.strictEqual(out.firstList, true, 'the account had no list for this node');
  assert.deepStrictEqual(out.reports, { status: 'queued', list: 'queued' });
  assert.strictEqual(out.login.isAdmin, true);
  assert.deepStrictEqual(out.rows.map((r) => [r.prefix, r.who, r.admin, r.isNew, r.flag, r.blocks]), [
    [toHex(companion.pubKey).slice(0, 12), 'companion', true, true, false, false],
    [toHex(tele.pubKey).slice(0, 12), 'telemetry', false, false, false, false],
    [p.key.pubKey.slice(0, 12), 'own', true, true, false, false],
  ]);
  assert.strictEqual(await p.status(), 'enrolled');
  const wire = toHex(companion.pubKey).slice(0, 12) + '03' + toHex(tele.pubKey).slice(0, 12) + '01' + p.key.pubKey.slice(0, 12) + '03';
  assert.deepStrictEqual(w.reports, [['admin-keys', { key: p.key.pubKey, status: 'enrolled' }], ['access-list', { entries: wire }]]);
  // Three packets, all through the observer to the repeater, DIRECT with no hops.
  assert.strictEqual(w.posts.length, 3);
  const sent = [];
  for (let i = 0; i < 3; i++) {
    assert.strictEqual(w.posts[i].observer, OBSERVER);
    assert.strictEqual(w.posts[i].target, w.node);
    sent.push(await opened(w, p, i));
  }
  // No hops at 2-byte hashes: path length 0x40.
  assert.deepStrictEqual(sent.map((s) => [s.pkt.payloadType, s.pkt.routeType, s.pkt.path.length, s.pkt.hashSize]),
    [[MR.PAYLOAD.PATH, MR.ROUTE.DIRECT, 0, 2], [MR.PAYLOAD.ANON_REQ, MR.ROUTE.DIRECT, 0, 2], [MR.PAYLOAD.REQ, MR.ROUTE.DIRECT, 0, 2]]);
  assert.strictEqual(sent[0].plain[0], 0x40, 'the PATH carries an empty path at 2-byte hashes');
  assert.strictEqual(sent[1].plain.subarray(4).every((b) => b === 0), true, 'a blank login');
  const loginTs = MC.readU32le(sent[1].plain, 0);
  const tag = MC.readU32le(sent[2].plain, 0);
  assert.strictEqual(sent[2].plain[4], MR.REQ_TYPE_GET_ACCESS_LIST);
  assert.ok(tag > loginTs, 'timestamps rise');
  // The checks were saved with the key: the list's tag (the login's
  // timestamp is not a tag), one block per packet, the login answer's clock.
  const c = await p.checks();
  assert.deepStrictEqual(c.tags, [tag]);
  assert.strictEqual(c.blocks.length, 3);
  const mine = [];
  for (let i = 0; i < 3; i++) {
    const pkt = MR.parsePacket(fromHex(w.posts[i].tx));
    mine.push(...SES.blockPrefixes(pkt.payload.subarray(pkt.payloadType === MR.PAYLOAD.ANON_REQ ? 33 : 2)));
  }
  assert.deepStrictEqual(c.blocks, mine);
  assert.strictEqual(c.loginClock, out.login.timestamp);
  assert.deepStrictEqual(p.said.filter((s) => /^(Sending a PATH|Logging in|Reading the access)/.test(s[1])).map((s) => s[1]), [
    'Sending a PATH, so the repeater answers this key directly…',
    'Logging in with your admin key…',
    'Reading the access list…',
  ]);
  assert.strictEqual(w.listeners.length, 0, 'the WebSocket is let go');
});

test('an admin entry nobody explains, new since the last list, keeps the key pending; the next check knows it from the list', async () => {
  const w = await world();
  w.storeLists = true;
  const stranger = await identity('e1');
  const p = await page(w);
  await w.fake.setperm(p.key.pubKey, 3);
  await w.fake.setperm(toHex(stranger.pubKey), 3);
  let out = await p.check();
  assert.strictEqual(out.outcome, 'list');
  assert.deepStrictEqual([out.blocked, out.enrolled, out.enrolledNow, out.firstList], [true, false, false, true]);
  assert.deepStrictEqual(out.reports, { status: 'none', list: 'queued' });
  const row = out.rows[1];
  assert.deepStrictEqual([row.who, row.isNew, row.flag, row.blocks], ['unknown', true, true, true]);
  assert.strictEqual(await p.status(), 'pending');
  out = await p.check();
  assert.deepStrictEqual([out.blocked, out.enrolled, out.enrolledNow, out.firstList], [false, true, true, false],
    'the next check compares with the stored list');
  assert.deepStrictEqual([out.rows[1].who, out.rows[1].isNew, out.rows[1].flag, out.rows[1].blocks], ['unknown', false, true, false],
    'still flagged as unknown, but no longer new');
  assert.strictEqual(await p.status(), 'enrolled');
});

test('a stored list without entries is no earlier list: every admin entry is new, and the outcome says it is the first', async () => {
  const w = await world();
  const stranger = await identity('e4');
  w.prevList = { readAt: 2, entries: null };
  const p = await page(w);
  await w.fake.setperm(p.key.pubKey, 3);
  await w.fake.setperm(toHex(stranger.pubKey), 3);
  const out = await p.check();
  assert.deepStrictEqual([out.outcome, out.blocked, out.firstList], ['list', true, true]);
  assert.deepStrictEqual(out.rows.map((r) => [r.who, r.isNew, r.blocks]), [['own', true, false], ['unknown', true, true]]);
});

test('a key another browser reported shows as reported, and blocks while it is new; one reported removed that is back is flagged', async () => {
  const w = await world();
  const other = await identity('e2');
  const back = await identity('e3');
  w.reported = [{ key: toHex(other.pubKey), status: 'pending', reportedAt: 1 }, { key: toHex(back.pubKey), status: 'removed', reportedAt: 1 }];
  w.prevList = { readAt: 2, entries: [{ prefix: toHex(back.pubKey).slice(0, 12), perms: 3, admin: true }] };
  w.coOwners = true;
  const p = await page(w);
  await w.fake.setperm(p.key.pubKey, 3);
  await w.fake.setperm(toHex(other.pubKey), 3);
  await w.fake.setperm(toHex(back.pubKey), 3);
  const out = await p.check();
  assert.deepStrictEqual(out.rows.map((r) => [r.who, r.status, r.isNew, r.flag, r.blocks, r.backAfterRemoval]), [
    ['own', '', true, false, false, false],
    ['reported', 'pending', true, false, true, false],
    ['reported', 'removed', false, true, false, true],
  ]);
  assert.strictEqual(out.blocked, true);
  assert.strictEqual(out.firstList, false, 'an earlier list was stored');
  assert.strictEqual(out.coOwners, true);
  assert.strictEqual(await p.status(), 'pending');
});

test('a guest answer is not admin: the check ends after the login, and asks for no list', async () => {
  const w = await world();
  const p = await page(w); // never enrolled: the blank login gets guest access
  const out = await p.check();
  assert.strictEqual(out.outcome, 'not_admin');
  assert.strictEqual(out.login.isAdmin, false);
  assert.strictEqual(w.posts.length, 2);
  assert.strictEqual(w.reports.length, 0);
  assert.strictEqual((await p.checks()).loginClock, out.login.timestamp, 'the login clock is kept all the same');
});

test('a login answer without admin, for a key enrolled here: the key steps back to pending, here and on the account', async () => {
  // Enrolled here, but the node no longer has the key as admin: a full check.
  let w = await world();
  let p = await page(w);
  await p.handle.setStatus(w.node, 'enrolled');
  let out = await p.check(true);
  assert.deepStrictEqual([out.outcome, out.login.isAdmin, out.steppedBack, out.report], ['not_admin', false, true, 'queued']);
  assert.strictEqual(await p.status(), 'pending');
  assert.deepStrictEqual(w.reports, [['admin-keys', { key: p.key.pubKey, status: 'pending' }]]);
  assert.deepStrictEqual(typesOf(w.posts), [MR.PAYLOAD.PATH, MR.PAYLOAD.ANON_REQ], 'no list asked for');
  // The next check logs in by itself, as the key is no longer enrolled here.
  out = await p.check();
  assert.deepStrictEqual([out.outcome, out.steppedBack, out.report], ['not_admin', undefined, undefined]);
  assert.deepStrictEqual(typesOf(w.posts.slice(2)), [MR.PAYLOAD.PATH, MR.PAYLOAD.ANON_REQ]);
  assert.strictEqual(w.reports.length, 1, 'reported once');
  // A report that fails: said, and the key is pending here all the same.
  for (const r of [500, 'throw']) {
    w = await world();
    w.status.report = r;
    p = await page(w);
    await p.handle.setStatus(w.node, 'enrolled');
    out = await p.check(true);
    assert.deepStrictEqual([out.outcome, out.steppedBack, out.report], ['not_admin', true, 'failed'], String(r));
    assert.strictEqual(await p.status(), 'pending', String(r));
  }
  // A pending key, or one whose removal was asked for: it stays as it is,
  // and nothing is reported.
  for (const status of ['pending', 'removal_requested']) {
    w = await world();
    p = await page(w);
    await p.handle.setStatus(w.node, status);
    out = await p.check(true);
    assert.deepStrictEqual([out.outcome, out.steppedBack, out.report], ['not_admin', undefined, undefined], status);
    assert.strictEqual(await p.status(), status);
    assert.deepStrictEqual(w.reports, [], status);
  }
  // An admin answer for a key enrolled here changes nothing.
  w = await world();
  p = await page(w);
  await w.fake.setperm(p.key.pubKey, 3);
  await p.handle.setStatus(w.node, 'enrolled');
  out = await p.check(true);
  assert.deepStrictEqual([out.outcome, out.login.isAdmin, out.steppedBack], ['list', true, undefined]);
  assert.strictEqual(await p.status(), 'enrolled');
  assert.deepStrictEqual(w.reports.map((r) => r[0]), ['access-list']);
});

test('a login answer without admin, for a key pending here that the account still has as enrolled: pending is reported again', async () => {
  // The step back's report failed, so the account kept enrolled.
  let w = await world();
  w.status.report = 429;
  let p = await page(w);
  w.reported = [{ key: p.key.pubKey, status: 'enrolled', reportedAt: 1 }];
  await p.handle.setStatus(w.node, 'enrolled');
  let out = await p.check(true);
  assert.deepStrictEqual([out.outcome, out.steppedBack, out.report], ['not_admin', true, 'failed']);
  assert.strictEqual(await p.status(), 'pending');
  // The next check reports it again; the key is not stepped back twice.
  delete w.status.report;
  out = await p.check();
  assert.deepStrictEqual([out.outcome, out.login.isAdmin, out.steppedBack, out.report], ['not_admin', false, undefined, 'queued']);
  assert.strictEqual(await p.status(), 'pending');
  assert.deepStrictEqual(w.reports, [['admin-keys', { key: p.key.pubKey, status: 'pending' }], ['admin-keys', { key: p.key.pubKey, status: 'pending' }]]);
  assert.deepStrictEqual(typesOf(w.posts.slice(2)), [MR.PAYLOAD.PATH, MR.PAYLOAD.ANON_REQ], 'no list asked for, and nothing more on air');
  assert.strictEqual(w.calls.filter((c) => c[0] === 'GET').length, 2, 'no extra read: one per check');
  // Once the account has it as pending, nothing more is reported.
  w.reported[0].status = 'pending';
  out = await p.check();
  assert.deepStrictEqual([out.outcome, out.steppedBack, out.report], ['not_admin', undefined, undefined]);
  assert.strictEqual(w.reports.length, 2);
  // A report again that fails: said, and the key stays pending here.
  for (const r of [500, 'throw']) {
    w = await world();
    w.status.report = r;
    p = await page(w);
    w.reported = [{ key: p.key.pubKey, status: 'enrolled', reportedAt: 1 }];
    out = await p.check();
    assert.deepStrictEqual([out.outcome, out.steppedBack, out.report], ['not_admin', undefined, 'failed'], String(r));
    assert.strictEqual(await p.status(), 'pending', String(r));
    assert.deepStrictEqual(w.reports, [['admin-keys', { key: p.key.pubKey, status: 'pending' }]], String(r));
  }
  // The account's keys say nothing of this key as enrolled: nothing is
  // reported. Its own record pending or removed, none, another key
  // enrolled, or no keys in the answer at all.
  const other = await identity('e5');
  const cases = {
    pending: (k) => [{ key: k, status: 'pending', reportedAt: 1 }],
    removed: (k) => [{ key: k, status: 'removed', reportedAt: 1 }],
    none: () => [],
    'another key': () => [{ key: toHex(other.pubKey), status: 'enrolled', reportedAt: 1 }],
    'no keys': null,
  };
  for (const [name, keys] of Object.entries(cases)) {
    w = await world();
    if (!keys) {
      const api = w.api;
      w.api = async (method, path, body) => {
        const r = await api(method, path, body);
        if (method === 'GET') delete r.data.keys;
        return r;
      };
    }
    p = await page(w);
    if (keys) w.reported = keys(p.key.pubKey);
    out = await p.check();
    assert.deepStrictEqual([out.outcome, out.steppedBack, out.report], ['not_admin', undefined, undefined], name);
    assert.strictEqual(await p.status(), 'pending', name);
    assert.deepStrictEqual(w.reports, [], name);
  }
  // No answer from the account, no check: it ends before anything goes on
  // air, so there is no login answer to report.
  w = await world();
  w.status.adminKeys = 500;
  p = await page(w);
  w.reported = [{ key: p.key.pubKey, status: 'enrolled', reportedAt: 1 }];
  out = await p.check();
  assert.deepStrictEqual([out.outcome, out.step, out.status], ['error', 'start', 500]);
  assert.deepStrictEqual([w.posts.length, w.reports.length], [0, 0]);
  // A key whose removal was asked for keeps that status, here and on the
  // account, though the account has it as enrolled.
  w = await world();
  p = await page(w);
  await p.handle.setStatus(w.node, 'removal_requested');
  w.reported = [{ key: p.key.pubKey, status: 'enrolled', reportedAt: 1 }];
  out = await p.check();
  assert.deepStrictEqual([out.outcome, out.steppedBack, out.report], ['not_admin', undefined, undefined]);
  assert.strictEqual(await p.status(), 'removal_requested');
  assert.deepStrictEqual(w.reports, []);
  // A key enrolled here and on the account steps back once, with one report.
  w = await world();
  p = await page(w);
  await p.handle.setStatus(w.node, 'enrolled');
  w.reported = [{ key: p.key.pubKey, status: 'enrolled', reportedAt: 1 }];
  out = await p.check(true);
  assert.deepStrictEqual([out.outcome, out.steppedBack, out.report], ['not_admin', true, 'queued']);
  assert.deepStrictEqual(w.reports, [['admin-keys', { key: p.key.pubKey, status: 'pending' }]]);
  // An admin answer for a pending key the account has as enrolled: the
  // list enrols it again, and no pending is reported.
  w = await world();
  p = await page(w);
  await w.fake.setperm(p.key.pubKey, 3);
  w.reported = [{ key: p.key.pubKey, status: 'enrolled', reportedAt: 1 }];
  out = await p.check();
  assert.deepStrictEqual([out.outcome, out.login.isAdmin, out.enrolledNow, out.steppedBack, out.report], ['list', true, true, undefined, undefined]);
  assert.deepStrictEqual(w.reports.map((r) => [r[0], r[1].status]), [['admin-keys', 'enrolled'], ['access-list', undefined]]);
});

test('no login answer, or no list (24 entries or more): said so, with the transport\'s text', async () => {
  let w = await world({ fake: { silent: 'login' } }); // a guest password: a blank login gets no answer
  let p = await page(w);
  let out = await p.check();
  assert.strictEqual(out.outcome, 'no_login');
  assert.strictEqual(out.status, 'sent');
  assert.strictEqual(out.text, MS.timeoutText(true, true, 'sent', 0));
  assert.strictEqual(out.knownKey, false, 'never taken: the setperm, not a replay');
  assert.strictEqual(w.posts.length, 2);

  w = await world();
  p = await page(w);
  await w.fake.setperm(p.key.pubKey, 3);
  for (let i = 0; i < 23; i++) await w.fake.setperm(toHex((await identity((0x10 + i).toString(16))).pubKey), 1);
  out = await p.check();
  assert.strictEqual(out.outcome, 'no_list');
  assert.strictEqual(out.status, 'sent');
  // No answer to the list request: a PATH and the request once more.
  assert.deepStrictEqual(typesOf(w.posts), [MR.PAYLOAD.PATH, MR.PAYLOAD.ANON_REQ, MR.PAYLOAD.REQ, MR.PAYLOAD.PATH, MR.PAYLOAD.REQ]);
  assert.strictEqual(w.reports.length, 0);
});

test('no login answer from a key the node took a login from before: knownKey, so the screen can suspect a replay', async () => {
  const silent = async (setup) => {
    const w = await world({ fake: { silent: 'login' } });
    const p = await page(w);
    await setup(w, p);
    return (await p.check(true)).knownKey; // a full check: only a login has a knownKey
  };
  assert.strictEqual(await silent(async () => {}), false);
  assert.strictEqual(await silent(async (w, p) => { await p.handle.setStatus(w.node, 'enrolled'); }), true, 'enrolled here');
  assert.strictEqual(await silent(async (w, p) => { await p.handle.setStatus(w.node, 'removal_requested'); }), false,
    'a removal asked for: silence is what it should bring');
  // As it really is, a key whose removal was asked for has a login
  // clock from when it was enrolled.
  assert.strictEqual(await silent(async (w, p) => {
    await p.handle.updateState(w.node, (c) => { const d = SES.decodeChecks(c); d.loginClock = 1700000000; return SES.encodeChecks(d); });
    await p.handle.setStatus(w.node, 'removal_requested');
  }), false, 'a removal asked for after a login answer: still no replay hint');
  assert.strictEqual(await silent(async (w, p) => {
    await p.handle.setStatus(w.node, 'removal_requested');
    w.reported = [{ key: p.key.pubKey, status: 'enrolled' }];
  }), false, 'a removal asked for here, though another device still reports it enrolled');
  assert.strictEqual(await silent(async (w, p) => {
    await p.handle.updateState(w.node, (c) => { const d = SES.decodeChecks(c); d.loginClock = 1700000000; return SES.encodeChecks(d); });
  }), true, 'a login answer here before');
  // Another device with the same admin passkey enrolled it.
  assert.strictEqual(await silent(async (w, p) => { w.reported = [{ key: p.key.pubKey, status: 'enrolled' }]; }), true);
  for (const status of ['pending', 'removed', 'removal_requested']) {
    assert.strictEqual(await silent(async (w, p) => { w.reported = [{ key: p.key.pubKey, status }]; }), false, status);
  }
  assert.strictEqual(await silent(async (w) => { w.reported = [{ key: 'ab'.repeat(32), status: 'enrolled' }]; }), false, 'another key');
});

test('a refused PATH ends the check before the login; a login answer whose random bytes are all zero is not taken', async () => {
  let w = await world();
  let p = await page(w);
  await w.fake.setperm(p.key.pubKey, 3);
  w.refuse = { 1: { status: 403, data: { error: 'no', reason: 'not_verified_owner' } } };
  let out = await p.check();
  assert.deepStrictEqual(out, { outcome: 'not_sent', step: 'path', text: 'Only a verified owner of this repeater can send to it.',
    status: 'http_403', retryAfter: null });
  assert.strictEqual(w.posts.length, 1);

  w = await world({ fake: { loginRandom: '00000000' } });
  p = await page(w);
  await w.fake.setperm(p.key.pubKey, 3);
  out = await p.check();
  assert.strictEqual(out.outcome, 'no_login');
});

test('a send CoreScope refused is not the node\'s silence: not_sent at the PATH, the login or the list, with its Retry-After', async () => {
  const TOO_MANY = (after) => ({ status: 429, data: { error: 'rate_limited' }, retryAfter: after });
  // The PATH refused: nothing more is sent.
  let w = await world();
  let p = await page(w);
  await w.fake.setperm(p.key.pubKey, 3);
  w.refuse = { 1: TOO_MANY('11') };
  assert.deepStrictEqual(await p.check(), { outcome: 'not_sent', step: 'path', text: 'Too many commands. Try again in 11 s.',
    status: 'http_429', retryAfter: 11 });
  assert.strictEqual(w.posts.length, 1);
  // The login refused after the PATH went out, also for a key the node took
  // a login from before: no replay to suspect, as nothing went out.
  w = await world();
  p = await page(w);
  await w.fake.setperm(p.key.pubKey, 3);
  await p.handle.updateState(w.node, (c) => { const d = SES.decodeChecks(c); d.loginClock = 1700000000; return SES.encodeChecks(d); });
  w.refuse = { 2: TOO_MANY('11') };
  assert.deepStrictEqual(await p.check(), { outcome: 'not_sent', step: 'login', text: 'Too many commands. Try again in 11 s.',
    status: 'http_429', retryAfter: 11 });
  assert.strictEqual(w.posts.length, 2);
  // The list request refused after an admin login; without a Retry-After.
  w = await world();
  p = await page(w);
  await w.fake.setperm(p.key.pubKey, 3);
  w.refuse = { 3: TOO_MANY(undefined) };
  assert.deepStrictEqual(await p.check(), { outcome: 'not_sent', step: 'list', text: 'Too many commands. Try again shortly.',
    status: 'http_429', retryAfter: null });
  assert.strictEqual(w.posts.length, 3);
  assert.deepStrictEqual(w.reports, [], 'no list read, so nothing reported');
  // A refusal by the instance's limit carries the window the server named;
  // the account's own carries none when none was named.
  w = await world();
  p = await page(w);
  await w.fake.setperm(p.key.pubKey, 3);
  w.refuse = { 2: { status: 429, data: { error: 'x', reason: 'rate_limited', window: 'instance' }, retryAfter: '40' } };
  assert.deepStrictEqual(await p.check(), { outcome: 'not_sent', step: 'login', text: 'Too many commands. Try again in 40 s.',
    status: 'http_429', retryAfter: 40, window: 'instance' });
  // Another refusal: not sent all the same. CoreScope's own queue-full 503
  // says queued: false, with its Retry-After. Signed out: signed_out.
  w = await world();
  p = await page(w);
  await w.fake.setperm(p.key.pubKey, 3);
  w.refuse = { 2: { status: 503, data: { error: 'the gateway is busy, please try again', queued: false }, retryAfter: '5' } };
  assert.deepStrictEqual(await p.check(), { outcome: 'not_sent', step: 'login', text: 'The gateway queue is full. Try again shortly.',
    status: 'http_503', retryAfter: 5 });
  // A 503 without the marker can be a proxy's after CoreScope queued the
  // login: not a refusal, so never not_sent.
  w = await world();
  p = await page(w);
  await w.fake.setperm(p.key.pubKey, 3);
  w.refuse = { 2: { status: 503, data: { error: 'Upstream unavailable' } } };
  assert.deepStrictEqual(await p.check(), { outcome: 'no_login', text: MS.lostAnswerText(503), status: 'network', knownKey: false });
  for (const n of [1, 2, 3]) {
    w = await world();
    p = await page(w);
    await w.fake.setperm(p.key.pubKey, 3);
    w.refuse = { [n]: { status: 401, data: { error: 'signed out' } } };
    assert.deepStrictEqual(await p.check(), { outcome: 'signed_out' }, 'a 401 at send ' + n);
  }
});

test('a key enrolled here reads the list without a login: the PATH and the list request, login null, the clock kept; full logs in', async () => {
  const w = await world();
  const p = await page(w);
  await w.fake.setperm(p.key.pubKey, 3);
  await p.handle.setStatus(w.node, 'enrolled');
  const clock = (await p.checks()).loginClock;
  let out = await p.check();
  assert.strictEqual(out.outcome, 'list', JSON.stringify(out));
  assert.strictEqual(out.login, null);
  assert.deepStrictEqual([out.enrolled, out.enrolledNow, out.blocked, out.reports.list], [true, false, false, 'queued']);
  assert.deepStrictEqual(out.rows.map((r) => [r.prefix, r.who]), [[p.key.pubKey.slice(0, 12), 'own']]);
  const kinds = [];
  for (let i = 0; i < w.posts.length; i++) kinds.push((await opened(w, p, i)).pkt.payloadType);
  assert.deepStrictEqual(kinds, [MR.PAYLOAD.PATH, MR.PAYLOAD.REQ], 'two packets, no login');
  assert.strictEqual((await p.checks()).loginClock, clock, 'no login answer, so the stored clock stays');
  assert.deepStrictEqual(p.said.filter((x) => /^(Sending a PATH|Logging in|Reading the access)/.test(x[1])).map((x) => x[1]),
    ['Sending a PATH, so the repeater answers this key directly…', 'Reading the access list…']);
  // full: the login all the same.
  out = await p.check(true);
  assert.strictEqual(out.outcome, 'list');
  assert.strictEqual(out.login.isAdmin, true);
  assert.strictEqual(w.posts.length, 5);
  assert.strictEqual((await opened(w, p, 3)).pkt.payloadType, MR.PAYLOAD.ANON_REQ);
  assert.strictEqual((await p.checks()).loginClock, out.login.timestamp);
  // A pending key, or one whose removal was asked for, logs in as before.
  for (const status of ['pending', 'removal_requested']) {
    const v = await world();
    const q = await page(v);
    await v.fake.setperm(q.key.pubKey, 3);
    await q.handle.setStatus(v.node, status);
    const o = await q.check();
    assert.strictEqual(o.outcome, 'list', status);
    assert.strictEqual(o.login.isAdmin, true, status);
    assert.strictEqual(v.posts.length, 3, status);
  }
});

test('without a login, no list is marked short and nothing is reported; a list request CoreScope refuses: not_sent at the list, short', async () => {
  // Enrolled here, but the node no longer has the key: it ignores the request.
  let w = await world();
  let p = await page(w);
  await p.handle.setStatus(w.node, 'enrolled');
  let out = await p.check();
  assert.deepStrictEqual([out.outcome, out.short, out.status], ['no_list', true, 'sent']);
  assert.strictEqual(out.text, MS.timeoutText(true, true, 'sent', 0));
  // Asked for again after a PATH, as in a full check: at most four packets.
  assert.deepStrictEqual(typesOf(w.posts), [MR.PAYLOAD.PATH, MR.PAYLOAD.REQ, MR.PAYLOAD.PATH, MR.PAYLOAD.REQ]);
  assert.deepStrictEqual(w.reports, []);
  // Its first answer lost: the list asked for again comes, still no login.
  w = await world();
  p = await page(w);
  await w.fake.setperm(p.key.pubKey, 3);
  await p.handle.setStatus(w.node, 'enrolled');
  w.lose = new Set([2]);
  out = await p.check();
  assert.deepStrictEqual([out.outcome, out.login, out.enrolled], ['list', null, true], JSON.stringify(out));
  assert.deepStrictEqual(typesOf(w.posts), [MR.PAYLOAD.PATH, MR.PAYLOAD.REQ, MR.PAYLOAD.PATH, MR.PAYLOAD.REQ]);
  // CoreScope refusing the PATH that asks again: not_sent at the list, short.
  w = await world();
  p = await page(w);
  await w.fake.setperm(p.key.pubKey, 3);
  await p.handle.setStatus(w.node, 'enrolled');
  w.lose = new Set([2]);
  w.refuse = { 3: { status: 429, data: { error: 'rate_limited' }, retryAfter: '40' } };
  assert.deepStrictEqual(await p.check(), { outcome: 'not_sent', step: 'list', text: 'Too many commands. Try again in 40 s.',
    status: 'http_429', retryAfter: 40, short: true });
  assert.strictEqual(w.posts.length, 3);
  // The same with a login: no short mark (the login said admin).
  w = await world();
  p = await page(w);
  await w.fake.setperm(p.key.pubKey, 3);
  for (let i = 0; i < 23; i++) await w.fake.setperm(toHex((await identity((0x10 + i).toString(16))).pubKey), 1);
  await p.handle.setStatus(w.node, 'enrolled');
  out = await p.check(true);
  assert.deepStrictEqual([out.outcome, out.short], ['no_list', undefined]);
  // The list request refused.
  w = await world();
  p = await page(w);
  await w.fake.setperm(p.key.pubKey, 3);
  await p.handle.setStatus(w.node, 'enrolled');
  w.refuse = { 2: { status: 429, data: { error: 'rate_limited' }, retryAfter: '40' } };
  assert.deepStrictEqual(await p.check(), { outcome: 'not_sent', step: 'list', text: 'Too many commands. Try again in 40 s.',
    status: 'http_429', retryAfter: 40, short: true });
  assert.strictEqual(w.posts.length, 2);
  w = await world();
  p = await page(w);
  await p.handle.setStatus(w.node, 'enrolled');
  w.refuse = { 2: { status: 401, data: { error: 'signed out' } } };
  assert.strictEqual((await p.check()).outcome, 'signed_out');
});

test('a list answer lost on air: a PATH again, then the list request once more with a later tag, which the repeater takes; the key enrolls', async () => {
  const w = await world();
  const p = await page(w);
  await w.fake.setperm(p.key.pubKey, 3);
  w.lose = new Set([3]); // the first list request's answer
  let afterFirst = null;
  w.onPost = (n) => { if (n === 4) afterFirst = w.fake.acl.get(p.key.pubKey).lastReqTs; };
  const out = await p.check();
  assert.strictEqual(out.outcome, 'list', JSON.stringify(out));
  assert.deepStrictEqual([out.blocked, out.enrolled, out.enrolledNow], [false, true, true]);
  assert.strictEqual(await p.status(), 'enrolled');
  assert.deepStrictEqual(w.reports.map((r) => r[0]), ['admin-keys', 'access-list']);
  assert.deepStrictEqual(typesOf(w.posts), [MR.PAYLOAD.PATH, MR.PAYLOAD.ANON_REQ, MR.PAYLOAD.REQ, MR.PAYLOAD.PATH, MR.PAYLOAD.REQ]);
  const sent = [];
  for (let i = 0; i < 5; i++) sent.push(await opened(w, p, i));
  assert.ok(sent.every((s) => s.pkt.routeType === MR.ROUTE.DIRECT && s.pkt.path.length === 0), 'all DIRECT with no hops');
  assert.strictEqual(sent[3].plain[0], 0x40, 'the PATH again carries an empty path, at 2-byte hashes');
  assert.deepStrictEqual([sent[2].plain[4], sent[4].plain[4]], [MR.REQ_TYPE_GET_ACCESS_LIST, MR.REQ_TYPE_GET_ACCESS_LIST]);
  const tags = [MC.readU32le(sent[2].plain, 0), MC.readU32le(sent[4].plain, 0)];
  assert.ok(tags[1] > tags[0], 'a later tag');
  // The repeater handled the first request, whose answer was lost, and
  // took the second all the same (MyMesh.cpp: a later timestamp).
  assert.strictEqual(afterFirst, tags[0]);
  assert.strictEqual(w.fake.acl.get(p.key.pubKey).lastReqTs, tags[1]);
  assert.deepStrictEqual((await p.checks()).tags, tags, 'both tags saved with the key');
  assert.deepStrictEqual(p.said.map((s) => s[1]).filter((t) => /^(Sending a PATH|Logging in|Reading the access|No answer yet)/.test(t)), [
    'Sending a PATH, so the repeater answers this key directly…',
    'Logging in with your admin key…',
    'Reading the access list…',
    'No answer yet. Sending a PATH again, so the repeater answers this key directly…',
    'No answer yet. Asking for the access list again…',
  ]);
  assert.deepStrictEqual([w.listeners.length, w.held.size], [0, 0]);
});

test('a list answer lost twice: no_list after the second request, with the transport\'s words; nothing reported', async () => {
  const w = await world();
  const p = await page(w);
  await w.fake.setperm(p.key.pubKey, 3);
  w.lose = new Set([3, 5]);
  const out = await p.check();
  assert.deepStrictEqual(out, { outcome: 'no_list', text: MS.timeoutText(true, true, 'sent', 0), status: 'sent' });
  assert.deepStrictEqual(typesOf(w.posts), [MR.PAYLOAD.PATH, MR.PAYLOAD.ANON_REQ, MR.PAYLOAD.REQ, MR.PAYLOAD.PATH, MR.PAYLOAD.REQ]);
  assert.strictEqual((await p.checks()).tags.length, 2);
  assert.deepStrictEqual(w.reports, []);
  assert.strictEqual(await p.status(), 'pending');
});

test('the list asked for again: CoreScope refusing its PATH or its request ends the check as not_sent at list, or signed out', async () => {
  const TOO_MANY = { status: 429, data: { error: 'rate_limited' }, retryAfter: '11' };
  const run = async (refuse) => {
    const w = await world();
    const p = await page(w);
    await w.fake.setperm(p.key.pubKey, 3);
    w.lose = new Set([3]);
    w.refuse = refuse;
    const out = await p.check();
    return { out, w };
  };
  for (const n of [4, 5]) {
    const { out, w } = await run({ [n]: TOO_MANY });
    assert.deepStrictEqual(out, { outcome: 'not_sent', step: 'list', text: 'Too many commands. Try again in 11 s.', status: 'http_429',
      retryAfter: 11 }, 'a 429 at send ' + n);
    assert.strictEqual(w.posts.length, n, 'nothing after it');
    assert.deepStrictEqual(w.reports, []);
  }
  let r = await run({ 5: { status: 503, data: { error: 'the gateway is busy, please try again', queued: false } } });
  assert.deepStrictEqual(r.out, { outcome: 'not_sent', step: 'list', text: 'The gateway queue is full. Try again shortly.', status: 'http_503',
    retryAfter: null });
  for (const n of [4, 5]) {
    r = await run({ [n]: { status: 401, data: { error: 'signed out' } } });
    assert.deepStrictEqual(r.out, { outcome: 'signed_out' }, 'a 401 at send ' + n);
  }
});

test('the list is asked for again only after a request that went on air; a PATH the observer drops ends it as no_list', async () => {
  // The observer drops the list request: nothing went on air, so no
  // silence of the node to retry.
  let w = await world();
  let p = await page(w);
  await w.fake.setperm(p.key.pubKey, 3);
  w.drop = new Set([3]);
  let out = await p.check();
  assert.deepStrictEqual(out, { outcome: 'no_list', text: 'The observer dropped it: its airtime for the hour is used up.', status: 'dropped' });
  assert.strictEqual(w.posts.length, 3);
  assert.ok(!p.said.some((s) => /^No answer yet/.test(s[1])), 'not asked again');
  // The answer lost, then the observer drops the PATH: the request is not
  // sent again without it.
  w = await world();
  p = await page(w);
  await w.fake.setperm(p.key.pubKey, 3);
  w.lose = new Set([3]);
  w.drop = new Set([4]);
  out = await p.check();
  assert.deepStrictEqual(out, { outcome: 'no_list', text: 'The observer dropped it: its airtime for the hour is used up.', status: 'dropped' });
  assert.deepStrictEqual(typesOf(w.posts), [MR.PAYLOAD.PATH, MR.PAYLOAD.ANON_REQ, MR.PAYLOAD.REQ, MR.PAYLOAD.PATH]);
});

test('nothing goes on air when another tab has the node, the session ended, the node is not the account\'s, or the observer is the node', async () => {
  const w = await world();
  const p = await page(w);
  await w.fake.setperm(p.key.pubKey, 3);
  w.held.add(sessionLock(w, p));
  assert.deepStrictEqual(await p.check(), { outcome: 'busy' });
  assert.strictEqual(w.calls.length, 0);
  w.held.clear();
  w.status.adminKeys = 401;
  assert.deepStrictEqual(await p.check(), { outcome: 'signed_out' });
  w.status.adminKeys = 404;
  assert.deepStrictEqual(await p.check(), { outcome: 'error', step: 'start', text: 'CoreScope could not read this node\'s keys (HTTP 404).', status: 404 });
  w.status.adminKeys = 0;
  assert.deepStrictEqual(await p.session.check(w.node.toUpperCase(), 3000, () => {}),
    { outcome: 'error', step: 'start', text: 'A repeater cannot be its own observer.' });
  assert.strictEqual(w.posts.length, 0);
  assert.strictEqual(w.held.size, 0, 'the node\'s lock is let go every time');
});

// One admin passkey gives one key for the node whatever account the
// console is signed in to (keystore.js), and two checks with one key must
// not overlap. So two tabs of one browser on different accounts (one of
// them opened before a hand-over signed the console in to another
// account) take the same lock: one runs, the other is busy.
test('one key, one check at a time: two tabs on different accounts with the same passkey', async () => {
  const w = await world();
  const a = await page(w);
  const b = await page(w, undefined, 'fedcba9876543210fedcba9876543210');
  assert.notStrictEqual(a.handle.account, b.handle.account);
  assert.match(a.key.pubKey, /^[0-9a-f]{64}$/);
  assert.strictEqual(a.key.pubKey, b.key.pubKey, 'one passkey, one key for the node');
  await w.fake.setperm(a.key.pubKey, 3);
  const outs = await Promise.all([a.check(), b.check()]);
  assert.deepStrictEqual(outs.map((o) => o.outcome === 'busy').sort(), [false, true], JSON.stringify(outs.map((o) => o.outcome)));
  assert.strictEqual(w.held.size, 0, 'the lock is let go');
  // Another passkey is another key, on the same account: its check runs
  // beside this key's, neither busy (the lock is not the node's alone).
  const ks = KS.create({ crypto: webcrypto, meshCrypto: MC, store: w.store, lock: chainLock() });
  const other = await ks.unlock(ACCOUNT, new Uint8Array(32).fill(0x6b));
  const otherKey = await other.ensureKey(w.node);
  assert.match(otherKey.pubKey, /^[0-9a-f]{64}$/);
  assert.notStrictEqual(otherKey.pubKey, a.key.pubKey);
  const c = SES.create({ handle: other, node: w.node, api: w.api, tryLock: w.tryLock, listen: w.listen,
    now: Date.now, sleep: () => Promise.resolve(), setTimer: setTimeout, clearTimer: clearTimeout,
    random: async (n) => webcrypto.getRandomValues(new Uint8Array(n)), answerMs: ANSWER });
  const both = await Promise.all([a.check(), c.check(OBSERVER, 3000, () => {})]);
  assert.deepStrictEqual(both.map((o) => o.outcome === 'busy'), [false, false], JSON.stringify(both.map((o) => o.outcome)));
  assert.strictEqual(w.held.size, 0, 'both locks are let go');
});

test('a key store that locks before or during a check: locked, and nothing more goes out', async () => {
  let w = await world();
  let p = await page(w);
  await w.fake.setperm(p.key.pubKey, 3);
  p.handle.lock();
  assert.deepStrictEqual(await p.check(), { outcome: 'locked' });
  assert.strictEqual(w.posts.length, 0);

  w = await world();
  p = await page(w);
  await w.fake.setperm(p.key.pubKey, 3);
  w.onPost = (n) => { if (n === 1) p.handle.lock(); };
  assert.deepStrictEqual(await p.check(), { outcome: 'locked' });
  assert.strictEqual(w.posts.length, 1, 'only the PATH');
  assert.strictEqual(w.listeners.length, 0);
});

test('when CoreScope cannot match the list: an error with the list, no status change and no reports', async () => {
  const w = await world();
  const p = await page(w);
  await w.fake.setperm(p.key.pubKey, 3);
  w.status.explain = 500;
  let out = await p.check();
  assert.deepStrictEqual([out.outcome, out.step, out.text, out.status], ['error', 'explain', 'CoreScope could not match the list (HTTP 500).', 500]);
  assert.deepStrictEqual(out.rows.map((r) => r.who), ['own']);
  assert.strictEqual(await p.status(), 'pending');
  assert.strictEqual(w.reports.length, 0);
  w.status.explain = 207;
  w.status.explainData = { entries: [], coOwners: false };
  out = await p.check();
  assert.deepStrictEqual([out.outcome, out.step, out.status], ['error', 'explain', 207], 'only a 200 is used, whatever its body');
  w.status.explain = 401;
  assert.deepStrictEqual(await p.check(), { outcome: 'signed_out' });
});

test('already enrolled: no new status report; after a removal request, a clean list enrolls the key again', async () => {
  const w = await world();
  const p = await page(w);
  await w.fake.setperm(p.key.pubKey, 3);
  await p.handle.setStatus(w.node, 'enrolled');
  let out = await p.session.check(OBSERVER, 3000); // no progress callback
  assert.strictEqual(out.outcome, 'list');
  assert.deepStrictEqual([out.enrolled, out.enrolledNow, out.reports.status, out.reports.list], [true, false, 'none', 'queued']);
  await p.handle.setStatus(w.node, 'removal_requested');
  w.status.report = 429;
  out = await p.check();
  assert.deepStrictEqual([out.enrolled, out.enrolledNow, out.reports.status, out.reports.list], [true, true, 'failed', 'failed']);
  assert.strictEqual(await p.status(), 'enrolled');
  w.status.report = 'throw';
  out = await p.check();
  assert.deepStrictEqual([out.outcome, out.reports.list], ['list', 'failed'], 'a report that cannot be sent');
});

test('a later page refuses a login answer the key took before: the login clock is kept with the key', async () => {
  const w = await world();
  const p1 = await page(w);
  await w.fake.setperm(p1.key.pubKey, 3);
  const first = await p1.check();
  assert.strictEqual(first.outcome, 'list');
  const oldAnswer = w.heard[0]; // the login answer (a PATH gets none)
  p1.handle.lock();
  const p2 = await page(w);
  assert.strictEqual(p2.key.pubKey, p1.key.pubKey, 'the same stable key');
  // A radio replays the old answer as the new login goes out.
  w.onPost = (n, tx) => {
    if (MR.parsePacket(tx).payloadType === MR.PAYLOAD.ANON_REQ) w.packet(oldAnswer, 'replayed');
  };
  const second = await p2.check(true); // the key is enrolled now: a full check logs in
  assert.strictEqual(second.outcome, 'list');
  assert.ok(second.login.timestamp > first.login.timestamp, 'the new answer, not the replayed one');
  const c = await p2.checks();
  assert.strictEqual(c.tags.length, 2, 'both pages\' tags');
  assert.strictEqual(c.blocks.length, 6, 'both pages\' blocks');
  assert.strictEqual(c.loginClock, second.login.timestamp);
});

// The repeater restarts without a battery-backed clock. Its ACL is
// in flash (ClientACL::save: key, role, saved path, secret); its clock and
// its replay state (last timestamps) are not, so it comes back with its
// clock at clock.
function restart(w, clock) {
  const acl = w.fake.acl;
  w.fake = createFakeRepeater({ mc, MC, MR, identity: w.B, clock, emit: (raw, hash) => w.packet(raw, hash) });
  for (const [k, c] of acl) w.fake.acl.set(k, { pub: c.pub, secret: c.secret, perms: c.perms, lastTs: 0, lastReqTs: 0, outPath: c.outPath });
}
const MAY_2024 = 1715731200; // 2024-05-15, the clock a RAK4631 came back with

test('a node whose clock went back after a restart: its login answer is not taken, and the check says it was behind; with the clock set, taken again', async () => {
  const w = await world();
  const p = await page(w);
  await w.fake.setperm(p.key.pubKey, 3);
  assert.strictEqual((await p.check()).outcome, 'list');
  const before = await p.checks();
  restart(w, MAY_2024);
  // A check without a login (the key is enrolled here) still reads the list:
  // its answer carries this key's tag, not a clock to compare.
  const short = await p.check();
  assert.deepStrictEqual([short.outcome, short.login], ['list', null], JSON.stringify(short));
  const reports = w.reports.length;
  const heard = w.heard.length;
  const posted = w.posts.length;
  const out = await p.check(true);
  assert.strictEqual(out.outcome, 'no_login', JSON.stringify(out));
  assert.deepStrictEqual([out.clockBehind, out.knownKey, out.status], [true, true, 'sent']);
  assert.strictEqual(out.text, MS.timeoutText(true, true, 'sent', 0), 'the transport\'s words stay in the outcome');
  assert.strictEqual(w.heard.length, heard + 1, 'the node answered the login');
  assert.strictEqual(w.posts.length, posted + 2, 'PATH and login: no list request after it');
  assert.strictEqual((await p.checks()).loginClock, before.loginClock, 'its clock is not kept');
  assert.strictEqual(w.reports.length, reports, 'nothing reported');
  assert.strictEqual(await p.status(), 'enrolled', 'the status stays');
  // The owner sets the node's clock (time <epoch> over USB): taken again.
  w.fake.clock = before.loginClock + 600;
  const again = await p.check(true);
  assert.strictEqual(again.outcome, 'list');
  assert.ok(!('clockBehind' in again));
  assert.strictEqual((await p.checks()).loginClock, again.login.timestamp);
});

test('an old login answer sent again reads the same as a clock behind, and is not taken; not said when the login never went out', async () => {
  const w = await world();
  const p = await page(w);
  await w.fake.setperm(p.key.pubKey, 3);
  assert.strictEqual((await p.check()).outcome, 'list');
  // Full checks: the key is enrolled now, and only a login is matched by its clock.
  const old = w.heard[0]; // the first check's login answer (a PATH gets none)
  assert.strictEqual((await p.check(true)).outcome, 'list', 'a later answer taken: the first is now behind');
  const before = await p.checks();
  // The node hears nothing more; a radio sends the old answer again.
  w.fake.handle = async () => {};
  w.onPost = (n, tx) => { if (MR.parsePacket(tx).payloadType === MR.PAYLOAD.ANON_REQ) w.packet(old, 'replayed-' + n); };
  let out = await p.check(true);
  assert.deepStrictEqual([out.outcome, out.clockBehind, out.status], ['no_login', true, 'sent'],
    'the console cannot tell it from a node that restarted, so the screen may only say an answer came with a clock behind');
  assert.strictEqual((await p.checks()).loginClock, before.loginClock, 'nothing taken');
  // The observer dropped the login after the old answer came: nothing of it
  // went on air, so no answer was the node's to it.
  w.onPost = async (n, tx) => {
    if (MR.parsePacket(tx).payloadType !== MR.PAYLOAD.ANON_REQ) return;
    w.packet(old, 'replayed-' + n);
    await new Promise((res) => setTimeout(res, 100));
    w.emit({ type: 'downlink_result', data: { id: 'c' + w.ids + '0'.repeat(31), status: 'dropped', reason: 'budget' } });
  };
  out = await p.check(true);
  assert.deepStrictEqual([out.outcome, out.status], ['no_login', 'dropped']);
  assert.ok(!('clockBehind' in out), JSON.stringify(out));
  // A node that stays silent: nothing is said of a clock.
  w.onPost = null;
  out = await p.check(true);
  assert.strictEqual(out.outcome, 'no_login');
  assert.ok(!('clockBehind' in out));
});

test('each packet\'s blocks, and the list request\'s tag, are saved with the key before the packet goes out', async () => {
  const w = await world();
  const p = await page(w);
  await w.fake.setperm(p.key.pubKey, 3);
  const at = [];
  w.onPost = async (n) => { at[n - 1] = await p.checks(); };
  const out = await p.check();
  assert.strictEqual(out.outcome, 'list');
  for (let i = 0; i < 3; i++) {
    const pkt = MR.parsePacket(fromHex(w.posts[i].tx));
    const blocks = SES.blockPrefixes(pkt.payload.subarray(pkt.payloadType === MR.PAYLOAD.ANON_REQ ? 33 : 2));
    assert.ok(blocks.length > 0 && blocks.every((b) => at[i].blocks.includes(b)), 'packet ' + i + '\'s blocks');
  }
  const tag = MC.readU32le((await opened(w, p, 2)).plain, 0);
  assert.deepStrictEqual([at[1].tags, at[2].tags], [[], [tag]]);
});

// A good admin login answer from the repeater, made by the test: the
// repeater does not know the key, so only this could answer its login.
async function forgedLogin(w, p, clock) {
  const secret = await mc.sharedSecret(w.B, fromHex(p.key.pubKey));
  const body = MC.concat(MC.u32le(clock), fromHex('0000'), new Uint8Array([1, 3]), fromHex('a1b2c3d4'), new Uint8Array([2]));
  return MR.encodePacket({ routeType: MR.ROUTE.FLOOD, payloadType: MR.PAYLOAD.RESPONSE, path: [],
    payload: await MR.sealDatagram(mc, w.B.pubKey, fromHex(p.key.pubKey), secret, body) });
}

test('a later page refuses what earlier ones left with the key: a packet carrying a block it sealed, a login answer whose clock is a tag it sent', async () => {
  const outcomes = {};
  for (const left of ['nothing', 'its blocks', 'its clock as a tag']) {
    const w = await world({ fake: { silent: 'login' } });
    const p = await page(w);
    const clock = w.fake.clock + 1000;
    const forged = await forgedLogin(w, p, clock);
    // Stands in for what an earlier page saved. No packet the key sends is
    // a good login answer; the forged one makes the guard visible.
    await p.handle.updateState(w.node, (c) => {
      const d = SES.decodeChecks(c);
      if (left === 'its blocks') d.blocks.push(...SES.blockPrefixes(MR.parsePacket(forged).payload.subarray(2)));
      if (left === 'its clock as a tag') d.tags.push(clock);
      return SES.encodeChecks(d);
    });
    w.onPost = (n, tx) => { if (MR.parsePacket(tx).payloadType === MR.PAYLOAD.ANON_REQ) w.packet(forged, 'forged'); };
    outcomes[left] = (await p.check()).outcome;
  }
  assert.deepStrictEqual(outcomes, { 'nothing': 'no_list', 'its blocks': 'no_login', 'its clock as a tag': 'no_login' },
    'taken (then no list, as the repeater does not know the key) only when nothing was left');
});

// --- CLI ---

const cText = (plain) => { const b = plain.subarray(5); const e = b.indexOf(0); return new TextDecoder().decode(e >= 0 ? b.subarray(0, e) : b); };
const VER = 'v1.19.0-fake (Build: 08-Dec-2026)';

test('a command after a check: one TXT_MSG typed CLI_COMMAND with a random prefix, DIRECT; the reply without it; the clock kept', async () => {
  const w = await world();
  const p = await page(w);
  await w.fake.setperm(p.key.pubKey, 3);
  const checked = await p.check();
  assert.strictEqual(checked.outcome, 'list');
  const before = await p.checks();
  const out = await p.command('  ver  ');
  assert.deepStrictEqual([out.outcome, out.text], ['reply', VER], JSON.stringify(out));
  assert.ok(typeof out.ms === 'number' && out.ms >= 0);
  assert.strictEqual(w.posts.length, 4, 'one packet, no PATH before it');
  assert.deepStrictEqual([w.posts[3].observer, w.posts[3].target], [OBSERVER, w.node]);
  const s = await opened(w, p, 3);
  assert.deepStrictEqual([s.pkt.payloadType, s.pkt.routeType, s.pkt.path.length, s.pkt.hashSize], [MR.PAYLOAD.TXT_MSG, MR.ROUTE.DIRECT, 0, 2]);
  assert.strictEqual(s.plain[4], MR.TXT_TYPE_CLI_COMMAND << 2);
  const sent = cText(s.plain);
  assert.match(sent, /^[0-9A-Za-z]{2}\|ver$/, 'trimmed, after a two-character prefix');
  assert.deepStrictEqual(w.fake.commands, [sent]);
  assert.ok(MC.readU32le(s.plain, 0) > before.tags[0], 'its timestamp follows the list request\'s');
  const reply = MR.parsePacket(w.heard[w.heard.length - 1]);
  assert.strictEqual(reply.payloadType, MR.PAYLOAD.TXT_MSG);
  assert.strictEqual(reply.routeType, MR.ROUTE.DIRECT, 'the check\'s PATH stands');
  const after = await p.checks();
  assert.ok(after.loginClock > checked.login.timestamp, 'the reply\'s clock is kept');
  assert.deepStrictEqual(after.tags, before.tags, 'a command is no tag');
  assert.deepStrictEqual(after.blocks.slice(0, before.blocks.length), before.blocks);
  assert.deepStrictEqual(after.blocks.slice(before.blocks.length), SES.blockPrefixes(s.pkt.payload.subarray(2)), 'its blocks are saved');
  assert.deepStrictEqual(p.said.filter((x) => x[1] === 'Sending the command…').length, 1);
  assert.strictEqual(w.listeners.length, 0, 'the WebSocket is let go');
});

test('the prefix comes from two random bytes; a PATH first when asked; setperm reaches the node', async () => {
  const w = await world();
  const asked = [];
  const p = await page(w, { random: async (n) => { asked.push(n); return n === 2 ? new Uint8Array([10, 123]) : fromHex('a1b2c3d4'); } });
  await w.fake.setperm(p.key.pubKey, 3);
  const other = toHex((await identity('e5')).pubKey);
  const at = [];
  w.onPost = async (n) => { at[n - 1] = await p.checks(); };
  const out = await p.command('setperm ' + other + ' 3', true);
  assert.deepStrictEqual([out.outcome, out.text], ['reply', 'OK']);
  assert.deepStrictEqual(asked, [4, 2], 'the PATH\'s random bytes, then the prefix');
  assert.strictEqual(toHex((await opened(w, p, 0)).plain.subarray(0, 6)), '40ffa1b2c3d4', 'an empty path at 2-byte hashes, 0xFF, the random bytes');
  for (let i = 0; i < 2; i++) {
    const blocks = SES.blockPrefixes(MR.parsePacket(fromHex(w.posts[i].tx)).payload.subarray(2));
    assert.ok(blocks.every((b) => at[i].blocks.includes(b)), 'packet ' + i + '\'s blocks are saved before it goes out');
  }
  assert.deepStrictEqual(w.posts.map((x) => MR.parsePacket(fromHex(x.tx)).payloadType), [MR.PAYLOAD.PATH, MR.PAYLOAD.TXT_MSG]);
  assert.deepStrictEqual(w.fake.commands, ['Az|setperm ' + other + ' 3'], '10 → A, 123 % 62 → z');
  assert.strictEqual(w.fake.acl.get(other).perms, 3);
  assert.deepStrictEqual(p.said.filter((x) => /^Sending (a PATH|the command)/.test(x[1])).map((x) => x[1]),
    ['Sending a PATH, so the repeater answers this key directly…', 'Sending the command…']);
  const c = await p.checks();
  assert.strictEqual(c.blocks.length, SES.blockPrefixes(MR.parsePacket(fromHex(w.posts[0].tx)).payload.subarray(2)).length +
    SES.blockPrefixes(MR.parsePacket(fromHex(w.posts[1].tx)).payload.subarray(2)).length, 'both packets\' blocks');
});

test('commandProblem: one line of 2 to 157 bytes, and nothing that sets or shows a secret', () => {
  const secret = /^The console does not send commands that set or show a password, key or token/;
  for (const t of ['password n3w', 'set guest.password x', 'get guest.password', 'set ro.password x', 'get ro.password',
    'get prv.key', 'set prv.key ' + 'ab'.repeat(64), 'set bridge.secret s', 'get bridge.secret', 'set wifi.pwd x', 'get wifi.pwd',
    'set mqtt1.password x', 'get mqtt1.password', 'set mqtt2.token t', 'get mqtt3.token', 'set alert.psk ' + '0'.repeat(32), 'get alert.psk',
    'set snmp.community public', 'get snmp.community', 'SET WIFI.PWD x', '  set   guest.password  x ', 'Password x']) {
    assert.match(SES.commandProblem(t), secret, t);
  }
  for (const t of ['ver', 'get name', 'set name Compass Pass', 'setperm ' + 'ab'.repeat(32) + ' 0', 'get public.key', 'get mqtt1.username',
    'set owner.info token ring', 'clock', 'reboot', 'é', 'x'.repeat(157), 'ø'.repeat(78) + 'x']) {
    assert.strictEqual(SES.commandProblem(t), '', t);
  }
  assert.strictEqual(SES.commandProblem(''), 'Type a command.');
  assert.strictEqual(SES.commandProblem('   '), 'Type a command.');
  assert.strictEqual(SES.commandProblem(null), 'Type a command.');
  assert.strictEqual(SES.commandProblem(' v '), 'A command has at least two characters.');
  for (const t of ['get\tname', 'ver\nreboot', 'v\u0000r', 've\u007f']) assert.strictEqual(SES.commandProblem(t), 'A command is one line of text.', JSON.stringify(t));
  assert.strictEqual(SES.MAX_COMMAND_BYTES, 157);
  assert.strictEqual(SES.commandProblem('x'.repeat(158)), 'A command can be at most 157 bytes long.');
  assert.strictEqual(SES.commandProblem('ø'.repeat(79)), 'A command can be at most 157 bytes long.', 'bytes, not characters');
});

test('commandProblem: no region load, which makes the node take every later command as a scope line', () => {
  const load = 'The console does not send region load: the node would take every later command, from anyone, as a scope line ' +
    'until it gets an empty line, which the console cannot send, or reboots. Use the scope tools or region def instead.';
  // As the firmware reads it: "region" as the first six letters (CommonCLI
  // memcmp), and load as the second word split at single spaces.
  for (const t of ['region load', '  region load  ', 'region load x', 'regions load', 'regionx load 1']) {
    assert.strictEqual(SES.commandProblem(t), load, t);
  }
  for (const t of ['region', 'region  load', 'region loads', 'region def dk', 'region list allowed', 'Region load', 'REGION LOAD', 'regio load',
    'xregion load', 'region save']) {
    assert.strictEqual(SES.commandProblem(t), '', t);
  }
});

test('a refused command: nothing sent, and refused before the lock (another tab may hold it)', async () => {
  const w = await world();
  const p = await page(w);
  await w.fake.setperm(p.key.pubKey, 3);
  w.held.add(sessionLock(w, p));
  const out = await p.command('set wifi.pwd hunter2');
  assert.strictEqual(out.outcome, 'refused');
  assert.match(out.text, /^The console does not send commands/);
  assert.deepStrictEqual(await p.command('x'), { outcome: 'refused', text: 'A command has at least two characters.' });
  assert.deepStrictEqual([w.posts.length, w.fake.commands.length], [0, 0]);
  assert.deepStrictEqual(await p.command('ver'), { outcome: 'busy' }, 'a good one waits for the lock');
});

test('no reply: the transport\'s words; a refused POST or a refused PATH: their words, and nothing after', async () => {
  let w = await world({ fake: { silent: 'cli' } });
  let p = await page(w);
  await w.fake.setperm(p.key.pubKey, 3);
  let out = await p.command('ver');
  assert.strictEqual(out.outcome, 'no_reply');
  assert.match(out.text, /^Sent on air, but no answer was heard within/);
  assert.strictEqual(w.fake.commands.length, 1, 'it went out');
  w = await world();
  p = await page(w);
  await w.fake.setperm(p.key.pubKey, 3);
  w.refuse = { 1: { status: 403, data: { error: 'refused', reason: 'observer_not_owned' } } };
  out = await p.command('ver');
  assert.deepStrictEqual(out, { outcome: 'no_reply', text: 'MeshView sends only through an observer on a node your account owns. Pick one of your own observers.', status: 'http_403' });
  w.refuse = { 2: { status: 409, data: { error: 'refused', reason: 'observer_no_cli' } } };
  out = await p.command('ver', true);
  assert.deepStrictEqual(out, { outcome: 'error', step: 'path', text: 'That observer does not pass CLI replies on. Pick one that can.', status: 'http_409' });
  assert.strictEqual(w.posts.length, 2, 'no command after a refused PATH');
});

test('a reply that is not this command\'s is not taken: an old one sent again with the same prefix, a forged one with an old clock', async () => {
  const w = await world();
  const p = await page(w, { random: async (n) => (n === 2 ? new Uint8Array([1, 2]) : webcrypto.getRandomValues(new Uint8Array(n))) });
  await w.fake.setperm(p.key.pubKey, 3);
  assert.strictEqual((await p.command('ver')).text, VER);
  const old = w.heard[w.heard.length - 1];
  const secret = await mc.sharedSecret(w.B, fromHex(p.key.pubKey));
  const forged = MR.encodePacket({ routeType: MR.ROUTE.FLOOD, payloadType: MR.PAYLOAD.TXT_MSG, path: [],
    payload: await MR.sealDatagram(mc, w.B.pubKey, fromHex(p.key.pubKey), secret,
      MC.concat(MC.u32le((await p.checks()).loginClock), new Uint8Array([4]), MC.utf8('12|forged'))) });
  w.onPost = (n, tx) => {
    if (MR.parsePacket(tx).payloadType !== MR.PAYLOAD.TXT_MSG) return;
    w.packet(old, 'replayed');
    w.packet(forged, 'forged');
  };
  const out = await p.command('get name');
  assert.deepStrictEqual([out.outcome, out.text], ['reply', '> Fake Hill'], 'the node\'s own reply, after both');
  assert.deepStrictEqual(w.fake.commands, ['12|ver', '12|get name']);
  // A reply whose clock is newer, but is a tag this key sent: an answer to
  // one of its requests relabelled.
  const tag = (await p.checks()).loginClock + 50;
  await p.handle.updateState(w.node, (c) => { const d = SES.decodeChecks(c); d.tags.push(tag); return SES.encodeChecks(d); });
  const tagged = MR.encodePacket({ routeType: MR.ROUTE.FLOOD, payloadType: MR.PAYLOAD.TXT_MSG, path: [],
    payload: await MR.sealDatagram(mc, w.B.pubKey, fromHex(p.key.pubKey), secret, MC.concat(MC.u32le(tag), new Uint8Array([4]), MC.utf8('12|tagged'))) });
  w.onPost = (n, tx) => { if (MR.parsePacket(tx).payloadType === MR.PAYLOAD.TXT_MSG) w.packet(tagged, 'tagged'); };
  assert.strictEqual((await p.command('ver')).text, VER, 'not the tagged one');
});

test('a command to a node whose clock went back: it runs, its reply is not taken, and no_reply says the clock was behind', async () => {
  const w = await world();
  const p = await page(w);
  await w.fake.setperm(p.key.pubKey, 3);
  assert.strictEqual((await p.command('ver')).outcome, 'reply');
  const before = await p.checks();
  restart(w, MAY_2024);
  const heard = w.heard.length;
  const out = await p.command('get name');
  assert.deepStrictEqual(Object.keys(out).sort(), ['clockBehind', 'outcome', 'status', 'text'], JSON.stringify(out));
  assert.deepStrictEqual([out.outcome, out.status, out.clockBehind], ['no_reply', 'sent', true]);
  assert.match(out.text, /^Sent on air, but no answer was heard within/, 'the transport\'s words stay in the outcome');
  assert.deepStrictEqual(w.fake.commands.map((c) => c.slice(3)), ['get name'], 'the node ran it');
  assert.strictEqual(w.heard.length, heard + 1, 'and replied');
  assert.strictEqual((await p.checks()).loginClock, before.loginClock, 'its clock is not kept');
  // A node that stays silent: nothing is said of a clock.
  w.fake.handle = async () => {};
  const quiet = await p.command('ver');
  assert.strictEqual(quiet.outcome, 'no_reply');
  assert.ok(!('clockBehind' in quiet), JSON.stringify(quiet));
});

test('a command: busy when another tab has the node, locked when the keys lock, an error when the observer is the node', async () => {
  const w = await world();
  const p = await page(w);
  await w.fake.setperm(p.key.pubKey, 3);
  w.held.add(sessionLock(w, p));
  assert.deepStrictEqual(await p.command('ver'), { outcome: 'busy' });
  w.held.clear();
  assert.deepStrictEqual(await p.session.command(w.node.toUpperCase(), 'ver', 0, null),
    { outcome: 'error', step: 'start', text: 'A repeater cannot be its own observer.' });
  p.handle.lock();
  assert.deepStrictEqual(await p.command('ver'), { outcome: 'locked' });
  assert.strictEqual(w.posts.length, 0);
});

test('a node key in capitals is the same node', async () => {
  const w = await world();
  const p = await page(w, { node: w.node.toUpperCase() });
  await w.fake.setperm(p.key.pubKey, 3);
  const out = await p.check();
  assert.strictEqual(out.outcome, 'list', JSON.stringify(out));
  assert.strictEqual(await p.status(), 'enrolled');
});

// --- Removing keys ---

const row = (prefix, who, key) => ({ prefix, perms: 3, admin: true, who, key: key || '' });
const typesOf = (posts) => posts.map((x) => MR.parsePacket(fromHex(x.tx)).payloadType);
const REFUSED = { status: 403, data: { error: 'refused', reason: 'observer_not_owned' } };
const REFUSED_TEXT = 'MeshView sends only through an observer on a node your account owns. Pick one of your own observers.';

test('the fake repeater\'s setperm is the firmware\'s: by key or prefix, the first entry under it; its reply can go astray', async () => {
  const w = await world();
  const p = await page(w);
  const sKey = toHex((await identity('e1')).pubKey);
  const tKey = toHex((await identity('e3')).pubKey);
  await w.fake.setperm(p.key.pubKey, 3);
  for (const k of [sKey, tKey]) await w.fake.setperm(k, 3);
  const said = async (cmd) => { const out = await p.command(cmd); return out.outcome === 'reply' ? out.text : out.outcome; };
  assert.strictEqual(await said('setperm ' + sKey.slice(0, 12).toUpperCase() + ' 0'), 'OK', 'a prefix, in capitals');
  assert.strictEqual(await said('setperm ' + sKey.slice(0, 12) + ' 0'), 'Err - invalid params', 'gone');
  assert.strictEqual(await said('setperm ' + tKey.slice(0, 12) + ' 3'), 'Err - invalid params', 'another role needs the full key');
  assert.strictEqual(await said('setperm ' + tKey + ' 257x'), 'OK', 'atoi, 8 bits');
  assert.strictEqual(w.fake.acl.get(tKey).perms, 1);
  for (const [cmd, err] of [['setperm abc 0', 'Err - bad pubkey'], ['setperm ' + tKey + 'aa 0', 'Err - bad pubkey'], ['setperm ' + tKey, 'Err - bad params']]) {
    assert.strictEqual(await said(cmd), err, cmd);
  }
  const odd = 'ab00cd' + 'ef'.repeat(29);
  w.fake.acl.set(odd, { pub: fromHex(odd), secret: new Uint8Array(32), perms: 1, lastTs: 0, lastReqTs: 0, outPath: null });
  assert.strictEqual(await said('setperm abzzcd 256'), 'OK', 'not hex reads as 0; 256 is 0 in 8 bits');
  assert.strictEqual(w.fake.acl.has(odd), false);
  // An entry before this key's removed: the reply carries the next entry's
  // hash, so this command hears none (unless that hash is this key's too).
  await w.fake.setperm(sKey, 3);
  for (const k of [p.key.pubKey, tKey]) { const c = w.fake.acl.get(k); w.fake.acl.delete(k); w.fake.acl.set(k, c); }
  assert.deepStrictEqual(Array.from(w.fake.acl.keys()), [sKey, p.key.pubKey, tKey]);
  assert.strictEqual(await said('setperm ' + sKey.slice(0, 12) + ' 0'), fromHex(tKey)[0] === fromHex(p.key.pubKey)[0] ? 'OK' : 'no_reply');
  assert.deepStrictEqual([toHex(w.fake.lastCliTo), w.fake.acl.has(sKey)], [tKey, false], 'the removal went through all the same');
});

test('removeTarget: the full key when CoreScope knows it, else the prefix; never this key, the telemetry key, a shared prefix or an entry not listed', () => {
  const k = 'ab'.repeat(32);
  const rows = [row('abababababab', 'reported', k), row('111111111111', 'unknown'), row('222222222222', 'own'),
    row('333333333333', 'telemetry', '33'.repeat(32)), row('444444444444', 'companion', '44'.repeat(32)),
    row('555555555555', 'unknown'), row('555555555555', 'reported', '55'.repeat(32)),
    row('666666666666', 'reported', '77'.repeat(32)), row('888888888888', 'companion', '88'.repeat(31) + 'zz')];
  assert.deepStrictEqual(SES.removeTarget(rows, 'abababababab'), { prefix: 'abababababab', key: k, who: 'reported' });
  assert.deepStrictEqual(SES.removeTarget(rows, '111111111111'), { prefix: '111111111111', key: '', who: 'unknown' });
  assert.deepStrictEqual(SES.removeTarget(rows, '444444444444'), { prefix: '444444444444', key: '44'.repeat(32), who: 'companion' });
  for (const [prefix, why] of [['222222222222', 'own'], ['333333333333', 'telemetry'], ['555555555555', 'shared_prefix'], ['999999999999', 'not_listed']]) {
    assert.deepStrictEqual(SES.removeTarget(rows, prefix), { why }, prefix);
  }
  assert.strictEqual(SES.removeTarget(rows, '666666666666').key, '', 'a key that is not this entry\'s: the prefix only');
  assert.strictEqual(SES.removeTarget(rows, '888888888888').key, '', 'not 64 hex: the prefix only');
  assert.strictEqual(SES.REMOVE_WAIT_MS, 6000);
});

test('a removal after a check: setperm <key> 0 when CoreScope knows the key, <prefix> 0 when not, a wait, the list read again; the key now enrolls', async () => {
  const w = await world();
  const companion = await identity('c1');
  const other = await identity('e2'); // another browser of the account
  const stranger = await identity('e1');
  const [cKey, oKey, sKey] = [companion, other, stranger].map((x) => toHex(x.pubKey));
  w.companions = [cKey];
  w.reported = [{ key: oKey, status: 'enrolled', reportedAt: 1 }];
  const sleeps = [];
  const p = await page(w, { sleep: async (ms) => { sleeps.push([ms, w.posts.length]); } });
  for (const k of [p.key.pubKey, cKey, oKey, sKey]) await w.fake.setperm(k, 3);
  const checked = await p.check();
  assert.deepStrictEqual([checked.outcome, checked.blocked], ['list', true], 'the reported key and the stranger are new admins');
  assert.strictEqual(w.posts.length, 3);
  const pre = (k) => k.slice(0, 12);
  const out = await p.remove(checked.rows, [pre(cKey), pre(oKey), pre(sKey)]);
  assert.strictEqual(out.outcome, 'list', JSON.stringify(out));
  assert.deepStrictEqual(out.removal, { failed: null, results: [
    { prefix: pre(cKey), key: cKey, who: 'companion', gone: true, report: 'none' },
    { prefix: pre(oKey), key: oKey, who: 'reported', gone: true, report: 'queued' },
    { prefix: pre(sKey), key: '', who: 'unknown', gone: true, report: 'none' },
  ] });
  assert.deepStrictEqual([out.login, out.rows.map((r) => r.who), out.blocked, out.enrolledNow], [null, ['own'], false, true]);
  assert.strictEqual(await p.status(), 'enrolled');
  assert.deepStrictEqual(w.reports.slice(1), [
    ['admin-keys', { key: p.key.pubKey, status: 'enrolled' }],
    ['access-list', { entries: pre(p.key.pubKey) + '03' }],
    ['admin-keys', { key: oKey, status: 'removed' }],
  ], 'the account\'s own key is reported removed; a companion and a stranger are not the account\'s keys');
  assert.deepStrictEqual(w.fake.commands.map((c) => c.slice(2)), ['|setperm ' + cKey + ' 0', '|setperm ' + oKey + ' 0', '|setperm ' + pre(sKey) + ' 0']);
  assert.deepStrictEqual(typesOf(w.posts.slice(3)), [MR.PAYLOAD.TXT_MSG, MR.PAYLOAD.TXT_MSG, MR.PAYLOAD.TXT_MSG, MR.PAYLOAD.REQ], 'no PATH, no login');
  assert.deepStrictEqual(sleeps.filter((s) => s[0] === SES.REMOVE_WAIT_MS), [[SES.REMOVE_WAIT_MS, 6]], 'one wait, after the last setperm and before the list');
  const spaced = sleeps.filter((s) => s[0] !== SES.REMOVE_WAIT_MS && s[1] > 3);
  assert.deepStrictEqual(spaced.map((s) => s[1]), [4, 5, 6], 'spaced for the observer: before the second and third setperm, and the list');
  assert.ok(spaced.every((s) => s[0] > 3000 && s[0] <= 3250), JSON.stringify(spaced));
  assert.deepStrictEqual(p.said.map((s) => s[1]).filter((t) => /^(Removing|Waiting|Reading)/.test(t)).slice(1), [
    'Removing ' + pre(cKey) + '…', 'Removing ' + pre(oKey) + '…', 'Removing ' + pre(sKey) + '…',
    'Waiting 6 s for the repeater to save its list…', 'Reading the access list…',
  ]);
  assert.deepStrictEqual([w.listeners.length, w.held.size], [0, 0]);
});

test('a removal waits the console\'s removeWaitSeconds when it is given, and says so', async () => {
  const w = await world();
  const stranger = toHex((await identity('e1')).pubKey);
  const sleeps = [];
  const p = await page(w, { removeWaitMs: 9000, sleep: async (ms) => { sleeps.push([ms, w.posts.length]); } });
  for (const k of [p.key.pubKey, stranger]) await w.fake.setperm(k, 3);
  const checked = await p.check();
  const posted = w.posts.length;
  const out = await p.remove(checked.rows, [stranger.slice(0, 12)]);
  assert.deepStrictEqual(out.removal.results.map((r) => r.gone), [true]);
  assert.deepStrictEqual(sleeps.filter((x) => x[0] === 9000), [[9000, posted + 1]], 'one wait of 9 s, after the setperm and before the list');
  assert.ok(!sleeps.some((x) => x[0] === SES.REMOVE_WAIT_MS), 'not the default');
  assert.ok(p.said.some((x) => x[1] === 'Waiting 9 s for the repeater to save its list…'), JSON.stringify(p.said));
});

test('the firmware\'s reply to a removal goes to the next entry when one before this key\'s is removed; only the list counts', async () => {
  const w = await world();
  const companion = await identity('c1');
  const s1 = await identity('e1');
  const s2 = await identity('e3');
  const [cKey, k1, k2] = [companion, s1, s2].map((x) => toHex(x.pubKey));
  w.companions = [cKey];
  const p = await page(w);
  for (const k of [k1, p.key.pubKey, cKey, k2]) await w.fake.setperm(k, 3);
  const checked = await p.check();
  let out = await p.remove(checked.rows, [k2.slice(0, 12)]);
  assert.deepStrictEqual(out.removal.results.map((r) => r.gone), [true]);
  assert.strictEqual(toHex(w.fake.lastCliTo), p.key.pubKey, 'one after this key\'s: the reply is this key\'s');
  out = await p.remove(out.rows, [k1.slice(0, 12)]);
  assert.strictEqual(toHex(w.fake.lastCliTo), cKey, 'the companion moved into this key\'s slot');
  const reply = w.heard.map((raw) => MR.parsePacket(raw)).filter((x) => x.payloadType === MR.PAYLOAD.TXT_MSG).pop();
  assert.deepStrictEqual([reply.payload[0], reply.routeType], [companion.pubKey[0], MR.ROUTE.FLOOD], 'its hash, its route');
  assert.deepStrictEqual([out.outcome, out.removal.results.map((r) => r.gone), out.rows.map((r) => r.who)], ['list', [true], ['own', 'companion']]);
});

test('a removal the list does not show: still listed, not reported; a guest entry under the prefix goes first', async () => {
  const w = await world();
  const other = await identity('e2');
  const stranger = await identity('e1');
  const [oKey, sKey] = [other, stranger].map((x) => toHex(x.pubKey));
  w.reported = [{ key: oKey, status: 'enrolled', reportedAt: 1 }];
  const p = await page(w);
  await w.fake.setperm(p.key.pubKey, 3);
  // A guest's entry (permissions 0, not listed) whose key starts as the stranger's does.
  const guest = fromHex(sKey.slice(0, 12) + 'ee'.repeat(26));
  w.fake.acl.set(toHex(guest), { pub: guest, secret: new Uint8Array(32), perms: 0, lastTs: 0, lastReqTs: 0, outPath: null });
  for (const k of [oKey, sKey]) await w.fake.setperm(k, 3);
  const checked = await p.check();
  w.onPost = async (n, tx) => { if (MR.parsePacket(tx).payloadType === MR.PAYLOAD.REQ) await w.fake.setperm(oKey, 3); }; // back meanwhile
  const out = await p.remove(checked.rows, [oKey.slice(0, 12), sKey.slice(0, 12)]);
  assert.deepStrictEqual(out.removal.results.map((r) => [r.who, r.gone, r.report]), [['reported', false, 'none'], ['unknown', false, 'none']]);
  assert.ok(!w.fake.acl.has(toHex(guest)) && w.fake.acl.has(sKey), 'setperm by prefix took the guest\'s entry');
  assert.strictEqual(out.blocked, true);
  assert.deepStrictEqual(w.reports.filter((r) => r[1].status === 'removed'), []);
});

test('a setperm that does not go out: the rest are not sent, the list is read all the same; the first refused: an error, nothing after', async () => {
  const keys = [];
  for (const c of ['e1', 'e2', 'e3']) keys.push(toHex((await identity(c)).pubKey));
  // The first as a reported key CoreScope gave no usable key for: nothing to report it by.
  const rows = keys.map((k, i) => row(k.slice(0, 12), i ? 'unknown' : 'reported', i ? '' : '00'.repeat(32)));
  let w = await world();
  const sleeps = [];
  let p = await page(w, { sleep: async (ms) => { sleeps.push(ms); } });
  await w.fake.setperm(p.key.pubKey, 3);
  for (const k of keys) await w.fake.setperm(k, 3);
  w.refuse = { 2: REFUSED };
  let out = await p.remove(rows, rows.map((r) => r.prefix));
  assert.deepStrictEqual(out.removal, { results: [{ prefix: rows[0].prefix, key: '', who: 'reported', gone: true, report: 'none' }],
    failed: { prefix: rows[1].prefix, text: REFUSED_TEXT, status: 'http_403' } });
  assert.deepStrictEqual(w.reports.map((r) => r[0]), ['access-list']);
  assert.deepStrictEqual(typesOf(w.posts), [MR.PAYLOAD.TXT_MSG, MR.PAYLOAD.TXT_MSG, MR.PAYLOAD.REQ]);
  assert.deepStrictEqual(out.rows.map((r) => r.prefix), [p.key.pubKey.slice(0, 12), rows[1].prefix, rows[2].prefix]);
  assert.ok(sleeps.includes(SES.REMOVE_WAIT_MS));

  w = await world();
  sleeps.length = 0;
  p = await page(w, { sleep: async (ms) => { sleeps.push(ms); } });
  await w.fake.setperm(p.key.pubKey, 3);
  w.refuse = { 1: REFUSED };
  out = await p.remove(rows, [rows[0].prefix, rows[1].prefix]);
  assert.deepStrictEqual(out, { outcome: 'error', step: 'remove', text: REFUSED_TEXT, status: 'http_403' });
  assert.deepStrictEqual([w.posts.length, sleeps.includes(SES.REMOVE_WAIT_MS), w.listeners.length], [1, false, 0]);
});

test('a setperm whose send ran out with no final status may have gone out: the removal waits, reads the list and says what it shows', async () => {
  const sKey = toHex((await identity('e1')).pubKey);
  const tKey = toHex((await identity('e3')).pubKey);
  const rows = [row(sKey.slice(0, 12), 'unknown'), row(tKey.slice(0, 12), 'unknown')];
  const run = async (prefixes, unsure, unaired) => {
    const w = await world();
    const sleeps = [];
    const p = await page(w, { sleep: async (ms) => { sleeps.push(ms); } });
    for (const k of [p.key.pubKey, sKey, tKey]) await w.fake.setperm(k, 3);
    w.unsure = unsure;
    w.unaired = unaired ? new Set(unaired) : null;
    const out = await p.remove(rows, prefixes);
    return { out, w, sleeps };
  };
  // The setperm went on air, but the page never heard so: the list read
  // afterwards shows it took.
  const said = {
    published: MS.timeoutText(true, false, 'published', 0),
    unconfirmed: MS.timeoutText(true, false, 'unconfirmed', 0),
    gap: MS.timeoutText(true, false, 'published', 0, true),
    lost: 'Could not reach CoreScope.',
    unknown: MS.UNKNOWN_TEXT,
    proxy504: MS.lostAnswerText(504),
    proxy503: MS.lostAnswerText(503),
    connlost: MS.timeoutText(true, false, 'unconfirmed', 0),
  };
  const status = { published: 'published', unconfirmed: 'unconfirmed', gap: 'published', lost: 'network', unknown: 'unknown', proxy504: 'network', proxy503: 'network', connlost: 'unconfirmed' };
  for (const kind of Object.keys(said)) {
    const { out, w, sleeps } = await run([rows[0].prefix], { 1: kind });
    assert.strictEqual(out.outcome, 'list', kind + ' ' + JSON.stringify(out));
    assert.deepStrictEqual(out.removal, { failed: null, results: [{ prefix: rows[0].prefix, key: '', who: 'unknown', gone: true, report: 'none',
      uncertain: { text: said[kind], status: status[kind] } }] }, kind);
    assert.strictEqual(w.fake.acl.has(sKey), false, kind + ': it went out');
    assert.deepStrictEqual(typesOf(w.posts), [MR.PAYLOAD.TXT_MSG, MR.PAYLOAD.REQ], kind + ': the setperm, then the list request');
    assert.ok(sleeps.includes(SES.REMOVE_WAIT_MS), kind + ': the wait before the list');
    assert.deepStrictEqual(w.listeners.length, 0);
  }
  // It did not go out (no status at all: the ingestor never took it), and
  // the list says the entry is still there.
  let { out, w } = await run([rows[0].prefix], { 1: 'silent' }, [1]);
  assert.deepStrictEqual(out.removal, { failed: null, results: [{ prefix: rows[0].prefix, key: '', who: 'unknown', gone: false, report: 'none',
    uncertain: { text: MS.timeoutText(true, false, null, 0), status: 'timeout' } }] });
  assert.strictEqual(w.fake.acl.has(sKey), true);
  // The next entry is still sent after one the page could not confirm.
  ({ out, w } = await run([rows[0].prefix, rows[1].prefix], { 1: 'unconfirmed' }));
  assert.deepStrictEqual(out.removal.results.map((r) => [r.prefix, r.gone, !!r.uncertain]), [[rows[0].prefix, true, true], [rows[1].prefix, true, false]]);
  assert.deepStrictEqual(typesOf(w.posts), [MR.PAYLOAD.TXT_MSG, MR.PAYLOAD.TXT_MSG, MR.PAYLOAD.REQ]);
  // A final status still means nothing went out: an error, no list read.
  w = await world();
  const sleeps = [];
  const p = await page(w, { sleep: async (ms) => { sleeps.push(ms); } });
  for (const k of [p.key.pubKey, sKey]) await w.fake.setperm(k, 3);
  w.drop = new Set([1]);
  out = await p.remove(rows, [rows[0].prefix]);
  assert.deepStrictEqual([out.outcome, out.step, out.status, w.posts.length, sleeps.includes(SES.REMOVE_WAIT_MS)], ['error', 'remove', 'dropped', 1, false]);
  // So does a publish that found no connection to the broker.
  ({ out, w } = await run([rows[0].prefix], { 1: 'nosource' }));
  assert.deepStrictEqual([out.outcome, out.step, out.status, w.posts.length, w.fake.acl.has(sKey)], ['error', 'remove', 'publish_failed', 1, true]);
  // And CoreScope's own queue-full 503, which it marks queued: false.
  ({ out, w } = await run([rows[0].prefix], { 1: 'busy503' }));
  assert.deepStrictEqual([out.outcome, out.step, out.status, w.posts.length, w.fake.acl.has(sKey)], ['error', 'remove', 'http_503', 1, true]);
});

test('an account key removed by a setperm the page could not confirm is reported removed once the list shows it gone', async () => {
  // No PUBACK after a lost connection, or a proxy's 503 with a JSON error of
  // its own after CoreScope queued the setperm.
  const uncertain = {
    connlost: { text: MS.timeoutText(true, false, 'unconfirmed', 0), status: 'unconfirmed' },
    proxy503: { text: MS.lostAnswerText(503), status: 'network' },
  };
  for (const kind of Object.keys(uncertain)) {
    const w = await world();
    const oKey = toHex((await identity('e2')).pubKey);
    w.reported = [{ key: oKey, status: 'enrolled', reportedAt: 1 }];
    const p = await page(w);
    for (const k of [p.key.pubKey, oKey]) await w.fake.setperm(k, 3);
    const checked = await p.check();
    assert.strictEqual(checked.outcome, 'list');
    w.unsure = { [w.posts.length + 1]: kind };
    const out = await p.remove(checked.rows, [oKey.slice(0, 12)]);
    assert.strictEqual(w.fake.acl.has(oKey), false, kind + ': the repeater removed it');
    assert.deepStrictEqual(out.removal, { failed: null, results: [{ prefix: oKey.slice(0, 12), key: oKey, who: 'reported', gone: true, report: 'queued',
      uncertain: uncertain[kind] }] }, kind + ' ' + JSON.stringify(out));
    assert.deepStrictEqual(w.reports.filter((r) => r[1].key === oKey), [['admin-keys', { key: oKey, status: 'removed' }]], kind);
  }
});

// The broker can deliver a command whose PUBACK never reaches CoreScope, and
// the observer may never report it: the console shows what the list says.
test('a removal delivered without a PUBACK or the observer\'s report is shown as removed, never "Not sent"', async () => {
  const w = await world();
  const stranger = toHex((await identity('e1')).pubKey);
  const p = await page(w);
  await w.fake.setperm(p.key.pubKey, 3);
  await w.fake.setperm(stranger, 3);
  const checked = await p.check();
  assert.strictEqual(checked.outcome, 'list');
  w.unsure = { [w.posts.length + 1]: 'unconfirmed' };
  const out = await p.remove(checked.rows, [stranger.slice(0, 12)]);
  assert.strictEqual(w.fake.acl.has(stranger), false, 'the repeater really removed the key');
  const shown = RM.resultFor(out);
  assert.strictEqual(shown.to, 'done', JSON.stringify(out));
  assert.deepStrictEqual(shown.lines.map((l) => l.kind), ['gone']);
  assert.ok(!/not sent/i.test(JSON.stringify(shown)), JSON.stringify(shown));
});

// Something in front of CoreScope can answer 502, 503 or 504 for a request
// CoreScope already queued, when its answer is late or lost.
test('a removal whose answer a proxy replaced with a 504 after CoreScope queued it is shown as removed, never "Not sent"', async () => {
  const w = await world();
  const stranger = toHex((await identity('e1')).pubKey);
  const p = await page(w);
  await w.fake.setperm(p.key.pubKey, 3);
  await w.fake.setperm(stranger, 3);
  const checked = await p.check();
  assert.strictEqual(checked.outcome, 'list');
  w.unsure = { [w.posts.length + 1]: 'proxy504' };
  const out = await p.remove(checked.rows, [stranger.slice(0, 12)]);
  assert.strictEqual(w.fake.acl.has(stranger), false, 'the removal took effect');
  const shown = RM.resultFor(out);
  assert.strictEqual(shown.to, 'done', JSON.stringify(out));
  assert.deepStrictEqual(shown.lines.map((l) => l.kind), ['gone']);
  assert.ok(!/not sent|refused/i.test(JSON.stringify(shown)), JSON.stringify(shown));
});

test('the observer\'s "unknown" and no list after it: the line says the command may have gone out, never that it went out', async () => {
  const w = await world();
  const stranger = toHex((await identity('e1')).pubKey);
  const p = await page(w);
  await w.fake.setperm(p.key.pubKey, 3);
  await w.fake.setperm(stranger, 3);
  w.unsure = { 1: 'unknown' };
  w.unaired = new Set([1]);
  w.refuse = { 2: { status: 429, data: { error: 'rate_limited' } } };
  const out = await p.remove([row(stranger.slice(0, 12), 'unknown')], [stranger.slice(0, 12)]);
  assert.strictEqual(w.fake.acl.has(stranger), true, 'the observer never transmitted');
  assert.deepStrictEqual([out.outcome, out.step, out.removal.results[0].uncertain], ['not_sent', 'list', { text: MS.UNKNOWN_TEXT, status: 'unknown' }]);
  const line = RM.resultFor(out).lines[0];
  assert.strictEqual(line.kind, 'unknown');
  assert.match(line.text, /may have gone out/);
  assert.ok(!/the command went out/.test(line.text), line.text);
});

test('a PATH first when asked, and a refused one ends it; no list after the removal: gone unknown; CoreScope cannot match it: an error, with the removal', async () => {
  const sKey = toHex((await identity('e1')).pubKey);
  const rows = [row(sKey.slice(0, 12), 'unknown')];
  let w = await world();
  let p = await page(w);
  await w.fake.setperm(p.key.pubKey, 3);
  await w.fake.setperm(sKey, 3);
  w.refuse = { 1: { status: 409, data: { error: 'refused', reason: 'observer_no_cli' } } };
  let out = await p.remove(rows, [rows[0].prefix], true);
  assert.deepStrictEqual(out, { outcome: 'error', step: 'path', text: 'That observer does not pass CLI replies on. Pick one that can.', status: 'http_409' });
  assert.strictEqual(w.posts.length, 1);
  w.refuse = null;
  w.status.explain = 500;
  out = await p.remove(rows, [rows[0].prefix], true);
  assert.deepStrictEqual(typesOf(w.posts.slice(1)), [MR.PAYLOAD.PATH, MR.PAYLOAD.TXT_MSG, MR.PAYLOAD.REQ]);
  assert.deepStrictEqual([out.outcome, out.step, out.removal.results[0].gone], ['error', 'explain', true]);

  w = await world();
  p = await page(w);
  await w.fake.setperm(p.key.pubKey, 3);
  await w.fake.setperm(sKey, 3);
  for (let i = 0; i < 23; i++) await w.fake.setperm(toHex((await identity((0x10 + i).toString(16))).pubKey), 1);
  out = await p.session.remove(OBSERVER, rows, [rows[0].prefix], 3000); // no progress callback; 24 entries after it: no list fits one answer
  assert.deepStrictEqual([out.outcome, out.status], ['no_list', 'sent']);
  assert.deepStrictEqual(out.removal, { results: [{ prefix: rows[0].prefix, key: '', who: 'unknown', gone: null, report: 'none' }], failed: null });
  assert.strictEqual(w.fake.acl.has(sKey), false, 'it went all the same');
  assert.strictEqual(w.reports.length, 0);
});

test('the list read after a removal: an answer lost once is asked for again after a PATH; lost twice, no_list; a refused retry, not_sent', async () => {
  const sKey = toHex((await identity('e1')).pubKey);
  const rows = [row(sKey.slice(0, 12), 'unknown')];
  // posts: the setperm (1), the list request (2), the PATH (3), the request again (4).
  const run = async (lose, refuse) => {
    const w = await world();
    const p = await page(w);
    await w.fake.setperm(p.key.pubKey, 3);
    await w.fake.setperm(sKey, 3);
    w.lose = new Set(lose);
    w.refuse = refuse || null;
    const out = await p.remove(rows, [rows[0].prefix]);
    return { out, w, p };
  };
  let { out, w, p } = await run([2]);
  assert.strictEqual(out.outcome, 'list', JSON.stringify(out));
  assert.deepStrictEqual(out.removal, { results: [{ prefix: rows[0].prefix, key: '', who: 'unknown', gone: true, report: 'none' }], failed: null });
  assert.deepStrictEqual([out.enrolledNow, await p.status()], [true, 'enrolled']);
  assert.deepStrictEqual(typesOf(w.posts), [MR.PAYLOAD.TXT_MSG, MR.PAYLOAD.REQ, MR.PAYLOAD.PATH, MR.PAYLOAD.REQ]);
  const tags = [];
  for (const i of [1, 3]) tags.push(MC.readU32le((await opened(w, p, i)).plain, 0));
  assert.ok(tags[1] > tags[0], 'a later tag');
  assert.strictEqual(w.fake.acl.get(p.key.pubKey).lastReqTs, tags[1], 'the repeater took the second request');
  assert.deepStrictEqual(p.said.map((s) => s[1]).filter((t) => /^(Waiting|Reading|No answer yet)/.test(t)), [
    'Waiting 6 s for the repeater to save its list…', 'Reading the access list…',
    'No answer yet. Sending a PATH again, so the repeater answers this key directly…', 'No answer yet. Asking for the access list again…',
  ]);

  ({ out, w } = await run([2, 4]));
  assert.deepStrictEqual([out.outcome, out.text, out.status], ['no_list', MS.timeoutText(true, true, 'sent', 0), 'sent']);
  assert.deepStrictEqual(out.removal, { results: [{ prefix: rows[0].prefix, key: '', who: 'unknown', gone: null, report: 'none' }], failed: null });
  assert.deepStrictEqual(typesOf(w.posts), [MR.PAYLOAD.TXT_MSG, MR.PAYLOAD.REQ, MR.PAYLOAD.PATH, MR.PAYLOAD.REQ]);
  assert.deepStrictEqual(w.reports, []);

  for (const n of [3, 4]) {
    ({ out, w } = await run([2], { [n]: { status: 429, data: { error: 'rate_limited' }, retryAfter: '11' } }));
    assert.deepStrictEqual([out.outcome, out.step, out.status, out.retryAfter], ['not_sent', 'list', 'http_429', 11], 'a 429 at send ' + n);
    assert.deepStrictEqual(out.removal.results.map((x) => x.gone), [null]);
    assert.strictEqual(w.posts.length, n, 'nothing after it');
  }
  ({ out } = await run([2], { 4: { status: 401, data: { error: 'signed out' } } }));
  assert.strictEqual(out.outcome, 'signed_out');
});

test('a removal refused before the lock (another tab may hold it): this key, the telemetry key, a shared prefix, one not listed; then busy, signed out, locked', async () => {
  const w = await world();
  const p = await page(w);
  const rows = [row(p.key.pubKey.slice(0, 12), 'own'), row('333333333333', 'telemetry'), row('555555555555', 'unknown'),
    row('555555555555', 'companion', '55'.repeat(32)), row('777777777777', 'unknown')];
  w.held.add(sessionLock(w, p));
  for (const [prefix, why] of [[rows[0].prefix, 'own'], ['333333333333', 'telemetry'], ['555555555555', 'shared_prefix'], ['999999999999', 'not_listed']]) {
    assert.deepStrictEqual(await p.remove(rows, ['777777777777', prefix]), { outcome: 'refused', why, prefix }, why);
  }
  assert.deepStrictEqual(await p.remove(rows, ['777777777777']), { outcome: 'busy' });
  assert.deepStrictEqual(w.calls.length, 0);
  w.held.clear();
  assert.deepStrictEqual(await p.session.remove(w.node.toUpperCase(), rows, ['777777777777'], 0, null),
    { outcome: 'error', step: 'start', text: 'A repeater cannot be its own observer.' });
  w.status.adminKeys = 401;
  assert.deepStrictEqual(await p.remove(rows, ['777777777777']), { outcome: 'signed_out' });
  w.status.adminKeys = 0;
  p.handle.lock();
  assert.deepStrictEqual(await p.remove(rows, ['777777777777']), { outcome: 'locked' });
  assert.deepStrictEqual([w.posts.length, w.held.size], [0, 0]);
});

test('requestRemoval: this key\'s status becomes removal_requested and is reported, with the command for the owner\'s client; nothing on air', async () => {
  const w = await world();
  const p = await page(w);
  await p.handle.setStatus(w.node, 'enrolled');
  const out = await p.session.requestRemoval();
  assert.deepStrictEqual(out, { outcome: 'removal_requested', command: 'setperm ' + p.key.pubKey + ' 0', report: 'queued' });
  assert.strictEqual(await p.status(), 'removal_requested');
  assert.deepStrictEqual(w.reports, [['admin-keys', { key: p.key.pubKey, status: 'removal_requested' }]]);
  w.status.report = 429;
  assert.strictEqual((await p.session.requestRemoval()).report, 'failed');
  w.held.add(sessionLock(w, p));
  assert.deepStrictEqual(await p.session.requestRemoval(), { outcome: 'busy' });
  w.held.clear();
  p.handle.lock();
  assert.deepStrictEqual(await p.session.requestRemoval(), { outcome: 'locked' });
  assert.deepStrictEqual([w.posts.length, w.reports.length], [0, 2]);
});

test('reportRemoved: another admin key of the account reported removed, in full and lower case; nothing on air', async () => {
  const w = await world();
  const p = await page(w);
  const other = 'C2'.repeat(32);
  assert.strictEqual(await p.session.reportRemoved(other), 'queued');
  assert.deepStrictEqual(w.reports, [['admin-keys', { key: other.toLowerCase(), status: 'removed' }]]);
  w.status.report = 429;
  assert.strictEqual(await p.session.reportRemoved(other), 'failed');
  for (const bad of ['c2c2', 'z'.repeat(64), other + '00', '']) assert.strictEqual(await p.session.reportRemoved(bad), 'failed', bad);
  assert.deepStrictEqual([w.posts.length, w.reports.length], [0, 2], 'a malformed key is never posted');
  assert.strictEqual(await p.status(), 'pending', 'this key untouched');
});

test('opener: a packet carrying a block this key sealed is never opened, even one this page did not seal', async () => {
  const w = await world();
  const p = await page(w);
  const cipher = await p.handle.nodeCipher(w.node);
  const me = { pubKey: cipher.pubKey };
  const plain = MR.requestPlaintext(1796385600, MR.REQ_TYPE_GET_ACCESS_LIST, fromHex('01020304'));
  const sealed = await cipher.encryptThenMac(null, plain); // not through MeshRemote: it never saw these blocks
  const relabelled = MR.parsePacket(MR.encodePacket({ routeType: MR.ROUTE.DIRECT, payloadType: MR.PAYLOAD.RESPONSE,
    payload: MC.concat(new Uint8Array([me.pubKey[0], w.B.pubKey[0]]), sealed) }));
  assert.strictEqual(await SES.opener(new Set(SES.blockPrefixes(sealed)), cipher, me, w.B.pubKey)(relabelled), null);
  const reply = await SES.opener(new Set(), cipher, me, w.B.pubKey)(relabelled);
  assert.deepStrictEqual(Array.from(reply.response.subarray(0, plain.length)), Array.from(plain), 'without the stored blocks it would open');
});

test('matchList: this key once, new entries counted against the last list, flags and blocks', () => {
  const own = 'aaaaaaaaaaaa';
  const e = (prefix, perms) => ({ prefix, perms, admin: (perms & 3) === 3 });
  const entries = [e('111111111111', 3), e(own, 3), e(own, 3), e('222222222222', 1), e('333333333333', 3), e('333333333333', 3),
    e('444444444444', 3), e('555555555555', 3), e(own, 1), e('666666666666', 3)];
  const explained = [
    { prefix: '111111111111', known: 'companion', key: '11'.repeat(32) },
    { prefix: own, known: 'reported', key: 'aa'.repeat(32), status: 'pending' },
    { prefix: own, known: '' },
    { prefix: '222222222222', known: '' },
    { prefix: '333333333333', known: 'telemetry', key: '33'.repeat(32) },
    { prefix: '333333333333', known: '' },
    { prefix: '444444444444', known: 'reported', key: '44'.repeat(32), status: 'removed', backAfterRemoval: true },
    { prefix: '000000000000', known: 'companion' }, // not this entry's: ignored
    { prefix: own, known: '' },
    { prefix: '666666666666', known: 'bogus' },
  ];
  const prev = { entries: [e('333333333333', 3), e('444444444444', 3), e('666666666666', 3), e('222222222222', 1), { prefix: 'x' }, null] };
  const rows = SES.matchList(entries, explained, own, prev);
  assert.deepStrictEqual(rows.map((r) => [r.who, r.isNew, r.flag, r.blocks]), [
    ['companion', true, false, false],
    ['own', true, false, false],
    ['unknown', true, true, true], // a second key under this key's prefix
    ['unknown', false, false, false], // not an admin: not flagged
    ['telemetry', false, false, false],
    ['unknown', true, true, true], // the last list had one admin under this prefix, not two
    ['reported', false, true, false],
    ['unknown', true, true, true],
    ['unknown', false, false, false], // this key's prefix, but not admin: not this key
    ['unknown', false, true, false],
  ]);
  assert.deepStrictEqual([rows[0].key, rows[6].status, rows[6].backAfterRemoval], ['11'.repeat(32), 'removed', true]);
  assert.deepStrictEqual(SES.matchList([e('111111111111', 3)], null, own, null).map((r) => [r.who, r.isNew, r.blocks]), [['unknown', true, true]],
    'no explanation and no last list: unknown and new');
  assert.deepStrictEqual(SES.matchList([e(own, 1), e(own, 3)], null, own, null).map((r) => r.who), ['unknown', 'own'],
    'this key is the admin entry under its prefix, not one before it');
  assert.deepStrictEqual(SES.matchList([e('777777777777', 3)], [{ prefix: '777777777777', known: 'telemetry', key: '77'.repeat(32) }], own, null)
    .map((r) => [r.who, r.isNew, r.flag, r.blocks]), [['telemetry', true, false, false]], 'MeshView\'s telemetry key made admin does not block');
  assert.deepStrictEqual(SES.matchList([e('888888888888', 3)], null, own, { entries: [e('888888888888', 1)] }).map((r) => r.isNew), [true],
    'an entry the last list had without admin is new as an admin');
});

// An observer that hears the repeater only through a repeater
// in between, M (5a17), as MeshSession.candidates gives it.
const VIA = { id: OBSERVER, name: 'Bench', iata: '', snr: 3, leftMs: 30000, cli: true,
  route: { hashSize: 2, hops: ['5a17'] }, hop: { prefix: '5a17', name: 'Middle' } };

// Each post as [payload, route, path, observer].
async function shapes(w, p, from) {
  const out = [];
  for (let i = from || 0; i < w.posts.length; i++) {
    const pkt = MR.parsePacket(fromHex(w.posts[i].tx));
    out.push([pkt.payloadType, pkt.routeType, pkt.path.join(' '), pkt.hashSize, w.posts[i].observer]);
  }
  return out;
}

test('a check along a route through a repeater in between: PATH, login and list DIRECT along [5a17]; the PATH carries it back, and the key keeps it', async () => {
  const w = await world();
  const p = await page(w);
  await w.fake.setperm(p.key.pubKey, 3);
  const out = await p.session.check(VIA, 3000, (text, kind) => p.said.push([kind, text]));
  assert.strictEqual(out.outcome, 'list', JSON.stringify(out));
  assert.strictEqual(out.login.isAdmin, true);
  assert.deepStrictEqual(await shapes(w, p), [
    [MR.PAYLOAD.PATH, MR.ROUTE.DIRECT, '5a17', 2, OBSERVER],
    [MR.PAYLOAD.ANON_REQ, MR.ROUTE.DIRECT, '5a17', 2, OBSERVER],
    [MR.PAYLOAD.REQ, MR.ROUTE.DIRECT, '5a17', 2, OBSERVER],
  ]);
  const path = await opened(w, p, 0);
  assert.deepStrictEqual([path.plain[0], toHex(path.plain.subarray(1, 3))], [0x41, '5a17'], 'the PATH tells the repeater to answer through [5a17]');
  assert.deepStrictEqual([w.fake.outPath.pathLenByte, toHex(Uint8Array.from(w.fake.outPath.path))], [0x41, '5a17'], 'which it stores');
  assert.strictEqual((await p.checks()).pathHop, '5a17', 'the key keeps the way back its PATH sent');
  assert.ok(p.said.some(([, t]) => t === 'Sending a PATH, so the repeater answers this key through Middle (5a17)…'), JSON.stringify(p.said));
});

// A fake clock for the session and the fake repeater both. now() moves
// only when a timer fires, to that timer's time, and the timers fire in
// the order of their times (equal times in the order set). Each still
// waits its time in real ms, so the crypto and the fake gateway's 5 ms
// timer, which run on real time, get at least as long as with setTimeout.
// With real timers a stall in one timer callback (a loaded machine) let
// the quiet window's check, re-armed from Date.now, run before a copy due
// earlier, and the list request went with the copy (0 ms). Here a copy due
// before the window ends is heard before it ends, and the gaps are exact.
function fakeClock() {
  let now = Date.now(), real = null;
  const due = []; // { at, fn }, by at, then the order set
  function arm() {
    clearTimeout(real);
    real = due.length ? setTimeout(fire, due[0].at - now) : null;
  }
  function fire() {
    const t = due.shift();
    now = t.at;
    arm();
    t.fn();
  }
  return {
    now: () => now,
    setTimer(fn, ms) {
      const t = { at: now + Math.max(0, Number(ms) || 0), fn };
      let i = due.length;
      while (i > 0 && due[i - 1].at > t.at) i--;
      due.splice(i, 0, t);
      if (i === 0) arm();
      return t;
    },
    clearTimer(t) {
      const i = due.indexOf(t);
      if (i < 0) return;
      due.splice(i, 1);
      if (i === 0) arm();
    },
  };
}

// With quietMs (console.js gives it), the console waits for an
// answer's copies on air too. On a world with a fakeClock(): w.postAt, when
// each send was posted; w.heardAt, when each packet (a copy too) was
// heard, by emit order, both on that clock. Before page().
function timed(w) {
  w.postAt = []; w.heardAt = [];
  const api = w.api;
  w.api = async (method, path, body) => {
    if (method === 'POST' && path === '/api/gateway/tx') w.postAt.push(w.clock.now());
    return api(method, path, body);
  };
  const packet = w.packet;
  w.packet = (raw, hash) => { w.heardAt.push(w.clock.now()); packet(raw, hash); };
  return w;
}
const kindsOf = (w) => w.posts.map((b) => MR.parsePacket(fromHex(b.tx)).payloadName).join(' ');

// The copies 100 ms apart, well inside quietMs: the wait ends 150 ms
// after the second, on the clock.
test('with quietMs, a login answer that came by flood holds the list request until its copies stop, and the page says so', async () => {
  const w = timed(await world({ clock: fakeClock(), fake: { losePaths: 1, floodCopies: [100, 200] } }));
  const p = await page(w, { quietMs: 150, settleMaxMs: 2000 });
  await w.fake.setperm(p.key.pubKey, 3);
  const out = await p.check();
  assert.strictEqual(out.outcome, 'list', JSON.stringify(out));
  assert.strictEqual(kindsOf(w), 'PATH ANON_REQ REQ');
  assert.deepStrictEqual(w.heard.slice(0, 3).map((raw) => MR.parsePacket(raw).routeName), ['FLOOD', 'FLOOD', 'FLOOD'], 'the PATH was lost: the login answer floods, with two copies');
  assert.strictEqual(w.postAt[2] - w.heardAt[2], 150, 'the list request goes 150 ms after the last copy');
  assert.ok(p.said.some(([, t]) => t === MS.FLOOD_WAIT_TEXT), JSON.stringify(p.said));
});

test('with quietMs, a check through a repeater in between holds the next packet until it has passed the answer on', async () => {
  const w = timed(await world({ clock: fakeClock(), fake: { hopCopies: [400] } }));
  const p = await page(w, { quietMs: 150, settleMaxMs: 2000 });
  await w.fake.setperm(p.key.pubKey, 3);
  const out = await p.session.check(VIA, 3000, (text, kind) => p.said.push([kind, text]));
  assert.strictEqual(out.outcome, 'list', JSON.stringify(out));
  assert.deepStrictEqual(w.heard.slice(0, 2).map((raw) => { const k = MR.parsePacket(raw); return k.routeName + ' [' + k.path.join(' ') + ']'; }),
    ['DIRECT [5a17]', 'DIRECT []'], 'the login answer, heard from the repeater with 5a17 to go, then from 5a17');
  assert.strictEqual(w.postAt[2] - w.heardAt[0], 400, 'the list request waits for 5a17\'s copy, 400 ms after the answer');
  assert.strictEqual(w.postAt[2], w.heardAt[1], 'and goes when it is heard');
  assert.ok(p.said.some(([, t]) => t === MS.HOP_WAIT_TEXT), JSON.stringify(p.said));
});

test('with quietMs, a hop\'s copy never heard holds the next packet at most settleMaxMs; without quietMs nothing waits', async () => {
  let w = timed(await world({ clock: fakeClock(), fake: { hopCopies: [] } }));
  let p = await page(w, { quietMs: 150, settleMaxMs: 600 });
  await w.fake.setperm(p.key.pubKey, 3);
  let out = await p.session.check(VIA, 3000, (text, kind) => p.said.push([kind, text]));
  assert.strictEqual(out.outcome, 'list', JSON.stringify(out));
  assert.strictEqual(w.postAt[2] - w.heardAt[0], 600, 'settleMaxMs after the answer');
  w = timed(await world({ clock: fakeClock(), fake: { hopCopies: [400] } }));
  p = await page(w);
  await w.fake.setperm(p.key.pubKey, 3);
  out = await p.session.check(VIA, 3000, (text, kind) => p.said.push([kind, text]));
  assert.strictEqual(out.outcome, 'list', JSON.stringify(out));
  assert.strictEqual(w.postAt[2] - w.heardAt[0], 0, 'without quietMs the list request goes on the answer, not after the copy');
  assert.ok(!p.said.some(([, t]) => t === MS.HOP_WAIT_TEXT || t === MS.FLOOD_WAIT_TEXT), 'and says nothing of a wait');
});

test('a command or a removal sends a PATH first when its way back is not the key\'s last PATH\'s, and none when it is', async () => {
  const w = await world();
  const p = await page(w);
  await w.fake.setperm(p.key.pubKey, 3);
  assert.strictEqual((await p.session.check(VIA, 3000, () => {})).outcome, 'list');
  let from = w.posts.length;
  // The same route: no PATH.
  assert.strictEqual((await p.session.command(VIA, 'ver', 3000, () => {}, false)).text, VER);
  assert.deepStrictEqual(await shapes(w, p, from), [[MR.PAYLOAD.TXT_MSG, MR.ROUTE.DIRECT, '5a17', 2, OBSERVER]], 'the command alone, along [5a17]');
  // Direct now: a PATH with no hops first, so the repeater answers directly.
  from = w.posts.length;
  assert.strictEqual((await p.command('ver', false)).text, VER);
  assert.deepStrictEqual(await shapes(w, p, from), [[MR.PAYLOAD.PATH, MR.ROUTE.DIRECT, '', 2, OBSERVER], [MR.PAYLOAD.TXT_MSG, MR.ROUTE.DIRECT, '', 2, OBSERVER]]);
  assert.strictEqual((await opened(w, p, from)).plain[0], 0x40, 'no hops back');
  assert.deepStrictEqual([(await p.checks()).pathHop, w.fake.outPath.pathLenByte], ['', 0x40]);
  // Direct again: no PATH; a direct candidate (no route) is the same as its id.
  from = w.posts.length;
  assert.strictEqual((await p.session.command({ id: OBSERVER, name: 'Bench' }, 'ver', 3000, () => {}, false)).text, VER);
  assert.deepStrictEqual((await shapes(w, p, from)).map((x) => x[0]), [MR.PAYLOAD.TXT_MSG]);
  // pathFirst still sends one on the same way.
  from = w.posts.length;
  await p.command('ver', true);
  assert.deepStrictEqual((await shapes(w, p, from)).map((x) => x[0]), [MR.PAYLOAD.PATH, MR.PAYLOAD.TXT_MSG]);
  // A removal along the route, after direct commands: the PATH first.
  const other = toHex((await identity('e1')).pubKey);
  await w.fake.setperm(other, 3);
  const list = await p.session.check(VIA, 3000, () => {});
  await p.command('ver', false);
  from = w.posts.length;
  const rm = await p.session.remove(VIA, list.rows, [other.slice(0, 12)], 3000, () => {}, false);
  assert.strictEqual(rm.outcome, 'list', JSON.stringify(rm));
  assert.deepStrictEqual((await shapes(w, p, from)).slice(0, 2), [[MR.PAYLOAD.PATH, MR.ROUTE.DIRECT, '5a17', 2, OBSERVER], [MR.PAYLOAD.TXT_MSG, MR.ROUTE.DIRECT, '5a17', 2, OBSERVER]]);
  assert.strictEqual((await p.checks()).pathHop, '5a17');
});

test('a PATH that did not go out leaves the key\'s way back as it was', async () => {
  const w = await world();
  const p = await page(w);
  await w.fake.setperm(p.key.pubKey, 3);
  w.refuse = { 1: { status: 409, data: { error: 'refused', reason: 'observer_no_cli' } } };
  const out = await p.session.command(VIA, 'ver', 3000, () => {}, false);
  assert.deepStrictEqual([out.outcome, out.step], ['error', 'path']);
  assert.strictEqual((await p.checks()).pathHop, '', 'still none');
});

// The owner's own route, as MeshSession.ownCandidate gives
// it, through two repeaters in between.
const OWN = { id: OBSERVER, name: 'Bench', iata: '', snr: null, leftMs: 30000, cli: true, route: { hashSize: 2, hops: ['5a17', '77aa'] }, own: true };

test('a check along the own route through two repeaters: each packet DIRECT along [5a17 77aa], marked own; the PATH carries it back the other way, and the key keeps the whole way', async () => {
  const w = await world();
  const p = await page(w);
  await w.fake.setperm(p.key.pubKey, 3);
  const out = await p.session.check(OWN, 3000, (text, kind) => p.said.push([kind, text]));
  assert.strictEqual(out.outcome, 'list', JSON.stringify(out));
  assert.deepStrictEqual(await shapes(w, p), [
    [MR.PAYLOAD.PATH, MR.ROUTE.DIRECT, '5a17 77aa', 2, OBSERVER],
    [MR.PAYLOAD.ANON_REQ, MR.ROUTE.DIRECT, '5a17 77aa', 2, OBSERVER],
    [MR.PAYLOAD.REQ, MR.ROUTE.DIRECT, '5a17 77aa', 2, OBSERVER],
  ]);
  assert.deepStrictEqual(w.posts.map((x) => x.own), [true, true, true], 'each POST marked own');
  const path = await opened(w, p, 0);
  assert.deepStrictEqual([path.plain[0], toHex(path.plain.subarray(1, 5))], [0x42, '77aa5a17'], 'the PATH tells the repeater to answer through [77aa 5a17]');
  assert.strictEqual((await p.checks()).pathHop, '77aa5a17', 'the key keeps the whole way back');
  assert.ok(p.said.some(([, t]) => t === 'Sending a PATH, so the repeater answers this key through 77aa → 5a17, your own route…'), JSON.stringify(p.said));
  // Not own: the same route through one repeater sends no own.
  const from = w.posts.length;
  assert.strictEqual((await p.session.command(VIA, 'ver', 3000, () => {}, false)).text, VER);
  assert.deepStrictEqual(w.posts.slice(from).map((x) => x.own), [undefined, undefined], 'a PATH and the command, not own');
});

test('a chain that ends at the same repeater is another way back: a PATH first', async () => {
  const w = await world();
  const p = await page(w);
  await w.fake.setperm(p.key.pubKey, 3);
  assert.strictEqual((await p.session.check(OWN, 3000, () => {})).outcome, 'list');
  let from = w.posts.length;
  assert.strictEqual((await p.session.command(OWN, 'ver', 3000, () => {}, false)).text, VER);
  assert.deepStrictEqual((await shapes(w, p, from)).map((x) => x[0]), [MR.PAYLOAD.TXT_MSG], 'the same way: the command alone');
  // [3333 77aa]: the same last repeater as [5a17 77aa], another way back.
  const other = Object.assign({}, OWN, { route: { hashSize: 2, hops: ['3333', '77aa'] } });
  from = w.posts.length;
  assert.strictEqual((await p.session.command(other, 'ver', 3000, () => {}, false)).text, VER);
  assert.deepStrictEqual(await shapes(w, p, from), [[MR.PAYLOAD.PATH, MR.ROUTE.DIRECT, '3333 77aa', 2, OBSERVER], [MR.PAYLOAD.TXT_MSG, MR.ROUTE.DIRECT, '3333 77aa', 2, OBSERVER]]);
  assert.strictEqual((await p.checks()).pathHop, '77aa3333');
});

test('pathDue: whether a removal or command through an observer would send a PATH first, as owesPath decides; nothing sent', async () => {
  const w = await world();
  const p = await page(w);
  await w.fake.setperm(p.key.pubKey, 3);
  assert.deepStrictEqual([await p.session.pathDue(OBSERVER), await p.session.pathDue(VIA), await p.session.pathDue(OWN)], [false, true, true],
    'no PATH yet: none due directly, one due along a route');
  assert.strictEqual((await p.session.check(OWN, 3000, () => {})).outcome, 'list');
  const other = Object.assign({}, OWN, { route: { hashSize: 2, hops: ['3333', '77aa'] } });
  const from = w.posts.length;
  assert.deepStrictEqual([await p.session.pathDue(OWN), await p.session.pathDue(other), await p.session.pathDue(VIA), await p.session.pathDue(OBSERVER)],
    [false, true, true, true], 'after the PATH along the own route: due on any other way back, direct too');
  assert.strictEqual(w.posts.length, from, 'nothing sent');
  // What it said is what the removal does: a PATH first along other.
  const stranger = toHex((await identity('e1')).pubKey);
  await w.fake.setperm(stranger, 3);
  const list = await p.session.check(OWN, 3000, () => {});
  const at = w.posts.length;
  assert.strictEqual(await p.session.pathDue(other), true);
  const rm = await p.session.remove(other, list.rows, [stranger.slice(0, 12)], 3000, () => {}, false);
  assert.strictEqual(rm.outcome, 'list', JSON.stringify(rm));
  assert.strictEqual(MR.parsePacket(fromHex(w.posts[at].tx)).payloadType, MR.PAYLOAD.PATH, 'the removal sent the PATH pathDue named');
  assert.strictEqual(await p.session.pathDue(other), false, 'and then none is due on that way');
  // A refused route, the node as its own observer, or a locked key: no.
  assert.strictEqual(await p.session.pathDue({ id: OBSERVER, route: { hashSize: 2, hops: ['5a17', '5a17'] } }), false);
  assert.strictEqual(await p.session.pathDue(w.node), false);
  p.handle.lock();
  assert.strictEqual(await p.session.pathDue(VIA), false);
});

test('a route that cannot be used, or the node as observer, ends an action before anything is read or sent', async () => {
  for (const bad of [{ id: OBSERVER, route: { hashSize: 2, hops: ['1111', '2222', '3333', '4444', '5555'] } },
    { id: OBSERVER, route: { hashSize: 2, hops: ['5a17', '5a17'] } }, { id: OBSERVER, route: { hashSize: 1, hops: ['5a'] } },
    { id: OBSERVER, route: { hashSize: 2, hops: ['5A17'] } }, { id: OBSERVER, route: 'x' }, { id: 7 }, { route: null }]) {
    const w = await world();
    const p = await page(w);
    await w.fake.setperm(p.key.pubKey, 3);
    const refused = { outcome: 'error', step: 'start', text: 'That route cannot be used. Pick another, or reload the page.' };
    assert.deepStrictEqual(await p.session.check(bad, 3000, () => {}), refused, JSON.stringify(bad));
    assert.deepStrictEqual(await p.session.command(bad, 'ver', 3000, () => {}, true), refused);
    assert.deepStrictEqual(await p.session.remove(bad, [], [], 3000, () => {}, true), refused);
    assert.deepStrictEqual([w.calls.length, w.posts.length], [0, 0], 'nothing read, nothing sent');
  }
  const w = await world();
  const p = await page(w);
  const own = { outcome: 'error', step: 'start', text: 'A repeater cannot be its own observer.' };
  assert.deepStrictEqual(await p.session.check(Object.assign({}, VIA, { id: w.node.toUpperCase() }), 3000, () => {}), own);
  assert.deepStrictEqual([w.calls.length, w.posts.length], [0, 0]);
});

test('decodeChecks / encodeChecks: defaults, a round trip, the bounds, and malformed state refused', () => {
  assert.deepStrictEqual(SES.decodeChecks({}), { tags: [], blocks: [], loginClock: 0, pathHop: '' });
  const d = { tags: [1, 0xFFFFFFFF], blocks: ['0011223344556677', 'ffeeddccbbaa9988'], loginClock: 7, pathHop: '5a17' };
  assert.deepStrictEqual(SES.decodeChecks(SES.encodeChecks(d)), d);
  const chain = Object.assign({}, d, { pathHop: '44443333222211aa' });
  assert.deepStrictEqual(SES.decodeChecks(SES.encodeChecks(chain)), chain, 'the whole way back of four hops');
  assert.strictEqual(SES.encodeChecks({ tags: [], blocks: [], loginClock: 0 }).pathHop, '', 'no pathHop is stored as none');
  const many = { tags: Array.from({ length: 300 }, (_, i) => i), blocks: Array.from({ length: 5000 }, (_, i) => (i + 0x1000000).toString(16).padStart(16, '0')), loginClock: 1 };
  const kept = SES.decodeChecks(SES.encodeChecks(many));
  assert.deepStrictEqual([kept.tags.length, kept.tags[0], kept.blocks.length, kept.blocks[0]], [256, 44, 4096, (904 + 0x1000000).toString(16).padStart(16, '0')], 'the newest are kept');
  for (const bad of [{ tags: 'x' }, { tags: [-1] }, { tags: [1.5] }, { tags: [2 ** 32] }, { tags: new Array(257).fill(1) },
    { sealed: 7 }, { sealed: 12345678901 }, { sealed: ['AAAAAAAAAAA='] }, { sealed: '!!!' }, { sealed: 'AAAA' }, { sealed: Buffer.alloc(4097 * 8).toString('base64') }, { loginClock: -1 }, { loginClock: '1' },
    { pathHop: 7 }, { pathHop: null }, { pathHop: '5A17' }, { pathHop: '5a1' }, { pathHop: '5a1777a' }, { pathHop: '11112222333344445555' }, { pathHop: 'zz17' }]) {
    assert.throws(() => SES.decodeChecks(bad), /malformed/, JSON.stringify(bad).slice(0, 40));
  }
  assert.deepStrictEqual(SES.blockPrefixes(Uint8Array.from({ length: 40 }, (_, i) => i)), ['0203040506070809', '1213141516171819'],
    'after the 2-byte MAC, whole blocks only');
});

test('the checks at their bounds fit in the key\'s state', async () => {
  const w = await world();
  const p = await page(w);
  const full = {
    tags: Array.from({ length: SES.MAX_TAGS }, () => 0xFFFFFFFF),
    blocks: Array.from({ length: SES.MAX_BLOCKS }, () => 'ff'.repeat(SES.PREFIX_BYTES)),
    loginClock: 0xFFFFFFFF,
    pathHop: 'ffff'.repeat(4),
  };
  await p.handle.updateState(w.node, () => SES.encodeChecks(full));
  assert.strictEqual((await p.checks()).blocks.length, SES.MAX_BLOCKS);
});

test('webTryLock: a held name gives BUSY at once, a free one runs', async () => {
  const calls = [];
  const locks = { request(name, opts, fn) { calls.push([name, opts]); return Promise.resolve(fn(name === 'held' ? null : {})); } };
  const tryLock = SES.webTryLock(locks);
  assert.strictEqual(await tryLock('held', () => 'ran'), SES.BUSY);
  assert.strictEqual(await tryLock('free', () => 'ran'), 'ran');
  assert.deepStrictEqual(calls, [['held', { mode: 'exclusive', ifAvailable: true }], ['free', { mode: 'exclusive', ifAvailable: true }]]);
});

test('session.js has no DOM and no HTML sink', () => {
  const src = require('fs').readFileSync(require('path').join(__dirname, 'admin-console/session.js'), 'utf8');
  for (const re of [/\bdocument\b/, /innerHTML/, /outerHTML/, /insertAdjacentHTML/, /\beval\s*\(/, /new\s+Function\b/, /localStorage|sessionStorage|indexedDB/]) {
    assert.ok(!re.test(src), 'matches ' + re);
  }
});

// A test whose promise never settles would let Node exit 0 without a summary.
process.on('beforeExit', () => { console.error('\nThe tests did not finish: a promise never settled.'); process.exit(1); });

(async () => {
  for (const [name, fn] of tests) {
    try { await fn(); passed++; console.log('  ✓ ' + name); }
    catch (e) { failed++; console.error('  ✗ ' + name + '\n    ' + ((e && e.stack) || e)); }
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
