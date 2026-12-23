package main

// #740 M1 — DAGI: which kommune, landsdel, region and postnummer a point is
// in, from Klimadatastyrelsen's administrative boundaries, offline.
//
// The polygons are simplified, checked-in derivatives of the owner's one-off
// Datafordeler download (DAGI V4, generation 271), made by
// scripts/build-dagi.py, one JSON file per layer in dagi/. Every file
// carries its source, licence and credit in its header; the credit must go
// wherever the data is shown (M2/M3).
//
// Kommune, landsdel and region were simplified as one topology, so their
// shared borders are the same polylines and a kommune lies exactly in its
// region; postnummer is its own topology. A point exactly on a border is in
// both neighbours, and the layer's precedence decides: the feature with the
// smaller areaM2 wins, then the lower code. areaM2 is the source area for
// kommune, landsdel and region, and for postnummer the area left after the
// clip to land (scripts/build-dagi.py), so a postnummer DAGI draws far out
// to sea does not lose its land border for that. Street postcodes
// (ergadepostnummer) tile with the others in the source, so the same rule
// is all they need.
//
// The index is read-only and in memory; nothing here touches the database
// (#1283). M2 (dagi_api.go) wires the per-node cache (dagi_membership.go)
// into the filters and serves the code lists and the polygons. Config for
// later (AGENTS.md rule 8): an asset override path (loadDagiIndex takes any
// fs.FS).
//
// Street postcodes (ergadepostnummer) are block-sized (median about
// 9,800 m², below the postnummer layer's 225 m simplification), and every
// one of them is named København K, København V or Frederiksberg C. So the
// filter does not tell them apart: every postnummer that shares its name
// with a street postcode is grouped by that name, and the group's filter
// key is its lowest code (1050 København K, 1550 København V, 1800
// Frederiksberg C). Any member code selects the whole group.

import (
	"fmt"
	"io/fs"
	"slices"
	"sort"
	"sync"

	"github.com/meshcore-analyzer/dagi"
)

// dagiAssets is the embedded asset (internal/dagi, #1038: shared with the
// ingestor), under the directory "dagi".
var dagiAssets = dagi.Assets

// DagiLayer is one DAGI entity the lookup reports.
type DagiLayer int

const (
	DagiKommune DagiLayer = iota
	DagiLandsdel
	DagiRegion
	DagiPostnummer
	dagiLayerCount
)

// dagiLayerNames are the layers' names in the asset files (dagi-<name>.json).
var dagiLayerNames = [dagiLayerCount]string{dagi.LayerKommune, dagi.LayerLandsdel, dagi.LayerRegion, dagi.LayerPostnummer}

func (l DagiLayer) String() string {
	if l < 0 || l >= dagiLayerCount {
		return fmt.Sprintf("DagiLayer(%d)", int(l))
	}
	return dagiLayerNames[l]
}

// dagiFormat is the asset format scripts/build-dagi.py writes.
const dagiFormat = dagi.Format

// DagiArea is one DAGI feature as the lookup reports it: its stable code
// (kommunekode, landsdel id_lokalid, regionskode, postnummer) and its name.
type DagiArea struct {
	Code string `json:"code"`
	Name string `json:"name"`
}

// DagiPlace is the DAGI membership of one point. A nil layer means the point
// is in no feature of it: abroad, at sea, or without a position. Every layer
// is land: postnummer too, which DAGI draws out into the sea but the asset
// clips to the kommune coast (scripts/build-dagi.py), so a point offshore
// has no layer at all, unless the coast rule (locate, #1504) puts a point
// up to 250 m off the coast in the nearest kommune. The pointers are shared
// and read-only.
type DagiPlace struct {
	Kommune    *DagiArea `json:"kommune,omitempty"`
	Landsdel   *DagiArea `json:"landsdel,omitempty"`
	Region     *DagiArea `json:"region,omitempty"`
	Postnummer *DagiArea `json:"postnummer,omitempty"`
}

// The asset file, its features and the point-in-polygon index are
// internal/dagi's (#1038 moved them there so the ingestor locates nodes by
// the same code); this file adds what only the server needs.
type (
	dagiAssetFile     = dagi.AssetFile
	dagiAssetFeature  = dagi.AssetFeature
	dagiAssetSource   = dagi.AssetSource
	dagiAssetSimplify = dagi.AssetSimplify
	dagiSeg           = dagi.Seg
)

// dagiFeature is one feature: its point-in-polygon index (dagi.Shape) and
// what the server reads about it.
type dagiFeature struct {
	dagi.Shape
	area   DagiArea
	region string
	// key is the code the filters use for the feature: its own code, or
	// for a grouped postnummer the group's (see the file comment).
	key            string
	grouped        bool // a postnummer in a group (key may be its own code)
	street         bool
	outsideKommune bool
	areaM2         float64
	rings          [][]int64 // as in the asset, for the polygon endpoint
	// label is a point inside the feature (asset units, x then y), for
	// placing an observer in it (postnummer only; #1122,
	// dagi_postnummer_place.go).
	label [2]float64
}

// dagiCellUnits is the edge of a layer grid cell (0.1°).
const dagiCellUnits = dagi.CellUnits

// dagiLayerIndex is one layer: its features in precedence order (smaller
// areaM2 first, then the lower code) and the grid of candidates.
type dagiLayerIndex struct {
	dagi.Grid
	features []dagiFeature
	byCode   map[string]int32
	// groups is each street-postcode group's members by code, under the
	// group's filter key (postnummer only; #1030 M4's group card).
	groups map[string][]int32
	// groupRep is the member each group is placed on: its largest
	// (postnummer only; #1122).
	groupRep map[string]int32
}

// dagiIndex is all four layers, loaded once and never changed.
type dagiIndex struct {
	layers  [dagiLayerCount]dagiLayerIndex
	quantum float64
	credit  string
	source  DagiSource
	// kommuneParent is, per kommune feature, the landsdel and region
	// feature it lies in (one topology, so exactly one of each): what a
	// coast position given that kommune is in (#1504).
	kommuneParent [][2]int32
	// postnummerKommuner is, per postnummer feature, the kommuner its
	// filter key has land in (dagiPostnummerKommuner), worked out on first
	// use: only a coast position reads it (#1504 review F1). An inland
	// kommune can be missing: no key has 0161 Glostrup, as every vertex of
	// 2600 lies near its border and its label point is in 0165 Albertslund.
	postnummerKommuner []func() []int32
}

// dagiCoastKm is how far outside every kommune polygon a position may lie
// and still be located in the nearest kommune (dagi.CoastKm, #1504).
const dagiCoastKm = dagi.CoastKm

// DagiSource is where the asset came from and its terms, from the kommune
// file's header (loadDagiIndex checks the others agree on the credit, the
// generation and the download date).
type DagiSource struct {
	Owner      string `json:"owner"`
	Dataset    string `json:"dataset"`
	License    string `json:"license"`
	LicenseURL string `json:"licenseUrl"`
	TermsURL   string `json:"termsUrl"`
	Generation int    `json:"generation"`
	Downloaded string `json:"downloaded"`
}

// dagiDefault is the embedded asset, parsed on first use.
var dagiDefault = sync.OnceValues(func() (*dagiIndex, error) {
	return loadDagiIndex(dagiAssets, "dagi")
})

// loadDagiIndex reads dagi-<layer>.json for every layer from dir in fsys.
// The four files must come from one build of one download: the same credit
// (it names the fetch month), DAGI generation and download date.
func loadDagiIndex(fsys fs.FS, dir string) (*dagiIndex, error) {
	idx := &dagiIndex{}
	var first dagiAssetFile
	for l := DagiLayer(0); l < dagiLayerCount; l++ {
		name := dir + "/dagi-" + l.String() + ".json"
		file, err := dagi.ReadLayer(fsys, dir, l.String())
		if err != nil {
			return nil, err
		}
		if idx.quantum != 0 && file.Quantum != idx.quantum {
			return nil, fmt.Errorf("%s: quantum %v", name, file.Quantum)
		}
		idx.quantum = file.Quantum
		if l == 0 {
			idx.credit, first = file.Credit, file
			idx.source = DagiSource{Owner: file.Owner, Dataset: file.Dataset,
				License: file.License, LicenseURL: file.LicenseURL, TermsURL: file.TermsURL,
				Generation: file.Source.Generation, Downloaded: file.Source.Downloaded}
		} else if err := dagi.SameBuild(first, file); err != nil {
			return nil, fmt.Errorf("%s: %w", name, err)
		}
		li, err := buildDagiLayer(file)
		if err != nil {
			return nil, fmt.Errorf("%s: %w", name, err)
		}
		if l == DagiPostnummer {
			dagiGroupStreetPostcodes(&li)
			dagiPreparePlacement(&li, file.Quantum)
		}
		idx.layers[l] = li
	}
	kl := &idx.layers[DagiKommune]
	idx.kommuneParent = make([][2]int32, len(kl.features))
	for i := range kl.features {
		f := &kl.features[i]
		ri, ok := idx.layers[DagiRegion].byCode[f.region]
		if !ok {
			return nil, fmt.Errorf("kommune %s: unknown region %q", f.area.Code, f.region)
		}
		// The landsdel is the one a point well inside the kommune is in.
		x, y := dagiLabelPoint(f, idx.quantum)
		li := idx.layers[DagiLandsdel].find(x, y)
		if li < 0 {
			return nil, fmt.Errorf("kommune %s: in no landsdel", f.area.Code)
		}
		idx.kommuneParent[i] = [2]int32{li, ri}
	}
	pl := &idx.layers[DagiPostnummer]
	own := make([]func() []int32, len(pl.features))
	idx.postnummerKommuner = make([]func() []int32, len(pl.features))
	for i := range own {
		own[i] = sync.OnceValue(func() []int32 { return idx.dagiPostnummerKommuner(int32(i)) })
	}
	for i := range idx.postnummerKommuner {
		idx.postnummerKommuner[i] = sync.OnceValue(func() []int32 {
			var out []int32
			for _, m := range pl.members(pl.features[i].key) {
				for _, k := range own[m]() {
					if !slices.Contains(out, k) {
						out = append(out, k)
					}
				}
			}
			slices.Sort(out)
			return out
		})
	}
	return idx, nil
}

func buildDagiLayer(file dagiAssetFile) (dagiLayerIndex, error) {
	core, err := dagi.BuildLayer(file)
	li := dagiLayerIndex{Grid: core.Grid, byCode: core.ByCode}
	if err != nil {
		return li, err
	}
	li.features = make([]dagiFeature, len(core.Features))
	for i := range core.Features {
		li.features[i] = newDagiFeature(core.Features[i])
	}
	return li, nil
}

// dagiPrecedes is the layer's precedence (dagi.Precedes) for a point in
// more than one feature: the smaller areaM2 (for postnummer the clipped
// land area, see the file comment), then the lower code.
func dagiPrecedes(a, b *dagiFeature) bool {
	return dagi.Precedes(a.areaM2, a.area.Code, b.areaM2, b.area.Code)
}

// dagiGroupStreetPostcodes keys every postnummer that shares its name with
// a street postcode by the lowest code of that name (see the file comment).
func dagiGroupStreetPostcodes(li *dagiLayerIndex) {
	lowest := map[string]string{} // name of a street postcode → lowest code of the name
	for i := range li.features {
		if f := &li.features[i]; f.street {
			lowest[f.area.Name] = ""
		}
	}
	for i := range li.features {
		f := &li.features[i]
		if low, ok := lowest[f.area.Name]; ok && (low == "" || f.area.Code < low) {
			lowest[f.area.Name] = f.area.Code
		}
	}
	li.groups = map[string][]int32{}
	for i := range li.features {
		f := &li.features[i]
		if low, ok := lowest[f.area.Name]; ok {
			f.key, f.grouped = low, true
			li.groups[low] = append(li.groups[low], int32(i))
		}
	}
	for _, g := range li.groups {
		sort.Slice(g, func(a, b int) bool { return li.features[g[a]].area.Code < li.features[g[b]].area.Code })
	}
}

// members are the features with filter key key, by code: a group's
// members, or the feature itself; nil for a code that is no filter key.
func (li *dagiLayerIndex) members(key string) []int32 {
	if g, ok := li.groups[key]; ok {
		return g
	}
	if i, ok := li.byCode[key]; ok && li.features[i].key == key {
		return []int32{i}
	}
	return nil
}

// filterKey is the filter key of code in the layer, and whether the code is
// known.
func (li *dagiLayerIndex) filterKey(code string) (string, bool) {
	i, ok := li.byCode[code]
	if !ok {
		return "", false
	}
	return li.features[i].key, true
}

// decodeDagiRing decodes one asset ring into vertices multiplied by
// quantum (dagi.DecodeRing).
func decodeDagiRing(ring []int64, quantum float64) ([][2]float64, error) {
	return dagi.DecodeRing(ring, quantum)
}

func dagiCell(v float64) int { return dagi.Cell(v) }

// newDagiFeature is the server's view of an indexed asset feature.
func newDagiFeature(cf dagi.Feature) dagiFeature {
	return dagiFeature{
		Shape:          cf.Shape,
		area:           DagiArea{Code: cf.Code, Name: cf.Name},
		region:         cf.Region,
		key:            cf.Code,
		street:         cf.Street,
		outsideKommune: cf.OutsideKommune,
		areaM2:         cf.AreaM2,
		rings:          cf.Rings,
	}
}

func buildDagiFeature(af dagiAssetFeature) (dagiFeature, error) {
	cf, err := dagi.NewFeature(af)
	return newDagiFeature(cf), err
}

// find is the index of the feature (x, y) is in, by precedence, or -1.
func (li *dagiLayerIndex) find(x, y float64) int32 {
	return li.Grid.Find(x, y, func(i int32) bool { return li.features[i].Contains(x, y) })
}

// units converts a WGS84 position to asset units, and reports whether it
// can be in any feature at all: a real position (isValidNodePosition: not
// NaN, not ±Inf, not the 0/0 "no position" sentinel, in range).
func (idx *dagiIndex) units(lat, lon float64) (x, y float64, ok bool) {
	if !isValidNodePosition(lat, lon) {
		return 0, 0, false
	}
	return lon / idx.quantum, lat / idx.quantum, true
}

// locate is the feature index per layer of a WGS84 position, -1 for none.
// A position in no kommune polygon gets the coast rule (coast).
func (idx *dagiIndex) locate(lat, lon float64) [dagiLayerCount]int32 {
	out := [dagiLayerCount]int32{-1, -1, -1, -1}
	x, y, ok := idx.units(lat, lon)
	if !ok {
		return out
	}
	for l := range idx.layers {
		out[l] = idx.layers[l].find(x, y)
	}
	if out[DagiKommune] < 0 {
		idx.coast(&out, lat, lon, x, y)
	}
	return out
}

// coast is the #1504 rule for a position (asset units x, y) in no kommune
// polygon (dagi.Coast, which the ingestor's Places.Locate shares): within
// dagiCoastKm of a kommune and not on foreign land, it is in the nearest
// kommune, that kommune's landsdel and region, and, unless it lies in a
// postnummer already, a postnummer of that kommune's shore
// (coastPostnummer). That keeps a node on a pier, in a harbour or on
// reclaimed land placed, which the simplified coast leaves out, and the
// German side of the land border out. Beyond the tolerance (at sea,
// abroad) at is left as it is. Only a position outside every kommune pays
// for it.
func (idx *dagiIndex) coast(at *[dagiLayerCount]int32, lat, lon, x, y float64) {
	kl := &idx.layers[DagiKommune]
	k := dagi.Coast(&kl.Grid, func(i int32) *dagi.Shape { return &kl.features[i].Shape }, idx.quantum, lat, lon, x, y)
	if k < 0 {
		return
	}
	par := idx.kommuneParent[k]
	at[DagiKommune], at[DagiLandsdel], at[DagiRegion] = k, par[0], par[1]
	if at[DagiPostnummer] < 0 {
		at[DagiPostnummer] = idx.coastPostnummer(k, lat, lon, x, y)
	}
}

// coastPostnummer is the postnummer of a coast position located in kommune
// k: the nearest within dagiCoastKm whose filter key has land in k
// (postnummerKommuner); -1 for none. The kommune and the postnummer are
// two simplified layers, so where a kommune border meets the coast the
// nearest postnummer can be the neighbour's (Kolding Fjord: Kolding
// Kommune and 7000 Fredericia); this keeps the pair one kommune's, or
// leaves the postnummer out. There is no wider search: a coast position
// with no such postnummer within the strip has none, as a land position in
// a gap of the postnummer layer has none (#1504 review F1, F3).
func (idx *dagiIndex) coastPostnummer(k int32, lat, lon, x, y float64) int32 {
	li := &idx.layers[DagiPostnummer]
	return li.Grid.NearestWhere(lat, lon, x, y, dagiCoastKm, idx.quantum,
		func(i int32) *dagi.Shape { return &li.features[i].Shape },
		func(a, b int32) bool { return dagiPrecedes(&li.features[a], &li.features[b]) },
		func(i int32) bool { return slices.Contains(idx.postnummerKommuner[i](), k) })
}

// dagiPostnummerDepthKm is how far from every other kommune a vertex of a
// postnummer in a kommune must lie for the postnummer to have land in that
// kommune (dagiPostnummerKommuner). The postnummer layer is simplified at
// 225 m and the kommune layer at 60 m (scripts/build-dagi.py), so a
// postnummer can reach up to about 285 m into a neighbouring kommune it
// has no land in: 7000 Fredericia reaches 16 m into Kolding Kommune at
// Kolding Fjord, 6340 Kruså 2 m into Sønderborg at Flensborg Fjord.
const dagiPostnummerDepthKm = 0.3

// dagiPostnummerKommuner is the kommuner postnummer feature p has land in,
// in feature order: those holding a vertex of p, or its label point,
// farther than dagiPostnummerDepthKm from every other kommune. A vertex is
// where p's border turns, so land of p lies beside it; the label point
// covers a postnummer whose vertices all lie near a kommune border (2730
// Herlev, which is Herlev Kommune). A postnummer that reaches
// into a kommune by less than the depth counts as having no land there,
// which leaves a coast position there without a postnummer rather than
// with the neighbour's. A small street postcode near another kommune can
// have none; its group's other members give the key its kommune
// (postnummerKommuner). Each vertex is read once: 45,576 in all, 5–12 ms
// for every postnummer together, and only those a coast position meets
// are ever worked out.
func (idx *dagiIndex) dagiPostnummerKommuner(p int32) []int32 {
	kl := &idx.layers[DagiKommune]
	f := &idx.layers[DagiPostnummer].features[p]
	var out []int32
	test := func(x, y float64) {
		k := kl.find(x, y)
		if k < 0 || slices.Contains(out, k) {
			return
		}
		other := kl.Grid.NearestWhere(y*idx.quantum, x*idx.quantum, x, y, dagiPostnummerDepthKm, idx.quantum,
			func(i int32) *dagi.Shape { return &kl.features[i].Shape },
			func(a, b int32) bool { return a < b },
			func(i int32) bool { return i != k })
		if other < 0 {
			out = append(out, k)
		}
	}
	test(f.label[0], f.label[1])
	for i := range f.Segs {
		test(f.Segs[i].X0, f.Segs[i].Y0)
	}
	slices.Sort(out)
	return out
}

// place turns feature indices into the reported membership.
func (idx *dagiIndex) place(at [dagiLayerCount]int32) DagiPlace {
	ref := func(l DagiLayer) *DagiArea {
		if at[l] < 0 {
			return nil
		}
		return &idx.layers[l].features[at[l]].area
	}
	return DagiPlace{
		Kommune:    ref(DagiKommune),
		Landsdel:   ref(DagiLandsdel),
		Region:     ref(DagiRegion),
		Postnummer: ref(DagiPostnummer),
	}
}

// Lookup is the DAGI membership of a WGS84 position.
func (idx *dagiIndex) Lookup(lat, lon float64) DagiPlace {
	return idx.place(idx.locate(lat, lon))
}
