package main

import (
	"context"
	"log"
	"sort"
	"strings"
	"time"

	"github.com/meshcore-analyzer/regions"
)

// GetRepeaterRelayInfoMap returns a cached pubkey → RepeaterRelayInfo
// map covering EVERY pubkey that currently appears as a path hop in any
// non-advert StoreTx. This is the bulk equivalent of calling
// GetRepeaterRelayInfo(pk, windowHours) once per node.
//
// Why this exists (issue #1257): handleNodes used to call the per-node
// helper inside a per-page loop. Each call grabbed its own RLock and
// re-parsed FirstSeen on every StoreTx indexed under that pubkey's
// byPathHop entry (plus, when the pubkey was >= 2 hex chars, the 1-byte
// prefix bucket — which on busy networks fans out to almost the whole
// non-advert tx set). For the default top-50 page of hot repeaters this
// burned 50 lock acquisitions and hundreds of thousands of timestamp
// parses per request, dominating /api/nodes latency.
//
// The cached map is keyed by lowercase pubkey/hop key (same shape as
// byPathHop). Lookups should use strings.ToLower(pk).
//
// The cache is refreshed by the background recomputer (every 5 min by
// default). This function never rebuilds inline on a populated cache —
// serving a slightly stale snapshot is always preferable to a 700ms
// on-request rebuild. The only time an inline compute happens is when
// the cache is nil (i.e. before the recomputer's synchronous prewarm
// completes, which can occur in tests without a running recomputer).
func (s *PacketStore) GetRepeaterRelayInfoMap(windowHours float64) map[string]RepeaterRelayInfo {
	s.repeaterEnrichMu.Lock()
	cached := s.repeaterRelayCache
	published := s.repeaterRelaySnapshot
	s.repeaterEnrichMu.Unlock()
	if cached != nil {
		return s.projectRelayScopes(cached, published)
	}

	// Cache is nil — recomputer hasn't prewarmed yet (edge case: tests
	// without a running recomputer, or a request racing the initial
	// synchronous prewarm). Build once inline; the recomputer takes over.
	snapshot := s.computeRepeaterRelaySnapshot(windowHours)

	s.repeaterEnrichMu.Lock()
	if s.repeaterRelayCache == nil {
		s.repeaterRelayCache = snapshot.info
		s.repeaterRelaySnapshot = snapshot
		s.repeaterRelayCacheWin = windowHours
		s.repeaterRelayAt = snapshot.generatedAt
	}
	cached = s.repeaterRelayCache
	published = s.repeaterRelaySnapshot
	s.repeaterEnrichMu.Unlock()
	return s.projectRelayScopes(cached, published)
}

func (s *PacketStore) projectRelayScopes(cached map[string]RepeaterRelayInfo, published *repeaterRelaySnapshot) map[string]RepeaterRelayInfo {
	set := currentScopeSupport(s.db)
	if published != nil && published.scopeSupport == set {
		return cached
	}
	if published != nil {
		if view := published.scopeView.Load(); view != nil && view.support == set {
			return view.info
		}
	}
	var projected map[string]RepeaterRelayInfo
	for pk, entry := range cached {
		visible := relayScopesForRead(entry, set)
		if len(visible.TransportedScopes) == len(entry.TransportedScopes) && len(visible.TransportedScopesRecent) == len(entry.TransportedScopesRecent) {
			continue
		}
		if projected == nil {
			projected = make(map[string]RepeaterRelayInfo, len(cached))
			for k, v := range cached {
				projected[k] = v
			}
		}
		projected[pk] = visible
	}
	if projected == nil {
		projected = cached
	}
	if published != nil {
		published.scopeView.Store(&repeaterRelayScopeView{support: set, info: projected})
	}
	return projected
}

func relayScopesForRead(info RepeaterRelayInfo, set *regions.ScopeSupport) RepeaterRelayInfo {
	info.TransportedScopes = visibleRelayScopes(info.TransportedScopes, set)
	info.TransportedScopesRecent = visibleRelayScopes(info.TransportedScopesRecent, set)
	return info
}

// computeRepeaterRelayInfoMap copies the relay candidate indexes under one
// short read lock (#2130, captureRelayStore), then, without any lock,
// pre-parses every FirstSeen timestamp and relay identity once (not
// once-per-pubkey-bucket), and emits one RepeaterRelayInfo per hop key and
// per confirmed relay key.
//
// Time-complexity invariant: O(unique candidate tx + observation-path hops +
// total candidate-bucket entries): each tx's identity-safe keys and timestamp
// are computed once (hop tokens memoized per request), then every key walks
// only its own candidate buckets (see forEachRelayCandidate) with O(1)
// generation-stamped dedupe, then its own transmit reports (#1895), which
// the walk over each candidate's observations already found. A unique raw
// prefix belongs to only one full key,
// avoiding collided-prefix fanout. Memory: O(unique tx + keys + distinct hop
// tokens), bounded by store eviction. Under the lock: O(transmissions +
// index keys), one header copied per transmission (#2130).
func (s *PacketStore) computeRepeaterRelayInfoMap(windowHours float64) map[string]RepeaterRelayInfo {
	return s.computeRepeaterRelaySnapshot(windowHours).info
}

func (s *PacketStore) computeRepeaterRelaySnapshot(windowHours float64) *repeaterRelaySnapshot {
	snapshot, ok := s.relaySnapshotPass(windowHours, false)
	if !ok {
		// An index names a transmission the copy lacks (the store's
		// own writers keep every indexed one there): its state was not
		// copied, so count the old way, under the lock, to keep the numbers.
		log.Printf("[relay] an indexed transmission was not in the pass's copy of the store; relay pass ran under the store lock")
		snapshot, _ = s.relaySnapshotPass(windowHours, true)
	}
	return snapshot
}

// relaySnapshotPass is one bulk relay pass. Unless locked, it holds s.mu
// only while captureRelayStore copies the store, and reports false, with
// no result, when an index names a transmission the copy lacks. locked
// holds the read lock until the candidate walk is done and copies such a
// transmission when it meets it, as the pass did before #2130.
func (s *PacketStore) relaySnapshotPass(windowHours float64, locked bool) (*repeaterRelaySnapshot, bool) {
	// The same floor/time describes every entry in this result.
	now := time.Now().UTC()
	// #881 moments busy window (0 unless moments are on).
	recent := time.Duration(s.relayRecentWindow.Load())
	// Node metadata (SQL) is read BEFORE s.mu so no query runs under the
	// packet-store lock (#412/#495).
	metadata := s.snapshotPathNodes()
	support := s.db.scopeSupportSnapshot(context.Background())
	// One preset for every packet's time-on-air (#697); config only, no lock.
	toa := &relayToA{preset: s.resolveLoRaPreset()}
	// The copy's buffers are sized outside the lock, as copyFirewallTxs does.
	s.mu.RLock()
	nTx, nLists := max(len(s.byTxID), len(s.packets)), len(s.byPathHop)+len(s.byNode)
	s.mu.RUnlock()
	captured := make([]relayTx, 0, nTx+nTx/16)
	lists := make([]relayIndexList, 0, nLists+nLists/16)

	// Everything the pass reads of the store is copied here, under the read
	// lock: see repeater_relay_capture.go for why the copy is one store
	// state even after the lock is released. Unless locked, the index
	// slices it copied stay unchanged while indexReaders > 0.
	s.mu.RLock()
	snapshot := &repeaterRelaySnapshot{
		generatedAt:   now,
		scopeSupport:  support,
		coverageStart: s.retainedHistoryCoverageStartLocked(now),
		loading:       !s.loaded || (!s.backgroundLoadDone.Load() && !s.backgroundLoadFailed.Load()),
	}
	captured, lists, nPathHop := s.captureRelayStore(captured, lists)
	release := s.mu.RUnlock
	if !locked {
		// Before RUnlock: a writer that took the lock between the two
		// would read 0 and compact a slice this pass has just copied.
		s.indexReaders.Add(1)
		release = func() { s.indexReaders.Add(-1) }
		s.mu.RUnlock()
	}
	released := false
	defer func() {
		if !released {
			release()
		}
	}()
	c := buildRelayStoreCopy(captured, lists, nPathHop)
	captured, lists = nil, nil
	pm := metadata.pm

	// Per transmission: its relay entry values and the identity-safe relay
	// keys confirmed by its raw observed flood paths, computed once.
	// #1829: a transmission in the seen-airtime window also keeps which
	// observers named which of its keys (pairs[pairStart:pairEnd]).
	type bulkRelayTx struct {
		entry              relayEntry
		keys               []string
		gen                int
		pairStart, pairEnd int32
	}
	resolve := newRelayTokenResolver(pm)
	txs := make([]bulkRelayTx, 0, 1<<14)
	confirmed := make(map[string]struct{})
	observers := newRelayObserverIndex()
	defer observers.release()
	collect := &relayKeyCollector{resolve: resolve, confirmed: confirmed}
	visitKey := collect.visit
	// #1895: per key, the transmissions its own transmit reports credit to
	// it (ownRelayReportKey), as indexes into txs. Only observers that
	// report themselves have entries.
	ownReports := make(map[string][]int32)
	// copyOf is tx's copy, unless it is added already (deduplicated by ID,
	// as before #2130) or was not copied (ok false: only when not locked).
	copyOf := func(tx *StoreTx) (v *relayTx, ok bool) {
		i, found := c.byID[tx.ID]
		if _, added := relayPassIndex(i); found && added {
			return nil, true
		}
		if !found || c.txs[i].tx != tx {
			if !locked {
				return nil, false
			}
			i = int32(len(c.txs))
			c.txs = append(c.txs, copyRelayTx(tx))
		}
		return &c.txs[i], true
	}
	add := func(list []*StoreTx) bool {
		for _, tx := range list {
			if tx == nil {
				continue
			}
			v, ok := copyOf(tx)
			if !ok {
				return false
			}
			if v == nil {
				continue
			}
			// Filled in place: a pointer to a local would move every
			// transmission's record to the heap.
			c.byID[tx.ID] = relayPassRef(len(txs))
			txs = append(txs, bulkRelayTx{entry: v.relayEntry(false, toa)})
			b := &txs[len(txs)-1]
			b.entry.parsed = true
			b.entry.t, b.entry.valid = parseRelayTS(v.first)
			collect.keys = &b.keys
			if b.entry.valid && inRelayAirtimeWindow(now, b.entry.t) && len(v.obs) > 0 {
				b.pairStart, b.pairEnd = observers.addTx(v, collect)
			} else {
				v.forEachObservedRelayHop(visitKey)
			}
			collect.keys = nil
			for _, o := range v.obs {
				if o == nil || !isTxDirection(o.Direction) {
					continue
				}
				if key := ownRelayReportKey(v.route, o, resolve.key); key != "" {
					ownReports[key] = append(ownReports[key], int32(len(txs)-1))
				}
			}
		}
		return true
	}
	for _, list := range c.pathHop {
		if !add(list) {
			return nil, false
		}
	}
	// byNode candidates only matter for keys a raw hop can confirm: known
	// relay prefixes/keys or exact 64-hex identities.
	for k, list := range c.byNode {
		if len(k) == 64 || (pm != nil && len(pm.m[k]) > 0) {
			if !add(list) {
				return nil, false
			}
		}
	}

	keys := make(map[string]struct{}, len(c.pathHop)+len(confirmed))
	for key := range c.pathHop {
		keys[key] = struct{}{}
		// Unique raw-only prefixes need a full-key result too.
		if resolved := resolve.key(key); resolved != "" {
			keys[resolved] = struct{}{}
		}
	}
	// Keys with evidence only via byNode (e.g. non-display observations after
	// a restart) need a result too; otherwise list and detail disagree.
	for key := range confirmed {
		keys[key] = struct{}{}
	}

	// Per key: indexes into txs of its deduplicated, confirmed candidates.
	// A candidate that was not added cannot confirm key (every candidate
	// list was added above, from the same copy); it is skipped, never mapped
	// to another transmission.
	type relayRef struct {
		tx         int
		fromPrefix bool
	}
	type keyRefs struct {
		key        string
		start, end int
	}
	var refs []relayRef
	perKey := make([]keyRefs, 0, len(keys))
	gen := 0
	var key string
	credit := func(i int, fromPrefix bool) {
		b := &txs[i]
		if b.gen == gen {
			return
		}
		b.gen = gen
		for _, have := range b.keys {
			if have == key {
				refs = append(refs, relayRef{tx: i, fromPrefix: fromPrefix})
				return
			}
		}
	}
	for key = range keys {
		gen++
		start := len(refs)
		m := newRelayKeyMatcher(key, pm)
		if m.possible() {
			forEachRelayCandidate(c.pathHop, c.byNode, m, func(tx *StoreTx, fromPrefix bool) {
				if i, added := relayPassIndex(c.byID[tx.ID]); added {
					credit(i, fromPrefix)
				}
			})
			// After the candidate buckets, like collectRelayEntriesLocked's
			// forEachOwnRelayReport: a transmission found there keeps its
			// bucket's scope provenance.
			for _, i := range ownReports[key] {
				credit(int(i), true)
			}
		}
		perKey = append(perKey, keyRefs{key: key, start: start, end: len(refs)})
	}
	// Nothing below reads the store or the copied index slices.
	released = true
	release()
	c = nil
	for i := range txs {
		txs[i].entry.scope = support.Label(txs[i].entry.scope)
	}
	out := make(map[string]RepeaterRelayInfo, len(perKey))
	seenBy := make(map[string][]string)
	count := newRelayObserverCounter(observers)
	var entries []relayEntry
	for _, k := range perKey {
		entries = entries[:0]
		count.reset()
		for _, ref := range refs[k.start:k.end] {
			b := &txs[ref.tx]
			e := b.entry
			e.fromPrefix = ref.fromPrefix
			e.self = isSelfAdvert(e.origin, k.key)
			entries = append(entries, e)
			// The airtime's own transmissions: in the window (only those
			// have pairs) and not the key's own advert.
			if b.pairEnd > b.pairStart && !e.self {
				for ki, have := range b.keys {
					if have == k.key {
						count.add(b.pairStart, b.pairEnd, int32(ki))
						break
					}
				}
			}
		}
		out[k.key] = computeRelayInfoFromEntriesWindowed(entries, windowHours, now, recent)
		if len(count.list) > 0 {
			sort.Strings(count.list)
			seenBy[k.key] = count.list
		}
	}
	snapshot.info = out
	snapshot.relayObservers = seenBy
	return snapshot, true
}

// GetRepeaterUsefulnessScoreMap returns a cached pubkey → 0..1 score
// for every pubkey appearing in byPathHop. Bulk equivalent of
// GetRepeaterUsefulnessScore. See GetRepeaterRelayInfoMap for the
// motivation (#1257) and the no-inline-rebuild rationale (#1272).
func (s *PacketStore) GetRepeaterUsefulnessScoreMap() map[string]float64 {
	s.repeaterEnrichMu.Lock()
	cached := s.repeaterUsefulCache
	s.repeaterEnrichMu.Unlock()
	if cached != nil {
		return cached
	}

	result := s.computeRepeaterUsefulnessScoreMap()

	s.repeaterEnrichMu.Lock()
	if s.repeaterUsefulCache == nil {
		s.repeaterUsefulCache = result
		s.repeaterUsefulAt = time.Now()
	}
	cached = s.repeaterUsefulCache
	s.repeaterEnrichMu.Unlock()
	return cached
}

func (s *PacketStore) computeRepeaterUsefulnessScoreMap() map[string]float64 {
	s.mu.RLock()
	defer s.mu.RUnlock()

	totalNonAdvert := 0
	for pt, list := range s.byPayloadType {
		if pt == payloadTypeAdvert {
			continue
		}
		totalNonAdvert += len(list)
	}
	out := make(map[string]float64, len(s.byPathHop))
	if totalNonAdvert == 0 {
		return out
	}
	denom := float64(totalNonAdvert)
	var ids []int
	for key, list := range s.byPathHop {
		// Distinct transmissions, matching the denominator (#158). Only
		// full-pubkey keys (the resolved hops, and the only keys a
		// repeater's score is read under) can hold a transmission more
		// than once; raw hop buckets get one entry per transmission from
		// addTxToPathHopIndex and are counted directly, which keeps this
		// pass near its previous cost (BenchmarkTrafficShareScoreMap_158).
		var relayed int
		if len(key) == 64 {
			relayed, ids = countDistinctNonAdvert(list, ids)
		} else {
			relayed = countNonAdvert(list)
		}
		if relayed == 0 {
			continue
		}
		score := float64(relayed) / denom
		if score < 0 {
			score = 0
		} else if score > 1 {
			score = 1
		}
		out[key] = score
	}
	return out
}

// lookupRelayInfo is a small helper to make handleNodes' map lookup
// case-insensitive (byPathHop keys are lowercase; pubkeys arriving from
// the DB row may be either case).
func lookupRelayInfo(m map[string]RepeaterRelayInfo, pubkey string) (RepeaterRelayInfo, bool) {
	if v, ok := m[pubkey]; ok {
		return v, true
	}
	if lc := strings.ToLower(pubkey); lc != pubkey {
		if v, ok := m[lc]; ok {
			return v, true
		}
	}
	return RepeaterRelayInfo{}, false
}

// lookupUsefulnessScore mirrors lookupRelayInfo for the score map.
func lookupUsefulnessScore(m map[string]float64, pubkey string) float64 {
	if v, ok := m[pubkey]; ok {
		return v
	}
	if lc := strings.ToLower(pubkey); lc != pubkey {
		if v, ok := m[lc]; ok {
			return v
		}
	}
	return 0
}
