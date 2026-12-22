package timelapse

import (
	"sort"
	"strconv"
	"time"

	"github.com/meshcore-analyzer/cardkit"
)

// Frame is one step of the timelapse.
type Frame struct {
	// Lo and Hi are the UTC day numbers the step covers, both included.
	Lo, Hi int
	// Active is the nodes heard in or after the step that were first heard
	// by its end (the time machine's "active", new ones included); New the
	// ones first heard in it.
	Active, New int
}

// MaxDay bounds every day number (year 2500): far beyond any real date,
// small enough that no step arithmetic overflows. Days are from 0
// (1970-01-01) to MaxDay; the caller leaves out a node outside them.
const MaxDay = 194_000

var monthShort = [12]string{"Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"}

func dayTime(day int) time.Time { return time.Unix(int64(day)*86400, 0).UTC() }

func dayOf(t time.Time) int { return int(t.Unix() / 86400) }

// weekday is the ISO weekday of day, 0 for Monday (1970-01-01 was a
// Thursday).
func weekday(day int) int { return ((day+3)%7 + 7) % 7 }

// stepAt is the step of s that holds day.
func stepAt(s Step, day int) (lo, hi int) {
	if s == Week {
		lo = day - weekday(day)
		return lo, lo + 6
	}
	t := dayTime(day)
	first := time.Date(t.Year(), t.Month(), 1, 0, 0, 0, 0, time.UTC)
	return dayOf(first), dayOf(first.AddDate(0, 1, 0)) - 1
}

// Label is the step's name: "Week 47 · Nov 2026" (the ISO week, named by
// the month and year of its Thursday, ISO 8601's rule) or "Nov 2026".
func Label(s Step, lo int) string {
	if s == Week {
		th := dayTime(lo + 3)
		_, w := th.ISOWeek()
		return "Week " + strconv.Itoa(w) + " · " + monthShort[th.Month()-1] + " " + strconv.Itoa(th.Year())
	}
	t := dayTime(lo)
	return monthShort[t.Month()-1] + " " + strconv.Itoa(t.Year())
}

// Counter is the frame's counter: "870 active · 21 new".
func Counter(f Frame) string {
	return cardkit.FmtCount(f.Active) + " active · " + cardkit.FmtCount(f.New) + " new"
}

func validate(in Input) error {
	if in.Step != Week && in.Step != Month || in.Today < 0 || in.Today > MaxDay {
		return ErrInput
	}
	for _, n := range in.Nodes {
		if n.First < 0 || n.Last < n.First || n.Last > MaxDay {
			return ErrInput
		}
	}
	return nil
}

// Schedule is the frames of in: one per step from the one that holds the
// earliest first heard to the one that holds Today, at most the newest
// MaxFrames. With no node it is Today's step alone. Each frame's counts
// are two binary searches over the sorted days: O(n log n) in all.
func Schedule(in Input) ([]Frame, error) {
	if err := validate(in); err != nil {
		return nil, err
	}
	first := in.Today
	firsts := make([]int, len(in.Nodes))
	lasts := make([]int, len(in.Nodes))
	for i, n := range in.Nodes {
		firsts[i], lasts[i] = n.First, n.Last
		first = min(first, n.First)
	}
	sort.Ints(firsts)
	sort.Ints(lasts)
	var los []int
	endLo, _ := stepAt(in.Step, in.Today)
	for lo, _ := stepAt(in.Step, first); ; {
		los = append(los, lo)
		if lo >= endLo {
			break
		}
		_, hi := stepAt(in.Step, lo)
		lo = hi + 1
	}
	if len(los) > MaxFrames {
		los = los[len(los)-MaxFrames:]
	}
	out := make([]Frame, len(los))
	for i, lo := range los {
		_, hi := stepAt(in.Step, lo)
		upto := sort.SearchInts(firsts, hi+1) // first heard by the end
		gone := sort.SearchInts(lasts, lo)    // last heard before the start
		out[i] = Frame{Lo: lo, Hi: hi, Active: upto - gone, New: upto - sort.SearchInts(firsts, lo)}
	}
	return out, nil
}
