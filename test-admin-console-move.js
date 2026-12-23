#!/usr/bin/env node
/* Unit tests for moving a node's admin to another admin passkey
 * (admin-console/move.js).
 *
 * The engine runs on fake sessions (the real one is
 * test-admin-console-session.js) with the command box's own resultFor: the
 * three steps in order with the right key for each, where each failure
 * stops the move, and that the old key is marked only once its removal is
 * seen. The panel runs on a small fake document: choosing the passkey (the
 * prompt in the tap), the same passkey twice, the confirmation, a move,
 * a stop and a retry, and which handles it locks again. How the check
 * screen and the console wire it is in test-admin-console-check.js; the
 * key screen's offer is in test-admin-console-enrol.js; the browser flow is
 * test-admin-console-e2e.js.
 */
'use strict';

const assert = require('assert');
const MV = require('./admin-console/move.js');
const CLI = require('./admin-console/cli.js');
const RM = require('./admin-console/remove.js');
const KS = require('./admin-console/keystore.js');
const MSR = require('./public/mesh-session.js');
const { fakeWin, fakeFeed, deferred, settle } = require('./tests/admin-console-fakes.js');

let passed = 0, failed = 0;
const tests = [];
function test(name, fn) { tests.push([name, fn]); }

const NODE = 'a1'.repeat(32);
const OLD = 'b1'.repeat(32), NEW = 'c2'.repeat(32);
const BENCH = { id: 'B0'.repeat(32), name: 'Bench', cli: true };
const HILL = { id: 'C0'.repeat(32), name: 'Hill', cli: true };
const SESSION = { tryLock: () => 'tryLock', now: () => 1, sleep: () => 'sleep', setTimer: () => 't', clearTimer: () => 'c', random: () => 'r' };
const API = () => 'api';

const row = (prefix, who, key) => ({ prefix, perms: 3, admin: true, who, key: key || '', isNew: false, flag: false, blocks: false });
const ROWS = [row(NEW.slice(0, 12), 'own'), row(OLD.slice(0, 12), 'reported', OLD), row('555555555555', 'unknown')];
const REPLY_OK = { outcome: 'reply', text: 'OK', ms: 900 };
const CHECK_OK = { outcome: 'list', login: {}, rows: ROWS, blocked: false, firstList: false, enrolled: true, enrolledNow: true,
  reports: { status: 'queued', list: 'queued' } };
const goneOld = (report) => ({ prefix: OLD.slice(0, 12), key: OLD, who: 'reported', gone: true, report: report || 'queued' });
const REMOVED = { outcome: 'list', rows: [ROWS[0], ROWS[2]], removal: { results: [goneOld()], failed: null } };

function fakeHandle(pub, o) {
  o = o || {};
  const h = {
    pub, locked: 0, statuses: [], touches: 0,
    async ensureKey(node) {
      if (o.ensureError) throw o.ensureError;
      return { nodePub: node, pubKey: pub, status: 'enrolled', created: false, fingerprint: KS.fingerprint(pub), last: 0 };
    },
    async setStatus(node, status) {
      if (o.statusError) throw o.statusError;
      h.statuses.push([node, status]);
    },
    // The key store's touch: a command now; locked once locked.
    touch() {
      if (o.touchLocked) throw Object.assign(new Error('locked'), { code: 'locked' });
      h.touches++;
    },
    lock() { h.locked++; },
  };
  return h;
}

// Sessions for the engine: each records its calls with the key it runs as,
// and answers with o.command, o.check and o.remove (a deferred's promise is
// awaited; an Error is thrown).
function engine(o) {
  const calls = [];
  const answer = (x) => { if (x instanceof Error) throw x; return x && x.p ? x.p : x; };
  const session = (h) => ({
    async command(observer, text, spacingMs, progress, pathFirst) {
      calls.push(['command', h.pub, observer, text, spacingMs, pathFirst]);
      if (o.onCommand) o.onCommand();
      progress('Sending the command…');
      return answer(o.command);
    },
    async check(observer, spacingMs, progress, full) {
      calls.push(['check', h.pub, observer, spacingMs, full]);
      if (o.onCheck) o.onCheck();
      progress('Logging in with your admin key…');
      return answer(o.check);
    },
    async remove(observer, rows, prefixes, spacingMs, progress, pathFirst) {
      calls.push(['remove', h.pub, observer, rows, prefixes, spacingMs, pathFirst]);
      progress('Removing ' + prefixes[0] + '…');
      return answer(o.remove);
    },
    async reportRemoved(key) {
      calls.push(['reportRemoved', h.pub, key]);
      return o.reportRemoved || 'queued';
    },
  });
  return { calls, session };
}

async function runWith(o) {
  const from = o.from || fakeHandle(OLD), to = o.to || fakeHandle(NEW);
  const e = engine(Object.assign({ command: REPLY_OK, check: CHECK_OK, remove: REMOVED }, o));
  const progress = [];
  const out = await MV.run({ from, to, node: NODE, observer: BENCH.id, spacingMs: 2500, progress: (n, t) => progress.push([n, t]) },
    e.session, CLI.resultFor);
  return { out, calls: e.calls, from, to, progress };
}
const kinds = (calls) => calls.map((c) => c[0] + ' ' + c[1].slice(0, 2));

// --- the engine ---

test('run: the old key adds the new one, the new one checks the list and removes the old by prefix; the old key then waits', async () => {
  const r = await runWith({});
  assert.deepStrictEqual(r.out, { outcome: 'moved', noReply: false, removal: REMOVED.removal, oldReport: null });
  assert.deepStrictEqual(r.calls, [
    ['command', OLD, BENCH.id, 'setperm ' + NEW + ' 3', 2500, true],
    ['check', NEW, BENCH.id, 2500, true],
    ['remove', NEW, BENCH.id, ROWS, [OLD.slice(0, 12)], 2500, false],
  ], 'one observer; a PATH before the setperm; a full check, which logs in also when this device has the new key as enrolled; ' +
    'the removal right after the check\'s own PATH and login');
  assert.deepStrictEqual(r.from.statuses, [[NODE, 'pending']], 'the old key is not admin there any more');
  assert.deepStrictEqual(r.to.statuses, []);
  assert.deepStrictEqual(r.progress, [[1, 'Sending the command…'], [2, 'Logging in with your admin key…'], [3, 'Removing ' + OLD.slice(0, 12) + '…']]);
  assert.deepStrictEqual([r.from.locked, r.to.locked], [0, 0], 'the engine locks nothing');
});

test('run: the new key\'s steps count as commands for the old passkey too, so it does not lock from idle time meanwhile', async () => {
  const seen = [];
  let from;
  const r = await runWith({ from: (from = fakeHandle(OLD)), onCheck: () => seen.push(from.touches) });
  assert.strictEqual(seen[0], 1, 'touched as step 2 starts, before its first packet');
  // Step 2: at its start and at its one progress; step 3 the same; and
  // before the record is set.
  assert.strictEqual(r.from.touches, 5);
  // Step 1 is the old key's command; its own steps keep the new key from
  // step 2 on.
  assert.strictEqual(r.to.touches, 2, 'the new key touched as step 1 starts and at its one progress');
  // A passkey locked meanwhile: the steps go on, and the new key's own
  // steps say whether the keys locked.
  const l = await runWith({ from: fakeHandle(OLD, { touchLocked: true }) });
  assert.strictEqual(l.out.outcome, 'moved');
});

test('run: the new passkey counts step 1, the old key\'s command, as a command too, so it does not lock from idle time', async () => {
  const seen = [];
  let to;
  const r = await runWith({ to: (to = fakeHandle(NEW)), onCommand: () => seen.push(to.touches) });
  assert.strictEqual(seen[0], 1, 'touched before step 1\'s first packet');
  assert.strictEqual(r.to.touches, 2);
  // Locked meanwhile: step 1 still goes on; the new key's own step 2 says so.
  const l = await runWith({ to: fakeHandle(NEW, { touchLocked: true }) });
  assert.strictEqual(l.out.outcome, 'moved');
  assert.deepStrictEqual(kinds(l.calls), ['command b1', 'check c2', 'remove c2']);
});

test('run: a step that throws says how far the move got; a locked key store is passed on', async () => {
  const boom = () => new Error('fetch failed');
  const one = await runWith({ command: boom() });
  assert.deepStrictEqual(one.out, { outcome: 'stopped', step: 1, failed: true });
  const two = await runWith({ check: boom() });
  assert.deepStrictEqual(two.out, { outcome: 'stopped', step: 2, failed: true }, 'the new key may be admin already');
  assert.deepStrictEqual(two.from.statuses, []);
  const three = await runWith({ remove: boom() });
  assert.deepStrictEqual(three.out, { outcome: 'stopped', step: 3, failed: true }, 'the old key may be gone already');
  assert.deepStrictEqual(three.from.statuses, []);
  for (const at of ['command', 'check', 'remove']) {
    await assert.rejects(runWith({ [at]: Object.assign(new Error('locked'), { code: 'locked' }) }), (e) => e.code === 'locked', at);
  }
  await assert.rejects(runWith({ to: fakeHandle(NEW, { ensureError: boom() }) }), /fetch failed/, 'before step 1: the panel says nothing changed');
});

test('run: a move done on the node stays done when the old key\'s record cannot be set (its passkey locked at the last moment)', async () => {
  const r = await runWith({ from: fakeHandle(OLD, { statusError: Object.assign(new Error('locked'), { code: 'locked' }) }) });
  assert.deepStrictEqual(r.out, { outcome: 'moved', noReply: false, removal: REMOVED.removal, oldReport: null });
  const s = await runWith({ from: fakeHandle(OLD, { statusError: new Error('IndexedDB') }) });
  assert.strictEqual(s.out.outcome, 'moved');
});

test('run: the same key from both passkeys sends nothing', async () => {
  const r = await runWith({ to: fakeHandle(OLD) });
  assert.deepStrictEqual(r.out, { outcome: 'same' });
  assert.deepStrictEqual(r.calls, []);
  assert.deepStrictEqual(r.from.statuses, []);
});

test('run, step 1: a node that refuses, a command that never went out, signed out or locked: nothing more is sent', async () => {
  let r = await runWith({ command: { outcome: 'reply', text: 'Err - invalid params', ms: 800 } });
  assert.deepStrictEqual(r.out, { outcome: 'stopped', step: 1, text: 'The node did not take the new key. It answered: Err - invalid params' });
  assert.deepStrictEqual(kinds(r.calls), ['command b1']);
  assert.deepStrictEqual(r.from.statuses, []);
  r = await runWith({ command: { outcome: 'reply', text: ' OK ', ms: 800 } });
  assert.strictEqual(r.out.outcome, 'moved', 'the reply as the node sends it, spaces aside');
  r = await runWith({ command: { outcome: 'no_reply', text: 'The observer dropped it.', status: 'dropped' } });
  assert.deepStrictEqual(r.out, { outcome: 'stopped', step: 1, text: 'Not sent: The observer dropped it.' });
  assert.deepStrictEqual(kinds(r.calls), ['command b1']);
  r = await runWith({ command: { outcome: 'error', step: 'path', text: 'Refused.' } });
  assert.deepStrictEqual(r.out, { outcome: 'stopped', step: 1, text: 'Not sent: the PATH before it failed. Refused.' });
  r = await runWith({ command: { outcome: 'busy' } });
  assert.deepStrictEqual(r.out.step, 1);
  assert.match(r.out.text, /^Another tab of this browser is talking to this node/);
  r = await runWith({ command: { outcome: 'no_reply', text: 'Sign in again.', status: 'http_401' } });
  assert.deepStrictEqual(r.out, { outcome: 'signed_out' });
  r = await runWith({ command: { outcome: 'locked' } });
  assert.deepStrictEqual(r.out, { outcome: 'locked' });
  assert.deepStrictEqual(kinds(r.calls), ['command b1']);
});

test('run: no reply to the setperm, which may have run anyway: the new key\'s check decides', async () => {
  const r = await runWith({ command: { outcome: 'no_reply', text: 'No answer came.', status: 'no_answer' } });
  assert.deepStrictEqual(r.out, { outcome: 'moved', noReply: true, removal: REMOVED.removal, oldReport: null });
  assert.deepStrictEqual(kinds(r.calls), ['command b1', 'check c2', 'remove c2']);
});

test('run, step 2: the new key not admin, no list, a new admin entry, or not counted as enrolled: the old key stays', async () => {
  for (const check of [{ outcome: 'not_admin', login: {} }, { outcome: 'no_login', text: 'x' }, { outcome: 'no_list', text: 'y' },
    { outcome: 'error', step: 'explain', text: 'z' }, { outcome: 'busy' }, Object.assign({}, CHECK_OK, { blocked: true, enrolled: true }),
    Object.assign({}, CHECK_OK, { enrolled: false })]) {
    const r = await runWith({ check, command: { outcome: 'no_reply', text: 'No answer came.', status: 'no_answer' } });
    assert.deepStrictEqual(r.out, { outcome: 'stopped', step: 2, out: check, noReply: true }, check.outcome);
    assert.deepStrictEqual(kinds(r.calls), ['command b1', 'check c2'], check.outcome);
    assert.deepStrictEqual(r.from.statuses, [], check.outcome);
  }
  assert.deepStrictEqual((await runWith({ check: { outcome: 'signed_out' } })).out, { outcome: 'signed_out' });
  assert.deepStrictEqual((await runWith({ check: { outcome: 'locked' } })).out, { outcome: 'locked' });
});

test('run: an old key the list no longer has is not removed again, is reported removed through the new key, and still waits', async () => {
  const r = await runWith({ check: Object.assign({}, CHECK_OK, { rows: [ROWS[0], ROWS[2]] }) });
  assert.deepStrictEqual(r.out, { outcome: 'moved', noReply: false, removal: null, oldReport: 'queued' });
  assert.deepStrictEqual(kinds(r.calls), ['command b1', 'check c2', 'reportRemoved c2']);
  assert.deepStrictEqual(r.calls[2], ['reportRemoved', NEW, OLD], 'the old key in full, by the new key\'s session');
  assert.deepStrictEqual(r.from.statuses, [[NODE, 'pending']]);
  const f = await runWith({ check: Object.assign({}, CHECK_OK, { rows: [ROWS[0], ROWS[2]] }), reportRemoved: 'failed' });
  assert.deepStrictEqual(f.out, { outcome: 'moved', noReply: false, removal: null, oldReport: 'failed' });
  assert.deepStrictEqual(f.from.statuses, [[NODE, 'pending']], 'the move is done on the node all the same');
});

test('run: tried again after step 3 removed the old key but could not read the list: moved, and the old key reported removed', async () => {
  // The first try: the removal went out, the list after it never came.
  const stop = { outcome: 'no_list', text: 'x', removal: { results: [Object.assign(goneOld(), { gone: null })], failed: null } };
  const first = await runWith({ remove: stop });
  assert.deepStrictEqual(first.out, { outcome: 'stopped', step: 3, out: stop });
  // Try again: the old key is gone, so its setperm gets no reply, and the
  // new key's list no longer has it.
  const again = await runWith({ command: { outcome: 'no_reply', text: 'No answer came.', status: 'no_answer' },
    check: Object.assign({}, CHECK_OK, { rows: [ROWS[0], ROWS[2]] }) });
  assert.deepStrictEqual(again.out, { outcome: 'moved', noReply: true, removal: null, oldReport: 'queued' });
  assert.deepStrictEqual(kinds(again.calls), ['command b1', 'check c2', 'reportRemoved c2']);
  assert.strictEqual(MV.movedText(again.out), 'Moved: the node\'s access list shows the new key as admin. Your old key was not in it. ' +
    'No reply came to the setperm, but the new key\'s check showed it as admin.');
});

test('run, step 3: still listed, no list after it, refused, or not sent: stopped, and the old key not marked', async () => {
  for (const remove of [
    { outcome: 'list', rows: ROWS, removal: { results: [Object.assign(goneOld(), { gone: false })], failed: null } },
    { outcome: 'no_list', text: 'x', removal: { results: [Object.assign(goneOld(), { gone: null })], failed: null } },
    { outcome: 'refused', why: 'shared_prefix', prefix: OLD.slice(0, 12) },
    { outcome: 'error', step: 'remove', text: 'Refused.' },
    { outcome: 'busy' },
  ]) {
    const r = await runWith({ remove });
    assert.deepStrictEqual(r.out, { outcome: 'stopped', step: 3, out: remove }, remove.outcome);
    assert.deepStrictEqual(r.from.statuses, [], remove.outcome);
  }
  assert.deepStrictEqual((await runWith({ remove: { outcome: 'signed_out' } })).out, { outcome: 'signed_out' });
  assert.deepStrictEqual((await runWith({ remove: { outcome: 'error', step: 'remove', text: 'Sign in again.', status: 'http_401' } })).out,
    { outcome: 'signed_out' });
  assert.deepStrictEqual((await runWith({ remove: { outcome: 'locked' } })).out, { outcome: 'locked' });
});

// --- the words ---

test('askText: both fingerprints, the steps with the full new key and the wait, and the packets on air', () => {
  const q = MV.askText('b1b1 b1b1 b1b1', 'c2c2 c2c2 c2c2', NEW, 6000);
  assert.strictEqual(q.text, 'Move this node\'s admin from key b1b1 b1b1 b1b1 to key c2c2 c2c2 c2c2? The console takes three steps, up to 11 packets ' +
    'on air. If one fails, the move stops there.');
  assert.deepStrictEqual(q.steps, [
    'Your current admin key adds the new key as admin: "setperm ' + NEW + ' 3".',
    'The new key logs in and reads the access list, which must show it as admin.',
    'The new key removes your current key from the access list, waits 6 s for the node to save its list, and reads the list again.',
  ]);
  assert.match(MV.askText('a', 'b', NEW, 2500).steps[2], / waits 3 s /, 'whole seconds');
  assert.strictEqual(MV.PACKETS, 11);
});

test('movedText: removed or not in the list; no reply to the setperm; a removal not recorded', () => {
  assert.strictEqual(MV.movedText({ removal: REMOVED.removal, noReply: false }),
    'Moved: the node\'s access list shows the new key as admin, and your old key is gone from it.');
  assert.strictEqual(MV.movedText({ removal: null, noReply: true }), 'Moved: the node\'s access list shows the new key as admin. Your old ' +
    'key was not in it. No reply came to the setperm, but the new key\'s check showed it as admin.');
  assert.match(MV.movedText({ removal: { results: [goneOld('failed')], failed: null }, noReply: false }),
    / Could not record the old key's removal on your account\.$/);
  assert.strictEqual(MV.movedText({ removal: null, oldReport: 'failed', noReply: false }), 'Moved: the node\'s access list shows the new ' +
    'key as admin. Your old key was not in it. Could not record the old key\'s removal on your account.');
  assert.doesNotMatch(MV.movedText({ removal: null, oldReport: 'queued', noReply: false }), /Could not record/);
});

test('checkStopText and stopText: where the move stopped, why, and that the old key stays', () => {
  const kept = ' Your current admin key was not removed.';
  assert.strictEqual(MV.checkStopText({ outcome: 'not_admin' }, false), 'Stopped at step 2: the node logged the new key in without admin.' + kept);
  assert.strictEqual(MV.checkStopText({ outcome: 'not_admin' }, true),
    'Stopped at step 2: the node logged the new key in without admin, and no reply came to the setperm.' + kept);
  assert.strictEqual(MV.checkStopText({ outcome: 'no_login', text: 'No answer.' }), 'Stopped at step 2: no login answer came for the new key: No answer.' + kept);
  assert.strictEqual(MV.checkStopText({ outcome: 'no_list', text: 'Too long.' }),
    'Stopped at step 2: the new key is admin, but no access list came: Too long.' + kept);
  assert.strictEqual(MV.checkStopText(Object.assign({}, CHECK_OK, { blocked: true })), 'Stopped at step 2: the new key is admin, but the access ' +
    'list has a new admin entry that is not one of your keys. Check access and look at the marked entries.' + kept);
  assert.strictEqual(MV.checkStopText({ outcome: 'busy' }), 'Stopped at step 2: another tab of this browser is talking to this node.' + kept);
  assert.strictEqual(MV.checkStopText({ outcome: 'error', text: 'CoreScope could not match the list.' }),
    'Stopped at step 2: CoreScope could not match the list.' + kept);
  assert.strictEqual(MV.checkStopText({ outcome: 'error' }), 'Stopped at step 2: something went wrong.' + kept);

  assert.deepStrictEqual(MV.stopText({ step: 1, text: 'Not sent: x' }, RM.removalLines),
    { text: 'Stopped at step 1, before anything changed on the node. Not sent: x', lines: [] });
  assert.deepStrictEqual(MV.stopText({ step: 2, out: { outcome: 'not_admin' }, noReply: false }, RM.removalLines),
    { text: MV.checkStopText({ outcome: 'not_admin' }, false), lines: [] });
  const kept3 = { results: [Object.assign(goneOld(), { gone: false })], failed: null };
  assert.deepStrictEqual(MV.stopText({ step: 3, out: { outcome: 'list', removal: kept3 } }, RM.removalLines), {
    text: 'Stopped at step 3: the new key is admin, but removing your current key did not finish. Tap "Try again": the new key then ' +
      'removes your current key.',
    lines: RM.removalLines(kept3),
  });
  assert.deepStrictEqual(MV.stopText({ step: 3, out: { outcome: 'refused', why: 'shared_prefix' } }, RM.removalLines), {
    text: 'Stopped at step 3: the new key is admin, but the console cannot tell which entry a removal by prefix would take. Tap "Try ' +
      'again": the new key then removes your current key.',
    lines: [],
  });
  assert.match(MV.stopText({ step: 3, out: { outcome: 'busy' } }, RM.removalLines).text,
    /^Stopped at step 3: the new key is admin, but another tab of this browser is talking to this node\./);
  // A step that threw: what may have changed by then.
  assert.deepStrictEqual(MV.stopText({ step: 1, failed: true }, RM.removalLines), { text: 'Stopped at step 1: something went wrong. ' +
    'The node may have taken the new key already.' + kept + ' Try again.', lines: [] });
  assert.deepStrictEqual(MV.stopText({ step: 2, failed: true }, RM.removalLines), { text: 'Stopped at step 2: something went wrong. ' +
    'The new key may be admin on the node already.' + kept + ' Try again.', lines: [] });
  assert.deepStrictEqual(MV.stopText({ step: 3, failed: true }, RM.removalLines), { text: 'Stopped at step 3: the new key is admin, but ' +
    'something went wrong while it removed your current key, which may be gone already. Tap "Try again": the new key then removes ' +
    'your current key.', lines: [] });
});

// --- the panel ---

// mountMove mounts the panel with sessions as engine() makes them; open(a)
// is t.open(over) with a from OLD, no to, and a newHandle giving NEW.
function mountMove(o) {
  o = o || {};
  const win = fakeWin();
  const feed = fakeFeed();
  const e = engine(Object.assign({ command: REPLY_OK, check: CHECK_OK, remove: REMOVED }, o));
  const t = { win, el: win.el, feed, calls: e.calls, sessions: [], running: [], signedOut: 0, locked: 0, asked: [], moved: [],
    observer: o.observer === undefined ? BENCH : o.observer, from: fakeHandle(OLD), next: fakeHandle(NEW) };
  t.ui = MV.mount(win, {
    api: API, feed, session: SESSION, MS: { candidateKey: MSR.candidateKey, observerLabel: (c) => c.name + ' · SNR 7.5 dB' }, waitMs: 6000,
    cliResult: CLI.resultFor, removalLines: RM.removalLines, fingerprint: KS.fingerprint,
    observer: () => t.observer, spacingMs: () => 2500,
    createSession(deps) { t.sessions.push(deps); return e.session(deps.handle); },
    onRunning(r) { t.running.push(r); },
    onSignedOut() { t.signedOut++; },
    onLocked() { t.locked++; },
  });
  t.open = (over) => {
    t.a = Object.assign({
      node: NODE, from: t.from, to: null,
      newHandle(kind) { t.asked.push(kind); return t.answer ? t.answer.p : Promise.resolve({ handle: t.next }); },
      errorText: (err) => 'passkey said ' + err.code,
      onMoved(to, from, note) { t.moved.push([to, from, note]); },
    }, over || {});
    t.ui.open(t.a);
  };
  return t;
}
const tap = async (t, id) => { t.el(id).fire('click'); await settle(); };
// Which choice buttons show (Cancel always does: the page's markup).
const shownIds = (t) => ['console-move-make', 'console-move-use', 'console-move-go'].filter((id) => !t.el(id).hidden);
const stepTexts = (t) => t.el('console-move-steps').children.map((li) => li.textContent);

test('open: the panel asks which admin passkey to move to; nothing runs yet', async () => {
  const t = mountMove();
  t.open();
  await settle();
  assert.strictEqual(t.el('console-move').hidden, false);
  assert.strictEqual(t.el('console-move').getAttribute('data-state'), 'choose');
  assert.match(t.el('console-move-text').textContent, /^Your admin key for this node then comes from another admin passkey/);
  assert.deepStrictEqual(shownIds(t), ['console-move-make', 'console-move-use']);
  assert.deepStrictEqual([t.el('console-move-steps').hidden, t.el('console-move-observer').hidden, t.el('console-move-error').hidden], [true, true, true]);
  assert.deepStrictEqual(t.calls, []);
});

test('choose: the prompt comes in the tap; then both fingerprints, the observer and the three steps', async () => {
  const t = mountMove();
  t.open();
  t.el('console-move-use').fire('click');
  assert.deepStrictEqual(t.asked, ['use'], 'asked before any await');
  assert.strictEqual(t.el('console-move-use').disabled, true, 'no second prompt meanwhile');
  await settle();
  assert.strictEqual(t.el('console-move').getAttribute('data-state'), 'ask');
  assert.strictEqual(t.el('console-move-text').textContent, MV.askText(KS.fingerprint(OLD), KS.fingerprint(NEW), NEW, 6000).text);
  assert.strictEqual(t.el('console-move-observer').textContent, 'Observer: Bench · SNR 7.5 dB');
  assert.deepStrictEqual(stepTexts(t), MV.askText('', '', NEW, 6000).steps);
  assert.deepStrictEqual(shownIds(t), ['console-move-go']);
  assert.deepStrictEqual([t.el('console-move-go').textContent, t.el('console-move-go').disabled], ['Move', false]);
  const m = mountMove();
  m.open();
  await tap(m, 'console-move-make');
  assert.deepStrictEqual(m.asked, ['make']);
  assert.strictEqual(m.el('console-move').getAttribute('data-state'), 'ask');
});

test('choose: the same passkey twice, a passkey made without its bytes yet, or a prompt that failed: asked again, nothing sent', async () => {
  const t = mountMove();
  t.next = fakeHandle(OLD);
  t.open();
  await tap(t, 'console-move-use');
  assert.strictEqual(t.el('console-move').getAttribute('data-state'), 'choose');
  assert.strictEqual(t.el('console-move-error').textContent, 'That is the admin passkey you are moving from. Choose another one.');
  assert.strictEqual(t.el('console-move-error').hidden, false);
  assert.strictEqual(t.next.locked, 1, 'the handle chosen here is locked again');
  assert.strictEqual(t.from.locked, 0);
  const m = mountMove();
  m.open();
  m.answer = { p: Promise.resolve({ made: true }) };
  await tap(m, 'console-move-make');
  assert.strictEqual(m.el('console-move-error').textContent, 'The admin passkey is made. Tap "Use another admin passkey" to choose it.');
  assert.strictEqual(m.el('console-move-make').disabled, false, 'free to choose again');
  const f = mountMove();
  f.open();
  f.answer = { p: Promise.reject(Object.assign(new Error('x'), { code: 'cancelled' })) };
  await tap(f, 'console-move-use');
  assert.strictEqual(f.el('console-move-error').textContent, 'passkey said cancelled');
  assert.strictEqual(f.el('console-move').getAttribute('data-state'), 'choose');
  const k = mountMove();
  k.next = fakeHandle(NEW, { ensureError: Object.assign(new Error('x'), { code: 'too_many_keys' }) });
  k.open();
  await tap(k, 'console-move-use');
  assert.strictEqual(k.el('console-move-error').textContent, 'passkey said too_many_keys', 'the key store\'s refusal in its words');
  assert.strictEqual(k.next.locked, 1);
  for (const x of [t, m, f, k]) assert.deepStrictEqual(x.calls, []);
});

test('open with the new passkey already known (from the previous one): straight to the confirmation, and that handle is never locked here', async () => {
  const t = mountMove();
  const kept = fakeHandle(NEW);
  t.open({ to: kept });
  await settle();
  assert.strictEqual(t.el('console-move').getAttribute('data-state'), 'ask');
  assert.deepStrictEqual(t.asked, []);
  await tap(t, 'console-move-cancel');
  assert.strictEqual(t.el('console-move').hidden, true);
  assert.strictEqual(kept.locked, 0, 'not chosen here, not locked here');
  const c = mountMove();
  c.open();
  await tap(c, 'console-move-use');
  await tap(c, 'console-move-cancel');
  assert.strictEqual(c.next.locked, 1, 'chosen here and not used: locked');
});

test('move: one live feed for the three steps, through the chosen observer; the panel closes and the key screen hears of it', async () => {
  const t = mountMove();
  t.open();
  await tap(t, 'console-move-use');
  await tap(t, 'console-move-go');
  assert.deepStrictEqual(t.feed.log, ['acquire', 'release']);
  assert.deepStrictEqual(t.running, [true, false]);
  assert.deepStrictEqual(kinds(t.calls), ['command b1', 'check c2', 'remove c2']);
  assert.deepStrictEqual(t.calls.map((c) => c[2]), [BENCH, BENCH, BENCH],
    'each step gets the chosen candidate itself, with its route when it has one');
  assert.deepStrictEqual(t.sessions.map((d) => [d.handle.pub, d.node, d.api, d.listen, d.tryLock]),
    [[OLD, NODE, API, t.feed.listen, SESSION.tryLock], [NEW, NODE, API, t.feed.listen, SESSION.tryLock], [NEW, NODE, API, t.feed.listen, SESSION.tryLock]]);
  assert.deepStrictEqual(t.moved, [[t.next, t.from, MV.movedText({ removal: REMOVED.removal, noReply: false })]]);
  assert.strictEqual(t.el('console-move').hidden, true);
  assert.strictEqual(t.el('console-move').getAttribute('data-state'), 'choose', 'a closed panel holds no run');
  assert.deepStrictEqual([t.next.locked, t.from.locked], [0, 0], 'the new key is the one in use now; the old stays for the next node');
});

test('move: progress names the step; a stop says where, keeps both keys and offers to try again; the retry starts over', async () => {
  const gate = deferred();
  const t = mountMove({ check: { p: gate.p } });
  t.open();
  await tap(t, 'console-move-use');
  t.el('console-move-go').fire('click');
  await settle();
  assert.strictEqual(t.el('console-move-progress').textContent, 'Step 2 of 3: Logging in with your admin key…');
  assert.strictEqual(t.el('console-move').getAttribute('data-state'), 'running');
  assert.deepStrictEqual([t.el('console-move-go').disabled, t.el('console-move-cancel').disabled], [true, true]);
  gate.resolve({ outcome: 'not_admin', login: {} });
  await settle();
  assert.strictEqual(t.el('console-move').getAttribute('data-state'), 'ask');
  assert.strictEqual(t.el('console-move-error').textContent, MV.checkStopText({ outcome: 'not_admin' }, false));
  assert.deepStrictEqual([t.el('console-move-go').textContent, t.el('console-move-go').disabled], ['Try again', false]);
  assert.strictEqual(t.el('console-move-progress').textContent, '');
  assert.deepStrictEqual(t.moved, []);
  assert.deepStrictEqual([t.next.locked, t.from.locked], [0, 0]);
  const before = t.calls.length;
  await tap(t, 'console-move-go');
  assert.deepStrictEqual(kinds(t.calls.slice(before)), ['command b1', 'check c2'], 'again from the setperm');
  const r = mountMove({ remove: { outcome: 'list', rows: ROWS, removal: { results: [Object.assign(goneOld(), { gone: false })], failed: null } } });
  r.open();
  await tap(r, 'console-move-use');
  await tap(r, 'console-move-go');
  assert.match(r.el('console-move-error').textContent, /^Stopped at step 3: /);
  assert.deepStrictEqual(r.el('console-move-result').children.map((li) => li.getAttribute('data-kind')), ['kept']);
  assert.strictEqual(r.el('console-move-result').hidden, false);
});

test('move: another observer chosen after the confirmation: it names that one first and sends nothing; the next press goes through it', async () => {
  const t = mountMove();
  t.open();
  await tap(t, 'console-move-use');
  t.observer = HILL;
  await tap(t, 'console-move-go');
  assert.deepStrictEqual([t.calls, t.feed.log], [[], []], 'nothing sent through an observer the panel did not name');
  assert.strictEqual(t.el('console-move').getAttribute('data-state'), 'ask');
  assert.strictEqual(t.el('console-move-observer').textContent, 'Observer: Hill · SNR 7.5 dB');
  assert.deepStrictEqual([t.el('console-move-error').textContent, t.el('console-move-error').hidden],
    ['The observer changed. Check the one named here, then press Move again.', false]);
  assert.deepStrictEqual(t.asked, ['use'], 'no second passkey prompt');
  await tap(t, 'console-move-go');
  assert.ok(t.calls.length > 0, 'the move ran');
  const sent = t.calls.filter((c) => c[0] !== 'reportRemoved');
  assert.deepStrictEqual(sent.map((c) => c[0]), ['command', 'check', 'remove']);
  assert.ok(sent.every((c) => c[2] === HILL), 'every step through the observer named');
  // The same observer by a route through a repeater is another way.
  const r = mountMove();
  r.open();
  await tap(r, 'console-move-use');
  r.observer = Object.assign({}, BENCH, { hop: { prefix: 'ab', name: 'Mid' }, route: ['ab'] });
  await tap(r, 'console-move-go');
  assert.deepStrictEqual(r.calls, [], 'a route the panel did not name sends nothing');
});

test('move: without an observer it cannot start; a check, a command or a removal running holds it', async () => {
  const t = mountMove({ observer: null });
  t.open();
  await tap(t, 'console-move-use');
  assert.strictEqual(t.el('console-move-error').textContent,
    'No observer that can send heard this repeater lately, directly or through a repeater in between, so the console cannot move its admin.');
  assert.strictEqual(t.el('console-move-go').disabled, true);
  t.observer = BENCH;
  t.ui.hold(true);
  assert.strictEqual(t.el('console-move-go').disabled, true);
  await tap(t, 'console-move-go');
  assert.deepStrictEqual(t.calls, [], 'held: nothing runs');
  t.ui.hold(false);
  assert.strictEqual(t.el('console-move-go').disabled, false);
});

test('move: signed out, locked, a feed that will not open, or an engine that throws', async () => {
  const s = mountMove({ check: { outcome: 'signed_out' } });
  s.open();
  await tap(s, 'console-move-use');
  await tap(s, 'console-move-go');
  assert.strictEqual(s.signedOut, 1);
  assert.strictEqual(s.el('console-move').hidden, true);
  assert.strictEqual(s.next.locked, 1, 'a chosen handle is not kept');
  const l = mountMove({ remove: { outcome: 'locked' } });
  l.open();
  await tap(l, 'console-move-use');
  await tap(l, 'console-move-go');
  assert.strictEqual(l.locked, 1);
  assert.strictEqual(l.el('console-move').hidden, true);
  const thrown = mountMove({ command: Object.assign(new Error('gone'), { code: 'locked' }) });
  thrown.open();
  await tap(thrown, 'console-move-use');
  await tap(thrown, 'console-move-go');
  assert.strictEqual(thrown.locked, 1, 'the key store\'s locked error');
  const odd = mountMove({ command: new Error('odd') });
  odd.open();
  await tap(odd, 'console-move-use');
  await tap(odd, 'console-move-go');
  assert.strictEqual(odd.el('console-move-error').textContent, 'Stopped at step 1: something went wrong. The node may have taken the new ' +
    'key already. Your current admin key was not removed. Try again.');
  assert.deepStrictEqual(odd.running, [true, false]);
  // A network error in step 3 (session.js reads the account's keys): the
  // stop says the old key may be gone, not that nothing changed.
  const late = mountMove({ remove: new Error('fetch failed') });
  late.open();
  await tap(late, 'console-move-use');
  await tap(late, 'console-move-go');
  assert.match(late.el('console-move-error').textContent, /^Stopped at step 3: the new key is admin, but something went wrong/);
  assert.strictEqual(late.el('console-move-go').textContent, 'Try again');
  // Thrown before the first step: nothing went out.
  const early = mountMove();
  early.open();
  await tap(early, 'console-move-use');
  early.next.ensureKey = async () => { throw new Error('IndexedDB'); };
  await tap(early, 'console-move-go');
  assert.strictEqual(early.el('console-move-error').textContent, 'Stopped at step 1, before anything changed on the node. Something went ' +
    'wrong. Try again.');
  assert.deepStrictEqual(early.calls, []);
  const f = mountMove();
  f.feed.fail = true;
  f.open();
  await tap(f, 'console-move-use');
  await tap(f, 'console-move-go');
  assert.match(f.el('console-move-error').textContent, /Could not open CoreScope's live feed/);
  assert.deepStrictEqual(f.calls, []);
});

test('hide while a prompt or a move is out: the late answer draws nothing, and a late handle is locked', async () => {
  const t = mountMove();
  t.answer = deferred();
  t.open();
  t.el('console-move-use').fire('click');
  t.ui.hide();
  t.answer.resolve({ handle: t.next });
  await settle();
  assert.strictEqual(t.next.locked, 1);
  assert.strictEqual(t.el('console-move').hidden, true);
  const gate = deferred();
  const m = mountMove({ check: { p: gate.p } });
  m.open();
  await tap(m, 'console-move-use');
  m.el('console-move-go').fire('click');
  await settle();
  m.ui.hide();
  gate.resolve(CHECK_OK);
  await settle();
  assert.deepStrictEqual(m.moved, [], 'the key screen moved on');
  assert.deepStrictEqual(m.running, [true, false], 'but the others are let go');
  assert.strictEqual(m.el('console-move').hidden, true);
  assert.deepStrictEqual(kinds(m.calls), ['command b1', 'check c2', 'remove c2'], 'the run ends on its own node, unseen');
  assert.deepStrictEqual(m.sessions.map((d) => d.node), [NODE, NODE, NODE]);
  // A stop after the panel closed: nothing drawn into it either.
  const gate2 = deferred();
  const s = mountMove({ check: { p: gate2.p } });
  s.open();
  await tap(s, 'console-move-use');
  s.el('console-move-go').fire('click');
  await settle();
  s.ui.hide();
  gate2.resolve({ outcome: 'not_admin', login: {} });
  await settle();
  assert.deepStrictEqual([s.el('console-move').getAttribute('data-state'), s.el('console-move-error').hidden, s.el('console-move-go').textContent],
    ['choose', true, 'Move'], 'a closed panel shows no stop');
});

test('move.js has no HTML sink and no storage of its own', () => {
  const src = require('fs').readFileSync(require('path').join(__dirname, 'admin-console/move.js'), 'utf8');
  for (const re of [/innerHTML/, /outerHTML/, /insertAdjacentHTML/, /document\.write/, /\beval\s*\(/, /new\s+Function\b/,
    /localStorage|sessionStorage|indexedDB/]) {
    assert.ok(!re.test(src), String(re));
  }
});

// A test whose promise never settles would let Node exit 0 without a summary.
process.on('beforeExit', () => { console.error('\nThe tests did not finish: a promise never settled.'); process.exit(1); });

(async () => {
  for (const [name, fn] of tests) {
    try {
      await fn();
      passed++;
      console.log('  ✓ ' + name);
    } catch (e) {
      failed++;
      console.log('  ✗ ' + name);
      console.log(e && e.stack ? e.stack.split('\n').slice(0, 12).join('\n') : e);
    }
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
