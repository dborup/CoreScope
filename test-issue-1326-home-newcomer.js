#!/usr/bin/env node
/**
 * Unit tests for public/home-area.js (#1326 M1): the wording of Home's
 * "Find your area" block. The real file runs in a vm context.
 *
 * Owner decision 2 of #1326: English sentences, with the Danish term
 * "postnummer" used as a name. The field takes 4 digits only (kommune names
 * are M2), so no text promises a kommune. Every text the block shows comes
 * from HomeArea (TEXT, message(), lookingUp(), showing()), so home.js holds
 * none of its own and a later customizer milestone has one place to read.
 */
'use strict';
const vm = require('vm');
const fs = require('fs');
const assert = require('assert');

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.message || e)); }
}

function load() {
  const ctx = { window: {}, console };
  ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync('public/home-area.js', 'utf8'), ctx, { filename: 'public/home-area.js' });
  return ctx.HomeArea;
}

const HA = load();

console.log('\n#1326 M1 — Home: Find your area wording\n');

test('the block texts: heading, label, placeholder and button', () => {
  assert.ok(HA.TEXT, 'HomeArea.TEXT is exported');
  assert.deepStrictEqual(JSON.parse(JSON.stringify(HA.TEXT)), {
    heading: 'Find your area',
    label: 'Postnummer',
    placeholder: 'e.g. 8000',
    find: 'Find',
  });
});

test('the messages for each input state', () => {
  assert.strictEqual(HA.message({ state: 'empty', code: '' }), 'Enter a postnummer (4 digits)');
  assert.strictEqual(HA.message({ state: 'short', code: '80' }), 'Enter a postnummer (4 digits)');
  assert.strictEqual(HA.message({ state: 'invalid', code: 'abcd' }), 'A postnummer is 4 digits, like 8000');
  assert.strictEqual(HA.message({ state: 'unknown', code: '9999' }), 'There is no postnummer 9999');
  assert.strictEqual(HA.message({ state: 'error', code: '8000' }), 'Could not load this area. Try again.');
  assert.strictEqual(HA.message(null), 'Enter a postnummer (4 digits)', 'no state reads as empty');
});

test('the progress and result lines', () => {
  assert.strictEqual(HA.lookingUp('8000'), 'Looking up postnummer 8000…');
  assert.strictEqual(HA.showing('8000 Aarhus C'), 'Showing 8000 Aarhus C');
});

test('resolve() carries the same message', () => {
  const r = HA.resolve('9999', () => null);
  assert.strictEqual(r.message, 'There is no postnummer 9999');
  assert.strictEqual(HA.resolve('80', () => null).message, 'Enter a postnummer (4 digits)');
});

const ALL = () => [
  HA.TEXT.heading, HA.TEXT.label, HA.TEXT.placeholder, HA.TEXT.find,
  ...['empty', 'short', 'invalid', 'unknown', 'error'].map(s => HA.message({ state: s, code: '9999' })),
  HA.lookingUp('8000'), HA.showing('8000 Aarhus C'),
];

test('one Danish term, used as a name: "postnummer", never postcode, zip or postal code', () => {
  for (const t of ALL()) {
    assert.ok(!/post ?code|zip|postal|postnr\b|postnumre/i.test(t), 'another term in "' + t + '"');
    // Inside a sentence the name is lower case; only the label starts with it.
    if (t !== HA.TEXT.label) assert.ok(!/Postnummer/.test(t), 'capitalised mid-sentence in "' + t + '"');
  }
  assert.ok(ALL().filter(t => /postnummer/i.test(t)).length >= 6, 'the term is used throughout');
});

test('no text promises a kommune name (the field takes 4 digits only)', () => {
  for (const t of ALL()) assert.ok(!/kommune|municipal|town|city|name/i.test(t), '"' + t + '" promises a name lookup');
});

test('the sentences are English: no Danish words other than the term', () => {
  const danish = /\b(indtast|find dit|dit område|søg|eller|ikke|fx|f\.eks)\b|[æøå]/i;
  for (const t of ALL()) assert.ok(!danish.test(t), 'Danish in "' + t + '"');
});

console.log('\n' + passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
