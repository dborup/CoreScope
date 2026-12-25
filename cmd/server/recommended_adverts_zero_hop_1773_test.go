package main

import (
	"encoding/json"
	"strings"
	"testing"
)

// #1773: nodes.recommendedAdverts.zeroHopAllowOff (with an interval set,
// zero-hop adverts off are fine too) and zeroHopSourceName /
// zeroHopSourceUrl (who the zero-hop recommendation is credited to; left
// out, the shared sourceName / sourceUrl). Resolved like their neighbours:
// exact spelling, a bad value logs one warning and takes its default.

// legacyRecommendedAdverts1773 is the /api/config/client block as it was
// before #1773, field for field.
type legacyRecommendedAdverts1773 struct {
	Enabled                bool    `json:"enabled"`
	ZeroHopIntervalMinutes int     `json:"zeroHopIntervalMinutes"`
	FloodIntervalHours     int     `json:"floodIntervalHours"`
	FloodIntervalMinHours  int     `json:"floodIntervalMinHours"`
	FloodIntervalMaxHours  int     `json:"floodIntervalMaxHours"`
	MinObservations        int     `json:"minObservations"`
	TolerancePercent       float64 `json:"tolerancePercent"`
	SourceName             string  `json:"sourceName"`
	SourceURL              string  `json:"sourceUrl"`
}

// rawClientNodes1773 is the nodes block of /api/config/client, as sent.
func rawClientNodes1773(t *testing.T, cfgJSON string) string {
	t.Helper()
	body, _ := clientConfigFor(t, cfgJSON)
	var resp map[string]json.RawMessage
	if err := json.Unmarshal([]byte(body), &resp); err != nil {
		t.Fatal(err)
	}
	return string(resp["nodes"])
}

// A config without the new keys ships the same bytes as before #1773.
func TestRecommendedAdvertsNoNewKeysSameBytes1773(t *testing.T) {
	for _, tc := range []struct {
		name, cfg string
		old       legacyRecommendedAdverts1773
	}{
		{"defaults", `{"nodes":{"recommendedAdverts":{"enabled":true}}}`,
			legacyRecommendedAdverts1773{true, 240, 47, 47, 47, 3, 10, "this server's admin", ""}},
		{"everything set", `{"nodes":{"recommendedAdverts":{"enabled":true,"zeroHopIntervalMinutes":0,"floodIntervalMinHours":47,"floodIntervalMaxHours":84,"minObservations":5,"tolerancePercent":12.5,"sourceName":"Guide","sourceUrl":"https://guide.example/x"}}}`,
			legacyRecommendedAdverts1773{true, 0, 47, 47, 84, 5, 12.5, "Guide", "https://guide.example/x"}},
		// The new keys at their defaults ship nothing new either.
		{"new keys at their defaults", `{"nodes":{"recommendedAdverts":{"enabled":true,"zeroHopAllowOff":false,"zeroHopSourceName":"","zeroHopSourceUrl":""}}}`,
			legacyRecommendedAdverts1773{true, 240, 47, 47, 47, 3, 10, "this server's admin", ""}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			want, _ := json.Marshal(struct {
				RecommendedAdverts legacyRecommendedAdverts1773 `json:"recommendedAdverts"`
			}{tc.old})
			if got := rawClientNodes1773(t, tc.cfg); got != string(want) {
				t.Fatalf("nodes block\n got %s\nwant %s", got, want)
			}
			if _, logged := loadConfigLogged(t, tc.cfg); strings.Contains(logged, "recommendedAdverts") {
				t.Fatalf("logged a warning:\n%s", logged)
			}
		})
	}
}

func TestRecommendedAdvertsZeroHopAllowOff1773(t *testing.T) {
	for _, zh := range []string{"240", "120", "60"} {
		t.Run("interval "+zh, func(t *testing.T) {
			doc := `{"nodes":{"recommendedAdverts":{"enabled":true,"zeroHopIntervalMinutes":` + zh + `,"zeroHopAllowOff":true}}}`
			cfg, logged := loadConfigLogged(t, doc)
			if cfg.RecommendedAdverts == nil || !cfg.RecommendedAdverts.ZeroHopAllowOff {
				t.Fatalf("resolved %+v, want zeroHopAllowOff true", cfg.RecommendedAdverts)
			}
			if strings.Contains(logged, "recommendedAdverts") {
				t.Fatalf("logged a warning:\n%s", logged)
			}
			if got := clientRecommendedAdverts(t, doc); got == nil || !got.ZeroHopAllowOff {
				t.Fatalf("/api/config/client ships %+v, want zeroHopAllowOff true", got)
			}
			if !strings.Contains(rawClientNodes1773(t, doc), `"zeroHopAllowOff":true`) {
				t.Fatalf("zeroHopAllowOff not shipped under its name")
			}
		})
	}
	// With zero-hop recommended off the switch has nothing to add: one
	// note in the log, and the block is the plain off one.
	t.Run("interval 0", func(t *testing.T) {
		doc := `{"nodes":{"recommendedAdverts":{"enabled":true,"zeroHopIntervalMinutes":0,"zeroHopAllowOff":true}}}`
		cfg, logged := loadConfigLogged(t, doc)
		if cfg.RecommendedAdverts == nil || cfg.RecommendedAdverts.ZeroHopAllowOff || cfg.RecommendedAdverts.ZeroHopIntervalMinutes != 0 {
			t.Fatalf("resolved %+v, want zero-hop off and zeroHopAllowOff false", cfg.RecommendedAdverts)
		}
		if n := strings.Count(logged, "nodes.recommendedAdverts.zeroHopAllowOff "); n != 1 || !strings.Contains(logged, "no effect") {
			t.Fatalf("want one note that it has no effect:\n%s", logged)
		}
		if strings.Contains(rawClientNodes1773(t, doc), "zeroHopAllowOff") {
			t.Fatalf("shipped zeroHopAllowOff with zero-hop recommended off")
		}
	})
}

// A bad value logs one warning naming the key and takes its default; the
// rest of the block still applies.
func TestRecommendedAdvertsZeroHopBadValues1773(t *testing.T) {
	for _, tc := range []struct{ key, value string }{
		{"zeroHopAllowOff", `"true"`},
		{"zeroHopAllowOff", `1`},
		{"zeroHopAllowOff", `null`},
		{"zeroHopAllowOff", `{}`},
		{"zeroHopSourceName", `"   "`},
		{"zeroHopSourceName", `"` + strings.Repeat("x", 65) + `"`},
		{"zeroHopSourceName", `7`},
		{"zeroHopSourceName", `null`},
		{"zeroHopSourceUrl", `"javascript:alert(1)"`},
		{"zeroHopSourceUrl", `"//guide.example"`},
		{"zeroHopSourceUrl", `"https://"`},
		{"zeroHopSourceUrl", `7`},
		{"zeroHopSourceUrl", `null`},
	} {
		t.Run(tc.key+"="+tc.value[:min(len(tc.value), 20)], func(t *testing.T) {
			// A usable zero-hop name, so a bad URL is a URL problem only.
			name := `,"zeroHopSourceName":"Zero guide"`
			if tc.key == "zeroHopSourceName" {
				name = ""
			}
			cfg, logged := loadConfigLogged(t, `{"nodes":{"recommendedAdverts":{"enabled":true,"floodIntervalHours":24,"sourceUrl":"https://shared.example/"`+name+`,"`+tc.key+`":`+tc.value+`}}}`)
			if n := strings.Count(logged, "nodes.recommendedAdverts."+tc.key+" "); n != 1 {
				t.Fatalf("%d warnings naming %s, want 1:\n%s", n, tc.key, logged)
			}
			want := recommendedAdvertsDefaults()
			want.FloodIntervalHours, want.FloodIntervalMinHours, want.FloodIntervalMaxHours = 24, 24, 24
			want.SourceURL = "https://shared.example/"
			if tc.key != "zeroHopSourceName" {
				want.ZeroHopSourceName = "Zero guide"
			}
			if cfg.RecommendedAdverts == nil || *cfg.RecommendedAdverts != want {
				t.Fatalf("resolved %+v, want %+v", cfg.RecommendedAdverts, want)
			}
		})
	}
}

// The zero-hop source: its own name, with its own link or none. A name
// without a URL never takes the shared URL; a URL without a name is ignored.
func TestRecommendedAdvertsZeroHopSource1773(t *testing.T) {
	const shared = `"sourceName":"Shared guide","sourceUrl":"https://shared.example/"`
	for _, tc := range []struct {
		name, members, wantName, wantURL, warn string
	}{
		{"left out: the shared source", ``, "", "", ""},
		{"name and URL", `,"zeroHopSourceName":" Zero guide ","zeroHopSourceUrl":"http://zero.example/x"`, "Zero guide", "http://zero.example/x", ""},
		{"name only: no link", `,"zeroHopSourceName":"Zero guide"`, "Zero guide", "", ""},
		{"name with an empty URL: no link", `,"zeroHopSourceName":"Zero guide","zeroHopSourceUrl":""`, "Zero guide", "", ""},
		{"markup in the name is kept as text", `,"zeroHopSourceName":"<b>Zero</b> & co"`, "<b>Zero</b> & co", "", ""},
		{"name of 64 characters", `,"zeroHopSourceName":"` + strings.Repeat("ø", 64) + `"`, strings.Repeat("ø", 64), "", ""},
		{"URL without a name: ignored", `,"zeroHopSourceUrl":"https://zero.example/"`, "", "", "nodes.recommendedAdverts.zeroHopSourceUrl "},
	} {
		t.Run(tc.name, func(t *testing.T) {
			doc := `{"nodes":{"recommendedAdverts":{"enabled":true,` + shared + tc.members + `}}}`
			cfg, logged := loadConfigLogged(t, doc)
			ra := cfg.RecommendedAdverts
			if ra == nil || ra.ZeroHopSourceName != tc.wantName || ra.ZeroHopSourceURL != tc.wantURL || ra.SourceName != "Shared guide" || ra.SourceURL != "https://shared.example/" {
				t.Fatalf("resolved %+v, want zero-hop source %q %q beside the shared one", ra, tc.wantName, tc.wantURL)
			}
			if tc.warn == "" && strings.Contains(logged, "recommendedAdverts") {
				t.Fatalf("logged a warning:\n%s", logged)
			}
			if tc.warn != "" && strings.Count(logged, tc.warn) != 1 {
				t.Fatalf("want one warning %q:\n%s", tc.warn, logged)
			}
			got := clientRecommendedAdverts(t, doc)
			if got == nil || got.ZeroHopSourceName != tc.wantName || got.ZeroHopSourceURL != tc.wantURL {
				t.Fatalf("/api/config/client ships %+v", got)
			}
			raw := rawClientNodes1773(t, doc)
			if (tc.wantName != "") != strings.Contains(raw, `"zeroHopSourceName"`) || (tc.wantURL != "") != strings.Contains(raw, `"zeroHopSourceUrl"`) {
				t.Fatalf("zero-hop source members: %s", raw)
			}
		})
	}
}

// The zero-hop source is operator text the client config ships, so a
// server secret in it is dropped like one in the shared source (#1065).
func TestRecommendedAdvertsZeroHopSourceSecret1773(t *testing.T) {
	K := dhmTestAPIKey
	body, logged, cfg := clientConfigOverHTTP(t, `{"map": {`+srvKey+`}, "nodes": {"recommendedAdverts": {"enabled": true, "sourceName": "Shared", "zeroHopSourceName": "`+K+`", "zeroHopSourceUrl": "https://example.org/?k=`+K+`"}}}`)
	if strings.Contains(body, K) || strings.Contains(logged, K) {
		t.Fatalf("a server secret leaked: body %s\nlog %s", body, logged)
	}
	for _, p := range []string{"nodes.recommendedAdverts.zeroHopSourceName", "nodes.recommendedAdverts.zeroHopSourceUrl"} {
		if !strings.Contains(logged, p) {
			t.Fatalf("the log does not name %s:\n%s", p, logged)
		}
	}
	// Back to the shared source, with no stray link.
	if ra := cfg.RecommendedAdverts; ra == nil || ra.ZeroHopSourceName != "" || ra.ZeroHopSourceURL != "" || ra.SourceName != "Shared" {
		t.Fatalf("resolved %+v, want the zero-hop source back on the shared one", ra)
	}
	// Only its own URL holds the secret: the name stays, without a link.
	_, _, cfg = clientConfigOverHTTP(t, `{"map": {`+srvKey+`}, "nodes": {"recommendedAdverts": {"enabled": true, "zeroHopSourceName": "Zero", "zeroHopSourceUrl": "https://example.org/?k=`+K+`"}}}`)
	if ra := cfg.RecommendedAdverts; ra == nil || ra.ZeroHopSourceName != "Zero" || ra.ZeroHopSourceURL != "" {
		t.Fatalf("resolved %+v, want Zero with no link", ra)
	}
	// Only its name holds the secret: the clean URL goes with it.
	body, _, cfg = clientConfigOverHTTP(t, `{"map": {`+srvKey+`}, "nodes": {"recommendedAdverts": {"enabled": true, "zeroHopSourceName": "`+K+`", "zeroHopSourceUrl": "https://zero.example/"}}}`)
	if ra := cfg.RecommendedAdverts; ra == nil || ra.ZeroHopSourceName != "" || ra.ZeroHopSourceURL != "" || strings.Contains(body, "zeroHopSource") {
		t.Fatalf("resolved %+v, want no zero-hop source", ra)
	}
}

// The example config, the OpenAPI text and the docs name the new keys.
func TestRecommendedAdvertsZeroHopDocumented1773(t *testing.T) {
	ra := exampleRecommendedAdverts(t)
	if ra["zeroHopAllowOff"] != false || ra["zeroHopSourceName"] != "" || ra["zeroHopSourceUrl"] != "" {
		t.Fatalf("config.example.json nodes.recommendedAdverts = %v", ra)
	}
	comment, _ := ra["_comment"].(string)
	d := routeDescriptions()["GET /api/config/client"].Description
	for _, want := range []string{"zeroHopAllowOff", "zeroHopSourceName", "zeroHopSourceUrl"} {
		if !strings.Contains(comment, want) {
			t.Fatalf("the example comment does not mention %s", want)
		}
		if !strings.Contains(d, want) {
			t.Fatalf("GET /api/config/client description does not mention %s", want)
		}
	}
}
