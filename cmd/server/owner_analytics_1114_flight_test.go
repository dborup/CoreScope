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

// R1 on the admin route (review "CS-Testmachine1 PR#1134" F3): the summary
// reads the same pass, so a panicking build is a generic 500 there too, and
// the panic is logged once (by the flight, with its stack), not again by the
// handler.
func TestOwnerAnalytics1114_BuildPanicIsAnErrorOnTheAdminRoute(t *testing.T) {
	o := ownersFixture1114(t)
	var logs bytes.Buffer
	log.SetOutput(&logs)
	t.Cleanup(func() { log.SetOutput(os.Stderr) })
	var builds atomic.Int32
	ownerAnalyticsBuildHook = func() {
		if builds.Add(1) == 1 {
			panic("probe-1114-admin")
		}
	}
	t.Cleanup(func() { ownerAnalyticsBuildHook = nil })

	code, body, _ := o.adminGet(claimAdminKey)
	if code != http.StatusInternalServerError {
		t.Fatalf("a panicking build: %d %s, want 500", code, body)
	} else if strings.Contains(body, "probe-1114") || !strings.Contains(body, "owner summary unavailable") {
		t.Fatalf("want the generic error text only: %s", body)
	}
	if n := strings.Count(logs.String(), "probe-1114-admin"); n != 1 {
		t.Fatalf("the panic was logged %d times, want once: %q", n, logs.String())
	}
	// The server survived and the next request rebuilds.
	if got := o.admin(); !got.Enabled || got.Totals.Links == 0 {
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

// R3, the visibility half (review "CS-Testmachine1 PR#1134" F2): a request
// after a node is hidden, by a hidden name prefix or by the node blacklist,
// must not join a build started before it, or it would be served the hidden
// node once. Each case changes one visibility generation and not the epoch.
func TestOwnerAnalytics1114_FlightKeyedOnVisibility(t *testing.T) {
	for _, tc := range []struct {
		name string
		hide func(cfg *Config)
	}{
		{"hidden name prefix", func(cfg *Config) {
			cfg.SetHiddenNamePrefixes(append(append([]string(nil), cfg.HiddenNamePrefixes...), "Aarhus C"))
		}},
		{"node blacklist", func(cfg *Config) {
			cfg.SetNodeBlacklist(append(append([]string(nil), cfg.NodeBlacklist...), pk1002(n1002AarC)))
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			o := ownersFixture1114(t)
			before, _ := o.owners("")
			keyA := o.srv.currentOwnerAnalyticsKey()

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
			// Expire the pass so the next request builds under key A.
			o.srv.ownerAnalyticsMu.Lock()
			o.srv.ownerAnalyticsAt = time.Now().Add(-ownerAnalyticsTTL - time.Second)
			o.srv.ownerAnalyticsMu.Unlock()

			first := make(chan *ownerAnalyticsPass, 1)
			go func() { p, _ := o.srv.ownerAnalytics(context.Background()); first <- p }()
			deadline := time.Now().Add(5 * time.Second)
			for builds.Load() == 0 && time.Now().Before(deadline) {
				time.Sleep(time.Millisecond)
			}
			if builds.Load() != 1 {
				t.Fatal("the first build did not start")
			}

			tc.hide(o.srv.cfg) // key A → key B
			keyB := o.srv.currentOwnerAnalyticsKey()
			if keyB.epoch != keyA.epoch || keyB == keyA {
				t.Fatalf("the case must change a visibility generation only: %+v → %+v", keyA, keyB)
			}
			second := make(chan *ownerAnalyticsPass, 1)
			go func() { p, _ := o.srv.ownerAnalytics(context.Background()); second <- p }()
			var b *ownerAnalyticsPass
			select {
			case b = <-second:
			case <-time.After(3 * time.Second):
				t.Fatal("the request after the node was hidden joined the build started before it")
			}
			// Aarhus C had 3 links (see HidingANodeLeavesItOut).
			if b == nil || b.base.Totals.Links != before.Totals.Links-3 {
				t.Fatalf("the pass after hiding still counts the node: %+v, before %+v", b, before.Totals)
			}

			close(release)
			released = true
			if a := <-first; a == nil || a == b {
				t.Fatal("the pass under the old key is missing or is the new key's pass")
			}
		})
	}
}
