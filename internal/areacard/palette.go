package areacard

import (
	"image/color"

	"github.com/meshcore-analyzer/cardkit"
)

// Palette is every colour the area card uses, under the theme.json and
// customizer keys (customize-v2.js THEME_CSS_MAP). The map's sea and land
// tones are not keys of their own: they are the background tinted with
// accent (sea) and textMuted (land), so an operator theme recolours them
// too.
type Palette struct {
	Background, Text, TextMuted, Border, Accent color.NRGBA
}

// fields maps each theme/themeDark key to its field, in a fixed order.
func fields(p *Palette) []cardkit.ColorField {
	return []cardkit.ColorField{
		{Key: "background", C: &p.Background}, {Key: "text", C: &p.Text}, {Key: "textMuted", C: &p.TextMuted},
		{Key: "border", C: &p.Border}, {Key: "accent", C: &p.Accent},
	}
}

// DefaultPalette is the shipped palette, the customizer's default preset.
// TestDefaultPaletteMatchesFrontend pins every value to customize-v2.js.
func DefaultPalette(dark bool) Palette {
	type token struct{ light, dark string }
	vals := []token{
		{"#f4f5f7", "#0f0f23"}, {"#1a1a2e", "#e2e8f0"}, {"#5b6370", "#a8b8cc"},
		{"#e2e5ea", "#334155"}, {"#4a9eff", "#4a9eff"},
	}
	var p Palette
	for i, f := range fields(&p) {
		v := vals[i].light
		if dark {
			v = vals[i].dark
		}
		*f.C, _ = cardkit.ParseCSSColor(v)
	}
	return p
}

// ResolveTheme is the palette the browser shows for one mode: theme and
// themeDark merged as the browser merges them (cardkit.MergeTheme). Each
// known key that parses replaces the shipped default; bad lists the keys
// whose value did not parse, never the values.
func ResolveTheme(theme, themeDark map[string]string, dark bool) (Palette, []string) {
	p := DefaultPalette(dark)
	bad := cardkit.ResolveColors(cardkit.MergeTheme(theme, themeDark, dark), fields(&p))
	return p, bad
}

// Tints over the background, as alpha (0..255).
const (
	seaTint     = 20 // accent
	foreignTint = 26 // textMuted
	danishTint  = 52 // textMuted
	areaFill    = 72 // accent
)

func tint(c color.NRGBA, a uint8) color.NRGBA {
	c.A = a
	return c
}
