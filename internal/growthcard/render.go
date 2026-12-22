// Package growthcard draws the 1200×630 link-preview card for one month of
// network growth (#1038 M4): the month's new nodes, first heard by MeshView,
// as a total and by role, the nodes heard on the month's newest snapshotted
// day, a bar chart of the new nodes per month up to that month (at most a
// year, the month itself in the accent colour), the scope ("Denmark", or an
// area once #1038 M3 passes one), and a footer with the coverage caveat and
// the site name. It is made for newsletters and Facebook.
//
// Render is a pure function of its arguments: no I/O, no clock, no package
// state, and the same pixels for the same input on every architecture.
// Every drawing primitive is internal/cardkit's and the palette is
// internal/areacard's. Fetching the numbers, caching and HTTP are the
// caller's (cmd/server, growth_card.go).
package growthcard

import (
	"image"
	"image/color"
	"strconv"

	"github.com/meshcore-analyzer/cardkit"
)

// Card geometry: the chart on the left, the text panel on the right, a
// footer band across the bottom; the area card's split (layout C of the
// #1030 research), so the two cards read as one family. Nothing that
// carries meaning sits within safeMargin px of an edge.
const (
	Width, Height = 1200, 630
	safeMargin    = 24

	chartRight = 720
	footerTop  = 556

	panelLeft  = chartRight + safeMargin
	panelRight = Width - safeMargin

	chartHeadSize     = 22
	chartHeadBaseline = 56
	plotLeft          = 48
	plotRight         = chartRight - safeMargin
	plotTop           = 112
	plotBottom        = 496 // the bars' baseline
	barMaxW           = 40
	barValueSize      = 16
	barValueGap       = 8
	monthLabelSize    = 15
	monthLabelY       = 526

	layerSize     = 22
	layerBaseline = 56
	titleSize     = 40
	minTitleSize  = 26
	titleBaseline = 124
	kindSize      = 22
	kindBaseline  = 158
	totalSize     = 64
	totalBaseline = 236
	totalGap      = 14
	subSize       = 18
	subBaseline   = 266
	panelRule     = 286
	rowLabelSize  = 22
	rowValueSize  = 28
	rowBaseline   = 326
	rowStep       = 40
	activeRule    = 478
	activeY       = 516

	noteSize     = 17
	noteBaseline = 594
	siteSize     = 22
	siteBaseline = 594
	siteGap      = 32
)

// Fixed text.
const (
	ChartHeading = "New nodes per month"
	LayerLabel   = "Network growth"
	NewLabel     = "new nodes"
	FirstHeard   = "first heard by MeshView"
	SoFar        = "so far"
	CoverageNote = "More observers also mean more nodes heard: a rise can be new coverage."
)

var monthNames = [12]string{"January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"}

// Row is one count row as the card draws it, for the text of the preview
// (og:description) and the card's version hash, so the text and the
// picture never say different things.
type Row struct {
	Label string
	Value int
}

// Rows are the count rows Render draws for c, in drawing order: sensors
// only when the month has one (the area card's rule).
func Rows(c Counts) []Row {
	rows := []Row{{"Repeaters", c.Repeaters}, {"Companions", c.Companions}, {"Room servers", c.RoomServers}}
	if c.Sensors > 0 {
		rows = append(rows, Row{"Sensors", c.Sensors})
	}
	return rows
}

// MonthName is "November 2026" for "2026-11", "" for anything else.
func MonthName(month string) string {
	y, m, ok := parseMonth(month)
	if !ok {
		return ""
	}
	return monthNames[m-1] + " " + strconv.Itoa(y)
}

// MonthShort is "Nov 26" for "2026-11", the Growth view's axis label.
func MonthShort(month string) string {
	y, m, ok := parseMonth(month)
	if !ok {
		return ""
	}
	return monthNames[m-1][:3] + " " + strconv.Itoa(y%100/10) + strconv.Itoa(y%10)
}

// DayShort is "30 Nov" for "2026-11-30", "" for anything else.
func DayShort(day string) string {
	if len(day) != 10 || day[7] != '-' {
		return ""
	}
	_, m, ok := parseMonth(day[:7])
	if !ok || !digits(day[8:]) {
		return ""
	}
	d, _ := strconv.Atoi(day[8:])
	if d < 1 || d > 31 {
		return ""
	}
	return strconv.Itoa(d) + " " + monthNames[m-1][:3]
}

// ActiveLabel is the active line's label: "Nodes heard on 30 Nov".
func ActiveLabel(a ActiveDay) string { return "Nodes heard on " + DayShort(a.Day) }

func digits(s string) bool {
	for i := 0; i < len(s); i++ {
		if s[i] < '0' || s[i] > '9' {
			return false
		}
	}
	return s != ""
}

func parseMonth(s string) (year, month int, ok bool) {
	if len(s) != 7 || s[4] != '-' || !digits(s[:4]) || !digits(s[5:]) {
		return 0, 0, false
	}
	year, _ = strconv.Atoi(s[:4])
	month, _ = strconv.Atoi(s[5:])
	return year, month, month >= 1 && month <= 12
}

// validate is ErrInput's rule (types.go).
func validate(in GrowthCardInput) error {
	if _, _, ok := parseMonth(in.Month); !ok {
		return ErrInput
	}
	c := in.New
	if c.Repeaters < 0 || c.Companions < 0 || c.RoomServers < 0 || c.Sensors < 0 {
		return ErrInput
	}
	if a := in.Active; a != nil && (a.Nodes < 0 || DayShort(a.Day) == "" || a.Day[:7] != in.Month) {
		return ErrInput
	}
	n := len(in.Trend)
	if n == 0 || n > MaxTrend || in.Trend[n-1].Month != in.Month {
		return ErrInput
	}
	for i, b := range in.Trend {
		if _, _, ok := parseMonth(b.Month); !ok || b.New < 0 || i > 0 && b.Month <= in.Trend[i-1].Month {
			return ErrInput
		}
	}
	return nil
}

// textRun is one string the card drew, kept so tests can assert words
// rather than pixels. Y is the baseline; W the drawn width.
type textRun struct {
	Role, Text string
	Size       int
	Bold       bool
	X, Y, W    int
}

// trace is what one render drew, for the tests.
type trace struct {
	runs []textRun
	bars []image.Rectangle // one per trend month, oldest first; empty for 0
}

// Render draws the card for in and returns it as a PNG. It returns
// ErrInput for an input it cannot draw.
func Render(in GrowthCardInput, opt Options) ([]byte, error) {
	img, _, err := render(in, opt)
	if err != nil {
		return nil, err
	}
	return cardkit.EncodePNG(img)
}

type renderer struct {
	cv  cardkit.Canvas
	fs  *cardkit.Fonts
	pal Palette
	tr  *trace
}

func render(in GrowthCardInput, opt Options) (*image.RGBA, *trace, error) {
	if err := validate(in); err != nil {
		return nil, nil, err
	}
	pal := DefaultPalette(true)
	if opt.Palette != nil {
		pal = *opt.Palette
	}
	fs, err := cardkit.LoadFonts()
	if err != nil {
		return nil, nil, err
	}
	img := image.NewRGBA(image.Rect(0, 0, Width, Height))
	r := &renderer{cv: cardkit.Canvas{Img: img}, fs: fs, pal: pal, tr: &trace{}}
	r.cv.Clear(img.Rect, cardkit.Opaque(pal.Background))
	r.chart(in.Trend, in.Milestone)
	r.panel(in)
	r.footer(opt)
	return img, r.tr, nil
}

// text draws s and records it. It returns the drawn width.
func (r *renderer) text(role, s string, x, y, size int, bold bool, c color.NRGBA) int {
	if s == "" {
		return 0
	}
	w := r.fs.Draw(&r.cv, s, x, y, size, bold, c)
	r.tr.runs = append(r.tr.runs, textRun{Role: role, Text: s, Size: size, Bold: bold, X: x, Y: y, W: w})
	return w
}

// ── Chart ────────────────────────────────────────────────────────────────

// Tints over the background, as alpha (0..255).
const (
	otherBarTint = 110 // accent: the months before the card's
)

func tint(c color.NRGBA, a uint8) color.NRGBA {
	c.A = a
	return c
}

// maxMilestoneRunes bounds the caption "<day> · <label>": a day is at most
// 6 runes ("28 Nov"), the separator 3, and config labels at most 40 (#1417).
// Valid labels are never cut here; Fit still shortens to the width.
const maxMilestoneRunes = 6 + 3 + 40

func (r *renderer) chart(trend []Bar, milestone string) {
	muted, text := cardkit.Opaque(r.pal.TextMuted), cardkit.Opaque(r.pal.Text)
	r.text("chart-head", ChartHeading, safeMargin, chartHeadBaseline, chartHeadSize, false, muted)
	if milestone != "" {
		caption := r.fs.Fit(r.fs.DrawableText(milestone, maxMilestoneRunes), subSize, false, plotRight-safeMargin)
		r.text("milestone", caption, safeMargin, chartHeadBaseline+26, subSize, false, text)
	}
	r.cv.HLine(plotLeft, plotRight, plotBottom, 1, 0, cardkit.Opaque(r.pal.Border))
	max := 0
	for _, b := range trend {
		if b.New > max {
			max = b.New
		}
	}
	n := len(trend)
	gw := (plotRight - plotLeft) / MaxTrend // a slot is a twelfth whatever n is,
	left := plotRight - n*gw                // so the newest bar sits on the right
	bw := gw * 64 / 100
	if bw > barMaxW {
		bw = barMaxW
	}
	// Month labels: every one when they fit in a slot, else every other
	// one counting back from the card's month (always labelled).
	every := 1
	for _, b := range trend {
		if r.fs.Measure(MonthShort(b.Month), monthLabelSize, true) > gw-2 {
			every = 2
		}
	}
	r.tr.bars = make([]image.Rectangle, n)
	for i, b := range trend {
		last := i == n-1
		cx := left + i*gw + gw/2
		h := 0
		if max > 0 {
			h = (b.New*(plotBottom-plotTop) + max/2) / max
		}
		bar := image.Rect(cx-bw/2, plotBottom-h, cx-bw/2+bw, plotBottom)
		c := tint(r.pal.Accent, otherBarTint)
		if last {
			c = cardkit.Opaque(r.pal.Accent)
		}
		if h > 0 {
			r.cv.FillRect(bar, c)
			r.tr.bars[i] = bar
		}
		v := cardkit.FmtCount(b.New)
		size, bold, vc := barValueSize, false, muted
		if last {
			bold, vc = true, text
		}
		vw := r.fs.Measure(v, size, bold)
		if vw <= gw-2 || last {
			r.text("bar-value", v, cx-vw/2, plotBottom-h-barValueGap, size, bold, vc)
		}
		if (n-1-i)%every == 0 {
			l := MonthShort(b.Month)
			lw := r.fs.Measure(l, monthLabelSize, last)
			lc := muted
			if last {
				lc = text
			}
			r.text("month", l, cx-lw/2, monthLabelY, monthLabelSize, last, lc)
		}
	}
	r.cv.VLine(chartRight, 1, 0, footerTop, 1, 0, cardkit.Opaque(r.pal.Border))
}

// ── Panel ────────────────────────────────────────────────────────────────

func (r *renderer) panel(in GrowthCardInput) {
	muted, text := cardkit.Opaque(r.pal.TextMuted), cardkit.Opaque(r.pal.Text)
	w := panelRight - panelLeft
	r.text("layer", LayerLabel, panelLeft, layerBaseline, layerSize, false, muted)
	title := MonthName(in.Month)
	size := titleSize
	for ; size > minTitleSize && r.fs.Measure(title, size, true) > w; size -= 2 {
	}
	r.text("title", title, panelLeft, titleBaseline, size, true, text)
	kind := r.fs.DrawableName(in.Scope)
	if in.Partial {
		if kind != "" {
			kind += " · "
		}
		kind += SoFar
	}
	r.text("kind", r.fs.Fit(kind, kindSize, false, w), panelLeft, kindBaseline, kindSize, false, muted)
	tw := r.text("total", cardkit.FmtCount(in.New.Total()), panelLeft, totalBaseline, totalSize, true, cardkit.Opaque(r.pal.Accent))
	r.text("total-label", NewLabel, panelLeft+tw+totalGap, totalBaseline, kindSize, false, muted)
	r.text("sub", FirstHeard, panelLeft, subBaseline, subSize, false, muted)
	r.cv.HLine(panelLeft, panelRight, panelRule, 1, 0, cardkit.Opaque(r.pal.Border))
	for i, row := range Rows(in.New) {
		y := rowBaseline + i*rowStep
		r.row(row.Label, cardkit.FmtCount(row.Value), y, text, text)
	}
	if a := in.Active; a != nil {
		r.cv.HLine(panelLeft, panelRight, activeRule, 1, 0, cardkit.Opaque(r.pal.Border))
		r.row(ActiveLabel(*a), cardkit.FmtCount(a.Nodes), activeY, muted, text)
	}
}

// row draws a label on the left and a bold value flush right.
func (r *renderer) row(label, value string, y int, lc, vc color.NRGBA) {
	vw := r.fs.Measure(value, rowValueSize, true)
	r.text("label", r.fs.Fit(label, rowLabelSize, false, panelRight-panelLeft-vw-16), panelLeft, y, rowLabelSize, false, lc)
	r.text("value", value, panelRight-vw, y, rowValueSize, true, vc)
}

// ── Footer ───────────────────────────────────────────────────────────────

func (r *renderer) footer(opt Options) {
	muted := cardkit.Opaque(r.pal.TextMuted)
	r.cv.HLine(0, Width, footerTop, 1, 0, cardkit.Opaque(r.pal.Border))
	right := panelRight
	if site := r.fs.DrawableName(opt.Site); site != "" {
		site = r.fs.Fit(site, siteSize, true, 360)
		sw := r.fs.Measure(site, siteSize, true)
		r.text("site", site, right-sw, siteBaseline, siteSize, true, cardkit.Opaque(r.pal.Text))
		right -= sw + siteGap
	}
	r.text("note", r.fs.Fit(CoverageNote, noteSize, false, right-safeMargin), safeMargin, noteBaseline, noteSize, false, muted)
}
