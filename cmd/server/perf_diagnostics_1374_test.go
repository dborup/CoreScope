package main

import (
	"bufio"
	"bytes"
	"database/sql"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

// Test both diagnostic entry points with a deliberately writable synthetic
// connection so a regressed PASSIVE checkpoint actually changes DB pages.
// Also test the production read-only connection: unavailable page counters
// must not misrepresent a failed measurement as a successful zero result.
func TestPerf1374DiagnosticReadsDoNotCheckpoint(t *testing.T) {
	for _, typed := range []bool{false, true} {
		for _, readonly := range []bool{false, true} {
			t.Run(fmt.Sprintf("typed=%t/read_only=%t", typed, readonly), func(t *testing.T) {
				path := filepath.Join(t.TempDir(), "diagnostic.db")
				rw, err := sql.Open("sqlite", path)
				if err != nil {
					t.Fatal(err)
				}
				defer rw.Close()
				rw.SetMaxOpenConns(1)
				for _, q := range []string{
					"PRAGMA journal_mode=WAL", "PRAGMA wal_autocheckpoint=0",
					"CREATE TABLE transmissions (payload BLOB)",
					"CREATE TABLE observations (id INTEGER)",
					"CREATE TABLE nodes (id INTEGER)", "CREATE TABLE observers (id INTEGER)",
					"INSERT INTO transmissions VALUES (zeroblob(524288))",
				} {
					if _, err := rw.Exec(q); err != nil {
						t.Fatalf("fixture %q: %v", q, err)
					}
				}
				before, err := os.ReadFile(path)
				if err != nil {
					t.Fatal(err)
				}
				wal, err := os.Stat(path + "-wal")
				if err != nil || wal.Size() < 524288 || len(before) >= 524288 {
					t.Fatalf("fixture must have a large uncheckpointed WAL, small main file: %v, %d", err, len(before))
				}
				conn := rw
				if readonly {
					conn, err = sql.Open("sqlite", "file:"+path+"?mode=ro")
					if err != nil {
						t.Fatal(err)
					}
					defer conn.Close()
				}
				db := &DB{conn: conn, path: path}
				var walSize float64
				if typed {
					stats := db.GetDBSizeStatsTyped()
					if stats.WalPages != nil {
						t.Errorf("unexpected checkpoint counters: %+v; want unavailable", stats.WalPages)
					}
					walSize = stats.WalSizeMB
					if stats.Rows == nil || stats.Rows.Transmissions != 1 {
						t.Errorf("transmission rows = %+v, want 1", stats.Rows)
					}
				} else {
					stats := db.GetDBSizeStats()
					if pages, present := stats["walPages"]; !present || pages != nil {
						t.Errorf("walPages = %+v (present %t), want null", pages, present)
					}
					walSize, _ = stats["walSizeMB"].(float64)
					if rows, ok := stats["rows"].(map[string]int); !ok || rows["transmissions"] != 1 {
						t.Errorf("transmission rows = %+v, want 1", stats["rows"])
					}
				}
				if walSize < 0.5 {
					t.Errorf("lost filesystem WAL size: %v MB", walSize)
				}
				after, err := os.ReadFile(path)
				if err != nil {
					t.Fatal(err)
				}
				if !bytes.Equal(before, after) {
					t.Errorf("diagnostic call checkpointed the local fixture: main DB grew from %d to %d bytes", len(before), len(after))
				}
			})
		}
	}
}

func TestPerf1374LiveInsertsCountsOnlyNewTransmissions(t *testing.T) {
	db := setupTestDB(t)
	defer db.Close()
	seedTestData(t, db)
	s := NewPacketStore(db, nil)
	if err := s.Load(); err != nil {
		t.Fatal(err)
	}
	if !s.WaitIndexesReady(5 * time.Second) {
		t.Fatal("indexes not ready")
	}
	check := func(want int64) {
		t.Helper()
		if n := s.GetPerfStoreStatsTyped().Inserts; n != want {
			t.Errorf("typed live inserts = %d, want %d", n, want)
		}
		if n := s.GetPerfStoreStats()["inserts"]; n != want {
			t.Errorf("legacy live inserts = %v, want %d", n, want)
		}
	}
	check(0)
	oldID := s.MaxTransmissionID()
	oldObsID := s.MaxObservationID()
	now := time.Now().UTC()
	if _, err := db.conn.Exec(`INSERT INTO transmissions (raw_hex, hash, first_seen, route_type, payload_type) VALUES ('110000', 'perf1374-new', ?, 1, 4)`, now.Format(time.RFC3339)); err != nil {
		t.Fatal(err)
	}
	newID := db.GetMaxTransmissionID()
	for i, path := range []string{`["AA"]`, `["BB"]`} {
		if _, err := db.conn.Exec(`INSERT INTO observations (transmission_id, observer_idx, path_json, timestamp) VALUES (?, ?, ?, ?)`, newID, i+1, path, now.Unix()); err != nil {
			t.Fatal(err)
		}
	}
	_, cursor := s.IngestNewFromDB(oldID, 100)
	if cursor != newID {
		t.Fatalf("live transmission cursor %d, want %d", cursor, newID)
	}
	check(1) // One transmission, not two observations.
	s.IngestNewFromDB(oldID, 100)
	check(1) // Overlapping poll replay is not a second insertion.
	if _, err := db.conn.Exec(`INSERT INTO observations (transmission_id, observer_idx, path_json, timestamp) VALUES (?, 1, '["CC"]', ?)`, newID, now.Unix()); err != nil {
		t.Fatal(err)
	}
	s.IngestNewObservations(oldObsID, 100)
	check(1) // Observation-only additions do not count as live inserts.
}

func TestPerf1374SlowQueryTotalsAndStatus(t *testing.T) {
	srv, _ := setupTestServer(t)
	defer srv.db.Close()
	// Concurrent real slow requests keep the runtime bounded while crossing
	// the 50-entry ring cap. No clock manipulation or direct counter seeding.
	h := srv.perfMiddleware(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		time.Sleep(110 * time.Millisecond)
		http.Error(w, "rate limited", http.StatusTooManyRequests)
	}))
	var wg sync.WaitGroup
	for i := 0; i < 53; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			w := httptest.NewRecorder()
			h.ServeHTTP(w, httptest.NewRequest("GET", "/api/slow-limited", nil))
			if w.Code != http.StatusTooManyRequests {
				t.Errorf("handler code = %d", w.Code)
			}
		}()
	}
	wg.Wait()
	for _, tc := range []struct {
		path string
		code int
	}{{"/api/slow-created", http.StatusCreated}, {"/api/slow-default", http.StatusOK}} {
		handler := srv.perfMiddleware(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			time.Sleep(110 * time.Millisecond)
			if tc.code != http.StatusOK {
				w.WriteHeader(tc.code)
			}
			_, _ = w.Write([]byte("body"))
		}))
		handler.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest("GET", tc.path, nil))
	}
	check := func(want int) {
		t.Helper()
		w := httptest.NewRecorder()
		srv.handlePerf(w, httptest.NewRequest("GET", "/api/perf", nil))
		var perf struct {
			SlowQueryCount *int        `json:"slowQueryCount"`
			SlowQueries    []SlowQuery `json:"slowQueries"`
		}
		if err := json.Unmarshal(w.Body.Bytes(), &perf); err != nil || w.Code != 200 {
			t.Fatalf("perf status=%d decode=%v", w.Code, err)
		}
		if perf.SlowQueryCount == nil || *perf.SlowQueryCount != want {
			t.Errorf("perf slow total = %v, want %d", perf.SlowQueryCount, want)
		}
		if len(perf.SlowQueries) != min(20, want) {
			t.Errorf("perf sample length %d, want %d", len(perf.SlowQueries), min(20, want))
		}
		codes := map[string]int{"/api/slow-limited": 429, "/api/slow-created": 201, "/api/slow-default": 200}
		for _, q := range perf.SlowQueries {
			if q.Status != codes[q.Path] {
				t.Errorf("slow query %s status = %d, want %d", q.Path, q.Status, codes[q.Path])
				break
			}
		}
		w = httptest.NewRecorder()
		srv.handleHealth(w, httptest.NewRequest("GET", "/api/health", nil))
		var health HealthResponse
		if err := json.Unmarshal(w.Body.Bytes(), &health); err != nil || w.Code != 200 {
			t.Fatalf("health status=%d decode=%v", w.Code, err)
		}
		if health.Perf.SlowQueries != want || len(health.Perf.RecentSlow) != min(5, want) {
			t.Errorf("health slow total/sample = %d/%d, want %d/%d", health.Perf.SlowQueries, len(health.Perf.RecentSlow), want, min(5, want))
		}
	}
	check(55)
	if len(srv.perfStats.SlowQueries) != 50 {
		t.Errorf("slow ring length %d, want 50", len(srv.perfStats.SlowQueries))
	}
	srv.handlePerfReset(httptest.NewRecorder(), httptest.NewRequest("POST", "/api/perf/reset", nil))
	check(0)
}

type perf1374DelegatingWriter struct {
	*httptest.ResponseRecorder
	readFromCalls int
	deadline      time.Time
	pushed        string
	conn          net.Conn
}

func (w *perf1374DelegatingWriter) WriteHeader(code int) {
	// ResponseRecorder stores the first status, including 1xx; emulate the
	// real HTTP server's final-status rule in this synthetic writer.
	if code >= 200 || code == http.StatusSwitchingProtocols {
		w.ResponseRecorder.WriteHeader(code)
	}
}

func (w *perf1374DelegatingWriter) ReadFrom(src io.Reader) (int64, error) {
	w.readFromCalls++
	return io.Copy(w.ResponseRecorder, src)
}

func (w *perf1374DelegatingWriter) SetWriteDeadline(deadline time.Time) error {
	w.deadline = deadline
	return nil
}

func (w *perf1374DelegatingWriter) Push(target string, _ *http.PushOptions) error {
	w.pushed = target
	return nil
}

func (w *perf1374DelegatingWriter) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	return w.conn, bufio.NewReadWriter(bufio.NewReader(w.conn), bufio.NewWriter(w.conn)), nil
}

func TestPerf1374ResponseWriterPassThrough(t *testing.T) {
	under := &perf1374DelegatingWriter{ResponseRecorder: httptest.NewRecorder()}
	w := &perfResponseWriter{ResponseWriter: under}
	w.WriteHeader(http.StatusEarlyHints)
	w.WriteHeader(http.StatusServiceUnavailable)
	w.WriteHeader(http.StatusNotFound)
	n, err := w.ReadFrom(io.LimitReader(strings.NewReader("body"), 4))
	if n != 4 || err != nil || under.readFromCalls != 1 || under.Body.String() != "body" {
		t.Fatalf("ReadFrom n=%d err=%v calls=%d body=%q", n, err, under.readFromCalls, under.Body)
	}
	if err := http.NewResponseController(w).Flush(); err != nil || !under.Flushed {
		t.Fatalf("Flush err=%v under.Flushed=%t", err, under.Flushed)
	}
	deadline := time.Now()
	if err := http.NewResponseController(w).SetWriteDeadline(deadline); err != nil || !under.deadline.Equal(deadline) {
		t.Fatalf("ResponseController deadline err=%v got %v", err, under.deadline)
	}
	if err := w.Push("/test", nil); err != nil || under.pushed != "/test" || w.Unwrap() != under {
		t.Fatalf("Push/Unwrap err=%v target=%q", err, under.pushed)
	}
	if w.Status() != http.StatusServiceUnavailable || under.Code != http.StatusServiceUnavailable {
		t.Fatalf("first final status not preserved: observed %d, underlying %d", w.Status(), under.Code)
	}
	// A hijacked connection must still reach the underlying writer unchanged.
	c1, c2 := net.Pipe()
	defer c1.Close()
	defer c2.Close()
	under.conn = c1
	w = &perfResponseWriter{ResponseWriter: under}
	conn, rw, err := w.Hijack()
	if err != nil || conn != c1 || rw == nil || w.Status() != http.StatusSwitchingProtocols {
		t.Fatalf("Hijack conn=%v rw=%v err=%v status=%d", conn, rw, err, w.Status())
	}
}

func TestPerf1374ResponseWriterImplicitStatus(t *testing.T) {
	for _, delegated := range []bool{false, true} {
		for _, tc := range []struct {
			name  string
			write func(*perfResponseWriter) error
			want  int
		}{
			{"empty copy", func(w *perfResponseWriter) error {
				_, err := io.Copy(w, io.LimitReader(strings.NewReader(""), 0))
				return err
			}, http.StatusNotFound},
			{"nonempty copy", func(w *perfResponseWriter) error {
				_, err := io.Copy(w, io.LimitReader(strings.NewReader("body"), 4))
				return err
			}, http.StatusOK},
			{"zero-length Write", func(w *perfResponseWriter) error {
				_, err := w.Write(nil)
				return err
			}, http.StatusOK},
			{"flush", func(w *perfResponseWriter) error {
				return http.NewResponseController(w).Flush()
			}, http.StatusOK},
		} {
			t.Run(fmt.Sprintf("delegated=%t/%s", delegated, tc.name), func(t *testing.T) {
				rr := httptest.NewRecorder()
				var under http.ResponseWriter = rr
				if delegated {
					under = &perf1374DelegatingWriter{ResponseRecorder: rr}
				}
				w := &perfResponseWriter{ResponseWriter: under}
				if err := tc.write(w); err != nil {
					t.Fatal(err)
				}
				// An empty copy never calls Write; an explicit status is still
				// allowed. A zero-length Write or a Flush commits 200 instead.
				w.WriteHeader(http.StatusNotFound)
				if w.Status() != tc.want || rr.Code != tc.want {
					t.Fatalf("observed status %d, underlying %d, want %d", w.Status(), rr.Code, tc.want)
				}
			})
		}
	}
}
