package growthcard

import (
	"errors"

	"github.com/meshcore-analyzer/areacard"
)

// GrowthCardInput is everything the card may show about one month of
// network growth. The caller (cmd/server, #1038 M4) fills it from the
// #1038 M1 growth answer. There is no field for a node, a key or a
// position. Milestone is an optional caption from the site's public configuration.
//
// Every count is of domestic nodes: foreign nodes are hidden, as the Growth
// view hides them by default (owner decision 2 on #1038).
type GrowthCardInput struct {
	// Scope is the place the counts are of, as the card's top line names
	// it: "Denmark" for the whole network; an area's name once #1038 M3
	// passes one ("Lemvig Kommune").
	Scope string
	// Month is the card's month, "YYYY-MM" (UTC).
	Month string
	// Milestone captions the first published event in Month, including its day.
	Milestone string
	// Partial marks the current month: its counts are "so far".
	Partial bool
	// New are the month's nodes first heard by MeshView, by role.
	New Counts
	// Active is the nodes heard on the month's newest snapshotted day; nil
	// when the month has no snapshot (the line is dropped, never drawn as
	// zero).
	Active *ActiveDay
	// Trend is the new nodes per month up to and including Month, oldest
	// first, at most MaxTrend. A short history has fewer bars, never
	// padded with zeros. A trend whose last bar is not Month is an error.
	Trend []Bar
}

// Counts are one month's new nodes by role (repeaters, companions, room
// servers, sensors). Observers have no first-heard count (#1038 M1).
type Counts struct {
	Repeaters, Companions, RoomServers, Sensors int
}

// Total is every role's count.
func (c Counts) Total() int { return c.Repeaters + c.Companions + c.RoomServers + c.Sensors }

// ActiveDay is the nodes heard on one snapshotted day.
type ActiveDay struct {
	Day   string // "YYYY-MM-DD"
	Nodes int
}

// Bar is one month of the trend.
type Bar struct {
	Month string // "YYYY-MM"
	New   int
}

// Palette is the area card's: the same theme keys and the same merge, so
// cmd/server resolves one palette for both cards.
type Palette = areacard.Palette

// DefaultPalette is the shipped palette (areacard.DefaultPalette).
func DefaultPalette(dark bool) Palette { return areacard.DefaultPalette(dark) }

// Options are the operator's display choices.
type Options struct {
	// Palette is the card's colours; nil draws the shipped dark palette.
	Palette *Palette
	// Site is the site name in the footer, e.g. "meshview.dk".
	Site string
}

// MaxCardBytes bounds one card's PNG (TestCardSizeBound); cmd/server
// sizes its card cache with it.
const MaxCardBytes = 96 << 10

// MaxTrend is the most bars the trend draws: a year.
const MaxTrend = 12

// ErrInput is Render's error for an input it cannot draw: a month that is
// not YYYY-MM, a negative count, or a trend that is too long, out of
// order or does not end at Month.
var ErrInput = errors.New("growthcard: bad input")
