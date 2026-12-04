package main

import (
	"encoding/json"
	"strings"
	"testing"
)

// #1130: the recommended flood advert interval may be a range
// (nodes.recommendedAdverts.floodIntervalMinHours / floodIntervalMaxHours,
// e.g. 47-84 h). The single floodIntervalHours keeps working and means
// min = max; both bounds are whole hours in the firmware's 3-168
// (MeshCore src/helpers/CommonCLI.cpp), min <= max, and 0 ("off") exists
// only in the single-value form. Old and new fields together are a
// warning, and the range wins.

// rangeWarnings counts the log lines about the range or the old/new clash.
func rangeWarnings(logged string) int {
	n := 0
	for _, l := range strings.Split(logged, "\n") {
		if strings.Contains(l, "floodIntervalMinHours") || strings.Contains(l, "floodIntervalMaxHours") {
			n++
		}
	}
	return n
}

type floodRec struct{ single, lo, hi int }

func resolvedFlood(t *testing.T, cfg *Config) floodRec {
	t.Helper()
	if cfg.RecommendedAdverts == nil {
		t.Fatal("recommendedAdverts not resolved")
	}
	r := cfg.RecommendedAdverts
	return floodRec{r.FloodIntervalHours, r.FloodIntervalMinHours, r.FloodIntervalMaxHours}
}

func TestRecommendedAdvertsFloodRangeAccepted1130(t *testing.T) {
	cases := []struct {
		name, members string
		want          floodRec
	}{
		{"defaults: 47 = 47-47", ``, floodRec{47, 47, 47}},
		{"old field only: min = max", `,"floodIntervalHours":66`, floodRec{66, 66, 66}},
		{"old field 0 (off)", `,"floodIntervalHours":0`, floodRec{0, 0, 0}},
		{"range 47-84", `,"floodIntervalMinHours":47,"floodIntervalMaxHours":84`, floodRec{47, 47, 84}},
		{"range min = max", `,"floodIntervalMinHours":66,"floodIntervalMaxHours":66`, floodRec{66, 66, 66}},
		{"range at the firmware bounds 3-168", `,"floodIntervalMinHours":3,"floodIntervalMaxHours":168`, floodRec{3, 3, 168}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			cfg, logged := loadConfigLogged(t, `{"nodes":{"recommendedAdverts":{"enabled":true`+tc.members+`}}}`)
			if strings.Contains(logged, "recommendedAdverts") {
				t.Fatalf("a valid config logged a warning:\n%s", logged)
			}
			if got := resolvedFlood(t, cfg); got != tc.want {
				t.Fatalf("flood %+v, want %+v", got, tc.want)
			}
		})
	}
}

// Old and new together: one warning naming both, and the range wins, also
// when the old value is itself out of range.
func TestRecommendedAdvertsFloodOldAndNewBothSet1130(t *testing.T) {
	for _, old := range []string{"66", "47", "0", "200"} {
		t.Run(old, func(t *testing.T) {
			cfg, logged := loadConfigLogged(t, `{"nodes":{"recommendedAdverts":{"enabled":true,"floodIntervalHours":`+old+`,"floodIntervalMinHours":47,"floodIntervalMaxHours":84}}}`)
			if got := resolvedFlood(t, cfg); got != (floodRec{47, 47, 84}) {
				t.Fatalf("flood %+v, want the range 47-84", got)
			}
			if n := rangeWarnings(logged); n != 1 || !strings.Contains(logged, "both set") || !strings.Contains(logged, "47-84") {
				t.Fatalf("want one both-set warning naming 47-84, got %d:\n%s", n, logged)
			}
		})
	}
}

// An unusable range logs one warning and is ignored as a whole: the single
// floodIntervalHours applies when set, else the default 47.
func TestRecommendedAdvertsFloodBadRangeIgnored1130(t *testing.T) {
	cases := []struct{ name, members string }{
		{"min > max", `"floodIntervalMinHours":84,"floodIntervalMaxHours":47`},
		{"min only", `"floodIntervalMinHours":47`},
		{"max only", `"floodIntervalMaxHours":84`},
		{"min below 3", `"floodIntervalMinHours":2,"floodIntervalMaxHours":84`},
		{"max above 168", `"floodIntervalMinHours":47,"floodIntervalMaxHours":169`},
		{"min 0: off only in the single form", `"floodIntervalMinHours":0,"floodIntervalMaxHours":84`},
		{"both 0", `"floodIntervalMinHours":0,"floodIntervalMaxHours":0`},
		{"fraction", `"floodIntervalMinHours":47.5,"floodIntervalMaxHours":84`},
		{"string", `"floodIntervalMinHours":"47","floodIntervalMaxHours":84`},
		{"null", `"floodIntervalMinHours":null,"floodIntervalMaxHours":84`},
	}
	for _, tc := range cases {
		for _, old := range []struct {
			member string
			want   floodRec
		}{{``, floodRec{47, 47, 47}}, {`"floodIntervalHours":24,`, floodRec{24, 24, 24}}} {
			t.Run(tc.name+"/"+old.member, func(t *testing.T) {
				cfg, logged := loadConfigLogged(t, `{"nodes":{"recommendedAdverts":{"enabled":true,`+old.member+tc.members+`}}}`)
				if got := resolvedFlood(t, cfg); got != old.want {
					t.Fatalf("flood %+v, want %+v", got, old.want)
				}
				if n := rangeWarnings(logged); n != 1 || strings.Contains(logged, "both set") {
					t.Fatalf("want exactly one range warning, got %d:\n%s", n, logged)
				}
				fallback := "the default 47"
				if old.member != "" {
					fallback = "floodIntervalHours 24"
				}
				if !strings.Contains(logged, fallback) {
					t.Fatalf("the warning does not say it uses %s:\n%s", fallback, logged)
				}
				if c := clientRecommendedAdverts(t, `{"nodes":{"recommendedAdverts":{"enabled":true,`+old.member+tc.members+`}}}`); c == nil ||
					c.FloodIntervalMinHours != old.want.lo || c.FloodIntervalMaxHours != old.want.hi {
					t.Fatalf("/api/config/client ships %+v, want %+v", c, old.want)
				}
			})
		}
	}
}

// The client block carries min and max under exactly these names, and
// floodIntervalHours (the lower bound, 0 = off) for the single-value form.
func TestRecommendedAdvertsFloodRangeClientShape1130(t *testing.T) {
	body, _ := clientConfigFor(t, `{"nodes":{"recommendedAdverts":{"enabled":true,"floodIntervalMinHours":47,"floodIntervalMaxHours":84}}}`)
	var resp struct {
		Nodes struct {
			RecommendedAdverts map[string]interface{} `json:"recommendedAdverts"`
		} `json:"nodes"`
	}
	if err := json.Unmarshal([]byte(body), &resp); err != nil {
		t.Fatal(err)
	}
	ra := resp.Nodes.RecommendedAdverts
	if ra["floodIntervalMinHours"] != 47.0 || ra["floodIntervalMaxHours"] != 84.0 || ra["floodIntervalHours"] != 47.0 {
		t.Fatalf("recommendedAdverts = %v, want floodIntervalMinHours 47, floodIntervalMaxHours 84, floodIntervalHours 47", ra)
	}
	// The single-value form ships min = max.
	c := clientRecommendedAdverts(t, `{"nodes":{"recommendedAdverts":{"enabled":true,"floodIntervalHours":66}}}`)
	if c == nil || c.FloodIntervalMinHours != 66 || c.FloodIntervalMaxHours != 66 {
		t.Fatalf("single form ships %+v, want min = max = 66", c)
	}
}

// The OpenAPI entry of /api/config/client documents the range.
func TestRecommendedAdvertsFloodRangeOpenAPI1130(t *testing.T) {
	d := routeDescriptions()["GET /api/config/client"].Description
	for _, want := range []string{"nodes.recommendedAdverts", "floodIntervalMinHours", "floodIntervalMaxHours"} {
		if !strings.Contains(d, want) {
			t.Fatalf("GET /api/config/client description does not mention %s: %s", want, d)
		}
	}
}

// config.example.json documents the range keys and still loads quietly.
func TestRecommendedAdvertsFloodRangeExampleComment1130(t *testing.T) {
	ra := exampleRecommendedAdverts(t)
	comment, _ := ra["_comment"].(string)
	for _, want := range []string{"floodIntervalMinHours", "floodIntervalMaxHours", "3-168"} {
		if !strings.Contains(comment, want) {
			t.Fatalf("the example comment does not mention %s: %s", want, comment)
		}
	}
}
