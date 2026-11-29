package areacard

import "errors"

// AreaCardInput is everything the card may show about one DAGI area. The
// caller (cmd/server, #1030 M2) fills it from the in-memory DAGI asset and
// the published #1002 area snapshot. There is no field for a node, a key
// or a position: the card draws the area and counts, nothing else.
type AreaCardInput struct {
	// Layer is the area's kind as the card's top line names it:
	// "Kommune", "Landsdel" or "Region".
	Layer string
	// Name is the area's name as the title says it ("Lemvig Kommune").
	Name string
	// Kind is the line under the title ("Kommune in Region Midtjylland");
	// "" drops it.
	Kind string
	// Rings are the area's boundary, even-odd (a hole is just another
	// ring), in Q units. Rings with fewer than three usable points are
	// left out; at least one must remain.
	Rings []Ring
	// Counts are the area's node counts; nil (no published snapshot yet)
	// drops the count rows, the node card's rule for a missing snapshot.
	Counts *Counts
	// Credit is the DAGI credit line the footer carries (CC BY 4.0).
	Credit string
}

// Counts are an area's nodes by role, each as active of total. Hidden
// identities are the caller's to leave out (the #1002 snapshot already
// does).
type Counts struct {
	Repeaters, Companions, RoomServers, Sensors Count
	// Observers: Active is the observers with an observation in the last
	// 24 h, Total every listed observer in the area.
	Observers Count
}

// Count is one role's active and total node count.
type Count struct {
	Active, Total int
}

// Q is the unit of a coordinate: 1e-5 degree, the DAGI asset's quantum.
const Q = 100_000

// Point is a position in Q units (1e-5 degree): Lon east, Lat north.
type Point struct {
	Lon, Lat int32
}

// Ring is one closed ring; the closing vertex is implicit.
type Ring []Point

// Options are the operator's display choices.
type Options struct {
	// Palette is the card's colours; nil draws the shipped dark palette.
	Palette *Palette
	// Site is the site name in the footer, e.g. "meshview.dk".
	Site string
	// Base is the land behind the area; nil draws the sea only.
	Base *Basemap
}

// Bounds on one card's input.
const (
	MaxRings    = 4096
	MaxVertices = 1 << 16
)

// ErrNoArea is Render's error for an input without a drawable ring.
var ErrNoArea = errors.New("areacard: no drawable ring")
