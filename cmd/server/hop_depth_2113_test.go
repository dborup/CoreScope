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

// hopDepthWindowFor runs one background pass now and returns one window's
// answer.
func hopDepthWindowFor(db *DB, window string) (*HopDepthAnalyticsResponse, error) {
	snap, err := computeHopDepthSnapshot(context.Background(), db, time.Now())
	if err != nil {
		return nil, err
	}
	return snap.byWindow[window], nil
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
			snap, err := computeHopDepthSnapshot(context.Background(), db, now)
			if err != nil {
				t.Fatal(err)
			}
			for _, w := range []string{"1h", "24h", "7d"} {
				want, err := masterHopDepthOracle2113(db, w, now)
				if err != nil {
					t.Fatal(err)
				}
				wantJSON, _ := json.Marshal(normalizeHopDepth2113(want))
				gotJSON, _ := json.Marshal(snap.byWindow[w])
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
// partial snapshot (the recomputer then keeps the snapshot before it).
func TestHopDepthCancelledPass2113(t *testing.T) {
	db := newHopDepthFileDB2113(t, "")
	seedHopDepth2113(t, db, time.Now(), 200, 4)
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if snap, err := computeHopDepthSnapshot(ctx, db, time.Now()); err == nil || snap != nil {
		t.Fatalf("cancelled pass: snapshot %v err %v, want nil and an error", snap, err)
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

// hopDepthTestServer2113 is a server whose pass is compute.
func hopDepthTestServer2113(t *testing.T, cfg *Config, compute func(ctx context.Context) (*hopDepthSnapshot, error)) (*Server, *mux.Router) {
	t.Helper()
	db := newHopDepthFileDB2113(t, "")
	if cfg == nil {
		cfg = &Config{Port: 3000}
	}
	srv := NewServer(db, cfg, NewHub())
	if compute != nil {
		srv.hopDepth().compute = compute
	}
	t.Cleanup(srv.stopHopDepthRecomputer)
	router := mux.NewRouter()
	srv.RegisterRoutes(router)
	return srv, router
}

func fakeHopDepthSnapshot2113(tag string) *hopDepthSnapshot {
	s := &hopDepthSnapshot{byWindow: map[string]*HopDepthAnalyticsResponse{}}
	for _, w := range []string{"1h", "24h", "7d"} {
		s.byWindow[w] = &HopDepthAnalyticsResponse{
			Window:             w,
			ScopedHopDepth:     []HopDepthBucket{},
			UnscopedHopDepth:   []HopDepthBucket{},
			UnscopedByRepeater: []RepeaterUnscopedHopDepth{{PublicKey: tag, Name: tag, Count: 1}},
			TimeSeries:         []HopDepthTimePoint{},
		}
	}
	return s
}

func hopDepthGet2113(router *mux.Router, window string) (int, HopDepthAnalyticsResponse, string) {
	req := httptest.NewRequest("GET", "/api/analytics/hop-depth?window="+window, nil)
	w := httptest.NewRecorder()
	router.ServeHTTP(w, req)
	var resp HopDepthAnalyticsResponse
	_ = json.Unmarshal(w.Body.Bytes(), &resp)
	return w.Code, resp, w.Body.String()
}

// TestHopDepthOnePassServesAllRequests2113: requests that arrive before the
// first pass wait for it together, and no request runs a pass of its own.
func TestHopDepthOnePassServesAllRequests2113(t *testing.T) {
	var runs atomic.Int32
	release := make(chan struct{})
	_, router := hopDepthTestServer2113(t, nil, func(ctx context.Context) (*hopDepthSnapshot, error) {
		runs.Add(1)
		<-release
		return fakeHopDepthSnapshot2113("one"), nil
	})
	var wg sync.WaitGroup
	codes := make([]int, 12)
	for i := range codes {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			codes[i], _, _ = hopDepthGet2113(router, []string{"1h", "24h", "7d"}[i%3])
		}(i)
	}
	time.Sleep(50 * time.Millisecond)
	close(release)
	wg.Wait()
	for i, c := range codes {
		if c != http.StatusOK {
			t.Errorf("waiting request %d: HTTP %d", i, c)
		}
	}
	for i := 0; i < 30; i++ {
		w := []string{"1h", "24h", "7d", ""}[i%4]
		code, resp, body := hopDepthGet2113(router, w)
		if w == "" {
			w = "24h"
		}
		if code != http.StatusOK || resp.Window != w || resp.UnscopedByRepeater[0].PublicKey != "one" {
			t.Fatalf("window %q: HTTP %d %s", w, code, body)
		}
	}
	if n := runs.Load(); n != 1 {
		t.Errorf("passes = %d after 42 requests, want 1", n)
	}
}

// TestHopDepthFollowsAnalyticsConfig2113: the pass uses the analytics
// interval and pauseWhenIdle, and no key of its own.
func TestHopDepthFollowsAnalyticsConfig2113(t *testing.T) {
	cfg := &Config{Port: 3000, Analytics: &AnalyticsConfig{DefaultIntervalSeconds: 7, PauseWhenIdle: true}}
	srv, _ := hopDepthTestServer2113(t, cfg, func(ctx context.Context) (*hopDepthSnapshot, error) {
		return fakeHopDepthSnapshot2113("cfg"), nil
	})
	svc := srv.startHopDepthRecomputer()
	if svc.recomp.interval != 7*time.Second || !svc.recomp.pauseWhenIdle {
		t.Errorf("interval %v pauseWhenIdle %v, want 7s true", svc.recomp.interval, svc.recomp.pauseWhenIdle)
	}
	// #492: with pauseWhenIdle a response says how old its snapshot is.
	_, router := hopDepthTestServer2113(t, cfg, func(ctx context.Context) (*hopDepthSnapshot, error) {
		return fakeHopDepthSnapshot2113("hdr"), nil
	})
	hopDepthGet2113(router, "24h") // waits for the first pass
	req := httptest.NewRequest("GET", "/api/analytics/hop-depth?window=24h", nil)
	w := httptest.NewRecorder()
	router.ServeHTTP(w, req)
	if w.Header().Get(analyticsSnapshotHeader) != "current" || w.Header().Get(analyticsSnapshotAgeHeader) == "" {
		t.Errorf("pauseWhenIdle: headers %v, want %s: current and an age", w.Header(), analyticsSnapshotHeader)
	}
	srv2, router2 := hopDepthTestServer2113(t, nil, func(ctx context.Context) (*hopDepthSnapshot, error) {
		return fakeHopDepthSnapshot2113("nohdr"), nil
	})
	hopDepthGet2113(router2, "24h")
	w = httptest.NewRecorder()
	router2.ServeHTTP(w, httptest.NewRequest("GET", "/api/analytics/hop-depth?window=24h", nil))
	if w.Header().Get(analyticsSnapshotHeader) != "" {
		t.Errorf("pauseWhenIdle off: %s set", analyticsSnapshotHeader)
	}
	if rc := srv2.startHopDepthRecomputer().recomp; rc.interval != 5*time.Minute || rc.pauseWhenIdle {
		t.Errorf("defaults: interval %v pauseWhenIdle %v, want 5m false", rc.interval, rc.pauseWhenIdle)
	}
}

// TestHopDepthErrorAndRecovery2113: a failed first pass answers 500 with its
// error; the next successful pass is served; a failed later pass keeps the
// snapshot before it.
func TestHopDepthErrorAndRecovery2113(t *testing.T) {
	var fail atomic.Bool
	fail.Store(true)
	var n atomic.Int32
	srv, router := hopDepthTestServer2113(t, nil, func(ctx context.Context) (*hopDepthSnapshot, error) {
		k := n.Add(1)
		if fail.Load() {
			return nil, errors.New("disk on fire")
		}
		return fakeHopDepthSnapshot2113(fmt.Sprintf("pass%d", k)), nil
	})
	if code, _, body := hopDepthGet2113(router, "7d"); code != http.StatusInternalServerError || !strings.Contains(body, "disk on fire") {
		t.Fatalf("failed first pass: HTTP %d %s", code, body)
	}
	fail.Store(false)
	srv.hopDepth().recomp.RecomputeNow()
	if code, resp, body := hopDepthGet2113(router, "7d"); code != http.StatusOK || resp.UnscopedByRepeater[0].PublicKey != "pass2" {
		t.Fatalf("after recovery: HTTP %d %s", code, body)
	}
	fail.Store(true)
	srv.hopDepth().recomp.RecomputeNow()
	if code, resp, body := hopDepthGet2113(router, "1h"); code != http.StatusOK || resp.UnscopedByRepeater[0].PublicKey != "pass2" {
		t.Fatalf("failed later pass must keep the snapshot: HTTP %d %s", code, body)
	}
}

// TestHopDepthStop2113: stop cancels a pass in flight and releases a
// waiting request; nothing starts after stop.
func TestHopDepthStop2113(t *testing.T) {
	started := make(chan struct{})
	srv, router := hopDepthTestServer2113(t, nil, func(ctx context.Context) (*hopDepthSnapshot, error) {
		close(started)
		<-ctx.Done()
		return nil, ctx.Err()
	})
	done := make(chan int)
	go func() {
		code, _, _ := hopDepthGet2113(router, "24h")
		done <- code
	}()
	<-started
	t0 := time.Now()
	srv.stopHopDepthRecomputer()
	if d := time.Since(t0); d > 2*time.Second {
		t.Errorf("stop took %v; the pass in flight was not cancelled", d)
	}
	select {
	case code := <-done:
		if code != http.StatusInternalServerError {
			t.Errorf("request waiting at stop: HTTP %d, want 500", code)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("request still waiting after stop")
	}
	srv.stopHopDepthRecomputer() // idempotent

	srv2, router2 := hopDepthTestServer2113(t, nil, func(ctx context.Context) (*hopDepthSnapshot, error) {
		t.Error("a pass ran after stop")
		return nil, nil
	})
	srv2.stopHopDepthRecomputer()
	if code, _, _ := hopDepthGet2113(router2, "1h"); code != http.StatusInternalServerError {
		t.Errorf("request after stop: HTTP %d, want 500", code)
	}
	if srv2.startHopDepthRecomputer().recomp != nil {
		t.Error("start after stop created a recomputer")
	}
}

// BenchmarkHopDepth2113 compares master's three per-request reads with one
// background pass, on 20,000 transmissions.
func BenchmarkHopDepth2113(b *testing.B) {
	db := newHopDepthFileDB2113(b, "")
	now := time.Now().Truncate(time.Second)
	seedHopDepth2113(b, db, now, 20000, 9)
	b.Run("master-3-windows", func(b *testing.B) {
		for i := 0; i < b.N; i++ {
			for _, w := range []string{"1h", "24h", "7d"} {
				if _, err := masterHopDepthOracle2113(db, w, now); err != nil {
					b.Fatal(err)
				}
			}
		}
	})
	b.Run("one-pass", func(b *testing.B) {
		for i := 0; i < b.N; i++ {
			if _, err := computeHopDepthSnapshot(context.Background(), db, now); err != nil {
				b.Fatal(err)
			}
		}
	})
}
