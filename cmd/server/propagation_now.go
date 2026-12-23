package main

import (
	"log"
	"net/http"
	"sync"
	"time"
)

// "Lifted conditions now" (#1111 M3).
//
// GET /api/analytics/propagation/now tells whether the last hour looks like
// a tropospheric opening, with the owner's thresholds (decision 2, gate met
// 2026-12-22): at least propLiftedMinPackets (X) transmissions with a long
// hop and at least propLiftedMinHubEdges (Yh) distinct long edges after
// the hub collapse, persistent and hidden edges excluded from both.
//
// The hour index (1-hour buckets) cannot answer for a sliding hour, so live
// ingest also records each long edge a transmission is counted over in a
// ring of propNowSlots slots of propNowSlotMinutes, by the transmission's
// first_seen: (transmission, edge) pairs and the slot's distinct edges.
// The window is the current slot and the five before it (50 to 60
// minutes). The pairs are recorded exactly where the hour index counts an
// edge for a transmission for the first time (addObs), so a transmission
// heard by many observers is one pair per edge.
//
// Only live polls feed the ring (propIngestObsLocked), never a bulk load,
// a background fill or the history walk: the badge is about the last hour
// as this process heard it. State is unknown until propNowHeldSeconds of
// live ingest are held, again after a poll that could not be classified
// (no complete node snapshot) or a pause of propNowStaleSeconds, while
// nothing has been ingested for propNowStaleSeconds, and while the history
// walk still runs (persistent edges are not known before it ends).
//
// Ingest cost: a few compares per live poll, and per new (transmission,
// long edge) pair a scan of the slot's edge prefixes (at most
// propNowSlotEdgeCap uint64s). The slot slices keep their capacity when a
// slot is reused, so the steady state allocates nothing. A request copies
// the window's slots under prop.mu (read) and counts after releasing it:
// O(pairs + edges in the window). Every Map and Live client polls this, so
// the answer is cached for propNowCacheTTL under one key.

const (
	propNowSlotMinutes  = 10
	propNowSlotSeconds  = propNowSlotMinutes * 60
	propNowSlots        = propLiftedWindowMinutes / propNowSlotMinutes
	propNowSlotEdgeCap  = 1000 // distinct long edges per slot
	propNowSlotPairCap  = 2000 // (transmission, edge) pairs per slot
	propNowHeldSeconds  = propLiftedWindowMinutes * 60
	propNowStaleMinutes = 15
	propNowStaleSeconds = propNowStaleMinutes * 60
	propNowCacheTTL     = 60 * time.Second

	propNowLifted  = "lifted"
	propNowNormal  = "normal"
	propNowUnknown = "unknown"
)

// propNowPair is one transmission counted over one long edge: edge indexes
// the slot's edges.
type propNowPair struct {
	tx   int
	edge int32
}

// propNowSlot is one 10-minute slot: its distinct long edges (pfx[i] is a
// short form of edges[i] for the scan) and its pairs. full is set when the
// cap dropped an edge or a pair, so the slot's counts are lower bounds.
type propNowSlot struct {
	slot  int32 // 10-minute slots since the epoch; 0 = never used
	full  bool
	edges []propEdgeKey
	pfx   []uint64
	pairs []propNowPair
}

// propNowRing is the live ring and the live polls' times (unix seconds):
// from is when the held stretch began (0 = none), last the latest poll.
// Under prop.mu.
type propNowRing struct {
	slots      [propNowSlots]propNowSlot
	from, last int64
}

func propNowSlotOf(unix int64) int32 { return int32(unix / propNowSlotSeconds) }

func propNowKeyPfx(k *propEdgeKey) uint64 { return propKeyPfx(&k.a) ^ propKeyPfx(&k.b)<<1 }

// at is the slot for writing: a newer slot takes its ring place and starts
// empty, keeping the slices' capacity; nil for a slot older than the one
// in its place.
func (r *propNowRing) at(slot int32) *propNowSlot {
	sl := &r.slots[uint32(slot)%propNowSlots]
	if sl.slot != slot {
		if slot < sl.slot {
			return nil
		}
		*sl = propNowSlot{slot: slot, edges: sl.edges[:0], pfx: sl.pfx[:0], pairs: sl.pairs[:0]}
	}
	return sl
}

// add records that transmission tx was counted over edge k in slot.
func (r *propNowRing) add(slot int32, tx int, k propEdgeKey) {
	sl := r.at(slot)
	if sl == nil {
		return
	}
	p := propNowKeyPfx(&k)
	ei := -1
	for i, x := range sl.pfx {
		if x == p && sl.edges[i] == k {
			ei = i
			break
		}
	}
	if ei < 0 {
		if len(sl.edges) >= propNowSlotEdgeCap {
			sl.fill()
			return
		}
		ei = len(sl.edges)
		sl.edges = append(sl.edges, k)
		sl.pfx = append(sl.pfx, p)
	}
	if len(sl.pairs) >= propNowSlotPairCap {
		sl.fill()
		return
	}
	sl.pairs = append(sl.pairs, propNowPair{tx: tx, edge: int32(ei)})
}

// fill marks the slot full; the first time, it logs it (at most once per
// slot, every 10 minutes): its counts are lower bounds from then on. The
// caps are far above what an opening has shown (about 50 long-hop
// transmissions per 10 minutes at the busiest), so this should never log.
func (sl *propNowSlot) fill() {
	if !sl.full {
		sl.full = true
		log.Printf("[propagation] now: 10-minute slot %d full (%d edges, %d pairs); the badge counts are lower bounds", sl.slot, len(sl.edges), len(sl.pairs))
	}
}

// addTx records the edges tx was just counted over, in the slot of its
// first_seen. A first_seen ahead of the clock goes to the current slot;
// one before the window is dropped.
func (r *propNowRing) addTx(tx *StoreTx, edges []propEdgeKey, nowSlot int32) {
	_, ts, ok := propTxTime(tx)
	if !ok {
		return
	}
	slot := propNowSlotOf(ts)
	if slot > nowSlot {
		slot = nowSlot
	} else if slot <= nowSlot-propNowSlots {
		return
	}
	for _, k := range edges {
		r.add(slot, tx.ID, k)
	}
}

// poll notes a live poll at now; ok=false is one that could not be
// classified. Either that, a pause of propNowStaleSeconds or the clock
// stepping back a slot or more (the slots ahead of it would be lost from
// the window) starts the held stretch again.
func (r *propNowRing) poll(now int64, ok bool) {
	switch {
	case !ok:
		r.from = 0
		return
	case r.from == 0 || now-r.last >= propNowStaleSeconds || r.last-now >= propNowSlotSeconds:
		r.from = now
	}
	r.last = now
}

// PropagationNowResponse is GET /api/analytics/propagation/now (#1111 M3).
type PropagationNowResponse struct {
	Lifted        bool                     `json:"lifted"`
	State         string                   `json:"state"`
	WindowMinutes int                      `json:"windowMinutes"`
	Packets       int                      `json:"packets"`
	HubEdges      int                      `json:"hubEdges"`
	Thresholds    PropagationNowThresholds `json:"thresholds"`
	EvaluatedAt   string                   `json:"evaluatedAt"`
}

// PropagationNowThresholds echoes the badge's fixed settings.
type PropagationNowThresholds struct {
	MinPackets   int `json:"minPackets"`
	MinHubEdges  int `json:"minHubEdges"`
	HubDrop      int `json:"hubDrop"`
	SlotMinutes  int `json:"slotMinutes"`
	StaleMinutes int `json:"staleMinutes"`
}

// propNowCache is the single-key cache of the answer. mu is held while the
// answer is computed, so a burst of clients computes it once. It nests
// outside prop.mu and is never taken by ingest.
type propNowCache struct {
	mu   sync.Mutex
	at   time.Time
	resp PropagationNowResponse
	runs int // computations (tests)
}

// propNowEdge is a request's copy of one slot edge.
type propNowEdge struct {
	k       propEdgeKey
	hours   propHourBits
	obsSide uint8
	ok      bool // still in the edge map
}

// propNowSnap is a request's copy of the window's slots: pairs index
// edges, which holds every slot's edges in turn (an edge heard in two
// slots is there twice).
type propNowSnap struct {
	r          *propResolver
	from, last int64
	edges      []propNowEdge
	pairs      []propNowPair
}

// nowSnapshot copies the slots of the window ending with nowSlot, and each
// of their edges' hour ring and observer ends, under mu (read).
func (ix *propagationIndex) nowSnapshot(nowSlot int32) propNowSnap {
	ix.mu.RLock()
	defer ix.mu.RUnlock()
	sn := propNowSnap{r: ix.r, from: ix.now.from, last: ix.now.last}
	inWindow := func(sl *propNowSlot) bool { return sl.slot > nowSlot-propNowSlots && sl.slot <= nowSlot }
	ne, np := 0, 0
	for i := range ix.now.slots {
		if sl := &ix.now.slots[i]; inWindow(sl) {
			ne += len(sl.edges)
			np += len(sl.pairs)
		}
	}
	sn.edges = make([]propNowEdge, 0, ne)
	sn.pairs = make([]propNowPair, 0, np)
	for i := range ix.now.slots {
		sl := &ix.now.slots[i]
		if !inWindow(sl) {
			continue
		}
		base := int32(len(sn.edges))
		for _, k := range sl.edges {
			c := propNowEdge{k: k}
			if e := ix.edges[k]; e != nil {
				c.hours, c.obsSide, c.ok = e.hours, e.obsSide, true
			}
			sn.edges = append(sn.edges, c)
		}
		for _, p := range sl.pairs {
			sn.pairs = append(sn.pairs, propNowPair{tx: p.tx, edge: base + p.edge})
		}
	}
	return sn
}

// count returns X and Yh of a snapshot at now: the distinct transmissions
// counted over an edge that is neither persistent nor hidden, and the
// distinct such edges after the hub collapse. No lock.
func (sn *propNowSnap) count(hidden *hiddenPredicate, now time.Time) (packets, hubEdges int) {
	r := sn.r
	if r == nil || len(sn.pairs) == 0 {
		return 0, 0
	}
	nowHour := int32(now.Unix() / 3600)
	persistFrom := propPersistFrom(nowHour)
	first := make(map[propEdgeKey]int32, len(sn.edges))
	keep := make([]bool, len(sn.edges))
	var ends [][2]int32
	var es []int32
	for i := range sn.edges {
		e := &sn.edges[i]
		if j, seen := first[e.k]; seen {
			keep[i] = keep[j]
			continue
		}
		first[e.k] = int32(i)
		if !e.ok {
			continue
		}
		ia, okA := propNodeIndex(r, e.k.a)
		ib, okB := propNodeIndex(r, e.k.b)
		if !okA || !okB || !r.visible(ia, now, hidden, e.obsSide&1 != 0) || !r.visible(ib, now, hidden, e.obsSide&2 != 0) {
			continue
		}
		if days, _ := propDaysHours(&e.hours, persistFrom, nowHour); days >= propPersistMinDays {
			continue
		}
		keep[i] = true
		es = append(es, int32(len(ends)))
		ends = append(ends, [2]int32{ia, ib})
	}
	if len(es) == 0 {
		return 0, 0
	}
	txs := make(map[int]struct{}, len(sn.pairs))
	for _, p := range sn.pairs {
		if keep[p.edge] {
			txs[p.tx] = struct{}{}
		}
	}
	return len(txs), newPropHubs(r).count(ends, es)
}

// held reports whether the snapshot holds the whole window of live ingest
// at now, and ingest is not stale.
func (sn *propNowSnap) held(now int64) bool {
	return sn.from != 0 && now-sn.from >= propNowHeldSeconds && now-sn.last < propNowStaleSeconds
}

func propNowThresholds() PropagationNowThresholds {
	return PropagationNowThresholds{
		MinPackets: propLiftedMinPackets, MinHubEdges: propLiftedMinHubEdges, HubDrop: propLiftedHubDrop,
		SlotMinutes: propNowSlotMinutes, StaleMinutes: propNowStaleMinutes,
	}
}

// propNowCompute evaluates the badge now, uncached.
func (s *PacketStore) propNowCompute() PropagationNowResponse {
	return s.propNowComputeAt(s.propNow())
}

func (s *PacketStore) propNowComputeAt(now time.Time) PropagationNowResponse {
	resp := PropagationNowResponse{
		State: propNowUnknown, WindowMinutes: propLiftedWindowMinutes,
		Thresholds: propNowThresholds(), EvaluatedAt: now.UTC().Format(time.RFC3339),
	}
	if s.prop == nil {
		return resp
	}
	// Read before the snapshot: a walk that ends in between is in it only in part.
	loading := s.prop.hist.loading.Load()
	sn := s.prop.nowSnapshot(propNowSlotOf(now.Unix()))
	resp.Packets, resp.HubEdges = sn.count(s.hiddenRowPredicate(), now)
	switch {
	case !sn.held(now.Unix()) || loading:
	case propIsLifted(resp.Packets, resp.HubEdges):
		resp.State, resp.Lifted = propNowLifted, true
	default:
		resp.State = propNowNormal
	}
	return resp
}

// GetPropagationNow answers GET /api/analytics/propagation/now from the
// cache, computing it at most once per propNowCacheTTL.
func (s *PacketStore) GetPropagationNow() PropagationNowResponse {
	if s.prop == nil {
		return s.propNowCompute()
	}
	c := &s.prop.nowCache
	now := s.propNow()
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.runs > 0 && !now.Before(c.at) && now.Sub(c.at) < propNowCacheTTL {
		return c.resp
	}
	c.resp, c.at = s.propNowComputeAt(now), now
	c.runs++
	return c.resp
}

// handleAnalyticsPropagationNow serves GET /api/analytics/propagation/now.
func (s *Server) handleAnalyticsPropagationNow(w http.ResponseWriter, r *http.Request) {
	store := s.store
	if store == nil {
		store = &PacketStore{}
	}
	writeJSON(w, store.GetPropagationNow())
}
