package dhm

import (
	"bytes"
	"image"
	"image/color"
	"image/jpeg"
	"image/png"
	"math"
	"math/rand"
	"testing"
)

// #1123 — the land clip on a synthetic island. The real DAGI land and real
// coast tiles are tested in cmd/server (dhm_sea_1123_test.go).

// island is a square of side 2·half degrees of latitude around (lon, lat),
// as one ring.
func island(lon, lat, half float64) [][2]float64 {
	dl := half / math.Cos(lat*math.Pi/180)
	return [][2]float64{{lon - dl, lat - half}, {lon + dl, lat - half}, {lon + dl, lat + half}, {lon - dl, lat + half}}
}

func testIslandClip(t testing.TB, bufferM float64) *LandClip {
	t.Helper()
	c, err := NewLandClip([][][2]float64{island(11, 56, 0.02)}, bufferM)
	if err != nil {
		t.Fatal(err)
	}
	return c
}

// seaDistM is the brute-force ground distance in metres from the Web
// Mercator point (x, y) to the clip's land: 0 inside.
func seaDistM(c *LandClip, x, y float64) float64 {
	if c.contains(x, y) {
		return 0
	}
	best := math.Inf(1)
	for _, s := range c.segs {
		dx, dy := s.x1-s.x0, s.y1-s.y0
		u := ((x-s.x0)*dx + (y-s.y0)*dy) / (dx*dx + dy*dy)
		u = math.Max(0, math.Min(1, u))
		best = math.Min(best, math.Hypot(x-(s.x0+u*dx), y-(s.y0+u*dy)))
	}
	_, lat := mercatorToLonLat(x, y)
	return best * math.Cos(lat*math.Pi/180)
}

func seaTileAt(z int, lon, lat float64) TileKey {
	n := math.Exp2(float64(z))
	return TileKey{Z: z, X: lonToTileX(lon, n), Y: latToTileY(lat, n)}
}

// LandMask agrees with a brute-force distance per pixel, except within
// one work-grid cell of the buffer's edge, at every zoom: on the tile's
// own pixels (z10, z13) and on the coarser grid of high zooms (z17, z19).
func TestLandMaskMatchesBruteForce1123(t *testing.T) {
	c := testIslandClip(t, SeaBufferM)
	dl := 0.02 / math.Cos(56*math.Pi/180)
	for _, k := range []TileKey{
		seaTileAt(10, 11, 56),
		seaTileAt(13, 11+dl, 56),         // the east coast
		seaTileAt(17, 11+dl+0.004, 56),   // about 250 m off it
		seaTileAt(19, 11-dl-0.00402, 56), // about 250 m west of the west coast
	} {
		mask, n := c.LandMask(k)
		bb := k.BBox()
		pxM := (bb[2] - bb[0]) / TileSize * math.Cos(56*math.Pi/180)
		cellM := math.Max(pxM, SeaBufferM/landMaxPadCells)
		in, wrong := 0, 0
		for py := 0; py < TileSize; py++ {
			for px := 0; px < TileSize; px++ {
				x := bb[0] + (float64(px)+0.5)*(bb[2]-bb[0])/TileSize
				y := bb[3] - (float64(py)+0.5)*(bb[3]-bb[1])/TileSize
				d := seaDistM(c, x, y)
				want := d <= SeaBufferM
				if want {
					in++
				}
				if mask[py*TileSize+px] != want && math.Abs(d-SeaBufferM) > 1.5*cellM {
					wrong++
				}
			}
		}
		if wrong != 0 {
			t.Errorf("%v: %d pixels wrong away from the buffer edge (cell %.1f m), mask %d in, brute force %d", k, wrong, cellM, n, in)
		}
		if in == 0 || in == TileSize*TileSize {
			t.Errorf("%v: the tile does not cross the buffer edge (%d in); the test needs one that does", k, in)
		}
	}
}

// The buffer is what keeps a pixel near the coast: with none, the same
// pixel is sea.
func TestLandMaskBufferWidens1123(t *testing.T) {
	k := seaTileAt(16, 11+0.02/math.Cos(56*math.Pi/180)+0.0015, 56) // ~90 m off the east coast
	_, with := testIslandClip(t, SeaBufferM).LandMask(k)
	_, without := testIslandClip(t, 0).LandMask(k)
	if with <= without {
		t.Fatalf("land+buffer %d pixels, land %d: the buffer adds nothing", with, without)
	}
}

func TestClassify1123(t *testing.T) {
	c := testIslandClip(t, SeaBufferM)
	dl := 0.02 / math.Cos(56*math.Pi/180)
	for _, tc := range []struct {
		name string
		k    TileKey
		want TileClass
	}{
		{"far sea", seaTileAt(12, 11.5, 56), TileSeaOnly},
		{"inside", seaTileAt(16, 11, 56), TileInland},
		{"coast", seaTileAt(12, 11, 56), TileCoast},
		// The tile's nearest point is 85–170 m off the coast: inside the
		// buffer, so not sea-only, though no edge is in the tile.
		{"in the buffer", TileKey{Z: 18, X: lonToTileX(11+dl, 1<<18) + 2, Y: latToTileY(56, 1<<18)}, TileCoast},
		// Two tiles further, 255–340 m off: beyond the buffer.
		{"past the buffer", TileKey{Z: 18, X: lonToTileX(11+dl, 1<<18) + 4, Y: latToTileY(56, 1<<18)}, TileSeaOnly},
	} {
		if got := c.Classify(tc.k); got != tc.want {
			t.Errorf("%s %v: %v, want %v", tc.name, tc.k, got, tc.want)
		}
	}
}

// Classify is consistent with LandMask: a sea-only tile has no pixel in
// land plus the buffer, an inland tile has all of them.
func TestClassifyAgreesWithLandMask1123(t *testing.T) {
	c := testIslandClip(t, SeaBufferM)
	for z := 9; z <= 17; z++ {
		ck := seaTileAt(z, 11, 56)
		for dy := -3; dy <= 3; dy++ {
			for dx := -3; dx <= 3; dx++ {
				k := TileKey{Z: z, X: ck.X + dx, Y: ck.Y + dy}
				_, n := c.LandMask(k)
				switch c.Classify(k) {
				case TileSeaOnly:
					if n != 0 {
						t.Errorf("%v sea-only with %d land pixels", k, n)
					}
				case TileInland:
					if n != TileSize*TileSize {
						t.Errorf("%v inland with %d land pixels", k, n)
					}
				}
			}
		}
	}
}

func TestEDT1D1123(t *testing.T) {
	rng := rand.New(rand.NewSource(1123))
	for trial := 0; trial < 200; trial++ {
		n := 1 + rng.Intn(40)
		f := make([]float64, n)
		for i := range f {
			f[i] = 1e20
			if rng.Intn(5) == 0 {
				f[i] = 0
			}
		}
		d := make([]float64, n)
		edt1D(f, d, make([]int, n), make([]float64, n+1))
		for q := 0; q < n; q++ {
			want := 1e20
			for p := 0; p < n; p++ {
				if f[p] == 0 {
					want = math.Min(want, float64((q-p)*(q-p)))
				}
			}
			if want < 1e19 && d[q] != want || want >= 1e19 && d[q] < 1e19 {
				t.Fatalf("trial %d f=%v: d[%d]=%v, want %v", trial, f, q, d[q], want)
			}
		}
	}
}

func TestTileMaskSkips1123(t *testing.T) {
	// A 4×2 window of z12 tiles from (100, 200); all marked but (3, 1).
	m := TileMask{Z: 12, X0: 100, Y0: 200, Cols: 4, Rows: 2, Bits: []byte{0x7f}}
	for _, tc := range []struct {
		k    TileKey
		want bool
	}{
		{TileKey{Z: 12, X: 100, Y: 200}, true},
		{TileKey{Z: 12, X: 103, Y: 201}, false},
		{TileKey{Z: 14, X: 400, Y: 800}, true}, // below a marked tile
		{TileKey{Z: 11, X: 50, Y: 100}, true},  // its 4 tiles: (0,0) (1,0) (0,1) (1,1), all marked
		{TileKey{Z: 11, X: 51, Y: 100}, false}, // (3, 1) is unmarked
		{TileKey{Z: 10, X: 25, Y: 50}, false},  // holds (3, 1)
		{TileKey{Z: 11, X: 52, Y: 100}, false}, // outside the window: nothing marked
		{TileKey{Z: 11, X: 49, Y: 100}, false}, // its tiles 98–99 lie outside the window
	} {
		if got := m.Skips(tc.k); got != tc.want {
			t.Errorf("Skips(%v) = %v, want %v", tc.k, got, tc.want)
		}
	}
}

// SeaTileMask keeps every bit of the base mask and adds the sea-only tiles.
func TestSeaTileMask1123(t *testing.T) {
	c := testIslandClip(t, SeaBufferM)
	base := TileMask{Z: 12, X0: seaTileAt(12, 10.9, 56).X - 2, Y0: seaTileAt(12, 10.9, 56).Y - 2, Cols: 8, Rows: 5}
	base.Bits = make([]byte, (base.Cols*base.Rows+7)/8)
	base.Bits[0] = 1 // (0,0): "foreign"
	// A base bit on the island's own coast tile, which is not sea-only, is
	// kept too: the base mask is never narrowed.
	coast := seaTileAt(12, 11, 56)
	ci := (coast.Y-base.Y0)*base.Cols + coast.X - base.X0
	base.Bits[ci>>3] |= 1 << (ci & 7)
	before := append([]byte(nil), base.Bits...)
	m := SeaTileMask(base, c)
	if !bytes.Equal(base.Bits, before) || len(base.Bits) != len(m.Bits) {
		t.Fatalf("SeaTileMask changed its base")
	}
	if c.Classify(coast) == TileSeaOnly || !m.Has(coast) {
		t.Fatalf("the base bit on coast tile %v was dropped", coast)
	}
	for r := 0; r < m.Rows; r++ {
		for col := 0; col < m.Cols; col++ {
			k := TileKey{Z: 12, X: m.X0 + col, Y: m.Y0 + r}
			want := c.Classify(k) == TileSeaOnly || r == 0 && col == 0 || k == coast
			if m.Has(k) != want {
				t.Errorf("%v marked %v, want %v", k, m.Has(k), want)
			}
		}
	}
	if m.Has(seaTileAt(12, 11.02, 56.02)) && c.Classify(seaTileAt(12, 11.02, 56.02)) != TileSeaOnly && seaTileAt(12, 11.02, 56.02) != coast {
		t.Fatalf("an unmarked island tile is marked")
	}
}

func whiteJPEG(t *testing.T) []byte {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, TileSize, TileSize))
	for i := range img.Pix {
		img.Pix[i] = 255
	}
	var buf bytes.Buffer
	if err := jpeg.Encode(&buf, img, &jpeg.Options{Quality: 75}); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

// An inland tile is never decoded: ClipOrtho hands back its bytes even if
// they are not an image, and a white tile on land stays as it is.
func TestClipOrthoInlandIsNotDecoded1123(t *testing.T) {
	c := testIslandClip(t, SeaBufferM)
	k := seaTileAt(16, 11, 56)
	for _, data := range [][]byte{[]byte("not a jpeg"), whiteJPEG(t)} {
		out, changed, err := c.ClipOrtho(data, k)
		if err != nil || changed || !bytes.Equal(out, data) {
			t.Fatalf("inland tile: changed %v err %v, %d → %d bytes", changed, err, len(data), len(out))
		}
	}
}

// A wholly white sea tile next to the island: cleared outside the buffer,
// kept inside it.
func TestClipOrthoWhiteSea1123(t *testing.T) {
	c := testIslandClip(t, SeaBufferM)
	k := seaTileAt(12, 11, 56)
	out, changed, err := c.ClipOrtho(whiteJPEG(t), k)
	if err != nil || !changed {
		t.Fatalf("changed %v err %v", changed, err)
	}
	img, err := pngDecode(out)
	if err != nil {
		t.Fatal(err)
	}
	land, _ := c.LandMask(k)
	for i, on := range land {
		a := color.NRGBAModel.Convert(img.At(i%TileSize, i/TileSize)).(color.NRGBA).A
		if on && a != 255 || !on && a != 0 {
			t.Fatalf("pixel %d: land+buffer %v, alpha %d", i, on, a)
		}
	}
}

func TestNewLandClipRejects1123(t *testing.T) {
	for _, tc := range []struct {
		name  string
		rings [][][2]float64
		buf   float64
	}{
		{"no rings", nil, 0},
		{"short ring", [][][2]float64{{{1, 1}, {2, 2}}}, 0},
		{"negative buffer", [][][2]float64{island(11, 56, 0.01)}, -1},
		{"NaN buffer", [][][2]float64{island(11, 56, 0.01)}, math.NaN()},
		{"NaN point", [][][2]float64{{{math.NaN(), 56}, {11, 56}, {11, 57}}}, 0},
	} {
		if _, err := NewLandClip(tc.rings, tc.buf); err == nil {
			t.Errorf("%s: accepted", tc.name)
		}
	}
}

func pngDecode(data []byte) (image.Image, error) { return png.Decode(bytes.NewReader(data)) }
