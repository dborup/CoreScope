package main

// #1122 M1 — where an observer with no position of its own is drawn: the
// label point of the postnummer its neighbour estimate falls in, or of the
// nearest postnummer within a cap when the estimate is at sea or abroad.
//
// A label point is a point inside the polygon, chosen once at DAGI load: the
// most interior point of a few horizontal scanlines, so a concave code, a
// code with a hole and a code split over islands all get a point on their own
// land (the plain centroid can be in the sea or in a neighbour). A
// block-sized street postcode is never the answer: a point in one is placed
// by its group (dagi.go's file comment), on the label of the group's largest
// member, so the marker reads "≈ 1050 København K" and pins no block.

import (
	"math"
	"sort"
)

// observerPostnummerCapKm is how far outside every postnummer an estimate
// may lie and still be placed in the nearest one (#1122 owner go,
// 2026-12-03). Beyond it the observer gets no position.
const observerPostnummerCapKm = 10.0

// dagiLabelScanlines is how many horizontal lines dagiLabelPoint tries.
const dagiLabelScanlines = 24

// dagiPreparePlacement computes every feature's label point and, for each
// street-postcode group, the member whose label stands for the group. It runs
// once per load, after dagiGroupStreetPostcodes; quantum is the asset's.
func dagiPreparePlacement(li *dagiLayerIndex, quantum float64) {
	for i := range li.features {
		f := &li.features[i]
		f.label[0], f.label[1] = dagiLabelPoint(f, quantum)
	}
	li.groupRep = make(map[string]int32, len(li.groups))
	for key, members := range li.groups {
		rep := members[0]
		for _, m := range members[1:] {
			if li.features[m].areaM2 > li.features[rep].areaM2 {
				rep = m
			}
		}
		li.groupRep[key] = rep
	}
}

// dagiLabelPoint is a point inside f (asset units): over dagiLabelScanlines
// horizontal lines across f's bbox, the midpoint of an inside interval of
// the even-odd rule, the one farthest from every edge. The lines sit on
// half units and the vertices on whole ones, so a line never passes through
// a vertex and every interval is a true inside run. A feature too flat for
// any line falls back to its first vertex, which is on its boundary and so
// inside (contains counts the boundary).
func dagiLabelPoint(f *dagiFeature, quantum float64) (x, y float64) {
	kx := math.Cos((f.MinY + f.MaxY) / 2 * quantum * math.Pi / 180)
	best := -1.0
	x, y = f.Segs[0].X0, f.Segs[0].Y0
	var xs []float64
	for k := 0; k < dagiLabelScanlines; k++ {
		yy := math.Floor(f.MinY+(f.MaxY-f.MinY)*(float64(k)+0.5)/dagiLabelScanlines) + 0.5
		if yy <= f.MinY || yy >= f.MaxY {
			continue
		}
		xs = xs[:0]
		for i := range f.Segs {
			s := &f.Segs[i]
			if (s.Y0 > yy) != (s.Y1 > yy) {
				xs = append(xs, s.X0+(yy-s.Y0)*(s.X1-s.X0)/(s.Y1-s.Y0))
			}
		}
		sort.Float64s(xs)
		for i := 0; i+1 < len(xs); i += 2 {
			mx := (xs[i] + xs[i+1]) / 2
			if d := dagiEdgeDistance(f, mx, yy, kx); d > best {
				best, x, y = d, mx, yy
			}
		}
	}
	return x, y
}

// dagiEdgeDistance is the distance from (x, y) to f's nearest edge, in
// latitude units, with longitude units scaled by kx (cos of the latitude).
func dagiEdgeDistance(f *dagiFeature, x, y, kx float64) float64 {
	best := math.Inf(1)
	for i := range f.Segs {
		s := &f.Segs[i]
		best = math.Min(best, dagiSegDistance(s.X0*kx, s.Y0, s.X1*kx, s.Y1, x*kx, y))
	}
	return best
}

// dagiSegDistance is the plane distance from (px, py) to segment (x0, y0)-(x1, y1).
func dagiSegDistance(x0, y0, x1, y1, px, py float64) float64 {
	dx, dy := x1-x0, y1-y0
	t := 0.0
	if l2 := dx*dx + dy*dy; l2 > 0 {
		t = math.Max(0, math.Min(1, ((px-x0)*dx+(py-y0)*dy)/l2))
	}
	return math.Hypot(px-(x0+t*dx), py-(y0+t*dy))
}

// placePostnummer is the postnummer feature a WGS84 position is placed in:
// the one it lies in, else the nearest within capKm; a street postcode is
// replaced by its group's representative. ok is false for no position, and
// beyond the cap.
func (idx *dagiIndex) placePostnummer(lat, lon, capKm float64) (int32, bool) {
	x, y, ok := idx.units(lat, lon)
	if !ok {
		return -1, false
	}
	li := &idx.layers[DagiPostnummer]
	i := li.find(x, y)
	if i < 0 {
		if i = li.nearest(lat, lon, x, y, capKm, idx.quantum); i < 0 {
			return -1, false
		}
	}
	if f := &li.features[i]; f.grouped {
		if rep, ok := li.groupRep[f.key]; ok {
			i = rep
		}
	}
	return i, true
}

// nearest is the feature whose border is nearest (x, y) (asset units of the
// WGS84 position lat, lon) and at most capKm away, by precedence on a tie;
// -1 for none. Distances are on a local equirectangular plane at lat, well
// within a metre at 10 km.
func (li *dagiLayerIndex) nearest(lat, lon, x, y, capKm, quantum float64) int32 {
	kmY := 110.574 * quantum                             // km per latitude unit
	kmX := 111.320 * quantum * math.Cos(lat*math.Pi/180) // km per longitude unit
	if !(kmX > 0) || li.NX == 0 {
		return -1
	}
	rx, ry := capKm/kmX, capKm/kmY
	best, bestKm := int32(-1), math.Inf(1)
	cx0, cy0 := max(dagiCell(x-rx), li.MinCX), max(dagiCell(y-ry), li.MinCY)
	for cy := cy0; cy <= min(dagiCell(y+ry), li.MinCY+li.NY-1); cy++ {
		for cx := cx0; cx <= min(dagiCell(x+rx), li.MinCX+li.NX-1); cx++ {
			for _, i := range li.Cells[(cy-li.MinCY)*li.NX+(cx-li.MinCX)] {
				f := &li.features[i]
				// A feature is listed in every cell its bbox meets: read it
				// only in the first of the window's. No set of the ones read:
				// in a city cell of street postcodes it cost more than the
				// search (#1224 F2).
				if cx != max(dagiCell(f.MinX), cx0) || cy != max(dagiCell(f.MinY), cy0) {
					continue
				}
				// The bbox is a lower bound on the border's distance.
				bx := math.Max(0, math.Max(f.MinX-x, x-f.MaxX)) * kmX
				by := math.Max(0, math.Max(f.MinY-y, y-f.MaxY)) * kmY
				if math.Hypot(bx, by) > capKm {
					continue
				}
				d := f.borderKm(x, y, rx, ry, kmX, kmY)
				if d <= capKm && (d < bestKm || (d == bestKm && dagiPrecedes(f, &li.features[best]))) {
					best, bestKm = i, d
				}
			}
		}
	}
	return best
}

// borderKm is the distance in km from (x, y) to f's border when it is at
// most rx, ry units (longitude, latitude) away, and otherwise some distance
// over that. An edge that near meets the window x±rx, y±ry, so only the
// bands (contains' index, built at load) that meet y±ry are read, and an
// edge whose bbox misses the window is skipped unmeasured: a feature far
// larger than the window, such as a region, is not measured edge by edge
// (#1224 F2). The window is one unit (about a metre) wider for rounding.
// Bands repeat an edge that spans several, which only costs a second
// measurement, so a window over every band reads segs once instead.
func (f *dagiFeature) borderKm(x, y, rx, ry, kmX, kmY float64) float64 {
	d := math.Inf(1)
	x0, x1, y0, y1 := x-rx-1, x+rx+1, y-ry-1, y+ry+1
	measure := func(s *dagiSeg) {
		if math.Max(s.X0, s.X1) < x0 || math.Min(s.X0, s.X1) > x1 ||
			math.Max(s.Y0, s.Y1) < y0 || math.Min(s.Y0, s.Y1) > y1 {
			return
		}
		d = math.Min(d, dagiSegDistance(s.X0*kmX, s.Y0*kmY, s.X1*kmX, s.Y1*kmY, x*kmX, y*kmY))
	}
	lo, hi := f.Band(y0), f.Band(y1)
	if lo == 0 && hi == len(f.Bands)-1 {
		for j := range f.Segs {
			measure(&f.Segs[j])
		}
		return d
	}
	for b := lo; b <= hi; b++ {
		for _, j := range f.Bands[b] {
			measure(&f.Segs[j])
		}
	}
	return d
}

// postnummerPlacement is the postnummer a WGS84 estimate is placed in, as
// the code and name to show (a street postcode's group key) and the WGS84
// label point to draw it at, rounded to 5 decimals (about 1 m, the asset
// quantum) so a coarse point reads as coarse.
func (idx *dagiIndex) postnummerPlacement(lat, lon, capKm float64) (area DagiArea, labelLat, labelLon float64, ok bool) {
	i, ok := idx.placePostnummer(lat, lon, capKm)
	if !ok {
		return DagiArea{}, 0, 0, false
	}
	f := &idx.layers[DagiPostnummer].features[i]
	return DagiArea{Code: f.key, Name: f.area.Name}, roundCoord5(f.label[1] * idx.quantum), roundCoord5(f.label[0] * idx.quantum), true
}

// roundCoord5 rounds a WGS84 coordinate to 5 decimals.
func roundCoord5(v float64) float64 { return math.Round(v*1e5) / 1e5 }
