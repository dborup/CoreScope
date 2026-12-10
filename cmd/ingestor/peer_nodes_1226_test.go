package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// #1226 M3a: fetching peer CoreScope node lists into peer_nodes. Every test
// talks to a local httptest server with synthetic nodes, never a real peer.

// synthNode is one row the fake peer serves, shaped like a CoreScope
// /api/nodes row (only the fields the fetcher reads, plus some padding).
type synthNode struct {
	PublicKey string   `json:"public_key"`
	Name      string   `json:"name"`
	Role      string   `json:"role"`
	Lat       *float64 `json:"lat"`
	Lon       *float64 `json:"lon"`
	LastSeen  string   `json:"last_seen"`
	Pad       string   `json:"pad,omitempty"`
}

func synthKey(i int) string { return fmt.Sprintf("%064x", 0xabc000+i) }

func synthNodes(n int) []synthNode {
	out := make([]synthNode, n)
	for i := range out {
		lat, lon := 54.0+float64(i%100)/100, 10.0+float64(i%50)/100
		out[i] = synthNode{
			PublicKey: synthKey(i),
			Name:      fmt.Sprintf("node-%05d", i),
			Role:      []string{"repeater", "room", "companion", "sensor"}[i%4],
			Lat:       &lat, Lon: &lon,
			LastSeen: "2026-12-01T10:00:00Z",
		}
	}
	return out
}

// fakePeer serves /api/nodes the way cmd/server's handleNodes does:
// ?limit= (clamped to maxLimit), ?offset=, {nodes, total, counts, nextOffset}.
type fakePeer struct {
	mu       sync.Mutex
	nodes    []synthNode
	maxLimit int
	failAt   int    // 1-based request number that answers 500; 0 = never
	rawPage  []byte // when set, page one answers with exactly these bytes
	skip     int    // nextOffset jumps this many rows past the page (a post-filter)
	offsets  []int  // ?offset= of every request
	queries  []url.Values
	requests atomic.Int64
	uas      []string
	srv      *httptest.Server
}

func newFakePeer(t *testing.T, nodes []synthNode) *fakePeer {
	p := &fakePeer{nodes: nodes, maxLimit: 2000}
	p.srv = httptest.NewServer(http.HandlerFunc(p.serve))
	t.Cleanup(p.srv.Close)
	return p
}

func (p *fakePeer) serve(w http.ResponseWriter, r *http.Request) {
	n := int(p.requests.Add(1))
	p.mu.Lock()
	defer p.mu.Unlock()
	p.uas = append(p.uas, r.UserAgent())
	p.queries = append(p.queries, r.URL.Query())
	if r.URL.Path != "/api/nodes" {
		http.NotFound(w, r)
		return
	}
	if p.failAt > 0 && n == p.failAt {
		http.Error(w, "boom", http.StatusInternalServerError)
		return
	}
	offset, _ := strconv.Atoi(r.URL.Query().Get("offset"))
	p.offsets = append(p.offsets, offset)
	if p.rawPage != nil { // the raw bytes are page one; after it, the end
		if offset == 0 {
			w.Write(p.rawPage)
		} else {
			w.Write([]byte(`{"nodes":[],"total":0,"nextOffset":0}`))
		}
		return
	}
	limit, _ := strconv.Atoi(r.URL.Query().Get("limit"))
	if limit <= 0 {
		limit = 50
	}
	if limit > p.maxLimit {
		limit = p.maxLimit
	}
	end := offset + limit
	if end > len(p.nodes) {
		end = len(p.nodes)
	}
	page := []synthNode{}
	if offset < len(p.nodes) {
		page = p.nodes[offset:end]
	}
	json.NewEncoder(w).Encode(map[string]any{
		"nodes": page, "total": len(p.nodes), "counts": map[string]int{}, "nextOffset": offset + len(page) + p.skip,
	})
}

func (p *fakePeer) setNodes(nodes []synthNode) {
	p.mu.Lock()
	p.nodes = nodes
	p.mu.Unlock()
}

// testFetcher builds a fetcher with a controllable clock and no jitter or
// page delay; logs go to the returned buffer.
type testClock struct {
	mu sync.Mutex
	t  time.Time
}

func (c *testClock) Now() time.Time { c.mu.Lock(); defer c.mu.Unlock(); return c.t }
func (c *testClock) Advance(d time.Duration) {
	c.mu.Lock()
	c.t = c.t.Add(d)
	c.mu.Unlock()
}

type logBuf struct {
	mu    sync.Mutex
	lines []string
}

func (l *logBuf) Printf(format string, args ...interface{}) {
	l.mu.Lock()
	l.lines = append(l.lines, fmt.Sprintf(format, args...))
	l.mu.Unlock()
}

func (l *logBuf) count(substr string) int {
	l.mu.Lock()
	defer l.mu.Unlock()
	n := 0
	for _, s := range l.lines {
		if strings.Contains(s, substr) {
			n++
		}
	}
	return n
}

func newTestFetcher(store *Store, clock *testClock, logs *logBuf) *peerNodeFetcher {
	lim := defaultPeerFetchLimits()
	lim.PageDelay = 0
	return newPeerNodeFetcher(store, peerFetcherOptions{
		Now:    clock.Now,
		Jitter: func(time.Duration) time.Duration { return 0 },
		Limits: lim,
		Logf:   logs.Printf,
	})
}

func peerRows(t *testing.T, s *Store, source string) map[string]PeerNodeRow {
	t.Helper()
	rows, err := s.db.Query(`SELECT public_key, name, role, lat, lon, last_seen, fetched_at FROM peer_nodes WHERE source = ?`, source)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	out := map[string]PeerNodeRow{}
	for rows.Next() {
		var r PeerNodeRow
		var name, lastSeen sql.NullString
		var lat, lon sql.NullFloat64
		var fetched string
		if err := rows.Scan(&r.PublicKey, &name, &r.Role, &lat, &lon, &lastSeen, &fetched); err != nil {
			t.Fatal(err)
		}
		r.Name = name.String
		if lat.Valid {
			r.Lat, r.Lon = &lat.Float64, &lon.Float64
		}
		r.LastSeen = lastSeen.String
		out[r.PublicKey] = r
	}
	return out
}

func src(name, url string) PeerNodeSource { return PeerNodeSource{Name: name, URL: url} }

var t0 = time.Date(2026, 12, 9, 12, 0, 0, 0, time.UTC)

// ── Config ─────────────────────────────────────────────────────────────

// Default config means no fetch: no sources, the fetcher does not start,
// and a run with no sources makes no request.
func TestPeerNodesDefaultConfigNoFetch1226(t *testing.T) {
	for _, body := range []string{`{}`, `{"propagation":{}}`, `{"propagation":{"peerNodeSources":[]}}`} {
		path := filepath.Join(t.TempDir(), "config.json")
		os.WriteFile(path, []byte(body), 0o644)
		cfg, err := LoadConfig(path)
		if err != nil {
			t.Fatal(err)
		}
		if got := cfg.PeerNodeSources(); len(got) != 0 {
			t.Fatalf("%s: PeerNodeSources = %v, want none", body, got)
		}
		store := newTestStore(t)
		stop, started := startPeerNodeFetcher(cfg, store)
		stop()
		if started {
			t.Fatalf("%s: fetcher started with no sources", body)
		}
	}
	cfg, err := LoadConfig(filepath.Join("..", "..", "config.example.json"))
	if err != nil {
		t.Fatal(err)
	}
	if got := cfg.PeerNodeSources(); len(got) != 0 {
		t.Fatalf("config.example.json enables peer sources: %v", got)
	}
	var calls atomic.Int64
	store := newTestStore(t)
	f := newTestFetcher(store, &testClock{t: t0}, &logBuf{})
	f.client = &http.Client{Transport: roundTripFunc(func(*http.Request) (*http.Response, error) {
		calls.Add(1)
		return nil, fmt.Errorf("no network in this test")
	})}
	f.RunDue(context.Background(), nil)
	if calls.Load() != 0 {
		t.Fatalf("a run with no sources made %d requests", calls.Load())
	}
}

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

// Invalid sources are dropped at config time: bad scheme, no host, empty or
// duplicate name. Placeholder hosts only.
func TestPeerNodeSourcesValidation1226(t *testing.T) {
	body := `{"propagation":{"peerNodeSources":[
		{"name":"a","url":"https://peer.example/"},
		{"name":"b","url":"ftp://peer.example"},
		{"name":"","url":"https://peer.example"},
		{"name":"a","url":"https://other.peer.example"},
		{"name":"c","url":"https:///nohost"},
		{"name":"d","url":"https://user:pw@peer.example"},
		{"name":"e","url":"http://peer.example/sub/?x=1"}
	]}}`
	path := filepath.Join(t.TempDir(), "config.json")
	os.WriteFile(path, []byte(body), 0o644)
	cfg, err := LoadConfig(path)
	if err != nil {
		t.Fatal(err)
	}
	got := cfg.PeerNodeSources()
	if len(got) != 1 || got[0].Name != "a" || got[0].URL != "https://peer.example" {
		t.Fatalf("PeerNodeSources = %+v, want only a=https://peer.example", got)
	}
}

// ── Fetch ──────────────────────────────────────────────────────────────

// Paging is followed to the end, including when the peer clamps ?limit
// below the page size the fetcher asks for, and the User-Agent is honest.
func TestPeerNodesPagingFollowedToEnd1226(t *testing.T) {
	for _, maxLimit := range []int{2000, 120} {
		t.Run(fmt.Sprintf("clamp%d", maxLimit), func(t *testing.T) {
			nodes := synthNodes(1234)
			p := newFakePeer(t, nodes)
			p.maxLimit = maxLimit
			store := newTestStore(t)
			f := newTestFetcher(store, &testClock{t: t0}, &logBuf{})
			res := f.RunDue(context.Background(), []PeerNodeSource{src("peer", p.srv.URL)})
			if len(res) != 1 || res[0].Err != nil {
				t.Fatalf("run: %+v", res)
			}
			got := peerRows(t, store, "peer")
			if len(got) != len(nodes) {
				t.Fatalf("stored %d rows, want %d (requests %d)", len(got), len(nodes), p.requests.Load())
			}
			if _, ok := got[synthKey(1233)]; !ok {
				t.Fatal("last node missing: paging stopped early")
			}
			for _, ua := range p.uas {
				if !strings.Contains(ua, "CoreScope") || !strings.Contains(ua, "github.com/dborup/CoreScope") {
					t.Fatalf("User-Agent %q does not name CoreScope and the repo", ua)
				}
			}
			assertEveryQuery(t, p, "geoFilter", "0")
		})
	}
}

// The response size cap aborts the run and writes nothing.
func TestPeerNodesSizeCapAbortsRun1226(t *testing.T) {
	nodes := synthNodes(300)
	for i := range nodes {
		nodes[i].Pad = strings.Repeat("x", 400)
	}
	p := newFakePeer(t, nodes)
	store := newTestStore(t)
	f := newTestFetcher(store, &testClock{t: t0}, &logBuf{})
	f.limits.MaxBytes = 64 << 10 // the 300 nodes are ~150 KB
	res := f.RunDue(context.Background(), []PeerNodeSource{src("peer", p.srv.URL)})
	if res[0].Err == nil || !strings.Contains(res[0].Err.Error(), "size cap") {
		t.Fatalf("run err = %v, want size cap", res[0].Err)
	}
	if n := len(peerRows(t, store, "peer")); n != 0 {
		t.Fatalf("size-capped run wrote %d rows", n)
	}
}

// The node count cap aborts the run and writes nothing, and a run that
// trips it keeps the previous good copy.
func TestPeerNodesCountCapAbortsRun1226(t *testing.T) {
	p := newFakePeer(t, synthNodes(50))
	store := newTestStore(t)
	clock := &testClock{t: t0}
	f := newTestFetcher(store, clock, &logBuf{})
	f.limits.MaxNodes = 100
	if res := f.RunDue(context.Background(), []PeerNodeSource{src("peer", p.srv.URL)}); res[0].Err != nil {
		t.Fatal(res[0].Err)
	}
	p.setNodes(synthNodes(101))
	clock.Advance(25 * time.Hour)
	res := f.RunDue(context.Background(), []PeerNodeSource{src("peer", p.srv.URL)})
	if res[0].Err == nil || !strings.Contains(res[0].Err.Error(), "node cap") {
		t.Fatalf("run err = %v, want node cap", res[0].Err)
	}
	if n := len(peerRows(t, store, "peer")); n != 50 {
		t.Fatalf("after count-capped run %d rows, want the previous 50", n)
	}
	// A fresh source that trips the cap writes nothing at all.
	p2 := newFakePeer(t, synthNodes(101))
	res = f.RunDue(context.Background(), []PeerNodeSource{src("peer", p.srv.URL), src("p2", p2.srv.URL)})
	if res[1].Err == nil {
		t.Fatal("p2 run did not fail on the node cap")
	}
	if n := len(peerRows(t, store, "p2")); n != 0 {
		t.Fatalf("count-capped run wrote %d rows", n)
	}
}

// A failed fetch keeps the previous rows. The failure is on page 2, after
// page 1 parsed fine, so a fetcher that deleted early would lose them. It
// is logged once per failure streak.
func TestPeerNodesFailedFetchKeepsPrevious1226(t *testing.T) {
	p := newFakePeer(t, synthNodes(30))
	p.maxLimit = 10
	store := newTestStore(t)
	clock := &testClock{t: t0}
	logs := &logBuf{}
	f := newTestFetcher(store, clock, logs)
	f.limits.PageSize = 10
	sources := []PeerNodeSource{src("peer", p.srv.URL)}
	if res := f.RunDue(context.Background(), sources); res[0].Err != nil {
		t.Fatal(res[0].Err)
	}
	before := peerRows(t, store, "peer")

	p.setNodes(synthNodes(25))
	for i := 0; i < 3; i++ {
		clock.Advance(25 * time.Hour)
		p.failAt = int(p.requests.Load()) + 2 // second page of this run
		res := f.RunDue(context.Background(), sources)
		if res[0].Err == nil {
			t.Fatalf("run %d did not fail", i)
		}
		if got := peerRows(t, store, "peer"); len(got) != len(before) {
			t.Fatalf("run %d: %d rows after a failed fetch, want the previous %d", i, len(got), len(before))
		}
	}
	if n := logs.count("[peer-nodes] peer: fetch failed"); n != 1 {
		t.Fatalf("failure logged %d times in one streak, want 1:\n%s", n, strings.Join(logs.lines, "\n"))
	}
	clock.Advance(25 * time.Hour)
	p.failAt = 0
	if res := f.RunDue(context.Background(), sources); res[0].Err != nil {
		t.Fatal(res[0].Err)
	}
	if got := peerRows(t, store, "peer"); len(got) != 25 {
		t.Fatalf("after recovery %d rows, want 25", len(got))
	}
	clock.Advance(25 * time.Hour)
	p.failAt = int(p.requests.Load()) + 1
	f.RunDue(context.Background(), sources)
	if n := logs.count("[peer-nodes] peer: fetch failed"); n != 2 {
		t.Fatalf("a new streak after a success logged %d failures in total, want 2", n)
	}
}

// A malformed page fails the run the same way and keeps the rows.
func TestPeerNodesMalformedPageKeepsPrevious1226(t *testing.T) {
	p := newFakePeer(t, synthNodes(5))
	store := newTestStore(t)
	clock := &testClock{t: t0}
	f := newTestFetcher(store, clock, &logBuf{})
	sources := []PeerNodeSource{src("peer", p.srv.URL)}
	f.RunDue(context.Background(), sources)
	clock.Advance(25 * time.Hour)
	p.rawPage = []byte(`{"nodes": [`)
	if res := f.RunDue(context.Background(), sources); res[0].Err == nil {
		t.Fatal("truncated JSON did not fail the run")
	}
	if n := len(peerRows(t, store, "peer")); n != 5 {
		t.Fatalf("%d rows after a malformed page, want 5", n)
	}
}

// A source removed from config loses its rows at the next run, and at
// startup even when no source is left (the fetcher then never runs).
func TestPeerNodesRemovedSourceDeleted1226(t *testing.T) {
	a := newFakePeer(t, synthNodes(7))
	b := newFakePeer(t, synthNodes(9))
	store := newTestStore(t)
	clock := &testClock{t: t0}
	f := newTestFetcher(store, clock, &logBuf{})
	f.RunDue(context.Background(), []PeerNodeSource{src("a", a.srv.URL), src("b", b.srv.URL)})
	if len(peerRows(t, store, "a")) != 7 || len(peerRows(t, store, "b")) != 9 {
		t.Fatal("setup: both sources should be stored")
	}
	clock.Advance(time.Hour) // not due: only the cleanup can act
	reqs := a.requests.Load()
	f.RunDue(context.Background(), []PeerNodeSource{src("a", a.srv.URL)})
	if n := len(peerRows(t, store, "b")); n != 0 {
		t.Fatalf("removed source b still has %d rows", n)
	}
	if n := len(peerRows(t, store, "a")); n != 7 {
		t.Fatalf("kept source a has %d rows, want 7", n)
	}
	if a.requests.Load() != reqs {
		t.Fatal("cleanup run re-fetched source a inside its interval")
	}
	store.RecordPeerFetchAttempt("gone", t0)
	f.RunDue(context.Background(), []PeerNodeSource{src("a", a.srv.URL)})
	if _, ok, _ := store.PeerFetchAttemptedAt("gone"); ok {
		t.Fatal("a removed source's pending attempt was kept")
	}

	path := filepath.Join(t.TempDir(), "config.json")
	os.WriteFile(path, []byte(`{}`), 0o644)
	cfg, _ := LoadConfig(path)
	stop, started := startPeerNodeFetcher(cfg, store)
	stop()
	if started {
		t.Fatal("fetcher started with no sources")
	}
	if n := len(peerRows(t, store, "a")); n != 0 {
		t.Fatalf("source a still has %d rows after its removal at startup", n)
	}
}

// The minimum interval holds across a simulated restart: a new fetcher on
// the same DB reads fetched_at and does not fetch again inside 24 h.
func TestPeerNodesMinIntervalAcrossRestart1226(t *testing.T) {
	p := newFakePeer(t, synthNodes(12))
	store := newTestStore(t)
	clock := &testClock{t: t0}
	sources := []PeerNodeSource{src("peer", p.srv.URL)}
	newTestFetcher(store, clock, &logBuf{}).RunDue(context.Background(), sources)
	first := p.requests.Load()
	if first == 0 {
		t.Fatal("first run made no request")
	}
	for _, after := range []time.Duration{time.Minute, time.Hour, 23 * time.Hour, peerFetchInterval - time.Second} {
		c := &testClock{t: t0.Add(after)}
		res := newTestFetcher(store, c, &logBuf{}).RunDue(context.Background(), sources) // a restarted process
		if p.requests.Load() != first {
			t.Fatalf("restart %v after the fetch re-fetched (%+v)", after, res)
		}
	}
	// Exactly one interval later the source is due: the guard is "< 24 h".
	c := &testClock{t: t0.Add(peerFetchInterval)}
	newTestFetcher(store, c, &logBuf{}).RunDue(context.Background(), sources)
	if p.requests.Load() == first {
		t.Fatal("no fetch exactly one interval after the last one")
	}
}

// A failed sweep counts against the interval across a restart too: a
// crash-looping ingestor never hammers a failing peer.
func TestPeerNodesMinIntervalAfterFailureAcrossRestart1226(t *testing.T) {
	p := newFakePeer(t, synthNodes(12))
	p.failAt = 1
	store := newTestStore(t)
	sources := []PeerNodeSource{src("peer", p.srv.URL)}
	res := newTestFetcher(store, &testClock{t: t0}, &logBuf{}).RunDue(context.Background(), sources)
	if res[0].Err == nil || p.requests.Load() != 1 {
		t.Fatalf("setup: want one failed request, got %+v after %d", res, p.requests.Load())
	}
	for _, after := range []time.Duration{time.Minute, 6 * time.Hour, 23 * time.Hour} {
		newTestFetcher(store, &testClock{t: t0.Add(after)}, &logBuf{}).RunDue(context.Background(), sources)
		if p.requests.Load() != 1 {
			t.Fatalf("restart %v after a failed sweep re-fetched", after)
		}
	}
	res = newTestFetcher(store, &testClock{t: t0.Add(25 * time.Hour)}, &logBuf{}).RunDue(context.Background(), sources)
	if res[0].Err != nil || len(peerRows(t, store, "peer")) != 12 {
		t.Fatalf("retry after the interval: %+v", res)
	}
	var pending int
	store.db.QueryRow(`SELECT COUNT(*) FROM peer_node_fetches`).Scan(&pending)
	if pending != 0 {
		t.Fatalf("%d pending attempts left after a good sweep", pending)
	}
}

// An answer that is not a node list, or holds no valid node, is a failed
// run: it never replaces the last good copy with nothing.
func TestPeerNodesEmptyAnswerKeepsPrevious1226(t *testing.T) {
	for _, body := range []string{`{}`, `{"nodes":null}`, `{"error":"warming up"}`, `{"nodes":[]}`,
		`{"nodes":[{"public_key":"x","role":"repeater"}]}`} {
		t.Run(body, func(t *testing.T) {
			p := newFakePeer(t, synthNodes(4))
			store := newTestStore(t)
			clock := &testClock{t: t0}
			f := newTestFetcher(store, clock, &logBuf{})
			sources := []PeerNodeSource{src("peer", p.srv.URL)}
			f.RunDue(context.Background(), sources)
			clock.Advance(25 * time.Hour)
			p.rawPage = []byte(body)
			if res := f.RunDue(context.Background(), sources); res[0].Err == nil {
				t.Fatal("run succeeded")
			}
			if n := len(peerRows(t, store, "peer")); n != 4 {
				t.Fatalf("%d rows left, want the previous 4", n)
			}
		})
	}
}

// When a peer's post-filter skips rows, nextOffset runs past offset+page
// and the fetcher must follow it (#1057), not restart inside the gap.
func TestPeerNodesFollowsNextOffset1226(t *testing.T) {
	p := newFakePeer(t, synthNodes(30))
	p.maxLimit, p.skip = 10, 5
	store := newTestStore(t)
	f := newTestFetcher(store, &testClock{t: t0}, &logBuf{})
	f.limits.PageSize = 10
	if res := f.RunDue(context.Background(), []PeerNodeSource{src("peer", p.srv.URL)}); res[0].Err != nil {
		t.Fatal(res[0].Err)
	}
	if got := fmt.Sprint(p.offsets); got != "[0 15 30]" {
		t.Fatalf("offsets requested = %s, want [0 15 30]", got)
	}
	if n := len(peerRows(t, store, "peer")); n != 20 {
		t.Fatalf("stored %d rows, want the 20 served", n)
	}
}

// Within one process a source runs once per interval plus jitter.
func TestPeerNodesJitteredSchedule1226(t *testing.T) {
	p := newFakePeer(t, synthNodes(3))
	store := newTestStore(t)
	clock := &testClock{t: t0}
	f := newTestFetcher(store, clock, &logBuf{})
	f.jitter = func(max time.Duration) time.Duration { return max / 2 }
	sources := []PeerNodeSource{src("peer", p.srv.URL)}
	f.RunDue(context.Background(), sources)
	n := p.requests.Load()
	clock.Advance(peerFetchInterval + peerFetchJitter/2 - time.Minute)
	f.RunDue(context.Background(), sources)
	if p.requests.Load() != n {
		t.Fatal("re-fetched before interval + jitter")
	}
	clock.Advance(2 * time.Minute)
	f.RunDue(context.Background(), sources)
	if p.requests.Load() == n {
		t.Fatal("did not fetch after interval + jitter")
	}
}

// Invalid rows are dropped and counted; valid ones are stored normalised.
func TestPeerNodesInvalidRowsDroppedAndCounted1226(t *testing.T) {
	f64 := func(v float64) *float64 { return &v }
	good := synthNodes(3)
	bad := []synthNode{
		{PublicKey: "abc", Role: "repeater"},                                       // short key
		{PublicKey: strings.Repeat("g", 64), Role: "repeater"},                     // not hex
		{PublicKey: synthKey(100), Role: "wizard"},                                 // unknown role
		{PublicKey: synthKey(101), Role: "repeater", Lat: f64(91), Lon: f64(10)},   // lat out of range
		{PublicKey: synthKey(102), Role: "repeater", Lat: f64(55), Lon: f64(-181)}, // lon out of range
		{PublicKey: synthKey(103), Role: "repeater", Lat: f64(55)},                 // half a position
		{PublicKey: synthKey(0), Role: "repeater", Lat: f64(1), Lon: f64(1)},       // duplicate of good[0]
	}
	upper := synthNode{PublicKey: strings.ToUpper(synthKey(200)), Role: "Repeater", Lat: f64(0), Lon: f64(0)}
	nodes := append(append(append([]synthNode{}, good...), bad...), upper)
	p := newFakePeer(t, nodes)
	// One row whose lat is a string: a per-row decode error, not a failed run.
	raw, _ := json.Marshal(map[string]any{"nodes": nodes, "total": len(nodes), "nextOffset": len(nodes)})
	raw = []byte(strings.Replace(string(raw), `"nodes":[`, `"nodes":[{"public_key":"`+synthKey(300)+`","role":"room","lat":"55"},`, 1))
	p.rawPage = raw
	store := newTestStore(t)
	f := newTestFetcher(store, &testClock{t: t0}, &logBuf{})
	res := f.RunDue(context.Background(), []PeerNodeSource{src("peer", p.srv.URL)})
	if res[0].Err != nil {
		t.Fatal(res[0].Err)
	}
	d := res[0].Dropped
	want := peerNodeDrops{BadKey: 2, BadRole: 1, BadPosition: 3, Duplicate: 1, BadRow: 1}
	if d != want {
		t.Fatalf("dropped = %+v, want %+v", d, want)
	}
	got := peerRows(t, store, "peer")
	if len(got) != 4 {
		t.Fatalf("stored %d rows, want 4 (3 good + 1 normalised)", len(got))
	}
	for _, k := range []string{synthKey(100), synthKey(101), synthKey(102), synthKey(103), synthKey(300)} {
		if _, ok := got[k]; ok {
			t.Fatalf("invalid row %s was stored", k[:8])
		}
	}
	u, ok := got[synthKey(200)]
	if !ok || u.Role != "repeater" || u.Lat != nil {
		t.Fatalf("normalised row = %+v (ok %v), want lower-case key, role repeater, no position for 0,0", u, ok)
	}
	if g := got[synthKey(0)]; g.Lat == nil || *g.Lat != *good[0].Lat {
		t.Fatalf("duplicate replaced the first row: %+v", g)
	}
}

// Replacing a source is atomic: a reader on its own connection only ever
// sees the old set or the new one, never a half-written one.
func TestPeerNodesReplaceIsAtomic1226(t *testing.T) {
	store := newTestStore(t)
	mk := func(n, salt int) []PeerNodeRow {
		rows := make([]PeerNodeRow, n)
		for i := range rows {
			rows[i] = PeerNodeRow{PublicKey: synthKey(salt + i), Name: "n", Role: "repeater"}
		}
		return rows
	}
	setA, setB := mk(1500, 0), mk(900, 100000)
	if err := store.ReplacePeerNodes("peer", setA, t0); err != nil {
		t.Fatal(err)
	}
	ro, err := sql.Open("sqlite", "file:"+store.path+"?mode=ro&_pragma=busy_timeout(5000)")
	if err != nil {
		t.Fatal(err)
	}
	defer ro.Close()
	stop := make(chan struct{})
	// noBadRead can never be a row count, so a half-written set of 0 rows
	// (delete committed, insert not yet) is reported like any other.
	const noBadRead = -1
	var bad atomic.Int64
	bad.Store(noBadRead)
	var reads atomic.Int64
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		for {
			select {
			case <-stop:
				return
			default:
			}
			var n int
			if err := ro.QueryRow(`SELECT COUNT(*) FROM peer_nodes WHERE source = 'peer'`).Scan(&n); err != nil {
				continue
			}
			reads.Add(1)
			if n != len(setA) && n != len(setB) {
				bad.Store(int64(n))
			}
		}
	}()
	for i := 0; i < 20; i++ {
		set := setA
		if i%2 == 0 {
			set = setB
		}
		if err := store.ReplacePeerNodes("peer", set, t0.Add(time.Duration(i)*time.Second)); err != nil {
			t.Fatal(err)
		}
	}
	close(stop)
	wg.Wait()
	if reads.Load() == 0 {
		t.Fatal("reader never read")
	}
	if n := bad.Load(); n != noBadRead {
		t.Fatalf("reader saw a half-written set of %d rows", n)
	}
}

// The table survives OpenStore twice (the migration is idempotent) and has
// exactly the planned columns.
func TestPeerNodesTableSchema1226(t *testing.T) {
	store := newTestStore(t)
	rows, err := store.db.Query(`SELECT name FROM pragma_table_info('peer_nodes') ORDER BY cid`)
	if err != nil {
		t.Fatal(err)
	}
	var cols []string
	for rows.Next() {
		var c string
		rows.Scan(&c)
		cols = append(cols, c)
	}
	rows.Close()
	want := "source,public_key,name,role,lat,lon,last_seen,fetched_at"
	if strings.Join(cols, ",") != want {
		t.Fatalf("peer_nodes columns = %v, want %s", cols, want)
	}
	if has, _ := tableHas(store, "peer_node_fetches", "attempted_at"); !has {
		t.Fatal("peer_node_fetches.attempted_at missing")
	}
	s2, err := OpenStore(store.path)
	if err != nil {
		t.Fatalf("second OpenStore: %v", err)
	}
	s2.backfillWg.Wait()
	s2.Close()
}

func tableHas(s *Store, table, col string) (bool, error) {
	var n int
	err := s.db.QueryRow(`SELECT COUNT(*) FROM pragma_table_info(?) WHERE name = ?`, table, col).Scan(&n)
	return n == 1, err
}

// BenchmarkReplacePeerNodes20k times one full replace at the node cap: the
// time the ingestor's single DB connection is held by a peer sweep.
func BenchmarkReplacePeerNodes20k(b *testing.B) {
	store := newTestStore(b)
	rows := make([]PeerNodeRow, 20000)
	for i := range rows {
		lat, lon := 52.0, 9.0
		rows[i] = PeerNodeRow{PublicKey: synthKey(i), Name: fmt.Sprintf("node-%05d", i), Role: "repeater", Lat: &lat, Lon: &lon, LastSeen: "2026-12-01T10:00:00Z"}
	}
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		if err := store.ReplacePeerNodes("peer", rows, t0); err != nil {
			b.Fatal(err)
		}
	}
}
