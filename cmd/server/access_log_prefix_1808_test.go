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
		"//api/prefix/suggest", "/api//prefix/check", "/api/./prefix/check", "/api/nodes?search=keepme"}
	for i, ln := range lines {
		if ln.URI != want[i] {
			t.Errorf("line %d: %q, want %q", i, ln.URI, want[i])
		}
	}
}
