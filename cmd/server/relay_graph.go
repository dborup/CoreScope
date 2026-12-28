package main

// #951 M1: which repeaters an observer's traffic depends on; M2: where a
// node's traffic goes.
//
// GET /api/observers/{id}/relays?hours=24 (relay_graph_route.go) reads the
// observer's flood observations in the window and answers, per repeater on
// their paths:
//
//   - share: the fraction of the observer's unique flood packets with at
//     least one copy through the repeater (rule A, "carried");
//   - sole share: the fraction whose every copy went through it (rule B,
//     "only way in"). Rule B alone decides what is a dependency; share
//     never does.
//
// Firmware (Mesh.cpp routeRecvPacket): a flood forwarder appends its hash,
// so path[0] is the first relay after the origin and the last hop is the
// observer's neighbour. Direct paths (removeSelfFromPath) are the remaining
// planned route and say nothing about where a packet came from: they are
// counted and not drawn. The route is judged per observation (wireRoute,
// as propIsFlood does).
//
// Hops are named by the propagation resolver (propResolver.resolveRelay):
// only a 2- or 3-byte hash that fits exactly one relay-capable node is
// named. A 1-byte hash is never named. Unnamed hops are kept as their own
// rows ("?AB12") and never flagged. The observer's own hop (an echo of its
// own forward) is dropped wherever it stands; in the middle of a path that
// joins its two neighbours by an edge that was not heard as one link.
//
// Node mode (M2, GET /api/nodes/{pubkey}/relays, opt.fromAnchor): the copies
// are those of packets the node sent (its adverts) or relayed. Only the hops
// after the node's own hash count, so the rows say which way its traffic
// went on to the observers; a copy on which the node cannot be named (it
// took another route, or a 1-byte hash) is not the node's traffic and is
// skipped. Share and sole share are then over the node's packets: "only way
// out" in place of "only way in".
//
// buildRelayGraph is pure and runs outside every lock on a copy made under
// the store's read lock. Nothing here runs at ingest.

import (
	"slices"
	"strings"
)

// Limits of the relay view. Hardcoded for now; they belong in the
// customizer later (AGENTS.md rule 8).
const (
	relayDefaultHours      = 24      // the window when none is asked for
	relayMaxHours          = 168     // the longest window (7 days)
	relayDepMinSoleShare   = 0.20    // dependency: sole share at least this
	relayDepMinPackets     = 50      // ... with at least this many sole packets
	relayDepMinSenderAreas = 2       // ... from at least this many first relays
	relayMinEdgeCount      = 3       // edges seen fewer times are dropped
	relayMaxEdges          = 300     // edges kept, by count
	relayMaxNodes          = 200     // repeaters kept, by sole share then share
	relayMaxObs            = 250_000 // observations aggregated, newest first (the copy reads all)
	relayNodeMaxPackets    = 2_000   // node mode: newest transmissions read
)

// relayLayerBuckets bounds the hop-distance histogram per node.
const relayLayerBuckets = 16

// RelayGraphResponse is the body of GET /api/observers/{id}/relays.
type RelayGraphResponse struct {
	Anchor RelayAnchor      `json:"anchor"`
	Window RelayWindow      `json:"window"`
	Totals RelayTotals      `json:"totals"`
	Rules  RelayRules       `json:"rules"`
	Nodes  []RelayGraphNode `json:"nodes"`
	Edges  []RelayGraphEdge `json:"edges"`
}

// RelayAnchor is whose traffic it is: kind "observer" (M1) or "node" (M2).
type RelayAnchor struct {
	Kind string `json:"kind"`
	ID   string `json:"id"`
	Name string `json:"name"`
}

// RelayWindow is the time window read.
type RelayWindow struct {
	Hours    int    `json:"hours"`
	Since    string `json:"since"`
	MaxHours int    `json:"max_hours"` // the longest window the store holds (<= 168)
	// MaxPackets is node mode's cap on transmissions read (newest first).
	MaxPackets int `json:"max_packets,omitempty"`
}

// RelayTotals counts what the window held. Packets are unique flood
// packets: a packet heard several times counts once.
type RelayTotals struct {
	Packets            int `json:"packets"`
	Observations       int `json:"observations"`
	FloodObservations  int `json:"flood_observations"`
	DirectObservations int `json:"direct_observations"` // not drawn
	DirectPackets      int `json:"direct_packets"`      // unique packets heard only direct (left out)
	ZeroHopPackets     int `json:"zero_hop_packets"`
	Hops               int `json:"hops"`            // hop tokens on flood paths
	UnresolvedHops     int `json:"unresolved_hops"` // of them, not named
	OneBytePackets     int `json:"one_byte_packets"`
	// SkippedCopies (node mode) is how many flood copies were left out
	// because the node cannot be named on them: another route, a 1-byte
	// hash, or a prefix it shares.
	SkippedCopies int `json:"skipped_copies,omitempty"`
	// WithheldHops is how many hidden repeaters (or unnamed prefixes of a
	// hidden key) were left out at serve time; WithheldDependency says one
	// of them met the dependency rule.
	WithheldHops       int  `json:"withheld_hops"`
	WithheldDependency bool `json:"withheld_dependency"`
	Truncated          bool `json:"truncated"`
}

// RelayRules are the dependency thresholds the response was judged by.
type RelayRules struct {
	DependencyMinSoleShare   float64 `json:"dependency_min_sole_share"`
	DependencyMinPackets     int     `json:"dependency_min_packets"`
	DependencyMinSenderAreas int     `json:"dependency_min_sender_areas"`
	MinEdgeCount             int     `json:"min_edge_count"`
}

func relayRules() RelayRules {
	return RelayRules{
		DependencyMinSoleShare:   relayDepMinSoleShare,
		DependencyMinPackets:     relayDepMinPackets,
		DependencyMinSenderAreas: relayDepMinSenderAreas,
		MinEdgeCount:             relayMinEdgeCount,
	}
}

// RelayGraphNode is one repeater, or one unnamed hop token, on the
// observer's flood paths. Key is the lower-case public key of a named
// repeater, "?" + the upper-case token otherwise.
type RelayGraphNode struct {
	Key         string    `json:"key"`
	Prefix      string    `json:"prefix"`
	Name        string    `json:"name,omitempty"`
	Role        string    `json:"role,omitempty"`
	Lat         *float64  `json:"lat"`
	Lon         *float64  `json:"lon"`
	Resolved    bool      `json:"resolved"`
	Layer       int       `json:"layer"` // median hop distance from the anchor, 1 = its neighbour (node mode: the first hop after it)
	Packets     int       `json:"packets"`
	Share       float64   `json:"share"`
	SolePackets int       `json:"sole_packets"`
	SoleShare   float64   `json:"sole_share"`
	SenderAreas int       `json:"sender_areas"` // distinct first relays of its sole packets
	Dependency  bool      `json:"dependency"`
	Kommune     *DagiArea `json:"kommune,omitempty"`
}

// RelayGraphEdge is hop -> next hop, or last hop -> observer (observer
// mode), or node -> first hop after it (node mode), with the number of
// observations that used it.
type RelayGraphEdge struct {
	From  string `json:"from"`
	To    string `json:"to"`
	Count int    `json:"count"`
}

// relayObs is one observation, copied under the store's read lock. path
// shares the observation's string. origin (node mode) says the anchor node
// sent the packet, so every hop of the path is after it.
type relayObs struct {
	txID   int
	ts     int64
	path   string
	flood  bool
	origin bool
}

type relayGraphOpts struct {
	anchorID  string // edge target for the last hop
	anchorKey string // lower-case key of the anchor: a hop naming it is dropped
	// fromAnchor is node mode: only the hops after the anchor's own hash
	// count (all of them when the anchor sent the packet), edges start at
	// the anchor and layers count from it; a copy without the anchor is
	// skipped.
	fromAnchor   bool
	maxObs       int
	minEdgeCount int
	maxEdges     int
	maxNodes     int
	// place is the kommune of a named, positioned repeater; nil for none.
	place func(pk string, lat, lon float64) *DagiArea
}

// relayGraph is buildRelayGraph's result: the response's computed part.
type relayGraph struct {
	Totals RelayTotals
	Nodes  []RelayGraphNode
	Edges  []RelayGraphEdge
}

// relayAcc is the per-node accumulator, indexed by interned node id.
type relayAcc struct {
	key      string
	prefix   string
	idx      int32 // resolver node index, -1 when unnamed
	packets  int
	sole     int
	areas    int
	layer    [relayLayerBuckets]int32
	cnt      int32 // copies of the current packet that hold it
	pktStamp int32 // packet cnt belongs to
	cpStamp  int32 // last copy that counted it
}

// relayEdgeAnchor is the node id of the anchor in an edge key; intern
// answers relayAnchorTok for a hop that names the anchor.
const (
	relayEdgeAnchor = int32(-1)
	relayAnchorTok  = int32(-2)
)

// buildRelayGraph aggregates in (it is reordered) for one anchor. O(n log n)
// for the sort plus O(observations x hops).
func buildRelayGraph(in []relayObs, r *propResolver, opt relayGraphOpts) relayGraph {
	var g relayGraph
	if opt.maxObs > 0 && len(in) > opt.maxObs {
		slices.SortFunc(in, func(a, b relayObs) int { // newest first, ties by packet and path
			if c := relayCmp(b.ts, a.ts); c != 0 {
				return c
			}
			if c := relayCmp(int64(a.txID), int64(b.txID)); c != 0 {
				return c
			}
			return strings.Compare(a.path, b.path)
		})
		in = in[:opt.maxObs]
		g.Totals.Truncated = true
	}
	// By packet, then arrival and path, so the first copy (the packet's
	// sender area) is the same on every rebuild of the same data.
	slices.SortFunc(in, func(a, b relayObs) int {
		if c := relayCmp(int64(a.txID), int64(b.txID)); c != 0 {
			return c
		}
		if c := relayCmp(a.ts, b.ts); c != 0 {
			return c
		}
		return strings.Compare(a.path, b.path)
	})

	var (
		accs     []relayAcc
		byToken  = map[string]int32{} // raw token -> node id
		byIdx    = map[int32]int32{}  // resolver index -> node id
		byUnk    = map[string]int32{} // upper-case token -> node id
		edges    = map[uint64]int{}
		areas    = map[uint64]struct{}{}
		ids      []int32
		touched  []int32
		pktStamp int32
		cpStamp  int32
	)
	intern := func(tok string) (int32, bool) {
		if id, ok := byToken[tok]; ok {
			return id, id == relayAnchorTok || accs[id].idx >= 0
		}
		idx := int32(-1)
		if r != nil {
			idx = r.resolveRelay(tok)
		}
		if idx >= 0 && opt.anchorKey != "" && r.pks[idx] == opt.anchorKey {
			byToken[tok] = relayAnchorTok
			return relayAnchorTok, true
		}
		var id int32
		var ok bool
		if idx >= 0 {
			id, ok = byIdx[idx]
			if !ok {
				id = int32(len(accs))
				byIdx[idx] = id
				accs = append(accs, relayAcc{key: r.pks[idx], prefix: strings.ToUpper(tok), idx: idx})
			}
		} else {
			up := strings.ToUpper(tok)
			id, ok = byUnk[up]
			if !ok {
				id = int32(len(accs))
				byUnk[up] = id
				accs = append(accs, relayAcc{key: "?" + up, prefix: up, idx: -1})
			}
		}
		byToken[tok] = id
		return id, idx >= 0
	}

	for i := 0; i < len(in); {
		j := i
		for j < len(in) && in[j].txID == in[i].txID {
			j++
		}
		pktStamp++
		touched = touched[:0]
		valid, zeroHop, oneByte, direct, first := 0, false, false, false, int32(-3)
		for _, o := range in[i:j] {
			if !o.flood {
				g.Totals.Observations++
				g.Totals.DirectObservations++
				direct = true
				continue
			}
			ids = ids[:0]
			tokens, unresolved, tokLen := 0, 0, 0
			// Node mode: seen once the walk is past the anchor; head is the
			// copy's first relay (its sender area), the anchor's marker when
			// the anchor is the first.
			seen, head := !opt.fromAnchor || o.origin, int32(-3)
			it := newPropHopIter(o.path)
			for {
				h, more := it.next()
				if !more {
					break
				}
				if tokLen == 0 {
					tokLen = len(h)
				}
				id, named := intern(h)
				if head == -3 {
					head = id
				}
				if id == relayAnchorTok && opt.fromAnchor {
					seen, ids, tokens, unresolved = true, ids[:0], 0, 0
					continue
				}
				tokens++
				if !named {
					unresolved++
				}
				if id >= 0 {
					ids = append(ids, id)
				}
			}
			if !seen {
				g.Totals.SkippedCopies++
				continue // node mode: not this node's traffic
			}
			g.Totals.Observations++
			g.Totals.FloodObservations++
			if it.bad {
				continue
			}
			g.Totals.Hops += tokens
			g.Totals.UnresolvedHops += unresolved
			if tokLen == 2 {
				oneByte = true // the hash size is per packet; any copy tells
			}
			valid++
			cpStamp++
			if len(ids) == 0 {
				if tokens == 0 {
					zeroHop = true
				}
				continue
			}
			if first == -3 {
				first = ids[0]
				if opt.fromAnchor && !o.origin {
					first = head
				}
			}
			if opt.fromAnchor {
				edges[relayEdgeKey(relayEdgeAnchor, ids[0])]++
			}
			for k, id := range ids {
				a := &accs[id]
				if a.pktStamp != pktStamp {
					a.pktStamp, a.cnt = pktStamp, 0
					touched = append(touched, id)
				}
				if a.cpStamp != cpStamp {
					a.cpStamp = cpStamp
					a.cnt++
				}
				d := len(ids) - k // hops to the observer
				if opt.fromAnchor {
					d = k + 1 // hops from the node
				}
				if d > relayLayerBuckets {
					d = relayLayerBuckets
				}
				a.layer[d-1]++
				if k+1 < len(ids) {
					if b := ids[k+1]; b != id {
						edges[relayEdgeKey(id, b)]++
					}
				} else if !opt.fromAnchor {
					edges[relayEdgeKey(id, relayEdgeAnchor)]++
				}
			}
		}
		i = j
		if direct && valid == 0 {
			g.Totals.DirectPackets++ // only direct copies: left out entirely
		}
		if valid == 0 {
			continue
		}
		g.Totals.Packets++
		if zeroHop {
			g.Totals.ZeroHopPackets++
		}
		if oneByte {
			g.Totals.OneBytePackets++
		}
		for _, id := range touched {
			a := &accs[id]
			a.packets++
			if int(a.cnt) == valid {
				a.sole++
				k := uint64(uint32(id))<<32 | uint64(uint32(first))
				if _, seen := areas[k]; !seen {
					areas[k] = struct{}{}
					a.areas++
				}
			}
		}
	}

	g.Nodes, g.Edges = relayOutput(&g.Totals, accs, edges, r, opt)
	return g
}

func relayCmp(a, b int64) int {
	switch {
	case a < b:
		return -1
	case a > b:
		return 1
	}
	return 0
}

func relayEdgeKey(a, b int32) uint64 { return uint64(uint32(a))<<32 | uint64(uint32(b)) }

// relayOutput ranks and caps the nodes and edges.
func relayOutput(t *RelayTotals, accs []relayAcc, edges map[uint64]int, r *propResolver, opt relayGraphOpts) ([]RelayGraphNode, []RelayGraphEdge) {
	order := make([]int32, 0, len(accs))
	for id := range accs {
		if accs[id].packets > 0 {
			order = append(order, int32(id))
		}
	}
	slices.SortFunc(order, func(x, y int32) int {
		a, b := &accs[x], &accs[y]
		if a.sole != b.sole {
			return b.sole - a.sole
		}
		if a.packets != b.packets {
			return b.packets - a.packets
		}
		return strings.Compare(a.key, b.key)
	})
	if opt.maxNodes > 0 && len(order) > opt.maxNodes {
		order = order[:opt.maxNodes]
		t.Truncated = true
	}
	kept := make(map[int32]bool, len(order))
	nodes := make([]RelayGraphNode, 0, len(order))
	for _, id := range order {
		kept[id] = true
		nodes = append(nodes, relayNodeOut(&accs[id], t.Packets, r, opt))
	}

	out := make([]RelayGraphEdge, 0, len(edges))
	type ek struct {
		a, b int32
		n    int
	}
	list := make([]ek, 0, len(edges))
	for k, n := range edges {
		a, b := int32(uint32(k>>32)), int32(uint32(k))
		if n < opt.minEdgeCount || (a != relayEdgeAnchor && !kept[a]) || (b != relayEdgeAnchor && !kept[b]) {
			continue
		}
		list = append(list, ek{a, b, n})
	}
	keyOf := func(id int32) string {
		if id == relayEdgeAnchor {
			return opt.anchorID
		}
		return accs[id].key
	}
	slices.SortFunc(list, func(x, y ek) int {
		if x.n != y.n {
			return y.n - x.n
		}
		if c := strings.Compare(keyOf(x.a), keyOf(y.a)); c != 0 {
			return c
		}
		return strings.Compare(keyOf(x.b), keyOf(y.b))
	})
	if opt.maxEdges > 0 && len(list) > opt.maxEdges {
		list = list[:opt.maxEdges]
		t.Truncated = true
	}
	for _, e := range list {
		out = append(out, RelayGraphEdge{From: keyOf(e.a), To: keyOf(e.b), Count: e.n})
	}
	return nodes, out
}

func relayNodeOut(a *relayAcc, packets int, r *propResolver, opt relayGraphOpts) RelayGraphNode {
	n := RelayGraphNode{Key: a.key, Prefix: a.prefix, Packets: a.packets, SolePackets: a.sole, SenderAreas: a.areas, Resolved: a.idx >= 0}
	if packets > 0 {
		n.Share = float64(a.packets) / float64(packets)
		n.SoleShare = float64(a.sole) / float64(packets)
	}
	// The median layer of its observations.
	var total, seen int32
	for _, c := range a.layer {
		total += c
	}
	for i, c := range a.layer {
		seen += c
		if seen*2 >= total {
			n.Layer = i + 1
			break
		}
	}
	if a.idx >= 0 {
		ni := &r.nodes[a.idx]
		n.Name, n.Role = ni.Name, ni.Role
		if ni.HasGPS && isValidNodePosition(ni.Lat, ni.Lon) {
			lat, lon := ni.Lat, ni.Lon
			n.Lat, n.Lon = &lat, &lon
			if opt.place != nil {
				n.Kommune = opt.place(a.key, lat, lon)
			}
		}
		n.Dependency = n.SoleShare >= relayDepMinSoleShare && a.sole >= relayDepMinPackets && a.areas >= relayDepMinSenderAreas
	}
	return n
}

// relayHiddenRule is the serve-time visibility rule: identity is the hidden
// predicate of a named repeater (key and name), keys the hidden keys an
// unnamed token must not be a prefix of.
type relayHiddenRule struct {
	identity func(pk, name string) bool
	keys     []string // lower-case
}

func (h *relayHiddenRule) hides(n *RelayGraphNode) bool {
	if n.Resolved {
		return h.identity != nil && h.identity(n.Key, n.Name)
	}
	tok := strings.ToLower(n.Prefix)
	for _, k := range h.keys {
		if strings.HasPrefix(k, tok) {
			return true
		}
	}
	return false
}

// relayVisible returns resp without hidden repeaters and their edges,
// counted in WithheldHops. resp may be a cached value and is not modified;
// it is returned as is when nothing is hidden. The other rows keep their
// numbers: no recomputed share points at the gap. O(response).
func relayVisible(resp RelayGraphResponse, h *relayHiddenRule) RelayGraphResponse {
	if h == nil {
		return resp
	}
	var drop map[string]bool
	for i := range resp.Nodes {
		n := &resp.Nodes[i]
		if h.hides(n) {
			if drop == nil {
				drop = map[string]bool{}
			}
			drop[n.Key] = true
			resp.Totals.WithheldHops++
			resp.Totals.WithheldDependency = resp.Totals.WithheldDependency || n.Dependency
		}
	}
	if drop == nil {
		return resp
	}
	nodes := make([]RelayGraphNode, 0, len(resp.Nodes)-len(drop))
	for _, n := range resp.Nodes {
		if !drop[n.Key] {
			nodes = append(nodes, n)
		}
	}
	edges := make([]RelayGraphEdge, 0, len(resp.Edges))
	for _, e := range resp.Edges {
		if !drop[e.From] && !drop[e.To] {
			edges = append(edges, e)
		}
	}
	resp.Nodes, resp.Edges = nodes, edges
	return resp
}
