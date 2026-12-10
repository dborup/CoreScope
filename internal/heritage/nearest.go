package heritage

import (
	"github.com/meshcore-analyzer/dhm"
)

// Result is the zone Nearest picked for a point.
type Result struct {
	Zone      *Zone   // nil: no zone holds the point or lies within the radius
	DistanceM float64 // from the point to the zone's edge; 0 inside
	Inside    bool    // the point lies inside Zone
	Count     int     // zones holding the point or within the radius of it
}

// Hit is one zone Ranked lists for a point.
type Hit struct {
	Zone      *Zone
	DistanceM float64 // from the point to the zone's edge; 0 inside
	Inside    bool    // the point lies inside Zone
	key       float64 // depth inside (positive) or −distance outside
}

// Nearest picks, for the point (e, n) in EPSG:25832 metres, the zone that
// holds it, or else the nearest one whose edge lies within radiusM: the
// first zone Ranked lists.
func Nearest(zones []Zone, e, n, radiusM float64) Result {
	hits, count := Ranked(zones, e, n, radiusM, 1)
	r := Result{Count: count}
	if len(hits) > 0 {
		r.Zone, r.DistanceM, r.Inside = hits[0].Zone, hits[0].DistanceM, hits[0].Inside
	}
	return r
}

// Ranked lists, for the point (e, n) in EPSG:25832 metres, the zones that
// hold it or whose edge lies within radiusM, best first, at most limit of
// them (#1033), and counts every such zone.
//
// Zones holding the point come first, the one it lies deepest inside
// first (overlapping zones of neighbouring monuments: for buffer zones of
// equal width that is the nearest monument), then the rest by distance.
// Ties go to the lower system number, so the answer does not depend on
// the order upstream returned the zones in.
//
// The work is one pass over every edge: O(vertices), at most MaxVertices
// per page, plus an insertion into a list of at most limit hits per
// qualifying zone. The point-in-polygon and edge-distance maths itself is
// dhm.Locate, shared with the other polygon features (#730 M1a).
func Ranked(zones []Zone, e, n, radiusM float64, limit int) (hits []Hit, count int) {
	if limit < 0 {
		limit = 0
	}
	hits = make([]Hit, 0, limit+1)
	for i := range zones {
		z := &zones[i]
		inside, edge := dhm.Locate(z.Polygons, e, n)
		if !inside && edge > radiusM {
			continue
		}
		count++
		h := Hit{Zone: z, Inside: inside, key: -edge}
		if inside {
			h.key = edge
		} else {
			h.DistanceM = edge
		}
		at := len(hits)
		for at > 0 && h.before(&hits[at-1]) {
			at--
		}
		if at >= limit {
			continue
		}
		hits = append(hits, Hit{})
		copy(hits[at+1:], hits[at:])
		hits[at] = h
		if len(hits) > limit {
			hits = hits[:limit]
		}
	}
	return hits, count
}

// before orders hits: deeper inside or nearer outside first, then the
// lower system number.
func (h *Hit) before(o *Hit) bool {
	if h.key != o.key {
		return h.key > o.key
	}
	return lessID(h.Zone.SystemNo, o.Zone.SystemNo)
}

// lessID orders system numbers numerically when both are digit strings of
// different length, else lexically.
func lessID(a, b string) bool {
	if len(a) != len(b) && digits(a) && digits(b) {
		return len(a) < len(b)
	}
	return a < b
}

func digits(s string) bool {
	for _, r := range s {
		if r < '0' || r > '9' {
			return false
		}
	}
	return s != ""
}
