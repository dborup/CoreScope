package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/meshcore-analyzer/dhm"
)

// #1065 M2: the DHM elevation WCS (terrain profile, predicted reach,
// colour by elevation) moved from Dataforsyningen to Datafordeleren's WCS
// host on 2026-11-30. M3 (dhm_datafordeler_1065_test.go) owns the key
// plumbing: map.datafordeler.apiKey, Config.Active() = enabled AND key, the
// single startup line, the leak guard. These tests pin what M2 adds on top:
// the elevation features reach wcs.datafordeler.dk and nothing else, the
// results are those of the raster, and the old token alone offers none of
// them. Every upstream is an httptest fake; no real key is used.

// elevation1065Env is the server's DHM wiring as routes.go builds it, with
// one fake per upstream host: dfs (Dataforsyningen), wms and wcs
// (Datafordeleren).
type elevation1065Env struct {
	srv           *Server
	router        http.Handler
	dfs, wms, wcs *fakeUpstream
	logs          *dhmLogSink
}

func newElevation1065Env(t *testing.T, cfg DHMConfig) *elevation1065Env {
	t.Helper()
	e := &elevation1065Env{
		dfs:  newFakeUpstream(t, nil),
		wms:  newFakeUpstream(t, nil),
		wcs:  wcsUpstream(t, tiffAnswer),
		logs: &dhmLogSink{},
	}
	o := testDHMOptions(e.dfs.srv.URL+"/", e.logs)
	o.client.WMSBaseURL = e.wms.srv.URL + "/"
	o.client.WCSBaseURL = e.wcs.srv.URL + "/"
	srv, router := setupTestServer(t)
	cfg.Profile.Enabled = true
	srv.cfg.DHM = cfg
	srv.cfg.Coverage = CoverageConfig{Enabled: true}
	srv.dhm = newDHMProxy(cfg, o)
	srv.terrain = newTerrainProfilerFromConfig(srv.cfg, srv.dhm, nil)
	srv.coverage = newTerrainCoverageFromConfig(srv.cfg, srv.dhm, srv.terrain, nil)
	e.srv, e.router = srv, router
	return e
}

func (e *elevation1065Env) get(path string) *httptest.ResponseRecorder {
	w := httptest.NewRecorder()
	e.router.ServeHTTP(w, httptest.NewRequest("GET", path, nil))
	return w
}

func (e *elevation1065Env) clientDHM(t *testing.T) *DHMClientConfig {
	t.Helper()
	w := e.get("/api/config/client")
	if w.Code != 200 {
		t.Fatalf("/api/config/client %d", w.Code)
	}
	if strings.Contains(w.Body.String(), dhmTestAPIKey) || strings.Contains(w.Body.String(), dhmTestToken) {
		t.Fatalf("a secret is in /api/config/client: %s", w.Body.String())
	}
	var body struct {
		DHM *DHMClientConfig `json:"dhm"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	return body.DHM
}

// The profile, the predicted reach and colour by elevation each fetch from
// the WCS host only, with the key as apikey and no token header; the WMS
// host and Dataforsyningen see none of it (review finding 3: a WCS request
// on the WMS host is the wrong host).
func TestDatafordeler1065_ElevationGoesToTheWCSHost(t *testing.T) {
	env := newElevation1065Env(t, bothDHMKeys("terrain"))
	if env.srv.terrain == nil || env.srv.coverage == nil {
		t.Fatalf("profile %v, reach %v: want both on", env.srv.terrain != nil, env.srv.coverage != nil)
	}
	for _, path := range []string{
		"/api/terrain/profile?" + pathQuery(aarhusPt, offsetPt(56.1629, 10.2039, 4000, 0)),
		"/api/terrain/coverage?" + reachQuery("56.1629,10.2039", "r=5"),
		"/api/map/dhm/wms?" + overlayTile("elevation", 13, 0).Encode(),
	} {
		before := env.wcs.hits.Load()
		if w := env.get(path); w.Code != 200 {
			t.Fatalf("%s: %d %s", path, w.Code, w.Body.String())
		}
		if env.wcs.hits.Load() == before {
			t.Fatalf("%s: no WCS request", path)
		}
	}
	if env.wms.hits.Load() != 0 || env.dfs.hits.Load() != 0 {
		t.Fatalf("elevation requests on the WMS host (%d) or Dataforsyningen (%d)", env.wms.hits.Load(), env.dfs.hits.Load())
	}
	env.wcs.mu.Lock()
	defer env.wcs.mu.Unlock()
	for i, q := range env.wcs.queries {
		if q.Get(dhm.APIKeyParam) != dhmTestAPIKey || env.wcs.tokens[i] != "" || q.Get("service") != "WCS" {
			t.Fatalf("WCS request %d: apikey %q token %q service %q", i, q.Get(dhm.APIKeyParam), env.wcs.tokens[i], q.Get("service"))
		}
	}
}

// The credit follows the feature (review finding 9): colour by elevation
// links the DHM WCS page, the WMS overlays the DHM WMS page, and the block
// (every DHM feature together) the dataset page.
func TestDatafordeler1065_CreditFollowsTheFeature(t *testing.T) {
	c := newElevation1065Env(t, bothDHMKeys("terrain")).clientDHM(t)
	if c == nil {
		t.Fatal("no dhm block with both credentials")
	}
	if c.DatasetURL != "https://datafordeler.dk/dataoversigt/danmarks-hoejdemodel-dhm/" {
		t.Errorf("block credit %q", c.DatasetURL)
	}
	want := map[string]string{
		"terrain":   "https://datafordeler.dk/dataoversigt/danmarks-hoejdemodel-dhm/dhm-wms/",
		"surface":   "https://datafordeler.dk/dataoversigt/danmarks-hoejdemodel-dhm/dhm-wms/",
		"contours":  "https://datafordeler.dk/dataoversigt/danmarks-hoejdemodel-dhm/dhm-wms/",
		"elevation": "https://datafordeler.dk/dataoversigt/danmarks-hoejdemodel-dhm/dhm-wcs/",
		// #1124: the same raster as raw heights.
		"elevation-raw": "https://datafordeler.dk/dataoversigt/danmarks-hoejdemodel-dhm/dhm-wcs/",
	}
	for _, o := range c.Overlays {
		if w, ok := want[o.ID]; !ok || o.DatasetURL != w {
			t.Errorf("%s credit %q, want %q", o.ID, o.DatasetURL, w)
		}
		delete(want, o.ID)
	}
	if len(want) != 0 {
		t.Errorf("overlays not offered: %v", want)
	}
}

// The old token alone (Config.Active() is enabled AND key): none of the
// elevation features is offered, every one answers 404, and nothing goes
// upstream. M3's one startup line is the only one (review finding 4).
func TestDatafordeler1065_TokenOnlyOffersNoElevation(t *testing.T) {
	env := newElevation1065Env(t, DHMConfig{Enabled: true, Token: dhmTestToken})
	if env.srv.dhm != nil || env.srv.terrain != nil || env.srv.coverage != nil {
		t.Fatalf("on without the key: proxy %v, profile %v, reach %v",
			env.srv.dhm != nil, env.srv.terrain != nil, env.srv.coverage != nil)
	}
	if c := env.clientDHM(t); c != nil {
		t.Fatalf("client config offers DHM without the key: %+v", c)
	}
	for _, path := range []string{
		"/api/terrain/profile?" + pathQuery(aarhusPt, offsetPt(56.1629, 10.2039, 4000, 0)),
		"/api/terrain/coverage?" + reachQuery("56.1629,10.2039", "r=5"),
		"/api/map/dhm/wms?" + overlayTile("elevation", 13, 0).Encode(),
	} {
		if w := env.get(path); w.Code != http.StatusNotFound {
			t.Fatalf("%s: %d, want 404", path, w.Code)
		}
	}
	if n := env.dfs.hits.Load() + env.wms.hits.Load() + env.wcs.hits.Load(); n != 0 {
		t.Fatalf("%d upstream requests without the key", n)
	}
	log := env.logs.String()
	if n := strings.Count(log, "[dhm]"); n != 1 || !strings.Contains(log, "set map.datafordeler.apiKey") {
		t.Fatalf("want exactly M3's one startup line, got:\n%s", log)
	}
	for _, f := range []string{"terrain profile", "predicted reach", "colour by elevation"} {
		if !strings.Contains(log, f) {
			t.Errorf("the startup line does not name the %s:\n%s", f, log)
		}
	}
}

// 401 (no or new key), 403 (key without access, or the legacy host) and
// 500 are handled as before: a fixed error to the browser, the category in
// the log, and the key in neither.
func TestDatafordeler1065_RefusalsAreClean(t *testing.T) {
	for _, tc := range []struct {
		status int
		log    string
	}{{401, "status 401"}, {403, "status 403"}, {500, "status 500"}} {
		t.Run(http.StatusText(tc.status), func(t *testing.T) {
			up := wcsUpstream(t, func(w http.ResponseWriter, r *http.Request, _, _ int) {
				w.Header().Set("WWW-Authenticate", "Bearer")
				w.Header().Set("Content-Type", "text/plain")
				w.WriteHeader(tc.status)
				w.Write([]byte("Unauthorized access " + r.URL.String()))
			})
			env, _ := newWCSEnv(t, up, nil)
			w := env.get(pathQuery(aarhusPt, offsetPt(56.1629, 10.2039, 4000, 0)))
			wantError(t, w, 502, "terrain data unavailable")
			assertNoToken(t, "profile", w, env.logs)
			for _, leak := range []string{dhmTestAPIKey, url.QueryEscape(dhmTestAPIKey), "Unauthorized", "apikey", "datafordeler", "DHMNedboer"} {
				if strings.Contains(w.Body.String(), leak) || strings.Contains(env.logs.String(), leak) {
					t.Fatalf("%q leaked: body %q log %q", leak, w.Body.String(), env.logs.String())
				}
			}
			if !strings.Contains(env.logs.String(), "("+tc.log+")") {
				t.Fatalf("log %q lacks %q", env.logs.String(), tc.log)
			}

			cenv := coverageWCSEnv(t, up, 5*time.Second)
			cw := cenv.get(reachQuery("56.1629,10.2039", "r=5"))
			wantError(t, cw, 502, "terrain data unavailable")
			assertNoToken(t, "reach", cw, cenv.logs)
		})
	}
}

// directSource1065 serves tiffAnswer's heights as a Grid without any
// transport or GeoTIFF: the raster the WCS fake encodes, decoded by
// construction.
type directSource1065 struct{}

func (directSource1065) FetchRaster(_ context.Context, r dhm.RasterRequest) (dhm.Grid, error) {
	vals := make([]float32, r.Width*r.Height)
	for i := range vals {
		vals[i] = float32(i%53) * 0.25
	}
	return dhm.Grid{Width: r.Width, Height: r.Height, Values: vals, Georef: dhm.Georef{
		OriginE: r.BBox[0], OriginN: r.BBox[3],
		PixelE: (r.BBox[2] - r.BBox[0]) / float64(r.Width),
		PixelN: (r.BBox[3] - r.BBox[1]) / float64(r.Height),
	}}, nil
}

// The results are the raster's (review finding 6): the profile, the reach
// and its raster through the Datafordeleren WCS client are byte-identical
// to the same requests on the decoded heights served directly, in the same
// process, so the comparison holds on every platform.
func TestDatafordeler1065_ResultsAreTheRastersHeights(t *testing.T) {
	up := wcsUpstream(t, tiffAnswer)
	viaWCS, _ := newWCSEnv(t, up, nil)
	direct := newTerrainEnv(t, directSource1065{}, dhm.ProfileConfig{}, nil)
	q := pathQuery(aarhusPt, offsetPt(56.1629, 10.2039, 4000, 0))
	got, want := viaWCS.get(q), direct.get(q)
	if got.Code != 200 || want.Code != 200 || got.Body.String() != want.Body.String() {
		t.Fatalf("profile via the WCS (%d) differs from the heights (%d):\n%s\n%s", got.Code, want.Code, got.Body, want.Body)
	}

	cWCS := coverageWCSEnv(t, up, 5*time.Second)
	cDirect := newCoverageEnv(t, directSource1065{}, CoverageConfig{}, nil, nil)
	rq := reachQuery("56.1629,10.2039", "r=5")
	gw, ww := cWCS.get(rq), cDirect.get(rq)
	if gw.Code != 200 || ww.Code != 200 || gw.Body.String() != ww.Body.String() {
		t.Fatalf("reach via the WCS (%d) differs from the heights (%d)", gw.Code, ww.Code)
	}
	key := decodeCoverage(t, gw).Key
	gr := cWCS.raster("/api/terrain/coverage/raster?key="+url.QueryEscape(key), false)
	wr := cDirect.raster("/api/terrain/coverage/raster?key="+url.QueryEscape(key), false)
	if gr.Code != 200 || wr.Code != 200 || gr.Body.String() != wr.Body.String() {
		t.Fatalf("reach raster via the WCS (%d) differs from the heights (%d)", gr.Code, wr.Code)
	}
	up.mu.Lock()
	defer up.mu.Unlock()
	if len(up.queries) == 0 {
		t.Fatal("no WCS request")
	}
	for i, q := range up.queries {
		if q.Get(dhm.APIKeyParam) != dhmTestAPIKey || up.tokens[i] != "" {
			t.Fatalf("request %d: apikey %q token %q", i, q.Get(dhm.APIKeyParam), up.tokens[i])
		}
	}
}
