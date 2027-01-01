package main

import "slices"

// relay_count_route.go — #2106: when a message was heard both by flood and
// by a non-flood route, its relay figures count only the repeaters its
// flood copies name.
//
// resolvedPubkeyReverse holds every hop any copy's resolved_path names: it is
// the node-membership index (a node is in the path of every packet that names
// it), and that stays so. The readers that count repeaters which passed a
// packet on (distinctRelayCount: Relay Airtime Share, the cost page, View
// Path, bots, wardriving; relayHashes: the DAGI area pass and traffic walk)
// must not count a direct copy's hops when the message was also heard by
// flood: a flood forwarder appends its own hash before it retransmits
// (firmware Mesh.cpp routeRecvPacket), so a flood path names who passed the
// copy on; a direct forwarder removes itself (removeSelfFromPath), so a
// direct path heard on air names the hops still to go. A message heard only
// by flood, or only by other routes, keeps today's figure: every named hop.
//
// Each copy is classified by the existing rule (txRoute.isFloodObservation,
// observationRouteType). s.nonFloodRelays[txID] holds the hashes only
// non-flood copies named. A transmission holds a record exactly when it has
// a flood copy and a non-flood copy that names a repeater, so a direct-only
// message holds none. The record is the same whatever order the copies came
// in, and it stays (perhaps empty) until the transmission goes: the bots
// worker relies on relayFigure's floodOnly never turning back to false.

// nonFloodRelayBytes is the memory one record of n hashes holds. A function
// of n alone, as resolvedRelayBytes is.
func nonFloodRelayBytes(n int) int64 {
	return perNonFloodRecordBytes + int64(max(n, 0))*perNonFloodRelayBytes
}

// nonFloodRelayCharge is what tx's record is charged in txChargedBytes: 0
// without a record. Must hold s.mu.
func (s *PacketStore) nonFloodRelayCharge(txID int) int64 {
	rec, ok := s.nonFloodRelays[txID]
	if !ok {
		return 0
	}
	return nonFloodRelayBytes(len(rec))
}

// noteRelayRoute updates tx's record for observation o, whose resolved hops
// are pubkeys. It runs before the hops go into the reverse index, and o is
// not yet in tx.Observations. Must hold s.mu.
func (s *PacketStore) noteRelayRoute(tx *StoreTx, o *StoreObs, pubkeys []string) {
	if !s.useResolvedPathIndex || o == nil {
		return
	}
	route := snapshotTxRoute(tx)
	flood := route.isFloodObservation(o)
	rev := s.resolvedPubkeyReverse[tx.ID]
	rec, has := s.nonFloodRelays[tx.ID]
	if !has {
		if (flood && len(rev) == 0) || (!flood && !namesRepeater(pubkeys)) {
			return // this copy cannot be the second kind
		}
		// Without a record, every hash in rev came from copies of one kind:
		// flood ones when an earlier copy was flood, else non-flood ones.
		if floodCopySeen(route, tx.Observations) == flood {
			return // still one kind: today's figure
		}
		if flood {
			rec = slices.Clone(rev) // all named by non-flood copies so far
		}
	}
	before := s.nonFloodRelayCharge(tx.ID)
	for _, pk := range pubkeys {
		if pk == "" {
			continue
		}
		h := resolvedPubkeyHash(pk)
		if flood {
			if i := slices.Index(rec, h); i >= 0 {
				rec = slices.Delete(rec, i, i+1)
			}
		} else if !slices.Contains(rev, h) && !slices.Contains(rec, h) {
			rec = append(rec, h) // named by no flood copy or earlier copy
		}
	}
	if s.nonFloodRelays == nil {
		s.nonFloodRelays = make(map[int][]uint64)
	}
	s.nonFloodRelays[tx.ID] = rec
	s.trackedBytes += s.nonFloodRelayCharge(tx.ID) - before
}

// namesRepeater reports whether pubkeys holds a resolved hop.
func namesRepeater(pubkeys []string) bool {
	return slices.ContainsFunc(pubkeys, func(pk string) bool { return pk != "" })
}

// floodCopySeen reports whether one of obs was received by flood.
func floodCopySeen(route txRoute, obs []*StoreObs) bool {
	return slices.ContainsFunc(obs, route.isFloodObservation)
}

// relayRouteTally collects, per route kind, what one transmission's copies
// name, for a loader that indexes a transmission's hops in one call
// (loadChunkWhere). record is the record noteRelayRoute ends on after the
// same copies, in any order.
type relayRouteTally struct {
	flood, nonFlood []uint64 // distinct hashes flood / non-flood copies named
	floodSeen       bool     // a flood copy, naming a repeater or not
}

func (r *relayRouteTally) add(flood bool, pubkeys []string) {
	r.floodSeen = r.floodSeen || flood
	for _, pk := range pubkeys {
		if pk == "" {
			continue
		}
		set := &r.nonFlood
		if flood {
			set = &r.flood
		}
		if h := resolvedPubkeyHash(pk); !slices.Contains(*set, h) {
			*set = append(*set, h)
		}
	}
}

// record returns the hashes only non-flood copies named, and whether the
// transmission holds a record at all.
func (r *relayRouteTally) record() ([]uint64, bool) {
	if !r.floodSeen || len(r.nonFlood) == 0 {
		return nil, false
	}
	return slices.Clip(slices.DeleteFunc(r.nonFlood, func(h uint64) bool { return slices.Contains(r.flood, h) })), true
}

// setRelayRecord stores the record a loader's tally made for a transmission
// new to the store. Must hold s.mu.
func (s *PacketStore) setRelayRecord(txID int, t relayRouteTally) {
	rec, ok := t.record()
	if !ok || !s.useResolvedPathIndex {
		return
	}
	if s.nonFloodRelays == nil {
		s.nonFloodRelays = make(map[int][]uint64)
	}
	s.nonFloodRelays[txID] = rec
	s.trackedBytes += s.nonFloodRelayCharge(txID)
}

// relayFigure returns tx's distinct repeaters (distinctRelayCount) and
// whether a flood copy decided them. floodOnly never turns back to false, and
// the count only grows while floodOnly holds and only grows while it does
// not, so (floodOnly, n) compared in that order never goes back: the bots
// worker (asRaiseRelays) keeps the highest. Must hold s.mu at least RLock.
func (s *PacketStore) relayFigure(tx *StoreTx) (n int, floodOnly bool) {
	if tx == nil || !s.useResolvedPathIndex {
		return 0, false
	}
	n = len(s.resolvedPubkeyReverse[tx.ID])
	if rec, ok := s.nonFloodRelays[tx.ID]; ok {
		return n - len(rec), true // a record's hashes are in the reverse record
	}
	return n, false
}

// relayHashes returns the relay hashes of tx that its relay figures count:
// the flood copies' when the message was heard both ways, else every named
// hop (resolvedPubkeyReverse). The slice may be the index's own: the caller
// must not change it. Must hold s.mu at least RLock.
func (s *PacketStore) relayHashes(tx *StoreTx) []uint64 {
	if tx == nil || !s.useResolvedPathIndex {
		return nil
	}
	rev := s.resolvedPubkeyReverse[tx.ID]
	rec := s.nonFloodRelays[tx.ID]
	if len(rec) == 0 {
		return rev
	}
	out := make([]uint64, 0, len(rev)-len(rec))
	for _, h := range rev {
		if !slices.Contains(rec, h) {
			out = append(out, h)
		}
	}
	return out
}
