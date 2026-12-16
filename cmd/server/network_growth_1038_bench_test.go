package main

// #1038 M1 — GET /api/analytics/growth cold and warm, on a year of
// snapshots: 2,500 nodes (2,000 in nodes, 500 in inactive_nodes) placed
// over Denmark, 365 snapshot days with every role in scope all, the five
// regions and 40 kommuner (about 117k network_daily rows).
//
//	go test -run '^$' -bench 'Growth1038' -benchmem .

import (
	"fmt"
	"math/rand"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/gorilla/mux"
	"github.com/meshcore-analyzer/dbschema"
)

func growthBenchServer(b *testing.B) (*Server, *mux.Router) {
	b.Helper()
	old := growthNow
	growthNow = func() time.Time { return time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC) }
	b.Cleanup(func() { growthNow = old })
	db := setupTestDB(b)
	b.Cleanup(func() { db.Close() })
	conn := db.conn
	if _, err := conn.Exec(`CREATE TABLE inactive_nodes (public_key TEXT PRIMARY KEY, name TEXT, role TEXT, lat REAL, lon REAL,
		last_seen TEXT, first_seen TEXT, foreign_advert INTEGER DEFAULT 0)`); err != nil {
		b.Fatal(err)
	}
	if err := dbschema.EnsureNetworkDaily(conn); err != nil {
		b.Fatal(err)
	}
	rng := rand.New(rand.NewSource(1038))
	roles := []string{"repeater", "companion", "room_server", "sensor"}
	tx, err := conn.Begin()
	if err != nil {
		b.Fatal(err)
	}
	for i := 0; i < 2500; i++ {
		table := "nodes"
		if i >= 2000 {
			table = "inactive_nodes"
		}
		first := time.Date(2025, 1, 1, 0, 0, 0, 0, time.UTC).Add(time.Duration(rng.Int63n(int64(700 * 24 * time.Hour)))).Format(time.RFC3339)
		if _, err := tx.Exec(`INSERT INTO `+table+` (public_key, name, role, lat, lon, first_seen, foreign_advert) VALUES (?, ?, ?, ?, ?, ?, ?)`,
			fmt.Sprintf("%064x", i+1), fmt.Sprintf("Node %d", i), roles[i%4], 54.6+rng.Float64()*3.1, 8.1+rng.Float64()*4.6, first, rng.Intn(20) == 0); err != nil {
			b.Fatal(err)
		}
	}
	idx := dagiIndexOrNil()
	if idx == nil {
		b.Fatal("no DAGI index")
	}
	var scopes [][2]string
	scopes = append(scopes, [2]string{"all", ""})
	for _, f := range idx.layers[DagiRegion].features {
		scopes = append(scopes, [2]string{"region", f.key})
	}
	for i, f := range idx.layers[DagiKommune].features {
		if i%2 == 0 && len(scopes) < 46 {
			scopes = append(scopes, [2]string{"area", f.key})
		}
	}
	day0 := time.Date(2025, 12, 15, 0, 0, 0, 0, time.UTC)
	for d := 0; d < 365; d++ {
		day := day0.AddDate(0, 0, d).Format("2006-01-02")
		if _, err := tx.Exec(`INSERT INTO network_daily_days (day, taken_at, backfilled) VALUES (?, ?, 0)`, day, d+1); err != nil {
			b.Fatal(err)
		}
		for _, sc := range scopes {
			for _, role := range []string{"repeater", "companion", "room", "sensor", "observer"} {
				if _, err := tx.Exec(`INSERT INTO network_daily (day, scope_kind, scope_id, role, is_foreign, active, new_heard) VALUES (?, ?, ?, ?, 0, ?, ?)`,
					day, sc[0], sc[1], role, 1+rng.Intn(500), rng.Intn(5)); err != nil {
					b.Fatal(err)
				}
			}
		}
	}
	if err := tx.Commit(); err != nil {
		b.Fatal(err)
	}
	s := &Server{db: db, cfg: &Config{}}
	r := mux.NewRouter()
	r.HandleFunc(growthPath1038, s.handleAnalyticsGrowth).Methods("GET")
	return s, r
}

func growthBenchGet(b *testing.B, r *mux.Router, q string) {
	w := httptest.NewRecorder()
	r.ServeHTTP(w, httptest.NewRequest("GET", growthPath1038+q, nil))
	if w.Code != http.StatusOK {
		b.Fatalf("%d %s", w.Code, w.Body)
	}
}

const growthBenchQuery = "?from=2025-12-15&to=2026-12-14"

// Cold: a new generation every request (the first-heard table rebuilt, the
// year of rows read).
func BenchmarkGrowthCold1038(b *testing.B) {
	s, r := growthBenchServer(b)
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		s.growth.mu.Lock()
		s.growth.valid = false
		s.growth.mu.Unlock()
		growthBenchGet(b, r, growthBenchQuery)
	}
}

// Cold for a region scope.
func BenchmarkGrowthColdRegion1038(b *testing.B) {
	s, r := growthBenchServer(b)
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		s.growth.mu.Lock()
		s.growth.valid = false
		s.growth.mu.Unlock()
		growthBenchGet(b, r, growthBenchQuery+"&scope=region:1081")
	}
}

// Warm: the generation probe and the cached response.
func BenchmarkGrowthWarm1038(b *testing.B) {
	_, r := growthBenchServer(b)
	growthBenchGet(b, r, growthBenchQuery)
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		growthBenchGet(b, r, growthBenchQuery)
	}
}
