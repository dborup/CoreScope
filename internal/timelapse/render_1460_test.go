package timelapse

// #1460: the GIF follows every setting chosen on the page: node types
// (Roles), a range, day steps, and the article milestones (growth.events).
// The header names the choice; a milestone's label stays MilestoneFrames
// frames; the size budget holds at run time; each frame carries its
// numbers as a GIF comment.

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"strings"
	"testing"

	"github.com/meshcore-analyzer/areacard"
)

// staticRun is the text of the base's run with role, "" if none.
func staticRun(t *testing.T, in Input) (textRun, *renderer) {
	t.Helper()
	r, err := newRenderer(in, Options{Site: "meshview.dk"})
	if err != nil {
		t.Fatal(err)
	}
	for _, run := range r.tr.static {
		if run.Role == "layer" {
			return run, r
		}
	}
	t.Fatal("no layer run")
	return textRun{}, nil
}

var allRoles = []string{"repeater", "companion", "room", "sensor"}

// The header names what is chosen, short and in English: the node types
// and the period. Every type and the whole history add nothing, so the
// default GIF keeps its header. A cut history names the period shown.
func TestHeaderNamesTheSelection(t *testing.T) {
	for _, c := range []struct {
		roles []string
		rng   int
		step  Step
		want  string
	}{
		{nil, 0, Week, "Network growth · Denmark"},
		{allRoles, 0, Week, "Network growth · Denmark"},
		{[]string{"repeater"}, 90, Day, "Network growth · Denmark · Repeaters · 90 days"},
		{[]string{"repeater"}, 30, Day, "Network growth · Denmark · Repeaters · 30 days"},
		{[]string{"repeater", "room"}, 0, Week, "Network growth · Denmark · Repeaters and rooms"},
		{[]string{"room", "repeater"}, 0, Week, "Network growth · Denmark · Repeaters and rooms"},
		{[]string{"companion", "room", "sensor"}, 365, Week, "Network growth · Denmark · Companions, rooms and sensors · 1 year"},
		{nil, 365, Month, "Network growth · Denmark · 1 year"},
		// fxLive's history is 140 days: by day, the newest 104 are shown.
		{nil, 0, Day, "Network growth · Denmark · Last 104 days"},
		{[]string{"sensor"}, 365, Day, "Network growth · Denmark · Sensors · Last 104 days"},
		{nil, 90, Day, "Network growth · Denmark · 90 days"},
	} {
		in := fxLive(t, 50, c.step)
		in.Roles, in.Range = c.roles, c.rng
		run, _ := staticRun(t, in)
		if run.Text != c.want {
			t.Errorf("roles %v range %d step %d: %q, want %q", c.roles, c.rng, c.step, run.Text, c.want)
		}
	}
	// A long scope name is cut, never the choice, and the line stays
	// inside the safe margin.
	in := fxLive(t, 50, Day)
	in.Scope = strings.Repeat("Ringkøbing-Skjern ", 6) + "Kommune"
	in.Roles, in.Range = []string{"companion", "room", "sensor"}, 365
	run, _ := staticRun(t, in)
	if !strings.HasSuffix(run.Text, "… · Companions, rooms and sensors · Last 104 days") || !strings.HasPrefix(run.Text, "Network growth · Ringkøbing") {
		t.Errorf("long scope: %q, want the scope cut and the choice whole", run.Text)
	}
	if run.X < safeMargin || run.X+run.W > Size-safeMargin {
		t.Errorf("long scope: %q spans %d..%d, outside the safe margin", run.Text, run.X, run.X+run.W)
	}
}

// A cut by week or by month names its own unit (PR #1466 review, mutant
// M9): a history longer than 104 weeks or months keeps the newest 104.
func TestHeaderNamesTheCutUnit(t *testing.T) {
	for _, c := range []struct {
		step Step
		days int
		want string
	}{
		{Week, 800, "Network growth · Denmark · Last 104 weeks"},
		{Month, 3300, "Network growth · Denmark · Repeaters · Last 104 months"},
	} {
		in := fxLive(t, 50, c.step)
		in.Nodes = fxNodes(50, in.Today-c.days, in.Today)
		if c.step == Month {
			in.Roles = []string{"repeater"}
		}
		run, _ := staticRun(t, in)
		if run.Text != c.want {
			t.Errorf("step %d over %d days: %q, want %q", c.step, c.days, run.Text, c.want)
		}
	}
}

// fxMarked is weekly frames over 20 weeks (21 frames, the last holding
// Thursday 17 December) with milestones: two close together, one too long
// for the column, one in the last frame, one before the first frame and
// one after today.
func fxMarked(t testing.TB) (Input, []Frame) {
	today := day(t, "2026-12-17")
	in := fxLive(t, 300, Week)
	fr, err := Schedule(in)
	if err != nil {
		t.Fatal(err)
	}
	in.Milestones = []Milestone{
		{Day: fr[0].Lo - 1, Label: "Before the first frame"},
		{Day: fr[3].Lo + 2, Label: "Launch"},
		{Day: fr[4].Lo, Label: "Second article"},
		{Day: fr[10].Hi, Label: "A label of forty characters, quite long!"},
		{Day: today, Label: "Today's news"},
		{Day: today + 1, Label: "Tomorrow"},
	}
	return in, fr
}

func markTexts(ft frameTrace) []string {
	var out []string
	for _, m := range ft.marks {
		out = append(out, m.Text)
	}
	return out
}

// A milestone's label shows from the frame that holds its date for
// MilestoneFrames frames, two close ones together (oldest first); one in
// the last frame shows there (held for HoldDelay); one before the first
// frame or after today never shows. Every label fits the header's free
// column: right of the step and the counter, inside the safe margin.
func TestMilestonesStayFiveFrames(t *testing.T) {
	in, fr := fxMarked(t)
	n := len(fr)
	if n != 21 || MilestoneFrames != 5 {
		t.Fatalf("%d frames, MilestoneFrames %d; the test expects 21 and 5", n, MilestoneFrames)
	}
	_, tr, err := render(context.Background(), in, Options{Site: "meshview.dk"})
	if err != nil {
		t.Fatal(err)
	}
	long := "A label of forty characters, quite long!"
	want := func(k int) []string {
		switch {
		case k == 3:
			return []string{"Launch"}
		case k >= 4 && k <= 7:
			return []string{"Launch", "Second article"}
		case k == 8:
			return []string{"Second article"}
		case k >= 10 && k <= 14:
			return []string{long}
		case k == n-1:
			return []string{"Today's news"}
		}
		return nil
	}
	for k := range fr {
		got := markTexts(tr.frames[k])
		if fmt.Sprint(got) != fmt.Sprint(want(k)) {
			t.Errorf("frame %d: milestones %q, want %q", k, got, want(k))
		}
		right := 0
		for _, r := range tr.frames[k].runs {
			right = max(right, r.X+r.W)
		}
		for _, m := range tr.frames[k].marks {
			if m.X+m.W > Size-safeMargin || m.X <= right {
				t.Errorf("frame %d: %q spans %d..%d; the step and counter end at %d, the margin at %d", k, m.Text, m.X, m.X+m.W, right, Size-safeMargin)
			}
			if m.Y < dynRect.Min.Y || m.Y > headerBottom {
				t.Errorf("frame %d: %q on baseline %d, outside the header", k, m.Text, m.Y)
			}
		}
	}
}

// More than two milestones within MilestoneFrames frames: the two newest
// show, oldest first.
func TestMilestonesShowTheNewestTwo(t *testing.T) {
	in := fxLive(t, 300, Week)
	fr, _ := Schedule(in)
	in.Milestones = []Milestone{{Day: fr[5].Lo, Label: "One"}, {Day: fr[6].Lo, Label: "Two"}, {Day: fr[6].Hi, Label: "Three"}}
	_, tr, err := render(context.Background(), in, Options{})
	if err != nil {
		t.Fatal(err)
	}
	for k, want := range map[int]string{5: "[One]", 6: "[Two Three]", 10: "[Two Three]", 11: "[]"} {
		if got := fmt.Sprint(markTexts(tr.frames[k])); got != want {
			t.Errorf("frame %d: %s, want %s", k, got, want)
		}
	}
}

// A range leaves out the milestones before its first day, even those in
// the first frame's step.
func TestMilestonesOutsideTheRangeAreLeftOut(t *testing.T) {
	today := day(t, "2026-12-17")
	in := fxLive(t, 300, Week)
	in.Range = 30 // from Wednesday 18 November, in the week from Monday 16
	in.Milestones = []Milestone{{Day: today - 30, Label: "Tuesday 17 November"}, {Day: today - 29, Label: "Wednesday 18 November"}}
	_, tr, err := render(context.Background(), in, Options{})
	if err != nil {
		t.Fatal(err)
	}
	if got := fmt.Sprint(markTexts(tr.frames[0])); got != "[Wednesday 18 November]" {
		t.Errorf("first frame: %s, want only the milestone inside the range", got)
	}
}

// Every frame the viewer sees is the frame drawn from nothing, with
// milestones coming and going and by day.
func TestIncrementalFramesMatchAFullRedraw1460(t *testing.T) {
	marked, _ := fxMarked(t)
	days := fxLive(t, 900, Day)
	days.Roles, days.Range = []string{"repeater"}, 365
	days.Milestones = []Milestone{{Day: days.Today - 50, Label: "Launch"}, {Day: days.Today - 48, Label: "Second article"}, {Day: days.Today, Label: "Today"}}
	for name, in := range map[string]Input{"milestones by week": marked, "milestones by day": days} {
		opt := Options{Site: "meshview.dk"}
		b, _, err := render(context.Background(), in, opt)
		if err != nil {
			t.Fatal(err)
		}
		seen := compose(t, decode(t, b))
		ref, err := newRenderer(in, opt)
		if err != nil {
			t.Fatal(err)
		}
		for k := range seen {
			ref.scratch(k)
			if !bytes.Equal(ref.idx.Pix, seen[k].Pix) {
				t.Errorf("%s frame %d: differs from a full redraw", name, k)
			}
		}
	}
}

// frameComments is the GIF's comment extensions, in order.
func frameComments(t *testing.T, b []byte) []string {
	t.Helper()
	i := 13
	if b[10]&0x80 != 0 {
		i += 3 << (b[10]&7 + 1)
	}
	var out []string
	blocks := func() []byte {
		var data []byte
		for b[i] != 0 {
			data = append(data, b[i+1:i+1+int(b[i])]...)
			i += int(b[i]) + 1
		}
		i++
		return data
	}
	for {
		switch b[i] {
		case 0x3B:
			return out
		case 0x21:
			label := b[i+1]
			i += 2
			if data := blocks(); label == 0xFE {
				out = append(out, string(data))
			}
		case 0x2C: // descriptor, no local table, LZW code size, data
			i += 11
			blocks()
		default:
			t.Fatalf("bad block %#x at %d", b[i], i)
		}
	}
}

// Each frame carries its step and numbers as a 7-bit ASCII GIF comment,
// the ones the header draws, so a test or a tool can read them without
// reading pixels.
func TestFrameComments(t *testing.T) {
	for _, s := range []Step{Day, Week, Month} {
		in := fxLive(t, 300, s)
		in.Range = 90
		b, err := Render(context.Background(), in, Options{})
		if err != nil {
			t.Fatal(err)
		}
		fr, _ := Schedule(in)
		got := frameComments(t, b)
		if len(got) != len(fr) {
			t.Fatalf("step %d: %d comments for %d frames", s, len(got), len(fr))
		}
		for k, f := range fr {
			want := fmt.Sprintf("frame=%d lo=%s hi=%s active=%d new=%d", k, dayTime(f.Lo).Format("2006-01-02"), dayTime(f.Hi).Format("2006-01-02"), f.Active, f.New)
			if got[k] != want {
				t.Errorf("step %d frame %d: comment %q, want %q", s, k, got[k], want)
			}
		}
	}
}

// The size budget holds at run time: a render that would pass MaxBytes
// stops with ErrTooBig and no GIF, never a cut-off file.
func TestSizeBudgetIsEnforced(t *testing.T) {
	in := fxLive(t, 300, Week)
	b, err := Render(context.Background(), in, Options{})
	if err != nil {
		t.Fatal(err)
	}
	old := maxBytes
	t.Cleanup(func() { maxBytes = old })
	maxBytes = len(b) - 1
	if got, err := Render(context.Background(), in, Options{}); !errors.Is(err, ErrTooBig) || got != nil {
		t.Errorf("one byte over the budget: %d bytes, %v; want no GIF and ErrTooBig", len(got), err)
	}
	maxBytes = 50_000 // far below: stops early, before the last frame
	if got, err := Render(context.Background(), in, Options{}); !errors.Is(err, ErrTooBig) || got != nil {
		t.Errorf("far over the budget: %d bytes, %v", len(got), err)
	}
	maxBytes = len(b)
	if got, err := Render(context.Background(), in, Options{}); err != nil || !bytes.Equal(got, b) {
		t.Errorf("exactly at the budget: %v", err)
	}
}

// fxWorst is the worst case the plan names: 3,000 nodes, foreign on (a
// tenth of them just over the border, inside the frame), by day over a
// year (the newest 104 days), with milestones in the header.
func fxWorst(t testing.TB) Input {
	today := day(t, "2026-12-17")
	nodes := fxNodes(3000, today-150, today)
	border := []areacard.Point{{Lat: 5_560_500, Lon: 1_300_380}, {Lat: 5_479_370, Lon: 944_700}, {Lat: 5_605_000, Lon: 1_270_000}}
	for i := range nodes {
		if i%10 == 0 {
			p := border[i/10%len(border)]
			l := lcg(uint32(i))
			nodes[i].Pos = areacard.Point{Lat: p.Lat + int32(l.next(8001)-4000), Lon: p.Lon + int32(l.next(8001)-4000)}
		}
	}
	return Input{Scope: "Denmark", Step: Day, Today: today, Range: 365, Land: fxDenmark(t), Nodes: nodes, Milestones: []Milestone{
		{Day: today - 90, Label: "A label of forty characters, quite long!"}, {Day: today - 88, Label: "Second article"},
		{Day: today - 20, Label: "Third"}, {Day: today, Label: "Today's news"},
	}}
}

func TestWorstCaseFrames(t *testing.T) {
	in := fxWorst(t)
	fr, cut, err := schedule(in)
	if err != nil {
		t.Fatal(err)
	}
	if len(fr) != MaxFrames || !cut {
		t.Fatalf("the worst case has %d frames (cut %v), want %d", len(fr), cut, MaxFrames)
	}
	r, err := newRenderer(in, Options{})
	if err != nil {
		t.Fatal(err)
	}
	if len(r.in.Nodes) != 3000 {
		t.Errorf("%d of 3000 nodes inside the frame: the border nodes must count", len(r.in.Nodes))
	}
}
