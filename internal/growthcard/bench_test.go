package growthcard

import "testing"

// BenchmarkRender is the per-card perf proof (#1038 M4): a full year of
// bars with every row, and the shortest history.
//
//	go test -run '^$' -bench Render -benchmem
func BenchmarkRender(b *testing.B) {
	cases := goldenCases(b)
	for _, c := range []goldenCase{cases[1], cases[3]} {
		b.Run(c.name, func(b *testing.B) {
			b.ReportAllocs()
			for i := 0; i < b.N; i++ {
				if _, err := Render(c.in, c.opt); err != nil {
					b.Fatal(err)
				}
			}
		})
	}
}
