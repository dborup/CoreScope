package dhm

import (
	"bytes"
	"context"
	"errors"
	"image"
	"image/color"
	"image/png"
	"math"
	"net/url"
	"slices"
	"testing"
	"time"

	"github.com/meshcore-analyzer/dhm/dhmtest"
)

// #1124 M1 — the raw-heights elevation tile: the same DTM raster as the
// elevation id, encoded losslessly (int16 decimetres in R/G) instead of
// coloured, so the browser colours it with any ramp. Synthetic grids and
// a fake WCS only.

// renderRaw renders f over tile k as a raw tile and decodes it.
func renderRaw(t *testing.T, k TileKey, f func(col, row int) float32, noData *float32) *image.NRGBA {
	t.Helper()
	r, ok := ElevationRaster(k)
	if !ok {
		t.Fatalf("%v: no raster", k)
	}
	g := elevGrid(r, r.Width, r.Height, f)
	if noData != nil {
		g.NoData, g.HasNoData = *noData, true
	}
	data, err := RenderElevationRawTile(&g, k)
	if err != nil {
		t.Fatal(err)
	}
	return decodeRawTile(t, data)
}

// decodeRawTile decodes a raw tile: a 256×256 PNG, as NRGBA.
func decodeRawTile(t *testing.T, data []byte) *image.NRGBA {
	t.Helper()
	if err := checkTilePNG(data); err != nil {
		t.Fatalf("not a 256x256 PNG: %v", err)
	}
	img, err := png.Decode(bytes.NewReader(data))
	if err != nil {
		t.Fatal(err)
	}
	out := image.NewNRGBA(img.Bounds())
	for y := 0; y < TileSize; y++ {
		for x := 0; x < TileSize; x++ {
			out.SetNRGBA(x, y, color.NRGBAModel.Convert(img.At(x, y)).(color.NRGBA))
		}
	}
	return out
}

// rawAt decodes pixel (x, y) of a raw tile.
func rawAt(img *image.NRGBA, x, y int) (int16, bool) {
	c := img.NRGBAAt(x, y)
	return DecodeElevationRaw(c.R, c.G, c.B, c.A)
}

// The encoding is lossless: every int16 decimetre value survives
// encode → PNG → decode, and transparent decodes as no height.
func TestElevationRaw1124_RoundTrip(t *testing.T) {
	img := image.NewNRGBA(image.Rect(0, 0, TileSize, TileSize))
	vals := []int16{math.MinInt16, -32767, -1000, -256, -255, -1, 0, 1, 9, 10, 255, 256, 1750, 32766, math.MaxInt16}
	for i := 0; i < TileSize*TileSize; i++ {
		var v int16
		if i < len(vals) {
			v = vals[i]
		} else {
			v = int16(i*7919 - 1<<15) // every high and low byte, both signs
		}
		r, g, b, a := encodeElevationRaw(v, true)
		img.Pix[4*i], img.Pix[4*i+1], img.Pix[4*i+2], img.Pix[4*i+3] = r, g, b, a
	}
	img.Pix[4*(TileSize*TileSize-1)+3] = 0 // the last pixel: no height
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		t.Fatal(err)
	}
	back := decodeRawTile(t, buf.Bytes())
	for i := 0; i < TileSize*TileSize; i++ {
		want := int16(i*7919 - 1<<15)
		if i < len(vals) {
			want = vals[i]
		}
		got, ok := rawAt(back, i%TileSize, i/TileSize)
		if i == TileSize*TileSize-1 {
			if ok {
				t.Error("an alpha 0 pixel decoded as a height")
			}
			continue
		}
		if !ok || got != want {
			t.Fatalf("pixel %d: %d %v, want %d", i, got, ok, want)
		}
	}
	if r, g, b, a := encodeElevationRaw(0, false); r|g|b|a != 0 {
		t.Errorf("no height is %d,%d,%d,%d, want all 0", r, g, b, a)
	}
	// The documented layout: big-endian two's complement in R, G; B 0.
	if r, g, b, a := encodeElevationRaw(-2, true); r != 0xff || g != 0xfe || b != 0 || a != 255 {
		t.Errorf("-2 dm is %d,%d,%d,%d", r, g, b, a)
	}
	if r, g, _, _ := encodeElevationRaw(1750, true); r != 0x06 || g != 0xd6 {
		t.Errorf("1750 dm is %#x,%#x", r, g)
	}
}

// wantRawDM is the documented decimetre value, written from the doc
// rather than from elevationRawDM: math.Floor(h*10), one decimetre lower
// on an exact negative half metre, clamped into int16.
func wantRawDM(h float64) int16 {
	d := math.Floor(h * 10)
	if h < 0 && h-math.Trunc(h) == -0.5 {
		d--
	}
	return int16(math.Max(math.MinInt16, math.Min(math.MaxInt16, d)))
}

// elevationRawDM is the height rounded down to a decimetre, exactly
// (wantRawDM), but on an exact negative half metre, which is one decimetre
// lower; and the browser's whole metre floor((dm+5)/10) is the server
// ramp's math.Round(h): pixel parity with the elevation tile for
// |h| < 3277.5 m.
func TestElevationRaw1124_DecimetresAgreeWithTheRampMetre(t *testing.T) {
	// Hand-picked: the decimetre edges either side of a whole and a half
	// metre, both signs. A nudge that raises a value (#1140 review, M1:
	// 4.5 m as 46 dm) or lowers one that is not a negative half metre
	// fails here by name.
	for _, c := range []struct {
		h    float64
		want int16
	}{
		{0.5, 5}, {4.5, 45}, {4.45, 44}, {4.4, 44}, {4.55, 45}, {4.95, 49},
		{math.Nextafter(4.5, 0), 44}, {math.Nextafter(4.5, 5), 45},
		{0.1, 1}, {0.05, 0}, {-0.05, -1}, {-0.2, -2},
		{-0.5, -6}, {-1.5, -16}, {-4.5, -46}, // exact negative half metres
		{math.Nextafter(-4.5, 0), -45}, {math.Nextafter(-4.5, -5), -46},
		{-4.45, -45}, {-4.4, -44}, {-4.55, -46},
		{3276.7, 32767}, {-3276.8, math.MinInt16},
	} {
		if dm, ok := elevationRawDM(c.h); !ok || dm != c.want {
			t.Errorf("%v m encodes as %d dm (%v), want %d", c.h, dm, ok, c.want)
		}
	}

	var hs []float64
	for i := -2000; i <= 20000; i++ {
		base := float64(i) / 100
		hs = append(hs, base, math.Nextafter(base, math.Inf(1)), math.Nextafter(base, math.Inf(-1)))
	}
	for m := -50; m <= 200; m++ {
		for _, f := range []float64{0.45, 0.4999999, 0.5, 0.5000001, 0.55, 0.95, 0.05} {
			hs = append(hs, float64(m)+f, float64(float32(float64(m)+f)))
		}
	}
	// The edges of the clamp, where parity still holds (|h| < 3277.5 m).
	hs = append(hs, 3276.7, 3276.75, 3277.4, 3277.49, -3276.8, -3276.85, -3277.4, -3277.49)
	for _, h := range hs {
		dm, ok := elevationRawDM(h)
		if h == 0 {
			if ok {
				t.Errorf("0 m has a height")
			}
			continue
		}
		if !ok {
			t.Fatalf("%v m: no height", h)
		}
		if want := wantRawDM(h); dm != want {
			t.Fatalf("%v m encodes as %d dm, want %d", h, dm, want)
		}
		if got, want := math.Floor((float64(dm)+5)/10), math.Round(h); got != want {
			t.Fatalf("%v m: %d dm decodes to metre %v, the ramp uses %v", h, dm, got, want)
		}
	}
	// Out of the int16 range: clamped, still a height.
	for h, want := range map[float64]int16{1e6: math.MaxInt16, 3e38: math.MaxInt16, -1e6: math.MinInt16} {
		if dm, ok := elevationRawDM(h); !ok || dm != want {
			t.Errorf("%v m: %d %v, want %d", h, dm, ok, want)
		}
	}
}

// Transparent exactly where the elevation tile is: nodata, NaN, ±Inf, and
// the 0 m the WCS answers on the sea and on foreign land, including a
// pixel whose sample weighs a 0 m cell (#831 F4). Every other pixel has a
// height. Checked pixel by pixel against RenderElevationTile on the same
// grids.
func TestElevationRaw1124_TransparentWhereElevationIs(t *testing.T) {
	nd := float32(-9999)
	cases := []struct {
		name string
		f    func(col, row int) float32
		nd   *float32
	}{
		{"sea and foreign land (0 m)", func(int, int) float32 { return 0 }, nil},
		{"nodata", func(int, int) float32 { return -9999 }, &nd},
		{"NaN", func(int, int) float32 { return float32(math.NaN()) }, nil},
		{"+Inf", func(int, int) float32 { return float32(math.Inf(1)) }, nil},
		{"half sea, half land", func(col, _ int) float32 {
			if col < 64 {
				return 0
			}
			return 3
		}, nil},
		{"mixed", func(col, row int) float32 {
			switch (col*7 + row*3) % 11 {
			case 0:
				return 0
			case 1:
				return -9999
			case 2:
				return float32(math.NaN())
			case 3:
				return -4.2 // Lammefjord
			}
			return float32(col+row) / 3
		}, &nd},
	}
	for _, k := range []TileKey{elevTileZ9, elevTileZ13} {
		for _, c := range cases {
			raw := renderRaw(t, k, c.f, c.nd)
			col := renderElev(t, k, c.f, c.nd)
			opaque := 0
			for y := 0; y < TileSize; y++ {
				for x := 0; x < TileSize; x++ {
					_, ok := rawAt(raw, x, y)
					if want := col.ColorIndexAt(x, y) != 0; ok != want {
						t.Fatalf("%v %s (%d,%d): raw has height %v, elevation coloured %v", k, c.name, x, y, ok, want)
					}
					if a := raw.NRGBAAt(x, y).A; a != 0 && a != 255 {
						t.Fatalf("%v %s: alpha %d", k, c.name, a)
					}
					if ok {
						opaque++
					}
				}
			}
			if c.name == "mixed" || c.name == "half sea, half land" {
				if opaque == 0 {
					t.Errorf("%v %s: nothing has a height", k, c.name)
				}
			} else if opaque != 0 {
				t.Errorf("%v %s: %d pixels have a height", k, c.name, opaque)
			}
		}
	}
}

// Land below sea level (Lammefjord, about -5 m) is its real height, not
// clamped to 0 m as the coloured tile shows it: the browser's ramp decides.
func TestElevationRaw1124_BelowSeaLevelKeepsItsHeight(t *testing.T) {
	raw := renderRaw(t, elevTileZ13, func(int, int) float32 { return -4.73 }, nil)
	for _, p := range [][2]int{{0, 0}, {128, 128}, {255, 255}} {
		dm, ok := rawAt(raw, p[0], p[1])
		if !ok || dm != -48 {
			t.Errorf("(%d,%d): %d dm %v, want -48 (-4.73 m rounded down)", p[0], p[1], dm, ok)
		}
	}
	// A slope through 0 m: west of it negative, east of it positive, no
	// clamp. Cells at exactly 0 m are transparent, so it never touches 0.
	raw = renderRaw(t, elevTileZ13, func(col, _ int) float32 { return float32(col-64)/4 + 0.125 }, nil)
	lo, hi := int16(math.MaxInt16), int16(math.MinInt16)
	for x := 0; x < TileSize; x++ {
		if dm, ok := rawAt(raw, x, 128); ok {
			lo, hi = min(lo, dm), max(hi, dm)
		}
	}
	if lo > -150 || hi < 150 {
		t.Errorf("slope spans %d..%d dm, want about -160..+160", lo, hi)
	}
}

// Every opaque raw pixel, coloured with the server's ramp after the
// browser's rule (whole metre floor((dm+5)/10), clamped to 0..top), is the
// colour of the elevation tile's pixel: the two ids show the same picture.
func TestElevationRaw1124_RampOfRawIsTheElevationTile(t *testing.T) {
	f := func(col, row int) float32 {
		return float32(60+45*math.Sin(float64(col)/17)*math.Cos(float64(row)/23)) + float32(col%9)*0.05 - 8
	}
	for _, k := range []TileKey{elevTileZ9, elevTileZ13} {
		raw := renderRaw(t, k, f, nil)
		col := renderElev(t, k, f, nil)
		for y := 0; y < TileSize; y++ {
			for x := 0; x < TileSize; x++ {
				dm, ok := rawAt(raw, x, y)
				if !ok {
					continue
				}
				m := int(math.Floor((float64(dm) + 5) / 10))
				m = max(0, min(ElevationRampMaxM, m))
				got := color.NRGBAModel.Convert(elevationPalette[1+m])
				if want := color.NRGBAModel.Convert(col.Palette[col.ColorIndexAt(x, y)]); got != want {
					t.Fatalf("%v (%d,%d): %d dm → %v, elevation %v", k, x, y, dm, got, want)
				}
			}
		}
	}
}

// The id is in the overlay table: the elevation's coverage, zoom range and
// dataset, its own style (the encoding id), and a rendered overlay.
func TestElevationRaw1124_InTheOverlayTable(t *testing.T) {
	o, ok := LookupOverlay("elevation-raw")
	if !ok {
		t.Fatal("elevation-raw is not an overlay id")
	}
	e, _ := LookupOverlay("elevation")
	if o.Service != e.Service || o.Layer != e.Layer || o.MinZoom != 9 || o.MaxZoom != 13 || o.DatasetURL != e.DatasetURL {
		t.Errorf("overlay %+v, want elevation's raster %+v", o, e)
	}
	if !o.Rendered() || o == e {
		t.Error("elevation-raw is not its own rendered overlay")
	}
	if o.TileStyle() != ElevationRawStyle || e.TileStyle() != ElevationStyle {
		t.Errorf("styles %q, %q", o.TileStyle(), e.TileStyle())
	}
	if ElevationRawStyle == ElevationStyle || !rampStyleRE(ElevationRawStyle) {
		t.Errorf("raw style %q", ElevationRawStyle)
	}
	for _, id := range []string{"terrain", "surface", "contours", "elevation"} {
		if x, _ := LookupOverlay(id); x.TileStyle() == ElevationRawStyle {
			t.Errorf("%s has the raw style", id)
		}
	}
	// Zoom range: z9-13 only, as elevation.
	for z := 7; z <= 19; z++ {
		q := overlayTileQuery("elevation-raw", TileKey{Z: z, X: 1 << (z - 1), Y: 1 << (z - 2)})
		q.Set("styles", ElevationRawStyle)
		_, _, err := ParseTileRequest(q)
		if (err == nil) != (z >= 9 && z <= 13) {
			t.Errorf("z%d: %v", z, err)
		}
	}
	// Styles: only the encoding id.
	for _, c := range []struct {
		layers, styles string
		ok             bool
	}{
		{"elevation-raw", ElevationRawStyle, true},
		{"elevation-raw", "", false},
		{"elevation-raw", ElevationStyle, false},
		{"elevation", ElevationRawStyle, false},
		{"terrain", ElevationRawStyle, false},
		{"Elevation-raw", ElevationRawStyle, false},
		{"elevation_raw", ElevationRawStyle, false},
	} {
		q := overlayTileQuery(c.layers, elevTileZ13)
		q.Set("styles", c.styles)
		_, _, err := ParseTileRequest(q)
		if (err == nil) != c.ok {
			t.Errorf("layers=%s styles=%q: %v", c.layers, c.styles, err)
		}
	}
}

func rampStyleRE(s string) bool {
	if len(s) < 1 || len(s) > 32 {
		return false
	}
	for _, c := range s {
		if !(c >= 'a' && c <= 'z' || c >= '0' && c <= '9' || c == '-') {
			return false
		}
	}
	return true
}

// FetchOverlayAdmitted renders the raw id from the same single WCS call as
// the elevation id, admitted, and an off-extent tile is transparent with
// no call.
func TestElevationRaw1124_FetchFromWCS(t *testing.T) {
	up := newWCSFake(t, func(int, int) float32 { return 42.37 })
	c := elevClient(t, up.srv.URL)
	o, _ := LookupOverlay("elevation-raw")
	adm := NewAdmission(1)
	data, err := c.FetchOverlayAdmitted(context.Background(), adm, o, elevTileZ13)
	if err != nil {
		t.Fatal(err)
	}
	img := decodeRawTile(t, data)
	for _, p := range [][2]int{{0, 0}, {128, 128}, {255, 255}} {
		if dm, ok := rawAt(img, p[0], p[1]); !ok || dm != 423 {
			t.Errorf("(%d,%d): %d dm %v, want 423 (42.37 m rounded down)", p[0], p[1], dm, ok)
		}
	}
	if up.hits.Load() != 1 || adm.InUse() != 0 {
		t.Fatalf("%d upstream calls, %d slots held", up.hits.Load(), adm.InUse())
	}
	r, _ := ElevationRaster(elevTileZ13)
	want := r.CoverageQuery()
	want.Set(APIKeyParam, testAPIKey)
	if got := up.query.Load().(url.Values); got.Encode() != want.Encode() {
		t.Errorf("query %s, want the elevation's %s", got.Encode(), want.Encode())
	}
	held := NewAdmission(1)
	held.tryAcquire()
	if _, err := c.FetchOverlayAdmitted(context.Background(), held, o, TileKey{Z: 13, X: 4383, Y: 2560}); err != ErrAdmissionFull {
		t.Errorf("full admission: %v", err)
	}
	off, _ := offExtentTile()
	n := up.hits.Load()
	data, err = c.FetchOverlayAdmitted(context.Background(), nil, o, off)
	if err != nil || up.hits.Load() != n {
		t.Fatalf("off-extent: %v, %d calls", err, up.hits.Load()-n)
	}
	img = decodeRawTile(t, data)
	for i := 3; i < len(img.Pix); i += 4 {
		if img.Pix[i] != 0 {
			t.Fatal("off-extent tile is not transparent")
		}
	}
	// Out of range or a forged overlay: refused before upstream.
	bad := o
	bad.MaxZoom = 19
	for _, x := range []struct {
		o Overlay
		k TileKey
	}{{o, TileKey{Z: 14, X: 8764, Y: 5120}}, {bad, TileKey{Z: 14, X: 8764, Y: 5120}}} {
		if _, err := c.FetchOverlayAdmitted(context.Background(), nil, x.o, x.k); !errors.Is(err, ErrBadRequest) {
			t.Errorf("%+v %v: %v", x.o, x.k, err)
		}
	}
	if up.hits.Load() != n {
		t.Error("a refused request reached upstream")
	}
}

// rawBenchGrid is the benchmark terrain of BenchmarkElevationTile.
func rawBenchBody(size int) []byte {
	vals := make([]float32, size*size)
	for i := range vals {
		col, row := float64(i%size), float64(i/size)
		vals[i] = float32(60 + 45*math.Sin(col/17)*math.Cos(row/23) + 10*math.Sin((col+row)/5) + float64(i%7)/10)
		if col < float64(size)/8 {
			vals[i] = 0
		}
	}
	return dhmtest.GeoTIFF(size, size, vals, nil, true)
}

// BenchmarkElevationRaw1124 compares one tile on a miss, raw against
// elevation: decode the WCS GeoTIFF, render and encode; with the PNG
// bytes the cache holds.
func BenchmarkElevationRaw1124(b *testing.B) {
	r, _ := ElevationRaster(elevTileZ13)
	body := rawBenchBody(r.Width)
	for _, c := range []struct {
		name   string
		render func(*Grid, TileKey) ([]byte, error)
	}{{"elevation", RenderElevationTile}, {"elevation-raw", RenderElevationRawTile}} {
		b.Run(c.name, func(b *testing.B) {
			b.ReportAllocs()
			var n int
			for i := 0; i < b.N; i++ {
				g, err := rasterGrid(body, r)
				if err != nil {
					b.Fatal(err)
				}
				data, err := c.render(&g, elevTileZ13)
				if err != nil {
					b.Fatal(err)
				}
				n = len(data)
			}
			b.ReportMetric(float64(n), "png-bytes")
		})
	}
}

// The raw tile's CPU on a miss, measured against the coloured elevation
// tile as a calibration on the same host (#1141 F2): both are rendered
// from the same raster, interleaved, 9 times, and their best times
// compared (interference only adds time, so the best is the cost; a
// median moved by up to 2x on a busy host).
//
//   - Relative budget, on any host: the raw tile costs at most
//     rawVsColourMax times the coloured one. On this body it is 3.5x on
//     Apple silicon's performance cores (3.4x as amd64 under Rosetta) and
//     2.8-4.0x on its efficiency cores, a slow host's stand-in; the
//     ceiling is 1.5x the worst of those.
//   - Absolute budget, the #792 one (50 ms limit, 25 ms target), in
//     GitHub-runner time: the limit is scaled by how much slower than the
//     runner this host renders the coloured tile (colourOnRunner), never
//     below 50 ms. On the runner it is 50 ms; on a host 10x slower it is
//     10x that, where a fixed 50 ms failed on host speed alone (68-79 ms).
//
// And the raw PNG is at most four times the coloured one's bytes.
// Skipped under -race; CI runs it without (deploy.yml, next to
// TestElevation792_CPUWithinBudget).
func TestElevationRaw1124_CPUWithinBudget(t *testing.T) {
	if raceEnabled {
		t.Skip("timing is meaningless under -race")
	}
	const target, limit = 25 * time.Millisecond, 50 * time.Millisecond
	// The coloured tile of this body on the GitHub runner, rounded up:
	// about 3.2 ms from TestElevation792_CPUWithinBudget's 3.84 ms there
	// (this body takes 0.83x of that one's time on Apple silicon). The
	// "Go Libraries & CLI" job logs the real figure.
	const colourOnRunner = 3500 * time.Microsecond
	const rawVsColourMax = 6.0
	r, _ := ElevationRaster(elevTileZ13)
	body := rawBenchBody(r.Width)
	render := func(fn func(*Grid, TileKey) ([]byte, error)) (time.Duration, int) {
		start := time.Now()
		g, err := rasterGrid(body, r)
		if err != nil {
			t.Fatal(err)
		}
		data, err := fn(&g, elevTileZ13)
		if err != nil {
			t.Fatal(err)
		}
		return time.Since(start), len(data)
	}
	const runs = 9
	raw, col := make([]time.Duration, runs), make([]time.Duration, runs)
	var rawN, colN int
	for i := 0; i < runs; i++ {
		col[i], colN = render(RenderElevationTile)
		raw[i], rawN = render(RenderElevationRawTile)
	}
	rawBest, colBest := slices.Min(raw), slices.Min(col)
	ratio := float64(rawBest) / float64(colBest)
	scale := max(1, float64(colBest)/float64(colourOnRunner))
	scaled := time.Duration(float64(limit) * scale)
	t.Logf("per tile: %v raw, %v coloured (best of %d): %.2fx (max %.1fx); limit %v (%v x %.2f, this host against the runner), target %v; png %d bytes raw, %d elevation",
		rawBest, colBest, runs, ratio, rawVsColourMax, scaled, limit, scale, target, rawN, colN)
	if ratio > rawVsColourMax {
		t.Errorf("raw tile %v is %.2fx the coloured tile's %v: more than %.1fx", rawBest, ratio, colBest, rawVsColourMax)
	}
	if rawBest > scaled {
		t.Errorf("%v per tile, limit %v (%v scaled by %.2f for this host)", rawBest, scaled, limit, scale)
	}
	if rawN > 4*colN {
		t.Errorf("raw tile %d bytes, elevation %d: more than 4x", rawN, colN)
	}
}
