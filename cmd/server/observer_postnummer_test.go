package main

// #1122 M1 — an observer with no position of its own and no IATA fix is
// placed at the postnummer its neighbours put it in: /api/observers and
// /api/observers/{id} carry positionSource "postnummer", the code and name,
// the neighbour count and the code's label point. Computed on the neighbour
// graph rebuild, never on a request.

import (
	"encoding/json"
	"fmt"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/gorilla/mux"
)

const (
	op1122Inside  = "a1220000000000000000000000000000000000000000000000000000000000a1"
	op1122Sea     = "a1220000000000000000000000000000000000000000000000000000000000a2"
	op1122Far     = "a1220000000000000000000000000000000000000000000000000000000000a3"
	op1122Hidden  = "a1220000000000000000000000000000000000000000000000000000000000a4"
	op1122Real    = "a1220000000000000000000000000000000000000000000000000000000000a5"
	op1122IATA    = "a1220000000000000000000000000000000000000000000000000000000000a6"
	op1122Lonely  = "a1220000000000000000000000000000000000000000000000000000000000a7"
	op1122Zero    = "a1220000000000000000000000000000000000000000000000000000000000a8"
	nb1122Aarhus  = "b1220000000000000000000000000000000000000000000000000000000000b1"
	nb1122Aarhus2 = "b1220000000000000000000000000000000000000000000000000000000000b2"
	nb1122Bugt    = "b1220000000000000000000000000000000000000000000000000000000000b3"
	nb1122North   = "b1220000000000000000000000000000000000000000000000000000000000b4"
	nb1122Odense  = "b1220000000000000000000000000000000000000000000000000000000000b5"
)

func op1122Exec(t testing.TB, db *DB, q string, args ...interface{}) {
	t.Helper()
	if _, err := db.conn.Exec(q, args...); err != nil {
		t.Fatalf("%s: %v", q, err)
	}
}

// op1122Server is a store-less server over a fresh DB with one observer per
// case and the neighbours that place it.
func op1122Server(t testing.TB, cfg *Config) (*Server, *mux.Router) {
	t.Helper()
	db := setupTestDB(t)
	now := time.Now().UTC().Format(time.RFC3339)
	obs := func(id, name, iata string) {
		var ia interface{}
		if iata != "" {
			ia = iata
		}
		op1122Exec(t, db, "INSERT INTO observers (id, name, iata, last_seen, first_seen) VALUES (?, ?, ?, ?, ?)", id, name, ia, now, now)
	}
	node := func(pk, name string, lat, lon interface{}) {
		op1122Exec(t, db, "INSERT INTO nodes (public_key, name, role, last_seen, lat, lon) VALUES (?, ?, 'repeater', ?, ?, ?)", pk, name, now, lat, lon)
	}
	edge := func(a, b string, count int) {
		op1122Exec(t, db, "INSERT INTO neighbor_edges (node_a, node_b, count, last_seen) VALUES (?, ?, ?, ?)", a, b, count, now)
	}
	node(nb1122Aarhus, "Aarhus C repeater", 56.1572, 10.2107)
	node(nb1122Aarhus2, "Aarhus C repeater 2", 56.1550, 10.2050)
	node(nb1122Bugt, "Buoy in Aarhus Bugt", 56.1500, 10.3000)
	node(nb1122North, "North Sea rig", 56.0, 7.0)
	node(nb1122Odense, "Odense repeater", 55.3959, 10.3883)

	obs(op1122Inside, "Inside", "")
	edge(op1122Inside, nb1122Aarhus, 10)
	edge(nb1122Aarhus2, op1122Inside, 5)

	obs(op1122Sea, "Sea", "")
	edge(op1122Sea, nb1122Bugt, 3)

	obs(op1122Far, "Far", "")
	edge(op1122Far, nb1122North, 7)

	// Without hiding, Odense (the heavier edge) anchors the estimate and
	// Aarhus is dropped by the 30 km filter: 5000 Odense C. With Odense
	// hidden only Aarhus is left: 8000 Aarhus C, one neighbour.
	obs(op1122Hidden, "Hidden", "")
	edge(op1122Hidden, nb1122Aarhus, 1)
	edge(op1122Hidden, nb1122Odense, 100)

	obs(op1122Real, "Real", "")
	node(op1122Real, "Real", 55.6761, 12.5683)
	edge(op1122Real, nb1122Aarhus, 10)

	obs(op1122IATA, "IATA", "cph")
	edge(op1122IATA, nb1122Aarhus, 10)

	obs(op1122Lonely, "Lonely", "")

	// A node row at the 0/0 "no position" sentinel is no position.
	obs(op1122Zero, "Zero", "")
	node(op1122Zero, "Zero", 0.0, 0.0)
	edge(op1122Zero, nb1122Aarhus, 4)

	srv := NewServer(db, cfg, NewHub())
	router := mux.NewRouter()
	srv.RegisterRoutes(router)
	return srv, router
}

// op1122List fetches /api/observers bypassing the 30 s response cache (any
// query does) and returns the rows by id.
func op1122List(t *testing.T, router *mux.Router, path string) map[string]ObserverResp {
	t.Helper()
	w := httptest.NewRecorder()
	router.ServeHTTP(w, httptest.NewRequest("GET", path, nil))
	if w.Code != 200 {
		t.Fatalf("%s: %d %s", path, w.Code, w.Body.String())
	}
	var resp ObserverListResponse
	if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil {
		t.Fatal(err)
	}
	out := map[string]ObserverResp{}
	for _, o := range resp.Observers {
		out[o.ID] = o
	}
	return out
}

func op1122Detail(t *testing.T, router *mux.Router, id string) (ObserverResp, map[string]json.RawMessage) {
	t.Helper()
	w := httptest.NewRecorder()
	router.ServeHTTP(w, httptest.NewRequest("GET", "/api/observers/"+id, nil))
	if w.Code != 200 {
		t.Fatalf("detail %s: %d %s", id, w.Code, w.Body.String())
	}
	var o ObserverResp
	var raw map[string]json.RawMessage
	if err := json.Unmarshal(w.Body.Bytes(), &o); err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(w.Body.Bytes(), &raw); err != nil {
		t.Fatal(err)
	}
	return o, raw
}

func op1122AssertPlaced(t *testing.T, o ObserverResp, code, name string, neighbours int) {
	t.Helper()
	if o.PositionSource != PositionSourcePostnummer || o.ApproxPostnummer == nil ||
		o.ApproxPostnummer.Code != code || o.ApproxPostnummer.Name != name || o.ApproxNeighborCount != neighbours {
		t.Fatalf("%s: positionSource=%q postnummer=%+v neighbours=%d, want postnummer %s %s, %d",
			o.ID, o.PositionSource, o.ApproxPostnummer, o.ApproxNeighborCount, code, name, neighbours)
	}
	if o.ApproxLat == nil || o.ApproxLon == nil {
		t.Fatalf("%s: no approx point", o.ID)
	}
	idx := dagiTestIndex(t)
	got := idx.Lookup(*o.ApproxLat, *o.ApproxLon).Postnummer
	if got == nil || idx.layers[DagiPostnummer].features[idx.layers[DagiPostnummer].byCode[got.Code]].key != code {
		t.Errorf("%s: approx point (%v, %v) is in %+v, want %s", o.ID, *o.ApproxLat, *o.ApproxLon, got, code)
	}
	// The approximate point never poses as the observer's own position.
	if o.Lat != nil && o.Lat != 0.0 {
		t.Errorf("%s: lat = %v, want it left as the observer's own (none)", o.ID, o.Lat)
	}
}

func op1122AssertNotPlaced(t *testing.T, o ObserverResp) {
	t.Helper()
	if o.PositionSource != "" || o.ApproxPostnummer != nil || o.ApproxNeighborCount != 0 || o.ApproxLat != nil || o.ApproxLon != nil {
		t.Errorf("%s: placed: positionSource=%q postnummer=%+v neighbours=%d at (%v, %v)",
			o.ID, o.PositionSource, o.ApproxPostnummer, o.ApproxNeighborCount, o.ApproxLat, o.ApproxLon)
	}
}

func TestObserverPostnummerPlacement(t *testing.T) {
	srv, router := op1122Server(t, &Config{Port: 3000})
	srv.recomputeObserverPostnummer()
	rows := op1122List(t, router, "/api/observers?bypass=1")

	t.Run("inside a code", func(t *testing.T) {
		op1122AssertPlaced(t, rows[op1122Inside], "8000", "Aarhus C", 2)
	})
	t.Run("at sea, snapped", func(t *testing.T) {
		op1122AssertPlaced(t, rows[op1122Sea], "8000", "Aarhus C", 1)
	})
	t.Run("beyond the cap", func(t *testing.T) {
		op1122AssertNotPlaced(t, rows[op1122Far])
	})
	t.Run("no positioned neighbour", func(t *testing.T) {
		op1122AssertNotPlaced(t, rows[op1122Lonely])
	})
	t.Run("0/0 sentinel is no position", func(t *testing.T) {
		op1122AssertPlaced(t, rows[op1122Zero], "8000", "Aarhus C", 1)
	})
	t.Run("hidden neighbours count without a hiding config", func(t *testing.T) {
		op1122AssertPlaced(t, rows[op1122Hidden], "5000", "Odense C", 1)
	})
	t.Run("real position unchanged", func(t *testing.T) {
		o := rows[op1122Real]
		op1122AssertNotPlaced(t, o)
		if o.Lat != 55.6761 || o.Lon != 12.5683 {
			t.Errorf("real lat/lon = %v, %v", o.Lat, o.Lon)
		}
	})
	t.Run("IATA fix unchanged", func(t *testing.T) {
		op1122AssertNotPlaced(t, rows[op1122IATA])
	})
	t.Run("detail endpoint", func(t *testing.T) {
		o, raw := op1122Detail(t, router, op1122Inside)
		op1122AssertPlaced(t, o, "8000", "Aarhus C", 2)
		if string(raw["positionSource"]) != `"postnummer"` || string(raw["approxPostnummer"]) != `{"code":"8000","name":"Aarhus C"}` {
			t.Errorf("wire shape: positionSource=%s approxPostnummer=%s", raw["positionSource"], raw["approxPostnummer"])
		}
		for _, id := range []string{op1122Real, op1122IATA, op1122Far} {
			o, raw := op1122Detail(t, router, id)
			op1122AssertNotPlaced(t, o)
			for _, k := range []string{"positionSource", "approxPostnummer", "approxNeighborCount", "approxLat", "approxLon"} {
				if _, present := raw[k]; present {
					t.Errorf("%s: %s present", id, k)
				}
			}
		}
	})
	t.Run("default cached list", func(t *testing.T) {
		op1122AssertPlaced(t, op1122List(t, router, "/api/observers")[op1122Inside], "8000", "Aarhus C", 2)
	})
}

// A hidden neighbour shapes nothing: the estimate rests on the visible ones.
func TestObserverPostnummerHiddenNeighbour(t *testing.T) {
	for _, tc := range []struct {
		name string
		cfg  func() *Config
	}{
		{"node blacklist", func() *Config { c := &Config{Port: 3000}; c.SetNodeBlacklist([]string{nb1122Odense}); return c }},
		{"hidden name prefix", func() *Config { c := &Config{Port: 3000}; c.SetHiddenNamePrefixes([]string{"Odense"}); return c }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			srv, router := op1122Server(t, tc.cfg())
			srv.recomputeObserverPostnummer()
			op1122AssertPlaced(t, op1122List(t, router, "/api/observers?bypass=1")[op1122Hidden], "8000", "Aarhus C", 1)
		})
	}
}

// A visibility change after the snapshot was built withholds every
// placement until the next rebuild: a newly hidden neighbour never shapes a
// served estimate.
func TestObserverPostnummerVisibilityChange(t *testing.T) {
	cfg := &Config{Port: 3000}
	srv, router := op1122Server(t, cfg)
	srv.recomputeObserverPostnummer()
	op1122AssertPlaced(t, op1122List(t, router, "/api/observers?bypass=1")[op1122Hidden], "5000", "Odense C", 1)

	cfg.SetNodeBlacklist([]string{nb1122Odense})
	rows := op1122List(t, router, "/api/observers?bypass=1")
	op1122AssertNotPlaced(t, rows[op1122Hidden])
	op1122AssertNotPlaced(t, rows[op1122Inside])
	o, _ := op1122Detail(t, router, op1122Inside)
	op1122AssertNotPlaced(t, o)

	srv.recomputeObserverPostnummer()
	op1122AssertPlaced(t, op1122List(t, router, "/api/observers?bypass=1")[op1122Hidden], "8000", "Aarhus C", 1)

	cfg.SetHiddenNamePrefixes([]string{"Nobody"})
	op1122AssertNotPlaced(t, op1122List(t, router, "/api/observers?bypass=1")[op1122Inside])
}

func TestObserverPostnummerDisabled(t *testing.T) {
	srv, router := op1122Server(t, disabledEstimatedPositionsConfig())
	srv.recomputeObserverPostnummer()
	for id, o := range op1122List(t, router, "/api/observers?bypass=1") {
		if id == op1122Real {
			continue
		}
		op1122AssertNotPlaced(t, o)
	}
	o, _ := op1122Detail(t, router, op1122Inside)
	op1122AssertNotPlaced(t, o)
}

// Requests never compute: with no rebuild yet nothing is placed, and a
// change in the neighbour data shows only after the next rebuild.
func TestObserverPostnummerNotOnRequestPath(t *testing.T) {
	srv, router := op1122Server(t, &Config{Port: 3000})
	op1122AssertNotPlaced(t, op1122List(t, router, "/api/observers?bypass=1")[op1122Inside])
	o, _ := op1122Detail(t, router, op1122Inside)
	op1122AssertNotPlaced(t, o)

	srv.recomputeObserverPostnummer()
	op1122Exec(t, srv.db, "UPDATE nodes SET lat = 55.3959, lon = 10.3883 WHERE public_key IN (?, ?)", nb1122Aarhus, nb1122Aarhus2)
	op1122AssertPlaced(t, op1122List(t, router, "/api/observers?bypass=1")[op1122Inside], "8000", "Aarhus C", 2)
	srv.recomputeObserverPostnummer()
	op1122AssertPlaced(t, op1122List(t, router, "/api/observers?bypass=1")[op1122Inside], "5000", "Odense C", 2)
}

// The neighbour-graph recompute refreshes the placements when it rebuilds
// the graph, and only then.
func TestObserverPostnummerRefreshedOnGraphRebuild(t *testing.T) {
	srv, router := op1122Server(t, &Config{Port: 3000})
	srv.recomputeNeighborGraphCacheTick(false)
	op1122AssertNotPlaced(t, op1122List(t, router, "/api/observers?bypass=1")[op1122Inside])
	srv.recomputeNeighborGraphCacheTick(true)
	op1122AssertPlaced(t, op1122List(t, router, "/api/observers?bypass=1")[op1122Inside], "8000", "Aarhus C", 2)
}

// An observer that gains a real position, or an IATA fix, between two
// rebuilds is served as it is now, not as the snapshot saw it.
func TestObserverPostnummerRealPositionWins(t *testing.T) {
	srv, router := op1122Server(t, &Config{Port: 3000})
	srv.recomputeObserverPostnummer()
	op1122Exec(t, srv.db, "INSERT INTO nodes (public_key, name, role, lat, lon) VALUES (?, 'Inside', 'repeater', 56.2, 10.1)", op1122Inside)
	op1122Exec(t, srv.db, "UPDATE observers SET iata = 'AAR' WHERE id = ?", op1122Sea)
	rows := op1122List(t, router, "/api/observers?bypass=1")
	op1122AssertNotPlaced(t, rows[op1122Inside])
	op1122AssertNotPlaced(t, rows[op1122Sea])
	for _, id := range []string{op1122Inside, op1122Sea} {
		o, _ := op1122Detail(t, router, id)
		op1122AssertNotPlaced(t, o)
	}
}

// The snapshot itself holds only observers to place: none with a real
// position, an IATA fix or no estimate, and nothing at all when the feature
// is off. The serving path checks again (TestObserverPostnummerRealPositionWins).
func TestObserverPostnummerSnapshotContents(t *testing.T) {
	srv, _ := op1122Server(t, &Config{Port: 3000})
	snap, err := srv.computeObserverPostnummer()
	if err != nil {
		t.Fatal(err)
	}
	got := map[string]bool{}
	for id := range snap.byID {
		got[id] = true
	}
	want := map[string]bool{op1122Inside: true, op1122Sea: true, op1122Hidden: true, op1122Zero: true}
	if len(got) != len(want) {
		t.Fatalf("snapshot ids %v, want %v", got, want)
	}
	for id := range want {
		if !got[id] {
			t.Errorf("snapshot lacks %s", id)
		}
	}

	off, _ := op1122Server(t, disabledEstimatedPositionsConfig())
	if snap, err := off.computeObserverPostnummer(); err != nil || len(snap.byID) != 0 {
		t.Fatalf("disabled: %d placements, err %v", len(snap.byID), err)
	}
}

// A snapshot that exists is not served while the feature is off.
func TestObserverPostnummerDisabledServesNothing(t *testing.T) {
	srv, router := op1122Server(t, &Config{Port: 3000})
	srv.recomputeObserverPostnummer()
	srv.estimatedPositionsDisabled = true
	op1122AssertNotPlaced(t, op1122List(t, router, "/api/observers?bypass=1")[op1122Inside])
	o, _ := op1122Detail(t, router, op1122Inside)
	op1122AssertNotPlaced(t, o)
}

// An unknown IATA code is no fix: the observer is placed.
func TestObserverPostnummerUnknownIATA(t *testing.T) {
	srv, router := op1122Server(t, &Config{Port: 3000})
	op1122Exec(t, srv.db, "UPDATE observers SET iata = 'ZZ9' WHERE id = ?", op1122Inside)
	srv.recomputeObserverPostnummer()
	op1122AssertPlaced(t, op1122List(t, router, "/api/observers?bypass=1")[op1122Inside], "8000", "Aarhus C", 2)
}

// The rebuild cost at the scale the issue measured (about 25 unpositioned
// observers of 95), each with a few positioned neighbours.
func BenchmarkObserverPostnummerRecompute(b *testing.B) {
	db := setupTestDB(b)
	now := time.Now().UTC().Format(time.RFC3339)
	for i := 0; i < 95; i++ {
		id := fmt.Sprintf("c1220000000000000000000000000000000000000000000000000000000%05d", i)
		if _, err := db.conn.Exec("INSERT INTO observers (id, name, last_seen) VALUES (?, ?, ?)", id, id, now); err != nil {
			b.Fatal(err)
		}
		if i >= 25 {
			db.conn.Exec("INSERT INTO nodes (public_key, name, lat, lon) VALUES (?, ?, 55.7, 12.5)", id, id)
			continue
		}
		for j := 0; j < 4; j++ {
			nb := fmt.Sprintf("d1220000000000000000000000000000000000000000000000000000%03d%05d", j, i)
			db.conn.Exec("INSERT INTO nodes (public_key, name, lat, lon) VALUES (?, ?, ?, ?)", nb, nb, 55.4+0.01*float64(i), 10.3+0.01*float64(j))
			db.conn.Exec("INSERT INTO neighbor_edges (node_a, node_b, count) VALUES (?, ?, ?)", id, nb, 10+j)
		}
	}
	srv := NewServer(db, &Config{Port: 3000}, NewHub())
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		srv.recomputeObserverPostnummer()
	}
	if n := len(srv.observerPostnummer.Load().byID); n != 25 {
		b.Fatalf("placed %d observers, want 25", n)
	}
}

// Serving the list with placements costs one map lookup per observer:
// "none" is the list as before #1122 (no snapshot), "placed" with one.
func BenchmarkObserverPostnummerServe(b *testing.B) {
	for _, placed := range []bool{false, true} {
		name := "none"
		if placed {
			name = "placed"
		}
		b.Run(name, func(b *testing.B) {
			srv, _ := op1122Server(b, &Config{Port: 3000})
			if placed {
				srv.recomputeObserverPostnummer()
			}
			b.ResetTimer()
			for i := 0; i < b.N; i++ {
				if _, err := srv.buildObserversDefaultResponse(); err != nil {
					b.Fatal(err)
				}
			}
		})
	}
}
