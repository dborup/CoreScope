package buildings

// #1065 M5 — the footprints come from GeoDanmark Vektor's entity WFS on
// Datafordeleren (bygning_current, WFS 2.0, GeoServer) with the server's
// Datafordeleren API key as the apikey query parameter. Every test talks
// to an httptest fake of the WFS; no real key, no network.

import (
	"context"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"reflect"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/meshcore-analyzer/dhm"
)

// TestFetchSegmentSendsTheAPIKeyLastAndOnce: the key travels once, as
// apikey, after every fixed parameter and the filter, query-escaped; never
// as a header.
func TestFetchSegmentSendsTheAPIKeyLastAndOnce(t *testing.T) {
	const key = "k+y/with&odd=chars"
	var got *http.Request
	srv, _ := fakeOGC(t, func(w http.ResponseWriter, r *http.Request) {
		got = r
		answer(200, "application/json", fc(goodFeature, ``))(w, r)
	})
	opts := DefaultClientOptions()
	opts.BaseURL, opts.APIKey = srv.URL, "  "+key+"  "
	if _, err := NewClient(opts).FetchSegment(context.Background(), dokk1Segment(t)); err != nil {
		t.Fatal(err)
	}
	q := got.URL.Query()
	if v := q[dhm.APIKeyParam]; len(v) != 1 || v[0] != key {
		t.Fatalf("apikey %q, want the trimmed key once", v)
	}
	if !strings.HasSuffix(got.URL.RawQuery, "&apikey="+url.QueryEscape(key)) {
		t.Fatalf("apikey is not last: %s", got.URL.RawQuery)
	}
	for k, vs := range got.Header {
		for _, v := range vs {
			if strings.Contains(v, key) {
				t.Fatalf("key in header %s", k)
			}
		}
	}
}

// TestFetchSegmentWithoutKeyNeverCallsUpstream: Datafordeleren answers
// 401 to a keyless request, so the client does not send one.
func TestFetchSegmentWithoutKeyNeverCallsUpstream(t *testing.T) {
	srv, hits := fakeOGC(t, answer(200, "application/json", fc(goodFeature, ``)))
	for _, key := range []string{"", "   "} {
		opts := DefaultClientOptions()
		opts.BaseURL, opts.APIKey = srv.URL, key
		_, err := NewClient(opts).FetchSegment(context.Background(), dokk1Segment(t))
		wantReason(t, err, "no key")
	}
	if hits.Load() != 0 {
		t.Fatalf("%d upstream requests without a key", hits.Load())
	}
}

// TestFetchSegmentRefusedKeyIsACategory: a refused, expired or not yet
// active key (401, Datafordeleren's answer; 403 the legacy host's) and a
// server error are fixed categories. Neither the error nor its text holds
// the key or anything upstream said.
func TestFetchSegmentRefusedKeyIsACategory(t *testing.T) {
	for _, c := range []struct {
		status int
		ct     string
		body   string
	}{
		{401, "text/plain", "invalid apikey " + testAPIKey},
		{403, "application/xml", "<ServiceException>Unauthorized access " + testAPIKey + "</ServiceException>"},
		{500, "text/html", "<h1>secret " + testAPIKey + "</h1>"},
	} {
		t.Run(fmt.Sprint(c.status), func(t *testing.T) {
			srv, hits := fakeOGC(t, func(w http.ResponseWriter, r *http.Request) {
				if c.status == 401 {
					w.Header().Set("WWW-Authenticate", "Bearer")
				}
				answer(c.status, c.ct, []byte(c.body))(w, r)
			})
			_, err := testClient(srv.URL).FetchSegment(context.Background(), dokk1Segment(t))
			wantReason(t, err, fmt.Sprintf("status %d", c.status))
			if strings.Contains(err.Error(), testAPIKey) || strings.Contains(fmt.Sprintf("%#v", err), testAPIKey) {
				t.Fatal("error carries the key")
			}
			if hits.Load() != 1 {
				t.Fatalf("%d requests, want 1 (no retry)", hits.Load())
			}
		})
	}
}

// TestFetchSegmentTransportErrorHoldsNoKey: net/http's *url.Error quotes
// the URL, key and all; the client reduces it to a category first.
func TestFetchSegmentTransportErrorHoldsNoKey(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	addr := ln.Addr().String()
	ln.Close() // nothing listens there any more: connection refused
	_, err = testClient("http://"+addr+"/WFS").FetchSegment(context.Background(), dokk1Segment(t))
	wantReason(t, err, "transport")
	if strings.Contains(fmt.Sprintf("%v %#v", err, err), testAPIKey) {
		t.Fatal("transport error carries the key")
	}
}

// TestSegmentURLNeverHoldsTheKey: SegmentURL is what the smoke check
// prints and what the coalescing and cache keys could be built from; it
// never holds the key, whatever the options carry.
func TestSegmentURLNeverHoldsTheKey(t *testing.T) {
	c := testClient(DefaultBaseURL)
	if u := c.SegmentURL(dokk1Segment(t)); strings.Contains(u, testAPIKey) || strings.Contains(u, "apikey") {
		t.Fatalf("SegmentURL holds the key: %s", u)
	}
	if strings.Contains(dokk1Segment(t).key().String(), testAPIKey) {
		t.Fatal("cache key holds the key")
	}
}

// TestCountWithinTheWFSCap: Datafordeleren's WFS returns at most
// WFSMaxCount (10 000) features per request; MaxFeatures is asked for in
// count and must stay within it, or the service would cut the page short
// without the parser noticing from count alone.
func TestCountWithinTheWFSCap(t *testing.T) {
	if WFSMaxCount != 10000 {
		t.Fatalf("WFSMaxCount %d", WFSMaxCount)
	}
	if MaxFeatures < 1 || MaxFeatures > WFSMaxCount {
		t.Fatalf("MaxFeatures %d outside 1..%d", MaxFeatures, WFSMaxCount)
	}
	u, _ := url.Parse(testClient(DefaultBaseURL).SegmentURL(dokk1Segment(t)))
	if got := u.Query().Get("count"); got != fmt.Sprint(MaxFeatures) {
		t.Fatalf("count %q", got)
	}
	if u.Query().Has("startIndex") || u.Query().Has("startindex") {
		t.Fatal("the client pages: one request per segment is the contract")
	}
}

// geoServerFC is a GeoServer WFS 2.0 GetFeature answer in
// outputFormat=application/json: totalFeatures, numberMatched,
// numberReturned, timeStamp and a named CRS around the features.
func geoServerFC(features []string, total, matched string) []byte {
	return []byte(`{"type":"FeatureCollection","features":[` + strings.Join(features, ",") +
		`],"totalFeatures":` + total + `,"numberMatched":` + matched + `,"numberReturned":` + fmt.Sprint(len(features)) +
		`,"timeStamp":"2026-12-01T10:00:00.000Z","crs":{"type":"name","properties":{"name":"urn:ogc:def:crs:EPSG::25832"}}}`)
}

// gdkFeature is a bygning_current feature as the entity WFS serves it: a
// GeoDanmark id, the geometry attribute named, 3D positions (GeoDanmark
// measures buildings in 3D) and GeoDanmark properties, a height among
// them or not.
func gdkFeature(id int, typ, coords, props string) string {
	return fmt.Sprintf(`{"type":"Feature","id":"bygning_current.%d","geometry":{"type":%q,"coordinates":%s},"geometry_name":%q,"properties":{%s}}`,
		id, typ, coords, GeometryAttr, props)
}

// sq3 is sq with a z of z metres on every position.
func sq3(e, n int, z string) string {
	return fmt.Sprintf(`[[%d,%d,%s],[%d,%d,%s],[%d,%d,%s],[%d,%d,%s],[%d,%d,%s]]`,
		e, n, z, e+10, n, z, e+10, n+10, z, e, n+10, z, e, n, z)
}

// TestParseGeoDanmarkSchema maps the GeoDanmark schema to the footprint
// the classification uses: only the 2D outline is read. The z of a 3D
// position, a height attribute (present, null or missing) and every other
// property are ignored, so a footprint with any of them is the footprint
// without them: the profile's heights stay the DSM's and the DTM's.
func TestParseGeoDanmarkSchema(t *testing.T) {
	want, err := Parse(fc(featureJSON("Polygon", `[`+sq(575400, 6223800)+`]`), ``))
	if err != nil {
		t.Fatal(err)
	}
	for name, f := range map[string]string{
		"3D, height":         gdkFeature(1, "Polygon", `[`+sq3(575400, 6223800, "31.7")+`]`, `"bygningstype":"Bygning","bygning_hoejde":12.4`),
		"3D, null height":    gdkFeature(2, "Polygon", `[`+sq3(575400, 6223800, "31.7")+`]`, `"bygningstype":"Bygning","bygning_hoejde":null`),
		"3D, no height":      gdkFeature(3, "Polygon", `[`+sq3(575400, 6223800, "0")+`]`, `"bygningstype":"Bygning"`),
		"2D, no properties":  gdkFeature(4, "Polygon", `[`+sq(575400, 6223800)+`]`, ``),
		"3D multi, no props": gdkFeature(5, "MultiPolygon", `[[`+sq3(575400, 6223800, "5")+`]]`, ``),
	} {
		t.Run(name, func(t *testing.T) {
			got, err := Parse(geoServerFC([]string{f}, "1", "1"))
			if err != nil {
				t.Fatal(err)
			}
			if !reflect.DeepEqual(got, want) {
				t.Fatalf("page %+v, want %+v", got, want)
			}
		})
	}
}

// TestParseGeoServerCounts: totalFeatures may be a count or "unknown";
// numberMatched over the page marks it truncated, as does a full page of
// MaxFeatures without numberMatched. A missing geometry is skipped.
func TestParseGeoServerCounts(t *testing.T) {
	f := gdkFeature(1, "Polygon", `[`+sq3(575400, 6223800, "3")+`]`, ``)
	noGeom := `{"type":"Feature","id":"bygning_current.9","geometry":null,"properties":{}}`
	for _, c := range []struct {
		name             string
		body             []byte
		footprints, skip int
		truncated        bool
	}{
		{"complete", geoServerFC([]string{f, f}, "2", "2"), 2, 0, false},
		{"total unknown", geoServerFC([]string{f}, `"unknown"`, "1"), 1, 0, false},
		{"more matched", geoServerFC([]string{f}, "1500", "1500"), 1, 0, true},
		{"no geometry", geoServerFC([]string{f, noGeom}, "2", "2"), 1, 1, false},
	} {
		t.Run(c.name, func(t *testing.T) {
			p, err := Parse(c.body)
			if err != nil {
				t.Fatal(err)
			}
			if len(p.Footprints) != c.footprints || p.Skipped != c.skip || p.Truncated != c.truncated {
				t.Fatalf("page %d footprints, skipped %d, truncated %v", len(p.Footprints), p.Skipped, p.Truncated)
			}
		})
	}
	full := make([]string, MaxFeatures)
	for i := range full {
		full[i] = f
	}
	body := []byte(`{"type":"FeatureCollection","features":[` + strings.Join(full, ",") + `],"totalFeatures":"unknown"}`)
	if p, err := Parse(body); err != nil || !p.Truncated {
		t.Fatalf("full page without numberMatched: %v truncated %v", err, p.Truncated)
	}
}

// TestFetchSegmentTruncatedAtTheCap: a corridor with more buildings than
// count is one truncated page; the client asks no second page, and the
// segment stays unclassified (Page.usable), as before.
func TestFetchSegmentTruncatedAtTheCap(t *testing.T) {
	f := gdkFeature(1, "Polygon", `[`+sq3(575400, 6223800, "3")+`]`, ``)
	full := make([]string, MaxFeatures)
	for i := range full {
		full[i] = f
	}
	var hits atomic.Int32
	srv, _ := fakeOGC(t, func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		answer(200, "application/json;charset=UTF-8", geoServerFC(full, "12000", "12000"))(w, r)
	})
	p, err := testClient(srv.URL).FetchSegment(context.Background(), dokk1Segment(t))
	if err != nil {
		t.Fatal(err)
	}
	if !p.Truncated || p.usable() || hits.Load() != 1 {
		t.Fatalf("truncated %v usable %v hits %d", p.Truncated, p.usable(), hits.Load())
	}
}

// TestDokk1AsGeoServerParsesTheSame: the checked-in Dokk1 cell, rewritten
// into GeoServer's WFS shape with a z on every position and GeoDanmark
// properties, is the same page as the original: equivalent buildings give
// the same footprints, so the same classification.
func TestDokk1AsGeoServerParsesTheSame(t *testing.T) {
	orig := readFixture(t, "dokk1_cell.json")
	want, err := Parse(orig)
	if err != nil {
		t.Fatal(err)
	}
	got, err := Parse(asGeoServer(t, orig))
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatal("the GeoServer-shaped Dokk1 cell parses to other footprints")
	}
}

// asGeoServer rewrites an OGC API Features page into a GeoServer WFS one:
// a z of 42.5 on every position, GeoDanmark ids and properties.
func asGeoServer(t testing.TB, body []byte) []byte {
	t.Helper()
	var doc struct {
		Features []struct {
			Geometry struct {
				Type        string          `json:"type"`
				Coordinates json.RawMessage `json:"coordinates"`
			} `json:"geometry"`
		} `json:"features"`
	}
	if err := json.Unmarshal(body, &doc); err != nil {
		t.Fatal(err)
	}
	features := make([]string, len(doc.Features))
	for i, f := range doc.Features {
		var c interface{}
		if err := json.Unmarshal(f.Geometry.Coordinates, &c); err != nil {
			t.Fatal(err)
		}
		c3, err := json.Marshal(addZ(c))
		if err != nil {
			t.Fatal(err)
		}
		features[i] = gdkFeature(i, f.Geometry.Type, string(c3), `"bygningstype":"Bygning","metode_3d":"Tagkant"`)
	}
	n := fmt.Sprint(len(features))
	return geoServerFC(features, n, n)
}

// addZ appends 42.5 to every position (an array of numbers).
func addZ(v interface{}) interface{} {
	a, ok := v.([]interface{})
	if !ok {
		return v
	}
	if len(a) > 0 {
		if _, isNum := a[0].(float64); isNum {
			return append(append([]interface{}(nil), a...), 42.5)
		}
	}
	out := make([]interface{}, len(a))
	for i := range a {
		out[i] = addZ(a[i])
	}
	return out
}

// TestParseRealWFSAnswer: a real answer of Datafordeleren's WFS (3
// bygning_current features, captured 2026-12-01 with outputFormat=
// application/json, srsName=EPSG:25832 and the DWITHIN filter of a
// segment; no key in it) goes through the production path, FetchSegment
// over a fake of the WFS: geometry attribute "geometri", Polygons with a
// z on every position, and no height attribute. It parses to the three
// footprints with nothing skipped; the answer was captured with count=3
// of 214 matches, so it is (correctly) marked truncated.
func TestParseRealWFSAnswer(t *testing.T) {
	body := readFixture(t, "wfs_bygning_current.json")
	if strings.Contains(string(body), dhm.APIKeyParam) {
		t.Fatal("fixture mentions the API key parameter")
	}
	var raw struct {
		Features []struct {
			Geometry     struct{ Type string }
			GeometryName string `json:"geometry_name"`
			Properties   map[string]json.RawMessage
		}
	}
	if err := json.Unmarshal(body, &raw); err != nil {
		t.Fatal(err)
	}
	if len(raw.Features) != 3 {
		t.Fatalf("fixture holds %d features, want 3", len(raw.Features))
	}
	for i, f := range raw.Features {
		if f.GeometryName != GeometryAttr || f.Geometry.Type != "Polygon" {
			t.Fatalf("feature %d: geometry %q %q", i, f.GeometryName, f.Geometry.Type)
		}
		for k := range f.Properties {
			if strings.Contains(strings.ToLower(k), "hoejde") || strings.Contains(strings.ToLower(k), "height") {
				t.Fatalf("feature %d has a height attribute %q", i, k)
			}
		}
	}

	srv, _ := fakeOGC(t, answer(200, "application/json;charset=UTF-8", body))
	page, err := testClient(srv.URL).FetchSegment(context.Background(), dokk1Segment(t))
	if err != nil {
		t.Fatal(err)
	}
	if len(page.Footprints) != 3 || !page.Truncated || page.Skipped != 0 {
		t.Fatalf("page: %d footprints, truncated %v, skipped %d", len(page.Footprints), page.Truncated, page.Skipped)
	}
	direct, err := Parse(body)
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(page, direct) {
		t.Fatal("FetchSegment and Parse disagree on the real answer")
	}
}
