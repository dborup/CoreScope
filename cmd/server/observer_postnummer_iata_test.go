package main

// #1122 M3 — owner decision 2026-12-05: an observer with no position of its
// own is placed at its nearest postnummer even when its IATA code has known
// coordinates. An IATA area is far too large to be a useful position. The
// chain is postnummer (inside, or the nearest within 10 km), then the IATA
// centroid as the very last resort, and only where an IATA centroid was
// served before (the wardriving observer coverage). /api/observers never
// served one and still does not.
//
// Town and kommune sit between the two in the owner's chain. With the DAGI
// data we have, a town is a postnummer name, and kommune covers the same
// land as postnummer, so under the 10 km rule neither places an observer
// that postnummer does not (measured in the plan on #1122).

import (
	"context"
	"encoding/json"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/mux"
)

const (
	op1122IATALonely = "a1220000000000000000000000000000000000000000000000000000000000a9"
	op1122IATAFar    = "a1220000000000000000000000000000000000000000000000000000000000aa"
	op1122IATAHidden = "a1220000000000000000000000000000000000000000000000000000000000ab"
)

// op1122ServerIATA is op1122Server plus three IATA-coded observers: one with
// no positioned neighbour, one whose estimate is beyond the 10 km cap, and
// one whose heavier neighbour (Odense) a hiding config can remove.
func op1122ServerIATA(t testing.TB, cfg *Config) (*Server, *mux.Router) {
	t.Helper()
	srv, router := op1122Server(t, cfg)
	now := time.Now().UTC().Format(time.RFC3339)
	for _, o := range []struct{ id, name, iata string }{
		{op1122IATALonely, "Lonely airport", "aal"},
		{op1122IATAFar, "Far airport", "cph"},
		{op1122IATAHidden, "Two-sided airport", "ode"},
	} {
		op1122Exec(t, srv.db, "INSERT INTO observers (id, name, iata, last_seen, first_seen) VALUES (?, ?, ?, ?, ?)", o.id, o.name, o.iata, now, now)
	}
	op1122Exec(t, srv.db, "INSERT INTO neighbor_edges (node_a, node_b, count, last_seen) VALUES (?, ?, 7, ?)", op1122IATAFar, nb1122North, now)
	op1122Exec(t, srv.db, "INSERT INTO neighbor_edges (node_a, node_b, count, last_seen) VALUES (?, ?, 1, ?)", op1122IATAHidden, nb1122Aarhus, now)
	op1122Exec(t, srv.db, "INSERT INTO neighbor_edges (node_a, node_b, count, last_seen) VALUES (?, ?, 100, ?)", op1122IATAHidden, nb1122Odense, now)
	return srv, router
}

// An IATA code with known coordinates no longer keeps an observer off the
// postnummer placement: list, detail and snapshot all place it, and its
// IATA code is still reported as its region.
func TestObserverPostnummerIATACodePlaced(t *testing.T) {
	srv, router := op1122ServerIATA(t, &Config{Port: 3000})
	srv.recomputeObserverPostnummer()

	if _, ok := srv.observerPostnummer.Load().byID[op1122IATA]; !ok {
		t.Fatalf("IATA-coded observer with positioned neighbours is not in the snapshot")
	}
	rows := op1122List(t, router, "/api/observers?bypass=1")
	op1122AssertPlaced(t, rows[op1122IATA], "8000", "Aarhus C", 1)
	op1122AssertPlaced(t, rows[op1122IATAHidden], "5000", "Odense C", 1)

	o, raw := op1122Detail(t, router, op1122IATA)
	op1122AssertPlaced(t, o, "8000", "Aarhus C", 1)
	if string(raw["positionSource"]) != `"postnummer"` || string(raw["approxPostnummer"]) != `{"code":"8000","name":"Aarhus C"}` {
		t.Errorf("wire shape: positionSource=%s approxPostnummer=%s", raw["positionSource"], raw["approxPostnummer"])
	}
	if string(raw["iata"]) != `"cph"` {
		t.Errorf("iata = %s, want the region code kept", raw["iata"])
	}
	op1122AssertPlaced(t, op1122List(t, router, "/api/observers")[op1122IATA], "8000", "Aarhus C", 1)
}

// When every placement step fails (no positioned neighbour, or an estimate
// beyond 10 km of every postnummer), /api/observers serves no position, as
// it never served an IATA centroid: putting an observer on an airport is
// the too-large position the owner rejected.
func TestObserverPostnummerIATAFallsThroughToNothing(t *testing.T) {
	srv, router := op1122ServerIATA(t, &Config{Port: 3000})
	srv.recomputeObserverPostnummer()
	rows := op1122List(t, router, "/api/observers?bypass=1")
	for _, id := range []string{op1122IATALonely, op1122IATAFar} {
		op1122AssertNotPlaced(t, rows[id])
		if rows[id].Lat != nil {
			t.Errorf("%s: lat = %v, want none (no IATA centroid here)", id, rows[id].Lat)
		}
		o, raw := op1122Detail(t, router, id)
		op1122AssertNotPlaced(t, o)
		for _, k := range []string{"positionSource", "approxPostnummer", "approxNeighborCount", "approxLat", "approxLon"} {
			if _, present := raw[k]; present {
				t.Errorf("%s: %s present", id, k)
			}
		}
	}
}

// An observer that gains a known IATA code between two rebuilds keeps its
// placement (the serve-side recheck no longer withdraws it for that).
func TestObserverPostnummerIATAGainedKeepsPlacement(t *testing.T) {
	srv, router := op1122Server(t, &Config{Port: 3000})
	srv.recomputeObserverPostnummer()
	op1122Exec(t, srv.db, "UPDATE observers SET iata = 'AAR' WHERE id = ?", op1122Sea)
	op1122AssertPlaced(t, op1122List(t, router, "/api/observers?bypass=1")[op1122Sea], "8000", "Aarhus C", 1)
	o, _ := op1122Detail(t, router, op1122Sea)
	op1122AssertPlaced(t, o, "8000", "Aarhus C", 1)
}

// Hiding still holds for IATA-coded observers: a hidden neighbour shapes
// nothing, and a hidden identity is never placed.
func TestObserverPostnummerIATAHiding(t *testing.T) {
	t.Run("hidden neighbour", func(t *testing.T) {
		cfg := &Config{Port: 3000}
		cfg.SetNodeBlacklist([]string{nb1122Odense})
		srv, router := op1122ServerIATA(t, cfg)
		srv.recomputeObserverPostnummer()
		op1122AssertPlaced(t, op1122List(t, router, "/api/observers?bypass=1")[op1122IATAHidden], "8000", "Aarhus C", 1)
	})
	t.Run("hidden identity", func(t *testing.T) {
		cfg := &Config{Port: 3000}
		cfg.SetHiddenNamePrefixes([]string{"Two-sided"})
		srv, router := op1122ServerIATA(t, cfg)
		srv.recomputeObserverPostnummer()
		if _, ok := srv.observerPostnummer.Load().byID[op1122IATAHidden]; ok {
			t.Errorf("hidden IATA-coded observer is in the snapshot")
		}
		rows := op1122List(t, router, "/api/observers?bypass=1")
		op1122AssertNotPlaced(t, rows[op1122IATAHidden])
		op1122AssertPlaced(t, rows[op1122IATA], "8000", "Aarhus C", 1)
	})
}

// estimatedPositions.enabled=false still gives no fields, IATA code or not.
func TestObserverPostnummerIATADisabled(t *testing.T) {
	srv, router := op1122ServerIATA(t, disabledEstimatedPositionsConfig())
	srv.recomputeObserverPostnummer()
	rows := op1122List(t, router, "/api/observers?bypass=1")
	for _, id := range []string{op1122IATA, op1122IATAHidden, op1122IATALonely, op1122IATAFar} {
		op1122AssertNotPlaced(t, rows[id])
		o, _ := op1122Detail(t, router, id)
		op1122AssertNotPlaced(t, o)
	}
}

// ── Wardriving observer coverage (#381): real → postnummer → IATA → none ──

// op1122Wardriving gives every listed observer one #wardriving observation.
func op1122Wardriving(t testing.TB, db *DB) {
	t.Helper()
	now := time.Now().UTC().Format(time.RFC3339)
	res, err := db.conn.Exec(`INSERT INTO transmissions (raw_hex, hash, first_seen, route_type, payload_type, channel_hash, decoded_json) VALUES ('aa', 'wd1122', ?, 1, 5, '#wardriving', '{"sender":"Carol","text":"Carol: MM:x"}')`, now)
	if err != nil {
		t.Fatal(err)
	}
	tx, _ := res.LastInsertId()
	op1122Exec(t, db, `INSERT INTO observations (transmission_id, observer_idx, snr, rssi, path_json, timestamp) SELECT ?, rowid, 1.0, -80.0, '[]', ? FROM observers`, tx, time.Now().Unix())
}

// op1122WardrivingRows fetches /api/analytics/wardriving and returns its
// observer rows, typed and raw, by observer name.
func op1122WardrivingRows(t *testing.T, router *mux.Router) (map[string]WardrivingObserverCoverage, map[string]map[string]json.RawMessage) {
	t.Helper()
	w := httptest.NewRecorder()
	router.ServeHTTP(w, httptest.NewRequest("GET", "/api/analytics/wardriving?window=24h", nil))
	if w.Code != 200 {
		t.Fatalf("wardriving: %d %s", w.Code, w.Body.String())
	}
	var resp struct {
		Observers []json.RawMessage `json:"observers"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil {
		t.Fatal(err)
	}
	typed := map[string]WardrivingObserverCoverage{}
	raw := map[string]map[string]json.RawMessage{}
	for _, r := range resp.Observers {
		var o WardrivingObserverCoverage
		var m map[string]json.RawMessage
		if err := json.Unmarshal(r, &o); err != nil {
			t.Fatal(err)
		}
		if err := json.Unmarshal(r, &m); err != nil {
			t.Fatal(err)
		}
		typed[o.ObserverName], raw[o.ObserverName] = o, m
	}
	return typed, raw
}

func op1122AssertWardrivingPlaced(t *testing.T, rows map[string]WardrivingObserverCoverage, raw map[string]map[string]json.RawMessage, name, code, pname string, neighbours int) {
	t.Helper()
	o, ok := rows[name]
	if !ok {
		t.Fatalf("%s: no wardriving row", name)
	}
	if o.PositionSource != PositionSourcePostnummer || o.ApproxPostnummer == nil || o.ApproxPostnummer.Code != code ||
		o.ApproxPostnummer.Name != pname || o.ApproxNeighborCount != neighbours {
		t.Errorf("%s: positionSource=%q postnummer=%+v neighbours=%d, want postnummer %s %s, %d",
			name, o.PositionSource, o.ApproxPostnummer, o.ApproxNeighborCount, code, pname, neighbours)
	}
	// No coordinates for an estimate: not the label point, not the IATA centroid.
	for _, k := range []string{"lat", "lon"} {
		if _, present := raw[name][k]; present {
			t.Errorf("%s: %s present (%s) on a postnummer row", name, k, raw[name][k])
		}
	}
}

func op1122AssertWardrivingSource(t *testing.T, rows map[string]WardrivingObserverCoverage, raw map[string]map[string]json.RawMessage, name string, want PositionSource) {
	t.Helper()
	o, ok := rows[name]
	if !ok {
		t.Fatalf("%s: no wardriving row", name)
	}
	if o.PositionSource != want || o.ApproxPostnummer != nil || o.ApproxNeighborCount != 0 {
		t.Errorf("%s: positionSource=%q postnummer=%+v neighbours=%d, want %q and no placement",
			name, o.PositionSource, o.ApproxPostnummer, o.ApproxNeighborCount, want)
	}
	for _, k := range []string{"approxPostnummer", "approxNeighborCount"} {
		if _, present := raw[name][k]; present {
			t.Errorf("%s: %s present", name, k)
		}
	}
	if (want == PositionSourceNone) != (o.Lat == nil) {
		t.Errorf("%s: lat = %v with positionSource %q", name, o.Lat, want)
	}
}

func TestWardrivingObserverPostnummerBeforeIATA(t *testing.T) {
	srv, router := op1122ServerIATA(t, &Config{Port: 3000})
	op1122Wardriving(t, srv.db)
	srv.recomputeObserverPostnummer()
	rows, raw := op1122WardrivingRows(t, router)

	op1122AssertWardrivingSource(t, rows, raw, "Real", PositionSourceReal)
	op1122AssertWardrivingPlaced(t, rows, raw, "IATA", "8000", "Aarhus C", 1)
	op1122AssertWardrivingPlaced(t, rows, raw, "Inside", "8000", "Aarhus C", 2)
	if rows["IATA"].IATA != "CPH" && rows["IATA"].IATA != "cph" {
		t.Errorf("IATA row lost its region code: %q", rows["IATA"].IATA)
	}
	// The IATA centroid only when everything else fails.
	op1122AssertWardrivingSource(t, rows, raw, "Lonely airport", PositionSourceIATA)
	op1122AssertWardrivingSource(t, rows, raw, "Far airport", PositionSourceIATA)
	if c := iataCoords["AAL"]; rows["Lonely airport"].Lat == nil || *rows["Lonely airport"].Lat != c.Lat {
		t.Errorf("Lonely airport lat = %v, want the AAL centroid %v", rows["Lonely airport"].Lat, c.Lat)
	}
	op1122AssertWardrivingSource(t, rows, raw, "Lonely", PositionSourceNone)
	op1122AssertWardrivingSource(t, rows, raw, "Far", PositionSourceNone)
}

// Disabled: no placement anywhere; IATA-coded rows fall back to the IATA
// centroid exactly as before #1122.
func TestWardrivingObserverPostnummerDisabled(t *testing.T) {
	srv, router := op1122ServerIATA(t, disabledEstimatedPositionsConfig())
	op1122Wardriving(t, srv.db)
	srv.recomputeObserverPostnummer()
	rows, raw := op1122WardrivingRows(t, router)
	op1122AssertWardrivingSource(t, rows, raw, "IATA", PositionSourceIATA)
	op1122AssertWardrivingSource(t, rows, raw, "Inside", PositionSourceNone)
}

// A hidden identity is never placed in wardriving either, and the 30 s
// cache is keyed on the visibility generation: a prefix change is served on
// the next request, not after the TTL.
func TestWardrivingObserverPostnummerHiddenAndCache(t *testing.T) {
	cfg := &Config{Port: 3000}
	srv, router := op1122ServerIATA(t, cfg)
	op1122Wardriving(t, srv.db)
	srv.recomputeObserverPostnummer()
	rows, raw := op1122WardrivingRows(t, router)
	op1122AssertWardrivingPlaced(t, rows, raw, "Two-sided airport", "5000", "Odense C", 1)

	// The next request is not served from the cache: the snapshot was built
	// under the old config, so every placement is withheld (fail closed)
	// and the IATA-coded rows fall back to their centroid.
	cfg.SetHiddenNamePrefixes([]string{"Two-sided"})
	rows, raw = op1122WardrivingRows(t, router)
	op1122AssertWardrivingSource(t, rows, raw, "Two-sided airport", PositionSourceIATA)
	op1122AssertWardrivingSource(t, rows, raw, "IATA", PositionSourceIATA)
	op1122AssertWardrivingSource(t, rows, raw, "Inside", PositionSourceNone)

	// After the rebuild the others are placed again; the hidden one never is.
	cfg.SetNodeBlacklist(nil) // a new generation, so the cache is not reused
	srv.recomputeObserverPostnummer()
	rows, raw = op1122WardrivingRows(t, router)
	op1122AssertWardrivingSource(t, rows, raw, "Two-sided airport", PositionSourceIATA)
	op1122AssertWardrivingPlaced(t, rows, raw, "IATA", "8000", "Aarhus C", 1)
}

// The wardriving pass reads the observer's identity live, not only through
// the snapshot: renaming an observer into an already configured hidden
// prefix after the rebuild leaves the visibility generation unchanged, yet
// the observer is withheld on the next request and falls back to its IATA
// centroid. The others keep their placement (#1167 review).
func TestWardrivingLiveIdentityRename1122(t *testing.T) {
	cfg := &Config{Port: 3000}
	cfg.SetHiddenNamePrefixes([]string{"Secret"})
	srv, router := op1122ServerIATA(t, cfg)
	op1122Wardriving(t, srv.db)
	srv.recomputeObserverPostnummer()
	op1122Exec(t, srv.db, "UPDATE observers SET name = 'Secret IATA' WHERE id = ?", op1122IATA)
	rows, raw := op1122WardrivingRows(t, router)
	op1122AssertWardrivingSource(t, rows, raw, "Secret IATA", PositionSourceIATA)
	op1122AssertWardrivingPlaced(t, rows, raw, "Inside", "8000", "Aarhus C", 2)
}

// The OpenAPI says what M3 does: an IATA code no longer excludes the
// placement, and wardriving names the postnummer source before IATA.
func TestObserverPostnummerIATAOpenAPI(t *testing.T) {
	list := componentSchemas()["Observer"].(*openAPISchema)
	d := list.Properties["positionSource"].Description
	if strings.Contains(d, "no IATA fix") || !strings.Contains(d, "IATA code does not prevent") {
		t.Errorf("Observer.positionSource description still excludes IATA observers: %q", d)
	}
	wd := routeDescriptions()["GET /api/analytics/wardriving"].Description
	if !strings.Contains(wd, `"real"/"postnummer"/"iata"/"none"`) {
		t.Errorf("wardriving description lacks the postnummer source: %q", wd)
	}
}

// The wardriving cache fill: GetWardrivingStats alone ("stats") and the
// #1122 M3 placement pass over its observer rows ("place", the added cost).
func BenchmarkWardrivingObserverPostnummer(b *testing.B) {
	srv, _ := op1122ServerIATA(b, &Config{Port: 3000})
	op1122Wardriving(b, srv.db)
	srv.recomputeObserverPostnummer()
	resp, err := srv.db.GetWardrivingStats("24h", "#wardriving")
	if err != nil {
		b.Fatal(err)
	}
	b.Run("stats", func(b *testing.B) {
		for i := 0; i < b.N; i++ {
			if _, err := srv.db.GetWardrivingStats("24h", "#wardriving"); err != nil {
				b.Fatal(err)
			}
		}
	})
	b.Run("place", func(b *testing.B) {
		rows := make([]WardrivingObserverCoverage, len(resp.Observers))
		for i := 0; i < b.N; i++ {
			copy(rows, resp.Observers)
			srv.applyWardrivingPostnummer(context.Background(), rows)
		}
		if rows[0].observerPubkey == "" {
			b.Fatal("no rows")
		}
	})
}
