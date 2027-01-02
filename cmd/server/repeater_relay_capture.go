package main

import "slices"

// repeater_relay_capture.go — #2130: the relay pass's copy of the store.
//
// computeRepeaterRelaySnapshot used to walk every observation of every
// relay candidate under the store's read lock (about ten seconds on seven
// days of a busy network). While it did, the poller's write lock waited,
// and Go's RWMutex let no new reader in: every request that reads the
// store stalled until the pass was done. The pass now takes the lock only
// to copy what it reads that can change (captureRelayStore), and does the
// walks after releasing it.
//
// What is safe to read after the lock is released, and why:
//   - relayTx copies a transmission's mutable fields under the lock
//     (FirstSeen, the route state, the scope and the display path can be
//     rewritten by ingest and the content-hash migration) and its
//     observation slice header. Observations are only appended past the
//     copied length or the slice is replaced (hash migration), never
//     rewritten in place; an observation's Direction, ObserverID, PathJSON
//     and wire route are set before it is published and never change. The
//     StoreTx pointer is kept for its ID and its decoded JSON
//     (ParsedDecoded: DecodedJSON never changes, the parse is a sync.Once).
//   - byPathHop and byNode are copied as maps of slice headers, not of their
//     elements. Ingest only appends to those slices, past the copied length.
//     Reindexing, eviction and the hash migration compact or sort them in
//     place; while an unlocked reader holds copied headers (indexReaders >
//     0) they write a new slice instead (deleteTxsFunc, sortTxsStable), so
//     the copied elements stay as they were when the lock was held.
// Every value the pass reads therefore comes from one store state, the one
// at the copy, as TestRepeaterRelayInfoMap_ConcurrentIngestAndEviction
// requires.

// relayTx is one transmission's relay-relevant state copied under s.mu
// (relayTxOf, copyRelayTx): 136 bytes.
type relayTx struct {
	tx     *StoreTx // ID and ParsedDecoded only, both fixed once published
	obs    []*StoreObs
	path   string   // display path_json
	hops   []string // its parse, when hopsOK
	route  txRoute
	first  string // FirstSeen
	scope  string
	pt     int32 // payload type, -1 when absent
	rawLen int32 // len(RawHex)
	hopsOK bool
}

// relayTxOf copies tx's relay state; the caller holds s.mu. Its display
// path parse is txGetParsedPath's, as the per-node relay pass always read.
func relayTxOf(tx *StoreTx) relayTx {
	v := copyRelayTx(tx)
	v.hops, v.hopsOK = txGetParsedPath(tx), true
	return v
}

// copyRelayTx is relayTxOf without parsing a path that was never parsed:
// the bulk pass copies every transmission under the lock and parses such a
// path (rare: the store parses every display path it sets) after it.
func copyRelayTx(tx *StoreTx) relayTx {
	v := relayTx{tx: tx, obs: tx.Observations, path: tx.PathJSON, route: snapshotTxRoute(tx),
		first: tx.FirstSeen, scope: tx.ScopeName, pt: -1, rawLen: int32(len(tx.RawHex))}
	if tx.pathParsed {
		v.hops, v.hopsOK = tx.parsedPath, true
	}
	if tx.PayloadType != nil {
		v.pt = int32(*tx.PayloadType)
	}
	return v
}

// parsedPath is the display path's hops (txGetParsedPath on the copy).
func (v *relayTx) parsedPath() []string {
	if !v.hopsOK {
		v.hops, v.hopsOK = parsePathJSON(v.path), true
	}
	return v.hops
}

// hasObservedFloodPath is txHasObservedFloodPath on the copy.
func (v *relayTx) hasObservedFloodPath() bool {
	return v.route.hasRouteType && (v.route.routeType == 0 || v.route.routeType == routeTypeFlood)
}

// relayStoreCopy is what one bulk relay pass reads of the store: every
// transmission of byTxID (txs, and byID their index: see relayPassRef) and
// byPathHop and byNode as slice headers.
type relayStoreCopy struct {
	txs     []relayTx
	byID    map[int]int32
	pathHop map[string][]*StoreTx
	byNode  map[string][]*StoreTx
}

// relayIndexList is one index entry copied under the lock; the maps are
// built from them after it.
type relayIndexList struct {
	key  string
	list []*StoreTx
}

// captureRelayStore copies the store for the bulk relay pass; the caller
// holds s.mu for reading. O(transmissions + index keys) under the lock, no
// index element and no observation copied. txs is filled in place (its
// capacity sized by the caller outside the lock).
//
// Every indexed transmission is in byTxID, and every one of s.packets is in
// byTxID too, so when byTxID is no larger they hold the same transmissions,
// and s.packets is walked: in memory order it copies 300,000 in about 45 ms,
// byTxID's map order takes 110 ms. byTxID is larger while a background load
// has indexed a batch it has not yet merged into s.packets; then it is
// walked. A transmission an index names that was not copied sends the pass
// to its locked fallback (relaySnapshotPass), so a broken invariant costs
// time, never numbers.
func (s *PacketStore) captureRelayStore(txs []relayTx, lists []relayIndexList) ([]relayTx, []relayIndexList, int) {
	if len(s.byTxID) <= len(s.packets) {
		for _, tx := range s.packets {
			txs = append(txs, copyRelayTx(tx))
		}
	} else {
		for _, tx := range s.byTxID {
			if tx != nil {
				txs = append(txs, copyRelayTx(tx))
			}
		}
	}
	for k, l := range s.byPathHop {
		lists = append(lists, relayIndexList{k, l})
	}
	nPathHop := len(lists)
	for k, l := range s.byNode {
		lists = append(lists, relayIndexList{k, l})
	}
	return txs, lists, nPathHop
}

// buildRelayStoreCopy builds the lookup maps of a capture, outside the lock.
func buildRelayStoreCopy(txs []relayTx, lists []relayIndexList, nPathHop int) *relayStoreCopy {
	c := &relayStoreCopy{txs: txs, byID: make(map[int]int32, len(txs)),
		pathHop: make(map[string][]*StoreTx, nPathHop), byNode: make(map[string][]*StoreTx, len(lists)-nPathHop)}
	for i := range txs {
		c.byID[txs[i].tx.ID] = int32(i)
	}
	for i, l := range lists {
		if i < nPathHop {
			c.pathHop[l.key] = l.list
		} else {
			c.byNode[l.key] = l.list
		}
	}
	return c
}

// sharedIndexSlices reports whether an unlocked reader holds copied
// byPathHop/byNode slice headers (captureRelayStore): a writer must then
// not compact or sort those slices in place. Caller holds s.mu for writing,
// which orders it after the reader's increment (made under the read lock);
// the reader's decrement follows its last read, so a writer that reads 0
// writes after every read. The writers do not always copy instead:
// eviction compacts these lists under the write lock every minute and
// would then allocate a new slice for each list it touches.
func (s *PacketStore) sharedIndexSlices() bool {
	return s.indexReaders.Load() > 0
}

// deleteTxsFunc is slices.DeleteFunc(list, del), or with cow the kept
// elements in a new slice, list itself untouched (a reader may hold it).
// del is called once per element, in order, either way. Returns list when
// nothing was deleted.
func deleteTxsFunc(list []*StoreTx, cow bool, del func(*StoreTx) bool) []*StoreTx {
	if !cow {
		return slices.DeleteFunc(list, del)
	}
	var out []*StoreTx
	for i, t := range list {
		if del(t) {
			if out == nil {
				out = make([]*StoreTx, i, len(list)-1)
				copy(out, list[:i])
			}
			continue
		}
		if out != nil {
			out = append(out, t)
		}
	}
	if out == nil {
		return list
	}
	return out
}

// sortTxsStable is slices.SortStableFunc(list, cmp), or with cow on a copy.
func sortTxsStable(list []*StoreTx, cow bool, cmp func(a, b *StoreTx) int) []*StoreTx {
	if cow {
		if slices.IsSortedFunc(list, cmp) {
			return list
		}
		list = slices.Clone(list)
	}
	slices.SortStableFunc(list, cmp)
	return list
}

// A relayStoreCopy's byID value is a transmission's index in txs until the
// pass adds the transmission, then relayPassRef of its index in the pass's
// own records: one lookup per candidate answers both questions.
func relayPassRef(i int) int32 { return int32(-1 - i) }

// relayPassIndex is the pass's record index of a byID value, ok false while
// the transmission is not added.
func relayPassIndex(v int32) (int, bool) { return int(-1 - v), v < 0 }
