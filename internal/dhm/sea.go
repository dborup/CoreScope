package dhm

import (
	"bytes"
	"errors"
	"image"
	"image/color"
	"image/draw"
	"image/jpeg"
	"image/png"
	"math"
	"sort"
)

// #1123 — the Danish raster layers on the sea.
//
// GeoDanmark photographs Denmark's land plus a strip of sea, delivered in
// 1 km blocks, and its WMTS answers white JPEG pixels outside them; the
// DHM hillshades draw the sea inside their 1 km blocks as flat grey
// relief. Both end in a stair-step edge along every coast. A LandClip
// decides where a Danish layer may paint: on Danish land plus BufferM.
//
// The land is passed in, as lon/lat rings tested even-odd; cmd/server
// passes the DAGI regions (#740: 60 m Douglas–Peucker, lakes and
// Lammefjord inside, islets under 1000 m² dropped). The index is built
// once and never changed, so a LandClip is safe for concurrent use.
//
// Per tile, Classify answers from the edge index alone:
//   - TileSeaOnly: no land within the buffer of any point of the tile. No
//     layer paints there, so the tile is never fetched (SeaTileMask, and
//     the proxy's own check at every zoom).
//   - TileInland: the tile lies on land, no edge in it. It is served as
//     fetched, byte for byte, with no decode.
//   - TileCoast: anything else. Only these are decoded and clipped
//     (ClipOrtho, ClipOverlay), against LandMask's per-pixel answer.

// SeaBufferM is how far past the DAGI coast a Danish layer may paint, in
// metres on the ground. Set from the #1123 M0 pixel measurement: real
// photo and relief reach up to about 150 m past the DAGI coast (its 60 m
// simplification included), so 250 m keeps all of it with margin.
const SeaBufferM = 250

// The no-photo test of ClipOrtho, from the #1123 M0 measurement of real
// coast tiles. GeoDanmark's no-photo area is flat white: 255 (at least
// OrthoPureMin) in every channel, in solid JPEG blocks; JPEG ringing
// lowers it to 200–252 within a JPEG block or two of a photo edge, which
// left a light seam along every photo block at 235. Open sea photo stays
// below 200. Bright sand outside the buffer is near-white too, though
// (Anholt's Totten spit: smallest channel 235–252 and slightly coloured),
// so near-white alone is not enough: a pixel is cleared only when it is
// outside land plus the buffer, every channel is at least OrthoWhiteMin,
// and it lies within OrthoSeedReachPx of a seed:
// an OrthoSeedPx × OrthoSeedPx square of pixels outside land plus the
// buffer whose every channel is at least OrthoPureMin. A square may
// overhang the tile edge with at least OrthoSeedPx pixels inside, so a
// no-photo strip that goes on in the next tile is cleared too. Sand and
// surf have no such square; the no-photo area is made of them.
const (
	OrthoWhiteMin    = 200
	OrthoPureMin     = 253
	OrthoSeedPx      = 4
	OrthoSeedReachPx = 12
)

// SeaClipVersion names the clip in the proxy's cache keys and in the
// clipped tiles' URLs: the hillshades' `styles` (Overlay.acceptsStyle) and
// the ortho route's `v` query (cmd/server). A tile cached before #1123
// (white or grey sea), by the server or by a browser, is never served
// again under it; a new clip is a new version.
const SeaClipVersion = "sea1"

// TileClass is what Classify answers for a tile.
type TileClass uint8

const (
	TileCoast TileClass = iota
	TileInland
	TileSeaOnly
)

func (c TileClass) String() string {
	switch c {
	case TileInland:
		return "inland"
	case TileSeaOnly:
		return "sea-only"
	}
	return "coast"
}

// landGridM is the edge of a LandClip index cell, in Web Mercator metres
// (about 2.2 km on the ground in Denmark).
const landGridM = 4000

// landMaxPadCells bounds the work grid's padding: above it, LandMask works
// on a coarser grid than the tile's pixels, so the buffer is at most this
// many cells (see LandMask).
const landMaxPadCells = 64

type landSeg struct{ x0, y0, x1, y1 float64 }

// LandClip is the land polygon and its index, in Web Mercator metres.
type LandClip struct {
	bufferM                float64
	segs                   []landSeg
	minX, minY, maxX, maxY float64
	nx, ny                 int
	cells                  [][]int32 // per grid cell: the edges whose bbox meets it
	rows                   [][]int32 // per grid row: the edges whose y range meets it
}

// NewLandClip builds the index of rings, each a closed ring of
// [lon, lat] points (the closing point implicit), tested even-odd, with
// bufferM metres of buffer.
func NewLandClip(rings [][][2]float64, bufferM float64) (*LandClip, error) {
	if !(bufferM >= 0) {
		return nil, errors.New("dhm: land buffer must be >= 0")
	}
	c := &LandClip{bufferM: bufferM}
	c.minX, c.minY = math.Inf(1), math.Inf(1)
	c.maxX, c.maxY = math.Inf(-1), math.Inf(-1)
	for _, r := range rings {
		if len(r) < 3 {
			return nil, errors.New("dhm: land ring with fewer than 3 points")
		}
		for i, p := range r {
			q := r[(i+1)%len(r)]
			x0, y0 := lonLatToMercator(p[0], p[1])
			x1, y1 := lonLatToMercator(q[0], q[1])
			if math.IsNaN(x0+y0+x1+y1) || math.IsInf(x0+y0+x1+y1, 0) {
				return nil, errors.New("dhm: land ring point out of range")
			}
			c.segs = append(c.segs, landSeg{x0, y0, x1, y1})
			c.minX, c.maxX = math.Min(c.minX, x0), math.Max(c.maxX, x0)
			c.minY, c.maxY = math.Min(c.minY, y0), math.Max(c.maxY, y0)
		}
	}
	if len(c.segs) == 0 {
		return nil, errors.New("dhm: no land rings")
	}
	c.nx = int((c.maxX-c.minX)/landGridM) + 1
	c.ny = int((c.maxY-c.minY)/landGridM) + 1
	c.cells = make([][]int32, c.nx*c.ny)
	c.rows = make([][]int32, c.ny)
	for i, s := range c.segs {
		cx0, cx1 := c.col(math.Min(s.x0, s.x1)), c.col(math.Max(s.x0, s.x1))
		cy0, cy1 := c.row(math.Min(s.y0, s.y1)), c.row(math.Max(s.y0, s.y1))
		for cy := cy0; cy <= cy1; cy++ {
			c.rows[cy] = append(c.rows[cy], int32(i))
			for cx := cx0; cx <= cx1; cx++ {
				c.cells[cy*c.nx+cx] = append(c.cells[cy*c.nx+cx], int32(i))
			}
		}
	}
	return c, nil
}

// BufferM is the clip's buffer in metres.
func (c *LandClip) BufferM() float64 { return c.bufferM }

func (c *LandClip) col(x float64) int { return max(0, min(int((x-c.minX)/landGridM), c.nx-1)) }
func (c *LandClip) row(y float64) int { return max(0, min(int((y-c.minY)/landGridM), c.ny-1)) }

// crossings appends to xs the x of every edge crossing the horizontal
// line y (half-open in y, so a vertex is counted once).
func (c *LandClip) crossings(xs []float64, y float64) []float64 {
	if y < c.minY || y > c.maxY {
		return xs
	}
	for _, i := range c.rows[c.row(y)] {
		s := &c.segs[i]
		if (s.y0 > y) != (s.y1 > y) {
			xs = append(xs, s.x0+(y-s.y0)*(s.x1-s.x0)/(s.y1-s.y0))
		}
	}
	return xs
}

// contains reports whether the Web Mercator point (x, y) is on land.
func (c *LandClip) contains(x, y float64) bool {
	if x < c.minX || x > c.maxX || y < c.minY || y > c.maxY {
		return false
	}
	in := false
	for _, i := range c.rows[c.row(y)] {
		s := &c.segs[i]
		if (s.y0 > y) != (s.y1 > y) && x < s.x0+(y-s.y0)*(s.x1-s.x0)/(s.y1-s.y0) {
			in = !in
		}
	}
	return in
}

// ContainsLonLat reports whether the point is on land (no buffer).
func (c *LandClip) ContainsLonLat(lon, lat float64) bool {
	x, y := lonLatToMercator(lon, lat)
	return c.contains(x, y)
}

// mercatorBuffer is the buffer in Web Mercator metres at latitude lat:
// Web Mercator stretches distances by 1/cos(lat), the same in x and y.
func (c *LandClip) mercatorBuffer(lat float64) float64 {
	return c.bufferM / math.Cos(lat*math.Pi/180)
}

// edgeIn reports whether any edge meets the rectangle.
func (c *LandClip) edgeIn(x0, y0, x1, y1 float64) bool {
	if x1 < c.minX || x0 > c.maxX || y1 < c.minY || y0 > c.maxY {
		return false
	}
	for cy := c.row(y0); cy <= c.row(y1); cy++ {
		for cx := c.col(x0); cx <= c.col(x1); cx++ {
			for _, i := range c.cells[cy*c.nx+cx] {
				if segMeetsRect(c.segs[i], x0, y0, x1, y1) {
					return true
				}
			}
		}
	}
	return false
}

// segMeetsRect is Liang–Barsky: whether the segment has a point in the
// closed rectangle.
func segMeetsRect(s landSeg, x0, y0, x1, y1 float64) bool {
	dx, dy := s.x1-s.x0, s.y1-s.y0
	t0, t1 := 0.0, 1.0
	for _, pq := range [4][2]float64{{-dx, s.x0 - x0}, {dx, x1 - s.x0}, {-dy, s.y0 - y0}, {dy, y1 - s.y0}} {
		p, q := pq[0], pq[1]
		if p == 0 {
			if q < 0 {
				return false
			}
			continue
		}
		t := q / p
		if p < 0 {
			if t > t1 {
				return false
			}
			t0 = math.Max(t0, t)
		} else {
			if t < t0 {
				return false
			}
			t1 = math.Min(t1, t)
		}
	}
	return t0 <= t1
}

// Classify answers what tile k is from the edge index alone, without
// looking at pixels. It is conservative: a tile it calls TileSeaOnly has
// no land within the buffer of any of its points (the buffer is taken at
// the tile's poleward edge, where it is widest in Web Mercator, and the
// search box is a square around the tile, wider than the round buffer),
// and a tile it calls TileInland has no edge in it and its centre on land.
func (c *LandClip) Classify(k TileKey) TileClass {
	bb := k.BBox()
	_, north := mercatorToLonLat(bb[0], bb[3])
	b := c.mercatorBuffer(north)
	if !c.edgeIn(bb[0]-b, bb[1]-b, bb[2]+b, bb[3]+b) {
		if c.contains((bb[0]+bb[2])/2, (bb[1]+bb[3])/2) {
			return TileInland
		}
		return TileSeaOnly
	}
	if !c.edgeIn(bb[0], bb[1], bb[2], bb[3]) && c.contains((bb[0]+bb[2])/2, (bb[1]+bb[3])/2) {
		return TileInland
	}
	return TileCoast
}

// LandMask returns, for each of the TileSize×TileSize pixels of tile k
// (row-major), whether its centre is on land or within the buffer of it,
// and how many are.
//
// It rasterises the land even-odd onto a work grid that covers the tile
// plus the buffer, then takes an exact Euclidean distance transform of
// that grid (Felzenszwalb–Huttenlocher) and keeps the cells within the
// buffer. The work grid is the tile's own pixels while the buffer is at
// most landMaxPadCells pixels (z14 and below in Denmark); at higher zooms
// its cells are bufferM/landMaxPadCells wide (about 4 m at 250 m), so the
// grid stays under 384×384 cells at every zoom and the buffer's edge is
// exact to a few metres.
func (c *LandClip) LandMask(k TileKey) ([]bool, int) {
	bb := k.BBox()
	w := bb[2] - bb[0]
	_, lat := mercatorToLonLat((bb[0]+bb[2])/2, (bb[1]+bb[3])/2)
	b := c.mercatorBuffer(lat)
	g := TileSize
	if bpx := b / (w / TileSize); bpx > landMaxPadCells {
		g = max(1, int(math.Ceil(TileSize*landMaxPadCells/bpx)))
	}
	cell := w / float64(g)
	pad := int(math.Ceil(b / cell))
	n := g + 2*pad
	left, top := bb[0]-float64(pad)*cell, bb[3]+float64(pad)*cell

	const inf = 1e20
	f := make([]float64, n*n)
	for i := range f {
		f[i] = inf
	}
	anyLand := false
	var xs []float64
	for j := 0; j < n; j++ {
		y := top - (float64(j)+0.5)*cell
		xs = c.crossings(xs[:0], y)
		if len(xs) < 2 {
			continue
		}
		sort.Float64s(xs)
		for i := 0; i+1 < len(xs); i += 2 {
			a := int(math.Ceil((xs[i]-left)/cell - 0.5))
			e := int(math.Ceil((xs[i+1]-left)/cell - 0.5))
			a, e = max(a, 0), min(e, n)
			for x := a; x < e; x++ {
				f[j*n+x] = 0
				anyLand = true
			}
		}
	}
	out := make([]bool, TileSize*TileSize)
	if !anyLand {
		return out, 0
	}
	edt2D(f, n)
	r2 := (b / cell) * (b / cell)
	count := 0
	scale := float64(g) / TileSize
	for py := 0; py < TileSize; py++ {
		gy := pad + int((float64(py)+0.5)*scale)
		for px := 0; px < TileSize; px++ {
			gx := pad + int((float64(px)+0.5)*scale)
			if f[gy*n+gx] <= r2 {
				out[py*TileSize+px] = true
				count++
			}
		}
	}
	return out, count
}

// edt2D replaces f (n×n, 0 on land, a large value elsewhere) by the
// squared Euclidean distance, in cells, to the nearest land cell.
func edt2D(f []float64, n int) {
	line := make([]float64, n)
	d := make([]float64, n)
	v := make([]int, n)
	z := make([]float64, n+1)
	for x := 0; x < n; x++ {
		for y := 0; y < n; y++ {
			line[y] = f[y*n+x]
		}
		edt1D(line, d, v, z)
		for y := 0; y < n; y++ {
			f[y*n+x] = d[y]
		}
	}
	for y := 0; y < n; y++ {
		copy(line, f[y*n:(y+1)*n])
		edt1D(line, d, v, z)
		copy(f[y*n:(y+1)*n], d)
	}
}

// edt1D is the 1-D squared distance transform of Felzenszwalb and
// Huttenlocher (2012): the lower envelope of the parabolas at each sample.
func edt1D(f, d []float64, v []int, z []float64) {
	n := len(f)
	const inf = math.MaxFloat64
	k := 0
	v[0] = 0
	z[0], z[1] = -inf, inf
	for q := 1; q < n; q++ {
		s := edtMeet(f, v[k], q)
		for s <= z[k] {
			k--
			s = edtMeet(f, v[k], q)
		}
		k++
		v[k] = q
		z[k], z[k+1] = s, inf
	}
	k = 0
	for q := 0; q < n; q++ {
		for z[k+1] < float64(q) {
			k++
		}
		dq := float64(q - v[k])
		d[q] = dq*dq + f[v[k]]
	}
}

// edtMeet is where the parabolas of samples p < q meet.
func edtMeet(f []float64, p, q int) float64 {
	return ((f[q] + float64(q*q)) - (f[p] + float64(p*p))) / float64(2*q-2*p)
}

// OrthoPNGLevel is the PNG compression of a clipped ortho tile, chosen
// against the ortho cache's byte cap in #1123 M1 (BenchmarkClip1123 in
// cmd/server): BestSpeed is about twice as fast as the default level and
// within a few per cent of its size on photo tiles.
const OrthoPNGLevel = png.BestSpeed

var pngEncoder = &png.Encoder{CompressionLevel: OrthoPNGLevel}

// ClipOrtho makes the no-photo area of the ortho JPEG tile k transparent
// (see OrthoWhiteMin for the test). It returns the tile as a PNG and true
// when it cleared any pixel, else data itself and false: a tile without
// cleared pixels stays the upstream JPEG, byte for byte. Only TileCoast
// tiles need it; the caller answers the others from Classify.
func (c *LandClip) ClipOrtho(data []byte, k TileKey) ([]byte, bool, error) {
	land, n := c.LandMask(k)
	if n == len(land) {
		return data, false, nil
	}
	src, err := jpeg.Decode(bytes.NewReader(data))
	if err != nil {
		return nil, false, FetchError{"invalid image"}
	}
	r := src.Bounds()
	if r.Dx() != TileSize || r.Dy() != TileSize {
		return nil, false, FetchError{"invalid image"}
	}
	const ts = TileSize
	// lo is each sea pixel's smallest channel; 0 on land plus the buffer.
	lo := make([]uint8, ts*ts)
	ycc, isYCC := src.(*image.YCbCr)
	pure := false
	for y := 0; y < ts; y++ {
		for x := 0; x < ts; x++ {
			i := y*ts + x
			if land[i] {
				continue
			}
			var r8, g8, b8 uint8
			if isYCC {
				yi, ci := ycc.YOffset(r.Min.X+x, r.Min.Y+y), ycc.COffset(r.Min.X+x, r.Min.Y+y)
				r8, g8, b8 = color.YCbCrToRGB(ycc.Y[yi], ycc.Cb[ci], ycc.Cr[ci])
			} else {
				cr, cg, cb, _ := src.At(r.Min.X+x, r.Min.Y+y).RGBA()
				r8, g8, b8 = uint8(cr>>8), uint8(cg>>8), uint8(cb>>8)
			}
			lo[i] = min(r8, g8, b8)
			pure = pure || lo[i] >= OrthoPureMin
		}
	}
	if !pure {
		return data, false, nil
	}
	// cover: the pixels of every seed square, which may overhang the tile
	// edge (the no-photo area goes on in the next tile, so a white strip
	// narrower than a square along the edge is still one) with at least
	// OrthoSeedPx of its pixels inside; near: the pixels within
	// OrthoSeedReachPx of a covered one. All by summed-area tables.
	pureT := boxCount(ts, func(i int) bool { return lo[i] >= OrthoPureMin })
	const sq = OrthoSeedPx
	diff := make([]int32, (ts+1)*(ts+1))
	for sy := 1 - sq; sy < ts; sy++ {
		for sx := 1 - sq; sx < ts; sx++ {
			x0, y0, x1, y1 := max(sx, 0), max(sy, 0), min(sx+sq, ts), min(sy+sq, ts)
			area := int32((x1 - x0) * (y1 - y0))
			if area < sq || pureT.sum(x0, y0, x1, y1) != area {
				continue
			}
			diff[y0*(ts+1)+x0]++
			diff[y0*(ts+1)+x1]--
			diff[y1*(ts+1)+x0]--
			diff[y1*(ts+1)+x1]++
		}
	}
	for y := 0; y <= ts; y++ {
		for x := 0; x <= ts; x++ {
			i := y*(ts+1) + x
			if x > 0 {
				diff[i] += diff[i-1]
			}
			if y > 0 {
				diff[i] += diff[i-(ts+1)]
			}
			if x > 0 && y > 0 {
				diff[i] -= diff[i-(ts+1)-1]
			}
		}
	}
	near := boxCount(ts, func(i int) bool { return diff[(i/ts)*(ts+1)+i%ts] > 0 })
	var out *image.NRGBA
	for i := 0; i < ts*ts; i++ {
		if lo[i] < OrthoWhiteMin {
			continue
		}
		x, y := i%ts, i/ts
		const rr = OrthoSeedReachPx
		if near.sum(x-rr, y-rr, x+rr+1, y+rr+1) == 0 {
			continue
		}
		if out == nil {
			out = image.NewNRGBA(image.Rect(0, 0, ts, ts))
			draw.Draw(out, out.Rect, src, r.Min, draw.Src)
		}
		o := 4 * i
		out.Pix[o], out.Pix[o+1], out.Pix[o+2], out.Pix[o+3] = 0, 0, 0, 0
	}
	if out == nil {
		return data, false, nil
	}
	var buf bytes.Buffer
	if err := pngEncoder.Encode(&buf, out); err != nil {
		return nil, false, err
	}
	return buf.Bytes(), true, nil
}

// summedArea is an (n+1)×(n+1) summed-area table of a 0/1 image.
type summedArea struct {
	n int
	s []int32
}

func boxCount(n int, on func(i int) bool) summedArea {
	t := summedArea{n: n, s: make([]int32, (n+1)*(n+1))}
	for y := 0; y < n; y++ {
		var row int32
		for x := 0; x < n; x++ {
			if on(y*n + x) {
				row++
			}
			t.s[(y+1)*(n+1)+x+1] = t.s[y*(n+1)+x+1] + row
		}
	}
	return t
}

// sum counts the set pixels in [x0, x1) × [y0, y1), clamped to the image.
func (t summedArea) sum(x0, y0, x1, y1 int) int32 {
	x0, y0 = max(x0, 0), max(y0, 0)
	x1, y1 = min(x1, t.n), min(y1, t.n)
	if x0 >= x1 || y0 >= y1 {
		return 0
	}
	w := t.n + 1
	return t.s[y1*w+x1] - t.s[y0*w+x1] - t.s[y1*w+x0] + t.s[y0*w+x0]
}

// ClipOverlay makes every pixel of the PNG overlay tile k outside land
// plus the buffer transparent (#1123: the hillshades' flat sea relief; no
// whiteness test). It returns the new PNG and true when any pixel that
// was not transparent is cleared, else data itself and false.
func (c *LandClip) ClipOverlay(data []byte, k TileKey) ([]byte, bool, error) {
	land, n := c.LandMask(k)
	if n == len(land) {
		return data, false, nil
	}
	src, err := png.Decode(bytes.NewReader(data))
	if err != nil {
		return nil, false, FetchError{"invalid image"}
	}
	r := src.Bounds()
	if r.Dx() != TileSize || r.Dy() != TileSize {
		return nil, false, FetchError{"invalid image"}
	}
	out := image.NewNRGBA(image.Rect(0, 0, TileSize, TileSize))
	draw.Draw(out, out.Rect, src, r.Min, draw.Src)
	cleared := 0
	for i, on := range land {
		if on || out.Pix[4*i+3] == 0 {
			continue
		}
		out.Pix[4*i], out.Pix[4*i+1], out.Pix[4*i+2], out.Pix[4*i+3] = 0, 0, 0, 0
		cleared++
	}
	if cleared == 0 {
		return data, false, nil
	}
	var buf bytes.Buffer
	if err := pngEncoder.Encode(&buf, out); err != nil {
		return nil, false, err
	}
	return buf.Bytes(), true, nil
}

// Skips reports whether tile k, of any zoom, lies wholly in marked tiles:
// at or above m.Z its mask tile is marked (Has); below it, every mask tile
// under it inside the window is marked, and at least one is. The browser's
// orthoTileSkipped (public/map-tile-providers.js) is the same test.
func (m TileMask) Skips(k TileKey) bool {
	if k.Z >= m.Z {
		return m.Has(k)
	}
	s := 1 << (m.Z - k.Z)
	c0, r0 := k.X*s-m.X0, k.Y*s-m.Y0
	any := false
	for r := max(0, r0); r < min(m.Rows, r0+s); r++ {
		for c := max(0, c0); c < min(m.Cols, c0+s); c++ {
			i := r*m.Cols + c
			if m.Bits[i>>3]&(1<<(i&7)) == 0 {
				return false
			}
			any = true
		}
	}
	return any
}

// SeaTileMask is base (OrthoForeignMask) with every tile of its zoom that
// clip calls TileSeaOnly marked too: the tiles no Danish layer paints.
func SeaTileMask(base TileMask, clip *LandClip) TileMask {
	m := base
	m.Bits = append([]byte(nil), base.Bits...)
	for r := 0; r < m.Rows; r++ {
		for c := 0; c < m.Cols; c++ {
			if clip.Classify(TileKey{Z: m.Z, X: m.X0 + c, Y: m.Y0 + r}) == TileSeaOnly {
				i := r*m.Cols + c
				m.Bits[i>>3] |= 1 << (i & 7)
			}
		}
	}
	return m
}
