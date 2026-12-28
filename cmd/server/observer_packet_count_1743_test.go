package main

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"
)

// #1743: GET /api/observers/{id} counted every observer's observations of
// the last hour (one GROUP BY over all of them, sorted in a temp B-tree) to
// read one observer's packetsLastHour, ~270 ms per request at 100,000
// packets. The count is now one range count on the (observer_idx,
// timestamp) index, and the list's count is that per observer, so neither
// reads another observer's rows nor sorts. Nothing is cached: an observer
// that goes silent or comes back shows it on the next request.

// obs1743Index is the composite index the ingestor's async migration
// obs_observer_ts_idx_v1 builds (cmd/ingestor/db.go); the test schema does
// not have it, so a test that reads query plans creates it with the same DDL.
const obs1743Index = `CREATE INDEX IF NOT EXISTS idx_observations_observer_idx_timestamp ON observations(observer_idx, timestamp)`

// exec1743 runs q with args on db or fails the test.
func exec1743(t *testing.T, db *DB, q string, args ...any) {
	t.Helper()
	if _, err := db.conn.Exec(q, args...); err != nil {
		t.Fatalf("%s: %v", q, err)
	}
}

// seed1743 adds observers busy, quiet, edge, silent and Case (rowids after
// the ones already there) and observations at the given ages (seconds
// before now) to db, and returns the since the counts below are taken from.
// edge's one row is 1 s inside the window: only a test that passes since
// itself can rely on it, a handler reads the clock again.
func seed1743(t *testing.T, db *DB, now int64) int64 {
	t.Helper()
	since := now - 3600
	ages := map[string][]int64{
		"busy":  {0, 1, 10, 100, 1000, 3000},
		"quiet": {3000},
		// since itself is not counted (timestamp > since).
		"edge":   {3599},
		"silent": {3600, 3601, 7200},
		"Case":   {5, 6},
	}
	exec1743(t, db, `INSERT INTO transmissions (raw_hex, hash, first_seen) VALUES ('AA', 'h1743', '2026-01-01T00:00:00Z')`)
	var txID int64
	if err := db.conn.QueryRow(`SELECT id FROM transmissions WHERE hash = 'h1743'`).Scan(&txID); err != nil {
		t.Fatal(err)
	}
	for _, id := range []string{"busy", "quiet", "edge", "silent", "Case"} {
		exec1743(t, db, `INSERT INTO observers (id, name, last_seen, first_seen) VALUES (?, ?, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`, id, id)
		var idx int64
		if err := db.conn.QueryRow(`SELECT rowid FROM observers WHERE id = ?`, id).Scan(&idx); err != nil {
			t.Fatal(err)
		}
		for _, age := range ages[id] {
			exec1743(t, db, `INSERT INTO observations (transmission_id, observer_idx, timestamp) VALUES (?, ?, ?)`, txID, idx, now-age)
		}
	}
	// A row whose observer_idx matches no observer row is nobody's.
	exec1743(t, db, `INSERT INTO observations (transmission_id, observer_idx, timestamp) VALUES (?, 9999, ?)`, txID, now)
	return since
}

// The single count is the list's entry for the id, exactly: the same
// window edge, nothing for an unknown id, and the id matched as stored
// (case-sensitive, like the list's map key the handler read before).
func TestObserverPacketCount1743_MatchesList(t *testing.T) {
	for _, withIndex := range []bool{true, false} {
		db := setupTestDB(t)
		if withIndex {
			exec1743(t, db, obs1743Index)
		}
		since := seed1743(t, db, time.Now().Unix())
		want := map[string]int{"busy": 6, "quiet": 1, "edge": 1, "Case": 2}
		if got := db.GetObserverPacketCounts(since); !reflect.DeepEqual(got, want) {
			t.Fatalf("index %v: GetObserverPacketCounts = %v, want %v", withIndex, got, want)
		}
		for _, id := range []string{"busy", "quiet", "edge", "silent", "Case", "case", "CASE", "nope", ""} {
			if got := db.GetObserverPacketCount(id, since); got != want[id] {
				t.Errorf("index %v: GetObserverPacketCount(%q) = %d, want %d", withIndex, id, got, want[id])
			}
		}
		db.Close()
	}
}

// The v2 schema (observer_id on the observation row) counts the same way.
func TestObserverPacketCount1743_V2(t *testing.T) {
	db := setupTestDBv2(t)
	defer db.Close()
	now := time.Now().Unix()
	exec1743(t, db, `INSERT INTO transmissions (raw_hex, hash, first_seen) VALUES ('AA', 'h1743', '2026-01-01T00:00:00Z')`)
	for _, r := range []struct {
		id  any
		age int64
	}{{"a", 0}, {"a", 3599}, {"a", 3600}, {"b", 10}, {nil, 10}} {
		exec1743(t, db, `INSERT INTO observations (transmission_id, observer_id, timestamp) VALUES (1, ?, ?)`, r.id, now-r.age)
	}
	since := now - 3600
	want := map[string]int{"a": 2, "b": 1}
	if got := db.GetObserverPacketCounts(since); !reflect.DeepEqual(got, want) {
		t.Fatalf("GetObserverPacketCounts = %v, want %v", got, want)
	}
	for _, id := range []string{"a", "b", "A", "c"} {
		if got := db.GetObserverPacketCount(id, since); got != want[id] {
			t.Errorf("GetObserverPacketCount(%q) = %d, want %d", id, got, want[id])
		}
	}
}

// The detail serves the same packetsLastHour as a freshly built list for
// every observer, and a row that leaves the window (or arrives) shows on the
// very next request: nothing is cached.
func TestObserverDetail1743_PacketsLastHourFresh(t *testing.T) {
	srv, router := setupTestServer(t)
	exec1743(t, srv.db, obs1743Index)
	now := time.Now().Unix()
	seed1743(t, srv.db, now)

	detail := func(id string) int {
		t.Helper()
		w := httptest.NewRecorder()
		router.ServeHTTP(w, httptest.NewRequest("GET", "/api/observers/"+id, nil))
		if w.Code != 200 {
			t.Fatalf("%s: %d %s", id, w.Code, w.Body)
		}
		var r ObserverResp
		if err := json.Unmarshal(w.Body.Bytes(), &r); err != nil {
			t.Fatal(err)
		}
		return r.PacketsLastHour
	}
	list, err := srv.buildObserversDefaultResponse()
	if err != nil {
		t.Fatal(err)
	}
	if len(list.Observers) < 6 {
		t.Fatalf("list has %d observers, want the seeded ones too", len(list.Observers))
	}
	for _, o := range list.Observers {
		if o.ID == "edge" {
			continue // its row may leave the window between the two reads
		}
		if got := detail(o.ID); got != o.PacketsLastHour {
			t.Errorf("%s: detail packetsLastHour = %d, list = %d", o.ID, got, o.PacketsLastHour)
		}
	}
	if got := detail("busy"); got != 6 {
		t.Fatalf("busy = %d, want 6", got)
	}
	// busy's newest-but-one rows age out; quiet gets a new one.
	exec1743(t, srv.db, `UPDATE observations SET timestamp = timestamp - 7200
		WHERE observer_idx = (SELECT rowid FROM observers WHERE id = 'busy') AND timestamp >= ?`, now-10)
	exec1743(t, srv.db, `INSERT INTO observations (transmission_id, observer_idx, timestamp)
		SELECT 1, rowid, ? FROM observers WHERE id = 'quiet'`, now)
	if got := detail("busy"); got != 3 {
		t.Errorf("busy after its rows left the window = %d, want 3", got)
	}
	if got := detail("quiet"); got != 2 {
		t.Errorf("quiet after a new row = %d, want 2", got)
	}
}

// --- query plans of what the two requests run ---

var (
	rec1743Once sync.Once
	rec1743Mu   sync.Mutex
	rec1743SQL  []string
)

type rec1743Driver struct{ inner driver.Driver }
type rec1743Conn struct{ driver.Conn }

func (d rec1743Driver) Open(name string) (driver.Conn, error) {
	c, err := d.inner.Open(name)
	if err != nil {
		return nil, err
	}
	return rec1743Conn{c}, nil
}

func rec1743Record(q string) {
	rec1743Mu.Lock()
	rec1743SQL = append(rec1743SQL, q)
	rec1743Mu.Unlock()
}

func (c rec1743Conn) QueryContext(ctx context.Context, q string, args []driver.NamedValue) (driver.Rows, error) {
	rec1743Record(q)
	qc, ok := c.Conn.(driver.QueryerContext)
	if !ok {
		return nil, driver.ErrSkip
	}
	return qc.QueryContext(ctx, q, args)
}

func (c rec1743Conn) ExecContext(ctx context.Context, q string, args []driver.NamedValue) (driver.Result, error) {
	rec1743Record(q)
	ec, ok := c.Conn.(driver.ExecerContext)
	if !ok {
		return nil, driver.ErrSkip
	}
	return ec.ExecContext(ctx, q, args)
}

func (c rec1743Conn) PrepareContext(ctx context.Context, q string) (driver.Stmt, error) {
	rec1743Record(q)
	if pc, ok := c.Conn.(driver.ConnPrepareContext); ok {
		return pc.PrepareContext(ctx, q)
	}
	return c.Conn.Prepare(q)
}

// rec1743Statements is every statement one GET of path runs that reads the
// observations table.
func rec1743Statements(t *testing.T, router http.Handler, path string) []string {
	t.Helper()
	rec1743Mu.Lock()
	rec1743SQL = nil
	rec1743Mu.Unlock()
	w := httptest.NewRecorder()
	router.ServeHTTP(w, httptest.NewRequest("GET", path, nil))
	if w.Code != 200 {
		t.Fatalf("%s: %d %s", path, w.Code, w.Body)
	}
	rec1743Mu.Lock()
	defer rec1743Mu.Unlock()
	var out []string
	for _, q := range rec1743SQL {
		if strings.Contains(q, "observations") {
			out = append(out, q)
		}
	}
	return out
}

// queryPlan1743 is q's EXPLAIN QUERY PLAN with every ? bound to NULL.
func queryPlan1743(t *testing.T, conn *sql.DB, q string) string {
	t.Helper()
	args := make([]any, strings.Count(q, "?"))
	rows, err := conn.Query("EXPLAIN QUERY PLAN "+q, args...)
	if err != nil {
		t.Fatalf("explain %q: %v", q, err)
	}
	defer rows.Close()
	var plan []string
	for rows.Next() {
		var id, parent, notused int
		var detail string
		if err := rows.Scan(&id, &parent, &notused, &detail); err != nil {
			t.Fatal(err)
		}
		plan = append(plan, detail)
	}
	return strings.Join(plan, " | ")
}

// Every read of observations either request makes is a SEARCH on the
// (observer_idx, timestamp) index with both columns bound: it reads only the
// asked observer's rows of the window, and nothing is sorted. Before the
// fix both ran SEARCH on the timestamp index over every observer's rows of
// the last hour, then a temp B-tree for the GROUP BY. And no count runs
// twice per observer.
func TestObserverRequests1743_QueryPlansBounded(t *testing.T) {
	srv, router := setupTestServer(t)
	exec1743(t, srv.db, obs1743Index)
	seed1743(t, srv.db, time.Now().Unix())

	rec1743Once.Do(func() {
		tmp, err := sql.Open("sqlite", ":memory:")
		if err != nil {
			panic(err)
		}
		inner := tmp.Driver()
		tmp.Close()
		sql.Register("sqlite-recording-1743", rec1743Driver{inner: inner})
	})
	path := filepath.Join(t.TempDir(), "rec.db")
	if _, err := srv.db.conn.Exec(`VACUUM INTO ?`, path); err != nil {
		t.Fatal(err)
	}
	conn, err := sql.Open("sqlite-recording-1743", path)
	if err != nil {
		t.Fatal(err)
	}
	conn.SetMaxOpenConns(1)
	t.Cleanup(func() { conn.Close() })
	srv.db.conn = conn

	for _, p := range []string{"/api/observers/busy", "/api/observers"} {
		stmts := rec1743Statements(t, router, p)
		if len(stmts) == 0 {
			t.Fatalf("%s read no observations at all", p)
		}
		for _, q := range stmts {
			plan := queryPlan1743(t, conn, q)
			// A filter on the subquery's result (WHERE cnt > 0) makes
			// SQLite run the count twice per observer.
			if n := strings.Count(plan, "CORRELATED SCALAR SUBQUERY"); n > 1 {
				t.Errorf("%s runs its correlated count %d times per row:\n  %s\n  plan: %s", p, n, q, plan)
			}
			if strings.Contains(plan, "TEMP B-TREE") {
				t.Errorf("%s sorts in a temp B-tree:\n  %s\n  plan: %s", p, q, plan)
			}
			for _, step := range strings.Split(plan, " | ") {
				if !strings.Contains(step, "observations") && !strings.Contains(step, " o ") && !strings.HasSuffix(step, " o") {
					continue
				}
				if !strings.Contains(step, "idx_observations_observer_idx_timestamp (observer_idx=? AND timestamp>?)") {
					t.Errorf("%s reads observations beyond one observer's window:\n  %s\n  step: %s", p, q, step)
				}
			}
		}
	}
}
