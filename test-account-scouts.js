/* test-account-scouts.js — unit tests for public/account-scouts.js: the
 * account page's telemetry through the Scouts the account owns. The model
 * joining the two answers, the texts (the share, the default, the use per
 * repeater, the states, the refusals), the field's check and the actions
 * each state offers. The section itself (reading, deciding, the deep link)
 * is tested in a browser by test-scout-sharing-e2e.js. Also the link
 * code's notice for a Scout whose owners before shared it
 * (AccountLinks.scoutNotice).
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
// node-telemetry.js first, as on the page: the airtime's words are its.
for (const f of ['public/node-telemetry.js', 'public/account-scouts.js', 'public/account-links.js']) {
  vm.runInContext(fs.readFileSync(path.join(__dirname, f), 'utf8'), ctx);
}
const AS = ctx.window.AccountScouts;
const AL = ctx.window.AccountLinks;
const plain = (x) => JSON.parse(JSON.stringify(x));
const ago = (s) => '@' + s;

console.log('\n=== account-scouts.js ===\n');

const A = 'a1'.repeat(32), B = 'B2'.repeat(32), C = 'c3'.repeat(32);
const R1 = '11'.repeat(32), R2 = '22'.repeat(32), R3 = '33'.repeat(32), R4 = '44'.repeat(32);

console.log('-- the model --');
{
  const settings = { defaultSharedPerHour: 10, observerPerHour: 20, scouts: [
    { observer: A.toUpperCase(), name: 'Hill', sharedPerHour: null, inForce: 10 },
    { observer: B, name: '', sharedPerHour: 15, inForce: 15 },
  ] };
  const grants = { scouts: [
    { observer: A.toUpperCase(), name: 'Hill', grantsBefore: 1, grants: [
      { target: R1, name: 'Rep one', state: 'requested', requestedAt: 5, decidedAt: null, givenBefore: false, use: null },
      { target: R2.toUpperCase(), name: '', state: 'approved', requestedAt: 5, decidedAt: 6, givenBefore: true,
        use: { count: 3, airtimeMs: 1200, lastAt: 100, kinds: [{ kind: 'request', count: 2, airtimeMs: 800 }, { kind: 'path', count: 1, airtimeMs: 400 }, { kind: 'bogus', count: 1 }] } },
      { target: R3, name: 'Rep three', state: 'declined', requestedAt: 5, decidedAt: 7, givenBefore: false, use: null },
      { target: 'nope', name: 'x', state: 'approved' },
      { target: R4, name: 'x', state: 'odd' },
    ] },
    // A Scout only the grants name: its row comes after the settings' ones.
    { observer: C, name: 'Valley', grantsBefore: 0, grants: [{ target: R4, name: 'Four', state: 'stopped', requestedAt: 1, decidedAt: 2, givenBefore: false, use: null }] },
  ] };
  const m = plain(AS.model(settings, grants));
  eq([m.limit, m.def], [20, 10], 'the hourly limit and the default');
  eq(m.scouts.map((s) => [s.key, s.label, s.own, s.inForce]), [[A.toUpperCase(), 'Hill', null, 10], [B, 'B2B2B2B2', 15, 15], [C.toUpperCase(), 'Valley', null, 10]],
    'one row per Scout, keys upper case, labelled by name or key, own value and the value in force');
  eq(m.scouts[0].waiting.map((x) => x.target), [R1], 'the requests wait');
  eq(m.scouts[0].decided.map((x) => [x.target, x.label, x.state, x.givenBefore]), [[R2, '22222222', 'approved', true], [R3, 'Rep three', 'declined', false]],
    'the rest decided, keys lower case, a bad key or state left out');
  eq(m.scouts[0].decided[0].use.kinds.map((k) => k.kind), ['request', 'path'], 'an unknown kind of use is left out');
  eq(m.scouts[0].grantsBefore, 1, 'approvals given before');
  eq(m.scouts[2].decided.map((x) => x.state), ['stopped'], 'a Scout only the grants name');
  eq(plain(AS.model(null, null)), { limit: 0, def: 0, sharing: true, scouts: [] }, 'no answers: no rows');
  eq([AS.model({ sharing: false }, null).sharing, AS.model({ sharing: true }, null).sharing, AS.model({}, null).sharing, AS.model({ sharing: 'no' }, null).sharing],
    [false, true, true, true], 'sharing off only when the server says false (a server from before says nothing)');
  eq([AS.sharingLine(false), AS.sharingLine(true)], ['Sharing is off on this site, so MeshView does not run other owners’ repeaters through ' +
    'your Scouts, approved ones included. Your answers and the share are kept, and count if the site turns it on.', ''], 'the line while sharing is off');
  const off = plain(AS.model(Object.assign({}, settings, { sharing: false }), grants));
  eq(off.scouts.map((s) => s.key), [A.toUpperCase(), C.toUpperCase()], 'sharing off: only the Scouts with repeaters on them');
  eq(plain(AS.model({ sharing: false, observerPerHour: 20, defaultSharedPerHour: 10, scouts: [{ observer: A, name: 'Hill', sharedPerHour: 5 }] },
    { scouts: [] })).scouts, [], 'sharing off and no Scout with repeaters: no rows, so no section');
  eq(plain(AS.model({ sharing: false, scouts: [{ observer: A }] }, { scouts: [{ observer: A, grants: [{ target: R1, state: 'odd' }] }] })).scouts, [],
    'sharing off: a Scout whose only grant is not sane has none');
  eq(plain(AS.model(Object.assign({}, settings, { sharing: true }), grants)).scouts.length, 3, 'sharing on: every Scout');
  eq([AS.introLine(true), AS.introLine(false)], ['Other owners can ask for background telemetry for their repeaters through a Scout you own. ' +
    'Nothing goes through it for them until you approve, and you can stop it at any time.', ''], 'the section’s opening only while others can ask');
  eq(plain(AS.model({ defaultSharedPerHour: 30, observerPerHour: 20, scouts: [{ observer: A, name: 'x', sharedPerHour: null }] }, { scouts: [] })).scouts[0].inForce,
    20, 'a default over the limit is capped at it');
}

console.log('-- the texts --');
eq(AS.shareLine(10, 20), 'Others’ repeaters may use up to 10 of this Scout’s 20 requests an hour.', 'the share line');
eq(AS.shareLine(0, 20), 'Others’ repeaters may use up to 0 of this Scout’s 20 requests an hour.', 'the share line at 0');
eq(AS.defaultLine(10, null), 'This Scout uses the site’s default, 10.', 'the default in use');
eq(AS.defaultLine(10, 15), 'The site’s default is 10.', 'the default beside an own value');
eq([AS.airtimeText(0), AS.airtimeText(440), AS.airtimeText(9949), AS.airtimeText(12400), AS.airtimeText(125000), AS.airtimeText(120000)],
  ['0 s', '0.4 s', '9.9 s', '12 s', '2 min 5 s', '2 min'], 'airtime in seconds and minutes');
eq(AS.useLines(null, ago), ['Not asked through this Scout in the last 24 h.'], 'no use');
const use = AS.model({ observerPerHour: 20, defaultSharedPerHour: 10, scouts: [] }, { scouts: [{ observer: A, grants: [{ target: R1, state: 'approved',
  use: { count: 12, airtimeMs: 4300, lastAt: 1000, kinds: [{ kind: 'request', count: 10, airtimeMs: 3500 }, { kind: 'clock', count: 1, airtimeMs: 400 }, { kind: 'path', count: 1, airtimeMs: 400 }] } }] }] })
  .scouts[0].decided[0].use;
eq(AS.useLines(use, ago), ['12 requests through this Scout in the last 24 h, 4.3 s of airtime, the last @1000.',
  'status, sensors, firmware or neighbours: 10 (3.5 s) · clock: 1 (0.4 s) · path: 1 (0.4 s)'], 'the use, by kind');
eq(AS.useLines({ count: 1, airtimeMs: 0, lastAt: 0, kinds: [] }, ago), ['1 request through this Scout in the last 24 h, 0 s of airtime.'], 'one, no kinds, no time');
eq([AS.stateText({ state: 'requested' }), AS.stateText({ state: 'approved' }), AS.stateText({ state: 'approved', givenBefore: true }),
  AS.stateText({ state: 'declined' }), AS.stateText({ state: 'stopped' })],
  ['Asks to use this Scout', 'Approved', 'Approved by a former owner of this Scout', 'Declined', 'Stopped'],
  'the states; given before is by no current owner, so a co-owner reads it as a former owner’s');
eq(AS.beforeLine(0), '', 'none given before: no line');
eq([AS.beforeLine(1), AS.beforeLine(3)], ['1 approval was given by a former owner of this Scout. It stands until you stop it.',
  '3 approvals were given by former owners of this Scout. They stand until you stop them.'], 'given before: by former owners, with no promise they run');

console.log('-- what each state offers --');
eq([AS.actionsFor('requested'), AS.actionsFor('approved'), AS.actionsFor('declined'), AS.actionsFor('stopped'), AS.actionsFor('x')],
  [['approve', 'decline'], ['stop'], ['approve'], ['approve'], []], 'Approve and Decline, Stop, Approve again');
{
  const m = AS.model({ observerPerHour: 20, defaultSharedPerHour: 10, scouts: [{ observer: A, name: 'Hill', sharedPerHour: 4, inForce: 4 }] },
    { scouts: [{ observer: A, grants: [{ target: R1, state: 'requested' }, { target: R2, state: 'requested' }, { target: R3, state: 'approved' }] }] });
  eq(plain(AS.summaryOf(m.scouts[0])), { text: 'Up to 4 an hour, 1 approved', attention: '2 waiting' }, 'the closed row: the value, approvals and what waits');
  const none = AS.model({ observerPerHour: 20, defaultSharedPerHour: 10, scouts: [{ observer: A, name: 'Hill', sharedPerHour: null, inForce: 10 }] }, { scouts: [] });
  eq(plain(AS.summaryOf(none.scouts[0])), { text: 'Up to 10 an hour', attention: '' }, 'nothing to answer');
}

console.log('-- the field --');
eq(plain(AS.shareValue('12', 20)), { ok: true, value: 12 }, 'above the default is allowed');
eq(plain(AS.shareValue(' 0 ', 20)), { ok: true, value: 0 }, '0, spaces around');
eq(plain(AS.shareValue('20', 20)), { ok: true, value: 20 }, 'the hourly limit itself');
eq(plain(AS.shareValue('21', 20)), { ok: false, error: 'At most 20: the Scout’s own limit an hour.' }, 'over the limit');
for (const bad of ['', '-1', '2.5', 'ten', '1e1', null]) {
  eq(AS.shareValue(bad, 20).ok, false, 'refused: ' + JSON.stringify(bad));
}

console.log('-- refusals --');
eq(AS.refusalText(401, null), 'You are signed out. Sign in again.', '401');
eq(AS.refusalText(404, null), 'Background telemetry is off on this site.', '404');
eq(AS.refusalText(429, null, '30'), 'Too many changes. Try again in 30 s.', '429');
eq(AS.refusalText(409, { reason: 'grant_changed' }), 'Another owner of this Scout decided first, or the request went away. The list is read again.', 'grant_changed');
eq(AS.refusalText(403, { reason: 'observer_not_owned' }), 'Only a verified owner of this Scout can do this.', 'not an owner of the Scout');
eq(AS.refusalText(0, { status: 'refused', reason: 'grant_changed' }), AS.refusalText(409, { reason: 'grant_changed' }), 'refused by the ingestor: the same');
eq(AS.refusalText(400, { reason: '<b>' }), 'CoreScope refused it (HTTP 400, <b>).', 'an unknown reason named as text');
eq(AS.refusalText(0, { reason: 'odd' }), 'CoreScope refused it (odd).', 'an unknown refusal by the ingestor');
eq([AS.scoutKey(A), AS.scoutKey('x'), AS.scoutKey(null)], [A.toUpperCase(), '', ''], 'keys');

console.log('-- what an action says once applied --');
eq([AS.doneText('approve', 10), AS.doneText('approve', 25), AS.doneText('decline', 0), AS.doneText('stop', 0), AS.doneText('odd', 10)], [
  'Approved. MeshView may ask it through this Scout while its owner has this route picked.',
  'Approved. MeshView may ask it through this Scout while its owner has this route picked.',
  'Declined. Its owner sees that you declined.',
  'Stopped. MeshView no longer asks it through this Scout.',
  '',
], 'an approval promises no turn (sharing off, the row on another route, a stopped pair); decline and stop are the same at any share');
eq(AS.doneText('approve', 0), 'Approved. It stands still while others’ repeaters may use none of this Scout’s requests; once you raise the share above 0, ' +
  'MeshView may ask it through this Scout while its owner has this route picked.', 'at a share of 0 an approval stands still, and says what it waits for');

console.log('-- the deep link --');
eq(AS.scoutAddress('#/account', A.toUpperCase()), '#/account?scout=' + A.toUpperCase(), 'a row opened: its key in the address');
eq(AS.scoutAddress('#/account?tab=links&scout=' + B, A), '#/account?tab=links&scout=' + A, 'another row: replaced, the rest kept');
eq(AS.scoutAddress('#/account?scout=' + A + '&tab=links', ''), '#/account?tab=links', 'closed: taken away');
eq(AS.scoutAddress('#/account?scout=' + A, ''), '#/account', 'closed, nothing else: the bare address');
eq(AS.scoutAddress('', A), '#/account?scout=' + A, 'no hash: the account page');

console.log('-- the link code’s notice --');
const linked = (o) => Object.assign({ pubkey: A, status: 'linked' }, o);
eq(plain(AL.scoutNotice(linked({ grantsBefore: 2, sharedPerHour: 15 }))), {
  text: 'This Scout’s owners before you approved 2 repeaters of others for background telemetry through it. The approvals stand until you stop them. ' +
    'Its share for others’ repeaters stays as they set it: up to 15 requests an hour.',
  href: '#/account?scout=' + A.toUpperCase(),
}, 'approvals from before and the share: both, with the link to the Scout’s row');
eq(AL.scoutNotice(linked({ grantsBefore: 1 })).text,
  'This Scout’s owners before you approved 1 repeater of others for background telemetry through it. The approvals stand until you stop them.', 'one approval');
eq(AL.scoutNotice(linked({ sharedPerHour: 0 })).text, 'Its share for others’ repeaters stays as they set it: up to 0 requests an hour.', 'a share of 0 alone');
eq([AL.scoutNotice(linked({})), AL.scoutNotice(linked({ grantsBefore: 0 })), AL.scoutNotice({ pubkey: A, status: 'pending', grantsBefore: 2 }),
  AL.scoutNotice(linked({ pubkey: 'x', grantsBefore: 2 })), AL.scoutNotice(linked({ grantsBefore: 1.5, sharedPerHour: -1 })), AL.scoutNotice(null)],
[null, null, null, null, null, null], 'nothing carried over, not linked yet, or nothing sane to read: no notice');

console.log('\n' + passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
