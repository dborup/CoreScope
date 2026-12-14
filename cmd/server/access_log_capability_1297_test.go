package main

import (
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// accessLogCapID stands in for a live capability id: it must never appear in
// the log.
const accessLogCapID = "c0ffee0123456789abcdef0123456789"

// #1297: a capability id in a request path never reaches the access log.
// Through the production chain (newHTTPRouter, wrapHTTPHandler and the
// logger startAccessLog opens), every capability route is logged with the
// id replaced by REDACTED, and an ordinary route exactly as sent.
func TestAccessLogRedactsCapabilityPaths(t *testing.T) {
	srv, _ := setupTestServer(t)
	router := productionStyleRouter(t, srv)
	dir := t.TempDir()
	cfg := &Config{AccessLog: &AccessLogConfig{Enabled: true, Path: filepath.Join(dir, "access.log")}}
	l, err := startAccessLog(cfg, filepath.Join(dir, "meshcore.db"))
	if err != nil || l == nil {
		t.Fatalf("startAccessLog = %v, %v", l, err)
	}
	defer l.Close()
	ts := httptest.NewServer(wrapHTTPHandler(srv.cfg, srv.store, router, l))

	id := accessLogCapID
	cases := []struct{ method, uri, referer, want, wantReferer string }{
		// Capability routes: the id is the whole of the access.
		{"GET", "/api/account/login/" + id, "", "/api/account/login/REDACTED", ""},
		{"HEAD", "/api/account/login/" + id, "", "/api/account/login/REDACTED", ""},
		{"GET", "/api/account/requests/" + id, "", "/api/account/requests/REDACTED", ""},
		{"GET", "/api/account/identities/requests/" + id, "", "/api/account/identities/requests/REDACTED", ""},
		{"GET", "/api/account/links/requests/" + id, "", "/api/account/links/requests/REDACTED", ""},
		{"GET", "/api/antenna-claims/requests/" + id, "", "/api/antenna-claims/requests/REDACTED", ""},
		{"POST", "/api/antenna-claims/requests/" + id + "/photo", "", "/api/antenna-claims/requests/REDACTED/photo", ""},
		{"GET", "/api/antenna-claims/photos/" + id, "", "/api/antenna-claims/photos/REDACTED", ""},
		{"GET", "/api/channel-proposals/requests/" + id, "", "/api/channel-proposals/requests/REDACTED", ""},
		{"GET", "/api/admin/antenna-claims/photos/" + id, "", "/api/admin/antenna-claims/photos/REDACTED", ""},
		{"POST", "/api/admin/antenna-claims/photos/" + id + "/approve", "", "/api/admin/antenna-claims/photos/REDACTED/approve", ""},
		{"POST", "/api/admin/antenna-claims/photos/" + id + "/reject", "", "/api/admin/antenna-claims/photos/REDACTED/reject", ""},
		// With a secret query key as well, and in the Referer alike.
		{"GET", "/api/account/login/" + id + "?token=" + id + "&x=1", "https://site.example/api/account/requests/" + id + "?a=b",
			"/api/account/login/REDACTED?token=REDACTED&x=1", "https://site.example/api/account/requests/REDACTED?a=b"},
		// Ordinary routes, logged as sent: also the static siblings that
		// mux matches before /api/account/login/{requestId}.
		{"GET", "/api/stats", "https://site.example/#/nodes", "/api/stats", "https://site.example/#/nodes"},
		{"GET", "/api/nodes/aabbccddeeff00112233445566778899/health", "", "/api/nodes/aabbccddeeff00112233445566778899/health", ""},
		{"GET", "/api/packets/12345", "", "/api/packets/12345", ""},
		{"POST", "/api/account/login", "", "/api/account/login", ""},
		{"POST", "/api/account/login/challenge", "", "/api/account/login/challenge", ""},
		{"POST", "/api/account/login/signed", "", "/api/account/login/signed", ""},
		{"GET", "/api/antenna-claims/config", "", "/api/antenna-claims/config", ""},
		{"GET", "/api/admin/antenna-claims/photos", "", "/api/admin/antenna-claims/photos", ""},
		{"GET", "/api/account/login/" + id + "/extra", "", "/api/account/login/" + id + "/extra", ""},
	}
	for _, c := range cases {
		req, _ := http.NewRequest(c.method, ts.URL+c.uri, nil)
		if c.referer != "" {
			req.Header.Set("Referer", c.referer)
		}
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("%s %s: %v", c.method, c.uri, err)
		}
		resp.Body.Close()
	}
	ts.Close() // every handler has returned, so every line is queued
	if err := l.Close(); err != nil {
		t.Fatal(err)
	}

	raw, lines := readAccessLogLines(t, cfg.AccessLog.Path)
	if len(lines) != len(cases) {
		t.Fatalf("%d lines for %d requests:\n%s", len(lines), len(cases), raw)
	}
	for i, c := range cases {
		ln := lines[i]
		if ln.Method != c.method || ln.URI != c.want || ln.Referer != c.wantReferer {
			t.Errorf("%s %s (referer %q) logged as %s %s (referer %q), want uri %s referer %q",
				c.method, c.uri, c.referer, ln.Method, ln.URI, ln.Referer, c.want, c.wantReferer)
		}
	}
	// Every case but the last puts the id in a capability position only.
	if n := strings.Count(raw, id); n != 1 {
		t.Errorf("the capability id appears %d times in the log, want once (the non-route /extra path):\n%s", n, raw)
	}
}

// BenchmarkAccessLogLine (#1297, AGENTS.md rule 0) is what building one log
// line costs the writer goroutine ((*accessLogger).line: resolve and mask
// the address, clean the URI and the Referer): for an ordinary route, and
// for a capability route whose id is redacted. No request waits for it.
func BenchmarkAccessLogLine(b *testing.B) {
	l := &accessLogger{set: accessLogSettings{v4Bits: 24, v6Bits: 48}}
	entry := func(uri string) accessLogEntry {
		return accessLogEntry{start: time.Now(), dur: 1234 * time.Microsecond, remoteAddr: "203.0.113.77:41234",
			method: "GET", host: "site.example", uri: uri, ua: "Mozilla/5.0 (X11; Linux x86_64)",
			referer: "https://site.example/", proto: "HTTP/1.1", status: 200, bytes: 512}
	}
	for _, bc := range []struct{ name, uri string }{
		{"ordinary", "/api/nodes/aabbccddeeff00112233445566778899/health?days=7"},
		{"capability", "/api/account/login/" + accessLogCapID},
	} {
		b.Run(bc.name, func(b *testing.B) {
			e := entry(bc.uri)
			b.ReportAllocs()
			b.ResetTimer()
			for i := 0; i < b.N; i++ {
				_ = l.line(&e)
			}
		})
	}
}
