package areacard

import (
	"bytes"
	"image"
	"image/color"
	"image/png"
	"math"
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"runtime"
	"sort"
	"strings"
	"testing"
	"time"

	"github.com/meshcore-analyzer/cardkit"
)

// Rows are exported for the share preview's text (cmd/server): they must
// be exactly what the card draws, row for row.
func TestRowsAreTheDrawnRows(t *testing.T) {
	for name, in := range map[string]AreaCardInput{"lemvig": fxLemvig(t), "syddanmark": fxSyddanmark(t)} {
		_, tr, err := render(in, Options{})
		if err != nil {
			t.Fatal(err)
		}
		var drawn []Row
		for _, r := range tr.runs {
			switch r.Role {
			case "label":
				drawn = append(drawn, Row{Label: r.Text})
			case "value":
				drawn[len(drawn)-1].Value = r.Text
			}
		}
		var want []Row
		for _, r := range Rows(*in.Counts) {
			want = append(want, Row{Label: r.Label, Value: r.Value})
		}
		if !reflect.DeepEqual(drawn, want) {
			t.Errorf("%s: drawn %q, Rows %q", name, drawn, want)
		}
	}
}

// The counts are the input's, as active / total, every role the owner
// named (repeaters, companions, room servers, observers) always, sensors
// only when the area has one (owner decision 6).
func TestRowsFromCounts(t *testing.T) {
	c := Counts{Repeaters: Count{1200, 1834}, Companions: Count{0, 7}, RoomServers: Count{2, 2}, Observers: Count{4, 9}}
	got := Rows(c)
	want := []string{"Repeaters 1,200 / 1,834", "Companions 0 / 7", "Room servers 2 / 2", "Observers (24 h) 4 / 9"}
	if len(got) != len(want) {
		t.Fatalf("rows %v", got)
	}
	for i, r := range got {
		if r.Label+" "+r.Value != want[i] {
			t.Errorf("row %d %q, want %q", i, r.Label+" "+r.Value, want[i])
		}
	}
	c.Sensors = Count{0, 1}
	got = Rows(c)
	if len(got) != 5 || got[3].Label != "Sensors" || got[3].Value != "0 / 1" || got[4].Label != "Observers (24 h)" {
		t.Errorf("with a sensor: %v", got)
	}
}

// Without counts (no published snapshot) the rows are dropped, never drawn
// as zeros, and the note takes their place.
func TestNoCountsDropsRows(t *testing.T) {
	in := fxLemvig(t)
	in.Counts = nil
	_, tr, err := render(in, Options{})
	if err != nil {
		t.Fatal(err)
	}
	if hasRole(tr.runs, "value") || hasRole(tr.runs, "label") || hasRole(tr.runs, "heading") {
		t.Errorf("rows drawn without counts: %s", formatRuns(tr.runs))
	}
	if runText(tr.runs, "note") != NoCountsNote {
		t.Errorf("note %q", runText(tr.runs, "note"))
	}
}

// The card has no field for a node, a key or a position: it cannot draw
// what it is never given.
func TestInputHasNoNodeFields(t *testing.T) {
	for _, typ := range []reflect.Type{reflect.TypeOf(AreaCardInput{}), reflect.TypeOf(Counts{}), reflect.TypeOf(Count{})} {
		for i := 0; i < typ.NumField(); i++ {
			name := strings.ToLower(typ.Field(i).Name)
			for _, bad := range []string{"key", "node", "lat", "lon", "pubkey", "position"} {
				if strings.Contains(name, bad) {
					t.Errorf("%s.%s looks like node data", typ.Name(), typ.Field(i).Name)
				}
			}
		}
	}
}

// blendOver is the colour c at alpha a over bg, through the canvas.
func blendOver(bg color.NRGBA, layers ...color.NRGBA) color.RGBA {
	cv := cardkit.Canvas{Img: image.NewRGBA(image.Rect(0, 0, 1, 1))}
	cv.Clear(cv.Img.Rect, cardkit.Opaque(bg))
	for _, c := range layers {
		cv.Blend(0, 0, c, 255)
	}
	return cv.Img.RGBAAt(0, 0)
}

// The map draws, bottom to top: sea, the neighbouring land, Danish land,
// the area filled and outlined. Probed at known places on the Region
// Hovedstaden card: Malmö (Sweden, Natural Earth), Roskilde (Danish land
// outside the region), Hillerød (in the region) and the Baltic south of
// Bornholm.
func TestMapLayers(t *testing.T) {
	in := fxHovedstaden(t)
	pal := DefaultPalette(true)
	img, tr, err := render(in, Options{Palette: &pal, Base: basemap(t)})
	if err != nil {
		t.Fatal(err)
	}
	_, box := boxRings(in.Rings)
	p := newProjection(box, mapInner(), minSpan)
	at := func(lat, lon float64) color.RGBA {
		q := p.pt(Point{Lon: int32(lon * Q), Lat: int32(lat * Q)})
		return img.RGBAAt(q.X>>cardkit.FracBits, q.Y>>cardkit.FracBits)
	}
	sea := blendOver(pal.Background, tint(pal.Accent, seaTint))
	foreign := blendOver(pal.Background, tint(pal.Accent, seaTint), tint(pal.TextMuted, foreignTint))
	danish := blendOver(pal.Background, tint(pal.Accent, seaTint), tint(pal.TextMuted, danishTint))
	area := blendOver(pal.Background, tint(pal.Accent, seaTint), tint(pal.TextMuted, danishTint), tint(pal.Accent, areaFill))
	for _, c := range []struct {
		name     string
		lat, lon float64
		want     color.RGBA
	}{
		{"Baltic", 54.80, 14.30, sea},
		{"Malmö", 55.60, 13.10, foreign},
		{"Roskilde", 55.64, 12.08, danish},
		{"Hillerød", 55.93, 12.31, area},
	} {
		if got := at(c.lat, c.lon); got != c.want {
			t.Errorf("%s: %v, want %v", c.name, got, c.want)
		}
	}
	if tr.neighbourRings == 0 || tr.danishRings == 0 {
		t.Errorf("land rings drawn: %d neighbour, %d Danish", tr.neighbourRings, tr.danishRings)
	}
}

// Land rings the map cannot show are culled: the Lemvig card draws a
// fraction of the neighbouring land and of Denmark's rings.
func TestLandCulled(t *testing.T) {
	b := basemap(t)
	_, tr, err := render(fxLemvig(t), Options{Base: b})
	if err != nil {
		t.Fatal(err)
	}
	if tr.neighbourRings != 0 {
		t.Errorf("Lemvig draws %d neighbour rings, want 0 (no foreign land in view)", tr.neighbourRings)
	}
	if tr.danishRings == 0 || tr.danishRings >= len(b.denmark)/2 {
		t.Errorf("Lemvig draws %d of %d Danish rings", tr.danishRings, len(b.denmark))
	}
}

// The area fills the map's inner box along one axis and is centred in it.
func TestAreaFitsTheMap(t *testing.T) {
	for name, in := range map[string]AreaCardInput{"lemvig": fxLemvig(t), "syddanmark": fxSyddanmark(t), "hovedstaden": fxHovedstaden(t)} {
		_, tr, err := render(in, Options{Base: basemap(t)})
		if err != nil {
			t.Fatal(err)
		}
		b, inner := tr.mapBox, mapInner()
		if !b.In(inner.Inset(-2)) {
			t.Errorf("%s: area %v leaves the inner box %v", name, b, inner)
		}
		if b.Dx() < inner.Dx()-4 && b.Dy() < inner.Dy()-4 {
			t.Errorf("%s: area %v does not fill %v along either axis", name, b, inner)
		}
		cx, cy := (b.Min.X+b.Max.X)/2, (b.Min.Y+b.Max.Y)/2
		if d := cx - (inner.Min.X+inner.Max.X)/2; d < -3 || d > 3 {
			t.Errorf("%s: centred %d px off horizontally", name, d)
		}
		if d := cy - (inner.Min.Y+inner.Max.Y)/2; d < -3 || d > 3 {
			t.Errorf("%s: centred %d px off vertically", name, d)
		}
	}
}

// A tiny area is shown with its surroundings (minSpan) and marked in the
// inset with a dot; a kommune of ordinary size gets no dot.
func TestTinyArea(t *testing.T) {
	_, tr, err := render(fxArea(t, "kommune", "0411"), Options{Base: basemap(t)})
	if err != nil {
		t.Fatal(err)
	}
	if tr.mapBox.Dx() > 60 || tr.mapBox.Dy() > 60 {
		t.Errorf("Christiansø drawn %v: minSpan did not widen the view", tr.mapBox)
	}
	if !tr.insetDot {
		t.Error("Christiansø has no inset dot")
	}
	_, tr, _ = render(fxSyddanmark(t), Options{Base: basemap(t)})
	if tr.insetDot {
		t.Error("Syddanmark got an inset dot")
	}
}

// Degenerate rings are dropped; an input with none left is ErrNoArea.
func TestNoDrawableRing(t *testing.T) {
	for name, rings := range map[string][]Ring{
		"none":    nil,
		"two":     {{{1, 1}, {2, 2}}},
		"invalid": {{{Lon: 200 * Q}, {Lon: 200 * Q, Lat: 1}, {Lon: 201 * Q}}},
	} {
		if _, err := Render(AreaCardInput{Rings: rings}, Options{}); err != ErrNoArea {
			t.Errorf("%s: %v, want ErrNoArea", name, err)
		}
	}
	// One good ring among bad ones is drawn.
	ok := Ring{{8 * Q, 56 * Q}, {9 * Q, 56 * Q}, {9 * Q, 57 * Q}}
	if _, err := Render(AreaCardInput{Rings: []Ring{{{1, 1}}, ok}}, Options{}); err != nil {
		t.Errorf("good ring refused: %v", err)
	}
}

// Every text run stays in the safe area (24 px from each edge).
func TestRunsInsideSafeArea(t *testing.T) {
	for _, c := range goldenCases(t) {
		_, tr, err := render(c.in, optFor(t, c, true))
		if err != nil {
			t.Fatal(err)
		}
		for _, r := range tr.runs {
			if r.X < safeMargin || r.X+r.W > Width-safeMargin || r.Y > Height-safeMargin {
				t.Errorf("%s: %s run %q at x=%d y=%d w=%d leaves the safe area", c.name, r.Role, r.Text, r.X, r.Y, r.W)
			}
		}
	}
}

// Render is a pure function of its input.
func TestDeterministic(t *testing.T) {
	opt := Options{Site: "x", Base: basemap(t)}
	a, err := Render(fxLemvig(t), opt)
	if err != nil {
		t.Fatal(err)
	}
	b, _ := Render(fxLemvig(t), opt)
	if !bytes.Equal(a, b) {
		t.Fatal("two renders of the same input differ")
	}
}

// Every card is 1200×630 and under maxCardBytes. A region's coastline
// compresses less than the other cards' text: Syddanmark is the largest,
// about 140 KiB, so the bound is the research's 192 KiB (§4.2).
func TestCardSizeBound(t *testing.T) {
	largest := 0
	for _, c := range goldenCases(t) {
		for _, dark := range []bool{true, false} {
			out, err := Render(c.in, optFor(t, c, dark))
			if err != nil {
				t.Fatal(err)
			}
			cfg, err := png.DecodeConfig(bytes.NewReader(out))
			if err != nil || cfg.Width != Width || cfg.Height != Height {
				t.Fatalf("%s: %dx%d %v", c.name, cfg.Width, cfg.Height, err)
			}
			largest = max(largest, len(out))
			if len(out) > maxCardBytes {
				t.Errorf("%s: %d bytes, bound %d", c.name, len(out), maxCardBytes)
			}
		}
	}
	t.Logf("largest card %d bytes (bound %d)", largest, maxCardBytes)
}

const maxCardBytes = 192 << 10

// Every area /p previews (99 kommuner, 11 landsdele, 5 regioner and,
// since #1030 M4, 605 postnummer cards) renders under the size bound, in
// both themes. Skipped with -short and -race.
func TestEveryAreaRenders(t *testing.T) {
	if testing.Short() || raceEnabled {
		t.Skip("renders every area; skipped with -short and under -race (CI runs it in the non-race step)")
	}
	base := basemap(t)
	var areas []AreaCardInput
	for _, layer := range []string{"kommune", "landsdel", "region"} {
		for _, ft := range loadDagi(t)[layer].Features {
			areas = append(areas, fxArea(t, layer, ft.Code))
		}
	}
	postnr := fxPostnrKeys(t)
	areas = append(areas, postnr...)
	n, largest, start := 0, 0, time.Now()
	var postStart time.Time
	for i, in := range areas {
		if i == len(areas)-len(postnr) {
			postStart = time.Now()
		}
		in.Counts = fxCounts()
		for _, dark := range []bool{true, false} {
			pal := DefaultPalette(dark)
			out, err := Render(in, Options{Palette: &pal, Site: "meshview.dk", Base: base})
			if err != nil {
				t.Fatalf("%s %s: %v", in.Layer, in.Name, err)
			}
			n++
			largest = max(largest, len(out))
			if len(out) > maxCardBytes {
				t.Errorf("%s %s: %d bytes, bound %d", in.Layer, in.Name, len(out), maxCardBytes)
			}
		}
	}
	if want := 2 * (99 + 11 + 5 + 605); n != want {
		t.Errorf("%d cards, want %d", n, want)
	}
	t.Logf("%d cards in %v (postnummer %d in %v), largest %d bytes", n, time.Since(start), 2*len(postnr), time.Since(postStart), largest)
}

// The per-card budget, the mechanism of #755 and #837: the target is
// logged against, the test fails at the limit, a generous CI bound
// (research §8: "< 250 ms"). Timed for the largest areas, the two the
// perf proof names (Midtjylland, Hovedstaden) and every golden case.
// Skipped under -race; CI runs it once more without (deploy.yml).
func TestRenderWithinBudget(t *testing.T) {
	if raceEnabled {
		t.Skip("timing is meaningless under -race")
	}
	var times []time.Duration
	for _, c := range goldenCases(t) {
		best := time.Duration(math.MaxInt64)
		for i := 0; i < 7; i++ {
			start := time.Now()
			if _, err := Render(c.in, c.opt); err != nil {
				t.Fatal(err)
			}
			best = min(best, time.Since(start))
		}
		times = append(times, best)
		switch {
		case best > budgetLimit:
			t.Errorf("%s: %v per card, limit %v (target %v)", c.name, best, budgetLimit, budgetTarget)
		case best > budgetTarget:
			t.Logf("%s: %v per card, over the %v target (limit %v)", c.name, best, budgetTarget, budgetLimit)
		default:
			t.Logf("%s: %v per card", c.name, best)
		}
	}
	sort.Slice(times, func(i, j int) bool { return times[i] < times[j] })
	t.Logf("per card: fastest %v, slowest %v (target %v, limit %v)", times[0], times[len(times)-1], budgetTarget, budgetLimit)
}

const (
	budgetTarget = 25 * time.Millisecond
	budgetLimit  = 250 * time.Millisecond
)

// Peak memory per render, for the largest areas: the bytes one render
// allocates (the canvas is 2.9 MiB of them). Four render slots in flight
// stay under 4 × maxRenderBytes.
func TestRenderMemory(t *testing.T) {
	if raceEnabled {
		t.Skip("allocation counts differ under -race")
	}
	base := basemap(t)
	for name, in := range map[string]AreaCardInput{"Region Midtjylland": fxMidtjylland(t), "Region Hovedstaden": fxHovedstaden(t), "Region Syddanmark": fxSyddanmark(t)} {
		if _, err := Render(in, Options{Base: base}); err != nil { // warm the glyph cache
			t.Fatal(err)
		}
		var a, b runtime.MemStats
		runtime.GC()
		runtime.ReadMemStats(&a)
		const n = 5
		for i := 0; i < n; i++ {
			if _, err := Render(in, Options{Base: base}); err != nil {
				t.Fatal(err)
			}
		}
		runtime.ReadMemStats(&b)
		per := (b.TotalAlloc - a.TotalAlloc) / n
		t.Logf("%s: %.2f MiB allocated per render, %d allocs", name, float64(per)/(1<<20), (b.Mallocs-a.Mallocs)/n)
		if per > maxRenderBytes {
			t.Errorf("%s: %d bytes per render, bound %d", name, per, maxRenderBytes)
		}
	}
}

const maxRenderBytes = 8 << 20

// CI enforces the budget: the non-race step in deploy.yml names it.
func TestBudgetRunsInCI(t *testing.T) {
	b, err := os.ReadFile(filepath.Join("..", "..", ".github", "workflows", "deploy.yml"))
	if err != nil {
		t.Fatal(err)
	}
	wf := string(b)
	if !strings.Contains(wf, "(cd internal/areacard && go test -race ./...)") {
		t.Error("deploy.yml does not run internal/areacard under -race")
	}
	if !regexp.MustCompile(`\(cd internal/areacard && go test -count=1 -run '[^']*TestRenderWithinBudget[^']*TestRenderMemory`).MatchString(wf) {
		t.Error("deploy.yml has no non-race step running TestRenderWithinBudget and TestRenderMemory for internal/areacard")
	}
}
