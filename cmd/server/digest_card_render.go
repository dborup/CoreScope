package main

import (
	"errors"
	"image"
	"image/color"

	"github.com/meshcore-analyzer/areacard"
	"github.com/meshcore-analyzer/cardkit"
)

const (
	digestCardMargin    = 64
	digestCardLineWidth = ogCardWidth - 2*digestCardMargin
	digestCardTitleSize = 58
	digestCardCountSize = 36
)

// renderDigestCard is just a layout in the existing share-card drawing
// primitives. It has no database, clock or request parameters.
func renderDigestCard(in digestCardInput, palette areacard.Palette, site string) ([]byte, error) {
	fonts, err := cardkit.LoadFonts()
	if err != nil {
		return nil, err
	}
	img := image.NewRGBA(image.Rect(0, 0, ogCardWidth, ogCardHeight))
	cv := cardkit.Canvas{Img: img}
	cv.Clear(img.Rect, cardkit.Opaque(palette.Background))
	text, muted := cardkit.Opaque(palette.Text), cardkit.Opaque(palette.TextMuted)
	draw := func(s string, y, size int, bold bool, col color.NRGBA) {
		if s != "" {
			s = fonts.Fit(fonts.DrawableText(s, 150), size, bold, digestCardLineWidth)
			fonts.Draw(&cv, s, digestCardMargin, y, size, bold, col)
		}
	}
	draw("NETWORK DIGEST", 87, 30, true, muted)
	draw(in.Title, 170, digestCardTitleSize, true, text)
	cv.HLine(digestCardMargin, ogCardWidth-digestCardMargin, 202, 3, 0, cardkit.Opaque(palette.Accent))
	for i, line := range in.Counts {
		draw(line, 266+i*62, digestCardCountSize, true, text)
	}
	draw(in.Busiest, 463, 28, true, text)
	draw(in.PassedOn, 501, 28, false, muted)
	cv.HLine(digestCardMargin, ogCardWidth-digestCardMargin, 526, 1, 0, cardkit.Opaque(palette.Border))
	footer := in.Date
	if site != "" {
		footer += " · " + site
	}
	draw(footer, 578, 28, false, muted)
	out, err := cardkit.EncodePNG(img)
	if err == nil && len(out) > digestCardMaxBytes {
		return nil, errors.New("digest card image exceeds size budget")
	}
	return out, err
}
