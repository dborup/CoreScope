package main

import (
	"container/list"
	"sync"
	"time"
)

// The per-node result cache of the My Mesh summary (#1303 M1, plan: "the
// cache goes in if the warm 200-node p50 is over 30 ms"; it was 98 ms worst
// and 36 ms mixed on an M4, 787/349 ms on the review machine).
//
// What is cached: one node's nodeHealthCoreLocked walk, which is the whole
// cost of the pass. It is split into
//   - the parts that do not depend on the clock: stats (except
//     packetsToday), lastHeard and lastAdvert, the Heard By lists (canRelay
//     is applied per request, from the request's own DB read), avgSnr and
//     avgHops;
//   - a compact timeline: first_seen of each transmission (string and
//     parsed) and each direct SNR sample with its transmission and observer
//     row.
//
// The rolling windows (activity24h, packetsToday, days7) are rebuilt from
// the timeline on every request, by the same bucketing code as the walk
// (NodeActivity24h.addParsed, myMeshDays7Acc.addParsed). So a hit answers
// exactly what an uncached pass answers at the same instant: no clock
// quantisation, no "current hour" in the key.
//
// Invalidation is per node and exact (surgical): the key is a fingerprint
// of every input of the node's walk, read under the read lock:
//   - the node's byNode slice and its relay candidates (forEachRelayCandidate:
//     byPathHop full key, unique raw prefixes): each transmission's id, its
//     observation count and length, and its route state. An append, an
//     eviction, a new or dropped observation and a route_mask merge all
//     change it;
//   - what the walk reads from the prefix map: the node's relayKeyMatcher
//     (whether each raw prefix is unique to it, and whether it is a
//     listener). A new node can make a prefix ambiguous. The matcher is a
//     value, so a prefix map rebuilt with the same content (every 30 s, in
//     getCachedNodesAndPMOK) keeps every entry; a pointer key would drop
//     the whole cache at each rebuild (review round 2, finding 1);
//   - the node's last-known advert;
//   - txRewriteGen, bumped by the content-hash migration, the one writer
//     that rewrites first_seen and observations in place.
//
// Computing the fingerprint is O(the node's transmissions + relay
// candidates) of integer work, against the walk's parsing and matching.
//
// Bound: at most myMeshCoreCacheMax entries (4 x the default maxMyNodes, as
// the plan says) and myMeshCoreCacheRecords timeline records in total, least
// recently used evicted first. A timeline keeps only what a window can still
// reach (myMeshTimelineReach), so a node's record count is its last 8 days.
const (
	myMeshCoreCacheMax     = 800
	myMeshCoreCacheRecords = 1 << 20 // ~32 MB at 32 B per record
	myMeshTimelineReach    = 8 * 24 * time.Hour
)

// myMeshFingerprint is the cache key of one node (see above).
type myMeshFingerprint struct {
	m          relayKeyMatcher // never the *prefixMap pointer (see above)
	lastAdvert string
	rewriteGen uint64
	own        uint64 // fold of byNode[key]
	ownLen     int
	relay      uint64 // fold of the relay candidates
	relayLen   int
}

// myMeshFold mixes v into h, FNV-1a style over 64-bit words. The
// fingerprint is compared for equality only.
func myMeshFold(h, v uint64) uint64 {
	h ^= v
	h *= 1099511628211
	return h
}

func myMeshFoldTx(h uint64, tx *StoreTx) uint64 {
	h = myMeshFold(h, uint64(tx.ID))
	h = myMeshFold(h, uint64(len(tx.Observations))<<32|uint64(uint32(tx.ObservationCount)))
	route := uint64(tx.routeMask)
	if tx.routeMaskKnown {
		route |= 1 << 8
	}
	if tx.RouteType != nil {
		route |= 1<<9 | uint64(uint32(*tx.RouteType))<<10
	}
	return myMeshFold(h, route)
}

// myMeshFingerprintLocked reads key's fingerprint. Caller holds s.mu.
func (s *PacketStore) myMeshFingerprintLocked(key string, pm *prefixMap, lastKnown map[string]LastKnownAdvert) myMeshFingerprint {
	fp := myMeshFingerprint{m: newRelayKeyMatcher(key, pm), lastAdvert: lastKnown[key].LastAdvert, rewriteGen: s.txRewriteGen, own: 14695981039346656037, relay: 14695981039346656037}
	for _, tx := range s.byNode[key] {
		fp.ownLen++
		if tx != nil {
			fp.own = myMeshFoldTx(fp.own, tx)
		}
	}
	if fp.m.possible() {
		forEachRelayCandidate(s.byPathHop, s.byNode, fp.m, func(tx *StoreTx, _ bool) {
			fp.relayLen++
			fp.relay = myMeshFoldTx(fp.relay, tx)
		})
	}
	return fp
}

// myMeshTxTime is one transmission of the timeline: first_seen as stored
// (the string pre-filters compare it) and parsed (ok false: unparseable).
type myMeshTxTime struct {
	firstSeen string
	when      int64 // UnixNano
	ok        bool
}

// myMeshSnrSample is one direct SNR (Heard By's rule) of timeline entry tx,
// by the observer of Heard By row row.
type myMeshSnrSample struct {
	tx  int32
	row int32
	snr float64
}

// myMeshCoreEntry is one node's cached walk. Immutable once built: requests
// share it and copy what they change.
type myMeshCoreEntry struct {
	key        string
	fp         myMeshFingerprint
	hasPackets bool
	stats      NodeHealthStats // PacketsToday is rebuilt per request
	direct     []HeardDirectObserver
	relay      []HeardRelayObserver
	txs        []myMeshTxTime
	snr        []myMeshSnrSample
	rows       [][2]string // Heard By row -> {id, name}, for the SNR samples
}

func (e *myMeshCoreEntry) records() int { return len(e.txs) + len(e.snr) }

// myMeshCoreCache is the bounded LRU of myMeshCoreEntry, keyed by node.
// Its lock nests inside s.mu (get runs under the read lock); it never takes
// s.mu itself.
type myMeshCoreCache struct {
	mu      sync.Mutex
	entries map[string]*list.Element // value: *myMeshCoreEntry
	lru     list.List                // front: most recently used
	records int
	// hits and misses are for tests and the benchmark.
	hits, misses int64
}

// get returns key's entry when its fingerprint still matches.
func (c *myMeshCoreCache) get(key string, fp myMeshFingerprint) *myMeshCoreEntry {
	c.mu.Lock()
	defer c.mu.Unlock()
	el, ok := c.entries[key]
	if !ok {
		c.misses++
		return nil
	}
	e := el.Value.(*myMeshCoreEntry)
	if e.fp != fp {
		c.removeLocked(el)
		c.misses++
		return nil
	}
	c.lru.MoveToFront(el)
	c.hits++
	return e
}

// put stores e, evicting the least recently used entries over either bound.
// An entry larger than the record budget is not stored.
func (c *myMeshCoreCache) put(e *myMeshCoreEntry) {
	if e.records() > myMeshCoreCacheRecords {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.entries == nil {
		c.entries = make(map[string]*list.Element)
	}
	if el, ok := c.entries[e.key]; ok {
		c.removeLocked(el)
	}
	c.entries[e.key] = c.lru.PushFront(e)
	c.records += e.records()
	for len(c.entries) > myMeshCoreCacheMax || c.records > myMeshCoreCacheRecords {
		c.removeLocked(c.lru.Back())
	}
}

func (c *myMeshCoreCache) removeLocked(el *list.Element) {
	e := el.Value.(*myMeshCoreEntry)
	c.lru.Remove(el)
	delete(c.entries, e.key)
	c.records -= e.records()
}

func (c *myMeshCoreCache) stats() (entries, records int, hits, misses int64) {
	c.mu.Lock()
	defer c.mu.Unlock()
	return len(c.entries), c.records, c.hits, c.misses
}

// reset empties the cache (benchmarks: the uncached pass).
func (c *myMeshCoreCache) reset() {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.entries = nil
	c.lru.Init()
	c.records = 0
}

// buildMyMeshCoreLocked walks key once (nodeHealthCoreLocked, shared with
// GetNodeHealth) and records the timeline. canRelay is not applied here: it
// is per request. Caller holds s.mu.
func (s *PacketStore) buildMyMeshCoreLocked(key string, fp myMeshFingerprint, now time.Time, pm *prefixMap, heard *heardByAccumulator,
	lastKnown map[string]LastKnownAdvert, relaySeen map[int]struct{}) *myMeshCoreEntry {
	e := &myMeshCoreEntry{key: key, fp: fp, hasPackets: len(s.byNode[key]) > 0}
	reach := now.UTC().Add(-myMeshTimelineReach)
	reachSecond := reach.Format(nodeActivitySecondLayout)
	cur := int32(-1)
	visit := func(tx *StoreTx) {
		cur = -1
		if tx == nil {
			return
		}
		when, err := time.Parse(time.RFC3339Nano, tx.FirstSeen)
		// Exact: what is dropped here fails every window's string
		// pre-filter and time bound for any later now (see
		// myMeshTimelineReach), and packetsToday's compare as well.
		if err == nil && when.Before(reach) && tx.FirstSeen < reachSecond {
			return
		}
		cur = int32(len(e.txs))
		e.txs = append(e.txs, myMeshTxTime{firstSeen: tx.FirstSeen, when: when.UnixNano(), ok: err == nil})
	}
	maxRow := int32(-1)
	heard.onDirectSNR = func(row int, snr float64) {
		if cur < 0 {
			return
		}
		e.snr = append(e.snr, myMeshSnrSample{tx: cur, row: int32(row), snr: snr})
		maxRow = max(maxRow, int32(row))
	}
	core := s.nodeHealthCoreLocked(key, key, now, pm, heard, lastKnown, relaySeen, nil, visit)
	heard.onDirectSNR = nil
	e.stats, e.direct, e.relay = core.stats, core.direct, core.relay
	e.rows = make([][2]string, maxRow+1)
	for i := range e.rows {
		e.rows[i][0], e.rows[i][1] = heard.rowIdentity(i)
	}
	return e
}

// windows rebuilds the clock-dependent parts for now: activity24h,
// packetsToday and days7, coverage being nodeActivityCoverageStartLocked's.
func (e *myMeshCoreEntry) windows(now, coverage time.Time) (NodeActivity24h, int, myMeshDays7Acc) {
	activity := newNodeActivity24h(now, coverage)
	days := newMyMeshDays7(now, coverage)
	todayStart := now.UTC().Truncate(24 * time.Hour).Format(time.RFC3339)
	packetsToday := 0
	dayOf := make([]int8, len(e.txs))
	for i := range e.txs {
		t := &e.txs[i]
		when := time.Unix(0, t.when).UTC()
		if t.firstSeen > todayStart {
			packetsToday++
		}
		activity.addParsed(t.firstSeen, when, t.ok)
		days.addParsed(t.firstSeen, when, t.ok)
		dayOf[i] = int8(days.cur)
	}
	for _, sm := range e.snr {
		if d := dayOf[sm.tx]; d >= 0 {
			days.addSNRAt(int(sm.row), int(d), sm.snr)
		}
	}
	for i := range days.snr {
		days.snr[i].id, days.snr[i].name = e.rows[i][0], e.rows[i][1]
	}
	return activity, packetsToday, days
}

// withCanRelay copies the Heard By lists with the request's relay badges.
func withCanRelay(direct []HeardDirectObserver, relay []HeardRelayObserver, canRelay func(id string) *bool) ([]HeardDirectObserver, []HeardRelayObserver) {
	d := append([]HeardDirectObserver(nil), direct...)
	r := append([]HeardRelayObserver(nil), relay...)
	if canRelay != nil {
		for i := range d {
			d[i].CanRelay = canRelay(d[i].ObserverID)
		}
		for i := range r {
			r[i].CanRelay = canRelay(r[i].ObserverID)
		}
	}
	return d, r
}
