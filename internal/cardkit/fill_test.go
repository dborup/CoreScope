package cardkit

import (
	"image"
	"image/color"
	"testing"
)

func fillCanvas(w, h int) *Canvas {
	img := image.NewRGBA(image.Rect(0, 0, w, h))
	for i := range img.Pix {
		img.Pix[i] = 0
	}
	for i := 3; i < len(img.Pix); i += 4 {
		img.Pix[i] = 255
	}
	return &Canvas{Img: img}
}

func fxPts(pts ...[2]float64) []image.Point {
	out := make([]image.Point, len(pts))
	for i, p := range pts {
		out[i] = image.Point{int(Fx(p[0])), int(Fx(p[1]))}
	}
	return out
}

var white = color.NRGBA{255, 255, 255, 255}

// A pixel-aligned square is filled exactly: full inside, nothing outside.
func TestFillEvenOddSquare(t *testing.T) {
	cv := fillCanvas(10, 10)
	cv.FillEvenOdd([][]image.Point{fxPts([2]float64{2, 2}, [2]float64{6, 2}, [2]float64{6, 5}, [2]float64{2, 5})}, cv.Img.Rect, white)
	for y := 0; y < 10; y++ {
		for x := 0; x < 10; x++ {
			got := cv.Img.RGBAAt(x, y).R
			want := uint8(0)
			if x >= 2 && x < 6 && y >= 2 && y < 5 {
				want = 255
			}
			if got != want {
				t.Fatalf("(%d,%d) = %d, want %d", x, y, got, want)
			}
		}
	}
}

// A half-pixel edge gives half coverage (8 of 16 subsamples).
func TestFillEvenOddPartialCoverage(t *testing.T) {
	cv := fillCanvas(4, 4)
	cv.FillEvenOdd([][]image.Point{fxPts([2]float64{0, 0}, [2]float64{1.5, 0}, [2]float64{1.5, 4}, [2]float64{0, 4})}, cv.Img.Rect, white)
	if got := cv.Img.RGBAAt(1, 1).R; got != 8*255/16 {
		t.Errorf("half-covered pixel = %d, want %d (8/16)", got, 8*255/16)
	}
	if got := cv.Img.RGBAAt(0, 1).R; got != 255 {
		t.Errorf("covered pixel = %d", got)
	}
}

// Even-odd: an inner ring is a hole, and the same edge given twice (two
// regions sharing a border, filled in one call) cancels, so a union of
// neighbours has no seam.
func TestFillEvenOddHoleAndSharedBorder(t *testing.T) {
	cv := fillCanvas(12, 12)
	outer := fxPts([2]float64{1, 1}, [2]float64{11, 1}, [2]float64{11, 11}, [2]float64{1, 11})
	hole := fxPts([2]float64{4, 4}, [2]float64{8, 4}, [2]float64{8, 8}, [2]float64{4, 8})
	cv.FillEvenOdd([][]image.Point{outer, hole}, cv.Img.Rect, white)
	if got := cv.Img.RGBAAt(5, 5).R; got != 0 {
		t.Errorf("hole pixel = %d, want 0", got)
	}
	if got := cv.Img.RGBAAt(2, 5).R; got != 255 {
		t.Errorf("ring pixel = %d, want 255", got)
	}

	cv = fillCanvas(12, 4)
	left := fxPts([2]float64{1, 0}, [2]float64{5.3, 0}, [2]float64{5.3, 4}, [2]float64{1, 4})
	right := fxPts([2]float64{5.3, 4}, [2]float64{5.3, 0}, [2]float64{10, 0}, [2]float64{10, 4})
	cv.FillEvenOdd([][]image.Point{left, right}, cv.Img.Rect, white)
	for x := 1; x < 10; x++ {
		if got := cv.Img.RGBAAt(x, 2).R; got != 255 {
			t.Errorf("x=%d = %d, want 255: shared border must not leave a seam", x, got)
		}
	}
}

// Nothing is drawn outside clip, and a ring far off the canvas (left of
// it, or wider than it) still fills the part inside.
func TestFillEvenOddClip(t *testing.T) {
	cv := fillCanvas(10, 10)
	clip := image.Rect(2, 2, 8, 8)
	cv.FillEvenOdd([][]image.Point{fxPts([2]float64{-5000, -5000}, [2]float64{5000, -5000}, [2]float64{5000, 5000}, [2]float64{-5000, 5000})}, clip, white)
	for y := 0; y < 10; y++ {
		for x := 0; x < 10; x++ {
			want := uint8(0)
			if (image.Point{x, y}).In(clip) {
				want = 255
			}
			if got := cv.Img.RGBAAt(x, y).R; got != want {
				t.Fatalf("(%d,%d) = %d, want %d", x, y, got, want)
			}
		}
	}
	// A ring entirely left of the clip changes nothing.
	cv = fillCanvas(10, 10)
	cv.FillEvenOdd([][]image.Point{fxPts([2]float64{-30, 0}, [2]float64{-20, 0}, [2]float64{-20, 10}, [2]float64{-30, 10})}, cv.Img.Rect, white)
	for i := 0; i < len(cv.Img.Pix); i += 4 {
		if cv.Img.Pix[i] != 0 {
			t.Fatal("a ring left of the canvas painted on it")
		}
	}
}

// Degenerate input draws nothing and does not panic.
func TestFillEvenOddDegenerate(t *testing.T) {
	cv := fillCanvas(8, 8)
	cv.FillEvenOdd(nil, cv.Img.Rect, white)
	cv.FillEvenOdd([][]image.Point{nil, fxPts([2]float64{1, 1}), fxPts([2]float64{1, 1}, [2]float64{5, 5})}, cv.Img.Rect, white)
	cv.FillEvenOdd([][]image.Point{fxPts([2]float64{1, 1}, [2]float64{5, 1}, [2]float64{3, 1})}, cv.Img.Rect, white) // flat
	cv.FillEvenOdd([][]image.Point{fxPts([2]float64{1, 1}, [2]float64{5, 1}, [2]float64{5, 5})}, image.Rect(9, 9, 20, 20), white)
	for i := 0; i < len(cv.Img.Pix); i += 4 {
		if cv.Img.Pix[i] != 0 {
			t.Fatal("degenerate input painted")
		}
	}
}

// The painted coverage of a triangle is its area, to within a fraction
// of a pixel per edge (subsampling error), not biased up or down.
func TestFillEvenOddArea(t *testing.T) {
	cv := fillCanvas(40, 40)
	tri := fxPts([2]float64{2.3, 1.7}, [2]float64{35.6, 8.1}, [2]float64{17.9, 38.2})
	cv.FillEvenOdd([][]image.Point{tri}, cv.Img.Rect, white)
	sum := 0
	for i := 0; i < len(cv.Img.Pix); i += 4 {
		sum += int(cv.Img.Pix[i])
	}
	// Shoelace area of the triangle: 0.5*|x1(y2-y3)+x2(y3-y1)+x3(y1-y2)|.
	area := 0.5 * (2.3*(8.1-38.2) + 35.6*(38.2-1.7) + 17.9*(1.7-8.1))
	if area < 0 {
		area = -area
	}
	got := float64(sum) / 255
	if d := got - area; d > 3 || d < -3 {
		t.Errorf("painted %.2f px, area %.2f px", got, area)
	}
}

// Clear is FillRect with an opaque colour, pixel for pixel, inside the
// canvas only.
func TestClearMatchesFillRect(t *testing.T) {
	c := color.NRGBA{12, 200, 99, 255}
	a, b := fillCanvas(9, 7), fillCanvas(9, 7)
	a.Clear(image.Rect(-3, 2, 6, 40), c)
	b.FillRect(image.Rect(-3, 2, 6, 40), c)
	for i := range a.Img.Pix {
		if a.Img.Pix[i] != b.Img.Pix[i] {
			t.Fatalf("byte %d: Clear %d, FillRect %d", i, a.Img.Pix[i], b.Img.Pix[i])
		}
	}
	a.Clear(image.Rect(20, 20, 30, 30), c) // outside: no panic, no change
}
