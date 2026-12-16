package main

// #1038 M1 — GET /api/analytics/growth (network_growth.go): the response
// shape, the scope, role and range filters, the missing table, the
// first-heard series over both node tables with hidden identities left
// out, and the cache.

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/mux"
	"github.com/meshcore-analyzer/dbschema"
)

const growthPath1038 = "/api/analytics/growth"

type growth1038 struct {
	t      *testing.T
	srv    *Server
	router *mux.Router
}

// newGrowth1038 is a server on setupTestDB plus inactive_nodes, at a fixed
// clock (2026-12-15T12:00Z), with the given config.
func newGrowth1038(t *testing.T, cfg *Config) *growth1038 {
	t.Helper()
	old := growthNow
	growthNow = func() time.Time { return time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC) }
	t.Cleanup(func() { growthNow = old })
	db := setupTestDB(t)
	t.Cleanup(func() { db.Close() })
	mustExec(t, db, `CREATE TABLE inactive_nodes (public_key TEXT PRIMARY KEY, name TEXT, role TEXT, lat REAL, lon REAL,
		last_seen TEXT, first_seen TEXT, advert_count INTEGER DEFAULT 0, foreign_advert INTEGER DEFAULT 0)`)
	if cfg == nil {
		cfg = &Config{}
	}
	g := &growth1038{t: t, srv: &Server{db: db, cfg: cfg}, router: mux.NewRouter()}
	g.router.HandleFunc(growthPath1038, g.srv.handleAnalyticsGrowth).Methods("GET")
	return g
}

func (g *growth1038) get(query string) (*httptest.ResponseRecorder, GrowthResponse) {
	g.t.Helper()
	w := httptest.NewRecorder()
	g.router.ServeHTTP(w, httptest.NewRequest("GET", growthPath1038+query, nil))
	var resp GrowthResponse
	if w.Code == http.StatusOK {
		if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil {
			g.t.Fatal(err)
		}
	}
	return w, resp
}

func (g *growth1038) ok(query string) GrowthResponse {
	g.t.Helper()
	w, resp := g.get(query)
	if w.Code != http.StatusOK {
		g.t.Fatalf("%s: %d %s", query, w.Code, w.Body)
	}
	return resp
}

// snapshot writes the tables as the ingestor does and a day marker per day.
func (g *growth1038) snapshot(days map[string]bool, rows ...string) {
	g.t.Helper()
	if err := dbschema.EnsureNetworkDaily(g.srv.db.conn); err != nil {
		g.t.Fatal(err)
	}
	for day, backfilled := range days {
		mustExec(g.t, g.srv.db, `INSERT OR REPLACE INTO network_daily_days (day, taken_at, backfilled) VALUES (?, ?, ?)`, day, time.Now().UnixNano(), backfilled)
	}
	for _, r := range rows { // "day kind id role foreign active new"
		f := strings.Fields(strings.ReplaceAll(r, "  ", " - "))
		id := f[2]
		if id == "-" {
			id = ""
		}
		mustExec(g.t, g.srv.db, `INSERT INTO network_daily (day, scope_kind, scope_id, role, is_foreign, active, new_heard) VALUES (?, ?, ?, ?, ?, ?, ?)`,
			f[0], f[1], id, f[3], f[4], f[5], f[6])
	}
}

func (g *growth1038) node(table, pk, name, role string, lat, lon float64, firstSeen string, foreign bool) {
	g.t.Helper()
	mustExec(g.t, g.srv.db, `INSERT INTO `+table+` (public_key, name, role, lat, lon, first_seen, foreign_advert) VALUES (?, ?, ?, ?, ?, ?, ?)`,
		pk, name, role, lat, lon, firstSeen, foreign)
}

// dayRoles renders days as "day[b]: role a/af/n/nf ..." for comparison.
func dayRoles(days []GrowthDay) string {
	var b strings.Builder
	for _, d := range days {
		mark := ""
		if d.Backfilled {
			mark = "b"
		}
		fmt.Fprintf(&b, "%s%s:", d.Day, mark)
		for _, r := range d.Roles {
			fmt.Fprintf(&b, " %s %d/%d/%d/%d", r.Role, r.Active, r.ActiveForeign, r.NewHeard, r.NewHeardForeign)
		}
		b.WriteString("\n")
	}
	return b.String()
}

// monthRoles renders the first-heard series as "month: role d/f ...".
func monthRoles(months []GrowthMonth) string {
	var b strings.Builder
	for _, m := range months {
		fmt.Fprintf(&b, "%s:", m.Month)
		for _, r := range m.Roles {
			fmt.Fprintf(&b, " %s %d/%d", r.Role, r.Domestic, r.Foreign)
		}
		b.WriteString("\n")
	}
	return b.String()
}

// The days series: only snapshotted days of the range, every role listed
// (zero without a row), domestic and foreign apart, per scope and role.
func TestGrowthDaysShapeAndFilters1038(t *testing.T) {
	g := newGrowth1038(t, nil)
	g.snapshot(map[string]bool{"2026-12-12": true, "2026-12-14": false},
		"2026-12-12 all  repeater 0 10 1",
		"2026-12-12 all  repeater 1 2 0",
		"2026-12-14 all  repeater 0 11 2",
		"2026-12-14 all  companion 0 5 5",
		"2026-12-14 all  observer 0 3 0",
		"2026-12-14 region 1081 repeater 0 4 1",
		"2026-12-14 area 0851 repeater 1 2 2",
		"2026-12-13 all  repeater 0 99 99", // no day marker: not a snapshot
	)

	all := g.ok("")
	if all.Scope != "all" || all.From != "2026-09-16" || all.To != "2026-12-14" || !all.Available || all.LastSnapshot != "2026-12-14" {
		t.Fatalf("header %+v", all)
	}
	if got, want := dayRoles(all.Days), "2026-12-12b: repeater 10/2/1/0 companion 0/0/0/0 room 0/0/0/0 sensor 0/0/0/0 observer 0/0/0/0\n"+
		"2026-12-14: repeater 11/0/2/0 companion 5/0/5/0 room 0/0/0/0 sensor 0/0/0/0 observer 3/0/0/0\n"; got != want {
		t.Fatalf("days:\n%s\nwant:\n%s", got, want)
	}

	for _, c := range []struct{ query, want string }{
		{"?scope=region:1081&role=repeater", "2026-12-12b: repeater 0/0/0/0\n2026-12-14: repeater 4/0/1/0\n"},
		{"?scope=area:0851&role=repeater", "2026-12-12b: repeater 0/0/0/0\n2026-12-14: repeater 0/2/0/2\n"},
		{"?role=companion&from=2026-12-13&to=2026-12-14", "2026-12-14: companion 5/0/5/0\n"},
		{"?from=2026-12-01&to=2026-12-11", ""},
	} {
		resp := g.ok(c.query)
		if got := dayRoles(resp.Days); got != c.want {
			t.Errorf("%s:\n%s\nwant:\n%s", c.query, got, c.want)
		}
		if resp.Days == nil || resp.FirstHeardByMonth == nil {
			t.Errorf("%s: nil list in %+v", c.query, resp)
		}
	}
	if r := g.ok("?scope=region:1081&role=room"); r.Scope != "region:1081" || r.Role != "room" {
		t.Errorf("echo %+v", r)
	}
}

func TestGrowthBadRequests1038(t *testing.T) {
	g := newGrowth1038(t, nil)
	for _, q := range []string{
		"?scope=nowhere", "?scope=region:", "?scope=region:9999", "?scope=area:1081", "?scope=kommune:0851",
		"?role=gateway", "?from=2026-13-01", "?to=yesterday", "?from=2026-12-14&to=2026-12-01",
		"?from=2024-01-01&to=2026-01-01",
	} {
		if w, _ := g.get(q); w.Code != http.StatusBadRequest {
			t.Errorf("%s: %d, want 400", q, w.Code)
		}
	}
	if w, _ := g.get("?from=2024-01-02&to=2026-01-01"); w.Code != http.StatusOK { // 731 days
		t.Errorf("731 days: %d", w.Code)
	}
	off := false
	g2 := newGrowth1038(t, &Config{Dagi: &DagiConfig{Enabled: &off}})
	if w, _ := g2.get("?scope=area:0851"); w.Code != http.StatusBadRequest {
		t.Errorf("area scope with DAGI off: %d, want 400", w.Code)
	}
}

// firstHeardByMonth: the earliest first_seen of both node tables, by node
// role, domestic and foreign apart, without hidden identities, in the
// scope, every month from the first to now's.
func TestGrowthFirstHeardByMonth1038(t *testing.T) {
	g := newGrowth1038(t, &Config{NodeBlacklist: []string{"AA05"}, HiddenNamePrefixes: []string{"zz"}})
	const aalborgLat, aalborgLon, odenseLat, odenseLon = 57.048, 9.919, 55.396, 10.388
	g.node("nodes", "aa01", "R1", "repeater", aalborgLat, aalborgLon, "2026-09-03T10:00:00Z", false)
	g.node("nodes", "aa02", "R2", "repeater", odenseLat, odenseLon, "2026-11-30 23:59:59", false)
	g.node("nodes", "aa03", "Returned", "companion", aalborgLat, aalborgLon, "2026-12-14T08:00:00Z", false)
	g.node("inactive_nodes", "aa03", "Returned", "companion", aalborgLat, aalborgLon, "2026-10-01T08:00:00Z", false)
	g.node("inactive_nodes", "aa04", "Gone", "room_server", aalborgLat, aalborgLon, "2026-11-02T08:00:00Z", true)
	g.node("nodes", "aa05", "Blacklisted", "repeater", aalborgLat, aalborgLon, "2026-11-02T08:00:00Z", false)
	g.node("nodes", "aa06", "zzHidden", "repeater", aalborgLat, aalborgLon, "2026-11-02T08:00:00Z", false)
	g.node("nodes", "aa07", "Abroad", "sensor", 53.551, 9.994, "2026-12-01T00:00:00Z", true)
	g.node("nodes", "aa08", "NoRole", "", aalborgLat, aalborgLon, "2026-11-02T08:00:00Z", false)
	g.node("nodes", "aa09", "NoPos", "repeater", 0, 0, "2026-12-02T08:00:00Z", false)

	resp := g.ok("")
	if resp.Available || len(resp.Days) != 0 || resp.LastSnapshot != "" {
		t.Fatalf("no snapshot tables: %+v", resp)
	}
	if got, want := monthRoles(resp.FirstHeardByMonth), ""+
		"2026-09: repeater 1/0 companion 0/0 room 0/0 sensor 0/0\n"+
		"2026-10: repeater 0/0 companion 1/0 room 0/0 sensor 0/0\n"+
		"2026-11: repeater 1/0 companion 0/0 room 1/0 sensor 0/0\n"+
		"2026-12: repeater 1/0 companion 0/0 room 0/0 sensor 0/1\n"; got != want {
		t.Fatalf("all:\n%s\nwant:\n%s", got, want)
	}
	for _, c := range []struct{ query, want string }{
		{"?scope=area:0851", "2026-09: repeater 1/0 companion 0/0 room 0/0 sensor 0/0\n" +
			"2026-10: repeater 0/0 companion 1/0 room 0/0 sensor 0/0\n" +
			"2026-11: repeater 0/0 companion 0/0 room 1/0 sensor 0/0\n" +
			"2026-12: repeater 0/0 companion 0/0 room 0/0 sensor 0/0\n"},
		{"?scope=region:1083&role=repeater", "2026-11: repeater 1/0\n2026-12: repeater 0/0\n"},
		{"?role=observer", ""},
	} {
		if got := monthRoles(g.ok(c.query).FirstHeardByMonth); got != c.want {
			t.Errorf("%s:\n%s\nwant:\n%s", c.query, got, c.want)
		}
	}
}

// A server started before the ingestor created the tables answers
// available: false on a read-only connection, then sees them on the next
// request without a restart; a new snapshot day replaces the cached answer.
func TestGrowthTableAppearsAndCache1038(t *testing.T) {
	path := filepath.Join(t.TempDir(), "growth.db")
	rw, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatal(err)
	}
	defer rw.Close()
	if _, err := rw.Exec(`CREATE TABLE nodes (public_key TEXT PRIMARY KEY, name TEXT, role TEXT, lat REAL, lon REAL, first_seen TEXT, foreign_advert INTEGER DEFAULT 0)`); err != nil {
		t.Fatal(err)
	}
	ro, err := sql.Open("sqlite", "file:"+path+"?mode=ro")
	if err != nil {
		t.Fatal(err)
	}
	defer ro.Close()
	old := growthNow
	growthNow = func() time.Time { return time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC) }
	defer func() { growthNow = old }()
	g := &growth1038{t: t, srv: &Server{db: &DB{conn: ro}, cfg: &Config{}}, router: mux.NewRouter()}
	g.router.HandleFunc(growthPath1038, g.srv.handleAnalyticsGrowth).Methods("GET")

	if r := g.ok(""); r.Available || len(r.Days) != 0 {
		t.Fatalf("before the ingestor: %+v", r)
	}
	if err := dbschema.EnsureNetworkDaily(rw); err != nil {
		t.Fatal(err)
	}
	if _, err := rw.Exec(`INSERT INTO network_daily_days (day, taken_at) VALUES ('2026-12-13', 1)`); err != nil {
		t.Fatal(err)
	}
	if _, err := rw.Exec(`INSERT INTO network_daily (day, scope_kind, scope_id, role, is_foreign, active) VALUES ('2026-12-13', 'all', '', 'repeater', 0, 7)`); err != nil {
		t.Fatal(err)
	}
	first := g.ok("?role=repeater")
	if !first.Available || dayRoles(first.Days) != "2026-12-13: repeater 7/0/0/0\n" {
		t.Fatalf("after the ingestor: %+v", first)
	}

	// Cached: a row written without a new day marker is not seen …
	if _, err := rw.Exec(`UPDATE network_daily SET active = 8`); err != nil {
		t.Fatal(err)
	}
	if r := g.ok("?role=repeater"); dayRoles(r.Days) != "2026-12-13: repeater 7/0/0/0\n" {
		t.Fatalf("not served from the cache: %s", dayRoles(r.Days))
	}
	// … until the next snapshot.
	if _, err := rw.Exec(`INSERT INTO network_daily_days (day, taken_at) VALUES ('2026-12-14', 2)`); err != nil {
		t.Fatal(err)
	}
	if r := g.ok("?role=repeater"); dayRoles(r.Days) != "2026-12-13: repeater 8/0/0/0\n2026-12-14: repeater 0/0/0/0\n" || r.LastSnapshot != "2026-12-14" {
		t.Fatalf("after the next snapshot: %s (last %s)", dayRoles(r.Days), r.LastSnapshot)
	}
	if n := len(g.srv.growth.responses); n != 1 {
		t.Fatalf("%d cached responses, want 1 after the generation moved", n)
	}
}

// The cache stays bounded however many distinct queries arrive.
func TestGrowthCacheBounded1038(t *testing.T) {
	g := newGrowth1038(t, nil)
	g.snapshot(map[string]bool{"2026-12-14": false})
	for i := 0; i < growthCacheMaxEntries+50; i++ {
		day := time.Date(2026, 12, 14, 0, 0, 0, 0, time.UTC).AddDate(0, 0, -i).Format("2006-01-02")
		g.ok("?from=" + day + "&to=2026-12-14")
	}
	if n := len(g.srv.growth.responses); n > growthCacheMaxEntries {
		t.Fatalf("%d cached responses, bound %d", n, growthCacheMaxEntries)
	}
}

// #1038 F2: a visibility change drops the cached answer. Hiding a node by
// the node blacklist, by a hidden name prefix, or by a DB rename the
// hidden-key snapshot picks up (hiddenKeyEpoch, config unchanged) must
// take it out of firstHeardByMonth on the next request, not at the next
// snapshot up to a day later.
func TestGrowthVisibilityChangeDropsCache1038(t *testing.T) {
	g := newGrowth1038(t, &Config{HiddenNamePrefixes: []string{"zz"}})
	g.srv.store = &PacketStore{}
	g.srv.store.hiddenSnap.Store(&hiddenIdentitySnapshot{keyEpoch: 1})
	g.snapshot(map[string]bool{"2026-12-14": false})
	for _, pk := range []string{"bb01", "bb02", "bb03", "bb04"} {
		g.node("nodes", pk, "Node "+pk, "repeater", 57.048, 9.919, "2026-12-01T00:00:00Z", false)
	}
	repeaters := func(step string, want int) {
		t.Helper()
		got := g.ok("?role=repeater").FirstHeardByMonth
		if len(got) != 1 || got[0].Roles[0].Domestic != want {
			t.Fatalf("%s: %s, want %d repeaters in 2026-12", step, monthRoles(got), want)
		}
	}
	repeaters("before", 4)

	g.srv.cfg.SetNodeBlacklist([]string{"BB01"})
	repeaters("after the node blacklist", 3)

	g.srv.cfg.SetHiddenNamePrefixes([]string{"zz", "Node bb02"})
	repeaters("after a new hidden prefix", 2)

	// A rename in the database: the config is unchanged, only the
	// hidden-identity snapshot's key epoch moves.
	mustExec(t, g.srv.db, `UPDATE nodes SET name = 'zzGone' WHERE public_key = 'bb03'`)
	repeaters("after the rename, before the epoch moves (cached)", 2)
	g.srv.store.hiddenSnap.Store(&hiddenIdentitySnapshot{keyEpoch: 2})
	repeaters("after the hidden-key epoch", 1)
}

// #1038 F8: concurrent cold requests of one generation build the
// first-heard table once.
func TestGrowthColdRequestsShareOneBuild1038(t *testing.T) {
	g := newGrowth1038(t, nil)
	g.snapshot(map[string]bool{"2026-12-14": false})
	g.node("nodes", "cc01", "R", "repeater", 57.048, 9.919, "2026-12-01T00:00:00Z", false)
	var builds atomic.Int32
	release := make(chan struct{})
	growthBuildHook = func() {
		builds.Add(1)
		<-release
	}
	t.Cleanup(func() { growthBuildHook = nil })

	const callers = 8
	var wg sync.WaitGroup
	errs := make(chan error, callers)
	for i := 0; i < callers; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			req := growthRequest{kind: "all", from: "2026-12-01", to: fmt.Sprintf("2026-12-%02d", 2+i)}
			if _, err := g.srv.computeGrowth(context.Background(), req, growthNow()); err != nil {
				errs <- err
			}
		}(i)
	}
	// Hold the first build while the others reach it.
	deadline := time.Now().Add(2 * time.Second)
	for builds.Load() == 0 && time.Now().Before(deadline) {
		time.Sleep(time.Millisecond)
	}
	time.Sleep(300 * time.Millisecond)
	close(release)
	wg.Wait()
	close(errs)
	for err := range errs {
		t.Fatal(err)
	}
	if n := builds.Load(); n != 1 {
		t.Fatalf("%d first-heard builds for %d cold requests of one generation, want 1", n, callers)
	}
}

// #1038 N4: the build is shared per generation. A cold request of a newer
// generation (a blacklist change) while an older build is in flight starts
// its own build; with one key for every generation it would join the older
// build and cache its table under the newer generation.
func TestGrowthNewerGenDoesNotJoinOlderBuild1038(t *testing.T) {
	g := newGrowth1038(t, &Config{})
	g.snapshot(map[string]bool{"2026-12-14": false})
	g.node("nodes", "bb01", "A", "repeater", 57.048, 9.919, "2026-12-01T00:00:00Z", false)
	var builds atomic.Int32
	started, release := make(chan struct{}), make(chan struct{})
	growthBuildHook = func() {
		if builds.Add(1) == 1 {
			close(started)
			<-release
		}
	}
	t.Cleanup(func() { growthBuildHook = nil })
	req := growthRequest{kind: "all", from: "2026-12-01", to: "2026-12-14"}
	var wg sync.WaitGroup
	wg.Add(2)
	go func() { defer wg.Done(); g.srv.computeGrowth(context.Background(), req, growthNow()) }()
	<-started
	g.srv.cfg.SetNodeBlacklist([]string{"BB01"}) // a newer generation
	done := make(chan struct{})
	go func() { defer wg.Done(); g.srv.computeGrowth(context.Background(), req, growthNow()); close(done) }()
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		close(release)
		wg.Wait()
		t.Fatalf("the newer generation's request waited on the older build (%d builds)", builds.Load())
	}
	close(release)
	wg.Wait()
	if n := builds.Load(); n != 2 {
		t.Fatalf("%d builds, want 2", n)
	}
}

// #1038 F8: an answer computed under an older generation is served but
// does not replace a newer cache; a newer one does.
func TestGrowthOlderGenerationKeepsNewerCache1038(t *testing.T) {
	g := newGrowth1038(t, nil)
	g.snapshot(map[string]bool{"2026-12-14": false})
	live, _, err := g.srv.growthGeneration(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	newer := live
	newer.days++
	sentinel := &GrowthResponse{Scope: "sentinel"}
	c := &g.srv.growth
	c.gen, c.valid, c.responses = newer, true, map[string]*GrowthResponse{"x": sentinel}

	if r := g.ok(""); r.Scope != "all" {
		t.Fatalf("served %+v", r)
	}
	if c.gen != newer || c.responses["x"] != sentinel {
		t.Fatalf("an older generation's answer replaced the newer cache: gen %+v, %d responses", c.gen, len(c.responses))
	}

	older := live
	older.days--
	c.gen = older
	g.ok("")
	if c.gen != live || c.responses["x"] != nil {
		t.Fatalf("a newer generation did not replace the older cache: gen %+v", c.gen)
	}
}

func TestGrowthGenOlderThan1038(t *testing.T) {
	base := growthGen{available: true, days: 5, takenAt: 10, vis: visibilityGen{blacklist: 1, hiddenPrefixes: 1}, hidden: 3}
	for _, c := range []struct {
		name string
		mut  func(*growthGen)
		want bool
	}{
		{"same", func(*growthGen) {}, false},
		{"fewer days", func(g *growthGen) { g.days-- }, true},
		{"earlier taken_at", func(g *growthGen) { g.takenAt-- }, true},
		{"older blacklist", func(g *growthGen) { g.vis.blacklist-- }, true},
		{"older prefixes", func(g *growthGen) { g.vis.hiddenPrefixes-- }, true},
		{"older hidden epoch", func(g *growthGen) { g.hidden-- }, true},
		{"before the tables", func(g *growthGen) { *g = growthGen{vis: g.vis, hidden: g.hidden} }, true},
		{"one part ahead", func(g *growthGen) { g.days--; g.hidden++ }, false},
		{"newer", func(g *growthGen) { g.days++ }, false},
	} {
		g := base
		c.mut(&g)
		if got := g.olderThan(base); got != c.want {
			t.Errorf("%s: olderThan = %v, want %v", c.name, got, c.want)
		}
	}
	// #1038 N5: the tables appearing with no day yet is newer than an
	// answer from before them, though every counter is equal.
	before := growthGen{vis: base.vis, hidden: base.hidden}
	if after := (growthGen{available: true, vis: base.vis, hidden: base.hidden}); after.olderThan(before) {
		t.Error("available with 0 days is older than unavailable")
	}
}

// #1038: firstHeardByMonth's foreign split is where the node is (the rule
// of the snapshot and of the map time machine, #1339): in no Danish
// kommune and more than 0.5 km from one. The ingest flag is set the wrong
// way round on purpose and decides only for a node without a position; the
// split is uneven (5 domestic, 7 foreign), so the flag's would not match.
func TestGrowthFirstHeardForeignByPosition1038(t *testing.T) {
	g := newGrowth1038(t, nil)
	points := []struct {
		name     string
		lat, lon float64
		foreign  bool
	}{
		{"Copenhagen", 55.6761, 12.5683, false},
		{"Rønne, Bornholm", 55.1009, 14.7066, false},
		{"Christiansø", 55.3203, 15.1870, false},
		{"Padborg, at the German border", 54.8260, 9.3620, false},
		{"Øresund, 250 m off Kronborg", 56.0400, 12.6260, false},
		{"Øresund, 1 km off Kronborg", 56.0400, 12.6320, true},
		{"Helsingborg harbour", 56.0440, 12.6900, true},
		{"Malmö", 55.6050, 13.0038, true},
		{"Oslo", 59.9139, 10.7522, true},
		{"Flensburg", 54.7937, 9.4470, true},
		{"Stockholm", 59.3000, 18.0000, true},
		{"Sylt", 54.9000, 8.3200, true},
	}
	wantForeign := 0
	for i, p := range points {
		table := "nodes"
		if i%3 == 2 {
			table = "inactive_nodes"
		}
		g.node(table, fmt.Sprintf("dd%02d", i), p.name, "repeater", p.lat, p.lon, "2026-12-01T00:00:00Z", !p.foreign)
		if p.foreign {
			wantForeign++
		}
	}
	// No position: the flag decides.
	g.node("nodes", "ddf0", "NoPosFlagged", "companion", 0, 0, "2026-12-01T00:00:00Z", true)
	g.node("nodes", "ddf1", "NoPosPlain", "companion", 0, 0, "2026-12-01T00:00:00Z", false)

	want := fmt.Sprintf("2026-12: repeater %d/%d companion 1/1 room 0/0 sensor 0/0\n", len(points)-wantForeign, wantForeign)
	if got := monthRoles(g.ok("").FirstHeardByMonth); got != want {
		t.Fatalf("got\n%swant\n%s", got, want)
	}
	// One point at a time, so a miss names the place.
	idx, err := dagiDefault()
	if err != nil {
		t.Fatal(err)
	}
	for _, p := range points {
		if got, decided := idx.isForeign(p.lat, p.lon); !decided || got != p.foreign {
			t.Errorf("%s (%v, %v): foreign %v (decided %v), want %v", p.name, p.lat, p.lon, got, decided, p.foreign)
		}
	}
}

// #1038 N1: a node in both tables whose nodes row has no position (NULL,
// half NULL or a 0 coordinate, the map's rule) is placed and split by its
// inactive_nodes row's position, as the map's time machine (#1339) does;
// the flag decides only when neither row has one. The flags are set the
// wrong way round on purpose.
func TestGrowthReturningNodeTakesInactivePosition1038(t *testing.T) {
	g := newGrowth1038(t, nil)
	const cphLat, cphLon, malmoLat, malmoLon = 55.6761, 12.5683, 55.6050, 13.0038
	current := func(pk string, lat, lon any, flag bool) {
		t.Helper()
		mustExec(t, g.srv.db, `INSERT INTO nodes (public_key, name, role, lat, lon, first_seen, foreign_advert) VALUES (?, ?, 'repeater', ?, ?, '2026-12-01T00:00:00Z', ?)`,
			pk, "N-"+pk, lat, lon, flag)
	}
	current("ee01", nil, nil, false) // NULL; inactive in Malmö
	g.node("inactive_nodes", "ee01", "N-ee01", "repeater", malmoLat, malmoLon, "2026-11-01T00:00:00Z", false)
	current("ee02", 0.0, 0.0, true) // 0/0; inactive in Copenhagen
	g.node("inactive_nodes", "ee02", "N-ee02", "repeater", cphLat, cphLon, "2026-11-01T00:00:00Z", true)
	current("ee03", nil, cphLon, true) // NULL lat; inactive in Copenhagen
	g.node("inactive_nodes", "ee03", "N-ee03", "repeater", cphLat, cphLon, "2026-11-01T00:00:00Z", true)
	current("ee04", 0.0, cphLon, false) // lat 0, no inactive row: the flag
	current("ee05", cphLat, nil, true)  // NULL lon, no inactive row: the flag

	for _, c := range []struct{ query, want string }{
		{"?role=repeater", "2026-11: repeater 2/1\n2026-12: repeater 1/1\n"},
		{"?scope=area:0101&role=repeater", "2026-11: repeater 2/0\n2026-12: repeater 0/0\n"},
		{"?scope=region:1084&role=repeater", "2026-11: repeater 2/0\n2026-12: repeater 0/0\n"},
	} {
		if got := monthRoles(g.ok(c.query).FirstHeardByMonth); got != c.want {
			t.Errorf("%s:\n%swant:\n%s", c.query, got, c.want)
		}
	}
}
