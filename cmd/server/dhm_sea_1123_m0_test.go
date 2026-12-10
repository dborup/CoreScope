package main

// #1123 M0 — the pixel measurement. Measurement only: it runs when
// CORESCOPE_1123_M0_DIR names a directory of tiles named
// <layer>-<site>-<z>-<x>-<y>.<jpg|png>, as fetched through a deployment's
// public tile proxy, and prints the numbers; without it the test skips.
// testdata/dhm-1123 holds a few of those tiles as fixtures.

import (
	"bytes"
	"fmt"
	"image"
	"image/color"
	"image/jpeg"
	"image/png"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"testing"

	"github.com/meshcore-analyzer/dhm"
)

// m0Buffers are the buffers whose land masks the measurement compares.
var m0Buffers = []float64{0, 50, 100, 150, 250, 500, 1000}

func TestM0PixelMeasure1123(t *testing.T) {
	dir := os.Getenv("CORESCOPE_1123_M0_DIR")
	if dir == "" {
		t.Skip("set CORESCOPE_1123_M0_DIR to measure")
	}
	clips := make([]*dhm.LandClip, len(m0Buffers))
	for i, b := range m0Buffers {
		c, err := loadDagiLand(dagiAssets, "dagi", b)
		if err != nil {
			t.Fatal(err)
		}
		clips[i] = c
	}
	files, _ := filepath.Glob(filepath.Join(dir, "*-*-*-*-*.*"))
	sort.Strings(files)
	for _, f := range files {
		base := filepath.Base(f)
		parts := strings.Split(strings.TrimSuffix(base, filepath.Ext(base)), "-")
		z, _ := strconv.Atoi(parts[2])
		x, _ := strconv.Atoi(parts[3])
		y, _ := strconv.Atoi(parts[4])
		k := dhm.TileKey{Z: z, X: x, Y: y}
		raw, err := os.ReadFile(f)
		if err != nil {
			t.Fatal(err)
		}
		var img image.Image
		if strings.HasSuffix(base, ".jpg") {
			img, err = jpeg.Decode(bytes.NewReader(raw))
		} else {
			img, err = png.Decode(bytes.NewReader(raw))
		}
		if err != nil {
			t.Fatalf("%s: %v", base, err)
		}
		masks := make([][]bool, len(clips))
		for i, c := range clips {
			masks[i], _ = c.LandMask(k)
		}
		layer := parts[0]
		px := func(i int) color.NRGBA {
			return color.NRGBAModel.Convert(img.At(i%256, i/256)).(color.NRGBA)
		}
		// painted: what the layer draws that is not the artefact.
		var painted func(i int) bool
		var line string
		switch layer {
		case "ortho":
			// The white range: the smallest channel of every pixel more
			// than 1000 m from land, binned.
			var bins [5]int
			for i := 0; i < 65536; i++ {
				if masks[len(masks)-1][i] {
					continue
				}
				p := px(i)
				m := int(minRGB(p))
				switch {
				case m < 200:
					bins[0]++
				case m < 235:
					bins[1]++
				case m < 245:
					bins[2]++
				case m < 253:
					bins[3]++
				default:
					bins[4]++
				}
			}
			// White pixels the buffer keeps: outside land, inside land+b.
			var kept []string
			for bi := 1; bi < len(masks); bi++ {
				n := 0
				for i := 0; i < 65536; i++ {
					if masks[bi][i] && !masks[0][i] && minRGB(px(i)) >= dhm.OrthoWhiteMin {
						n++
					}
				}
				kept = append(kept, fmt.Sprintf("%g:%d", m0Buffers[bi], n))
			}
			line = "white kept by buffer " + strings.Join(kept, " ") + "; " + fmt.Sprintf("far-sea min-channel bins <200:%d 200-234:%d 235-244:%d 245-252:%d >=253:%d", bins[0], bins[1], bins[2], bins[3], bins[4])
			painted = func(i int) bool { p := px(i); return minRGB(p) < dhm.OrthoWhiteMin }
		default:
			// The flat sea value: the most common opaque grey more than
			// 1000 m from land.
			hist := map[color.NRGBA]int{}
			for i := 0; i < 65536; i++ {
				if !masks[len(masks)-1][i] {
					if p := px(i); p.A > 0 {
						hist[p]++
					}
				}
			}
			var sea color.NRGBA
			best := 0
			for c, n := range hist {
				if n > best {
					sea, best = c, n
				}
			}
			line = fmt.Sprintf("far-sea opaque px %d, mode %v x%d", func() int {
				s := 0
				for _, n := range hist {
					s += n
				}
				return s
			}(), sea, best)
			painted = func(i int) bool {
				p := px(i)
				if p.A == 0 {
					return false
				}
				if layer == "elevation" {
					return true
				}
				d := func(a, b uint8) int {
					if a > b {
						return int(a - b)
					}
					return int(b - a)
				}
				// The flat sea is grey 180 at every zoom measured.
				return d(p.R, 180)+d(p.G, 180)+d(p.B, 180) > 6 && p.A == 255
			}
		}
		// Reach: painted pixels outside land plus each buffer.
		var reach []string
		for bi, m := range masks {
			n := 0
			for i := 0; i < 65536; i++ {
				if !m[i] && painted(i) {
					n++
				}
			}
			reach = append(reach, fmt.Sprintf("%g:%d", m0Buffers[bi], n))
		}
		landPx := 0
		for _, on := range masks[0] {
			if on {
				landPx++
			}
		}
		t.Logf("%-40s %-8s land %5d px | %s | painted outside land+buffer m: %s", base, clips[0].Classify(k), landPx, line, strings.Join(reach, " "))
	}
}

func minRGB(p color.NRGBA) uint8 {
	m := p.R
	if p.G < m {
		m = p.G
	}
	if p.B < m {
		m = p.B
	}
	return m
}
