package timelapse

import (
	"image/color"

	"github.com/meshcore-analyzer/cardkit"
)

// transparent is the palette index of a pixel a frame leaves unchanged.
// Frame 0 draws every pixel and never uses it.
const transparent = 0

// maxColours bounds the palette (≤ 64: a 6-bit GIF code size).
const maxColours = 64

// over is fg at alpha a (0..255) over the opaque bg, in integers.
func over(fg, bg color.NRGBA, a uint32) color.NRGBA {
	mix := func(f, b uint8) uint8 { return uint8((uint32(f)*a + uint32(b)*(255-a) + 127) / 255) }
	return color.NRGBA{mix(fg.R, bg.R), mix(fg.G, bg.G), mix(fg.B, bg.B), 255}
}

// The dots' and the map's tints, as alpha over the background (0..255).
const (
	seaTint    = 20  // accent: the sea, as the area card's
	activeTint = 200 // a role colour: an active dot, dimmer than a new one
)

// colours are the frame's colours with what the drawing blends between
// them (antialiased edges), in a fixed order: the palette the quantizer
// maps every pixel to its nearest of. Index 0 is transparent.
func colours(p *Palette) color.Palette {
	bg := cardkit.Opaque(p.Background)
	sea := over(p.Accent, bg, seaTint)
	text, muted, accent := cardkit.Opaque(p.Text), cardkit.Opaque(p.TextMuted), cardkit.Opaque(p.Accent)
	roles := []color.NRGBA{p.Repeater, p.Companion, p.Room, p.Sensor, p.Other}
	out := color.Palette{color.NRGBA{}}
	seen := map[color.NRGBA]bool{}
	add := func(c color.NRGBA) {
		c = cardkit.Opaque(c)
		if !seen[c] && len(out) < maxColours {
			seen[c] = true
			out = append(out, c)
		}
	}
	for _, c := range []color.NRGBA{bg, sea, accent, text, muted, cardkit.Opaque(p.Border)} {
		add(c)
	}
	for _, r := range roles {
		add(r)
		add(over(r, bg, activeTint))
	}
	steps := func(fg, under color.NRGBA, n uint32) {
		for i := uint32(1); i < n; i++ {
			add(over(fg, under, 255*i/n))
		}
	}
	for _, fg := range []color.NRGBA{text, muted, accent} {
		steps(fg, bg, 4)
	}
	steps(accent, sea, 4)
	for _, r := range roles {
		steps(over(r, bg, activeTint), bg, 3)
		steps(cardkit.Opaque(r), text, 2)
		add(over(r, sea, activeTint))
	}
	return out
}

// quantizer maps an opaque pixel to its nearest palette colour (squared
// RGB distance, the lower index on a tie). Answers are kept in a small
// direct-mapped cache: a frame has few distinct colours, and the nearest
// colour is a pure function, so what the cache holds never changes an
// answer.
type quantizer struct {
	pal   []color.NRGBA
	cache [1 << quantCacheBits]quantEntry
}

const quantCacheBits = 14

// quantEntry is one cached answer; key has bit 24 set when it is valid.
type quantEntry struct {
	key uint32
	idx uint8
}

func newQuantizer(pal color.Palette) *quantizer {
	q := &quantizer{}
	for _, c := range pal {
		q.pal = append(q.pal, c.(color.NRGBA))
	}
	return q
}

func (q *quantizer) index(r, g, b uint8) uint8 {
	key := 1<<24 | uint32(r)<<16 | uint32(g)<<8 | uint32(b)
	e := &q.cache[(key*2654435761)>>(32-quantCacheBits)]
	if e.key == key {
		return e.idx
	}
	best, bestD := 1, -1
	for i := 1; i < len(q.pal); i++ {
		c := q.pal[i]
		dr, dg, db := int(c.R)-int(r), int(c.G)-int(g), int(c.B)-int(b)
		if d := dr*dr + dg*dg + db*db; bestD < 0 || d < bestD {
			best, bestD = i, d
		}
	}
	e.key, e.idx = key, uint8(best)
	return uint8(best)
}
