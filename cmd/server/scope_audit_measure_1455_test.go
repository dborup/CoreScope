package main

import (
	"net/http/httptest"
	"os"
	"testing"
	"time"
)

// TestScopeAudit1455Measure times /api/scope-audit on a generated database
// shaped like the one in #1455: about 620,000 observations in 24 h (one in
// 24 of them in the last hour), 2,000 nodes of which 300 have a declaration.
// For each window it times the first request on a fresh server ("cold": no
// finished report in the app; SQLite pages are in memory, the OS page cache
// is not dropped), the time until a report is served, and a second request
// ("warm"). It uses only handleScopeAudit, so the same file runs unchanged on
// an older master for a before/after comparison.
//
//	CORESCOPE_1455_MEASURE=1 go test -run TestScopeAudit1455Measure -v -count=1 .
func TestScopeAudit1455Measure(t *testing.T) {
	if os.Getenv("CORESCOPE_1455_MEASURE") == "" {
		t.Skip("set CORESCOPE_1455_MEASURE=1 to run the #1455 measurement")
	}
	db := scopeAuditMeasureDB(t)
	get := func(s *Server, window string) (int, time.Duration) {
		w := httptest.NewRecorder()
		start := time.Now()
		s.handleScopeAudit(w, httptest.NewRequest("GET", "/api/scope-audit?window="+window, nil))
		return w.Code, time.Since(start)
	}
	for _, window := range []string{"1h", "24h"} {
		s := &Server{db: db, cfg: &Config{}}
		start := time.Now()
		coldCode, cold := get(s, window)
		code := coldCode
		attempts := 1
		for code != 200 && attempts < 20 && time.Since(start) < 3*time.Minute {
			time.Sleep(100 * time.Millisecond)
			code, _ = get(s, window)
			attempts++
		}
		ready := time.Since(start)
		warmCode, warm := get(s, window)
		t.Logf("MEASURE window=%s cold=%d in %v | report served after %v (%d requests, last %d) | warm=%d in %v",
			window, coldCode, cold.Round(time.Millisecond), ready.Round(time.Millisecond), attempts, code, warmCode, warm.Round(time.Microsecond))
	}
}
