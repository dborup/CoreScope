/* test-node-telemetry.js — unit tests for public/node-telemetry.js (gateway
 * background telemetry): the texts for refusals and failed tries,
 * the readings' units, the restarts, the shared layout, the nearest point
 * for a marker, the public section's texts, the daily answers' (the
 * firmware line, the repeaters it hears directly), the Telemetry button's
 * chip (viewButton), and the node page's five
 * tiles: the tile helpers shared with the
 * view (tileModel, tiles) on the node page's answer, and the view's
 * address each links to (viewHref). The owner's block and the public
 * section themselves (fetching, turning on and off, the tiles in a page)
 * are tested in a browser by test-node-telemetry-e2e.js.
 *
 * mesh-session.js and node-remote.js are loaded first, as on the page: a
 * sensor's unit comes from node-remote.js, and the words on firmware
 * before 1.14 come from mesh-session.js.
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
for (const f of ['public/mesh-session.js', 'public/node-remote.js', 'public/node-telemetry.js']) {
  vm.runInContext(fs.readFileSync(path.join(__dirname, f), 'utf8'), ctx);
}
const NT = ctx.window.NodeTelemetry;
const NR = ctx.window.NodeRemote;
const MS = ctx.window.MeshSession;
const plain = (x) => JSON.parse(JSON.stringify(x));

console.log('\n=== node-telemetry.js ===\n');

console.log('-- labels and units (shared with Remote access) --');
eq([NR.lppLabel('voltage', 1), NR.lppLabel('temperature', 2), NR.lppLabel('gps', 1), NR.lppLabel('battery_v', 1)],
  ['Voltage', 'Temperature (channel 2)', 'GPS', 'Battery v'], 'labels, with the channel when it is not the repeater’s own');
eq([NR.lppUnit('voltage'), NR.lppUnit('temperature'), NR.lppUnit('direction'), NR.lppUnit('generic')],
  [' V', ' °C', '°', ''], 'units');
eq(plain(NR.lppRows([{ name: 'voltage', channel: 1, value: 4.12 }, { name: 'humidity', channel: 3, value: 40 }])),
  [['Voltage', '4.12 V'], ['Humidity (channel 3)', '40 %']], 'the guest sensor table still reads the same');

console.log('-- refusals --');
eq(NT.refusalText(401, null), 'You are signed out. Sign in again.', '401');
eq(NT.refusalText(404, { error: 'not found' }), 'Background telemetry is off on this site.', '404');
eq(NT.refusalText(429, { reason: 'rate_limited' }, '120'), 'Too many changes. Try again in 120 s.', '429 with Retry-After');
eq(NT.refusalText(429, null, null), 'Too many changes. Try again shortly.', '429 without');
eq(NT.refusalText(429, null, '0.4'), 'Too many changes. Try again in 1 s.', 'a fraction of a second rounds up');
eq(NT.refusalText(503, { error: 'busy' }, '5'), 'CoreScope is busy. Try again in 5 s.', '503');
eq(NT.refusalText(403, { reason: 'not_verified_owner' }), 'Only a verified owner of this repeater can do this.', '403 not the owner');
eq(NT.refusalText(409, { reason: 'observer_unavailable' }), 'That observer no longer offers remote access. Pick another, or reload the page.', '409 observer');
eq(NT.refusalText(422, { reason: 'target_not_repeater' }), 'CoreScope does not list this node as a repeater.', '422 not a repeater');
eq(NT.refusalText(403, { error: 'cross-site request refused' }), 'CoreScope refused it (HTTP 403).', '403 without a reason');
eq(NT.refusalText(400, { reason: '<b>x</b>' }), 'CoreScope refused it (HTTP 400, <b>x</b>).', 'an unknown reason is named (as text)');
eq(NT.refusalText(400, { reason: 7 }), 'CoreScope refused it (HTTP 400).', 'a reason that is not a string is left out');
eq(NT.refusalText(500, 'nonsense'), 'CoreScope refused it (HTTP 500).', 'a body that is not an object');

console.log('-- the ingestor’s answers --');
assert(/hash/.test(NT.reasonText('same_hash')) && /MeshView/.test(NT.reasonText('same_hash')), 'same_hash says why');
eq(NT.reasonText('expired'), 'CoreScope did not get to it in time. Try again.', 'expired');
eq(NT.reasonText('not_enabled'), 'It was not on.', 'turning off what was not on');
eq(NT.reasonText('gateway_closed'), 'This site no longer lets your account turn background telemetry on.', 'gateway_closed (gateway.allowCompanions)');
eq(NT.lastErrorText('gateway_closed'), 'this site no longer lets your account use remote access', 'gateway_closed as a last error');
// A route through a repeater in between: the server's 422, the ingestor's refusal, its last error.
eq(NT.refusalText(422, { reason: 'hop_invalid' }), 'That route through a repeater in between is not offered for this repeater now. Pick another, or reload the page.', '422 hop_invalid');
eq(NT.reasonText('hop_invalid'), NT.refusalText(422, { reason: 'hop_invalid' }), 'hop_invalid refused by the ingestor: the same');
eq(NT.lastErrorText('hop_invalid'), 'the repeater in between no longer passes MeshView’s checks (another repeater has the same first two bytes, it no longer confirms 2-byte paths, or its forwarding is off); turn this off and on again to pick another route',
  'hop_invalid as a last error');
eq(NT.reasonText('odd_reason'), 'CoreScope refused it (odd_reason).', 'an unknown reason is named');
eq(NT.reasonText(''), 'CoreScope refused it.', 'no reason');
eq(NT.lastErrorText('observer_unavailable'), 'the observer no longer offered remote access', 'a known last error');
eq(NT.lastErrorText('telemetry_limit'), 'this site had asked as many repeaters as its telemetry budget allows that hour', 'telemetry_limit (its own budget)');
eq(['account_limit', 'instance_limit', 'flood_limit'].map(NT.lastErrorText), ['account_limit', 'instance_limit', 'flood_limit'],
  'the command limits are not telemetry’s: no text for them');
eq(NT.lastErrorText('weird'), 'weird', 'an unknown last error is shown as it is');

console.log('-- the readings’ units --');
const st = (name, pts) => ({ name: name, channel: 0, points: pts || [[100, 1]] });
const ALL = ['noise_floor_dbm', 'tx_air_pct', 'rx_air_pct', 'recv_per_hour', 'sent_per_hour', 'last_rssi_dbm', 'last_snr_db', 'tx_queue',
  'recv_flood_per_hour', 'recv_direct_per_hour', 'sent_flood_per_hour', 'sent_direct_per_hour', 'flood_dups_per_hour', 'direct_dups_per_hour',
  'recv_errors_per_hour', 'radio_error_flags'];
eq(ALL.map((n) => NT.unit(st(n))),
  [' dBm', ' %', ' %', '/h', '/h', ' dBm', ' dB', '', '/h', '/h', '/h', '/h', '/h', '/h', '/h', ''],
  'the status’s units (channel 0)');
eq([NT.unit({ name: 'voltage', channel: 1 }), NT.unit({ name: 'temperature', channel: 2 }), NT.unit({ name: 'noise_floor_dbm', channel: 2 })],
  [' V', ' °C', ''], 'a sensor’s come from Remote access, even with a status’s name on another channel');

console.log('-- the radio’s error flags (Dispatcher.h ERR_EVENT_*) --');
eq([0, 1, 2, 4, 256].map(NT.errFlagsText), ['none', 'no free packet buffer', 'the channel stayed busy too long',
  'the radio was out of receive for 8 s', 'an admin command with invalid text'], 'each flag');
eq(NT.errFlagsText(0x0107), 'no free packet buffer, the channel stayed busy too long, the radio was out of receive for 8 s, an admin command with invalid text',
  'all of them, in bit order');
eq(NT.errFlagsText(0x8009), 'no free packet buffer, bit 3, bit 15', 'unknown bits by number');
eq([-1, 1.5, NaN, 'x', null, 0x10001].map(NT.errFlagsText), ['', '', '', '', '', ''], 'not a 16-bit field: nothing');

console.log('-- restarts, from the uptime --');
const H1 = 3600;
const up = (pts, channel) => [{ name: 'uptime_secs', channel: channel == null ? 0 : channel, points: pts }];
eq(plain(NT.restartTimes([])), [], 'no uptime: none');
eq(plain(NT.restartTimes(null)), [], 'no series');
eq(plain(NT.restartTimes(up([[10000, 5000], [10000 + H1, 5000 + H1 - 3], [10000 + 2 * H1, 5000 + 2 * H1 + 2]]))), [5000],
  'one run: its start, known from the first reading (answer delays within the slack)');
eq(plain(NT.restartTimes(up([[10000 + H1, 5000 + H1], [10000, 5000]]))), [5000], 'points in any order');
eq(plain(NT.restartTimes(up([[10000, 5000], [10000 + H1, 600], [10000 + 2 * H1, 600 + H1]]))), [5000, 10000 + H1 - 600],
  'the uptime fell: a restart, 600 s before that answer');
eq(plain(NT.restartTimes(up([[10000, 5000], [10000 + 3 * H1, 5000 + H1]]))), [5000, 10000 + 3 * H1 - 5000 - H1],
  'a restart the uptime hides: it rose by less than the time that passed');
eq(plain(NT.restartTimes(up([[10000, 5000], [10000 + H1, 5000 + H1 - 120]]))), [5000], 'within the slack: no restart');
eq(plain(NT.restartTimes(up([[10000, 5000], [10000 + H1, 5000 + H1 - 121]]))), [5000, 10000 + H1 - 5000 - H1 + 121], 'past it: a restart');
eq(plain(NT.restartTimes(up([[10000, 5000], [20000, 'x'], [Infinity, 1], [30000, -1]]))), [5000], 'malformed points are skipped');
eq(plain(NT.restartTimes(up([[10000, 5000]], 1))), [], 'an uptime on a sensor channel is not the status');

console.log('-- the layout --');
const PAD = { l: 50, r: 10, t: 10, b: 20 };
let L = NT.layout([[0, 1], [50, 3], [100, 2]], 0, 100, 160, 120, PAD);
eq(L.xs, [50, 100, 150], 'x runs from the left padding to the right one');
eq([L.lo, L.hi], [1, 3], 'the lowest and highest reading');
assert(L.yHi < L.yLo && L.ys[1] === L.yHi && L.ys[0] === L.yLo, 'the highest reading is the highest point');
assert(L.yHi > PAD.t && L.yLo < 120 - PAD.b, 'a margin above and below the readings');
eq(L.d, 'M50 ' + L.ys[0] + 'L100 ' + L.ys[1] + 'L150 ' + L.ys[2], 'the path joins the points in order');
L = NT.layout([[0, 4.1], [100, 4.1]], 0, 100, 160, 120, PAD);
eq([L.ys[0], L.ys[1], L.yHi, L.yLo], [55, 55, 55, 55], 'a flat series sits in the middle');
L = NT.layout([[0, 0], [100, 0]], 0, 100, 160, 120, PAD);
eq(L.ys, [55, 55], 'a flat zero series too (no division by zero)');
L = NT.layout([[-50, 1], [150, 2]], 0, 100, 160, 120, PAD);
eq(L.xs, [50, 150], 'points outside the window are held at its edges');
L = NT.layout([[5, 1]], 5, 5, 160, 120, PAD);
assert(isFinite(L.xs[0]) && isFinite(L.ys[0]), 'one point in an empty window');

console.log('-- the nearest reading (a marker’s point) --');
eq([NT.nearest([], 5), NT.nearest([10], 99), NT.nearest([10, 20, 30], 0), NT.nearest([10, 20, 30], 99)], [-1, 0, 0, 2], 'empty, one, before, after');
eq([NT.nearest([10, 20, 30], 14), NT.nearest([10, 20, 30], 16), NT.nearest([10, 20, 30], 15)], [0, 1, 0], 'the nearest; a tie takes the earlier');
const many = Array.from({ length: 5000 }, (_, i) => i * 2);
eq([NT.nearest(many, 4321), NT.nearest(many, 4322.9), NT.nearest(many, 9998)], [2160, 2161, 4999], 'binary search over 5000 points');

console.log('-- numbers --');
eq(['4.123', '21.53', '123.4', '-12.34', '0', '1000.6', '1'].map((v) => NT.fmt(Number(v))),
  ['4.12', '21.5', '123', '-12.3', '0', '1001', '1'], 'three significant digits, whole numbers from 100 up');
eq(['0.004', '0.01234', '-0.001', '0.999', '0.5'].map((v) => NT.fmt(Number(v))),
  ['0.004', '0.0123', '-0.001', '0.999', '0.5'], 'a small reading keeps its digits (0.004 A is not 0 A)');

console.log('-- public readings --');
const ago = (s) => 'AGO(' + s + ')';
// The first line in parts: the text before the Scout, the Scout, the text after.
const introText = (p) => p.before + (p.via ? p.via.label : '') + p.after;
const SCOUT = 'B0'.repeat(32);
const hill = { id: SCOUT, key: SCOUT, name: 'Hill observer' };
eq(plain(NT.publicIntro({ enabled: true, intervalMinutes: 60, lastOkAt: 1796385000, via: hill }, ago)),
  { before: 'Last reading AGO(1796385000) · asked every hour through ', via: { label: 'Hill observer', id: SCOUT }, hops: [], after: ', at its owner’s request.' },
  'on, with a reading and a Scout: its parts');
eq(introText(NT.publicIntro({ enabled: true, intervalMinutes: 60, lastOkAt: 1796385000, via: hill }, ago)),
  'Last reading AGO(1796385000) · asked every hour through Hill observer, at its owner’s request.', 'on, with a reading: the line word for word');
eq(introText(NT.publicIntro({ enabled: true, intervalMinutes: 120, lastOkAt: null, via: hill }, ago)),
  'Asked every 2 hours through Hill observer, at its owner’s request.', 'on, no reading yet, another interval');
eq(introText(NT.publicIntro({ enabled: true, via: hill }, ago)), 'Asked every hour through Hill observer, at its owner’s request.', 'no interval: every hour');
eq(introText(NT.publicIntro({ enabled: true, intervalMinutes: 360, backedOff: true, lastOkAt: 1796385000, via: hill }, ago)),
  'Last reading AGO(1796385000) · asked through Hill observer, at its owner’s request. It has not answered lately, so it is asked only every 6 hours for now.',
  'backed off');
// No Scout in the answer (via null, or a server without it): no observer at
// all, and no "through an observer".
for (const [via, what] of [[null, 'null'], [undefined, 'absent'], ['B0', 'not an object'], [{ id: '', key: '', name: '' }, 'nothing to name']]) {
  const p = NT.publicIntro({ enabled: true, intervalMinutes: 60, lastOkAt: 1796385000, via: via }, ago);
  eq([p.via, introText(p)], [null, 'Last reading AGO(1796385000) · asked every hour, at its owner’s request.'], 'on, via ' + what + ': no observer named');
  assert(!/through|observer|Scout/.test(introText(p)), 'on, via ' + what + ': no generic observer text');
}
eq(introText(NT.publicIntro({ enabled: true, intervalMinutes: 360, backedOff: true, via: null }, ago)),
  'Asked at its owner’s request. It has not answered lately, so it is asked only every 6 hours for now.', 'backed off, no reading, no Scout');
eq(introText(NT.publicIntro({ enabled: true, intervalMinutes: 360, backedOff: true, via: hill }, ago)),
  'Asked through Hill observer, at its owner’s request. It has not answered lately, so it is asked only every 6 hours for now.', 'backed off, no reading yet');
eq(introText(NT.publicIntro({ enabled: false, intervalMinutes: 360, backedOff: true }, ago)).indexOf('lately'), -1, 'off: no back-off text');
const off = NT.publicIntro({ enabled: false, lastOkAt: 1796385000, via: hill }, ago);
eq(plain(off), { before: 'MeshView no longer asks this repeater for its readings, at its owner’s request. These are the readings of the last 7 days.', via: null, hops: [], after: '' },
  'off, with readings left: no Scout named, even if an answer carried one');
assert(introText(NT.publicIntro({ enabled: 'true', via: hill }, ago)).startsWith('MeshView no longer asks'), 'only true is on');
// The label and the link's target.
eq(plain(NT.publicIntro({ enabled: true, via: { id: '', key: 'C3'.repeat(32), name: '' } }, ago).via), { label: 'C3C3C3C3', id: '' },
  'no name: the first 8 characters of the key; no row: no id');
eq(plain(NT.publicIntro({ enabled: true, via: { id: 'b0'.repeat(32), key: SCOUT, name: 'Low' } }, ago).via), { label: 'Low', id: 'b0'.repeat(32) },
  'an id in lower case is kept as the server spelled it');
eq(plain(NT.publicIntro({ enabled: true, via: { id: 7, key: SCOUT, name: 9 } }, ago).via), { label: 'B0B0B0B0', id: '' }, 'fields that are not strings are not used');
const HOSTILE = '<img src=x onerror="window.__xss=1">';
eq(NT.publicIntro({ enabled: true, via: { id: SCOUT, key: SCOUT, name: HOSTILE } }, ago).via.label, HOSTILE, 'a hostile name is the label as given (text)');

console.log('-- the first line in the page --');
// A small document: textContent sets one text child; innerHTML is never used.
function fakeDocument() {
  const textNode = (t) => ({ nodeType: 3, data: String(t), get textContent() { return this.data; } });
  return {
    createTextNode: textNode,
    createElement: (tag) => ({
      nodeType: 1, tagName: tag.toUpperCase(), childNodes: [], attrs: {}, className: '',
      get textContent() { return this.childNodes.map((c) => c.textContent).join(''); },
      set textContent(t) { this.childNodes = [textNode(t)]; },
      set innerHTML(_) { throw new Error('innerHTML used'); },
      appendChild(c) { this.childNodes.push(c); return c; },
      setAttribute(k, v) { this.attrs[k] = String(v); },
    }),
  };
}
ctx.document = fakeDocument();
const elements = (n) => n.childNodes.filter((c) => c.nodeType === 1);
const line = (state) => NT.introLine(NT.publicIntro(state, ago));
let p = line({ enabled: true, intervalMinutes: 60, lastOkAt: 1796385000, via: { id: 'b0'.repeat(32), key: SCOUT, name: 'Hill observer' } });
let kids = elements(p);
eq([p.tagName, p.className, p.attrs['data-testid'], p.textContent],
  ['P', 'nr-hint', 'node-telemetry-public-intro', 'Last reading AGO(1796385000) · asked every hour through Hill observer, at its owner’s request.'], 'the line');
eq(kids.map((k) => [k.tagName, k.className, k.textContent, k.href, k.attrs['data-testid']]),
  [['A', 'nt-via', 'Hill observer', '#/observers/' + 'b0'.repeat(32), 'node-telemetry-via']], 'the Scout links to its page, the lower-case id as given');
eq(kids[0].childNodes.map((c) => c.nodeType), [3], 'the link holds text only');
p = line({ enabled: true, via: { id: 'obs/1 ?x', key: SCOUT, name: 'Odd id' } });
eq(elements(p)[0].href, '#/observers/obs%2F1%20%3Fx', 'the id is encoded into the link');
p = line({ enabled: true, via: { id: SCOUT, key: SCOUT, name: HOSTILE } });
kids = elements(p);
eq([kids.length, kids[0].tagName, kids[0].textContent, elements(kids[0]).length], [1, 'A', HOSTILE, 0], 'a hostile name stays text: no element from it');
p = line({ enabled: true, via: { id: '', key: 'C3'.repeat(32), name: '' } });
kids = elements(p);
eq(kids.map((k) => [k.tagName, k.textContent, 'href' in k]), [['SPAN', 'C3C3C3C3', false]], 'no id: the label as plain text, no link');
eq(p.textContent, 'Asked every hour through C3C3C3C3, at its owner’s request.', 'no id, no name: the short key in the line');
for (const st of [{ enabled: true, via: null }, { enabled: false, via: { id: SCOUT, key: SCOUT, name: 'Hill observer' } }]) {
  p = line(st);
  eq([elements(p).length, /through|Hill/.test(p.textContent)], [0, false], 'no Scout' + (st.enabled ? '' : ' while off') + ': no link and no name');
}
// The repeaters in between , a list: " via <M>"
// after the observer, each M a link to its node page, or text when the site
// knows no one repeater by it; a chain in order, joined by arrows.
const MKEY = '49'.repeat(32);
p = line({ enabled: true, via: { id: 'b0'.repeat(32), key: SCOUT, name: 'Hill observer', hops: [{ prefix: '4949', pubkey: MKEY, name: 'Kunsthall' }] } });
kids = elements(p);
eq(p.textContent, 'Asked every hour through Hill observer via Kunsthall, at its owner’s request.', 'a hop: named after the Scout');
eq(kids.map((k) => [k.tagName, k.className, k.textContent, k.href, k.attrs['data-testid']]),
  [['A', 'nt-via', 'Hill observer', '#/observers/' + 'b0'.repeat(32), 'node-telemetry-via'], ['A', 'nt-via', 'Kunsthall', '#/nodes/' + MKEY, 'node-telemetry-hop']],
  'the hop links to its node page');
p = line({ enabled: true, via: { id: '', key: SCOUT, name: 'Hill observer', hops: [{ prefix: '4949', pubkey: '', name: '' }] } });
eq([p.textContent, elements(p).map((k) => [k.tagName, 'href' in k])], ['Asked every hour through Hill observer via 4949, at its owner’s request.', [['SPAN', false], ['SPAN', false]]],
  'a hop the site knows no one repeater by: its prefix, as text');
p = line({ enabled: true, via: { id: '', key: SCOUT, name: 'Hill observer', hops: [{ prefix: '4949', pubkey: MKEY, name: HOSTILE }] } });
eq([elements(p)[1].textContent, elements(elements(p)[1]).length], [HOSTILE, 0], 'a hostile hop name stays text');
// A chain: each hop in order, a link or text, with an arrow between.
const M2KEY = 'e5'.repeat(32);
p = line({ enabled: true, via: { id: '', key: SCOUT, name: 'Hill observer', hops: [{ prefix: '4949', pubkey: MKEY, name: 'Kunsthall' }, { prefix: 'e5e5', pubkey: M2KEY, name: '' }, { prefix: '1a2b', pubkey: '', name: '' }] } });
eq(p.textContent, 'Asked every hour through Hill observer via Kunsthall → e5e5e5e5 → 1a2b, at its owner’s request.', 'a chain: its hops in order');
eq(elements(p).map((k) => [k.tagName, k.textContent, k.href, k.attrs['data-testid']]),
  [['SPAN', 'Hill observer', undefined, 'node-telemetry-via'], ['A', 'Kunsthall', '#/nodes/' + MKEY, 'node-telemetry-hop'],
    ['A', 'e5e5e5e5', '#/nodes/' + M2KEY, 'node-telemetry-hop'], ['SPAN', '1a2b', undefined, 'node-telemetry-hop']], 'each hop its own link or text');
for (const hops of [undefined, null, [], [null], [{ prefix: '494' }], [{ prefix: '4G49' }], [{ prefix: 'ABCD' }], ['x'], 'x', { prefix: '4949' },
  [{ prefix: '4949' }, { prefix: '494' }], [{ prefix: '1111' }, { prefix: '2222' }, { prefix: '3333' }, { prefix: '4444' }, { prefix: '5555' }]]) {
  p = line({ enabled: true, via: { id: '', key: SCOUT, name: 'Hill observer', hops: hops } });
  eq(p.textContent, 'Asked every hour through Hill observer, at its owner’s request.', 'hops ' + JSON.stringify(hops) + ': none named');
}
eq(plain(NT.publicIntro({ enabled: true, via: { id: '', key: '', name: '', hops: [{ prefix: '4949', pubkey: MKEY, name: 'Kunsthall' }] } }, ago)).hops, [],
  'no Scout to name: no hop either');
// The old shape (one hop as hop) is not read: the server sends hops.
p = line({ enabled: true, via: { id: '', key: SCOUT, name: 'Hill observer', hop: { prefix: '4949', pubkey: MKEY, name: 'Kunsthall' } } });
eq(p.textContent, 'Asked every hour through Hill observer, at its owner’s request.', 'hop alone: not read');
delete ctx.document;
assert(/^The readings are public/.test(NT.publicLine({ public: true })), 'public: says so before turning on');
assert(/^The readings are public/.test(NT.publicLine({})), 'a state without the flag reads as public (the safe consent text)');
assert(/does not show .* to the public: only you see them/.test(NT.publicLine({ public: false })), 'not public: only the owner sees them');
// Readings are kept for years, so the consent text says before turning on that
// they stay public after a later opt-out. The not-public line is unchanged and says no such thing.
eq(NT.publicLine({ public: true }),
  'The readings are public: anyone can see them in the Telemetry section of this page. They stay public after you turn this off, for as long as this site keeps readings.',
  'public: the readings stay after turning off');
eq(NT.publicLine({}), NT.publicLine({ public: true }), 'no flag: the same public text');
eq(NT.publicLine({ public: false }),
  'This site does not show this repeater’s readings to the public: only you see them, in the Telemetry section of this page.',
  'not public: unchanged');
assert(!/turn this off|stay public/.test(NT.publicLine({ public: false })), 'not public: no word of staying public');

console.log('-- the daily answers --');
eq(NT.firmwareText({ version: 'v1.19.0', at: 1796385000 }, ago), 'Firmware v1.19.0, as it reported AGO(1796385000).', 'the firmware line');
eq(NT.firmwareText({ version: 'v1.19.0-custom' }, ago), 'Firmware v1.19.0-custom.', 'no time: the version alone');
eq([NT.firmwareText(null, ago), NT.firmwareText({ version: '' }, ago), NT.firmwareText({ version: 7, at: 1 }, ago)], ['', '', ''],
  'nothing to show: no line');

console.log('-- firmware before 1.14 --');
// Every packet MeshView sends goes at path length 0x40, which a
// repeater before 1.14.0 drops: a warning under the firmware line, from
// MeshSession's parser, and the owner's no-answer lines name it.
eq(NT.firmwareWarning({ version: 'v1.13.0-e2571ac', at: 1796385000 }), MS.OLD_FIRMWARE_UPDATE, 'a version before 1.14: the warning');
eq(MS.OLD_FIRMWARE_UPDATE, 'This firmware is older than 1.14, so the repeater cannot answer anything this site sends. Update it to 1.14 or later.',
  'the shared words');
eq([NT.firmwareWarning({ version: 'v1.14.0' }), NT.firmwareWarning({ version: 'v1.19.0-a292187', at: 1 }), NT.firmwareWarning({ version: 'custom' }),
  NT.firmwareWarning({ version: 'v1.13' }), NT.firmwareWarning({ version: 7 }), NT.firmwareWarning({}), NT.firmwareWarning(null),
  NT.firmwareWarning(undefined)], ['', '', '', '', '', '', '', ''], 'from 1.14.0, or a version that cannot be read: no warning');
eq(NT.noAnswerText('setperm KEY 1', false), 'No answer yet. If none comes, check that the repeater gave MeshView’s key read access (setperm KEY 1).',
  'no answer yet: the grant, nothing of firmware before 1.14');
eq(NT.noAnswerText('setperm KEY 1', true), 'The requests since got no answer: check that the repeater still gives MeshView’s key read access ' +
  '(setperm KEY 1).', 'none since the last answer: the same');

console.log('-- the clock --');
const clock = (offsetSeconds, forwardingOff) => plain(NT.clockLines({ offsetSeconds: offsetSeconds, forwardingOff: !!forwardingOff, at: 9 }, ago));
eq(clock(0), [{ id: 'clock', warn: false, text: 'Clock on time, as it reported AGO(9).' }], 'on time');
eq([clock(-4)[0].text, clock(4)[0].text], ['Clock on time, as it reported AGO(9).', 'Clock on time, as it reported AGO(9).'],
  'a few seconds either way is the answer’s own delay: on time');
eq(clock(12), [{ id: 'clock', warn: false, text: 'Clock 12 s ahead, as it reported AGO(9).' }], 'seconds ahead');
eq(clock(-59)[0].text, 'Clock 59 s behind, as it reported AGO(9).', 'seconds behind');
eq(clock(-700)[0], { id: 'clock', warn: true, text: 'Its clock is 12 min behind, as it reported AGO(9).' }, 'more than 10 min: a warning');
eq([clock(600)[0].warn, clock(-600)[0].warn, clock(601)[0].warn, clock(-601)[0].warn], [false, false, true, true],
  'exactly 10 min is no warning, a second more is');
eq(clock(600)[0].text, 'Clock 10 min ahead, as it reported AGO(9).', '10 min');
eq(clock(201330)[0], { id: 'clock', warn: true, text: 'Its clock is 2 d 8 h ahead, as it reported AGO(9).' }, 'days ahead');
eq([clock(3599)[0].text, clock(5400)[0].text, clock(-86369)[0].text, clock(86370)[0].text, clock(172800)[0].text],
  ['Its clock is 1 h ahead, as it reported AGO(9).', 'Its clock is 1 h 30 min ahead, as it reported AGO(9).',
    'Its clock is 23 h 59 min behind, as it reported AGO(9).', 'Its clock is 1 d ahead, as it reported AGO(9).',
    'Its clock is 2 d ahead, as it reported AGO(9).'], 'hours and days, rounded');
// From 30 days the offset reads in whole months (a month is 1/12 of 365.2425
// days), from a year in years and months; "3453 d 5 h" was hard to read.
const DAY = 86400;
const span = (secs) => clock(secs)[0].text.replace(/^Its clock is /, '').replace(/, as it reported AGO\(9\)\.$/, '');
eq([span(-(29 * DAY + 23 * 3600)), span(30 * DAY), span(-30 * DAY)],
  ['29 d 23 h behind', 'about 1 month ahead', 'about 1 month behind'], 'days up to 30, then months');
eq([span(45 * DAY), span(46 * DAY), span(-300 * DAY)],
  ['about 1 month ahead', 'about 2 months ahead', 'about 10 months behind'], 'months, rounded, singular and plural');
eq([span(365 * DAY), span(-400 * DAY), span(730.485 * DAY), span(-(3453 * DAY + 5 * 3600))],
  ['about 1 year ahead', 'about 1 year 1 month behind', 'about 2 years ahead', 'about 9 years 5 months behind'],
  'years and months (a clock 3453 d 5 h behind)');
eq(clock(-(3453 * DAY + 5 * 3600))[0].warn, true, 'years off is a warning');
eq(clock(12, true),[{ id: 'clock', warn: false, text: 'Clock 12 s ahead, as it reported AGO(9).' },
  { id: 'forwarding', warn: true, text: 'Forwarding is turned off: it does not relay other nodes’ packets, as it reported AGO(9).' }],
'forwarding off: a warning after the clock');
eq(plain(NT.clockLines({ offsetSeconds: 0, forwardingOff: false }, ago)), [{ id: 'clock', warn: false, text: 'Clock on time.' }], 'no time: the line alone');
eq([NT.clockLines(null, ago), NT.clockLines({ offsetSeconds: '7', at: 9 }, ago), NT.clockLines({ offsetSeconds: NaN, at: 9 }, ago),
  NT.clockLines({ at: 9, forwardingOff: true }, ago)].map((x) => x.length), [0, 0, 0, 0], 'nothing to show: no lines');
eq(plain(NT.clockLines({ offsetSeconds: 1, forwardingOff: 'true', at: 9 }, ago)).length, 1, 'only true is forwarding off');
const KA = 'a1'.repeat(32), KB = 'b2'.repeat(32);
const list = [
  { prefix: 'a1a1a1a1a1a1', pubkey: KA, name: '<img src=x onerror=alert(1)>', heardAt: 100, snr: 10.25 },
  { prefix: 'b2b2b2b2b2b2', pubkey: KB, name: null, heardAt: 200, snr: 4.5 },
  { prefix: 'cccccccccccc', pubkey: null, name: null, heardAt: 300, snr: -3.75 },
  { prefix: 'dddddddddddd', pubkey: 'not-a-key', name: 'Spoof', heardAt: 400, snr: -5 },
];
eq(plain(NT.neighbourRows(list, ago)), [
  { pubkey: KA, label: '<img src=x onerror=alert(1)>', snr: '10.3 dB', heard: 'AGO(100)' },
  { pubkey: KB, label: 'b2b2b2b2b2b2', snr: '4.5 dB', heard: 'AGO(200)' },
  { pubkey: null, label: 'cccccccccccc', snr: '-3.75 dB', heard: 'AGO(300)' },
  { pubkey: null, label: 'dddddddddddd', snr: '-5 dB', heard: 'AGO(400)' },
], 'rows: a known node by name (as data), a nameless one by its key, the rest by prefix; a bad key is no link and its name unused');
eq(NT.neighbourRows([null, { prefix: 'ZZ', snr: 1, heardAt: 1 }, { prefix: 'aa', snr: 'x', heardAt: 1 }, { prefix: 'aa', snr: 1, heardAt: 0 },
  { prefix: 'aa', snr: Infinity, heardAt: 1 }, { prefix: 'aa', snr: null, heardAt: 1 }, { prefix: 'aa', snr: '5', heardAt: 1 },
  { prefix: 'aa', snr: 1, heardAt: '9' }, { snr: 1, heardAt: 1 }], ago).length, 0, 'entries the page cannot read are left out (a null SNR is not 0 dB)');
eq(NT.neighbourRows(undefined, ago).length, 0, 'no list: no rows');
const rows = (n) => NT.neighbourRows(list.slice(0, n), ago);
eq(NT.neighboursIntro({ at: 9, total: 14 }, rows(3), ago),
  '3 of the 14 repeaters it hears directly, strongest first, as it reported AGO(9). This site cannot name the ones shown by their key prefix.',
  'the strongest of more, one by prefix');
eq(NT.neighboursIntro({ at: 9, total: 2 }, rows(2), ago), 'The 2 repeaters it hears directly, strongest first, as it reported AGO(9).', 'all of them, all named');
eq(NT.neighboursIntro({ at: 9, total: 1 }, rows(1), ago), 'The repeater it hears directly, as it reported AGO(9).', 'one');
eq(NT.neighboursIntro({ at: 9, total: 0 }, [], ago), 'It had not heard any other repeater directly since it last started, as it reported AGO(9).', 'none');
eq(NT.neighboursIntro({ at: 9, total: 3 }, [], ago), 'It hears 3 repeaters directly, as it reported AGO(9), but this site shows none of them.', 'all hidden');
eq(NT.neighboursIntro({ at: 9, total: 1 }, [], ago), 'It hears one repeater directly, as it reported AGO(9), but this site shows none of them.', 'the one hidden');
eq(NT.neighboursIntro({ at: 9, total: 'x' }, [], ago), 'It had not heard any other repeater directly since it last started, as it reported AGO(9).', 'a total it cannot read is none');

console.log('-- how often --');
// The site's settings as the server sends them (GatewayTelemetrySchedule).
const SCHED = { turnMinutes: 60, sensorsHours: 3, dailyHours: 24, backoffAfter: 3, backoffHours: 6, observerPerHour: 20, spacingSeconds: 3, tickSeconds: 30 };
eq(NT.scheduleText(SCHED), 'MeshView asks it for its status every hour, its sensors every 3 hours, and its firmware version, the repeaters it hears directly and its clock every 24 hours, each in the minutes after an answer. After 3 requests in a row without an answer it asks only every 6 hours until it answers again.', 'the settings in words: the turn, the sensors, the daily ones, the back-off');
eq(NT.scheduleText(Object.assign({}, SCHED, { turnMinutes: 15, sensorsHours: 0, dailyHours: 12, backoffAfter: 2, backoffHours: 1 })),
  'MeshView asks it for its sensors every 15 minutes, and its firmware version, the repeaters it hears directly and its clock every 12 hours, ' +
  'each in the minutes after an answer. After 2 requests in a row without an answer it asks only every hour until it answers again.',
  'the status off: each turn asks the sensors; other settings, other words');
eq([undefined, null, {}, 'x', Object.assign({}, SCHED, { turnMinutes: '60' }), Object.assign({}, SCHED, { sensorsHours: -1 }),
  Object.assign({}, SCHED, { dailyHours: 1.5 }), Object.assign({}, SCHED, { backoffHours: 0 })].map((s) => NT.scheduleText(s)),
['', '', '', '', '', '', '', ''], 'no schedule (a server from before it), or one it cannot read: no line');
eq(NT.limitsText(SCHED), 'MeshView sends at most 20 requests an hour through one observer, 3 s apart or more, and looks for the ones due every 30 s.', 'the limits on one observer');
eq([NT.limitsText(null), NT.limitsText({ observerPerHour: 20, spacingSeconds: 3 }), NT.limitsText(Object.assign({}, SCHED, { observerPerHour: 0 }))],
  ['', '', ''], 'without them, or one it cannot read: no line');
eq(NT.limitsText(SCHED, 7), 'In the last hour MeshView sent 7 requests through this observer, of at most 20 an hour. They go 3 s apart or more, and MeshView looks for the ones due every 30 s.', 'with the last hour: the load against the limit');
eq([NT.limitsText(SCHED, 1), NT.limitsText(SCHED, 0), NT.limitsText(SCHED, '7'), NT.limitsText(SCHED, -1), NT.limitsText(null, 7)], [
  'In the last hour MeshView sent 1 request through this observer, of at most 20 an hour. They go 3 s apart or more, and MeshView looks for the ones due every 30 s.',
  'In the last hour MeshView sent 0 requests through this observer, of at most 20 an hour. They go 3 s apart or more, and MeshView looks for the ones due every 30 s.',
  NT.limitsText(SCHED), NT.limitsText(SCHED), ''], 'one request; none; a count it cannot read: the limits alone; no limits: no line');
// About when the next request goes, for everyone: a clock time within a day.
const NOW_C = 1796400000;
const hhmm = (s) => { const d = new Date(s * 1000); return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0'); };
eq(NT.nextTurnText(Object.assign({}, SCHED, { nextAt: NOW_C + 3000 }), NOW_C), 'The next request goes out about ' + hhmm(NOW_C + 3000) + '.', 'the next turn as a clock reads it');
eq(NT.nextTurnText(Object.assign({}, SCHED, { nextAt: NOW_C + 86400 }), NOW_C), 'The next request goes out about ' + NT.when(NOW_C + 86400) + '.', 'a day or more ahead: with the date');
eq([NT.nextTurnText(Object.assign({}, SCHED, { nextAt: NOW_C }), NOW_C), NT.nextTurnText(Object.assign({}, SCHED, { nextAt: NOW_C - 60 }), NOW_C)],
  ['The next request is due now.', 'The next request is due now.'], 'at or before now: due now');
eq([NT.nextTurnText(SCHED, NOW_C), NT.nextTurnText(Object.assign({}, SCHED, { nextAt: null }), NOW_C), NT.nextTurnText({ nextAt: NOW_C + 60 }, NOW_C), NT.nextTurnText(null, NOW_C)],
  ['', '', '', ''], 'no next turn, or no schedule it can read: nothing');
// When each request goes next, to the owner.
const NOW = 1796400000;
const ownerSched = Object.assign({}, SCHED, {
  nextAt: NOW + 3000, unanswered: 0, followUps: [
    { kind: 'sensors', everyHours: 3, lastAt: NOW - 600, nextAt: NOW + 10200 },
    { kind: 'firmware', everyHours: 24, lastAt: null, nextAt: NOW - 30 },
    { kind: 'neighbours', everyHours: 24, lastAt: NOW - 3600, nextAt: null },
    { kind: 'clock', everyHours: 24, lastAt: NOW - 3600, nextAt: NOW },
    { kind: 'other', everyHours: 1, lastAt: 1, nextAt: 2 },
    { kind: 'clock', everyHours: 0, lastAt: 1, nextAt: 2 },
    null,
  ],
});
eq(NT.nextLines({ intervalMinutes: 60, lastTryAt: NOW - 600, schedule: ownerSched }, NOW, ago), [
  'Status every hour: last asked AGO(' + (NOW - 600) + '), next AGO(' + (NOW + 3000) + ').',
  'Sensors every 3 hours: last asked AGO(' + (NOW - 600) + '), next AGO(' + (NOW + 10200) + ').',
  'Firmware version every 24 hours: not asked yet, next due now.',
  'Repeaters it hears directly every 24 hours: last asked AGO(' + (NOW - 3600) + ').',
  'Clock every 24 hours: last asked AGO(' + (NOW - 3600) + '), next due now.',
], 'the turn, then the follow-ups in order: how often, when last asked, when next (due now at or before now); no kind it knows or no interval: no line');
eq(NT.nextLines({ intervalMinutes: 360, lastTryAt: NOW - 600, schedule: Object.assign({}, ownerSched, { followUps: [] }) }, NOW, ago),
  ['Status every 6 hours: last asked AGO(' + (NOW - 600) + '), next AGO(' + (NOW + 3000) + ').'], 'backed off: the turn at the interval in force');
eq(NT.nextLines({ lastTryAt: NOW - 600, schedule: Object.assign({}, ownerSched, { sensorsHours: 0, followUps: 'x' }) }, NOW, ago),
  ['Sensors every hour: last asked AGO(' + (NOW - 600) + '), next AGO(' + (NOW + 3000) + ').'],
  'the status off: the turn asks the sensors; no interval of its own: the setting; follow-ups not a list: none');
eq([NT.nextLines({ lastTryAt: null, schedule: Object.assign({}, ownerSched, { nextAt: null }) }, NOW, ago), NT.nextLines({ lastTryAt: NOW, schedule: SCHED }, NOW, ago),
  NT.nextLines({ lastTryAt: NOW }, NOW, ago), NT.nextLines(null, NOW, ago)], [[], [], [], []],
'no next turn (before the first, the public schedule) or no schedule (a server from before it): no lines');

console.log('-- the public section is for repeaters only --');
// nodes.js gives only a repeater the card; mountPublic checks again.
function publicMount(role) {
  const asked = [];
  const host = { hidden: false, isConnected: true, attrs: {}, setAttribute(k, v) { this.attrs[k] = v; } };
  const h = NT.mountPublic(host, { public_key: 'ab'.repeat(32), role: role }, null, {
    enabled: () => { asked.push(role); return Promise.resolve(false); },
  });
  return { h, host, seen: () => [asked.length, host.hidden, Object.keys(host.attrs)] };
}
eq(publicMount('repeater').seen(), [1, true, ['data-testid']], 'a repeater: hidden until it has something, and asks once');
const companion = publicMount('companion');
eq(companion.seen(), [0, false, []], 'a companion: no section and no request');
companion.h.update({ enabled: true, intervalMinutes: 60, series: [] });
eq(companion.seen(), [0, false, []], 'a companion: the owner’s update draws nothing');

console.log('-- the Telemetry button --');
// A small DOM: elements with children, attributes, insertBefore and a
// data-testid lookup, enough for viewButton and icon.
function fakeDoc() {
  function node(tag, ns) {
    const e = {
      tagName: tag.toUpperCase(), namespaceURI: ns || null, attrs: {}, children: [], parentNode: null, className: '', href: '', style: {},
      setAttribute(k, v) { this.attrs[k] = String(v); },
      getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null; },
      appendChild(c) { return this.insertBefore(c, null); },
      insertBefore(c, ref) {
        const i = ref ? this.children.indexOf(ref) : -1;
        if (ref && i < 0) throw new Error('ref is not a child');
        if (i < 0) this.children.push(c); else this.children.splice(i, 0, c);
        c.parentNode = this;
        return c;
      },
      get nextSibling() {
        const sib = this.parentNode ? this.parentNode.children : [];
        return sib[sib.indexOf(this) + 1] || null;
      },
      querySelector(sel) {
        const m = /^\[data-testid="([^"]+)"\]$/.exec(sel);
        if (!m) throw new Error('unsupported selector ' + sel);
        for (const c of this.children) {
          if (c.getAttribute && c.getAttribute('data-testid') === m[1]) return c;
          const deep = c.querySelector ? c.querySelector(sel) : null;
          if (deep) return deep;
        }
        return null;
      },
      get textContent() { return this.children.map((c) => c.textContent).join(''); },
      set textContent(v) { this.children = [{ textContent: String(v) }]; },
    };
    return e;
  }
  return {
    createElement: (t) => node(t),
    createElementNS: (ns, t) => node(t, ns),
    createTextNode: (t) => ({ textContent: t, nodeType: 3 }),
  };
}
ctx.document = fakeDoc();
const KEY = 'ab'.repeat(32);
const row = ctx.document.createElement('div');
const reach = row.appendChild(ctx.document.createElement('a'));
reach.setAttribute('data-testid', 'reach');
const observer = row.appendChild(ctx.document.createElement('a'));
const btn = NT.viewButton(row, KEY, reach);
eq([btn.tagName, btn.className, btn.href, btn.getAttribute('data-testid')],
  ['A', 'btn-primary node-action-chip', '#/nodes/' + KEY + '/telemetry', 'node-telemetry-btn'],
  'a chip like its neighbours, linking to the Telemetry view, with its test id');
eq(row.children.indexOf(btn), 1, 'put right after the Reach chip, before the next one');
assert(row.children[2] === observer, 'the chip after Reach moves along');
eq(btn.textContent, ' Telemetry', 'labelled Telemetry, after its icon');
const ic = btn.children[0];
eq([ic.tagName, ic.namespaceURI, ic.getAttribute('class'), ic.getAttribute('aria-hidden'), ic.children[0].getAttribute('href')],
  ['SVG', 'http://www.w3.org/2000/svg', 'ph-icon', 'true', '/icons/phosphor-sprite.svg#ph-chart-line'], 'the chart-line icon, hidden from screen readers');
eq([NT.viewButton(row, KEY, reach) === btn, row.children.length], [true, 3], 'asked again (the field, then onShown): the same button, no second one');
const tail = ctx.document.createElement('div');
tail.appendChild(ctx.document.createElement('a'));
const last = NT.viewButton(tail, KEY.toUpperCase(), null);
eq([tail.children.indexOf(last), last.href], [1, '#/nodes/' + KEY.toUpperCase() + '/telemetry'], 'no Reach chip: at the row’s end, the key as given');
const row2 = ctx.document.createElement('div');
row2.appendChild(ctx.document.createElement('a'));
const b2 = NT.viewButton(row2, KEY, tail.children[0]);
eq([row2.children.indexOf(b2), tail.children.length], [1, 2], 'an anchor in another row is not used: at the row’s end');
const empty = ctx.document.createElement('div');
eq([NT.viewButton(null, KEY), NT.viewButton(empty, 'ab'.repeat(31)), NT.viewButton(empty, KEY + '" onclick="x'), NT.viewButton(empty, null), empty.children.length],
  [null, null, null, null, 0], 'no row, or no 64-hex key: no button');
delete ctx.document;

console.log('-- the node page’s tiles --');
// The answer the section gets: the last 7 days hourly, as the server orders
// them (by channel, then name), with the repeater's clock, a second
// temperature probe on channel 2, the status and the uptime (up 3 days).
const NOW4 = 1796385600 + 1234;
const HRS = Array.from({ length: 168 }, (_, i) => NOW4 - (167 - i) * 3600 - 120);
const ANSWER = [
  { name: 'noise_floor_dbm', channel: 0, points: HRS.map((t, i) => [t, -112 + (i % 5)]) },
  { name: 'tx_air_pct', channel: 0, points: HRS.map((t, i) => [t, 0.8 + (i % 7) * 0.01]) },
  { name: 'uptime_secs', channel: 0, points: HRS.map((t) => [t, t - (NOW4 - 3 * 86400)]) },
  { name: 'temperature', channel: 1, points: HRS.map((t, i) => [t, 18 + (i % 24) / 4]) },
  { name: 'time', channel: 1, points: HRS.map((t) => [t, t]) },
  { name: 'voltage', channel: 1, points: HRS.map((t, i) => [t, 4.2 - i * 0.001]) },
  { name: 'temperature', channel: 2, points: HRS.slice(-24).map((t, i) => [t, 30 + i]) },
];
const ids = (m) => m.map((t) => t.id);
let tm = NT.tileModel(ANSWER, NOW4);
eq(ids(tm), ['battery', 'temperature', 'noise', 'airtime', 'uptime'], 'five tiles, in the order drawn, whatever order the answer has');
eq(tm.map((t) => t.topic), ['power', 'power', 'radio', 'load', 'load'], 'each with the topic it links to');
eq(tm.map((t) => t.value), ['4.03 V', '23.8 °C', '-110 dBm', '0.86 %', '3 d'], 'the latest of each');
eq(tm.map((t) => t.at), [NOW4 - 120, NOW4 - 120, NOW4 - 120, NOW4 - 120, NOW4 - 120], 'and when it came');
eq(tm.slice(0, 3).map((t) => t.sub), ['4.03 to 4.06 V in 24 h', '18 to 23.8 °C in 24 h', '-112 to -108 dBm in 24 h'],
  'the lowest to highest of the last 24 h, not of the week');
eq([Math.round(tm[3].meter * 1000) / 1000, tm[3].sub], [8.6, 'of 10 % allowed'], 'the airtime: its share of the 10 % limit');
eq([tm[4].sub, tm[4].points.length], ['No restart since ' + NT.when(NOW4 - 3 * 86400), 0], 'the uptime: since when, and no curve');
eq(tm.slice(0, 4).map((t) => [t.points.length, t.from]), [[168, NOW4 - 86400], [168, NOW4 - 86400], [168, NOW4 - 86400], [168, NOW4 - 86400]],
  'a curve of the 7 days, the last 24 h marked');
assert(tm[1].value !== '53 °C' && !tm.some((t) => /channel 2/.test(t.label)), 'a second probe (channel 2) is not the Temperature tile');

console.log('-- a reading it does not have gets no tile --');
const without = (...names) => ANSWER.filter((x) => !names.includes(x.name));
eq(ids(NT.tileModel(without('voltage'), NOW4)), ['temperature', 'noise', 'airtime', 'uptime'], 'no voltage: no Battery tile');
eq(ids(NT.tileModel(without('temperature'), NOW4)), ['battery', 'noise', 'airtime', 'uptime'], 'no temperature on channel 1: no Temperature tile');
eq(ids(NT.tileModel(without('noise_floor_dbm', 'tx_air_pct', 'uptime_secs'), NOW4)), ['battery', 'temperature'], 'sensors only: their two tiles');
eq(ids(NT.tileModel(without('voltage', 'temperature'), NOW4)), ['noise', 'airtime', 'uptime'], 'the status only: its three');
eq(ids(NT.tileModel([{ name: 'voltage', channel: 2, points: [[NOW4 - 60, 4.1]] }, { name: 'noise_floor_dbm', channel: 1, points: [[NOW4 - 60, -110]] }], NOW4)), [],
  'a reading on another channel is not the repeater’s own');
eq(ids(NT.tileModel([{ name: 'voltage', channel: 1, points: [[NOW4 - 60, 'x'], [NOW4 - 30, null], [NaN, 4], [NOW4 - 10]] }], NOW4)), [],
  'points it cannot read are no reading');
eq([NT.tileModel([], NOW4), NT.tileModel(null, NOW4), NT.tileModel([null, { name: 'voltage' }, 'x'], NOW4)].map((m) => m.length), [0, 0, 0],
  'no readings, or none it can read: no tiles');
eq(ids(NT.tileModel([{ name: 'uptime_secs', channel: 0, points: [[NOW4 - 60, -5]] }], NOW4)), [], 'an uptime below zero: no Uptime tile');
eq(NT.tileModel([{ name: 'tx_air_pct', channel: 0, points: [[NOW4 - 60, 14]] }], NOW4)[0].meter, 100, 'airtime past its limit: the meter is full, no more');
const quiet = NT.tileModel([{ name: 'voltage', channel: 1, points: [[NOW4 - 3 * 86400, 4.1], [NOW4 - 2 * 86400, 4.0]] }], NOW4)[0];
eq([quiet.value, quiet.sub], ['4 V', 'No reading in the last 24 h'], 'a reading quiet for a day: its latest, and says so');
// At the 15-min interval the answer's 5000 rows (the newest) reach back
// under 3 days (cmd/server gwTelemetryMaxRows): the curve is what it holds,
// and the last 24 h are whole.
const q15 = Array.from({ length: 260 }, (_, i) => [NOW4 - (259 - i) * 900, 4 + (i % 96) / 1000]);
const short = NT.tileModel([{ name: 'voltage', channel: 1, points: q15 }], NOW4)[0];
eq([short.points.length, short.points[0][0], short.sub], [260, NOW4 - 259 * 900, '4 to 4.1 V in 24 h'], 'a shorter answer: a shorter curve, the 24 h whole');

console.log('-- the tiles as links to the view (viewHref, tiles) --');
eq(NT.viewHref(KEY), '#/nodes/' + KEY + '/telemetry', 'the view, as the Telemetry button links to it');
eq(['power', 'radio', 'load'].map((tp) => NT.viewHref(KEY, tp)), ['power', 'radio', 'load'].map((tp) => '#/nodes/' + KEY + '/telemetry?topic=' + tp),
  'a tile’s: the view at its topic');
eq(NT.viewHref('a b/c', 'x&y=1'), '#/nodes/a%20b%2Fc/telemetry?topic=x%26y%3D1', 'both encoded');
ctx.document = fakeDoc();
const box = NT.tiles(tm, (topic) => NT.viewHref(KEY, topic));
eq([box.tagName, box.className, box.getAttribute('data-testid')], ['DIV', 'nt-tiles', 'node-telemetry-tiles'], 'one box of tiles');
const tl = box.children;
eq(tl.map((a) => [a.tagName, a.className, a.getAttribute('data-testid'), a.getAttribute('data-tile'), a.href]), [
  ['A', 'nt-tile', 'node-telemetry-tile', 'battery', '#/nodes/' + KEY + '/telemetry?topic=power'],
  ['A', 'nt-tile', 'node-telemetry-tile', 'temperature', '#/nodes/' + KEY + '/telemetry?topic=power'],
  ['A', 'nt-tile', 'node-telemetry-tile', 'noise', '#/nodes/' + KEY + '/telemetry?topic=radio'],
  ['A', 'nt-tile', 'node-telemetry-tile', 'airtime', '#/nodes/' + KEY + '/telemetry?topic=load'],
  ['A', 'nt-tile', 'node-telemetry-tile', 'uptime', '#/nodes/' + KEY + '/telemetry?topic=load'],
], 'each tile a link to its topic in the view, by the href property');
const parts = (a) => a.children.map((c) => c.className || c.getAttribute('class'));
eq(tl.map(parts), [
  ['nt-tile-label', 'nt-tile-value', 'nt-spark', 'nt-tile-sub'], ['nt-tile-label', 'nt-tile-value', 'nt-spark', 'nt-tile-sub'],
  ['nt-tile-label', 'nt-tile-value', 'nt-spark', 'nt-tile-sub'], ['nt-tile-label', 'nt-tile-value', 'nt-meter', 'nt-tile-sub'],
  ['nt-tile-label', 'nt-tile-value', 'nt-tile-sub'],
], 'a curve on the three readings, a meter on the airtime, neither on the uptime');
eq(tl.map((a) => a.textContent), tm.map((t) => t.label + t.value + t.sub), 'its label, value and range as text');
eq(tl[3].children[2].children[0].style.width, tm[3].meter + '%', 'the meter filled to its share');
const curve = tl[0].children[2];
eq(curve.children.map((c) => c.getAttribute('class')), ['nt-spark-week', 'nt-spark-day'], 'the curve: the week, and the last 24 h over it');
const verts = (d) => (d.match(/[ML]/g) || []).length;
assert(verts(curve.children[0].getAttribute('d')) <= 2 * 120, 'the week in a 120-column curve: at most 2 vertices a column (' + verts(curve.children[0].getAttribute('d')) + ')');
eq(NT.tiles([], () => '#').children.length, 0, 'no model: an empty box');
delete ctx.document;

console.log('-- the Scout’s list on the observer page --');
// fakeDoc, with innerHTML refused: the section is built with createElement.
console.log('-- routes and the hop --');
const MK = '49'.repeat(32);
eq(plain(NT.hopOf({ prefix: '4949', pubkey: MK, name: 'Kunsthall' })), { prefix: '4949', label: 'Kunsthall', href: '#/nodes/' + MK }, 'a hop: name and node page');
eq(plain(NT.hopOf({ prefix: '4949', pubkey: MK, name: '' })).label, '49494949', 'no name: the first 8 characters of its key');
eq(plain(NT.hopOf({ prefix: '4949', pubkey: '', name: '' })), { prefix: '4949', label: '4949', href: '' }, 'no key: its prefix, no link');
eq([NT.hopOf(null), NT.hopOf({}), NT.hopOf({ prefix: 'ABCD' }), NT.hopOf({ prefix: '49491' }), NT.hopOf({ prefix: 4949 }), NT.hopOf({ prefix: '4949', pubkey: MK + '"' }).href],
  [null, null, null, null, null, ''], 'no 4 lower-case hex prefix: none; a key that is not 64 hex: no link');
// A list of hops: each one by hopOf, in order; [] for none;
// null when it is not a list of at most 4 hops that are all hops.
eq(plain(NT.hopsOf([{ prefix: '4949', pubkey: MK, name: 'Kunsthall' }, { prefix: 'e547', pubkey: '', name: '' }])),
  [{ prefix: '4949', label: 'Kunsthall', href: '#/nodes/' + MK }, { prefix: 'e547', label: 'e547', href: '' }], 'a chain: each hop, in order');
eq(plain(NT.hopsOf([])), [], 'none: an empty list');
eq(NT.hopsLabel(NT.hopsOf([{ prefix: '4949', pubkey: MK, name: 'Kunsthall' }, { prefix: 'e547', pubkey: '', name: '' }])), 'Kunsthall → e547',
  'the state line and the switch note name a chain by its labels, an arrow between');
eq(NT.hopsLabel([]), '', 'none: nothing');
eq(plain(NT.hopsOf([{ prefix: '1111' }, { prefix: '2222' }, { prefix: '3333' }, { prefix: '4444' }])).length, 4, 'four hops: the most');
eq([NT.hopsOf(null), NT.hopsOf(undefined), NT.hopsOf({ prefix: '4949' }), NT.hopsOf('4949'), NT.hopsOf([null]), NT.hopsOf([{ prefix: '4949' }, { prefix: 'XYZW' }]),
  NT.hopsOf([{ prefix: '1111' }, { prefix: '2222' }, { prefix: '3333' }, { prefix: '4444' }, { prefix: '5555' }])],
  [null, null, null, null, null, null, null], 'not a list, a hop that is not one, or five hops: none');
const OBS = 'B0'.repeat(32);
const ROUTES = [
  { observer: OBS, observerName: 'rabbit', iata: 'AAR', leftMs: 30000, cli: false, snr: 4, hops: [] },
  { observer: OBS, observerName: 'rabbit', iata: 'AAR', leftMs: 30000, cli: false, snr: 8.25, hops: [{ prefix: '4949', pubkey: MK, name: 'Kunsthall', evidence: 'neighbour_list', snr: 12.75, evidenceAt: 1796380000 }] },
  { observer: 'C1'.repeat(32), observerName: '', iata: '', leftMs: 0, cli: false, snr: null, hops: [{ prefix: 'e547', pubkey: '', name: '', evidence: 'neighbour_graph', snr: -9.5, evidenceAt: 1796300000 }] },
  { observer: 'C1'.repeat(32), observerName: '', snr: null, hops: [{ prefix: 'b392', pubkey: '', name: 'Graph only', evidence: 'neighbour_graph', snr: null, evidenceAt: null }] },
];
eq(plain(NT.routeOptions(ROUTES, ago)), [
  { key: OBS + '|', observer: OBS, hop: '', label: 'rabbit (AAR) · directly', access: 'own', detail: 'rabbit (AAR) hears this repeater directly at SNR 4.0 dB.' },
  { key: OBS + '|4949', observer: OBS, hop: '4949', label: 'rabbit (AAR) · via Kunsthall (4949)', access: 'own',
    detail: 'rabbit (AAR) hears Kunsthall at SNR 8.3 dB. A neighbour list has Kunsthall and this repeater hearing each other at SNR 12.8 dB, AGO(1796380000).' },
  { key: 'C1'.repeat(32) + '|e547', observer: 'C1'.repeat(32), hop: 'e547', label: 'C1C1C1C1 · via e547', access: 'own',
    detail: 'C1C1C1C1 hears e547. The neighbour graph links e547 and this repeater (mean SNR -9.5 dB, AGO(1796300000)).' },
  { key: 'C1'.repeat(32) + '|b392', observer: 'C1'.repeat(32), hop: 'b392', label: 'C1C1C1C1 · via Graph only (b392)', access: 'own',
    detail: 'C1C1C1C1 hears Graph only. The neighbour graph links Graph only and this repeater.' },
], 'the routes in the server’s order: label and detail, direct and through a hop, each kind of evidence');
eq(plain(NT.routeOptions([null, {}, { observer: '' }, { observer: OBS, hops: [{ prefix: 'XYZW' }] }, { observer: OBS, hops: 'x' }, ROUTES[0], ROUTES[0]], ago)).map((r) => r.key),
  [OBS + '|'], 'no observer, or a hop that is not one: left out; the same route twice: once');
eq(plain(NT.routeOptions([{ observer: 'C1'.repeat(32), observerName: 'Lone', hops: [{ prefix: 'XYZW', name: 'Bad' }] }, { observer: 'C2'.repeat(32), hops: 7 },
  { observer: 'C3'.repeat(32), hops: null }, { observer: 'C4'.repeat(32) }, { observer: 'C5'.repeat(32), hop: null }], ago)), [],
  'a route whose hops are not a list of hops is left out, not offered as a direct route through its observer (the old hop alone too)');
eq([NT.routeOptions(null, ago).length, NT.routeOptions({ routes: ROUTES }, ago).length], [0, 0], 'not a list: none');
eq(NT.routeOptions([{ observer: OBS, observerName: HOSTILE, hops: [{ prefix: '4949', name: HOSTILE }] }], ago)[0].label, HOSTILE + ' · via ' + HOSTILE + ' (4949)',
  'hostile names stay as given (the picker sets them as text)');
// A chain: the hops run together to post, each named in the label; the
// observer hears the first, the evidence is the last one's.
eq(plain(NT.routeOptions([{ observer: OBS, observerName: 'rabbit', snr: 5, hops: [{ prefix: '4949', pubkey: MK, name: 'Kunsthall' },
  { prefix: 'e547', pubkey: '', name: '', evidence: 'neighbour_list', snr: 2, evidenceAt: 1796380000 }] }], ago)),
  [{ key: OBS + '|4949e547', observer: OBS, hop: '4949e547', label: 'rabbit · via Kunsthall (4949) → e547', access: 'own',
    detail: 'rabbit hears Kunsthall at SNR 5.0 dB. A neighbour list has e547 and this repeater hearing each other at SNR 2.0 dB, AGO(1796380000).' }],
  'a chain of two');

// Telemetry through another owner's Scout: each route's access, the routes
// the block offers, the picker's groups and what its button does.
{
  const OWN_R = { observer: OBS, observerName: 'rabbit', snr: 4, hops: [], access: 'own' };
  const GRANTED_R = { observer: 'C1'.repeat(32), observerName: 'Bench', snr: 9, hops: [], access: 'granted' };
  const ASK_R = { observer: 'C2'.repeat(32), observerName: 'Valley', snr: 12, hops: [], access: 'ask' };
  const ADMIN_R = { observer: 'C3'.repeat(32), observerName: 'Admin only', snr: 1, hops: [], siteAdmin: true };
  eq([OWN_R, GRANTED_R, ASK_R, ADMIN_R, { observer: OBS, hops: [] }, { observer: OBS, hops: [], access: 'odd' },
    Object.assign({}, ASK_R, { siteAdmin: true })].map((r) => NT.routeAccess(r)),
  ['own', 'granted', 'ask', '', 'own', '', 'ask'],
  'access by the answer; none from a server from before it is the account’s own unless offered as a site admin; an unknown one none');
  eq(plain(NT.routeOptions([GRANTED_R, ASK_R], ago)).map((o) => [o.label, o.access]),
    [['Bench · directly · approved by its owner', 'granted'], ['Valley · directly · ask its owner', 'ask']], 'the label says approved and ask');
  eq(plain(NT.routeOptions([ADMIN_R], ago)).map((o) => o.access), [''], 'Remote access still reads a site admin’s route (its detail)');
  eq(plain(NT.telemetryRoutes([ADMIN_R, OWN_R, ASK_R, GRANTED_R], ago)).map((o) => o.access), ['own', 'ask', 'granted'],
    'the block offers the routes with an access, in the server’s order: never one only a site admin’s list gives');
  eq([NT.sharedRoutes(NT.telemetryRoutes([OWN_R], ago)), NT.sharedRoutes(NT.telemetryRoutes([OWN_R, ASK_R], ago)), NT.sharedRoutes(null)],
    [false, true, false], 'another owner’s Scout offered or not');
  const opts = NT.telemetryRoutes([ASK_R, OWN_R, GRANTED_R], ago);
  eq(plain(NT.routeGroups(opts)).map((g) => [g.label, g.options.map((o) => o.access)]),
    [['Your observers', ['own']], ['Approved by their owners', ['granted']], ['Ask the Scout’s owner', ['ask']]], 'grouped by what a pick does');
  eq(plain(NT.routeGroups(NT.telemetryRoutes([OWN_R], ago))).map((g) => [g.label, g.options.length]), [['', 1]], 'only own: no groups');
  eq(plain(NT.routeGroups(NT.telemetryRoutes([ASK_R], ago))).map((g) => g.label), ['Ask the Scout’s owner'], 'an empty group is left out');
  const ask = opts[0], own = opts[1], granted = opts[2];
  eq(plain([NT.routeAction(ask, false), NT.routeAction(ask, true)]), [
    { label: 'Ask the Scout’s owner', note: 'MeshView asks the Scout’s owner first: telemetry through their Scout starts once they approve.' },
    { label: 'Ask the Scout’s owner', note: 'Asking moves telemetry to this Scout, and it stands still until the Scout’s owners answer. If they decline, pick a route again yourself.' },
  ], 'asking says so before the button, and while it runs that it stands still until the owner answers');
  eq(plain([NT.routeAction(own, false), NT.routeAction(granted, true), NT.routeAction(null, false)]),
    [{ label: 'Turn on', note: '' }, { label: 'Use this route', note: '' }, { label: 'Turn on', note: '' }], 'an own or approved route: no note');
  eq(plain([NT.routeAction(ask, true, true), NT.routeAction(ask, false, true), NT.routeAction(granted, true, true)]), [
    { label: 'Ask the Scout’s owner', note: 'Telemetry stays on this Scout and stands still until the Scout’s owners answer. If they decline, pick a route again yourself.' },
    { label: 'Ask the Scout’s owner', note: 'MeshView asks the Scout’s owner first: telemetry through their Scout starts once they approve.' },
    { label: 'Use this route', note: '' },
  ], 'asking again on the route it runs on: it stays there and stands still until they answer');

  // The default pick: the running route, the own direct one through the
  // observer picked above, then own before another owner's approved Scout,
  // and asking only when nothing else is offered.
  const OWN_HOP = { observer: OBS, observerName: 'rabbit', snr: 2, hops: [{ prefix: '4949', pubkey: MK, name: 'Kunsthall' }], access: 'own' };
  const keys = (l) => (l ? l.key : null);
  const mixed = NT.telemetryRoutes([GRANTED_R, ASK_R, OWN_HOP], ago);
  eq([keys(NT.defaultRoute(mixed, '', '')), keys(NT.defaultRoute(mixed, OBS, ''))], [OBS + '|4949', OBS + '|4949'],
    'an own route through a hop before another owner’s approved Scout that comes first in the server’s order');
  const withDirect = NT.telemetryRoutes([GRANTED_R, OWN_HOP, OWN_R], ago);
  eq([keys(NT.defaultRoute(withDirect, OBS.toLowerCase(), '')), keys(NT.defaultRoute(withDirect, 'C9'.repeat(32), ''))], [OBS + '|', OBS + '|4949'],
    'the own direct route through the observer picked above first; another observer picked above: the first own route');
  eq(keys(NT.defaultRoute(withDirect, OBS, NT.routeKeyOf({ observer: GRANTED_R.observer, hop: '' }))), GRANTED_R.observer + '|', 'while on: the route it runs on');
  eq([keys(NT.defaultRoute(NT.telemetryRoutes([ASK_R, GRANTED_R], ago), '', '')), keys(NT.defaultRoute(NT.telemetryRoutes([ASK_R], ago), '', ''))],
    [GRANTED_R.observer + '|', ASK_R.observer + '|'], 'no own route: the approved Scout; only a Scout to ask: that one');
  eq([NT.defaultRoute([], '', ''), NT.defaultRoute(null, '', '')], [null, null], 'none offered: none');
  eq([NT.routeKeyOf({ observer: 'c1', hop: 'ABCD' }), NT.routeKeyOf({ observer: 'C1' })], ['C1|abcd', 'C1|'], 'a route’s key: the observer upper-cased, the hops lower-cased');
}

// The paused line, one per reason of the shared rule.
eq(['awaiting_approval', 'not_approved', 'scout_closed', 'sharing_off', 'shared_limit', 'observer_unavailable', 'request_limit', 'observer_not_owned']
  .map((r) => NT.pauseText(r).split(':')[0]),
['Waiting', 'Standing still', 'Standing still', 'Standing still', 'Standing still', 'Standing still', 'Waiting', 'Paused'], 'a line for each reason');
// observer_not_owned is true for a Scout with no verified owner now (an
// approval from before counts again once someone links it) and for one
// nobody was asked through (the account's own before): it promises neither
// an approval nor that one was asked, nor that asking works (a Scout with
// no verified owner refuses it).
{
  const t = NT.pauseText('observer_not_owned');
  assert(/^Paused: your account does not own this observer, and no approval from a verified owner of it counts for this repeater now/.test(t) &&
    /once you link the observer again, or once a verified owner of it approves this repeater/.test(t) &&
    /an approval given earlier counts again when someone links the Scout/.test(t) &&
    /You can ask its owners only while the Scout has a verified owner\.$/.test(t) &&
    !/has approved|has not approved|no owner of it has|use Ask/.test(t), 'observer_not_owned: true with an approval from before and with no request');
}
assert(/declined telemetry for this repeater/.test(NT.pauseText('not_approved')) && /stopped telemetry for this repeater/.test(NT.pauseText('scout_closed')) &&
  /none of its requests/.test(NT.pauseText('shared_limit')) && /asked the Scout’s owner/.test(NT.pauseText('awaiting_approval')), 'each line says why');
eq([NT.pauseText(''), NT.pauseText(null), NT.pauseText('<b>x</b>')],
  ['', '', 'Paused: MeshView does not ask this repeater through this observer for now (<b>x</b>).'], 'none: no line; an unknown reason named as text');
eq(['sharing_off', 'not_approved', 'scout_closed', 'request_limit', 'observer_not_owned'].map((r) => NT.refusalText(403, { reason: r })), [
  'This site does not let repeaters use another owner’s Scout. Pick one of your own observers.',
  'The Scout’s owner declined this repeater within the last 30 days. Pick another route.',
  'The Scout’s owner stopped telemetry for this repeater within the last 30 days. Pick another route.',
  'Your account already waits for Scouts’ owners to answer for 20 repeaters, the most at once. Wait for an answer, or pick another route.',
  'MeshView cannot send through that observer for you now. Pick one of your own observers, or another Scout.',
], 'the refusals of a pick through another owner’s Scout; observer_not_owned is also what an observer the account does not own gets before the grants exist');
eq(NT.ASKED, 'Asked. MeshView asks this repeater through that Scout once its owner approves.', 'a pick taken as a request');

// The owner's state line while on: while the rule holds the row still
// (paused) nothing goes out, so it says what is set, not "On", and no
// first request or no-answer sentence; the facts (the last answer, the
// last error) stay.
{
  const hops = [{ prefix: '4949', pubkey: 'A1'.repeat(32), name: 'Mid' }];
  const base = { enabled: true, intervalMinutes: 60, observer: 'C5'.repeat(32) };
  const line = (st) => NT.stateLines(Object.assign({}, base, st), 'Other Scout', 'setperm K 1', ago).join(' ');
  eq([line({}), line({ via: { hops } }), line({ lastTryAt: 100 }), line({ lastOkAt: 100, lastTryAt: 20000 }), line({ backedOff: true, lastOkAt: 100, lastTryAt: 200, intervalMinutes: 360 })], [
    'On, every hour, through Other Scout. The first request goes out within a minute.',
    'On, every hour, through Other Scout via Mid. The first request goes out within a minute.',
    'On, every hour, through Other Scout. No answer yet. If none comes, check that the repeater gave MeshView’s key read access (setperm K 1).',
    'On, every hour, through Other Scout. Last answer AGO(100). The requests since got no answer: check that the repeater still gives MeshView’s key read access (setperm K 1).',
    'On, every 6 hours, through Other Scout. Its last requests got no answer, so MeshView asks only every 6 hours until it answers again. Last answer AGO(100). ' +
      'The requests since got no answer: check that the repeater still gives MeshView’s key read access (setperm K 1).',
  ], 'on and running: as before');
  eq(['awaiting_approval', 'shared_limit', 'not_approved', 'observer_not_owned'].map((p) => line({ paused: p })),
    Array(4).fill('Set to every hour through Other Scout.'), 'paused with nothing sent yet: what is set, no first request');
  eq([line({ paused: 'awaiting_approval', via: { hops } }), line({ paused: 'shared_limit', lastOkAt: 100, lastTryAt: 20000, backedOff: true }),
    line({ paused: 'not_approved', lastTryAt: 100 }), line({ paused: 'scout_closed', lastOkAt: 100, lastError: 'busy' })], [
    'Set to every hour through Other Scout via Mid.',
    'Set to every hour through Other Scout. Last answer AGO(100).',
    'Set to every hour through Other Scout.',
    'Set to every hour through Other Scout. Last answer AGO(100). The last try did not go out: ' + NT.lastErrorText('busy') + '.',
  ], 'paused: no "On", no no-answer or backed-off sentence; the last answer and the last error stay');
}

// MeshView's airtime through an observer, on its page.
eq([0, 440, 800, 1250, 9949, 9960, 12400, 59600, 125000, 120000, -5, null, 'x'].map((v) => NT.airtimeText(v)),
  ['0 s', '0.4 s', '0.8 s', '1.3 s', '9.9 s', '10 s', '12 s', '1 min', '2 min 5 s', '2 min', '0 s', '0 s', '0 s'], 'airtime in words');
eq(NT.airtimeLines({ dayMs: 12400, share: { pct: 4.25, from: 1796388000, to: 1796400000, meshviewMs: 5100, scoutMs: 120000 } }), [
  'MeshView’s transmissions through this observer: 12 s of airtime in the last 24 h.',
  '4.3 % of the observer’s own airtime over the last 3 h 20 min.',
], 'the day, then the share over the stretch, its length in words');
eq(NT.airtimeLines({ dayMs: 800, share: null })[1], 'Share of the observer’s own airtime: unknown.', 'no stretch: unknown');
eq(NT.airtimeLines({ dayMs: 800, share: { pct: 0.01, from: 1796388000, to: 1796400000 } })[1], 'under 0.1 % of the observer’s own airtime over the last 3 h 20 min.',
  'a small share that is not 0');
eq(NT.airtimeLines({ dayMs: 0, share: { pct: 0, from: 1796398000, to: 1796400000 } })[1], '0 % of the observer’s own airtime over the last 33 min.', 'none sent: 0 %');
eq(NT.airtimeLines({ dayMs: 5, share: { pct: 1, from: 1796400000, to: 1796400000 } })[1], 'Share of the observer’s own airtime: unknown.', 'an empty stretch: unknown');
eq([NT.airtimeLines(null), NT.airtimeLines({}), NT.airtimeLines({ dayMs: -1 }), NT.airtimeLines({ dayMs: 'x' })], [[], [], [], []], 'nothing to read: no lines');

function scoutDoc() {
  const d = fakeDoc();
  const mk = d.createElement;
  d.createElement = (t) => {
    const e = mk(t);
    Object.defineProperty(e, 'innerHTML', { set() { throw new Error('innerHTML used'); } });
    return e;
  };
  return d;
}
const REP = 'cd'.repeat(32);
eq(plain(NT.scoutRow({ pubkey: REP, name: 'Hilltop', lastOkAt: 1796385000 }, ago)),
  { pubkey: REP, label: 'Hilltop', href: '#/nodes/' + REP + '/telemetry', when: 'Last reading AGO(1796385000)', hops: [], often: '' },
  'a row: its name, its Telemetry view, when its last reading came');
eq(plain(NT.scoutRow({ pubkey: REP, name: 'Hilltop', lastOkAt: null }, ago)).when, 'No reading through this observer yet',
  'before the first reading through this observer (also after a move here): none through it yet');
eq(NT.scoutRow({ pubkey: REP, name: '', lastOkAt: 1 }, ago).label, 'cdcdcdcd', 'no name: the first 8 characters of its key');
eq([NT.scoutRow(null, ago), NT.scoutRow({ pubkey: 'cd'.repeat(31) }, ago), NT.scoutRow({ pubkey: REP + '" onclick="x' }, ago), NT.scoutRow({ name: 'x' }, ago)],
  [null, null, null, null], 'no 64-hex key: no row');
eq(NT.scoutRow({ pubkey: REP, name: 7, lastOkAt: '5' }, ago), { pubkey: REP, label: 'cdcdcdcd', href: '#/nodes/' + REP + '/telemetry', when: 'No reading through this observer yet', hops: [], often: '' },
  'a name or a time that is not of its type is not used');
eq([{ intervalMinutes: 60, backedOff: false }, { intervalMinutes: 360, backedOff: true }, { intervalMinutes: 15 }, { intervalMinutes: '60' }, { intervalMinutes: 0 }]
  .map((o) => NT.scoutRow(Object.assign({ pubkey: REP }, o), ago).often),
['Asked every hour', 'Asked every 6 hours: no answer lately', 'Asked every 15 minutes', '', ''],
'how often it is asked, as its node page says it; nothing from a server from before it');
eq([{ intervalMinutes: 60, lastTryAt: 1796399940, nextAt: 1796403540 }, { intervalMinutes: 360, backedOff: true, lastTryAt: 1796392800, nextAt: 1796399000 },
  { intervalMinutes: 60, lastTryAt: null, nextAt: null }, { intervalMinutes: 60, lastTryAt: '5', nextAt: 1796400000 }]
  .map((o) => NT.scoutRow(Object.assign({ pubkey: REP }, o), ago, 1796400000).often), [
  'Asked every hour, last AGO(1796399940), next AGO(1796403540)',
  'Asked every 6 hours: no answer lately, last AGO(1796392800), next due now',
  'Asked every hour',
  'Asked every hour, next due now',
], 'with when it was last asked and when next (due now at or before now); none before the first turn');
ctx.document = scoutDoc();
const LIST = [
  { pubkey: REP, name: 'Hilltop', lastOkAt: 1796385000 },
  { pubkey: 'ef'.repeat(32), name: HOSTILE, lastOkAt: null },
];
const sec = NT.scoutSection(LIST, ago);
eq([sec.tagName, sec.className, sec.getAttribute('data-testid')], ['DIV', 'node-full-card nt-scout', 'observer-telemetry'], 'a card like the page’s Direct Neighbors');
const [sh, shint, sul] = sec.children;
eq([sh.tagName, sh.children[0].tagName, sh.children[0].children[0].getAttribute('href'), sh.textContent],
  ['H4', 'SVG', '/icons/phosphor-sprite.svg#ph-chart-line', ' Telemetry'], 'headed Telemetry, after the chart icon');
eq([shint.tagName, shint.textContent], ['P', 'MeshView asks these repeaters for their readings through this observer, at their owners’ request.'],
  'one line saying what the list is, and nothing about the repeaters left out');
assert(!/\d/.test(shint.textContent + sh.textContent), 'no count anywhere outside the rows');
eq([sul.tagName, sul.className, sul.children.length], ['UL', 'nt-scout-list', 2], 'a list, a row a repeater');
const srows = sul.children;
eq(srows.map((li) => [li.tagName, li.getAttribute('data-testid'), li.children.map((c) => c.tagName + '.' + c.className)]),
  [['LI', 'observer-telemetry-row', ['A.nt-scout-name', 'SPAN.nt-scout-when']], ['LI', 'observer-telemetry-row', ['A.nt-scout-name', 'SPAN.nt-scout-when']]],
  'each row: the name as a link, then the time');
eq(srows.map((li) => [li.children[0].href, li.children[0].getAttribute('data-testid'), li.children[0].textContent, li.children[1].textContent]), [
  ['#/nodes/' + REP + '/telemetry', 'observer-telemetry-link', 'Hilltop', 'Last reading AGO(1796385000)'],
  ['#/nodes/' + 'ef'.repeat(32) + '/telemetry', 'observer-telemetry-link', HOSTILE, 'No reading through this observer yet'],
], 'the text and the link of each row, in the answer’s order');
const hostile = srows[1].children[0];
eq([hostile.children.length, hostile.children[0].textContent, hostile.attrs.onerror, hostile.attrs.src], [1, HOSTILE, undefined, undefined],
  'a hostile name stays text: one text child, no element and no attribute from it');
const withHop = NT.scoutSection([{ pubkey: REP, name: 'Hilltop', lastOkAt: 1796385000, hops: [{ prefix: '4949', pubkey: '49'.repeat(32), name: 'Kunsthall' }] },
  { pubkey: 'ef'.repeat(32), name: 'Valley', lastOkAt: null, hops: [{ prefix: 'e547', pubkey: '', name: '' }] },
  { pubkey: 'ab'.repeat(32), name: 'Chain', lastOkAt: null, hops: [{ prefix: '4949', pubkey: '49'.repeat(32), name: 'Kunsthall' }, { prefix: 'e547', pubkey: '', name: '' }] },
  { pubkey: 'ac'.repeat(32), name: 'Odd', lastOkAt: null, hops: [{ prefix: 'XYZW' }] }], ago);
const hrows = withHop.children[2].children;
eq(hrows.map((li) => li.children.map((c) => c.tagName + '.' + c.className)),
  [['A.nt-scout-name', 'SPAN.nt-scout-hop', 'SPAN.nt-scout-when'], ['A.nt-scout-name', 'SPAN.nt-scout-hop', 'SPAN.nt-scout-when'],
    ['A.nt-scout-name', 'SPAN.nt-scout-hop', 'SPAN.nt-scout-when'], ['A.nt-scout-name', 'SPAN.nt-scout-when']],
  'a row through a hop: the hop between the name and the time; hops that are not hops: none named');
eq([hrows[2].children[1].textContent, hrows[2].children[1].children.filter((c) => c.tagName).map((c) => [c.tagName, c.href || ''])],
  ['via Kunsthall → e547', [['A', '#/nodes/' + '49'.repeat(32)], ['SPAN', '']]], 'a chain: each hop in order, with an arrow between');
// (This small document keeps a text as a child of its own: the hop is the second.)
eq(hrows.slice(0, 3).map((li) => [li.children[1].textContent, li.children[1].children[1].tagName, li.children[1].children[1].href, li.children[1].children[1].getAttribute('data-testid')]),
  [['via Kunsthall', 'A', '#/nodes/' + '49'.repeat(32), 'observer-telemetry-hop'], ['via e547', 'SPAN', '', 'observer-telemetry-hop'],
    ['via Kunsthall → e547', 'A', '#/nodes/' + '49'.repeat(32), 'observer-telemetry-hop']],
  'via M, a link to its node page, or its prefix as text');
const withSched = NT.scoutSection([{ pubkey: REP, name: 'Hilltop', lastOkAt: 1796385000, intervalMinutes: 360, backedOff: true, lastTryAt: 1796392800, nextAt: 1796414400 }], ago,
  { schedule: SCHED, lastHour: 7, now: 1796400000 });
const [, wfirst, wlimits, wul] = withSched.children;
eq([withSched.children.length, wfirst.textContent, wlimits.tagName, wlimits.className, wlimits.getAttribute('data-testid'), wlimits.textContent],
  [4, shint.textContent, 'P', 'nr-hint text-muted', 'observer-telemetry-limits', 'In the last hour MeshView sent 7 requests through this observer, of at most 20 an hour. They go 3 s apart or more, and MeshView looks for the ones due every 30 s.'],
  'with the schedule and the last hour: the observer’s load against its limits under the first line');
eq(wul.children[0].children.map((c) => c.tagName + '.' + c.className + ' ' + c.textContent),
  ['A.nt-scout-name Hilltop', 'SPAN.nt-scout-often Asked every 6 hours: no answer lately, last AGO(1796392800), next AGO(1796414400)', 'SPAN.nt-scout-when Last reading AGO(1796385000)'],
  'a row with how often: the name, how often, then the time');
{
  const AIR = { dayMs: 12400, share: { pct: 4.25, from: 1796388000, to: 1796400000, meshviewMs: 5100, scoutMs: 120000 } };
  const both = NT.scoutSection(LIST, ago, { schedule: SCHED, lastHour: 7, airtime: AIR });
  eq(both.children.map((c) => c.tagName + (c.getAttribute('data-testid') ? '#' + c.getAttribute('data-testid') : '')),
    ['H4', 'P', 'UL#observer-telemetry-airtime', 'P#observer-telemetry-limits', 'UL'], 'with MeshView’s airtime: after the first line, before the load');
  eq(both.children[2].children.map((li) => li.textContent), NT.airtimeLines(AIR), 'its lines');
  const alone = NT.scoutSection([], ago, { schedule: SCHED, lastHour: 0, airtime: { dayMs: 800, share: null } });
  eq(alone.children.map((c) => c.tagName + (c.getAttribute('data-testid') ? '#' + c.getAttribute('data-testid') : '')),
    ['H4', 'UL#observer-telemetry-airtime'], 'no repeater listed but airtime in the 24 h: the section with the airtime alone');
  eq([NT.scoutSection([], ago, { airtime: { dayMs: 0, share: null } }), NT.scoutSection([], ago, { airtime: null })], [null, null],
    'no repeater and no airtime: no section');
  eq(NT.scoutSection(LIST, ago, { airtime: { dayMs: 0, share: null } }).children[2].children[0].textContent,
    'MeshView’s transmissions through this observer: 0 s of airtime in the last 24 h.', 'with repeaters the airtime always shows, 0 too');
}
eq([NT.scoutSection(LIST, ago, { schedule: { observerPerHour: 20 }, lastHour: 3 }).children.length, NT.scoutSection(LIST, ago, null).children.length], [3, 3],
  'limits it cannot read, or none: no line');
eq([NT.scoutSection([], ago), NT.scoutSection(null, ago), NT.scoutSection({ repeaters: LIST }, ago), NT.scoutSection([{ pubkey: 'x' }], ago)],
  [null, null, null, null], 'an empty list, or none with a row to show: no section at all');
delete ctx.document;

// The request: once, only with the gate on and a 64-hex id; the answer's
// repeaters, or null (no section) when it was not asked or failed.
(async () => {
  const W = ctx.window;
  const asked = [];
  let answer = { status: 200, body: { repeaters: LIST } };
  W.fetch = (url, init) => {
    asked.push([url, init.method, init.credentials]);
    return Promise.resolve({ status: answer.status, headers: { get: () => null }, json: () => Promise.resolve(answer.body) });
  };
  const OBS_LOW = 'b0'.repeat(32);
  eq(plain(await NT.scoutList(OBS_LOW, { enabled: () => Promise.resolve(true) })), { repeaters: LIST, schedule: null, lastHour: null, airtime: null },
    'gate on: the answer’s repeaters, and no schedule or load from a server from before them');
  eq(asked, [['/api/gateway/telemetry/observer/' + OBS_LOW, 'GET', 'same-origin']], 'one GET, the id as the page has it (lower case kept)');
  asked.length = 0;
  eq(await NT.scoutList(OBS_LOW, { enabled: () => Promise.resolve(false) }), null, 'gate off: nothing');
  eq(await NT.scoutList('not-a-key', { enabled: () => Promise.resolve(true) }), null, 'an id that is not 64 hex: nothing');
  eq(asked.length, 0, 'gate off, or an id that is not a key: no request');
  // The shared gate (/api/config/client gatewayTelemetry, after MeshConfigReady).
  W.MeshConfigReady = Promise.resolve();
  W.MC_GATEWAY_TELEMETRY = false;
  eq([await NT.enabled(), await NT.scoutList(OBS_LOW), asked.length], [false, null, 0], 'the client config says off: no request');
  W.MC_GATEWAY_TELEMETRY = true;
  eq([await NT.enabled(), (await NT.scoutList(OBS_LOW.toUpperCase())).repeaters.length, asked.length], [true, 2, 1], 'the client config says on: one request');
  W.MeshConfigReady = Promise.reject(new Error('no config'));
  W.MeshConfigReady.catch(() => {});
  eq([await NT.enabled(), await NT.scoutList(OBS_LOW), asked.length], [false, null, 1], 'no client config: off, no request');
  W.MeshConfigReady = Promise.resolve();
  for (const [status, body] of [[404, { error: 'not found' }], [500, null], [200, { repeaters: null }], [200, null]]) {
    answer = { status: status, body: body };
    eq(await NT.scoutList(OBS_LOW), null, 'an answer ' + status + ' ' + JSON.stringify(body) + ': null, no section');
  }
  answer = { status: 200, body: { repeaters: [] } };
  eq(plain(await NT.scoutList(OBS_LOW)), { repeaters: [], schedule: null, lastHour: null, airtime: null }, 'an empty list: [] (and no section)');
  answer = { status: 200, body: { repeaters: LIST, schedule: SCHED, lastHour: 7 } };
  eq(plain(await NT.scoutList(OBS_LOW)), { repeaters: LIST, schedule: SCHED, lastHour: 7, airtime: null }, 'with the schedule and the load: both');
  answer = { status: 200, body: { repeaters: [], schedule: SCHED, lastHour: 0, airtime: { dayMs: 800, share: null } } };
  eq(plain(await NT.scoutList(OBS_LOW)).airtime, { dayMs: 800, share: null }, 'MeshView’s airtime passed on');
  answer = { status: 200, body: { repeaters: LIST, schedule: 'x', lastHour: '7' } };
  eq(plain(await NT.scoutList(OBS_LOW)), { repeaters: LIST, schedule: null, lastHour: null, airtime: null }, 'a schedule not an object, a count not a number: none');
  W.fetch = () => Promise.reject(new Error('offline'));
  eq(await NT.scoutList(OBS_LOW), null, 'a failed request: null, never a rejection');

  // The owner's block waits for the same gate: with the gateway on and
  // telemetry off its state would answer 404, a red line in the console.
  const ownerAsked = [];
  W.fetch = (url) => {
    ownerAsked.push(url);
    return Promise.resolve({ status: 404, headers: { get: () => null }, json: () => Promise.resolve({ error: 'not found' }) });
  };
  const PK = 'cd'.repeat(32);
  const owner = (over) => {
    const host = { hidden: false, isConnected: true };
    const h = NT.mount(host, Object.assign({ pubkey: PK, observer: () => '', picker: () => false, observerName: () => '' }, over));
    return { host, h };
  };
  const ticks = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r)); };
  W.MC_GATEWAY_TELEMETRY = false;
  const off = owner();
  await ticks();
  eq([ownerAsked, off.host.hidden], [[], true], 'the client config says off: the owner block asks nothing and stays hidden');
  off.host.isConnected = false; // gone from the page (destroy needs timers this sandbox lacks)
  W.MC_GATEWAY_TELEMETRY = true;
  const gated = owner({ enabled: () => Promise.resolve(false) });
  await ticks();
  eq(ownerAsked, [], 'its own gate says off: nothing asked');
  gated.host.isConnected = false; // gone from the page (destroy needs timers this sandbox lacks)
  const on = owner();
  await ticks();
  eq(ownerAsked.slice().sort(), ['/api/gateway/routes/' + PK + '?for=telemetry', '/api/gateway/telemetry/' + PK], 'on: the telemetry mode’s routes and the state, once each');
  eq(on.host.hidden, true, 'a 404 keeps the block hidden');
  on.host.isConnected = false; // gone from the page (destroy needs timers this sandbox lacks)
  delete W.fetch;
  delete W.MeshConfigReady;
  delete W.MC_GATEWAY_TELEMETRY;
})().catch((e) => { failed++; console.error('  ✗ the Scout’s list request: ' + (e && e.stack || e)); }).then(() => {
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
});
