package main

import (
	"container/heap"
	"errors"
	"fmt"
	"math"
	"sort"

	"github.com/meshcore-analyzer/geofilter"
)

// params are the construction's knobs, in km. Config for later (AGENTS.md
// rule 8): none of these is a server setting; the server reads only the
// polygon this writes.
type params struct {
	// CellKm is the raster cell size.
	CellKm float64
	// MarginKm is the sea kept outside the coast. It is set in the raster
	// frame, which reads east-west distances up to 5% long north of 56°
	// and up to 3% short south of it, so 1.6 here keeps at least about
	// 1.5 km on the ground.
	MarginKm float64
	// OutlineKm is how far out the outline is traced before the
	// simplification, which may cut back in to MarginKm: the band between
	// the two is what lets a chord cut across a bend of the coast.
	OutlineKm float64
	// BridgeKm is the closing radius: sea gaps between Danish land parts
	// up to about 2*(BridgeKm-OutlineKm) wide are closed.
	BridgeKm float64
	// MedianKm: within this distance of foreign land, the sea nearer to
	// foreign land than to Danish land (beyond the median line) is kept
	// outside.
	MedianKm float64
	// BorderSlackKm: foreign cells this near Danish land are left
	// unprotected, so the ring may cut about that far (plus up to a cell)
	// into Germany along the land border. One cell (0.05) frees only the
	// German cells that share an edge with a Danish one: that halves the
	// border's vertices for about 0.1 km at most into Germany.
	BorderSlackKm float64
	// CorridorKm is the width of the corridors that join islands the
	// closing leaves apart.
	CorridorKm float64
	// ToleranceKm is the simplification tolerance: no traced vertex is
	// farther than this from the chord that replaces it.
	ToleranceKm float64
}

func defaultParams() params {
	return params{
		CellKm:        0.05,
		MarginKm:      1.6,
		OutlineKm:     3,
		BridgeKm:      12,
		MedianKm:      10,
		CorridorKm:    2,
		BorderSlackKm: 0.05,
		ToleranceKm:   2,
	}
}

// foreignIsland is a hand-made ellipse for a foreign island Natural Earth
// lacks. Not survey data; the median line it shifts is what matters.
type foreignIsland struct {
	Name              string
	Lat, Lon          float64
	LengthKm, WidthKm float64
	BearingDeg        float64 // of the long axis, clockwise from north
}

var foreignIslands = []foreignIsland{
	// Ven (Sweden), mid-Øresund: about 4.5 by 2.4 km, 7.5 km².
	{"Ven", 55.9080, 12.6920, 4.5, 2.4, 0},
	// Hallands Väderö (Sweden), off Kullaberg: about 3 km² (as in
	// scripts/gen-dhm-foreign-land.py).
	{"Hallands Väderö", 56.4470, 12.5600, 2, 2, 0},
}

func (fi foreignIsland) ring() [][2]float64 {
	const n = 32
	b := fi.BearingDeg * math.Pi / 180
	r := make([][2]float64, 0, n)
	for k := 0; k < n; k++ {
		t := 2 * math.Pi * float64(k) / n
		// ellipse in its own frame (u along the long axis), then rotated
		u, w := fi.LengthKm/2*math.Cos(t), fi.WidthKm/2*math.Sin(t)
		north := float64(u*math.Cos(b)) - float64(w*math.Sin(b))
		east := float64(u*math.Sin(b)) + float64(w*math.Cos(b))
		r = append(r, [2]float64{
			fi.Lat + north/kmPerDegLat,
			fi.Lon + east/(kmPerDegLat*math.Cos(fi.Lat*math.Pi/180)),
		})
	}
	return r
}

// buildResult is the polygon and some numbers about how it was made.
type buildResult struct {
	Polygon   [][2]float64
	Corridors int
	Repairs   int
	Traced    int
	Pins      int
}

// cellMasks are the raster's classes.
type cellMasks struct {
	g grid
	// region is the area the ring encloses before simplification.
	region []bool
	// in must stay inside, out must stay outside.
	in, out []bool
	// pins are points (cell units) that must stay inside, checked
	// exactly: DAGI vertices too near the region's edge for the cells
	// around them to protect them.
	pins [][2]float64
}

func build(src inputs, p params) (*buildResult, error) {
	dkRings, err := loadDagiRings(src.Dagi)
	if err != nil {
		return nil, err
	}
	fl, err := loadForeignLand(src.Foreign)
	if err != nil {
		return nil, err
	}
	g := newGrid(p.CellKm)
	m, corridors, err := classify(g, dkRings, fl, p)
	if err != nil {
		return nil, err
	}
	ring, err := m.trace()
	if err != nil {
		return nil, err
	}
	res := &buildResult{Corridors: corridors, Traced: len(ring)}
	pinned := m.pinEdgeVertices(dkRings)
	for res.Repairs = 0; ; res.Repairs++ {
		if res.Repairs > 20 {
			return nil, errors.New("DAGI vertices still outside after 20 repair rounds")
		}
		poly, err := m.simplify(ring, p.ToleranceKm/p.CellKm)
		if err != nil {
			return nil, err
		}
		// Pin every DAGI vertex the rounded ring leaves outside, and
		// simplify again.
		before := make(map[[2]float64]bool, len(pinned))
		for v := range pinned {
			before[v] = true
		}
		// A vertex shared by several rings is met once per ring.
		missed := 0
		for _, r := range dkRings {
			for _, v := range r {
				if geofilter.PointInPolygon(v[0], v[1], poly) {
					continue
				}
				missed++
				if pinned[v] {
					if before[v] {
						return nil, fmt.Errorf("pinned DAGI vertex %v outside", v)
					}
					continue
				}
				pinned[v] = true
				x, y := g.xy(v)
				m.pins = append(m.pins, [2]float64{x, y})
			}
		}
		if missed == 0 {
			res.Polygon = poly
			res.Pins = len(m.pins)
			return res, nil
		}
	}
}

// pinEdgeVertices pins the DAGI vertices within two cells of the
// region's edge, where a chord can pass between a vertex and every cell
// centre near it: along the land border and wherever the median line
// leaves less than the margin. It returns the pinned set.
func (m *cellMasks) pinEdgeVertices(dkRings [][][2]float64) map[[2]float64]bool {
	g := m.g
	pinned := make(map[[2]float64]bool)
	for _, r := range dkRings {
		for _, v := range r {
			if pinned[v] {
				continue
			}
			x, y := g.xy(v)
			ci, cj := int(math.Floor(x)), int(math.Floor(y))
			edge := false
			for dj := -2; dj <= 2 && !edge; dj++ {
				for di := -2; di <= 2; di++ {
					i, j := ci+di, cj+dj
					if i < 0 || i >= g.nx || j < 0 || j >= g.ny || !m.region[j*g.nx+i] {
						edge = true
						break
					}
				}
			}
			if edge {
				pinned[v] = true
				m.pins = append(m.pins, [2]float64{x, y})
			}
		}
	}
	return pinned
}

// classify builds the region and the in/out constraints.
func classify(g grid, dkRings [][][2]float64, fl foreignLand, p params) (*cellMasks, int, error) {
	n := g.nx * g.ny
	cells := func(km float64) float32 { return float32(km / g.cellKm) }

	dk := danishMask(g, dkRings)
	fo := foreignMask(g, fl, dk)

	dDK := g.edt(dk)
	dFO := g.edt(fo)

	// Closing: grow by BridgeKm, shrink back to OutlineKm.
	far := make([]bool, n)
	for c := range far {
		far[c] = dDK[c] > cells(p.BridgeKm)
	}
	dFar := g.edt(far)

	m := &cellMasks{g: g, region: make([]bool, n), in: make([]bool, n), out: make([]bool, n)}
	for c := 0; c < n; c++ {
		danishSide := dDK[c] < dFO[c]
		m.region[c] = danishSide && dFar[c] >= cells(p.BridgeKm-p.OutlineKm)
		m.out[c] = (fo[c] && dDK[c] > cells(p.BorderSlackKm)) || (!danishSide && dFO[c] <= cells(p.MedianKm) && dDK[c] > cells(p.BorderSlackKm))
		// Sea within the margin, kept two cells clear of the median line.
		m.in[c] = dk[c] || (dDK[c] <= cells(p.MarginKm) && dFO[c]-dDK[c] >= 2)
	}

	corridors, err := m.joinComponents(cells(p.CorridorKm))
	if err != nil {
		return nil, 0, err
	}
	if err := m.fillHolesAndSaddles(); err != nil {
		return nil, 0, err
	}
	for c := 0; c < n; c++ {
		if m.in[c] && !m.region[c] {
			return nil, 0, fmt.Errorf("protected cell %d outside the region", c)
		}
		if m.out[c] && m.region[c] {
			return nil, 0, fmt.Errorf("foreign cell %d inside the region", c)
		}
	}
	return m, corridors, nil
}

// routeCells is the coarse routing grid's cell size, in raster cells.
const routeCells = 10

// danishMask is Danish land: every cell whose centre is in a kommune or
// that a kommune border passes through, and every cell within
// pinClearance of a kommune vertex.
func danishMask(g grid, dkRings [][][2]float64) []bool {
	dk := make([]bool, g.nx*g.ny)
	g.fillEvenOdd(dkRings, dk)
	g.markEdges(dkRings, dk)
	g.markNear(dkRings, pinClearance, dk)
	return dk
}

// foreignMask is foreign land: Natural Earth without the border box's
// slivers, plus foreignIslands, never over Danish land (dk).
func foreignMask(g grid, fl foreignLand, dk []bool) []bool {
	fo := make([]bool, g.nx*g.ny)
	g.fillEvenOdd(fl.Rings, fo)
	dropBorderBoxSlivers(g, fo, fl.BorderBox)
	for _, fi := range foreignIslands {
		g.fillEvenOdd([][][2]float64{fi.ring()}, fo)
	}
	for c := range fo {
		fo[c] = fo[c] && !dk[c]
	}
	return fo
}

// dropBorderBoxSlivers clears every foreign component that lies wholly
// inside b ([lat0, lon0, lat1, lon1], neighbour_land.txt's border_box).
// In that box scripts/gen-areacard-land.py counts Natural Earth's Denmark
// minus DAGI Denmark as foreign land, so the DAGI land border has German
// land right up to it. Natural Earth's coarse Danish coast leaves slivers
// of that in Danish sea (off Als, Kegnæs, in Flensborg Fjord). Real
// German land there is one component that reaches outside the box (Sylt
// and Föhr cross its edges too).
func dropBorderBoxSlivers(g grid, fo []bool, b [4]float64) {
	lab, sizes := g.components(fo)
	inside := make([]bool, len(sizes))
	for id := range inside {
		inside[id] = true
	}
	const slack = 0.01
	for c, l := range lab {
		if l == 0 || !inside[l] {
			continue
		}
		p := g.latLon(float64(c%g.nx)+0.5, float64(c/g.nx)+0.5)
		if p[0] < b[0]-slack || p[0] > b[2]+slack || p[1] < b[1]-slack || p[1] > b[3]+slack {
			inside[l] = false
		}
	}
	for c, l := range lab {
		if l != 0 && inside[l] {
			fo[c] = false
		}
	}
}

// joinComponents links the region's components by corridors along a
// minimum spanning tree of sea routes that avoid foreign cells. Routes are
// found on a coarse grid (routeCells raster cells a side) by a Dijkstra
// grown from every component at once; where two components' fronts meet
// is a candidate link, its cost the route length. Each chosen route is
// then pulled straight (the fewest segments that pass no foreign raster
// cell) and widened to widthCells. It returns the number of corridors.
func (m *cellMasks) joinComponents(widthCells float32) (int, error) {
	g := m.g
	lab, sizes := g.components(m.region)
	k := len(sizes) - 1
	if k <= 1 {
		return 0, nil
	}
	cnx, cny := (g.nx+routeCells-1)/routeCells, (g.ny+routeCells-1)/routeCells
	cn := cnx * cny
	owner := make([]int32, cn) // component a coarse cell is reached from
	blocked := make([]bool, cn)
	for c, l := range lab {
		cc := (c/g.nx/routeCells)*cnx + (c%g.nx)/routeCells
		if l != 0 && (owner[cc] == 0 || l < owner[cc]) {
			owner[cc] = l
		}
		if m.out[c] {
			blocked[cc] = true
		}
	}
	type link struct {
		a, b int32 // component labels, a < b
		u, v int32 // the coarse cells where the fronts meet
		cost float64
	}
	best := make(map[[2]int32]link)
	offer := func(l link) {
		if l.a > l.b {
			l.a, l.b, l.u, l.v = l.b, l.a, l.v, l.u
		}
		key := [2]int32{l.a, l.b}
		if cur, ok := best[key]; !ok || l.cost < cur.cost || (l.cost == cur.cost && (l.u < cur.u || (l.u == cur.u && l.v < cur.v))) {
			best[key] = l
		}
	}
	// A coarse cell holding two components links them at no cost.
	for c, l := range lab {
		cc := int32((c/g.nx/routeCells)*cnx + (c%g.nx)/routeCells)
		if l != 0 && l != owner[cc] {
			offer(link{owner[cc], l, cc, cc, 0})
		}
	}
	dist := make([]float64, cn)
	parent := make([]int32, cn)
	h := &routeHeap{}
	for c := 0; c < cn; c++ {
		parent[c] = -1
		dist[c] = math.Inf(1)
		if owner[c] != 0 {
			dist[c] = 0
			heap.Push(h, routeItem{0, int32(c)})
		}
	}
	steps := [8][3]float64{{1, 0, 1}, {-1, 0, 1}, {0, 1, 1}, {0, -1, 1},
		{1, 1, math.Sqrt2}, {1, -1, math.Sqrt2}, {-1, 1, math.Sqrt2}, {-1, -1, math.Sqrt2}}
	// passable: diagonal moves need both orthogonal cells open
	move := func(c int, s [3]float64) (int, bool) {
		i, j := c%cnx+int(s[0]), c/cnx+int(s[1])
		if i < 0 || i >= cnx || j < 0 || j >= cny {
			return 0, false
		}
		q := j*cnx + i
		if s[0] != 0 && s[1] != 0 && (blocked[(c/cnx)*cnx+i] || blocked[j*cnx+c%cnx]) {
			return 0, false
		}
		return q, true
	}
	for h.Len() > 0 {
		it := heap.Pop(h).(routeItem)
		c := int(it.cell)
		if it.d > dist[c] {
			continue
		}
		for _, s := range steps {
			q, ok := move(c, s)
			if !ok {
				continue
			}
			if owner[q] != 0 && owner[q] != owner[c] {
				offer(link{owner[c], owner[q], int32(c), int32(q), dist[c] + s[2] + dist[q]})
				continue
			}
			if blocked[q] && owner[q] == 0 {
				continue
			}
			if nd := dist[c] + s[2]; nd < dist[q] {
				dist[q], owner[q], parent[q] = nd, owner[c], int32(c)
				heap.Push(h, routeItem{nd, int32(q)})
			}
		}
	}
	links := make([]link, 0, len(best))
	for _, l := range best {
		links = append(links, l)
	}
	sort.Slice(links, func(x, y int) bool {
		if links[x].cost != links[y].cost {
			return links[x].cost < links[y].cost
		}
		if links[x].a != links[y].a {
			return links[x].a < links[y].a
		}
		return links[x].b < links[y].b
	})
	set := make([]int32, k+1)
	for i := range set {
		set[i] = int32(i)
	}
	find := func(x int32) int32 {
		for set[x] != x {
			set[x] = set[set[x]]
			x = set[x]
		}
		return x
	}
	centre := func(c int32) [2]float64 {
		return [2]float64{(float64(int(c)%cnx) + 0.5) * routeCells, (float64(int(c)/cnx) + 0.5) * routeCells}
	}
	used := 0
	for _, l := range links {
		ra, rb := find(l.a), find(l.b)
		if ra == rb {
			continue
		}
		set[ra] = rb
		// the route: u back to its source, reversed, then v to its source
		var path [][2]float64
		for c := l.u; c >= 0; c = parent[c] {
			path = append(path, centre(c))
		}
		for i, j := 0, len(path)-1; i < j; i, j = i+1, j-1 {
			path[i], path[j] = path[j], path[i]
		}
		for c := l.v; c >= 0; c = parent[c] {
			path = append(path, centre(c))
		}
		pulled := m.pull(path)
		for s := 0; s+1 < len(pulled); s++ {
			m.corridor(pulled[s], pulled[s+1], widthCells/2)
		}
		used++
	}
	if _, sizes := g.components(m.region); len(sizes)-1 != 1 {
		return used, fmt.Errorf("region still in %d parts after %d corridors", len(sizes)-1, used)
	}
	return used, nil
}

type routeItem struct {
	d    float64
	cell int32
}

// routeHeap orders by distance, then cell, so the search is deterministic.
type routeHeap []routeItem

func (h routeHeap) Len() int { return len(h) }
func (h routeHeap) Less(i, j int) bool {
	return h[i].d < h[j].d || (h[i].d == h[j].d && h[i].cell < h[j].cell)
}
func (h routeHeap) Swap(i, j int) { h[i], h[j] = h[j], h[i] }
func (h *routeHeap) Push(x any)   { *h = append(*h, x.(routeItem)) }
func (h *routeHeap) Pop() any {
	old := *h
	it := old[len(old)-1]
	*h = old[:len(old)-1]
	return it
}

// clear reports whether the segment a-b (cell units) passes no foreign
// raster cell, sampled at a quarter cell.
func (m *cellMasks) clear(a, b [2]float64) bool {
	g := m.g
	n := int(math.Ceil(math.Hypot(b[0]-a[0], b[1]-a[1])*4)) + 1
	for s := 0; s <= n; s++ {
		t := float64(s) / float64(n)
		i, j := int(math.Floor(a[0]+float64(t*(b[0]-a[0])))), int(math.Floor(a[1]+float64(t*(b[1]-a[1]))))
		if i < 0 || i >= g.nx || j < 0 || j >= g.ny || m.out[j*g.nx+i] {
			return false
		}
	}
	return true
}

// pull straightens a route: from each kept point, jump to the farthest
// later point still in clear sight.
func (m *cellMasks) pull(path [][2]float64) [][2]float64 {
	out := [][2]float64{path[0]}
	for i := 0; i < len(path)-1; {
		j := i + 1
		for k := len(path) - 1; k > i+1; k-- {
			if m.clear(path[i], path[k]) {
				j = k
				break
			}
		}
		out = append(out, path[j])
		i = j
	}
	return out
}

// corridor adds the region cells whose centre is within half of segment
// a-b (cell units), foreign cells excepted.
func (m *cellMasks) corridor(a, b [2]float64, half float32) {
	g := m.g
	ax, ay, bx, by := a[0], a[1], b[0], b[1]
	h := float64(half)
	i0, i1 := int(math.Floor(math.Min(ax, bx)-h)), int(math.Ceil(math.Max(ax, bx)+h))
	j0, j1 := int(math.Floor(math.Min(ay, by)-h)), int(math.Ceil(math.Max(ay, by)+h))
	dx, dy := bx-ax, by-ay
	l2 := float64(dx*dx) + float64(dy*dy)
	for j := max(j0, 0); j <= min(j1, g.ny-1); j++ {
		for i := max(i0, 0); i <= min(i1, g.nx-1); i++ {
			cx, cy := float64(i)+0.5, float64(j)+0.5
			t := 0.0
			if l2 > 0 {
				t = math.Max(0, math.Min(1, (float64((cx-ax)*dx)+float64((cy-ay)*dy))/l2))
			}
			px, py := ax+float64(t*dx)-cx, ay+float64(t*dy)-cy
			c := j*g.nx + i
			if float64(px*px)+float64(py*py) <= float64(h*h) && !m.out[c] {
				m.region[c] = true
			}
		}
	}
}

// fillHolesAndSaddles makes the region's outline one simple ring: every
// enclosed hole is filled, and every 2x2 block where region cells touch
// only at a corner gets one more region cell.
func (m *cellMasks) fillHolesAndSaddles() error {
	g := m.g
	for round := 0; ; round++ {
		if round > 50 {
			return errors.New("saddles do not settle")
		}
		// Holes: the non-region cells not 4-connected to the raster's edge.
		outside := make([]bool, len(m.region))
		var queue []int
		push := func(c int) {
			if !m.region[c] && !outside[c] {
				outside[c] = true
				queue = append(queue, c)
			}
		}
		for i := 0; i < g.nx; i++ {
			push(i)
			push((g.ny-1)*g.nx + i)
		}
		for j := 0; j < g.ny; j++ {
			push(j * g.nx)
			push(j*g.nx + g.nx - 1)
		}
		for len(queue) > 0 {
			c := queue[len(queue)-1]
			queue = queue[:len(queue)-1]
			i, j := c%g.nx, c/g.nx
			if i > 0 {
				push(c - 1)
			}
			if i+1 < g.nx {
				push(c + 1)
			}
			if j > 0 {
				push(c - g.nx)
			}
			if j+1 < g.ny {
				push(c + g.nx)
			}
		}
		for c := range m.region {
			if !m.region[c] && !outside[c] {
				if m.out[c] {
					return fmt.Errorf("foreign cell %d enclosed by the region", c)
				}
				m.region[c] = true
			}
		}
		changed := false
		for j := 0; j+1 < g.ny; j++ {
			for i := 0; i+1 < g.nx; i++ {
				a, b := j*g.nx+i, j*g.nx+i+1
				c, d := a+g.nx, b+g.nx
				var e1, e2 int
				switch {
				case m.region[a] && m.region[d] && !m.region[b] && !m.region[c]:
					e1, e2 = b, c
				case m.region[b] && m.region[c] && !m.region[a] && !m.region[d]:
					e1, e2 = a, d
				default:
					continue
				}
				switch {
				case !m.out[e1]:
					m.region[e1] = true
				case !m.out[e2]:
					m.region[e2] = true
				default:
					return fmt.Errorf("saddle between foreign cells %d and %d", e1, e2)
				}
				changed = true
			}
		}
		if !changed {
			return nil
		}
	}
}

// trace walks the region's outline counter-clockwise (region on the left)
// and returns the corners where it turns, in cell units.
func (m *cellMasks) trace() ([][2]float64, error) {
	g := m.g
	at := func(i, j int) bool {
		return i >= 0 && i < g.nx && j >= 0 && j < g.ny && m.region[j*g.nx+i]
	}
	start := -1
	for c, r := range m.region {
		if r {
			start = c
			break
		}
	}
	if start < 0 {
		return nil, errors.New("empty region")
	}
	si, sj := start%g.nx, start/g.nx
	if si == 0 || sj == 0 {
		return nil, errors.New("region touches the raster edge")
	}
	// The first region cell in row-major order has no region cell left of
	// it or below it, so its lower-left corner is a turn of the outline.
	// Walk from there east, region on the left; directions 0 east,
	// 1 north, 2 west, 3 south.
	dirs := [4][2]int{{1, 0}, {0, 1}, {-1, 0}, {0, -1}}
	x, y, d := si, sj, 0
	pts := [][2]float64{{float64(si), float64(sj)}}
	for steps := 0; ; steps++ {
		if steps > 4*len(m.region) {
			return nil, errors.New("trace does not close")
		}
		x, y = x+dirs[d][0], y+dirs[d][1]
		if x == si && y == sj {
			break
		}
		// the cells ahead-left and ahead-right of corner (x, y)
		var al, ar bool
		switch d {
		case 0:
			al, ar = at(x, y), at(x, y-1)
		case 1:
			al, ar = at(x-1, y), at(x, y)
		case 2:
			al, ar = at(x-1, y-1), at(x-1, y)
		case 3:
			al, ar = at(x, y-1), at(x-1, y-1)
		}
		nd := d
		switch {
		case !al:
			nd = (d + 1) % 4
		case ar:
			nd = (d + 3) % 4
		}
		if nd != d {
			pts = append(pts, [2]float64{float64(x), float64(y)})
			d = nd
		}
	}
	if len(pts) < 4 {
		return nil, errors.New("degenerate outline")
	}
	return pts, nil
}

// checker answers whether a closed loop encloses (even-odd, at cell
// centres) any protected cell, in or out.
type checker struct {
	g   grid
	pre []uint16 // per row, the count of protected cells left of column i
	// pinRows holds the pins by the raster row they lie in.
	pinRows map[int][][2]float64
}

// pinClearance is how near (cells) a chord may pass a pin: 0.02 cells,
// 1 m, above the 0.64 m the output's rounding to 1e-5 degrees can move a
// vertex. Every cell within it of a DAGI vertex is Danish (markNear), so
// the traced outline keeps it too.
const pinClearance = 0.02

func newChecker(m *cellMasks) *checker {
	g := m.g
	pre := make([]uint16, g.ny*(g.nx+1))
	for j := 0; j < g.ny; j++ {
		base := j * (g.nx + 1)
		for i := 0; i < g.nx; i++ {
			v := pre[base+i]
			c := j*g.nx + i
			if m.in[c] || m.out[c] {
				v++
			}
			pre[base+i+1] = v
		}
	}
	rows := make(map[int][][2]float64)
	for _, p := range m.pins {
		j := int(math.Floor(p[1]))
		rows[j] = append(rows[j], p)
	}
	return &checker{g: g, pre: pre, pinRows: rows}
}

// pinsClean reports whether the loop (its last edge the chord) encloses
// no pin and the chord passes no pin nearer than pinClearance.
func (ck *checker) pinsClean(loop [][2]float64) bool {
	if len(ck.pinRows) == 0 {
		return true
	}
	minX, minY := math.Inf(1), math.Inf(1)
	maxX, maxY := math.Inf(-1), math.Inf(-1)
	for _, p := range loop {
		minX, maxX = math.Min(minX, p[0]), math.Max(maxX, p[0])
		minY, maxY = math.Min(minY, p[1]), math.Max(maxY, p[1])
	}
	a, b := loop[len(loop)-1], loop[0]
	for j := int(math.Floor(minY - 1)); j <= int(math.Floor(maxY+1)); j++ {
		for _, p := range ck.pinRows[j] {
			if p[0] < minX-1 || p[0] > maxX+1 || p[1] < minY-1 || p[1] > maxY+1 {
				continue
			}
			if distToSeg(p, a, b) < pinClearance {
				return false
			}
			in := false
			for k := range loop {
				q0, q1 := loop[k], loop[(k+1)%len(loop)]
				if (q0[1] > p[1]) != (q1[1] > p[1]) &&
					p[0] < (q1[0]-q0[0])*(p[1]-q0[1])/(q1[1]-q0[1])+q0[0] {
					in = !in
				}
			}
			if in {
				return false
			}
		}
	}
	return true
}

func distToSeg(p, a, b [2]float64) float64 {
	dx, dy := b[0]-a[0], b[1]-a[1]
	l2 := float64(dx*dx) + float64(dy*dy)
	t := 0.0
	if l2 > 0 {
		t = math.Max(0, math.Min(1, (float64((p[0]-a[0])*dx)+float64((p[1]-a[1])*dy))/l2))
	}
	return math.Hypot(a[0]+float64(t*dx)-p[0], a[1]+float64(t*dy)-p[1])
}

type rowX struct {
	row int32
	x   float64
}

func (ck *checker) clean(loop [][2]float64, buf []rowX) ([]rowX, bool) {
	g := ck.g
	xs := buf[:0]
	for k := range loop {
		x0, y0 := loop[k][0], loop[k][1]
		x1, y1 := loop[(k+1)%len(loop)][0], loop[(k+1)%len(loop)][1]
		if y0 == y1 {
			continue
		}
		lo, hi := math.Min(y0, y1), math.Max(y0, y1)
		j0 := max(int(math.Ceil(lo-0.5)), 0)
		j1 := min(int(math.Ceil(hi-0.5))-1, g.ny-1)
		for j := j0; j <= j1; j++ {
			yc := float64(j) + 0.5
			xs = append(xs, rowX{int32(j), x0 + (yc-y0)*(x1-x0)/(y1-y0)})
		}
	}
	sort.Slice(xs, func(a, b int) bool {
		if xs[a].row != xs[b].row {
			return xs[a].row < xs[b].row
		}
		return xs[a].x < xs[b].x
	})
	for s := 0; s < len(xs); {
		e := s
		for e < len(xs) && xs[e].row == xs[s].row {
			e++
		}
		base := int(xs[s].row) * (g.nx + 1)
		for k := s; k+1 < e; k += 2 {
			i0 := max(int(math.Ceil(xs[k].x-0.5)), 0)
			i1 := min(int(math.Ceil(xs[k+1].x-0.5)), g.nx) // exclusive
			if i1 > i0 && ck.pre[base+i1]-ck.pre[base+i0] > 0 {
				return xs, false
			}
		}
		s = e
	}
	return xs, true
}

// simplify reduces the closed traced ring (cell units) and returns the
// result as rounded [lat, lon] pairs. Cells are protected at their centres
// in cell units: a centre within rounding distance (0.64 m) of a chord
// may land on either side once the ring is rounded, so the cell classes
// hold to the raster's precision, and DAGI vertices exactly (pins and the
// final check in build). From each kept vertex it jumps to
// the farthest later vertex whose chord is valid (found by galloping, then
// bisecting). A chord may replace a stretch of the ring only if no vertex
// of the stretch is farther than tol from it, and the loop the two form
// encloses no protected cell and no pin: then nothing protected changes
// sides, whatever the rest of the ring does (even-odd). Chords whose
// rounded result makes the ring cross itself are banned and the pass
// repeated.
func (m *cellMasks) simplify(ring [][2]float64, tol float64) ([][2]float64, error) {
	ck := newChecker(m)
	n := len(ring)
	pt := func(k int) [2]float64 { return ring[k%n] }
	banned := make(map[[2]int]bool)
	var buf []rowX
	var loop [][2]float64
	valid := func(a, b int) bool {
		if b-a < 2 {
			return true
		}
		if banned[[2]int{a % n, b % n}] {
			return false
		}
		pa, pb := pt(a), pt(b)
		for k := a + 1; k < b; k++ {
			if distToSeg(pt(k), pa, pb) > tol {
				return false
			}
		}
		loop = loop[:0]
		for k := a; k <= b; k++ {
			loop = append(loop, pt(k))
		}
		var ok bool
		buf, ok = ck.clean(loop, buf)
		return ok && ck.pinsClean(loop)
	}
	for round := 0; round < 100; round++ {
		keep := []int{0}
		for i := 0; ; {
			// gallop: lo is valid, hi is not (or past the end)
			lo, hi := i+1, n+1
			for step := 2; i+step <= n; step *= 2 {
				if !valid(i, i+step) {
					hi = i + step
					break
				}
				lo = i + step
			}
			if hi > n && lo < n && valid(i, n) {
				lo = n
			}
			for hi-lo > 1 && lo < n {
				mid := (lo + hi) / 2
				if mid > n {
					break
				}
				if valid(i, mid) {
					lo = mid
				} else {
					hi = mid
				}
			}
			if lo >= n {
				break
			}
			keep = append(keep, lo)
			i = lo
		}
		poly := make([][2]float64, len(keep))
		for i, k := range keep {
			ll := m.g.latLon(ring[k][0], ring[k][1])
			poly[i] = [2]float64{math.Round(ll[0]*1e5) / 1e5, math.Round(ll[1]*1e5) / 1e5}
		}
		i, j, crossing := selfIntersection(poly)
		if !crossing {
			return poly, nil
		}
		next := func(x int) int {
			if x+1 < len(keep) {
				return keep[x+1]
			}
			return 0
		}
		banned[[2]int{keep[i], next(i)}] = true
		banned[[2]int{keep[j], next(j)}] = true
	}
	return nil, errors.New("ring still crosses itself after 100 rounds")
}
