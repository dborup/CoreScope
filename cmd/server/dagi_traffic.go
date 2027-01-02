package main

// #1036 M3 — real traffic across DAGI area boundaries: how many packets
// crossed from one area to another in the store window, beside M1's links
// (dagi_links.go, "links that exist"), and which repeater carried the most.
//
// Firmware (Mesh.cpp routeRecvPacket): a flood forwarder appends its hash
// to the path, so path[i] -> path[i+1] is one over-the-air hop from the
// i-th relay to the next. Two consecutive hops named by the resolver in
// two different areas are one crossing, in the path's direction.
//
// The rules are #951's (relay_graph.go), on the same pieces:
//   - flood only, judged per observation (txRoute.isFloodObservation; a
//     direct path is the remaining planned route, not where a packet went);
//     bridge TX copies are skipped;
//   - hops are named by the propagation resolver (propResolver.resolveRelay,
//     relayResolver): only a 2- or 3-byte hash that fits exactly one
//     relay-capable node. A 1-byte hash is never named. An unnamed hop
//     breaks the chain: nothing is guessed across a gap;
//   - a named repeater is placed by the DAGI membership snapshot (its own
//     advertised position, no point-in-polygon test, no estimated
//     position). One without a position or outside every kommune breaks
//     the chain too;
//   - two placed repeaters further apart than M1's maxKm (areaLinkMaxKm,
//     by M1's haversineKm) are no hop: M1 never counts such a link, and on
//     live data the hop is mostly a hash collision or a wrong position.
//     Counted as tooFar; the packet's other hop pairs still count;
//   - a blacklisted repeater breaks the chain, as M1 withholds its links
//     (counted as withheld). A hidden repeater is counted like any other
//     and never named: the merge (buildAreaLinks) applies the serve-time
//     hidden predicate, so a change of it is never served from a build
//     that named the repeater.
//
// A packet counts once per pair however many observers heard it cross,
// in each direction it crossed. Per pair the repeaters on either end of a
// crossing count the packets they carried across it (rule A, "carried")
// and the packets whose every crossing copy went through them (rule B,
// "sole"). Every hop pair of a flood copy lands in one AreaTrafficTotals
// bucket, so the page says what share could be placed.
//
// Why a walk of its own: #951 builds per anchor on request (one observer's
// or one node's copies, cached for 5 minutes), so there is no pass over the
// whole store to share. The neighbour graph's build (neighbor_graph.go)
// walks every observation every 5 minutes, but it resolves hops by its own
// rules (Jaccard, 1-byte hops) and the plan asked for the resolver #951
// uses, so a hook there would mix two namings of one hop. This is one more
// walk, every areaTrafficInterval (15 min): O(observations × hops) with no
// allocation per hop, measured in BenchmarkAreaTrafficBuild1M.
//
// Locks: copyAreaTrafficTxs takes the store's read lock to copy one header
// per transmission (its observation slice and route state, as the
// neighbour graph does: the fields read off an observation never change
// once it is in the store, and ingest only appends past the copied
// length). The walk runs outside every lock.
//
// Memory: the walk's counters are per area pair and per (pair, repeater on
// a crossing); the published snapshot keeps per pair its counts and its
// areaTrafficTopN repeaters, so it is bounded by the number of area pairs
// (at most 10 + 55 + 4,851).
//
// #1782: the same walk counts, per named repeater, the packets of the last
// 24 h that another repeater passed on after it, for the
// busiest-repeaters lists the DAGI pass ranks (dagi_area_stats.go). It
// rides here because this walk already has each flood copy's hops in path
// order, named by the resolver, outside the lock; the DAGI pass's reverse
// index has no positions. The rules are the walk's: flood only, per
// observation, bridge copies skipped, 1-byte hops never named. A hop after
// the repeater counts when it is a hop, also unnamed or unplaced: another
// repeater carried the packet on, whoever it was, and nothing is guessed
// about who. The store copy marks where the 24 h start (recent), so the
// count adds O(hops) per recent flood copy. #1824 counts relayed on the
// same packets, including both named flood hops and the reverse index's
// resolved hops (which can include 1-byte paths). The counters are bounded
// by the node count. Area traffic still covers the whole store.
//
// Config for later (AGENTS.md rule 8): the interval and areaTrafficTopN as
// server config dagi.links.

import (
	"log"
	"math"
	"runtime/debug"
	"sort"
	"time"
)

const (
	areaTrafficInterval = 15 * time.Minute
	areaTrafficTopN     = 5
)

// AreaTrafficTotals is the traffic part of GET /api/analytics/dagi-links:
// every hop pair of a flood copy in one bucket, and the layer's crossings.
// The counts cover the whole network, also with area=.
type AreaTrafficTotals struct {
	BuiltAt string `json:"builtAt"` // when the walk ran
	Hours   int    `json:"hours"`   // the store window; 0 = unlimited
	// Packets are unique flood packets with at least one hop pair.
	Packets  int `json:"packets"`
	HopPairs int `json:"hopPairs"`
	// Placed: both hops named, in a kommune and at most M1's maxKm
	// (areaLinkMaxKm) apart. Then, in this order of rules: OneByte (a
	// 1-byte hash, never named), Withheld (a blacklisted repeater),
	// Unresolved (a 2- or 3-byte hash that fits no relay or several),
	// Unplaced (named, without a position or outside Denmark), TooFar
	// (both placed, further apart than maxKm: never counted, as M1 never
	// counts such a link).
	Placed      int     `json:"placed"`
	OneByte     int     `json:"oneByte"`
	Withheld    int     `json:"withheld"`
	Unresolved  int     `json:"unresolved"`
	Unplaced    int     `json:"unplaced"`
	TooFar      int     `json:"tooFar"`
	PlacedShare float64 `json:"placedShare"` // Placed / HopPairs, 3 decimals
	// CrossingPackets: unique packets that crossed a border of this layer.
	CrossingPackets int `json:"crossingPackets"`
	// PairsLinksOnly: pairs of this layer with counted links and no
	// traffic; PairsTrafficOnly the reverse.
	PairsLinksOnly   int `json:"pairsLinksOnly"`
	PairsTrafficOnly int `json:"pairsTrafficOnly"`
}

// AreaTraffic is one pair's traffic.
type AreaTraffic struct {
	Packets   int `json:"packets"` // unique packets that crossed between A and B
	AToB      int `json:"aToB"`
	BToA      int `json:"bToA"`
	Repeaters int `json:"repeaters"` // distinct repeaters on its crossings, hidden ones included
	// Busiest carried the most packets across (ties: the lower key); nil
	// when it is a hidden repeater (BusiestWithheld) or there is none.
	// BusiestShare is BusiestPackets / Packets; BusiestSoleShare the
	// share of packets whose every crossing copy went through it.
	Busiest          *AreaLinkNode        `json:"busiest"`
	BusiestWithheld  bool                 `json:"busiestWithheld"`
	BusiestPackets   int                  `json:"busiestPackets"`
	BusiestShare     float64              `json:"busiestShare"`
	BusiestSoleShare float64              `json:"busiestSoleShare"`
	Top              []AreaTrafficCarrier `json:"top"` // at most areaTrafficTopN, by packets
}

// AreaTrafficCarrier is a repeater that carried packets across a pair;
// Node is nil (Hidden) for a hidden repeater.
type AreaTrafficCarrier struct {
	Node      *AreaLinkNode `json:"node"`
	Hidden    bool          `json:"hidden"`
	Packets   int           `json:"packets"`
	SoleShare float64       `json:"soleShare"`
}

// trafficTx is one transmission's header, copied under the store's read
// lock.
type trafficTx struct {
	observations []*StoreObs
	route        txRoute
}

// areaTrafficInput is what a walk reads; nothing else.
type areaTrafficInput struct {
	txs         []trafficTx
	r           *propResolver
	dagi        *dagiMembershipSnapshot
	blacklisted func(pk string) bool // lower-case key; nil: none
	hours       int
	builtAt     time.Time
	// recent is the first of txs in the last dagiAreaWindow (passedFrom
	// on): only those count for passedOn (#1782). 0: all of them.
	recent     int
	passedFrom time.Time
	// Indexed relay hashes for txs[recent:], nil with the index off.
	relays [][]uint64
}

// passedOnCounts holds each repeater's relayed packets of the last 24 h
// (from .. builtAt) and the subset passed on (#1782, #1824). Keyed by
// lower-case key; every named repeater, blacklisted and hidden ones too:
// the DAGI pass that ranks them (dagi_area_stats.go) applies the
// visibility of its own time, so a change of the blacklist or the hidden
// prefixes is answered by that pass, never by this older walk. Bounded by
// the node count. Never changed after the walk.
type passedOnCounts struct {
	builtAt time.Time
	from    time.Time
	byPK    map[string]nodeAreaRelay
}

// areaTrafficRep is a repeater's count on one pair. pk is lower-case.
type areaTrafficRep struct {
	room    bool
	pk      string
	name    string
	at      [dagiLayerCount]int32
	packets int
	sole    int
}

// areaTrafficPair is one pair of features of a layer; a's code < b's.
type areaTrafficPair struct {
	a, b      int32
	packets   int
	ab, ba    int
	repeaters int
	top       []areaTrafficRep // at most areaTrafficTopN, by packets then key
}

// areaTrafficSnapshot is one walk; never changed after.
type areaTrafficSnapshot struct {
	// #1767: room keys resolved in at least one valid flood path in this
	// walk's store window. Rebuilt from scratch, including single-hop paths.
	rooms    map[string]bool
	idx      *dagiIndex
	builtAt  time.Time
	hours    int
	totals   AreaTrafficTotals // without the per-layer fields
	crossing [dagiLayerCount]int
	layers   [dagiLayerCount][]areaTrafficPair // region, landsdel, kommune: by (a, b)
	passedOn *passedOnCounts                   // #1782; never nil
	routes   []areaRoute                       // #1813, by (a, b)
}

// areaRoute is two repeaters (lower-case keys, a < b) next to each other in
// the path of at least areaLinkMinHeard flood packets, both with a position
// (in an area or abroad) and at most areaLinkMaxKm apart (#1813). The later one heard the earlier one, so
// it is a radio link, also when neither was the last hop before an observer
// nor sent the advert: the neighbour graph has only those two.
type areaRoute struct {
	a, b    string
	packets int32
}

// areaRouteMaxTracked bounds the pairs one walk counts (the live network has
// about 6,000); a pair first seen past it is not counted.
const areaRouteMaxTracked = 200000

// routeCounter counts distinct packets per pair of resolver indices. recent
// is a direct-mapped cache in front of the map: the copies of one packet
// repeat the same pairs.
type routeCounter struct {
	ids    map[uint64]int32
	recent [4096]struct {
		key uint64
		id  int32
	}
	list []routeAcc
}

type routeAcc struct {
	key          uint64
	packets, pkt int32 // pkt: the last packet counted
}

// add counts packet pkt (> 0) for the pair x, y (x != y). O(1).
func (c *routeCounter) add(x, y, pkt int32) {
	if x > y {
		x, y = y, x
	}
	k := uint64(uint32(x))<<32 | uint64(uint32(y))
	slot := &c.recent[(k*0x9E3779B97F4A7C15)>>52]
	if slot.key != k { // never 0: x < y
		id, ok := c.ids[k]
		if !ok {
			if len(c.list) >= areaRouteMaxTracked {
				return
			}
			id = int32(len(c.list))
			c.ids[k] = id
			c.list = append(c.list, routeAcc{key: k})
		}
		slot.key, slot.id = k, id
	}
	if r := &c.list[slot.id]; r.pkt != pkt {
		r.pkt = pkt
		r.packets++
	}
}

// routes is the pairs with at least min packets, by key.
func (c *routeCounter) routes(pks []string, min int32) []areaRoute {
	var out []areaRoute
	for _, r := range c.list {
		if r.packets < min {
			continue
		}
		a, b := pks[r.key>>32], pks[uint32(r.key)]
		if a > b {
			a, b = b, a
		}
		out = append(out, areaRoute{a: a, b: b, packets: r.packets})
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].a != out[j].a {
			return out[i].a < out[j].a
		}
		return out[i].b < out[j].b
	})
	return out
}

// Hop classes of the walk; a placed hop is its resolver index (>= 0).
const (
	trHopOneByte    = int32(-1)
	trHopWithheld   = int32(-2)
	trHopUnresolved = int32(-3)
	trHopUnplaced   = int32(-4)
)

type trPairAcc struct {
	layer            DagiLayer
	a, b             int32
	packets, ab, ba  int
	pktStamp, cpStmp int32
	copies           int32 // crossing copies of the current packet
	dir              uint8 // directions of the current packet: 1 a→b, 2 b→a
}

type trRepAcc struct {
	pair             int32
	node             int32
	packets, sole    int
	pktStamp, cpStmp int32
	copies           int32
}

// trafficPos is a placed repeater's position, with the cosine of its
// latitude for hopTooFar's bound (one math.Cos per repeater per walk).
type trafficPos struct{ lat, lon, cosLat float64 }

func newTrafficPos(lat, lon float64) trafficPos {
	return trafficPos{lat: lat, lon: lon, cosLat: math.Cos(lat * math.Pi / 180)}
}

// trKmPerDeg is haversineKm's length of one degree of a meridian.
var trKmPerDeg = haversineKm(0, 0, 1, 0)

// trBoundSlackKm keeps the bounds clear of float rounding: within it of
// maxKm, haversineKm decides.
const trBoundSlackKm = 1e-6

// hopTooFar reports whether two placed repeaters are further apart than
// M1's maxKm by M1's haversineKm. Two exact bounds skip its trig when they
// settle the answer: the latitude difference alone is never longer than
// the great circle (so the hop is too far when it is), and a path along a
// meridian and then a parallel is never shorter (so the hop is short when
// that path is). On real paths most hops are well under 120 km and take
// the second bound. O(1), no allocation.
func hopTooFar(a, b trafficPos) bool {
	dLat, dLon := math.Abs(a.lat-b.lat), math.Abs(a.lon-b.lon)
	lower := dLat * trKmPerDeg
	if lower > areaLinkMaxKm+trBoundSlackKm {
		return true
	}
	if upper := (dLat + dLon*math.Max(math.Min(a.cosLat, b.cosLat), 0)) * trKmPerDeg; upper < areaLinkMaxKm-trBoundSlackKm {
		return false
	}
	return haversineKm(a.lat, a.lon, b.lat, b.lon) > areaLinkMaxKm
}

// copyAreaTrafficTxs copies one header per transmission under the read
// lock: O(transmissions), no observation is copied. recent is the index in
// the copy of the first transmission first seen at or after from (#1782):
// s.packets is sorted by FirstSeen, so a binary search from one second
// early (a fractional FirstSeen sorts before its whole second, as in
// computeDagiAreaStats) and a parse of the few in that second.
// Only recent packets need reverse-index slice headers. Like observations,
// these are safe after unlock: the index appends past the copied length,
// replaces a slice or deletes its entry, never mutates existing elements.
// relayHashes returns either such a slice or a fresh copy of one (#2106).
func (s *PacketStore) copyAreaTrafficTxs(from time.Time) (out []trafficTx, recent int, relays [][]uint64) {
	bound := from.Add(-time.Second).UTC().Format(time.RFC3339)
	s.mu.RLock()
	n := len(s.packets)
	nRecent := 0
	if s.useResolvedPathIndex && len(s.resolvedPubkeyReverse) != 0 {
		nRecent = n - sort.Search(n, func(i int) bool { return s.packets[i].FirstSeen >= bound })
	}
	s.mu.RUnlock()
	out = make([]trafficTx, 0, n+n/16) // sized outside the lock
	if nRecent > 0 {
		relays = make([][]uint64, 0, nRecent+nRecent/16)
	}
	s.mu.RLock()
	defer s.mu.RUnlock()
	cut := sort.Search(len(s.packets), func(i int) bool { return s.packets[i].FirstSeen >= bound })
	for cut < len(s.packets) {
		if t, err := parseAnyRFC3339(s.packets[cut].FirstSeen); err == nil && !t.Before(from) {
			break
		}
		cut++
	}
	indexed := s.useResolvedPathIndex && len(s.resolvedPubkeyReverse) != 0
	recent = -1
	for i, tx := range s.packets {
		if i == cut {
			recent = len(out)
		}
		var hashes []uint64
		if indexed && i >= cut {
			hashes = s.relayHashes(tx) // the flood copies' when heard by flood (#2106)
		}
		if len(tx.Observations) == 0 && len(hashes) == 0 {
			continue
		}
		if indexed && i >= cut {
			relays = append(relays, hashes)
		}
		out = append(out, trafficTx{observations: tx.Observations, route: snapshotTxRoute(tx)})
	}
	if recent < 0 {
		recent = len(out)
	}
	return out, recent, relays
}

// buildAreaTraffic is one walk over in.txs. O(observations × hops) plus a
// sort of the pairs' repeaters.
func buildAreaTraffic(in areaTrafficInput) *areaTrafficSnapshot {
	snap := &areaTrafficSnapshot{idx: in.dagi.idx, builtAt: in.builtAt, hours: in.hours}
	if snap.builtAt.IsZero() {
		snap.builtAt = time.Now()
	}
	var nNodes int
	if in.r != nil {
		nNodes = len(in.r.nodes)
	}
	// #1824: map indexed evidence to the same identities as the walk.
	counts := make([]relayPacketCount, nNodes)
	var byHash map[uint64]int32
	if len(in.relays) > 0 && in.r != nil {
		byHash = make(map[uint64]int32, nNodes)
		for pk, id := range in.r.byPk {
			byHash[resolvedPubkeyHash(pk)] = id
		}
	}
	// place[i]: 0 not looked up, 1 placed (at[i], pos[i]), 2 unplaced,
	// 3 withheld, 4 unplaced with a position (pos[i]): abroad.
	place := make([]uint8, nNodes)
	at := make([][dagiLayerCount]int32, nNodes)
	pos := make([]trafficPos, nNodes) // a placed repeater's position
	classify := func(tok string) (class, idx int32) {
		if len(tok) < 4 {
			return trHopOneByte, -1
		}
		if in.r == nil {
			return trHopUnresolved, -1
		}
		idx = in.r.resolveRelay(tok)
		if idx < 0 {
			return trHopUnresolved, -1
		}
		if place[idx] == 0 {
			place[idx] = 2
			if in.blacklisted != nil && in.blacklisted(in.r.pks[idx]) {
				place[idx] = 3
			} else if p, ok := in.dagi.nodes[in.r.nodes[idx].PublicKey]; ok && placedEverywhere(p.at) {
				place[idx], at[idx], pos[idx] = 1, p.at, newTrafficPos(p.lat, p.lon)
			} else if ok {
				place[idx], pos[idx] = 4, newTrafficPos(p.lat, p.lon)
			}
		}
		switch place[idx] {
		case 1:
			return idx, idx
		case 3:
			return trHopWithheld, idx
		}
		return trHopUnplaced, idx
	}
	// #1767: room evidence covers the whole store, including single-hop paths.
	seen := make([]bool, nNodes)
	markRelays := func(ids []int32) {
		for _, idx := range ids {
			if idx >= 0 {
				seen[idx] = true
			}
		}
	}
	codeOf := func(l DagiLayer, f int32) string { return in.dagi.idx.layers[l].features[f].area.Code }

	var (
		pairs     []trPairAcc
		reps      []trRepAcc
		pairIdx   = map[uint64]int32{}
		repIdx    = map[uint64]int32{}
		touchedP  []int32
		touchedR  []int32
		hops      []int32 // class per hop: a placed resolver index or trHop*
		ids       []int32 // resolver index per hop, -1 unnamed: for the echo test
		pktStamp  int32
		cpStamp   int32
		tot       = &snap.totals
		routes    = routeCounter{ids: map[uint64]int32{}} // #1813
		layerSeen [dagiLayerCount]int32
	)
	pairOf := func(l DagiLayer, fa, fb int32) (int32, bool) {
		swapped := false
		if codeOf(l, fa) > codeOf(l, fb) {
			fa, fb, swapped = fb, fa, true
		}
		k := uint64(l)<<56 | uint64(uint32(fa))<<28 | uint64(uint32(fb))
		id, ok := pairIdx[k]
		if !ok {
			id = int32(len(pairs))
			pairIdx[k] = id
			pairs = append(pairs, trPairAcc{layer: l, a: fa, b: fb})
		}
		return id, swapped
	}
	carry := func(pair, node int32) {
		k := uint64(uint32(pair))<<32 | uint64(uint32(node))
		id, ok := repIdx[k]
		if !ok {
			id = int32(len(reps))
			repIdx[k] = id
			reps = append(reps, trRepAcc{pair: pair, node: node})
		}
		rp := &reps[id]
		if rp.pktStamp != pktStamp {
			rp.pktStamp, rp.copies = pktStamp, 0
			touchedR = append(touchedR, id)
		}
		if rp.cpStmp != cpStamp {
			rp.cpStmp = cpStamp
			rp.copies++
		}
	}

	for ti, tx := range in.txs {
		pktStamp++
		recent := ti >= in.recent
		if recent && in.relays != nil {
			for _, h := range in.relays[ti-in.recent] {
				if id, ok := byHash[h]; ok {
					counts[id].add(pktStamp, false)
				}
			}
		}
		touchedP, touchedR = touchedP[:0], touchedR[:0]
		counted := false
		for _, o := range tx.observations {
			if o == nil || o.Direction == "tx" || !tx.route.isFloodObservation(o) {
				continue
			}
			hops, ids = hops[:0], ids[:0]
			it := newPropHopIter(o.PathJSON)
			for {
				h, more := it.next()
				if !more {
					if !it.bad {
						markRelays(ids)
					}
					break
				}
				c, idx := classify(h)
				hops, ids = append(hops, c), append(ids, idx)
			}
			if it.bad {
				continue
			}
			if recent {
				// A run of echoes counts as passed on only if its last
				// occurrence has a different hop after it (even unnamed).
				for k, id := range ids {
					if id >= 0 {
						counts[id].add(pktStamp, k+1 < len(ids) && ids[k+1] != id)
					}
				}
			}
			if len(hops) < 2 {
				continue
			}
			cpStamp++
			for k := 1; k < len(hops); k++ {
				x, y := hops[k-1], hops[k]
				if ids[k] >= 0 && ids[k-1] == ids[k] {
					continue // an echo of one repeater: no hop
				}
				counted = true
				tot.HopPairs++
				switch {
				case x == trHopOneByte || y == trHopOneByte:
					tot.OneByte++
					continue
				case x == trHopWithheld || y == trHopWithheld:
					tot.Withheld++
					continue
				case x == trHopUnresolved || y == trHopUnresolved:
					tot.Unresolved++
					continue
				case x < 0 || y < 0:
					tot.Unplaced++
					// #1813: a route over a repeater abroad is a way around.
					if a, b := ids[k-1], ids[k]; place[a] != 2 && place[b] != 2 && !hopTooFar(pos[a], pos[b]) {
						routes.add(a, b, pktStamp)
					}
					continue
				case hopTooFar(pos[x], pos[y]):
					// M1's rule: a link over maxKm is never counted,
					// and a hop that long is no more plausible.
					tot.TooFar++
					continue
				}
				tot.Placed++
				routes.add(x, y, pktStamp)
				for _, l := range areaLinkLayers {
					fx, fy := at[x][l], at[y][l]
					if fx == fy {
						continue
					}
					id, swapped := pairOf(l, fx, fy)
					p := &pairs[id]
					if p.pktStamp != pktStamp {
						p.pktStamp, p.copies, p.dir = pktStamp, 0, 0
						touchedP = append(touchedP, id)
					}
					if p.cpStmp != cpStamp {
						p.cpStmp = cpStamp
						p.copies++
					}
					if swapped {
						p.dir |= 2
					} else {
						p.dir |= 1
					}
					carry(id, x)
					carry(id, y)
				}
			}
		}
		if !counted {
			continue
		}
		tot.Packets++
		for _, id := range touchedP {
			p := &pairs[id]
			p.packets++
			if p.dir&1 != 0 {
				p.ab++
			}
			if p.dir&2 != 0 {
				p.ba++
			}
			if layerSeen[p.layer] != pktStamp {
				layerSeen[p.layer] = pktStamp
				snap.crossing[p.layer]++
			}
		}
		for _, id := range touchedR {
			rp := &reps[id]
			rp.packets++
			if rp.copies == pairs[rp.pair].copies {
				rp.sole++
			}
		}
	}
	snap.rooms = make(map[string]bool)
	for i, relayed := range seen {
		if relayed && place[i] != 3 && areaRoomRole(in.r.nodes[i].Role) {
			snap.rooms[in.r.pks[i]] = true
		}
	}
	if in.r != nil {
		snap.routes = routes.routes(in.r.pks, int32(defaultAreaLinkOpts().MinHeard))
	}
	snap.passedOn = &passedOnCounts{builtAt: snap.builtAt, from: in.passedFrom, byPK: map[string]nodeAreaRelay{}}
	for i, c := range counts {
		if c.Relayed > 0 {
			snap.passedOn.byPK[in.r.pks[i]] = c.nodeAreaRelay
		}
	}
	if tot.HopPairs > 0 {
		tot.PlacedShare = math.Round(float64(tot.Placed)/float64(tot.HopPairs)*1000) / 1000
	}

	// Per pair its repeaters, by packets then key; the top kept.
	byPair := make([][]int32, len(pairs))
	for id := range reps {
		byPair[reps[id].pair] = append(byPair[reps[id].pair], int32(id))
	}
	for id := range pairs {
		p := &pairs[id]
		list := byPair[id]
		sort.Slice(list, func(i, j int) bool {
			x, y := &reps[list[i]], &reps[list[j]]
			if x.packets != y.packets {
				return x.packets > y.packets
			}
			return in.r.pks[x.node] < in.r.pks[y.node]
		})
		out := areaTrafficPair{a: p.a, b: p.b, packets: p.packets, ab: p.ab, ba: p.ba, repeaters: len(list)}
		out.top = make([]areaTrafficRep, 0, min(len(list), areaTrafficTopN))
		for _, rid := range list {
			if len(out.top) == areaTrafficTopN {
				break
			}
			rp := &reps[rid]
			out.top = append(out.top, areaTrafficRep{room: snap.rooms[in.r.pks[rp.node]], pk: in.r.pks[rp.node], name: in.r.nodes[rp.node].Name, at: at[rp.node], packets: rp.packets, sole: rp.sole})
		}
		snap.layers[p.layer] = append(snap.layers[p.layer], out)
	}
	for _, l := range areaLinkLayers {
		list := snap.layers[l]
		sort.Slice(list, func(i, j int) bool {
			if list[i].a != list[j].a {
				return list[i].a < list[j].a
			}
			return list[i].b < list[j].b
		})
	}
	return snap
}

// A transmission may occur in both sources, in several observations and
// more than once in a path. Each counter advances at most once per packet,
// even when a last-hop copy arrives before a copy with a following hop.
type relayPacketCount struct {
	nodeAreaRelay
	relayedAt, passedAt int32
}

func (c *relayPacketCount) add(pkt int32, passed bool) {
	if c.relayedAt != pkt {
		c.relayedAt = pkt
		c.Relayed++
	}
	if passed && c.passedAt != pkt {
		c.passedAt = pkt
		c.PassedOn++
	}
}

// pairsFor is the layer's traffic pairs by feature pair, or nil
// when t is nil or built on another DAGI index.
func (t *areaTrafficSnapshot) pairsFor(l DagiLayer, idx *dagiIndex) map[[2]int32]*areaTrafficPair {
	if t == nil || t.idx != idx {
		return nil
	}
	out := make(map[[2]int32]*areaTrafficPair, len(t.layers[l]))
	for i := range t.layers[l] {
		p := &t.layers[l][i]
		out[[2]int32{p.a, p.b}] = p
	}
	return out
}

// trafficJSON is p's traffic as served: hidden repeaters counted, never
// named. Prefer the current identity. A departed carrier retains its walk
// label for historical traffic, but cannot earn a badge.
func (p *areaTrafficPair) trafficJSON(feats []dagiFeature, l DagiLayer, hidden func(pk, name string) bool, nodes map[string]*nodeInfo) *AreaTraffic {
	out := &AreaTraffic{Packets: p.packets, AToB: p.ab, BToA: p.ba, Repeaters: p.repeaters, Top: make([]AreaTrafficCarrier, 0, len(p.top))}
	for i, r := range p.top {
		c := AreaTrafficCarrier{Packets: r.packets}
		if p.packets > 0 {
			c.SoleShare = math.Round(float64(r.sole)/float64(p.packets)*1000) / 1000
		}
		nm, room := r.name, r.room
		if n := nodes[r.pk]; n != nil {
			nm, room = n.Name, areaRoomRole(n.Role)
		}
		if hidden != nil && hidden(r.pk, nm) {
			c.Hidden = true
		} else {
			c.Node = &AreaLinkNode{Room: room, Pubkey: r.pk, Name: nm, Area: feats[r.at[l]].area}
		}
		if i == 0 {
			out.Busiest, out.BusiestWithheld, out.BusiestPackets, out.BusiestSoleShare = c.Node, c.Hidden, r.packets, c.SoleShare
			if p.packets > 0 {
				out.BusiestShare = math.Round(float64(r.packets)/float64(p.packets)*1000) / 1000
			}
		}
		out.Top = append(out.Top, c)
	}
	return out
}

// emptyTraffic is a linked pair's traffic when no packet crossed it.
func emptyTraffic() *AreaTraffic { return &AreaTraffic{Top: []AreaTrafficCarrier{}} }

// totalsFor is the response's traffic totals at layer l.
func (t *areaTrafficSnapshot) totalsFor(l DagiLayer) *AreaTrafficTotals {
	tt := t.totals
	tt.BuiltAt = t.builtAt.UTC().Format(time.RFC3339)
	tt.Hours = t.hours
	tt.CrossingPackets = t.crossing[l]
	return &tt
}

// recomputeAreaTraffic is one background walk: the store copy, the walk
// outside the lock, then the links rebuilt on it, so a request normally
// reads a finished build (one that raced it with the older walk rebuilds
// once more, about 2 ms).
// Not ready with DAGI off, before the startup load (LoadChunked and the
// hot-startup background fill) has ended, or before the node snapshot and
// the resolver are; failed when the walk panicked. #1782 review F1: a walk
// over a partly loaded store would publish its passed-on counts (and its
// area traffic) as if they covered the whole 24 h, until the next walk.
func (s *Server) recomputeAreaTraffic() (try areaTrafficTry) {
	defer func() {
		if r := recover(); r != nil {
			log.Printf("[dagi-traffic] build panic: %v\n%s", r, debug.Stack())
			try = areaTrafficFailed
		}
	}()
	if s.store == nil || s.dagiIndex() == nil {
		return areaTrafficNotReady
	}
	select {
	case <-s.store.StartupLoadDone():
	default:
		return areaTrafficNotReady
	}
	dagi := s.store.dagiSnapshot()
	if dagi == nil {
		return areaTrafficNotReady
	}
	res := s.store.relayResolver()
	if res == nil {
		return areaTrafficNotReady
	}
	start := time.Now()
	from := start.Add(-dagiAreaWindow)
	txs, recent, relays := s.store.copyAreaTrafficTxs(from)
	in := areaTrafficInput{txs: txs, relays: relays, r: res, dagi: dagi, hours: int(s.store.retentionHours), builtAt: start, recent: recent, passedFrom: from}
	if s.cfg != nil && s.cfg.HasNodeBlacklist() {
		in.blacklisted = s.cfg.IsBlacklisted
	}
	snap := buildAreaTraffic(in)
	s.areaTrafficSnap.Store(snap)
	s.store.passedOn.Store(snap.passedOn) // #1782: the DAGI pass ranks by it
	s.areaLinks()
	log.Printf("[dagi-traffic] build ok in %v: %d packets, %d of %d hop pairs placed, %d too far", time.Since(start).Round(time.Millisecond), snap.totals.Packets, snap.totals.Placed, snap.totals.HopPairs, snap.totals.TooFar)
	return areaTrafficBuilt
}

// areaTrafficTry is what one walk attempt came to.
type areaTrafficTry uint8

const (
	// areaTrafficNotReady: DAGI off, or the node snapshot or the resolver
	// not up yet (they come up after the store load). Tried again soon.
	areaTrafficNotReady areaTrafficTry = iota
	areaTrafficBuilt
	// areaTrafficFailed: the walk panicked. Trying again soon would log
	// the same stack every retry, so the loop waits the interval.
	areaTrafficFailed
)

func (t areaTrafficTry) String() string {
	switch t {
	case areaTrafficBuilt:
		return "built"
	case areaTrafficFailed:
		return "failed"
	}
	return "not ready"
}

// areaTrafficRetry is how soon a walk is tried again until the first one
// ran (the node snapshot and the resolver come up after the store load).
const areaTrafficRetry = 10 * time.Second

// startAreaTrafficRecomputer runs the walk now, then every interval until
// stop closes: the one background build. With DAGI off (dagi.enabled
// false) it starts nothing and reports false: the config is read once at
// startup, so no walk could ever run.
func (s *Server) startAreaTrafficRecomputer(interval time.Duration, stop <-chan struct{}) bool {
	if !s.cfg.DagiEnabled() {
		return false
	}
	if interval <= 0 {
		interval = areaTrafficInterval
	}
	var loaded <-chan struct{}
	if s.store != nil {
		loaded = s.store.StartupLoadDone()
	}
	go runAreaTrafficLoop(s.recomputeAreaTraffic, interval, areaTrafficRetry, loaded, stop)
	return true
}

// runAreaTrafficLoop calls build now and every interval; until build first
// reports built, every retry instead, unless the last try failed (a
// panic), which waits the interval too. When loaded closes (the startup
// load ended) before a walk was built, it builds at once (#1782 review
// F1), not a retry later. loaded may be nil.
func runAreaTrafficLoop(build func() areaTrafficTry, interval, retry time.Duration, loaded <-chan struct{}, stop <-chan struct{}) {
	last := build()
	done := last == areaTrafficBuilt
	next := func() time.Duration {
		if done || last == areaTrafficFailed {
			return interval
		}
		return retry
	}
	t := time.NewTimer(next())
	defer t.Stop()
	for {
		select {
		case <-t.C:
			last = build()
			done = done || last == areaTrafficBuilt
			t.Reset(next())
		case <-loaded:
			loaded = nil // a closed channel would fire every turn
			if !done {
				if !t.Stop() {
					<-t.C
				}
				last = build()
				done = last == areaTrafficBuilt
				t.Reset(next())
			}
		case <-stop:
			return
		}
	}
}

// areaTrafficMerge puts a traffic walk into M1's per-layer answers: the
// linked pairs get their traffic (packets 0 when none crossed), and pairs
// with traffic but no counted link are added. O(pairs) per layer.
type areaTrafficMerge struct {
	t      *areaTrafficSnapshot
	idx    *dagiIndex
	hidden func(pk, name string) bool
	nodes  map[string]*nodeInfo
}

func newAreaTrafficMerge(in areaLinkInput) *areaTrafficMerge {
	m := &areaTrafficMerge{idx: in.dagi.idx, hidden: in.hidden}
	if in.traffic == nil || in.traffic.idx != in.dagi.idx {
		return m
	}
	m.t = in.traffic
	m.nodes = dagiNodesByKey(in.nodes)
	return m
}

// merge sets resp's traffic at layer l and re-sorts resp.Pairs (links,
// heard, packets, codes).
func (m *areaTrafficMerge) merge(resp *AreaLinksResponse, l DagiLayer) {
	if m.t == nil {
		return
	}
	feats := m.idx.layers[l].features
	byPair := m.t.pairsFor(l, m.idx)
	byCode := m.idx.layers[l].byCode
	tt := m.t.totalsFor(l)
	seen := make(map[[2]int32]bool, len(resp.Pairs))
	for i := range resp.Pairs {
		p := &resp.Pairs[i]
		k := [2]int32{byCode[p.A.Code], byCode[p.B.Code]}
		seen[k] = true
		if tp := byPair[k]; tp != nil {
			p.Traffic = tp.trafficJSON(feats, l, m.hidden, m.nodes)
		} else {
			p.Traffic = emptyTraffic()
			tt.PairsLinksOnly++
		}
	}
	for i := range m.t.layers[l] {
		tp := &m.t.layers[l][i]
		if seen[[2]int32{tp.a, tp.b}] {
			continue
		}
		tt.PairsTrafficOnly++
		resp.Pairs = append(resp.Pairs, AreaLinkPair{A: feats[tp.a].area, B: feats[tp.b].area, Top: []AreaLinkEdge{},
			Traffic: tp.trafficJSON(feats, l, m.hidden, m.nodes)})
	}
	// Always: the layer's sort ran before the traffic was known, so its
	// packets tie-break saw 0 everywhere.
	sortAreaLinkPairs(resp.Pairs)
	resp.Traffic = tt
}

// trafficPackets is a pair's packets for sorting; 0 without traffic.
func trafficPackets(t *AreaTraffic) int {
	if t == nil {
		return 0
	}
	return t.Packets
}
