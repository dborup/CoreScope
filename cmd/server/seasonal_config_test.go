package main

import (
	"bytes"
	"encoding/json"
	"log"
	"net/http/httptest"
	"os"
	"strings"
	"testing"

	"github.com/meshcore-analyzer/configkey"
)

// Live seasonal overlay: config.json live.seasonal → the `seasonal` block
// of /api/config/client. Always served, resolved: off unless enabled is
// true; a non-boolean logs one warning and stays off; the old from/to keys
// are ignored with one warning, never an error. minGapMinutes and minHopKm
// are always served: the default when missing or not a number (one warning
// for the latter), clamped to their bounds with one warning.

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

func TestSeasonalConfigDefaultsOff(t *testing.T) {
	for name, body := range map[string]string{
		"no config.json": "",
		"no live block":  `{}`,
		"empty seasonal": `{"live":{"seasonal":{}}}`,
	} {
		got, logs := seasonalClientFor(t, body)
		if got != (SeasonalClientConfig{MinGapMinutes: 10, MinHopKm: 100}) {
			t.Errorf("%s: got %+v, want off with the default frequency", name, got)
		}
		if n := seasonalWarnings(logs); n != 0 {
			t.Errorf("%s: %d warnings: %s", name, n, logs)
		}
	}
	for _, c := range []*Config{nil, {}} {
		if got := c.seasonalClientConfig(); got != (SeasonalClientConfig{MinGapMinutes: 10, MinHopKm: 100}) {
			t.Fatalf("a Config without LoadConfig must be off with the default frequency: %+v", got)
		}
	}
}

func TestSeasonalConfigEnabled(t *testing.T) {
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
}

func TestSeasonalConfigInvalidEnabledWarnsOnceAndStaysOff(t *testing.T) {
	for _, v := range []string{`"true"`, `1`, `"yes"`} {
		got, logs := seasonalClientFor(t, `{"live":{"seasonal":{"enabled":`+v+`}}}`)
		if got.Enabled {
			t.Errorf("enabled %s switched it on", v)
		}
		if n := seasonalWarnings(logs); n != 1 {
			t.Errorf("enabled %s: want 1 warning, got %d: %s", v, n, logs)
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
	w := httptest.NewRecorder()
	_, router := setupTestServer(t)
	router.ServeHTTP(w, httptest.NewRequest("GET", "/api/config/client", nil))
	if strings.Contains(w.Body.String(), `"from"`) {
		t.Fatalf("the served block still carries from: %s", w.Body.String())
	}
}

func TestSeasonalConfigCanonicalKeysOnly(t *testing.T) {
	// A case variant of the gate is ignored (#884): it stays off.
	got, _ := seasonalClientFor(t, `{"live":{"seasonal":{"Enabled":true}}}`)
	if got.Enabled {
		t.Fatalf("a case-variant key switched it on: %+v", got)
	}
}

func TestSeasonalConfigFrequencyServed(t *testing.T) {
	got, logs := seasonalClientFor(t, `{"live":{"seasonal":{"enabled":true,"minGapMinutes":5,"minHopKm":60}}}`)
	if got != (SeasonalClientConfig{Enabled: true, MinGapMinutes: 5, MinHopKm: 60}) {
		t.Fatalf("got %+v", got)
	}
	if n := seasonalWarnings(logs); n != 0 {
		t.Fatalf("%d warnings: %s", n, logs)
	}
	// Both keys are in the served JSON next to enabled.
	srv, router := setupTestServer(t)
	srv.cfg = &Config{Seasonal: &got}
	w := httptest.NewRecorder()
	router.ServeHTTP(w, httptest.NewRequest("GET", "/api/config/client", nil))
	if !strings.Contains(w.Body.String(), `"seasonal":{"enabled":true,"minGapMinutes":5,"minHopKm":60}`) {
		t.Fatalf("served block: %s", w.Body.String())
	}
}

func TestSeasonalConfigFractionalMinutes(t *testing.T) {
	for body, want := range map[string]float64{
		`{"live":{"seasonal":{"minGapMinutes":0.5}}}`:  0.5,
		`{"live":{"seasonal":{"minGapMinutes":2.25}}}`: 2.25,
		`{"live":{"seasonal":{"minGapMinutes":120}}}`:  120,
	} {
		got, logs := seasonalClientFor(t, body)
		if got.MinGapMinutes != want || got.MinHopKm != 100 {
			t.Errorf("%s: got %+v", body, got)
		}
		if n := seasonalWarnings(logs); n != 0 {
			t.Errorf("%s: %d warnings: %s", body, n, logs)
		}
	}
}

func TestSeasonalConfigFrequencyClampedWithOneWarning(t *testing.T) {
	for _, tc := range []struct {
		body       string
		gap, hopKm float64
	}{
		{`{"live":{"seasonal":{"minGapMinutes":0.1}}}`, 0.5, 100},
		{`{"live":{"seasonal":{"minGapMinutes":0}}}`, 0.5, 100},
		{`{"live":{"seasonal":{"minGapMinutes":-3}}}`, 0.5, 100},
		{`{"live":{"seasonal":{"minGapMinutes":121}}}`, 120, 100},
		{`{"live":{"seasonal":{"minGapMinutes":1e9}}}`, 120, 100},
		{`{"live":{"seasonal":{"minHopKm":19.9}}}`, 10, 20},
		{`{"live":{"seasonal":{"minHopKm":5000}}}`, 10, 1000},
	} {
		got, logs := seasonalClientFor(t, tc.body)
		if got.MinGapMinutes != tc.gap || got.MinHopKm != tc.hopKm || got.Enabled {
			t.Errorf("%s: got %+v, want gap %g hop %g", tc.body, got, tc.gap, tc.hopKm)
		}
		if n := seasonalWarnings(logs); n != 1 {
			t.Errorf("%s: want 1 warning, got %d: %s", tc.body, n, logs)
		}
	}
	// Both out of range: one warning each.
	got, logs := seasonalClientFor(t, `{"live":{"seasonal":{"minGapMinutes":0.01,"minHopKm":1}}}`)
	if got.MinGapMinutes != 0.5 || got.MinHopKm != 20 {
		t.Errorf("both low: got %+v", got)
	}
	if n := seasonalWarnings(logs); n != 2 {
		t.Errorf("both low: want 2 warnings, got %d: %s", n, logs)
	}
}

func TestSeasonalConfigFrequencyWrongTypeWarnsOnceAndKeepsDefault(t *testing.T) {
	for _, v := range []string{`"5"`, `true`, `null`, `[5]`, `{"m":5}`} {
		got, logs := seasonalClientFor(t, `{"live":{"seasonal":{"enabled":true,"minGapMinutes":`+v+`,"minHopKm":`+v+`}}}`)
		if got != (SeasonalClientConfig{Enabled: true, MinGapMinutes: 10, MinHopKm: 100}) {
			t.Errorf("%s: got %+v, want the defaults", v, got)
		}
		if n := seasonalWarnings(logs); n != 2 || strings.Count(logs, "not a number") != 2 {
			t.Errorf("%s: want one warning per key, got %d: %s", v, n, logs)
		}
	}
}

func TestSeasonalConfigFrequencyMissingKeepsDefault(t *testing.T) {
	for body, want := range map[string]SeasonalClientConfig{
		`{"live":{"seasonal":{"enabled":true,"minHopKm":50}}}`:      {Enabled: true, MinGapMinutes: 10, MinHopKm: 50},
		`{"live":{"seasonal":{"enabled":true,"minGapMinutes":15}}}`: {Enabled: true, MinGapMinutes: 15, MinHopKm: 100},
		// A case variant is not the key (#884): it is missing (configkey
		// reports it as ignored; no frequency warning).
		`{"live":{"seasonal":{"MinGapMinutes":1,"minhopkm":30}}}`: {MinGapMinutes: 10, MinHopKm: 100},
	} {
		got, logs := seasonalClientFor(t, body)
		if got != want {
			t.Errorf("%s: got %+v, want %+v", body, got, want)
		}
		if n := seasonalWarnings(logs) - strings.Count(logs, configkey.IgnoredNote); n != 0 {
			t.Errorf("%s: %d seasonal warnings: %s", body, n, logs)
		}
	}
}
