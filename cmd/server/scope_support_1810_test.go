package main

import (
	"context"
	"database/sql"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/meshcore-analyzer/regions"
)

// sampleScopeSupport supplies independent declarations for fixtures that
// test another property (ordering, visibility, relay identity, etc.). No
// tested packet, node, statistic or table is changed for those assertions.
func sampleScopeSupport(t testing.TB, db *DB, names ...string) *DB {
	t.Helper()
	conn, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	conn.SetMaxOpenConns(1)
	if _, err := conn.Exec(`CREATE TABLE nodes(configured_scope TEXT)`); err != nil {
		t.Fatal(err)
	}
	if _, err := conn.Exec(`INSERT INTO nodes VALUES (?)`, strings.Join(names, ",")); err != nil {
		t.Fatal(err)
	}
	set, err := regions.ReadScopeSupport(context.Background(), conn, time.Now(), regions.SupportOptions{HasConfiguredScope: true})
	if err != nil {
		t.Fatal(err)
	}
	if db == nil {
		db = &DB{}
	}
	db.scopeSupport.Publish(set, time.Now().Add(time.Hour))
	return db
}

func TestScopeSupport1810_StatsCountTransmissionsAndDeclarations(t *testing.T) {
	conn, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { conn.Close() })
	conn.SetMaxOpenConns(1)
	db := &DB{conn: conn}
	db.hasScopeNameFlag.forceTrue()
	db.hasConfiguredScopeFlag.forceTrue()
	exec := func(statement string, args ...any) {
		t.Helper()
		if _, err := conn.Exec(statement, args...); err != nil {
			t.Fatal(err)
		}
	}
	exec(`CREATE TABLE transmissions(id INTEGER PRIMARY KEY, first_seen TEXT, route_type INTEGER, scope_name TEXT, payload_type INTEGER, channel_hash TEXT DEFAULT '#test')`)
	exec(`CREATE TABLE observations(transmission_id INTEGER)`)
	exec(`CREATE TABLE nodes(configured_scope TEXT, default_scope TEXT)`)
	stamp := time.Now().UTC().Format(time.RFC3339)
	exec(`INSERT INTO transmissions(id,first_seen,route_type,scope_name,payload_type) VALUES (1, ?, 0, '#lonely', 5), (2, ?, 0, '#corroborated', 5), (3, ?, 3, '#corroborated', 5), (4, ?, 0, '#corroborated', 4), (5, ?, 0, '#declared', 5), (6, ?, 0, '', 5), (7, ?, 0, NULL, 5)`, stamp, stamp, stamp, stamp, stamp, stamp, stamp)
	exec(`INSERT INTO observations VALUES (1), (1), (1), (1)`)
	exec(`INSERT INTO nodes VALUES ('*, #declared, #another', '#lonely'), (NULL, '#lonely')`)
	stats, err := db.GetScopeStats("24h")
	if err != nil {
		t.Fatal(err)
	}
	if got := stats.Summary; got.Scoped != 6 || got.UnknownScope != 2 || got.Unscoped != 1 {
		t.Errorf("unexpected summary: %+v", got)
	}
	if got := stats.ByRegion; len(got) != 2 || got[0].Name != "#corroborated" || got[0].Count != 3 || got[1].Name != "#declared" || got[1].Count != 1 {
		t.Errorf("unexpected supported regions: %+v", got)
	}
	if got := stats.HourlyActivityByRegion; len(got) != 2 || got[0].Region != "#corroborated" || got[1].Region != "#declared" {
		t.Errorf("unsupported region leaked in hourly activity: %+v", got)
	}
	chat, err := db.GetChannelMessageScopeStats("24h")
	if err != nil || chat.TotalMessages != 6 || chat.Scoped != 5 || chat.UnknownScope != 2 || chat.Unscoped != 1 {
		t.Errorf("channel counts: %+v, %v", chat, err)
	}
	adoption, err := db.GetChannelScopeAdoption("24h")
	if err != nil || len(adoption) != 1 || adoption[0].Scoped != 3 || adoption[0].UnknownScope != 2 || strings.Join(adoption[0].Regions, ",") != "#corroborated,#declared" {
		t.Errorf("channel adoption: %+v, %v", adoption, err)
	}
}

func TestScopeSupport1810_NodeAndShareShowTheSameRetainedLabels(t *testing.T) {
	e := newNodeShareEnv(t, true, nil)
	e.addScopeColumns(t)
	db := e.srv.db
	for _, query := range []string{`ALTER TABLE transmissions ADD COLUMN scope_name TEXT`, `ALTER TABLE nodes ADD COLUMN configured_scope TEXT`, `ALTER TABLE nodes ADD COLUMN configured_scope_at TEXT`} {
		if _, err := db.conn.Exec(query); err != nil {
			t.Fatal(err)
		}
	}
	db.detectSchema()
	stamp := time.Now().UTC().Format(time.RFC3339)
	add := func(hash, name string) {
		t.Helper()
		if _, err := db.conn.Exec(`INSERT INTO transmissions(hash,first_seen,raw_hex,route_type,payload_type,scope_name) VALUES(?,?,'00',0,4,?)`, hash, stamp, name); err != nil {
			t.Fatal(err)
		}
	}
	add("1810000000000001", "#one")
	add("1810000000000002", "#declared")
	if _, err := db.conn.Exec(`UPDATE nodes SET configured_scope='#declared' WHERE public_key = ?`, nsRoom); err != nil {
		t.Fatal(err)
	}
	e.setScope(t, nsRepeater, "#one", nil)
	pt, rt := 5, routeTypeFlood
	e.srv.store.byPathHop[nsRepeater] = []*StoreTx{{ID: 18101, RouteType: &rt, PayloadType: &pt, ScopeName: "#one", FirstSeen: stamp, PathJSON: `["` + nsRepeater + `"]`}, {ID: 18102, RouteType: &rt, PayloadType: &pt, ScopeName: "#declared", FirstSeen: stamp, PathJSON: `["` + nsRepeater + `"]`}}
	check := func(wantOwn, wantRelay string) {
		t.Helper()
		recomputeRepeaterEnrichmentSafe(e.srv.store, 24)
		in := e.input(t, nsRepeater)
		own := ""
		if in.OwnScope != nil {
			own = *in.OwnScope
		}
		if own != wantOwn || strings.Join(in.TransportedScopes, ",") != wantRelay {
			t.Errorf("share: own=%q relayed=%v, want %q/%q", own, in.TransportedScopes, wantOwn, wantRelay)
		}
		rr := e.get("/api/nodes/" + nsRepeater)
		if rr.Code != 200 || strings.Contains(rr.Body.String(), `"#one"`) != strings.Contains(wantOwn+wantRelay, "#one") || !strings.Contains(rr.Body.String(), `"#declared"`) {
			t.Errorf("node response: %d %s", rr.Code, rr.Body.String())
		}
	}
	check("", "#declared")
	e.setScope(t, nsRepeater, "#one", stamp)
	check("#one", "#declared") // confirmation protects own scope, not relays
	e.setScope(t, nsRepeater, "#one", nil)
	add("1810000000000003", "#one")
	db.scopeSupport.Publish(nil, time.Time{}) // measure a fresh snapshot with exactly two
	check("", "#declared")
	add("1810000000000004", "#one")
	check("", "#declared")                    // a cache hit must not scan per node
	db.scopeSupport.Publish(nil, time.Time{}) // the third transmission counts on refresh
	check("#one", "#declared,#one")
	var stored string
	if err := db.conn.QueryRow(`SELECT scope_name FROM transmissions WHERE hash='1810000000000001'`).Scan(&stored); err != nil || stored != "#one" {
		t.Fatalf("original stored label changed: %q, %v", stored, err)
	}
}

func TestScopeSupport1810_AuditLeavesSingletonUnknown(t *testing.T) {
	s, node, packet := auditFixture(t)
	now := time.Now().UTC()
	node(scopeContractMultiPK, "relay", "#declared", now.Format(time.RFC3339))
	one, declared := "#once", "#declared"
	packet(1, 0, &one, `["e1"]`, "0001020304", now)
	packet(2, 0, &declared, `["e1"]`, "0001020304", now)
	resp, err := s.buildScopeAudit("24h", now)
	if err != nil || len(resp.Rows) != 1 {
		t.Fatalf("scope audit = %+v, %v", resp, err)
	}
	row := resp.Rows[0]
	if row.UnknownScopeObserved != 1 || len(row.ObservedScopes) != 1 || row.ObservedScopes[0].Name != "declared" || len(row.UndeclaredObserved) != 0 {
		t.Errorf("scope audit = %+v", row)
	}
	w := httptest.NewRecorder()
	s.handleScopeStats(w, httptest.NewRequest("GET", "/api/scope-stats?window=24h", nil))
	if w.Code != 200 || strings.Contains(w.Body.String(), `"#once"`) || !strings.Contains(w.Body.String(), `"#declared"`) {
		t.Errorf("scope statistics = %d %s", w.Code, w.Body.String())
	}
}

func TestScopeSupport1810_RetentionUsesChannelException(t *testing.T) {
	conn, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	conn.SetMaxOpenConns(1)
	now := time.Date(2026, 12, 24, 21, 0, 0, 0, time.UTC)
	exec := func(query string, args ...any) {
		t.Helper()
		if _, err := conn.Exec(query, args...); err != nil {
			t.Fatal(err)
		}
	}
	exec(`CREATE TABLE transmissions(first_seen TEXT, scope_name TEXT, payload_type INTEGER)`)
	for _, label := range []struct {
		name    string
		pt, age int
	}{{"#boundary", 4, 7}, {"#expired", 4, 8}, {"#long-chat", 5, 14}, {"#expired-chat", 5, 15}} {
		at := now.AddDate(0, 0, -label.age).Format(time.RFC3339)
		for i := 0; i < 3; i++ {
			exec(`INSERT INTO transmissions VALUES(?,?,?)`, at, label.name, label.pt)
		}
	}
	opts := regions.SupportOptions{HasScopeName: true, PacketDays: 7, ChannelDays: 14}
	set, err := regions.ReadScopeSupport(context.Background(), conn, now, opts)
	if err != nil || !set.Has("#boundary") || set.Has("#expired") || !set.Has("#long-chat") || set.Has("#expired-chat") {
		t.Fatalf("retention mismatch: %+v, %v", set, err)
	}
	opts.PacketDays = 0
	set, err = regions.ReadScopeSupport(context.Background(), conn, now, opts)
	if err != nil || !set.Has("#expired") || !set.Has("#expired-chat") {
		t.Fatalf("retention disabled: %+v, %v", set, err)
	}
}

func TestScopeSupport1810_BackgroundStartupReadDoesNotWaitForSQL(t *testing.T) {
	// No SQL connection is available here: a lazy refresh would panic.
	// A prewarmed server is allowed to be temporarily unnamed, not delayed.
	db := &DB{scopeSupportBackground: true}
	db.hasScopeNameFlag.forceTrue()
	if got := db.scopeSupportSnapshot(context.Background()); got != nil {
		t.Fatal("startup reported inferred support before a refresh")
	}
}

func TestScopeSupport1810_RefreshFailureAndRecovery(t *testing.T) {
	conn, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	conn.SetMaxOpenConns(1)
	db := &DB{conn: conn, scopeSupportBackground: true}
	db.hasConfiguredScopeFlag.forceTrue()
	exec := func(statement string) {
		t.Helper()
		if _, err := conn.Exec(statement); err != nil {
			t.Fatal(err)
		}
	}
	ctx := context.Background()
	if got := db.refreshScopeSupport(ctx, regions.ScopeSupportStartupTimeout); got != nil {
		t.Errorf("failed cold refresh returned evidence: %v", got)
	}
	if got, current := db.scopeSupport.Current(time.Now()); current || got != nil {
		t.Errorf("failed cold refresh published a snapshot: %v, %v", got, current)
	}
	exec(`CREATE TABLE nodes(configured_scope TEXT); INSERT INTO nodes VALUES ('#declared')`)
	started := time.Now()
	good := db.refreshScopeSupport(ctx, regions.ScopeSupportReadTimeout)
	finished := time.Now()
	if !good.Has("#declared") || db.scopeSupportSnapshot(ctx) != good {
		t.Fatal("successful retry did not publish the configured scope")
	}
	if _, current := db.scopeSupport.Current(started.Add(29 * time.Minute)); !current {
		t.Error("the last good snapshot must last for 30 minutes")
	}
	if _, current := db.scopeSupport.Current(finished.Add(30 * time.Minute)); current {
		t.Error("the last good snapshot must not outlive 30 minutes")
	}
	expires := time.Now().Add(10 * time.Minute)
	db.scopeSupport.Publish(good, expires)
	exec(`DROP TABLE nodes`)
	if got := db.refreshScopeSupport(ctx, regions.ScopeSupportReadTimeout); got != good || db.scopeSupportSnapshot(ctx) != good {
		t.Errorf("failed refresh lost the last good snapshot: %v", got)
	}
	if got, current := db.scopeSupport.Current(expires); current || got != nil {
		t.Errorf("failed refresh renewed the original expiry: %v, %v", got, current)
	}
	db.scopeSupport.Publish(good, time.Now().Add(-time.Minute))
	if got := db.refreshScopeSupport(ctx, regions.ScopeSupportReadTimeout); got != nil || db.scopeSupportSnapshot(ctx) != nil {
		t.Errorf("failed refresh returned expired evidence: %v", got)
	}
}

func BenchmarkScopeSupport1810_300K(b *testing.B) {
	for _, sparse := range []bool{true, false} {
		name := "all-named"
		if sparse {
			name = "10pct-named"
		}
		b.Run(name, func(b *testing.B) {
			path := filepath.Join(b.TempDir(), "scope-evidence.db")
			conn, err := sql.Open("sqlite", path)
			if err != nil {
				b.Fatal(err)
			}
			conn.SetMaxOpenConns(1)
			for _, q := range []string{
				`CREATE TABLE transmissions(id INTEGER PRIMARY KEY, first_seen TEXT, scope_name TEXT, payload_type INTEGER)`,
				`CREATE INDEX idx_tx_scope_name ON transmissions(scope_name) WHERE scope_name IS NOT NULL`,
				`CREATE TABLE nodes(configured_scope TEXT)`,
				`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i < 2000) INSERT INTO nodes SELECT '#configured,#other' FROM n`,
			} {
				if _, err := conn.Exec(q); err != nil {
					b.Fatal(err)
				}
			}
			if _, err := conn.Exec(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i < 300000)
				INSERT INTO transmissions SELECT i, CASE WHEN (i % 7)=0 THEN '2026-11-15T00:00:00Z' ELSE '2026-12-20T00:00:00Z' END,
				CASE WHEN ? AND i % 10 <> 0 THEN NULL ELSE printf('#scope%04d', i % 1200) END, CASE WHEN (i % 3)=0 THEN 5 ELSE 4 END FROM n`, sparse); err != nil {
				b.Fatal(err)
			}
			if err := conn.Close(); err != nil {
				b.Fatal(err)
			}
			now := time.Date(2026, 12, 24, 21, 0, 0, 0, time.UTC)
			opts := regions.SupportOptions{HasScopeName: true, HasConfiguredScope: true, PacketDays: 30, ChannelDays: 45}
			for _, caseName := range []string{"cold-connection", "warm-connection"} {
				b.Run(caseName, func(b *testing.B) {
					conn, err := sql.Open("sqlite", "file:"+path+"?mode=ro")
					if err != nil {
						b.Fatal(err)
					}
					defer conn.Close()
					conn.SetMaxOpenConns(1)
					if caseName == "cold-connection" {
						conn.SetMaxIdleConns(0) // SQLite's page cache is recreated; OS cache stays untouched.
					} else if err := conn.Ping(); err != nil {
						b.Fatal(err)
					}
					b.ReportAllocs()
					b.ResetTimer()
					for i := 0; i < b.N; i++ {
						set, err := regions.ReadScopeSupport(context.Background(), conn, now, opts)
						if err != nil || !set.Has("#scope0030") || !set.Has("#configured") {
							b.Fatalf("support: %+v, %v", set, err)
						}
					}
				})
			}
		})
	}
}
