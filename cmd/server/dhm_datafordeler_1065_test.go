package main

import (
	"bytes"
	"encoding/json"
	"image/png"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"

	"github.com/meshcore-analyzer/dhm"
)

// #1065 M3 — the hillshade, surface and contour tiles come from
// Datafordeleren's WMS with map.datafordeler.apiKey; the exaggerated
// hillshade (wms/dhm_temp) stays on Dataforsyningen with map.dhm.token and
// falls back per tile. Two httptest fakes stand in for the two platforms;
// no real key, no network.

const dhmTestAPIKey = "dafkey-1065-SECRET-do-not-leak"

// newTwoPlatformProxy is a proxy whose Dataforsyningen base is dfs and
// whose Datafordeleren WMS base is daf.
func newTwoPlatformProxy(t *testing.T, dfs, daf *fakeUpstream, cfg DHMConfig, logs *dhmLogSink) *dhmProxy {
	t.Helper()
	o := testDHMOptions(dfs.srv.URL+"/", logs)
	o.client.WMSBaseURL = daf.srv.URL + "/"
	o.client.WCSBaseURL = daf.srv.URL + "/"
	p := newDHMProxy(cfg, o)
	if p == nil {
		t.Fatal("newDHMProxy returned nil")
	}
	return p
}

func bothDHMKeys(layer string) DHMConfig {
	return DHMConfig{Enabled: true, Token: dhmTestToken, DatafordelerAPIKey: dhmTestAPIKey, Layer: layer}
}

func assertNoAPIKey(t *testing.T, where string, w *httptest.ResponseRecorder, logs *dhmLogSink) {
	t.Helper()
	for _, s := range []string{dhmTestAPIKey, url.QueryEscape(dhmTestAPIKey)} {
		if strings.Contains(w.Body.String(), s) || strings.Contains(logs.String(), s) {
			t.Fatalf("%s: API key leaked (body or log)", where)
		}
		for k, vs := range w.Header() {
			for _, v := range vs {
				if strings.Contains(v, s) {
					t.Fatalf("%s: API key in header %s", where, k)
				}
			}
		}
	}
}

func overlayTileQuery(id string, z, x, y int) url.Values {
	q := leafletQuery(z, x, y)
	q.Set("layers", id)
	return q
}

// Copenhagen, z15: inside DHM and the contour range.
const cphZ, cphX, cphY = 15, 17527, 10257

// Every WMS overlay id is one request to Datafordeleren's WMS with the
// overlay's layer and style and apikey; no token; Dataforsyningen idle.
func TestDHM1065_ProxyOverlaysGoToDatafordeleren(t *testing.T) {
	for id, ls := range map[string][2]string{
		"terrain":  {"dhm_terraen_skyggekort", ""},
		"surface":  {"dhm_overflade_skyggekort", ""},
		"contours": {"dhm_kurve_traditionel", "roed"},
	} {
		t.Run(id, func(t *testing.T) {
			dfs, daf := newFakeUpstream(t, nil), newFakeUpstream(t, nil)
			logs := &dhmLogSink{}
			p := newTwoPlatformProxy(t, dfs, daf, bothDHMKeys("terrain"), logs)
			w := doTile(p, overlayTileQuery(id, cphZ, cphX, cphY))
			if w.Code != 200 || !bytes.Equal(w.Body.Bytes(), pngStub) || w.Header().Get("X-CoreScope-Tile") != "miss" {
				t.Fatalf("status %d state %q", w.Code, w.Header().Get("X-CoreScope-Tile"))
			}
			if dfs.hits.Load() != 0 || daf.hits.Load() != 1 {
				t.Fatalf("hits dataforsyningen=%d datafordeler=%d", dfs.hits.Load(), daf.hits.Load())
			}
			q := daf.queries[0]
			if q.Get("apikey") != dhmTestAPIKey || q.Get("layers") != ls[0] || q.Get("styles") != ls[1] ||
				q.Get("version") != "1.3.0" || q.Get("crs") != "EPSG:3857" || q.Get("format") != "image/png" {
				t.Fatalf("upstream query %v", q)
			}
			if daf.tokens[0] != "" {
				t.Fatal("Dataforsyningen token sent to Datafordeleren")
			}
			assertNoAPIKey(t, id, w, logs)
			assertNoToken(t, id, w, logs)
		})
	}
}

// The default layer (exaggerated) asks Dataforsyningen's dhm_temp with the
// token first; refused (403, as until Q1 2027), the same tile comes from
// Datafordeleren's terrain hillshade, marked fallback.
func TestDHM1065_ExaggeratedRefusedFallsBackToDatafordeleren(t *testing.T) {
	for _, code := range []int{http.StatusUnauthorized, http.StatusForbidden, http.StatusInternalServerError} {
		t.Run(http.StatusText(code), func(t *testing.T) {
			dfs := newFakeUpstream(t, func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", "text/xml")
				w.WriteHeader(code)
				w.Write([]byte("<ServiceException>not released</ServiceException>"))
			})
			daf := newFakeUpstream(t, nil)
			logs := &dhmLogSink{}
			p := newTwoPlatformProxy(t, dfs, daf, bothDHMKeys(""), logs)
			z, x, y := dkTile()
			w := doTile(p, leafletQuery(z, x, y))
			if w.Code != 200 || !bytes.Equal(w.Body.Bytes(), pngStub) || w.Header().Get("X-CoreScope-Tile") != "fallback" {
				t.Fatalf("status %d state %q len %d", w.Code, w.Header().Get("X-CoreScope-Tile"), w.Body.Len())
			}
			if dfs.hits.Load() != 1 || daf.hits.Load() != 1 {
				t.Fatalf("hits dataforsyningen=%d datafordeler=%d", dfs.hits.Load(), daf.hits.Load())
			}
			if dfs.tokens[0] != dhmTestToken || dfs.queries[0].Get("layers") != dhm.ExaggeratedHillshadeLayer || dfs.queries[0].Has("apikey") {
				t.Fatalf("dhm_temp request: token %q query %v", dfs.tokens[0], dfs.queries[0])
			}
			if daf.queries[0].Get("layers") != "dhm_terraen_skyggekort" || daf.queries[0].Get("apikey") != dhmTestAPIKey {
				t.Fatalf("fallback request %v", daf.queries[0])
			}
			if !strings.Contains(logs.String(), "served terrain fallback") {
				t.Fatalf("log %q", logs.String())
			}
			assertNoAPIKey(t, "fallback", w, logs)
			assertNoToken(t, "fallback", w, logs)
		})
	}
}

// Without map.dhm.token the exaggerated layer is never asked: one log
// line, and the terrain id is Datafordeleren's terrain hillshade, served
// as a normal tile, not a fallback.
func TestDHM1065_NoTokenMeansTerrainOnly(t *testing.T) {
	dfs, daf := newFakeUpstream(t, nil), newFakeUpstream(t, nil)
	logs := &dhmLogSink{}
	p := newTwoPlatformProxy(t, dfs, daf, DHMConfig{Enabled: true, DatafordelerAPIKey: dhmTestAPIKey}, logs)
	z, x, y := dkTile()
	w := doTile(p, leafletQuery(z, x, y))
	if w.Code != 200 || w.Header().Get("X-CoreScope-Tile") != "miss" || !bytes.Equal(w.Body.Bytes(), pngStub) {
		t.Fatalf("status %d state %q", w.Code, w.Header().Get("X-CoreScope-Tile"))
	}
	if dfs.hits.Load() != 0 || daf.hits.Load() != 1 {
		t.Fatalf("hits dataforsyningen=%d datafordeler=%d", dfs.hits.Load(), daf.hits.Load())
	}
	if n := strings.Count(logs.String(), "needs map.dhm.token"); n != 1 {
		t.Fatalf("%d log lines about the token: %q", n, logs.String())
	}
	// terrain, set explicitly, says nothing.
	logs2 := &dhmLogSink{}
	newTwoPlatformProxy(t, dfs, daf, DHMConfig{Enabled: true, DatafordelerAPIKey: dhmTestAPIKey, Layer: "terrain"}, logs2)
	if logs2.String() != "" {
		t.Fatalf("log for an explicit terrain layer: %q", logs2.String())
	}
}

// assertTransparentStandIn checks what matters about dhmTransparentPNG: a
// valid 1x1 fully transparent PNG. Its byte count depends on the Go
// version's PNG encoder (74 or 75), so it is not asserted.
func assertTransparentStandIn(t *testing.T) {
	t.Helper()
	img, err := png.Decode(bytes.NewReader(dhmTransparentPNG))
	if err != nil {
		t.Fatalf("stand-in is not a valid PNG: %v", err)
	}
	if b := img.Bounds(); b.Dx() != 1 || b.Dy() != 1 {
		t.Fatalf("stand-in is %dx%d, want 1x1", b.Dx(), b.Dy())
	}
	if _, _, _, a := img.At(0, 0).RGBA(); a != 0 {
		t.Fatalf("stand-in alpha %d, want fully transparent", a)
	}
}

// 401, 403 and 500 from Datafordeleren: the 1x1 transparent stand-in,
// no-store, "unavailable", and nothing upstream said or the key.
func TestDHM1065_DatafordelerRefusalIsTheTransparentStandIn(t *testing.T) {
	assertTransparentStandIn(t)
	for _, code := range []int{http.StatusUnauthorized, http.StatusForbidden, http.StatusInternalServerError} {
		for _, id := range []string{"terrain", "surface", "contours"} {
			t.Run(http.StatusText(code)+"/"+id, func(t *testing.T) {
				daf := newFakeUpstream(t, func(w http.ResponseWriter, r *http.Request) {
					w.Header().Set("WWW-Authenticate", "Bearer")
					w.WriteHeader(code)
					w.Write([]byte("echo " + r.URL.String()))
				})
				logs := &dhmLogSink{}
				p := newTwoPlatformProxy(t, newFakeUpstream(t, nil), daf, bothDHMKeys("terrain"), logs)
				w := doTile(p, overlayTileQuery(id, cphZ, cphX, cphY))
				if w.Code != 200 || !bytes.Equal(w.Body.Bytes(), dhmTransparentPNG) ||
					w.Header().Get("X-CoreScope-Tile") != "unavailable" || w.Header().Get("Cache-Control") != "no-store" {
					t.Fatalf("status %d state %q cc %q", w.Code, w.Header().Get("X-CoreScope-Tile"), w.Header().Get("Cache-Control"))
				}
				if !strings.Contains(logs.String(), "(status "+strconv.Itoa(code)+")") {
					t.Fatalf("log %q", logs.String())
				}
				assertNoAPIKey(t, id, w, logs)
				if strings.Contains(w.Body.String()+logs.String(), "echo") {
					t.Fatal("upstream text leaked")
				}
				// A success afterwards is the real tile, never the stand-in.
				daf.handler = nil
				w = doTile(p, overlayTileQuery(id, cphZ, cphX, cphY))
				if bytes.Equal(w.Body.Bytes(), dhmTransparentPNG) || !bytes.Equal(w.Body.Bytes(), pngStub) {
					t.Fatal("stand-in served for a good tile")
				}
			})
		}
	}
}

func writeTestConfig(t *testing.T, body string) *Config {
	t.Helper()
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "config.json"), []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
	cfg, err := LoadConfig(dir)
	if err != nil {
		t.Fatal(err)
	}
	return cfg
}

// map.datafordeler.apiKey is read into the DHM config, lifted out of the
// client-visible map block, and never shipped: not in any config endpoint,
// and dropped from the tile config if it was pasted there.
func TestDHM1065_APIKeyIsServerOnly(t *testing.T) {
	cfg := writeTestConfig(t, `{"map":{"tiles":{"providers":{"x":{"url":"https://e.example/{z}?apikey=`+dhmTestAPIKey+`"}}},`+
		`"datafordeler":{"apiKey":" `+dhmTestAPIKey+` "},"dhm":{"enabled":true,"token":"`+dhmTestToken+`"}}}`)
	if cfg.DHM.DatafordelerAPIKey != dhmTestAPIKey {
		t.Fatalf("key not read (len %d)", len(cfg.DHM.DatafordelerAPIKey))
	}
	if !cfg.DHM.Active() {
		t.Fatal("DHM inactive with both keys")
	}
	if _, ok := cfg.Map["datafordeler"]; ok {
		t.Fatal("map.datafordeler left in the client-visible map block")
	}
	srv, router := setupTestServer(t)
	srv.cfg.Map = cfg.Map
	srv.cfg.DHM = cfg.DHM
	srv.dhm = newDHMProxy(cfg.DHM, defaultDHMProxyOptions())
	if srv.dhm == nil {
		t.Fatal("proxy off")
	}
	for _, path := range []string{"/api/config/client", "/api/config/map", "/api/config/cache", "/api/config/theme"} {
		w := httptest.NewRecorder()
		router.ServeHTTP(w, httptest.NewRequest("GET", path, nil))
		if strings.Contains(w.Body.String(), dhmTestAPIKey) || strings.Contains(w.Body.String(), "datafordeler\":{") {
			t.Fatalf("key leaked via %s", path)
		}
	}
	// The overlay credits reach the client as the live pages.
	w := httptest.NewRecorder()
	router.ServeHTTP(w, httptest.NewRequest("GET", "/api/config/client", nil))
	var body struct {
		DHM *DHMClientConfig `json:"dhm"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil || body.DHM == nil {
		t.Fatalf("client dhm block: %v", err)
	}
	for _, o := range body.DHM.Overlays {
		if strings.Contains(o.DatasetURL, "dataforsyningen.dk/data/9") {
			t.Errorf("%s credit is a dead page: %s", o.ID, o.DatasetURL)
		}
	}
}

// The old token alone turns DHM off, with one log line that says why; the
// key alone is enough.
func TestDHM1065_OldTokenAloneIsOffWithOneLogLine(t *testing.T) {
	logs := &dhmLogSink{}
	o := testDHMOptions("http://127.0.0.1:1/", logs)
	if p := newDHMProxy(DHMConfig{Enabled: true, Token: dhmTestToken}, o); p != nil {
		t.Fatal("proxy on without map.datafordeler.apiKey")
	}
	if n := strings.Count(logs.String(), "set map.datafordeler.apiKey"); n != 1 {
		t.Fatalf("%d log lines: %q", n, logs.String())
	}
	if strings.Contains(logs.String(), dhmTestToken) {
		t.Fatal("token logged")
	}
	logs2 := &dhmLogSink{}
	if p := newDHMProxy(DHMConfig{Token: dhmTestToken}, testDHMOptions("http://127.0.0.1:1/", logs2)); p != nil || logs2.String() != "" {
		t.Fatalf("disabled config: proxy %v log %q", p != nil, logs2.String())
	}
	o3 := testDHMOptions("http://127.0.0.1:1/", &dhmLogSink{})
	if newDHMProxy(DHMConfig{Enabled: true, DatafordelerAPIKey: dhmTestAPIKey, Layer: "terrain"}, o3) == nil {
		t.Fatal("proxy off with the key alone")
	}
}
