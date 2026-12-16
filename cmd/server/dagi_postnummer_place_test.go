package main

// #1122 M1 — the postnummer an unpositioned observer is placed in: its label
// point (always inside the polygon, concave and island codes included), the
// point's own code, and the nearest code within the cap for a point outside
// every code.

import (
	"math"
	"math/rand"
	"reflect"
	"testing"
)

// dagiTestPostnummerIndex is an index whose postnummer layer is the given
// hand-made features, prepared as loadDagiIndex prepares the real one.
func dagiTestPostnummerIndex(t testing.TB, feats ...dagiAssetFeature) *dagiIndex {
	t.Helper()
	li, err := buildDagiLayer(dagiAssetFile{Features: feats})
	if err != nil {
		t.Fatal(err)
	}
	dagiGroupStreetPostcodes(&li)
	dagiPreparePlacement(&li, 1e-5)
	idx := &dagiIndex{quantum: 1e-5}
	idx.layers[DagiPostnummer] = li
	return idx
}

// dagiSquareRing is an axis-aligned square ring in asset units.
func dagiSquareRing(x, y, size int64) []int64 {
	return []int64{x, y, size, 0, 0, size, -size, 0}
}

// A U-shaped (concave) code: its bbox centre and its vertex centroid lie in
// the notch, outside the polygon. The label point must not.
func TestDagiLabelPointConcave(t *testing.T) {
	// A 100 x 100 U open to the north: arms 20 wide, base 20 high.
	f, err := buildDagiFeature(dagiAssetFeature{Code: "u", AreaM2: 1, Rings: [][]int64{
		{0, 0, 100, 0, 0, 100, -20, 0, 0, -80, -60, 0, 0, 80, -20, 0},
	}})
	if err != nil {
		t.Fatal(err)
	}
	if f.Contains(50, 50) {
		t.Fatal("test shape: the bbox centre must lie in the notch")
	}
	x, y := dagiLabelPoint(&f, 1e-5)
	if !f.Contains(x, y) {
		t.Fatalf("label (%v, %v) is outside the U", x, y)
	}
	// Not on the border: at least a few units inside.
	if d := dagiEdgeDistance(&f, x, y, 1); d < 5 {
		t.Errorf("label (%v, %v) is %v units from the border, want well inside", x, y, d)
	}
}

// A code made of two islands far apart: the bbox centre is at sea between
// them. The label lands on the larger island.
func TestDagiLabelPointIslands(t *testing.T) {
	f, err := buildDagiFeature(dagiAssetFeature{Code: "isl", AreaM2: 1, Rings: [][]int64{
		dagiSquareRing(0, 0, 20),       // small island
		dagiSquareRing(1000, 1000, 80), // large island
	}})
	if err != nil {
		t.Fatal(err)
	}
	if f.Contains((f.MinX+f.MaxX)/2, (f.MinY+f.MaxY)/2) {
		t.Fatal("test shape: the bbox centre must be at sea")
	}
	x, y := dagiLabelPoint(&f, 1e-5)
	if !(x > 1000 && x < 1080 && y > 1000 && y < 1080) {
		t.Fatalf("label (%v, %v) is not on the large island", x, y)
	}
}

// A ring with a hole that covers the bbox centre: the label avoids the hole.
func TestDagiLabelPointHole(t *testing.T) {
	f, err := buildDagiFeature(dagiAssetFeature{Code: "o", AreaM2: 1, Rings: [][]int64{
		dagiSquareRing(0, 0, 100),
		dagiSquareRing(20, 20, 60),
	}})
	if err != nil {
		t.Fatal(err)
	}
	x, y := dagiLabelPoint(&f, 1e-5)
	if !f.Contains(x, y) {
		t.Fatalf("label (%v, %v) is in the hole", x, y)
	}
}

// A feature smaller than one unit high still gets a point of its own.
func TestDagiLabelPointDegenerate(t *testing.T) {
	f, err := buildDagiFeature(dagiAssetFeature{Code: "t", AreaM2: 1, Rings: [][]int64{{5, 5, 10, 0, 0, 0}}})
	if err != nil {
		t.Fatal(err)
	}
	x, y := dagiLabelPoint(&f, 1e-5)
	if !f.Contains(x, y) {
		t.Fatalf("label (%v, %v) is outside the flat feature", x, y)
	}
}

// Every postnummer of the real asset: its label point is inside its own
// polygon, and a lookup there answers that same code. Concave codes, codes
// split over islands (Marstal, Gedser) and every street postcode included.
func TestDagiLabelPointRealAsset(t *testing.T) {
	idx := dagiTestIndex(t)
	li := &idx.layers[DagiPostnummer]
	if len(li.features) < 1000 {
		t.Fatalf("only %d postnummer features", len(li.features))
	}
	for i := range li.features {
		f := &li.features[i]
		if !f.Contains(f.label[0], f.label[1]) {
			t.Errorf("%s %s: label %v outside its polygon", f.area.Code, f.area.Name, f.label)
			continue
		}
		if got := li.find(f.label[0], f.label[1]); got != int32(i) {
			t.Errorf("%s %s: lookup at its label finds %d, want %d", f.area.Code, f.area.Name, got, i)
		}
	}
	// Codes split over islands, by name.
	for _, code := range []string{"5960", "4874", "8000"} {
		i, ok := li.byCode[code]
		if !ok {
			t.Fatalf("no postnummer %s", code)
		}
		if len(li.features[i].rings) < 2 {
			t.Errorf("%s: want a multi-ring code for this test, got %d rings", code, len(li.features[i].rings))
		}
	}
}

func TestDagiPlacePostnummerInside(t *testing.T) {
	idx := dagiTestIndex(t)
	area, lat, lon, ok := idx.postnummerPlacement(56.1572, 10.2107, observerPostnummerCapKm) // Aarhus C
	if !ok || area.Code != "8000" || area.Name != "Aarhus C" {
		t.Fatalf("Aarhus C: %+v ok=%v", area, ok)
	}
	if got := idx.Lookup(lat, lon).Postnummer; got == nil || got.Code != "8000" {
		t.Errorf("placed at (%v, %v), which is in %+v, want 8000", lat, lon, got)
	}
	li := &idx.layers[DagiPostnummer]
	f := &li.features[li.byCode["8000"]]
	if lon != roundCoord5(f.label[0]*idx.quantum) || lat != roundCoord5(f.label[1]*idx.quantum) {
		t.Errorf("placed at (%v, %v), want the label point %v, rounded", lat, lon, f.label)
	}
}

// At sea in Aarhus Bugt, a few km off the coast: snapped to the nearest code.
func TestDagiPlacePostnummerAtSea(t *testing.T) {
	idx := dagiTestIndex(t)
	if idx.Lookup(56.1500, 10.3000).Postnummer != nil {
		t.Fatal("test point must be at sea")
	}
	area, lat, lon, ok := idx.postnummerPlacement(56.1500, 10.3000, observerPostnummerCapKm)
	if !ok || area.Code != "8000" {
		t.Fatalf("Aarhus Bugt: %+v ok=%v, want 8000", area, ok)
	}
	if got := idx.Lookup(lat, lon).Postnummer; got == nil || got.Code != area.Code {
		t.Errorf("placed at (%v, %v) in %+v", lat, lon, got)
	}
}

// Far out in the North Sea, and abroad: nothing within the cap.
func TestDagiPlacePostnummerBeyondCap(t *testing.T) {
	idx := dagiTestIndex(t)
	for _, p := range [][2]float64{{56.0, 7.0}, {58.5, 9.0}, {0, 0}, {math.NaN(), 10}, {52.52, 13.405}} {
		if area, _, _, ok := idx.postnummerPlacement(p[0], p[1], observerPostnummerCapKm); ok {
			t.Errorf("(%v, %v): placed in %+v, want none", p[0], p[1], area)
		}
	}
}

// The cap is a distance: 9.9 km off a square code is placed, 10.1 km is not,
// in every direction, and the nearer of two codes wins.
func TestDagiPlacePostnummerCapEdge(t *testing.T) {
	// 0.01° squares near 56N 10E, one at lon 10.00 and one at lon 10.40.
	idx := dagiTestPostnummerIndex(t,
		dagiAssetFeature{Code: "1111", Name: "West", AreaM2: 1, Rings: [][]int64{dagiSquareRing(1000000, 5600000, 1000)}},
		dagiAssetFeature{Code: "2222", Name: "East", AreaM2: 1, Rings: [][]int64{dagiSquareRing(1040000, 5600000, 1000)}},
	)
	kmPerLon := func(lat float64) float64 { return haversineKm(lat, 10, lat, 11) }
	const midLat = 56.005
	for _, c := range []struct {
		name     string
		lat, lon float64
		want     string
	}{
		{"east of West, 9.9 km", midLat, 10.01 + 9.9/kmPerLon(midLat), "1111"},
		{"west of West, 9.9 km", midLat, 10.00 - 9.9/kmPerLon(midLat), "1111"},
		{"west of West, 10.1 km", midLat, 10.00 - 10.1/kmPerLon(midLat), ""},
		{"south of West, 9.9 km", 56.0 - 9.9/111.2, 10.005, "1111"},
		{"south of West, 10.1 km", 56.0 - 10.1/111.2, 10.005, ""},
		{"north of West, 9.9 km", 56.01 + 9.9/111.2, 10.005, "1111"},
		{"between, nearer East", midLat, 10.30, "2222"},
		{"between, nearer West", midLat, 10.10, "1111"},
	} {
		t.Run(c.name, func(t *testing.T) {
			area, _, _, ok := idx.postnummerPlacement(c.lat, c.lon, observerPostnummerCapKm)
			if c.want == "" {
				if ok {
					t.Fatalf("placed in %+v, want none", area)
				}
				return
			}
			if !ok || area.Code != c.want {
				t.Fatalf("placed in %+v ok=%v, want %s", area, ok, c.want)
			}
		})
	}
}

// The bbox is only a lower bound: a point at the empty corner of a large
// right triangle is 0 km from its bbox but about 10.8 km from its border,
// so it is beyond the cap.
func TestDagiPlacePostnummerCapIsBorderDistance(t *testing.T) {
	idx := dagiTestPostnummerIndex(t,
		dagiAssetFeature{Code: "3333", Name: "Triangle", AreaM2: 1, Rings: [][]int64{{1000000, 5600000, 20000, 0, -20000, 20000}}},
	)
	if area, _, _, ok := idx.postnummerPlacement(56.2, 10.2, observerPostnummerCapKm); ok {
		t.Fatalf("empty bbox corner placed in %+v, want none", area)
	}
	if area, _, _, ok := idx.postnummerPlacement(56.1, 10.1, observerPostnummerCapKm); !ok || area.Code != "3333" {
		t.Fatalf("bbox centre (inside): %+v ok=%v", area, ok)
	}
}

// A point in a block-sized street postcode is placed by its group: the
// group's filter key and the label of its largest member, never the block.
func TestDagiPlacePostnummerStreetGroup(t *testing.T) {
	idx := dagiTestIndex(t)
	li := &idx.layers[DagiPostnummer]
	var street *dagiFeature
	for i := range li.features {
		if f := &li.features[i]; f.street && f.key != f.area.Code {
			street = f
			break
		}
	}
	if street == nil {
		t.Fatal("no street postcode outside its group key")
	}
	lat, lon := street.label[1]*idx.quantum, street.label[0]*idx.quantum
	area, plat, plon, ok := idx.postnummerPlacement(lat, lon, observerPostnummerCapKm)
	if !ok || area.Code != street.key || area.Name != street.area.Name {
		t.Fatalf("%s: placed in %+v ok=%v, want group %s", street.area.Code, area, ok, street.key)
	}
	largest := 0.0
	for _, m := range li.groups[street.key] {
		largest = math.Max(largest, li.features[m].areaM2)
	}
	got := li.find(plon/idx.quantum, plat/idx.quantum)
	if got < 0 || li.features[got].areaM2 != largest || li.features[got].key != street.key {
		t.Errorf("placed at a member of area %v, want the largest member (%v)", li.features[max(got, 0)].areaM2, largest)
	}
}

func BenchmarkDagiPreparePlacement(b *testing.B) {
	idx := dagiTestIndex(b)
	li := idx.layers[DagiPostnummer]
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		dagiPreparePlacement(&li, 1e-5)
	}
}

func BenchmarkDagiPostnummerPlacement(b *testing.B) {
	idx := dagiTestIndex(b)
	pts := [][2]float64{{56.1572, 10.2107}, {56.15, 10.30}, {56.0, 7.0}, {55.25, 15.10}}
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		p := pts[i%len(pts)]
		idx.postnummerPlacement(p[0], p[1], observerPostnummerCapKm)
	}
}

// nearest reads only the bands and edges near the point, and each feature
// once without a set (#1224 F2); the answer must be the full scan's: every
// edge of every feature measured, the nearest within the cap, precedence
// on a tie. On the real asset, for every layer, at the #1224 strip, 1 km
// and the #1122 cap, at random positions and at positions just off a
// border (a random vertex moved up to 12 km, half of them up to 400 m).
func TestDagiNearestMatchesFullScan(t *testing.T) {
	idx := dagiTestIndex(t)
	rng := rand.New(rand.NewSource(1224))
	var pts [][2]float64
	for i := 0; i < 40; i++ {
		pts = append(pts, [2]float64{54.4 + 3.5*rng.Float64(), 7.8 + 7.5*rng.Float64()})
	}
	pn := &idx.layers[DagiPostnummer]
	for i := 0; i < 120; i++ {
		f := &pn.features[rng.Intn(len(pn.features))]
		s := f.Segs[rng.Intn(len(f.Segs))]
		r := 0.11 // degrees of latitude, about 12 km
		if i%2 == 0 {
			r = 0.0036 // about 400 m
		}
		pts = append(pts, [2]float64{s.Y0*idx.quantum + r*(2*rng.Float64()-1), s.X0*idx.quantum + 1.7*r*(2*rng.Float64()-1)})
	}
	for _, l := range []DagiLayer{DagiPostnummer, DagiKommune, DagiRegion} {
		li := &idx.layers[l]
		for _, p := range pts {
			lat, lon := p[0], p[1]
			x, y, _ := idx.units(lat, lon)
			kmY := 110.574 * idx.quantum
			kmX := 111.320 * idx.quantum * math.Cos(lat*math.Pi/180)
			dist := make([]float64, len(li.features))
			for i := range li.features {
				dist[i] = math.Inf(1)
				for _, s := range li.features[i].Segs {
					dist[i] = math.Min(dist[i], dagiSegDistance(s.X0*kmX, s.Y0*kmY, s.X1*kmX, s.Y1*kmY, x*kmX, y*kmY))
				}
			}
			for _, capKm := range []float64{observerGPSCoastKm, 1, observerPostnummerCapKm} {
				want := int32(-1)
				for i := range li.features {
					if dist[i] <= capKm && (want < 0 || dist[i] < dist[want] || (dist[i] == dist[want] && dagiPrecedes(&li.features[i], &li.features[want]))) {
						want = int32(i)
					}
				}
				if got := li.nearest(lat, lon, x, y, capKm, idx.quantum); got != want {
					t.Errorf("layer %v (%.5f, %.5f) cap %v km: nearest %d, full scan %d", l, lat, lon, capKm, got, want)
				}
			}
		}
	}
}

// The owner guide (#1197 M5, #1318 review N1) names the grouped postnumre
// and quotes "≈ 1050 København K": the asset's street-postcode groups are
// exactly these three names, keyed by their lowest code.
func TestDagiStreetGroupNames(t *testing.T) {
	li := &dagiTestIndex(t).layers[DagiPostnummer]
	got := map[string]string{}
	for key, members := range li.groups {
		got[key] = li.features[members[0]].area.Name
	}
	want := map[string]string{"1050": "København K", "1550": "København V", "1800": "Frederiksberg C"}
	if !reflect.DeepEqual(got, want) {
		t.Errorf("street-postcode groups = %v, want %v (update docs/user-guide/owner-guide.md)", got, want)
	}
}
