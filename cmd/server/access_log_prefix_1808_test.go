package main

// #1808: the access log writes /api/prefix/* without its query string.

import (
	"net/http/httptest"
	"strings"
	"testing"
)

// The access log writes /api/prefix/* without its query string: neither a
// point nor anything pasted is stored next to the caller's address.
func TestPrefixAccessLogDropsQuery1808(t *testing.T) {
	e := newEnv1808(t, nil, baseRows1808(), nil)
	set := testAccessLogSettings(t)
	l := newTestAccessLogger(t, set)
	h := l.wrap(e.router)
	secret := strings.Repeat("cd", 64)
	for _, u := range []string{
		"/api/prefix/suggest?at=55.719,12.518&reach=20",
		"/api/prefix/check?key=" + secret,
		"/api/prefix/check?prefix=" + secret + "&postnr=8000",
		"/api/prefix/Check?at=55.719,12.518",
		"//api/prefix/suggest?at=55.719,12.518",
		"/api//prefix/check?key=" + secret,
		"/api/./prefix/check?at=55.719,12.518",
		"/api/nodes?search=keepme",
	} {
		req := httptest.NewRequest("GET", u, nil)
		req.RemoteAddr = "203.0.113.5:1"
		h.ServeHTTP(httptest.NewRecorder(), req)
	}
	l.Close()
	raw, lines := readAccessLogLines(t, set.path)
	if len(lines) != 8 {
		t.Fatalf("%d lines: %s", len(lines), raw)
	}
	for _, bad := range []string{"55.719", "12.518", secret[:16], "reach=", "postnr"} {
		if strings.Contains(raw, bad) {
			t.Fatalf("access log holds %q:\n%s", bad, raw)
		}
	}
	want := []string{"/api/prefix/suggest", "/api/prefix/check", "/api/prefix/check", "/api/prefix/Check",
		"/api/prefix/suggest", "/api/prefix/check", "/api/prefix/check", "/api/nodes?search=keepme"}
	for i, ln := range lines {
		if ln.URI != want[i] {
			t.Errorf("line %d: %q, want %q", i, ln.URI, want[i])
		}
	}
}

// A value in the path under /api/prefix/ never reaches the log either
// (PR#2079 review F2): an integrator who sends a key REST-style
// (/api/prefix/check/<key>) gets a 404, and the line keeps only
// /api/prefix/REDACTED. A known route is written as the router sees it
// (decoded and cleaned), so a key in a segment that cleaning removes is
// gone too; the Referer gets the same treatment.
func TestPrefixAccessLogDropsPathValue1808(t *testing.T) {
	e := newEnv1808(t, nil, baseRows1808(), nil)
	set := testAccessLogSettings(t)
	l := newTestAccessLogger(t, set)
	h := l.wrap(e.router)
	secret := strings.Repeat("ef", 64)
	cases := []struct{ uri, referer, want, wantRef string }{
		{"/api/prefix/check/" + secret, "", "/api/prefix/REDACTED", ""},
		{"/api/prefix/" + secret + "?at=55.719,12.518", "", "/api/prefix/REDACTED", ""},
		{"/api/prefix/" + secret + "/../check?key=" + secret, "", "/api/prefix/check", ""},
		{"/api/prefix/x" + secret + "/../../nodes", "", "/api/prefix/REDACTED", ""},
		{"/api/%70refix/check/" + secret, "", "/api/prefix/REDACTED", ""},
		{"/api/%70refix/x" + secret + "/../../nodes", "", "/api/prefix/REDACTED", ""},
		{"/api/prefix/check%2F" + secret, "", "/api/prefix/REDACTED", ""},
		{"/api/nodes", "https://other.example/api/prefix/check/" + secret + "?key=" + secret,
			"/api/nodes", "https://other.example/api/prefix/REDACTED"},
		{"/api/nodes", "https://other.example/api/prefix/suggest?at=55.719,12.518",
			"/api/nodes", "https://other.example/api/prefix/suggest"},
		{"/api/nodes/" + secret[:64], "", "/api/nodes/" + secret[:64], ""},
	}
	for _, c := range cases {
		req := httptest.NewRequest("GET", c.uri, nil)
		req.RemoteAddr = "203.0.113.5:1"
		if c.referer != "" {
			req.Header.Set("Referer", c.referer)
		}
		h.ServeHTTP(httptest.NewRecorder(), req)
	}
	l.Close()
	raw, lines := readAccessLogLines(t, set.path)
	if len(lines) != len(cases) {
		t.Fatalf("%d lines: %s", len(lines), raw)
	}
	for _, bad := range []string{secret, "55.719"} {
		if strings.Count(raw, bad) != 0 {
			t.Errorf("access log holds %.16s…", bad)
		}
	}
	for i, ln := range lines {
		if ln.URI != cases[i].want || ln.Referer != cases[i].wantRef {
			t.Errorf("line %d: %q %q, want %q %q", i, ln.URI, ln.Referer, cases[i].want, cases[i].wantRef)
		}
	}
}
