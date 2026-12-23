package main

import "testing"

// BenchmarkPropagation_1456_KmNow: what #1456 adds to a request, one
// propKmNow per listed edge, at the edge cap (propBenchFullIndex: 5,000
// edges). ns/request is the whole request's share.
func BenchmarkPropagation_1456_KmNow(b *testing.B) {
	s, _ := propBenchFullIndex(propTestNow)
	snap := s.prop.snapshot(0, false)
	ends := make([][2]int32, 0, len(snap.edges))
	for i := range snap.edges {
		ia, okA := propNodeIndex(snap.r, snap.edges[i].k.a)
		ib, okB := propNodeIndex(snap.r, snap.edges[i].k.b)
		if okA && okB {
			ends = append(ends, [2]int32{ia, ib})
		}
	}
	var sum float32
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		for _, e := range ends {
			sum += propKmNow(snap.r, e[0], e[1])
		}
	}
	b.StopTimer()
	if sum == 0 {
		b.Fatal("no distance")
	}
	b.ReportMetric(float64(len(ends)), "edges")
	b.ReportMetric(float64(b.Elapsed().Nanoseconds())/float64(b.N), "ns/request")
}
