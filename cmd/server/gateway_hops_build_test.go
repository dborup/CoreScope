package main

import (
	"context"
	"errors"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// The hops call's base is built once for the callers that come together,
// on a context of its own: the caller that started the build may leave,
// and the others still get it. The cache's lock is not held while it is
// built, and each caller waits only as long as its own context lets it.
func TestGatewayHops_ALeavingCallerFailsNeitherTheBuildNorTheOthers(t *testing.T) {
	e, _, _, _ := ownEnv(t)
	e.g.hops.base = nil
	var builds atomic.Int32
	started, release := make(chan struct{}), make(chan struct{})
	e.g.hops.buildFn = func(ctx context.Context, now time.Time) (*gwHopsBase, error) {
		if builds.Add(1) == 1 {
			close(started)
		}
		<-release
		if err := ctx.Err(); err != nil {
			return nil, err // a build tied to a request that went away
		}
		return e.srv.buildGatewayHopsBase(ctx, e.g, now)
	}
	type answer struct {
		resp GatewayHopsResponse
		err  error
	}
	call := func(ctx context.Context) <-chan answer {
		out := make(chan answer, 1)
		go func() {
			resp, err := e.srv.gatewayHops(ctx, e.g, e.target, gatewayScouts{}, e.clock)
			out <- answer{resp, err}
		}()
		return out
	}
	released := false
	unblock := func() {
		if !released {
			released = true
			close(release)
		}
	}
	defer unblock()

	ctx1, cancel1 := context.WithCancel(context.Background())
	first := call(ctx1)
	select {
	case <-started:
	case <-time.After(5 * time.Second):
		t.Fatal("no build started")
	}
	if !e.g.hops.mu.TryLock() {
		unblock()
		t.Fatal("the cache's lock is held while the base is built")
	}
	e.g.hops.mu.Unlock()
	second := call(context.Background())
	time.Sleep(50 * time.Millisecond) // let the second caller join the build

	// The first caller leaves: it stops waiting at once, the build goes on.
	cancel1()
	select {
	case a := <-first:
		if !errors.Is(a.err, context.Canceled) {
			t.Fatalf("the caller that left: %+v", a)
		}
	case <-time.After(2 * time.Second):
		unblock()
		t.Fatal("the caller that left kept waiting for the build")
	}
	unblock()
	select {
	case a := <-second:
		if a.err != nil || len(a.resp.Repeaters) != 3 {
			t.Fatalf("the caller that stayed: err %v, %d repeaters", a.err, len(a.resp.Repeaters))
		}
	case <-time.After(5 * time.Second):
		t.Fatal("the caller that stayed got no answer")
	}
	// Kept: a third caller reads it without a build.
	if _, err := e.srv.gatewayHops(context.Background(), e.g, e.target, gatewayScouts{}, e.clock); err != nil {
		t.Fatal(err)
	}
	if n := builds.Load(); n != 1 {
		t.Fatalf("%d builds, want 1", n)
	}
}

// A build that panics runs on singleflight's goroutine, out of net/http's
// reach: it is recovered into an error for its callers, the process lives
// on, and the next call builds again.
func TestGatewayHops_APanickingBuildIsAnError(t *testing.T) {
	e, _, _, _ := ownEnv(t)
	e.g.hops.base = nil
	e.g.hops.buildFn = func(context.Context, time.Time) (*gwHopsBase, error) {
		panic("a broken build")
	}
	if _, err := e.srv.gatewayHops(context.Background(), e.g, e.target, gatewayScouts{}, e.clock); err == nil || !strings.Contains(err.Error(), "a broken build") {
		t.Fatalf("a panicking build: %v", err)
	}
	e.g.hops.buildFn = nil
	resp, err := e.srv.gatewayHops(context.Background(), e.g, e.target, gatewayScouts{}, e.clock)
	if err != nil || len(resp.Repeaters) != 3 {
		t.Fatalf("the next build: err %v, %d repeaters", err, len(resp.Repeaters))
	}
}
