package main

import "math"

// #2050: the poller can ingest a transmission (id above its startup cursor)
// that lies in a background window the fill has not read yet, when the
// ingestor's clock is behind the server's by more than hotStartupHours. The
// fill then reads the row a second time. loadChunkWhere keeps the copy the
// store already holds (by id, s.byTxID) and hands the chunk's copy to these
// helpers.

// loadedCopyCharge is what the chunk scan added to its local trackedBytes
// total for dup, a transmission it built: the charge rechargeTx left, the
// dedup maps and each observation.
func loadedCopyCharge(dup *StoreTx) int64 {
	n := int64(dup.chargedBytes) + obsIndexBytes(dup)
	for _, o := range dup.Observations {
		n += estimateStoreObsBytes(o)
	}
	return n
}

// attachLoadedCopyLocked moves to live the observations of dup, the chunk's
// copy of it, that live does not hold yet (by id, or by observer and path),
// and indexes them as IngestNewObservations indexes an observation of a
// transmission in the store. resolvedPKs and fallbackPKs are the relay keys
// the chunk scan collected for dup; every index they feed is idempotent per
// (transmission, key). It returns the moved observations, charged to
// s.trackedBytes and s.totalObs here. Must hold s.mu for writing.
func (s *PacketStore) attachLoadedCopyLocked(live, dup *StoreTx, resolvedPKs, fallbackPKs []string, hopsSeen map[string]bool) []*StoreObs {
	var moved []*StoreObs
	oldPath := live.PathJSON
	for _, o := range dup.Observations {
		if s.byObsID[o.ID] != nil {
			continue
		}
		seen, knownObserver := live.lookupObservation(o.ObserverID, o.PathJSON)
		if seen {
			continue
		}
		o.TransmissionID = live.ID
		s.trackedBytes += live.addObservation(o, knownObserver)
		s.exitHint.observe(live, len(live.Observations)-1) // #1282
		live.mergeObservedPathHashSize(o.PathJSON)
		live.raiseLatestSeen(o.Timestamp)
		s.byObsID[o.ID] = o
		if o.ObserverID != "" {
			s.addByObserver(o.ObserverID, o)
		}
		s.totalObs++
		s.trackedBytes += estimateStoreObsBytes(o)
		moved = append(moved, o)
	}
	if len(moved) == 0 {
		return nil
	}
	// The message's live hop tally, if any, was built from live's copies
	// before these: the next live reception builds it again from all of
	// them (liveRelayFields), by whatever rule that counts.
	s.hopTallies.drop(live.ID)
	s.indexResolvedPathHops(live, resolvedPKs, hopsSeen)
	for _, pk := range fallbackPKs {
		s.addFallbackRelay(live, pk)
	}
	pickBestObservation(live)
	s.trackedBytes += rechargeTx(live)
	if live.PathJSON != oldPath {
		s.reindexTxPath(live, oldPath)
		s.invalidateRelayStatsCache()
	}
	return moved
}

// liveHopTallyFree marks a slot of liveHopTallies.order whose tally drop
// removed. No transmission has this id, so overwriting the slot deletes
// nothing from byTx.
const liveHopTallyFree = math.MinInt

// drop forgets txID's tally and frees its slot, so that slot, when the ring
// comes round to it, cannot delete a tally put for txID afterwards. The map
// holds only ids with a slot, so it stays within liveHopTalliesMax. O(1) when
// txID has no tally, else one scan of at most liveHopTalliesMax slots; only
// the background fill calls it, when it moved observations. Must hold s.mu
// for writing.
func (l *liveHopTallies) drop(txID int) {
	if _, ok := l.byTx[txID]; !ok {
		return
	}
	delete(l.byTx, txID)
	for i, id := range l.order {
		if id == txID {
			l.order[i] = liveHopTallyFree
		}
	}
}
