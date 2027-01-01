package main

import (
	"encoding/json"
	"fmt"
	"net/http/httptest"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/mux"
)

// Review of PR #2049 (#2043): the bulk-health cache must hide what master
// hid from the very next answer (F1), never serve an answer older than
// twice its TTL (F2), hold a bounded amount (F3, F6), and survive a panic
// with a capped number of walks (F5).

func rv2049Router(t *testing.T, s *PacketStore, cfg *Config) func(string) []map[string]interface{} {
	t.Helper()
	srv := NewServer(s.db, cfg, NewHub())
	s.config = cfg
	srv.store = s
	router := mux.NewRouter()
	srv.RegisterRoutes(router)
	return func(q string) []map[string]interface{} {
		t.Helper()
		req := httptest.NewRequest("GET", "/api/nodes/bulk-health"+q, nil)
		w := httptest.NewRecorder()
		router.ServeHTTP(w, req)
		if w.Code != 200 {
			t.Fatalf("status %d: %s", w.Code, w.Body.String())
		}
		var rows []map[string]interface{}
		if err := json.Unmarshal(w.Body.Bytes(), &rows); err != nil {
			t.Fatal(err)
		}
		return rows
	}
}

func rv2049Find(rows []map[string]interface{}, pk string) (bool, interface{}) {
	for _, r := range rows {
		if r["public_key"] == pk {
			return true, r["name"]
		}
	}
	return false, nil
}

// F1: a node that renames itself to a hidden marker leaves the very next
// answer, though its cached row still carries the old name.
func TestReview2049_RenameToHiddenLeavesNextAnswer(t *testing.T) {
	s, _ := heardByBenchStore(t, 20, 400, 6)
	get := rv2049Router(t, s, &Config{Port: 3000, HiddenNamePrefixes: []string{"!"}})
	rows := get("?limit=10")
	pk := rows[0]["public_key"].(string)
	if _, err := s.db.conn.Exec("UPDATE nodes SET name='!private' WHERE public_key=?", pk); err != nil {
		t.Fatal(err)
	}
	if has, name := rv2049Find(get("?limit=10"), pk); has {
		t.Errorf("node renamed to a hidden marker is still in the next answer (as %v)", name)
	}
}

// F1: a hidden node that renames itself back is in the very next answer,
// under its new name, though the cached rows were walked while it hid.
func TestReview2049_RenameBackShowsInNextAnswer(t *testing.T) {
	s, keys := heardByBenchStore(t, 20, 400, 6)
	get := rv2049Router(t, s, &Config{Port: 3000, HiddenNamePrefixes: []string{"!"}})
	pk := keys[len(keys)-1] // the newest last_seen ties: pick a key the limit keeps
	if _, err := s.db.conn.Exec("UPDATE nodes SET name='!private', last_seen=strftime('%Y-%m-%dT%H:%M:%SZ','now','+1 hour') WHERE public_key=?", pk); err != nil {
		t.Fatal(err)
	}
	if has, _ := rv2049Find(get("?limit=10"), pk); has {
		t.Fatal("fixture: the hidden node is in the answer")
	}
	if _, err := s.db.conn.Exec("UPDATE nodes SET name='Back again' WHERE public_key=?", pk); err != nil {
		t.Fatal(err)
	}
	has, name := rv2049Find(get("?limit=10"), pk)
	if !has || name != "Back again" {
		t.Errorf("node that shows itself again: in answer %v, name %v; want it under its new name", has, name)
	}
}

// F1: a node blacklisted at runtime leaves the next answer.
func TestReview2049_RuntimeBlacklistLeavesNextAnswer(t *testing.T) {
	s, _ := heardByBenchStore(t, 20, 400, 6)
	cfg := &Config{Port: 3000}
	get := rv2049Router(t, s, cfg)
	pk := get("?limit=10")[0]["public_key"].(string)
	cfg.SetNodeBlacklist([]string{pk})
	if has, _ := rv2049Find(get("?limit=10"), pk); has {
		t.Error("blacklisted node still in the next answer")
	}
}

// Round 2 (F2): a node whose own observer row (same key) renames itself to
// a hidden marker leaves the very next answer, read live like the Heard By
// filter reads observer names, not after the hidden-identity snapshot's
// next rebuild.
func TestReview2049_ObserverRenameToHiddenLeavesNextAnswer(t *testing.T) {
	s, _ := heardByBenchStore(t, 20, 400, 6)
	get := rv2049Router(t, s, &Config{Port: 3000, HiddenNamePrefixes: []string{"!"}})
	pk := get("?limit=10")[0]["public_key"].(string)
	now := time.Now().UTC().Format(time.RFC3339)
	if _, err := s.db.conn.Exec("INSERT INTO observers (id, name, last_seen, first_seen) VALUES (?, 'Fine', ?, ?)", pk, now, now); err != nil {
		t.Fatal(err)
	}
	if has, _ := rv2049Find(get("?limit=10"), pk); !has {
		t.Fatal("fixture: the node is not in the answer while its observer name is plain")
	}
	if _, err := s.db.conn.Exec("UPDATE observers SET name='!private' WHERE id=?", pk); err != nil {
		t.Fatal(err)
	}
	if has, _ := rv2049Find(get("?limit=10"), pk); has {
		t.Error("node whose observer renamed itself to a hidden marker is still in the next answer")
	}
}

// Round 2 (F4): a node that left the nodes table leaves the next answer,
// though its row is still in the cached walk.
func TestReview2049_NodeGoneFromNodesLeavesNextAnswer(t *testing.T) {
	s, _ := heardByBenchStore(t, 20, 400, 6)
	get := rv2049Router(t, s, &Config{Port: 3000})
	pk := get("?limit=10")[0]["public_key"].(string)
	if _, err := s.db.conn.Exec("DELETE FROM nodes WHERE public_key=?", pk); err != nil {
		t.Fatal(err)
	}
	if has, _ := rv2049Find(get("?limit=10"), pk); has {
		t.Error("node gone from nodes is still in the next answer")
	}
}

// Round 2 (F4): the rule is the aggregate views' (hiddenIdentities), not
// master's node blacklist and name prefix alone: an observer-blacklisted
// key leaves the cached answer too.
func TestReview2049_ObserverBlacklistLeavesNextAnswer(t *testing.T) {
	s, _ := heardByBenchStore(t, 20, 400, 6)
	pk := rv2049Router(t, s, &Config{Port: 3000})("?limit=10")[0]["public_key"].(string)
	get := rv2049Router(t, s, &Config{Port: 3000, ObserverBlacklist: []string{pk}}) // same store and cache
	if has, _ := rv2049Find(get("?limit=10"), pk); has {
		t.Error("observer-blacklisted key still in the next answer")
	}
}

// fakeClock is a settable clock for the cache.
type rv2049Clock struct {
	mu sync.Mutex
	t  time.Time
}

func (c *rv2049Clock) now() time.Time { c.mu.Lock(); defer c.mu.Unlock(); return c.t }
func (c *rv2049Clock) add(d time.Duration) {
	c.mu.Lock()
	c.t = c.t.Add(d)
	c.mu.Unlock()
}

func rv2049Rows(v string) []BulkHealthEntry { return []BulkHealthEntry{{PublicKey: v}} }

// waitIdle waits until no walk of key runs.
func rv2049WaitIdle(t *testing.T, c *bulkHealthCache, key bulkHealthKey) {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for {
		c.mu.Lock()
		sl := c.slots[key]
		busy := sl != nil && sl.flight != nil
		c.mu.Unlock()
		if !busy {
			return
		}
		if time.Now().After(deadline) {
			t.Fatal("the walk never finished")
		}
		time.Sleep(time.Millisecond)
	}
}

// F2: up to twice the TTL a stale answer is served at once; older than
// that it counts as a miss and the reader waits for a fresh walk.
func TestReview2049_AnswerOlderThanTwiceTTLWaitsForWalk(t *testing.T) {
	clk := &rv2049Clock{t: time.Unix(1_800_000_000, 0)}
	c := newBulkHealthCache(clk.now)
	key := bulkHealthKey{limit: 50}
	var value atomic.Value
	value.Store("1")
	compute := func() ([]BulkHealthEntry, bool) { return rv2049Rows(value.Load().(string)), true }
	c.get(key, time.Minute, compute)

	value.Store("2")
	clk.add(90 * time.Second)
	if got := c.get(key, time.Minute, compute)[0].PublicKey; got != "1" {
		t.Errorf("at 1.5×TTL got %s, want the stale answer 1 at once", got)
	}
	rv2049WaitIdle(t, c, key)

	value.Store("3")
	clk.add(2*time.Minute + time.Second) // the refreshed answer is now > 2×TTL old
	if got := c.get(key, time.Minute, compute)[0].PublicKey; got != "3" {
		t.Errorf("past 2×TTL got %s, want a fresh walk (3)", got)
	}
}

// F2: a reader of a too-old answer waits for the background walk already
// running instead of serving the old answer or starting a second walk.
func TestReview2049_TooOldReaderJoinsRunningRefresh(t *testing.T) {
	clk := &rv2049Clock{t: time.Unix(1_800_000_000, 0)}
	c := newBulkHealthCache(clk.now)
	key := bulkHealthKey{limit: 50}
	var computes atomic.Int64
	release := make(chan struct{})
	compute := func() ([]BulkHealthEntry, bool) {
		n := computes.Add(1)
		if n > 1 {
			<-release
		}
		return rv2049Rows(fmt.Sprint(n)), true
	}
	c.get(key, time.Minute, compute)
	clk.add(90 * time.Second)
	c.get(key, time.Minute, compute) // stale: starts the blocked refresh
	clk.add(time.Minute)             // now 2.5×TTL old
	got := make(chan string, 1)
	go func() { got <- c.get(key, time.Minute, compute)[0].PublicKey }()
	select {
	case v := <-got:
		t.Fatalf("a reader of a 2.5×TTL-old answer returned %s without waiting for the walk", v)
	case <-time.After(100 * time.Millisecond):
	}
	close(release)
	if v := <-got; v != "2" {
		t.Errorf("got %s, want the running refresh's answer 2", v)
	}
	if n := computes.Load(); n != 2 {
		t.Errorf("%d walks, want 2 (the too-old reader joins the running one)", n)
	}
}

// F3: an area answer ignores limit, so it is one cache entry whatever the
// limit; an unknown area is the global answer and shares its entry.
func TestReview2049_AreaAnswerIsOneEntryForEveryLimit(t *testing.T) {
	s, keys := heardByBenchStore(t, 20, 400, 6)
	s.config = &Config{Areas: map[string]AreaEntry{"north": {}}}
	members := map[string]bool{}
	for _, k := range keys[:15] {
		members[k] = true
	}
	s.areaNodeMu.Lock()
	s.areaNodeCache["north"], s.areaNodeCacheTimes["north"] = members, time.Now().Add(time.Hour)
	s.areaNodeMu.Unlock()
	walks, _ := bulkHealthWalkCounter(t, s)

	a, b := s.BulkHealth(3, "", "north"), s.BulkHealth(7, "", "north")
	if len(a) != 15 || len(b) != 15 {
		t.Fatalf("area answers have %d and %d rows, want 15 (an area answer ignores limit)", len(a), len(b))
	}
	if n := walks.Load(); n != 15 {
		t.Errorf("two limits of one area walked %d nodes, want 15 (one entry)", n)
	}
	s.BulkHealth(5, "", "")
	s.BulkHealth(5, "", "nowhere")
	s.bulkHealth.mu.Lock()
	n := len(s.bulkHealth.slots)
	s.bulkHealth.mu.Unlock()
	if n != 2 {
		t.Errorf("%d cache entries, want 2 (north; global = unknown area)", n)
	}
}

// F3: the cache holds at most bulkHealthCacheMaxBytes (estimated) in all;
// an answer larger than that is served but not kept. A row's estimate
// grows with its Heard By lists.
func TestReview2049_CacheByteBudget(t *testing.T) {
	heard := BulkHealthEntry{DirectObservers: make([]HeardDirectObserver, 3), RelayObservers: make([]HeardRelayObserver, 2)}
	if got, want := bulkHealthRowsBytes([]BulkHealthEntry{heard, {}}), 2*bulkHealthRowBytes+3*bulkHealthDirectBytes+2*bulkHealthRelayBytes; got != want {
		t.Fatalf("estimate %d, want %d", got, want)
	}
	clk := &rv2049Clock{t: time.Unix(1_800_000_000, 0)}
	c := newBulkHealthCache(clk.now)
	rows := make([]BulkHealthEntry, bulkHealthCacheMaxBytes/3/bulkHealthRowBytes)
	for i := 1; i <= 8; i++ {
		clk.add(time.Second)
		c.get(bulkHealthKey{limit: i}, time.Minute, func() ([]BulkHealthEntry, bool) { return rows, true })
		c.mu.Lock()
		total, held, n := 0, c.bytes, len(c.slots)
		for _, sl := range c.slots {
			total += bulkHealthRowsBytes(sl.rows)
		}
		c.mu.Unlock()
		if total > bulkHealthCacheMaxBytes || total != held {
			t.Fatalf("after %d answers: %d bytes held (counted %d), budget %d", i, total, held, bulkHealthCacheMaxBytes)
		}
		if i >= 3 && n != 3 {
			t.Fatalf("after %d answers of a third of the budget: %d kept, want 3", i, n)
		}
	}
	big := make([]BulkHealthEntry, bulkHealthCacheMaxBytes/bulkHealthRowBytes+1)
	if got := c.get(bulkHealthKey{area: "huge"}, time.Minute, func() ([]BulkHealthEntry, bool) { return big, true }); len(got) != len(big) {
		t.Fatalf("the oversized answer was not served (%d rows)", len(got))
	}
	c.mu.Lock()
	_, kept := c.slots[bulkHealthKey{area: "huge"}]
	c.mu.Unlock()
	if kept {
		t.Error("an answer larger than the budget was cached")
	}
}

// F6: making room drops the answer computed longest ago, not the newest.
func TestReview2049_EvictsOldestAnswer(t *testing.T) {
	clk := &rv2049Clock{t: time.Unix(1_800_000_000, 0)}
	c := newBulkHealthCache(clk.now)
	ok := func() ([]BulkHealthEntry, bool) { return nil, true }
	for i := 1; i <= bulkHealthCacheMax+1; i++ {
		clk.add(time.Second)
		c.get(bulkHealthKey{limit: i}, time.Hour, ok)
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if len(c.slots) != bulkHealthCacheMax {
		t.Fatalf("%d entries, want %d", len(c.slots), bulkHealthCacheMax)
	}
	if _, has := c.slots[bulkHealthKey{limit: 1}]; has {
		t.Error("the oldest answer (limit=1) survived")
	}
	for i := 2; i <= bulkHealthCacheMax+1; i++ {
		if _, has := c.slots[bulkHealthKey{limit: i}]; !has {
			t.Errorf("answer limit=%d was evicted; only the oldest may go", i)
		}
	}
}

// F5: a panic in the first walk of a key reaches its own reader (net/http
// recovers it, as on master) and leaves no other reader waiting.
func TestReview2049_PanicInFirstWalkFreesReaders(t *testing.T) {
	c := newBulkHealthCache(nil)
	key := bulkHealthKey{limit: 50}
	started, release := make(chan struct{}), make(chan struct{})
	panicked := make(chan interface{}, 1)
	go func() {
		defer func() { panicked <- recover() }()
		c.get(key, time.Minute, func() ([]BulkHealthEntry, bool) {
			close(started)
			<-release
			panic("boom")
		})
	}()
	<-started
	done := make(chan string, 1)
	go func() {
		done <- c.get(key, time.Minute, func() ([]BulkHealthEntry, bool) { return rv2049Rows("ok"), true })[0].PublicKey
	}()
	time.Sleep(20 * time.Millisecond) // let the second reader wait on the first walk
	close(release)
	if r := <-panicked; r == nil {
		t.Error("the panicking walk's own reader did not see the panic")
	}
	select {
	case v := <-done:
		if v != "ok" {
			t.Errorf("waiting reader got %q", v)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("after a panicking first walk, a waiting reader is still blocked")
	}
	if v := c.get(key, time.Minute, func() ([]BulkHealthEntry, bool) { return rv2049Rows("new"), true })[0].PublicKey; v != "ok" {
		t.Errorf("next reader got %q, want the cached ok", v)
	}
}

// F5: a panic in a background refresh does not end the process, keeps the
// old answer and lets a later refresh run.
func TestReview2049_PanicInBackgroundRefresh(t *testing.T) {
	clk := &rv2049Clock{t: time.Unix(1_800_000_000, 0)}
	c := newBulkHealthCache(clk.now)
	key := bulkHealthKey{limit: 50}
	c.get(key, time.Minute, func() ([]BulkHealthEntry, bool) { return rv2049Rows("1"), true })
	clk.add(90 * time.Second)
	if v := c.get(key, time.Minute, func() ([]BulkHealthEntry, bool) { panic("boom") })[0].PublicKey; v != "1" {
		t.Fatalf("stale reader got %q", v)
	}
	rv2049WaitIdle(t, c, key)
	c.get(key, time.Minute, func() ([]BulkHealthEntry, bool) { return rv2049Rows("2"), true })
	rv2049WaitIdle(t, c, key)
	if v := c.get(key, time.Minute, nil)[0].PublicKey; v != "2" {
		t.Errorf("after a panicked refresh, the next refresh's answer is %q, want 2", v)
	}
}

// F5: at most bulkHealthMaxWalks walks run at once, first walks and
// background refreshes together.
func TestReview2049_WalksCapped(t *testing.T) {
	clk := &rv2049Clock{t: time.Unix(1_800_000_000, 0)}
	c := newBulkHealthCache(clk.now)
	var running, peak atomic.Int64
	gate := make(chan struct{})
	slow := func() ([]BulkHealthEntry, bool) {
		n := running.Add(1)
		for {
			p := peak.Load()
			if n <= p || peak.CompareAndSwap(p, n) {
				break
			}
		}
		<-gate
		running.Add(-1)
		return rv2049Rows("x"), true
	}
	fast := func() ([]BulkHealthEntry, bool) { return rv2049Rows("x"), true }
	for i := 0; i < 6; i++ {
		c.get(bulkHealthKey{limit: 100 + i}, time.Minute, fast)
	}
	clk.add(90 * time.Second)
	for i := 0; i < 6; i++ { // six stale keys: background refreshes
		c.get(bulkHealthKey{limit: 100 + i}, time.Minute, slow)
	}
	var wg sync.WaitGroup
	for i := 0; i < 6; i++ { // six new keys: first walks
		wg.Add(1)
		go func(i int) { defer wg.Done(); c.get(bulkHealthKey{limit: i}, time.Minute, slow) }(i)
	}
	time.Sleep(100 * time.Millisecond)
	if p := peak.Load(); p > bulkHealthMaxWalks {
		t.Errorf("%d walks ran at once, want at most %d", p, bulkHealthMaxWalks)
	}
	close(gate)
	wg.Wait()
}
