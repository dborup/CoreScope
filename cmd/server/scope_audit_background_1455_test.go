package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http/httptest"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// #1455: the declarations audit is built in the background, one build per
// window at a time, and the last finished report is served with its age.

// slowAuditFixture is an audit database with packets forwarded through one
// declared repeater. Tests hold a build open with buildHook (or cut it short
// with buildTimeout) to stand in for a small, memory-starved server; the
// measured slow case is TestScopeAudit1455Measure.
func slowAuditFixture(t *testing.T, packets int) *Server {
	t.Helper()
	s, node, _ := auditFixture(t)
	now := time.Now().UTC()
	node(scopeContractMultiPK, "relay", "dk", now.Format(time.RFC3339))
	tx, err := s.db.conn.Begin()
	if err != nil {
		t.Fatal(err)
	}
	insTx, _ := tx.Prepare(`INSERT INTO transmissions(id,hash,raw_hex,first_seen,route_type,scope_name) VALUES(?,?,'0001020304',?,0,'dk')`)
	insObs, _ := tx.Prepare(`INSERT INTO observations(transmission_id,path_json,raw_hex,timestamp) VALUES(?,'["e1","aa","bb","cc"]','0001020304',?)`)
	for i := 1; i <= packets; i++ {
		if _, err := insTx.Exec(i, fmt.Sprint(i), now.Format(time.RFC3339)); err != nil {
			t.Fatal(err)
		}
		if _, err := insObs.Exec(i, now.Unix()); err != nil {
			t.Fatal(err)
		}
	}
	insTx.Close()
	insObs.Close()
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
	return s
}

// holdBuild returns a hook that holds a build open and the call that lets it
// go. The cleanup releases it too (before auditFixture's waitIdle, cleanups run
// last in, first out), so a failing test reports at once instead of hanging.
func holdBuild(t *testing.T) (release, wait func()) {
	t.Helper()
	held := make(chan struct{})
	release = sync.OnceFunc(func() { close(held) })
	t.Cleanup(release)
	return release, func() { <-held }
}

func getAudit(t *testing.T, s *Server, window string) (int, map[string]json.RawMessage) {
	t.Helper()
	w := httptest.NewRecorder()
	s.handleScopeAudit(w, httptest.NewRequest("GET", "/api/scope-audit?window="+window, nil))
	var raw map[string]json.RawMessage
	if err := json.Unmarshal(w.Body.Bytes(), &raw); err != nil {
		t.Fatalf("status %d, body %q: %v", w.Code, w.Body.String(), err)
	}
	return w.Code, raw
}

func decodeAudit(t *testing.T, raw map[string]json.RawMessage) ScopeAuditResponse {
	t.Helper()
	b, _ := json.Marshal(raw)
	var r ScopeAuditResponse
	if err := json.Unmarshal(b, &r); err != nil {
		t.Fatal(err)
	}
	return r
}

// AC: a build slower than the request wait no longer fails the request. The
// first visit says the report is being built (202), the build keeps going in
// the background, and the next visit gets the finished report with its age.
func TestScopeAudit1455SlowBuildAnswersBuildingThenServesReport(t *testing.T) {
	s := slowAuditFixture(t, 4000)
	s.scopeAudit.requestWait = time.Millisecond
	release, wait := holdBuild(t)
	s.scopeAudit.buildHook = wait // the build outlasts the request wait
	code, raw := getAudit(t, s, "24h")
	if code != 202 {
		t.Fatalf("first visit: status %d, want 202 (building): %v", code, raw)
	}
	var pending ScopeAuditPending
	b, _ := json.Marshal(raw)
	if err := json.Unmarshal(b, &pending); err != nil {
		t.Fatal(err)
	}
	if pending.Status != "building" || pending.Window != "24h" || pending.StartedAt == "" {
		t.Fatalf("pending answer: %+v", pending)
	}
	if _, ok := raw["rows"]; ok {
		t.Fatal("a building answer must not look like an (empty) report")
	}
	release()
	s.scopeAudit.waitIdle()
	code, raw = getAudit(t, s, "24h")
	if code != 200 {
		t.Fatalf("after the build: status %d: %v", code, raw)
	}
	r := decodeAudit(t, raw)
	if len(r.Rows) != 1 || r.Rows[0].Forwarded != 4000 {
		t.Fatalf("report: %+v", r.Rows)
	}
	if _, ok := raw["ageSeconds"]; !ok || r.AgeSeconds < 0 || r.Refreshing {
		t.Fatalf("age/refreshing: %s %v", raw["ageSeconds"], r.Refreshing)
	}
}

// AC: the background build is not cut at the old 20 s request limit; its own
// limit is longer, and a request never waits longer than requestWait.
func TestScopeAudit1455BuildLimitIsLongerThanTheOldRequestLimit(t *testing.T) {
	if scopeAuditBuildTimeout <= 20*time.Second {
		t.Fatalf("scopeAuditBuildTimeout=%v must exceed the old 20s request limit", scopeAuditBuildTimeout)
	}
	if scopeAuditRequestWait >= 20*time.Second {
		t.Fatalf("scopeAuditRequestWait=%v must stay well below the old 20s limit", scopeAuditRequestWait)
	}
	s := slowAuditFixture(t, 10)
	s.scopeAudit.requestWait = 50 * time.Millisecond
	release, wait := holdBuild(t)
	s.scopeAudit.buildHook = wait
	start := time.Now()
	if code, _ := getAudit(t, s, "24h"); code != 202 {
		t.Fatalf("status %d", code)
	}
	if took := time.Since(start); took > 2*time.Second {
		t.Fatalf("request waited %v for a build", took)
	}
	release()
	s.scopeAudit.waitIdle()
}

// AC: one build per window, however many visitors arrive while it runs.
func TestScopeAudit1455SingleFlightPerWindow(t *testing.T) {
	s := slowAuditFixture(t, 10)
	s.scopeAudit.requestWait = time.Millisecond
	var builds atomic.Int32
	release, wait := holdBuild(t)
	s.scopeAudit.buildHook = func() { builds.Add(1); wait() }
	var wg sync.WaitGroup
	for i := 0; i < 16; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			w := httptest.NewRecorder()
			s.handleScopeAudit(w, httptest.NewRequest("GET", "/api/scope-audit?window=24h", nil))
			if w.Code != 202 {
				t.Errorf("status %d", w.Code)
			}
		}()
	}
	wg.Wait()
	release()
	s.scopeAudit.waitIdle()
	if n := builds.Load(); n != 1 {
		t.Fatalf("builds=%d, want 1", n)
	}
	// The other windows are their own slots, still bounded to three.
	s.scopeAudit.buildHook = func() { builds.Add(1) }
	for _, w := range []string{"1h", "7d", "24h", "1h"} {
		getAudit(t, s, w)
	}
	s.scopeAudit.waitIdle()
	s.scopeAudit.mu.Lock()
	slots := len(s.scopeAudit.slots)
	s.scopeAudit.mu.Unlock()
	if slots != 3 {
		t.Fatalf("slots=%d, want 3", slots)
	}
	if code, _ := getAudit(t, s, "30d"); code != 400 {
		t.Fatal("an unknown window must be rejected before it gets a slot")
	}
}

// AC: a failed or cut-short refresh never replaces a finished report, and the
// served report keeps its own generatedAt and an age that keeps growing.
func TestScopeAudit1455FailedRefreshKeepsFinishedReportAndItsAge(t *testing.T) {
	s := slowAuditFixture(t, 50)
	if code, _ := getAudit(t, s, "24h"); code != 200 {
		t.Fatal("first build")
	}
	s.scopeAudit.mu.Lock()
	slot := s.scopeAudit.slots["24h"]
	old := slot.report
	slot.at = slot.at.Add(-10 * time.Minute) // built ten minutes ago
	slot.finishedAt = slot.finishedAt.Add(-10 * time.Minute)
	s.scopeAudit.mu.Unlock()
	// The refresh is cut short by its limit, exactly as on a starved server.
	s.scopeAudit.buildTimeout = time.Nanosecond
	code, raw := getAudit(t, s, "24h")
	if code != 200 {
		t.Fatalf("status %d: %v", code, raw)
	}
	r := decodeAudit(t, raw)
	if r.GeneratedAt != old.GeneratedAt {
		t.Fatalf("generatedAt changed: %s -> %s", old.GeneratedAt, r.GeneratedAt)
	}
	if r.AgeSeconds < 600 {
		t.Fatalf("ageSeconds=%d, want >= 600: an old report must not look fresh", r.AgeSeconds)
	}
	if r.RefreshError == "" || r.Refreshing {
		t.Fatalf("refresh failure not reported: %+v", raw)
	}
	s.scopeAudit.mu.Lock()
	kept := s.scopeAudit.slots["24h"].report
	s.scopeAudit.mu.Unlock()
	if kept != old {
		t.Fatal("a failed build replaced the finished report")
	}
}

// AC: with no finished report, a failed build is a clear error; it is not
// retried on every visit (the cool-down), and the next build after the
// cool-down can still succeed.
func TestScopeAudit1455FailedFirstBuildErrorsWithCooldown(t *testing.T) {
	s := slowAuditFixture(t, 50)
	var builds atomic.Int32
	s.scopeAudit.buildHook = func() { builds.Add(1) }
	s.scopeAudit.buildTimeout = time.Nanosecond
	code, raw := getAudit(t, s, "24h")
	if code != 500 || string(raw["error"]) == "" {
		t.Fatalf("status %d: %v", code, raw)
	}
	if code, _ := getAudit(t, s, "24h"); code != 500 || builds.Load() != 1 {
		t.Fatalf("status %d, builds %d: a failure must not start a build on every visit", code, builds.Load())
	}
	s.scopeAudit.buildTimeout = 0
	s.scopeAudit.mu.Lock()
	s.scopeAudit.slots["24h"].failedAt = time.Now().Add(-scopeAuditRetryAfter - time.Second)
	s.scopeAudit.mu.Unlock()
	if code, _ := getAudit(t, s, "24h"); code != 200 || builds.Load() != 2 {
		t.Fatalf("status %d, builds %d after the cool-down", code, builds.Load())
	}
}

// AC: a stale report is served at once while a newer one is built; the answer
// says so, and the finished refresh replaces it with a newer generatedAt.
func TestScopeAudit1455StaleReportServedWhileRefreshing(t *testing.T) {
	s := slowAuditFixture(t, 50)
	getAudit(t, s, "24h")
	s.scopeAudit.mu.Lock()
	slot := s.scopeAudit.slots["24h"]
	slot.at = slot.at.Add(-time.Hour)
	slot.finishedAt = slot.finishedAt.Add(-time.Hour)
	old := slot.report.GeneratedAt
	oldReport := slot.report
	s.scopeAudit.mu.Unlock()
	release, wait := holdBuild(t)
	s.scopeAudit.buildHook = wait
	// With the production wait: two visits during one slow refresh.
	var r ScopeAuditResponse
	var code int
	var raw map[string]json.RawMessage
	for visit := 1; visit <= 2; visit++ {
		start := time.Now()
		code, raw = getAudit(t, s, "24h")
		took := time.Since(start)
		r = decodeAudit(t, raw)
		if code != 200 || !r.Refreshing || r.AgeSeconds < 3600 {
			t.Fatalf("visit %d: status %d refreshing %v age %d", visit, code, r.Refreshing, r.AgeSeconds)
		}
		if took > scopeAuditRequestWait/2 {
			t.Fatalf("visit %d waited %v for the old report", visit, took)
		}
	}
	release()
	s.scopeAudit.waitIdle()
	s.scopeAudit.buildHook = nil
	_, raw = getAudit(t, s, "24h")
	r = decodeAudit(t, raw)
	if r.Refreshing || r.AgeSeconds > 60 {
		t.Fatalf("refresh not served: refreshing %v age %d", r.Refreshing, r.AgeSeconds)
	}
	s.scopeAudit.mu.Lock()
	replaced := s.scopeAudit.slots["24h"].report != oldReport
	s.scopeAudit.mu.Unlock()
	// generatedAt has second resolution, so it may equal the old one here.
	if !replaced || r.GeneratedAt == "" || r.GeneratedAt < old {
		t.Fatalf("refresh not kept: replaced %v, generatedAt %q vs %q", replaced, r.GeneratedAt, old)
	}
}

// AC: cmd/server never builds under the packet store lock; the audit reads
// only the read-only DB connection, so it finishes while the lock is held.
func TestScopeAudit1455BuildDoesNotTakeTheStoreLock(t *testing.T) {
	s := slowAuditFixture(t, 50)
	if s.store == nil {
		t.Skip("no store")
	}
	s.store.mu.Lock()
	defer s.store.mu.Unlock()
	done := make(chan int, 1)
	go func() { // no t.Fatal off the test goroutine
		w := httptest.NewRecorder()
		s.handleScopeAudit(w, httptest.NewRequest("GET", "/api/scope-audit?window=24h", nil))
		done <- w.Code
	}()
	select {
	case code := <-done:
		if code != 200 {
			t.Fatalf("status %d", code)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("the audit build blocked on the packet store lock")
	}
}

// BenchmarkScopeAudit1455KeptReport measures what one kept report costs:
// the declarations audit keeps at most three (one per window).
func BenchmarkScopeAudit1455KeptReport(b *testing.B) {
	rows := make([]ScopeAuditRow, 2000)
	for i := range rows {
		age := int64(3600)
		rows[i] = ScopeAuditRow{PublicKey: fmt.Sprintf("%064x", i), Name: "relay name here", Role: "repeater", ConfiguredScope: "dk,dk-nord,*", ConfiguredScopeAt: time.Now().UTC().Format(time.RFC3339),
			DeclaredScopes: []string{"dk", "dk-nord"}, AllowsUnscoped: true, DeclarationAgeSeconds: &age,
			ObservedScopes: []ScopeAuditCount{{Name: "dk", Count: 60}, {Name: "dk-syd", Count: 3}}, NotObserved: []string{}, InsufficientEvidence: []string{"dk-nord"}, UndeclaredObserved: []string{"dk-syd"}, Forwarded: 60, Status: "findings"}
	}
	var before, after runtime.MemStats
	var kept []*ScopeAuditResponse
	for i := 0; i < b.N; i++ {
		// Neither the previous report nor pooled buffers (sync.Pool keeps a
		// victim cache for one GC) may be freed inside the measurement.
		kept = nil
		runtime.GC()
		runtime.GC()
		runtime.ReadMemStats(&before)
		r := &ScopeAuditResponse{Window: "24h", Rows: make([]ScopeAuditRow, len(rows))}
		copy(r.Rows, rows)
		for j := range r.Rows {
			row := &r.Rows[j]
			row.PublicKey = fmt.Sprintf("%064x", j+i)
			row.DeclaredScopes = append([]string(nil), row.DeclaredScopes...)
			row.ObservedScopes = append([]ScopeAuditCount(nil), row.ObservedScopes...)
			row.InsufficientEvidence = append([]string(nil), row.InsufficientEvidence...)
			row.UndeclaredObserved = append([]string(nil), row.UndeclaredObserved...)
		}
		kept = append(kept, r)
		runtime.GC()
		runtime.ReadMemStats(&after)
		b.ReportMetric(float64(int64(after.HeapAlloc)-int64(before.HeapAlloc)), "heap-B/report")
	}
	body, _ := json.Marshal(kept[0])
	b.ReportMetric(float64(len(body)), "json-B/report")
	runtime.KeepAlive(kept)
}

// Review fix: the TTL counts from when a build finished, not from its window
// end. A build slower than the TTL (the small server of #1455) must not be
// restarted by the next visit, or an open page would chain builds back to back.
func TestScopeAudit1455SlowBuildIsNotRestartedAtOnce(t *testing.T) {
	s := slowAuditFixture(t, 50)
	getAudit(t, s, "24h")
	s.scopeAudit.mu.Lock()
	slot := s.scopeAudit.slots["24h"]
	slot.at = slot.at.Add(-90 * time.Second) // the build took 90 s and just finished
	s.scopeAudit.mu.Unlock()
	var builds atomic.Int32
	s.scopeAudit.buildHook = func() { builds.Add(1) }
	code, raw := getAudit(t, s, "24h")
	r := decodeAudit(t, raw)
	if code != 200 || builds.Load() != 0 || r.Refreshing {
		t.Fatalf("status %d, builds %d, refreshing %v: a just-finished report was rebuilt", code, builds.Load(), r.Refreshing)
	}
	if r.AgeSeconds < 90 {
		t.Fatalf("ageSeconds=%d: the age still counts from the window end", r.AgeSeconds)
	}
}

// Review fix: a panicking build is a failed build, not a crashed server, and
// a build that returns no report and no error is a failure too.
func TestScopeAudit1455PanicAndEmptyBuildAreFailures(t *testing.T) {
	var b scopeAuditBuilder[ScopeAuditResponse]
	t.Cleanup(b.waitIdle)
	v := b.serve(context.Background(), "24h", func(context.Context, time.Time) (*ScopeAuditResponse, error) { panic("boom") })
	if v.report != nil || v.building || !v.failed || !strings.Contains(v.lastErr, "panicked: boom") {
		t.Fatalf("panic: %+v", v)
	}
	v = b.serve(context.Background(), "1h", func(context.Context, time.Time) (*ScopeAuditResponse, error) { return nil, nil })
	if v.report != nil || v.building || !v.failed || !strings.Contains(v.lastErr, "no report") {
		t.Fatalf("nil report: %+v", v)
	}
}

// The age counts from the window end, not from when a slow build finished.
func TestScopeAudit1455AgeCountsFromTheWindowEnd(t *testing.T) {
	var b scopeAuditBuilder[ScopeAuditResponse]
	t.Cleanup(b.waitIdle)
	var windowEnd, built time.Time
	v := b.serve(context.Background(), "24h", func(_ context.Context, now time.Time) (*ScopeAuditResponse, error) {
		windowEnd = now
		time.Sleep(20 * time.Millisecond)
		built = time.Now()
		return &ScopeAuditResponse{}, nil
	})
	if v.report == nil || !v.at.Equal(windowEnd) || !v.at.Before(built) {
		t.Fatalf("at %v, window end %v, built %v", v.at, windowEnd, built)
	}
}

// A refresh that succeeds clears the failure of the one before it.
func TestScopeAudit1455SuccessClearsRefreshError(t *testing.T) {
	s := slowAuditFixture(t, 10)
	getAudit(t, s, "24h")
	expire := func() {
		s.scopeAudit.mu.Lock()
		defer s.scopeAudit.mu.Unlock()
		slot := s.scopeAudit.slots["24h"]
		slot.finishedAt = slot.finishedAt.Add(-time.Hour)
		if !slot.failedAt.IsZero() {
			slot.failedAt = slot.failedAt.Add(-time.Hour)
		}
	}
	expire()
	s.scopeAudit.buildTimeout = time.Nanosecond
	getAudit(t, s, "24h")
	s.scopeAudit.waitIdle()
	if _, raw := getAudit(t, s, "24h"); decodeAudit(t, raw).RefreshError == "" {
		t.Fatal("the failed refresh is not reported")
	}
	expire()
	s.scopeAudit.buildTimeout = 0
	getAudit(t, s, "24h")
	s.scopeAudit.waitIdle()
	if code, raw := getAudit(t, s, "24h"); code != 200 || decodeAudit(t, raw).RefreshError != "" {
		t.Fatalf("status %d, still reports %s", code, raw["refreshError"])
	}
}
