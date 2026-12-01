package main

import (
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"testing"

	"github.com/meshcore-analyzer/dhm"
)

// #1065 M2: the DHM WCS probes go to Datafordeleren with the key of
// map.datafordeler.apiKey as the `apikey` query parameter, and an upstream
// that refuses (401/403) or has closed a service is reported as REFUSED
// with a fixed hint, never with its own text.

const testAPIKey = "SENTINEL-smoke-daf-key-1065"

const wcsHost = "wcs.datafordeler.dk"

var keyProbes = []string{"dhm-wcs-dtm", "dhm-wcs-dsm", "dhm-wcs-elevation"}

func bothKeysConfig(t *testing.T) string {
	return writeConfig(t, `{"map":{"dhm":{"enabled":true,"token":"`+testToken+`"},"datafordeler":{"apiKey":"`+testAPIKey+`"}}}`)
}

func TestDAF1065_WCSProbesSendTheKeyInTheQuery(t *testing.T) {
	f := newFake(t)
	code, out := runSmoke(t, f, "-config", bothKeysConfig(t), "-skraafoto-cdn-path", testCDNPath)
	if code != 0 {
		t.Fatalf("exit %d\n%s", code, out)
	}
	for _, n := range keyProbes {
		l := resultLine(t, out, n)
		if !strings.HasPrefix(l, "PASS") || !strings.Contains(l, "url=https://"+wcsHost+"/"+dhm.WCSService+"?") ||
			!strings.Contains(l, "apikey="+redacted) {
			t.Errorf("%s: %q", n, l)
		}
	}
	if strings.Contains(out, testAPIKey) || strings.Contains(out, testToken) {
		t.Fatalf("a secret is printed:\n%s", out)
	}
	var wcs int
	for _, s := range f.requests() {
		q, _ := url.ParseQuery(s.rawQuery)
		if s.host == wcsHost {
			wcs++
			if s.path != "/DHMNedboer/dhm_wcs/1.0.0/WCS" || q.Get("apikey") != testAPIKey ||
				!strings.HasSuffix(s.rawQuery, "&apikey="+url.QueryEscape(testAPIKey)) || len(s.header.Values(dhm.TokenHeader)) != 0 {
				t.Errorf("WCS request %s?%s token %q", s.path, s.rawQuery, s.header.Values(dhm.TokenHeader))
			}
			continue
		}
		if strings.Contains(strings.ToLower(s.rawQuery), "apikey") {
			t.Errorf("the key went to %s%s", s.host, s.path)
		}
	}
	if wcs != len(keyProbes) {
		t.Fatalf("%d WCS requests, want %d", wcs, len(keyProbes))
	}
}

// The old token alone: the WCS probes SKIP and name the key they need;
// nothing goes to Datafordeleren.
func TestDAF1065_NoKeySkipsTheWCSProbes(t *testing.T) {
	f := newFake(t)
	code, out := runSmoke(t, f, "-config", writeConfig(t, `{"map":{"dhm":{"enabled":true,"token":"`+testToken+`"}}}`))
	if code != 0 {
		t.Fatalf("exit %d\n%s", code, out)
	}
	for _, n := range keyProbes {
		if l := resultLine(t, out, n); !strings.HasPrefix(l, "SKIP") || !strings.Contains(l, "map.datafordeler.apiKey") {
			t.Errorf("%s: %q", n, l)
		}
	}
	for _, s := range f.requests() {
		if s.host == wcsHost {
			t.Fatalf("WCS called without the key: %s", s.path)
		}
	}
}

// 401 and 403 are REFUSED with the platform's fixed hint, count as a
// failure, and print neither the key nor the upstream's text.
func TestDAF1065_RefusedUpstreamIsReportedClearly(t *testing.T) {
	cases := []struct {
		name, host, probe string
		status            int
		hint              []string
	}{
		{"Datafordeleren 401", wcsHost, "dhm-wcs-dtm", 401, []string{"Datafordeleren", "map.datafordeler.apiKey", "15 minutes"}},
		{"Datafordeleren 403", wcsHost, "dhm-wcs-dsm", 403, []string{"Datafordeleren", "services.datafordeler.dk"}},
		{"Dataforsyningen 403", "api.dataforsyningen.dk", "dhm-wms-surface", 403, []string{"Dataforsyningen", "closed", "map.dhm.token"}},
		{"Dataforsyningen 401", "api.dataforsyningen.dk", "dhm-ortho-wmts", 401, []string{"Dataforsyningen", "map.dhm.token"}},
		{"keyless 403", "www.kulturarv.dk", "heritage-wfs", 403, []string{"refused", "closed"}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			f := newFake(t)
			f.override = func(w http.ResponseWriter, r *http.Request) bool {
				if r.Host != tc.host {
					return false
				}
				w.Header().Set("Content-Type", "text/plain")
				w.WriteHeader(tc.status)
				w.Write([]byte("Unauthorized access " + r.URL.String()))
				return true
			}
			code, out := runSmoke(t, f, "-config", bothKeysConfig(t))
			if code != 1 {
				t.Fatalf("exit %d\n%s", code, out)
			}
			l := resultLine(t, out, tc.probe)
			if !strings.HasPrefix(l, "REFUSED") || !strings.Contains(l, "status="+strconv.Itoa(tc.status)) {
				t.Fatalf("%q", l)
			}
			for _, h := range tc.hint {
				if !strings.Contains(l, h) {
					t.Errorf("hint lacks %q: %q", h, l)
				}
			}
			if strings.Contains(out, "Unauthorized access") || strings.Contains(out, testAPIKey) || strings.Contains(out, testToken) {
				t.Fatalf("upstream text or a secret printed:\n%s", out)
			}
		})
	}
	// Any other status is still a plain FAIL.
	f := newFake(t)
	f.override = func(w http.ResponseWriter, r *http.Request) bool {
		if r.Host != wcsHost {
			return false
		}
		w.WriteHeader(500)
		return true
	}
	code, out := runSmoke(t, f, "-config", bothKeysConfig(t))
	if l := resultLine(t, out, "dhm-wcs-dtm"); code != 1 || !strings.HasPrefix(l, "FAIL") {
		t.Fatalf("exit %d: %q", code, l)
	}
}

// The key is read the way the server reads it: map.datafordeler.apiKey,
// the exact block name, trimmed; map.dhm never carries it.
func TestDAF1065_LoadTokensReadsTheKey(t *testing.T) {
	cases := []struct {
		body, want string
	}{
		{`{"map":{"datafordeler":{"apiKey":" k "}}}`, "k"},
		{`{"map":{"dhm":{"token":"t"},"datafordeler":{"apiKey":"k"}}}`, "k"},
		{`{"map":{"Datafordeler":{"apiKey":"k"}}}`, ""},
		{`{"map":{"dhm":{"apiKey":"k"}}}`, ""},
		{`{"map":{}}`, ""},
	}
	for _, c := range cases {
		toks, err := loadTokens(writeConfig(t, c.body))
		if err != nil {
			t.Fatalf("%s: %v", c.body, err)
		}
		if got := toks[tokenDAF]; got != c.want {
			t.Errorf("%s: key %q, want %q", c.body, got, c.want)
		}
	}
	if _, err := loadTokens(writeConfig(t, `{"map":{"datafordeler":{"apiKey":["leak-me"]}}}`)); err == nil || strings.Contains(err.Error(), "leak-me") {
		t.Fatalf("malformed map.datafordeler: %v", err)
	}
	if _, err := loadTokens(writeConfig(t, `{"map":{"datafordeler":"leak-me"}}`)); err == nil || strings.Contains(err.Error(), "leak-me") {
		t.Fatalf("map.datafordeler as a string: %v", err)
	}
}

// The WCS probe URLs are the client's own builder on Datafordeleren's
// production host, without the key (it is added when sent).
func TestDAF1065_WCSProbeURLsAreTheClientBuilder(t *testing.T) {
	urls := map[string]string{}
	for _, p := range buildProbes(defaultSettings()) {
		if p.url != nil {
			if u, err := p.url(); err == nil {
				urls[p.name] = u
			}
		}
	}
	elev, _ := dhm.ElevationRaster(siteTileAt(dhm.ElevationMaxZoom))
	want := map[string]string{
		"dhm-wcs-dtm":       dhm.RequestURL(dhm.DefaultWCSBaseURL, dhm.WCSService, siteRaster(dhm.ModelTerrain).CoverageQuery()),
		"dhm-wcs-dsm":       dhm.RequestURL(dhm.DefaultWCSBaseURL, dhm.WCSService, siteRaster(dhm.ModelSurface).CoverageQuery()),
		"dhm-wcs-elevation": dhm.RequestURL(dhm.DefaultWCSBaseURL, dhm.WCSService, elev.CoverageQuery()),
	}
	for n, w := range want {
		if urls[n] != w || !strings.HasPrefix(w, "https://wcs.datafordeler.dk/DHMNedboer/dhm_wcs/1.0.0/WCS?") || strings.Contains(w, "apikey") {
			t.Errorf("%s\n got %s\nwant %s", n, urls[n], w)
		}
	}
}

// An apikey parameter is redacted by name too, even when its value is not
// a configured secret (an upstream that echoes a different key).
func TestDAF1065_RedactsAnyAPIKeyParameter(t *testing.T) {
	r := newRedactor()
	in := "url=https://wcs.datafordeler.dk/DHMNedboer/dhm_wcs/1.0.0/WCS?service=WCS&apikey=some-other-key&x=1"
	want := "url=https://wcs.datafordeler.dk/DHMNedboer/dhm_wcs/1.0.0/WCS?service=WCS&apikey=" + redacted + "&x=1"
	if got := r.redact(in); got != want {
		t.Fatalf("%s\nwant %s", got, want)
	}
}
