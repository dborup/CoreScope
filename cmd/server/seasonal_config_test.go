package main

import (
	"bytes"
	"encoding/json"
	"log"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
)

// Live seasonal overlay: config.json live.seasonal → the `seasonal` block
// of /api/config/client. Always served, resolved: off unless enabled is
// true; a non-boolean logs one warning and stays off; the old from/to keys
// are ignored with one warning, never an error.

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
		if got != (SeasonalClientConfig{}) {
			t.Errorf("%s: got %+v, want off", name, got)
		}
		if n := seasonalWarnings(logs); n != 0 {
			t.Errorf("%s: %d warnings: %s", name, n, logs)
		}
	}
	if (*Config)(nil).seasonalClientConfig().Enabled || (&Config{}).seasonalClientConfig().Enabled {
		t.Fatal("a Config without LoadConfig must be off")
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
