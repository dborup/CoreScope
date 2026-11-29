package main

// #740 owner decision 2026-11-29: postnumre are clipped to land. DAGI's
// Postnummerinddeling covers the Danish sea as well (generation 271:
// 147,662 km² against 43,058 km² of kommuner; 7673 Harboøre 2,089 km², 6960
// Hvide Sande 9,832 km²), so the Map's outline of a selected postnummer ran
// far into the North Sea and its areaM2 was mostly sea. scripts/build-dagi.py
// intersects every postnummer with the union of the simplified kommune rings
// (clip_postnummer), so its coast is the kommune coast.

import (
	"math"
	"sort"
	"testing"
)

// dagiPostnrLandRel bounds the postnummer areaM2 total against the kommune
// total. Generation 271 after the clip: +0.03 %. Postnumre tile the land
// up to their own simplification (225 m inland), so a few per mille either
// way is normal; the sea alone was +243 %.
const dagiPostnrLandRel = 0.02

// dagiCoastPostnrGap pins the coast samples (TestDagiPostnummerCoast) that
// are in a kommune and in no postnummer. They are the postnummer layer's own
// gaps against the kommune coast (225 m against 60 m simplification), the
// same before the clip as after it (generation 271: 91 of 35,329): the
// clip never takes land a postnummer had.
const dagiCoastPostnrGap = 91

func TestDagiPostnummerLandArea(t *testing.T) {
	kommune, post := dagiTestAsset(t, DagiKommune), dagiTestAsset(t, DagiPostnummer)
	var kTotal, pTotal float64
	kArea := map[string]float64{}
	for _, f := range kommune.Features {
		kArea[f.Code] = f.AreaM2
		kTotal += f.AreaM2
	}
	byCode := map[string]dagiAssetFeature{}
	for _, f := range post.Features {
		pTotal += f.AreaM2
		byCode[f.Code] = f
	}
	t.Logf("areaM2 totals: kommune %.0f km², postnummer %.0f km² (%+.2f %%)", kTotal/1e6, pTotal/1e6, 100*(pTotal/kTotal-1))
	if d := pTotal/kTotal - 1; !(math.Abs(d) <= dagiPostnrLandRel) {
		t.Errorf("postnummer areaM2 total %.0f km², kommune %.0f km² (%+.2f %%), bound ±%g %%",
			pTotal/1e6, kTotal/1e6, 100*d, 100*dagiPostnrLandRel)
	}
	// The owner's report: these reached far into the North Sea. Each is now
	// at most its land: the kommune it lies in, and the size of its land
	// with a margin (generation 271: 39, 306 and 38 km²).
	for _, c := range []struct {
		code, kommune string
		maxKm2        float64
	}{
		{"7673", "0665", 50},  // Harboøre, in Lemvig kommune; was 2,089 km²
		{"7620", "0665", 350}, // Lemvig; was 3,194 km²
		{"6960", "0760", 50},  // Hvide Sande, in Ringkøbing-Skjern; was 9,832 km²
	} {
		f, ok := byCode[c.code]
		if !ok {
			t.Errorf("postnummer %s missing", c.code)
			continue
		}
		t.Logf("%s %s: %.1f km² (kommune %s %.0f km²)", f.Code, f.Name, f.AreaM2/1e6, c.kommune, kArea[c.kommune]/1e6)
		if !(f.AreaM2 > 0 && f.AreaM2 <= c.maxKm2*1e6 && f.AreaM2 < kArea[c.kommune]) {
			t.Errorf("postnummer %s %s: %.1f km², want at most %g km² and under kommune %s (%.0f km²)",
				f.Code, f.Name, f.AreaM2/1e6, c.maxKm2, c.kommune, kArea[c.kommune]/1e6)
		}
	}
}

// Every postnummer vertex is on land: in a kommune or on its coast. That
// is the outline the Map draws (7673 Harboøre and 7620 Lemvig no longer run
// into the North Sea). A clipped border's crossing of the coast is snapped
// to the grid point beside it on the land side, so it is inside a kommune
// too.
func TestDagiPostnummerOutlineOnLand(t *testing.T) {
	idx := dagiTestIndex(t)
	kl := &idx.layers[DagiKommune]
	off := map[string]int{}
	total := 0
	for _, f := range dagiTestAsset(t, DagiPostnummer).Features {
		for _, r := range f.Rings {
			var x, y int64
			for i := 0; i+1 < len(r); i += 2 {
				x, y = x+r[i], y+r[i+1]
				total++
				if kl.find(float64(x), float64(y)) < 0 {
					off[f.Code]++
				}
			}
		}
	}
	codes := make([]string, 0, len(off))
	n := 0
	for c, k := range off {
		codes = append(codes, c)
		n += k
	}
	sort.Strings(codes)
	t.Logf("%d postnummer vertices, %d off land", total, n)
	if off["7673"] > 0 || off["7620"] > 0 {
		t.Errorf("7673 Harboøre: %d vertices off land, 7620 Lemvig: %d", off["7673"], off["7620"])
	}
	if n > 0 {
		if len(codes) > 10 {
			codes = codes[:10]
		}
		t.Errorf("%d postnummer vertices off land, in %v…", n, codes)
	}
}

// Sampled beside every kommune coast edge (an edge only one kommune has;
// the land border with Germany too), at its midpoint: inland at 3 and 30
// units (about 2–3 m and 20–30 m), off the coast at 50 units. Inland, a
// position in a kommune still has a postnummer, apart from the pinned gaps
// the postnummer simplification has always had (dagiCoastPostnrGap): a node
// on a pier, a harbour or a beach keeps its postnummer. Off the coast,
// where no kommune is, there is no postnummer either (it had one before
// the clip; a node at sea gets none).
func TestDagiPostnummerCoast(t *testing.T) {
	idx := dagiTestIndex(t)
	kl, pl := &idx.layers[DagiKommune], &idx.layers[DagiPostnummer]
	var edges [][4]int64
	for e, n := range dagiTestEdges(t, DagiKommune) {
		if n == 1 {
			edges = append(edges, e)
		}
	}
	sort.Slice(edges, func(i, j int) bool {
		a, b := edges[i], edges[j]
		for k := range a {
			if a[k] != b[k] {
				return a[k] < b[k]
			}
		}
		return false
	})
	inland, gaps, offshore, wet := 0, 0, 0, 0
	for _, e := range edges {
		mx, my := float64(e[0]+e[2])/2, float64(e[1]+e[3])/2
		dx, dy := float64(e[2]-e[0]), float64(e[3]-e[1])
		l := math.Hypot(dx, dy)
		nx, ny := -dy/l, dx/l
		// The land side: the kommune is on one side of its coast edge.
		if kl.find(mx+3*nx, my+3*ny) < 0 {
			nx, ny = -nx, -ny
		}
		for _, d := range []float64{3, 30} {
			x, y := mx+d*nx, my+d*ny
			if kl.find(x, y) < 0 {
				continue // a spit narrower than d
			}
			inland++
			if pl.find(x, y) < 0 {
				gaps++
			}
		}
		x, y := mx-50*nx, my-50*ny
		if kl.find(x, y) >= 0 {
			continue // a strait narrower than 50 units
		}
		offshore++
		if pl.find(x, y) >= 0 {
			wet++
		}
	}
	t.Logf("coast edges %d: inland samples %d, without postnummer %d; offshore samples %d, with postnummer %d",
		len(edges), inland, gaps, offshore, wet)
	if inland < 30000 || offshore < 15000 {
		t.Errorf("only %d inland and %d offshore samples", inland, offshore)
	}
	if gaps > dagiCoastPostnrGap {
		t.Errorf("%d coastal land samples have no postnummer, pinned %d", gaps, dagiCoastPostnrGap)
	}
	if wet > 0 {
		t.Errorf("%d samples off the coast have a postnummer", wet)
	}
}
