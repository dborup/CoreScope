/* test-own-route.js — unit tests for public/own-route.js:
 * the logic of the picker of the owner's own route, on an answer of
 * GET /api/gateway/hops/{pubkey}: the index of it, the choices for the next
 * step, the search, a typed prefix, the evidence of each link, whether a
 * route can be used, and its key in the page's link (?route=). The picker
 * itself is tested in a browser by the node page's and the console's E2E.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

let passed = 0;
let failed = 0;
function assert(cond, msg) {
  if (cond) { passed++; console.log('  ✓ ' + msg); }
  else { failed++; console.error('  ✗ ' + msg); }
}
function eq(actual, expected, msg) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  assert(ok, msg + (ok ? '' : ' (got ' + JSON.stringify(actual) + ', want ' + JSON.stringify(expected) + ')'));
}

const ctx = { window: {}, console: console };
vm.createContext(ctx);
vm.runInContext(fs.readFileSync(path.join(__dirname, 'public/own-route.js'), 'utf8'), ctx);
const OR = ctx.window.OwnRoute;
const plain = (x) => JSON.parse(JSON.stringify(x));

const key = (c) => c.repeat(64);
const BENCH = 'B0B0' + 'B'.repeat(60);
const OTHER = 'C1C1' + 'C'.repeat(60);
function answer(over) {
  return Object.assign({
    target: key('1'),
    maxHops: 4,
    needsEvidence: false,
    observers: [
      { observer: BENCH, observerName: 'Bench', iata: 'CPH', leftMs: 30000, cli: true, heardTarget: true, snr: 4,
        hears: [{ prefix: '4444', snr: 7 }, { prefix: '3333', snr: 5 }] },
      { observer: OTHER, observerName: 'Other', iata: '', leftMs: 0, cli: false, heardTarget: false, snr: null,
        hears: [{ prefix: '3333', snr: 2 }] },
    ],
    repeaters: [
      { prefix: '3333', pubkey: key('3'), name: 'First', lat: 55.6, lon: 12.5, hearsTarget: null },
      { prefix: '4444', pubkey: key('4'), name: 'Second', lat: 55.7, lon: 12.6,
        hearsTarget: { evidence: 'neighbour_list', snr: 7, evidenceAt: 1797000000 } },
      { prefix: '5555', pubkey: key('5'), name: 'Third', lat: null, lon: null, hearsTarget: null },
      { prefix: 'b0b0', pubkey: 'b0b0' + '1'.repeat(60), name: 'Its own', lat: null, lon: null, hearsTarget: null },
    ],
    links: [
      { a: '3333', b: '4444', evidence: 'neighbour_graph', snr: 6, evidenceAt: 1797000100 },
      { a: '4444', b: '5555', evidence: 'neighbour_list', snr: -2, evidenceAt: null },
    ],
  }, over || {});
}

console.log('\n=== own-route.js ===\n');

console.log('-- index --');
const idx = OR.index(answer());
assert(idx && idx.maxHops === 4 && idx.needsEvidence === false && idx.target === key('1'), 'the head of an answer');
eq(plain(OR.observers(idx)).map((o) => [o.id, o.label, o.heardTarget, o.snr]),
  [[BENCH, 'Bench (CPH)', true, 4], [OTHER, 'Other', false, null]], 'the observers, as the server ordered them, labelled');
for (const bad of [null, 'x', {}, { target: 'nope' }, { target: key('1'), observers: 'x' }]) {
  assert(OR.index(bad) === null, 'no index for ' + JSON.stringify(bad));
}
const messy = OR.index(answer({
  maxHops: 9,
  observers: [{ observer: '' }, { observer: 'X~Y' }, null, { observer: BENCH, hears: [{ prefix: 'zzzz' }, { prefix: '3333', snr: 'x' }] }],
  repeaters: [{ prefix: '33', pubkey: key('3'), name: 'Short' }, { prefix: '3333', pubkey: 'short', name: 'Bad key' },
    { prefix: '4444', pubkey: key('5'), name: 'Not its key' }, { pubkey: key('6'), name: 'No prefix' },
    { prefix: '3333', pubkey: '3333' + 'Z'.repeat(60), name: 'Not hex' },
    { prefix: '1111', pubkey: key('1'), name: 'The target' }, { prefix: '3333', pubkey: key('3'), name: 'First' },
    { prefix: '3333', pubkey: key('3'), name: 'Twice' }],
  links: [{ a: '3333', b: '9999', evidence: 'neighbour_graph' }, { a: '3333', b: '3333', evidence: 'neighbour_list' }, null],
}));
eq(plain(OR.observers(messy)).map((o) => o.id), [BENCH], 'an observer without an id or with ~ in it is left out');
eq(plain(OR.choices(messy, BENCH, [])).map((c) => [c.prefix, c.name, c.evidence, c.snr]), [['3333', 'First', 'heard', null]],
  'a bad prefix, key or SNR, the target, a second entry and links to the unknown are left out');
assert(messy.maxHops === 4 && OR.index(answer({ maxHops: -1 })).maxHops === 0 && OR.index(answer({ maxHops: 'x' })).maxHops === 0,
  'maxHops is held to 0–4');
assert(OR.index(answer({ needsEvidence: 'yes' })).needsEvidence === false, 'needsEvidence only when true');

console.log('-- the next step --');
const row = (c) => [c.prefix, c.name, c.evidence, c.snr];
eq(plain(OR.choices(idx, BENCH, [])).map(row),
  [['4444', 'Second', 'heard', 7], ['3333', 'First', 'heard', 5], ['5555', 'Third', null, null]],
  'first step: what the observer heard, strongest first, then the rest by name; never its own prefix');
eq(plain(OR.choices(idx, OTHER, [])).map(row),
  [['3333', 'First', 'heard', 2], ['b0b0', 'Its own', null, null], ['4444', 'Second', null, null], ['5555', 'Third', null, null]],
  'another observer: its own hearing, and b0b0 is no longer its own prefix');
eq(plain(OR.choices(idx, BENCH.toLowerCase(), ['3333'])).map(row),
  [['4444', 'Second', 'neighbour_graph', 6], ['5555', 'Third', null, null]],
  'next step: the links from the last hop first; a hop never twice; the observer in any case');
eq(plain(OR.choices(idx, BENCH, ['5555'])).map(row),
  [['4444', 'Second', 'neighbour_list', -2], ['3333', 'First', null, null]], 'a link is evidence both ways');
eq(plain(OR.choices(idx, BENCH, ['3333', '4444'])).map(row), [['5555', 'Third', 'neighbour_list', -2]],
  'a chain of two: the links from its last hop, not its first');
eq(plain(OR.choices(idx, BENCH, ['3333', '4444', '5555', 'abcd'])), [], 'no step past maxHops');
const rumour = OR.index(answer({ links: [{ a: '3333', b: '4444', evidence: 'rumour', snr: 1 }] }));
eq(plain(OR.choices(rumour, BENCH, ['3333'])).map(row), [['4444', 'Second', null, null], ['5555', 'Third', null, null]],
  'evidence of a kind the picker does not know is no evidence');
eq(plain(OR.linksOf(messy, BENCH, ['3333', '9999'])), [{ evidence: 'heard', snr: null, evidenceAt: null }, null, null],
  'a link to a repeater the answer does not have is no evidence');
eq(plain(OR.choices(OR.index(answer({ maxHops: 1 })), BENCH, ['3333'])), [], 'maxHops 1: one step');
eq(plain(OR.choices(idx, 'NOBODY', [])).map(row), [['3333', 'First', null, null], ['b0b0', 'Its own', null, null],
  ['4444', 'Second', null, null], ['5555', 'Third', null, null]], 'an observer the answer does not have hears nothing');
eq(plain(OR.choices(null, BENCH, [])), [], 'no index, no choices');
const tie = OR.index(answer({ observers: [{ observer: BENCH, hears: [{ prefix: '5555', snr: 3 }, { prefix: '3333', snr: 3 }, { prefix: '4444', snr: null }] }] }));
eq(plain(OR.choices(tie, BENCH, [])).map(row), [['3333', 'First', 'heard', 3], ['5555', 'Third', 'heard', 3], ['4444', 'Second', 'heard', null]],
  'the same SNR by name; evidence without an SNR after those with one');
const hears = OR.choices(idx, BENCH, []).filter((c) => c.prefix === '4444')[0];
assert(hears.hearsTarget === true && OR.choices(idx, BENCH, []).filter((c) => c.prefix === '3333')[0].hearsTarget === false,
  'a choice says whether it hears the node');

console.log('-- search --');
const all = OR.choices(idx, OTHER, []);
eq(plain(OR.search(all, 'sec')).map((c) => c.prefix), ['4444'], 'by name, any case');
eq(plain(OR.search(all, ' 33 ')).map((c) => c.prefix), ['3333'], 'by the start of the prefix, spaces ignored');
eq(plain(OR.search(all, 'B0')).map((c) => c.prefix), ['b0b0'], 'a prefix in upper case');
eq(plain(OR.search(all, '')).length, 4, 'nothing typed: all of them');
eq(plain(OR.search(all, 'zz')), [], 'no match');
eq(plain(OR.search(all, '0b')), [], 'a prefix matches from its start only');

console.log('-- a typed prefix --');
eq(plain(OR.typed(idx, BENCH, [], '33 33')), { state: 'ok', prefix: '3333', name: 'First' }, 'a known prefix gives its name');
eq(plain(OR.typed(idx, BENCH, [], 'ABCD')), { state: 'unknown', prefix: 'abcd' }, 'one MeshView does not offer: unknown, no name');
eq(plain(OR.typed(idx, BENCH, [], '1111')), { state: 'unknown', prefix: '1111' }, 'the target is unknown as a hop');
eq(plain(OR.typed(idx, BENCH, ['3333'], '3333')), { state: 'used', prefix: '3333', name: 'First' }, 'one already in the route');
eq(plain(OR.typed(idx, BENCH, [], 'b0b0')), { state: 'own', prefix: 'b0b0', name: 'Its own' }, "the observer's own prefix");
eq(plain(OR.typed(idx, BENCH, [], '333')), { state: 'short' }, 'fewer than 4 hex digits');
eq(plain(OR.typed(idx, BENCH, [], 'xyzw')), { state: 'bad' }, 'not hex');
eq(plain(OR.typed(idx, BENCH, ['3333', '4444', '5555', 'b0b0'], '5555')), { state: 'full' }, 'the route is at maxHops');

console.log('-- the links of a route --');
const ev = (l) => l && [l.evidence, l.snr];
eq(plain(OR.linksOf(idx, BENCH, ['3333', '4444'])).map(ev),
  [['heard', 5], ['neighbour_graph', 6], ['neighbour_list', 7]], 'observer → first hop → second hop → the node');
eq(plain(OR.linksOf(idx, BENCH, ['5555'])), [null, null], 'no evidence either way');
eq(plain(OR.linksOf(idx, BENCH, [])).map(ev), [['heard', 4]], 'direct: the observer heard the node');
eq(plain(OR.linksOf(idx, OTHER, [])), [null], 'direct without hearing it');

console.log('-- can it be used --');
eq(plain(OR.usable(idx, BENCH, ['5555'])), { ok: true, unproven: 2 }, 'without needsEvidence a route without evidence is taken');
eq(plain(OR.usable(idx, BENCH, ['3333', '4444'])), { ok: true, unproven: 0 }, 'every link proven');
const strict = OR.index(answer({ needsEvidence: true }));
eq(plain(OR.usable(strict, BENCH, ['5555'])), { ok: false, reason: 'needs_evidence', unproven: 2 }, 'needsEvidence: a link without evidence');
eq(plain(OR.usable(strict, BENCH, ['3333', '4444'])), { ok: true, unproven: 0 }, 'needsEvidence: every link proven');
eq(plain(OR.usable(OR.index(answer({ maxHops: 1 })), BENCH, ['3333', '4444'])).reason, 'too_long', 'more hops than maxHops');
eq(plain(OR.usable(idx, BENCH, ['abcd'])).reason, 'unknown', 'a hop not offered');
eq(plain(OR.usable(idx, BENCH, ['3333', '3333'])).reason, 'twice', 'a hop twice');
eq(plain(OR.usable(idx, BENCH, ['b0b0'])).reason, 'own', "the observer's own prefix");
eq(plain(OR.usable(idx, 'NOBODY', ['3333'])).reason, 'no_observer', 'an observer that does not offer downlink now');
eq(plain(OR.usable(idx, BENCH, [])), { ok: true, unproven: 0 }, 'direct, heard');
eq(plain(OR.usable(null, BENCH, ['3333'])).reason, 'no_index', 'no answer yet');

console.log('-- the key in the link --');
eq(OR.routeKey(BENCH.toLowerCase(), ['3333', '4444']), 'own~' + BENCH + '~33334444', 'observer upper case, the chain run together');
eq(OR.routeKey(BENCH, []), 'own~' + BENCH + '~', 'a direct own route');
eq(plain(OR.parseKey('own~' + BENCH + '~3333AAAA')), { observer: BENCH, chain: ['3333', 'aaaa'] }, 'read back, any case');
eq(plain(OR.parseKey('own~' + BENCH + '~')), { observer: BENCH, chain: [] }, 'direct read back');
for (const bad of ['', 'x', BENCH + '~3333', 'own~~3333', 'own~' + BENCH + '~333', 'own~' + BENCH + '~3333444455556666aaaa',
  'own~' + BENCH + '~zzzz', 'own~' + BENCH, null, 42]) {
  assert(OR.parseKey(bad) === null, 'not a key: ' + JSON.stringify(bad));
}
assert(OR.isKey('own~' + BENCH + '~3333') && !OR.isKey(BENCH + '~3333'), 'isKey tells an own route from a session candidate');
eq(OR.chainHex(['3333', 'aaaa']), '3333aaaa', 'the chain as the POSTs take it');

console.log('-- a position --');
eq(plain(OR.position(55.6, 12.5)), [55.6, 12.5], 'a latitude and a longitude');
eq([OR.position(0, 0), OR.position(null, 12.5), OR.position(55.6, undefined), OR.position('55.6', 12.5), OR.position(NaN, 1), OR.position(91, 1), OR.position(1, 181)],
  [null, null, null, null, null, null, null], 'none at 0,0 (as the node page reads it), when one is missing, not a number, or off the globe');
eq(plain(OR.position(0, 12.5)), [0, 12.5], 'the equator is a position');
{
  const idx = OR.index(answer({ maxHops: 2 }));
  const zero = OR.index(Object.assign(answer({ maxHops: 2 }), { repeaters: answer({ maxHops: 2 }).repeaters.map((r) => Object.assign({}, r, { lat: 0, lon: 0 })) }));
  eq([idx.repeaters['3333'].lat, idx.repeaters['3333'].lon, zero.repeaters['3333'].lat, zero.repeaters['3333'].lon], [55.6, 12.5, null, null],
    'the index keeps a position and drops 0,0');
  eq(plain(OR.choices(zero, BENCH, [])).map((c) => c.lat), plain(OR.choices(zero, BENCH, [])).map(() => null), 'and so do its choices');
}

console.log('\n' + passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
