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
