package main

import (
	"sync/atomic"
	"testing"
	"time"
)

// #2033: /api/regions/observed served "loading" for five minutes after every
// start. The repeater-enrichment recomputer took its relay snapshot once the
// indexes were ready, which is before the startup load ends, and then only
// on its five-minute tick. It now refreshes once when the startup load ends.
// The tests count the recomputes (momentsRelayHook runs after each one), not
// the clock: the tick is an hour, so any refresh seen is the load-end one.

// re2033Store is a loaded store whose startup load is still running: the
// relay snapshot it computes says loading.
func re2033Store(t *testing.T) *PacketStore {
	t.Helper()
	db := setupRichTestDB(t)
	t.Cleanup(func() { db.Close() })
	s := NewPacketStore(db, nil)
	if err := s.Load(); err != nil {
		t.Fatalf("Load: %v", err)
	}
	if !s.WaitIndexesReady(5 * time.Second) {
		t.Fatal("indexes never ready")
	}
	s.startupLoadStarted.Store(true) // as RunStartupLoad does on entry
	return s
}

// re2033Count installs the moments hook as a recompute counter and returns
// the count and the loading flag of the last snapshot published.
func re2033Count(s *PacketStore) (recomputes *atomic.Int32, lastLoading *atomic.Bool) {
	recomputes, lastLoading = &atomic.Int32{}, &atomic.Bool{}
	hook := func(snap *repeaterRelaySnapshot) {
		lastLoading.Store(snap.loading)
		recomputes.Add(1)
	}
	s.momentsRelayHook.Store(&hook)
	return recomputes, lastLoading
}

func re2033Wait(t *testing.T, what string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for !cond() {
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for %s", what)
		}
		time.Sleep(5 * time.Millisecond)
	}
}

// The prewarm, taken during the load, says loading; the end of the load
// brings exactly one more recompute, which does not.
func TestRegionsObserved2033_RefreshOnceWhenLoadEnds(t *testing.T) {
	s := re2033Store(t)
	recomputes, lastLoading := re2033Count(s)

	stop := s.StartRepeaterEnrichmentRecomputer(24, time.Hour)
	defer stop()
	if n := recomputes.Load(); n != 1 || !lastLoading.Load() {
		t.Fatalf("prewarm: %d recomputes, loading=%v; want 1 that says loading", n, lastLoading.Load())
	}

	s.backgroundLoadDone.Store(true) // as RunStartupLoad does before it returns
	s.signalStartupLoadDone()
	re2033Wait(t, "the recompute at the end of the load", func() bool { return recomputes.Load() >= 2 })
	if lastLoading.Load() {
		t.Fatal("the snapshot taken when the load ended still says loading")
	}
	s.repeaterEnrichMu.Lock()
	published := s.repeaterRelaySnapshot
	s.repeaterEnrichMu.Unlock()
	if published == nil || published.loading {
		t.Fatal("the published snapshot (what /api/regions/observed serves) still says loading")
	}
	time.Sleep(50 * time.Millisecond)
	if n := recomputes.Load(); n != 2 {
		t.Fatalf("%d recomputes, want 2: the prewarm and one when the load ended", n)
	}
}

// A load that already ended before the recomputer starts adds no recompute:
// the prewarm already saw the whole store.
func TestRegionsObserved2033_NoExtraRecomputeWhenAlreadyLoaded(t *testing.T) {
	s := re2033Store(t)
	s.backgroundLoadDone.Store(true)
	s.signalStartupLoadDone()
	recomputes, lastLoading := re2033Count(s)

	stop := s.StartRepeaterEnrichmentRecomputer(24, time.Hour)
	time.Sleep(50 * time.Millisecond)
	stop()
	if n := recomputes.Load(); n != 1 || lastLoading.Load() {
		t.Fatalf("%d recomputes (last loading=%v), want the prewarm only, not loading", n, lastLoading.Load())
	}
}

// A store with no startup load (Load, as in tests) adds no recompute either.
func TestRegionsObserved2033_NoStartupLoadNoExtraRecompute(t *testing.T) {
	db := setupRichTestDB(t)
	t.Cleanup(func() { db.Close() })
	s := NewPacketStore(db, nil)
	if err := s.Load(); err != nil {
		t.Fatalf("Load: %v", err)
	}
	if !s.WaitIndexesReady(5 * time.Second) {
		t.Fatal("indexes never ready")
	}
	recomputes, _ := re2033Count(s)
	stop := s.StartRepeaterEnrichmentRecomputer(24, time.Hour)
	time.Sleep(50 * time.Millisecond)
	stop()
	if n := recomputes.Load(); n != 1 {
		t.Fatalf("%d recomputes, want the prewarm only", n)
	}
}
