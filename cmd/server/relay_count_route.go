package main

import "slices"

// relay_count_route.go — #2106: the repeaters a transmission's relay
// figures count are those its flood copies name.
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
// direct path heard on air names the hops still to go.
//
// A message heard only by direct (or only on copies whose route is unknown)
// keeps today's figure, every named hop: those are the hops its route asks
// to carry it, which is what the readers have always shown for it.
//
// Each observation is classified when it is indexed, by the existing rule
// (txRoute.isFloodObservation, observationRouteType: the copy's own frame
// header, else unknown for a transmission seen both ways, else the
// transmission's route type). nonFloodRelays records, per transmission, the
// hashes only non-flood copies named, and whether a flood copy has been
// seen; only transmissions that ever had such a hash hold an entry, and it
// stays (empty) once flood copies named them all, so relayFigure's floodOnly
// never turns back to false (the bots worker relies on it). The result is
// the same in every arrival order, live and at Load.

// nonFloodRelays is one transmission's record in s.nonFloodRelays.
type nonFloodRelays struct {
	hashes    []uint64 // in resolvedPubkeyReverse[tx.ID], named by no flood copy
	floodSeen bool     // a flood copy of the transmission has been indexed
}

// nonFloodRelayBytes is the memory one record of n hashes holds. A function
// of n alone, as resolvedRelayBytes is.
func nonFloodRelayBytes(n int) int64 {
	return perNonFloodRecordBytes + int64(max(n, 0))*perNonFloodRelayBytes
}

// nonFloodRelayCharge is what tx's record is charged in txChargedBytes: 0
// without a record. Must hold s.mu.
func (s *PacketStore) nonFloodRelayCharge(txID int) int64 {
	e, ok := s.nonFloodRelays[txID]
	if !ok {
		return 0
	}
	return nonFloodRelayBytes(len(e.hashes))
}

// noteRelayRoute records which of pubkeys, the resolved hops of observation
// o of tx, only a non-flood copy names. It runs before the hops go into the
// reverse index (it reads what the index already holds). pubkeys may be
// empty: a flood copy that names no one still shows the message was heard
// by flood. Must hold s.mu.
func (s *PacketStore) noteRelayRoute(tx *StoreTx, o *StoreObs, pubkeys []string) {
	if !s.useResolvedPathIndex || o == nil {
		return
	}
	e, has := s.nonFloodRelays[tx.ID]
	route := snapshotTxRoute(tx)
	if route.isFloodObservation(o) {
		if !has { // the common case: nothing only a non-flood copy named
			return
		}
		before := s.nonFloodRelayCharge(tx.ID)
		e.floodSeen = true
		for _, pk := range pubkeys {
			if pk == "" {
				continue
			}
			h := resolvedPubkeyHash(pk)
			if i := slices.Index(e.hashes, h); i >= 0 {
				e.hashes = slices.Delete(e.hashes, i, i+1)
			}
		}
		s.nonFloodRelays[tx.ID] = e
		s.trackedBytes += s.nonFloodRelayCharge(tx.ID) - before
		return
	}
	before, n := s.nonFloodRelayCharge(tx.ID), len(e.hashes)
	rev := s.resolvedPubkeyReverse[tx.ID]
	for _, pk := range pubkeys {
		if pk == "" {
			continue
		}
		h := resolvedPubkeyHash(pk)
		if slices.Contains(rev, h) || slices.Contains(e.hashes, h) {
			continue // a flood copy or an earlier non-flood copy named it
		}
		e.hashes = append(e.hashes, h)
	}
	if len(e.hashes) == n {
		return
	}
	if !has {
		// The first hash only non-flood copies name: the flood copies seen
		// so far (o is not yet in tx.Observations) set floodSeen. Once per
		// transmission that gets a record.
		for _, prev := range tx.Observations {
			if route.isFloodObservation(prev) {
				e.floodSeen = true
				break
			}
		}
		if s.nonFloodRelays == nil {
			s.nonFloodRelays = make(map[int]nonFloodRelays)
		}
	}
	s.nonFloodRelays[tx.ID] = e
	s.trackedBytes += s.nonFloodRelayCharge(tx.ID) - before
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
	if n == 0 || len(s.nonFloodRelays) == 0 {
		return n, false // a record's hashes are in the reverse record
	}
	if e, ok := s.nonFloodRelays[tx.ID]; ok && e.floodSeen {
		return n - len(e.hashes), true
	}
	return n, false
}

// relayHashes returns the relay hashes of tx that its relay figures count:
// the flood copies' when the message was heard by flood, else every named
// hop (resolvedPubkeyReverse). The slice may be the index's own: the caller
// must not change it. Must hold s.mu at least RLock.
func (s *PacketStore) relayHashes(tx *StoreTx) []uint64 {
	if tx == nil || !s.useResolvedPathIndex {
		return nil
	}
	rev := s.resolvedPubkeyReverse[tx.ID]
	e, ok := s.nonFloodRelays[tx.ID]
	if !ok || !e.floodSeen {
		return rev
	}
	out := make([]uint64, 0, len(rev)-len(e.hashes))
	for _, h := range rev {
		if !slices.Contains(e.hashes, h) {
			out = append(out, h)
		}
	}
	return out
}
