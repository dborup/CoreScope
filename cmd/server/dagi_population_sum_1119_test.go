package main

// #1034 M2 fix round on PR #1119: landsdel and region populations summed
// from their kommuner (the map's tooltip shows a population on every
// layer), and the population source's per-table StatBank links (review F8
// on #1117).

import (
	"strings"
	"testing"
)

// kommuneParents1119 is, per kommunekode, the landsdel and region key an
// inside point of the kommune lies in. The oracle samples a grid over the
// kommune's bounding box and takes the first point the kommune layer itself
// places in that kommune: independent of the code's interior-point search
// and of the asset's region field.
func kommuneParents1119(t *testing.T, idx *dagiIndex) (landsdel, region map[string]string) {
	t.Helper()
	landsdel, region = map[string]string{}, map[string]string{}
	kl := &idx.layers[DagiKommune]
	for fi := range kl.features {
		f := &kl.features[fi]
		const n = 60
		found := false
		for i := 0; i < n && !found; i++ {
			for j := 0; j < n && !found; j++ {
				x := f.minX + (f.maxX-f.minX)*(float64(j)+0.5)/n
				y := f.minY + (f.maxY-f.minY)*(float64(i)+0.5)/n
				if kl.find(x, y) != int32(fi) {
					continue
				}
				found = true
				if li := idx.layers[DagiLandsdel].find(x, y); li >= 0 {
					landsdel[f.area.Code] = idx.layers[DagiLandsdel].features[li].key
				}
				if ri := idx.layers[DagiRegion].find(x, y); ri >= 0 {
					region[f.area.Code] = idx.layers[DagiRegion].features[ri].key
				}
			}
		}
		if !found {
			t.Fatalf("kommune %s: the oracle found no inside point", f.area.Code)
		}
	}
	return landsdel, region
}

func TestDagiAreaPopulationSummed1034(t *testing.T) {
	w := newWorld1002(t, cfg1002())
	idx := dagiTestIndex(t)
	kom, _, credit := populationFile1034(t)
	ld, rg := kommuneParents1119(t, idx)

	want := map[string]map[string]int{"landsdel": {}, "region": {}}
	for code, v := range kom {
		if k, ok := ld[code]; ok {
			want["landsdel"][k] += v
		}
		if k, ok := rg[code]; ok {
			want["region"][k] += v
		}
	}
	// Every kommune but Christiansø (outside the kommune division) lies in
	// a landsdel and a region; together they are all of Denmark.
	for code := range kom {
		if code == "0411" {
			continue
		}
		if ld[code] == "" || rg[code] == "" {
			t.Errorf("kommune %s: landsdel %q region %q", code, ld[code], rg[code])
		}
	}
	for layer, n := range map[string]int{"landsdel": 11, "region": 5} {
		resp := w.comparison(layer)
		if len(resp.Rows) != n {
			t.Fatalf("%s: %d rows, want %d", layer, len(resp.Rows), n)
		}
		if resp.Population == nil || resp.Population.Credit != credit {
			t.Errorf("%s: population source %+v, want the credit", layer, resp.Population)
		}
		total := 0
		for _, r := range resp.Rows {
			if r.Population == nil {
				t.Errorf("%s %s (%s): no population, want %d", layer, r.Code, r.Name, want[layer][r.Code])
				continue
			}
			total += *r.Population
			if *r.Population != want[layer][r.Code] || *r.Population <= 0 {
				t.Errorf("%s %s (%s): population %d, want the sum of its kommuner %d", layer, r.Code, r.Name, *r.Population, want[layer][r.Code])
			}
		}
		// FOLK1A 2026K1, All Denmark is 6,025,603; Christiansø (92) is
		// in no landsdel polygon unless the asset says so.
		if layer == "region" && total != 6025603 {
			t.Errorf("regions sum to %d, want 6,025,603", total)
		}
		if layer == "landsdel" && total != 6025603 && total != 6025603-kom["0411"] {
			t.Errorf("landsdele sum to %d", total)
		}
		// The overview carries the same value and the credit.
		ov := w.overview(resp.Param + "=" + resp.Rows[0].Code)
		if ov.Row.Population == nil || *ov.Row.Population != *resp.Rows[0].Population || ov.Population == nil {
			t.Errorf("%s overview: population %v source %+v", layer, ov.Row.Population, ov.Population)
		}
	}
	// Bornholm the landsdel is Bornholm the kommune (and Christiansø when
	// the landsdel polygon holds it).
	for _, r := range w.comparison("landsdel").Rows {
		if strings.Contains(r.Name, "Bornholm") {
			if *r.Population != kom["0400"] && *r.Population != kom["0400"]+kom["0411"] {
				t.Errorf("landsdel Bornholm %d, kommune 0400 is %d", *r.Population, kom["0400"])
			}
		}
	}
}

// A kommune missing from the table leaves its landsdel and region at the
// sum of the others; with no kommune at all, they have none (-1).
func TestDagiAreaPopulationSummedPartial1034(t *testing.T) {
	idx := dagiTestIndex(t)
	slots := dagiAreaSlotsFor(idx)
	full, err := dagiPopulationDefault()
	if err != nil {
		t.Fatal(err)
	}
	all := dagiSlotPopulations(idx, slots, full)
	none := dagiSlotPopulations(idx, slots, &dagiPopulation{})
	part := &dagiPopulation{kommune: map[string]int{}}
	for k, v := range full.kommune {
		if k != "0751" { // Aarhus: Region Midtjylland, landsdel Østjylland
			part.kommune[k] = v
		}
	}
	got := dagiSlotPopulations(idx, slots, part)
	for _, l := range []DagiLayer{DagiLandsdel, DagiRegion} {
		lower := 0
		for _, si := range slots.byLayer[l] {
			if none[si] != -1 {
				t.Errorf("%s %s: %d with no table, want -1", l, slots.slots[si].key, none[si])
			}
			if d := all[si] - got[si]; d != 0 {
				if d != full.kommune["0751"] {
					t.Errorf("%s %s: off by %d without Aarhus", l, slots.slots[si].key, d)
				}
				lower++
			}
		}
		if lower != 1 {
			t.Errorf("%s: %d areas lost Aarhus, want 1", l, lower)
		}
	}
}

// Review F8 on #1117: the credit links to StatBank, per table, and each
// layer names the table its numbers come from.
func TestDagiPopulationTableLinks1034(t *testing.T) {
	w := newWorld1002(t, cfg1002())
	want := map[string]string{
		"kommune": "FOLK1A", "landsdel": "FOLK1A", "region": "FOLK1A", "postnummer": "POSTNR1",
	}
	for layer, id := range want {
		src := w.comparison(layer).Population
		if src == nil {
			t.Fatalf("%s: no population source", layer)
		}
		if len(src.TableLinks) != 1 {
			t.Fatalf("%s: table links %+v, want one", layer, src.TableLinks)
		}
		l := src.TableLinks[0]
		if l.ID != id || l.URL != "https://www.statistikbanken.dk/"+id || l.Period == "" {
			t.Errorf("%s: table link %+v, want %s at its StatBank URL", layer, l, id)
		}
		if len(src.Tables) != 2 {
			t.Errorf("%s: tables %v, want both (unchanged)", layer, src.Tables)
		}
	}
	// A table URL that is not http(s) is dropped, the table kept.
	p, err := parseDagiPopulation([]byte(`{"format":"corescope-dagi-population/1","credit":"x","kommune":{"0101":1},
		"tables":[{"id":"FOLK1A","time":"2026K1","layer":"kommune","url":"javascript:alert(1)"},
		{"id":"POSTNR1","time":"2026","layer":"postnummer","url":"https://www.statistikbanken.dk/POSTNR1"}]}`))
	if err != nil {
		t.Fatal(err)
	}
	if got := p.source.linksFor(DagiKommune); len(got) != 0 {
		t.Errorf("a javascript: table URL kept: %+v", got)
	}
	if got := p.source.linksFor(DagiPostnummer); len(got) != 1 || got[0].URL != "https://www.statistikbanken.dk/POSTNR1" {
		t.Errorf("postnummer links %+v", got)
	}
}
