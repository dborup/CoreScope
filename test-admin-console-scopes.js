#!/usr/bin/env node
/* Unit tests for the admin console's scope tools (admin-console/scopes.js).
 *
 * Scopes are the firmware's regions (v1.19.0 CommonCLI.cpp handleRegionCmd,
 * RegionMap.cpp). Reads run at once; every change only fills in its command
 * for Send in the command box (cli.js). put, remove, allowf, denyf and home
 * live in the node's RAM until region save, so the console says so after
 * such a change until a save or a default (which saves the whole map)
 * answers. Pure checks first, then the tools on a fake document with a fake
 * box, then on the real box.
 */
'use strict';

const assert = require('assert');
const SC = require('./admin-console/scopes.js');
const CLI = require('./admin-console/cli.js');
const SES = require('./admin-console/session.js');
const MS = require('./public/mesh-session.js');
const { fakeWin, fakeFeed, settle } = require('./tests/admin-console-fakes.js');

let passed = 0, failed = 0;
const tests = [];
function test(name, fn) { tests.push([name, fn]); }

const NAME_TEXT = 'Scope: 1 to 30 bytes of letters, digits, - $ or #, without spaces.';
const NAME_WILD_TEXT = 'Scope: 1 to 30 bytes of letters, digits, - $ or #, without spaces, or * for packets without a scope.';
const PARENT_TEXT = 'Parent: empty or * for the top level, or a scope name of 1 to 30 bytes of letters, digits, - $ or #.';
const UNSAVED = 'This node has scope changes that are not saved yet. Fill in Save scopes and press Send, or the node loses them at its next reboot.';
const action = (key) => SC.ACTIONS.filter((a) => a.key === key)[0];

// --- what the tools are, and the commands they build ---

test('READS, ACTIONS, CLEAR_DEFAULT and SAVE: in order, frozen, each a command the console sends', () => {
  assert.deepStrictEqual(SC.READS.map((r) => [r.label, r.command]), [
    ['Show scopes', 'region'], ['Home scope', 'region home'], ['Default scope', 'region default']]);
  assert.deepStrictEqual(SC.ACTIONS.map((a) => [a.key, a.label, a.wildcard]), [
    ['put', 'Add', false], ['remove', 'Remove', false], ['allowf', 'Allow flood', true], ['denyf', 'Block flood', true],
    ['home', 'Set as home', true], ['default', 'Set as default', false]]);
  assert.deepStrictEqual([SC.CLEAR_DEFAULT, SC.SAVE], ['region default <null>', 'region save']);
  assert.ok([SC.READS, SC.ACTIONS].every((l) => Object.isFrozen(l) && l.every(Object.isFrozen)), 'nobody changes them at run time');
  for (const c of SC.READS.map((r) => r.command).concat([SC.CLEAR_DEFAULT, SC.SAVE])) assert.strictEqual(SES.commandProblem(c), '', c);
});

test('nameOk: RegionMap is_name_char byte by byte (- $ # digits, and every byte from A up), 1 to 30 bytes', () => {
  for (const n of ['dk', '#dk-aar', 'Århus', '$x', 'dk0', 'dk9', 'a'.repeat(30), 'æ'.repeat(15), 'Z', 'a_b', 'a|b', '🎨']) assert.ok(SC.nameOk(n, false), n);
  for (const n of ['', 'a b', 'a'.repeat(31), 'æ'.repeat(16), 'a.b', 'a,b', 'a:b', 'a/b', 'a*', '*', 'a\u007f', 'a\tb', '@x', '!']) {
    assert.ok(!SC.nameOk(n, false), JSON.stringify(n));
  }
  assert.ok(SC.nameOk('*', true), 'the wildcard where an action takes it');
  assert.ok(!SC.nameOk('**', true) && !SC.nameOk('a*', true));
});

test('commandFor: each action\'s command, the name trimmed; a parent only for Add', () => {
  const cmd = (k, n, p) => SC.commandFor(action(k), n, p);
  assert.deepStrictEqual(cmd('put', ' dk ', ''), { command: 'region put dk' });
  assert.deepStrictEqual(cmd('put', 'dk-aar', ' dk '), { command: 'region put dk-aar dk' });
  assert.deepStrictEqual(cmd('put', 'dk', '*'), { command: 'region put dk *' });
  assert.deepStrictEqual(cmd('remove', 'dk', 'ignored'), { command: 'region remove dk' });
  assert.deepStrictEqual(cmd('allowf', '*', ''), { command: 'region allowf *' });
  assert.deepStrictEqual(cmd('denyf', '#dk', ''), { command: 'region denyf #dk' });
  assert.deepStrictEqual(cmd('home', 'dk', ''), { command: 'region home dk' });
  assert.deepStrictEqual(cmd('default', 'dk', ''), { command: 'region default dk' });
  for (const k of ['put', 'remove', 'default']) assert.deepStrictEqual(cmd(k, '*', ''), { problem: NAME_TEXT }, k + ' *');
  for (const k of ['allowf', 'denyf', 'home']) assert.deepStrictEqual(cmd(k, 'a b', ''), { problem: NAME_WILD_TEXT }, k);
  assert.deepStrictEqual(cmd('put', '', ''), { problem: NAME_TEXT });
  assert.deepStrictEqual(cmd('put', 'dk', 'a b'), { problem: PARENT_TEXT });
  assert.deepStrictEqual(cmd('put', 'dk', null), { command: 'region put dk' });
  assert.deepStrictEqual(cmd('home', null, ''), { problem: NAME_WILD_TEXT });
  for (const k of SC.ACTIONS.map((a) => a.key)) {
    const out = cmd(k, 'æ'.repeat(15), k === 'put' ? 'ø'.repeat(15) : '');
    assert.strictEqual(SES.commandProblem(out.command), '', out.command);
  }
});

test('changes: what a reply means for saving; anything else means nothing', () => {
  assert.strictEqual(SC.changes('region put dk', 'OK - (flood allowed)'), 'unsaved');
  assert.strictEqual(SC.changes('region remove dk', 'OK'), 'unsaved');
  assert.strictEqual(SC.changes('region remove dk extra', 'OK'), 'unsaved', 'the firmware reads the third word only');
  assert.strictEqual(SC.changes('region put dk-aar dk', 'OK - (flood allowed)'), 'unsaved');
  assert.strictEqual(SC.changes('region save now', 'OK'), 'saved', 'a save with more words still saves');
  assert.strictEqual(SC.changes('region def dk,aar', 'dk F\n aar F'), 'unsaved', 'region def puts scopes');
  assert.strictEqual(SC.changes('region def dk,x y', 'Err - put failed: x y'), 'unsaved', 'it may have put some before it failed');
  assert.strictEqual(SC.changes('regions save', 'OK'), 'saved', 'CommonCLI matches the first six letters only');
  assert.strictEqual(SC.changes('region  remove dk', 'OK'), '', 'two spaces: an empty word, as parseTextParts splits it');
  assert.strictEqual(SC.changes('region allowf *', 'OK'), 'unsaved');
  assert.strictEqual(SC.changes('region denyf dk', 'OK'), 'unsaved');
  assert.strictEqual(SC.changes('region home dk', ' home is now dk'), 'unsaved');
  assert.strictEqual(SC.changes('region save', 'OK'), 'saved');
  assert.strictEqual(SC.changes('region default dk', ' default scope is now dk'), 'saved', 'a default saves the whole map');
  assert.strictEqual(SC.changes('region default <null>', ' default scope is now <null>'), 'saved');
  for (const [c, t] of [['region put dk', 'Err - unable to put'], ['region remove dk', 'Err - not empty'], ['region allowf x', 'Err - unknown region'],
    ['region home', ' home is dk'], ['region home x', 'Err - unknown region'], ['region save', 'Err - save failed'], ['region default', ' default scope is dk'],
    ['region', 'dk^ F'], ['ver', 'OK'], ['region putx dk', 'OK'], ['region put', 'Err - ??'], ['xregion save', 'OK'], ['region default x', 'Err - region table full'],
    ['region def', 'Err - empty def'], ['regiondef dk', 'Err - ??'], ['xregion def dk', 'Unknown command'], ['region default', ' default scope is <null>'], ['region get dk', ' dk F'],
    ['region list allowed', 'OK']]) {
    assert.strictEqual(SC.changes(c, t), '', c + ' → ' + t);
  }
});

// --- the tools on a fake box ---

function fakeBox() {
  const b = { runs: [], fills: [], problems: [], tracked: [], replyFns: [], showFns: [] };
  b.run = (c) => b.runs.push(c);
  b.fill = (c) => b.fills.push(c);
  b.problem = (t) => b.problems.push(t);
  b.track = (els) => { b.tracked = b.tracked.concat(els); };
  b.onReply = (fn) => b.replyFns.push(fn);
  b.onShow = (fn) => b.showFns.push(fn);
  b.reply = (c, t, n) => b.replyFns.forEach((fn) => fn(c, t, n));
  b.show = (n) => b.showFns.forEach((fn) => fn(n));
  return b;
}

function mounted() {
  const win = fakeWin();
  const box = fakeBox();
  SC.mount(win, box);
  const btn = (label) => ['console-scopes-reads', 'console-scopes-actions', 'console-scopes-more']
    .map((id) => win.el(id).children).reduce((a, b) => a.concat(b)).filter((b) => b.textContent === label)[0];
  return { win, box, btn, el: win.el };
}

test('mount: the reads, the actions and Clear default / Save scopes, plain buttons that wait with Send', () => {
  const m = mounted();
  assert.deepStrictEqual(m.el('console-scopes-reads').children.map((b) => b.textContent), ['Show scopes', 'Home scope', 'Default scope']);
  assert.deepStrictEqual(m.el('console-scopes-actions').children.map((b) => b.textContent),
    ['Add', 'Remove', 'Allow flood', 'Block flood', 'Set as home', 'Set as default']);
  assert.deepStrictEqual(m.el('console-scopes-more').children.map((b) => b.textContent), ['Clear default', 'Save scopes']);
  const all = m.box.tracked;
  assert.strictEqual(all.length, 11, 'every button waits with Send');
  for (const b of all) {
    assert.strictEqual(b.tag, 'button');
    assert.strictEqual(b.getAttribute('type'), 'button', 'Enter in a field never picks one');
  }
  assert.deepStrictEqual(m.el('console-scopes-reads').children.map((b) => b.getAttribute('data-kind')), ['read', 'read', 'read']);
  assert.ok(m.el('console-scopes-actions').children.concat(m.el('console-scopes-more').children).every((b) => b.getAttribute('data-kind') === 'action'));
  assert.strictEqual(m.el('console-scopes-unsaved').hidden, true);
  assert.deepStrictEqual([m.box.replyFns.length, m.box.showFns.length], [1, 1]);
});

test('a read runs its command; an action fills in its command from the fields, or says why; nothing else is sent', () => {
  const m = mounted();
  m.btn('Show scopes').fire('click');
  m.btn('Default scope').fire('click');
  assert.deepStrictEqual(m.box.runs, ['region', 'region default']);
  m.el('console-scopes-name').value = 'dk-aar';
  m.el('console-scopes-parent').value = 'dk';
  m.btn('Add').fire('click');
  m.btn('Remove').fire('click');
  m.el('console-scopes-name').value = '*';
  m.btn('Block flood').fire('click');
  m.btn('Set as default').fire('click');
  m.btn('Clear default').fire('click');
  m.btn('Save scopes').fire('click');
  assert.deepStrictEqual(m.box.fills, ['region put dk-aar dk', 'region remove dk-aar', 'region denyf *', 'region default <null>', 'region save']);
  assert.deepStrictEqual(m.box.problems, [NAME_TEXT], '* is no default');
  assert.deepStrictEqual(m.box.runs.length, 2);
});

test('the note about saving: after a change that answered, per node, until a save or a default answers', () => {
  const m = mounted();
  const note = () => [m.el('console-scopes-unsaved').hidden, m.el('console-scopes-unsaved').textContent];
  const A = 'a1'.repeat(32), B = 'b2'.repeat(32);
  m.box.show(A);
  m.box.reply('region allowf dk', 'Err - unknown region', A);
  assert.strictEqual(note()[0], true, 'a refusal changes nothing');
  m.box.reply('region put dk', 'OK - (flood allowed)', A);
  assert.deepStrictEqual(note(), [false, UNSAVED]);
  m.box.show(B);
  assert.strictEqual(note()[0], true, 'another node has nothing unsaved');
  m.box.reply('region home dk', ' home is now dk', B);
  assert.strictEqual(note()[0], false);
  m.box.reply('region save', 'OK', B);
  assert.strictEqual(note()[0], true);
  m.box.show(A);
  assert.strictEqual(note()[0], false, 'A still has its change');
  m.box.reply('region save', 'Err - save failed', A);
  assert.strictEqual(note()[0], false, 'a failed save saves nothing');
  m.box.reply('region default dk', ' default scope is now dk', A);
  assert.strictEqual(note()[0], true, 'a default saved the whole map');
  m.box.reply('region put x', 'OK - (flood allowed)', B);
  assert.strictEqual(note()[0], true, 'a reply for another node is that node\'s');
  m.box.show(B);
  assert.strictEqual(note()[0], false);
  m.box.show('');
  assert.strictEqual(note()[0], true, 'hidden with the box');
});

// --- on the real command box ---

test('on the real command box: a typed change and its reply show the note; Save scopes and Send clear it', async () => {
  const win = fakeWin();
  const outs = [{ outcome: 'reply', text: 'OK - (flood allowed)', ms: 800 }, { outcome: 'reply', text: 'OK', ms: 700 }];
  const commands = [];
  const box = CLI.mount(win, {
    api: () => 'api', feed: fakeFeed(), MS, commandProblem: SES.commandProblem,
    session: { tryLock: () => 0, now: () => 1, sleep: () => 0, setTimer: () => 0, clearTimer: () => 0, random: () => 0 },
    createSession() { return { async command(observer, text) { commands.push(text); return outs.shift(); } }; },
    onRunning() {}, onSignedOut() {}, onLocked() {},
  });
  SC.mount(win, box);
  box.show({ account: 'acc' }, 'a1'.repeat(32), [{ id: 'B0'.repeat(32), name: 'Bench', iata: '', snr: 7, leftMs: 36000, cli: true }], 3000, '');
  win.el('console-scopes-name').value = 'dk';
  const add = win.el('console-scopes-actions').children[0];
  add.fire('click');
  assert.strictEqual(win.el('console-cli-text').value, 'region put dk');
  win.el('console-cli-form').fire('submit');
  await settle();
  assert.strictEqual(win.el('console-scopes-unsaved').hidden, false);
  win.el('console-scopes-more').children[1].fire('click');
  assert.strictEqual(win.el('console-cli-text').value, 'region save');
  win.el('console-cli-form').fire('submit');
  await settle();
  assert.deepStrictEqual(commands, ['region put dk', 'region save']);
  assert.strictEqual(win.el('console-scopes-unsaved').hidden, true);
});

test('scopes.js has no HTML sink and no storage of its own', () => {
  const src = require('fs').readFileSync(require('path').join(__dirname, 'admin-console/scopes.js'), 'utf8');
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
