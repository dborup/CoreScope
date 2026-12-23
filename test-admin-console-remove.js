#!/usr/bin/env node
/* Unit tests for the admin console's key removal (admin-console/remove.js;
 * contract docs/specs/gateway-downlink.md §11 step 4).
 *
 * The confirmation runs on a small fake document with a fake engine (the
 * real one is test-admin-console-session.js) and a fake feed: which entries
 * offer a removal, the confirmation's words and the companion warning, what
 * a removal sends to the engine, where each outcome goes (the result lines,
 * the error line, the check screen's list), the request for this browser's
 * own key, one run at a time, and a confirmation that moved on. How the
 * check screen and the console wire it is in test-admin-console-check.js;
 * the browser flow is test-admin-console-e2e.js.
 */
'use strict';

const assert = require('assert');
const RM = require('./admin-console/remove.js');
const SES = require('./admin-console/session.js');
const MSR = require('./public/mesh-session.js');
const { fakeWin, fakeFeed, deferred, settle } = require('./tests/admin-console-fakes.js');

let passed = 0, failed = 0;
const tests = [];
function test(name, fn) { tests.push([name, fn]); }

const NODE = 'a1'.repeat(32), OTHER_NODE = 'a2'.repeat(32);
const BENCH = { id: 'B0'.repeat(32), name: 'Bench', cli: true };
const HILL = { id: 'C0'.repeat(32), name: 'Hill', cli: true };
// The confirmation's observer line: MeshSession's own candidateKey, a short label.
const MS = { candidateKey: MSR.candidateKey, observerLabel: (c) => c.name + ' · SNR 7.5 dB' };
const HANDLE = { account: 'acc' };
const SESSION = { tryLock: () => 'tryLock', now: () => 1, sleep: () => 'sleep', setTimer: () => 't', clearTimer: () => 'c', random: () => 'r' };
const API = () => 'api';
const COMPANION = 'c1'.repeat(32), REPORTED = 'e2'.repeat(32);

const row = (prefix, who, key) => ({ prefix, perms: 3, admin: true, who, key: key || '', isNew: false, flag: false, blocks: false });
const ROWS = [row('111111111111', 'own'), row('222222222222', 'telemetry', '22'.repeat(32)), row(COMPANION.slice(0, 12), 'companion', COMPANION),
  row(REPORTED.slice(0, 12), 'reported', REPORTED), row('555555555555', 'unknown'), row('666666666666', 'unknown'), row('666666666666', 'unknown')];
const [OWN, TELE, COMP, REP, STRANGER, SHARED] = ROWS;

const listOut = (removal, over) => Object.assign({ outcome: 'list', login: null, rows: [OWN], blocked: false, enrolled: true, enrolledNow: false,
  reports: { status: 'none', list: 'queued' }, removal }, over || {});
const gone = (r, report) => ({ prefix: r.prefix, key: r.key, who: r.who, gone: true, report: report || 'none' });

// mountRemove mounts the confirmation; outs are the engine's answers in turn
// (a deferred's promise is awaited, an Error thrown).
function mountRemove(o) {
  o = o || {};
  const win = fakeWin();
  const feed = fakeFeed();
  const t = { win, feed, el: win.el, sessions: [], removes: [], requests: 0, running: [], lists: [], requested: [], signedOut: 0, locked: 0,
    observer: o.observer === undefined ? BENCH : o.observer, outs: (o.outs || []).slice(), pathDues: [], pathFirst: o.pathFirst || false };
  const next = () => { const n = t.outs.shift(); if (n instanceof Error) throw n; return n && n.p ? n.p : n; };
  t.ui = RM.mount(win, {
    api: API, feed, session: SESSION, removeTarget: SES.removeTarget, waitMs: SES.REMOVE_WAIT_MS, MS,
    observer: () => t.observer,
    // A session counts (sessions, the feed's log) once it acts; the
    // confirmation's pathDue only reads.
    createSession(deps) {
      const acts = () => { t.sessions.push(deps); feed.log.push('create'); };
      return {
        async remove(observer, rows, prefixes, spacingMs, progress, pathFirst) {
          acts();
          t.removes.push({ observer, rows, prefixes, spacingMs, pathFirst });
          progress('Removing ' + prefixes[0] + '…', 'pending');
          t.lastProgress = progress;
          return next();
        },
        async requestRemoval() { acts(); t.requests++; return next(); },
        async pathDue(observer) {
          t.pathDues.push({ handle: deps.handle, node: deps.node, observer });
          return t.pathFirst && t.pathFirst.p ? t.pathFirst.p : t.pathFirst;
        },
      };
    },
    onRunning(r) { t.running.push(r); },
    onList(out) { t.lists.push(out); },
    onRequested(node) { t.requested.push(node); },
    onSignedOut() { t.signedOut++; },
    onLocked() { t.locked++; },
  });
  return t;
}

async function asked(r, o) {
  const t = mountRemove(o);
  await t.ui.ask(HANDLE, NODE, r, ROWS, 3000);
  return t;
}

async function go(t) { t.el('console-remove-go').fire('click'); await settle(); }
const lines = (t) => t.el('console-remove-result').children.map((li) => [li.getAttribute('data-kind'), li.textContent]);
const visible = (t, ids) => ids.map((id) => !t.el(id).hidden);

// --- pure helpers ---

test('offerFor: this browser\'s key is requested; an entry removeTarget takes is offered; the telemetry key and a shared prefix are not', () => {
  assert.deepStrictEqual(ROWS.map((r) => RM.offerFor(r, ROWS, SES.removeTarget)), ['request', '', 'remove', 'remove', 'remove', '', '']);
});

test('askText: what goes on air and why; the full key when CoreScope knows it, else the prefix with its caveat; the companion warning', () => {
  const t = (r) => RM.askText(r, r.who === 'own' ? null : SES.removeTarget(ROWS, r.prefix), SES.REMOVE_WAIT_MS);
  const s = t(STRANGER);
  assert.strictEqual(s.text, 'Remove 555555555555 from the node? The console sends "setperm 555555555555 0" through the observer for commands, ' +
    'waits 6 s for the node to save its list, then reads the list again: two packets on air, four when no list comes the first time.');
  assert.strictEqual(s.note, 'CoreScope does not know this key, so the console sends its first 6 bytes. The node removes the first entry ' +
    'whose key starts with them.');
  assert.deepStrictEqual([s.warning, s.go], ['', 'Remove']);
  const c = t(COMP);
  assert.match(c.text, new RegExp('"setperm ' + COMPANION + ' 0"'));
  assert.deepStrictEqual([c.note, c.go], ['', 'Remove']);
  assert.strictEqual(c.warning, 'This is your companion. Removing it ends that client\'s admin on this node, and only another admin client can give it back.');
  const r = t(REP);
  assert.deepStrictEqual([r.note, r.warning], ['', '']);
  assert.match(r.text, new RegExp('"setperm ' + REPORTED + ' 0"'));
  const o = t(OWN);
  assert.match(o.text, /^Your admin key cannot remove itself: it would lose its admin before it could read the list back\./);
  assert.match(o.text, /Nothing is sent from here\.$/);
  assert.deepStrictEqual([o.note, o.warning, o.go], ['', '', 'Request removal']);
  assert.match(RM.askText(STRANGER, SES.removeTarget(ROWS, STRANGER.prefix), 2500).text, / waits 3 s /, 'the wait in whole seconds');
  assert.strictEqual(RM.askText(STRANGER, SES.removeTarget(ROWS, STRANGER.prefix), SES.REMOVE_WAIT_MS, true).text,
    'Remove 555555555555 from the node? The console sends "setperm 555555555555 0" through the observer for commands, ' +
    'waits 6 s for the node to save its list, then reads the list again. A PATH goes first, since this observer\'s way back is not ' +
    'the one this key last sent the node: three packets on air, five when no list comes the first time.', 'a PATH first counts');
  assert.strictEqual(RM.askText(OWN, null, SES.REMOVE_WAIT_MS, true).text, o.text, 'nothing is sent for your own key');
});

test('removalLines and requestedLine: removed, still listed, unknown, not sent; a report that failed', () => {
  assert.deepStrictEqual(RM.removalLines({ results: [gone(REP, 'queued'), gone(COMP, 'failed'),
    { prefix: '555555555555', gone: false }, { prefix: '777777777777', gone: null }], failed: { prefix: '888888888888', text: 'Refused.' } }), [
    { kind: 'gone', text: REP.prefix + ': removed. The node\'s access list no longer has it (seen in the node\'s memory).' },
    { kind: 'gone', text: COMP.prefix + ': removed. The node\'s access list no longer has it (seen in the node\'s memory). Could not record the removal on your account.' },
    { kind: 'kept', text: '555555555555: still in the node\'s access list, so the removal did not take. Check access, then try again.' },
    { kind: 'unknown', text: '777777777777: the command went out, but no list came back to say whether it took.' },
    { kind: 'failed', text: '888888888888: not sent. Refused.' },
  ]);
  assert.deepStrictEqual(RM.removalLines({ results: [], failed: { prefix: '888888888888' } }), [{ kind: 'failed', text: '888888888888: not sent. ' }]);
  assert.deepStrictEqual(RM.requestedLine('queued'), { kind: 'requested', text: 'Removal requested. Run the command shown under ' +
    '"Your admin key for the node" from your own admin client; that client\'s access list confirms it.' });
  assert.match(RM.requestedLine('failed').text, / Could not record the request on your account\. It is kept in this browser\.$/);
});

test('removalLines: a setperm the page could not confirm is never "not sent"; the list read afterwards says gone or kept, else it may have gone out', () => {
  const unsure = { text: 'The observer took it but did not report sending it within 20 s.', status: 'published' };
  const lines = RM.removalLines({ results: [Object.assign(gone(REP, 'queued'), { uncertain: unsure }),
    { prefix: '555555555555', gone: false, report: 'none', uncertain: unsure }, { prefix: '777777777777', gone: null, report: 'none', uncertain: unsure }],
  failed: null });
  assert.deepStrictEqual(lines, [
    { kind: 'gone', text: REP.prefix + ': removed. The node\'s access list no longer has it (seen in the node\'s memory).' },
    { kind: 'kept', text: '555555555555: still in the node\'s access list, so the removal did not take. ' + unsure.text + ' Check access, then try again.' },
    { kind: 'unknown', text: '777777777777: the command may have gone out, but no list came back to say whether it took. ' + unsure.text },
  ]);
  assert.ok(lines.every((l) => !/not sent/i.test(l.text)), JSON.stringify(lines));
  // Through resultFor: done, with the new list, never the error line.
  const out = { outcome: 'list', rows: [], removal: { results: [{ prefix: '555555555555', gone: false, report: 'none', uncertain: unsure }], failed: null } };
  assert.deepStrictEqual(RM.resultFor(out), { to: 'done', list: out, lines: [lines[1]] });
});

test('resultFor: nothing sent is an error; once a setperm went out, the lines and the new list or none', () => {
  const removal = { results: [gone(STRANGER)], failed: null };
  assert.deepStrictEqual(RM.resultFor({ outcome: 'signed_out' }), { to: 'signed_out' });
  assert.deepStrictEqual(RM.resultFor({ outcome: 'signed_out', removal }), { to: 'signed_out' });
  assert.deepStrictEqual(RM.resultFor({ outcome: 'error', step: 'remove', text: 'Sign in again.', status: 'http_401' }), { to: 'signed_out' });
  assert.deepStrictEqual(RM.resultFor({ outcome: 'locked' }), { to: 'locked' });
  assert.deepStrictEqual(RM.resultFor({ outcome: 'busy' }), { to: 'error', text: 'Another tab of this browser is talking to this node with this key. Try again when it is done.' });
  for (const [why, re] of [['own', /^Your admin key is not removed from here/], ['telemetry', /^MeshView's telemetry key is withdrawn on its own block/],
    ['shared_prefix', /^Two entries start with these 6 bytes/], ['not_listed', /^This entry is not in the list any more\. Check access again\.$/],
    ['toString', /^The console does not remove this entry\.$/]]) {
    const r = RM.resultFor({ outcome: 'refused', why, prefix: 'x' });
    assert.strictEqual(r.to, 'error', why);
    assert.match(r.text, re, why);
  }
  assert.deepStrictEqual(RM.resultFor({ outcome: 'error', step: 'remove', text: 'Refused.', status: 'http_403' }), { to: 'error', text: 'Not sent: Refused.' });
  assert.deepStrictEqual(RM.resultFor({ outcome: 'error', step: 'path', text: 'No CLI.', status: 'http_409' }), { to: 'error', text: 'Not sent: No CLI.' });
  assert.deepStrictEqual(RM.resultFor({ outcome: 'error', step: 'start', text: 'CoreScope could not read this node\'s keys (HTTP 500).' }),
    { to: 'error', text: 'The removal stopped: CoreScope could not read this node\'s keys (HTTP 500).' });
  assert.deepStrictEqual(RM.resultFor({ outcome: 'error' }), { to: 'error', text: 'The removal stopped: something went wrong.' });
  const out = listOut(removal);
  assert.deepStrictEqual(RM.resultFor(out), { to: 'done', lines: RM.removalLines(removal), list: out });
  assert.deepStrictEqual(RM.resultFor({ outcome: 'no_list', text: 'No answer.', status: 'sent', removal }), { to: 'done', list: null,
    lines: RM.removalLines(removal).concat([{ kind: 'note', text: 'No access list came after the removal: No answer. Check access to read it.' }]) });
  assert.deepStrictEqual(RM.resultFor({ outcome: 'error', step: 'explain', text: 'CoreScope could not match the list (HTTP 500).', removal }).lines.slice(-1),
    [{ kind: 'note', text: 'The list read after the removal could not be matched: CoreScope could not match the list (HTTP 500). Check access to read it again.' }]);
  assert.strictEqual(RM.resultFor({ outcome: 'error', removal }).lines.slice(-1)[0].text,
    'The list read after the removal could not be matched: something went wrong. Check access to read it again.');
});

test('resultFor: a list request CoreScope refused after a removal keeps the removal\'s lines and says it was not sent, with the wait', () => {
  const removal = { results: [gone(STRANGER)], failed: null };
  const cases = [
    [{ outcome: 'not_sent', step: 'list', status: 'http_429', retryAfter: 40, text: 'Too many commands. Try again in 40 s.', removal },
      'CoreScope did not send the access-list request after the removal: Too many commands. Try again in 40 s. Check access to read the list.'],
    [{ outcome: 'not_sent', step: 'list', status: 'http_503', retryAfter: null, text: 'The gateway queue is full. Try again shortly.', removal },
      'CoreScope did not send the access-list request after the removal: The gateway queue is full. Try again shortly. Check access to read the list.'],
    [{ outcome: 'not_sent', step: 'list', status: 'http_409', removal },
      'CoreScope did not send the access-list request after the removal: CoreScope refused it. Check access to read the list.'],
  ];
  for (const [out, note] of cases) {
    const r = RM.resultFor(out);
    assert.deepStrictEqual(r, { to: 'done', list: null, lines: RM.removalLines(removal).concat([{ kind: 'note', text: note }]) }, out.status);
    assert.ok(!/could not be matched|silent|No access list came/.test(r.lines.slice(-1)[0].text), out.status);
  }
});

// --- the confirmation ---

test('ask: the confirmation for an entry, the go button named for it; another entry replaces it; cancel closes it', async () => {
  const t = await asked(STRANGER);
  assert.strictEqual(t.el('console-remove').hidden, false);
  assert.strictEqual(t.el('console-remove').getAttribute('data-state'), 'ask');
  assert.deepStrictEqual(visible(t, ['console-remove-text', 'console-remove-note', 'console-remove-warning', 'console-remove-go',
    'console-remove-error', 'console-remove-result']), [true, true, false, true, false, false]);
  assert.strictEqual(t.el('console-remove-text').textContent, RM.askText(STRANGER, SES.removeTarget(ROWS, STRANGER.prefix), 6000).text);
  assert.deepStrictEqual([t.el('console-remove-go').textContent, t.el('console-remove-cancel').textContent, t.el('console-remove-go').disabled],
    ['Remove', 'Cancel', false]);
  await t.ui.ask(HANDLE, NODE, COMP, ROWS, 3000);
  assert.deepStrictEqual(visible(t, ['console-remove-note', 'console-remove-warning']), [false, true]);
  assert.match(t.el('console-remove-warning').textContent, /^This is your companion\./);
  await t.ui.ask(HANDLE, NODE, OWN, ROWS, 3000);
  assert.deepStrictEqual(visible(t, ['console-remove-note', 'console-remove-warning']), [false, false]);
  assert.strictEqual(t.el('console-remove-go').textContent, 'Request removal');
  t.el('console-remove-cancel').fire('click');
  assert.strictEqual(t.el('console-remove').hidden, true);
  assert.deepStrictEqual([t.sessions.length, t.running.length], [0, 0], 'nothing ran');
});

test('ask with no observer that passes CLI on: said so, and Remove waits; a removal request needs none', async () => {
  const t = await asked(STRANGER, { observer: null, outs: [{ outcome: 'removal_requested', command: 'x', report: 'queued' }] });
  assert.strictEqual(t.el('console-remove-error').textContent,
    'None of the observers that heard this repeater passes CLI on, so the console cannot remove keys from it.');
  assert.deepStrictEqual([t.el('console-remove-error').hidden, t.el('console-remove-go').disabled], [false, true]);
  t.el('console-remove-go').disabled = false; // even so, nothing is sent
  await go(t);
  assert.deepStrictEqual([t.removes.length, t.feed.log], [0, []]);
  await t.ui.ask(HANDLE, NODE, OWN, ROWS, 3000);
  assert.deepStrictEqual([t.el('console-remove-error').hidden, t.el('console-remove-go').disabled], [true, false]);
  await go(t);
  assert.strictEqual(t.requests, 1);
});

test('the confirmation names the command box\'s observer and counts a PATH that goes first; your own key names none', async () => {
  const t = await asked(STRANGER);
  assert.deepStrictEqual([t.el('console-remove-observer').textContent, t.el('console-remove-observer').hidden], ['Observer: Bench · SNR 7.5 dB', false]);
  assert.deepStrictEqual(t.pathDues, [{ handle: HANDLE, node: NODE, observer: BENCH }], 'asked of this key and node, for that observer');
  assert.match(t.el('console-remove-text').textContent, /: two packets on air, four when no list comes the first time\.$/);
  t.pathFirst = true;
  await t.ui.ask(HANDLE, NODE, STRANGER, ROWS, 3000);
  assert.match(t.el('console-remove-text').textContent, /\. A PATH goes first, .*: three packets on air, five when no list comes the first time\.$/);
  await t.ui.ask(HANDLE, NODE, OWN, ROWS, 3000);
  assert.deepStrictEqual([t.el('console-remove-observer').hidden, t.pathDues.length], [true, 2], 'your own key: no observer, nothing asked');
  assert.deepStrictEqual([t.sessions.length, t.feed.log], [0, []], 'asking sends nothing and holds no feed');
});

test('another observer chosen after the confirmation: it names that one first and sends nothing; the next press goes through it', async () => {
  const t = await asked(STRANGER, { outs: [listOut({ results: [gone(STRANGER)], failed: null })] });
  t.observer = HILL;
  await go(t);
  assert.deepStrictEqual([t.removes.length, t.feed.log], [0, []], 'nothing sent through an observer the confirmation did not name');
  assert.strictEqual(t.el('console-remove-observer').textContent, 'Observer: Hill · SNR 7.5 dB');
  assert.deepStrictEqual([t.el('console-remove-error').textContent, t.el('console-remove-error').hidden],
    ['The observer for commands changed. Check the one named here, then press Remove again.', false]);
  assert.deepStrictEqual(t.pathDues.map((d) => d.observer), [BENCH, HILL]);
  await go(t);
  assert.deepStrictEqual(t.removes.map((r) => r.observer), [HILL]);
  // The same observer by another route is another way: named again first.
  const u = await asked(STRANGER, { outs: [listOut({ results: [gone(STRANGER)], failed: null })] });
  u.observer = Object.assign({}, BENCH, { hop: { prefix: 'ab', name: 'Mid' }, route: ['ab'] });
  await go(u);
  assert.strictEqual(u.removes.length, 0, 'a route through a repeater is not the direct one the confirmation named');
});

test('a confirmation that moved on while its PATH was asked about is not drawn', async () => {
  const d = deferred();
  const t = mountRemove({ pathFirst: d });
  const first = t.ui.ask(HANDLE, NODE, STRANGER, ROWS, 3000);
  t.pathFirst = false;
  await t.ui.ask(HANDLE, NODE, COMP, ROWS, 3000);
  d.resolve(true);
  await first;
  assert.match(t.el('console-remove-text').textContent, new RegExp('"setperm ' + COMPANION + ' 0".*: two packets on air'));
  assert.match(t.el('console-remove-warning').textContent, /^This is your companion\./);
});

test('Remove is off from the moment another confirmation is asked until it is drawn: a press meanwhile sends nothing', async () => {
  // Another entry asked: the old confirmation stays on screen while its PATH
  // is asked about, and Remove is off.
  const t = await asked(STRANGER, { outs: [listOut({ results: [gone(COMP)], failed: null })] });
  const d = deferred();
  t.pathFirst = d;
  const second = t.ui.ask(HANDLE, NODE, COMP, ROWS, 3000);
  assert.strictEqual(t.el('console-remove-go').disabled, true, 'off while the companion\'s confirmation is not drawn');
  await go(t);
  assert.deepStrictEqual([t.removes.length, t.feed.log], [0, []], 'a press before the redraw sends nothing');
  d.resolve(false);
  await second;
  assert.match(t.el('console-remove-warning').textContent, /^This is your companion\./, 'the companion\'s warning is shown before it can go');
  assert.strictEqual(t.el('console-remove-go').disabled, false, 'on once drawn');
  await go(t);
  assert.deepStrictEqual(t.removes.map((r) => r.prefixes[0]), [COMP.prefix], 'the entry drawn is the one removed');
  // The observer changed: the re-confirmation is off until drawn too.
  const u = await asked(STRANGER, { outs: [listOut({ results: [gone(STRANGER)], failed: null })] });
  const e = deferred();
  u.pathFirst = e;
  u.observer = HILL;
  const press = go(u);
  await settle();
  assert.strictEqual(u.el('console-remove-go').disabled, true, 'off while the new observer\'s confirmation is not drawn');
  await go(u);
  assert.strictEqual(u.removes.length, 0, 'a press before it is drawn sends nothing');
  e.resolve(false);
  await press;
  await settle();
  assert.strictEqual(u.el('console-remove-observer').textContent, 'Observer: Hill · SNR 7.5 dB');
  await go(u);
  assert.deepStrictEqual(u.removes.map((r) => r.observer), [HILL], 'it goes through the observer drawn');
});

test('a removal: the feed held while it runs; the engine gets the key, the node, the observer, the list, the entry and the spacing, no PATH', async () => {
  const d = deferred();
  const t = await asked(STRANGER, { outs: [d] });
  t.el('console-remove-go').fire('click');
  await settle();
  assert.deepStrictEqual(t.feed.log, ['acquire', 'create']);
  const s = t.sessions[0];
  assert.deepStrictEqual([s.handle, s.node, s.api, s.listen], [HANDLE, NODE, API, t.feed.listen]);
  for (const k of Object.keys(SESSION)) assert.strictEqual(s[k], SESSION[k], k);
  assert.deepStrictEqual(t.removes, [{ observer: BENCH, rows: ROWS, prefixes: [STRANGER.prefix], spacingMs: 3000, pathFirst: false }],
    'the engine gets the command box\'s candidate, with its route when it has one');
  assert.strictEqual(t.el('console-remove-progress').textContent, 'Removing 555555555555…');
  assert.strictEqual(t.el('console-remove').getAttribute('data-state'), 'running');
  assert.deepStrictEqual([t.el('console-remove-go').disabled, t.el('console-remove-cancel').disabled, t.running], [true, true, [true]]);
  await t.ui.ask(HANDLE, NODE, COMP, ROWS, 3000);
  assert.strictEqual(t.el('console-remove-text').textContent.indexOf(STRANGER.prefix) > 0, true, 'no other entry while it runs');
  t.el('console-remove-cancel').fire('click');
  assert.strictEqual(t.el('console-remove').hidden, false, 'no cancel while it runs');
  t.el('console-remove-go').fire('click');
  await settle();
  assert.strictEqual(t.removes.length, 1, 'one at a time');
  const out = listOut({ results: [gone(STRANGER)], failed: null }, { enrolledNow: true });
  d.resolve(out);
  await settle();
  assert.deepStrictEqual(t.feed.log, ['acquire', 'create', 'release']);
  assert.deepStrictEqual(t.running, [true, false]);
  assert.deepStrictEqual(t.lists, [out], 'the new list goes to the check screen');
  assert.strictEqual(t.el('console-remove').getAttribute('data-state'), 'done');
  assert.deepStrictEqual(lines(t), [['gone', '555555555555: removed. The node\'s access list no longer has it (seen in the node\'s memory).']]);
  assert.deepStrictEqual(visible(t, ['console-remove-text', 'console-remove-note', 'console-remove-warning', 'console-remove-go',
    'console-remove-error', 'console-remove-result']), [false, false, false, false, false, true]);
  assert.deepStrictEqual([t.el('console-remove-cancel').textContent, t.el('console-remove-cancel').disabled, t.el('console-remove-progress').textContent],
    ['Close', false, '']);
  t.el('console-remove-cancel').fire('click');
  assert.strictEqual(t.el('console-remove').hidden, true);
  assert.deepStrictEqual(lines(t), [], 'closed: the lines go');
});

test('after a removal with no list, the check screen hears none; the lines say what is known', async () => {
  const removal = { results: [{ prefix: STRANGER.prefix, key: '', who: 'unknown', gone: null, report: 'none' }], failed: null };
  const t = await asked(STRANGER, { outs: [{ outcome: 'no_list', text: 'No answer.', status: 'sent', removal }] });
  await go(t);
  assert.deepStrictEqual(t.lists, [null]);
  assert.deepStrictEqual(lines(t).map((l) => l[0]), ['unknown', 'note']);
  // Another entry after it: a fresh confirmation, the last lines gone.
  await t.ui.ask(HANDLE, NODE, COMP, ROWS, 3000);
  assert.deepStrictEqual([lines(t), t.el('console-remove-result').hidden, t.el('console-remove').getAttribute('data-state'),
    t.el('console-remove-go').hidden, t.el('console-remove-go').textContent, t.el('console-remove-cancel').textContent],
  [[], true, 'ask', false, 'Remove', 'Cancel']);
});

test('nothing sent, busy, refused: the error line, and the confirmation stays to try again', async () => {
  const t = await asked(STRANGER, { outs: [{ outcome: 'error', step: 'remove', text: 'Refused.', status: 'http_403' }, { outcome: 'busy' },
    { outcome: 'refused', why: 'not_listed', prefix: STRANGER.prefix }, listOut({ results: [gone(STRANGER)], failed: null })] });
  await go(t);
  assert.deepStrictEqual([t.el('console-remove-error').textContent, t.el('console-remove-error').hidden], ['Not sent: Refused.', false]);
  assert.strictEqual(t.el('console-remove').getAttribute('data-state'), 'ask');
  assert.deepStrictEqual(visible(t, ['console-remove-text', 'console-remove-go']), [true, true]);
  assert.strictEqual(t.el('console-remove-go').disabled, false);
  await go(t);
  assert.match(t.el('console-remove-error').textContent, /^Another tab of this browser/);
  await go(t);
  assert.match(t.el('console-remove-error').textContent, /^This entry is not in the list any more/);
  await go(t);
  assert.strictEqual(t.el('console-remove-error').hidden, true, 'a run clears the last error');
  assert.deepStrictEqual([t.lists.length, t.removes.length, t.signedOut, t.locked], [1, 4, 0, 0]);
});

test('a lost session or locked keys hand over to the console; no live feed; an engine that throws; a failure past its own catch', async () => {
  let t = await asked(STRANGER, { outs: [{ outcome: 'signed_out' }, { outcome: 'locked' }] });
  await go(t);
  await go(t);
  assert.deepStrictEqual([t.signedOut, t.locked, t.lists.length], [1, 1, 0]);

  t = await asked(STRANGER, { outs: [new Error('boom')] });
  t.feed.fail = true;
  await go(t);
  assert.deepStrictEqual(t.feed.log, ['acquire']);
  assert.strictEqual(t.el('console-remove-error').textContent,
    'The removal stopped: Could not open CoreScope\'s live feed, which brings the list. Try again.');
  t.feed.fail = false;
  await go(t);
  assert.deepStrictEqual(t.feed.log, ['acquire', 'acquire', 'create', 'release']);
  assert.strictEqual(t.el('console-remove-error').textContent, 'The removal stopped: something went wrong.');
  assert.deepStrictEqual(t.running, [true, false, true, false]);

  t = await asked(STRANGER, { outs: [listOut({ results: [gone(STRANGER)], failed: null })] });
  t.feed.release = () => { throw new Error('release'); };
  await go(t);
  assert.deepStrictEqual([t.el('console-remove-error').textContent, t.el('console-remove-error').hidden], ['The removal stopped: something went wrong.', false]);
  assert.deepStrictEqual([t.el('console-remove-progress').textContent, t.el('console-remove-go').disabled, t.running], ['', false, [true, false]]);
});

test('this browser\'s key: the removal is requested, nothing on air; the key screen hears it; busy, locked and a throw', async () => {
  const t = await asked(OWN, { outs: [{ outcome: 'removal_requested', command: 'setperm x 0', report: 'failed' }, { outcome: 'busy' }, { outcome: 'locked' },
    new Error('boom')] });
  await go(t);
  assert.deepStrictEqual([t.requests, t.removes.length, t.feed.log], [1, 0, ['create']], 'no feed: nothing to hear');
  assert.deepStrictEqual([t.sessions[0].handle, t.sessions[0].node], [HANDLE, NODE]);
  assert.deepStrictEqual(t.requested, [NODE]);
  assert.deepStrictEqual(t.lists, [], 'the list is as it was');
  assert.deepStrictEqual(lines(t), [['requested', RM.requestedLine('failed').text]]);
  assert.strictEqual(t.el('console-remove').getAttribute('data-state'), 'done');
  assert.deepStrictEqual(t.running, [true, false]);
  await t.ui.ask(HANDLE, NODE, OWN, ROWS, 3000);
  await go(t);
  assert.match(t.el('console-remove-error').textContent, /^Another tab of this browser/);
  await go(t);
  assert.strictEqual(t.locked, 1);
  await go(t);
  assert.strictEqual(t.el('console-remove-error').textContent, 'The removal stopped: something went wrong.');
  assert.deepStrictEqual(t.requested, [NODE]);
});

test('hold: no removal while a command runs', async () => {
  const t = await asked(STRANGER, { outs: [listOut({ results: [gone(STRANGER)], failed: null })] });
  t.ui.hold(true);
  assert.strictEqual(t.el('console-remove-go').disabled, true);
  t.el('console-remove-go').disabled = false;
  await go(t);
  assert.strictEqual(t.removes.length, 0);
  t.ui.hold(false);
  assert.strictEqual(t.el('console-remove-go').disabled, false);
  await go(t);
  assert.strictEqual(t.removes.length, 1);
});

test('a removal whose confirmation moved on: its outcome and progress are not shown, and the controls come back', async () => {
  const d = deferred();
  const t = await asked(STRANGER, { outs: [d] });
  t.el('console-remove-go').fire('click');
  await settle();
  t.ui.hide();
  t.lastProgress('late progress', 'pending');
  assert.strictEqual(t.el('console-remove-progress').textContent, '');
  d.resolve(listOut({ results: [gone(STRANGER)], failed: null }));
  await settle();
  assert.deepStrictEqual([t.lists, lines(t), t.el('console-remove').hidden], [[], [], true]);
  assert.deepStrictEqual(t.running, [true, false]);
  await go(t);
  assert.strictEqual(t.removes.length, 1, 'a hidden confirmation removes nothing');

  const e = deferred();
  const r = await asked(OWN, { outs: [e] });
  r.el('console-remove-go').fire('click');
  await settle();
  await r.ui.ask(HANDLE, OTHER_NODE, OWN, ROWS, 3000); // ignored while it runs
  r.ui.hide();
  e.resolve({ outcome: 'removal_requested', command: 'x', report: 'queued' });
  await settle();
  assert.deepStrictEqual([r.requested, lines(r)], [[], []], 'a request whose confirmation went is not passed on');

  const f = deferred();
  const m = await asked(STRANGER, { outs: [f] });
  m.el('console-remove-go').fire('click');
  await settle();
  m.ui.hide();
  f.reject(new Error('late'));
  await settle();
  assert.strictEqual(m.el('console-remove-error').hidden, true);
  assert.deepStrictEqual(m.running, [true, false]);
});

test('remove.js has no HTML sink and no storage of its own', () => {
  const src = require('fs').readFileSync(require('path').join(__dirname, 'admin-console/remove.js'), 'utf8');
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
    catch (e) { failed++; console.error('  ✗ ' + name + '\n    ' + ((e && e.stack) || e)); }
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
