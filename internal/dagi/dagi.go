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

	"github.com/meshcore-analyzer/dhm"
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

// SegDistance is the plane distance from (px, py) to segment (x0, y0)-(x1, y1).
func SegDistance(x0, y0, x1, y1, px, py float64) float64 {
	dx, dy := x1-x0, y1-y0
	t := 0.0
	if l2 := dx*dx + dy*dy; l2 > 0 {
		t = math.Max(0, math.Min(1, ((px-x0)*dx+(py-y0)*dy)/l2))
	}
	return math.Hypot(px-(x0+t*dx), py-(y0+t*dy))
}

// BorderKm is the distance in km from (x, y) to s's border when it is at
// most rx, ry units (longitude, latitude) away, and otherwise some distance
// over that. An edge that near meets the window x±rx, y±ry, so only the
// bands that meet y±ry are read, and an edge whose bbox misses the window is
// skipped unmeasured: a shape far larger than the window, such as a region,
// is not measured edge by edge (#1224 F2). The window is one unit (about a
// metre) wider for rounding. Bands repeat an edge that spans several, which
// only costs a second measurement, so a window over every band reads Segs
// once instead.
func (s *Shape) BorderKm(x, y, rx, ry, kmX, kmY float64) float64 {
	d := math.Inf(1)
	x0, x1, y0, y1 := x-rx-1, x+rx+1, y-ry-1, y+ry+1
	measure := func(sg *Seg) {
		if math.Max(sg.X0, sg.X1) < x0 || math.Min(sg.X0, sg.X1) > x1 ||
			math.Max(sg.Y0, sg.Y1) < y0 || math.Min(sg.Y0, sg.Y1) > y1 {
			return
		}
		d = math.Min(d, SegDistance(sg.X0*kmX, sg.Y0*kmY, sg.X1*kmX, sg.Y1*kmY, x*kmX, y*kmY))
	}
	lo, hi := s.Band(y0), s.Band(y1)
	if lo == 0 && hi == len(s.Bands)-1 {
		for j := range s.Segs {
			measure(&s.Segs[j])
		}
		return d
	}
	for b := lo; b <= hi; b++ {
		for _, j := range s.Bands[b] {
			measure(&s.Segs[j])
		}
	}
	return d
}

// Nearest is the feature of the grid whose border is nearest (x, y) (asset
// units of the WGS84 position lat, lon) and at most capKm away, by
// precedence on a tie; -1 for none. shape gives a feature's index and
// precedes the layer's precedence (Precedes). Distances are on a local
// equirectangular plane at lat, well within a metre at 10 km.
func (g *Grid) Nearest(lat, lon, x, y, capKm, quantum float64, shape func(i int32) *Shape, precedes func(a, b int32) bool) int32 {
	return g.NearestWhere(lat, lon, x, y, capKm, quantum, shape, precedes, nil)
}

// NearestWhere is Nearest among the features accept takes (nil takes all):
// accept is asked only of a feature nearer than the best taken so far.
func (g *Grid) NearestWhere(lat, lon, x, y, capKm, quantum float64, shape func(i int32) *Shape, precedes func(a, b int32) bool, accept func(i int32) bool) int32 {
	kmX, kmY := Scale(lat, quantum)
	if !(kmX > 0) || g.NX == 0 {
		return -1
	}
	rx, ry := capKm/kmX, capKm/kmY
	best, bestKm := int32(-1), math.Inf(1)
	cx0, cy0 := max(Cell(x-rx), g.MinCX), max(Cell(y-ry), g.MinCY)
	for cy := cy0; cy <= min(Cell(y+ry), g.MinCY+g.NY-1); cy++ {
		for cx := cx0; cx <= min(Cell(x+rx), g.MinCX+g.NX-1); cx++ {
			for _, i := range g.Cells[(cy-g.MinCY)*g.NX+(cx-g.MinCX)] {
				f := shape(i)
				// A feature is listed in every cell its bbox meets: read it
				// only in the first of the window's. No set of the ones read:
				// in a city cell of street postcodes it cost more than the
				// search (#1224 F2).
				if cx != max(Cell(f.MinX), cx0) || cy != max(Cell(f.MinY), cy0) {
					continue
				}
				// The bbox is a lower bound on the border's distance.
				bx := math.Max(0, math.Max(f.MinX-x, x-f.MaxX)) * kmX
				by := math.Max(0, math.Max(f.MinY-y, y-f.MaxY)) * kmY
				if math.Hypot(bx, by) > capKm {
					continue
				}
				d := f.BorderKm(x, y, rx, ry, kmX, kmY)
				if d <= capKm && (d < bestKm || (d == bestKm && precedes(i, best))) && (accept == nil || accept(i)) {
					best, bestKm = i, d
				}
			}
		}
	}
	return best
}

// Scale is the km per asset unit of longitude and of latitude at lat, on
// the local equirectangular plane Nearest measures on.
func Scale(lat, quantum float64) (kmX, kmY float64) {
	return 111.320 * quantum * math.Cos(lat*math.Pi/180), 110.574 * quantum
}

// DanishCoastKm is how far outside every Danish kommune a position may lie
// and still count as Danish (#1038): it keeps a node on a pier, a small
// islet or a little off the simplified coast Danish, while the nearest
// Swedish shore (Helsingborg) is about 4 km from Denmark. Within it, a
// German node up to 0.5 km south of the land border counts as Danish too.
// IsForeign is the one rule that reads it.
const DanishCoastKm = 0.5

// CoastKm is how far outside every kommune polygon a position may lie and
// still be located in the nearest kommune (#1504): the 250 m strip of sea
// the Danish layers already count as Denmark (dhm.SeaBufferM, #1123), in
// km. It keeps a node on a pier, in a harbour or on reclaimed land that
// the simplified coast left out in its kommune.
const CoastKm = dhm.SeaBufferM / 1000.0

// Coast is the kommune a position in no kommune polygon is located in
// (#1504), for the kommune layer whose grid is kommuner, in precedence
// order (BuildLayer), and whose feature i has shape(i): the nearest within
// CoastKm, unless the position is on foreign land; -1 for none. x, y are
// the position's asset units. Foreign land is dhm's polygon
// (dhm.ForeignLand): Swedish and German land, their coastal sea and
// everything that is not Danish near the DK-DE land border, so the German
// side of Padborg stays out although the land border is within CoastKm.
// The server's lookup (cmd/server dagiIndex.locate) and Places.Locate both
// call it, so a node counts in the same kommune on both. The cost is one
// grid-indexed nearest search with a 250 m window, and a foreign-land test
// only when that finds a kommune.
func Coast(kommuner *Grid, shape func(i int32) *Shape, quantum, lat, lon, x, y float64) int32 {
	// The features are in precedence order, so the lower index wins a tie.
	k := kommuner.Nearest(lat, lon, x, y, CoastKm, quantum, shape, func(a, b int32) bool { return a < b })
	if k < 0 {
		return -1
	}
	if e, n := dhm.ToUTM32(lat, lon); dhm.ForeignLand(e, n) {
		return -1
	}
	return k
}

// SameBuild reports whether b comes from the same build of the same DAGI
// download as a: the same credit (it names the fetch month), generation and
// download date. nil when it does.
func SameBuild(a, b AssetFile) error {
	if a.Credit != b.Credit || a.Source.Generation != b.Source.Generation || a.Source.Downloaded != b.Source.Downloaded {
		return fmt.Errorf("credit %q, generation %d, downloaded %q; %s has %q, %d, %q",
			b.Credit, b.Source.Generation, b.Source.Downloaded, a.Layer, a.Credit, a.Source.Generation, a.Source.Downloaded)
	}
	return nil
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

// LoadPlaces reads the kommune and region layers from dir in fsys, and
// checks them as the server's loader does: the same quantum, the same build
// of the same download (SameBuild), and every kommune in a known region.
func LoadPlaces(fsys fs.FS, dir string) (*Places, error) {
	p := &Places{}
	var first AssetFile
	for i, l := range []struct {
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
		if i == 0 {
			first = file
		} else if err := SameBuild(first, file); err != nil {
			return nil, fmt.Errorf("%s: %w", l.name, err)
		}
		if *l.into, err = BuildLayer(file); err != nil {
			return nil, fmt.Errorf("%s: %w", l.name, err)
		}
	}
	for i := range p.kommune.Features {
		f := &p.kommune.Features[i]
		if _, ok := p.region.ByCode[f.Region]; !ok {
			return nil, fmt.Errorf("kommune %s: unknown region %q", f.Code, f.Region)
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
// every kommune (abroad, at sea) has empty codes, unless the coast rule
// (Coast, #1504) gives it the nearest kommune, and then that kommune's
// region.
func (p *Places) Locate(lat, lon float64) (Place, bool) {
	if !ValidPosition(lat, lon) {
		return Place{}, false
	}
	x, y := lon/p.quantum, lat/p.quantum
	var out Place
	i := p.kommune.Find(x, y)
	if i < 0 {
		if i = Coast(&p.kommune.Grid, func(i int32) *Shape { return &p.kommune.Features[i].Shape }, p.quantum, lat, lon, x, y); i >= 0 {
			f := &p.kommune.Features[i]
			return Place{Kommune: f.Code, Region: f.Region}, true
		}
	} else {
		out.Kommune = p.kommune.Features[i].Code
	}
	if i := p.region.Find(x, y); i >= 0 {
		out.Region = p.region.Features[i].Code
	}
	return out, true
}

// IsForeign is where the node is (#1038), for the kommune layer whose grid
// is kommuner and whose feature i has shape(i): foreign when the position
// is in no kommune and more than DanishCoastKm outside every one (find,
// then nearest within the cap). decided is false for a position that is no
// real position (ValidPosition), which the caller decides by other means
// (netgrowth.Node.ForeignBy: the ingest flag). It runs on the raw position:
// rounding first moves a point near the cap across it. The growth series
// (M1), the daily snapshot and the map time machine (M5) all split with it.
func IsForeign(kommuner *Grid, shape func(i int32) *Shape, quantum, lat, lon float64) (foreign, decided bool) {
	if !ValidPosition(lat, lon) {
		return false, false
	}
	x, y := lon/quantum, lat/quantum
	if kommuner.Find(x, y, func(i int32) bool { return shape(i).Contains(x, y) }) >= 0 {
		return false, true
	}
	// Any feature within the cap will do, so the grid's order breaks ties.
	first := func(a, b int32) bool { return a < b }
	return kommuner.Nearest(lat, lon, x, y, DanishCoastKm, quantum, shape, first) < 0, true
}

// IsForeign is IsForeign over the places' kommune layer.
func (p *Places) IsForeign(lat, lon float64) (foreign, decided bool) {
	return IsForeign(&p.kommune.Grid, func(i int32) *Shape { return &p.kommune.Features[i].Shape }, p.quantum, lat, lon)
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
