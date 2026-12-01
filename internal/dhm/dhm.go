// Package dhm is CoreScope's server-side access to Danmarks Højdemodel (DHM),
// Klimadatastyrelsen's data, served by Dataforsyningen and, since the move
// of 2026-11-30, by Datafordeleren (#1065): the elevation WCS lives there
// now, behind its own API key.
//
// DHM needs a personal access token or key, so browsers never talk to it. The
// server validates every request against an exact allow-list and fetches
// upstream through one shared Client that adds the token or key. The package
// holds what every DHM feature needs exactly once:
//
//   - Config: the operator's `map.dhm` block (enabled, token, layer,
//     tile rate limit, terrain profile, orthophoto), plus the
//     Datafordeleren key of map.datafordeler.apiKey.
//   - Client: the upstream HTTP client. Each service belongs to one
//     platform. On Dataforsyningen the token goes in the `token` request
//     header (its recommended method), never in a URL. Datafordeleren
//     takes an API key only as the `apikey` query parameter, so the key is
//     added to the URL at the last moment, after the coalescing key is
//     built, and every failure is reduced to a fixed category that holds
//     no URL. The client also enforces the
//     timeout, the global concurrency limit, request coalescing and
//     response checks, and it never follows redirects.
//   - ExactQuery: the allow-list validator for client query strings.
//   - Cache: a bounded LRU (entries, bytes, TTL) for upstream responses.
//   - Attribution: the one CC BY 4.0 credit line for DHM data, with
//     AttributionDerived and the parts it is built from (Owner,
//     DatasetName, DatasetURL, LicenseName, LicenseURL, DerivedNote) for
//     the views that render the dataset and licence links (#733).
//
// The hillshade tile shape (#680) lives in wms.go, the exaggerated
// hillshade service (#687) in hillshade.go, the overlay ids the browser
// names a tile by (terrain, surface, contours; #734) in overlay.go, and
// the orthophoto base-map tile (#728, a WMTS on the same token) in
// ortho.go, with the mask of the tiles its base layer skips in
// ortho_mask.go. The elevation raster
// shape for the terrain profile (#681) lives in wcs.go, behind the
// ElevationSource interface, which returns a decoded Grid (grid.go) read by
// a stdlib-only float32 GeoTIFF decoder (geotiff.go), which also reads the
// tiled EPSG:4326 GeoTIFFs of the Copernicus GLO-30 foreign fill block by
// block (geotiff_tiled.go, #738; the fill itself is internal/copdem); utm.go projects
// lat/lon to the rasters' EPSG:25832. profile.go plans the samples and
// rasters of a terrain profile, physics.go assesses the link, and flight.go
// coalesces calls with cancellation. The predicted reach (#941) plans its
// aligned elevation tiles, sweeps its radials and draws its raster in
// coverage.go, with the Bullington diffraction next to the link physics in
// diffraction.go and its sub-budget of the shared client in limit.go.
// get.go is the bounded, no-redirect
// GET of the keyless upstreams (internal/mastedb, internal/heritage), and
// polygon.go the shared GeoJSON polygon reading, vertex cap and
// point-in-polygon maths those features measure a point with (#730 M1a).
// Further features add their own request shape next to them and reuse the
// rest.
package dhm

import "strings"

// Attribution is the credit line for DHM data, which Klimadatastyrelsen has
// licensed under CC BY 4.0 since 16 May 2024. It is plain text because it is
// rendered by Leaflet's attribution control. Every DHM-derived view must
// show it.
const Attribution = "Indeholder data fra " + Owner + ", " + DatasetName + ", " + LicenseName

// AttributionDerived is the credit for a view CoreScope computes from DHM
// rather than shows as served: Attribution plus the statement that the data
// was changed, which clause 4 of the terms requires (#733). The terrain
// profile and the profile share card (#727) use it; the hillshade tiles are
// the agency's own rendering and use Attribution.
const AttributionDerived = Attribution + " — " + DerivedNote

// The parts of the credit, each a separate constant because each view
// renders them differently: the map credit and the profile footer link
// DatasetName and LicenseName, and only a derived view adds DerivedNote.
//
// Dataforsyningen's terms for Klimadatastyrelsen data under CC BY 4.0
// ("Vilkår for brug af data", v3.1, August 2024,
// now https://dataforsyningen.dk/terms) require the credit to name the
// data owner, name the licence and link to it, link to the specific dataset
// (or to the data overview), and state whether the data was changed (#733).
// Datafordeleren's terms for the same data ask for the same credit
// (https://datafordeler.dk/vejledning/brugervilkaar/kds-geografiske-data/,
// #1065 M0).
const (
	// Owner is the data owner the credit must name.
	Owner = "Klimadatastyrelsen"
	// DatasetName is the dataset the credit must name, and link through
	// DatasetURL.
	DatasetName = "Danmarks Højdemodel"
	// DatasetURL is that dataset as CoreScope fetches its elevations: the
	// DHM WCS product page on Datafordeleren (#1065 M2), which serves both
	// models the profile reads, DHM/Terræn (DTM) and DHM/Overflade (DSM),
	// and links the agency's terms. Dataforsyningen's /data/930 and
	// /data/928 pages are gone since the move of 2026-11-30.
	DatasetURL = "https://datafordeler.dk/dataoversigt/danmarks-hoejdemodel-dhm/dhm-wcs/"
	// HillshadeDatasetURL is the dataset the terrain hillshade's credit
	// links. The WMS overlays still come from Dataforsyningen until #1065
	// M3 moves them, which repoints this, SurfaceDatasetURL and
	// ContourDatasetURL to Datafordeleren's DHM WMS page.
	HillshadeDatasetURL = "https://dataforsyningen.dk/data/930"

	// LicenseName and LicenseURL identify the licence of DHM data. The
	// name must be shown and must link to the licence itself.
	LicenseName = "CC BY 4.0"
	LicenseURL  = "https://creativecommons.org/licenses/by/4.0/"

	// DerivedNote states that the data shown was changed. It is Danish
	// like the rest of the line, which is Dataforsyningen's own recommended
	// wording.
	DerivedNote = "data bearbejdet"
)

// Config is config.json `map.dhm`.
type Config struct {
	Enabled bool `json:"enabled"`
	// Token is the Dataforsyningen token, sent in TokenHeader: the WMS
	// overlays, the exaggerated hillshade and the orthophoto.
	Token string `json:"token"`
	// APIKey is map.datafordeler.apiKey (#1065 M2), Datafordeleren's key,
	// sent as the APIKeyParam query parameter: the WCS behind the terrain
	// profile, the predicted reach and colour by elevation. It is not part
	// of map.dhm; cmd/server fills it in from its own block, so map.dhm
	// never carries it.
	APIKey string `json:"-"`
	// Layer is the hillshade upstream (#687): "exaggerated" (default) or
	// "terrain"; see ParseHillshade.
	Layer string `json:"layer"`
	// TileRateLimitPerMin caps the hillshade tiles one client may pull
	// from upstream per minute (#682 review F3). nil: the server default;
	// 0: off.
	TileRateLimitPerMin *int `json:"tileRateLimitPerMin"`
	// Profile is the terrain profile endpoint (#681).
	Profile ProfileConfig `json:"profile"`
	// Ortho is the orthophoto base layer (#728).
	Ortho OrthoConfig `json:"ortho"`
}

// OrthoConfig is config.json `map.dhm.ortho` (#728). Off unless Enabled;
// it uses map.dhm's token, so it is also off while map.dhm is inactive.
type OrthoConfig struct {
	Enabled bool `json:"enabled"`
}

// ProfileConfig is config.json `map.dhm.profile`. A nil field takes the
// server default; cmd/server resolves and bounds every value.
type ProfileConfig struct {
	Enabled           bool     `json:"enabled"`
	MaxPathKm         *float64 `json:"maxPathKm"`
	MaxSamples        *int     `json:"maxSamples"`
	ChunkKm           *float64 `json:"chunkKm"`
	CacheEntries      *int     `json:"cacheEntries"`
	CacheTTLHours     *float64 `json:"cacheTTLHours"`
	UpstreamTimeoutMs *int     `json:"upstreamTimeoutMs"`
	RateLimitPerMin   *int     `json:"rateLimitPerMin"`
	MaxInFlight       *int     `json:"maxInFlight"`
	// Share is the /p share route with per-profile link previews (#727).
	Share ShareConfig `json:"share"`
	// Card is the share card, GET /api/terrain/profile.png (#727 M3).
	Card CardConfig `json:"card"`
	// ForeignFill fills the samples DHM does not cover from Copernicus
	// DEM GLO-30 (#738).
	ForeignFill ForeignFillConfig `json:"foreignFill"`
	// Buildings tells buildings from trees in the surface (#730).
	Buildings BuildingsConfig `json:"buildings"`
}

// CardConfig is config.json `map.dhm.profile.card` (#727 M3): how the
// share card is drawn and cached. Every field is optional.
type CardConfig struct {
	// Theme is "dark" (default: previews mostly sit on dark chat
	// backgrounds) or "light": which theme.json palette the card uses.
	Theme string `json:"theme"`
	// Names puts node names on the card (default true); false draws
	// "Node A"/"Node B". Hidden identities are never named either way.
	Names *bool `json:"names"`
	// CacheEntries bounds the rendered-card cache (default 64).
	CacheEntries *int `json:"cacheEntries"`
}

// ForeignFillConfig is config.json `map.dhm.profile.foreignFill` (#738).
// Off unless Enabled: it sends requests to a third party (the AWS Open
// Data bucket of Copernicus DEM). A nil field takes the server default;
// cmd/server resolves and bounds every value.
type ForeignFillConfig struct {
	Enabled      bool `json:"enabled"`
	BlockCacheMB *int `json:"blockCacheMB"`
	TimeoutMs    *int `json:"timeoutMs"`
}

// BuildingsConfig is config.json `map.dhm.profile.buildings` (#730 M2).
// Off unless Enabled: the classification asks a second service
// (internal/buildings), without the token. Its limits are fixed in code
// for now.
type BuildingsConfig struct {
	Enabled bool `json:"enabled"`
}

// ShareConfig is config.json `map.dhm.profile.share` (#727). Off unless
// Enabled; a nil UpstreamPerMin takes the server default.
type ShareConfig struct {
	Enabled bool `json:"enabled"`
	// UpstreamPerMin is the plan's shareUpstreamPerMin: the server-wide
	// budget of upstream profile fetches that sharing may cause.
	UpstreamPerMin *int `json:"upstreamPerMin"`
}

// Active reports whether DHM features may be offered: enabled with either
// credential. Each service needs its own platform's (Client.Serves).
func (c Config) Active() bool {
	return c.Enabled && (strings.TrimSpace(c.Token) != "" || strings.TrimSpace(c.APIKey) != "")
}

// ElevationActive reports whether the elevation features may be offered:
// enabled with the Datafordeleren key, which the WCS needs (#1065 M2).
func (c Config) ElevationActive() bool {
	return c.Enabled && strings.TrimSpace(c.APIKey) != ""
}

// Bounds is a geographic extent in degrees (WGS84).
type Bounds struct{ South, West, North, East float64 }

// Coverage is the EX_GeographicBoundingBox of the DHM layers in the public
// dhm_DAF capabilities.
var Coverage = Bounds{South: 54.4265, West: 7.99125, North: 57.778, East: 15.5995}
