/**
 * Analytics → Channels section integration with PSK decrypt UX.
 *
 * Bug: the analytics channels list shows nonsense names like "ch185" for
 *      every encrypted channel and ignores the user's locally-decrypted PSK
 *      channels (from ChannelDecrypt.getStoredKeys() + label store).
 *
 * Fix:
 *   1. Replace "chNNN" raw names with "🔒 Encrypted (0xNN)" when the channel
 *      is encrypted and the server only knows its hash byte.
 *   2. A matching local PSK hash is only a possible match, not evidence
 *      that any of the aggregated messages decrypt with that key.
 *   3. Group rendering: Possible matches to My Channels → Network → Encrypted, each sorted by
 *      message count descending.
 *   4. Add a link from the Channels page to the Analytics page so users can
 *      jump to channel activity stats.
 */
'use strict';

const fs = require('fs');
const path = require('path');

let passed = 0, failed = 0;
function assert(cond, msg) {
  if (cond) { passed++; console.log('  ✓ ' + msg); }
  else { failed++; console.error('  ✗ ' + msg); }
}

// ── Set up a tiny browser-ish global so analytics.js loads cleanly ──────────
global.window = global;
global.document = {
  documentElement: {},
  head: { appendChild() {} },
  createElement: () => ({ style: {}, addEventListener() {} }),
  addEventListener() {},
  removeEventListener() {},
  querySelector: () => null,
  querySelectorAll: () => [],
  getElementById: () => null,
};
global.localStorage = {
  _s: {},
  getItem(k) { return this._s[k] || null; },
  setItem(k, v) { this._s[k] = String(v); },
  removeItem(k) { delete this._s[k]; },
};
global.getComputedStyle = () => ({ getPropertyValue: () => '' });
global.registerPage = () => {};
global.api = async () => ({});
global.fetch = async () => ({ ok: true, json: async () => ({}) });
global.CLIENT_TTL = {};
global.RegionFilter = { getRegionParam: () => '' };
global.Storage = function () {};
global.timeAgo = () => '';
global.histogram = () => ({ svg: '' });

// index.html loads roles.js (window.safeCollator, #1219) before analytics.js.
// eslint-disable-next-line no-eval
eval(fs.readFileSync(path.join(__dirname, 'public/roles.js'), 'utf8'));

// Load analytics.js — it self-registers global helpers we test.
const analyticsSrc = fs.readFileSync(
  path.join(__dirname, 'public/analytics.js'),
  'utf8'
);
// Strip top-level `await` / module syntax — analytics.js is plain IIFE so it's
// fine to eval as-is.
// eslint-disable-next-line no-eval
eval(analyticsSrc); // sets window._analyticsDecorateChannels etc.

console.log('\n=== Analytics channels: decorate with PSK keys ===');

const decorate = global._analyticsDecorateChannels;
assert(typeof decorate === 'function',
  '_analyticsDecorateChannels exposed for testing');

// Server response sample — mix of cleartext, rainbow-known encrypted, raw "chNNN".
const sampleChannels = [
  { hash: 17,  name: 'public',           messages: 100, senders: 5,  encrypted: false },
  { hash: 217, name: '#test',            messages: 200, senders: 8,  encrypted: false },
  { hash: 185, name: 'ch185',            messages: 50,  senders: 0,  encrypted: true  },
  { hash: 64,  name: 'ch64',             messages: 300, senders: 0,  encrypted: true  },
  { hash: 30,  name: 'ch30',             messages: 75,  senders: 0,  encrypted: true  },
  { hash: 99,  name: '#earthquake',      messages: 10,  senders: 1,  encrypted: false },
  // Rainbow-table hit on an ENCRYPTED channel: server resolved a real name.
  { hash: 12,  name: 'public-meshcore',  messages: 40,  senders: 2,  encrypted: true  },
  // Encrypted channel with empty name — must not render an empty <strong>.
  { hash: 200, name: '',                 messages: 5,   senders: 0,  encrypted: true  },
];

// User has two PSK keys locally: one matches hash=185 (named "Levski"),
// one matches hash=30 (named "secret-room", with label "Garage").
const myKeyHashToName = { 185: ['Levski', 'Another-key'], 30: ['secret-room'] };
const labels = { 'secret-room': 'Garage' };

const out = decorate(sampleChannels, myKeyHashToName, labels);
assert(Array.isArray(out), 'decorate returns an array');
assert(out.length === sampleChannels.length, 'decorate keeps every channel');

// Find by original hash (and optionally original name) for assertions.
// Decoration preserves c.name as-is and writes the user-facing string to
// c.displayName, so matching on c.name is unambiguous.
function find(hash, name) {
  return out.find(c => c.hash === hash && (name == null || c.name === name));
}

const mine185 = find(185, 'ch185');
assert(mine185 && mine185.displayName === 'Encrypted (0xB9) — possible keys: Levski, Another-key',
  'hash 185 + two stored keys remains opaque and labels both possible matches');
assert(mine185 && mine185.group === 'mine',
  'hash 185 grouped as "mine"');

const mine30 = find(30, 'ch30');
assert(mine30 && mine30.displayName === 'Encrypted (0x1E) — possible key: Garage',
  'hash 30 with stored key + label keeps the opaque identity (label hint only)');
assert(mine30 && mine30.group === 'mine', 'hash 30 grouped as "mine"');

const ch64 = find(64, 'ch64');
assert(ch64 && ch64.displayName === 'Encrypted (0x40)',
  'unknown encrypted ch64 → "Encrypted (0x40)" (no nonsense "ch64")');
assert(ch64 && ch64.group === 'encrypted', 'unknown encrypted grouped as "encrypted"');

const pub = find(17, 'public');
assert(pub && pub.displayName === 'public', 'cleartext public name preserved');
assert(pub && pub.group === 'network', 'cleartext public grouped as "network"');

const test = find(217, '#test');
assert(test && test.group === 'network', 'rainbow-known #test grouped as "network"');

// Rainbow-table hit on an ENCRYPTED channel — actually exercises the
// "encrypted but server has the real name" branch (was previously dead-untested).
const rainbow = find(12, 'public-meshcore');
assert(rainbow && rainbow.encrypted === true,
  'rainbow row preserves encrypted=true');
assert(rainbow && rainbow.displayName === 'Encrypted (0x0C)',
  'legacy rainbow-named but encrypted row remains opaque, not a confirmed name');
assert(rainbow && rainbow.group === 'encrypted',
  'rainbow-named encrypted row is not a network identity');

// Empty-name encrypted: must NOT leak through with displayName = ''.
const empty = find(200, '');
assert(empty && empty.displayName === 'Encrypted (0xC8)',
  'encrypted with empty name → render as opaque encrypted placeholder');
assert(empty && empty.group === 'encrypted',
  'encrypted with empty name → group = "encrypted"');

// No "chNNN" leaks into displayName for any row.
const leak = out.find(c => /^ch(\d+|\?)$/.test(c.displayName));
assert(!leak, 'no displayName matches the raw chNNN placeholder');

console.log('\n=== Grouped table render: order + sort ===');

const tbody = global._analyticsChannelTbodyHtml(out, 'messages', 'desc', {
  grouped: true,
});
assert(typeof tbody === 'string' && tbody.length > 0,
  'channelTbodyHtml accepts grouped option and returns html');

// Group headers must appear in order: My Channels, Network, Encrypted.
const iMine = tbody.indexOf('My Channels');
const iNet  = tbody.indexOf('Network');
const iEnc = tbody.indexOf('> Encrypted <span', iNet);
assert(tbody.includes('Possible matches to My Channels') && iNet > iMine && iEnc > iNet,
  'group headers describe possible matches, rather than confirmed My Channels');

// Within "mine" section, hash=30 (75 msgs) > hash=185 (50 msgs).
const i30  = tbody.indexOf('Garage');
const i185 = tbody.indexOf('Levski');
assert(i30 > 0 && i185 > i30,
  'within "My Channels" sort by messages desc (Garage 75 before Levski 50)');

// Within "network" section, #test (200) > public (100) > #earthquake (10).
const iT = tbody.indexOf('#test');
const iP = tbody.indexOf('public');
const iE = tbody.indexOf('#earthquake');
assert(iT > 0 && iP > iT && iE > iP,
  'within "Network" sort by messages desc (#test → public → #earthquake)');

// Within "encrypted" section, ch64 (300 msgs) appears (only one entry).
assert(tbody.indexOf('0x40') > iNet, 'encrypted section contains 0x40');

const sameByte = decorate([
  {hash: '17', name: 'Public', messages: 2, senders: 1, encrypted: false},
  {hash: '17', name: 'Other', messages: 1, senders: 1, encrypted: false},
  {hash: '17', name: 'ch17', messages: 3, senders: 0, encrypted: true}
], {17: ['Other']}, {});
const sameByteHTML = global._analyticsChannelTbodyHtml(sameByte, 'messages', 'desc', {grouped:true});
assert(sameByte.length === 3 && sameByte[0].displayName === 'Public' &&
  sameByte[1].displayName === 'Other' && sameByte[2].displayName === 'Encrypted (0x11) — possible key: Other',
  'same-byte decoded names and unknown bucket stay distinct even with local key');
assert(sameByteHTML.includes('data-value="#/channels/Public"') &&
  sameByteHTML.includes('data-value="#/channels/Other"') &&
  sameByteHTML.includes('data-value="#/channels"'),
  'decoded rows navigate by name; opaque bucket does not select a named channel');
assert(!sameByteHTML.includes('#/channels?ch=17'), 'byte collision is not a channel navigation identity');
const hostileLabel = decorate([{hash: '17', name: 'ch17', encrypted: true, messages: 1, senders: 0}],
  {17:['Other']}, {Other:'<img src=x onerror=__x=1>'});
assert(!/<img\b/i.test(global._analyticsChannelTbodyHtml(hostileLabel, 'messages', 'desc', {grouped:true})),
  'possible local key label is escaped');

const zeroHint = decorate([
  {hash: '0', name: 'ch0', messages: 1, senders: 0, encrypted: true},
  {hash: '?', name: 'ch?', messages: 1, senders: 0, encrypted: true},
], {0: ['psk:abcd0123', 'psk:1234abcd']}, {'psk:1234abcd':'Labeled'});
assert(zeroHint[0].displayName === 'Encrypted (0x00) — possible keys: Private Channel, Labeled' &&
  zeroHint[0].group === 'mine' && !zeroHint[0].displayNameHtml.includes('abcd0123'),
  'zero hash retains private local hint without leaking the PSK prefix');
assert(zeroHint[1].displayName === 'Encrypted' && zeroHint[1].group === 'encrypted',
  'missing hash is distinct from byte zero and never matches a local key');
const sortHashes = dir => global._analyticsSortChannels(['128', '2', '?', '0', '17'].map(hash => ({hash})), 'hash', dir).map(c => c.hash);
assert(JSON.stringify(sortHashes('asc')) === JSON.stringify(['0','2','17','128','?']) &&
  JSON.stringify(sortHashes('desc')) === JSON.stringify(['128','17','2','0','?']),
  'wire hash sorting uses byte values with unknown last in either direction');

const timeline = global._analyticsRenderChannelTimeline;
assert(typeof timeline === 'function', 'timeline helper exported');
if (typeof timeline === 'function') {
  const rows = [
    {hour: '2026-05-01T12', channel: 'ch17', hash: '17', encrypted: false, count: 2},
    {hour: '2026-05-01T12', channel: 'ch17', hash: '17', encrypted: true, count: 3},
    {hour: '2026-05-01T12', channel: 'ch17', hash: '19', encrypted: false, count: 1},
  ];
  const chart = timeline(rows);
  assert((chart.match(/<polyline/g) || []).length === 3, 'timeline distinguishes both names/hash and unknown status');
  assert(chart.includes('Encrypted (0x11)') && chart.includes('ch17'),
    'timeline unknown bucket is opaque and decoded name is retained');
}

// The Channels page used to carry a "Channel Analytics" chip linking to
// #/analytics (#1042). The #1367 chat-app redesign (#1376) dropped it on
// purpose; test-issue-1367-channels-chat-app-e2e.js covers the rendered header.
// Keep a source-level guard so the chip does not creep back in unnoticed.
console.log('\n=== Channels page no longer links to Analytics (#1376) ===');

const channelsSrc = fs.readFileSync(
  path.join(__dirname, 'public/channels.js'),
  'utf8'
);
assert(!/#\/analytics/.test(channelsSrc) && !/ch-analytics-link/.test(channelsSrc),
  'channels.js has no #/analytics link or .ch-analytics-link chip (dropped in #1376)');

// The real hash-map builder must keep all candidate names, not last-write
// one of two matching local keys. No network request or decryption needed.
global.ChannelDecrypt = {
  getStoredKeys: () => ({Zed: 'test-key-a', Alpha: 'test-key-b', Bad: 'invalid'}),
  hexToBytes: key => key === 'invalid' ? new Uint8Array(1) : new Uint8Array(16),
  computeChannelHash: async () => 17
};
global._analyticsBuildHashKeyMap().then(map => {
  assert(JSON.stringify(map[17]) === JSON.stringify(['Alpha', 'Zed']),
    'local hash builder keeps every valid matching key in deterministic order');
}).catch(err => assert(false, 'key map builder: ' + err)).finally(() => {
  console.log('\n' + (failed ? '✗ ' + failed + ' failed, ' : '') + passed + ' passed');
  process.exit(failed ? 1 : 0);
});
