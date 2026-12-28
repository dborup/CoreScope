package main

import (
	"sort"
	"strings"
)

// Prefix partners on the node page (#1787).
//
// A repeater whose first key byte (or first two bytes) is shared by another
// repeater that hears the same nodes: on paths of that size a hop through
// one reads the same as a hop through the other (Mesh.cpp matches a hop by key prefix in the packet's path hash
// size, whatever size the node itself sends with). "Hears the same nodes"
// is a #1786 pair with a first-hop neighbour in common or whose two are
// each other's neighbours, from rankCollisionPairs over the group: in the
// stored neighbour edges (collision_pairs.go, #1807), not the node page's
// Neighbors table.
//
// The hash-collisions recomputer builds the index with its pass, from the
// same neighbour sets, and publishes it; node detail looks the node up by
// key (one map read) and leaves hidden nodes and neighbours out.

// NodePrefixPartner is one line of node.prefix_partners: the partner the
// node page names for one prefix size, and how many more there are.
type NodePrefixPartner struct {
	Bytes           int      `json:"bytes"`  // 1 or 2
	Prefix          string   `json:"prefix"` // upper-case hex, 2 x bytes characters
	PublicKey       string   `json:"public_key"`
	Name            string   `json:"name"`
	DistKm          *float64 `json:"dist_km"` // null: either has no position
	CommonNeighbors *int     `json:"common_neighbors"`
	AreNeighbors    *bool    `json:"are_neighbors"`
	Others          int      `json:"others"` // further partners at this size
}

// prefixPartnerCand is one partner of a node: its node, its first-hop
// neighbours (for the hidden filter) and the pair.
type prefixPartnerCand struct {
	node collisionNode
	nbrs []collisionNbr
	pair collisionPair
}

// prefixPartnerEntry holds a node's partners at one prefix size, best
// first (the #1786 pair order: most neighbours in common, then nearest).
type prefixPartnerEntry struct {
	bytes    int
	prefix   string
	self     collisionNode
	selfNbrs []collisionNbr
	cands    []prefixPartnerCand
}

// prefixPartnerIndex maps a lower-case key to its entries (1 and 2 bytes).
// Only nodes with at least one partner are in it.
type prefixPartnerIndex map[string][]prefixPartnerEntry

// isPrefixPartnerPair: a pair with a first-hop neighbour in common, or
// whose two are neighbours.
func isPrefixPartnerPair(p *collisionPair) bool {
	return p.CommonNeighbors != nil && (*p.CommonNeighbors > 0 || (p.AreNeighbors != nil && *p.AreNeighbors))
}

// buildPrefixPartnerIndex groups the nodes of the Collision Risk list
// (inCollisionRisk: repeaters with a known hash size, at least the prefix
// size; #1807) by their first byte and their first two bytes, ranks each
// group's pairs with rankCollisionPairs, and gives both nodes of every
// partner pair the other. The ranked order carries over to each node's
// list. A room server is left out: its forwarding is off by default
// (simple_room_server/MyMesh.cpp:671), so few hops go through one.
func buildPrefixPartnerIndex(nodes []collisionNode, nbrSets map[string][]collisionNbr) prefixPartnerIndex {
	idx := make(prefixPartnerIndex)
	for _, bytes := range []int{1, 2} {
		groups := make(map[string][]collisionNode)
		for i := range nodes {
			cn := &nodes[i]
			if !inCollisionRisk(cn, bytes) || len(cn.PublicKey) < bytes*2 {
				continue
			}
			p := strings.ToUpper(cn.PublicKey[:bytes*2])
			groups[p] = append(groups[p], *cn)
		}
		for prefix, members := range groups {
			if len(members) < 2 {
				continue
			}
			nb := make([][]collisionNbr, len(members))
			at := make(map[string]int, len(members))
			for i := range members {
				nb[i] = nbrSets[strings.ToLower(members[i].PublicKey)]
				at[members[i].PublicKey] = i
			}
			for _, p := range rankCollisionPairs(members, nb, 0).Ranked {
				if !isPrefixPartnerPair(&p) {
					continue
				}
				i, j := at[p.A], at[p.B]
				idx.add(bytes, prefix, members[i], nb[i], prefixPartnerCand{node: members[j], nbrs: nb[j], pair: p})
				idx.add(bytes, prefix, members[j], nb[j], prefixPartnerCand{node: members[i], nbrs: nb[i], pair: p})
			}
		}
	}
	return idx
}

func (idx prefixPartnerIndex) add(bytes int, prefix string, self collisionNode, selfNbrs []collisionNbr, c prefixPartnerCand) {
	key := strings.ToLower(self.PublicKey)
	list := idx[key]
	for i := range list {
		if list[i].bytes == bytes {
			list[i].cands = append(list[i].cands, c)
			return
		}
	}
	idx[key] = append(list, prefixPartnerEntry{bytes: bytes, prefix: prefix, self: self, selfNbrs: selfNbrs, cands: []prefixPartnerCand{c}})
}

// partnersOf returns the node page lines of pubkey, nil when it has no
// partner left once hidden nodes and neighbours (p) are left out.
func (idx prefixPartnerIndex) partnersOf(pubkey string, p *hiddenPredicate) []NodePrefixPartner {
	var out []NodePrefixPartner
	for _, e := range idx[strings.ToLower(pubkey)] {
		cands := e.visibleCands(p)
		if len(cands) == 0 {
			continue
		}
		c := cands[0]
		out = append(out, NodePrefixPartner{
			Bytes: e.bytes, Prefix: e.prefix,
			PublicKey: c.node.PublicKey, Name: c.node.Name,
			DistKm: c.pair.DistKm, CommonNeighbors: c.pair.CommonNeighbors, AreNeighbors: c.pair.AreNeighbors,
			Others: len(cands) - 1,
		})
	}
	return out
}

// visibleCands returns e's partners without hidden ones, each pair redone
// without hidden neighbours (a pair that no longer shares a neighbour and
// is no neighbour pair drops out), in the pair order. e.cands itself when
// nothing involved is hidden.
func (e *prefixPartnerEntry) visibleCands(p *hiddenPredicate) []prefixPartnerCand {
	if p == nil || !e.touchesHidden(p) {
		return e.cands
	}
	selfNbrs := visibleNbrs(p, e.selfNbrs)
	var out []prefixPartnerCand
	for _, c := range e.cands {
		if hidesCollisionNode(p, &c.node) {
			continue
		}
		nbrs := visibleNbrs(p, c.nbrs)
		ps := rankCollisionPairs([]collisionNode{e.self, c.node}, [][]collisionNbr{selfNbrs, nbrs}, 1)
		if len(ps.Ranked) == 1 && isPrefixPartnerPair(&ps.Ranked[0]) {
			out = append(out, prefixPartnerCand{node: c.node, nbrs: nbrs, pair: ps.Ranked[0]})
		}
	}
	sort.SliceStable(out, func(i, j int) bool { return collisionPairBefore(&out[i].pair, &out[j].pair) })
	return out
}

func (e *prefixPartnerEntry) touchesHidden(p *hiddenPredicate) bool {
	hides := func(l []collisionNbr) bool {
		for i := range l {
			if p.hidesIdentity(l[i].pk, l[i].name) {
				return true
			}
		}
		return false
	}
	if hides(e.selfNbrs) {
		return true
	}
	for i := range e.cands {
		if hidesCollisionNode(p, &e.cands[i].node) || hides(e.cands[i].nbrs) {
			return true
		}
	}
	return false
}

// PrefixPartnersFor returns the #1787 lines of a node from the index the
// last hash-collisions recompute published; nil before the first one.
// hidden gives the request's hidden rule; it is called only when the node
// has partners, so a node page without any pays one map read. Every call
// counts as a read of the hash-collisions recomputer for
// analytics.pauseWhenIdle (#492), as the index is that pass's output.
func (s *PacketStore) PrefixPartnersFor(pubkey string, hidden func() *hiddenPredicate) []NodePrefixPartner {
	if rc := s.recomputer(&s.recompHashCollisions); rc != nil {
		rc.markRead()
	}
	idx := s.prefixPartners.Load()
	if idx == nil || len((*idx)[strings.ToLower(pubkey)]) == 0 {
		return nil
	}
	var p *hiddenPredicate
	if hidden != nil {
		p = hidden()
	}
	return idx.partnersOf(pubkey, p)
}
