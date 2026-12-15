package dagi

import (
	"math"
	"testing"
)

// #1038 M1: the ingestor's kommune and region lookup over the embedded
// assets. cmd/server's TestDagiPlacesAgreeWithServerLookup1038 checks that
// it answers as the server's DAGI filter does, point by point.
func TestPlacesLocateKnownPoints(t *testing.T) {
	p, err := DefaultPlaces()
	if err != nil {
		t.Fatal(err)
	}
	for _, c := range []struct {
		name            string
		lat, lon        float64
		kommune, region string
		ok              bool
	}{
		{"Aalborg", 57.048, 9.919, "0851", "1081", true},
		{"København", 55.676, 12.568, "0101", "1084", true},
		{"Odense", 55.396, 10.388, "0461", "1083", true},
		{"Hamburg (abroad)", 53.551, 9.994, "", "", true},
		{"North Sea", 56.0, 6.0, "", "", true},
		{"no position (0/0)", 0, 0, "", "", false},
		{"NaN", math.NaN(), 10, "", "", false},
		{"out of range", 95, 10, "", "", false},
	} {
		got, ok := p.Locate(c.lat, c.lon)
		if ok != c.ok || got.Kommune != c.kommune || got.Region != c.region {
			t.Errorf("%s: Locate(%v, %v) = %+v, %v; want {%s %s}, %v", c.name, c.lat, c.lon, got, ok, c.kommune, c.region, c.ok)
		}
	}
	if n := len(p.Kommuner()); n != 99 {
		t.Errorf("%d kommuner, want 99", n)
	}
	if got := p.Regions(); len(got) != 5 || got[0] != "1081" || got[4] != "1085" {
		t.Errorf("regions = %v, want 1081..1085", got)
	}
}

// A kommune lies in its own region: the kommune file's region field and the
// region layer's point test agree at every kommune's inside point.
func TestPlacesKommuneInItsRegion(t *testing.T) {
	p, err := DefaultPlaces()
	if err != nil {
		t.Fatal(err)
	}
	for i := range p.kommune.Features {
		f := &p.kommune.Features[i]
		// The first vertex nudged towards the bbox centre is a cheap probe;
		// skip it when it leaves the kommune (concave borders).
		cx, cy := (f.MinX+f.MaxX)/2, (f.MinY+f.MaxY)/2
		x, y := f.Segs[0].X0+(cx-f.Segs[0].X0)*0.01, f.Segs[0].Y0+(cy-f.Segs[0].Y0)*0.01
		if p.kommune.Find(x, y) != int32(i) {
			continue
		}
		got, ok := p.Locate(y*p.quantum, x*p.quantum)
		if !ok || got.Kommune != f.Code || got.Region != f.Region {
			t.Errorf("kommune %s %s: Locate = %+v, want region %s", f.Code, f.Name, got, f.Region)
		}
	}
}

func TestBuildLayerRejects(t *testing.T) {
	sq := [][]int64{{0, 0, 10, 0, 0, 10, -10, 0}}
	if _, err := BuildLayer(AssetFile{}); err == nil {
		t.Error("an empty layer builds")
	}
	if _, err := BuildLayer(AssetFile{Features: []AssetFeature{{Code: "a", Rings: sq}, {Code: "a", Rings: sq}}}); err == nil {
		t.Error("a duplicate code builds")
	}
	if _, err := BuildLayer(AssetFile{Features: []AssetFeature{{Code: "", Rings: sq}}}); err == nil {
		t.Error("a feature without a code builds")
	}
	if _, err := BuildLayer(AssetFile{Features: []AssetFeature{{Code: "a", Rings: [][]int64{{1, 2, 3}}}}}); err == nil {
		t.Error("a short ring builds")
	}
}

// On a shared border the smaller feature wins (Precedes), whatever the
// file order.
func TestLayerFindPrecedence(t *testing.T) {
	big := AssetFeature{Code: "2", AreaM2: 200, Rings: [][]int64{{0, 0, 20, 0, 0, 10, -20, 0}}}
	small := AssetFeature{Code: "1", AreaM2: 100, Rings: [][]int64{{10, 0, 10, 0, 0, 10, -10, 0}}}
	for _, order := range [][]AssetFeature{{big, small}, {small, big}} {
		l, err := BuildLayer(AssetFile{Features: order})
		if err != nil {
			t.Fatal(err)
		}
		if i := l.Find(10, 5); i < 0 || l.Features[i].Code != "1" {
			t.Errorf("border point found in %v, want 1", i)
		}
		if i := l.Find(5, 5); i < 0 || l.Features[i].Code != "2" {
			t.Errorf("inner point found in %v, want 2", i)
		}
		if i := l.Find(25, 5); i != -1 {
			t.Errorf("outside point found in %d", i)
		}
	}
}
