package main

import (
	"context"
	"math"
	"testing"
)

// #1228 fix round 4: the judgement's cost under the work budget. "quiet"
// judges with the shared verdicts dropped (the one-off cost per index
// generation); "live" bumps the generation before each request, as an
// ingest the rule can see does, so every request judges (the round-4
// review's live case). ns/unit is the time per work unit spent, which
// sizes propJudgeBudget; "unbounded" runs propJudge without a budget on
// the same copy for the full cost.
//
//	go test -run '^$' -bench 'Propagation_1228_JudgeBudget' -benchmem ./cmd/server/
func BenchmarkPropagation_1228_JudgeBudget(b *testing.B) {
	type tc struct {
		name string
		s    *PacketStore
	}
	cases := []tc{
		{"circle/d=100.0003/deg=2499", propCoMovingCircleStore(2499, 4, 100.0003)},
		{"triangle/d=100.0003/3x1666", propCoMovingTriangleStore(1666, 100.0003)},
	}
	for _, c := range cases {
		_, w := propNewResponse(propMaxHours, propMaxHours, c.s.propNow())
		b.Run(c.name+"/quiet", func(b *testing.B) {
			var j *propJudged
			b.ReportAllocs()
			for i := 0; i < b.N; i++ {
				c.s.prop.judged.Store(nil)
				_, j, _ = c.s.prop.serve(context.Background(), w)
			}
			b.ReportMetric(float64(j.stats.work), "units")
			b.ReportMetric(float64(j.stats.truncated), "truncated")
			b.ReportMetric(float64(b.Elapsed().Nanoseconds())/float64(b.N)/float64(j.stats.work), "ns/unit")
		})
		b.Run(c.name+"/live", func(b *testing.B) {
			var resp PropagationResponse
			b.ReportAllocs()
			for i := 0; i < b.N; i++ {
				c.s.prop.mu.Lock()
				c.s.prop.gen++
				c.s.prop.mu.Unlock()
				resp = c.s.GetPropagation(propMaxHours)
			}
			b.ReportMetric(float64(resp.Judgement.TruncatedEdges), "truncated")
		})
		b.Run(c.name+"/unbounded", func(b *testing.B) {
			snap := c.s.prop.snapshot(w.snapFrom(), true)
			var st propJudgeStats
			for i := 0; i < b.N; i++ {
				_, st = propJudge(&snap, w, math.MaxInt64)
			}
			b.ReportMetric(float64(st.work), "units")
			b.ReportMetric(float64(b.Elapsed().Nanoseconds())/float64(b.N)/float64(st.work), "ns/unit")
		})
	}
}
