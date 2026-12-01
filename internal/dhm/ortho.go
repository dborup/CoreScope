package dhm

import (
	"bytes"
	"context"
	"image/jpeg"
	"net/url"
	"strconv"
)

// #728 M2 — the Danish spring orthophoto as a base-map tile.
//
// Upstream, from the public GetCapabilities of orto_foraar_webm_DAF (WMTS
// 1.0.0), as recorded in the #728 research: layer orto_foraar_webm, style
// default, tile matrix set DFD_GoogleMapsCompatible (EPSG:3857, 256 px,
// Leaflet's own grid), image/jpeg, tile matrices 0–20. A GetTile without a
// credential is refused, so it goes through this Client like the hillshade.
//
// #1065 M4: Dataforsyningen closed orto_foraar_webm_DAF on 2026-11-30. The
// same layer now runs on Datafordeleren's WMTS, below DefaultWMTSBaseURL,
// with Datafordeleren's API key. Its product page documents this GetTile
// with the same keys and values, and the owner's key test (2026-12-01)
// answered 200 image/jpeg (35 KB) for the z14 tile of the smoke site and
// listed the matrix set DFD_GoogleMapsCompatible. Its capabilities need
// the key, so the zoom range 0–20 of the old service is kept, and an
// operator can lower the top zoom (OrthoConfig.MaxZoom).
//
// The query is never taken from the capabilities' ResourceURL template. It
// is rebuilt here, KVP against DefaultWMTSBaseURL, from a validated TileKey.
//
// The temporary quickorto service (wms/orto_foraar_temp) is deliberately
// not used: unlike #687 it would add nothing.

const (
	// OrthoWMTSService is the orthophoto path below DefaultWMTSBaseURL
	// (#1065 M4): register GeoDanmarkOrto, service orto_foraar_webm,
	// version 1.0.0, method WMTS.
	OrthoWMTSService   = "GeoDanmarkOrto/orto_foraar_webm/1.0.0/WMTS"
	OrthoLayer         = "orto_foraar_webm"
	OrthoTileMatrixSet = "DFD_GoogleMapsCompatible"
	// OrthoMinZoom matches the hillshade's floor; OrthoMaxZoom is the
	// service's last tile matrix.
	OrthoMinZoom = 7
	OrthoMaxZoom = 20
)

// The orthophoto credit (#728), in the style of the DHM credit (#733): the
// tiles are shown as served, so there is no DerivedNote. The wording
// follows the DHM credit's "Indeholder data fra <owner>, <dataset>,
// <licence>" form.
//
// #1065 M4, checked 2026-12-01: Dataforsyningen's /data/981 is a 404 since
// the move. The dataset link is now the WMTS's product page on
// Datafordeleren, which links GeoDanmark's terms. Those terms
// (GeoDanmarkTermsURL) license the data under CC BY 4.0 and ask: "Du
// krediterer GeoDanmark ved at skrive @geodanmark, hvor du skal linke til
// denne side", so the handle is in the line and links that page.
const (
	// OrthoOwner is the data owner the credit names.
	OrthoOwner = "GeoDanmark"
	// OrthoDatasetName is the dataset the credit names.
	OrthoDatasetName = "Ortofoto forår"
	// OrthoDatasetURL is the dataset's product page on Datafordeleren.
	OrthoDatasetURL = "https://datafordeler.dk/dataoversigt/geodanmark-ortofoto/ortofoto-foraar-web-mercator-wmts/"
	// OrthoAttribution is the plain-text credit line of the orthophoto
	// base layer. Its licence is LicenseName / LicenseURL.
	OrthoAttribution = "Indeholder data fra " + OrthoOwner + " (" + GeoDanmarkHandle + "), " + OrthoDatasetName + ", " + LicenseName
)

// GeoDanmark's credit, as its terms ask for it: the handle, linked to the
// terms page. The orthophoto and the building footprints (#730) use it.
const (
	GeoDanmarkHandle   = "@geodanmark"
	GeoDanmarkTermsURL = "https://www.geodanmark.dk/home/vejledninger/vilkaar-for-data-anvendelse/"
)

// orthoParams are the fixed keys of the upstream GetTile query; the tile
// keys tilematrix, tilerow and tilecol are added from a TileKey.
var orthoParams = map[string]string{
	"service":       "WMTS",
	"request":       "GetTile",
	"version":       "1.0.0",
	"layer":         OrthoLayer,
	"style":         "default",
	"tilematrixset": OrthoTileMatrixSet,
	"format":        "image/jpeg",
}

// maxTileCoordLen bounds a z/x/y path segment: 2^20 has 7 digits.
const maxTileCoordLen = 7

// ParseOrthoTile validates the z, x and y of a browser ortho tile request
// (#728: the path /api/map/dhm/ortho/{z}/{x}/{y}). Each must be a plain
// decimal number with no sign, space or leading zero, z within
// [OrthoMinZoom, OrthoMaxZoom], and x and y within the zoom's grid. Any
// deviation is ErrBadRequest.
func ParseOrthoTile(z, x, y string) (TileKey, error) {
	var v [3]int
	for i, s := range [3]string{z, x, y} {
		n, ok := tileCoord(s)
		if !ok {
			return TileKey{}, ErrBadRequest
		}
		v[i] = n
	}
	k := TileKey{Z: v[0], X: v[1], Y: v[2]}
	if k.Z < OrthoMinZoom || k.Z > OrthoMaxZoom {
		return TileKey{}, ErrBadRequest
	}
	if n := 1 << k.Z; k.X >= n || k.Y >= n {
		return TileKey{}, ErrBadRequest
	}
	return k, nil
}

// tileCoord parses a canonical non-negative decimal: strconv.Itoa(n) == s.
func tileCoord(s string) (int, bool) {
	if len(s) == 0 || len(s) > maxTileCoordLen {
		return 0, false
	}
	n, err := strconv.Atoi(s)
	if err != nil || n < 0 || strconv.Itoa(n) != s {
		return 0, false
	}
	return n, true
}

// OrthoQuery is the tile's upstream GetTile query, rebuilt from the
// validated key. The live smoke check (#803) sends it too.
func (k TileKey) OrthoQuery() url.Values {
	q := url.Values{}
	for key, v := range orthoParams {
		q.Set(key, v)
	}
	q.Set("tilematrix", strconv.Itoa(k.Z))
	q.Set("tilerow", strconv.Itoa(k.Y))
	q.Set("tilecol", strconv.Itoa(k.X))
	return q
}

// orthoQueryCheck accepts q only if it is exactly the OrthoQuery of a tile
// ParseOrthoTile accepts, so Client.Get cannot send any other request to
// the ortho service: no other layer, format, tile matrix set or parameter.
func orthoQueryCheck(q url.Values) error {
	free, err := ExactQuery(q, orthoParams, "tilematrix", "tilerow", "tilecol")
	if err != nil {
		return err
	}
	_, err = ParseOrthoTile(free["tilematrix"], free["tilecol"], free["tilerow"])
	return err
}

// FetchOrthoAdmitted fetches one orthophoto tile like
// FetchHillshadeAdmitted fetches a hillshade tile (#744): a new upstream
// call takes an adm slot first, or fails at once with ErrAdmissionFull,
// and the caller stops waiting when ctx is done. Only a complete 256×256
// JPEG is returned; anything else is a FetchError, so the proxy, which
// caches only successes, never caches a bad tile.
func (c *Client) FetchOrthoAdmitted(ctx context.Context, adm *Admission, k TileKey) ([]byte, error) {
	data, err := c.get(ctx, adm, OrthoWMTSService, k.OrthoQuery(), []string{"image/jpeg"})
	if err != nil {
		return nil, err
	}
	if err := checkTileJPEG(data); err != nil {
		return nil, err
	}
	return data, nil
}

var jpegSOI = []byte{0xff, 0xd8, 0xff}

// checkTileJPEG is checkTilePNG for JPEG (#695): a body without the JPEG
// start-of-image marker is "non-image response"; one with it that does
// not decode completely as a TileSize × TileSize JPEG is "invalid image".
// DecodeConfig runs first so a body that declares a huge image is
// rejected before the decoder allocates its pixels. BenchmarkCheckTileJPEG
// measures about 1.0 ms and 126 KB of short-lived allocations per ~23 KB
// tile (i7-1260P; checkTilePNG is 1.6 ms there), paid only on an upstream
// fetch that already took a network round trip; cache hits are not
// re-checked.
func checkTileJPEG(data []byte) error {
	if !bytes.HasPrefix(data, jpegSOI) {
		return FetchError{"non-image response"}
	}
	cfg, err := jpeg.DecodeConfig(bytes.NewReader(data))
	if err != nil || cfg.Width != TileSize || cfg.Height != TileSize {
		return FetchError{"invalid image"}
	}
	if _, err := jpeg.Decode(bytes.NewReader(data)); err != nil {
		return FetchError{"invalid image"}
	}
	return nil
}
