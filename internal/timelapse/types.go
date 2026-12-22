package timelapse

import (
	"errors"
	"image/color"

	"github.com/meshcore-analyzer/areacard"
	"github.com/meshcore-analyzer/cardkit"
)

// Step is how much time one frame covers.
type Step int

const (
	// Week is an ISO week, Monday to Sunday (UTC).
	Week Step = iota
	// Month is a calendar month (UTC).
	Month
	// Day is one UTC day (#1460).
	Day
)

// Milestone is one article milestone (#1460): the caller's validated
// growth.events entry, its date as a UTC day number and its label. There
// is no field for its link: the GIF has none.
type Milestone struct {
	Day   int
	Label string
}

// MilestoneFrames is how many frames a milestone's label stays: from the
// frame that holds its date. One in the last frames is shown until the
// end, where the last frame is held for HoldDelay.
const MilestoneFrames = 5

// Node is one node the timelapse may draw. The caller (cmd/server, #1038
// M6) builds the list from the map time machine's timeline (M5) and has
// already left out what must not be drawn: hidden identities, nodes without
// a position, nodes outside the scope, and foreign nodes unless asked for.
// There is no field for a name or a key: the GIF draws dots and counts.
type Node struct {
	// Pos is the node's position in Q units (1e-5 degree).
	Pos areacard.Point
	// Role is the node's role (netgrowth.Role: repeater, companion, room,
	// sensor); anything else is drawn in the "other" colour.
	Role string
	// First and Last are the UTC day numbers (days since 1970-01-01) the
	// node was first and last heard; Last >= First.
	First, Last int
}

// Input is everything one timelapse shows.
type Input struct {
	// Scope names what the map shows in the header: "Denmark", or an
	// area's name ("Lemvig Kommune").
	Scope string
	Step  Step
	// Today is the current UTC day number: the last frame is the step
	// that holds it, drawn "so far".
	Today int
	// Land is the outline the map shows, even-odd (a hole is just another
	// ring), in Q units: Denmark's regions, or the scope's area. With no
	// drawable ring the map is DefaultBox, sea only.
	Land []areacard.Ring
	// Nodes are drawn by first heard, newer dots over older ones, and in
	// this order among equals (the caller sorts them by first heard, then
	// key). New dots are drawn over the rest.
	Nodes []Node
	// Roles names the node roles the caller kept (#1460), for the header
	// only: the caller has already left out the nodes of the other roles.
	// Nil, or every one of NodeRoles, is every role and adds nothing.
	Roles []string
	// Range is how many days the GIF covers, ending Today (#1460): the
	// first frame is the step that holds the range's first day, or the
	// earliest first heard when that is later. 0 is the whole history.
	Range int
	// Milestones are the article milestones, by date (#1460). One whose
	// date is outside the frames, before the range or after Today, is not
	// shown.
	Milestones []Milestone
}

// NodeRoles are the roles Roles may name, in the header's order.
var NodeRoles = []string{"repeater", "companion", "room", "sensor"}

// DefaultBox is the map without a land outline (DAGI off): Denmark's
// bounding box.
var DefaultBox = []areacard.Ring{{{Lon: 805_000, Lat: 5_455_000}, {Lon: 1_520_000, Lat: 5_455_000}, {Lon: 1_520_000, Lat: 5_776_000}, {Lon: 805_000, Lat: 5_776_000}}}

// Options are the operator's display choices.
type Options struct {
	// Palette is the GIF's colours; nil draws the shipped dark palette.
	Palette *Palette
	// Site is the site name in the footer, e.g. "meshview.dk".
	Site string
}

// Palette is the area card's palette (the share cards' theme keys) plus
// the role colours, under the nodeColors keys of ROLE_COLORS.
type Palette struct {
	areacard.Palette
	Repeater, Companion, Room, Sensor, Other color.NRGBA
}

// roleFields maps each nodeColors key to its field.
func roleFields(p *Palette) []cardkit.ColorField {
	return []cardkit.ColorField{
		{Key: "repeater", C: &p.Repeater}, {Key: "companion", C: &p.Companion}, {Key: "room", C: &p.Room},
		{Key: "sensor", C: &p.Sensor}, {Key: "unknown", C: &p.Other},
	}
}

// DefaultPalette is the shipped palette: the area card's and the
// --mc-role-* defaults of ROLE_COLORS (public/roles.js, the same in both
// modes). TestDefaultRoleColoursMatchFrontend pins them.
func DefaultPalette(dark bool) Palette {
	p := Palette{Palette: areacard.DefaultPalette(dark)}
	for i, f := range roleFields(&p) {
		*f.C, _ = cardkit.ParseCSSColor([]string{"#D55E00", "#56B4E9", "#009E73", "#F0E442", "#6b7280"}[i])
	}
	return p
}

// ResolveTheme is the palette the browser shows for one mode: the area
// card's theme merge and the role colours from nodeColors. bad lists the
// keys whose value did not parse, the nodeColors ones as
// "nodeColors.<key>"; never values.
func ResolveTheme(theme, themeDark, nodeColors map[string]string, dark bool) (Palette, []string) {
	base, bad := areacard.ResolveTheme(theme, themeDark, dark)
	p := DefaultPalette(dark)
	p.Palette = base
	for _, k := range cardkit.ResolveColors(nodeColors, roleFields(&p)) {
		bad = append(bad, "nodeColors."+k)
	}
	return p, bad
}

// role is the colour of a role.
func (p *Palette) role(r string) color.NRGBA {
	switch r {
	case "repeater":
		return p.Repeater
	case "companion":
		return p.Companion
	case "room":
		return p.Room
	case "sensor":
		return p.Sensor
	}
	return p.Other
}

// Timing, in hundredths of a second (the GIF unit).
const (
	FrameDelay = 15  // 150 ms per step
	HoldDelay  = 300 // the last frame is held for 3 s
)

// MaxFrames bounds one GIF: the newest MaxFrames steps (two years of
// weeks; every month of the growth history, growthMaxMonths, fits). A
// longer history starts with the nodes heard before the first frame
// already on the map.
const MaxFrames = 104

// MaxBytes is the size budget of one GIF (#1038 M6 plan): TestGIFSizeBound
// keeps the plan's inputs under it at 3,000 nodes (about 0.9 MB over
// MaxFrames weeks or days), and since #1460 Render refuses a GIF over it
// (ErrTooBig), so a larger network is a clean refusal, never a broken
// file. cmd/server sizes its cache in it.
const MaxBytes = 4 << 20

// maxBytes is the budget Render enforces (#1460): a render that would
// pass it stops with ErrTooBig; a var for tests.
var maxBytes = MaxBytes

// ErrTooBig is Render's error for a GIF over the size budget: no GIF,
// rather than a cut-off file.
var ErrTooBig = errors.New("timelapse: over the size budget")

// ErrInput is Render's error for an input it cannot draw: an unknown step,
// a node whose Last is before its First, a day out of range, or a negative
// Range.
var ErrInput = errors.New("timelapse: bad input")
