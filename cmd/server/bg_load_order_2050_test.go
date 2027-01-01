package main

import (
	"fmt"
	"math"
	"slices"
	"strings"
	"testing"
	"time"
)

// #2050 review: two follow-ups of the double load.
//
// 1. The poller appended a transmission it ingested to the tail of s.packets
//    whatever its first_seen, so a row with an older first_seen (ingestor
//    clock behind, or a second ingestor) broke the first_seen order that the
//    reverse scans, binary searches and the eviction from the head rely on.
// 2. An observation the background fill moved into a transmission the store
//    held was missing from the message's cached live hop tally.

func bg2050FirstSeenOrder(txs []*StoreTx) bool {
	return slices.IsSortedFunc(txs, func(a, b *StoreTx) int { return strings.Compare(a.FirstSeen, b.FirstSeen) })
}

func bg2050IDs(txs []*StoreTx) []int {
	ids := make([]int, len(txs))
	for i, tx := range txs {
		ids[i] = tx.ID
	}
	return ids
}

// TestBackgroundFill_PolledOlderRowKeepsFirstSeenOrder_2050: the poller takes
// a row 29 h old while the fill is held. It must land before the 10-minute-old
// hot row, so the last-hour timestamps still hold the hot row.
func TestBackgroundFill_PolledOlderRowKeepsFirstSeenOrder_2050(t *testing.T) {
	dbPath, rw := bg2050Fixture(t)
	db, err := OpenDB(dbPath)
	if err != nil {
		t.Fatal(err)
	}
	defer db.conn.Close()
	store := NewPacketStore(db, &PacketStoreConfig{RetentionHours: 96, HotStartupHours: 24})
	store.graph.Store(NewNeighborGraph())
	mustNoErr(t, store.LoadChunked(0))
	store.bgLoaderEntryHook = func() {
		old := time.Now().UTC().Add(-29 * time.Hour).Format(time.RFC3339)
		if _, err := rw.Exec(`INSERT INTO transmissions VALUES (?,'aa',?,?,0,4,1,'{}')`, bg2050NewID, bg2050NewHash, old); err != nil {
			t.Errorf("insert: %v", err)
			return
		}
		bg2050Obs(t, rw, 10, bg2050NewID, "obs1", old)
		if _, newMax := store.IngestNewFromDB(store.pollStart.Load().transmissionID, 100); newMax != bg2050NewID {
			t.Errorf("setup: poll reached %d, want %d", newMax, bg2050NewID)
		}
	}
	store.loadBackgroundChunks()

	store.mu.RLock()
	ids := bg2050IDs(store.packets)
	sorted := bg2050FirstSeenOrder(store.packets)
	store.mu.RUnlock()
	if want := []int{2, 3, 4, bg2050NewID, 1}; !slices.Equal(ids, want) || !sorted {
		t.Errorf("s.packets = %v (first_seen order %v), want %v", ids, sorted, want)
	}
	hot := store.byTxID[1].FirstSeen
	if ts := store.GetTimestamps(time.Now().UTC().Add(-time.Hour).Format(time.RFC3339)); !slices.Equal(ts, []string{hot}) {
		t.Errorf("last-hour timestamps = %v, want [%s]", ts, hot)
	}
}

// TestPoller_OutOfOrderRowsPlacedByFirstSeen_2050: without a background fill,
// a polled row older than the tail goes to its first_seen place, a newer one
// to the tail, and the store's totals do not depend on the place.
func TestPoller_OutOfOrderRowsPlacedByFirstSeen_2050(t *testing.T) {
	dbPath, rw := bg2050Fixture(t)
	db, err := OpenDB(dbPath)
	if err != nil {
		t.Fatal(err)
	}
	defer db.conn.Close()
	store := NewPacketStore(db, &PacketStoreConfig{RetentionHours: 96})
	store.graph.Store(NewNeighborGraph())
	mustNoErr(t, store.LoadChunked(0))
	if got := bg2050IDs(store.packets); !slices.Equal(got, []int{2, 3, 4, 1}) {
		t.Fatalf("setup: s.packets = %v", got)
	}
	now := time.Now().UTC()
	rows := []struct {
		id int
		ts string
	}{
		{100, now.Add(-29 * time.Hour).Format(time.RFC3339)}, // between the cold rows and the hot one
		{101, now.Format(time.RFC3339)},                      // newest: the tail
		{102, now.Add(-40 * time.Hour).Format(time.RFC3339)}, // older than every row: the head
	}
	for _, r := range rows {
		if _, err := rw.Exec(`INSERT INTO transmissions VALUES (?,'aa',?,?,0,4,1,'{}')`, r.id, fmt.Sprintf("hash2050ooo%d", r.id), r.ts); err != nil {
			t.Fatal(err)
		}
		bg2050Obs(t, rw, r.id, r.id, "obs1", r.ts)
	}
	if _, newMax := store.IngestNewFromDB(4, 100); newMax != 102 {
		t.Fatalf("setup: poll reached %d", newMax)
	}
	store.mu.RLock()
	defer store.mu.RUnlock()
	if got, want := bg2050IDs(store.packets), []int{102, 2, 3, 4, 100, 1, 101}; !slices.Equal(got, want) || !bg2050FirstSeenOrder(store.packets) {
		t.Errorf("s.packets = %v, want %v in first_seen order", got, want)
	}
	if store.totalObs != 7 {
		t.Errorf("totalObs = %d, want 7", store.totalObs)
	}
	if sum, stale := acct113Sum(store); stale > 0 || store.trackedBytes != sum {
		t.Errorf("trackedBytes = %d, charges sum to %d (%d stale)", store.trackedBytes, sum, stale)
	}
}

// TestInsertByFirstSeen_2050 pins the placement rules: the tail when not older
// than the last row, after every row with an equal first_seen (arrival order,
// as the stable sort of the load), and an empty first_seen first, as the
// string order of the load's sort and of mergeByFirstSeen puts it.
func TestInsertByFirstSeen_2050(t *testing.T) {
	mk := func(id int, fs string) *StoreTx { return &StoreTx{ID: id, FirstSeen: fs} }
	a, b, c := mk(1, "2026-01-01T00:00:00Z"), mk(2, "2026-01-01T01:00:00Z"), mk(3, "2026-01-01T02:00:00Z")
	cases := []struct {
		name string
		add  *StoreTx
		want []int
	}{
		{"newer goes to the tail", mk(9, "2026-01-01T03:00:00Z"), []int{1, 2, 3, 9}},
		{"equal to the tail goes after it", mk(9, c.FirstSeen), []int{1, 2, 3, 9}},
		{"equal to a middle row goes after it", mk(9, b.FirstSeen), []int{1, 2, 9, 3}},
		{"between two rows", mk(9, "2026-01-01T00:30:00Z"), []int{1, 9, 2, 3}},
		{"older than every row goes first", mk(9, "2025-12-31T00:00:00Z"), []int{9, 1, 2, 3}},
		{"empty first_seen goes first", mk(9, ""), []int{9, 1, 2, 3}},
	}
	for _, tc := range cases {
		list := insertByFirstSeen([]*StoreTx{a, b, c}, tc.add)
		if got := bg2050IDs(list); !slices.Equal(got, tc.want) {
			t.Errorf("%s: %v, want %v", tc.name, got, tc.want)
		}
	}
	if got := bg2050IDs(insertByFirstSeen(nil, a)); !slices.Equal(got, []int{1}) {
		t.Errorf("empty list: %v", got)
	}
}

// TestBackgroundFill_MovedObservationCountsInLiveTally_2050: AA polled (tally
// 1), BB brought in by the background fill, CC polled: live and REST both
// count 3. Loading the same copy again changes nothing, and the tally of
// another message is untouched.
func TestBackgroundFill_MovedObservationCountsInLiveTally_2050(t *testing.T) {
	db, id := maDB(t, "1501aa"+strings.Repeat("cd", 24), 1)
	maObs(t, db, id, 1, `["aa"]`, nil, 0)
	store := NewPacketStore(db, nil)
	bs, _ := store.IngestNewFromDB(0, 10)
	if len(bs) != 1 {
		t.Fatalf("setup: %d broadcasts", len(bs))
	}
	if c, _ := maBroadcastInts(t, bs[0]); c != 1 {
		t.Fatalf("setup: first live count %v", c)
	}
	other := newHopTally(1)
	store.mu.Lock()
	store.hopTallies.put(int(id)+1000, other)
	store.mu.Unlock()

	maObs(t, db, id, 2, `["bb"]`, nil, 1)
	mustNoErr(t, store.loadChunkWhere("t.id = ?", []interface{}{id}, "review"))
	if got := len(store.byTxID[int(id)].Observations); got != 2 {
		t.Fatalf("setup: %d observations after the merge, want 2", got)
	}
	// The same copy again: nothing moves, nothing is counted twice.
	mustNoErr(t, store.loadChunkWhere("t.id = ?", []interface{}{id}, "review-again"))
	if got := len(store.byTxID[int(id)].Observations); got != 2 {
		t.Fatalf("%d observations after loading the same copy again, want 2", got)
	}

	c, _ := maBroadcastInts(t, maIngest(t, store, db, id, 3, `["cc"]`, 2))
	rest := maMessage(t, db, maKnown())["relayHashCount"]
	if rest != 3 || c != 3 {
		t.Errorf("AA polled, BB loaded, CC polled: REST=%v live=%v, want 3 in each", rest, c)
	}
	// A fill reading the same copies again moves nothing and keeps the
	// tally CC's reception built.
	store.mu.RLock()
	built := store.hopTallies.get(int(id))
	store.mu.RUnlock()
	mustNoErr(t, store.loadChunkWhere("t.id = ?", []interface{}{id}, "review-third"))
	store.mu.RLock()
	defer store.mu.RUnlock()
	if built == nil || store.hopTallies.get(int(id)) != built {
		t.Error("a fill that moved nothing dropped the message's tally")
	}
	if got := len(store.byTxID[int(id)].Observations); got != 3 {
		t.Errorf("%d observations after the third read, want 3", got)
	}
	if store.hopTallies.get(int(id)+1000) != other {
		t.Error("the tally of another message was dropped")
	}
}

// TestLiveHopTallies_DropKeepsBoundAndNewerTally_2050: a dropped and re-added
// id takes no second live slot, the map stays within its bound, and the slot
// the dropped tally held cannot later remove the re-added one.
func TestLiveHopTallies_DropKeepsBoundAndNewerTally_2050(t *testing.T) {
	var l liveHopTallies
	for id := 1; id <= liveHopTalliesMax; id++ {
		l.put(id, newHopTally(1))
	}
	l.drop(2) // slot 1; slot 0 is the next to be overwritten
	l.drop(2) // twice: no effect
	l.drop(math.MaxInt32)
	if l.get(2) != nil {
		t.Fatal("drop kept the tally")
	}
	fresh := newHopTally(1)
	l.put(2, fresh)                            // takes slot 0 (id 1 goes)
	l.put(liveHopTalliesMax+1, newHopTally(1)) // takes slot 1, the one id 2 held
	if l.get(2) != fresh {
		t.Error("the old slot of the dropped tally removed the re-added one")
	}
	for id := liveHopTalliesMax + 2; id < 3*liveHopTalliesMax; id++ {
		l.put(id, newHopTally(1))
		if id%7 == 0 {
			l.drop(id - 3)
			l.put(id-3, newHopTally(1))
		}
		if len(l.byTx) > liveHopTalliesMax || len(l.order) > liveHopTalliesMax {
			t.Fatalf("after id %d: %d tallies, %d slots, bound %d", id, len(l.byTx), len(l.order), liveHopTalliesMax)
		}
	}
	// Every tally the map holds has a live slot of its own.
	live := map[int]int{}
	for _, id := range l.order {
		live[id]++
	}
	for id := range l.byTx {
		if live[id] == 0 {
			t.Errorf("tally %d has no slot", id)
		}
	}
}
