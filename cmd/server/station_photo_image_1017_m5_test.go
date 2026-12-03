package main

import (
	"bytes"
	"compress/zlib"
	"encoding/binary"
	"hash/crc32"
	"image"
	"image/color"
	"image/jpeg"
	"image/png"
	"runtime"
	"runtime/metrics"
	"sync/atomic"
	"testing"
	"time"

	"github.com/meshcore-analyzer/channelregistry/antennaclaim"
)

// #1017 M5 — station photos, the image side: metadata is gone by
// construction, the orientation is applied, oversize and decompression
// bombs are refused at the header before any decode, and the 16 MP worst
// case stays within its time and memory budget.

const photoTestMaxPixels = 16_000_000

var (
	quadRed  = color.RGBA{220, 20, 20, 255}
	quadBlue = color.RGBA{20, 20, 220, 255}
)

// quadImage is w×h blue with a red top-left quadrant, so every orientation
// moves the red corner somewhere else.
func quadImage(w, h int) *image.RGBA {
	img := image.NewRGBA(image.Rect(0, 0, w, h))
	for y := 0; y < h; y++ {
		for x := 0; x < w; x++ {
			c := quadBlue
			if x < w/2 && y < h/2 {
				c = quadRed
			}
			img.SetRGBA(x, y, c)
		}
	}
	return img
}

func encodeTestJPEG(t testing.TB, img image.Image) []byte {
	t.Helper()
	var buf bytes.Buffer
	if err := jpeg.Encode(&buf, img, &jpeg.Options{Quality: 90}); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

// The metadata a phone writes: EXIF with a camera make, the orientation and
// a GPS IFD, an XMP packet and a comment, each with a marker the output
// must not contain.
const (
	exifMakeMarker = "SECRETCAM-MAKE"
	xmpMarker      = "SECRET-XMP-CREATOR"
	commentMarker  = "SECRET-COMMENT"
)

// exifSegment builds an APP1 Exif payload (little endian): IFD0 with Make,
// Orientation and a GPS IFD pointer; the GPS IFD with a latitude.
func exifSegment(orientation uint16) []byte {
	le := binary.LittleEndian
	var t bytes.Buffer
	t.WriteString("II*\x00")
	binary.Write(&t, le, uint32(8))
	// IFD0: 3 entries at 8; data after.
	const ifd0 = 8
	const n0 = 3
	makeOff := uint32(ifd0 + 2 + 12*n0 + 4)
	makeVal := exifMakeMarker + "\x00"
	gpsOff := makeOff + uint32(len(makeVal))
	binary.Write(&t, le, uint16(n0))
	entry := func(tag, typ uint16, count, value uint32) {
		binary.Write(&t, le, tag)
		binary.Write(&t, le, typ)
		binary.Write(&t, le, count)
		binary.Write(&t, le, value)
	}
	entry(0x010F, 2, uint32(len(makeVal)), makeOff) // Make
	entry(0x0112, 3, 1, uint32(orientation))        // Orientation
	entry(0x8825, 4, 1, gpsOff)                     // GPSInfo
	binary.Write(&t, le, uint32(0))                 // no next IFD
	t.WriteString(makeVal)
	// GPS IFD: LatitudeRef "N", Latitude 55/1 40/1 3036/100.
	latOff := gpsOff + 2 + 12*2 + 4
	binary.Write(&t, le, uint16(2))
	entry(0x0001, 2, 2, uint32('N'))
	entry(0x0002, 5, 3, latOff)
	binary.Write(&t, le, uint32(0))
	for _, r := range [][2]uint32{{55, 1}, {40, 1}, {3036, 100}} {
		binary.Write(&t, le, r[0])
		binary.Write(&t, le, r[1])
	}
	return append([]byte("Exif\x00\x00"), t.Bytes()...)
}

func jpegSegment(marker byte, payload []byte) []byte {
	out := []byte{0xFF, marker, 0, 0}
	binary.BigEndian.PutUint16(out[2:], uint16(len(payload)+2))
	return append(out, payload...)
}

// withMetadata splices EXIF, XMP and a comment in after SOI.
func withMetadata(j []byte, orientation uint16) []byte {
	xmp := append([]byte("http://ns.adobe.com/xap/1.0/\x00"),
		[]byte(`<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF><dc:creator>`+xmpMarker+`</dc:creator></rdf:RDF></x:xmpmeta>`)...)
	out := append([]byte{}, j[:2]...)
	out = append(out, jpegSegment(0xE1, exifSegment(orientation))...)
	out = append(out, jpegSegment(0xE1, xmp)...)
	out = append(out, jpegSegment(0xFE, []byte(commentMarker))...)
	return append(out, j[2:]...)
}

// jpegMarkers lists the markers of a JPEG up to its first scan.
func jpegMarkers(t *testing.T, b []byte) []byte {
	t.Helper()
	var out []byte
	for i := 2; i+4 <= len(b); {
		if b[i] != 0xFF {
			t.Fatalf("bad marker at %d", i)
		}
		m := b[i+1]
		out = append(out, m)
		if m == 0xDA {
			return out
		}
		i += 2 + int(binary.BigEndian.Uint16(b[i+2:]))
	}
	return out
}

func assertClean(t *testing.T, what string, b []byte) {
	t.Helper()
	for _, needle := range []string{"Exif", "http://ns.adobe.com", "xmpmeta", exifMakeMarker, xmpMarker, commentMarker, "SECRET", "eXIf", "tEXt"} {
		if bytes.Contains(b, []byte(needle)) {
			t.Errorf("%s still contains %q", what, needle)
		}
	}
	for _, m := range jpegMarkers(t, b) {
		// Only tables, the frame and the scan: no APPn, no COM.
		if m != 0xDB && m != 0xC0 && m != 0xC4 && m != 0xDA {
			t.Errorf("%s has marker FF%02X", what, m)
		}
	}
}

func process(t *testing.T, b []byte) photoOutput {
	t.Helper()
	format := sniffPhoto(b)
	p, err := probePhoto(b, format, photoTestMaxPixels)
	if err != nil {
		t.Fatalf("probe: %v", err)
	}
	out, err := reencodePhoto(b, p)
	if err != nil {
		t.Fatalf("reencode: %v", err)
	}
	return out
}

func decodeOut(t *testing.T, b []byte) image.Image {
	t.Helper()
	img, err := jpeg.Decode(bytes.NewReader(b))
	if err != nil {
		t.Fatal(err)
	}
	return img
}

func isRed(c color.Color) bool {
	r, g, b, _ := c.RGBA()
	return r>>8 > 150 && g>>8 < 90 && b>>8 < 90
}

func isBlue(c color.Color) bool {
	r, g, b, _ := c.RGBA()
	return b>>8 > 150 && r>>8 < 90 && g>>8 < 90
}

// EXIF (camera make, GPS IFD), XMP and a comment go in; none comes out, and
// orientation 6 comes out upright: a 200×100 image with its red corner top
// left becomes 100×200 with the red corner top right.
func TestStationPhoto1017M5_StripsMetadataAndAppliesOrientation(t *testing.T) {
	in := withMetadata(encodeTestJPEG(t, quadImage(200, 100)), 6)
	p, err := probePhoto(in, photoFormatJPEG, photoTestMaxPixels)
	if err != nil || p.orientation != 6 {
		t.Fatalf("probe: %+v %v, want orientation 6", p, err)
	}
	out := process(t, in)
	assertClean(t, "full", out.full)
	assertClean(t, "thumb", out.thumb)
	if out.width != 100 || out.height != 200 {
		t.Fatalf("full is %dx%d, want 100x200 (turned)", out.width, out.height)
	}
	img := decodeOut(t, out.full)
	if b := img.Bounds(); b.Dx() != 100 || b.Dy() != 200 {
		t.Fatalf("decoded %v", b)
	}
	if !isRed(img.At(75, 40)) || !isBlue(img.At(25, 40)) || !isBlue(img.At(75, 160)) {
		t.Fatalf("not upright: (75,40)=%v (25,40)=%v (75,160)=%v", img.At(75, 40), img.At(25, 40), img.At(75, 160))
	}
	if len(out.full)+len(out.thumb) > antennaclaim.MaxPhotoStoredBytes {
		t.Fatalf("output %d bytes", len(out.full)+len(out.thumb))
	}
}

// Every orientation maps the red corner where EXIF says it belongs.
func TestStationPhoto1017M5_OrientAllEight(t *testing.T) {
	src := quadImage(4, 2) // red at (0,0),(1,0)
	// Where the source's top-left pixel (0,0) lands, and the output size.
	want := map[int]struct{ x, y, w, h int }{
		1: {0, 0, 4, 2}, 2: {3, 0, 4, 2}, 3: {3, 1, 4, 2}, 4: {0, 1, 4, 2},
		5: {0, 0, 2, 4}, 6: {1, 0, 2, 4}, 7: {1, 3, 2, 4}, 8: {0, 3, 2, 4},
	}
	for o, w := range want {
		got := orient(src, o)
		if got.Rect.Dx() != w.w || got.Rect.Dy() != w.h {
			t.Errorf("orientation %d: %v, want %dx%d", o, got.Rect, w.w, w.h)
			continue
		}
		if got.RGBAAt(w.x, w.y) != quadRed {
			t.Errorf("orientation %d: (%d,%d) = %v, want red", o, w.x, w.y, got.RGBAAt(w.x, w.y))
		}
		red := 0
		for i := 0; i < len(got.Pix); i += 4 {
			if got.Pix[i] == quadRed.R {
				red++
			}
		}
		if red != 2 {
			t.Errorf("orientation %d: %d red pixels, want 2", o, red)
		}
	}
}

func TestStationPhoto1017M5_ExifOrientationParse(t *testing.T) {
	for o := uint16(1); o <= 8; o++ {
		if got := exifOrientation(exifSegment(o)); got != int(o) {
			t.Errorf("orientation %d read as %d", o, got)
		}
	}
	seg := exifSegment(6)
	big := append([]byte{}, seg...)
	copy(big[6:], "MM\x00*") // wrong byte order for the data: no valid tag
	for name, b := range map[string][]byte{
		"empty":         nil,
		"not exif":      []byte("XMP\x00\x00\x00 something long enough"),
		"truncated":     seg[:20],
		"bad order":     big,
		"value 9":       exifSegment(9),
		"offset beyond": append([]byte("Exif\x00\x00II*\x00"), 0xFF, 0xFF, 0, 0),
	} {
		if got := exifOrientation(b); got != 0 {
			t.Errorf("%s: %d, want 0", name, got)
		}
	}
}

// pngChunk builds one PNG chunk with its CRC.
func pngChunk(typ string, data []byte) []byte {
	out := make([]byte, 8, 12+len(data))
	binary.BigEndian.PutUint32(out, uint32(len(data)))
	copy(out[4:], typ)
	out = append(out, data...)
	crc := crc32.ChecksumIEEE(append([]byte(typ), data...))
	return binary.BigEndian.AppendUint32(out, crc)
}

// A PNG with tEXt and eXIf chunks comes out as a clean JPEG.
func TestStationPhoto1017M5_PNGChunksStripped(t *testing.T) {
	var buf bytes.Buffer
	if err := png.Encode(&buf, quadImage(120, 80)); err != nil {
		t.Fatal(err)
	}
	b := buf.Bytes()
	// After the signature and IHDR (8 + 25 bytes).
	in := append([]byte{}, b[:33]...)
	in = append(in, pngChunk("tEXt", []byte("Comment\x00"+commentMarker))...)
	in = append(in, pngChunk("eXIf", exifSegment(6)[6:])...)
	in = append(in, b[33:]...)
	out := process(t, in)
	assertClean(t, "full", out.full)
	if out.width != 120 || out.height != 80 {
		t.Fatalf("PNG output %dx%d: an eXIf orientation must not be applied", out.width, out.height)
	}
	if !isRed(decodeOut(t, out.full).At(20, 20)) {
		t.Fatal("PNG content lost")
	}
}

// Transparent PNG pixels are composed onto white, not black.
func TestStationPhoto1017M5_TransparentPNGOnWhite(t *testing.T) {
	img := image.NewNRGBA(image.Rect(0, 0, 40, 40))
	var buf bytes.Buffer
	png.Encode(&buf, img)
	c := decodeOut(t, process(t, buf.Bytes()).full).At(20, 20)
	if r, g, b, _ := c.RGBA(); r>>8 < 240 || g>>8 < 240 || b>>8 < 240 {
		t.Fatalf("transparent pixel came out %v, want white", c)
	}
}

// Downscaling: the long edge becomes 1600 (full) and 480 (thumb), the
// aspect is kept, nothing is scaled up, and the area average keeps colours.
func TestStationPhoto1017M5_ScaleDown(t *testing.T) {
	out := process(t, encodeTestJPEG(t, quadImage(3200, 1800)))
	if out.width != 1600 || out.height != 900 || out.thumbWidth != 480 || out.thumbH != 270 {
		t.Fatalf("sizes %dx%d / %dx%d", out.width, out.height, out.thumbWidth, out.thumbH)
	}
	img := decodeOut(t, out.full)
	if !isRed(img.At(400, 200)) || !isBlue(img.At(1200, 700)) {
		t.Fatalf("colours: %v %v", img.At(400, 200), img.At(1200, 700))
	}
	small := process(t, encodeTestJPEG(t, quadImage(300, 200)))
	if small.width != 300 || small.height != 200 || small.thumbWidth != 300 {
		t.Fatalf("small image scaled: %dx%d thumb %d", small.width, small.height, small.thumbWidth)
	}
	// A 2:1 average: two columns of 0 and 200 make 100.
	src := image.NewRGBA(image.Rect(0, 0, 4, 2))
	for y := 0; y < 2; y++ {
		for x := 0; x < 4; x++ {
			v := uint8(0)
			if x%2 == 1 {
				v = 200
			}
			src.SetRGBA(x, y, color.RGBA{v, v, v, 255})
		}
	}
	got := scaleDown(src, 2)
	if got.Rect.Dx() != 2 || got.Rect.Dy() != 1 || got.Pix[0] != 100 || got.Pix[4] != 100 || got.Pix[3] != 255 {
		t.Fatalf("2:1 average: %v %v", got.Rect, got.Pix)
	}
}

// ── Refused at the header, before any decode ──────────────────────────────

// jpegHeaderOnly is a JPEG that claims w×h: SOI, a frame header, an empty
// scan header and EOI. Decoding it would allocate the full frame.
func jpegHeaderOnly(w, h int, sof byte, sampling byte) []byte {
	out := []byte{0xFF, 0xD8}
	frame := []byte{8, byte(h >> 8), byte(h), byte(w >> 8), byte(w), 3,
		1, sampling, 0, 2, 0x11, 1, 3, 0x11, 1}
	out = append(out, jpegSegment(sof, frame)...)
	out = append(out, jpegSegment(0xDA, []byte{3, 1, 0, 2, 0x11, 3, 0x11, 0, 63, 0})...)
	return append(out, 0xFF, 0xD9)
}

// pngHeader is a PNG that claims w×h at depth and colour type, with a tiny
// zlib stream of zeros: a decompression bomb would inflate it to the frame.
func pngHeader(w, h uint32, depth, ctype, interlace byte) []byte {
	out := []byte("\x89PNG\r\n\x1a\n")
	ihdr := make([]byte, 13)
	binary.BigEndian.PutUint32(ihdr, w)
	binary.BigEndian.PutUint32(ihdr[4:], h)
	ihdr[8], ihdr[9], ihdr[12] = depth, ctype, interlace
	out = append(out, pngChunk("IHDR", ihdr)...)
	var z bytes.Buffer
	zw := zlib.NewWriter(&z)
	zw.Write(make([]byte, 1<<16))
	zw.Close()
	out = append(out, pngChunk("IDAT", z.Bytes())...)
	return append(out, pngChunk("IEND", nil)...)
}

// countDecodes swaps decodePhoto for one that counts, for the test's life.
func countDecodes(t *testing.T) *atomic.Int32 {
	t.Helper()
	var n atomic.Int32
	orig := decodePhoto
	decodePhoto = func(b []byte, f string) (image.Image, error) {
		n.Add(1)
		return orig(b, f)
	}
	t.Cleanup(func() { decodePhoto = orig })
	return &n
}

func TestStationPhoto1017M5_BombsRefusedBeforeDecode(t *testing.T) {
	decodes := countDecodes(t)
	for name, tc := range map[string]struct {
		b    []byte
		want error
	}{
		"30000x30000 header-only JPEG":             {jpegHeaderOnly(30000, 30000, 0xC0, 0x22), errPhotoTooLarge},
		"8193 px a side JPEG (under 16 MP)":        {jpegHeaderOnly(8193, 1000, 0xC0, 0x22), errPhotoTooLarge},
		"4001x4000 JPEG (just over 16 MP)":         {jpegHeaderOnly(4001, 4000, 0xC0, 0x22), errPhotoTooLarge},
		"progressive 4:4:4 4000x4000 (coeffs)":     {jpegHeaderOnly(4000, 4000, 0xC2, 0x11), errPhotoJPEGHeavy},
		"R,G,B-coded 4000x4000 (RGBA, #1100 F1)":   {withComponentIDs(t, jpegHeaderOnly(4000, 4000, 0xC0, 0x22), rgbIDs), errPhotoJPEGHeavy},
		"Adobe transform 0 4000x4000 (#1100 F1)":   {afterSOI(jpegHeaderOnly(4000, 4000, 0xC0, 0x22), adobeAPP14(0)), errPhotoJPEGHeavy},
		"lossless JPEG":                            {jpegHeaderOnly(100, 100, 0xC3, 0x11), errPhotoFormat},
		"30000x30000 PNG bomb":                     {pngHeader(30000, 30000, 8, 6, 0), errPhotoTooLarge},
		"16-bit RGBA PNG 4000x4000 (128 MB)":       {pngHeader(4000, 4000, 16, 6, 0), errPhotoTooLarge},
		"interlaced RGBA PNG 4000x4000 (2 passes)": {pngHeader(4000, 4000, 8, 6, 1), errPhotoTooLarge},
		"huge PNG width":                           {pngHeader(0xFFFFFFFF, 1, 8, 6, 0), errPhotoTooLarge},
		"zero-size PNG":                            {pngHeader(0, 10, 8, 6, 0), errPhotoUnread},
		"truncated JPEG":                           {[]byte{0xFF, 0xD8, 0xFF, 0xC0, 0x00}, errPhotoUnread},
		"JPEG without a frame":                     {append([]byte{0xFF, 0xD8}, jpegSegment(0xDA, []byte{0})...), errPhotoUnread},
	} {
		_, err := probePhoto(tc.b, sniffPhoto(tc.b), photoTestMaxPixels)
		if err != tc.want {
			t.Errorf("%s: %v, want %v", name, err, tc.want)
		}
	}
	if n := decodes.Load(); n != 0 {
		t.Fatalf("%d decodes ran", n)
	}
	// Inside every bound: accepted at the header.
	for name, b := range map[string][]byte{
		"4000x4000 baseline 4:2:0": jpegHeaderOnly(4000, 4000, 0xC0, 0x22),
		"JFIF, R,G,B ids 4000²":    afterSOI(withComponentIDs(t, jpegHeaderOnly(4000, 4000, 0xC0, 0x22), rgbIDs), jfifAPP0),
		"8192x1953 baseline":       jpegHeaderOnly(8192, 1953, 0xC0, 0x22),
		"16-bit RGBA PNG 2000²":    pngHeader(2000, 2000, 16, 6, 0),
		"RGBA PNG 4000x4000":       pngHeader(4000, 4000, 8, 6, 0),
	} {
		if p, err := probePhoto(b, sniffPhoto(b), photoTestMaxPixels); err != nil && err != errPhotoUnread {
			t.Errorf("%s refused: %v (%+v)", name, err, p)
		}
	}
}

// The operator's lower megapixel cap is the one applied.
func TestStationPhoto1017M5_ConfiguredPixelCap(t *testing.T) {
	b := encodeTestJPEG(t, quadImage(2100, 1000)) // 2.1 MP
	if _, err := probePhoto(b, photoFormatJPEG, 2_000_000); err != errPhotoTooLarge {
		t.Fatalf("2.1 MP under a 2 MP cap: %v", err)
	}
	if _, err := probePhoto(b, photoFormatJPEG, 3_000_000); err != nil {
		t.Fatalf("2.1 MP under a 3 MP cap: %v", err)
	}
}

func TestStationPhoto1017M5_Sniff(t *testing.T) {
	for name, tc := range map[string]struct {
		b    []byte
		want string
	}{
		"jpeg":  {[]byte{0xFF, 0xD8, 0xFF, 0xE0}, photoFormatJPEG},
		"png":   {[]byte("\x89PNG\r\n\x1a\nrest"), photoFormatPNG},
		"gif":   {[]byte("GIF89a......"), ""},
		"svg":   {[]byte(`<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>`), ""},
		"html":  {[]byte("<!doctype html><script>"), ""},
		"webp":  {[]byte("RIFF\x00\x00\x00\x00WEBPVP8 "), ""},
		"heic":  {[]byte("\x00\x00\x00\x18ftypheic"), ""},
		"empty": {nil, ""},
	} {
		if got := sniffPhoto(tc.b); got != tc.want {
			t.Errorf("%s: %q, want %q", name, got, tc.want)
		}
	}
}

// ── Perf: the 16 MP worst case ────────────────────────────────────────────

// noisy16MP is a 4000×4000 baseline JPEG with detail everywhere, just under
// the 8 MiB upload cap: the worst case for the decoder and the encoder that
// an upload can be.
func noisy16MP(tb testing.TB) []byte {
	tb.Helper()
	img := image.NewRGBA(image.Rect(0, 0, 4000, 4000))
	seed := uint32(1)
	for i := 0; i < len(img.Pix); i += 4 {
		seed = seed*1664525 + 1013904223
		img.Pix[i], img.Pix[i+1], img.Pix[i+2], img.Pix[i+3] = uint8(seed>>24), uint8(seed>>16), uint8(i>>14), 255
	}
	var buf bytes.Buffer
	if err := jpeg.Encode(&buf, img, &jpeg.Options{Quality: 60}); err != nil {
		tb.Fatal(err)
	}
	if buf.Len() > antennaclaim.DefaultPhotoMaxUploadMiB<<20 {
		tb.Fatalf("fixture is %d bytes, over the upload cap", buf.Len())
	}
	return buf.Bytes()
}

// peakHeap runs f and returns the highest live-heap growth seen above the
// starting heap, sampled every 200 µs from runtime/metrics (no stop the
// world), and how long f took.
func peakHeap(f func()) (peak uint64, took time.Duration) {
	runtime.GC()
	sample := []metrics.Sample{{Name: "/memory/classes/heap/objects:bytes"}}
	metrics.Read(sample)
	base := sample[0].Value.Uint64()
	var max atomic.Uint64
	done := make(chan struct{})
	stopped := make(chan struct{})
	go func() {
		defer close(stopped)
		s := []metrics.Sample{{Name: "/memory/classes/heap/objects:bytes"}}
		for {
			metrics.Read(s)
			if v := s[0].Value.Uint64(); v > max.Load() {
				max.Store(v)
			}
			select {
			case <-done:
				return
			case <-time.After(200 * time.Microsecond):
			}
		}
	}()
	start := time.Now()
	f()
	took = time.Since(start)
	close(done)
	<-stopped
	if m := max.Load(); m > base {
		peak = m - base
	}
	return peak, took
}

// The 16 MP worst case holds within its budget: the decoded 4:2:0 frame
// (24 MB) plus the 1600 px working images, so two slots stay far under
// 2 × the 64 MB decode budget. The benchmark reports the measured value.
func TestStationPhoto1017M5_16MPPeakHeap(t *testing.T) {
	if testing.Short() {
		t.Skip("16 MP fixture")
	}
	in := noisy16MP(t)
	var out photoOutput
	peak, took := peakHeap(func() { out = process(t, in) })
	t.Logf("16 MP: %d bytes in, %v, peak heap growth %.1f MB, output %d+%d bytes",
		len(in), took, float64(peak)/1e6, len(out.full), len(out.thumb))
	// The per-decode budget (64 MB) leaves room for GC timing, but not for
	// a second full-size copy of the frame: measured 39 MB, and 94 MB with
	// an RGBA conversion of the whole frame before scaling.
	if bound := uint64(photoDecodeBudget(photoTestMaxPixels)); peak > bound {
		t.Fatalf("peak heap growth %.1f MB above the %.1f MB decode budget", float64(peak)/1e6, float64(bound)/1e6)
	}
	if out.width != 1600 || out.height != 1600 || len(out.full)+len(out.thumb) > antennaclaim.MaxPhotoStoredBytes {
		t.Fatalf("output %dx%d %d bytes", out.width, out.height, len(out.full)+len(out.thumb))
	}
}

// BenchmarkStationPhoto16MP is the worst case at the pixel cap: probe,
// decode, downscale, orient and encode. It reports the peak heap growth.
func BenchmarkStationPhoto16MP(b *testing.B) {
	in := withMetadata(noisy16MP(b), 6)
	b.ReportAllocs()
	b.ResetTimer()
	var peakMax uint64
	for i := 0; i < b.N; i++ {
		peak, _ := peakHeap(func() {
			p, err := probePhoto(in, photoFormatJPEG, photoTestMaxPixels)
			if err != nil {
				b.Fatal(err)
			}
			if _, err := reencodePhoto(in, p); err != nil {
				b.Fatal(err)
			}
		})
		peakMax = max(peakMax, peak)
	}
	b.ReportMetric(float64(peakMax)/1e6, "peak-heap-MB")
}
