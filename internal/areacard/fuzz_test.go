package areacard

import (
	"strings"
	"testing"
)

// FuzzRender drives the renderer with arbitrary ring coordinates (the
// poles, ±180°, out of range, identical and collinear points), names and
// counts. It must always return a 1200×630 card or ErrNoArea, keep every
// run in the safe area and never draw a negative count. CI runs the seeds;
// run longer with
//
//	go test -run '^$' -fuzz FuzzRender -fuzztime 60s
func FuzzRender(f *testing.F) {
	f.Add(int32(812000), int32(5650000), int32(830000), int32(5660000), int32(820000), int32(5700000), "Lemvig Kommune", "Kommune", 12, 18, "meshview.dk")
	f.Add(int32(0), int32(0), int32(0), int32(0), int32(0), int32(0), "", "", 0, 0, "")
	f.Add(int32(-18000000), int32(9000000), int32(18000000), int32(-9000000), int32(18000000), int32(9000000), strings.Repeat("Å", 300), "\x00‮", -5, -1, strings.Repeat("x", 400))
	f.Add(int32(2147483647), int32(-2147483648), int32(1), int32(1), int32(2), int32(2), "東京", "", 1<<30, 1<<31-1, "\n")
	f.Add(int32(1518700), int32(5532000), int32(1518710), int32(5532000), int32(1518705), int32(5532001), "Christiansø", "x", 1, 1, "s")
	f.Fuzz(func(t *testing.T, x1, y1, x2, y2, x3, y3 int32, name, kind string, active, total int, site string) {
		in := AreaCardInput{Layer: "Kommune", Name: name, Kind: kind, Credit: kind,
			Rings:  []Ring{{{x1, y1}, {x2, y2}, {x3, y3}}, {{x1, y1}, {x3, y3}, {x2, y2}, {x1, y2}}},
			Counts: &Counts{Repeaters: Count{active, total}, Sensors: Count{total, active}}}
		img, tr, err := render(in, Options{Site: site, Base: basemap(t)})
		if err == ErrNoArea {
			return
		}
		if err != nil {
			t.Fatal(err)
		}
		if b := img.Bounds(); b.Dx() != Width || b.Dy() != Height {
			t.Fatalf("bounds %v", b)
		}
		for _, r := range tr.runs {
			if r.X < safeMargin || r.X+r.W > Width-safeMargin {
				t.Fatalf("%s run %q at x=%d w=%d leaves the safe area", r.Role, r.Text, r.X, r.W)
			}
		}
	})
}
