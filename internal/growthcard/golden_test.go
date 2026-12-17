package growthcard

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

	"github.com/meshcore-analyzer/areacard"
	"github.com/meshcore-analyzer/cardkit"
)

// go test -run TestGolden -update rewrites testdata/golden/. Each case is
// checked three ways, as the other cards' goldens are (#1038 M4 plan:
// "snapshot tests on the card renderer"): its decoded pixels exactly, its
// PNG byte for byte under the toolchain that wrote it
// (testdata/golden/toolchain.txt, CI's; compress/flate output differs
// between Go versions), and its .runs.txt, every text run the card drew,
// line for line. Regenerate with CI's toolchain:
//
//	GOTOOLCHAIN=go1.27.1 go test -run TestGolden -update
var update = flag.Bool("update", false, "rewrite the golden files in testdata/golden")

type goldenCase struct {
	name     string
	in       GrowthCardInput
	opt      Options
	operator bool // internal/areacard's operator-theme.json instead of the shipped palette
	// want are text fragments that must appear, by run role; absent are
	// fragments no run of that role may contain ("" : no run of the role).
	want, absent map[string]string
	lightPNG     bool
}

// fxTrend is n months of trend ending at month (n <= 12), the M0 numbers
// of #1038 where they exist.
func fxTrend(month string, vals ...int) []Bar {
	y, m, _ := parseMonth(month)
	out := make([]Bar, len(vals))
	for i := len(vals) - 1; i >= 0; i-- {
		out[i] = Bar{Month: fmt.Sprintf("%04d-%02d", y, m), New: vals[i]}
		if m--; m == 0 {
			y, m = y-1, 12
		}
	}
	return out
}

// fxNovember is November 2026 of the #1038 M0 table: 338 new nodes, 266
// of them repeaters, with the months before it.
func fxNovember() GrowthCardInput {
	return GrowthCardInput{
		Scope:  "Denmark",
		Month:  "2026-11",
		New:    Counts{Repeaters: 266, Companions: 66, RoomServers: 6},
		Active: &ActiveDay{Day: "2026-11-30", Nodes: 1234},
		Trend:  fxTrend("2026-11", 159, 94, 87, 93, 86, 105, 338),
	}
}

func goldenCases(t testing.TB) []goldenCase {
	opt := Options{Site: "meshview.dk"}
	partial := GrowthCardInput{Scope: "Denmark", Month: "2026-12", Partial: true,
		New:    Counts{Repeaters: 517, Companions: 398, RoomServers: 30, Sensors: 7},
		Active: &ActiveDay{Day: "2026-12-15", Nodes: 2041},
		Trend:  fxTrend("2026-12", 12, 40, 61, 70, 159, 94, 87, 93, 86, 105, 338, 952)}
	short := GrowthCardInput{Scope: "Denmark", Month: "2026-06", New: Counts{Repeaters: 90, Companions: 4},
		Active: &ActiveDay{Day: "2026-06-30", Nodes: 210}, Trend: fxTrend("2026-06", 159, 94)}
	single := GrowthCardInput{Scope: "Denmark", Month: "2026-05", New: Counts{Repeaters: 149, Companions: 10},
		Trend: fxTrend("2026-05", 159)}
	noActive := fxNovember()
	noActive.Active = nil
	zero := GrowthCardInput{Scope: "Denmark", Month: "2026-03", Trend: fxTrend("2026-03", 0, 0, 0)}
	big := GrowthCardInput{Scope: "Denmark", Month: "2027-10", New: Counts{Repeaters: 12345, Companions: 67890, RoomServers: 1200, Sensors: 3},
		Active: &ActiveDay{Day: "2027-10-31", Nodes: 123456},
		Trend:  fxTrend("2027-10", 9000, 12000, 15000, 20000, 25000, 30000, 40000, 50000, 60000, 70000, 80000, 81438)}
	area := fxNovember()
	area.Scope = "Bornholms Regionskommune"
	return []goldenCase{
		{name: "denmark-november", in: fxNovember(), opt: opt, lightPNG: true,
			want: map[string]string{"layer": "Network growth", "title": "November 2026", "kind": "Denmark",
				"total": "338", "total-label": "new nodes", "sub": "first heard by MeshView",
				"label": "Repeaters | Companions | Room servers | Nodes heard on 30 Nov", "value": "266 | 66 | 6 | 1,234",
				"chart-head": "New nodes per month", "month": "May 26 | Jun 26 | Jul 26 | Aug 26 | Sep 26 | Oct 26 | Nov 26",
				"bar-value": "159 | 94 | 87 | 93 | 86 | 105 | 338", "site": "meshview.dk", "note": CoverageNote},
			absent: map[string]string{"label": "Sensors", "kind": SoFar}},
		{name: "partial-month", in: partial, opt: opt, lightPNG: true,
			want: map[string]string{"title": "December 2026", "kind": "Denmark · so far", "total": "952",
				"label": "Sensors | Nodes heard on 15 Dec", "value": "517 | 398 | 30 | 7 | 2,041"}},
		{name: "short-history", in: short, opt: opt,
			want: map[string]string{"title": "June 2026", "month": "May 26 | Jun 26", "bar-value": "159 | 94"}},
		{name: "single-month", in: single, opt: opt,
			want:   map[string]string{"title": "May 2026", "month": "May 26", "total": "159"},
			absent: map[string]string{"label": "Heard on"}},
		{name: "no-snapshot", in: noActive, opt: opt,
			absent: map[string]string{"label": "Heard on", "value": "1,234"}},
		{name: "zero-month", in: zero, opt: opt,
			want: map[string]string{"total": "0", "bar-value": "0 | 0 | 0", "value": "0 | 0 | 0"}},
		{name: "big-numbers", in: big, opt: opt,
			want: map[string]string{"total": "81,438", "value": "12,345 | 67,890 | 1,200 | 3 | 123,456", "bar-value": "81,438"}},
		{name: "area-scope", in: area, opt: opt,
			want: map[string]string{"kind": "Bornholms Regionskommune"}},
		{name: "operator-palette", in: fxNovember(), opt: opt, operator: true,
			want: map[string]string{"site": "meshview.dk"}},
	}
}

type operatorTheme struct {
	Theme     map[string]string `json:"theme"`
	ThemeDark map[string]string `json:"themeDark"`
}

func loadOperatorTheme(t testing.TB) operatorTheme {
	t.Helper()
	b, err := os.ReadFile(filepath.Join("..", "areacard", "testdata", "operator-theme.json"))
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
		pal, bad = areacard.ResolveTheme(th.Theme, th.ThemeDark, dark)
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
				got, err := cardkit.EncodePNG(img)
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
