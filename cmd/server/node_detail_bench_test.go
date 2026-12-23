package main

import (
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/mux"
)

// BenchmarkHandleNodeDetail is GET /api/nodes/{pk} for a positioned Danish
// node (8600 Silkeborg) among positioned, foreign and unpositioned ones,
// with the DAGI membership cache built as warmDagi does at startup (#740
// M1 measures the place lookup's share of the detail with it).
func BenchmarkHandleNodeDetail(b *testing.B) {
	db := setupTestDB(b)
	b.Cleanup(func() { db.Close() })
	now := time.Now().UTC().Format(time.RFC3339)
	for i, n := range []struct {
		name     string
		lat, lon interface{}
	}{
		{"Silkeborg", 56.1697, 9.5451}, {"Aarhus C", 56.1567, 10.2108}, {"Kbh K", 55.6804, 12.5857},
		{"Malmo", 55.6050, 13.0038}, {"No GPS", nil, nil}, {"Zero", 0.0, 0.0},
	} {
		if _, err := db.conn.Exec(`INSERT INTO nodes (public_key, name, role, lat, lon, last_seen, first_seen) VALUES (?, ?, 'repeater', ?, ?, ?, '2026-01-01T00:00:00Z')`,
			pkDagi(string("dabcef"[i])), n.name, n.lat, n.lon, now); err != nil {
			b.Fatal(err)
		}
	}
	cfg := dagiSeedConfig()
	srv := NewServer(db, cfg, NewHub())
	srv.store = NewPacketStore(db, nil)
	srv.store.config = cfg
	if err := srv.store.Load(); err != nil {
		b.Fatal(err)
	}
	if !srv.store.WaitIndexesReady(5 * time.Second) {
		b.Fatal("indexes not ready")
	}
	srv.store.warmDagi()
	router := mux.NewRouter()
	srv.RegisterRoutes(router)
	path := "/api/nodes/" + pkDagi("d")
	// Precondition: the measured answer carries the place.
	pre := httptest.NewRecorder()
	router.ServeHTTP(pre, httptest.NewRequest("GET", path, nil))
	if !strings.Contains(pre.Body.String(), `"place":{"postnummer":{"code":"8600"`) {
		b.Fatalf("no place in the measured answer: %s", pre.Body.String())
	}
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		w := httptest.NewRecorder()
		router.ServeHTTP(w, httptest.NewRequest("GET", path, nil))
		if w.Code != 200 {
			b.Fatalf("%d %s", w.Code, w.Body.String())
		}
	}
}
