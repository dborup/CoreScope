package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http/httptest"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// #1469: the Transport view of Scope Audit is built in the background like
// the declarations view (#1455), one build per window and region at a time,
// with a bounded number of kept scans and of builds running at once.

// slowTransportFixture is a transport fixture with n transport-flood packets
// forwarded through one repeater. Tests hold a build open with buildHook (or
// cut it short with buildTimeout) to stand in for a small, slow server.
func slowTransportFixture(t *testing.T, n int) *transportFix {
	t.Helper()
	f := transportFixture(t)
	dk := "dk"
	f.node(transportPKA, "relay", strp("dk"))
	f.forward(n, 0, &dk, `["a10000"]`, 1, f.now)
	return f
}

func getTransport(t *testing.T, s *Server, query string) (int, map[string]json.RawMessage) {
	t.Helper()
	w := httptest.NewRecorder()
	s.handleScopeTransport(w, httptest.NewRequest("GET", "/api/scope-audit/transport?"+query, nil))
	var raw map[string]json.RawMessage
	if err := json.Unmarshal(w.Body.Bytes(), &raw); err != nil {
		t.Fatalf("status %d, body %q: %v", w.Code, w.Body.String(), err)
	}
	if w.Code == 202 && w.Header().Get("Retry-After") == "" {
		t.Fatal("a 202 answer needs a Retry-After header")
	}
	return w.Code, raw
}

func decodeTransport(t *testing.T, raw map[string]json.RawMessage) ScopeTransportResponse {
	t.Helper()
	b, _ := json.Marshal(raw)
	var r ScopeTransportResponse
	if err := json.Unmarshal(b, &r); err != nil {
		t.Fatal(err)
	}
	return r
}

func decodePending(t *testing.T, raw map[string]json.RawMessage) ScopeAuditPending {
	t.Helper()
	b, _ := json.Marshal(raw)
	var p ScopeAuditPending
	if err := json.Unmarshal(b, &p); err != nil {
		t.Fatal(err)
	}
	if _, ok := raw["rows"]; ok {
		t.Fatal("a pending answer must not look like an (empty) scan")
	}
	return p
}

func transportSlots(s *Server) int {
	s.scopeTransport.mu.Lock()
	defer s.scopeTransport.mu.Unlock()
	return len(s.scopeTransport.slots)
}

// AC (the fault): a scan slower than the request no longer fails it and is
// no longer thrown away. The first visit answers 202 building in the
// declarations view's shape, the build keeps going, and the next visit is
// served the finished scan with its age; it is built once.
func TestScopeTransport1469SlowBuildAnswersBuildingThenServesScan(t *testing.T) {
	f := slowTransportFixture(t, 40)
	s := f.s
	s.scopeTransport.requestWait = time.Millisecond
	var builds atomic.Int32
	release, wait := holdBuild(t)
	s.scopeTransport.buildHook = func() { builds.Add(1); wait() }
	for visit := 1; visit <= 3; visit++ {
		code, raw := getTransport(t, s, "window=24h&scope=dk")
		if code != 202 {
			t.Fatalf("visit %d: status %d, want 202 (building): %v", visit, code, raw)
		}
		p := decodePending(t, raw)
		if p.Status != "building" || p.Window != "24h" || p.StartedAt == "" || p.RetryAfterSeconds <= 0 {
			t.Fatalf("visit %d: pending answer %+v", visit, p)
		}
	}
	release()
	s.scopeTransport.waitIdle()
	code, raw := getTransport(t, s, "window=24h&scope=dk")
	if code != 200 {
		t.Fatalf("after the build: status %d: %v", code, raw)
	}
	r := decodeTransport(t, raw)
	if len(r.Rows) != 1 || r.Rows[0].Forwarded != 40 || r.Rows[0].Evidence != "carrier" {
		t.Fatalf("scan: %+v", r.Rows)
	}
	if _, ok := raw["ageSeconds"]; !ok || r.AgeSeconds < 0 || r.Refreshing || r.RefreshError != "" {
		t.Fatalf("age/refreshing: %s %v %q", raw["ageSeconds"], r.Refreshing, r.RefreshError)
	}
	if n := builds.Load(); n != 1 {
		t.Fatalf("builds=%d, want 1: visits during a build must not start another", n)
	}
}

// AC: a build cut short by its limit (the #1455 reproduction with a low
// limit) is a clear error and is not started again on every visit.
func TestScopeTransport1469LowLimitDoesNotRebuildOnEveryVisit(t *testing.T) {
	f := slowTransportFixture(t, 40)
	s := f.s
	var builds atomic.Int32
	s.scopeTransport.buildHook = func() { builds.Add(1) }
	s.scopeTransport.buildTimeout = time.Nanosecond
	for visit := 1; visit <= 3; visit++ {
		code, raw := getTransport(t, s, "window=24h")
		if code != 500 || !strings.Contains(string(raw["error"]), "transport") {
			t.Fatalf("visit %d: status %d: %v", visit, code, raw)
		}
	}
	if n := builds.Load(); n != 1 {
		t.Fatalf("builds=%d, want 1 during the cool-down", n)
	}
	s.scopeTransport.buildTimeout = 0
	s.scopeTransport.mu.Lock()
	for _, slot := range s.scopeTransport.slots {
		slot.failedAt = time.Now().Add(-scopeAuditRetryAfter - time.Second)
	}
	s.scopeTransport.mu.Unlock()
	if code, raw := getTransport(t, s, "window=24h"); code != 200 || builds.Load() != 2 {
		t.Fatalf("after the cool-down: status %d, builds %d: %v", code, builds.Load(), raw)
	}
}

// AC: the background build has its own, longer limit than the old 20 s
// request limit, and a request never waits that long.
func TestScopeTransport1469UsesTheBackgroundBuildLimit(t *testing.T) {
	f := slowTransportFixture(t, 5)
	s := f.s
	if s.scopeTransport.buildTimeout != 0 || scopeAuditBuildTimeout <= 20*time.Second {
		t.Fatalf("buildTimeout %v / %v: the transport build must use the background limit", s.scopeTransport.buildTimeout, scopeAuditBuildTimeout)
	}
	var deadline time.Duration
	s.scopeTransport.requestWait = 50 * time.Millisecond
	release, wait := holdBuild(t)
	s.scopeTransport.buildHook = wait
	start := time.Now()
	if code, _ := getTransport(t, s, "window=24h"); code != 202 {
		t.Fatalf("status %d", code)
	}
	if took := time.Since(start); took > 2*time.Second {
		t.Fatalf("request waited %v for a build", took)
	}
	release()
	s.scopeTransport.waitIdle()
	// The build function itself sees the background deadline.
	var b scopeAuditBuilder[ScopeAuditResponse]
	t.Cleanup(b.waitIdle)
	b.serve(context.Background(), "k", func(ctx context.Context, _ time.Time) (*ScopeAuditResponse, error) {
		d, _ := ctx.Deadline()
		deadline = time.Until(d)
		return &ScopeAuditResponse{}, nil
	})
	if deadline <= 20*time.Second {
		t.Fatalf("build deadline %v, want the %v background limit", deadline, scopeAuditBuildTimeout)
	}
}

// AC: one build per window and region, however many visitors arrive, and one
// scan still serves every scope.
func TestScopeTransport1469SingleFlightPerKeyServesEveryScope(t *testing.T) {
	f := slowTransportFixture(t, 10)
	s := f.s
	s.scopeTransport.requestWait = time.Millisecond
	var builds atomic.Int32
	release, wait := holdBuild(t)
	s.scopeTransport.buildHook = func() { builds.Add(1); wait() }
	var wg sync.WaitGroup
	for i := 0; i < 16; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			// Equal regions in any spelling, any scope: one key.
			q := []string{"window=24h&region=CPH&scope=dk", "window=24h&region=cph,%20CPH&scope=eu", "window=24h&region=cph"}[i%3]
			w := httptest.NewRecorder()
			s.handleScopeTransport(w, httptest.NewRequest("GET", "/api/scope-audit/transport?"+q, nil))
			if w.Code != 202 {
				t.Errorf("status %d", w.Code)
			}
		}(i)
	}
	wg.Wait()
	release()
	s.scopeTransport.waitIdle()
	if n := builds.Load(); n != 1 {
		t.Fatalf("builds=%d, want 1", n)
	}
	for _, scope := range []string{"dk", "eu", ""} {
		code, raw := getTransport(t, s, "window=24h&region=CPH&scope="+scope)
		if r := decodeTransport(t, raw); code != 200 || r.Scope != scope || len(r.Rows) != 1 {
			t.Fatalf("scope %q: status %d %+v", scope, code, r)
		}
	}
	if n := builds.Load(); n != 1 {
		t.Fatalf("builds=%d after other scopes, want 1", n)
	}
}

// AC: a client cannot start many builds. Distinct regions are distinct keys,
// but at most scopeTransportMaxBuilds run at once; the rest answer 202
// queued without starting anything, and are built on a later visit.
func TestScopeTransport1469BuildsAtOnceAreBounded(t *testing.T) {
	f := slowTransportFixture(t, 5)
	s := f.s
	s.scopeTransport.requestWait = time.Millisecond
	var builds atomic.Int32
	release, wait := holdBuild(t)
	s.scopeTransport.buildHook = func() { builds.Add(1); wait() }
	statuses := map[string]int{}
	for i := 0; i < scopeTransportMaxBuilds+4; i++ {
		knownTransportRegions(s, fmt.Sprintf("R%02d", i)) // #1521: unknown codes are refused
		code, raw := getTransport(t, s, fmt.Sprintf("window=24h&region=R%02d", i))
		if code != 202 {
			t.Fatalf("region %d: status %d", i, code)
		}
		statuses[decodePending(t, raw).Status]++
	}
	if n := builds.Load(); n != scopeTransportMaxBuilds {
		t.Fatalf("builds=%d, want at most %d at once", n, scopeTransportMaxBuilds)
	}
	if statuses["building"] != scopeTransportMaxBuilds || statuses["queued"] != 4 {
		t.Fatalf("statuses %v", statuses)
	}
	// A queued key takes no slot: it cannot push a kept scan out.
	if n := transportSlots(s); n != scopeTransportMaxBuilds {
		t.Fatalf("slots=%d, want %d", n, scopeTransportMaxBuilds)
	}
	release()
	s.scopeTransport.waitIdle()
	s.scopeTransport.buildHook = func() { builds.Add(1) }
	s.scopeTransport.requestWait = 0 // the default wait: 1 ms lost this quick build now and then (#1521)
	code, raw := getTransport(t, s, fmt.Sprintf("window=24h&region=R%02d", scopeTransportMaxBuilds+3))
	if code != 200 {
		t.Fatalf("queued region after the builds ended: status %d %v", code, raw)
	}
	if r := decodeTransport(t, raw); len(r.Region) != 1 || r.Region[0] != fmt.Sprintf("R%02d", scopeTransportMaxBuilds+3) {
		t.Fatalf("region %v", r.Region)
	}
}

// AC: the number of kept scans is bounded however many regions are asked
// for; the least recently used finished scan goes first.
func TestScopeTransport1469KeptScansAreBounded(t *testing.T) {
	f := slowTransportFixture(t, 5)
	s := f.s
	var builds atomic.Int32
	s.scopeTransport.buildHook = func() { builds.Add(1) }
	getTransport(t, s, "window=24h") // the all-observers scan
	for i := 0; i < 3*scopeTransportMaxScans; i++ {
		knownTransportRegions(s, fmt.Sprintf("R%02d", i)) // #1521: unknown codes are refused
		if code, raw := getTransport(t, s, fmt.Sprintf("window=1h&region=R%02d", i)); code != 200 {
			t.Fatalf("region %d: status %d %v", i, code, raw)
		}
		if i%2 == 0 {
			getTransport(t, s, "window=24h") // kept in use: never the least recent
		}
		if n := transportSlots(s); n > scopeTransportMaxScans {
			t.Fatalf("slots=%d, max %d", n, scopeTransportMaxScans)
		}
	}
	before := builds.Load()
	if code, _ := getTransport(t, s, "window=24h"); code != 200 || builds.Load() != before {
		t.Fatal("the scan in use was evicted")
	}
	if code, _ := getTransport(t, s, "window=1h&region=R00"); code != 200 || builds.Load() != before+1 {
		t.Fatal("the least recently used scan was kept")
	}
}

// A running build is never evicted, even when every slot is busy: the
// request answers queued instead (generic builder, no build bound).
func TestScopeTransport1469RunningBuildIsNeverEvicted(t *testing.T) {
	b := scopeAuditBuilder[ScopeAuditResponse]{maxSlots: 1, requestWait: time.Millisecond}
	t.Cleanup(b.waitIdle) // before holdBuild: cleanups run last in, first out
	release, wait := holdBuild(t)
	build := func(context.Context, time.Time) (*ScopeAuditResponse, error) {
		wait()
		return &ScopeAuditResponse{}, nil
	}
	if v := b.serve(context.Background(), "a", build); !v.building {
		t.Fatalf("a: %+v", v)
	}
	if v := b.serve(context.Background(), "b", build); !v.queued || v.building || v.report != nil {
		t.Fatalf("b: %+v, want queued", v)
	}
	b.mu.Lock()
	_, kept := b.slots["a"]
	n := len(b.slots)
	b.mu.Unlock()
	if !kept || n != 1 {
		t.Fatalf("slots %d, a kept %v", n, kept)
	}
	release()
	b.waitIdle()
	if v := b.serve(context.Background(), "b", func(context.Context, time.Time) (*ScopeAuditResponse, error) { return &ScopeAuditResponse{}, nil }); v.report == nil {
		t.Fatalf("b after a finished: %+v", v)
	}
}

// AC: a stale scan is served at once while a newer one is built, says so, and
// a failed refresh keeps it with its age and the reason.
func TestScopeTransport1469StaleScanServedAndFailedRefreshKept(t *testing.T) {
	f := slowTransportFixture(t, 20)
	s := f.s
	getTransport(t, s, "window=24h&scope=dk")
	age := func(d time.Duration) *scopeTransportScan {
		s.scopeTransport.mu.Lock()
		defer s.scopeTransport.mu.Unlock()
		slot := s.scopeTransport.slots["24h|"]
		slot.at, slot.finishedAt = slot.at.Add(-d), slot.finishedAt.Add(-d)
		return slot.report
	}
	old := age(10 * time.Minute)
	release, wait := holdBuild(t)
	s.scopeTransport.buildHook = wait
	start := time.Now()
	code, raw := getTransport(t, s, "window=24h&scope=dk")
	r := decodeTransport(t, raw)
	if code != 200 || !r.Refreshing || r.AgeSeconds < 600 || len(r.Rows) != 1 {
		t.Fatalf("stale: status %d refreshing %v age %d rows %d", code, r.Refreshing, r.AgeSeconds, len(r.Rows))
	}
	if took := time.Since(start); took > scopeAuditRequestWait/2 {
		t.Fatalf("waited %v for a stale scan", took)
	}
	release()
	s.scopeTransport.waitIdle()
	s.scopeTransport.buildHook = nil
	age(10 * time.Minute)
	s.scopeTransport.buildTimeout = time.Nanosecond
	getTransport(t, s, "window=24h")
	s.scopeTransport.waitIdle()
	code, raw = getTransport(t, s, "window=24h&scope=dk")
	r = decodeTransport(t, raw)
	if code != 200 || r.RefreshError == "" || r.Refreshing || r.AgeSeconds < 600 || len(r.Rows) != 1 {
		t.Fatalf("failed refresh: status %d %+v", code, raw)
	}
	s.scopeTransport.mu.Lock()
	replaced := s.scopeTransport.slots["24h|"].report == old
	s.scopeTransport.mu.Unlock()
	if replaced {
		t.Fatal("the successful refresh before the failure was not kept")
	}
}

// AC: the 200 answer stays compatible: every field an older client reads is
// still there, the #1455 age fields are added, and identity visibility is
// still applied on every serve of a kept scan.
func TestScopeTransport1469Compatible200(t *testing.T) {
	f := slowTransportFixture(t, 5)
	f.node(transportPKB, "private-relay", nil)
	dk := "dk"
	f.forward(5, 0, &dk, `["b20000"]`, 1, f.now)
	code, raw := getTransport(t, f.s, "window=24h&scope=dk")
	if code != 200 {
		t.Fatalf("status %d", code)
	}
	var keys []string
	for k := range raw {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	want := []string{"ageSeconds", "coverage", "generatedAt", "minForwarded", "population", "refreshing", "region", "rows", "scope", "scopes", "scopesTruncated", "since", "summary", "truncated", "window"}
	if strings.Join(keys, ",") != strings.Join(want, ",") {
		t.Fatalf("keys %v, want %v", keys, want)
	}
	if r := decodeTransport(t, raw); len(r.Rows) != 2 {
		t.Fatalf("rows %d", len(r.Rows))
	}
	f.s.cfg.SetHiddenNamePrefixes([]string{"private-"})
	_, raw = getTransport(t, f.s, "window=24h&scope=dk")
	if r := decodeTransport(t, raw); len(r.Rows) != 1 || r.Summary.Total != 1 || r.Rows[0].PublicKey != transportPKA {
		t.Fatalf("hidden node served from the kept scan: %+v", r.Rows)
	}
}

// Requests are validated before they can take a slot or start a build.
func TestScopeTransport1469InvalidRequestsTakeNoSlot(t *testing.T) {
	f := slowTransportFixture(t, 5)
	codes := make([]string, scopeTransportMaxRegionCodes+1)
	for i := range codes {
		codes[i] = fmt.Sprintf("R%02d", i)
	}
	for _, q := range []string{"window=30d", "region=" + strings.Join(codes, ","), "scope=*"} {
		if code, _ := getTransport(t, f.s, q); code != 400 {
			t.Fatalf("%s: status %d", q, code)
		}
	}
	if n := transportSlots(f.s); n != 0 {
		t.Fatalf("slots=%d after invalid requests", n)
	}
}

// AC: the transport build reads only the read-only DB connection, never the
// packet store lock.
func TestScopeTransport1469BuildDoesNotTakeTheStoreLock(t *testing.T) {
	f := slowTransportFixture(t, 5)
	s := f.s
	if s.store == nil {
		t.Skip("no store")
	}
	s.store.mu.Lock()
	defer s.store.mu.Unlock()
	done := make(chan int, 1)
	go func() {
		w := httptest.NewRecorder()
		s.handleScopeTransport(w, httptest.NewRequest("GET", "/api/scope-audit/transport?window=24h", nil))
		done <- w.Code
	}()
	select {
	case code := <-done:
		if code != 200 {
			t.Fatalf("status %d", code)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("the transport build blocked on the packet store lock")
	}
}
