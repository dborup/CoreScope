package main

// #1221 M1: an observer whose position comes from its own adverts (a real
// node position, hasPosition) carries the postnummer that position is in,
// as `postnummer` ({code, name}), on GET /api/observers and the detail. The
// lookup is dagiIndex.placePostnummer under the #1122 cap; it runs when the
// cached default list is filled, and the detail reads that entry.
//
// These tests read the wire JSON (not ObserverResp's fields), so they also
// compile, and fail, on a tree without the field.

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http/httptest"
	"sort"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/mux"
)

// gp1221Row is the part of an observer row these tests read.
type gp1221Row struct {
	ID               string    `json:"id"`
	HasPosition      bool      `json:"hasPosition"`
	Postnummer       *DagiArea `json:"postnummer"`
	ApproxPostnummer *DagiArea `json:"approxPostnummer"`
	raw              map[string]json.RawMessage
}

func gp1221Decode(t testing.TB, body []byte) gp1221Row {
	t.Helper()
	var r gp1221Row
	if err := json.Unmarshal(body, &r); err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(body, &r.raw); err != nil {
		t.Fatal(err)
	}
	return r
}

// gp1221List is GET path's rows by id.
func gp1221List(t testing.TB, router *mux.Router, path string) map[string]gp1221Row {
	t.Helper()
	w := httptest.NewRecorder()
	router.ServeHTTP(w, httptest.NewRequest("GET", path, nil))
	if w.Code != 200 {
		t.Fatalf("%s: %d %s", path, w.Code, w.Body.String())
	}
	var resp struct {
		Observers []json.RawMessage `json:"observers"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil {
		t.Fatal(err)
	}
	out := map[string]gp1221Row{}
	for _, o := range resp.Observers {
		r := gp1221Decode(t, o)
		out[r.ID] = r
	}
	return out
}

func gp1221Detail(t testing.TB, router *mux.Router, id string) gp1221Row {
	t.Helper()
	w := httptest.NewRecorder()
	router.ServeHTTP(w, httptest.NewRequest("GET", "/api/observers/"+id, nil))
	if w.Code != 200 {
		t.Fatalf("detail %s: %d %s", id, w.Code, w.Body.String())
	}
	return gp1221Decode(t, w.Body.Bytes())
}

func gp1221AssertArea(t *testing.T, where string, r gp1221Row, code, name string) {
	t.Helper()
	if r.Postnummer == nil || r.Postnummer.Code != code || r.Postnummer.Name != name {
		t.Errorf("%s %s: postnummer = %+v (raw %s), want %s %s", where, r.ID, r.Postnummer, r.raw["postnummer"], code, name)
	}
}

func gp1221AssertNone(t *testing.T, where string, r gp1221Row) {
	t.Helper()
	if v, ok := r.raw["postnummer"]; ok {
		t.Errorf("%s %s: postnummer = %s, want the key absent", where, r.ID, v)
	}
}

// The layer's own answer for a WGS84 position, under the #1122 cap.
func gp1221Want(t *testing.T, lat, lon float64) (DagiArea, bool) {
	t.Helper()
	area, _, _, ok := dagiTestIndex(t).postnummerPlacement(lat, lon, observerPostnummerCapKm)
	return area, ok
}

// Every GPS observer of the #1217 seed gets the code and name the layer
// gives its own node position; the #1122 estimate and the observer with no
// node row get none. List (cached and uncached) and detail agree.
func TestObserverGPSPostnummerList(t *testing.T) {
	_, router := server1217(t, t1217Config())
	for _, path := range []string{"/api/observers", "/api/observers?bypass=1"} {
		rows := gp1221List(t, router, path)
		gp1221AssertArea(t, path, rows[ob1217Aarhus], "8000", "Aarhus C")
		for _, n := range seed1217Nodes {
			r, isObserver := rows[n.pk]
			if n.pk == strings.ToLower(ob1217Upper) {
				r, isObserver = rows[ob1217Upper], true
			}
			if !isObserver {
				continue
			}
			want, ok := gp1221Want(t, n.lat.(float64), n.lon.(float64))
			if !ok || !r.HasPosition {
				t.Fatalf("%s: seed observer %s not inside a postnummer (ok=%v hasPosition=%v)", path, n.name, ok, r.HasPosition)
			}
			gp1221AssertArea(t, path, r, want.Code, want.Name)
		}
		// #1122 estimate: approxPostnummer only, never the GPS field.
		approx := rows[ob1217Approx]
		if approx.ApproxPostnummer == nil || approx.ApproxPostnummer.Code != "8000" {
			t.Fatalf("%s: approx observer not placed: %+v", path, approx.ApproxPostnummer)
		}
		gp1221AssertNone(t, path, approx)
		gp1221AssertNone(t, path, rows[ob1217NoRow])
	}

	gp1221AssertArea(t, "detail", gp1221Detail(t, router, ob1217Aarhus), "8000", "Aarhus C")
	// Stored upper-case: the detail finds it in the cached entry anyway.
	gp1221AssertArea(t, "detail", gp1221Detail(t, router, ob1217Upper), "7600", "Struer")
	gp1221AssertNone(t, "detail", gp1221Detail(t, router, ob1217Approx))
	gp1221AssertNone(t, "detail", gp1221Detail(t, router, ob1217NoRow))
}

const (
	gp1221North  = "c1221000000000000000000000000000000000000000000000000000000000c1" // North Sea, ~110 km off Jutland
	gp1221Berlin = "c1221000000000000000000000000000000000000000000000000000000000c2"
	gp1221Bay    = "c1221000000000000000000000000000000000000000000000000000000000c3" // Aarhus Bugt, within the cap
	gp1221Zero   = "c1221000000000000000000000000000000000000000000000000000000000c4" // 0/0 sentinel
)

// gp1221AddGPS adds an observer with its own node at lat/lon.
func gp1221AddGPS(t testing.TB, db *DB, id, name string, lat, lon float64) {
	t.Helper()
	now := time.Now().UTC().Format(time.RFC3339)
	op1122Exec(t, db, "INSERT INTO observers (id, name, last_seen, first_seen) VALUES (?, ?, ?, ?)", id, name, now, now)
	op1122Exec(t, db, "INSERT INTO nodes (public_key, name, role, last_seen, lat, lon) VALUES (?, ?, 'repeater', ?, ?, ?)", id, name, now, lat, lon)
}

// Outside every postnummer and beyond the cap (outside Denmark): no field.
// Within the cap (a GPS position in the bay) it is the nearest code, as for
// a #1122 estimate.
func TestObserverGPSPostnummerCap(t *testing.T) {
	srv, router := op1122Server(t, &Config{Port: 3000})
	gp1221AddGPS(t, srv.db, gp1221North, "North Sea", 56.0, 7.0)
	gp1221AddGPS(t, srv.db, gp1221Berlin, "Berlin", 52.52, 13.405)
	gp1221AddGPS(t, srv.db, gp1221Bay, "Bay", 56.15, 10.30)
	gp1221AddGPS(t, srv.db, gp1221Zero, "Zero", 0, 0)
	if idx := dagiTestIndex(t); idx.layers[DagiPostnummer].find(10.30/idx.quantum, 56.15/idx.quantum) >= 0 {
		t.Fatalf("the bay position is inside a postnummer; the cap case needs one outside")
	}
	srv.recomputeObserverPostnummer()
	for _, path := range []string{"/api/observers", "/api/observers?bypass=1"} {
		rows := gp1221List(t, router, path)
		for _, id := range []string{gp1221North, gp1221Berlin} {
			if !rows[id].HasPosition {
				t.Fatalf("%s: %s has no position", path, id)
			}
			gp1221AssertNone(t, path, rows[id])
		}
		gp1221AssertNone(t, path, rows[gp1221Zero])
		gp1221AssertArea(t, path, rows[gp1221Bay], "8000", "Aarhus C")
		// op1122Real (Copenhagen, own node) is a GPS observer too.
		want, _ := gp1221Want(t, 55.6761, 12.5683)
		gp1221AssertArea(t, path, rows[op1122Real], want.Code, want.Name)
		// The #1122 estimates keep their own fields and get no GPS one.
		for _, id := range []string{op1122Inside, op1122Sea, op1122IATA} {
			if rows[id].ApproxPostnummer == nil {
				t.Errorf("%s: %s lost its estimate", path, id)
			}
			gp1221AssertNone(t, path, rows[id])
		}
	}
	gp1221AssertNone(t, "detail", gp1221Detail(t, router, gp1221North))
	gp1221AssertArea(t, "detail", gp1221Detail(t, router, gp1221Bay), "8000", "Aarhus C")
}

// A hidden observer (its key blacklisted as a node, or an observer or node
// name with a hidden-name prefix) gets no field, on the list and the detail;
// the others keep theirs.
func TestObserverGPSPostnummerHidden(t *testing.T) {
	hide := func() *Config {
		c := t1217Config()
		c.SetHiddenNamePrefixes([]string{"🚫"})
		return c
	}
	for _, tc := range []struct {
		name  string
		cfg   func() *Config
		setup func(t *testing.T, db *DB)
	}{
		{name: "observer key in nodeBlacklist", cfg: func() *Config {
			c := t1217Config()
			c.SetNodeBlacklist([]string{ob1217Aarhus})
			return c
		}},
		{name: "observer name with a hidden prefix", cfg: hide, setup: func(t *testing.T, db *DB) {
			op1122Exec(t, db, "UPDATE observers SET name = '🚫 Aarhus' WHERE id = ?", ob1217Aarhus)
		}},
		{name: "node name with a hidden prefix", cfg: hide, setup: func(t *testing.T, db *DB) {
			op1122Exec(t, db, "UPDATE nodes SET name = '🚫 Aarhus obs' WHERE public_key = ?", ob1217Aarhus)
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			srv, router := server1217(t, tc.cfg())
			if tc.setup != nil {
				tc.setup(t, srv.db)
			}
			for _, path := range []string{"/api/observers", "/api/observers?bypass=1"} {
				rows := gp1221List(t, router, path)
				gp1221AssertNone(t, path, rows[ob1217Aarhus])
				gp1221AssertArea(t, path, rows[ob1217Randers], "8900", "Randers C")
			}
			gp1221AssertNone(t, "detail", gp1221Detail(t, router, ob1217Aarhus))
		})
	}
}

// DAGI off: no field anywhere, while hasPosition is unchanged.
func TestObserverGPSPostnummerDagiOff(t *testing.T) {
	off := false
	cfg := t1217Config()
	cfg.Dagi = &DagiConfig{Enabled: &off}
	_, router := server1217(t, cfg)
	rows := gp1221List(t, router, "/api/observers")
	if !rows[ob1217Aarhus].HasPosition {
		t.Fatalf("Aarhus observer lost hasPosition")
	}
	for id, r := range rows {
		gp1221AssertNone(t, "list "+id, r)
	}
	gp1221AssertNone(t, "detail", gp1221Detail(t, router, ob1217Aarhus))
}

// Parity with the node list: a GPS observer is in /api/observers?postnr=c
// and its node in /api/nodes?postnr=c exactly when its postnummer is c.
func TestObserverGPSPostnummerParityWithNodes(t *testing.T) {
	_, router := server1217(t, t1217Config())
	rows := gp1221List(t, router, "/api/observers")
	codes := map[string]bool{"8000": true, "7500": true, "9999": true}
	for _, r := range rows {
		if r.Postnummer != nil {
			codes[r.Postnummer.Code] = true
		}
	}
	if len(codes) < 5 {
		t.Fatalf("only %d codes to check: %v", len(codes), codes)
	}
	for code := range codes {
		var page dagiNodesPage
		dagiGetJSON(t, router, "/api/nodes?limit=1000&postnr="+code, &page)
		nodeSet := map[string]bool{}
		for _, k := range page.keys() {
			nodeSet[k] = true
		}
		scoped := gp1221List(t, router, "/api/observers?postnr="+code)
		for id, r := range rows {
			isCode := r.Postnummer != nil && r.Postnummer.Code == code
			_, inScoped := scoped[id]
			if isCode != inScoped || isCode != nodeSet[strings.ToLower(id)] {
				t.Errorf("postnr=%s: %s postnummer %+v, in observers?postnr %v, in nodes?postnr %v",
					code, id, r.Postnummer, inScoped, nodeSet[strings.ToLower(id)])
			}
			if inScoped {
				gp1221AssertArea(t, "scoped", scoped[id], code, r.Postnummer.Name)
			}
		}
	}
}

// Computed on the cache fill only: scoped requests and the detail read the
// filled entry, with no second fill.
func TestObserverGPSPostnummerOnCacheFill(t *testing.T) {
	srv, router := server1217(t, t1217Config())
	gp1221AssertArea(t, "default", gp1221List(t, router, "/api/observers")[ob1217Aarhus], "8000", "Aarhus C")
	gp1221AssertArea(t, "scoped", gp1221List(t, router, "/api/observers?postnr=8000")[ob1217Aarhus], "8000", "Aarhus C")
	gp1221AssertArea(t, "detail", gp1221Detail(t, router, ob1217Aarhus), "8000", "Aarhus C")
	if fills := srv.observersCacheV2.fillCount.Load(); fills != 1 {
		t.Errorf("cache fills = %d, want 1", fills)
	}
	// The detail of a GPS observer on a cold cache fills it once.
	srv2, router2 := server1217(t, t1217Config())
	gp1221AssertArea(t, "cold detail", gp1221Detail(t, router2, ob1217Aarhus), "8000", "Aarhus C")
	gp1221Detail(t, router2, ob1217Randers)
	if fills := srv2.observersCacheV2.fillCount.Load(); fills != 1 {
		t.Errorf("cold detail: cache fills = %d, want 1", fills)
	}
	// A detail of an observer without a position never fills it.
	srv3, router3 := server1217(t, t1217Config())
	gp1221Detail(t, router3, ob1217Approx)
	if fills := srv3.observersCacheV2.fillCount.Load(); fills != 0 {
		t.Errorf("non-GPS detail: cache fills = %d, want 0", fills)
	}
}

// Both observer schemas document the field.
func TestObserverGPSPostnummerOpenAPI(t *testing.T) {
	schemas := componentSchemas()
	var missing []string
	for _, name := range []string{"Observer", "ObserverDetail"} {
		s, ok := schemas[name].(*openAPISchema)
		if !ok || s.Properties["postnummer"] == nil {
			missing = append(missing, name)
		}
	}
	sort.Strings(missing)
	if len(missing) > 0 {
		t.Errorf("schemas without postnummer: %v", missing)
	}
}

// A failed visibility lookup serves no field (fail closed): it cannot tell
// whether the observer renamed itself into a hidden prefix. The name query
// is made to fail only for the GPS lookup's key set, after the node
// positions were read.
func TestObserverGPSPostnummerVisibilityFailsClosed(t *testing.T) {
	cfg := t1217Config()
	cfg.SetHiddenNamePrefixes([]string{"🚫"})
	srv, router := server1217(t, cfg)
	broke := false
	srv.db.identityNamesQueryHook = func(keys []string) {
		for _, k := range keys {
			if k == ob1217Aarhus && !broke {
				broke = true
				op1122Exec(t, srv.db, "ALTER TABLE nodes RENAME TO nodes_gone_1221")
			}
		}
	}
	rows := gp1221List(t, router, "/api/observers?bypass=1")
	if !broke {
		t.Fatalf("the GPS lookup never queried names")
	}
	op1122Exec(t, srv.db, "ALTER TABLE nodes_gone_1221 RENAME TO nodes")
	if !rows[ob1217Aarhus].HasPosition {
		t.Fatalf("Aarhus observer has no position")
	}
	for id, r := range rows {
		gp1221AssertNone(t, "list "+id, r)
	}
	// With the lookup working again the field is back.
	srv.db.identityNamesQueryHook = nil
	gp1221AssertArea(t, "after", gp1221List(t, router, "/api/observers?bypass=1")[ob1217Aarhus], "8000", "Aarhus C")
}

// gp1221BenchServer is the #1217 seed plus n GPS observers spread over a
// grid across Denmark (a few at sea, so the capped search runs too).
func gp1221BenchServer(b *testing.B, cfg *Config, n int) *Server {
	b.Helper()
	srv, _ := server1217(b, cfg)
	for i := 0; i < n; i++ {
		lat := 54.8 + 2.7*float64(i%10)/9
		lon := 8.2 + 4.4*float64(i/10%10)/9
		gp1221AddGPS(b, srv.db, fmt.Sprintf("d1221%059x", i), fmt.Sprintf("Bench %d", i), lat, lon)
	}
	return srv
}

// The lookup alone, for 100 GPS observers: what one cache fill adds.
func BenchmarkObserverGPSPostnummer(b *testing.B) {
	srv := gp1221BenchServer(b, t1217Config(), 100)
	observers, err := srv.db.GetListedObservers(srv.cfg.IsObserverBlacklisted)
	if err != nil {
		b.Fatal(err)
	}
	ptrs := make([]*Observer, len(observers))
	ids := make([]string, len(observers))
	for i := range observers {
		ptrs[i], ids[i] = &observers[i], observers[i].ID
	}
	locs := srv.db.GetNodeLocationsByKeys(ids)
	own := func(o *Observer) (float64, float64, bool) {
		loc := locs[strings.ToLower(o.ID)]
		if loc == nil || !observerHasRealPosition(loc["lat"], loc["lon"]) {
			return 0, 0, false
		}
		return loc["lat"].(float64), loc["lon"].(float64), true
	}
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		if len(srv.observerGPSPostnummer(context.Background(), ptrs, own)) == 0 {
			b.Fatal("nothing placed")
		}
	}
}

// The whole default build, with the lookup (DAGI on) and without (off).
func BenchmarkObserversDefaultBuild1221(b *testing.B) {
	off := false
	for _, tc := range []struct {
		name string
		dagi *DagiConfig
	}{{"dagi-on", nil}, {"dagi-off", &DagiConfig{Enabled: &off}}} {
		b.Run(tc.name, func(b *testing.B) {
			cfg := t1217Config()
			cfg.Dagi = tc.dagi
			srv := gp1221BenchServer(b, cfg, 100)
			b.ResetTimer()
			for i := 0; i < b.N; i++ {
				if _, err := srv.buildObserversDefaultResponse(); err != nil {
					b.Fatal(err)
				}
			}
		})
	}
}
