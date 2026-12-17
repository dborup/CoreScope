package main

// #1038 M3 — GET /api/analytics/growth/areas on M1's benchmark data
// (growthBenchServer: 2,500 nodes placed over Denmark): cold (the
// first-heard table rebuilt), the split by area alone, and warm.
//
//	go test -run '^$' -bench 'GrowthAreas1038' -benchmem .

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"
)

func growthAreasBenchGet(b *testing.B, s *Server) int {
	w := httptest.NewRecorder()
	s.handleAnalyticsGrowthAreas(w, httptest.NewRequest("GET", growthAreasPath1038, nil))
	if w.Code != http.StatusOK {
		b.Fatalf("%d %s", w.Code, w.Body)
	}
	return w.Body.Len()
}

// Cold: a new generation every request.
func BenchmarkGrowthAreasCold1038(b *testing.B) {
	s, _ := growthBenchServer(b)
	b.ResetTimer()
	n := 0
	for i := 0; i < b.N; i++ {
		s.growth.mu.Lock()
		s.growth.valid = false
		s.growth.mu.Unlock()
		n = growthAreasBenchGet(b, s)
	}
	b.ReportMetric(float64(n), "bytes/answer")
}

// The split by area alone, on a built first-heard table.
func BenchmarkGrowthAreasSplit1038(b *testing.B) {
	s, _ := growthBenchServer(b)
	nodes, err := s.growthFirstHeardTable(context.Background())
	if err != nil {
		b.Fatal(err)
	}
	idx, now := s.dagiIndex(), growthNow()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		growthAreas(nodes, idx, "repeater", now)
	}
}

// Warm: the generation probe and the cached answer.
func BenchmarkGrowthAreasWarm1038(b *testing.B) {
	s, _ := growthBenchServer(b)
	growthAreasBenchGet(b, s)
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		growthAreasBenchGet(b, s)
	}
}
