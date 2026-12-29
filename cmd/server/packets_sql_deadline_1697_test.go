package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gorilla/mux"
)

// #1697: the SQLite fallbacks of GET /api/packets (a window that reaches
// packets no longer in memory, #1533 and #1653) run under a deadline and a
// small concurrency limit, so a slow history query can neither run forever
// nor take every read connection.

// slowSQL1697 runs on SQLite for minutes unless it is interrupted.
const slowSQL1697 = `WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM c WHERE x < 50000000000) SELECT count(*) FROM c`

// slowPacketSQL1697 replaces the store's SQL fallback with a real SQLite
// query that holds a pool connection until its context ends, then runs the
// real query; started is signalled once per call.
func slowPacketSQL1697(store *PacketStore, started chan<- struct{}) {
	store.packetSQL = func(ctx context.Context, q PacketQuery, grouped bool) (*PacketResult, error) {
		if started != nil {
			started <- struct{}{}
		}
		var n int64
		if err := store.db.conn.QueryRowContext(ctx, slowSQL1697).Scan(&n); err != nil {
			return nil, err
		}
		return store.db.queryPacketsSQL(ctx, q, grouped)
	}
}

// setPacketsSQL1697 sets the #1697 limits on store's config.
func setPacketsSQL1697(store *PacketStore, timeout time.Duration, maxConcurrent int) {
	if store.config == nil {
		store.config = &Config{}
	}
	store.config.PacketsSQLFallback = &PacketsSQLFallbackConfig{TimeoutSeconds: timeout.Seconds(), MaxConcurrent: maxConcurrent}
}

type partial1697Answer struct {
	Packets []struct {
		ID int `json:"id"`
	} `json:"packets"`
	Total   int  `json:"total"`
	Partial bool `json:"partial"`
}

func decode1697(t *testing.T, body []byte) partial1697Answer {
	t.Helper()
	var a partial1697Answer
	if err := json.Unmarshal(body, &a); err != nil {
		t.Fatalf("decode: %v: %s", err, body)
	}
	return a
}

// borrowConn1838 takes a connection from db's pool and gives it back after
// hold, as short background work does (#1838). A pool that stays full for a
// second lends nothing: the caller's own check then reports the full pool.
func borrowConn1838(db *sql.DB, hold time.Duration) {
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	if c, err := db.Conn(ctx); err == nil {
		time.AfterFunc(hold, func() { c.Close() })
	}
}

// settleInUse1838 waits up to within for db's pool to keep exactly want
// connections in use for settleHold1838, and returns the last count it read.
// One read is not enough: short background work, such as OpenDB's schema
// healer on a database that lacks optional columns, borrows a connection for
// a moment (#1838). Nor is one matching read: a pool on its way to another
// count passes through want.
func settleInUse1838(db *sql.DB, want int, within time.Duration) (int, bool) {
	deadline := time.Now().Add(within)
	var since time.Time // start of the current run of reads equal to want
	for {
		now := time.Now()
		n := db.Stats().InUse
		switch {
		case n != want:
			since = time.Time{}
		case since.IsZero():
			since = now
		case now.Sub(since) >= settleHold1838:
			return n, true
		}
		if !now.Before(deadline) {
			return n, false
		}
		time.Sleep(5 * time.Millisecond)
	}
}

// settleHold1838 is how long the count must stay put: long enough that a
// pool passing through want on its way to another count is not taken for
// it, far shorter than any settle deadline.
const settleHold1838 = 50 * time.Millisecond

// get1697 serves path and fails the test if the answer takes longer than
// limit (a query that is never interrupted would block for minutes).
func get1697(t *testing.T, router http.Handler, path string, limit time.Duration) (int, []byte, http.Header, time.Duration) {
	t.Helper()
	type res struct {
		w *httptest.ResponseRecorder
		d time.Duration
	}
	done := make(chan res, 1)
	go func() {
		w := httptest.NewRecorder()
		t0 := time.Now()
		router.ServeHTTP(w, httptest.NewRequest("GET", path, nil))
		done <- res{w, time.Since(t0)}
	}()
	select {
	case r := <-done:
		return r.w.Code, r.w.Body.Bytes(), r.w.Header(), r.d
	case <-time.After(limit):
		t.Fatalf("%s did not answer within %v: the SQL fallback was not interrupted", path, limit)
		return 0, nil, nil, 0
	}
}

// A slow fallback is interrupted at the deadline; the answer comes from
// memory, marked partial, as when SQLite fails (#1533), and the one pool
// connection of the test database is free again afterwards.
func TestPacketsSQLFallbackDeadlineInterrupts1697(t *testing.T) {
	for _, tc := range []struct {
		name, query string
		want        string
	}{
		{"grouped", "groupByHash=true&limit=50", "[11 10 9 8]"},
		{"raw", "limit=50", "[11 10 9 8]"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			router, base, store := setupObsCap1502ServerStore(t, 0)
			evict1533(t, store, 7)
			setPacketsSQL1697(store, 300*time.Millisecond, 2)
			slowPacketSQL1697(store, nil)
			since := base.Add(-10 * time.Minute).Format(time.RFC3339)
			code, body, _, d := get1697(t, router, "/api/packets?"+tc.query+"&since="+since, 10*time.Second)
			if code != 200 {
				t.Fatalf("%d %s", code, body)
			}
			a := decode1697(t, body)
			ids := make([]int, len(a.Packets))
			for i, p := range a.Packets {
				ids[i] = p.ID
			}
			if !a.Partial || fmt.Sprint(ids) != tc.want {
				t.Fatalf("answer = %v partial=%v, want memory's %s with partial", ids, a.Partial, tc.want)
			}
			if d > 3*time.Second {
				t.Fatalf("answered after %v with a 300 ms deadline", d)
			}
			if inUse, ok := settleInUse1838(store.db.conn, 0, 3*time.Second); !ok {
				t.Fatalf("%d connections still in use after the answer", inUse)
			}
			// The test database has one connection: one that was not given
			// back would block this query. (modernc.org/sqlite reports an
			// interrupted connection as not valid, so database/sql closes it
			// and opens a new one; this :memory: database is then empty.
			// TestPacketsQueryContextInterruptsSQLite1697 reads data after an
			// interrupt on a file database, as in production.)
			ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
			defer cancel()
			var n int
			if err := store.db.conn.QueryRowContext(ctx, "SELECT 1").Scan(&n); err != nil || n != 1 {
				t.Fatalf("connection not usable after the interrupt: n=%d err=%v", n, err)
			}
			if got := store.sqlFallbackLimiter().inflight.Load(); got != 0 {
				t.Fatalf("%d limiter slots still held", got)
			}
		})
	}
}

// modernc.org/sqlite interrupts a running statement when its context ends:
// the packet queries themselves (not only the test's slow statement) stop at
// the deadline, the connection leaves use, and the pool answers the next
// query with the data. The database is a file opened by OpenDB, read-only
// with four connections, as in production.
func TestPacketsQueryContextInterruptsSQLite1697(t *testing.T) {
	path := filepath.Join(t.TempDir(), "i1697.db")
	build1672Realistic(t, path, 50)
	w, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatal(err)
	}
	// Every read of transmissions now runs for minutes.
	for _, q := range []string{
		`ALTER TABLE transmissions RENAME TO transmissions_real`,
		`CREATE VIEW transmissions AS SELECT * FROM transmissions_real WHERE (` + slowSQL1697 + `) > 0`,
	} {
		if _, err := w.Exec(q); err != nil {
			t.Fatalf("%v: %s", err, q)
		}
	}
	w.Close()
	db, err := OpenDB(path)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	for _, grouped := range []bool{true, false} {
		t.Run(fmt.Sprint("grouped=", grouped), func(t *testing.T) {
			ctx, cancel := context.WithTimeout(context.Background(), 200*time.Millisecond)
			defer cancel()
			t0 := time.Now()
			_, err := db.queryPacketsSQL(ctx, PacketQuery{Limit: 10}, grouped)
			if !errors.Is(err, context.DeadlineExceeded) && (err == nil || !strings.Contains(err.Error(), "interrupt")) {
				t.Fatalf("err = %v, want the deadline or an interrupt", err)
			}
			if d := time.Since(t0); d > 3*time.Second {
				t.Fatalf("interrupted after %v with a 200 ms deadline", d)
			}
			if inUse, ok := settleInUse1838(db.conn, 0, 3*time.Second); !ok {
				t.Fatalf("%d connections in use after the interrupt", inUse)
			}
			ctx2, cancel2 := context.WithTimeout(context.Background(), 2*time.Second)
			defer cancel2()
			var n int
			if err := db.conn.QueryRowContext(ctx2, "SELECT COUNT(*) FROM transmissions_real").Scan(&n); err != nil || n != 50 {
				t.Fatalf("pool not usable after the interrupt: n=%d err=%v", n, err)
			}
		})
	}
}

// fileServer1697 is a server on a file database opened as in production
// (read-only, four pooled connections), with its store loaded and the
// oldest packets evicted so an old since= goes to SQLite.
func fileServer1697(t *testing.T) (*Server, http.Handler, *PacketStore, string) {
	t.Helper()
	path := filepath.Join(t.TempDir(), "f1697.db")
	build1672Realistic(t, path, 3000)
	w, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatal(err)
	}
	// Columns the 1672 fixture leaves out and /api/stats and /api/nodes read.
	for _, q := range []string{
		`ALTER TABLE observers ADD COLUMN inactive INTEGER`,
		`ALTER TABLE nodes ADD COLUMN advert_count INTEGER DEFAULT 0`,
		`ALTER TABLE nodes ADD COLUMN battery_mv INTEGER`,
		`ALTER TABLE nodes ADD COLUMN temperature_c REAL`,
		`ALTER TABLE nodes ADD COLUMN foreign_advert INTEGER DEFAULT 0`,
	} {
		if _, err := w.Exec(q); err != nil {
			t.Fatal(err)
		}
	}
	w.Close()
	db, err := OpenDB(path)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	cfg := &Config{Port: 3000}
	srv := NewServer(db, cfg, NewHub())
	store := NewPacketStore(db, nil)
	if err := store.Load(); err != nil {
		t.Fatal(err)
	}
	if !store.WaitIndexesReady(10 * time.Second) {
		t.Fatal("indexes never became ready")
	}
	store.config = cfg
	srv.store = store
	evict1533(t, store, 1000)
	router := mux.NewRouter()
	srv.RegisterRoutes(router)
	old := time.Now().UTC().Add(-8 * 24 * time.Hour).Format(time.RFC3339)
	return srv, router, store, old
}

// timeStatsAndNodes1697 times an uncached /api/stats and the nodes list.
func timeStatsAndNodes1697(t *testing.T, srv *Server, router http.Handler) (time.Duration, time.Duration) {
	t.Helper()
	srv.statsMu.Lock()
	srv.statsCache, srv.statsCachedAt = nil, time.Time{}
	srv.statsMu.Unlock()
	code, body, _, ds := get1697(t, router, "/api/stats", 10*time.Second)
	if code != 200 {
		t.Fatalf("stats: %d %s", code, body)
	}
	code, body, _, dn := get1697(t, router, "/api/nodes?limit=50", 10*time.Second)
	if code != 200 {
		t.Fatalf("nodes: %d %s", code, body)
	}
	return ds, dn
}

// With the limit reached, a further fallback is refused with 429 and
// Retry-After, and /api/stats and the nodes list, which read the same
// four-connection pool, answer as fast as without the load.
func TestPacketsSQLFallbackLimitKeepsPoolFree1697(t *testing.T) {
	srv, router, store, old := fileServer1697(t)
	var baseS, baseN time.Duration
	for i := 0; i < 3; i++ { // the fastest of three, as warm as the loaded run
		s, n := timeStatsAndNodes1697(t, srv, router)
		if i == 0 || s < baseS {
			baseS = s
		}
		if i == 0 || n < baseN {
			baseN = n
		}
	}

	setPacketsSQL1697(store, 20*time.Second, 2)
	defer func(w time.Duration) { packetsSQLQueueWait = w }(packetsSQLQueueWait)
	packetsSQLQueueWait = 100 * time.Millisecond
	started := make(chan struct{}, 16)
	slowPacketSQL1697(store, started)

	// Eight history requests at once: two run, the rest wait briefly and
	// are refused.
	ctx, cancel := context.WithCancel(context.Background())
	var wg sync.WaitGroup
	codes := make(chan int, 8)
	retry := make(chan string, 8)
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			w := httptest.NewRecorder()
			req := httptest.NewRequest("GET", fmt.Sprintf("/api/packets?groupByHash=true&limit=%d&since=%s", 40+i, old), nil).WithContext(ctx)
			router.ServeHTTP(w, req)
			codes <- w.Code
			if w.Code == http.StatusTooManyRequests {
				retry <- w.Header().Get("Retry-After")
			}
		}(i)
	}
	for i := 0; i < 2; i++ {
		select {
		case <-started:
		case <-time.After(10 * time.Second):
			t.Fatal("the slow fallbacks never started")
		}
	}
	// The six refusals arrive after the queue wait.
	for i := 0; i < 6; i++ {
		select {
		case c := <-codes:
			if c != http.StatusTooManyRequests {
				t.Fatalf("request %d over the limit answered %d, want 429", i, c)
			}
			if ra := <-retry; ra == "" {
				t.Fatal("429 without Retry-After")
			}
		case <-time.After(10 * time.Second):
			t.Fatal("requests over the limit were not refused")
		}
	}
	if got := store.sqlFallbackLimiter().inflight.Load(); got != 2 {
		t.Fatalf("%d fallbacks running, want 2", got)
	}
	// Short background work borrows a pool connection for a moment: on this
	// fixture OpenDB's schema healer runs detectSchema every 2 s, because
	// the fixture lacks optional columns (#1838). Borrow one here, so the
	// check below always meets such a borrower.
	borrowConn1838(store.db.conn, 200*time.Millisecond)
	// Exactly the two fallbacks' connections: a third that stays is a limit
	// raised or removed (8 at once take all 4), fewer is a fallback that
	// holds none.
	if inUse, ok := settleInUse1838(store.db.conn, 2, 3*time.Second); !ok {
		t.Fatalf("%d of 4 connections in use, want the 2 fallbacks' alone", inUse)
	}

	var loadS, loadN time.Duration
	for i := 0; i < 3; i++ {
		s, n := timeStatsAndNodes1697(t, srv, router)
		if i == 0 || s < loadS {
			loadS = s
		}
		if i == 0 || n < loadN {
			loadN = n
		}
	}
	t.Logf("stats %v → %v, nodes %v → %v with the limit reached", baseS, loadS, baseN, loadN)
	// "As fast as before": within a margin for scheduler noise, nowhere near
	// a wait for a connection held by a slow query.
	for _, c := range []struct {
		name       string
		base, load time.Duration
	}{{"stats", baseS, loadS}, {"nodes", baseN, loadN}} {
		if c.load > 3*c.base+250*time.Millisecond {
			t.Errorf("%s took %v with the limit reached, %v without", c.name, c.load, c.base)
		}
	}

	cancel() // the clients go away: the running fallbacks are interrupted
	left := time.Now()
	wg.Wait()
	// Long before the 20 s deadline: it is the client that ends the query.
	if d := time.Since(left); d > 8*time.Second {
		t.Fatalf("the fallbacks ran on for %v after their clients left", d)
	}
	if inUse, ok := settleInUse1838(store.db.conn, 0, 5*time.Second); !ok {
		t.Fatalf("%d connections still in use after the clients left", inUse)
	}
	if got := store.sqlFallbackLimiter().inflight.Load(); got != 0 {
		t.Fatalf("%d limiter slots still held", got)
	}
}

// Windows that memory holds (here the Packets page's shorter ones) never
// take a limiter slot and are not affected by a full limiter or by any
// deadline. The fixture holds 40 minutes, so its windows stay inside that.
func TestPacketsInMemoryWindowSkipsLimits1697(t *testing.T) {
	router, base, store := setupObsCap1502ServerStore(t, 0)
	setPacketsSQL1697(store, time.Second, 1)
	defer func(w time.Duration) { packetsSQLQueueWait = w }(packetsSQLQueueWait)
	packetsSQLQueueWait = 10 * time.Millisecond
	lim := store.sqlFallbackLimiter()
	if err := lim.acquire(context.Background()); err != nil { // the limiter is full
		t.Fatal(err)
	}
	defer lim.release()
	store.packetSQL = func(context.Context, PacketQuery, bool) (*PacketResult, error) {
		t.Error("an in-memory window reached SQLite")
		return nil, errors.New("unexpected")
	}
	acquired := lim.acquiredCount()
	since := base.Add(-10 * time.Minute).Format(time.RFC3339)
	for _, q := range []string{
		"groupByHash=true&limit=50&since=" + since,
		"limit=50&since=" + since,
		"groupByHash=true&limit=50&since=" + time.Now().UTC().Add(-15*time.Minute).Format(time.RFC3339),
		"limit=50&since=" + time.Now().UTC().Add(-15*time.Minute).Format(time.RFC3339),
	} {
		code, body, _, _ := get1697(t, router, "/api/packets?"+q, 5*time.Second)
		if code != 200 {
			t.Fatalf("%s: %d %s", q, code, body)
		}
		if a := decode1697(t, body); a.Partial {
			t.Fatalf("%s: partial", q)
		}
	}
	if got := lim.acquiredCount(); got != acquired {
		t.Fatalf("in-memory windows took %d limiter slots", got-acquired)
	}
}

// Defaults are 8 s and 2; values outside their range are logged and replaced
// by the default.
func TestPacketsSQLFallbackConfig1697(t *testing.T) {
	def := PacketsSQLFallbackConfig{TimeoutSeconds: 8, MaxConcurrent: 2}
	if got := (*Config)(nil).packetsSQLFallbackConfig(); got != def {
		t.Fatalf("nil config: %+v", got)
	}
	for _, tc := range []struct {
		section string
		want    PacketsSQLFallbackConfig
		warn    bool
	}{
		{`{}`, def, false},
		{`{"packetsSqlFallback":{"timeoutSeconds":5,"maxConcurrent":1}}`, PacketsSQLFallbackConfig{5, 1}, false},
		{`{"packetsSqlFallback":{"timeoutSeconds":0.5,"maxConcurrent":2}}`, PacketsSQLFallbackConfig{0.5, 2}, false},
		{`{"packetsSqlFallback":{"timeoutSeconds":60}}`, PacketsSQLFallbackConfig{60, 2}, false},
		{`{"packetsSqlFallback":{"timeoutSeconds":0}}`, def, true},
		{`{"packetsSqlFallback":{"timeoutSeconds":-1}}`, def, true},
		{`{"packetsSqlFallback":{"timeoutSeconds":61}}`, def, true},
		{`{"packetsSqlFallback":{"timeoutSeconds":"8"}}`, def, true},
		{`{"packetsSqlFallback":{"timeoutSeconds":null}}`, def, true},
		{`{"packetsSqlFallback":{"maxConcurrent":0}}`, def, true},
		{`{"packetsSqlFallback":{"maxConcurrent":3}}`, def, true},
		{`{"packetsSqlFallback":{"maxConcurrent":1.5}}`, def, true},
		{`{"packetsSqlFallback":5}`, def, true},
	} {
		cfg, logged := loadConfigLogged(t, tc.section)
		if got := cfg.packetsSQLFallbackConfig(); got != tc.want {
			t.Errorf("%s: %+v, want %+v", tc.section, got, tc.want)
		}
		if warned := strings.Contains(logged, "packetsSqlFallback"); warned != tc.warn {
			t.Errorf("%s: warned=%v, want %v (log %q)", tc.section, warned, tc.warn, logged)
		}
	}
}

// The new keys are in config.example.json with their defaults, and in the
// configuration guide.
func TestPacketsSQLFallbackDocumented1697(t *testing.T) {
	data, err := os.ReadFile(filepath.Join("..", "..", "config.example.json"))
	if err != nil {
		t.Fatal(err)
	}
	var ex struct {
		P *struct {
			TimeoutSeconds *float64 `json:"timeoutSeconds"`
			MaxConcurrent  *int     `json:"maxConcurrent"`
		} `json:"packetsSqlFallback"`
	}
	if err := json.Unmarshal(data, &ex); err != nil {
		t.Fatal(err)
	}
	if ex.P == nil || ex.P.TimeoutSeconds == nil || *ex.P.TimeoutSeconds != 8 || ex.P.MaxConcurrent == nil || *ex.P.MaxConcurrent != 2 {
		t.Fatalf("config.example.json lacks packetsSqlFallback with the defaults: %+v", ex.P)
	}
	guide, err := os.ReadFile(filepath.Join("..", "..", "docs", "user-guide", "configuration.md"))
	if err != nil {
		t.Fatal(err)
	}
	for _, k := range []string{"packetsSqlFallback.timeoutSeconds", "packetsSqlFallback.maxConcurrent"} {
		if !strings.Contains(string(guide), k) {
			t.Errorf("configuration.md does not document %s", k)
		}
	}
}

// #1697 load measurement. Nothing here runs in the normal suite:
//
//	CORESCOPE_1653_DB=/path/f.db go test -run TestPacketsSQLFallbackLoad1697 -v
//
// opens the BenchmarkGrouped1653 fixture (write it with that benchmark
// first), evicts the oldest tenth, starts eight 7-day grouped requests at
// once and times a trivial SQLite read every 50 ms while they run: first
// with no effective limit (eight at once, a 60 s deadline: the behaviour
// before #1697), then with the defaults (8 s, 2 at a time).
func TestPacketsSQLFallbackLoad1697(t *testing.T) {
	path := os.Getenv("CORESCOPE_1653_DB")
	if path == "" {
		t.Skip("set CORESCOPE_1653_DB to the BenchmarkGrouped1653 fixture")
	}
	if _, err := os.Stat(path); err != nil {
		t.Skip("fixture missing: run BenchmarkGrouped1653 first")
	}
	db, err := OpenDB(path)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	cfg := &Config{Port: 3000}
	srv := NewServer(db, cfg, NewHub())
	store := NewPacketStore(db, &PacketStoreConfig{RetentionHours: 168})
	if err := store.Load(); err != nil {
		t.Fatal(err)
	}
	store.WaitIndexesReady(time.Minute)
	store.config = cfg
	srv.store = store
	store.mu.Lock()
	store.evictHeadLocked(len(store.packets) / 10)
	newest, err := time.Parse(time.RFC3339, store.packets[len(store.packets)-1].FirstSeen)
	store.mu.Unlock()
	if err != nil {
		t.Fatal(err)
	}
	router := mux.NewRouter()
	srv.RegisterRoutes(router)
	since := newest.Add(-7 * 24 * time.Hour).Format(time.RFC3339)

	for _, mode := range []struct {
		name string
		c    PacketsSQLFallbackConfig
	}{
		{"unbounded", PacketsSQLFallbackConfig{TimeoutSeconds: 60, MaxConcurrent: 8}},
		{"defaults", PacketsSQLFallbackConfig{TimeoutSeconds: packetsSQLDefaultTimeoutSeconds, MaxConcurrent: packetsSQLDefaultMaxConcurrent}},
	} {
		store.config.PacketsSQLFallback = &mode.c
		store.sqlFallbackOnce = sync.Once{}
		store.sqlFallbackLim = reachColdLimiter{}
		var wg sync.WaitGroup
		type res struct {
			code    int
			partial bool
			d       time.Duration
		}
		results := make(chan res, 8)
		t0 := time.Now()
		for i := 0; i < 8; i++ {
			wg.Add(1)
			go func(i int) { // distinct limits: no shared cache entry
				defer wg.Done()
				w := httptest.NewRecorder()
				t1 := time.Now()
				router.ServeHTTP(w, httptest.NewRequest("GET", fmt.Sprintf("/api/packets?groupByHash=true&limit=%d&since=%s", 50+i, since), nil))
				var a partial1697Answer
				_ = json.Unmarshal(w.Body.Bytes(), &a)
				results <- res{w.Code, a.Partial, time.Since(t1)}
			}(i)
		}
		done := make(chan struct{})
		go func() { wg.Wait(); close(done) }()
		var probes []time.Duration
	loop:
		for {
			select {
			case <-done:
				break loop
			case <-time.After(50 * time.Millisecond):
				t1 := time.Now()
				var n int
				if err := db.conn.QueryRow("SELECT COUNT(*) FROM observers").Scan(&n); err != nil {
					t.Fatal(err)
				}
				probes = append(probes, time.Since(t1))
			}
		}
		wall := time.Since(t0)
		close(results)
		var lines []string
		for r := range results {
			lines = append(lines, fmt.Sprintf("%d/partial=%v/%.2fs", r.code, r.partial, r.d.Seconds()))
		}
		var worst, sum time.Duration
		for _, p := range probes {
			sum += p
			if p > worst {
				worst = p
			}
		}
		mean := time.Duration(0)
		if len(probes) > 0 {
			mean = sum / time.Duration(len(probes))
		}
		t.Logf("%s: wall %.2fs; requests %v; trivial read: %d probes, mean %v, worst %v", mode.name, wall.Seconds(), lines, len(probes), mean, worst)
	}
}
