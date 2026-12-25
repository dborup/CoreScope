package main

import (
	"sort"
	"strings"
	"time"
)

// Pairs inside a prefix collision group (#1786).
//
// The firmware matches a hop by key prefix only (Mesh.cpp: isHashMatch on
// the path entry, in the packet's path hash size), and only a node whose
// allowPacketForward says yes forwards: a repeater by default
// (simple_repeater/MyMesh.cpp:562, CommonCLI.h:35 disable_fwd = 0); a room
// server (simple_room_server/MyMesh.cpp:671), a sensor
// (simple_sensor/SensorMesh.cpp:910) and a companion (CompanionNodePrefs.h:208)
// start with forwarding off. So the pairs are the pairs of a group's
// members, the repeaters computeHashCollisions puts in it.
//
// What matters on the air is whether two of them hear the same senders,
// not how far apart the group's two farthest members are. Per pair:
//
//   - dist_km: between the two positions; unknown (null) when either has
//     none (0,0 is none, as everywhere in the collision list);
//   - common_neighbors: the first-hop neighbours both have in the stored
//     neighbour edges; are_neighbors: whether they are each other's.
//     A member has neighbour data when it has at least one such edge that
//     is unambiguous, not guessed (not Resolved) and passes the minimums
//     below; a pair without data for both says unknown (null), never 0.
//
// The stored neighbour edges (#1807) are PacketStore.graph: the
// neighbor_edges rows the ingestor writes (cmd/ingestor/neighbor_builder.go),
// loaded by loadNeighborEdgesFromDB. A row joins an advert's sender and
// the first repeater of its path (or the observer, for a zero-hop advert),
// an observer and the last repeater of a flood path, or two repeaters next
// to each other in a path with 2- or 3-byte hashes; a hop is stored only
// when its prefix names one known node. The last kind are real radio
// neighbours too, so they count. The node page's Neighbors table and
// /api/analytics/neighbor-graph are built live by other rules
// (buildNeighborGraph), so their numbers can differ from these.
//
// The neighbour sets are built once per pass from the published graph
// (immutable after the swap, #1287), and every group compares only its own
// members: O(m^2 * d) per group of m members with d neighbours each, no
// lock held. The pass keeps each member's neighbours so the hidden filter
// can redo a group without a hidden node or neighbour when it is served.

// inCollisionRisk says whether cn is a member of the Collision Risk list
// for prefixes of the given size: a repeater (the role that forwards by
// default, above) whose hash size is known and at least that size (#1218,
// #1564: a repeater set to 2 or 3 bytes still answers to its first byte on
// a 1-byte path). The #1787 prefix partners take the same members (#1807).
func inCollisionRisk(cn *collisionNode, bytes int) bool {
	return cn.Role == "repeater" && cn.HashSize >= bytes && cn.HashSize <= 3
}

// collisionPairCap is the most pairs a group lists, best first. The pairs
// left out rank lower (fewer neighbours in common, then farther apart or
// with no distance); pair_count says how many there are, and min_dist_km,
// closest_pair and max_common_neighbors always cover every pair.
// Hardcoded for now (AGENTS rule 8: a customizer setting later if needed).
const collisionPairCap = 5

// The minimum count and score an edge needs: the same numbers as the
// defaults of /api/analytics/neighbor-graph (handleNeighborGraph), applied
// to the stored edges, not to that graph (#1807). Score is count/100 for a
// fresh edge (affinitySaturationCount), halving with age.
const (
	collisionNbrMinCount = 5
	collisionNbrMinScore = 0.1
)

// collisionNbr is a first-hop neighbour of a group member: its key
// (lower case, as the graph keys it) and its node name, which the hidden
// rule also reads (hidden-name prefixes).
type collisionNbr struct {
	pk, name string
}

// collisionPair is one pair of a group's members. A < B.
type collisionPair struct {
	A               string   `json:"a"`
	B               string   `json:"b"`
	DistKm          *float64 `json:"dist_km"`
	CommonNeighbors *int     `json:"common_neighbors"`
	AreNeighbors    *bool    `json:"are_neighbors"`
}

// collisionPairSet is what rankCollisionPairs finds in one group.
type collisionPairSet struct {
	Ranked     []collisionPair // best first, at most the limit
	Count      int             // every pair: m*(m-1)/2
	Closest    *collisionPair  // nil when no pair has a known distance
	MaxCommon  *int            // nil when no pair has neighbour data
	MaxDistKm  float64         // 0 when no pair has a known distance
	WithCoords int             // members with a position
}

func sortCollisionNbrs(l []collisionNbr) {
	sort.Slice(l, func(i, j int) bool { return l[i].pk < l[j].pk })
}

// collisionNeighbourSets returns every node's first-hop neighbours from the
// unambiguous, unguessed (not Resolved) edges of g that pass the neighbour
// graph's default thresholds, sorted by key; a node without such an edge has none (no
// data). names gives the node names by lower-case key.
func collisionNeighbourSets(g *NeighborGraph, names map[string]string, now time.Time) map[string][]collisionNbr {
	if g == nil {
		return nil
	}
	sets := make(map[string][]collisionNbr)
	for _, e := range g.AllEdges() {
		// A Resolved edge was ambiguous and given to a candidate by context
		// (nearest position, shared neighbours): a guess, which for two
		// same-prefix repeaters close together can hand the hop to one of
		// the very pair compared (PR #1800 review).
		if e.Ambiguous || e.Resolved || e.NodeA == "" || e.NodeB == "" || e.Count < collisionNbrMinCount || e.Score(now) < collisionNbrMinScore {
			continue
		}
		a, b := strings.ToLower(e.NodeA), strings.ToLower(e.NodeB)
		if a == b {
			continue
		}
		sets[a] = append(sets[a], collisionNbr{pk: b, name: names[b]})
		sets[b] = append(sets[b], collisionNbr{pk: a, name: names[a]})
	}
	for k, l := range sets {
		sortCollisionNbrs(l)
		w := 0
		for i := range l {
			if i == 0 || l[i].pk != l[w-1].pk {
				l[w] = l[i]
				w++
			}
		}
		sets[k] = l[:w]
	}
	return sets
}

// pairRank is a pair while it is ranked: values only, so a group allocates
// nothing per pair it does not keep.
type pairRank struct {
	a, b     string
	dist     float64
	hasDist  bool
	common   int
	hasNbrs  bool
	adjacent bool
}

// before is the pair order: most neighbours in common first (unknown
// counts as none), then the closest (unknown distance last), then by keys.
func (x *pairRank) before(y *pairRank) bool {
	if x.common != y.common {
		return x.common > y.common
	}
	if x.hasDist != y.hasDist {
		return x.hasDist
	}
	if x.hasDist && x.dist != y.dist {
		return x.dist < y.dist
	}
	if x.a != y.a {
		return x.a < y.a
	}
	return x.b < y.b
}

// collisionPairBefore is the pair order (pairRank.before) for served pairs.
func collisionPairBefore(x, y *collisionPair) bool {
	rx, ry := rankOfPair(x), rankOfPair(y)
	return rx.before(&ry)
}

func rankOfPair(p *collisionPair) pairRank {
	r := pairRank{a: p.A, b: p.B}
	if p.DistKm != nil {
		r.dist, r.hasDist = *p.DistKm, true
	}
	if p.CommonNeighbors != nil {
		r.common, r.hasNbrs = *p.CommonNeighbors, true
	}
	return r
}

func (x *pairRank) pair() collisionPair {
	p := collisionPair{A: x.a, B: x.b}
	if x.hasDist {
		d := x.dist
		p.DistKm = &d
	}
	if x.hasNbrs {
		c, adj := x.common, x.adjacent
		p.CommonNeighbors, p.AreNeighbors = &c, &adj
	}
	return p
}

func hasCollisionPosition(cn *collisionNode) bool {
	return cn.Lat != 0 || cn.Lon != 0
}

// countCommonNbrs counts the keys two sorted neighbour lists share.
func countCommonNbrs(x, y []collisionNbr) int {
	n, i, j := 0, 0, 0
	for i < len(x) && j < len(y) {
		switch {
		case x[i].pk == y[j].pk:
			n++
			i++
			j++
		case x[i].pk < y[j].pk:
			i++
		default:
			j++
		}
	}
	return n
}

func hasNbr(l []collisionNbr, pk string) bool {
	i := sort.Search(len(l), func(i int) bool { return l[i].pk >= pk })
	return i < len(l) && l[i].pk == pk
}

// rankCollisionPairs ranks every pair of a group's members. nbrs[i] holds
// the sorted first-hop neighbours of nodes[i], nil when it has no
// neighbour data. limit caps Ranked (0 or less: every pair); the other
// fields always cover every pair.
func rankCollisionPairs(nodes []collisionNode, nbrs [][]collisionNbr, limit int) collisionPairSet {
	m := len(nodes)
	out := collisionPairSet{Count: m * (m - 1) / 2}
	keys := make([]string, m) // lower case, as the neighbour lists key them
	for i := range nodes {
		keys[i] = strings.ToLower(nodes[i].PublicKey)
		if hasCollisionPosition(&nodes[i]) {
			out.WithCoords++
		}
	}
	nbrOf := func(i int) []collisionNbr {
		if i < len(nbrs) && len(nbrs[i]) > 0 {
			return nbrs[i]
		}
		return nil
	}
	keep := out.Count
	if limit > 0 && limit < keep {
		keep = limit
	}
	top := make([]pairRank, 0, keep)
	var closest pairRank
	maxCommon := -1
	for i := 0; i < m; i++ {
		for j := i + 1; j < m; j++ {
			r := pairRank{a: nodes[i].PublicKey, b: nodes[j].PublicKey}
			if r.a > r.b {
				r.a, r.b = r.b, r.a
			}
			if hasCollisionPosition(&nodes[i]) && hasCollisionPosition(&nodes[j]) {
				r.dist = haversineKm(nodes[i].Lat, nodes[i].Lon, nodes[j].Lat, nodes[j].Lon)
				r.hasDist = true
				if r.dist > out.MaxDistKm {
					out.MaxDistKm = r.dist
				}
				if !closest.hasDist || r.dist < closest.dist || (r.dist == closest.dist && (r.a < closest.a || (r.a == closest.a && r.b < closest.b))) {
					closest = r
				}
			}
			if ni, nj := nbrOf(i), nbrOf(j); ni != nil && nj != nil {
				r.hasNbrs = true
				r.common = countCommonNbrs(ni, nj)
				r.adjacent = hasNbr(ni, keys[j])
				if r.common > maxCommon {
					maxCommon = r.common
				}
			}
			if limit <= 0 {
				top = append(top, r) // sorted once below
				continue
			}
			if len(top) == keep && (keep == 0 || !r.before(&top[keep-1])) {
				continue
			}
			k := sort.Search(len(top), func(k int) bool { return r.before(&top[k]) })
			if len(top) < keep {
				top = append(top, pairRank{})
			}
			copy(top[k+1:], top[k:len(top)-1])
			top[k] = r
		}
	}
	if limit <= 0 {
		sort.Slice(top, func(x, y int) bool { return top[x].before(&top[y]) })
	}
	out.Ranked = make([]collisionPair, len(top))
	for k := range top {
		out.Ranked[k] = top[k].pair()
	}
	if closest.hasDist {
		p := closest.pair()
		out.Closest = &p
	}
	if maxCommon >= 0 {
		out.MaxCommon = &maxCommon
	}
	return out
}

// collisionClass labels a group by its closest pair with a known distance:
// Distant only when every such pair is far apart. A group without one is
// incomplete, whatever its members share; the list orders it by its
// neighbours in common like any other group.
func collisionClass(minDistKm float64) string {
	switch {
	case minDistKm < 50:
		return "local"
	case minDistKm < 200:
		return "regional"
	default:
		return "distant"
	}
}

// setMembers sets a group's members and everything derived from them: the
// count, positions, distances, pairs and label. nbrs is parallel to nodes.
func (c *collisionEntry) setMembers(nodes []collisionNode, nbrs [][]collisionNbr) {
	ps := rankCollisionPairs(nodes, nbrs, collisionPairCap)
	c.Nodes, c.nbrs, c.Appearances = nodes, nbrs, len(nodes)
	c.WithCoords, c.MaxDistKm = ps.WithCoords, ps.MaxDistKm
	c.Pairs, c.PairCount, c.MaxCommonNeighbors = ps.Ranked, ps.Count, ps.MaxCommon
	c.MinDistKm, c.ClosestPair, c.Classification = nil, nil, "incomplete"
	if ps.Closest != nil {
		d := *ps.Closest.DistKm
		c.MinDistKm = &d
		c.ClosestPair = []string{ps.Closest.A, ps.Closest.B}
		c.Classification = collisionClass(d)
	}
}

// sortCollisions orders the Collision Risk list: the groups whose pairs
// share the most first-hop neighbours first, then by the closest pair
// (no known distance last), then the most members, then the prefix (unique,
// so the order is total, #321).
func sortCollisions(list []collisionEntry) {
	common := func(c *collisionEntry) int {
		if c.MaxCommonNeighbors == nil {
			return 0
		}
		return *c.MaxCommonNeighbors
	}
	sort.Slice(list, func(i, j int) bool {
		x, y := &list[i], &list[j]
		if cx, cy := common(x), common(y); cx != cy {
			return cx > cy
		}
		if (x.MinDistKm != nil) != (y.MinDistKm != nil) {
			return x.MinDistKm != nil
		}
		if x.MinDistKm != nil && *x.MinDistKm != *y.MinDistKm {
			return *x.MinDistKm < *y.MinDistKm
		}
		if x.Appearances != y.Appearances {
			return x.Appearances > y.Appearances
		}
		return x.Prefix < y.Prefix
	})
}

// visibleNbrs returns l without hidden neighbours (l itself when none is),
// nil when none is left: a member whose neighbours are all hidden has no
// neighbour data, like one the graph does not know.
func visibleNbrs(p *hiddenPredicate, l []collisionNbr) []collisionNbr {
	var out []collisionNbr
	for i := range l {
		if p.hidesIdentity(l[i].pk, l[i].name) {
			if out == nil {
				out = make([]collisionNbr, i, len(l))
				copy(out, l[:i])
			}
			continue
		}
		if out != nil {
			out = append(out, l[i])
		}
	}
	if out == nil {
		return l
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

// distinctCollisionNbrs returns the distinct neighbours of every member of
// the collisions.
func distinctCollisionNbrs(list []collisionEntry) []collisionNbr {
	seen := make(map[string]struct{})
	var out []collisionNbr
	for i := range list {
		for _, l := range list[i].nbrs {
			for _, nb := range l {
				if _, ok := seen[nb.pk]; !ok {
					seen[nb.pk] = struct{}{}
					out = append(out, nb)
				}
			}
		}
	}
	return out
}

// hiddenCollisionNbrs returns the keys of the hidden neighbours among
// nbrs, nil when none is hidden.
func hiddenCollisionNbrs(p *hiddenPredicate, nbrs []collisionNbr) map[string]struct{} {
	var out map[string]struct{}
	for i := range nbrs {
		if p.hidesIdentity(nbrs[i].pk, nbrs[i].name) {
			if out == nil {
				out = make(map[string]struct{})
			}
			out[nbrs[i].pk] = struct{}{}
		}
	}
	return out
}

// visibleCollisionEntry returns c without its hidden members and
// neighbours, with its pairs, distances and label redone over what is
// left, so no number counts a hidden node. keep is false when fewer than
// two members are left; changed is false when nothing in c is hidden (c
// itself is returned).
// hiddenNbrs holds the hidden neighbours' keys (hiddenCollisionNbrs).
func visibleCollisionEntry(p *hiddenPredicate, c collisionEntry, hiddenNbrs map[string]struct{}) (out collisionEntry, keep, changed bool) {
	hidden := false
	for i := range c.Nodes {
		if hidesCollisionNode(p, &c.Nodes[i]) {
			hidden = true
			break
		}
	}
	for i := 0; !hidden && len(hiddenNbrs) > 0 && i < len(c.nbrs); i++ {
		for k := range c.nbrs[i] {
			if _, ok := hiddenNbrs[c.nbrs[i][k].pk]; ok {
				hidden = true
				break
			}
		}
	}
	if !hidden {
		return c, true, false
	}
	nodes := make([]collisionNode, 0, len(c.Nodes))
	nbrs := make([][]collisionNbr, 0, len(c.Nodes))
	for i := range c.Nodes {
		if hidesCollisionNode(p, &c.Nodes[i]) {
			continue
		}
		nodes = append(nodes, c.Nodes[i])
		var l []collisionNbr
		if i < len(c.nbrs) {
			l = visibleNbrs(p, c.nbrs[i])
		}
		nbrs = append(nbrs, l)
	}
	if len(nodes) < 2 {
		return c, false, true
	}
	c.setMembers(nodes, nbrs)
	return c, true, true
}
