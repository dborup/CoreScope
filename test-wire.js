'use strict';

const assert = require('node:assert/strict');
const wire = require('./public/wire.js');

const key = 'a'.repeat(64);
const at = '2026-01-02T03:04:05Z';
const base = { id: 'one', at, kind: 'new', big: false, publicKey: key, name: '' };

assert.deepEqual(wire.parseState('#/wire?window=7d&kommune=0851&kinds=role,new&big=1'), {
  window: '7d', kommune: '0851', kinds: ['new', 'role'], big: true, wall: false,
});
assert.deepEqual(wire.parseState('#/wire?window=9d&kommune=851&kinds=new,nope&big=yes'), {
  window: '24h', kommune: '', kinds: ['new', 'back', 'role', 'lifted'], big: false, wall: false,
});
const state = wire.parseState('#/wire?window=7d&kommune=0851&kinds=role&big=1');
assert.deepEqual(wire.parseState(wire.stateHash(state)), state);
assert.equal(wire.query(state).get('window'), '7d');
assert.equal(wire.query(state).get('kinds'), 'role');

assert.equal(wire.describe(base, state).text, 'aaaaaaaa… heard for the first time');
assert.equal(wire.describe(base, state).href, '#/nodes/' + key);
assert.equal(wire.describe({ ...base, kind: 'back', name: 'North', awayDays: 12 }, state).text, 'North is back after 12 days');
assert.equal(wire.describe({ ...base, kind: 'back', name: 'North', awayDays: 1 }, state).text, 'North is back after 1 day');
assert.equal(wire.describe({ ...base, kind: 'back', name: 'North' }, state).text, 'North is back');
assert.equal(wire.describe({ ...base, kind: 'role', name: 'North', role: 'room' }, state).text, 'North is now a room server');
assert.equal(wire.describe({ ...base, kind: 'role', role: 'companion' }, state), null);
assert.equal(wire.describe({ ...base, publicKey: 'https://other.invalid' }, state), null);
assert.equal(wire.describe({ ...base, name: '<img onerror=alert(1)>' }, state).text, '<img onerror=alert(1)> heard for the first time');
assert.equal(wire.describe({ id: 'group', at, kind: 'new', count: 6, kommune: '0851' }, state).href, '#/analytics?tab=dagi-areas&kommune=0851');
const unpositioned = wire.describe({ id: 'group', at, kind: 'back', count: 6 }, state);
assert.equal(unpositioned.text, '6 nodes are back (kommune unknown)');
assert.deepEqual(wire.parseState(unpositioned.href), { window: '7d', kinds: ['back'], big: true, kommune: '', wall: false });
assert.equal(wire.describe({ id: 'group', at, kind: 'new', count: 5, kommune: '0851' }, state), null);

// #1806 part B: LIFTED, always big, links to the opening on Propagation.
const lifted = { id: 'lift', at, kind: 'lifted', big: true, links: 9, since: '2026-01-02T01:00:00Z' };
const liftedLine = wire.describe(lifted, state);
assert.equal(liftedLine.text, 'Lifted conditions: 9 unusually long links');
assert.equal(wire.describe(lifted, state, Date.parse('2026-01-03T00:00:00Z')).href, '#/analytics?tab=propagation&pwin=7d&popen=2026-01-02T01');
assert.equal(liftedLine.big, true);
assert.equal(wire.describe({ ...lifted, big: false }, state).big, true, 'LIFTED is always big');
assert.equal(wire.describe({ ...lifted, links: 1 }, state).text, 'Lifted conditions: 1 unusually long link');
assert.equal(wire.describe({ ...lifted, since: 'x' }, state).href, '#/analytics?tab=propagation');
assert.equal(wire.describe({ ...lifted, links: 0 }, state), null);
assert.equal(wire.describe({ ...lifted, links: '9' }, state), null);
assert.deepEqual(wire.parseState('#/wire?kinds=lifted').kinds, ['lifted']);
assert.equal(wire.query(wire.parseState('#/wire')).get('kinds'), 'new,back,role,lifted');

// Wall display: in the address, never sent to the server, and changing it
// alone does not change the query (no new request).
const wall = wire.parseState('#/wire?kommune=0851&wall=1');
assert.equal(wall.wall, true);
assert.equal(wire.stateHash(wall), '#/wire?kommune=0851&wall=1');
assert.deepEqual(wire.parseState(wire.stateHash(wall)), wall);
assert.equal(wire.query(wall).has('wall'), false);
assert.equal(wire.query(wall).toString(), wire.query({ ...wall, wall: false }).toString());
assert.equal(wire.stateHash({ ...wall, wall: false }), '#/wire?kommune=0851');

// The status line: receptions in the last hour, observers, last packet.
// packetsLastHour counts rows in observations (#1863): one packet heard by
// 25 observers counts 25 times, so the line says receptions, not packets.
assert.equal(wire.pulseText({ packetsLastHour: 43776, totalObservers: 132 }, 1000, 13000),
  '43,776 receptions last hour · 132 observers · last packet 12 s ago');
assert.equal(wire.pulseText({ packetsLastHour: 1, totalObservers: 1 }, 0, 125000),
  '1 reception last hour · 1 observer · last packet 2 min ago');
assert.equal(wire.pulseText({ packetsLastHour: 0, totalObservers: 3 }, 0, 3 * 3600000 + 5),
  '0 receptions last hour · 3 observers · last packet 3 h ago');
assert.equal(wire.pulseText(null, null, 5), '— receptions last hour · — observers · waiting for a packet');
assert.equal(wire.pulseText({ packetsLastHour: '12', totalObservers: -1 }, 9000, 5000),
  '— receptions last hour · — observers · last packet 0 s ago');

// The phone's form fits beside the title at 360 px with real numbers: it
// names receptions (rx) and leaves out the observers, as "obs" could be
// read as observers or observations (#1863).
assert.equal(wire.pulseText({ packetsLastHour: 43776, totalObservers: 132 }, 1000, 13000, true), '43,776 rx/h · 12 s ago');
assert.equal(wire.pulseText({ packetsLastHour: 1, totalObservers: 1 }, 0, 125000, true), '1 rx/h · 2 min ago');
assert.equal(wire.pulseText(null, null, 5, true), '— rx/h · no packet yet');
// What a screen reader gets in place of "rx/h" (#1863).
assert.equal(wire.pulseSpoken({ packetsLastHour: 43776 }, 1000, 13000), '43,776 receptions last hour, last packet 12 s ago');
assert.equal(wire.pulseSpoken({ packetsLastHour: 1 }, 0, 125000), '1 reception last hour, last packet 2 min ago');
assert.equal(wire.pulseSpoken(null, null, 5), '— receptions last hour, no packet yet');
for (const short of [false, true]) {
  const text = wire.pulseText({ packetsLastHour: 43776, totalObservers: 132 }, 0, 3540000, short);
  assert.doesNotMatch(text, /\bpackets? last hour|\bobs\b/, 'the status line calls receptions packets: ' + text);
}

// The phone's Filters button counts the filters off their default.
assert.equal(wire.filterCount(wire.parseState('#/wire')), 0);
assert.equal(wire.filterCount(wire.parseState('#/wire?wall=1')), 0, 'wall display is not a filter');
assert.equal(wire.filterCount(wire.parseState('#/wire?window=7d&kinds=new,back')), 2);
assert.equal(wire.filterCount(wire.parseState('#/wire?window=7d&kommune=0851&kinds=role&big=1')), 4);

const old = { id: 'old', text: 'old' };
const gone = { id: 'gone', text: 'gone' };
const updated = { id: 'old', text: 'updated' };
const fresh = { id: 'fresh', text: 'fresh' };
assert.deepEqual(wire.splitSnapshot([old, gone], [updated, fresh], true), { visible: [updated], waiting: [fresh] });
assert.deepEqual(wire.splitSnapshot([old, gone], [updated, fresh], false), { visible: [updated, fresh], waiting: [] });

// F1: a returning LIFTED line older than the newest line shown is not new:
// not held behind the "new lines" button, not announced.
const t = h => new Date(Date.UTC(2026, 0, 2, h)).toISOString();
const a = { id: 'a', at: t(3), text: 'a' };
const b = { id: 'b', at: t(5), text: 'b' };
const back = { id: 'lift', kind: 'lifted', at: t(1), text: 'lifted, hours old' };
const later = { id: 'c', at: t(6), text: 'c' };
const same = { id: 'd', kind: 'lifted', at: t(5), text: 'd, same time as the newest' };
const asOf = Date.UTC(2026, 0, 2, 6, 30); // the answer's server time: the running hour is 06:00
assert.deepEqual(wire.splitSnapshot([a, b], [back, a, b, later], true, false, asOf), { visible: [back, a, b], waiting: [later] });
assert.deepEqual(wire.splitSnapshot([a, b], [a, b, same], true, false, asOf), { visible: [a, b], waiting: [same] }, 'equal time is not older');
assert.deepEqual(wire.arrivals([a, b], [back, a, b, later], false, asOf), [later]);
assert.deepEqual(wire.arrivals([], [back, a], false, asOf), [back, a], 'an empty page has nothing older');
assert.deepEqual(wire.arrivals([a, { id: 'x', at: 'nope' }], [back, a], false, asOf), [], 'an unparseable time is ignored as newest');

// #1863: a LIFTED line's time is the end of its opening's second lifted
// hour, so fresh news has the running hour's start as its time while lines
// from later in that hour are already shown. It is new; only one before the
// running hour (by the answer's server time) can be old news.
{
  const inHour = { id: 'n', kind: 'new', at: new Date(Date.UTC(2026, 0, 2, 5, 10)).toISOString(), text: 'heard at 05:10' };
  const fresh = { id: 'lift-now', kind: 'lifted', at: t(5), text: 'Lifted at the running hour' };
  const at0520 = Date.UTC(2026, 0, 2, 5, 20);
  assert.deepEqual(wire.arrivals([a, inHour], [a, inHour, fresh], false, at0520), [fresh], 'a LIFTED line of the running hour was not new');
  assert.deepEqual(wire.splitSnapshot([a, inHour], [a, fresh, inHour], true, false, at0520), { visible: [a, inHour], waiting: [fresh] });
  assert.deepEqual(wire.arrivals([a, inHour], [a, inHour, fresh], false, Date.UTC(2026, 0, 2, 5, 59, 59)), [fresh], 'the last second of the hour');
  // The next hour has begun: the same line is before the running hour and
  // older than a line shown, so it is old news.
  assert.deepEqual(wire.arrivals([a, inHour], [a, inHour, fresh], false, Date.UTC(2026, 0, 2, 6, 0)), [], 'a LIFTED line before the running hour counted as new');
  // Before the running hour but newer than every line shown: still news.
  assert.deepEqual(wire.arrivals([a], [a, fresh], false, Date.UTC(2026, 0, 2, 7)), [fresh]);
  // The end of the walk still makes every LIFTED line history.
  assert.deepEqual(wire.arrivals([a, inHour], [a, inHour, fresh], true, at0520), [], 'the walk rule');
}

// #1863: lines held while scrolled up or paused are part of the baseline,
// as they are of the tone's (the last answer). Their times count as the
// newest line; a held line stays new until it is shown, also a LIFTED one
// older than another held line.
{
  const heldLift = { id: 'hl', kind: 'lifted', at: t(4), text: 'held LIFTED' };
  const heldNew = { id: 'hn', kind: 'new', at: t(5), text: 'held' };
  const late = { id: 'late', kind: 'lifted', at: new Date(Date.UTC(2026, 0, 2, 4, 30)).toISOString(), text: 'LIFTED, older than a held line' };
  assert.deepEqual(wire.splitSnapshot([a], [a, heldLift, late, heldNew], true, false, asOf, [heldLift, heldNew]),
    { visible: [a, late], waiting: [heldLift, heldNew] }, 'held lines are part of the baseline');
  // Revealed: the held lines are announced, the old LIFTED line is not.
  assert.deepEqual(wire.arrivals([a], [a, heldLift, late, heldNew], false, asOf, [heldLift, heldNew]), [heldLift, heldNew]);
  // Without held lines nothing changes.
  assert.deepEqual(wire.splitSnapshot([a], [a, late], true, false, asOf, []), { visible: [a], waiting: [late] });
}

// R1: only LIFTED lines can be old news. A role line comes half an hour
// after its time and a group line has its quarter's start as its time: both
// are new although a newer line is shown.
for (const kind of ['role', 'new', 'back']) {
  const late = { id: 'late', kind, at: t(1), text: 'late' };
  assert.deepEqual(wire.arrivals([a, b], [late, a, b]), [late], kind + ' line heard of late');
  assert.deepEqual(wire.splitSnapshot([a, b], [late, a, b], true), { visible: [a, b], waiting: [late] }, kind + ' line heard of late');
  assert.deepEqual(wire.arrivals([a, b], [late, a, b], true), [late], kind + ' line as the walk ends');
}

// R4: a LIFTED line in the first answer after the walk is history, also
// when nothing is shown; in any other answer it is news.
assert.deepEqual(wire.arrivals([], [back], true), []);
assert.deepEqual(wire.splitSnapshot([], [back], true, true), { visible: [back], waiting: [] });
assert.deepEqual(wire.arrivals([], [back], false), [back]);

// F1: while LIFTED is pending, the page keeps the LIFTED lines it shows,
// in time order; when it is not pending the answer is used as it is.
const shownLift = { id: 'lift', kind: 'lifted', at: t(4), text: 'Lifted' };
const n1 = { id: 'a', kind: 'new', at: t(3), text: 'a' };
const n2 = { id: 'b', kind: 'new', at: t(5), text: 'b' };
assert.deepEqual(wire.keepLifted([n1, shownLift, n2], [n1, n2], true), [n1, shownLift, n2]);
assert.deepEqual(wire.keepLifted([n1, shownLift, n2], [n1, n2], false), [n1, n2]);
assert.deepEqual(wire.keepLifted([shownLift], [n1, shownLift], true), [n1, shownLift], 'no duplicate');
assert.deepEqual(wire.keepLifted([n1], [n2], true), [n2], 'only LIFTED lines are kept');

// N4: the link opens the opening; an opening that started before the
// tab's 7-day window (its first hour is 167 hours before the running one)
// opens the 30-day window instead, so the tab does not clip it.
const nowMs = Date.UTC(2026, 0, 10, 12, 30);
const sinceIn = new Date(Date.UTC(2026, 0, 10, 12) - 167 * 3600000).toISOString();
const sinceOut = new Date(Date.UTC(2026, 0, 10, 12) - 168 * 3600000).toISOString();
assert.equal(wire.describe({ ...lifted, since: sinceIn }, state, nowMs).href, '#/analytics?tab=propagation&pwin=7d&popen=' + sinceIn.slice(0, 13));
assert.equal(wire.describe({ ...lifted, since: sinceOut }, state, nowMs).href, '#/analytics?tab=propagation&pwin=30d&popen=' + sinceOut.slice(0, 13));

console.log('MeshView Wire unit tests passed');
