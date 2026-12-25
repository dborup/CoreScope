package main

import (
	"encoding/json"
	"fmt"
	"sync/atomic"
	"testing"
	"time"
)

// #1533: Live's replay pages with an afterId cursor (#1502). Packets the
// store evicts before their page is fetched must still be answered, from
// SQLite, and not skipped. The fixture (setupObsCap1502ServerStore) holds
// ids 1..11 in first_seen order; ids 6 and 7 share a timestamp.

// evict1533 evicts the n oldest packets, as EvictStale does at the memory cap.
func evict1533(t *testing.T, store *PacketStore, n int) {
	t.Helper()
	store.mu.Lock()
	got := store.evictHeadLocked(n)
	store.mu.Unlock()
	if got != n {
		t.Fatalf("evicted %d, want %d", got, n)
	}
}

func replay1533URL(since string) string {
	return "/api/packets?limit=4&grouped=false&expand=observations&order=asc&since=" + since
}

// The replay has played page 1 (ids 2..5). The store then evicts its 7
// oldest packets, two of them (6, 7) not fetched yet. Page 2 still holds
// them: nothing between the replay's start and now is skipped.
func TestReplayPageAfterEvictionAheadOfCursor1533(t *testing.T) {
	router, base, store := setupObsCap1502ServerStore(t, 0)
	url := replay1533URL(base.Add(-10 * time.Minute).Format(time.RFC3339))
	code, body := obsCap1502Get(t, router, url)
	if code != 200 {
		t.Fatalf("page 1: %d %s", code, body)
	}
	if got := afterID1502IDs(obsCap1502Decode(t, body)); fmt.Sprint(got) != "[2 3 4 5]" {
		t.Fatalf("page 1 = %v, want [2 3 4 5]", got)
	}
	evict1533(t, store, 7)
	code, body = obsCap1502Get(t, router, url+"&afterId=5")
	if code != 200 {
		t.Fatalf("page 2: %d %s", code, body)
	}
	if got := afterID1502IDs(obsCap1502Decode(t, body)); fmt.Sprint(got) != "[6 7 8 9]" {
		t.Fatalf("page 2 after eviction = %v, want [6 7 8 9] (evicted 6 and 7 skipped)", got)
	}
}

// Once the cursor is past every evicted id, the page comes from memory
// again, with its observations: the fallback covers only what was evicted.
func TestReplayPagePastEvictedIDsStaysInMemory1533(t *testing.T) {
	router, base, store := setupObsCap1502ServerStore(t, 0)
	url := replay1533URL(base.Add(-10 * time.Minute).Format(time.RFC3339))
	evict1533(t, store, 7)
	code, body := obsCap1502Get(t, router, url+"&afterId=7")
	if code != 200 {
		t.Fatalf("%d %s", code, body)
	}
	a := obsCap1502Decode(t, body)
	if got := afterID1502IDs(a); fmt.Sprint(got) != "[8 9 10 11]" {
		t.Fatalf("page = %v, want [8 9 10 11]", got)
	}
	// Observation counts of ids 8..11 (obsCap1502Counts[6:10]); the SQL
	// path answers without observations.
	if n := obsCap1502Sum(a); n != 4+2+2+3 {
		t.Fatalf("observations = %d, want 11 (answered from memory)", n)
	}
	if atomic.LoadInt64(&store.queryCount) == 0 {
		t.Fatal("queryCount = 0: the page did not go through the in-memory path")
	}
}

// A since= at or after the eviction edge is still answered from memory.
func TestReplaySinceAfterEvictionEdgeStaysInMemory1533(t *testing.T) {
	router, base, store := setupObsCap1502ServerStore(t, 0)
	evict1533(t, store, 7)
	// Newest evicted first_seen is base+5m (ids 6, 7); id 8 is at base+7m.
	code, body := obsCap1502Get(t, router, replay1533URL(base.Add(6*time.Minute).Format(time.RFC3339)))
	if code != 200 {
		t.Fatalf("%d %s", code, body)
	}
	a := obsCap1502Decode(t, body)
	if got := afterID1502IDs(a); fmt.Sprint(got) != "[8 9 10 11]" || obsCap1502Sum(a) != 11 {
		t.Fatalf("page = %v with %d observations, want [8 9 10 11] from memory", got, obsCap1502Sum(a))
	}
}

// Without a cursor, a since= before the eviction edge counts and lists the
// evicted packets too (they are still in SQLite). The since is a minute
// before the oldest packet (base-10m): since= is strict on the first time
// heard (#1692), so a since equal to it would leave that packet out.
func TestPacketsSinceBeforeEvictionEdgeUsesSQL1533(t *testing.T) {
	router, base, store := setupObsCap1502ServerStore(t, 0)
	evict1533(t, store, 7)
	since := base.Add(-11 * time.Minute).Format(time.RFC3339)
	code, body := obsCap1502Get(t, router, "/api/packets?limit=50&order=asc&since="+since)
	if code != 200 {
		t.Fatalf("%d %s", code, body)
	}
	a := obsCap1502Decode(t, body)
	if a.Total != 11 || len(a.Packets) != 11 {
		t.Fatalf("total %d, %d packets; want 11 and 11 (evicted ones included)", a.Total, len(a.Packets))
	}
}

// When SQLite cannot answer for an evicted range, the answer comes from
// memory and says it is partial, so the replay can say packets are gone.
func TestPacketsEvictedRangeSQLFailureIsPartial1533(t *testing.T) {
	router, base, store := setupObsCap1502ServerStore(t, 0)
	evict1533(t, store, 7)
	if _, err := store.db.conn.Exec(`ALTER TABLE transmissions RENAME TO transmissions_gone_1533`); err != nil {
		t.Fatal(err)
	}
	url := replay1533URL(base.Add(-10*time.Minute).Format(time.RFC3339)) + "&afterId=5"
	code, body := obsCap1502Get(t, router, url)
	if code != 200 {
		t.Fatalf("%d %s", code, body)
	}
	var a struct {
		Packets []obsCap1502Packet `json:"packets"`
		Partial bool               `json:"partial"`
	}
	if err := json.Unmarshal(body, &a); err != nil {
		t.Fatal(err)
	}
	if !a.Partial {
		t.Fatalf("partial = false, want true (ids 6, 7 are gone): %s", body)
	}
	if len(a.Packets) == 0 || a.Packets[0].ID != 8 {
		t.Fatalf("packets %v, want the in-memory rest from 8", a.Packets)
	}
}

// An answer that misses nothing carries no partial field.
func TestPacketsCompleteAnswerHasNoPartialField1533(t *testing.T) {
	router, base, store := setupObsCap1502ServerStore(t, 0)
	evict1533(t, store, 7)
	for _, url := range []string{
		replay1533URL(base.Add(-10*time.Minute).Format(time.RFC3339)) + "&afterId=5", // SQL
		replay1533URL(base.Add(-10*time.Minute).Format(time.RFC3339)) + "&afterId=7", // memory
	} {
		code, body := obsCap1502Get(t, router, url)
		if code != 200 {
			t.Fatalf("%s: %d %s", url, code, body)
		}
		var raw map[string]json.RawMessage
		if err := json.Unmarshal(body, &raw); err != nil {
			t.Fatal(err)
		}
		if _, ok := raw["partial"]; ok {
			t.Fatalf("%s: unexpected partial field: %s", url, body)
		}
	}
}

// A since= in the second of the newest evicted FirstSeen (ids 6 and 7,
// base+5m) still selects them: the edge is the second after it. The since
// is in milliseconds, as the browser sends it: "…:00Z" sorts after
// "…:00.000Z", so first_seen > since holds (#1692; a whole-second since
// equal to first_seen does not select them, in memory or in SQLite).
func TestReplaySinceAtNewestEvictedSecondUsesSQL1533(t *testing.T) {
	router, base, store := setupObsCap1502ServerStore(t, 0)
	evict1533(t, store, 7)
	code, body := obsCap1502Get(t, router, replay1533URL(base.Add(5*time.Minute).Format("2006-01-02T15:04:05.000Z")))
	if code != 200 {
		t.Fatalf("%d %s", code, body)
	}
	if got := afterID1502IDs(obsCap1502Decode(t, body)); fmt.Sprint(got) != "[6 7 8 9]" {
		t.Fatalf("page = %v, want [6 7 8 9] (evicted 6 and 7 included)", got)
	}
}

// An until= alone (no since=) before the edge selects evicted packets too.
func TestPacketsUntilBeforeEvictionEdgeUsesSQL1533(t *testing.T) {
	router, base, store := setupObsCap1502ServerStore(t, 0)
	evict1533(t, store, 7)
	until := base.Add(4 * time.Minute).Format(time.RFC3339)
	code, body := obsCap1502Get(t, router, "/api/packets?limit=50&order=asc&until="+until)
	if code != 200 {
		t.Fatalf("%d %s", code, body)
	}
	if a := obsCap1502Decode(t, body); len(a.Packets) == 0 || a.Packets[0].ID != 1 {
		t.Fatalf("packets %v, want the evicted ones from id 1", afterID1502IDs(a))
	}
}

// An eviction between QueryPackets' check and its read of memory: the read
// refuses, so the caller asks SQLite, and only a known gap is answered.
func TestPacketsEvictedBetweenCheckAndReadRefused1533(t *testing.T) {
	_, base, store := setupObsCap1502ServerStore(t, 0)
	q := PacketQuery{Since: base.Add(-10 * time.Minute).Format(time.RFC3339), AfterID: 5, Limit: 4, Order: "ASC"}
	if r := store.queryPacketsInMemory(q, false); r == nil || r.Partial {
		t.Fatalf("before eviction: %+v, want a complete answer", r)
	}
	evict1533(t, store, 7)
	if r := store.queryPacketsInMemory(q, false); r != nil {
		t.Fatalf("after eviction: %+v, want nil (ids 6 and 7 are gone from memory)", r)
	}
	if r := store.queryPacketsInMemory(q, true); r == nil || !r.Partial {
		t.Fatalf("known gap: %+v, want a partial answer", r)
	}
}
