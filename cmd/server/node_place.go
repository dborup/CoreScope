package main

// #740 M1 (place names): the postnummer and kommune a node is in, for
// GET /api/nodes/{pk}, read from the per-node DAGI membership cache
// (dagi_membership.go). No new data: one map lookup in the published
// snapshot. No list endpoint carries it.

import "math"

// NodePlace is a node's place on the node detail: the kommune its own
// position is in and, when the position is also in a postnummer, that
// postnummer as the DAGI filter keys it (a street postcode's group key and
// name, so it links to the same #/nodes?postnr= filter the node is a member
// of).
type NodePlace struct {
	Postnummer *DagiArea `json:"postnummer,omitempty"`
	Kommune    DagiArea  `json:"kommune"`
}

// NodePlace is the place of node pubkey whose row position is lat/lon, or
// nil for none: no usable position (none, 0/0, NaN, out of range), a coarse
// one (coarsePosition), a node the snapshot does not hold or holds at
// another position (it moved since the refresh, so the place would be the
// old one's), or a position locate puts in no kommune (abroad, or at sea
// beyond the coast rule's 250 m). A position estimated
// from neighbours never reaches the snapshot (it holds the nodes table's
// lat/lon only).
//
// The rule is the DAGI filter's (memberKey): a node has a place exactly
// when it is a member of that kommune, and of that postnummer when one is
// given, so the postnummer link, ?kommune= and the area counts list the
// node. A node just off the coast (a harbour, a pier, a coast the
// simplification moved inland) is located in the nearest kommune by
// locate's coast rule (#1504), so it is a member there and has that place.
func (s *dagiMembershipSnapshot) NodePlace(pubkey string, lat, lon float64) *NodePlace {
	if s == nil || !isValidNodePosition(lat, lon) || coarsePosition(lat, lon) {
		return nil
	}
	p, ok := s.nodes[pubkey]
	if !ok || !samePosition(p, lat, lon) {
		return nil
	}
	ki := p.at[DagiKommune]
	if ki < 0 {
		return nil
	}
	out := &NodePlace{Kommune: s.idx.layers[DagiKommune].features[ki].area}
	if key, ok := s.idx.memberKey(p.at, DagiPostnummer); ok {
		f := &s.idx.layers[DagiPostnummer].features[p.at[DagiPostnummer]]
		// A group's members all carry the group's name (dagi.go).
		out.Postnummer = &DagiArea{Code: key, Name: f.area.Name}
	}
	return out
}

// coarsePosition reports whether both coordinates have at most one decimal
// (about ±5 km): a postnummer would claim more than such a position holds.
func coarsePosition(lat, lon float64) bool {
	oneDecimal := func(v float64) bool {
		t := v * 10
		return math.Abs(t-math.Round(t)) < 1e-6
	}
	return oneDecimal(lat) && oneDecimal(lon)
}

// nodePlace is the place of a node for its detail, from the cache as it
// is: nil when DAGI is off or the cache was not created or refreshed yet
// (right after a start). It never creates, refreshes or waits for the
// cache, so the detail never waits for the DAGI asset or the node list.
func (s *PacketStore) nodePlace(pubkey string, lat, lon float64) *NodePlace {
	if !s.config.DagiEnabled() {
		return nil
	}
	m := s.dagiPtr.Load()
	if m == nil {
		return nil
	}
	return m.Snapshot().NodePlace(pubkey, lat, lon)
}
