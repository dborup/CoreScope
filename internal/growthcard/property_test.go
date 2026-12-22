package growthcard

import (
	"bytes"
	"errors"
	"image/png"
	"math"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"testing"
	"time"
)

func TestValidateRefusesBadInput(t *testing.T) {
	good := fxNovember()
	for name, mut := range map[string]func(*GrowthCardInput){
		"month not YYYY-MM":     func(in *GrowthCardInput) { in.Month = "2026-1" },
		"month 13":              func(in *GrowthCardInput) { in.Month = "2026-13"; in.Trend[len(in.Trend)-1].Month = "2026-13" },
		"month 00":              func(in *GrowthCardInput) { in.Month = "2026-00"; in.Trend[len(in.Trend)-1].Month = "2026-00" },
		"negative count":        func(in *GrowthCardInput) { in.New.Companions = -1 },
		"negative active":       func(in *GrowthCardInput) { in.Active.Nodes = -1 },
		"active outside month":  func(in *GrowthCardInput) { in.Active.Day = "2026-12-01" },
		"active not a day":      func(in *GrowthCardInput) { in.Active.Day = "2026-11-3x" },
		"active day 32":         func(in *GrowthCardInput) { in.Active.Day = "2026-11-32" },
		"no trend":              func(in *GrowthCardInput) { in.Trend = nil },
		"trend too long":        func(in *GrowthCardInput) { in.Trend = fxTrend("2026-11", make([]int, MaxTrend+1)...) },
		"trend not ending at m": func(in *GrowthCardInput) { in.Trend = fxTrend("2026-10", 1, 2) },
		"trend out of order":    func(in *GrowthCardInput) { in.Trend[0], in.Trend[1] = in.Trend[1], in.Trend[0] },
		"trend duplicate":       func(in *GrowthCardInput) { in.Trend[1].Month = in.Trend[0].Month },
		"trend negative":        func(in *GrowthCardInput) { in.Trend[2].New = -5 },
	} {
		in := good
		in.Trend = append([]Bar(nil), good.Trend...)
		a := *good.Active
		in.Active = &a
		mut(&in)
		if _, err := Render(in, Options{}); !errors.Is(err, ErrInput) {
			t.Errorf("%s: err %v, want ErrInput", name, err)
		}
	}
	if _, err := Render(good, Options{}); err != nil {
		t.Fatalf("the good input: %v", err)
	}
}

func TestNames(t *testing.T) {
	for in, want := range map[string]string{"2026-11": "November 2026", "2027-01": "January 2027", "2026-13": "", "26-11": "", "2026-1x": ""} {
		if got := MonthName(in); got != want {
			t.Errorf("MonthName(%q) = %q, want %q", in, got, want)
		}
	}
	for in, want := range map[string]string{"2026-11": "Nov 26", "2009-05": "May 09", "x": ""} {
		if got := MonthShort(in); got != want {
			t.Errorf("MonthShort(%q) = %q, want %q", in, got, want)
		}
	}
	for in, want := range map[string]string{"2026-11-30": "30 Nov", "2026-12-01": "1 Dec", "2026-12-00": "", "2026-12-1": "", "2026-13-01": ""} {
		if got := DayShort(in); got != want {
			t.Errorf("DayShort(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestRowsDropSensorsOnlyWhenNone(t *testing.T) {
	if r := Rows(Counts{Repeaters: 1}); len(r) != 3 || r[0].Label != "Repeaters" || r[2].Label != "Room servers" {
		t.Errorf("rows %v", r)
	}
	if r := Rows(Counts{Sensors: 1}); len(r) != 4 || r[3] != (Row{"Sensors", 1}) {
		t.Errorf("rows %v", r)
	}
}

// The bars: one per trend month, the newest at the right edge of the plot,
// heights proportional to the counts (the largest is the full plot), a zero
// month draws none, and nothing crosses into the panel.
func TestBarsGeometry(t *testing.T) {
	for _, c := range goldenCases(t) {
		_, tr, err := render(c.in, c.opt)
		if err != nil {
			t.Fatal(err)
		}
		if len(tr.bars) != len(c.in.Trend) {
			t.Fatalf("%s: %d bars for %d months", c.name, len(tr.bars), len(c.in.Trend))
		}
		max := 0
		for _, b := range c.in.Trend {
			if b.New > max {
				max = b.New
			}
		}
		prevX := -1
		for i, b := range c.in.Trend {
			r := tr.bars[i]
			if b.New == 0 {
				if !r.Empty() {
					t.Errorf("%s: month %s has 0 new nodes but a bar %v", c.name, b.Month, r)
				}
				continue
			}
			if r.Max.Y != plotBottom || r.Min.Y < plotTop || r.Max.X > plotRight || r.Min.X < plotLeft {
				t.Errorf("%s: bar %v outside the plot", c.name, r)
			}
			want := float64(b.New) / float64(max) * float64(plotBottom-plotTop)
			if math.Abs(float64(r.Dy())-want) > 1 {
				t.Errorf("%s: bar %s is %d px, want %.1f", c.name, b.Month, r.Dy(), want)
			}
			if r.Min.X <= prevX {
				t.Errorf("%s: bar %s is not right of the one before", c.name, b.Month)
			}
			prevX = r.Min.X
		}
		if last := tr.bars[len(tr.bars)-1]; !last.Empty() && plotRight-last.Max.X > (plotRight-plotLeft)/MaxTrend {
			t.Errorf("%s: the card's month %v is not in the rightmost slot", c.name, last)
		}
	}
}

// Every run stays inside the card, out of the safe margin, and the card's
// month is always labelled under its bar.
func TestTextInsideCard(t *testing.T) {
	for _, c := range goldenCases(t) {
		_, tr, err := render(c.in, c.opt)
		if err != nil {
			t.Fatal(err)
		}
		labelled := false
		for _, r := range tr.runs {
			if r.X < safeMargin || r.X+r.W > Width-safeMargin || r.Y > Height-safeMargin || r.Y < safeMargin {
				t.Errorf("%s: %s run %q at x=%d..%d y=%d is outside the safe area", c.name, r.Role, r.Text, r.X, r.X+r.W, r.Y)
			}
			if r.Role == "month" && r.Text == MonthShort(c.in.Month) {
				labelled = true
			}
			if (r.Role == "month" || r.Role == "bar-value" || r.Role == "chart-head") && r.X+r.W > chartRight {
				t.Errorf("%s: chart run %q crosses into the panel", c.name, r.Text)
			}
		}
		if !labelled {
			t.Errorf("%s: the card's month %s is not labelled", c.name, c.in.Month)
		}
	}
}

// A year of labels at the default font fits one per slot; the twelve
// slots never need the every-other fallback for "Mon YY".
func TestEveryMonthLabelled(t *testing.T) {
	c := goldenCases(t)[1] // partial-month: twelve bars
	_, tr, err := render(c.in, c.opt)
	if err != nil {
		t.Fatal(err)
	}
	n := 0
	for _, r := range tr.runs {
		if r.Role == "month" {
			n++
		}
	}
	if n != MaxTrend {
		t.Errorf("%d month labels for %d bars", n, MaxTrend)
	}
}

func TestDeterministic(t *testing.T) {
	a, err := Render(fxNovember(), Options{Site: "meshview.dk"})
	if err != nil {
		t.Fatal(err)
	}
	b, _ := Render(fxNovember(), Options{Site: "meshview.dk"})
	if !bytes.Equal(a, b) {
		t.Error("two renders of one input differ")
	}
}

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
			if len(out) > MaxCardBytes {
				t.Errorf("%s: %d bytes, bound %d", c.name, len(out), MaxCardBytes)
			}
		}
	}
	t.Logf("largest card %d bytes (bound %d)", largest, MaxCardBytes)
}

const (
	budgetTarget = 25 * time.Millisecond
	budgetLimit  = 250 * time.Millisecond
)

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
		if best > budgetLimit {
			t.Errorf("%s: %v per card, limit %v (target %v)", c.name, best, budgetLimit, budgetTarget)
		} else {
			t.Logf("%s: %v per card", c.name, best)
		}
	}
	sort.Slice(times, func(i, j int) bool { return times[i] < times[j] })
	t.Logf("per card: fastest %v, slowest %v (target %v, limit %v)", times[0], times[len(times)-1], budgetTarget, budgetLimit)
}

// CI runs the package under -race and the budget once more without it.
func TestBudgetRunsInCI(t *testing.T) {
	b, err := os.ReadFile(filepath.Join("..", "..", ".github", "workflows", "deploy.yml"))
	if err != nil {
		t.Fatal(err)
	}
	wf := string(b)
	if !strings.Contains(wf, "(cd internal/growthcard && go test -race ./...)") {
		t.Error("deploy.yml does not run internal/growthcard under -race")
	}
	if !regexp.MustCompile(`\(cd internal/growthcard && go test -count=1 -run '[^']*TestRenderWithinBudget[^']*TestCardSizeBound`).MatchString(wf) {
		t.Error("deploy.yml has no non-race step running TestRenderWithinBudget and TestCardSizeBound for internal/growthcard")
	}
}

// The Dockerfile copies the module, or the server image does not build.
func TestDockerfileCopiesModule(t *testing.T) {
	b, err := os.ReadFile(filepath.Join("..", "..", "Dockerfile"))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(b), "COPY internal/growthcard/ ../../internal/growthcard/") {
		t.Error("Dockerfile does not copy internal/growthcard")
	}
}

func TestMediaMilestoneDrawnInsideChartHeader(t *testing.T) {
	in := fxNovember()
	in.Milestone = "8 Nov · Radio in the press"
	_, tr, err := render(in, Options{})
	if err != nil {
		t.Fatal(err)
	}
	for _, run := range tr.runs {
		if run.Role == "milestone" {
			if run.Text != in.Milestone || run.Y <= chartHeadBaseline || run.Y >= plotTop || run.X+run.W > plotRight {
				t.Fatalf("misplaced milestone: %+v", run)
			}
			return
		}
	}
	t.Fatal("missing milestone in rendered card")
}

// A 40-character label is valid (docs/growth-events.md); the day prefix must
// not push it into the name cap (#1417).
func TestMilestoneKeepsFullLabelWithDayPrefix(t *testing.T) {
	in := fxNovember()
	label := strings.Repeat("i", 40)
	in.Milestone = "28 Nov · " + label
	_, tr, err := render(in, Options{})
	if err != nil {
		t.Fatal(err)
	}
	for _, run := range tr.runs {
		if run.Role == "milestone" {
			if run.Text != in.Milestone {
				t.Fatalf("label cut: got %q, want %q", run.Text, in.Milestone)
			}
			return
		}
	}
	t.Fatal("missing milestone in rendered card")
}

// A valid 40-character label can still be wider than the card: Fit, not the
// rune cap, keeps the caption inside it (#1417).
func TestMilestoneWideLabelFitsCard(t *testing.T) {
	in := fxNovember()
	in.Milestone = "28 Nov · " + strings.Repeat("W", 40)
	_, tr, err := render(in, Options{})
	if err != nil {
		t.Fatal(err)
	}
	for _, run := range tr.runs {
		if run.Role == "milestone" {
			if run.W > plotRight-safeMargin || run.X+run.W > plotRight || !strings.HasSuffix(run.Text, "…") {
				t.Fatalf("caption not fitted to the card: %+v", run)
			}
			return
		}
	}
	t.Fatal("missing milestone in rendered card")
}
