package main

import (
	"context"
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

// computeRepeaterRelayInfoMap walks the relay candidate indexes under a single
// RLock, pre-parses every FirstSeen timestamp and relay identity once (not
// once-per-pubkey-bucket), and emits one RepeaterRelayInfo per hop key and per
// confirmed relay key. Only aggregation runs after the lock is released.
//
// Time-complexity invariant: O(unique candidate tx + observation-path hops +
// total candidate-bucket entries): each tx's identity-safe keys and timestamp
// are computed once (hop tokens memoized per request), then every key walks
// only its own candidate buckets (see forEachRelayCandidate) with O(1)
// generation-stamped dedupe, then its own transmit reports (#1895), which
// the walk over each candidate's observations already found. A unique raw
// prefix belongs to only one full key,
// avoiding collided-prefix fanout. Memory: O(unique tx + keys + distinct hop
// tokens), bounded by store eviction.
func (s *PacketStore) computeRepeaterRelayInfoMap(windowHours float64) map[string]RepeaterRelayInfo {
	return s.computeRepeaterRelaySnapshot(windowHours).info
}

func (s *PacketStore) computeRepeaterRelaySnapshot(windowHours float64) *repeaterRelaySnapshot {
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
	// Everything that reads store data happens under the read lock: ingest
	// appends to and eviction compacts byPathHop/byNode slices in place, so a
	// copied slice header is not a stable snapshot, and StoreTx observations
	// are mutable. The unlocked phase reads only values owned by this call.
	s.mu.RLock()
	snapshot := &repeaterRelaySnapshot{
		generatedAt:   now,
		scopeSupport:  support,
		coverageStart: s.retainedHistoryCoverageStartLocked(now),
		loading:       !s.loaded || (!s.backgroundLoadDone.Load() && !s.backgroundLoadFailed.Load()),
	}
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
	index := make(map[int]int, 1<<14)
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
	add := func(list []*StoreTx) {
		for _, tx := range list {
			if tx == nil {
				continue
			}
			if _, ok := index[tx.ID]; ok {
				continue
			}
			// Filled in place: a pointer to a local would move every
			// transmission's record to the heap.
			index[tx.ID] = len(txs)
			txs = append(txs, bulkRelayTx{entry: newRelayEntry(tx, false, toa)})
			b := &txs[len(txs)-1]
			b.entry.parsed = true
			b.entry.t, b.entry.valid = parseRelayTS(tx.FirstSeen)
			collect.keys = &b.keys
			if b.entry.valid && inRelayAirtimeWindow(now, b.entry.t) && len(tx.Observations) > 0 {
				b.pairStart, b.pairEnd = observers.addTx(tx, collect)
			} else {
				forEachObservedRelayHop(tx, visitKey)
			}
			collect.keys = nil
			for _, o := range tx.Observations {
				if o == nil || !isTxDirection(o.Direction) {
					continue
				}
				if key := ownRelayReportKey(tx, o, resolve.key); key != "" {
					ownReports[key] = append(ownReports[key], int32(len(txs)-1))
				}
			}
		}
	}
	for _, list := range s.byPathHop {
		add(list)
	}
	// byNode candidates only matter for keys a raw hop can confirm: known
	// relay prefixes/keys or exact 64-hex identities.
	for k, list := range s.byNode {
		if len(k) == 64 || (pm != nil && len(pm.m[k]) > 0) {
			add(list)
		}
	}

	keys := make(map[string]struct{}, len(s.byPathHop)+len(confirmed))
	for key := range s.byPathHop {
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
	// A candidate missing from index cannot confirm key (every candidate list
	// was indexed above under the same lock); it is skipped, never mapped to
	// another transmission.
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
			forEachRelayCandidate(s.byPathHop, s.byNode, m, func(tx *StoreTx, fromPrefix bool) {
				if i, ok := index[tx.ID]; ok {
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
	s.mu.RUnlock()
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
	return snapshot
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
