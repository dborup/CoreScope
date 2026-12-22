package main

// #740 M1 (place names): the postnummer and kommune a node is in, for
// GET /api/nodes/{pk}, read from the per-node DAGI membership cache
// (dagi_membership.go). No new data: one map lookup in the published
// snapshot, plus two grid-indexed searches only for a node just off the
// coast (coastPlace). No list endpoint carries it.

import (
	"math"

	"github.com/meshcore-analyzer/dagi"
)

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
// old one's), or abroad or at sea by dagi.IsForeign: more than
// dagi.DanishCoastKm outside every kommune. A position estimated from
// neighbours never reaches the snapshot (it holds the nodes table's
// lat/lon only).
//
// A node in a kommune costs one map lookup. One in no kommune polygon but
// within dagi.DanishCoastKm of one (a pier, a harbour, a coast the 225 m
// simplification moved inland) is not foreign, so it gets the nearest
// kommune and postnummer within that distance: two grid-indexed searches,
// for that rare node only (coastPlace).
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
		return s.idx.coastPlace(lat, lon)
	}
	out := &NodePlace{Kommune: s.idx.layers[DagiKommune].features[ki].area}
	if key, ok := s.idx.memberKey(p.at, DagiPostnummer); ok {
		f := &s.idx.layers[DagiPostnummer].features[p.at[DagiPostnummer]]
		// A group's members all carry the group's name (dagi.go).
		out.Postnummer = &DagiArea{Code: key, Name: f.area.Name}
	}
	return out
}

// coastPlace is the place of a position in no kommune: the nearest kommune
// and postnummer within dagi.DanishCoastKm, by the layers' precedence on a
// tie; nil when no kommune is that near (dagi.IsForeign's foreign side).
func (idx *dagiIndex) coastPlace(lat, lon float64) *NodePlace {
	x, y, ok := idx.units(lat, lon)
	if !ok {
		return nil
	}
	ki := idx.layers[DagiKommune].nearest(lat, lon, x, y, dagi.DanishCoastKm, idx.quantum)
	if ki < 0 {
		return nil
	}
	out := &NodePlace{Kommune: idx.layers[DagiKommune].features[ki].area}
	if area, _, _, ok := idx.postnummerPlacement(lat, lon, dagi.DanishCoastKm); ok {
		out.Postnummer = &area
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
