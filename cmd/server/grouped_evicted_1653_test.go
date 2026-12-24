package main

import (
	"encoding/json"
	"fmt"
	"sync/atomic"
	"testing"
	"time"
)

// #1653: the Packets page asks GET /api/packets?groupByHash=true. Packets
// the store evicted are still in SQLite; a grouped query whose window
// reaches them must list them, as QueryPackets does since #1533. The
// fixture (setupObsCap1502ServerStore) holds ids 1..11 in first_seen order;
// evicting 7 removes ids 1..7, the newest of them at base+5m.

type grouped1653Answer struct {
	Packets []struct {
		ID int `json:"id"`
	} `json:"packets"`
	Total int `json:"total"`
}

func grouped1653IDs(t *testing.T, body []byte) ([]int, int) {
	t.Helper()
	var a grouped1653Answer
	if err := json.Unmarshal(body, &a); err != nil {
		t.Fatalf("decode: %v: %s", err, body)
	}
	ids := make([]int, len(a.Packets))
	for i, p := range a.Packets {
		ids[i] = p.ID
	}
	return ids, a.Total
}

// sqlGrouped1653 is SQLite's own answer to q, the reference for a window
// that reaches evicted packets.
func sqlGrouped1653(t *testing.T, store *PacketStore, q PacketQuery) ([]int, int) {
	t.Helper()
	r, err := store.db.QueryGroupedPackets(q)
	if err != nil {
		t.Fatal(err)
	}
	ids := make([]int, len(r.Packets))
	for i, p := range r.Packets {
		ids[i] = p["id"].(int)
	}
	return ids, r.Total
}

// A since= or until= before the eviction edge lists the evicted packets,
// as SQLite does.
func TestGroupedWindowBeforeEvictionEdgeUsesSQL1653(t *testing.T) {
	router, base, store := setupObsCap1502ServerStore(t, 0)
	evict1533(t, store, 7)
	for _, tc := range []struct {
		name, param string
		q           PacketQuery
	}{
		{"since before edge", "since=" + base.Add(-10*time.Minute).Format(time.RFC3339),
			PacketQuery{Since: base.Add(-10 * time.Minute).Format(time.RFC3339)}},
		{"since at newest evicted second", "since=" + base.Add(5*time.Minute).Format(time.RFC3339),
			PacketQuery{Since: base.Add(5 * time.Minute).Format(time.RFC3339)}},
		{"until before edge", "until=" + base.Add(4*time.Minute).Format(time.RFC3339),
			PacketQuery{Until: base.Add(4 * time.Minute).Format(time.RFC3339)}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			code, body := obsCap1502Get(t, router, "/api/packets?groupByHash=true&limit=50&"+tc.param)
			if code != 200 {
				t.Fatalf("%d %s", code, body)
			}
			got, total := grouped1653IDs(t, body)
			tc.q.Limit = 50
			want, wantTotal := sqlGrouped1653(t, store, tc.q)
			if fmt.Sprint(got) != fmt.Sprint(want) || total != wantTotal {
				t.Fatalf("grouped = %v (total %d), SQLite = %v (total %d): evicted packets missing", got, total, want, wantTotal)
			}
		})
	}
}

// A window at or after the eviction edge is answered from memory.
func TestGroupedWindowAfterEvictionEdgeStaysInMemory1653(t *testing.T) {
	router, base, store := setupObsCap1502ServerStore(t, 0)
	evict1533(t, store, 7)
	before := atomic.LoadInt64(&store.queryCount)
	since := base.Add(6 * time.Minute).Format(time.RFC3339)
	code, body := obsCap1502Get(t, router, "/api/packets?groupByHash=true&limit=50&since="+since)
	if code != 200 {
		t.Fatalf("%d %s", code, body)
	}
	if got, total := grouped1653IDs(t, body); fmt.Sprint(got) != "[11 10 9 8]" || total != 4 {
		t.Fatalf("grouped = %v (total %d), want [11 10 9 8] (total 4)", got, total)
	}
	if atomic.LoadInt64(&store.queryCount) == before {
		t.Fatal("queryCount unchanged: the query did not go through the in-memory path")
	}
}

// Without any eviction, a window inside memory stays in memory (the check
// must not send every query to SQLite).
func TestGroupedNoEvictionStaysInMemory1653(t *testing.T) {
	router, base, store := setupObsCap1502ServerStore(t, 0)
	before := atomic.LoadInt64(&store.queryCount)
	since := base.Add(-10 * time.Minute).Format(time.RFC3339)
	code, body := obsCap1502Get(t, router, "/api/packets?groupByHash=true&limit=50&since="+since)
	if code != 200 {
		t.Fatalf("%d %s", code, body)
	}
	// since is id 1's first_seen, and since= is exclusive: ids 2..11.
	if _, total := grouped1653IDs(t, body); total != 10 {
		t.Fatalf("total %d, want 10", total)
	}
	if atomic.LoadInt64(&store.queryCount) == before {
		t.Fatal("queryCount unchanged: the query did not go through the in-memory path")
	}
}

// An eviction between QueryGroupedPackets' check and its read of memory:
// the read refuses, so the caller asks SQLite; only a known gap (SQLite
// failed) is answered from memory.
func TestGroupedEvictedBetweenCheckAndReadRefused1653(t *testing.T) {
	_, base, store := setupObsCap1502ServerStore(t, 0)
	q := PacketQuery{Since: base.Add(-10 * time.Minute).Format(time.RFC3339), Limit: 50}
	if r := store.queryGroupedInMemory(q, false); r == nil || r.Total != 10 || r.Partial {
		t.Fatalf("before eviction: %+v, want ids 2..11 from memory, complete", r)
	}
	evict1533(t, store, 7)
	if r := store.queryGroupedInMemory(q, false); r != nil {
		t.Fatalf("after eviction: %+v, want nil (ids 1..7 are gone from memory)", r)
	}
	if r := store.queryGroupedInMemory(q, true); r == nil || r.Total != 4 || !r.Partial {
		t.Fatalf("known gap: %+v, want the 4 packets still in memory, partial", r)
	}
}

// When SQLite cannot be read, the grouped query still answers from memory,
// and says it is partial, as QueryPackets does (#1533; review F3).
func TestGroupedEvictedRangeSQLFailureFallsBackToMemory1653(t *testing.T) {
	router, base, store := setupObsCap1502ServerStore(t, 0)
	evict1533(t, store, 7)
	if _, err := store.db.conn.Exec(`ALTER TABLE transmissions RENAME TO transmissions_gone_1653`); err != nil {
		t.Fatal(err)
	}
	since := base.Add(-10 * time.Minute).Format(time.RFC3339)
	code, body := obsCap1502Get(t, router, "/api/packets?groupByHash=true&limit=50&since="+since)
	if code != 200 {
		t.Fatalf("%d %s", code, body)
	}
	if got, total := grouped1653IDs(t, body); fmt.Sprint(got) != "[11 10 9 8]" || total != 4 {
		t.Fatalf("grouped = %v (total %d), want the in-memory [11 10 9 8]", got, total)
	}
	var a struct {
		Partial bool `json:"partial"`
	}
	if err := json.Unmarshal(body, &a); err != nil || !a.Partial {
		t.Fatalf("partial = false (%v), want true (ids 1..7 are gone): %s", err, body)
	}
}

// The grouped answer from SQLite and from memory has the same shape and the
// same header observation, also where observations tie on path length:
// the lower observation id wins (outranksHeader), not the earlier observer
// clock or the observer's row, and a NULL path ties with "[]".
func TestGroupedSQLAndMemorySameRows1653(t *testing.T) {
	db := setupTestDB(t)
	base := time.Now().UTC().Add(-30 * time.Minute).Truncate(time.Second)
	for i := 1; i <= 3; i++ {
		db.conn.Exec(`INSERT INTO observers (id, name, iata, last_seen, first_seen) VALUES (?, ?, ?, ?, ?)`,
			fmt.Sprintf("obs%d", i), fmt.Sprintf("Observer %d", i), []string{"", "CPH", "AAR", "OSL"}[i],
			base.Format(time.RFC3339), base.Format(time.RFC3339))
	}
	type obs struct {
		observer int
		path     interface{} // nil = NULL
		at       int         // seconds after the packet
		snr      float64
	}
	packets := [][]obs{
		// Equal paths: id order (first) against clock order (second).
		{{3, `["aa","bb"]`, 9, 1}, {1, `["cc","dd"]`, 2, 2}},
		// The longer path wins whatever its id.
		{{1, `["aa"]`, 1, 3}, {2, `["aa","bb","cc"]`, 5, 4}, {3, `["dd","ee","ff"]`, 0, 5}},
		// NULL and "[]" are both no hops: the first heard wins.
		{{2, nil, 4, 6}, {1, `[]`, 0, 7}},
		// One observation.
		{{2, `["ab"]`, 0, 8}},
	}
	for i, list := range packets {
		ts := base.Add(time.Duration(i) * time.Minute)
		if _, err := db.conn.Exec(`INSERT INTO transmissions (raw_hex, hash, first_seen, route_type, payload_type, decoded_json)
			VALUES ('AABB', ?, ?, 1, 5, '{"type":"CHAN","text":"x"}')`, fmt.Sprintf("%016x", i+1), ts.Format(time.RFC3339)); err != nil {
			t.Fatal(err)
		}
		for _, o := range list {
			if _, err := db.conn.Exec(`INSERT INTO observations (transmission_id, observer_idx, snr, rssi, path_json, timestamp)
				VALUES (?, ?, ?, -90, ?, ?)`, i+1, o.observer, o.snr, o.path, ts.Add(time.Duration(o.at)*time.Second).Unix()); err != nil {
				t.Fatal(err)
			}
		}
	}
	store := NewPacketStore(db, nil)
	if err := store.Load(); err != nil {
		t.Fatal(err)
	}
	if !store.WaitIndexesReady(5 * time.Second) {
		t.Fatal("indexes never became ready")
	}
	q := PacketQuery{Since: base.Add(-time.Minute).Format(time.RFC3339), Limit: 50}
	mem := store.queryGroupedInMemory(q, false)
	if mem == nil {
		t.Fatal("in-memory answer refused without an eviction")
	}
	sqlRes, err := db.QueryGroupedPackets(q)
	if err != nil {
		t.Fatal(err)
	}
	memJSON, _ := json.Marshal(mem.Packets)
	sqlJSON, _ := json.Marshal(sqlRes.Packets)
	if string(memJSON) != string(sqlJSON) || mem.Total != sqlRes.Total {
		t.Fatalf("rows differ:\nmemory %d %s\nSQLite %d %s", mem.Total, memJSON, sqlRes.Total, sqlJSON)
	}
	// The ungrouped SQL path (transmissionBaseSQL, QueryPackets' fallback)
	// picks its header with the same order.
	flatMem := store.queryPacketsInMemory(q, false)
	flatSQL, err := db.QueryPackets(q)
	if err != nil {
		t.Fatal(err)
	}
	header := func(r *PacketResult) string {
		out := ""
		for _, p := range r.Packets {
			out += fmt.Sprintf("%v:%v:%v:%v ", p["id"], p["observer_id"], p["path_json"], p["snr"])
		}
		return out
	}
	if header(flatMem) != header(flatSQL) {
		t.Fatalf("ungrouped headers differ:\nmemory %s\nSQLite %s", header(flatMem), header(flatSQL))
	}
}
