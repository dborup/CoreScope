/* #990: unit tests for public/scope-member-filter.js, the live side of a
 * server member-set filter (?area= today, the DAGI params in #740 M3b).
 *
 * The server keeps a packet under ?area= when its sender is a member of the
 * area: the decoded ADVERT public_key (or pubKey) must be in the member set
 * (filterPacketsPrepared and packetWhere in cmd/server). A packet with no
 * sender is dropped. An area with no positioned member resolves to no set at
 * all and filters nothing (areaMemberSet returns nil).
 *
 * The real module runs in a vm context. fetchMembers and keyOf are fakes the
 * tests control, so every await is deterministic.
 *
 * Usage: node test-scope-member-filter.js
 */
'use strict';
const vm = require('vm');
const fs = require('fs');
const assert = require('assert');

let passed = 0, failed = 0;
const queue = [];
function test(name, fn) { queue.push([name, fn]); }

function load() {
  const ctx = { window: {}, Set, Promise, console };
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync('public/scope-member-filter.js', 'utf8'), ctx,
    { filename: 'public/scope-member-filter.js' });
  return ctx.window.ScopeMemberFilter;
}

async function settle() {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

// A fetchMembers whose answers the test releases one by one.
function heldFetch() {
  const calls = [];
  const fetchMembers = (key) => new Promise((resolve, reject) => {
    calls.push({ key, resolve, reject });
  });
  return { calls, fetchMembers };
}

// Items are the senders themselves, so keyOf is the identity, counted.
function counted() {
  let n = 0;
  return { keyOf: (pk) => { n++; return pk; }, count: () => n };
}

const SMF = load();

test('with no selection every packet passes, and no sender is read', async () => {
  const f = heldFetch();
  const k = counted();
  const m = SMF.create({ fetchMembers: f.fetchMembers, keyOf: k.keyOf, emptyMatchesAll: true });
  assert.strictEqual(m.accepts('aa'), true);
  assert.strictEqual(m.accepts(''), true);
  await m.setScope('');
  assert.strictEqual(m.accepts('aa'), true);
  assert.strictEqual(f.calls.length, 0, 'no selection fetches nothing');
  assert.strictEqual(k.count(), 0, 'no selection reads no sender');
});

test('a selection keeps only its members, and a packet with no sender is dropped', async () => {
  const f = heldFetch();
  const m = SMF.create({ fetchMembers: f.fetchMembers, keyOf: (pk) => pk, emptyMatchesAll: true });
  const done = m.setScope('IN');
  await settle();
  assert.deepStrictEqual(f.calls.map(c => c.key), ['IN']);
  f.calls[0].resolve(['aa', 'bb']);
  await done;
  assert.strictEqual(m.accepts('aa'), true);
  assert.strictEqual(m.accepts('bb'), true);
  assert.strictEqual(m.accepts('cc'), false, 'a sender outside the area');
  assert.strictEqual(m.accepts(''), false, 'no resolvable sender');
  assert.strictEqual(m.accepts(undefined), false, 'no resolvable sender');
  assert.strictEqual(m.accepts('AA'), false, 'the server compares keys exactly');
  assert.strictEqual(m.scope(), 'IN');
});

test('the member set is fetched once per change of selection', async () => {
  const f = heldFetch();
  const m = SMF.create({ fetchMembers: f.fetchMembers, keyOf: (pk) => pk, emptyMatchesAll: true });
  m.setScope('IN');
  m.setScope('IN');
  await settle();
  assert.strictEqual(f.calls.length, 1, 'a second call while loading joins the first');
  f.calls[0].resolve(['aa']);
  await settle();
  await m.setScope('IN');
  for (let i = 0; i < 1000; i++) m.accepts('aa');
  assert.strictEqual(f.calls.length, 1, 'neither the same selection nor packets fetch again');
  m.setScope('OTHER');
  await settle();
  assert.deepStrictEqual(f.calls.map(c => c.key), ['IN', 'OTHER']);
  f.calls[1].resolve(['bb']);
  await settle();
  assert.strictEqual(m.accepts('aa'), false);
  assert.strictEqual(m.accepts('bb'), true);
  m.setScope('IN');
  await settle();
  assert.deepStrictEqual(f.calls.map(c => c.key), ['IN', 'OTHER', 'IN'], 'going back is a change too');
});

test('nothing passes while the member set loads', async () => {
  const f = heldFetch();
  const m = SMF.create({ fetchMembers: f.fetchMembers, keyOf: (pk) => pk, emptyMatchesAll: true });
  m.setScope('IN');
  await settle();
  assert.strictEqual(m.accepts('aa'), false, 'a member is not known to be one yet');
  f.calls[0].resolve(['aa']);
  await settle();
  assert.strictEqual(m.accepts('aa'), true);
  m.setScope('OTHER');
  assert.strictEqual(m.accepts('aa'), false, 'the old set does not answer for the new selection');
});

test('only the latest selection installs its member set', async () => {
  const f = heldFetch();
  const m = SMF.create({ fetchMembers: f.fetchMembers, keyOf: (pk) => pk, emptyMatchesAll: true });
  m.setScope('IN');
  m.setScope('OTHER');
  await settle();
  f.calls[1].resolve(['bb']);
  await settle();
  f.calls[0].resolve(['aa']);
  await settle();
  assert.strictEqual(m.accepts('aa'), false, 'a late answer for an old selection is ignored');
  assert.strictEqual(m.accepts('bb'), true);
  // Clearing the selection drops a load still in flight.
  m.setScope('THIRD');
  await settle();
  m.setScope('');
  f.calls[2].resolve([]);
  await settle();
  assert.strictEqual(m.scope(), '');
  assert.strictEqual(m.accepts('zz'), true);
});

test('an empty member set filters nothing when emptyMatchesAll is set (the Area rule)', async () => {
  const f = heldFetch();
  const m = SMF.create({ fetchMembers: f.fetchMembers, keyOf: (pk) => pk, emptyMatchesAll: true });
  m.setScope('EMPTY');
  await settle();
  f.calls[0].resolve([]);
  await settle();
  assert.strictEqual(m.accepts('aa'), true);
  assert.strictEqual(m.accepts(''), true, 'even a packet with no sender, as the server');
});

test('an empty member set matches nothing without emptyMatchesAll (the DAGI rule)', async () => {
  const f = heldFetch();
  const m = SMF.create({ fetchMembers: f.fetchMembers, keyOf: (pk) => pk });
  m.setScope('0751');
  await settle();
  f.calls[0].resolve([]);
  await settle();
  assert.strictEqual(m.accepts('aa'), false);
  assert.strictEqual(m.accepts(''), false);
});

test('a null answer counts as an empty member set', async () => {
  const f = heldFetch();
  const m = SMF.create({ fetchMembers: f.fetchMembers, keyOf: (pk) => pk, emptyMatchesAll: true });
  m.setScope('EMPTY');
  await settle();
  f.calls[0].resolve(null);
  await settle();
  assert.strictEqual(m.accepts('aa'), true);
});

test('a failed load drops packets, and the next setScope retries', async () => {
  const f = heldFetch();
  const m = SMF.create({ fetchMembers: f.fetchMembers, keyOf: (pk) => pk, emptyMatchesAll: true });
  const done = m.setScope('IN');
  await settle();
  f.calls[0].reject(new Error('offline'));
  await done; // resolves: a failed load is not an unhandled rejection
  assert.strictEqual(m.accepts('aa'), false);
  m.setScope('IN');
  await settle();
  assert.strictEqual(f.calls.length, 2, 'a failed selection is fetched again');
  f.calls[1].resolve(['aa']);
  await settle();
  assert.strictEqual(m.accepts('aa'), true);
});

test('a fetchMembers that throws counts as a failed load', async () => {
  const m = SMF.create({ fetchMembers: () => { throw new Error('sync'); }, keyOf: (pk) => pk, emptyMatchesAll: true });
  await m.setScope('IN');
  assert.strictEqual(m.accepts('aa'), false);
});

test('ready() says whether accepts() answers from a loaded set', async () => {
  const f = heldFetch();
  const m = SMF.create({ fetchMembers: f.fetchMembers, keyOf: (pk) => pk, emptyMatchesAll: true });
  assert.strictEqual(m.ready(), true, 'no selection');
  m.setScope('IN');
  assert.strictEqual(m.ready(), false, 'loading');
  await settle();
  f.calls[0].resolve(['aa']);
  await settle();
  assert.strictEqual(m.ready(), true, 'loaded');
  m.setScope('OTHER');
  await settle();
  f.calls[1].reject(new Error('offline'));
  await settle();
  assert.strictEqual(m.ready(), false, 'failed');
  m.setScope('');
  assert.strictEqual(m.ready(), true, 'cleared');
});

test('keyOf reads the sender only when the set can decide', async () => {
  const f = heldFetch();
  const k = counted();
  const m = SMF.create({ fetchMembers: f.fetchMembers, keyOf: k.keyOf, emptyMatchesAll: true });
  m.setScope('IN');
  await settle();
  m.accepts('aa');
  assert.strictEqual(k.count(), 0, 'not while loading');
  f.calls[0].resolve([]);
  await settle();
  m.accepts('aa');
  assert.strictEqual(k.count(), 0, 'not when the empty set filters nothing');
  m.setScope('OTHER');
  await settle();
  f.calls[1].resolve(['aa']);
  await settle();
  m.accepts('aa');
  assert.strictEqual(k.count(), 1);
});

test('advertSender is the server rule: public_key, else pubKey, else none', () => {
  assert.strictEqual(SMF.advertSender({ type: 'ADVERT', public_key: 'aa' }), 'aa');
  assert.strictEqual(SMF.advertSender({ pubKey: 'bb' }), 'bb');
  assert.strictEqual(SMF.advertSender({ public_key: 'aa', pubKey: 'bb' }), 'aa');
  assert.strictEqual(SMF.advertSender({ public_key: '', pubKey: 'bb' }), 'bb');
  assert.strictEqual(SMF.advertSender({ public_key: 42, pubKey: 'bb' }), 'bb', 'a non-string key is no key');
  assert.strictEqual(SMF.advertSender({ public_key: 42 }), '');
  assert.strictEqual(SMF.advertSender({ type: 'GRP_TXT', channel: '#test' }), '');
  assert.strictEqual(SMF.advertSender({}), '');
  assert.strictEqual(SMF.advertSender(null), '');
  assert.strictEqual(SMF.advertSender(undefined), '');
  assert.strictEqual(SMF.advertSender('aa'), '');
});

test('perf: the per-packet check is a Set lookup, 1M checks on 2,000 members', async () => {
  const members = [];
  for (let i = 0; i < 2000; i++) members.push(i.toString(16).padStart(64, '0'));
  const m = SMF.create({ fetchMembers: () => Promise.resolve(members), keyOf: (pk) => pk, emptyMatchesAll: true });
  await m.setScope('IN');
  const probe = [members[0], members[1999], 'f'.repeat(64), ''];
  let hits = 0;
  const t0 = process.hrtime.bigint();
  for (let i = 0; i < 1e6; i++) if (m.accepts(probe[i & 3])) hits++;
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  assert.strictEqual(hits, 5e5);
  console.log('    1M accepts() on 2,000 members: ' + ms.toFixed(1) + ' ms');
  // A scan over the members would take ~1M x 1,000 compares, seconds.
  assert.ok(ms < 1000, 'took ' + ms.toFixed(1) + ' ms');
});

// --- #1055 M1: createScopes, the Area + DAGI pair Packets uses (and Live in M2) ---

// A fetchAllNodes whose answers the test releases one by one. It answers in
// the /api/nodes shape: { nodes: [{ public_key }] }.
function heldNodes() {
  const calls = [];
  const fetchAllNodes = (q) => new Promise((resolve, reject) => {
    calls.push({
      q,
      resolve: (keys) => resolve({ nodes: keys.map((k) => ({ public_key: k })) }),
      reject,
    });
  });
  return { calls, fetchAllNodes };
}

// The two packet shapes the pages see. Row-shaped (/api/packets rows, the
// Packets WebSocket rows): decoded_json is a string. Live-shaped (the WS
// message Live renders, replay/VCR packets): decoded.payload is parsed.
function rowAdvert(pk) { return { payload_type: 4, decoded_json: JSON.stringify({ type: 'ADVERT', public_key: pk }) }; }
function liveAdvert(pk) { return { decoded: { header: { payloadTypeName: 'ADVERT' }, payload: { type: 'ADVERT', public_key: pk } } }; }
function rowText() { return { payload_type: 5, decoded_json: JSON.stringify({ type: 'GRP_TXT', channel: '#test' }) }; }
function liveText() { return { decoded: { header: { payloadTypeName: 'GRP_TXT' }, payload: { type: 'GRP_TXT', channel: '#test' } } }; }
// The parse Packets injects (packet-helpers.js getParsedDecoded), counted.
function rowParser() {
  let n = 0;
  return {
    parse: (p) => { n++; try { return JSON.parse(p.decoded_json) || {}; } catch (e) { return {}; } },
    count: () => n,
  };
}

test('packetSender reads a Live-shaped packet from decoded.payload, without parsing', () => {
  const r = rowParser();
  assert.strictEqual(SMF.packetSender(liveAdvert('aa'), r.parse), 'aa');
  assert.strictEqual(SMF.packetSender(liveAdvert('aa')), 'aa', 'no parser is needed for a parsed packet');
  assert.strictEqual(SMF.packetSender(liveText(), r.parse), '');
  assert.strictEqual(r.count(), 0, 'decoded.payload is already parsed');
  // decoded wins over a stale decoded_json, as the WS message carries both.
  const both = Object.assign(rowAdvert('bb'), liveAdvert('aa'));
  assert.strictEqual(SMF.packetSender(both, r.parse), 'aa');
});

test('packetSender reads a row-shaped packet through the injected parser', () => {
  const r = rowParser();
  assert.strictEqual(SMF.packetSender(rowAdvert('aa'), r.parse), 'aa');
  assert.strictEqual(SMF.packetSender({ decoded_json: JSON.stringify({ pubKey: 'bb' }) }, r.parse), 'bb');
  assert.strictEqual(SMF.packetSender(rowText(), r.parse), '');
  assert.strictEqual(r.count(), 2 + 1);
  assert.strictEqual(SMF.packetSender(rowAdvert('aa')), '', 'a row without a parser has no sender');
  // A decoded with no payload object falls back to the row.
  assert.strictEqual(SMF.packetSender(Object.assign(rowAdvert('cc'), { decoded: { payload: null } }), r.parse), 'cc');
  assert.strictEqual(SMF.packetSender(Object.assign(rowAdvert('cc'), { decoded: 'x' }), r.parse), 'cc');
  assert.strictEqual(SMF.packetSender(null, r.parse), '');
  assert.strictEqual(SMF.packetSender(undefined, r.parse), '');
});

function scopes(extra) {
  const f = heldNodes();
  const r = rowParser();
  const s = SMF.createScopes(Object.assign({
    fetchAllNodes: f.fetchAllNodes,
    keyOf: (p) => SMF.packetSender(p, r.parse),
  }, extra || {}));
  return { f, r, s };
}

test('createScopes: with no selection every packet passes and nothing is fetched', async () => {
  const { f, s } = scopes();
  s.syncArea('');
  s.syncDagi('');
  assert.strictEqual(f.calls.length, 0);
  for (const p of [rowAdvert('aa'), liveAdvert('aa'), rowText(), liveText()]) assert.strictEqual(s.accepts(p), true);
  assert.strictEqual(s.areaReady(), true);
  assert.strictEqual(s.dagiReady(), true);
});

test('createScopes: the member queries are the server rule (geoFilter=0), once per change', async () => {
  const { f, s } = scopes();
  s.syncArea('Aarhus Ø');
  s.syncArea('Aarhus Ø');
  s.syncDagi('&kommune=0751');
  s.syncDagi('&kommune=0751');
  assert.deepStrictEqual(f.calls.map((c) => c.q), ['&area=Aarhus%20%C3%98&geoFilter=0', '&kommune=0751&geoFilter=0']);
});

test('createScopes: an Area selection keeps member ADVERTs, Live-shaped and row-shaped alike', async () => {
  const { f, s } = scopes();
  s.syncArea('IN');
  assert.strictEqual(s.accepts(rowAdvert('aa')), false, 'nothing passes while the set loads');
  assert.strictEqual(s.areaReady(), false);
  f.calls[0].resolve(['aa']);
  await settle();
  assert.strictEqual(s.areaReady(), true);
  assert.strictEqual(s.accepts(rowAdvert('aa')), true);
  assert.strictEqual(s.accepts(liveAdvert('aa')), true);
  assert.strictEqual(s.accepts(rowAdvert('bb')), false);
  assert.strictEqual(s.accepts(liveAdvert('bb')), false);
  assert.strictEqual(s.accepts(rowText()), false);
  assert.strictEqual(s.accepts(liveText()), false);
});

test('createScopes: an empty Area set filters nothing, an empty DAGI set matches nothing', async () => {
  const a = scopes();
  a.s.syncArea('EMPTY');
  a.f.calls[0].resolve([]);
  await settle();
  assert.strictEqual(a.s.accepts(rowText()), true, 'Area: the server filters nothing (areaMemberSet nil)');
  assert.strictEqual(a.s.accepts(liveAdvert('zz')), true);

  const d = scopes();
  d.s.syncDagi('&postnummer=9999');
  d.f.calls[0].resolve([]);
  await settle();
  assert.strictEqual(d.s.accepts(rowAdvert('zz')), false, 'DAGI: an empty area matches nothing');
  assert.strictEqual(d.s.accepts(liveAdvert('zz')), false);
});

test('createScopes: Area and DAGI combine by AND, as the server does', async () => {
  const { f, s } = scopes();
  s.syncArea('IN');
  s.syncDagi('&kommune=0751');
  f.calls[0].resolve(['aa', 'bb']);   // Area
  f.calls[1].resolve(['bb', 'cc']);   // DAGI
  await settle();
  assert.strictEqual(s.accepts(liveAdvert('bb')), true, 'in both');
  assert.strictEqual(s.accepts(rowAdvert('bb')), true, 'in both');
  assert.strictEqual(s.accepts(liveAdvert('aa')), false, 'Area only');
  assert.strictEqual(s.accepts(rowAdvert('cc')), false, 'DAGI only');
  assert.strictEqual(s.accepts(liveAdvert('dd')), false, 'neither');
  // Clearing one leaves the other in force.
  s.syncArea('');
  assert.strictEqual(s.accepts(rowAdvert('cc')), true);
  assert.strictEqual(s.accepts(rowAdvert('aa')), false);
});

test('createScopes: only the latest selection installs its set (the generation race)', async () => {
  const { f, s } = scopes();
  s.syncDagi('&kommune=0751');
  s.syncDagi('&kommune=0101');
  f.calls[1].resolve(['new']);
  await settle();
  f.calls[0].resolve(['old']);       // the stale answer arrives last
  await settle();
  assert.strictEqual(s.accepts(liveAdvert('new')), true);
  assert.strictEqual(s.accepts(liveAdvert('old')), false, 'a stale answer must not replace the latest set');
  // The same for Area.
  s.syncArea('A');
  s.syncArea('B');
  f.calls[3].resolve(['bee', 'new']);
  await settle();
  f.calls[2].resolve(['ay', 'new']);
  await settle();
  assert.strictEqual(s.accepts(rowAdvert('new')), true);
  assert.strictEqual(s.accepts(rowAdvert('ay')), false);
});

test('createScopes: keyOf is the injected key function', async () => {
  const seen = [];
  const { f, s } = scopes({ keyOf: (p) => { seen.push(p); return p.k; } });
  s.syncArea('IN');
  f.calls[0].resolve(['aa']);
  await settle();
  assert.strictEqual(s.accepts({ k: 'aa' }), true);
  assert.strictEqual(s.accepts({ k: 'bb' }), false);
  assert.strictEqual(seen.length, 2);
});

test('perf: 30,000 Live-shaped and 30,000 row-shaped packets through Area AND DAGI on 2,000 members', async () => {
  const members = [];
  for (let i = 0; i < 2000; i++) members.push(i.toString(16).padStart(64, '0'));
  const { f, s } = scopes();
  s.syncArea('IN');
  s.syncDagi('&region=1082');
  f.calls[0].resolve(members);
  f.calls[1].resolve(members);
  await settle();
  const live = [], rows = [];
  for (let i = 0; i < 30000; i++) {
    const pk = i % 2 ? members[i % 2000] : 'f'.repeat(64);
    live.push(liveAdvert(pk));
    rows.push(rowAdvert(pk));
  }
  let t0 = process.hrtime.bigint();
  const keptLive = live.filter(s.accepts).length;
  const msLive = Number(process.hrtime.bigint() - t0) / 1e6;
  t0 = process.hrtime.bigint();
  const keptRows = rows.filter(s.accepts).length;
  const msRows = Number(process.hrtime.bigint() - t0) / 1e6;
  assert.strictEqual(keptLive, 15000);
  assert.strictEqual(keptRows, 15000);
  console.log('    30K Live-shaped: ' + msLive.toFixed(1) + ' ms, 30K row-shaped (parse included): ' + msRows.toFixed(1) + ' ms');
  assert.ok(msLive < 200, 'Live-shaped took ' + msLive.toFixed(1) + ' ms');
  assert.ok(msRows < 1000, 'row-shaped took ' + msRows.toFixed(1) + ' ms');
});

test('#1040 M2 createScopes.hasMember: a node key in both selections; loading or failed is no; an empty Area all, an empty DAGI none', async () => {
  const { f, s } = scopes();
  assert.strictEqual(s.hasMember('aa'), true, 'no selection: every key');
  s.syncDagi('&kommune=0751');
  assert.strictEqual(s.hasMember('aa'), false, 'nothing while the set loads');
  f.calls[0].resolve(['aa']);
  await settle();
  assert.strictEqual(s.hasMember('aa'), true);
  assert.strictEqual(s.hasMember('bb'), false);
  assert.strictEqual(s.hasMember(null), false);
  s.syncArea('IN');
  assert.strictEqual(s.hasMember('aa'), false, 'the Area still loading');
  f.calls[1].resolve([]);
  await settle();
  assert.strictEqual(s.hasMember('aa'), true, 'an empty Area filters nothing');
  s.syncDagi('&kommune=0101');
  f.calls[2].resolve([]);
  await settle();
  assert.strictEqual(s.hasMember('aa'), false, 'an empty DAGI set matches nothing');
  s.syncDagi('&kommune=0461');
  f.calls[3].reject(new Error('503'));
  await settle();
  assert.strictEqual(s.hasMember('aa'), false, 'a failed load matches nothing');
});

(async () => {
  console.log('\n=== #990 / #1055 scope-member-filter.js ===');
  for (const [name, fn] of queue) {
    try { await fn(); passed++; console.log('  ✅ ' + name); }
    catch (e) { failed++; console.log('  ❌ ' + name + ': ' + e.message); }
  }
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  if (failed) process.exit(1);
})().catch((e) => { console.error(e); process.exit(1); });
