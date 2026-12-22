package areacard

import (
	"image"
	"math"

	"github.com/meshcore-analyzer/cardkit"
)

// The map is equirectangular, north up, scaled by the cos of the middle
// latitude, as internal/packetcard's schematic. Positions are integers
// (Q units) from the start; everything after is integer arithmetic, so a
// golden made on arm64 matches amd64 CI (cardkit's TestNoFusedMultiplyAdd
// explains why). The one float step, the cos, is rounded to 1/65536
// before use.

const cosOne = 1 << 16

// projection maps Q units to fixed-point pixels: a local unit (Q units
// east and south of the corner minLon, maxLat, east scaled by k/cosOne) is
// num/den fixed-point pixels, from the corner (ox, oy).
type projection struct {
	minLon, maxLat, k, num, den, ox, oy int64
}

// newProjection fits b into inner, centred, keeping its aspect; a span
// under minSpan (Q units, either way) is widened to it, so a tiny area is
// shown with its surroundings.
func newProjection(b bbox, inner image.Rectangle, minSpan int64) projection {
	var p projection
	mid := float64((b.minLat+b.maxLat)/2) / Q
	p.k = max(int64(math.Round(math.Cos(mid*math.Pi/180)*cosOne)), 1)
	spanX, spanY := (b.maxLon-b.minLon)*p.k/cosOne, b.maxLat-b.minLat
	p.minLon, p.maxLat = b.minLon, b.maxLat
	if spanX < minSpan {
		p.minLon -= (minSpan - spanX) / 2 * cosOne / p.k
		spanX = minSpan
	}
	if spanY < minSpan {
		p.maxLat += (minSpan - spanY) / 2
		spanY = minSpan
	}
	spanX, spanY = max(spanX, 1), max(spanY, 1)
	iw, ih := int64(inner.Dx()), int64(inner.Dy())
	if iw*spanY <= ih*spanX {
		p.num, p.den = iw*cardkit.FracOne, spanX
	} else {
		p.num, p.den = ih*cardkit.FracOne, spanY
	}
	p.ox = int64(inner.Min.X)*cardkit.FracOne + (iw*cardkit.FracOne-spanX*p.num/p.den)/2
	p.oy = int64(inner.Min.Y)*cardkit.FracOne + (ih*cardkit.FracOne-spanY*p.num/p.den)/2
	return p
}

// limit bounds a projected coordinate (±2^20 px, cardkit.Fx's clamp), so
// a point far off the card cannot overflow the fill's arithmetic.
const limit = (1 << 20) * cardkit.FracOne

func clampFx(v int64) int {
	return int(min(max(v, -limit), limit))
}

// pt is q in fixed-point pixels.
func (p projection) pt(q Point) image.Point {
	x := (int64(q.Lon) - p.minLon) * p.k / cosOne
	y := p.maxLat - int64(q.Lat)
	return image.Point{clampFx(p.ox + x*p.num/p.den), clampFx(p.oy + y*p.num/p.den)}
}

// ring projects r, dropping a point within an eighth of a pixel of the
// last one kept: thousands of vertices in one pixel cost nothing to draw.
func (p projection) ring(r Ring) []image.Point {
	const eps = cardkit.FracOne / 8
	out := make([]image.Point, 0, len(r))
	for _, q := range r {
		v := p.pt(q)
		if n := len(out); n > 0 {
			d := v.Sub(out[n-1])
			if d.X < eps && d.X > -eps && d.Y < eps && d.Y > -eps {
				continue
			}
		}
		out = append(out, v)
	}
	return out
}

// visible is the box of Q units that lands inside px, a little generous
// (a few units each way), for culling rings.
func (p projection) visible(px image.Rectangle) bbox {
	toLon := func(x int) int64 {
		return p.minLon + ((int64(x)*cardkit.FracOne-p.ox)*p.den/p.num)*cosOne/p.k
	}
	toLat := func(y int) int64 {
		return p.maxLat - (int64(y)*cardkit.FracOne-p.oy)*p.den/p.num
	}
	const m = 8
	return bbox{toLon(px.Min.X) - m, toLat(px.Max.Y) - m, toLon(px.Max.X) + m, toLat(px.Min.Y) + m}
}

// Projection is the card's map projection for another renderer that
// draws on the same map (#1038 M6, internal/timelapse): the same integer
// arithmetic, so the two never drift.
type Projection struct{ p projection }

// FitProjection fits the drawable rings (boxRings' rule) into inner,
// centred, keeping their aspect and widening a tiny box to minSpan, as the
// card's map. ok is false when no ring is drawable.
func FitProjection(rings []Ring, inner image.Rectangle) (Projection, bool) {
	boxed, box := boxRings(rings)
	if len(boxed) == 0 {
		return Projection{}, false
	}
	return Projection{newProjection(box, inner, minSpan)}, true
}

// Point is q in fixed-point pixels (cardkit.FracBits).
func (p Projection) Point(q Point) image.Point { return p.p.pt(q) }
