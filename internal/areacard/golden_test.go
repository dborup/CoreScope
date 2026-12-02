package areacard

import (
	"bytes"
	"encoding/json"
	"flag"
	"fmt"
	"image"
	"image/draw"
	"image/png"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

// go test -run TestGolden -update rewrites testdata/golden/. Each case is
// checked three ways, as the other cards' goldens are: its decoded pixels
// exactly, its PNG byte for byte under the toolchain that wrote it
// (testdata/golden/toolchain.txt, CI's; compress/flate output differs
// between Go versions), and its .runs.txt, every text run the card drew,
// line for line. Regenerate with CI's toolchain:
//
//	GOTOOLCHAIN=go1.27.1 go test -run TestGolden -update
var update = flag.Bool("update", false, "rewrite the golden files in testdata/golden")

type goldenCase struct {
	name     string
	in       AreaCardInput
	opt      Options
	operator bool // testdata/operator-theme.json instead of the shipped palette
	// want are text fragments that must appear, by run role; absent are
	// fragments no run of that role may contain ("" : no run of the role).
	want, absent map[string]string
	lightPNG     bool
}

// goldenCases are one per layer (#1030 M2 tests: "card layout golden tests
// per layer"), the research's three areas, the two largest regions, the
// card without counts, without a basemap, the smallest area and an
// operator palette.
func goldenCases(t testing.TB) []goldenCase {
	base := basemap(t)
	opt := Options{Site: "meshview.dk", Base: base}
	noCounts := fxLemvig(t)
	noCounts.Counts = nil
	chr := fxArea(t, "kommune", "0411")
	chr.Name, chr.Kind, chr.Counts = "Christiansø", "Outside the kommune division", &Counts{Repeaters: Count{1, 1}}
	fyn := fxArea(t, "landsdel", "218540")
	fyn.Kind, fyn.Counts = "Landsdel of Denmark", fxCounts()
	long := fxArea(t, "kommune", "0400")
	long.Name, long.Kind, long.Counts = "Bornholms Regionskommune", "Kommune in Region Hovedstaden", fxCounts()
	postLemvig := fxArea(t, "postnummer", "7620")
	postLemvig.Kind, postLemvig.Counts = "Postnummer in Denmark", fxCounts()
	kbhK := fxPostnrGroup(t, "København K")
	kbhK.Counts = fxCounts()
	return []goldenCase{
		{name: "kommune-lemvig", in: fxLemvig(t), opt: opt, lightPNG: true,
			want: map[string]string{"layer": "Kommune", "title": "Lemvig Kommune", "kind": "Kommune in Region Midtjylland",
				"heading": "Active / total", "label": "Repeaters | Companions | Room servers | Observers (24 h)",
				"value": "12 / 18 | 30 / 41 | 3 / 3 | 4 / 5", "site": "meshview.dk",
				"credit": "Indeholder data fra Klimadatastyrelsen, DAGI, november 2026, CC BY 4.0 — data bearbejdet | Made with Natural Earth"},
			absent: map[string]string{"label": "Sensors", "note": ""}},
		{name: "region-syddanmark", in: fxSyddanmark(t), opt: opt, lightPNG: true,
			want: map[string]string{"layer": "Region", "title": "Region Syddanmark", "label": "Room servers | Sensors | Observers (24 h)",
				"value": "140 / 162 | 201 / 388 | 9 / 14 | 2 / 3 | 17 / 21"}},
		{name: "kommune-vordingborg", in: fxVordingborg(t), opt: opt,
			want: map[string]string{"title": "Vordingborg Kommune"}},
		{name: "region-midtjylland", in: fxMidtjylland(t), opt: opt,
			want: map[string]string{"title": "Region Midtjylland"}},
		{name: "region-hovedstaden", in: fxHovedstaden(t), opt: opt,
			want: map[string]string{"title": "Region Hovedstaden"}},
		{name: "landsdel-fyn", in: fyn, opt: opt,
			want: map[string]string{"layer": "Landsdel", "title": "Landsdel Fyn"}},
		{name: "no-counts", in: noCounts, opt: opt,
			want:   map[string]string{"note": NoCountsNote},
			absent: map[string]string{"heading": "", "label": "", "value": ""}},
		{name: "christianso", in: chr, opt: opt,
			want: map[string]string{"title": "Christiansø", "value": "1 / 1 | 0 / 0"}},
		{name: "long-name", in: long, opt: opt,
			want: map[string]string{"title": "Bornholms Regionskommune"}},
		{name: "no-basemap", in: fxLemvig(t), opt: Options{Site: "meshview.dk"},
			absent: map[string]string{"credit": "Natural Earth"}},
		// #1030 M4: postnumre, clipped to land (#1032). 7620 Lemvig was a
		// ~60 km wedge into the North Sea; København K is the largest
		// street-postcode group (232 members, one card).
		{name: "postnummer-lemvig", in: postLemvig, opt: opt, lightPNG: true,
			want: map[string]string{"layer": "Postnummer", "title": "7620 Lemvig", "kind": "Postnummer in Denmark"}},
		{name: "postnummer-kobenhavn-k", in: kbhK, opt: opt,
			want: map[string]string{"layer": "Postnummer", "title": "1050–1473 København K", "kind": "Postnummer group in Denmark"}},
		{name: "operator-palette", in: fxLemvig(t), opt: opt, operator: true,
			want: map[string]string{"site": "meshview.dk"}},
	}
}

type operatorTheme struct {
	Theme     map[string]string `json:"theme"`
	ThemeDark map[string]string `json:"themeDark"`
}

func loadOperatorTheme(t testing.TB) operatorTheme {
	t.Helper()
	b, err := os.ReadFile(filepath.Join("testdata", "operator-theme.json"))
	if err != nil {
		t.Fatal(err)
	}
	var th operatorTheme
	if err := json.Unmarshal(b, &th); err != nil {
		t.Fatal(err)
	}
	return th
}

func optFor(t testing.TB, c goldenCase, dark bool) Options {
	opt := c.opt
	pal := DefaultPalette(dark)
	if c.operator {
		th := loadOperatorTheme(t)
		var bad []string
		pal, bad = ResolveTheme(th.Theme, th.ThemeDark, dark)
		if len(bad) != 0 {
			t.Fatalf("operator theme has bad keys %v", bad)
		}
	}
	opt.Palette = &pal
	return opt
}

func formatRuns(runs []textRun) string {
	var b strings.Builder
	for _, r := range runs {
		w := "regular"
		if r.Bold {
			w = "bold"
		}
		fmt.Fprintf(&b, "%-7s %2dpx %-7s x=%4d y=%3d w=%4d %s\n", r.Role, r.Size, w, r.X, r.Y, r.W, r.Text)
	}
	return b.String()
}

func runText(runs []textRun, role string) string {
	var parts []string
	for _, r := range runs {
		if r.Role == role {
			parts = append(parts, r.Text)
		}
	}
	return strings.Join(parts, " | ")
}

func hasRole(runs []textRun, role string) bool {
	for _, r := range runs {
		if r.Role == role {
			return true
		}
	}
	return false
}

func toRGBA(t testing.TB, b []byte) *image.RGBA {
	t.Helper()
	im, err := png.Decode(bytes.NewReader(b))
	if err != nil {
		t.Fatal(err)
	}
	out := image.NewRGBA(im.Bounds())
	draw.Draw(out, out.Rect, im, im.Bounds().Min, draw.Src)
	return out
}

// pixelDiff is a count and bounding box of the differing pixels.
func pixelDiff(a, b *image.RGBA) string {
	if a.Rect != b.Rect {
		return fmt.Sprintf("bounds %v vs %v", a.Rect, b.Rect)
	}
	n, box := 0, image.Rectangle{}
	for y := a.Rect.Min.Y; y < a.Rect.Max.Y; y++ {
		for x := a.Rect.Min.X; x < a.Rect.Max.X; x++ {
			if a.RGBAAt(x, y) != b.RGBAAt(x, y) {
				n++
				box = box.Union(image.Rect(x, y, x+1, y+1))
			}
		}
	}
	return fmt.Sprintf("%d pixels differ within %v", n, box)
}

func TestGolden(t *testing.T) {
	dir := filepath.Join("testdata", "golden")
	tcFile := filepath.Join(dir, "toolchain.txt")
	if *update {
		if err := os.WriteFile(tcFile, []byte(runtime.Version()+"\n"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	tc, err := os.ReadFile(tcFile)
	if err != nil {
		t.Fatal(err)
	}
	exactBytes := strings.TrimSpace(string(tc)) == runtime.Version()
	if !exactBytes {
		t.Logf("goldens were written by %s, this is %s: comparing pixels exactly, PNG bytes not", strings.TrimSpace(string(tc)), runtime.Version())
	}
	for _, c := range goldenCases(t) {
		for _, theme := range []string{"dark", "light"} {
			c, theme := c, theme
			t.Run(c.name+"-"+theme, func(t *testing.T) {
				img, tr, err := render(c.in, optFor(t, c, theme == "dark"))
				if err != nil {
					t.Fatal(err)
				}
				for role, want := range c.want {
					if got := runText(tr.runs, role); !strings.Contains(got, want) {
						t.Errorf("%s text %q does not contain %q", role, got, want)
					}
				}
				for role, no := range c.absent {
					got := runText(tr.runs, role)
					if no == "" && hasRole(tr.runs, role) || no != "" && strings.Contains(got, no) {
						t.Errorf("%s text %q must not contain %q", role, got, no)
					}
				}
				got, err := encode(img)
				if err != nil {
					t.Fatal(err)
				}
				gotRuns := formatRuns(tr.runs)
				base := filepath.Join(dir, c.name+"-"+theme)
				keepPNG := theme == "dark" || c.lightPNG
				if *update {
					if keepPNG {
						if err := os.WriteFile(base+".png", got, 0o644); err != nil {
							t.Fatal(err)
						}
					}
					if err := os.WriteFile(base+".runs.txt", []byte(gotRuns), 0o644); err != nil {
						t.Fatal(err)
					}
					return
				}
				wantRuns, err := os.ReadFile(base + ".runs.txt")
				if err != nil {
					t.Fatalf("%v (run with -update to create it)", err)
				}
				if gotRuns != string(wantRuns) {
					t.Errorf("text runs differ:\n--- want\n%s--- got\n%s", wantRuns, gotRuns)
				}
				if !keepPNG {
					return
				}
				want, err := os.ReadFile(base + ".png")
				if err != nil {
					t.Fatalf("%v (run with -update to create it)", err)
				}
				if wi, gi := toRGBA(t, want), toRGBA(t, got); !bytes.Equal(wi.Pix, gi.Pix) {
					t.Errorf("pixels differ from %s.png: %s", base, pixelDiff(wi, gi))
				} else if exactBytes && !bytes.Equal(got, want) {
					t.Errorf("PNG bytes differ from %s.png with identical pixels (same toolchain %s)", base, runtime.Version())
				}
			})
		}
	}
}
