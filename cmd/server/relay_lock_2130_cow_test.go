package main

import (
	"reflect"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"
	"unsafe"
)

// #2130: the pass that reads its copy of the store after releasing the
// lock gives the same snapshot, field by field and relay observers
// included, as the same pass holding the read lock throughout (the pass as
// it was before #2130).
func TestRelaySnapshotUnlockedEqualsLocked2130(t *testing.T) {
	s, _ := lock2130Store(t, 3000, 12)
	unlocked, ok := s.relaySnapshotPass(24, false)
	if !ok {
		t.Fatal("the fixture's indexes name a transmission byTxID lacks")
	}
	locked, _ := s.relaySnapshotPass(24, true)
	if !reflect.DeepEqual(unlocked.info, locked.info) {
		t.Fatal("relay info differs between the unlocked and the locked pass")
	}
	if !reflect.DeepEqual(unlocked.relayObservers, locked.relayObservers) {
		t.Fatal("relay observers differ between the unlocked and the locked pass")
	}
	if len(unlocked.relayObservers) == 0 {
		t.Fatal("fixture has no relay observers")
	}
	if n := s.indexReaders.Load(); n != 0 {
		t.Fatalf("indexReaders = %d after the passes", n)
	}
	// The copy costs this much per transmission (repeater_relay_capture.go).
	if size := unsafe.Sizeof(relayTx{}); size > 136 {
		t.Fatalf("relayTx is %d bytes, documented as 136", size)
	}
}

// #2130: a transmission an index names that neither byTxID nor s.packets
// holds was not copied; the pass then counts under the lock and still
// credits it, as the per-node pass does.
func TestRelaySnapshotIndexedTxNotCopied2130(t *testing.T) {
	relay := "a1b2c3" + strings.Repeat("11", 29)
	db, store := activityTestStore(t, relay)
	defer db.conn.Close()
	ts := time.Now().UTC().Add(-30 * time.Minute).Format(time.RFC3339)
	tx := storeObservedTx(store, 1, 2, ts, `{"type":"TXT_MSG"}`, `["A1B2C3"]`)
	delete(store.byTxID, tx.ID)
	store.packets = store.packets[:0]
	if _, ok := store.relaySnapshotPass(24, false); ok {
		t.Fatal("the unlocked pass used a transmission it did not copy")
	}
	got := store.computeRepeaterRelayInfoMap(24)[relay]
	if got.RelayCount24h != 1 || got.RelayCount1h != 1 {
		t.Fatalf("relay info %+v, want one relay in the last hour", got)
	}
	if n := store.indexReaders.Load(); n != 0 {
		t.Fatalf("indexReaders = %d after the passes", n)
	}
}

// #2130: while a background load has indexed a batch it has not merged
// into s.packets yet, byTxID holds more transmissions than s.packets; the
// copy then walks byTxID, so the pass still runs unlocked and credits them.
func TestRelaySnapshotIndexedBeforeMerge2130(t *testing.T) {
	relay := "a1b2c3" + strings.Repeat("11", 29)
	db, store := activityTestStore(t, relay)
	defer db.conn.Close()
	ts := time.Now().UTC().Add(-30 * time.Minute).Format(time.RFC3339)
	storeObservedTx(store, 1, 2, ts, `{"type":"TXT_MSG"}`, `["A1B2C3"]`)
	storeObservedTx(store, 2, 2, ts, `{"type":"TXT_MSG"}`, `["A1B2C3"]`)
	store.packets = store.packets[:1] // the second is indexed, not merged
	snap, ok := store.relaySnapshotPass(24, false)
	if !ok {
		t.Fatal("the pass did not copy a transmission byTxID holds")
	}
	if got := snap.info[relay]; got.RelayCount24h != 2 {
		t.Fatalf("relay info %+v, want both transmissions", got)
	}
}

func TestDeleteTxsFuncCopyOnWrite2130(t *testing.T) {
	a, b, c, d := &StoreTx{ID: 1}, &StoreTx{ID: 2}, &StoreTx{ID: 3}, &StoreTx{ID: 4}
	del := func(tx *StoreTx) bool { return tx.ID%2 == 0 }
	for _, tc := range [][]*StoreTx{{a, b, c, d}, {b, d}, {a, c}, {b, a}, {}} {
		orig := slices.Clone(tc)
		shared := slices.Clone(tc)
		calls := 0
		got := deleteTxsFunc(shared, true, func(tx *StoreTx) bool { calls++; return del(tx) })
		if !slices.Equal(shared, orig) {
			t.Fatalf("cow changed its input: %v -> %v", orig, shared)
		}
		if calls != len(orig) {
			t.Fatalf("del called %d times for %d elements", calls, len(orig))
		}
		want := slices.DeleteFunc(slices.Clone(orig), del)
		if !slices.Equal(got, want) {
			t.Fatalf("cow kept %v, DeleteFunc keeps %v", got, want)
		}
		if len(want) == len(orig) && len(orig) > 0 && &got[0] != &shared[0] {
			t.Fatal("cow copied a slice it deleted nothing from")
		}
		if inPlace := deleteTxsFunc(slices.Clone(orig), false, del); !slices.Equal(inPlace, want) {
			t.Fatalf("in place kept %v, want %v", inPlace, want)
		}
	}
}

func TestSortTxsStableCopyOnWrite2130(t *testing.T) {
	byFirst := func(x, y *StoreTx) int { return strings.Compare(x.FirstSeen, y.FirstSeen) }
	a, b, c := &StoreTx{ID: 1, FirstSeen: "b"}, &StoreTx{ID: 2, FirstSeen: "a"}, &StoreTx{ID: 3, FirstSeen: "a"}
	list := []*StoreTx{a, b, c}
	got := sortTxsStable(list, true, byFirst)
	if !slices.Equal(list, []*StoreTx{a, b, c}) {
		t.Fatal("cow sorted its input")
	}
	if !slices.Equal(got, []*StoreTx{b, c, a}) {
		t.Fatalf("cow sort gave %v", got)
	}
	if sorted := sortTxsStable(got, true, byFirst); &sorted[0] != &got[0] {
		t.Fatal("cow copied a list already in order")
	}
	if inPlace := sortTxsStable(list, false, byFirst); &inPlace[0] != &list[0] || !slices.Equal(list, []*StoreTx{b, c, a}) {
		t.Fatal("in place sort did not sort its input")
	}
}

// #2130: relay passes read their copy of the store while transmissions
// arrive, display paths grow (which moves a transmission between byPathHop
// buckets) and eviction compacts byPathHop and byNode. Every result must be
// exactly the per-node result of one store state a reader could have seen,
// and evictions and reindexing did run while a pass read its copy. Run
// with -race.
func TestRelaySnapshotConcurrentWrites2130(t *testing.T) {
	const initial, rounds, perRound = 1500, 12, 20
	b := lock2130StoreBuilder(t, initial, 8)
	s := b.s
	sample := append(append([]string{}, b.keys[:30]...), b.keys[500:510]...)
	for _, k := range b.keys[100:105] {
		sample = append(sample, k[:4]) // raw prefix keys
	}
	metadata := s.snapshotPathNodes()
	var oracleMu sync.Mutex
	var oracle []map[string]RepeaterRelayInfo
	round := 0
	publishLocked := func() {
		now := time.Now().UTC()
		want := make(map[string]RepeaterRelayInfo, len(sample))
		for _, k := range sample {
			want[k] = computeRelayInfoFromEntriesAt(s.collectRelayEntriesLocked(k, metadata), 24, now)
		}
		oracleMu.Lock()
		oracle = append(oracle, want)
		oracleMu.Unlock()
	}
	s.mu.Lock()
	publishLocked()
	s.mu.Unlock()
	readRound := func() int {
		s.mu.RLock()
		defer s.mu.RUnlock()
		return round
	}
	matches := func(got map[string]RepeaterRelayInfo, from, to int) bool {
		oracleMu.Lock()
		defer oracleMu.Unlock()
		for r := from; r <= to; r++ {
			same := true
			for _, k := range sample {
				if !reflect.DeepEqual(got[k], oracle[r][k]) {
					same = false
					break
				}
			}
			if same {
				return true
			}
		}
		return false
	}

	const readers = 2
	var wg sync.WaitGroup
	stop := make(chan struct{})
	failures := make(chan string, readers)
	passes := make([]int, readers)
	for r := 0; r < readers; r++ {
		wg.Add(1)
		go func(r int) {
			defer wg.Done()
			for {
				select {
				case <-stop:
					return
				default:
				}
				from := readRound()
				got := s.computeRepeaterRelayInfoMap(24)
				passes[r]++
				if to := readRound(); !matches(got, from, to) {
					failures <- "relay info matches no store state between rounds"
					return
				}
			}
		}(r)
	}

	long := 5 // a pool path with five hops: longer than any display path it replaces
	sharedWrites := 0
	for i := 0; i < rounds; i++ {
		// Let a pass start reading its copy before the next round writes.
		deadline := time.Now().Add(5 * time.Second)
		for s.indexReaders.Load() == 0 && time.Now().Before(deadline) {
			time.Sleep(50 * time.Microsecond)
		}
		s.mu.Lock()
		if s.sharedIndexSlices() {
			sharedWrites++
		}
		now := time.Now()
		for j := 0; j < perRound; j++ {
			b.addTx(now.Add(-30*time.Minute), 8)
		}
		// New observations with a longer path: the display path moves.
		for j := 0; j < 10; j++ {
			tx := s.packets[len(s.packets)/2+i*10+j]
			p := b.pool[long]
			long += 6
			for _, rl := range p.relays {
				s.addToByNode(tx, b.keys[rl])
			}
			b.nextObs++
			tx.Observations = append(tx.Observations, &StoreObs{ID: b.nextObs, TransmissionID: tx.ID, ObserverID: "obs-late", Direction: "rx", PathJSON: p.json, Timestamp: tx.FirstSeen})
			old := tx.PathJSON
			pickBestObservation(tx)
			if tx.PathJSON != old {
				s.reindexTxPath(tx, old)
			}
		}
		// Evict the oldest hour of transmissions: the cutoff sits between
		// two hours' transmissions (minutes 10..50 of their hour).
		s.retentionHours = (time.Duration(166-i)*time.Hour + 55*time.Minute).Hours()
		if s.EvictStale() == 0 {
			t.Errorf("round %d evicted nothing", i)
		}
		round++
		publishLocked()
		s.mu.Unlock()
	}
	close(stop)
	wg.Wait()
	close(failures)
	for f := range failures {
		t.Fatal(f)
	}
	if got := s.computeRepeaterRelayInfoMap(24); !matches(got, round, round) {
		t.Fatal("final relay info differs from the per-node pass")
	}
	if sharedWrites == 0 {
		t.Fatal("no round wrote while a pass read its copy: the test did not exercise copy-on-write")
	}
	t.Logf("%d of %d rounds wrote while a pass read its copy; passes per reader %v", sharedWrites, rounds, passes)
}

// heldIndex is what a relay pass copies of one index under the lock
// (captureRelayStore): the slice headers, and for the test a clone of their
// elements as they were.
type heldIndex struct{ held, want map[string][]*StoreTx }

func holdIndex(idx map[string][]*StoreTx) heldIndex {
	h := heldIndex{held: make(map[string][]*StoreTx, len(idx)), want: make(map[string][]*StoreTx, len(idx))}
	for k, l := range idx {
		h.held[k], h.want[k] = l, slices.Clone(l)
	}
	return h
}

// unchanged fails the test if a writer changed an element of a held slice.
func (h heldIndex) unchanged(t *testing.T, writer string) {
	t.Helper()
	for k, l := range h.held {
		if !slices.Equal(l, h.want[k]) {
			t.Fatalf("%s changed the copied list %q in place while a pass read it", writer, k)
		}
	}
}

// indexIDs is idx as transmission IDs, to compare the writer's result
// between two stores built alike.
func indexIDs(idx map[string][]*StoreTx) map[string][]int {
	out := make(map[string][]int, len(idx))
	for k, l := range idx {
		for _, tx := range l {
			out[k] = append(out[k], tx.ID)
		}
	}
	return out
}

// #2130: while a pass reads copied byPathHop headers (indexReaders 1),
// reindexTxPath moves a transmission out of its old hop buckets into a new
// slice and leaves the copied ones as they were. With the counter at 0 it
// works in place; both give the same index.
func TestReindexTxPathCopyOnWrite2130(t *testing.T) {
	var result [2]map[string][]int
	for readers := int32(0); readers <= 1; readers++ {
		b := lock2130StoreBuilder(t, 400, 4)
		s := b.s
		s.mu.Lock()
		h := holdIndex(s.byPathHop)
		s.indexReaders.Store(readers)
		moved := 0
		for i, tx := range s.packets {
			p := b.pool[(i*6+5)%lock2130PathPool] // five hops: longer than most display paths
			b.nextObs++
			tx.Observations = append(tx.Observations, &StoreObs{ID: b.nextObs, TransmissionID: tx.ID, ObserverID: "obs-late", Direction: "rx", PathJSON: p.json, Timestamp: tx.FirstSeen})
			old := tx.PathJSON
			pickBestObservation(tx)
			if tx.PathJSON != old {
				s.reindexTxPath(tx, old)
				moved++
			}
		}
		if moved == 0 {
			t.Fatal("no display path moved: the test did not reindex")
		}
		if readers > 0 {
			h.unchanged(t, "reindexTxPath")
		}
		s.indexReaders.Store(0)
		result[readers] = indexIDs(s.byPathHop)
		s.mu.Unlock()
	}
	if !reflect.DeepEqual(result[0], result[1]) {
		t.Fatal("reindexing with copy-on-write left a different byPathHop than in place")
	}
}

// mergeInto runs the content-hash migration's real writer
// (applyContentHashUpdates) so that loser collides with winner's hash. The
// fixture indexes byNode without the resolved-pubkey records the merge's key
// finder reads, so it would miss the loser's relay keys; with the index flag
// off the merge looks at every byNode list, as it removes them all on a real
// store. Caller holds s.mu for writing.
func mergeInto(t *testing.T, s *PacketStore, winner, loser *StoreTx) {
	t.Helper()
	s.useResolvedPathIndex = false
	defer func() { s.useResolvedPathIndex = true }()
	if _, merged := s.applyContentHashUpdates([]hashUpdate{{tx: loser, oldHash: loser.Hash, newHash: winner.Hash}}, s.snapshotPathNodes()); merged != 1 {
		t.Fatalf("merged %d transmissions, want 1", merged)
	}
}

// #2130: while a pass reads copied byNode headers, the hash migration
// removes a merged-away transmission from byNode (removeTxsFromByNode) in
// new slices. Here the duplicate is first seen later than the survivor, so
// no list is re-sorted.
func TestHashMergeRemovesFromByNodeCopyOnWrite2130(t *testing.T) {
	var result [2]map[string][]int
	for readers := int32(0); readers <= 1; readers++ {
		b := lock2130StoreBuilder(t, 400, 4)
		s := b.s
		s.mu.Lock()
		winner := s.packets[len(s.packets)/2]
		loser := b.addTx(time.Now().Add(-5*time.Minute), 3)
		h := holdIndex(s.byNode)
		s.indexReaders.Store(readers)
		mergeInto(t, s, winner, loser)
		if readers > 0 {
			h.unchanged(t, "removeTxsFromByNode")
		}
		s.indexReaders.Store(0)
		for k, l := range s.byNode {
			if slices.Contains(l, loser) {
				t.Fatalf("byNode %q still holds the merged-away transmission", k)
			}
		}
		result[readers] = indexIDs(s.byNode)
		s.mu.Unlock()
	}
	if !reflect.DeepEqual(result[0], result[1]) {
		t.Fatal("the merge with copy-on-write left a different byNode than in place")
	}
}

// #2130: while a pass reads copied byNode headers, the hash migration
// re-sorts a survivor's byNode lists (reorderAfterFirstSeenMoved) in
// copies. The duplicate has one observation and was first seen three hours
// before the survivor, so the survivor moves back in time and its lists,
// most of which do not hold the duplicate, are out of order.
func TestHashMergeResortsByNodeCopyOnWrite2130(t *testing.T) {
	byFirst := func(x, y *StoreTx) int { return strings.Compare(x.FirstSeen, y.FirstSeen) }
	var result [2]map[string][]int
	for readers := int32(0); readers <= 1; readers++ {
		b := lock2130StoreBuilder(t, 400, 4)
		s := b.s
		s.mu.Lock()
		at := time.Now().Add(-30 * time.Minute)
		winner := b.addTx(at, 8)
		loser := b.addTx(at.Add(-3*time.Hour), 1)
		h := holdIndex(s.byNode)
		s.indexReaders.Store(readers)
		mergeInto(t, s, winner, loser)
		if winner.FirstSeen != loser.FirstSeen {
			t.Fatal("the survivor did not take the duplicate's first_seen: nothing to re-sort")
		}
		if readers > 0 {
			h.unchanged(t, "the byNode re-sort")
		}
		s.indexReaders.Store(0)
		resorted := 0
		for k, l := range s.byNode {
			if !slices.IsSortedFunc(l, byFirst) {
				t.Fatalf("byNode %q is not in first_seen order after the merge", k)
			}
			if slices.Contains(l, winner) && !slices.IsSortedFunc(h.want[k], byFirst) {
				resorted++
			}
		}
		if resorted == 0 {
			t.Fatal("no list of the survivor was out of order: the test did not re-sort")
		}
		result[readers] = indexIDs(s.byNode)
		s.mu.Unlock()
	}
	if !reflect.DeepEqual(result[0], result[1]) {
		t.Fatal("the merge with copy-on-write left a different byNode than in place")
	}
}

// #2130: relay passes and RF passes run without pause while one writer, in
// rounds that start while a pass reads its copy, adds transmissions, appends
// observations that move display paths, runs the content-hash migration
// (two collisions, one of them moving a survivor's first_seen back, and one
// plain rehash) and evicts. Every relay result must equal the per-node
// answer of one store state between the rounds read before and after the
// pass. After each round every indexed transmission is one the pass copies,
// so no pass falls back to the locked count. Run with -race.
func TestRelaySnapshotHashMigrationDuringPass2130(t *testing.T) {
	const rounds = 30
	b := lock2130StoreBuilder(t, 1500, 8)
	s := b.s
	sample := append([]string{}, b.keys[:40]...)
	for _, k := range b.keys[100:105] {
		sample = append(sample, k[:4]) // raw prefix keys
	}
	metadata := s.snapshotPathNodes()
	var oracleMu sync.Mutex
	var oracle []map[string]RepeaterRelayInfo
	round := 0
	publishLocked := func() {
		now := time.Now().UTC()
		want := make(map[string]RepeaterRelayInfo, len(sample))
		for _, k := range sample {
			want[k] = computeRelayInfoFromEntriesAt(s.collectRelayEntriesLocked(k, metadata), 24, now)
		}
		oracleMu.Lock()
		oracle = append(oracle, want)
		oracleMu.Unlock()
	}
	s.mu.Lock()
	publishLocked()
	s.mu.Unlock()
	readRound := func() int {
		s.mu.RLock()
		defer s.mu.RUnlock()
		return round
	}
	matches := func(got map[string]RepeaterRelayInfo, from, to int) bool {
		oracleMu.Lock()
		defer oracleMu.Unlock()
		for r := from; r <= to; r++ {
			same := true
			for _, k := range sample {
				g, ok := got[k]
				w := oracle[r][k]
				if !ok && w.LastRelayed == "" && w.RelayCount24h == 0 && g.RelayCount1h == 0 {
					continue // the bulk pass emits no entry for a key nothing relayed
				}
				if !reflect.DeepEqual(g, w) {
					same = false
					break
				}
			}
			if same {
				return true
			}
		}
		return false
	}
	// indexedAreCopied reports an indexed transmission that is not in
	// s.packets (the pass copies s.packets): it would send passes to the
	// locked fallback. Caller holds s.mu.
	indexedAreCopied := func() string {
		live := make(map[*StoreTx]bool, len(s.packets))
		for _, tx := range s.packets {
			live[tx] = true
		}
		for _, idx := range []map[string][]*StoreTx{s.byPathHop, s.byNode} {
			for k, l := range idx {
				for _, tx := range l {
					if !live[tx] {
						return k
					}
				}
			}
		}
		return ""
	}

	var wg sync.WaitGroup
	stop := make(chan struct{})
	failures := make(chan string, 4)
	for r := 0; r < 2; r++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for {
				select {
				case <-stop:
					return
				default:
				}
				from := readRound()
				got := s.computeRepeaterRelayInfoMap(24)
				if to := readRound(); !matches(got, from, to) {
					failures <- "relay info matches no store state between rounds"
					return
				}
			}
		}()
	}
	wg.Add(1)
	go func() {
		defer wg.Done()
		for {
			select {
			case <-stop:
				return
			default:
			}
			s.computeAnalyticsRF("", "", TimeWindow{})
		}
	}()

	long := 5 // pool paths with five hops
	sharedRounds, merges := 0, 0
	for i := 0; i < rounds; i++ {
		deadline := time.Now().Add(5 * time.Second)
		for s.indexReaders.Load() == 0 && time.Now().Before(deadline) {
			time.Sleep(50 * time.Microsecond)
		}
		s.mu.Lock()
		if s.sharedIndexSlices() {
			sharedRounds++
		}
		now := time.Now()
		for j := 0; j < 10; j++ {
			b.addTx(now.Add(-30*time.Minute), 8)
		}
		n := len(s.packets)
		for j := 0; j < 5; j++ {
			tx := s.packets[(n/3+i*7+j)%n]
			p := b.pool[long%lock2130PathPool]
			long += 6
			for _, rl := range p.relays {
				s.addToByNode(tx, b.keys[rl])
			}
			b.nextObs++
			tx.Observations = append(tx.Observations, &StoreObs{ID: b.nextObs, TransmissionID: tx.ID, ObserverID: "obs-late", Direction: "rx", PathJSON: p.json, Timestamp: tx.FirstSeen})
			old := tx.PathJSON
			pickBestObservation(tx)
			if tx.PathJSON != old {
				s.reindexTxPath(tx, old)
			}
		}
		// Two collisions, in which the lower ID survives as in the real
		// merge. The second duplicate is new and first seen three hours
		// before its survivor, so the survivor's first_seen moves back and
		// its byNode lists are re-sorted.
		var ups []hashUpdate
		a, l := s.packets[(n/2+i*13)%n], s.packets[(n/2+i*13+37)%n]
		if l.ID < a.ID {
			a, l = l, a
		}
		if a != l && a.Hash != l.Hash {
			ups = append(ups, hashUpdate{tx: l, oldHash: l.Hash, newHash: a.Hash})
		}
		w := s.packets[n-10]
		d := b.addTx(now.Add(-3*time.Hour-30*time.Minute), 1)
		ups = append(ups, hashUpdate{tx: d, oldHash: d.Hash, newHash: w.Hash})
		c := s.packets[(n/4+i*17)%n]
		ups = append(ups, hashUpdate{tx: c, oldHash: c.Hash, newHash: c.Hash + "r"})
		// See mergeInto for why the index flag is off around the merge.
		s.useResolvedPathIndex = false
		_, m := s.applyContentHashUpdates(ups, metadata)
		s.useResolvedPathIndex = true
		merges += m
		s.retentionHours = (time.Duration(166-i)*time.Hour + 55*time.Minute).Hours()
		s.EvictStale()
		if k := indexedAreCopied(); k != "" {
			t.Errorf("round %d: index %q names a transmission the pass does not copy", i, k)
		}
		round++
		publishLocked()
		s.mu.Unlock()
	}
	close(stop)
	wg.Wait()
	close(failures)
	for f := range failures {
		t.Fatal(f)
	}
	if got := s.computeRepeaterRelayInfoMap(24); !matches(got, round, round) {
		t.Fatal("final relay info differs from the per-node pass")
	}
	if n := s.indexReaders.Load(); n != 0 {
		t.Fatalf("indexReaders = %d after the passes", n)
	}
	if sharedRounds == 0 || merges == 0 {
		t.Fatalf("%d rounds wrote while a pass read its copy, %d merges: the test exercised nothing", sharedRounds, merges)
	}
	t.Logf("%d of %d rounds wrote while a pass read its copy; %d merges", sharedRounds, rounds, merges)
}
