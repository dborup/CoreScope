package main

import (
	"fmt"
	"net/http/httptest"
	"testing"
)

// prodObserverModels is the model mix of the 91 prod observers on 2026-11-28
// (#1017 M0 §3), plus the firmware default and an empty model.
var prodObserverModels = []struct {
	model string
	n     int
}{
	{"Heltec V3", 41}, {"Heltec V4.3 OLED", 17}, {"Heltec V4 OLED", 13}, {"Xiao S3 WIO", 12},
	{"Heltec V4 R8 OLED", 3}, {"LilyGo T-Beam", 1}, {"Heltec Tracker V2", 1}, {"Station G2", 1},
	{"LILYGO T-LoRa V2.1-1.6", 1}, {"Seeed Wio Tracker L1", 1},
}

// seedObservers1017 inserts n observers whose models follow the prod mix.
func seedObservers1017(tb testing.TB, db *DB, n int) {
	tb.Helper()
	var models []string
	for _, m := range prodObserverModels {
		for i := 0; i < m.n; i++ {
			models = append(models, m.model)
		}
	}
	models = append(models, "Generic ESP32", "")
	tx, err := db.conn.Begin()
	if err != nil {
		tb.Fatal(err)
	}
	for i := 0; i < n; i++ {
		if _, err := tx.Exec(`INSERT INTO observers (id, name, iata, last_seen, first_seen, model, firmware, radio)
			VALUES (?, ?, 'CPH', '2026-11-28T10:00:00Z', '2026-01-01T00:00:00Z', ?, 'v1.16.0', '869.618,62.5,8,8')`,
			fmt.Sprintf("%064x", i+1), fmt.Sprintf("Obs %d", i), models[i%len(models)]); err != nil {
			tb.Fatal(err)
		}
	}
	if err := tx.Commit(); err != nil {
		tb.Fatal(err)
	}
}

// BenchmarkObserversHandler is GET /api/observers rebuilt on every request
// (a query string bypasses the 30 s cache), at the prod size (91) and at
// 2K synthetic observers (#1017 M1: ObserverResp.hardware adds one
// normalise + map lookup per observer).
func BenchmarkObserversHandler(b *testing.B) {
	for _, n := range []int{91, 2000} {
		b.Run(fmt.Sprintf("observers=%d", n), func(b *testing.B) {
			db := setupTestDB(b)
			seedObservers1017(b, db, n)
			srv := NewServer(db, &Config{Port: 3000}, NewHub())
			req := httptest.NewRequest("GET", "/api/observers?bench=1", nil)
			b.ReportAllocs()
			b.ResetTimer()
			for i := 0; i < b.N; i++ {
				w := httptest.NewRecorder()
				srv.handleObservers(w, req)
				if w.Code != 200 {
					b.Fatalf("status %d", w.Code)
				}
			}
		})
	}
}
