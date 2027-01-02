package dhm

import (
	"context"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"testing"
	"time"
)

// #1065 M3 — the terrain and surface hillshades and the contours come from
// Datafordeleren's WMS with the API key in the `apikey` query parameter;
// the exaggerated hillshade (wms/dhm_temp) stays on Dataforsyningen with the
// map.dhm.token header. Every test runs against httptest fakes: no real
// key, no network.

const testAPIKey = "dafkey-1065-SECRET/+= do-not-leak"

// newPlatformClient is a client whose Dataforsyningen base is dfs and whose
// Datafordeleren bases (WMS, WCS, WMTS) are daf.
func newPlatformClient(t *testing.T, dfs, daf *upstream, cfg Config, logs *logSink) *Client {
	t.Helper()
	o := DefaultClientOptions()
	o.BaseURL = dfs.srv.URL + "/"
	o.WMSBaseURL = daf.srv.URL + "/"
	o.WCSBaseURL = daf.srv.URL + "/"
	o.WMTSBaseURL = daf.srv.URL + "/" // #1065 M4: never the real host
	o.Timeout = 2 * time.Second
	o.Logf = logs.logf
	o.LogEvery = 0
	c := NewClient(cfg, o)
	if c == nil {
		t.Fatal("NewClient returned nil for an active config")
	}
	return c
}

func bothKeys() Config {
	return Config{Enabled: true, Token: testToken, DatafordelerAPIKey: testAPIKey}
}

// wantTileQuery is the test's own, hand-written GetMap query for overlay
// layer/style at tile k: an independent statement of the request shape
// Datafordeleren's WMS answered for the coordinator's key checks (T2/T3).
func wantTileQuery(k TileKey, layer, style string) url.Values {
	b := k.BBox()
	f := func(v float64) string { return strconv.FormatFloat(v, 'f', -1, 64) }
	return url.Values{
		"service":     {"WMS"},
		"request":     {"GetMap"},
		"version":     {"1.3.0"},
		"layers":      {layer},
		"styles":      {style},
		"format":      {"image/png"},
		"transparent": {"TRUE"},
		"width":       {"256"},
		"height":      {"256"},
		"crs":         {"EPSG:3857"},
		"bbox":        {f(b[0]) + "," + f(b[1]) + "," + f(b[2]) + "," + f(b[3])},
	}
}

func TestDHM1065_ServicesAndBases(t *testing.T) {
	if WMSService != "DHMNedboer/dhm/1.0.0/WMS" {
		t.Fatalf("WMSService %q", WMSService)
	}
	if DefaultWMSBaseURL != "https://wms.datafordeler.dk/" {
		t.Fatalf("DefaultWMSBaseURL %q", DefaultWMSBaseURL)
	}
	o := DefaultClientOptions()
	if o.WMSBaseURL != DefaultWMSBaseURL || o.WMTSBaseURL != DefaultWMTSBaseURL || o.BaseURL != DefaultBaseURL || o.WCSBaseURL != DefaultWCSBaseURL {
		t.Fatalf("default bases %q %q %q %q", o.BaseURL, o.WMSBaseURL, o.WMTSBaseURL, o.WCSBaseURL)
	}
	if DefaultWCSBaseURL != "https://wcs.datafordeler.dk/" {
		t.Fatalf("DefaultWCSBaseURL %q", DefaultWCSBaseURL)
	}
	cases := []struct {
		service string
		base    string
		apiKey  bool
	}{
		{WMSService, "https://wms.datafordeler.dk/", true},
		{ExaggeratedWMSService, "https://api.dataforsyningen.dk/", false},
		{WCSService, "https://wcs.datafordeler.dk/", true}, // #1065 M2: not the WMS host
		// #1065 M4: the orthophoto is on Datafordeleren's WMTS host.
		{OrthoWMTSService, "https://wmts.datafordeler.dk/", true},
	}
	for _, c := range cases {
		if got := DefaultServiceBaseURL(c.service); got != c.base {
			t.Errorf("%s: base %q, want %q", c.service, got, c.base)
		}
		if got := UsesAPIKey(c.service); got != c.apiKey {
			t.Errorf("%s: UsesAPIKey %v", c.service, got)
		}
	}
}

func TestDHM1065_ActiveNeedsTheDatafordelerKey(t *testing.T) {
	for _, c := range []struct {
		cfg  Config
		want bool
	}{
		{Config{Enabled: true, Token: testToken}, false}, // the old token alone is no longer enough
		{Config{Enabled: true, DatafordelerAPIKey: "   "}, false},
		{Config{DatafordelerAPIKey: testAPIKey, Token: testToken}, false},
		{Config{Enabled: true, DatafordelerAPIKey: testAPIKey}, true},
		{bothKeys(), true},
	} {
		if got := c.cfg.Active(); got != c.want {
			t.Errorf("Active(%+v) = %v, want %v", c.cfg, got, c.want)
		}
	}
}

// Each WMS overlay goes to Datafordeleren's WMS path with exactly its
// GetMap query plus apikey, last; no token header; Dataforsyningen sees
// nothing.
func TestDHM1065_WMSOverlaysCallDatafordelerWithAPIKey(t *testing.T) {
	want := map[string][2]string{
		"terrain":  {"dhm_terraen_skyggekort", ""},
		"surface":  {"dhm_overflade_skyggekort", ""},
		"contours": {"dhm_kurve_traditionel", "roed"},
	}
	for id, ls := range want {
		t.Run(id, func(t *testing.T) {
			dfs, daf := newUpstream(t, nil), newUpstream(t, nil)
			logs := &logSink{}
			c := newPlatformClient(t, dfs, daf, bothKeys(), logs)
			o, _ := LookupOverlay(id)
			k := TileKey{Z: 15, X: 17527, Y: 10257} // Copenhagen; inside the contour range
			if _, err := c.FetchOverlayAdmitted(context.Background(), nil, o.Resolve(HillshadeTerrain), k); err != nil {
				t.Fatal(err)
			}
			if dfs.hits.Load() != 0 || daf.hits.Load() != 1 {
				t.Fatalf("hits dataforsyningen=%d datafordeler=%d", dfs.hits.Load(), daf.hits.Load())
			}
			if daf.paths[0] != "/DHMNedboer/dhm/1.0.0/WMS" {
				t.Fatalf("path %q", daf.paths[0])
			}
			if daf.tokens[0] != "" {
				t.Fatalf("token header sent to Datafordeleren")
			}
			raw := daf.rawQuery[0]
			if !strings.HasSuffix(raw, "&apikey="+url.QueryEscape(testAPIKey)) {
				t.Fatalf("apikey not last, or not escaped: %s", raw)
			}
			got, err := url.ParseQuery(raw)
			if err != nil {
				t.Fatal(err)
			}
			if got.Get("apikey") != testAPIKey || len(got["apikey"]) != 1 {
				t.Fatalf("apikey %q", got["apikey"])
			}
			got.Del("apikey")
			if w := wantTileQuery(k, ls[0], ls[1]); got.Encode() != w.Encode() {
				t.Fatalf("query\n got %s\nwant %s", got.Encode(), w.Encode())
			}
			if strings.Contains(logs.String(), testAPIKey) {
				t.Fatalf("key logged")
			}
		})
	}
}

// The exaggerated hillshade stays on Dataforsyningen: wms/dhm_temp, the
// token header, no apikey.
func TestDHM1065_ExaggeratedStaysOnDataforsyningen(t *testing.T) {
	dfs, daf := newUpstream(t, nil), newUpstream(t, nil)
	c := newPlatformClient(t, dfs, daf, bothKeys(), &logSink{})
	k := someTile()
	if _, err := c.FetchHillshade(HillshadeExaggerated, k); err != nil {
		t.Fatal(err)
	}
	if daf.hits.Load() != 0 || dfs.hits.Load() != 1 {
		t.Fatalf("hits dataforsyningen=%d datafordeler=%d", dfs.hits.Load(), daf.hits.Load())
	}
	if dfs.paths[0] != "/wms/dhm_temp" || dfs.tokens[0] != testToken {
		t.Fatalf("path %q token %q", dfs.paths[0], dfs.tokens[0])
	}
	if strings.Contains(strings.ToLower(dfs.rawQuery[0]), "apikey") || strings.Contains(dfs.rawQuery[0], url.QueryEscape(testAPIKey)) {
		t.Fatalf("Datafordeleren key sent to Dataforsyningen: %s", dfs.rawQuery[0])
	}
	if w := wantTileQuery(k, ExaggeratedHillshadeLayer, ""); dfs.rawQuery[0] != w.Encode() {
		t.Fatalf("query\n got %s\nwant %s", dfs.rawQuery[0], w.Encode())
	}
}

// Without map.dhm.token no Dataforsyningen request is made at all: the
// client refuses it with a fixed category.
func TestDHM1065_NoTokenNoDataforsyningenRequest(t *testing.T) {
	dfs, daf := newUpstream(t, nil), newUpstream(t, nil)
	c := newPlatformClient(t, dfs, daf, Config{Enabled: true, DatafordelerAPIKey: testAPIKey}, &logSink{})
	_, err := c.FetchHillshade(HillshadeExaggerated, someTile())
	if FailureReason(err) != "no token" {
		t.Fatalf("err %v", err)
	}
	if FallbackEligible(err) {
		t.Fatal("a missing token must not count as an upstream failure")
	}
	if dfs.hits.Load() != 0 {
		t.Fatalf("Dataforsyningen called without a token")
	}
	if _, err := c.FetchHillshade(HillshadeTerrain, someTile()); err != nil || daf.hits.Load() != 1 {
		t.Fatalf("terrain without a token: %v, hits %d", err, daf.hits.Load())
	}
}

// A caller can never name the key itself.
func TestDHM1065_CallerAPIKeyIsRefused(t *testing.T) {
	dfs, daf := newUpstream(t, nil), newUpstream(t, nil)
	c := newPlatformClient(t, dfs, daf, bothKeys(), &logSink{})
	o, _ := LookupOverlay("surface")
	for _, name := range []string{"apikey", "APIKEY", "ApiKey"} {
		q := someTile().OverlayQuery(o)
		q.Set(name, "x")
		if _, err := c.Get(WMSService, q, "image/png"); err != ErrBadRequest {
			t.Fatalf("%s: err %v", name, err)
		}
	}
	if dfs.hits.Load()+daf.hits.Load() != 0 {
		t.Fatal("upstream called")
	}
}

// 401, 403 and 500 from Datafordeleren are fixed categories; neither the
// error, the log line nor anything else holds the key or upstream text.
func TestDHM1065_RefusalsAreCategoriesWithoutTheKey(t *testing.T) {
	for _, code := range []int{http.StatusUnauthorized, http.StatusForbidden, http.StatusInternalServerError} {
		t.Run(http.StatusText(code), func(t *testing.T) {
			daf := newUpstream(t, func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("WWW-Authenticate", "Bearer")
				w.WriteHeader(code)
				w.Write([]byte("echo " + r.URL.String()))
			})
			logs := &logSink{}
			c := newPlatformClient(t, newUpstream(t, nil), daf, bothKeys(), logs)
			_, err := c.FetchHillshade(HillshadeTerrain, someTile())
			want := "status " + strconv.Itoa(code)
			if err == nil || err.Error() != want {
				t.Fatalf("err %v, want %s", err, want)
			}
			c.LogFailure("hillshade tile", err)
			if strings.Contains(err.Error()+logs.String(), "dafkey") {
				t.Fatalf("key leaked: %v / %s", err, logs.String())
			}
		})
	}
}

// A transport failure (net/http's *url.Error holds the whole URL, key
// included) is reduced to "transport".
func TestDHM1065_TransportFailureHidesTheKeyedURL(t *testing.T) {
	daf := newUpstream(t, dropConn)
	logs := &logSink{}
	c := newPlatformClient(t, newUpstream(t, nil), daf, bothKeys(), logs)
	_, err := c.FetchHillshade(HillshadeTerrain, someTile())
	if err == nil || err.Error() != "transport" {
		t.Fatalf("err %v", err)
	}
	if n := daf.hits.Load(); n != 1 {
		t.Fatalf("%d requests reached Datafordeleren, want 1", n)
	}
	c.LogFailure("hillshade tile", err)
	if strings.Contains(logs.String(), "dafkey") {
		t.Fatal(logs.String())
	}
}

// Concurrent identical tiles still share one upstream request: the flight
// key is the URL without the key.
func TestDHM1065_IdenticalTilesShareOneDatafordelerRequest(t *testing.T) {
	release := make(chan struct{})
	daf := newUpstream(t, func(w http.ResponseWriter, r *http.Request) {
		<-release
		w.Header().Set("Content-Type", "image/png")
		w.Write(pngStub)
	})
	c := newPlatformClient(t, newUpstream(t, nil), daf, bothKeys(), &logSink{})
	done := make(chan error, 4)
	for i := 0; i < 4; i++ {
		go func() { _, err := c.FetchHillshade(HillshadeTerrain, someTile()); done <- err }()
	}
	time.Sleep(100 * time.Millisecond)
	close(release)
	for i := 0; i < 4; i++ {
		if err := <-done; err != nil {
			t.Fatal(err)
		}
	}
	if n := daf.hits.Load(); n != 1 {
		t.Fatalf("%d upstream requests, want 1", n)
	}
}

// The credits link live pages, not the 404 Dataforsyningen dataset pages.
func TestDHM1065_CreditsLinkLivePages(t *testing.T) {
	const wms = "https://datafordeler.dk/dataoversigt/danmarks-hoejdemodel-dhm/dhm-wms/"
	for id, want := range map[string]string{"terrain": wms, "surface": wms, "contours": wms} {
		o, _ := LookupOverlay(id)
		if o.DatasetURL != want {
			t.Errorf("%s credit %q, want %q", id, o.DatasetURL, want)
		}
	}
	if DatasetURL != "https://datafordeler.dk/dataoversigt/danmarks-hoejdemodel-dhm/" {
		t.Errorf("DatasetURL %q", DatasetURL)
	}
	ex := overlayTerrain.Resolve(HillshadeExaggerated)
	if ex.DatasetURL != "https://dataforsyningen.dk/data/danmarks-hjdemodel---overdrevet-skyggekort" {
		t.Errorf("exaggerated credit %q", ex.DatasetURL)
	}
	for _, u := range []string{DatasetURL, SurfaceDatasetURL, ContourDatasetURL, ex.DatasetURL} {
		for _, dead := range []string{"/data/926", "/data/928", "/data/930"} {
			if strings.HasSuffix(u, dead) {
				t.Errorf("dead credit link %s", u)
			}
		}
	}
}
