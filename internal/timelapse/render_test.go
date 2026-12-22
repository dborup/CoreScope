package timelapse

import (
	"bytes"
	"context"
	"errors"
	"image"
	"image/color"
	"image/gif"
	"math"
	"sort"
	"testing"
	"time"

	"github.com/meshcore-analyzer/areacard"
	"github.com/meshcore-analyzer/cardkit"
)

// decode reads a rendered GIF back with the standard library's decoder.
func decode(t testing.TB, b []byte) *gif.GIF {
	t.Helper()
	g, err := gif.DecodeAll(bytes.NewReader(b))
	if err != nil {
		t.Fatalf("the GIF does not decode: %v", err)
	}
	return g
}

// compose is every frame as a viewer sees it: each drawn over the ones
// before, its transparent pixels showing what is under them.
func compose(t testing.TB, g *gif.GIF) []*image.Paletted {
	t.Helper()
	pal := g.Config.ColorModel.(color.Palette)
	canvas := image.NewPaletted(image.Rect(0, 0, g.Config.Width, g.Config.Height), pal)
	out := make([]*image.Paletted, len(g.Image))
	for k, fr := range g.Image {
		for y := fr.Rect.Min.Y; y < fr.Rect.Max.Y; y++ {
			for x := fr.Rect.Min.X; x < fr.Rect.Max.X; x++ {
				if i := fr.ColorIndexAt(x, y); k == 0 || i != transparent {
					canvas.SetColorIndex(x, y, i)
				}
			}
		}
		out[k] = image.NewPaletted(canvas.Rect, pal)
		copy(out[k].Pix, canvas.Pix)
	}
	return out
}

// fxLive is n nodes over the 20 weeks to 17 December 2026 on Denmark.
func fxLive(t testing.TB, n int, s Step) Input {
	today := day(t, "2026-12-17")
	return Input{Scope: "Denmark", Step: s, Today: today, Land: fxDenmark(t), Nodes: fxNodes(n, today-140, today)}
}

// Frame count and timing: one frame per step, 150 ms each, the last held
// for 3 s, looping forever, 1080 px square, at most 64 colours, each frame
// left in place for the next.
func TestGIFFramesAndTiming(t *testing.T) {
	for _, c := range []struct {
		step   Step
		frames int
	}{{Week, 7}, {Month, 2}} {
		in := fxSchedule(t, c.step)
		in.Land = fxDenmark(t)
		b, err := Render(context.Background(), in, Options{Site: "meshview.dk"})
		if err != nil {
			t.Fatal(err)
		}
		g := decode(t, b)
		if len(g.Image) != c.frames {
			t.Fatalf("step %d: %d frames, want %d", c.step, len(g.Image), c.frames)
		}
		for k, d := range g.Delay {
			want := FrameDelay
			if k == c.frames-1 {
				want = HoldDelay
			}
			if d != want {
				t.Errorf("step %d frame %d: delay %d, want %d", c.step, k, d, want)
			}
			if g.Disposal[k] != gif.DisposalNone {
				t.Errorf("frame %d disposal %d, want DisposalNone", k, g.Disposal[k])
			}
		}
		if FrameDelay != 15 || HoldDelay != 300 {
			t.Errorf("delays %d/%d hundredths, want 150 ms and 3 s", FrameDelay, HoldDelay)
		}
		if g.LoopCount != 0 {
			t.Errorf("LoopCount %d, want 0 (forever)", g.LoopCount)
		}
		if g.Config.Width != Size || g.Config.Height != Size || Size != 1080 {
			t.Errorf("%dx%d, want 1080x1080", g.Config.Width, g.Config.Height)
		}
		if n := len(g.Config.ColorModel.(color.Palette)); n > 64 {
			t.Errorf("%d colours, want at most 64", n)
		}
		if g.Image[0].Rect != image.Rect(0, 0, Size, Size) {
			t.Errorf("frame 0 covers %v, want the whole frame", g.Image[0].Rect)
		}
	}
}

// Every frame the viewer sees is exactly the frame drawn from nothing: the
// incremental redraw (only changed cells, only changed pixels written)
// never leaves a stale pixel or misses one.
func TestIncrementalFramesMatchAFullRedraw(t *testing.T) {
	for _, s := range []Step{Week, Month} {
		in := fxLive(t, 900, s)
		opt := Options{Site: "meshview.dk"}
		b, tr, err := render(context.Background(), in, opt)
		if err != nil {
			t.Fatal(err)
		}
		seen := compose(t, decode(t, b))
		// scratch recomputes every state and pixel, so one reference
		// renderer draws every frame from nothing.
		ref, err := newRenderer(in, opt)
		if err != nil {
			t.Fatal(err)
		}
		for k := range seen {
			ref.scratch(k)
			if !bytes.Equal(ref.idx.Pix, seen[k].Pix) {
				n := 0
				for i := range ref.idx.Pix {
					if ref.idx.Pix[i] != seen[k].Pix[i] {
						n++
					}
				}
				t.Errorf("step %d frame %d: %d pixels differ from a full redraw", s, k, n)
			}
			if k > 0 && tr.frames[k].nodes >= len(in.Nodes) {
				t.Errorf("step %d frame %d visited %d of %d nodes: not incremental", s, k, tr.frames[k].nodes, len(in.Nodes))
			}
		}
	}
}

// PR #1442 review F2c: a node is new in the step that holds its first
// heard, on the step's first day as on its last, and active (no longer new)
// in the next step; a node first heard the day before a step is active in
// it. Checked on both paths that set a state: a frame drawn from nothing
// (scratch) and a frame drawn over the one before (step).
func TestNewOnTheStepsFirstAndLastDay(t *testing.T) {
	today := day(t, "2026-12-17")
	mon := day(t, "2026-12-07") // the middle frame: Monday 7 to Sunday 13 December
	in := Input{Scope: "Denmark", Step: Week, Today: today, Land: fxDenmark(t), Nodes: []Node{
		{Pos: denmarkPos(0), Role: "repeater", First: mon - 1, Last: today},  // the Sunday before
		{Pos: denmarkPos(1), Role: "repeater", First: mon, Last: today},      // the step's first day
		{Pos: denmarkPos(2), Role: "companion", First: mon + 6, Last: today}, // its last day
	}}
	names := map[uint8]string{absent: "absent", active: "active", fresh: "new"}
	check := func(how string, r *renderer, k int, want ...uint8) {
		t.Helper()
		if f := r.frames[k]; k == 1 && f.Lo != mon {
			t.Fatalf("frame 1 starts on day %d, want %d", f.Lo, mon)
		}
		for i, w := range want {
			if r.state[i] != w {
				t.Errorf("%s frame %d, node %d: %s, want %s", how, k, i, names[r.state[i]], names[w])
			}
		}
	}
	// Frame by frame, as Render draws them.
	r, err := newRenderer(in, Options{})
	if err != nil {
		t.Fatal(err)
	}
	if len(r.frames) != 3 {
		t.Fatalf("%d frames, want 3", len(r.frames))
	}
	r.scratch(0)
	check("scratch", r, 0, fresh, absent, absent)
	r.step(1)
	check("step", r, 1, active, fresh, fresh)
	r.clearDelta()
	r.step(2)
	check("step", r, 2, active, active, active)
	// The middle frame from nothing.
	ref, err := newRenderer(in, Options{})
	if err != nil {
		t.Fatal(err)
	}
	ref.scratch(1)
	check("scratch", ref, 1, active, fresh, fresh)
	if f := ref.frames[1]; f.Active != 3 || f.New != 2 {
		t.Errorf("frame 1 counts %d active, %d new; want 3 and 2", f.Active, f.New)
	}
}

// The walk is O(n + frames): over a whole render each node is visited at
// most three times (first heard in two steps, last heard in one).
func TestFrameWalkVisitsEachNodeAFewTimes(t *testing.T) {
	in := fxLive(t, 3000, Week)
	_, tr, err := render(context.Background(), in, Options{})
	if err != nil {
		t.Fatal(err)
	}
	total := 0
	for _, f := range tr.frames[1:] {
		total += f.nodes
	}
	if total > 3*len(in.Nodes) {
		t.Errorf("%d node visits after frame 0 for %d nodes, want at most 3n", total, len(in.Nodes))
	}
}

func rgbAt(img *image.RGBA, x, y int) color.NRGBA {
	c := img.RGBAAt(x, y)
	return color.NRGBA{c.R, c.G, c.B, 255}
}

// A node first heard in the step is drawn larger (a ring in the text
// colour around its role colour) and on top of an older dot at the same
// place; an active one is a smaller, dimmer dot.
func TestNewDotsAreLargerAndOnTop(t *testing.T) {
	today := day(t, "2026-12-17")
	pos := denmarkPos(0)
	other := denmarkPos(5)
	in := Input{Step: Week, Today: today, Land: fxDenmark(t), Nodes: []Node{
		{Pos: pos, Role: "repeater", First: today - 60, Last: today},
		{Pos: other, Role: "companion", First: today - 60, Last: today},
		{Pos: pos, Role: "room", First: today - 1, Last: today},
	}}
	pal := DefaultPalette(true)
	r, err := newRenderer(in, Options{Palette: &pal})
	if err != nil {
		t.Fatal(err)
	}
	r.scratch(len(r.frames) - 1)
	x, y := int(r.px[2]), int(r.py[2])
	if got := rgbAt(r.cur, x, y); got != pal.Room {
		t.Errorf("the new dot's centre is %v, want the room colour %v on top", got, pal.Room)
	}
	if got := rgbAt(r.cur, x+newRing-1, y); got != cardkit.Opaque(pal.Text) {
		t.Errorf("the new dot's ring is %v, want the text colour", got)
	}
	ox, oy := int(r.px[1]), int(r.py[1])
	if got, want := rgbAt(r.cur, ox, oy), over(pal.Companion, rgbAt(r.base, ox, oy), activeTint); got != want {
		t.Errorf("the active dot is %v, want the dimmed companion colour %v", got, want)
	}
	if got := rgbAt(r.cur, ox+activeR+2, oy); got != rgbAt(r.base, ox+activeR+2, oy) {
		t.Errorf("the active dot reaches %d px: it should be smaller than a new one", activeR+2)
	}
}

// The header names the step and the counts of every frame, as Schedule
// says; the fixed text names the scope, the site and "first heard".
func TestHeaderAndFooterText(t *testing.T) {
	in := fxLive(t, 300, Week)
	_, tr, err := render(context.Background(), in, Options{Site: "meshview.dk"})
	if err != nil {
		t.Fatal(err)
	}
	fr, _ := Schedule(in)
	if len(tr.frames) != len(fr) {
		t.Fatalf("%d traced frames, %d scheduled", len(tr.frames), len(fr))
	}
	for k, f := range fr {
		runs := tr.frames[k].runs
		if len(runs) != 2 || runs[0].Text != Label(Week, f.Lo) || runs[1].Text != Counter(f) {
			t.Errorf("frame %d header %+v, want %q / %q", k, runs, Label(Week, f.Lo), Counter(f))
		}
		for _, r := range runs {
			if r.X < safeMargin || r.X+r.W > Size-safeMargin {
				t.Errorf("frame %d: %q is outside the safe margin", k, r.Text)
			}
		}
	}
	got := map[string]string{}
	for _, r := range tr.static {
		got[r.Role] = r.Text
	}
	if got["layer"] != "Network growth · Denmark" || got["site"] != "meshview.dk" || got["note"] != FirstHeard {
		t.Errorf("fixed text %v", got)
	}
}

// landBox is the box of map pixels in the background colour (the land).
func landBox(r *renderer) image.Rectangle {
	bg := cardkit.Opaque(r.pal.Background)
	var box image.Rectangle
	for y := mapRect.Min.Y; y < mapRect.Max.Y; y++ {
		for x := mapRect.Min.X; x < mapRect.Max.X; x++ {
			if rgbAt(r.base, x, y) == bg {
				box = box.Union(image.Rect(x, y, x+1, y+1))
			}
		}
	}
	return box
}

// The map is fitted to the land it is given: Denmark's regions, or one
// kommune filling the map; without land it is Denmark's box, sea only.
func TestOutlineFitsTheScope(t *testing.T) {
	inner := mapRect.Inset(mapPad)
	lemvig, name := fxKommune(t, "0665")
	for _, c := range []struct {
		name string
		land Input
	}{
		{"denmark", Input{Scope: "Denmark", Land: fxDenmark(t)}},
		{"kommune", Input{Scope: name, Land: lemvig}},
	} {
		c.land.Today = day(t, "2026-12-17")
		r, err := newRenderer(c.land, Options{})
		if err != nil {
			t.Fatal(err)
		}
		box := landBox(r)
		if box.Empty() || !box.In(inner.Inset(-2)) {
			t.Errorf("%s: land %v, want inside %v", c.name, box, inner)
		}
		if box.Dx() < inner.Dx()-8 && box.Dy() < inner.Dy()-8 {
			t.Errorf("%s: land %v does not fill %v either way", c.name, box, inner)
		}
	}
	r, err := newRenderer(Input{Today: day(t, "2026-12-17")}, Options{})
	if err != nil {
		t.Fatal(err)
	}
	if box := landBox(r); !box.Empty() {
		t.Errorf("no land given, yet land drawn at %v", box)
	}
}

// rowPos is a position at longitude lon whose centre proj puts on pixel
// row y (latitude found by bisection: the row falls as latitude rises).
func rowPos(t *testing.T, proj areacard.Projection, lon int32, y int) areacard.Point {
	t.Helper()
	row := func(lat int32) int { return proj.Point(areacard.Point{Lon: lon, Lat: lat}).Y >> cardkit.FracBits }
	lo, hi := int32(5_000_000), int32(6_000_000) // 50°N .. 60°N: row(lo) > y > row(hi)
	for hi-lo > 1 {
		mid := lo + (hi-lo)/2
		if row(mid) >= y {
			lo = mid
		} else {
			hi = mid
		}
	}
	if row(lo) != y {
		t.Fatalf("no latitude on row %d (got %d)", y, row(lo))
	}
	return areacard.Point{Lon: lon, Lat: lo}
}

// PR #1442 owner decision (option b): the GIF counts only the nodes it can
// draw inside the map frame. A node whose centre is outside it is left out
// of the picture and of "N active · M new", and the first frame does not
// start at it; a node on the frame's last row is drawn and counted. The GIF
// with the outside nodes is byte for byte the GIF without them.
func TestNodesOutsideTheFrameAreNeitherDrawnNorCounted(t *testing.T) {
	today := day(t, "2026-12-17")
	lemvig, name := fxKommune(t, "0665")
	proj, ok := areacard.FitProjection(lemvig, mapRect.Inset(mapPad))
	if !ok {
		t.Fatal("no projection for Lemvig")
	}
	const lemvigLon = 820_000 // 8.2°E, through the kommune
	mid := (mapRect.Min.Y + mapRect.Max.Y) / 2
	inside := Node{Pos: rowPos(t, proj, lemvigLon, mid), Role: "repeater", First: today - 60, Last: today}
	edge := Node{Pos: rowPos(t, proj, lemvigLon, mapRect.Max.Y-1), Role: "companion", First: today - 3, Last: today}
	// Its dot would still reach into the map, but its centre is outside.
	past := Node{Pos: rowPos(t, proj, lemvigLon, mapRect.Max.Y+4), Role: "repeater", First: today - 200, Last: today}
	far := Node{Pos: denmarkPos(0), Role: "repeater", First: today - 300, Last: today} // Copenhagen
	with := Input{Scope: name, Step: Month, Today: today, Land: lemvig, Nodes: []Node{far, past, inside, edge}}
	without := Input{Scope: name, Step: Month, Today: today, Land: lemvig, Nodes: []Node{inside, edge}}

	r, err := newRenderer(with, Options{})
	if err != nil {
		t.Fatal(err)
	}
	if got := len(r.in.Nodes); got != 2 {
		t.Errorf("%d nodes kept, want 2 (inside and on the edge)", got)
	}
	first, last := r.frames[0], r.frames[len(r.frames)-1]
	if lo, _ := stepAt(Month, inside.First); first.Lo != lo {
		t.Errorf("the first frame starts on day %d, want %d (the inside node's month, not an outside node's)", first.Lo, lo)
	}
	if first.Active != 1 || first.New != 1 || last.Active != 2 || last.New != 1 {
		t.Errorf("counters %+v .. %+v, want 1 active · 1 new .. 2 active · 1 new", first, last)
	}
	// The edge node is drawn: the last frame differs from the base around it.
	r.scratch(len(r.frames) - 1)
	x, y := proj.Point(edge.Pos).X>>cardkit.FracBits, mapRect.Max.Y-1
	if o := r.cur.PixOffset(x, y); bytes.Equal(r.cur.Pix[o:o+4], r.base.Pix[o:o+4]) {
		t.Error("the node on the frame's edge is not drawn")
	}

	a, err := Render(context.Background(), with, Options{Site: "meshview.dk"})
	if err != nil {
		t.Fatal(err)
	}
	b, err := Render(context.Background(), without, Options{Site: "meshview.dk"})
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(a, b) {
		t.Error("the GIF with nodes outside the frame differs from the GIF without them")
	}

	// On the whole network's map, foreign nodes near the border are
	// inside the frame and count; one in Oslo is not.
	dk := Input{Scope: "Denmark", Step: Month, Today: today, Land: fxDenmark(t), Nodes: []Node{
		{Pos: areacard.Point{Lat: 5_960_000, Lon: 1_075_000}, Role: "repeater", First: today - 90, Last: today}, // Oslo
		{Pos: areacard.Point{Lat: 5_560_500, Lon: 1_300_380}, Role: "repeater", First: today - 60, Last: today}, // Malmö
		{Pos: areacard.Point{Lat: 5_479_370, Lon: 944_700}, Role: "repeater", First: today - 30, Last: today},   // Flensburg
	}}
	rd, err := newRenderer(dk, Options{})
	if err != nil {
		t.Fatal(err)
	}
	if got := len(rd.in.Nodes); got != 2 || rd.frames[len(rd.frames)-1].Active != 2 {
		t.Errorf("Denmark's map keeps %d nodes, counts %d; want Malmö and Flensburg (2), not Oslo", got, rd.frames[len(rd.frames)-1].Active)
	}
	if lo, _ := stepAt(Month, today-60); rd.frames[0].Lo != lo {
		t.Errorf("Denmark's first frame starts on day %d, want %d (Malmö's month, not Oslo's)", rd.frames[0].Lo, lo)
	}
}

func TestDeterministic(t *testing.T) {
	in := fxLive(t, 500, Week)
	a, err := Render(context.Background(), in, Options{Site: "meshview.dk"})
	if err != nil {
		t.Fatal(err)
	}
	b, _ := Render(context.Background(), in, Options{Site: "meshview.dk"})
	if !bytes.Equal(a, b) {
		t.Error("two renders of one input differ")
	}
}

// fxBudget is the plan's budget input: 3,000 nodes over 33 weeks.
func fxBudget(t testing.TB) Input {
	today := day(t, "2026-12-17")
	return Input{Scope: "Denmark", Step: Week, Today: today, Land: fxDenmark(t), Nodes: fxNodes(3000, today-7*32, today)}
}

// The size bound: the budget input, and the longest GIF (MaxFrames weekly
// frames of 3,000 nodes), stay under MaxBytes (4 MB).
func TestGIFSizeBound(t *testing.T) {
	if raceEnabled {
		t.Skip("slow under -race; CI runs it in the step without -race")
	}
	long := fxBudget(t)
	long.Nodes = fxNodes(3000, long.Today-7*(MaxFrames+20), long.Today)
	// #1460: the worst case, MaxFrames days of 3,000 nodes with foreign
	// nodes and milestones.
	for name, in := range map[string]Input{"33 weeks": fxBudget(t), "MaxFrames weeks": long, "MaxFrames days, foreign, milestones": fxWorst(t)} {
		b, err := Render(context.Background(), in, Options{Site: "meshview.dk"})
		if err != nil {
			t.Fatal(err)
		}
		g := decode(t, b)
		t.Logf("%s: %d frames, %d bytes (%.2f MB)", name, len(g.Image), len(b), float64(len(b))/(1<<20))
		if len(b) > MaxBytes {
			t.Errorf("%s: %d bytes, more than MaxBytes %d", name, len(b), MaxBytes)
		}
	}
}

// The time budget (#1038 M6 plan): under 2 s for 33 weekly frames of
// 3,000 nodes on a CI runner. Best of 3, without -race.
const budgetLimit = 2 * time.Second

// #1460: the worst case (fxWorst, 104 day frames of 3,000 nodes with
// foreign nodes and milestones) stays within the same budget.
func TestRenderWithinBudget(t *testing.T) {
	if raceEnabled {
		t.Skip("timing is meaningless under -race")
	}
	in := fxBudget(t)
	if fr, _ := Schedule(in); len(fr) != 33 {
		t.Fatalf("the budget input has %d frames, want 33", len(fr))
	}
	for name, in := range map[string]Input{"33 weekly frames of 3,000 nodes": in, "104 day frames of 3,000 nodes, foreign, milestones": fxWorst(t)} {
		var times []time.Duration
		for i := 0; i < 3; i++ {
			start := time.Now()
			if _, err := Render(context.Background(), in, Options{Site: "meshview.dk"}); err != nil {
				t.Fatal(err)
			}
			times = append(times, time.Since(start))
		}
		sort.Slice(times, func(i, j int) bool { return times[i] < times[j] })
		if times[0] > budgetLimit {
			t.Errorf("%s: %v per GIF, limit %v", name, times[0], budgetLimit)
		} else {
			t.Logf("%s: %v per GIF (best of 3; limit %v)", name, times[0], budgetLimit)
		}
	}
}

// BenchmarkRender is the perf proof: the budget input, and the longest GIF.
//
//	go test -run '^$' -bench Render -benchmem
func BenchmarkRender(b *testing.B) {
	long := fxBudget(b)
	long.Nodes = fxNodes(3000, long.Today-7*(MaxFrames+20), long.Today)
	for _, c := range []struct {
		name string
		in   Input
	}{{"3000-nodes-33-weeks", fxBudget(b)}, {"3000-nodes-104-weeks", long}, {"3000-nodes-104-days-foreign-milestones", fxWorst(b)}} {
		b.Run(c.name, func(b *testing.B) {
			b.ReportAllocs()
			var size int
			for i := 0; i < b.N; i++ {
				out, err := Render(context.Background(), c.in, Options{Site: "meshview.dk"})
				if err != nil {
					b.Fatal(err)
				}
				size = len(out)
			}
			b.ReportMetric(math.Round(float64(size)/1024), "KiB/gif")
		})
	}
}

// A stamped dot has cardkit Disc's pixels exactly, also over a coloured
// background and clipped to a cell.
func TestStampIsDisc(t *testing.T) {
	c := color.NRGBA{0xD5, 0x5E, 0x00, activeTint}
	for _, m := range []mask{activeMask, ringMask, coreMask} {
		a := image.NewRGBA(image.Rect(0, 0, 64, 64))
		ca := cardkit.Canvas{Img: a}
		ca.Clear(a.Rect, color.NRGBA{15, 15, 35, 255})
		b := image.NewRGBA(a.Rect)
		copy(b.Pix, a.Pix)
		ca.Disc(30, 31, m.r, c)
		stamp(&cardkit.Canvas{Img: b}, m, 30, 31, c)
		if !bytes.Equal(a.Pix, b.Pix) {
			t.Errorf("radius %d: the stamp differs from Disc", m.r)
		}
		clip := image.Rect(28, 20, 60, 32)
		d := image.NewRGBA(a.Rect)
		ca.Clear(a.Rect, color.NRGBA{15, 15, 35, 255})
		copy(d.Pix, a.Pix)
		stamp(&cardkit.Canvas{Img: d.SubImage(clip).(*image.RGBA)}, m, 30, 31, c)
		ca.Disc(30, 31, m.r, c)
		for y := 0; y < 64; y++ {
			for x := 0; x < 64; x++ {
				in := image.Pt(x, y).In(clip)
				if want := a.RGBAAt(x, y); in && d.RGBAAt(x, y) != want {
					t.Fatalf("radius %d: clipped stamp differs at %d,%d", m.r, x, y)
				}
				if !in && d.RGBAAt(x, y) != (color.RGBA{15, 15, 35, 255}) {
					t.Fatalf("radius %d: clipped stamp drew outside the clip at %d,%d", m.r, x, y)
				}
			}
		}
	}
}

// errAfter is a context whose Err is nil for its first n calls and
// context.Canceled after: a caller that gave up while frames were drawn.
type errAfter struct {
	context.Context
	n     int
	calls int
}

func (c *errAfter) Err() error {
	if c.calls++; c.calls > c.n {
		return context.Canceled
	}
	return nil
}

// A render whose context ends stops between frames with the context's
// error and no GIF: the server's timeout and a caller that left both end
// the work (and give back its render slot) instead of drawing every frame.
func TestRenderStopsWhenItsContextEnds(t *testing.T) {
	in := fxLive(t, 200, Week)
	fr, _ := Schedule(in)
	if len(fr) < 10 {
		t.Fatalf("fixture has %d frames", len(fr))
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if b, err := Render(ctx, in, Options{}); !errors.Is(err, context.Canceled) || b != nil {
		t.Errorf("a cancelled context: %d bytes, %v; want no GIF and context.Canceled", len(b), err)
	}
	c := &errAfter{Context: context.Background(), n: 3}
	if b, err := Render(c, in, Options{}); !errors.Is(err, context.Canceled) || b != nil {
		t.Errorf("cancelled after 3 checks: %d bytes, %v; want no GIF and context.Canceled", len(b), err)
	}
	if c.calls != 4 {
		t.Errorf("Err was read %d times; want it read before each frame, the render stopping at the 4th", c.calls)
	}
	// A live context is read once per frame, no more.
	c = &errAfter{Context: context.Background(), n: 1 << 30}
	if _, err := Render(c, in, Options{}); err != nil {
		t.Fatal(err)
	}
	if c.calls != len(fr) {
		t.Errorf("Err read %d times for %d frames", c.calls, len(fr))
	}
}
