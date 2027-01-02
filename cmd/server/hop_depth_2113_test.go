package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math/rand"
	"net/http"
	"net/http/httptest"
	"reflect"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/mux"
)

// hopDepthWindowFor answers one window now.
func hopDepthWindowFor(db *DB, window string) (*HopDepthAnalyticsResponse, error) {
	for w, win := range hopDepthWindows {
		if win.name == window {
			return computeHopDepth(context.Background(), db, time.Now(), w)
		}
	}
	return nil, fmt.Errorf("no window %q", window)
}

// normalizeHopDepth2113 orders UnscopedByRepeater by count (busiest first),
// then by public key. Master sorted by count only, over map order, so its
// order among equal counts was random; everything else is compared as is.
func normalizeHopDepth2113(r *HopDepthAnalyticsResponse) *HopDepthAnalyticsResponse {
	c := *r
	c.UnscopedByRepeater = append([]RepeaterUnscopedHopDepth(nil), r.UnscopedByRepeater...)
	sort.SliceStable(c.UnscopedByRepeater, func(i, j int) bool {
		a, b := c.UnscopedByRepeater[i], c.UnscopedByRepeater[j]
		if a.Count != b.Count {
			return a.Count > b.Count
		}
		return a.PublicKey < b.PublicKey
	})
	return &c
}

// seedHopDepth2113 fills db with nTx random transmissions over the last 8
// days and a set of hand-made edge cases, all relative to now.
func seedHopDepth2113(t testing.TB, db *DB, now time.Time, nTx int, seed int64) {
	t.Helper()
	rng := rand.New(rand.NewSource(seed))
	pk := func(i int) string { return fmt.Sprintf("%02x%062x", i%256, i) }
	tx, err := db.conn.Begin()
	if err != nil {
		t.Fatal(err)
	}
	exec := func(q string, args ...interface{}) {
		t.Helper()
		if _, err := tx.Exec(q, args...); err != nil {
			t.Fatalf("%s: %v", q, err)
		}
	}
	// Nodes: repeaters, rooms, companions, one repeater without a name;
	// relays 90..99 are in no node row at all.
	for i := 0; i < 90; i++ {
		role, name := "repeater", fmt.Sprintf("Rep%d", i)
		switch {
		case i >= 60 && i < 70:
			role = "room"
		case i >= 70:
			role = "companion"
		}
		if i == 5 {
			name = ""
		}
		exec(`INSERT INTO nodes VALUES (?, ?, ?)`, pk(i), name, role)
	}
	// resolved_path variants: mostly what the ingestor writes, some that
	// only encoding/json decides.
	odd := []string{
		`[]`, `null`, `["` + pk(1) + `"`, `[ "` + pk(1) + `" , null ]`, `["abc"]`,
		`[1]`, `["é"]`, `[""]`, `["` + pk(2) + `",""]`, "[\"a\tb\"]", `[null,null]`,
		`{"a":1}`, `["` + pk(3) + `"] `, `[,]`, `["x",]`, `nul`,
	}
	obsID := 0
	addObs := func(txID, observer int, pathJSON interface{}, rp interface{}) {
		obsID++
		exec(`INSERT INTO observations (id, transmission_id, observer_idx, path_json, resolved_path) VALUES (?, ?, ?, ?, ?)`,
			obsID, txID, observer, pathJSON, rp)
	}
	randPath := func(base []int) string {
		n := rng.Intn(len(base) + 1)
		parts := make([]string, n)
		for i := range parts {
			if rng.Intn(6) == 0 {
				parts[i] = "null"
			} else {
				parts[i] = `"` + pk(base[i]) + `"`
			}
		}
		return "[" + strings.Join(parts, ",") + "]"
	}
	for id := 1; id <= nTx; id++ {
		ts := now.Add(-time.Duration(rng.Int63n(int64(8 * 24 * time.Hour))))
		fs := ts.UTC().Format(time.RFC3339)
		if id%5 == 0 {
			fs = ts.UTC().Format("2006-01-02T15:04:05.000Z")
		}
		var rt interface{} = []int{0, 1, 1, 1, 2, 3}[rng.Intn(6)]
		if id%97 == 0 {
			rt = nil
		}
		pt := []int{1, 2, 4, 5, 5}[rng.Intn(5)]
		exec(`INSERT INTO transmissions (id, hash, first_seen, route_type, payload_type) VALUES (?, ?, ?, ?, ?)`,
			id, fmt.Sprintf("h%d", id), fs, rt, pt)
		base := make([]int, 1+rng.Intn(8))
		for i := range base {
			base[i] = rng.Intn(100)
		}
		// Observers inserted in random order, so the dedup index order
		// (observer_idx, path_json) differs from the id order; the same
		// base makes equal-length paths with different relays common.
		observers := rng.Perm(12)[:1+rng.Intn(8)]
		for _, o := range observers {
			var rp interface{} = randPath(base)
			switch rng.Intn(20) {
			case 0:
				rp = nil
			case 1:
				rp = ""
			case 2:
				rp = odd[rng.Intn(len(odd))]
			}
			addObs(id, o, fmt.Sprintf(`["p%d"]`, rng.Intn(3)), rp)
		}
	}
	// Edge cases, ids above nTx.
	id := nTx
	edge := func(fs string, rt, pt interface{}, paths ...string) {
		id++
		exec(`INSERT INTO transmissions (id, hash, first_seen, route_type, payload_type) VALUES (?, ?, ?, ?, ?)`,
			id, fmt.Sprintf("e%d", id), fs, rt, pt)
		for i, p := range paths {
			addObs(id, 20-i, nil, p)
		}
	}
	rfc := func(d time.Duration) string { return now.Add(-d).UTC().Format(time.RFC3339) }
	r1, r2, r3 := `"`+pk(1)+`"`, `"`+pk(2)+`"`, `"`+pk(3)+`"`
	for _, span := range []time.Duration{time.Hour, 24 * time.Hour, 7 * 24 * time.Hour} {
		edge(rfc(span), 1, 5, "["+r1+"]")                    // exactly at the cut-off: out
		edge(rfc(span-time.Second), 1, 5, "["+r1+","+r2+"]") // one second inside
		edge(now.Add(-span).UTC().Format("2006-01-02T15:04:05.500Z"), 1, 5, "["+r3+"]")
	}
	edge(now.Add(-30*time.Minute).UTC().Format("2006-01-02 15:04:05"), 1, 5, "["+r1+"]")  // space form
	edge("not a date", 1, 5, "["+r1+"]")                                                  // strftime NULL
	edge(rfc(2*time.Hour), 1, 5, "["+r1+","+r2+"]", "["+r2+","+r1+"]", "["+r3+","+r3+"]") // equal-length tie
	edge(rfc(3*time.Hour), 1, 5, `[]`, `null`, "["+r1+"]")
	edge(rfc(4*time.Hour), 1, 4, "["+r1+","+r2+","+r3+"]") // advert: no repeater rows
	edge(rfc(5*time.Hour), "x", 5, "["+r1+"]")             // route_type not an integer
	edge(rfc(6*time.Hour), 1, 5, "[\"a\\u0062\","+r1+"]", "["+r1+",null]")
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
}

// TestHopDepthSnapshotMatchesMaster2113: the background pass gives, for
// each window, the whole answer master's per-request query gave on the
// same data at the same instant. With the production indexes (the join
// walks idx_observations_dedup) and without any (the shape of the older
// tests), so the row order the tie-break depends on differs between runs.
func TestHopDepthSnapshotMatchesMaster2113(t *testing.T) {
	bare := `
		CREATE TABLE nodes (public_key TEXT PRIMARY KEY, name TEXT, role TEXT);
		CREATE TABLE transmissions (id INTEGER PRIMARY KEY, hash TEXT, first_seen TEXT, route_type INTEGER, payload_type INTEGER);
		CREATE TABLE observations (id INTEGER PRIMARY KEY, transmission_id INTEGER, observer_idx INTEGER, path_json TEXT, resolved_path TEXT);`
	for _, tc := range []struct {
		name, schema string
		seed         int64
	}{
		{"production indexes", "", 1},
		{"production indexes, other data", "", 2},
		{"no indexes", bare, 3},
	} {
		t.Run(tc.name, func(t *testing.T) {
			db := newHopDepthFileDB2113(t, tc.schema)
			now := time.Now().Truncate(time.Second)
			seedHopDepth2113(t, db, now, 1500, tc.seed)
			for i, win := range hopDepthWindows {
				w := win.name
				got, err := computeHopDepth(context.Background(), db, now, i)
				if err != nil {
					t.Fatal(err)
				}
				want, err := masterHopDepthOracle2113(db, w, now)
				if err != nil {
					t.Fatal(err)
				}
				wantJSON, _ := json.Marshal(normalizeHopDepth2113(want))
				gotJSON, _ := json.Marshal(got)
				if string(wantJSON) != string(gotJSON) {
					t.Errorf("%s differs from master:\nmaster %s\nnew    %s", w, wantJSON, gotJSON)
				}
				if len(want.UnscopedByRepeater) == 0 || len(want.TimeSeries) == 0 {
					t.Errorf("%s: the seed produced an empty answer; the comparison proves nothing", w)
				}
			}
		})
	}
}

// TestHopDepthCancelledPass2113: a cancelled pass returns an error, never a
// partial snapshot (the service then keeps the pass before it).
func TestHopDepthCancelledPass2113(t *testing.T) {
	db := newHopDepthFileDB2113(t, "")
	seedHopDepth2113(t, db, time.Now(), 200, 4)
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if resp, err := computeHopDepth(ctx, db, time.Now(), hopDepth7d); err == nil || resp != nil {
		t.Fatalf("cancelled pass: answer %v err %v, want nil and an error", resp, err)
	}
}

// TestResolvedPathEntryCount2113: where the byte scan accepts a value, its
// count and entries are what encoding/json gives; what the ingestor writes
// is accepted (the fast path is actually taken).
func TestResolvedPathEntryCount2113(t *testing.T) {
	a, b := "aa11", "bb22"
	cases := []string{
		`[]`, `["aa11"]`, `[null]`, `["aa11",null,"bb22"]`, `[""]`, `["",""]`,
		`null`, `[`, `]`, `[,]`, `["aa11",]`, `[,"aa11"]`, `["aa11""bb22"]`, `[nul]`, `[nulll]`,
		`[ "aa11"]`, `["aa11" ]`, `["a\"b"]`, `["a\\b"]`, `["ab"]`, "[\"a\x01\"]", `["é"]`,
		`[1]`, `[true]`, `{"a":1}`, `"aa11"`, `["aa11"]x`, `x["aa11"]`, `["aa11`, `["aa11",null`,
		`[null,null,null]`, `["~"]`, "[\"\x7f\"]",
		`[null,","]`, `["a,b","c"]`, `[",",null,","]`, `["null"]`, `["n",null]`, // a string may hold a comma
	}
	for _, p := range [][]*string{{}, {&a}, {nil}, {&a, nil, &b}, {nil, &b}} {
		raw, _ := json.Marshal(p)
		if _, strict := resolvedPathEntryCount(raw); !strict {
			t.Errorf("ingestor form %s not taken by the fast path", raw)
		}
		cases = append(cases, string(raw))
	}
	rng := rand.New(rand.NewSource(2113))
	alphabet := []byte(`[]",nul\ a1`)
	for i := 0; i < 20000; i++ {
		b := make([]byte, rng.Intn(14))
		for j := range b {
			b[j] = alphabet[rng.Intn(len(alphabet))]
		}
		cases = append(cases, string(b))
	}
	for _, c := range cases {
		n, strict := resolvedPathEntryCount([]byte(c))
		want := unmarshalResolvedPath(c)
		got := decodeResolvedPathEntries([]byte(c), nil)
		if !reflect.DeepEqual(got, want) && !(len(got) == 0 && len(want) == 0) {
			t.Errorf("decode %q = %v, want %v", c, derefAll(got), derefAll(want))
		}
		if strict && n != len(want) {
			t.Errorf("count %q = %d, encoding/json gives %d", c, n, len(want))
		}
	}
}

func derefAll(p []*string) []string {
	out := make([]string, len(p))
	for i, s := range p {
		if s == nil {
			out[i] = "<nil>"
		} else {
			out[i] = *s
		}
	}
	return out
}

// FuzzResolvedPathEntryCount2113 is the same property over arbitrary bytes.
func FuzzResolvedPathEntryCount2113(f *testing.F) {
	for _, s := range []string{`[]`, `["aa"]`, `[null,"b"]`, `[ "a" ]`, `["ab"]`, `null`, `[1]`} {
		f.Add(s)
	}
	f.Fuzz(func(t *testing.T, c string) {
		n, strict := resolvedPathEntryCount([]byte(c))
		want := unmarshalResolvedPath(c)
		if strict && n != len(want) {
			t.Fatalf("count %q = %d, encoding/json gives %d", c, n, len(want))
		}
		got := decodeResolvedPathEntries([]byte(c), nil)
		if !reflect.DeepEqual(got, want) && !(len(got) == 0 && len(want) == 0) {
			t.Fatalf("decode %q = %v, want %v", c, derefAll(got), derefAll(want))
		}
	})
}

// TestHopDepthHist2113: rank lookups and the histogram median are what
// sorting the individual hop values gave.
func TestHopDepthHist2113(t *testing.T) {
	rng := rand.New(rand.NewSource(7))
	for i := 0; i < 2000; i++ {
		n := 1 + rng.Intn(30)
		vals := make([]int, n)
		var h hopDepthHist
		counts := map[int]int{}
		for j := range vals {
			vals[j] = rng.Intn(1 + rng.Intn(12))
			h.inc(vals[j])
			counts[vals[j]]++
		}
		sort.Ints(vals)
		for r := range vals {
			if got := h.at(r); got != vals[r] {
				t.Fatalf("%v: at(%d) = %d, want %d", vals, r, got, vals[r])
			}
		}
		if h.total() != n {
			t.Fatalf("total = %d, want %d", h.total(), n)
		}
		// The frontend median: smallest hop whose cumulative count reaches half.
		cum, want := 0, -1
		for _, v := range vals {
			cum++
			if cum*2 >= n && want < 0 {
				want = v
			}
		}
		if m := h.median(); m == nil || *m != want {
			t.Fatalf("%v: median = %v, want %d", vals, m, want)
		}
		_ = counts
	}
	var empty hopDepthHist
	if empty.median() != nil || len(empty.buckets()) != 0 {
		t.Error("empty histogram: want nil median and no buckets")
	}
}

// hopDepthClock2113 is a settable clock.
type hopDepthClock2113 struct {
	mu sync.Mutex
	t  time.Time
}

func (c *hopDepthClock2113) now() time.Time      { c.mu.Lock(); defer c.mu.Unlock(); return c.t }
func (c *hopDepthClock2113) add(d time.Duration) { c.mu.Lock(); c.t = c.t.Add(d); c.mu.Unlock() }

// hopDepthTestServer2113 is a server whose passes are compute, on clock.
func hopDepthTestServer2113(t *testing.T, compute func(ctx context.Context, w int) (*HopDepthAnalyticsResponse, error)) (*Server, *mux.Router, *hopDepthClock2113) {
	t.Helper()
	srv := NewServer(newHopDepthFileDB2113(t, ""), &Config{Port: 3000}, NewHub())
	clock := &hopDepthClock2113{t: time.Date(2027, 1, 1, 12, 0, 0, 0, time.UTC)}
	svc := srv.hopDepth()
	svc.compute, svc.now = compute, clock.now
	t.Cleanup(srv.stopHopDepth)
	router := mux.NewRouter()
	srv.RegisterRoutes(router)
	return srv, router, clock
}

// hopDepthTestWait bounds every wait in these tests, so a regression that
// blocks (a request computing a window itself, a refresh that never starts)
// fails within seconds instead of at the go test timeout.
const hopDepthTestWait = 5 * time.Second

// waitGate2113 is a fake pass waiting on ch: nil once ch gives, an error when
// ctx ends or after hopDepthTestWait.
func waitGate2113(ctx context.Context, ch <-chan struct{}) error {
	select {
	case <-ch:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	case <-time.After(hopDepthTestWait):
		return errors.New("test gate never opened: a request computed the window itself?")
	}
}

// waitFor2113 polls cond until it holds, failing the test after
// hopDepthTestWait.
func waitFor2113(t *testing.T, what string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(hopDepthTestWait)
	for !cond() {
		if time.Now().After(deadline) {
			t.Fatalf("timed out after %v waiting for %s", hopDepthTestWait, what)
		}
		time.Sleep(time.Millisecond)
	}
}

func fakeHopDepth2113(tag string, w int) *HopDepthAnalyticsResponse {
	return &HopDepthAnalyticsResponse{
		Window:             hopDepthWindows[w].name,
		ScopedHopDepth:     []HopDepthBucket{},
		UnscopedHopDepth:   []HopDepthBucket{},
		UnscopedByRepeater: []RepeaterUnscopedHopDepth{{PublicKey: tag, Name: tag, Count: 1}},
		TimeSeries:         []HopDepthTimePoint{},
	}
}

func hopDepthGet2113(router *mux.Router, window string) (*httptest.ResponseRecorder, HopDepthAnalyticsResponse) {
	w := httptest.NewRecorder()
	router.ServeHTTP(w, httptest.NewRequest("GET", "/api/analytics/hop-depth?window="+window, nil))
	var resp HopDepthAnalyticsResponse
	_ = json.Unmarshal(w.Body.Bytes(), &resp)
	return w, resp
}

// tag returns the repeater tag of a fake answer, or the body on failure.
func hopDepthTag2113(w *httptest.ResponseRecorder, resp HopDepthAnalyticsResponse) string {
	if w.Code != http.StatusOK || len(resp.UnscopedByRepeater) == 0 {
		return fmt.Sprintf("HTTP %d %s", w.Code, w.Body.String())
	}
	return resp.UnscopedByRepeater[0].PublicKey
}

// TestHopDepthFirstAskWaitsOnce2113: requests for a window with no pass yet
// wait for one shared pass of that window; later requests within
// hopDepthMaxAge run none.
func TestHopDepthFirstAskWaitsOnce2113(t *testing.T) {
	var runs [hopDepthWindowCount]atomic.Int32
	release := make(chan struct{})
	_, router, _ := hopDepthTestServer2113(t, func(ctx context.Context, w int) (*HopDepthAnalyticsResponse, error) {
		runs[w].Add(1)
		if err := waitGate2113(ctx, release); err != nil {
			return nil, err
		}
		return fakeHopDepth2113("one", w), nil
	})
	var wg sync.WaitGroup
	got := make([]string, 12)
	for i := range got {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			got[i] = hopDepthTag2113(hopDepthGet2113(router, []string{"24h", "7d", ""}[i%3]))
		}(i)
	}
	time.Sleep(50 * time.Millisecond)
	close(release)
	wg.Wait()
	for i := 0; i < 30; i++ {
		got = append(got, hopDepthTag2113(hopDepthGet2113(router, []string{"24h", "7d"}[i%2])))
	}
	for i, g := range got {
		if g != "one" {
			t.Fatalf("request %d: %s", i, g)
		}
	}
	if a, b, c := runs[hopDepth1h].Load(), runs[hopDepth24h].Load(), runs[hopDepth7d].Load(); a != 0 || b != 1 || c != 1 {
		t.Errorf("passes 1h/24h/7d = %d/%d/%d after 42 requests, want 0/1/1", a, b, c)
	}
}

// TestHopDepthStaleServedWhileRefreshing2113: time alone runs nothing; the
// first request once the pass is hopDepthMaxAge old gets it at once, marked
// stale with its age, and starts exactly one new pass.
func TestHopDepthStaleServedWhileRefreshing2113(t *testing.T) {
	var runs atomic.Int32
	gate := make(chan struct{}, 10)
	gate <- struct{}{} // the first pass may finish at once
	_, router, clock := hopDepthTestServer2113(t, func(ctx context.Context, w int) (*HopDepthAnalyticsResponse, error) {
		k := runs.Add(1)
		if err := waitGate2113(ctx, gate); err != nil {
			return nil, err
		}
		return fakeHopDepth2113(fmt.Sprintf("pass%d", k), w), nil
	})
	w, resp := hopDepthGet2113(router, "7d")
	if g := hopDepthTag2113(w, resp); g != "pass1" || resp.GeneratedAt != "2027-01-01T12:00:00Z" {
		t.Fatalf("first request: %s, generatedAt %q", g, resp.GeneratedAt)
	}
	clock.add(hopDepthMaxAge - time.Second)
	w, resp = hopDepthGet2113(router, "7d")
	if hopDepthTag2113(w, resp) != "pass1" || w.Header().Get(analyticsSnapshotHeader) != "current" ||
		w.Header().Get(analyticsSnapshotAgeHeader) != "1799" || runs.Load() != 1 {
		t.Fatalf("before max age: %s %v, passes %d", hopDepthTag2113(w, resp), w.Header(), runs.Load())
	}
	clock.add(8 * time.Hour) // a quiet night: nothing runs
	if runs.Load() != 1 {
		t.Fatalf("passes while nobody asked: %d", runs.Load())
	}
	w, resp = hopDepthGet2113(router, "7d") // answered while pass 2 is blocked
	if hopDepthTag2113(w, resp) != "pass1" || w.Header().Get(analyticsSnapshotHeader) != "stale" ||
		w.Header().Get(analyticsSnapshotAgeHeader) != fmt.Sprint(int((hopDepthMaxAge-time.Second+8*time.Hour)/time.Second)) {
		t.Fatalf("after a quiet night: %s %v", hopDepthTag2113(w, resp), w.Header())
	}
	hopDepthGet2113(router, "7d") // pass 2 still running: no third
	waitFor2113(t, "the refresh pass to start", func() bool { return runs.Load() == 2 })
	gate <- struct{}{}
	waitFor2113(t, "the refreshed answer", func() bool {
		w, resp = hopDepthGet2113(router, "7d")
		return hopDepthTag2113(w, resp) == "pass2"
	})
	wantAt := time.Date(2027, 1, 1, 12, 0, 0, 0, time.UTC).Add(hopDepthMaxAge - time.Second + 8*time.Hour).Format(time.RFC3339)
	if w.Header().Get(analyticsSnapshotHeader) != "current" || runs.Load() != 2 || resp.GeneratedAt != wantAt {
		t.Fatalf("after the refresh: %s %v, passes %d, generatedAt %q want %q",
			hopDepthTag2113(w, resp), w.Header(), runs.Load(), resp.GeneratedAt, wantAt)
	}
}

// TestHopDepthHourOnRequest2113: 1h reads only the last hour, on the
// request, behind master's 30 s cache, and never starts the wide pass.
func TestHopDepthHourOnRequest2113(t *testing.T) {
	var runs atomic.Int32
	_, router, clock := hopDepthTestServer2113(t, func(ctx context.Context, w int) (*HopDepthAnalyticsResponse, error) {
		k := runs.Add(1)
		if w != hopDepth1h {
			t.Errorf("1h computed window %d", w)
		}
		return fakeHopDepth2113(fmt.Sprintf("h%d", k), w), nil
	})
	w, resp := hopDepthGet2113(router, "1h")
	if hopDepthTag2113(w, resp) != "h1" || resp.Window != "1h" || w.Header().Get(analyticsSnapshotHeader) != "" || resp.GeneratedAt != "" {
		t.Fatalf("1h: %s %v, generatedAt %q (want none: 1h is computed on the request)", hopDepthTag2113(w, resp), w.Header(), resp.GeneratedAt)
	}
	clock.add(hopDepth1hTTL - time.Second)
	if g := hopDepthTag2113(hopDepthGet2113(router, "1h")); g != "h1" {
		t.Errorf("within 30 s: %s, want the cached h1", g)
	}
	clock.add(time.Second)
	if g := hopDepthTag2113(hopDepthGet2113(router, "1h")); g != "h2" {
		t.Errorf("after 30 s: %s, want a new h2", g)
	}
}

// TestHopDepthErrorAndRecovery2113: a failed first pass answers 500 with its
// error and the next request tries again; a failed later pass keeps the
// pass before it.
func TestHopDepthErrorAndRecovery2113(t *testing.T) {
	var fail atomic.Bool
	fail.Store(true)
	var n atomic.Int32
	srv, router, clock := hopDepthTestServer2113(t, func(ctx context.Context, w int) (*HopDepthAnalyticsResponse, error) {
		k := n.Add(1)
		if fail.Load() {
			return nil, errors.New("disk on fire")
		}
		return fakeHopDepth2113(fmt.Sprintf("pass%d", k), w), nil
	})
	if w, _ := hopDepthGet2113(router, "7d"); w.Code != http.StatusInternalServerError || !strings.Contains(w.Body.String(), "disk on fire") {
		t.Fatalf("failed first pass: HTTP %d %s", w.Code, w.Body.String())
	}
	fail.Store(false)
	if g := hopDepthTag2113(hopDepthGet2113(router, "7d")); g != "pass2" {
		t.Fatalf("after recovery: %s", g)
	}
	fail.Store(true)
	clock.add(hopDepthMaxAge)
	hopDepthGet2113(router, "7d") // starts pass 3, which fails
	waitFor2113(t, "pass 3 to end", func() bool { return hopDepthPassDone2113(srv, hopDepth7d) && n.Load() == 3 })
	if g := hopDepthTag2113(hopDepthGet2113(router, "7d")); g != "pass2" {
		t.Fatalf("a failed later pass must keep pass 2: %s", g)
	}
}

// hopDepthPassDone2113 reports whether window w has no pass running.
func hopDepthPassDone2113(srv *Server, w int) bool {
	svc := srv.hopDepth()
	svc.mu.Lock()
	defer svc.mu.Unlock()
	return svc.win[w].running == nil
}

// TestHopDepthPanickingPass2113 (review F1): a pass that panics is a failed
// pass, not the end of the process: the first askers get 500 and are
// released, running is cleared, the next request starts a pass that works,
// and a later pass that panics keeps the answer before it.
func TestHopDepthPanickingPass2113(t *testing.T) {
	var panics atomic.Bool
	panics.Store(true)
	var n atomic.Int32
	srv, router, clock := hopDepthTestServer2113(t, func(ctx context.Context, w int) (*HopDepthAnalyticsResponse, error) {
		k := n.Add(1)
		if panics.Load() {
			panic("test: pass panics")
		}
		return fakeHopDepth2113(fmt.Sprintf("pass%d", k), w), nil
	})
	if w, _ := hopDepthGet2113(router, "24h"); w.Code != http.StatusInternalServerError || !strings.Contains(w.Body.String(), "24h pass panicked") {
		t.Fatalf("panicking first pass: HTTP %d %s", w.Code, w.Body.String())
	}
	if !hopDepthPassDone2113(srv, hopDepth24h) {
		t.Fatal("running still set after the panicking pass")
	}
	panics.Store(false)
	if g := hopDepthTag2113(hopDepthGet2113(router, "24h")); g != "pass2" {
		t.Fatalf("the request after the panic: %s, want pass2", g)
	}
	panics.Store(true)
	clock.add(hopDepthMaxAge)
	if g := hopDepthTag2113(hopDepthGet2113(router, "24h")); g != "pass2" { // starts pass 3, which panics
		t.Fatalf("stale answer: %s", g)
	}
	waitFor2113(t, "pass 3 to end", func() bool { return hopDepthPassDone2113(srv, hopDepth24h) && n.Load() == 3 })
	if g := hopDepthTag2113(hopDepthGet2113(router, "24h")); g != "pass2" {
		t.Fatalf("a panicking later pass must keep pass 2: %s", g)
	}
}

// TestHopDepthServesCacheAfterStop2113 (review F4): while the HTTP server
// drains after stop, the answers already made are still served, even old
// ones, and no new pass starts; a window with no answer yet gets 500, and 1h
// is computed on the request as before.
func TestHopDepthServesCacheAfterStop2113(t *testing.T) {
	var runs [hopDepthWindowCount]atomic.Int32
	srv, router, clock := hopDepthTestServer2113(t, func(ctx context.Context, w int) (*HopDepthAnalyticsResponse, error) {
		k := runs[w].Add(1)
		return fakeHopDepth2113(fmt.Sprintf("pass%d", k), w), nil
	})
	if g := hopDepthTag2113(hopDepthGet2113(router, "24h")); g != "pass1" {
		t.Fatalf("before stop: %s", g)
	}
	srv.stopHopDepth()
	clock.add(hopDepthMaxAge + time.Minute)
	w, resp := hopDepthGet2113(router, "24h")
	if hopDepthTag2113(w, resp) != "pass1" || w.Header().Get(analyticsSnapshotHeader) != "stale" {
		t.Fatalf("24h after stop: %s %v, want the cached pass1", hopDepthTag2113(w, resp), w.Header())
	}
	if r := runs[hopDepth24h].Load(); r != 1 {
		t.Errorf("24h passes after stop: %d, want 1 (no new pass)", r)
	}
	if w, _ := hopDepthGet2113(router, "7d"); w.Code != http.StatusInternalServerError || runs[hopDepth7d].Load() != 0 {
		t.Errorf("7d with no answer after stop: HTTP %d, passes %d; want 500 and none", w.Code, runs[hopDepth7d].Load())
	}
	if g := hopDepthTag2113(hopDepthGet2113(router, "1h")); g != "pass1" {
		t.Errorf("1h after stop: %s, want computed on the request", g)
	}
}

// TestHopDepthStop2113: stop cancels a pass in flight and releases a
// waiting request; nothing starts after stop.
func TestHopDepthStop2113(t *testing.T) {
	started := make(chan struct{})
	srv, router, _ := hopDepthTestServer2113(t, func(ctx context.Context, w int) (*HopDepthAnalyticsResponse, error) {
		close(started)
		<-ctx.Done()
		return nil, ctx.Err()
	})
	done := make(chan int)
	go func() {
		w, _ := hopDepthGet2113(router, "24h")
		done <- w.Code
	}()
	select {
	case <-started:
	case <-time.After(hopDepthTestWait):
		t.Fatal("the first request started no pass")
	}
	srv.stopHopDepth()
	select {
	case code := <-done:
		if code != http.StatusInternalServerError {
			t.Errorf("request waiting at stop: HTTP %d, want 500", code)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("request still waiting after stop")
	}
	srv.stopHopDepth() // idempotent
	if w, _ := hopDepthGet2113(router, "7d"); w.Code != http.StatusInternalServerError {
		t.Errorf("request after stop: HTTP %d, want 500", w.Code)
	}
}
