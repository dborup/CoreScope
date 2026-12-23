package main

// #1221 M1: an observer whose position comes from its own adverts (a real
// node position, hasPosition) carries the postnummer that position is in,
// as `postnummer` ({code, name}), on GET /api/observers and the detail. The
// lookup is dagiIndex.gpsPostnummer (#1224 F1): the code the position is in,
// or within 250 m of Danish land the nearest, else none; it runs when the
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

// The layer's own answer for a WGS84 position: the code it is in (no snap).
func gp1221Want(t *testing.T, lat, lon float64) (DagiArea, bool) {
	t.Helper()
	idx := dagiTestIndex(t)
	if idx.layers[DagiPostnummer].find(lon/idx.quantum, lat/idx.quantum) < 0 {
		return DagiArea{}, false
	}
	area, _, _, ok := idx.postnummerPlacement(lat, lon, 0)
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
	gp1221Bay    = "c1221000000000000000000000000000000000000000000000000000000000c3" // Aarhus Bugt, ~5 km off the coast
	gp1221Zero   = "c1221000000000000000000000000000000000000000000000000000000000c4" // 0/0 sentinel
	gp1221Flens  = "c1221000000000000000000000000000000000000000000000000000000000c5" // Flensburg (DE), < 10 km from 6340 Kruså
	gp1221Hbg    = "c1221000000000000000000000000000000000000000000000000000000000c6" // Helsingborg (SE), < 10 km from 3000 Helsingør
	gp1221Malmo  = "c1221000000000000000000000000000000000000000000000000000000000c7" // Malmö (SE)
	gp1221Pier   = "c1221000000000000000000000000000000000000000000000000000000000c8" // Aarhus harbour, just off 8000
	gp1221Inside = "c1221000000000000000000000000000000000000000000000000000000000c9" // Aarhus C, inside 8000
)

// The #1224 F1 positions: lat, lon.
var (
	gp1221FlensAt  = [2]float64{54.7833, 9.4333}
	gp1221HbgAt    = [2]float64{56.0465, 12.6945}
	gp1221MalmoAt  = [2]float64{55.605, 13.004}
	gp1221PierAt   = [2]float64{56.1530, 10.2206}
	gp1221InsideAt = [2]float64{56.1572, 10.2107}
	gp1221BayAt    = [2]float64{56.15, 10.30}
)

// gp1221AddGPS adds an observer with its own node at lat/lon.
func gp1221AddGPS(t testing.TB, db *DB, id, name string, lat, lon float64) {
	t.Helper()
	now := time.Now().UTC().Format(time.RFC3339)
	op1122Exec(t, db, "INSERT INTO observers (id, name, last_seen, first_seen) VALUES (?, ?, ?, ?)", id, name, now, now)
	op1122Exec(t, db, "INSERT INTO nodes (public_key, name, role, last_seen, lat, lon) VALUES (?, ?, 'repeater', ?, ?, ?)", id, name, now, lat, lon)
}

// The rule itself, on the embedded asset (#1224 F1): inside a postnummer
// its code; outside every one, the nearest only within 250 m of Danish land
// (a pier); never a Danish code for a foreign position or one out at sea,
// although Flensburg and Helsingborg lie within the #1122 10 km cap.
func TestObserverGPSPostnummerRule(t *testing.T) {
	idx := dagiTestIndex(t)
	inPostnummer := func(p [2]float64) bool {
		return idx.layers[DagiPostnummer].find(p[1]/idx.quantum, p[0]/idx.quantum) >= 0
	}
	for _, c := range []struct {
		name string
		at   [2]float64
	}{{"Flensburg", gp1221FlensAt}, {"Helsingborg", gp1221HbgAt}, {"Malmö", gp1221MalmoAt}, {"Aarhus Bugt", gp1221BayAt}} {
		if inPostnummer(c.at) {
			t.Fatalf("%s is inside a postnummer; the case needs one outside", c.name)
		}
		if area, ok := idx.gpsPostnummer(c.at[0], c.at[1]); ok {
			t.Errorf("%s: gpsPostnummer = %+v, want none", c.name, area)
		}
	}
	// Precondition: Flensburg and Helsingborg are the bug, a snap under the
	// #1122 cap (so the 10 km rule, as a mutant, is caught here).
	for _, c := range []struct {
		name, code string
		at         [2]float64
	}{{"Flensburg", "6340", gp1221FlensAt}, {"Helsingborg", "3000", gp1221HbgAt}} {
		if area, _, _, ok := idx.postnummerPlacement(c.at[0], c.at[1], observerPostnummerCapKm); !ok || area.Code != c.code {
			t.Fatalf("%s under the 10 km cap: %+v %v, want %s", c.name, area, ok, c.code)
		}
	}

	if !inPostnummer(gp1221InsideAt) {
		t.Fatalf("Aarhus C point not inside a postnummer")
	}
	if area, ok := idx.gpsPostnummer(gp1221InsideAt[0], gp1221InsideAt[1]); !ok || area.Code != "8000" || area.Name != "Aarhus C" {
		t.Errorf("Aarhus C: %+v %v, want 8000 Aarhus C", area, ok)
	}

	// The pier: outside every postnummer, kommune and region, within 250 m
	// of the coast, so the nearest code.
	px, py := gp1221PierAt[1]/idx.quantum, gp1221PierAt[0]/idx.quantum
	if inPostnummer(gp1221PierAt) || idx.layers[DagiKommune].find(px, py) >= 0 || idx.layers[DagiRegion].find(px, py) >= 0 {
		t.Fatalf("the pier point is on land; the coast case needs one just off it")
	}
	if idx.layers[DagiKommune].nearest(gp1221PierAt[0], gp1221PierAt[1], px, py, 0.1, idx.quantum) < 0 {
		t.Fatalf("the pier point is over 100 m off the coast; the case needs one just off it")
	}
	if area, ok := idx.gpsPostnummer(gp1221PierAt[0], gp1221PierAt[1]); !ok || area.Code != "8000" {
		t.Errorf("pier: %+v %v, want 8000", area, ok)
	}

	for _, p := range [][2]float64{{0, 0}, {91, 10}} {
		if area, ok := idx.gpsPostnummer(p[0], p[1]); ok {
			t.Errorf("%v: %+v, want none", p, area)
		}
	}
}

// The 250 m strip (#1224 N6), on an open coast and on the land border:
// 200 m from land gets the nearest code, 350 m gets none, so a strip of
// 500 m, 1 km or 2 km fails here. On the land border the 200 m point is in
// Germany, south of the border at 9.1°E (Bylderup-Bov): foreign land, so
// it gets none either (#1504; before, it got the Danish code beside it).
func TestObserverGPSPostnummerStrip(t *testing.T) {
	idx := dagiTestIndex(t)
	land := &idx.layers[DagiKommune]
	near := func(p [2]float64, km float64) bool {
		x, y, _ := idx.units(p[0], p[1])
		return land.nearest(p[0], p[1], x, y, km, idx.quantum) >= 0
	}
	for _, c := range []struct {
		name     string
		in, out  [2]float64
		wantCode string
	}{
		{"west coast, Ulfborg", [2]float64{56.3, 8.2747}, [2]float64{56.3, 8.2705}, "6990"},
		{"land border, Bylderup-Bov", [2]float64{54.87018, 9.1}, [2]float64{54.8688, 9.1}, ""},
	} {
		for _, p := range [][2]float64{c.in, c.out} {
			x, y, _ := idx.units(p[0], p[1])
			if idx.layers[DagiPostnummer].find(x, y) >= 0 || land.find(x, y) >= 0 || idx.layers[DagiRegion].find(x, y) >= 0 {
				t.Fatalf("%s: %v is on land; the case needs one off it", c.name, p)
			}
		}
		if !near(c.in, 0.25) || near(c.in, 0.15) {
			t.Fatalf("%s: %v is not 150-250 m from land", c.name, c.in)
		}
		if near(c.out, 0.3) || !near(c.out, 0.45) {
			t.Fatalf("%s: %v is not 300-450 m from land", c.name, c.out)
		}
		if area, ok := idx.gpsPostnummer(c.in[0], c.in[1]); c.wantCode == "" && ok {
			t.Errorf("%s, 200 m on foreign land: %+v, want none", c.name, area)
		} else if c.wantCode != "" && (!ok || area.Code != c.wantCode) {
			t.Errorf("%s, 200 m: %+v %v, want %s", c.name, area, ok, c.wantCode)
		}
		if area, ok := idx.gpsPostnummer(c.out[0], c.out[1]); ok {
			t.Errorf("%s, 350 m: %+v, want none", c.name, area)
		}
	}
}

// Through the API: the foreign and offshore positions get no field (the
// cell stays "GPS"), the Danish ones theirs, on the list and the detail.
func TestObserverGPSPostnummerCap(t *testing.T) {
	srv, router := op1122Server(t, &Config{Port: 3000})
	gp1221AddGPS(t, srv.db, gp1221North, "North Sea", 56.0, 7.0)
	gp1221AddGPS(t, srv.db, gp1221Berlin, "Berlin", 52.52, 13.405)
	gp1221AddGPS(t, srv.db, gp1221Bay, "Bay", gp1221BayAt[0], gp1221BayAt[1])
	gp1221AddGPS(t, srv.db, gp1221Zero, "Zero", 0, 0)
	gp1221AddGPS(t, srv.db, gp1221Flens, "Flensburg", gp1221FlensAt[0], gp1221FlensAt[1])
	gp1221AddGPS(t, srv.db, gp1221Hbg, "Helsingborg", gp1221HbgAt[0], gp1221HbgAt[1])
	gp1221AddGPS(t, srv.db, gp1221Malmo, "Malmo", gp1221MalmoAt[0], gp1221MalmoAt[1])
	gp1221AddGPS(t, srv.db, gp1221Pier, "Pier", gp1221PierAt[0], gp1221PierAt[1])
	gp1221AddGPS(t, srv.db, gp1221Inside, "Inside", gp1221InsideAt[0], gp1221InsideAt[1])
	srv.recomputeObserverPostnummer()
	none := []string{gp1221North, gp1221Berlin, gp1221Bay, gp1221Flens, gp1221Hbg, gp1221Malmo}
	for _, path := range []string{"/api/observers", "/api/observers?bypass=1"} {
		rows := gp1221List(t, router, path)
		for _, id := range none {
			if !rows[id].HasPosition {
				t.Fatalf("%s: %s has no position", path, id)
			}
			gp1221AssertNone(t, path, rows[id])
		}
		gp1221AssertNone(t, path, rows[gp1221Zero])
		gp1221AssertArea(t, path, rows[gp1221Pier], "8000", "Aarhus C")
		gp1221AssertArea(t, path, rows[gp1221Inside], "8000", "Aarhus C")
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
	for _, id := range none {
		gp1221AssertNone(t, "detail", gp1221Detail(t, router, id))
	}
	gp1221AssertArea(t, "detail", gp1221Detail(t, router, gp1221Pier), "8000", "Aarhus C")
	gp1221AssertArea(t, "detail", gp1221Detail(t, router, gp1221Inside), "8000", "Aarhus C")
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

// The whole default build, with the lookup (DAGI on) and without (off): a
// fill of a server that has filled before, and (-cold) the first fill of a
// freshly seeded server, so nothing kept between fills can help it. Run
// -cold with a fixed -benchtime (such as 40x): every op seeds a server.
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
		b.Run(tc.name+"-cold", func(b *testing.B) {
			cfg := t1217Config()
			cfg.Dagi = tc.dagi
			for i := 0; i < b.N; i++ {
				b.StopTimer()
				srv := gp1221BenchServer(b, cfg, 100)
				b.StartTimer()
				if _, err := srv.buildObserversDefaultResponse(); err != nil {
					b.Fatal(err)
				}
			}
		})
	}
}

// One position at a time (#1224 F2): the costly ones are outside every
// postnummer, where the coast test and the placement search run.
func BenchmarkGPSPostnummerPosition(b *testing.B) {
	idx := dagiTestIndex(b)
	for _, c := range []struct {
		name string
		at   [2]float64
	}{
		{"inside", gp1221InsideAt},
		{"pier", gp1221PierAt},
		{"langelinie", [2]float64{55.6935, 12.6020}},
		{"bay", gp1221BayAt},
		{"kattegat", [2]float64{56.6, 11.6}},
		{"flensburg", gp1221FlensAt},
		{"malmo", gp1221MalmoAt},
	} {
		b.Run(c.name, func(b *testing.B) {
			for i := 0; i < b.N; i++ {
				idx.gpsPostnummer(c.at[0], c.at[1])
			}
		})
	}
}
