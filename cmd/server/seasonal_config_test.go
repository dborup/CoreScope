package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"log"
	"net/http/httptest"
	"os"
	"strings"
	"testing"

	"github.com/meshcore-analyzer/configkey"
)

// Live seasonal overlay: config.json live.seasonal → the `seasonal` block
// of /api/config/client. Always served, resolved: off unless the master
// enabled is true; a non-boolean logs one warning and keeps the default;
// the old from/to keys are ignored with one warning, never an error.
// santa.* and snow.* are always served: the default when missing or of the
// wrong type (one warning for the latter), clamped to their bounds with one
// warning. The flat minGapMinutes/minHopKm of an earlier draft are read as
// santa.* with one warning.

func seasonalClientFor(t *testing.T, cfgJSON string) (SeasonalClientConfig, string) {
	t.Helper()
	dir := t.TempDir()
	if cfgJSON != "" {
		writeConfigFile(t, dir, "config.json", cfgJSON)
	}
	var buf bytes.Buffer
	log.SetOutput(&buf)
	cfg, err := LoadConfig(dir)
	log.SetOutput(os.Stderr)
	if err != nil {
		t.Fatal(err)
	}
	srv, router := setupTestServer(t)
	srv.cfg = cfg
	w := httptest.NewRecorder()
	router.ServeHTTP(w, httptest.NewRequest("GET", "/api/config/client", nil))
	if w.Code != 200 {
		t.Fatalf("/api/config/client: %d", w.Code)
	}
	var got struct {
		Seasonal *SeasonalClientConfig `json:"seasonal"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	if got.Seasonal == nil {
		t.Fatalf("no seasonal block in %s", w.Body.String())
	}
	return *got.Seasonal, buf.String()
}

func seasonalWarnings(logs string) int {
	return strings.Count(logs, "[config] live.seasonal.")
}

// seasonalDefaults is the block with every default (master off).
func seasonalDefaults() SeasonalClientConfig {
	return SeasonalClientConfig{
		Santa: SeasonalSantaConfig{Enabled: true, MinGapMinutes: 10, MinHopKm: 100},
		Snow:  SeasonalSnowConfig{Mode: "activity", FlakesPerPacket: 2, BaseRate: 2, MaxFlakes: 150},
	}
}

func TestSeasonalConfigDefaultsOff(t *testing.T) {
	for name, body := range map[string]string{
		"no config.json": "",
		"no live block":  `{}`,
		"empty seasonal": `{"live":{"seasonal":{}}}`,
		"empty children": `{"live":{"seasonal":{"santa":{},"snow":{}}}}`,
	} {
		got, logs := seasonalClientFor(t, body)
		if got != seasonalDefaults() {
			t.Errorf("%s: got %+v, want the defaults", name, got)
		}
		if n := seasonalWarnings(logs); n != 0 {
			t.Errorf("%s: %d warnings: %s", name, n, logs)
		}
	}
	for _, c := range []*Config{nil, {}} {
		if got := c.seasonalClientConfig(); got != seasonalDefaults() {
			t.Fatalf("a Config without LoadConfig must be the defaults: %+v", got)
		}
	}
}

func TestSeasonalConfigServedShape(t *testing.T) {
	srv, router := setupTestServer(t)
	srv.cfg = &Config{}
	w := httptest.NewRecorder()
	router.ServeHTTP(w, httptest.NewRequest("GET", "/api/config/client", nil))
	want := `"seasonal":{"enabled":false,"santa":{"enabled":true,"minGapMinutes":10,"minHopKm":100},` +
		`"snow":{"enabled":false,"mode":"activity","flakesPerPacket":2,"baseRate":2,"maxFlakes":150}}`
	if !strings.Contains(w.Body.String(), want) {
		t.Fatalf("served block: %s", w.Body.String())
	}
}

func TestSeasonalConfigMasterSwitch(t *testing.T) {
	for body, want := range map[string]bool{
		`{"live":{"seasonal":{"enabled":true}}}`:  true,
		`{"live":{"seasonal":{"enabled":false}}}`: false,
	} {
		got, logs := seasonalClientFor(t, body)
		if got.Enabled != want {
			t.Errorf("%s: got %+v", body, got)
		}
		if n := seasonalWarnings(logs); n != 0 {
			t.Errorf("%s: %d warnings: %s", body, n, logs)
		}
	}
	// Master off with both effects on: the effects' own switches are still
	// served as set; the master switch alone keeps the client from creating
	// anything (live.js, live-seasonal.js decide).
	got, _ := seasonalClientFor(t, `{"live":{"seasonal":{"enabled":false,"santa":{"enabled":true},"snow":{"enabled":true,"mode":"constant"}}}}`)
	if got.Enabled || !got.Santa.Enabled || !got.Snow.Enabled || got.Snow.Mode != "constant" {
		t.Fatalf("master off: got %+v", got)
	}
}

func TestSeasonalConfigEffectSwitches(t *testing.T) {
	got, logs := seasonalClientFor(t, `{"live":{"seasonal":{"enabled":true,"santa":{"enabled":false},"snow":{"enabled":true}}}}`)
	if !got.Enabled || got.Santa.Enabled || !got.Snow.Enabled {
		t.Fatalf("got %+v", got)
	}
	if n := seasonalWarnings(logs); n != 0 {
		t.Fatalf("%d warnings: %s", n, logs)
	}
}

func TestSeasonalConfigInvalidBooleansWarnOnceAndKeepDefault(t *testing.T) {
	for _, v := range []string{`"true"`, `1`, `"yes"`, `null`} {
		got, logs := seasonalClientFor(t, `{"live":{"seasonal":{"enabled":`+v+`,"santa":{"enabled":`+v+`},"snow":{"enabled":`+v+`}}}}`)
		if got.Enabled || !got.Santa.Enabled || got.Snow.Enabled {
			t.Errorf("%s: got %+v, want master off, santa on, snow off", v, got)
		}
		if n := strings.Count(logs, "is not true or false"); n != 3 || seasonalWarnings(logs) != 3 {
			t.Errorf("%s: want 3 warnings, got %d: %s", v, n, logs)
		}
	}
}

func TestSeasonalConfigOldWindowKeysIgnoredWithOneWarning(t *testing.T) {
	for body, want := range map[string]bool{
		`{"live":{"seasonal":{"enabled":true,"from":"12-01","to":"01-06"}}}`: true,
		`{"live":{"seasonal":{"enabled":false,"from":"11-20"}}}`:             false,
		`{"live":{"seasonal":{"to":"13-99"}}}`:                               false,
	} {
		got, logs := seasonalClientFor(t, body)
		if got.Enabled != want {
			t.Errorf("%s: got %+v", body, got)
		}
		if n := seasonalWarnings(logs); n != 1 || !strings.Contains(logs, "ignored") {
			t.Errorf("%s: want one 'ignored' warning, got %d: %s", body, n, logs)
		}
	}
}

func TestSeasonalConfigCanonicalKeysOnly(t *testing.T) {
	// A case variant of a gate is ignored (#884).
	got, _ := seasonalClientFor(t, `{"live":{"seasonal":{"Enabled":true,"snow":{"Enabled":true},"Santa":{"enabled":false}}}}`)
	if got.Enabled || got.Snow.Enabled || !got.Santa.Enabled {
		t.Fatalf("a case-variant key switched something: %+v", got)
	}
}

func TestSeasonalConfigValuesServed(t *testing.T) {
	got, logs := seasonalClientFor(t, `{"live":{"seasonal":{"enabled":true,`+
		`"santa":{"enabled":true,"minGapMinutes":2.25,"minHopKm":60},`+
		`"snow":{"enabled":true,"mode":"constant","flakesPerPacket":0,"baseRate":0.5,"maxFlakes":400}}}}`)
	want := SeasonalClientConfig{
		Enabled: true,
		Santa:   SeasonalSantaConfig{Enabled: true, MinGapMinutes: 2.25, MinHopKm: 60},
		Snow:    SeasonalSnowConfig{Enabled: true, Mode: "constant", FlakesPerPacket: 0, BaseRate: 0.5, MaxFlakes: 400},
	}
	if got != want {
		t.Fatalf("got %+v, want %+v", got, want)
	}
	if n := seasonalWarnings(logs); n != 0 {
		t.Fatalf("%d warnings: %s", n, logs)
	}
}

func TestSeasonalConfigClampedWithOneWarning(t *testing.T) {
	for _, tc := range []struct {
		body string
		want func(*SeasonalClientConfig)
	}{
		{`{"santa":{"minGapMinutes":0.1}}`, func(c *SeasonalClientConfig) { c.Santa.MinGapMinutes = 0.5 }},
		{`{"santa":{"minGapMinutes":-3}}`, func(c *SeasonalClientConfig) { c.Santa.MinGapMinutes = 0.5 }},
		{`{"santa":{"minGapMinutes":1e9}}`, func(c *SeasonalClientConfig) { c.Santa.MinGapMinutes = 120 }},
		{`{"santa":{"minHopKm":19.9}}`, func(c *SeasonalClientConfig) { c.Santa.MinHopKm = 20 }},
		{`{"santa":{"minHopKm":5000}}`, func(c *SeasonalClientConfig) { c.Santa.MinHopKm = 1000 }},
		{`{"snow":{"flakesPerPacket":-1}}`, func(c *SeasonalClientConfig) { c.Snow.FlakesPerPacket = 0 }},
		{`{"snow":{"flakesPerPacket":11}}`, func(c *SeasonalClientConfig) { c.Snow.FlakesPerPacket = 10 }},
		{`{"snow":{"flakesPerPacket":2.6}}`, func(c *SeasonalClientConfig) { c.Snow.FlakesPerPacket = 3 }},
		{`{"snow":{"baseRate":-0.5}}`, func(c *SeasonalClientConfig) { c.Snow.BaseRate = 0 }},
		{`{"snow":{"baseRate":99}}`, func(c *SeasonalClientConfig) { c.Snow.BaseRate = 10 }},
		{`{"snow":{"maxFlakes":5}}`, func(c *SeasonalClientConfig) { c.Snow.MaxFlakes = 20 }},
		{`{"snow":{"maxFlakes":1000}}`, func(c *SeasonalClientConfig) { c.Snow.MaxFlakes = 400 }},
	} {
		got, logs := seasonalClientFor(t, `{"live":{"seasonal":`+tc.body+`}}`)
		want := seasonalDefaults()
		tc.want(&want)
		if got != want {
			t.Errorf("%s: got %+v, want %+v", tc.body, got, want)
		}
		if n := seasonalWarnings(logs); n != 1 {
			t.Errorf("%s: want 1 warning, got %d: %s", tc.body, n, logs)
		}
	}
	// Two out of range: one warning each.
	got, logs := seasonalClientFor(t, `{"live":{"seasonal":{"santa":{"minGapMinutes":0.01},"snow":{"maxFlakes":1}}}}`)
	if got.Santa.MinGapMinutes != 0.5 || got.Snow.MaxFlakes != 20 {
		t.Errorf("two low: got %+v", got)
	}
	if n := seasonalWarnings(logs); n != 2 {
		t.Errorf("two low: want 2 warnings, got %d: %s", n, logs)
	}
}

func TestSeasonalConfigWrongTypeWarnsOnceAndKeepsDefault(t *testing.T) {
	for _, v := range []string{`"5"`, `true`, `null`, `[5]`, `{"m":5}`} {
		got, logs := seasonalClientFor(t, `{"live":{"seasonal":{"enabled":true,`+
			`"santa":{"minGapMinutes":`+v+`,"minHopKm":`+v+`},`+
			`"snow":{"flakesPerPacket":`+v+`,"baseRate":`+v+`,"maxFlakes":`+v+`}}}}`)
		want := seasonalDefaults()
		want.Enabled = true
		if got != want {
			t.Errorf("%s: got %+v, want the defaults", v, got)
		}
		if n := seasonalWarnings(logs); n != 5 || strings.Count(logs, "not a number") != 5 {
			t.Errorf("%s: want one warning per key, got %d: %s", v, n, logs)
		}
	}
}

func TestSeasonalConfigUnknownModeFallsBackToActivity(t *testing.T) {
	for _, v := range []string{`"Constant"`, `"blizzard"`, `""`, `1`, `null`, `true`} {
		got, logs := seasonalClientFor(t, `{"live":{"seasonal":{"snow":{"enabled":true,"mode":`+v+`}}}}`)
		if got.Snow.Mode != "activity" || !got.Snow.Enabled {
			t.Errorf("mode %s: got %+v", v, got.Snow)
		}
		if n := seasonalWarnings(logs); n != 1 || !strings.Contains(logs, "snow.mode") {
			t.Errorf("mode %s: want 1 warning, got %d: %s", v, n, logs)
		}
	}
	got, logs := seasonalClientFor(t, `{"live":{"seasonal":{"snow":{"mode":"constant"}}}}`)
	if got.Snow.Mode != "constant" || seasonalWarnings(logs) != 0 {
		t.Fatalf("constant: got %+v: %s", got.Snow, logs)
	}
}

func TestSeasonalConfigFlatKeysMigrateWithOneWarning(t *testing.T) {
	for _, tc := range []struct {
		body       string
		gap, hopKm float64
		warnings   int
	}{
		// Both flat keys: read as santa.*, one migration warning.
		{`{"enabled":true,"minGapMinutes":5,"minHopKm":60}`, 5, 60, 1},
		{`{"minGapMinutes":15}`, 15, 100, 1},
		// A santa.* key wins over its flat twin; still one warning.
		{`{"minGapMinutes":5,"santa":{"minGapMinutes":20}}`, 20, 100, 1},
		// A flat key out of range: the migration warning and the clamp.
		{`{"minHopKm":5}`, 10, 20, 2},
	} {
		got, logs := seasonalClientFor(t, `{"live":{"seasonal":`+tc.body+`}}`)
		if got.Santa.MinGapMinutes != tc.gap || got.Santa.MinHopKm != tc.hopKm {
			t.Errorf("%s: got %+v, want gap %g hop %g", tc.body, got.Santa, tc.gap, tc.hopKm)
		}
		if n := seasonalWarnings(logs); n != tc.warnings || strings.Count(logs, "belong under live.seasonal.santa") != 1 {
			t.Errorf("%s: want %d warnings with one migration note, got %d: %s", tc.body, tc.warnings, n, logs)
		}
	}
	// The served block has no flat keys.
	got, _ := seasonalClientFor(t, `{"live":{"seasonal":{"minGapMinutes":5}}}`)
	b, _ := json.Marshal(got)
	if strings.Contains(string(b), `"seasonal":{"minGapMinutes"`) || strings.Count(string(b), "minGapMinutes") != 1 {
		t.Fatalf("served: %s", b)
	}
}

func TestSeasonalConfigMissingKeepsDefault(t *testing.T) {
	// A case variant is not the key (#884): it is missing (configkey reports
	// it as ignored; no value warning).
	got, logs := seasonalClientFor(t, `{"live":{"seasonal":{"santa":{"MinGapMinutes":1},"snow":{"maxflakes":30}}}}`)
	if got != seasonalDefaults() {
		t.Errorf("got %+v", got)
	}
	if n := seasonalWarnings(logs) - strings.Count(logs, configkey.IgnoredNote); n != 0 {
		t.Errorf("%d seasonal warnings: %s", n, logs)
	}
}

// #1305 N8: config.example.json and docs/user-guide/configuration.md state
// the defaults and bounds the code uses, key by key, so none of the three
// can drift alone.
func TestSeasonalExampleAndDocsMatchDefaults_1305(t *testing.T) {
	raw, err := os.ReadFile("../../config.example.json")
	if err != nil {
		t.Fatal(err)
	}
	var ex struct {
		Live struct {
			Seasonal SeasonalClientConfig `json:"seasonal"`
		} `json:"live"`
	}
	if err := json.Unmarshal(raw, &ex); err != nil {
		t.Fatal(err)
	}
	if def := defaultSeasonalClientConfig(); ex.Live.Seasonal != def {
		t.Fatalf("config.example.json live.seasonal %+v differs from the code defaults %+v", ex.Live.Seasonal, def)
	}

	doc, err := os.ReadFile("../../docs/user-guide/configuration.md")
	if err != nil {
		t.Fatal(err)
	}
	def := defaultSeasonalClientConfig()
	num := func(n seasonalNumber) (string, string) {
		return fmt.Sprintf("%g", n.def), fmt.Sprintf("%g to %g", n.lo, n.hi)
	}
	rows := []struct{ key, def, mention string }{
		{"enabled", fmt.Sprint(def.Enabled), ""},
		{"santa.enabled", fmt.Sprint(def.Santa.Enabled), ""},
		{"snow.enabled", fmt.Sprint(def.Snow.Enabled), ""},
		{"snow.mode", `"` + def.Snow.Mode + `"`, `"` + seasonalSnowConstant + `"`},
	}
	for _, n := range []struct {
		key string
		n   seasonalNumber
	}{
		{"santa.minGapMinutes", seasonalMinGapMinutes}, {"santa.minHopKm", seasonalMinHopKm},
		{"snow.flakesPerPacket", seasonalFlakesPerPacket}, {"snow.baseRate", seasonalBaseRate},
		{"snow.maxFlakes", seasonalMaxFlakes},
	} {
		d, bounds := num(n.n)
		rows = append(rows, struct{ key, def, mention string }{n.key, d, bounds})
	}
	lines := strings.Split(string(doc), "\n")
	for _, r := range rows {
		prefix := "| `live.seasonal." + r.key + "` | `" + r.def + "` |"
		found := ""
		for _, l := range lines {
			if strings.HasPrefix(l, prefix) {
				found = l
				break
			}
		}
		if found == "" {
			t.Errorf("configuration.md has no row starting %q", prefix)
			continue
		}
		if r.mention != "" && !strings.Contains(found, r.mention) {
			t.Errorf("configuration.md row for live.seasonal.%s does not state %q: %s", r.key, r.mention, found)
		}
	}
}
