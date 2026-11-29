package areacard

import (
	"image/color"
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"testing"

	"github.com/meshcore-analyzer/cardkit"
)

// The shipped palette is the customizer's default preset (customize-v2.js).
func TestDefaultPaletteMatchesFrontend(t *testing.T) {
	js, err := os.ReadFile(filepath.Join("..", "..", "public", "customize-v2.js"))
	if err != nil {
		t.Fatal(err)
	}
	preset := regexp.MustCompile(`(?s)\bdefault: \{.*?\btheme: \{(.*?)\},\s*themeDark: \{(.*?)\}`).FindSubmatch(js)
	if preset == nil {
		t.Fatal("default preset not found in customize-v2.js")
	}
	for _, dark := range []bool{false, true} {
		pal := DefaultPalette(dark)
		section := preset[1]
		if dark {
			section = preset[2]
		}
		for _, f := range fields(&pal) {
			m := regexp.MustCompile(`\b` + f.Key + `: '([^']+)'`).FindSubmatch(section)
			if m == nil {
				t.Fatalf("key %s not in the default preset", f.Key)
			}
			c, ok := cardkit.ParseCSSColor(string(m[1]))
			if !ok || c != *f.C {
				t.Errorf("dark=%v %s: card %v, preset %s", dark, f.Key, *f.C, m[1])
			}
		}
	}
}

// theme.json is merged as the browser merges it, and bad values are
// reported by key, never by value.
func TestResolveTheme(t *testing.T) {
	th := loadOperatorTheme(t)
	light, bad := ResolveTheme(th.Theme, th.ThemeDark, false)
	if len(bad) != 0 {
		t.Fatalf("bad %v", bad)
	}
	dark, _ := ResolveTheme(th.Theme, th.ThemeDark, true)
	want := func(s string) color.NRGBA { c, _ := cardkit.ParseCSSColor(s); return c }
	for _, c := range []struct {
		name      string
		got, want color.NRGBA
	}{
		{"light accent", light.Accent, want("#c2410c")},
		{"dark accent", dark.Accent, want("#fb923c")},
		{"dark background", dark.Background, want("#1a0f08")},
		{"light textMuted", light.TextMuted, want("#6b5344")},
	} {
		if c.got != c.want {
			t.Errorf("%s: %v, want %v", c.name, c.got, c.want)
		}
	}
	_, bad = ResolveTheme(map[string]string{"accent": "red", "nope": "#fff"}, map[string]string{"text": "url(x)"}, true)
	if !reflect.DeepEqual(bad, []string{"accent", "text"}) {
		t.Errorf("bad %v", bad)
	}
}
