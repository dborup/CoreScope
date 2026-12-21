package main

// #1397 M5 — GET /api/observers/{id}/daily and GET /api/observers/daily
// (observer_daily.go): the ingestor's daily per-observer summary, read-only.

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/mux"
	"github.com/meshcore-analyzer/dbschema"
)

var (
	odObsX = "aa" + strings.Repeat("0", 62)
	odObsY = "bb" + strings.Repeat("0", 62)
)

// newObserverDaily1397 is the full router on the test DB at a fixed clock
// (2026-12-15T12:00Z); withTables creates the ingestor's tables.
func newObserverDaily1397(t *testing.T, withTables bool, blacklist ...string) (*Server, *mux.Router) {
	t.Helper()
	old := observerDailyNow
	observerDailyNow = func() time.Time { return time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC) }
	t.Cleanup(func() { observerDailyNow = old })
	srv, router := setupTestServer(t)
	srv.cfg.ObserverBlacklist = blacklist
	if withTables {
		if err := dbschema.EnsureObserverDaily(srv.db.conn); err != nil {
			t.Fatal(err)
		}
	}
	return srv, router
}

func odDay(t *testing.T, srv *Server, day string, backfilled bool) {
	t.Helper()
	mustExec(t, srv.db, `INSERT INTO observer_daily_days (day, taken_at, backfilled) VALUES (?, 1, ?)`, day, backfilled)
}

// odRow inserts a full row: thresholds from base, NULL medians when n is 0,
// and for n >= 2 n-1 low-SNR observations, n-2 of them scored 1000.
func odRow(t *testing.T, srv *Server, day, id string, n int, base float64) {
	t.Helper()
	var snr, margin, thr, spread any
	if n > 0 {
		snr, margin, thr, spread = base, base+10, -10+base/100, 0.25
	}
	mustExec(t, srv.db, `INSERT INTO observer_daily (day, observer_id, observations, scored, snr_count, snr_median, low_snr_count, low_snr_score_1000, sf, margin_median,
		threshold_count, threshold_median, threshold_spread) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 8, ?, ?, ?, ?)`,
		day, id, max(n, 1), n, n, snr, max(n-1, 0), max(n-2, 0), margin, n, thr, spread)
}

func odGet[T any](t *testing.T, router *mux.Router, path string, wantCode int) T {
	t.Helper()
	w := httptest.NewRecorder()
	router.ServeHTTP(w, httptest.NewRequest("GET", path, nil))
	var out T
	if w.Code != wantCode {
		t.Fatalf("%s: %d %s, want %d", path, w.Code, w.Body, wantCode)
	}
	if w.Code == http.StatusOK {
		if err := json.Unmarshal(w.Body.Bytes(), &out); err != nil {
			t.Fatalf("%s: %v", path, err)
		}
	}
	return out
}

func odDays(days []ObserverDailyDay) string {
	var b strings.Builder
	for _, d := range days {
		fmt.Fprintf(&b, "%s/%v/%d ", d.Day, d.Backfilled, d.Observations)
	}
	return strings.TrimSpace(b.String())
}

func TestObserverDailyOne1397(t *testing.T) {
	srv, router := newObserverDaily1397(t, true)
	odDay(t, srv, "2026-12-10", true)
	odDay(t, srv, "2026-12-12", true)
	odDay(t, srv, "2026-12-14", false)
	odRow(t, srv, "2026-12-10", odObsX, 5, -1)
	odRow(t, srv, "2026-12-12", odObsX, 0, 0) // no SNR, no score
	odRow(t, srv, "2026-12-14", odObsX, 7, -2.5)
	odRow(t, srv, "2026-12-14", odObsY, 3, 4)

	resp := odGet[ObserverDailyResponse](t, router, "/api/observers/"+odObsX+"/daily?from=2026-12-11&to=2026-12-14", 200)
	if !resp.Available || resp.ObserverID != odObsX || resp.From != "2026-12-11" || resp.To != "2026-12-14" {
		t.Fatalf("header %+v", resp)
	}
	if got := odDays(resp.Days); got != "2026-12-12/true/1 2026-12-14/false/7" {
		t.Fatalf("days %s", got)
	}
	d := resp.Days[1]
	if d.Scored != 7 || d.SNRCount != 7 || d.LowSNRCount != 6 || d.LowSNRScore1000 != 5 || d.SF != 8 || d.ThresholdCount != 7 ||
		d.SNRMedian == nil || *d.SNRMedian != -2.5 || d.MarginMedian == nil || *d.MarginMedian != 7.5 ||
		d.ThresholdMedian == nil || *d.ThresholdMedian != -10.025 || d.ThresholdSpread == nil || *d.ThresholdSpread != 0.25 {
		t.Fatalf("2026-12-14 %+v", d)
	}
	if e := resp.Days[0]; e.SNRMedian != nil || e.MarginMedian != nil || e.ThresholdMedian != nil || e.ThresholdSpread != nil {
		t.Fatalf("2026-12-12 medians %+v, want null", e)
	}

	// The JSON spells an empty median as null and an empty count as 0.
	w := httptest.NewRecorder()
	router.ServeHTTP(w, httptest.NewRequest("GET", "/api/observers/"+odObsX+"/daily?from=2026-12-12&to=2026-12-12", nil))
	if !strings.Contains(w.Body.String(), `"snrMedian":null`) || !strings.Contains(w.Body.String(), `"thresholdSpread":null`) ||
		!strings.Contains(w.Body.String(), `"lowSnrCount":0,"lowSnrScore1000":0`) {
		t.Fatalf("body %s", w.Body)
	}

	// Default range: the 90 days to yesterday. The id is matched in any case.
	resp = odGet[ObserverDailyResponse](t, router, "/api/observers/"+strings.ToUpper(odObsX)+"/daily", 200)
	if resp.From != "2026-09-16" || resp.To != "2026-12-14" || resp.ObserverID != odObsX || len(resp.Days) != 3 {
		t.Fatalf("default %+v", resp)
	}

	// An observer without rows: no days, not null.
	w = httptest.NewRecorder()
	router.ServeHTTP(w, httptest.NewRequest("GET", "/api/observers/cc00/daily", nil))
	if w.Code != 200 || !strings.Contains(w.Body.String(), `"days":[]`) {
		t.Fatalf("unknown observer: %d %s", w.Code, w.Body)
	}
}

func TestObserverDailyBulk1397(t *testing.T) {
	srv, router := newObserverDaily1397(t, true)
	odDay(t, srv, "2026-12-13", false)
	odDay(t, srv, "2026-12-14", false)
	odRow(t, srv, "2026-12-14", odObsY, 3, 4)
	odRow(t, srv, "2026-12-13", odObsY, 2, 1)
	odRow(t, srv, "2026-12-14", odObsX, 7, -2.5)
	odRow(t, srv, "2026-11-01", odObsX, 7, -2.5) // outside the default 30 days

	resp := odGet[ObserverDailyBulkResponse](t, router, "/api/observers/daily", 200)
	if !resp.Available || resp.From != "2026-11-15" || resp.To != "2026-12-14" || len(resp.Observers) != 2 {
		t.Fatalf("bulk %+v", resp)
	}
	x, y := resp.Observers[0], resp.Observers[1]
	if x.ObserverID != odObsX || odDays(x.Days) != "2026-12-14/false/7" {
		t.Fatalf("x %+v", x)
	}
	if y.ObserverID != odObsY || odDays(y.Days) != "2026-12-13/false/2 2026-12-14/false/3" {
		t.Fatalf("y %+v", y)
	}
	if *y.Days[1].SNRMedian != 4 || y.Days[1].LowSNRCount != 2 || y.Days[1].LowSNRScore1000 != 1 {
		t.Fatalf("y day %+v", y.Days[1])
	}
}

// A blacklisted observer is not served (404) and is left out of the bulk
// answer, as on GET /api/observers.
func TestObserverDailyBlacklist1397(t *testing.T) {
	srv, router := newObserverDaily1397(t, true, strings.ToUpper(odObsY))
	odDay(t, srv, "2026-12-14", false)
	odRow(t, srv, "2026-12-14", odObsX, 7, -2.5)
	odRow(t, srv, "2026-12-14", odObsY, 3, 4)
	odGet[ObserverDailyResponse](t, router, "/api/observers/"+odObsY+"/daily", 404)
	resp := odGet[ObserverDailyBulkResponse](t, router, "/api/observers/daily", 200)
	if len(resp.Observers) != 1 || resp.Observers[0].ObserverID != odObsX {
		t.Fatalf("bulk %+v", resp)
	}
}

// Before the ingestor has created the tables: available false, no days.
func TestObserverDailyWithoutTables1397(t *testing.T) {
	_, router := newObserverDaily1397(t, false)
	one := odGet[ObserverDailyResponse](t, router, "/api/observers/"+odObsX+"/daily", 200)
	if one.Available || one.Days == nil || len(one.Days) != 0 {
		t.Fatalf("one %+v", one)
	}
	bulk := odGet[ObserverDailyBulkResponse](t, router, "/api/observers/daily", 200)
	if bulk.Available || bulk.Observers == nil || len(bulk.Observers) != 0 {
		t.Fatalf("bulk %+v", bulk)
	}
}

func TestObserverDailyBadRequests1397(t *testing.T) {
	_, router := newObserverDaily1397(t, true)
	for _, path := range []string{
		"/api/observers/" + odObsX + "/daily?from=2026-12-14&to=2026-12-01",
		"/api/observers/" + odObsX + "/daily?from=14-12-2026",
		"/api/observers/" + odObsX + "/daily?to=yesterday",
		"/api/observers/" + odObsX + "/daily?from=2024-12-13&to=2026-12-14", // 732 days
		"/api/observers/" + strings.Repeat("a", 129) + "/daily",
		"/api/observers/daily?from=2026-09-13&to=2026-12-14", // 93 days
		"/api/observers/daily?from=2026-12-14&to=2026-12-13",
	} {
		odGet[ObserverDailyResponse](t, router, path, 400)
	}
	// The longest ranges are accepted.
	odGet[ObserverDailyResponse](t, router, "/api/observers/"+odObsX+"/daily?from=2024-12-14&to=2026-12-14", 200)
	odGet[ObserverDailyBulkResponse](t, router, "/api/observers/daily?from=2026-09-14&to=2026-12-14", 200)
}

// BenchmarkObserverDailyBulk1397 is the bulk answer at its longest range:
// 60 observers with a row on each of the 92 days (5,520 rows), read and
// encoded (cold) and from the cache (cached).
//
//	go test -run '^$' -bench ObserverDailyBulk1397 -benchmem .
func BenchmarkObserverDailyBulk1397(b *testing.B) {
	old := observerDailyNow
	observerDailyNow = func() time.Time { return time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC) }
	b.Cleanup(func() { observerDailyNow = old })
	db := setupTestDB(b)
	b.Cleanup(func() { db.Close() })
	if err := dbschema.EnsureObserverDaily(db.conn); err != nil {
		b.Fatal(err)
	}
	tx, err := db.conn.Begin()
	if err != nil {
		b.Fatal(err)
	}
	first := time.Date(2026, 9, 14, 0, 0, 0, 0, time.UTC)
	for d := 0; d < observerDailyBulkMaxDays; d++ {
		day := first.AddDate(0, 0, d).Format("2006-01-02")
		if _, err := tx.Exec(`INSERT INTO observer_daily_days (day, taken_at, backfilled) VALUES (?, 1, 0)`, day); err != nil {
			b.Fatal(err)
		}
		for o := 0; o < 60; o++ {
			if _, err := tx.Exec(`INSERT INTO observer_daily (day, observer_id, observations, scored, snr_count, snr_median, sf, margin_median,
				threshold_count, threshold_median, threshold_spread) VALUES (?, ?, 5000, 4000, 5000, -3.5, 8, 6.5, 3000, -10.02, 0.4)`,
				day, fmt.Sprintf("%064x", o)); err != nil {
				b.Fatal(err)
			}
		}
	}
	if err := tx.Commit(); err != nil {
		b.Fatal(err)
	}
	srv := &Server{db: db, cfg: &Config{}}
	router := mux.NewRouter()
	router.HandleFunc("/api/observers/daily", srv.handleObserversDaily).Methods("GET")
	path := "/api/observers/daily?from=2026-09-14&to=2026-12-14"
	get := func(b *testing.B) {
		w := httptest.NewRecorder()
		router.ServeHTTP(w, httptest.NewRequest("GET", path, nil))
		if w.Code != http.StatusOK {
			b.Fatalf("%d %s", w.Code, w.Body)
		}
	}
	// cold reads and encodes every time; cached serves the stored answer.
	b.Run("cold", func(b *testing.B) {
		b.ReportAllocs()
		for i := 0; i < b.N; i++ {
			srv.observerDaily.mu.Lock()
			srv.observerDaily.bulk = nil
			srv.observerDaily.mu.Unlock()
			get(b)
		}
	})
	b.Run("cached", func(b *testing.B) {
		get(b)
		b.ReportAllocs()
		b.ResetTimer()
		for i := 0; i < b.N; i++ {
			get(b)
		}
	})
}

// The bulk answer is cached until the ingestor writes a day: a row written
// without a new day marker is not seen, the next day's marker shows both.
func TestObserverDailyBulkCache1397(t *testing.T) {
	srv, router := newObserverDaily1397(t, true)
	odDay(t, srv, "2026-12-13", false)
	odRow(t, srv, "2026-12-13", odObsX, 2, 1)
	first := odGet[ObserverDailyBulkResponse](t, router, "/api/observers/daily", 200)
	if len(first.Observers) != 1 {
		t.Fatalf("first %+v", first)
	}
	odRow(t, srv, "2026-12-14", odObsY, 3, 4) // the marker is written with the rows, in one transaction
	if again := odGet[ObserverDailyBulkResponse](t, router, "/api/observers/daily", 200); len(again.Observers) != 1 {
		t.Fatalf("served %+v, want the cached answer", again)
	}
	odDay(t, srv, "2026-12-14", false)
	if fresh := odGet[ObserverDailyBulkResponse](t, router, "/api/observers/daily", 200); len(fresh.Observers) != 2 {
		t.Fatalf("after the day marker %+v", fresh)
	}
	// A rebuilt day (same count, newer taken_at) also invalidates.
	mustExec(t, srv.db, `UPDATE observer_daily SET observations = 99 WHERE observer_id = ?`, odObsY)
	mustExec(t, srv.db, `UPDATE observer_daily_days SET taken_at = 2 WHERE day = '2026-12-14'`)
	if fresh := odGet[ObserverDailyBulkResponse](t, router, "/api/observers/daily", 200); fresh.Observers[1].Days[0].Observations != 99 {
		t.Fatalf("after the rebuild %+v", fresh)
	}
	srv.observerDaily.mu.Lock()
	n := len(srv.observerDaily.bulk)
	srv.observerDaily.mu.Unlock()
	if n != 1 {
		t.Fatalf("%d cached ranges", n)
	}
	for i := 0; i < observerDailyCacheMax+3; i++ {
		odGet[ObserverDailyBulkResponse](t, router, fmt.Sprintf("/api/observers/daily?from=2026-11-%02d&to=2026-12-14", i+1), 200)
	}
	srv.observerDaily.mu.Lock()
	n = len(srv.observerDaily.bulk)
	srv.observerDaily.mu.Unlock()
	if n > observerDailyCacheMax {
		t.Fatalf("%d cached ranges, at most %d", n, observerDailyCacheMax)
	}
}
