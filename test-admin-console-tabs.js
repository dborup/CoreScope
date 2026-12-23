#!/usr/bin/env node
/* test-admin-console-tabs.js — the admin console's tabs:
 * the five tabs and their panels, the landing tab, the fixed command line on
 * the three command tabs, the line before access, and the keyboard.
 * admin-console/tabs.js against the fake document of
 * tests/admin-console-fakes.js; no browser. */
'use strict';

const assert = require('assert');
const TB = require('./admin-console/tabs.js');
const { fakeWin } = require('./tests/admin-console-fakes.js');

let passed = 0, failed = 0;
const tests = [];
function test(name, fn) { tests.push([name, fn]); }

const HILL = 'b3922ffaef27ee0a3aff04ffa07bea840e3e65bd5a814e67130a11970b806e36';
const VALLEY = 'cd'.repeat(32);
const NAMES = ['overview', 'terminal', 'settings', 'scopes', 'access'];

function mountTabs() {
  const win = fakeWin();
  const told = [];
  const tabs = TB.mount(win, { onSelect: (name) => told.push(name) });
  const el = win.el;
  // What the page shows: the tab row, the selected tab, the shown panel, the
  // wait lines, the box's parts and the dock.
  const seen = () => ({
    row: !el('console-tabs').hidden,
    selected: NAMES.filter((n) => el('console-tab-' + n).getAttribute('aria-selected') === 'true'),
    focusable: NAMES.filter((n) => el('console-tab-' + n).getAttribute('tabindex') === '0'),
    panels: NAMES.filter((n) => !el('console-panel-' + n).hidden),
    waits: ['terminal', 'settings', 'scopes'].filter((n) => !el('console-wait-' + n).hidden),
    parts: ['terminal', 'settings', 'scopes'].filter((n) => !el('console-cli-' + n).hidden),
    dock: !el('console-dock').hidden,
    tab: el('console-admin').getAttribute('data-tab'),
  });
  return { win, el, tabs, told, seen };
}

function key(t, name, k) {
  let stopped = false;
  t.el('console-tab-' + name).listeners.keydown.forEach((f) => f({ key: k, preventDefault() { stopped = true; } }));
  return stopped;
}

test('the five tabs in order; only the command tabs carry the command line', () => {
  assert.deepStrictEqual(TB.TABS, NAMES);
  assert.deepStrictEqual(NAMES.map(TB.isCommandTab), [false, true, true, true, false]);
  assert.strictEqual(TB.isCommandTab('nope'), false);
});

test('landing: Terminal for a key enrolled on the node, Access for any other status', () => {
  assert.strictEqual(TB.landing('enrolled'), 'terminal');
  for (const s of ['pending', 'removal_requested', 'changed', '', undefined, null]) assert.strictEqual(TB.landing(s), 'access', String(s));
});

test('the keyboard: arrows go round, Home and End go to the ends, other keys do nothing', () => {
  assert.strictEqual(TB.keyMove('overview', 'ArrowRight'), 'terminal');
  assert.strictEqual(TB.keyMove('access', 'ArrowRight'), 'overview');
  assert.strictEqual(TB.keyMove('overview', 'ArrowLeft'), 'access');
  assert.strictEqual(TB.keyMove('settings', 'ArrowLeft'), 'terminal');
  assert.strictEqual(TB.keyMove('scopes', 'Home'), 'overview');
  assert.strictEqual(TB.keyMove('terminal', 'End'), 'access');
  for (const k of ['Enter', ' ', 'Tab', 'ArrowUp', 'ArrowDown', 'a']) assert.strictEqual(TB.keyMove('terminal', k), '', k);
  assert.strictEqual(TB.keyMove('nope', 'ArrowRight'), '');
});

test('no node: no tab row and no panel; a node: the row, and Access with its panel', () => {
  const t = mountTabs();
  assert.deepStrictEqual(t.seen(), { row: false, selected: ['access'], focusable: ['access'], panels: [], waits: ['terminal', 'settings', 'scopes'],
    parts: [], dock: false, tab: '' });
  t.tabs.node(HILL);
  assert.deepStrictEqual(t.seen(), { row: true, selected: ['access'], focusable: ['access'], panels: ['access'], waits: ['terminal', 'settings', 'scopes'],
    parts: [], dock: false, tab: 'access' });
  assert.deepStrictEqual(t.told, ['access']);
  assert.strictEqual(t.tabs.current(), 'access');
  t.tabs.node('');
  assert.deepStrictEqual([t.seen().row, t.seen().panels, t.seen().tab], [false, [], '']);
  assert.deepStrictEqual(t.told, ['access', '']);
});

test('a tap on a tab shows its panel, says which, and marks it picked', () => {
  const t = mountTabs();
  t.tabs.node(HILL);
  t.el('console-tab-overview').fire('click');
  assert.deepStrictEqual([t.seen().selected, t.seen().focusable, t.seen().panels, t.seen().tab], [['overview'], ['overview'], ['overview'], 'overview']);
  assert.deepStrictEqual(t.told, ['access', 'overview']);
  // The same tab again: nothing new to say.
  t.el('console-tab-overview').fire('click');
  assert.deepStrictEqual(t.told, ['access', 'overview']);
  // Picked: the key's status no longer moves the user.
  t.tabs.land(HILL, 'enrolled');
  assert.strictEqual(t.tabs.current(), 'overview');
});

test('landing moves to Terminal once, when the key first reads enrolled, and only for the node shown', () => {
  const t = mountTabs();
  t.tabs.node(HILL);
  t.tabs.land(VALLEY, 'enrolled');
  assert.strictEqual(t.tabs.current(), 'access', 'another node');
  t.tabs.land(HILL, 'enrolled');
  assert.strictEqual(t.tabs.current(), 'terminal');
  assert.deepStrictEqual(t.told, ['access', 'terminal']);
  // Once only: a later status does not move it again.
  t.el('console-tab-access').fire('click');
  const u = mountTabs();
  u.tabs.node(HILL);
  u.tabs.land(HILL, 'pending');
  assert.strictEqual(u.tabs.current(), 'access');
  u.tabs.land(HILL, 'enrolled');
  assert.strictEqual(u.tabs.current(), 'access', 'the first status decided it');
  // Another node starts over: Access, unpicked, landing again.
  t.el('console-tab-overview').fire('click');
  t.tabs.node(VALLEY);
  assert.strictEqual(t.tabs.current(), 'access');
  t.tabs.land(VALLEY, 'enrolled');
  assert.strictEqual(t.tabs.current(), 'terminal');
  // The same node again changes nothing.
  t.tabs.node(VALLEY);
  assert.strictEqual(t.tabs.current(), 'terminal');
});

test('the box: before it shows, the command tabs say so; shown, the parts and the dock on the command tabs only', () => {
  const t = mountTabs();
  t.tabs.node(HILL);
  t.el('console-tab-settings').fire('click');
  assert.deepStrictEqual([t.seen().waits, t.seen().parts, t.seen().dock], [['terminal', 'settings', 'scopes'], [], false]);
  t.tabs.box({ shown: true, usable: true });
  assert.deepStrictEqual([t.seen().waits, t.seen().parts, t.seen().dock], [[], ['terminal', 'settings', 'scopes'], true]);
  for (const [name, dock] of [['terminal', true], ['scopes', true], ['overview', false], ['access', false]]) {
    t.el('console-tab-' + name).fire('click');
    assert.strictEqual(t.seen().dock, dock, name);
  }
  // Shown with no observer that passes CLI replies on: the dock says so,
  // and the parts wait.
  t.el('console-tab-terminal').fire('click');
  t.tabs.box({ shown: true, usable: false });
  assert.deepStrictEqual([t.seen().waits, t.seen().parts, t.seen().dock], [[], [], true]);
  // Hidden again (a check runs, the keys locked): the lines come back.
  t.tabs.box({ shown: false, usable: false });
  assert.deepStrictEqual([t.seen().waits, t.seen().parts, t.seen().dock], [['terminal', 'settings', 'scopes'], [], false]);
  // Any other value reads as hidden.
  t.tabs.box(null);
  assert.deepStrictEqual([t.seen().parts, t.seen().dock], [[], false]);
  t.tabs.box({ shown: 1, usable: 'yes' });
  assert.deepStrictEqual([t.seen().parts, t.seen().dock], [[], false]);
  // No node: no dock, whatever the box.
  t.tabs.box({ shown: true, usable: true });
  t.tabs.node('');
  assert.strictEqual(t.seen().dock, false);
});

test('the line before access opens Access, as a pick, and puts the focus on its tab', () => {
  for (const name of ['terminal', 'settings', 'scopes']) {
    const t = mountTabs();
    t.tabs.node(HILL);
    let focused = '';
    NAMES.forEach((n) => { t.el('console-tab-' + n).focus = () => { focused = n; }; });
    t.el('console-tab-' + name).fire('click');
    t.el('console-wait-' + name + '-go').fire('click');
    assert.deepStrictEqual([t.tabs.current(), focused], ['access', 'access'], name);
    t.tabs.land(HILL, 'enrolled');
    assert.strictEqual(t.tabs.current(), 'access', 'picked: no landing');
  }
});

test('arrow keys on a tab move to the next, focus it and pick it; other keys pass', () => {
  const t = mountTabs();
  t.tabs.node(HILL);
  let focused = '';
  NAMES.forEach((n) => { t.el('console-tab-' + n).focus = () => { focused = n; }; });
  assert.strictEqual(key(t, 'access', 'ArrowRight'), true, 'handled');
  assert.deepStrictEqual([t.tabs.current(), focused], ['overview', 'overview']);
  key(t, 'overview', 'End');
  assert.deepStrictEqual([t.tabs.current(), focused], ['access', 'access']);
  assert.strictEqual(key(t, 'access', 'Enter'), false, 'not handled');
  assert.strictEqual(t.tabs.current(), 'access');
  t.tabs.land(HILL, 'enrolled');
  assert.strictEqual(t.tabs.current(), 'access', 'the keyboard is a pick');
});

test('select: a tab by name, picked; an unknown name does nothing', () => {
  const t = mountTabs();
  t.tabs.node(HILL);
  t.tabs.select('scopes');
  assert.strictEqual(t.tabs.current(), 'scopes');
  t.tabs.select('nope');
  t.tabs.select(undefined);
  assert.strictEqual(t.tabs.current(), 'scopes');
  t.tabs.land(HILL, 'enrolled');
  assert.strictEqual(t.tabs.current(), 'scopes');
});

test('count(name, n): a number on the tab and in its name while entries need a look; none at 0 or for anything else', () => {
  const t = mountTabs();
  const badge = () => [t.el('console-tab-access-count').hidden, t.el('console-tab-access-count').textContent, t.el('console-tab-access').getAttribute('aria-label')];
  t.tabs.count('access', 2);
  assert.deepStrictEqual(badge(), [false, '2', 'Access, 2 to check']);
  t.tabs.count('access', 1);
  assert.deepStrictEqual(badge(), [false, '1', 'Access, 1 to check']);
  for (const n of [0, -1, NaN, Infinity, '3', null, undefined]) {
    t.tabs.count('access', 2);
    t.tabs.count('access', n);
    assert.deepStrictEqual(badge(), [true, '', null], String(n));
  }
  t.tabs.count('access', 2.7);
  assert.deepStrictEqual(badge(), [false, '2', 'Access, 2 to check'], 'whole entries');
  t.tabs.count('scopes', 4);
  assert.deepStrictEqual([t.el('console-tab-scopes-count').textContent, t.el('console-tab-scopes').getAttribute('aria-label')], ['4', 'Scopes, 4 to check']);
  t.tabs.count('nope', 3);
  assert.strictEqual(t.el('console-tab-nope-count').textContent, '', 'not a tab');
  // Another node keeps nothing from the one before.
  t.tabs.node(HILL);
  t.tabs.count('access', 1);
  t.tabs.node(VALLEY);
  assert.deepStrictEqual(badge(), [true, '', null]);
});

test('a page without the tab row works: mount gives tabs that do nothing', () => {
  const win = { document: { getElementById: () => null } };
  const tabs = TB.mount(win, {});
  tabs.node(HILL);
  tabs.box({ shown: true, usable: true });
  tabs.land(HILL, 'enrolled');
  tabs.select('scopes');
  tabs.count('access', 1);
  assert.strictEqual(tabs.current(), 'scopes');
});

test('tabs.js has no HTML sink and no storage: the tab is not kept', () => {
  const src = require('fs').readFileSync(require('path').join(__dirname, 'admin-console/tabs.js'), 'utf8');
  for (const re of [/innerHTML/, /outerHTML/, /insertAdjacentHTML/, /document\.write/, /\beval\s*\(/, /new\s+Function\b/,
    /localStorage|sessionStorage|indexedDB|location\.hash|history\./]) {
    assert.ok(!re.test(src), String(re));
  }
});

(async () => {
  for (const [name, fn] of tests) {
    try { await fn(); passed++; console.log('  ✓ ' + name); } catch (e) { failed++; console.log('  ✗ ' + name + '\n    ' + (e && e.stack || e)); }
  }
  console.log(passed + ' passed, ' + failed + ' failed');
  process.exitCode = failed ? 1 : 0;
})();
