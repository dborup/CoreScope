'use strict';

const assert = require('node:assert/strict');
const wire = require('./public/wire.js');

const key = 'a'.repeat(64);
const at = '2026-01-02T03:04:05Z';
const base = { id: 'one', at, kind: 'new', big: false, publicKey: key, name: '' };

assert.deepEqual(wire.parseState('#/wire?window=7d&kommune=0851&kinds=role,new&big=1'), {
  window: '7d', kommune: '0851', kinds: ['new', 'role'], big: true,
});
assert.deepEqual(wire.parseState('#/wire?window=9d&kommune=851&kinds=new,nope&big=yes'), {
  window: '24h', kommune: '', kinds: ['new', 'back', 'role'], big: false,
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
assert.deepEqual(wire.parseState(unpositioned.href), { window: '7d', kinds: ['back'], big: true, kommune: '' });
assert.equal(wire.describe({ id: 'group', at, kind: 'new', count: 5, kommune: '0851' }, state), null);

const old = { id: 'old', text: 'old' };
const gone = { id: 'gone', text: 'gone' };
const updated = { id: 'old', text: 'updated' };
const fresh = { id: 'fresh', text: 'fresh' };
assert.deepEqual(wire.splitSnapshot([old, gone], [updated, fresh], true), { visible: [updated], waiting: [fresh] });
assert.deepEqual(wire.splitSnapshot([old, gone], [updated, fresh], false), { visible: [updated, fresh], waiting: [] });

console.log('MeshView Wire unit tests passed');
