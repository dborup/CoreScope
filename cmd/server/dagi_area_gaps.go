package main

// #1034 M1 — DAGI gap data for the Areas (DAGI) gap list, computed in the
// existing area pass (dagi_area_stats.go): no new pass, no per-request work.
//
// One gap definition (owner, 2026-12-03), used by the comparison's badges,
// by the gap list and by the distance step alike (noRepeater, noObserver):
//
//   - no-repeater: no repeater with a position in the area, of any health.
//     A kommune whose repeaters are all stale is not a gap; the row says
//     when the latest of them was last seen (StaleRepeaterLastSeen).
//   - no-observer: no listed (registered) observer with a position in the
//     area, the silent ones included (observersTotal).
//   - no-nodes sets both. nothing-heard is unchanged.
//
// For a row with a gap the pass measures the distance from the area's
// border to the nearest candidate: a visible repeater, or a listed visible
// observer, that counts in some DAGI area (so a node at sea or abroad is
// none). Hidden nodes and identities are never candidates, the same rule
// as every count of the pass. Cost: the candidates go into a 0.1° grid
// once per pass; each gap row searches the grid in rings outwards from its
// bounding box and stops as soon as no unvisited cell can be nearer, and a
// candidate's exact distance reads only the border chunks (16 edges each,
// with a bounding box) that can still beat the best so far. The geometry
// is the embedded asset's (simplified: kommune 60 m, postnummer 225 m), and
// the result is the great-circle distance to the nearest border point.
//
// Population: Danmarks Statistik, 1 January (FOLK1A per kommune, POSTNR1
// per postnummer), a static table embedded next to the boundaries
// (dagi/dagi-population.json, scripts/build-dagi-population.py), shown with
// its credit.
//
// Config: dagi.gapLinks (typed, empty by default), the recruiting links the
// gap list will show (M2); exposed on /api/config/dagi. Customizer later
// (AGENTS.md rule 8).

import (
	"encoding/json"
	"fmt"
	"math"
	"strings"
	"sync"

	"github.com/meshcore-analyzer/configkey"
)

// noRepeater and noObserver are the gap definition (see the file comment).
func (c *dagiAreaCounts) noRepeater() bool { return c.repeaters == 0 }
func (c *dagiAreaCounts) noObserver() bool { return c.observersTotal == 0 }

// dagiAreaGaps is a row's gaps: no-nodes (no visible node with a position
// in the area), no-repeater, no-observer (noRepeater, noObserver; both set
// for an empty area), nothing-heard (nodes, but no packet was heard by an
// observer in the area or relayed by one of its nodes).
func dagiAreaGaps(c *dagiAreaCounts) []string {
	var g []string
	if c.nodes == 0 {
		g = append(g, "no-nodes")
	}
	if c.noRepeater() {
		g = append(g, "no-repeater")
	}
	if c.noObserver() {
		g = append(g, "no-observer")
	}
	if c.nodes > 0 && c.heard == 0 && c.relayed == 0 {
		g = append(g, "nothing-heard")
	}
	return g
}

/* ---------- border distance ---------- */

// dagiKmPerDegree is one degree of latitude in km (mean Earth radius
// 6371 km, as haversineKm).
const dagiKmPerDegree = 6371.0 * math.Pi / 180

// dagiGeomChunkSegs is the edges per border chunk.
const dagiGeomChunkSegs = 16

// dagiGeomChunk is a run of one feature's edges and their bounding box, in
// asset units.
type dagiGeomChunk struct {
	minX, minY, maxX, maxY float64
	segs                   []dagiSeg // a sub-slice of the feature's edges
}

// dagiSlotGeom is a slot's border: every member feature's edges in chunks.
type dagiSlotGeom struct {
	minX, minY, maxX, maxY float64
	chunks                 []dagiGeomChunk
}

func dagiSlotGeometry(li *dagiLayerIndex, key string) dagiSlotGeom {
	g := dagiSlotGeom{minX: math.Inf(1), minY: math.Inf(1), maxX: math.Inf(-1), maxY: math.Inf(-1)}
	for _, fi := range li.members(key) {
		f := &li.features[fi]
		g.minX, g.minY = math.Min(g.minX, f.minX), math.Min(g.minY, f.minY)
		g.maxX, g.maxY = math.Max(g.maxX, f.maxX), math.Max(g.maxY, f.maxY)
		for lo := 0; lo < len(f.segs); lo += dagiGeomChunkSegs {
			ch := dagiGeomChunk{minX: math.Inf(1), minY: math.Inf(1), maxX: math.Inf(-1), maxY: math.Inf(-1),
				segs: f.segs[lo:min(lo+dagiGeomChunkSegs, len(f.segs))]}
			for _, s := range ch.segs {
				ch.minX, ch.maxX = math.Min(ch.minX, math.Min(s.x0, s.x1)), math.Max(ch.maxX, math.Max(s.x0, s.x1))
				ch.minY, ch.maxY = math.Min(ch.minY, math.Min(s.y0, s.y1)), math.Max(ch.maxY, math.Max(s.y0, s.y1))
			}
			g.chunks = append(g.chunks, ch)
		}
	}
	return g
}

// dagiGapCandidate is a node a gap distance can measure to: its position in
// asset units and km per unit east-west (kx) and north-south (ky). kx is
// set per area, at the mean of the candidate's and the area's latitude, so
// the planar search picks the same border point as the great circle
// (within metres at 150 km).
type dagiGapCandidate struct {
	lat, lon, x, y, kx, ky float64
}

func newDagiGapCandidate(q, lat, lon float64) dagiGapCandidate {
	ky := q * dagiKmPerDegree
	return dagiGapCandidate{lat: lat, lon: lon, x: lon / q, y: lat / q, kx: ky * math.Cos(lat*math.Pi/180), ky: ky}
}

// at is c scaled for an area whose latitude midpoint is midLat.
func (c *dagiGapCandidate) at(midLat float64) dagiGapCandidate {
	cc := *c
	cc.kx = c.ky * math.Cos((c.lat+midLat)/2*math.Pi/180)
	return cc
}

// boxD2 is the squared planar distance (km², the candidate's local scale)
// from c to a box; 0 inside.
func (c *dagiGapCandidate) boxD2(minX, minY, maxX, maxY float64) float64 {
	dx := math.Max(0, math.Max(minX-c.x, c.x-maxX)) * c.kx
	dy := math.Max(0, math.Max(minY-c.y, c.y-maxY)) * c.ky
	return dx*dx + dy*dy
}

// border is the squared planar distance from c to g's border when it is
// below best, and the nearest border point (asset units).
func (c *dagiGapCandidate) border(g *dagiSlotGeom, best float64) (float64, float64, float64, bool) {
	found := false
	var px, py float64
	for i := range g.chunks {
		ch := &g.chunks[i]
		if c.boxD2(ch.minX, ch.minY, ch.maxX, ch.maxY) >= best {
			continue
		}
		for _, s := range ch.segs {
			// In km around c: a = s0 - c, d = s1 - s0.
			ax, ay := (s.x0-c.x)*c.kx, (s.y0-c.y)*c.ky
			dx, dy := (s.x1-s.x0)*c.kx, (s.y1-s.y0)*c.ky
			t := 0.0
			if l2 := dx*dx + dy*dy; l2 > 0 {
				t = math.Max(0, math.Min(1, -(ax*dx+ay*dy)/l2))
			}
			ex, ey := ax+t*dx, ay+t*dy
			if d2 := ex*ex + ey*ey; d2 < best {
				best, found = d2, true
				px, py = s.x0+t*(s.x1-s.x0), s.y0+t*(s.y1-s.y0)
			}
		}
	}
	return best, px, py, found
}

// dagiGapGrid is one pass's candidates of one kind in dagiCellUnits cells.
type dagiGapGrid struct {
	q             float64
	cands         []dagiGapCandidate
	minCX, minCY  int
	nx, ny        int
	cells         [][]int32
	maxLat        float64 // the northernmost candidate's |latitude|
	measuredPairs int     // nearest calls: one per (gap row, kind)
}

func newDagiGapGrid(q float64, cands []dagiGapCandidate) *dagiGapGrid {
	g := &dagiGapGrid{q: q, cands: cands}
	if len(cands) == 0 {
		return g
	}
	minCX, minCY, maxCX, maxCY := math.MaxInt, math.MaxInt, math.MinInt, math.MinInt
	maxLat := -90.0
	for _, c := range cands {
		cx, cy := dagiCell(c.x), dagiCell(c.y)
		minCX, minCY, maxCX, maxCY = min(minCX, cx), min(minCY, cy), max(maxCX, cx), max(maxCY, cy)
		maxLat = math.Max(maxLat, math.Abs(c.lat))
	}
	g.minCX, g.minCY, g.nx, g.ny = minCX, minCY, maxCX-minCX+1, maxCY-minCY+1
	g.cells = make([][]int32, g.nx*g.ny)
	for i, c := range cands {
		k := (dagiCell(c.y)-minCY)*g.nx + dagiCell(c.x) - minCX
		g.cells[k] = append(g.cells[k], int32(i))
	}
	g.maxLat = maxLat
	return g
}

// nearest is the great-circle km from g's nearest candidate to geom's
// border; ok false when there is no candidate.
func (g *dagiGapGrid) nearest(geom *dagiSlotGeom) (float64, bool) {
	g.measuredPairs++
	if len(g.cands) == 0 || len(geom.chunks) == 0 {
		return 0, false
	}
	x0, y0 := dagiCell(geom.minX)-g.minCX, dagiCell(geom.minY)-g.minCY
	x1, y1 := dagiCell(geom.maxX)-g.minCX, dagiCell(geom.maxY)-g.minCY
	midLat := (geom.minY + geom.maxY) / 2 * g.q
	// The narrowest cell width in km at any scale this search uses: kx is
	// at a latitude no further north than the northernmost candidate or
	// the area, so that cosine bounds it from below.
	north := math.Min(90, math.Max(g.maxLat, math.Abs(geom.maxY*g.q)))
	cellKm := dagiCellUnits * g.q * dagiKmPerDegree * math.Cos(north*math.Pi/180)
	best := math.Inf(1)
	var bc *dagiGapCandidate
	var bx, by float64
	visit := func(cx, cy int) {
		if cx < 0 || cy < 0 || cx >= g.nx || cy >= g.ny {
			return
		}
		for _, i := range g.cells[cy*g.nx+cx] {
			c := g.cands[i].at(midLat)
			if c.boxD2(geom.minX, geom.minY, geom.maxX, geom.maxY) >= best {
				continue
			}
			if d2, px, py, ok := c.border(geom, best); ok {
				best, bc, bx, by = d2, &g.cands[i], px, py
			}
		}
	}
	for k := 0; ; k++ {
		for cy := y0 - k; cy <= y1+k; cy++ {
			if cy == y0-k || cy == y1+k || k == 0 {
				for cx := x0 - k; cx <= x1+k; cx++ {
					visit(cx, cy)
				}
			} else {
				visit(x0-k, cy)
				visit(x1+k, cy)
			}
		}
		// Every unvisited candidate is at least k cells from the box.
		reach := float64(k) * cellKm
		if bc != nil && best <= reach*reach {
			break
		}
		if x0-k <= 0 && y0-k <= 0 && x1+k >= g.nx-1 && y1+k >= g.ny-1 {
			break
		}
	}
	if bc == nil {
		return 0, false
	}
	return haversineKm(bc.lat, bc.lon, by*g.q, bx*g.q), true
}

// dagiNearestKm is the distance from the border of area key in layer l to
// the nearest of cands (built with the index's quantum): one search, for
// tests and one-off use; the pass reuses one grid.
func dagiNearestKm(idx *dagiIndex, cands []dagiGapCandidate, l DagiLayer, key string) (float64, bool) {
	geom := dagiSlotGeometry(&idx.layers[l], key)
	return newDagiGapGrid(idx.quantum, cands).nearest(&geom)
}

// gapDistances measures, for every row with a gap, the distance to the
// nearest candidate of the missing kind. Runs after finish (observersTotal
// is final) and outside the store lock. Returns the (row, kind) count.
func (b *dagiAreaBuilder) gapDistances(geom []dagiSlotGeom, q float64) int {
	var reps, obs []dagiGapCandidate
	for pk, an := range b.nodes {
		p, ok := b.snap.nodes[pk]
		if !ok {
			continue
		}
		if normalizeRole(an.n.Role) == "repeater" {
			reps = append(reps, newDagiGapCandidate(q, p.lat, p.lon))
		}
		if b.seenObs[an] || b.listed[an] {
			obs = append(obs, newDagiGapCandidate(q, p.lat, p.lon))
		}
	}
	rg, og := newDagiGapGrid(q, reps), newDagiGapGrid(q, obs)
	for si := range b.rows {
		c := &b.rows[si]
		if c.noRepeater() {
			if d, ok := rg.nearest(&geom[si]); ok {
				c.nearestRepeaterKm = &d
			}
		}
		if c.noObserver() {
			if d, ok := og.nearest(&geom[si]); ok {
				c.nearestObserverKm = &d
			}
		}
	}
	return rg.measuredPairs + og.measuredPairs
}

/* ---------- population (Danmarks Statistik) ---------- */

const dagiPopulationFormat = "corescope-dagi-population/1"

// DagiPopulationSource is where the population comes from; Credit must be
// shown wherever a population is.
type DagiPopulationSource struct {
	Credit        string `json:"credit"`
	Owner         string `json:"owner"`
	ReferenceDate string `json:"referenceDate"`
	License       string `json:"license"`
	LicenseURL    string `json:"licenseUrl"`
	TermsURL      string `json:"termsUrl"`
	// Tables are the Statistikbanken tables and periods, e.g. "FOLK1A 2026K1".
	Tables []string `json:"tables"`
}

// dagiPopulation is the parsed table: population by kommunekode and by
// postnummer.
type dagiPopulation struct {
	kommune, postnummer map[string]int
	source              DagiPopulationSource
}

// dagiPopulationFile is dagi/dagi-population.json.
type dagiPopulationFile struct {
	Format        string `json:"format"`
	ReferenceDate string `json:"referenceDate"`
	Credit        string `json:"credit"`
	Owner         string `json:"owner"`
	License       string `json:"license"`
	LicenseURL    string `json:"licenseUrl"`
	TermsURL      string `json:"termsUrl"`
	Tables        []struct {
		ID   string `json:"id"`
		Time string `json:"time"`
	} `json:"tables"`
	Kommune    map[string]int `json:"kommune"`
	Postnummer map[string]int `json:"postnummer"`
}

func parseDagiPopulation(raw []byte) (*dagiPopulation, error) {
	var f dagiPopulationFile
	if err := json.Unmarshal(raw, &f); err != nil {
		return nil, err
	}
	if f.Format != dagiPopulationFormat || f.Credit == "" || len(f.Kommune) == 0 {
		return nil, fmt.Errorf("population table: format %q, credit %q, %d kommuner", f.Format, f.Credit, len(f.Kommune))
	}
	for _, m := range []map[string]int{f.Kommune, f.Postnummer} {
		for code, v := range m {
			if v < 0 {
				return nil, fmt.Errorf("population table: %s is %d", code, v)
			}
		}
	}
	p := &dagiPopulation{kommune: f.Kommune, postnummer: f.Postnummer, source: DagiPopulationSource{
		Credit: f.Credit, Owner: f.Owner, ReferenceDate: f.ReferenceDate, License: f.License, LicenseURL: f.LicenseURL, TermsURL: f.TermsURL,
		Tables: make([]string, 0, len(f.Tables))}}
	for _, t := range f.Tables {
		p.source.Tables = append(p.source.Tables, t.ID+" "+t.Time)
	}
	return p, nil
}

// dagiPopulationDefault is the embedded table, parsed on first use.
var dagiPopulationDefault = sync.OnceValues(func() (*dagiPopulation, error) {
	raw, err := dagiAssets.ReadFile("dagi/dagi-population.json")
	if err != nil {
		return nil, err
	}
	return parseDagiPopulation(raw)
})

// dagiSlotPopulations is each slot's population, -1 for none: a kommune by
// its code, a postnummer (group) as the sum of its members the table has.
func dagiSlotPopulations(idx *dagiIndex, t *dagiAreaSlots, p *dagiPopulation) []int {
	out := make([]int, len(t.slots))
	for si := range t.slots {
		out[si] = -1
		sl := &t.slots[si]
		switch sl.layer {
		case DagiKommune:
			if v, ok := p.kommune[sl.key]; ok {
				out[si] = v
			}
		case DagiPostnummer:
			li := &idx.layers[DagiPostnummer]
			for _, fi := range li.members(sl.key) {
				if v, ok := p.postnummer[li.features[fi].area.Code]; ok {
					out[si] = max(out[si], 0) + v
				}
			}
		}
	}
	return out
}

/* ---------- dagi.gapLinks ---------- */

// DagiGapLinks are the gap list's recruiting links: an observer guide and
// hardware recommendations, each an absolute http(s) URL or a path on this
// site ("/observer/"). Empty: no link.
type DagiGapLinks struct {
	ObserverGuideURL string `json:"observerGuideUrl,omitempty"`
	HardwareURL      string `json:"hardwareUrl,omitempty"`
}

// validGapLinkURL: validSourceURL, or a site path ("/x", not "//x"), short
// and without whitespace or backslashes.
func validGapLinkURL(s string) bool {
	if validSourceURL(s) {
		return true
	}
	return len(s) <= recAdvertsSourceURLMax && strings.HasPrefix(s, "/") && !strings.HasPrefix(s, "//") &&
		!strings.ContainsAny(s, " \t\r\n\\")
}

// readDagiGapLinks reads dagi.gapLinks by its exact keys; nil when absent,
// not an object or with no valid link. A bad value logs and is left out.
func readDagiGapLinks(keys *configkey.Doc, logf func(string, ...interface{})) *DagiGapLinks {
	raw := keys.Get("dagi", "gapLinks")
	if raw == nil {
		return nil
	}
	var obj struct{}
	if kioskDecode(raw, &obj) != nil {
		logf("[config] dagi.gapLinks is not an object; ignored (no links)")
		return nil
	}
	var out DagiGapLinks
	for _, f := range []struct {
		key string
		dst *string
	}{{"observerGuideUrl", &out.ObserverGuideURL}, {"hardwareUrl", &out.HardwareURL}} {
		v := keys.Get("dagi", "gapLinks", f.key)
		if v == nil {
			continue
		}
		var s string
		if kioskDecode(v, &s) != nil || (s != "" && !validGapLinkURL(s)) {
			logf("[config] dagi.gapLinks.%s is not an absolute http(s) URL or a /path on this site; ignored (no link)", f.key)
			continue
		}
		*f.dst = s
	}
	if out == (DagiGapLinks{}) {
		return nil
	}
	return &out
}
