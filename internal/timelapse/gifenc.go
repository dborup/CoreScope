package timelapse

import (
	"bytes"
	"image"
	"image/color"
)

// gifWriter writes an animated GIF89a one frame at a time, so a render
// holds one frame, never all of them (image/gif's EncodeAll needs every
// frame at once). Every frame uses the one global colour table; a frame is
// drawn over the ones before it (disposal "do not dispose"), so a frame
// carries only the rectangle that changed, its unchanged pixels
// transparent. The image/gif decoder reads it back in the tests.
type gifWriter struct {
	b    bytes.Buffer
	bits int        // colour table size is 1 << bits
	lzw  *lzwWriter // reused frame to frame (its dictionary is 512 KiB)
}

func le16(b *bytes.Buffer, v int) { b.WriteByte(byte(v)); b.WriteByte(byte(v >> 8)) }

// newGIFWriter writes the header, the global colour table and the
// NETSCAPE2.0 extension that loops forever.
func newGIFWriter(w, h int, pal color.Palette) *gifWriter {
	g := &gifWriter{bits: 2}
	for 1<<g.bits < len(pal) {
		g.bits++
	}
	b := &g.b
	b.WriteString("GIF89a")
	le16(b, w)
	le16(b, h)
	b.WriteByte(0x80 | byte(g.bits-1)<<4 | byte(g.bits-1)) // global table, its size
	b.WriteByte(transparent)                               // background colour index
	b.WriteByte(0)                                         // pixel aspect ratio
	for i := 0; i < 1<<g.bits; i++ {
		var r, gg, bb uint8
		if i < len(pal) {
			c := color.NRGBAModel.Convert(pal[i]).(color.NRGBA)
			r, gg, bb = c.R, c.G, c.B
		}
		b.Write([]byte{r, gg, bb})
	}
	b.Write([]byte{0x21, 0xFF, 0x0B})
	b.WriteString("NETSCAPE2.0")
	b.Write([]byte{0x03, 0x01, 0x00, 0x00, 0x00}) // loop count 0: forever
	return g
}

// blockWriter cuts the LZW stream into GIF data sub-blocks (at most 255
// bytes, each after its length).
type blockWriter struct {
	b   *bytes.Buffer
	buf [255]byte
	n   int
}

func (w *blockWriter) writeByte(c byte) {
	w.buf[w.n] = c
	if w.n++; w.n == len(w.buf) {
		w.flush()
	}
}

func (w *blockWriter) flush() {
	if w.n > 0 {
		w.b.WriteByte(byte(w.n))
		w.b.Write(w.buf[:w.n])
		w.n = 0
	}
}

// frame writes img (a sub-image: its Rect is where it goes) shown for
// delay hundredths of a second; index transparent is see-through when
// full is false (frame 0 sets every pixel).
func (g *gifWriter) frame(img *image.Paletted, delay int, full bool) error {
	b := &g.b
	r := img.Rect
	flags := byte(1 << 2) // disposal 1: leave the frame in place
	if !full {
		flags |= 1 // transparent colour index set
	}
	b.Write([]byte{0x21, 0xF9, 0x04, flags})
	le16(b, delay)
	b.Write([]byte{transparent, 0x00})
	b.WriteByte(0x2C)
	le16(b, r.Min.X)
	le16(b, r.Min.Y)
	le16(b, r.Dx())
	le16(b, r.Dy())
	b.WriteByte(0) // no local colour table, not interlaced
	b.WriteByte(byte(g.bits))
	bw := &blockWriter{b: b}
	if g.lzw == nil {
		g.lzw = newLZWWriter(bw, uint(g.bits))
	}
	lw := g.lzw
	lw.start(bw)
	for y := r.Min.Y; y < r.Max.Y; y++ {
		i := img.PixOffset(r.Min.X, y)
		lw.write(img.Pix[i : i+r.Dx()])
	}
	lw.close()
	bw.flush()
	b.WriteByte(0) // block terminator
	return nil
}

// comment writes a comment extension (#1460: the frame's numbers, 7-bit
// ASCII), before the frame it describes.
func (g *gifWriter) comment(s string) {
	b := &g.b
	b.Write([]byte{0x21, 0xFE})
	for len(s) > 0 {
		n := min(len(s), 255)
		b.WriteByte(byte(n))
		b.WriteString(s[:n])
		s = s[n:]
	}
	b.WriteByte(0)
}

// size is the bytes written so far.
func (g *gifWriter) size() int { return g.b.Len() }

// bytes ends the file.
func (g *gifWriter) bytes() []byte {
	g.b.WriteByte(0x3B)
	return g.b.Bytes()
}
