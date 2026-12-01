package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"log"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/meshcore-analyzer/dhm"
)

// #1065 M2: the DHM elevation WCS moved from Dataforsyningen to
// Datafordeleren on 2026-11-30, behind Datafordeleren's own API key,
// map.datafordeler.apiKey (server-only). These tests pin the config key,
// that the key never reaches a client, the startup behaviour without it,
// and that the profile and the predicted reach are unchanged for the same
// raster. Every upstream is an httptest fake; no real key is used.

// dhmTestAPIKey is the Datafordeleren key of the server tests.
const dhmTestAPIKey = "daf-1065-SECRET-srv-key-do-not-leak"

// ── Config: map.datafordeler.apiKey ────────────────────────────────────────

func TestDatafordeler1065_KeyIsReadFromItsOwnBlock(t *testing.T) {
	_, cfg := clientConfigFor(t, `{"map": {"dhm": {"enabled": true, "token": "`+dhmTestToken+`"},
		"datafordeler": {"apiKey": "  `+dhmTestAPIKey+` "}}}`)
	if cfg.DHM.APIKey != dhmTestAPIKey || !cfg.DHM.ElevationActive() {
		t.Fatalf("map.datafordeler.apiKey not read into the DHM config: %q", cfg.DHM.APIKey)
	}
	if cfg.DHM.Token != dhmTestToken {
		t.Fatalf("map.dhm.token changed: %q", cfg.DHM.Token)
	}
	// map.dhm never carries the key, in any spelling.
	_, cfg = clientConfigFor(t, `{"map": {"dhm": {"enabled": true, "apiKey": "`+dhmTestAPIKey+`", "APIKEY": "`+dhmTestAPIKey+`"}}}`)
	if cfg.DHM.APIKey != "" {
		t.Fatalf("map.dhm.apiKey was read: %q", cfg.DHM.APIKey)
	}
	// The key works without the old token: elevation only.
	_, cfg = clientConfigFor(t, `{"map": {"dhm": {"enabled": true}, "datafordeler": {"apiKey": "`+dhmTestAPIKey+`"}}}`)
	if !cfg.DHM.Active() || !cfg.DHM.ElevationActive() {
		t.Fatalf("a key-only config is not active: %+v", cfg.DHM)
	}
}

// The key never reaches /api/config/client: not as its own block (in any
// spelling or shape), and not where an operator pastes it as a
// client-visible base-map key.
func TestDatafordeler1065_KeyNeverInClientConfig(t *testing.T) {
	dhmBlock := `"dhm": {"enabled": true, "token": "` + dhmTestToken + `"}`
	daf := `"datafordeler": {"apiKey": "` + dhmTestAPIKey + `"}`
	cases := []struct {
		name, doc string
		wantKey   bool // the server still has the key
	}{
		{"documented block", `{"map": {` + dhmBlock + `, ` + daf + `}}`, true},
		{"block without map.dhm", `{"map": {` + daf + `}}`, true},
		{"map.Datafordeler case variant", `{"map": {` + dhmBlock + `, "Datafordeler": {"apiKey": "` + dhmTestAPIKey + `"}}}`, false},
		{"case variant next to the block", `{"map": {` + dhmBlock + `, ` + daf + `, "DATAFORDELER": {"apiKey": "` + dhmTestAPIKey + `"}}}`, true},
		{"block is the key string itself", `{"map": {` + dhmBlock + `, "datafordeler": "` + dhmTestAPIKey + `"}}`, false},
		{"block is an array", `{"map": {` + dhmBlock + `, "datafordeler": ["` + dhmTestAPIKey + `"]}}`, false},
		{"key under another name in the block", `{"map": {` + dhmBlock + `, "datafordeler": {"apiKey": "` + dhmTestAPIKey + `", "note": "` + dhmTestAPIKey + `"}}}`, true},
		// Reuse as a client-visible key: the leak guard drops it.
		{"reused as the base-map token", `{"map": {` + dhmBlock + `, ` + daf + `, "tiles": {"providers": {"dataforsyningen": {"enabled": true, "token": "` + dhmTestAPIKey + `"}}}}}`, true},
		{"reused as a future Datafordeleren provider key", `{"map": {` + dhmBlock + `, ` + daf + `, "tiles": {"providers": {"datafordeler": {"enabled": true, "apiKey": "` + dhmTestAPIKey + `"}}}}}`, true},
		{"reused with whitespace", `{"map": {` + dhmBlock + `, ` + daf + `, "tiles": {"providers": {"dataforsyningen": {"enabled": true, "token": " ` + dhmTestAPIKey + `  "}}}}}`, true},
		{"inside a tile URL", `{"map": {` + dhmBlock + `, ` + daf + `, "tiles": {"darkUrl": "https://wms.datafordeler.dk/x?apikey=` + dhmTestAPIKey + `"}}}`, true},
		{"inside an array", `{"map": {` + dhmBlock + `, ` + daf + `, "tiles": {"notes": ["a", "` + dhmTestAPIKey + `"]}}}`, true},
		{"in the legacy top-level tiles block", `{"map": {` + dhmBlock + `, ` + daf + `}, "tiles": {"providers": {"dataforsyningen": {"enabled": true, "token": "` + dhmTestAPIKey + `"}}}}`, true},
		{"in the legacy mapDarkTileProvider", `{"map": {` + dhmBlock + `, ` + daf + `}, "mapDarkTileProvider": "` + dhmTestAPIKey + `"}`, true},
		{"key-only config, reused", `{"map": {"dhm": {"enabled": true}, ` + daf + `, "tiles": {"providers": {"dataforsyningen": {"enabled": true, "token": "` + dhmTestAPIKey + `"}}}}}`, true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			body, cfg := clientConfigFor(t, tc.doc)
			if strings.Contains(body, dhmTestAPIKey) {
				t.Fatalf("the Datafordeleren key is in /api/config/client: %s", body)
			}
			if strings.Contains(strings.ToLower(body), `"datafordeler":{"apikey"`) {
				t.Fatalf("the map.datafordeler block is in /api/config/client: %s", body)
			}
			if got := cfg.DHM.APIKey == dhmTestAPIKey; got != tc.wantKey {
				t.Fatalf("server has the key = %v, want %v", got, tc.wantKey)
			}
		})
	}
	// Only the reused value is dropped; the rest of the block ships.
	body, _ := clientConfigFor(t, cases[7].doc)
	if !strings.Contains(body, `"dataforsyningen":{"enabled":true}`) {
		t.Fatalf("only the reused value is dropped: %s", body)
	}
}

// The drop is logged by key, never by value; a distinct base-map key is
// not reported.
func TestDatafordeler1065_ReusedKeyIsLogged(t *testing.T) {
	load := func(doc string) string {
		dir := t.TempDir()
		writeConfigFile(t, dir, "config.json", doc)
		var buf bytes.Buffer
		log.SetOutput(&buf)
		_, err := LoadConfig(dir)
		log.SetOutput(os.Stderr)
		if err != nil {
			t.Fatal(err)
		}
		return buf.String()
	}
	out := load(`{"map": {"dhm": {"enabled": true, "token": "` + dhmTestToken + `"}, "datafordeler": {"apiKey": "` + dhmTestAPIKey + `"},
		"tiles": {"providers": {"dataforsyningen": {"enabled": true, "token": "` + dhmTestAPIKey + `"}}}}}`)
	if !strings.Contains(out, "map.tiles.providers.dataforsyningen.token") || !strings.Contains(out, "map.datafordeler.apiKey") {
		t.Fatalf("the drop is not logged with the key it removed:\n%s", out)
	}
	if strings.Contains(out, dhmTestAPIKey) {
		t.Fatalf("the log line prints the key:\n%s", out)
	}
	out = load(`{"map": {"dhm": {"enabled": true, "token": "` + dhmTestToken + `"}, "datafordeler": {"apiKey": "` + dhmTestAPIKey + `"},
		"tiles": {"providers": {"dataforsyningen": {"enabled": true, "token": "` + baseMapTestToken + `"}}}}}`)
	if strings.Contains(out, "map.datafordeler.apiKey value") {
		t.Fatalf("logged a reuse with distinct keys:\n%s", out)
	}
}

// ── Startup: no key, no elevation ──────────────────────────────────────────

// elevation1065Env is the server's DHM wiring as routes.go builds it, with
// cfg and the fakes: proxy, profile and predicted reach.
type elevation1065Env struct {
	srv    *Server
	router http.Handler
	up     *fakeUpstream
	logs   *dhmLogSink
}

func newElevation1065Env(t *testing.T, cfg DHMConfig) *elevation1065Env {
	t.Helper()
	up := wcsUpstream(t, tiffAnswer) // both models; any other path a PNG tile
	logs := &dhmLogSink{}
	srv, router := setupTestServer(t)
	cfg.Profile.Enabled = true
	cfg.Ortho.Enabled = true
	srv.cfg.DHM = cfg
	srv.cfg.Coverage = CoverageConfig{Enabled: true}
	srv.dhm = newDHMProxy(cfg, testDHMOptions(up.srv.URL+"/", logs))
	srv.terrain = newTerrainProfilerFromConfig(srv.cfg, srv.dhm, nil)
	srv.coverage = newTerrainCoverageFromConfig(srv.cfg, srv.dhm, srv.terrain, nil)
	return &elevation1065Env{srv: srv, router: router, up: up, logs: logs}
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

func overlayIDs1065(c *DHMClientConfig) string {
	ids := make([]string, 0, len(c.Overlays))
	for _, o := range c.Overlays {
		ids = append(ids, o.ID)
	}
	return strings.Join(ids, ",")
}

const startupLine1065 = "map.datafordeler.apiKey is not set"

// The old token alone: the elevation features turn themselves off at
// startup with one clear log line; nothing about them is offered and no
// elevation request goes upstream. The Dataforsyningen overlays stay.
func TestDatafordeler1065_TokenOnlyTurnsElevationOff(t *testing.T) {
	env := newElevation1065Env(t, DHMConfig{Enabled: true, Token: dhmTestToken})
	if n := strings.Count(env.logs.String(), startupLine1065); n != 1 {
		t.Fatalf("startup log has the line %d times, want once:\n%s", n, env.logs.String())
	}
	for _, want := range []string{"Datafordeleren", "map.dhm.token", "terrain profile", "predicted reach", "colour by elevation"} {
		if !strings.Contains(env.logs.String(), want) {
			t.Fatalf("startup line lacks %q:\n%s", want, env.logs.String())
		}
	}
	if env.srv.dhm == nil {
		t.Fatal("the proxy must stay on for the Dataforsyningen overlays")
	}
	if env.srv.terrain != nil || env.srv.coverage != nil {
		t.Fatalf("elevation features on without the key: profile %v, reach %v", env.srv.terrain != nil, env.srv.coverage != nil)
	}
	c := env.clientDHM(t)
	if c == nil || c.Profile || c.Share || c.PointAntenna != nil {
		t.Fatalf("client config offers the profile: %+v", c)
	}
	if got := overlayIDs1065(c); got != "terrain,surface,contours" {
		t.Fatalf("overlays %q, want the Dataforsyningen ones only", got)
	}
	if c.Ortho == nil {
		t.Fatal("the orthophoto (Dataforsyningen) must stay offered with the token")
	}
	if w := env.get("/api/map/dhm/wms?" + overlayTile("elevation", 13, 0).Encode()); w.Code != http.StatusNotFound {
		t.Fatalf("elevation tile %d, want 404", w.Code)
	}
	if w := env.get("/api/terrain/profile?" + pathQuery(aarhusPt, offsetPt(56.1629, 10.2039, 4000, 0))); w.Code != http.StatusNotFound {
		t.Fatalf("profile %d, want 404", w.Code)
	}
	if w := env.get("/api/terrain/coverage?" + reachQuery("56.1629,10.2039", "r=5")); w.Code != http.StatusNotFound {
		t.Fatalf("reach %d, want 404", w.Code)
	}
	if env.up.hits.Load() != 0 {
		t.Fatalf("%d upstream requests without the key", env.up.hits.Load())
	}
	// A Dataforsyningen overlay still goes upstream, with the token.
	if w := env.get("/api/map/dhm/wms?" + overlayTile("surface", 12, 0).Encode()); w.Code != 200 {
		t.Fatalf("surface tile %d", w.Code)
	}
}

// Not enabled: no line (nothing was asked for).
func TestDatafordeler1065_DisabledLogsNothing(t *testing.T) {
	logs := &dhmLogSink{}
	if newDHMProxy(DHMConfig{Token: dhmTestToken}, testDHMOptions("http://127.0.0.1:1/", logs)) != nil {
		t.Fatal("proxy for a disabled config")
	}
	if logs.String() != "" {
		t.Fatalf("logged for a disabled config: %s", logs.String())
	}
}

// Enabled with neither credential: off, and the line says what to set.
func TestDatafordeler1065_NoCredentialLogsTheLine(t *testing.T) {
	logs := &dhmLogSink{}
	if newDHMProxy(DHMConfig{Enabled: true}, testDHMOptions("http://127.0.0.1:1/", logs)) != nil {
		t.Fatal("proxy without any credential")
	}
	if strings.Count(logs.String(), startupLine1065) != 1 {
		t.Fatalf("log %q", logs.String())
	}
}

// Both credentials: everything is offered, and no startup line.
func TestDatafordeler1065_BothCredentialsOfferEverything(t *testing.T) {
	env := newElevation1065Env(t, DHMConfig{Enabled: true, Token: dhmTestToken, APIKey: dhmTestAPIKey})
	if strings.Contains(env.logs.String(), startupLine1065) {
		t.Fatalf("startup line with the key set:\n%s", env.logs.String())
	}
	c := env.clientDHM(t)
	if c == nil || !c.Profile || c.Ortho == nil {
		t.Fatalf("client config %+v", c)
	}
	if got := overlayIDs1065(c); got != "terrain,surface,contours,elevation" {
		t.Fatalf("overlays %q", got)
	}
	if env.srv.coverage == nil {
		t.Fatal("predicted reach off with the key")
	}
	if w := env.get("/api/map/dhm/wms?" + overlayTile("elevation", 13, 0).Encode()); w.Code != 200 || w.Header().Get("X-CoreScope-Tile") != "miss" {
		t.Fatalf("elevation tile %d %q", w.Code, w.Header().Get("X-CoreScope-Tile"))
	}
	q := env.up.queries[len(env.up.queries)-1]
	if q.Get(dhm.APIKeyParam) != dhmTestAPIKey || env.up.tokens[len(env.up.tokens)-1] != "" {
		t.Fatalf("elevation request: apikey %q, token header %q", q.Get(dhm.APIKeyParam), env.up.tokens[len(env.up.tokens)-1])
	}
}

// The key alone: the elevation features run; the Dataforsyningen overlays
// and the orthophoto are not offered and never go upstream without their
// token.
func TestDatafordeler1065_KeyOnlyOffersElevationOnly(t *testing.T) {
	env := newElevation1065Env(t, DHMConfig{Enabled: true, APIKey: dhmTestAPIKey})
	if strings.Contains(env.logs.String(), startupLine1065) {
		t.Fatalf("startup line with the key set:\n%s", env.logs.String())
	}
	c := env.clientDHM(t)
	if c == nil || !c.Profile || c.Ortho != nil {
		t.Fatalf("client config %+v", c)
	}
	if got := overlayIDs1065(c); got != "elevation" {
		t.Fatalf("overlays %q, want elevation only", got)
	}
	for _, id := range []string{"terrain", "surface", "contours"} {
		if w := env.get("/api/map/dhm/wms?" + overlayTile(id, 14, 0).Encode()); w.Code != http.StatusNotFound {
			t.Fatalf("%s tile %d, want 404", id, w.Code)
		}
	}
	if w := env.get("/api/map/dhm/ortho/14/8764/5120"); w.Code != http.StatusNotFound {
		t.Fatalf("ortho tile %d, want 404", w.Code)
	}
	if env.up.hits.Load() != 0 {
		t.Fatalf("%d upstream requests without the token", env.up.hits.Load())
	}
	decodeProfile(t, env.get("/api/terrain/profile?"+pathQuery(aarhusPt, offsetPt(56.1629, 10.2039, 4000, 0))))
	for i, tok := range env.up.tokens {
		if tok != "" || env.up.queries[i].Get(dhm.APIKeyParam) != dhmTestAPIKey {
			t.Fatalf("request %d: token %q apikey %q", i, tok, env.up.queries[i].Get(dhm.APIKeyParam))
		}
	}
}

// ── Upstream failures ──────────────────────────────────────────────────────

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
			for _, leak := range []string{"Unauthorized", "apikey", "datafordeler", "DHMNedboer"} {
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

// ── Results unchanged ──────────────────────────────────────────────────────

func sha1065(b []byte) string { h := sha256.Sum256(b); return hex.EncodeToString(h[:]) }

// The same raster gives byte-identical answers: the profile, the reach and
// its raster. The hashes were captured on origin/master 6a03c6f3 (the
// Dataforsyningen WCS, token header) with the same fake raster (tiffAnswer)
// and the same requests, before this change.
func TestDatafordeler1065_ResultsUnchangedForTheSameRaster(t *testing.T) {
	const (
		profileSHA = "818fa624e9f8095713d7588ef08f6200648494ea3919da0ee45ceefed269d1eb"
		reachSHA   = "384d101cb3db4ced4892a4eff4e7ea9a9902516b608e7a767769dbdb7f855f0a"
		rasterSHA  = "ca1770763688eaa97ff11623684b2124b0a8a7806627d9537e389a4912a5cb66"
	)
	up := wcsUpstream(t, tiffAnswer)
	env, _ := newWCSEnv(t, up, nil)
	w := env.get(pathQuery(aarhusPt, offsetPt(56.1629, 10.2039, 4000, 0)))
	if w.Code != 200 || sha1065(w.Body.Bytes()) != profileSHA {
		t.Fatalf("profile %d sha %s, want %s", w.Code, sha1065(w.Body.Bytes()), profileSHA)
	}
	cenv := coverageWCSEnv(t, up, 5*time.Second)
	cw := cenv.get(reachQuery("56.1629,10.2039", "r=5"))
	resp := decodeCoverage(t, cw)
	if sha1065(cw.Body.Bytes()) != reachSHA {
		t.Fatalf("reach sha %s, want %s", sha1065(cw.Body.Bytes()), reachSHA)
	}
	rw := cenv.raster("/api/terrain/coverage/raster?key="+url.QueryEscape(resp.Key), false)
	if rw.Code != 200 || sha1065(rw.Body.Bytes()) != rasterSHA {
		t.Fatalf("raster %d sha %s, want %s", rw.Code, sha1065(rw.Body.Bytes()), rasterSHA)
	}
	// And every request went to the Datafordeleren path with the key.
	for i, q := range up.queries {
		if q.Get(dhm.APIKeyParam) != dhmTestAPIKey || up.tokens[i] != "" {
			t.Fatalf("request %d: apikey %q token %q", i, q.Get(dhm.APIKeyParam), up.tokens[i])
		}
	}
}
