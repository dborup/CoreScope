package main

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"reflect"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/mux"
)

// #2043: /api/nodes/bulk-health?limit=50 walked every observation of every
// transmission of the 50 most recently seen nodes on every request: on a
// mesh with ~20 observations per transmission those are the busy repeaters,
// whose byNode lists together hold more observations than the store (the
// #2043 harness counts 115 %), all under s.mu. The answer is now kept per
// query for rfCacheTTL and refreshed in the background once stale, and the
// walk takes s.mu one node at a time. Work is counted with
// bulkHealthNodeHook, which runs after every node walk with s.mu released.

// bulkHealthWalkCounter installs a hook on s that counts node walks and
// checks, at every call, that s.mu is free (a writer could take it).
func bulkHealthWalkCounter(t *testing.T, s *PacketStore) (walks, locked *atomic.Int64) {
	t.Helper()
	walks, locked = new(atomic.Int64), new(atomic.Int64)
	s.bulkHealthNodeHook = func() {
		walks.Add(1)
		if s.mu.TryLock() {
			s.mu.Unlock()
		} else {
			locked.Add(1)
		}
	}
	return walks, locked
}

// A repeated request inside the TTL walks no node again and answers the
// same figures as an uncached walk.
func TestBulkHealth2043_RepeatWithinTTLWalksNoNode(t *testing.T) {
	s, _ := heardByBenchStore(t, 20, 400, 6)
	walks, _ := bulkHealthWalkCounter(t, s)

	// limit=10 is answered from a walk of 50 (#2120): all 20 nodes.
	first := s.BulkHealth(10, "", "")
	if len(first) != 10 {
		t.Fatalf("first answer has %d rows, want 10", len(first))
	}
	second := s.BulkHealth(10, "", "")
	if got := walks.Load(); got != 20 {
		t.Errorf("two requests walked %d nodes, want 20 (the second must be served from the cache)", got)
	}
	if !reflect.DeepEqual(first, second) {
		t.Error("the cached answer differs from the first one")
	}
	if fresh := s.GetBulkHealth(10, "", ""); !reflect.DeepEqual(first, fresh) {
		t.Error("the cached answer differs from an uncached walk")
	}
	// A query another walk answers is its own entry.
	s.BulkHealth(60, "", "")
	if got := walks.Load(); got != 20+10+20 {
		t.Errorf("after limit=60: %d node walks, want %d", got, 50)
	}
}

// The walk never holds s.mu across nodes: the hook, which runs between two
// node walks, can always take the write lock.
func TestBulkHealth2043_WalkReleasesStoreLockBetweenNodes(t *testing.T) {
	s, _ := heardByBenchStore(t, 20, 400, 6)
	walks, locked := bulkHealthWalkCounter(t, s)
	s.GetBulkHealth(10, "", "")
	if walks.Load() != 10 {
		t.Fatalf("walked %d nodes, want 10", walks.Load())
	}
	if n := locked.Load(); n != 0 {
		t.Errorf("s.mu was held between node walks %d times out of 10", n)
	}
}

// A stale entry is served at once, by every concurrent reader, while exactly
// one background refresh runs; the refresh's figures are served after it.
func TestBulkHealth2043_StaleServedAtOnceWithOneRefresh(t *testing.T) {
	clock := time.Unix(1_800_000_000, 0)
	var clockMu sync.Mutex
	now := func() time.Time { clockMu.Lock(); defer clockMu.Unlock(); return clock }
	var computes atomic.Int64
	release := make(chan struct{})
	value := atomic.Int64{}
	value.Store(1)
	c := newBulkHealthCache(now)
	compute := func() ([]BulkHealthEntry, bool) {
		n := computes.Add(1)
		if n > 1 {
			<-release
		}
		return []BulkHealthEntry{{PublicKey: fmt.Sprint(value.Load())}}, true
	}
	key := bulkHealthKey{limit: 50}
	if got := c.get(key, time.Minute, compute); got[0].PublicKey != "1" {
		t.Fatalf("first answer %v", got)
	}
	clockMu.Lock()
	clock = clock.Add(90 * time.Second) // stale, under 2×TTL: served at once
	clockMu.Unlock()
	value.Store(2)

	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if got := c.get(key, time.Minute, compute); got[0].PublicKey != "1" {
				t.Errorf("stale read got %v, want the old answer at once", got)
			}
		}()
	}
	wg.Wait() // every stale reader returned while the refresh is blocked
	// The refresh runs in its own goroutine: wait for it to start before
	// counting (the readers can return before it is scheduled).
	for start := time.Now(); computes.Load() < 2 && time.Since(start) < 10*time.Second; {
		time.Sleep(time.Millisecond)
	}
	time.Sleep(20 * time.Millisecond) // room for a wrong second refresh to show
	if n := computes.Load(); n != 2 {
		t.Errorf("%d computes, want 2 (one refresh for 8 stale readers)", n)
	}
	close(release)
	deadline := time.Now().Add(10 * time.Second)
	for c.get(key, time.Minute, compute)[0].PublicKey != "2" {
		if time.Now().After(deadline) {
			t.Fatal("the refreshed answer never replaced the stale one")
		}
		time.Sleep(time.Millisecond)
	}
	if n := computes.Load(); n != 2 {
		t.Errorf("%d computes after the refresh, want 2", n)
	}
}

// A failed compute is never cached: the next reader computes again, and a
// failed refresh keeps the old answer.
func TestBulkHealth2043_FailedComputeNotCached(t *testing.T) {
	clock := time.Unix(1_800_000_000, 0)
	c := newBulkHealthCache(func() time.Time { return clock })
	key := bulkHealthKey{limit: 50}
	ok := false
	var computes int
	compute := func() ([]BulkHealthEntry, bool) {
		computes++
		return []BulkHealthEntry{{PublicKey: fmt.Sprint(computes)}}, ok
	}
	c.get(key, time.Minute, compute)
	c.get(key, time.Minute, compute)
	if computes != 2 {
		t.Fatalf("%d computes, want 2: a failed answer must not be cached", computes)
	}
	ok = true
	if got := c.get(key, time.Minute, compute)[0].PublicKey; got != "3" {
		t.Fatalf("got %s, want 3", got)
	}
	ok = false
	clock = clock.Add(90 * time.Second)
	c.get(key, time.Minute, compute) // stale: served, refresh fails in the background
	deadline := time.Now().Add(10 * time.Second)
	for {
		c.mu.Lock()
		busy := c.slots[key].flight != nil
		c.mu.Unlock()
		if !busy {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("refresh never finished")
		}
		time.Sleep(time.Millisecond)
	}
	if got := c.get(key, time.Minute, compute)[0].PublicKey; got != "3" {
		t.Errorf("after a failed refresh got %s, want the old answer 3", got)
	}
}

// The cache holds at most bulkHealthCacheMax queries.
func TestBulkHealth2043_CacheBounded(t *testing.T) {
	clock := time.Unix(1_800_000_000, 0)
	c := newBulkHealthCache(func() time.Time { return clock })
	for i := 1; i <= 3*bulkHealthCacheMax; i++ {
		clock = clock.Add(time.Second)
		c.get(bulkHealthKey{limit: i}, time.Minute, func() ([]BulkHealthEntry, bool) { return nil, true })
	}
	if n := len(c.slots); n > bulkHealthCacheMax {
		t.Errorf("cache holds %d queries, want at most %d", n, bulkHealthCacheMax)
	}
	if _, ok := c.slots[bulkHealthKey{limit: 3 * bulkHealthCacheMax}]; !ok {
		t.Error("the newest query was evicted")
	}
}

// The handler's Heard By visibility filter works on copies: a hidden
// observer leaves the response every time and never leaves the cache.
func TestBulkHealth2043_HandlerDoesNotMutateCache(t *testing.T) {
	s, _ := heardByBenchStore(t, 20, 400, 6)
	cfg := &Config{Port: 3000, HiddenNamePrefixes: []string{"Observer 1"}}
	srv := NewServer(s.db, cfg, NewHub())
	s.config = cfg
	srv.store = s
	router := mux.NewRouter()
	srv.RegisterRoutes(router)

	get := func() []BulkHealthEntry {
		req := httptest.NewRequest("GET", "/api/nodes/bulk-health?limit=10", nil)
		w := httptest.NewRecorder()
		router.ServeHTTP(w, req)
		if w.Code != http.StatusOK {
			t.Fatalf("status %d: %s", w.Code, w.Body.String())
		}
		var rows []BulkHealthEntry
		if err := json.Unmarshal(w.Body.Bytes(), &rows); err != nil {
			t.Fatal(err)
		}
		return rows
	}
	hiddenIn := func(rows []BulkHealthEntry) int {
		n := 0
		for _, r := range rows {
			for _, o := range r.DirectObservers {
				if cfg.IsNameHidden(o.ObserverName) {
					n++
				}
			}
			for _, o := range r.RelayObservers {
				if cfg.IsNameHidden(o.ObserverName) {
					n++
				}
			}
		}
		return n
	}
	first, second := get(), get()
	if hiddenIn(first) != 0 || hiddenIn(second) != 0 {
		t.Fatalf("hidden observers in the response: %d, %d", hiddenIn(first), hiddenIn(second))
	}
	if !reflect.DeepEqual(first, second) {
		t.Error("the second (cached) response differs from the first")
	}
	if n := hiddenIn(s.BulkHealth(10, "", "")); n == 0 {
		t.Error("the cache lost the hidden observers' rows: the handler filtered the cached rows in place")
	}
}
