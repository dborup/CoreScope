#!/usr/bin/env node
/**
 * Unit tests for public/home-area.js (#1326 M1): the wording of Home's
 * "Find your area" block. The real file runs in a vm context.
 *
 * Owner decision 2 of #1326: English sentences, with the Danish terms
 * "postnummer" and "kommune" used as names. M2 added kommune and town
 * names, so the label and placeholder name both (as the plan said they
 * would change with that step). Every text the block shows comes from
 * HomeArea (TEXT, message(), moreText(), lookingUp(), showing()), so
 * home.js holds none of its own and a later customizer milestone has one
 * place to read.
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
    label: 'Postnummer or kommune',
    placeholder: 'e.g. 8000 or Roskilde',
    find: 'Find',
    kommune: 'kommune',
    postnummer: 'postnummer',
    // #1326 M5: the card's channel list.
    channels: 'Channels here',
    national: 'Whole country:',
    // #1782: the busiest list, ranked by packets passed on.
    busiestTitle: 'Busiest repeaters (packets passed on, 24 h)',
    busiestNote: 'Only packets that another repeater carried on count, so an end station next to an observer does not come first. Only routes that reached an observer are seen.',
    busiestPending: 'Still counting: this list fills after the first traffic count, within 15 minutes of a server start.',
  });
});

test('the messages for each input state', () => {
  assert.strictEqual(HA.message({ state: 'empty', code: '' }), 'Enter a postnummer (4 digits) or a kommune name');
  assert.strictEqual(HA.message({ state: 'short', code: '80' }), 'Enter a postnummer (4 digits)');
  assert.strictEqual(HA.message({ state: 'invalid', code: 'abcd' }), 'A postnummer is 4 digits, like 8000');
  assert.strictEqual(HA.message({ state: 'unknown', code: '9999' }), 'There is no postnummer 9999');
  assert.strictEqual(HA.message({ state: 'error', code: '8000' }), 'Could not load this area. Try again.');
  assert.strictEqual(HA.message(null), 'Enter a postnummer (4 digits) or a kommune name', 'no state reads as empty');
  // #1326 M2: a name.
  assert.strictEqual(HA.message({ state: 'none', code: 'Xyz' }), 'No kommune or postnummer named “Xyz”');
  assert.strictEqual(HA.message({ state: 'choices', code: 'Lyngby', total: 2 }), '2 matches for “Lyngby”: pick one');
  assert.strictEqual(HA.message({ state: 'unknown', code: '9999', param: 'kommune' }), 'There is no kommune 9999');
  assert.strictEqual(HA.moreText(4), '4 more: type more letters');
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
  ...['empty', 'short', 'invalid', 'unknown', 'error', 'none', 'choices'].map(s => HA.message({ state: s, code: '9999', total: 2 })),
  HA.message({ state: 'unknown', code: '9999', param: 'kommune' }), HA.moreText(3),
  HA.lookingUp('8000'), HA.showing('8000 Aarhus C'),
];

test('Danish terms used as names: "postnummer" and "kommune", never postcode, zip or municipality', () => {
  for (const t of ALL()) {
    assert.ok(!/post ?code|zip|postal|postnr\b|municipal/i.test(t), 'another term in "' + t + '"');
    // Inside a sentence the names are lower case; only the label starts with one.
    if (t !== HA.TEXT.label) assert.ok(!/Postnummer|Kommune/.test(t), 'capitalised mid-sentence in "' + t + '"');
  }
  assert.ok(ALL().filter(t => /postnummer/i.test(t)).length >= 6, 'the term is used throughout');
});

test('#1326 M2: the label, placeholder and empty hint offer a kommune name too', () => {
  assert.ok(/kommune/.test(HA.TEXT.label) && /Roskilde/.test(HA.TEXT.placeholder));
  assert.ok(/kommune name/.test(HA.message({ state: 'empty' })));
});

test('the sentences are English: no Danish words other than the term', () => {
  const danish = /\b(indtast|find dit|dit område|søg|eller|ikke|fx|f\.eks)\b|[æøå]/i;
  for (const t of ALL()) assert.ok(!danish.test(t), 'Danish in "' + t + '"');
});

console.log('\n' + passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
