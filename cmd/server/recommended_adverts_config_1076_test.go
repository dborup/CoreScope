package main

import (
	"encoding/json"
	"fmt"
	"net/http/httptest"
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
		Enabled: true, ZeroHopIntervalMinutes: 240, FloodIntervalHours: 47, FloodIntervalMinHours: 47, FloodIntervalMaxHours: 47, MinObservations: 3, TolerancePercent: 10,
		SourceName: "this server's admin", SourceURL: "",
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
		{"flood 0 (off)", `"floodIntervalHours":0`, func(c *RecommendedAdvertsConfig) {
			c.FloodIntervalHours, c.FloodIntervalMinHours, c.FloodIntervalMaxHours = 0, 0, 0
		}},
		{"flood 3", `"floodIntervalHours":3`, func(c *RecommendedAdvertsConfig) {
			c.FloodIntervalHours, c.FloodIntervalMinHours, c.FloodIntervalMaxHours = 3, 3, 3
		}},
		{"flood 168", `"floodIntervalHours":168`, func(c *RecommendedAdvertsConfig) {
			c.FloodIntervalHours, c.FloodIntervalMinHours, c.FloodIntervalMaxHours = 168, 168, 168
		}},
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

// #1076 F6: the firmware stores advert.interval as minutes / 2
// (CommonCLI.cpp: _prefs->advert_interval = mins / 2, timer every
// advert_interval * 2 minutes), so an odd recommendation runs one minute
// shorter. It is rounded down to the effective even value, with one
// warning naming both, and that value is what the client shows.
func TestRecommendedAdvertsZeroHopOddMinutesRoundDown1076(t *testing.T) {
	for _, tc := range []struct{ in, want int }{{61, 60}, {121, 120}, {239, 238}, {60, 60}, {240, 240}} {
		t.Run(fmt.Sprint(tc.in), func(t *testing.T) {
			cfg, logged := loadConfigLogged(t, fmt.Sprintf(`{"nodes":{"recommendedAdverts":{"enabled":true,"zeroHopIntervalMinutes":%d}}}`, tc.in))
			if cfg.RecommendedAdverts == nil || cfg.RecommendedAdverts.ZeroHopIntervalMinutes != tc.want {
				t.Fatalf("resolved %+v, want zeroHopIntervalMinutes %d", cfg.RecommendedAdverts, tc.want)
			}
			n := strings.Count(logged, "nodes.recommendedAdverts.zeroHopIntervalMinutes ")
			if tc.in == tc.want {
				if n != 0 {
					t.Fatalf("an even value logged a warning:\n%s", logged)
				}
				return
			}
			if n != 1 || !strings.Contains(logged, fmt.Sprintf("%d is odd", tc.in)) || !strings.Contains(logged, fmt.Sprintf("effective %d", tc.want)) {
				t.Fatalf("want one warning naming %d and the effective %d:\n%s", tc.in, tc.want, logged)
			}
			if got := clientRecommendedAdverts(t, fmt.Sprintf(`{"nodes":{"recommendedAdverts":{"enabled":true,"zeroHopIntervalMinutes":%d}}}`, tc.in)); got == nil || got.ZeroHopIntervalMinutes != tc.want {
				t.Fatalf("/api/config/client ships %+v, want the effective %d", got, tc.want)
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
				want.FloodIntervalHours, want.FloodIntervalMinHours, want.FloodIntervalMaxHours = 24, 24, 24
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
		"enabled": true, "zeroHopIntervalMinutes": 120.0, "floodIntervalHours": 48.0, "floodIntervalMinHours": 48.0, "floodIntervalMaxHours": 48.0, "minObservations": 5.0,
		"tolerancePercent": 15.0, "sourceName": "Guide", "sourceUrl": "https://guide.example/x",
	}
	if len(nodes) != 1 || !reflect.DeepEqual(nodes["recommendedAdverts"], want) {
		t.Fatalf("nodes = %v, want {recommendedAdverts: %v}", nodes, want)
	}
}

// The example config documents the block with this deployment's
// recommendation (#1076 M2, owner: advert.interval 240 min,
// flood.advert.interval 47 h), off, and loads without a warning. The values
// are no longer meshguide.dk's 0 / 66, so neither the source nor the
// comment may attribute them to meshguide.dk.
func TestRecommendedAdvertsExampleConfig1076(t *testing.T) {
	ra := exampleRecommendedAdverts(t)
	if ra["enabled"] != false || ra["zeroHopIntervalMinutes"] != 240.0 || ra["floodIntervalHours"] != 47.0 ||
		ra["sourceName"] != "this server's admin" || ra["sourceUrl"] != "" || ra["_comment"] == nil {
		t.Fatalf("config.example.json nodes.recommendedAdverts = %v", ra)
	}
	comment, _ := ra["_comment"].(string)
	if strings.Contains(strings.ToLower(comment), "meshguide") {
		t.Fatalf("the example comment attributes this deployment's values to meshguide.dk: %s", comment)
	}
	for _, want := range []string{"sourceName", "sourceUrl", "240", "47"} {
		if !strings.Contains(comment, want) {
			t.Fatalf("the example comment does not mention %s: %s", want, comment)
		}
	}
	data, err := os.ReadFile(filepath.Join("..", "..", "config.example.json"))
	if err != nil {
		t.Fatal(err)
	}
	cfg, logged := loadConfigLogged(t, string(data))
	if cfg.RecommendedAdverts != nil || strings.Contains(logged, "recommendedAdverts") {
		t.Fatalf("example: resolved %+v, logged:\n%s", cfg.RecommendedAdverts, logged)
	}
}

// exampleRecommendedAdverts is config.example.json's nodes.recommendedAdverts.
func exampleRecommendedAdverts(t *testing.T) map[string]interface{} {
	t.Helper()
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
	return doc.Nodes.RecommendedAdverts
}

// #1076 F2: room servers run the same CommonCLI advert timers as repeaters
// (MeshCore examples/simple_room_server/MyMesh.cpp updateAdvertTimer /
// updateFloodAdvertTimer), so the health opt-in attaches their intervals
// and backfill status too; roles without those timers still get neither,
// and pay no route lookup.
func TestNodeHealthAdvertIntervalsForRoomServers1076(t *testing.T) {
	srv, router := setupTestServer(t)
	keys := map[string]string{"room": "cdabcdabcdabcdab", "Room": "dabcdabcdabcdabc", "sensor": "abcdabcdabcdabce", "companion": "abcdabcdabcdabcf"}
	for role, key := range keys {
		if _, err := srv.db.conn.Exec(`INSERT INTO nodes (public_key,name,role,lat,lon,last_seen,first_seen,advert_count) VALUES (?, ?, ?, 0,0,'2026-10-07T00:00:00Z','2026-10-07T00:00:00Z',1)`, key, role, role); err != nil {
			t.Fatal(err)
		}
	}
	lookups, _ := narCountRouteWork(srv)
	get := func(key string) map[string]json.RawMessage {
		t.Helper()
		w := httptest.NewRecorder()
		router.ServeHTTP(w, httptest.NewRequest("GET", "/api/nodes/"+key+"/health?include=advertIntervals", nil))
		if w.Code != 200 {
			t.Fatalf("health %s: %d %s", key, w.Code, w.Body.String())
		}
		var body map[string]json.RawMessage
		if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil {
			t.Fatal(err)
		}
		return body
	}
	for _, role := range []string{"sensor", "companion"} {
		body := get(keys[role])
		if _, ok := body["advertIntervals"]; ok {
			t.Fatalf("%s exposes advertIntervals", role)
		}
		if _, ok := body["advertRouteBackfill"]; ok {
			t.Fatalf("%s exposes advertRouteBackfill", role)
		}
	}
	if lookups.Load() != 0 {
		t.Fatalf("roles without advert timers paid %d route lookups", lookups.Load())
	}
	for _, role := range []string{"room", "Room"} {
		body := get(keys[role])
		var iv struct {
			Flood   *json.RawMessage `json:"flood"`
			ZeroHop *json.RawMessage `json:"zero_hop"`
		}
		if err := json.Unmarshal(body["advertIntervals"], &iv); err != nil || iv.Flood == nil || iv.ZeroHop == nil {
			t.Fatalf("%s: advertIntervals missing or without both classes: %v %s", role, err, body["advertIntervals"])
		}
		var backfill RouteMaskBackfillStatus
		if err := json.Unmarshal(body["advertRouteBackfill"], &backfill); err != nil || backfill.Status == "" {
			t.Fatalf("%s: missing backfill status: %v %s", role, err, body["advertRouteBackfill"])
		}
	}
	if lookups.Load() != 2 {
		t.Fatalf("want one route lookup per room request, got %d", lookups.Load())
	}
}

// #1076 M2: the defaults are this deployment's recommendation (owner,
// 2026-12-02): advert.interval 240 min (the firmware's maximum; stored as
// 120, MeshCore CommonCLI.cpp mins / 2) and flood.advert.interval 47 h
// (the firmware's own default for new installs, examples/simple_repeater
// MyMesh.cpp). Both are inside the firmware ranges, so they load as is.
func TestRecommendedAdvertsNewDefaults1076M2(t *testing.T) {
	if recAdvertsDefaultZeroHopMin != 240 || recAdvertsDefaultFloodH != 47 {
		t.Fatalf("defaults zero-hop %d min, flood %d h; want 240 / 47", recAdvertsDefaultZeroHopMin, recAdvertsDefaultFloodH)
	}
	got := clientRecommendedAdverts(t, `{"nodes":{"recommendedAdverts":{"enabled":true}}}`)
	if got == nil || got.ZeroHopIntervalMinutes != 240 || got.FloodIntervalHours != 47 {
		t.Fatalf("/api/config/client block %+v, want zero-hop 240 and flood 47", got)
	}
	// An explicit 0 still means "recommended off"; it is not replaced by the default.
	cfg, logged := loadConfigLogged(t, `{"nodes":{"recommendedAdverts":{"enabled":true,"zeroHopIntervalMinutes":0,"floodIntervalHours":0}}}`)
	if cfg.RecommendedAdverts == nil || cfg.RecommendedAdverts.ZeroHopIntervalMinutes != 0 || cfg.RecommendedAdverts.FloodIntervalHours != 0 || strings.Contains(logged, "recommendedAdverts") {
		t.Fatalf("explicit 0: %+v, logged:\n%s", cfg.RecommendedAdverts, logged)
	}
}

// #1076 M2: with no source configured the card must not credit anyone the
// recommendation does not come from: the default source is this server's
// admin, with no link. An explicit empty sourceUrl is the same "no link",
// without a warning.
func TestRecommendedAdvertsNeutralSourceDefault1076M2(t *testing.T) {
	got := clientRecommendedAdverts(t, `{"nodes":{"recommendedAdverts":{"enabled":true}}}`)
	if got == nil || got.SourceName != "this server's admin" || got.SourceURL != "" {
		t.Fatalf("default source %+v, want this server's admin and no link", got)
	}
	cfg, logged := loadConfigLogged(t, `{"nodes":{"recommendedAdverts":{"enabled":true,"sourceName":"Guide","sourceUrl":""}}}`)
	if cfg.RecommendedAdverts == nil || cfg.RecommendedAdverts.SourceName != "Guide" || cfg.RecommendedAdverts.SourceURL != "" || strings.Contains(logged, "recommendedAdverts") {
		t.Fatalf("explicit empty sourceUrl: %+v, logged:\n%s", cfg.RecommendedAdverts, logged)
	}
}
