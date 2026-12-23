package dagi

import (
	"testing"

	"github.com/meshcore-analyzer/dhm"
)

// #1504: Places.Locate (the ingestor's daily snapshot) gives a position
// just off the simplified coast the nearest kommune and its region, as the
// server's lookup does, and the German side of the land border, Sweden
// and the open sea nothing. Golden codes: the published kommune and region
// of each harbour's town.
func TestPlacesLocateCoast1504(t *testing.T) {
	p, err := DefaultPlaces()
	if err != nil {
		t.Fatal(err)
	}
	for _, c := range []struct {
		name            string
		lat, lon        float64
		kommune, region string
		offCoast        bool // in no kommune polygon, within CoastKm of one
	}{
		{"Aarhus Ø", 56.1600, 10.2306, "0751", "1082", true},
		{"Rønne harbour", 55.0991, 14.6892, "0400", "1084", true},
		{"Skagen harbour", 57.7150, 10.5938, "0813", "1081", true},
		{"Padborg, German side", 54.8083, 9.3500, "", "", true},
		{"Flensburg", 54.7833, 9.4333, "", "", false},
		{"Malmö", 55.6050, 13.0038, "", "", false},
		{"North Sea", 56.0, 7.0, "", "", false},
	} {
		x, y := c.lon/p.quantum, c.lat/p.quantum
		shape := func(i int32) *Shape { return &p.kommune.Features[i].Shape }
		near := p.kommune.Grid.Nearest(c.lat, c.lon, x, y, CoastKm, p.quantum, shape, func(a, b int32) bool { return a < b }) >= 0
		if in := p.kommune.Find(x, y) >= 0; in || near != c.offCoast {
			t.Fatalf("%s: precondition: in a kommune %v, within %v km %v", c.name, in, CoastKm, near)
		}
		got, ok := p.Locate(c.lat, c.lon)
		if !ok || got.Kommune != c.kommune || got.Region != c.region {
			t.Errorf("%s: Locate = %+v, %v; want {%s %s}", c.name, got, ok, c.kommune, c.region)
		}
	}
}

// The tolerance is 250 m: dhm's sea strip, the observers' GPS strip.
func TestCoastKm1504(t *testing.T) {
	if CoastKm != 0.25 || CoastKm*1000 != dhm.SeaBufferM {
		t.Errorf("CoastKm = %v, want dhm.SeaBufferM (250 m)", CoastKm)
	}
}
