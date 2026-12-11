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
// of /api/config/client. Always served, resolved: on by default for
// 12-01..01-06; enabled:false is the operator's kill switch; a bad date
// logs one warning and keeps the default.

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

func TestSeasonalConfigDefaults(t *testing.T) {
	want := SeasonalClientConfig{Enabled: true, From: "12-01", To: "01-06"}
	for name, body := range map[string]string{
		"no config.json": "",
		"no live block":  `{}`,
		"empty seasonal": `{"live":{"seasonal":{}}}`,
	} {
		got, logs := seasonalClientFor(t, body)
		if got != want {
			t.Errorf("%s: got %+v, want %+v", name, got, want)
		}
		if n := seasonalWarnings(logs); n != 0 {
			t.Errorf("%s: %d warnings: %s", name, n, logs)
		}
	}
}

func TestSeasonalConfigKillSwitchAndWindow(t *testing.T) {
	got, _ := seasonalClientFor(t, `{"live":{"seasonal":{"enabled":false,"from":"11-20","to":"01-02"}}}`)
	if got != (SeasonalClientConfig{Enabled: false, From: "11-20", To: "01-02"}) {
		t.Fatalf("got %+v", got)
	}
}

func TestSeasonalConfigInvalidValuesWarnOnce(t *testing.T) {
	got, logs := seasonalClientFor(t, `{"live":{"seasonal":{"enabled":"no","from":"13-01","to":"02-30"}}}`)
	if got != (SeasonalClientConfig{Enabled: true, From: "12-01", To: "01-06"}) {
		t.Fatalf("got %+v", got)
	}
	if n := seasonalWarnings(logs); n != 3 {
		t.Fatalf("want 3 warnings, got %d: %s", n, logs)
	}
}

func TestSeasonalConfigCanonicalKeysOnly(t *testing.T) {
	// A case variant of the gate is ignored (#884): it stays on.
	got, _ := seasonalClientFor(t, `{"live":{"seasonal":{"Enabled":false}}}`)
	if !got.Enabled {
		t.Fatalf("a case-variant key switched it off: %+v", got)
	}
}

func TestSeasonalMonthDay(t *testing.T) {
	for s, ok := range map[string]bool{"12-01": true, "01-06": true, "02-29": true, "02-30": false,
		"00-10": false, "1-06": false, "12-1": false, "12/01": false, "": false} {
		if validSeasonalMonthDay(s) != ok {
			t.Errorf("%q: want %v", s, ok)
		}
	}
}
