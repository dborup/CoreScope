'use strict';
const assert = require('node:assert/strict');
const { applies, formatStats } = require('./public/node-requests');

const key = (prefix, suffix) => prefix + suffix.padStart(62, '0');
const named = (prefix, suffix, name, knownExit = false) => ({
  pubkey: key(prefix, suffix), name, knownExit, matchedBy: 'login-prefix',
});
const stats = {
  prefix: '11', windowDays: 7, coverageHours: 168,
  requests: 840, requestsPerDay: 120, logins: 14, loginsPerDay: 2,
  responses: 700, responsesPerDay: 100, floodShare: 0.25, relays: 60,
  airtimeMsPerDay: 42000, percentile: 80, distinctRequesters: 3,
  ambiguous: true, sharedPrefix: [{ pubkey: key('11', '2'), name: 'Other node', role: 'room' }],
  incomplete: false,
  requesters: [
    { prefix: 'ab', requests: 700, requestsPerDay: 100, floodShare: 0.3,
      airtimeMsPerDay: 36000, ...named('ab', '1', 'A <node>', true) },
    { prefix: 'cd', requests: 133 },
    { prefix: 'ef', requests: 7, requestsPerDay: 1, floodShare: 0,
      airtimeMsPerDay: 500, sharedPrefix: true,
      candidates: [named('ef', '2', 'B'), named('ef', '3', 'C', true)] },
  ],
};

for (const role of ['repeater', 'room', 'room_server', 'sensor']) assert(applies({ role }));
for (const role of ['companion', 'unknown', '', null]) assert(!applies({ role }));
assert(!applies(null));

const v = formatStats(stats);
const values = Object.fromEntries(v.summary);
assert.equal(values['Requests / day'], '120');
assert.equal(values['Logins / day'], '2');
assert.equal(values['Responses / day'], '100');
assert.equal(values['Flood share'], '25%');
assert.equal(values['Estimated airtime / day'], '42 s');
assert.equal(values['Distinct requester prefixes'], '3');
assert.equal(values['Destination prefix'], '11');
assert.match(v.comparison, /80% of visible repeaters/);
assert.match(v.coverage, /168 of 168/);
assert.match(v.coverage, /full 7-day window/);
assert.match(v.sharedNote, /Other nodes share this key prefix; the numbers may include them/);
assert.equal(v.shared[0].name, 'Other node');
assert.equal(v.shared[0].href, '#/nodes/' + key('11', '2'));
assert.equal(v.requesters[0].identities[0].name, 'A <node>');
assert.equal(v.requesters[0].identities[0].href, '#/observers/' + key('ab', '1').toUpperCase());
assert(v.requesters[0].identities[0].knownExit);
assert.match(v.requesters[0].note, /Probable login-prefix match/);
assert.match(v.requesters[1].note, /Identity known only by prefix/);
assert.equal(v.requesters[1].count, '133 requests in window');
assert.deepEqual(v.requesters[1].metrics, []);
assert.deepEqual(v.requesters[1].identities, []);
assert.equal(v.requesters[2].count, '7 requests in window');
assert.match(v.requesters[2].note, /Shared requester prefix/);
assert.equal(v.requesters[2].identities.length, 2);
assert.equal(v.requesters[2].identities[0].href, '#/nodes/' + key('ef', '2'));
assert.match(v.requesters[2].metrics.join(' '), /500 ms/);

const uncertain = formatStats({ ...stats, coverageHours: 0, incomplete: true, sharedPrefix: [] });
assert.match(uncertain.coverage, /Coverage is not verified/);
assert.match(uncertain.coverage, /full 7-day window/);
assert.match(uncertain.incompleteNote, /ranking may be incomplete/);
assert(uncertain.sharedNote, 'ambiguous without visible matches');
assert.equal(uncertain.shared.length, 0);
assert(uncertain.requesters.every(r => !r.identities.length));
assert.match(formatStats({ ...stats, coverageHours: 23 }).coverage, /23 of 168/);
assert.match(formatStats({ ...stats, coverageHours: 23 }).coverage, /incomplete/i);
assert(formatStats({ ...stats, coverageHours: 23 }).requesters.every(r => !r.identities.length));

const zero = formatStats({ ...stats, ambiguous: false, sharedPrefix: [], requests: 0,
  requestsPerDay: 0, loginsPerDay: 0, responsesPerDay: 0, floodShare: 0,
  airtimeMsPerDay: 0, percentile: 0, distinctRequesters: 0, requesters: [] });
assert.equal(Object.fromEntries(zero.summary)['Requests / day'], '0');
assert.equal(Object.fromEntries(zero.summary)['Estimated airtime / day'], '0 s');
assert.match(zero.comparison, /0% of visible repeaters/);
assert.equal(zero.sharedNote, '');
assert.deepEqual(zero.requesters, []);

const bad = formatStats({ ...stats, requesters: [
  { prefix: 'ab', requests: 8, name: 'script name', pubkey: 'javascript:alert(1)', knownExit: true, matchedBy: 'login-prefix' },
  { prefix: 'cd', requests: 1, ...named('cd', '1', 'Invisible guess'), matchedBy: 'other' },
  { prefix: 'ef', requests: 2, sharedPrefix: true, candidates: [named('ef', '2', 'Only visible')] },
] });
assert.deepEqual(bad.requesters[0].identities, []);
assert.deepEqual(bad.requesters[1].identities, []);
assert.match(bad.requesters[2].note, /Shared requester prefix/);
assert.equal(bad.requesters[2].identities.length, 1);
assert.equal(Object.fromEntries(formatStats({ ...stats, floodShare: null }).summary)['Flood share'], '—');
const leadingZero = formatStats({ ...stats, prefix: '03', requesters: [{ prefix: '02', requests: 2 }] });
assert.equal(Object.fromEntries(leadingZero.summary)['Destination prefix'], '03');
assert.equal(leadingZero.requesters[0].prefix, 'Prefix 02');
console.log('node requests formatter: all assertions passed');
