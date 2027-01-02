package main

// topology_subpath_copy.go — #2143: what the topology pass and the subpath
// snapshot read of a transmission, copied under the store's read lock.
//
// Both passes used to resolve hops and count (topology) or build the hop
// context of every transmission (subpaths) while holding s.mu for reading:
// about 0.9 s and 0.4 s on seven days of a busy network, during which the
// poller's write lock, and every request queued behind it, waited. They now
// copy these few fields under the lock and do the rest after releasing it.
//
// Why the copies are safe to read after the lock is released: the display
// path, observer, SNR and first_seen of a transmission are rewritten by
// ingest (pickBestObservation) and the content-hash migration under the
// write lock, so they are copied, with the sender and, for a TRACE, the
// raw_hex. Strings are immutable and a parsed path is replaced, never
// modified in place.
//
// The copies write nothing to the transmission: a display path the store has
// not parsed is parsed on the copy (pathCopy.parsed), where txGetParsedPath
// would have written the transmission's cache under the read lock, and two
// readers could have written it at once.

// pathCopy is a transmission's display path: its path_json and, when the
// store parsed it, the parse.
type pathCopy struct {
	json   string
	hops   []string
	parsed bool
}

// copyTxPath copies tx's display path; the caller holds s.mu (at least
// RLock). It writes nothing to tx.
func copyTxPath(tx *StoreTx) pathCopy {
	return pathCopy{json: tx.PathJSON, hops: tx.parsedPath, parsed: tx.pathParsed}
}

// parsedHops returns the parsed display path (txGetParsedPath on the copy).
func (p *pathCopy) parsedHops() []string {
	if !p.parsed {
		p.hops, p.parsed = parsePathJSON(p.json), true
	}
	return p.hops
}

// topoTx is what computeAnalyticsTopology reads of one transmission.
type topoTx struct {
	path     pathCopy
	sender   string // decoded pubKey (hop context)
	observer string // display observer id
	obsName  string
	rawHex   string // TRACE only: the completed-hop byte
	snr      float64
	hasSNR   bool
	trace    bool
}

// copyTopoTx copies tx for the topology pass; the caller holds s.mu.
func copyTopoTx(tx *StoreTx) topoTx {
	v := topoTx{path: copyTxPath(tx), sender: txSenderPubkey(tx), observer: tx.ObserverID, obsName: tx.ObserverName}
	if tx.SNR != nil {
		v.snr, v.hasSNR = *tx.SNR, true
	}
	if tx.PayloadType != nil && *tx.PayloadType == PayloadTRACE {
		v.trace, v.rawHex = true, tx.RawHex
	}
	return v
}

// subpathTx is what snapshotSubpathPaths reads of one transmission: its
// display path and first_seen for the paths (when it is in the region), and
// its sender and observer for the hop context (always).
type subpathTx struct {
	path      pathCopy
	firstSeen string
	sender    string
	observer  string
	inRegion  bool
}

// copyTopologyTxs copies, under the store's read lock (the caller must not
// hold it), the transmissions of the window whose observers include one of
// regionObs (nil: any). The deferred unlock frees the lock even if the copy
// panics: the recomputers recover panics, and a read lock left held would
// block the poller and every request for good.
func (s *PacketStore) copyTopologyTxs(regionObs map[string]bool, window TimeWindow) []topoTx {
	s.mu.RLock()
	defer s.mu.RUnlock()
	txs := make([]topoTx, 0, len(s.packets)) // 128 B each
	for _, tx := range s.packets {
		if !window.Includes(tx.FirstSeen) {
			continue
		}
		if regionObs != nil {
			match := false
			for _, obs := range tx.Observations {
				if regionObs[obs.ObserverID] {
					match = true
					break
				}
			}
			if !match {
				continue
			}
		}
		txs = append(txs, copyTopoTx(tx))
	}
	return txs
}

// copySubpathTxs copies every transmission for the subpath snapshot under
// the store's read lock (the caller must not hold it), marking those with
// an observer in regionObs (nil: all). The sender is copied only when the
// hop context is built (withSender). The unlock is deferred, as in
// copyTopologyTxs.
func (s *PacketStore) copySubpathTxs(regionObs map[string]bool, withSender bool) []subpathTx {
	s.mu.RLock()
	defer s.mu.RUnlock()
	txs := make([]subpathTx, len(s.packets))
	for i, tx := range s.packets {
		in := true
		if regionObs != nil {
			in = false
			for _, obs := range tx.Observations {
				if regionObs[obs.ObserverID] {
					in = true
					break
				}
			}
		}
		txs[i] = subpathTx{path: copyTxPath(tx), firstSeen: tx.FirstSeen, observer: tx.ObserverID, inRegion: in}
		if withSender {
			txs[i].sender = txSenderPubkey(tx)
		}
	}
	return txs
}
