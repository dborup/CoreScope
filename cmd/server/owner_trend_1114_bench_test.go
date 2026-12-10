package main

// #1114 M4 perf proof: the trend at realistic sizes. On top of the M1 bench
// fixture (2k nodes, 10k active links, 5k claims) it adds 5k links that
// ended within the 180-day reconstruction window (each read by the widened
// links SELECT and swept by ownertrend.Daily) and 730 daily snapshot rows
// (the default retention, the most the trend serves).
//
//	go test -run '^$' -bench 'OwnerTrend1114' -benchmem .

import (
	"context"
	"fmt"
	"math/rand"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/mux"
	"github.com/meshcore-analyzer/channelregistry/ownertrend"
	"github.com/meshcore-analyzer/dbschema"
)

const (
	bench1114EndedLinks = 5000
	bench1114Snapshots  = ownerTrendMaxDays
)

func newTrendBench1114(tb testing.TB) (*Server, *mux.Router) {
	tb.Helper()
	srv, router := newOwnersBench1114(tb)
	c := srv.db.conn
	if err := dbschema.EnsureOwnerSnapshots(c); err != nil {
		tb.Fatal(err)
	}
	tx, err := c.Begin()
	if err != nil {
		tb.Fatal(err)
	}
	now := time.Now()
	rng := rand.New(rand.NewSource(11144))
	for i := 0; i < bench1114EndedLinks; i++ {
		created := now.Add(-time.Duration(30+rng.Intn(400)) * 24 * time.Hour)
		ended := created.Add(time.Duration(1+rng.Intn(60*24)) * time.Hour)
		if ended.After(now) {
			ended = now.Add(-time.Hour)
		}
		if _, err := tx.Exec(`INSERT INTO account_node_links (link_id, account_id, pubkey, tier, method, status, created_at, ended_at)
			VALUES (?, ?, ?, 'self_reported', 'admin_login', 'left', ?, ?)`, fmt.Sprintf("%032x", 0x7000000+i), fmt.Sprintf("%032x", rng.Intn(4000)),
			fmt.Sprintf("%064x", 0xb000000+rng.Intn(bench1114Nodes)), created.UnixMilli(), ended.UnixMilli()); err != nil {
			tb.Fatal(err)
		}
	}
	cols := append([]string{"day", "taken_at"}, dbschema.OwnerSnapshotColumns...)
	ins := `INSERT INTO owner_daily_snapshots (` + strings.Join(cols, ", ") + `) VALUES (?` + strings.Repeat(", ?", len(cols)-1) + `)`
	today := ownertrend.DayStart(now.UnixMilli())
	for d := 1; d <= bench1114Snapshots; d++ {
		args := []any{ownertrend.DayKey(today - int64(d)*ownertrend.DayMs), today}
		for range dbschema.OwnerSnapshotColumns {
			args = append(args, rng.Intn(5000))
		}
		if _, err := tx.Exec(ins, args...); err != nil {
			tb.Fatal(err)
		}
	}
	if err := tx.Commit(); err != nil {
		tb.Fatal(err)
	}
	warmOwnersBench1114(tb, srv)
	return srv, router
}

// trendInputs1114 is what the pass hands buildOwnerTrend, read once.
func trendInputs1114(tb testing.TB, srv *Server) ([]ownertrend.Link, int64) {
	tb.Helper()
	now := time.Now()
	since := now.Add(-ownerActivityLong).UnixMilli()
	links, err := srv.readOwnerLinks(context.Background(), srv.db.conn, since, ownertrend.DayStart(now.UnixMilli())-ownerTrendReconstructDays*ownertrend.DayMs)
	if err != nil {
		tb.Fatal(err)
	}
	out := make([]ownertrend.Link, len(links))
	for i, l := range links {
		out[i] = ownertrend.Link{AccountID: l.accountID, PubKey: l.pubkey, Tier: l.tier, Method: l.method, Created: l.created, Ended: l.ended}
	}
	return out, since
}

// The trend part of the pass (the snapshot SELECT, the sweep, the merge)
// against a budget, and its shape at these sizes.
func TestOwnerTrend1114_AtRealisticSizes(t *testing.T) {
	if testing.Short() {
		t.Skip("perf")
	}
	srv, _ := newTrendBench1114(t)
	links, since := trendInputs1114(t, srv)
	if len(links) < bench1114Links {
		t.Fatalf("%d links read", len(links))
	}
	budget, runs := 50*time.Millisecond, 5
	if raceBuild {
		budget, runs = 2*time.Second, 2
	}
	var best time.Duration
	var pub OwnerTrendResponse
	for i := 0; i < runs; i++ {
		t0 := time.Now()
		var err error
		if pub, _, err = buildOwnerTrend(context.Background(), srv.db.conn, links, nil, since, time.Now()); err != nil {
			t.Fatal(err)
		}
		if d := time.Since(t0); best == 0 || d < best {
			best = d
		}
	}
	if len(pub.Points) != bench1114Snapshots {
		t.Fatalf("%d points, want %d (every day a snapshot)", len(pub.Points), bench1114Snapshots)
	}
	t.Logf("owner trend, %d links read / %d snapshot rows: best %v (race %v, budget %v)", len(links), bench1114Snapshots, best, raceBuild, budget)
	if best > budget {
		t.Fatalf("the trend took %v, budget %v", best, budget)
	}
}

func BenchmarkOwnerTrend1114_Build(b *testing.B) {
	srv, _ := newTrendBench1114(b)
	links, since := trendInputs1114(b, srv)
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		if _, _, err := buildOwnerTrend(context.Background(), srv.db.conn, links, nil, since, time.Now()); err != nil {
			b.Fatal(err)
		}
	}
}

// The whole pass with the trend, at the M1 bench sizes plus the ended links
// and snapshots (compare BenchmarkOwnerAnalytics1114_PassWarmSnapshots).
func BenchmarkOwnerTrend1114_PassWithTrend(b *testing.B) {
	srv, _ := newTrendBench1114(b)
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		if _, err := srv.buildOwnerAnalytics(context.Background(), time.Now()); err != nil {
			b.Fatal(err)
		}
	}
}

// A trend request served from the cached pass, encoded.
func BenchmarkOwnerTrend1114_CachedServe(b *testing.B) {
	_, router := newTrendBench1114(b)
	req := httptest.NewRequest("GET", ownerTrendPath1114, nil)
	router.ServeHTTP(httptest.NewRecorder(), req)
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		w := httptest.NewRecorder()
		router.ServeHTTP(w, req)
		if w.Code != 200 {
			b.Fatal(w.Code)
		}
	}
}
