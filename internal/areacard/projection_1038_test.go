package areacard

import (
	"image"
	"testing"

	"github.com/meshcore-analyzer/cardkit"
)

// #1038 M6: the timelapse GIF draws its outline and dots with the area
// card's projection, exported as Projection, so the two never drift.

func TestFitProjectionIsTheCardsProjection(t *testing.T) {
	rings := []Ring{{{Lon: 800_000, Lat: 5_450_000}, {Lon: 1_520_000, Lat: 5_450_000}, {Lon: 1_520_000, Lat: 5_780_000}, {Lon: 800_000, Lat: 5_780_000}}}
	inner := image.Rect(40, 200, 1040, 1000)
	p, ok := FitProjection(rings, inner)
	if !ok {
		t.Fatal("no projection for a drawable ring")
	}
	boxed, box := boxRings(rings)
	want := newProjection(box, inner, minSpan)
	for _, q := range boxed[0].pts {
		if got := p.Point(q); got != want.pt(q) {
			t.Errorf("Point(%v) = %v, the card's projection says %v", q, got, want.pt(q))
		}
	}
	// Centred in inner, aspect kept: every corner inside, two opposite
	// edges touched.
	var px image.Rectangle
	for _, q := range boxed[0].pts {
		v := p.Point(q)
		pt := image.Pt(v.X>>cardkit.FracBits, v.Y>>cardkit.FracBits)
		px = px.Union(image.Rectangle{pt, pt.Add(image.Pt(1, 1))})
		if !pt.In(inner.Inset(-1)) {
			t.Errorf("corner %v projects to %v, outside %v", q, pt, inner)
		}
	}
	if px.Dx() < inner.Dx()-2 && px.Dy() < inner.Dy()-2 {
		t.Errorf("the box fills %v of %v: it touches neither pair of edges", px, inner)
	}
}

func TestFitProjectionNeedsADrawableRing(t *testing.T) {
	for _, rings := range [][]Ring{nil, {{{Lon: 1, Lat: 1}, {Lon: 2, Lat: 2}}}, {{{Lon: 999 * Q, Lat: 0}, {Lon: 1, Lat: 1}, {Lon: 2, Lat: 2}}}} {
		if _, ok := FitProjection(rings, image.Rect(0, 0, 100, 100)); ok {
			t.Errorf("FitProjection(%v) ok, want no projection", rings)
		}
	}
}
