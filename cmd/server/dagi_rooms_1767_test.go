package main

import (
	"fmt"
	"testing"
)

// A room can be an endpoint of a neighbour edge without forwarding anything.
// Even a single-hop flood proves forwarding. The five-hear rule is per edge.
func TestRoomLink1767(t *testing.T) {
	for _, tc := range []struct {
		name, role string
		route      int
		path       string
		count      int
		want       int
	}{
		{"single hop", "room", RouteFlood, trPath("aa01"), 5, 1},
		{"alias", "room_server", RouteFlood, trPath("aa0100", "ff"), 5, 1},
		{"direct", "room", RouteDirect, trPath("aa01", "bb02"), 50, 0},
		{"short", "room", RouteFlood, trPath("aa"), 50, 0},
		{"malformed", "room", RouteFlood, `["aa01",`, 50, 0},
		{"quiet", "room", RouteFlood, trPath("bb02"), 50, 0},
		{"below threshold", "room", RouteFlood, trPath("aa01"), 4, 0},
		{"companion", "companion", RouteFlood, trPath("aa01"), 50, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			nodes := trNodes()
			nodes[0].Role = tc.role
			in := alInput(t, nodes, []*NeighborEdge{{NodeA: nodes[0].PublicKey, NodeB: nodes[1].PublicKey, Count: tc.count}})
			in.traffic = buildAreaTraffic(trInput(t, nodes, []trafficTx{trTx(tc.route, tc.path)}))
			got := buildAreaLinks(in, defaultAreaLinkOpts()).layers[DagiKommune].resp
			if got.Crossing != tc.want {
				t.Errorf("got %d links, want %d", got.Crossing, tc.want)
			}
		})
	}
}

// Same input before and after the role gate. 10% rooms, unique flood IDs.
func BenchmarkRoomBuild1767(b *testing.B) {
	in := acSynthetic(b, 1684, 4875)
	keys := map[string]string{}
	var txs []trafficTx
	for i := range in.nodes {
		n := &in.nodes[i]
		pk := fmt.Sprintf("%04x%060d", i+1, 0)
		keys[n.PublicKey], n.PublicKey = pk, pk
		if i%10 == 0 {
			n.Role = "room"
			txs = append(txs, trTx(RouteFlood, trPath(pk[:4])))
		}
	}
	for _, e := range in.edges {
		e.NodeA, e.NodeB = keys[e.NodeA], keys[e.NodeB]
	}
	in = alInput(b, in.nodes, in.edges)
	in.traffic = buildAreaTraffic(trInput(b, in.nodes, txs))
	s := buildAreaLinks(in, defaultAreaLinkOpts())
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		s = buildAreaLinks(in, defaultAreaLinkOpts())
	}
	b.ReportMetric(float64(len(s.edges)), "links")
}

// A room replaces a bridge in the graph, never a repeater in the
// denominator, in the three-repeater threshold or in badges.
func TestRoomCut1767(t *testing.T) {
	nodes, edges := lollandFalster()
	nodes[4].Role = "room"
	island := acNode("nexoe")
	island.Role = "room_server"
	nodes = append(nodes, island, acNode("roenne"))
	edges = append(edges, alEdge("roenne", "nexoe", 5))
	in := alInput(t, nodes, edges)
	key := nodes[4].PublicKey
	in.traffic = acTraffic(t, in)
	in.traffic.rooms = map[string]bool{key: true, island.PublicKey: true}
	snap := buildAreaLinks(in, defaultAreaLinkOpts())
	got := snap.forAreaCuts(DagiKommune, *acPlace(t, "gedser").Kommune)
	a := got.Areas[0]
	if got.Repeaters != 8 || got.MainRepeaters != 7 || got.Rooms != 2 || got.MainRooms != 1 || a.Rooms != 1 || a.Repeaters != 3 || snap.cutOffCount(key) != 3 {
		t.Fatalf("wrong counts: %+v", got)
	}
	found := false
	for _, c := range a.Cuts {
		if c.Repeater.Pubkey == key && c.Repeater.Room && c.CutOffHere == 3 {
			found = true
		}
	}
	if !found {
		t.Fatalf("missing room cut %+v", a)
	}
	g := snap.forAreaCuts(DagiKommune, *acPlace(t, "nexoe").Kommune)
	if g.Areas[0].SeparateRooms != 1 || g.Areas[0].Separate != 1 || len(g.Networks) != 1 || g.Networks[0].Repeaters != 1 || g.Networks[0].Rooms != 1 || g.Networks[0].Areas[0].Rooms != 1 {
		t.Fatalf("room not separate: %+v", g)
	}
	for _, badge := range dependBadges(nodeBadgeInput{links: snap}) {
		if badge.pk == key {
			t.Fatal("depends badge went to room")
		}
	}
	// #1813: a route passing through a room also gives a way around.
	in.edges = edges[:4]
	in.traffic = acTraffic(t, in, "vordingborg stubbekoebing 5", "stubbekoebing gedser 4")
	in.traffic.rooms = map[string]bool{key: true}
	if got := buildAreaLinks(in, defaultAreaLinkOpts()).layers[DagiKommune].cuts; got.RouteLinks != 1 || got.MainRooms != 1 {
		t.Fatalf("route rules: %+v", got)
	}
}

func TestRoomTrafficBadge1767(t *testing.T) {
	nodes := trNodes()
	nodes[0].Role = "room"
	txs := make([]trafficTx, nodeBadgeLinkMinPackets)
	for i := range txs {
		txs[i] = trTx(RouteFlood, trPath("aa01", "cc03"))
	}
	in := alInput(t, nodes, []*NeighborEdge{{NodeA: nodes[0].PublicKey, NodeB: nodes[2].PublicKey, Count: 5}})
	in.traffic = buildAreaTraffic(trInput(t, nodes, txs))
	snap := buildAreaLinks(in, defaultAreaLinkOpts())
	p := snap.layers[DagiRegion].resp.Pairs[0]
	if !p.Busiest.Room || !p.Traffic.Busiest.Room || p.Repeaters != 1 || p.Rooms != 1 {
		t.Fatalf("room should lead both: %+v", p)
	}
	if list := linkBadges(nodeBadgeInput{links: snap}); len(list) != 0 {
		t.Errorf("room or runner-up received links badge: %+v", list)
	}
	nodes[0].Role = "repeater"
	in.traffic = buildAreaTraffic(trInput(t, nodes, txs))
	if list := linkBadges(nodeBadgeInput{links: buildAreaLinks(in, defaultAreaLinkOpts())}); len(list) != 1 {
		t.Fatalf("expected a badge for a repeater: %+v", list)
	}
}

func TestRoomEvidence1767(t *testing.T) {
	nodes := trNodes()
	nodes[6].Role = "room"
	key := nodes[6].PublicKey
	in := alInput(t, nodes, []*NeighborEdge{{NodeA: key, NodeB: nodes[3].PublicKey, Count: 5}})
	for _, tc := range []struct {
		path string
		want int
	}{{"2208", 0}, {"220801", 1}, {"220802", 0}} {
		in.traffic = buildAreaTraffic(trInput(t, nodes, []trafficTx{trTx(RouteFlood, trPath(tc.path))}))
		if got := buildAreaLinks(in, defaultAreaLinkOpts()).layers[DagiKommune].resp.Crossing; got != tc.want {
			t.Errorf("%s: got %d links", tc.path, got)
		}
	}
	in.traffic = buildAreaTraffic(trInput(t, nodes, []trafficTx{trTx(RouteFlood, trPath("220801"))}))
	in.hidden = func(pk, _ string) bool { return pk == key }
	if got := buildAreaLinks(in, defaultAreaLinkOpts()).layers[DagiKommune].resp; got.Totals.Withheld != 1 || got.Crossing != 0 {
		t.Fatal("hidden room linked")
	}
	in.hidden = nil
	in.edges[0].NodeB = nodes[7].PublicKey
	if got := buildAreaLinks(in, defaultAreaLinkOpts()).layers[DagiKommune].resp; got.Totals.Doubtful != 1 || got.Crossing != 0 {
		t.Fatal("distant room linked")
	}
	in.edges[0].NodeB = nodes[5].PublicKey
	if got := buildAreaLinks(in, defaultAreaLinkOpts()).layers[DagiKommune].resp; got.Totals.Unpositioned != 1 || got.Crossing != 0 {
		t.Fatal("unplaced node linked")
	}
}
