package main

// #1114 M1 perf proof: the owners pass at realistic sizes (2k nodes, 10k
// links: 5 owners on every node, 5k approved claims: 2k in force, 3k older
// edits in the activity window; #1186: half the 4k accounts show their
// display name) and a cached serve.
//
//	go test -run '^$' -bench 'OwnerAnalytics1114' -benchmem .

import (
	"context"
	"fmt"
	"math/rand"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/mux"
	"github.com/meshcore-analyzer/channelregistry/antennaclaim"
	"github.com/meshcore-analyzer/dbschema"
)

const (
	bench1114Nodes  = 2000
	bench1114Links  = 10000
	bench1114Claims = 5000
)

func newOwnersBench1114(tb testing.TB) (*Server, *mux.Router) {
	tb.Helper()
	db := setupTestDB(tb)
	tb.Cleanup(func() { db.Close() })
	c := db.conn
	if err := dbschema.EnsureAccounts(c); err != nil {
		tb.Fatal(err)
	}
	if err := dbschema.EnsureNodeAntennaClaims(c); err != nil {
		tb.Fatal(err)
	}
	now := time.Now()
	rng := rand.New(rand.NewSource(1114))
	tx, err := c.Begin()
	if err != nil {
		tb.Fatal(err)
	}
	exec := func(q string, args ...interface{}) {
		if _, err := tx.Exec(q, args...); err != nil {
			tb.Fatal(err)
		}
	}
	type pos struct{ lat, lon float64 }
	at := make([]pos, bench1114Nodes)
	for i := range at {
		role := "repeater"
		if i%15 == 0 {
			role = "room"
		}
		// Spread over Jutland and Zealand.
		at[i] = pos{55.2 + rng.Float64()*1.8, 8.5 + rng.Float64()*3.8}
		seen := now.Add(-time.Duration(rng.Intn(96)) * time.Hour)
		exec(`INSERT INTO nodes (public_key, name, role, lat, lon, last_seen, first_seen) VALUES (?, ?, ?, ?, ?, ?, ?)`,
			fmt.Sprintf("%064x", 0xb000000+i), fmt.Sprintf("Node %d", i), role, at[i].lat, at[i].lon,
			seen.UTC().Format(time.RFC3339), now.Add(-400*24*time.Hour).UTC().Format(time.RFC3339))
	}
	const accounts = 4000
	for a := 0; a < accounts; a++ {
		// #1186: half the owners on the list (the odd accounts, see
		// acctOf) opted in to show their display name.
		exec(`INSERT INTO accounts (account_id, display_name, show_name_public, created_at, last_login_at) VALUES (?, ?, ?, 1, 1)`,
			fmt.Sprintf("%032x", a), fmt.Sprintf("Account %d", a), a%4 == 1)
		exec(`INSERT INTO account_identities (identity_id, account_id, pubkey, added_at) VALUES (?, ?, ?, 1)`,
			fmt.Sprintf("%032x", 0xd000000+a), fmt.Sprintf("%032x", a), fmt.Sprintf("%064x", 0xc000000+a))
	}
	acctOf := func(i int) int { return (i * 13) % accounts } // distinct within a node's five links
	for i := 0; i < bench1114Links; i++ {
		tier, method, hash := "verified", "manual", interface{}("ab12cd34ef567890")
		if i%3 == 0 {
			tier, method, hash = "self_reported", "admin_login", nil
		}
		// Every other link opted in to the owner list, under its label
		// (#1186: before, none was, so the list was empty).
		exec(`INSERT INTO account_node_links (link_id, account_id, pubkey, tier, method, status, proof_hash, created_at, show_public,
			show_public_consent) VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?, ?)`, fmt.Sprintf("%032x", 0x5000000+i), fmt.Sprintf("%032x", acctOf(i)),
			fmt.Sprintf("%064x", 0xb000000+i/5), tier, method, hash, now.Add(-time.Duration(rng.Intn(60*24))*time.Hour).UnixMilli(), i%2, i%2)
	}
	for i := 0; i < bench1114Claims; i++ {
		n := i % bench1114Nodes
		inForce := i < bench1114Nodes
		reviewed := now.Add(-time.Duration(rng.Intn(29*24)) * time.Hour).UnixMilli()
		exec(`INSERT INTO node_antenna_claims (request_id, pubkey, details_op, details_in_force, antenna_type, hardware, contact_public,
			code, status, created_at, expires_at, proven_at, proof_hash, proof_lat, proof_lon, reviewed_at, approved_by, via, account_id, link_id)
			VALUES (?, ?, 'set', ?, 'yagi', 'heltec-v3', ?, '7KX9QM', 'approved', 1, 2, ?, 'abcd', ?, ?, ?, 'owner', 'link', ?, ?)`,
			fmt.Sprintf("%016x", 0xd000000+i), fmt.Sprintf("%064x", 0xb000000+n), inForce, fmt.Sprintf("Owner %d", i),
			reviewed, at[n].lat, at[n].lon, reviewed, fmt.Sprintf("%032x", acctOf(n*5)), fmt.Sprintf("%032x", 0x5000000+n*5))
	}
	if err := tx.Commit(); err != nil {
		tb.Fatal(err)
	}

	cfg := &Config{APIKey: claimAdminKey, AntennaClaims: detailsOn(nil), Accounts: accountsOn(nil), HiddenNamePrefixes: []string{"zzHidden"}}
	srv := NewServer(db, cfg, NewHub())
	store := NewPacketStore(db, nil)
	store.config = cfg
	if err := store.Load(); err != nil {
		tb.Fatal(err)
	}
	srv.store = store
	dir := tb.TempDir()
	srv.accounts = newAccountService(cfg, c, filepath.Join(dir, "meshcore.db"))
	srv.claims = newAntennaClaimService(cfg, c, filepath.Join(dir, antennaclaim.QueueDirName))
	router := mux.NewRouter()
	srv.RegisterRoutes(router)
	return srv, router
}

// warmOwnersBench1114 builds the node and DAGI snapshots once, so a pass is
// measured without the store's own first load.
func warmOwnersBench1114(tb testing.TB, srv *Server) *ownerAnalyticsPass {
	tb.Helper()
	srv.store.dagiSnapshot()
	p, err := srv.buildOwnerAnalytics(context.Background(), time.Now())
	if err != nil {
		tb.Fatal(err)
	}
	return p
}

// The pass at realistic sizes, cold (the claim snapshots re-read each time):
// the best of a few runs against a budget with headroom for a slow CI
// runner; the benchmark has the numbers.
func TestOwnerAnalytics1114_PassAtRealisticSizes(t *testing.T) {
	if testing.Short() {
		t.Skip("perf")
	}
	srv, _ := newOwnersBench1114(t)
	p := warmOwnersBench1114(t, srv)
	if p.base.Totals.Links != bench1114Links || p.base.Totals.LinkedNodes != bench1114Nodes || p.base.OwnersPerNode.ThreeToFive != bench1114Nodes ||
		p.base.Totals.Owners != 4000 || len(p.base.Coverage.Layers) != 3 || p.base.Completeness.OwnedNodes != bench1114Nodes {
		t.Fatalf("fixture %+v %+v %+v", p.base.Totals, p.base.OwnersPerNode, p.base.Completeness)
	}
	shown := 0
	for _, r := range p.byNode {
		if strings.HasPrefix(r.Name, "Account ") {
			shown++
		}
	}
	if shown == 0 || shown == len(p.byNode) {
		t.Fatalf("fixture: %d of %d owners by display name, want some", shown, len(p.byNode))
	}
	// The best of a few cold passes. The pass is mostly SQLite (modernc,
	// pure Go), which -race instruments: measured ≈ 46 ms plain and
	// ≈ 1.4 s under -race (≈ 30×, more than the DAGI pass's 12×), so the
	// budgets are set apart (raceBuild, as the other perf tests).
	budget, runs := 250*time.Millisecond, 5
	if raceBuild {
		budget, runs = 5*time.Second, 2
	}
	var best time.Duration
	for i := 0; i < runs; i++ {
		srv.antennaClaims().invalidateOwners()
		t0 := time.Now()
		if _, err := srv.buildOwnerAnalytics(context.Background(), time.Now()); err != nil {
			t.Fatal(err)
		}
		if d := time.Since(t0); best == 0 || d < best {
			best = d
		}
	}
	t.Logf("owners pass, cold claim snapshots, %d nodes / %d links / %d claims: best %v (race %v, budget %v)",
		bench1114Nodes, bench1114Links, bench1114Claims, best, raceBuild, budget)
	if best > budget {
		t.Fatalf("the pass took %v, budget %v", best, budget)
	}
}

func BenchmarkOwnerAnalytics1114_PassCold(b *testing.B) {
	srv, _ := newOwnersBench1114(b)
	warmOwnersBench1114(b, srv)
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		srv.antennaClaims().invalidateOwners()
		if _, err := srv.buildOwnerAnalytics(context.Background(), time.Now()); err != nil {
			b.Fatal(err)
		}
	}
}

func BenchmarkOwnerAnalytics1114_PassWarmSnapshots(b *testing.B) {
	srv, _ := newOwnersBench1114(b)
	warmOwnersBench1114(b, srv)
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		if _, err := srv.buildOwnerAnalytics(context.Background(), time.Now()); err != nil {
			b.Fatal(err)
		}
	}
}

// A request served from the cached pass: a page of 50 owners, encoded.
func BenchmarkOwnerAnalytics1114_CachedServe(b *testing.B) {
	srv, router := newOwnersBench1114(b)
	warmOwnersBench1114(b, srv)
	req := httptest.NewRequest("GET", "/api/analytics/owners?offset=500", nil)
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
