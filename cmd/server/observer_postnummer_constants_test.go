package main

// #1197 M5 (#1318 review N2) — the owner guide quotes EstimateMaxEdgeKm and
// observerPostnummerCapKm, and test-issue-1197-m5-owner-guide-docs.js reads
// their values. This proves the observer placement runs with them: through
// the whole rebuild, a neighbour just inside the edge limit counts and one
// just beyond it does not, and an estimate just inside the cap is placed and
// one just beyond it is not. Any other value passed in their place fails.

import (
	"math"
	"testing"
	"time"
)

const (
	op1197EdgeIn  = "a1197c00000000000000000000000000000000000000000000000000000000c1"
	op1197EdgeOut = "a1197c00000000000000000000000000000000000000000000000000000000c2"
	op1197CapIn   = "a1197c00000000000000000000000000000000000000000000000000000000c3"
	op1197CapOut  = "a1197c00000000000000000000000000000000000000000000000000000000c4"
	nb1197Anchor  = "b1197c00000000000000000000000000000000000000000000000000000000d1"
	nb1197EdgeIn  = "b1197c00000000000000000000000000000000000000000000000000000000d2"
	nb1197EdgeOut = "b1197c00000000000000000000000000000000000000000000000000000000d3"
	nb1197CapIn   = "b1197c00000000000000000000000000000000000000000000000000000000d4"
	nb1197CapOut  = "b1197c00000000000000000000000000000000000000000000000000000000d5"
)

// op1197NorthKm is the latitude km due north of lat on haversineKm's sphere
// (exact along a meridian).
func op1197NorthKm(lat, km float64) float64 { return lat + km/6371.0*180/math.Pi }

// op1197CapBracket is two points on one parallel, at most 0.1 km apart, the
// first placed with observerPostnummerCapKm and the second not: the edge of
// the cap, found by bisection from Ringkøbing Fjord out into the North Sea.
// The first is thus within 0.1 km of the cap, so a smaller cap leaves it
// unplaced and a larger one places the second.
func op1197CapBracket(t *testing.T) (in, out [2]float64) {
	t.Helper()
	idx := dagiTestIndex(t)
	placed := func(p [2]float64) bool {
		_, _, _, ok := idx.postnummerPlacement(p[0], p[1], observerPostnummerCapKm)
		return ok
	}
	in, out = [2]float64{56.0, 8.2}, [2]float64{56.0, 7.0}
	if !placed(in) || placed(out) {
		t.Fatalf("bracket ends: %v placed=%v, %v placed=%v", in, placed(in), out, placed(out))
	}
	for haversineKm(in[0], in[1], out[0], out[1]) > 0.1 {
		mid := [2]float64{56.0, (in[1] + out[1]) / 2}
		if placed(mid) {
			in = mid
		} else {
			out = mid
		}
	}
	return in, out
}

func TestObserverPlacementUsesTheGuideConstants(t *testing.T) {
	capIn, capOut := op1197CapBracket(t)
	anchorLat, anchorLon := 56.1572, 10.2107 // Aarhus C

	db := setupTestDB(t)
	now := time.Now().UTC().Format(time.RFC3339)
	node := func(pk string, lat, lon float64) {
		op1122Exec(t, db, "INSERT INTO nodes (public_key, name, role, last_seen, lat, lon) VALUES (?, ?, 'repeater', ?, ?, ?)", pk, pk[:8], now, lat, lon)
	}
	observer := func(id string, edges map[string]int) {
		op1122Exec(t, db, "INSERT INTO observers (id, name, last_seen, first_seen) VALUES (?, ?, ?, ?)", id, id[:8], now, now)
		for nb, count := range edges {
			op1122Exec(t, db, "INSERT INTO neighbor_edges (node_a, node_b, count, last_seen) VALUES (?, ?, ?, ?)", id, nb, count, now)
		}
	}
	node(nb1197Anchor, anchorLat, anchorLon)
	node(nb1197EdgeIn, op1197NorthKm(anchorLat, EstimateMaxEdgeKm-0.5), anchorLon)
	node(nb1197EdgeOut, op1197NorthKm(anchorLat, EstimateMaxEdgeKm+0.5), anchorLon)
	node(nb1197CapIn, capIn[0], capIn[1])
	node(nb1197CapOut, capOut[0], capOut[1])
	// The anchor is the heavier edge, so the second neighbour moves the
	// mean by under a kilometre and the observer stays in Aarhus C.
	observer(op1197EdgeIn, map[string]int{nb1197Anchor: 100, nb1197EdgeIn: 1})
	observer(op1197EdgeOut, map[string]int{nb1197Anchor: 100, nb1197EdgeOut: 1})
	observer(op1197CapIn, map[string]int{nb1197CapIn: 1})
	observer(op1197CapOut, map[string]int{nb1197CapOut: 1})

	srv := NewServer(db, &Config{Port: 3000}, NewHub())
	srv.recomputeObserverPostnummer()
	byID := srv.observerPostnummer.Load().byID
	count := func(id string) int {
		p, ok := byID[id]
		if !ok {
			return -1
		}
		return p.neighborCount
	}

	if got := count(op1197EdgeIn); got != 2 {
		t.Errorf("neighbour %.1f km from the strongest: placed with %d neighbours, want 2 (EstimateMaxEdgeKm = %v)", EstimateMaxEdgeKm-0.5, got, EstimateMaxEdgeKm)
	}
	if got := count(op1197EdgeOut); got != 1 {
		t.Errorf("neighbour %.1f km from the strongest: placed with %d neighbours, want 1 (EstimateMaxEdgeKm = %v)", EstimateMaxEdgeKm+0.5, got, EstimateMaxEdgeKm)
	}
	if got := count(op1197CapIn); got != 1 {
		t.Errorf("estimate %v, within %v km of a postnummer: %d neighbours, want placed (1)", capIn, observerPostnummerCapKm, got)
	}
	if got := count(op1197CapOut); got != -1 {
		t.Errorf("estimate %v, beyond %v km of every postnummer: placed with %d neighbours, want no position", capOut, observerPostnummerCapKm, got)
	}
}
