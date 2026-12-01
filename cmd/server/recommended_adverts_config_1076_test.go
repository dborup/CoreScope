package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

// #1076 M1: config.json nodes.recommendedAdverts, the recommended repeater
// advert settings the node card compares the observed intervals with. The
// browser gets it, resolved, as the nodes.recommendedAdverts block of
// /api/config/client; absent or off ⇒ no block and no check.

func recommendedAdvertsDefaults() RecommendedAdvertsConfig {
	return RecommendedAdvertsConfig{
		Enabled: true, ZeroHopIntervalMinutes: 0, FloodIntervalHours: 66, MinObservations: 3, TolerancePercent: 10,
		SourceName: "meshguide.dk", SourceURL: "https://meshguide.dk/#/defaults",
	}
}

// clientRecommendedAdverts is the block /api/config/client ships for cfgJSON,
// nil when the response has no nodes block.
func clientRecommendedAdverts(t *testing.T, cfgJSON string) *RecommendedAdvertsConfig {
	t.Helper()
	body, _ := clientConfigFor(t, cfgJSON)
	var resp struct {
		Nodes *struct {
			RecommendedAdverts *RecommendedAdvertsConfig `json:"recommendedAdverts"`
		} `json:"nodes"`
	}
	if err := json.Unmarshal([]byte(body), &resp); err != nil {
		t.Fatal(err)
	}
	if resp.Nodes == nil {
		return nil
	}
	if resp.Nodes.RecommendedAdverts == nil {
		t.Fatalf("a nodes block without recommendedAdverts: %s", body)
	}
	return resp.Nodes.RecommendedAdverts
}

func TestRecommendedAdvertsOffShipsNothing1076(t *testing.T) {
	cases := []struct {
		name, cfg string
		warnings  int
	}{
		{"absent", `{}`, 0},
		{"nodes without the block", `{"nodes":{}}`, 0},
		{"enabled false", `{"nodes":{"recommendedAdverts":{"enabled":false,"floodIntervalHours":66}}}`, 0},
		{"enabled missing", `{"nodes":{"recommendedAdverts":{"floodIntervalHours":66}}}`, 0},
		{"enabled is a string", `{"nodes":{"recommendedAdverts":{"enabled":"true"}}}`, 0},
		{"Enabled in another case", `{"nodes":{"recommendedAdverts":{"Enabled":true}}}`, 1},
		{"block in another case", `{"nodes":{"RecommendedAdverts":{"enabled":true}}}`, 1},
		{"nodes in another case", `{"Nodes":{"recommendedAdverts":{"enabled":true}}}`, 1},
		{"block is not an object", `{"nodes":{"recommendedAdverts":true}}`, 0},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			cfg, logged := loadConfigLogged(t, tc.cfg)
			if cfg.RecommendedAdverts != nil {
				t.Fatalf("resolved %+v, want nil", *cfg.RecommendedAdverts)
			}
			if n := ignoredWarnings(logged); n != tc.warnings {
				t.Fatalf("%d ignored-key warnings, want %d:\n%s", n, tc.warnings, logged)
			}
			if got := clientRecommendedAdverts(t, tc.cfg); got != nil {
				t.Fatalf("/api/config/client ships %+v with the check off", *got)
			}
		})
	}
}

func TestRecommendedAdvertsDefaults1076(t *testing.T) {
	cfg, logged := loadConfigLogged(t, `{"nodes":{"recommendedAdverts":{"enabled":true}}}`)
	if strings.Contains(logged, "recommendedAdverts") {
		t.Fatalf("defaults logged a warning:\n%s", logged)
	}
	if cfg.RecommendedAdverts == nil || *cfg.RecommendedAdverts != recommendedAdvertsDefaults() {
		t.Fatalf("resolved %+v, want the defaults %+v", cfg.RecommendedAdverts, recommendedAdvertsDefaults())
	}
}

// Every value in range is taken as written, the firmware's limits included
// (MeshCore src/helpers/CommonCLI.cpp: flood.advert.interval 0 or 3-168 h,
// advert.interval 0 or 60-240 min).
func TestRecommendedAdvertsValuesInRange1076(t *testing.T) {
	cases := []struct {
		name, members string
		want          func(*RecommendedAdvertsConfig)
	}{
		{"zero-hop 60", `"zeroHopIntervalMinutes":60`, func(c *RecommendedAdvertsConfig) { c.ZeroHopIntervalMinutes = 60 }},
		{"zero-hop 240", `"zeroHopIntervalMinutes":240`, func(c *RecommendedAdvertsConfig) { c.ZeroHopIntervalMinutes = 240 }},
		{"flood 0 (off)", `"floodIntervalHours":0`, func(c *RecommendedAdvertsConfig) { c.FloodIntervalHours = 0 }},
		{"flood 3", `"floodIntervalHours":3`, func(c *RecommendedAdvertsConfig) { c.FloodIntervalHours = 3 }},
		{"flood 168", `"floodIntervalHours":168`, func(c *RecommendedAdvertsConfig) { c.FloodIntervalHours = 168 }},
		{"minObservations 20", `"minObservations":20`, func(c *RecommendedAdvertsConfig) { c.MinObservations = 20 }},
		{"tolerance 0", `"tolerancePercent":0`, func(c *RecommendedAdvertsConfig) { c.TolerancePercent = 0 }},
		{"tolerance 50", `"tolerancePercent":50`, func(c *RecommendedAdvertsConfig) { c.TolerancePercent = 50 }},
		{"tolerance 12.5", `"tolerancePercent":12.5`, func(c *RecommendedAdvertsConfig) { c.TolerancePercent = 12.5 }},
		{"source URL of 512 characters", `"sourceUrl":"https://` + strings.Repeat("x", 500) + `.dk/"`, func(c *RecommendedAdvertsConfig) {
			c.SourceURL = "https://" + strings.Repeat("x", 500) + ".dk/"
		}},
		{"source name of 64 characters", `"sourceName":"` + strings.Repeat("ø", 64) + `"`, func(c *RecommendedAdvertsConfig) { c.SourceName = strings.Repeat("ø", 64) }},
		{"source", `"sourceName":" Example guide ","sourceUrl":"http://guide.example/advert"`, func(c *RecommendedAdvertsConfig) {
			c.SourceName, c.SourceURL = "Example guide", "http://guide.example/advert"
		}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			cfg, logged := loadConfigLogged(t, `{"nodes":{"recommendedAdverts":{"enabled":true,`+tc.members+`}}}`)
			if strings.Contains(logged, "recommendedAdverts") {
				t.Fatalf("an in-range value logged a warning:\n%s", logged)
			}
			want := recommendedAdvertsDefaults()
			tc.want(&want)
			if cfg.RecommendedAdverts == nil || *cfg.RecommendedAdverts != want {
				t.Fatalf("resolved %+v, want %+v", cfg.RecommendedAdverts, want)
			}
		})
	}
}

// A bad value logs one warning naming the key and takes that key's default;
// the rest of the block still applies.
func TestRecommendedAdvertsBadValuesTakeTheDefault1076(t *testing.T) {
	cases := []struct{ key, value string }{
		{"zeroHopIntervalMinutes", `59`},
		{"zeroHopIntervalMinutes", `241`},
		{"zeroHopIntervalMinutes", `-1`},
		{"zeroHopIntervalMinutes", `90.5`},
		{"zeroHopIntervalMinutes", `null`},
		{"floodIntervalHours", `2`},
		{"floodIntervalHours", `169`},
		{"floodIntervalHours", `"66"`},
		{"floodIntervalHours", `null`},
		{"minObservations", `2`},
		{"minObservations", `21`},
		{"minObservations", `3.5`},
		{"tolerancePercent", `-0.1`},
		{"tolerancePercent", `50.1`},
		{"tolerancePercent", `"10"`},
		{"sourceName", `""`},
		{"sourceName", `"   "`},
		{"sourceName", `"` + strings.Repeat("x", 65) + `"`},
		{"sourceName", `7`},
		{"sourceUrl", `"javascript:alert(1)"`},
		{"sourceUrl", `"//meshguide.dk"`},
		{"sourceUrl", `"https://"`},
		{"sourceUrl", `"ftp://meshguide.dk/"`},
		{"sourceUrl", `"https://exa mple.dk/"`},
		{"sourceUrl", `"https://` + strings.Repeat("x", 501) + `.dk/"`}, // 513 characters
		{"sourceUrl", `null`},
	}
	for _, tc := range cases {
		t.Run(tc.key+"="+tc.value[:min(len(tc.value), 20)], func(t *testing.T) {
			cfg, logged := loadConfigLogged(t, `{"nodes":{"recommendedAdverts":{"enabled":true,"floodIntervalHours":24,"`+tc.key+`":`+tc.value+`}}}`)
			if n := strings.Count(logged, "nodes.recommendedAdverts."+tc.key+" "); n != 1 {
				t.Fatalf("%d warnings naming %s, want 1:\n%s", n, tc.key, logged)
			}
			want := recommendedAdvertsDefaults()
			if tc.key != "floodIntervalHours" {
				want.FloodIntervalHours = 24
			}
			if cfg.RecommendedAdverts == nil || *cfg.RecommendedAdverts != want {
				t.Fatalf("resolved %+v, want %+v", cfg.RecommendedAdverts, want)
			}
		})
	}
}

// The /api/config/client block: the resolved values under exactly these
// names, so public/recommended-adverts.js can read them without guessing.
func TestRecommendedAdvertsClientConfigShape1076(t *testing.T) {
	body, _ := clientConfigFor(t, `{"nodes":{"recommendedAdverts":{"enabled":true,"zeroHopIntervalMinutes":120,"floodIntervalHours":48,"minObservations":5,"tolerancePercent":15,"sourceName":"Guide","sourceUrl":"https://guide.example/x"}}}`)
	var resp map[string]json.RawMessage
	if err := json.Unmarshal([]byte(body), &resp); err != nil {
		t.Fatal(err)
	}
	var nodes map[string]map[string]interface{}
	if err := json.Unmarshal(resp["nodes"], &nodes); err != nil {
		t.Fatalf("nodes block: %v in %s", err, body)
	}
	want := map[string]interface{}{
		"enabled": true, "zeroHopIntervalMinutes": 120.0, "floodIntervalHours": 48.0, "minObservations": 5.0,
		"tolerancePercent": 15.0, "sourceName": "Guide", "sourceUrl": "https://guide.example/x",
	}
	if len(nodes) != 1 || !reflect.DeepEqual(nodes["recommendedAdverts"], want) {
		t.Fatalf("nodes = %v, want {recommendedAdverts: %v}", nodes, want)
	}
}

// The example config documents the block with today's meshguide.dk values,
// off, and loads without a warning.
func TestRecommendedAdvertsExampleConfig1076(t *testing.T) {
	data, err := os.ReadFile(filepath.Join("..", "..", "config.example.json"))
	if err != nil {
		t.Fatal(err)
	}
	var doc struct {
		Nodes struct {
			RecommendedAdverts map[string]interface{} `json:"recommendedAdverts"`
		} `json:"nodes"`
	}
	if err := json.Unmarshal(data, &doc); err != nil {
		t.Fatal(err)
	}
	ra := doc.Nodes.RecommendedAdverts
	if ra["enabled"] != false || ra["zeroHopIntervalMinutes"] != 0.0 || ra["floodIntervalHours"] != 66.0 ||
		ra["sourceUrl"] != "https://meshguide.dk/#/defaults" || ra["_comment"] == nil {
		t.Fatalf("config.example.json nodes.recommendedAdverts = %v", ra)
	}
	cfg, logged := loadConfigLogged(t, string(data))
	if cfg.RecommendedAdverts != nil || strings.Contains(logged, "recommendedAdverts") {
		t.Fatalf("example: resolved %+v, logged:\n%s", cfg.RecommendedAdverts, logged)
	}
}
