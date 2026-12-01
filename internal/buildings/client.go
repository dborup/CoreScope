package buildings

import (
	"context"
	"errors"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/meshcore-analyzer/dhm"
)

// DefaultBaseURL is GeoDanmark Vektor's entity WFS on Datafordeleren
// (#1065 M5): WFS 2.0.0 on GeoServer. Since INSPIRE – Bygninger closed on
// Dataforsyningen (2026-10-29), GeoDanmark's buildings are served only
// there, under GeoDanmark's own data model (#1065 M0 §3.5). It takes the
// server's Datafordeleren API key (map.datafordeler.apiKey) as the
// dhm.APIKeyParam query parameter: no header form is documented for API
// keys (#1065 M0 §3.2).
const DefaultBaseURL = "https://wfs.datafordeler.dk/GEODKV/GEODKV_WFS/1.0.0/WFS"

// TypeName is the layer of the current buildings.
const TypeName = "bygning_current"

// GeometryAttr is the name of bygning_current's geometry attribute, the
// first argument of the DWITHIN filter. The entity WFS exposes every
// column under its database name, and GeoDanmark's data model calls the
// geometry "geometri", as the WFS guide's own DWITHIN example does; the
// public docs do not list the layer's schema, so it is to be confirmed
// against DescribeFeatureType (#1065 M0 T12). It is the one place to
// change: a wrong name is a 400, which leaves the profile unclassified.
const GeometryAttr = "geometri"

// CRS is the only coordinate reference system the service is asked in,
// for the filter (the layer's native CRS) and for the returned geometry:
// EPSG:25832, easting first. It is also the service's default.
const CRS = "EPSG:25832"

// WFSMaxCount is the most features Datafordeleren's WFS returns for one
// request (#1065 M0 §3.5). MaxFeatures is asked for in count and stays
// within it (TestCountWithinTheWFSCap).
const WFSMaxCount = 10000

// fixedQuery is every query parameter but the filter and the key: a WFS
// 2.0 GetFeature of TypeName, GeoJSON, EPSG:25832, at most MaxFeatures
// features. The count is written from MaxFeatures, so the two cannot drift
// apart (#776 review N2). There is no startIndex: a segment is one
// request, and a corridor with more buildings than one page stays
// unclassified (Page.Truncated). The values hold only characters that
// need no escaping in a query string (TestSegmentURLDecodesToTheFixedQuery).
var fixedQuery = "service=WFS&version=2.0.0&request=GetFeature" +
	"&typeName=" + TypeName +
	"&outputFormat=application/json" +
	"&srsName=" + CRS +
	"&count=" + strconv.Itoa(MaxFeatures)

// acceptedContentTypes: GeoServer answers outputFormat=application/json
// with application/json;charset=UTF-8; the registered GeoJSON type is
// accepted too. An OGC exception report is XML and is refused by type.
var acceptedContentTypes = []string{"application/json", "application/geo+json"}

// ErrBadSegment is returned, without any request, for a Segment that is
// not Valid. It holds no caller input.
var ErrBadSegment = errors.New("buildings: segment outside the allowed shape")

// ClientOptions are the limits of the upstream client.
type ClientOptions struct {
	BaseURL string // DefaultBaseURL outside tests
	// APIKey is the Datafordeleren API key (map.datafordeler.apiKey,
	// #1065). It is appended at send time only, so no URL the package
	// returns, no cache or coalescing key and no error ever holds it.
	APIKey       string
	Timeout      time.Duration // per request, including the body
	MaxBodyBytes int           // larger responses are rejected
}

// DefaultClientOptions are the production limits, without a key (the
// server sets it). The #730 research measured 1.22 KB per INSPIRE-era
// footprint, so a full page of MaxFeatures was about 1.2 MB; the 2 MiB cap
// leaves room for complex footprints. Its densest 3 km of Aarhus C
// answered in 0.31 s; the WFS's own timing is still to be measured with
// the key (#1065 M5).
func DefaultClientOptions() ClientOptions {
	return ClientOptions{
		BaseURL:      DefaultBaseURL,
		Timeout:      5 * time.Second,
		MaxBodyBytes: 2 << 20,
	}
}

// Client fetches one segment at a time. It holds no cache and no
// concurrency limit; Fetcher adds those.
type Client struct {
	opts ClientOptions
	http *http.Client
}

// NewClient returns a client with opts. It never follows a redirect.
func NewClient(opts ClientOptions) *Client {
	return &Client{opts: opts, http: dhm.NewNoRedirectClient(opts.Timeout)}
}

// SegmentURL is the GetFeature URL for a valid segment, without the API
// key. Only the line's four decimetre integers and the allow-listed
// radius vary, and the filter is escaped by hand: digits and "." need no
// escaping, and "(", ",", " " and ")" are written as %28, %2C, %20 and
// %29. The live smoke check (#803) sends it too, with the key appended
// the same way FetchSegment does.
func (c *Client) SegmentURL(s Segment) string {
	l := s.Line
	return c.opts.BaseURL + "?" + fixedQuery +
		"&cql_filter=DWITHIN%28" + GeometryAttr + "%2CLINESTRING%28" +
		fmtDM(l[0]) + "%20" + fmtDM(l[1]) + "%2C" + fmtDM(l[2]) + "%20" + fmtDM(l[3]) +
		"%29%2C" + strconv.Itoa(s.RadiusM) + "%2Cmeters%29"
}

// fmtDM writes non-negative decimetres as metres with one decimal.
func fmtDM(v int64) string {
	return strconv.FormatInt(v/10, 10) + "." + strconv.FormatInt(v%10, 10)
}

// FetchSegment fetches and parses the footprints within the segment's
// radius of its line. Every failure is ErrBadSegment or a dhm.FetchError
// with a fixed category ("no key", "canceled", "timeout", "status 401",
// "status 500", "bad response", ...), never upstream text, a URL or the
// key: dhm.GetBody reduces net/http's *url.Error, which quotes the URL, to
// its category.
func (c *Client) FetchSegment(ctx context.Context, s Segment) (Page, error) {
	if !s.Valid() {
		return Page{}, ErrBadSegment
	}
	key := strings.TrimSpace(c.opts.APIKey)
	if key == "" {
		// Datafordeleren refuses a keyless request (401): none is sent.
		return Page{}, dhm.FetchError{Reason: "no key"}
	}
	target := c.SegmentURL(s) + "&" + dhm.APIKeyParam + "=" + url.QueryEscape(key)
	body, err := dhm.GetBody(ctx, c.http, target, "application/json", acceptedContentTypes, c.opts.MaxBodyBytes)
	if err != nil {
		return Page{}, err
	}
	page, err := Parse(body)
	if err != nil {
		return Page{}, dhm.FetchError{Reason: "bad response"}
	}
	return page, nil
}
