// Package buildings tells buildings from trees along a terrain profile
// (#730): where the surface model (DSM) stands above the terrain (DTM), a
// sample inside a building footprint is a building, anything else is
// vegetation or other (masts, cranes, ...).
//
// The footprints come from GeoDanmark Vektor's buildings (bygning_current)
// on Datafordeleren's entity WFS 2.0, CC BY 4.0, with the server's
// Datafordeleren API key (#1065 M5; INSPIRE – Bygninger on Dataforsyningen
// closed on 2026-10-29). The package only ever asks for the buildings
// within a fixed radius of a straight piece of one profile's line, at most
// MaxSegmentM long, in EPSG:25832: one ECQL
// DWITHIN(geometri, LINESTRING(...), r, meters) query per segment. It cannot ask for a bbox, a page, an attribute or
// anything else, and every number in the URL is rebuilt from validated
// decimetres, so no caller string ever reaches it.
//
// The package holds:
//
//   - Corridor: the validated straight line of one profile, its radius and
//     its segments; Segment is one segment's query line (corridor.go).
//   - Parse: a strict, geometry-only reader of the GeoJSON answer into a
//     Page of footprints. A truncated answer is marked, a broken footprint
//     is skipped and counted, and an answer in another CRS or over the
//     vertex budget is refused whole (parse.go).
//   - Client: the WFS client. Every request has one fixed shape; only the
//     segment's line and radius vary, and the API key is appended at send
//     time. It uses the shared GET of internal/dhm: no redirects, a
//     timeout, a bounded body, and failures reduced to a dhm.FetchError
//     category (client.go).
//   - Classify: per profile sample Building, Vegetation or Unclassified,
//     from the share of a small track-aligned window that lies inside a
//     footprint, over an along-track bucket index per segment, so the cost
//     is O(samples + vertices); Needed says which segments to fetch at all
//     (classify.go).
//   - Fetcher: the Client behind a bounded per-segment cache (dhm.Cache),
//     coalescing (dhm.Flight), an in-flight bound (dhm.Admission) and an
//     upstream concurrency limit (fetcher.go).
//   - AttributionDerived: the CC BY 4.0 credit of a profile classified
//     with the footprints, built from DHM's own (credit.go).
//
// The polygon reading and the point-in-polygon maths are internal/dhm's
// (polygon.go), shared with internal/heritage.
//
// The terrain profile route uses it (cmd/server/terrain_buildings.go,
// #730 M2) while map.dhm.profile.buildings is enabled.
package buildings

import "github.com/meshcore-analyzer/dhm"

// The corridor shape (#730 research §6, coordinator decisions).
const (
	// DefaultRadiusM is the DWITHIN radius: every footprint within it of
	// a segment's line is returned.
	DefaultRadiusM = 15
	// MaxRadiusM is the largest of AllowedRadiiM.
	MaxRadiusM = 25

	// DefaultSegmentM is the longest segment one request covers.
	DefaultSegmentM = 10000
	MinSegmentM     = 1000
	MaxSegmentM     = 10000

	// MaxCorridorM is the longest corridor in EPSG:25832 metres. The
	// terrain profile allows 80 km of ground distance
	// (dhm.MaxRasterSpanM), and UTM 32 stretches that by up to about
	// 0.16 % at the DHM extent's east edge (Bornholm, ~390 km from the
	// central meridian), so the projected line may be ~80.13 km long
	// (TestMaxCorridorCoversTheLongestProfile).
	MaxCorridorM = 80200
)

// AllowedRadiiM are the only DWITHIN radii a corridor may use, smallest
// first. Each covers the widest classification window plus the track slack
// (TestRadiusCoversTheWindow), so a segment's one request returns every
// footprint its samples' windows can touch.
var AllowedRadiiM = [...]int{15, 20, 25}

// The classification window (#730 research §6): a 5 × 5 grid of points
// around a sample, aligned with the track, ± half the profile step and at
// least ± MinHalfWindowM. It absorbs the footprint and DSM misalignment
// (footprints are 0.10 m urban, 0.75 m rural; the DSM is a 0.4 m raster
// read at the sample step).
const (
	MinHalfWindowM = 2.0
	// MaxHalfWindowM is half the profile's longest step: a coarser step
	// still gets this window, which the radius covers.
	MaxHalfWindowM = dhm.MaxStepM / 2.0
)

// windowOffsets are the grid's offsets in half-widths, along the track
// and across it.
var windowOffsets = [...]float64{-1, -0.5, 0, 0.5, 1}

// trackSlackM is how far a sample may lie off the corridor's line, or past
// one of its ends, and still be classified. The terrain profile's samples
// lie on the exact line between its ends, and the corridor's ends are
// those rounded to 0.1 m, so a real sample is within 0.071 m of it. A
// sample farther off could have a window the segment's query does not
// cover; it stays unclassified.
const trackSlackM = 0.5
