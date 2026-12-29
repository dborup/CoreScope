package main

import (
	"bytes"
	"context"
	"encoding/binary"
	"log"
	"math"
	"math/bits"
	"net/http"
	"slices"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// Long hops and tropospheric openings (#1111 M1).
//
// The regular distance analytics drop every hop over 300 km
// (computeDistancesForTx) and bridge unresolved hops. This detector is a
// separate, stricter classifier that keeps the long hops instead, with the
// rules of the plan as amended by the owner decision of 2026-12-03:
//
//   - flood only: the observation's own frame route (wireRoute, #76) when it
//     was stored, else the transmission's route type; TRANSPORT_FLOOD (0) or
//     FLOOD (1), firmware Packet.h;
//   - adjacent path hops only, plus last hop -> observer (the observer's own
//     node position); an unresolved hop breaks the chain (no gap bridging);
//   - a hop prefix of at least 2 bytes (4 hex characters);
//   - each end resolves UNIQUELY against all active and inactive keys of any
//     role with or without a position, every observer id, both blacklists
//     and the hidden-identity snapshot (#1023). The one match must be a
//     positioned repeater or room, at most 60 days old if inactive;
//   - an edge is long at >= propLongHopKm and dropped above propMaxKm.
//
// Classification runs at ingest, inside the store's existing write lock
// (bulk loads per transmission, live polls per observation), and in the
// history walk after a restart (propagation_history.go, #1258: the window's
// days from the DB, without s.mu), never per request. Paths are walked in place (propHopIter: no encoding/json, no
// allocation) and prefixes are packed into a uint64 for the lookup. The
// state is bounded: propEdgeCap edges with batch LRU by lastSeen, a ring of
// propRingHours hourly buckets (32 days: the longest window, #1258), at
// most propNodeCap short-neighbour node rows of at most propNbrCap named
// neighbours each (16-day rings: only the judged 14 days are read), and
// propTxMarkCap per-transmission dedup entries.
//
// GET /api/analytics/propagation copies that state under propagationIndex.mu
// only (no s.mu, no SQL): the hour ring and a fixed-size value per edge last
// seen in the window, O(edges) with no per-hour work (snapshot). Ingest
// takes prop.mu while it holds s.mu, so everything else runs after the lock
// is released (propBuild): the per-edge hour walk, the isolation tests, the
// hidden check, the endpoint lookups, sorting and JSON.
//
// #1225 M1 judges the suspect rule per node (propJudge, in propBuild after
// the lock): a neighbour row names who the relay neighbours were, so a
// neighbour that hears the same far cluster in the same hour (it travels
// with the node) does not vouch, and isolated hours add up across all of a
// node's long edges. The request copies the non-observer ends' rows into
// buffers sized before the read lock; the judgement works on bit sets of
// the 14 days, so its cost does not grow with the hours.
//
// M2a adds, all in propBuild after the lock: the per-hour hub-collapsed
// edge count (hubEdges, lifted), openings[] (runs of lifted hours, gaps of
// at most propOpeningGapHours merged), a from/to range instead of hours,
// and indexFrom (the one ingest-side addition: a min-hour compare per
// classified transmission). O(edge-hours in the window).
//
// Memory with every cap filled (5,000 edges with SNR histograms, 5,000
// short-neighbour rows of 16 neighbours, 2,048 per-tx marks) is about
// 10.3 MiB (8.2 MiB of it the rows; the 32-day edge ring added 235 KiB to
// the 14-day one, #1258), plus about 0.36 MiB for the resolver at 1,695
// nodes (BenchmarkPropagation_1111_MemoryAtCap, _ResolverMemory).

const (
	propLongHopKm      = 150.0
	propMaxKm          = 700.0
	propShortNbrKm     = 100.0 // a "neighbour" for the suspect rule
	propEdgeCap        = 5000
	propEdgeEvictBatch = propEdgeCap / 10
	propRingHours      = 768  // 32 days: the longest window (propMaxWindowDays) plus the current day, in whole words (#1258)
	propNbrRingHours   = 384  // 16 days: a neighbour row is read for the 14 judged days only, plus the current one
	propNodeCap        = 5000 // short-neighbour rows (~3x today's node count)
	propNbrCap         = 16   // neighbours kept per row, least recently heard dropped (#1225)
	propTxMarkCap      = 2048 // per-tx dedup entries; a miss is recomputed

	// Persistent edge (owner decision 1): seen on >= 7 of the last 14 UTC
	// days, today included.
	propPersistMinDays    = 7
	propPersistWindowDays = 14
	// Suspect edge (owner decision 3, judged per node since #1225): an
	// endpoint isolated in >= 4 of its long-edge hours and in >= 80 % of
	// them, where a neighbour under propShortNbrKm that itself has a long
	// edge that hour to near the endpoint's far partners does not count
	// (it travels with the endpoint). Listed, not excluded.
	propSuspectMinHours = 4
	propSuspectShareNum = 4 // 4/5 = 80 %
	propSuspectShareDen = 5

	propDefaultHours = 168
	// The longest window the API serves follows retention.packetDays
	// (propWindowDays): at least the 14 judged days, at most
	// propMaxWindowDays (#1258).
	propMaxWindowDays = 31
	propMaxHours      = propMaxWindowDays * 24
	propListLimit     = 50

	propSNRMin  = -24 // 1 dB bins, -24..+23 dB
	propSNRBins = 48

	// "Lifted conditions now" (owner decision 2): the badge (M3,
	// propagation_now.go) and the tab's lifted hours (M2a) share these
	// thresholds. The badge's X leaves out transmissions over persistent
	// or hidden edges only; the tab's uniquePackets counts them (M1).
	propLiftedWindowMinutes = 60
	propLiftedMinPackets    = 10 // X
	propLiftedMinHubEdges   = 5  // Yh, after the hub collapse
	propLiftedHubDrop       = 2  // edges touching the top-2 degree nodes are dropped

	// Opening periods (#1111 M2a): runs of lifted hours, with gaps of at
	// most this many unlifted hours merged.
	propOpeningGapHours = 2
)

// propRingWords is the word array of a presence ring: an edge's
// (propRingHours, every hour of the longest window) or a neighbour row's
// (propNbrRingHours, the judged days only).
type propRingWords interface {
	[propRingHours / 64]uint64 | [propNbrRingHours / 64]uint64
}

// propRing is an hour presence ring of n = 64*len(w) hours: bit h%n is
// hour h, valid for hours in (last-n, last]. Hours are UTC hours since the
// Unix epoch.
type propRing[W propRingWords] struct {
	w    W
	last int32
}

// propHourBits is an edge's ring, propNbrHours a neighbour row's (#1258:
// the rows keep 16 days, so the 32-day edge ring does not double them).
type (
	propHourBits = propRing[[propRingHours / 64]uint64]
	propNbrHours = propRing[[propNbrRingHours / 64]uint64]
)

// hours is the ring's length.
func (b *propRing[W]) hours() int32 { return int32(len(b.w)) * 64 }

// set marks hour h and reports whether the bit was newly set. An hour older
// than the ring holds is ignored.
func (b *propRing[W]) set(h int32) bool {
	n := b.hours()
	switch {
	case b.last == 0:
		b.last = h
	case h > b.last:
		if h-b.last >= n {
			var z W
			b.w = z
		} else {
			for x := b.last + 1; x <= h; x++ {
				i := uint32(x) % uint32(n)
				b.w[i/64] &^= 1 << (i % 64)
			}
		}
		b.last = h
	case h <= b.last-n:
		return false
	}
	i := uint32(h) % uint32(n)
	if b.w[i/64]&(1<<(i%64)) != 0 {
		return false
	}
	b.w[i/64] |= 1 << (i % 64)
	return true
}

// each calls fn for every set hour in [from, to], oldest first, a word at
// a time: one division per word, and only set hours cost a call.
func (b *propRing[W]) each(from, to int32, fn func(h int32)) {
	if b.last == 0 {
		return
	}
	n := b.hours()
	if to > b.last {
		to = b.last
	}
	if lo := b.last - n + 1; from < lo {
		from = lo
	}
	for h := from; h <= to; {
		i := uint32(h) % uint32(n) // n is a multiple of 64: a word never wraps
		w := b.w[i/64] >> (i % 64)
		k := int32(64 - i%64)
		if rem := to - h + 1; rem < k {
			w &= 1<<uint(rem) - 1
			k = rem
		}
		for w != 0 {
			fn(h + int32(bits.TrailingZeros64(w)))
			w &= w - 1
		}
		h += k
	}
}

// anyIn reports whether a set hour lies in [from, to], a word at a time.
func (b *propRing[W]) anyIn(from, to int32) bool {
	if b.last == 0 {
		return false
	}
	n := b.hours()
	if to > b.last {
		to = b.last
	}
	if lo := b.last - n + 1; from < lo {
		from = lo
	}
	for h := from; h <= to; {
		i := uint32(h) % uint32(n) // n is a multiple of 64: a word never wraps
		w := b.w[i/64] >> (i % 64)
		n := int32(64 - i%64)
		if rem := to - h + 1; rem < n {
			w &= 1<<uint(rem) - 1
			n = rem
		}
		if w != 0 {
			return true
		}
		h += n
	}
	return false
}

// propNodeKey is a public key's 32 raw bytes: a map key without a pointer
// (nothing for the GC to scan) that keeps no node-snapshot string alive.
type propNodeKey [32]byte

type propEdgeKey struct{ a, b propNodeKey } // a < b

type propEdge struct {
	// km is the distance at the first sighting. A request measures it
	// from the positions it shows instead (#1456).
	km          float32
	obsSide     uint8 // bit 0: a was the observer end, bit 1: b
	packets     uint32
	first, last int64 // unix seconds of the transmissions' first_seen
	hours       propHourBits
	snrN        uint32
	snr         *[propSNRBins]uint16 // nil until the first SNR sample (most edges have none)
}

type propBucket struct {
	hour    int32
	packets uint32
}

// propagationIndex is the detector's state. mu nests inside s.mu at ingest;
// requests take mu alone.
type propagationIndex struct {
	inactiveMu        sync.Mutex // serializes refreshes only, never held with mu
	inactive          atomic.Pointer[propInactiveSnapshot]
	inactiveRetryAt   time.Time // under inactiveMu
	inactiveBackoff   time.Duration
	inactiveTableSeen bool // under inactiveMu

	mu      sync.RWMutex
	gap     propObservationGap // permanently skipped live/load observations; under mu
	r       *propResolver
	recent  *propResolver // the resolver of recent traffic (relayResolver, #1811)
	edges   map[propEdgeKey]*propEdge
	ring    [propRingHours]propBucket
	short   map[propNodeKey]*propNbrRow // node -> its relay neighbours < propShortNbrKm, by hour
	marks   map[int][]propEdgeKey       // tx ID -> long edges already counted for it
	pairs   []propPair                  // scratch
	pairs2  []propPair                  // scratch (rebuild)
	resBuf  []int32                     // scratch: resolved hops of one path
	txEdges []propEdgeKey               // scratch (bulk)
	nbrN    int                         // neighbour entries over all short rows (bounds a request's copy)
	// snapRows, snapNbrs are the rows and neighbours the last snapshot
	// copied: they size the next one's buffers (#1228 re-review finding 3).
	snapRows, snapNbrs atomic.Int64
	evicted            uint64 // edges dropped by the LRU cap
	minHour            int32  // oldest hour of any transmission classified, 0 = none (indexFrom, #1111 M2a)
	// gen counts the changes the suspect rule can see: a new or evicted
	// edge, a new hour or observer end on one, a new or evicted neighbour
	// row, neighbour or neighbour hour, a new resolver. Bumped under mu;
	// a snapshot carries it (#1228 round 3).
	gen uint64
	// judged is the suspect rule's verdicts of the last generation judged;
	// judgeSlot (one token) lets one request at a time compute them, and a
	// request waiting for it gives up when its context ends (serve).
	judged    atomic.Pointer[propJudged]
	judgeSlot chan struct{}
	judgeRuns atomic.Int64 // propJudge runs (tests, benches)
	// observers is every observer id the index was told of: the store's
	// (byObserver, merged when byObserverGen changes) and the history walk's
	// rows (#1258). The resolver knows all of them, so the store and the
	// walk resolve alike. At most one entry per row of the observers table.
	observers   map[string]struct{}
	storeObsGen uint64 // s.byObserverGen when byObserver was last merged
	hist        propHistory
	refs        []propObsRef // scratch (addTxAfter)
	// now is the "lifted conditions now" ring, fed by live polls only
	// (#1111 M3); nowCache its single-key answer cache (own lock).
	now      propNowRing
	nowCache propNowCache
}

func newPropagationIndex() *propagationIndex {
	return &propagationIndex{
		edges:     make(map[propEdgeKey]*propEdge, 256),
		short:     make(map[propNodeKey]*propNbrRow, 256),
		marks:     make(map[int][]propEdgeKey, 256),
		observers: make(map[string]struct{}, 64),
		// Not a generation the store has: the first hook merges whatever
		// byObserver holds, also when a test filled it directly.
		storeObsGen: ^uint64(0),

		judgeSlot: make(chan struct{}, 1),
	}
}

// ---- resolver ----

// propResolver resolves hop prefixes against every known key. uniq maps a
// packed 4/6/8-hex prefix to the index of its only key's node, -1 when two
// or more keys share it, -2 when its only key is not a node row.
type propResolver struct {
	nodes []nodeInfo
	pks   []string      // lower-case public key per node
	raw   []propNodeKey // its 32 bytes; rawOK false when it is not 64 hex
	rawOK []bool
	uniq  map[uint64]int32
	byPk  map[string]int32      // lower-case pk -> node index
	byRaw map[propNodeKey]int32 // raw key -> node index
	obs   map[string]int32      // observer id as stored -> positioned node index, -1 none

	// what the resolver was built from
	inactive   *propInactiveSnapshot
	nextChange time.Time // first instant a retained endpoint enters or leaves the window
	first      *nodeInfo
	nNodes     int
	nObs       int
	hidEpoch   uint64
	hidKeys    int
	vis        visibilityGen
	hasConfig  bool
	cutoff     time.Time // see propResolverYielding; zero: every key vetoes
}

// propHexKey packs a hex string of up to 16 characters (any case) into
// len<<56 | value without allocating; ok=false on a non-hex character.
func propHexKey(h string) (uint64, bool) {
	if len(h) == 0 || len(h) > 14 {
		return 0, false
	}
	var v uint64
	for i := 0; i < len(h); i++ {
		c := h[i]
		switch {
		case c >= '0' && c <= '9':
			c -= '0'
		case c >= 'a' && c <= 'f':
			c = c - 'a' + 10
		case c >= 'A' && c <= 'F':
			c = c - 'A' + 10
		default:
			return 0, false
		}
		v = v<<4 | uint64(c)
	}
	return uint64(len(h))<<56 | v, true
}

func newPropResolver(nodes []nodeInfo, observerIDs []string, extraKeys map[string]struct{}) *propResolver {
	return newPropResolverYielding(nodes, observerIDs, extraKeys, nil)
}

// newPropResolverYielding is newPropResolver where the keys in yield
// (lower-case) give way (#1811): a prefix one of them shares with any other
// key belongs to the other. Among themselves they collide as usual, and one
// alone on its prefix still names it.
func newPropResolverYielding(nodes []nodeInfo, observerIDs []string, extraKeys, yield map[string]struct{}) *propResolver {
	r := &propResolver{
		nodes: nodes,
		pks:   make([]string, len(nodes)),
		raw:   make([]propNodeKey, len(nodes)),
		rawOK: make([]bool, len(nodes)),
		uniq:  make(map[uint64]int32, len(nodes)*3+len(observerIDs)*3),
		byPk:  make(map[string]int32, len(nodes)),
		byRaw: make(map[propNodeKey]int32, len(nodes)),
		obs:   make(map[string]int32, len(observerIDs)),
	}
	if len(nodes) > 0 {
		r.first = &nodes[0]
	}
	r.nNodes = len(nodes)
	keys := make(map[string]struct{}, len(nodes)+len(observerIDs)+len(extraKeys))
	var yielded map[uint64]struct{} // prefixes held by a yielding key; nil in the first pass
	add := func(pk string, idx int32) {
		if _, dup := keys[pk]; dup {
			return
		}
		if yielded == nil {
			if _, y := yield[pk]; y {
				return // second pass
			}
		}
		keys[pk] = struct{}{}
		for l := 4; l <= 8 && l <= len(pk); l += 2 {
			p, ok := propHexKey(pk[:l])
			if !ok {
				return
			}
			_, taken := r.uniq[p]
			if yielded != nil {
				if _, y := yielded[p]; taken && !y {
					continue // another key's prefix: this one gives way
				}
				yielded[p] = struct{}{}
			}
			if taken {
				r.uniq[p] = -1
			} else {
				r.uniq[p] = idx
			}
		}
	}
	for i := range nodes {
		pk := strings.ToLower(nodes[i].PublicKey)
		r.pks[i] = pk
		if _, dup := r.byPk[pk]; !dup {
			r.byPk[pk] = int32(i)
			if k, ok := propRawKey(pk); ok {
				r.raw[i], r.rawOK[i] = k, true
				r.byRaw[k] = int32(i)
			}
		}
		add(pk, int32(i))
	}
	for _, id := range observerIDs {
		lk := strings.ToLower(id)
		if idx, ok := r.byPk[lk]; ok && nodes[idx].HasGPS && r.rawOK[idx] {
			r.obs[id] = idx
		} else {
			r.obs[id] = -1
		}
		if _, ok := r.byPk[lk]; !ok {
			add(lk, -2)
		}
	}
	for k := range extraKeys {
		lk := strings.ToLower(k)
		if _, ok := r.byPk[lk]; !ok {
			add(lk, -2)
		}
	}
	if len(yield) > 0 {
		yielded = make(map[uint64]struct{}, len(yield)*3)
		for lk := range yield {
			idx, ok := r.byPk[lk]
			if !ok {
				idx = -2
			}
			add(lk, idx)
		}
	}
	return r
}

// resolve returns the node index of hop, or -1: shorter than 2 bytes, not
// hex, unknown, ambiguous, not a node, not a repeater/room or no position.
func (r *propResolver) resolve(hop string) int32 {
	idx := r.resolveRelay(hop)
	if idx < 0 || !r.nodes[idx].HasGPS {
		return -1
	}
	return idx
}

// resolveRelay is resolve without the position requirement: the node index
// of the only repeater or room hop names, or -1 (#951 names relays that
// have no position).
func (r *propResolver) resolveRelay(hop string) int32 {
	if len(hop) < 4 {
		return -1
	}
	if len(hop) > 8 {
		hop = hop[:8]
	}
	k, ok := propHexKey(hop)
	if !ok {
		return -1
	}
	idx, ok := r.uniq[k]
	if !ok || idx < 0 {
		return -1
	}
	if !canAppearInPath(r.nodes[idx].Role) || !r.rawOK[idx] {
		return -1
	}
	return idx
}

// propRawKey decodes a 64-hex public key.
func propRawKey(pk string) (propNodeKey, bool) {
	var k propNodeKey
	if len(pk) != 64 {
		return k, false
	}
	for i := 0; i < 32; i++ {
		hi, ok1 := propHexNibble(pk[2*i])
		lo, ok2 := propHexNibble(pk[2*i+1])
		if !ok1 || !ok2 {
			return k, false
		}
		k[i] = hi<<4 | lo
	}
	return k, true
}

func propHexNibble(c byte) (byte, bool) {
	switch {
	case c >= '0' && c <= '9':
		return c - '0', true
	case c >= 'a' && c <= 'f':
		return c - 'a' + 10, true
	case c >= 'A' && c <= 'F':
		return c - 'A' + 10, true
	}
	return 0, false
}

// propResolverLocked returns the resolver for nodes, with the store's
// observers merged into the index's. Caller holds s.mu (it reads
// byObserver) and prop.mu.
func (s *PacketStore) propResolverLocked(nodes []nodeInfo) *propResolver {
	ix := s.prop
	// A generation, not len(byObserver): an observer that replaces an
	// evicted one keeps the length (review F1).
	if g := s.byObserverGen; g != ix.storeObsGen {
		ix.storeObsGen = g
		for id := range s.byObserver {
			ix.addObserver(id)
		}
	}
	return s.propResolverFor(nodes)
}

func (ix *propagationIndex) addObserver(id string) {
	if id != "" {
		ix.observers[id] = struct{}{}
	}
}

// propResolverFor returns the resolver for nodes and every observer the
// index knows, rebuilt when the node snapshot, the observer set, the
// hidden-identity snapshot or the config visibility changed. nil without a
// node snapshot. Caller holds prop.mu; it does not need s.mu (the history
// walk calls it without).
func (s *PacketStore) propResolverFor(nodes []nodeInfo) *propResolver {
	return s.propResolverYielding(nodes, time.Time{})
}

// propResolverYielding is propResolverFor for recent traffic (#1811): with
// a cutoff (propYieldCutoff) the archived nodes that cannot have relayed it
// give way to a key that shares their prefix. The index keeps every veto:
// its history reaches back to when those nodes were heard. Each kind has
// its own cache slot. Same locks as propResolverFor.
func (s *PacketStore) propResolverYielding(nodes []nodeInfo, cutoff time.Time) *propResolver {
	ix := s.prop
	slot := &ix.r
	if !cutoff.IsZero() {
		slot = &ix.recent
	}
	inactive := ix.inactive.Load()
	// A missing table publishes an empty snapshot. Failed cold reads of
	// either roster cannot prove prefix uniqueness.
	if s.db != nil && s.db.conn != nil && (nodes == nil || !s.propInactiveUsable(inactive)) {
		return nil
	}
	if ix.gap.skipped != 0 {
		ix.gap.recover(time.Now())
	}
	now := s.propNow()
	// A complete, empty roster produces an empty resolver. Only failures return nil.
	var first *nodeInfo
	if len(nodes) > 0 {
		first = &nodes[0]
	}
	var hidEpoch uint64
	hidKeys := 0
	var hidPK map[string]struct{}
	if snap := s.hiddenSnap.Load(); snap != nil {
		hidEpoch, hidKeys, hidPK = snap.epoch, len(snap.pk), snap.pk
	}
	var vis visibilityGen
	if s.config != nil {
		vis = currentVisibilityGen(s.config)
	}
	if r := *slot; r != nil && r.cutoff.Equal(cutoff) && r.first == first && r.nNodes == len(nodes) && r.inactive == inactive && r.nObs == len(ix.observers) &&
		(r.nextChange.IsZero() || now.Before(r.nextChange)) &&
		r.hidEpoch == hidEpoch && r.hidKeys == hidKeys && r.vis == vis && r.hasConfig == (s.config != nil) {
		return r
	}
	ids := make([]string, 0, len(ix.observers))
	for id := range ix.observers {
		ids = append(ids, id)
	}
	extra := make(map[string]struct{}, len(hidPK))
	for k := range hidPK {
		extra[k] = struct{}{}
	}
	if s.config != nil {
		hiddenConfigKeys(s.config, extra)
	}
	combined, yield, nextChange := inactive.merge(nodes, extra, now, cutoff)
	r := newPropResolverYielding(combined, ids, extra, yield)
	r.nextChange, r.cutoff = nextChange, cutoff
	r.first, r.nNodes, r.inactive = first, len(nodes), inactive
	r.nObs, r.hidEpoch, r.hidKeys, r.vis, r.hasConfig = len(ix.observers), hidEpoch, hidKeys, vis, s.config != nil
	*slot = r
	if slot == &ix.r {
		ix.gen++ // positions and identities may have changed
	}
	return r
}

// ---- path walking ----

// propHopIter walks a path_json array of strings in place: no
// encoding/json, no allocation. ok() is false once the input was not a
// plain array of strings without escapes.
type propHopIter struct {
	s    string
	i    int
	bad  bool
	done bool
}

func newPropHopIter(s string) propHopIter {
	it := propHopIter{s: s}
	it.skipWS()
	if it.i >= len(s) || s[it.i] != '[' {
		it.bad = len(strings.TrimSpace(s)) != 0
		it.done = true
		return it
	}
	it.i++
	return it
}

func (it *propHopIter) skipWS() {
	for it.i < len(it.s) {
		switch it.s[it.i] {
		case ' ', '\t', '\n', '\r':
			it.i++
		default:
			return
		}
	}
}

// next returns the next hop; more=false at the end or on bad input.
func (it *propHopIter) next() (hop string, more bool) {
	if it.bad || it.done {
		return "", false
	}
	it.skipWS()
	if it.i < len(it.s) && it.s[it.i] == ',' {
		it.i++
		it.skipWS()
	}
	if it.i >= len(it.s) {
		it.bad = true
		return "", false
	}
	if it.s[it.i] == ']' {
		it.done = true
		return "", false
	}
	if it.s[it.i] != '"' {
		it.bad = true
		return "", false
	}
	start := it.i + 1
	for j := start; j < len(it.s); j++ {
		switch it.s[j] {
		case '\\':
			it.bad = true
			return "", false
		case '"':
			it.i = j + 1
			return it.s[start:j], true
		}
	}
	it.bad = true
	return "", false
}

// ---- time ----

// propParseUnix parses "YYYY-MM-DDTHH:MM:SS[.fff][Z]" (or a space instead
// of T) as UTC without allocating; other forms go through time.Parse.
func propParseUnix(s string) (int64, bool) {
	if len(s) >= 19 && s[4] == '-' && s[7] == '-' && (s[10] == 'T' || s[10] == ' ') && s[13] == ':' && s[16] == ':' {
		rest := s[19:]
		if len(rest) > 0 && rest[0] == '.' {
			j := 1
			for j < len(rest) && rest[j] >= '0' && rest[j] <= '9' {
				j++
			}
			rest = rest[j:]
		}
		if rest == "" || rest == "Z" {
			y, ok1 := propAtoi(s[0:4])
			mo, ok2 := propAtoi(s[5:7])
			d, ok3 := propAtoi(s[8:10])
			hh, ok4 := propAtoi(s[11:13])
			mm, ok5 := propAtoi(s[14:16])
			ss, ok6 := propAtoi(s[17:19])
			if ok1 && ok2 && ok3 && ok4 && ok5 && ok6 && mo >= 1 && mo <= 12 && d >= 1 && d <= 31 && hh < 24 && mm < 60 && ss < 61 {
				return propDaysFromCivil(y, mo, d)*86400 + int64(hh*3600+mm*60+ss), true
			}
			return 0, false
		}
	}
	t, err := time.Parse(time.RFC3339Nano, s)
	if err != nil {
		return 0, false
	}
	return t.Unix(), true
}

func propAtoi(s string) (int, bool) {
	n := 0
	for i := 0; i < len(s); i++ {
		c := s[i]
		if c < '0' || c > '9' {
			return 0, false
		}
		n = n*10 + int(c-'0')
	}
	return n, true
}

// propDaysFromCivil is days since 1970-01-01 (H. Hinnant's algorithm).
func propDaysFromCivil(y, m, d int) int64 {
	if m <= 2 {
		y--
	}
	era := y / 400
	yoe := y - era*400
	mp := (m + 9) % 12
	doy := (153*mp+2)/5 + d - 1
	doe := yoe*365 + yoe/4 - yoe/100 + doy
	return int64(era*146097 + doe - 719468)
}

// ---- classification ----

// propPair is one adjacent pair of one observation.
type propPair struct {
	a, b    int32 // node indices
	km      float64
	obsEdge bool // b is the observer
	snr     float64
	hasSNR  bool
}

func propIsFlood(tx *StoreTx, o *StoreObs) bool {
	if o.wireRoute != 0 {
		rt := int(o.wireRoute) - 1
		return rt == RouteTransportFlood || rt == RouteFlood
	}
	return tx.RouteType != nil && (*tx.RouteType == RouteTransportFlood || *tx.RouteType == RouteFlood)
}

// classifyObs appends o's adjacent resolved pairs (any distance up to
// propMaxKm) to dst.
func (ix *propagationIndex) classifyObs(r *propResolver, tx *StoreTx, o *StoreObs, dst []propPair) []propPair {
	if o == nil || !propIsFlood(tx, o) || len(o.PathJSON) < 2 {
		return dst
	}
	res := ix.resBuf[:0]
	it := newPropHopIter(o.PathJSON)
	for {
		h, more := it.next()
		if !more {
			break
		}
		res = append(res, r.resolve(h))
	}
	ix.resBuf = res[:0]
	if it.bad || len(res) == 0 {
		return dst
	}
	for i := 1; i < len(res); i++ {
		a, b := res[i-1], res[i]
		if a < 0 || b < 0 || a == b {
			continue
		}
		dst = ix.appendPair(r, dst, a, b, false, o)
	}
	if last := res[len(res)-1]; last >= 0 {
		if oi, ok := r.obs[o.ObserverID]; ok && oi >= 0 && oi != last {
			dst = ix.appendPair(r, dst, last, oi, true, o)
		}
	}
	return dst
}

func (ix *propagationIndex) appendPair(r *propResolver, dst []propPair, a, b int32, obsEdge bool, o *StoreObs) []propPair {
	na, nb := &r.nodes[a], &r.nodes[b]
	km := haversineKm(na.Lat, na.Lon, nb.Lat, nb.Lon)
	if km > propMaxKm {
		return dst
	}
	p := propPair{a: a, b: b, km: km, obsEdge: obsEdge}
	if obsEdge && o.SNR != nil {
		p.snr, p.hasSNR = *o.SNR, true
	}
	return append(dst, p)
}

func (r *propResolver) edgeKey(a, b int32) (propEdgeKey, bool) {
	pa, pb := r.raw[a], r.raw[b]
	if string(pa[:]) < string(pb[:]) {
		return propEdgeKey{pa, pb}, false
	}
	return propEdgeKey{pb, pa}, true
}

func propHasKey(list []propEdgeKey, k propEdgeKey) bool { return propKeyIndex(list, k) >= 0 }

// propKeyIndex is k's index in list, -1 if it is not there.
func propKeyIndex(list []propEdgeKey, k propEdgeKey) int {
	for i, x := range list {
		if x == k {
			return i
		}
	}
	return -1
}

// applyPairs folds one observation's pairs into the index. txEdges holds
// the long edges already counted for this transmission; a new one is
// appended and counted. Returns the updated list.
//
// revive is how many of txEdges' first keys were counted already: one of
// them whose edge has no packets (the LRU dropped it) gets its packet back.
// The others are counted by someone else later (the history walk, #1258
// review round 1).
func (ix *propagationIndex) applyPairs(r *propResolver, pairs []propPair, hour int32, ts int64, txEdges []propEdgeKey, revive int) []propEdgeKey {
	for _, p := range pairs {
		if propNear(p.km) {
			if !p.obsEdge {
				ix.markShort(r.raw[p.a], r.raw[p.b], hour)
				ix.markShort(r.raw[p.b], r.raw[p.a], hour)
			}
			continue
		}
		if p.km < propLongHopKm {
			continue
		}
		k, swapped := r.edgeKey(p.a, p.b)
		e := ix.edges[k]
		if e == nil {
			if len(ix.edges) >= propEdgeCap {
				ix.evictEdges(propEdgeEvictBatch)
			}
			e = &propEdge{km: float32(p.km), first: ts, last: ts}
			ix.edges[k] = e
		}
		if ts < e.first {
			e.first = ts
		}
		if ts > e.last {
			e.last = ts
		}
		if e.hours.set(hour) { // a new edge's first hour too
			ix.gen++
		}
		if p.obsEdge {
			side := uint8(2)
			if swapped {
				side = 1 // b (the observer) sorted first
			}
			if e.obsSide&side == 0 {
				e.obsSide |= side
				ix.gen++
			}
			if p.hasSNR {
				bin := int(math.Round(p.snr)) - propSNRMin
				if bin < 0 {
					bin = 0
				} else if bin >= propSNRBins {
					bin = propSNRBins - 1
				}
				if e.snr == nil {
					e.snr = new([propSNRBins]uint16)
				}
				if e.snr[bin] < math.MaxUint16 {
					e.snr[bin]++
					e.snrN++
				}
			}
		}
		if i := propKeyIndex(txEdges, k); i < 0 {
			txEdges = append(txEdges, k)
			e.packets++
		} else if e.packets == 0 && i < revive {
			e.packets = 1 // the LRU dropped it after this transmission counted it
		}
	}
	return txEdges
}

func (ix *propagationIndex) bucket(hour int32) *propBucket {
	b := &ix.ring[uint32(hour)%propRingHours]
	if b.hour != hour {
		if hour < b.hour {
			return nil // older than the ring
		}
		*b = propBucket{hour: hour}
	}
	return b
}

// propNear is the suspect rule's "near": under propShortNbrKm (strictly).
func propNear(km float64) bool { return km < propShortNbrKm }

// propNbr is one relay neighbour of a node and the hours it was adjacent.
type propNbr struct {
	k     propNodeKey
	hours propNbrHours
}

// propNbrRow is a node's relay neighbours under propShortNbrKm (#1225):
// any is every hour with one (it survives a neighbour's eviction), nbrs who
// they were, at most propNbrCap, the least recently heard dropped first,
// in first-heard order; ord lists their indices in key order.
// pfx[i] is the first 8 bytes of nbrs[i].k, so the ingest-side lookup scans
// one small array and compares a full key only on a prefix match.
type propNbrRow struct {
	any  propNbrHours
	pfx  [propNbrCap]uint64
	ord  [propNbrCap]uint8
	nbrs []propNbr
}

func propKeyPfx(k *propNodeKey) uint64 { return binary.LittleEndian.Uint64(k[:8]) }

// markShort records that nbr was pk's relay neighbour in hour.
func (ix *propagationIndex) markShort(pk, nbr propNodeKey, hour int32) {
	row := ix.short[pk]
	if row == nil {
		if len(ix.short) >= propNodeCap {
			ix.evictShort(propNodeCap / 10)
		}
		row = &propNbrRow{}
		ix.short[pk] = row
	}
	// A new hour of the row is a new hour of nbr in it (below): that bumps
	// the generation.
	row.any.set(hour)
	p := propKeyPfx(&nbr)
	for i, x := range row.pfx[:len(row.nbrs)] {
		if x == p && row.nbrs[i].k == nbr {
			if row.nbrs[i].hours.set(hour) {
				ix.gen++
			}
			return
		}
	}
	i, replaced := len(row.nbrs), false
	if i < propNbrCap {
		row.nbrs = append(row.nbrs, propNbr{k: nbr})
		ix.nbrN++
	} else {
		i, replaced = 0, true
		for j := range row.nbrs {
			if row.nbrs[j].hours.last < row.nbrs[i].hours.last {
				i = j
			}
		}
		// A neighbour heard before every kept one was last heard does not
		// replace one: the row keeps the propNbrCap most recently heard in
		// any ingest order, also when the history walk goes newest first
		// (#1258 review F3). Live ingest comes in time order and gets here
		// only for a late reception.
		if hour < row.nbrs[i].hours.last {
			return
		}
		row.nbrs[i] = propNbr{k: nbr}
	}
	ix.gen++ // a new neighbour, or one replacing the least recently heard
	row.pfx[i] = p
	row.nbrs[i].hours.set(hour)
	row.order(i, replaced)
}

// order puts neighbour i, new or just replaced, at its place in ord, the
// row's indices in key order (#1228 nit round). nbrs stays in first-heard
// order, so the ingest-side scan finds busy neighbours early; propJudge
// walks ord, so the walk, which stops once every open hour is vouched for,
// is a function of the data and not of the ingest order. At most
// propNbrCap compares, and only for a new neighbour.
func (row *propNbrRow) order(i int, replaced bool) {
	n := len(row.nbrs)
	m := n - 1 // ord[:m]: every other index, in key order
	if replaced {
		for j, x := range row.ord[:n] {
			if int(x) == i {
				copy(row.ord[j:n-1], row.ord[j+1:n])
				break
			}
		}
	}
	// binary search: the first of ord[:m] with a key above i's
	k := &row.nbrs[i].k
	kb := binary.BigEndian.Uint64(k[:8]) // the order of the first 8 bytes
	lo, hi := 0, m
	for lo < hi {
		mid := int(uint(lo+hi) >> 1)
		xk := &row.nbrs[row.ord[mid]].k
		if xb := binary.BigEndian.Uint64(xk[:8]); xb > kb || xb == kb && bytes.Compare(xk[:], k[:]) > 0 {
			hi = mid
		} else {
			lo = mid + 1
		}
	}
	copy(row.ord[lo+1:m+1], row.ord[lo:m])
	row.ord[lo] = uint8(i)
}

// evictEdges drops the n least recently seen edges: batch LRU by lastSeen,
// one sort per propEdgeEvictBatch inserts.
func (ix *propagationIndex) evictEdges(n int) {
	type kv struct {
		k    propEdgeKey
		last int64
	}
	all := make([]kv, 0, len(ix.edges))
	for k, e := range ix.edges {
		all = append(all, kv{k, e.last})
	}
	sort.Slice(all, func(i, j int) bool {
		if all[i].last != all[j].last {
			return all[i].last < all[j].last
		}
		if all[i].k.a != all[j].k.a {
			return string(all[i].k.a[:]) < string(all[j].k.a[:])
		}
		return string(all[i].k.b[:]) < string(all[j].k.b[:])
	})
	for i := 0; i < n && i < len(all); i++ {
		delete(ix.edges, all[i].k)
		ix.evicted++
		ix.gen++
	}
}

func (ix *propagationIndex) evictShort(n int) {
	type kv struct {
		k    propNodeKey
		last int32
	}
	all := make([]kv, 0, len(ix.short))
	for k, row := range ix.short {
		all = append(all, kv{k, row.any.last})
	}
	sort.Slice(all, func(i, j int) bool { return all[i].last < all[j].last })
	for i := 0; i < n && i < len(all); i++ {
		ix.nbrN -= len(ix.short[all[i].k].nbrs)
		delete(ix.short, all[i].k)
		ix.gen++
	}
}

func (ix *propagationIndex) remember(txID int, edges []propEdgeKey) {
	if _, ok := ix.marks[txID]; !ok && len(ix.marks) >= propTxMarkCap {
		ids := make([]int, 0, len(ix.marks))
		for id := range ix.marks {
			ids = append(ids, id)
		}
		sort.Ints(ids)
		for _, id := range ids[:propTxMarkCap/10] {
			delete(ix.marks, id)
		}
	}
	ix.marks[txID] = edges
}

// seen records that the index holds data from hour on (indexFrom).
func (ix *propagationIndex) seen(hour int32) {
	if ix.minHour == 0 || hour < ix.minHour {
		ix.minHour = hour
	}
}

func propTxTime(tx *StoreTx) (hour int32, ts int64, ok bool) {
	ts, ok = propParseUnix(tx.FirstSeen)
	if !ok || ts <= 0 {
		return 0, 0, false
	}
	return int32(ts / 3600), ts, true
}

// addTx classifies a complete transmission (bulk load).
func (ix *propagationIndex) addTx(r *propResolver, tx *StoreTx) { ix.classifyTx(r, tx, true) }

// addTxWalked classifies the history walk's observations of a transmission
// (#1258): its mark, if live ingest made one, gets the walk's edges, but no
// mark is made (review D2). A mark lets a later live observation skip
// recomputing the edges already counted from the store's observations; one
// holding only the walk's edges would hide those live ingest counted
// before its mark was evicted.
func (ix *propagationIndex) addTxWalked(r *propResolver, tx *StoreTx) { ix.classifyTx(r, tx, false) }

// classifyTx classifies tx's observations. The edges it counts join any the
// transmission's mark already holds: live ingest may have counted others
// for it first (the walk's observations are never in a live poll). newMark
// makes a mark when there is none.
func (ix *propagationIndex) classifyTx(r *propResolver, tx *StoreTx, newMark bool) {
	hour, ts, ok := propTxTime(tx)
	if !ok {
		return
	}
	ix.seen(hour)
	edges := ix.txEdges[:0]
	for _, o := range tx.Observations {
		ix.pairs = ix.classifyObs(r, tx, o, ix.pairs[:0])
		if len(ix.pairs) > 0 {
			edges = ix.applyPairs(r, ix.pairs, hour, ts, edges, len(edges))
		}
	}
	if len(edges) > 0 {
		if b := ix.bucket(hour); b != nil {
			b.packets++
		}
		if prior, ok := ix.marks[tx.ID]; ok || newMark {
			mark := append([]propEdgeKey(nil), edges...)
			for _, k := range prior {
				if !propHasKey(mark, k) {
					mark = append(mark, k)
				}
			}
			ix.remember(tx.ID, mark)
		}
	}
	ix.txEdges = edges[:0]
}

// addTxAfter classifies the observations of tx with an id above after, as
// one live poll (#1258): the history walk classifies the others, from the
// DB. A transmission's mark, or its other observations, keep an edge one
// side counted from being counted again by the other.
func (ix *propagationIndex) addTxAfter(r *propResolver, tx *StoreTx, after int64) {
	refs := ix.refs[:0]
	for _, o := range tx.Observations {
		if int64(o.ID) > after {
			refs = append(refs, propObsRef{tx, o})
		}
	}
	if len(refs) > 0 {
		ix.hist.keep(refs)
		ix.addObsBatch(r, refs, 0) // not a live poll: the badge's ring is not fed
	}
	clear(refs)
	ix.refs = refs[:0]
}

// addObs classifies one new observation of tx (live ingest). The long edges
// tx already counted come from its mark; without one (evicted, or never
// long) and only when o itself has a long edge, they are recomputed from
// tx's other observations without counting them again. It returns the long
// edges counted for tx for the first time (#1111 M3), valid until the next
// call.
func (ix *propagationIndex) addObs(r *propResolver, tx *StoreTx, o *StoreObs, pending map[*StoreObs]struct{}) []propEdgeKey {
	hour, ts, ok := propTxTime(tx)
	if !ok {
		return nil
	}
	ix.seen(hour)
	ix.pairs = ix.classifyObs(r, tx, o, ix.pairs[:0])
	if len(ix.pairs) == 0 {
		return nil
	}
	prior, marked := ix.marks[tx.ID]
	revive := len(prior)
	if marked && ix.hist.walkPending(tx) {
		// A mark live ingest made before the walk reached tx holds the
		// walk's keys too, uncounted: nothing in it is revived (#1258
		// review round 1, a second live observation).
		revive = 0
	}
	if !marked && propHasLong(ix.pairs) {
		// The observations the history walk has still to classify count
		// as counted (the walk counts them), but come last: their edges
		// may not exist yet, and are not revived (#1258 review round 1).
		walk := ix.hist.walkPending(tx)
		for pass := 0; pass < 2; pass++ {
			for _, other := range tx.Observations {
				if other == o {
					continue
				}
				if _, later := pending[other]; later {
					continue // added by the same poll, classified after o
				}
				if (walk && int64(other.ID) <= ix.hist.obsMax) != (pass == 1) {
					continue
				}
				ix.pairs2 = ix.classifyObs(r, tx, other, ix.pairs2[:0])
				for _, p := range ix.pairs2 {
					if p.km >= propLongHopKm {
						if k, _ := r.edgeKey(p.a, p.b); !propHasKey(prior, k) {
							prior = append(prior, k)
						}
					}
				}
			}
			if pass == 0 {
				revive = len(prior)
			}
			if !walk {
				break
			}
		}
	}
	before := len(prior)
	edges := ix.applyPairs(r, ix.pairs, hour, ts, prior, revive)
	if len(edges) > before || (!marked && len(edges) > 0) {
		if before == 0 && len(edges) > 0 {
			if b := ix.bucket(hour); b != nil {
				b.packets++
			}
		}
		ix.remember(tx.ID, edges)
	}
	return edges[before:]
}

func propHasLong(pairs []propPair) bool {
	for _, p := range pairs {
		if p.km >= propLongHopKm {
			return true
		}
	}
	return false
}

// ---- store hooks (caller holds s.mu for writing) ----

// propIngestTxsLocked classifies complete transmissions of a bulk load.
func (s *PacketStore) propIngestTxsLocked(nodes []nodeInfo, txs []*StoreTx) {
	if s.prop == nil || len(txs) == 0 {
		return
	}
	s.prop.mu.Lock()
	defer s.prop.mu.Unlock()
	r := s.propResolverLocked(nodes)
	after := s.prop.hist.obsMax
	if r == nil {
		// Observations assigned to the history walk have not been skipped.
		skipped := 0
		for _, tx := range txs {
			if after == 0 {
				skipped += len(tx.Observations)
				continue
			}
			for _, o := range tx.Observations {
				if int64(o.ID) > after {
					skipped++
				}
			}
		}
		s.prop.gap.skip("load", skipped, time.Now())
		return
	}
	for _, tx := range txs {
		if after > 0 {
			s.prop.addTxAfter(r, tx, after)
		} else {
			s.prop.addTx(r, tx)
		}
	}
}

// propObsRef is one observation a live poll added.
type propObsRef struct {
	tx  *StoreTx
	obs *StoreObs
}

// propIngestObsLocked classifies the observations a live poll added.
func (s *PacketStore) propIngestObsLocked(nodes []nodeInfo, added []propObsRef) {
	if s.prop == nil || len(added) == 0 {
		return
	}
	now := s.propNow().Unix()
	s.prop.mu.Lock()
	defer s.prop.mu.Unlock()
	after := s.prop.hist.obsMax
	if after > 0 {
		added = propObsAfter(added, after)
	}
	r := s.propResolverLocked(nodes)
	s.prop.now.poll(now, r != nil) // #1111 M3
	if r == nil {
		s.prop.gap.skip("live", len(added), time.Now())
		return
	}
	if after > 0 {
		s.prop.hist.keep(added)
	}
	s.prop.addObsBatch(r, added, propNowSlotOf(now))
}

// Count permanent losses only, not the history walk's deferred batches.
// The first skipped batch, at most one ongoing summary per minute, and
// the first usable resolver after the gap log cumulative evidence loss.
// Callers hold prop.mu, so the state adds no lock or DB work to ingestion.
type propObservationGap struct {
	started, lastLog time.Time
	skipped          uint64
}

func propObservationNoun(n uint64) string {
	if n == 1 {
		return "observation"
	}
	return "observations"
}

func (g *propObservationGap) skip(source string, n int, now time.Time) {
	if n <= 0 {
		return
	}
	g.skipped += uint64(n)
	if g.started.IsZero() {
		g.started, g.lastLog = now, now
		log.Printf("[propagation] %s: skipped %d %s without a complete node snapshot", source, n, propObservationNoun(uint64(n)))
	} else if now.Sub(g.lastLog) >= time.Minute {
		g.lastLog = now
		log.Printf("[propagation] gap ongoing: skipped %d %s over %v without a complete node snapshot", g.skipped, propObservationNoun(g.skipped), now.Sub(g.started).Round(time.Second))
	}
}

func (g *propObservationGap) recover(now time.Time) {
	if g.skipped != 0 {
		log.Printf("[propagation] gap recovered: skipped %d %s over %v; missing evidence needs a restart", g.skipped, propObservationNoun(g.skipped), now.Sub(g.started).Round(time.Second))
		*g = propObservationGap{}
	}
}

// propObsAfter is added without the observations whose id is at most
// after: the history walk's (#1258). A copy only when one is dropped.
func propObsAfter(added []propObsRef, after int64) []propObsRef {
	for i, a := range added {
		if int64(a.obs.ID) <= after {
			out := append(make([]propObsRef, 0, len(added)-1), added[:i]...)
			for _, b := range added[i+1:] {
				if int64(b.obs.ID) > after {
					out = append(out, b)
				}
			}
			return out
		}
	}
	return added
}

// addObsBatch classifies the observations one live poll added. They are
// all in tx.Observations already, so the ones not classified yet are kept
// in pending: addObs must not take them for counted ones (review F1).
// nowSlot is the poll's 10-minute slot for the badge's ring (#1111 M3), 0
// when the batch is not a live poll.
func (ix *propagationIndex) addObsBatch(r *propResolver, added []propObsRef, nowSlot int32) {
	var pending map[*StoreObs]struct{}
	if len(added) > 1 {
		pending = make(map[*StoreObs]struct{}, len(added))
		for _, a := range added {
			pending[a.obs] = struct{}{}
		}
	}
	for _, a := range added {
		delete(pending, a.obs)
		if fresh := ix.addObs(r, a.tx, a.obs, pending); nowSlot != 0 && len(fresh) > 0 {
			ix.now.addTx(a.tx, fresh, nowSlot)
		}
	}
}

// ---- request ----

// PropagationResponse is GET /api/analytics/propagation (#1111 M1).
type PropagationResponse struct {
	Hours           int                     `json:"hours"`
	From            string                  `json:"from"`
	To              string                  `json:"to"`
	IndexFrom       *string                 `json:"indexFrom"`
	GeneratedAt     string                  `json:"generatedAt"`
	Rules           PropagationRules        `json:"rules"`
	Buckets         []PropagationHour       `json:"buckets"`
	Openings        []PropagationOpening    `json:"openings"`
	TopEdges        []PropagationEdge       `json:"topEdges"`
	PersistentEdges []PropagationEdge       `json:"persistentEdges"`
	SuspectEdges    []PropagationEdge       `json:"suspectEdges"`
	LongestLink     *PropagationLongestLink `json:"longestLink"`
	WithheldEdges   int                     `json:"withheldEdges"`
	TrackedEdges    int                     `json:"trackedEdges"`
	EvictedEdges    uint64                  `json:"evictedEdges"`
	Judgement       PropagationJudgement    `json:"judgement"`
	History         PropagationHistory      `json:"history"`
}

// PropagationHistory is the history walk's progress (#1258): while it runs
// the index does not yet hold the days before the restart, and the answer
// is not final. days is the walk's length (0 when none ran), daysLoaded
// the whole days of it walked.
type PropagationHistory struct {
	Loading    bool `json:"loading"`
	DaysLoaded int  `json:"daysLoaded"`
	Days       int  `json:"days"`
}

// PropagationJudgement tells whether the suspect rule's judgement behind a
// response ran out of its work budget (#1228 round 4). The work spent is
// not in it: it depends on the order of the neighbour rows, so equal
// verdicts would give different responses.
type PropagationJudgement struct {
	WorkBudget     int64 `json:"workBudget"`
	TruncatedEdges int   `json:"truncatedEdges"`
}

// PropagationRules echoes the classifier's fixed settings.
type PropagationRules struct {
	LongHopKm            float64 `json:"longHopKm"`
	MaxKm                float64 `json:"maxKm"`
	MinPrefixBytes       int     `json:"minPrefixBytes"`
	PersistentMinDays    int     `json:"persistentMinDays"`
	PersistentWindowDays int     `json:"persistentWindowDays"`
	SuspectNeighbourKm   float64 `json:"suspectNeighbourKm"`
	SuspectMinHours      int     `json:"suspectMinHours"`
	SuspectShare         float64 `json:"suspectShare"`
	EdgeCap              int     `json:"edgeCap"`
	LiftedMinPackets     int     `json:"liftedMinPackets"`
	LiftedMinHubEdges    int     `json:"liftedMinHubEdges"`
	HubDrop              int     `json:"hubDrop"`
	OpeningGapHours      int     `json:"openingGapHours"`
	MaxHours             int     `json:"maxHours"`
}

// PropagationHour is one UTC hour of the window.
type PropagationHour struct {
	Hour            string  `json:"hour"`
	UniquePackets   int     `json:"uniquePackets"`
	Edges           int     `json:"edges"`
	PersistentEdges int     `json:"persistentEdges"`
	MaxKm           float64 `json:"maxKm"`
	HubEdges        int     `json:"hubEdges"`
	Lifted          bool    `json:"lifted"`
}

// PropagationOpening is one opening period (#1111 M2a): a run of lifted
// hours, gaps of at most propOpeningGapHours merged. start and end are the
// first and last lifted hour (inclusive, RFC3339 hour starts), so they can
// be passed back as from/to.
type PropagationOpening struct {
	Start         string  `json:"start"`
	End           string  `json:"end"`
	Hours         int     `json:"hours"`
	PeakHour      string  `json:"peakHour"`
	PeakPackets   int     `json:"peakPackets"`
	PeakHubEdges  int     `json:"peakHubEdges"`
	DistinctEdges int     `json:"distinctEdges"`
	MaxKm         float64 `json:"maxKm"`
}

// PropagationEndpoint is one end of a long edge.
type PropagationEndpoint struct {
	Inactive  bool    `json:"inactive,omitempty"`
	PublicKey string  `json:"publicKey"`
	Name      string  `json:"name"`
	Role      string  `json:"role"`
	Lat       float64 `json:"lat"`
	Lon       float64 `json:"lon"`
	Observer  bool    `json:"observer"`
}

// PropagationLongestLink identifies the farthest visible edge in the
// requested hour range and node selection, regardless of list order or cap.
type PropagationLongestLink struct {
	From PropagationEndpoint `json:"from"`
	To   PropagationEndpoint `json:"to"`
	Km   float64             `json:"km"`
}

// PropagationEdge is one long edge (undirected; from has the smaller key).
type PropagationEdge struct {
	From          PropagationEndpoint `json:"from"`
	To            PropagationEndpoint `json:"to"`
	Km            float64             `json:"km"`
	Packets       int                 `json:"packets"`
	FirstSeen     string              `json:"firstSeen"`
	LastSeen      string              `json:"lastSeen"`
	MedianSnr     *float64            `json:"medianSnr"`
	SnrSamples    int                 `json:"snrSamples"`
	DaysSeen      int                 `json:"daysSeen"`
	HoursSeen     int                 `json:"hoursSeen"`
	IsolatedHours int                 `json:"isolatedHours"`
	Persistent    bool                `json:"persistent"`
	Suspect       bool                `json:"suspect"`
}

func propRules(maxHours int) PropagationRules {
	return PropagationRules{
		LongHopKm: propLongHopKm, MaxKm: propMaxKm, MinPrefixBytes: 2,
		PersistentMinDays: propPersistMinDays, PersistentWindowDays: propPersistWindowDays,
		SuspectNeighbourKm: propShortNbrKm, SuspectMinHours: propSuspectMinHours,
		SuspectShare:     float64(propSuspectShareNum) / float64(propSuspectShareDen),
		EdgeCap:          propEdgeCap,
		LiftedMinPackets: propLiftedMinPackets, LiftedMinHubEdges: propLiftedMinHubEdges,
		HubDrop: propLiftedHubDrop, OpeningGapHours: propOpeningGapHours,
		MaxHours: maxHours,
	}
}

func propClampHours(h, maxHours int) int {
	if h < 1 {
		return 1
	}
	if h > maxHours {
		return maxHours
	}
	return h
}

// propWindowDays is the longest window the API serves, in days (#1258): the
// days the DB keeps (retention.packetDays), at least the 14 judged days (a
// window an older client asks for) and at most propMaxWindowDays, which the
// edge ring holds. packetDays 0 (keep forever), a negative value or no
// config is propMaxWindowDays.
func propWindowDays(cfg *Config) int {
	d := propMaxWindowDays
	if cfg != nil && cfg.Retention != nil && cfg.Retention.PacketDays > 0 {
		d = min(max(cfg.Retention.PacketDays, propPersistWindowDays), propMaxWindowDays)
	}
	return d
}

// propMaxHours is the longest window of this store's API, in hours.
func (s *PacketStore) propMaxHours() int { return propWindowDays(s.config) * 24 }

func (s *PacketStore) propNow() time.Time {
	if s.propClock != nil {
		return s.propClock()
	}
	return time.Now()
}

// propSnapEdge is what a request copies of one edge under
// propagationIndex.mu: plain values only, nothing that points into the
// index, so the walk after the lock reads no shared state.
type propSnapEdge struct {
	k             propEdgeKey
	hours         propHourBits
	first, last   int64
	median        float64
	km            float32 // the edge's; propBuild measures a shown one's from the positions it shows (#1456)
	packets, snrN uint32
	obsSide       uint8
	hasMedian     bool
}

// propSnapRow is a request's copy of one propNbrRow: its neighbours are
// propSnapshot.nbrs[lo:hi].
type propSnapRow struct {
	any    propNbrHours
	lo, hi int32
	ord    [propNbrCap]uint8 // nbrs[lo+ord[i]] in key order
}

// propSnapBufs holds a snapshot's copy of the neighbour rows: rows maps a
// non-observer end that has a row to its index in rowData, whose
// neighbours are nbrs[lo:hi]. No pointers inside: nothing for the GC to
// scan.
type propSnapBufs struct {
	rows    map[propNodeKey]int32
	rowData []propSnapRow
	nbrs    []propNbr
}

// propSnapshot is a request's copy of the index. r is shared, not copied:
// a resolver is never changed once built (a rebuild swaps the pointer).
type propSnapshot struct {
	r       *propResolver
	ring    [propRingHours]propBucket
	edges   []propSnapEdge
	b       *propSnapBufs // the non-observer ends' neighbour rows; nil unless copied for propJudge
	tracked int
	evicted uint64
	gen     uint64 // the index generation copied
	minHour int32
}

// propWindow is the hour range of one request: buckets and lists cover
// [fromHour, toHour]; persistence and the suspect rule are always judged
// over the 14 days ending at nowHour.
type propWindow struct {
	now                                    time.Time
	fromHour, toHour, nowHour, persistFrom int32
	fromUnix                               int64
}

// snapFrom is the oldest lastSeen a request copies: every edge with an hour
// in the window or in the 14 days the suspect rule judges a node over.
func (w propWindow) snapFrom() int64 {
	if p := int64(w.persistFrom) * 3600; p < w.fromUnix {
		return p
	}
	return w.fromUnix
}

func (e *propEdge) median() (float64, bool) {
	if e.snrN == 0 || e.snr == nil {
		return 0, false
	}
	want := (e.snrN + 1) / 2
	var cum uint32
	for i, c := range e.snr {
		cum += uint32(c)
		if cum >= want {
			return float64(i + propSNRMin), true
		}
	}
	return 0, false
}

// snapshot copies what a request needs: the hour ring, every edge last
// seen since fromUnix (an older edge has no hour in the window or the 14
// judged days, so it is in no bucket, no list, no judgement and not
// withheld) and, with rows (for propJudge only), the neighbour row of each
// non-observer end. Per edge that
// is a fixed-size copy, the SNR median (at most propSNRBins steps) and per
// new end one row lookup plus at most propNbrCap neighbours, so the read
// lock is held for O(edges), never for the per-hour walk. The edge slice and
// the row buffers are allocated before the lock.
func (ix *propagationIndex) snapshot(fromUnix int64, rows bool) propSnapshot {
	if !rows {
		ix.mu.RLock()
		n := len(ix.edges)
		ix.mu.RUnlock()
		snap := propSnapshot{edges: make([]propSnapEdge, 0, n)} // sized before the lock
		ix.mu.RLock()
		defer ix.mu.RUnlock()
		ix.copyEdges(&snap, fromUnix, nil)
		return snap
	}
	// Sized before the lock. A snapshot copies only the rows of its edges'
	// non-observer ends, usually far fewer than all rows, and nearly the
	// same ones each time (the 14 judged days): the buffers take what the
	// last snapshot copied plus 1/8, within the bounds of at most two rows
	// per edge and nbrN neighbours (the first snapshot takes the bounds).
	// A copy that outgrows them grows them under the lock.
	ix.mu.RLock()
	n, rowsN, nbrN := len(ix.edges), len(ix.short), ix.nbrN
	ix.mu.RUnlock()
	rowsN = min(rowsN, 2*n)
	nbrN = min(nbrN, rowsN*propNbrCap)
	if h := int(ix.snapRows.Load()); h > 0 {
		rowsN = min(rowsN, h+h/8+16)
	}
	if h := int(ix.snapNbrs.Load()); h > 0 {
		nbrN = min(nbrN, h+h/8+propNbrCap)
	}
	sb := &propSnapBufs{rows: make(map[propNodeKey]int32, rowsN), rowData: make([]propSnapRow, 0, rowsN), nbrs: make([]propNbr, 0, nbrN)}
	snap := propSnapshot{edges: make([]propSnapEdge, 0, n), b: sb}

	ix.mu.RLock()
	defer ix.mu.RUnlock()
	ix.copyEdges(&snap, fromUnix, func(k propNodeKey) {
		if _, done := sb.rows[k]; done {
			return
		}
		nr := ix.short[k]
		if nr == nil {
			return // no row: nothing to copy (a repeat costs one more miss)
		}
		lo := int32(len(sb.nbrs))
		sb.nbrs = append(sb.nbrs, nr.nbrs...)
		sb.rows[k] = int32(len(sb.rowData))
		sb.rowData = append(sb.rowData, propSnapRow{any: nr.any, lo: lo, hi: int32(len(sb.nbrs)), ord: nr.ord})
	})
	ix.snapRows.Store(int64(len(sb.rowData)))
	ix.snapNbrs.Store(int64(len(sb.nbrs)))
	return snap
}

// copyEdges fills snap under ix.mu (read): the plain values, every edge
// last seen since fromUnix and, when row is set, row of each of its
// non-observer ends.
func (ix *propagationIndex) copyEdges(snap *propSnapshot, fromUnix int64, row func(k propNodeKey)) {
	snap.r, snap.ring, snap.tracked, snap.evicted, snap.gen, snap.minHour = ix.r, ix.ring, len(ix.edges), ix.evicted, ix.gen, ix.minHour
	for k, e := range ix.edges {
		if e.last < fromUnix {
			continue
		}
		snap.edges = append(snap.edges, propSnapEdge{k: k, hours: e.hours, first: e.first, last: e.last,
			km: e.km, packets: e.packets, snrN: e.snrN, obsSide: e.obsSide})
		v := &snap.edges[len(snap.edges)-1]
		v.median, v.hasMedian = e.median()
		if row == nil {
			continue
		}
		if e.obsSide&1 == 0 {
			row(k.a)
		}
		if e.obsSide&2 == 0 {
			row(k.b)
		}
	}
}

// ---- the suspect rule (#1225) ----

// propWinBits is a set of hours of the 14 judged days: bit i is hour
// persistFrom+i (at most 14*24 hours, so a neighbour row's ring holds them).
type propWinBits [propNbrRingHours / 64]uint64

func (b *propWinBits) empty() bool { return *b == propWinBits{} }

func (b *propWinBits) or(o *propWinBits) {
	for j := range b {
		b[j] |= o[j]
	}
}

func (b *propWinBits) count() int {
	n := 0
	for _, w := range b {
		n += bits.OnesCount64(w)
	}
	return n
}

// andCount is the number of hours in both b and o.
func (b *propWinBits) andCount(o *propWinBits) int {
	n := 0
	for j := range b {
		n += bits.OnesCount64(b[j] & o[j])
	}
	return n
}

// window returns b's hours in [from, to] (to-from < 64*len(propWinBits))
// as bit h-from, a word at a time: the ring rotated to start at from, with
// the hours the ring does not hold (after last, or before last-n+1)
// cleared.
func (b *propRing[W]) window(from, to int32) propWinBits {
	return b.windowAnd(from, to, &propWinAll)
}

var propWinAll = func() (all propWinBits) {
	for i := range all {
		all[i] = ^uint64(0)
	}
	return all
}()

// windowAnd is window(from, to) & mask; words where mask is zero are not
// computed.
func (b *propRing[W]) windowAnd(from, to int32, mask *propWinBits) propWinBits {
	var out propWinBits
	if b.last == 0 {
		return out
	}
	n := uint32(b.hours())
	hi, lo := to, from
	if b.last < hi {
		hi = b.last
	}
	if l := b.last - int32(n) + 1; l > lo {
		lo = l
	}
	if hi < lo {
		return out
	}
	nw := uint32(len(b.w))
	off := uint32(from) % n
	a, z := uint32(lo-from), uint32(hi-from) // keep bits a..z
	for j := range out {
		base := uint32(j) * 64
		if mask[j] == 0 || base+63 < a || base > z {
			continue
		}
		pos := (off + base) % n
		wi, sh := pos/64, pos%64
		v := b.w[wi] >> sh
		if sh != 0 {
			v |= b.w[(wi+1)%nw] << (64 - sh)
		}
		if a > base {
			v &= ^uint64(0) << (a - base)
		}
		if z < base+63 {
			v &= ^uint64(0) >> (63 - (z - base))
		}
		out[j] = v & mask[j]
	}
	return out
}

// propJudgeNode is one end of a judged edge.
type propJudgeNode struct {
	n        int32       // resolver node index
	e0, e1   int32       // its edges: adj[e0:e1]
	all, own propWinBits // hours with a long edge; with one where it is not the observer end
	iso      propWinBits // own hours in which it was isolated
	suspect  bool
	cut      bool  // the work budget ran out before its neighbours were judged: judged as on master
	tree     int32 // 1 + root of its far-end tree; 0 before it is built, -1 for none (no in-range far end)
	inRange  int32 // its in-range far ends are pts[e0:e0+inRange], the others follow
}

// propCoMovingTreeMin is the number of long edges above which a neighbour's
// far ends are looked up through a far-end tree (propagation_fartree.go) in
// propJudge instead of pair by pair. A var so tests can run either path on
// the same data.
var propCoMovingTreeMin = 16

// propVerdict is the judgement of one snapshot edge.
type propVerdict struct {
	ia, ib  int32 // resolver node indices; valid when ok
	ok      bool  // both ends are in the resolver
	isol    int   // its hours of the 14 days in which a non-observer end was isolated
	suspect bool
}

// propJudge applies the suspect rule over the 14 days ending at nowHour,
// after the lock, to every snapshot edge whose ends are in the resolver
// (hidden identities' too: they are judged, never listed).
//
// A node X is isolated in hour h (one in which it has a long edge where it
// is not the observer end) unless one of its relay neighbours under
// propShortNbrKm in h vouches for it. A neighbour N vouches unless, in h,
// N has a long edge (observer end included) to a node under
// propShortNbrKm from one of X's long-edge partners in h: then N hears the
// same far cluster and travels with X (an onboard observer, sibling or
// room). X is suspect when it is isolated in >= propSuspectMinHours of its
// own hours and in >= propSuspectShare of them, counted across all its
// long edges; each of its edges with one of those isolated hours is then
// suspect.
//
// All hours are judged at once, as bit sets: per (X, N) the co-moving
// hours are the OR of ew[ex] & ew[ey] over every pair of their edges whose
// far ends are near each other, independent of the number of hours. A
// neighbour with at most propCoMovingTreeMin long edges is compared pair by
// pair (|X's edges| x at most 16 distance tests); a bigger one is looked up
// through a k-d tree of its far ends (propFarForest), built once per
// judgement, so each of X's edges visits O(log |N's edges|) tree nodes plus
// the leaves near the 100 km boundary that still miss hours. Both paths
// give every pair haversineKm's answer, so the result is the same.
//
// The co-moving test still costs up to |X's edges| x |N's edges|: X's far
// ends at one point, N's on a circle just over 100 km around it (every
// tree box straddles the boundary, no pair is near, no hour is ever
// found), or three such nodes in a triangle. So the test has a work budget
// per judgement (#1228 round 4, owner decision: way out (b)): budget units
// of one point test or one tree node visited. The walk order is a function
// of the data, not of the ingest order: nodes by their first edge in
// edge-key order (a, then b), the edges, so the trees, in key order too,
// and each node's relay neighbours in key order (not row order, which is
// first-heard order). So the same data spends the budget the same way
// whatever order it was ingested in. A node whose co-moving test wants a
// unit when none is left is judged as on master: every neighbour present
// vouches (cut). The
// stats count the units spent and the edges with a cut non-observer end.
// The rest of a judgement (copying, the trees, the per-edge bit sets) is
// O(edges log edges). serve runs it once per index generation and
// hour, one at a time, and requests share the result (#1228 round 3).
func propJudge(snap *propSnapshot, w propWindow, budget int64) ([]propVerdict, propJudgeStats) {
	out := make([]propVerdict, len(snap.edges))
	r := snap.r
	if r == nil {
		return out, propJudgeStats{}
	}
	ew := make([]propWinBits, len(snap.edges))
	slot := make([]int32, len(r.nodes)) // resolver index -> 1 + index in nodes
	ord := make([]int32, 0, len(snap.edges))
	for i := range snap.edges {
		e := &snap.edges[i]
		v := &out[i]
		var okA, okB bool
		v.ia, okA = propNodeIndex(r, e.k.a)
		v.ib, okB = propNodeIndex(r, e.k.b)
		v.ok = okA && okB
		if !v.ok {
			continue
		}
		ew[i] = e.hours.window(w.persistFrom, w.nowHour)
		if !ew[i].empty() {
			ord = append(ord, int32(i))
		}
	}
	// The walk order: the snapshot's edges come in map order.
	sort.Slice(ord, func(i, j int) bool { return snap.edges[ord[i]].k.less(&snap.edges[ord[j]].k) })
	judged, nNodes := len(ord), int32(0)
	for _, i := range ord {
		for _, n := range [2]int32{out[i].ia, out[i].ib} {
			if slot[n] == 0 {
				nNodes++
				slot[n] = nNodes
			}
		}
	}
	nodes := make([]propJudgeNode, nNodes)
	for _, i := range ord {
		v := &out[i]
		for side, n := range [2]int32{v.ia, v.ib} {
			x := &nodes[slot[n]-1]
			x.n = n
			x.e1++ // degree for now
			x.all.or(&ew[i])
			if snap.edges[i].obsSide&(1<<side) == 0 {
				x.own.or(&ew[i])
			}
		}
	}
	if judged == 0 {
		return out, propJudgeStats{}
	}
	adj := make([]int32, 2*judged)
	var at int32
	for j := range nodes {
		d := nodes[j].e1
		nodes[j].e0, nodes[j].e1 = at, at
		at += d
	}
	for _, i := range ord {
		for _, n := range [2]int32{out[i].ia, out[i].ib} {
			x := &nodes[slot[n]-1]
			adj[x.e1] = i
			x.e1++
		}
	}
	otherIdx := func(e, n int32) int32 { // the end of edge e that is not n
		if v := &out[e]; v.ia != n {
			return v.ia
		}
		return out[e].ib
	}
	other := func(e, n int32) *nodeInfo { return &r.nodes[otherIdx(e, n)] }
	// far holds the far-end trees of the big neighbours, built on first
	// use.
	far := propFarForest{ew: ew, rn: r.nodes, left: budget}
	// test ORs into cm the hours of mx & ew[ey] when x's partner p is near
	// y's far end of ey. It spends one unit (none left: far.cut, no test).
	test := func(cm, mx *propWinBits, p *nodeInfo, ey, yn int32) {
		if !far.spend() {
			return
		}
		var both propWinBits
		for k := range both {
			both[k] = mx[k] & ew[ey][k] &^ cm[k]
		}
		if both.empty() {
			return
		}
		q := other(ey, yn)
		if propNear(haversineKm(p.Lat, p.Lon, q.Lat, q.Lon)) {
			cm.or(&both)
		}
	}
	// coMoving is the hours of want in which y has a long edge to a node
	// near one of x's partners that hour; incomplete once far.cut is set.
	coMoving := func(x, y *propJudgeNode, want *propWinBits) propWinBits {
		var cm propWinBits
		if far.cut {
			return cm
		}
		big := y.e1-y.e0 > int32(propCoMovingTreeMin)
		if big && y.tree == 0 {
			if far.pts == nil {
				far.pts = make([]propFarPt, len(adj))
				// a tree of n points has under n/2 nodes (leaves hold 4 to 8)
				far.nodes = make([]propFarNode, 0, (y.e1-y.e0)/2+1)
			}
			lo, hi := y.e0, y.e1
			for a := y.e0; a < y.e1; a++ {
				pt, ok := propFarPoint(r.nodes, otherIdx(adj[a], y.n), adj[a])
				if ok {
					far.pts[lo] = pt
					lo++
				} else {
					hi--
					far.pts[hi] = pt
				}
			}
			y.inRange = lo - y.e0
			y.tree = -1 // no in-range far end: no tree
			if y.inRange > 0 {
				y.tree = 1 + far.build(y.e0, lo)
			}
		}
		for a := x.e0; a < x.e1 && !far.cut; a++ {
			ex := adj[a]
			var mx propWinBits
			for k := range mx {
				mx[k] = ew[ex][k] & want[k] &^ cm[k]
			}
			if mx.empty() {
				continue
			}
			p := other(ex, x.n)
			if !big {
				for _, ey := range adj[y.e0:y.e1] {
					test(&cm, &mx, p, ey, y.n)
				}
				continue
			}
			q, ok := propFarPoint(r.nodes, otherIdx(ex, x.n), ex)
			if !ok {
				// out of range: haversineKm decides every pair
				for _, yp := range far.pts[y.e0:y.e1] {
					test(&cm, &mx, p, yp.e, y.n)
				}
				continue
			}
			if y.tree > 0 {
				far.query(y.tree-1, &q, &mx, &cm)
			}
			for _, yp := range far.pts[y.e0+y.inRange : y.e1] {
				test(&cm, &mx, p, yp.e, y.n)
			}
		}
		return cm
	}
	for j := range nodes {
		x := &nodes[j]
		if x.own.empty() {
			continue
		}
		ri, ok := snap.b.rows[r.raw[x.n]]
		if !ok {
			x.iso = x.own // no relay neighbour at all
		} else {
			// Per hour: isolated without any neighbour, or when every
			// neighbour present travels with x; only x's own hours with a
			// neighbour (open) need the neighbours, and the walk stops once
			// every open hour is vouched for. A neighbour that is not a
			// judged node has no long edge and vouches whenever present. An
			// open hour with no listed neighbour present lost it to the row
			// cap (propNbrCap): it vouches, as any neighbour did before
			// #1225. The cap can also cut the other way: if a dropped
			// neighbour would have vouched while the listed ones present
			// all travel with x, the hour counts as isolated. Rare with 16
			// most recently heard neighbours kept.
			row := &snap.b.rowData[ri]
			anyH := row.any.window(w.persistFrom, w.nowHour)
			var open, present, vouch propWinBits
			for k := range open {
				open[k] = x.own[k] & anyH[k]
			}
			left := !open.empty() // an open hour not vouched for yet
			// The neighbours are walked in key order (row.ord), not row
			// order (first heard): the walk stops once every open hour is
			// vouched for, so the work spent, and the verdicts once the
			// budget runs out, follow the walk order, which must be a
			// function of the data, not of the ingest order.
			for oi := int32(0); oi < row.hi-row.lo && left; oi++ {
				k := row.lo + int32(row.ord[oi])
				nb := &snap.b.nbrs[k]
				p := nb.hours.windowAnd(w.persistFrom, w.nowHour, &open)
				if p.empty() {
					continue
				}
				present.or(&p)
				if ni, ok := r.byRaw[nb.k]; ok && slot[ni] != 0 {
					y := &nodes[slot[ni]-1]
					var want propWinBits
					for i := range want {
						want[i] = p[i] &^ vouch[i] & y.all[i]
					}
					if !want.empty() {
						cm := coMoving(x, y, &want)
						if far.cut {
							// No budget left: judged as on master,
							// every neighbour present vouches.
							x.cut = true
							break
						}
						for i := range p {
							p[i] &^= cm[i]
						}
					}
				}
				vouch.or(&p)
				left = false
				for i := range open {
					if open[i]&^vouch[i] != 0 {
						left = true
						break
					}
				}
			}
			for k := range x.iso {
				x.iso[k] = x.own[k] &^ anyH[k]
				if !x.cut {
					x.iso[k] |= open[k] & present[k] &^ vouch[k]
				}
			}
		}
		isoN := x.iso.count()
		x.suspect = isoN >= propSuspectMinHours && isoN*propSuspectShareDen >= x.own.count()*propSuspectShareNum
	}
	st := propJudgeStats{work: budget - far.left}
	for _, i := range ord {
		v := &out[i]
		e := &snap.edges[i]
		var iso propWinBits
		cut := false
		for side, n := range [2]int32{v.ia, v.ib} {
			if e.obsSide&(1<<side) != 0 {
				continue
			}
			x := &nodes[slot[n]-1]
			iso.or(&x.iso)
			cut = cut || x.cut
			if x.suspect && ew[i].andCount(&x.iso) > 0 {
				v.suspect = true
			}
		}
		v.isol = ew[i].andCount(&iso)
		if cut {
			st.truncated++
		}
	}
	return out, st
}

// propJudgeStats is what one judgement spent: work units of its budget and
// the edges judged as on master because the budget ran out (truncated).
type propJudgeStats struct {
	work      int64
	truncated int
}

// less orders edge keys by a, then b.
func (k *propEdgeKey) less(o *propEdgeKey) bool {
	if c := bytes.Compare(k.a[:], o.a[:]); c != 0 {
		return c < 0
	}
	return bytes.Compare(k.b[:], o.b[:]) < 0
}

// propJudgeBudget is the work budget of one judgement's co-moving test
// (#1228 round 4): units of one point test (a pair of far ends compared,
// pair by pair or in a tree leaf) or one far-end tree node visited. A unit
// costs about 45 ns on the crafted circle and triangle on the machine the
// round-4 numbers were taken on (BenchmarkPropagation_1228_JudgeBudget:
// 43.9 and 46.0 ns unbounded), so a judgement that spends it all takes
// about 48 ms there, about 51 ms on the round-4 reviewer's host (which
// took 813 ms for the unbounded circle against 772 ms here) and stays
// near 100 ms on a host twice as slow. Unbounded, the circle needs 17.6
// million units and the triangle 21.8 million. Real-shaped data needs
// none to a few hundred: 0 for the staging fixture (also with the #1111
// long-hop seed) and the realistic M0 network, 256 for the #1225
// co-moving cluster (TestPropagation_JudgeBudgetRealData_1228,
// TestPropagation_JudgeBudgetFixture_1228), so it is never truncated.
const propJudgeBudget int64 = 1_000_000

// propJudged is the suspect rule's verdicts for one index generation and
// nowHour (#1228 round 3, #1111 owner decision 4: never per request).
// propJudge's cost is bounded by propJudgeBudget; it runs once per
// generation and hour, and requests share the result.
type propJudged struct {
	gen     uint64
	nowHour int32
	edges   map[propEdgeKey]propEdgeJudge // the edges with an isolated hour; every other edge has none and is not suspect
	stats   propJudgeStats
}

// propEdgeJudge is the verdict of one edge with an isolated hour.
type propEdgeJudge struct {
	isol    int32
	suspect bool
}

// fits reports whether j judges a snapshot of generation gen at w: that
// generation exactly and the same hour (#1228 round 4 finding 3: verdicts
// of a newer index could count an hour, or miss an edge, the request's
// copy does not have).
func (j *propJudged) fits(gen uint64, w propWindow) bool {
	return j != nil && j.gen == gen && j.nowHour == w.nowHour
}

// serve returns a request's snapshot (every edge since w.snapFrom()) and
// the verdicts judged for exactly that snapshot's generation. The last
// verdicts are reused while they fit. Otherwise the request waits for the
// judge slot (one judgement at a time; it gives up with ctx's error when
// ctx ends first), and then: if the verdicts judged meanwhile are of a
// newer generation, a fresh copy of the index may fit them (a burst of
// requests under live ingest judges once, not once each); if not, it
// copies the index with the neighbour rows, judges that copy and serves
// it. Neither copy nor judgement holds s.mu; the copies hold ix.mu (read)
// for O(edges).
func (ix *propagationIndex) serve(ctx context.Context, w propWindow) (propSnapshot, *propJudged, error) {
	snap := ix.snapshot(w.snapFrom(), false)
	if j := ix.judged.Load(); j.fits(snap.gen, w) {
		return snap, j, nil
	}
	select {
	case ix.judgeSlot <- struct{}{}:
	case <-ctx.Done():
		return propSnapshot{}, nil, ctx.Err()
	}
	defer func() { <-ix.judgeSlot }()
	if j := ix.judged.Load(); j != nil && j.gen > snap.gen && j.nowHour == w.nowHour {
		snap = ix.snapshot(w.snapFrom(), false)
	}
	if j := ix.judged.Load(); j.fits(snap.gen, w) {
		return snap, j, nil
	}
	// The judgement's copy holds every edge of the request's window and
	// of the 14 judged days (w.snapFrom), with the rows: it is the
	// response's copy too, so the verdicts are of its generation.
	snap = ix.snapshot(w.snapFrom(), true)
	vs, st := propJudge(&snap, w, propJudgeBudget)
	ix.judgeRuns.Add(1)
	n := 0
	for i := range vs {
		if vs[i].isol > 0 {
			n++
		}
	}
	j := &propJudged{gen: snap.gen, nowHour: w.nowHour, edges: make(map[propEdgeKey]propEdgeJudge, n), stats: st}
	for i := range vs {
		if vs[i].isol > 0 { // a suspect edge has an isolated hour
			j.edges[snap.edges[i].k] = propEdgeJudge{isol: int32(vs[i].isol), suspect: vs[i].suspect}
		}
	}
	ix.judged.Store(j)
	snap.b = nil // the rows are not needed past the judgement
	return snap, j, nil
}

// propNewResponse is the empty response and the hour window of a request
// for the last hours UTC hours (clamped to 1..maxHours) at now.
func propNewResponse(hours, maxHours int, now time.Time) (PropagationResponse, propWindow) {
	nowHour := int32(now.Unix() / 3600)
	return propNewRangeResponse(nowHour-int32(propClampHours(hours, maxHours))+1, nowHour, maxHours, now)
}

// propNewRangeResponse is the empty response and window for the UTC hours
// [fromHour, toHour] (validated by the caller: propParseRange).
func propNewRangeResponse(fromHour, toHour int32, maxHours int, now time.Time) (PropagationResponse, propWindow) {
	now = now.UTC()
	var w propWindow
	w.now = now
	w.nowHour = int32(now.Unix() / 3600)
	w.fromHour, w.toHour = fromHour, toHour
	w.fromUnix = int64(w.fromHour) * 3600
	w.persistFrom = propPersistFrom(w.nowHour) // independent of the window
	hours := int(toHour - fromHour + 1)
	resp := PropagationResponse{
		Hours: hours, From: propHourString(fromHour), To: propHourString(toHour),
		GeneratedAt: now.Format(time.RFC3339), Rules: propRules(maxHours),
		Buckets: make([]PropagationHour, hours), Openings: []PropagationOpening{},
		TopEdges: []PropagationEdge{}, PersistentEdges: []PropagationEdge{}, SuspectEdges: []PropagationEdge{},
		Judgement: PropagationJudgement{WorkBudget: propJudgeBudget},
	}
	return resp, w
}

// propPersistFrom is the first hour of the propPersistWindowDays UTC days
// ending with nowHour's: the days persistence and the suspect rule judge.
func propPersistFrom(nowHour int32) int32 {
	return (nowHour/24 - propPersistWindowDays + 1) * 24
}

// propDaysHours counts the UTC days and the hours of b set in [from, to].
func propDaysHours(b *propHourBits, from, to int32) (days, hours int) {
	lastDay := int32(-1)
	b.each(from, to, func(h int32) {
		if d := h / 24; d != lastDay {
			days++
			lastDay = d
		}
		hours++
	})
	return days, hours
}

// propIsLifted is the lifted rule (owner decision 2), for an hour of the
// tab and for the badge's window.
func propIsLifted(packets, hubEdges int) bool {
	return packets >= propLiftedMinPackets && hubEdges >= propLiftedMinHubEdges
}

func propHourString(h int32) string {
	return time.Unix(int64(h)*3600, 0).UTC().Format(time.RFC3339)
}

// GetPropagation answers GET /api/analytics/propagation for the last hours
// UTC hours (clamped to 1..s.propMaxHours()). It copies the index under its
// read lock (no s.mu, no SQL) and builds the response after releasing it.
func (s *PacketStore) GetPropagation(hours int) PropagationResponse {
	resp, _ := s.GetPropagationCtx(context.Background(), hours)
	return resp
}

// GetPropagationCtx is GetPropagation for a request context: it returns
// ctx's error when ctx ends while the request waits for a judgement.
func (s *PacketStore) GetPropagationCtx(ctx context.Context, hours int) (PropagationResponse, error) {
	resp, w := propNewResponse(hours, s.propMaxHours(), s.propNow())
	return s.propServe(ctx, resp, w, propLinkSelection{})
}

// GetPropagationRange answers a from/to request: the UTC hours [fromHour,
// toHour], validated by propParseRange (#1111 M2a). The lists hold only
// edges with an hour in the range.
func (s *PacketStore) GetPropagationRange(fromHour, toHour int32) PropagationResponse {
	resp, _ := s.GetPropagationRangeCtx(context.Background(), fromHour, toHour)
	return resp
}

// GetPropagationRangeCtx is GetPropagationRange for a request context.
func (s *PacketStore) GetPropagationRangeCtx(ctx context.Context, fromHour, toHour int32) (PropagationResponse, error) {
	resp, w := propNewRangeResponse(fromHour, toHour, s.propMaxHours(), s.propNow())
	return s.propServe(ctx, resp, w, propLinkSelection{})
}

func (s *PacketStore) propServe(ctx context.Context, resp PropagationResponse, w propWindow, links propLinkSelection) (PropagationResponse, error) {
	if s.prop == nil {
		propFillHours(resp.Buckets, w.fromHour)
		return resp, nil
	}
	resp.History = s.prop.history()
	hidden := s.hiddenRowPredicate()
	snap, jd, err := s.prop.serve(ctx, w)
	if err != nil {
		return resp, err
	}
	propBuild(&resp, &snap, jd, hidden, w, links)
	return resp, nil
}

const propLinkNodeLimit = 20

// propLinkSelection affects only the three edge lists. Classification and
// opening detection use all the evidence normally available to them.
type propLinkSelection struct {
	longestFirst bool
	nodes        map[propNodeKey]struct{}
}

func propParseLinkSelection(order, csv string) propLinkSelection {
	selection := propLinkSelection{longestFirst: order == "km"}
	for token := range strings.SplitSeq(csv, ",") {
		key, valid := propRawKey(token)
		if !valid {
			continue
		}
		if selection.nodes == nil {
			selection.nodes = make(map[propNodeKey]struct{})
		}
		selection.nodes[key] = struct{}{}
		if len(selection.nodes) == propLinkNodeLimit {
			break
		}
	}
	return selection
}

// propEdgeView is one listed candidate of a request.
type propEdgeView struct {
	e                   *propSnapEdge
	ia, ib              int32   // resolver node indices of k.a, k.b
	km                  float64 // 0.1 km
	days, hours, isol   int
	persistent, suspect bool
	// implausible: the ends are now more than propMaxKm apart, a position
	// ingest would not classify. The link stays listed and counted but
	// does not decide longestLink or a maxKm (#1456).
	implausible bool
}

// propBuild fills resp from a snapshot and the verdicts judged for it. It
// takes no lock: the per-edge hour walk, the hidden check, the endpoint
// lookups, sorting and formatting all read the snapshot and jd only.
func propBuild(resp *PropagationResponse, snap *propSnapshot, jd *propJudged, hidden *hiddenPredicate, w propWindow, links propLinkSelection) {
	views, byHour := propBuildHours(resp, snap, jd, hidden, w)
	resp.Openings = propOpenings(resp.Buckets, views, byHour)
	propBuildLists(resp, snap, jd, w, links, views)
}

// propBuildHours fills the buckets of resp (packets, edges, hubEdges,
// lifted) from a snapshot and returns the listed edges with their hours.
// The hidden and persistent rules apply here, so every caller of it (the
// tab, the Wire's LIFTED news, #1806) lifts the same hours. jd only marks
// suspect edges; the hours do not depend on it.
func propBuildHours(resp *PropagationResponse, snap *propSnapshot, jd *propJudged, hidden *hiddenPredicate, w propWindow) ([]propEdgeView, propHourList) {
	resp.TrackedEdges = snap.tracked
	resp.EvictedEdges = snap.evicted
	resp.Judgement.TruncatedEdges = jd.stats.truncated
	if snap.minHour != 0 {
		h := snap.minHour
		if lo := w.nowHour - propRingHours + 1; h < lo {
			h = lo
		}
		v := propHourString(h)
		resp.IndexFrom = &v
	}
	for i := range snap.ring {
		b := &snap.ring[i]
		if b.hour >= w.fromHour && b.hour <= w.toHour && b.hour != 0 {
			resp.Buckets[b.hour-w.fromHour].UniquePackets = int(b.packets)
		}
	}
	r := snap.r
	views := make([]propEdgeView, 0, 64)
	for i := range snap.edges {
		e := &snap.edges[i]
		// Only edges with an hour in the window (a from/to range can end
		// before an edge's lastSeen, #1111 M2a; the snapshot also holds
		// older edges of the 14 judged days, #1225).
		if !e.hours.anyIn(w.fromHour, w.toHour) {
			continue
		}
		// Hidden identities (#1023) are left out of every list, of the
		// hourly edges / maxKm / hubEdges and of openings; uniquePackets
		// still counts their packets.
		ia, okA := propNodeIndex(r, e.k.a)
		ib, okB := propNodeIndex(r, e.k.b)
		if !okA || !okB || !r.visible(ia, w.now, hidden, e.obsSide&1 != 0) || !r.visible(ib, w.now, hidden, e.obsSide&2 != 0) {
			resp.WithheldEdges++
			continue
		}
		// Every km the response shows (the lists, the longest link and
		// its order, an hour's and an opening's maxKm) goes with the
		// endpoints' positions now (propEndpointAt), so it is measured
		// from them: an end that moved since the edge was stored keeps
		// the edge's hours, packets and counts, not the distance of its
		// first sighting (#1456). snap is this request's own copy.
		e.km = propKmNow(r, ia, ib)
		implausible := float64(e.km) > propMaxKm
		var vd propEdgeJudge
		if len(jd.edges) > 0 {
			vd = jd.edges[e.k]
		}
		days, hoursN := propDaysHours(&e.hours, w.persistFrom, w.nowHour)
		persistent := days >= propPersistMinDays
		km := math.Round(float64(e.km)*10) / 10
		e.hours.each(w.fromHour, w.toHour, func(h int32) {
			hb := &resp.Buckets[h-w.fromHour]
			hb.Edges++
			if persistent {
				hb.PersistentEdges++
			}
			if !implausible && km > hb.MaxKm {
				hb.MaxKm = km
			}
		})
		views = append(views, propEdgeView{e: e, ia: ia, ib: ib, km: km, days: days, hours: hoursN, isol: int(vd.isol), persistent: persistent,
			suspect: vd.suspect, implausible: implausible})
	}
	propFillHours(resp.Buckets, w.fromHour)
	byHour := propHourEdges(resp.Buckets, views, w)
	propHubCollapse(resp.Buckets, byHour, r)
	return views, byHour
}

// propBuildLists fills the edge lists and the longest link of resp.
func propBuildLists(resp *PropagationResponse, snap *propSnapshot, jd *propJudged, w propWindow, links propLinkSelection, views []propEdgeView) {
	r := snap.r
	if len(links.nodes) > 0 {
		views = slices.DeleteFunc(views, func(v propEdgeView) bool {
			_, from := links.nodes[v.e.k.a]
			_, to := links.nodes[v.e.k.b]
			return !from && !to
		})
	}
	// The whole selected window, not the top 50 of any list. Use the same
	// distance, packets, key tie-breaks as the longest-first list order.
	// Only the winning edge's endpoints need formatting. A link whose ends
	// are now over propMaxKm apart is left out (#1456): null when every
	// link is.
	var longest *propEdgeView
	for i := range views {
		v := &views[i]
		if v.implausible {
			continue
		}
		if longest == nil || propDistanceOrder(v.e, longest.e) {
			longest = v
		}
	}
	if longest != nil {
		e := longest.e
		resp.LongestLink = &PropagationLongestLink{
			From: propEndpointAt(r, longest.ia, e.obsSide&1 != 0),
			To:   propEndpointAt(r, longest.ib, e.obsSide&2 != 0),
			Km:   longest.km,
		}
	}
	sort.Slice(views, func(i, j int) bool {
		a, b := views[i].e, views[j].e
		if links.longestFirst {
			return propDistanceOrder(a, b)
		}
		if a.packets != b.packets {
			return a.packets > b.packets
		}
		if a.km != b.km {
			return a.km > b.km
		}
		return a.k.less(&b.k)
	})
	for i := range views {
		v := &views[i]
		listTop := !v.persistent && len(resp.TopEdges) < propListLimit
		listPersistent := v.persistent && len(resp.PersistentEdges) < propListLimit
		listSuspect := v.suspect && len(resp.SuspectEdges) < propListLimit
		if !listTop && !listPersistent && !listSuspect {
			continue
		}
		e := v.e
		out := PropagationEdge{
			From: propEndpointAt(r, v.ia, e.obsSide&1 != 0), To: propEndpointAt(r, v.ib, e.obsSide&2 != 0),
			Km: v.km, Packets: int(e.packets),
			FirstSeen: time.Unix(e.first, 0).UTC().Format(time.RFC3339), LastSeen: time.Unix(e.last, 0).UTC().Format(time.RFC3339),
			SnrSamples: int(e.snrN), DaysSeen: v.days, HoursSeen: v.hours, IsolatedHours: v.isol,
			Persistent: v.persistent, Suspect: v.suspect,
		}
		if e.hasMedian {
			m := e.median
			out.MedianSnr = &m
		}
		if listPersistent {
			resp.PersistentEdges = append(resp.PersistentEdges, out)
		}
		if listTop {
			resp.TopEdges = append(resp.TopEdges, out)
		}
		if listSuspect {
			resp.SuspectEdges = append(resp.SuspectEdges, out)
		}
	}
}

func propDistanceOrder(a, b *propSnapEdge) bool {
	if a.km != b.km {
		return a.km > b.km
	}
	if a.packets != b.packets {
		return a.packets > b.packets
	}
	return a.k.less(&b.k)
}

func propFillHours(b []PropagationHour, fromHour int32) {
	for i := range b {
		b[i].Hour = time.Unix(int64(fromHour+int32(i))*3600, 0).UTC().Format(time.RFC3339)
	}
}

// propNodeIndex is k's node in the resolver snapshot; ok=false when the
// key is no longer in it (the edge is then withheld: nothing to show).
func propNodeIndex(r *propResolver, k propNodeKey) (int32, bool) {
	if r == nil {
		return 0, false
	}
	idx, ok := r.byRaw[k]
	return idx, ok
}

// A quiet store can outlive an inactive position without another ingest.
func (r *propResolver) visible(idx int32, now time.Time, hidden *hiddenPredicate, observer bool) bool {
	n := &r.nodes[idx]
	// A returning identity can have lost its position or changed role
	// since this edge was last observed. Never label it with stale evidence.
	if !n.HasGPS || !isValidNodePosition(n.Lat, n.Lon) || (!observer && !canAppearInPath(n.Role)) {
		return false
	}
	return (int(idx) < r.nNodes || propInactiveEligible(n, now)) && !hidden.hidesIdentity(r.pks[idx], n.Name)
}

// propEndpointAt describes node idx of the resolver snapshot.
func propEndpointAt(r *propResolver, idx int32, observer bool) PropagationEndpoint {
	n := &r.nodes[idx]
	return PropagationEndpoint{Inactive: int(idx) >= r.nNodes, PublicKey: r.pks[idx], Name: n.Name, Role: n.Role, Lat: n.Lat, Lon: n.Lon, Observer: observer}
}

// propKmNow is the distance between nodes ia and ib of the resolver
// snapshot at the positions propEndpointAt shows (#1456).
func propKmNow(r *propResolver, ia, ib int32) float32 {
	na, nb := &r.nodes[ia], &r.nodes[ib]
	return float32(haversineKm(na.Lat, na.Lon, nb.Lat, nb.Lon))
}

// ---- hub collapse and openings (#1111 M2a) ----
//
// These run in propBuild, after prop.mu is released, on the views it
// already built: only non-persistent edges without a hidden identity, so
// neither kind can lift an hour or appear in an opening.

// propHourList is the non-persistent listed edges of each window hour, as
// view indices: hour i holds idx[start[i]:start[i+1]]. idx is one
// allocation of 4 bytes per edge-hour in the window; the counts come from
// the buckets. ends[view] are the edge's node indices: 8 bytes per view, so
// the hub collapse's lookups stay in cache.
type propHourList struct {
	start []int32
	idx   []int32
	ends  [][2]int32
}

func (l *propHourList) at(i int) []int32 { return l.idx[l.start[i]:l.start[i+1]] }

func propHourEdges(buckets []PropagationHour, views []propEdgeView, w propWindow) propHourList {
	l := propHourList{start: make([]int32, len(buckets)+1)}
	for i := range buckets {
		l.start[i+1] = l.start[i] + int32(buckets[i].Edges-buckets[i].PersistentEdges)
	}
	l.idx = make([]int32, l.start[len(buckets)])
	l.ends = make([][2]int32, len(views))
	fill := make([]int32, len(buckets))
	copy(fill, l.start)
	for vi := range views {
		v := &views[vi]
		l.ends[vi] = [2]int32{v.ia, v.ib}
		if v.persistent {
			continue
		}
		x := int32(vi)
		v.e.hours.each(w.fromHour, w.toHour, func(h int32) {
			i := h - w.fromHour
			l.idx[fill[i]] = x
			fill[i]++
		})
	}
	return l
}

// propHubCollapse sets hubEdges and lifted per hour (owner decision 2).
// O(edge-hours in the window).
func propHubCollapse(buckets []PropagationHour, l propHourList, r *propResolver) {
	if r == nil {
		return
	}
	h := newPropHubs(r)
	for i := range buckets {
		hubEdges := h.count(l.ends, l.at(i))
		buckets[i].HubEdges = hubEdges
		buckets[i].Lifted = propIsLifted(buckets[i].UniquePackets, hubEdges)
	}
}

// propHubs counts the edges of a set left after the hub collapse: Yh is
// the set's edges left after dropping every edge that touches one of its
// propLiftedHubDrop highest-degree nodes. Only a node with degree >= 2 is
// a hub (five unrelated edges are Yh 5); equal degrees go to the smaller
// key. One degree array serves every set (the tab's hours, the badge's
// window): count leaves it zeroed.
type propHubs struct {
	deg []int32
	raw []propNodeKey
}

func newPropHubs(r *propResolver) propHubs {
	return propHubs{deg: make([]int32, len(r.nodes)), raw: r.raw}
}

// count is Yh of the edges es, given as indices into ends (each edge's two
// node indices). The helpers are closures over locals, not methods: bump
// runs twice per edge-hour, and as a method it was not inlined (the tab's
// request at an opening was ~15 % slower, single core).
func (h propHubs) count(ends [][2]int32, es []int32) int {
	if len(es) == 0 {
		return 0
	}
	deg, raw := h.deg, h.raw
	better := func(a, b int32) bool { // a ranks above b
		if deg[a] != deg[b] {
			return deg[a] > deg[b]
		}
		return string(raw[a][:]) < string(raw[b][:])
	}
	var hubs [propLiftedHubDrop]int32
	nHubs := 0
	// bump counts one more edge at n and keeps hubs the top nodes of
	// degree >= 2. Degrees only grow within a set, so only n can enter
	// the top or move up in it.
	bump := func(n int32) {
		deg[n]++
		if deg[n] < 2 {
			return
		}
		j := -1
		for k := 0; k < nHubs; k++ {
			if hubs[k] == n {
				j = k
				break
			}
		}
		if j < 0 {
			if nHubs < len(hubs) {
				j = nHubs
				nHubs++
			} else if better(n, hubs[nHubs-1]) {
				j = nHubs - 1
			} else {
				return
			}
		}
		for ; j > 0 && better(n, hubs[j-1]); j-- {
			hubs[j] = hubs[j-1]
		}
		hubs[j] = n
	}
	for _, vi := range es {
		e := &ends[vi]
		bump(e[0])
		bump(e[1])
	}
	hubEdges := 0
	for _, vi := range es {
		e := &ends[vi]
		hub := false
		for _, x := range hubs[:nHubs] {
			if x == e[0] || x == e[1] {
				hub = true
				break
			}
		}
		if !hub {
			hubEdges++
		}
	}
	for _, vi := range es {
		e := &ends[vi]
		deg[e[0]], deg[e[1]] = 0, 0
	}
	return hubEdges
}

// propOpenings returns the runs of lifted hours in the window, merging runs
// separated by at most propOpeningGapHours unlifted hours. An opening that
// runs past either end of the window is clipped to it. The peak hour has
// the most hubEdges (then the most packets, then the earliest);
// distinctEdges and maxKm cover its non-persistent, non-hidden edges;
// maxKm leaves out an edge whose ends are now over propMaxKm apart (#1456).
func propOpenings(buckets []PropagationHour, views []propEdgeView, l propHourList) []PropagationOpening {
	out := []PropagationOpening{}
	var stamp []int32 // view -> 1 + index of the last opening that counted it
	for i := 0; i < len(buckets); i++ {
		if !buckets[i].Lifted {
			continue
		}
		start, end := i, i
		for j := i + 1; j < len(buckets) && j-end-1 <= propOpeningGapHours; j++ {
			if buckets[j].Lifted {
				end = j
			}
		}
		if stamp == nil {
			stamp = make([]int32, len(views))
		}
		o := PropagationOpening{Start: buckets[start].Hour, End: buckets[end].Hour, Hours: end - start + 1}
		peak := -1
		mark := int32(len(out) + 1)
		for h := start; h <= end; h++ {
			b := &buckets[h]
			if peak < 0 || b.HubEdges > buckets[peak].HubEdges ||
				(b.HubEdges == buckets[peak].HubEdges && b.UniquePackets > buckets[peak].UniquePackets) {
				peak = h
			}
			for _, vi := range l.at(h) {
				if stamp[vi] == mark {
					continue
				}
				stamp[vi] = mark
				o.DistinctEdges++
				if km := views[vi].km; !views[vi].implausible && km > o.MaxKm {
					o.MaxKm = km
				}
			}
		}
		o.PeakHour, o.PeakPackets, o.PeakHubEdges = buckets[peak].Hour, buckets[peak].UniquePackets, buckets[peak].HubEdges
		out = append(out, o)
		i = end
	}
	return out
}

// propParseRange validates a from/to request (#1111 M2a): RFC3339 whole
// UTC hours, inclusive, to >= from, both within the last maxHours hours at
// now. It returns the hours since the epoch or an error message.
func propParseRange(fromS, toS string, maxHours int, now time.Time) (fromHour, toHour int32, errMsg string) {
	if fromS == "" || toS == "" {
		return 0, 0, "from and to must be given together"
	}
	parse := func(v string) (int32, bool) {
		t, err := time.Parse(time.RFC3339Nano, v)
		if err != nil || t.Nanosecond() != 0 || t.Unix()%3600 != 0 {
			return 0, false
		}
		if _, off := t.Zone(); off != 0 || !strings.HasSuffix(v, "Z") {
			return 0, false // only UTC ("Z"), as the response echoes
		}
		return int32(t.Unix() / 3600), true
	}
	fromHour, ok1 := parse(fromS)
	toHour, ok2 := parse(toS)
	if !ok1 || !ok2 {
		return 0, 0, "from and to must be whole UTC hours in RFC3339 with the Z suffix, e.g. 2026-12-04T09:00:00Z"
	}
	nowHour := int32(now.Unix() / 3600)
	if toHour < fromHour || fromHour < nowHour-int32(maxHours)+1 || toHour > nowHour {
		return 0, 0, "from..to must lie within the last " + strconv.Itoa(maxHours) + " hours, with to >= from"
	}
	return fromHour, toHour, ""
}

// handleAnalyticsPropagation serves GET /api/analytics/propagation?hours=N
// or ?from=&to= (whole UTC hours, #1111 M2a).
func (s *Server) handleAnalyticsPropagation(w http.ResponseWriter, r *http.Request) {
	store := s.store
	if store == nil {
		store = &PacketStore{}
	}
	q := r.URL.Query()
	maxHours, now := store.propMaxHours(), store.propNow()
	var resp PropagationResponse
	var window propWindow
	if q.Has("from") || q.Has("to") {
		if q.Has("hours") {
			writeError(w, http.StatusBadRequest, "use either hours or from/to")
			return
		}
		from, to, msg := propParseRange(q.Get("from"), q.Get("to"), maxHours, now)
		if msg != "" {
			writeError(w, http.StatusBadRequest, msg)
			return
		}
		resp, window = propNewRangeResponse(from, to, maxHours, now)
	} else {
		hours := propDefaultHours
		if v := q.Get("hours"); v != "" {
			n, err := strconv.Atoi(v)
			if err != nil {
				writeError(w, http.StatusBadRequest, "hours must be an integer")
				return
			}
			hours = n
		}
		resp, window = propNewResponse(hours, maxHours, now)
	}
	resp, err := store.propServe(r.Context(), resp, window, propParseLinkSelection(q.Get("sort"), q.Get("nodes")))
	propWriteResponse(w, resp, err)
}

// propWriteResponse writes resp, or 503 when the request's context ended
// while it waited for a judgement (the client is usually gone by then).
func propWriteResponse(w http.ResponseWriter, resp PropagationResponse, err error) {
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, "request cancelled")
		return
	}
	writeJSON(w, resp)
}
