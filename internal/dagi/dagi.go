// Package dagi is the DAGI point lookup (#740) that the server and the
// ingestor share: the checked-in boundary assets, their parser, and the
// point-in-polygon index that says which feature of a layer a WGS84
// position is in.
//
// The polygons are simplified, checked-in derivatives of the owner's one-off
// Datafordeler download (DAGI V4, generation 271), made by
// scripts/build-dagi.py, one JSON file per layer in dagi/. Every file
// carries its source, licence and credit in its header.
//
// cmd/server builds its filters, cards and placements on Layer (its
// dagi.go); cmd/ingestor (#1038) only asks which kommune and region a node
// is in (Places). Both use the one implementation here, so a node counts in
// the same area on the server's filters and in the ingestor's daily
// network snapshot.
//
// A point exactly on a border is in both neighbours, and the layer's
// precedence decides: the feature with the smaller areaM2 wins, then the
// lower code (Precedes). The index is read-only, in memory, and never
// touches a database.
package dagi

import (
	"embed"
	"encoding/json"
	"fmt"
	"io/fs"
	"math"
	"sort"
	"sync"
)

// Assets holds the checked-in layer files, under AssetDir.
//
//go:embed dagi/dagi-*.json
var Assets embed.FS

// AssetDir is the directory of the layer files in Assets.
const AssetDir = "dagi"

// Format is the asset format scripts/build-dagi.py writes.
const Format = "corescope-dagi/1"

// The layer names of the asset files (dagi-<name>.json).
const (
	LayerKommune    = "kommune"
	LayerLandsdel   = "landsdel"
	LayerRegion     = "region"
	LayerPostnummer = "postnummer"
)

// AssetFile is one layer file as scripts/build-dagi.py writes it.
type AssetFile struct {
	Format     string         `json:"format"`
	Layer      string         `json:"layer"`
	Source     AssetSource    `json:"source"`
	Credit     string         `json:"credit"`
	Owner      string         `json:"owner"`
	Dataset    string         `json:"dataset"`
	License    string         `json:"license"`
	LicenseURL string         `json:"licenseUrl"`
	TermsURL   string         `json:"termsUrl"`
	Quantum    float64        `json:"quantum"`
	Simplify   AssetSimplify  `json:"simplify"`
	Features   []AssetFeature `json:"features"`
}

// AssetSource is where a layer file came from.
type AssetSource struct {
	Register   string `json:"register"`
	Entity     string `json:"entity"`
	Generation int    `json:"generation"`
	TypeOfData string `json:"typeOfData"`
	File       string `json:"file"`
	SHA256     string `json:"sha256"`
	LastChange string `json:"lastChange"`
	Features   int    `json:"features"`
	Downloaded string `json:"downloaded"`
}

// AssetSimplify is the accuracy the build recorded: the Douglas-Peucker
// tolerance and the largest measured distance of a dropped source vertex
// from the simplified border, in metres (plus at most 0.56 m quantisation).
type AssetSimplify struct {
	ToleranceM    float64 `json:"toleranceM"`
	MaxDeviationM float64 `json:"maxDeviationM"`
}

// AssetFeature is one feature of a layer file.
type AssetFeature struct {
	Code string `json:"code"`
	Name string `json:"name"`
	// Region is a kommune's regionskode.
	Region string `json:"region,omitempty"`
	// OutsideKommune marks Christiansø, which DAGI lists as an area outside
	// the kommune division (udenforkommuneinddeling).
	OutsideKommune bool `json:"outsideKommune,omitempty"`
	// Street marks a street postcode (ergadepostnummer).
	Street bool    `json:"street,omitempty"`
	AreaM2 float64 `json:"areaM2"`
	// Rings are [lon0, lat0, dlon, dlat, ...] in Quantum degrees: the first
	// vertex absolute, then deltas, the closing vertex implicit.
	Rings [][]int64 `json:"rings"`
}

// ReadLayer reads and checks dir/dagi-<layer>.json from fsys: the format,
// the layer name, a positive quantum and a credit.
func ReadLayer(fsys fs.FS, dir, layer string) (AssetFile, error) {
	var file AssetFile
	name := dir + "/dagi-" + layer + ".json"
	raw, err := fs.ReadFile(fsys, name)
	if err != nil {
		return file, err
	}
	if err := json.Unmarshal(raw, &file); err != nil {
		return file, fmt.Errorf("%s: %w", name, err)
	}
	if file.Format != Format || file.Layer != layer {
		return file, fmt.Errorf("%s: format %q layer %q, want %q %q", name, file.Format, file.Layer, Format, layer)
	}
	if !(file.Quantum > 0) {
		return file, fmt.Errorf("%s: quantum %v", name, file.Quantum)
	}
	if file.Credit == "" {
		return file, fmt.Errorf("%s: no credit", name)
	}
	return file, nil
}

// Seg is one polygon edge in asset units (Quantum degrees).
type Seg struct{ X0, Y0, X1, Y1 float64 }

// SegsPerBand is the average number of edges a band is sized for.
const SegsPerBand = 4

// Shape is a feature's point-in-polygon index: the edges of all its rings
// (even-odd), bucketed in horizontal bands so a test reads only the edges
// whose latitude range meets the point's band.
type Shape struct {
	MinX, MinY, MaxX, MaxY float64
	BandH                  float64
	Bands                  [][]int32
	Segs                   []Seg
}

// DecodeRing decodes one asset ring (the first vertex absolute, then int64
// deltas, the closing vertex implicit) into vertices multiplied by quantum:
// 1 keeps quantum units (the lookup), the file's Quantum gives degrees.
func DecodeRing(ring []int64, quantum float64) ([][2]float64, error) {
	if len(ring)%2 != 0 || len(ring) < 6 {
		return nil, fmt.Errorf("%d values, want an even count of at least 6", len(ring))
	}
	pts := make([][2]float64, 0, len(ring)/2)
	var x, y int64
	for i := 0; i < len(ring); i += 2 {
		x, y = x+ring[i], y+ring[i+1]
		pts = append(pts, [2]float64{float64(x) * quantum, float64(y) * quantum})
	}
	return pts, nil
}

// NewShape builds the index of the rings of one feature.
func NewShape(rings [][]int64) (Shape, error) {
	var s Shape
	s.MinX, s.MinY, s.MaxX, s.MaxY = math.Inf(1), math.Inf(1), math.Inf(-1), math.Inf(-1)
	for ri, ring := range rings {
		pts, err := DecodeRing(ring, 1)
		if err != nil {
			return s, fmt.Errorf("ring %d: %w", ri, err)
		}
		for i, p := range pts {
			q := pts[(i+1)%len(pts)]
			s.Segs = append(s.Segs, Seg{p[0], p[1], q[0], q[1]})
			s.MinX, s.MinY = math.Min(s.MinX, p[0]), math.Min(s.MinY, p[1])
			s.MaxX, s.MaxY = math.Max(s.MaxX, p[0]), math.Max(s.MaxY, p[1])
		}
	}
	nb := len(s.Segs) / SegsPerBand
	nb = max(1, min(nb, 4096))
	s.BandH = math.Max((s.MaxY-s.MinY)/float64(nb), 1)
	s.Bands = make([][]int32, nb)
	for i, sg := range s.Segs {
		lo, hi := s.Band(math.Min(sg.Y0, sg.Y1)), s.Band(math.Max(sg.Y0, sg.Y1))
		for b := lo; b <= hi; b++ {
			s.Bands[b] = append(s.Bands[b], int32(i))
		}
	}
	return s, nil
}

// Band is the band of latitude y (asset units), clamped to the shape.
func (s *Shape) Band(y float64) int {
	return max(0, min(int((y-s.MinY)/s.BandH), len(s.Bands)-1))
}

// Contains reports whether (x, y) in asset units is in the shape, its
// boundary included: even-odd over the edges of the point's band.
func (s *Shape) Contains(x, y float64) bool {
	// Written so NaN fails: every comparison with NaN is false.
	if !(x >= s.MinX && x <= s.MaxX && y >= s.MinY && y <= s.MaxY) {
		return false
	}
	in := false
	for _, i := range s.Bands[s.Band(y)] {
		sg := &s.Segs[i]
		if OnSegment(sg, x, y) {
			return true
		}
		if (sg.Y0 > y) != (sg.Y1 > y) && x < sg.X0+(y-sg.Y0)*(sg.X1-sg.X0)/(sg.Y1-sg.Y0) {
			in = !in
		}
	}
	return in
}

// OnSegment reports whether (x, y) is within 1e-3 units (about a
// millimetre) of s.
func OnSegment(s *Seg, x, y float64) bool {
	const eps = 1e-3
	if x < math.Min(s.X0, s.X1)-eps || x > math.Max(s.X0, s.X1)+eps ||
		y < math.Min(s.Y0, s.Y1)-eps || y > math.Max(s.Y0, s.Y1)+eps {
		return false
	}
	dx, dy := s.X1-s.X0, s.Y1-s.Y0
	return math.Abs(dx*(y-s.Y0)-dy*(x-s.X0)) <= eps*math.Hypot(dx, dy)
}

// CellUnits is the edge of a layer grid cell (0.1°): a cell lists the
// features whose bbox meets it, so a lookup bbox-tests only those.
const CellUnits = 10000

// Cell is the grid cell of v (asset units).
func Cell(v float64) int { return int(math.Floor(v / CellUnits)) }

// Grid is a layer's candidate grid: per cell, the features (in precedence
// order) whose bbox meets it.
type Grid struct {
	MinCX, MinCY int
	NX, NY       int
	Cells        [][]int32
}

// NewGrid builds the grid over shapes, which are in precedence order.
func NewGrid(shapes []*Shape) Grid {
	var g Grid
	if len(shapes) == 0 {
		return g
	}
	minX, minY, maxX, maxY := math.Inf(1), math.Inf(1), math.Inf(-1), math.Inf(-1)
	for _, s := range shapes {
		minX, minY = math.Min(minX, s.MinX), math.Min(minY, s.MinY)
		maxX, maxY = math.Max(maxX, s.MaxX), math.Max(maxY, s.MaxY)
	}
	g.MinCX, g.MinCY = Cell(minX), Cell(minY)
	g.NX, g.NY = Cell(maxX)-g.MinCX+1, Cell(maxY)-g.MinCY+1
	g.Cells = make([][]int32, g.NX*g.NY)
	for i, s := range shapes {
		for cy := Cell(s.MinY); cy <= Cell(s.MaxY); cy++ {
			for cx := Cell(s.MinX); cx <= Cell(s.MaxX); cx++ {
				c := (cy-g.MinCY)*g.NX + (cx - g.MinCX)
				g.Cells[c] = append(g.Cells[c], int32(i)) // in precedence order
			}
		}
	}
	return g
}

// Find is the first candidate of (x, y)'s cell, in precedence order, that
// in reports the point inside, or -1.
func (g *Grid) Find(x, y float64, in func(i int32) bool) int32 {
	cx, cy := Cell(x)-g.MinCX, Cell(y)-g.MinCY
	if cx < 0 || cy < 0 || cx >= g.NX || cy >= g.NY {
		return -1
	}
	for _, i := range g.Cells[cy*g.NX+cx] {
		if in(i) {
			return i
		}
	}
	return -1
}

// Precedes is a layer's precedence for a point in more than one feature
// (on a shared border): the smaller areaM2, then the lower code. It is a
// total order, so the answer never depends on file order.
func Precedes(areaA float64, codeA string, areaB float64, codeB string) bool {
	if areaA != areaB {
		return areaA < areaB
	}
	return codeA < codeB
}

// Feature is one feature of a Layer.
type Feature struct {
	AssetFeature
	Shape
}

// NewFeature indexes one asset feature; it needs a code and a ring.
func NewFeature(af AssetFeature) (Feature, error) {
	if af.Code == "" || len(af.Rings) == 0 {
		return Feature{AssetFeature: af}, fmt.Errorf("no code or no rings")
	}
	s, err := NewShape(af.Rings)
	return Feature{AssetFeature: af, Shape: s}, err
}

// Layer is one layer: its features in precedence order, by code, and the
// candidate grid.
type Layer struct {
	Features []Feature
	ByCode   map[string]int32
	Grid
}

// BuildLayer indexes the features of file in precedence order.
func BuildLayer(file AssetFile) (Layer, error) {
	l := Layer{ByCode: make(map[string]int32, len(file.Features))}
	if len(file.Features) == 0 {
		return l, fmt.Errorf("no features")
	}
	l.Features = make([]Feature, 0, len(file.Features))
	for _, af := range file.Features {
		f, err := NewFeature(af)
		if err != nil {
			return l, fmt.Errorf("feature %s: %w", af.Code, err)
		}
		l.Features = append(l.Features, f)
	}
	sort.Slice(l.Features, func(i, j int) bool {
		a, b := &l.Features[i], &l.Features[j]
		return Precedes(a.AreaM2, a.Code, b.AreaM2, b.Code)
	})
	shapes := make([]*Shape, len(l.Features))
	for i := range l.Features {
		f := &l.Features[i]
		if _, dup := l.ByCode[f.Code]; dup {
			return l, fmt.Errorf("duplicate code %s", f.Code)
		}
		l.ByCode[f.Code] = int32(i)
		shapes[i] = &f.Shape
	}
	l.Grid = NewGrid(shapes)
	return l, nil
}

// Find is the index of the feature (x, y) (asset units) is in, by
// precedence, or -1.
func (l *Layer) Find(x, y float64) int32 {
	return l.Grid.Find(x, y, func(i int32) bool { return l.Features[i].Contains(x, y) })
}

// ValidPosition reports whether lat/lon is a real position: not NaN, not
// ±Inf, not the 0/0 "no position" sentinel, and in range.
func ValidPosition(lat, lon float64) bool {
	if lat == 0 && lon == 0 {
		return false
	}
	if math.IsNaN(lat) || math.IsNaN(lon) || math.IsInf(lat, 0) || math.IsInf(lon, 0) {
		return false
	}
	return lat >= -90 && lat <= 90 && lon >= -180 && lon <= 180
}

// Places is the kommune and region lookup the ingestor's daily network
// snapshot uses (#1038): the same layers, precedence and point test as the
// server's DAGI filter, so a node is in the same kommune and region on both.
type Places struct {
	quantum float64
	kommune Layer
	region  Layer
}

// Place is the kommune and region codes of a position; empty for none.
type Place struct {
	Kommune string
	Region  string
}

// LoadPlaces reads the kommune and region layers from dir in fsys.
func LoadPlaces(fsys fs.FS, dir string) (*Places, error) {
	p := &Places{}
	for _, l := range []struct {
		name string
		into *Layer
	}{{LayerKommune, &p.kommune}, {LayerRegion, &p.region}} {
		file, err := ReadLayer(fsys, dir, l.name)
		if err != nil {
			return nil, err
		}
		if p.quantum != 0 && file.Quantum != p.quantum {
			return nil, fmt.Errorf("%s: quantum %v, want %v", l.name, file.Quantum, p.quantum)
		}
		p.quantum = file.Quantum
		if *l.into, err = BuildLayer(file); err != nil {
			return nil, fmt.Errorf("%s: %w", l.name, err)
		}
	}
	return p, nil
}

// DefaultPlaces is LoadPlaces over the embedded assets, loaded once.
var DefaultPlaces = sync.OnceValues(func() (*Places, error) {
	return LoadPlaces(Assets, AssetDir)
})

// Locate is the kommune and region a position is in. ok is false for a
// position that is no real position (ValidPosition); a real one outside
// every kommune (abroad, at sea) has empty codes.
func (p *Places) Locate(lat, lon float64) (Place, bool) {
	if !ValidPosition(lat, lon) {
		return Place{}, false
	}
	x, y := lon/p.quantum, lat/p.quantum
	var out Place
	if i := p.kommune.Find(x, y); i >= 0 {
		out.Kommune = p.kommune.Features[i].Code
	}
	if i := p.region.Find(x, y); i >= 0 {
		out.Region = p.region.Features[i].Code
	}
	return out, true
}

// Kommuner is the kommune codes in code order.
func (p *Places) Kommuner() []string { return p.codes(&p.kommune) }

// Regions is the region codes in code order.
func (p *Places) Regions() []string { return p.codes(&p.region) }

func (p *Places) codes(l *Layer) []string {
	out := make([]string, 0, len(l.Features))
	for i := range l.Features {
		out = append(out, l.Features[i].Code)
	}
	sort.Strings(out)
	return out
}
