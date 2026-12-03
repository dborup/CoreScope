// Package scopeguide is #1035 M1: which MeshCore region scopes meshguide.dk
// recommends for a position in Denmark, and how a node's own scopes relate
// to that recommendation.
//
// The rules are meshguide.dk's (github.com/twinoak/meshguide.dk, vendored
// unmodified in meshguide/ at 9a5d7f5, WTFPL). scripts/gen-scope-guide.mjs
// runs the vendored JS offline and writes scopeguide-table.json: one row per
// DAGI postnummer (street postcodes grouped like cmd/server/dagi.go) with
// the postal scopes meshguide recommends there. Postal scopes exist only
// where meshguide has postnumre, Fyn and Sjælland 3000–4793 (owner decision
// 4 on #1035); everywhere else a position gets the region scopes and dk.
//
// The region scopes depend on the exact point (meshguide's polygons overlap
// and cut across postnumre), so Recommend hit-tests the vendored
// regions.json here, with the same ray-cast as scopes.js;
// testdata/conformance.json, written by the generator from the JS engine,
// pins that the two agree.
//
// Everything is information, never a warning (owner decision 5): Compare
// reports what is recommended next to what the node has, in neutral
// categories, and never judges the node.
//
// The package is pure and read-only: the assets are embedded and parsed
// once; nothing here touches a database. Constants that may become config
// later (AGENTS.md rule 8): the roles checked (repeater, room). Fixed by owner
// decision 8 on #1035, so #1035 M4 left them out of config.
package scopeguide

import (
	"bytes"
	_ "embed"
	"encoding/json"
	"fmt"
	"strings"
	"sync"
)

//go:embed scopeguide-table.json
var tableJSON []byte

//go:embed meshguide/regions.json
var regionsJSON []byte

const tableFormat = "corescope-scopeguide/1"

// Kind says where a recommended scope comes from.
type Kind string

const (
	KindFixed  Kind = "fixed"  // eu, europe, dk: recommended everywhere
	KindRegion Kind = "region" // a meshguide region polygon containing the position
	KindPostal Kind = "postal" // meshguide's postal layers for the postnummer
)

// Scope is one recommended scope name (without "#") and its kind.
type Scope struct {
	Name string `json:"name"`
	Kind Kind   `json:"kind"`
}

// Recommendation is what meshguide recommends for one position.
type Recommendation struct {
	// Covered is true when the position lies in a DAGI postnummer, i.e. in
	// Denmark. Without it there is no recommendation.
	Covered bool `json:"covered"`
	// Postnummer is the DAGI postnummer key (a street postcode's group key).
	Postnummer     string `json:"postnummer,omitempty"`
	PostnummerName string `json:"postnummerName,omitempty"`
	// PostalData is true where meshguide has postnumre (Fyn, Sjælland).
	PostalData bool `json:"postalData"`
	// Default is the recommended default scope (region default), "dk".
	Default string `json:"default,omitempty"`
	// Scopes is the recommended allow-list in meshguide's order: the fixed
	// scopes, the region hits, the postal layers.
	Scopes []Scope `json:"scopes"`
}

// Postnummer is one row of the generated table.
type Postnummer struct {
	Code   string   `json:"code"`
	Name   string   `json:"name"`
	Postal []string `json:"postal"`
}

// Upstream names the vendored meshguide commit and its file hashes.
type Upstream struct {
	Repo   string            `json:"repo"`
	Commit string            `json:"commit"`
	Files  map[string]string `json:"files"`
}

type tableFile struct {
	Format    string            `json:"format"`
	Upstream  Upstream          `json:"upstream"`
	Default   string            `json:"default"`
	Fixed     []string          `json:"fixed"`
	MaxScopes int               `json:"maxScopes"`
	Universe  []string          `json:"universe"`
	Aliases   map[string]string `json:"aliases"`
	Postnumre []Postnummer      `json:"postnumre"`
}

type region struct {
	key   string
	bbox  [4]float64 // minx, miny, maxx, maxy
	rings [][][2]float64
}

// Guide is the parsed table and region polygons. It is immutable after
// Load, so it is safe for concurrent use.
type Guide struct {
	upstream  Upstream
	def       string
	fixed     []Scope
	maxScopes int
	universe  map[string]struct{}
	rows      map[string]*Postnummer
	alias     map[string]string
	regions   []region
}

var (
	loadOnce sync.Once
	loaded   *Guide
	loadErr  error
)

// Load returns the guide parsed from the embedded assets, parsing them on
// the first call only.
func Load() (*Guide, error) {
	loadOnce.Do(func() { loaded, loadErr = parse(tableJSON, regionsJSON) })
	return loaded, loadErr
}

func parse(table, regionsSrc []byte) (*Guide, error) {
	var t tableFile
	if err := json.Unmarshal(table, &t); err != nil {
		return nil, fmt.Errorf("scopeguide: table: %w", err)
	}
	if t.Format != tableFormat {
		return nil, fmt.Errorf("scopeguide: table format %q, want %q", t.Format, tableFormat)
	}
	if t.Default == "" || len(t.Fixed) == 0 || t.MaxScopes <= 0 {
		return nil, fmt.Errorf("scopeguide: table header incomplete")
	}
	g := &Guide{
		upstream:  t.Upstream,
		def:       t.Default,
		maxScopes: t.MaxScopes,
		universe:  make(map[string]struct{}, len(t.Universe)),
		rows:      make(map[string]*Postnummer, len(t.Postnumre)),
		alias:     t.Aliases,
	}
	for _, f := range t.Fixed {
		g.fixed = append(g.fixed, Scope{f, KindFixed})
	}
	for _, s := range t.Universe {
		g.universe[s] = struct{}{}
	}
	for i := range t.Postnumre {
		g.rows[t.Postnumre[i].Code] = &t.Postnumre[i]
	}
	regions, err := parseRegions(regionsSrc)
	if err != nil {
		return nil, err
	}
	g.regions = regions
	return g, nil
}

// parseRegions reads regions.json keeping its key order, which is the
// order meshguide reports region hits in.
func parseRegions(src []byte) ([]region, error) {
	dec := json.NewDecoder(bytes.NewReader(src))
	if tok, err := dec.Token(); err != nil || tok != json.Delim('{') {
		return nil, fmt.Errorf("scopeguide: regions.json: not an object")
	}
	var out []region
	for dec.More() {
		tok, err := dec.Token()
		if err != nil {
			return nil, fmt.Errorf("scopeguide: regions.json: %w", err)
		}
		key, _ := tok.(string)
		var v struct {
			Geometry struct {
				Type        string         `json:"type"`
				Coordinates [][][2]float64 `json:"coordinates"`
			} `json:"geometry"`
		}
		if err := dec.Decode(&v); err != nil {
			return nil, fmt.Errorf("scopeguide: regions.json %s: %w", key, err)
		}
		if v.Geometry.Type != "Polygon" || len(v.Geometry.Coordinates) == 0 {
			return nil, fmt.Errorf("scopeguide: regions.json %s: geometry %q not supported", key, v.Geometry.Type)
		}
		r := region{key: key, rings: v.Geometry.Coordinates, bbox: [4]float64{180, 90, -180, -90}}
		for _, ring := range r.rings {
			for _, p := range ring {
				r.bbox[0], r.bbox[2] = min(r.bbox[0], p[0]), max(r.bbox[2], p[0])
				r.bbox[1], r.bbox[3] = min(r.bbox[1], p[1]), max(r.bbox[3], p[1])
			}
		}
		out = append(out, r)
	}
	return out, nil
}

// Upstream names the vendored meshguide commit the table was made from.
func (g *Guide) Upstream() Upstream { return g.upstream }

// MaxScopes is the firmware's region cap the generator enforces (32 less '*').
func (g *Guide) MaxScopes() int { return g.maxScopes }

// Postnummer returns the table row for a DAGI postnummer code; a street
// postcode resolves to its group's row.
func (g *Guide) Postnummer(code string) (Postnummer, bool) {
	if k, ok := g.alias[code]; ok {
		code = k
	}
	p, ok := g.rows[code]
	if !ok {
		return Postnummer{}, false
	}
	return *p, true
}

// RegionHits returns the meshguide regions whose polygon contains the
// point, in regions.json order, exactly as scopes.js scopesForPoint does.
func (g *Guide) RegionHits(lat, lon float64) []string {
	var hits []string
	for i := range g.regions {
		r := &g.regions[i]
		if lon < r.bbox[0] || lon > r.bbox[2] || lat < r.bbox[1] || lat > r.bbox[3] {
			continue
		}
		if pointInPolygon(lon, lat, r.rings) {
			hits = append(hits, r.key)
		}
	}
	return hits
}

// Recommend returns meshguide's recommendation for a position whose DAGI
// postnummer is code (the caller's DAGI membership). An empty or unknown
// code means the position is outside Denmark: no recommendation.
func (g *Guide) Recommend(lat, lon float64, code string) Recommendation {
	p, ok := g.Postnummer(code)
	if !ok {
		return Recommendation{}
	}
	hits := g.RegionHits(lat, lon)
	scopes := make([]Scope, 0, len(g.fixed)+len(hits)+len(p.Postal))
	scopes = append(scopes, g.fixed...)
	seen := make(map[string]struct{}, cap(scopes))
	for _, s := range g.fixed {
		seen[s.Name] = struct{}{}
	}
	add := func(name string, k Kind) {
		if _, dup := seen[name]; !dup {
			seen[name] = struct{}{}
			scopes = append(scopes, Scope{name, k})
		}
	}
	for _, h := range hits {
		add(h, KindRegion)
	}
	for _, s := range p.Postal {
		add(s, KindPostal)
	}
	return Recommendation{
		Covered:        true,
		Postnummer:     p.Code,
		PostnummerName: p.Name,
		PostalData:     len(p.Postal) > 0,
		Default:        g.def,
		Scopes:         scopes,
	}
}

// IsMeshguideScope reports whether name (with or without "#", exact case)
// is in meshguide's scope universe at the vendored commit.
func (g *Guide) IsMeshguideScope(name string) bool {
	_, ok := g.universe[strings.TrimPrefix(strings.TrimSpace(name), "#")]
	return ok
}

// pointInPolygon is scopes.js pointInPolygon: inside the outer ring and
// outside every hole. Point and rings are [lng, lat].
func pointInPolygon(x, y float64, rings [][][2]float64) bool {
	if len(rings) == 0 || !pointInRing(x, y, rings[0]) {
		return false
	}
	for _, hole := range rings[1:] {
		if pointInRing(x, y, hole) {
			return false
		}
	}
	return true
}

// pointInRing is scopes.js pointInRing, operation for operation, so the
// float results match the JS engine (no multiply-add to fuse: the product
// is divided before the add).
func pointInRing(x, y float64, ring [][2]float64) bool {
	inside := false
	n := len(ring)
	for i, j := 0, n-1; i < n; j, i = i, i+1 {
		xi, yi := ring[i][0], ring[i][1]
		xj, yj := ring[j][0], ring[j][1]
		if (yi > y) != (yj > y) && x < (xj-xi)*(y-yi)/(yj-yi)+xi {
			inside = !inside
		}
	}
	return inside
}
