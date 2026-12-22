package main

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"sort"
	"strings"
	"testing"
	"time"
)

// #1111 M2a: per-hour hub-collapsed edge count (hubEdges, lifted),
// openings[], the from/to range and indexFrom.
//
// Window arithmetic: propTestNow is 12:00 UTC, so GetPropagation(24) has
// buckets[i] = 13:00 of the day before + i hours and buckets[23] = 12:00.

// propM2aHour is the time inside window bucket i of a 24-hour window.
func propM2aHour(i int) time.Time {
	return propTestNow.Add(time.Duration(i-23) * time.Hour)
}

// propM2aNodes returns n unrelated long pairs for set: "a<set><i>" at
// lat 50 and "b<set><i>" 222 km + set*55.6 km north of it.
func propM2aNodes(set, n int) []nodeInfo {
	out := make([]nodeInfo, 0, 2*n)
	for i := 0; i < n; i++ {
		out = append(out, propNode(fmt.Sprintf("a%x%02x", set, i), "repeater", 50.0),
			propNode(fmt.Sprintf("b%x%02x", set, i), "repeater", 52.0+float64(set)*0.5))
	}
	return out
}

// propM2aPair is pair i of set as hop prefixes.
func propM2aPair(set, i int) [2]string {
	return [2]string{fmt.Sprintf("A%X%02X", set, i), fmt.Sprintf("B%X%02X", set, i)}
}

type propM2aFeed struct {
	s  *PacketStore
	r  *propResolver
	id int
}

// edges adds txPer flood transmissions per pair at `at`, one long hop each.
func (f *propM2aFeed) edges(at time.Time, txPer int, pairs ...[2]string) {
	for _, p := range pairs {
		for k := 0; k < txPer; k++ {
			f.id++
			f.s.prop.addTx(f.r, propTx(f.id, RouteFlood, at, propObs("x", `["`+p[0]+`","`+p[1]+`"]`)))
		}
	}
}

// set adds pairs 0..n-1 of set.
func (f *propM2aFeed) set(at time.Time, txPer, set, n int) {
	for i := 0; i < n; i++ {
		f.edges(at, txPer, propM2aPair(set, i))
	}
}

// Plan: a star of 6 edges around one node gives Yh 0; five unrelated edges
// give Yh 5; two hubs are both dropped (a third, smaller one is not).
func TestPropagation_HubCollapse_1111(t *testing.T) {
	nodes := propM2aNodes(0, 5)
	star := propNode("c000", "repeater", 50.0)
	hub2 := propNode("c100", "repeater", 52.0) // 222 km from c000
	hub3 := propNode("c200", "repeater", 50.0)
	nodes = append(nodes, star, hub2, hub3)
	for i := 0; i < 6; i++ {
		nodes = append(nodes, propNode(fmt.Sprintf("d0%02x", i), "repeater", 52.0), propNode(fmt.Sprintf("d1%02x", i), "repeater", 50.0))
	}
	for i := 0; i < 2; i++ {
		nodes = append(nodes, propNode(fmt.Sprintf("d2%02x", i), "repeater", 52.0))
	}
	// equal degrees: c300 (50) - c400 (52), c300 - d300 (52), c400 - d400
	// (50), c500 (50) - d500 / d501 (52)
	nodes = append(nodes, propNode("c300", "repeater", 50.0), propNode("c400", "repeater", 52.0), propNode("c500", "repeater", 50.0),
		propNode("d300", "repeater", 52.0), propNode("d400", "repeater", 50.0), propNode("d500", "repeater", 52.0), propNode("d501", "repeater", 52.0))
	s, r := propTestStore(nodes, nil)
	f := &propM2aFeed{s: s, r: r}

	// bucket 5: a star of 6 around c000
	for i := 0; i < 6; i++ {
		f.edges(propM2aHour(5), 2, [2]string{"C000", fmt.Sprintf("D0%02X", i)})
	}
	// bucket 10: five unrelated edges
	f.set(propM2aHour(10), 2, 0, 5)
	// bucket 15: c000 (3 leaves + c100), c100 (3 leaves + c000), c200 (2
	// leaves) and 2 unrelated edges: dropping c000 and c100 leaves 2 + 2.
	for i := 0; i < 3; i++ {
		f.edges(propM2aHour(15), 1, [2]string{"C000", fmt.Sprintf("D0%02X", i)}, [2]string{"C100", fmt.Sprintf("D1%02X", i)})
	}
	f.edges(propM2aHour(15), 1, [2]string{"C000", "C100"}, [2]string{"C200", "D200"}, [2]string{"C200", "D201"})
	f.set(propM2aHour(15), 1, 0, 2)
	// bucket 20: c300, c400 and c500 all have degree 2; the smaller keys
	// c300 and c400 are dropped, leaving c500's 2 edges (dropping c400 and
	// c500 would leave 1).
	f.edges(propM2aHour(20), 1, [2]string{"C300", "C400"}, [2]string{"C300", "D300"}, [2]string{"C400", "D400"},
		[2]string{"C500", "D500"}, [2]string{"C500", "D501"})

	b := s.GetPropagation(24).Buckets
	for _, c := range []struct{ i, edges, hub int }{{5, 6, 0}, {10, 5, 5}, {15, 11, 4}, {20, 5, 2}} {
		if b[c.i].Edges != c.edges || b[c.i].HubEdges != c.hub {
			t.Errorf("bucket %d: edges %d hubEdges %d, want %d / %d", c.i, b[c.i].Edges, b[c.i].HubEdges, c.edges, c.hub)
		}
	}
	if b[5].Lifted || !b[10].Lifted {
		t.Errorf("lifted: star %v (want false), unrelated %v (want true)", b[5].Lifted, b[10].Lifted)
	}
}

// Plan: a persistent edge and a hidden edge count toward neither Yh nor
// openings, and the hidden node's key and name are absent from the JSON
// (also of a from/to request on the opening).
func TestPropagation_HubCollapseIgnoresPersistentAndHidden_1111(t *testing.T) {
	nodes := append(propM2aNodes(0, 5),
		propNode("e100", "repeater", 50.0), propNode("e200", "repeater", 53.6), // persistent, 400 km
		propNode("f100", "repeater", 50.0), propNode("f200", "repeater", 55.8)) // hidden, 645 km
	s, r := propTestStore(nodes, nil)
	s.config = &Config{NodeBlacklist: []string{propKey("f200")}}
	f := &propM2aFeed{s: s, r: r}
	for d := 1; d <= 7; d++ {
		f.edges(propTestNow.Add(-time.Duration(d)*24*time.Hour), 1, [2]string{"E100", "E200"})
	}
	// bucket 20: 4 unrelated + persistent + hidden, 14 packets
	f.set(propM2aHour(20), 2, 0, 4)
	f.edges(propM2aHour(20), 3, [2]string{"E100", "E200"}, [2]string{"F100", "F200"})
	resp := s.GetPropagation(24)
	h := resp.Buckets[20]
	if h.UniquePackets != 14 || h.Edges != 5 || h.PersistentEdges != 1 || h.HubEdges != 4 || h.Lifted {
		t.Fatalf("persistent or hidden edge counted toward Yh: %+v", h)
	}
	if len(resp.Openings) != 0 {
		t.Fatalf("openings from persistent/hidden edges: %+v", resp.Openings)
	}
	// A fifth unrelated edge lifts the hour; the opening still holds only
	// the 5 unrelated edges, and its maxKm is theirs, not 400 or 645 km.
	f.edges(propM2aHour(20), 1, propM2aPair(0, 4))
	resp = s.GetPropagation(24)
	if h := resp.Buckets[20]; h.HubEdges != 5 || !h.Lifted {
		t.Fatalf("bucket 20: %+v", h)
	}
	if len(resp.Openings) != 1 || resp.Openings[0].DistinctEdges != 5 || resp.Openings[0].MaxKm > 230 {
		t.Fatalf("openings: %+v", resp.Openings)
	}
	h20 := propM2aHour(20).Truncate(time.Hour)
	ranged := s.GetPropagationRange(int32(h20.Unix()/3600), int32(h20.Unix()/3600))
	for _, x := range []PropagationResponse{resp, ranged} {
		js, _ := json.Marshal(x)
		if strings.Contains(string(js), propKey("f200")) || strings.Contains(strings.ToLower(string(js)), "n-f200") {
			t.Fatalf("hidden node in the JSON: %s", js)
		}
	}
	if ranged.WithheldEdges != 1 || len(ranged.Openings) != 1 || ranged.Openings[0].DistinctEdges != 5 {
		t.Fatalf("range on the opening: withheld %d, openings %+v", ranged.WithheldEdges, ranged.Openings)
	}
}

// Plan: 9 packets / 5 Yh -> not lifted; 10 / 4 -> not lifted; 10 / 5 ->
// lifted. Both >= boundaries are pinned.
func TestPropagation_LiftedThresholds_1111(t *testing.T) {
	nodes := append(propM2aNodes(0, 5), propM2aNodes(1, 5)...)
	nodes = append(nodes, propM2aNodes(2, 5)...)
	s, r := propTestStore(nodes, nil)
	f := &propM2aFeed{s: s, r: r}
	f.set(propM2aHour(3), 1, 0, 5) // 5 packets, 5 edges
	f.edges(propM2aHour(3), 4, propM2aPair(0, 0))
	f.set(propM2aHour(9), 2, 1, 4) // 8 packets, 4 edges
	f.edges(propM2aHour(9), 2, propM2aPair(1, 0))
	f.set(propM2aHour(15), 2, 2, 5) // 10 packets, 5 edges
	b := s.GetPropagation(24).Buckets
	for _, c := range []struct {
		i, pk, hub int
		lifted     bool
	}{{3, 9, 5, false}, {9, 10, 4, false}, {15, 10, 5, true}} {
		if g := b[c.i]; g.UniquePackets != c.pk || g.HubEdges != c.hub || g.Lifted != c.lifted {
			t.Errorf("bucket %d: %d packets / %d Yh lifted=%v, want %d / %d %v", c.i, g.UniquePackets, g.HubEdges, g.Lifted, c.pk, c.hub, c.lifted)
		}
	}
	rules := s.GetPropagation(24).Rules
	if rules.LiftedMinPackets != 10 || rules.LiftedMinHubEdges != 5 || rules.HubDrop != 2 || rules.OpeningGapHours != 2 {
		t.Fatalf("rules: %+v", rules)
	}
}

// Plan: a 2-hour gap merges, a 3-hour gap splits, and openings at the
// window's start and end are clipped to it.
func TestPropagation_OpeningPeriods_1111(t *testing.T) {
	nodes := append(propM2aNodes(0, 6), propM2aNodes(1, 5)...)
	nodes = append(nodes, propM2aNodes(2, 5)...)
	s, r := propTestStore(nodes, nil)
	f := &propM2aFeed{s: s, r: r}
	for _, i := range []int{-1, 0, 1} { // starts before the window
		f.set(propM2aHour(i), 2, 0, 5)
	}
	f.edges(propM2aHour(1), 2, propM2aPair(0, 5)) // peak: 6 edges, 12 packets
	f.set(propM2aHour(4), 2, 1, 5)                // 2 h gap (2, 3): merged
	f.set(propM2aHour(8), 2, 2, 5)                // 3 h gap (5, 6, 7): split
	f.set(propM2aHour(9), 3, 2, 5)                // same Yh, more packets: the peak
	f.set(propM2aHour(10), 3, 2, 5)               // a full tie: the earlier hour stays the peak
	f.set(propTestNow, 2, 0, 5)                   // the current hour, bucket 23

	resp := s.GetPropagation(24)
	hr := func(i int) string { return propM2aHour(i).Truncate(time.Hour).Format(time.RFC3339) }
	want := []PropagationOpening{
		{Start: hr(0), End: hr(4), Hours: 5, PeakHour: hr(1), PeakPackets: 12, PeakHubEdges: 6, DistinctEdges: 11, MaxKm: 278},
		{Start: hr(8), End: hr(10), Hours: 3, PeakHour: hr(9), PeakPackets: 15, PeakHubEdges: 5, DistinctEdges: 5, MaxKm: 333.6},
		{Start: hr(23), End: hr(23), Hours: 1, PeakHour: hr(23), PeakPackets: 10, PeakHubEdges: 5, DistinctEdges: 5, MaxKm: 222.4},
	}
	if g, w := fmt.Sprintf("%+v", resp.Openings), fmt.Sprintf("%+v", want); g != w {
		t.Fatalf("openings:\n got %s\nwant %s", g, w)
	}
	// A range that cuts the first opening clips it to the range.
	from, to := int32(propM2aHour(1).Unix()/3600), int32(propM2aHour(3).Unix()/3600)
	got := s.GetPropagationRange(from, to).Openings
	if len(got) != 1 || got[0].Start != hr(1) || got[0].End != hr(1) || got[0].DistinctEdges != 6 {
		t.Fatalf("range-clipped opening: %+v", got)
	}
}

// Plan: from/to as an alternative to hours. Whole UTC hours, inclusive,
// within the last s.propMaxHours() hours (#1258: 744 without a config;
// TestPropagationHistory_HoursClamp_1258 covers retention.packetDays), to
// >= from; anything else is 400. The lists
// hold only edges with an hour inside the range.
func TestPropagation_FromToRange_1111(t *testing.T) {
	nodes := propM2aNodes(0, 4)
	s, r := propTestStore(nodes, nil)
	f := &propM2aFeed{s: s, r: r}
	f.edges(propTestNow.Add(-10*time.Hour), 1, propM2aPair(0, 0)) // before the range
	f.edges(propTestNow.Add(-2*time.Hour), 1, propM2aPair(0, 1))  // inside
	f.edges(propTestNow.Add(-2*time.Hour), 1, propM2aPair(0, 2))  // inside and after
	f.edges(propTestNow, 1, propM2aPair(0, 2))                    //
	f.edges(propTestNow, 1, propM2aPair(0, 3))                    // after only
	srv := &Server{store: s}
	get := func(q string) (*httptest.ResponseRecorder, PropagationResponse) {
		rec := httptest.NewRecorder()
		srv.handleAnalyticsPropagation(rec, httptest.NewRequest(http.MethodGet, "/api/analytics/propagation?"+q, nil))
		var resp PropagationResponse
		if rec.Code == 200 {
			if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
				t.Fatalf("%s: %v", q, err)
			}
		}
		return rec, resp
	}
	at := func(d time.Duration) string { return url.QueryEscape(propTestNow.Add(d).Format(time.RFC3339)) }
	rec, resp := get("from=" + at(-3*time.Hour) + "&to=" + at(-time.Hour))
	if rec.Code != 200 {
		t.Fatalf("valid range: %d %s", rec.Code, rec.Body.String())
	}
	if resp.Hours != 3 || len(resp.Buckets) != 3 || resp.From != "2026-12-04T09:00:00Z" || resp.To != "2026-12-04T11:00:00Z" ||
		resp.Buckets[0].Hour != resp.From || resp.Buckets[2].Hour != resp.To {
		t.Fatalf("range window: hours %d from %q to %q buckets %d", resp.Hours, resp.From, resp.To, len(resp.Buckets))
	}
	if resp.Buckets[1].UniquePackets != 2 || resp.Buckets[1].Edges != 2 {
		t.Fatalf("bucket 10:00: %+v", resp.Buckets[1])
	}
	if len(resp.TopEdges) != 2 || propEdgeOf(resp, resp.TopEdges, "a000", "b000") != nil || propEdgeOf(resp, resp.TopEdges, "a003", "b003") != nil ||
		propEdgeOf(resp, resp.TopEdges, "a001", "b001") == nil || propEdgeOf(resp, resp.TopEdges, "a002", "b002") == nil || resp.WithheldEdges != 0 {
		t.Fatalf("lists not filtered to the range: %+v (withheld %d)", resp.TopEdges, resp.WithheldEdges)
	}
	// hours= still works and echoes its window.
	if _, resp := get("hours=24"); resp.Hours != 24 || resp.From != "2026-12-03T13:00:00Z" || resp.To != "2026-12-04T12:00:00Z" || len(resp.TopEdges) != 4 {
		t.Fatalf("hours=24: %d %q %q %d", resp.Hours, resp.From, resp.To, len(resp.TopEdges))
	}
	// the oldest valid from: 335 hours before the current hour
	if rec, resp := get("from=" + at(-335*time.Hour) + "&to=" + at(0)); rec.Code != 200 || resp.Hours != 336 {
		t.Fatalf("336-hour range: %d %d", rec.Code, resp.Hours)
	}
	for _, q := range []string{
		"from=" + at(-time.Hour) + "&to=" + at(-3*time.Hour),            // to < from
		"from=" + at(-propMaxHours*time.Hour) + "&to=" + at(-time.Hour), // older than the window
		"from=" + at(-time.Hour) + "&to=" + at(time.Hour),               // in the future
		"from=" + at(-90*time.Minute) + "&to=" + at(-time.Hour),         // not a whole hour
		"from=" + at(-3*time.Hour) + "&to=2026-12-04T11:00:00.5Z",       // fraction
		"from=yesterday&to=" + at(-time.Hour),                           // not RFC3339
		"from=" + at(-3*time.Hour),                                      // to missing
		"to=" + at(-time.Hour),                                          // from missing
		"hours=24&from=" + at(-3*time.Hour) + "&to=" + at(-time.Hour),   // both forms
	} {
		if rec, _ := get(q); rec.Code != http.StatusBadRequest {
			t.Errorf("%s: %d, want 400", q, rec.Code)
		}
	}
}

// Review N1: persistence (and the suspect rule) are judged over the 14 days
// ending now, also for a from/to range in the past. An edge seen on each of
// the last 7 days is persistent now, so a 1-hour range 5 days back must list
// it as persistent, not in topEdges.
func TestPropagation_FromToPersistenceJudgedAtNow_1111(t *testing.T) {
	nodes := propM2aNodes(0, 1)
	s, r := propTestStore(nodes, nil)
	f := &propM2aFeed{s: s, r: r}
	for d := 0; d < 7; d++ {
		f.edges(propTestNow.Add(-time.Duration(d)*24*time.Hour), 1, propM2aPair(0, 0))
	}
	h := propTestNow.Add(-5 * 24 * time.Hour).Format(time.RFC3339)
	resp := s.GetPropagationRange(int32(propTestNow.Add(-5*24*time.Hour).Unix()/3600), int32(propTestNow.Add(-5*24*time.Hour).Unix()/3600))
	if resp.From != h || len(resp.PersistentEdges) != 1 || len(resp.TopEdges) != 0 || resp.Buckets[0].PersistentEdges != 1 {
		t.Fatalf("range %s: persistent %d top %d bucket.persistent %d, want 1/0/1", h, len(resp.PersistentEdges), len(resp.TopEdges), resp.Buckets[0].PersistentEdges)
	}
}

// Review N2: from/to must be in Z; another offset is rejected with a clear 400.
func TestPropagation_FromToRejectsNonUTC_1111(t *testing.T) {
	s, _ := propTestStore(propM2aNodes(0, 1), nil)
	srv := &Server{store: s}
	loc := time.FixedZone("CET", 3600)
	from := propTestNow.Add(-3 * time.Hour).In(loc).Format(time.RFC3339)
	to := propTestNow.Add(-time.Hour).Format(time.RFC3339)
	rec := httptest.NewRecorder()
	srv.handleAnalyticsPropagation(rec, httptest.NewRequest(http.MethodGet, "/api/analytics/propagation?from="+url.QueryEscape(from)+"&to="+url.QueryEscape(to), nil))
	if rec.Code != http.StatusBadRequest || !strings.Contains(rec.Body.String(), "UTC") {
		t.Fatalf("+01:00 offset: %d %s, want 400 mentioning UTC", rec.Code, rec.Body.String())
	}
	rec = httptest.NewRecorder()
	srv.handleAnalyticsPropagation(rec, httptest.NewRequest(http.MethodGet, "/api/analytics/propagation?from="+url.QueryEscape(propTestNow.Add(-3*time.Hour).Format(time.RFC3339))+"&to="+url.QueryEscape(to), nil))
	if rec.Code != 200 {
		t.Fatalf("Z range: %d %s", rec.Code, rec.Body.String())
	}
}

// Plan: indexFrom is the oldest hour the index holds data for (any
// transmission it classified, long or not), null before the first, and at
// most the ring's length back.
func TestPropagation_IndexFrom_1111(t *testing.T) {
	s, r := propTestStore(propBaseNodes(), nil)
	if resp := s.GetPropagation(24); resp.IndexFrom != nil {
		t.Fatalf("empty index: indexFrom %q", *resp.IndexFrom)
	}
	if js, _ := json.Marshal(s.GetPropagation(24)); !strings.Contains(string(js), `"indexFrom":null`) {
		t.Fatalf("indexFrom not null: %s", js)
	}
	// A partial load: the store holds 3 days; its oldest is a direct packet.
	s.prop.addTx(r, propTx(1, RouteFlood, propTestNow.Add(-time.Hour), propObs("x", `["A1B2","C3D4"]`)))
	s.prop.addTx(r, propTx(2, RouteDirect, propTestNow.Add(-72*time.Hour+15*time.Minute), propObs("x", `["E5F6"]`)))
	s.prop.addTx(r, propTx(3, RouteFlood, propTestNow.Add(-48*time.Hour), propObs("x", `["E5F6","A1B2"]`)))
	if got := s.GetPropagation(24).IndexFrom; got == nil || *got != "2026-12-01T12:00:00Z" {
		t.Fatalf("indexFrom after a 3-day load: %v", got)
	}
	// A live observation of an older transmission moves it back.
	old := propTx(4, RouteFlood, propTestNow.Add(-100*time.Hour))
	o := propObs("x", `["E5F6"]`)
	old.Observations = append(old.Observations, o)
	s.prop.addObs(r, old, o, nil)
	if got := s.GetPropagation(24).IndexFrom; got == nil || *got != "2026-11-30T08:00:00Z" {
		t.Fatalf("indexFrom after an older live observation: %v", got)
	}
	// Older than the ring: clipped to the ring's first hour.
	s.prop.addTx(r, propTx(5, RouteFlood, propTestNow.Add(-40*24*time.Hour), propObs("x", `["E5F6"]`)))
	want := time.Unix((propTestNow.Unix()/3600-propRingHours+1)*3600, 0).UTC().Format(time.RFC3339)
	if got := s.GetPropagation(24).IndexFrom; got == nil || *got != want {
		t.Fatalf("indexFrom past the ring: %v, want %s", got, want)
	}
}

// Every emitted field of the M2a types is documented, and the route
// documents from/to.
func TestPropagation_OpenAPIDocumentsM2a_1111(t *testing.T) {
	schemas := propagationSchemas()
	for name, v := range map[string]interface{}{
		"PropagationResponse": PropagationResponse{}, "PropagationHour": PropagationHour{},
		"PropagationRules": PropagationRules{}, "PropagationOpening": PropagationOpening{},
		"PropagationLongestLink": PropagationLongestLink{},
	} {
		sc := schemas[name]
		if sc == nil {
			t.Errorf("%s not documented", name)
			continue
		}
		js, _ := json.Marshal(v)
		var fields map[string]json.RawMessage
		_ = json.Unmarshal(js, &fields)
		for k := range fields {
			if _, ok := sc.Properties[k]; !ok {
				t.Errorf("%s.%s is emitted but not documented", name, k)
			}
		}
	}
	params := map[string]bool{}
	for _, p := range routeDescriptions()["GET /api/analytics/propagation"].QueryParams {
		params[p.Name] = true
	}
	if !params["from"] || !params["to"] || !params["hours"] {
		t.Fatalf("query params: %v", params)
	}
}

// anyIn (word at a time) agrees with the hours set, hour by hour, across
// the ring's wrap, partial words and ranges outside it.
func TestPropagation_HourBitsAnyIn_1111(t *testing.T) {
	const last = int32(500000)
	var b propHourBits
	set := map[int32]bool{}
	for _, h := range []int32{last - 383, last - 300, last - 257, last - 256, last - 129, last - 64, last - 63, last - 1, last} {
		b.set(h)
		set[h] = true
	}
	brute := func(from, to int32) bool {
		for h := from; h <= to; h++ {
			if set[h] {
				return true
			}
		}
		return false
	}
	for from := last - 400; from <= last+3; from += 1 {
		for _, span := range []int32{0, 1, 2, 5, 62, 63, 64, 65, 127, 200, 383, 500} {
			if got, want := b.anyIn(from, from+span), brute(from, from+span); got != want {
				t.Fatalf("anyIn(%d, %d) = %v, want %v", from-last, from+span-last, got, want)
			}
		}
	}
	var empty propHourBits
	if empty.anyIn(0, last) {
		t.Fatal("empty ring")
	}
}

// The incremental top-k in propHubCollapse matches a brute-force reference
// (every node of degree >= 2 sorted by degree, then key; the top
// propLiftedHubDrop dropped) on random hours with stars and ties.
func TestPropagation_HubCollapseMatchesReference_1111(t *testing.T) {
	const nNodes = 12
	nodes := make([]nodeInfo, nNodes)
	for i := range nodes {
		nodes[i] = propNode(fmt.Sprintf("%04x", 0x9000-i*7), "repeater", 50) // keys not in index order
	}
	r := newPropResolver(nodes, nil, nil)
	rng := uint32(12345)
	next := func(n int) int { rng = rng*1664525 + 1013904223; return int(rng>>8) % n }
	for round := 0; round < 3000; round++ {
		seen := map[[2]int32]bool{}
		var ends [][2]int32
		for k, m := 0, 1+next(14); k < m; k++ {
			a, b := int32(next(nNodes)), int32(next(nNodes))
			if next(3) == 0 {
				a = 0 // a star
			}
			if a == b || seen[[2]int32{a, b}] || seen[[2]int32{b, a}] {
				continue
			}
			seen[[2]int32{a, b}] = true
			ends = append(ends, [2]int32{a, b})
		}
		l := propHourList{start: []int32{0, int32(len(ends))}, idx: make([]int32, len(ends)), ends: ends}
		for i := range l.idx {
			l.idx[i] = int32(i)
		}
		b := []PropagationHour{{UniquePackets: 10}}
		propHubCollapse(b, l, r)

		deg := map[int32]int{}
		for _, e := range ends {
			deg[e[0]]++
			deg[e[1]]++
		}
		var cand []int32
		for n, d := range deg {
			if d >= 2 {
				cand = append(cand, n)
			}
		}
		sort.Slice(cand, func(i, j int) bool {
			if deg[cand[i]] != deg[cand[j]] {
				return deg[cand[i]] > deg[cand[j]]
			}
			return r.pks[cand[i]] < r.pks[cand[j]]
		})
		if len(cand) > propLiftedHubDrop {
			cand = cand[:propLiftedHubDrop]
		}
		want := 0
		for _, e := range ends {
			hub := false
			for _, h := range cand {
				hub = hub || h == e[0] || h == e[1]
			}
			if !hub {
				want++
			}
		}
		if b[0].HubEdges != want || b[0].Lifted != (want >= propLiftedMinHubEdges) {
			t.Fatalf("round %d edges %v: hubEdges %d lifted %v, want %d", round, ends, b[0].HubEdges, b[0].Lifted, want)
		}
	}
}
