package main

// #1038 M5 — GET /api/nodes/timeline: the map time machine's one bulk read.

import (
	"bytes"
	"compress/gzip"
	"context"
	"encoding/json"
	"fmt"
	"math/rand"
	"net/http"
	"net/http/httptest"
	"path/filepath"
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

// tlEntry is one node of the columnar response, read back for assertions.
type tlEntry struct {
	Key, Name, Role string
	Lat, Lon        float64
	First, Last     int
	Foreign         bool
}

// tlEntries reads the parallel arrays back into rows, failing on arrays of
// different lengths.
func tlEntries(t *testing.T, resp NodeTimelineResponse) []tlEntry {
	t.Helper()
	n := len(resp.Keys)
	for name, l := range map[string]int{"n": len(resp.Names), "r": len(resp.Roles), "la": len(resp.Lats), "lo": len(resp.Lons),
		"f": len(resp.First), "l": len(resp.Last), "x": len(resp.Foreign)} {
		if l != n {
			t.Fatalf("column %s has %d entries, k has %d", name, l, n)
		}
	}
	out := make([]tlEntry, n)
	for i := range out {
		out[i] = tlEntry{resp.Keys[i], resp.Names[i], resp.Roles[i], resp.Lats[i], resp.Lons[i], resp.First[i], resp.Last[i], resp.Foreign[i] != 0}
	}
	return out
}

// tlByKey is the entries by full key. The tests' keys are one hex digit
// repeated (tlKey), so a short key k sent for a nodes row expands back to
// tlKey(k[0]).
func tlByKey(t *testing.T, resp NodeTimelineResponse) map[string]tlEntry {
	t.Helper()
	out := make(map[string]tlEntry)
	for _, e := range tlEntries(t, resp) {
		k := e.Key
		if len(k) < 64 && k == strings.Repeat(k[:1], len(k)) {
			k = tlKey(k[0])
		}
		out[k] = e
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
	rows := tlEntries(t, resp)
	if len(rows) != 2 {
		t.Fatalf("want 2 nodes, got %d", len(rows))
	}
	// Oldest first heard first: the client's index builds on that order.
	// A nodes row is sent by its 8-character key prefix (#772 short URL).
	if rows[0].Key != "bbbbbbbb" || rows[1].Key != "aaaaaaaa" {
		t.Fatalf("not sorted by first heard, or not short keys: %+v", rows)
	}
	a := tlByKey(t, resp)[tlKey('a')]
	if a.Name != "Alpha" || a.Role != "repeater" {
		t.Fatalf("name/role: %+v", a)
	}
	if a.First != dayOf("2026-03-17") || a.Last != dayOf("2026-05-17") {
		t.Fatalf("days: first %d last %d, want %d %d", a.First, a.Last, dayOf("2026-03-17"), dayOf("2026-05-17"))
	}
	// Positions are rounded to 4 decimals (about 11 m) to keep it small.
	if a.Lat != 55.6761 || a.Lon != 12.5683 {
		t.Fatalf("position %v,%v", a.Lat, a.Lon)
	}
	b := tlByKey(t, resp)[tlKey('b')]
	if b.Role != "companion" {
		t.Fatalf("role not normalised: %q", b.Role)
	}
	if b.First != b.Last {
		t.Fatalf("same-day node: %d..%d", b.First, b.Last)
	}
	if resp.Today != int(time.Now().UTC().Unix()/86400) {
		t.Fatalf("today %d", resp.Today)
	}
	// Columnar: one array per field, no per-node object.
	raw := w.Body.String()
	for _, k := range []string{`"k":[`, `"n":[`, `"r":[`, `"la":[`, `"lo":[`, `"f":[`, `"l":[`, `"x":[0,0]`, `"today":`, `"generatedAt":`} {
		if !strings.Contains(raw, k) {
			t.Fatalf("missing %s in %s", k, raw)
		}
	}
	if strings.Contains(raw, `"nodes"`) || strings.Contains(raw, tlKey('a')) {
		t.Fatalf("row objects or a full key in %s", raw)
	}
}

// An empty network is empty arrays, never null (the client reads lengths).
func TestNodeTimelineEmpty(t *testing.T) {
	_, router, _ := timelineServer(t, nil)
	_, w := tlGet(t, router)
	for _, k := range []string{`"k":[]`, `"n":[]`, `"r":[]`, `"la":[]`, `"lo":[]`, `"f":[]`, `"l":[]`, `"x":[]`} {
		if !strings.Contains(w.Body.String(), k) {
			t.Fatalf("missing %s in %s", k, w.Body.String())
		}
	}
}

// The key sent is the shortest prefix of at least 8 characters that is
// unique among ALL nodes rows, hidden and unpositioned ones included, so
// the node page's short-URL lookup (GET /api/nodes/{prefix}, #772) always
// resolves it to this node and never answers 409 Ambiguous. A node only in
// inactive_nodes keeps its full key: that lookup reads nodes only, and the
// inactive node page (#199) wants the exact key.
func TestNodeTimelineKeyPrefixes(t *testing.T) {
	cfg := &Config{Port: 3000}
	hiddenTwin := "abcdef0123456" + strings.Repeat("0", 51)
	cfg.SetNodeBlacklist([]string{hiddenTwin})
	_, router, db := timelineServer(t, cfg)
	k1 := "abcdef0123" + "1" + strings.Repeat("1", 53)    // shares 10 with k2
	k2 := "abcdef0123" + "2" + strings.Repeat("2", 53)    // shares 10 with k1
	k3 := "abcdef0123456" + "9" + strings.Repeat("9", 50) // shares 13 with the hidden twin
	k4 := "0123456789" + strings.Repeat("a", 54)          // unique from the first digit
	k5 := strings.Repeat("e", 64)                         // unpositioned: not sent, still taken into account
	k6 := "0123456789" + strings.Repeat("b", 54)          // only in inactive_nodes
	for _, k := range []string{k1, k2, k3, k4} {
		tlInsert(t, db, "nodes", k, "N"+k[:4], "repeater", 55.6761, 12.5683, "2026-03-01T00:00:00Z", "2026-03-02T00:00:00Z", 0)
	}
	tlInsert(t, db, "nodes", hiddenTwin, "Hidden", "repeater", 55.6761, 12.5683, "2026-03-01T00:00:00Z", "2026-03-02T00:00:00Z", 0)
	tlInsert(t, db, "nodes", k5, "NoPos", "repeater", nil, nil, "2026-03-01T00:00:00Z", "2026-03-02T00:00:00Z", 0)
	tlInsert(t, db, "inactive_nodes", k6, "Gone", "repeater", 55.6761, 12.5683, "2025-03-01T00:00:00Z", "2025-03-02T00:00:00Z", 0)

	resp, _ := tlGet(t, router)
	got := map[string]bool{}
	for _, e := range tlEntries(t, resp) {
		got[e.Key] = true
	}
	// k4 and k6 share 10 digits across the two tables: both need 11.
	want := []string{k1[:11], k2[:11], k3[:14], k4[:11], k6[:11]}
	for _, k := range want {
		if !got[k] {
			t.Fatalf("want key %q in %v", k, resp.Keys)
		}
	}
	if len(got) != len(want) {
		t.Fatalf("keys %v, want %v", resp.Keys, want)
	}
	// Every short key opens its own node through the real node lookup: a
	// nodes row its node page, the inactive-only k6 its inactive page (#199).
	for _, full := range []string{k1, k2, k3, k4, k6} {
		var short string
		for k := range got {
			if len(k) < 64 && strings.HasPrefix(full, k) {
				short = k
			}
		}
		req := httptest.NewRequest("GET", "/api/nodes/"+short, nil)
		w := httptest.NewRecorder()
		router.ServeHTTP(w, req)
		want := http.StatusOK
		if full == k6 {
			want = http.StatusNotFound
		}
		if short == "" || w.Code != want || !strings.Contains(w.Body.String(), full) {
			t.Fatalf("GET /api/nodes/%s: %d %s", short, w.Code, w.Body.String())
		}
	}
	var gone nodeNotFoundResponse
	req := httptest.NewRequest("GET", "/api/nodes/"+k6[:11], nil)
	w := httptest.NewRecorder()
	router.ServeHTTP(w, req)
	if err := json.Unmarshal(w.Body.Bytes(), &gone); err != nil || gone.InactiveNode == nil || gone.InactiveNode.PublicKey != k6 {
		t.Fatalf("GET /api/nodes/%s: want the inactive page of %s, got %s", k6[:11], k6, w.Body.String())
	}
}

// #1038 M5: the short-URL lookup (#772) falls back to inactive_nodes when no
// nodes row has the prefix, so a timeline key of an inactive-only node opens
// its inactive page (#199). A nodes row still wins, as before: an existing
// 8-digit short URL of a live node never turns into a 409.
func TestNodeDetailPrefixResolvesInactiveNode(t *testing.T) {
	cfg := &Config{Port: 3000}
	hidden := "77777777" + strings.Repeat("7", 56)
	cfg.SetNodeBlacklist([]string{hidden})
	_, router, db := timelineServer(t, cfg)
	gone := "4444444401" + strings.Repeat("1", 54)
	twinA := "5555555501" + strings.Repeat("1", 54)
	twinB := "5555555502" + strings.Repeat("2", 54)
	live := "6666666601" + strings.Repeat("1", 54)
	liveTwin := "6666666602" + strings.Repeat("2", 54)
	tlInsert(t, db, "inactive_nodes", gone, "Gone", "repeater", 55.1, 12.1, "2025-03-01T00:00:00Z", "2025-03-02T00:00:00Z", 0)
	tlInsert(t, db, "inactive_nodes", twinA, "TwinA", "repeater", 55.1, 12.1, "2025-03-01T00:00:00Z", "2025-03-02T00:00:00Z", 0)
	tlInsert(t, db, "inactive_nodes", twinB, "TwinB", "repeater", 55.1, 12.1, "2025-03-01T00:00:00Z", "2025-03-02T00:00:00Z", 0)
	tlInsert(t, db, "nodes", live, "Live", "repeater", 55.1, 12.1, "2026-03-01T00:00:00Z", "2026-03-02T00:00:00Z", 0)
	tlInsert(t, db, "inactive_nodes", liveTwin, "LiveTwin", "repeater", 55.1, 12.1, "2025-03-01T00:00:00Z", "2025-03-02T00:00:00Z", 0)
	tlInsert(t, db, "inactive_nodes", hidden, "Hidden", "repeater", 55.1, 12.1, "2025-03-01T00:00:00Z", "2025-03-02T00:00:00Z", 0)

	get := func(path string) (int, nodeNotFoundResponse, string) {
		t.Helper()
		req := httptest.NewRequest("GET", "/api/nodes/"+path, nil)
		w := httptest.NewRecorder()
		router.ServeHTTP(w, req)
		var body nodeNotFoundResponse
		_ = json.Unmarshal(w.Body.Bytes(), &body)
		return w.Code, body, w.Body.String()
	}
	for _, prefix := range []string{gone[:8], gone[:20], strings.ToUpper(gone[:12])} {
		code, body, raw := get(prefix)
		if code != http.StatusNotFound || body.InactiveNode == nil || body.InactiveNode.PublicKey != gone || body.InactiveNode.Name != "Gone" {
			t.Fatalf("%s: want the inactive page of %s, got %d %s", prefix, gone, code, raw)
		}
	}
	if code, _, raw := get(twinA[:8]); code != http.StatusConflict {
		t.Fatalf("a prefix of two inactive nodes: want 409, got %d %s", code, raw)
	}
	if code, body, raw := get(twinA[:10]); code != http.StatusNotFound || body.InactiveNode == nil || body.InactiveNode.PublicKey != twinA {
		t.Fatalf("a longer prefix: want the inactive page of %s, got %d %s", twinA, code, raw)
	}
	if code, _, raw := get(live[:8]); code != http.StatusOK || !strings.Contains(raw, live) {
		t.Fatalf("a nodes row wins over an inactive one: got %d %s", code, raw)
	}
	if code, body, raw := get(hidden[:8]); code != http.StatusNotFound || body.InactiveNode != nil {
		t.Fatalf("a blacklisted inactive node: want a bare 404, got %d %s", code, raw)
	}
	if code, body, raw := get("abababab"); code != http.StatusNotFound || body.InactiveNode != nil {
		t.Fatalf("an unknown prefix: want a bare 404, got %d %s", code, raw)
	}
	if code, body, raw := get("4444444_"); code != http.StatusNotFound || body.InactiveNode != nil {
		t.Fatalf("a LIKE wildcard: want a bare 404, got %d %s", code, raw)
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
	got := tlByKey(t, resp)
	if len(got) != 1 {
		t.Fatalf("want only the visible node, got %+v", got)
	}
	if _, ok := got[tlKey('a')]; !ok {
		t.Fatalf("visible node missing: %+v", got)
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

	got := tlByKey(t, func() NodeTimelineResponse { r, _ := tlGet(t, router); return r }())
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

// Foreign is where the node is, not the ingest flag: a position in no
// Danish kommune (the embedded DAGI index, #740), and more than
// dagi.DanishCoastKm from one, is foreign. foreign_advert is set only when an
// advert fell outside the geofilter at ingest, so older and in-filter
// foreign nodes never carry it; here it is set the wrong way round on
// purpose and must not decide.
func TestNodeTimelineForeignByPosition(t *testing.T) {
	_, router, db := timelineServer(t, nil)
	points := []struct {
		name     string
		lat, lon float64
		foreign  bool
	}{
		{"Copenhagen", 55.6761, 12.5683, false},
		{"Rønne, Bornholm", 55.1009, 14.7066, false},
		{"Ærøskøbing, Ærø", 54.8880, 10.4110, false},
		{"Byrum, Læsø", 57.2530, 10.9970, false},
		{"Christiansø", 55.3203, 15.1870, false},
		{"Padborg, at the German border", 54.8260, 9.3620, false},
		{"Øresund, 250 m off Kronborg", 56.0400, 12.6260, false},
		{"Øresund, 1 km off Kronborg", 56.0400, 12.6320, true},
		{"Helsingborg harbour", 56.0440, 12.6900, true},
		{"Malmö", 55.6050, 13.0038, true},
		{"Stockholm", 59.3000, 18.0000, true},
		{"Oslo", 59.9139, 10.7522, true},
		{"Harrislee, at the Danish border", 54.7980, 9.3880, true},
		{"Flensburg", 54.7937, 9.4470, true},
		{"Hamburg", 53.5511, 9.9937, true},
		{"Sylt", 54.9000, 8.3200, true},
	}
	for i, p := range points {
		flag := 1
		if p.foreign {
			flag = 0
		}
		table := "nodes"
		if i%3 == 2 {
			table = "inactive_nodes"
		}
		tlInsert(t, db, table, tlKey("0123456789abcdef"[i]), p.name, "repeater", p.lat, p.lon, "2026-03-01T00:00:00Z", "2026-03-02T00:00:00Z", flag)
	}
	byName := map[string]tlEntry{}
	for _, e := range tlEntries(t, func() NodeTimelineResponse { r, _ := tlGet(t, router); return r }()) {
		byName[e.Name] = e
	}
	for _, p := range points {
		e, ok := byName[p.name]
		if !ok {
			t.Fatalf("%s missing", p.name)
		}
		if e.Foreign != p.foreign {
			t.Errorf("%s (%v, %v): foreign %v, want %v", p.name, p.lat, p.lon, e.Foreign, p.foreign)
		}
	}
}

// The foreign rule reads the stored position, not the 4-decimal one the
// response carries: a node within a few metres of the 0.5 km line gets the
// answer every other DAGI lookup of it gets (#1338 review). Two such points
// are found on the Øresund line off Copenhagen: one foreign that rounds
// onto the Danish side, one Danish that rounds onto the foreign side.
func TestNodeTimelineForeignOnTheStoredPosition(t *testing.T) {
	srv, router, db := timelineServer(t, nil)
	idx := srv.dagiIndex()
	if idx == nil {
		t.Fatal("DAGI index not loaded")
	}
	// danish is the shared rule (dagi.IsForeign) the build decides by.
	danish := func(lat, lon float64) bool {
		foreign, decided := idx.isForeign(lat, lon)
		return decided && !foreign
	}
	// boundary bisects lon at a fixed lat between a Danish west end and a
	// foreign east end, to 1e-9 degrees.
	boundary := func(lat, west, east float64) (float64, bool) {
		if !danish(lat, west) || danish(lat, east) {
			return 0, false
		}
		for east-west > 1e-9 {
			mid := (west + east) / 2
			if danish(lat, mid) {
				west = mid
			} else {
				east = mid
			}
		}
		return (west + east) / 2, true
	}
	type point struct{ lat, lon float64 }
	var foreignRoundsDanish, danishRoundsForeign *point
	for i := 0; i < 200 && (foreignRoundsDanish == nil || danishRoundsForeign == nil); i++ {
		lat := 55.6000 + float64(i)*0.0007 // 4 decimals: only lon rounds
		b, ok := boundary(lat, 12.55, 12.80)
		if !ok {
			continue
		}
		for _, d := range []float64{1e-7, -1e-7} {
			raw := point{lat, b + d}
			rawDanish := danish(raw.lat, raw.lon)
			roundedDanish := danish(raw.lat, timelineRound(raw.lon))
			switch {
			case !rawDanish && roundedDanish && foreignRoundsDanish == nil:
				foreignRoundsDanish = &raw
			case rawDanish && !roundedDanish && danishRoundsForeign == nil:
				danishRoundsForeign = &raw
			}
		}
	}
	if foreignRoundsDanish == nil || danishRoundsForeign == nil {
		t.Fatalf("no points found near the line (%v, %v)", foreignRoundsDanish, danishRoundsForeign)
	}
	tlInsert(t, db, "nodes", tlKey('a'), "Foreign, rounds Danish", "repeater", foreignRoundsDanish.lat, foreignRoundsDanish.lon, "2026-03-01T00:00:00Z", "2026-03-02T00:00:00Z", 0)
	tlInsert(t, db, "inactive_nodes", tlKey('b'), "Danish, rounds foreign", "repeater", danishRoundsForeign.lat, danishRoundsForeign.lon, "2026-03-01T00:00:00Z", "2026-03-02T00:00:00Z", 1)
	resp, _ := tlGet(t, router)
	byName := map[string]tlEntry{}
	for _, e := range tlEntries(t, resp) {
		byName[e.Name] = e
	}
	if e := byName["Foreign, rounds Danish"]; !e.Foreign || e.Lon != timelineRound(foreignRoundsDanish.lon) {
		t.Errorf("%+v at %v: want foreign, sent rounded", e, *foreignRoundsDanish)
	}
	if e := byName["Danish, rounds foreign"]; e.Foreign || e.Lon != timelineRound(danishRoundsForeign.lon) {
		t.Errorf("%+v at %v: want Danish, sent rounded", e, *danishRoundsForeign)
	}
}

// With DAGI off (dagi.enabled false, or the asset does not load) there is
// no kommune to ask, and the ingest flag is the only answer left.
func TestNodeTimelineForeignFallsBackToTheFlagWithoutDagi(t *testing.T) {
	off := false
	cfg := &Config{Port: 3000, Dagi: &DagiConfig{Enabled: &off}}
	_, router, db := timelineServer(t, cfg)
	tlInsert(t, db, "nodes", tlKey('a'), "Home", "repeater", 55.6761, 12.5683, "2026-03-01T00:00:00Z", "2026-03-02T00:00:00Z", 0)
	tlInsert(t, db, "nodes", tlKey('b'), "Flagged", "repeater", 59.3, 18.0, "2026-03-01T00:00:00Z", "2026-03-02T00:00:00Z", 1)
	tlInsert(t, db, "nodes", tlKey('c'), "Unflagged", "repeater", 59.3, 18.0, "2026-03-01T00:00:00Z", "2026-03-02T00:00:00Z", 0)
	tlInsert(t, db, "inactive_nodes", tlKey('d'), "FlaggedGone", "repeater", 59.4, 18.1, "2025-03-01T00:00:00Z", "2025-03-02T00:00:00Z", 1)
	got := tlByKey(t, func() NodeTimelineResponse { r, _ := tlGet(t, router); return r }())
	if got[tlKey('a')].Foreign || !got[tlKey('b')].Foreign || got[tlKey('c')].Foreign || !got[tlKey('d')].Foreign {
		t.Fatalf("foreign flags without DAGI: %+v", got)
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
	got := tlByKey(t, func() NodeTimelineResponse { r, _ := tlGet(t, router); return r }())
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
	if len(resp.Keys) != 1 {
		t.Fatalf("got %+v", resp.Keys)
	}
}

// The cache key's other half: the hidden-key epoch. An advert under a
// hidden name hides its sender (#1023 hidden adverts) without any config
// change, so only the store snapshot's key epoch moves; the next request
// must not get the cached response that still lists the node.
func TestNodeTimelineCacheFollowsHiddenAdverts(t *testing.T) {
	f := hidSetupWith(t, "prefix", "HideMe", func(*DB) {})
	listed := func() bool {
		t.Helper()
		resp, _ := tlGet(t, f.router)
		for _, k := range resp.Keys {
			if strings.HasPrefix(hidPK, k) {
				return true
			}
		}
		return false
	}
	if !listed() {
		t.Fatal("setup: the node is not listed before its hidden advert")
	}
	before := f.srv.hiddenKeyEpoch()
	last := f.store.MaxTransmissionID()
	insertHidTx(t, f.srv.db, "a1d00000000000ff", PayloadADVERT, hidAdvertJSON("\U0001F6ABHideMe"), time.Now())
	f.store.IngestNewFromDB(last, 100)
	f.store.refreshHiddenIdentities()
	if f.srv.hiddenKeyEpoch() == before {
		t.Fatal("setup: the hidden advert did not move the key epoch")
	}
	if listed() {
		t.Fatal("the node is still listed: a response cached before its hidden advert was served")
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
	if builds.Load() != 1 || len(first.Keys) != 1 || len(second.Keys) != 1 || first.GeneratedAt != second.GeneratedAt {
		t.Fatalf("not cached: builds %d, %d then %d nodes", builds.Load(), len(first.Keys), len(second.Keys))
	}

	// A visibility change (blacklist) is never served from the old entry.
	cfg.SetNodeBlacklist([]string{tlKey('a')})
	third, _ := tlGet(t, router)
	if builds.Load() != 2 {
		t.Fatalf("blacklist change did not rebuild: %d builds", builds.Load())
	}
	if _, ok := tlByKey(t, third)[tlKey('a')]; ok || len(third.Keys) != 1 {
		t.Fatalf("blacklisted node served from cache: %+v", third.Keys)
	}

	// After the TTL the entry is rebuilt.
	srv.nodeTimeline.mu.Lock()
	srv.nodeTimeline.at = srv.nodeTimeline.at.Add(-nodeTimelineTTL - time.Second)
	srv.nodeTimeline.mu.Unlock()
	tlInsert(t, db, "nodes", tlKey('c'), "Charlie", "repeater", 55.3, 12.3, "2026-03-01T00:00:00Z", "2026-03-02T00:00:00Z", 0)
	fourth, _ := tlGet(t, router)
	if builds.Load() != 3 || len(fourth.Keys) != 2 {
		t.Fatalf("TTL expiry: builds %d, nodes %+v", builds.Load(), fourth.Keys)
	}
}

// TestNodeTimelineSize5K measures the response for a realistic 5,100-node
// network: random 32-byte keys (a real key does not compress), mixed
// Danish, Swedish, Norwegian and German names, full-precision positions
// over Denmark and its neighbours, 10% of the nodes only in
// inactive_nodes, raw and gzipped, the build time and the DAGI lookups'
// share of it. The numbers go in the PR; the bound keeps the payload from
// silently growing back (the row format with full keys was about 320 KB
// gzipped on this set).
// The size on 5,100 nodes, with 10% and with 70% of them only in
// inactive_nodes (the real network is about 70%): every row sends a short
// key, so the share of inactive rows does not change the size.
func TestNodeTimelineSize5K(t *testing.T) {
	for _, pct := range []int{10, 70} {
		t.Run(fmt.Sprintf("%dpct_inactive", pct), func(t *testing.T) { timelineSizeRun(t, pct) })
	}
}

func timelineSizeRun(t *testing.T, inactivePct int) {
	_, router, db := timelineServer(t, nil)
	if _, err := dagiDefault(); err != nil { // load the index outside the timing
		t.Fatal(err)
	}
	rnd := rand.New(rand.NewSource(1038))
	tx, err := db.conn.Begin()
	if err != nil {
		t.Fatal(err)
	}
	places := []string{"Aarhus", "Odense", "Aalborg", "Esbjerg", "Roskilde", "Kolding", "Vejle", "Horsens", "Randers", "Herning",
		"Silkeborg", "Naestved", "Viborg", "Koege", "Holstebro", "Slagelse", "Hilleroed", "Svendborg", "Ronne", "Nexoe", "Amager",
		"Valby", "Malmoe", "Lund", "Helsingborg", "Goteborg", "Halmstad", "Ystad", "Oslo", "Kiel", "Flensburg"}
	prefixes := []string{"DK-", "SE-", "SE12-", "", "", "", "NO-", "DE-", "📡 "}
	kinds := []string{"Repeater", "Rpt", "OBS", "Room", "Node", "Home", "Mobile", "T-Deck", "Heltec", "RAK", "Solar", "Roof"}
	roles := []string{"repeater", "repeater", "repeater", "companion", "companion", "companion", "companion", "companion", "companion", "room"}
	today := time.Now().UTC().Truncate(24 * time.Hour)
	key := make([]byte, 32)
	const n = 5100
	for i := 0; i < n; i++ {
		rnd.Read(key)
		table := "nodes"
		if i%100 < inactivePct {
			table = "inactive_nodes"
		}
		name := prefixes[rnd.Intn(len(prefixes))] + places[rnd.Intn(len(places))] + "-" + kinds[rnd.Intn(len(kinds))]
		if rnd.Intn(2) == 0 {
			name += fmt.Sprintf(" %04X", rnd.Intn(1<<16))
		}
		first := today.Add(-time.Duration(rnd.Intn(230))*24*time.Hour + time.Duration(rnd.Intn(86400))*time.Second)
		last := today.Add(-time.Duration(rnd.Intn(3)) * 24 * time.Hour)
		if rnd.Intn(10) < 4 {
			last = first.Add(time.Duration(rnd.Intn(200)) * 24 * time.Hour)
		}
		if _, err := tx.Exec(`INSERT INTO `+table+` (public_key, name, role, lat, lon, first_seen, last_seen, foreign_advert) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
			fmt.Sprintf("%x", key), name, roles[rnd.Intn(len(roles))], 54.5+rnd.Float64()*5, 8+rnd.Float64()*10,
			first.Format(time.RFC3339Nano), last.Format(time.RFC3339), rnd.Intn(2)); err != nil {
			t.Fatal(err)
		}
	}
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
	// Served as in production: from a file, opened read-only by OpenDB. The
	// file was just written, so the OS page cache is warm; a cold disk
	// read is slower and is not measured here.
	path := filepath.Join(t.TempDir(), "timeline.db")
	if _, err := db.conn.Exec(`VACUUM INTO ?`, path); err != nil {
		t.Fatal(err)
	}
	fileDB, err := OpenDB(path)
	if err != nil {
		t.Fatal(err)
	}
	defer fileDB.Close()
	fileSrv := NewServer(fileDB, &Config{Port: 3000}, NewHub())
	router = mux.NewRouter()
	fileSrv.RegisterRoutes(router)
	var lookups time.Duration
	nodeTimelineForeignHook = func(d time.Duration) { lookups = d }
	defer func() { nodeTimelineForeignHook = nil }()
	start := time.Now()
	resp, w := tlGet(t, router)
	build := time.Since(start)
	// The table reads alone, the rest of a build's cost.
	start = time.Now()
	for _, table := range []string{"nodes", "inactive_nodes"} {
		if _, err := readNodeTimelineRows(context.Background(), fileDB.conn, table); err != nil {
			t.Fatal(err)
		}
	}
	reads := time.Since(start)
	if len(resp.Keys) != n {
		t.Fatalf("want %d nodes, got %d", n, len(resp.Keys))
	}
	raw := w.Body.Len()
	gz := gzipLen(t, w.Body.Bytes())
	t.Logf("%d nodes, %d%% inactive-only: %d bytes raw, %d bytes gzip; first build+encode %v (file DB, read-only), of it %v for %d DAGI lookups; the two table reads again: %v", n, inactivePct, raw, gz, build, lookups, n, reads)
	for _, k := range resp.Keys {
		if len(k) >= 64 {
			t.Fatalf("a full key was sent: %s", k)
		}
	}
	if gz > 140*1024 {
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
