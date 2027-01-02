package main

import (
	"reflect"
	"sort"
	"strings"
	"sync"
	"testing"
	"time"
)

// #2143: the clock-skew passes hold the store's lock only to copy what they
// read. Calibration, the per-transmission skew and the fleet's per-node walk
// run after it is released, so the 1 s poller's write lock (and every
// request queued behind it) no longer waits for them.

// skewStore2143 is the #2130 fixture with advert clocks, plus what a real
// store holds that the fixture alone does not: late receptions (a new
// observation of an old advert, heard through new relays), content-hash
// merges of adverts (one of them moving the survivor's first_seen back, so
// byNode is re-sorted) and a batch of evicted transmissions.
func skewStore2143(t *testing.T) (*lock2130Builder, []string) {
	t.Helper()
	b := lock2130StoreBuilderWith(t, 4000, 6, lock2130Opts{nodes: 300, advertClock: true})
	s := b.s
	s.mu.Lock()
	defer s.mu.Unlock()
	// Late receptions: an observer hears five old adverts again, an hour
	// later, through relays that were not on their paths.
	late := 0
	for _, tx := range s.byPayloadType[PayloadADVERT] {
		if late == 5 {
			break
		}
		ts, _ := time.Parse(time.RFC3339, tx.FirstSeen)
		p := b.pool[5+late*6]
		for _, r := range p.relays {
			s.addToByNode(tx, b.keys[r])
		}
		b.nextObs++
		tx.Observations = append(tx.Observations, &StoreObs{ID: b.nextObs, TransmissionID: tx.ID, ObserverID: "obs-late",
			Direction: "rx", PathJSON: p.json, Timestamp: ts.Add(time.Hour).UTC().Format(time.RFC3339)})
		s.byObserver["obs-late"] = append(s.byObserver["obs-late"], tx.Observations[len(tx.Observations)-1])
		s.totalObs++
		late++
	}
	// Merges: two pairs of adverts, the second duplicate first seen earlier
	// than its survivor.
	at := time.Now().Add(-30 * time.Minute)
	for i, back := range []time.Duration{time.Minute, -3 * time.Hour} {
		winner := addAdvert2143(b, at.Add(time.Duration(i)*time.Minute), 4)
		loser := addAdvert2143(b, at.Add(back), 2)
		mergeInto(t, s, winner, loser)
	}
	// Eviction of the oldest 50 transmissions.
	s.evictHeadLocked(50)
	keys := make([]string, 0, len(s.byNode))
	for k := range s.byNode {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	return b, keys
}

// addAdvert2143 adds transmissions until one is an advert, and returns it.
func addAdvert2143(b *lock2130Builder, at time.Time, obs int) *StoreTx {
	for {
		if tx := b.addTx(at, obs); *tx.PayloadType == PayloadADVERT {
			return tx
		}
	}
}

// fleetSkewOracle2143 is the fleet answer built from the per-node pass, which
// reads each node's byNode list under the lock: the shape the fleet pass had
// before #2143. area, when not nil, keeps only its nodes.
func fleetSkewOracle2143(s *PacketStore, area map[string]bool) []*NodeClockSkew {
	s.clockSkew.Refresh(s)
	allNodes, _ := s.getCachedNodesAndPM()
	names := make(map[string]nodeInfo, len(allNodes))
	for _, ni := range allNodes {
		names[ni.PublicKey] = ni
	}
	s.mu.RLock()
	defer s.mu.RUnlock()
	out := []*NodeClockSkew{}
	for pk := range s.byNode {
		if area != nil && !area[pk] {
			continue
		}
		cs := s.getNodeClockSkewLocked(pk)
		if cs == nil {
			continue
		}
		if ni, ok := names[pk]; ok {
			cs.NodeName, cs.NodeRole = ni.Name, ni.Role
		}
		cs.Samples, cs.RecentHashEvidence, cs.CalibrationSummary = nil, nil, nil
		out = append(out, cs)
	}
	return sortSkews2143(out)
}

func sortSkews2143(r []*NodeClockSkew) []*NodeClockSkew {
	sort.Slice(r, func(i, j int) bool { return r[i].Pubkey < r[j].Pubkey })
	return r
}

// tryStoreLock reports whether the store's write lock is free: it is not
// while any reader holds it.
func tryStoreLock(s *PacketStore) bool {
	if !s.mu.TryLock() {
		return false
	}
	s.mu.Unlock()
	return true
}

// Each caller that recomputes the engine releases the store's lock before
// calibrating: the write lock is free at that point. Fails when the
// calibration runs under the caller's read lock.
func TestClockSkewCalibratesOutsideStoreLock2143(t *testing.T) {
	b, _ := skewStore2143(t)
	s := b.s
	node := strings.ToLower(b.keys[1])
	callers := []struct {
		name string
		run  func()
	}{
		{"fleet", func() { s.computeFleetClockSkew() }},
		{"observer calibrations", func() { s.computeObserverCalibrations() }},
		{"node", func() { s.GetNodeClockSkew(node) }},
		{"node analytics", func() {
			if _, err := s.getNodeAnalyticsAt(node, 7, time.Now()); err != nil {
				t.Fatal(err)
			}
		}},
	}
	for _, c := range callers {
		calls := 0
		s.clockSkew.afterCollect = func() {
			calls++
			if !tryStoreLock(s) {
				t.Errorf("%s: the store lock is held while the engine calibrates", c.name)
			}
		}
		s.clockSkew.Invalidate()
		c.run()
		if calls != 1 {
			t.Errorf("%s: %d recomputes, want 1", c.name, calls)
		}
	}
	s.clockSkew.afterCollect = nil
}

// The fleet pass walks its copy after releasing the lock, and answers for
// the store state it copied even when a writer changes the store during the
// walk: it rehashes one advert, evicts, adds adverts, hears old ones again
// and merges two. Fails when the walk holds the store's or the engine's
// lock, or reads the live store after the copy.
func TestFleetClockSkewWalksOutsideStoreLock2143(t *testing.T) {
	b, _ := skewStore2143(t)
	s := b.s
	want := fleetSkewOracle2143(s, nil)
	if len(want) < 50 {
		t.Fatalf("only %d nodes with a clock skew: the fixture has no samples", len(want))
	}
	wrote := false
	s.clockSkew.beforeFleetWalk = func() {
		if !s.mu.TryLock() {
			t.Error("the store lock is held during the fleet walk")
			return
		}
		defer s.mu.Unlock()
		if !s.sharedIndexSlices() {
			t.Error("the fleet walk reads copied byNode lists without marking them shared")
		}
		if !s.clockSkew.mu.TryLock() {
			t.Error("the engine lock is held during the fleet walk")
		} else {
			s.clockSkew.mu.Unlock()
		}
		// A plain rehash of the newest advert with a skew: a walk that read
		// tx.Hash after the copy would miss its skew.
		adverts := s.byPayloadType[PayloadADVERT]
		for i := len(adverts) - 1; i >= 0; i-- {
			tx := adverts[i]
			if _, ok := s.clockSkew.nodeSkew[tx.Hash]; ok {
				s.useResolvedPathIndex = false
				if n, _ := s.applyContentHashUpdates([]hashUpdate{{tx: tx, oldHash: tx.Hash, newHash: "rehashed2143"}}, s.snapshotPathNodes()); n != 1 {
					t.Errorf("rehashed %d transmissions, want 1", n)
				}
				s.useResolvedPathIndex = true
				break
			}
		}
		s.evictHeadLocked(200)
		at := time.Now().Add(-10 * time.Minute)
		winner := addAdvert2143(b, at, 3)
		mergeInto(t, s, winner, addAdvert2143(b, at.Add(-2*time.Hour), 2))
		for _, tx := range s.byPayloadType[PayloadADVERT][:20] {
			s.addToByNode(tx, b.keys[7])
			b.nextObs++
			tx.Observations = append(tx.Observations, &StoreObs{ID: b.nextObs, TransmissionID: tx.ID, ObserverID: "obs-walk",
				Direction: "rx", PathJSON: "[]", Timestamp: time.Now().UTC().Format(time.RFC3339)})
		}
		wrote = true
	}
	defer func() { s.clockSkew.beforeFleetWalk = nil }()
	s.clockSkew.computeInterval = time.Hour // the writes above must not start a recompute
	got := sortSkews2143(s.computeFleetClockSkew())
	if !wrote {
		t.Fatal("the writer did not run during the walk")
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("the fleet answer is not the copied state's: %d nodes, want %d", len(got), len(want))
	}
	if after := fleetSkewOracle2143(s, nil); reflect.DeepEqual(after, want) {
		t.Fatal("the writes did not change the fleet answer: the test proves nothing")
	}
}

// Field by field, the fleet pass equals the per-node pass on a store with
// late receptions, merges and eviction, for the whole fleet and for an area.
// Blacklisted and hidden nodes are removed after the pass (visibleOf); the
// filtered answers are equal too.
func TestFleetClockSkewMatchesPerNode2143(t *testing.T) {
	b, keys := skewStore2143(t)
	s := b.s
	got := sortSkews2143(s.computeFleetClockSkew())
	want := fleetSkewOracle2143(s, nil)
	if len(want) < 50 {
		t.Fatalf("only %d nodes with a clock skew", len(want))
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("fleet differs from the per-node pass: %d vs %d nodes", len(got), len(want))
	}

	area := map[string]bool{}
	for _, k := range keys[:len(keys)/3] {
		area[k] = true
	}
	s.config = &Config{Areas: map[string]AreaEntry{"t": {}}}
	s.areaNodeMu.Lock()
	s.areaNodeCache["t"], s.areaNodeCacheTimes["t"] = area, time.Now()
	s.areaNodeMu.Unlock()
	gotArea := sortSkews2143(s.computeFleetClockSkewForArea("t"))
	wantArea := fleetSkewOracle2143(s, area)
	if len(wantArea) == 0 || len(wantArea) == len(want) {
		t.Fatalf("the area keeps %d of %d nodes: not a subset", len(wantArea), len(want))
	}
	if !reflect.DeepEqual(gotArea, wantArea) {
		t.Fatalf("area fleet differs from the per-node pass: %d vs %d nodes", len(gotArea), len(wantArea))
	}

	cfg := &Config{}
	cfg.SetNodeBlacklist([]string{want[0].Pubkey})
	p := &hiddenPredicate{snap: &hiddenIdentitySnapshot{}, cfg: cfg}
	if v, w := visibleOf(p, got, hidesClockSkew), visibleOf(p, want, hidesClockSkew); !reflect.DeepEqual(v, w) || len(w) != len(want)-1 {
		t.Fatalf("filtered fleet differs: %d vs %d nodes (of %d)", len(v), len(w), len(want))
	}
}

// Callers that find the engine stale at once share one recompute.
func TestClockSkewSharedRecompute2143(t *testing.T) {
	b, _ := skewStore2143(t)
	s := b.s
	var mu sync.Mutex
	calls := 0
	s.clockSkew.afterCollect = func() {
		mu.Lock()
		calls++
		mu.Unlock()
		time.Sleep(20 * time.Millisecond) // widen the window in which the others arrive
	}
	defer func() { s.clockSkew.afterCollect = nil }()
	s.clockSkew.Invalidate()
	var wg sync.WaitGroup
	start := make(chan struct{})
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			<-start
			s.GetNodeClockSkew(strings.ToLower(b.keys[i]))
		}(i)
	}
	close(start)
	wg.Wait()
	if calls != 1 {
		t.Fatalf("%d recomputes for 8 concurrent callers, want 1", calls)
	}
}

// Observer calibrations come in one order: by |offset| descending, ties by
// observer id. The order used to follow map iteration. (round() truncates
// negatives toward zero: -1.06 gives -1.0, a tie with 1.)
func TestObserverCalibrationsTieOrder2143(t *testing.T) {
	s := NewPacketStore(nil, nil)
	e := s.clockSkew
	e.mu.Lock()
	e.observerOffsets = map[string]float64{"obs-b": 1, "obs-a": -1.06, "obs-d": 2.5, "obs-c": 1, "obs-e": 0}
	e.observerSamples = map[string]int{"obs-a": 3, "obs-b": 4, "obs-c": 5, "obs-d": 6, "obs-e": 7}
	e.lastComputed = time.Now()
	e.computeInterval = time.Hour
	e.mu.Unlock()
	want := []string{"obs-d", "obs-a", "obs-b", "obs-c", "obs-e"}
	for i := 0; i < 30; i++ {
		var got []string
		for _, c := range s.computeObserverCalibrations() {
			got = append(got, c.ObserverID)
		}
		if !reflect.DeepEqual(got, want) {
			t.Fatalf("call %d: order %v, want %v", i, got, want)
		}
	}
}

// An Invalidate during a recompute (the startup load grows the store after
// the copy) is not lost: the data stays stale, the next Refresh recomputes
// once, and the one after that finds it fresh.
func TestClockSkewInvalidateDuringRecompute2143(t *testing.T) {
	b, _ := skewStore2143(t)
	s := b.s
	e := s.clockSkew
	calls := 0
	e.afterCollect = func() {
		calls++
		if calls == 1 {
			e.Invalidate()
		}
	}
	defer func() { e.afterCollect = nil }()
	e.Invalidate()
	e.Refresh(s)
	if e.fresh() {
		t.Fatal("an Invalidate during the recompute was lost: the data is marked fresh")
	}
	e.Refresh(s)
	if calls != 2 {
		t.Fatalf("%d recomputes after the invalidated one, want 1", calls-1)
	}
	e.Refresh(s)
	if calls != 2 {
		t.Fatal("recomputed although the data is fresh")
	}
}

// The fleet pass lowers indexReaders again, also when its walk panics, and
// leaves the store lock free: otherwise every later eviction, re-sort and
// merge would copy the lists it touches for good.
func TestFleetClockSkewReleasesIndexReaders2143(t *testing.T) {
	b, keys := skewStore2143(t)
	s := b.s
	s.computeFleetClockSkew()
	if n := s.indexReaders.Load(); n != 0 {
		t.Fatalf("indexReaders is %d after the fleet pass, want 0", n)
	}
	s.config = &Config{Areas: map[string]AreaEntry{"t": {}}}
	s.areaNodeMu.Lock()
	s.areaNodeCache["t"], s.areaNodeCacheTimes["t"] = map[string]bool{keys[0]: true}, time.Now().Add(time.Hour)
	s.areaNodeMu.Unlock()
	s.clockSkew.beforeFleetWalk = func() { panic("walk") }
	defer func() { s.clockSkew.beforeFleetWalk = nil }()
	func() {
		defer func() {
			if recover() == nil {
				t.Fatal("the walk did not panic")
			}
		}()
		s.computeFleetClockSkewForArea("t")
	}()
	if n := s.indexReaders.Load(); n != 0 {
		t.Fatalf("indexReaders is %d after a walk that panicked, want 0", n)
	}
	if !tryStoreLock(s) {
		t.Fatal("the store lock is held after a walk that panicked")
	}
}

// The engine collects its samples from the copy: a writer between the copy
// and the collection rehashes an advert and appends observations an hour
// later to others, and the engine's data is that of the copied state.
// Fails when the collection reads a transmission's hash or observations
// live.
func TestClockSkewCollectsFromCopy2143(t *testing.T) {
	b, _ := skewStore2143(t)
	s := b.s
	e := s.clockSkew
	state := func() (skewData, map[string]float64, map[string]int) {
		e.mu.RLock()
		defer e.mu.RUnlock()
		return skewData{nodeSkew: e.nodeSkew, hashEvidence: e.hashEvidence}, e.observerOffsets, e.observerSamples
	}
	e.Invalidate()
	e.Refresh(s)
	wantData, wantOffsets, wantSamples := state()
	if len(wantData.nodeSkew) == 0 {
		t.Fatal("no per-transmission skew: the fixture has no samples")
	}
	wrote := false
	e.afterCopy = func() {
		if !s.mu.TryLock() {
			t.Error("the store lock is held after the engine's copy")
			return
		}
		defer s.mu.Unlock()
		adverts := s.byPayloadType[PayloadADVERT]
		for i := len(adverts) - 1; i >= 0; i-- {
			if _, ok := e.nodeSkew[adverts[i].Hash]; ok {
				s.useResolvedPathIndex = false
				if n, _ := s.applyContentHashUpdates([]hashUpdate{{tx: adverts[i], oldHash: adverts[i].Hash, newHash: "rehashed-copy2143"}}, s.snapshotPathNodes()); n != 1 {
					t.Errorf("rehashed %d transmissions, want 1", n)
				}
				s.useResolvedPathIndex = true
				break
			}
		}
		for _, tx := range adverts[:20] {
			ts, _ := time.Parse(time.RFC3339, tx.FirstSeen)
			b.nextObs++
			tx.Observations = append(tx.Observations, &StoreObs{ID: b.nextObs, TransmissionID: tx.ID, ObserverID: "obs-copy",
				Direction: "rx", PathJSON: "[]", Timestamp: ts.Add(time.Hour).UTC().Format(time.RFC3339)})
		}
		wrote = true
	}
	e.Invalidate()
	e.Refresh(s)
	e.afterCopy = nil
	if !wrote {
		t.Fatal("the writer did not run between the copy and the collection")
	}
	gotData, gotOffsets, gotSamples := state()
	if !reflect.DeepEqual(gotData, wantData) || !reflect.DeepEqual(gotOffsets, wantOffsets) || !reflect.DeepEqual(gotSamples, wantSamples) {
		t.Fatal("the engine's data is not the copied state's")
	}
	e.Invalidate()
	e.Refresh(s)
	if after, _, _ := state(); reflect.DeepEqual(after, wantData) {
		t.Fatal("the writes did not change the engine's data: the test proves nothing")
	}
}

// A copy that panics (here on a nil advert entry, which today's data never
// holds) frees the store lock: the recomputers recover panics, and a read
// lock left held would block the poller and every request for good.
func TestClockSkewCopyPanicFreesStoreLock2143(t *testing.T) {
	b, _ := skewStore2143(t)
	s := b.s
	s.mu.Lock()
	s.byPayloadType[PayloadADVERT] = append(s.byPayloadType[PayloadADVERT], nil)
	s.mu.Unlock()
	for name, run := range map[string]func(){
		"engine copy": func() { s.clockSkew.Invalidate(); s.computeObserverCalibrations() },
		"fleet copy":  func() { s.clockSkew.computeInterval = time.Hour; s.captureFleetSkew(nil) },
	} {
		func() {
			defer func() {
				if recover() == nil {
					t.Errorf("%s: no panic on a nil advert entry", name)
				}
			}()
			run()
		}()
		if !tryStoreLock(s) {
			t.Fatalf("%s: the store lock is held after the copy panicked", name)
		}
		if n := s.indexReaders.Load(); n != 0 {
			t.Fatalf("%s: indexReaders is %d after the copy panicked", name, n)
		}
	}
}
