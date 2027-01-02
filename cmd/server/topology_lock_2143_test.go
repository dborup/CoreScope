package main

import (
	"reflect"
	"strings"
	"testing"
	"time"
)

// #2143: topology and the subpath snapshot hold the store's lock only to
// copy what they read; resolving hops and counting run after it is
// released, and they write nothing to a transmission.

// topoStore2143 is the #2130 fixture plus what a real store holds that the
// fixture alone does not: late receptions whose longer path becomes the
// display path (reindexed), content-hash merges (one moves the survivor's
// first_seen back), a plain rehash, an eviction, and display paths the
// store never parsed. It seeds a region ("TST": a third of the observers)
// and an area ("t": a third of the nodes).
func topoStore2143(t *testing.T) *lock2130Builder {
	t.Helper()
	b := lock2130StoreBuilder(t, 3000, 6)
	s := b.s
	s.mu.Lock()
	defer s.mu.Unlock()
	topoLateReceptions2143(b, 0, 20)
	at := time.Now().Add(-30 * time.Minute)
	for i, back := range []time.Duration{time.Minute, -3 * time.Hour} {
		w := b.addTx(at.Add(time.Duration(i)*time.Minute), 4)
		mergeInto(t, s, w, b.addTx(at.Add(back), 2))
	}
	topoRehash2143(t, s, s.packets[len(s.packets)/3], "topo-rehash-1")
	s.evictHeadLocked(40)
	for _, tx := range s.packets[100:130] {
		tx.parsedPath, tx.pathParsed = nil, false // as after a path the store did not parse
	}
	region := map[string]bool{}
	for i := 0; i < lock2130Observers; i += 3 {
		region[b.observers[i]] = true
	}
	// Both caches are dated ahead so that they do not expire (30 s) during
	// a slow run: the DB knows neither key.
	s.regionObsMu.Lock()
	s.regionObsWindowLocked()
	s.regionObsCache["TST"] = region
	s.regionObsCacheTime = time.Now().Add(time.Hour)
	s.regionObsMu.Unlock()
	area := map[string]bool{}
	for _, k := range b.keys[:len(b.keys)/3] {
		area[k] = true
	}
	s.config = &Config{Areas: map[string]AreaEntry{"t": {}}}
	s.areaNodeMu.Lock()
	s.areaNodeCache["t"], s.areaNodeCacheTimes["t"] = area, time.Now().Add(time.Hour)
	s.areaNodeMu.Unlock()
	return b
}

// topoLateReceptions2143 appends to n transmissions from the middle of the
// store an observation with a path longer than any display path, so the
// display path, observer and SNR move; caller holds s.mu for writing.
func topoLateReceptions2143(b *lock2130Builder, round, n int) {
	s := b.s
	for j := 0; j < n; j++ {
		tx := s.packets[len(s.packets)/2+round*n+j]
		p := b.pool[5+(round*n+j)*6]
		for _, r := range p.relays {
			s.addToByNode(tx, b.keys[r])
		}
		b.nextObs++
		o := &StoreObs{ID: b.nextObs, TransmissionID: tx.ID, ObserverID: "obs-late", ObserverName: "Late", Direction: "rx",
			SNR: &b.snrs[len(b.snrs)-1], PathJSON: p.json, Timestamp: tx.FirstSeen}
		tx.Observations = append(tx.Observations, o)
		s.byObserver[o.ObserverID] = append(s.byObserver[o.ObserverID], o)
		old := tx.PathJSON
		pickBestObservation(tx)
		if tx.PathJSON != old {
			s.reindexTxPath(tx, old)
		}
	}
}

func topoRehash2143(t *testing.T, s *PacketStore, tx *StoreTx, hash string) {
	t.Helper()
	s.useResolvedPathIndex = false
	defer func() { s.useResolvedPathIndex = true }()
	if n, _ := s.applyContentHashUpdates([]hashUpdate{{tx: tx, oldHash: tx.Hash, newHash: hash}}, s.snapshotPathNodes()); n != 1 {
		t.Fatalf("rehashed %d transmissions, want 1", n)
	}
}

// topoWrite2143 is a writer round between the copy and the count: late
// receptions that move display paths, a merge, a rehash and an eviction.
func topoWrite2143(t *testing.T, b *lock2130Builder, round int) {
	s := b.s
	topoLateReceptions2143(b, round+1, 15)
	at := time.Now().Add(-20 * time.Minute)
	w := b.addTx(at, 3)
	mergeInto(t, s, w, b.addTx(at.Add(-time.Hour), 2))
	topoRehash2143(t, s, s.packets[len(s.packets)/4+round], "topo-rehash-w"+string(rune('a'+round)))
	s.evictHeadLocked(60)
}

type topoVariant2143 struct {
	name         string
	region, area string
	window       TimeWindow
}

func topoVariants2143() []topoVariant2143 {
	return []topoVariant2143{
		{name: "whole store"},
		{name: "region", region: "TST"},
		{name: "area", area: "t"},
		{name: "window", window: TimeWindow{Since: time.Now().Add(-48 * time.Hour).UTC().Format(time.RFC3339)}},
	}
}

// storeLockFree2143 reports whether the store's write lock is free: it is
// not while any reader holds it.
func storeLockFree2143(s *PacketStore) bool {
	if !s.mu.TryLock() {
		return false
	}
	s.mu.Unlock()
	return true
}

// unparsedPaths2143 counts transmissions whose display path the store never
// parsed; caller holds s.mu.
func unparsedPaths2143(s *PacketStore) int {
	n := 0
	for _, tx := range s.packets {
		if !tx.pathParsed {
			n++
		}
	}
	return n
}

// In every shape (whole store, region, area, window), topology counts with
// the store lock free and answers for the state it copied, although a
// writer then moves display paths, merges, rehashes and evicts. It writes no
// parse cache to a transmission. Fails when the count holds the lock, reads
// the live store after the copy, or parses a path into the transmission.
func TestTopologyCountsOutsideStoreLock2143(t *testing.T) {
	for round, v := range topoVariants2143() {
		t.Run(v.name, func(t *testing.T) {
			b := topoStore2143(t)
			s := b.s
			s.mu.RLock()
			unparsed := unparsedPaths2143(s)
			s.mu.RUnlock()
			want := s.computeAnalyticsTopology(v.region, v.area, v.window)
			s.mu.RLock()
			if got := unparsedPaths2143(s); got != unparsed {
				t.Errorf("topology parsed %d display paths into their transmissions", unparsed-got)
			}
			s.mu.RUnlock()
			wrote := false
			s.afterTopologyCopy = func() {
				if !s.mu.TryLock() {
					t.Error("the store lock is held while topology counts")
					return
				}
				defer s.mu.Unlock()
				topoWrite2143(t, b, round)
				wrote = true
			}
			got := s.computeAnalyticsTopology(v.region, v.area, v.window)
			s.afterTopologyCopy = nil
			if !wrote {
				t.Fatal("the writer did not run between the copy and the count")
			}
			if !reflect.DeepEqual(got, want) {
				t.Fatal("topology does not answer for the state it copied")
			}
			if v.region == "" && v.area == "" && reflect.DeepEqual(s.computeAnalyticsTopology(v.region, v.area, v.window), want) {
				t.Fatal("the writes did not change the answer: the test proves nothing")
			}
		})
	}
}

// The subpath snapshot builds its paths and hop context with the store lock
// free, answers for the state it copied, and writes no parse cache. Whole
// store and region; the window is applied later to the copied first_seen.
func TestSubpathSnapshotOutsideStoreLock2143(t *testing.T) {
	for round, region := range []string{"", "TST"} {
		b := topoStore2143(t)
		s := b.s
		_, pm := s.getCachedNodesAndPM()
		regionObs := s.resolveRegionObservers(region)
		s.mu.RLock()
		unparsed := unparsedPaths2143(s)
		s.mu.RUnlock()
		wantPaths, wantCtx := s.snapshotSubpathPaths(regionObs, pm)
		s.mu.RLock()
		if got := unparsedPaths2143(s); got != unparsed {
			t.Errorf("region %q: the snapshot parsed %d display paths into their transmissions", region, unparsed-got)
		}
		s.mu.RUnlock()
		if len(wantPaths) == 0 || len(wantCtx) == 0 {
			t.Fatalf("region %q: %d paths, %d context keys", region, len(wantPaths), len(wantCtx))
		}
		wrote := false
		s.afterSubpathCopy = func() {
			if !s.mu.TryLock() {
				t.Errorf("region %q: the store lock is held while the subpath context is built", region)
				return
			}
			defer s.mu.Unlock()
			topoWrite2143(t, b, round)
			wrote = true
		}
		gotPaths, gotCtx := s.snapshotSubpathPaths(regionObs, pm)
		s.afterSubpathCopy = nil
		if !wrote {
			t.Fatalf("region %q: the writer did not run", region)
		}
		if !reflect.DeepEqual(gotPaths, wantPaths) || !reflect.DeepEqual(gotCtx, wantCtx) {
			t.Fatalf("region %q: the snapshot does not answer for the state it copied", region)
		}
	}
	// End to end with a window: the same answer with and without a writer
	// between the copy and the count.
	b := topoStore2143(t)
	s := b.s
	window := TimeWindow{Since: time.Now().Add(-48 * time.Hour).UTC().Format(time.RFC3339)}
	want := s.computeAnalyticsSubpathsWindowed("", 2, 4, 50, window)
	wrote := false
	s.afterSubpathCopy = func() {
		if !s.mu.TryLock() {
			t.Error("the store lock is held while the windowed subpaths count")
			return
		}
		defer s.mu.Unlock()
		for r := 3; r < 8; r++ {
			topoWrite2143(t, b, r)
		}
		wrote = true
	}
	got := s.computeAnalyticsSubpathsWindowed("", 2, 4, 50, window)
	s.afterSubpathCopy = nil
	if !wrote {
		t.Fatal("the writer did not run")
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatal("windowed subpaths do not answer for the state copied")
	}
	if reflect.DeepEqual(s.computeAnalyticsSubpathsWindowed("", 2, 4, 50, window), want) {
		t.Fatal("the writes did not change the windowed subpaths: the test proves nothing")
	}
}

// Blacklisted and hidden nodes are removed after the pass
// (filterBlacklistedFromTopology, visibleSubpaths); with a writer between
// the copy and the count, the filtered answers are those of the copied
// state, and the hidden node stays out.
func TestTopologySubpathsHiddenAfterCopy2143(t *testing.T) {
	for _, mode := range []string{"prefix", "blacklist"} {
		t.Run(mode, func(t *testing.T) {
			f := m3Fixture(t, mode)
			s := f.store
			// The writer evicts the newest half of the store: the answer
			// of the live store changes, the copied state's does not.
			writes := 0
			evictHalf := func() {
				if !s.mu.TryLock() {
					t.Error("the store lock is held after the copy")
					return
				}
				defer s.mu.Unlock()
				s.evictHeadLocked(len(s.packets) / 2)
				writes++
			}
			want := f.srv.filterBlacklistedFromTopology(s.computeAnalyticsTopology("", "", TimeWindow{}))
			s.afterTopologyCopy = evictHalf
			got := f.srv.filterBlacklistedFromTopology(s.computeAnalyticsTopology("", "", TimeWindow{}))
			s.afterTopologyCopy = nil
			if writes != 1 {
				t.Fatal("the writer did not run between copy and count")
			}
			if !reflect.DeepEqual(got, want) {
				t.Fatal("filtered topology differs after a write between copy and count")
			}
			if reflect.DeepEqual(f.srv.filterBlacklistedFromTopology(s.computeAnalyticsTopology("", "", TimeWindow{})), want) {
				t.Fatal("the write did not change topology: the test proves nothing")
			}
			assertNoHiddenIdentity(t, "topology", jsonOf(t, got))

			rawWant := s.computeAnalyticsSubpathsWindowed("", 2, 4, 50, TimeWindow{})
			s.afterSubpathCopy = evictHalf
			rawGot := s.computeAnalyticsSubpathsWindowed("", 2, 4, 50, TimeWindow{})
			s.afterSubpathCopy = nil
			if writes != 2 {
				t.Fatal("the writer did not run between copy and count")
			}
			if !reflect.DeepEqual(rawGot, rawWant) {
				t.Fatal("subpaths differ after a write between copy and count")
			}
			fw, err := f.srv.visibleSubpaths(t.Context(), rawWant)
			if err != nil {
				t.Fatal(err)
			}
			fg, err := f.srv.visibleSubpaths(t.Context(), rawGot)
			if err != nil {
				t.Fatal(err)
			}
			if !reflect.DeepEqual(fg, fw) {
				t.Fatal("filtered subpaths differ")
			}
			if out := jsonOf(t, fg); strings.Contains(strings.ToLower(out), hidPK) {
				t.Fatalf("the hidden node is in the filtered subpaths: %.300s", out)
			}
		})
	}
}

// A copy that panics (here on a nil transmission, which a store never
// holds) frees the store lock: the recomputers recover panics, and a read
// lock left held would block the poller and every request for good.
func TestTopologySubpathCopyPanicFreesStoreLock2143(t *testing.T) {
	b := topoStore2143(t)
	s := b.s
	s.mu.Lock()
	s.packets = append(s.packets, nil)
	s.mu.Unlock()
	_, pm := s.getCachedNodesAndPM()
	for name, run := range map[string]func(){
		"topology": func() { s.computeAnalyticsTopology("", "", TimeWindow{}) },
		"subpaths": func() { s.snapshotSubpathPaths(nil, pm) },
	} {
		func() {
			defer func() {
				if recover() == nil {
					t.Errorf("%s: no panic on a nil transmission", name)
				}
			}()
			run()
		}()
		if !storeLockFree2143(s) {
			t.Fatalf("%s: the store lock is held after the copy panicked", name)
		}
	}
}
