#!/usr/bin/env node
/* Unit tests for the admin console's command box (admin-console/cli.js;
 * contract docs/specs/gateway-downlink.md §11 step 3).
 *
 * The box runs on a small fake document with a fake engine (the real one is
 * test-admin-console-session.js) and a fake feed: which observers are
 * offered, what is refused before anything opens, what a command sends to
 * the engine, where each outcome goes (the history or the error line), the
 * PATH first after no reply, the history's cap and its life, one command at
 * a time, and a box whose screen moved on. How the check screen and the
 * console wire it is in test-admin-console-check.js; the browser flow is
 * test-admin-console-e2e.js.
 */
'use strict';

const assert = require('assert');
const CLI = require('./admin-console/cli.js');
const SES = require('./admin-console/session.js');
const MS = require('./public/mesh-session.js');
const { fakeWin, fakeFeed, deferred, settle } = require('./tests/admin-console-fakes.js');

let passed = 0, failed = 0;
const tests = [];
function test(name, fn) { tests.push([name, fn]); }

const NODE = 'a1'.repeat(32), OTHER_NODE = 'a2'.repeat(32);
const BENCH = 'B0'.repeat(32), HOME = 'C0'.repeat(32), PLAIN = 'D0'.repeat(32);
const CANDS = [
  { id: PLAIN, name: 'Plain', iata: '', snr: 12, leftMs: 36000, cli: false },
  { id: BENCH, name: 'Bench', iata: 'CPH', snr: 7.5, leftMs: 36000, cli: true },
  { id: HOME, name: 'Home', iata: '', snr: 3, leftMs: 400, cli: true },
];
const HANDLE = { account: 'acc' }, HANDLE2 = { account: 'acc' };
const SESSION = { tryLock: () => 'tryLock', now: () => 1, sleep: () => 'sleep', setTimer: () => 't', clearTimer: () => 'c', random: () => 'r' };
const API = () => 'api';

// mountCli mounts the box; outs are the engine's answers in turn (a
// deferred's promise is awaited, an Error thrown).
function mountCli(o) {
  o = o || {};
  const win = fakeWin();
  const feed = fakeFeed();
  const t = { win, feed, el: win.el, sessions: [], commands: [], running: [], signedOut: 0, locked: 0, outs: (o.outs || []).slice() };
  t.box = CLI.mount(win, {
    api: API, feed, MS, session: SESSION, commandProblem: SES.commandProblem,
    createSession(deps) {
      t.sessions.push(deps);
      feed.log.push('create');
      return {
        async command(observer, text, spacingMs, progress, pathFirst) {
          // The engine gets the candidate: recorded by its
          // picker key, which for a direct one is its id; t.got keeps it.
          t.commands.push({ observer: MS.candidateKey(observer), text, spacingMs, pathFirst });
          (t.got = t.got || []).push(observer);
          progress('Sending the command…', 'pending');
          t.lastProgress = progress;
          const next = t.outs.shift();
          if (next instanceof Error) throw next;
          return next && next.p ? next.p : next;
        },
      };
    },
    onRunning(r) { t.running.push(r); },
    onSignedOut() { t.signedOut++; },
    onLocked() { t.locked++; },
  });
  return t;
}

function shown(o) {
  const t = mountCli(o);
  t.box.show(HANDLE, NODE, CANDS, 3000, BENCH);
  return t;
}

async function send(t, text) {
  t.el('console-cli-text').value = text;
  t.el('console-cli-form').fire('submit');
  await settle();
}

// The page reads the history oldest first; entries gives it newest
// first, as it is kept.
const entries = (t) => t.el('console-cli-history').children.slice().reverse();
const history = (t) => entries(t).map((li) =>
  [li.getAttribute('data-kind'), li.children[0].textContent, li.children[1].textContent]);
const reply = (text, ms) => ({ outcome: 'reply', text, ms: ms == null ? 1234 : ms });
const NO_REPLY = { outcome: 'no_reply', text: 'Sent on air, but no answer was heard within 20 s.', status: 'sent' };

// --- pure helpers ---

test('cliObservers: only those whose status says cli: true, in their order', () => {
  assert.deepStrictEqual(CLI.cliObservers(CANDS).map((c) => c.id), [BENCH, HOME]);
  assert.deepStrictEqual(CLI.cliObservers([{ id: 'x', cli: 'true' }, { id: 'y', cli: 1 }, { id: 'z' }]), []);
});

test('resultFor: a reply, with its time and an empty one named; the next command sends no PATH', () => {
  assert.deepStrictEqual(CLI.resultFor(reply('v1.19.0', 1234)), { to: 'history', kind: 'reply', text: 'v1.19.0', meta: 'reply in 1.2 s', pathFirst: false });
  assert.deepStrictEqual(CLI.resultFor(reply('', 50)), { to: 'history', kind: 'reply', text: '(an empty reply)', meta: 'reply in 0.1 s', pathFirst: false });
  assert.strictEqual(CLI.resultFor(reply('a\nb', 0)).text, 'a\nb', 'line breaks kept');
});

test('resultFor: no reply that may have gone out goes in the history, and the next command sends a PATH first', () => {
  for (const status of ['sent', 'published', 'unknown', 'timeout', 'network', undefined]) {
    assert.deepStrictEqual(CLI.resultFor({ outcome: 'no_reply', text: 'No answer within 20 s.', status }), {
      to: 'history', kind: 'no_reply', meta: 'no reply', pathFirst: true,
      text: 'No reply. No answer within 20 s. It may have run anyway: send it again to retry. The next command sends a PATH first.' +
        ' If no command gets a reply, Check access shows whether this key is still admin.',
    }, String(status));
  }
});

// A reply refused only because its clock is behind the last answer taken.
const CLOCK_BEHIND = 'No reply taken: one came, but its clock is behind the clock of the last answer this browser took from this ' +
  'node. A node without a battery-backed clock that restarted does this. Set the node\'s clock (Sync clock here, time <epoch> over ' +
  'USB, or a clock sync from your own client), then send the command again if it is still needed: it may have run. The next ' +
  'command sends a PATH first.';

test('resultFor: a reply refused for a clock behind the last one goes in the history as not taken, with how to set the clock; a PATH first next', () => {
  for (const status of ['sent', 'published', 'unknown', 'timeout', 'network', undefined]) {
    assert.deepStrictEqual(CLI.resultFor({ outcome: 'no_reply', text: 'No answer within 20 s.', status, clockBehind: true }), {
      to: 'history', kind: 'no_reply', meta: 'reply not taken', pathFirst: true, text: CLOCK_BEHIND,
    }, String(status));
  }
  assert.ok(!/admin/i.test(CLOCK_BEHIND), 'nothing may say the key is admin');
  assert.ok(CLI.PRESETS.some((p) => p.label === 'Sync clock' && p.command === 'clock sync'), 'the button the text names');
  // What never went out stays not sent; only a clock seen behind changes the words.
  for (const status of ['http_403', 'http_429', 'busy', 'refused', 'dropped', 'failed', 'publish_failed']) {
    assert.deepStrictEqual(CLI.resultFor({ outcome: 'no_reply', text: 'Why.', status, clockBehind: true }), { to: 'error', text: 'Not sent: Why.' }, status);
  }
  assert.deepStrictEqual(CLI.resultFor({ outcome: 'no_reply', text: 'Signed out.', status: 'http_401', clockBehind: true }), { to: 'signed_out' });
  for (const clockBehind of [false, undefined, 'yes', 1]) {
    assert.strictEqual(CLI.resultFor({ outcome: 'no_reply', text: 'x', status: 'sent', clockBehind }).meta, 'no reply', String(clockBehind));
  }
});

test('a reply refused for a clock behind: in the history as text, the command kept, a PATH first next, and no reply for the tools', async () => {
  const t = shown({ outs: [Object.assign({ clockBehind: true }, NO_REPLY), reply('OK - clock set: 09:30 - 10/12/2026 UTC')] });
  const replies = [];
  t.box.onReply((command, text) => replies.push([command, text]));
  await send(t, 'get name');
  assert.deepStrictEqual(history(t), [['no_reply', 'get name · reply not taken', CLOCK_BEHIND]]);
  assert.strictEqual(t.el('console-cli-text').value, 'get name', 'kept to send again');
  assert.strictEqual(t.el('console-cli-error').hidden, true);
  await send(t, 'clock sync');
  assert.strictEqual(t.commands[1].pathFirst, true);
  assert.deepStrictEqual(replies, [['clock sync', 'OK - clock set: 09:30 - 10/12/2026 UTC']], 'only the reply taken');
});

test('resultFor: what never went out is said on the error line, and the PATH choice stays; 401 signs out', () => {
  for (const status of ['http_403', 'http_409', 'http_429', 'busy', 'refused', 'dropped', 'failed', 'publish_failed']) {
    assert.deepStrictEqual(CLI.resultFor({ outcome: 'no_reply', text: 'Why.', status }), { to: 'error', text: 'Not sent: Why.' }, status);
  }
  // No PUBACK in time (MeshSession status 'unconfirmed'): it may have run,
  // so as no reply, never 'Not sent'.
  const unconfirmed = CLI.resultFor({ outcome: 'no_reply', text: 'Why.', status: 'unconfirmed' });
  assert.deepStrictEqual([unconfirmed.to, unconfirmed.kind, unconfirmed.pathFirst], ['history', 'no_reply', true]);
  assert.ok(/It may have run anyway/.test(unconfirmed.text), unconfirmed.text);
  assert.deepStrictEqual(CLI.resultFor({ outcome: 'no_reply', text: 'Signed out.', status: 'http_401' }), { to: 'signed_out' });
  assert.deepStrictEqual(CLI.resultFor({ outcome: 'error', step: 'path', text: 'x', status: 'http_401' }), { to: 'signed_out' });
  assert.deepStrictEqual(CLI.resultFor({ outcome: 'refused', text: 'Type a command.' }), { to: 'error', text: 'Type a command.' });
  assert.deepStrictEqual(CLI.resultFor({ outcome: 'busy' }), { to: 'error',
    text: 'Another tab of this browser is talking to this node with this key. Try again when it is done.' });
  assert.deepStrictEqual(CLI.resultFor({ outcome: 'locked' }), { to: 'locked' });
  assert.deepStrictEqual(CLI.resultFor({ outcome: 'error', step: 'path', text: 'The observer dropped it.', status: 'dropped' }),
    { to: 'error', text: 'Not sent: the PATH before it failed. The observer dropped it.', pathFirst: true });
  assert.deepStrictEqual(CLI.resultFor({ outcome: 'error', step: 'start', text: 'A repeater cannot be its own observer.' }),
    { to: 'error', text: 'The command stopped: A repeater cannot be its own observer.' });
  assert.deepStrictEqual(CLI.resultFor({ outcome: 'error' }), { to: 'error', text: 'The command stopped: something went wrong.' });
  assert.deepStrictEqual(CLI.resultFor({ outcome: 'what' }), { to: 'error', text: 'The command stopped: something went wrong.' });
});

test('pushHistory: newest first, at most max', () => {
  assert.deepStrictEqual(CLI.pushHistory([2, 1], 3, 3), [3, 2, 1]);
  assert.deepStrictEqual(CLI.pushHistory([3, 2, 1], 4, 3), [4, 3, 2]);
  assert.strictEqual(CLI.HISTORY_MAX, 50);
});

// --- the box ---

test('show: only the CLI observers, the check\'s observer chosen; the hint follows the choice; none: said so, no form', () => {
  const t = mountCli();
  assert.strictEqual(t.el('console-cli').hidden, true, 'hidden until shown');
  t.box.show(HANDLE, NODE, CANDS, 3000, HOME);
  assert.strictEqual(t.el('console-cli').hidden, false);
  assert.deepStrictEqual(t.el('console-cli-observer').children.map((o) => [o.value, o.textContent]),
    [[BENCH, MS.observerLabel(CANDS[1])], [HOME, MS.observerLabel(CANDS[2])]]);
  assert.strictEqual(t.el('console-cli-observer').value, HOME, 'the check\'s observer');
  assert.strictEqual(t.el('console-cli-hint').hidden, false, 'Home has spent its airtime');
  assert.strictEqual(t.el('console-cli-hint').textContent, MS.airtimeHint(CANDS[2]));
  t.el('console-cli-observer').value = BENCH;
  t.el('console-cli-observer').fire('change');
  assert.strictEqual(t.el('console-cli-hint').hidden, true);
  assert.strictEqual(t.el('console-cli-form').hidden, false);
  assert.strictEqual(t.el('console-cli-none').hidden, true);
  assert.strictEqual(t.el('console-cli-go').disabled, false);

  const u = mountCli();
  u.box.show(HANDLE, NODE, CANDS, 3000, PLAIN);
  assert.strictEqual(u.el('console-cli-observer').value, BENCH, 'a check observer without CLI: the first that has it');
  const n = mountCli();
  n.box.show(HANDLE, NODE, [CANDS[0]], 3000, PLAIN);
  assert.strictEqual(n.el('console-cli-none').hidden, false);
  assert.strictEqual(n.el('console-cli-none').textContent,
    'None of the observers that heard this repeater passes CLI replies on, so the console cannot send it commands.');
  assert.strictEqual(n.el('console-cli-form').hidden, true);
  assert.strictEqual(n.el('console-cli-go').disabled, true);
  assert.strictEqual(n.el('console-cli-observer').value, '');
});

// Bench through a repeater in between, as MeshSession.candidates gives it.
const BENCH_VIA = { id: BENCH, name: 'Bench', iata: 'CPH', snr: 3.25, leftMs: 36000, cli: true,
  route: { hashSize: 2, hops: ['5a17'] }, hop: { prefix: '5a17', name: 'Middle' } };

test('a route through a repeater in between: its own choice next to the same observer direct, the check\'s choice kept, and the engine gets its route', async () => {
  const t = mountCli({ outs: [reply('v1', 900), reply('v1', 900)] });
  t.box.show(HANDLE, NODE, CANDS.concat([BENCH_VIA]), 3000, BENCH + '~5a17', false);
  const sel = t.el('console-cli-observer');
  assert.deepStrictEqual(sel.children.map((o) => [o.value, o.textContent]), [
    [BENCH, 'Bench (CPH) · SNR 7.5 dB · 36.0 s airtime left'],
    [HOME, 'Home · SNR 3.0 dB · 0.4 s airtime left'],
    [BENCH + '~5a17', 'Bench (CPH) · via Middle (5a17) · SNR 3.3 dB · 36.0 s airtime left'],
  ]);
  assert.strictEqual(sel.value, BENCH + '~5a17', 'the check\'s choice');
  assert.strictEqual(t.box.observer(), BENCH_VIA, 'the removal and the move go the same way');
  await send(t, 'ver');
  assert.strictEqual(t.got[0], BENCH_VIA, 'the candidate itself, with its route');
  sel.value = BENCH;
  sel.fire('change');
  await send(t, 'ver');
  assert.deepStrictEqual(t.commands.map((c) => c.observer), [BENCH + '~5a17', BENCH]);
  assert.strictEqual(t.got[1].route, undefined, 'the same observer direct has no route');
});

test('a command: refused ones never open the feed; a sent one gets the key, the node, the observer, the text and the spacing', async () => {
  const t = shown({ outs: [reply('v1.19.0-fake (Build: 08-Dec-2026)', 2500)] });
  await send(t, '   ');
  assert.strictEqual(t.el('console-cli-error').textContent, 'Type a command.');
  assert.strictEqual(t.el('console-cli-error').hidden, false);
  await send(t, 'get prv.key');
  assert.strictEqual(t.el('console-cli-error').textContent, SES.commandProblem('get prv.key'));
  assert.deepStrictEqual([t.feed.log, t.commands, t.running], [[], [], []], 'nothing opened');
  assert.strictEqual(t.el('console-cli-form').prevented, true, 'the form never navigates');

  await send(t, '  ver ');
  assert.deepStrictEqual(t.feed.log, ['acquire', 'create', 'release']);
  assert.deepStrictEqual(t.commands, [{ observer: BENCH, text: '  ver ', spacingMs: 3000, pathFirst: false }]);
  const d = t.sessions[0];
  assert.strictEqual(d.handle, HANDLE);
  assert.strictEqual(d.node, NODE);
  assert.strictEqual(d.api, API);
  assert.strictEqual(d.listen, t.feed.listen);
  assert.strictEqual(d.tryLock, SESSION.tryLock);
  assert.strictEqual(d.random, SESSION.random);
  assert.deepStrictEqual(t.running, [true, false]);
  assert.strictEqual(t.el('console-cli-error').hidden, true, 'the last refusal cleared');
  assert.deepStrictEqual(history(t), [['reply', 'ver · reply in 2.5 s', 'v1.19.0-fake (Build: 08-Dec-2026)']]);
  assert.strictEqual(t.el('console-cli-history').hidden, false);
  assert.strictEqual(t.el('console-cli-text').value, '', 'a reply clears the box');
  assert.strictEqual(t.el('console-cli-progress').textContent, '');
});

test('progress while it runs; the button and the picker wait; a second command meanwhile is ignored', async () => {
  const d = deferred();
  const t = shown({ outs: [d, reply('OK')] });
  await send(t, 'clock');
  assert.strictEqual(t.el('console-cli-progress').textContent, 'Sending the command…');
  assert.strictEqual(t.el('console-cli-go').disabled, true);
  assert.strictEqual(t.el('console-cli-observer').disabled, true);
  assert.deepStrictEqual(t.running, [true]);
  await send(t, 'ver');
  assert.strictEqual(t.commands.length, 1, 'one command at a time');
  d.resolve(reply('12:00 - 8/12/2026 UTC'));
  await settle();
  assert.strictEqual(t.el('console-cli-go').disabled, false);
  assert.strictEqual(t.el('console-cli-observer').disabled, false);
  assert.deepStrictEqual(t.running, [true, false]);
  assert.deepStrictEqual(history(t).map((h) => h[2]), ['12:00 - 8/12/2026 UTC']);
});

test('no reply: in the history, the text kept to send again, and the next command sends a PATH first; after a reply, no PATH', async () => {
  const t = shown({ outs: [NO_REPLY, reply('Fake Hill'), reply('OK')] });
  await send(t, 'get name');
  assert.deepStrictEqual(history(t), [['no_reply', 'get name · no reply',
    'No reply. Sent on air, but no answer was heard within 20 s. It may have run anyway: send it again to retry. The next command sends a PATH first.' +
    ' If no command gets a reply, Check access shows whether this key is still admin.']]);
  assert.strictEqual(t.el('console-cli-text').value, 'get name', 'kept to send again by hand');
  assert.strictEqual(t.el('console-cli-error').hidden, true);
  await send(t, 'get name');
  assert.strictEqual(t.commands[1].pathFirst, true);
  await send(t, 'ver');
  assert.strictEqual(t.commands[2].pathFirst, false);
  assert.deepStrictEqual(history(t).map((h) => h[1]), ['ver · reply in 1.2 s', 'get name · reply in 1.2 s', 'get name · no reply']);
});

test('show with pathFirst: true with no check, false after a check whose PATH went out; without it the choice stays', async () => {
  const t = mountCli({ outs: [reply('OK'), NO_REPLY, reply('OK'), reply('OK'), reply('OK')] });
  t.box.show(HANDLE, NODE, CANDS, 3000, BENCH, true); // an enrolled key, no check
  await send(t, 'ver');
  assert.strictEqual(t.commands[0].pathFirst, true, 'the first command sends a PATH');
  await send(t, 'ver');
  assert.strictEqual(t.commands[1].pathFirst, false, 'after a reply, none');
  t.box.show(HANDLE, NODE, CANDS, 3000, BENCH); // no choice given: kept (owed a PATH after the no reply)
  await send(t, 'ver');
  assert.strictEqual(t.commands[2].pathFirst, true);
  t.box.show(HANDLE, NODE, CANDS, 3000, BENCH, true);
  t.box.show(HANDLE, NODE, CANDS, 3000, BENCH, false); // a check's PATH just went out
  await send(t, 'ver');
  assert.strictEqual(t.commands[3].pathFirst, false);
  assert.strictEqual(history(t).length, 4, 'the same node: the history stays');
  t.box.show(HANDLE, OTHER_NODE, CANDS, 3000, BENCH); // another node, no choice: none owed
  await send(t, 'ver');
  assert.strictEqual(t.commands[4].pathFirst, false);
});

test('not sent: the error line, nothing in the history, the PATH choice kept; a failed PATH: PATH again next time', async () => {
  const t = shown({ outs: [
    NO_REPLY,
    { outcome: 'no_reply', text: 'Your account has sent as many CLI commands as it may this hour. Try again later.', status: 'http_429' },
    reply('OK'),
    { outcome: 'error', step: 'path', text: 'The observer dropped it.', status: 'dropped' },
    reply('OK'),
  ] });
  await send(t, 'ver');
  await send(t, 'ver');
  assert.strictEqual(t.el('console-cli-error').textContent, 'Not sent: Your account has sent as many CLI commands as it may this hour. Try again later.');
  assert.strictEqual(history(t).length, 1);
  assert.strictEqual(t.el('console-cli-text').value, 'ver');
  await send(t, 'ver');
  assert.strictEqual(t.commands[2].pathFirst, true, 'still owed a PATH');
  assert.strictEqual(t.el('console-cli-error').hidden, true);
  await send(t, 'ver');
  assert.strictEqual(t.commands[3].pathFirst, false);
  assert.strictEqual(t.el('console-cli-error').textContent, 'Not sent: the PATH before it failed. The observer dropped it.');
  await send(t, 'ver');
  assert.strictEqual(t.commands[4].pathFirst, true);
});

test('busy, a lost session, locked keys', async () => {
  const t = shown({ outs: [{ outcome: 'busy' }, { outcome: 'no_reply', text: 'Sign in again.', status: 'http_401' }, { outcome: 'locked' }] });
  await send(t, 'ver');
  assert.strictEqual(t.el('console-cli-error').textContent,
    'Another tab of this browser is talking to this node with this key. Try again when it is done.');
  await send(t, 'ver');
  assert.deepStrictEqual([t.signedOut, t.locked], [1, 0]);
  await send(t, 'ver');
  assert.deepStrictEqual([t.signedOut, t.locked], [1, 1]);
  assert.strictEqual(history(t).length, 0);
});

test('no live feed: said so, no engine, nothing to release; an engine that throws: said so, the feed released', async () => {
  const t = shown({ outs: [new Error('boom')] });
  t.feed.fail = true;
  await send(t, 'ver');
  assert.deepStrictEqual(t.feed.log, ['acquire']);
  assert.strictEqual(t.el('console-cli-error').textContent,
    'The command stopped: Could not open CoreScope\'s live feed, which brings the reply. Try again.');
  t.feed.fail = false;
  await send(t, 'ver');
  assert.deepStrictEqual(t.feed.log, ['acquire', 'acquire', 'create', 'release']);
  assert.strictEqual(t.el('console-cli-error').textContent, 'The command stopped: something went wrong.');
  assert.deepStrictEqual(t.running, [true, false, true, false]);
  assert.strictEqual(t.el('console-cli-go').disabled, false);
});

test('a command that fails past its own catch (the feed throws on release): said so, and the box comes back', async () => {
  const t = shown({ outs: [reply('OK')] });
  t.feed.release = () => { throw new Error('release'); };
  await send(t, 'ver');
  assert.strictEqual(t.el('console-cli-error').textContent, 'The command stopped: something went wrong.');
  assert.strictEqual(t.el('console-cli-error').hidden, false);
  assert.strictEqual(t.el('console-cli-progress').textContent, '');
  assert.strictEqual(t.el('console-cli-go').disabled, false);
  assert.deepStrictEqual(t.running, [true, false]);
});

test('the history: capped at HISTORY_MAX, newest first', async () => {
  const outs = [];
  for (let i = 0; i < CLI.HISTORY_MAX + 2; i++) outs.push(reply('r' + i));
  const t = shown({ outs });
  for (let i = 0; i < CLI.HISTORY_MAX + 2; i++) await send(t, 'ver');
  const h = history(t);
  assert.strictEqual(h.length, CLI.HISTORY_MAX);
  assert.strictEqual(h[0][2], 'r' + (CLI.HISTORY_MAX + 1));
  assert.strictEqual(h[h.length - 1][2], 'r2');
});

test('show again for the same node and key keeps the history, the choice and the PATH owed; suspend only hides', async () => {
  const t = shown({ outs: [NO_REPLY, reply('OK')] });
  await send(t, 'ver');
  t.el('console-cli-observer').value = HOME;
  t.box.suspend();
  assert.strictEqual(t.el('console-cli').hidden, true);
  t.box.show(HANDLE, NODE, CANDS.slice().reverse(), 0, BENCH);
  assert.strictEqual(t.el('console-cli').hidden, false);
  assert.strictEqual(t.el('console-cli-observer').value, HOME, 'the choice kept');
  assert.strictEqual(history(t).length, 1);
  await send(t, 'ver');
  assert.deepStrictEqual([t.commands[1].observer, t.commands[1].spacingMs, t.commands[1].pathFirst], [HOME, 0, true]);
});

test('another node or key, or hide: the history, the text, the PATH owed and the error go', async () => {
  for (const next of [[HANDLE, OTHER_NODE], [HANDLE2, NODE], null]) {
    const t = shown({ outs: [NO_REPLY, { outcome: 'refused', text: 'Type a command.' }, reply('OK')] });
    await send(t, 'ver');
    await send(t, 'ver');
    t.el('console-cli-text').value = 'half typed';
    t.el('console-cli-progress').textContent = 'stale';
    t.el('console-cli-observer').value = HOME;
    if (next) t.box.show(next[0], next[1], CANDS, 3000, BENCH);
    else t.box.hide();
    assert.strictEqual(t.el('console-cli').hidden, !!next === false, 'shown for the next pair, hidden after hide');
    assert.strictEqual(history(t).length, 0);
    assert.strictEqual(t.el('console-cli-history').hidden, true);
    assert.strictEqual(t.el('console-cli-text').value, '');
    assert.strictEqual(t.el('console-cli-error').hidden, true);
    assert.strictEqual(t.el('console-cli-progress').textContent, '');
    if (next) {
      assert.strictEqual(t.el('console-cli-observer').value, BENCH, 'the preferred observer, not the last choice');
      await send(t, 'ver');
      assert.deepStrictEqual([t.sessions[2].handle, t.sessions[2].node, t.commands[2].pathFirst], [next[0], next[1], false]);
    }
  }
});

test('a command whose box moved on: its outcome and progress are not shown, and the box and the check come back', async () => {
  const d = deferred();
  const t = shown({ outs: [d] });
  await send(t, 'ver');
  t.box.show(HANDLE, OTHER_NODE, CANDS, 3000, BENCH);
  t.lastProgress('late progress', 'pending');
  assert.strictEqual(t.el('console-cli-progress').textContent, '');
  d.resolve({ outcome: 'locked' });
  await settle();
  assert.strictEqual(t.locked, 0, 'a moved-on lock is not reported');
  assert.strictEqual(history(t).length, 0);
  assert.deepStrictEqual(t.running, [true, false]);
  assert.strictEqual(t.el('console-cli-go').disabled, false);

  const e = deferred();
  const h = shown({ outs: [e] });
  await send(h, 'ver');
  h.box.hide();
  e.resolve(reply('late'));
  await settle();
  assert.strictEqual(history(h).length, 0);
  assert.strictEqual(h.el('console-cli').hidden, true);
  await send(h, 'ver');
  assert.strictEqual(h.commands.length, 1, 'a hidden box sends nothing');

  // An engine that throws for a box that moved on: not said on the new one.
  const f = deferred();
  const m = shown({ outs: [f] });
  await send(m, 'ver');
  m.box.show(HANDLE, OTHER_NODE, CANDS, 3000, BENCH);
  f.reject(new Error('late'));
  await settle();
  assert.strictEqual(m.el('console-cli-error').hidden, true);
  assert.deepStrictEqual(m.running, [true, false]);
});

test('observer(): the chosen CLI observer while shown, none when hidden or none passes CLI on', () => {
  const t = mountCli();
  assert.strictEqual(t.box.observer(), null, 'never shown');
  t.box.show(HANDLE, NODE, CANDS, 3000, HOME);
  assert.strictEqual(t.box.observer(), CANDS[2], 'the check\'s observer');
  t.el('console-cli-observer').value = BENCH;
  t.el('console-cli-observer').fire('change');
  assert.strictEqual(t.box.observer(), CANDS[1], 'the one chosen in the picker');
  t.box.suspend();
  assert.strictEqual(t.box.observer(), CANDS[1], 'suspended for a check: the choice stays');
  t.box.hide();
  assert.strictEqual(t.box.observer(), null, 'hidden');
  t.box.show(HANDLE, NODE, [CANDS[0]], 3000, PLAIN);
  assert.strictEqual(t.box.observer(), null, 'no observer passes CLI on');
});

test('hold(): a removal holds the button and the picker, and a command meanwhile is ignored', async () => {
  const t = shown({ outs: [reply('OK')] });
  t.box.hold(true);
  assert.strictEqual(t.el('console-cli-go').disabled, true);
  assert.strictEqual(t.el('console-cli-observer').disabled, true);
  await send(t, 'ver');
  assert.deepStrictEqual([t.feed.log, t.commands, t.running], [[], [], []], 'nothing sent while held');
  t.box.hold(false);
  assert.strictEqual(t.el('console-cli-go').disabled, false);
  assert.strictEqual(t.el('console-cli-observer').disabled, false);
  await send(t, 'ver');
  assert.strictEqual(t.commands.length, 1, 'sent once released');
  const n = mountCli();
  n.box.show(HANDLE, NODE, [CANDS[0]], 3000, PLAIN);
  n.box.hold(false);
  assert.strictEqual(n.el('console-cli-go').disabled, true, 'released, but still no observer');
});

// --- the quick buttons ---

const presetButtons = (t) => t.el('console-cli-reads').children.concat(t.el('console-cli-actions').children);
const presetFor = (t, command) => presetButtons(t).filter((b) => b.getAttribute('data-command') === command)[0];

test('PRESETS: the reads and the actions, in order, each one a command the console sends; none is serial-only in the firmware', () => {
  assert.deepStrictEqual(CLI.PRESETS.map((p) => [p.kind, p.label, p.command]), [
    ['read', 'Version', 'ver'],
    ['read', 'Board', 'board'],
    ['read', 'Clock', 'clock'],
    ['read', 'Neighbours', 'neighbors'],
    ['read', 'Radio', 'get radio'],
    ['read', 'TX power', 'get tx'],
    ['read', 'Airtime factor', 'get af'],
    ['action', 'Sync clock', 'clock sync'],
    ['action', 'Flood advert', 'advert'],
    ['action', 'Zero-hop advert', 'advert.zerohop'],
    ['action', 'Discover neighbours', 'discover.neighbors'],
    ['action', 'Reboot', 'reboot'],
  ]);
  for (const p of CLI.PRESETS) assert.strictEqual(SES.commandProblem(p.command), '', p.command);
  // CommonCLI.cpp / simple_repeater MyMesh.cpp (v1.19.0) answer these only
  // with sender_timestamp == 0, i.e. over serial.
  for (const serial of ['stats-core', 'stats-radio', 'stats-packets', 'log', 'erase', 'get acl', 'get prv.key', 'set freq']) {
    assert.ok(!CLI.PRESETS.some((p) => p.command.indexOf(serial) === 0), serial);
  }
  assert.ok(Object.isFrozen(CLI.PRESETS) && CLI.PRESETS.every(Object.isFrozen), 'nobody changes them at run time');
});

test('the buttons: one per preset in its row, made once, plain buttons with the label as text and the command as title', () => {
  const t = mountCli();
  const reads = t.el('console-cli-reads').children, actions = t.el('console-cli-actions').children;
  assert.deepStrictEqual(reads.map((b) => b.textContent), ['Version', 'Board', 'Clock', 'Neighbours', 'Radio', 'TX power', 'Airtime factor']);
  assert.deepStrictEqual(actions.map((b) => b.textContent), ['Sync clock', 'Flood advert', 'Zero-hop advert', 'Discover neighbours', 'Reboot']);
  for (const b of presetButtons(t)) {
    assert.strictEqual(b.tag, 'button');
    assert.strictEqual(b.getAttribute('type'), 'button', 'never submits the form');
    assert.strictEqual(b.getAttribute('title'), b.getAttribute('data-command'));
    assert.strictEqual(b.getAttribute('data-testid'), 'console-cli-preset');
  }
  assert.deepStrictEqual(presetButtons(t).map((b) => b.getAttribute('data-kind')), CLI.PRESETS.map((p) => p.kind));
  t.box.show(HANDLE, NODE, CANDS, 3000, BENCH);
  t.box.show(HANDLE2, OTHER_NODE, CANDS, 3000, BENCH);
  assert.strictEqual(presetButtons(t).length, CLI.PRESETS.length, 'not made again');
  assert.deepStrictEqual([t.commands, t.feed.log], [[], []], 'nothing sent');
});

test('a read button sends exactly its command through the chosen observer; its reply in the history; the text typed stays', async () => {
  const t = shown({ outs: [reply('v1.19.0 (Build: 1-Dec-2026)')] });
  t.el('console-cli-text').value = 'get lat';
  t.el('console-cli-observer').value = HOME;
  presetFor(t, 'ver').fire('click');
  await settle();
  assert.deepStrictEqual(t.commands, [{ observer: HOME, text: 'ver', spacingMs: 3000, pathFirst: false }]);
  assert.deepStrictEqual(history(t), [['reply', 'ver · reply in 1.2 s', 'v1.19.0 (Build: 1-Dec-2026)']]);
  assert.strictEqual(t.el('console-cli-text').value, 'get lat', 'what was typed is not the reply\'s');
  assert.deepStrictEqual(t.feed.log, ['acquire', 'create', 'release']);
});

test('a read button goes the typed command\'s way: a PATH first after no reply, an error on the error line', async () => {
  const t = shown({ outs: [NO_REPLY, reply('12:00 - 9/12/2026 UTC'), { outcome: 'busy' }] });
  presetFor(t, 'clock').fire('click');
  await settle();
  presetFor(t, 'clock').fire('click');
  await settle();
  assert.deepStrictEqual(t.commands.map((c) => [c.text, c.pathFirst]), [['clock', false], ['clock', true]]);
  assert.deepStrictEqual(history(t).map((h) => h[1]), ['clock · reply in 1.2 s', 'clock · no reply']);
  presetFor(t, 'neighbors').fire('click');
  await settle();
  assert.strictEqual(t.el('console-cli-error').hidden, false);
  assert.strictEqual(t.el('console-cli-error').textContent, 'Another tab of this browser is talking to this node with this key. Try again when it is done.');
});

test('an action button only fills in its command, over what was typed, and clears the error line; Send runs it', async () => {
  const t = shown({ outs: [reply('OK - clock set: 08:01 - 9/12/2026 UTC')] });
  await send(t, '');
  assert.strictEqual(t.el('console-cli-error').hidden, false, 'an error first');
  t.el('console-cli-text').value = 'get lat';
  for (const p of CLI.PRESETS.filter((x) => x.kind === 'action')) {
    presetFor(t, p.command).fire('click');
    await settle();
    assert.strictEqual(t.el('console-cli-text').value, p.command);
  }
  assert.strictEqual(t.el('console-cli-error').hidden, true);
  assert.deepStrictEqual([t.commands, t.feed.log, t.running], [[], [], []], 'nothing sent by a click');
  presetFor(t, 'clock sync').fire('click');
  t.el('console-cli-form').fire('submit');
  await settle();
  assert.deepStrictEqual(t.commands.map((c) => c.text), ['clock sync']);
  assert.strictEqual(t.el('console-cli-text').value, '', 'a reply clears the box, as for a typed command');
});

test('the buttons wait while a command runs, while a removal holds the box and when no observer passes CLI on', async () => {
  const d = deferred();
  const t = shown({ outs: [d, reply('OK')] });
  const allOff = (on) => presetButtons(t).every((b) => b.disabled === on);
  assert.ok(allOff(false), 'ready');
  presetFor(t, 'ver').fire('click');
  await settle();
  assert.ok(allOff(true), 'while it runs');
  presetFor(t, 'board').fire('click');
  presetFor(t, 'reboot').fire('click');
  await settle();
  assert.strictEqual(t.commands.length, 1, 'one command at a time');
  assert.strictEqual(t.el('console-cli-text').value, '', 'an action waits too');
  d.resolve(reply('v1.19.0'));
  await settle();
  assert.ok(allOff(false), 'back');
  t.box.hold(true);
  assert.ok(allOff(true), 'held');
  presetFor(t, 'board').fire('click');
  await settle();
  assert.strictEqual(t.commands.length, 1, 'nothing while held');
  t.box.hold(false);
  assert.ok(allOff(false));
  const n = mountCli();
  n.box.show(HANDLE, NODE, [CANDS[0]], 3000, PLAIN);
  assert.ok(presetButtons(n).every((b) => b.disabled === true), 'no CLI observer');
});

// --- the box's API for the settings and scope tools ---

test('onBox(fn): told at once, then each time the box shows or hides, and whether an observer passes CLI replies on', () => {
  const t = mountCli();
  const told = [];
  t.box.onBox((s) => told.push([s.shown, s.usable]));
  assert.deepStrictEqual(told, [[false, false]], 'at once: hidden');
  t.box.show(HANDLE, NODE, CANDS, 3000, BENCH);
  assert.deepStrictEqual(told.slice(-1), [[true, true]]);
  assert.strictEqual(t.el('console-cli').hidden, false);
  t.box.show(HANDLE2, OTHER_NODE, [CANDS[0]], 3000, PLAIN);
  assert.deepStrictEqual(told.slice(-1), [[true, false]], 'no CLI observer');
  assert.deepStrictEqual([t.el('console-cli-form').hidden, t.el('console-cli-none').hidden], [true, false]);
  t.box.suspend();
  assert.deepStrictEqual([told.slice(-1), t.el('console-cli').hidden], [[[false, false]], true], 'a check runs');
  t.box.show(HANDLE, NODE, CANDS, 3000, BENCH);
  t.box.hide();
  assert.deepStrictEqual([told.slice(-1), t.el('console-cli').hidden], [[[false, false]], true], 'hidden');
  // A second listener is told the state as it is now.
  const late = [];
  t.box.show(HANDLE, NODE, CANDS, 3000, BENCH);
  t.box.onBox((s) => late.push([s.shown, s.usable]));
  assert.deepStrictEqual(late, [[true, true]]);
});

test('refresh(cands, spacingMs): the observers read again after something sent: new labels and hint, the choice kept while offered, the history and the box as they are; nothing without a box', async () => {
  const t = shown({ outs: [reply('v1'), reply('v2')] });
  await send(t, 'ver');
  t.el('console-cli-observer').value = HOME;
  t.el('console-cli-observer').fire('change');
  assert.strictEqual(t.el('console-cli-hint').hidden, false, 'Home has spent its airtime');
  const box = [], seen = [];
  t.box.onBox((s) => box.push([s.shown, s.usable]));
  t.box.onObserver(() => seen.push((t.box.observer() || {}).leftMs));
  const fresh = [Object.assign({}, CANDS[0]), Object.assign({}, CANDS[1], { leftMs: 35696 }), Object.assign({}, CANDS[2], { leftMs: 1200 })];
  t.box.refresh(fresh, 2500);
  assert.deepStrictEqual(t.el('console-cli-observer').children.map((o) => [o.value, o.textContent]),
    [[BENCH, 'Bench (CPH) · SNR 7.5 dB · 35.6 s airtime left'], [HOME, 'Home · SNR 3.0 dB · 1.2 s airtime left']]);
  assert.strictEqual(t.el('console-cli-observer').value, HOME, 'the choice kept');
  assert.strictEqual(t.el('console-cli-hint').hidden, true, 'Home has airtime again');
  assert.deepStrictEqual(seen, [1200], 'who listens is told');
  assert.deepStrictEqual(box.slice(-1), [[true, true]]);
  assert.strictEqual(history(t).length, 1, 'the history stays');
  assert.strictEqual(t.el('console-cli').hidden, false);
  await send(t, 'ver');
  assert.deepStrictEqual([t.commands[1].observer, t.commands[1].spacingMs], [HOME, 2500], 'the next command: the choice and the new spacing');
  t.box.refresh([CANDS[0], CANDS[1]], 2500);
  assert.strictEqual(t.el('console-cli-observer').value, BENCH, 'the choice no longer offered: the first');
  t.box.refresh([CANDS[0]], 2500);
  assert.deepStrictEqual([t.el('console-cli-none').hidden, t.el('console-cli-form').hidden, t.el('console-cli-go').disabled], [false, true, true],
    'none passes CLI on now');
  assert.deepStrictEqual(box.slice(-1), [[true, false]]);
  // While a check runs the box stays hidden, with the new observers.
  t.box.show(HANDLE, NODE, CANDS, 3000, BENCH);
  t.box.suspend();
  t.box.refresh(fresh, 3000);
  assert.strictEqual(t.el('console-cli').hidden, true, 'suspended: still hidden');
  assert.strictEqual(t.el('console-cli-observer').children[0].textContent, 'Bench (CPH) · SNR 7.5 dB · 35.6 s airtime left');
  // No box: nothing.
  const h = mountCli();
  h.box.refresh(fresh, 3000);
  assert.deepStrictEqual([h.el('console-cli-observer').children.length, h.el('console-cli').hidden], [0, true]);
  t.box.hide();
  t.box.refresh(fresh, 3000);
  assert.strictEqual(t.el('console-cli').hidden, true, 'hidden: stays hidden');
});

test('onObserver(fn): told when the observers are drawn and when the user picks another, never with an argument', () => {
  const t = mountCli();
  let told = 0;
  const seen = [];
  t.box.onObserver((...a) => { told++; seen.push([a.length, t.box.observer() && t.box.observer().id]); });
  assert.strictEqual(told, 0, 'not at once');
  t.box.show(HANDLE, NODE, CANDS, 3000, BENCH);
  assert.deepStrictEqual(seen, [[0, BENCH]]);
  t.el('console-cli-observer').value = HOME;
  t.el('console-cli-observer').fire('change');
  assert.deepStrictEqual(seen.slice(-1), [[0, HOME]]);
  t.box.hide();
  assert.strictEqual(told, 2, 'hiding draws no observers');
});

test('the history on the page: oldest first, the newest last and scrolled to; the newest also in the command line\'s bar, whole when it has several lines', async () => {
  const t = shown({ outs: [reply('v1.19.0'), NO_REPLY, reply('line one\nline two')] });
  assert.deepStrictEqual([t.el('console-cli-last').hidden, t.el('console-cli-last').textContent], [true, '']);
  await send(t, 'ver');
  assert.deepStrictEqual([t.el('console-cli-last').hidden, t.el('console-cli-last').textContent], [false, 'ver · reply in 1.2 s: v1.19.0']);
  await send(t, 'clock');
  const scrolled = [];
  t.win.document.createElement = ((make) => (tag) => { const e = make(tag); e.scrollIntoView = (o) => scrolled.push([e.children[0].textContent, o]); return e; })(t.win.document.createElement);
  await send(t, 'get name');
  const kinds = t.el('console-cli-history').children.map((li) => li.children[0].textContent);
  assert.deepStrictEqual(kinds, ['ver · reply in 1.2 s', 'clock · no reply', 'get name · reply in 1.2 s'], 'oldest first');
  assert.deepStrictEqual(scrolled, [['get name · reply in 1.2 s', { block: 'nearest' }]], 'the newest, once');
  assert.strictEqual(t.el('console-cli-last').textContent, 'get name · reply in 1.2 s:\nline one\nline two', 'every line, under its command');
  t.box.hide();
  assert.deepStrictEqual([t.el('console-cli-last').hidden, t.el('console-cli-last').textContent], [true, '']);
});

test('revealNewest: the history\'s newest entry, the last on the page, scrolled into view; nothing with no history or no box (Terminal picked)', async () => {
  const t = shown({ outs: [reply('v1.19.0'), reply('12:00')] });
  const doc = t.win.document;
  CLI.revealNewest(doc);
  await send(t, 'ver');
  await send(t, 'clock');
  const scrolled = [];
  t.el('console-cli-history').children.forEach((li) => { li.scrollIntoView = (o) => scrolled.push([li.children[0].textContent, o]); });
  CLI.revealNewest(doc);
  assert.deepStrictEqual(scrolled, [['clock · reply in 1.2 s', { block: 'nearest' }]]);
  // An entry that cannot scroll, and a page without the box: nothing.
  t.el('console-cli-history').children.forEach((li) => { delete li.scrollIntoView; });
  CLI.revealNewest(doc);
  CLI.revealNewest({ getElementById: () => null });
  t.box.hide();
  CLI.revealNewest(doc);
  assert.strictEqual(scrolled.length, 1);
});

test('run(command): a tool\'s read goes the read buttons\' way, the typed text kept', async () => {
  const t = shown({ outs: [reply('> 120')] });
  t.el('console-cli-text').value = 'ver';
  t.box.run('get advert.interval');
  await settle();
  assert.deepStrictEqual(t.commands, [{ observer: BENCH, text: 'get advert.interval', spacingMs: 3000, pathFirst: false }]);
  assert.deepStrictEqual(history(t), [['reply', 'get advert.interval · reply in 1.2 s', '> 120']]);
  assert.strictEqual(t.el('console-cli-text').value, 'ver');
});

test('fill(command) and problem(text): a tool fills in the box or says why on the error line; nothing is sent', async () => {
  const t = shown();
  t.box.problem('Max flood hops: a whole number from 0 to 64.');
  assert.deepStrictEqual([t.el('console-cli-error').hidden, t.el('console-cli-error').textContent],
    [false, 'Max flood hops: a whole number from 0 to 64.']);
  t.box.fill('set flood.max 8');
  assert.strictEqual(t.el('console-cli-text').value, 'set flood.max 8');
  assert.strictEqual(t.el('console-cli-error').hidden, true, 'filling in clears the error');
  t.box.problem('');
  assert.strictEqual(t.el('console-cli-error').hidden, true);
  await settle();
  assert.deepStrictEqual([t.commands, t.feed.log], [[], []]);
});

test('track(buttons): a tool\'s buttons wait whenever Send waits', async () => {
  const d = deferred();
  const t = shown({ outs: [d] });
  const mine = [t.win.document.createElement('button'), t.win.document.createElement('button')];
  t.box.track(mine);
  assert.deepStrictEqual(mine.map((b) => b.disabled), [false, false], 'ready at once');
  t.box.run('get name');
  await settle();
  assert.deepStrictEqual(mine.map((b) => b.disabled), [true, true], 'while it runs');
  assert.ok(presetButtons(t).every((b) => b.disabled), 'the quick buttons still wait too');
  d.resolve(reply('> Hill'));
  await settle();
  t.box.hold(true);
  assert.deepStrictEqual(mine.map((b) => b.disabled), [true, true], 'held');
  t.box.hold(false);
  assert.deepStrictEqual(mine.map((b) => b.disabled), [false, false]);
  const n = mountCli();
  const theirs = [n.win.document.createElement('button')];
  n.box.track(theirs);
  assert.strictEqual(theirs[0].disabled, true, 'not shown yet: no observer');
});

test('onReply(fn): each reply, with its trimmed command and node; no reply and errors are not replies', async () => {
  const t = shown({ outs: [reply('OK - (flood allowed)'), NO_REPLY, { outcome: 'busy' }, reply('')] });
  const seen = [];
  t.box.onReply((command, text, node) => seen.push([command, text, node]));
  await send(t, '  region put dk  ');
  await send(t, 'region save');
  await send(t, 'region save');
  t.box.run('region');
  await settle();
  assert.deepStrictEqual(seen, [['region put dk', 'OK - (flood allowed)', NODE], ['region', '(an empty reply)', NODE]]);
});

test('viewReply(fn): a reply a view takes shows as that view, kept as it is when the history redraws; other replies, no reply and a view that throws stay text', async () => {
  const t = shown({ outs: [reply('F9F5D0E9:8:55'), reply('v1'), NO_REPLY, reply('boom'), reply('x')] });
  const seen = [];
  const view = t.win.document.createElement('div');
  t.box.viewReply((command, text, node) => {
    seen.push([command, text, node]);
    if (text === 'boom') throw new Error('a broken view');
    return null;
  });
  t.box.viewReply((command) => (command === 'neighbors' ? view : null));
  await send(t, '  neighbors  ');
  const first = entries(t)[0];
  assert.strictEqual(first.children[1].className, 'console-cli-reply console-cli-view');
  assert.deepStrictEqual(first.children[1].children, [view], 'the second view took it, as built');
  assert.strictEqual(first.children[0].textContent, 'neighbors · reply in 1.2 s');
  await send(t, 'ver');
  const kept = entries(t)[1];
  assert.deepStrictEqual(kept.children[1].children, [view], 'the same element after the redraw, not built again');
  await send(t, 'clock');
  await send(t, 'get name');
  await send(t, 'get x');
  assert.deepStrictEqual(seen, [['neighbors', 'F9F5D0E9:8:55', NODE], ['ver', 'v1', NODE], ['get name', 'boom', NODE], ['get x', 'x', NODE]],
    'each reply once, no reply never');
  assert.deepStrictEqual(history(t).slice(0, 4), [
    ['reply', 'get x · reply in 1.2 s', 'x'],
    ['reply', 'get name · reply in 1.2 s', 'boom'],
    ['no_reply', 'clock · no reply', history(t)[2][2]],
    ['reply', 'ver · reply in 1.2 s', 'v1'],
  ]);
  for (const li of entries(t).slice(0, 4)) {
    assert.strictEqual(li.children[1].className, 'console-cli-reply', 'text as before');
  }
});

test('onShow(fn): the node the box is shown for, again on each show, and \'\' when hidden', () => {
  const t = mountCli();
  const nodes = [];
  t.box.onShow((node) => nodes.push(node));
  t.box.show(HANDLE, NODE, CANDS, 3000, BENCH);
  t.box.show(HANDLE, NODE, CANDS, 3000, BENCH);
  t.box.show(HANDLE2, OTHER_NODE, CANDS, 3000, BENCH);
  t.box.hide();
  assert.deepStrictEqual(nodes, [NODE, NODE, OTHER_NODE, '']);
});

test('cli.js has no HTML sink and no storage of its own', () => {
  const src = require('fs').readFileSync(require('path').join(__dirname, 'admin-console/cli.js'), 'utf8');
  for (const re of [/innerHTML/, /outerHTML/, /insertAdjacentHTML/, /document\.write/, /\beval\s*\(/, /new\s+Function\b/,
    /localStorage|sessionStorage|indexedDB/]) {
    assert.ok(!re.test(src), String(re));
  }
});

// A test whose promise never settles would let Node exit 0 without a summary.
process.on('beforeExit', () => { console.error('\nThe tests did not finish: a promise never settled.'); process.exit(1); });

(async () => {
  for (const [name, fn] of tests) {
    try { await fn(); passed++; console.log('  ✓ ' + name); }
    catch (e) { failed++; console.log('  ✗ ' + name + '\n    ' + ((e && e.stack) || e)); }
  }
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})();
