package main

import (
	"testing"
	"time"
)

// #1653 review F4: evicting a transmission whose FirstSeen does not parse
// (e.g. a legacy empty row) set the packet queries' eviction edge to the
// moment of eviction, so every windowed query went to SQLite until its
// window had moved past that moment (24 h of SQLite for a 24 h window).
// SQLite's since/until select a transmission by its observations, so the
// edge such a row needs is its newest observation; one with no observation
// time cannot be selected by a window at all and leaves the edge alone.
// The analytics coverage edge stays conservative (moves to now), unchanged.

// evictUnparsedHead1653 blanks the FirstSeen of the oldest packet in memory
// (id 1, base-10m, one observation at base-10m) and evicts it.
func evictUnparsedHead1653(t *testing.T, store *PacketStore, dropObservations bool) {
	t.Helper()
	store.mu.Lock()
	head := store.packets[0]
	if head.ID != 1 {
		store.mu.Unlock()
		t.Fatalf("head id %d, want 1", head.ID)
	}
	head.FirstSeen = ""
	if dropObservations {
		for _, o := range head.Observations {
			o.Timestamp = "not-a-time"
		}
	}
	got := store.evictHeadLocked(1)
	store.mu.Unlock()
	if got != 1 {
		t.Fatalf("evicted %d, want 1", got)
	}
}

func TestEvictedUnparsedFirstSeenUsesObservationEdge1653(t *testing.T) {
	_, base, store := setupObsCap1502ServerStore(t, 0)
	before := time.Now().UTC()
	evictUnparsedHead1653(t, store, false)
	// The Packets page's default window, well after id 1's observation.
	recent := PacketQuery{Since: time.Now().UTC().Add(-15 * time.Minute).Format(time.RFC3339)}
	if store.windowNeedsSQL(recent) {
		t.Fatal("15 min window goes to SQLite after evicting an unparsed row: the edge moved to now")
	}
	if q := (PacketQuery{Since: base.Add(-10 * time.Minute).Format(time.RFC3339)}); !store.windowNeedsSQL(q) {
		t.Fatal("since = its observation second: windowNeedsSQL = false, want true (SQLite selects the evicted row by its observation)")
	}
	if after := base.Add(-10*time.Minute + time.Second).Format(time.RFC3339); store.windowNeedsSQL(PacketQuery{Since: after}) {
		t.Fatalf("since %s (after its only observation): windowNeedsSQL = true, want false", after)
	}
	store.mu.RLock()
	from := store.analyticsHistory.from
	store.mu.RUnlock()
	if from.Before(before) {
		t.Fatalf("analytics coverage from = %v, want it still moved to the eviction time (>= %v)", from, before)
	}
}

func TestEvictedUnparsedRowWithoutObservationTimeLeavesEdge1653(t *testing.T) {
	_, base, store := setupObsCap1502ServerStore(t, 0)
	evictUnparsedHead1653(t, store, true)
	for _, since := range []time.Time{time.Now().UTC().Add(-15 * time.Minute), base.Add(-10 * time.Minute)} {
		if q := (PacketQuery{Since: since.Format(time.RFC3339)}); store.windowNeedsSQL(q) {
			t.Fatalf("since %s: windowNeedsSQL = true, want false (no time can select the evicted row)", q.Since)
		}
	}
	// A later, ordinary eviction still sets the edge.
	evict1533(t, store, 2) // ids 2, 3 at base+1m, base+2m
	if q := (PacketQuery{Since: base.Add(2 * time.Minute).Format(time.RFC3339)}); !store.windowNeedsSQL(q) {
		t.Fatal("since at the newest evicted second: windowNeedsSQL = false, want true")
	}
}

// With several observations on such a row, the newest one is the edge,
// wherever it stands in the list: any other one would leave a window that
// SQLite selects the evicted row by in memory.
func TestEvictedUnparsedRowUsesNewestObservation1653(t *testing.T) {
	for _, newestAt := range []int{0, 1, 2} {
		_, base, store := setupObsCap1502ServerStore(t, 0)
		at := func(m int) string { return base.Add(time.Duration(m) * time.Minute).Format(time.RFC3339) }
		store.mu.Lock()
		head := store.packets[0]
		obs := []*StoreObs{{Timestamp: at(-10)}, {Timestamp: at(-9)}, {Timestamp: at(-8)}}
		obs[newestAt].Timestamp = at(-5)
		head.Observations = obs
		store.mu.Unlock()
		evictUnparsedHead1653(t, store, false)
		if !store.windowNeedsSQL(PacketQuery{Since: at(-5)}) {
			t.Errorf("newest observation at place %d: since its second stays in memory", newestAt)
		}
		if store.windowNeedsSQL(PacketQuery{Since: at(-4)}) {
			t.Errorf("newest observation at place %d: since a minute later goes to SQLite", newestAt)
		}
	}
}
