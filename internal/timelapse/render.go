// Package timelapse draws the network-growth timelapse GIF (#1038 M6): the
// map time machine (M5) as an animated GIF for a post or a newsletter. One
// square frame per day, week or month, from the first first-heard node (or
// the range's first day, #1460) to today: the outline of Denmark (or of the
// scope's area), a dot per node active in that step in its role colour,
// the nodes first heard in it larger and brighter, a header with the
// choice (node types, period; Selection), the step, a counter and the
// article milestones of the last MilestoneFrames steps, and a footer with
// the site name. Each frame carries its numbers as a GIF comment
// (frameComment), and a GIF over MaxBytes is ErrTooBig, never sent. Only
// the nodes whose centre falls inside the map frame are drawn and counted
// (PR #1442 owner decision): a node outside it,
// a foreign node far from the scope's outline, say, is in neither the
// picture nor the counter, and the first frame does not start at it.
//
// Render is a pure function of its arguments: no I/O, no clock, no package
// state, and the same pixels for the same input on every architecture
// (integer drawing only, as every card). The text, discs and polygons are
// internal/cardkit's, the palette and the map projection internal/areacard's.
// Reading the nodes, caching and HTTP are the caller's (cmd/server,
// growth_timelapse.go).
//
// Cost (AGENTS.md rule 0): the map, the footer and the fixed header are
// drawn once. Frame 0 draws every dot. Every later frame visits only the
// nodes whose state can change at its step (their first heard in the old
// or new step, their last heard in the old one: two sorted lists walked
// once, O(n + frames) in all), marks the 32 px cells their dots touch, and
// redraws those cells alone: the base, then the dots over them in order.
// Only the pixels that changed are written into the frame, the rest
// transparent, so a frame is small and is encoded as soon as it is drawn.
package timelapse

import (
	"context"
	"encoding/binary"
	"image"
	"image/color"
	"sort"

	"github.com/meshcore-analyzer/areacard"
	"github.com/meshcore-analyzer/cardkit"
)

// Frame geometry: a square for the feed, the header band on top, the map,
// the footer band at the bottom. Nothing that carries meaning sits within
// safeMargin px of an edge.
const (
	Size       = 1080
	safeMargin = 24

	layerSize       = 26
	layerBaseline   = 48
	periodSize      = 52
	periodBaseline  = 114
	counterSize     = 30
	counterBaseline = 156
	headerBottom    = 176

	footerTop    = 1000
	footSize     = 24
	siteSize     = 26
	footBaseline = 1050
	siteGap      = 32

	mapPad = 16 // between the land's box and the map's edges

	activeR = 4 // an active dot's radius
	newRing = 8 // a new dot: a ring in the text colour
	newCore = 6 // around a disc in its role colour
	maxR    = newRing

	cell = 32 // the redraw grid

	headPad = 12 // past a header line's advance width (glyph overhang)

	// The milestones (#1460): up to two lines in the header's free column,
	// right of the widest step and counter, on their baselines, each after
	// a dot in the accent colour.
	markSize  = 24
	markGap   = 32 // between the widest step or counter and the column
	markDot   = 6  // the dot's radius
	markDotW  = 2*markDot + 10
	markLines = 2
	markRunes = 40 // growth.events' label limit
)

// Fixed text.
const (
	LayerLabel = "Network growth"
	FirstHeard = "Nodes as first heard by MeshView"
)

var (
	mapRect = image.Rect(0, headerBottom+1, Size, footerTop)
	// dynRect is the header's part that changes per frame (the step and
	// the counter).
	dynRect    = image.Rect(0, layerBaseline+12, Size, headerBottom)
	coastWidth = cardkit.Fx(4) // the fill covers its inner half
)

// Node states in a frame.
const (
	absent uint8 = iota
	active
	fresh // first heard in this step
)

// textRun is one string a frame drew, kept so tests can assert words
// rather than pixels. Y is the baseline; W the drawn width.
type textRun struct {
	Role, Text string
	Size       int
	Bold       bool
	X, Y, W    int
}

// frameTrace is what one frame did, for the tests.
type frameTrace struct {
	runs  []textRun       // the header's dynamic text
	marks []textRun       // the milestone labels shown (#1460)
	cells int             // redrawn cells (0 in frame 0, which draws all)
	rect  image.Rectangle // the changed rectangle written
	nodes int             // nodes visited
}

// trace is what one render drew, for the tests.
type trace struct {
	static []textRun
	frames []frameTrace
}

type renderer struct {
	in     Input
	frames []Frame
	pal    Palette
	fs     *cardkit.Fonts
	base   *image.RGBA // the map, footer and fixed header
	baseIx []uint8     // base quantized once
	cur    *image.RGBA // the frame being drawn
	q      *quantizer
	idx    *image.Paletted // the composed frame as the viewer sees it
	delta  *image.Paletted // this frame's changed pixels, transparent elsewhere
	touch  []int           // offsets set in delta
	row    []uint8         // one row's indices
	headW  int             // the last header text's width
	px, py []int32         // a node's pixel centre
	state  []uint8
	grid   [][]int32 // node ids by the cell of their centre
	gcols  int
	byLast []int32         // node ids by last heard (Nodes are by first heard)
	firsts []int           // Nodes' first heard, sorted
	cut    bool            // only the newest MaxFrames steps are shown
	marks  [][]string      // per frame, the milestone labels shown, oldest first
	markR  image.Rectangle // the milestone column (empty: no milestone shown)
	tr     *trace
}

// Render draws the timelapse of in as an animated GIF. It returns ErrInput
// for an input it cannot draw, and ctx's error, with no GIF, once ctx ends
// (it is read before each frame).
func Render(ctx context.Context, in Input, opt Options) ([]byte, error) {
	b, _, err := render(ctx, in, opt)
	return b, err
}

func render(ctx context.Context, in Input, opt Options) ([]byte, *trace, error) {
	r, err := newRenderer(in, opt)
	if err != nil {
		return nil, nil, err
	}
	g := newGIFWriter(Size, Size, r.idx.Palette)
	for k := range r.frames {
		// Before each frame: a caller that gave up, or the caller's
		// timeout, ends the work here rather than after the last frame.
		if err := ctx.Err(); err != nil {
			return nil, nil, err
		}
		delay := FrameDelay
		if k == len(r.frames)-1 {
			delay = HoldDelay
		}
		g.comment(frameComment(k, r.frames[k]))
		if k == 0 {
			r.scratch(0)
			if err := g.frame(r.idx, delay, true); err != nil {
				return nil, nil, err
			}
		} else {
			img := r.step(k)
			if err := g.frame(img, delay, false); err != nil {
				return nil, nil, err
			}
			r.clearDelta()
		}
		// The size budget (#1460), with the trailer's byte: stop at once
		// rather than draw frames that cannot be sent.
		if g.size()+1 > maxBytes {
			return nil, nil, ErrTooBig
		}
	}
	return g.bytes(), r.tr, nil
}

func newRenderer(in Input, opt Options) (*renderer, error) {
	if err := validate(in); err != nil {
		return nil, err
	}
	proj, ok := areacard.FitProjection(in.Land, mapRect.Inset(mapPad))
	land := in.Land
	if !ok {
		proj, _ = areacard.FitProjection(DefaultBox, mapRect.Inset(mapPad))
		land = nil
	}
	in.Nodes = framed(proj, in.Nodes)
	frames, cut, err := schedule(in)
	if err != nil {
		return nil, err
	}
	pal := DefaultPalette(true)
	if opt.Palette != nil {
		pal = *opt.Palette
	}
	fs, err := cardkit.LoadFonts()
	if err != nil {
		return nil, err
	}
	// By first heard (stable: the caller's order among equals), which the
	// frame walk relies on.
	nodes := append([]Node(nil), in.Nodes...)
	sort.SliceStable(nodes, func(a, b int) bool { return nodes[a].First < nodes[b].First })
	in.Nodes = nodes
	cp := colours(&pal)
	r := &renderer{
		in: in, frames: frames, pal: pal, fs: fs, cut: cut,
		base:  image.NewRGBA(image.Rect(0, 0, Size, Size)),
		cur:   image.NewRGBA(image.Rect(0, 0, Size, Size)),
		q:     newQuantizer(cp),
		idx:   image.NewPaletted(image.Rect(0, 0, Size, Size), cp),
		delta: image.NewPaletted(image.Rect(0, 0, Size, Size), cp),
		tr:    &trace{},
		row:   make([]uint8, Size),
	}
	r.planMarks()
	r.drawBase(proj, land, opt)
	r.baseIx = make([]uint8, Size*Size)
	for o := range r.baseIx {
		p := r.base.Pix[4*o : 4*o+3 : 4*o+3]
		r.baseIx[o] = r.q.index(p[0], p[1], p[2])
	}
	r.place(proj)
	return r, nil
}

// ── The base: drawn once ─────────────────────────────────────────────────

func (r *renderer) text(cv *cardkit.Canvas, runs *[]textRun, role, s string, x, y, size int, bold bool, c color.NRGBA) int {
	if s == "" {
		return 0
	}
	w := r.fs.Draw(cv, s, x, y, size, bold, c)
	*runs = append(*runs, textRun{Role: role, Text: s, Size: size, Bold: bold, X: x, Y: y, W: w})
	return w
}

func (r *renderer) drawBase(proj areacard.Projection, land []areacard.Ring, opt Options) {
	p := &r.pal
	bg := cardkit.Opaque(p.Background)
	cv := cardkit.Canvas{Img: r.base}
	cv.Clear(r.base.Rect, bg)
	mc := cardkit.Canvas{Img: r.base.SubImage(mapRect).(*image.RGBA)}
	mc.Clear(mapRect, over(p.Accent, bg, seaTint))
	// The coast: every ring stroked, then the land filled over the
	// stroke's inner half in one even-odd call, so the borders between the
	// regions are covered and only the outline is left.
	var rings [][]image.Point
	for _, rg := range land {
		if pts := snapRing(proj, rg); len(pts) >= 3 {
			rings = append(rings, pts)
		}
	}
	for _, pts := range rings {
		mc.Polyline(pts, coastWidth, true, cardkit.Opaque(p.Accent))
	}
	mc.FillEvenOdd(rings, mapRect, bg)

	border := cardkit.Opaque(p.Border)
	cv.HLine(0, Size, headerBottom, 1, 0, border)
	cv.HLine(0, Size, footerTop, 1, 0, border)
	muted, text := cardkit.Opaque(p.TextMuted), cardkit.Opaque(p.Text)
	w := Size - 2*safeMargin
	runs := &r.tr.static
	r.text(&cv, runs, "layer", r.layer(w), safeMargin, layerBaseline, layerSize, false, muted)
	right := Size - safeMargin
	if site := r.fs.DrawableName(opt.Site); site != "" {
		site = r.fs.Fit(site, siteSize, true, 420)
		sw := r.fs.Measure(site, siteSize, true)
		r.text(&cv, runs, "site", site, right-sw, footBaseline, siteSize, true, text)
		right -= sw + siteGap
	}
	r.text(&cv, runs, "note", r.fs.Fit(FirstHeard, footSize, false, right-safeMargin), safeMargin, footBaseline, footSize, false, muted)
}

// layer is the header's first line: "Network growth · <scope>", and the
// choice (#1460, Selection) after it. The scope is cut to make room, never
// the choice. Without a choice it is the line as before #1460.
func (r *renderer) layer(w int) string {
	layer := LayerLabel
	scope := r.fs.DrawableName(r.in.Scope)
	sel := Selection(r.in, r.cut)
	if sel == "" {
		if scope != "" {
			layer += " · " + scope
		}
		return r.fs.Fit(layer, layerSize, false, w)
	}
	tail := " · " + sel
	if scope != "" {
		room := w - r.fs.Measure(LayerLabel+" · "+tail, layerSize, false)
		if s := r.fs.Fit(scope, layerSize, false, room); s != "" {
			layer += " · " + s
		}
	}
	return r.fs.Fit(layer+tail, layerSize, false, w)
}

// headTexts is frame f's step and counter as the header draws them.
func (r *renderer) headTexts(f Frame) (period, counter string) {
	w := Size - 2*safeMargin
	return r.fs.Fit(Label(r.in.Step, f.Lo), periodSize, true, w), r.fs.Fit(Counter(f), counterSize, false, w)
}

// planMarks decides, once, which milestone labels each frame shows
// (#1460): a milestone whose date is in the frames, in the range and not
// after Today shows from the frame that holds it for MilestoneFrames
// frames; a frame shows the newest markLines of them, oldest first. Each
// label is cut once to the column right of the widest step and counter,
// so it never moves or overlaps them. O(frames + milestones).
func (r *renderer) planMarks() {
	fr := r.frames
	if len(r.in.Milestones) == 0 || len(fr) == 0 {
		return
	}
	lo, hi := fr[0].Lo, min(fr[len(fr)-1].Hi, r.in.Today)
	if r.in.Range > 0 {
		lo = max(lo, rangeStart(r.in))
	}
	headW := 0
	for _, f := range fr {
		p, c := r.headTexts(f)
		headW = max(headW, r.fs.Measure(p, periodSize, true), r.fs.Measure(c, counterSize, false))
	}
	x0 := safeMargin + headW + markGap
	colW := Size - safeMargin - x0 - markDotW
	ms := append([]Milestone(nil), r.in.Milestones...)
	sort.SliceStable(ms, func(a, b int) bool { return ms[a].Day < ms[b].Day })
	marks := make([][]string, len(fr))
	shown := false
	for _, m := range ms {
		if m.Day < lo || m.Day > hi {
			continue
		}
		text := r.fs.DrawableText(m.Label, markRunes)
		if text = r.fs.Fit(text, markSize, false, colW); text == "" {
			continue
		}
		j := sort.Search(len(fr), func(k int) bool { return fr[k].Hi >= m.Day })
		for k := j; k < min(j+MilestoneFrames, len(fr)); k++ {
			marks[k] = append(marks[k], text)
			if n := len(marks[k]); n > markLines {
				marks[k] = marks[k][n-markLines:]
			}
		}
		shown = true
	}
	if !shown {
		return
	}
	r.marks = marks
	r.markR = image.Rect(x0, dynRect.Min.Y, Size, headerBottom)
}

// drawMarks draws frame k's milestone labels into the column, cleared,
// right-aligned at the safe margin, each after an accent dot.
func (r *renderer) drawMarks(cv *cardkit.Canvas, k int) []textRun {
	cv.Clear(r.markR, cardkit.Opaque(r.pal.Background))
	var runs []textRun
	for i, text := range r.marks[k] {
		y := []int{periodBaseline, counterBaseline}[i]
		x := Size - safeMargin - r.fs.Measure(text, markSize, false)
		cv.Disc(x-markDotW+markDot, y-markSize*3/10, markDot, cardkit.Opaque(r.pal.Accent))
		r.text(cv, &runs, "milestone", text, x, y, markSize, false, cardkit.Opaque(r.pal.Text))
	}
	return runs
}

// sameMarks reports whether frames a and b show the same labels.
func (r *renderer) sameMarks(a, b int) bool {
	if len(r.marks[a]) != len(r.marks[b]) {
		return false
	}
	for i := range r.marks[a] {
		if r.marks[a][i] != r.marks[b][i] {
			return false
		}
	}
	return true
}

// snapRing projects r with every vertex snapped to the half-pixel grid,
// dropping a vertex that lands on the last one kept. The whole coast at
// this size is tens of thousands of sub-pixel segments, and each costs the
// stroke a full cap. Snapping (not dropping a point near the last kept
// one, which depends on the ring's own earlier points) maps a border two
// regions share to the same points in both rings, so the one even-odd fill
// cancels it exactly and no seam is left on the land.
func snapRing(proj areacard.Projection, r areacard.Ring) []image.Point {
	const half = cardkit.FracOne / 2
	snap := func(v int) int {
		if v < 0 {
			return -((-v + half/2) / half * half)
		}
		return (v + half/2) / half * half
	}
	out := make([]image.Point, 0, len(r)/4)
	for _, q := range r {
		v := proj.Point(q)
		v = image.Pt(snap(v.X), snap(v.Y))
		if n := len(out); n > 0 && out[n-1] == v {
			continue
		}
		out = append(out, v)
	}
	for len(out) > 1 && out[len(out)-1] == out[0] {
		out = out[:len(out)-1]
	}
	return out
}

// centre is the pixel proj puts p's centre on.
func centre(proj areacard.Projection, p areacard.Point) image.Point {
	v := proj.Point(p)
	return image.Pt(v.X>>cardkit.FracBits, v.Y>>cardkit.FracBits)
}

// framed is the nodes whose centre is inside the map frame, in their
// order: the only ones the GIF draws and counts (the file comment).
func framed(proj areacard.Projection, nodes []Node) []Node {
	out := make([]Node, 0, len(nodes))
	for _, nd := range nodes {
		if centre(proj, nd.Pos).In(mapRect) {
			out = append(out, nd)
		}
	}
	return out
}

// place projects every node once and indexes it by the cell of its
// centre (inside the map: framed).
func (r *renderer) place(proj areacard.Projection) {
	n := len(r.in.Nodes)
	r.px, r.py = make([]int32, n), make([]int32, n)
	r.state = make([]uint8, n)
	r.gcols = (Size + cell - 1) / cell
	r.grid = make([][]int32, r.gcols*((Size+cell-1)/cell))
	r.byLast = make([]int32, n)
	r.firsts = make([]int, n)
	for i, nd := range r.in.Nodes {
		p := centre(proj, nd.Pos)
		r.px[i], r.py[i] = int32(p.X), int32(p.Y)
		r.byLast[i] = int32(i)
		r.firsts[i] = nd.First
		c := (p.Y/cell)*r.gcols + p.X/cell
		r.grid[c] = append(r.grid[c], int32(i))
	}
	sort.SliceStable(r.byLast, func(a, b int) bool { return r.in.Nodes[r.byLast[a]].Last < r.in.Nodes[r.byLast[b]].Last })
	sort.Ints(r.firsts)
}

// ── Frames ───────────────────────────────────────────────────────────────

func (r *renderer) stateOf(i int, f Frame) uint8 {
	nd := &r.in.Nodes[i]
	switch {
	case nd.First > f.Hi || nd.Last < f.Lo:
		return absent
	case nd.First >= f.Lo:
		return fresh
	}
	return active
}

// dotBox is the pixels node i's dot in state s can touch.
func (r *renderer) dotBox(i int, s uint8) image.Rectangle {
	rad := activeR
	switch s {
	case absent:
		return image.Rectangle{}
	case fresh:
		rad = newRing
	}
	x, y := int(r.px[i]), int(r.py[i])
	return image.Rect(x-rad-1, y-rad-1, x+rad+2, y+rad+2)
}

// mask is a disc's coverage (0..255) on its (2r+3)² box, centred on the
// middle of pixel (r+1, r+1): drawn once with cardkit's Disc, white over
// black, whose blend gives back the coverage exactly. stamp then blends
// it with cardkit's Blend, the very call Disc makes, so a stamped dot has
// Disc's pixels, but touches only the part inside the canvas (a redrawn
// cell) and never recomputes the coverage.
type mask struct {
	r   int
	cov []uint8
}

func newMask(r int) mask {
	n := 2*r + 3
	img := image.NewRGBA(image.Rect(0, 0, n, n))
	cv := cardkit.Canvas{Img: img}
	cv.Clear(img.Rect, color.NRGBA{A: 255})
	cv.Disc(r+1, r+1, r, color.NRGBA{255, 255, 255, 255})
	m := mask{r: r, cov: make([]uint8, n*n)}
	for i := range m.cov {
		m.cov[i] = img.Pix[4*i]
	}
	return m
}

var (
	activeMask = newMask(activeR)
	ringMask   = newMask(newRing)
	coreMask   = newMask(newCore)
)

func stamp(cv *cardkit.Canvas, m mask, x, y int, c color.NRGBA) {
	n := 2*m.r + 3
	x0, y0 := x-m.r-1, y-m.r-1
	b := image.Rect(x0, y0, x0+n, y0+n).Intersect(cv.Img.Rect)
	for py := b.Min.Y; py < b.Max.Y; py++ {
		row := m.cov[(py-y0)*n:]
		for px := b.Min.X; px < b.Max.X; px++ {
			if cov := row[px-x0]; cov != 0 {
				cv.Blend(px, py, c, uint32(cov))
			}
		}
	}
}

// dot draws node i in state s onto cv.
func (r *renderer) dot(cv *cardkit.Canvas, i int, s uint8) {
	x, y := int(r.px[i]), int(r.py[i])
	c := r.pal.role(r.in.Nodes[i].Role)
	if s == fresh {
		stamp(cv, ringMask, x, y, cardkit.Opaque(r.pal.Text))
		stamp(cv, coreMask, x, y, cardkit.Opaque(c))
		return
	}
	c.A = activeTint
	stamp(cv, activeMask, x, y, c)
}

// dots draws the visible nodes of ids over cv: the active ones, then the
// new ones on top, each in node order.
func (r *renderer) dots(cv *cardkit.Canvas, ids []int32) {
	for _, s := range []uint8{active, fresh} {
		for _, i := range ids {
			if r.state[i] == s {
				r.dot(cv, int(i), s)
			}
		}
	}
}

// header draws frame k's step and counter onto the current frame and
// returns the strip it redrew: from the left margin to past the wider of
// this frame's and the last frame's text (the rest of the header never
// changes); and the milestone column when it redrew that (#1460): always
// when full (a frame from nothing), else when the labels changed.
func (r *renderer) header(k int, full bool) (strip, marks image.Rectangle) {
	cv := cardkit.Canvas{Img: r.cur}
	f := r.frames[k]
	period, counter := r.headTexts(f)
	textW := max(r.fs.Measure(period, periodSize, true), r.fs.Measure(counter, counterSize, false))
	strip = image.Rect(dynRect.Min.X, dynRect.Min.Y, min(safeMargin+max(textW, r.headW)+headPad, dynRect.Max.X), dynRect.Max.Y)
	r.headW = textW
	cv.Clear(strip, cardkit.Opaque(r.pal.Background))
	var runs []textRun
	r.text(&cv, &runs, "period", period, safeMargin, periodBaseline, periodSize, true, cardkit.Opaque(r.pal.Text))
	r.text(&cv, &runs, "counter", counter, safeMargin, counterBaseline, counterSize, false, cardkit.Opaque(r.pal.Accent))
	ft := frameTrace{runs: runs}
	if r.marks != nil {
		if full || !r.sameMarks(k, k-1) {
			ft.marks = r.drawMarks(&cv, k)
			marks = r.markR
		} else {
			ft.marks = r.tr.frames[len(r.tr.frames)-1].marks
		}
	}
	r.tr.frames = append(r.tr.frames, ft)
	return strip, marks
}

// scratch draws frame k from nothing: every node's state, every dot, the
// header, and every pixel quantized into idx. Frame 0 is drawn this way;
// the tests draw every frame this way to check the incremental frames.
func (r *renderer) scratch(k int) {
	f := r.frames[k]
	all := make([]int32, len(r.in.Nodes))
	for i := range r.in.Nodes {
		r.state[i] = r.stateOf(i, f)
		all[i] = int32(i)
	}
	copy(r.cur.Pix, r.base.Pix)
	mc := cardkit.Canvas{Img: r.cur.SubImage(mapRect).(*image.RGBA)}
	r.dots(&mc, all)
	r.header(k, true)
	ft := &r.tr.frames[len(r.tr.frames)-1]
	ft.rect, ft.nodes = r.idx.Rect, len(r.in.Nodes)
	for y := 0; y < Size; y++ {
		r.indexRow(r.idx.Pix[y*Size:(y+1)*Size], y, 0)
	}
}

// step draws frame k over frame k-1 and returns the changed rectangle of
// delta: only the nodes whose state can have changed are visited, and only
// the cells their old or new dot touches are redrawn.
func (r *renderer) step(k int) *image.Paletted {
	prev, f := r.frames[k-1], r.frames[k]
	nodes := r.in.Nodes
	dirty := map[int]bool{}
	visited := 0
	mark := func(b image.Rectangle) {
		b = b.Intersect(mapRect)
		if b.Empty() {
			return
		}
		for cy := b.Min.Y / cell; cy <= (b.Max.Y-1)/cell; cy++ {
			for cx := b.Min.X / cell; cx <= (b.Max.X-1)/cell; cx++ {
				dirty[cy*r.gcols+cx] = true
			}
		}
	}
	check := func(i int) {
		visited++
		if s := r.stateOf(i, f); s != r.state[i] {
			mark(r.dotBox(i, r.state[i]))
			mark(r.dotBox(i, s))
			r.state[i] = s
		}
	}
	// First heard in the old or the new step: new, or no longer new.
	lo := sort.Search(len(nodes), func(i int) bool { return nodes[i].First >= prev.Lo })
	for i := lo; i < len(nodes) && nodes[i].First <= f.Hi; i++ {
		check(i)
	}
	// Last heard in the old step: gone.
	lo = sort.Search(len(r.byLast), func(j int) bool { return nodes[r.byLast[j]].Last >= prev.Lo })
	for j := lo; j < len(r.byLast) && nodes[r.byLast[j]].Last < f.Lo; j++ {
		check(int(r.byLast[j]))
	}

	cells := make([]int, 0, len(dirty))
	for c := range dirty {
		cells = append(cells, c)
	}
	sort.Ints(cells)
	var rect image.Rectangle
	for _, c := range cells {
		cr := image.Rect((c%r.gcols)*cell, (c/r.gcols)*cell, (c%r.gcols+1)*cell, (c/r.gcols+1)*cell).Intersect(mapRect)
		r.redraw(cr)
		rect = rect.Union(r.quantize(cr))
	}
	strip, marks := r.header(k, false)
	rect = rect.Union(r.quantize(strip)).Union(r.quantize(marks))
	ft := &r.tr.frames[len(r.tr.frames)-1]
	ft.cells, ft.nodes = len(cells), visited
	if rect.Empty() {
		rect = image.Rect(0, 0, 1, 1) // nothing changed: one transparent pixel
	}
	ft.rect = rect
	return r.delta.SubImage(rect).(*image.Paletted)
}

// redraw draws cell rectangle cr from the base: the dots of every node
// whose dot can reach it, clipped to it, in the order a full frame draws
// them.
func (r *renderer) redraw(cr image.Rectangle) {
	for y := cr.Min.Y; y < cr.Max.Y; y++ {
		o := r.cur.PixOffset(cr.Min.X, y)
		copy(r.cur.Pix[o:o+4*cr.Dx()], r.base.Pix[o:o+4*cr.Dx()])
	}
	reach := cr.Inset(-maxR - 1)
	var ids []int32
	for cy := max(reach.Min.Y, 0) / cell; cy <= min(reach.Max.Y-1, Size-1)/cell; cy++ {
		for cx := max(reach.Min.X, 0) / cell; cx <= min(reach.Max.X-1, Size-1)/cell; cx++ {
			for _, i := range r.grid[cy*r.gcols+cx] {
				if r.state[i] != absent && r.dotBox(int(i), r.state[i]).Overlaps(cr) {
					ids = append(ids, i)
				}
			}
		}
	}
	sort.Slice(ids, func(a, b int) bool { return ids[a] < ids[b] })
	cv := cardkit.Canvas{Img: r.cur.SubImage(cr).(*image.RGBA)}
	r.dots(&cv, ids)
}

// indexRow sets dst to the palette indices of the frame's row y from
// column x0: the base's index where a pixel is still the base's (most of
// a redrawn cell), else the quantizer's.
func (r *renderer) indexRow(dst []uint8, y, x0 int) {
	o := y*Size + x0
	cur := r.cur.Pix[4*o : 4*(o+len(dst))]
	base := r.base.Pix[4*o : 4*(o+len(dst))]
	bix := r.baseIx[o : o+len(dst)]
	for j := range dst {
		p := cur[4*j : 4*j+4 : 4*j+4]
		if binary.LittleEndian.Uint32(p) == binary.LittleEndian.Uint32(base[4*j:4*j+4]) {
			dst[j] = bix[j]
		} else {
			dst[j] = r.q.index(p[0], p[1], p[2])
		}
	}
}

// quantize maps the pixels of cr into idx and writes the ones that
// changed into delta; it returns their bounding box.
func (r *renderer) quantize(cr image.Rectangle) image.Rectangle {
	x0, y0, x1, y1 := Size, Size, -1, -1
	row := r.row[:cr.Dx()]
	for y := cr.Min.Y; y < cr.Max.Y; y++ {
		r.indexRow(row, y, cr.Min.X)
		o := y*Size + cr.Min.X
		idx, delta := r.idx.Pix[o:o+len(row)], r.delta.Pix[o:o+len(row)]
		for j, k := range row {
			if k == idx[j] {
				continue
			}
			idx[j], delta[j] = k, k
			r.touch = append(r.touch, o+j)
			x0, x1 = min(x0, cr.Min.X+j), max(x1, cr.Min.X+j)
			y0, y1 = min(y0, y), max(y1, y)
		}
	}
	if x1 < 0 {
		return image.Rectangle{}
	}
	return image.Rect(x0, y0, x1+1, y1+1)
}

// clearDelta makes delta transparent again after a frame is written.
func (r *renderer) clearDelta() {
	for _, o := range r.touch {
		r.delta.Pix[o] = transparent
	}
	r.touch = r.touch[:0]
}
