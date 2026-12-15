package main

// #1038 M5 — GET /api/nodes/timeline: the map time machine's one bulk read.

import (
	"bytes"
	"compress/gzip"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/mux"
)

// timelineServer is a DB-only server (no packet store) on the test schema
// plus inactive_nodes, as the ingestor creates it.
func timelineServer(t *testing.T, cfg *Config) (*Server, *mux.Router, *DB) {
	t.Helper()
	db := setupTestDB(t)
	if _, err := db.conn.Exec(`CREATE TABLE inactive_nodes (
		public_key TEXT PRIMARY KEY, name TEXT, role TEXT, lat REAL, lon REAL,
		last_seen TEXT, first_seen TEXT, advert_count INTEGER DEFAULT 0,
		battery_mv INTEGER, temperature_c REAL, foreign_advert INTEGER DEFAULT 0)`); err != nil {
		t.Fatal(err)
	}
	if cfg == nil {
		cfg = &Config{Port: 3000}
	}
	srv := NewServer(db, cfg, NewHub())
	router := mux.NewRouter()
	srv.RegisterRoutes(router)
	return srv, router, db
}

func tlKey(c byte) string { return strings.Repeat(string(c), 64) }

func tlInsert(t *testing.T, db *DB, table, pk, name, role string, lat, lon interface{}, first, last string, foreign int) {
	t.Helper()
	_, err := db.conn.Exec(`INSERT INTO `+table+` (public_key, name, role, lat, lon, first_seen, last_seen, foreign_advert)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, pk, name, role, lat, lon, first, last, foreign)
	if err != nil {
		t.Fatal(err)
	}
}

func tlGet(t *testing.T, router *mux.Router) (NodeTimelineResponse, *httptest.ResponseRecorder) {
	t.Helper()
	req := httptest.NewRequest("GET", "/api/nodes/timeline", nil)
	w := httptest.NewRecorder()
	router.ServeHTTP(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("status %d: %s", w.Code, w.Body.String())
	}
	var resp NodeTimelineResponse
	if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil {
		t.Fatalf("decode: %v (%s)", err, w.Body.String())
	}
	return resp, w
}

func tlByKey(resp NodeTimelineResponse) map[string]NodeTimelineEntry {
	out := make(map[string]NodeTimelineEntry, len(resp.Nodes))
	for _, n := range resp.Nodes {
		out[n.Key] = n
	}
	return out
}

func dayOf(s string) int {
	tm, err := time.Parse("2006-01-02", s)
	if err != nil {
		panic(err)
	}
	return int(tm.Unix() / 86400)
}

func TestNodeTimelineShape(t *testing.T) {
	_, router, db := timelineServer(t, nil)
	tlInsert(t, db, "nodes", tlKey('a'), "Alpha", "repeater", 55.676111, 12.568333, "2026-03-17T21:29:49.055Z", "2026-05-17T10:31:54Z", 0)
	tlInsert(t, db, "nodes", tlKey('b'), "Bravo", "Companion", 56.15, 10.2, "2026-01-02T00:00:00Z", "2026-01-02T23:59:59Z", 0)

	resp, w := tlGet(t, router)
	if ct := w.Header().Get("Content-Type"); ct != "application/json" {
		t.Fatalf("content type %q", ct)
	}
	if len(resp.Nodes) != 2 {
		t.Fatalf("want 2 nodes, got %d", len(resp.Nodes))
	}
	// Oldest first heard first: the client's index builds on that order.
	if resp.Nodes[0].Key != tlKey('b') || resp.Nodes[1].Key != tlKey('a') {
		t.Fatalf("not sorted by first heard: %+v", resp.Nodes)
	}
	a := tlByKey(resp)[tlKey('a')]
	if a.Name != "Alpha" || a.Role != "repeater" {
		t.Fatalf("name/role: %+v", a)
	}
	if a.First != dayOf("2026-03-17") || a.Last != dayOf("2026-05-17") {
		t.Fatalf("days: first %d last %d, want %d %d", a.First, a.Last, dayOf("2026-03-17"), dayOf("2026-05-17"))
	}
	// Positions are rounded to 5 decimals (about a metre) to keep it small.
	if a.Lat != 55.67611 || a.Lon != 12.56833 {
		t.Fatalf("position %v,%v", a.Lat, a.Lon)
	}
	b := tlByKey(resp)[tlKey('b')]
	if b.Role != "companion" {
		t.Fatalf("role not normalised: %q", b.Role)
	}
	if b.First != b.Last {
		t.Fatalf("same-day node: %d..%d", b.First, b.Last)
	}
	if resp.Today != int(time.Now().UTC().Unix()/86400) {
		t.Fatalf("today %d", resp.Today)
	}
	// The compact keys the client reads, and no foreign key on a domestic node.
	raw := w.Body.String()
	for _, k := range []string{`"k":`, `"n":`, `"r":`, `"la":`, `"lo":`, `"f":`, `"l":`, `"today":`, `"generatedAt":`} {
		if !strings.Contains(raw, k) {
			t.Fatalf("missing %s in %s", k, raw)
		}
	}
	if strings.Contains(raw, `"x":`) {
		t.Fatalf("domestic node carries the foreign key: %s", raw)
	}
}

func TestNodeTimelineExclusions(t *testing.T) {
	cfg := &Config{Port: 3000}
	cfg.SetNodeBlacklist([]string{tlKey('c')})
	cfg.SetHiddenNamePrefixes([]string{"\U0001F6AB"})
	_, router, db := timelineServer(t, cfg)
	tlInsert(t, db, "nodes", tlKey('a'), "Visible", "repeater", 55.1, 12.1, "2026-03-01T00:00:00Z", "2026-03-02T00:00:00Z", 0)
	tlInsert(t, db, "nodes", tlKey('b'), "NoPos", "repeater", nil, nil, "2026-03-01T00:00:00Z", "2026-03-02T00:00:00Z", 0)
	tlInsert(t, db, "nodes", tlKey('d'), "ZeroPos", "repeater", 0.0, 0.0, "2026-03-01T00:00:00Z", "2026-03-02T00:00:00Z", 0)
	tlInsert(t, db, "nodes", tlKey('c'), "Blacklisted", "repeater", 55.2, 12.2, "2026-03-01T00:00:00Z", "2026-03-02T00:00:00Z", 0)
	tlInsert(t, db, "nodes", tlKey('e'), "\U0001F6AB Hidden", "repeater", 55.3, 12.3, "2026-03-01T00:00:00Z", "2026-03-02T00:00:00Z", 0)
	tlInsert(t, db, "inactive_nodes", tlKey('f'), "\U0001F6AB Gone hidden", "repeater", 55.4, 12.4, "2026-01-01T00:00:00Z", "2026-02-01T00:00:00Z", 0)
	tlInsert(t, db, "nodes", tlKey('g'), "NoDates", "repeater", 55.5, 12.5, "", "", 0)

	resp, _ := tlGet(t, router)
	got := tlByKey(resp)
	if len(got) != 1 {
		t.Fatalf("want only the visible node, got %+v", resp.Nodes)
	}
	if _, ok := got[tlKey('a')]; !ok {
		t.Fatalf("visible node missing: %+v", resp.Nodes)
	}
}

func TestNodeTimelineInactiveNodesIncluded(t *testing.T) {
	_, router, db := timelineServer(t, nil)
	// Only in inactive_nodes: a node that went silent long ago.
	tlInsert(t, db, "inactive_nodes", tlKey('a'), "Old", "room_server", 55.1, 12.1, "2025-06-01T00:00:00Z", "2025-08-01T00:00:00Z", 0)
	// In both: the node came back. The inactive row is never removed, so its
	// first heard is the earlier one, and the current row's name, position
	// and last heard win.
	tlInsert(t, db, "inactive_nodes", tlKey('b'), "Before", "repeater", 54.0, 11.0, "2025-05-01T00:00:00Z", "2025-07-01T00:00:00Z", 0)
	tlInsert(t, db, "nodes", tlKey('b'), "After", "repeater", 55.0, 12.0, "2026-02-01T00:00:00Z", "2026-03-01T00:00:00Z", 0)
	// A current row without a position keeps the inactive row's.
	tlInsert(t, db, "inactive_nodes", tlKey('c'), "Moved", "repeater", 56.0, 9.0, "2025-04-01T00:00:00Z", "2025-04-02T00:00:00Z", 0)
	tlInsert(t, db, "nodes", tlKey('c'), "Moved", "repeater", nil, nil, "2026-04-01T00:00:00Z", "2026-04-05T00:00:00Z", 0)

	got := tlByKey(func() NodeTimelineResponse { r, _ := tlGet(t, router); return r }())
	old, ok := got[tlKey('a')]
	if !ok || old.First != dayOf("2025-06-01") || old.Last != dayOf("2025-08-01") || old.Role != "room_server" {
		t.Fatalf("inactive-only node: %+v (ok %v)", old, ok)
	}
	back := got[tlKey('b')]
	if back.First != dayOf("2025-05-01") || back.Last != dayOf("2026-03-01") || back.Name != "After" || back.Lat != 55.0 {
		t.Fatalf("returning node: %+v", back)
	}
	moved := got[tlKey('c')]
	if moved.Lat != 56.0 || moved.Lon != 9.0 || moved.Last != dayOf("2026-04-05") {
		t.Fatalf("position fallback: %+v", moved)
	}
}

func TestNodeTimelineForeignFlag(t *testing.T) {
	_, router, db := timelineServer(t, nil)
	tlInsert(t, db, "nodes", tlKey('a'), "Home", "repeater", 55.1, 12.1, "2026-03-01T00:00:00Z", "2026-03-02T00:00:00Z", 0)
	tlInsert(t, db, "nodes", tlKey('b'), "Abroad", "repeater", 59.3, 18.0, "2026-03-01T00:00:00Z", "2026-03-02T00:00:00Z", 1)
	tlInsert(t, db, "inactive_nodes", tlKey('c'), "AbroadGone", "repeater", 59.4, 18.1, "2025-03-01T00:00:00Z", "2025-03-02T00:00:00Z", 1)
	got := tlByKey(func() NodeTimelineResponse { r, _ := tlGet(t, router); return r }())
	if got[tlKey('a')].Foreign || !got[tlKey('b')].Foreign || !got[tlKey('c')].Foreign {
		t.Fatalf("foreign flags: %+v", got)
	}
}

// A last heard before the first heard (clock trouble on an old row) is
// clamped, and a missing first heard falls back to the last heard.
func TestNodeTimelineDayEdgeCases(t *testing.T) {
	_, router, db := timelineServer(t, nil)
	tlInsert(t, db, "nodes", tlKey('a'), "Backwards", "repeater", 55.1, 12.1, "2026-03-05T00:00:00Z", "2026-03-01T00:00:00Z", 0)
	tlInsert(t, db, "nodes", tlKey('b'), "NoFirst", "repeater", 55.2, 12.2, "", "2026-03-07T12:00:00Z", 0)
	tlInsert(t, db, "nodes", tlKey('c'), "NoLast", "repeater", 55.3, 12.3, "2026-03-08T12:00:00Z", "", 0)
	tlInsert(t, db, "nodes", tlKey('d'), "SpaceFormat", "repeater", 55.4, 12.4, "2026-03-09 23:59:59", "2026-03-10 00:00:01", 0)
	got := tlByKey(func() NodeTimelineResponse { r, _ := tlGet(t, router); return r }())
	if a := got[tlKey('a')]; a.First != dayOf("2026-03-05") || a.Last != a.First {
		t.Fatalf("clamp: %+v", a)
	}
	if b := got[tlKey('b')]; b.First != dayOf("2026-03-07") || b.Last != b.First {
		t.Fatalf("no first: %+v", b)
	}
	if c := got[tlKey('c')]; c.First != dayOf("2026-03-08") || c.Last != c.First {
		t.Fatalf("no last: %+v", c)
	}
	if d := got[tlKey('d')]; d.First != dayOf("2026-03-09") || d.Last != dayOf("2026-03-10") {
		t.Fatalf("space format: %+v", d)
	}
}

func TestNodeTimelineWithoutInactiveTable(t *testing.T) {
	db := setupTestDB(t)
	srv := NewServer(db, &Config{Port: 3000}, NewHub())
	router := mux.NewRouter()
	srv.RegisterRoutes(router)
	tlInsert(t, db, "nodes", tlKey('a'), "Alpha", "repeater", 55.1, 12.1, "2026-03-01T00:00:00Z", "2026-03-02T00:00:00Z", 0)
	resp, _ := tlGet(t, router)
	if len(resp.Nodes) != 1 {
		t.Fatalf("got %+v", resp.Nodes)
	}
}

func TestNodeTimelineCache(t *testing.T) {
	cfg := &Config{Port: 3000}
	srv, router, db := timelineServer(t, cfg)
	var builds atomic.Int32
	nodeTimelineBuildHook = func() { builds.Add(1) }
	defer func() { nodeTimelineBuildHook = nil }()
	tlInsert(t, db, "nodes", tlKey('a'), "Alpha", "repeater", 55.1, 12.1, "2026-03-01T00:00:00Z", "2026-03-02T00:00:00Z", 0)

	first, _ := tlGet(t, router)
	// A new row inside the TTL is not read: the response is cached.
	tlInsert(t, db, "nodes", tlKey('b'), "Bravo", "repeater", 55.2, 12.2, "2026-03-01T00:00:00Z", "2026-03-02T00:00:00Z", 0)
	second, _ := tlGet(t, router)
	if builds.Load() != 1 || len(first.Nodes) != 1 || len(second.Nodes) != 1 || first.GeneratedAt != second.GeneratedAt {
		t.Fatalf("not cached: builds %d, %d then %d nodes", builds.Load(), len(first.Nodes), len(second.Nodes))
	}

	// A visibility change (blacklist) is never served from the old entry.
	cfg.SetNodeBlacklist([]string{tlKey('a')})
	third, _ := tlGet(t, router)
	if builds.Load() != 2 {
		t.Fatalf("blacklist change did not rebuild: %d builds", builds.Load())
	}
	if _, ok := tlByKey(third)[tlKey('a')]; ok || len(third.Nodes) != 1 {
		t.Fatalf("blacklisted node served from cache: %+v", third.Nodes)
	}

	// After the TTL the entry is rebuilt.
	srv.nodeTimeline.mu.Lock()
	srv.nodeTimeline.at = srv.nodeTimeline.at.Add(-nodeTimelineTTL - time.Second)
	srv.nodeTimeline.mu.Unlock()
	tlInsert(t, db, "nodes", tlKey('c'), "Charlie", "repeater", 55.3, 12.3, "2026-03-01T00:00:00Z", "2026-03-02T00:00:00Z", 0)
	fourth, _ := tlGet(t, router)
	if builds.Load() != 3 || len(fourth.Nodes) != 2 {
		t.Fatalf("TTL expiry: builds %d, nodes %+v", builds.Load(), fourth.Nodes)
	}
}

// TestNodeTimelineSize3K measures the response at about 3,000 positioned
// nodes with realistic names and both tables, raw and gzipped, and the
// build time. The numbers go in the PR; the bounds keep the payload from
// silently growing.
func TestNodeTimelineSize3K(t *testing.T) {
	_, router, db := timelineServer(t, nil)
	tx, err := db.conn.Begin()
	if err != nil {
		t.Fatal(err)
	}
	roles := []string{"repeater", "repeater", "companion", "companion", "companion", "room", "sensor"}
	base := time.Date(2025, 5, 1, 0, 0, 0, 0, time.UTC)
	for i := 0; i < 3000; i++ {
		table := "nodes"
		if i%5 == 0 {
			table = "inactive_nodes"
		}
		first := base.Add(time.Duration(i*137%590) * 24 * time.Hour).Add(time.Duration(i%86400) * time.Second)
		last := first.Add(time.Duration(i%120) * 24 * time.Hour)
		pk := fmt.Sprintf("%064x", uint64(i)*0x9e3779b97f4a7c15)
		name := fmt.Sprintf("DK-Repeater %s %d", []string{"Aarhus", "Odense", "Aalborg", "Esbjerg", "Roskilde"}[i%5], i)
		if _, err := tx.Exec(`INSERT INTO `+table+` (public_key, name, role, lat, lon, first_seen, last_seen, foreign_advert) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
			pk, name, roles[i%len(roles)], 54.5+float64(i%3000)/1000.0+0.0000123, 8.0+float64(i*7%5000)/1000.0+0.0000456,
			first.Format(time.RFC3339Nano), last.Format(time.RFC3339), i%9/8); err != nil {
			t.Fatal(err)
		}
	}
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
	start := time.Now()
	resp, w := tlGet(t, router)
	build := time.Since(start)
	if len(resp.Nodes) != 3000 {
		t.Fatalf("want 3000 nodes, got %d", len(resp.Nodes))
	}
	raw := w.Body.Len()
	gz := gzipLen(t, w.Body.Bytes())
	t.Logf("3000 nodes: %d bytes raw, %d bytes gzip, first build+encode %v", raw, gz, build)
	if raw > 600*1024 || gz > 250*1024 {
		t.Fatalf("payload too large: %d raw, %d gzip", raw, gz)
	}
	start = time.Now()
	tlGet(t, router)
	t.Logf("cached serve %v", time.Since(start))
}

func gzipLen(t *testing.T, b []byte) int {
	t.Helper()
	var buf bytes.Buffer
	zw := gzip.NewWriter(&buf)
	if _, err := zw.Write(b); err != nil {
		t.Fatal(err)
	}
	if err := zw.Close(); err != nil {
		t.Fatal(err)
	}
	return buf.Len()
}

// Concurrent misses share one build (run under -race).
func TestNodeTimelineConcurrentMissesBuildOnce(t *testing.T) {
	_, router, db := timelineServer(t, nil)
	var builds atomic.Int32
	nodeTimelineBuildHook = func() { builds.Add(1); time.Sleep(20 * time.Millisecond) }
	defer func() { nodeTimelineBuildHook = nil }()
	tlInsert(t, db, "nodes", tlKey('a'), "Alpha", "repeater", 55.1, 12.1, "2026-03-01T00:00:00Z", "2026-03-02T00:00:00Z", 0)
	done := make(chan int, 8)
	for i := 0; i < 8; i++ {
		go func() {
			req := httptest.NewRequest("GET", "/api/nodes/timeline", nil)
			w := httptest.NewRecorder()
			router.ServeHTTP(w, req)
			done <- w.Code
		}()
	}
	for i := 0; i < 8; i++ {
		if code := <-done; code != http.StatusOK {
			t.Fatalf("status %d", code)
		}
	}
	if builds.Load() != 1 {
		t.Fatalf("%d builds for 8 concurrent misses", builds.Load())
	}
}
