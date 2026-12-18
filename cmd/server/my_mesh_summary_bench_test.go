package main

import (
	"fmt"
	"net/http/httptest"
	"sort"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/mux"
)

// #1303 M1 perf proof: the summary for 200 nodes against the baseline of
// 200 sequential /health calls (what My Mesh made before), on a 7-day mesh
// of 200 repeaters x mmBenchTxPerNode transmissions, each seen by 3 of 12
// observers: 10^5 transmissions and 3 x 10^5 observations in the requested
// nodes' byNode slices, the plan's 10^5-10^6 iteration range. Two mixes:
//   - worst: every transmission is the node's own ADVERT heard directly, so
//     every observation takes Heard By's direct branch;
//   - mixed: one in 20 is an own ADVERT, the rest are channel messages the
//     node relayed (resolved_path names it), as on a real repeater.
//
// Run with:
//
//	go test -run '^$' -bench 'MyMeshSummary|Health200' -benchtime 20x ./
const (
	mmBenchNodes     = 200
	mmBenchTxPerNode = 500
)

func setupMyMeshBench(b *testing.B, advertEvery int) (*Server, *mux.Router, []string) {
	b.Helper()
	db := setupTestDB(b)
	now := time.Now().UTC()
	tx, err := db.conn.Begin()
	if err != nil {
		b.Fatal(err)
	}
	for o := 1; o <= 12; o++ {
		if _, err := tx.Exec(`INSERT INTO observers (rowid, id, name, iata, last_seen, first_seen, packet_count) VALUES (?, ?, ?, 'CPH', ?, '2026-01-01T00:00:00Z', 1)`,
			o, fmt.Sprintf("BENCHOBS%02d", o), fmt.Sprintf("Bench observer %d", o), now.Format(time.RFC3339)); err != nil {
			b.Fatal(err)
		}
	}
	insTx, _ := tx.Prepare(`INSERT INTO transmissions (id, raw_hex, hash, first_seen, route_type, payload_type, decoded_json, from_pubkey) VALUES (?, '11', ?, ?, 1, 4, ?, ?)`)
	insObs, _ := tx.Prepare(`INSERT INTO observations (transmission_id, observer_idx, snr, rssi, path_json, timestamp) VALUES (?, ?, ?, -90, '[]', ?)`)
	insRelay, _ := tx.Prepare(`INSERT INTO transmissions (id, raw_hex, hash, first_seen, route_type, payload_type, decoded_json) VALUES (?, '15', ?, ?, 1, 5, '{"type":"CHAN","channel":"#bench","text":"x"}')`)
	insRelayObs, _ := tx.Prepare(`INSERT INTO observations (transmission_id, observer_idx, snr, rssi, path_json, timestamp, resolved_path) VALUES (?, ?, ?, -90, ?, ?, ?)`)
	keys := make([]string, mmBenchNodes)
	id := 0
	span := 7 * 24 * time.Hour
	for n := range keys {
		// Spread the first byte like real keys: the 1-byte relay prefix
		// index would otherwise put every relayed packet under one prefix.
		k := fmt.Sprintf("%02x%04x", n%256, n) + strings.Repeat("cd", 29)
		keys[n] = k
		if _, err := tx.Exec(`INSERT INTO nodes (public_key, name, role, lat, lon, last_seen, first_seen, advert_count) VALUES (?, ?, 'repeater', 55.6, 12.5, ?, '2026-01-01T00:00:00Z', ?)`,
			k, fmt.Sprintf("Bench rep %d", n), now.Format(time.RFC3339), mmBenchTxPerNode); err != nil {
			b.Fatal(err)
		}
		for j := 0; j < mmBenchTxPerNode; j++ {
			id++
			at := now.Add(-span + time.Duration(j)*span/time.Duration(mmBenchTxPerNode) + time.Duration(n)*time.Second)
			if j%advertEvery != 0 {
				if _, err := insRelay.Exec(id, fmt.Sprintf("%016x", id), at.Format(time.RFC3339)); err != nil {
					b.Fatal(err)
				}
				for o := 0; o < 3; o++ {
					if _, err := insRelayObs.Exec(id, 1+(n+j+o)%12, float64(o*3-2), fmt.Sprintf(`["%s"]`, k[:2]), at.Unix(), fmt.Sprintf(`["%s"]`, k)); err != nil {
						b.Fatal(err)
					}
				}
				continue
			}
			decoded := fmt.Sprintf(`{"pubKey":%q,"name":"Bench rep %d","type":"ADVERT","timestamp":%d}`, k, n, at.Unix())
			if _, err := insTx.Exec(id, fmt.Sprintf("%016x", id), at.Format(time.RFC3339), decoded, k); err != nil {
				b.Fatal(err)
			}
			for o := 0; o < 3; o++ {
				if _, err := insObs.Exec(id, 1+(n+j+o)%12, float64(o*3-2), at.Unix()); err != nil {
					b.Fatal(err)
				}
			}
		}
	}
	if err := tx.Commit(); err != nil {
		b.Fatal(err)
	}
	cfg := &Config{Port: 3000}
	srv := NewServer(db, cfg, NewHub())
	store := NewPacketStore(db, nil)
	if err := store.Load(); err != nil {
		b.Fatal(err)
	}
	if !store.WaitIndexesReady(30 * time.Second) {
		b.Fatal("indexes never became ready")
	}
	store.config = cfg
	srv.store = store
	// Production serves clock skew from the recomputer snapshot.
	rc := newAnalyticsRecomputer("nodes-clock-skew", time.Hour, func() interface{} { return store.computeFleetClockSkew() })
	rc.runOnce()
	store.analyticsRecomputerMu.Lock()
	store.recompNodesClockSkew = rc
	store.analyticsRecomputerMu.Unlock()
	router := mux.NewRouter()
	srv.RegisterRoutes(router)
	store.mu.RLock()
	indexed := 0
	for _, k := range keys {
		indexed += len(store.byNode[k])
	}
	store.mu.RUnlock()
	if indexed < mmBenchNodes*mmBenchTxPerNode*9/10 {
		b.Fatalf("byNode holds %d transmissions of the requested nodes, want ~%d", indexed, mmBenchNodes*mmBenchTxPerNode)
	}
	return srv, router, keys
}

var mmBenchMixes = []struct {
	name        string
	advertEvery int
}{{"worst", 1}, {"mixed", 20}}

func mmBenchResetRouteCache(srv *Server) {
	srv.advertRoutes.mu.Lock()
	srv.advertRoutes.entries = nil
	srv.advertRoutes.lean = nil
	srv.advertRoutes.mu.Unlock()
}

// mmBenchP50 reports the median of the per-iteration times as p50-ms: the
// plan's budget is a p50, and ns/op is a mean.
func mmBenchP50(b *testing.B, took []time.Duration) {
	if len(took) == 0 {
		return
	}
	sort.Slice(took, func(i, j int) bool { return took[i] < took[j] })
	b.ReportMetric(float64(took[len(took)/2].Microseconds())/1000, "p50-ms")
}

func mmBenchSummary(b *testing.B, router *mux.Router, body string) int {
	w := mmPost(b, router, body, true)
	if w.Code != 200 {
		b.Fatalf("summary: %d %s", w.Code, w.Body.String())
	}
	return w.Body.Len()
}

// BenchmarkMyMeshSummary200: one summary request for 200 repeaters.
//   - warm: the intervals cache and the per-node result cache hold every
//     node (a repeat request, nothing ingested in between);
//   - warm-refresh: warm, but the prefix map is rebuilt before every
//     request, with no node change (what a request pays more than 30 s after
//     the last one; review round 2, finding 1). The rebuild's nodes read is
//     timed with it;
//   - warm-nocache: the intervals cache is warm, the per-node result cache
//     empty every request: every node changed since the last request, the
//     pass as it was before the cache;
//   - cold: every cache empty every request, so 24 advert scans run (Q7) and
//     the rest answer pending.
func BenchmarkMyMeshSummary200(b *testing.B) {
	for _, mix := range mmBenchMixes {
		b.Run(mix.name, func(b *testing.B) {
			srv, router, keys := setupMyMeshBench(b, mix.advertEvery)
			body := mmKeysBody(keys...)
			b.Run("warm", func(b *testing.B) {
				for i := 0; i < 10; i++ { // 24 scans per request fill all 200
					mmBenchSummary(b, router, body)
				}
				b.ResetTimer()
				size := 0
				took := make([]time.Duration, 0, b.N)
				for i := 0; i < b.N; i++ {
					start := time.Now()
					size = mmBenchSummary(b, router, body)
					took = append(took, time.Since(start))
				}
				b.StopTimer()
				b.ReportMetric(float64(size)/1024, "resp-KiB")
				mmBenchP50(b, took)
			})
			b.Run("warm-refresh", func(b *testing.B) {
				for i := 0; i < 10; i++ {
					mmBenchSummary(b, router, body)
				}
				_, _, h0, m0 := srv.store.myMeshCores.stats()
				b.ResetTimer()
				took := make([]time.Duration, 0, b.N)
				for i := 0; i < b.N; i++ {
					b.StopTimer()
					mmAgePrefixMap(srv)
					b.StartTimer()
					start := time.Now()
					mmBenchSummary(b, router, body)
					took = append(took, time.Since(start))
				}
				b.StopTimer()
				_, _, h1, m1 := srv.store.myMeshCores.stats()
				b.ReportMetric(float64(h1-h0)/float64(h1-h0+m1-m0), "hit-ratio")
				mmBenchP50(b, took)
			})
			b.Run("warm-nocache", func(b *testing.B) {
				for i := 0; i < 10; i++ {
					mmBenchSummary(b, router, body)
				}
				b.ResetTimer()
				took := make([]time.Duration, 0, b.N)
				for i := 0; i < b.N; i++ {
					b.StopTimer()
					srv.store.myMeshCores.reset()
					b.StartTimer()
					start := time.Now()
					mmBenchSummary(b, router, body)
					took = append(took, time.Since(start))
				}
				b.StopTimer()
				mmBenchP50(b, took)
			})
			b.Run("cold", func(b *testing.B) {
				took := make([]time.Duration, 0, b.N)
				for i := 0; i < b.N; i++ {
					b.StopTimer()
					mmBenchResetRouteCache(srv)
					srv.store.myMeshCores.reset()
					b.StartTimer()
					start := time.Now()
					mmBenchSummary(b, router, body)
					took = append(took, time.Since(start))
				}
				b.StopTimer()
				mmBenchP50(b, took)
			})
			// pass: the in-memory part alone (200 read-lock sections), with
			// the per-node cache warm (pass) or empty (pass-nocache: every
			// node walked). max-hold-ms is the longest single section, an
			// upper bound of one node's read-lock hold: an uncached walk.
			_, pm := srv.store.getCachedNodesAndPM()
			canRelay := srv.store.observerCanRelay()
			b.Run("pass", func(b *testing.B) {
				srv.store.myMeshSummaryPass(keys, time.Now().UTC(), pm, canRelay)
				b.ResetTimer()
				for i := 0; i < b.N; i++ {
					srv.store.myMeshSummaryPass(keys, time.Now().UTC(), pm, canRelay)
				}
			})
			b.Run("pass-nocache", func(b *testing.B) {
				for i := 0; i < b.N; i++ {
					b.StopTimer()
					srv.store.myMeshCores.reset()
					b.StartTimer()
					srv.store.myMeshSummaryPass(keys, time.Now().UTC(), pm, canRelay)
				}
				b.StopTimer()
				var longest time.Duration
				for _, k := range keys {
					srv.store.myMeshCores.reset()
					start := time.Now()
					srv.store.myMeshSummaryPass([]string{k}, time.Now().UTC(), pm, canRelay)
					longest = max(longest, time.Since(start))
				}
				b.ReportMetric(float64(longest.Microseconds())/1000, "max-hold-ms")
			})
		})
	}
}

// BenchmarkHealth200 is the baseline: the 200 sequential
// /health?include=advertIntervals calls My Mesh made before, warm cache.
func BenchmarkHealth200(b *testing.B) {
	for _, mix := range mmBenchMixes {
		b.Run(mix.name, func(b *testing.B) {
			_, router, keys := setupMyMeshBench(b, mix.advertEvery)
			run := func() {
				for _, k := range keys {
					w := httptest.NewRecorder()
					router.ServeHTTP(w, httptest.NewRequest("GET", "/api/nodes/"+k+"/health?include=advertIntervals", nil))
					if w.Code != 200 || !strings.Contains(w.Body.String(), "advertIntervals") {
						b.Fatalf("health %s: %d", k, w.Code)
					}
				}
			}
			run()
			b.ResetTimer()
			for i := 0; i < b.N; i++ {
				run()
			}
		})
	}
}
