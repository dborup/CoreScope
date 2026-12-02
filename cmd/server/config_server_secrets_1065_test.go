package main

import (
	"bytes"
	"io"
	"log"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
)

// Issue #1065, M6 review F1/F3/F4: the server's secrets, map.datafordeler.apiKey
// and the old map.dhm.token, must never reach /api/config/client. The leak
// guard used to walk only map.tiles, the legacy top-level tiles and
// mapDarkTileProvider, while the endpoint ships all of map and more.
// Every probe below uses dummy keys only.

// clientConfigOverHTTP loads doc with the log captured and serves
// /api/config/client from the real router over a real listener.
func clientConfigOverHTTP(t *testing.T, doc string) (body, logged string, cfg *Config) {
	t.Helper()
	dir := t.TempDir()
	writeConfigFile(t, dir, "config.json", doc)
	var buf bytes.Buffer
	log.SetOutput(&buf)
	defer log.SetOutput(os.Stderr)
	cfg, err := LoadConfig(dir)
	if err != nil {
		t.Fatal(err)
	}
	srv, router := setupTestServer(t)
	srv.cfg = cfg
	ts := httptest.NewServer(router)
	defer ts.Close()
	res, err := http.Get(ts.URL + "/api/config/client")
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	b, _ := io.ReadAll(res.Body)
	if res.StatusCode != 200 {
		t.Fatalf("/api/config/client: %d %s", res.StatusCode, b)
	}
	return string(b), buf.String(), cfg
}

// leakLines returns the leak-guard lines of logged for the secret at key.
func leakLines(logged, key string) []string {
	var out []string
	for _, l := range strings.Split(logged, "\n") {
		if strings.Contains(l, "holds the "+key+" value") {
			out = append(out, l)
		}
	}
	return out
}

const (
	srvKey   = `"datafordeler": {"apiKey": "` + dhmTestAPIKey + `"}`
	srvToken = `"dhm": {"enabled": true, "token": "` + dhmTestToken + `"}`
)

func TestServerSecretsNeverInClientConfig1065(t *testing.T) {
	K, T := dhmTestAPIKey, dhmTestToken
	cases := []struct {
		name   string
		doc    string
		secret string // the config key of the secret planted
		places []string
	}{
		// The reviewer's probes.
		{"map.foo.apiKey", `{"map": {` + srvKey + `, "foo": {"apiKey": "` + K + `"}}}`,
			"map.datafordeler.apiKey", []string{"map.foo.apiKey"}},
		{"map.Tiles url with apikey", `{"map": {` + srvKey + `, "Tiles": {"providers": {"x": {"url": "https://example.org/wms?apikey=` + K + `"}}}}}`,
			"map.datafordeler.apiKey", []string{"map.Tiles.providers.x.url"}},
		{"map.Tiles datafordeler token", `{"map": {` + srvKey + `, "Tiles": {"providers": {"datafordeler": {"token": "` + K + `"}}}}}`,
			"map.datafordeler.apiKey", []string{"map.Tiles.providers.datafordeler.token"}},
		{"the key as an object key", `{"map": {` + srvKey + `, "foo": {"` + K + `": "x"}}}`,
			"map.datafordeler.apiKey", []string{"map.foo.(a member name)"}},
		// Casing, padding, arrays and nesting.
		{"padded, in an array", `{"map": {` + srvKey + `, "FOO": {"Bar": ["ok", "  ` + K + `\t"]}}}`,
			"map.datafordeler.apiKey", []string{"map.FOO.Bar[1]"}},
		{"padded object key, deep", `{"map": {` + srvKey + `, "a": [{"b": {" ` + K + ` ": {"c": 1}}}]}}`,
			"map.datafordeler.apiKey", []string{"map.a[0].b.(a member name)"}},
		{"top level of map", `{"map": {` + srvKey + `, "attribution": "` + K + `"}}`,
			"map.datafordeler.apiKey", []string{"map.attribution"}},
		// The other free-form blocks /api/config/client ships verbatim.
		{"roles", `{"map": {` + srvKey + `}, "roles": {"labels": {"repeater": "` + K + `"}}}`,
			"map.datafordeler.apiKey", []string{"roles.labels.repeater"}},
		{"externalUrls", `{"map": {` + srvKey + `}, "externalUrls": {"wiki": "https://example.org/?k=` + K + `"}}`,
			"map.datafordeler.apiKey", []string{"externalUrls.wiki"}},
		{"limits", `{"map": {` + srvKey + `}, "limits": {"note": "` + K + `"}}`,
			"map.datafordeler.apiKey", []string{"limits.note"}},
		{"snrThresholds", `{"map": {` + srvKey + `}, "snrThresholds": {"` + K + `": 1}}`,
			"map.datafordeler.apiKey", []string{"snrThresholds.(a member name)"}},
		{"distThresholds", `{"map": {` + srvKey + `}, "distThresholds": {"x": ["` + K + `"]}}`,
			"map.datafordeler.apiKey", []string{"distThresholds.x[0]"}},
		// The typed fields that ship operator text as written.
		{"timestamps.customFormat", `{"map": {` + srvKey + `}, "timestamps": {"allowCustomFormat": true, "customFormat": "` + K + `"}}`,
			"map.datafordeler.apiKey", []string{"timestamps.customFormat"}},
		{"customizer.disabledTabs", `{"map": {` + srvKey + `}, "customizer": {"disabledTabs": ["traces", "` + K + `"]}}`,
			"map.datafordeler.apiKey", []string{"customizer.disabledTabs[1]"}},
		{"kiosk.tour", `{"map": {` + srvKey + `}, "kiosk": {"tour": ["` + K + `"]}}`,
			"map.datafordeler.apiKey", []string{"kiosk.tour[0]"}},
		{"nodes.recommendedAdverts source", `{"map": {` + srvKey + `}, "nodes": {"recommendedAdverts": {"enabled": true, "sourceName": "` + K + `", "sourceUrl": "https://example.org/?k=` + K + `"}}}`,
			"map.datafordeler.apiKey", []string{"nodes.recommendedAdverts.sourceName", "nodes.recommendedAdverts.sourceUrl"}},
		// The places guarded before, still guarded.
		{"legacy tiles, padded", `{"map": {` + srvKey + `}, "tiles": {"dark": " ` + K + ` "}}`,
			"map.datafordeler.apiKey", []string{"tiles.dark", "map.tiles.dark"}},
		{"mapDarkTileProvider", `{"map": {` + srvKey + `}, "mapDarkTileProvider": "https://x/?apikey=` + K + `"}`,
			"map.datafordeler.apiKey", []string{"mapDarkTileProvider", "map.tiles.darkDefault"}},
		// The old map.dhm.token is guarded the same way.
		{"dhm token, map.foo", `{"map": {` + srvToken + `, "foo": {"token": "` + T + `"}}}`,
			"map.dhm.token", []string{"map.foo.token"}},
		{"dhm token, externalUrls", `{"map": {` + srvToken + `}, "externalUrls": {"x": "https://example.org/?token=` + T + `"}}`,
			"map.dhm.token", []string{"externalUrls.x"}},
		{"dhm token as an object key", `{"map": {` + srvToken + `, "Foo": {"` + T + `": true}}}`,
			"map.dhm.token", []string{"map.Foo.(a member name)"}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			body, logged, cfg := clientConfigOverHTTP(t, tc.doc)
			for _, s := range []string{K, T} {
				if strings.Contains(body, s) {
					t.Fatalf("a server secret is in /api/config/client: %s", body)
				}
				if strings.Contains(logged, s) {
					t.Fatalf("the log prints a server secret:\n%s", logged)
				}
			}
			if cfg.DHM.DatafordelerAPIKey == "" && strings.Contains(tc.doc, srvKey) {
				t.Fatal("the server lost its own key")
			}
			lines := leakLines(logged, tc.secret)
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
		})
	}
}

// A secret used as a member name is dropped before the walk goes inside it,
// so a path logged for the other secret never spells it out.
func TestServerSecretPathNeverNamesTheOtherSecret1065(t *testing.T) {
	doc := `{"map": {` + srvKey + `, ` + srvToken + `, "x": {"` + dhmTestAPIKey + `": {"y": "` + dhmTestToken + `"}, "` + dhmTestToken + `": {"z": "` + dhmTestAPIKey + `"}}}}`
	body, logged, _ := clientConfigOverHTTP(t, doc)
	for _, s := range []string{dhmTestAPIKey, dhmTestToken} {
		if strings.Contains(body, s) || strings.Contains(logged, s) {
			t.Fatalf("a secret leaked:\n%s\n%s", body, logged)
		}
	}
	if !strings.Contains(body, `"x":{}`) {
		t.Fatalf("both members must go: %s", body)
	}
}

// Nothing is dropped, and nothing logged, while no value holds a secret:
// the guard keeps every operator value that does not.
func TestServerSecretGuardKeepsTheRest1065(t *testing.T) {
	doc := `{"map": {` + srvKey + `, ` + srvToken + `, "foo": {"apiKey": "other", "list": ["a", "b"], "n": 1},
		"tiles": {"lightDefault": "osm-standard", "providers": {` + datafordelerOn + `}}},
		"externalUrls": {"wiki": "https://example.org/"}, "customizer": {"disabledTabs": ["traces"]},
		"timestamps": {"allowCustomFormat": true, "customFormat": "YYYY"}}`
	body, logged, _ := clientConfigOverHTTP(t, doc)
	if strings.Contains(logged, " value and was removed") {
		t.Fatalf("a leak line without a leak:\n%s", logged)
	}
	for _, s := range []string{`"foo":{"apiKey":"other","list":["a","b"],"n":1}`, `"wiki":"https://example.org/"`, `"disabledTabs":["traces"]`, `"customFormat":"YYYY"`, skaermkortTestKey} {
		if !strings.Contains(body, s) {
			t.Errorf("%s not shipped: %s", s, body)
		}
	}
}

// A typed field reset by the guard falls back to its default, so the
// feature behind it keeps working.
func TestServerSecretTypedFieldsFallBack1065(t *testing.T) {
	_, _, cfg := clientConfigOverHTTP(t, `{"map": {`+srvKey+`}, "nodes": {"recommendedAdverts": {"enabled": true, "sourceName": "`+dhmTestAPIKey+`", "sourceUrl": "https://example.org/?k=`+dhmTestAPIKey+`"}},
		"kiosk": {"tour": ["a", "`+dhmTestAPIKey+`", "b"]}, "customizer": {"disabledTabs": ["`+dhmTestAPIKey+`", "traces"]}}`)
	ra := cfg.RecommendedAdverts
	if ra == nil || ra.SourceName != recAdvertsDefaultSource || ra.SourceURL != recAdvertsDefaultURL {
		t.Fatalf("recommendedAdverts source = %+v, want the defaults", ra)
	}
	if strings.Join(cfg.Kiosk.Tour, ",") != "a,b" {
		t.Fatalf("kiosk.tour = %q, want [a b]", cfg.Kiosk.Tour)
	}
	if strings.Join(cfg.Customizer.DisabledTabs, ",") != "traces" {
		t.Fatalf("customizer.disabledTabs = %q, want [traces]", cfg.Customizer.DisabledTabs)
	}
}

// F4: the hint is chosen by place. Only a value under the Skærmkort
// provider block is told about map.tiles.providers.datafordeler.apiKey,
// only one under the Natur block about map.tiles.providers.dataforsyningen
// .token, and any other place gets neither, whichever secret it holds.
func TestServerSecretHintByPlace1065(t *testing.T) {
	const (
		skHint    = "map.tiles.providers.datafordeler.apiKey, from a separate IT-system"
		naturHint = "map.tiles.providers.dataforsyningen.token"
	)
	cases := []struct {
		name, doc, place, secret, hint string
	}{
		{"server key in the Natur token", `{"map": {` + srvKey + `, "tiles": {"providers": {"dataforsyningen": {"enabled": true, "token": "` + dhmTestAPIKey + `"}}}}}`,
			"map.tiles.providers.dataforsyningen.token", "map.datafordeler.apiKey", naturHint},
		{"server key in darkDefault", `{"map": {` + srvKey + `, "tiles": {"darkDefault": "https://x/?apikey=` + dhmTestAPIKey + `"}}}`,
			"map.tiles.darkDefault", "map.datafordeler.apiKey", ""},
		{"server key in the Skærmkort key", `{"map": {` + srvKey + `, "tiles": {"providers": {"datafordeler": {"enabled": true, "apiKey": "` + dhmTestAPIKey + `"}}}}}`,
			"map.tiles.providers.datafordeler.apiKey", "map.datafordeler.apiKey", skHint},
		{"server key in a case-variant Skærmkort block", `{"map": {` + srvKey + `, "Tiles": {"Providers": {"DATAFORDELER": {"token": "` + dhmTestAPIKey + `"}}}}}`,
			"map.Tiles.Providers.DATAFORDELER.token", "map.datafordeler.apiKey", skHint},
		{"DHM token in the Skærmkort key", `{"map": {` + srvToken + `, "tiles": {"providers": {"datafordeler": {"enabled": true, "apiKey": "` + dhmTestToken + `"}}}}}`,
			"map.tiles.providers.datafordeler.apiKey", "map.dhm.token", skHint},
		{"DHM token in the Natur token", `{"map": {` + srvToken + `, "tiles": {"providers": {"dataforsyningen": {"enabled": true, "token": "` + dhmTestToken + `"}}}}}`,
			"map.tiles.providers.dataforsyningen.token", "map.dhm.token", naturHint},
		{"DHM token in map.foo", `{"map": {` + srvToken + `, "foo": "` + dhmTestToken + `"}}`,
			"map.foo", "map.dhm.token", ""},
		{"server key in a block only named like the Skærmkort one", `{"map": {` + srvKey + `, "tiles": {"providers": {"datafordeler-old": {"token": "` + dhmTestAPIKey + `"}}}}}`,
			"map.tiles.providers.datafordeler-old.token", "map.datafordeler.apiKey", ""},
		{"server key in the legacy Natur token", `{"map": {` + srvKey + `, "tiles": {}}, "tiles": {"providers": {"dataforsyningen": {"token": "` + dhmTestAPIKey + `"}}}}`,
			"tiles.providers.dataforsyningen.token", "map.datafordeler.apiKey", naturHint},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_, logged, _ := clientConfigOverHTTP(t, tc.doc)
			var line string
			for _, l := range leakLines(logged, tc.secret) {
				if strings.Contains(l, "config "+tc.place+" holds") {
					line = l
				}
			}
			if line == "" {
				t.Fatalf("no leak line for %s:\n%s", tc.place, logged)
			}
			for _, h := range []string{skHint, naturHint} {
				if want := h == tc.hint; strings.Contains(line, h) != want {
					t.Errorf("hint %q present = %v, want %v: %s", h, !want, want, line)
				}
			}
			if !strings.Contains(line, tc.secret+" is server-only") {
				t.Errorf("the line does not say the secret is server-only: %s", line)
			}
		})
	}
}

// F3: the default warning reflects the gate the browser gets, after the
// guard has dropped a server key pasted as the client key.
func TestWarnGatedDefaultsAfterTheLeakGuard1065(t *testing.T) {
	doc := `{"map": {` + srvKey + `, "tiles": {"lightDefault": "dataforsyningen-skaermkort-graa", "providers": {"datafordeler": {"enabled": true, "apiKey": "` + dhmTestAPIKey + `"}}}}}`
	_, logged := loadConfigLogged(t, doc)
	if !strings.Contains(logged, `map.tiles.lightDefault is "dataforsyningen-skaermkort-graa", but the Skærmkort styles`) {
		t.Fatalf("no default warning after the server key was dropped:\n%s", logged)
	}
	if strings.Contains(logged, dhmTestAPIKey) {
		t.Fatalf("the log prints the key:\n%s", logged)
	}
	// With its own client key the gate is on and nothing is warned.
	doc = `{"map": {` + srvKey + `, "tiles": {"lightDefault": "dataforsyningen-skaermkort-graa", "providers": {` + datafordelerOn + `}}}}`
	if _, logged = loadConfigLogged(t, doc); strings.Contains(logged, "map.tiles.lightDefault is") {
		t.Fatalf("a warning with the gate on:\n%s", logged)
	}
}
