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

const names = row => row.identities.map(i => i.name);
const v = formatStats(stats);
assert.equal(v.headline, 'Asked 120 times a day');
assert.equal(v.total, '(840 requests in the last 7 days)');
assert.deepEqual(v.facts, ['Logins and similar: 2 a day', 'Answers: 100 a day', 'Sent by flood: 25%', 'Airtime: about 42\u00a0s a day']);
assert.equal(v.coverage, '', 'full coverage has nothing to report');
assert.equal(v.comparison, 'Asked more often than 80% of the repeaters here.');
assert.equal(v.sharedNote, 'Other nodes share the prefix 11, so the numbers may include them.');
assert.deepEqual(v.shared.map(i => [i.name, i.href]), [['Other node', '#/nodes/' + key('11', '2')]]);
assert.equal(v.heading, 'Who asks');
assert.equal(v.incompleteNote, '');
assert.match(v.help.join(' '), /here 11\b/);
assert.match(v.help.join(' '), /best guess, never proof/);
// #1540: an ANON_REQ is not always a login, and its receiver is one byte.
assert.match(v.help.join(' '), /only the prefix of the receiver, so which node it was meant for is not certain when several share the prefix/);
assert.match(v.help.join(' '), /A login that fails and a question for the regions, owner or clock look the same from outside, so they are counted too\./);
assert.equal(v.help.length, 3, 'no new paragraph');

// A named row, a row known only by prefix, and a prefix shared by two.
const [one, anonymous, shared] = v.requesters;
assert.deepEqual([one.prefix, one.lead, names(one)], ['Prefix AB', 'probably', ['A <node>']]);
assert.equal(one.identities[0].href, '#/observers/' + key('ab', '1').toUpperCase());
assert(one.identities[0].knownExit);
assert.equal(one.details, '700 requests · 100 a day · 30% by flood · about 36\u00a0s of airtime a day');
assert.deepEqual([anonymous.prefix, anonymous.lead, anonymous.details, names(anonymous)], ['Prefix CD', '', '133 requests', []]);
assert.deepEqual([shared.prefix, shared.lead, names(shared)], ['Prefix EF', 'shared, possibly', ['B', 'C']]);
assert.equal(shared.identities[0].href, '#/nodes/' + key('ef', '2'));
assert.equal(shared.details, '7 requests for the whole prefix · 1 a day · 0% by flood · about 0.5\u00a0s of airtime a day');

// Coverage: the reader learns which way the numbers are wrong, and no name
// is guessed from an incomplete count.
const partial = formatStats({ ...stats, coverageHours: 23 });
assert.equal(partial.coverage, 'Only 23 of the last 168 hours are fully counted, so these daily numbers are probably too low.');
assert(partial.requesters.every(r => !r.identities.length && r.lead !== 'probably'));
assert.equal(partial.requesters[2].lead, 'shared by several nodes');
assert.match(formatStats({ ...stats, coverageHours: 1 }).coverage, /^Only 1 of the last 168 hours is fully counted/);
for (const coverageHours of [0, undefined, null]) {
  assert.equal(formatStats({ ...stats, coverageHours }).coverage,
    'The server could not confirm how much of the last 7 days it has counted. The numbers may be too low.');
}
assert.match(formatStats({ ...stats, requests: 0, coverageHours: 23 }).coverage, /so some requests may be missing\.$/);
assert.equal(formatStats({ ...stats, windowDays: 1, coverageHours: 24 }).total, '(840 requests in the last 24 hours)');
const noWindow = formatStats({ ...stats, windowDays: undefined });
assert.equal(noWindow.total, '(840 requests in the period)');
assert.match(noWindow.coverage, /how much of the period/);
assert(noWindow.requesters.every(r => !r.identities.length));

const capped = formatStats({ ...stats, incomplete: true, sharedPrefix: [] });
assert.equal(capped.incompleteNote, 'This list may be incomplete, so names are left out.');
assert(capped.sharedNote, 'ambiguous without visible matches');
assert.equal(capped.shared.length, 0);
assert(capped.requesters.every(r => !r.identities.length));
assert.equal(formatStats({ ...stats, distinctRequesters: 23 }).heading, 'Who asks (top 3 of 23 prefixes)');

// No requests: no comparison, no flood share or airtime of nothing.
const zero = formatStats({ ...stats, ambiguous: false, sharedPrefix: [], requests: 0,
  requestsPerDay: 0, loginsPerDay: 0, responsesPerDay: 0, floodShare: 0,
  airtimeMsPerDay: 0, percentile: 0, distinctRequesters: 0, requesters: [] });
assert.deepEqual([zero.headline, zero.total], ['No requests counted', 'in the last 7 days']);
assert.deepEqual(zero.facts, ['Logins and similar: 0 a day', 'Answers: 0 a day']);
assert.deepEqual([zero.comparison, zero.sharedNote, zero.heading], ['', '', '']);
assert.deepEqual(zero.requesters, []);

// The comparison needs real traffic: 2.29 requests a day beat 99% of the
// repeaters on a mesh where most are never asked.
assert.equal(formatStats({ ...stats, requests: 16, requestsPerDay: 2.2857, percentile: 99.44 }).comparison, '');
assert.equal(formatStats({ ...stats, requestsPerDay: 9.94 }).comparison, '');
assert.match(formatStats({ ...stats, requestsPerDay: 9.96 }).comparison, /80%/, 'shown as 10 a day, so compared');
assert.match(formatStats({ ...stats, requestsPerDay: 10 }).comparison, /80%/);
assert.equal(formatStats({ ...stats, percentile: 0.4 }).comparison, '');
assert.deepEqual([1, 79.6, 99.44, 99.96, 100].map(percentile => formatStats({ ...stats, percentile }).comparison.slice('Asked more often than '.length)),
  ['1% of the repeaters here.', '79% of the repeaters here.', '99% of the repeaters here.', '99% of the repeaters here.', '100% of the repeaters here.']);

// Rounding and grammar.
const perDay = requestsPerDay => formatStats({ ...stats, requestsPerDay }).headline;
assert.deepEqual([0.04, 0.5, 1, 2.2857, 9.99, 12.6, 571428571.43].map(perDay),
  ['Asked under 0.1 times a day', 'Asked 0.5 times a day', 'Asked once a day', 'Asked 2.3 times a day',
    'Asked 10 times a day', 'Asked 13 times a day', 'Asked 571,428,571 times a day']);
assert.equal(perDay(null), 'Number of requests unknown');
assert.equal(formatStats({ ...stats, requests: 1 }).total, '(1 request in the last 7 days)');
const fact = (extra, i) => formatStats({ ...stats, ...extra }).facts[i];
assert.deepEqual([0, 0.004, 0.25, 0.9941, 1].map(floodShare => fact({ floodShare }, 2).slice(15)),
  ['0%', 'under 1%', '25%', 'over 99%', '100%']);
assert.deepEqual([40, 888.83, 119000, 180000, 1500000].map(airtimeMsPerDay => fact({ airtimeMsPerDay }, 3)),
  ['Airtime: under 0.1\u00a0s a day', 'Airtime: about 0.9\u00a0s a day', 'Airtime: about 119\u00a0s a day',
    'Airtime: about 3\u00a0min a day', 'Airtime: about 25\u00a0min a day']);
for (const airtimeMsPerDay of [undefined, 0]) {
  assert.deepEqual(formatStats({ ...stats, floodShare: null, airtimeMsPerDay }).facts, ['Logins and similar: 2 a day', 'Answers: 100 a day']);
}

const bad = formatStats({ ...stats, requesters: [
  { prefix: 'ab', requests: 8, name: 'script name', pubkey: 'javascript:alert(1)', knownExit: true, matchedBy: 'login-prefix' },
  { prefix: 'cd', requests: 1, ...named('cd', '1', 'Invisible guess'), matchedBy: 'other' },
  { prefix: 'ef', requests: 2, sharedPrefix: true, candidates: [named('ef', '2', 'Only visible')] },
] });
assert.deepEqual(bad.requesters.map(names), [[], [], ['Only visible']]);
assert.deepEqual(bad.requesters.map(r => r.lead), ['', '', 'shared, possibly']);
assert.equal(bad.requesters[1].details, '1 request');
const leadingZero = formatStats({ ...stats, prefix: '03', requesters: [{ prefix: '02', requests: 2 }] });
assert.match(leadingZero.sharedNote, /prefix 03,/);
assert.equal(leadingZero.requesters[0].prefix, 'Prefix 02');
console.log('node requests formatter: all assertions passed');
