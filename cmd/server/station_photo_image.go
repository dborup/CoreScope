package main

// Station photos (#1017 M5) — the image side: probe an upload's header,
// refuse what is too large BEFORE any pixel is decoded, then decode,
// downscale, apply the EXIF orientation and re-encode as plain JPEGs.
//
// Stripping holds by construction: image/jpeg writes no metadata at all (no
// APP1 Exif or XMP, no GPS, no ICC, no comment), and the output is encoded
// from decoded pixels only. The orientation tag is the one value read from
// the metadata, by a bounded parse of the APP1 segment.
//
// Memory: probePhoto estimates what the decoder will allocate from the
// header (dimensions, components, subsampling, progressive coefficients,
// the RGBA image of an RGB-coded JPEG, PNG bit depth and interlacing) and
// refuses an upload above photoDecodeBudget, so a decompression bomb or a
// header-only 30000×30000 JPEG is refused at the header. Downscaling is an
// area average over one source row at a time: it holds a row and two output
// rows, never a second full-size copy.

import (
	"bytes"
	"encoding/binary"
	"errors"
	"image"
	"image/color"
	"image/draw"
	"image/jpeg"
	"image/png"
	"math"

	"github.com/meshcore-analyzer/channelregistry/antennaclaim"
)

// Upload formats.
const (
	photoFormatJPEG = "image/jpeg"
	photoFormatPNG  = "image/png"
)

// Photo refusals, answered verbatim.
var (
	errPhotoFormat   = errors.New("the photo must be a JPEG or PNG image, sent as image/jpeg or image/png")
	errPhotoTooLarge = errors.New("the photo is too large: at most the configured megapixels and 8192 px a side")
	// errPhotoJPEGHeavy: within the pixel caps, but the JPEG's form
	// (progressive, RGB-coded or CMYK) needs more memory to decode than
	// the budget.
	errPhotoJPEGHeavy = errors.New("the photo is too large to process in this JPEG form: save it as a baseline JPEG or smaller")
	errPhotoUnread    = errors.New("the photo could not be read")
	errPhotoDetailed  = errors.New("the photo could not be made small enough; try a smaller or less detailed photo")
)

// sniffPhoto returns the format of b from its magic bytes alone, or "".
func sniffPhoto(b []byte) string {
	switch {
	case len(b) >= 3 && b[0] == 0xFF && b[1] == 0xD8 && b[2] == 0xFF:
		return photoFormatJPEG
	case len(b) >= 8 && bytes.Equal(b[:8], []byte("\x89PNG\r\n\x1a\n")):
		return photoFormatPNG
	}
	return ""
}

// photoProbe is what the header says about an upload.
type photoProbe struct {
	format        string
	width, height int
	orientation   int   // EXIF 1–8; 1 when absent or unreadable
	decodeBytes   int64 // estimated decoder allocation
}

// probePhoto reads the header of an upload whose magic bytes said format
// and checks it against maxPixels, MaxPhotoSidePx and the decode budget
// (4 bytes per allowed pixel: an 8-bit RGBA image at the pixel cap). It
// never decodes pixel data.
func probePhoto(b []byte, format string, maxPixels int) (photoProbe, error) {
	p := photoProbe{format: format, orientation: 1}
	var err error
	switch format {
	case photoFormatJPEG:
		err = probeJPEG(b, &p)
	case photoFormatPNG:
		err = probePNG(b, &p)
	default:
		return p, errPhotoFormat
	}
	if err != nil {
		return p, err
	}
	if p.width < 1 || p.height < 1 {
		return p, errPhotoUnread
	}
	if p.width > antennaclaim.MaxPhotoSidePx || p.height > antennaclaim.MaxPhotoSidePx ||
		int64(p.width)*int64(p.height) > int64(maxPixels) {
		return p, errPhotoTooLarge
	}
	if p.decodeBytes > photoDecodeBudget(maxPixels) {
		if format == photoFormatJPEG {
			return p, errPhotoJPEGHeavy
		}
		return p, errPhotoTooLarge
	}
	// The standard library's own header read must agree.
	var cfg image.Config
	if format == photoFormatJPEG {
		cfg, err = jpeg.DecodeConfig(bytes.NewReader(b))
	} else {
		cfg, err = png.DecodeConfig(bytes.NewReader(b))
	}
	if err != nil || cfg.Width != p.width || cfg.Height != p.height {
		return p, errPhotoUnread
	}
	return p, nil
}

// photoDecodeBudget is the most a decode may allocate: an 8-bit RGBA image
// at the pixel cap.
func photoDecodeBudget(maxPixels int) int64 { return int64(maxPixels) * 4 }

// probeJPEG walks the JPEG markers up to the first scan, reading each
// segment exactly where image/jpeg reads it (what the decoder would skip or
// fail on is refused), so both see the same frame. The frame header gives
// the size, components, subsampling and whether it is progressive (the
// decoder then also holds every coefficient, 4 bytes per sample); APP1
// Exif gives the orientation; APP0 and APP14 decide whether a 3-component
// image is RGB-coded (jpegMayDecodeRGB).
func probeJPEG(b []byte, p *photoProbe) error {
	i := 2
	var frame []byte
	jfifEnd := -1 // the end of the APP0 in effect when it is JFIF
	for {
		for i < len(b) && b[i] == 0xFF && i+1 < len(b) && b[i+1] == 0xFF {
			i++ // fill bytes
		}
		if i+4 > len(b) || b[i] != 0xFF {
			return errPhotoUnread
		}
		marker := b[i+1]
		if marker >= 0xD0 && marker <= 0xD7 {
			i += 2
			continue
		}
		// The decoder skips "FF 00" as two bytes, where a length read here
		// would skip a different stretch, and fails on TEM, SOI and EOI.
		if marker == 0x00 || marker == 0x01 || marker == 0xD8 || marker == 0xD9 {
			return errPhotoUnread
		}
		n := int(binary.BigEndian.Uint16(b[i+2:]))
		if n < 2 || i+2+n > len(b) {
			return errPhotoUnread
		}
		seg := b[i+4 : i+2+n]
		switch {
		case marker == 0xDA: // start of scan: the header is over
			if frame == nil {
				return errPhotoUnread
			}
			if frame[5] == 3 && jpegMayDecodeRGB(b, frame, jfifEnd) {
				p.decodeBytes += 4 * int64(p.width) * int64(p.height) // the RGBA image
			}
			return nil
		case marker == 0xE0 && len(seg) >= 5: // the decoder ignores a shorter APP0
			jfifEnd = -1
			if string(seg[:5]) == "JFIF\x00" {
				jfifEnd = i + 2 + n
			}
		case marker == 0xE1:
			if o := exifOrientation(seg); o != 0 && p.orientation == 1 {
				p.orientation = o
			}
		case marker == 0xC0 || marker == 0xC1 || marker == 0xC2:
			if frame != nil || jpegFrame(seg, marker == 0xC2, p) != nil {
				return errPhotoUnread
			}
			frame = seg
		case marker >= 0xC3 && marker <= 0xCF && marker != 0xC4 && marker != 0xC8 && marker != 0xCC:
			return errPhotoFormat // lossless, hierarchical or arithmetic: Go cannot decode it
		}
		i += 2 + n
	}
}

// jpegFrame reads a baseline or progressive frame header.
func jpegFrame(seg []byte, progressive bool, p *photoProbe) error {
	if len(seg) < 6 {
		return errPhotoUnread
	}
	p.height, p.width = int(binary.BigEndian.Uint16(seg[1:])), int(binary.BigEndian.Uint16(seg[3:]))
	nc := int(seg[5])
	if (nc != 1 && nc != 3 && nc != 4) || len(seg) < 6+3*nc {
		return errPhotoUnread
	}
	hMax, vMax := 1, 1
	type samp struct{ h, v int }
	comps := make([]samp, nc)
	for c := 0; c < nc; c++ {
		hv := seg[6+3*c+1]
		comps[c] = samp{int(hv >> 4), int(hv & 0x0F)}
		if comps[c].h < 1 || comps[c].h > 4 || comps[c].v < 1 || comps[c].v > 4 {
			return errPhotoUnread
		}
		hMax, vMax = max(hMax, comps[c].h), max(vMax, comps[c].v)
	}
	// Each component plane, rounded up to whole 8×8 blocks of its MCUs.
	mcuW, mcuH := 8*hMax, 8*vMax
	mx, my := int64((p.width+mcuW-1)/mcuW), int64((p.height+mcuH-1)/mcuH)
	var samples int64
	for _, s := range comps {
		samples += mx * int64(8*s.h) * my * int64(8*s.v)
	}
	p.decodeBytes = samples
	if nc == 4 {
		p.decodeBytes += 4 * int64(p.width) * int64(p.height) // the CMYK image
	}
	if progressive {
		p.decodeBytes += 4 * samples // int32 coefficients per sample
	}
	return nil
}

// jpegMayDecodeRGB reports whether image/jpeg may return the 3-component
// JPEG b, whose frame header is frame, as an *image.RGBA, which it builds
// after decoding the planes (reader.go isRGB): unless a JFIF APP0 is in
// effect at the end, an Adobe APP14 with transform 0 or the component ids
// 'R','G','B' make it RGB. The decoder reads APP0 and APP14 up to EOI, also
// after the first scan where the walk stops, so the rest of the file is
// searched as raw bytes and the answer errs towards "may": a segment the
// decoder reads is always the contiguous bytes FF E0 or FF EE and its
// payload. jfifEnd is the end of the JFIF APP0 in effect at the first scan,
// or -1.
func jpegMayDecodeRGB(b, frame []byte, jfifEnd int) bool {
	if jfifEnd >= 0 && !bytes.Contains(b[jfifEnd:], []byte{0xFF, 0xE0}) {
		return false // no later APP0 can turn JFIF off
	}
	if frame[6] == 'R' && frame[9] == 'G' && frame[12] == 'B' {
		return true
	}
	for rest := b; ; {
		k := bytes.Index(rest, []byte{0xFF, 0xEE})
		if k < 0 {
			return false
		}
		// Length ≥ 14 (the decoder ignores a shorter one), "Adobe", and
		// the transform byte 11 bytes into the payload.
		if s := rest[k:]; len(s) >= 16 && binary.BigEndian.Uint16(s[2:]) >= 14 && string(s[4:9]) == "Adobe" && s[15] == 0 {
			return true
		}
		rest = rest[k+2:]
	}
}

// exifOrientation returns the orientation tag (1–8) of an APP1 Exif
// segment's first IFD, or 0. Every read is bounds-checked; the segment is
// at most 64 KiB by the JPEG format.
func exifOrientation(seg []byte) int {
	if len(seg) < 14 || string(seg[:6]) != "Exif\x00\x00" {
		return 0
	}
	t := seg[6:]
	var bo binary.ByteOrder
	switch string(t[:4]) {
	case "II*\x00":
		bo = binary.LittleEndian
	case "MM\x00*":
		bo = binary.BigEndian
	default:
		return 0
	}
	off := int(bo.Uint32(t[4:]))
	if off < 8 || off+2 > len(t) {
		return 0
	}
	n := int(bo.Uint16(t[off:]))
	for k := 0; k < n; k++ {
		e := off + 2 + 12*k
		if e+12 > len(t) {
			return 0
		}
		if bo.Uint16(t[e:]) == 0x0112 && bo.Uint16(t[e+2:]) == 3 && bo.Uint32(t[e+4:]) == 1 {
			if o := int(bo.Uint16(t[e+8:])); o >= 1 && o <= 8 {
				return o
			}
			return 0
		}
	}
	return 0
}

// probePNG reads IHDR: the size, and the bytes per pixel of the image the
// decoder returns (16-bit images take 8, paletted and gray 1–2); an
// interlaced image is decoded pass by pass, roughly twice the memory. PNG
// carries no orientation the server applies.
func probePNG(b []byte, p *photoProbe) error {
	if len(b) < 33 || string(b[12:16]) != "IHDR" || binary.BigEndian.Uint32(b[8:]) != 13 {
		return errPhotoUnread
	}
	w, h := binary.BigEndian.Uint32(b[16:]), binary.BigEndian.Uint32(b[20:])
	if w > math.MaxInt32 || h > math.MaxInt32 {
		return errPhotoTooLarge
	}
	p.width, p.height = int(w), int(h)
	depth, ctype, interlace := b[24], b[25], b[28]
	var bpp int64
	switch ctype {
	case 0: // gray
		bpp = 1
		if depth == 16 {
			bpp = 2
		}
	case 3: // paletted
		bpp = 1
	case 2, 4, 6: // RGB, gray+alpha, RGBA
		bpp = 4
		if depth == 16 {
			bpp = 8
		}
	default:
		return errPhotoUnread
	}
	p.decodeBytes = bpp * int64(p.width) * int64(p.height)
	if interlace == 1 {
		p.decodeBytes *= 2
	}
	return nil
}

// photoOutput is the re-encoded photo.
type photoOutput struct {
	full, thumb        []byte
	width, height      int
	thumbWidth, thumbH int
}

// decodePhoto decodes the pixels of an upload that passed probePhoto. A
// test swaps it to count decodes.
var decodePhoto = func(b []byte, format string) (image.Image, error) {
	if format == photoFormatPNG {
		return png.Decode(bytes.NewReader(b))
	}
	return jpeg.Decode(bytes.NewReader(b))
}

// reencodePhoto decodes the upload, scales it to at most PhotoFullMaxPx on
// the long edge (never up), turns it upright, and encodes the full image
// and a PhotoThumbMaxPx thumbnail as JPEG. When the two files exceed
// MaxPhotoStoredBytes it steps the quality down to PhotoMinQuality, then
// refuses.
func reencodePhoto(b []byte, p photoProbe) (photoOutput, error) {
	src, err := decodePhoto(b, p.format)
	if err != nil {
		return photoOutput{}, errPhotoUnread
	}
	if sb := src.Bounds(); sb.Dx() != p.width || sb.Dy() != p.height {
		return photoOutput{}, errPhotoUnread
	}
	full := orient(scaleDown(src, antennaclaim.PhotoFullMaxPx), p.orientation)
	src = nil // the decoded upload is the largest allocation: let it go
	thumb := scaleDown(full, antennaclaim.PhotoThumbMaxPx)
	out := photoOutput{width: full.Rect.Dx(), height: full.Rect.Dy(), thumbWidth: thumb.Rect.Dx(), thumbH: thumb.Rect.Dy()}
	for q := antennaclaim.PhotoFullQuality; q >= antennaclaim.PhotoMinQuality; q -= 10 {
		tq := min(q, antennaclaim.PhotoThumbQuality)
		if out.full, err = encodeJPEG(full, q); err != nil {
			return photoOutput{}, err
		}
		if out.thumb, err = encodeJPEG(thumb, tq); err != nil {
			return photoOutput{}, err
		}
		if len(out.full)+len(out.thumb) <= antennaclaim.MaxPhotoStoredBytes {
			return out, nil
		}
	}
	return photoOutput{}, errPhotoDetailed
}

func encodeJPEG(img image.Image, quality int) ([]byte, error) {
	var buf bytes.Buffer
	if err := jpeg.Encode(&buf, img, &jpeg.Options{Quality: quality}); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

// photoBackground is what transparent pixels are composed onto: JPEG has no
// alpha. A stored photo's pixels, not a theme colour.
var photoBackground = image.NewUniform(color.RGBA{255, 255, 255, 255})

// scaleDown returns src as an opaque RGBA image scaled by area averaging so
// its long edge is at most maxPx; a smaller image keeps its size. It reads
// src one row at a time (through image/draw's fast paths) and keeps two
// output rows of float accumulators, so it never holds a second full-size
// copy of src. Transparent pixels are composed onto photoBackground.
func scaleDown(src image.Image, maxPx int) *image.RGBA {
	sb := src.Bounds()
	sw, sh := sb.Dx(), sb.Dy()
	dw, dh := sw, sh
	if long := max(sw, sh); long > maxPx {
		dw = max(1, int(math.Round(float64(sw)*float64(maxPx)/float64(long))))
		dh = max(1, int(math.Round(float64(sh)*float64(maxPx)/float64(long))))
	}
	dst := image.NewRGBA(image.Rect(0, 0, dw, dh))
	row := image.NewRGBA(image.Rect(0, 0, sw, 1))
	// Horizontal weights: each source column's share of output column
	// o/3 and the next one. hrow has a spare column, so the second share
	// (0 when the column falls in one output column) needs no branch.
	type share struct {
		o      int     // 3 × the first output column
		w0, w1 float32 // weight into it and into the next
	}
	xs := make([]share, sw)
	fx := float64(dw) / float64(sw)
	for x := 0; x < sw; x++ {
		a, b := float64(x)*fx, float64(x+1)*fx
		c := min(int(a), dw-1)
		if b <= float64(c+1) || c+1 >= dw {
			xs[x] = share{3 * c, float32(b - a), 0}
		} else {
			xs[x] = share{3 * c, float32(float64(c+1) - a), float32(b - float64(c+1))}
		}
	}
	acc := [2][]float32{make([]float32, dw*3), make([]float32, dw*3)}
	hrow := make([]float32, (dw+1)*3)
	fy := float64(dh) / float64(sh)
	// The weights are overlaps in output pixels, so the ones that reach an
	// output pixel sum to 1 and its accumulator is already the average.
	cur := 0 // the output row acc[0] belongs to
	flush := func() {
		o := dst.Pix[cur*dst.Stride : cur*dst.Stride+4*dw]
		a := acc[0]
		for i := 0; i < dw; i++ {
			for k := 0; k < 3; k++ {
				v := a[3*i+k] + 0.5
				switch {
				case v >= 255:
					o[4*i+k] = 255
				case v > 0:
					o[4*i+k] = uint8(v)
				default:
					o[4*i+k] = 0
				}
			}
			o[4*i+3] = 255
		}
		acc[0], acc[1] = acc[1], acc[0]
		clear(acc[1])
		cur++
	}
	opaque := photoOpaque(src)
	for y := 0; y < sh; y++ {
		if opaque {
			draw.Draw(row, row.Rect, src, image.Pt(sb.Min.X, sb.Min.Y+y), draw.Src)
		} else {
			draw.Draw(row, row.Rect, photoBackground, image.Point{}, draw.Src)
			draw.Draw(row, row.Rect, src, image.Pt(sb.Min.X, sb.Min.Y+y), draw.Over)
		}
		clear(hrow)
		pix := row.Pix
		for x, s := range xs {
			p := pix[4*x : 4*x+3 : 4*x+3]
			r, g, b := float32(p[0]), float32(p[1]), float32(p[2])
			h := hrow[s.o : s.o+6 : s.o+6]
			h[0] += r * s.w0
			h[1] += g * s.w0
			h[2] += b * s.w0
			h[3] += r * s.w1
			h[4] += g * s.w1
			h[5] += b * s.w1
		}
		a, b := float64(y)*fy, float64(y+1)*fy
		r := min(int(a), dh-1)
		for r > cur {
			flush()
		}
		hv := hrow[:dw*3]
		if b > float64(r+1) && r+1 < dh {
			w0, w1 := float32(float64(r+1)-a), float32(b-float64(r+1))
			a0, a1 := acc[0][:len(hv)], acc[1][:len(hv)]
			for i, v := range hv {
				a0[i] += v * w0
				a1[i] += v * w1
			}
		} else {
			w0 := float32(b - a)
			a0 := acc[0][:len(hv)]
			for i, v := range hv {
				a0[i] += v * w0
			}
		}
	}
	for cur < dh {
		flush()
	}
	return dst
}

// photoOpaque reports whether every pixel of img is opaque, so it needs no
// background: always for the JPEG decoder's types, by a scan otherwise.
func photoOpaque(img image.Image) bool {
	switch m := img.(type) {
	case *image.YCbCr, *image.Gray, *image.Gray16, *image.CMYK:
		return true
	case interface{ Opaque() bool }:
		return m.Opaque()
	}
	return false
}

// orient turns img upright for an EXIF orientation (1–8): 2 mirrors, 3
// turns 180°, 4 flips, 5 transposes, 6 turns 90° clockwise, 7 transverses,
// 8 turns 90° counter-clockwise.
func orient(img *image.RGBA, o int) *image.RGBA {
	if o <= 1 || o > 8 {
		return img
	}
	w, h := img.Rect.Dx(), img.Rect.Dy()
	dw, dh := w, h
	if o >= 5 {
		dw, dh = h, w
	}
	dst := image.NewRGBA(image.Rect(0, 0, dw, dh))
	for y := 0; y < h; y++ {
		for x := 0; x < w; x++ {
			var nx, ny int
			switch o {
			case 2:
				nx, ny = w-1-x, y
			case 3:
				nx, ny = w-1-x, h-1-y
			case 4:
				nx, ny = x, h-1-y
			case 5:
				nx, ny = y, x
			case 6:
				nx, ny = h-1-y, x
			case 7:
				nx, ny = h-1-y, w-1-x
			case 8:
				nx, ny = y, w-1-x
			}
			copy(dst.Pix[ny*dst.Stride+4*nx:ny*dst.Stride+4*nx+4], img.Pix[y*img.Stride+4*x:y*img.Stride+4*x+4])
		}
	}
	return dst
}
