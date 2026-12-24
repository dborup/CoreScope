package main

import (
	"fmt"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/gorilla/mux"
)

// setupBenchServer1648 is setupTestServer for a benchmark: an empty
// schema, a loaded store, the routes registered.
func setupBenchServer1648(b *testing.B) (*Server, *mux.Router) {
	b.Helper()
	db := setupTestDB(b)
	cfg := &Config{Port: 3000}
	srv := NewServer(db, cfg, NewHub())
	store := NewPacketStore(db, nil)
	if err := store.Load(); err != nil {
		b.Fatalf("store.Load: %v", err)
	}
	if !store.WaitIndexesReady(5 * time.Second) {
		b.Fatalf("indexes never became ready")
	}
	store.config = cfg
	srv.store = store
	router := mux.NewRouter()
	srv.RegisterRoutes(router)
	return srv, router
}

// #1648 perf: one uncached /api/analytics/wardriving request (the cache is
// cleared every iteration): 300 observers, 20 of them blacklisted, 1,000
// messages each heard by three observers.
func BenchmarkWardrivingStatsUncached1648(b *testing.B) {
	srv, router := setupBenchServer1648(b)
	var black []string
	idx := make([]int64, 0, 300)
	for i := 0; i < 300; i++ {
		id := fmt.Sprintf("bench-cov-%03d", i)
		if i%15 == 0 {
			black = append(black, id)
		}
		res, err := srv.db.conn.Exec(`INSERT INTO observers (id, name, iata) VALUES (?,?,'CPH')`, id, id)
		if err != nil {
			b.Fatal(err)
		}
		rowid, _ := res.LastInsertId()
		idx = append(idx, rowid)
	}
	srv.cfg.ObserverBlacklist = black
	for m := 0; m < 1000; m++ {
		at := time.Now().Add(-time.Duration(m) * time.Minute).UTC().Format(time.RFC3339)
		res, err := srv.db.conn.Exec(
			`INSERT INTO transmissions (raw_hex,hash,first_seen,route_type,payload_type,channel_hash,decoded_json) VALUES ('aa',?,?,1,5,'#wardriving',?)`,
			fmt.Sprintf("benchcov1648-%d", m), at, fmt.Sprintf(`{"sender":"S%d","text":"S%d: MM:tok"}`, m%20, m%20))
		if err != nil {
			b.Fatal(err)
		}
		txID, _ := res.LastInsertId()
		for k := 0; k < 3; k++ {
			if _, err := srv.db.conn.Exec(`INSERT INTO observations (transmission_id, observer_idx, snr, rssi, path_json, timestamp) VALUES (?,?,5,-90,'["AAAA"]',?)`, txID, idx[(m*3+k)%len(idx)], time.Now().Unix()); err != nil {
				b.Fatal(err)
			}
		}
	}
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		srv.wardrivingStatsMu.Lock()
		srv.wardrivingStatsCache, srv.wardrivingStatsCachedAt = nil, nil
		srv.wardrivingStatsMu.Unlock()
		w := httptest.NewRecorder()
		router.ServeHTTP(w, httptest.NewRequest("GET", "/api/analytics/wardriving?window=24h", nil))
		if w.Code != 200 {
			b.Fatalf("status %d", w.Code)
		}
	}
}

// #1648 perf: one sender-messages request at its 200-message cap, each
// message heard by three observers, one of them blacklisted.
func BenchmarkWardrivingSenderMessages1648(b *testing.B) {
	srv, router := setupBenchServer1648(b)
	srv.cfg.ObserverBlacklist = []string{"bench-obs-2"}
	var idx []int64
	for i := 0; i < 3; i++ {
		res, err := srv.db.conn.Exec(`INSERT INTO observers (id, name) VALUES (?,?)`, fmt.Sprintf("bench-obs-%d", i), fmt.Sprintf("Bench %d", i))
		if err != nil {
			b.Fatal(err)
		}
		id, _ := res.LastInsertId()
		idx = append(idx, id)
	}
	for m := 0; m < 200; m++ {
		at := time.Now().Add(-time.Duration(m) * time.Minute).UTC().Format(time.RFC3339)
		res, err := srv.db.conn.Exec(
			`INSERT INTO transmissions (raw_hex,hash,first_seen,route_type,payload_type,channel_hash,decoded_json) VALUES ('aa',?,?,1,5,'#wardriving','{"sender":"Bench","text":"Bench: MM:tok"}')`,
			fmt.Sprintf("bench1648-%d", m), at)
		if err != nil {
			b.Fatal(err)
		}
		txID, _ := res.LastInsertId()
		for _, oi := range idx {
			if _, err := srv.db.conn.Exec(`INSERT INTO observations (transmission_id, observer_idx, snr, rssi, path_json, timestamp) VALUES (?,?,5,-90,'["AAAA"]',?)`, txID, oi, time.Now().Unix()); err != nil {
				b.Fatal(err)
			}
		}
	}
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		w := httptest.NewRecorder()
		router.ServeHTTP(w, httptest.NewRequest("GET", "/api/analytics/wardriving/sender-messages?sender=Bench&window=7d", nil))
		if w.Code != 200 {
			b.Fatalf("status %d", w.Code)
		}
	}
}
