package main

// #1182 M1 — /api/observers and /api/observers/{id} carry hasPosition: true
// only when the observer's own node row holds a real position by the same
// rule the #1122 placement uses (observerHasRealPosition). The firmware
// default for `set lat`/`set lon` is 0, so a node that never had a position
// set reads 0,0 and must not count; the detail never returns lat/lon, so
// without hasPosition it cannot tell a real position from none.

import (
	"encoding/json"
	"math"
	"net/http/httptest"
	"testing"
	"time"
)

const (
	op1182Range   = "a1820000000000000000000000000000000000000000000000000000000000c1"
	op1182HalfNil = "a1820000000000000000000000000000000000000000000000000000000000c2"
	op1182South   = "a1820000000000000000000000000000000000000000000000000000000000c3"
)

// op1182Cases is every observer in op1122Server plus three more node rows,
// with the hasPosition each must get.
func op1182Cases(t *testing.T, srv *Server) map[string]bool {
	t.Helper()
	now := time.Now().UTC().Format(time.RFC3339)
	for _, c := range []struct {
		id       string
		lat, lon interface{}
	}{
		{op1182Range, 95.0, 10.0},      // out of range
		{op1182HalfNil, 55.6, nil},     // only lat set
		{op1182South, -33.8688, 151.2}, // real, negative latitude
	} {
		op1122Exec(t, srv.db, "INSERT INTO observers (id, name, last_seen, first_seen) VALUES (?, ?, ?, ?)", c.id, c.id[60:], now, now)
		op1122Exec(t, srv.db, "INSERT INTO nodes (public_key, name, role, last_seen, lat, lon) VALUES (?, 'n', 'repeater', ?, ?, ?)", c.id, now, c.lat, c.lon)
	}
	return map[string]bool{
		op1122Real:    true,  // 55.6761, 12.5683
		op1182South:   true,  // -33.8688, 151.2
		op1122Zero:    false, // 0,0: the firmware default, no position
		op1122Inside:  false, // no node row (null)
		op1122Lonely:  false, // no node row
		op1122IATA:    false, // an IATA code is a region, not a position
		op1182Range:   false, // lat 95
		op1182HalfNil: false, // lon null
		op1122Sea:     false,
		op1122Far:     false,
		op1122Hidden:  false,
	}
}

func TestObserverHasPositionListAndDetail(t *testing.T) {
	srv, router := op1122Server(t, &Config{Port: 3000})
	want := op1182Cases(t, srv)
	srv.recomputeObserverPostnummer()

	rows := op1122List(t, router, "/api/observers?bypass=1")
	for id, w := range want {
		o, ok := rows[id]
		if !ok {
			t.Fatalf("list: %s missing", id[60:])
		}
		if o.HasPosition != w {
			t.Errorf("list %s: hasPosition = %v, want %v (lat=%v lon=%v)", id[60:], o.HasPosition, w, o.Lat, o.Lon)
		}
		d, raw := op1122Detail(t, router, id)
		if _, ok := raw["hasPosition"]; !ok {
			t.Errorf("detail %s: no hasPosition key", id[60:])
		}
		if d.HasPosition != w {
			t.Errorf("detail %s: hasPosition = %v, want %v", id[60:], d.HasPosition, w)
		}
		// The detail still sends no coordinates.
		if d.Lat != nil || d.Lon != nil {
			t.Errorf("detail %s: lat/lon = %v/%v, want null", id[60:], d.Lat, d.Lon)
		}
		// GPS and an estimate never come together.
		if o.HasPosition && o.PositionSource != "" {
			t.Errorf("list %s: hasPosition and positionSource %q", id[60:], o.PositionSource)
		}
	}
	// The 0,0 row is still placed by its neighbours: no position of its own.
	op1122AssertPlaced(t, rows[op1122Zero], "8000", "Aarhus C", 1)
	// The key is always sent, also when false.
	w := httptest.NewRecorder()
	router.ServeHTTP(w, httptest.NewRequest("GET", "/api/observers?bypass=1", nil))
	var rawList struct {
		Observers []map[string]json.RawMessage `json:"observers"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &rawList); err != nil {
		t.Fatal(err)
	}
	for _, o := range rawList.Observers {
		if string(o["hasPosition"]) != "true" && string(o["hasPosition"]) != "false" {
			t.Errorf("list row %s: hasPosition = %q, want a JSON bool", o["id"], o["hasPosition"])
		}
	}
}

// The detail computes hasPosition also when the placement is off (its
// lookup used to run only inside the placement callback).
func TestObserverHasPositionPlacementOff(t *testing.T) {
	off := false
	srv, router := op1122Server(t, &Config{Port: 3000, EstimatedPositions: &EstimatedPositionsConfig{Enabled: &off, Observers: &off}})
	want := op1182Cases(t, srv)
	srv.recomputeObserverPostnummer()
	rows := op1122List(t, router, "/api/observers?bypass=1")
	for id, w := range want {
		if rows[id].HasPosition != w {
			t.Errorf("list %s: hasPosition = %v, want %v", id[60:], rows[id].HasPosition, w)
		}
		if d, _ := op1122Detail(t, router, id); d.HasPosition != w {
			t.Errorf("detail %s: hasPosition = %v, want %v", id[60:], d.HasPosition, w)
		}
		op1122AssertNotPlaced(t, rows[id])
	}
}

// The default list is served from the 30 s cache, refilled per visibility
// generation; hasPosition survives both.
func TestObserverHasPositionCachedList(t *testing.T) {
	cfg := &Config{Port: 3000}
	srv, router := op1122Server(t, cfg)
	srv.recomputeObserverPostnummer()
	check := func(stage string) {
		t.Helper()
		rows := op1122List(t, router, "/api/observers")
		if !rows[op1122Real].HasPosition {
			t.Errorf("%s: Real hasPosition = false, want true", stage)
		}
		if rows[op1122Zero].HasPosition {
			t.Errorf("%s: Zero (0,0) hasPosition = true, want false", stage)
		}
	}
	check("first fill")
	check("cached")
	cfg.SetNodeBlacklist([]string{nb1122Odense})
	check("new visibility generation")
	if fills := srv.observersCacheV2.fillCount.Load(); fills != 2 {
		t.Errorf("cache fills = %d, want 2", fills)
	}
}

// NaN and Inf cannot be stored by SQLite (NaN becomes NULL), so the rule
// itself is pinned for them.
func TestObserverHasRealPositionRule(t *testing.T) {
	for _, c := range []struct {
		lat, lon interface{}
		want     bool
	}{
		{55.6761, 12.5683, true},
		{-90.0, -180.0, true},
		{0.0, 0.0, false},
		{0.0, 12.5, true},
		{nil, nil, false},
		{55.6, nil, false},
		{math.NaN(), 12.5, false},
		{55.6, math.Inf(1), false},
		{90.0001, 10.0, false},
		{55.6, 180.5, false},
		{"55.6", "12.5", false}, // not a float64 from the scan: refused
	} {
		if got := observerHasRealPosition(c.lat, c.lon); got != c.want {
			t.Errorf("observerHasRealPosition(%v, %v) = %v, want %v", c.lat, c.lon, got, c.want)
		}
	}
}
