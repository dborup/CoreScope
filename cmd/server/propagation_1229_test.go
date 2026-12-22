package main

import (
	"encoding/json"
	"fmt"
	"net/http/httptest"
	"net/url"
	"reflect"
	"strings"
	"testing"
	"time"
)

func propLinksGET(t *testing.T, srv *Server, q url.Values) PropagationResponse {
	t.Helper()
	w := httptest.NewRecorder()
	srv.handleAnalyticsPropagation(w, httptest.NewRequest("GET", "/api/analytics/propagation?"+q.Encode(), nil))
	var resp PropagationResponse
	if w.Code != 200 {
		t.Fatalf("status %d: %s", w.Code, w.Body)
	}
	if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil {
		t.Fatal(err)
	}
	return resp
}

// Test the additive wire contract, even on a server with no longestLink
// field yet (the regression must fail at an assertion, not compilation).
func propRequireLongest1419(t *testing.T, resp PropagationResponse, want *PropagationEdge) {
	t.Helper()
	data, err := json.Marshal(resp)
	if err != nil {
		t.Fatal(err)
	}
	var wire struct {
		LongestLink json.RawMessage `json:"longestLink"`
	}
	if err := json.Unmarshal(data, &wire); err != nil || len(wire.LongestLink) == 0 {
		t.Fatalf("longestLink missing from response (error %v)", err)
	}
	var got *struct {
		From PropagationEndpoint `json:"from"`
		To   PropagationEndpoint `json:"to"`
		Km   float64             `json:"km"`
	}
	if err := json.Unmarshal(wire.LongestLink, &got); err != nil || (got == nil) != (want == nil) ||
		(want != nil && (got.From != want.From || got.To != want.To || got.Km != want.Km)) {
		t.Fatalf("longestLink = %+v, want %+v (error %v)", got, want, err)
	}
}

func TestPropagationLinkSelection1229(t *testing.T) {
	// Each category has 50 popular edges and one longer, less-used edge.
	// All these edges are suspect; half are persistent by virtue of earlier
	// days outside the requested opening.
	var nodes []nodeInfo
	for set := range 2 {
		pairs := propM2aNodes(set, propListLimit+1)
		pairs[len(pairs)-1].Lat = 54 + float64(set)
		nodes = append(nodes, pairs...)
	}
	s, r := propTestStore(nodes, nil)
	s.config = &Config{}
	f := propM2aFeed{s: s, r: r}
	for set := 0; set < 2; set++ {
		step, n := time.Hour, propSuspectMinHours
		if set == 1 {
			step, n = 24*time.Hour, propPersistMinDays
		}
		for i := 0; i < n; i++ {
			at := propTestNow.Add(-time.Duration(i) * step)
			f.set(at, 3, set, propListLimit)
			f.edges(at, 1, propM2aPair(set, propListLimit))
		}
	}
	srv := &Server{store: s}
	for _, q := range []url.Values{{"hours": {"4"}}, {"from": {propTestNow.Format(time.RFC3339)}, "to": {propTestNow.Format(time.RFC3339)}}} {
		base := propLinksGET(t, srv, q)
		longTop, longPersistent := propKey("b032"), propKey("b132")
		for _, list := range [][]PropagationEdge{base.TopEdges, base.PersistentEdges, base.SuspectEdges} {
			if len(list) != propListLimit {
				t.Fatalf("default list length %d", len(list))
			}
			for _, e := range list {
				if e.To.PublicKey == longTop || e.To.PublicKey == longPersistent {
					t.Fatal("fixture's long edge already in packets top 50")
				}
			}
		}
		q.Set("sort", "unrecognized")
		q.Set("nodes", "oops,abcd,"+strings.Repeat("x", 64))
		if !reflect.DeepEqual(base, propLinksGET(t, srv, q)) {
			t.Fatal("invalid options changed the default response")
		}
		q.Set("sort", "km")
		byKm := propLinksGET(t, srv, q)
		for i, list := range [][]PropagationEdge{byKm.TopEdges, byKm.PersistentEdges, byKm.SuspectEdges} {
			want := []string{longTop, longPersistent, longPersistent}[i]
			if len(list) != propListLimit || list[0].To.PublicKey != want {
				t.Errorf("list %d did not rank longest before limit", i)
			}
		}
		// #1419: the longest overall link is absent from every default
		// top-50 list. It must still be the same as in the distance order.
		wantLongest := byKm.PersistentEdges[0]
		propRequireLongest1419(t, base, &wantLongest)
		propRequireLongest1419(t, byKm, &wantLongest)
		q.Set("nodes", strings.ToUpper(longTop)+","+propKey("a132")+","+longTop)
		for _, order := range []string{"packets", "km"} {
			q.Set("sort", order)
			resp := propLinksGET(t, srv, q)
			if len(resp.TopEdges) != 1 || resp.TopEdges[0].To.PublicKey != longTop ||
				len(resp.PersistentEdges) != 1 || resp.PersistentEdges[0].To.PublicKey != longPersistent ||
				len(resp.SuspectEdges) != 2 {
				t.Fatalf("filter on either end before limit: got %d top, %d persistent, %d suspect", len(resp.TopEdges), len(resp.PersistentEdges), len(resp.SuspectEdges))
			}
			if !reflect.DeepEqual(base.Buckets, resp.Buckets) || !reflect.DeepEqual(base.Openings, resp.Openings) {
				t.Fatal("list selection changed window summaries")
			}
			propRequireLongest1419(t, resp, &wantLongest)
		}
		// Select only the non-persistent edge and then hide that identity.
		q.Set("nodes", longTop)
		filtered := propLinksGET(t, srv, q)
		propRequireLongest1419(t, filtered, &byKm.TopEdges[0])
		s.config.SetNodeBlacklist([]string{longTop})
		propRequireLongest1419(t, propLinksGET(t, srv, q), nil)
		q.Set("nodes", longTop+","+propKey("a132"))
		resp := propLinksGET(t, srv, q)
		if len(resp.TopEdges) != 0 || len(resp.SuspectEdges) != 1 || resp.WithheldEdges != 1 {
			t.Fatal("hidden edge escaped list selection")
		}
		propRequireLongest1419(t, resp, &wantLongest)
		s.config.SetNodeBlacklist(nil)
	}
	if n := s.prop.judgeRuns.Load(); n != 1 {
		t.Fatalf("list selection repeated judgement %d times", n)
	}
}

func TestPropagationLinkKeyCap1229(t *testing.T) {
	nodes := propM2aNodes(0, 21)
	s, r := propTestStore(nodes, nil)
	f := propM2aFeed{s: s, r: r}
	f.set(propTestNow, 1, 0, 21)
	keys := []string{"invalid", "a000", propKey("a000"), strings.ToUpper(propKey("a000"))}
	for i := 1; i <= 20; i++ {
		keys = append(keys, propKey(fmt.Sprintf("a0%02x", i)))
	}
	got := propLinksGET(t, &Server{store: s}, url.Values{"nodes": {strings.Join(keys, ",")}})
	if len(got.TopEdges) != 20 {
		t.Fatalf("got %d links, want 20 distinct valid keys", len(got.TopEdges))
	}
	for i, e := range got.TopEdges {
		if want := propKey(fmt.Sprintf("a0%02x", i)); e.From.PublicKey != want {
			t.Errorf("row %d: got %s want %s", i, e.From.PublicKey, want)
		}
	}
}

func TestPropagationLinkOpeningOrder1229(t *testing.T) {
	// All links have the same distance. The most-used link wins, and equal
	// packet counts fall back to the stable edge key. The present hour
	// has a busier link that cannot appear in the earlier opening.
	s, r := propTestStore(propM2aNodes(0, 4), nil)
	f := propM2aFeed{s: s, r: r}
	at := propTestNow.Add(-time.Hour)
	f.set(at, 1, 0, 3)
	f.edges(at, 1, propM2aPair(0, 2))
	f.edges(propTestNow, 3, propM2aPair(0, 3))
	q := url.Values{
		"sort": {"km"},
		"from": {at.Format(time.RFC3339)}, "to": {at.Format(time.RFC3339)},
		"nodes": {strings.Join([]string{propKey("a000"), propKey("a001"), propKey("b002"), propKey("a003")}, ",")},
	}
	resp := propLinksGET(t, &Server{store: s}, q)
	got := make([]string, 0, len(resp.TopEdges))
	for _, edge := range resp.TopEdges {
		got = append(got, edge.From.PublicKey)
	}
	want := []string{propKey("a002"), propKey("a000"), propKey("a001")}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("opening links %v, want %v", got, want)
	}
	propRequireLongest1419(t, resp, &resp.TopEdges[0])
	q.Set("sort", "packets")
	propRequireLongest1419(t, propLinksGET(t, &Server{store: s}, q), &resp.TopEdges[0])
}
