package main

import (
	"testing"

	"github.com/meshcore-analyzer/dagi"
)

// #1038 M1: the ingestor's daily network snapshot places a node with
// dagi.DefaultPlaces and splits foreign with dagi.Places.IsForeign. Both must
// answer as the server does (dagiIndex.locate + memberKey, dagiIndex.isForeign),
// or a node would count in one area or on one side of the foreign split in
// the snapshot and another in firstHeardByMonth. A 2 km grid over Denmark
// and its waters, plus every kommune border vertex (where precedence
// decides).
//
// Both sides share internal/dagi, so this checks the wiring between the
// server's index and Places, not that the move kept the lookup's answers:
// the golden points of internal/dagi (TestPlacesLocateKnownPoints,
// TestIsForeign, TestIsForeignCapIsHalfAKilometre) and the lookup golden
// tests here do that.
func TestDagiPlacesAgreeWithServerLookup1038(t *testing.T) {
	idx, err := dagiDefault()
	if err != nil {
		t.Fatal(err)
	}
	places, err := dagi.DefaultPlaces()
	if err != nil {
		t.Fatal(err)
	}
	check := func(lat, lon float64) {
		t.Helper()
		at := idx.locate(lat, lon)
		wantK, _ := idx.memberKey(at, DagiKommune)
		wantR, _ := idx.memberKey(at, DagiRegion)
		got, ok := places.Locate(lat, lon)
		if ok != isValidNodePosition(lat, lon) || got.Kommune != wantK || got.Region != wantR {
			t.Fatalf("(%v, %v): places %+v (ok %v), server kommune %q region %q", lat, lon, got, ok, wantK, wantR)
		}
		pf, pd := places.IsForeign(lat, lon)
		if sf, sd := idx.isForeign(lat, lon); pf != sf || pd != sd {
			t.Fatalf("(%v, %v): places foreign %v (decided %v), server %v (decided %v)", lat, lon, pf, pd, sf, sd)
		}
	}
	n := 0
	for lat := 54.5; lat <= 57.8; lat += 0.018 {
		for lon := 7.9; lon <= 15.3; lon += 0.03 {
			check(lat, lon)
			n++
		}
	}
	for _, f := range idx.layers[DagiKommune].features {
		for _, s := range f.Segs {
			check(s.Y0*idx.quantum, s.X0*idx.quantum)
			n++
		}
	}
	check(0, 0)
	t.Logf("%d points agree", n)
}
