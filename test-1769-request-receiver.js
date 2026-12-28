'use strict';
/* #1769: "Requests from the mesh" on a node whose prefix is shared. The
 * routes split the prefix's requests into could be this node, probably
 * another node and unknown. The big number must then read as the prefix's,
 * never as this node's; without evidence, or for a prefix that is not
 * shared, the page is as before. The real public/node-requests.js in a vm
 * context. */
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const SRC = fs.readFileSync(path.join(__dirname, 'public', 'node-requests.js'), 'utf8');
const ctx = { Intl, console, window: {} };
vm.createContext(ctx);
vm.runInContext(SRC, ctx, { filename: 'node-requests.js' });
const NR = ctx.window.NodeRequests;

const key = (prefix, suffix) => prefix + suffix.padStart(62, '0');
const peers = n => Array.from({ length: n }, (_, i) => ({ pubkey: key('86', String(i + 1)), name: 'Peer ' + i, role: 'repeater' }));
const base = {
  prefix: '86', windowDays: 2, coverageHours: 48,
  requests: 2500, requestsPerDay: 1250, logins: 14, loginsPerDay: 7,
  responses: 700, responsesPerDay: 350, floodShare: 0.25, relays: 60,
  airtimeMsPerDay: 42000, percentile: 97, distinctRequesters: 1,
  ambiguous: true, sharedPrefix: peers(15), incomplete: false,
  requesters: [{ prefix: 'ab', requests: 2500 }],
  receiver: { couldBeThisNode: 300, probablyOtherNode: 2000, unknown: 200, incomplete: false },
};
const stats = over => Object.assign({}, base, over);
const before = s => { const v = Object.assign({}, s); delete v.receiver; return NR.formatStats(v); };
// Everything but the help, which grows by one paragraph.
const page = v => JSON.stringify(Object.assign({}, v, { help: undefined }));

let passed = 0;
function test(name, fn) { fn(); passed++; console.log('  ok ' + name); }

test('shared prefix with evidence: the number is the prefix\'s', () => {
  const v = NR.formatStats(stats());
  assert.equal(v.headline, '2,500 requests to prefix 86');
  assert.equal(v.total, 'in the last 2 days (1,250 a day), shared by 16 known nodes.');
  assert.equal(v.receiver, '2,000 probably went to another node. 300 could have been for this node. For 200 the route does not tell.');
  assert.doesNotMatch(v.receiver, /at least/i, 'no lower bound is claimed');
  assert.doesNotMatch(v.headline + v.total, /Asked/, 'never "asked N times a day" for a shared prefix with evidence');
});

test('percentile and rates belong to the prefix', () => {
  const v = NR.formatStats(stats());
  assert.equal(v.comparison, 'Prefix 86 is asked more often than the prefixes of 97% of the repeaters here.');
  assert.equal(v.sharedNote, 'The other numbers here are for the whole prefix.');
  assert.equal(v.heading, 'Who asks prefix 86');
  assert.deepEqual([...v.facts], ['Logins and similar: 7 a day', 'Answers: 350 a day', 'Sent by flood: 25%', 'Airtime: about 42 s a day']);
  const route = v.help.find(p => /last of them is next to the receiver/.test(p));
  assert.ok(route && /never proof/.test(route), 'help explains the route evidence');
  assert.match(route, /could be more than one node does not count/);
  assert.match(route, /links heard lately/);
  assert.match(route, /has moved can be judged wrong/);
  assert.doesNotMatch(route, /same sender prefix|point the same way/, 'no request follows another one');
});

test('only some parts present', () => {
  assert.equal(NR.formatStats(stats({ receiver: { couldBeThisNode: 0, probablyOtherNode: 2500, unknown: 0, incomplete: false } })).receiver,
    '2,500 probably went to another node.');
  const one = NR.formatStats(stats({ requests: 1, requestsPerDay: 0.5, receiver: { couldBeThisNode: 0, probablyOtherNode: 1, unknown: 0, incomplete: false } }));
  assert.equal(one.headline, '1 request to prefix 86');
  assert.equal(one.receiver, '1 probably went to another node.');
  assert.equal(one.total, 'in the last 2 days (0.5 a day), shared by 16 known nodes.');
});

// About half of all real requests are heard only on their last leg: the
// unknown part must be as easy to see as the others, so the biggest part
// comes first.
test('mostly unknown: the unknown part leads', () => {
  assert.equal(NR.formatStats(stats({ receiver: { couldBeThisNode: 1, probablyOtherNode: 0, unknown: 2499, incomplete: false } })).receiver,
    'For 2,499 the route does not tell. 1 could have been for this node.');
  assert.equal(NR.formatStats(stats({ receiver: { couldBeThisNode: 300, probablyOtherNode: 900, unknown: 1300, incomplete: false } })).receiver,
    'For 1,300 the route does not tell. 900 probably went to another node. 300 could have been for this node.');
  assert.equal(NR.formatStats(stats({ receiver: { couldBeThisNode: 1250, probablyOtherNode: 0, unknown: 1250, incomplete: false } })).receiver,
    '1,250 could have been for this node. For 1,250 the route does not tell.', 'a tie keeps the usual order');
});

test('incomplete evidence says so', () => {
  const v = NR.formatStats(stats({ receiver: { couldBeThisNode: 300, probablyOtherNode: 2000, unknown: 200, incomplete: true } }));
  assert.match(v.receiver, / Not every route could be kept; those requests are among the ones where the route does not tell\.$/);
});

test('shared only with nodes not listed here', () => {
  const v = NR.formatStats(stats({ sharedPrefix: [], receiver: { couldBeThisNode: 300, probablyOtherNode: 0, unknown: 2200, incomplete: false } }));
  assert.equal(v.total, 'in the last 2 days (1,250 a day), shared with other nodes.');
});

test('no evidence: the page is as it is today', () => {
  for (const receiver of [{ couldBeThisNode: 0, probablyOtherNode: 0, unknown: 2500, incomplete: false }, undefined, null, {}]) {
    const v = NR.formatStats(stats({ receiver }));
    assert.equal(page(v), page(before(stats())));
    assert.deepEqual([...v.help], [...before(stats()).help]);
    assert.equal(v.headline, 'Asked 1,250 times a day');
  }
});

test('prefix not shared: nothing changes, even with evidence', () => {
  const s = stats({ ambiguous: false, sharedPrefix: [], receiver: { couldBeThisNode: 2500, probablyOtherNode: 0, unknown: 0, incomplete: false } });
  assert.equal(page(NR.formatStats(s)), page(before(s)));
  assert.deepEqual([...NR.formatStats(s).help], [...before(s).help]);
});

test('numbers that do not add up or are not numbers are ignored', () => {
  for (const receiver of [
    { couldBeThisNode: 1, probablyOtherNode: 1, unknown: 1, incomplete: false },
    { couldBeThisNode: '300', probablyOtherNode: 2000, unknown: 200 },
    { couldBeThisNode: -1, probablyOtherNode: 2301, unknown: 200 },
    { couldBeThisNode: NaN, probablyOtherNode: 2000, unknown: 200 },
  ]) {
    assert.equal(page(NR.formatStats(stats({ receiver }))), page(before(stats())));
  }
});

test('rendered as text: no HTML built from the counts', () => {
  assert.doesNotMatch(SRC, /innerHTML|insertAdjacentHTML/);
});

console.log(`\n${passed} passed`);
