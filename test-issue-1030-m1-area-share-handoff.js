/**
 * Unit tests (#1030 M1): the /p area link browser handoff.
 *
 * Real code only: the handoff script is lifted out of the shipped
 * public/index.html and run against a stubbed location and history, as
 * test-issue-811-node-share-handoff.js does for /p?node=.
 *
 * Covered: /p?kommune=, ?landsdel=, ?dkregion= and ?postnr= land on
 * #/map?<key>=<code> with replaceState, carrying the code and nothing
 * else; a code that is not 1-8 ASCII digits lands on #/map carrying
 * nothing; two keys follow dagi-filter.js's PARAMS order (most specific
 * first); ?region= (the observer IATA filter) is never turned into a
 * DAGI key; the node, packet and profile handoffs are unchanged.
 *
 * Usage: node test-issue-1030-m1-area-share-handoff.js
 */
'use strict';
const vm = require('vm');
const fs = require('fs');
const assert = require('assert');

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ✅ ' + name); }
  catch (e) { failed++; console.log('  ❌ ' + name + ': ' + e.message); }
}

const html = fs.readFileSync('public/index.html', 'utf8');
const m = html.match(/<script data-share-handoff>([\s\S]*?)<\/script>/);

function handoff(pathname, search, opts) {
  opts = opts || {};
  const calls = { replaceState: [], replace: [] };
  const ctx = {
    URLSearchParams,
    location: { pathname, search, replace: (u) => calls.replace.push(u) },
    history: {
      replaceState: (s, t, u) => {
        if (opts.throws) throw new Error('SecurityError');
        calls.replaceState.push(u);
      },
    },
  };
  vm.createContext(ctx);
  vm.runInContext(m[1], ctx);
  return calls;
}
const to = (search) => handoff('/p', search).replaceState;

console.log('\n=== #1030 M1: /p area links hand off to #/map?<key>=<code> ===');

test('the handoff script is there', () => { assert.ok(m, 'no <script data-share-handoff>'); });

test('each layer lands on the map with its key, in place', () => {
  for (const [k, code] of [['kommune', '0665'], ['landsdel', '218544'], ['dkregion', '1082'], ['postnr', '7620']]) {
    const c = handoff('/p', '?' + k + '=' + code);
    assert.deepStrictEqual(c.replaceState, ['/#/map?' + k + '=' + code], k);
    assert.deepStrictEqual(c.replace, [], k);
  }
});

test('the code and nothing else is carried', () => {
  assert.deepStrictEqual(to('?kommune=0665&v=abc&fbclid=x&utm_source=discord&gclid=y&evil=%3Cscript%3E&profile=a,b&ha=9'),
    ['/#/map?kommune=0665']);
});

test('a code that is not 1-8 ASCII digits lands on the map carrying nothing', () => {
  for (const bad of ['', '06a5', '123456789', '-665', '%EF%BC%90665', '0665%0A', '%3Cscript%3Ealert(1)%3C%2Fscript%3E',
    encodeURIComponent('0665&profile=x'), encodeURIComponent('../#/nodes')]) {
    assert.deepStrictEqual(to('?kommune=' + bad), ['/#/map'], bad);
  }
});

test('two keys follow the PARAMS order: the most specific wins', () => {
  assert.deepStrictEqual(to('?dkregion=1082&kommune=0665'), ['/#/map?kommune=0665']);
  assert.deepStrictEqual(to('?kommune=0665&postnr=7620'), ['/#/map?postnr=7620']);
  assert.deepStrictEqual(to('?landsdel=218544&dkregion=1082'), ['/#/map?landsdel=218544']);
});

test('the order is dagi-filter.js PARAMS', () => {
  const src = fs.readFileSync('public/dagi-filter.js', 'utf8');
  const params = src.match(/var PARAMS = (\[[^\]]*\])/);
  assert.ok(params, 'no PARAMS in dagi-filter.js');
  const order = JSON.parse(params[1].replace(/'/g, '"'));
  const inHandoff = m[1].match(/\[('postnr'[^\]]*)\]/);
  assert.ok(inHandoff, 'no key list in the handoff');
  assert.deepStrictEqual(JSON.parse('[' + inHandoff[1].replace(/'/g, '"') + ']'), order);
});

test('a duplicated key uses its first value', () => {
  assert.deepStrictEqual(to('?kommune=0665&kommune=0101'), ['/#/map?kommune=0665']);
});

test('region= is never a DAGI key', () => {
  assert.deepStrictEqual(to('?region=1082'), ['/#/map']);
  assert.ok(!/dkregion/.test(to('?region=1082')[0]));
});

test('under a sub-path, /app/p moves to /app/#/map?kommune=<code>', () => {
  assert.deepStrictEqual(handoff('/app/p', '?kommune=0665').replaceState, ['/app/#/map?kommune=0665']);
});

test('without a usable history API it falls back to location.replace', () => {
  assert.deepStrictEqual(handoff('/p', '?kommune=0665', { throws: true }).replace, ['/#/map?kommune=0665']);
});

test('the node, packet and profile handoffs are unchanged', () => {
  const pk = '3f2a91c0'.repeat(8);
  assert.deepStrictEqual(to('?node=' + pk + '&kommune=0665'), ['/#/nodes/' + pk]);
  assert.deepStrictEqual(to('?packet=0123456789abcdef&kommune=0665'), ['/#/packets/0123456789abcdef']);
  const a = 'a'.repeat(64), b = 'b'.repeat(64);
  assert.deepStrictEqual(to('?profile=' + a + '%2C' + b + '&ha=1&v=x'), ['/#/map?profile=' + a + '%2C' + b + '&ha=1']);
  assert.deepStrictEqual(to(''), ['/#/map']);
});

console.log('\n' + passed + ' passed, ' + failed + ' failed\n');
process.exit(failed ? 1 : 0);
