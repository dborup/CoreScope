package main

import (
	"context"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"sync/atomic"
	"testing"
	"unicode/utf8"
)

// #1226 M3a review round 2 (N1–N3): the attempt is recorded before the
// first request, every resolved redirect address is checked and a failed
// lookup refuses the redirect, and names are capped at 64 bytes on a rune
// boundary. Local httptest servers only; peer.example is dialled to a
// local listener.

// ── N1: the attempt is recorded before any request ────────────────────

// A sweep that never finishes (a crash or OOM mid-sweep) must still count
// against the interval, so the attempt row has to exist before the peer
// sees its first request. The handler checks the store at that moment.
func TestPeerNodesAttemptRecordedBeforeFirstRequest1226(t *testing.T) {
	store := newTestStore(t)
	p := &fakePeer{nodes: synthNodes(5), maxLimit: 2000}
	var checked, recordedFirst atomic.Bool
	var checkErr atomic.Value
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if checked.CompareAndSwap(false, true) {
			at, ok, err := store.PeerFetchAttemptedAt("peer")
			if err != nil {
				checkErr.Store(err)
			}
			recordedFirst.Store(ok && at.Equal(t0))
		}
		p.serve(w, r)
	}))
	t.Cleanup(srv.Close)

	res := runOne(t, newTestFetcher(store, &testClock{t: t0}, &logBuf{}), srv.URL)
	if res.Err != nil {
		t.Fatalf("run err = %v", res.Err)
	}
	if !checked.Load() {
		t.Fatal("the peer got no request")
	}
	if err, _ := checkErr.Load().(error); err != nil {
		t.Fatalf("reading the attempt from the handler: %v", err)
	}
	if !recordedFirst.Load() {
		t.Fatal("no attempt at t0 was recorded when the first request arrived: a crash mid-sweep would not count against the interval")
	}
	if got := len(peerRows(t, store, "peer")); got != 5 {
		t.Fatalf("stored %d rows, want 5", got)
	}
}

// ── N2: every resolved address, and a failed lookup ───────────────────

// The redirect check looks at every address the target resolves to, not
// only the first, and refuses the redirect when the lookup fails. Run end
// to end: on a refusal the final handler is never reached.
func TestPeerNodesRedirectLookupAllAddressesAndErrors1226(t *testing.T) {
	p := &fakePeer{nodes: synthNodes(5), maxLimit: 2000}
	srv := httptest.NewServer(sameHostRedirects(1, http.HandlerFunc(p.serve)))
	t.Cleanup(srv.Close)
	_, port, _ := net.SplitHostPort(srv.Listener.Addr().String())
	dialLocal := &http.Transport{DialContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
		var d net.Dialer
		return d.DialContext(ctx, network, srv.Listener.Addr().String())
	}}
	t.Cleanup(dialLocal.CloseIdleConnections)
	addrs := func(ss ...string) []netip.Addr {
		out := make([]netip.Addr, len(ss))
		for i, s := range ss {
			out[i] = netip.MustParseAddr(s)
		}
		return out
	}
	for _, tc := range []struct {
		name    string
		addrs   []netip.Addr
		err     error
		wantErr string // "" = followed
	}{
		{"public-then-private", addrs("203.0.113.7", "10.1.2.3"), nil, "internal address (10.1.2.3)"},
		{"public-public-loopback", addrs("203.0.113.7", "198.51.100.9", "127.0.0.1"), nil, "internal address (127.0.0.1)"},
		{"public-then-ula", addrs("2001:db8::7", "fd00::1"), nil, "internal address (fd00::1)"},
		{"lookup-error", nil, errors.New("no such host"), "resolving peer.example"},
		{"all-public", addrs("203.0.113.7", "198.51.100.9", "2001:db8::7"), nil, ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			p.requests.Store(0)
			store := newTestStore(t)
			var lookups atomic.Int64
			f := guardFetcher(store, dialLocal, func(_ context.Context, host string) ([]netip.Addr, error) {
				lookups.Add(1)
				if host != "peer.example" {
					t.Errorf("unexpected lookup of %q", host)
				}
				return tc.addrs, tc.err
			})
			res := runOne(t, f, "http://peer.example:"+port)
			if lookups.Load() == 0 {
				t.Fatal("the redirect target was never resolved")
			}
			if tc.wantErr == "" {
				if res.Err != nil || len(peerRows(t, store, "peer")) != 5 {
					t.Fatalf("all-public redirect target: err %v, rows %d", res.Err, len(peerRows(t, store, "peer")))
				}
				return
			}
			wantErrContains(t, res, tc.wantErr)
			if p.requests.Load() != 0 {
				t.Fatal("the redirect was followed")
			}
			if got := len(peerRows(t, store, "peer")); got != 0 {
				t.Fatalf("stored %d rows after a refused redirect", got)
			}
		})
	}
}

// ── N3: the 64-byte name cap ──────────────────────────────────────────

// A name longer than maxPeerNodeNameByte is cut to at most that many
// bytes, never inside a multi-byte rune.
func TestPeerNodeNameCappedOnRuneBoundary1226(t *testing.T) {
	a := func(n int) string { return strings.Repeat("a", n) }
	for _, tc := range []struct {
		name, in, want string
	}{
		{"short", "node-1", "node-1"},
		{"exactly-64", a(64), a(64)},
		{"ascii-70", a(70), a(64)},
		{"2-byte-ends-at-64", a(62) + "é", a(62) + "é"},
		{"2-byte-straddles-64", a(63) + "é" + a(5), a(63)},
		{"3-byte-straddles-64", a(62) + "€" + a(5), a(62)},
		{"4-byte-straddles-64", a(61) + "📡" + a(5), a(61)},
		{"4-byte-ends-at-64", a(60) + "📡" + "zz", a(60) + "📡"},
		{"all-multibyte", strings.Repeat("ø", 40), strings.Repeat("ø", 32)},
		{"trimmed-first", "  " + a(64) + "  ", a(64)},
	} {
		t.Run(tc.name, func(t *testing.T) {
			raw, _ := json.Marshal(map[string]any{"public_key": synthKey(1), "role": "repeater", "name": tc.in})
			var drops peerNodeDrops
			row, ok := validatePeerNode(raw, &drops)
			if !ok {
				t.Fatalf("row dropped: %+v", drops)
			}
			if row.Name != tc.want {
				t.Fatalf("name = %q (%d bytes), want %q (%d bytes)", row.Name, len(row.Name), tc.want, len(tc.want))
			}
			if len(row.Name) > maxPeerNodeNameByte || !utf8.ValidString(row.Name) {
				t.Fatalf("name %q: %d bytes, valid UTF-8 %v", row.Name, len(row.Name), utf8.ValidString(row.Name))
			}
		})
	}

	// End to end: the cap holds for a name the fetcher stores.
	nodes := synthNodes(1)
	nodes[0].Name = strings.Repeat("a", 63) + "é" + strings.Repeat("b", 100)
	p := newFakePeer(t, nodes)
	store := newTestStore(t)
	if res := runOne(t, newTestFetcher(store, &testClock{t: t0}, &logBuf{}), p.srv.URL); res.Err != nil {
		t.Fatal(res.Err)
	}
	if got := peerRows(t, store, "peer")[synthKey(0)].Name; got != strings.Repeat("a", 63) {
		t.Fatalf("stored name = %q (%d bytes), want 63 × a", got, len(got))
	}
}
