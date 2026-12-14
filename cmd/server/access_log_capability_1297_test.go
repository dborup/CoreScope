package main

import (
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"sort"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/mux"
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
	l, err := startAccessLog(cfg, filepath.Join(dir, "meshcore.db"), router)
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

// capabilityPathParams are the path parameters that carry a capability
// (#1297). A route with one must be registered capability(...), or its id
// reaches the access log.
var capabilityPathParams = map[string]bool{"requestId": true, "photoId": true}

// unmarkedCapabilityRoutes returns the path template of every route of
// router that has a capability path parameter but not the capability mark.
func unmarkedCapabilityRoutes(t *testing.T, router *mux.Router) (unmarked []string, marked int) {
	t.Helper()
	router.Walk(func(route *mux.Route, _ *mux.Router, _ []*mux.Route) error {
		tmpl, err := route.GetPathTemplate()
		if err != nil {
			return nil
		}
		if _, ok := route.GetHandler().(capabilityHandler); ok {
			marked++
			return nil
		}
		names, _ := route.GetVarNames()
		for _, n := range names {
			if capabilityPathParams[n] {
				unmarked = append(unmarked, tmpl)
				break
			}
		}
		return nil
	})
	sort.Strings(unmarked)
	return unmarked, marked
}

// The guard (#1297): every route of the production router with a
// capability path parameter carries the mark, and every marked route is
// one the access log redacts. Built from the route table, so a new route
// with a {requestId} is caught without anyone adding it to a list.
func TestCapabilityRoutesAreMarked(t *testing.T) {
	srv, _ := setupTestServer(t)
	router := productionStyleRouter(t, srv)
	unmarked, marked := unmarkedCapabilityRoutes(t, router)
	if len(unmarked) > 0 {
		t.Errorf("routes with a capability path parameter registered without capability(): %v", unmarked)
	}
	paths := capabilityPaths(router)
	if marked == 0 || len(paths) != marked {
		t.Errorf("%d marked routes, %d capability paths for the access log", marked, len(paths))
	}
	for _, c := range paths {
		vars := 0
		for _, seg := range c.segs {
			if seg == "" {
				vars++
			}
		}
		if vars == 0 {
			t.Errorf("marked route /%s has no variable segment to redact", strings.Join(c.segs, "/"))
		}
		// redactCapabilityPath skips every path outside /api/.
		if !strings.HasPrefix(c.prefix, "/api/") {
			t.Errorf("marked route /%s is not an /api/ route: redactCapabilityPath would never see it", strings.Join(c.segs, "/"))
		}
	}
}

// The guard itself is not vacuous: an unmarked capability route is
// reported, a marked one and an ordinary {id} route are not.
func TestUnmarkedCapabilityRoutesReportsUnmarked(t *testing.T) {
	h := http.HandlerFunc(func(http.ResponseWriter, *http.Request) {})
	r := mux.NewRouter()
	r.Handle("/api/x/requests/{requestId}", h).Methods("GET")
	r.Handle("/api/x/photos/{photoId:[a-f0-9]+}/approve", h).Methods("POST")
	r.Handle("/api/y/requests/{requestId}", capability(h)).Methods("GET")
	r.Handle("/api/nodes/{pubkey}", h).Methods("GET")
	unmarked, marked := unmarkedCapabilityRoutes(t, r)
	if want := []string{"/api/x/photos/{photoId:[a-f0-9]+}/approve", "/api/x/requests/{requestId}"}; strings.Join(unmarked, " ") != strings.Join(want, " ") || marked != 1 {
		t.Errorf("unmarked %v marked %d; want %v and 1", unmarked, marked, want)
	}
}

// redactCapabilityPath on its own: the path is matched segment by segment
// as mux would, in an origin-form URI and an absolute URL alike, and
// anything that is not a marked route's path is returned as is.
func TestRedactCapabilityPath(t *testing.T) {
	h := http.HandlerFunc(func(http.ResponseWriter, *http.Request) {})
	r := mux.NewRouter()
	r.Handle("/api/login/challenge", h).Methods("POST")
	r.Handle("/api/login/{requestId}", capability(h)).Methods("GET")
	r.Handle("/api/claims/{requestId}/photo/{n:[0-9]+}", capability(h)).Methods("POST")
	r.Handle("/api/login/later", h).Methods("POST") // after: mux never reaches it as itself
	r.Handle("/api/{token}/cap", capability(h)).Methods("GET")
	routes := capabilityPaths(r)
	if len(routes) != 3 {
		t.Fatalf("capabilityPaths = %+v", routes)
	}
	for in, want := range map[string]string{
		"/api/login/abc":                       "/api/login/REDACTED",
		"/api/login/abc?x=1#f":                 "/api/login/REDACTED?x=1#f",
		"/api/login/abc#f":                     "/api/login/REDACTED#f",
		"/api/claims/abc/photo/7":              "/api/claims/REDACTED/photo/REDACTED",
		"http://h.example/api/login/abc?q":     "http://h.example/api/login/REDACTED?q",
		"https://h.example:8443/api/login/abc": "https://h.example:8443/api/login/REDACTED",
		"/api/login/later":                     "/api/login/REDACTED",
		"/api/abc/cap":                         "/api/REDACTED/cap",
		"/api/login/cap":                       "/api/login/REDACTED", // the first marked route wins, as in mux
		// As is.
		"/api/login/challenge":                  "/api/login/challenge",
		"/api/login/challenge?x=1":              "/api/login/challenge?x=1",
		"/api/login/":                           "/api/login/",
		"/api/login":                            "/api/login",
		"/api/login/abc/":                       "/api/login/abc/",
		"/api/login//abc":                       "/api/login//abc",
		"/api/claims/abc/photo":                 "/api/claims/abc/photo",
		"/x/api/login/abc":                      "/x/api/login/abc",
		"/?next=/api/login/abc":                 "/?next=/api/login/abc",
		"https://h.example?next=/api/login/abc": "https://h.example?next=/api/login/abc",
		"https://h.example":                     "https://h.example",
		"*":                                     "*",
		"":                                      "",
	} {
		if got := redactCapabilityPath(in, routes); got != want {
			t.Errorf("redactCapabilityPath(%q) = %q, want %q", in, got, want)
		}
	}
	if got := redactCapabilityPath("/api/login/abc", nil); got != "/api/login/abc" {
		t.Errorf("no routes: %q", got)
	}
	// No allocation unless it redacts.
	if n := testing.AllocsPerRun(100, func() { redactCapabilityPath("/api/nodes/abc/health?x=1", routes) }); n != 0 {
		t.Errorf("an ordinary path allocates %v times", n)
	}
	if n := testing.AllocsPerRun(100, func() { redactCapabilityPath("/api/login/abc", routes) }); n != 1 {
		t.Errorf("a capability path allocates %v times, want 1", n)
	}
}

// BenchmarkAccessLogLine (#1297, AGENTS.md rule 0) is what building one log
// line costs the writer goroutine ((*accessLogger).line: resolve and mask
// the address, clean the URI and the Referer): for an ordinary route, and
// for a capability route whose id is redacted. No request waits for it.
func BenchmarkAccessLogLine(b *testing.B) {
	srv := NewServer(nil, &Config{Port: 3000}, NewHub())
	router := newHTTPRouter(srv, NewHub(), filepath.Join(b.TempDir(), "no-public"))
	l := &accessLogger{set: accessLogSettings{v4Bits: 24, v6Bits: 48, capabilityPaths: capabilityPaths(router)}}
	if len(l.set.capabilityPaths) == 0 {
		b.Fatal("no capability routes in the production router")
	}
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

// BenchmarkRedactCapabilityPath is the redaction alone, against the
// production router's capability routes: the match every line pays, and
// the one string a capability line allocates.
func BenchmarkRedactCapabilityPath(b *testing.B) {
	srv := NewServer(nil, &Config{Port: 3000}, NewHub())
	routes := capabilityPaths(newHTTPRouter(srv, NewHub(), filepath.Join(b.TempDir(), "no-public")))
	for _, bc := range []struct{ name, uri string }{
		{"spa", "/"},
		{"ordinary", "/api/nodes/aabbccddeeff00112233445566778899/health?days=7"},
		{"capability", "/api/account/login/" + accessLogCapID},
	} {
		b.Run(bc.name, func(b *testing.B) {
			b.ReportAllocs()
			for i := 0; i < b.N; i++ {
				_ = redactCapabilityPath(bc.uri, routes)
			}
		})
	}
}
