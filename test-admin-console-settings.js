#!/usr/bin/env node
/* Unit tests for the admin console's settings rows (admin-console/settings.js).
 *
 * Each row reads a setting with get and builds its set command within the
 * firmware's own bounds (v1.19.0 CommonCLI.cpp handleSetCmd and
 * CommonRadioPrefs.cpp handleCommand), then only
 * fills it in: Send in the command box (cli.js, test-admin-console-cli.js)
 * stays the step that changes the node. The reply to a get puts the node's
 * value in the row's field, with when it was read. Pure
 * checks first, then the rows on a small fake document with a fake box, then
 * the rows on the real box.
 */
'use strict';

const assert = require('assert');
const ST = require('./admin-console/settings.js');
const DA = require('./admin-console/data.js');
const CLI = require('./admin-console/cli.js');
const SES = require('./admin-console/session.js');
const MS = require('./public/mesh-session.js');
const { fakeWin, fakeFeed, deferred, settle } = require('./tests/admin-console-fakes.js');

let passed = 0, failed = 0;
const tests = [];
function test(name, fn) { tests.push([name, fn]); }

const byKey = (k) => ST.SETTINGS.filter((s) => s.key === k)[0];
const ok = (k, raw) => ST.commandFor(byKey(k), raw);

// --- what the rows are, and the commands they build ---

test('SETTINGS: the rows in their groups and order, each a get and a set the firmware answers over the air; frozen', () => {
  assert.deepStrictEqual(ST.GROUPS, ['Adverts', 'Forwarding', 'Timing', 'Node']);
  assert.deepStrictEqual(ST.SETTINGS.map((s) => [s.group, s.key, s.label, s.kind]), [
    ['Adverts', 'advert.interval', 'Zero-hop advert interval', 'number'],
    ['Adverts', 'flood.advert.interval', 'Flood advert interval', 'number'],
    ['Adverts', 'path.hash.mode', 'Path hash size', 'choice'],
    ['Forwarding', 'repeat', 'Repeat (forward packets)', 'choice'],
    ['Forwarding', 'flood.max', 'Max flood hops', 'number'],
    ['Forwarding', 'flood.max.unscoped', 'Max flood hops without a scope', 'number'],
    ['Forwarding', 'loop.detect', 'Loop detection', 'choice'],
    ['Timing', 'txdelay', 'Flood retransmit delay', 'decimal'],
    ['Timing', 'direct.txdelay', 'Direct retransmit delay', 'decimal'],
    ['Timing', 'rxdelay', 'Receive delay (experimental)', 'decimal'],
    ['Node', 'name', 'Name', 'name'],
    ['Node', 'owner.info', 'Owner info', 'text'],
  ]);
  assert.deepStrictEqual(ST.SETTINGS.filter((s) => s.kind === 'number' || s.kind === 'decimal').map((s) => [s.key, s.min, s.max, !!s.off]), [
    ['advert.interval', 60, 240, true],
    ['flood.advert.interval', 3, 168, true],
    ['flood.max', 0, 64, false],
    ['flood.max.unscoped', 0, 64, false],
    ['txdelay', 0, 2, false],
    ['direct.txdelay', 0, 2, false],
    ['rxdelay', 0, 20, false],
  ]);
  assert.deepStrictEqual(byKey('repeat').choices, ['on', 'off']);
  assert.deepStrictEqual(byKey('path.hash.mode').choices, ['0', '1', '2'], 'mode 3 is reserved');
  assert.deepStrictEqual(byKey('loop.detect').choices, ['off', 'minimal', 'moderate', 'strict']);
  assert.strictEqual(byKey('owner.info').maxBytes, 119, 'owner_info[120] with its terminator');
  assert.ok(ST.SETTINGS.every((s) => ST.GROUPS.indexOf(s.group) >= 0));
  assert.ok(Object.isFrozen(ST.SETTINGS) && ST.SETTINGS.every(Object.isFrozen) && Object.isFrozen(ST.GROUPS), 'nobody changes them at run time');
  for (const s of ST.SETTINGS) assert.strictEqual(SES.commandProblem('get ' + s.key), '', s.key);
});

test('commandFor: the zero-hop advert interval, 60 to 240 minutes or 0 for off (MIN_LOCAL_ADVERT_INTERVAL 60)', () => {
  const why = 'Zero-hop advert interval: a whole number of minutes from 60 to 240, or 0 for off.';
  for (const [raw, cmd] of [['60', 'set advert.interval 60'], ['240', 'set advert.interval 240'], ['0', 'set advert.interval 0'],
    [' 120 ', 'set advert.interval 120'], ['090', 'set advert.interval 90']]) {
    assert.deepStrictEqual(ok('advert.interval', raw), { command: cmd }, raw);
  }
  for (const raw of ['59', '241', '1', '', ' ', '1e2', '-60', '60.5', '6 0', 'sixty', '0060', null, undefined]) {
    assert.deepStrictEqual(ok('advert.interval', raw), { problem: why }, String(raw));
  }
});

test('commandFor: the flood advert interval, 3 to 168 hours or 0 for off', () => {
  const why = 'Flood advert interval: a whole number of hours from 3 to 168, or 0 for off.';
  for (const raw of ['3', '168', '0', '12']) assert.deepStrictEqual(ok('flood.advert.interval', raw), { command: 'set flood.advert.interval ' + Number(raw) }, raw);
  for (const raw of ['2', '169', '1', '', '-3']) assert.deepStrictEqual(ok('flood.advert.interval', raw), { problem: why }, raw);
});

test('commandFor: max flood hops, 0 to 64; above that the firmware\'s uint8_t would wrap, so it is refused here', () => {
  const why = 'Max flood hops: a whole number of hops from 0 to 64.';
  for (const raw of ['0', '64', '8']) assert.deepStrictEqual(ok('flood.max', raw), { command: 'set flood.max ' + raw }, raw);
  for (const raw of ['65', '300', '256', '', '-1']) assert.deepStrictEqual(ok('flood.max', raw), { problem: why }, raw);
});

test('commandFor: max flood hops without a scope, 0 to 64 like flood.max (the same uint8_t)', () => {
  const why = 'Max flood hops without a scope: a whole number of hops from 0 to 64.';
  for (const raw of ['0', '3', '64']) assert.deepStrictEqual(ok('flood.max.unscoped', raw), { command: 'set flood.max.unscoped ' + raw }, raw);
  for (const raw of ['65', '255', '256', '', '-1', '3.5']) assert.deepStrictEqual(ok('flood.max.unscoped', raw), { problem: why }, raw);
});

test('commandFor: path hash size 0, 1 or 2 and loop detection by name; anything else is refused', () => {
  for (const v of ['0', '1', '2']) assert.deepStrictEqual(ok('path.hash.mode', v), { command: 'set path.hash.mode ' + v }, v);
  for (const raw of ['3', '256', '', ' 1', '01', null]) {
    assert.deepStrictEqual(ok('path.hash.mode', raw), { problem: 'Path hash size: choose 0, 1 or 2.' }, String(raw));
  }
  for (const v of ['off', 'minimal', 'moderate', 'strict']) assert.deepStrictEqual(ok('loop.detect', v), { command: 'set loop.detect ' + v }, v);
  for (const raw of ['', 'on', 'Strict', 'stricter', 'min']) {
    assert.deepStrictEqual(ok('loop.detect', raw), { problem: 'Loop detection: choose off, minimal, moderate or strict.' }, raw);
  }
});

test('commandFor: the delays are numbers with a point; a comma, which atof would stop at, is refused', () => {
  const tx = 'Flood retransmit delay: a number from 0 to 2; use a point for decimals, as in 0.5.';
  for (const [raw, v] of [['0', '0'], ['2', '2'], ['0.5', '0.5'], [' 1.2 ', '1.2'], ['1.25', '1.25'], ['2.0', '2'], ['0.125', '0.125'], ['1.10', '1.1']]) {
    assert.deepStrictEqual(ok('txdelay', raw), { command: 'set txdelay ' + v }, raw);
  }
  for (const raw of ['1,2', '0,5', '2.001', '2.1', '3', '-0.5', '.5', '1.', '1.2345', '1e0', '', 'fast', '1 2', null]) {
    assert.deepStrictEqual(ok('txdelay', raw), { problem: tx }, String(raw));
  }
  assert.deepStrictEqual(ok('direct.txdelay', '0.3'), { command: 'set direct.txdelay 0.3' });
  assert.deepStrictEqual(ok('direct.txdelay', '2.5'), { problem: 'Direct retransmit delay: a number from 0 to 2; use a point for decimals, as in 0.5.' });
  const rx = 'Receive delay (experimental): a number from 0 to 20; use a point for decimals, as in 0.5.';
  for (const raw of ['0', '20', '3', '12.5', '19.999']) assert.deepStrictEqual(ok('rxdelay', raw), { command: 'set rxdelay ' + Number(raw) }, raw);
  for (const raw of ['20.001', '21', '100', '3,5']) assert.deepStrictEqual(ok('rxdelay', raw), { problem: rx }, raw);
});

test('commandFor: owner info, 1 to 119 bytes on one line, trimmed; | (a new line on the node) is kept', () => {
  const why = 'Owner info: 1 to 119 bytes on one line.';
  assert.deepStrictEqual(ok('owner.info', 'Ole, Aarhus|ole@example.org'), { command: 'set owner.info Ole, Aarhus|ole@example.org' });
  assert.deepStrictEqual(ok('owner.info', '  Mast at the harbour  '), { command: 'set owner.info Mast at the harbour' });
  assert.deepStrictEqual(ok('owner.info', 'a'.repeat(119)), { command: 'set owner.info ' + 'a'.repeat(119) });
  assert.deepStrictEqual(ok('owner.info', 'a'.repeat(115) + '🎨'), { command: 'set owner.info ' + 'a'.repeat(115) + '🎨' }, '119 bytes');
  for (const raw of ['', '   ', 'a'.repeat(120), 'a'.repeat(116) + '🎨', 'line\nbreak', 'tab\there', 'x\u007f', null]) {
    assert.deepStrictEqual(ok('owner.info', raw), { problem: why }, JSON.stringify(raw));
  }
});

test('commandFor: repeat is on or off, nothing else', () => {
  assert.deepStrictEqual(ok('repeat', 'on'), { command: 'set repeat on' });
  assert.deepStrictEqual(ok('repeat', 'off'), { command: 'set repeat off' });
  for (const raw of ['', 'ON', 'yes', ' off', null]) {
    assert.deepStrictEqual(ok('repeat', raw), { problem: 'Repeat (forward packets): choose on or off.' }, String(raw));
  }
});

test('commandFor: a name of 1 to 31 bytes without the characters isValidName refuses, trimmed', () => {
  const why = 'Name: 1 to 31 bytes, without [ ] \\ : , ? or *.';
  assert.deepStrictEqual(ok('name', 'Kunsthall 🎨'), { command: 'set name Kunsthall 🎨' });
  assert.deepStrictEqual(ok('name', '  Hill Top  '), { command: 'set name Hill Top' });
  assert.deepStrictEqual(ok('name', 'a'.repeat(31)), { command: 'set name ' + 'a'.repeat(31) });
  assert.deepStrictEqual(ok('name', 'a'.repeat(27) + '🎨'), { command: 'set name ' + 'a'.repeat(27) + '🎨' }, '31 bytes');
  for (const raw of ['', '   ', 'a'.repeat(32), 'a'.repeat(28) + '🎨', null]) assert.deepStrictEqual(ok('name', raw), { problem: why }, String(raw));
  for (const c of ['[', ']', '\\', ':', ',', '?', '*']) assert.deepStrictEqual(ok('name', 'Hill' + c), { problem: why }, c);
  assert.deepStrictEqual(ok('name', 'Hill\tTop'), { problem: why }, 'one line');
});

test('commandFor: every command it builds is one the console sends', () => {
  for (const [k, raw] of [['advert.interval', '240'], ['flood.advert.interval', '168'], ['flood.max', '64'], ['repeat', 'off'],
    ['name', 'a'.repeat(31)], ['name', 'Pass word'], ['name', '🎨'.repeat(7)], ['path.hash.mode', '2'], ['loop.detect', 'moderate'],
    ['flood.max.unscoped', '3'], ['txdelay', '1.234'], ['direct.txdelay', '0.3'], ['rxdelay', '19.999'], ['owner.info', 'ø'.repeat(59) + 'x'],
    ['owner.info', 'my token|secret password']]) {
    const out = ok(k, raw);
    assert.ok(out.command, k + ' ' + raw);
    assert.strictEqual(SES.commandProblem(out.command), '', out.command);
  }
});

// --- the value a get reply gives ---

test('readValue: a get reply\'s value as the field takes it; null for an error or a value the field cannot hold', () => {
  const rv = (k, reply) => ST.readValue(byKey(k), reply);
  // Whole numbers: the get answers what a set takes (advert.interval in
  // minutes, though the node keeps half), whatever the field's bounds.
  assert.deepStrictEqual(['> 62', '> 0', '> 120\r\n', '> 255', '> 007'].map((r) => rv('flood.advert.interval', r)), ['62', '0', '120', '255', '7']);
  assert.strictEqual(rv('advert.interval', '> 120'), '120');
  for (const r of ['> x', '> -1', '> 1.5', '> 1000', '> ', '>62', '62', ' > 62', 'unknown config: flood.advert.interval', '', null, undefined, 62]) {
    assert.strictEqual(rv('flood.advert.interval', r), null, String(r));
  }
  // Decimals: StrHelper::ftoa's up to seven places, back to the three a set takes.
  assert.deepStrictEqual(['> 0.5', '> 0.2999999', '> 0.0', '> 2.0', '> 1.2345678', '> 20.0'].map((r) => rv('txdelay', r)),
    ['0.5', '0.3', '0', '2', '1.235', '20']);
  for (const r of ['> 1,2', '> .5', '> -0.5', '> 100.0', '> 1.', '> x', 'Error, must be 0-2']) assert.strictEqual(rv('txdelay', r), null, r);
  // Choices: one of the field's own only.
  assert.deepStrictEqual([rv('repeat', '> on'), rv('repeat', '> off'), rv('loop.detect', '> moderate'), rv('path.hash.mode', '> 1'), rv('path.hash.mode', '> 0 ')],
    ['on', 'off', 'moderate', '1', '0']);
  for (const [k, r] of [['repeat', '> maybe'], ['path.hash.mode', '> 3'], ['loop.detect', '> Strict'], ['repeat', 'off']]) assert.strictEqual(rv(k, r), null, k + ' ' + r);
  // Texts as the node holds them: inner and end spaces and | (a new line on
  // the node) kept, only the line end dropped.
  assert.deepStrictEqual([rv('name', '> Fake Hill'), rv('name', '> '), rv('owner.info', '> Ann | 555 '), rv('owner.info', '> a|b\n')],
    ['Fake Hill', '', 'Ann | 555 ', 'a|b']);
  assert.strictEqual(rv('name', 'Fake Hill'), null);
});

test('nowText: the node\'s value in the setting\'s unit, and when it was read', () => {
  const nt = (k, v, clock) => ST.nowText(byKey(k), v, clock);
  assert.strictEqual(nt('flood.advert.interval', '62', '16:05:12'), 'On the node: 62 hours · read 16:05:12');
  assert.strictEqual(nt('advert.interval', '120', '16:05:12'), 'On the node: 120 minutes · read 16:05:12');
  assert.strictEqual(nt('advert.interval', '0', '16:05:12'), 'On the node: 0 (off) · read 16:05:12');
  assert.strictEqual(nt('flood.max', '0', ''), 'On the node: 0 hops', 'flood.max has no off; no time, no read part');
  assert.strictEqual(nt('flood.max', '1', ''), 'On the node: 1 hop');
  assert.strictEqual(nt('flood.max.unscoped', '255', ''), 'On the node: 255 hops');
  assert.strictEqual(nt('path.hash.mode', '1', '09:00:00'), 'On the node: 1: 2 bytes · read 09:00:00');
  assert.strictEqual(nt('repeat', 'off', ''), 'On the node: off');
  assert.strictEqual(nt('loop.detect', 'strict', ''), 'On the node: strict');
  assert.strictEqual(nt('txdelay', '0.5', ''), 'On the node: 0.5');
  assert.strictEqual(nt('name', 'Fake Hill', ''), 'On the node: Fake Hill');
  assert.strictEqual(nt('owner.info', '', ''), 'On the node: (empty)');
});

// --- the rows on a fake box ---

function fakeBox() {
  const b = { runs: [], fills: [], problems: [], tracked: [], showFns: [], replyFns: [] };
  b.run = (c) => b.runs.push(c);
  b.fill = (c) => b.fills.push(c);
  b.problem = (t) => b.problems.push(t);
  b.track = (els) => { b.tracked = b.tracked.concat(els); };
  b.onShow = (fn) => b.showFns.push(fn);
  b.onReply = (fn) => b.replyFns.push(fn);
  // As cli.js: show(node) on each show, '' when hidden; a reply as
  // (command, text, node).
  b.show = (node) => b.showFns.forEach((fn) => fn(node));
  b.reply = (command, text, node) => b.replyFns.forEach((fn) => fn(command, text, node));
  return b;
}

function find(el, testid, out) {
  out = out || [];
  if (el.getAttribute && el.getAttribute('data-testid') === testid) out.push(el);
  (el.children || []).forEach((c) => find(c, testid, out));
  return out;
}

function mounted(data) {
  const win = fakeWin();
  // A new element is shown, as in a browser (the fake's start hidden, as
  // the page's own elements do).
  win.document.createElement = ((make) => (tag) => { const e = make(tag); e.hidden = false; return e; })(win.document.createElement);
  const box = fakeBox();
  ST.mount(win, box, data);
  const list = win.el('console-cli-settings-rows').children;
  const rows = list.filter((r) => r.tag === 'form');
  const row = (k) => rows.filter((r) => r.getAttribute('data-key') === k)[0];
  const part = (k, id) => find(row(k), id)[0];
  return { win, box, list, rows, row, part };
}

test('mount: each group\'s heading before its rows, in order; each row shows its command name', () => {
  const m = mounted();
  assert.deepStrictEqual(m.list.map((e) => e.tag === 'h4' ? '# ' + e.textContent : e.tag === 'details' ? '? help' : e.getAttribute('data-key')), [
    '# Adverts', 'advert.interval', 'flood.advert.interval', 'path.hash.mode',
    '# Forwarding', 'repeat', 'flood.max', 'flood.max.unscoped', 'loop.detect',
    '# Timing', 'txdelay', 'direct.txdelay', 'rxdelay',
    '# Node', 'name', 'owner.info',
    '? help',
  ]);
  assert.ok(m.list.filter((e) => e.tag === 'h4').every((h) => h.getAttribute('data-testid') === 'console-settings-group' && h.className === 'console-settings-group'));
  for (const s of ST.SETTINGS) {
    const key = m.part(s.key, 'console-setting-key');
    assert.deepStrictEqual([key.tag, key.className, key.textContent], ['code', 'console-setting-key', s.key], s.key);
  }
});

test('mount: one form per setting, in order, with its label, the node\'s value (none yet), value field, Read and Fill in', () => {
  const m = mounted();
  assert.deepStrictEqual(m.rows.map((r) => [r.tag, r.getAttribute('data-key'), r.getAttribute('data-testid')]),
    ST.SETTINGS.map((s) => ['form', s.key, 'console-setting']));
  assert.deepStrictEqual(m.rows.map((r) => find(r, 'console-setting-label')[0].textContent), ST.SETTINGS.map((s) => s.label));
  assert.deepStrictEqual(m.rows.map((r) => find(r, 'console-setting-hint').length), ST.SETTINGS.map(() => 0), 'the help texts are in the closed group');
  for (const s of ST.SETTINGS) {
    const label = m.part(s.key, 'console-setting-label'), value = m.part(s.key, 'console-setting-value');
    const now = m.part(s.key, 'console-setting-now');
    assert.deepStrictEqual([now.tag, now.className, now.getAttribute('id'), now.hidden, now.textContent],
      ['p', 'console-setting-now', 'console-setting-' + s.key.replace(/\./g, '-') + '-now', true, ''], s.key + ': nothing read yet');
    assert.strictEqual(value.getAttribute('aria-describedby'), now.getAttribute('id'), s.key + ': the field is described by the node\'s value');
    assert.deepStrictEqual(m.row(s.key).children.map((c) => c.getAttribute('data-testid') || c.className),
      ['console-setting-label', 'console-setting-key', 'console-setting-now', 'console-setting-controls'], s.key + ': the value under the name');
    assert.strictEqual(label.getAttribute('for'), value.getAttribute('id'), s.key + ': the label names its field');
    assert.strictEqual(value.tag, s.kind === 'choice' ? 'select' : 'input', s.key);
    assert.deepStrictEqual([m.part(s.key, 'console-setting-read').getAttribute('type'), m.part(s.key, 'console-setting-read').textContent], ['button', 'Read']);
    assert.deepStrictEqual([m.part(s.key, 'console-setting-fill').getAttribute('type'), m.part(s.key, 'console-setting-fill').textContent], ['submit', 'Fill in']);
  }
  assert.strictEqual(m.part('advert.interval', 'console-setting-value').getAttribute('inputmode'), 'numeric');
  assert.strictEqual(m.part('name', 'console-setting-value').getAttribute('inputmode'), null);
  assert.strictEqual(m.part('owner.info', 'console-setting-value').getAttribute('inputmode'), null);
  assert.strictEqual(m.part('txdelay', 'console-setting-value').getAttribute('inputmode'), null,
    'a phone\'s decimal pad shows the locale\'s comma, which the firmware cannot read');
  assert.deepStrictEqual(m.part('repeat', 'console-setting-value').children.map((o) => [o.value, o.textContent]),
    [['', 'Choose…'], ['on', 'on'], ['off', 'off']]);
  assert.deepStrictEqual(m.part('path.hash.mode', 'console-setting-value').children.map((o) => [o.value, o.textContent]),
    [['', 'Choose…'], ['0', '0: 1 byte'], ['1', '1: 2 bytes'], ['2', '2: 3 bytes']]);
  assert.deepStrictEqual(m.part('loop.detect', 'console-setting-value').children.map((o) => o.value), ['', 'off', 'minimal', 'moderate', 'strict']);
  assert.strictEqual(m.box.tracked.length, ST.SETTINGS.length * 2, 'every Read and Fill in waits with Send');
  assert.ok(m.box.tracked.every((b) => b.tag === 'button'));
});

test('the help texts in one closed group after the rows, each under its setting\'s name', () => {
  const m = mounted();
  const help = m.list[m.list.length - 1];
  assert.deepStrictEqual([help.tag, help.getAttribute('data-testid'), help.className, help.open === true],
    ['details', 'console-settings-help', 'console-more console-settings-help', false]);
  const [summary, dl] = help.children;
  assert.deepStrictEqual([help.children.length, summary.tag, summary.textContent, dl.tag], [2, 'summary', 'What each setting does and its limits', 'dl']);
  const hints = [
    'Minutes, 60 to 240, or 0 for off. The node keeps it in steps of 2 minutes.',
    'Hours, 3 to 168, or 0 for off.',
    'Only how this node\'s own adverts carry its ID. Firmware 1.13 and older drops packets with 2- or 3-byte path hashes.',
    'Off: the node stops forwarding packets for others, but still answers you.',
    'Hops, 0 to 64.',
    'Hops, 0 to 64, for packets without a scope. A new node starts at 64, so it counts only when it is lower than Max flood hops.',
    'Drops flood packets that already carry this node\'s ID: minimal at 4 times, moderate at 2, strict at 1 (with 1-byte hashes).',
    'A factor from 0 to 2 (default 0.5) for the random wait before forwarding a flood packet. Higher: fewer collisions, more delay. 0: no wait.',
    'A factor from 0 to 2 (default 0.3) for the same wait before forwarding a direct packet.',
    'A base from 0 to 20 (default 0). Flood packets heard weakly wait before they are handled, so strong paths forward first.',
    'Up to 31 bytes, without [ ] \\ : , ? or *. Other nodes see the new name with its next advert.',
    'Up to 119 bytes. | starts a new line.',
  ];
  assert.deepStrictEqual(dl.children.map((e) => [e.tag, e.textContent]),
    [].concat.apply([], ST.SETTINGS.map((s, i) => [['dt', s.label + ' (' + s.key + ')'], ['dd', hints[i]]])));
  assert.deepStrictEqual(ST.SETTINGS.map((s) => s.hint), hints, 'from the settings list');
});

test('a get reply puts the node\'s value in the setting\'s field and under its name, with when it was read', () => {
  const AT = new Date(2026, 11, 10, 16, 5, 12).getTime();
  const m = mounted({ D: DA, now: () => AT });
  const now = (k) => m.part(k, 'console-setting-now'), val = (k) => m.part(k, 'console-setting-value');
  m.box.reply('get flood.max', '> 8', 'N1');
  assert.deepStrictEqual([val('flood.max').value, now('flood.max').hidden], ['', true], 'no node shown yet');
  m.box.show('N1');
  val('flood.max').value = '30';
  m.box.reply('get flood.advert.interval', '> 62', 'N1');
  m.box.reply('get flood.max', '> 8', 'N1');
  m.box.reply('get repeat', '> off', 'N1');
  m.box.reply('get txdelay', '> 0.2999999', 'N1');
  assert.deepStrictEqual([val('flood.advert.interval').value, now('flood.advert.interval').textContent, now('flood.advert.interval').hidden],
    ['62', 'On the node: 62 hours · read 16:05:12', false]);
  assert.deepStrictEqual([val('flood.max').value, now('flood.max').textContent], ['8', 'On the node: 8 hops · read 16:05:12'],
    'a value not typed by hand (no input event) is the node\'s now');
  assert.deepStrictEqual([val('repeat').value, now('repeat').textContent], ['off', 'On the node: off · read 16:05:12']);
  assert.deepStrictEqual([val('txdelay').value, now('txdelay').textContent], ['0.3', 'On the node: 0.3 · read 16:05:12']);
  // Not a value for a row: an error, another node, a set, no such row.
  val('name').value = 'Typed';
  m.box.reply('get name', 'unknown config: name', 'N1');
  m.box.reply('get name', '> Other', 'N2');
  m.box.reply('set name', '> X', 'N1');
  m.box.reply('get name.x', '> X', 'N1');
  m.box.reply('get constructor', '> X', 'N1');
  m.box.reply('get  name', '> X', 'N1');
  assert.deepStrictEqual([val('name').value, now('name').hidden, now('name').textContent], ['Typed', true, '']);
  // A value that was read stays until the next read says otherwise.
  m.box.reply('get repeat', 'Error', 'N1');
  assert.deepStrictEqual([val('repeat').value, now('repeat').textContent], ['off', 'On the node: off · read 16:05:12']);
  // The same node again keeps them; another node, or none, clears every field.
  m.box.show('N1');
  assert.deepStrictEqual([val('flood.max').value, val('name').value, now('flood.max').hidden], ['8', 'Typed', false]);
  m.box.show('N2');
  assert.ok(ST.SETTINGS.every((s) => val(s.key).value === '' && now(s.key).hidden === true && now(s.key).textContent === ''), 'cleared for N2');
  m.box.reply('get flood.max', '> 9', 'N2');
  assert.strictEqual(val('flood.max').value, '9');
  m.box.show('');
  assert.deepStrictEqual([val('flood.max').value, now('flood.max').hidden, now('flood.max').textContent], ['', true, ''], 'cleared when hidden');
  assert.deepStrictEqual([m.box.runs, m.box.fills, m.box.problems], [[], [], []], 'a reply sends and fills in nothing');
});

test('a set the node took says so in its row: the value sent, when, and Read to check; the field as it was', () => {
  const AT = new Date(2026, 11, 10, 16, 7, 1).getTime();
  const m = mounted({ D: DA, now: () => AT });
  const now = (k) => m.part(k, 'console-setting-now'), val = (k) => m.part(k, 'console-setting-value');
  m.box.show('N1');
  m.box.reply('get advert.interval', '> 60', 'N1');
  val('advert.interval').value = '121';
  // The node may keep another value (advert.interval in steps of 2
  // minutes), so the line says what was sent and asks for a Read.
  m.box.reply('set advert.interval 121', 'OK', 'N1');
  assert.deepStrictEqual([now('advert.interval').textContent, now('advert.interval').hidden, val('advert.interval').value],
    ['Set to 121 minutes at 16:07:01 · Read to check', false, '121']);
  m.box.reply('set path.hash.mode 1', 'OK', 'N1');
  m.box.reply('set flood.max.unscoped 8', 'OK - saved', 'N1');
  m.box.reply('set name Hill Top', 'OK', 'N1');
  m.box.reply('set owner.info Ann | 555', 'OK', 'N1');
  m.box.reply('set advert.interval 0', 'OK', 'N1');
  assert.deepStrictEqual(['path.hash.mode', 'flood.max.unscoped', 'flood.max', 'name', 'owner.info', 'advert.interval'].map((k) => now(k).textContent), [
    'Set to 1: 2 bytes at 16:07:01 · Read to check', 'Set to 8 hops at 16:07:01 · Read to check', '',
    'Set to Hill Top at 16:07:01 · Read to check', 'Set to Ann | 555 at 16:07:01 · Read to check', 'Set to 0 (off) at 16:07:01 · Read to check']);
  // A value the rows would not send (typed on Terminal): changed, without it.
  m.box.reply('set flood.max abc', 'OK', 'N1');
  assert.deepStrictEqual([now('flood.max').textContent, now('flood.max').hidden], ['Changed at 16:07:01 · Read to check', false]);
  // Refused, another node's, no value, not a row, or not a set: nothing.
  m.box.reply('set repeat off', 'Error, bad value', 'N1');
  m.box.reply('set repeat off', 'OK', 'N2');
  m.box.reply('set repeat', 'OK', 'N1');
  m.box.reply('set repeat.x off', 'OK', 'N1');
  m.box.reply('xet repeat off', 'OK', 'N1');
  m.box.reply('reset repeat off', 'OK', 'N1');
  m.box.reply('set repeat off', 'OKAY', 'N1');
  m.box.reply('set repeat off', ' OK', 'N1');
  assert.deepStrictEqual([now('repeat').hidden, now('repeat').textContent, val('repeat').value], [true, '', '']);
  // A Read after it says the node's value again.
  m.box.reply('get advert.interval', '> 120', 'N1');
  assert.strictEqual(now('advert.interval').textContent, 'On the node: 120 minutes · read 16:07:01');
  // Without the kit's clock, no time.
  const n = mounted();
  n.box.show('N1');
  n.box.reply('set flood.max 8', 'OK', 'N1');
  n.box.reply('set flood.max.unscoped x', 'OK', 'N1');
  assert.deepStrictEqual([n.part('flood.max', 'console-setting-now').textContent, n.part('flood.max.unscoped', 'console-setting-now').textContent],
    ['Set to 8 hops · Read to check', 'Changed · Read to check']);
  assert.deepStrictEqual([m.box.runs, m.box.fills, m.box.problems], [[], [], []], 'a reply sends and fills in nothing');
});

test('what is typed in a field after its Read is kept when the reply comes; the line still says the node\'s value', () => {
  const AT = new Date(2026, 11, 10, 16, 9, 30).getTime();
  const m = mounted({ D: DA, now: () => AT });
  const now = (k) => m.part(k, 'console-setting-now'), val = (k) => m.part(k, 'console-setting-value');
  const read = (k) => m.part(k, 'console-setting-read').fire('click');
  m.box.show('N1');
  // Typed while the Read runs: the reply leaves it.
  read('flood.max');
  val('flood.max').value = '30';
  val('flood.max').fire('input');
  m.box.reply('get flood.max', '> 8', 'N1');
  assert.deepStrictEqual([val('flood.max').value, now('flood.max').textContent], ['30', 'On the node: 8 hops · read 16:09:30']);
  // Read again asks for the node's value: the reply fills the field.
  read('flood.max');
  m.box.reply('get flood.max', '> 8', 'N1');
  assert.strictEqual(val('flood.max').value, '8');
  // A choice picked after its Read (its change event) is kept too.
  read('repeat');
  val('repeat').value = 'off';
  val('repeat').fire('change');
  m.box.reply('get repeat', '> on', 'N1');
  assert.deepStrictEqual([val('repeat').value, now('repeat').textContent], ['off', 'On the node: on · read 16:09:30']);
  // A get typed on Terminal fills a field nobody typed in, and keeps one
  // that was typed in.
  m.box.reply('get name', '> Fake Hill', 'N1');
  val('owner.info').value = 'mine';
  val('owner.info').fire('input');
  m.box.reply('get owner.info', '> theirs', 'N1');
  assert.deepStrictEqual([val('name').value, val('owner.info').value, now('owner.info').textContent],
    ['Fake Hill', 'mine', 'On the node: theirs · read 16:09:30']);
  // Another node clears what was typed: its first reply fills the field.
  m.box.show('N2');
  m.box.reply('get owner.info', '> other', 'N2');
  assert.strictEqual(val('owner.info').value, 'other');
  assert.deepStrictEqual(m.box.runs, ['get flood.max', 'get flood.max', 'get repeat']);
});

test('setText: the value sent in the setting\'s unit, when, and Read to check; "Changed" for a value the rows would not send', () => {
  const st = (k, v, clock) => ST.setText(byKey(k), v, clock);
  assert.strictEqual(st('flood.advert.interval', '47', '09:00:00'), 'Set to 47 hours at 09:00:00 · Read to check');
  assert.strictEqual(st('repeat', 'off', ''), 'Set to off · Read to check');
  assert.strictEqual(st('txdelay', '0.5', ''), 'Set to 0.5 · Read to check');
  assert.strictEqual(st('loop.detect', 'strict', ''), 'Set to strict · Read to check');
  for (const [k, v] of [['repeat', 'yes'], ['path.hash.mode', '3'], ['flood.max', '65'], ['txdelay', '1,2'], ['name', 'a:b'], ['owner.info', '']]) {
    assert.strictEqual(st(k, v, '09:00:00'), 'Changed at 09:00:00 · Read to check', k + ' ' + v);
  }
});

test('without the view kit\'s clock, the node\'s value shows without its time', () => {
  for (const data of [undefined, null, { D: DA }, { now: () => 1 }]) {
    const m = mounted(data);
    m.box.show('N1');
    m.box.reply('get flood.max', '> 8', 'N1');
    assert.deepStrictEqual([m.part('flood.max', 'console-setting-value').value, m.part('flood.max', 'console-setting-now').textContent],
      ['8', 'On the node: 8 hops'], JSON.stringify(data));
  }
});

test('Read sends the setting\'s get through the box; nothing else', () => {
  const m = mounted();
  m.part('flood.advert.interval', 'console-setting-read').fire('click');
  m.part('repeat', 'console-setting-read').fire('click');
  assert.deepStrictEqual(m.box.runs, ['get flood.advert.interval', 'get repeat']);
  assert.deepStrictEqual([m.box.fills, m.box.problems], [[], []]);
});

test('Fill in (the form\'s submit, so Enter too) fills in a valid set command, or says why; it never submits the page', () => {
  const m = mounted();
  m.part('advert.interval', 'console-setting-value').value = '120';
  m.row('advert.interval').fire('submit');
  assert.strictEqual(m.row('advert.interval').prevented, true);
  m.part('repeat', 'console-setting-value').value = 'off';
  m.row('repeat').fire('submit');
  assert.deepStrictEqual(m.box.fills, ['set advert.interval 120', 'set repeat off']);
  m.part('flood.max', 'console-setting-value').value = '300';
  m.row('flood.max').fire('submit');
  assert.strictEqual(m.row('flood.max').prevented, true);
  assert.deepStrictEqual(m.box.fills.length, 2, 'not filled in');
  m.part('txdelay', 'console-setting-value').value = '1,2';
  m.row('txdelay').fire('submit');
  m.part('txdelay', 'console-setting-value').value = '1.2';
  m.row('txdelay').fire('submit');
  m.part('path.hash.mode', 'console-setting-value').value = '1';
  m.row('path.hash.mode').fire('submit');
  assert.deepStrictEqual(m.box.fills.slice(2), ['set txdelay 1.2', 'set path.hash.mode 1']);
  assert.deepStrictEqual(m.box.problems, ['Max flood hops: a whole number of hops from 0 to 64.',
    'Flood retransmit delay: a number from 0 to 2; use a point for decimals, as in 0.5.']);
  assert.deepStrictEqual(m.box.runs, [], 'nothing sent');
});

// --- the rows on the real box ---

test('on the real command box: Read runs and its reply fills the row, Fill in fills the box for Send, and the rows wait while a command runs', async () => {
  const win = fakeWin();
  const feed = fakeFeed();
  const d = deferred();
  const outs = [d];
  const commands = [];
  const box = CLI.mount(win, {
    api: () => 'api', feed, MS, commandProblem: SES.commandProblem,
    session: { tryLock: () => 0, now: () => 1, sleep: () => 0, setTimer: () => 0, clearTimer: () => 0, random: () => 0 },
    createSession() {
      return { async command(observer, text) { commands.push(text); return outs.shift().p; } };
    },
    onRunning() {}, onSignedOut() {}, onLocked() {},
  });
  ST.mount(win, box);
  box.show({ account: 'acc' }, 'a1'.repeat(32), [{ id: 'B0'.repeat(32), name: 'Bench', iata: '', snr: 7, leftMs: 36000, cli: true }], 3000, '');
  const rows = win.el('console-cli-settings-rows').children.filter((r) => r.tag === 'form');
  const part = (k, id) => find(rows.filter((r) => r.getAttribute('data-key') === k)[0], id)[0];
  part('name', 'console-setting-value').value = 'Hill Top';
  rows.filter((r) => r.getAttribute('data-key') === 'name')[0].fire('submit');
  assert.strictEqual(win.el('console-cli-text').value, 'set name Hill Top');
  part('flood.max', 'console-setting-read').fire('click');
  await settle();
  assert.deepStrictEqual(commands, ['get flood.max']);
  assert.ok(ST.SETTINGS.every((s) => part(s.key, 'console-setting-read').disabled && part(s.key, 'console-setting-fill').disabled), 'waiting');
  d.resolve({ outcome: 'reply', text: '> 8', ms: 900 });
  await settle();
  assert.ok(ST.SETTINGS.every((s) => !part(s.key, 'console-setting-read').disabled), 'back');
  assert.strictEqual(win.el('console-cli-text').value, 'set name Hill Top', 'the read kept what was filled in');
  assert.deepStrictEqual([part('flood.max', 'console-setting-value').value, part('flood.max', 'console-setting-now').textContent],
    ['8', 'On the node: 8 hops'], 'the reply in the row');
  assert.strictEqual(part('name', 'console-setting-value').value, 'Hill Top', 'the other rows as they were');
});

test('settings.js has no HTML sink and no storage of its own', () => {
  const src = require('fs').readFileSync(require('path').join(__dirname, 'admin-console/settings.js'), 'utf8');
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
