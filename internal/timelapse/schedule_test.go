package timelapse

import (
	"context"
	"errors"
	"testing"
	"time"
)

// day is the UTC day number of "YYYY-MM-DD".
func day(t testing.TB, s string) int {
	t.Helper()
	d, err := time.Parse("2006-01-02", s)
	if err != nil {
		t.Fatal(err)
	}
	return dayOf(d)
}

func node(t testing.TB, role, first, last string) Node {
	return Node{Pos: denmarkPos(0), Role: role, First: day(t, first), Last: day(t, last)}
}

// fxSchedule: first heard from Monday 2 November 2026; today is Thursday
// 17 December 2026.
func fxSchedule(t testing.TB, s Step) Input {
	return Input{Scope: "Denmark", Step: s, Today: day(t, "2026-12-17"), Nodes: []Node{
		node(t, "repeater", "2026-11-02", "2026-12-17"), // heard to today
		node(t, "repeater", "2026-11-04", "2026-11-10"), // silent after week 46
		node(t, "companion", "2026-11-18", "2026-11-18"),
		node(t, "room", "2026-12-01", "2026-12-16"),
		node(t, "sensor", "2026-12-15", "2026-12-15"),
	}}
}

type wantFrame struct {
	label, counter string
}

func checkFrames(t *testing.T, in Input, want []wantFrame) []Frame {
	t.Helper()
	fr, err := Schedule(in)
	if err != nil {
		t.Fatal(err)
	}
	if len(fr) != len(want) {
		t.Fatalf("%d frames, want %d: %+v", len(fr), len(want), fr)
	}
	for i, f := range fr {
		if got := Label(in.Step, f.Lo); got != want[i].label {
			t.Errorf("frame %d label %q, want %q", i, got, want[i].label)
		}
		if got := Counter(f); got != want[i].counter {
			t.Errorf("frame %d (%s) counter %q, want %q", i, want[i].label, got, want[i].counter)
		}
	}
	return fr
}

// One frame per ISO week from the week of the first first-heard to the
// week of today, each a Monday-to-Sunday step.
func TestScheduleWeeks(t *testing.T) {
	fr := checkFrames(t, fxSchedule(t, Week), []wantFrame{
		{"Week 45 · Nov 2026", "2 active · 2 new"},
		{"Week 46 · Nov 2026", "2 active · 0 new"},
		{"Week 47 · Nov 2026", "2 active · 1 new"},
		{"Week 48 · Nov 2026", "1 active · 0 new"},
		{"Week 49 · Dec 2026", "2 active · 1 new"},
		{"Week 50 · Dec 2026", "2 active · 0 new"},
		{"Week 51 · Dec 2026", "3 active · 1 new"},
	})
	for i, f := range fr {
		if weekday(f.Lo) != 0 || f.Hi != f.Lo+6 {
			t.Errorf("frame %d is %d..%d, not Monday to Sunday", i, f.Lo, f.Hi)
		}
		if i > 0 && f.Lo != fr[i-1].Hi+1 {
			t.Errorf("frame %d does not follow frame %d", i, i-1)
		}
	}
	if fr[len(fr)-1].Hi < day(t, "2026-12-17") || fr[len(fr)-1].Lo > day(t, "2026-12-17") {
		t.Errorf("the last frame does not hold today")
	}
}

func TestScheduleMonths(t *testing.T) {
	fr := checkFrames(t, fxSchedule(t, Month), []wantFrame{
		{"Nov 2026", "3 active · 3 new"},
		{"Dec 2026", "3 active · 2 new"},
	})
	if fr[0].Lo != day(t, "2026-11-01") || fr[0].Hi != day(t, "2026-11-30") || fr[1].Hi != day(t, "2026-12-31") {
		t.Errorf("months %+v", fr)
	}
}

// ISO weeks across a year end are named by their Thursday: 2026 has 53.
func TestWeekLabelsAcrossTheYear(t *testing.T) {
	for _, c := range []struct{ day, want string }{
		{"2026-12-31", "Week 53 · Dec 2026"},
		{"2027-01-03", "Week 53 · Dec 2026"},
		{"2027-01-04", "Week 1 · Jan 2027"},
		{"2025-12-29", "Week 1 · Jan 2026"},
		{"2026-01-01", "Week 1 · Jan 2026"},
	} {
		lo, _ := stepAt(Week, day(t, c.day))
		if got := Label(Week, lo); got != c.want {
			t.Errorf("%s: %q, want %q", c.day, got, c.want)
		}
	}
	if got := Label(Month, day(t, "2027-02-01")); got != "Feb 2027" {
		t.Errorf("month label %q", got)
	}
}

// A history longer than MaxFrames steps keeps the newest; nodes first
// heard before the first frame are on it already.
func TestScheduleKeepsTheNewestFrames(t *testing.T) {
	in := Input{Step: Week, Today: day(t, "2026-12-17"), Nodes: []Node{
		node(t, "repeater", "2020-01-06", "2026-12-17"),
		node(t, "repeater", "2026-12-15", "2026-12-15"),
	}}
	fr, err := Schedule(in)
	if err != nil {
		t.Fatal(err)
	}
	if len(fr) != MaxFrames {
		t.Fatalf("%d frames, want MaxFrames %d", len(fr), MaxFrames)
	}
	last := fr[len(fr)-1]
	if last.Lo > in.Today || last.Hi < in.Today {
		t.Errorf("the last frame %d..%d does not hold today %d", last.Lo, last.Hi, in.Today)
	}
	if fr[0].Active != 1 || fr[0].New != 0 {
		t.Errorf("first frame %+v: the old node should be active, not new", fr[0])
	}
	in.Step = Month
	if fr, _ := Schedule(in); len(fr) != 84 {
		t.Errorf("Jan 2020..Dec 2026 is %d monthly frames, want 84", len(fr))
	}
}

func TestScheduleWithoutNodes(t *testing.T) {
	checkFrames(t, Input{Step: Month, Today: day(t, "2026-12-17")}, []wantFrame{{"Dec 2026", "0 active · 0 new"}})
}

func TestScheduleRefusesBadInput(t *testing.T) {
	ok := fxSchedule(t, Week)
	for name, mut := range map[string]func(*Input){
		"step":       func(in *Input) { in.Step = 7 },
		"today":      func(in *Input) { in.Today = -1 },
		"far future": func(in *Input) { in.Today = MaxDay + 1 },
		"last first": func(in *Input) { in.Nodes = []Node{{First: 10, Last: 9}} },
		"negative":   func(in *Input) { in.Nodes = []Node{{First: -1, Last: 9}} },
	} {
		in := ok
		in.Nodes = append([]Node(nil), ok.Nodes...)
		mut(&in)
		if _, err := Schedule(in); !errors.Is(err, ErrInput) {
			t.Errorf("%s: err %v, want ErrInput", name, err)
		}
		if _, err := Render(context.Background(), in, Options{}); !errors.Is(err, ErrInput) {
			t.Errorf("%s: Render err %v, want ErrInput", name, err)
		}
	}
}

// #1460: one frame per UTC day, named as the Growth tab names a day.
func TestScheduleDays(t *testing.T) {
	in := fxSchedule(t, Day)
	fr, err := Schedule(in)
	if err != nil {
		t.Fatal(err)
	}
	// Monday 2 November to Thursday 17 December: 46 days.
	if len(fr) != 46 {
		t.Fatalf("%d day frames, want 46", len(fr))
	}
	for i, f := range fr {
		if f.Lo != f.Hi || f.Lo != day(t, "2026-11-02")+i {
			t.Fatalf("frame %d is %d..%d, want one day", i, f.Lo, f.Hi)
		}
	}
	for _, c := range []struct {
		day, label, counter string
	}{
		{"2026-11-02", "2 Nov 2026", "1 active · 1 new"},
		{"2026-11-04", "4 Nov 2026", "2 active · 1 new"},
		{"2026-11-11", "11 Nov 2026", "1 active · 0 new"}, // the second repeater went silent on the 10th
		{"2026-11-18", "18 Nov 2026", "2 active · 1 new"},
		{"2026-12-17", "17 Dec 2026", "1 active · 0 new"}, // the room was last heard on the 16th
	} {
		f := fr[day(t, c.day)-fr[0].Lo]
		if got := Label(Day, f.Lo); got != c.label {
			t.Errorf("%s: label %q, want %q", c.day, got, c.label)
		}
		if got := Counter(f); got != c.counter {
			t.Errorf("%s: counter %q, want %q", c.day, got, c.counter)
		}
	}
}

// #1460: a range starts the GIF at the step that holds the range's first
// day. A node first heard before that step is active in the first frame,
// never new; one first heard inside the first step is new there.
func TestScheduleRange(t *testing.T) {
	today := day(t, "2026-12-17")
	// 30 days end on the 17th: the first day is Wednesday 18 November, in
	// week 47 (Monday 16 to Sunday 22 November).
	in := fxSchedule(t, Week)
	in.Range = 30
	fr := checkFrames(t, in, []wantFrame{
		{"Week 47 · Nov 2026", "2 active · 1 new"}, // the first repeater (2 Nov) active, the companion (18 Nov) new
		{"Week 48 · Nov 2026", "1 active · 0 new"},
		{"Week 49 · Dec 2026", "2 active · 1 new"},
		{"Week 50 · Dec 2026", "2 active · 0 new"},
		{"Week 51 · Dec 2026", "3 active · 1 new"},
	})
	if fr[0].Lo != day(t, "2026-11-16") {
		t.Errorf("first frame starts on %d, want Monday 16 November", fr[0].Lo)
	}
	// By day, 30 days: 18 November to 17 December, one frame each.
	in.Step = Day
	fr, err := Schedule(in)
	if err != nil {
		t.Fatal(err)
	}
	if len(fr) != 30 || fr[0].Lo != today-29 || fr[29].Lo != today {
		t.Fatalf("30 days by day: %d frames from %d, want 30 from %d", len(fr), fr[0].Lo, today-29)
	}
	if fr[0].Active != 2 || fr[0].New != 1 {
		t.Errorf("first day %+v, want 2 active (one first heard before the range) and 1 new", fr[0])
	}
	// 90 days by day: from 19 September; the history starts on 2
	// November, so the GIF starts there (no empty frames before it).
	in.Range = 90
	if fr, _ := Schedule(in); len(fr) != 46 || fr[0].Lo != day(t, "2026-11-02") {
		t.Errorf("90 days of a 46-day history: %d frames from %d, want 46 from 2 November", len(fr), fr[0].Lo)
	}
	// A range of one day: today alone.
	in.Range = 1
	if fr, _ := Schedule(in); len(fr) != 1 || fr[0].Lo != today || fr[0].Active != 1 || fr[0].New != 0 {
		t.Errorf("one day: %+v", fr)
	}
}

// #1460: by day, a year (or the whole history) keeps the newest MaxFrames
// days, and says it was cut.
func TestScheduleDaysKeepTheNewest(t *testing.T) {
	today := day(t, "2026-12-17")
	in := Input{Step: Day, Today: today, Range: 365, Nodes: []Node{
		node(t, "repeater", "2026-01-05", "2026-12-17"),
		node(t, "repeater", "2026-12-15", "2026-12-15"),
	}}
	for _, rng := range []int{365, 0} {
		in.Range = rng
		fr, cut, err := schedule(in)
		if err != nil {
			t.Fatal(err)
		}
		if len(fr) != MaxFrames || !cut || fr[0].Lo != today-MaxFrames+1 || fr[len(fr)-1].Lo != today {
			t.Fatalf("range %d by day: %d frames from %d, cut %v; want the newest %d, cut", rng, len(fr), fr[0].Lo, cut, MaxFrames)
		}
		if fr[0].Active != 1 || fr[0].New != 0 {
			t.Errorf("range %d: first frame %+v, the old node should be active, not new", rng, fr[0])
		}
	}
	in.Range = 90
	if fr, cut, _ := schedule(in); len(fr) != 90 || cut {
		t.Errorf("90 days by day: %d frames, cut %v; want 90, not cut", len(fr), cut)
	}
}

// #1460: a range is days, never negative.
func TestScheduleRefusesANegativeRange(t *testing.T) {
	in := fxSchedule(t, Day)
	in.Range = -1
	if _, err := Schedule(in); !errors.Is(err, ErrInput) {
		t.Errorf("range -1: %v, want ErrInput", err)
	}
	in.Step = 3
	in.Range = 0
	if _, err := Schedule(in); !errors.Is(err, ErrInput) {
		t.Errorf("step 3: %v, want ErrInput", err)
	}
}
