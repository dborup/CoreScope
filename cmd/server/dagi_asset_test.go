package main

// #740 M1 — the checked-in DAGI asset: counts, provenance and credit, valid
// rings, areas, size budget, and the topology the build promises (no
// overlaps, no gaps between neighbours, every kommune inside its region).

import (
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"encoding/hex"
	"math"
	"strings"
	"testing"

	"github.com/meshcore-analyzer/dagi"
	"github.com/meshcore-analyzer/dhm"
)

// dagiAssetSHA256 pins the generated files. Regenerating them with
// scripts/build-dagi.py is the only way they change; update these then.
var dagiAssetSHA256 = map[DagiLayer]string{
	DagiKommune:    "93b2c20950304ca48c7f500606281cd7508bcf031203148ecc384edea863d5a9",
	DagiLandsdel:   "5bdd1f303855b592c7d761a55cee6ef1c239d9d45b9f01ada8036b6ca770d781",
	DagiRegion:     "68f89cb01343201f8952644e7a405d48042c1f1de28093c91e1d6dad124092fb",
	DagiPostnummer: "774837b6a1fd94633d16a0853ccb61f688aa404b1c46bb7b39258ade190f1dd5",
}

// The #740 budget: per layer at most 400 KB raw and 150 KB gzipped on the
// wire (the server compresses at gzip.DefaultCompression, compress.go).
// Postnummer has its own since it is clipped to land (owner decision
// 2026-11-29): its coast is the kommune coast at the kommune's 60 m, which
// takes it to 471 KiB raw / 169 KiB gzipped in generation 271. The client
// never fetches a whole layer, only one selected area
// (/api/config/dagi/polygons?layer=&code=).
const (
	dagiMaxRawBytes  = 400 * 1024
	dagiMaxGzipBytes = 150 * 1024

	dagiPostnrMaxRawBytes  = 520 * 1024
	dagiPostnrMaxGzipBytes = 190 * 1024
)

func TestDagiAssetCountsAndProvenance(t *testing.T) {
	want := map[DagiLayer]struct {
		entity   string
		features int
	}{
		DagiKommune:    {"Kommuneinddeling", 99}, // 98 kommuner + Christiansø
		DagiLandsdel:   {"Landsdel", 11},
		DagiRegion:     {"Regionsinddeling", 5},
		DagiPostnummer: {"Postnummerinddeling", 1089},
	}
	for l := DagiLayer(0); l < dagiLayerCount; l++ {
		f := dagiTestAsset(t, l)
		w := want[l]
		if len(f.Features) != w.features || f.Source.Features != w.features {
			t.Errorf("%s: %d features (source %d), want %d", l, len(f.Features), f.Source.Features, w.features)
		}
		src := f.Source
		if src.Register != "DAGI" || src.Entity != w.entity || src.Generation != 271 || src.TypeOfData != "Current" ||
			src.Downloaded != "2026-11-26" || len(src.SHA256) != 64 ||
			src.File != "DAGI_V4_"+w.entity+"_TotalDownload_gpkg_Current_271.gpkg" {
			t.Errorf("%s: source = %+v", l, src)
		}
		if f.Format != dagiFormat || f.Layer != l.String() || f.Quantum != 1e-5 {
			t.Errorf("%s: format %q layer %q quantum %v", l, f.Format, f.Layer, f.Quantum)
		}
		// The recorded accuracy: 60 m for the shared kommune/landsdel/
		// region topology, 225 m for postnummer, never exceeded.
		tol := 60.0
		if l == DagiPostnummer {
			tol = 225
		}
		if f.Simplify.ToleranceM != tol || !(f.Simplify.MaxDeviationM > 0) || f.Simplify.MaxDeviationM > tol {
			t.Errorf("%s: simplify %+v, want tolerance %v m and a deviation within it", l, f.Simplify, tol)
		}
	}
	// Exactly one area outside the kommune division: Christiansø, in Region
	// Hovedstaden. The 98 others are the kommuner.
	var outside []string
	for _, f := range dagiTestAsset(t, DagiKommune).Features {
		if f.OutsideKommune {
			outside = append(outside, f.Code+" "+f.Name+" "+f.Region)
		}
	}
	if len(outside) != 1 || outside[0] != "0411 Christiansø 1084" {
		t.Errorf("outside the kommune division: %v, want [0411 Christiansø 1084]", outside)
	}
	street := 0
	for _, f := range dagiTestAsset(t, DagiPostnummer).Features {
		if f.Street {
			street++
		}
	}
	if street != 486 {
		t.Errorf("street postcodes = %d, want 486", street)
	}
}

// The credit Dataforsyningen's terms require (#733 wording: owner, dataset,
// licence, changed), the fetch month, and the links, in every file.
func TestDagiAssetCredit(t *testing.T) {
	const credit = "Indeholder data fra Klimadatastyrelsen, DAGI, november 2026, CC BY 4.0 — data bearbejdet"
	for l := DagiLayer(0); l < dagiLayerCount; l++ {
		f := dagiTestAsset(t, l)
		if f.Credit != credit {
			t.Errorf("%s: credit %q, want %q", l, f.Credit, credit)
		}
		if f.Owner != "Klimadatastyrelsen" || f.License != "CC BY 4.0" ||
			f.LicenseURL != "https://creativecommons.org/licenses/by/4.0/" ||
			f.TermsURL != "https://dataforsyningen.dk/terms" ||
			!strings.HasPrefix(f.Dataset, "DAGI") {
			t.Errorf("%s: owner %q dataset %q licence %q %q terms %q", l, f.Owner, f.Dataset, f.License, f.LicenseURL, f.TermsURL)
		}
	}
	// #1031: the old terms (/Vilkaar) and dataset (/data/3901) pages are 404; no
	// dataset page exists on dataforsyningen.dk, so none is linked.
	for l := DagiLayer(0); l < dagiLayerCount; l++ {
		raw, err := dagiAssets.ReadFile("dagi/dagi-" + l.String() + ".json")
		if err != nil {
			t.Fatal(err)
		}
		for _, dead := range []string{"datasetUrl", "/data/3901", "/Vilkaar"} {
			if bytes.Contains(raw, []byte(dead)) {
				t.Errorf("%s: the asset still carries a dead dataset or terms link (%q)", l, dead)
			}
		}
	}
	if idx := dagiTestIndex(t); idx.credit != credit {
		t.Errorf("index credit = %q", idx.credit)
	}
}

// Every ring has at least three distinct vertices, no repeated consecutive
// vertex (closing included), and lies in Denmark's land area: postnummer
// too, since it is clipped to land (TestDagiPostnummerOutlineOnLand).
func TestDagiAssetRingsValid(t *testing.T) {
	for l := DagiLayer(0); l < dagiLayerCount; l++ {
		minX, maxX, minY, maxY := int64(800000), int64(1530000), int64(5450000), int64(5800000)
		for _, f := range dagiTestAsset(t, l).Features {
			for ri, r := range f.Rings {
				var x, y int64
				var pts [][2]int64
				seen := map[[2]int64]bool{}
				for i := 0; i+1 < len(r); i += 2 {
					x, y = x+r[i], y+r[i+1]
					pts = append(pts, [2]int64{x, y})
					seen[[2]int64{x, y}] = true
					if x < minX || x > maxX || y < minY || y > maxY {
						t.Errorf("%s %s ring %d: vertex (%d, %d) outside Denmark", l, f.Code, ri, x, y)
					}
				}
				if len(r)%2 != 0 || len(seen) < 3 {
					t.Errorf("%s %s ring %d: %d values, %d distinct vertices", l, f.Code, ri, len(r), len(seen))
				}
				for i := range pts {
					if pts[i] == pts[(i+1)%len(pts)] {
						t.Errorf("%s %s ring %d: vertex %d repeated", l, f.Code, ri, i)
					}
				}
			}
			if !(f.AreaM2 > 0) {
				t.Errorf("%s %s: area %v", l, f.Code, f.AreaM2)
			}
		}
	}
}

// dagiAreaShare bounds, per layer, how far a feature's areaM2 may be from
// the area of its own simplified rings, as a share of P·tol: P the
// simplified perimeter, tol the layer's recorded Douglas-Peucker tolerance.
// Every dropped source vertex lies within tol of the chord that replaced
// it, so what a chord adds or removes lies in a band tol wide beside it,
// and P·tol is the worst case: every sliver on the same side. Real borders
// wiggle both ways and mostly cancel. In generation 271 the largest share
// is 0.094 for kommune (Solrød), 0.054 landsdel, 0.050 region and 0.26
// postnummer (2600 Glostrup; street postcodes peak at 0.18), and the
// bounds below are two to three times that. Because the bound grows with
// the perimeter, not the area, a small feature gets the looser bound it
// needs, and a rebuild at another tolerance moves it with toleranceM.
var dagiAreaShare = [dagiLayerCount]float64{
	DagiKommune:    0.25,
	DagiLandsdel:   0.25,
	DagiRegion:     0.25,
	DagiPostnummer: 0.5,
}

// A street postcode (a city block, median 9,800 m²) is far smaller than
// its P·tol at 225 m (about 90,000 m²), so one by one only a gross error
// shows. Together the 486 must agree within dagiStreetAreaRel (generation
// 271: −0.74 %), and every layer's total within dagiLayerAreaRel (at most
// +0.04 %: the slivers cancel over a whole layer).
const (
	dagiStreetAreaRel = 0.02
	dagiLayerAreaRel  = 0.002
)

// dagiTestArea is the even-odd area (m²) and the perimeter (m) of a
// feature's simplified rings in EPSG:25832, the plane the build measured
// areaM2 in (scripts/build-dagi.py source_area_m2), so the projection
// cancels and only the simplification is left. The rings of one feature
// never cross, so the even-odd area is each ring's area, negative for a
// hole: a ring inside an odd number of the feature's other rings.
func dagiTestArea(t testing.TB, f dagiAssetFeature, quantum float64) (area, perim float64) {
	t.Helper()
	rings := make([][][2]int64, len(f.Rings))
	owners := map[[2]int64]int{} // rings per vertex
	for i, r := range f.Rings {
		var x, y int64
		seen := map[[2]int64]bool{}
		for j := 0; j+1 < len(r); j += 2 {
			x, y = x+r[j], y+r[j+1]
			v := [2]int64{x, y}
			rings[i] = append(rings[i], v)
			if !seen[v] {
				seen[v] = true
				owners[v]++
			}
		}
	}
	for i, r := range rings {
		pts := make([][2]float64, len(r))
		for j, v := range r {
			e, n := dhm.ToUTM32(float64(v[1])*quantum, float64(v[0])*quantum)
			pts[j] = [2]float64{e, n}
		}
		var a float64
		o := pts[0] // shoelace relative to a vertex keeps the products small
		for j, p := range pts {
			q := pts[(j+1)%len(pts)]
			a += (p[0]-o[0])*(q[1]-o[1]) - (q[0]-o[0])*(p[1]-o[1])
			perim += math.Hypot(q[0]-p[0], q[1]-p[1])
		}
		a = math.Abs(a) / 2
		// The depth, at a vertex no other ring has.
		depth := -1
		for _, v := range r {
			if owners[v] == 1 {
				depth = 0
				for k := range rings {
					if k != i && dagiTestInRing(rings[k], v) {
						depth++
					}
				}
				break
			}
		}
		if depth < 0 {
			t.Fatalf("%s ring %d: every vertex is on another ring", f.Code, i)
		}
		if depth%2 == 1 {
			a = -a
		}
		area += a
	}
	return area, perim
}

// dagiTestInRing reports whether p is strictly inside ring r (even-odd).
func dagiTestInRing(r [][2]int64, p [2]int64) bool {
	x, y := float64(p[0]), float64(p[1])
	in := false
	for k, a := range r {
		b := r[(k+1)%len(r)]
		ax, ay, bx, by := float64(a[0]), float64(a[1]), float64(b[0]), float64(b[1])
		if (ay > y) != (by > y) && x < ax+(y-ay)*(bx-ax)/(by-ay) {
			in = !in
		}
	}
	return in
}

// dagiTestLayerAreas is dagiTestArea for every feature of the layer, in
// file order.
func dagiTestLayerAreas(t testing.TB, l DagiLayer) (file dagiAssetFile, area, perim []float64) {
	t.Helper()
	file = dagiTestAsset(t, l)
	area, perim = make([]float64, len(file.Features)), make([]float64, len(file.Features))
	for i, f := range file.Features {
		area[i], perim[i] = dagiTestArea(t, f, file.Quantum)
	}
	return file, area, perim
}

// areaM2 is the layer's border precedence (dagiPrecedes), and nothing else
// derives it, so every feature's is checked against its own geometry
// (dagiAreaShare), the street postcodes and each layer as a whole.
func TestDagiAssetAreaMatchesGeometry(t *testing.T) {
	for l := DagiLayer(0); l < dagiLayerCount; l++ {
		file, area, perim := dagiTestLayerAreas(t, l)
		tol := file.Simplify.ToleranceM
		var recorded, measured, streetRecorded, streetMeasured, worst float64
		worstCode, streets := "", 0
		for i, f := range file.Features {
			share := math.Abs(area[i]-f.AreaM2) / (perim[i] * tol)
			if share > worst {
				worst, worstCode = share, f.Code
			}
			if !(share <= dagiAreaShare[l]) {
				t.Errorf("%s %s %s: areaM2 %.0f, its rings %.0f m² (%+.2f %%), %.3f of perimeter × %g m, bound %g",
					l, f.Code, f.Name, f.AreaM2, area[i], 100*(area[i]/f.AreaM2-1), share, tol, dagiAreaShare[l])
			}
			recorded += f.AreaM2
			measured += area[i]
			if f.Street {
				streets++
				streetRecorded += f.AreaM2
				streetMeasured += area[i]
			}
		}
		t.Logf("%-10s areaM2 %.3f km², rings %.3f km² (%+.3f %%); largest share %.3f (%s)",
			l, recorded/1e6, measured/1e6, 100*(measured/recorded-1), worst, worstCode)
		if d := measured/recorded - 1; !(math.Abs(d) <= dagiLayerAreaRel) {
			t.Errorf("%s: rings total %.3f km², areaM2 total %.3f km² (%+.3f %%), bound %g %%",
				l, measured/1e6, recorded/1e6, 100*d, 100*dagiLayerAreaRel)
		}
		if streets > 0 {
			d := streetMeasured/streetRecorded - 1
			t.Logf("%-10s %d street postcodes: areaM2 %.4f km², rings %.4f km² (%+.2f %%)",
				l, streets, streetRecorded/1e6, streetMeasured/1e6, 100*d)
			if !(math.Abs(d) <= dagiStreetAreaRel) {
				t.Errorf("%s: street postcodes' rings total %.4f km², areaM2 total %.4f km² (%+.2f %%), bound %g %%",
					l, streetMeasured/1e6, streetRecorded/1e6, 100*d, 100*dagiStreetAreaRel)
			}
		}
	}
}

// Kommune, landsdel and region tile the same land (landsdele and regions
// are unions of kommuner), so their areaM2 sums agree, up to areaM2's
// rounding to whole m² (half a m² per feature), and so do the regions'
// with their own kommuner. Their simplified rings share every arc, so the
// measured totals agree to float rounding. Each total is Denmark's land,
// about 43,000 km²; postnummer too, clipped to land (before the clip DAGI's
// sea made it 147,662 km²; TestDagiPostnummerLandArea bounds it tighter).
func TestDagiAssetAreaSums(t *testing.T) {
	var recorded, measured [dagiLayerCount]float64
	var count [dagiLayerCount]int
	files := [dagiLayerCount]dagiAssetFile{}
	for l := DagiLayer(0); l < dagiLayerCount; l++ {
		file, area, _ := dagiTestLayerAreas(t, l)
		files[l], count[l] = file, len(file.Features)
		for i, f := range file.Features {
			recorded[l] += f.AreaM2
			measured[l] += area[i]
		}
	}
	for _, l := range []DagiLayer{DagiLandsdel, DagiRegion} {
		if d := recorded[l] - recorded[DagiKommune]; !(math.Abs(d) <= 0.5*float64(count[l]+count[DagiKommune])) {
			t.Errorf("%s areaM2 total differs from kommune's by %.0f m²", l, d)
		}
		if d := measured[l]/measured[DagiKommune] - 1; !(math.Abs(d) <= 1e-9) {
			t.Errorf("%s rings total %.3f km², kommune's %.3f km²", l, measured[l]/1e6, measured[DagiKommune]/1e6)
		}
	}
	byRegion, kommuner := map[string]float64{}, map[string]int{}
	for _, k := range files[DagiKommune].Features {
		byRegion[k.Region] += k.AreaM2
		kommuner[k.Region]++
	}
	for _, r := range files[DagiRegion].Features {
		if d := byRegion[r.Code] - r.AreaM2; !(math.Abs(d) <= 0.5*float64(kommuner[r.Code]+1)) {
			t.Errorf("region %s %s: areaM2 %.0f, its %d kommuner %.0f (%+.0f m²)",
				r.Code, r.Name, r.AreaM2, kommuner[r.Code], byRegion[r.Code], d)
		}
	}
	for l := DagiLayer(0); l < dagiLayerCount; l++ {
		lo, hi := 42000.0, 44000.0 // km²
		if km2 := recorded[l] / 1e6; !(km2 >= lo && km2 <= hi) {
			t.Errorf("%s: areaM2 total %.0f km², want %g–%g km² for Denmark", l, km2, lo, hi)
		}
	}
}

// The size budget, measured as the server would send it, and the pinned
// checksums.
func TestDagiAssetSizeBudget(t *testing.T) {
	for l := DagiLayer(0); l < dagiLayerCount; l++ {
		raw, err := dagiAssets.ReadFile("dagi/dagi-" + l.String() + ".json")
		if err != nil {
			t.Fatal(err)
		}
		var buf bytes.Buffer
		zw, _ := gzip.NewWriterLevel(&buf, gzip.DefaultCompression)
		zw.Write(raw)
		zw.Close()
		t.Logf("%-10s %7d B raw, %6d B gzip", l, len(raw), buf.Len())
		maxRaw, maxGzip := dagiMaxRawBytes, dagiMaxGzipBytes
		if l == DagiPostnummer {
			maxRaw, maxGzip = dagiPostnrMaxRawBytes, dagiPostnrMaxGzipBytes
		}
		if len(raw) > maxRaw || buf.Len() > maxGzip {
			t.Errorf("%s: %d B raw / %d B gzip, budget %d / %d", l, len(raw), buf.Len(), maxRaw, maxGzip)
		}
		sum := sha256.Sum256(raw)
		if got := hex.EncodeToString(sum[:]); got != dagiAssetSHA256[l] {
			t.Errorf("%s: sha256 %s, pinned %s (regenerated? update dagiAssetSHA256)", l, got, dagiAssetSHA256[l])
		}
	}
}

// dagiTestMatches is every feature of the layer that holds (x, y).
func dagiTestMatches(li *dagiLayerIndex, x, y float64) []int32 {
	cx, cy := dagiCell(x)-li.MinCX, dagiCell(y)-li.MinCY
	if cx < 0 || cy < 0 || cx >= li.NX || cy >= li.NY {
		return nil
	}
	var out []int32
	for _, i := range li.Cells[cy*li.NX+cx] {
		if li.features[i].Contains(x, y) {
			out = append(out, i)
		}
	}
	return out
}

// dagiTestOnBoundary reports whether (x, y) is on an edge of f.
func dagiTestOnBoundary(f *dagiFeature, x, y float64) bool {
	for i := range f.Segs {
		if dagi.OnSegment(&f.Segs[i], x, y) {
			return true
		}
	}
	return false
}

// Exact: no vertex of a feature lies strictly inside another feature of the
// same layer (on its border is how neighbours meet), so the simplification
// swallowed no islet and no stretch of coast.
func TestDagiAssetNoVertexInsideNeighbour(t *testing.T) {
	idx := dagiTestIndex(t)
	for l := DagiLayer(0); l < dagiLayerCount; l++ {
		li := &idx.layers[l]
		bad := 0
		for i := range li.features {
			f := &li.features[i]
			for _, s := range f.Segs {
				for _, j := range dagiTestMatches(li, s.X0, s.Y0) {
					if j != int32(i) && !dagiTestOnBoundary(&li.features[j], s.X0, s.Y0) {
						if bad++; bad <= 5 {
							t.Errorf("%s: vertex (%v, %v) of %s lies inside %s", l, s.X0, s.Y0, f.area.Code, li.features[j].area.Code)
						}
					}
				}
			}
		}
		if bad > 0 {
			t.Errorf("%s: %d vertices inside a neighbour", l, bad)
		}
	}
}

// Exact: every vertex of a kommune is in its own region (border included).
// With the shared arcs and no vertex inside a neighbour, the kommune lies
// in its region.
func TestDagiAssetKommuneInsideItsRegion(t *testing.T) {
	idx := dagiTestIndex(t)
	regions := &idx.layers[DagiRegion]
	for _, k := range idx.layers[DagiKommune].features {
		ri, ok := regions.byCode[k.region]
		if !ok {
			t.Errorf("kommune %s: region %q unknown", k.area.Code, k.region)
			continue
		}
		r := &regions.features[ri]
		out := 0
		for _, s := range k.Segs {
			if !r.Contains(s.X0, s.Y0) {
				out++
			}
		}
		if out > 0 {
			t.Errorf("kommune %s %s: %d of %d vertices outside region %s", k.area.Code, k.area.Name, out, len(k.Segs), k.region)
		}
	}
}

// Sampled on a grid over Denmark (0.02° x 0.01°, about 1.39 km² a point):
// within a layer no point is in two features (no overlap), and the three
// nested layers have no gap against each other (a point in a region is in
// a kommune and a landsdel, and back). Each kommune's points share one
// landsdel and its own region. Postnummer is its own simplification, so
// against the kommuner its gap is measured and bounded instead.
func TestDagiAssetSampledOverlapAndGaps(t *testing.T) {
	idx := dagiTestIndex(t)
	const (
		step         = 2000.0 // units of x (0.02°); y uses half
		maxPostnrGap = 3      // sample points in a kommune with no postnummer
	)
	overlaps := [dagiLayerCount]int{}
	nestedGaps, regionMismatch, postnrGap, land := 0, 0, 0, 0
	kommuneLandsdel := map[int32]int32{}
	for y := 5450000.0 + step/4; y < 5800000; y += step / 2 {
		for x := 800000.0 + step/2; x < 1530000; x += step {
			var at [dagiLayerCount][]int32
			for l := range idx.layers {
				at[l] = dagiTestMatches(&idx.layers[l], x, y)
				if len(at[l]) > 1 {
					overlaps[l]++
				}
			}
			k, ld, r := len(at[DagiKommune]) > 0, len(at[DagiLandsdel]) > 0, len(at[DagiRegion]) > 0
			if k != ld || k != r {
				nestedGaps++
				continue
			}
			if !k {
				continue
			}
			land++
			kf := &idx.layers[DagiKommune].features[at[DagiKommune][0]]
			if idx.layers[DagiRegion].features[at[DagiRegion][0]].area.Code != kf.region {
				regionMismatch++
			}
			if prev, ok := kommuneLandsdel[at[DagiKommune][0]]; ok && prev != at[DagiLandsdel][0] {
				t.Errorf("kommune %s spans landsdele %s and %s", kf.area.Code,
					idx.layers[DagiLandsdel].features[prev].area.Code, idx.layers[DagiLandsdel].features[at[DagiLandsdel][0]].area.Code)
			}
			kommuneLandsdel[at[DagiKommune][0]] = at[DagiLandsdel][0]
			if len(at[DagiPostnummer]) == 0 {
				postnrGap++
			}
		}
	}
	t.Logf("land samples %d; overlaps %v; nested gaps %d; region mismatches %d; land without postnummer %d",
		land, overlaps, nestedGaps, regionMismatch, postnrGap)
	if land < 25000 {
		t.Errorf("only %d land samples: the grid missed Denmark", land)
	}
	for l, n := range overlaps {
		if n > 0 {
			t.Errorf("%s: %d sample points in two features", DagiLayer(l), n)
		}
	}
	if nestedGaps > 0 || regionMismatch > 0 {
		t.Errorf("nested layers: %d gaps, %d points in another region than their kommune's", nestedGaps, regionMismatch)
	}
	if postnrGap > maxPostnrGap {
		t.Errorf("%d land samples have no postnummer, tolerance %d", postnrGap, maxPostnrGap)
	}
	if len(kommuneLandsdel) < 98 {
		t.Errorf("only %d kommuner sampled", len(kommuneLandsdel))
	}
}

// dagiTestEdges counts every undirected edge of a layer.
func dagiTestEdges(t testing.TB, l DagiLayer) map[[4]int64]int {
	t.Helper()
	edges := map[[4]int64]int{}
	for _, f := range dagiTestAsset(t, l).Features {
		for _, r := range f.Rings {
			var x, y int64
			var pts [][2]int64
			for i := 0; i+1 < len(r); i += 2 {
				x, y = x+r[i], y+r[i+1]
				pts = append(pts, [2]int64{x, y})
			}
			for i, a := range pts {
				b := pts[(i+1)%len(pts)]
				if b[0] < a[0] || b[0] == a[0] && b[1] < a[1] {
					a, b = b, a
				}
				edges[[4]int64{a[0], a[1], b[0], b[1]}]++
			}
		}
	}
	return edges
}

// Exact: neighbours share their border edge for edge (no edge is used by
// more than two features), and kommune, landsdel and region have the same
// outer edges (coast and land border): an edge that only one kommune has
// is an edge that only one region has. A border simplified differently on
// its two sides, or a kommune border that does not meet its region's,
// leaves an unshared edge in one layer and not the other: a gap or an
// overlap of any size, which the sampled test below can miss.
func TestDagiAssetSharedBorders(t *testing.T) {
	outer := map[DagiLayer]map[[4]int64]bool{}
	for l := DagiLayer(0); l < dagiLayerCount; l++ {
		outer[l] = map[[4]int64]bool{}
		for e, n := range dagiTestEdges(t, l) {
			if n > 2 {
				t.Errorf("%s: edge %v used %d times", l, e, n)
			}
			if n == 1 {
				outer[l][e] = true
			}
		}
	}
	for _, l := range []DagiLayer{DagiLandsdel, DagiRegion} {
		diff := 0
		for e := range outer[DagiKommune] {
			if !outer[l][e] {
				diff++
			}
		}
		for e := range outer[l] {
			if !outer[DagiKommune][e] {
				diff++
			}
		}
		if diff > 0 {
			t.Errorf("kommune and %s outer edges differ by %d (of %d)", l, diff, len(outer[DagiKommune]))
		}
	}
	// Postnummer is clipped to land, so its outer edges are the kommune
	// coast and land border: a kommune outer edge itself, or a piece of
	// one from where a postnummer border meets it, which ends on that edge
	// or at the snapped crossing beside it (within 2 units, on land). The
	// land border with Germany (54.80–54.91 N) is postnummer's own border,
	// simplified on its own, as before. One anywhere else is a border its
	// two postcodes do not share, or sea.
	idx := dagiTestIndex(t)
	const cell int64 = 1000
	coast := map[[2]int64][][4]int64{}
	for e := range outer[DagiKommune] {
		for gx := e[0]/cell - 1; gx <= e[2]/cell+1; gx++ { // e[0] <= e[2] (dagiTestEdges)
			for gy := min64(e[1], e[3])/cell - 1; gy <= max64(e[1], e[3])/cell+1; gy++ {
				coast[[2]int64{gx, gy}] = append(coast[[2]int64{gx, gy}], e)
			}
		}
	}
	nearCoast := func(x, y float64) bool {
		for _, e := range coast[[2]int64{int64(x) / cell, int64(y) / cell}] {
			if dagiTestSegDist(x, y, e) <= 2 {
				return true
			}
		}
		return false
	}
	pieces := 0
	for e := range outer[DagiPostnummer] {
		if outer[DagiKommune][e] || float64(e[1]+e[3])/2 <= 5492000 {
			continue
		}
		pieces++
		ok := true
		for _, v := range [][2]float64{{float64(e[0]), float64(e[1])}, {float64(e[2]), float64(e[3])},
			{float64(e[0]+e[2]) / 2, float64(e[1]+e[3]) / 2}} {
			if idx.layers[DagiKommune].find(v[0], v[1]) < 0 || !nearCoast(v[0], v[1]) {
				ok = false
			}
		}
		if !ok {
			t.Errorf("postnummer outer edge at (%v, %v) is not on the coast", float64(e[1]+e[3])/2e5, float64(e[0]+e[2])/2e5)
		}
	}
	t.Logf("outer edges: kommune %d, landsdel %d, region %d, postnummer %d (%d of them pieces of a coast edge)",
		len(outer[DagiKommune]), len(outer[DagiLandsdel]), len(outer[DagiRegion]), len(outer[DagiPostnummer]), pieces)
}

// dagiTestSegDist is the distance from (x, y) to the segment e (x0, y0, x1,
// y1), in units.
func dagiTestSegDist(x, y float64, e [4]int64) float64 {
	ax, ay, bx, by := float64(e[0]), float64(e[1]), float64(e[2]), float64(e[3])
	dx, dy := bx-ax, by-ay
	t := 0.0
	if l2 := dx*dx + dy*dy; l2 > 0 {
		t = math.Max(0, math.Min(1, ((x-ax)*dx+(y-ay)*dy)/l2))
	}
	return math.Hypot(x-ax-t*dx, y-ay-t*dy)
}

func min64(a, b int64) int64 {
	if a < b {
		return a
	}
	return b
}

func max64(a, b int64) int64 {
	if a > b {
		return a
	}
	return b
}
