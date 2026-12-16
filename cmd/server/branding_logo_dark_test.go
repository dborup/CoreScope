package main

import (
	"encoding/json"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"

	"github.com/gorilla/mux"
)

// branding.logoUrlDark: a deployment's own logo for the dark theme, read from
// config.json and served by /api/config/theme with the rest of branding.

func themeBranding(t *testing.T, cfg *Config) map[string]interface{} {
	t.Helper()
	db := setupTestDB(t)
	srv := NewServer(db, cfg, NewHub())
	router := mux.NewRouter()
	srv.RegisterRoutes(router)
	w := httptest.NewRecorder()
	router.ServeHTTP(w, httptest.NewRequest("GET", "/api/config/theme", nil))
	if w.Code != 200 {
		t.Fatalf("GET /api/config/theme: %d", w.Code)
	}
	var body ThemeResponse
	if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil {
		t.Fatalf("decode: %v", err)
	}
	return body.Branding
}

func TestBrandingLogoDark_LoadedAndServed(t *testing.T) {
	dir := t.TempDir()
	raw := `{"branding":{"siteName":"Test Mesh","logoUrl":" /brand/light.svg","logoUrlDark":"  /brand/dark.svg "}}`
	if err := os.WriteFile(filepath.Join(dir, "config.json"), []byte(raw), 0o600); err != nil {
		t.Fatal(err)
	}
	cfg, err := LoadConfig(dir)
	if err != nil {
		t.Fatalf("LoadConfig: %v", err)
	}
	if got := brandingLogos(cfg.Branding); got.LogoURL != "/brand/light.svg" || got.LogoURLDark != "/brand/dark.svg" {
		t.Fatalf("brandingLogos = %+v", got)
	}
	b := themeBranding(t, cfg)
	if b["logoUrlDark"] != "/brand/dark.svg" {
		t.Errorf("served logoUrlDark = %#v, want the trimmed /brand/dark.svg", b["logoUrlDark"])
	}
	if b["logoUrl"] != "/brand/light.svg" {
		t.Errorf("served logoUrl = %#v", b["logoUrl"])
	}
}

func TestBrandingLogoDark_AbsentOrUnusableIsNotServed(t *testing.T) {
	for name, v := range map[string]interface{}{
		"absent": nil, "number": 42.0, "object": map[string]interface{}{"x": "y"}, "blank": "   ",
	} {
		t.Run(name, func(t *testing.T) {
			br := map[string]interface{}{"logoUrl": "/brand/light.svg"}
			if v != nil {
				br["logoUrlDark"] = v
			}
			b := themeBranding(t, &Config{Port: 3000, Branding: br})
			if _, ok := b["logoUrlDark"]; ok {
				t.Errorf("logoUrlDark served as %#v, want it left out", b["logoUrlDark"])
			}
			if b["logoUrl"] != "/brand/light.svg" {
				t.Errorf("logoUrl changed: %#v", b["logoUrl"])
			}
		})
	}
}

func TestBrandingLogos_JSONTags(t *testing.T) {
	out, err := json.Marshal(BrandingLogos{LogoURL: "a", LogoURLDark: "b"})
	if err != nil {
		t.Fatal(err)
	}
	if string(out) != `{"logoUrl":"a","logoUrlDark":"b"}` {
		t.Errorf("BrandingLogos JSON = %s", out)
	}
}
