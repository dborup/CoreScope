package main

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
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
	if got := brandingLogosFrom(func(k string) any { return cfg.Branding[k] }); got.LogoURL != "/brand/light.svg" || got.LogoURLDark != "/brand/dark.svg" {
		t.Fatalf("brandingLogosFrom = %+v", got)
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

// The site document carries data-brand-logo on <html> exactly when the
// branding config (config.json, theme.json over it) names a usable logo, so
// Home knows at its first paint whether to wait for the logo or show the
// CoreScope SVG at once (PR #1358 review F1).
func TestBrandingLogo_IndexStamp(t *testing.T) {
	cases := []struct {
		name  string
		cfg   map[string]interface{}
		theme string // theme.json, "" = none
		stamp bool
	}{
		{"none", nil, "", false},
		{"siteName only", map[string]interface{}{"siteName": "Test Mesh"}, "", false},
		{"logoUrl", map[string]interface{}{"logoUrl": "/brand/light.svg"}, "", true},
		{"logoUrlDark only", map[string]interface{}{"logoUrlDark": "/brand/dark.svg"}, "", true},
		{"blank and number", map[string]interface{}{"logoUrl": "  ", "logoUrlDark": 42.0}, "", false},
		{"theme.json adds one", nil, `{"branding":{"logoUrl":"/brand/t.svg"}}`, true},
		{"theme.json null wins, as in /api/config/theme", map[string]interface{}{"logoUrl": "/brand/light.svg"}, `{"branding":{"logoUrl":null}}`, false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			if tc.theme != "" {
				if err := os.WriteFile(filepath.Join(dir, "theme.json"), []byte(tc.theme), 0o600); err != nil {
					t.Fatal(err)
				}
			}
			cfg := &Config{Port: 3000, Branding: tc.cfg}
			og := ogMetaFromConfig(cfg, "../../public", dir)
			h := spaHandler("../../public", http.FileServer(http.Dir("../../public")), og)
			for _, path := range []string{"/", "/nodes"} { // the site and the SPA fallback
				w := httptest.NewRecorder()
				h.ServeHTTP(w, httptest.NewRequest("GET", path, nil))
				body, _ := io.ReadAll(w.Body)
				got := strings.Contains(string(body), `<html data-brand-logo lang="en">`)
				if got != tc.stamp {
					t.Errorf("%s: data-brand-logo stamped = %v, want %v", path, got, tc.stamp)
				}
				if n := strings.Count(string(body), "data-brand-logo"); n > 1 {
					t.Errorf("%s: %d stamps", path, n)
				}
			}
			// Served branding agrees with the stamp.
			served := themeBrandingIn(t, cfg, dir)
			_, l := served["logoUrl"].(string)
			_, d := served["logoUrlDark"].(string)
			if (l && strings.TrimSpace(served["logoUrl"].(string)) != "") || d {
				if !tc.stamp {
					t.Errorf("served a logo %v but the document is not stamped", served)
				}
			} else if tc.stamp {
				t.Errorf("stamped, but /api/config/theme serves no logo: %v", served)
			}
		})
	}
}

// themeBrandingIn is themeBranding with theme.json read from dir.
func themeBrandingIn(t *testing.T, cfg *Config, dir string) map[string]interface{} {
	t.Helper()
	db := setupTestDB(t) // before the chdir: it may resolve paths
	srv := NewServer(db, cfg, NewHub())
	router := mux.NewRouter()
	srv.RegisterRoutes(router)
	t.Chdir(dir) // handleConfigTheme reads ./theme.json
	w := httptest.NewRecorder()
	router.ServeHTTP(w, httptest.NewRequest("GET", "/api/config/theme", nil))
	var body ThemeResponse
	if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil {
		t.Fatalf("decode: %v", err)
	}
	return body.Branding
}

func TestStampBrandLogo(t *testing.T) {
	for in, want := range map[string]string{
		"<!DOCTYPE html>\n<html lang=\"en\"><head>": "<!DOCTYPE html>\n<html data-brand-logo lang=\"en\"><head>",
		"<html><body>":              "<html data-brand-logo><body>",
		"<htmlx><html lang=\"da\">": "<htmlx><html data-brand-logo lang=\"da\">",
		"no element":                "no element",
	} {
		if got := stampBrandLogo(in); got != want {
			t.Errorf("stampBrandLogo(%q) = %q, want %q", in, got, want)
		}
	}
}
