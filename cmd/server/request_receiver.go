package main

import (
	"strings"
	"time"
)

// #1769: a REQ names its receiver by one byte. The last hop of a direct
// route is the repeater next to the receiver (see lastPathHop), so the
// neighbour graph can tell which nodes with that byte could have been
// asked. It is good at saying "probably not this node" and seldom proves
// one receiver, so it is reported as evidence, never as a fact.

// RequestReceiverEvidence splits RepeaterRequestStats.Requests by what
// the routes say about this node. The three counts add up to Requests.
type RequestReceiverEvidence struct {
	// The last hop of the route is a known neighbour of this node.
	CouldBeThisNode uint32 `json:"couldBeThisNode"`
	// The last hop is a known neighbour of another listed node with the
	// prefix and not of this one, which is well known enough to rule out.
	ProbablyOtherNode uint32 `json:"probablyOtherNode"`
	// No usable route, or a route that says nothing about this node.
	Unknown uint32 `json:"unknown"`
	// Some last hops did not fit the hourly cap, so requests without a hop
	// of their own are not given their pair's evidence.
	Incomplete bool `json:"incomplete"`
}

// A node is well known enough to be ruled out when the neighbour graph has
// at least requestRuleOutNeighbours visible, resolved neighbours of it with
// requestRuleOutSightings sightings together, and it was first seen at
// least requestRuleOutAge ago. Not being a neighbour of a hop says little
// about a node that is new, rarely heard or without neighbour data.
const (
	requestRuleOutNeighbours = 3
	requestRuleOutSightings  = 20
	requestRuleOutAge        = 7 * 24 * time.Hour
)

// requestFirstSeen keeps the first_seen (unix seconds, 0 if unreadable) of
// the nodes a ruling out can concern: those whose byte has kept last hops
// and is shared by another current node. Everything else costs nothing.
func (p *requestSnapshot) requestFirstSeen(nodes []nodeInfo) {
	for _, n := range nodes {
		key, ok := exitHintKey(n.PublicKey)
		if !ok || len(p.totals[key[0]].routes) == 0 || len(p.peers[key[0]]) < 2 {
			continue
		}
		if p.firstSeen == nil {
			p.firstSeen = make(map[string]int64)
		}
		var at int64
		if t := parseNodeTimestamp(n.FirstSeen); !t.IsZero() {
			at = t.Unix()
		}
		p.firstSeen[strings.ToLower(n.PublicKey)] = at
	}
}

// requestHopFact is what the snapshot knows of one last hop.
type requestHopFact struct {
	pk         string              // the one repeater or room server it names, else ""
	neighbours map[string]struct{} // that node's resolved neighbours
}

// requestHopFacts resolves each distinct last hop of the window once per
// snapshot, by the prefix map's candidates (uniqueRelay): only a hop that
// names exactly one known repeater or room server counts. Hidden nodes are resolved like any
// other, so a hidden twin makes a hop ambiguous instead of wrong; whether a
// node may be shown is decided per request.
func requestHopFacts(totals *[256]requestSummary, pm *prefixMap, graph *NeighborGraph) map[uint32]requestHopFact {
	var facts map[uint32]requestHopFact
	for i := range totals {
		for _, h := range totals[i].routes {
			if _, done := facts[h.hop]; done {
				continue
			}
			if facts == nil {
				facts = make(map[uint32]requestHopFact)
			}
			var fact requestHopFact
			if pm != nil {
				if n := pm.uniqueRelay(requestHopHex(h.hop)); n != nil {
					fact.pk = strings.ToLower(n.PublicKey)
					fact.neighbours = resolvedNeighbours(graph, fact.pk)
				}
			}
			facts[h.hop] = fact
		}
	}
	return facts
}

// resolvedNeighbours is pk's neighbours whose edge names both ends.
func resolvedNeighbours(graph *NeighborGraph, pk string) map[string]struct{} {
	if graph == nil {
		return nil
	}
	var out map[string]struct{}
	for _, e := range graph.Neighbors(pk) {
		other, ok := edgeOther(e, pk)
		if !ok {
			continue
		}
		if out == nil {
			out = make(map[string]struct{})
		}
		out[other] = struct{}{}
	}
	return out
}

// edgeOther is the resolved far end of a resolved edge of pk.
func edgeOther(e *NeighborEdge, pk string) (string, bool) {
	if e.Ambiguous || e.NodeA == "" || e.NodeB == "" {
		return "", false
	}
	other := strings.ToLower(e.NodeA)
	if other == pk {
		other = strings.ToLower(e.NodeB)
	}
	return other, other != pk
}

// wellKnown is the rule above. Only visible neighbours count, so a hidden
// one can never change what the page shows.
func (p *requestSnapshot) wellKnown(pk string, vis requestVisibility, graph *NeighborGraph) bool {
	first, known := p.firstSeen[pk]
	if !known || first == 0 || p.at.Unix()-first < int64(requestRuleOutAge/time.Second) || graph == nil {
		return false
	}
	var neighbours, sightings int
	for _, e := range graph.Neighbors(pk) {
		if other, ok := edgeOther(e, pk); ok && vis.visible(other) {
			neighbours++
			sightings += e.Count
		}
	}
	return neighbours >= requestRuleOutNeighbours && sightings >= requestRuleOutSightings
}

// receiverEvidence classifies each kept last hop for pk: could be this
// node (pk is a neighbour of the hop), probably another node (a visible
// other node with the prefix is, pk is not, and pk is well known), or
// nothing. A hop that names a hidden or blacklisted node says nothing, and
// only visible nodes can be "another node": no count can then depend on a
// node the page may not show. A pair's requests without usable evidence of
// their own follow its evidence only if all of it points the same way.
// graph is the published neighbour graph, read per request so that the
// 30 s snapshot never keeps a replaced graph alive.
func (p *requestSnapshot) receiverEvidence(pk string, sum *requestSummary, others []string, vis requestVisibility, graph *NeighborGraph) RequestReceiverEvidence {
	out := RequestReceiverEvidence{Incomplete: sum.hopsIncomplete}
	ruleOut := len(others) > 0 && len(sum.routes) > 0 && p.wellKnown(pk, vis, graph)
	var could, other uint64
	for start := 0; start < len(sum.routes); {
		end := start + 1
		for end < len(sum.routes) && sum.routes[end].src == sum.routes[start].src {
			end++
		}
		pair := sum.routes[start:end]
		start = end
		var pc, po, usable uint32
		for _, h := range pair {
			fact := p.hopFacts[h.hop]
			if fact.pk == "" || !vis.visible(fact.pk) {
				continue
			}
			usable += h.requests
			if _, near := fact.neighbours[pk]; near {
				pc += h.requests
				continue
			}
			if !ruleOut {
				continue
			}
			for _, o := range others {
				if _, near := fact.neighbours[o]; near {
					po += h.requests
					break
				}
			}
		}
		if requests := pair[0].pairRequests; usable > 0 && usable <= requests && !sum.hopsIncomplete {
			switch rest := requests - usable; usable {
			case pc:
				pc += rest
			case po:
				po += rest
			}
		}
		could += uint64(pc)
		other += uint64(po)
	}
	// By construction could + other <= requests; clamp all the same, so the
	// three always add up.
	total := uint64(sum.requests)
	could = clampUint64(could, total)
	other = clampUint64(other, total-could)
	out.CouldBeThisNode, out.ProbablyOtherNode = uint32(could), uint32(other)
	out.Unknown = sum.requests - out.CouldBeThisNode - out.ProbablyOtherNode
	return out
}

func clampUint64(v, limit uint64) uint64 {
	if v > limit {
		return limit
	}
	return v
}
