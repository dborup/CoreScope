package main

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"github.com/meshcore-analyzer/dhm"
)

// #1065 M4 — the orthophoto proxy on Datafordeleren's WMTS. Every test
// runs against a fake WMTS (httptest): no real key, no network.

// dafTestKey stands in for map.datafordeler.apiKey.
const dafTestKey = "daf-1065-KEY-SECRET-do-not-leak"

const dafOrthoPath = "/GeoDanmarkOrto/orto_foraar_webm/1.0.0/WMTS"

// dafUpstream is a fake of both platforms that records the path, the raw
// query and the token header of every request. status, when not 200, is
// the ortho service's answer, with the request URL (and so the key) in
// the body.
type dafUpstream struct {
	*fakeUpstream
	mu      sync.Mutex
	paths   []string
	raw     []string
	headers []string
}

func newDAFUpstream(t *testing.T, status int) *dafUpstream {
	t.Helper()
	d := &dafUpstream{}
	d.fakeUpstream = newFakeUpstream(t, func(w http.ResponseWriter, r *http.Request) {
		d.mu.Lock()
		d.paths = append(d.paths, r.URL.Path)
		d.raw = append(d.raw, r.URL.RawQuery)
		d.headers = append(d.headers, r.Header.Get("token"))
		d.mu.Unlock()
		if r.URL.Path != dafOrthoPath {
			w.Header().Set("Content-Type", "image/png")
			w.Write(pngStub)
			return
		}
		if status != http.StatusOK {
			w.Header().Set("Content-Type", "text/plain")
			w.WriteHeader(status)
			w.Write([]byte("refused " + r.URL.String()))
			return
		}
		w.Header().Set("Content-Type", "image/jpeg")
		w.Write(orthoJPEG)
	})
	return d
}

func dafOrthoConfig() DHMConfig {
	return DHMConfig{Enabled: true, APIKey: dafTestKey, Layer: "terrain", Ortho: dhm.OrthoConfig{Enabled: true}}
}

func newDAFOrthoProxy(t *testing.T, up *dafUpstream, cfg DHMConfig, logs *dhmLogSink) *dhmProxy {
	t.Helper()
	p := newDHMProxy(cfg, testDHMOptions(up.srv.URL+"/", logs))
	if p == nil {
		t.Fatal("newDHMProxy returned nil")
	}
	return p
}

func assertNoKey(t *testing.T, where string, w *httptest.ResponseRecorder, logs *dhmLogSink) {
	t.Helper()
	var hdr bytes.Buffer
	w.Header().Write(&hdr)
	for _, s := range []string{w.Body.String(), hdr.String(), logs.String()} {
		if strings.Contains(s, dafTestKey) {
			t.Fatalf("%s: the key leaked: %q", where, s)
		}
	}
}

// A tile is fetched from the Datafordeleren WMTS path with the GetTile
// query rebuilt from z/x/y and the key as apikey, and no token header,
// with only the key configured.
func TestDHMOrtho1065_FetchesFromDatafordelerenWithKey(t *testing.T) {
	up := newDAFUpstream(t, http.StatusOK)
	logs := &dhmLogSink{}
	h := orthoRouter(newDAFOrthoProxy(t, up, dafOrthoConfig(), logs))
	w := doOrtho(h, orthoPath(14, 8763, 5128))
	assertOrthoTile(t, "first", w, "miss")
	assertNoKey(t, "first", w, logs)
	if len(up.paths) != 1 || up.paths[0] != dafOrthoPath {
		t.Fatalf("upstream paths %v, want one request to %s", up.paths, dafOrthoPath)
	}
	q, _ := url.ParseQuery(up.raw[0])
	want := url.Values{
		"service": {"WMTS"}, "request": {"GetTile"}, "version": {"1.0.0"},
		"layer": {"orto_foraar_webm"}, "style": {"default"},
		"tilematrixset": {"DFD_GoogleMapsCompatible"}, "format": {"image/jpeg"},
		"tilematrix": {"14"}, "tilerow": {"5128"}, "tilecol": {"8763"},
		"apikey": {dafTestKey},
	}
	if q.Encode() != want.Encode() {
		t.Fatalf("upstream query\n got %s\nwant %s", q.Encode(), want.Encode())
	}
	if up.headers[0] != "" {
		t.Fatalf("token header %q sent to Datafordeleren", up.headers[0])
	}
	assertOrthoTile(t, "second", doOrtho(h, orthoPath(14, 8763, 5128)), "hit")
	if n := up.hits.Load(); n != 1 {
		t.Fatalf("%d upstream requests, want 1 (then the cache)", n)
	}
}

// A refused key (401, 403) or an upstream error (500) is the 75-byte
// transparent stand-in, no-store, and the key appears nowhere.
func TestDHMOrtho1065_RefusedOrFailedIsTheStandIn(t *testing.T) {
	if len(dhmTransparentPNG) != 75 {
		t.Fatalf("the stand-in is %d bytes, want the 75-byte transparent PNG", len(dhmTransparentPNG))
	}
	for _, status := range []int{http.StatusUnauthorized, http.StatusForbidden, http.StatusInternalServerError} {
		t.Run(http.StatusText(status), func(t *testing.T) {
			up := newDAFUpstream(t, status)
			logs := &dhmLogSink{}
			h := orthoRouter(newDAFOrthoProxy(t, up, dafOrthoConfig(), logs))
			w := doOrtho(h, orthoPath(14, 8763, 5128))
			assertTransparentOrtho(t, "refused", w, "unavailable", "no-store")
			assertNoKey(t, "refused", w, logs)
			if !strings.Contains(logs.String(), "status ") {
				t.Fatalf("failure not logged by category: %q", logs.String())
			}
			// Not cached: the next request asks again.
			doOrtho(h, orthoPath(14, 8763, 5128))
			if n := up.hits.Load(); n != 2 {
				t.Fatalf("%d upstream requests, want 2 (failures are not cached)", n)
			}
		})
	}
}

// A tile the foreign-land mask marks (inland Skåne, inside the coverage
// rectangle) is never requested upstream: the server answers it like a
// tile outside the coverage, as the browser never asks for it.
func TestDHMOrtho1065_MaskedTileNeverRequested(t *testing.T) {
	up := newDAFUpstream(t, http.StatusOK)
	logs := &dhmLogSink{}
	h := orthoRouter(newDAFOrthoProxy(t, up, dafOrthoConfig(), logs))
	mask := dhm.OrthoForeignMask()
	for _, z := range []int{dhm.OrthoMaskZoom, 14, dhm.OrthoMaxZoom} {
		x, y := lonLatTile(z, 13.60, 55.85) // inland Skåne
		k := dhm.TileKey{Z: z, X: x, Y: y}
		if !k.IntersectsCoverage() || !mask.Has(k) {
			t.Fatalf("z%d: test tile not in coverage and masked (coverage %v, masked %v)", z, k.IntersectsCoverage(), mask.Has(k))
		}
		assertTransparentOrtho(t, "masked", doOrtho(h, orthoPath(z, x, y)), "outside", "public, max-age=86400")
	}
	if n := up.hits.Load(); n != 0 {
		t.Fatalf("%d upstream requests for masked tiles", n)
	}
	// A Danish tile next to it is still fetched.
	assertOrthoTile(t, "danish", doOrtho(h, orthoPath(14, 8763, 5128)), "miss")
}

// The zoom limits: 7 to OrthoMaxZoom, or to map.dhm.ortho.maxZoom when the
// operator lowers it; the client config says the same.
func TestDHMOrtho1065_ZoomLimits(t *testing.T) {
	x7, y7 := lonLatTile(7, 10.2, 56.16)
	x20, y20 := lonLatTile(20, 12.5683, 55.6761)
	x18, y18 := lonLatTile(18, 12.5683, 55.6761)
	x19, y19 := lonLatTile(19, 12.5683, 55.6761)
	x6, y6 := lonLatTile(6, 10.2, 56.16)
	x21, y21 := lonLatTile(21, 12.5683, 55.6761)

	up := newDAFUpstream(t, http.StatusOK)
	h := orthoRouter(newDAFOrthoProxy(t, up, dafOrthoConfig(), &dhmLogSink{}))
	for _, c := range [][3]int{{6, x6, y6}, {21, x21, y21}} {
		if w := doOrtho(h, orthoPath(c[0], c[1], c[2])); w.Code != http.StatusBadRequest {
			t.Fatalf("z%d: status %d, want 400", c[0], w.Code)
		}
	}
	for _, c := range [][3]int{{7, x7, y7}, {20, x20, y20}} {
		assertOrthoTile(t, "in range", doOrtho(h, orthoPath(c[0], c[1], c[2])), "miss")
	}

	eighteen := 18
	cfg := dafOrthoConfig()
	cfg.Ortho.MaxZoom = &eighteen
	up = newDAFUpstream(t, http.StatusOK)
	p := newDAFOrthoProxy(t, up, cfg, &dhmLogSink{})
	h = orthoRouter(p)
	assertOrthoTile(t, "z18", doOrtho(h, orthoPath(18, x18, y18)), "miss")
	if w := doOrtho(h, orthoPath(19, x19, y19)); w.Code != http.StatusBadRequest {
		t.Fatalf("z19 above maxZoom 18: status %d, want 400", w.Code)
	}
	if n := up.hits.Load(); n != 1 {
		t.Fatalf("%d upstream requests, want 1", n)
	}
	if c := dhmOrthoClientConfig(p); c.MaxZoom != 18 || c.MinZoom != dhm.OrthoMinZoom {
		t.Fatalf("client config zoom %d-%d, want 7-18", c.MinZoom, c.MaxZoom)
	}
}

// map.dhm.ortho.maxZoom out of range or not given is the default, with a
// warning for a bad value that does not echo it.
func TestDHMOrtho1065_MaxZoomResolution(t *testing.T) {
	iptr := func(v int) *int { return &v }
	for _, tc := range []struct {
		in   *int
		want int
		warn bool
	}{
		{nil, 20, false},
		{iptr(20), 20, false},
		{iptr(7), 7, false},
		{iptr(15), 15, false},
		{iptr(6), 20, true},
		{iptr(21), 20, true},
		{iptr(-1), 20, true},
	} {
		logs := &dhmLogSink{}
		got := resolveOrthoMaxZoom(dhm.OrthoConfig{Enabled: true, MaxZoom: tc.in}, logs.logf)
		if got != tc.want {
			t.Errorf("maxZoom %v: got %d, want %d", tc.in, got, tc.want)
		}
		if warned := strings.Contains(logs.String(), "map.dhm.ortho.maxZoom"); warned != tc.warn {
			t.Errorf("maxZoom %v: warned %v, want %v (%q)", tc.in, warned, tc.warn, logs.String())
		}
	}
}

// Without the key the ortho is off: one clear startup line, the route
// 404s, the client config has no dhm.ortho, and nothing goes upstream. The
// token alone keeps the hillshade as before.
func TestDHMOrtho1065_NoKeyIsOffWithOneLine(t *testing.T) {
	up := newDAFUpstream(t, http.StatusOK)
	logs := &dhmLogSink{}
	cfg := DHMConfig{Enabled: true, Token: dhmTestToken, Layer: "terrain", Ortho: dhm.OrthoConfig{Enabled: true}}
	srv, router := setupTestServer(t)
	srv.cfg.DHM = cfg
	srv.dhm = newDAFOrthoProxy(t, up, cfg, logs)
	if got := strings.Count(logs.String(), "map.datafordeler.apiKey"); got != 1 {
		t.Fatalf("startup log mentions map.datafordeler.apiKey %d times, want once: %q", got, logs.String())
	}
	if !strings.Contains(logs.String(), dhmOrthoNoKeyLine) {
		t.Fatalf("startup log %q lacks the ortho line", logs.String())
	}
	if w := doOrtho(router, orthoPath(14, 8763, 5128)); w.Code != http.StatusNotFound {
		t.Fatalf("ortho route status %d, want 404", w.Code)
	}
	body := clientConfigBody(t, router)
	if raw, ok := body["dhm"]; !ok || strings.Contains(string(raw), `"ortho"`) {
		t.Fatalf("dhm block present %v, ortho offered without the key: %s", ok, raw)
	}
	if n := up.hits.Load(); n != 0 {
		t.Fatalf("%d upstream requests", n)
	}
	// No line when the ortho is not asked for, or map.dhm is off.
	for _, c := range []DHMConfig{
		{Enabled: true, Token: dhmTestToken},
		{Token: dhmTestToken, Ortho: dhm.OrthoConfig{Enabled: true}},
		dafOrthoConfig(),
	} {
		quiet := &dhmLogSink{}
		newDHMProxy(c, testDHMOptions(up.srv.URL+"/", quiet))
		if strings.Contains(quiet.String(), "map.datafordeler.apiKey") {
			t.Fatalf("%+v: unexpected key line %q", c, quiet.String())
		}
	}
}

// With only the key, the ortho is offered and nothing that needs the
// Dataforsyningen token is: no overlay, no profile, and the overlay route
// 404s without an upstream request.
func TestDHMOrtho1065_KeyOnlyOffersOnlyTheOrtho(t *testing.T) {
	up := newDAFUpstream(t, http.StatusOK)
	srv, router := setupTestServer(t)
	srv.cfg.DHM = dafOrthoConfig()
	srv.dhm = newDAFOrthoProxy(t, up, dafOrthoConfig(), &dhmLogSink{})
	var block DHMClientConfig
	if err := json.Unmarshal(clientConfigBody(t, router)["dhm"], &block); err != nil {
		t.Fatal(err)
	}
	if block.Ortho == nil || len(block.Overlays) != 0 || block.Profile {
		t.Fatalf("key only: ortho %v, overlays %v, profile %v; want the ortho alone", block.Ortho != nil, block.Overlays, block.Profile)
	}
	z, x, y := dkTile()
	minx, miny, maxx, maxy := webMercatorTileBBox(z, x, y)
	q := leafletQuery(z, x, y)
	q.Set("bbox", bboxParam(minx, miny, maxx, maxy))
	w := httptest.NewRecorder()
	router.ServeHTTP(w, httptest.NewRequest("GET", dhmClientPath+"?"+q.Encode(), nil))
	if w.Code != http.StatusNotFound {
		t.Fatalf("overlay route without a token: status %d, want 404", w.Code)
	}
	if n := up.hits.Load(); n != 0 {
		t.Fatalf("%d upstream requests", n)
	}
	// The profile, even when asked for, needs the WCS on the token; so does
	// the predicted reach without the foreign fill.
	withProfile := *srv.cfg
	withProfile.DHM.Profile.Enabled = true
	if p := newTerrainProfilerFromConfig(&withProfile, srv.dhm, nil); p != nil {
		t.Fatal("the profile is offered without the token its WCS needs")
	}
	withProfile.Coverage.Enabled = true
	if c := newTerrainCoverageFromConfig(&withProfile, srv.dhm, nil, nil); c != nil {
		t.Fatal("the predicted reach is offered without the token its WCS needs")
	}
	// The same profile config with the token is offered: the gate is the
	// credential, nothing else.
	withToken := withProfile
	withToken.DHM.Token = dhmTestToken
	if p := newTerrainProfilerFromConfig(&withToken, newDAFOrthoProxy(t, up, withToken.DHM, &dhmLogSink{}), nil); p == nil {
		t.Fatal("the profile is not offered with the token")
	}
}

// map.datafordeler.apiKey is read from its own block, reaches the DHM
// config, and never reaches /api/config/client: the block is lifted out
// of the map, and a client-visible tile string holding the key is dropped.
func TestDHMOrtho1065_KeyNeverInClientConfig(t *testing.T) {
	dir := t.TempDir()
	cfgJSON := `{"map": {
		"datafordeler": {"apiKey": " ` + dafTestKey + ` "},
		"dhm": {"enabled": true, "layer": "terrain", "ortho": {"enabled": true}},
		"tiles": {"providers": {"pasted": {"url": "https://wms.example/?apikey=` + dafTestKey + `"}}}}}`
	if err := os.WriteFile(filepath.Join(dir, "config.json"), []byte(cfgJSON), 0o600); err != nil {
		t.Fatal(err)
	}
	cfg, err := LoadConfig(dir)
	if err != nil {
		t.Fatal(err)
	}
	if cfg.DHM.APIKey != dafTestKey || cfg.Datafordeler.APIKey == "" {
		t.Fatalf("map.datafordeler.apiKey not read: DHM.APIKey %q", cfg.DHM.APIKey)
	}
	if _, ok := cfg.Map["datafordeler"]; ok {
		t.Fatal("map.datafordeler left in the client-visible map")
	}
	srv, router := setupTestServer(t)
	srv.cfg = cfg
	logs := &dhmLogSink{}
	srv.dhm = newDAFOrthoProxy(t, newDAFUpstream(t, http.StatusOK), cfg.DHM, logs)
	w := httptest.NewRecorder()
	router.ServeHTTP(w, httptest.NewRequest("GET", "/api/config/client", nil))
	if strings.Contains(w.Body.String(), dafTestKey) {
		t.Fatalf("the key is in /api/config/client: %s", w.Body.String())
	}
	if !strings.Contains(w.Body.String(), `"url":"/api/map/dhm/ortho/{z}/{x}/{y}"`) {
		t.Fatalf("ortho block missing: %s", w.Body.String())
	}
	assertNoKey(t, "client config", w, logs)
}

// The client config's ortho credit: GeoDanmark's handle linked to its
// terms, and the dataset's live product page.
func TestDHMOrtho1065_ClientCredit(t *testing.T) {
	p := newDAFOrthoProxy(t, newDAFUpstream(t, http.StatusOK), dafOrthoConfig(), &dhmLogSink{})
	c := dhmOrthoClientConfig(p)
	if c.SourceName != "@geodanmark" || c.SourceURL != dhm.GeoDanmarkTermsURL {
		t.Fatalf("source %q → %q", c.SourceName, c.SourceURL)
	}
	if c.DatasetURL != dhm.OrthoDatasetURL || !strings.HasPrefix(c.DatasetURL, "https://datafordeler.dk/") {
		t.Fatalf("dataset URL %q", c.DatasetURL)
	}
	if c.Attribution != dhm.OrthoAttribution {
		t.Fatalf("attribution %q", c.Attribution)
	}
}
