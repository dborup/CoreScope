package main

// #1065 M5 — the terrain profile's building footprints come from
// GeoDanmark Vektor's WFS on Datafordeleren with map.datafordeler.apiKey.
// Every test runs against stubOGC (httptest); no real key, no network.

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/meshcore-analyzer/buildings"
	"github.com/meshcore-analyzer/dhm"
)

// TestTerrainBuildings1065_FromConfigPlumbsTheKey: the server built from
// config sends map.datafordeler.apiKey (cfg.DHM.DatafordelerAPIKey, lifted
// there by extractDatafordelerConfig) to the footprint WFS as apikey, and
// nothing else of the config: not the Dataforsyningen token.
func TestTerrainBuildings1065_FromConfigPlumbsTheKey(t *testing.T) {
	ogc := newStubOGC(t, dokk1Footprint)
	old := terrainBuildingsBaseURL
	terrainBuildingsBaseURL = ogc.srv.URL + stubWFSPath
	t.Cleanup(func() { terrainBuildingsBaseURL = old })

	cfg := &Config{DHM: dhm.Config{Enabled: true, Token: dhmTestToken, DatafordelerAPIKey: dhmTestAPIKey,
		Profile: dhm.ProfileConfig{Enabled: true, Buildings: dhm.BuildingsConfig{Enabled: true}}}}
	p := newTerrainProfilerFromConfig(cfg, newDHMProxy(cfg.DHM, defaultDHMProxyOptions()), nil)
	if p == nil || p.buildings == nil {
		t.Fatal("no building source with the classification on")
	}
	c, err := buildings.NewCorridor([2]float64{dokk1E - 200, dokk1N}, [2]float64{dokk1E + 200, dokk1N},
		buildings.DefaultRadiusM, buildings.DefaultSegmentM)
	if err != nil {
		t.Fatal(err)
	}
	page, err := p.buildings.Fetch(context.Background(), c.Segments()[0])
	if err != nil {
		t.Fatal(err)
	}
	if len(page.Footprints) != 1 {
		t.Fatalf("%d footprints, want Dokk1", len(page.Footprints))
	}
	reqs := ogc.requests()
	if len(reqs) != 1 {
		t.Fatalf("%d requests", len(reqs))
	}
	r := reqs[0]
	if r.URL.Path != stubWFSPath || r.URL.Query().Get(dhm.APIKeyParam) != dhmTestAPIKey {
		t.Fatalf("request %s", r.URL.Path)
	}
	if strings.Contains(r.URL.RawQuery, dhmTestToken) || r.Header.Get(dhm.TokenHeader) != "" {
		t.Fatal("the Dataforsyningen token went to Datafordeleren")
	}
}

// TestTerrainBuildings1065_DefaultIsTheDatafordelerWFS: production asks
// GeoDanmark Vektor's WFS, not the closed INSPIRE OGC API.
func TestTerrainBuildings1065_DefaultIsTheDatafordelerWFS(t *testing.T) {
	if terrainBuildingsBaseURL != buildings.DefaultBaseURL ||
		buildings.DefaultBaseURL != "https://wfs.datafordeler.dk/GEODKV/GEODKV_WFS/1.0.0/WFS" {
		t.Fatalf("base URL %q", terrainBuildingsBaseURL)
	}
}

// TestTerrainBuildings1065_RefusedKeyIsUnavailable: a refused key (401
// from Datafordeleren, 403 from the legacy host) or a failing WFS leaves
// the profile 200, unclassified, with DHM's credit only and the verdicts
// unchanged; neither the answer nor the log holds the key or upstream text.
func TestTerrainBuildings1065_RefusedKeyIsUnavailable(t *testing.T) {
	for _, status := range []int{401, 403, 500} {
		t.Run(fmt.Sprint(status), func(t *testing.T) {
			ogc := newStubOGC(t, dokk1Footprint)
			ogc.answer = func([4]float64) (int, []byte, bool) {
				return status, []byte("secret " + dhmTestAPIKey), true
			}
			env := newBuildingsEnv(t, dokk1Ground, dokk1Surface, ogc, dhm.ProfileConfig{})
			w := env.get(pathQuery(dokk1A, dokk1B))
			if w.Code != http.StatusOK {
				t.Fatalf("status %d", w.Code)
			}
			resp := decodeProfile(t, w)
			wantClassification(t, resp, "unavailable", false)
			if resp.Attribution != dhm.AttributionDerived {
				t.Fatalf("attribution %q", resp.Attribution)
			}
			sameVerdictAsOff(t, resp, "dokk1/0")
			want := fmt.Sprintf("[dhm] upstream terrain profile buildings failed (status %d)", status)
			logs := env.logs.String()
			if !strings.Contains(logs, want) {
				t.Fatalf("log %q, want %q", logs, want)
			}
			for what, s := range map[string]string{"answer": w.Body.String(), "log": logs} {
				if strings.Contains(s, dhmTestAPIKey) || strings.Contains(s, "secret") {
					t.Fatalf("%s holds the key or upstream text", what)
				}
			}
		})
	}
}

// TestTerrainBuildings1065_SameProfileForEquivalentAnswers: the WFS's
// GeoServer answer (3D positions, GeoDanmark properties, totalFeatures and
// crs) and the closed OGC API's answer (2D, INSPIRE properties) for the
// same buildings give byte-identical profiles: the move changes the
// source, not the classification.
func TestTerrainBuildings1065_SameProfileForEquivalentAnswers(t *testing.T) {
	for _, c := range []struct {
		name         string
		ground, surf func(e, n float64) float32
		a, b         string
		footprints   [][][2]float64
	}{
		{"dokk1", dokk1Ground, dokk1Surface, dokk1A, dokk1B, [][][2]float64{dokk1Footprint}},
		{"forest", forestGround, forestSurface, forestA, forestB, nil},
	} {
		t.Run(c.name, func(t *testing.T) {
			wfs := newStubOGC(t, c.footprints...)
			ogcAPI := newStubOGC(t, c.footprints...)
			ogcAPI.answer = func(line [4]float64) (int, []byte, bool) {
				var fs []string
				for i, ring := range c.footprints {
					if ringNearLine(ring, line, buildings.DefaultRadiusM) {
						fs = append(fs, stubFeature2D(i, ring))
					}
				}
				return 200, []byte(fmt.Sprintf(`{"type":"FeatureCollection","features":[%s],"numberMatched":%d,"numberReturned":%d}`,
					strings.Join(fs, ","), len(fs), len(fs))), true
			}
			got := newBuildingsEnv(t, c.ground, c.surf, wfs, dhm.ProfileConfig{}).get(pathQuery(c.a, c.b))
			want := newBuildingsEnv(t, c.ground, c.surf, ogcAPI, dhm.ProfileConfig{}).get(pathQuery(c.a, c.b))
			if got.Code != 200 || want.Code != 200 {
				t.Fatalf("status %d / %d", got.Code, want.Code)
			}
			if got.Body.String() != want.Body.String() {
				t.Fatalf("profiles differ\nWFS: %s\nOGC: %s", got.Body.String(), want.Body.String())
			}
			if wfs.calls.Load() == 0 {
				t.Fatal("the WFS stub was never asked")
			}
		})
	}
}

// TestTerrainBuildings1065_ClientConfigNeverHoldsTheKey: with the
// classification on, /api/config/client carries the footprints' credit
// and never the Datafordeleren key (or the Dataforsyningen token).
func TestTerrainBuildings1065_ClientConfigNeverHoldsTheKey(t *testing.T) {
	srv, router := setupTestServer(t)
	srv.cfg.DHM = DHMConfig{Enabled: true, Token: dhmTestToken, DatafordelerAPIKey: dhmTestAPIKey}
	srv.dhm = newTestDHMProxy(t, wcsUpstream(t, tiffAnswer), &dhmLogSink{}, nil)
	pc := dhm.ProfileConfig{Enabled: true, Buildings: dhm.BuildingsConfig{Enabled: true}}
	srv.terrain = newTerrainProfiler(pc, nil, terrainProfilerDeps{
		src: newFakeElevation(t, flatElev(10)), logf: (&dhmLogSink{}).logf,
		buildings: newStubOGC(t).source(terrainSettings{maxInFlight: 1}),
	})
	w := httptest.NewRecorder()
	router.ServeHTTP(w, httptest.NewRequest("GET", "/api/config/client", nil))
	body := w.Body.String()
	if w.Code != 200 || !strings.Contains(body, buildings.DatasetURL) {
		t.Fatalf("status %d, no buildings credit", w.Code)
	}
	if strings.Contains(body, dhmTestAPIKey) || strings.Contains(body, dhmTestToken) {
		t.Fatal("/api/config/client holds a server key")
	}
}
