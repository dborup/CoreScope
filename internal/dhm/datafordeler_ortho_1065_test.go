package dhm

import (
	"bytes"
	"context"
	"errors"
	"net/http"
	"net/url"
	"strings"
	"testing"
	"time"
)

// #1065 M4 — the orthophoto from Datafordeleren's WMTS. Dataforsyningen
// closed orto_foraar_webm_DAF on 2026-11-30; the same WMTS layer now runs
// below wmts.datafordeler.dk and takes Datafordeleren's API key as the
// apikey query parameter. Every test runs against a fake WMTS (httptest):
// no real key, no network.

// testAPIKey (datafordeler_wms_1065_test.go, #1065 M3) stands in for
// map.datafordeler.apiKey; it has characters that need escaping in a
// query, so an unescaped key would show.

// orthoUpstreamPath is where the ortho service lives below the WMTS root.
const orthoUpstreamPath = "/GeoDanmarkOrto/orto_foraar_webm/1.0.0/WMTS"

// newKeyClient is a client on the fake upstream for every host, with the
// given credentials (the key is master's DatafordelerAPIKey, #1065 M3).
func newKeyClient(t *testing.T, u *upstream, logs *logSink, token, key string) *Client {
	t.Helper()
	o := DefaultClientOptions()
	o.BaseURL = u.srv.URL + "/"
	o.WMSBaseURL = u.srv.URL + "/"
	o.WMTSBaseURL = u.srv.URL + "/"
	o.Timeout = 2 * time.Second
	o.Logf = logs.logf
	o.LogEvery = 0
	c := NewClient(Config{Enabled: true, Token: token, DatafordelerAPIKey: key}, o)
	if c == nil {
		t.Fatal("NewClient returned nil for an active config")
	}
	return c
}

// The coordinator's measured request (#1065, 200 image/jpeg, 35 KB with a
// real key), with the key replaced: the client must send exactly this.
const measuredOrthoURL = "https://wmts.datafordeler.dk/GeoDanmarkOrto/orto_foraar_webm/1.0.0/WMTS?service=WMTS&request=GetTile&version=1.0.0&layer=orto_foraar_webm&style=default&tilematrixset=DFD_GoogleMapsCompatible&format=image/jpeg&tilematrix=14&tilerow=5128&tilecol=8763&apikey=<KEY>"

// The tile goes to the Datafordeleren WMTS path with the GetTile query
// rebuilt from z/x/y (tilematrix = z, tilerow = y, tilecol = x), the key
// as the last parameter, and no token header.
func TestOrtho1065_RequestURLAndParameters(t *testing.T) {
	if DefaultWMTSBaseURL != "https://wmts.datafordeler.dk/" {
		t.Fatalf("DefaultWMTSBaseURL = %q", DefaultWMTSBaseURL)
	}
	if DefaultServiceBaseURL(OrthoWMTSService) != DefaultWMTSBaseURL || !UsesAPIKey(OrthoWMTSService) {
		t.Fatalf("ortho routed to %q (API key %v), want the WMTS host with the key",
			DefaultServiceBaseURL(OrthoWMTSService), UsesAPIKey(OrthoWMTSService))
	}
	if OrthoWMTSService != "GeoDanmarkOrto/orto_foraar_webm/1.0.0/WMTS" {
		t.Fatalf("OrthoWMTSService = %q", OrthoWMTSService)
	}
	if APIKeyParam != "apikey" {
		t.Fatalf("APIKeyParam = %q", APIKeyParam)
	}
	u := serveJPEG(t, jpegStub)
	logs := &logSink{}
	k := TileKey{Z: 14, X: 8763, Y: 5128} // Copenhagen City Hall Square
	data, err := newKeyClient(t, u, logs, "", testAPIKey).FetchOrthoAdmitted(context.Background(), nil, k)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(data, jpegStub) {
		t.Fatal("tile body not passed through")
	}
	if u.hits.Load() != 1 || u.paths[0] != orthoUpstreamPath {
		t.Fatalf("upstream hits %d, paths %v; want one request to %s", u.hits.Load(), u.paths, orthoUpstreamPath)
	}
	got, err := url.ParseQuery(u.rawQuery[0])
	if err != nil {
		t.Fatal(err)
	}
	want := wantOrthoQuery(14, 8763, 5128)
	want.Set("apikey", testAPIKey)
	if got.Encode() != want.Encode() {
		t.Fatalf("upstream query\n got %s\nwant %s", got.Encode(), want.Encode())
	}
	if got.Get("tilerow") != "5128" || got.Get("tilecol") != "8763" || got.Get("tilematrix") != "14" {
		t.Fatalf("z/x/y mapped to %s/%s/%s, want tilematrix=z, tilecol=x, tilerow=y",
			got.Get("tilematrix"), got.Get("tilecol"), got.Get("tilerow"))
	}
	if !strings.HasSuffix(u.rawQuery[0], "&apikey="+url.QueryEscape(testAPIKey)) {
		t.Fatalf("the key is not the last, escaped parameter: %s", u.rawQuery[0])
	}
	if u.tokens[0] != "" {
		t.Fatalf("a token header went to Datafordeleren: %q", u.tokens[0])
	}
	if strings.Contains(logs.String(), testAPIKey) {
		t.Fatal("key in the log")
	}

	// The production URL is the coordinator's measured one, key aside.
	prod := RequestURL(DefaultServiceBaseURL(OrthoWMTSService), OrthoWMTSService, k.OrthoQuery()) + "&" + APIKeyParam + "=<KEY>"
	pu, _ := url.Parse(prod)
	mu, _ := url.Parse(measuredOrthoURL)
	if pu.Scheme+"://"+pu.Host+pu.Path != mu.Scheme+"://"+mu.Host+mu.Path {
		t.Fatalf("production endpoint %s, measured %s", pu.Host+pu.Path, mu.Host+mu.Path)
	}
	if pu.Query().Encode() != mu.Query().Encode() {
		t.Fatalf("production query\n got %s\nwant %s", pu.Query().Encode(), mu.Query().Encode())
	}
}

// Each platform gets only its own credential: with both configured, the
// ortho request carries the key and no token header, and a Dataforsyningen
// request (the exaggerated hillshade) the token header and no key.
func TestOrtho1065_EachPlatformOnlyItsOwnCredential(t *testing.T) {
	u := newUpstream(t, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == orthoUpstreamPath {
			w.Header().Set("Content-Type", "image/jpeg")
			w.Write(jpegStub)
			return
		}
		w.Header().Set("Content-Type", "image/png")
		w.Write(pngStub)
	})
	c := newKeyClient(t, u, &logSink{}, testToken, testAPIKey)
	if _, err := c.FetchOrthoAdmitted(context.Background(), nil, someTile()); err != nil {
		t.Fatal(err)
	}
	// The exaggerated hillshade (wms/dhm_temp) is the Dataforsyningen
	// service left since #1065 M3.
	exag := overlayTerrain.Resolve(HillshadeExaggerated)
	if exag.Service != ExaggeratedWMSService {
		t.Fatalf("exaggerated overlay on %s", exag.Service)
	}
	if _, err := c.FetchOverlayAdmitted(context.Background(), nil, exag, someTile()); err != nil {
		t.Fatal(err)
	}
	if len(u.paths) != 2 || u.paths[0] != orthoUpstreamPath || u.paths[1] == orthoUpstreamPath {
		t.Fatalf("paths %v", u.paths)
	}
	if u.tokens[0] != "" || !strings.Contains(u.rawQuery[0], "apikey=") {
		t.Fatalf("ortho: token header %q, query %s; want the key only", u.tokens[0], u.rawQuery[0])
	}
	if u.tokens[1] != testToken || strings.Contains(strings.ToLower(u.rawQuery[1]), "apikey") ||
		strings.Contains(u.rawQuery[1], url.QueryEscape(testAPIKey)) {
		t.Fatalf("hillshade: token header %q, query %s; want the token only", u.tokens[1], u.rawQuery[1])
	}
}

// A key-only client (no map.dhm.token) serves the orthophoto: it is a
// Datafordeleren service and needs no token. A token-only config is not
// active at all (master's Active, #1065 M3), so it has no client.
func TestOrtho1065_KeyServesTheOrthoWithoutAToken(t *testing.T) {
	u := serveJPEG(t, jpegStub)
	keyOnly := newKeyClient(t, u, &logSink{}, "", testAPIKey)
	if _, err := keyOnly.FetchOrthoAdmitted(context.Background(), nil, someTile()); err != nil {
		t.Fatalf("key-only ortho: %v", err)
	}
	if u.hits.Load() != 1 || u.tokens[0] != "" {
		t.Fatalf("%d requests, token header %q", u.hits.Load(), u.tokens)
	}
	if NewClient(Config{Enabled: true, Token: testToken}, DefaultClientOptions()) != nil {
		t.Fatal("a token-only config has a client")
	}
}

// The orthophoto rule (M2 review, moved to M4): offered only when
// map.dhm.ortho is enabled AND the config is Active, i.e. map.dhm enabled
// with the Datafordeleren key. The token neither replaces nor is needed.
func TestOrtho1065_OrthoActiveIsEnabledAndKey(t *testing.T) {
	on := OrthoConfig{Enabled: true}
	for _, c := range []struct {
		cfg  Config
		want bool
	}{
		{Config{Enabled: true, DatafordelerAPIKey: testAPIKey, Ortho: on}, true},
		{Config{Enabled: true, Token: testToken, DatafordelerAPIKey: testAPIKey, Ortho: on}, true},
		{Config{Enabled: true, Token: testToken, Ortho: on}, false},                      // no key
		{Config{Enabled: true, DatafordelerAPIKey: " \t", Ortho: on}, false},             // blank key
		{Config{DatafordelerAPIKey: testAPIKey, Ortho: on}, false},                       // map.dhm off
		{Config{Enabled: true, DatafordelerAPIKey: testAPIKey}, false},                   // ortho off
		{Config{Enabled: true, Token: testToken, DatafordelerAPIKey: testAPIKey}, false}, // ortho off
	} {
		if got := c.cfg.OrthoActive(); got != c.want {
			t.Errorf("OrthoActive(%+v) = %v, want %v", c.cfg, got, c.want)
		}
		if c.cfg.OrthoActive() && !c.cfg.Active() {
			t.Errorf("%+v: OrthoActive without Active", c.cfg)
		}
	}
}

// A caller cannot put its own key into a query, in any case.
func TestOrtho1065_CallerKeyRefused(t *testing.T) {
	u := serveJPEG(t, jpegStub)
	c := newKeyClient(t, u, &logSink{}, "", testAPIKey)
	for _, name := range []string{"apikey", "APIKEY", "ApiKey"} {
		q := someTile().OrthoQuery()
		q.Set(name, "other")
		if _, err := c.Get(OrthoWMTSService, q, "image/jpeg"); !errors.Is(err, ErrBadRequest) {
			t.Fatalf("%s: err %v, want ErrBadRequest", name, err)
		}
	}
	if n := u.hits.Load(); n != 0 {
		t.Fatalf("%d upstream requests", n)
	}
}

// The guard holds on its own, not only through a service's shape check: a
// Datafordeleren service without one still refuses a caller's apikey.
func TestOrtho1065_KeyGuardWithoutShapeCheck(t *testing.T) {
	const svc = "test-1065-no-check"
	allowedServices[svc] = serviceShape{host: datafordelerWMTS}
	defer delete(allowedServices, svc)
	u := serveJPEG(t, jpegStub)
	c := newKeyClient(t, u, &logSink{}, "", testAPIKey)
	if _, err := c.Get(svc, url.Values{"a": {"1"}}, "image/jpeg"); err != nil {
		t.Fatalf("plain query refused: %v", err)
	}
	if _, err := c.Get(svc, url.Values{"ApiKey": {"other"}}, "image/jpeg"); !errors.Is(err, ErrBadRequest) {
		t.Fatalf("caller key: err %v, want ErrBadRequest", err)
	}
	if n := u.hits.Load(); n != 1 {
		t.Fatalf("%d upstream requests, want 1", n)
	}
}

// A refused key (401, 403) or a server error (500), even with the key in
// the body, and a transport failure, whose net/http error holds the whole
// URL with the key, are a fixed category: neither the error nor the log
// line holds the key.
func TestOrtho1065_FailuresHideTheKey(t *testing.T) {
	echo := func(status int) http.HandlerFunc {
		return func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "text/plain")
			w.WriteHeader(status)
			w.Write([]byte("refused " + r.URL.String()))
		}
	}
	for _, tc := range []struct {
		name string
		h    http.HandlerFunc
		want string
	}{
		{"401", echo(http.StatusUnauthorized), "status 401"},
		{"403", echo(http.StatusForbidden), "status 403"},
		{"500", echo(http.StatusInternalServerError), "status 500"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			logs := &logSink{}
			c := newKeyClient(t, newUpstream(t, tc.h), logs, "", testAPIKey)
			_, err := c.FetchOrthoAdmitted(context.Background(), nil, someTile())
			if FailureReason(err) != tc.want {
				t.Fatalf("err %v, want %q", err, tc.want)
			}
			c.LogFailure("ortho tile", err)
			for _, s := range []string{err.Error(), logs.String()} {
				if strings.Contains(s, testAPIKey) || strings.Contains(s, url.QueryEscape(testAPIKey)) {
					t.Fatalf("key in %q", s)
				}
			}
		})
	}
	t.Run("transport", func(t *testing.T) {
		u := newUpstream(t, dropConn)
		logs := &logSink{}
		c := newKeyClient(t, u, logs, "", testAPIKey)
		_, err := c.FetchOrthoAdmitted(context.Background(), nil, someTile())
		if FailureReason(err) != "transport" {
			t.Fatalf("err %v, want transport", err)
		}
		if n := u.hits.Load(); n != 1 {
			t.Fatalf("%d requests reached the server, want 1", n)
		}
		c.LogFailure("ortho tile", err)
		for _, s := range []string{err.Error(), logs.String()} {
			if strings.Contains(s, url.QueryEscape(testAPIKey)) || strings.Contains(s, "apikey") {
				t.Fatalf("key in %q", s)
			}
		}
	})
}

// The zoom limits stand: 7 to 20, the old service's tile matrices, which
// the new one keeps under the same matrix set name.
func TestOrtho1065_ZoomLimits(t *testing.T) {
	if OrthoMinZoom != 7 || OrthoMaxZoom != 20 {
		t.Fatalf("zoom %d-%d, want 7-20", OrthoMinZoom, OrthoMaxZoom)
	}
	u := serveJPEG(t, jpegStub)
	c := newKeyClient(t, u, &logSink{}, "", testAPIKey)
	for _, k := range []TileKey{{Z: 6, X: 33, Y: 19}, {Z: 21, X: 1 << 20, Y: 1 << 19}} {
		if _, err := c.Get(OrthoWMTSService, k.OrthoQuery(), "image/jpeg"); !errors.Is(err, ErrBadRequest) {
			t.Fatalf("z%d: err %v, want ErrBadRequest", k.Z, err)
		}
	}
	if n := u.hits.Load(); n != 0 {
		t.Fatalf("%d upstream requests for out-of-range zooms", n)
	}
	for _, k := range []TileKey{{Z: 7, X: 67, Y: 39}, {Z: 20, X: 560863, Y: 328223}} {
		if _, err := c.FetchOrthoAdmitted(context.Background(), nil, k); err != nil {
			t.Fatalf("z%d: %v", k.Z, err)
		}
	}
}

// The credit (#1065): GeoDanmark by its handle, linked to GeoDanmark's
// terms as they ask, and the dataset's live product page on
// Datafordeleren (Dataforsyningen's /data/981 is a 404 since the move).
func TestOrtho1065_Credit(t *testing.T) {
	if OrthoAttribution != "Indeholder data fra GeoDanmark (@geodanmark), Ortofoto forår, CC BY 4.0" {
		t.Fatalf("OrthoAttribution = %q", OrthoAttribution)
	}
	if OrthoDatasetURL != "https://datafordeler.dk/dataoversigt/geodanmark-ortofoto/ortofoto-foraar-web-mercator-wmts/" {
		t.Fatalf("OrthoDatasetURL = %q", OrthoDatasetURL)
	}
	if GeoDanmarkHandle != "@geodanmark" || GeoDanmarkTermsURL != "https://www.geodanmark.dk/home/vejledninger/vilkaar-for-data-anvendelse/" {
		t.Fatalf("GeoDanmark handle/terms = %q/%q", GeoDanmarkHandle, GeoDanmarkTermsURL)
	}
	// The marks appear in the order the page links them: handle, dataset,
	// licence.
	h := strings.Index(OrthoAttribution, GeoDanmarkHandle)
	d := strings.Index(OrthoAttribution, OrthoDatasetName)
	l := strings.Index(OrthoAttribution, LicenseName)
	if h < 0 || d <= h || l <= d {
		t.Fatalf("marks out of order in %q", OrthoAttribution)
	}
}
