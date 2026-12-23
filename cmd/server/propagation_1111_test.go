package main

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

// #1111 M1: the long-hop / propagation detector (propagation.go).
//
// Geometry: 1 degree of latitude is ~111.2 km, so nodes are placed along
// lon 10.0 at chosen latitudes. propKey pads a hex prefix to a 64-hex key.

var propTestNow = time.Date(2026, 12, 4, 12, 0, 0, 0, time.UTC)

func propKey(prefix string) string { return prefix + strings.Repeat("0", 64-len(prefix)) }

func propNode(prefix, role string, lat float64) nodeInfo {
	return nodeInfo{PublicKey: propKey(prefix), Name: "N-" + prefix, Role: role, Lat: lat, Lon: 10.0, HasGPS: true}
}

func propRoute(v int) *int { return &v }

func propObs(observer, path string, snr ...float64) *StoreObs {
	o := &StoreObs{ObserverID: observer, PathJSON: path}
	if len(snr) > 0 {
		v := snr[0]
		o.SNR = &v
	}
	return o
}

func propTx(id, route int, at time.Time, obs ...*StoreObs) *StoreTx {
	return &StoreTx{ID: id, Hash: fmt.Sprintf("h%06d", id), RouteType: propRoute(route),
		FirstSeen: at.UTC().Format("2006-01-02T15:04:05.000Z"), Observations: obs}
}

// propTestStore returns a store whose index resolves against nodes, the
// observer ids and extra keys, with the clock at propTestNow.
func propTestStore(nodes []nodeInfo, observers []string, extra ...string) (*PacketStore, *propResolver) {
	ex := map[string]struct{}{}
	for _, k := range extra {
		ex[k] = struct{}{}
	}
	r := newPropResolver(nodes, observers, ex)
	ix := newPropagationIndex()
	ix.r = r
	return &PacketStore{prop: ix, propClock: func() time.Time { return propTestNow }}, r
}

func propEdgeOf(resp PropagationResponse, list []PropagationEdge, a, b string) *PropagationEdge {
	ka, kb := propKey(a), propKey(b)
	for i := range list {
		e := &list[i]
		if (e.From.PublicKey == ka && e.To.PublicKey == kb) || (e.From.PublicKey == kb && e.To.PublicKey == ka) {
			return e
		}
	}
	return nil
}

// Two repeaters 222 km apart plus a short neighbour of each.
func propBaseNodes() []nodeInfo {
	return []nodeInfo{
		propNode("a1b2", "repeater", 55.0),
		propNode("c3d4", "repeater", 57.0),
		propNode("e5f6", "repeater", 55.3), // 33 km from a1b2
		propNode("0a0b", "room", 57.2),     // 22 km from c3d4
	}
}

// Plan test: adjacency, no gap bridging. A hop that does not resolve sits
// between two nodes 222 km apart: no edge. Adjacent, the same pair is one.
func TestPropagation_AdjacentOnlyNoGapBridging_1111(t *testing.T) {
	s, r := propTestStore(propBaseNodes(), nil)
	s.prop.addTx(r, propTx(1, RouteFlood, propTestNow.Add(-time.Hour), propObs("x", `["A1B2","FFEE","C3D4"]`)))
	resp := s.GetPropagation(24)
	if len(resp.TopEdges) != 0 || resp.TrackedEdges != 0 {
		t.Fatalf("unresolved middle hop bridged into an edge: %+v", resp.TopEdges)
	}
	s.prop.addTx(r, propTx(2, RouteFlood, propTestNow.Add(-time.Hour), propObs("x", `["A1B2","C3D4"]`)))
	resp = s.GetPropagation(24)
	e := propEdgeOf(resp, resp.TopEdges, "a1b2", "c3d4")
	if e == nil || e.Packets != 1 || e.Km < 220 || e.Km > 224 {
		t.Fatalf("adjacent long pair: %+v", resp.TopEdges)
	}
	if e.MedianSnr != nil || e.SnrSamples != 0 {
		t.Fatalf("relay<->relay edge must have no SNR: %+v", e)
	}
}

// Plan test: a 2-byte prefix that collides with an UNPOSITIONED node (or a
// companion, an observer-only key, a blacklisted or hidden key) never
// resolves, so no edge.
func TestPropagation_CollisionWithAnyKnownKeyGivesNoEdge_1111(t *testing.T) {
	cases := []struct {
		name  string
		nodes func([]nodeInfo) []nodeInfo
		obs   []string
		extra []string
	}{
		{"unpositioned repeater", func(n []nodeInfo) []nodeInfo {
			return append(n, nodeInfo{PublicKey: "c3d4ff" + strings.Repeat("1", 58), Role: "repeater"})
		}, nil, nil},
		{"companion with position", func(n []nodeInfo) []nodeInfo {
			c := propNode("c3d4", "companion", 40)
			c.PublicKey = "c3d4ee" + strings.Repeat("2", 58)
			return append(n, c)
		}, nil, nil},
		{"observer-only key", func(n []nodeInfo) []nodeInfo { return n }, []string{"C3D4AA" + strings.Repeat("3", 58)}, nil},
		{"hidden or blacklisted key", func(n []nodeInfo) []nodeInfo { return n }, nil, []string{"c3d4bb" + strings.Repeat("4", 58)}},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			s, r := propTestStore(c.nodes(propBaseNodes()), c.obs, c.extra...)
			s.prop.addTx(r, propTx(1, RouteFlood, propTestNow.Add(-time.Hour), propObs("x", `["A1B2","C3D4"]`)))
			if resp := s.GetPropagation(24); resp.TrackedEdges != 0 {
				t.Fatalf("collision resolved into an edge: %+v", resp.TopEdges)
			}
			// The longer 3-byte prefix is unique again.
			s.prop.addTx(r, propTx(2, RouteFlood, propTestNow.Add(-time.Hour), propObs("x", `["A1B2","C3D400"]`)))
			if resp := s.GetPropagation(24); resp.TrackedEdges != 1 {
				t.Fatalf("3-byte prefix should resolve: tracked %d", resp.TrackedEdges)
			}
		})
	}
}

// Plan test: 1-byte prefixes are never used, even when unique.
func TestPropagation_OneBytePrefixIgnored_1111(t *testing.T) {
	s, r := propTestStore([]nodeInfo{propNode("a1", "repeater", 55.0), propNode("c3", "repeater", 57.0)}, nil)
	s.prop.addTx(r, propTx(1, RouteFlood, propTestNow.Add(-time.Hour), propObs("x", `["A1","C3"]`)))
	if resp := s.GetPropagation(24); resp.TrackedEdges != 0 {
		t.Fatalf("1-byte hops made an edge: %+v", resp.TopEdges)
	}
	if got := r.resolve("A1"); got != -1 {
		t.Fatalf("resolve(1 byte) = %d", got)
	}
}

// Plan test: direct packets are ignored; flood and transport flood count.
// The observation's own frame route wins over the transmission's (#308).
func TestPropagation_FloodOnly_1111(t *testing.T) {
	s, r := propTestStore(propBaseNodes(), nil)
	at := propTestNow.Add(-time.Hour)
	s.prop.addTx(r, propTx(1, RouteDirect, at, propObs("x", `["A1B2","C3D4"]`)))
	s.prop.addTx(r, propTx(2, RouteTransportDirect, at, propObs("x", `["A1B2","C3D4"]`)))
	flood := propObs("x", `["A1B2","C3D4"]`)
	flood.wireRoute = RouteDirect + 1 // tx says flood, this frame was direct
	s.prop.addTx(r, propTx(3, RouteFlood, at, flood))
	if resp := s.GetPropagation(24); resp.TrackedEdges != 0 {
		t.Fatalf("direct packets classified: %+v", resp.TopEdges)
	}
	s.prop.addTx(r, propTx(4, RouteTransportFlood, at, propObs("x", `["A1B2","C3D4"]`)))
	resp := s.GetPropagation(24)
	if e := propEdgeOf(resp, resp.TopEdges, "a1b2", "c3d4"); e == nil || e.Packets != 1 {
		t.Fatalf("transport flood not classified: %+v", resp.TopEdges)
	}
}

// Last hop -> observer is an edge to the observer's own node, with the
// observation's SNR; medianSnr is nullable and carries its sample count.
func TestPropagation_LastHopToObserverWithSNR_1111(t *testing.T) {
	nodes := propBaseNodes()
	obsID := strings.ToUpper(propKey("c3d4")) // observer ids arrive upper-case
	s, r := propTestStore(nodes, []string{obsID})
	at := propTestNow.Add(-time.Hour)
	s.prop.addTx(r, propTx(1, RouteFlood, at, propObs(obsID, `["E5F6","A1B2"]`, -9.6), propObs(obsID, `["A1B2"]`, -12)))
	s.prop.addTx(r, propTx(2, RouteFlood, at, propObs(obsID, `["A1B2"]`, -3)))
	resp := s.GetPropagation(24)
	e := propEdgeOf(resp, resp.TopEdges, "a1b2", "c3d4")
	if e == nil || e.Packets != 2 || e.SnrSamples != 3 || e.MedianSnr == nil || *e.MedianSnr != -10 {
		t.Fatalf("observer edge: %+v", e)
	}
	if !(e.To.Observer || e.From.Observer) || (e.To.Observer && e.From.Observer) {
		t.Fatalf("observer end not marked: %+v", e)
	}
	// An unknown observer (no node row) adds no edge.
	s2, r2 := propTestStore(nodes, []string{"FFFF"})
	s2.prop.addTx(r2, propTx(1, RouteFlood, at, propObs("FFFF", `["A1B2"]`, 1)))
	if resp := s2.GetPropagation(24); resp.TrackedEdges != 0 {
		t.Fatalf("observer without a node position made an edge")
	}
}

// >= 150 km is long, > 700 km is dropped as implausible.
func TestPropagation_DistanceBounds_1111(t *testing.T) {
	nodes := []nodeInfo{
		propNode("a1b2", "repeater", 55.0),
		propNode("b1b1", "repeater", 56.34), // 149 km
		propNode("b2b2", "repeater", 56.36), // 151 km
		propNode("b3b3", "repeater", 61.25), // 695 km
		propNode("b4b4", "repeater", 61.35), // 706 km
	}
	s, r := propTestStore(nodes, nil)
	at := propTestNow.Add(-time.Hour)
	for i, h := range []string{"B1B1", "B2B2", "B3B3", "B4B4"} {
		s.prop.addTx(r, propTx(i+1, RouteFlood, at, propObs("x", `["A1B2","`+h+`"]`)))
	}
	resp := s.GetPropagation(24)
	if propEdgeOf(resp, resp.TopEdges, "a1b2", "b1b1") != nil || propEdgeOf(resp, resp.TopEdges, "a1b2", "b4b4") != nil {
		t.Fatalf("149 km or 706 km kept: %+v", resp.TopEdges)
	}
	if propEdgeOf(resp, resp.TopEdges, "a1b2", "b2b2") == nil || propEdgeOf(resp, resp.TopEdges, "a1b2", "b3b3") == nil {
		t.Fatalf("151 km or 695 km dropped: %+v", resp.TopEdges)
	}
}

// Each edge counts once per transmission: across its observations, across
// a later live observation and after the per-transmission mark was evicted.
func TestPropagation_CountedOncePerTransmission_1111(t *testing.T) {
	s, r := propTestStore(propBaseNodes(), nil)
	at := propTestNow.Add(-time.Hour)
	tx := propTx(7, RouteFlood, at, propObs("o1", `["A1B2","C3D4"]`), propObs("o2", `["E5F6","A1B2","C3D4"]`))
	s.prop.addTx(r, tx)
	late := propObs("o3", `["A1B2","C3D4","0A0B"]`)
	tx.Observations = append(tx.Observations, late)
	s.prop.addObs(r, tx, late, nil)
	clear(s.prop.marks) // evicted mark: recomputed from the other observations
	later := propObs("o4", `["A1B2","C3D4"]`)
	tx.Observations = append(tx.Observations, later)
	s.prop.addObs(r, tx, later, nil)
	resp := s.GetPropagation(24)
	e := propEdgeOf(resp, resp.TopEdges, "a1b2", "c3d4")
	if e == nil || e.Packets != 1 {
		t.Fatalf("edge counted more than once per transmission: %+v", e)
	}
	if got := resp.Buckets[len(resp.Buckets)-2].UniquePackets; got != 1 {
		t.Fatalf("uniquePackets = %d, want 1", got)
	}
	// A live transmission whose long edge arrives with its second
	// observation is counted then, once.
	tx2 := propTx(8, RouteFlood, at)
	for i, p := range []string{`["E5F6"]`, `["E5F6","A1B2","C3D4"]`, `["A1B2","C3D4"]`} {
		o := propObs(fmt.Sprintf("p%d", i), p)
		tx2.Observations = append(tx2.Observations, o)
		s.prop.addObs(r, tx2, o, nil)
	}
	resp = s.GetPropagation(24)
	if e := propEdgeOf(resp, resp.TopEdges, "a1b2", "c3d4"); e == nil || e.Packets != 2 {
		t.Fatalf("second transmission: %+v", e)
	}
	if got := resp.Buckets[len(resp.Buckets)-2].UniquePackets; got != 2 {
		t.Fatalf("uniquePackets = %d, want 2", got)
	}
}

// Owner decision 1: persistent = seen on >= 7 of the last 14 UTC days.
// Persistent edges leave topEdges and are listed separately. A 4-day
// opening inside one week is not persistent (3/7 would flag it).
func TestPropagation_Persistent7of14_1111(t *testing.T) {
	nodes := []nodeInfo{
		propNode("a1b2", "repeater", 55.0), propNode("c3d4", "repeater", 57.0), // 7 days in 14
		propNode("a2a2", "repeater", 54.0), propNode("c2c2", "repeater", 56.0), // 6 days
		propNode("a3a3", "repeater", 53.0), propNode("c3c3", "repeater", 55.5), // 4 days of one week
		propNode("a4a4", "repeater", 52.0), propNode("c4c4", "repeater", 54.5), // 7 days, 2 older than 14
	}
	s, r := propTestStore(nodes, nil)
	id := 0
	seen := func(a, b string, daysAgo ...int) {
		for _, d := range daysAgo {
			id++
			at := propTestNow.Add(-time.Duration(d)*24*time.Hour - time.Hour)
			s.prop.addTx(r, propTx(id, RouteFlood, at, propObs("x", `["`+a+`","`+b+`"]`)))
		}
	}
	seen("A1B2", "C3D4", 0, 2, 4, 6, 8, 10, 13)
	seen("A2A2", "C2C2", 0, 2, 4, 6, 8, 10)
	seen("A3A3", "C3C3", 0, 1, 2, 3)
	seen("A4A4", "C4C4", 0, 2, 4, 6, 8, 14, 15)
	resp := s.GetPropagation(336)
	if e := propEdgeOf(resp, resp.PersistentEdges, "a1b2", "c3d4"); e == nil || !e.Persistent || e.DaysSeen != 7 {
		t.Fatalf("7/14 edge not persistent: %+v", resp.PersistentEdges)
	}
	if propEdgeOf(resp, resp.TopEdges, "a1b2", "c3d4") != nil {
		t.Fatalf("persistent edge still in topEdges")
	}
	for _, p := range [][2]string{{"a2a2", "c2c2"}, {"a3a3", "c3c3"}, {"a4a4", "c4c4"}} {
		e := propEdgeOf(resp, resp.TopEdges, p[0], p[1])
		if e == nil || e.Persistent {
			t.Fatalf("%v wrongly persistent or missing: %+v / persistent %+v", p, e, resp.PersistentEdges)
		}
	}
	if len(resp.PersistentEdges) != 1 {
		t.Fatalf("persistent edges: %+v", resp.PersistentEdges)
	}
	if b := resp.Buckets[len(resp.Buckets)-2]; b.Edges != 4 || b.PersistentEdges != 1 {
		t.Fatalf("today's bucket: %+v", b)
	}
}

// Owner decision 3: suspect = an endpoint (not the observer end) with no
// neighbour under 100 km in >= 80 % of >= 4 of the edge's hours. Listed in
// suspectEdges, NOT excluded from topEdges.
func TestPropagation_SuspectLabel_1111(t *testing.T) {
	nodes := []nodeInfo{
		propNode("1111", "repeater", 50.0), propNode("2222", "repeater", 52.0), // isolated 4 of 5 hours (80 %)
		propNode("8888", "repeater", 50.2), propNode("2a2a", "repeater", 52.2),
		propNode("3333", "repeater", 45.0), propNode("4444", "repeater", 47.0), // isolated 3 of 5 (60 %)
		propNode("9999", "repeater", 45.2), propNode("abab", "repeater", 47.2),
		propNode("5555", "repeater", 40.0), propNode("6666", "repeater", 42.0), // 3 hours only
	}
	s, r := propTestStore(nodes, nil)
	id := 0
	add := func(hoursAgo int, path string) {
		id++
		s.prop.addTx(r, propTx(id, RouteFlood, propTestNow.Add(-time.Duration(hoursAgo)*time.Hour), propObs("x", path)))
	}
	for h := 1; h <= 5; h++ {
		add(h, `["1111","2222"]`)
		add(h, `["3333","4444"]`)
	}
	add(5, `["8888","1111","2222","2A2A"]`) // neighbours of both ends in hour 5
	add(3, `["9999","3333","4444","ABAB"]`) // and in hours 3 and 4
	add(4, `["9999","3333","4444","ABAB"]`)
	for h := 1; h <= 3; h++ {
		add(h, `["5555","6666"]`)
	}
	resp := s.GetPropagation(24)
	want := map[[2]string]bool{{"1111", "2222"}: true, {"3333", "4444"}: false, {"5555", "6666"}: false}
	for p, sus := range want {
		e := propEdgeOf(resp, resp.TopEdges, p[0], p[1])
		if e == nil {
			t.Fatalf("%v missing from topEdges: %+v", p, resp.TopEdges)
		}
		if e.Suspect != sus || (propEdgeOf(resp, resp.SuspectEdges, p[0], p[1]) != nil) != sus {
			t.Errorf("%v suspect=%v (isolated %d of %d), want %v", p, e.Suspect, e.IsolatedHours, e.HoursSeen, sus)
		}
	}
}

// Observer end is exempt from the isolation test.
func TestPropagation_SuspectObserverEndExempt_1111(t *testing.T) {
	nodes := propBaseNodes()
	obsID := strings.ToUpper(propKey("c3d4"))
	s, r := propTestStore(nodes, []string{obsID})
	for h := 1; h <= 5; h++ {
		s.prop.addTx(r, propTx(h, RouteFlood, propTestNow.Add(-time.Duration(h)*time.Hour), propObs(obsID, `["E5F6","A1B2"]`, 2)))
	}
	resp := s.GetPropagation(24)
	e := propEdgeOf(resp, resp.TopEdges, "a1b2", "c3d4")
	if e == nil || e.HoursSeen != 5 || e.IsolatedHours != 0 || e.Suspect {
		t.Fatalf("observer end counted as isolated: %+v", e)
	}
}

// Plan test: hourly bucket counts, edges, maxKm and the hours window.
func TestPropagation_HourlyBuckets_1111(t *testing.T) {
	nodes := append(propBaseNodes(), propNode("b3b3", "repeater", 60.8)) // 645 km from a1b2
	s, r := propTestStore(nodes, nil)
	h1 := propTestNow.Add(-30 * time.Minute)  // hour 11:00, buckets[2]
	h3 := propTestNow.Add(-150 * time.Minute) // hour 09:00, buckets[0]
	s.prop.addTx(r, propTx(1, RouteFlood, h1, propObs("x", `["A1B2","C3D4"]`)))
	s.prop.addTx(r, propTx(2, RouteFlood, h1, propObs("x", `["E5F6","A1B2","C3D4","0A0B"]`)))
	s.prop.addTx(r, propTx(3, RouteFlood, h1, propObs("x", `["E5F6","A1B2"]`)))        // short only
	s.prop.addTx(r, propTx(4, RouteFlood, h3, propObs("x", `["C3D4","A1B2","B3B3"]`))) // two long edges, one packet
	resp := s.GetPropagation(4)
	if resp.Hours != 4 || len(resp.Buckets) != 4 {
		t.Fatalf("window: %d hours, %d buckets", resp.Hours, len(resp.Buckets))
	}
	if resp.Buckets[3].Hour != "2026-12-04T12:00:00Z" || resp.Buckets[0].Hour != "2026-12-04T09:00:00Z" {
		t.Fatalf("newest bucket hour %q", resp.Buckets[3].Hour)
	}
	got := []PropagationHour{resp.Buckets[0], resp.Buckets[1], resp.Buckets[2], resp.Buckets[3]}
	if got[2].UniquePackets != 2 || got[2].Edges != 1 || got[2].MaxKm < 220 || got[2].MaxKm > 224 {
		t.Fatalf("hour 11: %+v", got[2])
	}
	if got[0].UniquePackets != 1 || got[0].Edges != 2 || got[0].MaxKm < 640 || got[0].MaxKm > 650 {
		t.Fatalf("hour 09: %+v", got[0])
	}
	if got[1] != (PropagationHour{Hour: got[1].Hour}) || got[3] != (PropagationHour{Hour: got[3].Hour}) {
		t.Fatalf("empty hours: %+v", got)
	}
	if s.GetPropagation(5000).Hours != propMaxHours || s.GetPropagation(0).Hours != 1 {
		t.Fatalf("hours not clamped")
	}
	// An edge last seen before the window is not listed.
	if resp := s.GetPropagation(1); propEdgeOf(resp, resp.TopEdges, "a1b2", "b3b3") != nil {
		t.Fatalf("edge outside the window listed")
	}
}

// Owner decision 5: at most 5,000 edges, batch LRU by lastSeen.
func TestPropagation_EdgeCapBatchLRU_1111(t *testing.T) {
	const n = propEdgeCap + 600
	nodes := make([]nodeInfo, 0, 2*n)
	for i := 0; i < n; i++ {
		nodes = append(nodes, propNode(fmt.Sprintf("a%07x", i), "repeater", 50.0), propNode(fmt.Sprintf("b%07x", i), "repeater", 52.0))
	}
	s, r := propTestStore(nodes, nil)
	for i := 0; i < n; i++ {
		at := propTestNow.Add(-time.Duration(n-i) * time.Minute) // edge i seen at minute i
		s.prop.addTx(r, propTx(i+1, RouteFlood, at, propObs("x", fmt.Sprintf(`["A%07X","B%07X"]`, i, i))))
		if len(s.prop.edges) > propEdgeCap {
			t.Fatalf("edge map grew past the cap: %d", len(s.prop.edges))
		}
	}
	if s.prop.evicted < 600 {
		t.Fatalf("evicted %d", s.prop.evicted)
	}
	k := func(i int) propEdgeKey {
		a, _ := propRawKey(propKey(fmt.Sprintf("a%07x", i)))
		b, _ := propRawKey(propKey(fmt.Sprintf("b%07x", i)))
		return propEdgeKey{a, b}
	}
	if s.prop.edges[k(0)] != nil || s.prop.edges[k(n-1)] == nil {
		t.Fatalf("eviction did not drop the least recently seen")
	}
}

// Hidden identities (#1023) never appear in the response.
func TestPropagation_HiddenNeverInResponse_1111(t *testing.T) {
	for _, cfg := range []*Config{
		{NodeBlacklist: []string{propKey("c3d4")}},
		{HiddenNamePrefixes: []string{"N-c3"}},
	} {
		s, r := propTestStore(propBaseNodes(), nil)
		s.config = cfg
		for h := 0; h < 8; h++ {
			s.prop.addTx(r, propTx(h+1, RouteFlood, propTestNow.Add(-time.Duration(h)*25*time.Hour), propObs("x", `["A1B2","C3D4"]`)))
		}
		resp := s.GetPropagation(336)
		b, _ := json.Marshal(resp)
		if strings.Contains(string(b), propKey("c3d4")) || strings.Contains(string(b), "N-c3d4") {
			t.Fatalf("hidden node in response: %s", b)
		}
		if resp.WithheldEdges != 1 || len(resp.TopEdges)+len(resp.PersistentEdges)+len(resp.SuspectEdges) != 0 {
			t.Fatalf("withheld %d: %+v", resp.WithheldEdges, resp)
		}
	}
}

// The path walker and prefix lookup allocate nothing; a warm per-
// observation classification of a non-long path allocates nothing either.
func TestPropagation_IngestHotPathDoesNotAllocate_1111(t *testing.T) {
	s, r := propTestStore(propBaseNodes(), nil)
	path := `["E5F6","A1B2","C3D4","0A0B"]`
	if n := testing.AllocsPerRun(200, func() {
		it := newPropHopIter(path)
		for {
			h, more := it.next()
			if !more {
				break
			}
			_ = r.resolve(h)
		}
	}); n != 0 {
		t.Fatalf("hop walk + resolve allocates %v", n)
	}
	tx := propTx(1, RouteFlood, propTestNow.Add(-time.Hour), propObs("x", path))
	s.prop.addTx(r, tx)
	short := propObs("y", `["E5F6","A1B2"]`)
	if n := testing.AllocsPerRun(200, func() { s.prop.addObs(r, tx, short, nil) }); n != 0 {
		t.Fatalf("addObs (short pair) allocates %v", n)
	}
	long := propObs("z", path)
	if n := testing.AllocsPerRun(200, func() { s.prop.addObs(r, tx, long, nil) }); n != 0 {
		t.Fatalf("addObs (known long edge) allocates %v", n)
	}
	if n := testing.AllocsPerRun(200, func() { _, _ = propParseUnix(tx.FirstSeen) }); n != 0 {
		t.Fatalf("time parse allocates %v", n)
	}
}

func TestPropagation_HopIterAndTime_1111(t *testing.T) {
	collect := func(s string) ([]string, bool) {
		it := newPropHopIter(s)
		var out []string
		for {
			h, more := it.next()
			if !more {
				break
			}
			out = append(out, h)
		}
		return out, !it.bad
	}
	for _, c := range []struct {
		in   string
		want string
		ok   bool
	}{
		{`["A1B2", "C3D4" ,"E5"]`, "A1B2|C3D4|E5", true},
		{`[]`, "", true},
		{``, "", true},
		{`["A1\"B"]`, "", false},
		{`[1,2]`, "", false},
		{`["A1"`, "A1", false},
	} {
		got, ok := collect(c.in)
		if strings.Join(got, "|") != c.want || ok != c.ok {
			t.Errorf("%q: %v %v, want %q %v", c.in, got, ok, c.want, c.ok)
		}
	}
	for _, s := range []string{"2026-12-04T11:59:59Z", "2026-12-04T11:59:59.123Z", "2026-12-04 11:59:59", "2026-12-04T12:59:59+01:00"} {
		got, ok := propParseUnix(s)
		if !ok || got != propTestNow.Unix()-1 {
			t.Errorf("%q: %d %v", s, got, ok)
		}
	}
	if _, ok := propParseUnix("garbage"); ok {
		t.Errorf("garbage parsed")
	}
}

// The handler: default 168 h, 400 on a non-integer, no store -> empty,
// clamped to the longest window (31 days without a config, #1258).
func TestPropagation_Handler_1111(t *testing.T) {
	srv := &Server{}
	for _, c := range []struct {
		q    string
		code int
		h    int
	}{{"", 200, 168}, {"?hours=24", 200, 24}, {"?hours=abc", 400, 0}, {"?hours=9999", 200, propMaxHours}} {
		rec := httptest.NewRecorder()
		srv.handleAnalyticsPropagation(rec, httptest.NewRequest(http.MethodGet, "/api/analytics/propagation"+c.q, nil))
		if rec.Code != c.code {
			t.Fatalf("%s: %d", c.q, rec.Code)
		}
		if c.code != 200 {
			continue
		}
		var resp PropagationResponse
		if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil || resp.Hours != c.h || len(resp.Buckets) != c.h || resp.TopEdges == nil {
			t.Fatalf("%s: %v %+v", c.q, err, resp.Rules)
		}
	}
}

// Review F1: one live poll adds several observations of a new transmission
// before they are classified; siblings of the same poll are not "already
// counted" (one packet, one uniquePackets, a second edge counted too).
func TestPropagation_OnePollManyObservations_1111(t *testing.T) {
	s, r := propTestStore(append(propBaseNodes(), propNode("b3b3", "repeater", 60.8)), nil)
	tx := propTx(9, RouteFlood, propTestNow.Add(-time.Hour))
	tx.Observations = []*StoreObs{
		propObs("o1", `["A1B2","C3D4"]`), propObs("o2", `["A1B2","C3D4"]`), propObs("o3", `["A1B2","B3B3"]`),
	}
	var batch []propObsRef
	for _, o := range tx.Observations {
		batch = append(batch, propObsRef{tx, o})
	}
	s.prop.addObsBatch(r, batch, 0)
	resp := s.GetPropagation(24)
	for _, p := range [][2]string{{"a1b2", "c3d4"}, {"a1b2", "b3b3"}} {
		if e := propEdgeOf(resp, resp.TopEdges, p[0], p[1]); e == nil || e.Packets != 1 {
			t.Fatalf("%v: %+v", p, e)
		}
	}
	if got := resp.Buckets[len(resp.Buckets)-2].UniquePackets; got != 1 {
		t.Fatalf("uniquePackets %d, want 1", got)
	}
}

// Review F5: an edge the LRU dropped and a later observation of a marked
// transmission brings back counts that transmission.
func TestPropagation_EvictedEdgeComesBackCounted_1111(t *testing.T) {
	s, r := propTestStore(propBaseNodes(), nil)
	tx := propTx(1, RouteFlood, propTestNow.Add(-time.Hour), propObs("o1", `["A1B2","C3D4"]`))
	s.prop.addTx(r, tx)
	clear(s.prop.edges)
	o := propObs("o2", `["A1B2","C3D4"]`)
	tx.Observations = append(tx.Observations, o)
	s.prop.addObsBatch(r, []propObsRef{{tx, o}}, 0)
	resp := s.GetPropagation(24)
	if e := propEdgeOf(resp, resp.TopEdges, "a1b2", "c3d4"); e == nil || e.Packets != 1 {
		t.Fatalf("recreated edge: %+v", e)
	}
}

// Review F2: hidden edges do not show in the hourly edges / maxKm either.
func TestPropagation_HiddenNotInHourlyAggregates_1111(t *testing.T) {
	nodes := append(propBaseNodes(), propNode("b3b3", "repeater", 60.8))
	s, r := propTestStore(nodes, nil)
	s.config = &Config{NodeBlacklist: []string{propKey("b3b3")}}
	s.prop.addTx(r, propTx(1, RouteFlood, propTestNow.Add(-time.Hour), propObs("x", `["C3D4","A1B2","B3B3"]`)))
	b := s.GetPropagation(24).Buckets
	if h := b[len(b)-2]; h.Edges != 1 || h.MaxKm > 230 {
		t.Fatalf("hidden 645 km edge in the hour: %+v", h)
	}
}
