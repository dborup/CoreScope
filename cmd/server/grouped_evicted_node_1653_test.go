package main

import (
	"encoding/json"
	"fmt"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/mux"
)

// #1653 review F1: memory's node= filter (byNode) matches a node as sender,
// destPubKey/srcPubKey or resolved relay; SQLite's matches only
// transmissions.from_pubkey. A node= query whose window reaches the evicted
// range therefore stays in memory, and says it is partial, rather than drop
// to SQLite's much narrower answer. Only a window before the oldest loaded
// packet still goes to SQLite, as on master.

const node1653Dest = "d1653d1653d1653d1653d1653d1653d1653d1653d1653d1653d1653d1653d165"

// setupNode1653 holds one older CHAN packet (id 1, base-10m) and six direct
// messages to node1653Dest (ids 2..7, base+1m..base+6m), none of which has a
// from_pubkey: SQLite's node filter finds none of them.
func setupNode1653(t *testing.T) (*mux.Router, time.Time, *PacketStore) {
	t.Helper()
	db := setupTestDB(t)
	base := time.Now().UTC().Add(-30 * time.Minute).Truncate(time.Second)
	db.conn.Exec(`INSERT INTO observers (id, name, iata, last_seen, first_seen) VALUES ('obs1', 'Observer 1', 'CPH', ?, ?)`,
		base.Format(time.RFC3339), base.Format(time.RFC3339))
	insert := func(hash, decoded string, payloadType int, ts time.Time) {
		t.Helper()
		res, err := db.conn.Exec(`INSERT INTO transmissions (raw_hex, hash, first_seen, route_type, payload_type, decoded_json)
			VALUES ('AABB', ?, ?, 1, ?, ?)`, hash, ts.Format(time.RFC3339), payloadType, decoded)
		if err != nil {
			t.Fatal(err)
		}
		id, _ := res.LastInsertId()
		if _, err := db.conn.Exec(`INSERT INTO observations (transmission_id, observer_idx, snr, rssi, path_json, timestamp)
			VALUES (?, 1, 5.0, -90, '["aa"]', ?)`, id, ts.Unix()); err != nil {
			t.Fatal(err)
		}
	}
	insert("ffffffffffffffff", `{"type":"CHAN","text":"old"}`, 5, base.Add(-10*time.Minute))
	for i := 1; i <= 6; i++ {
		insert(fmt.Sprintf("%016x", i), `{"type":"TXT_MSG","destPubKey":"`+node1653Dest+`","srcPubKey":"5e5e"}`, 2,
			base.Add(time.Duration(i)*time.Minute))
	}
	cfg := &Config{Port: 3000}
	srv := NewServer(db, cfg, NewHub())
	store := NewPacketStore(db, nil)
	if err := store.Load(); err != nil {
		t.Fatalf("store.Load: %v", err)
	}
	if !store.WaitIndexesReady(5 * time.Second) {
		t.Fatal("indexes never became ready")
	}
	store.config = cfg
	srv.store = store
	router := mux.NewRouter()
	srv.RegisterRoutes(router)
	return router, base, store
}

type node1653Answer struct {
	ids     []int
	total   int
	partial bool
	raw     map[string]json.RawMessage
}

func node1653Get(t *testing.T, router *mux.Router, url string) node1653Answer {
	t.Helper()
	code, body := obsCap1502Get(t, router, url)
	if code != 200 {
		t.Fatalf("%s: %d %s", url, code, body)
	}
	var a struct {
		Packets []struct {
			ID int `json:"id"`
		} `json:"packets"`
		Total   int  `json:"total"`
		Partial bool `json:"partial"`
	}
	if err := json.Unmarshal(body, &a); err != nil {
		t.Fatalf("decode: %v: %s", err, body)
	}
	out := node1653Answer{total: a.Total, partial: a.Partial}
	json.Unmarshal(body, &out.raw)
	for _, p := range a.Packets {
		out.ids = append(out.ids, p.ID)
	}
	return out
}

// After evicting ids 1..4, a node= window that reaches the evicted range
// (but not before the oldest loaded packet) gives the node's packets memory
// still holds, marked partial, not SQLite's count (0), on both the grouped
// (Packets page) and the flat (#1533) query. The second grouped call is
// served from the grouped cache and is still partial.
func TestNodeQueryReachingEvictedRangeStaysInMemory1653(t *testing.T) {
	router, base, store := setupNode1653(t)
	since := base.Add(-10 * time.Minute).Format(time.RFC3339) // = oldestLoaded
	if r, err := store.db.QueryGroupedPackets(PacketQuery{Node: node1653Dest, Since: since, Limit: 50}); err != nil || r.Total != 0 {
		t.Fatalf("fixture: SQLite node= total %v (%v), want 0", r, err)
	}
	evict1533(t, store, 4)
	q := PacketQuery{Node: node1653Dest, Since: since}
	if store.windowNeedsSQL(q) {
		t.Fatal("windowNeedsSQL(node=, since in the evicted range) = true, want false: SQLite's node filter is narrower")
	}
	for _, tc := range []struct{ name, url, want string }{
		{"grouped", "/api/packets?groupByHash=true&limit=50&node=" + node1653Dest + "&since=" + since, "[7 6 5]"},
		{"grouped cached", "/api/packets?groupByHash=true&limit=50&node=" + node1653Dest + "&since=" + since, "[7 6 5]"},
		{"flat", "/api/packets?limit=50&node=" + node1653Dest + "&since=" + since, "[7 6 5]"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			before := atomic.LoadInt64(&store.queryCount)
			a := node1653Get(t, router, tc.url)
			if fmt.Sprint(a.ids) != tc.want || a.total != 3 {
				t.Fatalf("ids %v total %d, want %s total 3 (what memory holds, not SQLite's 0)", a.ids, a.total, tc.want)
			}
			if !a.partial {
				t.Fatal("partial = false, want true: evicted packets of the node may be missing")
			}
			if atomic.LoadInt64(&store.queryCount) == before {
				t.Fatal("queryCount unchanged: not answered from memory")
			}
		})
	}
}

// The in-memory reads' own re-check under s.mu does not refuse a node=
// query either: it answers, partial.
func TestNodeQueryInMemoryReadNotRefusedAfterEviction1653(t *testing.T) {
	_, base, store := setupNode1653(t)
	q := PacketQuery{Node: node1653Dest, Since: base.Add(-10 * time.Minute).Format(time.RFC3339), Limit: 50}
	evict1533(t, store, 4)
	if r := store.queryGroupedInMemory(q, false); r == nil || r.Total != 3 || !r.Partial {
		t.Fatalf("grouped: %+v, want the 3 in-memory packets, partial", r)
	}
	if r := store.queryPacketsInMemory(q, false); r == nil || r.Total != 3 || !r.Partial {
		t.Fatalf("flat: %+v, want the 3 in-memory packets, partial", r)
	}
}

// A node= window that misses the evicted range is a complete in-memory
// answer, without a partial field.
func TestNodeQueryAfterEvictionEdgeIsComplete1653(t *testing.T) {
	router, base, store := setupNode1653(t)
	evict1533(t, store, 4) // newest evicted: id 4 at base+3m
	since := base.Add(4 * time.Minute).Format(time.RFC3339)
	for _, url := range []string{
		"/api/packets?groupByHash=true&limit=50&node=" + node1653Dest + "&since=" + since,
		"/api/packets?limit=50&node=" + node1653Dest + "&since=" + since,
	} {
		a := node1653Get(t, router, url)
		if fmt.Sprint(a.ids) != "[7 6]" {
			t.Fatalf("%s: ids %v, want [7 6]", url, a.ids)
		}
		if _, ok := a.raw["partial"]; ok {
			t.Fatalf("%s: unexpected partial field", url)
		}
	}
}

// A node= window before the oldest loaded packet still goes to SQLite (the
// rule master already had); only the eviction-based routing is skipped.
func TestNodeQueryBeforeOldestLoadedStillUsesSQL1653(t *testing.T) {
	router, base, store := setupNode1653(t)
	evict1533(t, store, 4)
	since := base.Add(-20 * time.Minute).Format(time.RFC3339)
	if !store.windowNeedsSQL(PacketQuery{Node: node1653Dest, Since: since}) {
		t.Fatal("windowNeedsSQL(node=, since before oldestLoaded) = false, want true")
	}
	if a := node1653Get(t, router, "/api/packets?groupByHash=true&limit=50&node="+node1653Dest+"&since="+since); a.total != 0 {
		t.Fatalf("total %d, want SQLite's 0", a.total)
	}
}

// Without node=, the eviction routing is unchanged: the same window goes
// to SQLite.
func TestNonNodeQueryReachingEvictedRangeStillUsesSQL1653(t *testing.T) {
	_, base, store := setupNode1653(t)
	evict1533(t, store, 4)
	if !store.windowNeedsSQL(PacketQuery{Since: base.Add(-10 * time.Minute).Format(time.RFC3339)}) {
		t.Fatal("windowNeedsSQL(since in the evicted range) = false, want true")
	}
}
