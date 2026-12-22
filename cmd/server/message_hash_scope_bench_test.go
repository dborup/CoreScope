package main

import (
	"context"
	"os"
	"strings"
	"testing"
	"time"
)

// TestMessageHashScopeLargeDB measures the #1045 build on a generated
// database (MHS_BENCH_DB=<path>; skipped otherwise): the query plan on the
// real ingestor schema, then one cold build (fresh process, empty SQLite
// page cache) and five warm builds.
func TestMessageHashScopeLargeDB(t *testing.T) {
	path := os.Getenv("MHS_BENCH_DB")
	if path == "" {
		t.Skip("MHS_BENCH_DB not set")
	}
	db, err := OpenDB(path)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	now := time.Now()

	rows, err := db.conn.Query("EXPLAIN QUERY PLAN "+messageHashScopeSQL, messageHashScopeArgs(now)...)
	if err != nil {
		t.Fatal(err)
	}
	var plan []string
	for rows.Next() {
		var id, parent, notused int
		var detail string
		if err := rows.Scan(&id, &parent, &notused, &detail); err != nil {
			t.Fatal(err)
		}
		plan = append(plan, detail)
	}
	rows.Close()
	t.Logf("plan: %s", strings.Join(plan, " | "))

	var inWindow int
	if err := db.conn.QueryRow(`SELECT COUNT(*) FROM transmissions WHERE first_seen >= ?`, messageHashScopeArgs(now)[2]).Scan(&inWindow); err != nil {
		t.Fatal(err)
	}
	t.Logf("transmissions in the 30-day window: %d", inWindow)

	for i := 0; i < 6; i++ {
		start := time.Now()
		resp, err := db.GetMessageHashScopeStats(context.Background(), now)
		if err != nil {
			t.Fatal(err)
		}
		label := "warm"
		if i == 0 {
			label = "cold"
		}
		w := resp.Windows[2]
		t.Logf("%s build %d: %v (30d: total %d, oneByte %d, noScope %d, both %d, directRouted %d)",
			label, i, time.Since(start).Round(time.Millisecond), w.All.Total, w.All.OneByte, w.All.NoScope, w.All.Both, w.DirectRouted)
	}
}
