package main

import (
	"math"
	"sort"
	"sync"

	"github.com/meshcore-analyzer/geofilter"
)

// The raster frame: affine in lon/lat (x = lon scaled by cos 56°), so a
// straight edge here is a straight edge in the [lat, lon] space the ray
// casting works in. Distances are true to within about 5% east-west
// across Denmark's latitudes (54.5°–57.8°).
const (
	frameLon0   = 7.3
	frameLat0   = 54.2
	frameLon1   = 15.7
	frameLat1   = 58.2
	kmPerDegLat = 111.32
)

var kmPerDegLon = math.Cos(56*math.Pi/180) * kmPerDegLat

// grid is a raster of nx by ny square cells of cellKm. Cell (i, j) spans
// [i, i+1] x [j, j+1] in cell units; its centre decides what it holds.
type grid struct {
	nx, ny int
	cellKm float64
}

func newGrid(cellKm float64) grid {
	return grid{
		nx:     int(math.Ceil((frameLon1 - frameLon0) * kmPerDegLon / cellKm)),
		ny:     int(math.Ceil((frameLat1 - frameLat0) * kmPerDegLat / cellKm)),
		cellKm: cellKm,
	}
}

// xy maps [lat, lon] to cell units.
func (g grid) xy(p [2]float64) (x, y float64) {
	return (p[1] - frameLon0) * kmPerDegLon / g.cellKm, (p[0] - frameLat0) * kmPerDegLat / g.cellKm
}

// latLon maps cell units to [lat, lon].
func (g grid) latLon(x, y float64) [2]float64 {
	return [2]float64{frameLat0 + y*g.cellKm/kmPerDegLat, frameLon0 + x*g.cellKm/kmPerDegLon}
}

// fillEvenOdd sets every cell whose centre is inside the rings, even-odd
// over all of them together, with the same half-open rule as
// geofilter.PointInPolygon.
func (g grid) fillEvenOdd(rings [][][2]float64, mask []bool) {
	rows := make([][]float64, g.ny)
	for _, r := range rings {
		for k := range r {
			x0, y0 := g.xy(r[k])
			x1, y1 := g.xy(r[(k+1)%len(r)])
			if y0 == y1 {
				continue
			}
			lo, hi := math.Min(y0, y1), math.Max(y0, y1)
			j0 := max(int(math.Ceil(lo-0.5)), 0)
			j1 := min(int(math.Ceil(hi-0.5))-1, g.ny-1)
			for j := j0; j <= j1; j++ {
				yc := float64(j) + 0.5
				rows[j] = append(rows[j], x0+(yc-y0)*(x1-x0)/(y1-y0))
			}
		}
	}
	for j, xs := range rows {
		sort.Float64s(xs)
		for k := 0; k+1 < len(xs); k += 2 {
			i0 := max(int(math.Ceil(xs[k]-0.5)), 0)
			i1 := min(int(math.Ceil(xs[k+1]-0.5))-1, g.nx-1)
			for i := i0; i <= i1; i++ {
				mask[j*g.nx+i] = true
			}
		}
	}
}

// markEdges sets every cell a ring edge passes through (sampled at an
// eighth of a cell), so a cell that holds any part of the boundary counts
// as land even when its centre does not.
func (g grid) markEdges(rings [][][2]float64, mask []bool) {
	for _, r := range rings {
		for k := range r {
			x0, y0 := g.xy(r[k])
			x1, y1 := g.xy(r[(k+1)%len(r)])
			n := int(math.Ceil(math.Hypot(x1-x0, y1-y0)*8)) + 1
			for s := 0; s <= n; s++ {
				t := float64(s) / float64(n)
				i, j := int(math.Floor(x0+float64(t*(x1-x0)))), int(math.Floor(y0+float64(t*(y1-y0))))
				if i >= 0 && i < g.nx && j >= 0 && j < g.ny {
					mask[j*g.nx+i] = true
				}
			}
		}
	}
}

// markNear sets every cell within r (cells, an axis-aligned box) of a
// ring vertex, so no cell edge passes nearer than r to a vertex outside
// its own cell.
func (g grid) markNear(rings [][][2]float64, r float64, mask []bool) {
	for _, ring := range rings {
		for _, v := range ring {
			x, y := g.xy(v)
			for _, j := range [2]int{int(math.Floor(y - r)), int(math.Floor(y + r))} {
				for _, i := range [2]int{int(math.Floor(x - r)), int(math.Floor(x + r))} {
					if i >= 0 && i < g.nx && j >= 0 && j < g.ny {
						mask[j*g.nx+i] = true
					}
				}
			}
		}
	}
}

const edtInf = 1e20

// dt1d is the Felzenszwalb-Huttenlocher squared distance transform of f
// (n values) into d.
func dt1d(f []float64, n int, d []float64, v []int, z []float64) {
	k := 0
	v[0] = 0
	z[0] = math.Inf(-1)
	z[1] = math.Inf(1)
	for q := 1; q < n; q++ {
		fq := f[q] + float64(q*q)
		s := (fq - (f[v[k]] + float64(v[k]*v[k]))) / float64(2*q-2*v[k])
		for s <= z[k] {
			k--
			s = (fq - (f[v[k]] + float64(v[k]*v[k]))) / float64(2*q-2*v[k])
		}
		k++
		v[k] = q
		z[k] = s
		z[k+1] = math.Inf(1)
	}
	k = 0
	for q := 0; q < n; q++ {
		for z[k+1] < float64(q) {
			k++
		}
		dq := float64(q - v[k])
		d[q] = float64(dq*dq) + f[v[k]]
	}
}

// parallelFor runs fn(lo, hi) over [0, n) in a few fixed chunks. Each
// index is handled by exactly one call, so the result does not depend on
// scheduling.
func parallelFor(n int, fn func(lo, hi int)) {
	const workers = 8
	var wg sync.WaitGroup
	step := (n + workers - 1) / workers
	for lo := 0; lo < n; lo += step {
		wg.Add(1)
		go func(lo, hi int) {
			defer wg.Done()
			fn(lo, hi)
		}(lo, min(lo+step, n))
	}
	wg.Wait()
}

// edt returns every cell's Euclidean distance, in cells, to the nearest
// set cell of mask (+Inf if mask is empty). It works in exact integers
// until the square root, so it is the same on every platform.
func (g grid) edt(mask []bool) []float32 {
	nx, ny := g.nx, g.ny
	rowD := make([]float32, nx*ny)
	parallelFor(ny, func(lo, hi int) {
		f := make([]float64, nx)
		d := make([]float64, nx)
		v := make([]int, nx)
		z := make([]float64, nx+1)
		for j := lo; j < hi; j++ {
			for i := 0; i < nx; i++ {
				f[i] = edtInf
				if mask[j*nx+i] {
					f[i] = 0
				}
			}
			dt1d(f, nx, d, v, z)
			for i := 0; i < nx; i++ {
				rowD[j*nx+i] = float32(d[i])
			}
		}
	})
	dist := make([]float32, nx*ny)
	parallelFor(nx, func(lo, hi int) {
		f := make([]float64, ny)
		d := make([]float64, ny)
		v := make([]int, ny)
		z := make([]float64, ny+1)
		for i := lo; i < hi; i++ {
			for j := 0; j < ny; j++ {
				f[j] = float64(rowD[j*nx+i])
			}
			dt1d(f, ny, d, v, z)
			for j := 0; j < ny; j++ {
				if d[j] >= edtInf/2 {
					dist[j*nx+i] = float32(math.Inf(1))
					continue
				}
				dist[j*nx+i] = float32(math.Sqrt(d[j]))
			}
		}
	})
	return dist
}

// components labels the 4-connected components of mask from 1 up, in
// row-major order of their first cell; 0 is unset. It returns the labels
// and each component's size (index 0 unused).
func (g grid) components(mask []bool) ([]int32, []int) {
	lab := make([]int32, g.nx*g.ny)
	sizes := []int{0}
	var queue []int32
	for s := range mask {
		if !mask[s] || lab[s] != 0 {
			continue
		}
		id := int32(len(sizes))
		lab[s] = id
		queue = append(queue[:0], int32(s))
		n := 0
		for len(queue) > 0 {
			c := int(queue[len(queue)-1])
			queue = queue[:len(queue)-1]
			n++
			i, j := c%g.nx, c/g.nx
			for _, nb := range [4][2]int{{i - 1, j}, {i + 1, j}, {i, j - 1}, {i, j + 1}} {
				if nb[0] < 0 || nb[0] >= g.nx || nb[1] < 0 || nb[1] >= g.ny {
					continue
				}
				q := nb[1]*g.nx + nb[0]
				if mask[q] && lab[q] == 0 {
					lab[q] = id
					queue = append(queue, int32(q))
				}
			}
		}
		sizes = append(sizes, n)
	}
	return lab, sizes
}

// segmentsCross reports whether segments ab and cd meet (touching or
// overlapping counts).
func segmentsCross(a, b, c, d [2]float64) bool {
	orient := func(p, q, r [2]float64) float64 {
		return float64((q[0]-p[0])*(r[1]-p[1])) - float64((q[1]-p[1])*(r[0]-p[0]))
	}
	onSeg := func(p, q, r [2]float64) bool {
		return math.Min(p[0], q[0]) <= r[0] && r[0] <= math.Max(p[0], q[0]) &&
			math.Min(p[1], q[1]) <= r[1] && r[1] <= math.Max(p[1], q[1])
	}
	d1, d2 := orient(c, d, a), orient(c, d, b)
	d3, d4 := orient(a, b, c), orient(a, b, d)
	if ((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0)) {
		return true
	}
	return (d1 == 0 && onSeg(c, d, a)) || (d2 == 0 && onSeg(c, d, b)) ||
		(d3 == 0 && onSeg(a, b, c)) || (d4 == 0 && onSeg(a, b, d))
}

// selfIntersection finds two edges of the closed ring that meet other
// than at the vertex adjacent edges share, or two adjacent edges that
// fold back along each other (a spike).
func selfIntersection(poly [][2]float64) (int, int, bool) {
	n := len(poly)
	for i := 0; i < n; i++ {
		a, b, c := poly[i], poly[(i+1)%n], poly[(i+2)%n]
		cross := float64((b[0]-a[0])*(c[1]-b[1])) - float64((b[1]-a[1])*(c[0]-b[0]))
		dot := float64((b[0]-a[0])*(c[0]-b[0])) + float64((b[1]-a[1])*(c[1]-b[1]))
		if cross == 0 && dot < 0 {
			return i, (i + 1) % n, true
		}
		for j := i + 1; j < n; j++ {
			if j == i+1 || (i == 0 && j == n-1) {
				continue
			}
			if segmentsCross(a, b, poly[j], poly[(j+1)%n]) {
				return i, j, true
			}
		}
	}
	return 0, 0, false
}

// edgeIndex buckets ring edges by cellDeg cells for distance queries.
type edgeIndex struct {
	cellDeg float64
	buckets map[[2]int][][2][2]float64
}

func newEdgeIndex(rings [][][2]float64, cellDeg float64) *edgeIndex {
	ix := &edgeIndex{cellDeg: cellDeg, buckets: make(map[[2]int][][2][2]float64)}
	for _, r := range rings {
		for k := range r {
			a, b := r[k], r[(k+1)%len(r)]
			// An edge goes into every bucket its bbox meets.
			i0, i1 := ix.cell(math.Min(a[0], b[0])), ix.cell(math.Max(a[0], b[0]))
			j0, j1 := ix.cell(math.Min(a[1], b[1])), ix.cell(math.Max(a[1], b[1]))
			for i := i0; i <= i1; i++ {
				for j := j0; j <= j1; j++ {
					ix.buckets[[2]int{i, j}] = append(ix.buckets[[2]int{i, j}], [2][2]float64{a, b})
				}
			}
		}
	}
	return ix
}

func (ix *edgeIndex) cell(v float64) int { return int(math.Floor(v / ix.cellDeg)) }

// dist is the distance in km from (lat, lon) to the nearest edge, looking
// only maxKm far; beyond that it returns +Inf.
func (ix *edgeIndex) dist(lat, lon, maxKm float64) float64 {
	dLat := maxKm / kmPerDegLat
	dLon := maxKm / (kmPerDegLat * math.Cos(lat*math.Pi/180))
	best := math.Inf(1)
	for i := ix.cell(lat - dLat); i <= ix.cell(lat+dLat); i++ {
		for j := ix.cell(lon - dLon); j <= ix.cell(lon+dLon); j++ {
			for _, e := range ix.buckets[[2]int{i, j}] {
				if d := geofilter.DistToSegmentKm(lat, lon, e[0], e[1]); d < best {
					best = d
				}
			}
		}
	}
	if best > maxKm {
		return math.Inf(1)
	}
	return best
}

// near reports whether an edge lies within km of (lat, lon).
func (ix *edgeIndex) near(lat, lon, km float64) bool {
	return !math.IsInf(ix.dist(lat, lon, km), 1)
}
