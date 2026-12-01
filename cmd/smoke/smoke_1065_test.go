package main

import (
	"net/http"
	"net/url"
	"strings"
	"testing"

	"github.com/meshcore-analyzer/dhm"
)

// #1065 M3: the DHM WMS overlays are probed on Datafordeleren's WMS with
// map.datafordeler.apiKey as the apikey query parameter; the exaggerated
// hillshade stays on Dataforsyningen with the token header.

const testAPIKey = "SENTINEL-daf/key+1065"

var apiKeyProbes = []string{"dhm-wms-terrain", "dhm-wms-surface", "dhm-wms-contours"}

func bothKeysConfig(t *testing.T) string {
	return writeConfig(t, `{"map":{"datafordeler":{"apiKey":" `+testAPIKey+` "},"dhm":{"enabled":true,"token":"`+testToken+`"}}}`)
}

func TestDatafordelerProbesSendTheKeyInTheQueryOnly(t *testing.T) {
	f := newFake(t)
	code, out := runSmoke(t, f, "-config", bothKeysConfig(t), "-skraafoto-cdn-path", testCDNPath)
	if code != 0 {
		t.Fatalf("exit %d\n%s", code, out)
	}
	for _, n := range apiKeyProbes {
		l := resultLine(t, out, n)
		// The printed URL is built without the key, so it holds no apikey
		// at all, not even a redacted one.
		if !strings.HasPrefix(l, "PASS") || !strings.Contains(l, "url=https://wms.datafordeler.dk/DHMNedboer/dhm/1.0.0/WMS?") ||
			strings.Contains(l, "apikey") {
			t.Errorf("%s: %q", n, l)
		}
	}
	for _, leak := range []string{testAPIKey, url.QueryEscape(testAPIKey)} {
		if strings.Contains(out, leak) {
			t.Fatalf("key printed:\n%s", out)
		}
	}
	var daf int
	for _, s := range f.requests() {
		q, _ := url.ParseQuery(s.rawQuery)
		if s.host == "wfs.datafordeler.dk" || s.host == "wmts.datafordeler.dk" {
			continue // the buildings WFS (M5) and the orthophoto WMTS (M4): their own tests
		}
		if s.host == "wms.datafordeler.dk" {
			daf++
			if s.path != "/"+dhm.WMSService || q.Get("apikey") != testAPIKey || len(s.header.Values(dhm.TokenHeader)) != 0 ||
				!strings.HasSuffix(s.rawQuery, "&apikey="+url.QueryEscape(testAPIKey)) {
				t.Errorf("datafordeler request %s?%s token=%q", s.path, s.rawQuery, s.header.Values(dhm.TokenHeader))
			}
			continue
		}
		// The WCS host takes the key too (#1065 M2); nothing else does.
		if s.host != "wcs.datafordeler.dk" && (q.Has("apikey") || strings.Contains(s.rawQuery, url.QueryEscape(testAPIKey))) {
			t.Errorf("key sent to %s%s", s.host, s.path)
		}
		if s.path == "/"+dhm.ExaggeratedWMSService && s.header.Get(dhm.TokenHeader) != testToken {
			t.Errorf("dhm_temp without the token")
		}
	}
	if daf != len(apiKeyProbes) {
		t.Fatalf("%d Datafordeleren requests, want %d", daf, len(apiKeyProbes))
	}
}

// Without the key the Datafordeleren probes SKIP and send nothing; the
// token probes are unaffected.
func TestNoAPIKeySkipsDatafordelerProbes(t *testing.T) {
	f := newFake(t)
	code, out := runSmoke(t, f, "-config", writeConfig(t, `{"map":{"dhm":{"enabled":true,"token":"`+testToken+`"}}}`))
	if code != 0 {
		t.Fatalf("exit %d\n%s", code, out)
	}
	for _, n := range apiKeyProbes {
		if l := resultLine(t, out, n); !strings.HasPrefix(l, "SKIP") || !strings.Contains(l, "map.datafordeler.apiKey") {
			t.Errorf("%s: %q", n, l)
		}
	}
	if l := resultLine(t, out, "dhm-wms-terrain-exaggerated"); !strings.HasPrefix(l, "PASS") {
		t.Errorf("exaggerated: %q", l)
	}
	for _, s := range f.requests() {
		if strings.HasSuffix(s.host, ".datafordeler.dk") {
			t.Fatalf("Datafordeleren called without a key: %s", s.path)
		}
	}
}

// A refusal echoing the request URL is printed without the key.
func TestDatafordelerRefusalIsRedacted(t *testing.T) {
	f := newFake(t)
	f.override = func(w http.ResponseWriter, r *http.Request) bool {
		if r.Host != "wms.datafordeler.dk" {
			return false
		}
		w.WriteHeader(http.StatusUnauthorized)
		w.Write([]byte(r.URL.String()))
		return true
	}
	code, out := runSmoke(t, f, "-config", bothKeysConfig(t))
	if code != 1 {
		t.Fatalf("exit %d\n%s", code, out)
	}
	for _, n := range apiKeyProbes {
		// #1065 M2: a 401 is REFUSED, with a fixed hint in place of the body.
		if l := resultLine(t, out, n); !strings.HasPrefix(l, "REFUSED") || !strings.Contains(l, "status=401") {
			t.Errorf("%s: %q", n, l)
		}
	}
	if strings.Contains(out, testAPIKey) || strings.Contains(out, url.QueryEscape(testAPIKey)) {
		t.Fatalf("key printed:\n%s", out)
	}
}

// The key is read from map.datafordeler.apiKey, exact block name only.
func TestLoadTokensReadsTheDatafordelerKey(t *testing.T) {
	for body, want := range map[string]string{
		`{"map":{"datafordeler":{"apiKey":" k1 "}}}`:                   "k1",
		`{"map":{"Datafordeler":{"apiKey":"k1"}}}`:                     "",
		`{"map":{"dhm":{"token":"t"}}}`:                                "",
		`{"map":{"dhm":{"apiKey":"k"}}}`:                               "",
		`{"map":{"datafordeler":{"apiKey":"k2"},"dhm":{}}}`:            "k2",
		`{"map":{"datafordeler":{"apiKey":"k3"},"dhm":{"token":"t"}}}`: "k3",
	} {
		toks, err := loadTokens(writeConfig(t, body))
		if err != nil {
			t.Fatalf("%s: %v", body, err)
		}
		if got := toks[keyDatafordeler]; got != want {
			t.Errorf("%s: key %q, want %q", body, got, want)
		}
	}
	if _, err := loadTokens(writeConfig(t, `{"map":{"datafordeler":{"apiKey":["leak-me"]}}}`)); err == nil || strings.Contains(err.Error(), "leak-me") {
		t.Fatalf("malformed map.datafordeler: %v", err)
	}
	if _, err := loadTokens(writeConfig(t, `{"map":{"datafordeler":"leak-me"}}`)); err == nil || strings.Contains(err.Error(), "leak-me") {
		t.Fatalf("map.datafordeler as a string: %v", err)
	}
	if toks, _ := loadTokens(writeConfig(t, `{"map":{"datafordeler":{"apiKey":"k9"}}}`)); len(toks.secrets()) != 1 {
		t.Fatalf("secrets %d, want the key for the redactor", len(toks.secrets()))
	}
}

// The probe URLs are the client's own builder on its production bases.
func TestDatafordelerProbeURLs(t *testing.T) {
	k := siteTile()
	urls := map[string]probe{}
	for _, p := range buildProbes(defaultSettings()) {
		urls[p.name] = p
	}
	for _, n := range apiKeyProbes {
		p := urls[n]
		o, _ := dhm.LookupOverlay(strings.TrimPrefix(n, "dhm-wms-"))
		o = o.Resolve(dhm.HillshadeTerrain)
		u, _ := p.url()
		if want := "https://wms.datafordeler.dk/" + dhm.WMSService + "?" + k.OverlayQuery(o).Encode(); u != want {
			t.Errorf("%s\n got %s\nwant %s", n, u, want)
		}
		if p.apiKey != keyDatafordeler || p.token != "" {
			t.Errorf("%s: apiKey %q token %q", n, p.apiKey, p.token)
		}
	}
	if p := urls["dhm-wms-terrain-exaggerated"]; p.token != tokenDHM || p.apiKey != "" {
		t.Errorf("exaggerated: apiKey %q token %q", p.apiKey, p.token)
	}
}
