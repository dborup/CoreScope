package timelapse

import (
	"bytes"
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"image"
	"image/png"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/meshcore-analyzer/cardkit"
)

// go test -run TestGolden -update rewrites testdata/golden/. Each case
// keeps the first and the last frame as the viewer sees them (the GIF
// decoded by image/gif and composed), compared pixel for pixel, as the
// share cards' goldens are, and its .runs.txt, every text run the first
// and last frame drew, line for line. The pixels do not depend on the Go
// version (integer drawing; the PNG bytes may, so they are not compared).
// Regenerate with CI's toolchain:
//
//	GOTOOLCHAIN=go1.27.1 go test -run TestGolden -update
var update = flag.Bool("update", false, "rewrite the golden files in testdata/golden")

type goldenCase struct {
	name     string
	in       Input
	dark     bool
	operator bool // internal/areacard's operator-theme.json
}

func goldenCases(t testing.TB) []goldenCase {
	today := day(t, "2026-12-17")
	lemvig, name := fxKommune(t, "0665")
	// Lemvig's nodes: the fixture's positions moved onto Lemvig (town 22).
	var local []Node
	for i, n := range fxNodes(120, today-200, today) {
		n.Pos = denmarkPos(22 + len(towns)*i)
		local = append(local, n)
	}
	// #1460: the repeaters by day over 90 days, as the server filters
	// them; and a week GIF with milestones, one in the last frame.
	var repeaters []Node
	for _, n := range fxNodes(400, today-120, today) {
		if n.Role == "repeater" {
			repeaters = append(repeaters, n)
		}
	}
	marked := Input{Scope: "Denmark", Step: Week, Today: today, Land: fxDenmark(t), Nodes: fxNodes(400, today-7*11, today), Milestones: []Milestone{
		{Day: today - 9, Label: "MeshView in the local paper"}, {Day: today, Label: "A label of forty characters, quite long!"},
	}}
	return []goldenCase{
		{name: "repeaters-90d-day", in: Input{Scope: "Denmark", Step: Day, Today: today, Range: 90, Roles: []string{"repeater"}, Land: fxDenmark(t), Nodes: repeaters}, dark: true},
		{name: "milestones-week", in: marked, dark: true},
		{name: "denmark-week", in: Input{Scope: "Denmark", Step: Week, Today: today, Land: fxDenmark(t), Nodes: fxNodes(400, today-7*11, today)}, dark: true},
		{name: "denmark-week-light", in: Input{Scope: "Denmark", Step: Week, Today: today, Land: fxDenmark(t), Nodes: fxNodes(400, today-7*11, today)}},
		{name: "kommune-month", in: Input{Scope: name, Step: Month, Today: today, Land: lemvig, Nodes: local}, dark: true},
		{name: "operator-palette", in: Input{Scope: "Denmark", Step: Month, Today: today, Land: fxDenmark(t), Nodes: fxNodes(200, today-90, today)}, dark: true, operator: true},
		{name: "no-land", in: Input{Scope: "Denmark", Step: Month, Today: today, Nodes: fxNodes(200, today-60, today)}, dark: true},
	}
}

type operatorTheme struct {
	Theme     map[string]string `json:"theme"`
	ThemeDark map[string]string `json:"themeDark"`
}

func paletteFor(t testing.TB, c goldenCase) Palette {
	if !c.operator {
		return DefaultPalette(c.dark)
	}
	b, err := os.ReadFile(filepath.Join("..", "areacard", "testdata", "operator-theme.json"))
	if err != nil {
		t.Fatal(err)
	}
	var th operatorTheme
	if err := json.Unmarshal(b, &th); err != nil {
		t.Fatal(err)
	}
	pal, bad := ResolveTheme(th.Theme, th.ThemeDark, map[string]string{"repeater": "#ff00aa"}, c.dark)
	if len(bad) != 0 {
		t.Fatalf("operator theme has bad keys %v", bad)
	}
	return pal
}

func formatRuns(runs []textRun) string {
	var b strings.Builder
	for _, r := range runs {
		w := "regular"
		if r.Bold {
			w = "bold"
		}
		fmt.Fprintf(&b, "%-7s %2dpx %-7s x=%4d y=%4d w=%4d %s\n", r.Role, r.Size, w, r.X, r.Y, r.W, r.Text)
	}
	return b.String()
}

func toRGBA(img image.Image) *image.RGBA {
	out := image.NewRGBA(img.Bounds())
	for y := out.Rect.Min.Y; y < out.Rect.Max.Y; y++ {
		for x := out.Rect.Min.X; x < out.Rect.Max.X; x++ {
			out.Set(x, y, img.At(x, y))
		}
	}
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
	for _, c := range goldenCases(t) {
		c := c
		t.Run(c.name, func(t *testing.T) {
			pal := paletteFor(t, c)
			b, tr, err := render(context.Background(), c.in, Options{Palette: &pal, Site: "meshview.dk"})
			if err != nil {
				t.Fatal(err)
			}
			seen := compose(t, decode(t, b))
			last := len(seen) - 1
			// The milestone labels (#1460) follow each frame's header; a
			// case without milestones has none, so its file is as before.
			runs := "static\n" + formatRuns(tr.static) + "first\n" + formatRuns(tr.frames[0].runs) + formatRuns(tr.frames[0].marks) +
				"last\n" + formatRuns(tr.frames[last].runs) + formatRuns(tr.frames[last].marks)
			base := filepath.Join(dir, c.name)
			frames := map[string]*image.Paletted{"first": seen[0], "last": seen[last]}
			if *update {
				for which, img := range frames {
					out, err := cardkit.EncodePNG(img)
					if err != nil {
						t.Fatal(err)
					}
					if err := os.WriteFile(base+"-"+which+".png", out, 0o644); err != nil {
						t.Fatal(err)
					}
				}
				if err := os.WriteFile(base+".runs.txt", []byte(runs), 0o644); err != nil {
					t.Fatal(err)
				}
				return
			}
			want, err := os.ReadFile(base + ".runs.txt")
			if err != nil {
				t.Fatalf("%v (run with -update to create it)", err)
			}
			if runs != string(want) {
				t.Errorf("text runs differ:\n--- want\n%s--- got\n%s", want, runs)
			}
			for which, img := range frames {
				f, err := os.ReadFile(base + "-" + which + ".png")
				if err != nil {
					t.Fatalf("%v (run with -update to create it)", err)
				}
				wi, err := png.Decode(bytes.NewReader(f))
				if err != nil {
					t.Fatal(err)
				}
				if w, g := toRGBA(wi), toRGBA(img); !bytes.Equal(w.Pix, g.Pix) {
					t.Errorf("%s frame: pixels differ from %s-%s.png: %s", which, base, which, pixelDiff(w, g))
				}
			}
		})
	}
}
