package dhm

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/meshcore-analyzer/dhm/dhmtest"
)

// #1065 M2: the DHM WCS (terrain profile, predicted reach, colour by
// elevation) closed on Dataforsyningen on 2026-11-30 and moved to
// Datafordeleren: https://wcs.datafordeler.dk/DHMNedboer/dhm_wcs/1.0.0/WCS,
// the same WCS 1.0.0 request, with Datafordeleren's API key as the
// `apikey` query parameter (the only documented way to send an API key).
// Every test runs against an httptest fake of that endpoint; none reaches
// Datafordeleren, and no real key is used.

const testAPIKey = "daf-1065-SECRET-key-do-not-leak"

// dafRequest is one request the fake Datafordeleren WCS saw.
type dafRequest struct {
	path, rawQuery, token string
	query                 url.Values
}

// dafUpstream is the fake: it records every request and answers with h.
type dafUpstream struct {
	srv  *httptest.Server
	mu   sync.Mutex
	reqs []dafRequest
}

func newDAFUpstream(t *testing.T, h http.HandlerFunc) *dafUpstream {
	t.Helper()
	u := &dafUpstream{}
	u.srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		u.mu.Lock()
		u.reqs = append(u.reqs, dafRequest{path: r.URL.Path, rawQuery: r.URL.RawQuery,
			token: r.Header.Get(TokenHeader), query: r.URL.Query()})
		u.mu.Unlock()
		if h != nil {
			h(w, r)
			return
		}
		tiffAnswer1065(w, r)
	}))
	t.Cleanup(u.srv.Close)
	return u
}

func (u *dafUpstream) requests() []dafRequest {
	u.mu.Lock()
	defer u.mu.Unlock()
	return append([]dafRequest(nil), u.reqs...)
}

// tiffAnswer1065 answers a GetCoverage with an ungeoreferenced float32
// GeoTIFF of the requested size: a fixed, deterministic raster.
func tiffAnswer1065(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	width, height := atoi1065(q.Get("width")), atoi1065(q.Get("height"))
	vals := make([]float32, width*height)
	for i := range vals {
		vals[i] = float32(i%53) * 0.25
	}
	w.Header().Set("Content-Type", "image/tiff")
	w.Write(dhmtest.GeoTIFF(width, height, vals, nil, true))
}

func atoi1065(s string) int {
	n := 0
	for _, c := range s {
		if c < '0' || c > '9' {
			return 0
		}
		n = n*10 + int(c-'0')
	}
	return n
}

// dafClient is a client with both credentials: wcs is the fake WCS host,
// dfs the fake Dataforsyningen root.
func dafClient(t *testing.T, cfg Config, wcs, dfs string, logs *logSink) *Client {
	t.Helper()
	o := DefaultClientOptions()
	o.BaseURL = dfs
	o.WCSBaseURL = wcs
	o.Timeout = 2 * time.Second
	o.Logf = logs.logf
	o.LogEvery = 0
	c := NewClient(cfg, o)
	if c == nil {
		t.Fatalf("NewClient(%+v) returned nil", cfg)
	}
	return c
}

var raster1065 = RasterRequest{Model: ModelTerrain, BBox: [4]float64{724300, 6175800, 725300, 6176800}, Width: 100, Height: 100}

// The upstream is the documented endpoint, by default.
func TestWCS1065_DefaultEndpointIsDatafordeleren(t *testing.T) {
	o := DefaultClientOptions()
	if got, want := o.WCSBaseURL+WCSService, "https://wcs.datafordeler.dk/DHMNedboer/dhm_wcs/1.0.0/WCS"; got != want {
		t.Fatalf("WCS endpoint %q, want %q", got, want)
	}
	if got := RequestURL(DefaultWCSBaseURL, WCSService, raster1065.CoverageQuery()); !strings.HasPrefix(got, "https://wcs.datafordeler.dk/DHMNedboer/dhm_wcs/1.0.0/WCS?") {
		t.Fatalf("RequestURL %q", got)
	}
	if o.BaseURL != "https://api.dataforsyningen.dk/" {
		t.Fatalf("Dataforsyningen root changed: %q", o.BaseURL)
	}
}

// The exact request: path, every WCS 1.0.0 parameter with its only value,
// the key as `apikey`, last, and no token header.
func TestWCS1065_ExactRequest(t *testing.T) {
	for _, tc := range []struct {
		model    Model
		coverage string
	}{{ModelTerrain, "dhm_terraen"}, {ModelSurface, "dhm_overflade"}} {
		t.Run(string(tc.model), func(t *testing.T) {
			wcs := newDAFUpstream(t, nil)
			dfs := newUpstream(t, nil)
			c := dafClient(t, Config{Enabled: true, Token: testToken, APIKey: testAPIKey}, wcs.srv.URL+"/", dfs.srv.URL+"/", &logSink{})
			r := raster1065
			r.Model = tc.model
			g, err := NewWCSSource(c).FetchRaster(context.Background(), r)
			if err != nil {
				t.Fatal(err)
			}
			if g.Width != 100 || g.Height != 100 {
				t.Fatalf("grid %dx%d", g.Width, g.Height)
			}
			reqs := wcs.requests()
			if len(reqs) != 1 || dfs.hits.Load() != 0 {
				t.Fatalf("%d WCS requests, %d to Dataforsyningen; want 1 and 0", len(reqs), dfs.hits.Load())
			}
			got := reqs[0]
			if got.path != "/DHMNedboer/dhm_wcs/1.0.0/WCS" {
				t.Fatalf("path %q", got.path)
			}
			want := map[string]string{
				"service": "WCS", "version": "1.0.0", "request": "GetCoverage",
				"coverage": tc.coverage, "crs": "EPSG:25832", "response_crs": "EPSG:25832", "format": "GTiff",
				"bbox": "724300,6175800,725300,6176800", "width": "100", "height": "100",
				"apikey": testAPIKey,
			}
			if len(got.query) != len(want) {
				t.Fatalf("query %v, want exactly %v", got.query, want)
			}
			for k, v := range want {
				if vs := got.query[k]; len(vs) != 1 || vs[0] != v {
					t.Fatalf("%s = %q, want %q (query %s)", k, vs, v, got.rawQuery)
				}
			}
			if !strings.HasSuffix(got.rawQuery, "&apikey="+url.QueryEscape(testAPIKey)) {
				t.Fatalf("apikey is not the last parameter: %s", got.rawQuery)
			}
			if got.token != "" {
				t.Fatalf("the Dataforsyningen token header went to Datafordeleren: %q", got.token)
			}
			if strings.Contains(got.rawQuery, testToken) {
				t.Fatal("the Dataforsyningen token is in the WCS URL")
			}
		})
	}
}

// A key with URL-special characters reaches upstream intact.
func TestWCS1065_KeyIsQueryEscaped(t *testing.T) {
	const odd = "k+e/y=&x y"
	wcs := newDAFUpstream(t, nil)
	c := dafClient(t, Config{Enabled: true, APIKey: odd}, wcs.srv.URL+"/", "http://127.0.0.1:1/", &logSink{})
	if _, err := NewWCSSource(c).FetchRaster(context.Background(), raster1065); err != nil {
		t.Fatal(err)
	}
	if got := wcs.requests()[0].query.Get(APIKeyParam); got != odd {
		t.Fatalf("apikey %q, want %q", got, odd)
	}
}

// The services that stay on Dataforsyningen keep the token header and get
// no apikey (the WMS overlays and the orthophoto move in later milestones).
func TestWCS1065_DataforsyningenKeepsTheTokenHeader(t *testing.T) {
	wcs := newDAFUpstream(t, nil)
	dfs := newUpstream(t, nil)
	c := dafClient(t, Config{Enabled: true, Token: testToken, APIKey: testAPIKey}, wcs.srv.URL+"/", dfs.srv.URL+"/", &logSink{})
	if _, err := c.FetchHillshadeTile(someTile()); err != nil {
		t.Fatal(err)
	}
	if len(wcs.requests()) != 0 || dfs.hits.Load() != 1 {
		t.Fatalf("WMS tile went to the WCS host")
	}
	if dfs.tokens[0] != testToken || strings.Contains(dfs.rawQuery[0], testAPIKey) || strings.Contains(strings.ToLower(dfs.rawQuery[0]), "apikey") {
		t.Fatalf("Dataforsyningen request: token %q, query %q", dfs.tokens[0], dfs.rawQuery[0])
	}
}

// Each service needs its own platform's credential. Without it the client
// does not serve it and makes no upstream request.
func TestWCS1065_EachServiceNeedsItsOwnCredential(t *testing.T) {
	wcs := newDAFUpstream(t, nil)
	dfs := newUpstream(t, nil)
	tokenOnly := dafClient(t, Config{Enabled: true, Token: testToken}, wcs.srv.URL+"/", dfs.srv.URL+"/", &logSink{})
	if tokenOnly.Serves(WCSService) || !tokenOnly.Serves(WMSService) || !tokenOnly.Serves(OrthoWMTSService) || !tokenOnly.Serves(ExaggeratedWMSService) {
		t.Fatal("token only: must serve the Dataforsyningen services and not the WCS")
	}
	_, err := NewWCSSource(tokenOnly).FetchRaster(context.Background(), raster1065)
	if FailureReason(err) != "no key" {
		t.Fatalf("WCS without the Datafordeleren key: %v", err)
	}
	if _, err := tokenOnly.fetchElevationTile(context.Background(), nil, overlayElevation, TileKey{Z: 12, X: 2190, Y: 1280}); FailureReason(err) != "no key" {
		t.Fatalf("elevation tile without the key: %v", err)
	}
	keyOnly := dafClient(t, Config{Enabled: true, APIKey: testAPIKey}, wcs.srv.URL+"/", dfs.srv.URL+"/", &logSink{})
	if !keyOnly.Serves(WCSService) || keyOnly.Serves(WMSService) || keyOnly.Serves(OrthoWMTSService) || keyOnly.Serves(ExaggeratedWMSService) {
		t.Fatal("key only: must serve the WCS and nothing on Dataforsyningen")
	}
	if _, err := keyOnly.FetchHillshadeTile(someTile()); FailureReason(err) != "no key" {
		t.Fatalf("WMS without the token: %v", err)
	}
	if len(wcs.requests()) != 0 || dfs.hits.Load() != 0 {
		t.Fatalf("a request went upstream without its credential: wcs %d, dfs %d", len(wcs.requests()), dfs.hits.Load())
	}
	var nilClient *Client
	if nilClient.Serves(WCSService) {
		t.Fatal("a nil client serves nothing")
	}
	if keyOnly.Serves("no-such-service") {
		t.Fatal("an unknown service is never served")
	}
}

// Active: enabled with either credential; ElevationActive: enabled with
// the Datafordeleren key.
func TestWCS1065_ConfigActive(t *testing.T) {
	for _, tc := range []struct {
		cfg               Config
		active, elevation bool
	}{
		{Config{}, false, false},
		{Config{Enabled: true}, false, false},
		{Config{Enabled: true, Token: "t"}, true, false},
		{Config{Enabled: true, APIKey: "k"}, true, true},
		{Config{Enabled: true, Token: "t", APIKey: "k"}, true, true},
		{Config{Enabled: true, Token: "t", APIKey: "  "}, true, false},
		{Config{Token: "t", APIKey: "k"}, false, false},
	} {
		if got := tc.cfg.Active(); got != tc.active {
			t.Errorf("%+v Active %v, want %v", tc.cfg, got, tc.active)
		}
		if got := tc.cfg.ElevationActive(); got != tc.elevation {
			t.Errorf("%+v ElevationActive %v, want %v", tc.cfg, got, tc.elevation)
		}
	}
	if NewClient(Config{Enabled: true, APIKey: "k"}, DefaultClientOptions()) == nil {
		t.Fatal("a key-only config must get a client")
	}
}

// map.dhm never carries the key: a map.dhm.apiKey is not read, so the key
// lives in exactly one place, map.datafordeler.apiKey.
func TestWCS1065_MapDHMDoesNotReadAnAPIKey(t *testing.T) {
	var c Config
	if err := jsonUnmarshal1065(`{"enabled": true, "apiKey": "x", "APIKey": "y", "apikey": "z"}`, &c); err != nil {
		t.Fatal(err)
	}
	if c.APIKey != "" {
		t.Fatalf("map.dhm.apiKey was read: %q", c.APIKey)
	}
}

// A caller can never put its own key in a query: `apikey` is refused in
// any spelling, like `token`, before any upstream request.
func TestWCS1065_CallerCannotSupplyAnAPIKey(t *testing.T) {
	wcs := newDAFUpstream(t, nil)
	c := dafClient(t, Config{Enabled: true, Token: testToken, APIKey: testAPIKey}, wcs.srv.URL+"/", "http://127.0.0.1:1/", &logSink{})
	for _, k := range []string{"apikey", "APIKEY", "ApiKey"} {
		q := raster1065.CoverageQuery()
		q.Set(k, "attacker")
		if _, err := c.Get(WCSService, q, "image/tiff"); !errors.Is(err, ErrBadRequest) {
			t.Fatalf("%s: %v", k, err)
		}
	}
	if len(wcs.requests()) != 0 {
		t.Fatal("a refused query reached upstream")
	}
}

// Upstream refusals and failures are fixed categories: the key is in no
// error, no log line, and no upstream text survives.
func TestWCS1065_FailuresNeverCarryTheKey(t *testing.T) {
	for _, tc := range []struct {
		name, reason string
		h            http.HandlerFunc
	}{
		{"401", "status 401", func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("WWW-Authenticate", "Bearer")
			w.WriteHeader(401)
		}},
		{"403", "status 403", func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/xml")
			w.WriteHeader(403)
			w.Write([]byte("<ServiceException>Unauthorized access " + r.URL.String() + "</ServiceException>"))
		}},
		{"500", "status 500", func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "text/plain")
			w.WriteHeader(500)
			w.Write([]byte("boom " + r.URL.RawQuery))
		}},
		{"200 exception report", "unexpected content type", func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/vnd.ogc.se_xml")
			w.Write([]byte("<ServiceException>" + r.URL.RawQuery + "</ServiceException>"))
		}},
		{"redirect is not followed", "status 302", func(w http.ResponseWriter, r *http.Request) {
			http.Redirect(w, r, "http://127.0.0.1:1/elsewhere?"+r.URL.RawQuery, http.StatusFound)
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			wcs := newDAFUpstream(t, tc.h)
			logs := &logSink{}
			c := dafClient(t, Config{Enabled: true, APIKey: testAPIKey}, wcs.srv.URL+"/", "http://127.0.0.1:1/", logs)
			_, err := NewWCSSource(c).FetchRaster(context.Background(), raster1065)
			if FailureReason(err) != tc.reason {
				t.Fatalf("err %v, want %q", err, tc.reason)
			}
			c.LogFailure("terrain raster", err)
			assertNoKey1065(t, err.Error()+"\n"+logs.String())
			if len(wcs.requests()) != 1 {
				t.Fatalf("%d requests, want 1", len(wcs.requests()))
			}
		})
	}
	// Transport failures: net/http's *url.Error holds the URL with the
	// key; the client reduces it to its category.
	t.Run("transport", func(t *testing.T) {
		srv := httptest.NewServer(http.NotFoundHandler())
		base := srv.URL + "/"
		srv.Close()
		logs := &logSink{}
		c := dafClient(t, Config{Enabled: true, APIKey: testAPIKey}, base, "http://127.0.0.1:1/", logs)
		_, err := NewWCSSource(c).FetchRaster(context.Background(), raster1065)
		if FailureReason(err) != "transport" {
			t.Fatalf("err %v", err)
		}
		c.LogFailure("terrain raster", err)
		assertNoKey1065(t, err.Error()+"\n"+logs.String())
	})
	t.Run("timeout", func(t *testing.T) {
		wcs := newDAFUpstream(t, func(w http.ResponseWriter, r *http.Request) {
			select {
			case <-r.Context().Done():
			case <-time.After(3 * time.Second):
			}
		})
		logs := &logSink{}
		c := dafClient(t, Config{Enabled: true, APIKey: testAPIKey}, wcs.srv.URL+"/", "http://127.0.0.1:1/", logs)
		c.opts.Timeout = 100 * time.Millisecond
		c.http.Timeout = 100 * time.Millisecond
		_, err := NewWCSSource(c).FetchRaster(context.Background(), raster1065)
		if FailureReason(err) != "timeout" {
			t.Fatalf("err %v", err)
		}
		c.LogFailure("terrain raster", err)
		assertNoKey1065(t, err.Error()+"\n"+logs.String())
	})
}

func assertNoKey1065(t *testing.T, s string) {
	t.Helper()
	for _, leak := range []string{testAPIKey, url.QueryEscape(testAPIKey), "apikey", "datafordeler", "127.0.0.1", "ServiceException", "boom"} {
		if strings.Contains(s, leak) {
			t.Fatalf("%q leaked into %q", leak, s)
		}
	}
}

// The same raster from the new endpoint decodes to the same grid as from
// the old one: only the transport changed. The old path is simulated by
// serving identical bytes to the token-header client of origin/master's
// shape (RequestURL below the Dataforsyningen root).
func TestWCS1065_SameRasterSameGrid(t *testing.T) {
	wcs := newDAFUpstream(t, nil)
	c := dafClient(t, Config{Enabled: true, APIKey: testAPIKey}, wcs.srv.URL+"/", "http://127.0.0.1:1/", &logSink{})
	got, err := NewWCSSource(c).FetchRaster(context.Background(), raster1065)
	if err != nil {
		t.Fatal(err)
	}
	rec := httptest.NewRecorder()
	tiffAnswer1065(rec, httptest.NewRequest("GET", "/?"+raster1065.CoverageQuery().Encode(), nil))
	want, err := rasterGrid(rec.Body.Bytes(), raster1065)
	if err != nil {
		t.Fatal(err)
	}
	if got.Georef != want.Georef || got.Width != want.Width || got.Height != want.Height || len(got.Values) != len(want.Values) {
		t.Fatalf("grid %+v, want %+v", got.Georef, want.Georef)
	}
	for i := range want.Values {
		if got.Values[i] != want.Values[i] {
			t.Fatalf("sample %d: %v, want %v", i, got.Values[i], want.Values[i])
		}
	}
}

func jsonUnmarshal1065(doc string, v interface{}) error { return json.Unmarshal([]byte(doc), v) }

// The guard holds on its own, for a service whose shape check would let a
// key through: a temporary Datafordeleren service without a check. (Every
// shipped service also rejects unknown keys in its shape check.) No test
// in this package runs in parallel, so the table is restored before any
// other test reads it.
func TestWCS1065_GuardRefusesCredentialsWithoutAShapeCheck(t *testing.T) {
	const svc = "test-1065-unchecked"
	allowedServices[svc] = serviceShape{platform: datafordeleren}
	t.Cleanup(func() { delete(allowedServices, svc) })
	wcs := newDAFUpstream(t, nil)
	c := dafClient(t, Config{Enabled: true, Token: testToken, APIKey: testAPIKey}, wcs.srv.URL+"/", "http://127.0.0.1:1/", &logSink{})
	for _, k := range []string{"apikey", "ApiKey", "token", "TOKEN"} {
		if _, err := c.Get(svc, url.Values{k: {"attacker"}}, "image/tiff"); !errors.Is(err, ErrBadRequest) {
			t.Fatalf("%s: %v", k, err)
		}
	}
	if len(wcs.requests()) != 0 {
		t.Fatal("a caller's credential reached upstream")
	}
}
