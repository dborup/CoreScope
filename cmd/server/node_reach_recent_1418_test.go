package main

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"encoding/json"
	"errors"
	"net/http"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"
)

// Deliberately insert out of chronological order, with equal-time matches
// straddling the cap. IDs, not insertion timestamps, break timestamp ties.
func TestNodeReachNewestWindow(t *testing.T) {
	defer func(orig int) { reachScanRowLimit = orig }(reachScanRowLimit)
	reachScanRowLimit = 2
	db, target := newReachIntegrationDB(t, `["CCDD"]`)
	defer db.conn.Close()
	mustExecDB(t, db, `CREATE INDEX idx_observations_timestamp ON observations(timestamp)`)
	now := time.Now().UTC().Truncate(time.Second)
	// A stale matching row and a recent nonmatching row do not use the budget.
	for _, r := range []struct {
		id, delta  int
		name, path string
	}{
		{2, -15, "1000", `["01FA"]`},
		{8, -120, "2000", `["01FA"]`},
		{4, -15, "3000", `["01FA"]`},
		{5, -5, "4000", `["01FA00"]`},
		{6, -8 * 24 * 60 * 60, "5000", `["01FA"]`},
		{7, -1, "6000", `["CCDD"]`},
	} {
		if _, err := db.conn.Exec(`INSERT INTO observers (rowid,id) VALUES (?,?)`, r.id, pk64(r.name)); err != nil {
			t.Fatal(err)
		}
		if _, err := db.conn.Exec(`INSERT INTO observations (id,transmission_id,observer_idx,path_json,timestamp,snr) VALUES (?,1,?,?,?,-8)`, r.id, r.id, r.path, now.Unix()+int64(r.delta)); err != nil {
			t.Fatal(err)
		}
	}
	srv := &Server{db: db}
	rows, selection, err := srv.scanReachRows(context.Background(), map[string]bool{"01FA": true, "01FA00": true}, now.Add(-7*24*time.Hour).Unix())
	if err != nil || !selection.truncated || !selection.newestFirst || len(rows) != 2 {
		t.Fatalf("capped scan: rows=%+v selection=%+v err=%v", rows, selection, err)
	}
	// Rows come back in observation id order (#2114), whatever the scan order.
	if got := []string{rows[0].observerPK, rows[1].observerPK}; !slices.Equal(got, []string{pk64("3000"), pk64("4000")}) {
		t.Fatalf("newest matches (higher id breaks tie): got %v", got)
	}
	// Exercise real endpoint aggregation with and without the cap. The
	// all-time first_seen is node metadata, not an observation from the scan.
	for _, tc := range []struct {
		cap       int
		want      []string
		truncated bool
	}{
		{2, []string{pk64("3000"), pk64("4000")}, true},
		{6, []string{pk64("1000"), pk64("2000"), pk64("3000"), pk64("4000")}, false},
	} {
		reachScanRowLimit = tc.cap
		cfg := &Config{}
		s := &Server{store: newTestStoreWithDB(t, db, cfg), db: db, cfg: cfg, perfStats: NewPerfStats()}
		path := "/api/nodes/" + target + "/reach?days=7"
		rr := serveReach(s, path)
		if rr.Code != http.StatusOK {
			t.Fatalf("status=%d body=%s", rr.Code, rr.Body.String())
		}
		var report NodeReachResponse
		if err := json.Unmarshal(rr.Body.Bytes(), &report); err != nil {
			t.Fatal(err)
		}
		if report.Window.Truncated != tc.truncated || report.Importance.RelayObservations != len(tc.want) || report.Node.FirstSeen != "2026-06-01T00:00:00Z" {
			t.Fatalf("cap=%d window/count/first_seen changed: %+v", tc.cap, report)
		}
		var wire struct {
			Window struct {
				NewestFirst *bool `json:"newest_first"`
			} `json:"window"`
		}
		if err := json.Unmarshal(rr.Body.Bytes(), &wire); err != nil {
			t.Fatal(err)
		}
		if tc.truncated {
			if wire.Window.NewestFirst == nil || !*wire.Window.NewestFirst {
				t.Fatal("V3 truncated report must identify newest selection")
			}
		} else if wire.Window.NewestFirst != nil {
			t.Fatal("unchanged uncapped report must omit newest_first")
		}
		got := make([]string, 0, len(report.DirectObservers))
		for _, o := range report.DirectObservers {
			if o.Count != 1 || o.AvgSNR == nil || *o.AvgSNR != -8 {
				t.Fatalf("unexpected observer: %+v", o)
			}
			got = append(got, o.Pubkey)
		}
		// Equally ranked observers and links may be returned in any order.
		slices.Sort(got)
		if !slices.Equal(got, tc.want) {
			t.Fatalf("cap=%d observer membership got %v want %v", tc.cap, got, tc.want)
		}
		if len(report.Links) != len(tc.want) {
			t.Fatalf("cap=%d expected %d links got %d", tc.cap, len(tc.want), len(report.Links))
		}
		got = got[:0]
		for _, l := range report.Links {
			if l.TheyHear != 1 || l.WeHear != 0 || l.Bidir {
				t.Fatalf("unexpected link: %+v", l)
			}
			got = append(got, l.Pubkey)
		}
		slices.Sort(got)
		if !slices.Equal(got, tc.want) {
			t.Fatalf("cap=%d link membership got %v want %v", tc.cap, got, tc.want)
		}
		if cached := serveReach(s, path); cached.Code != http.StatusOK || cached.Body.String() != rr.Body.String() {
			t.Fatal("cached report must retain the selected window and attribution")
		}
	}
}

// Wrap the real SQLite driver to observe the statements used for the Reach
// scan, not unrelated node, observer or rank lookups. Each test has its own
// file and connector, with one reader connection and a distinct WAL writer.
// A hook immediately before the retry can change the committed rows or fail
// the retry (including after a row was decoded). No production hook needed.
type reach1418ScanConnector struct {
	inner              driver.Driver
	dsn                string
	queries            []string
	args               [][]driver.NamedValue
	begin              int
	beforeFirst        func() error
	beforeRetry        func() error
	failRetryIteration bool
}

func (c *reach1418ScanConnector) Connect(context.Context) (driver.Conn, error) {
	conn, err := c.inner.Open(c.dsn)
	if err != nil {
		return nil, err
	}
	return &reach1418ScanConn{Conn: conn, owner: c}, nil
}

func (c *reach1418ScanConnector) Driver() driver.Driver { return c.inner }

type reach1418ScanConn struct {
	driver.Conn
	owner *reach1418ScanConnector
}

func (c *reach1418ScanConn) Begin() (driver.Tx, error) {
	c.owner.begin++
	return c.Conn.Begin()
}

func (c *reach1418ScanConn) QueryContext(ctx context.Context, query string, args []driver.NamedValue) (driver.Rows, error) {
	match := strings.Contains(query, "FROM observations o") && strings.Contains(query, "o.path_json LIKE ?")
	if match {
		c.owner.queries = append(c.owner.queries, query)
		c.owner.args = append(c.owner.args, slices.Clone(args))
		if len(c.owner.queries) == 1 && c.owner.beforeFirst != nil {
			if err := c.owner.beforeFirst(); err != nil {
				return nil, err
			}
		}
		if len(c.owner.queries) == 2 && c.owner.beforeRetry != nil {
			if err := c.owner.beforeRetry(); err != nil {
				return nil, err
			}
		}
	}
	rows, err := c.Conn.(driver.QueryerContext).QueryContext(ctx, query, args)
	if err == nil && match && len(c.owner.queries) == 2 && c.owner.failRetryIteration {
		return &nodesScanFailRows{Rows: rows, failAfter: 1}, nil
	}
	return rows, err
}

func newReach1418ScanDB(t *testing.T, v3 bool, matches int) (*DB, *sql.DB, *reach1418ScanConnector, string) {
	t.Helper()
	path := filepath.Join(t.TempDir(), "reach.db")
	writer, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { writer.Close() })
	writer.SetMaxOpenConns(1)
	if _, err := writer.Exec(`PRAGMA journal_mode=WAL`); err != nil {
		t.Fatal(err)
	}
	target := pk64("01fa")
	if v3 {
		seedReachIntegrationDB(t, writer, `["CCDD"]`)
		for i := 0; i < matches; i++ {
			if _, err := writer.Exec(`INSERT INTO observations (id,transmission_id,observer_idx,path_json,timestamp,snr) VALUES (?,1,1,'["01FA"]',unixepoch()+?,-7)`, 10+i, i-60); err != nil {
				t.Fatal(err)
			}
		}
	} else {
		// Mixed legacy timestamps, including an offset whose spelling doesn't
		// sort by chronological time. Legacy order/predicate must be unchanged.
		if _, err := writer.Exec(`CREATE TABLE transmissions (id INTEGER PRIMARY KEY, from_pubkey TEXT, payload_type INTEGER);
			CREATE TABLE observations (id INTEGER PRIMARY KEY, transmission_id INTEGER, observer_id TEXT, path_json TEXT, timestamp, snr REAL, direction TEXT, rssi REAL);
			INSERT INTO transmissions VALUES (1,'',5);
			INSERT INTO observations VALUES
			(1,1,'OLD','["01FA"]','2026-01-01T01:00:00+01:00',-1,'rx',-90),
			(2,1,'MID','["01FA"]',unixepoch('2026-01-01T00:01:00Z'),-2,'rx',-91),
			(3,1,'NEW','["01FA"]','2026-01-01T00:02:00Z',-3,'rx',-92)`); err != nil {
			t.Fatal(err)
		}
	}
	connector := &reach1418ScanConnector{inner: writer.Driver(), dsn: "file:" + path + "?mode=ro"}
	reader := sql.OpenDB(connector)
	reader.SetMaxOpenConns(1)
	t.Cleanup(func() { reader.Close() })
	db := &DB{conn: reader}
	if v3 {
		db.isV3Flag.forceTrue()
	}
	return db, writer, connector, target
}

func TestScanReachRows_AdaptiveQueryBudget(t *testing.T) {
	defer func(orig int) { reachScanRowLimit = orig }(reachScanRowLimit)
	reachScanRowLimit = 2
	for _, tc := range []struct {
		name                           string
		v3                             bool
		matches, wantQueries, wantRows int
		truncated                      bool
	}{
		{"V3 below", true, 1, 1, 1, false},
		{"V3 exact", true, 2, 1, 2, false},
		{"V3 above", true, 3, 2, 2, true},
		{"V2 above", false, 3, 1, 2, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			db, _, c, _ := newReach1418ScanDB(t, tc.v3, tc.matches)
			s := &Server{db: db}
			rows, selection, err := s.scanReachRows(context.Background(), map[string]bool{"01FA": true}, 0)
			if err != nil || len(rows) != tc.wantRows || selection.truncated != tc.truncated || selection.newestFirst != (tc.truncated && tc.v3) {
				t.Fatalf("rows=%+v selection=%+v err=%v", rows, selection, err)
			}
			if len(c.queries) != tc.wantQueries || c.begin != 0 {
				t.Fatalf("scans=%d want %d, explicit read transaction=%d", len(c.queries), tc.wantQueries, c.begin)
			}
			if strings.Contains(c.queries[0], "ORDER BY") {
				t.Fatal("normal scan must remain unordered")
			}
			if tc.wantQueries == 2 {
				if !strings.Contains(c.queries[1], "ORDER BY o.timestamp DESC, o.id DESC") || !reflect.DeepEqual(c.args[0], c.args[1]) {
					t.Fatal("retry must order newest with the original cutoff and cap")
				}
			}
			if !tc.v3 && (rows[0].observerPK != "old" || rows[1].observerPK != "mid") {
				t.Fatalf("legacy V2 selection changed: %+v", rows)
			}
		})
	}
}

func TestScanReachRows_RetryUsesNewSnapshot(t *testing.T) {
	defer func(orig int) { reachScanRowLimit = orig }(reachScanRowLimit)
	reachScanRowLimit = 2
	db, writer, c, _ := newReach1418ScanDB(t, true, 3)
	c.beforeRetry = func() error {
		tx, err := writer.Begin()
		if err != nil {
			return err
		}
		defer tx.Rollback()
		if _, err := tx.Exec(`DELETE FROM observations WHERE id IN (10,11);
			INSERT INTO observations (id,transmission_id,observer_idx,path_json,timestamp,snr) VALUES (19,1,1,'["01FA"]',unixepoch(),-19);`); err != nil {
			return err
		}
		return tx.Commit()
	}
	rows, selection, err := (&Server{db: db}).scanReachRows(context.Background(), map[string]bool{"01FA": true}, 0)
	if err != nil || len(c.queries) != 2 || selection.truncated || selection.newestFirst || len(rows) != 2 || rows[0].snr != -7 || rows[1].snr != -19 {
		t.Fatalf("retry must return only the second snapshot (including its now-false truncation): rows=%+v selection=%+v scans=%d err=%v", rows, selection, len(c.queries), err)
	}
}

// A retry shorter than the first scan leaves no discarded row behind its
// length: the shared array would keep that row's path alive. Since #2114 the
// result is a fresh id-ordered copy, so the scan's array is not returned at
// all; the retry still reuses and clears it.
func TestScanReachRows_ShorterRetryKeepsNoOldRows(t *testing.T) {
	defer func(orig int) { reachScanRowLimit = orig }(reachScanRowLimit)
	reachScanRowLimit = 2
	db, writer, c, _ := newReach1418ScanDB(t, true, 3)
	c.beforeRetry = func() error {
		_, err := writer.Exec(`DELETE FROM observations WHERE id IN (10,11)`)
		return err
	}
	rows, _, err := (&Server{db: db}).scanReachRows(context.Background(), map[string]bool{"01FA": true}, 0)
	if err != nil || len(c.queries) != 2 || len(rows) != 1 {
		t.Fatalf("rows=%d scans=%d err=%v, want 1 row", len(rows), len(c.queries), err)
	}
	for i, r := range rows[len(rows):cap(rows)] {
		if !reflect.ValueOf(r).IsZero() {
			t.Errorf("array slot %d still holds a discarded row: %+v", len(rows)+i, r)
		}
	}
}

// The schema healer may promote isV3 while a previously constructed V2
// query is in flight. Its selected rows must not suddenly be treated as V3,
// ordered or retried with a different schema halfway through the request.
func TestScanReachRows_SchemaHealsDuringLegacyScan(t *testing.T) {
	defer func(orig int) { reachScanRowLimit = orig }(reachScanRowLimit)
	reachScanRowLimit = 2
	db, _, c, _ := newReach1418ScanDB(t, false, 3)
	c.beforeFirst = func() error {
		db.isV3Flag.forceTrue()
		return nil
	}
	rows, selection, err := (&Server{db: db}).scanReachRows(context.Background(), map[string]bool{"01FA": true}, 0)
	if err != nil || len(rows) != 2 || !selection.truncated || selection.newestFirst || len(c.queries) != 1 || !db.isV3() {
		t.Fatalf("V2 scan must retain legacy selection when schema flag heals: rows=%+v selection=%+v queries=%d flag=%v err=%v", rows, selection, len(c.queries), db.isV3(), err)
	}
	if rows[0].observerPK != "old" || rows[1].observerPK != "mid" || strings.Contains(c.queries[0], "ORDER BY") {
		t.Fatalf("legacy query/result changed: %+v", rows)
	}
}

func TestNodeReach_SchemaHealsDuringLegacyScanMarker(t *testing.T) {
	defer func(orig int) { reachScanRowLimit = orig }(reachScanRowLimit)
	reachScanRowLimit = 2
	db, writer, c, target := newReach1418ScanDB(t, false, 3)
	// Provide node/rank metadata for the actual endpoint, with the three V2
	// observations inside its requested lookback. The scan itself still uses
	// the legacy observer_id column and both timestamp representations.
	if _, err := writer.Exec(`CREATE TABLE nodes (public_key TEXT, name TEXT, role TEXT, lat REAL, lon REAL, last_seen TEXT, first_seen TEXT, advert_count INTEGER);
		CREATE TABLE observers (id TEXT, name TEXT);
		CREATE TABLE neighbor_edges (node_a TEXT, node_b TEXT, count INTEGER);
		INSERT INTO nodes VALUES (?, 'target', 'repeater',50.9,5.4,'2026-06-07T00:00:00Z','2026-06-01T00:00:00Z',1);
		UPDATE observations SET timestamp = CASE id WHEN 2 THEN unixepoch('now','-2 minutes') ELSE strftime('%Y-%m-%dT%H:%M:%SZ','now','-1 minute') END;`, target); err != nil {
		t.Fatal(err)
	}
	c.beforeFirst = func() error { db.isV3Flag.forceTrue(); return nil }
	cfg := &Config{}
	s := &Server{store: newTestStoreWithDB(t, db, cfg), db: db, cfg: cfg, perfStats: NewPerfStats()}
	rr := serveReach(s, "/api/nodes/"+target+"/reach?days=7")
	var wire struct {
		Window struct {
			Truncated   bool  `json:"truncated"`
			NewestFirst *bool `json:"newest_first"`
		} `json:"window"`
	}
	if err := json.Unmarshal(rr.Body.Bytes(), &wire); err != nil {
		t.Fatal(err)
	}
	if rr.Code != http.StatusOK || len(c.queries) != 1 || !db.isV3() || !wire.Window.Truncated || wire.Window.NewestFirst != nil {
		t.Fatalf("V2 result must not claim newest-first from a healed V3 flag: status=%d scans=%d flag=%v body=%s", rr.Code, len(c.queries), db.isV3(), rr.Body.String())
	}
}

func TestNodeReach_RetryFailureNotCached(t *testing.T) {
	defer func(orig int) { reachScanRowLimit = orig }(reachScanRowLimit)
	reachScanRowLimit = 2
	for _, failDuringRows := range []bool{false, true} {
		t.Run(map[bool]string{false: "query", true: "iteration"}[failDuringRows], func(t *testing.T) {
			db, _, c, target := newReach1418ScanDB(t, true, 3)
			c.failRetryIteration = failDuringRows
			if !failDuringRows {
				c.beforeRetry = func() error { return errors.New("injected Reach retry failure") }
			}
			cfg := &Config{}
			s := &Server{store: newTestStoreWithDB(t, db, cfg), db: db, cfg: cfg, perfStats: NewPerfStats()}
			rr := serveReach(s, "/api/nodes/"+target+"/reach?days=7")
			if rr.Code != http.StatusInternalServerError || len(c.queries) != 2 || s.reachCacheLen() != 0 {
				t.Fatalf("retry failure status=%d scans=%d cache=%d body=%s", rr.Code, len(c.queries), s.reachCacheLen(), rr.Body.String())
			}
		})
	}
}

func TestNodeReach_RetryCanceledNotCached(t *testing.T) {
	defer func(orig int) { reachScanRowLimit = orig }(reachScanRowLimit)
	reachScanRowLimit = 2
	db, _, c, target := newReach1418ScanDB(t, true, 3)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	// Cancel the real request after the first query has closed but before
	// the retry executes. The driver receives the canceled context; no stub
	// retry error is returned by this hook.
	c.beforeRetry = func() error { cancel(); return nil }
	cfg := &Config{}
	s := &Server{store: newTestStoreWithDB(t, db, cfg), db: db, cfg: cfg, perfStats: NewPerfStats()}
	path := "/api/nodes/" + target + "/reach?days=7"
	rr := serveReachCtx(s, ctx, path)
	if rr.Code != http.StatusInternalServerError || len(c.queries) != 2 || s.reachCacheLen() != 0 {
		t.Fatalf("canceled retry status=%d scans=%d cache=%d body=%s", rr.Code, len(c.queries), s.reachCacheLen(), rr.Body.String())
	}
	// A subsequent request still has a reader and cold-build slot available;
	// the canceled first selection was not cached or served as a success.
	c.beforeRetry = nil
	c.queries, c.args = nil, nil
	if retry := serveReach(s, path); retry.Code != http.StatusOK || len(c.queries) != 2 || s.reachCacheLen() != 1 {
		t.Fatalf("retry after canceled request status=%d scans=%d cache=%d body=%s", retry.Code, len(c.queries), s.reachCacheLen(), retry.Body.String())
	}
}

// An index walk may return equal timestamps in the desired order by
// coincidence. Exercise a database without that index as well.
func TestScanReachRowsNewestTies(t *testing.T) {
	defer func(orig int) { reachScanRowLimit = orig }(reachScanRowLimit)
	reachScanRowLimit = 2
	db := newReachScanTestDB(t)
	defer db.conn.Close()
	mustExecDB(t, db, `INSERT INTO observations (id,transmission_id,observer_idx,path_json,timestamp,snr) VALUES
		(4,1,NULL,'["01FA","DD"]',1000,NULL),
		(5,1,1,'["01FA","EE"]',1000,'bad'),
		(6,999,1,'["01FA","FF"]',1001,-1)`)
	// The orphan is excluded by the join. The bad SNR on row 5 consumes
	// one slot. Row 4 still contributes a path despite its missing observer.
	srv := &Server{db: db}
	rows, selection, err := srv.scanReachRows(context.Background(), map[string]bool{"01FA": true}, 1000)
	if err != nil || !selection.truncated || !selection.newestFirst || len(rows) != 1 || rows[0].observerPK != "" || rows[0].snrValid ||
		!slices.Equal(rows[0].path, []string{"01FA", "DD"}) {
		t.Fatalf("newest tied matches: rows=%+v selection=%+v err=%v", rows, selection, err)
	}
}
