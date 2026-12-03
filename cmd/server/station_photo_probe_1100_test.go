package main

import (
	"bytes"
	"encoding/binary"
	"errors"
	"image"
	"image/jpeg"
	"strings"
	"testing"
)

// PR #1100 review — the probe's decode estimate must hold for every JPEG
// Go's decoder accepts.
//
// F1: image/jpeg returns a 3-component JPEG as a full *image.RGBA, built
// after the planes are decoded, when its isRGB rule holds: no JFIF APP0 in
// effect, and an Adobe APP14 with transform 0 or the component ids 'R','G',
// 'B'. The decoder reads APP0 and APP14 up to EOI, also after the scan.
//
// The header walk must also parse exactly what the decoder parses: the
// decoder skips "FF 00" as two bytes, so a walk that read a length there
// could see a decoy frame while the decoder reads a hidden one.

// jpegSOF is a frame segment: w×h, three components with ids 1, 2, 3, the
// first sampled at sampling and the others 1×1.
func jpegSOF(sof byte, w, h int, sampling byte) []byte {
	return jpegSegment(sof, []byte{8, byte(h >> 8), byte(h), byte(w >> 8), byte(w), 3,
		1, sampling, 0, 2, 0x11, 1, 3, 0x11, 1})
}

// withComponentIDs rewrites the component ids of b's frame and of the
// selectors of its first scan, so the decoder still finds every component.
func withComponentIDs(t testing.TB, b []byte, ids [3]byte) []byte {
	t.Helper()
	out := append([]byte{}, b...)
	sawFrame := false
	for i := 2; i+4 <= len(out); {
		m := out[i+1]
		seg := out[i+4 : i+2+int(binary.BigEndian.Uint16(out[i+2:]))]
		switch m {
		case 0xC0, 0xC1, 0xC2:
			for c := 0; c < 3; c++ {
				seg[6+3*c] = ids[c]
			}
			sawFrame = true
		case 0xDA:
			if !sawFrame || seg[0] != 3 {
				t.Fatal("no frame or not a 3-component scan")
			}
			for c := 0; c < 3; c++ {
				seg[1+2*c] = ids[c]
			}
			return out
		}
		i += 2 + len(seg) + 2
	}
	t.Fatal("no scan")
	return nil
}

// afterSOI and beforeEOI splice segments into b.
func afterSOI(b []byte, segs ...[]byte) []byte {
	out := append([]byte{}, b[:2]...)
	for _, s := range segs {
		out = append(out, s...)
	}
	return append(out, b[2:]...)
}

func beforeEOI(b []byte, segs ...[]byte) []byte {
	out := append([]byte{}, b[:len(b)-2]...)
	for _, s := range segs {
		out = append(out, s...)
	}
	return append(out, 0xFF, 0xD9)
}

var (
	jfifAPP0  = jpegSegment(0xE0, []byte("JFIF\x00\x01\x01\x00\x00\x01\x00\x01\x00\x00"))
	otherAPP0 = jpegSegment(0xE0, []byte("AVI1\x00\x00\x00\x00"))
	rgbIDs    = [3]byte{'R', 'G', 'B'}
)

// adobeAPP14 is an Adobe segment: version, two flag words, the transform.
func adobeAPP14(transform byte) []byte {
	return jpegSegment(0xEE, []byte{'A', 'd', 'o', 'b', 'e', 0, 100, 0, 0, 0, 0, transform})
}

// The probe counts the RGBA image exactly when Go's decoder builds one, and
// its estimate covers the decoder's measured peak heap.
func TestStationPhoto1100_ProbeCoversRGBConversion(t *testing.T) {
	if testing.Short() {
		t.Skip("4 MP fixtures")
	}
	const w, h = 2000, 2000
	base := encodeTestJPEG(t, quadImage(w, h)) // image/jpeg: 4:2:0, ids 1,2,3, no APP0
	rgb := withComponentIDs(t, base, rgbIDs)
	for name, tc := range map[string]struct {
		b       []byte
		wantRGB bool
	}{
		"YCbCr (ids 1,2,3)":                          {base, false},
		"ids R,G,B":                                  {rgb, true},
		"Adobe transform 0":                          {afterSOI(base, adobeAPP14(0)), true},
		"Adobe transform 0 after the scan":           {beforeEOI(base, adobeAPP14(0)), true},
		"Adobe transform 1":                          {afterSOI(base, adobeAPP14(1)), false},
		"JFIF, ids R,G,B":                            {afterSOI(rgb, jfifAPP0), false},
		"JFIF, Adobe transform 0":                    {afterSOI(base, jfifAPP0, adobeAPP14(0)), false},
		"JFIF, ids R,G,B, other APP0 after the scan": {beforeEOI(afterSOI(rgb, jfifAPP0), otherAPP0), true},
		"JFIF, then other APP0 in the header, R,G,B": {afterSOI(rgb, jfifAPP0, otherAPP0), true},
		"other APP0, then JFIF in the header, R,G,B": {afterSOI(rgb, otherAPP0, jfifAPP0), false},
	} {
		p, err := probePhoto(tc.b, photoFormatJPEG, photoTestMaxPixels)
		if err != nil {
			t.Fatalf("%s: probe: %v", name, err)
		}
		var img image.Image
		peak, _ := peakHeap(func() { img, err = decodePhoto(tc.b, photoFormatJPEG) })
		if err != nil {
			t.Fatalf("%s: decode: %v", name, err)
		}
		// The fixture does what its name says, in Go's own decoder.
		if _, isRGB := img.(*image.RGBA); isRGB != tc.wantRGB {
			t.Fatalf("%s: decoded as %T", name, img)
		}
		if counted := p.decodeBytes >= 4*w*h; counted != tc.wantRGB {
			t.Errorf("%s: estimate %d bytes, RGBA counted=%v, decoder builds RGBA=%v", name, p.decodeBytes, counted, tc.wantRGB)
		}
		// The decoder's own tables and buffers are well under 1 MB.
		if slack := int64(1 << 20); int64(peak) > p.decodeBytes+slack {
			t.Errorf("%s: decode peak heap %.1f MB above the estimate %.1f MB", name, float64(peak)/1e6, float64(p.decodeBytes)/1e6)
		}
		t.Logf("%s: estimate %.1f MB, decode peak %.1f MB", name, float64(p.decodeBytes)/1e6, float64(peak)/1e6)
	}
}

// The reviewer's case: the 16 MP fixture with ids R,G,B decoded to 88 MB
// against the 64 MB budget. It is now refused at the header, and so is the
// Adobe-transform-0 form of it, wherever the segment sits.
func TestStationPhoto1100_RGBJPEGRefusedBeforeDecode(t *testing.T) {
	if testing.Short() {
		t.Skip("16 MP fixture")
	}
	decodes := countDecodes(t)
	in := noisy16MP(t)
	for name, b := range map[string][]byte{
		"ids R,G,B":                        withComponentIDs(t, in, rgbIDs),
		"Adobe transform 0":                afterSOI(in, adobeAPP14(0)),
		"Adobe transform 0 after the scan": beforeEOI(in, adobeAPP14(0)),
	} {
		if _, err := probePhoto(b, photoFormatJPEG, photoTestMaxPixels); err != errPhotoJPEGHeavy {
			t.Errorf("%s: %v, want %v", name, err, errPhotoJPEGHeavy)
		}
	}
	if n := decodes.Load(); n != 0 {
		t.Fatalf("%d decodes ran", n)
	}
	// The same pixels in YCbCr, or with JFIF in effect, stay accepted.
	for name, b := range map[string][]byte{
		"YCbCr":           in,
		"JFIF, ids R,G,B": afterSOI(withComponentIDs(t, in, rgbIDs), jfifAPP0),
	} {
		if _, err := probePhoto(b, photoFormatJPEG, photoTestMaxPixels); err != nil {
			t.Errorf("%s refused: %v", name, err)
		}
	}
}

// A frame hidden from the header walk. The walk would read "FF 00" as a
// segment with a length, while the decoder skips two bytes and then reads
// a progressive 4:4:4 frame (240 MB at 16 MP). That frame's APP2 hides the
// baseline 4:2:0 decoy the walk would have measured (24 MB).
func TestStationPhoto1100_HeaderWalkMatchesDecoder(t *testing.T) {
	hidden := jpegSOF(0xC2, 4000, 4000, 0x11) // 19 bytes
	decoy := jpegSOF(0xC0, 4000, 4000, 0x22)  // 19 bytes
	b := []byte{0xFF, 0xD8}
	b = append(b, 0xFF, 0x00, 0, byte(len(hidden)+4+2)) // the walk skips the hidden frame and the APP2 header
	b = append(b, hidden...)
	b = append(b, 0xFF, 0xE2, 0, byte(2+len(decoy))) // the decoder skips the decoy
	b = append(b, decoy...)
	b = append(b, jpegSegment(0xDA, []byte{3, 1, 0, 2, 0x11, 3, 0x11, 0, 63, 0})...)
	b = append(b, 0xFF, 0xD9)
	// Go's decoder accepts the header at the decoy's size, so the
	// dimension cross-check alone would not catch it.
	if cfg, err := jpeg.DecodeConfig(bytes.NewReader(b)); err != nil || cfg.Width != 4000 || cfg.Height != 4000 {
		t.Fatalf("fixture: DecodeConfig %+v %v", cfg, err)
	}
	decodes := countDecodes(t)
	if _, err := probePhoto(b, photoFormatJPEG, photoTestMaxPixels); err != errPhotoUnread {
		t.Fatalf("hidden frame: %v, want %v", err, errPhotoUnread)
	}
	// Every other marker the walk does not take as the decoder does is
	// refused, too: TEM and a second SOI.
	for _, m := range []byte{0x01, 0xD8} {
		x := append([]byte{0xFF, 0xD8, 0xFF, m}, jpegHeaderOnly(100, 100, 0xC0, 0x22)[2:]...)
		if _, err := probePhoto(x, photoFormatJPEG, photoTestMaxPixels); err != errPhotoUnread {
			t.Errorf("marker FF%02X: %v", m, err)
		}
	}
	if n := decodes.Load(); n != 0 {
		t.Fatalf("%d decodes ran", n)
	}
}

// N3: a JPEG within the pixel and side caps that is too heavy to decode in
// its form (progressive above about 8.5 MP at 4:2:0, RGB-coded) is told to
// save it as a baseline JPEG, not that it has too many megapixels.
func TestStationPhoto1100_HeavyJPEGMessage(t *testing.T) {
	for name, tc := range map[string]struct {
		b    []byte
		want error
	}{
		"12 MP progressive 4:2:0":      {jpegHeaderOnly(4000, 3000, 0xC2, 0x22), errPhotoJPEGHeavy},
		"8 MP progressive 4:2:0":       {jpegHeaderOnly(4000, 2000, 0xC2, 0x22), nil},
		"16 MP baseline 4:2:0":         {jpegHeaderOnly(4000, 4000, 0xC0, 0x22), nil},
		"just over 16 MP, baseline":    {jpegHeaderOnly(4001, 4000, 0xC0, 0x22), errPhotoTooLarge},
		"just over 16 MP, progressive": {jpegHeaderOnly(4001, 4000, 0xC2, 0x22), errPhotoTooLarge},
		"8193 px a side, progressive":  {jpegHeaderOnly(8193, 100, 0xC2, 0x22), errPhotoTooLarge},
	} {
		if _, err := probePhoto(tc.b, photoFormatJPEG, photoTestMaxPixels); err != tc.want {
			t.Errorf("%s: %v, want %v", name, err, tc.want)
		}
	}
	if !strings.Contains(errPhotoJPEGHeavy.Error(), "baseline JPEG") {
		t.Fatalf("message: %q", errPhotoJPEGHeavy)
	}
	if s := photoErrorStatus(errPhotoJPEGHeavy); s != 413 {
		t.Fatalf("status %d", s)
	}
	if errors.Is(errPhotoJPEGHeavy, errPhotoUnread) {
		t.Fatal("heavy is not unreadable")
	}
}
