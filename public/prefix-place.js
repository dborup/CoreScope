/* === CoreScope — prefix-place.js (#1789) ================================
 *
 * The place logic of Analytics › Prefix Tool: check and generate a prefix
 * against the repeaters within reach of a place, not the whole network.
 *
 * Why: the firmware matches a hop by key prefix only, in the width the
 * sender chose (src/Mesh.cpp:89, self_id.isHashMatch(pkt->path,
 * pkt->getPathHashSize())). A prefix shared with a repeater 300 km away
 * costs nothing on the air; one shared with the next roof does.
 *
 * "In reach" is never a radio calculation. A repeater counts when it is
 *   - within reachKm of the place (great-circle distance, geo-distance.js),
 *     or
 *   - within two hops of the picked node in the neighbour graph
 *     (/api/analytics/neighbor-graph): heard neighbours.
 * Each row says which of the two made it count. A repeater without a
 * position is never called near or far by distance: it is listed apart,
 * unless the neighbour graph puts it in reach.
 *
 * The place in the address (#/analytics?tab=prefix-tool&…):
 *   near=<64-hex key>   a picked node
 *   at=<lat>,<lon>      a point, rounded to 3 decimals (~100 m) because it
 *                       can be somebody's home; it is never sent to a server
 *   reach=<km>          whole km; absent = 50 km, or the site's hop distance
 *                       limit (maxHopDist, in degrees, see hop-resolver.js)
 *                       when that is smaller (#1807)
 *
 * Pure, no DOM, no requests: test-issue-1789-prefix-place.js runs it in a
 * vm context. Dependencies: GeoDistance (geo-distance.js) and
 * PrefixReserved (prefix-reserved.js), read from the same root.
 */
'use strict';

(function (root) {
  // The client default of maxHopDist (hop-resolver.js DEFAULT_MAX_HOP_DIST)
  // and the degree it is measured in: hop-resolver compares plain degree
  // distances, so 1 degree is taken as one degree of latitude.
  var DEFAULT_MAX_HOP_DIST_DEG = 1.8;
  var KM_PER_DEGREE = 111.32;
  // The default reach (#1807): the hop distance limit is a sanity bound for
  // hop resolution, 111 km or more on many sites, and as a "near" radius it
  // takes in far more repeaters than hear a place. 50 km because, measured
  // on 891 Danish repeaters, of the 154 same-first-byte pairs that share a
  // heard neighbour or hear each other, 77 % lie within 30 km, 95 % within
  // 50 km and 99 % within 111 km. Hardcoded for now (AGENTS rule 8: a
  // customizer setting later if needed).
  var DEFAULT_REACH_KM = 50;
  // reach bounds in km: cmd/server's maxHopDistLimit is 10 degrees.
  var REACH_MIN_KM = 1;
  var REACH_MAX_KM = 1113;
  var COORD_DECIMALS = 3;
  var PUBKEY_RE = /^[0-9a-f]{64}$/;
  var NUM_RE = /^-?\d{1,3}(\.\d+)?$/;
  var SPACE = { 1: 256, 2: 65536, 3: 16777216 };
  var SAMPLE_ATTEMPTS = 500;

  function geo() { return root.GeoDistance; }
  function isReserved(p) {
    var R = root.PrefixReserved;
    return !!(R && R.isReservedPrefix(p));
  }
  function reservedCount(b) {
    var R = root.PrefixReserved;
    return R ? R.reservedCount(b) : 0;
  }

  // The site's hop distance limit in whole km.
  function siteReachKm(maxHopDistDeg) {
    var v = maxHopDistDeg;
    var deg = (typeof v === 'number' && isFinite(v) && v > 0) ? v : DEFAULT_MAX_HOP_DIST_DEG;
    return Math.round(deg * KM_PER_DEGREE);
  }

  // The reach without reach= in the address: 50 km, never above the site's
  // own limit (#1807).
  function defaultReachKm(maxHopDistDeg) {
    return Math.max(REACH_MIN_KM, Math.min(DEFAULT_REACH_KM, siteReachKm(maxHopDistDeg)));
  }

  function roundCoord(v) {
    var f = Math.pow(10, COORD_DECIMALS);
    return Math.round(v * f) / f;
  }

  // Both coordinates present, in range, and not the 0,0 no-fix sentinel
  // (the rule of coverage.js hasFix and the node page).
  function hasPosition(n) {
    if (!n || n.lat === null || n.lat === undefined || n.lat === ''
      || n.lon === null || n.lon === undefined || n.lon === '') return false;
    var lat = Number(n.lat), lon = Number(n.lon);
    if (!isFinite(lat) || !isFinite(lon) || lat < -90 || lat > 90 || lon < -180 || lon > 180) return false;
    return !(lat === 0 && lon === 0);
  }

  function parseAt(s) {
    if (typeof s !== 'string') return null;
    var parts = s.split(',');
    if (parts.length !== 2 || !NUM_RE.test(parts[0].trim()) || !NUM_RE.test(parts[1].trim())) return null;
    var p = { lat: roundCoord(Number(parts[0])), lon: roundCoord(Number(parts[1])) };
    return hasPosition(p) ? p : null;
  }

  function parseReach(s) {
    if (typeof s !== 'string' || !/^\d+(\.\d+)?$/.test(s)) return null;
    var v = Math.round(Number(s));
    return (v >= REACH_MIN_KM && v <= REACH_MAX_KM) ? v : null;
  }

  // params: { get(name) } (URLSearchParams). near wins over at.
  function parseState(params) {
    var nearRaw = params && params.get('near');
    var near = typeof nearRaw === 'string' && PUBKEY_RE.test(nearRaw.toLowerCase()) ? nearRaw.toLowerCase() : null;
    return {
      near: near,
      at: near ? null : parseAt(params && params.get('at')),
      reach: parseReach(params && params.get('reach')),
    };
  }

  // [[name, value]], '' to drop.
  function serializeState(st) {
    st = st || {};
    var at = !st.near && st.at && hasPosition(st.at)
      ? roundCoord(Number(st.at.lat)).toFixed(COORD_DECIMALS) + ',' + roundCoord(Number(st.at.lon)).toFixed(COORD_DECIMALS)
      : '';
    return [
      ['near', st.near || ''],
      ['at', at],
      ['reach', st.reach ? String(st.reach) : ''],
    ];
  }

  // The hash with these params set or dropped; every other key stays.
  function withParams(hash, pairs) {
    var h = String(hash || '');
    var q = h.indexOf('?');
    var base = q >= 0 ? h.slice(0, q) : h;
    var params = new URLSearchParams(q >= 0 ? h.slice(q + 1) : '');
    (pairs || []).forEach(function (kv) {
      if (kv[1]) params.set(kv[0], kv[1]); else params.delete(kv[0]);
    });
    var s = params.toString();
    return s ? base + '?' + s : base;
  }

  // lower-case key -> 1 | 2: the nodes within two hops of `pubkey` in the
  // neighbour graph. Ambiguous edges (a prefix the server could not pin to
  // one node) never count: they would make a prefix its own evidence.
  // O(edges) to build the adjacency, then O(degree²).
  function twoHopNeighbours(edges, pubkey) {
    var out = new Map();
    var me = String(pubkey || '').toLowerCase();
    if (!me || !edges || !edges.length) return out;
    var adj = new Map();
    function link(a, b) {
      var s = adj.get(a);
      if (!s) { s = new Set(); adj.set(a, s); }
      s.add(b);
    }
    for (var i = 0; i < edges.length; i++) {
      var e = edges[i];
      if (!e || e.ambiguous) continue;
      var a = String(e.source || '').toLowerCase(), b = String(e.target || '').toLowerCase();
      if (!PUBKEY_RE.test(a) || !PUBKEY_RE.test(b) || a === b) continue;
      link(a, b); link(b, a);
    }
    var first = adj.get(me);
    if (!first) return out;
    first.forEach(function (n) { out.set(n, 1); });
    first.forEach(function (n) {
      var second = adj.get(n);
      if (!second) return;
      second.forEach(function (m) { if (m !== me && !out.has(m)) out.set(m, 2); });
    });
    return out;
  }

  function byKmThenName(a, b) {
    if (a.km != null && b.km != null && a.km !== b.km) return a.km - b.km;
    if (a.km != null && b.km == null) return -1;
    if (a.km == null && b.km != null) return 1;
    if (a.hops != null && b.hops != null && a.hops !== b.hops) return a.hops - b.hops;
    return String(a.node.name || a.node.public_key).localeCompare(String(b.node.name || b.node.public_key));
  }

  /* classify(repeaters, { position, hops, reachKm, selfKey })
   *   position  { lat, lon } of the place, or null (a node without one)
   *   hops      Map(lower key -> 1|2) from twoHopNeighbours, or null
   *   selfKey   the picked node's key, or null: that repeater is the place
   *             itself, so it is in reach (row.self), position or not
   * -> { reach: [row], far: [row], unknown: [row] }, every repeater in
   *    exactly one (unknown: no distance, because the repeater or the
   *    place has no position, and not a heard neighbour); row = { node, key (upper), km|null, hops|null,
   *    byDistance, byNeighbours }. reach and far nearest first. O(n log n).
   */
  function classify(repeaters, opts) {
    var pos = opts && opts.position && hasPosition(opts.position) ? opts.position : null;
    var hops = (opts && opts.hops) || null;
    var reachKm = opts && opts.reachKm;
    var selfKey = opts && opts.selfKey ? String(opts.selfKey).toUpperCase() : null;
    var G = geo();
    var out = { reach: [], far: [], unknown: [] };
    (repeaters || []).forEach(function (n) {
      var key = String(n.public_key || '');
      var km = pos && hasPosition(n) ? G.haversineKm(pos.lat, pos.lon, n.lat, n.lon) : null;
      var h = hops ? hops.get(key.toLowerCase()) : undefined;
      var row = {
        node: n,
        key: key.toUpperCase(),
        km: km,
        hops: h != null ? h : null,
        byDistance: km != null && km <= reachKm,
        byNeighbours: h != null,
        self: selfKey !== null && key.toUpperCase() === selfKey,
      };
      if (row.self || row.byDistance || row.byNeighbours) out.reach.push(row);
      else if (km != null) out.far.push(row);
      else out.unknown.push(row);
    });
    out.reach.sort(byKmThenName);
    out.far.sort(byKmThenName);
    out.unknown.sort(byKmThenName);
    return out;
  }

  // The rows of `classified` whose key starts with `prefix` (upper-case hex
  // of `bytes` bytes), in the same groups; `exceptKey` (a pasted full key)
  // is left out, as the tool does without a place.
  function holders(classified, prefix, bytes, exceptKey) {
    var p = String(prefix || '').toUpperCase().slice(0, bytes * 2);
    var except = exceptKey ? String(exceptKey).toUpperCase() : null;
    function keep(r) { return r.key.slice(0, bytes * 2) === p && r.key !== except; }
    return {
      reach: classified.reach.filter(keep),
      far: classified.far.filter(keep),
      unknown: classified.unknown.filter(keep),
    };
  }

  // The Check verdict for the holders of one prefix (holders()): taken
  // when a repeater in reach uses it; else not judged when one with no
  // known distance does (the generator treats it as taken too, so it is
  // never called free); else free here.
  // -> { kind: 'taken' | 'unjudged' | 'free', count }
  function verdict(h) {
    if (h.reach.length) return { kind: 'taken', count: h.reach.length };
    if (h.unknown.length) return { kind: 'unjudged', count: h.unknown.length };
    return { kind: 'free', count: 0 };
  }

  // A row's distance as text. An outside row (km > reachKm) never shows the
  // reach itself: "11 km" under "Outside reach" with a reach of 11 would
  // contradict its group, so decimals are added until the text differs.
  // fmt: GeoDistance.formatKm.
  function distanceText(km, reachKm, fmt) {
    var plain = fmt(km);
    if (!(km > reachKm) || parseFloat(plain) !== reachKm) return plain;
    for (var d = 1; d <= 3; d++) {
      var t = km.toFixed(d);
      if (Number(t) !== reachKm) return t + ' km';
    }
    return 'just over ' + reachKm + ' km';
  }

  // Would a smaller reach free a prefix of `bytes` bytes? Only when some
  // prefix is blocked by distance alone: the picked node itself, heard
  // neighbours and repeaters with no known distance stay at any reach.
  function smallerReachHelps(classified, bytes) {
    var w = bytes * 2;
    var stay = new Set();
    classified.unknown.forEach(function (r) { stay.add(r.key.slice(0, w)); });
    classified.reach.forEach(function (r) { if (!r.byDistance || r.self || r.byNeighbours) stay.add(r.key.slice(0, w)); });
    return availableCount(bytes, stay) > 0;
  }

  // The prefixes of `bytes` bytes the generator must not offer at this
  // place: held by a repeater in reach, or by one whose distance is not
  // known (it is not called far).
  function blocked(classified, bytes) {
    var s = new Set();
    var w = bytes * 2;
    classified.reach.forEach(function (r) { s.add(r.key.slice(0, w)); });
    classified.unknown.forEach(function (r) { s.add(r.key.slice(0, w)); });
    return s;
  }

  function hex(i, bytes) { return i.toString(16).toUpperCase().padStart(bytes * 2, '0'); }

  // A prefix of `bytes` bytes not in `blockedSet` and not reserved (00/FF
  // first byte, #1473), as the tool's generator picks one: 1 byte from the
  // full list, 2 and 3 bytes by sampling with a fallback to enumeration.
  // -> { prefix|null, available }
  // How many prefixes of `bytes` bytes are neither blocked nor reserved.
  function availableCount(bytes, blockedSet) {
    var blockedFree = 0;
    blockedSet.forEach(function (p) { if (!isReserved(p)) blockedFree++; });
    return SPACE[bytes] - reservedCount(bytes) - blockedFree;
  }

  // #1959: how many repeaters hold each first byte, by the 1-byte rule of
  // blocked(): in reach, or with no known position. Map(upper-case first
  // byte -> count). Its keys are exactly blocked(classified, 1).
  function firstByteShare(classified) {
    var m = new Map();
    function add(r) { var p = r.key.slice(0, 2); m.set(p, (m.get(p) || 0) + 1); }
    classified.reach.forEach(add);
    classified.unknown.forEach(add);
    return m;
  }

  // No place: every repeater of the list counts, the same shape classify()
  // returns, so the one rule serves with and without a place.
  function allInReach(repeaters) {
    return {
      reach: (repeaters || []).map(function (n) {
        return { node: n, key: String(n.public_key || '').toUpperCase(), km: null, hops: null,
          byDistance: false, byNeighbours: false, self: false };
      }),
      far: [],
      unknown: [],
    };
  }

  // The usable first bytes (not 00/FF) as { level: [first bytes] }; level =
  // how many repeaters hold it.
  function firstByteLevels(share) {
    var levels = new Map();
    for (var i = 0; i < SPACE[1]; i++) {
      var f = hex(i, 1);
      if (isReserved(f)) continue;
      var c = (share && share.get(f)) || 0;
      if (!levels.has(c)) levels.set(c, []);
      levels.get(c).push(f);
    }
    return levels;
  }

  // The fewest repeaters any usable first byte has: 0 = a free one exists.
  function bestShare(share) {
    var best = Infinity;
    firstByteLevels(share).forEach(function (_f, c) { if (c < best) best = c; });
    return best;
  }

  // May a shown prefix stay? Not blocked, not reserved and, for 2 and 3
  // bytes, a first byte no more shared than the best there is (#1863).
  function keepable(prefix, bytes, blockedSet, share) {
    if (!prefix || prefix.length !== bytes * 2 || blockedSet.has(prefix) || isReserved(prefix)) return false;
    if (bytes === 1 || !share) return true;
    return ((share.get(prefix.slice(0, 2)) || 0) <= bestShare(share));
  }

  // 2 and 3 bytes with a first-byte rule: the least shared level of first
  // bytes that still has a prefix not in blockedSet. Sampling first, then
  // enumeration of that level. -> { prefix, shared, availableFirstFree } | null
  function generateByFirstByte(bytes, blockedSet, rng, share) {
    var levels = firstByteLevels(share);
    var order = Array.from(levels.keys()).sort(function (a, b) { return a - b; });
    var rest = SPACE[bytes] / SPACE[1];
    for (var li = 0; li < order.length; li++) {
      var list = levels.get(order[li]);
      var i, j, p;
      for (i = 0; i < SAMPLE_ATTEMPTS; i++) {
        p = list[Math.floor(rng() * list.length)] + hex(Math.floor(rng() * rest), bytes - 1);
        if (!blockedSet.has(p)) return { prefix: p, shared: order[li] };
      }
      for (i = 0; i < list.length; i++) {
        for (j = 0; j < rest; j++) {
          p = list[i] + hex(j, bytes - 1);
          if (!blockedSet.has(p)) return { prefix: p, shared: order[li] };
        }
      }
    }
    return null;
  }

  // The usable prefixes of `bytes` bytes that are not blocked and whose
  // first byte no repeater holds.
  function availableFirstFree(bytes, blockedSet, share) {
    var free = (firstByteLevels(share).get(0) || []).length;
    var n = free * (SPACE[bytes] / SPACE[1]);
    blockedSet.forEach(function (p) {
      if (!isReserved(p) && !(share && share.get(p.slice(0, 2)))) n--;
    });
    return n;
  }

  // share (optional, 2 and 3 bytes): firstByteShare(); the prefix then has
  // a free first byte when one exists, else the least shared (shared =
  // the number of repeaters holding it, 0 = free).
  function generate(bytes, blockedSet, rng, share) {
    var total = SPACE[bytes];
    var available = availableCount(bytes, blockedSet);
    if (available <= 0) return { prefix: null, available: 0 };
    function ok(p) { return !blockedSet.has(p) && !isReserved(p); }
    var i, p;
    if (bytes === 1) {
      var free = [];
      for (i = 0; i < total; i++) { p = hex(i, 1); if (ok(p)) free.push(p); }
      return { prefix: free[Math.floor(rng() * free.length)], available: available };
    }
    if (share) {
      var g = generateByFirstByte(bytes, blockedSet, rng, share);
      if (g) return { prefix: g.prefix, available: available, shared: g.shared, availableFirstFree: availableFirstFree(bytes, blockedSet, share) };
    }
    for (i = 0; i < SAMPLE_ATTEMPTS; i++) {
      p = hex(Math.floor(rng() * total), bytes);
      if (ok(p)) return { prefix: p, available: available };
    }
    for (i = 0; i < total; i++) { p = hex(i, bytes); if (ok(p)) return { prefix: p, available: available }; }
    return { prefix: null, available: 0 };
  }

  // The 1-byte prefixes free of `held` (a Set of upper-case first bytes),
  // out of the 254 that are not reserved.
  function freeFirstBytes(held) {
    var n = 0;
    held.forEach(function (p) { if (!isReserved(p)) n++; });
    return SPACE[1] - reservedCount(1) - n;
  }

  // The summary line: first bytes free at the place and in the whole list
  // (the network, or the region the filter picked), and the group sizes.
  // heldOnlyUnknown (#1807): the usable first bytes no repeater in reach
  // uses but one with no known distance does; freeHere leaves them out
  // (blocked's careful rule), so freeHere + heldOnlyUnknown is the count
  // free by distance and heard neighbours alone.
  function summary(classified, repeaters) {
    var all = new Set();
    (repeaters || []).forEach(function (n) { all.add(String(n.public_key || '').toUpperCase().slice(0, 2)); });
    var inReach = new Set();
    classified.reach.forEach(function (r) { inReach.add(r.key.slice(0, 2)); });
    var onlyUnknown = new Set();
    classified.unknown.forEach(function (r) {
      var p = r.key.slice(0, 2);
      if (!inReach.has(p) && !isReserved(p)) onlyUnknown.add(p);
    });
    return {
      freeHere: freeFirstBytes(blocked(classified, 1)),
      heldOnlyUnknown: onlyUnknown.size,
      freeNetwork: freeFirstBytes(all),
      freeTotal: SPACE[1] - reservedCount(1),
      reachCount: classified.reach.length,
      farCount: classified.far.length,
      unknownCount: classified.unknown.length,
    };
  }

  root.PrefixPlace = {
    KM_PER_DEGREE: KM_PER_DEGREE,
    REACH_MIN_KM: REACH_MIN_KM,
    REACH_MAX_KM: REACH_MAX_KM,
    DEFAULT_REACH_KM: DEFAULT_REACH_KM,
    siteReachKm: siteReachKm,
    defaultReachKm: defaultReachKm,
    roundCoord: roundCoord,
    hasPosition: hasPosition,
    parseState: parseState,
    serializeState: serializeState,
    withParams: withParams,
    twoHopNeighbours: twoHopNeighbours,
    classify: classify,
    holders: holders,
    blocked: blocked,
    verdict: verdict,
    distanceText: distanceText,
    smallerReachHelps: smallerReachHelps,
    availableCount: availableCount,
    generate: generate,
    firstByteShare: firstByteShare,
    allInReach: allInReach,
    bestShare: bestShare,
    keepable: keepable,
    freeFirstBytes: freeFirstBytes,
    summary: summary,
  };
})(typeof window !== 'undefined' ? window : globalThis);
