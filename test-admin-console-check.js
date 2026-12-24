#!/usr/bin/env node
/* Unit tests for the admin console's access check screen
 * (admin-console/check.js; contract docs/specs/gateway-downlink.md §11
 * step 2), the console's live feed and API helper, and how
 * the console wires the screen (admin-console/console.js createFeed, api,
 * mountCheck).
 *
 * The screen runs on a small fake document with a fake check engine (the
 * real one is test-admin-console-session.js), a fake feed and a fake API:
 * which observers are offered, what a check sends to the engine, the feed
 * held only while a check runs, every outcome's text, the list's rows, a
 * check whose screen moved on, when the command box (cli.js, tested in
 * test-admin-console-cli.js) shows, and the removal buttons and what a
 * removal (remove.js, tested in test-admin-console-remove.js) brings back.
 * The real browser flow is test-admin-console-e2e.js.
 */
'use strict';

const assert = require('assert');
const CK = require('./admin-console/check.js');
const CON = require('./admin-console/console.js');
const EN = require('./admin-console/enrol.js');
const MS = require('./public/mesh-session.js');

let passed = 0, failed = 0;
const tests = [];
function test(name, fn) { tests.push([name, fn]); }

// --- fakes ---

const { fakeWin, fakeApi, fakeFeed, deferred, settle } = require('./tests/admin-console-fakes.js');

const NODE = 'a1'.repeat(32), OTHER_NODE = 'a2'.repeat(32);
const BENCH = 'b0'.repeat(32), FAR = 'c0'.repeat(32), DEAD = 'd0'.repeat(32);
const GW = {
  observers: [
    { id: BENCH.toUpperCase(), name: 'Bench', iata: 'CPH', usable: true, left_ms: 36000, cli: true },
    { id: FAR, name: 'Far', iata: '', usable: true, left_ms: 400 },
    { id: NODE.toUpperCase(), name: 'The node itself', usable: true, left_ms: 36000 },
    { id: DEAD, name: 'Not usable', usable: false, left_ms: 36000 },
  ],
  spacing_ms: 3000,
};
const DIRECT = {
  observers: [
    { observer_id: BENCH, observer_name: 'Bench', avgSnr: 7.5 },
    { observer_id: FAR, observer_name: 'Far', avgSnr: 11 },
    { observer_id: NODE, observer_name: 'Self', avgSnr: 20 },
    { observer_id: DEAD, observer_name: 'Dead', avgSnr: 1 },
  ],
};

const HANDLE = { account: 'acc' };
const FIRST_LIST = 'Not counted as enrolled yet: this is the first access list your account has read from this node, so every admin ' +
  'entry that is not this key, MeshView\'s telemetry key or your companion counts as new. Check the marked entries, and remove any that ' +
  'is not one of your own admin clients. Then check again: the next check compares with this list and counts this key.';
const SESSION = { tryLock: () => 'tryLock', now: () => 1, sleep: () => 'sleep', setTimer: () => 't', clearTimer: () => 'c', random: () => 'r' };

function listOut(over) {
  return Object.assign({
    outcome: 'list', login: { isAdmin: true }, coOwners: false, blocked: false, enrolled: true, enrolledNow: true, firstList: false,
    reports: { status: 'queued', list: 'queued' },
    rows: [
      { prefix: '111111111111', perms: 3, admin: true, who: 'own', isNew: true, flag: false, blocks: false, status: '', backAfterRemoval: false },
      { prefix: '222222222222', perms: 1, admin: false, who: 'telemetry', isNew: false, flag: false, blocks: false, status: '', backAfterRemoval: false },
    ],
  }, over || {});
}

// The fake command box's observer, a candidate as cli.js gives one.
const BOX_OBSERVER = { id: 'B0B0B0B0B0B0', name: 'the box\'s observer', snr: 5, leftMs: 30000 };

// mountCheck mounts the screen; outs are the engine's answers in turn (a
// deferred's promise is awaited).
function mountCheck(o) {
  o = o || {};
  const win = fakeWin();
  const routes = Object.assign({
    'GET /api/gateway/observers': { status: 200, data: GW },
    ['GET /api/console/nodes/' + NODE + '/direct-observers']: { status: 200, data: DIRECT },
    ['GET /api/console/nodes/' + OTHER_NODE + '/direct-observers']: { status: 200, data: DIRECT },
  }, o.routes || {});
  const api = fakeApi(routes);
  const feed = fakeFeed();
  const t = { win, api, feed, el: win.el, sessions: [], checks: [], full: [], signedOut: 0, enrolled: [], requested: [], pending: [], locked: 0,
    outs: (o.outs || []).slice() };
  t.screen = CK.mount(win, {
    api, feed, MS, session: o.session || SESSION, reportText: EN.reportText, sendEveryMs: o.sendEveryMs,
    OwnRoutePicker: o.own ? o.own.module : undefined,
    createSession(deps) {
      t.sessions.push(deps);
      feed.log.push('create');
      return {
        async check(observer, spacingMs, progress, full) {
          t.checks.push({ observer, spacingMs });
          t.full.push(full);
          progress('Sending a PATH…', 'pending');
          t.lastProgress = progress;
          const next = t.outs.shift();
          if (next instanceof Error) throw next;
          return next && next.p ? next.p : next;
        },
      };
    },
    onSignedOut() { t.signedOut++; },
    onEnrolled(node) { t.enrolled.push(node); },
    onRequested(node) { t.requested.push(node); },
    onPending(node) { t.pending.push(node); },
    onLocked() { t.locked++; },
    onMarked: o.marked === false ? undefined : (n) => (t.marked = t.marked || []).push(n),
    onPickObserver: o.pick === false ? undefined : () => { t.picked = (t.picked || 0) + 1; },
    makeCli: o.cli ? (hooks) => {
      t.cliHooks = hooks;
      t.cliLog = [];
      t.cliRefreshes = [];
      return {
        show(...a) { t.cliLog.push(['show'].concat(a)); },
        suspend() { t.cliLog.push(['suspend']); },
        hide() { t.cliLog.push(['hide']); },
        observer() { return t.cliObserver === undefined ? BOX_OBSERVER : t.cliObserver; },
        // Kept apart from cliLog: [cands, spacingMs, whether the box was shown before].
        refresh(...a) { t.cliRefreshes.push(a.concat([t.cliLog.some((e) => e[0] === 'show')])); },
        hold(on) { t.cliLog.push(['hold', on]); },
        onObserver(fn) { (t.cliObserverFns = t.cliObserverFns || []).push(fn); },
      };
    } : undefined,
    makeRemove: o.remove ? (hooks) => {
      t.removeHooks = hooks;
      t.removeLog = [];
      return {
        offer(r, rows) { t.removeLog.push(['offer', r.prefix, rows]); return { own: 'request', unknown: 'remove', companion: 'remove' }[r.who] || ''; },
        ask(...a) { t.removeLog.push(['ask'].concat(a)); },
        hold(on) { t.removeLog.push(['hold', on]); },
        hide() { t.removeLog.push(['hide']); },
      };
    } : undefined,
    makeMove: o.move ? (hooks) => {
      t.moveHooks = hooks;
      t.moveLog = [];
      return {
        open(a) { t.moveLog.push(['open', a]); },
        hold(on) { t.moveLog.push(['hold', on]); },
        hide() { t.moveLog.push(['hide']); },
      };
    } : undefined,
  });
  return t;
}

async function shown(o) {
  const t = mountCheck(o);
  t.screen.show(HANDLE, NODE, o && o.status);
  await settle();
  return t;
}

async function click(t) { t.el('console-access-go').fire('click'); await settle(); }

// An entry's words as one line (its parts are chips and lines).
const entryText = (li) => li.children[0].children.map((c) => c.textContent).join(' · ');

// --- pure helpers ---

test('roleText: the low two bits, as the firmware reads them', () => {
  assert.deepStrictEqual([0, 1, 2, 3, 0x83, 0x04].map(CK.roleText), ['guest', 'read-only', 'read-write', 'admin', 'admin', 'guest']);
});

test('rowParts: each part of an entry with its kind, in rowText\'s order', () => {
  const r = (o) => Object.assign({ prefix: 'aabbccddeeff', perms: 3, who: 'unknown', status: '', isNew: false, flag: false, backAfterRemoval: false }, o);
  const kinds = (o, m, first) => CK.rowParts(r(o), EN.reportText, m !== false, first === true).map((x) => x.kind);
  assert.deepStrictEqual(kinds({ who: 'own' }), ['prefix', 'role', 'who']);
  assert.deepStrictEqual(kinds({ who: 'unknown', isNew: true, flag: true }), ['prefix', 'role', 'who', 'new', 'flag']);
  assert.deepStrictEqual(kinds({ who: 'unknown', isNew: true, flag: true }, false), ['prefix', 'role', 'who'], 'unmatched: no new, no mark');
  assert.deepStrictEqual(CK.rowParts(r({ who: 'companion', perms: 1, isNew: true }), EN.reportText, true, false),
    [{ kind: 'prefix', text: 'aabbccddeeff' }, { kind: 'role', text: 'read-only' }, { kind: 'who', text: 'your companion' },
      { kind: 'new', text: 'new since the last list' }]);
  for (const o of [{ who: 'own', isNew: true }, { who: 'reported', status: 'removed', flag: true, backAfterRemoval: true }, { who: 'telemetry' }]) {
    for (const m of [true, false]) {
      for (const first of [true, false]) {
        assert.strictEqual(CK.rowParts(r(o), EN.reportText, m, first).map((x) => x.text).join(' · '), CK.rowText(r(o), EN.reportText, m, first));
      }
    }
  }
});

test('rowText: the prefix, the role, who explains it, new and marked entries; unmatched lists name only this key', () => {
  const r = (o) => Object.assign({ prefix: 'aabbccddeeff', perms: 3, who: 'unknown', status: '', isNew: false, flag: false, backAfterRemoval: false }, o);
  const t = (o, m, first) => CK.rowText(r(o), EN.reportText, m !== false, first === true);
  assert.strictEqual(t({ who: 'own', isNew: true }), 'aabbccddeeff · admin · your admin key · new since the last list');
  assert.strictEqual(t({ who: 'telemetry', perms: 1 }), 'aabbccddeeff · read-only · MeshView\'s telemetry key');
  assert.strictEqual(t({ who: 'companion' }), 'aabbccddeeff · admin · your companion');
  assert.strictEqual(t({ who: 'reported', status: 'removal_requested' }),
    'aabbccddeeff · admin · reported by another admin passkey of this account (removal requested), not checked here');
  assert.strictEqual(t({ who: 'unknown', isNew: true, flag: true }),
    'aabbccddeeff · admin · no key you know · new since the last list · Check this: no key you know explains this admin entry');
  assert.strictEqual(t({ who: 'reported', status: 'removed', flag: true, backAfterRemoval: true }),
    'aabbccddeeff · admin · reported by another admin passkey of this account (removed (seen in the node\'s memory)), not checked here · ' +
    'Check this: it was reported removed, and it is back');
  assert.strictEqual(t({ who: 'toString' }), 'aabbccddeeff · admin · no key you know', 'only known words');
  assert.strictEqual(t({ who: 'own', isNew: true }, false), 'aabbccddeeff · admin · your admin key');
  assert.strictEqual(t({ who: 'unknown', isNew: true, flag: true }, false), 'aabbccddeeff · admin · not matched');
  // The account's first list of the node: nothing to be new since.
  assert.strictEqual(t({ who: 'own', isNew: true }, true, true), 'aabbccddeeff · admin · your admin key · new: no earlier list');
  assert.strictEqual(t({ who: 'unknown', isNew: true, flag: true }, true, true),
    'aabbccddeeff · admin · no key you know · new: no earlier list · Check this: no key you know explains this admin entry');
  assert.strictEqual(t({ who: 'companion' }, true, true), 'aabbccddeeff · admin · your companion', 'not new, nothing said');
  assert.strictEqual(t({ who: 'unknown', isNew: true, flag: true }, false, true), 'aabbccddeeff · admin · not matched');
});

test('outcomeText: each outcome in words', () => {
  const o = (x) => CK.outcomeText(x);
  assert.match(o({ outcome: 'busy' }).text, /^Another tab of this browser is checking this node/);
  assert.match(o({ outcome: 'locked' }).text, /^The keys locked during the check/);
  assert.strictEqual(o({ outcome: 'not_admin', login: {} }).text, 'Not admin, or not heard. The node logged this key in without admin. ' +
    'Check that the setperm command ran on the node, then check again, or try another observer.');
  assert.strictEqual(o({ outcome: 'no_login', text: 'No answer within 8 s.' }).text, 'Not admin, or not heard. No login answer came: ' +
    'No answer within 8 s. Check that the setperm command ran on the node, then check again, or try another observer.');
  assert.strictEqual(o({ outcome: 'no_list', text: 'No answer within 8 s.' }).text, 'The node logged this key in as admin but sent no ' +
    'access list: No answer within 8 s. A node whose list has 24 entries or more cannot send it in one packet.');
  // A request that went on air without an answer was asked for twice
  // (session.js readList); one that never went out was not.
  for (const status of ['sent', 'unknown']) {
    assert.strictEqual(o({ outcome: 'no_list', text: 'No answer within 20 s.', status }).text, 'The node logged this key in as admin but ' +
      'sent no access list, though the console asked for it twice: No answer within 20 s. A node whose list has 24 entries or more ' +
      'cannot send it in one packet.', status);
  }
  assert.strictEqual(o({ outcome: 'no_list', text: 'The observer dropped it.', status: 'dropped' }).text, 'The node logged this key in ' +
    'as admin but sent no access list: The observer dropped it. A node whose list has 24 entries or more cannot send it in one packet.');
  assert.strictEqual(o({ outcome: 'error', step: 'path', text: 'The observer is busy.' }).text, 'The check stopped: The observer is busy.');
  assert.strictEqual(o({ outcome: 'error' }).text, 'The check stopped: something went wrong.');
  assert.strictEqual(o({ outcome: 'bogus' }).text, 'The check stopped: something went wrong.');
  for (const x of ['busy', 'locked', 'not_admin', 'no_list', 'error']) assert.deepStrictEqual(o({ outcome: x }).notes, []);
  // A key enrolled here that the node logged in without admin steps back to
  // pending (session.js): said, and a report that failed too.
  assert.deepStrictEqual(o({ outcome: 'not_admin', login: {}, steppedBack: true, report: 'queued' }).notes,
    ['This key no longer counts as enrolled, so its command box stays closed until a check finds it admin again.']);
  assert.deepStrictEqual(o({ outcome: 'not_admin', login: {}, steppedBack: true, report: 'failed' }).notes,
    ['This key no longer counts as enrolled, so its command box stays closed until a check finds it admin again.',
      'Could not record that on your account. It is kept in this browser.']);
  assert.strictEqual(o({ outcome: 'not_admin', login: {}, steppedBack: true, report: 'queued' }).text,
    o({ outcome: 'not_admin', login: {} }).text, 'the main line as before');
  // A key pending here that the account still had as enrolled is reported
  // pending again (session.js): no step back to say, only a report
  // that failed.
  assert.deepStrictEqual(o({ outcome: 'not_admin', login: {}, report: 'queued' }).notes, []);
  assert.deepStrictEqual(o({ outcome: 'not_admin', login: {}, report: 'failed' }).notes,
    ['Could not record that on your account. It is kept in this browser.']);
  assert.strictEqual(o({ outcome: 'not_admin', login: {}, report: 'failed' }).text, o({ outcome: 'not_admin', login: {} }).text);
  // No login answer: the node may have ignored it as a replay of an older
  // time, as from a second device with the same admin passkey.
  assert.deepStrictEqual(o({ outcome: 'no_login' }).notes, [], 'a key the node never took a login from: no replay to suspect');
  assert.deepStrictEqual(o({ outcome: 'no_login', knownKey: true }).notes, [REPLAY_HINT]);
});

// The replay hint also names the node's own clock going back.
const REPLAY_HINT = 'The node also ignores a login whose time is not later than the last one it took from this key, for example after ' +
  'a device whose clock is ahead used the same admin passkey. And a node without a battery-backed clock that restarted answers with a ' +
  'clock behind the last answer taken here, which the console does not take. Check the clocks and try again in a moment.';
const CLOCK_BEHIND = 'No login answer taken: one came, but its clock is behind the clock of the last answer this browser took from ' +
  'this node. A node without a battery-backed clock that restarted does this. Set the node\'s clock (for example time <epoch> over ' +
  'USB, or a clock sync from your own client), then check again.';
const CLOCK_BEHIND_NOTE = 'The console cannot tell such an answer from an old answer sent again, so it never takes one. It says nothing ' +
  'about this key\'s access.';

// A repeater before firmware 1.14.0 drops every packet the
// console sends (path length 0x40). The transport's words for a
// step that went on air and got no answer say so (MeshSession.timeoutText),
// so the outcomes built from them do too, once; a login answer that came
// (not admin) or a step that may not have gone out says nothing of it.
test('outcomeText with the transport\'s own words: no outcome names firmware before 1.14 where no answer came', () => {
  const sentNoAnswer = MS.timeoutText(true, true, 'sent', 20);
  const once = (t) => (t.match(/1\.14/g) || []).length;
  const noLogin = CK.outcomeText({ outcome: 'no_login', text: sentNoAnswer, status: 'sent' });
  assert.strictEqual(noLogin.text, 'Not admin, or not heard. No login answer came: Sent on air, but no answer was heard within 20 s. The repeater ' +
    'may not hear this observer, or no observer heard its answer. Check that the ' +
    'setperm command ran on the node, then check again, or try another observer.');
  assert.strictEqual(once(CK.outcomeText({ outcome: 'no_login', text: sentNoAnswer, status: 'sent', knownKey: true }).text), 0, 'enrolled before');
  assert.strictEqual(once(CK.outcomeText({ outcome: 'no_login', text: sentNoAnswer, status: 'sent' }, 'removal_requested').text), 0, 'after a removal');
  assert.strictEqual(once(CK.outcomeText({ outcome: 'no_list', text: sentNoAnswer, status: 'sent' }).text), 0, 'no list');
  assert.strictEqual(once(CK.outcomeText({ outcome: 'no_list', short: true, text: sentNoAnswer, status: 'sent' }).text), 0, 'no list, enrolled');
  for (const x of [{ outcome: 'not_admin', login: {} }, { outcome: 'no_login', text: MS.timeoutText(true, true, 'published', 20), status: 'published' },
    { outcome: 'no_login', text: MS.timeoutText(true, true, 'unknown', 20), status: 'unknown' },
    { outcome: 'no_login', text: sentNoAnswer, status: 'sent', clockBehind: true }]) {
    assert.strictEqual(once(CK.outcomeText(x).text), 0, JSON.stringify(x));
  }
});

test('outcomeText, a login answer refused for a clock behind the last one: said so, with how to set the clock; no replay hint, nothing of admin', () => {
  const behind = { outcome: 'no_login', text: 'Sent on air, but no answer was heard within 20 s. The repeater may not hear this observer, ' +
    'or no observer heard its answer.', status: 'sent', clockBehind: true };
  for (const [x, status] of [[Object.assign({ knownKey: true }, behind), 'enrolled'], [Object.assign({ knownKey: false }, behind), 'pending'],
    [Object.assign({ knownKey: false }, behind), 'removal_requested'], [behind, undefined]]) {
    assert.deepStrictEqual(CK.outcomeText(x, status), { text: CLOCK_BEHIND, notes: [CLOCK_BEHIND_NOTE] }, JSON.stringify([x, status]));
  }
  assert.ok(!/admin/i.test(CLOCK_BEHIND + CLOCK_BEHIND_NOTE), 'an old answer sent again reads the same: nothing may say the key is admin');
  assert.strictEqual(CK.verdict(behind), 'no');
  // Only a clock seen behind: anything else is the plain no login answer.
  for (const clockBehind of [false, undefined, 'yes', 1]) {
    assert.match(CK.outcomeText({ outcome: 'no_login', text: 'x', clockBehind }).text, /^Not admin, or not heard\. No login answer came: x /, String(clockBehind));
  }
});

test('outcomeText for a list: enrolled now or still, blocked before or after enrolling, marked entries, co-owners, failed reports', () => {
  const t = (over) => CK.outcomeText(listOut(over));
  assert.deepStrictEqual(t({}), { text: 'Enrolled: the node\'s access list shows this key as admin.', notes: [] });
  assert.strictEqual(t({ enrolledNow: false }).text, 'Still enrolled: the node\'s access list shows this key as admin.');
  const flagged = listOut().rows.concat([{ prefix: '3', perms: 3, who: 'unknown', isNew: false, flag: true }]);
  assert.strictEqual(t({ enrolledNow: false, rows: flagged }).text,
    'Still enrolled: the node\'s access list shows this key as admin. Check the marked entries.', 'an old unknown admin is marked');
  assert.strictEqual(t({ blocked: true, enrolled: false, enrolledNow: false }).text, 'Not counted as enrolled: the list has a new admin ' +
    'entry that is not this key, MeshView\'s telemetry key or your companion. Check the marked entries.');
  assert.strictEqual(t({ blocked: true, enrolled: true, enrolledNow: false }).text, 'This key is enrolled, but the list has a new admin ' +
    'entry that is not this key, MeshView\'s telemetry key or your companion. Check the marked entries.');
  // The account's first list of the node blocks on every admin it cannot
  // explain: say so, and that the next check counts the key.
  assert.strictEqual(t({ blocked: true, enrolled: false, enrolledNow: false, firstList: true }).text, FIRST_LIST);
  assert.strictEqual(t({ blocked: true, enrolled: true, enrolledNow: false, firstList: true }).text, 'This key is enrolled, but the list ' +
    'has a new admin entry that is not this key, MeshView\'s telemetry key or your companion. Check the marked entries.',
    'an enrolled key needs no second check');
  assert.strictEqual(t({ firstList: true }).text, 'Enrolled: the node\'s access list shows this key as admin.', 'nothing blocks');
  assert.deepStrictEqual(t({ coOwners: true, reports: { status: 'failed', list: 'failed' } }).notes, [
    'Another account also owns this node. Its admin keys show here as keys you do not know.',
    'Could not record the enrolment on your account. It is kept in this browser.',
    'Could not record this list on your account.',
  ]);
  assert.deepStrictEqual(t({ reports: { status: 'none', list: 'queued' } }).notes, []);
});

test('verdict: ok only for a list with nothing to check', () => {
  const flagged = listOut().rows.concat([{ prefix: '3', perms: 3, who: 'unknown', isNew: false, flag: true }]);
  assert.deepStrictEqual([listOut(), listOut({ rows: flagged }), listOut({ blocked: true }), { outcome: 'not_admin' }, { outcome: 'error', rows: [] }]
    .map(CK.verdict), ['ok', 'check', 'check', 'no', 'no']);
});

test('observersFor: MeshSession.candidates without the node itself', () => {
  assert.deepStrictEqual(CK.observersFor(MS, GW.observers, DIRECT.observers, null, NODE).map((c) => c.id), [BENCH.toUpperCase(), FAR]);
  assert.deepStrictEqual(CK.observersFor(MS, GW.observers, DIRECT.observers, null, BENCH).map((c) => c.id), [NODE.toUpperCase(), FAR]);
  // The routes through a repeater in between follow, the node itself left out there too.
  const routes = [{ observer: FAR, hops: [{ prefix: '5a17', name: 'Middle' }], snr: 4 }, { observer: NODE, hops: [{ prefix: '5a17', name: 'Middle' }], snr: 9 }];
  assert.deepStrictEqual(CK.observersFor(MS, GW.observers, DIRECT.observers, routes, NODE).map(MS.candidateKey), [BENCH.toUpperCase(), FAR, FAR + '~5a17']);
});

// --- the screen ---

test('show: the observers that can reach the node, best first, the node itself left out; the hint for a spent one', async () => {
  const t = await shown();
  assert.strictEqual(t.el('console-access').hidden, false);
  assert.strictEqual(t.el('console-access').getAttribute('data-state'), 'idle');
  assert.deepStrictEqual(t.api.calls.map((c) => c.method + ' ' + c.path),
    ['GET /api/gateway/observers', 'GET /api/console/nodes/' + NODE + '/direct-observers', 'GET /api/gateway/routes/' + NODE]);
  const sel = t.el('console-access-observer');
  assert.deepStrictEqual(sel.children.map((o) => [o.value, o.textContent]), [
    [BENCH.toUpperCase(), 'Bench (CPH) · SNR 7.5 dB · 36.0 s airtime left'],
    [FAR, 'Far · SNR 11.0 dB · 0.4 s airtime left'],
  ]);
  assert.strictEqual(sel.value, BENCH.toUpperCase());
  assert.strictEqual(t.el('console-access-pick').hidden, false);
  assert.strictEqual(t.el('console-access-none').hidden, true);
  assert.strictEqual(t.el('console-access-go').disabled, false);
  assert.strictEqual(t.el('console-access-hint').hidden, true);
  sel.value = FAR;
  sel.fire('change');
  assert.match(t.el('console-access-hint').textContent, /^Far had less than a second of airtime left at its last report/);
  assert.strictEqual(t.el('console-access-hint').hidden, false);
  t.screen.show(HANDLE, NODE);
  await settle();
  assert.strictEqual(t.api.calls.length, 3, 'the same handle and node again: nothing reloads');
  assert.strictEqual(sel.value, FAR);
});

// The routes call's answer for NODE with routes through a
// repeater in between.
const MIDDLE = { prefix: '5a17', pubkey: '5a17' + '00'.repeat(30), name: 'Middle', evidence: 'list', snr: 6, evidenceAt: 1 };
const VIA_ROUTES = { status: 200, data: { target: NODE, routes: [
  { observer: BENCH.toUpperCase(), observerName: 'Bench', iata: 'CPH', leftMs: 36000, cli: true, snr: 7.5, hops: [] },
  { observer: BENCH.toUpperCase(), observerName: 'Bench', iata: 'CPH', leftMs: 36000, cli: true, snr: 3.25, hops: [MIDDLE] },
  { observer: DEAD, observerName: 'Not usable', leftMs: 36000, cli: true, snr: 9, hops: [MIDDLE] },
] } };

test('a node no observer heard directly but a route through a repeater in between reaches: that route is offered, and a check goes along it', async () => {
  const t = await shown({ cli: true, outs: [listOut()], routes: {
    ['GET /api/console/nodes/' + NODE + '/direct-observers']: { status: 200, data: { observers: [] } },
    ['GET /api/gateway/routes/' + NODE]: VIA_ROUTES,
  } });
  const sel = t.el('console-access-observer');
  assert.deepStrictEqual(sel.children.map((o) => [o.value, o.textContent]), [
    [BENCH.toUpperCase() + '~5a17', 'Bench (CPH) · via Middle (5a17) · SNR 3.3 dB · 36.0 s airtime left'],
  ], 'the route via Middle; an observer that is not usable now is not offered');
  assert.strictEqual(t.el('console-access-none').hidden, true);
  assert.strictEqual(t.el('console-access-go').disabled, false);
  await click(t);
  const picked = t.checks[0].observer;
  assert.deepStrictEqual([picked.id, picked.route, picked.hop], [BENCH.toUpperCase(), { hashSize: 2, hops: ['5a17'] }, { prefix: '5a17', name: 'Middle' }],
    'the engine gets the route with the observer');
  assert.deepStrictEqual(t.cliLog[t.cliLog.length - 1].slice(5), [BENCH.toUpperCase() + '~5a17', false], 'the command box gets the same choice, its PATH just sent');
});

test('the direct observers first, then the routes through a repeater in between; the same observer can be both', async () => {
  const t = await shown({ cli: true, outs: [listOut()], routes: { ['GET /api/gateway/routes/' + NODE]: VIA_ROUTES } });
  const sel = t.el('console-access-observer');
  assert.deepStrictEqual(sel.children.map((o) => o.value), [BENCH.toUpperCase(), FAR, BENCH.toUpperCase() + '~5a17']);
  sel.value = BENCH.toUpperCase() + '~5a17';
  sel.fire('change');
  await click(t);
  assert.deepStrictEqual(t.checks[0].observer.route, { hashSize: 2, hops: ['5a17'] });
  t.outs.push(listOut());
  sel.value = BENCH.toUpperCase();
  sel.fire('change');
  await click(t);
  assert.strictEqual(t.checks[1].observer.route, undefined, 'the same observer direct has no route');
});

// A picker of own routes as own-route-picker.js gives one;
// f.sel is what selection() answers, f.disabled each setDisabled.
function fakeOwnPicker() {
  const f = { made: [], sel: null, disabled: [] };
  f.module = {
    create(opts) {
      const p = { opts, el: { id: 'own-route-picker-' + f.made.length }, selection: () => f.sel, setDisabled: (b) => f.disabled.push(b) };
      f.made.push(p);
      return p;
    },
  };
  return f;
}
const HOPS = { status: 200, data: { target: NODE, maxHops: 2, needsEvidence: false, observers: [], repeaters: [], links: [] } };
const ownOpts = (t) => t.el('console-access-observer').children.map((o) => [o.value, o.textContent, o.disabled === true]);
const pick = (t, v) => { const sel = t.el('console-access-observer'); sel.value = v; sel.fire('change'); };
const hopsReads = (t, node) => t.api.calls.filter((c) => c.path === '/api/gateway/hops/' + (node || NODE)).length;

test('without the picker of own routes on the page, no "Own route…"', async () => {
  const t = await shown({ cli: true });
  assert.deepStrictEqual(ownOpts(t).map((o) => o[0]), [BENCH.toUpperCase(), FAR]);
  assert.strictEqual(t.el('console-access-own').hidden, true);
});

test('"Own route…" is the last choice; picked, its picker opens under it, made once for the node, and Check access waits for a route the server takes', async () => {
  const own = fakeOwnPicker();
  const t = await shown({ cli: true, own, outs: [listOut()], routes: { ['GET /api/gateway/hops/' + NODE]: HOPS } });
  assert.deepStrictEqual(ownOpts(t), [[BENCH.toUpperCase(), 'Bench (CPH) · SNR 7.5 dB · 36.0 s airtime left', false],
    [FAR, 'Far · SNR 11.0 dB · 0.4 s airtime left', false], ['own', 'Own route…', false]]);
  assert.deepStrictEqual([own.made.length, hopsReads(t), t.el('console-access-own').hidden], [0, 0, true], 'not made, nothing read, before the pick');
  pick(t, 'own');
  assert.strictEqual(own.made.length, 1);
  assert.deepStrictEqual([t.el('console-access-own').hidden, t.el('console-access-own').children], [false, [own.made[0].el]], 'shown under the picker');
  assert.strictEqual(own.made[0].opts.doc, t.win.document, 'the page\'s DOM');
  assert.deepStrictEqual(await own.made[0].opts.load(), { status: 200, body: HOPS.data }, 'its load reads the hops call for this node');
  assert.strictEqual(hopsReads(t), 1);
  assert.strictEqual(t.el('console-access-go').disabled, true, 'no route yet');
  // A route the server would not take, then one through an observer not usable now: still off.
  own.sel = { observer: BENCH, chain: ['5a17', '77aa'], usable: { ok: false, reason: 'unknown' } };
  own.made[0].opts.onChange(own.sel);
  assert.strictEqual(t.el('console-access-go').disabled, true, 'a route the server refuses');
  own.sel = { observer: DEAD, chain: ['5a17'], usable: { ok: true } };
  own.made[0].opts.onChange(own.sel);
  assert.strictEqual(t.el('console-access-go').disabled, true, 'an observer not usable now');
  own.sel = { observer: BENCH, chain: ['5a17', '77aa'], usable: { ok: true } };
  own.made[0].opts.onChange(own.sel);
  assert.strictEqual(t.el('console-access-go').disabled, false, 'a route the server takes');
  const refreshed = t.cliRefreshes[t.cliRefreshes.length - 1][0];
  assert.deepStrictEqual(refreshed.map(MS.candidateKey), [BENCH.toUpperCase(), FAR, 'own'], 'the command box gets the own route too');
  await click(t);
  const c = t.checks[0].observer;
  assert.deepStrictEqual([c.id, c.route, c.own], [BENCH.toUpperCase(), { hashSize: 2, hops: ['5a17', '77aa'] }, true], 'the engine gets the own route');
  const shownBox = t.cliLog.filter((e) => e[0] === 'show').pop();
  assert.deepStrictEqual([shownBox[3].map(MS.candidateKey), shownBox[5], shownBox[6]], [[BENCH.toUpperCase(), FAR, 'own'], 'own', false],
    'the command box shows with the own route chosen, its PATH just sent');
  assert.ok(own.disabled.includes(true) && own.disabled[own.disabled.length - 1] === false, 'held while the check ran: ' + JSON.stringify(own.disabled));
  // Away and back: the same picker, shown again; nothing read again.
  pick(t, FAR);
  assert.strictEqual(t.el('console-access-own').hidden, true);
  pick(t, 'own');
  assert.deepStrictEqual([own.made.length, t.el('console-access-own').hidden, hopsReads(t)], [1, false, 1]);
});

test('no route offered: the picker says so and holds the own route, not opened by itself', async () => {
  const own = fakeOwnPicker();
  const t = await shown({ own, routes: { ['GET /api/console/nodes/' + NODE + '/direct-observers']: { status: 200, data: { observers: [] } } } });
  assert.deepStrictEqual(ownOpts(t), [['', 'No route offered', true], ['own', 'Own route…', false]]);
  assert.deepStrictEqual([t.el('console-access-observer').value, t.el('console-access-pick').hidden, t.el('console-access-go').disabled], ['', false, true]);
  assert.strictEqual(t.el('console-access-none').textContent,
    'No observer that can send heard this repeater lately, directly or through a repeater in between. You can still pick your own route.');
  assert.deepStrictEqual([own.made.length, t.el('console-access-own').hidden], [0, true], 'not opened by itself');
});

test('another node: the own route\'s picker goes with the old one, and the new one reads its own hops; a 401 on that read signs out', async () => {
  const own = fakeOwnPicker();
  const t = await shown({ cli: true, own, routes: {
    ['GET /api/gateway/hops/' + NODE]: HOPS,
    ['GET /api/gateway/hops/' + OTHER_NODE]: { status: 401, data: { error: 'sign in' } },
  } });
  pick(t, 'own');
  assert.strictEqual(own.made.length, 1);
  t.screen.show(HANDLE, OTHER_NODE);
  await settle();
  assert.deepStrictEqual([t.el('console-access-own').hidden, t.el('console-access-own').children], [true, []], 'the old picker is gone');
  assert.deepStrictEqual([t.el('console-access-observer').value, own.made.length, hopsReads(t, OTHER_NODE)], [ownOpts(t)[0][0], 1, 0],
    'the new node starts at its first observer, nothing read for it unasked');
  pick(t, 'own');
  assert.strictEqual(own.made.length, 2, 'a new picker for the new node');
  assert.strictEqual((await own.made[1].opts.load()).status, 401);
  assert.deepStrictEqual([hopsReads(t, OTHER_NODE), t.signedOut], [1, 1]);
  // The old node's picker, late: its change is not drawn on the new node.
  const before = [t.cliRefreshes.length, t.el('console-access-go').disabled];
  own.sel = { observer: BENCH, chain: [], usable: { ok: true } };
  own.made[0].opts.onChange(own.sel);
  assert.deepStrictEqual([t.cliRefreshes.length, t.el('console-access-go').disabled], before, 'nothing drawn for the old node');
});

test('a routes read that fails, is refused or is malformed leaves the direct observers as before', async () => {
  for (const r of [{ status: 403, data: { reason: 'not_owner' } }, { status: 500, data: null }, { status: 200, data: { routes: 'x' } },
    { status: 200, data: null }, () => { throw new Error('offline'); }, Object.assign({}, VIA_ROUTES, { status: 403 }), Object.assign({}, VIA_ROUTES, { status: 500 })]) {
    const t = await shown({ routes: { ['GET /api/gateway/routes/' + NODE]: r } });
    assert.deepStrictEqual(t.el('console-access-observer').children.map((o) => o.value), [BENCH.toUpperCase(), FAR], JSON.stringify(r));
    assert.strictEqual(t.signedOut, 0);
  }
});

// A gateway route that answers each read with the airtime left as it is
// then (lefts[i] for Bench, i the read), or with what next() gives.
function gwReads(lefts) {
  const r = { n: 0 };
  r.route = () => {
    const i = r.n++;
    if (r.next) { const x = r.next(i); if (x !== undefined) return x; }
    const left = lefts[Math.min(i, lefts.length - 1)];
    return { status: 200, data: { observers: [Object.assign({}, GW.observers[0], { left_ms: left }), GW.observers[1], GW.observers[2], GW.observers[3]], spacing_ms: 3000 } };
  };
  return r;
}
const gwCalls = (t) => t.api.calls.filter((c) => c.path === '/api/gateway/observers').length;
const labels = (t, id) => t.el(id).children.map((o) => [o.value, o.textContent]);
const benchLabel = (s) => 'Bench (CPH) · SNR 7.5 dB · ' + s + ' s airtime left';

test('after a check, a command, a removal or a move, the gateway\'s observers are read again: each picker shows the airtime as it is now, the choice kept, and the command box gets them', async () => {
  const gw = gwReads([36000, 35696, 35392, 35088, 34784]);
  const t = await shown({ cli: true, remove: true, move: true, outs: [listOut()], routes: { 'GET /api/gateway/observers': gw.route } });
  assert.strictEqual(gwCalls(t), 1, 'read once when shown');
  const sel = t.el('console-access-observer');
  sel.value = FAR;
  sel.fire('change');
  await click(t);
  assert.strictEqual(gwCalls(t), 2, 'read again after the check');
  assert.deepStrictEqual(labels(t, 'console-access-observer'), [[BENCH.toUpperCase(), benchLabel('35.6')], [FAR, 'Far · SNR 11.0 dB · 0.4 s airtime left']]);
  assert.strictEqual(sel.value, FAR, 'the check\'s observer kept');
  assert.match(t.el('console-access-hint').textContent, /^Far had less than a second of airtime left/, 'and its warning');
  const refreshes = () => t.cliRefreshes;
  assert.deepStrictEqual(refreshes().map((e) => [e[0][0].leftMs, e[1], e[2]]), [[35696, 3000, true]],
    'the command box gets them, with the spacing, after it is shown');
  // A command, a removal and a move: read again when each ends, not when it starts.
  t.cliHooks.onRunning(true);
  await settle();
  assert.strictEqual(gwCalls(t), 2, 'not when a command starts');
  t.cliHooks.onRunning(false);
  await settle();
  assert.deepStrictEqual([gwCalls(t), labels(t, 'console-access-observer')[0][1]], [3, benchLabel('35.3')], 'after a command');
  t.removeHooks.onRunning(true);
  t.removeHooks.onRunning(false);
  await settle();
  assert.deepStrictEqual([gwCalls(t), labels(t, 'console-access-observer')[0][1]], [4, benchLabel('35.0')], 'after a removal');
  t.moveHooks.onRunning(true);
  t.moveHooks.onRunning(false);
  await settle();
  assert.deepStrictEqual([gwCalls(t), labels(t, 'console-access-observer')[0][1]], [5, benchLabel('34.7')], 'after a move');
  assert.strictEqual(refreshes().length, 4);
  assert.strictEqual(sel.value, FAR, 'still the check\'s observer');
  // An observer gone from the list: the first one is chosen; none left: said so.
  gw.next = (i) => i === 5 ? { status: 200, data: { observers: [GW.observers[0]], spacing_ms: 3000 } } : undefined;
  t.cliHooks.onRunning(false);
  await settle();
  assert.strictEqual(sel.value, BENCH.toUpperCase(), 'Far gone: the first');
  gw.next = () => ({ status: 200, data: { observers: [], spacing_ms: 3000 } });
  t.cliHooks.onRunning(false);
  await settle();
  assert.deepStrictEqual([t.el('console-access-none').hidden, t.el('console-access-pick').hidden, t.el('console-access-go').disabled], [false, true, true]);
  // An empty list: the account has no Scout of its own that offers
  // remote access now.
  assert.strictEqual(t.el('console-access-none').textContent,
    'MeshView sends only through observers on nodes your account owns, and your account owns none that offers remote access. ' +
    'To use one, link its node to your account on MeshView\u2019s Account page.');
  assert.deepStrictEqual(refreshes().slice(-1)[0].slice(0, 2), [[], 3000], 'the box hears there are none');
});

test('a read again that fails keeps what is shown, a lost session signs out, and an answer that comes after another node was picked or after a newer read is dropped', async () => {
  const gw = gwReads([36000, 35696]);
  const t = await shown({ cli: true, routes: { 'GET /api/gateway/observers': gw.route } });
  const before = labels(t, 'console-access-observer');
  for (const bad of [{ status: 500, data: null }, { status: 503, data: { observers: [], spacing_ms: 3000 } }, { status: 200, data: null },
    { status: 200, data: {} }, { status: 0, data: null }, 'throw']) {
    gw.next = () => { if (bad === 'throw') throw new Error('offline'); return bad; };
    t.cliHooks.onRunning(false);
    await settle();
    assert.deepStrictEqual(labels(t, 'console-access-observer'), before, JSON.stringify(bad));
    assert.strictEqual(t.el('console-access-none').hidden, true, 'nothing said: ' + JSON.stringify(bad));
  }
  assert.strictEqual(t.cliRefreshes.length, 0, 'the box keeps its observers');
  // Two reads at once: only the newer one is drawn, whichever comes first.
  const older = deferred(), newer = deferred();
  gw.next = (i) => [older.p, newer.p][i - 7];
  t.cliHooks.onRunning(false);
  t.cliHooks.onRunning(false);
  await settle();
  newer.resolve(gwReads([35088]).route());
  await settle();
  older.resolve(gwReads([35696]).route());
  await settle();
  assert.strictEqual(labels(t, 'console-access-observer')[0][1], benchLabel('35.0'), 'the older answer is dropped');
  // A read whose answer comes after another node was picked: dropped.
  const late = deferred();
  gw.next = (i) => i === 9 ? late.p : undefined;
  t.cliHooks.onRunning(false);
  t.screen.show(HANDLE, OTHER_NODE);
  await settle();
  const other = labels(t, 'console-access-observer');
  late.resolve(gwReads([1000]).route());
  await settle();
  assert.deepStrictEqual(labels(t, 'console-access-observer'), other, 'the other node\'s observers stay');
  // A lost session.
  gw.next = () => ({ status: 401, data: null });
  t.cliHooks.onRunning(false);
  await settle();
  assert.strictEqual(t.signedOut, 1);
  // A command that ends after the screen was hidden (signed out, locked):
  // nothing is read, so nothing signs out twice.
  const reads = gwCalls(t);
  t.cliHooks.onRunning(false);
  await settle();
  assert.deepStrictEqual([gwCalls(t), t.signedOut], [reads, 1], 'hidden: nothing read');
});

test('before the node\'s observers are known, nothing is read again', async () => {
  const direct = deferred();
  const gw = gwReads([36000]);
  const t = mountCheck({ cli: true, routes: { 'GET /api/gateway/observers': gw.route, ['GET /api/console/nodes/' + NODE + '/direct-observers']: () => direct.p } });
  t.screen.show(HANDLE, NODE);
  await settle();
  t.cliHooks.onRunning(false);
  await settle();
  assert.strictEqual(gwCalls(t), 1, 'only the first read');
  direct.resolve({ status: 200, data: DIRECT });
  await settle();
  t.cliHooks.onRunning(false);
  await settle();
  assert.strictEqual(gwCalls(t), 2, 'known now');
  // A node whose first read failed has nothing to read again either.
  const u = await shown({ cli: true, routes: { 'GET /api/gateway/observers': { status: 500, data: null } } });
  u.cliHooks.onRunning(false);
  await settle();
  assert.strictEqual(gwCalls(u), 1);
  // Another node picked: who heard the last one is not used for it.
  const other = deferred();
  const v = await shown({ cli: true, routes: { 'GET /api/gateway/observers': gwReads([36000]).route,
    ['GET /api/console/nodes/' + OTHER_NODE + '/direct-observers']: () => other.p } });
  v.screen.show(HANDLE, OTHER_NODE);
  await settle();
  assert.strictEqual(gwCalls(v), 2, 'the other node\'s first read');
  v.cliHooks.onRunning(false);
  await settle();
  assert.strictEqual(gwCalls(v), 2, 'nothing read again before the other node\'s observers are known');
});

test('show: no observer that can reach it, sending turned off, a failed read, a lost session', async () => {
  let t = await shown({ routes: { ['GET /api/console/nodes/' + NODE + '/direct-observers']: { status: 200, data: { observers: [DIRECT.observers[2]] } } } });
  assert.strictEqual(t.el('console-access-none').textContent,
    'No observer that can send heard this repeater lately, directly or through a repeater in between, so the console cannot reach it.');
  assert.strictEqual(t.el('console-access-none').hidden, false);
  assert.strictEqual(t.el('console-access-pick').hidden, true);
  assert.strictEqual(t.el('console-access-go').disabled, true);
  await click(t);
  assert.strictEqual(t.checks.length, 0, 'no observer: no check');

  t = await shown({ routes: { 'GET /api/gateway/observers': { status: 404, data: { error: 'not found' } } } });
  assert.strictEqual(t.el('console-access-none').textContent, 'Sending to repeaters is not turned on in this CoreScope.');
  assert.strictEqual(t.el('console-access-go').disabled, true);
  t = await shown({ routes: { ['GET /api/console/nodes/' + NODE + '/direct-observers']: { status: 500, data: null } } });
  assert.strictEqual(t.el('console-access-none').textContent, 'Could not read the observers. Reload the page to try again.');
  t = await shown({ routes: { ['GET /api/console/nodes/' + NODE + '/direct-observers']: { status: 500, data: { observers: [] } } } });
  assert.strictEqual(t.el('console-access-none').textContent, 'Could not read the observers. Reload the page to try again.',
    'a failed answer is a failure, whatever its body');
  t = await shown({ routes: { 'GET /api/gateway/observers': { status: 200, data: null } } });
  assert.strictEqual(t.el('console-access-none').textContent, 'Could not read the observers. Reload the page to try again.');

  for (const r of ['GET /api/gateway/observers', 'GET /api/console/nodes/' + NODE + '/direct-observers']) {
    t = await shown({ routes: { [r]: { status: 401, data: { error: 'x' } } } });
    assert.strictEqual(t.signedOut, 1, r);
    assert.strictEqual(t.el('console-access').hidden, true, r);
  }
  t = mountCheck({ routes: { 'GET /api/gateway/observers': () => { throw new Error('offline'); } } });
  t.screen.show(HANDLE, NODE);
  await settle();
  assert.strictEqual(t.el('console-access-none').textContent, 'Could not read the observers. Reload the page to try again.');
});

test('outcomeText, not sent: nothing went on air, so no setperm advice and no replay hint; the wait covers a whole check', () => {
  const o = (x, every, status) => CK.outcomeText(x, status || '', every);
  const TOO = { status: 'http_429', text: 'Too many commands. Try again in 11 s.', retryAfter: 11 };
  assert.strictEqual(CK.CHECK_PACKETS, 5, 'PATH, login, list request, and a PATH and the request again');
  assert.deepStrictEqual(o(Object.assign({ outcome: 'not_sent', step: 'path' }, TOO), 60000), { text: 'Not sent: your account has ' +
    'sent too many commands for now, so CoreScope sent nothing. A check sends up to 5 packets: try again in about 5 min.', notes: [] });
  assert.deepStrictEqual(o(Object.assign({ outcome: 'not_sent', step: 'login', knownKey: true }, TOO), 60000), { text: 'Not finished: ' +
    'the PATH went out, but your account has sent too many commands for now, so CoreScope did not send the login. A check sends up ' +
    'to 5 packets: try again in about 5 min.', notes: [] }, 'no replay hint even for a key the node knows');
  assert.strictEqual(o(Object.assign({ outcome: 'not_sent', step: 'list' }, TOO), 60000).text, 'Not finished: the node logged this ' +
    'key in as admin, but your account has sent too many commands for now, so CoreScope did not send the access-list request. A ' +
    'check sends up to 5 packets: try again in about 5 min.');
  assert.strictEqual(o(Object.assign({ outcome: 'not_sent', step: 'login' }, TOO), 60000, 'removal_requested').text,
    o(Object.assign({ outcome: 'not_sent', step: 'login' }, TOO), 60000).text, 'the same after a removal request');
  // Seconds below 90; without the account's limit, no number.
  assert.match(o({ outcome: 'not_sent', step: 'path', status: 'http_429', retryAfter: 5 }, 10000).text, / try again in about 45 s\.$/);
  assert.match(o({ outcome: 'not_sent', step: 'path', status: 'http_429', retryAfter: 11 }, null).text, / try again in a few minutes\.$/);
  // A check held back names the wait left.
  assert.match(o({ outcome: 'not_sent', step: 'path', status: 'http_429', waitMs: 61000 }, 60000).text, / try again in about 61 s\.$/);
  // Another refusal: its own words.
  assert.strictEqual(o({ outcome: 'not_sent', step: 'path', status: 'http_503', text: 'The gateway queue is full. Try again shortly.' }).text,
    'Not sent: The gateway queue is full. Try again shortly.');
  assert.strictEqual(o({ outcome: 'not_sent', step: 'login', status: 'http_403', text: 'Refused.' }).text,
    'Not finished: the PATH went out, but CoreScope did not send the login: Refused.');
  assert.strictEqual(CK.verdict({ outcome: 'not_sent' }), 'no');
});

test('outcomeText, not sent by the instance\'s limit: MeshView\'s sending, not the account\'s, and only the Retry-After', () => {
  const o = (x, every) => CK.outcomeText(x, '', every);
  const INST = { status: 'http_429', text: 'Too many commands. Try again in 40 s.', retryAfter: 40, window: 'instance' };
  assert.strictEqual(o(Object.assign({ outcome: 'not_sent', step: 'path' }, INST), 60000).text,
    'Not sent: MeshView is sending too many commands for now, so CoreScope sent nothing. Try again in about 40 s.');
  assert.strictEqual(o(Object.assign({ outcome: 'not_sent', step: 'login' }, INST), 60000).text, 'Not finished: the PATH went out, but ' +
    'MeshView is sending too many commands for now, so CoreScope did not send the login. Try again in about 40 s.');
  assert.strictEqual(o(Object.assign({ outcome: 'not_sent', step: 'list' }, INST, { retryAfter: 200 }), 60000).text, 'Not finished: the ' +
    'node logged this key in as admin, but MeshView is sending too many commands for now, so CoreScope did not send the access-list ' +
    'request. Try again in about 4 min.');
  assert.strictEqual(o(Object.assign({ outcome: 'not_sent', step: 'path' }, INST, { retryAfter: null }), 60000).text,
    'Not sent: MeshView is sending too many commands for now, so CoreScope sent nothing. Try again in a few minutes.');
  assert.strictEqual(o({ outcome: 'not_sent', step: 'path', status: 'http_429', window: 'instance', waitMs: 2000 }, 60000).text,
    'Not sent: MeshView is sending too many commands for now, so CoreScope sent nothing. Try again in about 2 s.');
  // The account's own windows keep the account's words.
  for (const window of ['account', 'cli', 'flood', undefined]) {
    assert.match(o({ outcome: 'not_sent', step: 'path', status: 'http_429', retryAfter: 11, window }, 60000).text,
      /^Not sent: your account has sent too many commands for now, .* A check sends up to 5 packets: try again in about 5 min\.$/, String(window));
  }
  assert.strictEqual(CK.refusalWaitMs({ retryAfter: 40, window: 'instance' }, 60000), 40000);
  assert.strictEqual(CK.refusalWaitMs({ retryAfter: 0.5, window: 'instance' }, null), 500, 'the account\'s limit plays no part');
  for (const none of [null, undefined, 0, -3, '40']) assert.strictEqual(CK.refusalWaitMs({ retryAfter: none, window: 'instance' }, 60000), null, String(none));
  assert.strictEqual(CK.refusalWaitMs({ retryAfter: 11, window: 'account' }, 60000), CK.checkWaitMs(11, 60000));
  assert.strictEqual(CK.refusalWaitMs({ retryAfter: 11 }, 60000), CK.checkWaitMs(11, 60000));
});

test('checkWaitMs: the Retry-After for the first packet and the account\'s interval for each other one; null without the limit', () => {
  assert.strictEqual(CK.checkWaitMs(11, 60000), 251000, 'the Retry-After and four intervals');
  assert.strictEqual(CK.checkWaitMs(0.5, 60000), 240500);
  for (const none of [null, undefined, 0, -3, '11']) assert.strictEqual(CK.checkWaitMs(none, 60000), 300000, String(none));
  for (const every of [null, undefined, 0, -1, '60000', NaN]) assert.strictEqual(CK.checkWaitMs(11, every), null, String(every));
});

test('a check refused for too many commands holds the next ones until the account can send a whole check, on every node', async () => {
  const clock = { t: 1000 };
  const session = Object.assign({}, SESSION, { now: () => clock.t });
  const refused = { outcome: 'not_sent', step: 'login', status: 'http_429', retryAfter: 11, text: 'Too many commands. Try again in 11 s.' };
  const t = await shown({ session, sendEveryMs: 60000, outs: [refused, listOut()] });
  await click(t);
  assert.strictEqual(t.el('console-access-result').textContent, 'Not finished: the PATH went out, but your account has sent too many ' +
    'commands for now, so CoreScope did not send the login. A check sends up to 5 packets: try again in about 5 min.');
  assert.strictEqual(t.el('console-access').getAttribute('data-outcome'), 'not_sent');
  assert.strictEqual(t.el('console-access').getAttribute('data-verdict'), 'no');
  assert.strictEqual(t.el('console-access-notes').hidden, true);
  // A minute on: held back, the feed not even opened, the wait left named.
  clock.t += 60000;
  await click(t);
  assert.strictEqual(t.checks.length, 1, 'nothing sent');
  assert.deepStrictEqual(t.feed.log, ['acquire', 'create', 'release']);
  assert.strictEqual(t.el('console-access-result').textContent, 'Not sent: your account has sent too many commands for now, so ' +
    'CoreScope sent nothing. A check sends up to 5 packets: try again in about 4 min.');
  assert.strictEqual(t.el('console-access').getAttribute('data-state'), 'done');
  assert.strictEqual(t.el('console-access-go').disabled, false, 'the button stays: a press only says how long');
  // Another node of the page: the account's limit, so held as well.
  t.screen.show(HANDLE, OTHER_NODE);
  await settle();
  await click(t);
  assert.strictEqual(t.checks.length, 1);
  // Once the wait is over, the check runs: 11 s and four intervals in all.
  clock.t += 190999;
  await click(t);
  assert.strictEqual(t.checks.length, 1, 'held to the last ms');
  clock.t += 1;
  await click(t);
  assert.strictEqual(t.checks.length, 2);
  assert.strictEqual(t.el('console-access').getAttribute('data-outcome'), 'list');
});

test('a check refused by the instance\'s limit holds the next ones for its Retry-After only, in MeshView\'s words', async () => {
  const clock = { t: 1000 };
  const session = Object.assign({}, SESSION, { now: () => clock.t });
  const refused = { outcome: 'not_sent', step: 'path', status: 'http_429', retryAfter: 40, window: 'instance', text: 'x' };
  const t = await shown({ session, sendEveryMs: 60000, outs: [refused, listOut()] });
  await click(t);
  assert.strictEqual(t.el('console-access-result').textContent,
    'Not sent: MeshView is sending too many commands for now, so CoreScope sent nothing. Try again in about 40 s.');
  clock.t += 30000;
  await click(t);
  assert.strictEqual(t.checks.length, 1, 'held');
  assert.strictEqual(t.el('console-access-result').textContent,
    'Not sent: MeshView is sending too many commands for now, so CoreScope sent nothing. Try again in about 10 s.');
  clock.t += 9999;
  await click(t);
  assert.strictEqual(t.checks.length, 1, 'held to the last ms');
  clock.t += 1;
  await click(t);
  assert.strictEqual(t.checks.length, 2, 'no account intervals added');
  assert.strictEqual(t.el('console-access').getAttribute('data-outcome'), 'list');
});

test('no hold without the account\'s limit, or after another refusal', async () => {
  const clock = { t: 1000 };
  const session = Object.assign({}, SESSION, { now: () => clock.t });
  const too = { outcome: 'not_sent', step: 'path', status: 'http_429', retryAfter: 11, text: 'x' };
  let t = await shown({ session, outs: [too, listOut()] });
  await click(t);
  assert.match(t.el('console-access-result').textContent, / try again in a few minutes\.$/);
  await click(t);
  assert.strictEqual(t.checks.length, 2, 'the limit unknown: nothing to hold for');
  t = await shown({ session, sendEveryMs: 60000, outs: [{ outcome: 'not_sent', step: 'path', status: 'http_503', text: 'Full.' }, listOut()] });
  await click(t);
  await click(t);
  assert.strictEqual(t.checks.length, 2, 'a full queue is no account limit');
});

test('a check: the feed is held while it runs; the engine gets the key, the node, the observer and the spacing', async () => {
  const d = deferred();
  const t = await shown({ outs: [d] });
  await click(t);
  assert.deepStrictEqual(t.feed.log, ['acquire', 'create']);
  assert.strictEqual(t.el('console-access').getAttribute('data-state'), 'running');
  assert.strictEqual(t.el('console-access-go').disabled, true);
  assert.strictEqual(t.el('console-access-progress').textContent, 'Sending a PATH…');
  const s = t.sessions[0];
  assert.strictEqual(s.handle, HANDLE);
  assert.strictEqual(s.node, NODE);
  assert.strictEqual(s.api, t.api);
  assert.strictEqual(s.listen, t.feed.listen);
  for (const k of Object.keys(SESSION)) assert.strictEqual(s[k], SESSION[k], k);
  assert.deepStrictEqual(t.checks, [{ observer: CANDS()[0], spacingMs: 3000 }], 'the candidate picked, as MeshSession.candidates gives it');
  await click(t);
  assert.strictEqual(t.checks.length, 1, 'one check at a time');
  d.resolve(listOut());
  await settle();
  assert.deepStrictEqual(t.feed.log, ['acquire', 'create', 'release']);
  assert.strictEqual(t.el('console-access').getAttribute('data-state'), 'done');
  assert.strictEqual(t.el('console-access-progress').textContent, '');
  assert.strictEqual(t.el('console-access-go').disabled, false);
  assert.strictEqual(t.el('console-access-result').textContent, 'Enrolled: the node\'s access list shows this key as admin.');
  assert.strictEqual(t.el('console-access-result').hidden, false);
  assert.strictEqual(t.el('console-access').getAttribute('data-outcome'), 'list');
  assert.strictEqual(t.el('console-access').getAttribute('data-verdict'), 'ok');
  assert.deepStrictEqual(t.el('console-access-rows').children.map((li) => [entryText(li), li.attrs['data-who'], li.attrs['data-flag'], li.attrs['data-new']]), [
    ['111111111111 · admin · your admin key · new since the last list', 'own', 'no', 'yes'],
    ['222222222222 · read-only · MeshView\'s telemetry key', 'telemetry', 'no', 'no'],
  ]);
  assert.strictEqual(t.el('console-access-rows').hidden, false);
  assert.strictEqual(t.el('console-access-notes').hidden, true);
  assert.deepStrictEqual(t.enrolled, [NODE], 'the key screen hears it enrolled');
});

test('a check again: the last result is cleared first; already enrolled tells the key screen nothing; notes shown', async () => {
  const flagged = { prefix: '333333333333', perms: 3, who: 'unknown', isNew: true, flag: true, status: '', backAfterRemoval: false };
  const t = await shown({ outs: [listOut({ enrolledNow: false }), listOut({ enrolledNow: false, enrolled: false, blocked: true,
    coOwners: true, rows: listOut().rows.concat([flagged]) })] });
  await click(t);
  assert.deepStrictEqual(t.enrolled, []);
  assert.strictEqual(t.el('console-access-result').textContent, 'Still enrolled: the node\'s access list shows this key as admin.');
  await click(t);
  assert.strictEqual(t.el('console-access').getAttribute('data-verdict'), 'check');
  assert.match(t.el('console-access-result').textContent, /^Not counted as enrolled/);
  assert.deepStrictEqual(t.el('console-access-notes').children.map((p) => p.textContent),
    ['Another account also owns this node. Its admin keys show here as keys you do not know.']);
  assert.strictEqual(t.el('console-access-notes').hidden, false);
  assert.deepStrictEqual(t.el('console-access-rows').children[2].attrs, { 'data-who': 'unknown', 'data-flag': 'yes', 'data-new': 'yes' });

  const slow = deferred();
  t.outs.push(slow);
  await click(t);
  assert.strictEqual(t.el('console-access-result').hidden, true, 'cleared while the next check runs');
  assert.strictEqual(t.el('console-access-rows').hidden, true);
  assert.strictEqual(t.el('console-access-notes').hidden, true);
  slow.resolve({ outcome: 'busy' });
  await settle();
});

test('the account\'s first list of the node: the rows say there was no earlier list, and the result asks for a check again', async () => {
  const flagged = { prefix: '333333333333', perms: 3, who: 'unknown', isNew: true, flag: true, status: '', backAfterRemoval: false };
  const t = await shown({ outs: [listOut({ enrolledNow: false, enrolled: false, blocked: true, firstList: true,
    rows: listOut().rows.concat([flagged]) })] });
  await click(t);
  assert.strictEqual(t.el('console-access-result').textContent, FIRST_LIST);
  assert.strictEqual(t.el('console-access').getAttribute('data-verdict'), 'check');
  assert.deepStrictEqual(t.el('console-access-rows').children.map((li) => entryText(li)), [
    '111111111111 · admin · your admin key · new: no earlier list',
    '222222222222 · read-only · MeshView\'s telemetry key',
    '333333333333 · admin · no key you know · new: no earlier list · Check this: no key you know explains this admin entry',
  ]);
  assert.deepStrictEqual(t.enrolled, [], 'not enrolled');
});

test('outcomes: not admin, no login, no list, busy, an error with an unmatched list; nothing more for the key screen', async () => {
  const explainErr = { outcome: 'error', step: 'explain', text: 'CoreScope could not match the list (HTTP 500).', status: 500,
    rows: [{ prefix: '111111111111', perms: 3, who: 'own', isNew: true, flag: false }, { prefix: '444444444444', perms: 3, who: 'unknown', isNew: true, flag: true }] };
  const t = await shown({ outs: [{ outcome: 'not_admin', login: {} }, { outcome: 'no_login', text: 'No answer.', knownKey: true },
    { outcome: 'no_list', text: 'No answer.' }, { outcome: 'busy' }, explainErr] });
  const seen = [];
  for (let i = 0; i < 5; i++) {
    await click(t);
    seen.push([t.el('console-access').getAttribute('data-outcome'), t.el('console-access-result').textContent.slice(0, 28),
      t.el('console-access-rows').children.length, t.el('console-access-rows').hidden, t.el('console-access').getAttribute('data-verdict'),
      t.el('console-access-notes').hidden ? 0 : t.el('console-access-notes').children.length]);
  }
  assert.deepStrictEqual(seen, [
    ['not_admin', 'Not admin, or not heard. The', 0, true, 'no', 0],
    ['no_login', 'Not admin, or not heard. No ', 0, true, 'no', 1], // the replay hint
    ['no_list', 'The node logged this key in ', 0, true, 'no', 0],
    ['busy', 'Another tab of this browser ', 0, true, 'no', 0],
    ['error', 'The check stopped: CoreScope', 2, false, 'no', 0],
  ]);
  assert.deepStrictEqual(t.el('console-access-rows').children.map((li) => [entryText(li), li.attrs['data-who'], li.attrs['data-flag'], li.attrs['data-new']]), [
    ['111111111111 · admin · your admin key', 'own', 'no', 'no'],
    ['444444444444 · admin · not matched', 'unmatched', 'no', 'no'],
  ]);
  assert.deepStrictEqual([t.enrolled, t.locked, t.signedOut], [[], 0, 0]);
  assert.strictEqual(t.feed.released, 5);
});

test('a login answer refused for a clock behind: the outcome and its note as text; an enrolled key keeps its command box with a PATH first (Sync clock), a pending one gets none; nothing for the key screen', async () => {
  const t = await shown({ cli: true, status: 'enrolled', outs: [{ outcome: 'no_login', text: 'Sent on air.', status: 'sent', knownKey: true, clockBehind: true }] });
  await click(t);
  assert.strictEqual(t.el('console-access-result').textContent, CLOCK_BEHIND);
  assert.deepStrictEqual(t.el('console-access-notes').children.map((p) => [p.tag, p.textContent]), [['p', CLOCK_BEHIND_NOTE]]);
  assert.deepStrictEqual([t.el('console-access').getAttribute('data-outcome'), t.el('console-access').getAttribute('data-verdict')], ['no_login', 'no']);
  const shows = t.cliLog.filter((x) => x[0] === 'show');
  assert.strictEqual(shows[shows.length - 1][shows[shows.length - 1].length - 1], true, 'the box stays, a PATH first');
  assert.deepStrictEqual([t.enrolled, t.locked, t.signedOut], [[], 0, 0]);
  const u = await shown({ cli: true, status: 'pending', outs: [{ outcome: 'no_login', text: 'Sent on air.', status: 'sent', clockBehind: true }] });
  await click(u);
  assert.ok(!u.cliLog.some((x) => x[0] === 'show'), 'a pending key: no command box');
});

test('a lost session or locked keys hand over to the console and the key screen', async () => {
  let t = await shown({ outs: [{ outcome: 'signed_out' }] });
  await click(t);
  assert.strictEqual(t.signedOut, 1);
  assert.strictEqual(t.el('console-access').hidden, true);
  assert.strictEqual(t.el('console-access-result').hidden, true);
  t = await shown({ outs: [{ outcome: 'locked' }] });
  await click(t);
  assert.strictEqual(t.locked, 1);
  assert.strictEqual(t.el('console-access-result').hidden, true, 'the key screen redraws');
  assert.strictEqual(t.feed.released, 1);
});

test('no live feed: said so, no engine, nothing to release; an engine that throws: said so, the feed released', async () => {
  let t = await shown({ outs: [listOut()] });
  t.feed.fail = true;
  await click(t);
  assert.strictEqual(t.sessions.length, 0);
  assert.deepStrictEqual(t.feed.log, ['acquire']);
  assert.strictEqual(t.el('console-access-result').textContent,
    'The check stopped: Could not open CoreScope\'s live feed, which brings the answers. Try again.');
  assert.strictEqual(t.el('console-access-go').disabled, false, 'it can be tried again');
  t = await shown({ outs: [new Error('boom')] });
  await click(t);
  assert.strictEqual(t.el('console-access-result').textContent, 'The check stopped: something went wrong.');
  assert.strictEqual(t.el('console-access').getAttribute('data-outcome'), 'error');
  assert.strictEqual(t.el('console-access').getAttribute('data-state'), 'done');
  assert.deepStrictEqual(t.feed.log, ['acquire', 'create', 'release']);
});

test('a check that fails past its own catch (the feed throws on release): said so, and the button comes back', async () => {
  const t = await shown({ outs: [listOut(), listOut()] });
  t.feed.release = () => { throw new Error('gone'); };
  await click(t);
  assert.strictEqual(t.el('console-access-result').textContent, 'The check stopped: something went wrong.');
  assert.strictEqual(t.el('console-access-result').hidden, false);
  assert.strictEqual(t.el('console-access-progress').textContent, '');
  assert.strictEqual(t.el('console-access-go').disabled, false);
  await click(t);
  assert.strictEqual(t.checks.length, 2, 'not left running');
});

test('another node with the same key: nothing of the last node stays, also while its observers load', async () => {
  const slow = deferred();
  const t = await shown({ outs: [listOut({ coOwners: true })],
    routes: { ['GET /api/console/nodes/' + OTHER_NODE + '/direct-observers']: () => slow.p } });
  await click(t);
  assert.deepStrictEqual([t.el('console-access-rows').children.length, t.el('console-access-notes').children.length], [2, 1]);
  t.screen.show(HANDLE, OTHER_NODE);
  const sec = t.el('console-access');
  assert.deepStrictEqual([sec.getAttribute('data-outcome'), sec.getAttribute('data-verdict'), sec.getAttribute('data-state')], [null, null, 'idle']);
  assert.deepStrictEqual([t.el('console-access-result').textContent, t.el('console-access-result').hidden], ['', true]);
  assert.deepStrictEqual([t.el('console-access-rows').children.length, t.el('console-access-notes').children.length], [0, 0]);
  assert.strictEqual(t.el('console-access-observer').children.length, 0, 'the last node\'s observers are gone');
  assert.strictEqual(t.el('console-access-pick').hidden, true);
  assert.strictEqual(t.el('console-access-go').disabled, true);
  slow.resolve({ status: 200, data: { observers: [DIRECT.observers[0]] } });
  await settle();
  assert.deepStrictEqual(t.el('console-access-observer').children.map((o) => o.value), [BENCH.toUpperCase()]);
  assert.strictEqual(t.el('console-access-go').disabled, false);
});

test('observers, or their failure, that come for a screen that moved on are not drawn', async () => {
  const none = 'No observer that can send heard this repeater lately, directly or through a repeater in between, so the console cannot reach it.';
  const late = deferred();
  let t = mountCheck({ routes: { ['GET /api/console/nodes/' + NODE + '/direct-observers']: () => late.p,
    ['GET /api/console/nodes/' + OTHER_NODE + '/direct-observers']: { status: 200, data: { observers: [] } } } });
  t.screen.show(HANDLE, NODE);
  t.screen.show(HANDLE, OTHER_NODE);
  await settle();
  assert.strictEqual(t.el('console-access-none').textContent, none);
  late.resolve({ status: 200, data: DIRECT });
  await settle();
  assert.strictEqual(t.el('console-access-none').textContent, none);
  assert.strictEqual(t.el('console-access-observer').children.length, 0);

  const failing = deferred();
  t = mountCheck({ routes: { ['GET /api/console/nodes/' + NODE + '/direct-observers']: () => failing.p } });
  t.screen.show(HANDLE, NODE);
  t.screen.show(HANDLE, OTHER_NODE);
  await settle();
  assert.strictEqual(t.el('console-access-none').hidden, true);
  failing.reject(new Error('offline'));
  await settle();
  assert.strictEqual(t.el('console-access-none').hidden, true);
  assert.strictEqual(t.el('console-access-none').textContent, '');
});

test('a check that outlives hide: its outcome is dropped and the key screen hears nothing; a hidden screen checks nothing', async () => {
  const d = deferred();
  const t = await shown({ outs: [d, listOut()] });
  await click(t);
  t.screen.hide();
  d.resolve(listOut());
  await settle();
  assert.deepStrictEqual(t.enrolled, []);
  assert.strictEqual(t.el('console-access-result').hidden, true);
  assert.strictEqual(t.el('console-access').getAttribute('data-outcome'), null);
  assert.strictEqual(t.feed.released, 1);
  await click(t);
  assert.strictEqual(t.checks.length, 1, 'hidden: no key, no check');
  t.screen.show(HANDLE, NODE);
  await settle();
  await click(t);
  assert.strictEqual(t.checks.length, 2);
  assert.deepStrictEqual(t.enrolled, [NODE]);
});

test('a check whose screen moved on: its outcome is not shown there, its progress neither, and the button comes back', async () => {
  const d = deferred();
  const t = await shown({ outs: [d] });
  await click(t);
  const other = { account: 'acc' };
  t.screen.show(other, OTHER_NODE);
  await settle();
  assert.strictEqual(t.el('console-access-go').disabled, true, 'still running elsewhere');
  t.lastProgress('Logging in…');
  assert.strictEqual(t.el('console-access-progress').textContent, '');
  d.resolve(listOut());
  await settle();
  assert.strictEqual(t.el('console-access-result').hidden, true);
  assert.strictEqual(t.el('console-access').getAttribute('data-outcome'), null);
  assert.strictEqual(t.el('console-access').getAttribute('data-verdict'), null);
  assert.strictEqual(t.el('console-access').getAttribute('data-state'), 'idle');
  assert.deepStrictEqual(t.enrolled, [], 'nor heard by the key screen');
  assert.strictEqual(t.el('console-access-go').disabled, false);
  assert.strictEqual(t.feed.released, 1);
  t.screen.hide();
  assert.strictEqual(t.el('console-access').hidden, true);
  t.screen.show(other, OTHER_NODE);
  await settle();
  assert.strictEqual(t.el('console-access').hidden, false, 'shown again after hide, with a fresh load');
  assert.strictEqual(t.api.calls.filter((c) => c.path.endsWith('/direct-observers')).length, 3);
});

// --- the live feed ---

function fakeSockets() {
  const made = [];
  class FakeSocket {
    constructor(url) { this.url = url; this.closed = 0; made.push(this); }
    close() { this.closed++; }
    open() { this.onopen(); }
    msg(data) { this.onmessage({ data }); }
  }
  return { made, FakeSocket };
}

function fakeTimers() {
  const t = { pending: new Map(), seq: 0, cleared: [] };
  t.set = (fn, ms) => { const id = ++t.seq; t.pending.set(id, { fn, ms }); return id; };
  t.clear = (id) => { t.cleared.push(id); t.pending.delete(id); };
  t.fire = () => { const all = Array.from(t.pending.values()); t.pending.clear(); all.forEach((x) => x.fn()); };
  return t;
}

test('createFeed: one socket for every holder, JSON messages to every listener, closed when the last one lets go', async () => {
  const S = fakeSockets(), T = fakeTimers();
  const feed = CON.createFeed({ WebSocket: S.FakeSocket, url: 'ws://h/ws', setTimeout: T.set, clearTimeout: T.clear });
  const a = feed.acquire(), b = feed.acquire();
  assert.strictEqual(S.made.length, 1);
  assert.strictEqual(S.made[0].url, 'ws://h/ws');
  assert.strictEqual(Array.from(T.pending.values())[0].ms, 10000, 'the open waits 10 s');
  S.made[0].open();
  await Promise.all([a, b]);
  assert.strictEqual(T.pending.size, 0, 'the open timer is cleared');
  await feed.acquire();
  assert.strictEqual(S.made.length, 1, 'an open feed is reused');
  const got = [], got2 = [];
  const off = feed.listen((m) => { got.push(m); throw new Error('a bad listener'); });
  feed.listen((m) => got2.push(m));
  const s = S.made[0];
  s.msg('{"type":"heartbeat"}');
  s.msg('not json');
  s.msg('7');
  s.msg(new Uint8Array(2));
  s.msg('{"type":"packet","data":{"hash":"h1"}}');
  assert.deepStrictEqual(got, [{ type: 'packet', data: { hash: 'h1' } }]);
  assert.deepStrictEqual(got2, got, 'one listener that throws does not starve the next');
  off();
  s.msg('{"type":"downlink_result"}');
  assert.strictEqual(got.length, 1);
  assert.strictEqual(got2.length, 2);
  feed.release();
  feed.release();
  assert.strictEqual(s.closed, 0, 'one holder left');
  feed.release();
  assert.strictEqual(s.closed, 1);
  feed.release();
  s.msg('{"type":"late"}');
  assert.strictEqual(got2.length, 2, 'a closed socket\'s messages are dropped');
  const c = feed.acquire();
  assert.strictEqual(S.made.length, 2, 'the next holder opens a new one');
  S.made[1].open();
  await c;
  assert.strictEqual(S.made[1].closed, 0, 'the extra release before does not close it under its holder');
});

test('createFeed: a socket that does not open in time, fails or closes; the next acquire tries again', async () => {
  const S = fakeSockets(), T = fakeTimers();
  const feed = CON.createFeed({ WebSocket: S.FakeSocket, url: 'ws://h/ws', setTimeout: T.set, clearTimeout: T.clear, openMs: 50 });
  let p = feed.acquire();
  assert.strictEqual(Array.from(T.pending.values())[0].ms, 50);
  T.fire();
  await assert.rejects(p, /did not open/);
  assert.strictEqual(S.made[0].closed, 1);
  S.made[0].onopen();
  p = feed.acquire();
  assert.strictEqual(S.made.length, 2);
  S.made[1].onerror();
  await assert.rejects(p, /did not open/);
  p = feed.acquire();
  S.made[2].onclose();
  await assert.rejects(p, /did not open/);
  p = feed.acquire();
  S.made[3].open();
  await p;
  S.made[3].onclose(); // the server ended it
  p = feed.acquire();
  assert.strictEqual(S.made.length, 5, 'a closed feed is opened again');
  S.made[4].open();
  await p;
  feed.release();
  assert.strictEqual(S.made[4].closed, 0, 'the holder from before the close still counts');
  feed.release();
  assert.strictEqual(S.made[4].closed, 1);
});

test('createFeed: an open socket that closes tells every listener of the gap; one that never opened does not', async () => {
  const S = fakeSockets(), T = fakeTimers();
  const feed = CON.createFeed({ WebSocket: S.FakeSocket, url: 'ws://h/ws', setTimeout: T.set, clearTimeout: T.clear });
  const got = [];
  feed.listen((m) => got.push(m));
  let p = feed.acquire();
  S.made[0].onclose();
  await assert.rejects(p, /did not open/);
  assert.deepStrictEqual(got, [], 'a socket that never opened lost nothing');
  p = feed.acquire();
  S.made[1].open();
  await p;
  S.made[1].onclose(); // the server restarted
  assert.deepStrictEqual(got, [{ type: MS.FEED_GAP }], 'what came until the next open is lost: a waiting step says it does not know');
  S.made[1].onclose();
  assert.strictEqual(got.length, 1, 'once');
  feed.release();
});

test('createFeed: holders that let go while it opens leave it closed', async () => {
  const S = fakeSockets(), T = fakeTimers();
  const feed = CON.createFeed({ WebSocket: S.FakeSocket, url: 'ws://h/ws', setTimeout: T.set, clearTimeout: T.clear });
  const p = feed.acquire();
  feed.release();
  S.made[0].open();
  await p;
  assert.strictEqual(S.made[0].closed, 1);
});

// --- the console's API helper ---

function apiWin(res, opts) {
  const w = {
    seen: [], timers: [], cleared: [],
    setTimeout(fn, ms) { w.timers.push({ fn, ms }); return w.timers.length; },
    clearTimeout(id) { w.cleared.push(id); },
    fetch: async (url, o) => {
      w.seen.push({ url, o });
      if (opts && opts.hang) return new Promise((resolve, reject) => { o.signal.addEventListener('abort', () => reject(new Error('aborted'))); });
      if (opts && opts.fail) throw new Error('offline');
      return res;
    },
  };
  if (!opts || !opts.noAbort) w.AbortController = AbortController;
  return w;
}

test('api: the status, the JSON body and Retry-After; a timeout aborts a request that hangs, and its timer goes', async () => {
  const res = { status: 429, headers: new Map([['Retry-After', '12']]), json: async () => ({ error: 'slow down' }) };
  let w = apiWin(res);
  assert.deepStrictEqual(await CON.api(w, 'POST', '/api/gateway/tx', { tx: 'aa' }), { status: 429, data: { error: 'slow down' }, retryAfter: '12' });
  assert.strictEqual(w.seen[0].o.signal, undefined, 'no timeout: no signal');
  assert.strictEqual(w.timers.length, 0);
  w = apiWin({ status: 204, headers: new Map(), json: async () => { throw new SyntaxError('empty'); } });
  assert.deepStrictEqual(await CON.api(w, 'POST', '/api/console/sign-out'), { status: 204, data: null, retryAfter: undefined });
  w = apiWin(res);
  await CON.api(w, 'POST', '/api/gateway/tx', {}, 13000);
  assert.strictEqual(w.timers[0].ms, 13000);
  assert.deepStrictEqual(w.cleared, [1], 'the timer is cleared after the answer');
  w = apiWin(res, { hang: true });
  const p = CON.api(w, 'POST', '/api/gateway/tx', {}, 13000);
  await settle();
  w.timers[0].fn();
  await assert.rejects(p, /aborted/);
  assert.deepStrictEqual(w.cleared, [1]);
  w = apiWin(res, { fail: true });
  await assert.rejects(CON.api(w, 'GET', '/x', undefined, 5), /offline/);
  assert.deepStrictEqual(w.cleared, [1], 'cleared after a failure too');
  w = apiWin(res, { noAbort: true });
  await CON.api(w, 'GET', '/x', undefined, 5);
  assert.strictEqual(w.timers.length, 0, 'no AbortController: no timer');
});

test('the command box: after a list (a blocked one too) with the check\'s key, node, observers, spacing and observer; suspended while a check runs', async () => {
  const t = await shown({ cli: true, outs: [listOut(), listOut({ blocked: true, enrolled: true, enrolledNow: false })] });
  assert.deepStrictEqual(t.cliLog, [['hide']], 'a fresh screen clears the box');
  t.el('console-access-observer').value = FAR;
  await click(t);
  const cands = MS.candidates(GW.observers, DIRECT.observers).filter((c) => c.id.toLowerCase() !== NODE);
  // The check's PATH just went out: the next command sends none.
  assert.deepStrictEqual(t.cliLog.slice(1), [['suspend'], ['show', HANDLE, NODE, cands, 3000, FAR, false]]);
  await click(t);
  assert.deepStrictEqual(t.cliLog.slice(3), [['suspend'], ['show', HANDLE, NODE, cands, 3000, FAR, false]]);
});

const CANDS = () => MS.candidates(GW.observers, DIRECT.observers).filter((c) => c.id.toLowerCase() !== NODE);

test('an enrolled key: the command box shows once the observers are in, with no check and a PATH first; other keys wait for a check', async () => {
  const cands = CANDS();
  const t = await shown({ cli: true, status: 'enrolled' });
  assert.deepStrictEqual(t.cliLog, [['hide'], ['show', HANDLE, NODE, cands, 3000, cands[0].id, true]]);
  assert.deepStrictEqual([t.checks.length, t.sessions.length], [0, 0], 'nothing sent, no session');
  for (const status of ['pending', 'removal_requested', '', undefined]) {
    const o = await shown({ cli: true, status });
    assert.deepStrictEqual(o.cliLog, [['hide']], String(status) + ': a check first');
  }
  const none = await shown({ cli: true, status: 'enrolled',
    routes: { ['GET /api/console/nodes/' + NODE + '/direct-observers']: { status: 200, data: { observers: [] } } } });
  assert.deepStrictEqual(none.cliLog, [['hide']], 'no observer reaches the node: no box');
  const failed = await shown({ cli: true, status: 'enrolled', routes: { 'GET /api/gateway/observers': { status: 500, data: null } } });
  assert.deepStrictEqual(failed.cliLog, [['hide']], 'observers not read: no box');
});

test('an enrolled key keeps its box after a check without a list, with a PATH first, but not after not admin', async () => {
  const cands = CANDS();
  const t = await shown({ cli: true, status: 'enrolled', outs: [
    { outcome: 'no_list', short: true, text: 'x' }, { outcome: 'busy' }, { outcome: 'not_sent', step: 'list', short: true, status: 'http_503', text: 'x' },
    { outcome: 'not_admin', login: { isAdmin: false } }, listOut({ enrolledNow: false }),
  ] });
  const at = cands[0].id;
  const again = ['show', HANDLE, NODE, cands, 3000, at, true];
  for (let i = 0; i < 5; i++) await click(t);
  assert.deepStrictEqual(t.cliLog.slice(2), [
    ['suspend'], again, ['suspend'], again, ['suspend'], again,
    ['suspend'],
    ['suspend'], ['show', HANDLE, NODE, cands, 3000, at, false],
  ]);
});

test('a check without a login that read no list makes the next one full, until a list comes; another node starts short', async () => {
  const t = await shown({ cli: true, status: 'enrolled', outs: [
    { outcome: 'no_list', short: true, text: 'x' }, { outcome: 'no_login', text: 'y' }, listOut({ enrolledNow: false }), listOut({ enrolledNow: false }),
    { outcome: 'no_list', short: true, text: 'x' }, { outcome: 'not_sent', step: 'list', short: true, status: 'http_503', text: 'z' },
  ] });
  for (let i = 0; i < 5; i++) await click(t);
  assert.deepStrictEqual(t.full, [false, true, true, false, false]);
  t.screen.show(HANDLE, OTHER_NODE, 'enrolled');
  await settle();
  await click(t);
  assert.deepStrictEqual(t.full.slice(5), [false], 'a new node: short again');
  // No list after a login (a pending key): the login said admin, so once the
  // key reads enrolled the next check skips it.
  const u = await shown({ cli: true, status: 'pending', outs: [{ outcome: 'no_list', text: 'x' }, listOut({ enrolledNow: false })] });
  await click(u);
  u.screen.show(HANDLE, NODE, 'enrolled');
  await click(u);
  assert.deepStrictEqual(u.full, [false, false]);
});

test('outcomeText: a check without a login that read no list, or whose list request CoreScope refused', () => {
  assert.strictEqual(CK.outcomeText({ outcome: 'no_list', short: true, text: 'Sent on air, but no answer was heard within 20 s.' }).text,
    'No access list came: Sent on air, but no answer was heard within 20 s. This key is enrolled, so the check asked for the list without ' +
    'logging in: the node did not hear it, its answer was lost, or this key is no longer admin. Check again: the next check also logs in, ' +
    'which tells them apart. A node whose list has 24 entries or more cannot send it in one packet.');
  assert.match(CK.outcomeText({ outcome: 'no_list', text: 'x' }).text, /^The node logged this key in as admin but sent no access list: x /);
  // Asked for twice (the request went on air both times): said so here too.
  assert.match(CK.outcomeText({ outcome: 'no_list', short: true, status: 'sent', text: 'x' }).text,
    /^No access list came, though the console asked for it twice: x This key is enrolled, so the check asked for the list without logging in:/);
  assert.match(CK.outcomeText({ outcome: 'no_list', short: true, status: 'dropped', text: 'x' }).text, /^No access list came: x This key/);
  assert.strictEqual(CK.outcomeText({ outcome: 'not_sent', step: 'list', short: true, status: 'http_503', text: 'Busy.' }).text,
    'Not finished: the PATH went out, but CoreScope did not send the access-list request: Busy.');
  assert.strictEqual(CK.outcomeText({ outcome: 'not_sent', step: 'list', short: true, status: 'http_429', retryAfter: 30 }, '', 60000).text,
    'Not finished: the PATH went out, but your account has sent too many commands for now, so CoreScope did not send the access-list ' +
    'request. A check sends up to 5 packets: try again in about 5 min.');
  assert.match(CK.outcomeText({ outcome: 'not_sent', step: 'list', status: 'http_503', text: 'Busy.' }).text,
    /^Not finished: the node logged this key in as admin, but /, 'with a login: as before');
  assert.strictEqual(CK.verdict({ outcome: 'no_list', short: true }), 'no');
});

test('the command box: not shown after any other outcome; it goes with the screen and with another node', async () => {
  const t = await shown({ cli: true, outs: [
    { outcome: 'not_admin', login: { isAdmin: false } }, { outcome: 'no_list', text: 'x' }, { outcome: 'busy' },
    { outcome: 'error', step: 'explain', text: 'x', rows: [] },
  ] });
  for (let i = 0; i < 4; i++) await click(t);
  assert.deepStrictEqual(t.cliLog, [['hide'], ['suspend'], ['suspend'], ['suspend'], ['suspend']]);
  t.screen.show(HANDLE, OTHER_NODE);
  await settle();
  assert.deepStrictEqual(t.cliLog.slice(5), [['hide']]);
  t.screen.hide();
  assert.deepStrictEqual(t.cliLog.slice(6), [['hide']]);
  const n = await shown({ outs: [listOut()] });
  await click(n);
  assert.strictEqual(n.el('console-access-result').hidden, false, 'no command box: checks still work');
});

test('a running command holds the check; its lost session and locked keys go through the screen', async () => {
  const t = await shown({ cli: true, outs: [listOut()] });
  assert.strictEqual(t.el('console-access-go').disabled, false);
  t.cliHooks.onRunning(true);
  assert.strictEqual(t.el('console-access-go').disabled, true);
  await click(t);
  assert.strictEqual(t.checks.length, 0, 'no check while a command runs');
  t.cliHooks.onRunning(false);
  assert.strictEqual(t.el('console-access-go').disabled, false);
  await click(t);
  assert.strictEqual(t.checks.length, 1);
  t.cliHooks.onLocked();
  assert.strictEqual(t.locked, 1);
  t.cliHooks.onSignedOut();
  assert.strictEqual(t.signedOut, 1);
  assert.strictEqual(t.el('console-access').hidden, true, 'signed out: the screen goes');
  assert.deepStrictEqual(t.cliLog.slice(-1), [['hide']]);
});

// --- removing keys ---

const STRANGER_ROW = { prefix: '333333333333', perms: 3, admin: true, who: 'unknown', isNew: true, flag: true, blocks: true, status: '', backAfterRemoval: false };
const buttons = (t) => t.el('console-access-rows').children.map((li) => (li.children[1] ? [li.children[1].getAttribute('data-offer'), li.children[1].disabled] : null));

test('outcomeText after a removal request: no admin is what the removal should bring', () => {
  const after = 'Once the removal command ran, that is what this key gets. Your own client\'s access list confirms the removal.';
  assert.strictEqual(CK.outcomeText({ outcome: 'not_admin' }, 'removal_requested').text,
    'Not admin, or not heard. The node logged this key in without admin. ' + after);
  assert.strictEqual(CK.outcomeText({ outcome: 'no_login', text: 'x' }, 'removal_requested').text, 'Not admin, or not heard. No login answer came: x ' + after);
  for (const status of ['enrolled', 'pending', '', undefined]) {
    assert.match(CK.outcomeText({ outcome: 'not_admin' }, status).text, /Check that the setperm command ran on the node/, String(status));
  }
});

test('removal buttons: one per entry the removal offers, in a matched list only; a click asks with the key, node, entry, list and spacing', async () => {
  const rows = listOut().rows.concat([STRANGER_ROW]);
  const t = await shown({ cli: true, remove: true, outs: [listOut({ rows }), { outcome: 'error', step: 'explain', text: 'x', rows }] });
  assert.deepStrictEqual(t.removeLog, [['hide']], 'a fresh screen closes the confirmation');
  await click(t);
  assert.deepStrictEqual(t.removeLog.slice(1), [['hide'], ['offer', '111111111111', rows], ['offer', '222222222222', rows], ['offer', '333333333333', rows]]);
  assert.deepStrictEqual(buttons(t), [['request', false], null, ['remove', false]]);
  const b = t.el('console-access-rows').children[2].children[1];
  assert.deepStrictEqual([b.tag, b.type, b.textContent, b.className, b.getAttribute('data-testid'), b.getAttribute('aria-label')],
    ['button', 'button', 'Remove…', 'console-button console-access-remove', 'console-access-remove', 'Remove 333333333333']);
  assert.strictEqual(t.el('console-access-rows').children[0].children[1].getAttribute('aria-label'),
    'Request the removal of your admin key 111111111111');
  assert.deepStrictEqual(t.el('console-access-rows').children.map((li) => li.children[0].className), Array(3).fill('console-access-entry'));
  t.removeLog.length = 0;
  b.fire('click');
  assert.deepStrictEqual(t.removeLog, [['ask', HANDLE, NODE, STRANGER_ROW, rows, 3000]]);
  await click(t);
  assert.deepStrictEqual(buttons(t), [null, null, null], 'an unmatched list offers nothing');
  assert.deepStrictEqual(t.removeLog.slice(1), [['hide']], 'and asks nothing');
});

test('an entry as chips and lines: the prefix, a role chip, who, a "new" chip and the mark, each a part of its own', async () => {
  const rows = listOut().rows.concat([STRANGER_ROW]);
  const t = await shown({ outs: [listOut({ rows })] });
  await click(t);
  const parts = t.el('console-access-rows').children.map((li) => li.children[0].children.map((c) => [c.tag, c.className, c.textContent]));
  assert.deepStrictEqual(parts[2], [
    ['span', 'console-access-part console-access-prefix', '333333333333'],
    ['span', 'console-access-part console-access-role console-chip', 'admin'],
    ['span', 'console-access-part console-access-who', 'no key you know'],
    ['span', 'console-access-part console-access-new console-chip', 'new since the last list'],
    ['span', 'console-access-part console-access-flag', 'Check this: no key you know explains this admin entry'],
  ]);
  assert.deepStrictEqual(parts[1].map((x) => x[2]), ['222222222222', 'read-only', 'MeshView\'s telemetry key']);
  assert.strictEqual(t.el('console-access-rows').children[0].children[0].tag, 'div');
});

test('the line above the list: which observer a removal goes through, a way to its picker, and again when it changes; not for this key\'s own request', async () => {
  const rows = listOut().rows.concat([STRANGER_ROW]);
  const bench = { id: 'AA', name: 'Bench', snr: 7.5, leftMs: 36000 };
  const running = deferred();
  const t = await shown({ cli: true, remove: true, outs: [listOut({ rows }), running, listOut(), { outcome: 'error', step: 'explain', text: 'x', rows }] });
  t.cliObserver = bench;
  const via = () => [t.el('console-access-via').hidden, t.el('console-access-via-text').textContent, t.el('console-access-via-go').hidden];
  assert.strictEqual(t.el('console-access-via').hidden, true, 'no list yet');
  await click(t);
  assert.deepStrictEqual(buttons(t).filter(Boolean).map((x) => x[0]).sort(), ['remove', 'request'], 'one removal and this key\'s own request');
  assert.deepStrictEqual(via(), [false, 'Removals go through ' + MS.observerLabel(bench) + ', the observer for commands.', false]);
  const hint = () => [t.el('console-access-via-hint').hidden, t.el('console-access-via-hint').textContent];
  assert.deepStrictEqual(hint(), [true, ''], 'airtime left: no warning');
  // The command line's observer spent its airtime: the warning stands under
  // the line, as by Send, since the removal goes out through it,
  // and goes when it has airtime again.
  const spent = { id: 'AA', name: 'Bench', snr: 7.5, leftMs: 0 };
  t.cliObserver = spent;
  t.cliObserverFns.forEach((fn) => fn());
  assert.deepStrictEqual(hint(), [false, MS.airtimeHint(spent)]);
  assert.match(MS.airtimeHint(spent), /^Bench had less than a second of airtime left/);
  t.cliObserver = bench;
  t.cliObserverFns.forEach((fn) => fn());
  assert.deepStrictEqual(hint(), [true, '']);
  t.cliObserver = spent;
  t.cliObserverFns.forEach((fn) => fn());
  // A new check clears the list, and the line goes with it while it runs.
  await click(t);
  assert.deepStrictEqual([t.el('console-access-rows').children.length, t.el('console-access-via').hidden], [0, true], 'while a check runs');
  assert.deepStrictEqual(hint(), [true, ''], 'the warning goes with the line');
  running.resolve(listOut({ rows }));
  await settle();
  assert.strictEqual(t.el('console-access-via').hidden, false, 'its list offers removals again');
  assert.deepStrictEqual(hint(), [false, MS.airtimeHint(spent)], 'and its warning');
  t.cliObserver = bench;
  t.cliObserverFns.forEach((fn) => fn());
  t.el('console-access-via-go').fire('click');
  assert.strictEqual(t.picked, 1, 'to the command line\'s picker');
  // The box's observer changes: the line follows.
  t.cliObserver = null;
  t.cliObserverFns.forEach((fn) => fn());
  assert.deepStrictEqual(via(), [false, 'No observer passes CLI replies on, so a removal cannot be sent now.', true]);
  assert.deepStrictEqual(hint(), [true, ''], 'no observer: no warning');
  t.cliObserver = spent;
  // Only the request for this key's own removal: no line. The request
  // sends nothing from here, so it goes through no observer.
  await click(t);
  assert.deepStrictEqual(buttons(t), [['request', false], null]);
  assert.strictEqual(t.el('console-access-via').hidden, true, 'a request sends nothing through the observer');
  assert.deepStrictEqual(hint(), [true, ''], 'nor warns about it');
  t.cliObserver = bench;
  await click(t);
  assert.strictEqual(t.el('console-access-via').hidden, true, 'an unmatched list offers nothing');
  // Without the removal, or without a way to the picker: no line, or no button.
  const n = await shown({ cli: true, outs: [listOut({ rows })] });
  n.cliObserver = bench;
  await click(n);
  assert.strictEqual(n.el('console-access-via').hidden, true, 'no remove.js');
  const p = await shown({ cli: true, remove: true, pick: false, outs: [listOut({ rows })] });
  p.cliObserver = bench;
  await click(p);
  assert.deepStrictEqual([p.el('console-access-via').hidden, p.el('console-access-via-go').hidden], [false, true]);
});

test('onMarked: the marked entries of a matched list, 0 when the list goes, the screen hides or the list is unmatched', async () => {
  const rows = listOut().rows.concat([STRANGER_ROW, Object.assign({}, STRANGER_ROW, { prefix: '444444444444' })]);
  const t = await shown({ outs: [listOut({ rows }), { outcome: 'error', step: 'explain', text: 'x', rows }, listOut({ rows })] });
  assert.deepStrictEqual(t.marked, [0], 'a fresh screen');
  await click(t);
  assert.deepStrictEqual(t.marked.slice(-1), [2]);
  await click(t);
  assert.deepStrictEqual(t.marked.slice(-1), [0], 'unmatched: nothing marked');
  await click(t);
  t.screen.hide();
  assert.deepStrictEqual(t.marked.slice(-2), [2, 0]);
  // Without onMarked the screen works as before.
  const n = await shown({ marked: false, outs: [listOut({ rows })] });
  await click(n);
  assert.strictEqual(n.el('console-access-rows').children.length, 4);
});

test('one thing at a time: a removal holds the check, the command box and the buttons; a command holds the removal', async () => {
  const rows = listOut().rows.concat([STRANGER_ROW]);
  const t = await shown({ cli: true, remove: true, outs: [listOut({ rows }), listOut({ rows })] });
  await click(t);
  t.removeLog.length = 0;
  t.removeHooks.onRunning(true);
  assert.deepStrictEqual([t.el('console-access-go').disabled, buttons(t)], [true, [['request', true], null, ['remove', true]]]);
  assert.deepStrictEqual(t.cliLog.slice(-1), [['hold', true]]);
  t.el('console-access-rows').children[2].children[1].fire('click');
  await click(t);
  assert.deepStrictEqual([t.removeLog, t.checks.length], [[], 1], 'no other removal and no check meanwhile');
  t.removeHooks.onRunning(false);
  assert.deepStrictEqual([t.el('console-access-go').disabled, buttons(t)], [false, [['request', false], null, ['remove', false]]]);
  assert.deepStrictEqual(t.cliLog.slice(-1), [['hold', false]]);
  t.cliHooks.onRunning(true);
  assert.deepStrictEqual([t.removeLog, buttons(t)], [[['hold', true]], [['request', true], null, ['remove', true]]]);
  t.cliHooks.onRunning(false);
  assert.deepStrictEqual(t.removeLog.slice(-1), [['hold', false]]);
  t.el('console-access-rows').children[2].children[1].fire('click');
  assert.deepStrictEqual(t.removeLog.slice(-1)[0][0], 'ask');
  await click(t);
  assert.deepStrictEqual(t.removeLog.slice(-4, -3), [['hide']], 'a new check closes the confirmation');
  const stale = t.el('console-access-rows').children[2].children[1];
  t.screen.show(HANDLE, OTHER_NODE);
  t.screen.hide();
  assert.deepStrictEqual(t.removeLog.slice(-2), [['hide'], ['hide']], 'another node, and hiding, close it too');
  stale.fire('click');
  assert.deepStrictEqual(t.removeLog.slice(-1), [['hide']], 'a button of a hidden screen asks nothing');
  assert.strictEqual(t.removeHooks.observer(), BOX_OBSERVER, 'it goes through the command box\'s observer');
});

test('the move: through this screen\'s observer and spacing; it holds the rest and is held by them; another node or hiding closes it', async () => {
  const t = await shown({ cli: true, remove: true, move: true, outs: [listOut()] });
  assert.strictEqual(t.moveHooks.observer().id, BENCH.toUpperCase(), 'the observer chosen for the check, as the gateway names it');
  assert.strictEqual(t.moveHooks.spacingMs(), 3000);
  t.el('console-access-observer').value = FAR;
  assert.strictEqual(t.moveHooks.observer().id, FAR);
  t.screen.move('the move\'s args');
  assert.deepStrictEqual(t.moveLog.filter((l) => l[0] === 'open'), [['open', 'the move\'s args']]);
  t.moveLog.length = 0;
  t.moveHooks.onRunning(true);
  assert.strictEqual(t.el('console-access-go').disabled, true, 'no check while it moves');
  assert.deepStrictEqual([t.cliLog.slice(-1), t.removeLog.slice(-1)], [[['hold', true]], [['hold', true]]]);
  t.screen.move('again');
  assert.deepStrictEqual(t.moveLog.filter((l) => l[0] === 'open'), [], 'one thing at a time');
  t.moveHooks.onRunning(false);
  assert.strictEqual(t.el('console-access-go').disabled, false);
  assert.deepStrictEqual([t.cliLog.slice(-1), t.removeLog.slice(-1)], [[['hold', false]], [['hold', false]]]);
  t.moveLog.length = 0;
  t.cliHooks.onRunning(true);
  assert.deepStrictEqual(t.moveLog.slice(-1), [['hold', true]], 'a command holds the move');
  t.cliHooks.onRunning(false);
  t.removeHooks.onRunning(true);
  assert.deepStrictEqual(t.moveLog.slice(-1), [['hold', true]], 'so does a removal');
  t.removeHooks.onRunning(false);
  assert.deepStrictEqual(t.moveLog.slice(-1), [['hold', false]]);
  await click(t);
  t.moveLog.length = 0;
  t.screen.show(HANDLE, OTHER_NODE);
  t.screen.hide();
  assert.deepStrictEqual(t.moveLog.filter((l) => l[0] === 'hide'), [['hide'], ['hide']]);
  t.moveHooks.onSignedOut();
  assert.strictEqual(t.signedOut, 1);
  t.moveHooks.onLocked();
  assert.strictEqual(t.locked, 1);
  const none = await shown({});
  assert.strictEqual(none.screen.move, null, 'without move.js, no move');
});

test('a removal\'s new list is drawn as a check\'s, its enrolment passed on; with no list, the old one goes', async () => {
  const rows = listOut().rows.concat([STRANGER_ROW]);
  const t = await shown({ cli: true, remove: true, outs: [listOut({ rows, blocked: true, enrolled: false, enrolledNow: false })] });
  await click(t);
  assert.strictEqual(t.el('console-access').getAttribute('data-verdict'), 'check');
  t.removeHooks.onList(listOut({ login: null, enrolledNow: true }));
  assert.strictEqual(t.el('console-access-result').textContent, 'Enrolled: the node\'s access list shows this key as admin.');
  assert.deepStrictEqual([t.el('console-access').getAttribute('data-verdict'), t.el('console-access-rows').children.length, t.enrolled], ['ok', 2, [NODE]]);
  assert.deepStrictEqual(buttons(t), [['request', false], null]);
  t.removeHooks.onList(listOut({ login: null, enrolledNow: false, enrolled: true }));
  assert.deepStrictEqual(t.enrolled, [NODE], 'still enrolled: nothing more for the key screen');
  t.removeHooks.onList(null);
  assert.deepStrictEqual([t.el('console-access-result').textContent, t.el('console-access-result').hidden, t.el('console-access-rows').hidden,
    t.el('console-access-rows').children.length, t.el('console-access').getAttribute('data-verdict'), t.el('console-access').getAttribute('data-outcome')],
  ['Check access to read the node\'s list as it is now.', false, true, 0, null, null]);
  t.removeHooks.onSignedOut();
  assert.deepStrictEqual([t.signedOut, t.el('console-access').hidden], [1, true]);
  t.removeHooks.onLocked();
  assert.strictEqual(t.locked, 1);
});

test('the key\'s status: given by the key screen, also again for the same node; after a request or an enrolment it follows', async () => {
  const notAdmin = { outcome: 'not_admin', login: { isAdmin: false } };
  const t = await shown({ cli: true, remove: true, status: 'removal_requested', outs: [notAdmin, notAdmin, listOut(), notAdmin, notAdmin] });
  await click(t);
  assert.match(t.el('console-access-result').textContent, /Once the removal command ran/);
  t.screen.show(HANDLE, NODE, 'enrolled');
  assert.strictEqual(t.el('console-access-result').hidden, false, 'the same node: what is shown stays');
  await click(t);
  assert.match(t.el('console-access-result').textContent, /Check that the setperm command ran/);
  t.removeHooks.onRequested(OTHER_NODE);
  assert.deepStrictEqual(t.requested, [], 'another node\'s request is not this screen\'s');
  t.removeHooks.onRequested(NODE);
  assert.deepStrictEqual(t.requested, [NODE]);
  await click(t); // a list that enrolls the key again
  await click(t);
  assert.match(t.el('console-access-result').textContent, /Check that the setperm command ran/, 'enrolled again by that list');
  t.removeHooks.onRequested(NODE);
  await click(t);
  assert.match(t.el('console-access-result').textContent, /Once the removal command ran/);
});

test('a key enrolled here that the node logged in without admin: the screen and the key screen follow to pending, and the box stays closed', async () => {
  const back = { outcome: 'not_admin', login: { isAdmin: false }, steppedBack: true, report: 'queued' };
  let t = await shown({ cli: true, status: 'enrolled', outs: [back, { outcome: 'no_login', text: 'No answer.' }] });
  assert.deepStrictEqual(t.cliLog.filter((e) => e[0] === 'show').length, 1, 'an enrolled key: the box shows at once');
  await click(t);
  assert.deepStrictEqual(t.pending, [NODE]);
  assert.match(t.el('console-access-result').textContent, /^Not admin, or not heard\. The node logged this key in without admin\./);
  assert.deepStrictEqual(t.el('console-access-notes').children.map((p) => p.textContent),
    ['This key no longer counts as enrolled, so its command box stays closed until a check finds it admin again.']);
  assert.deepStrictEqual(t.cliLog.slice(-1), [['suspend']], 'not shown again after the check');
  // Pending now: another outcome no longer opens the box either.
  await click(t);
  assert.deepStrictEqual(t.cliLog.slice(-1), [['suspend']]);
  assert.deepStrictEqual(t.pending, [NODE], 'told once');
  // A not_admin without the step back (a key not enrolled here) tells nothing.
  t = await shown({ cli: true, status: 'pending', outs: [{ outcome: 'not_admin', login: { isAdmin: false } }] });
  await click(t);
  assert.deepStrictEqual(t.pending, []);
  // Nor does one whose report of pending again failed: the key
  // was pending here already; the screen says only that it was not recorded.
  t = await shown({ cli: true, status: 'pending', outs: [{ outcome: 'not_admin', login: { isAdmin: false }, report: 'failed' }] });
  await click(t);
  assert.deepStrictEqual(t.pending, []);
  assert.deepStrictEqual(t.el('console-access-notes').children.map((p) => p.textContent),
    ['Could not record that on your account. It is kept in this browser.']);
  assert.deepStrictEqual(t.cliLog.slice(-1), [['suspend']]);
  // The screen moved on to another node meanwhile: nothing told here; the
  // key store already says pending, and the key screen reads it again.
  const late = deferred();
  t = await shown({ cli: true, status: 'enrolled', outs: [late] });
  t.el('console-access-go').fire('click');
  await settle();
  t.screen.show(HANDLE, OTHER_NODE, 'enrolled');
  await settle();
  late.resolve(back);
  await settle();
  assert.deepStrictEqual(t.pending, []);
});

// --- the console's wiring of the screen ---

function consoleWin(protocol) {
  const S = fakeSockets(), timers = [];
  const w = {
    S, timers, mounted: [], locksSeen: [],
    location: { protocol, host: 'console.example:8443' },
    navigator: { locks: { request() {} } },
    setTimeout(fn, ms) { timers.push({ fn, ms }); return timers.length; },
    clearTimeout() {},
    WebSocket: S.FakeSocket,
    AbortController,
    crypto: { getRandomValues(a) { a.fill(7); return a; } },
    fetch: async () => ({ status: 200, headers: new Map(), json: async () => ({}) }),
    MeshSession: MS, MeshRemote: {},
    MVSession: { create() {}, webTryLock(locks) { w.locksSeen.push(locks); return 'try-lock'; } },
    MVCheck: { mount(win, deps) { w.mounted.push({ win, deps }); return 'the screen'; } },
    MVEnrol: { reportText: EN.reportText },
  };
  return w;
}

test('mountCheck: the feed on /ws of its own host, a timeout only for sending, Web Locks, random bytes, the key screen\'s words', async () => {
  const w = consoleWin('https:');
  const onSignedOut = () => {}, onEnrolled = () => {}, onLocked = () => {}, onRequested = () => {}, onPending = () => {};
  assert.strictEqual(CON.mountCheck(w, onSignedOut, onEnrolled, onLocked, onRequested, onPending), 'the screen');
  const { win, deps } = w.mounted[0];
  assert.strictEqual(win, w);
  assert.strictEqual(deps.MS, MS);
  assert.strictEqual(deps.createSession, w.MVSession.create);
  assert.strictEqual(deps.reportText, EN.reportText);
  assert.deepStrictEqual([deps.session.quietMs, deps.session.settleMaxMs], [MS.QUIET_MS, MS.SETTLE_MAX_MS],
    'the session waits for an answer\'s copies, as the node page does');
  assert.deepStrictEqual([deps.onSignedOut, deps.onEnrolled, deps.onLocked, deps.onRequested, deps.onPending],
    [onSignedOut, onEnrolled, onLocked, onRequested, onPending]);
  const p = deps.feed.acquire();
  assert.strictEqual(w.S.made[0].url, 'wss://console.example:8443/ws');
  w.S.made[0].open();
  await p;
  w.timers.length = 0;
  await deps.api('POST', '/api/gateway/tx', { tx: 'aa' });
  assert.deepStrictEqual(w.timers.map((x) => x.ms), [MS.ANSWER_MS + 5000], 'sending waits past the engine\'s own wait');
  await deps.api('GET', '/api/gateway/observers');
  assert.strictEqual(w.timers.length, 1, 'no timeout for the rest');
  assert.strictEqual(deps.session.tryLock, 'try-lock');
  assert.deepStrictEqual(w.locksSeen, [w.navigator.locks]);
  assert.strictEqual(deps.session.now, Date.now);
  const r = deps.session.random(6);
  assert.ok(r instanceof Uint8Array);
  assert.deepStrictEqual(Array.from(r), [7, 7, 7, 7, 7, 7]);
  let slept = false;
  const z = deps.session.sleep(250).then(() => { slept = true; });
  assert.strictEqual(w.timers[1].ms, 250);
  await settle();
  assert.strictEqual(slept, false);
  w.timers[1].fn();
  await z;
  deps.session.setTimer(() => {}, 9);
  assert.strictEqual(w.timers[2].ms, 9);
  const h = consoleWin('http:');
  CON.mountCheck(h, onSignedOut, onEnrolled, onLocked);
  h.mounted[0].deps.feed.acquire().catch(() => {});
  assert.strictEqual(h.S.made[0].url, 'ws://console.example:8443/ws');
});

test('mountCheck: the command box shares the screen\'s API, feed and engine, with the console\'s refusals and the screen\'s hooks', () => {
  const w = consoleWin('https:');
  const made = [];
  w.MVSession.commandProblem = () => 'why';
  w.MVCli = { mount(win, deps) { made.push({ win, deps }); return 'the box'; } };
  CON.mountCheck(w, () => {}, () => {}, () => {});
  const { deps } = w.mounted[0];
  const hooks = { onRunning() {}, onSignedOut() {}, onLocked() {} };
  assert.strictEqual(deps.makeCli(hooks), 'the box');
  const c = made[0];
  assert.strictEqual(c.win, w);
  for (const k of ['api', 'feed', 'MS', 'createSession', 'session']) assert.strictEqual(c.deps[k], deps[k], k);
  assert.strictEqual(c.deps.commandProblem, w.MVSession.commandProblem);
  assert.deepStrictEqual([c.deps.onRunning, c.deps.onSignedOut, c.deps.onLocked], [hooks.onRunning, hooks.onSignedOut, hooks.onLocked]);
  assert.strictEqual(c.deps.reportText, undefined, 'only what the box needs');
  const n = consoleWin('https:');
  CON.mountCheck(n, () => {}, () => {}, () => {});
  assert.strictEqual(n.mounted[0].deps.makeCli, null, 'no cli.js: checks only');
});

test('mountCheck: the settings tool goes on the command box it was made for, when settings.js is there', () => {
  const w = consoleWin('https:');
  const on = [];
  w.MVCli = { mount() { return { box: 1 }; } };
  w.MVSettings = { mount(win, box) { on.push([win, box]); } };
  CON.mountCheck(w, () => {}, () => {}, () => {});
  const box = w.mounted[0].deps.makeCli({});
  assert.deepStrictEqual(box, { box: 1 });
  assert.strictEqual(on.length, 1);
  assert.strictEqual(on[0][0], w);
  assert.strictEqual(on[0][1], box, 'the same box');
  const n = consoleWin('https:');
  n.MVCli = w.MVCli;
  CON.mountCheck(n, () => {}, () => {}, () => {});
  assert.deepStrictEqual(n.mounted[0].deps.makeCli({}), { box: 1 }, 'no settings.js: the box alone');
});

test('mountCheck: the scope tool goes on the same box, after the settings', () => {
  const w = consoleWin('https:');
  const on = [];
  w.MVCli = { mount() { return { box: 2 }; } };
  w.MVSettings = { mount(win, box) { on.push(['settings', win, box]); } };
  w.MVScopes = { mount(win, box) { on.push(['scopes', win, box]); } };
  CON.mountCheck(w, () => {}, () => {}, () => {});
  const box = w.mounted[0].deps.makeCli({});
  assert.deepStrictEqual(on.map((x) => x[0]), ['settings', 'scopes']);
  assert.ok(on.every((x) => x[1] === w && x[2] === box), 'the same window and box');
  const n = consoleWin('https:');
  const alone = [];
  n.MVCli = w.MVCli;
  n.MVScopes = { mount(win, b) { alone.push(b); } };
  CON.mountCheck(n, () => {}, () => {}, () => {});
  const b2 = n.mounted[0].deps.makeCli({});
  assert.deepStrictEqual(alone, [b2], 'without settings.js too');
});

test('mountCheck: the removal shares the screen\'s API, feed and engine, with the engine\'s target and wait; it needs the command box', () => {
  const w = consoleWin('https:');
  const made = [];
  w.MVSession.removeTarget = () => 'target';
  w.MVSession.REMOVE_WAIT_MS = 6000;
  w.MVCli = { mount() { return 'the box'; } };
  w.MVRemove = { mount(win, deps) { made.push({ win, deps }); return 'the removal'; } };
  CON.mountCheck(w, () => {}, () => {}, () => {});
  const { deps } = w.mounted[0];
  const hooks = { observer() {}, onRunning() {}, onList() {}, onRequested() {}, onSignedOut() {}, onLocked() {} };
  assert.strictEqual(deps.makeRemove(hooks), 'the removal');
  const r = made[0];
  assert.strictEqual(r.win, w);
  for (const k of ['api', 'feed', 'MS', 'createSession', 'session']) assert.strictEqual(r.deps[k], deps[k], k);
  assert.deepStrictEqual([r.deps.removeTarget, r.deps.waitMs, deps.session.removeWaitMs], [w.MVSession.removeTarget, 6000, 6000], 'no times: the engine\'s default');
  for (const k of Object.keys(hooks)) assert.strictEqual(r.deps[k], hooks[k], k);
  assert.deepStrictEqual([r.deps.reportText, r.deps.commandProblem], [undefined, undefined], 'only what it needs');
  const n = consoleWin('https:');
  n.MVRemove = w.MVRemove;
  CON.mountCheck(n, () => {}, () => {}, () => {});
  assert.strictEqual(n.mounted[0].deps.makeRemove, null, 'no cli.js: no removal, as it goes through the command box\'s observer');
  const m = consoleWin('https:');
  m.MVCli = w.MVCli;
  CON.mountCheck(m, () => {}, () => {}, () => {});
  assert.strictEqual(m.mounted[0].deps.makeRemove, null, 'no remove.js');
});

test('mountCheck: the move shares the screen\'s API, feed and engine, with the wait, the command box\'s and the removal\'s words and the fingerprint', () => {
  const w = consoleWin('https:');
  const made = [];
  w.MVSession.REMOVE_WAIT_MS = 6000;
  w.MVCli = { mount() { return 'the box'; }, resultFor: () => 'cli words' };
  w.MVRemove = { mount() { return 'the removal'; }, removalLines: () => 'removal words' };
  w.MVKeyStore = { fingerprint: () => 'fp' };
  w.MVMove = { mount(win, deps) { made.push({ win, deps }); return 'the move'; } };
  CON.mountCheck(w, () => {}, () => {}, () => {}, () => {}, () => {}, { removeWaitMs: 9000 });
  const { deps } = w.mounted[0];
  const hooks = { observer() {}, spacingMs() {}, onRunning() {}, onSignedOut() {}, onLocked() {} };
  assert.strictEqual(deps.makeMove(hooks), 'the move');
  const m = made[0];
  assert.strictEqual(m.win, w);
  for (const k of ['api', 'feed', 'MS', 'createSession', 'session']) assert.strictEqual(m.deps[k], deps[k], k);
  assert.deepStrictEqual([m.deps.waitMs, m.deps.cliResult, m.deps.removalLines, m.deps.fingerprint],
    [9000, w.MVCli.resultFor, w.MVRemove.removalLines, w.MVKeyStore.fingerprint]);
  for (const k of Object.keys(hooks)) assert.strictEqual(m.deps[k], hooks[k], k);
  for (const missing of ['MVCli', 'MVRemove', 'MVMove']) {
    const n = consoleWin('https:');
    Object.assign(n, { MVCli: w.MVCli, MVRemove: w.MVRemove, MVKeyStore: w.MVKeyStore, MVMove: w.MVMove });
    delete n[missing];
    CON.mountCheck(n, () => {}, () => {}, () => {});
    assert.strictEqual(n.mounted[0].deps.makeMove, null, 'no ' + missing + ': no move');
  }
});

test('mountCheck: the console\'s removeWaitSeconds is the engine\'s wait and the removal\'s text', () => {
  const w = consoleWin('https:');
  const made = [];
  w.MVSession.REMOVE_WAIT_MS = 6000;
  w.MVCli = { mount() { return 'the box'; } };
  w.MVRemove = { mount(win, deps) { made.push(deps); return 'the removal'; } };
  CON.mountCheck(w, () => {}, () => {}, () => {}, () => {}, () => {}, { removeWaitMs: 9000 });
  const { deps } = w.mounted[0];
  deps.makeRemove({});
  assert.deepStrictEqual([deps.session.removeWaitMs, made[0].waitMs, made[0].session.removeWaitMs], [9000, 9000, 9000]);
  const n = consoleWin('https:');
  n.MVSession.REMOVE_WAIT_MS = 6000;
  CON.mountCheck(n, () => {}, () => {}, () => {}, () => {}, () => {}, { removeWaitMs: null });
  assert.strictEqual(n.mounted[0].deps.session.removeWaitMs, 6000, 'null: the default');
});

test('mountCheck: the account\'s send limit from the sign-in goes to the check screen', () => {
  const w = consoleWin('https:');
  CON.mountCheck(w, () => {}, () => {}, () => {}, () => {}, () => {}, { sendEveryMs: 60000 });
  assert.strictEqual(w.mounted[0].deps.sendEveryMs, 60000);
  for (const me of [{ sendEveryMs: null }, {}, null]) {
    const n = consoleWin('https:');
    CON.mountCheck(n, () => {}, () => {}, () => {}, () => {}, () => {}, me);
    assert.strictEqual(n.mounted[0].deps.sendEveryMs, null, JSON.stringify(me));
  }
});

test('mountCheck: no screen when a module it needs is missing', () => {
  for (const name of ['MeshSession', 'MVSession', 'MVCheck', 'MeshRemote', 'MVEnrol']) {
    const w = consoleWin('https:');
    delete w[name];
    assert.strictEqual(CON.mountCheck(w, () => {}, () => {}, () => {}), null, name);
    assert.strictEqual(w.mounted.length, 0);
  }
});

test('check.js has no HTML sink and no storage of its own', () => {
  const src = require('fs').readFileSync(require('path').join(__dirname, 'admin-console/check.js'), 'utf8');
  for (const re of [/innerHTML/, /outerHTML/, /insertAdjacentHTML/, /document\.write/, /\beval\s*\(/, /new\s+Function\b/,
    /localStorage|sessionStorage|indexedDB/]) {
    assert.ok(!re.test(src), String(re));
  }
});

// The gateway lists only the account's own Scouts (contract §9, Q10): with
// none, the console says so and how to get one, instead of "no observer
// heard this repeater", and offers no observer.
test('no Scout of its own: one line says MeshView sends only through the account\u2019s own observers', async () => {
  const t = mountCheck({ routes: { 'GET /api/gateway/observers': { status: 200, data: { observers: [], spacing_ms: 3000 } } } });
  t.screen.show(HANDLE, NODE);
  await settle();
  assert.strictEqual(t.el('console-access-none').hidden, false);
  assert.strictEqual(t.el('console-access-none').textContent,
    'MeshView sends only through observers on nodes your account owns, and your account owns none that offers remote access. ' +
    'To use one, link its node to your account on MeshView\u2019s Account page.');
  assert.strictEqual(t.el('console-access-observer').children.length, 0);
  assert.strictEqual(t.el('console-access-go').disabled, true);
});

// An own route starts at one of the account's own observers too, so with
// none listed the picker offers no own route either: only the line.
test('no Scout of its own, none quiet or quiet: no own route offered, only the line', async () => {
  for (const ownScouts of [0, 1]) {
    const own = fakeOwnPicker();
    const t = mountCheck({ own, routes: { 'GET /api/gateway/observers': { status: 200, data: { observers: [], spacing_ms: 3000, own_scouts: ownScouts } } } });
    t.screen.show(HANDLE, NODE);
    await settle();
    assert.deepStrictEqual([t.el('console-access-observer').children.length, t.el('console-access-pick').hidden, t.el('console-access-go').disabled], [0, true, true], 'own_scouts ' + ownScouts);
    assert.strictEqual(t.el('console-access-none').hidden, false);
    assert.strictEqual(own.made.length, 0);
  }
});

// Its own Scout is linked but quiet now (own_scouts): the line says to
// check it, not to link it.
test('its own Scout quiet: the line says to check that it is on and online', async () => {
  const t = mountCheck({ routes: { 'GET /api/gateway/observers': { status: 200, data: { observers: [], spacing_ms: 3000, own_scouts: 1 } } } });
  t.screen.show(HANDLE, NODE);
  await settle();
  assert.strictEqual(t.el('console-access-none').hidden, false);
  assert.strictEqual(t.el('console-access-none').textContent,
    'MeshView sends only through observers on nodes your account owns, and none of yours has reported lately that it offers remote access. Check that it is on and online.');
  assert.strictEqual(t.el('console-access-observer').children.length, 0);
});

// Until the gateway's list has come, the console does not know whether the
// account has a Scout of its own: it offers no own route meanwhile, so
// nothing shows only to go away when the list comes empty.
test('no own route offered while the observers are being read, and none when they come empty', async () => {
  const gw = deferred();
  const own = fakeOwnPicker();
  const t = mountCheck({ own, routes: { 'GET /api/gateway/observers': () => gw.p } });
  t.screen.show(HANDLE, NODE);
  await settle();
  assert.deepStrictEqual([t.el('console-access-observer').children.length, t.el('console-access-pick').hidden], [0, true], 'while reading');
  gw.resolve({ status: 200, data: { observers: [], spacing_ms: 3000, own_scouts: 0 } });
  await settle();
  assert.deepStrictEqual([t.el('console-access-observer').children.length, t.el('console-access-pick').hidden], [0, true], 'none of its own');
  assert.strictEqual(own.made.length, 0);
});

// Another node starts without the list again (showFor puts st.noOwn back to
// null), so the old node's "a Scout of its own" offers no own route on the
// new node while its list is being read.
test('another node: no own route offered while its observers are being read, though the old node had one', async () => {
  const gw = deferred();
  let reads = 0;
  const own = fakeOwnPicker();
  const t = await shown({ own, routes: { 'GET /api/gateway/observers': () => (++reads === 1 ? { status: 200, data: GW } : gw.p) } });
  const offered = () => ownOpts(t).some((o) => o[0] === MS.OWN_KEY);
  assert.strictEqual(offered(), true, 'the first node offers an own route: ' + JSON.stringify(ownOpts(t)));
  t.screen.show(HANDLE, OTHER_NODE);
  await settle();
  assert.strictEqual(offered(), false, 'an own route offered while the new node\'s list is read: ' + JSON.stringify(ownOpts(t)));
  gw.resolve({ status: 200, data: GW });
  await settle();
  assert.strictEqual(offered(), true, 'offered again once the list has come');
  assert.strictEqual(own.made.length, 0);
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
