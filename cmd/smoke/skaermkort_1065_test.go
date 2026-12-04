package main

import (
	"context"
	"encoding/json"
	"fmt"
	"math"
	"net/http"
	"net/url"
	"os"
	"strings"
	"testing"
	"time"
)

// #1065 (#1081 review F2) — the Skærmkort WMS probe. Its URL is the one the
// browser builds (public/map-tile-providers.js + Leaflet's WMS layer), from
// the browser key map.tiles.providers.datafordeler.apiKey.

const clientKeyConfigKey = "map.tiles.providers.datafordeler.apiKey"

// clientKey is a dummy browser key, distinct from testAPIKey (the server's).
const clientKey = "SENTINEL-client/key+1065"

func clientKeyConfig(t *testing.T) string {
	return writeConfig(t, `{"map":{"datafordeler":{"apiKey":"`+testAPIKey+`"},"tiles":{"providers":{"datafordeler":{"enabled":true,"apiKey":" `+clientKey+` "}}}}}`)
}

type skaermkortFixture struct {
	APIKey string `json:"apiKey"`
	Cases  []struct {
		Layer string `json:"layer"`
		Z     int    `json:"z"`
		X     int    `json:"x"`
		Y     int    `json:"y"`
		URL   string `json:"url"`
	} `json:"cases"`
}

func loadSkaermkortFixture(t *testing.T) skaermkortFixture {
	t.Helper()
	data, err := os.ReadFile("../../test-fixtures/skaermkort-wms-url-1065.json")
	if err != nil {
		t.Fatal(err)
	}
	var fx skaermkortFixture
	if err := json.Unmarshal(data, &fx); err != nil {
		t.Fatal(err)
	}
	if len(fx.Cases) < 4 {
		t.Fatalf("fixture has %d cases", len(fx.Cases))
	}
	return fx
}

// sameGetMap is whether two GetMap URLs are the same request: every byte up
// to the box equal, and each box edge equal within bboxToleranceM. Leaflet
// computes the box through a latitude/longitude round trip, which leaves
// float noise in the last digits (-20037508.34278071 for -20037508.342789244);
// the Go builder is exact, and a WMS does not see 0.1 mm (Leaflet clamps the latitude at 85.0511287798, 9e-6 m off the exact edge).
func sameGetMap(a, b string) bool {
	ap, ab, aok := strings.Cut(a, "&bbox=")
	bp, bb, bok := strings.Cut(b, "&bbox=")
	if !aok || !bok || ap != bp {
		return false
	}
	ae, be := strings.Split(ab, ","), strings.Split(bb, ",")
	if len(ae) != 4 || len(be) != 4 {
		return false
	}
	for i := range ae {
		var x, y float64
		if _, err := fmt.Sscan(ae[i], &x); err != nil {
			return false
		}
		if _, err := fmt.Sscan(be[i], &y); err != nil || math.Abs(x-y) > bboxToleranceM {
			return false
		}
	}
	return true
}

const bboxToleranceM = 1e-4

// The Go builder returns the browser's request, what the browser requested for the
// same key, layer and tile. The same fixture is asserted against the real
// Leaflet layer in test-issue-1065-skaermkort-url-e2e.js, so the two
// builders cannot drift apart.
func TestSkaermkort1065_BuilderMatchesTheBrowserFixture(t *testing.T) {
	fx := loadSkaermkortFixture(t)
	layers := map[string]bool{}
	for _, c := range fx.Cases {
		layers[c.Layer] = true
		got := skaermkortURL(fx.APIKey, c.Layer, c.Z, c.X, c.Y)
		if !sameGetMap(got, c.URL) {
			t.Errorf("%s %d/%d/%d\n got %s\nwant %s", c.Layer, c.Z, c.X, c.Y, got, c.URL)
		}
	}
	for _, l := range []string{"dtk_skaermkort", "dtk_skaermkort_graa", "dtk_skaermkort_daempet"} {
		if !layers[l] {
			t.Errorf("fixture has no %s case", l)
		}
	}
}

// With the client key the probe sends one GetMap for the tile over
// Copenhagen, with the browser's parameters and the key once, and passes on
// a 512 px PNG. The key is printed nowhere, not even redacted in a URL.
func TestSkaermkort1065_ProbeSendsTheBrowserRequestAndNeverPrintsTheKey(t *testing.T) {
	f := newFake(t)
	code, out := runSmoke(t, f, "-config", clientKeyConfig(t))
	if code != 0 {
		t.Fatalf("exit %d\n%s", code, out)
	}
	l := resultLine(t, out, "skaermkort-wms")
	if !strings.HasPrefix(l, "PASS") || !strings.Contains(l, "png 512x512") {
		t.Fatalf("%q", l)
	}
	for _, k := range []string{clientKey, url.QueryEscape(clientKey), url.PathEscape(clientKey), testAPIKey} {
		if strings.Contains(out, k) {
			t.Fatalf("key printed:\n%s", out)
		}
	}
	var n int
	for _, s := range f.requests() {
		if s.host != "wms.datafordeler.dk" || s.path != "/Dkskaermkort/topo_skaermkort/1.0.0/wms" {
			continue
		}
		n++
		z, x, y := siteTileAt(skaermkortZoom).Z, siteTileAt(skaermkortZoom).X, siteTileAt(skaermkortZoom).Y
		want := skaermkortURL(clientKey, "dtk_skaermkort", z, x, y)
		if got := "https://" + s.host + s.path + "?" + s.rawQuery; got != want {
			t.Errorf("request\n got %s\nwant %s", got, want)
		}
		q, _ := url.ParseQuery(s.rawQuery)
		if len(q["apikey"]) != 1 || q.Get("apikey") != clientKey || q.Get("width") != "512" || q.Get("crs") != "EPSG:3857" || q.Get("version") != "1.3.0" {
			t.Errorf("query %s", s.rawQuery)
		}
		if len(s.header.Values("Token")) != 0 {
			t.Errorf("a token header was sent")
		}
	}
	if n != 1 {
		t.Fatalf("%d requests to the Skærmkort WMS, want 1", n)
	}
}

// The tile is over Denmark: its EPSG:3857 box contains the site.
func TestSkaermkort1065_TileIsOverDenmark(t *testing.T) {
	k := siteTileAt(skaermkortZoom)
	u, err := url.Parse(skaermkortURL("k", "dtk_skaermkort", k.Z, k.X, k.Y))
	if err != nil {
		t.Fatal(err)
	}
	var b [4]float64
	parts := strings.Split(u.Query().Get("bbox"), ",")
	if len(parts) != 4 {
		t.Fatalf("bbox %q", u.Query().Get("bbox"))
	}
	for i, p := range parts {
		if _, err := fmt.Sscan(p, &b[i]); err != nil {
			t.Fatal(err)
		}
	}
	// Copenhagen City Hall Square in EPSG:3857 metres, (1399097, 7494205).
	if !(b[0] < 1399097 && 1399097 < b[2] && b[1] < 7494205 && 7494205 < b[3]) {
		t.Fatalf("bbox %v does not hold Copenhagen", b)
	}
}

// Without a client key the probe is SKIP, naming the key, and nothing goes
// to the Skærmkort WMS; the server's map.datafordeler.apiKey and the
// Dataforsyningen token are not used in its place.
func TestSkaermkort1065_NoClientKeySkips(t *testing.T) {
	for name, cfg := range map[string]string{
		"server key only":  `{"map":{"datafordeler":{"apiKey":"` + testAPIKey + `"},"dhm":{"token":"` + testToken + `"}}}`,
		"blank client key": `{"map":{"tiles":{"providers":{"datafordeler":{"apiKey":"   "}}}}}`,
		"no map.tiles":     `{"map":{}}`,
		"odd tiles type":   `{"map":{"tiles":"x"}}`,
	} {
		f := newFake(t)
		code, out := runSmoke(t, f, "-config", writeConfig(t, cfg))
		if code != 0 {
			t.Fatalf("%s: exit %d\n%s", name, code, out)
		}
		l := resultLine(t, out, "skaermkort-wms")
		if !strings.HasPrefix(l, "SKIP") || !strings.Contains(l, clientKeyConfigKey) || strings.Contains(l, "FAIL") {
			t.Fatalf("%s: %q", name, l)
		}
		for _, s := range f.requests() {
			if strings.Contains(s.path, "Dkskaermkort") {
				t.Fatalf("%s: the Skærmkort WMS was requested", name)
			}
		}
	}
	// No config at all: SKIP too.
	f := newFake(t)
	if code, out := runSmoke(t, f); code != 0 || !strings.HasPrefix(resultLine(t, out, "skaermkort-wms"), "SKIP") {
		t.Fatalf("exit %d\n%s", code, out)
	}
}

// A refused key fails the run like the other Datafordeleren probes, with the
// hint naming the config key, and prints no key.
func TestSkaermkort1065_RefusedKeyFails(t *testing.T) {
	f := newFake(t)
	f.override = func(w http.ResponseWriter, r *http.Request) bool {
		if r.Host == "wms.datafordeler.dk" && strings.Contains(r.URL.Path, "Dkskaermkort") {
			w.WriteHeader(http.StatusForbidden)
			return true
		}
		return false
	}
	code, out := runSmoke(t, f, "-config", clientKeyConfig(t))
	l := resultLine(t, out, "skaermkort-wms")
	if code != 1 || !strings.HasPrefix(l, "REFUSED") || !strings.Contains(l, clientKeyConfigKey) || strings.Contains(out, clientKey) {
		t.Fatalf("exit %d: %q", code, l)
	}
}

// The result's own URL, before the output redactor, holds no key: the
// redactor is the second line of defence, not the first.
func TestSkaermkort1065_ResultURLHoldsNoKey(t *testing.T) {
	var p probe
	for _, c := range buildProbes(defaultSettings()) {
		if c.name == "skaermkort-wms" {
			p = c
		}
	}
	f := newFake(t)
	toks := tokens{keyClientSkaermkort: clientKey}
	res := execute(context.Background(), newHTTPClient(f.transport(), time.Second), p, toks)
	if res.verdict != pass {
		t.Fatalf("%v: %s", res.verdict, res.err)
	}
	for _, k := range []string{clientKey, url.QueryEscape(clientKey), encodeURIComponent(clientKey)} {
		if strings.Contains(res.url, k) || strings.Contains(res.String(), k) {
			t.Fatalf("the result holds the key: %s", res.url)
		}
	}
}
