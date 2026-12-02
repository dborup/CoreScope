package main

// #1030 M1 — area share links: GET /p?kommune=<code>, /p?landsdel=<code>,
// /p?dkregion=<code> and (M4) /p?postnr=<code>, the fourth /p type after
// the terrain profile (#727), the node (#811) and the packet (#812). A hash
// link such as
// #/map?kommune=0665 can only preview as the site card, because a
// link-preview crawler never sees the part after '#'; /p serves the SPA
// shell with the area's own Open Graph tags, and the handoff script in
// index.html moves a browser on to #/map?<key>=<code>.
//
// Properties, each pinned by area_share_test.go:
//   - Off unless share.areas.enabled, and DAGI itself (dagi.enabled, and
//     an asset that loads). Off, an area link is the plain site document
//     with 200, junk included, and the handoff still opens the map.
//   - The keys are the hash link's and the API's: kommune, landsdel,
//     dkregion (never region, which is the observer IATA filter, #531) and
//     postnr. Exactly one of them, once, with 1-8 ASCII digits; v once, at
//     most 64 bytes, accepted and ignored; the click-tracking keys /p
//     already ignores; anything else is a 400.
//   - postnr is previewed since #1030 M4, the postnumre being clipped to
//     land (#1032): "7620 Lemvig". A street-postcode group is one area
//     under its filter key, named by its code range ("1050–1473 København
//     K"), whichever member the link names.
//   - An unknown code is the plain site document with 404. A refused
//     request echoes nothing.
//   - The page names the area (Danish place names, English text) and
//     credits DAGI as the map does; no counts and no card in M1, so
//     og:image stays the site image. og:url is rebuilt from the parsed
//     layer and the feature's filter key, never copied from the request.
//   - The work per request is the query parse and one map lookup in the
//     layer's code index (the in-memory DAGI asset), then the document's
//     one Replacer pass. No DB, no packet store, no lock, no upstream.

import (
	"net/http"
	"net/url"
)

// areaShareParams maps each /p area key to its layer: dagiParams, the
// hash link's and the API's keys.
var areaShareParams = func() map[string]DagiLayer {
	m := make(map[string]DagiLayer, dagiLayerCount)
	for l, p := range dagiParams {
		m[p] = DagiLayer(l)
	}
	return m
}()

// areaCodeMaxLen bounds a code: kommune, region and postnummer codes have
// 4 digits and landsdel ids 6.
const areaCodeMaxLen = 8

// areaKommuneNames are the official names that "<name> Kommune" would get
// wrong (the asset carries the short names).
var areaKommuneNames = map[string]string{
	"0101": "Københavns Kommune",
	"0400": "Bornholms Regionskommune",
}

// areaShareMapClause is the description's clause before the credit.
const areaShareMapClause = "The mesh nodes in this area on the map"

// sharedArea is one parsed area link.
type sharedArea struct {
	layer DagiLayer
	code  string
}

// hasAreaShareKey reports whether q names an area: then the request is an
// area link, whatever else it carries.
func hasAreaShareKey(q url.Values) bool {
	for _, p := range dagiParams {
		if _, ok := q[p]; ok {
			return true
		}
	}
	return false
}

// parseSharedArea is the area link grammar (see the file comment).
func parseSharedArea(q url.Values) (sharedArea, bool) {
	var a sharedArea
	n := 0
	for k, vs := range q {
		if isShareTrackingParam(k) {
			continue
		}
		if len(vs) != 1 {
			return sharedArea{}, false
		}
		if k == "v" {
			if len(vs[0]) > 64 {
				return sharedArea{}, false
			}
			continue
		}
		l, ok := areaShareParams[k]
		if !ok {
			return sharedArea{}, false
		}
		a, n = sharedArea{layer: l, code: vs[0]}, n+1
	}
	return a, n == 1 && isAreaCode(a.code)
}

// isAreaCode reports whether s is 1 to areaCodeMaxLen ASCII digits.
func isAreaCode(s string) bool {
	if len(s) == 0 || len(s) > areaCodeMaxLen {
		return false
	}
	for i := 0; i < len(s); i++ {
		if s[i] < '0' || s[i] > '9' {
			return false
		}
	}
	return true
}

// areaShareIndex is the DAGI index area links are answered from: nil
// unless share.areas.enabled and DAGI is on and loads.
func (s *Server) areaShareIndex() *dagiIndex {
	if s.cfg == nil || !s.cfg.Share.Areas.Enabled {
		return nil
	}
	return s.dagiIndex()
}

// handleShareArea is /p with an area key.
func (s *Server) handleShareArea(doc *indexDoc, w http.ResponseWriter, r *http.Request) {
	idx := s.areaShareIndex()
	if idx == nil {
		doc.serveSite(w, r, http.StatusOK)
		return
	}
	a, ok := parseSharedArea(r.URL.Query())
	if !ok {
		doc.serveSite(w, r, http.StatusBadRequest)
		return
	}
	as, found := s.resolveAreaShare(idx, a, false)
	if !found {
		doc.serveSite(w, r, http.StatusNotFound)
		return
	}
	pg := areaPage(as, doc.og.siteText)
	if c := s.areaCards; c != nil {
		// #1030 M2: the card, its v from what it draws.
		c.basemap(idx) // v covers the basemap's fingerprint
		pg.Image = areaCardPath(as.layer, as.key, c.version(as.layer, as.key, as.in))
		pg.ImageAlt = areaCardAlt(as.in)
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-cache, no-store, must-revalidate")
	w.Write(doc.og.renderProfile(doc.profile, r, pg))
}

// areaSharePage is the preview text of one area without counts,
// unescaped (renderProfile escapes it through ogText); found is false for
// a code the layer does not know. site is the site name.
func areaSharePage(idx *dagiIndex, a sharedArea, site string) (ogPage, bool) {
	as, ok := resolveArea(idx, a)
	if !ok {
		return ogPage{}, false
	}
	return areaPage(as, site), true
}

// areaPage is the preview text of a resolved area. With counts (#1030 M2)
// the description says them as the card draws them; without, M1's map
// clause stands in.
func areaPage(as areaShare, site string) ogPage {
	second := areaShareMapClause
	if as.in.Counts != nil {
		second = areaCountsClause(*as.in.Counts)
	}
	parts := []string{as.kind, second, as.in.Credit}
	return ogPage{
		Title:       as.in.Name + " on " + site,
		Description: joinWithin("", parts, " · ", ogDescriptionMaxRunes),
		Path:        sharePath + "?" + dagiParams[as.layer] + "=" + as.key,
	}
}

// areaShareName is the area's name as a title says it: "Lemvig Kommune",
// "Landsdel Fyn", "Region Midtjylland" (the asset's region names already
// start with "Region"), "7620 Lemvig", and a street-postcode group by its
// code range, "1050–1473 København K" (as the DAGI control labels it).
func areaShareName(idx *dagiIndex, l DagiLayer, f *dagiFeature) string {
	switch l {
	case DagiPostnummer:
		li := &idx.layers[DagiPostnummer]
		m := li.members(f.key)
		if len(m) < 2 {
			return f.area.Code + " " + f.area.Name
		}
		return li.features[m[0]].area.Code + "–" + li.features[m[len(m)-1]].area.Code + " " + f.area.Name
	case DagiKommune:
		if f.outsideKommune {
			return f.area.Name
		}
		if n, ok := areaKommuneNames[f.area.Code]; ok {
			return n
		}
		return f.area.Name + " Kommune"
	case DagiLandsdel:
		return "Landsdel " + f.area.Name
	}
	return f.area.Name
}

// areaShareKind is the description's first clause: what the area is.
func areaShareKind(idx *dagiIndex, l DagiLayer, f *dagiFeature) string {
	switch l {
	case DagiKommune:
		if f.outsideKommune {
			return "Outside the kommune division, Denmark"
		}
		rl := &idx.layers[DagiRegion]
		if j, ok := rl.byCode[f.region]; ok {
			return "Kommune in " + rl.features[j].area.Name + ", Denmark"
		}
		return "Kommune in Denmark"
	case DagiLandsdel:
		return "Landsdel of Denmark"
	case DagiPostnummer:
		if f.grouped {
			return "Postnummer group in Denmark"
		}
		return "Postnummer in Denmark"
	}
	return "Region of Denmark"
}
