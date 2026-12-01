package dhm

import (
	"bytes"
	"context"
	"errors"
	"image/png"
	"net/url"
	"strings"
)

// #687 — the exaggerated hillshade.
//
// Dataforsyningen serves an exaggerated terrain hillshade from a separate
// WMS, wms/dhm_temp, that shows relief much more clearly than #680's
// dhm_terraen_skyggekort. Verified with a token: the service requires the
// token for GetCapabilities too, lists EPSG:3857, and answers the #680
// GetMap shape (1.3.0, 256×256 PNG) with a valid PNG. "temp" and "quick"
// suggest it may disappear without notice, so callers keep the terrain
// layer as a fallback.
//
// The browser request shape does not change: browsers always ask for the
// #680 tile, and the server chooses the upstream.
//
// #1065: wms/dhm_temp stays on Dataforsyningen with the map.dhm.token
// header while the terrain hillshade moved to Datafordeleren, so the
// fallback crosses platforms. Dataforsyningen lists dhm_temp as opening
// in Q1 2027 and refuses it (403) until then; every tile then falls back.
// Without map.dhm.token the server uses the terrain layer outright.

const (
	ExaggeratedWMSService     = "wms/dhm_temp"
	ExaggeratedHillshadeLayer = "quickDHM_skyggekort_terraen_overdrevet"
)

// Hillshade is an upstream hillshade layer.
type Hillshade int

const (
	HillshadeTerrain     Hillshade = iota // Datafordeleren DHM WMS / dhm_terraen_skyggekort (#680, #1065)
	HillshadeExaggerated                  // wms/dhm_temp / quickDHM_skyggekort_terraen_overdrevet (#687)
)

// ParseHillshade reads config `map.dhm.layer`: "exaggerated" (also the
// default for an empty value) or "terrain". Any other value returns
// HillshadeTerrain and false; the caller warns.
func ParseHillshade(s string) (Hillshade, bool) {
	switch s {
	case "", "exaggerated":
		return HillshadeExaggerated, true
	case "terrain":
		return HillshadeTerrain, true
	}
	return HillshadeTerrain, false
}

func (h Hillshade) String() string {
	if h == HillshadeExaggerated {
		return "exaggerated"
	}
	return "terrain"
}

// overlay is how the terrain id is fetched under layer h (#734).
func (h Hillshade) overlay() Overlay { return overlayTerrain.Resolve(h) }

func (h Hillshade) service() string { return h.overlay().Service }

func (h Hillshade) layer() string { return h.overlay().Layer }

// hillshadeQuery is the tile's GetMap query for layer h: #680's upstream
// query with only the layer changed.
func (k TileKey) hillshadeQuery(h Hillshade) url.Values {
	return k.OverlayQuery(h.overlay())
}

// FetchHillshade fetches one tile of layer h. Only a complete 256×256 PNG
// is returned; anything else is a FetchError, so the proxy, which caches
// only successes, never caches a bad tile.
func (c *Client) FetchHillshade(h Hillshade, k TileKey) ([]byte, error) {
	return c.FetchHillshadeAdmitted(context.Background(), nil, h, k)
}

// FetchHillshadeAdmitted is FetchHillshade for a waiting caller (#744): a
// new upstream call takes an adm slot first, or fails at once with
// ErrAdmissionFull, and the caller stops waiting when ctx is done
// (FetchError "canceled"/"timeout"). The shared call stops once no
// caller waits for it any more, which removes queued work.
func (c *Client) FetchHillshadeAdmitted(ctx context.Context, adm *Admission, h Hillshade, k TileKey) ([]byte, error) {
	return c.FetchOverlayAdmitted(ctx, adm, h.overlay(), k)
}

// checkTilePNG accepts data only if it decodes completely as a TileSize ×
// TileSize PNG (#695). A body without the PNG signature is "non-image
// response"; one with it that is truncated, corrupt (any chunk CRC, the
// zlib stream, a missing IEND) or the wrong size is "invalid image".
//
// The signature alone let truncated bodies (#684) through, and the IHDR
// alone (image.DecodeConfig) still does: it sits in the first 33 bytes.
// So the whole image is decoded. DecodeConfig runs first so a body that
// declares a huge image is rejected before the decoder allocates its
// pixels; after it, the decode allocates at most one 256×256 image.
// BenchmarkCheckTilePNG measures about 0.8 ms and 315 KB of short-lived
// allocations per ~52 KB tile (Apple M5), paid only on an upstream fetch
// that already took a network round trip; cache hits are not re-checked.
func checkTilePNG(data []byte) error {
	if !bytes.HasPrefix(data, pngSignature) {
		return FetchError{"non-image response"}
	}
	cfg, err := png.DecodeConfig(bytes.NewReader(data))
	if err != nil || cfg.Width != TileSize || cfg.Height != TileSize {
		return FetchError{"invalid image"}
	}
	if _, err := png.Decode(bytes.NewReader(data)); err != nil {
		return FetchError{"invalid image"}
	}
	return nil
}

// FallbackEligible reports whether err from the exaggerated layer may be
// answered with the terrain layer (#687): the upstream answered with a
// non-200 status, a wrong content type, a non-PNG body or a PNG that does
// not decode as a 256×256 tile (#695), or the connection failed. A timeout
// or a full concurrency budget (busy) is not eligible: a second attempt
// would wait on the same budget for another Timeout (#688 review F1).
// Neither is an oversize response or a request we refused.
func FallbackEligible(err error) bool {
	var fe FetchError
	if !errors.As(err, &fe) {
		return false
	}
	switch fe.Reason {
	case "transport", "read", "unexpected content type", "non-image response", "invalid image":
		return true
	}
	code, ok := strings.CutPrefix(fe.Reason, "status ")
	return ok && code != ""
}

// LogFallback logs, throttled like LogFailure and by category only, that
// what failed and the terrain layer was served instead.
func (c *Client) LogFallback(what string, err error) {
	c.logThrottled("[dhm] upstream %s failed (%s); served terrain fallback", what, FailureReason(err))
}
