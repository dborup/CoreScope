package dhm

import (
	"context"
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
// `apikey` query parameter (M3's plumbing, datafordeler_wms_1065_test.go).
// Every test runs against httptest fakes; none reaches Datafordeleren, and
// no real key is used. The per-service host is pinned by
// TestDHM1065_ServicesAndBases.

// dafRequest is one request the fake Datafordeleren WCS saw.
type dafRequest struct {
	path, rawQuery, token string
	query                 url.Values
}

// dafUpstream is the fake WCS host: it records every request and answers
// with h, or with tiffAnswer1065.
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

// wcsClient1065 is a client with both credentials whose WCS host is wcs,
// whose Dataforsyningen root is dfs and whose WMS host is wms: three
// separate fakes, so a request on the wrong host is seen.
func wcsClient1065(t *testing.T, wcs, wms, dfs string, logs *logSink) *Client {
	t.Helper()
	o := DefaultClientOptions()
	o.BaseURL = dfs
	o.WMSBaseURL = wms
	o.WCSBaseURL = wcs
	o.Timeout = 2 * time.Second
	o.Logf = logs.logf
	o.LogEvery = 0
	c := NewClient(bothKeys(), o)
	if c == nil {
		t.Fatal("NewClient returned nil")
	}
	return c
}

var raster1065 = RasterRequest{Model: ModelTerrain, BBox: [4]float64{724300, 6175800, 725300, 6176800}, Width: 100, Height: 100}

// The production endpoint is the documented WCS host, not the WMS host.
func TestWCS1065_DefaultEndpointIsTheWCSHost(t *testing.T) {
	const want = "https://wcs.datafordeler.dk/DHMNedboer/dhm_wcs/1.0.0/WCS?"
	if got := RequestURL(DefaultServiceBaseURL(WCSService), WCSService, raster1065.CoverageQuery()); !strings.HasPrefix(got, want) {
		t.Fatalf("WCS request %q, want prefix %q", got, want)
	}
}

// The exact request, on the WCS host only: path, every WCS 1.0.0
// parameter with its only value, the key as `apikey`, last, and no token
// header.
func TestWCS1065_ExactRequest(t *testing.T) {
	for _, tc := range []struct {
		model    Model
		coverage string
	}{{ModelTerrain, "dhm_terraen"}, {ModelSurface, "dhm_overflade"}} {
		t.Run(string(tc.model), func(t *testing.T) {
			wcs := newDAFUpstream(t, nil)
			wms := newUpstream(t, nil)
			dfs := newUpstream(t, nil)
			c := wcsClient1065(t, wcs.srv.URL+"/", wms.srv.URL+"/", dfs.srv.URL+"/", &logSink{})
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
			if len(reqs) != 1 || wms.hits.Load() != 0 || dfs.hits.Load() != 0 {
				t.Fatalf("%d WCS-host requests, %d WMS-host, %d Dataforsyningen; want 1, 0, 0",
					len(reqs), wms.hits.Load(), dfs.hits.Load())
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
			if got.token != "" || strings.Contains(got.rawQuery, testToken) {
				t.Fatalf("the Dataforsyningen token went to Datafordeleren: header %q, query %s", got.token, got.rawQuery)
			}
		})
	}
}

// The coalescing key holds no credential: fetch appends the key only at
// send time. Pinned on the flight table itself while a call is running.
func TestWCS1065_FlightKeyHoldsNoKey(t *testing.T) {
	release := make(chan struct{})
	var releaseOnce sync.Once
	free := func() { releaseOnce.Do(func() { close(release) }) }
	started := make(chan struct{}, 1)
	wcs := newDAFUpstream(t, func(w http.ResponseWriter, r *http.Request) {
		started <- struct{}{}
		<-release
		tiffAnswer1065(w, r)
	})
	t.Cleanup(free) // before the fake's Close (cleanups run last-in first)
	c := wcsClient1065(t, wcs.srv.URL+"/", "http://127.0.0.1:1/", "http://127.0.0.1:1/", &logSink{})
	done := make(chan error, 1)
	go func() {
		_, err := NewWCSSource(c).FetchRaster(context.Background(), raster1065)
		done <- err
	}()
	select {
	case <-started:
	case err := <-done:
		t.Fatalf("the raster never reached the WCS host: %v", err)
	case <-time.After(5 * time.Second):
		t.Fatal("no request on the WCS host")
	}
	want := strings.Join(geoTIFFContentTypes, ",") + " " +
		RequestURL(wcs.srv.URL+"/", WCSService, raster1065.CoverageQuery())
	c.flight.mu.Lock()
	keys := make([]string, 0, len(c.flight.calls))
	for k := range c.flight.calls {
		keys = append(keys, k)
	}
	c.flight.mu.Unlock()
	free()
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	if len(keys) != 1 || keys[0] != want {
		t.Fatalf("flight keys %q, want exactly [%q]", keys, want)
	}
	for _, leak := range []string{testAPIKey, url.QueryEscape(testAPIKey), APIKeyParam} {
		if strings.Contains(keys[0], leak) {
			t.Fatalf("flight key %q holds %q", keys[0], leak)
		}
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
			c := wcsClient1065(t, wcs.srv.URL+"/", "http://127.0.0.1:1/", "http://127.0.0.1:1/", logs)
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
	// net/http's *url.Error holds the URL with the key; the client
	// reduces it to its category.
	t.Run("transport", func(t *testing.T) {
		wcs := newUpstream(t, dropConn)
		logs := &logSink{}
		c := wcsClient1065(t, wcs.srv.URL+"/", "http://127.0.0.1:1/", "http://127.0.0.1:1/", logs)
		_, err := NewWCSSource(c).FetchRaster(context.Background(), raster1065)
		if FailureReason(err) != "transport" {
			t.Fatalf("err %v", err)
		}
		if n := wcs.hits.Load(); n != 1 {
			t.Fatalf("%d requests reached the server, want 1", n)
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

// The same raster bytes from the new endpoint decode to the same grid as
// decoding them directly: only the transport changed.
func TestWCS1065_SameRasterSameGrid(t *testing.T) {
	wcs := newDAFUpstream(t, nil)
	c := wcsClient1065(t, wcs.srv.URL+"/", "http://127.0.0.1:1/", "http://127.0.0.1:1/", &logSink{})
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
