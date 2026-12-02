package main

import (
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"testing"

	"github.com/meshcore-analyzer/dhm"
)

// #1065 M4 — the orthophoto probe on Datafordeleren's WMTS, with
// map.datafordeler.apiKey as the apikey query parameter. No real key, no
// network: the fake answers wmts.datafordeler.dk.

const wmtsHost = "wmts.datafordeler.dk"

// orthoKeyProbes need map.datafordeler.apiKey.
var orthoKeyProbes = []string{"dhm-ortho-wmts"}

func dafConfig(t *testing.T) string {
	return writeConfig(t, `{"map":{"datafordeler":{"apiKey":" `+testAPIKey+` "}}}`)
}

// With the key, the ortho probe sends exactly the server's request to the
// Datafordeleren WMTS, the key in the query only and last, no token
// header, and the key is printed nowhere.
func TestOrtho1065_ProbeSendsTheKeyAndNeverPrintsIt(t *testing.T) {
	f := newFake(t)
	code, out := runSmoke(t, f, "-config", dafConfig(t))
	if code != 0 {
		t.Fatalf("exit %d\n%s", code, out)
	}
	l := resultLine(t, out, "dhm-ortho-wmts")
	if !strings.HasPrefix(l, "PASS") || !strings.Contains(l, "url=https://"+wmtsHost+"/"+dhm.OrthoWMTSService+"?") {
		t.Fatalf("%q", l)
	}
	// Master's probes add the key at send time (#1065 M3): the printed URL
	// holds no apikey at all, not even a redacted one.
	if strings.Contains(l, "apikey") {
		t.Fatalf("the printed URL names the key: %q", l)
	}
	if strings.Contains(out, testAPIKey) || strings.Contains(out, url.QueryEscape(testAPIKey)) {
		t.Fatalf("key printed:\n%s", out)
	}
	var n int
	for _, s := range f.requests() {
		q, _ := url.ParseQuery(s.rawQuery)
		if s.host != wmtsHost {
			if strings.Contains(s.rawQuery, url.QueryEscape(testAPIKey)) && s.host != "wms.datafordeler.dk" && s.host != "wcs.datafordeler.dk" && s.host != "wfs.datafordeler.dk" {
				t.Errorf("key sent to %s%s", s.host, s.path)
			}
			continue
		}
		n++
		if s.path != "/"+dhm.OrthoWMTSService || q.Get("apikey") != testAPIKey || len(s.header.Values(dhm.TokenHeader)) != 0 ||
			!strings.HasSuffix(s.rawQuery, "&apikey="+url.QueryEscape(testAPIKey)) {
			t.Errorf("%s%s?%s token %q", s.host, s.path, s.rawQuery, s.header.Values(dhm.TokenHeader))
		}
		want := siteTile().OrthoQuery()
		want.Set("apikey", testAPIKey)
		if q.Encode() != want.Encode() {
			t.Errorf("query\n got %s\nwant %s", q.Encode(), want.Encode())
		}
	}
	if n != 1 {
		t.Fatalf("%d requests to %s, want 1", n, wmtsHost)
	}
}

// Without the key the probe is SKIP, naming the key, and nothing goes to
// Datafordeleren; the Dataforsyningen token is not used in its place.
func TestOrtho1065_NoKeySkips(t *testing.T) {
	f := newFake(t)
	code, out := runSmoke(t, f, "-config", writeConfig(t, `{"map":{"dhm":{"token":"`+testToken+`"},"datafordeler":{"apiKey":"  "}}}`))
	if code != 0 {
		t.Fatalf("exit %d\n%s", code, out)
	}
	for _, name := range orthoKeyProbes {
		if l := resultLine(t, out, name); !strings.HasPrefix(l, "SKIP") || !strings.Contains(l, "map.datafordeler.apiKey") {
			t.Errorf("%s: %q", name, l)
		}
	}
	for _, s := range f.requests() {
		if s.host == wmtsHost {
			t.Errorf("request to %s%s without the key", s.host, s.path)
		}
	}
}

// A refused key (401 or 403, with the request echoed back) is REFUSED with
// Datafordeleren's hint (#1065 M2), fails the run, and is never printed.
func TestOrtho1065_RefusedKeyFailsRedacted(t *testing.T) {
	for _, status := range []int{http.StatusUnauthorized, http.StatusForbidden} {
		f := newFake(t)
		f.override = func(w http.ResponseWriter, r *http.Request) bool {
			if r.Host != wmtsHost {
				return false
			}
			w.Header().Set("Content-Type", "text/plain; echo="+r.URL.RawQuery)
			w.WriteHeader(status)
			w.Write([]byte(r.URL.String()))
			return true
		}
		code, out := runSmoke(t, f, "-config", dafConfig(t))
		if code != 1 {
			t.Fatalf("%d: exit %d\n%s", status, code, out)
		}
		if l := resultLine(t, out, "dhm-ortho-wmts"); !strings.HasPrefix(l, "REFUSED") || !strings.Contains(l, "status="+strconv.Itoa(status)) || !strings.Contains(l, "Datafordeleren") {
			t.Fatalf("%d: %q", status, l)
		}
		if strings.Contains(out, testAPIKey) || strings.Contains(out, url.QueryEscape(testAPIKey)) {
			t.Fatalf("%d: key printed:\n%s", status, out)
		}
	}
}

// The key is read the way the server reads map.datafordeler: the exact
// key only, trimmed; a malformed block stops the run without its content.
func TestOrtho1065_LoadKey(t *testing.T) {
	for _, c := range []struct{ body, want string }{
		{`{"map":{"datafordeler":{"apiKey":" abc "}}}`, "abc"},
		{`{"map":{"Datafordeler":{"apiKey":"abc"}}}`, ""},
		{`{"map":{"dhm":{"token":"tok"}}}`, ""},
		{`{}`, ""},
	} {
		toks, err := loadTokens(writeConfig(t, c.body))
		if err != nil {
			t.Fatalf("%s: %v", c.body, err)
		}
		if got := toks[keyDatafordeler]; got != c.want {
			t.Errorf("%s: key %q, want %q", c.body, got, c.want)
		}
	}
	if keyDatafordeler != "map.datafordeler.apiKey" {
		t.Fatalf("keyDatafordeler = %q", keyDatafordeler)
	}
	if _, err := loadTokens(writeConfig(t, `{"map":{"datafordeler":{"apiKey":["leak-me"]}}}`)); err == nil || strings.Contains(err.Error(), "leak-me") {
		t.Fatalf("malformed map.datafordeler: %v", err)
	}
}
