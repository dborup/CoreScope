package nodecard

import (
	"bytes"
	"image"
	"image/color"
	"image/draw"
	"image/jpeg"
	"testing"
)

// #1146 M2 — the station photo on the node card (owner decision 1): a
// 360×360 panel right of the tiles, a 1:1 centre crop of the thumbnail
// (never scaled), a small one centred on Surface, at most six clauses in
// a two-column grid, and nothing else of the card moved.

// fxPhoto is a deterministic JPEG thumbnail of w×h, decoded as the server
// decodes it: a gradient with a distinct colour in each quadrant and a
// one-pixel white cross through the centre, so a crop that is off by a
// pixel, or a scale, shows.
func fxPhoto(_ testing.TB, w, h int, seed uint8) image.Image {
	src := image.NewRGBA(image.Rect(0, 0, w, h))
	for y := 0; y < h; y++ {
		for x := 0; x < w; x++ {
			c := color.RGBA{uint8(min(255, x*200/w+int(seed))), uint8(min(255, y*200/h+int(seed)/2)), uint8(min(255, 90+int(seed))), 255}
			switch {
			case x < w/2 && y < h/2:
				c.B = 40
			case x >= w/2 && y >= h/2:
				c.R = 230
			}
			if x == w/2 || y == h/2 {
				c = color.RGBA{255, 255, 255, 255}
			}
			src.SetRGBA(x, y, c)
		}
	}
	var b bytes.Buffer
	if err := jpeg.Encode(&b, src, &jpeg.Options{Quality: 75}); err != nil {
		panic(err)
	}
	img, err := jpeg.Decode(&b)
	if err != nil {
		panic(err)
	}
	return img
}

func withPhoto(in NodeCardInput, p image.Image) NodeCardInput {
	in.Photo = p
	return in
}

func renderRGBA(t testing.TB, in NodeCardInput, dark bool) (*image.RGBA, []textRun) {
	t.Helper()
	pal := DefaultPalette(dark)
	img, runs, err := render(in, Options{Palette: &pal, Site: "mesh.example"})
	if err != nil {
		t.Fatal(err)
	}
	return img, runs
}

// outsideDiff counts pixels outside r that differ between a and b.
func outsideDiff(a, b *image.RGBA, r image.Rectangle) int {
	n := 0
	for y := 0; y < Height; y++ {
		for x := 0; x < Width; x++ {
			if !(image.Point{x, y}).In(r) && a.RGBAAt(x, y) != b.RGBAAt(x, y) {
				n++
			}
		}
	}
	return n
}

// The panel is exactly the plan's geometry: right of the 768 px of tiles,
// between the header rule and the footer rule.
func TestPhoto1146_PanelGeometry(t *testing.T) {
	if photoPanel != image.Rect(816, 160, 1176, 520) {
		t.Fatalf("panel %v, want x 816–1176, y 160–520", photoPanel)
	}
	if photoPanel.Min.Y <= headerRule || photoPanel.Max.Y >= footerRule || photoPanel.Max.X > Width-safeMargin {
		t.Fatalf("panel %v crosses a rule or the safe margin", photoPanel)
	}
	if photoGridCols*tileW != 768 {
		t.Fatalf("tiles take %d px, want 768 (two of today's tiles)", photoGridCols*tileW)
	}
}

// A photo at least as large as the panel fills it with its own centre,
// pixel for pixel: a 1:1 crop, never a scale, also above 480 px.
func TestPhoto1146_CentreCropIsOneToOne(t *testing.T) {
	for _, sz := range []image.Point{{480, 360}, {360, 480}, {480, 480}, {360, 360}, {1000, 800}} {
		p := fxPhoto(t, sz.X, sz.Y, 0)
		img, _ := renderRGBA(t, withPhoto(fxRepeater(), p), true)
		inner := photoPanel.Inset(photoFrame)
		off := image.Pt((sz.X-photoPx)/2, (sz.Y-photoPx)/2)
		for y := inner.Min.Y; y < inner.Max.Y; y++ {
			for x := inner.Min.X; x < inner.Max.X; x++ {
				r, g, b, _ := p.At(x-photoPanel.Min.X+off.X, y-photoPanel.Min.Y+off.Y).RGBA()
				want := color.RGBA{uint8(r >> 8), uint8(g >> 8), uint8(b >> 8), 255}
				if got := img.RGBAAt(x, y); got != want {
					t.Fatalf("%v: pixel (%d,%d) = %v, want the photo's %v", sz, x, y, got, want)
				}
			}
		}
	}
}

// A thumbnail shorter than the panel on a side is centred on Surface on
// that side and centre-cropped on the other; the frame is Border.
func TestPhoto1146_SmallIsCentredOnSurface(t *testing.T) {
	for _, dark := range []bool{true, false} {
		pal := DefaultPalette(dark)
		surface := cardOpaque(pal.Surface)
		border := cardOpaque(pal.Border)
		for _, sz := range []image.Point{{200, 150}, {270, 480}, {480, 300}} {
			img, _ := renderRGBA(t, withPhoto(fxRepeater(), fxPhoto(t, sz.X, sz.Y, 0)), dark)
			dw, dh := min(sz.X, photoPx), min(sz.Y, photoPx)
			drawn := image.Rect(0, 0, dw, dh).Add(photoPanel.Min).Add(image.Pt((photoPx-dw)/2, (photoPx-dh)/2))
			inner := photoPanel.Inset(photoFrame)
			for y := inner.Min.Y; y < inner.Max.Y; y++ {
				for x := inner.Min.X; x < inner.Max.X; x++ {
					if !(image.Point{x, y}).In(drawn) && img.RGBAAt(x, y) != surface {
						t.Fatalf("dark=%v %v: letterbox pixel (%d,%d) = %v, want Surface %v", dark, sz, x, y, img.RGBAAt(x, y), surface)
					}
				}
			}
			for _, pt := range []image.Point{photoPanel.Min, {photoPanel.Max.X - 1, photoPanel.Max.Y - 1}, {photoPanel.Min.X + photoPx/2, photoPanel.Min.Y}} {
				if got := img.RGBAAt(pt.X, pt.Y); got != border {
					t.Fatalf("dark=%v %v: frame pixel %v = %v, want Border %v", dark, sz, pt, got, border)
				}
			}
		}
	}
}

func cardOpaque(c color.NRGBA) color.RGBA { return color.RGBA{c.R, c.G, c.B, 255} }

// Whatever the photo's size, the panel never draws outside its rectangle:
// two cards with different photos differ only inside it.
func TestPhoto1146_PanelConfined(t *testing.T) {
	base, _ := renderRGBA(t, withPhoto(fxRepeaterFull(), fxPhoto(t, 480, 360, 0)), true)
	for _, sz := range []image.Point{{1, 1}, {359, 361}, {361, 359}, {480, 480}, {1600, 1200}, {17, 900}} {
		img, _ := renderRGBA(t, withPhoto(fxRepeaterFull(), fxPhoto(t, sz.X, sz.Y, 25)), true)
		if n := outsideDiff(base, img, photoPanel); n != 0 {
			t.Errorf("%v: %d pixels outside the panel changed", sz, n)
		}
	}
}

// A photo card draws at most six clauses, in the #857 priority order, in
// two columns of today's tile width; Clauses (og:description, alt text,
// v) still lists every clause.
func TestPhoto1146_SixClausesInTwoColumns(t *testing.T) {
	in := fxRepeaterFull()
	all := Clauses(in)
	if len(all) <= maxPhotoTiles {
		t.Fatalf("fixture has %d clauses; the clip needs more than %d", len(all), maxPhotoTiles)
	}
	_, runs := renderRGBA(t, withPhoto(in, fxPhoto(t, 480, 360, 0)), true)
	var labels []string
	for _, r := range runs {
		if r.Role == "label" {
			labels = append(labels, r.Text)
		}
		if (r.Role == "label" || r.Role == "value" || r.Role == "detail") && r.X+r.W > safeMargin+photoGridCols*tileW {
			t.Errorf("%s %q ends at x=%d, inside the photo column", r.Role, r.Text, r.X+r.W)
		}
	}
	if len(labels) != maxPhotoTiles {
		t.Fatalf("drew %d clauses %v, want %d", len(labels), labels, maxPhotoTiles)
	}
	for i, l := range labels {
		if l != all[i].Label {
			t.Errorf("clause %d is %q, want %q (priority order)", i, l, all[i].Label)
		}
	}
	if got := len(Clauses(withPhoto(in, fxPhoto(t, 480, 360, 0)))); got != len(all) {
		t.Errorf("Clauses with a photo: %d, want every one of %d", got, len(all))
	}
}

// Up to four clauses use the wide 2×2 grid; more use the dense row height.
func TestPhoto1146_GridForPhoto(t *testing.T) {
	for n, want := range map[int]grid{1: photoWideGrid, 4: photoWideGrid, 5: photoDenseGrid, 6: photoDenseGrid, 12: photoDenseGrid} {
		if got := gridForPhoto(n); got != want {
			t.Errorf("%d clauses: %+v, want %+v", n, got, want)
		}
	}
	if photoWideGrid.labelSize != labelSize || photoDenseGrid.valueSize != valueSize || photoDenseGrid.rowH != denseRowH {
		t.Error("photo grids must keep today's tile text sizes, the dense one at the dense row height")
	}
}

// Without a photo nothing changes: the header and footer of a photo card
// are the photo-less card's, pixel for pixel (the goldens pin the rest).
func TestPhoto1146_HeaderAndFooterUnchanged(t *testing.T) {
	plain, _ := renderRGBA(t, fxRepeater(), true)
	photo, _ := renderRGBA(t, withPhoto(fxRepeater(), fxPhoto(t, 480, 360, 0)), true)
	for _, band := range []image.Rectangle{image.Rect(0, 0, Width, headerRule+1), image.Rect(0, footerRule-1, Width, Height)} {
		a, b := plain.SubImage(band).(*image.RGBA), photo.SubImage(band).(*image.RGBA)
		for y := band.Min.Y; y < band.Max.Y; y++ {
			for x := band.Min.X; x < band.Max.X; x++ {
				if a.RGBAAt(x, y) != b.RGBAAt(x, y) {
					t.Fatalf("pixel (%d,%d) in %v differs with a photo", x, y, band)
				}
			}
		}
	}
}

// The largest card Render can make is under MaxCardBytes, the server's
// cache budget per card: the densest node, the longest name and a photo
// panel of pure noise, which no PNG filter can compress.
func TestPhoto1146_WorstCaseSize(t *testing.T) {
	noise := image.NewRGBA(image.Rect(0, 0, PhotoMaxPx, PhotoMaxPx))
	x := uint32(2463534242)
	for i := range noise.Pix {
		x ^= x << 13
		x ^= x >> 17
		x ^= x << 5
		noise.Pix[i] = uint8(x)
		if i%4 == 3 {
			noise.Pix[i] = 255
		}
	}
	in := fxRepeaterFull()
	in.Name = "DK_7800_Kjeldbjerg_Hilltop_North_Relay_Backbone_Node_Extended_Name"
	in.Area = "Midtjylland Nord Vest Syd Øst Region Kommune"
	in.Photo = noise
	largest := 0
	for _, dark := range []bool{true, false} {
		pal := DefaultPalette(dark)
		out, err := Render(in, Options{Palette: &pal, Site: "mesh.example"})
		if err != nil {
			t.Fatal(err)
		}
		largest = max(largest, len(out))
	}
	if largest > MaxCardBytes {
		t.Fatalf("worst-case photo card %d bytes, MaxCardBytes %d", largest, MaxCardBytes)
	}
	t.Logf("worst-case photo card %d bytes (MaxCardBytes %d)", largest, MaxCardBytes)
}

// FuzzPhotoPanel: any photo size stays inside the panel.
func FuzzPhotoPanel(f *testing.F) {
	for _, s := range [][2]uint16{{1, 1}, {480, 360}, {200, 900}, {361, 2}} {
		f.Add(s[0], s[1])
	}
	pal := DefaultPalette(true)
	base, _, err := render(withPhoto(fxRepeater(), image.NewUniform(color.RGBA{1, 2, 3, 255})), Options{Palette: &pal})
	if err != nil {
		f.Fatal(err)
	}
	f.Fuzz(func(t *testing.T, w, h uint16) {
		w, h = w%2000+1, h%2000+1
		p := image.NewRGBA(image.Rect(7, 11, 7+int(w), 11+int(h))) // a non-zero origin too
		draw.Draw(p, p.Rect, image.NewUniform(color.RGBA{200, 10, 90, 255}), image.Point{}, draw.Src)
		img, _, err := render(withPhoto(fxRepeater(), p), Options{Palette: &pal})
		if err != nil {
			t.Fatal(err)
		}
		if n := outsideDiff(base, img, photoPanel); n != 0 {
			t.Fatalf("%dx%d: %d pixels outside the panel changed", w, h, n)
		}
	})
}
