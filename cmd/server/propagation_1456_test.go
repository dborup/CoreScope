package main

import (
	"context"
	"fmt"
	"math"
	"testing"
	"time"
)

// #1456: a node that moves after its long edge was stored. Every distance
// the response shows next to endpoint positions (the lists, the longest
// link, longest-first order, an hour's and an opening's maxKm) is measured
// from those positions, the ones the request shows; the hours, packets,
// persistence, lifted hours and openings stay what ingest classified.
//
// Geometry as in #1111: nodes along lon 10.0, 1 degree of latitude is
// ~111.2 km.

// propIngest1456 ingests txs through the store's bulk-load path with the
// node snapshot nodes.
func propIngest1456(s *PacketStore, nodes []nodeInfo, txs ...*StoreTx) {
	s.propIngestTxsLocked(nodes, txs)
}

// propMove1456 returns a copy of nodes (a new snapshot, as a reload gives)
// with the node of prefix at lat, and makes the index use it, as the next
// ingest after a node update does.
func propMove1456(s *PacketStore, nodes []nodeInfo, prefix string, lat float64) []nodeInfo {
	out := append([]nodeInfo(nil), nodes...)
	moved := false
	for i := range out {
		if out[i].PublicKey == propKey(prefix) {
			out[i].Lat, moved = lat, true
		}
	}
	if !moved {
		panic("no node " + prefix)
	}
	s.prop.mu.Lock()
	s.propResolverFor(out)
	s.prop.mu.Unlock()
	return out
}

// propKmFits1456 fails unless every distance shown with two endpoints is
// their distance (0.1 km).
func propKmFits1456(t *testing.T, resp PropagationResponse) {
	t.Helper()
	fit := func(what string, a, b PropagationEndpoint, km float64) {
		if want := math.Round(haversineKm(a.Lat, a.Lon, b.Lat, b.Lon)*10) / 10; km != want {
			t.Errorf("%s %s-%s: %v km shown with positions %v km apart", what, a.Name, b.Name, km, want)
		}
	}
	for name, list := range map[string][]PropagationEdge{"top": resp.TopEdges, "persistent": resp.PersistentEdges, "suspect": resp.SuspectEdges} {
		for _, e := range list {
			fit(name, e.From, e.To, e.Km)
		}
	}
	if l := resp.LongestLink; l != nil {
		fit("longest", l.From, l.To, l.Km)
	}
}

func propServeKm1456(t *testing.T, s *PacketStore, hours int) PropagationResponse {
	t.Helper()
	resp, w := propNewResponse(hours, s.propMaxHours(), s.propNow())
	resp, err := s.propServe(context.Background(), resp, w, propParseLinkSelection("km", ""))
	if err != nil {
		t.Fatal(err)
	}
	return resp
}

// The top links, the longest link, longest-first order and the hour's
// maxKm after one end of an edge moved, farther and then nearer (the
// issue's 222.4 km shown for ends 55.6 km apart). An observer end that
// moves is measured from its new position too.
func TestPropagation_MovedNodeLinks_1456(t *testing.T) {
	nodes := []nodeInfo{
		propNode("a1b2", "repeater", 55.0),
		propNode("c3d4", "repeater", 57.0), // 222.4 km from a1b2
		propNode("0e0f", "repeater", 50.0),
		propNode("1e1f", "repeater", 52.5), // 278 km from 0e0f
		propNode("e5f6", "repeater", 50.0),
		propNode("0c0d", "observer", 52.0), // 222.4 km from e5f6
	}
	obs := propKey("0c0d")
	s, _ := propTestStore(nodes, []string{obs})
	s.prop.addObserver(obs) // the store's observers, as byObserver gives them
	h2, h3, h4 := propTestNow.Add(-2*time.Hour), propTestNow.Add(-3*time.Hour), propTestNow.Add(-4*time.Hour)
	propIngest1456(s, nodes,
		propTx(1, RouteFlood, h2, propObs("x", `["A1B2","C3D4"]`)),
		propTx(2, RouteFlood, h2, propObs("x", `["A1B2","C3D4"]`)),
		propTx(3, RouteFlood, h3, propObs("x", `["0E0F","1E1F"]`)),
		propTx(4, RouteFlood, h4, propObs(obs, `["E5F6"]`, -3)))

	before := propServeKm1456(t, s, 24)
	if e := propEdgeOf(before, before.TopEdges, "a1b2", "c3d4"); e == nil || e.Km != 222.4 {
		t.Fatalf("before the move: %+v", before.TopEdges)
	}
	propKmFits1456(t, before)

	// c3d4 moves 111.2 km north: 333.6 km from a1b2, now the longest.
	nodes = propMove1456(s, nodes, "c3d4", 58.0)
	nodes = propMove1456(s, nodes, "0c0d", 51.5) // the observer: 166.8 km from e5f6
	resp := propServeKm1456(t, s, 24)
	propKmFits1456(t, resp)
	e := propEdgeOf(resp, resp.TopEdges, "a1b2", "c3d4")
	if e == nil || e.Km != 333.6 || e.To.Lat != 58.0 || e.Packets != 2 || e.HoursSeen != 1 {
		t.Fatalf("moved farther: %+v", e)
	}
	if o := propEdgeOf(resp, resp.TopEdges, "e5f6", "0c0d"); o == nil || o.Km != 166.8 || o.SnrSamples != 1 {
		t.Fatalf("moved observer: %+v", o)
	}
	if l := resp.LongestLink; l == nil || l.Km != 333.6 {
		t.Fatalf("longest after moving farther: %+v", l)
	}
	if k := resp.TopEdges[0]; k.Km != 333.6 {
		t.Fatalf("longest first after moving farther: %+v", resp.TopEdges)
	}
	if b := resp.Buckets[21]; b.MaxKm != 333.6 || b.Edges != 1 {
		t.Fatalf("hour of the moved edge: %+v", b)
	}

	// c3d4 moves to 55.6 km from a1b2: still listed with its hours and
	// packets, at the distance the map shows; 0e0f-1e1f is the longest.
	propMove1456(s, nodes, "c3d4", 55.5)
	resp = propServeKm1456(t, s, 24)
	propKmFits1456(t, resp)
	e = propEdgeOf(resp, resp.TopEdges, "a1b2", "c3d4")
	if e == nil || e.Km != 55.6 || e.Packets != 2 {
		t.Fatalf("moved nearer: %+v", e)
	}
	if l := resp.LongestLink; l == nil || l.Km != 278 || l.From.PublicKey != propKey("0e0f") {
		t.Fatalf("longest after moving nearer: %+v", l)
	}
	var order []float64
	for _, x := range resp.TopEdges {
		order = append(order, x.Km)
	}
	if fmt.Sprint(order) != "[278 166.8 55.6]" {
		t.Fatalf("longest-first order: %v", order)
	}
	if b := resp.Buckets[21]; b.MaxKm != 55.6 || b.Edges != 1 {
		t.Fatalf("hour of the moved edge: %+v", b)
	}
	// The default order (packets) is unchanged by a move.
	if def := s.GetPropagation(24); len(def.TopEdges) != 3 || def.TopEdges[0].Km != 55.6 || def.TopEdges[0].Packets != 2 {
		t.Fatalf("packets order: %+v", def.TopEdges)
	}
}

// A persistent and suspect edge (seen on 7 days, no relay neighbour, so
// every hour isolated) keeps its days, hours and verdicts after an end
// moves, and shows the new distance in both lists.
func TestPropagation_MovedNodePersistentSuspect_1456(t *testing.T) {
	nodes := []nodeInfo{propNode("a1b2", "repeater", 55.0), propNode("c3d4", "repeater", 57.0)}
	s, _ := propTestStore(nodes, nil)
	for d := 0; d < 7; d++ {
		propIngest1456(s, nodes, propTx(d+1, RouteFlood, propTestNow.Add(-time.Duration(d)*24*time.Hour), propObs("x", `["A1B2","C3D4"]`)))
	}
	before := s.GetPropagation(168)
	pb, sb := propEdgeOf(before, before.PersistentEdges, "a1b2", "c3d4"), propEdgeOf(before, before.SuspectEdges, "a1b2", "c3d4")
	if pb == nil || sb == nil || pb.Km != 222.4 {
		t.Fatalf("before the move: persistent %+v suspect %+v", before.PersistentEdges, before.SuspectEdges)
	}

	propMove1456(s, nodes, "c3d4", 55.5)
	resp := s.GetPropagation(168)
	propKmFits1456(t, resp)
	for name, list := range map[string][]PropagationEdge{"persistent": resp.PersistentEdges, "suspect": resp.SuspectEdges} {
		e := propEdgeOf(resp, list, "a1b2", "c3d4")
		if e == nil || e.Km != 55.6 || e.DaysSeen != pb.DaysSeen || e.HoursSeen != pb.HoursSeen || e.IsolatedHours != pb.IsolatedHours ||
			!e.Persistent || !e.Suspect || e.Packets != 7 {
			t.Fatalf("%s after the move: %+v (before %+v)", name, e, pb)
		}
	}
	if b := resp.Buckets[len(resp.Buckets)-1]; b.MaxKm != 55.6 || b.PersistentEdges != 1 {
		t.Fatalf("current hour: %+v", b)
	}
}

// An opening keeps its hours, peak and distinct links when ends of its
// links move, nearer or farther; its maxKm is measured from the positions
// now. A short pair whose end moves far does not lift an hour, become a
// link or add to an opening in hindsight; a long pair observed again after
// its end moved near is not counted for the new hour.
func TestPropagation_MovedNodeOpenings_1456(t *testing.T) {
	nodes := append(propM2aNodes(0, 5), propM2aNodes(1, 4)...)
	nodes = append(nodes, propNode("f100", "repeater", 50.0), propNode("f200", "repeater", 50.5)) // 55.6 km
	s, _ := propTestStore(nodes, nil)
	id := 0
	feed := func(nodes []nodeInfo, at time.Time, txPer int, pairs ...[2]string) {
		for _, p := range pairs {
			for k := 0; k < txPer; k++ {
				id++
				propIngest1456(s, nodes, propTx(id, RouteFlood, at, propObs("x", `["`+p[0]+`","`+p[1]+`"]`)))
			}
		}
	}
	for i := 0; i < 5; i++ {
		feed(nodes, propM2aHour(10), 2, propM2aPair(0, i)) // lifted: 10 packets, Yh 5
	}
	for i := 0; i < 4; i++ {
		feed(nodes, propM2aHour(15), 3, propM2aPair(1, i)) // 12 packets, Yh 4: not lifted
	}
	feed(nodes, propM2aHour(15), 1, [2]string{"F100", "F200"}) // short: a neighbour, not a link

	before := s.GetPropagation(24)
	if len(before.Openings) != 1 || before.Openings[0].DistinctEdges != 5 || before.Openings[0].MaxKm != 222.4 || before.Buckets[15].Lifted {
		t.Fatalf("before the moves: openings %+v hour 15 %+v", before.Openings, before.Buckets[15])
	}

	nodes = propMove1456(s, nodes, "b000", 50.5) // 55.6 km from a000
	nodes = propMove1456(s, nodes, "b001", 54.0) // 444.8 km from a001
	nodes = propMove1456(s, nodes, "f200", 52.5) // 278 km from f100
	resp := s.GetPropagation(24)
	propKmFits1456(t, resp)
	if len(resp.Openings) != 1 {
		t.Fatalf("openings after the moves: %+v", resp.Openings)
	}
	o, ob := resp.Openings[0], before.Openings[0]
	if o.Start != ob.Start || o.End != ob.End || o.Hours != ob.Hours || o.PeakHour != ob.PeakHour || o.PeakPackets != ob.PeakPackets ||
		o.PeakHubEdges != ob.PeakHubEdges || o.DistinctEdges != ob.DistinctEdges || o.MaxKm != 444.8 {
		t.Fatalf("opening after the moves:\n got %+v\nwas %+v", o, ob)
	}
	if b := resp.Buckets[10]; b.Edges != 5 || b.HubEdges != 5 || !b.Lifted || b.MaxKm != 444.8 {
		t.Fatalf("lifted hour after the moves: %+v", b)
	}
	if b := resp.Buckets[15]; b.Edges != 4 || b.HubEdges != 4 || b.Lifted || b.MaxKm != before.Buckets[15].MaxKm {
		t.Fatalf("unlifted hour after a short pair's end moved far: %+v (was %+v)", b, before.Buckets[15])
	}
	if e := propEdgeOf(resp, resp.TopEdges, "f100", "f200"); e != nil {
		t.Fatalf("a short pair became a link in hindsight: %+v", e)
	}

	// a000-b000, now 55.6 km apart, is heard again: not a long hop now.
	feed(nodes, propM2aHour(20), 12, propM2aPair(0, 0))
	resp = s.GetPropagation(24)
	if b := resp.Buckets[20]; b.Edges != 0 || b.Lifted {
		t.Fatalf("hour heard after the move counted the moved pair: %+v", b)
	}
	if e := propEdgeOf(resp, resp.TopEdges, "a000", "b000"); e == nil || e.Packets != 2 || e.HoursSeen != 1 || e.Km != 55.6 {
		t.Fatalf("moved pair after it was heard near: %+v", e)
	}
}
