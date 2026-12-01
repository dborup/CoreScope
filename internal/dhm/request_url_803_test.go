package dhm

import (
	"context"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
)

// #803: the live smoke check builds each DHM request with RequestURL and
// the exported query builders. They must be exactly what the Client sends,
// token header included, or the smoke check tests a different shape.
func TestRequestURLIsWhatTheClientSends(t *testing.T) {
	var mu sync.Mutex
	var got, tokens []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		got = append(got, r.URL.RequestURI())
		tokens = append(tokens, r.Header.Get(TokenHeader))
		mu.Unlock()
		w.WriteHeader(http.StatusInternalServerError)
	}))
	defer srv.Close()
	opts := DefaultClientOptions()
	// #1065: never a real host, and one path prefix per platform host, so
	// a request on the wrong host is seen (M2: the WCS is on wcs., M4: the
	// orthophoto on wmts., neither on wms.).
	opts.BaseURL = srv.URL + "/dfs/"
	opts.WMSBaseURL = srv.URL + "/wms/"
	opts.WCSBaseURL = srv.URL + "/wcs/"
	opts.WMTSBaseURL = srv.URL + "/wmts/"
	opts.Logf = func(string, ...interface{}) {}
	c := NewClient(Config{Enabled: true, Token: "tok-803", DatafordelerAPIKey: "key-803"}, opts)
	ctx := context.Background()
	k := TileKey{Z: 14, X: 8764, Y: 5120}

	var want, services []string
	for _, id := range OverlayIDs() {
		if o, _ := LookupOverlay(id); o.Rendered() {
			// #792: one WCS raster for its tile, at its top zoom.
			ek := TileKey{Z: ElevationMaxZoom, X: k.X >> (k.Z - ElevationMaxZoom), Y: k.Y >> (k.Z - ElevationMaxZoom)}
			c.FetchOverlayAdmitted(ctx, nil, o, ek)
			r, _ := ElevationRaster(ek)
			want = append(want, RequestURL(opts.WCSBaseURL, WCSService, r.CoverageQuery()))
			services = append(services, WCSService)
			continue
		}
		for _, h := range []Hillshade{HillshadeExaggerated, HillshadeTerrain} {
			o, _ := LookupOverlay(id)
			o = o.Resolve(h)
			c.FetchOverlayAdmitted(ctx, nil, o, k)
			want = append(want, RequestURL(opts.serviceBase(o.Service), o.Service, k.OverlayQuery(o)))
			services = append(services, o.Service)
		}
	}
	c.FetchOrthoAdmitted(ctx, nil, k)
	want = append(want, RequestURL(opts.WMTSBaseURL, OrthoWMTSService, k.OrthoQuery()))
	services = append(services, OrthoWMTSService)
	for _, m := range []Model{ModelTerrain, ModelSurface} {
		r := RasterRequest{Model: m, BBox: [4]float64{724000, 6175000, 725000, 6176000}, Width: 100, Height: 100}
		NewWCSSource(c).FetchRaster(ctx, r)
		want = append(want, RequestURL(opts.WCSBaseURL, WCSService, r.CoverageQuery()))
		services = append(services, WCSService)
	}

	if len(got) != len(want) {
		t.Fatalf("%d requests, want %d", len(got), len(want))
	}
	for i := range want {
		// #1065: a Datafordeleren request is RequestURL plus the API key,
		// last, and has no token header.
		w, tok := want[i], "tok-803"
		if UsesAPIKey(services[i]) {
			w, tok = w+"&apikey=key-803", ""
		}
		if srv.URL+got[i] != w {
			t.Errorf("request %d\n got %s\nwant %s", i, srv.URL+got[i], w)
		}
		if tokens[i] != tok {
			t.Errorf("request %d: %s header %q", i, TokenHeader, tokens[i])
		}
	}
}

// RequestURL is the service path below the base and the encoded query.
func TestRequestURLShape(t *testing.T) {
	q := TileKey{Z: 14, X: 8764, Y: 5120}.OrthoQuery()
	if got, want := RequestURL(DefaultBaseURL, OrthoWMTSService, q), DefaultBaseURL+OrthoWMTSService+"?"+q.Encode(); got != want {
		t.Fatalf("%s\nwant %s", got, want)
	}
}

// Range.Header is the Range header RangeRead sends.
func TestRangeHeader(t *testing.T) {
	var got string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		got = r.Header.Get("Range")
		w.WriteHeader(http.StatusInternalServerError)
	}))
	defer srv.Close()
	r := Range{From: 7, To: 16383, MaxBody: 1 << 20}
	RangeRead(context.Background(), NewNoRedirectClient(0), srv.URL, r, nil)
	if got != r.Header() || got != "bytes=7-16383" {
		t.Fatalf("sent %q, Header %q", got, r.Header())
	}
}
