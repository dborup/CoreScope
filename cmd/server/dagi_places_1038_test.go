package main

import (
	"testing"

	"github.com/meshcore-analyzer/dagi"
)

// #1038 M1: the ingestor's daily network snapshot places a node with
// dagi.DefaultPlaces. It must answer as the server's DAGI filter does
// (dagiIndex.locate + memberKey), or a node would count in one area in the
// growth series and another on the map. A 2 km grid over Denmark and its
// waters, plus every kommune border vertex (where precedence decides).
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
