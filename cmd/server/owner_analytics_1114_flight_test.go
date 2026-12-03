package main

// #1114 — the owners pass's singleflight (review "CS-Testmachine3 PR#1115"
// R1 and R3): a panic in the build is a 500 for that request, not a server
// crash, and a request after a visibility or epoch change never joins a
// build started under the old key.

import (
	"bytes"
	"context"
	"log"
	"net/http"
	"os"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// R1: singleflight re-panics a panicking build on a goroutine of its own,
// where net/http's per-request recovery does not reach; without the recover
// in the flight closure this test binary dies.
func TestOwnerAnalytics1114_BuildPanicIsAnError(t *testing.T) {
	o := ownersFixture1114(t)
	var logs bytes.Buffer
	log.SetOutput(&logs)
	t.Cleanup(func() { log.SetOutput(os.Stderr) })
	var builds atomic.Int32
	ownerAnalyticsBuildHook = func() {
		if builds.Add(1) == 1 {
			panic("probe-1114")
		}
	}
	t.Cleanup(func() { ownerAnalyticsBuildHook = nil })

	if w := o.get("/api/analytics/owners"); w.Code != http.StatusInternalServerError {
		t.Fatalf("a panicking build: %d %s, want 500", w.Code, w.Body)
	} else if strings.Contains(w.Body.String(), "probe-1114") {
		t.Fatalf("the panic value reached the client: %s", w.Body)
	}
	if n := strings.Count(logs.String(), "probe-1114"); n != 1 {
		t.Fatalf("the panic was logged %d times, want once: %q", n, logs.String())
	}
	// The server survived, nothing was cached, and the next request rebuilds.
	got, _ := o.owners("")
	if !got.Enabled || got.Totals.Links == 0 {
		t.Fatalf("after the panic: %+v", got.Totals)
	}
	if b := builds.Load(); b != 2 {
		t.Fatalf("%d builds, want 2 (the panic, then the rebuild)", b)
	}
}

// R3: the flight is keyed on the cache key. A build under key A is held;
// the claim epoch changes (key B); a new request must not join A's flight
// but get a pass built under B. A's late result must not evict B's pass.
func TestOwnerAnalytics1114_FlightKeyedOnCacheKey(t *testing.T) {
	o := ownersFixture1114(t)
	var builds atomic.Int32
	release := make(chan struct{})
	ownerAnalyticsBuildHook = func() {
		if builds.Add(1) == 1 {
			<-release
		}
	}
	t.Cleanup(func() { ownerAnalyticsBuildHook = nil })
	released := false
	defer func() {
		if !released {
			close(release)
		}
	}()

	type result struct {
		p   *ownerAnalyticsPass
		err error
	}
	first := make(chan result, 1)
	go func() {
		p, err := o.srv.ownerAnalytics(context.Background())
		first <- result{p, err}
	}()
	deadline := time.Now().Add(5 * time.Second)
	for builds.Load() == 0 && time.Now().Before(deadline) {
		time.Sleep(time.Millisecond)
	}
	if builds.Load() != 1 {
		t.Fatal("the first build did not start")
	}

	o.claims.invalidateOwners() // key A → key B
	second := make(chan result, 1)
	go func() {
		p, err := o.srv.ownerAnalytics(context.Background())
		second <- result{p, err}
	}()
	var b result
	select {
	case b = <-second:
	case <-time.After(3 * time.Second):
		t.Fatal("the request after the key change joined the build started under the old key")
	}
	if b.err != nil || b.p == nil {
		t.Fatalf("pass under key B: %v", b.err)
	}
	if n := builds.Load(); n != 2 {
		t.Fatalf("%d builds, want 2", n)
	}

	close(release)
	released = true
	a := <-first
	if a.err != nil || a.p == nil {
		t.Fatalf("pass under key A: %v", a.err)
	}
	if a.p == b.p {
		t.Fatal("the request under key B got the pass built under key A")
	}
	// A's build finished last; the cache still holds B's pass.
	p, err := o.srv.ownerAnalytics(context.Background())
	if err != nil || p != b.p {
		t.Fatalf("after A finished: same pass %v (%v), want B's cached pass", p == b.p, err)
	}
	if n := builds.Load(); n != 2 {
		t.Fatalf("%d builds, want 2: the old key's late pass evicted the current one", n)
	}
}
