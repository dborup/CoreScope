package dhm

import (
	"context"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
)

// #803: the live smoke check builds each DHM request with RequestURL,
// WithAPIKey and the exported query builders. They must be exactly what
// the Client sends, credential included, or the smoke check tests a
// different shape. #1065 M2: the WCS goes to Datafordeleren with the key
// as the last query parameter and no token header; everything else stays
// on Dataforsyningen with the token header and no key.
func TestRequestURLIsWhatTheClientSends(t *testing.T) {
	const key = "key-803"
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
	opts.BaseURL = srv.URL + "/dfs/"
	opts.WCSBaseURL = srv.URL + "/daf/"
	opts.Logf = func(string, ...interface{}) {}
	c := NewClient(Config{Enabled: true, Token: "tok-803", APIKey: key}, opts)
	ctx := context.Background()
	k := TileKey{Z: 14, X: 8764, Y: 5120}

	var want, wantToken []string
	wcs := func(r RasterRequest) {
		want = append(want, WithAPIKey(RequestURL(opts.WCSBaseURL, WCSService, r.CoverageQuery()), key))
		wantToken = append(wantToken, "")
	}
	for _, id := range OverlayIDs() {
		if o, _ := LookupOverlay(id); o.Rendered() {
			// #792: one WCS raster for its tile, at its top zoom.
			ek := TileKey{Z: ElevationMaxZoom, X: k.X >> (k.Z - ElevationMaxZoom), Y: k.Y >> (k.Z - ElevationMaxZoom)}
			c.FetchOverlayAdmitted(ctx, nil, o, ek)
			r, _ := ElevationRaster(ek)
			wcs(r)
			continue
		}
		for _, h := range []Hillshade{HillshadeExaggerated, HillshadeTerrain} {
			o, _ := LookupOverlay(id)
			o = o.Resolve(h)
			c.FetchOverlayAdmitted(ctx, nil, o, k)
			want = append(want, RequestURL(opts.BaseURL, o.Service, k.OverlayQuery(o)))
			wantToken = append(wantToken, "tok-803")
		}
	}
	c.FetchOrthoAdmitted(ctx, nil, k)
	want = append(want, RequestURL(opts.BaseURL, OrthoWMTSService, k.OrthoQuery()))
	wantToken = append(wantToken, "tok-803")
	for _, m := range []Model{ModelTerrain, ModelSurface} {
		r := RasterRequest{Model: m, BBox: [4]float64{724000, 6175000, 725000, 6176000}, Width: 100, Height: 100}
		NewWCSSource(c).FetchRaster(ctx, r)
		wcs(r)
	}

	if len(got) != len(want) {
		t.Fatalf("%d requests, want %d", len(got), len(want))
	}
	for i := range want {
		if srv.URL+got[i] != want[i] {
			t.Errorf("request %d\n got %s\nwant %s", i, srv.URL+got[i], want[i])
		}
		if tokens[i] != wantToken[i] {
			t.Errorf("request %d: %s header %q, want %q", i, TokenHeader, tokens[i], wantToken[i])
		}
	}
}

// WithAPIKey appends the key, query-escaped, as the last parameter.
func TestWithAPIKeyShape1065(t *testing.T) {
	if got, want := WithAPIKey("https://h/p?a=1", "k y&z"), "https://h/p?a=1&apikey=k+y%26z"; got != want {
		t.Fatalf("%s\nwant %s", got, want)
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
