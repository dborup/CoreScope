package main

import (
	"fmt"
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
