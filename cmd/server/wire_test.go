package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/meshcore-analyzer/configkey"
)

var wireTestTime = time.Date(2026, 12, 20, 12, 0, 0, 0, time.UTC)

func wireKey(n int) string { return fmt.Sprintf("%064x", n) }

func wireTestServer(t testing.TB) *Server {
	t.Helper()
	db := setupTestDB(t)
	_, err := db.conn.Exec(`CREATE TABLE inactive_nodes(public_key TEXT PRIMARY KEY, last_seen TEXT, name TEXT);
		CREATE TABLE node_changes(id INTEGER PRIMARY KEY, public_key TEXT, change_type TEXT, old_value TEXT, new_value TEXT, detected_at TEXT);
		CREATE INDEX idx_node_changes_detected_at ON node_changes(detected_at);
		CREATE INDEX idx_node_changes_public_key ON node_changes(public_key);`)
	if err != nil {
		t.Fatal(err)
	}
	srv := NewServer(db, &Config{WireEnabled: true, Dagi: &DagiConfig{Enabled: wireBool(false)}}, NewHub())
	return srv
}

func wireBool(v bool) *bool { return &v }

func wireNode(t testing.TB, s *Server, id int, name, role string, firstSeen time.Time, foreign bool) {
	t.Helper()
	_, err := s.db.conn.Exec(`INSERT INTO nodes(public_key,name,role,first_seen,foreign_advert,lat,lon) VALUES (?,?,?,?,?,57.0488,9.9217)`,
		wireKey(id), name, role, firstSeen.Format(time.RFC3339), foreign)
	if err != nil {
		t.Fatal(err)
	}
}

func wireChange(t testing.TB, s *Server, id int, kind, before, after string, at time.Time) {
	t.Helper()
	if _, err := s.db.conn.Exec(`INSERT INTO node_changes(public_key,change_type,old_value,new_value,detected_at) VALUES (?,?,?,?,?)`,
		wireKey(id), kind, before, after, at.Format(time.RFC3339)); err != nil {
		t.Fatal(err)
	}
}

func wireResponse(t testing.TB, s *Server, now time.Time, query string) WireResponse {
	t.Helper()
	w := httptest.NewRecorder()
	s.serveWire(w, httptest.NewRequest("GET", "/api/wire"+query, nil), now)
	var result WireResponse
	if err := json.Unmarshal(w.Body.Bytes(), &result); w.Code != http.StatusOK || err != nil || result.Events == nil || w.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("/api/wire%s: %d %s, decode=%v", query, w.Code, w.Body, err)
	}
	return result
}

func TestWireKindsAndHistory(t *testing.T) {
	s := wireTestServer(t)
	now := wireTestTime
	old := now.Add(-40 * 24 * time.Hour)
	for i, v := range []struct{ name, role string }{{"New", "repeater"}, {"Back", "room"}, {"Role", "room"}, {"Flap", "repeater"}, {"Quiet role", "room"}, {"Companion", "companion"}, {"Foreign", "repeater"}, {"Unnamed", "sensor"}, {"No days", "repeater"}, {"From companion", "room"}, {"Uncommitted", "repeater"}, {"Week only", "room"}} {
		first := old
		if i == 0 || i == 1 || i == 5 || i == 6 || i == 7 {
			first = now.Add(-time.Hour)
		} else if i == 11 {
			first = now.Add(-26 * time.Hour)
		}
		if i == 7 {
			v.name = ""
		}
		wireNode(t, s, i+1, v.name, v.role, first, i == 6)
	}
	if _, err := s.db.conn.Exec(`INSERT INTO inactive_nodes(public_key) VALUES (?)`, wireKey(2)); err != nil {
		t.Fatal(err)
	}
	firstBack := now.Add(-3 * time.Hour)
	wireChange(t, s, 2, "resurrected", firstBack.Add(-30*24*time.Hour).Format(time.RFC3339), "", firstBack)
	wireChange(t, s, 2, "resurrected", old.Format(time.RFC3339), "", now.Add(-time.Hour))
	wireChange(t, s, 3, "role", "repeater", "room", now.Add(-30*time.Minute))
	wireChange(t, s, 4, "role", "repeater", "room", now.Add(-2*time.Hour))
	wireChange(t, s, 4, "role", "room", "repeater", now.Add(-10*time.Minute))
	wireChange(t, s, 5, "role", "sensor", "room", now.Add(-30*time.Minute+time.Second))
	wireChange(t, s, 9, "resurrected", "not a date", "", now.Add(-2*time.Hour))
	wireChange(t, s, 10, "role", "companion", "room", now.Add(-2*time.Hour))
	wireChange(t, s, 11, "role", "repeater", "room", now.Add(-2*time.Hour))
	// Noise in other kinds must not conceal an eligible change.
	if _, err := s.db.conn.Exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<550)
		INSERT INTO node_changes(public_key,change_type,detected_at) SELECT ?, 'name', ? FROM n`, wireKey(3), now.Format(time.RFC3339)); err != nil {
		t.Fatal(err)
	}
	got := wireResponse(t, s, now, "")
	if len(got.Events) != 5 || got.Window != "24h" || !got.Enabled || got.Dagi || got.Truncated {
		t.Fatalf("response = %+v", got)
	}
	for i, want := range []string{"back", "back", "new", "new", "role"} {
		if got.Events[i].Kind != want {
			t.Fatalf("event %d = %+v; want %s", i, got.Events[i], want)
		}
	}
	if b := got.Events[0]; b.AwayDays == nil || *b.AwayDays != 30 || !b.Big || !b.At.Equal(firstBack) || got.Events[1].AwayDays != nil {
		t.Fatalf("BACK = %+v / %+v", b, got.Events[1])
	}
	if got.Events[3].Name != "" || got.Events[3].PublicKey != wireKey(8) || got.Events[4].Role != "room" {
		t.Fatalf("facts = %+v", got.Events)
	}
	week := wireResponse(t, s, now, "?window=7d&kinds=new")
	if len(week.Events) != 3 || week.Events[0].PublicKey != wireKey(12) {
		t.Fatalf("week = %+v", week)
	}
	big := wireResponse(t, s, now, "?big=1")
	if len(big.Events) != 1 || big.Events[0].ID != got.Events[0].ID {
		t.Fatalf("big = %+v", big)
	}
	s.wire = wireCache{} // same stored evidence after a process restart
	restart := wireResponse(t, s, now.Add(time.Second), "")
	for i := range got.Events {
		if restart.Events[i].ID != got.Events[i].ID {
			t.Fatalf("unstable ID: %+v / %+v", got, restart)
		}
	}
	wireChange(t, s, 3, "role", "room", "repeater", now.Add(time.Second))
	// The node's row has not committed the newer change yet. Even then the
	// cached role event is no longer the latest audit record and disappears.
	for _, event := range wireResponse(t, s, now.Add(2*time.Second), "?kinds=role").Events {
		if event.PublicKey == wireKey(3) {
			t.Fatalf("cached role survived newer audit entry: %+v", event)
		}
	}
}

func TestWireVisibilityBeforeGroupingOnEveryRead(t *testing.T) {
	s := wireTestServer(t)
	s.cfg.Dagi.Enabled = wireBool(true)
	now := wireTestTime
	for i := 1; i <= 8; i++ {
		wireNode(t, s, i, fmt.Sprintf("Node %d", i), "repeater", now.Add(-time.Hour), false)
	}
	s.cfg.HiddenNamePrefixes = []string{"Hidden"}
	s.cfg.NodeBlacklist = []string{wireKey(8)}
	if _, err := s.db.conn.Exec(`INSERT INTO observers(id,name) VALUES (?,?)`, strings.ToUpper(wireKey(7)), "Hidden observer"); err != nil {
		t.Fatal(err)
	}
	p := wireResponse(t, s, now, "?kommune=0851")
	if !p.Dagi || len(p.Events) != 1 || p.Events[0].Count != 6 || p.Events[0].PublicKey != "" || p.Events[0].Kommune != "0851" {
		t.Fatalf("group = %+v", p)
	}
	if _, err := s.db.conn.Exec(`UPDATE nodes SET name='Hidden newly' WHERE public_key = ?`, wireKey(1)); err != nil {
		t.Fatal(err)
	}
	p2 := wireResponse(t, s, now.Add(time.Second), "?kommune=0851")
	if len(p2.Events) != 5 || p2.Events[0].Count != 0 || p2.Events[0].PublicKey != wireKey(2) {
		t.Fatalf("five visible lines at same cached snapshot = %+v", p2)
	}
	if _, err := s.db.conn.Exec(`DROP TABLE observers`); err != nil {
		t.Fatal(err)
	}
	w := httptest.NewRecorder()
	s.serveWire(w, httptest.NewRequest("GET", "/api/wire", nil), now.Add(2*time.Second))
	if w.Code != http.StatusInternalServerError || strings.Contains(w.Body.String(), "Node ") {
		t.Fatalf("visibility error leaked lines: %d %s", w.Code, w.Body)
	}
}

func TestWireBackEpisodeDoesNotRestartAtWindowBoundary(t *testing.T) {
	s := wireTestServer(t)
	now := wireTestTime
	wireNode(t, s, 1, "Returning", "repeater", now.Add(-40*wireDay), false)
	for _, age := range []time.Duration{48, 30, 12} {
		wireChange(t, s, 1, "resurrected", "", "", now.Add(-age*time.Hour))
	}
	if p := wireResponse(t, s, now, "?kinds=back"); len(p.Events) != 0 {
		t.Fatalf("episode repeated inside 24h: %+v", p.Events)
	}
	if p := wireResponse(t, s, now, "?kinds=back&window=7d"); len(p.Events) != 1 || !p.Events[0].At.Equal(now.Add(-48*time.Hour)) {
		t.Fatalf("episode first line = %+v", p.Events)
	}
}

func TestWireNamelessReturnUsesArchivedNameForVisibility(t *testing.T) {
	s := wireTestServer(t)
	now := wireTestTime
	s.cfg.HiddenNamePrefixes = []string{"Hidden"}
	for i, name := range []string{"Hidden archive", "Visible archive"} {
		wireNode(t, s, i+1, "", "repeater", now.Add(-40*wireDay), false)
		wireChange(t, s, i+1, "resurrected", "", "", now.Add(-time.Hour))
		if _, err := s.db.conn.Exec("INSERT INTO inactive_nodes(public_key,name) VALUES (?,?)", wireKey(i+1), name); err != nil {
			t.Fatal(err)
		}
	}
	got := wireResponse(t, s, now, "?kinds=back").Events
	if len(got) != 1 || got[0].PublicKey != wireKey(2) || got[0].Name != "" {
		t.Fatalf("only the visible key should return, without its archived name: %+v", got)
	}
}

func TestWireWeekConsultsPreviousDay(t *testing.T) {
	s := wireTestServer(t)
	now := wireTestTime
	edge := now.Add(-7 * wireDay)
	wireNode(t, s, 1, "Returning", "repeater", now.Add(-40*wireDay), false)
	wireChange(t, s, 1, "resurrected", "", "", edge.Add(-22*time.Hour))
	wireChange(t, s, 1, "resurrected", "", "", edge.Add(time.Hour))
	wireChange(t, s, 1, "resurrected", "", "", edge.Add(25*time.Hour))
	got := wireResponse(t, s, now, "?kinds=back&window=7d").Events
	if len(got) != 1 || !got[0].At.Equal(edge.Add(25*time.Hour)) {
		t.Fatalf("only the next independent return should appear: %+v", got)
	}
}

func TestWirePartialQuarterAndBigGroup(t *testing.T) {
	s := wireTestServer(t)
	now := wireTestTime.Add(3 * time.Minute)
	edge := now.Add(-wireDay)
	for i := 1; i <= 6; i++ {
		wireNode(t, s, i, "Returning", "room", now.Add(-40*wireDay), false)
		at := edge.Add(time.Duration(i) * time.Minute)
		away := wireDay
		if i == 3 {
			away = 30 * wireDay
		}
		wireChange(t, s, i, "resurrected", at.Add(-away).Format(time.RFC3339), "", at)
	}
	got := wireResponse(t, s, now, "").Events
	if len(got) != 1 || got[0].Count != 6 || !got[0].Big || !got[0].At.Equal(edge.Add(time.Minute)) {
		t.Fatalf("partial quarter should start at its first visible return and include the big flag: %+v", got)
	}
	big := wireResponse(t, s, now, "?big=1").Events
	if len(big) != 1 || big[0].PublicKey != wireKey(3) {
		t.Fatalf("big filter should run before grouping: %+v", big)
	}
}

func TestWireFutureEvents(t *testing.T) {
	s := wireTestServer(t)
	now := wireTestTime
	wireNode(t, s, 1, "On time", "room", now, false)
	wireNode(t, s, 2, "Future", "room", now.Add(time.Second), false)
	// A future row must not enter the cache, even if the next request
	// uses that same snapshot after the row's timestamp.
	for _, at := range []time.Time{now, now.Add(2 * time.Second), now.Add(-time.Second)} {
		got := wireResponse(t, s, at, "").Events
		if at.Before(now) {
			if len(got) != 0 {
				t.Fatalf("a newer cached fact appeared after clock rollback: %+v", got)
			}
		} else if len(got) != 1 || got[0].PublicKey != wireKey(1) {
			t.Fatalf("unexpected snapshot at %v: %+v", at, got)
		}
	}
}

func TestWireCurrentEligibilityOnCachedEvidence(t *testing.T) {
	s := wireTestServer(t)
	now := wireTestTime
	for i := 1; i <= 4; i++ {
		wireNode(t, s, i, "Test", "sensor", now.Add(-time.Hour), false)
	}
	s.cfg.ObserverBlacklist = []string{wireKey(4)}
	if p := wireResponse(t, s, now, ""); len(p.Events) != 3 {
		t.Fatalf("initial visibility: %+v", p.Events)
	}
	for i, query := range []string{`INSERT INTO inactive_nodes(public_key) VALUES (?)`,
		`UPDATE nodes SET foreign_advert=1 WHERE public_key=?`, `UPDATE nodes SET role='companion' WHERE public_key=?`} {
		if _, err := s.db.conn.Exec(query, wireKey(i+1)); err != nil {
			t.Fatal(err)
		}
	}
	if p := wireResponse(t, s, now.Add(time.Second), ""); len(p.Events) != 0 {
		t.Fatalf("cached evidence bypassed current eligibility: %+v", p.Events)
	}
}

func TestWireDisabledBadParametersAndQueryFailure(t *testing.T) {
	s := wireTestServer(t)
	now := wireTestTime
	for _, query := range []string{"?window=30d", "?kinds=wat", "?kinds=new,", "?big=true", "?kommune=0851", "?window=24h&window=7d", "?kinds=%zzz", "?typo=1"} {
		w := httptest.NewRecorder()
		s.serveWire(w, httptest.NewRequest("GET", "/api/wire"+query, nil), now)
		if w.Code != http.StatusBadRequest {
			t.Errorf("%s: %d %s", query, w.Code, w.Body)
		}
	}
	if _, err := s.db.conn.Exec(`DROP TABLE node_changes`); err != nil {
		t.Fatal(err)
	}
	s.cfg.WireEnabled = false
	if p := wireResponse(t, s, now, "?kommune=0851"); p.Enabled || len(p.Events) != 0 {
		t.Fatalf("off = %+v", p)
	}
	s.cfg.WireEnabled = true
	w := httptest.NewRecorder()
	s.serveWire(w, httptest.NewRequest("GET", "/api/wire", nil), now)
	if w.Code != http.StatusInternalServerError {
		t.Fatalf("failed rebuild = %d %s", w.Code, w.Body)
	}
}

func TestWireCacheSharesResultsAndFailures(t *testing.T) {
	for _, buildErr := range []error{nil, fmt.Errorf("database failed")} {
		var cache wireCache
		var builds atomic.Int32
		start := make(chan struct{})
		var wg sync.WaitGroup
		for i := 0; i < 100; i++ {
			wg.Add(1)
			go func() {
				defer wg.Done()
				<-start
				_, err := cache.get(context.Background(), wireTestTime, func(context.Context, time.Time) (wireSnapshot, error) {
					builds.Add(1)
					return wireSnapshot{}, buildErr
				})
				if err != buildErr {
					t.Errorf("got %v, want %v", err, buildErr)
				}
			}()
		}
		close(start)
		wg.Wait()
		if builds.Load() != 1 {
			t.Fatalf("100 concurrent readers built %d snapshots", builds.Load())
		}
	}
}

func TestWireTruncatesOnlyVisibleResult(t *testing.T) {
	s := wireTestServer(t)
	now := wireTestTime
	// One per quarter so grouping does not hide the cap. There are 672 quarters in a week.
	for i := 1; i <= 501; i++ {
		wireNode(t, s, i, "Test", "sensor", now.Add(-time.Duration(i)*15*time.Minute), false)
	}
	p := wireResponse(t, s, now, "?window=7d")
	if !p.Truncated || len(p.Events) != 500 || p.Events[0].PublicKey != wireKey(500) {
		t.Fatalf("truncated = %v; len = %d", p.Truncated, len(p.Events))
	}
	s.cfg.SetNodeBlacklist([]string{wireKey(501)})
	if p = wireResponse(t, s, now, "?window=7d"); p.Truncated || len(p.Events) != 500 {
		t.Fatalf("hidden affected cap: truncated = %v; len = %d", p.Truncated, len(p.Events))
	}
}

func TestWireConfigExactCaseAndOpenAPIRoute(t *testing.T) {
	for _, tc := range []struct {
		config  string
		enabled bool
	}{
		{`{}`, false}, {`{"Wire":{"enabled":true}}`, false}, {`{"wire":{"Enabled":true}}`, false}, {`{"wire":{"enabled":true}}`, true},
	} {
		cfg := newDefaultConfig()
		if err := cfg.applyCanonicalKeys(configkey.New([]byte(tc.config), nil)); err != nil || cfg.WireEnabled != tc.enabled {
			t.Fatalf("%s: enabled=%v, err=%v", tc.config, cfg.WireEnabled, err)
		}
	}
	s, router := setupTestServer(t)
	w := httptest.NewRecorder()
	router.ServeHTTP(w, httptest.NewRequest("GET", "/api/wire", nil))
	if w.Code != 200 {
		t.Fatalf("wire route: %d", w.Code)
	}
	s.cfg.WireEnabled = true
	w = httptest.NewRecorder()
	s.handleConfigClient(w, httptest.NewRequest("GET", "/api/config/client", nil))
	if !strings.Contains(w.Body.String(), `"wireEnabled":true`) {
		t.Fatal("missing client Wire gate")
	}
	if p, err := parseWireQuery(url.Values{"window": {"24h"}}, nil, true); err != nil || p.window != "24h" {
		t.Fatalf("window parsing: %+v %v", p, err)
	}
}

func wireBenchmarkFixture(t testing.TB) *Server {
	t.Helper()
	s := wireTestServer(t)
	s.cfg.Dagi.Enabled = wireBool(true)
	s.cfg.SetHiddenNamePrefixes([]string{"Hidden fixture"})
	tx, err := s.db.conn.Begin()
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback()
	for i := 1; i <= 2000; i++ {
		first := wireTestTime.Add(-40 * wireDay)
		if i <= 126 {
			first = wireTestTime.Add(-time.Duration(i) * 80 * time.Minute)
		}
		if _, err := tx.Exec(`INSERT INTO nodes(public_key,name,role,first_seen,lat,lon) VALUES (?,?,?,?,57.0488,9.9217)`,
			wireKey(i), fmt.Sprintf("Station %d", i), "repeater", first.Format(time.RFC3339)); err != nil {
			t.Fatal(err)
		}
	}
	for i := 0; i < 10000; i++ {
		kind, old, next := "name", "Old station", "New station"
		if i%113 == 0 {
			kind, old, next = "resurrected", wireTestTime.Add(-21*wireDay).Format(time.RFC3339), ""
		} else if i%719 == 0 {
			kind, old, next = "role", "sensor", "repeater"
		}
		when := wireTestTime.Add(-time.Duration(i) * time.Minute).Format(time.RFC3339)
		if _, err := tx.Exec(`INSERT INTO node_changes(public_key,change_type,old_value,new_value,detected_at) VALUES (?,?,?,?,?)`,
			wireKey(i%2000+1), kind, old, next, when); err != nil {
			t.Fatal(err)
		}
	}
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
	return s
}

func TestWireQueryPlan(t *testing.T) {
	s := wireBenchmarkFixture(t)
	for _, query := range []struct {
		name, sql string
		args      []any
	}{
		{"new", wireNewSQL, []any{"2026-12-12", wireCandidateCap + 1}},
		{"changes", wireChangesSQL, []any{"2026-12-11", "2026-12-12", wireCandidateCap + 1}},
	} {
		rows, err := s.db.conn.Query("EXPLAIN QUERY PLAN "+query.sql, query.args...)
		if err != nil {
			t.Fatal(err)
		}
		for rows.Next() {
			var id, parent, unused int
			var detail string
			if err := rows.Scan(&id, &parent, &unused, &detail); err != nil {
				rows.Close()
				t.Fatal(err)
			}
			t.Logf("%s: %s", query.name, detail)
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			t.Fatal(err)
		}
	}
}

func BenchmarkWire(b *testing.B) {
	s := wireBenchmarkFixture(b)
	idx := s.dagiIndex()
	b.Run("build", func(b *testing.B) {
		b.ReportAllocs()
		for i := 0; i < b.N; i++ {
			if _, err := s.buildWire(context.Background(), wireTestTime, idx); err != nil {
				b.Fatal(err)
			}
		}
	})
	b.Run("answer", func(b *testing.B) {
		request := httptest.NewRequest("GET", "/api/wire", nil)
		warm := httptest.NewRecorder()
		s.serveWire(warm, request, wireTestTime)
		if warm.Code != 200 {
			b.Fatalf("warm cache: %d %s", warm.Code, warm.Body)
		}
		b.ReportAllocs()
		b.ResetTimer()
		for i := 0; i < b.N; i++ {
			w := httptest.NewRecorder()
			s.serveWire(w, request, wireTestTime)
			if w.Code != 200 {
				b.Fatalf("response: %d %s", w.Code, w.Body)
			}
		}
		b.ReportMetric(float64(warm.Body.Len()), "bytes/answer")
	})
}
