package dhm

import (
	"bytes"
	"image/png"
	"math"
	"os"
	"path/filepath"
	"testing"
)

// #1124 M2 — the browser's pixel-parity fixtures. The Go encoder renders
// one synthetic grid both ways, as the coloured elevation tile and as the
// raw-heights tile; test-issue-1124-elevation-raw.js (Node) and
// test-issue-1124-elevation-raw-e2e.js (Chromium) decode the raw one,
// colour it with public/elevation-raw-layer.js and compare every pixel
// with the coloured one. The grid has sea (0 m), nodata, land below sea
// level, every fraction of a metre between whole metres, and ground above
// the ramp's top.
//
// The files are checked in. This test fails when either no longer decodes
// to what the encoder renders now; UPDATE_1124_FIXTURES=1 rewrites them.

var (
	fixture1124Raw  = filepath.Join("..", "..", "test-fixtures", "dhm-elevation-raw-1124.png")
	fixture1124Ramp = filepath.Join("..", "..", "test-fixtures", "dhm-elevation-1124.png")
)

func fixture1124Grid(col, row int) float32 {
	switch {
	case col < 8:
		return 0 // sea
	case (col*7+row*3)%41 == 0:
		return -9999 // nodata
	case row < 16:
		return -6 + float32(col)/24 // Lammefjord: -5.7 .. -0.7 m
	}
	// 0.3 .. ~215 m, through every fraction: the rows step by 0.05 m.
	return float32(col)*1.6 + float32(row)*0.05 + 0.3
}

func fixture1124Tiles(t *testing.T) (raw, ramp []byte) {
	t.Helper()
	r, ok := ElevationRaster(elevTileZ13)
	if !ok {
		t.Fatal("no raster")
	}
	g := elevGrid(r, r.Width, r.Height, fixture1124Grid)
	g.NoData, g.HasNoData = -9999, true
	raw, err := RenderElevationRawTile(&g, elevTileZ13)
	if err != nil {
		t.Fatal(err)
	}
	ramp, err = RenderElevationTile(&g, elevTileZ13)
	if err != nil {
		t.Fatal(err)
	}
	return raw, ramp
}

func TestElevationRaw1124_BrowserFixtures(t *testing.T) {
	raw, ramp := fixture1124Tiles(t)
	if os.Getenv("UPDATE_1124_FIXTURES") == "1" {
		for p, b := range map[string][]byte{fixture1124Raw: raw, fixture1124Ramp: ramp} {
			if err := os.WriteFile(p, b, 0o644); err != nil {
				t.Fatal(err)
			}
		}
	}
	for _, c := range []struct {
		path string
		want []byte
	}{{fixture1124Raw, raw}, {fixture1124Ramp, ramp}} {
		got, err := os.ReadFile(c.path)
		if err != nil {
			t.Fatalf("%v (UPDATE_1124_FIXTURES=1 writes it)", err)
		}
		a, err1 := png.Decode(bytes.NewReader(got))
		b, err2 := png.Decode(bytes.NewReader(c.want))
		if err1 != nil || err2 != nil {
			t.Fatalf("%s: %v %v", c.path, err1, err2)
		}
		if pixelHash(a) != pixelHash(b) {
			t.Errorf("%s is not what the encoder renders now (UPDATE_1124_FIXTURES=1 rewrites it)", c.path)
		}
	}
	// The fixture covers what it claims: sea and nodata transparent, land
	// below 0 m, heights above the ramp's top, both ends of a metre.
	img := decodeRawTile(t, raw)
	var none, below, above int
	fracs := map[int]bool{}
	for y := 0; y < TileSize; y++ {
		for x := 0; x < TileSize; x++ {
			dm, ok := rawAt(img, x, y)
			switch {
			case !ok:
				none++
			case dm < 0:
				below++
			case dm > 10*ElevationRampMaxM+5:
				above++
			}
			if ok {
				fracs[int(math.Abs(float64(dm%10)))] = true
			}
		}
	}
	if none < 1000 || below < 1000 || above < 1000 || len(fracs) != 10 {
		t.Errorf("fixture covers %d none, %d below 0 m, %d above the top, fractions %v", none, below, above, fracs)
	}
}
