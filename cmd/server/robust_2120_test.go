package main

import (
	"context"
	"errors"
	"net/http/httptest"
	"reflect"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/mux"
)

// #2120: small robustness fixes in shared computations and the Wire build.

// Queries that mean the same (a region list that selects no code, a limit
// that the same walk answers) share one cache entry and one walk, and each
// answers exactly what an uncached walk answers.
func TestBulkHealth2120_SameMeaningSharesOneWalk(t *testing.T) {
	s, _ := heardByBenchStore(t, 20, 400, 6)
	walks, _ := bulkHealthWalkCounter(t, s)

	s.BulkHealth(10, "", "")
	first := walks.Load()
	if first == 0 {
		t.Fatal("the first query walked no node")
	}
	for _, q := range []struct {
		limit  int
		region string
	}{{10, ","}, {10, " all "}, {10, " , ALL,"}, {5, ""}, {1, ","}, {50, ""}} {
		got := s.BulkHealth(q.limit, q.region, "")
		if n := walks.Load(); n != first {
			t.Errorf("limit=%d region=%q walked again (%d node walks, want %d)", q.limit, q.region, n, first)
		}
		want := s.GetBulkHealth(q.limit, q.region, "")
		walks.Store(first) // the uncached reference walk is not the cache's
		if !reflect.DeepEqual(got, want) {
			t.Errorf("limit=%d region=%q: cached answer (%d rows) differs from an uncached walk (%d rows)", q.limit, q.region, len(got), len(want))
		}
	}
}

func TestBulkHealth2120_KeyIsTheWalkedQuery(t *testing.T) {
	s, _ := heardByBenchStore(t, 5, 20, 2)
	if a, b := s.bulkHealthKeyFor(10, 200, "sjc, pdx", ""), s.bulkHealthKeyFor(49, 200, "SJC,PDX", ""); a != b {
		t.Errorf("same codes, different keys: %+v %+v", a, b)
	}
	for _, same := range []string{"PDX,SJC", "sjc,pdx,sjc", "PDX, all ,SJC,PDX"} {
		if a, b := s.bulkHealthKeyFor(10, 200, "SJC,PDX", ""), s.bulkHealthKeyFor(10, 200, same, ""); a != b {
			t.Errorf("%q: same set of codes, different keys: %+v %+v", same, a, b)
		}
	}
	if a, b := s.bulkHealthKeyFor(10, 200, "SJC", ""), s.bulkHealthKeyFor(10, 200, "PDX", ""); a == b {
		t.Errorf("different codes share a key: %+v", a)
	}
	for _, c := range []struct{ limit, max, want int }{
		{1, 200, 50}, {50, 200, 50}, {51, 200, 100}, {100, 200, 100}, {101, 200, 200}, {200, 200, 200},
		{201, 1000, 400}, {999, 1000, 1000}, {120, 150, 150}, {150, 150, 150}, {30, 0, 50},
	} {
		if got := bulkHealthWalkLimit(c.limit, c.max); got != c.want {
			t.Errorf("bulkHealthWalkLimit(%d, %d) = %d, want %d", c.limit, c.max, got, c.want)
		}
	}
}

// A reader whose request ends while it waits, for another reader's walk of
// its key or for a free walk turn, stops waiting; a walk it never started
// counts as failed, so the next reader walks.
func TestBulkHealth2120_WaitingReaderLeavesWithItsContext(t *testing.T) {
	c := newBulkHealthCache(nil)
	release := make(chan struct{})
	var running sync.WaitGroup
	block := func(id string) func() ([]BulkHealthEntry, bool) {
		return func() ([]BulkHealthEntry, bool) {
			running.Done()
			<-release
			return []BulkHealthEntry{{PublicKey: id}}, true
		}
	}
	var done sync.WaitGroup
	running.Add(bulkHealthMaxWalks)
	for i := 0; i < bulkHealthMaxWalks; i++ { // every walk turn taken
		key := bulkHealthKey{limit: 50 * (i + 1)}
		done.Add(1)
		go func() { defer done.Done(); c.get(key, time.Minute, block("w")) }()
	}
	running.Wait()
	defer func() { close(release); done.Wait() }()

	wait := func(key bulkHealthKey) error {
		ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
		defer cancel()
		errc := make(chan error, 1)
		go func() {
			_, err := c.getContext(ctx, key, time.Minute, func() ([]BulkHealthEntry, bool) { return nil, true })
			errc <- err
		}()
		select {
		case err := <-errc:
			return err
		case <-time.After(5 * time.Second):
			t.Fatalf("a reader of %+v kept waiting after its request ended", key)
			return nil
		}
	}
	// Waiting for a turn.
	if err := wait(bulkHealthKey{limit: 400}); !errors.Is(err, context.DeadlineExceeded) {
		t.Errorf("turn wait: err %v, want the context's", err)
	}
	c.mu.Lock()
	_, kept := c.slots[bulkHealthKey{limit: 400}]
	c.mu.Unlock()
	if kept {
		t.Error("the abandoned walk left its slot behind")
	}
	// Waiting for another reader's walk of the same key.
	if err := wait(bulkHealthKey{limit: 50}); !errors.Is(err, context.DeadlineExceeded) {
		t.Errorf("walk wait: err %v, want the context's", err)
	}
}

// The handler passes its request's context: a request whose client left
// while every walk turn was taken ends without waiting for one.
func TestBulkHealth2120_HandlerStopsWaitingWhenClientLeaves(t *testing.T) {
	s, _ := heardByBenchStore(t, 20, 400, 6)
	cfg := &Config{Port: 3000}
	srv := NewServer(s.db, cfg, NewHub())
	s.config = cfg
	srv.store = s
	router := mux.NewRouter()
	srv.RegisterRoutes(router)
	// The store's insert path parses every path before readers see it; the
	// bench fill does not, and two walks run at once here.
	s.mu.Lock()
	for _, tx := range s.byTxID {
		txGetParsedPath(tx)
	}
	s.mu.Unlock()

	release := make(chan struct{})
	var entered atomic.Int64
	s.bulkHealthNodeHook = func() {
		entered.Add(1)
		<-release
	}
	var done sync.WaitGroup
	for _, lim := range []string{"10", "150"} { // two walks hold both turns
		done.Add(1)
		go func() {
			defer done.Done()
			router.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest("GET", "/api/nodes/bulk-health?limit="+lim, nil))
		}()
	}
	defer func() { close(release); done.Wait() }()
	for start := time.Now(); entered.Load() < 2; {
		if time.Since(start) > 10*time.Second {
			t.Fatal("the two walks never started")
		}
		time.Sleep(time.Millisecond)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
	defer cancel()
	finished := make(chan struct{})
	go func() {
		defer close(finished)
		req := httptest.NewRequest("GET", "/api/nodes/bulk-health?limit=80", nil).WithContext(ctx)
		router.ServeHTTP(httptest.NewRecorder(), req)
	}()
	select {
	case <-finished:
	case <-time.After(5 * time.Second):
		t.Fatal("the request kept waiting for a walk turn after its client left")
	}
}

// Readers who miss on one Relay Airtime Share window share one computation.
func TestRelayAirtimeShare2120_ConcurrentMissesComputeOnce(t *testing.T) {
	s := newWiringStore(t)
	window := TimeWindow{Label: "24h", Since: "2020-01-01T00:00:00Z"}
	s.cacheMu.Lock()
	misses0 := s.cacheMisses
	s.cacheMu.Unlock()

	const readers = 8
	s.mu.Lock() // every computation waits here, after its miss
	results := make([]map[string]interface{}, readers)
	var done sync.WaitGroup
	for i := 0; i < readers; i++ {
		done.Add(1)
		go func(i int) { defer done.Done(); results[i] = s.GetRelayAirtimeShareWithWindow(window) }(i)
	}
	for start := time.Now(); ; time.Sleep(time.Millisecond) {
		s.cacheMu.Lock()
		n := s.cacheMisses - misses0
		s.cacheMu.Unlock()
		if n >= readers {
			break
		}
		if time.Since(start) > 10*time.Second {
			s.mu.Unlock()
			t.Fatalf("only %d of %d readers missed", n, readers)
		}
	}
	time.Sleep(20 * time.Millisecond) // room for every reader to ask for the computation
	s.mu.Unlock()
	done.Wait()

	computed := map[uintptr]bool{}
	for _, r := range results {
		if r["cached"] == false {
			computed[reflect.ValueOf(r).Pointer()] = true
		}
	}
	if len(computed) != 1 {
		t.Errorf("%d readers who missed on one window computed it %d times, want once", readers, len(computed))
	}
	for i := 1; i < readers; i++ {
		if !reflect.DeepEqual(stripCached(results[i]), stripCached(results[0])) {
			t.Fatalf("reader %d got a different answer", i)
		}
	}
}

func stripCached(m map[string]interface{}) map[string]interface{} {
	out := make(map[string]interface{}, len(m))
	for k, v := range m {
		if k != "cached" {
			out[k] = v
		}
	}
	return out
}

// A panic while the Wire data is built becomes an error answer, cached for
// the snapshot's TTL like a failed read, instead of ending the process.
func TestWire2120_BuildPanicBecomesError(t *testing.T) {
	var c wireCache
	now := time.Unix(1_800_000_000, 0)
	var builds atomic.Int64
	build := func(context.Context, time.Time) (wireSnapshot, error) {
		builds.Add(1)
		var facts []wireFact
		_ = facts[3] // an index out of range
		return wireSnapshot{}, nil
	}
	if _, err := c.get(context.Background(), now, build); err == nil {
		t.Fatal("a build that panicked returned no error")
	}
	if _, err := c.get(context.Background(), now.Add(time.Second), build); err == nil {
		t.Fatal("the failed build's error was not kept")
	}
	if n := builds.Load(); n != 1 {
		t.Errorf("%d builds, want 1 (the error is cached like a failed read)", n)
	}
}
