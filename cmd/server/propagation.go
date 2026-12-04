package main

import (
	"math"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"sync"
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
//   - each end resolves UNIQUELY against every known key: all nodes of any
//     role with or without a position, every observer id, both blacklists
//     and the hidden-identity snapshot (#1023). The one match must be a
//     positioned repeater or room;
//   - an edge is long at >= propLongHopKm and dropped above propMaxKm.
//
// Classification runs at ingest, inside the store's existing write lock
// (bulk loads per transmission, live polls per observation), never per
// request. Paths are walked in place (propHopIter: no encoding/json, no
// allocation) and prefixes are packed into a uint64 for the lookup. The
// state is bounded: propEdgeCap edges with batch LRU by lastSeen, a ring of
// propRingHours hourly buckets, at most propNodeCap short-neighbour node
// rows and propTxMarkCap per-transmission dedup entries.
//
// GET /api/analytics/propagation reads that state under propagationIndex.mu
// only (no s.mu, no SQL) and copies what it needs; names, the hidden check,
// sorting and JSON happen after the lock is released.

const (
	propLongHopKm      = 150.0
	propMaxKm          = 700.0
	propShortNbrKm     = 100.0 // a "neighbour" for the suspect rule
	propEdgeCap        = 5000
	propEdgeEvictBatch = propEdgeCap / 10
	propRingHours      = 384  // 16 days: 14 persistent days plus the current one
	propNodeCap        = 5000 // short-neighbour rows (~3x today's node count)
	propTxMarkCap      = 2048 // per-tx dedup entries; a miss is recomputed

	// Persistent edge (owner decision 1): seen on >= 7 of the last 14 UTC
	// days, today included.
	propPersistMinDays    = 7
	propPersistWindowDays = 14
	// Suspect edge (owner decision 3): an endpoint without a neighbour under
	// propShortNbrKm in >= 80 % of >= 4 of the edge's hours. Listed, not
	// excluded.
	propSuspectMinHours = 4
	propSuspectShareNum = 4 // 4/5 = 80 %
	propSuspectShareDen = 5

	propDefaultHours = 168
	propMaxHours     = propPersistWindowDays * 24
	propListLimit    = 50

	propSNRMin  = -24 // 1 dB bins, -24..+23 dB
	propSNRBins = 48

	// "Lifted conditions now" (owner decision 2). Defined here so M3 and its
	// customizer entry share one source; nothing in M1 evaluates them.
	propLiftedWindowMinutes = 60
	propLiftedMinPackets    = 10 // X
	propLiftedMinHubEdges   = 5  // Yh, after the hub collapse
	propLiftedHubDrop       = 2  // edges touching the top-2 degree nodes are dropped
)

// propHourBits is a 384-hour presence ring: bit h%384 is hour h, valid for
// hours in (last-384, last]. Hours are UTC hours since the Unix epoch.
type propHourBits struct {
	w    [propRingHours / 64]uint64
	last int32
}

// set marks hour h and reports whether the bit was newly set. An hour older
// than the ring holds is ignored.
func (b *propHourBits) set(h int32) bool {
	switch {
	case b.last == 0:
		b.last = h
	case h > b.last:
		if h-b.last >= propRingHours {
			b.w = [propRingHours / 64]uint64{}
		} else {
			for x := b.last + 1; x <= h; x++ {
				i := uint32(x) % propRingHours
				b.w[i/64] &^= 1 << (i % 64)
			}
		}
		b.last = h
	case h <= b.last-propRingHours:
		return false
	}
	i := uint32(h) % propRingHours
	if b.w[i/64]&(1<<(i%64)) != 0 {
		return false
	}
	b.w[i/64] |= 1 << (i % 64)
	return true
}

func (b *propHourBits) has(h int32) bool {
	if b.last == 0 || h > b.last || h <= b.last-propRingHours {
		return false
	}
	i := uint32(h) % propRingHours
	return b.w[i/64]&(1<<(i%64)) != 0
}

// each calls fn for every set hour in [from, to], oldest first.
func (b *propHourBits) each(from, to int32, fn func(h int32)) {
	if b.last == 0 {
		return
	}
	if to > b.last {
		to = b.last
	}
	if lo := b.last - propRingHours + 1; from < lo {
		from = lo
	}
	for h := from; h <= to; h++ {
		i := uint32(h) % propRingHours
		w := b.w[i/64]
		if w == 0 {
			// skip to the next word boundary
			h += int32(63 - i%64)
			continue
		}
		if w&(1<<(i%64)) != 0 {
			fn(h)
		}
	}
}

// propNodeKey is a public key's 32 raw bytes: a map key without a pointer
// (nothing for the GC to scan) that keeps no node-snapshot string alive.
type propNodeKey [32]byte

type propEdgeKey struct{ a, b propNodeKey } // a < b

type propEdge struct {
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
	mu      sync.RWMutex
	r       *propResolver
	edges   map[propEdgeKey]*propEdge
	ring    [propRingHours]propBucket
	short   map[propNodeKey]*propHourBits // node -> hours with a neighbour < propShortNbrKm
	marks   map[int][]propEdgeKey         // tx ID -> long edges already counted for it
	pairs   []propPair                    // scratch
	pairs2  []propPair                    // scratch (rebuild)
	resBuf  []int32                       // scratch: resolved hops of one path
	txEdges []propEdgeKey                 // scratch (bulk)
	evicted uint64                        // edges dropped by the LRU cap
}

func newPropagationIndex() *propagationIndex {
	return &propagationIndex{
		edges: make(map[propEdgeKey]*propEdge, 256),
		short: make(map[propNodeKey]*propHourBits, 256),
		marks: make(map[int][]propEdgeKey, 256),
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
	first     *nodeInfo
	nNodes    int
	nObs      int
	hidEpoch  uint64
	hidKeys   int
	vis       visibilityGen
	hasConfig bool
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
	add := func(pk string, idx int32) {
		if _, dup := keys[pk]; dup {
			return
		}
		keys[pk] = struct{}{}
		for l := 4; l <= 8 && l <= len(pk); l += 2 {
			p, ok := propHexKey(pk[:l])
			if !ok {
				return
			}
			if _, taken := r.uniq[p]; taken {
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
	return r
}

// resolve returns the node index of hop, or -1: shorter than 2 bytes, not
// hex, unknown, ambiguous, not a node, not a repeater/room or no position.
func (r *propResolver) resolve(hop string) int32 {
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
	n := &r.nodes[idx]
	if !n.HasGPS || !canAppearInPath(n.Role) || !r.rawOK[idx] {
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

// propResolverLocked returns the resolver for nodes, rebuilt when the node
// snapshot, the observer set, the hidden-identity snapshot or the config
// visibility changed. nil without a node snapshot. Caller holds s.mu (it
// reads byObserver) and prop.mu.
func (s *PacketStore) propResolverLocked(nodes []nodeInfo) *propResolver {
	if len(nodes) == 0 {
		return nil
	}
	ix := s.prop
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
	if r := ix.r; r != nil && r.first == &nodes[0] && r.nNodes == len(nodes) && r.nObs == len(s.byObserver) &&
		r.hidEpoch == hidEpoch && r.hidKeys == hidKeys && r.vis == vis && r.hasConfig == (s.config != nil) {
		return r
	}
	ids := make([]string, 0, len(s.byObserver))
	for id := range s.byObserver {
		if id != "" {
			ids = append(ids, id)
		}
	}
	extra := make(map[string]struct{}, len(hidPK))
	for k := range hidPK {
		extra[k] = struct{}{}
	}
	if s.config != nil {
		hiddenConfigKeys(s.config, extra)
	}
	r := newPropResolver(nodes, ids, extra)
	r.nObs, r.hidEpoch, r.hidKeys, r.vis, r.hasConfig = len(s.byObserver), hidEpoch, hidKeys, vis, s.config != nil
	ix.r = r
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

func propHasKey(list []propEdgeKey, k propEdgeKey) bool {
	for _, x := range list {
		if x == k {
			return true
		}
	}
	return false
}

// applyPairs folds one observation's pairs into the index. txEdges holds
// the long edges already counted for this transmission; a new one is
// appended and counted. Returns the updated list.
func (ix *propagationIndex) applyPairs(r *propResolver, pairs []propPair, hour int32, ts int64, txEdges []propEdgeKey) []propEdgeKey {
	for _, p := range pairs {
		if p.km < propShortNbrKm {
			if !p.obsEdge {
				ix.markShort(r.raw[p.a], hour)
				ix.markShort(r.raw[p.b], hour)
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
		e.hours.set(hour)
		if p.obsEdge {
			if swapped {
				e.obsSide |= 1 // b (the observer) sorted first
			} else {
				e.obsSide |= 2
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
		if !propHasKey(txEdges, k) {
			txEdges = append(txEdges, k)
			e.packets++
		} else if e.packets == 0 {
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

func (ix *propagationIndex) markShort(pk propNodeKey, hour int32) {
	hb := ix.short[pk]
	if hb == nil {
		if len(ix.short) >= propNodeCap {
			ix.evictShort(propNodeCap / 10)
		}
		hb = &propHourBits{}
		ix.short[pk] = hb
	}
	hb.set(hour)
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
	}
}

func (ix *propagationIndex) evictShort(n int) {
	type kv struct {
		k    propNodeKey
		last int32
	}
	all := make([]kv, 0, len(ix.short))
	for k, hb := range ix.short {
		all = append(all, kv{k, hb.last})
	}
	sort.Slice(all, func(i, j int) bool { return all[i].last < all[j].last })
	for i := 0; i < n && i < len(all); i++ {
		delete(ix.short, all[i].k)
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

func propTxTime(tx *StoreTx) (hour int32, ts int64, ok bool) {
	ts, ok = propParseUnix(tx.FirstSeen)
	if !ok || ts <= 0 {
		return 0, 0, false
	}
	return int32(ts / 3600), ts, true
}

// addTx classifies a complete transmission (bulk load).
func (ix *propagationIndex) addTx(r *propResolver, tx *StoreTx) {
	hour, ts, ok := propTxTime(tx)
	if !ok {
		return
	}
	edges := ix.txEdges[:0]
	for _, o := range tx.Observations {
		ix.pairs = ix.classifyObs(r, tx, o, ix.pairs[:0])
		if len(ix.pairs) > 0 {
			edges = ix.applyPairs(r, ix.pairs, hour, ts, edges)
		}
	}
	if len(edges) > 0 {
		if b := ix.bucket(hour); b != nil {
			b.packets++
		}
		ix.remember(tx.ID, append([]propEdgeKey(nil), edges...))
	}
	ix.txEdges = edges[:0]
}

// addObs classifies one new observation of tx (live ingest). The long edges
// tx already counted come from its mark; without one (evicted, or never
// long) and only when o itself has a long edge, they are recomputed from
// tx's other observations without counting them again.
func (ix *propagationIndex) addObs(r *propResolver, tx *StoreTx, o *StoreObs, pending map[*StoreObs]struct{}) {
	hour, ts, ok := propTxTime(tx)
	if !ok {
		return
	}
	ix.pairs = ix.classifyObs(r, tx, o, ix.pairs[:0])
	if len(ix.pairs) == 0 {
		return
	}
	prior, marked := ix.marks[tx.ID]
	if !marked && propHasLong(ix.pairs) {
		for _, other := range tx.Observations {
			if other == o {
				continue
			}
			if _, later := pending[other]; later {
				continue // added by the same poll, classified after o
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
	}
	before := len(prior)
	edges := ix.applyPairs(r, ix.pairs, hour, ts, prior)
	if len(edges) > before || (!marked && len(edges) > 0) {
		if before == 0 && len(edges) > 0 {
			if b := ix.bucket(hour); b != nil {
				b.packets++
			}
		}
		ix.remember(tx.ID, edges)
	}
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
	if r == nil {
		return
	}
	for _, tx := range txs {
		s.prop.addTx(r, tx)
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
	s.prop.mu.Lock()
	defer s.prop.mu.Unlock()
	r := s.propResolverLocked(nodes)
	if r == nil {
		return
	}
	s.prop.addObsBatch(r, added)
}

// addObsBatch classifies the observations one live poll added. They are
// all in tx.Observations already, so the ones not classified yet are kept
// in pending: addObs must not take them for counted ones (review F1).
func (ix *propagationIndex) addObsBatch(r *propResolver, added []propObsRef) {
	var pending map[*StoreObs]struct{}
	if len(added) > 1 {
		pending = make(map[*StoreObs]struct{}, len(added))
		for _, a := range added {
			pending[a.obs] = struct{}{}
		}
	}
	for _, a := range added {
		delete(pending, a.obs)
		ix.addObs(r, a.tx, a.obs, pending)
	}
}

// ---- request ----

// PropagationResponse is GET /api/analytics/propagation (#1111 M1).
type PropagationResponse struct {
	Hours           int               `json:"hours"`
	GeneratedAt     string            `json:"generatedAt"`
	Rules           PropagationRules  `json:"rules"`
	Buckets         []PropagationHour `json:"buckets"`
	TopEdges        []PropagationEdge `json:"topEdges"`
	PersistentEdges []PropagationEdge `json:"persistentEdges"`
	SuspectEdges    []PropagationEdge `json:"suspectEdges"`
	WithheldEdges   int               `json:"withheldEdges"`
	TrackedEdges    int               `json:"trackedEdges"`
	EvictedEdges    uint64            `json:"evictedEdges"`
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
}

// PropagationHour is one UTC hour of the window.
type PropagationHour struct {
	Hour            string  `json:"hour"`
	UniquePackets   int     `json:"uniquePackets"`
	Edges           int     `json:"edges"`
	PersistentEdges int     `json:"persistentEdges"`
	MaxKm           float64 `json:"maxKm"`
}

// PropagationEndpoint is one end of a long edge.
type PropagationEndpoint struct {
	PublicKey string  `json:"publicKey"`
	Name      string  `json:"name"`
	Role      string  `json:"role"`
	Lat       float64 `json:"lat"`
	Lon       float64 `json:"lon"`
	Observer  bool    `json:"observer"`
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

func propRules() PropagationRules {
	return PropagationRules{
		LongHopKm: propLongHopKm, MaxKm: propMaxKm, MinPrefixBytes: 2,
		PersistentMinDays: propPersistMinDays, PersistentWindowDays: propPersistWindowDays,
		SuspectNeighbourKm: propShortNbrKm, SuspectMinHours: propSuspectMinHours,
		SuspectShare: float64(propSuspectShareNum) / float64(propSuspectShareDen),
		EdgeCap:      propEdgeCap,
	}
}

func propClampHours(h int) int {
	if h < 1 {
		return 1
	}
	if h > propMaxHours {
		return propMaxHours
	}
	return h
}

func (s *PacketStore) propNow() time.Time {
	if s.propClock != nil {
		return s.propClock()
	}
	return time.Now()
}

// propEdgeView is what a request copies of one edge under the lock.
type propEdgeView struct {
	k                  propEdgeKey
	km                 float32
	obsSide            uint8
	packets            uint32
	first, last        int64
	median             float64
	hasMedian          bool
	snrN               uint32
	days, hours, isol  int
	persistent, suspct bool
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

// isolated reports whether hour h has an endpoint (not the observer end)
// without a short neighbour.
func (ix *propagationIndex) isolated(k propEdgeKey, obsSide uint8, h int32) bool {
	if obsSide&1 == 0 {
		if hb := ix.short[k.a]; hb == nil || !hb.has(h) {
			return true
		}
	}
	if obsSide&2 == 0 {
		if hb := ix.short[k.b]; hb == nil || !hb.has(h) {
			return true
		}
	}
	return false
}

// GetPropagation answers GET /api/analytics/propagation for the last hours
// UTC hours (clamped to 1..propMaxHours). It reads the index under its own
// read lock: no s.mu, no SQL.
func (s *PacketStore) GetPropagation(hours int) PropagationResponse {
	hours = propClampHours(hours)
	now := s.propNow().UTC()
	nowHour := int32(now.Unix() / 3600)
	fromHour := nowHour - int32(hours) + 1
	fromUnix := int64(fromHour) * 3600
	nowDay := nowHour / 24
	persistFrom := (nowDay - propPersistWindowDays + 1) * 24
	resp := PropagationResponse{
		Hours: hours, GeneratedAt: now.Format(time.RFC3339), Rules: propRules(),
		Buckets:  make([]PropagationHour, hours),
		TopEdges: []PropagationEdge{}, PersistentEdges: []PropagationEdge{}, SuspectEdges: []PropagationEdge{},
	}
	ix := s.prop
	if ix == nil {
		propFillHours(resp.Buckets, fromHour)
		return resp
	}
	var r *propResolver
	views := make([]propEdgeView, 0, 64)
	hidden := s.hiddenRowPredicate()
	ix.mu.RLock()
	r = ix.r
	resp.TrackedEdges = len(ix.edges)
	resp.EvictedEdges = ix.evicted
	for i := range ix.ring {
		b := &ix.ring[i]
		if b.hour >= fromHour && b.hour <= nowHour && b.hour != 0 {
			hb := &resp.Buckets[b.hour-fromHour]
			hb.UniquePackets = int(b.packets)
		}
	}
	for k, e := range ix.edges {
		// Hidden identities (#1023) are left out of every list and of the
		// hourly edges / maxKm; uniquePackets still counts their packets.
		from, okA := propEndpoint(r, k.a, false)
		to, okB := propEndpoint(r, k.b, false)
		visible := okA && okB && !hidden.hidesIdentity(from.PublicKey, from.Name) && !hidden.hidesIdentity(to.PublicKey, to.Name)
		days := 0
		lastDay := int32(-1)
		hoursN, isol := 0, 0
		e.hours.each(persistFrom, nowHour, func(h int32) {
			if d := h / 24; d != lastDay {
				days++
				lastDay = d
			}
			hoursN++
			if ix.isolated(k, e.obsSide, h) {
				isol++
			}
		})
		persistent := days >= propPersistMinDays
		if !visible {
			if e.last >= fromUnix {
				resp.WithheldEdges++
			}
			continue
		}
		km := math.Round(float64(e.km)*10) / 10
		e.hours.each(fromHour, nowHour, func(h int32) {
			hb := &resp.Buckets[h-fromHour]
			hb.Edges++
			if persistent {
				hb.PersistentEdges++
			}
			if km > hb.MaxKm {
				hb.MaxKm = km
			}
		})
		if e.last < fromUnix {
			continue
		}
		v := propEdgeView{k: k, km: e.km, obsSide: e.obsSide, packets: e.packets, first: e.first, last: e.last,
			snrN: e.snrN, days: days, hours: hoursN, isol: isol, persistent: persistent}
		v.median, v.hasMedian = e.median()
		v.suspct = hoursN >= propSuspectMinHours && isol*propSuspectShareDen >= hoursN*propSuspectShareNum
		views = append(views, v)
	}
	ix.mu.RUnlock()
	propFillHours(resp.Buckets, fromHour)

	sort.Slice(views, func(i, j int) bool {
		a, b := &views[i], &views[j]
		if a.packets != b.packets {
			return a.packets > b.packets
		}
		if a.km != b.km {
			return a.km > b.km
		}
		if a.k.a != b.k.a {
			return string(a.k.a[:]) < string(b.k.a[:])
		}
		return string(a.k.b[:]) < string(b.k.b[:])
	})
	for i := range views {
		v := &views[i]
		listTop := !v.persistent && len(resp.TopEdges) < propListLimit
		listPersistent := v.persistent && len(resp.PersistentEdges) < propListLimit
		listSuspect := v.suspct && len(resp.SuspectEdges) < propListLimit
		if !listTop && !listPersistent && !listSuspect {
			continue
		}
		from, _ := propEndpoint(r, v.k.a, v.obsSide&1 != 0)
		to, _ := propEndpoint(r, v.k.b, v.obsSide&2 != 0)
		out := PropagationEdge{
			From: from, To: to, Km: math.Round(float64(v.km)*10) / 10, Packets: int(v.packets),
			FirstSeen: time.Unix(v.first, 0).UTC().Format(time.RFC3339), LastSeen: time.Unix(v.last, 0).UTC().Format(time.RFC3339),
			SnrSamples: int(v.snrN), DaysSeen: v.days, HoursSeen: v.hours, IsolatedHours: v.isol,
			Persistent: v.persistent, Suspect: v.suspct,
		}
		if v.hasMedian {
			m := v.median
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
	return resp
}

func propFillHours(b []PropagationHour, fromHour int32) {
	for i := range b {
		b[i].Hour = time.Unix(int64(fromHour+int32(i))*3600, 0).UTC().Format(time.RFC3339)
	}
}

// propEndpoint describes a node of the resolver snapshot; ok=false when the
// key is no longer in it (the edge is then withheld: nothing to show).
func propEndpoint(r *propResolver, k propNodeKey, observer bool) (PropagationEndpoint, bool) {
	if r == nil {
		return PropagationEndpoint{}, false
	}
	idx, ok := r.byRaw[k]
	if !ok {
		return PropagationEndpoint{}, false
	}
	n := &r.nodes[idx]
	return PropagationEndpoint{PublicKey: r.pks[idx], Name: n.Name, Role: n.Role, Lat: n.Lat, Lon: n.Lon, Observer: observer}, true
}

// handleAnalyticsPropagation serves GET /api/analytics/propagation?hours=N.
func (s *Server) handleAnalyticsPropagation(w http.ResponseWriter, r *http.Request) {
	hours := propDefaultHours
	if v := r.URL.Query().Get("hours"); v != "" {
		n, err := strconv.Atoi(v)
		if err != nil {
			writeError(w, http.StatusBadRequest, "hours must be an integer")
			return
		}
		hours = n
	}
	if s.store == nil {
		writeJSON(w, (&PacketStore{}).GetPropagation(hours))
		return
	}
	writeJSON(w, s.store.GetPropagation(hours))
}
