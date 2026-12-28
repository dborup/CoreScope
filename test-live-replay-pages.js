/* #1502 — Live replay fetched in pages that follow the playhead.
 * Loads the real public/live-replay-pages.js in a vm context.
 */
'use strict';
const vm = require('vm');
const fs = require('fs');
const path = require('path');
const assert = require('assert');

let passed = 0, failed = 0;
const pending = [];
function test(name, fn) {
  const done = (e) => {
    if (e) { failed++; console.log(`  ❌ ${name}: ${e.stack || e.message}`); }
    else { passed++; console.log(`  ✅ ${name}`); }
  };
  try {
    const out = fn();
    if (out && typeof out.then === 'function') { pending.push(out.then(() => done(), done)); return; }
    done();
  } catch (e) { done(e); }
}

const ctx = { window: {}, console, Promise, Math, Number, Array, Object, String, Map, Set, Error, JSON, Date, encodeURIComponent, URLSearchParams };
vm.createContext(ctx);
vm.runInContext(fs.readFileSync(path.join(__dirname, 'public/live-replay-pages.js'), 'utf8'), ctx, { filename: 'live-replay-pages.js' });
const P = ctx.window.LiveReplayPages;

console.log('\n=== live-replay-pages.js (#1502) ===');

test('module is exposed', () => { assert.ok(P, 'window.LiveReplayPages'); });

// --- A stand-in for /api/packets?expand=observations&order=asc with the
// server's #1502 semantics (pinned by the Go tests): ascending id order,
// afterId keeping ids above it, limit, and maxObservations ending the page
// before the packet that would pass it, keeping at least one. evict(n)
// drops the n oldest packets, as the store's eviction does.
function makeServer(txs) {
  const calls = [];
  let store = txs.slice();
  function fetchJson(url) {
    const q = new URLSearchParams(url.split('?')[1]);
    calls.push(url);
    const limit = Number(q.get('limit')), offset = Number(q.get('offset') || 0);
    const after = Number(q.get('afterId') || 0);
    const maxObs = q.get('maxObservations') ? Number(q.get('maxObservations')) : 0;
    const rows = store.filter((t) => t.id > after);
    let page = rows.slice(offset, offset + limit);
    let truncated = false;
    if (maxObs) {
      let sum = 0, n = page.length;
      for (let i = 0; i < page.length; i++) {
        sum += page[i].observations.length;
        if (sum > maxObs && i > 0) { n = i; break; }
      }
      if (n < page.length) { page = page.slice(0, n); truncated = true; }
    }
    const out = { packets: page, total: rows.length, limit, offset };
    if (truncated) { out.truncated = true; out.nextOffset = offset + page.length; }
    return Promise.resolve(JSON.parse(JSON.stringify(out)));
  }
  return { fetchJson, calls, evict: (n) => { store = store.slice(n); } };
}

// Deterministic data: bursts of packets that share a timestamp, so page
// boundaries fall between equal timestamps, and 1–12 observations each.
function makeTxs(n, lateMs) {
  if (lateMs == null) lateMs = 4000;
  const txs = [];
  let seed = 7;
  const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  const t0 = Date.UTC(2026, 11, 22, 12, 0, 0);
  let t = t0;
  for (let i = 0; i < n; i++) {
    if (rnd() < 0.5) t += Math.floor(rnd() * 3000); // else: same timestamp as the previous packet
    const obsN = 1 + Math.floor(rnd() * 12);
    const observations = [];
    for (let j = 0; j < obsN; j++) {
      // Most hear it at once; some later, so a packet's last observation
      // can be later than the next packet's.
      const dt = rnd() < 0.8 ? 0 : Math.floor(rnd() * lateMs);
      observations.push({ id: i * 100 + j, timestamp: new Date(t + dt).toISOString(), observer_id: 'o' + j });
    }
    txs.push({ id: i + 1, hash: 'h' + String(i).padStart(5, '0'), timestamp: new Date(t).toISOString(), observations });
  }
  return txs;
}

// The entries live.js's expandToBufferEntries makes: one per observation.
function expand(pkts) {
  const out = [];
  for (const p of pkts) {
    if (p.observations && p.observations.length) {
      for (const o of p.observations) out.push({ ts: new Date(o.timestamp || p.timestamp).getTime(), pkt: { hash: p.hash, id: p.id, obs: o.id } });
    } else out.push({ ts: new Date(p.timestamp).getTime(), pkt: { hash: p.hash, id: p.id } });
  }
  return out;
}

// The order the replay plays today: one answer, grouped by hash, sorted by
// time (the code startReplay had before #1502, copied here as the oracle).
function todaysOrder(entries) {
  const hashGroups = new Map();
  for (const entry of entries) {
    const hash = entry.pkt.hash || ('nohash-' + hashGroups.size);
    if (hashGroups.has(hash)) {
      hashGroups.get(hash).packets.push(entry.pkt);
      if (entry.ts > hashGroups.get(hash).ts) hashGroups.get(hash).ts = entry.ts;
    } else {
      hashGroups.set(hash, { packets: [entry.pkt], ts: entry.ts });
    }
  }
  return [...hashGroups.values()].sort((a, b) => a.ts - b.ts);
}

function sig(groups) { return groups.map((g) => g.packets.map((p) => p.id + ':' + (p.obs == null ? '' : p.obs)).join(',')).join('|'); }

test('groupEntries plays exactly the order startReplay played', () => {
  const entries = expand(makeTxs(400));
  assert.strictEqual(sig(P.groupEntries(entries)), sig(todaysOrder(entries)));
});

test('groupEntries keeps packets without a hash apart', () => {
  const g = P.groupEntries([{ ts: 2, pkt: { id: 1 } }, { ts: 1, pkt: { id: 2 } }, { ts: 3, pkt: { hash: 'a', id: 3 } }, { ts: 0, pkt: { hash: 'a', id: 4 } }]);
  assert.strictEqual(JSON.stringify(g.map((x) => x.packets.map((p) => p.id))), '[[2],[1],[3,4]]');
  assert.strictEqual(g[2].ts, 3);
});

function qs(url) { return new URLSearchParams(url.split('?')[1]); }

test('pageUrl asks for one ascending, expanded page after the cursor', () => {
  const q = qs(P.pageUrl('2026-12-22T12:00:00.000Z', 150, { limit: 500, maxObservations: 5000 }));
  assert.strictEqual(q.get('since'), '2026-12-22T12:00:00.000Z');
  assert.strictEqual(q.get('order'), 'asc');
  assert.strictEqual(q.get('expand'), 'observations');
  assert.strictEqual(q.get('afterId'), '150');
  assert.strictEqual(q.get('offset'), null, 'no offset: eviction would move it (#1502 F1)');
  assert.strictEqual(q.get('limit'), '500');
  assert.strictEqual(q.get('maxObservations'), '5000');
  assert.strictEqual(qs(P.pageUrl('S', 0, P.FIRST_PAGE)).get('afterId'), null, 'the first page has no cursor');
});

test('nextCursor: the next page starts after the last id of this one', () => {
  assert.deepStrictEqual(Object.assign({}, P.nextCursor(10, { limit: 50 }, { packets: [{ id: 11 }, { id: 14 }], truncated: true, nextOffset: 2 })), { afterId: 14, done: false });
  assert.deepStrictEqual(Object.assign({}, P.nextCursor(0, { limit: 3 }, { packets: [{ id: 1 }, { id: 2 }, { id: 3 }] })), { afterId: 3, done: false });
});
test('nextCursor: a short or empty page is the last; a cut one is not', () => {
  assert.deepStrictEqual(Object.assign({}, P.nextCursor(3, { limit: 3 }, { packets: [{ id: 4 }] })), { afterId: 4, done: true });
  assert.deepStrictEqual(Object.assign({}, P.nextCursor(4, { limit: 3 }, { packets: [] })), { afterId: 4, done: true });
  assert.deepStrictEqual(Object.assign({}, P.nextCursor(4, { limit: 3 }, {})), { afterId: 4, done: true });
  assert.deepStrictEqual(Object.assign({}, P.nextCursor(4, { limit: 50 }, { packets: [{ id: 5 }], truncated: true })), { afterId: 5, done: false });
});
test('nextCursor: a page short of the limit the server applied is not the last (#1502 review)', () => {
  // The server clamps limit to listLimits.packetsMax and echoes it.
  assert.deepStrictEqual(Object.assign({}, P.nextCursor(0, { limit: 500 }, { packets: [{ id: 1 }, { id: 2 }, { id: 3 }], limit: 3 })), { afterId: 3, done: false });
  assert.deepStrictEqual(Object.assign({}, P.nextCursor(3, { limit: 500 }, { packets: [{ id: 4 }, { id: 5 }], limit: 3 })), { afterId: 5, done: true });
});
test('nextCursor: a cursor that would not move on ends the paging', () => {
  assert.deepStrictEqual(Object.assign({}, P.nextCursor(10, { limit: 50 }, { packets: [], truncated: true })), { afterId: 10, done: true });
  assert.deepStrictEqual(Object.assign({}, P.nextCursor(10, { limit: 2 }, { packets: [{ id: 9 }, { id: 10 }] })), { afterId: 10, done: true });
});
test('pageUrl bounds the pages by until when given (the replay ends)', () => {
  assert.strictEqual(qs(P.pageUrl('S', 0, P.PAGE, '2026-12-22T13:00:00.000Z')).get('until'), '2026-12-22T13:00:00.000Z');
  assert.strictEqual(qs(P.pageUrl('S', 0, P.PAGE)).get('until'), null);
});

// #1502 review F1: the store evicts its oldest packets between two pages.
test('pager: eviction of the oldest packets between pages skips nothing', () => {
  const srv = makeServer(makeTxs(20));
  const pager = P.createPager({ since: 'S', fetchJson: srv.fetchJson, first: { limit: 4, maxObservations: 1000 }, page: { limit: 4, maxObservations: 1000 } });
  return pager.next().then((p1) => {
    assert.deepStrictEqual(p1.map((p) => p.id), [1, 2, 3, 4]);
    srv.evict(3);
    return pager.next();
  }).then((p2) => {
    assert.deepStrictEqual(p2.map((p) => p.id), [5, 6, 7, 8], 'the page after the eviction continues at 5');
  });
});

// #1533: the server marks an answer partial when packets of the window are
// gone from its memory and it could not read them from the database.
test('pager: an answer marked partial is remembered for the replay', () => {
  let n = 0;
  const pager = P.createPager({
    since: 'S', first: { limit: 1, maxObservations: 10 }, page: { limit: 1, maxObservations: 10 },
    fetchJson: () => { n++; return Promise.resolve({ packets: [{ id: n }], partial: n === 2 }); },
  });
  return pager.next().then(() => {
    assert.strictEqual(pager.partial, false, 'a complete page');
    return pager.next();
  }).then(() => {
    assert.strictEqual(pager.partial, true, 'the partial page');
    return pager.next();
  }).then(() => {
    assert.strictEqual(pager.partial, true, 'stays set after a complete page');
  });
});

// #1502 review F8: until is the server's clock, not the browser's.
test('pager: later pages end at the server time of the first answer, not the browser clock', () => {
  const urls = [];
  const serverNow = Date.UTC(2026, 11, 22, 13, 0, 0);
  const pager = P.createPager({
    since: 'S',
    first: { limit: 1, maxObservations: 10 }, page: { limit: 1, maxObservations: 10 },
    fetchJson: (u) => { urls.push(u); return Promise.resolve({ packets: [{ id: urls.length }], serverDateMs: serverNow + urls.length * 60000 }); },
  });
  return pager.next().then(() => pager.next()).then(() => pager.next()).then(() => {
    assert.strictEqual(qs(urls[0]).get('until'), null, 'the first page is not bounded by a client clock');
    const until = new Date(serverNow + 60000 + 1000).toISOString();
    assert.strictEqual(qs(urls[1]).get('until'), until, 'one second past the first answer\'s Date');
    assert.strictEqual(qs(urls[2]).get('until'), until, 'every later page has the same until');
  });
});

test('pager: without a server time the first answer\'s arrival on the client clock is used', () => {
  const urls = [];
  const pager = P.createPager({
    since: 'S', now: () => Date.UTC(2026, 0, 1),
    first: { limit: 1, maxObservations: 10 }, page: { limit: 1, maxObservations: 10 },
    fetchJson: (u) => { urls.push(u); return Promise.resolve({ packets: [{ id: urls.length }] }); },
  });
  return pager.next().then(() => pager.next()).then(() => {
    assert.strictEqual(qs(urls[1]).get('until'), new Date(Date.UTC(2026, 0, 1) + 1000).toISOString());
  });
});

// #1502 review F2: a failed page is tried again with growing waits.
test('RETRY_DELAYS: a few tries, each wait longer than the last', () => {
  const d = Array.from(P.RETRY_DELAYS);
  assert.ok(d.length >= 3 && d.length <= 5, 'a few tries: ' + d);
  for (let i = 1; i < d.length; i++) assert.ok(d[i] > d[i - 1], 'growing: ' + d);
  assert.ok(d.reduce((a, b) => a + b, 0) <= 30000, 'gives up within 30 s: ' + d);
});

// #1502 review F3: the replay clock never runs backwards.
test('clockAfter: a group older than the clock does not move it back', () => {
  assert.strictEqual(P.clockAfter(null, 5), 5);
  assert.strictEqual(P.clockAfter(5, 9), 9);
  assert.strictEqual(P.clockAfter(9, 5), 9);
});

// #1502 review F6: the Rewind button says where it starts.
test('rewindLabel names the window the Rewind replays from its start', () => {
  assert.strictEqual(P.rewindLabel(3600000), 'Replay the last 1 h from its start');
  assert.strictEqual(P.rewindLabel(86400000), 'Replay the last 24 h from its start');
  assert.strictEqual(P.rewindLabel(30 * 60000), 'Replay the last 30 min from its start');
});

test('pager: one request at a time, small first page, then stops', () => {
  const srv = makeServer(makeTxs(120));
  const pager = P.createPager({ since: 'S', fetchJson: srv.fetchJson, first: { limit: 50, maxObservations: 100000 }, page: { limit: 40, maxObservations: 100000 } });
  const a = pager.next(), b = pager.next();
  assert.strictEqual(a, b, 'a second call while one is in flight returns the same promise');
  return a.then((p1) => {
    assert.strictEqual(p1.length, 50);
    assert.strictEqual(new URLSearchParams(srv.calls[0].split('?')[1]).get('limit'), '50');
    return pager.next();
  }).then((p2) => {
    assert.strictEqual(p2.length, 40);
    assert.strictEqual(qs(srv.calls[1]).get('afterId'), '50');
    return pager.next();
  }).then((p3) => {
    assert.strictEqual(p3.length, 30);
    assert.ok(pager.done, 'a short page is the last');
    return pager.next();
  }).then((p4) => {
    assert.strictEqual(p4.length, 0);
    assert.strictEqual(srv.calls.length, 3, 'no request after the last page');
  });
});

test('pager: a failed page can be asked for again', () => {
  let fail = true;
  const srv = makeServer(makeTxs(10));
  const pager = P.createPager({ since: 'S', fetchJson: (u) => (fail ? (fail = false, Promise.reject(new Error('net'))) : srv.fetchJson(u)), first: { limit: 50, maxObservations: 1000 }, page: P.PAGE });
  return pager.next().then(() => { throw new Error('should reject'); }, () => pager.next()).then((p) => {
    assert.strictEqual(p.length, 10);
    assert.strictEqual(qs(srv.calls[0]).get('afterId'), null, 'the same first page again');
  });
});

// Plays the data as live.js does: the first page, then the next one asked
// for when PREFETCH_GROUPS or fewer groups are left, merged into the groups
// not played yet.
function playPaged(txs, first, page, prefetch) {
  const srv = makeServer(txs);
  const pager = P.createPager({ since: 'S', fetchJson: srv.fetchJson, first, page });
  const played = [];
  let groups = [], idx = 0, minLeft = Infinity;
  function load() {
    return pager.next().then((pkts) => {
      groups = P.mergeGroups(groups.slice(idx), P.groupEntries(expand(pkts)));
      idx = 0;
    });
  }
  function step() {
    if (groups.length - idx <= prefetch && !pager.done) {
      if (played.length) minLeft = Math.min(minLeft, groups.length - idx);
      return load().then(step);
    }
    if (idx >= groups.length) return Promise.resolve({ played, calls: srv.calls, minLeft });
    played.push(groups[idx++]);
    return step();
  }
  return load().then(step);
}

test('paged replay plays the same packets in the same order as one answer (default sizes)', () => {
  const txs = makeTxs(3000);
  const oracle = todaysOrder(expand(txs));
  return playPaged(txs, P.FIRST_PAGE, P.PAGE, P.PREFETCH_GROUPS).then((r) => {
    assert.strictEqual(r.played.length, oracle.length, 'every packet once');
    assert.strictEqual(sig(r.played), sig(oracle));
    assert.ok(r.calls.length > 2, 'it paged: ' + r.calls.length);
  });
});

// Without late observations a group's time is its packet's, so the order
// must match at any page size, including pages of one packet.
for (const [label, first, page, prefetch] of [
  ['tiny pages cut by observations', { limit: 7, maxObservations: 20 }, { limit: 11, maxObservations: 30 }, 5],
  ['one packet per page', { limit: 1, maxObservations: 1 }, { limit: 1, maxObservations: 1 }, 1],
]) {
  test(`paged replay matches one answer at any page size (${label})`, () => {
    const txs = makeTxs(1500, 0);
    const oracle = todaysOrder(expand(txs));
    return playPaged(txs, first, page, prefetch).then((r) => {
      assert.strictEqual(sig(r.played), sig(oracle));
      assert.ok(r.calls.length > 100, 'it paged: ' + r.calls.length);
    });
  });
}

// With observations seconds late and a prefetch window too small to cover
// them, every packet still plays exactly once; a group only plays out of
// one-answer order when its page arrived after the replay passed its time.
test('a page that arrives late plays every packet once, the late ones at once', () => {
  const txs = makeTxs(1500, 4000);
  const oracle = todaysOrder(expand(txs));
  return playPaged(txs, { limit: 1, maxObservations: 1 }, { limit: 1, maxObservations: 1 }, 1).then((r) => {
    const key = (g) => g.packets[0].id;
    assert.deepStrictEqual(r.played.map(key).sort((a, b) => a - b), oracle.map(key).sort((a, b) => a - b));
    assert.strictEqual(sig(r.played.slice().sort((a, b) => key(a) - key(b))), sig(oracle.slice().sort((a, b) => key(a) - key(b))), 'each group whole');
  });
});

test('a page boundary between equal timestamps drops and repeats nothing', () => {
  const t = new Date(Date.UTC(2026, 11, 22, 12)).toISOString();
  const txs = [];
  for (let i = 0; i < 9; i++) txs.push({ id: i + 1, hash: 'e' + i, timestamp: t, observations: [{ id: i, timestamp: t }] });
  return playPaged(txs, { limit: 2, maxObservations: 10 }, { limit: 3, maxObservations: 10 }, 1).then((r) => {
    assert.deepStrictEqual(r.played.map((g) => g.packets[0].id), [1, 2, 3, 4, 5, 6, 7, 8, 9]);
  });
});

test('the next page is asked for well before the loaded groups run out', () => {
  return playPaged(makeTxs(3000), P.FIRST_PAGE, P.PAGE, P.PREFETCH_GROUPS).then((r) => {
    assert.ok(r.minLeft >= P.PREFETCH_GROUPS - 1, 'groups left when a later page was asked for: ' + r.minLeft);
  });
});

test('mergeGroups joins a hash that is already waiting and keeps time order', () => {
  const waiting = [{ hash: 'a', ts: 5, packets: [{ id: 1 }] }, { hash: 'b', ts: 9, packets: [{ id: 2 }] }];
  const out = P.mergeGroups(waiting, [{ hash: 'a', ts: 12, packets: [{ id: 3 }] }, { hash: 'c', ts: 9, packets: [{ id: 4 }] }, { hash: 'd', ts: 1, packets: [{ id: 5 }] }]);
  assert.strictEqual(JSON.stringify(out.map((g) => g.packets.map((p) => p.id))), '[[5],[2],[4],[1,3]]');
  assert.strictEqual(waiting[0].packets.length, 1, 'the waiting groups are not changed in place');
});

// #1565: on a touch phone 1h and 6h are in "More" too, so the button names
// the scope whenever the active one is not on the bar.
test('scopeMoreLabel names the active scope when it is only in More', () => {
  const s = (text, overflow, touchOverflow) => ({ text, overflow, touchOverflow });
  assert.strictEqual(P.scopeMoreLabel(s('12h', true, false), false), '12h ▾', '12h with a mouse');
  assert.strictEqual(P.scopeMoreLabel(s('24h', true, false), true), '24h ▾', '24h on touch');
  assert.strictEqual(P.scopeMoreLabel(s('1h', false, true), true), '1h ▾', '1h on touch is in More');
  assert.strictEqual(P.scopeMoreLabel(s('6h', false, true), true), '6h ▾', '6h on touch is in More');
  assert.strictEqual(P.scopeMoreLabel(s('1h', false, true), false), 'More ▾', '1h with a mouse is on the bar');
  assert.strictEqual(P.scopeMoreLabel(s('6h', false, true), false), 'More ▾', 'back to 6h after 12h with a mouse');
  assert.strictEqual(P.scopeMoreLabel(null, true), 'More ▾', 'no active scope');
});

test('trimCount drops only played entries, and only above the cap', () => {
  const buf = [1, 2, 3, 4, 5, 6].map((ts) => ({ ts }));
  assert.strictEqual(P.trimCount(buf, 4, 10), 0, 'under the cap');
  assert.strictEqual(P.trimCount(buf, 4, 3), 3, 'down to the cap');
  assert.strictEqual(P.trimCount(buf, 2, 3), 2, 'not past what was played');
  assert.strictEqual(P.trimCount(buf, null, 3), 0, 'nothing played');
});

Promise.all(pending).then(() => {
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
});
