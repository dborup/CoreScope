package dhm

import (
	"bytes"
	"image"
	"image/png"
	"math"
)

// #1124 M1 — the raw-heights elevation tile.
//
// The elevation id (#792, #860) is coloured on the server, so any other
// ramp or range would be new tiles, a new cache key and new upstream
// calls. The id "elevation-raw" serves the same DTM raster, sampled the
// same way, but encodes the heights instead of colours, and the browser
// colours them (#1124 M2). It goes through the same proxy route, token,
// budget, admission bound, coalescing, coverage gate and cache as
// elevation, under its own cache key.
//
// Encoding (ElevationRawStyle "dm16-v1"): a 256×256 8-bit RGBA PNG,
// lossless. Per pixel:
//   - A = 0 (R = G = B = 0): no height, exactly where the elevation tile
//     is transparent: nodata, NaN, ±Inf, and the exactly 0 m the WCS
//     answers on the sea and on foreign land, including a pixel whose
//     bilinear sample weighs a 0 m cell (#831 F4).
//   - A = 255: R<<8 | G is the height in decimetres as a big-endian int16
//     (two's complement; 0xFFFE is -0.2 m), clamped to -3276.8 … +3276.7 m
//     (-32768 … 32767 dm); B = 0. The value is the height rounded down to
//     a decimetre (math.Floor(h*10)), except on an exact negative half
//     metre, which is one decimetre lower: math.Round rounds it away from
//     zero (-4.5 m is the -5 m colour), so it is -46 dm, not -45. That
//     keeps floor((dm+5)/10) equal to math.Round(h), the whole metre the
//     elevation tile is coloured by, and a browser that colours
//     floor((dm+5)/10) with the #860 ramp is at pixel parity with the
//     elevation tile for |h| < 3277.5 m; beyond it the int16 clamp breaks
//     parity, far above Danish land (TestElevationRaw1124_*). Float64
//     noise in h*10 never needs the nudge: the product rounds
//     monotonically, and for a height below a half metre the exact h×10
//     is at least 10·ulp(h) below the half, more than the at most
//     8·ulp(h) (half an ulp of h*10) that rounding can move it.
//   - Land below sea level (Lammefjord) keeps its negative height; the
//     elevation tile clamps it to the 0 m colour, the browser's ramp
//     decides.
//
// The tile is derived from DHM, so its credit carries "data bearbejdet"
// (AttributionDerived, #733), as elevation's.

// ElevationRawStyle is the raw tile's `styles` value: the encoding's id,
// so a changed encoding is a new tile URL that no browser or shared cache
// holds a tile of.
const ElevationRawStyle = "dm16-v1"

// elevationVisible reports whether a sampled height is shown: the
// elevation tile's transparency rule, shared by both ids.
func elevationVisible(h float64) bool {
	return h != 0 && !math.IsNaN(h) && !math.IsInf(h, 0)
}

// elevationRawDM is height h in decimetres, as encoded, and whether it is
// shown. See the encoding above.
func elevationRawDM(h float64) (int16, bool) {
	if !elevationVisible(h) {
		return 0, false
	}
	m := math.Round(h) // the elevation tile's metre (elevationIndex)
	d := math.Floor(h * 10)
	// Only the upper bound ever moves d (an exact negative half metre);
	// the lower one is a guard.
	d = math.Max(10*m-5, math.Min(10*m+4, d))
	d = math.Max(math.MinInt16, math.Min(math.MaxInt16, d))
	return int16(d), true
}

// encodeElevationRaw is the RGBA of decimetre value dm, or of no height.
func encodeElevationRaw(dm int16, ok bool) (r, g, b, a uint8) {
	if !ok {
		return 0, 0, 0, 0
	}
	v := uint16(dm)
	return uint8(v >> 8), uint8(v), 0, 255
}

// DecodeElevationRaw is the decimetre value of one raw-tile pixel, and
// whether it has one (alpha 255). The browser's decoder (public/
// elevation-raw-layer.js) is the same rule.
func DecodeElevationRaw(r, g, _, a uint8) (int16, bool) {
	if a != 255 {
		return 0, false
	}
	return int16(uint16(r)<<8 | uint16(g)), true
}

// RenderElevationRawTile encodes g's heights over tile k: each output
// pixel centre is placed and sampled exactly as RenderElevationTile does,
// and encoded as above. The work is pure and deterministic.
func RenderElevationRawTile(g *Grid, k TileKey) ([]byte, error) {
	e, n := tileLattice(k)
	img := image.NewNRGBA(image.Rect(0, 0, TileSize, TileSize))
	for y := 0; y < TileSize; y++ {
		row := img.Pix[y*img.Stride:]
		for x := 0; x < TileSize; x++ {
			pe, pn := latticePoint(e, n, x, y)
			h, ok := g.sampleLand(pe, pn)
			if !ok {
				continue
			}
			dm, ok := elevationRawDM(h)
			row[4*x], row[4*x+1], row[4*x+2], row[4*x+3] = encodeElevationRaw(dm, ok)
		}
	}
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}
