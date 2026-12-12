package main

import (
	"math"
	"strings"
	"testing"
	"time"
)

// #1225 M1: mobile node clusters slip through the suspect filter.
//
//   - Hole 1: a near neighbour that, in the same hour, has a long edge to
//     near one of the endpoint's far partners travels with it (an onboard
//     observer, sibling or room) and does not vouch;
//   - Hole 2: isolation is counted per node across all its long edges, not
//     per edge.

func n1225(prefix, role string, lat, lon float64) nodeInfo {
	n := propNode(prefix, role, lat)
	n.Lon = lon
	return n
}

// path1225 is a path_json of the given 4-hex prefixes.
func path1225(prefixes ...string) string {
	return `["` + strings.ToUpper(strings.Join(prefixes, `","`)) + `"]`
}

// feed1225 adds transmissions to a test store, one per path, with
// increasing IDs.
type feed1225 struct {
	s     *PacketStore
	r     *propResolver
	id    int
	after func() // when set, called after each transmission
}

func (f *feed1225) tx(at time.Time, observer string, prefixes ...string) {
	f.id++
	f.s.prop.mu.Lock() // as ingest does (propIngestTxsLocked): requests may run concurrently
	f.s.prop.addTx(f.r, propTx(f.id, RouteFlood, at, propObs(observer, path1225(prefixes...))))
	f.s.prop.mu.Unlock()
	if f.after != nil {
		f.after()
	}
}

func kmOf(a, b nodeInfo) float64 { return haversineKm(a.Lat, a.Lon, b.Lat, b.Lon) }

// The real case of #1225: a repeater (M) with its own MQTT observer (O, a
// repeater too, so it also relays next to M), a sibling repeater (S) and a
// room (R), all on board and all advertising home-port positions at A.
// On alternating days they have long edges (330-430 km) to a tight
// cluster of 8 distinct repeaters at B, 1-2 hours per edge; O also hears B
// nodes directly. Every A node has a long edge in every one of those hours,
// so each of its neighbours hears the same far cluster: none vouches, and
// every A <-> B edge is suspect, except O's direct receptions, where O is
// the observer end (never judged). The B repeaters have a local neighbour
// that hears nothing far, so they are not isolated.
func TestPropagation_CoMovingClusterIsSuspect_1225(t *testing.T) {
	s := feedCoMovingCluster1225(t, nil)
	resp := s.GetPropagation(propMaxHours)
	isA := func(p string) bool { return strings.HasPrefix(p, "c00") }
	n, maxHours, direct := 0, 0, 0
	for _, e := range resp.TopEdges {
		if !isA(e.From.PublicKey) && !isA(e.To.PublicKey) {
			continue
		}
		if e.From.Observer || e.To.Observer {
			// B heard directly by O: O is the observer end, which is never
			// judged (unchanged), and B has a neighbour that vouches.
			direct++
			if e.Suspect {
				t.Errorf("observer-end edge judged suspect: %+v", e)
			}
			continue
		}
		n++
		if e.HoursSeen > maxHours {
			maxHours = e.HoursSeen
		}
		if !e.Suspect || e.IsolatedHours != e.HoursSeen {
			t.Errorf("co-moving edge %s-%s not suspect: %+v", e.From.Name, e.To.Name, e)
		}
	}
	if n < 20 || direct == 0 || maxHours < 1 || maxHours > 3 {
		t.Fatalf("test shape: %d relayed and %d direct A<->B edges, at most %d hours each", n, direct, maxHours)
	}
	if len(resp.SuspectEdges) != n {
		t.Fatalf("suspectEdges %d, want the %d A<->B edges", len(resp.SuspectEdges), n)
	}
}

// feedCoMovingCluster1225 is the store of CoMovingClusterIsSuspect_1225,
// fed one transmission at a time; after (when set) runs after each.
func feedCoMovingCluster1225(t *testing.T, after func(s *PacketStore)) *PacketStore {
	t.Helper()
	a := []nodeInfo{
		n1225("c001", "repeater", 59.07, 10.65), // M
		n1225("c002", "repeater", 59.10, 10.66), // O, also an observer
		n1225("c003", "repeater", 59.40, 10.74), // S
		n1225("c004", "room", 59.08, 10.65),     // R
	}
	bLat := []float64{56.02, 55.78, 55.80, 56.05, 55.90, 55.75, 55.98, 55.85}
	bLon := []float64{12.31, 12.57, 13.00, 12.70, 12.45, 12.85, 12.55, 12.35}
	var b []nodeInfo
	for i := range bLat {
		b = append(b, n1225("d00"+string(rune('0'+i)), "repeater", bLat[i], bLon[i]))
	}
	bl := n1225("d0ff", "repeater", 55.85, 12.60) // B's local neighbour
	nodes := append(append(append([]nodeInfo{}, a...), b...), bl)
	for _, x := range a {
		for _, y := range b {
			if km := kmOf(x, y); km < 330 || km > 430 {
				t.Fatalf("test shape: %s-%s %.0f km", x.PublicKey[:4], y.PublicKey[:4], km)
			}
		}
	}
	obsO := strings.ToUpper(propKey("c002"))
	s, r := propTestStore(nodes, []string{obsO})
	f := &feed1225{s: s, r: r}
	if after != nil {
		f.after = func() { after(s) }
	}
	pk := func(n nodeInfo) string { return n.PublicKey[:4] }
	tIdx := 0
	for _, d := range []int{1, 3, 5, 7, 9} {
		for _, hr := range []int{8, 9, 10} {
			at := time.Date(2026, 12, 4-d, hr, 20, 0, 0, time.UTC)
			// on board: M-O-S and R-M are relay neighbours under 100 km
			f.tx(at, "x", pk(a[0]), pk(a[1]), pk(a[2]))
			f.tx(at, "x", pk(a[3]), pk(a[0]))
			// at B: every B repeater next to its local neighbour
			for _, y := range b {
				f.tx(at, "x", pk(y), pk(bl))
			}
			// long edges heard by O: M, S, R relay a B repeater ...
			for ai, x := range []nodeInfo{a[0], a[2], a[3]} {
				f.tx(at, obsO, pk(b[(tIdx+3*ai)%len(b)]), pk(x))
			}
			// ... and O hears one directly (O is the observer end)
			f.tx(at, obsO, pk(b[(tIdx+5)%len(b)]))
			tIdx++
		}
	}
	return s
}

// Control: a genuine opening. A hilltop repeater (H) with five local
// neighbours that hear nothing far has long edges in 8 hours to three far
// partners close to each other (and to each other's neighbours: in each
// of those hours all three hear H, so they travel together as far as the
// rule can tell, but each also has a local neighbour that hears nothing
// far). Nothing is suspect.
func TestPropagation_GenuineOpeningNotSuspect_1225(t *testing.T) {
	h := n1225("e001", "repeater", 57.00, 9.90)
	var locals []nodeInfo
	for i := 0; i < 5; i++ {
		locals = append(locals, n1225("e01"+string(rune('0'+i)), "repeater", 57.05+0.05*float64(i), 9.95))
	}
	far := []nodeInfo{
		n1225("e021", "repeater", 59.90, 10.70),
		n1225("e022", "repeater", 59.95, 10.80),
		n1225("e023", "repeater", 59.85, 10.90),
	}
	farLocal := n1225("e02f", "repeater", 60.00, 10.75)
	nodes := append(append(append([]nodeInfo{h}, locals...), far...), farLocal)
	s, r := propTestStore(nodes, nil)
	f := &feed1225{s: s, r: r}
	pk := func(n nodeInfo) string { return n.PublicKey[:4] }
	for i := 0; i < 8; i++ {
		at := propTestNow.Add(-time.Duration(30+i) * time.Hour)
		for _, l := range locals {
			f.tx(at, "x", pk(l), pk(h))
		}
		f.tx(at, "x", pk(far[0]), pk(far[1]), pk(far[2]))
		f.tx(at, "x", pk(far[1]), pk(farLocal))
		f.tx(at, "x", pk(far[0]), pk(farLocal))
		f.tx(at, "x", pk(far[2]), pk(farLocal))
		for _, x := range far {
			f.tx(at, "x", pk(h), pk(x))
		}
	}
	resp := s.GetPropagation(propMaxHours)
	if len(resp.TopEdges) != 3 {
		t.Fatalf("want the 3 opening edges, got %+v", resp.TopEdges)
	}
	for _, e := range resp.TopEdges {
		if e.HoursSeen != 8 || e.Suspect || e.IsolatedHours != 0 {
			t.Errorf("genuine opening edge judged suspect: %+v", e)
		}
	}
	if len(resp.SuspectEdges) != 0 {
		t.Fatalf("suspectEdges: %+v", resp.SuspectEdges)
	}
}

// A neighbour that hears a far node in another direction (over 100 km
// from every one of the endpoint's partners) does not travel with it: it
// still vouches.
func TestPropagation_NeighbourHearingElsewhereVouches_1225(t *testing.T) {
	nodes := []nodeInfo{
		n1225("e101", "repeater", 57.00, 9.90),  // H
		n1225("e102", "repeater", 57.10, 9.95),  // L, H's only neighbour
		n1225("e103", "repeater", 59.90, 10.70), // H's partner, north
		n1225("e104", "repeater", 57.00, 5.00),  // L's partner, west: ~400 km from e103
		n1225("e105", "repeater", 59.95, 10.75), // e103's local neighbour
		n1225("e106", "repeater", 57.05, 5.05),  // e104's local neighbour
	}
	if km := kmOf(nodes[2], nodes[3]); km < 150 {
		t.Fatalf("test shape: partners %.0f km apart", km)
	}
	s, r := propTestStore(nodes, nil)
	f := &feed1225{s: s, r: r}
	for i := 0; i < 6; i++ {
		at := propTestNow.Add(-time.Duration(10+i) * time.Hour)
		f.tx(at, "x", "e102", "e101")
		f.tx(at, "x", "e103", "e105")
		f.tx(at, "x", "e104", "e106")
		f.tx(at, "x", "e103", "e101")
		f.tx(at, "x", "e104", "e102")
	}
	resp := s.GetPropagation(propMaxHours)
	e := propEdgeOf(resp, resp.TopEdges, "e101", "e103")
	if e == nil || e.HoursSeen != 6 || e.Suspect || e.IsolatedHours != 0 {
		t.Fatalf("neighbour hearing another far cluster did not vouch: %+v", e)
	}
}

// Isolated hours add up per node: six edges of one hour each, from the
// same node without any neighbour, make that node (and every one of its
// edges) suspect. The far ends each have a local neighbour.
func TestPropagation_IsolatedHoursAddUpPerNode_1225(t *testing.T) {
	x := n1225("f001", "repeater", 57.00, 9.90)
	nodes := []nodeInfo{x}
	for i := 0; i < 6; i++ {
		nodes = append(nodes,
			n1225("f01"+string(rune('0'+i)), "repeater", 59.50+0.05*float64(i), 10.50), // far ends
			n1225("f02"+string(rune('0'+i)), "repeater", 59.52+0.05*float64(i), 10.55)) // their local neighbours
	}
	s, r := propTestStore(nodes, nil)
	f := &feed1225{s: s, r: r}
	for i := 0; i < 6; i++ {
		at := propTestNow.Add(-time.Duration(5+i) * time.Hour)
		far, local := nodes[1+2*i].PublicKey[:4], nodes[2+2*i].PublicKey[:4]
		f.tx(at, "x", far, local)
		f.tx(at, "x", "f001", far)
	}
	resp := s.GetPropagation(propMaxHours)
	if len(resp.TopEdges) != 6 || len(resp.SuspectEdges) != 6 {
		t.Fatalf("want 6 suspect one-hour edges: top %d, suspect %+v", len(resp.TopEdges), resp.SuspectEdges)
	}
	for _, e := range resp.SuspectEdges {
		if e.HoursSeen != 1 || e.IsolatedHours != 1 || !e.Suspect {
			t.Errorf("edge %+v", e)
		}
	}
}

// The node-level thresholds: 3 isolated hours are not enough
// (propSuspectMinHours 4), and 4 isolated of 6 hours (67 %) are under
// propSuspectShare. The far ends have local neighbours.
func TestPropagation_PerNodeThresholds_1225(t *testing.T) {
	for _, tc := range []struct {
		name           string
		hours, isolate int
		want           bool
	}{
		{"3 of 3 hours", 3, 3, false},
		{"4 of 4 hours", 4, 4, true},
		{"4 of 5 hours (80 %)", 5, 4, true},
		{"4 of 6 hours (67 %)", 6, 4, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			nodes := []nodeInfo{n1225("f101", "repeater", 57.0, 9.9), n1225("f102", "repeater", 57.1, 9.9)}
			for i := 0; i < tc.hours; i++ {
				nodes = append(nodes,
					n1225("f11"+string(rune('0'+i)), "repeater", 59.5+0.05*float64(i), 10.5),
					n1225("f12"+string(rune('0'+i)), "repeater", 59.52+0.05*float64(i), 10.55))
			}
			s, r := propTestStore(nodes, nil)
			f := &feed1225{s: s, r: r}
			for i := 0; i < tc.hours; i++ {
				at := propTestNow.Add(-time.Duration(5+i) * time.Hour)
				far, local := nodes[2+2*i].PublicKey[:4], nodes[3+2*i].PublicKey[:4]
				f.tx(at, "x", far, local)
				f.tx(at, "x", "f101", far)
				if i >= tc.isolate {
					f.tx(at, "x", "f102", "f101") // a neighbour that hears nothing far
				}
			}
			resp := s.GetPropagation(propMaxHours)
			if len(resp.TopEdges) != tc.hours {
				t.Fatalf("edges %d", len(resp.TopEdges))
			}
			for _, e := range resp.TopEdges {
				isolated := e.IsolatedHours == 1
				if e.Suspect != (tc.want && isolated) {
					t.Errorf("edge %s-%s: suspect %v, isolated hours %d", e.From.Name, e.To.Name, e.Suspect, e.IsolatedHours)
				}
			}
		})
	}
}

// obs1225 builds the observer-end case: a mobile repeater M whose only
// relay neighbour is O, its own observer (also a repeater). M has long
// edges to far repeaters P0..P5, one per hour, heard by O. In the same
// hours O hears, as the observer end, a far node Q (one per hour) placed by
// q relative to that hour's partner. The far repeaters and Q have local
// neighbours that hear nothing far.
func obs1225(t *testing.T, q func(i int, p nodeInfo) nodeInfo) PropagationResponse {
	t.Helper()
	m := n1225("a501", "repeater", 56.0, 10.0)
	o := n1225("a502", "repeater", 56.02, 10.0)
	nodes := []nodeInfo{m, o}
	var ps, qs []nodeInfo
	for i := 0; i < 6; i++ {
		p := n1225("a51"+string(rune('0'+i)), "repeater", 59.0, 10.0+0.3*float64(i))
		qq := q(i, p)
		qq.PublicKey, qq.Name = propKey("a52"+string(rune('0'+i))), "Q"+string(rune('0'+i))
		ps, qs = append(ps, p), append(qs, qq)
		nodes = append(nodes, p, qq,
			n1225("a53"+string(rune('0'+i)), "repeater", p.Lat-0.1, p.Lon),
			n1225("a54"+string(rune('0'+i)), "repeater", qq.Lat+0.1, qq.Lon))
	}
	obsO := strings.ToUpper(propKey("a502"))
	s, r := propTestStore(nodes, []string{obsO})
	f := &feed1225{s: s, r: r}
	for i := 0; i < 6; i++ {
		at := propTestNow.Add(-time.Duration(5+i) * time.Hour)
		f.tx(at, "x", "a501", "a502") // O relays next to M
		f.tx(at, "x", ps[i].PublicKey[:4], "a53"+string(rune('0'+i)))
		f.tx(at, "x", qs[i].PublicKey[:4], "a54"+string(rune('0'+i)))
		f.tx(at, obsO, ps[i].PublicKey[:4], "a501") // P -> M -> observer O
		f.tx(at, obsO, qs[i].PublicKey[:4])         // O hears Q directly
	}
	return s.GetPropagation(propMaxHours)
}

func mEdges1225(resp PropagationResponse) []PropagationEdge {
	var out []PropagationEdge
	for _, e := range resp.TopEdges {
		if e.From.PublicKey == propKey("a501") || e.To.PublicKey == propKey("a501") {
			out = append(out, e)
		}
	}
	return out
}

// A far node heard directly by the mobile node's own observer does not
// make the mobile node non-isolated: O's long edges as the observer end
// are evidence that O travels with M.
func TestPropagation_ObserverEndHearingFarDoesNotVouch_1225(t *testing.T) {
	resp := obs1225(t, func(i int, p nodeInfo) nodeInfo { return n1225("", "repeater", p.Lat+0.3, p.Lon) }) // ~33 km from P
	me := mEdges1225(resp)
	if len(me) != 6 {
		t.Fatalf("M's edges: %+v", resp.TopEdges)
	}
	for _, e := range me {
		if !e.Suspect || e.HoursSeen != 1 || e.IsolatedHours != 1 {
			t.Errorf("M's edge not suspect: %+v", e)
		}
	}
	for _, e := range resp.TopEdges {
		if (e.From.Observer || e.To.Observer) && e.Suspect {
			t.Errorf("O's own observer-end edge judged suspect: %+v", e)
		}
	}
}

// propNear is strict: exactly propShortNbrKm is not near.
func TestPropagation_NearIsStrict_1225(t *testing.T) {
	if propNear(propShortNbrKm) || !propNear(math.Nextafter(propShortNbrKm, 0)) {
		t.Fatalf("propNear(100) must be false and just under it true")
	}
}

// The co-moving test uses that strict bound: when the far node O hears is
// exactly 100 km from M's partner, O does not travel with M and vouches;
// so M's edges are not suspect.
func TestPropagation_CoMovingBoundaryExactly100Km_1225(t *testing.T) {
	resp := obs1225(t, func(i int, p nodeInfo) nodeInfo {
		lat, lon, ok := propPointAtKm(p.Lat, propShortNbrKm)
		if !ok {
			t.Fatal("no point at exactly 100 km")
		}
		// propPointAtKm is relative to (lat0, 10.0): shift by P's longitude offset
		q := n1225("", "repeater", lat, lon+(p.Lon-10.0))
		if haversineKm(p.Lat, p.Lon, q.Lat, q.Lon) != propShortNbrKm {
			// the shift can move the distance by an ulp; only P0 sits at lon 10.0
			if i == 0 {
				t.Fatal("P0's Q not at exactly 100 km")
			}
			q = n1225("", "repeater", p.Lat+1.5, p.Lon) // ~167 km: plainly elsewhere
		}
		return q
	})
	me := mEdges1225(resp)
	if len(me) != 6 {
		t.Fatalf("M's edges: %+v", resp.TopEdges)
	}
	for _, e := range me {
		if e.Suspect {
			t.Errorf("O vouched in every hour, M's edge suspect: %+v", e)
		}
	}
	if e := propEdgeOf(resp, resp.TopEdges, "a501", "a510"); e == nil || e.IsolatedHours != 0 {
		t.Fatalf("the exactly-100-km hour counted M as isolated: %+v", e)
	}
}

// window and windowAnd (the word-at-a-time ring rotation the judgement
// uses) agree with the per-hour each over random rings, windows and masks:
// windows before, across and after the hours the ring holds, at every word
// offset.
func TestPropagation_WindowMatchesEach_1225(t *testing.T) {
	seed := uint64(1225)
	rnd := func(n int) int {
		seed ^= seed << 13
		seed ^= seed >> 7
		seed ^= seed << 17
		return int(seed % uint64(n))
	}
	for trial := 0; trial < 2000; trial++ {
		var b propHourBits
		h := int32(480000 + rnd(1000))
		for k := 0; k < 1+rnd(60); k++ {
			h += int32(rnd(40)) // gaps, sometimes long enough to clear words
			if rnd(9) == 0 {
				h += int32(rnd(500)) // past the whole ring
			}
			b.set(h)
			if rnd(4) == 0 {
				b.set(h - int32(rnd(400))) // late hour, possibly older than the ring
			}
		}
		span := int32(1 + rnd(64*len(propWinBits{}))) // what a window holds: the judged days
		from := b.last - int32(rnd(2*propRingHours)) + int32(rnd(propRingHours/2))
		to := from + span - 1
		got := b.window(from, to)
		var want propWinBits
		b.each(from, to, func(h int32) { want[(h-from)/64] |= 1 << (uint32(h-from) % 64) })
		if got != want {
			t.Fatalf("trial %d: last %d window [%d,%d]\n got %x\nwant %x", trial, b.last, from, to, got, want)
		}
		var mask propWinBits
		for j := range mask {
			if rnd(3) != 0 {
				mask[j] = seed // sparse words, some left zero
			}
		}
		masked := b.windowAnd(from, to, &mask)
		for j := range want {
			if masked[j] != want[j]&mask[j] {
				t.Fatalf("trial %d: windowAnd word %d: %x, want %x", trial, j, masked[j], want[j]&mask[j])
			}
		}
	}
	var zero propHourBits
	if w := zero.window(1, 10); !w.empty() {
		t.Fatal("empty ring")
	}
}

// A neighbour dropped from the row by the propNbrCap cap still vouches for
// the hours it was heard in (the row's any bits keep them): the node is not
// judged isolated for lack of a name. Here X's only neighbour in its 4
// long-edge hours is N0; 16 other neighbours heard later push N0 out.
func TestPropagation_NeighbourDroppedByRowCapStillVouches_1225(t *testing.T) {
	nodes := []nodeInfo{
		n1225("b601", "repeater", 57.00, 9.90), // X
		n1225("b602", "repeater", 57.10, 9.90), // N0
	}
	for i := 0; i < propNbrCap; i++ {
		nodes = append(nodes, n1225("b6"+string(rune('a'+i/10))+string(rune('0'+i%10)), "repeater", 57.0+0.01*float64(i), 10.2))
	}
	for i := 0; i < 4; i++ {
		nodes = append(nodes,
			n1225("b70"+string(rune('0'+i)), "repeater", 59.5+0.05*float64(i), 10.5), // far ends
			n1225("b71"+string(rune('0'+i)), "repeater", 59.52+0.05*float64(i), 10.55))
	}
	s, r := propTestStore(nodes, nil)
	f := &feed1225{s: s, r: r}
	for i := 0; i < 4; i++ {
		at := propTestNow.Add(-time.Duration(30-i) * time.Hour)
		far, local := nodes[2+propNbrCap+2*i].PublicKey[:4], nodes[3+propNbrCap+2*i].PublicKey[:4]
		f.tx(at, "x", far, local)
		f.tx(at, "x", "b601", far)
		f.tx(at, "x", "b602", "b601")
	}
	for i := 0; i < propNbrCap; i++ {
		f.tx(propTestNow.Add(-time.Duration(20-i)*time.Hour), "x", nodes[2+i].PublicKey[:4], "b601")
	}
	row := s.prop.short[r.raw[0]]
	if row == nil || len(row.nbrs) != propNbrCap {
		t.Fatalf("row: %+v", row)
	}
	for _, nb := range row.nbrs {
		if nb.k == r.raw[1] {
			t.Fatal("test shape: N0 still in the row")
		}
	}
	resp := s.GetPropagation(propMaxHours)
	if len(resp.TopEdges) != 4 || len(resp.SuspectEdges) != 0 {
		t.Fatalf("top %d, suspect %+v", len(resp.TopEdges), resp.SuspectEdges)
	}
	for _, e := range resp.TopEdges {
		if e.IsolatedHours != 0 {
			t.Errorf("hour of the dropped neighbour judged isolated: %+v", e)
		}
	}
}

// Only a node's hours as a non-observer end count toward its judgement. O
// (a repeater that is also an observer, without any neighbour) relays far
// nodes in 3 hours and, as the observer end, hears far nodes directly in 3
// other hours: 3 isolated hours, under propSuspectMinHours, so its relayed
// edges are not suspect; the direct ones never are.
func TestPropagation_ObserverEndHoursNotCounted_1225(t *testing.T) {
	nodes := []nodeInfo{n1225("b801", "repeater", 57.0, 9.9)}
	for i := 0; i < 6; i++ {
		nodes = append(nodes,
			n1225("b81"+string(rune('0'+i)), "repeater", 59.5+0.05*float64(i), 10.5),
			n1225("b82"+string(rune('0'+i)), "repeater", 59.52+0.05*float64(i), 10.55))
	}
	obsO := strings.ToUpper(propKey("b801"))
	s, r := propTestStore(nodes, []string{obsO})
	f := &feed1225{s: s, r: r}
	for i := 0; i < 6; i++ {
		at := propTestNow.Add(-time.Duration(5+i) * time.Hour)
		far, local := nodes[1+2*i].PublicKey[:4], nodes[2+2*i].PublicKey[:4]
		f.tx(at, "x", far, local)
		if i < 3 {
			f.tx(at, "x", far, "b801") // O relays: a non-observer end
		} else {
			f.tx(at, obsO, far) // O hears it directly: the observer end
		}
	}
	resp := s.GetPropagation(propMaxHours)
	if len(resp.TopEdges) != 6 || len(resp.SuspectEdges) != 0 {
		t.Fatalf("top %d, suspect %+v", len(resp.TopEdges), resp.SuspectEdges)
	}
	relayed := 0
	for _, e := range resp.TopEdges {
		if !e.From.Observer && !e.To.Observer {
			relayed++
			if e.IsolatedHours != 1 {
				t.Errorf("relayed edge: %+v", e)
			}
		}
	}
	if relayed != 3 {
		t.Fatalf("test shape: %d relayed edges", relayed)
	}
}

// nbrN (which sizes a request's row copy before the lock) stays the number
// of neighbour entries over all rows through row-cap replacement and row
// eviction.
func TestPropagation_NeighbourCountTracksRows_1225(t *testing.T) {
	ix := newPropagationIndex()
	key := func(i int) propNodeKey {
		var k propNodeKey
		k[0], k[1], k[2] = byte(i>>16), byte(i>>8), byte(i)
		return k
	}
	sum := func() int {
		n := 0
		for _, row := range ix.short {
			n += len(row.nbrs)
		}
		return n
	}
	h := int32(490000)
	for i := 0; i < propNodeCap+propNodeCap/5; i++ { // past the row cap: evictions
		h += int32(i % 2)
		for j := 0; j < 1+i%(propNbrCap+3); j++ { // some rows past propNbrCap
			ix.markShort(key(i), key(1<<20+j), h)
		}
		if i%997 == 0 && ix.nbrN != sum() {
			t.Fatalf("after row %d: nbrN %d, rows hold %d", i, ix.nbrN, sum())
		}
	}
	if len(ix.short) > propNodeCap || ix.nbrN != sum() {
		t.Fatalf("rows %d, nbrN %d, rows hold %d", len(ix.short), ix.nbrN, sum())
	}
}

// Two neighbours whose keys share the first 8 bytes (markShort's prefix
// scan) are still two neighbours: the full key decides.
func TestPropagation_NeighbourPrefixTwinsStayApart_1225(t *testing.T) {
	ix := newPropagationIndex()
	var pk, n1, n2 propNodeKey
	pk[0] = 1
	n1[0], n2[0] = 2, 2
	n2[31] = 9 // same first 8 bytes, different key
	ix.markShort(pk, n1, 490000)
	ix.markShort(pk, n2, 490001)
	row := ix.short[pk]
	if row == nil || len(row.nbrs) != 2 || ix.nbrN != 2 {
		t.Fatalf("prefix twins merged: %+v", row)
	}
	if !row.nbrs[0].hours.anyIn(490000, 490000) || row.nbrs[0].hours.anyIn(490001, 490001) || !row.nbrs[1].hours.anyIn(490001, 490001) {
		t.Fatalf("hours went to the wrong twin")
	}
}
