#!/usr/bin/env node
/* #2112 — createDrawTickets (public/roles.js): only the newest request may
 * draw. The one helper behind analytics.js's _takeDrawTicket (#1881, #2109),
 * the Live node panel and Compare. Runs the real roles.js in a vm.
 * The pages' use of it is covered by test-issue-2112-late-answers-e2e.js.
 */
'use strict';
const vm = require('vm');
const fs = require('fs');
const path = require('path');

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + e.message); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }

const ctx = {
  window: { addEventListener() {}, dispatchEvent() {} },
  document: {
    readyState: 'complete', documentElement: { style: {} }, head: { appendChild() {} },
    createElement: () => ({ style: {}, addEventListener() {} }),
    getElementById: () => null, querySelectorAll: () => [], addEventListener() {},
  },
  fetch: () => new Promise(() => {}), // the client config never answers here
  console, setTimeout, clearTimeout,
};
vm.createContext(ctx);
vm.runInContext(fs.readFileSync(path.join(__dirname, 'public/roles.js'), 'utf8'), ctx, { filename: 'roles.js' });
const create = ctx.window.createDrawTickets;

console.log('\n=== #2112 createDrawTickets (public/roles.js) ===');

test('roles.js defines window.createDrawTickets', () => {
  assert(typeof create === 'function', typeof create);
});

test('a ticket is live until a newer one is taken', () => {
  const t = create();
  const a = t.take();
  assert(a() === true, 'the newest ticket is live');
  const b = t.take();
  assert(a() === false, 'an older ticket is not live');
  assert(b() === true, 'the newer ticket is live');
});

test('A -> B -> A: the second A is a new ticket; the first A and B stay dead', () => {
  const t = create();
  const a1 = t.take(), b = t.take(), a2 = t.take();
  assert(!a1() && !b() && a2(), [a1(), b(), a2()].join(','));
});

test('retire() kills every ticket taken so far; a later take is live', () => {
  const t = create();
  const a = t.take();
  t.retire();
  assert(a() === false, 'retired');
  const b = t.take();
  assert(b() === true && a() === false, 'a new request after retire draws');
});

test('stillShown is asked on every check, not once', () => {
  const t = create();
  let shown = true, asked = 0;
  const a = t.take(() => { asked++; return shown; });
  assert(a() === true, 'shown and newest');
  shown = false;
  assert(a() === false, 'no longer shown');
  shown = true;
  assert(a() === true, 'shown again (the same tab reopened with no newer load)');
  assert(asked === 3, 'asked ' + asked + ' times');
});

test('stillShown is not asked for a ticket that is already superseded', () => {
  const t = create();
  let asked = 0;
  const a = t.take(() => { asked++; return true; });
  t.take();
  assert(a() === false && asked === 0, 'asked ' + asked);
});

test('stillShown returning a truthy non-boolean still gives a boolean', () => {
  const t = create();
  const a = t.take(() => 'scopes');
  assert(a() === true, String(a()));
  const b = t.take(() => 0);
  assert(b() === false, String(b()));
});

test('each createDrawTickets() is independent (Live and Compare do not retire each other)', () => {
  const live = create(), compare = create();
  const l = live.take(), c = compare.take();
  compare.retire();
  compare.take();
  assert(l() === true, 'Live ticket untouched by Compare');
  assert(c() === false, 'Compare ticket retired');
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
