package dagi

import (
	"encoding/json"
	"math"
	"strings"
	"testing"
	"testing/fstest"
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
		// #1038 F4: golden answers, the published kommune and region codes
		// of each town, not this code's own output.
		{"Aarhus", 56.1567, 10.2108, "0751", "1082", true},
		{"Esbjerg", 55.4670, 8.4520, "0561", "1083", true},
		{"Vejle", 55.7090, 9.5360, "0630", "1083", true},
		{"Roskilde", 55.6415, 12.0803, "0265", "1085", true},
		{"Skagen (Frederikshavn)", 57.7210, 10.5830, "0813", "1081", true},
		{"Herning", 56.1393, 8.9738, "0657", "1082", true},
		{"Rønne (Bornholm)", 55.1009, 14.7066, "0400", "1084", true},
		{"Ærøskøbing (Ærø)", 54.8880, 10.4110, "0492", "1083", true},
		{"Byrum (Læsø)", 57.2530, 10.9970, "0825", "1081", true},
		{"Christiansø", 55.3203, 15.1870, "0411", "1084", true},
		{"Padborg (Aabenraa)", 54.8260, 9.3620, "0580", "1083", true},
		{"Frederiksberg", 55.6786, 12.5320, "0147", "1084", true},
		{"Helsingør", 56.0361, 12.6136, "0217", "1084", true},
		{"Sønderborg", 54.9138, 9.7922, "0540", "1083", true},
		{"Thisted", 56.9552, 8.6946, "0787", "1081", true},
		{"Nykøbing F (Guldborgsund)", 54.7691, 11.8746, "0376", "1085", true},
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

// #1038: foreign by position, the rule the growth series, the snapshot and
// the map time machine (#1339) share: in no Danish kommune and more than
// DanishCoastKm (0.5 km) from one. The points are #1339's, plus a few of
// the sea.
func TestIsForeign(t *testing.T) {
	p, err := DefaultPlaces()
	if err != nil {
		t.Fatal(err)
	}
	for _, c := range []struct {
		name     string
		lat, lon float64
		danish   bool
	}{
		{"Copenhagen", 55.6761, 12.5683, true},
		{"Rønne, Bornholm", 55.1009, 14.7066, true},
		{"Ærøskøbing, Ærø", 54.8880, 10.4110, true},
		{"Byrum, Læsø", 57.2530, 10.9970, true},
		{"Christiansø", 55.3203, 15.1870, true},
		{"Padborg, at the German border", 54.8260, 9.3620, true},
		{"Øresund, 250 m off Kronborg", 56.0400, 12.6260, true},
		{"Øresund, 1 km off Kronborg", 56.0400, 12.6320, false},
		{"Øresund, mid-strait off Copenhagen", 55.7000, 12.8000, false},
		{"Helsingborg harbour", 56.0440, 12.6900, false},
		{"Malmö", 55.6050, 13.0038, false},
		{"Stockholm", 59.3000, 18.0000, false},
		{"Oslo", 59.9139, 10.7522, false},
		{"Gothenburg", 57.7089, 11.9746, false},
		{"Harrislee, at the Danish border", 54.7980, 9.3880, false},
		{"Flensburg", 54.7937, 9.4470, false},
		{"Hamburg", 53.5511, 9.9937, false},
		{"Sylt", 54.9000, 8.3200, false},
		{"North Sea", 56.0, 6.0, false},
	} {
		foreign, decided := p.IsForeign(c.lat, c.lon)
		if !decided || foreign == c.danish {
			t.Errorf("%s (%v, %v): foreign %v (decided %v), want %v", c.name, c.lat, c.lon, foreign, decided, !c.danish)
		}
	}
}

// #1338 review P3: a point off Christiansø, in no kommune but within the
// cap, is Danish. Christiansø (0411) is kommune feature 0, so this is the
// case where the nearest search returns index 0: a test of "< 0" alone,
// which "<= 0" would fail.
func TestIsForeignNearFeatureZero(t *testing.T) {
	p, err := DefaultPlaces()
	if err != nil {
		t.Fatal(err)
	}
	if code := p.kommune.Features[0].Code; code != "0411" {
		t.Fatalf("kommune feature 0 is %s, want 0411 (Christiansø)", code)
	}
	const lat, lon = 55.3140, 15.1860
	x, y := lon/p.quantum, lat/p.quantum
	if i := p.kommune.Find(x, y); i >= 0 {
		t.Fatalf("(%v, %v) is in kommune %s, want the sea off Christiansø", lat, lon, p.kommune.Features[i].Code)
	}
	if i := p.kommune.Grid.Nearest(lat, lon, x, y, DanishCoastKm, p.quantum,
		func(i int32) *Shape { return &p.kommune.Features[i].Shape },
		func(a, b int32) bool { return a < b }); i != 0 {
		t.Fatalf("nearest kommune within the cap: %d, want 0", i)
	}
	if foreign, decided := p.IsForeign(lat, lon); foreign || !decided {
		t.Errorf("(%v, %v): foreign %v, decided %v, want Danish", lat, lon, foreign, decided)
	}
}

// The cap is DanishCoastKm: on parallels off Kronborg, Copenhagen and Ærø
// the answer turns where the nearest kommune border is 0.5 km away.
func TestIsForeignCapIsHalfAKilometre(t *testing.T) {
	p, err := DefaultPlaces()
	if err != nil {
		t.Fatal(err)
	}
	for _, c := range []struct{ lat, lonIn, lonOut float64 }{
		{56.04, 12.6260, 12.6900}, // Kronborg to Helsingborg
		{55.70, 12.60, 12.80},     // Copenhagen into the Øresund
		{54.85, 10.50, 10.70},     // Ærø into the Baltic
	} {
		in, out := c.lonIn, c.lonOut
		for i := 0; i < 50; i++ {
			m := (in + out) / 2
			if foreign, _ := p.IsForeign(c.lat, m); foreign {
				out = m
			} else {
				in = m
			}
		}
		x, y := in/p.quantum, c.lat/p.quantum
		kmY := 110.574 * p.quantum
		kmX := 111.320 * p.quantum * math.Cos(c.lat*math.Pi/180)
		d := math.Inf(1)
		for i := range p.kommune.Features {
			d = math.Min(d, p.kommune.Features[i].BorderKm(x, y, 2/kmX, 2/kmY, kmX, kmY))
		}
		if math.Abs(d-DanishCoastKm) > 0.002 {
			t.Errorf("lat %v: the answer turns at lon %.6f, %.4f km from the nearest kommune border, want %v", c.lat, in, d, DanishCoastKm)
		}
	}
}

// A position that is no real position is not decided: the caller falls
// back to the ingest flag (netgrowth.Node.ForeignBy).
func TestIsForeignUndecided(t *testing.T) {
	p, err := DefaultPlaces()
	if err != nil {
		t.Fatal(err)
	}
	for _, c := range [][2]float64{{0, 0}, {math.NaN(), 10}, {55.6, math.Inf(1)}, {91, 10}, {55.6, 181}} {
		if foreign, decided := p.IsForeign(c[0], c[1]); decided || foreign {
			t.Errorf("%v: foreign %v, decided %v", c, foreign, decided)
		}
	}
}

// Grid.Nearest finds the feature within the cap, by distance and then
// precedence, and nothing beyond it.
func TestGridNearest(t *testing.T) {
	// Two 1000-unit squares (quantum 1e-5: about 1.1 km at the equator),
	// with a gap of 100 units between them.
	a := AssetFeature{Code: "a", AreaM2: 1, Rings: [][]int64{{0, 0, 1000, 0, 0, 1000, -1000, 0}}}
	b := AssetFeature{Code: "b", AreaM2: 1, Rings: [][]int64{{1100, 0, 1000, 0, 0, 1000, -1000, 0}}}
	l, err := BuildLayer(AssetFile{Features: []AssetFeature{a, b}})
	if err != nil {
		t.Fatal(err)
	}
	const q = 1e-5
	at := func(x, y, capKm float64) string {
		i := l.Grid.Nearest(y*q, x*q, x, y, capKm, q,
			func(i int32) *Shape { return &l.Features[i].Shape },
			func(a, b int32) bool {
				fa, fb := &l.Features[a], &l.Features[b]
				return Precedes(fa.AreaM2, fa.Code, fb.AreaM2, fb.Code)
			})
		if i < 0 {
			return ""
		}
		return l.Features[i].Code
	}
	if got := at(1020, 500, 0.5); got != "a" {
		t.Errorf("20 units off a: %q", got)
	}
	if got := at(1080, 500, 0.5); got != "b" {
		t.Errorf("20 units off b: %q", got)
	}
	if got := at(1050, 500, 0.5); got != "a" {
		t.Errorf("midway: %q, want a by precedence", got)
	}
	if got := at(3000, 500, 0.5); got != "" {
		t.Errorf("far beyond the cap: %q", got)
	}
	if got := at(1020, 500, 0.001); got != "" {
		t.Errorf("beyond a 1 m cap: %q", got)
	}
}

// #1038 F6: LoadPlaces refuses what the server's loader refuses: files of
// different builds, and a kommune in no known region.
func TestLoadPlacesRejects(t *testing.T) {
	read := func(layer string) AssetFile {
		f, err := ReadLayer(Assets, AssetDir, layer)
		if err != nil {
			t.Fatal(err)
		}
		return f
	}
	write := func(mut func(k, r *AssetFile)) fstest.MapFS {
		k, r := read(LayerKommune), read(LayerRegion)
		k.Features = append([]AssetFeature(nil), k.Features...)
		mut(&k, &r)
		fsys := fstest.MapFS{}
		for _, f := range []AssetFile{k, r} {
			raw, err := json.Marshal(f)
			if err != nil {
				t.Fatal(err)
			}
			fsys["d/dagi-"+f.Layer+".json"] = &fstest.MapFile{Data: raw}
		}
		return fsys
	}
	if _, err := LoadPlaces(write(func(_, _ *AssetFile) {}), "d"); err != nil {
		t.Fatalf("the unchanged files are refused: %v", err)
	}
	for name, mut := range map[string]func(k, r *AssetFile){
		"credit differs":     func(_, r *AssetFile) { r.Credit += " " },
		"generation differs": func(_, r *AssetFile) { r.Source.Generation++ },
		"downloaded differs": func(_, r *AssetFile) { r.Source.Downloaded = "2026-11-25" },
		"quantum differs":    func(_, r *AssetFile) { r.Quantum *= 10 },
		"unknown region":     func(k, _ *AssetFile) { k.Features[0].Region = "9999" },
		"wrong layer":        func(_, r *AssetFile) { r.Layer = "landsdel" },
	} {
		_, err := LoadPlaces(write(mut), "d")
		if err == nil {
			t.Errorf("%s: accepted", name)
			continue
		}
		if name == "unknown region" && !strings.Contains(err.Error(), "unknown region") {
			t.Errorf("%s: %v", name, err)
		}
	}
}
