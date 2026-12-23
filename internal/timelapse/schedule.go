package timelapse

import (
	"sort"
	"strconv"
	"strings"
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
	if s == Day {
		return day, day
	}
	if s == Week {
		lo = day - weekday(day)
		return lo, lo + 6
	}
	t := dayTime(day)
	first := time.Date(t.Year(), t.Month(), 1, 0, 0, 0, 0, time.UTC)
	return dayOf(first), dayOf(first.AddDate(0, 1, 0)) - 1
}

// Label is the step's name: "17 Nov 2026" (the Growth tab's day),
// "Week 47 · Nov 2026" (the ISO week, named by the month and year of its
// Thursday, ISO 8601's rule) or "Nov 2026".
func Label(s Step, lo int) string {
	if s == Day {
		t := dayTime(lo)
		return strconv.Itoa(t.Day()) + " " + monthShort[t.Month()-1] + " " + strconv.Itoa(t.Year())
	}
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
	if in.Step != Week && in.Step != Month && in.Step != Day || in.Today < 0 || in.Today > MaxDay || in.Range < 0 || in.Range > MaxDay {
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
// earliest first heard (or the range's first day, when that is later) to
// the one that holds Today, at most the newest MaxFrames. With no node it
// is Today's step alone. Each frame's counts are two binary searches over
// the sorted days: O(n log n) in all. A node first heard before the first
// frame is active in it, not new.
func Schedule(in Input) ([]Frame, error) {
	fr, _, err := schedule(in)
	return fr, err
}

// schedule is Schedule, and whether it kept only the newest MaxFrames.
func schedule(in Input) ([]Frame, bool, error) {
	if err := validate(in); err != nil {
		return nil, false, err
	}
	first := in.Today
	firsts := make([]int, len(in.Nodes))
	lasts := make([]int, len(in.Nodes))
	for i, n := range in.Nodes {
		firsts[i], lasts[i] = n.First, n.Last
		first = min(first, n.First)
	}
	if in.Range > 0 {
		first = max(first, rangeStart(in))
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
	cut := len(los) > MaxFrames
	if cut {
		los = los[len(los)-MaxFrames:]
	}
	out := make([]Frame, len(los))
	for i, lo := range los {
		_, hi := stepAt(in.Step, lo)
		upto := sort.SearchInts(firsts, hi+1) // first heard by the end
		gone := sort.SearchInts(lasts, lo)    // last heard before the start
		out[i] = Frame{Lo: lo, Hi: hi, Active: upto - gone, New: upto - sort.SearchInts(firsts, lo)}
	}
	return out, cut, nil
}

// frameComment is frame k's GIF comment (#1460): its days and numbers in
// 7-bit ASCII, "frame=0 lo=2026-11-02 hi=2026-11-08 active=2 new=2", the
// numbers its header draws.
func frameComment(k int, f Frame) string {
	return "frame=" + strconv.Itoa(k) + " lo=" + dayTime(f.Lo).Format("2006-01-02") + " hi=" + dayTime(f.Hi).Format("2006-01-02") +
		" active=" + strconv.Itoa(f.Active) + " new=" + strconv.Itoa(f.New)
}

// rangeStart is the range's first day (Range > 0).
func rangeStart(in Input) int { return in.Today - in.Range + 1 }

var roleWords = map[string]string{"repeater": "repeaters", "companion": "companions", "room": "rooms", "sensor": "sensors"}

// Selection is what the header adds to the scope for the choice (#1460),
// short and in English: the node types ("Repeaters and rooms") and the
// period ("90 days", "1 year"), or "Last 104 days" when only the newest
// MaxFrames steps are shown. Every type and the whole history add
// nothing: "" for the default GIF.
func Selection(in Input, cut bool) string {
	var parts, names []string
	for _, r := range NodeRoles {
		for _, want := range in.Roles {
			if want == r {
				names = append(names, roleWords[r])
				break
			}
		}
	}
	if n := len(names); n > 0 && n < len(NodeRoles) {
		s := names[0]
		if n > 1 {
			s = strings.Join(names[:n-1], ", ") + " and " + names[n-1]
		}
		parts = append(parts, strings.ToUpper(s[:1])+s[1:])
	}
	switch {
	case cut:
		unit := map[Step]string{Day: " days", Week: " weeks", Month: " months"}[in.Step]
		parts = append(parts, "Last "+strconv.Itoa(MaxFrames)+unit)
	case in.Range == 365:
		parts = append(parts, "1 year")
	case in.Range == 1:
		parts = append(parts, "1 day")
	case in.Range > 0:
		parts = append(parts, strconv.Itoa(in.Range)+" days")
	}
	return strings.Join(parts, " · ")
}
