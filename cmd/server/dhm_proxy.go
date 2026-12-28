package main

// #680 — DHM (Danmarks Højdemodel) terrain hillshade overlay proxy.
//
// The Map and Live pages can draw the DHM terrain hillshade as an optional
// overlay. The browser requests WMS tiles from /api/map/dhm/wms; this
// handler validates the request against one fixed, allow-listed shape and
// fetches the tile through the shared DHM client (internal/dhm), which
// adds the key server-side: since #1065 the WMS overlays come from
// Datafordeleren with map.datafordeler.apiKey as the `apikey` query
// parameter, and wms/dhm_temp from Dataforsyningen with map.dhm.token in
// the `token` request header.
//
// #687: the server chooses the upstream layer (map.dhm.layer). By default
// it is the exaggerated hillshade (wms/dhm_temp); if that fails for a
// tile, the #680 terrain hillshade (Datafordeleren's DHM WMS, #1065) is
// served instead. Without map.dhm.token the terrain hillshade is used
// outright (#1065). Browsers keep requesting the #680 shape either way.
//
// #734: the browser names the overlay by id in `layers` (terrain, surface
// or contours; internal/dhm/overlay.go), and the server maps it to the
// upstream layer. terrain is the #687 chain above, and the #680 layer name
// stays its alias for one release. surface (the surface hillshade) and
// contours (2.5 m contour lines, from z14) have no fallback. Every
// overlay keeps its own cache entries and shares the one per-client
// budget and admission bound.
//
// #792: elevation (colour by height, z9–13) is no upstream layer: the
// server renders it from one WCS DTM raster per tile (internal/dhm/
// elevation.go), through the same route, gate, budget, admission, flight
// and cache.
//
// #1124 M1: elevation-raw is the same raster as raw heights (int16
// decimetres in a lossless PNG, internal/dhm/elevation_raw.go) for the
// browser to colour; it shares all of the above, under its own cache key.
//
// Security properties, each pinned by dhm_proxy_test.go and the
// internal/dhm tests:
//   - Not an open proxy. The upstream service is a constant, every client
//     parameter is checked against an exact allow-list, unknown parameters
//     are rejected, and the upstream query is rebuilt from the validated
//     tile coordinates rather than copied from the client.
//   - The token and the API key are never written to a response, an
//     error or a log line, and the token never to a URL. Failures are
//     logged by fixed category only.
//   - Upstream bodies are never forwarded unless they are a PNG within the
//     size cap; anything else becomes a transparent tile marked no-store.
//   - Bounded LRU cache (entries + bytes + TTL), a per-request timeout,
//     a concurrency limit towards upstream and coalescing of identical
//     in-flight tiles.
//   - A global admission bound on distinct cold tiles (#744): at most
//     dhmTileMaxInFlight fetch workers exist, running or queued for an
//     upstream slot. Beyond it a tile is refused at once (transparent,
//     no-store, X-CoreScope-Tile: busy) and the per-client charge is given
//     back. A client that leaves stops waiting, and the fetch stops once
//     no client waits for it, so queued work does not outlive its callers.
//   - A per-client budget for tiles that would go upstream
//     (map.dhm.tileRateLimitPerMin, #682 review F3): 429 with Retry-After
//     beyond it. Cached tiles and tiles outside Denmark are not charged.
//
// #728: with map.dhm.ortho.enabled, the same proxy also serves the Danish
// spring orthophoto as a base-map tile at /api/map/dhm/ortho/{z}/{x}/{y}
// (WMTS orto_foraar_webm, internal/dhm/ortho.go). It holds to every
// property above: the path is validated to a TileKey and nothing else, any
// query string is refused, the upstream query is rebuilt, only a decoded
// 256×256 JPEG is served, and the same coverage gate, per-client budget
// and admission bound apply. Its JPEGs live in their own cache instance,
// so they never evict hillshade tiles.
//
// #1065 M4: the orthophoto moved to Datafordeleren's WMTS on 2026-11-30.
// It is called like the WMS overlays (M3): with map.datafordeler.apiKey as
// the apikey query parameter, added by the client at send time. It is on
// only when map.dhm.ortho.enabled and the config is Active, which needs
// the key (dhm.Config.OrthoActive); map.dhm.token plays no part. A tile
// the foreign-land mask marks is answered as outside without an upstream
// request, as the browser never asks for one.
//
// The endpoints never touch SQLite.

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"image"
	"image/png"
	"log"
	"net"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/gorilla/mux"
	"github.com/meshcore-analyzer/buildings"
	"github.com/meshcore-analyzer/copdem"
	"github.com/meshcore-analyzer/dhm"
)

const (
	dhmClientPath = "/api/map/dhm/wms"
	// dhmOrthoRoute is the ortho tile route (#728) and, as the browser's
	// Leaflet URL template, the url of dhm.ortho in /api/config/client.
	dhmOrthoRoute    = "/api/map/dhm/ortho/{z}/{x}/{y}"
	dhmBrowserMaxAge = 24 * time.Hour
	// dhmFallbackMaxAge is the browser cache lifetime of a terrain tile
	// served in place of a failed exaggerated one (#687), so the browser
	// asks again soon rather than keeping a mixed map for a day.
	dhmFallbackMaxAge = 10 * time.Minute
)

// DHMConfig is config.json `map.dhm` (Config.DHM).
type DHMConfig = dhm.Config

// DatafordelerConfig is config.json `map.datafordeler` (Config.Datafordeler,
// #1065).
type DatafordelerConfig = dhm.DatafordelerConfig

// DHMClientConfig is the `dhm` block of /api/config/client. Present only
// while the proxy is active; it carries what the overlay needs and nothing
// secret.
type DHMClientConfig struct {
	Enabled bool   `json:"enabled"`
	URL     string `json:"url"`
	Layer   string `json:"layer"`
	MinZoom int    `json:"minZoom"`
	MaxZoom int    `json:"maxZoom"`
	// Profile reports whether GET /api/terrain/profile is served (#681 M4).
	// The overlay only needs map.dhm; the Path profile tool also needs
	// map.dhm.profile.enabled, so the Map page cannot infer it from
	// Enabled and must be told. No limit or parameter is published with
	// it: the endpoint validates its own request.
	Profile bool `json:"profile"`
	// Share reports whether the /p share route serves per-profile link
	// previews (#727): the profile is served and map.dhm.profile.share.
	// enabled is set. Without it the copy button hands out the plain
	// #/map?profile= link, exactly as before.
	Share bool `json:"share"`
	// Card is the share card's look as the operator set it (#727 M4),
	// so the customizer can say what a shared link's preview shows; a
	// viewer's own settings never reach the card. Present only with Share.
	Card *DHMCardClientConfig `json:"card,omitempty"`
	// PointAntenna is how the profile resolves a free map point's antenna
	// height when the request names none (#746): radio.antennaHeightsM.point,
	// else the built-in default. A point has no per-node key, so this is the
	// whole rule, and the Map page can apply a customizer point default in
	// the one request a drop makes instead of asking twice. Present only
	// with Profile.
	PointAntenna *DHMPointAntenna `json:"pointAntenna,omitempty"`
	Bounds       [2][2]float64    `json:"bounds"` // [[south, west], [north, east]]
	Attribution  string           `json:"attribution"`
	// The credit's parts (#733). Dataforsyningen's terms require the
	// credit to link both the dataset and the licence, and Leaflet's
	// attribution control is the page's, not the server's, so the link
	// targets have to reach the browser. Attribution stays the plain text
	// it always was: the page turns these two marks inside it into
	// anchors, which is why each mark travels with its URL.
	DatasetName string `json:"datasetName"`
	DatasetURL  string `json:"datasetUrl"`
	LicenseName string `json:"licenseName"`
	LicenseURL  string `json:"licenseUrl"`
	// AttributionDerived is the credit of a view computed from DHM
	// (dhm.AttributionDerived): the profile chart footer shows it, with the
	// same two marks as links. Sent so the page keeps no copy of any
	// credit string (#765).
	AttributionDerived string `json:"attributionDerived"`
	// Overlays are the DHM overlays the page may offer, by the id it puts
	// in a tile request's `layers` (#734). Layer stays the #680 value for
	// pages that predate them.
	Overlays []DHMOverlayClientConfig `json:"overlays"`
	// Ortho is present only while map.dhm.ortho.enabled is set (#728).
	Ortho *DHMOrthoClientConfig `json:"ortho,omitempty"`
	// SeaMask marks the z12 tiles no Danish layer paints (#1123): the
	// foreign mask's tiles plus those with no Danish land within
	// dhm.SeaBufferM. The overlays with skipSea request no tile it skips,
	// at any zoom; the ortho layer gets the same mask as its foreignMask.
	SeaMask *dhm.TileMask `json:"seaMask,omitempty"`
	// Fill is the foreign fill's credit (#738 M2), present only while the
	// profile is served with map.dhm.profile.foreignFill.enabled.
	Fill *DHMFillClientConfig `json:"fill,omitempty"`
	// Buildings is the building footprints' credit (#730 M3), present
	// only while the profile is served with map.dhm.profile.buildings.
	// enabled.
	Buildings *DHMBuildingsClientConfig `json:"buildings,omitempty"`
}

// DHMBuildingsClientConfig is the credit of a profile classified with
// the GeoDanmark Vektor building footprints (#730 M3, #1065 M5), in parts, from
// internal/buildings: the profile footer shows Credit (the response's
// attribution then says the same) with the DHM dataset, the footprints'
// dataset, their source (linked to GeoDanmark's terms, which ask for it)
// and the licence as links, through the same walker as the DHM credit,
// so the page keeps no copy of it. The DHM dataset and the licence are
// the dhm block's own fields. The @geodanmark handle stays text.
type DHMBuildingsClientConfig struct {
	Credit      string `json:"credit"`
	DatasetName string `json:"datasetName"`
	DatasetURL  string `json:"datasetUrl"`
	SourceName  string `json:"sourceName"`
	SourceURL   string `json:"sourceUrl"`
}

func buildingsClientConfig() *DHMBuildingsClientConfig {
	return &DHMBuildingsClientConfig{
		Credit:      buildings.AttributionDerived,
		DatasetName: buildings.DatasetName,
		DatasetURL:  buildings.DatasetURL,
		SourceName:  buildings.Source,
		SourceURL:   buildings.SourceTermsURL,
	}
}

// DHMFillClientConfig is the Copernicus DEM credit of a mixed profile
// (#738 M2), in parts, from internal/copdem: the profile panel shows
// Credit with the dataset and licence marks as links, through the same
// walker as the DHM credit, so the page keeps no copy of it. The long
// Art. 6(b) line is the profile response's attributionFill.
type DHMFillClientConfig struct {
	Credit      string `json:"credit"`
	DatasetName string `json:"datasetName"`
	DatasetURL  string `json:"datasetUrl"`
	LicenseName string `json:"licenseName"`
	LicenseURL  string `json:"licenseUrl"`
}

// DHMOverlayClientConfig is one entry of `dhm.overlays` in
// /api/config/client (#734): an overlay id, the zoom range the proxy
// serves it at, and the dataset its credit links (#733, #734 Q5). The
// credit text and the licence are the block's own: every WMS overlay is
// Klimadatastyrelsen's rendering of Danmarks Højdemodel under CC BY 4.0,
// shown as served.
type DHMOverlayClientConfig struct {
	ID          string `json:"id"`
	MinZoom     int    `json:"minZoom"`
	MaxZoom     int    `json:"maxZoom"`
	DatasetName string `json:"datasetName"`
	DatasetURL  string `json:"datasetUrl"`
	// Attribution replaces the block's credit for an overlay CoreScope
	// renders itself (#792): dhm.AttributionDerived, "data bearbejdet".
	Attribution string `json:"attribution,omitempty"`
	// LegendM are the ramp stops in metres of the elevation colours
	// (#792); the colours are --dhm-elevation-<m> in public/style.css.
	LegendM []int `json:"legendM,omitempty"`
	// Style is the ramp's id (dhm.ElevationStyle, #860), for
	// elevation-raw the encoding's (dhm.ElevationRawStyle, #1124), or for
	// an overlay with SkipSea the clip's (dhm.SeaClipVersion, #1123),
	// which the page sends as the tile's `styles`: a new ramp, encoding or
	// clip is a new tile URL, so no browser keeps showing the tile from
	// before it. Only elevation has LegendM.
	Style string `json:"style,omitempty"`
	// SkipSea marks an overlay the proxy clips to Danish land plus the
	// buffer (#1123, dhm.Overlay.SeaClipped): the page requests none of
	// its tiles that the block's seaMask skips.
	SkipSea bool `json:"skipSea,omitempty"`
}

// dhmClientOverlayIDs are the overlays offered to the page: every id the
// proxy serves (#734 M2 adds contours, from z14; #792 elevation, z9–13;
// #1124 elevation-raw, which the page uses only behind a flag until M3).
var dhmClientOverlayIDs = []string{"terrain", "surface", "contours", "elevation", "elevation-raw"}

func dhmOverlayClientConfigs() []DHMOverlayClientConfig {
	out := make([]DHMOverlayClientConfig, 0, len(dhmClientOverlayIDs))
	for _, id := range dhmClientOverlayIDs {
		o, ok := dhm.LookupOverlay(id)
		if !ok {
			continue // TestDHM734_OfferedOverlaysAreTableIDs pins that none is skipped
		}
		e := DHMOverlayClientConfig{
			ID:          o.ID,
			MinZoom:     o.MinZoom,
			MaxZoom:     o.MaxZoom,
			DatasetName: dhm.DatasetName,
			DatasetURL:  o.DatasetURL,
		}
		if o.Rendered() {
			e.Attribution = dhm.AttributionDerived
			e.Style = o.TileStyle()
		}
		if e.Style == dhm.ElevationStyle {
			for _, s := range dhm.ElevationRamp {
				e.LegendM = append(e.LegendM, s.M)
			}
		}
		out = append(out, e)
	}
	return out
}

// DHMOrthoClientConfig is `dhm.ortho` of /api/config/client (#728): what
// the orthophoto base layer needs, built from constants and the resolved
// top zoom only. Its credit parts follow #733, like the hillshade's.
type DHMOrthoClientConfig struct {
	URL         string        `json:"url"` // Leaflet URL template
	MinZoom     int           `json:"minZoom"`
	MaxZoom     int           `json:"maxZoom"`
	Bounds      [2][2]float64 `json:"bounds"` // [[south, west], [north, east]]
	Attribution string        `json:"attribution"`
	// SourceName and SourceURL are GeoDanmark's handle and the terms page
	// it must link to (#1065 M4); the page links it before the dataset.
	SourceName  string `json:"sourceName"`
	SourceURL   string `json:"sourceUrl"`
	DatasetName string `json:"datasetName"`
	DatasetURL  string `json:"datasetUrl"`
	LicenseName string `json:"licenseName"`
	LicenseURL  string `json:"licenseUrl"`
	// ForeignMask marks the z12 tiles inside Bounds that DHM does not
	// cover: Skåne, Schleswig and Rügen away from the coast (M3). The
	// base layer requests no ortho tile there, so the Esri imagery under
	// it shows and no upstream fetch is spent on another country. Since
	// #1123 it is the block's seaMask: the sea beyond the buffer is
	// skipped too, and below z12 a tile whose z12 tiles are all marked.
	ForeignMask *dhm.TileMask `json:"foreignMask"`
}

// GeoDanmarkSource is /api/config/client's geoDanmark (#1065 M6):
// GeoDanmark's credit as its terms ask for it, the handle linked to the
// terms page, as in the orthophoto block (M4), for the credit the browser
// builds itself: the Skærmkort base maps.
type GeoDanmarkSource struct {
	SourceName string `json:"sourceName"`
	SourceURL  string `json:"sourceUrl"`
}

func geoDanmarkSource() GeoDanmarkSource {
	return GeoDanmarkSource{SourceName: dhm.GeoDanmarkHandle, SourceURL: dhm.GeoDanmarkTermsURL}
}

// dhmCoverageBounds is dhm.Coverage as Leaflet bounds.
func dhmCoverageBounds() [2][2]float64 {
	c := dhm.Coverage
	return [2][2]float64{{c.South, c.West}, {c.North, c.East}}
}

// dhmOrthoClipQuery is the ortho tile URL's one accepted query (#1123):
// the sea clip's version, so a browser holds no tile from before the clip
// (or a later one) under the URL the page asks for.
const dhmOrthoClipQuery = "v=" + dhm.SeaClipVersion

func dhmOrthoClientConfig(p *dhmProxy) *DHMOrthoClientConfig {
	url := dhmOrthoRoute
	if p.seaMask != nil {
		url += "?" + dhmOrthoClipQuery
	}
	return &DHMOrthoClientConfig{
		URL:         url,
		MinZoom:     dhm.OrthoMinZoom,
		MaxZoom:     p.orthoMaxZoom,
		Bounds:      dhmCoverageBounds(),
		Attribution: dhm.OrthoAttribution,
		SourceName:  dhm.GeoDanmarkHandle,
		SourceURL:   dhm.GeoDanmarkTermsURL,
		DatasetName: dhm.OrthoDatasetName,
		DatasetURL:  dhm.OrthoDatasetURL,
		LicenseName: dhm.LicenseName,
		LicenseURL:  dhm.LicenseURL,
		ForeignMask: p.orthoMask,
	}
}

// DHMCardClientConfig is the client config's dhm.card (#727 M4): the two
// display choices of map.dhm.profile.card, resolved. Nothing else of the
// card block (its cache size) reaches the browser.
type DHMCardClientConfig struct {
	Theme string `json:"theme"` // "dark" or "light"
	Names bool   `json:"names"` // node names on the card
}

func cardClientConfig(set cardSettings) *DHMCardClientConfig {
	theme := "light"
	if set.dark {
		theme = "dark"
	}
	return &DHMCardClientConfig{Theme: theme, Names: set.names}
}

// DHMPointAntenna is a free point's antenna height without a request
// height, and its source: "operator-role" or "point-default", as in a
// profile response's antennaSource.
type DHMPointAntenna struct {
	M      float64 `json:"m"`
	Source string  `json:"source"`
}

func dhmClientConfig() *DHMClientConfig {
	return &DHMClientConfig{
		Enabled:            true,
		URL:                dhmClientPath,
		Layer:              dhm.HillshadeLayer,
		MinZoom:            dhm.MinZoom,
		MaxZoom:            dhm.MaxZoom,
		Bounds:             dhmCoverageBounds(),
		Attribution:        dhm.Attribution,
		DatasetName:        dhm.DatasetName,
		DatasetURL:         dhm.DatasetURL,
		LicenseName:        dhm.LicenseName,
		LicenseURL:         dhm.LicenseURL,
		AttributionDerived: dhm.AttributionDerived,
		Overlays:           dhmOverlayClientConfigs(),
	}
}

// dhmTileQueryParams documents the exact tile request shape for OpenAPI:
// every fixed key with its only accepted value, layers as the enum of
// overlay ids (#734), plus bbox, all required.
func dhmTileQueryParams() []paramMeta {
	fixed := dhm.TileParams()
	names := make([]string, 0, len(fixed))
	for k := range fixed {
		names = append(names, k)
	}
	sort.Strings(names)
	out := make([]paramMeta, 0, len(names)+1)
	for _, k := range names {
		if k == "layers" {
			// TileParams' layers is the #680 value, the terrain alias.
			out = append(out, paramMeta{Name: k, Type: "string", Required: true,
				Enum: append(dhm.OverlayIDs(), fixed[k]),
				Description: "the overlay id: terrain, surface, contours, elevation or elevation-raw; " + strconv.Quote(fixed[k]) +
					" is the #680 alias of terrain, accepted for one release"})
			continue
		}
		desc := "must be exactly " + strconv.Quote(fixed[k])
		if fixed[k] == "" {
			desc = "must be present and empty"
		}
		if k == "styles" {
			desc = "must be present and empty, except for layers=elevation: the ramp id from /api/config/client " +
				"dhm.overlays[].style (" + strconv.Quote(dhm.ElevationStyle) + "), or empty for one release (#860); " +
				"for layers=elevation-raw: exactly its encoding id (" + strconv.Quote(dhm.ElevationRawStyle) + ", #1124); " +
				"for terrain and surface, empty or the sea clip version dhm.overlays[].style (" + strconv.Quote(dhm.SeaClipVersion) + ", #1123)"
		}
		out = append(out, paramMeta{Name: k, Description: desc, Type: "string", Required: true})
	}
	return append(out, paramMeta{Name: "bbox", Description: "minx,miny,maxx,maxy of one EPSG:3857 tile at zoom 7-19", Type: "string", Required: true})
}

// extractDHMConfig moves map.dhm into the typed DHM field, because the
// free-form Map block is shipped verbatim by /api/config/client. The raw
// block is deleted even when it is malformed: it must never reach clients.
func (c *Config) extractDHMConfig() {
	if !liftMapBlock(c, "dhm", "terrain overlay", &c.DHM, nil) {
		return
	}
	// Every opt-in gate reads only its canonical, exact-case key (#888):
	// encoding/json matched "Enabled" case-insensitively, and a canonical
	// false must win over it.
	if c.keys == nil {
		return
	}
	d, p := &c.DHM, &c.DHM.Profile
	d.Enabled = c.keys.On("map", "dhm", "enabled")
	d.Ortho.Enabled = c.keys.On("map", "dhm", "ortho", "enabled")
	p.Enabled = c.keys.On("map", "dhm", "profile", "enabled")
	p.Share.Enabled = c.keys.On("map", "dhm", "profile", "share", "enabled")
	p.ForeignFill.Enabled = c.keys.On("map", "dhm", "profile", "foreignFill", "enabled")
	p.Buildings.Enabled = c.keys.On("map", "dhm", "profile", "buildings", "enabled")
}

// extractDatafordelerConfig moves map.datafordeler (#1065) out of the
// client-visible Map and hands its API key to the DHM config, the one
// place the key is read.
func (c *Config) extractDatafordelerConfig() {
	liftMapBlock(c, "datafordeler", "Datafordeleren services", &c.Datafordeler, nil)
	c.DHM.DatafordelerAPIKey = strings.TrimSpace(c.Datafordeler.APIKey)
}

// extractTypedMapBlocks lifts every typed block out of the client-visible
// Map: map.dhm (#680), map.datafordeler (#1065), map.heritage (#723),
// map.masts (#724), map.skraafoto (#737) and map.coverage (#941), and
// drops the tokens the client must not get (#741, #1065).
func (c *Config) extractTypedMapBlocks() {
	c.extractDHMConfig()
	c.extractDatafordelerConfig()
	c.dropServerSecrets()
	c.dropUngatedTileTokens()
	c.extractHeritageConfig()
	c.extractMastsConfig()
	c.extractSkraafotoConfig()
	c.extractCoverageConfig()
	// The exact-key reader has done its job; do not keep the document.
	c.keys = nil
}

// serverSecret is a server-only value, by its config key.
type serverSecret struct{ key, value string }

// serverSecretsOf returns the server's secrets that are set, trimmed, so an
// unpadded copy of a padded value is matched too: the DHM token
// (map.dhm.token) and the Datafordeleren API key (map.datafordeler.apiKey,
// #1065).
func serverSecretsOf(token, apiKey string) []serverSecret {
	var out []serverSecret
	for _, s := range []serverSecret{{"map.dhm.token", token}, {"map.datafordeler.apiKey", apiKey}} {
		if s.value = strings.TrimSpace(s.value); s.value != "" {
			out = append(out, s)
		}
	}
	return out
}

// peekServerSecrets returns the secrets m holds, read as
// extractTypedMapBlocks will lift them, without lifting anything: the
// config warnings that run before the lift redact them too (#1065).
func peekServerSecrets(m jsonObject) []serverSecret {
	var d DHMConfig
	var f DatafordelerConfig
	if raw, ok := m["dhm"]; ok {
		_ = decodeMapBlock(raw, &d)
	}
	if raw, ok := m["datafordeler"]; ok {
		_ = decodeMapBlock(raw, &f)
	}
	return serverSecretsOf(d.Token, f.APIKey)
}

// logf is log.Printf for a config warning that echoes operator values: an
// argument that holds a server secret is logged as a note that names the
// secret's config key, never as the value (#1065), and every other
// argument as it is.
func (c *Config) logf(format string, args ...interface{}) {
	log.Printf(format, redactSecretArgs(c.logSecrets, args)...)
}

// redactSecretArgs returns args with each one that holds one of secrets
// replaced; a list keeps its other elements.
func redactSecretArgs(secrets []serverSecret, args []interface{}) []interface{} {
	if len(secrets) == 0 {
		return args
	}
	w := secretWalker{secrets: secrets}
	redact := func(s string) (string, bool) {
		if x, ok := w.in(s); ok {
			return "(redacted: holds the " + x.key + " value)", true
		}
		return s, false
	}
	out := make([]interface{}, len(args))
	for i, a := range args {
		out[i] = a
		switch v := a.(type) {
		case []string:
			l := make([]string, len(v))
			for j, e := range v {
				l[j], _ = redact(e)
			}
			out[i] = l
		case json.RawMessage:
			if r, ok := redact(string(v)); ok {
				out[i] = r
			}
		default:
			if r, ok := redact(fmt.Sprint(v)); ok {
				out[i] = r
			}
		}
	}
	return out
}

// dropServerSecrets keeps the server's secrets, the DHM token (map.dhm.token)
// and the Datafordeleren API key (map.datafordeler.apiKey, #1065), out of
// /api/config/client, which ships operator values as written: all of map
// once the typed blocks are lifted, the legacy top-level tiles and
// mapDarkTileProvider, the free-form roles, snrThresholds, distThresholds,
// limits and externalUrls, and the free text of timestamps.customFormat,
// customizer.disabledTabs, kiosk.tour and nodes.recommendedAdverts'
// sourceName and sourceUrl (#1065 M6 review F1), and their zero-hop
// counterparts (#1773). The browser base maps take
// keys of their own (map.tiles.providers.dataforsyningen.token, #741, and
// map.tiles.providers.datafordeler.apiKey, #1065 M6, client-visible while
// their provider is on: dropUngatedTileTokens), from the same accounts, so
// the likeliest leak is a server secret pasted there; with it dropped that
// gate is off and the browser hides the provider's styles. Wherever it is,
// a value that contains a secret goes: an object member whose name or
// string value holds it is deleted, an array element blanked, and a typed
// field reset to its default (a list loses the element). Each place is
// logged by its path, with a hint where a browser key belongs when the
// place is in a keyed provider block, never with the value. The DHM proxy
// keeps both. Runs once, at load, on a config of a few kilobytes.
func (c *Config) dropServerSecrets() {
	w := secretWalker{secrets: serverSecretsOf(c.DHM.Token, c.DHM.DatafordelerAPIKey), found: func(path string, s serverSecret) {
		log.Printf("[dhm] config %s holds the %s value and was removed from the client config: %s is server-only%s", path, s.key, s.key, leakHint(path))
	}}
	if len(w.secrets) == 0 {
		return
	}
	for _, b := range []struct {
		path string
		v    interface{}
	}{{"map", c.Map}, {"tiles", c.Tiles}, {"roles", c.Roles}, {"snrThresholds", c.SnrThresholds},
		{"distThresholds", c.DistThresholds}, {"limits", c.Limits}, {"externalUrls", c.ExternalUrls}} {
		w.walk(b.v, b.path)
	}
	w.str("mapDarkTileProvider", &c.MapDarkTileProvider, "")
	if t := c.Timestamps; t != nil {
		w.str("timestamps.customFormat", &t.CustomFormat, "")
	}
	if cz := c.Customizer; cz != nil {
		cz.DisabledTabs = w.list("customizer.disabledTabs", cz.DisabledTabs)
	}
	if k := c.Kiosk; k != nil {
		k.Tour = w.list("kiosk.tour", k.Tour)
	}
	if r := c.RecommendedAdverts; r != nil {
		w.str("nodes.recommendedAdverts.sourceName", &r.SourceName, recAdvertsDefaultSource)
		w.str("nodes.recommendedAdverts.sourceUrl", &r.SourceURL, recAdvertsDefaultURL)
		// #1773: dropped, the zero-hop source falls back to the shared one;
		// its own URL never stays without its name.
		w.str("nodes.recommendedAdverts.zeroHopSourceName", &r.ZeroHopSourceName, "")
		w.str("nodes.recommendedAdverts.zeroHopSourceUrl", &r.ZeroHopSourceURL, "")
		if r.ZeroHopSourceName == "" {
			r.ZeroHopSourceURL = ""
		}
	}
}

// secretMember stands in the logged path for a member whose name holds a
// secret: the path names the place, never the value.
const secretMember = "(a member name)"

// secretWalker drops the values that hold one of secrets, and reports
// each place to found.
type secretWalker struct {
	secrets []serverSecret
	found   func(path string, s serverSecret)
}

// in returns the first secret that s contains.
func (w secretWalker) in(s string) (serverSecret, bool) {
	for _, x := range w.secrets {
		if strings.Contains(s, x.value) {
			return x, true
		}
	}
	return serverSecret{}, false
}

// report hands found the place of s. A path whose member names spell a
// secret together, as a secret with a '.' can, is reported as a member
// name, so the log line never spells it (#1065, #1083 review N2).
func (w secretWalker) report(path string, s serverSecret) {
	if _, ok := w.in(path); ok {
		path = secretMember
	}
	w.found(path, s)
}

// walk deletes from a decoded JSON value every object member whose name or
// string value holds a secret, and blanks every such array element. A
// member is deleted before the walk would enter it, so no path it reports
// spells out a secret.
func (w secretWalker) walk(v interface{}, path string) {
	if m := jsonObjectAt(v); m != nil {
		for k, e := range m {
			if s, ok := w.in(k); ok {
				delete(m, k)
				w.report(path+"."+secretMember, s)
				continue
			}
			if str, ok := e.(string); ok {
				if s, ok := w.in(str); ok {
					delete(m, k)
					w.report(path+"."+k, s)
				}
				continue
			}
			w.walk(e, path+"."+k)
		}
		return
	}
	a, _ := v.([]interface{})
	for i, e := range a {
		p := path + "[" + strconv.Itoa(i) + "]"
		if str, ok := e.(string); ok {
			if s, ok := w.in(str); ok {
				a[i] = ""
				w.report(p, s)
			}
			continue
		}
		w.walk(e, p)
	}
}

// str resets *p to def when it holds a secret.
func (w secretWalker) str(path string, p *string, def string) {
	if s, ok := w.in(*p); ok {
		*p = def
		w.report(path, s)
	}
}

// list returns l without the elements that hold a secret.
func (w secretWalker) list(path string, l []string) []string {
	out := l[:0]
	for i, e := range l {
		if s, ok := w.in(e); ok {
			w.report(path+"["+strconv.Itoa(i)+"]", s)
			continue
		}
		out = append(out, e)
	}
	return out
}

// leakHint says where a browser key belongs when path is inside a keyed
// provider block of map.tiles or the legacy tiles, in any spelling, and
// nothing elsewhere: the hint follows the place, not the secret (#1065 M6
// review F4).
func leakHint(path string) string {
	lower := strings.ToLower(path)
	for _, g := range gatedTileProviders {
		if g.leakHint == "" {
			continue
		}
		for _, block := range []string{"map.tiles.providers." + g.key, "tiles.providers." + g.key} {
			if rest, ok := strings.CutPrefix(lower, block); ok && (rest == "" || rest[0] == '.' || rest[0] == '[') {
				return ", so " + g.leakHint
			}
		}
	}
	return ""
}

// ── Proxy ──────────────────────────────────────────────────────────────────

type dhmProxyOptions struct {
	client          dhm.ClientOptions
	cacheMaxEntries int
	cacheMaxBytes   int
	cacheTTL        time.Duration
	// rateLimitPerMin is the per-client budget of upstream-bound tiles;
	// 0 is off. newDHMProxyFromConfig sets it from the config.
	rateLimitPerMin int
	trustedProxies  []*net.IPNet
	// tileMaxInFlight bounds distinct cold-tile fetches, running or
	// queued (#744); defaultDHMProxyOptions sets dhmTileMaxInFlight.
	tileMaxInFlight int
	// The ortho cache (#728), apart from the hillshade cache so large
	// JPEGs never evict hillshade tiles. Used only with map.dhm.ortho.
	orthoCacheMaxEntries int
	orthoCacheMaxBytes   int
	orthoCacheTTL        time.Duration
	// land is the land the ortho and the hillshades are clipped to
	// (#1123): dhmLandClip, the embedded DAGI regions. nil serves every
	// tile as fetched, as before #1123.
	land func() (*dhm.LandClip, error)
}

// dhmTileMaxInFlight is the shipped bound on cold-tile fetch workers
// (#744): 24x the upstream concurrency of 4, like the profile's
// maxInFlight cap is a multiple of the same budget. #734 M2 raised it from
// 64, measured with test-issue-734-dhm-overlay-budget-e2e.js: a cold
// 1920x1080 Map view with a hillshade and the contour lines on (z15) is 90
// tiles, 45 per overlay, so the usual two-overlay view fits; rare
// alignments (up to 2x54 = 108 at 1920x1080) and larger screens (2560x1440:
// up to 154) lean on the busy retry (#728 N3). Meanwhile a
// flood holds at most 96 goroutines that read no body until they have an
// upstream slot. An admitted tile waits behind at most 23 others for one
// of the 4 slots: at the slowest cold tile measured on staging (0.35 s,
// #734 T9) that is 8.4 s, inside the 10 s Timeout that bounds the wait.
const dhmTileMaxInFlight = 96

// dhmTileRateLimitDefault is the shipped per-client budget of tiles that
// miss the server cache, per minute, shared by every overlay. Sized from
// the tile ceilings of the scripted sessions in tests/dhm-tile-budget.js
// (a 1920×1080 Map, HTTP cache off, so upper bounds; every step bounded by
// the tiles its view change can touch, at a person's pace of 2.5 s per
// view, times 1.3 for flick glides the scripts leave out). One overlay
// from z8 (test-issue-681-dhm-tile-budget-e2e.js): a normal session —
// load, three zoom steps in, four pans, two out — has a ceiling of 384
// tiles in 25 s, 1198/min with the headroom: the earlier 1200 fitted one
// overlay. Two overlays, a hillshade and the contour lines, from z15
// (#734 M2, test-issue-734-dhm-overlay-budget-e2e.js): a normal session —
// two zoom steps in, four pans, two out — has a ceiling of 660 tiles in
// 22.5 s, 2288/min with the headroom, and an aggressive one 15→19→15 with
// sixteen pans a ceiling of 1692 as one burst. 2400 is the next round
// step over 2288, so a person using the map never meets it, while a
// script walking the ~97 M tiles of DHM coverage is held to 40 per second
// per address.
const dhmTileRateLimitDefault = 2400

// dhmTileRateLimitMax bounds map.dhm.tileRateLimitPerMin like
// profile.rateLimitPerMin bounds its own key (0-6000, 600x its default of
// 10): 25x the shipped tile default, comfortably under the point
// (perMin above ~6e10, where time.Minute/perMin truncates to zero) where
// the limiter would silently stop limiting (#690 review N2).
const dhmTileRateLimitMax = 60000

// dhmTileRateLimit is map.dhm.tileRateLimitPerMin: unset is the default, 0
// is off, and anything outside [0, dhmTileRateLimitMax] warns and falls
// back to the default too, like profile.rateLimitPerMin.
func dhmTileRateLimit(c dhm.Config, logf func(string, ...interface{})) int {
	if logf == nil {
		logf = log.Printf
	}
	if c.TileRateLimitPerMin == nil {
		return dhmTileRateLimitDefault
	}
	v := *c.TileRateLimitPerMin
	if v < 0 || v > dhmTileRateLimitMax {
		logf("[dhm] config map.dhm.tileRateLimitPerMin is out of range; using %d", dhmTileRateLimitDefault)
		return dhmTileRateLimitDefault
	}
	return v
}

func defaultDHMProxyOptions() dhmProxyOptions {
	return dhmProxyOptions{
		client:          dhm.DefaultClientOptions(),
		cacheMaxEntries: 2048,
		cacheMaxBytes:   64 << 20,
		cacheTTL:        24 * time.Hour,
		tileMaxInFlight: dhmTileMaxInFlight,
		// The #728 plan's proposal at ~25 KB a tile; staging measures real
		// ortho tile sizes before these are final. Aerial photos change
		// about once a year, hence the long TTL.
		orthoCacheMaxEntries: 2048,
		orthoCacheMaxBytes:   96 << 20,
		orthoCacheTTL:        7 * 24 * time.Hour,
		land:                 dhmLandClip,
	}
}

type dhmProxy struct {
	client *dhm.Client
	layer  dhm.Hillshade // configured upstream layer
	cache  *dhm.Cache[dhmCacheKey]
	// orthoCache holds ortho tiles (#728); nil while map.dhm.ortho is off,
	// and the ortho route then answers 404.
	orthoCache *dhm.Cache[dhmCacheKey]
	// orthoMask is dhm.OrthoForeignMask, built when the proxy starts so no
	// client config request pays for it (#728 M3); nil with orthoCache.
	// Since #1123 it is seaMask whenever the land clip loaded.
	orthoMask *dhm.TileMask
	// land is the DAGI land the ortho and the hillshades are clipped to
	// (#1123); seaMask is dhm.SeaTileMask of it. Both nil if the embedded
	// asset failed to load, which only a broken build can do: the layers
	// are then served unclipped, as before #1123.
	land    *dhm.LandClip
	seaMask *dhm.TileMask
	// orthoMaxZoom is the top ortho zoom served and offered:
	// map.dhm.ortho.maxZoom, resolved (#1065 M4).
	orthoMaxZoom int
	// limiter and admit are shared by every tile product: one token, one
	// fair-use budget.
	limiter *ipRateLimiter // nil: no per-client limit
	admit   *dhm.Admission // bound on cold-tile fetch workers (#744)
	now     func() time.Time
}

// dhmProduct is what a cached tile shows (#728).
type dhmProduct uint8

const (
	dhmProductTerrain      dhmProduct = iota // #680 hillshade
	dhmProductExaggerated                    // #687 hillshade
	dhmProductOrtho                          // #728 orthophoto
	dhmProductSurface                        // #734 surface hillshade
	dhmProductContours                       // #734 contour lines
	dhmProductElevation                      // #792 colour by elevation, rendered here
	dhmProductElevationRaw                   // #1124 raw heights, rendered here
)

// overlayProduct is the product an upstream overlay's tiles are, by its
// upstream layer: the terrain id is two products, one per #687 layer. The
// two rendered ids share the WCS coverage, so they are told apart by
// style (#1124): a raw tile must never be served as a coloured one.
// Every overlay in internal/dhm's table has one (TestDHM734_
// EveryOverlayHasItsOwnProduct); one without would be a programming
// error, and must not share another product's cache entries.
func overlayProduct(o dhm.Overlay) dhmProduct {
	switch o.Layer {
	case dhm.HillshadeLayer:
		return dhmProductTerrain
	case dhm.ExaggeratedHillshadeLayer:
		return dhmProductExaggerated
	case dhm.SurfaceLayer:
		return dhmProductSurface
	case dhm.ContourLayer:
		return dhmProductContours
	case dhm.TerrainCoverage:
		if o.TileStyle() == dhm.ElevationRawStyle {
			return dhmProductElevationRaw
		}
		return dhmProductElevation
	}
	panic("dhm: overlay without a cache product")
}

// name is the product in a log line that names two of them.
func (pr dhmProduct) name() string {
	switch pr {
	case dhmProductExaggerated:
		return "exaggerated"
	case dhmProductOrtho:
		return "ortho"
	case dhmProductSurface:
		return "surface"
	case dhmProductContours:
		return "contours"
	case dhmProductElevation:
		return "elevation"
	case dhmProductElevationRaw:
		return "elevation-raw"
	}
	return "terrain"
}

// tileLabel is what a log line says failed or was refused.
func (pr dhmProduct) tileLabel() string {
	switch pr {
	case dhmProductExaggerated:
		return "exaggerated hillshade tile"
	case dhmProductOrtho:
		return "ortho tile"
	case dhmProductSurface:
		return "surface hillshade tile"
	case dhmProductContours:
		return "contour tile"
	case dhmProductElevation:
		return "elevation tile"
	case dhmProductElevationRaw:
		return "raw elevation tile"
	}
	return "hillshade tile"
}

func hillshadeProduct(h dhm.Hillshade) dhmProduct {
	if h == dhm.HillshadeExaggerated {
		return dhmProductExaggerated
	}
	return dhmProductTerrain
}

// dhmCacheKey is a tile of the product it actually is, so a terrain
// fallback is never served as an exaggerated tile (#687), nor any tile as
// another product's. Clip is dhm.SeaClipVersion for a product the proxy
// clips to land (#1123), so a tile stored before the clip, or under
// another version of it, is never served as a clipped one.
type dhmCacheKey struct {
	Product dhmProduct
	Tile    dhm.TileKey
	Clip    string
}

// cacheKey is the key of tile k of product pr: clipped products carry
// the clip version while the proxy clips.
func (p *dhmProxy) cacheKey(pr dhmProduct, k dhm.TileKey) dhmCacheKey {
	ck := dhmCacheKey{Product: pr, Tile: k}
	if p.land != nil && pr.seaClipped() {
		ck.Clip = dhm.SeaClipVersion
	}
	return ck
}

// seaClipped reports whether the proxy clips the product's tiles to land
// (#1123): the orthophoto and the three hillshades. The contour lines lie
// on land, and the M0 measurement found no sea band in the elevation
// colours (their sea at 0 m is transparent already).
func (pr dhmProduct) seaClipped() bool {
	switch pr {
	case dhmProductOrtho, dhmProductTerrain, dhmProductExaggerated, dhmProductSurface:
		return true
	}
	return false
}

// newDHMProxy returns nil unless map.dhm is enabled with a Datafordeleren
// API key (#1065): an inactive proxy is not offered to clients and its
// endpoint returns 404.
func newDHMProxy(cfg dhm.Config, opts dhmProxyOptions) *dhmProxy {
	client := dhm.NewClient(cfg, opts.client)
	if client == nil {
		if cfg.Enabled {
			opts.client.Logf("[dhm] DHM moved to Datafordeleren on 2026-11-30; set map.datafordeler.apiKey (map.dhm.token is a Dataforsyningen token and is no longer enough). Features that are off: %s.", strings.Join(dhm.KeyFeatures, ", "))
		}
		return nil
	}
	layer, ok := dhm.ParseHillshade(cfg.Layer)
	if !ok {
		// The value is not echoed: it could be a misplaced token.
		opts.client.Logf(`[dhm] config map.dhm.layer must be "exaggerated" or "terrain"; using "terrain"`)
	}
	if layer == dhm.HillshadeExaggerated && strings.TrimSpace(cfg.Token) == "" {
		// #1065: wms/dhm_temp is a Dataforsyningen service; without its
		// token the terrain id is the Datafordeleren terrain hillshade.
		opts.client.Logf(`[dhm] map.dhm.layer "exaggerated" needs map.dhm.token (a Dataforsyningen token, for wms/dhm_temp); serving the terrain hillshade`)
		layer = dhm.HillshadeTerrain
	}
	p := &dhmProxy{
		client: client,
		layer:  layer,
		cache:  dhm.NewCache[dhmCacheKey](opts.cacheMaxEntries, opts.cacheMaxBytes, opts.cacheTTL),
		limiter: newIPRateLimiter("dhm", "map.dhm.tileRateLimitPerMin", opts.rateLimitPerMin,
			opts.trustedProxies, opts.client.Logf),
		admit: dhm.NewAdmission(opts.tileMaxInFlight),
		now:   opts.client.Now,
	}
	// #1065 M4: one rule for the orthophoto, the config's own (enabled and
	// the Datafordeleren key); NewClient above already refused the rest.
	foreign := dhm.OrthoForeignMask()
	if opts.land != nil {
		if land, err := opts.land(); err != nil {
			opts.client.Logf("[dhm] land clip unavailable, the sea is not clipped: %v", err)
		} else {
			sea := dhm.SeaTileMask(foreign, land)
			p.land, p.seaMask = land, &sea
		}
	}
	if cfg.OrthoActive() {
		p.orthoCache = dhm.NewCache[dhmCacheKey](opts.orthoCacheMaxEntries, opts.orthoCacheMaxBytes, opts.orthoCacheTTL)
		p.orthoMask = &foreign
		if p.seaMask != nil {
			p.orthoMask = p.seaMask
		}
		p.orthoMaxZoom = resolveOrthoMaxZoom(cfg.Ortho, opts.client.Logf)
	}
	return p
}

// resolveOrthoMaxZoom is map.dhm.ortho.maxZoom within [dhm.OrthoMinZoom,
// dhm.OrthoMaxZoom], or dhm.OrthoMaxZoom when unset or out of range; an
// out-of-range value is warned about, not echoed.
func resolveOrthoMaxZoom(c dhm.OrthoConfig, logf func(string, ...interface{})) int {
	if c.MaxZoom == nil {
		return dhm.OrthoMaxZoom
	}
	if z := *c.MaxZoom; z >= dhm.OrthoMinZoom && z <= dhm.OrthoMaxZoom {
		return z
	}
	logf("[dhm] config map.dhm.ortho.maxZoom must be %d-%d; using %d", dhm.OrthoMinZoom, dhm.OrthoMaxZoom, dhm.OrthoMaxZoom)
	return dhm.OrthoMaxZoom
}

// dhmTransparentPNG is served outside coverage and on any upstream failure,
// so the overlay stays silent instead of drawing broken tiles.
var dhmTransparentPNG = func() []byte {
	var buf bytes.Buffer
	if err := png.Encode(&buf, image.NewNRGBA(image.Rect(0, 0, 1, 1))); err != nil {
		panic(err)
	}
	return buf.Bytes()
}()

// writeDHMTile writes a PNG tile the browser may cache for maxAge; 0 is
// no-store.
func writeDHMTile(w http.ResponseWriter, data []byte, maxAge time.Duration, state string) {
	writeTileImage(w, "image/png", data, maxAge, state)
}

// writeTileImage is writeDHMTile for any image type.
func writeTileImage(w http.ResponseWriter, contentType string, data []byte, maxAge time.Duration, state string) {
	h := w.Header()
	h.Set("Content-Type", contentType)
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("X-CoreScope-Tile", state)
	if maxAge > 0 {
		h.Set("Cache-Control", "public, max-age="+strconv.Itoa(int(maxAge/time.Second)))
	} else {
		h.Set("Cache-Control", "no-store")
	}
	w.WriteHeader(http.StatusOK)
	w.Write(data)
}

func (p *dhmProxy) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	overlay, key, err := dhm.ParseTileRequest(r.URL.Query())
	if err != nil {
		writeError(w, http.StatusBadRequest, dhm.ErrBadRequest.Error())
		return
	}
	src := overlay.Resolve(p.layer) // the terrain id is the configured chain (#687)
	if !overlay.Covers(key) || p.seaOnly(overlayProduct(src), key) {
		writeDHMTile(w, dhmTransparentPNG, dhmBrowserMaxAge, "outside")
		return
	}
	// Only a tile that will go upstream is charged to the client.
	if _, cached := p.cache.Get(p.cacheKey(overlayProduct(src), key), p.now()); !cached {
		if ok, retry := p.limiter.allow(r); !ok {
			writeRateLimited(w, retry)
			return
		}
	}
	ctx := r.Context()
	data, hit, err := p.layerTile(ctx, src, key)
	if err == nil {
		writeDHMTile(w, data, dhmBrowserMaxAge, tileState("", hit))
		return
	}
	if ctx.Err() != nil {
		return // the client left: nobody to answer, nothing to log
	}
	if errors.Is(err, dhm.ErrAdmissionFull) {
		// #744: refused before any upstream work, so the charge is given
		// back, as for a refused profile (#705/#707).
		p.limiter.refund(r)
		p.client.LogRefusal(overlayProduct(overlay).tileLabel())
		writeDHMTile(w, dhmTransparentPNG, 0, "busy")
		return
	}
	fallback, hasFallback := src.Fallback()
	if !hasFallback || !dhm.FallbackEligible(err) {
		// No fallback (#734: only the exaggerated terrain has one), or a
		// timeout or a full budget: retrying on the fallback would only
		// wait again (#688 review F1).
		p.client.LogFailure(overlayProduct(src).tileLabel(), err)
		writeDHMTile(w, dhmTransparentPNG, 0, "unavailable")
		return
	}
	// #687: the exaggerated tile failed; serve the terrain tile instead.
	data, hit, fallbackErr := p.layerTile(ctx, fallback, key)
	if ctx.Err() != nil {
		return
	}
	if fallbackErr != nil {
		first, second := overlayProduct(src), overlayProduct(fallback)
		p.client.LogFailure(second.tileLabel(), dhm.FetchError{Reason: first.name() + " " + dhm.FailureReason(err) +
			", " + second.name() + " " + dhm.FailureReason(fallbackErr)})
		writeDHMTile(w, dhmTransparentPNG, 0, "unavailable")
		return
	}
	p.client.LogFallback(overlayProduct(src).tileLabel(), err)
	writeDHMTile(w, data, dhmFallbackMaxAge, tileState("fallback", hit))
}

// layerTile returns the tile of one upstream overlay, from the cache or
// upstream, and whether it was a cache hit. Only successes are cached. A
// cold tile is admitted against p.admit and waited for until ctx is done.
func (p *dhmProxy) layerTile(ctx context.Context, o dhm.Overlay, k dhm.TileKey) ([]byte, bool, error) {
	ck := p.cacheKey(overlayProduct(o), k)
	if data, ok := p.cache.Get(ck, p.now()); ok {
		return data, true, nil
	}
	data, err := p.client.FetchOverlayAdmitted(ctx, p.admit, o, k)
	if err != nil {
		return nil, false, err
	}
	if ck.Clip != "" && p.land.Classify(k) == dhm.TileCoast {
		// #1123: the flat sea relief beyond the buffer goes. The clipped
		// tile is what is cached, so a tile is clipped once.
		if data, _, err = p.land.ClipOverlay(data, k); err != nil {
			return nil, false, err
		}
	}
	p.cache.Put(ck, data, p.now())
	return data, false, nil
}

// serveOrtho serves one orthophoto tile (#728) of
// GET /api/map/dhm/ortho/{z}/{x}/{y}, with the hillshade's coverage gate,
// per-client budget and admission bound. Failures are a transparent PNG,
// which a base layer shows as the map background.
func (p *dhmProxy) serveOrtho(w http.ResponseWriter, r *http.Request) {
	if p.orthoCache == nil {
		writeError(w, http.StatusNotFound, "not found")
		return
	}
	if r.Method != http.MethodGet {
		writeError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	// No query, or exactly the clip's version (#1123): empty from pages
	// loaded before it, and from a server whose land clip did not load.
	if q := r.URL.RawQuery; q != "" && q != dhmOrthoClipQuery || r.URL.ForceQuery && q == "" {
		writeError(w, http.StatusBadRequest, dhm.ErrBadRequest.Error())
		return
	}
	v := mux.Vars(r)
	key, err := dhm.ParseOrthoTile(v["z"], v["x"], v["y"])
	if err != nil || key.Z > p.orthoMaxZoom {
		writeError(w, http.StatusBadRequest, dhm.ErrBadRequest.Error())
		return
	}
	// A masked tile (#728 M3) is never asked for by the page; nor is it
	// fetched for anyone else on the operator's key (#1065 M4).
	// #1123: below the mask zoom too, and a sea-only tile at any zoom.
	if !key.IntersectsCoverage() || p.orthoMask.Skips(key) || p.seaOnly(dhmProductOrtho, key) {
		writeDHMTile(w, dhmTransparentPNG, dhmBrowserMaxAge, "outside")
		return
	}
	ck := p.cacheKey(dhmProductOrtho, key)
	if data, ok := p.orthoCache.Get(ck, p.now()); ok {
		writeTileImage(w, orthoContentType(data), data, dhmBrowserMaxAge, "hit")
		return
	}
	// Only a tile that will go upstream is charged, from the hillshade's
	// budget: one client, one budget, whichever credential.
	if ok, retry := p.limiter.allow(r); !ok {
		writeRateLimited(w, retry)
		return
	}
	ctx := r.Context()
	data, err := p.client.FetchOrthoAdmitted(ctx, p.admit, key)
	if err == nil && ck.Clip != "" && p.land.Classify(key) == dhm.TileCoast {
		// #1123: the white no-photo area becomes transparent (a PNG); a
		// coast tile without any stays the upstream JPEG.
		data, _, err = p.land.ClipOrtho(data, key)
	}
	if err == nil {
		p.orthoCache.Put(ck, data, p.now())
		writeTileImage(w, orthoContentType(data), data, dhmBrowserMaxAge, "miss")
		return
	}
	if ctx.Err() != nil {
		return // the client left: nobody to answer, nothing to log
	}
	if errors.Is(err, dhm.ErrAdmissionFull) {
		p.limiter.refund(r)
		p.client.LogRefusal("ortho tile")
		writeDHMTile(w, dhmTransparentPNG, 0, "busy")
		return
	}
	p.client.LogFailure("ortho tile", err)
	writeDHMTile(w, dhmTransparentPNG, 0, "unavailable")
}

// seaOnly reports whether tile k of product pr lies wholly on the sea
// beyond the buffer, where the proxy clips pr to nothing (#1123): it is
// answered as outside, with no upstream fetch.
func (p *dhmProxy) seaOnly(pr dhmProduct, k dhm.TileKey) bool {
	if p.land == nil || !pr.seaClipped() {
		return false
	}
	return p.seaMask.Skips(k) || p.land.Classify(k) == dhm.TileSeaOnly
}

var pngSignature = []byte("\x89PNG\r\n\x1a\n")

// orthoContentType is a cached or fetched ortho tile's type: the upstream
// JPEG, or a clipped coast tile's PNG (#1123).
func orthoContentType(data []byte) string {
	if bytes.HasPrefix(data, pngSignature) {
		return "image/png"
	}
	return "image/jpeg"
}

// tileState is the X-CoreScope-Tile value: hit/miss, or with a prefix
// fallback/fallback-hit.
func tileState(prefix string, hit bool) string {
	switch {
	case prefix == "" && hit:
		return "hit"
	case prefix == "":
		return "miss"
	case hit:
		return prefix + "-hit"
	}
	return prefix
}

func newDHMProxyFromConfig(cfg *Config) *dhmProxy {
	if cfg == nil {
		return nil
	}
	opts := defaultDHMProxyOptions()
	opts.rateLimitPerMin = dhmTileRateLimit(cfg.DHM, opts.client.Logf)
	opts.trustedProxies = parseCIDRListQuiet(cfg.WSTrustedProxies())
	return newDHMProxy(cfg.DHM, opts)
}

func (s *Server) dhmClientConfig() *DHMClientConfig {
	if s.dhm == nil {
		return nil
	}
	c := dhmClientConfig()
	c.Profile = s.terrain != nil
	c.Share = s.terrain != nil && s.terrain.set.share.enabled
	if c.Share {
		c.Card = cardClientConfig(s.terrain.set.card)
	}
	if s.terrain != nil {
		h, src, _ := s.terrain.antenna(terrainEnd{kind: "point"}, nil)
		c.PointAntenna = &DHMPointAntenna{M: h, Source: src}
	}
	if s.dhm.orthoCache != nil {
		c.Ortho = dhmOrthoClientConfig(s.dhm)
	}
	if s.dhm.seaMask != nil {
		c.SeaMask = s.dhm.seaMask
		for i := range c.Overlays {
			if o, ok := dhm.LookupOverlay(c.Overlays[i].ID); ok {
				c.Overlays[i].SkipSea = o.SeaClipped()
				if o.SeaClipped() {
					c.Overlays[i].Style = dhm.SeaClipVersion
				}
			}
		}
	}
	if s.terrain != nil && s.terrain.fill != nil {
		c.Fill = &DHMFillClientConfig{
			Credit:      copdem.Credit,
			DatasetName: copdem.DatasetName,
			DatasetURL:  copdem.DatasetURL,
			LicenseName: copdem.LicenseName,
			LicenseURL:  copdem.LicenseURL,
		}
	}
	if s.terrain != nil && s.terrain.buildings != nil {
		c.Buildings = buildingsClientConfig()
	}
	return c
}

func (s *Server) handleDHMTile(w http.ResponseWriter, r *http.Request) {
	if s.dhm == nil {
		writeError(w, http.StatusNotFound, "not found")
		return
	}
	s.dhm.ServeHTTP(w, r)
}

// handleDHMOrtho is GET /api/map/dhm/ortho/{z}/{x}/{y} (#728): 404 unless
// map.dhm.ortho.enabled on an active map.dhm, i.e. with
// map.datafordeler.apiKey (dhm.Config.OrthoActive, #1065 M4).
func (s *Server) handleDHMOrtho(w http.ResponseWriter, r *http.Request) {
	if s.dhm == nil {
		writeError(w, http.StatusNotFound, "not found")
		return
	}
	s.dhm.serveOrtho(w, r)
}
