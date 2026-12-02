// Package dhm is CoreScope's server-side access to Danmarks Højdemodel (DHM),
// Klimadatastyrelsen's data, served by Datafordeleren and Dataforsyningen.
//
// DHM needs a personal key, so browsers never talk to it. The server
// validates every request against an exact allow-list and fetches upstream
// through one shared Client that adds the key. The package holds what every
// DHM feature needs exactly once:
//
//   - Config: the operator's `map.dhm` block (enabled, token, layer,
//     tile rate limit, terrain profile, orthophoto), plus the
//     Datafordeleren API key from `map.datafordeler.apiKey` (#1065).
//   - Client: the upstream HTTP client. Datafordeleren's services (the
//     WMS overlays, #1065 M3; the elevation WCS, M2; the orthophoto WMTS,
//     M4), each on its own host, take the API key as the `apikey` query
//     parameter, the only way that platform accepts one; the client adds
//     it last, at send time, so no cache key, coalescing key, error or log
//     line holds it. Dataforsyningen's services take the map.dhm.token in
//     the `token` request header (its recommended method), never in a URL.
//     The client also enforces the timeout, the global concurrency limit,
//     request coalescing and response checks, and it never follows
//     redirects.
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
// the orthophoto base-map tile (#728, a WMTS on Datafordeleren since
// #1065 M4) in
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
// Klimadatastyrelsen's terms for its data under CC BY 4.0 ("Vilkår for
// brug af data", v3.1, August 2024, https://dataforsyningen.dk/terms; on
// Datafordeleren https://datafordeler.dk/vejledning/brugervilkaar/kds-geografiske-data/)
// require the credit to name the data
// owner, name the licence and link to it, link to the specific dataset (or
// to the data overview), and state whether the data was changed (#733).
const (
	// Owner is the data owner the credit must name.
	Owner = "Klimadatastyrelsen"
	// DatasetName is the dataset the credit must name, and link through
	// DatasetURL.
	DatasetName = "Danmarks Højdemodel"
	// DatasetURL is the dataset's page on Datafordeleren, which serves
	// DHM since Dataforsyningen closed its DHM services on 2026-11-30
	// (#1065; the old dataforsyningen.dk/data/930 is a 404). It covers
	// DHM/Terræn and DHM/Overflade, the WMS and the WCS, under the same
	// licence and owner.
	DatasetURL = "https://datafordeler.dk/dataoversigt/danmarks-hoejdemodel-dhm/"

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
	// Token is a Dataforsyningen token (#1065): since 2026-11-30 it only
	// serves wms/dhm_temp (the exaggerated hillshade) and the Skråfoto
	// search. The orthophoto moved to Datafordeleren too (#1065 M4) and
	// needs map.datafordeler.apiKey, not this token. The token is optional;
	// without it the terrain id is served from the terrain hillshade.
	Token string `json:"token"`
	// DatafordelerAPIKey is config.json `map.datafordeler.apiKey`
	// (DatafordelerConfig), copied in by the server when it loads the
	// config: the key of Datafordeleren, which serves DHM now (#1065).
	// It is not part of the map.dhm block.
	DatafordelerAPIKey string `json:"-"`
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
// since #1065 M4 it is on Datafordeleren's WMTS with the Datafordeleren
// API key (map.datafordeler.apiKey; map.dhm.token plays no part), so it is
// also off while map.dhm is inactive (Config.OrthoActive).
type OrthoConfig struct {
	Enabled bool `json:"enabled"`
	// MaxZoom lowers the top zoom served and offered (#1065 M4): nil is
	// OrthoMaxZoom; cmd/server bounds it to [OrthoMinZoom, OrthoMaxZoom].
	// Datafordeleren publishes the tile matrices only in capabilities
	// behind the key, so an operator whose service stops lower can say so.
	MaxZoom *int `json:"maxZoom"`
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

// DatafordelerConfig is config.json `map.datafordeler` (#1065): the
// server-only API key of an IT-system on Datafordeleren. It is never sent
// to a browser.
type DatafordelerConfig struct {
	APIKey string `json:"apiKey"`
}

// Active reports whether DHM features may be offered: enabled with a
// Datafordeleren API key (#1065). map.dhm.token alone is no longer enough.
func (c Config) Active() bool {
	return c.Enabled && strings.TrimSpace(c.DatafordelerAPIKey) != ""
}

// OrthoActive reports whether the orthophoto base layer (#728) may be
// offered: map.dhm.ortho.enabled on an Active config. Since #1065 M4 the
// orthophoto is a Datafordeleren service, so this is Active's rule (the
// API key) and nothing else; map.dhm.token plays no part.
func (c Config) OrthoActive() bool {
	return c.Ortho.Enabled && c.Active()
}

// KeyFeatures lists, in one place, every feature that needs
// map.datafordeler.apiKey (#1065) and is therefore off while Active is
// false. The startup line names all of them. Profile sharing (/p and its
// card, map.dhm.profile.share) is served from the terrain profile, so it
// is off with it.
var KeyFeatures = []string{
	"the DHM overlays",
	"the terrain profile",
	"profile sharing",
	"the predicted reach from DHM",
	"colour by elevation",
	"the orthophoto",
	"the building classification",
}

// Bounds is a geographic extent in degrees (WGS84).
type Bounds struct{ South, West, North, East float64 }

// Coverage is the EX_GeographicBoundingBox of the DHM layers in the public
// dhm_DAF capabilities.
var Coverage = Bounds{South: 54.4265, West: 7.99125, North: 57.778, East: 15.5995}
