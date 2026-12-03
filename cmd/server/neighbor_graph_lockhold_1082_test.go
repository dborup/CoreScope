package main

import (
	"fmt"
	"sort"
	"strings"
	"testing"
)

// Review N1 of #1082: the build allocated and zeroed the []graphTx under
// s.mu.RLock. The slice is now allocated before the lock, sized from the
// previous build, and only filled under it.

func lockHoldStore1082(nTx int) *PacketStore {
	nodes := []nodeInfo{
		{Role: "repeater", PublicKey: "aaaa1111", Name: "A"},
		{Role: "repeater", PublicKey: "bbbb2222", Name: "B"},
		{Role: "repeater", PublicKey: "cccc3333", Name: "C"},
	}
	pt := PayloadADVERT
	packets := make([]*StoreTx, nTx)
	for i := range packets {
		rt := i % 4
		packets[i] = &StoreTx{ID: i + 1, PayloadType: &pt, RouteType: &rt, DecodedJSON: `{"pubKey":"aaaa1111"}`, Observations: []*StoreObs{
			{ObserverID: "bbbb2222", PathJSON: `["cccc"]`, Timestamp: nowStr, SNR: ngFloatPtr(-5)},
			{ObserverID: "cccc3333", PathJSON: `["aaaa","bbbb"]`, Timestamp: nowStr, SNR: ngFloatPtr(-7)},
			{ObserverID: "bbbb2222", PathJSON: `[]`, Timestamp: nowStr},
		}}
	}
	return ngTestStore(nodes, packets)
}

func dumpEdges1082(g *NeighborGraph) string {
	var lines []string
	for _, e := range g.AllEdges() {
		lines = append(lines, fmt.Sprintf("%s|%s|%s|%d|%v|%v", e.NodeA, e.NodeB, e.Prefix, e.Count, e.Ambiguous, e.Observers))
	}
	sort.Strings(lines)
	return strings.Join(lines, "\n")
}

// The snapshot buffer is allocated outside the lock, so a second build of an
// unchanged store must size it from the first build and never grow it.
func TestNeighborGraphBuildSnapshotSizedFromPreviousBuild1082(t *testing.T) {
	store := lockHoldStore1082(500)
	if got := store.graphTxHint.Load(); got != 0 {
		t.Fatalf("hint before first build = %d, want 0", got)
	}
	BuildFromStoreWithOptions(store, BuildOptions{})
	if got := store.graphTxHint.Load(); got < 500 {
		t.Fatalf("hint after build = %d, want >= 500", got)
	}
	buf := make([]graphTx, 0, store.graphTxHint.Load())
	store.mu.RLock()
	out := snapshotGraphTxsLocked(store.packets, buf)
	store.mu.RUnlock()
	if len(out) != 500 {
		t.Fatalf("snapshot len = %d, want 500", len(out))
	}
	if &out[0] != &buf[:1][0] {
		t.Fatal("snapshot reallocated although the preallocated buffer was large enough")
	}
}

// A store that grew since the previous build still snapshots completely.
func TestNeighborGraphBuildSnapshotGrowsWhenStoreGrew1082(t *testing.T) {
	store := lockHoldStore1082(3000)
	store.graphTxHint.Store(2)
	g := BuildFromStoreWithOptions(store, BuildOptions{})
	if len(g.AllEdges()) == 0 {
		t.Fatal("no edges built")
	}
	if got := store.graphTxHint.Load(); got < 3000 {
		t.Fatalf("hint = %d after build of 3000 txs", got)
	}
}

// The build output must not depend on the hint: cold, warm and undersized
// hints give the same graph.
func TestNeighborGraphBuildGoldenIndependentOfHint1082(t *testing.T) {
	store := lockHoldStore1082(200)
	cold := dumpEdges1082(BuildFromStoreWithOptions(store, BuildOptions{}))
	if cold == "" {
		t.Fatal("empty golden graph")
	}
	warm := dumpEdges1082(BuildFromStoreWithOptions(store, BuildOptions{}))
	store.graphTxHint.Store(3)
	small := dumpEdges1082(BuildFromStoreWithOptions(store, BuildOptions{}))
	if cold != warm || cold != small {
		t.Fatalf("graph differs by hint:\ncold=%s\nwarm=%s\nsmall=%s", cold, warm, small)
	}
}

// BenchmarkGraphTxSnapshotLockHold1082 times only the section held under
// s.mu.RLock: "alloc-under-lock" is the old shape (make + fill), "prealloc"
// the new one (fill into a buffer allocated before the lock).
func BenchmarkGraphTxSnapshotLockHold1082(b *testing.B) {
	for _, n := range []int{30000, 300000} {
		store := lockHoldStore1082(n)
		b.Run(fmt.Sprintf("alloc-under-lock/%d", n), func(b *testing.B) {
			for i := 0; i < b.N; i++ {
				store.mu.RLock()
				_ = snapshotGraphTxsLocked(store.packets, make([]graphTx, 0, len(store.packets)))
				store.mu.RUnlock()
			}
		})
		b.Run(fmt.Sprintf("prealloc/%d", n), func(b *testing.B) {
			for i := 0; i < b.N; i++ {
				b.StopTimer()
				buf := make([]graphTx, 0, n+graphTxHeadroom)
				b.StartTimer()
				store.mu.RLock()
				_ = snapshotGraphTxsLocked(store.packets, buf)
				store.mu.RUnlock()
			}
		})
	}
}
