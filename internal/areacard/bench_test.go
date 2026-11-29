package areacard

import "testing"

// BenchmarkRender is the per-layer perf proof (#1030 research §8): the
// two largest regions by vertices and rings, the region the perf proof
// names, a landsdel and a kommune, each with the basemap.
//
//	go test -run '^$' -bench Render -benchmem
func BenchmarkRender(b *testing.B) {
	base := basemap(b)
	for _, c := range []struct {
		name string
		in   AreaCardInput
	}{
		{"region-midtjylland", fxMidtjylland(b)},
		{"region-hovedstaden", fxHovedstaden(b)},
		{"region-syddanmark", fxSyddanmark(b)},
		{"landsdel-fyn", fxArea(b, "landsdel", "218540")},
		{"kommune-lemvig", fxLemvig(b)},
	} {
		b.Run(c.name, func(b *testing.B) {
			b.ReportAllocs()
			for i := 0; i < b.N; i++ {
				if _, err := Render(c.in, Options{Site: "meshview.dk", Base: base}); err != nil {
					b.Fatal(err)
				}
			}
		})
	}
}
