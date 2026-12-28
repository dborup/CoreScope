package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strconv"
	"strings"
	"testing"
	"time"
)

// #951 M1: which repeaters an observer's traffic depends on (relay_graph.go).
// Keys and nodes come from the #1111 test helpers (propKey, propNode).

const relayTestAnchor = "obs-anchor"

func relayTestResolver(extra ...string) *propResolver {
	nodes := []nodeInfo{
		propNode("a1b2", "repeater", 55.0),
		propNode("c3d4", "repeater", 55.1),
		propNode("e5f6", "repeater", 55.2),
		propNode("0a0b", "room", 55.3),
		propNode("d0d0", "repeater", 55.4),
		propNode("d1d1", "repeater", 55.5),
		propNode("d2d2", "repeater", 55.6),
		propNode("b0b0", "companion", 55.7),                            // not relay-capable: never named
		{PublicKey: propKey("f0f0"), Name: "No GPS", Role: "repeater"}, // named without a position
	}
	ex := map[string]struct{}{}
	for _, k := range extra {
		ex[k] = struct{}{}
	}
	return newPropResolver(nodes, []string{relayTestAnchor}, ex)
}

func relayOpts() relayGraphOpts {
	return relayGraphOpts{maxObs: relayMaxObs, minEdgeCount: 1, maxEdges: relayMaxEdges, maxNodes: relayMaxNodes}
}

// relayFlood is one flood copy of packet tx heard at second ts.
func relayFlood(tx int, ts int64, path string) relayObs {
	return relayObs{txID: tx, ts: ts, path: path, flood: true}
}

func relayNodeOf(g relayGraph, prefix string) *RelayGraphNode {
	key := propKey(prefix)
	for i := range g.Nodes {
		if g.Nodes[i].Key == key || g.Nodes[i].Key == "?"+strings.ToUpper(prefix) {
			return &g.Nodes[i]
		}
	}
	return nil
}

func relayEdgeOf(g relayGraph, from, to string) *RelayGraphEdge {
	for i := range g.Edges {
		if g.Edges[i].From == from && g.Edges[i].To == to {
			return &g.Edges[i]
		}
	}
	return nil
}

// Flood only, judged by each observation's own route: a direct copy of the
// same packet draws nothing and is counted in totals.
func TestRelayGraph_FloodOnly_951(t *testing.T) {
	in := []relayObs{
		relayFlood(1, 100, `["A1B2"]`),
		{txID: 1, ts: 101, path: `["C3D4"]`, flood: false},
		{txID: 2, ts: 102, path: `["E5F6"]`, flood: false},
	}
	g := buildRelayGraph(in, relayTestResolver(), relayOpts())
	if g.Totals.Observations != 3 || g.Totals.FloodObservations != 1 || g.Totals.DirectObservations != 2 || g.Totals.DirectPackets != 1 {
		// #951 review 11: tx1's flood copy is counted, so only tx2 is a
		// direct packet that is left out.
		t.Fatalf("totals: %+v", g.Totals)
	}
	if g.Totals.Packets != 1 {
		t.Fatalf("packets = %d, want 1 (a direct-only packet is not a received flood packet)", g.Totals.Packets)
	}
	if relayNodeOf(g, "c3d4") != nil || relayNodeOf(g, "e5f6") != nil {
		t.Fatalf("a direct path was drawn: %+v", g.Nodes)
	}
	if n := relayNodeOf(g, "a1b2"); n == nil || n.Packets != 1 {
		t.Fatalf("flood hop missing: %+v", g.Nodes)
	}
}

// Path order: the last hop is the observer's neighbour, path[0] the first
// relay after the origin (firmware Mesh.cpp routeRecvPacket appends).
func TestRelayGraph_PathOrderLastHopNextToObserver_951(t *testing.T) {
	in := []relayObs{relayFlood(1, 100, `["A1B2","C3D4","E5F6"]`)}
	opt := relayOpts()
	opt.anchorID = relayTestAnchor
	g := buildRelayGraph(in, relayTestResolver(), opt)
	if relayEdgeOf(g, propKey("e5f6"), relayTestAnchor) == nil {
		t.Fatalf("last hop -> observer edge missing: %+v", g.Edges)
	}
	if relayEdgeOf(g, propKey("a1b2"), propKey("c3d4")) == nil || relayEdgeOf(g, propKey("c3d4"), propKey("e5f6")) == nil {
		t.Fatalf("hop edges: %+v", g.Edges)
	}
	if relayEdgeOf(g, propKey("a1b2"), relayTestAnchor) != nil {
		t.Fatalf("first hop drawn next to the observer: %+v", g.Edges)
	}
	if l := relayNodeOf(g, "e5f6").Layer; l != 1 {
		t.Fatalf("last hop layer = %d, want 1", l)
	}
	if l := relayNodeOf(g, "a1b2").Layer; l != 3 {
		t.Fatalf("first hop layer = %d, want 3", l)
	}
}

// Unresolved and 1-byte hops are kept as their own nodes and never flagged,
// however much traffic they carry.
func TestRelayGraph_UnresolvedKeptNeverFlagged_951(t *testing.T) {
	var in []relayObs
	for i := 0; i < 120; i++ {
		first := []string{"D0D0", "D1D1", "D2D2"}[i%3]
		in = append(in, relayFlood(i, int64(i), `["`+first+`","FFEE"]`))
		in = append(in, relayFlood(1000+i, int64(i), `["`+first[:2]+`","EF"]`))
	}
	g := buildRelayGraph(in, relayTestResolver(), relayOpts())
	for _, tok := range []string{"FFEE", "EF", "D0"} {
		n := relayNodeOf(g, tok)
		if n == nil {
			t.Fatalf("unresolved %s dropped: %+v", tok, g.Nodes)
		}
		if n.Resolved || n.Dependency || n.Name != "" || n.Lat != nil {
			t.Fatalf("unresolved %s named or flagged: %+v", tok, n)
		}
		if n.Prefix != tok {
			t.Fatalf("prefix = %q, want %q", n.Prefix, tok)
		}
	}
	if n := relayNodeOf(g, "FFEE"); n.SoleShare != 0.5 {
		t.Fatalf("unknown prefix sole share = %v, want 0.5", n.SoleShare)
	}
	if g.Totals.OneBytePackets != 120 {
		t.Fatalf("one-byte packets = %d, want 120", g.Totals.OneBytePackets)
	}
	// 240 FFEE/EF hops plus 120 1-byte first hops are unresolved, of 480.
	if g.Totals.Hops != 480 || g.Totals.UnresolvedHops != 360 {
		t.Fatalf("hops %d unresolved %d", g.Totals.Hops, g.Totals.UnresolvedHops)
	}
}

// A companion and an ambiguous prefix are never named; a relay without a
// position is named (it just has no lat/lon).
func TestRelayGraph_ResolutionRules_951(t *testing.T) {
	r := relayTestResolver(propKey("c3d4ff")) // c3d4 collides with a hidden extra key
	in := []relayObs{relayFlood(1, 1, `["B0B0","C3D4","F0F0"]`)}
	g := buildRelayGraph(in, r, relayOpts())
	if n := relayNodeOf(g, "B0B0"); n == nil || n.Resolved {
		t.Fatalf("companion named: %+v", g.Nodes)
	}
	if n := relayNodeOf(g, "C3D4"); n == nil || n.Resolved {
		t.Fatalf("ambiguous prefix named: %+v", g.Nodes)
	}
	n := relayNodeOf(g, "f0f0")
	if n == nil || !n.Resolved || n.Name != "No GPS" || n.Lat != nil || n.Lon != nil {
		t.Fatalf("relay without position: %+v", n)
	}
}

// Zero-hop flood packets came straight from the source: counted, they make
// no repeater a sole path.
func TestRelayGraph_ZeroHop_951(t *testing.T) {
	in := []relayObs{
		relayFlood(1, 1, `[]`),
		relayFlood(1, 2, `["A1B2"]`),
		relayFlood(2, 3, `[]`),
	}
	g := buildRelayGraph(in, relayTestResolver(), relayOpts())
	if g.Totals.ZeroHopPackets != 2 || g.Totals.Packets != 2 {
		t.Fatalf("totals: %+v", g.Totals)
	}
	n := relayNodeOf(g, "a1b2")
	if n == nil || n.Share != 0.5 || n.SoleShare != 0 || n.SolePackets != 0 {
		t.Fatalf("a1b2 after a zero-hop copy: %+v", n)
	}
}

// Rule B: share counts a packet when any copy went through R; sole share only
// when every copy did. Counted over unique packets, not observations.
func TestRelayGraph_ShareVsSoleShare_951(t *testing.T) {
	in := []relayObs{
		relayFlood(1, 1, `["E5F6","A1B2"]`),
		relayFlood(1, 2, `["E5F6","C3D4"]`),
		relayFlood(1, 3, `["E5F6","C3D4"]`), // a third copy does not count twice
		relayFlood(2, 4, `["A1B2"]`),
	}
	g := buildRelayGraph(in, relayTestResolver(), relayOpts())
	if g.Totals.Packets != 2 || g.Totals.FloodObservations != 4 {
		t.Fatalf("totals: %+v", g.Totals)
	}
	e, a, c := relayNodeOf(g, "e5f6"), relayNodeOf(g, "a1b2"), relayNodeOf(g, "c3d4")
	if e.Packets != 1 || e.SolePackets != 1 || e.Share != 0.5 || e.SoleShare != 0.5 {
		t.Fatalf("e5f6 (in every copy of packet 1): %+v", e)
	}
	if a.Packets != 2 || a.SolePackets != 1 || a.Share != 1 || a.SoleShare != 0.5 {
		t.Fatalf("a1b2 (one copy of packet 1, sole for packet 2): %+v", a)
	}
	if c.Packets != 1 || c.SolePackets != 0 {
		t.Fatalf("c3d4 (two of three copies): %+v", c)
	}
	if ed := relayEdgeOf(g, propKey("e5f6"), propKey("c3d4")); ed == nil || ed.Count != 2 {
		t.Fatalf("edges count observations: %+v", g.Edges)
	}
	// Ranked by sole share, then share.
	if g.Nodes[0].Key != propKey("a1b2") {
		t.Fatalf("order: %s first", g.Nodes[0].Key)
	}
}

// A hop repeated inside one copy counts once for that copy.
func TestRelayGraph_LoopInOneCopyCountsOnce_951(t *testing.T) {
	in := []relayObs{relayFlood(1, 1, `["A1B2","C3D4","A1B2"]`), relayFlood(1, 2, `["C3D4"]`)}
	g := buildRelayGraph(in, relayTestResolver(), relayOpts())
	if a := relayNodeOf(g, "a1b2"); a.Packets != 1 || a.SolePackets != 0 {
		t.Fatalf("a1b2 in one of two copies: %+v", a)
	}
	if c := relayNodeOf(g, "c3d4"); c.SolePackets != 1 {
		t.Fatalf("c3d4 in both copies: %+v", c)
	}
}

// The dependency rule: resolved, sole share >= 20 %, >= 50 sole packets and
// sole packets from >= 2 first-relay areas (one chatty sender is not enough).
func TestRelayGraph_DependencyRule_951(t *testing.T) {
	build := func(n int, firsts []string, others int) *RelayGraphNode {
		var in []relayObs
		for i := 0; i < n; i++ {
			in = append(in, relayFlood(i, int64(i), `["`+firsts[i%len(firsts)]+`","A1B2"]`))
		}
		for i := 0; i < others; i++ {
			in = append(in, relayFlood(10000+i, int64(i), `["C3D4"]`))
		}
		return relayNodeOf(buildRelayGraph(in, relayTestResolver(), relayOpts()), "a1b2")
	}
	two := []string{"D0D0", "D1D1"}
	if n := build(60, two, 0); !n.Dependency || n.SenderAreas != 2 {
		t.Fatalf("60 sole packets from 2 areas: %+v", n)
	}
	if n := build(60, []string{"D0D0"}, 0); n.Dependency || n.SenderAreas != 1 {
		t.Fatalf("one sender area flagged: %+v", n)
	}
	if n := build(49, two, 0); n.Dependency {
		t.Fatalf("49 sole packets flagged: %+v", n)
	}
	if n := build(50, two, 0); !n.Dependency {
		t.Fatalf("exactly 50 sole packets not flagged: %+v", n)
	}
	// 60 of 300 = 20 % exactly is a dependency, 60 of 301 is not.
	if n := build(60, two, 240); !n.Dependency {
		t.Fatalf("20 %% sole share not flagged: %+v", n)
	}
	if n := build(60, two, 241); n.Dependency {
		t.Fatalf("below 20 %% sole share flagged: %+v", n)
	}
	// The first relay itself is an area: a1b2 first for all its packets.
	var in []relayObs
	for i := 0; i < 60; i++ {
		in = append(in, relayFlood(i, int64(i), `["A1B2"]`))
	}
	if n := relayNodeOf(buildRelayGraph(in, relayTestResolver(), relayOpts()), "a1b2"); n.SenderAreas != 1 || n.Dependency {
		t.Fatalf("own first relay: %+v", n)
	}
}

// The same data gives the same answer whatever order it arrives in: the
// sender area is the first relay of the packet's earliest copy.
func TestRelayGraph_DeterministicOrder_951(t *testing.T) {
	var in []relayObs
	for i := 0; i < 60; i++ {
		in = append(in, relayFlood(i, 10, `["D1D1","A1B2"]`), relayFlood(i, 5, `["D0D0","A1B2"]`))
	}
	rev := make([]relayObs, len(in))
	for i := range in {
		rev[len(in)-1-i] = in[i]
	}
	a := buildRelayGraph(in, relayTestResolver(), relayOpts())
	b := buildRelayGraph(rev, relayTestResolver(), relayOpts())
	ja, _ := json.Marshal(a)
	jb, _ := json.Marshal(b)
	if string(ja) != string(jb) {
		t.Fatalf("order changed the answer:\n%s\n%s", ja, jb)
	}
	if n := relayNodeOf(a, "a1b2"); n.SenderAreas != 1 || n.Dependency {
		t.Fatalf("every packet's earliest copy came via D0D0: %+v", n)
	}
}

// A 1-byte packet is counted as such even when its first copy is zero-hop.
func TestRelayGraph_OneByteAnyCopy_951(t *testing.T) {
	g := buildRelayGraph([]relayObs{relayFlood(1, 1, `[]`), relayFlood(1, 2, `["AB"]`)}, relayTestResolver(), relayOpts())
	if g.Totals.OneBytePackets != 1 {
		t.Fatalf("one-byte packets = %d, want 1", g.Totals.OneBytePackets)
	}
}

// The observer's own key on a path (an echo of its own retransmission) is
// not a repeater it depends on.
func TestRelayGraph_AnchorHopDropped_951(t *testing.T) {
	opt := relayOpts()
	opt.anchorKey = propKey("d0d0")
	opt.anchorID = "D0D0" + strings.Repeat("0", 60)
	g := buildRelayGraph([]relayObs{relayFlood(1, 1, `["A1B2","D0D0"]`)}, relayTestResolver(), opt)
	if relayNodeOf(g, "d0d0") != nil {
		t.Fatalf("anchor listed as its own relay: %+v", g.Nodes)
	}
	if relayEdgeOf(g, propKey("a1b2"), opt.anchorID) == nil {
		t.Fatalf("edge to the observer: %+v", g.Edges)
	}
}

// The observer's own key is dropped every time it is seen, not only the
// first: in a second copy, and twice in one copy. The lookup of the second
// one read a node that does not exist (#1689).
func TestRelayGraph_AnchorHopSeenAgain_1689(t *testing.T) {
	opt := relayOpts()
	opt.anchorKey = propKey("d0d0")
	opt.anchorID = "D0D0" + strings.Repeat("0", 60)
	with := buildRelayGraph([]relayObs{
		relayFlood(1, 1, `["A1B2","D0D0"]`),
		relayFlood(2, 2, `["C3D4","D0D0","A1B2","D0D0"]`),
		relayFlood(3, 3, `["d0d0","A1B2"]`),
	}, relayTestResolver(), opt)
	without := buildRelayGraph([]relayObs{
		relayFlood(1, 1, `["A1B2"]`),
		relayFlood(2, 2, `["C3D4","A1B2"]`),
		relayFlood(3, 3, `["A1B2"]`),
	}, relayTestResolver(), opt)
	if len(with.Nodes) != 2 || relayNodeOf(with, "d0d0") != nil {
		t.Fatalf("nodes = %+v", with.Nodes)
	}
	if with.Totals.UnresolvedHops != 0 || with.Totals.Packets != 3 {
		t.Errorf("totals = %+v", with.Totals)
	}
	if !reflect.DeepEqual(with.Nodes, without.Nodes) || !reflect.DeepEqual(with.Edges, without.Edges) {
		t.Errorf("with the own hops:\n%+v %+v\nwithout:\n%+v %+v", with.Nodes, with.Edges, without.Nodes, without.Edges)
	}
}

// The observer's own hop alone, first, last and in two hash sizes, each in
// two copies so the cached lookup runs too: the same graph as without it
// (#1719, PR 1691 review nit 4).
func TestRelayGraph_AnchorHopEveryPosition_1719(t *testing.T) {
	opt := relayOpts()
	opt.anchorKey = propKey("d0d0")
	opt.anchorID = "D0D0" + strings.Repeat("0", 60)
	for _, tc := range []struct{ name, with, without string }{
		{"alone", `["D0D0"]`, `[]`},
		{"twice alone", `["D0D0","D0D0"]`, `[]`},
		{"first", `["D0D0","A1B2"]`, `["A1B2"]`},
		{"last", `["A1B2","D0D0"]`, `["A1B2"]`},
		{"two hash sizes", `["D0D000","A1B2","D0D0"]`, `["A1B2"]`},
		{"lower case, 3 bytes", `["d0d000","A1B2"]`, `["A1B2"]`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			with := buildRelayGraph([]relayObs{relayFlood(1, 1, tc.with), relayFlood(2, 2, tc.with)}, relayTestResolver(), opt)
			without := buildRelayGraph([]relayObs{relayFlood(1, 1, tc.without), relayFlood(2, 2, tc.without)}, relayTestResolver(), opt)
			if relayNodeOf(with, "d0d0") != nil || with.Totals.UnresolvedHops != 0 || with.Totals.Packets != 2 {
				t.Fatalf("nodes %+v totals %+v", with.Nodes, with.Totals)
			}
			if !reflect.DeepEqual(with.Nodes, without.Nodes) || !reflect.DeepEqual(with.Edges, without.Edges) {
				t.Errorf("with the own hop:\n%+v %+v\nwithout:\n%+v %+v", with.Nodes, with.Edges, without.Nodes, without.Edges)
			}
		})
	}
}

// A path that is not a plain array of strings is skipped, not half-read.
func TestRelayGraph_BadPathSkipped_951(t *testing.T) {
	g := buildRelayGraph([]relayObs{relayFlood(1, 1, `["A1B2",`), relayFlood(2, 2, `["C3D4"]`)}, relayTestResolver(), relayOpts())
	if relayNodeOf(g, "a1b2") != nil || g.Totals.Packets != 1 {
		t.Fatalf("bad path read: %+v %+v", g.Nodes, g.Totals)
	}
}

// Bounds: edges below the minimum count are dropped; the edge, node and
// observation caps cut and set truncated.
func TestRelayGraph_Caps_951(t *testing.T) {
	var in []relayObs
	for i := 0; i < 3; i++ {
		in = append(in, relayFlood(i, int64(i), `["A1B2","C3D4"]`))
	}
	for i := 0; i < 2; i++ {
		in = append(in, relayFlood(10+i, int64(10+i), `["E5F6","C3D4"]`))
	}
	opt := relayOpts()
	opt.minEdgeCount = 3
	g := buildRelayGraph(in, relayTestResolver(), opt)
	if relayEdgeOf(g, propKey("a1b2"), propKey("c3d4")) == nil {
		t.Fatalf("edge at the minimum dropped: %+v", g.Edges)
	}
	if relayEdgeOf(g, propKey("e5f6"), propKey("c3d4")) != nil {
		t.Fatalf("edge below the minimum kept: %+v", g.Edges)
	}
	if g.Totals.Truncated {
		t.Fatal("the minimum count is a filter, not truncation")
	}

	opt = relayOpts()
	opt.maxEdges = 1
	if g := buildRelayGraph(in, relayTestResolver(), opt); len(g.Edges) != 1 || !g.Totals.Truncated {
		t.Fatalf("edge cap: %d edges, truncated %v", len(g.Edges), g.Totals.Truncated)
	}

	opt = relayOpts()
	opt.maxNodes = 2
	g = buildRelayGraph(in, relayTestResolver(), opt)
	if len(g.Nodes) != 2 || !g.Totals.Truncated {
		t.Fatalf("node cap: %d nodes, truncated %v", len(g.Nodes), g.Totals.Truncated)
	}
	for _, e := range g.Edges {
		if relayNodeByKey(g, e.From) == nil || (e.To != opt.anchorID && relayNodeByKey(g, e.To) == nil) {
			t.Fatalf("edge to a cut node: %+v", e)
		}
	}

	// The observation cap keeps the newest.
	opt = relayOpts()
	opt.maxObs = 3
	g = buildRelayGraph(in, relayTestResolver(), opt)
	if !g.Totals.Truncated || g.Totals.FloodObservations != 3 {
		t.Fatalf("obs cap: %+v", g.Totals)
	}
	if relayNodeOf(g, "e5f6") == nil {
		t.Fatalf("obs cap dropped the newest: %+v", g.Nodes)
	}
	if n := relayNodeOf(g, "a1b2"); n == nil || n.Packets != 1 {
		t.Fatalf("obs cap kept old ones: %+v", g.Nodes)
	}
}

func relayNodeByKey(g relayGraph, key string) *RelayGraphNode {
	for i := range g.Nodes {
		if g.Nodes[i].Key == key {
			return &g.Nodes[i]
		}
	}
	return nil
}

// Hidden relays are removed at serve time with their edges: no key, prefix,
// name or share of theirs is served, only a total. An unresolved prefix of a
// hidden key is withheld too.
func TestRelayGraph_HiddenRelayWithheld_951(t *testing.T) {
	var in []relayObs
	for i := 0; i < 60; i++ {
		first := []string{"D0D0", "D1D1"}[i%2]
		in = append(in, relayFlood(i, int64(i), `["`+first+`","A1B2","C3D4"]`))
		in = append(in, relayFlood(1000+i, int64(i), `["99AA","C3D4"]`))
	}
	opt := relayOpts()
	opt.anchorID = relayTestAnchor
	g := buildRelayGraph(in, relayTestResolver(), opt)
	full := relayGraphResponse(g)
	if n := relayNodeOf(g, "a1b2"); n == nil || !n.Dependency {
		t.Fatalf("setup: a1b2 should be a dependency: %+v", n)
	}
	hiddenKey := propKey("a1b2")
	unknownHidden := "99aa" + strings.Repeat("5", 60)
	hidden := relayHiddenRule{
		identity: func(pk, name string) bool { return pk == hiddenKey },
		keys:     []string{hiddenKey, unknownHidden},
	}
	out := relayVisible(full, &hidden)
	raw, _ := json.Marshal(out)
	for _, leak := range []string{hiddenKey, "A1B2", "a1b2", "N-a1b2", "99AA", "99aa"} {
		if strings.Contains(string(raw), leak) {
			t.Fatalf("hidden identity %q served: %s", leak, raw)
		}
	}
	if out.Totals.WithheldHops != 2 || !out.Totals.WithheldDependency {
		t.Fatalf("withheld: %+v", out.Totals)
	}
	// The visible rows are unchanged: no recomputed share reveals the gap.
	before, after := relayNodeByKey(g, propKey("c3d4")), (*RelayGraphNode)(nil)
	for i := range out.Nodes {
		if out.Nodes[i].Key == propKey("c3d4") {
			after = &out.Nodes[i]
		}
	}
	if after == nil || after.Share != before.Share || after.SoleShare != before.SoleShare || after.Packets != before.Packets {
		t.Fatalf("visible row changed: %+v -> %+v", before, after)
	}
	if out.Totals.Packets != full.Totals.Packets {
		t.Fatalf("packets changed: %d -> %d", full.Totals.Packets, out.Totals.Packets)
	}
	// The input is a cached value: it is not modified.
	if len(full.Nodes) != len(g.Nodes) || full.Totals.WithheldHops != 0 {
		t.Fatal("relayVisible modified the cached response")
	}
	// Hidden by name only.
	byName := relayHiddenRule{identity: func(pk, name string) bool { return name == "N-c3d4" }}
	if out := relayVisible(full, &byName); relayRespHas(out, propKey("c3d4")) || out.Totals.WithheldHops != 1 || !out.Totals.WithheldDependency {
		t.Fatalf("name-hidden relay: %+v", out.Totals)
	}
	// Nothing hidden: served as is.
	if out := relayVisible(full, nil); len(out.Nodes) != len(full.Nodes) || out.Totals.WithheldHops != 0 {
		t.Fatal("nil rule changed the response")
	}
}

func relayRespHas(resp RelayGraphResponse, key string) bool {
	for _, n := range resp.Nodes {
		if n.Key == key {
			return true
		}
	}
	for _, e := range resp.Edges {
		if e.From == key || e.To == key {
			return true
		}
	}
	return false
}

func relayGraphResponse(g relayGraph) RelayGraphResponse {
	return RelayGraphResponse{Totals: g.Totals, Nodes: g.Nodes, Edges: g.Edges}
}

// The copy under the store's read lock: the window, flood judged per
// observation (wireRoute over the transmission's route type), bridge TX
// copies skipped.
func TestRelayCopyObserverObs_951(t *testing.T) {
	now := time.Now().UTC()
	ts := func(ago time.Duration) string { return now.Add(-ago).Format(time.RFC3339) }
	flood, direct := RouteFlood, RouteDirect
	txF := &StoreTx{ID: 1, RouteType: &flood}
	txD := &StoreTx{ID: 2, RouteType: &direct}
	obs := []*StoreObs{
		{TransmissionID: 1, ObserverID: "o", PathJSON: `["A1B2"]`, Timestamp: ts(time.Hour)},
		{TransmissionID: 1, ObserverID: "o", PathJSON: `["C3D4"]`, Timestamp: ts(time.Hour), wireRoute: uint8(RouteDirect + 1)},
		{TransmissionID: 2, ObserverID: "o", PathJSON: `["E5F6"]`, Timestamp: ts(time.Hour), wireRoute: uint8(RouteFlood + 1)},
		{TransmissionID: 2, ObserverID: "o", PathJSON: `["0A0B"]`, Timestamp: ts(time.Hour)},
		{TransmissionID: 1, ObserverID: "o", PathJSON: `["D0D0"]`, Timestamp: ts(30 * time.Hour)},
		{TransmissionID: 1, ObserverID: "o", PathJSON: `["D1D1"]`, Timestamp: ts(time.Hour), Direction: "tx"},
	}
	s := &PacketStore{byObserver: map[string][]*StoreObs{"o": obs}, byTxID: map[int]*StoreTx{1: txF, 2: txD}}
	got, known := s.copyObserverRelayObs("o", now.Add(-24*time.Hour))
	if !known {
		t.Fatal("observer with observations reported unknown")
	}
	want := map[string]bool{`["A1B2"]`: true, `["C3D4"]`: false, `["E5F6"]`: true, `["0A0B"]`: false}
	if len(got) != len(want) {
		t.Fatalf("copied %d observations, want %d: %+v", len(got), len(want), got)
	}
	for _, o := range got {
		f, ok := want[o.path]
		if !ok || f != o.flood {
			t.Fatalf("%s flood=%v", o.path, o.flood)
		}
	}
	if _, known := s.copyObserverRelayObs("nobody", now.Add(-24*time.Hour)); known {
		t.Fatal("unknown observer reported known")
	}
}

// Handler shape, the window parameter and its clamp, and 404s.
func TestHandleObserverRelays_951(t *testing.T) {
	srv, router := setupTestServer(t)
	get := func(url string) (*httptest.ResponseRecorder, RelayGraphResponse) {
		req := httptest.NewRequest("GET", url, nil)
		w := httptest.NewRecorder()
		router.ServeHTTP(w, req)
		var resp RelayGraphResponse
		if w.Code == http.StatusOK {
			if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil {
				t.Fatalf("%s: %v", url, err)
			}
		}
		return w, resp
	}
	w, resp := get("/api/observers/obs1/relays")
	if w.Code != 200 {
		t.Fatalf("status %d: %s", w.Code, w.Body.String())
	}
	var shape map[string]json.RawMessage
	json.Unmarshal(w.Body.Bytes(), &shape)
	for _, k := range []string{"anchor", "window", "totals", "rules", "nodes", "edges"} {
		if _, ok := shape[k]; !ok {
			t.Fatalf("missing %q: %s", k, w.Body.String())
		}
	}
	if string(shape["nodes"]) == "null" || string(shape["edges"]) == "null" {
		t.Fatalf("lists must be [] not null: %s", w.Body.String())
	}
	if resp.Anchor.Kind != "observer" || resp.Anchor.ID != "obs1" || resp.Anchor.Name != "Observer One" {
		t.Fatalf("anchor: %+v", resp.Anchor)
	}
	if resp.Window.Hours != relayDefaultHours || resp.Window.Since == "" {
		t.Fatalf("window: %+v", resp.Window)
	}
	if resp.Rules.DependencyMinSoleShare != relayDepMinSoleShare || resp.Rules.DependencyMinPackets != relayDepMinPackets {
		t.Fatalf("rules: %+v", resp.Rules)
	}
	// obs1 heard tx1 within the hour through ["aa","bb"] (1-byte hops).
	if resp.Totals.Packets < 1 || resp.Totals.OneBytePackets < 1 {
		t.Fatalf("totals: %+v", resp.Totals)
	}
	for _, tc := range []struct {
		q    string
		want int
	}{{"?hours=168", 168}, {"?hours=999", relayMaxHours}, {"?hours=0", 1}, {"?hours=abc", relayDefaultHours}} {
		if _, resp := get("/api/observers/obs1/relays" + tc.q); resp.Window.Hours != tc.want {
			t.Fatalf("%s -> hours %d, want %d", tc.q, resp.Window.Hours, tc.want)
		}
	}
	cached := len(srv.relays.cache)
	if w, _ := get("/api/observers/nobody/relays"); w.Code != 404 {
		t.Fatalf("unknown observer: %d", w.Code)
	}
	if len(srv.relays.cache) != cached {
		t.Fatal("an unknown observer was cached")
	}
	srv.cfg = &Config{ObserverBlacklist: []string{"OBS1"}} // a fresh config: the set is built once
	if w, _ := get("/api/observers/obs1/relays"); w.Code != 404 {
		t.Fatalf("blacklisted observer: %d", w.Code)
	}
}

// ---- measurements (#951 M1 perf) ----

// relaySynth builds n observations shaped like the plan's sample: about
// 1,250 relays, mean path ~7 hops, hash sizes 13 % / 82 % / 5 %, 1-6 copies
// per packet, copies interleaved as they arrive.
func relaySynth(n int) ([]relayObs, *propResolver) {
	const relays = 1250
	nodes := make([]nodeInfo, relays)
	for i := range nodes {
		pk := fmt.Sprintf("%06x", (i*2654435761)&0xffffff)
		nodes[i] = nodeInfo{PublicKey: pk + strings.Repeat("ab", 29), Name: "R" + pk, Role: "repeater", HasGPS: true, Lat: 56, Lon: 10}
	}
	r := newPropResolver(nodes, []string{relayTestAnchor}, nil)
	rng := uint64(42)
	next := func(m int) int {
		rng ^= rng << 13
		rng ^= rng >> 7
		rng ^= rng << 17
		return int(rng % uint64(m))
	}
	out := make([]relayObs, 0, n)
	tx := 0
	for len(out) < n {
		tx++
		hl := 4
		switch p := next(100); {
		case p < 13:
			hl = 2
		case p >= 95:
			hl = 6
		}
		base := make([]int, 3+next(9))
		for i := range base {
			base[i] = next(relays)
		}
		copies := 1 + next(6)
		for c := 0; c < copies && len(out) < n; c++ {
			var b strings.Builder
			b.WriteByte('[')
			for i, ni := range base {
				if c > 0 && i == len(base)-1 {
					ni = next(relays) // copies differ in their last hops
				}
				if i > 0 {
					b.WriteByte(',')
				}
				b.WriteString(`"` + strings.ToUpper(nodes[ni].PublicKey[:hl]) + `"`)
			}
			b.WriteByte(']')
			out = append(out, relayObs{txID: tx, ts: int64(len(out)), path: b.String(), flood: next(20) != 0})
		}
	}
	// Interleave as arrival order does.
	for i := len(out) - 1; i > 0; i-- {
		j := i - next(8)
		if j < 0 {
			j = 0
		}
		out[i], out[j] = out[j], out[i]
	}
	return out, r
}

func benchmarkRelayGraph(b *testing.B, n int) {
	in, r := relaySynth(n)
	opt := relayOpts()
	opt.minEdgeCount = relayMinEdgeCount
	work := make([]relayObs, len(in))
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		copy(work, in)
		buildRelayGraph(work, r, opt)
	}
}

func BenchmarkRelayGraph_25k_951(b *testing.B)  { benchmarkRelayGraph(b, 25_000) }
func BenchmarkRelayGraph_100k_951(b *testing.B) { benchmarkRelayGraph(b, 100_000) }
func BenchmarkRelayGraph_250k_951(b *testing.B) { benchmarkRelayGraph(b, 250_000) }

// The part that runs under the store's read lock, at 100k observations of
// one observer in a store that holds them all in the window.
func benchmarkRelayCopy(b *testing.B, n int) {
	now := time.Now().UTC()
	flood := RouteFlood
	obs := make([]*StoreObs, n)
	byTx := make(map[int]*StoreTx, n/3)
	for i := range obs {
		id := i / 3
		if byTx[id] == nil {
			byTx[id] = &StoreTx{ID: id, RouteType: &flood}
		}
		o := &StoreObs{TransmissionID: id, ObserverID: "o", PathJSON: `["A1B2","C3D4"]`,
			Timestamp: now.Add(-time.Duration(i%(6*24*3600)) * time.Second).Format(time.RFC3339)}
		if i%2 == 0 {
			o.wireRoute = uint8(RouteFlood + 1)
		}
		o.ParsedTime() // warm the cache, as the store's handlers do
		obs[i] = o
	}
	s := &PacketStore{byObserver: map[string][]*StoreObs{"o": obs}, byTxID: byTx}
	since := now.Add(-7 * 24 * time.Hour)
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		s.copyObserverRelayObs("o", since)
	}
}

func BenchmarkRelayCopyUnderLock_100k_951(b *testing.B) { benchmarkRelayCopy(b, 100_000) }
func BenchmarkRelayCopyUnderLock_250k_951(b *testing.B) { benchmarkRelayCopy(b, 250_000) }

// The response at its caps (200 nodes, 300 edges) stays small. Logged for
// the PR; asserted against a generous bound.
func TestRelayGraph_ResponseSizeAtCaps_951(t *testing.T) {
	in, r := relaySynth(250_000)
	opt := relayOpts()
	opt.minEdgeCount = relayMinEdgeCount
	opt.anchorID = "A1B2C3D4E5F6A7B8C9D0E1F2A3B4C5D6E7F8A9B0C1D2E3F4A5B6C7D8E9F0A1B2"
	g := buildRelayGraph(in, r, opt)
	resp := relayGraphResponse(g)
	resp.Anchor = RelayAnchor{Kind: "observer", ID: opt.anchorID, Name: "Some observer name"}
	raw, err := json.Marshal(resp)
	if err != nil {
		t.Fatal(err)
	}
	t.Logf("nodes %d edges %d truncated %v: %d bytes JSON", len(resp.Nodes), len(resp.Edges), resp.Totals.Truncated, len(raw))
	if len(resp.Nodes) > relayMaxNodes || len(resp.Edges) > relayMaxEdges {
		t.Fatalf("caps exceeded: %d nodes %d edges", len(resp.Nodes), len(resp.Edges))
	}
	if len(raw) > 200_000 {
		t.Fatalf("response %d bytes", len(raw))
	}
}

// #951 review 2: the handler filters every serve, also a cached answer, by
// the current hidden keys: a named hidden repeater (with its edges) and an
// unnamed token that is a prefix of a key on the config blacklist only.
func TestHandleObserverRelays_HiddenRelayServeTime_951(t *testing.T) {
	srv, router := setupTestServer(t)
	get := func() RelayGraphResponse {
		t.Helper()
		req := httptest.NewRequest("GET", "/api/observers/obs1/relays", nil)
		w := httptest.NewRecorder()
		router.ServeHTTP(w, req)
		if w.Code != 200 {
			t.Fatalf("status %d: %s", w.Code, w.Body.String())
		}
		var resp RelayGraphResponse
		if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil {
			t.Fatal(err)
		}
		return resp
	}
	// The first serve builds from the store and primes the hidden snapshot.
	if resp := get(); !relayRespHas(resp, "?AA") || !relayRespHas(resp, "?BB") {
		t.Fatalf("setup: obs1's 1-byte hops aa, bb expected: %+v", resp.Nodes)
	}
	hiddenKey := "aa11" + strings.Repeat("0", 60)
	visibleKey := "cc22" + strings.Repeat("0", 60)
	// seed caches a synthetic answer under the current generation: a named
	// hidden dependency, a named visible repeater, the store's unnamed rows.
	seed := func() string {
		key := "obs:obs1|" + strconv.Itoa(relayDefaultHours) + "|g" + strconv.FormatUint(srv.cfg.BlacklistGeneration(), 10)
		e, ok := srv.relays.get(key)
		if !ok {
			get() // build it under this generation
			if e, ok = srv.relays.get(key); !ok {
				t.Fatalf("no cache entry %q", key)
			}
		}
		var nodes []RelayGraphNode
		for _, n := range e.resp.Nodes {
			if n.Resolved {
				continue
			}
			nodes = append(nodes, n)
		}
		nodes = append(nodes,
			RelayGraphNode{Key: hiddenKey, Prefix: "AA11", Name: "Hidden One", Resolved: true, Packets: 80, SolePackets: 80, SoleShare: 0.8, Share: 0.8, SenderAreas: 3, Dependency: true},
			RelayGraphNode{Key: visibleKey, Prefix: "CC22", Name: "Visible One", Resolved: true, Packets: 40, Share: 0.4})
		e.resp.Nodes = nodes
		e.resp.Edges = []RelayGraphEdge{{From: hiddenKey, To: visibleKey, Count: 9}, {From: visibleKey, To: "obs1", Count: 9}}
		srv.relays.put(key, e)
		return key
	}
	seed()
	if resp := get(); !relayRespHas(resp, hiddenKey) || resp.Totals.WithheldHops != 0 {
		t.Fatalf("nothing hidden yet, the cached answer is served as is: %+v", resp.Totals)
	}
	srv.cfg.SetNodeBlacklist([]string{hiddenKey})
	key := seed()
	for serve := 0; serve < 2; serve++ { // the cached answer, served twice
		resp := get()
		raw, _ := json.Marshal(resp)
		for _, leak := range []string{hiddenKey, "Hidden One", `"?AA"`} {
			if strings.Contains(string(raw), leak) {
				t.Fatalf("serve %d: hidden %s served: %s", serve, leak, raw)
			}
		}
		if !relayRespHas(resp, visibleKey) || !relayRespHas(resp, "?BB") {
			t.Fatalf("serve %d: visible rows dropped: %s", serve, raw)
		}
		if resp.Totals.WithheldHops != 2 || !resp.Totals.WithheldDependency {
			t.Fatalf("serve %d: withheld %+v", serve, resp.Totals)
		}
		if len(resp.Edges) != 1 || resp.Edges[0].From != visibleKey {
			t.Fatalf("serve %d: edges %+v", serve, resp.Edges)
		}
	}
	if e, _ := srv.relays.get(key); !relayRespHas(e.resp, hiddenKey) || e.resp.Totals.WithheldHops != 0 {
		t.Fatal("the cache must keep the unfiltered answer")
	}
}

// #951 review 7: a singleflight leader whose request went away while it
// queued for a cold slot answers 503 with Retry-After, and caches nothing.
func TestHandleObserverRelays_CancelledLeader503_951(t *testing.T) {
	srv, router := setupTestServer(t)
	srv.reach.cold.configure(1, 5*time.Second, nil)
	if err := srv.reach.cold.acquire(context.Background()); err != nil { // the only slot is busy
		t.Fatal(err)
	}
	defer srv.reach.cold.release()
	ctx, cancel := context.WithCancel(context.Background())
	req := httptest.NewRequest("GET", "/api/observers/obs1/relays", nil).WithContext(ctx)
	w := httptest.NewRecorder()
	done := make(chan struct{})
	go func() { router.ServeHTTP(w, req); close(done) }()
	deadline := time.Now().Add(3 * time.Second)
	for len(srv.reach.cold.queued) == 0 { // the leader is queued
		if time.Now().After(deadline) {
			t.Fatal("the request never queued for a slot")
		}
		time.Sleep(5 * time.Millisecond)
	}
	cancel()
	<-done
	if w.Code != http.StatusServiceUnavailable || w.Header().Get("Retry-After") != "1" {
		t.Fatalf("cancelled leader: %d Retry-After %q: %s", w.Code, w.Header().Get("Retry-After"), w.Body.String())
	}
	if len(srv.relays.cache) != 0 {
		t.Fatal("a cancelled build was cached")
	}
}

// #951 review 7 and 10: the window is clamped to the store's retention,
// and max_hours says how far back the store reaches.
func TestHandleObserverRelays_RetentionClamp_951(t *testing.T) {
	srv, router := setupTestServer(t)
	get := func(q string) RelayGraphResponse {
		t.Helper()
		req := httptest.NewRequest("GET", "/api/observers/obs1/relays"+q, nil)
		w := httptest.NewRecorder()
		router.ServeHTTP(w, req)
		if w.Code != 200 {
			t.Fatalf("%s: status %d: %s", q, w.Code, w.Body.String())
		}
		var resp RelayGraphResponse
		json.Unmarshal(w.Body.Bytes(), &resp)
		return resp
	}
	srv.store.retentionHours = 30
	if r := get("?hours=168"); r.Window.Hours != 30 || r.Window.MaxHours != 30 {
		t.Fatalf("168 h at 30 h retention: %+v", r.Window)
	}
	if r := get("?hours=24"); r.Window.Hours != 24 || r.Window.MaxHours != 30 {
		t.Fatalf("24 h at 30 h retention: %+v", r.Window)
	}
	srv.store.retentionHours = 0.5
	if r := get("?hours=24"); r.Window.Hours != 1 || r.Window.MaxHours != 1 {
		t.Fatalf("24 h at 0.5 h retention: %+v", r.Window)
	}
	srv.store.retentionHours = 0 // no retention limit
	if r := get("?hours=168"); r.Window.Hours != 168 || r.Window.MaxHours != relayMaxHours {
		t.Fatalf("168 h without retention: %+v", r.Window)
	}
}
