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
assert.equal(liftedLine.href, '#/analytics?tab=propagation&pwin=7d&popen=2026-01-02T01');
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

// The status line: packets in the last hour, observers, last packet.
assert.equal(wire.pulseText({ packetsLastHour: 1412, totalObservers: 37 }, 1000, 13000),
  '1,412 packets last hour · 37 observers · last packet 12 s ago');
assert.equal(wire.pulseText({ packetsLastHour: 1, totalObservers: 1 }, 0, 125000),
  '1 packet last hour · 1 observer · last packet 2 min ago');
assert.equal(wire.pulseText({ packetsLastHour: 0, totalObservers: 3 }, 0, 3 * 3600000 + 5),
  '0 packets last hour · 3 observers · last packet 3 h ago');
assert.equal(wire.pulseText(null, null, 5), '— packets last hour · — observers · waiting for a packet');
assert.equal(wire.pulseText({ packetsLastHour: '12', totalObservers: -1 }, 9000, 5000),
  '— packets last hour · — observers · last packet 0 s ago');

assert.equal(wire.pulseText({ packetsLastHour: 1412, totalObservers: 37 }, 1000, 13000, true), '1,412/h · 37 obs · 12 s ago');
assert.equal(wire.pulseText(null, null, 5, true), '—/h · — obs · no packet yet');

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

console.log('MeshView Wire unit tests passed');
