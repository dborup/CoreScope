package main

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"
)

// #1183 M1: config.json observerScore, the observer score's weights and
// thresholds. The browser gets it, resolved, as observerScore of
// /api/config/client (public/observer-score.js). Absent ⇒ the defaults; any
// unusable member logs one warning and the whole section falls back to the
// defaults.

func observerScoreDefaults() ObserverScoreConfig {
	return ObserverScoreConfig{
		Weights:             ObserverScoreWeights{Reporting: 30, Position: 20, Packets: 20, Clock: 20, Neighbors: 10},
		PacketGapMinutes:    60,
		NeighborsStaleHours: 48,
		OfflineCap:          30,
	}
}

func clientObserverScore(t *testing.T, cfgJSON string) ObserverScoreConfig {
	t.Helper()
	body, _ := clientConfigFor(t, cfgJSON)
	var resp struct {
		ObserverScore *ObserverScoreConfig `json:"observerScore"`
	}
	if err := json.Unmarshal([]byte(body), &resp); err != nil {
		t.Fatal(err)
	}
	if resp.ObserverScore == nil {
		t.Fatalf("/api/config/client has no observerScore: %s", body)
	}
	return *resp.ObserverScore
}

func observerScoreWarnings(logged string) int {
	return strings.Count(logged, "[config] observerScore")
}

func TestObserverScoreDefaults1183(t *testing.T) {
	for _, cfgJSON := range []string{`{}`, `{"observerScore":{}}`, `{"observerScore":{"weights":{}}}`} {
		cfg, logged := loadConfigLogged(t, cfgJSON)
		if n := observerScoreWarnings(logged); n != 0 {
			t.Fatalf("%s: %d warnings:\n%s", cfgJSON, n, logged)
		}
		if got := cfg.observerScoreClientConfig(); got != observerScoreDefaults() {
			t.Fatalf("%s: resolved %+v, want the defaults", cfgJSON, got)
		}
		if got := clientObserverScore(t, cfgJSON); got != observerScoreDefaults() {
			t.Fatalf("%s: /api/config/client ships %+v, want the defaults", cfgJSON, got)
		}
	}
	// A Config built without LoadConfig (no section read) ships the defaults too.
	if got := (&Config{}).observerScoreClientConfig(); got != observerScoreDefaults() {
		t.Fatalf("zero Config: %+v", got)
	}
}

func TestObserverScoreValidOverrides1183(t *testing.T) {
	cases := []struct {
		name, section string
		want          func(*ObserverScoreConfig)
	}{
		{"all members", `{"weights":{"reporting":40,"position":10,"packets":20,"clock":20,"neighbors":10},"packetGapMinutes":30,"neighborsStaleHours":96,"offlineCap":20}`,
			func(c *ObserverScoreConfig) {
				c.Weights = ObserverScoreWeights{Reporting: 40, Position: 10, Packets: 20, Clock: 20, Neighbors: 10}
				c.PacketGapMinutes, c.NeighborsStaleHours, c.OfflineCap = 30, 96, 20
			}},
		{"packet gap only", `{"packetGapMinutes":10}`, func(c *ObserverScoreConfig) { c.PacketGapMinutes = 10 }},
		{"neighbours stale only", `{"neighborsStaleHours":72}`, func(c *ObserverScoreConfig) { c.NeighborsStaleHours = 72 }},
		{"offline cap 0", `{"offlineCap":0}`, func(c *ObserverScoreConfig) { c.OfflineCap = 0 }},
		{"offline cap 100 (no cap)", `{"offlineCap":100}`, func(c *ObserverScoreConfig) { c.OfflineCap = 100 }},
		{"a weight of 0", `{"weights":{"reporting":30,"position":20,"packets":20,"clock":30,"neighbors":0}}`,
			func(c *ObserverScoreConfig) { c.Weights.Clock, c.Weights.Neighbors = 30, 0 }},
		{"weights partly given, still 100", `{"weights":{"clock":10,"neighbors":20}}`,
			func(c *ObserverScoreConfig) { c.Weights.Clock, c.Weights.Neighbors = 10, 20 }},
		{"a whole-number float", `{"packetGapMinutes":45.0}`, func(c *ObserverScoreConfig) { c.PacketGapMinutes = 45 }},
		{"a _comment is ignored", `{"_comment":"x","offlineCap":25}`, func(c *ObserverScoreConfig) { c.OfflineCap = 25 }},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			cfgJSON := `{"observerScore":` + tc.section + `}`
			cfg, logged := loadConfigLogged(t, cfgJSON)
			if n := observerScoreWarnings(logged); n != 0 {
				t.Fatalf("%d warnings:\n%s", n, logged)
			}
			want := observerScoreDefaults()
			tc.want(&want)
			if got := cfg.observerScoreClientConfig(); got != want {
				t.Fatalf("resolved %+v, want %+v", got, want)
			}
			if got := clientObserverScore(t, cfgJSON); got != want {
				t.Fatalf("/api/config/client ships %+v, want %+v", got, want)
			}
		})
	}
}

// Anything unusable logs exactly one warning and the whole section is the
// defaults, so a typo can never ship half a configuration.
func TestObserverScoreInvalidFallsBack1183(t *testing.T) {
	cases := []struct{ name, section string }{
		{"negative packet gap", `{"packetGapMinutes":-1,"offlineCap":20}`},
		{"packet gap 0", `{"packetGapMinutes":0}`},
		{"negative neighbours stale", `{"neighborsStaleHours":-24}`},
		{"neighbours stale 0", `{"neighborsStaleHours":0}`},
		{"negative offline cap", `{"offlineCap":-5}`},
		{"offline cap above 100", `{"offlineCap":101}`},
		{"weights sum 90", `{"weights":{"neighbors":0}}`},
		{"weights sum 110", `{"weights":{"reporting":40}}`},
		{"a negative weight, sum 100", `{"weights":{"reporting":40,"neighbors":-10,"packets":30}}`},
		{"a fraction", `{"packetGapMinutes":1.5}`},
		{"a string", `{"packetGapMinutes":"60"}`},
		{"null", `{"offlineCap":null}`},
		{"a weight as a string", `{"weights":{"reporting":"30"}}`},
		{"weights not an object", `{"weights":[30,20,20,20,10]}`},
		{"section not an object", `5`},
		{"several problems, still one warning", `{"packetGapMinutes":-1,"offlineCap":500,"weights":{"clock":99}}`},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			cfgJSON := `{"observerScore":` + tc.section + `}`
			cfg, logged := loadConfigLogged(t, cfgJSON)
			if n := observerScoreWarnings(logged); n != 1 {
				t.Fatalf("%d warnings, want 1:\n%s", n, logged)
			}
			if !strings.Contains(logged, "defaults") {
				t.Fatalf("the warning does not say the defaults are used:\n%s", logged)
			}
			if got := cfg.observerScoreClientConfig(); got != observerScoreDefaults() {
				t.Fatalf("resolved %+v, want the defaults", got)
			}
			if got := clientObserverScore(t, cfgJSON); got != observerScoreDefaults() {
				t.Fatalf("/api/config/client ships %+v, want the defaults", got)
			}
		})
	}
}

// Only the canonical spelling is read (#884): another case is ignored with
// configkey's warning, and the defaults apply.
func TestObserverScoreCanonicalKeys1183(t *testing.T) {
	for _, cfgJSON := range []string{
		`{"ObserverScore":{"offlineCap":10}}`,
		`{"observerScore":{"OfflineCap":10}}`,
		`{"observerScore":{"Weights":{"reporting":40,"position":10}}}`,
	} {
		cfg, logged := loadConfigLogged(t, cfgJSON)
		if ignoredWarnings(logged) == 0 {
			t.Fatalf("%s: no ignored-key warning:\n%s", cfgJSON, logged)
		}
		if got := cfg.observerScoreClientConfig(); got != observerScoreDefaults() {
			t.Fatalf("%s: resolved %+v, want the defaults", cfgJSON, got)
		}
	}
}

// The response member is a named struct with exactly these JSON names.
func TestObserverScoreClientShape1183(t *testing.T) {
	body, _ := clientConfigFor(t, `{}`)
	var raw map[string]json.RawMessage
	if err := json.Unmarshal([]byte(body), &raw); err != nil {
		t.Fatal(err)
	}
	var section map[string]json.RawMessage
	if err := json.Unmarshal(raw["observerScore"], &section); err != nil {
		t.Fatalf("observerScore: %v in %s", err, body)
	}
	want := []string{"neighborsStaleHours", "offlineCap", "packetGapMinutes", "weights"}
	if len(section) != len(want) {
		t.Fatalf("observerScore members %v, want %v", keysOfRaw(section), want)
	}
	for _, k := range want {
		if _, ok := section[k]; !ok {
			t.Fatalf("observerScore has no %s: %s", k, raw["observerScore"])
		}
	}
	var weights map[string]int
	if err := json.Unmarshal(section["weights"], &weights); err != nil {
		t.Fatal(err)
	}
	if len(weights) != 5 || weights["reporting"] != 30 || weights["position"] != 20 || weights["packets"] != 20 || weights["clock"] != 20 || weights["neighbors"] != 10 {
		t.Fatalf("weights %v", weights)
	}
}

// The /api/config/client description states the defaults; it is built
// from the same resolved defaults the server ships, so the text cannot
// drift from the constants again (it still said 24 after the 48 h change).
func TestObserverScoreOpenAPIDefaults1183(t *testing.T) {
	d := defaultObserverScoreConfig()
	w := d.Weights
	want := fmt.Sprintf("the defaults %d/%d/%d/%d/%d, %d, %d and %d when config.json has no usable observerScore section",
		w.Reporting, w.Position, w.Packets, w.Clock, w.Neighbors, d.PacketGapMinutes, d.NeighborsStaleHours, d.OfflineCap)
	desc := routeDescriptions()["GET /api/config/client"].Description
	if !strings.Contains(desc, want) {
		i := strings.Index(desc, "the defaults ")
		if i < 0 {
			t.Fatalf("GET /api/config/client description states no observerScore defaults, want %q", want)
		}
		t.Fatalf("GET /api/config/client description says %q, want %q", desc[i:min(len(desc), i+len(want))], want)
	}
}

func keysOfRaw(m map[string]json.RawMessage) []string {
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	return out
}
