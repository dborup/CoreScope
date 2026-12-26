package main

import (
	"fmt"
	"math/rand"
	"strings"
	"testing"
	"time"
)

// #1813: the cuts also use the routes in the packets (two repeaters next to
// each other in a flood path), and nothing is listed before the graph and
// the traffic walk cover the whole store.

// acTraffic is a walk with only these routes, "a b packets".
func acTraffic(t testing.TB, in areaLinkInput, routes ...string) *areaTrafficSnapshot {
	t.Helper()
	s := &areaTrafficSnapshot{idx: in.dagi.idx, passedOn: &passedOnCounts{}}
	for _, r := range routes {
		var a, b string
		var n int32
		if _, err := fmt.Sscan(r, &a, &b, &n); err != nil {
			t.Fatal(err)
		}
		a, b = alPK(a), alPK(b)
		if a > b {
			a, b = b, a
		}
		s.routes = append(s.routes, areaRoute{a: a, b: b, packets: n})
	}
	return s
}

// readyCuts gives srv a finished walk over no packets, so its cuts are not
// pending.
func readyCuts(t testing.TB, srv *Server) {
	t.Helper()
	dagi := srv.store.dagiSnapshot()
	if dagi == nil {
		t.Fatal("no DAGI snapshot")
	}
	srv.areaTrafficSnap.Store(buildAreaTraffic(areaTrafficInput{dagi: dagi, hours: int(srv.store.retentionHours)}))
}

func TestAreaCutsUseRoutes1813(t *testing.T) {
	for _, tc := range []struct {
		name   string
		routes []string
		added  int
		cutOff int // of Stubbekøbing
	}{
		{"none", nil, 0, 3},
		{"past it", []string{"nykoebing vordingborg 5"}, 1, 2},
		{"past it, two", []string{"nykoebing vordingborg 5", "gedser nykoebing 900"}, 2, 1},
		{"too few packets", []string{"nykoebing vordingborg 4"}, 0, 3},
		{"already a link", []string{"stubbekoebing nykoebing 50"}, 0, 3},
		{"within the island", []string{"nykoebing gedser 50"}, 1, 3},
	} {
		t.Run(tc.name, func(t *testing.T) {

			nodes, edges := lollandFalster()
			in := alInput(t, nodes, edges)
			in.traffic = acTraffic(t, in, tc.routes...)
			snap := buildAreaLinks(in, defaultAreaLinkOpts())
			if got := snap.cutOffCount(alPK("stubbekoebing")); got != tc.cutOff {
				t.Errorf("cuts off %d, want %d", got, tc.cutOff)
			}
			resp := snap.layers[DagiKommune].cuts
			if resp.RouteLinks != tc.added || resp.Pending || resp.Repeaters != 8 {
				t.Errorf("route links %d pending %v repeaters %d, want %d, false, 8", resp.RouteLinks, resp.Pending, resp.Repeaters, tc.added)
			}
			if listed := acArea(resp, acPlace(t, "gedser").Kommune.Code) != nil; listed != (tc.cutOff >= areaCutMinCutOff) {
				t.Errorf("listed = %v with %d cut off", listed, tc.cutOff)
			}
			// M1's links are the neighbour graph's alone.
			if len(snap.edges) != len(edges) || resp.Totals.Placed != len(edges) {
				t.Errorf("%d links, placed %d, want %d", len(snap.edges), resp.Totals.Placed, len(edges))
			}
			depends := false
			for _, b := range dependBadges(nodeBadgeInput{links: snap}) {
				depends = depends || b.pk == alPK("stubbekoebing")
			}
			if depends != (tc.cutOff >= nodeBadgeMinCutOff) {
				t.Errorf("badge = %v with %d cut off", depends, tc.cutOff)
			}
		})
	}
}

// A route gives a repeater nobody heard an advert of its place in the
// network, with its name.
func TestAreaCutsRouteOnlyRepeater1813(t *testing.T) {
	nodes, edges := lollandFalster()
	nodes = append(nodes, acNode("naestved"))
	in := alInput(t, nodes, edges)
	in.traffic = acTraffic(t, in, "naestved gedser 9")
	snap := buildAreaLinks(in, defaultAreaLinkOpts())
	if resp := snap.layers[DagiKommune].cuts; resp.Repeaters != 9 || resp.MainRepeaters != 9 {
		t.Errorf("repeaters %d main %d, want 9", resp.Repeaters, resp.MainRepeaters)
	}
	if got := snap.cutOffRepeaters(alPK("stubbekoebing")); len(got) != 4 {
		t.Errorf("cuts off %v, want 4 with Næstved", got)
	}
}

// M1's rules hold for a route's ends, by the current node list.
func TestAreaCutsRouteRules1813(t *testing.T) {
	nodes, edges := lollandFalster()
	room := alNode("slagelse", "room")
	far := acNode("roenne")
	noPos := nodeInfo{PublicKey: alPK("nowhere"), Name: "nowhere", Role: "repeater"}
	nodes = append(nodes, room, far, noPos, acNode("holbaek"))
	in := alInput(t, nodes, edges)
	in.hidden = func(pk, _ string) bool { return pk == alPK("holbaek") }
	in.traffic = acTraffic(t, in, "gedser slagelse 50", "gedser roenne 50", "gedser nowhere 50", "gedser holbaek 50", "gedser gone 50")
	placed, _, _, _, names := filterAreaLinks(in, defaultAreaLinkOpts())
	all, added := addRouteLinks(placed, in, defaultAreaLinkOpts(), names)
	if added != 0 || len(all) != len(placed) {
		t.Errorf("added %d: %+v", added, all)
	}
	if _, named := names[alPK("holbaek")]; named {
		t.Error("a hidden repeater's name was kept")
	}
}

// The walk counts a pair once per packet, in either direction, and only
// placed flood hops within the distance limit.
func TestAreaTrafficRoutes1813(t *testing.T) {
	var txs []trafficTx
	for i := 0; i < 5; i++ {
		p := trPath("aa01", "bb02", "bb02", "cc03") // an echo is no hop
		if i%2 == 1 {
			p = trPath("cc03", "bb02", "aa01")
		}
		txs = append(txs, trTx(RouteFlood, p, p, trPath("aa01", "bb02")))
	}
	for i := 0; i < 4; i++ { // one packet short
		txs = append(txs, trTx(RouteFlood, trPath("cc03", "dd04"), trPath("cc03", "dd04")))
	}
	for i := 0; i < 9; i++ {
		txs = append(txs, trTx(RouteDirect, trPath("aa01", "dd04")), // not flood
			trTx(RouteFlood, trPath("aa01", "220802")),       // Rønne: too far
			trTx(RouteFlood, trPath("aa01", "2208", "dd04")), // shared prefix
			trTx(RouteFlood, trPath("aa01", "ff06")),         // abroad, also a route
			trTx(RouteFlood, trPath("aa", "dd")))             // 1 byte
	}
	for i := 0; i < 6; i++ { // no position
		txs = append(txs, trTx(RouteFlood, trPath("aa01", "1107")))
	}
	nodes := trNodes()
	s := buildAreaTraffic(trInput(t, nodes, txs))
	pk := func(i int) string { return strings.ToLower(nodes[i].PublicKey) }
	want := fmt.Sprint([]areaRoute{{pk(0), pk(1), 5}, {pk(0), pk(4), 9}, {pk(1), pk(2), 5}})
	if got := fmt.Sprint(s.routes); got != want {
		t.Errorf("routes = %s\nwant %s", got, want)
	}
}

func TestRouteCounterCap1813(t *testing.T) {
	c := routeCounter{ids: map[uint64]int32{}}
	for i := int32(1); i <= areaRouteMaxTracked+10; i++ {
		c.add(0, i, 1)
	}
	if len(c.list) != areaRouteMaxTracked || len(c.ids) != areaRouteMaxTracked {
		t.Errorf("tracks %d, want %d", len(c.list), areaRouteMaxTracked)
	}
	c.add(1, 0, 2)
	c.add(0, 1, 2)
	if c.list[0].packets != 2 {
		t.Errorf("a tracked pair has %d packets, want 2", c.list[0].packets)
	}
}

func TestAreaCutsPending1813(t *testing.T) {
	srv, router := newAreaLinksServer(t, dagiSeedConfig())
	get := func(q string) (r AreaCutsResponse) {
		dagiGetJSON(t, router, "/api/analytics/dagi-links/cuts"+q, &r)
		return r
	}
	area := "?layer=landsdel&area=" + dagiLandsdelFyn
	check := func(when string, pending bool, repeaters int) {
		t.Helper()
		for _, q := range []string{"", area} {
			if r := get(q); r.Pending != pending || r.Repeaters != repeaters {
				t.Errorf("%s %q: pending %v repeaters %d, want %v %d", when, q, r.Pending, r.Repeaters, pending, repeaters)
			}
		}
	}
	check("no walk yet", true, 0)
	readyCuts(t, srv)
	check("ready", false, 3)
	g := alSeedGraph(srv.neighborGraph.Load().AllEdges()...)
	g.markPartial()
	srv.neighborGraph.Store(g)
	check("graph of part of the data", true, 0)
	if b := dependBadges(nodeBadgeInput{links: srv.areaLinks()}); len(b) != 0 {
		t.Errorf("badges while pending: %+v", b)
	}
	// The links themselves are served as before.
	var links AreaLinksResponse
	dagiGetJSON(t, router, "/api/analytics/dagi-links", &links)
	if len(links.Pairs) != 1 {
		t.Errorf("pairs while pending: %+v", links.Pairs)
	}
}

// A graph whose build began before the startup load ended is partial; the
// next one is not.
func TestNeighborGraphPartialUntilLoaded1813(t *testing.T) {
	srv, _ := newDagiServer(t, dagiSeedConfig(), "memory")
	srv.store.startupLoadStarted.Store(true)
	if !srv.getNeighborGraph().isPartial() {
		t.Error("first graph during the load: not partial")
	}
	srv.rebuildNeighborGraph()
	if !srv.neighborGraph.Load().isPartial() {
		t.Error("rebuilt during the load: not partial")
	}
	srv.store.signalStartupLoadDone()
	srv.rebuildNeighborGraph()
	if srv.neighborGraph.Load().isPartial() {
		t.Error("rebuilt after the load: partial")
	}
}

// The end of the startup load rebuilds the graph at once, one time.
func TestNeighborGraphLoopRebuildsWhenLoaded1813(t *testing.T) {
	ticks, loaded, stop := make(chan time.Time), make(chan struct{}), make(chan struct{})
	got, done := make(chan bool, 8), make(chan struct{})
	go func() {
		defer close(done)
		runNeighborGraphLoop(ticks, loaded, stop, 2, func(rebuild bool) { got <- rebuild })
	}()
	ticks <- time.Now() // tick 1: responses only
	close(loaded)
	seq := []bool{<-got, <-got}
	ticks <- time.Now() // tick 2: the cadence is unchanged
	seq = append(seq, <-got)
	close(stop)
	<-done
	if fmt.Sprint(seq) != "[false true true]" || len(got) != 0 {
		t.Errorf("steps %v and %d more, want [false true true]", seq, len(got))
	}
}

// Repeaters abroad are a way around, and are never counted themselves.
func TestAreaCutsOverAbroad1813(t *testing.T) {
	skaane := func(name string, lat, lon float64) nodeInfo {
		return nodeInfo{PublicKey: alPK(name), Name: name, Role: "repeater", Lat: lat, Lon: lon, HasGPS: true}
	}
	nodes, edges := lollandFalster()
	nodes = append(nodes, skaane("trelleborg", 55.375, 13.157), skaane("ystad", 55.43, 13.82), skaane("rostock", 54.09, 12.10))
	cut := func(routes ...string) (*areaLinksSnapshot, AreaCutsResponse) {
		in := alInput(t, nodes, edges)
		in.traffic = acTraffic(t, in, routes...)
		s := buildAreaLinks(in, defaultAreaLinkOpts())
		return s, s.layers[DagiKommune].cuts
	}
	// Three abroad behind Stubbekøbing count nothing, listed or not.
	s, r := cut("stubbekoebing rostock 50", "rostock trelleborg 1", "stubbekoebing trelleborg 50", "trelleborg ystad 50")
	if n := s.cutOffCount(alPK("stubbekoebing")); n != 3 || len(s.cutOffRepeaters(alPK("stubbekoebing"))) != 3 {
		t.Errorf("cuts off %d, want the 3 in Denmark", n)
	}
	if r.Repeaters != 8 || r.MainRepeaters != 8 || len(r.Networks) != 0 || r.RouteLinks != 3 {
		t.Errorf("repeaters %d main %d networks %v routes %d", r.Repeaters, r.MainRepeaters, r.Networks, r.RouteLinks)
	}
	// Around it over Rostock: Gedser is reached without Stubbekøbing.
	s, _ = cut("gedser rostock 50", "rostock nykoebing 50", "rostock vordingborg 50")
	if n := s.cutOffCount(alPK("stubbekoebing")); n != 1 {
		t.Errorf("cuts off %d with a way over Rostock, want 1", n)
	}
	// One abroad that carries all of it is listed without an area, and
	// gets no badge.
	edges = edges[:4] // Fyn, Korsør and Vordingborg
	s, r = cut("vordingborg rostock 50", "rostock gedser 50", "rostock nykoebing 50", "rostock stubbekoebing 50")
	a := acArea(r, acPlace(t, "gedser").Kommune.Code)
	if a == nil || len(a.Cuts) != 1 || a.Cuts[0].Repeater != (AreaLinkNode{Pubkey: alPK("rostock"), Name: "rostock"}) || a.Cuts[0].CutOffHere != 3 {
		t.Fatalf("Guldborgsund = %+v", a)
	}
	for _, b := range dependBadges(nodeBadgeInput{links: s}) {
		if b.pk == alPK("rostock") {
			t.Error("a repeater abroad got a badge")
		}
	}
	// A separate network abroad is not listed.
	if _, r = cut("trelleborg ystad 50", "gedser nykoebing 50"); len(r.Networks) != 1 {
		t.Errorf("networks = %+v, want Guldborgsund's alone", r.Networks)
	}
}

// germany is six repeaters around Rostock, all linked, and Stubbekøbing's
// route to them.
func germany() (nodes []nodeInfo, routes []string) {
	for _, g := range []struct {
		name     string
		lat, lon float64
	}{{"rostock", 54.09, 12.10}, {"warnemuende", 54.18, 12.08}, {"doberan", 54.10, 11.91},
		{"guestrow", 53.79, 12.17}, {"ribnitz", 54.24, 12.43}, {"tessin", 54.03, 12.46}} {
		for _, n := range nodes {
			routes = append(routes, n.Name+" "+g.name+" 50")
		}
		nodes = append(nodes, nodeInfo{PublicKey: alPK(g.name), Name: g.name, Role: "repeater", Lat: g.lat, Lon: g.lon, HasGPS: true})
	}
	return nodes, append(routes, "stubbekoebing rostock 50")
}

// A piece abroad larger than the Danish one does not decide what stays
// (review F1).
func TestAreaCutsAbroadPieceNeverStays1813(t *testing.T) {
	nodes := acNodes("odense", "nyborg", "korsoer", "vordingborg", "stubbekoebing", "gedser")
	edges := []*NeighborEdge{
		alEdge("odense", "nyborg", 40), alEdge("nyborg", "korsoer", 40), alEdge("odense", "korsoer", 40),
		alEdge("korsoer", "vordingborg", 40), alEdge("vordingborg", "stubbekoebing", 40), alEdge("stubbekoebing", "gedser", 40),
	}
	ger, routes := germany()
	in := alInput(t, append(nodes, ger...), edges)
	in.traffic = acTraffic(t, in, routes...)
	snap := buildAreaLinks(in, defaultAreaLinkOpts())
	for name, want := range map[string]int{"stubbekoebing": 1, "vordingborg": 2, "korsoer": 2, "rostock": 0} {
		if n, l := snap.cutOffCount(alPK(name)), snap.cutOffRepeaters(alPK(name)); n != want || len(l) != want {
			t.Errorf("%s cuts off %d %v, want %d", name, n, l, want)
		}
	}
	if b := dependBadges(nodeBadgeInput{links: snap}); len(b) != 0 {
		t.Errorf("badges %+v", b)
	}
}

// The main network is the one with the most repeaters in Denmark.
func TestAreaCutsMainByPlaced1813(t *testing.T) {
	nodes := acNodes("odense", "nyborg", "korsoer", "assens", "nykoebing", "gedser")
	edges := []*NeighborEdge{alEdge("odense", "nyborg", 40), alEdge("nyborg", "korsoer", 40), alEdge("odense", "assens", 40), alEdge("nykoebing", "gedser", 40)}
	ger, routes := germany()
	in := alInput(t, append(nodes, ger...), edges)
	in.traffic = acTraffic(t, in, append(routes[:len(routes)-1], "gedser rostock 50")...)
	r := buildAreaLinks(in, defaultAreaLinkOpts()).layers[DagiKommune].cuts
	if r.Repeaters != 6 || r.MainRepeaters != 4 || len(r.Networks) != 1 || r.Networks[0].Repeaters != 2 {
		t.Errorf("repeaters %d main %d networks %+v, want 6 4 [2]", r.Repeaters, r.MainRepeaters, r.Networks)
	}
}

// A hidden repeater within reach adds no route and is not in the answer.
func TestAreaCutsHiddenRoute1813(t *testing.T) {
	nodes, edges := lollandFalster()
	in := alInput(t, append(nodes, acNode("naestved")), edges)
	in.hidden = func(pk, _ string) bool { return pk == alPK("naestved") }
	in.traffic = acTraffic(t, in, "naestved gedser 50", "naestved korsoer 50")
	snap := buildAreaLinks(in, defaultAreaLinkOpts())
	r := snap.layers[DagiKommune].cuts
	if r.RouteLinks != 0 || r.Repeaters != 8 || strings.Contains(string(snap.layers[DagiKommune].cutsJSON), alPK("naestved")) {
		t.Errorf("route links %d repeaters %d, want 0 8 and no hidden key", r.RouteLinks, r.Repeaters)
	}
	if n := snap.cutOffCount(alPK("stubbekoebing")); n != 3 {
		t.Errorf("cuts off %d, want 3", n)
	}
}

// A build that began before the load ended and finished after it is partial.
func TestNeighborGraphSpanningLoadEnd1813(t *testing.T) {
	srv, _ := newDagiServer(t, dagiSeedConfig(), "memory")
	srv.store.startupLoadStarted.Store(true)
	srv.buildGraphFn = func() *NeighborGraph {
		srv.store.signalStartupLoadDone()
		return NewNeighborGraph()
	}
	srv.rebuildNeighborGraph()
	if !srv.neighborGraph.Load().isPartial() {
		t.Error("not partial")
	}
}

// Counting some nodes agrees with removing each node by hand, on random
// graphs.
func TestCutPiecesCountOnly1813(t *testing.T) {
	rng := rand.New(rand.NewSource(1813))
	for round := 0; round < 300; round++ {
		n := 2 + rng.Intn(14)
		var pairs [][2]string
		for i := 0; i < n+rng.Intn(4); i++ {
			pairs = append(pairs, [2]string{fmt.Sprintf("n%02d", rng.Intn(n)), fmt.Sprintf("n%02d", rng.Intn(n))})
		}
		keys, adj := newCutGraph(pairs)
		cp := computeCutPieces(keys, adj)
		in := make([]bool, len(keys))
		for i := range in {
			in[i] = rng.Intn(3) > 0
		}
		cp.countOnly(func(u int32) bool { return in[u] })
		for v := range keys {
			// The counted nodes per piece of v's component without v.
			seen := make([]bool, len(keys))
			seen[v] = true
			total, best := 0, 0
			for _, s := range adj[v] {
				if seen[s] {
					continue
				}
				seen[s] = true
				size := 0
				for st := []int32{s}; len(st) > 0; {
					u := st[len(st)-1]
					st = st[:len(st)-1]
					size += btoi(in[u])
					for _, w := range adj[u] {
						if !seen[w] {
							seen[w] = true
							st = append(st, w)
						}
					}
				}
				total += size
				if size > best {
					best = size
				}
			}
			visited := 0
			cp.cutOff(int32(v), func(u int32) {
				visited++
				if !in[u] || int(u) == v {
					t.Fatalf("round %d: visits %s", round, keys[u])
				}
			})
			if got := cp.cutOffCount(int32(v)); got != total-best || visited != got {
				t.Fatalf("round %d %s: cuts off %d, visits %d, want %d", round, keys[v], got, visited, total-best)
			}
		}
	}
}
