package main

import (
	"fmt"
	"net/http/httptest"
	"os"
	"runtime"
	"sort"
	"testing"
	"time"
)

// scopeAuditMeasureDB is the generated database of the #1455 measurement:
// about 620,000 observations in 24 h (one in 24 of them in the last hour),
// 2,000 nodes of which 300 have a declaration. Shared with #1469.
func scopeAuditMeasureDB(t *testing.T) *DB {
	t.Helper()
	db := setupTestDB(t)
	for _, q := range []string{"ALTER TABLE nodes ADD COLUMN configured_scope TEXT", "ALTER TABLE nodes ADD COLUMN configured_scope_at TEXT", "ALTER TABLE transmissions ADD COLUMN scope_name TEXT", "CREATE INDEX IF NOT EXISTS m1455_obs_ts ON observations(timestamp)", "CREATE INDEX IF NOT EXISTS m1455_obs_tx ON observations(transmission_id)"} {
		if _, err := db.conn.Exec(q); err != nil {
			t.Fatal(err)
		}
	}
	now := time.Now().UTC()
	stamp := now.Format(time.RFC3339)
	tx, err := db.conn.Begin()
	if err != nil {
		t.Fatal(err)
	}
	keys := make([]string, 2000)
	insNode, _ := tx.Prepare(`INSERT INTO nodes(public_key,name,role,configured_scope,configured_scope_at) VALUES(?,'relay','repeater',?,?)`)
	for i := range keys {
		keys[i] = fmt.Sprintf("%06x%058x", i+1, 0)
		var scope interface{}
		if i < 300 {
			scope = "dk,dk-nord"
		}
		if _, err := insNode.Exec(keys[i], scope, stamp); err != nil {
			t.Fatal(err)
		}
	}
	insNode.Close()
	insTx, _ := tx.Prepare(`INSERT INTO transmissions(id,hash,raw_hex,first_seen,route_type,scope_name) VALUES(?,?,'0001020304',?,0,'dk')`)
	insObs, _ := tx.Prepare(`INSERT INTO observations(transmission_id,path_json,raw_hex,timestamp) VALUES(?,?,'0001020304',?)`)
	const transmissions, perTx = 207000, 3
	day := int64(24 * time.Hour / time.Second)
	for i := 1; i <= transmissions; i++ {
		at := now.Unix() - int64(i)*day/transmissions
		if _, err := insTx.Exec(i, fmt.Sprint(i), stamp); err != nil {
			t.Fatal(err)
		}
		path := fmt.Sprintf(`["%s","%s","%s","%s"]`, keys[i%2000][:6], keys[(i+7)%2000][:6], keys[(i+13)%2000][:6], keys[(i+29)%2000][:6])
		for j := 0; j < perTx; j++ {
			if _, err := insObs.Exec(i, path, at); err != nil {
				t.Fatal(err)
			}
		}
	}
	insTx.Close()
	insObs.Close()
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
	db.detectSchema()
	return db
}

// TestScopeTransport1469Measure times /api/scope-audit/transport on the #1455
// database: for each window, the first request on a fresh server ("cold"),
// the time until a scan is served, and the median of 21 more requests ("warm"); then the
// heap one kept 24h scan holds. It uses only handleScopeTransport, so the same
// file runs unchanged on an older master for a before/after comparison.
//
//	CORESCOPE_1469_MEASURE=1 go test -run TestScopeTransport1469Measure -v -count=1 .
func TestScopeTransport1469Measure(t *testing.T) {
	if os.Getenv("CORESCOPE_1469_MEASURE") == "" {
		t.Skip("set CORESCOPE_1469_MEASURE=1 to run the #1469 measurement")
	}
	db := scopeAuditMeasureDB(t)
	get := func(s *Server, window string) (int, time.Duration) {
		w := httptest.NewRecorder()
		start := time.Now()
		s.handleScopeTransport(w, httptest.NewRequest("GET", "/api/scope-audit/transport?scope=dk&window="+window, nil))
		return w.Code, time.Since(start)
	}
	for _, window := range []string{"1h", "24h"} {
		s := &Server{db: db, cfg: &Config{}}
		start := time.Now()
		coldCode, cold := get(s, window)
		code := coldCode
		attempts := 1
		for code != 200 && attempts < 40 && time.Since(start) < 3*time.Minute {
			time.Sleep(100 * time.Millisecond)
			code, _ = get(s, window)
			attempts++
		}
		ready := time.Since(start)
		// warm is the median of 21 requests served from the kept scan.
		warms := make([]time.Duration, 21)
		warmCode := 0
		for i := range warms {
			warmCode, warms[i] = get(s, window)
		}
		sort.Slice(warms, func(i, j int) bool { return warms[i] < warms[j] })
		warm := warms[len(warms)/2]
		t.Logf("MEASURE window=%s cold=%d in %v | scan served after %v (%d requests, last %d) | warm=%d in %v",
			window, coldCode, cold.Round(time.Millisecond), ready.Round(time.Millisecond), attempts, code, warmCode, warm.Round(time.Microsecond))
	}
	var before, after runtime.MemStats
	runtime.GC()
	runtime.GC()
	runtime.ReadMemStats(&before)
	s := &Server{db: db, cfg: &Config{}}
	scan, err := s.buildScopeTransportScan(scopeTransportKey{window: "24h"}, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	runtime.GC()
	runtime.ReadMemStats(&after)
	t.Logf("MEASURE kept 24h scan: %d repeaters, heap %d KiB", len(scan.rows), (int64(after.HeapAlloc)-int64(before.HeapAlloc))/1024)
	runtime.KeepAlive(scan)
}
