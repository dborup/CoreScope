package main

import (
	"bytes"
	"encoding/json"
	"image"
	"image/color"
	"image/png"
	"net/http"
	"net/http/httptest"
	"net/url"
	"reflect"
	"strings"
	"testing"

	"github.com/meshcore-analyzer/dhm"
)

// #1124 M1 — elevation-raw through the DHM tile proxy: the elevation id's
// raster as raw heights, with the same gate, budget and coalescing and its
// own cache key. A fake WCS only.

// rawTile is overlayTile for elevation-raw with its encoding id.
func rawTile(z, dx int) url.Values {
	q := overlayTile("elevation-raw", z, dx)
	q.Set("styles", dhm.ElevationRawStyle)
	return q
}

// rawCentre decodes a served raw tile's centre pixel.
func rawCentre(t *testing.T, body []byte) (int16, bool) {
	t.Helper()
	img, err := png.Decode(bytes.NewReader(body))
	if err != nil || img.Bounds() != image.Rect(0, 0, 256, 256) {
		t.Fatalf("not a 256x256 PNG (%v)", err)
	}
	c := color.NRGBAModel.Convert(img.At(128, 128)).(color.NRGBA)
	return dhm.DecodeElevationRaw(c.R, c.G, c.B, c.A)
}

func TestDHM1124_ServesRawHeights(t *testing.T) {
	up := newWCSUpstream(t, 42.37, nil)
	logs := &dhmLogSink{}
	p := newElevationProxy(t, up, logs, nil)
	w := doTile(p, rawTile(13, 0))
	if w.Code != 200 || w.Header().Get("Content-Type") != "image/png" || w.Header().Get("X-CoreScope-Tile") != "miss" ||
		w.Header().Get("Cache-Control") != ccTile {
		t.Fatalf("status %d headers %v", w.Code, w.Header())
	}
	if dm, ok := rawCentre(t, w.Body.Bytes()); !ok || dm != 423 {
		t.Fatalf("centre %d dm %v, want 423 (42.37 m rounded down)", dm, ok)
	}
	if up.hits.Load() != 1 || up.queries[0].Get("coverage") != dhm.TerrainCoverage || up.queries[0].Get("width") != "128" {
		t.Fatalf("%d upstream calls %v", up.hits.Load(), up.queries)
	}
	// The WCS path's credential is the Datafordeler API key: it went
	// upstream, so its absence below is not vacuous.
	if up.queries[0].Get(dhm.APIKeyParam) != dhmTestAPIKey {
		t.Fatal("the WCS request did not carry the API key")
	}
	assertNoDHMCredentials(t, "raw", w, logs)
	if logs.String() != "" {
		t.Errorf("log %q", logs.String())
	}
}

// Its own cache key: the same tile as elevation and as elevation-raw is
// two entries, never one served as the other, in either order.
func TestDHM1124_CacheKeySeparateFromElevation(t *testing.T) {
	for _, first := range []string{"elevation", "elevation-raw"} {
		t.Run(first+" first", func(t *testing.T) {
			up := newWCSUpstream(t, 100, nil)
			p := newElevationProxy(t, up, &dhmLogSink{}, nil)
			col := overlayTile("elevation", 12, 0)
			col.Set("styles", dhm.ElevationStyle)
			order := []url.Values{col, rawTile(12, 0)}
			if first == "elevation-raw" {
				order[0], order[1] = order[1], order[0]
			}
			a, b := doTile(p, order[0]), doTile(p, order[1])
			if a.Header().Get("X-CoreScope-Tile") != "miss" || b.Header().Get("X-CoreScope-Tile") != "miss" {
				t.Fatalf("states %s, %s: want two misses", a.Header().Get("X-CoreScope-Tile"), b.Header().Get("X-CoreScope-Tile"))
			}
			if bytes.Equal(a.Body.Bytes(), b.Body.Bytes()) {
				t.Fatal("the two ids served the same bytes")
			}
			k := dhm.TileKey{Z: 12, X: mustX(12), Y: mustY(12)}
			ce, ok1 := p.cache.Get(dhmCacheKey{Product: dhmProductElevation, Tile: k}, p.now())
			cr, ok2 := p.cache.Get(dhmCacheKey{Product: dhmProductElevationRaw, Tile: k}, p.now())
			if !ok1 || !ok2 || bytes.Equal(ce, cr) {
				t.Fatalf("cached elevation %v, raw %v", ok1, ok2)
			}
			if _, ok := rawCentre(t, cr); !ok {
				t.Error("the raw entry is not a raw tile")
			}
			// Hits serve each its own bytes.
			for _, q := range order {
				w := doTile(p, q)
				want := ce
				if q.Get("layers") == "elevation-raw" {
					want = cr
				}
				if w.Header().Get("X-CoreScope-Tile") != "hit" || !bytes.Equal(w.Body.Bytes(), want) {
					t.Errorf("%s: %s, or another product's bytes", q.Get("layers"), w.Header().Get("X-CoreScope-Tile"))
				}
			}
		})
	}
	if overlayProduct(mustOverlay(t, "elevation-raw")) == overlayProduct(mustOverlay(t, "elevation")) {
		t.Error("one product for both ids")
	}
}

func mustOverlay(t *testing.T, id string) dhm.Overlay {
	t.Helper()
	o, ok := dhm.LookupOverlay(id)
	if !ok {
		t.Fatalf("%s: no overlay", id)
	}
	return o
}

// z9-13 only, and styles must be exactly the encoding id; all refused
// before upstream.
func TestDHM1124_ZoomRangeAndStyle(t *testing.T) {
	up := newWCSUpstream(t, 30, nil)
	p := newElevationProxy(t, up, &dhmLogSink{}, nil)
	for z := 7; z <= 19; z++ {
		w := doTile(p, rawTile(z, 0))
		if want := z >= 9 && z <= 13; (w.Code == 200) != want {
			t.Errorf("z%d: status %d", z, w.Code)
		}
	}
	for _, s := range []string{"", dhm.ElevationStyle, "dm16-v2", strings.ToUpper(dhm.ElevationRawStyle)} {
		q := rawTile(11, 1)
		q.Set("styles", s)
		if w := doTile(p, q); w.Code != http.StatusBadRequest {
			t.Errorf("styles=%q: status %d", s, w.Code)
		}
	}
	if up.hits.Load() != 5 {
		t.Errorf("%d upstream calls, want one per zoom 9..13", up.hits.Load())
	}
}

// A failure is logged by its own label.
func TestDHM1124_FailureIsLoggedAsRaw(t *testing.T) {
	up := newFakeUpstream(t, func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(500) })
	logs := &dhmLogSink{}
	p := newElevationProxy(t, up, logs, nil)
	w := doTile(p, rawTile(10, 0))
	assertTile(t, "raw 500", w, dhmTransparentPNG, "unavailable", ccNoStore)
	if !strings.Contains(logs.String(), "[dhm] upstream raw elevation tile failed (status 500)") {
		t.Errorf("log %q", logs.String())
	}
	if up.hits.Load() != 1 || up.queries[0].Get(dhm.APIKeyParam) != dhmTestAPIKey {
		t.Fatalf("%d upstream calls, or no API key on the WCS request", up.hits.Load())
	}
	assertNoDHMCredentials(t, "raw 500", w, logs)
}

// assertNoDHMCredentials: neither the Dataforsyningen token nor the
// Datafordeler API key (the WCS path's credential) is in the response
// body, its headers or the log.
func assertNoDHMCredentials(t *testing.T, where string, w *httptest.ResponseRecorder, logs *dhmLogSink) {
	t.Helper()
	assertNoToken(t, where, w, logs)
	assertNoAPIKey(t, where, w, logs)
}

// /api/config/client offers elevation-raw after elevation: the same zoom
// range and dataset, the derived credit and its encoding id; no legend.
func TestDHM1124_ClientConfigOffersRaw(t *testing.T) {
	var got *DHMOverlayClientConfig
	for _, e := range dhmClientConfig().Overlays {
		e := e
		if e.ID == "elevation-raw" {
			got = &e
		}
	}
	if got == nil {
		t.Fatal("elevation-raw is not offered")
	}
	want := DHMOverlayClientConfig{ID: "elevation-raw", MinZoom: 9, MaxZoom: 13, DatasetName: "Danmarks Højdemodel",
		DatasetURL:  "https://datafordeler.dk/dataoversigt/danmarks-hoejdemodel-dhm/dhm-wcs/",
		Attribution: dhm.AttributionDerived, Style: "dm16-v1"}
	if !reflect.DeepEqual(*got, want) {
		t.Fatalf("entry %+v, want %+v", *got, want)
	}
	if !strings.HasSuffix(got.Attribution, "data bearbejdet") {
		t.Errorf("credit %q", got.Attribution)
	}
	raw, _ := json.Marshal(*got)
	if strings.Contains(string(raw), "legendM") {
		t.Errorf("raw entry has a legend: %s", raw)
	}
}
