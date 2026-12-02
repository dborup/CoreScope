package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"testing"
)

// Issue #1065 M6: the Skærmkort base maps moved to Datafordeleren's WMS,
// and the browser fetches them with a key of its own (owner decision Q2,
// option a): map.tiles.providers.datafordeler.apiKey, from a separate
// IT-system. It is client-visible on purpose, but only while the browser
// would use it, and never when it is the server's map.datafordeler.apiKey.
// Natur- og Friluftskort stays on map.tiles.providers.dataforsyningen.

const skaermkortTestKey = "skaermkort-1065-client-visible"

// datafordelerOn is the provider block an operator sets for Skærmkort.
const datafordelerOn = `"datafordeler": {"enabled": true, "apiKey": "` + skaermkortTestKey + `"}`

// The client key reaches /api/config/client only while the gate the
// browser reads is on: exact-case keys, enabled the JSON true and a
// non-blank string apiKey.
func TestSkaermkortClientKeyGate1065(t *testing.T) {
	block := func(p string) string { return `"tiles": {"providers": {` + p + `}}` }
	cases := []struct {
		name     string
		mapJSON  string
		topLevel string
		want     bool
	}{
		{"on", block(datafordelerOn), "", true},
		{"on, next to the Dataforsyningen block", block(datafordelerOn + `, "dataforsyningen": {"enabled": true, "token": "` + baseMapTestToken + `"}`), "", true},
		{"enabled false", block(`"datafordeler": {"enabled": false, "apiKey": "` + skaermkortTestKey + `"}`), "", false},
		{"enabled missing", block(`"datafordeler": {"apiKey": "` + skaermkortTestKey + `"}`), "", false},
		{"enabled is the string true", block(`"datafordeler": {"enabled": "true", "apiKey": "` + skaermkortTestKey + `"}`), "", false},
		{"apiKey is not a string", block(`"datafordeler": {"enabled": true, "apiKey": ["` + skaermkortTestKey + `"]}`), "", false},
		{"datafordeler.ApiKey case variant", block(`"datafordeler": {"enabled": true, "ApiKey": "` + skaermkortTestKey + `"}`), "", false},
		{"datafordeler.apikey case variant", block(`"datafordeler": {"enabled": true, "apikey": "` + skaermkortTestKey + `"}`), "", false},
		{"providers.Datafordeler case variant", block(`"Datafordeler": {"enabled": true, "apiKey": "` + skaermkortTestKey + `"}`), "", false},
		{"providers.datafordeler is not an object", block(`"datafordeler": "` + skaermkortTestKey + `"`), "", false},
		// The legacy top-level tiles block: what migrates into map.tiles
		// ships, the legacy block itself never carries the key.
		{"legacy top-level tiles block", "", `"tiles": {"providers": {` + datafordelerOn + `}}`, true},
		{"legacy top-level tiles block, gate off", "", `"tiles": {"providers": {"datafordeler": {"enabled": false, "apiKey": "` + skaermkortTestKey + `"}}}`, false},
		{"legacy tiles on, map.tiles.providers without it", block(`"esri": {"enabled": true}`), `"tiles": {"providers": {` + datafordelerOn + `}}`, false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			doc := `{"map": {` + tc.mapJSON + `}`
			if tc.topLevel != "" {
				doc += `, ` + tc.topLevel
			}
			body, _ := clientConfigFor(t, doc+`}`)
			if got := strings.Contains(body, skaermkortTestKey); got != tc.want {
				t.Fatalf("client key shipped = %v, want %v: %s", got, tc.want, body)
			}
			if tc.want && strings.Count(body, skaermkortTestKey) != 1 {
				t.Fatalf("client key shipped more than once (the legacy block keeps none): %s", body)
			}
		})
	}
}

// The browser reads exactly map.tiles.providers.datafordeler.{enabled,apiKey}.
func TestSkaermkortClientKeyWhereTheBrowserReadsIt1065(t *testing.T) {
	body, _ := clientConfigFor(t, `{"map": {"datafordeler": {"apiKey": "`+dhmTestAPIKey+`"}, "tiles": {"providers": {`+datafordelerOn+`}}}}`)
	var got struct {
		Map struct {
			Tiles struct {
				Providers struct {
					Datafordeler struct {
						Enabled *bool   `json:"enabled"`
						APIKey  *string `json:"apiKey"`
					} `json:"datafordeler"`
				} `json:"providers"`
			} `json:"tiles"`
		} `json:"map"`
	}
	if err := json.Unmarshal([]byte(body), &got); err != nil {
		t.Fatal(err)
	}
	d := got.Map.Tiles.Providers.Datafordeler
	if d.Enabled == nil || !*d.Enabled || d.APIKey == nil || *d.APIKey != skaermkortTestKey {
		t.Fatalf("map.tiles.providers.datafordeler not shipped as configured: %s", body)
	}
	if strings.Contains(body, dhmTestAPIKey) {
		t.Fatalf("the server key is in the client config: %s", body)
	}
}

// The leak guard: a client key that is (or holds) the server's
// map.datafordeler.apiKey is dropped wherever a client tile key can be
// configured -- map.tiles, the deprecated top-level tiles and
// mapDarkTileProvider -- with one log line per place, naming the place
// and the key to use instead, never the value. Skærmkort is then hidden.
func TestSkaermkortServerKeyRefusedEverywhere1065(t *testing.T) {
	server := `"datafordeler": {"apiKey": "` + dhmTestAPIKey + `"}`
	reused := `"datafordeler": {"enabled": true, "apiKey": "` + dhmTestAPIKey + `"}`
	cases := []struct {
		name, doc string
		places    []string // the config keys that must be logged, once each
	}{
		{"map.tiles",
			`{"map": {` + server + `, "tiles": {"providers": {` + reused + `}}}}`,
			[]string{"map.tiles.providers.datafordeler.apiKey"}},
		{"map.tiles, with whitespace around it",
			`{"map": {` + server + `, "tiles": {"providers": {"datafordeler": {"enabled": true, "apiKey": " ` + dhmTestAPIKey + `  "}}}}}`,
			[]string{"map.tiles.providers.datafordeler.apiKey"}},
		// The legacy block is shipped as itself and migrated into map.tiles.
		{"deprecated top-level tiles",
			`{"map": {` + server + `}, "tiles": {"providers": {` + reused + `}}}`,
			[]string{"tiles.providers.datafordeler.apiKey", "map.tiles.providers.datafordeler.apiKey"}},
		{"deprecated top-level tiles, not migrated",
			`{"map": {` + server + `, "tiles": {"providers": {"osm": {"enabled": false}}}}, "tiles": {"providers": {` + reused + `}}}`,
			[]string{"tiles.providers.datafordeler.apiKey"}},
		// mapDarkTileProvider is a style id or a tile URL; a URL can carry
		// the key, and it is shipped as itself and as map.tiles.darkDefault.
		{"mapDarkTileProvider",
			`{"map": {` + server + `}, "mapDarkTileProvider": "https://wms.datafordeler.dk/x?apikey=` + dhmTestAPIKey + `"}`,
			[]string{"mapDarkTileProvider", "map.tiles.darkDefault"}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_, logged := loadConfigLogged(t, tc.doc)
			body, cfg := clientConfigFor(t, tc.doc)
			if strings.Contains(body, dhmTestAPIKey) {
				t.Fatalf("the server key is in /api/config/client: %s", body)
			}
			if cfg.DHM.DatafordelerAPIKey != dhmTestAPIKey {
				t.Fatalf("the server keeps its key: got len %d", len(cfg.DHM.DatafordelerAPIKey))
			}
			if strings.Contains(body, `"apiKey"`) {
				t.Fatalf("a key is left in the client config, so Skærmkort stays on: %s", body)
			}
			if strings.Contains(logged, dhmTestAPIKey) {
				t.Fatalf("the log prints the key:\n%s", logged)
			}
			var lines []string
			for _, l := range strings.Split(logged, "\n") {
				if strings.Contains(l, "holds the map.datafordeler.apiKey value") {
					lines = append(lines, l)
				}
			}
			if len(lines) != len(tc.places) {
				t.Fatalf("%d leak-guard lines, want %d (%q):\n%s", len(lines), len(tc.places), tc.places, logged)
			}
			for _, p := range tc.places {
				n := 0
				for _, l := range lines {
					if strings.Contains(l, "config "+p+" holds") {
						n++
					}
				}
				if n != 1 {
					t.Errorf("%s logged %d times:\n%s", p, n, logged)
				}
			}
			// The hint follows the place (M6 review F4): only a key found in
			// the Skærmkort block says where the browser key goes.
			for _, l := range lines {
				inBlock := strings.Contains(l, "config map.tiles.providers.datafordeler.") || strings.Contains(l, "config tiles.providers.datafordeler.")
				if hinted := strings.Contains(l, "map.tiles.providers.datafordeler.apiKey, from a separate IT-system"); hinted != inBlock {
					t.Errorf("Skærmkort hint = %v, want %v: %s", hinted, inBlock, l)
				}
			}
		})
	}
	// A different client key is shipped, and no leak line is written.
	doc := `{"map": {` + server + `, "tiles": {"providers": {` + datafordelerOn + `}}}}`
	_, logged := loadConfigLogged(t, doc)
	body, _ := clientConfigFor(t, doc)
	if !strings.Contains(body, `"datafordeler":{"apiKey":"`+skaermkortTestKey+`","enabled":true}`) || strings.Contains(logged, "map.datafordeler.apiKey value") {
		t.Fatalf("a separate client key must ship untouched, without a log line:\n%s\n%s", body, logged)
	}
}

// Natur- og Friluftskort keeps its own block, gate and token: the
// Datafordeleren key neither switches it on nor off, and each gate drops
// only its own key.
func TestNaturUntouchedBySkaermkortKey1065(t *testing.T) {
	dfs := `"dataforsyningen": {"enabled": true, "token": "` + baseMapTestToken + `"}`
	body, _ := clientConfigFor(t, `{"map": {"tiles": {"providers": {`+dfs+`, `+datafordelerOn+`}}}}`)
	if !strings.Contains(body, `"dataforsyningen":{"enabled":true,"token":"`+baseMapTestToken+`"}`) {
		t.Fatalf("the Dataforsyningen block is not shipped as configured: %s", body)
	}
	// Dataforsyningen off: its token goes, the Datafordeleren key stays.
	body, _ = clientConfigFor(t, `{"map": {"tiles": {"providers": {"dataforsyningen": {"enabled": false, "token": "`+baseMapTestToken+`"}, `+datafordelerOn+`}}}}`)
	if strings.Contains(body, baseMapTestToken) || !strings.Contains(body, skaermkortTestKey) {
		t.Fatalf("dataforsyningen off must drop only its token: %s", body)
	}
	// Datafordeleren off: its key goes, the Dataforsyningen token stays.
	body, _ = clientConfigFor(t, `{"map": {"tiles": {"providers": {`+dfs+`, "datafordeler": {"enabled": false, "apiKey": "`+skaermkortTestKey+`"}}}}}`)
	if !strings.Contains(body, baseMapTestToken) || strings.Contains(body, skaermkortTestKey) {
		t.Fatalf("datafordeler off must drop only its key: %s", body)
	}
}

// A default naming a Skærmkort style is reported unless the Datafordeleren
// gate is on; the Dataforsyningen token no longer switches Skærmkort on.
func TestWarnSkaermkortDefaults1065(t *testing.T) {
	cases := []struct {
		name string
		cfg  string
		keys []string
	}{
		{"no provider block",
			`{"map":{"tiles":{"lightDefault":"dataforsyningen-skaermkort"}}}`, []string{"lightDefault"}},
		{"only the Dataforsyningen token",
			`{"map":{"tiles":{"darkDefault":"dataforsyningen-skaermkort-graa-dark","providers":{"dataforsyningen":{"enabled":true,"token":"t"}}}}}`, []string{"darkDefault"}},
		{"enabled without a key",
			`{"map":{"tiles":{"lightDefault":"dataforsyningen-skaermkort-graa","providers":{"datafordeler":{"enabled":true}}}}}`, []string{"lightDefault"}},
		{"a blank key",
			`{"map":{"tiles":{"lightDefault":"dataforsyningen-skaermkort-daempet","providers":{"datafordeler":{"enabled":true,"apiKey":"  "}}}}}`, []string{"lightDefault"}},
		{"a key under token",
			`{"map":{"tiles":{"lightDefault":"dataforsyningen-skaermkort","providers":{"datafordeler":{"enabled":true,"token":"k"}}}}}`, []string{"lightDefault"}},
		{"legacy mapDarkTileProvider",
			`{"mapDarkTileProvider":"dataforsyningen-skaermkort-graa-dark"}`, []string{"darkDefault"}},
		{"on",
			`{"map":{"tiles":{"darkDefault":"dataforsyningen-skaermkort-graa-dark","lightDefault":"dataforsyningen-skaermkort","providers":{"datafordeler":{"enabled":true,"apiKey":"k"}}}}}`, nil},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := esriTileWarnings(t, tc.cfg)
			if len(got) != len(tc.keys) {
				t.Fatalf("got %d warnings, want %d: %q", len(got), len(tc.keys), got)
			}
			for i, k := range tc.keys {
				if !strings.HasPrefix(got[i], "[config] map.tiles."+k+" is ") {
					t.Errorf("warning %d = %q, want it about map.tiles.%s", i, got[i], k)
				}
				for _, s := range []string{"map.tiles.providers.datafordeler.enabled", "map.tiles.providers.datafordeler.apiKey", "#1065"} {
					if !strings.Contains(got[i], s) {
						t.Errorf("warning %d does not name %s: %q", i, s, got[i])
					}
				}
				if strings.Contains(got[i], "dataforsyningen.token") {
					t.Errorf("warning %d names the Dataforsyningen token: %q", i, got[i])
				}
			}
		})
	}
	// Natur's default is still judged by the Dataforsyningen gate.
	got := esriTileWarnings(t, `{"map":{"tiles":{"lightDefault":"`+naturFriluftStyle+`","providers":{`+datafordelerOn+`}}}}`)
	if len(got) != 1 || !strings.Contains(got[0], "map.tiles.providers.dataforsyningen.token") {
		t.Fatalf("Natur with only the Datafordeleren key: want the Dataforsyningen warning, got %q", got)
	}
}

// Every style map-tile-providers.js registers under provider
// 'datafordeler' is covered by the server's datafordeler gate, and no
// other provider's.
func TestDatafordelerStylesMatchServerGate1065(t *testing.T) {
	src, err := os.ReadFile(filepath.Join("..", "..", "public", "map-tile-providers.js"))
	if err != nil {
		t.Fatal(err)
	}
	var ids []string
	for _, m := range regexp.MustCompile(`'([a-z0-9-]+)':\s*\{\s*provider:\s*'datafordeler'`).FindAllStringSubmatch(string(src), -1) {
		ids = append(ids, m[1])
	}
	sort.Strings(ids)
	want := []string{"dataforsyningen-skaermkort", "dataforsyningen-skaermkort-daempet", "dataforsyningen-skaermkort-graa", "dataforsyningen-skaermkort-graa-dark"}
	if strings.Join(ids, ",") != strings.Join(want, ",") {
		t.Fatalf("datafordeler styles = %q, want %q", ids, want)
	}
	for _, id := range ids {
		var gates []string
		for _, g := range gatedTileProviders {
			if strings.HasPrefix(id, g.prefix) {
				gates = append(gates, g.key)
			}
		}
		if len(gates) != 1 || gates[0] != "datafordeler" {
			t.Errorf("%s is judged by %q, want only datafordeler", id, gates)
		}
	}
}

// The shipped example keeps the provider off with an empty key, and says
// the key is sent to browsers and must not be the server key.
func TestDatafordelerExampleConfigIsOff1065(t *testing.T) {
	data, err := os.ReadFile(filepath.Join("..", "..", "config.example.json"))
	if err != nil {
		t.Fatal(err)
	}
	var ex struct {
		Map struct {
			Tiles struct {
				Providers struct {
					Comment      string `json:"_comment_datafordeler"`
					Datafordeler *struct {
						Enabled *bool   `json:"enabled"`
						APIKey  *string `json:"apiKey"`
					} `json:"datafordeler"`
				} `json:"providers"`
			} `json:"tiles"`
		} `json:"map"`
	}
	if err := json.Unmarshal(data, &ex); err != nil {
		t.Fatal(err)
	}
	d := ex.Map.Tiles.Providers.Datafordeler
	if d == nil || d.Enabled == nil || *d.Enabled || d.APIKey == nil || *d.APIKey != "" {
		t.Fatalf("config.example.json must ship map.tiles.providers.datafordeler as {enabled: false, apiKey: \"\"}, got %+v", d)
	}
	for _, s := range []string{"sent to the browser", "map.datafordeler.apiKey", "IT-system", "dataforsyningen-skaermkort", "wms.datafordeler.dk"} {
		if !strings.Contains(ex.Map.Tiles.Providers.Comment, s) {
			t.Errorf("_comment_datafordeler does not say %q", s)
		}
	}
}
