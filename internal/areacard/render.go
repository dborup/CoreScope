// Package areacard draws the 1200×630 link-preview card for a shared DAGI
// area (#1030 M2): a map of the area (filled and outlined, over Danish land
// from DAGI and neighbouring land from Natural Earth), a Denmark locator
// inset, the area's name and kind, its node counts as active of total, and
// a footer with the DAGI credit (CC BY 4.0), the Natural Earth credit and
// the site name.
//
// Render is a pure function of its arguments: no I/O, no clock, no package
// state, and the same pixels for the same input on every architecture.
// Every drawing primitive is internal/cardkit's. Looking the area up, the
// counts, caching and HTTP are the caller's (cmd/server); the input type
// has no field for a node, a key or a position (types.go).
package areacard

import (
	"image"
	"image/color"

	"github.com/meshcore-analyzer/cardkit"
)

// Card geometry (layout C of the #1030 research, §4.1): the map on the
// left, the text panel on the right with the locator inset at its top, a
// footer band across the bottom. Nothing that carries meaning sits within
// safeMargin px of an edge: Facebook and LinkedIn crop a few pixels off a
// 1.91:1 preview.
const (
	Width, Height = 1200, 630
	safeMargin    = 24

	mapRight  = 720
	footerTop = 556
	mapPad    = 40

	panelLeft  = mapRight + safeMargin
	panelRight = Width - safeMargin

	insetW, insetH = 176, 150
	insetPad       = 8

	layerSize     = 22
	layerBaseline = 56
	titleSize     = 40
	minTitleSize  = 26
	titleBaseline = 224
	kindSize      = 22
	kindBaseline  = 258
	panelRule     = 280
	headSize      = 18
	headBaseline  = 312
	rowLabelSize  = 22
	rowValueSize  = 28
	rowBaseline   = 356
	rowStep       = 46
	noteSize      = 20

	creditSize     = 17
	creditBaseline = 582
	neSize         = 15
	neBaseline     = 604
	siteSize       = 22
	siteBaseline   = 594
	siteGap        = 32
)

// minSpan is the least the map shows either way, in Q units: about 28 km
// north–south (0.25°), so Christiansø (0.35 km²) is shown with Bornholm.
const minSpan = 25_000

var (
	outlineWidth = cardkit.Fx(2.5)
	insetDot     = 3 // px: an area too small to see in the inset gets a dot
)

func mapRect() image.Rectangle { return image.Rect(0, 0, mapRight, footerTop) }

func mapInner() image.Rectangle {
	return image.Rect(mapPad, mapPad, mapRight-mapPad, footerTop-mapPad)
}

func insetRect() image.Rectangle {
	return image.Rect(panelRight-insetW, safeMargin, panelRight, safeMargin+insetH)
}

func insetInner() image.Rectangle { return insetRect().Inset(insetPad) }

// Row is one count row as the card draws it, for the text of the preview
// (og:description) and the card's version hash, so the text and the
// picture never say different things.
type Row struct {
	Label, Value  string
	Active, Total int
}

// Rows are the count rows Render draws for c, in drawing order: sensors
// only when the area has one (owner decision 6), observers last.
func Rows(c Counts) []Row {
	mk := func(label string, n Count) Row {
		return Row{Label: label, Value: cardkit.FmtCount(n.Active) + " / " + cardkit.FmtCount(n.Total), Active: n.Active, Total: n.Total}
	}
	rows := []Row{mk("Repeaters", c.Repeaters), mk("Companions", c.Companions), mk("Room servers", c.RoomServers)}
	if c.Sensors.Total > 0 {
		rows = append(rows, mk("Sensors", c.Sensors))
	}
	return append(rows, mk("Observers (24 h)", c.Observers))
}

// CountsHeading is the heading over the rows.
const CountsHeading = "Active / total"

// NoCountsNote is the panel's line while there are no counts.
const NoCountsNote = "The mesh nodes in this area on the map"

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
	runs                        []textRun
	areaRings, areaPoints       int
	danishRings, neighbourRings int
	insetArea, insetDot         bool
	mapBox                      image.Rectangle // the area's projected bounding box, px
}

// Render draws the card for in and returns it as a PNG. It returns
// ErrNoArea when in has no drawable ring.
func Render(in AreaCardInput, opt Options) ([]byte, error) {
	img, _, err := render(in, opt)
	if err != nil {
		return nil, err
	}
	return encode(img)
}

func encode(img *image.RGBA) ([]byte, error) { return cardkit.EncodePNG(img) }

type renderer struct {
	cv  cardkit.Canvas
	fs  *cardkit.Fonts
	pal Palette
	tr  *trace
}

func render(in AreaCardInput, opt Options) (*image.RGBA, *trace, error) {
	area, box := boxRings(in.Rings)
	if len(area) == 0 {
		return nil, nil, ErrNoArea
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
	r.drawMap(area, box, opt.Base)
	r.drawInset(area, box, opt.Base)
	r.panel(in)
	r.footer(in, opt)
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

// fit shrinks s from size to minSize in steps of 2, then shortens it with
// "…", until it is at most maxW wide.
func (r *renderer) fit(s string, size, minSize int, bold bool, maxW int) (int, string) {
	for ; size > minSize; size -= 2 {
		if r.fs.Measure(s, size, bold) <= maxW {
			return size, s
		}
	}
	return minSize, r.fs.Fit(s, minSize, bold, maxW)
}

// ── Map ──────────────────────────────────────────────────────────────────

func (r *renderer) drawMap(area []boxedRing, box bbox, base *Basemap) {
	mr := mapRect()
	r.cv.Clear(mr, cardkit.Opaque(r.pal.Background))
	r.cv.FillRect(mr, tint(r.pal.Accent, seaTint))
	p := newProjection(box, mapInner(), minSpan)
	if base != nil {
		vis := p.visible(mr)
		r.tr.neighbourRings = r.land(base.neighbours, p, vis, mr, tint(r.pal.TextMuted, foreignTint))
		r.tr.danishRings = r.land(base.denmark, p, vis, mr, tint(r.pal.TextMuted, danishTint))
	}
	rings := make([][]image.Point, 0, len(area))
	bb := image.Rectangle{}
	for _, a := range area {
		pts := p.ring(a.pts)
		rings = append(rings, pts)
		r.tr.areaPoints += len(pts)
		for _, q := range pts {
			px := image.Pt(q.X>>cardkit.FracBits, q.Y>>cardkit.FracBits)
			bb = bb.Union(image.Rectangle{px, px.Add(image.Pt(1, 1))})
		}
	}
	r.tr.areaRings, r.tr.mapBox = len(rings), bb
	r.cv.FillEvenOdd(rings, mr, tint(r.pal.Accent, areaFill))
	for _, pts := range rings {
		r.cv.Polyline(pts, outlineWidth, true, cardkit.Opaque(r.pal.Accent))
	}
	r.cv.VLine(mapRight, 1, 0, footerTop, 1, 0, cardkit.Opaque(r.pal.Border))
}

// land fills the rings of one land layer that meet vis, in one even-odd
// call (so shared borders cancel), and returns how many it drew.
func (r *renderer) land(rings []boxedRing, p projection, vis bbox, clip image.Rectangle, c color.NRGBA) int {
	var pts [][]image.Point
	for _, rg := range rings {
		if rg.box.meets(vis) {
			pts = append(pts, p.ring(rg.pts))
		}
	}
	r.cv.FillEvenOdd(pts, clip, c)
	return len(pts)
}

// ── Locator inset ────────────────────────────────────────────────────────

func (r *renderer) drawInset(area []boxedRing, box bbox, base *Basemap) {
	if base == nil {
		return
	}
	ir := insetRect()
	r.cv.Clear(ir, cardkit.Opaque(r.pal.Background))
	r.cv.FillRect(ir, tint(r.pal.Accent, seaTint))
	border := cardkit.Opaque(r.pal.Border)
	r.cv.HLine(ir.Min.X, ir.Max.X, ir.Min.Y, 1, 0, border)
	r.cv.HLine(ir.Min.X, ir.Max.X, ir.Max.Y-1, 1, 0, border)
	r.cv.VLine(ir.Min.X, 1, ir.Min.Y, ir.Max.Y, 1, 0, border)
	r.cv.VLine(ir.Max.X-1, 1, ir.Min.Y, ir.Max.Y, 1, 0, border)
	r.cv.FillEvenOdd(base.insetLand, ir, tint(r.pal.TextMuted, danishTint*2))
	rings := make([][]image.Point, 0, len(area))
	for _, a := range area {
		rings = append(rings, base.inset.ring(a.pts))
	}
	r.cv.FillEvenOdd(rings, ir, cardkit.Opaque(r.pal.Accent))
	r.tr.insetArea = true
	// An area under a few pixels across (Christiansø, Læsø) would vanish:
	// a dot marks it.
	lo, hi := base.inset.pt(Point{Lon: int32(box.minLon), Lat: int32(box.maxLat)}), base.inset.pt(Point{Lon: int32(box.maxLon), Lat: int32(box.minLat)})
	if d := hi.Sub(lo); d.X < 2*insetDot*cardkit.FracOne && d.Y < 2*insetDot*cardkit.FracOne {
		c := lo.Add(hi).Div(2)
		r.cv.Disc(c.X>>cardkit.FracBits, c.Y>>cardkit.FracBits, insetDot, cardkit.Opaque(r.pal.Accent))
		r.tr.insetDot = true
	}
}

// ── Panel ────────────────────────────────────────────────────────────────

func (r *renderer) panel(in AreaCardInput) {
	muted, text := cardkit.Opaque(r.pal.TextMuted), cardkit.Opaque(r.pal.Text)
	if s := r.fs.DrawableName(in.Layer); s != "" {
		r.text("layer", r.fs.Fit(s, layerSize, false, insetRect().Min.X-panelLeft-16), panelLeft, layerBaseline, layerSize, false, muted)
	}
	w := panelRight - panelLeft
	if s := r.fs.DrawableName(in.Name); s != "" {
		size, s := r.fit(s, titleSize, minTitleSize, true, w)
		r.text("title", s, panelLeft, titleBaseline, size, true, text)
	}
	if s := cardkit.Sanitize(in.Kind); s != "" {
		r.text("kind", r.fs.Fit(s, kindSize, false, w), panelLeft, kindBaseline, kindSize, false, muted)
	}
	r.cv.HLine(panelLeft, panelRight, panelRule, 1, 0, cardkit.Opaque(r.pal.Border))
	if in.Counts == nil {
		r.text("note", r.fs.Fit(NoCountsNote, noteSize, false, w), panelLeft, rowBaseline, noteSize, false, muted)
		return
	}
	r.text("heading", CountsHeading, panelLeft, headBaseline, headSize, false, muted)
	for i, row := range Rows(*in.Counts) {
		y := rowBaseline + i*rowStep
		vw := r.fs.Measure(row.Value, rowValueSize, true)
		r.text("label", r.fs.Fit(row.Label, rowLabelSize, false, w-vw-16), panelLeft, y, rowLabelSize, false, text)
		r.text("value", row.Value, panelRight-vw, y, rowValueSize, true, text)
	}
}

// ── Footer ───────────────────────────────────────────────────────────────

func (r *renderer) footer(in AreaCardInput, opt Options) {
	muted := cardkit.Opaque(r.pal.TextMuted)
	r.cv.HLine(0, Width, footerTop, 1, 0, cardkit.Opaque(r.pal.Border))
	right := panelRight
	if site := r.fs.DrawableName(opt.Site); site != "" {
		site = r.fs.Fit(site, siteSize, true, 360)
		sw := r.fs.Measure(site, siteSize, true)
		r.text("site", site, right-sw, siteBaseline, siteSize, true, cardkit.Opaque(r.pal.Text))
		right -= sw + siteGap
	}
	maxW := right - safeMargin
	if s := cardkit.Sanitize(in.Credit); s != "" {
		r.text("credit", r.fs.Fit(s, creditSize, false, maxW), safeMargin, creditBaseline, creditSize, false, muted)
	}
	if opt.Base != nil {
		r.text("credit", r.fs.Fit(NaturalEarthCredit, neSize, false, maxW), safeMargin, neBaseline, neSize, false, muted)
	}
}
