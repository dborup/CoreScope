package cardkit

import (
	"image"
	"image/color"
	"slices"
)

// fillEdge is one non-horizontal polygon edge in fixed point, top to
// bottom (y0 < y1). int32 halves the scratch of a 20,000-edge region; the
// arithmetic below widens to int64.
type fillEdge struct{ x0, y0, x1, y1 int32 }

// FillEvenOdd paints the even-odd interior of rings (fixed point, each
// ring closed implicitly) with c, inside clip only. Every ring of one call
// counts together, so an inner ring is a hole and an edge two rings share
// (two regions with a common border, filled in one call) cancels: the
// union of neighbours has no seam.
//
// Coverage is counted on each pixel's 4×4 subsample grid (the same grid as
// Polyline and Disc), in integer arithmetic only, so the pixels are the
// same on every architecture. A subsample at x is inside a span [xa, xb)
// when xa <= x < xb, which keeps a ring and its mirror image symmetric.
//
// Coordinates must lie within ±2^20 px (Fx's clamp; a caller projecting
// far-off points clamps them there), so they fit an int32 and every
// product below stays far inside int64. A ring's part outside clip costs its edges only: the
// spans are cut to clip before any pixel is touched, and an edge wholly
// right of clip is dropped (it is right of every pixel the fill tests,
// so it cannot change one's parity).
func (cv *Canvas) FillEvenOdd(rings [][]image.Point, clip image.Rectangle, c color.NRGBA) {
	clip = clip.Intersect(cv.Img.Rect)
	if clip.Empty() || c.A == 0 {
		return
	}
	top, bot := int64(clip.Min.Y)*FracOne, int64(clip.Max.Y)*FracOne
	right := int64(clip.Max.X) * FracOne
	n := 0
	for _, r := range rings {
		if len(r) >= 3 {
			n += len(r)
		}
	}
	edges := make([]fillEdge, 0, n)
	for _, r := range rings {
		if len(r) < 3 {
			continue
		}
		for i := range r {
			a, b := r[i], r[(i+1)%len(r)]
			e := fillEdge{int32(a.X), int32(a.Y), int32(b.X), int32(b.Y)}
			if e.y0 == e.y1 {
				continue
			}
			if e.y0 > e.y1 {
				e = fillEdge{e.x1, e.y1, e.x0, e.y0}
			}
			if int64(e.y1) <= top || int64(e.y0) >= bot || int64(min(e.x0, e.x1)) >= right {
				continue
			}
			edges = append(edges, e)
		}
	}
	if len(edges) == 0 {
		return
	}
	slices.SortFunc(edges, func(a, b fillEdge) int {
		switch {
		case a.y0 < b.y0:
			return -1
		case a.y0 > b.y0:
			return 1
		}
		return 0
	})
	const sub = FracOne / 4 // subsample pitch: a quarter pixel
	w := clip.Dx()
	acc := make([]uint8, w)
	xMin, xMax := int64(clip.Min.X)*4, int64(clip.Max.X)*4 // subsample columns
	var active []int
	var xs []int64
	next := 0
	for py := clip.Min.Y; py < clip.Max.Y; py++ {
		lo, hi := w, -1
		for sy := int64(0); sy < 4; sy++ {
			ys := int64(py)*FracOne + (2*sy+1)*FracOne/8
			for next < len(edges) && int64(edges[next].y0) <= ys {
				active = append(active, next)
				next++
			}
			xs = xs[:0]
			kept := active[:0]
			for _, ei := range active {
				e := &edges[ei]
				if int64(e.y1) <= ys {
					continue
				}
				kept = append(kept, ei)
				x0, y0, x1, y1 := int64(e.x0), int64(e.y0), int64(e.x1), int64(e.y1)
				xs = append(xs, x0+(x1-x0)*(ys-y0)/(y1-y0))
			}
			active = kept
			slices.Sort(xs)
			if len(xs)%2 == 1 {
				// The partner crossings were right of clip (dropped):
				// inside from the last crossing to the clip's edge.
				xs = append(xs, right)
			}
			for i := 0; i+1 < len(xs); i += 2 {
				// Subsample column j sits at j*sub + sub/2; it is inside when
				// xa <= that < xb.
				j0 := max(ceilDiv(xs[i]-sub/2, sub), xMin)
				j1 := min(ceilDiv(xs[i+1]-sub/2, sub), xMax)
				for j := j0; j < j1; {
					px := int(j>>2) - clip.Min.X
					end := min((j|3)+1, j1)
					acc[px] += uint8(end - j)
					lo, hi = min(lo, px), max(hi, px)
					j = end
				}
			}
		}
		for px := lo; px <= hi; px++ {
			if acc[px] != 0 {
				cv.Blend(clip.Min.X+px, py, c, uint32(acc[px])*255/16)
				acc[px] = 0
			}
		}
		if next == len(edges) && len(active) == 0 {
			return
		}
	}
}

// ceilDiv is ⌈a/b⌉ for b > 0, for either sign of a.
func ceilDiv(a, b int64) int64 {
	q := a / b
	if a%b != 0 && a > 0 {
		q++
	}
	return q
}

// Clear paints r with the opaque colour c, replacing what is there; the
// fast path for a background (FillRect blends pixel by pixel).
func (cv *Canvas) Clear(r image.Rectangle, c color.NRGBA) {
	r = r.Intersect(cv.Img.Rect)
	if r.Empty() {
		return
	}
	px := [4]uint8{c.R, c.G, c.B, 255}
	for y := r.Min.Y; y < r.Max.Y; y++ {
		row := cv.Img.Pix[cv.Img.PixOffset(r.Min.X, y):cv.Img.PixOffset(r.Max.X, y)]
		for i := 0; i < len(row); i += 4 {
			copy(row[i:i+4], px[:])
		}
	}
}
