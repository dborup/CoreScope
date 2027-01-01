package main

import (
	"database/sql"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/mux"
)

// Issue #2113. This file uses only what master already had, so it runs
// unchanged against master (where it fails) and against the fix.

// hopDepthSchema2113 is the production shape of the tables the hop-depth
// read touches, with the ingestor's indexes, including the dedup index the
// relay-path join walks.
const hopDepthSchema2113 = `
	CREATE TABLE nodes (public_key TEXT PRIMARY KEY, name TEXT, role TEXT);
	CREATE TABLE transmissions (
		id INTEGER PRIMARY KEY AUTOINCREMENT, raw_hex TEXT NOT NULL DEFAULT '',
		hash TEXT NOT NULL UNIQUE, first_seen TEXT NOT NULL,
		route_type INTEGER, payload_type INTEGER
	);
	CREATE INDEX idx_transmissions_first_seen ON transmissions(first_seen);
	CREATE TABLE observations (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		transmission_id INTEGER NOT NULL REFERENCES transmissions(id),
		observer_idx INTEGER, path_json TEXT, timestamp INTEGER NOT NULL DEFAULT 0,
		resolved_path TEXT
	);
	CREATE INDEX idx_observations_transmission_id ON observations(transmission_id);
	CREATE UNIQUE INDEX idx_observations_dedup ON observations(transmission_id, observer_idx, COALESCE(path_json, ''));
`

// newHopDepthFileDB2113 opens a file database with hopDepthSchema2113 (or
// schema, when given) in a temporary directory.
func newHopDepthFileDB2113(t testing.TB, schema string) *DB {
	t.Helper()
	if schema == "" {
		schema = hopDepthSchema2113
	}
	conn, err := sql.Open("sqlite", "file:"+filepath.Join(t.TempDir(), "hop.db")+"?_pragma=busy_timeout(5000)")
	if err != nil {
		t.Fatal(err)
	}
	conn.SetMaxOpenConns(4)
	t.Cleanup(func() { conn.Close() })
	if _, err := conn.Exec(schema); err != nil {
		t.Fatal(err)
	}
	return &DB{conn: conn}
}

// TestHopDepthRequestDoesNotReadWindow2113: once the endpoint has answered,
// a request for any window must not read the relay paths again. The test
// takes the observations table away after the first answer; a request that
// still queried the window would fail.
func TestHopDepthRequestDoesNotReadWindow2113(t *testing.T) {
	db := newHopDepthFileDB2113(t, "")
	rep := "aa00112233445566778899aabbccddeeff00112233445566778899aabbccddee"
	mustExec := func(q string, args ...interface{}) {
		t.Helper()
		if _, err := db.conn.Exec(q, args...); err != nil {
			t.Fatal(err)
		}
	}
	mustExec(`INSERT INTO nodes VALUES (?, 'Rep', 'repeater')`, rep)
	for i, age := range []time.Duration{10 * time.Minute, 5 * time.Hour, 3 * 24 * time.Hour} {
		fs := time.Now().Add(-age).UTC().Format(time.RFC3339)
		mustExec(`INSERT INTO transmissions (id, hash, first_seen, route_type, payload_type) VALUES (?, ?, ?, 1, 5)`, i+1, "h"+string(rune('a'+i)), fs)
		mustExec(`INSERT INTO observations (transmission_id, observer_idx, path_json, resolved_path) VALUES (?, 1, '["AA"]', ?)`, i+1, `["`+rep+`"]`)
	}

	srv := NewServer(db, &Config{Port: 3000}, NewHub())
	if st, ok := interface{}(srv).(interface{ stopHopDepthRecomputer() }); ok {
		t.Cleanup(st.stopHopDepthRecomputer)
	}
	router := mux.NewRouter()
	srv.RegisterRoutes(router)
	get := func(window string) (int, HopDepthAnalyticsResponse, string) {
		req := httptest.NewRequest("GET", "/api/analytics/hop-depth?window="+window, nil)
		w := httptest.NewRecorder()
		router.ServeHTTP(w, req)
		var resp HopDepthAnalyticsResponse
		if w.Code == http.StatusOK {
			if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil {
				t.Fatalf("%s: %v", window, err)
			}
		}
		return w.Code, resp, strings.TrimSpace(w.Body.String())
	}

	if code, _, body := get("24h"); code != http.StatusOK {
		t.Fatalf("24h before: %d %s", code, body)
	}
	mustExec(`ALTER TABLE observations RENAME TO observations_gone_2113`)

	want := map[string]int{"1h": 1, "24h": 2, "7d": 3} // unscoped relays counted for rep
	for _, window := range []string{"1h", "7d", "24h"} {
		code, resp, body := get(window)
		if code != http.StatusOK {
			t.Errorf("%s after the first answer: HTTP %d %s — the request read the window again", window, code, body)
			continue
		}
		if resp.Window != window || len(resp.UnscopedByRepeater) != 1 || resp.UnscopedByRepeater[0].Count != want[window] {
			t.Errorf("%s: %+v, want window %s with rep counted %d times", window, resp, window, want[window])
		}
	}
}
