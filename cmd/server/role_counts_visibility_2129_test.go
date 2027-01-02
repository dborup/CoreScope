package main

import (
	"encoding/json"
	"fmt"
	"net/http/httptest"
	"testing"
	"time"
)

// #2129 point 4: the role pills count by the rule the node list applies.
// A node the list leaves out (blacklisted key, hidden name prefix) is not
// counted in /api/nodes counts nor in Analytics > Roles.

const visible2129, hiddenByKey2129, hiddenByName2129 = 5, 2, 3

func seedRoleCounts2129(t *testing.T, db *DB) {
	t.Helper()
	now := time.Now().UTC().Format(time.RFC3339)
	ins := func(i int, name, role string) {
		if _, err := db.conn.Exec(`INSERT INTO nodes (public_key, name, role, lat, lon, last_seen, first_seen) VALUES (?, ?, ?, 56.1, 10.2, ?, '2026-01-01T00:00:00Z')`,
			fmt.Sprintf("%064x", i), name, role, now); err != nil {
			t.Fatal(err)
		}
	}
	n := 1
	for i := 0; i < visible2129; i++ {
		ins(n, fmt.Sprintf("Vis%d", i), "repeater")
		n++
	}
	for i := 0; i < hiddenByKey2129; i++ {
		ins(n, fmt.Sprintf("Key%d", i), "repeater")
		n++
	}
	for i := 0; i < hiddenByName2129; i++ {
		ins(n, fmt.Sprintf("zz-Name%d", i), "repeater")
		n++
	}
	ins(n, "Comp", "companion")
}

func hiddenConfig2129() *Config {
	cfg := &Config{Port: 3000}
	cfg.NodeBlacklist = []string{fmt.Sprintf("%064x", visible2129+1), fmt.Sprintf("%064x", visible2129+2)}
	cfg.HiddenNamePrefixes = []string{"zz-"}
	return cfg
}

func TestHandleNodes_RoleCountsFollowListRule_2129(t *testing.T) {
	_, router := newDagiServerSeeded(t, hiddenConfig2129(), "memory", seedRoleCounts2129)
	var resp struct {
		Nodes []struct {
			Role string `json:"role"`
		} `json:"nodes"`
		Counts map[string]int `json:"counts"`
	}
	dagiGetJSON(t, router, "/api/nodes?limit=200", &resp)
	listed := map[string]int{}
	for _, n := range resp.Nodes {
		listed[n.Role+"s"]++
	}
	if listed["repeaters"] != visible2129 {
		t.Fatalf("list has %d repeaters, want %d", listed["repeaters"], visible2129)
	}
	for _, k := range []string{"repeaters", "rooms", "companions", "sensors"} {
		if resp.Counts[k] != listed[k] {
			t.Errorf("counts[%s] = %d, list has %d", k, resp.Counts[k], listed[k])
		}
	}
}

// Nothing hidden: the pills are what they were (one count per role).
func TestHandleNodes_RoleCountsUnchangedWithoutHiding_2129(t *testing.T) {
	_, router := newDagiServerSeeded(t, &Config{Port: 3000}, "memory", seedRoleCounts2129)
	var resp struct {
		Counts map[string]int `json:"counts"`
	}
	dagiGetJSON(t, router, "/api/nodes?limit=200", &resp)
	if want := visible2129 + hiddenByKey2129 + hiddenByName2129; resp.Counts["repeaters"] != want || resp.Counts["companions"] != 1 {
		t.Fatalf("counts = %v, want repeaters %d companions 1", resp.Counts, want)
	}
}

func TestAnalyticsRoles_SkipsHiddenIdentities_2129(t *testing.T) {
	_, router := newDagiServerSeeded(t, hiddenConfig2129(), "memory", seedRoleCounts2129)
	req := httptest.NewRequest("GET", "/api/analytics/roles", nil)
	w := httptest.NewRecorder()
	router.ServeHTTP(w, req)
	var resp RoleAnalyticsResponse
	if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil {
		t.Fatal(err)
	}
	got := map[string]int{}
	for _, r := range resp.Roles {
		got[r.Role] = r.NodeCount
	}
	if got["repeater"] != visible2129 || got["companion"] != 1 {
		t.Fatalf("roles = %v, want repeater %d companion 1", got, visible2129)
	}
	if resp.TotalNodes != visible2129+1 {
		t.Fatalf("totalNodes = %d, want %d", resp.TotalNodes, visible2129+1)
	}
}

// A blacklist change applies to the next request: the cache key carries the
// config generation, so the 5 s TTL never serves counts for an old rule.
func TestHandleNodes_RoleCountsFollowBlacklistChange_2129(t *testing.T) {
	cfg := &Config{Port: 3000}
	srv, router := newDagiServerSeeded(t, cfg, "memory", seedRoleCounts2129)
	var before, after struct {
		Counts map[string]int `json:"counts"`
	}
	dagiGetJSON(t, router, "/api/nodes?limit=200", &before)
	srv.cfg.SetNodeBlacklist([]string{fmt.Sprintf("%064x", 1)})
	dagiGetJSON(t, router, "/api/nodes?limit=200", &after)
	if before.Counts["repeaters"] != 10 || after.Counts["repeaters"] != 9 {
		t.Fatalf("repeaters before %d (want 10), after blacklisting one %d (want 9)", before.Counts["repeaters"], after.Counts["repeaters"])
	}
}

// The geo_filter is part of the list's rule too: a repeater outside the
// box is not listed, so it is not counted either.
func TestHandleNodes_RoleCountsFollowGeoFilter_2129(t *testing.T) {
	cfg := &Config{Port: 3000}
	latMin, latMax, lonMin, lonMax := 55.0, 57.0, 9.0, 11.0
	cfg.GeoFilter = &GeoFilterConfig{LatMin: &latMin, LatMax: &latMax, LonMin: &lonMin, LonMax: &lonMax}
	_, router := newDagiServerSeeded(t, cfg, "memory", func(t *testing.T, db *DB) {
		seedRoleCounts2129(t, db)
		if _, err := db.conn.Exec(`UPDATE nodes SET lat = 40.0, lon = -70.0 WHERE name = 'Vis0'`); err != nil {
			t.Fatal(err)
		}
	})
	var resp struct {
		Nodes []struct {
			Role string `json:"role"`
		} `json:"nodes"`
		Counts map[string]int `json:"counts"`
	}
	dagiGetJSON(t, router, "/api/nodes?limit=200", &resp)
	listed := 0
	for _, n := range resp.Nodes {
		if n.Role == "repeater" {
			listed++
		}
	}
	if listed == 0 || resp.Counts["repeaters"] != listed {
		t.Fatalf("counts[repeaters] = %d, list has %d", resp.Counts["repeaters"], listed)
	}
}

// Perf (#2129): one streamed pass, no query per node. 2,000 nodes with
// hiding on must stay well inside a request's budget.
func BenchmarkRoleCounts_2129(b *testing.B) {
	db := setupTestDB(b)
	defer db.Close()
	now := time.Now().UTC().Format(time.RFC3339)
	tx, _ := db.conn.Begin()
	for i := 0; i < 2000; i++ {
		name := fmt.Sprintf("Node%d", i)
		if i%50 == 0 {
			name = "zz-" + name
		}
		tx.Exec(`INSERT INTO nodes (public_key, name, role, lat, lon, last_seen, first_seen) VALUES (?, ?, 'repeater', 56.1, 10.2, ?, '2026-01-01T00:00:00Z')`, fmt.Sprintf("%064x", i+1), name, now)
	}
	tx.Commit()
	cfg := &Config{Port: 3000, HiddenNamePrefixes: []string{"zz-"}}
	f := nodeListPostFilters{cfg: cfg}
	b.Run("before_GetAllRoleCounts", func(b *testing.B) {
		for i := 0; i < b.N; i++ {
			db.GetAllRoleCounts()
		}
	})
	b.Run("scan_only_keep_all", func(b *testing.B) {
		for i := 0; i < b.N; i++ {
			db.GetVisibleRoleCounts(func(string, string, interface{}, interface{}, bool) bool { return true })
		}
	})
	b.Run("after_cache_hit", func(b *testing.B) {
		var c visibleRoleCountsCache
		c.get(f, db)
		for i := 0; i < b.N; i++ {
			c.get(f, db)
		}
	})
	b.Run("after_GetVisibleRoleCounts", func(b *testing.B) {
		for i := 0; i < b.N; i++ {
			if c := db.GetVisibleRoleCounts(f.keepIdentity); c["repeaters"] != 1960 {
				b.Fatalf("repeaters = %d, want 1960", c["repeaters"])
			}
		}
	})
}
