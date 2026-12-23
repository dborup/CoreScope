package main

// #740 M1 (place names): GET /api/nodes/{pk} carries the node's postnummer
// and kommune as `place` ({postnummer: {code, name}, kommune: {code,
// name}}), read from the per-node DAGI membership cache that is already
// built (dagi_membership.go). There is no new data and no lookup on the
// request; no list endpoint gets the field.
//
// No place for: no position, 0/0, NaN, a position in no kommune polygon
// (abroad, at sea, or just off the coast; see below), dagi.enabled false,
// a coarse position (at most one decimal in both lat and lon), a position
// only estimated from neighbours, and a cache that is not built yet (the
// answer neither waits nor fails).
//
// A position in no kommune polygon has no place, also one within 0.5 km
// of a kommune (a harbour, a pier) that dagi.IsForeign does not call
// foreign: the place only names areas whose ?postnr=/?kommune= filter
// lists the node (the membership sets need a kommune, memberKey).
//
// The endpoint tests read the wire JSON; TestNodePlace740SnapshotRule and
// the benchmarks call NodePlace and coarsePosition, so on a tree without
// the field this file does not compile (red either way).

import (
	"encoding/json"
	"fmt"
	"math"
	"net/http/httptest"
	"sort"
	"testing"
	"time"

	"github.com/gorilla/mux"
)

// The nodes this file adds to the DAGI seed (dagi_api_test.go). Their
// places are checked against the lookup in TestNodePlace740Seed, so a
// failure below is about the endpoint, not the seed.
var np740Nodes = []struct {
	pk, name string
	lat, lon interface{}
}{
	{pkDagi("d"), "Silkeborg", 56.1697, 9.5451},              // 8600 Silkeborg, 0740 Silkeborg
	{pkDagi("e"), "Malmo", 55.6050, 13.0038},                 // abroad (Sweden)
	{pkDagi("f"), "Sea west of Hvide Sande", 56.0045, 8.045}, // ~5 km at sea
	{pkDagi("0"), "Coarse", 56.2, 10.2},                      // in 0751 Aarhus, but one decimal in both
	{np740Coast, "Skagen harbour", 57.7118, 10.58},           // in no kommune polygon, but within 250 m of one
}

// np740Coast lies off the simplified coast at Skagen: in no kommune
// polygon, yet within dagiCoastKm of one and not on foreign land, so
// locate gives it the nearest kommune (#1504): it is in that kommune's
// filter and has that place.
const np740Coast = "3333333333333333333333333333333333333333333333333333333333333334"

// np740HalfCoarse has one decimal in lat only: a normal label.
var np740HalfCoarse = struct {
	pk       string
	lat, lon float64
}{"1111111111111111111111111111111111111111111111111111111111111112", 56.2, 10.2108}

// np740Ghost has no position of its own, only a neighbour estimate (from
// Aarhus C, pkDagi("1")).
const np740Ghost = "2222222222222222222222222222222222222222222222222222222222222223"

func np740Seed(now time.Time) func(*testing.T, *DB) {
	return func(t *testing.T, db *DB) {
		t.Helper()
		seedDagiRows(t, db, now)
		ins := func(pk, name string, lat, lon interface{}) {
			if _, err := db.conn.Exec(`INSERT INTO nodes (public_key, name, role, lat, lon, last_seen, first_seen) VALUES (?, ?, 'repeater', ?, ?, ?, '2026-01-01T00:00:00Z')`,
				pk, name, lat, lon, now.Add(-time.Hour).Format(time.RFC3339)); err != nil {
				t.Fatal(err)
			}
		}
		for _, n := range np740Nodes {
			ins(n.pk, n.name, n.lat, n.lon)
		}
		ins(np740HalfCoarse.pk, "Half coarse", np740HalfCoarse.lat, np740HalfCoarse.lon)
		ins(np740Ghost, "Estimated only", nil, nil)
	}
}

// np740Server is a DAGI seed server with the membership cache built (as
// warmDagi does at startup) unless cold.
func np740Server(t *testing.T, cfg *Config, now time.Time, cold bool) (*Server, *mux.Router) {
	t.Helper()
	srv, router := newDagiServerSeeded(t, cfg, "memory", np740Seed(now))
	// After the load (the store wants a graph for edges at load time); the
	// estimate reads the table on each request.
	if _, err := srv.db.conn.Exec(`INSERT INTO neighbor_edges(node_a, node_b, count) VALUES (?, ?, 10)`, pkDagi("1"), np740Ghost); err != nil {
		t.Fatal(err)
	}
	if !cold {
		srv.store.warmDagi()
	}
	return srv, router
}

// np740Detail is the wire `node` object of GET /api/nodes/{pk}.
func np740Detail(t testing.TB, router *mux.Router, pk string) map[string]json.RawMessage {
	t.Helper()
	w := httptest.NewRecorder()
	router.ServeHTTP(w, httptest.NewRequest("GET", "/api/nodes/"+pk, nil))
	if w.Code != 200 {
		t.Fatalf("detail %s: %d %s", pk, w.Code, w.Body.String())
	}
	var resp struct {
		Node map[string]json.RawMessage `json:"node"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil {
		t.Fatal(err)
	}
	return resp.Node
}

type np740Place struct {
	Postnummer *DagiArea `json:"postnummer"`
	Kommune    *DagiArea `json:"kommune"`
}

func np740PlaceOf(t *testing.T, node map[string]json.RawMessage) *np740Place {
	t.Helper()
	raw, ok := node["place"]
	if !ok {
		return nil
	}
	var p np740Place
	if err := json.Unmarshal(raw, &p); err != nil {
		t.Fatalf("place %s: %v", raw, err)
	}
	return &p
}

// The seed is what the comments say, by the lookup and the foreign rule.
func TestNodePlace740Seed(t *testing.T) {
	idx := dagiTestIndex(t)
	for _, c := range []struct {
		lat, lon       float64
		kommune, postn string
		foreign        bool
	}{
		{56.1697, 9.5451, "0740", "8600", false},
		{55.6050, 13.0038, "", "", true},
		{56.0045, 8.045, "", "", true},
		{56.2, 10.2, "0751", "", false},
		{np740HalfCoarse.lat, np740HalfCoarse.lon, "0751", "", false},
		{57.7118, 10.58, "0813", "9990", false}, // the coast rule (#1504)
	} {
		p := idx.Lookup(c.lat, c.lon)
		got := dagiCodesOf(p)
		if got.kommune != c.kommune || (c.postn != "" && got.postnummer != c.postn) {
			t.Errorf("%v,%v: %+v, want kommune %q postnummer %q", c.lat, c.lon, got, c.kommune, c.postn)
		}
		if c.kommune != "" && p.Postnummer == nil {
			t.Errorf("%v,%v: no postnummer", c.lat, c.lon)
		}
		if f, decided := idx.isForeign(c.lat, c.lon); !decided || f != c.foreign {
			t.Errorf("%v,%v: isForeign %v (decided %v), want %v", c.lat, c.lon, f, decided, c.foreign)
		}
	}
}

func TestNodePlace740Detail(t *testing.T) {
	now := time.Now().UTC()
	srv, router := np740Server(t, dagiSeedConfig(), now, false)

	want := map[string]*np740Place{
		pkDagi("1"): {&DagiArea{"8000", "Aarhus C"}, &DagiArea{"0751", "Aarhus"}},
		pkDagi("d"): {&DagiArea{"8600", "Silkeborg"}, &DagiArea{"0740", "Silkeborg"}},
		// A street postcode's group: the filter key and the group's name.
		pkDagi("3"): {&DagiArea{"1050", "København K"}, &DagiArea{"0101", "København"}},
		pkDagi("4"): {&DagiArea{"1800", "Frederiksberg C"}, &DagiArea{"0147", "Frederiksberg"}},
		// Off the simplified coast but within 250 m (#1504): the nearest
		// kommune, in its filter, so it has that place.
		np740Coast:  {&DagiArea{"9990", "Skagen"}, &DagiArea{"0813", "Frederikshavn"}},
		pkDagi("e"): nil, // Malmö
		pkDagi("f"): nil, // 5 km at sea
		pkDagi("6"): nil, // far at sea
		pkDagi("c"): nil, // Flensburg
		pkDagi("8"): nil, // no position
		pkDagi("9"): nil, // 0/0
		pkDagi("0"): nil, // coarse
		np740Ghost:  nil, // estimated only
	}
	for pk, w := range want {
		got := np740PlaceOf(t, np740Detail(t, router, pk))
		if w == nil {
			if got != nil {
				t.Errorf("%s: place %+v, want none", pk[:2], got)
			}
			continue
		}
		if got == nil || got.Kommune == nil || got.Postnummer == nil || *got.Kommune != *w.Kommune || *got.Postnummer != *w.Postnummer {
			t.Errorf("%s: place %+v, want %+v / %+v", pk[:2], got, w.Postnummer, w.Kommune)
		}
	}
	// One decimal in lat only is not coarse: a normal label.
	if got := np740PlaceOf(t, np740Detail(t, router, np740HalfCoarse.pk)); got == nil || got.Kommune == nil || got.Kommune.Code != "0751" {
		t.Errorf("half-coarse: place %+v, want kommune 0751", got)
	}
	// The ghost really has an estimate: the place ignores it.
	if _, ok := np740Detail(t, router, np740Ghost)["estimated_lat"]; !ok {
		t.Error("precondition: the estimated-only node has no estimate")
	}

	// Every place names areas whose filter lists the node: the postnummer
	// link opens a list with the node in it, and ?kommune= and the area
	// counts agree with the page.
	snap := srv.store.dagiPtr.Load().Snapshot()
	placed := 0
	for pk := range snap.nodes {
		got := np740PlaceOf(t, np740Detail(t, router, pk))
		if got == nil {
			continue
		}
		placed++
		if got.Kommune == nil || !snap.Contains(DagiKommune, got.Kommune.Code, pk) {
			t.Errorf("%s: kommune %+v does not list the node", pk[:2], got.Kommune)
		}
		if got.Postnummer != nil && !snap.Contains(DagiPostnummer, got.Postnummer.Code, pk) {
			t.Errorf("%s: postnummer %+v does not list the node", pk[:2], got.Postnummer)
		}
	}
	if placed < 5 {
		t.Errorf("only %d placed nodes checked against the filter", placed)
	}
}

// dagi.enabled false: no place, even with a cache built before the switch.
func TestNodePlace740DagiOff(t *testing.T) {
	now := time.Now().UTC()
	srv, router := np740Server(t, dagiSeedConfig(), now, false)
	if np740PlaceOf(t, np740Detail(t, router, pkDagi("1"))) == nil {
		t.Fatal("precondition: no place with DAGI on")
	}
	off := false
	srv.cfg.Dagi = &DagiConfig{Enabled: &off}
	srv.store.config = srv.cfg
	if p := np740PlaceOf(t, np740Detail(t, router, pkDagi("1"))); p != nil {
		t.Errorf("DAGI off: place %+v", p)
	}
	_, router2 := np740Server(t, dagiOff(), now, false)
	if p := np740PlaceOf(t, np740Detail(t, router2, pkDagi("1"))); p != nil {
		t.Errorf("DAGI off from the start: place %+v", p)
	}
}

// Right after a start the cache may not exist yet: the detail answers at
// once without a place, and does not create or build the cache.
func TestNodePlace740ColdCache(t *testing.T) {
	srv, router := np740Server(t, dagiSeedConfig(), time.Now().UTC(), true)
	if srv.store.dagiPtr.Load() != nil {
		t.Fatal("precondition: the cache exists")
	}
	if p := np740PlaceOf(t, np740Detail(t, router, pkDagi("1"))); p != nil {
		t.Errorf("cold cache: place %+v", p)
	}
	if srv.store.dagiPtr.Load() != nil {
		t.Error("the detail created the cache")
	}
	// Created but not refreshed yet: an empty snapshot, still no place.
	m := newDagiMembership(dagiTestIndex(t))
	srv.store.dagiPtr.Store(m)
	if p := np740PlaceOf(t, np740Detail(t, router, pkDagi("1"))); p != nil {
		t.Errorf("empty snapshot: place %+v", p)
	}
	// Once refreshed, the next detail has it.
	nodes, _, _ := srv.store.getCachedNodesAndPMOK()
	m.Refresh(nodes)
	if p := np740PlaceOf(t, np740Detail(t, router, pkDagi("1"))); p == nil {
		t.Error("refreshed cache: no place")
	}
}

// A node that moved since the cache's refresh gets no place until the
// next refresh, rather than the old position's.
func TestNodePlace740StaleSnapshot(t *testing.T) {
	srv, router := np740Server(t, dagiSeedConfig(), time.Now().UTC(), false)
	if np740PlaceOf(t, np740Detail(t, router, pkDagi("1"))) == nil {
		t.Fatal("precondition: no place before the move")
	}
	if _, err := srv.db.conn.Exec(`UPDATE nodes SET lat = 55.3959, lon = 10.3883 WHERE public_key = ?`, pkDagi("1")); err != nil {
		t.Fatal(err)
	}
	if p := np740PlaceOf(t, np740Detail(t, router, pkDagi("1"))); p != nil {
		t.Errorf("moved node: place %+v (the old position's)", p)
	}
}

// Every key the detail had before still has the same value; the only new
// key is place. The baseline is the same seed with the cache not built
// (no place); DAGI off would not do, since it also changes foreign_source.
func TestNodePlace740KeysUnchanged(t *testing.T) {
	now := time.Now().UTC()
	_, on := np740Server(t, dagiSeedConfig(), now, false)
	_, off := np740Server(t, dagiSeedConfig(), now, true)
	for _, pk := range []string{pkDagi("1"), pkDagi("e"), pkDagi("8")} {
		a, b := np740Detail(t, on, pk), np740Detail(t, off, pk)
		var extra []string
		for k := range a {
			if _, ok := b[k]; !ok {
				extra = append(extra, k)
			}
		}
		for k, v := range b {
			if string(a[k]) != string(v) {
				t.Errorf("%s: key %q changed: %s → %s", pk[:2], k, v, a[k])
			}
		}
		sort.Strings(extra)
		wantExtra := "[]"
		if pk == pkDagi("1") {
			wantExtra = "[place]"
		}
		if fmt.Sprint(extra) != wantExtra {
			t.Errorf("%s: new keys %v, want %s", pk[:2], extra, wantExtra)
		}
	}
}

// The list endpoint does not get the field (no bulk lookup per row).
func TestNodePlace740NotOnList(t *testing.T) {
	_, router := np740Server(t, dagiSeedConfig(), time.Now().UTC(), false)
	w := httptest.NewRecorder()
	router.ServeHTTP(w, httptest.NewRequest("GET", "/api/nodes?limit=200", nil))
	var resp struct {
		Nodes []map[string]json.RawMessage `json:"nodes"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil || len(resp.Nodes) == 0 {
		t.Fatalf("list: %v (%d rows)", err, len(resp.Nodes))
	}
	for _, n := range resp.Nodes {
		if _, ok := n["place"]; ok {
			t.Fatalf("list row has place: %s", n["public_key"])
		}
	}
}

// The snapshot rule on its own, for what SQLite cannot store (NaN) and the
// coarse boundary.
func TestNodePlace740SnapshotRule(t *testing.T) {
	m := newDagiMembership(dagiTestIndex(t))
	m.Refresh([]nodeInfo{
		dagiTestNode("aar", 56.1567, 10.2108),
		dagiTestNode("coarse", 56.2, 10.2),
		dagiTestNode("int", 56, 10),
		{PublicKey: "nan", Lat: math.NaN(), Lon: 10.2, HasGPS: true},
	})
	snap := m.Snapshot()
	if p := snap.NodePlace("aar", 56.1567, 10.2108); p == nil || p.Kommune.Code != "0751" || p.Postnummer == nil || p.Postnummer.Code != "8000" {
		t.Errorf("aar: %+v", p)
	}
	for _, c := range []struct {
		pk       string
		lat, lon float64
	}{
		{"aar", 56.1568, 10.2108}, // not the cached position
		{"coarse", 56.2, 10.2},
		{"int", 56, 10},
		{"nan", math.NaN(), 10.2},
		{"aar", math.NaN(), math.NaN()},
		{"missing", 56.1567, 10.2108},
	} {
		if p := snap.NodePlace(c.pk, c.lat, c.lon); p != nil {
			t.Errorf("%s %v,%v: %+v, want none", c.pk, c.lat, c.lon, p)
		}
	}
	var nilSnap *dagiMembershipSnapshot
	if nilSnap.NodePlace("aar", 56.1567, 10.2108) != nil {
		t.Error("nil snapshot has a place")
	}
	for _, c := range []struct {
		lat, lon float64
		coarse   bool
	}{
		{56.2, 10.2, true}, {56, 10, true}, {-56.1, -10.3, true}, {56.1 + 0.2, 10.7, true},
		{56.25, 10.2, false}, {56.2, 10.21, false}, {56.20001, 10.2, false},
	} {
		if got := coarsePosition(c.lat, c.lon); got != c.coarse {
			t.Errorf("coarsePosition(%v, %v) = %v", c.lat, c.lon, got)
		}
	}
}

// BenchmarkNodePlace is the place lookup alone.
func BenchmarkNodePlace(b *testing.B) {
	m := newDagiMembership(dagiTestIndex(b))
	m.Refresh([]nodeInfo{dagiTestNode("aar", 56.1567, 10.2108)})
	snap := m.Snapshot()
	b.ReportAllocs()
	for i := 0; i < b.N; i++ {
		if snap.NodePlace("aar", 56.1567, 10.2108) == nil {
			b.Fatal("no place")
		}
	}
}
