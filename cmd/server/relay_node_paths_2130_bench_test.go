package main

import (
	"net/http/httptest"
	"os"
	"strconv"
	"sync"
	"testing"

	"github.com/gorilla/mux"
)

// #2130 perf proof for the per-node relay paths, which copy one relayTx
// header per candidate (copyRelayTx) instead of reading the StoreTx in
// place: GetRepeaterNodeStatsBatch for the first 100 repeaters, and the
// busiest repeater's relay info and node page. Default fixture: 50,000
// transmissions with 20 observations each; LOCK2130_NODE_TX and
// LOCK2130_NODE_OBS override it.
//
//	go test -run '^$' -bench 'BenchmarkRelayNodePaths2130' -benchmem -count 5
var (
	relayNodeBenchOnce   sync.Once
	relayNodeBenchStore  *PacketStore
	relayNodeBenchKeys   []string
	relayNodeBenchBusy   string
	relayNodeBenchRouter *mux.Router
)

func relayNodeBenchFixture(b *testing.B) {
	b.Helper()
	relayNodeBenchOnce.Do(func() {
		nTx, nObs := 50000, 20
		if v, err := strconv.Atoi(os.Getenv("LOCK2130_NODE_TX")); err == nil && v > 0 {
			nTx = v
		}
		if v, err := strconv.Atoi(os.Getenv("LOCK2130_NODE_OBS")); err == nil && v > 0 {
			nObs = v
		}
		s, keys := lock2130Store(b, nTx, nObs)
		relayNodeBenchStore, relayNodeBenchKeys = s, keys
		// The busiest repeater: the most transmissions indexed under it.
		for _, k := range keys {
			if len(s.byNode[k]) > len(s.byNode[relayNodeBenchBusy]) {
				relayNodeBenchBusy = k
			}
		}
		cfg := &Config{Port: 3000}
		srv := NewServer(s.db, cfg, NewHub())
		s.config = cfg
		srv.store = s
		relayNodeBenchRouter = mux.NewRouter()
		srv.RegisterRoutes(relayNodeBenchRouter)
		b.Logf("fixture: %d transmissions, %d observations; busiest repeater in %d byNode entries",
			len(s.packets), s.totalObs, len(s.byNode[relayNodeBenchBusy]))
	})
}

func BenchmarkRelayNodePaths2130(b *testing.B) {
	relayNodeBenchFixture(b)
	s := relayNodeBenchStore
	b.Run("stats-batch-100", func(b *testing.B) {
		keys := relayNodeBenchKeys[:100]
		b.ReportAllocs()
		for i := 0; i < b.N; i++ {
			s.GetRepeaterNodeStatsBatch(keys, 24)
		}
	})
	b.Run("relay-info-busiest", func(b *testing.B) {
		b.ReportAllocs()
		for i := 0; i < b.N; i++ {
			s.GetRepeaterRelayInfo(relayNodeBenchBusy, 24)
		}
	})
	b.Run("node-page-busiest", func(b *testing.B) {
		url := "/api/nodes/" + relayNodeBenchBusy
		b.ReportAllocs()
		for i := 0; i < b.N; i++ {
			// The page's answer is cached briefly; a cold request each time.
			s.invalidateRelayStatsCache()
			w := httptest.NewRecorder()
			relayNodeBenchRouter.ServeHTTP(w, httptest.NewRequest("GET", url, nil))
			if w.Code != 200 {
				b.Fatalf("GET %s: %d", url, w.Code)
			}
		}
	})
}
