package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// #1226 M3a review round 1: behavioural tests for the fetcher's network
// guards (redirects, byte budget, page cap, timeouts), the restart guard
// with a good copy on disk, the geoFilter=0 request and last_seen
// normalisation. Local httptest servers only; the one placeholder host is
// peer.example, dialled to a local listener.

func assertEveryQuery(t *testing.T, p *fakePeer, key, want string) {
	t.Helper()
	p.mu.Lock()
	defer p.mu.Unlock()
	if len(p.queries) == 0 {
		t.Fatal("the peer got no request")
	}
	for i, q := range p.queries {
		if got, ok := q[key]; !ok || len(got) != 1 || got[0] != want {
			t.Fatalf("request %d: %s = %v, want %q", i+1, key, got, want)
		}
	}
}

// counted wraps h and counts its requests.
func counted(h http.Handler) (http.Handler, *atomic.Int64) {
	var n atomic.Int64
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n.Add(1)
		h.ServeHTTP(w, r)
	}), &n
}

// redirectTo answers every request with a 302 to target (path and query kept).
func redirectTo(target string) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, target+r.URL.RequestURI(), http.StatusFound)
	})
}

// sameHostRedirects redirects each request hops times to itself (a hop
// counter in the query) before handing it to final.
func sameHostRedirects(hops int, final http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		q := r.URL.Query()
		hop, _ := strconv.Atoi(q.Get("hop"))
		if hop < hops {
			q.Set("hop", strconv.Itoa(hop+1))
			http.Redirect(w, r, r.URL.Path+"?"+q.Encode(), http.StatusFound)
			return
		}
		final.ServeHTTP(w, r)
	})
}

func runOne(t *testing.T, f *peerNodeFetcher, url string) peerFetchResult {
	t.Helper()
	res := f.RunDue(context.Background(), []PeerNodeSource{src("peer", url)})
	if len(res) != 1 {
		t.Fatalf("results = %+v, want one", res)
	}
	return res[0]
}

func wantErrContains(t *testing.T, res peerFetchResult, substr string) {
	t.Helper()
	if res.Err == nil || !strings.Contains(res.Err.Error(), substr) {
		t.Fatalf("run err = %v, want one containing %q", res.Err, substr)
	}
}

// ── F3: redirects stay on the configured source ────────────────────────

// A redirect to another host, or to another port on the same host, is
// refused before the other server is ever contacted.
func TestPeerNodesRedirectCrossHostRefused1226(t *testing.T) {
	other := newFakePeer(t, synthNodes(5))
	_, otherPort, _ := net.SplitHostPort(other.srv.Listener.Addr().String())
	for name, target := range map[string]string{
		"other port":     other.srv.URL,                   // http://127.0.0.1:<other>
		"other hostname": "http://localhost:" + otherPort, // same server, different host name
	} {
		t.Run(name, func(t *testing.T) {
			before := other.requests.Load()
			origin := httptest.NewServer(redirectTo(target))
			t.Cleanup(origin.Close)
			store := newTestStore(t)
			res := runOne(t, newTestFetcher(store, &testClock{t: t0}, &logBuf{}), origin.URL)
			wantErrContains(t, res, "redirect leaves the configured host")
			if n := other.requests.Load() - before; n != 0 {
				t.Fatalf("the redirect target was contacted %d times", n)
			}
			if n := len(peerRows(t, store, "peer")); n != 0 {
				t.Fatalf("%d rows stored from a refused redirect", n)
			}
		})
	}
}

// https never drops to http. The guard is checked by its own reason, so it
// is pinned even though the target here also has another port.
func TestPeerNodesRedirectHTTPSDowngradeRefused1226(t *testing.T) {
	plain := newFakePeer(t, synthNodes(5))
	tlsSrv := httptest.NewTLSServer(redirectTo(plain.srv.URL))
	t.Cleanup(tlsSrv.Close)
	f := guardFetcher(newTestStore(t), tlsSrv.Client().Transport, nil)
	res := runOne(t, f, tlsSrv.URL)
	wantErrContains(t, res, "redirect leaves https")
	if n := plain.requests.Load(); n != 0 {
		t.Fatalf("the http target was contacted %d times", n)
	}

	// https to https on the same host is followed: the policy refuses the
	// downgrade, not redirects as such.
	tlsPeer := &fakePeer{nodes: synthNodes(5), maxLimit: 2000}
	tlsOK := httptest.NewTLSServer(sameHostRedirects(1, http.HandlerFunc(tlsPeer.serve)))
	t.Cleanup(tlsOK.Close)
	store := newTestStore(t)
	if res := runOne(t, guardFetcher(store, tlsOK.Client().Transport, nil), tlsOK.URL); res.Err != nil || len(peerRows(t, store, "peer")) != 5 {
		t.Fatalf("https→https same-host redirect: %v", res.Err)
	}
}

// guardFetcher is newTestFetcher with the default client built on rt and
// lookup, so the production redirect policy is the one under test.
func guardFetcher(store *Store, rt http.RoundTripper, lookup func(context.Context, string) ([]netip.Addr, error)) *peerNodeFetcher {
	lim := defaultPeerFetchLimits()
	lim.PageDelay = 0
	return newPeerNodeFetcher(store, peerFetcherOptions{
		Transport: rt,
		LookupIP:  lookup,
		Now:       (&testClock{t: t0}).Now,
		Jitter:    func(time.Duration) time.Duration { return 0 },
		Limits:    lim,
		Logf:      (&logBuf{}).Printf,
	})
}

// At most peerMaxRedirects redirects are followed per request; one more
// fails the run.
func TestPeerNodesRedirectHopLimit1226(t *testing.T) {
	for _, hops := range []int{peerMaxRedirects, peerMaxRedirects + 1} {
		t.Run(fmt.Sprintf("hops%d", hops), func(t *testing.T) {
			p := &fakePeer{nodes: synthNodes(5), maxLimit: 2000}
			srv := httptest.NewServer(sameHostRedirects(hops, http.HandlerFunc(p.serve)))
			t.Cleanup(srv.Close)
			store := newTestStore(t)
			res := runOne(t, newTestFetcher(store, &testClock{t: t0}, &logBuf{}), srv.URL)
			if hops <= peerMaxRedirects {
				if res.Err != nil || len(peerRows(t, store, "peer")) != 5 {
					t.Fatalf("%d redirects: err %v, rows %d; want success", hops, res.Err, len(peerRows(t, store, "peer")))
				}
				return
			}
			wantErrContains(t, res, "too many redirects")
			if p.requests.Load() != 0 {
				t.Fatalf("the final handler was reached after %d redirects", hops)
			}
		})
	}
}

// A configured host name never redirects to an internal address, even on
// the same host and port (DNS rebinding). peer.example is dialled to a
// local listener; the resolver the redirect check uses is faked.
func TestPeerNodesRedirectToInternalAddressRefused1226(t *testing.T) {
	p := &fakePeer{nodes: synthNodes(5), maxLimit: 2000}
	srv := httptest.NewServer(sameHostRedirects(1, http.HandlerFunc(p.serve)))
	t.Cleanup(srv.Close)
	_, port, _ := net.SplitHostPort(srv.Listener.Addr().String())
	dialLocal := &http.Transport{DialContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
		var d net.Dialer
		return d.DialContext(ctx, network, srv.Listener.Addr().String())
	}}
	t.Cleanup(dialLocal.CloseIdleConnections)
	for _, tc := range []struct {
		resolves string
		wantErr  string // "" = followed
	}{
		{"10.1.2.3", "internal address"},
		{"192.168.4.5", "internal address"},
		{"127.0.0.1", "internal address"},
		{"169.254.169.254", "internal address"},
		{"fd00::1", "internal address"},
		{"203.0.113.7", ""}, // TEST-NET-3: public, so the redirect is followed
	} {
		t.Run(tc.resolves, func(t *testing.T) {
			p.requests.Store(0)
			store := newTestStore(t)
			f := guardFetcher(store, dialLocal, func(_ context.Context, host string) ([]netip.Addr, error) {
				if host != "peer.example" {
					return nil, fmt.Errorf("unexpected lookup of %q", host)
				}
				return []netip.Addr{netip.MustParseAddr(tc.resolves)}, nil
			})
			res := runOne(t, f, "http://peer.example:"+port)
			if tc.wantErr == "" {
				if res.Err != nil || len(peerRows(t, store, "peer")) != 5 {
					t.Fatalf("public redirect target: err %v", res.Err)
				}
				return
			}
			wantErrContains(t, res, tc.wantErr)
			if p.requests.Load() != 0 {
				t.Fatal("the redirect to an internal address was followed")
			}
		})
	}
}

// ── F4: byte budget, page cap and timeouts ─────────────────────────────

// The byte budget covers the whole run, not each page: three pages that
// each fit but together do not fail the run.
func TestPeerNodesByteBudgetPerRun1226(t *testing.T) {
	mk := func() (*fakePeer, *peerNodeFetcher, *Store) {
		p := newFakePeer(t, synthNodes(30))
		p.maxLimit = 10
		store := newTestStore(t)
		f := newTestFetcher(store, &testClock{t: t0}, &logBuf{})
		f.limits.PageSize = 10
		return p, f, store
	}
	p, f, _ := mk()
	full := runOne(t, f, p.srv.URL)
	if full.Err != nil || full.Requests != 4 {
		t.Fatalf("setup: %+v, want 4 requests (3 pages + the empty end)", full)
	}
	total := full.Bytes // three ~equal pages: each is far below total-1

	p, f, store := mk()
	f.limits.MaxBytes = total
	if res := runOne(t, f, p.srv.URL); res.Err != nil || len(peerRows(t, store, "peer")) != 30 {
		t.Fatalf("a run of exactly MaxBytes failed: %v", res.Err)
	}

	p, f, store = mk()
	f.limits.MaxBytes = total - 1
	res := runOne(t, f, p.srv.URL)
	wantErrContains(t, res, "size cap")
	if n := len(peerRows(t, store, "peer")); n != 0 {
		t.Fatalf("%d rows stored from a run over the byte budget", n)
	}
}

// The page cap fails a run that needs more pages, after exactly that many
// requests, and lets one that fits through.
func TestPeerNodesPageCap1226(t *testing.T) {
	for _, maxPages := range []int{4, 11} { // 100 nodes in pages of 10: 11 requests
		t.Run(strconv.Itoa(maxPages), func(t *testing.T) {
			p := newFakePeer(t, synthNodes(100))
			p.maxLimit = 10
			store := newTestStore(t)
			f := newTestFetcher(store, &testClock{t: t0}, &logBuf{})
			f.limits.PageSize, f.limits.MaxPages = 10, maxPages
			res := runOne(t, f, p.srv.URL)
			if maxPages == 11 {
				if res.Err != nil || len(peerRows(t, store, "peer")) != 100 {
					t.Fatalf("a run that fits the page cap failed: %v", res.Err)
				}
				return
			}
			wantErrContains(t, res, "page cap")
			if got := p.requests.Load(); got != int64(maxPages) {
				t.Fatalf("%d requests, want exactly the cap of %d", got, maxPages)
			}
			if n := len(peerRows(t, store, "peer")); n != 0 {
				t.Fatalf("%d rows stored from a capped run", n)
			}
		})
	}
}

// endlessPeer serves full pages of fresh nodes forever, each after delay.
func endlessPeer(t *testing.T, delay time.Duration) *httptest.Server {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		select {
		case <-time.After(delay):
		case <-r.Context().Done():
			return
		}
		offset, _ := strconv.Atoi(r.URL.Query().Get("offset"))
		page := make([]synthNode, 10)
		for i := range page {
			page[i] = synthNode{PublicKey: synthKey(offset + i), Role: "repeater"}
		}
		json.NewEncoder(w).Encode(peerPageForTest{Nodes: page, NextOffset: offset + len(page)})
	}))
	t.Cleanup(srv.Close)
	return srv
}

type peerPageForTest struct {
	Nodes      []synthNode `json:"nodes"`
	NextOffset int         `json:"nextOffset"`
}

// The run timeout bounds the whole sweep: a peer whose pages each arrive
// well inside the per-page timeout, but never end, is cut off at the run
// timeout. So is one that stalls the first page inside the page timeout.
func TestPeerNodesRunTimeout1226(t *testing.T) {
	for name, delay := range map[string]time.Duration{"slow pages": 40 * time.Millisecond, "stalled page": time.Minute} {
		t.Run(name, func(t *testing.T) {
			srv := endlessPeer(t, delay)
			store := newTestStore(t)
			f := newTestFetcher(store, &testClock{t: t0}, &logBuf{})
			f.limits.PageSize, f.limits.MaxPages = 10, 100
			f.limits.RequestTimeout, f.limits.RunTimeout = 5*time.Second, 300*time.Millisecond
			start := time.Now()
			res := runOne(t, f, srv.URL)
			if !errors.Is(res.Err, context.DeadlineExceeded) {
				t.Fatalf("run err = %v, want the run deadline", res.Err)
			}
			if el := time.Since(start); el > 3*time.Second {
				t.Fatalf("run took %v with a 300 ms run timeout", el)
			}
			if n := len(peerRows(t, store, "peer")); n != 0 {
				t.Fatalf("%d rows stored from a timed-out run", n)
			}
		})
	}
}

// The per-page timeout cuts off one stalled page well before the run timeout.
func TestPeerNodesRequestTimeout1226(t *testing.T) {
	srv := endlessPeer(t, time.Minute)
	f := newTestFetcher(newTestStore(t), &testClock{t: t0}, &logBuf{})
	f.limits.RequestTimeout, f.limits.RunTimeout = 200*time.Millisecond, 2*time.Minute
	start := time.Now()
	res := runOne(t, f, srv.URL)
	if !errors.Is(res.Err, context.DeadlineExceeded) {
		t.Fatalf("run err = %v, want the page deadline", res.Err)
	}
	if el := time.Since(start); el > 3*time.Second {
		t.Fatalf("run took %v with a 200 ms page timeout", el)
	}
}

// ── F2: restart guard with a good copy on disk ─────────────────────────

// A good sweep on day 1, a failed sweep on day 2, then restarts: the failed
// attempt is newer than the good copy and holds the interval, so restarts
// inside it never re-sweep the peer.
func TestPeerNodesMinIntervalAfterFailureWithGoodCopy1226(t *testing.T) {
	p := newFakePeer(t, synthNodes(12))
	store := newTestStore(t)
	sources := []PeerNodeSource{src("peer", p.srv.URL)}
	if res := newTestFetcher(store, &testClock{t: t0}, &logBuf{}).RunDue(context.Background(), sources); res[0].Err != nil {
		t.Fatal(res[0].Err)
	}
	failAt := t0.Add(25 * time.Hour)
	p.failAt = int(p.requests.Load()) + 1
	res := newTestFetcher(store, &testClock{t: failAt}, &logBuf{}).RunDue(context.Background(), sources)
	if res[0].Err == nil {
		t.Fatal("setup: the day-2 sweep did not fail")
	}
	if len(peerRows(t, store, "peer")) != 12 {
		t.Fatal("setup: the good copy was lost")
	}
	p.failAt = 0
	reqs := p.requests.Load()
	for _, after := range []time.Duration{time.Minute, 6 * time.Hour, peerFetchInterval - time.Second} {
		newTestFetcher(store, &testClock{t: failAt.Add(after)}, &logBuf{}).RunDue(context.Background(), sources)
		if p.requests.Load() != reqs {
			t.Fatalf("restart %v after a failed sweep (good copy on disk) re-fetched", after)
		}
	}
	res = newTestFetcher(store, &testClock{t: failAt.Add(peerFetchInterval)}, &logBuf{}).RunDue(context.Background(), sources)
	if res[0].Err != nil || p.requests.Load() == reqs {
		t.Fatalf("no retry one interval after the failed sweep: %+v", res)
	}
}

// ── F9: last_seen normalisation ────────────────────────────────────────

// last_seen is stored as RFC 3339 UTC whichever form the peer sends, and
// NULL when it cannot be read.
func TestPeerNodesLastSeenNormalised1226(t *testing.T) {
	cases := []struct{ in, want string }{
		{"2026-12-01T10:00:00Z", "2026-12-01T10:00:00Z"},
		{"2026-12-01T12:00:00.250+02:00", "2026-12-01T10:00:00Z"},
		{"2026-12-01 10:00:00", "2026-12-01T10:00:00Z"},
		{" 2026-12-01T10:00:00Z ", "2026-12-01T10:00:00Z"},
		{"yesterday", ""},
		{"", ""},
	}
	nodes := synthNodes(len(cases))
	for i, c := range cases {
		nodes[i].LastSeen = c.in
	}
	p := newFakePeer(t, nodes)
	store := newTestStore(t)
	if res := runOne(t, newTestFetcher(store, &testClock{t: t0}, &logBuf{}), p.srv.URL); res.Err != nil {
		t.Fatal(res.Err)
	}
	got := peerRows(t, store, "peer")
	for i, c := range cases {
		if r := got[synthKey(i)]; r.LastSeen != c.want {
			t.Errorf("last_seen %q stored as %q, want %q", c.in, r.LastSeen, c.want)
		}
	}
	var nulls int
	store.db.QueryRow(`SELECT COUNT(*) FROM peer_nodes WHERE last_seen IS NULL`).Scan(&nulls)
	if nulls != 2 {
		t.Fatalf("%d NULL last_seen, want 2 (unreadable and empty)", nulls)
	}
}

// The redirect policy case by case, for the cases no real server pair can
// produce: a scheme change on the same host and port, default ports, and
// host names that differ only in case.
func TestPeerRedirectPolicyCases1226(t *testing.T) {
	f := guardFetcher(newTestStore(t), nil, func(context.Context, string) ([]netip.Addr, error) {
		return []netip.Addr{netip.MustParseAddr("203.0.113.7")}, nil
	})
	for _, tc := range []struct {
		from, to, wantErr string // wantErr "" = followed
	}{
		{"https://peer.example/api/nodes", "https://PEER.example:443/api/nodes", ""},
		{"http://peer.example/api/nodes", "http://peer.example:80/x", ""},
		{"https://peer.example/api/nodes", "http://peer.example:443/api/nodes", "leaves https"},
		{"http://peer.example/api/nodes", "https://peer.example:80/api/nodes", "changes the scheme"},
		{"https://peer.example/api/nodes", "https://peer.example:8443/api/nodes", "leaves the configured host"},
		{"https://peer.example/api/nodes", "https://other.peer.example/api/nodes", "leaves the configured host"},
		{"https://peer.example/api/nodes", "https://peer.example.evil.example/api/nodes", "leaves the configured host"},
	} {
		from, _ := http.NewRequest(http.MethodGet, tc.from, nil)
		to, _ := http.NewRequest(http.MethodGet, tc.to, nil)
		err := f.checkRedirect(to, []*http.Request{from})
		if tc.wantErr == "" {
			if err != nil {
				t.Errorf("%s → %s refused: %v", tc.from, tc.to, err)
			}
			continue
		}
		if err == nil || !strings.Contains(err.Error(), tc.wantErr) {
			t.Errorf("%s → %s: err %v, want %q", tc.from, tc.to, err, tc.wantErr)
		}
	}
}
