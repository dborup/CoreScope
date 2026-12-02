package main

import (
	"net/http"
	"net/url"
	"strings"
	"testing"

	"github.com/meshcore-analyzer/buildings"
)

// #1065 M5: the building footprints are probed on GeoDanmark Vektor's WFS
// on Datafordeleren with map.datafordeler.apiKey as the apikey query
// parameter, exactly as the server's client asks for them.

const buildingsProbe = "buildings-geodkv-wfs"

func TestBuildingsProbeSendsTheKeyInTheQueryOnly(t *testing.T) {
	f := newFake(t)
	code, out := runSmoke(t, f, "-config", bothKeysConfig(t), "-skraafoto-cdn-path", testCDNPath)
	if code != 0 {
		t.Fatalf("exit %d\n%s", code, out)
	}
	l := resultLine(t, out, buildingsProbe)
	if !strings.HasPrefix(l, "PASS") || !strings.Contains(l, "url="+buildings.DefaultBaseURL+"?") || strings.Contains(l, "apikey") {
		t.Fatalf("%q", l)
	}
	if strings.Contains(out, testAPIKey) || strings.Contains(out, url.QueryEscape(testAPIKey)) {
		t.Fatalf("key printed:\n%s", out)
	}
	var n int
	for _, s := range f.requests() {
		if s.host != "wfs.datafordeler.dk" {
			continue
		}
		n++
		q, _ := url.ParseQuery(s.rawQuery)
		if s.path != "/GEODKV/GEODKV_WFS/1.0.0/WFS" || q.Get("apikey") != testAPIKey || q.Get("typeName") != buildings.TypeName ||
			!strings.HasSuffix(s.rawQuery, "&apikey="+url.QueryEscape(testAPIKey)) || s.header.Get("token") != "" {
			t.Errorf("WFS request %s?%s", s.path, s.rawQuery)
		}
	}
	if n != 1 {
		t.Fatalf("%d WFS requests, want 1", n)
	}
}

// Without the key the probe SKIPs and sends nothing: Datafordeleren would
// answer 401.
func TestBuildingsProbeSkipsWithoutTheKey(t *testing.T) {
	f := newFake(t)
	code, out := runSmoke(t, f, "-config", writeConfig(t, `{"map":{"dhm":{"enabled":true,"token":"`+testToken+`"}}}`))
	if code != 0 {
		t.Fatalf("exit %d\n%s", code, out)
	}
	if l := resultLine(t, out, buildingsProbe); !strings.HasPrefix(l, "SKIP") || !strings.Contains(l, "map.datafordeler.apiKey") {
		t.Fatalf("%q", l)
	}
	for _, s := range f.requests() {
		if s.host == "wfs.datafordeler.dk" {
			t.Fatal("the WFS was called without a key")
		}
	}
}

// A refused key (401 or 403: REFUSED, #1065 M2) or an exception report
// (FAIL) fails the run, and nothing printed holds the key, even when
// upstream echoes the request URL.
func TestBuildingsProbeRefusalFailsRedacted(t *testing.T) {
	for _, c := range []struct {
		status  int
		ct      string
		verdict string
		want    string
	}{
		{http.StatusUnauthorized, "text/plain", "REFUSED", "status=401"},
		{http.StatusForbidden, "application/xml", "REFUSED", "status=403"},
		{http.StatusOK, "application/xml", "FAIL", "content type"},
	} {
		f := newFake(t)
		f.override = func(w http.ResponseWriter, r *http.Request) bool {
			if r.Host != "wfs.datafordeler.dk" {
				return false
			}
			w.Header().Set("Content-Type", c.ct)
			w.WriteHeader(c.status)
			w.Write([]byte(r.URL.String()))
			return true
		}
		code, out := runSmoke(t, f, "-config", bothKeysConfig(t))
		if l := resultLine(t, out, buildingsProbe); code != 1 || !strings.HasPrefix(l, c.verdict) || !strings.Contains(l, c.want) {
			t.Errorf("%d: exit %d %q", c.status, code, l)
		}
		if strings.Contains(out, testAPIKey) || strings.Contains(out, url.QueryEscape(testAPIKey)) {
			t.Fatalf("key printed:\n%s", out)
		}
	}
}

// The probe's URL is the client's own SegmentURL on the production base,
// and its key is the Datafordeleren key, not the Dataforsyningen token.
func TestBuildingsProbeURL(t *testing.T) {
	for _, p := range buildProbes(defaultSettings()) {
		if p.name != buildingsProbe {
			continue
		}
		u, err := p.url()
		if err != nil {
			t.Fatal(err)
		}
		if want := buildings.NewClient(buildings.DefaultClientOptions()).SegmentURL(siteSegment()); u != want {
			t.Fatalf("url %s\nwant %s", u, want)
		}
		if p.apiKey != keyDatafordeler || p.token != "" {
			t.Fatalf("apiKey %q token %q", p.apiKey, p.token)
		}
		return
	}
	t.Fatalf("no probe %s", buildingsProbe)
}
