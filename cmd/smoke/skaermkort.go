package main

import (
	"math"
	"net/url"
	"strconv"
	"strings"
)

// The Skærmkort WMS request, as the browser builds it (#1065 M6,
// #1081 review F2): public/map-tile-providers.js gives Leaflet's WMS layer
// the base URL <service>?apikey=<key>, the layer and 512 px tiles with
// zoomOffset -1, and Leaflet appends the GetMap parameters in its own
// order and the tile's EPSG:3857 box last. skaermkortURL reproduces that
// string exactly; test-fixtures/skaermkort-wms-url-1065.json holds what the
// browser requested, and both sides assert it, so the two cannot drift.

// skaermkortService is the Datafordeleren WMS of the Skærmkort layers.
const skaermkortService = "https://wms.datafordeler.dk/Dkskaermkort/topo_skaermkort/1.0.0/wms"

// skaermkortLayer is the standard Skærmkort; the grå and dæmpet variants
// are dtk_skaermkort_graa and dtk_skaermkort_daempet.
const skaermkortLayer = "dtk_skaermkort"

// skaermkortZoom is the tile zoom of the probe: the browser's 512 px tiles
// have zoomOffset -1, so map zoom siteZoom asks tiles of zoom siteZoom-1.
const skaermkortZoom = siteZoom - 1

// skaermkortTileSize is the WMS tile edge in pixels.
const skaermkortTileSize = 512

// webMercatorHalfWorld is half the EPSG:3857 world width in metres
// (π × the WGS 84 radius).
const webMercatorHalfWorld = math.Pi * 6378137

// skaermkortURL is the GetMap URL of tile z/x/y (the browser's 512 px tile
// grid) of layer, with key as the apikey parameter.
func skaermkortURL(key, layer string, z, x, y int) string {
	res := 2 * webMercatorHalfWorld / math.Exp2(float64(z))
	minX := -webMercatorHalfWorld + float64(x)*res
	maxY := webMercatorHalfWorld - float64(y)*res
	box := []string{formatMetres(minX), formatMetres(maxY - res), formatMetres(minX + res), formatMetres(maxY)}
	edge := strconv.Itoa(skaermkortTileSize)
	return skaermkortService + "?apikey=" + encodeURIComponent(key) +
		"&service=WMS&request=GetMap&layers=" + encodeURIComponent(layer) +
		"&styles=&format=image%2Fpng&transparent=FALSE&version=1.3.0" +
		"&width=" + edge + "&height=" + edge + "&crs=EPSG%3A3857&bbox=" + strings.Join(box, ",")
}

// formatMetres is the shortest decimal that parses back to v, like
// JavaScript's Number toString for these magnitudes.
func formatMetres(v float64) string { return strconv.FormatFloat(v, 'f', -1, 64) }

// encodeURIComponent is JavaScript's: everything but A-Z a-z 0-9 - _ . ! ~ * ' ( )
// is percent-escaped, a space as %20.
func encodeURIComponent(s string) string {
	s = strings.ReplaceAll(url.QueryEscape(s), "+", "%20")
	for _, r := range []struct{ from, to string }{{"%21", "!"}, {"%27", "'"}, {"%28", "("}, {"%29", ")"}, {"%2A", "*"}} {
		s = strings.ReplaceAll(s, r.from, r.to)
	}
	return s
}
