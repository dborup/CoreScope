package main

// #1326 M3b: which DAGI areas a meshguide channel belongs to, worked out
// once per accepted file, never per request.
//
// The rule (plan for #1326 M3–M5, section 3):
//   - Scope "dk" is national: the channel shows for every area, and its
//     position (a placeholder at sea) is not used.
//   - A channel belongs to a kommune when its scope polygon covers at least
//     half of the kommune, or when its position lies in the kommune. The
//     polygons are meshguide's regions.json as vendored in
//     internal/scopeguide (#1035); a scope with no polygon there, or a
//     blank scope, gives the position alone.
//   - It covers a landsdel or region when its polygon covers at least half
//     of it. A town channel covers none; the ?area= filter still returns it
//     for the landsdel or region its kommuner lie in, so the card can fold
//     it into "and N local channels".
//
// "Covers" is measured on a grid of about 1 km over Denmark: the share of a
// kommune's grid points inside the polygon. The grid is built once per
// process (88 ms measured in the plan); each file then costs a lookup per
// channel. Constants that may become config later (rule 8): the 50 % share
// and the grid step.

import (
	"errors"
	"fmt"
	"slices"
	"strings"
	"sync"

	"github.com/meshcore-analyzer/scopeguide"
)

const (
	meshguideNationalScope = "dk"
	// The coverage grid: about 1 km at Denmark's latitude.
	meshguideGridStepLat = 0.009
	meshguideGridStepLon = 0.016
)

// MeshguideAreas is where one channel belongs, as DAGI codes, sorted.
type MeshguideAreas struct {
	National  bool
	Kommuner  []string
	Landsdele []string
	Regions   []string
}

// meshguideCoverage is the per-kommune grid count, in total and inside each
// meshguide region polygon.
type meshguideCoverage struct {
	points int
	total  []int32            // per kommune feature
	hits   map[string][]int32 // region key → per kommune feature
	// pnTotal and pnKommune count the grid points per postnummer feature,
	// and per postnummer and kommune (key postnummer<<16 | kommune).
	pnTotal   []int32
	pnKommune map[int64]int32
}

// meshguidePostnummerMinShare is the share of a postnummer's grid points a
// kommune needs to count as one of the postnummer's kommuner, so a 225 m
// simplified border does not add a neighbour.
const meshguidePostnummerMinShare = 0.05

var meshguideCoverageCache struct {
	mu  sync.Mutex
	idx *dagiIndex
	cov *meshguideCoverage
}

// meshguideCoverageFor is idx's coverage grid, built on first use.
func meshguideCoverageFor(idx *dagiIndex) (*meshguideCoverage, error) {
	c := &meshguideCoverageCache
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.idx == idx && c.cov != nil {
		return c.cov, nil
	}
	cov, err := buildMeshguideCoverage(idx)
	if err != nil {
		return nil, err
	}
	c.idx, c.cov = idx, cov
	return cov, nil
}

// buildMeshguideCoverage counts the grid points of every kommune, and of
// every meshguide polygon in it.
func buildMeshguideCoverage(idx *dagiIndex) (*meshguideCoverage, error) {
	if idx == nil {
		return nil, errors.New("DAGI is off")
	}
	g, err := scopeguide.Load()
	if err != nil {
		return nil, err
	}
	kl, pl := &idx.layers[DagiKommune], &idx.layers[DagiPostnummer]
	cov := &meshguideCoverage{total: make([]int32, len(kl.features)), hits: map[string][]int32{},
		pnTotal: make([]int32, len(pl.features)), pnKommune: map[int64]int32{}}
	for lat := meshguideMinLat; lat <= meshguideMaxLat; lat += meshguideGridStepLat {
		for lon := meshguideMinLon; lon <= meshguideMaxLon; lon += meshguideGridStepLon {
			k := kl.find(lon/idx.quantum, lat/idx.quantum)
			if k < 0 {
				continue
			}
			cov.points++
			cov.total[k]++
			if p := pl.find(lon/idx.quantum, lat/idx.quantum); p >= 0 {
				cov.pnTotal[p]++
				cov.pnKommune[int64(p)<<16|int64(k)]++
			}
			for _, h := range g.RegionHits(lat, lon) {
				row := cov.hits[h]
				if row == nil {
					row = make([]int32, len(kl.features))
					cov.hits[h] = row
				}
				row[k]++
			}
		}
	}
	return cov, nil
}

// annotateMeshguideAreas sets l.Areas from idx's coverage grid.
func annotateMeshguideAreas(l *meshguideList, idx *dagiIndex) error {
	cov, err := meshguideCoverageFor(idx)
	if err != nil {
		return err
	}
	return annotateMeshguideAreasWith(l, idx, cov)
}

func annotateMeshguideAreasWith(l *meshguideList, idx *dagiIndex, cov *meshguideCoverage) error {
	if idx == nil || cov == nil {
		return errors.New("no area index")
	}
	kl := &idx.layers[DagiKommune]
	areas := make([]MeshguideAreas, len(l.Channels))
	for i := range l.Channels {
		c := &l.Channels[i]
		if c.Scope == meshguideNationalScope {
			areas[i].National = true
			continue
		}
		var ks []int32
		row := cov.hits[c.Scope] // nil for a blank scope or one with no polygon
		for k := range row {
			if cov.total[k] > 0 && row[k]*2 >= cov.total[k] {
				ks = append(ks, int32(k))
			}
		}
		if k := idx.locate(c.Lat, c.Lon)[DagiKommune]; k >= 0 && !slices.Contains(ks, k) {
			ks = append(ks, k)
		}
		a := &areas[i]
		for _, k := range ks {
			a.Kommuner = append(a.Kommuner, kl.features[k].area.Code)
		}
		if row != nil {
			a.Landsdele = meshguideCoveredParents(idx, cov, row, 0, DagiLandsdel)
			a.Regions = meshguideCoveredParents(idx, cov, row, 1, DagiRegion)
		}
		slices.Sort(a.Kommuner)
	}
	l.Areas = areas
	return nil
}

// meshguideCoveredParents is the landsdele (parent 0) or regions (parent 1)
// at least half of whose grid points lie in the polygon row, as codes.
func meshguideCoveredParents(idx *dagiIndex, cov *meshguideCoverage, row []int32, parent int, layer DagiLayer) []string {
	n := len(idx.layers[layer].features)
	in, all := make([]int32, n), make([]int32, n)
	for k, par := range idx.kommuneParent {
		in[par[parent]] += row[k]
		all[par[parent]] += cov.total[k]
	}
	var out []string
	for p := range all {
		if all[p] > 0 && in[p]*2 >= all[p] {
			out = append(out, idx.layers[layer].features[p].area.Code)
		}
	}
	slices.Sort(out)
	return out
}

// meshguidePostnummerKommuner is the kommune codes of the postnummer
// features m (a postnummer or a street-postcode group): those holding at
// least meshguidePostnummerMinShare of its grid points, plus those it has
// land in by the DAGI rule (postnummerKommuner). The grid finds an inland
// kommune the DAGI rule misses (0161 Glostrup in 2600); the DAGI rule finds
// a kommune of a postnummer too small for the grid (a street postcode).
func meshguidePostnummerKommuner(idx *dagiIndex, cov *meshguideCoverage, m []int32) []string {
	kl := &idx.layers[DagiKommune]
	var ks []int32
	for _, p := range m {
		for k := range kl.features {
			n := cov.pnKommune[int64(p)<<16|int64(k)]
			if n > 0 && float64(n) >= meshguidePostnummerMinShare*float64(cov.pnTotal[p]) && !slices.Contains(ks, int32(k)) {
				ks = append(ks, int32(k))
			}
		}
	}
	for _, k := range idx.postnummerKommuner[m[0]]() {
		if !slices.Contains(ks, k) {
			ks = append(ks, k)
		}
	}
	out := make([]string, len(ks))
	for i, k := range ks {
		out[i] = kl.features[k].area.Code
	}
	slices.Sort(out)
	return out
}

// meshguideAreaFilter is the ?area= filter: kommune:<kommunekode>,
// postnr:<postnummer>, landsdel:<landsdel id> or dkregion:<regionskode>.
// It keeps the national channels, the channels of the area's kommuner and,
// for a landsdel or region, the channels that cover it. name is the area's
// DAGI name, for the page's "Suggested for <name>" (#1326 M4).
func meshguideAreaFilter(idx *dagiIndex, area string) (keep func(MeshguideAreas) bool, name string, err error) {
	if idx == nil {
		return nil, "", errors.New("area needs DAGI, which is off")
	}
	kind, code, ok := strings.Cut(area, ":")
	if !ok || code == "" {
		return nil, "", fmt.Errorf("area %q: want kommune:, postnr:, landsdel: or dkregion: and a code", area)
	}
	kl := &idx.layers[DagiKommune]
	var kommuner []string // the area's kommune codes
	covers := ""          // a landsdel or region code a channel may cover
	var coversIn func(MeshguideAreas) []string
	switch kind {
	case "kommune":
		k, ok := kl.byCode[code]
		if !ok {
			return nil, "", fmt.Errorf("unknown kommune %q", code)
		}
		kommuner, name = []string{code}, kl.features[k].area.Name
	case "postnr":
		pl := &idx.layers[DagiPostnummer]
		key, ok := pl.filterKey(code)
		m := pl.members(key)
		if !ok || len(m) == 0 {
			return nil, "", fmt.Errorf("unknown postnummer %q", code)
		}
		name = pl.features[m[0]].area.Name
		// Built at the first file load. Before any file loaded, the first
		// postnr: request builds it here (~30 ms) under the cache's mutex.
		cov, err := meshguideCoverageFor(idx)
		if err != nil {
			return nil, "", err
		}
		kommuner = meshguidePostnummerKommuner(idx, cov, m)
	case "landsdel", "dkregion":
		layer, parent := DagiLandsdel, 0
		coversIn = func(a MeshguideAreas) []string { return a.Landsdele }
		if kind == "dkregion" {
			layer, parent = DagiRegion, 1
			coversIn = func(a MeshguideAreas) []string { return a.Regions }
		}
		p, ok := idx.layers[layer].byCode[code]
		if !ok {
			return nil, "", fmt.Errorf("unknown %s %q", kind, code)
		}
		covers, name = code, idx.layers[layer].features[p].area.Name
		for k, par := range idx.kommuneParent {
			if par[parent] == p {
				kommuner = append(kommuner, kl.features[k].area.Code)
			}
		}
	default:
		return nil, "", fmt.Errorf("area %q: want kommune:, postnr:, landsdel: or dkregion:", area)
	}
	return func(a MeshguideAreas) bool {
		if a.National || (covers != "" && slices.Contains(coversIn(a), covers)) {
			return true
		}
		for _, k := range a.Kommuner {
			if slices.Contains(kommuner, k) {
				return true
			}
		}
		return false
	}, name, nil
}
