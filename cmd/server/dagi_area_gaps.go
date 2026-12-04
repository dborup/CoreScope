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
// the result is the great-circle distance to the nearest border point. The
// work per row is bounded on a sparse network too, where nearly every row
// is a gap and the candidates are far away (nearest: no empty rings, cells
// opened nearest-first, border blocks read nearest-first).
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
	"sort"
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

// dagiGeomChunkSegs is the edges per border chunk, dagiGeomBlockChunks the
// chunks per block.
const (
	dagiGeomChunkSegs   = 16
	dagiGeomBlockChunks = 16
)

// dagiGeomChunk is a run of one feature's edges and their bounding box, in
// asset units.
type dagiGeomChunk struct {
	minX, minY, maxX, maxY float64
	segs                   []dagiSeg // a sub-slice of the feature's edges
}

// dagiGeomBlock is a run of a slot's chunks (chunks[lo:hi]) and their
// bounding box.
type dagiGeomBlock struct {
	minX, minY, maxX, maxY float64
	lo, hi                 int
}

// dagiSlotGeom is a slot's border: every member feature's edges in chunks,
// the chunks in blocks.
type dagiSlotGeom struct {
	minX, minY, maxX, maxY float64
	chunks                 []dagiGeomChunk
	blocks                 []dagiGeomBlock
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
	for lo := 0; lo < len(g.chunks); lo += dagiGeomBlockChunks {
		b := dagiGeomBlock{minX: math.Inf(1), minY: math.Inf(1), maxX: math.Inf(-1), maxY: math.Inf(-1),
			lo: lo, hi: min(lo+dagiGeomBlockChunks, len(g.chunks))}
		for _, ch := range g.chunks[b.lo:b.hi] {
			b.minX, b.minY = math.Min(b.minX, ch.minX), math.Min(b.minY, ch.minY)
			b.maxX, b.maxY = math.Max(b.maxX, ch.maxX), math.Max(b.maxY, ch.maxY)
		}
		g.blocks = append(g.blocks, b)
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
// below best, and the nearest border point (asset units). It reads the
// block nearest c first, so best is tight before the others are pruned by
// their boxes, then only the blocks and chunks whose box can still beat it.
func (c *dagiGapCandidate) border(g *dagiSlotGeom, best float64) (float64, float64, float64, bool) {
	first, firstLB := -1, math.Inf(1)
	for bi := range g.blocks {
		b := &g.blocks[bi]
		if lb := c.boxD2(b.minX, b.minY, b.maxX, b.maxY); lb < firstLB {
			first, firstLB = bi, lb
		}
	}
	found := false
	var px, py float64
	scan := func(b *dagiGeomBlock) {
		for i := b.lo; i < b.hi; i++ {
			ch := &g.chunks[i]
			if c.boxD2(ch.minX, ch.minY, ch.maxX, ch.maxY) >= best {
				continue
			}
			c.nearestOn(ch.segs, &best, &px, &py, &found)
		}
	}
	if first < 0 || firstLB >= best {
		return best, px, py, false
	}
	scan(&g.blocks[first])
	for bi := range g.blocks {
		if b := &g.blocks[bi]; bi != first && c.boxD2(b.minX, b.minY, b.maxX, b.maxY) < best {
			scan(b)
		}
	}
	return best, px, py, found
}

// nearestOn lowers *best to the squared planar distance from c to the
// nearest of segs when that is below it, with the point (asset units).
func (c *dagiGapCandidate) nearestOn(segs []dagiSeg, best, px, py *float64, found *bool) {
	for _, s := range segs {
		// In km around c: a = s0 - c, d = s1 - s0.
		ax, ay := (s.x0-c.x)*c.kx, (s.y0-c.y)*c.ky
		dx, dy := (s.x1-s.x0)*c.kx, (s.y1-s.y0)*c.ky
		t := 0.0
		if l2 := dx*dx + dy*dy; l2 > 0 {
			t = math.Max(0, math.Min(1, -(ax*dx+ay*dy)/l2))
		}
		ex, ey := ax+t*dx, ay+t*dy
		if d2 := ex*ex + ey*ey; d2 < *best {
			*best, *found = d2, true
			*px, *py = s.x0+t*(s.x1-s.x0), s.y0+t*(s.y1-s.y0)
		}
	}
}

// dagiGapGrid is one pass's candidates of one kind in dagiCellUnits cells,
// built once per pass (O(candidates)) and shared by every row's search.
type dagiGapGrid struct {
	q             float64
	cands         []dagiGapCandidate
	minCX, minCY  int
	nx, ny        int
	cells         [][]int32
	boxes         []dagiGapCellBox // per cell: its candidates' extent
	maxLat        float64          // the northernmost candidate's |latitude|
	measuredPairs int              // nearest calls: one per (gap row, kind)
	cellVisits    int              // cells the searches examined, in all
	pend          dagiGapHeap      // a search's reached cells; reused
	scaled        []dagiGapScaled  // an opened cell's candidates; reused
}

// dagiGapScaled is a candidate scaled for one area and the squared km to
// the area's bounding box (a lower bound of its border distance).
type dagiGapScaled struct {
	c  dagiGapCandidate
	lb float64
}

// dagiGapCellBox is the extent of one cell's candidates: their bounding box
// (asset units) and latitude range (degrees), for a lower bound of every
// candidate's distance at once.
type dagiGapCellBox struct {
	minX, minY, maxX, maxY, minLat, maxLat float64
}

// lb is a lower bound of the squared km from any of the cell's candidates
// to the box (minX..maxY) of an area at latitude midLat: the box-to-box
// distance at the smallest east-west scale any of them has there. A
// candidate's scale is cos of half its latitude plus midLat (at), smallest
// at whichever end of [minLat, maxLat] makes that sum largest in size.
func (b *dagiGapCellBox) lb(ky, midLat, minX, minY, maxX, maxY float64) float64 {
	far := math.Max(math.Abs(b.minLat+midLat), math.Abs(b.maxLat+midLat)) / 2
	kx := ky * math.Cos(far*math.Pi/180)
	dx := math.Max(0, math.Max(minX-b.maxX, b.minX-maxX)) * kx
	dy := math.Max(0, math.Max(minY-b.maxY, b.minY-maxY)) * ky
	return dx*dx + dy*dy
}

// dagiGapPending is a cell a search has reached but not opened, and lb, a
// lower bound of the squared km from any of its candidates to the area's
// border (dagiGapCellBox.lb).
type dagiGapPending struct {
	lb   float64
	cell int32
}

// dagiGapHeap is a min-heap of pending cells by lb.
type dagiGapHeap []dagiGapPending

func (h *dagiGapHeap) push(p dagiGapPending) {
	*h = append(*h, p)
	a := *h
	for j := len(a) - 1; j > 0; {
		up := (j - 1) / 2
		if a[up].lb <= a[j].lb {
			break
		}
		a[up], a[j] = a[j], a[up]
		j = up
	}
}

func (h *dagiGapHeap) pop() dagiGapPending {
	a := *h
	top := a[0]
	n := len(a) - 1
	a[0] = a[n]
	a = a[:n]
	for j := 0; ; {
		m, l, r := j, 2*j+1, 2*j+2
		if l < n && a[l].lb < a[m].lb {
			m = l
		}
		if r < n && a[r].lb < a[m].lb {
			m = r
		}
		if m == j {
			break
		}
		a[m], a[j] = a[j], a[m]
		j = m
	}
	*h = a
	return top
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
	g.boxes = make([]dagiGapCellBox, g.nx*g.ny)
	for i, c := range cands {
		k := (dagiCell(c.y)-minCY)*g.nx + dagiCell(c.x) - minCX
		b := &g.boxes[k]
		if len(g.cells[k]) == 0 {
			*b = dagiGapCellBox{c.x, c.y, c.x, c.y, c.lat, c.lat}
		}
		b.minX, b.minY, b.maxX, b.maxY = math.Min(b.minX, c.x), math.Min(b.minY, c.y), math.Max(b.maxX, c.x), math.Max(b.maxY, c.y)
		b.minLat, b.maxLat = math.Min(b.minLat, c.lat), math.Max(b.maxLat, c.lat)
		g.cells[k] = append(g.cells[k], int32(i))
	}
	g.maxLat = maxLat
	return g
}

// nearest is the great-circle km from g's nearest candidate to geom's
// border; ok false when there is no candidate.
//
// The search walks rings of cells outwards from geom's bounding box,
// starting at the first ring that reaches the grid and clamped to it, so a
// far area costs no empty rings (review F1). Each non-empty cell it reaches
// goes into a heap by a lower bound of its candidates' distance (their
// extent to geom's bounding box). It opens cells nearest-first, and only
// those no unvisited cell can undercut; an opened cell's candidates are
// bounded one by one, the nearest measured to the border first so the best
// distance is tight, then only those whose bound is still below it. A cell
// or candidate whose bound is no better than the best is never opened or
// measured. It stops when no unvisited cell can be nearer than the best
// (ring k: every unvisited candidate is at least k cells from the box) or
// the ring covers the grid.
func (g *dagiGapGrid) nearest(geom *dagiSlotGeom) (float64, bool) {
	g.measuredPairs++
	if len(g.cands) == 0 || len(geom.chunks) == 0 {
		return 0, false
	}
	x0, y0 := dagiCell(geom.minX)-g.minCX, dagiCell(geom.minY)-g.minCY
	x1, y1 := dagiCell(geom.maxX)-g.minCX, dagiCell(geom.maxY)-g.minCY
	midLat := (geom.minY + geom.maxY) / 2 * g.q
	// The narrowest cell width in km at any scale this search uses: a
	// candidate's kx is at half |its latitude + midLat|, no further from
	// the equator than the furthest candidate or area edge (either edge:
	// south of the equator midLat can exceed the north edge in size), so
	// that cosine bounds it from below.
	north := math.Min(90, math.Max(g.maxLat, math.Max(math.Abs(geom.minY), math.Abs(geom.maxY))*g.q))
	cellKm := dagiCellUnits * g.q * dagiKmPerDegree * math.Cos(north*math.Pi/180)
	best := math.Inf(1)
	bi := int32(-1)
	var bx, by float64
	g.pend = g.pend[:0]
	ky := g.q * dagiKmPerDegree
	visit := func(cx, cy int) {
		g.cellVisits++
		k := cy*g.nx + cx
		if len(g.cells[k]) == 0 {
			return
		}
		if lb := g.boxes[k].lb(ky, midLat, geom.minX, geom.minY, geom.maxX, geom.maxY); lb < best {
			g.pend.push(dagiGapPending{lb: lb, cell: int32(k)})
		}
	}
	// Rings nearer than the grid hold no cell: start at the first that
	// reaches it (Chebyshev distance in cells from the box to the grid).
	for k := max(0, x0-(g.nx-1), -x1, y0-(g.ny-1), -y1); ; k++ {
		// Ring k: rows y0-k and y1+k in full, the columns x0-k and x1+k in
		// between (all of the box at k = 0), clamped to the grid.
		xa, xb := max(x0-k, 0), min(x1+k, g.nx-1)
		for cy := max(y0-k, 0); cy <= min(y1+k, g.ny-1); cy++ {
			if k == 0 || cy == y0-k || cy == y1+k {
				for cx := xa; cx <= xb; cx++ {
					visit(cx, cy)
				}
				continue
			}
			if x0-k >= 0 && x0-k < g.nx {
				visit(x0-k, cy)
			}
			if x1+k >= 0 && x1+k < g.nx {
				visit(x1+k, cy)
			}
		}
		// Every unvisited candidate is at least k cells from the box; none
		// is left once the ring covers the grid.
		covered := x0-k <= 0 && y0-k <= 0 && x1+k >= g.nx-1 && y1+k >= g.ny-1
		reach2 := math.Inf(1)
		if !covered {
			reach2 = float64(k) * cellKm * float64(k) * cellKm
		}
		for len(g.pend) > 0 && g.pend[0].lb < math.Min(best, reach2) {
			ids := g.cells[g.pend.pop().cell]
			// Open the cell: bound each candidate, measure the nearest
			// bound first so best is tight, then the rest it cannot rule
			// out.
			g.scaled = g.scaled[:0]
			first := 0
			for j, i := range ids {
				c := g.cands[i].at(midLat)
				g.scaled = append(g.scaled, dagiGapScaled{c, c.boxD2(geom.minX, geom.minY, geom.maxX, geom.maxY)})
				if g.scaled[j].lb < g.scaled[first].lb {
					first = j
				}
			}
			for n := range ids {
				j := (first + n) % len(ids)
				if g.scaled[j].lb >= best {
					continue
				}
				if d2, px, py, ok := g.scaled[j].c.border(geom, best); ok {
					best, bi, bx, by = d2, ids[j], px, py
				}
			}
		}
		if covered || best <= reach2 {
			break
		}
	}
	if bi < 0 {
		return 0, false
	}
	bc := &g.cands[bi]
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
	// TableLinks are the StatBank tables this layer's numbers come from,
	// with their URLs, for the credit's link (#1119, review F8 on #1117):
	// FOLK1A for kommune, landsdel and region, POSTNR1 for postnummer.
	TableLinks []DagiPopulationTable `json:"tableLinks,omitempty"`
	// tables is every table with its layer, for linksFor.
	tables []dagiPopulationTableRef
}

// DagiPopulationTable is one StatBank table: its id, period and page.
type DagiPopulationTable struct {
	ID     string `json:"id"`
	Period string `json:"period"`
	URL    string `json:"url"`
}

type dagiPopulationTableRef struct {
	layer string // the file's "kommune" or "postnummer"
	table DagiPopulationTable
}

// linksFor is the tables layer l's population comes from: postnumre from
// the postnummer table, every other layer from the kommune table (landsdel
// and region are summed from kommuner).
func (s *DagiPopulationSource) linksFor(l DagiLayer) []DagiPopulationTable {
	want := "kommune"
	if l == DagiPostnummer {
		want = "postnummer"
	}
	var out []DagiPopulationTable
	for _, t := range s.tables {
		if t.layer == want {
			out = append(out, t.table)
		}
	}
	return out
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
		ID    string `json:"id"`
		Time  string `json:"time"`
		URL   string `json:"url"`
		Layer string `json:"layer"`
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
		// Only an http(s) URL becomes a link; the table stays named.
		if validSourceURL(t.URL) {
			p.source.tables = append(p.source.tables, dagiPopulationTableRef{layer: t.Layer,
				table: DagiPopulationTable{ID: t.ID, Period: t.Time, URL: t.URL}})
		}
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

// dagiPopulationLoad is the table the area slots read (a seam for tests),
// dagiPopulationLog the once its load error is logged.
var (
	dagiPopulationLoad = dagiPopulationDefault
	dagiPopulationLog  sync.Once
)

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
	// Landsdel and region have no table of their own: each is the sum of
	// its kommuner (#1119). A kommune's region is its regionskode; its
	// landsdel is the one an inside point of it lies in (kommune, landsdel
	// and region are one topology, so a kommune is in exactly one).
	add := func(l DagiLayer, key string, v int) {
		if si, ok := t.slotOf[l][key]; ok {
			out[si] = max(out[si], 0) + v
		}
	}
	kl := &idx.layers[DagiKommune]
	for fi := range kl.features {
		f := &kl.features[fi]
		v, ok := p.kommune[f.area.Code]
		if !ok {
			continue
		}
		add(DagiRegion, f.region, v)
		if x, y, ok := f.insidePoint(); ok {
			if li := idx.layers[DagiLandsdel].find(x, y); li >= 0 {
				add(DagiLandsdel, idx.layers[DagiLandsdel].features[li].key, v)
			}
		}
	}
	return out
}

// insidePoint is a point inside f, off its border: the middle of the widest
// span a horizontal line cuts out of it (even-odd), trying a few lines
// across its height. Once per kommune per process (the slot table).
func (f *dagiFeature) insidePoint() (x, y float64, ok bool) {
	for _, frac := range []float64{0.5013, 0.3011, 0.7019, 0.1009, 0.9007} {
		y = f.minY + (f.maxY-f.minY)*frac
		var xs []float64
		for i := range f.segs {
			s := &f.segs[i]
			if (s.y0 > y) != (s.y1 > y) {
				xs = append(xs, s.x0+(y-s.y0)*(s.x1-s.x0)/(s.y1-s.y0))
			}
		}
		sort.Float64s(xs)
		best := -1.0
		for i := 0; i+1 < len(xs); i += 2 {
			if w := xs[i+1] - xs[i]; w > best {
				best, x = w, (xs[i]+xs[i+1])/2
			}
		}
		if best > 0 && f.contains(x, y) {
			return x, y, true
		}
	}
	return 0, 0, false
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
