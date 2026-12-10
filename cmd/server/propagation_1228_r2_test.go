package main

import (
	"encoding/json"
	"math"
	"math/rand"
	"reflect"
	"sort"
	"testing"
	"time"
)

// Tests of the #1228 re-review fix round: the far-end tree (finding 1),
// the 14-day snapshot of a short window (finding 2) and the snapshot's
// buffer sizing (finding 3).

// propRunTreeMin is the JSON response with propCoMovingTreeMin set to min,
// judged afresh (the shared verdicts of round 3 are dropped first).
func propRunTreeMin(t *testing.T, s *PacketStore, min int) string {
	t.Helper()
	defer func(v int) { propCoMovingTreeMin = v }(propCoMovingTreeMin)
	propCoMovingTreeMin = min
	s.prop.judged.Store(nil)
	runs := s.prop.judgeRuns.Load()
	js, err := json.Marshal(s.GetPropagation(propMaxHours))
	if err != nil {
		t.Fatal(err)
	}
	if s.prop.judgeRuns.Load() != runs+1 {
		t.Fatal("the request did not judge the index")
	}
	return string(js)
}

// propTreeVsPairs fails unless the far-end tree (for every neighbour, and
// at the default threshold) gives the pair-by-pair response byte for byte.
func propTreeVsPairs(t *testing.T, name string, s *PacketStore) {
	t.Helper()
	pairs, tree, def := propRunTreeMin(t, s, 1<<30), propRunTreeMin(t, s, 0), propRunTreeMin(t, s, 16)
	if tree != pairs || def != pairs {
		t.Fatalf("%s: tree and pair-by-pair responses differ", name)
	}
}

// propDest is the point d km from (lat, lon) at bearing brg (radians) on
// haversineKm's sphere, its longitude wrapped into [-180, 180].
func propDest(lat, lon, d, brg float64) (float64, float64) {
	la, lo, dr := lat*math.Pi/180, lon*math.Pi/180, d/6371.0
	la2 := math.Asin(math.Sin(la)*math.Cos(dr) + math.Cos(la)*math.Sin(dr)*math.Cos(brg))
	lo2 := lo + math.Atan2(math.Sin(brg)*math.Sin(dr)*math.Cos(la), math.Cos(dr)-math.Sin(la)*math.Sin(la2))
	lon2 := math.Mod(lo2*180/math.Pi+540, 360) - 180
	return la2 * 180 / math.Pi, lon2
}

// The chord test of the far-end tree gives haversineKm's answer for every
// pair: decided by the chord outside the 1 m band, by haversineKm inside
// it. Pairs worldwide (poles, antimeridian), half of them within 2 m of
// 100 km so the band is hit from both sides.
func TestPropagation_FarNearMatchesHaversine_1228(t *testing.T) {
	rnd := rand.New(rand.NewSource(1228))
	band, bandNear, bandFar := 0, 0, 0
	for i := 0; i < 400000; i++ {
		lat, lon := rnd.Float64()*180-90, rnd.Float64()*360-180
		if i%10 == 0 {
			lat = math.Copysign(89.9+rnd.Float64()*0.1, lat) // near a pole
		}
		if i%10 == 1 {
			lon = math.Copysign(179.5+rnd.Float64()*0.5, lon) // near the antimeridian
		}
		d := rnd.Float64() * 300
		if i%2 == 0 {
			d = propShortNbrKm + (rnd.Float64()*4-2)/1000
		}
		lat2, lon2 := propDest(lat, lon, d, rnd.Float64()*2*math.Pi)
		nodes := []nodeInfo{{Lat: lat, Lon: lon}, {Lat: lat2, Lon: lon2}}
		a, okA := propFarPoint(nodes, 0, 0)
		b, okB := propFarPoint(nodes, 1, 1)
		if !okA || !okB {
			t.Fatalf("in-range positions refused: (%v, %v) (%v, %v)", lat, lon, lat2, lon2)
		}
		want := propNear(haversineKm(lat, lon, lat2, lon2))
		if got := propFarNear(nodes, &a, &b); got != want {
			t.Fatalf("(%v, %v)-(%v, %v) at %v km: near %v, want %v", lat, lon, lat2, lon2, haversineKm(lat, lon, lat2, lon2), got, want)
		}
		var d2 float64
		for k := range a.p {
			d2 += (a.p[k] - b.p[k]) * (a.p[k] - b.p[k])
		}
		if d2 >= propFarLo2 && d2 <= propFarHi2 {
			band++
			if want {
				bandNear++
			} else {
				bandFar++
			}
		}
	}
	if bandNear == 0 || bandFar == 0 {
		t.Fatalf("test shape: want band pairs on both sides, got %d near, %d far", bandNear, bandFar)
	}
	t.Logf("%d pairs in the 1 m band (%d near, %d far)", band, bandNear, bandFar)
	// out of range or not finite: never a tree point
	for _, p := range [][2]float64{{90.5, 0}, {-91, 0}, {0, 180.5}, {0, -181}, {math.NaN(), 0}, {0, math.Inf(1)}} {
		if _, ok := propFarPoint([]nodeInfo{{Lat: p[0], Lon: p[1]}}, 0, 0); ok {
			t.Errorf("position %v accepted", p)
		}
	}
}

// The far-end tree matches the pair-by-pair test where it decides the
// most: far ends on lines just over 100 km apart (59.6: 100.08 km), just
// under (59.6008: 99.99 km), well over (59.5: 111 km) and well under
// (60.3: 22 km, whole subtrees taken at once); and on random networks
// whose clusters sit 100 km apart, with some positions out of range
// (tested pair by pair inside the tree path; NaN is refused by
// propFarPoint, TestPropagation_FarNearMatchesHaversine_1228).
func TestPropagation_CoMovingTreeBoundary_1228(t *testing.T) {
	for _, lat := range []float64{59.5, 59.6, 59.6008, 60.3} {
		s := propCoMovingLine(200, 4, lat, true)
		propTreeVsPairs(t, "line", s)
		// Far ends have local neighbours: only X and N can be suspect, and
		// they are exactly when their only neighbour travels with them.
		sus := len(s.GetPropagation(propMaxHours).SuspectEdges)
		if coMoving := lat > 59.6; (sus > 0) != coMoving {
			t.Errorf("lat %v: %d suspect edges, co-moving %v", lat, sus, coMoving)
		}
	}
	for seed := int64(1); seed <= 6; seed++ {
		rnd := rand.New(rand.NewSource(seed))
		// cluster pairs exactly 100 km apart (A-B north-south, C-D east-west)
		bLat, _ := propDest(57.0, 10.0, propShortNbrKm, 0)
		_, dLon := propDest(56.0, 14.0, propShortNbrKm, math.Pi/2)
		centres := [][2]float64{{57.0, 10.0}, {bLat, 10.0}, {56.0, 14.0}, {56.0, dLon}, {59.5, 12.0}}
		var nodes []nodeInfo
		for i := 0; i < 200; i++ {
			c := centres[rnd.Intn(len(centres))]
			lat, lon := c[0]+(rnd.Float64()-0.5)*0.004, c[1]+(rnd.Float64()-0.5)*0.006
			switch rnd.Intn(25) { // finite: the response is compared as JSON
			case 0:
				lat = 95
			case 1:
				lon += 360 // out of range, yet haversineKm finds it near its cluster
			}
			nodes = append(nodes, n1225(hx4(0x3000, i), "repeater", lat, lon))
		}
		s, r := propTestStore(nodes, nil)
		f := &feed1225{s: s, r: r}
		for k := 0; k < 3000; k++ {
			at := propTestNow.Add(-time.Duration(1+rnd.Intn(40)) * time.Hour)
			var p []string
			for h := 0; h < 2+rnd.Intn(3); h++ {
				p = append(p, hx4(0x3000, rnd.Intn(len(nodes))))
			}
			f.tx(at, "x", p...)
		}
		propTreeVsPairs(t, "boundary clusters", s)
	}
}

// A short window still judges over the 14 days ending now (review finding
// 2): X has four isolated one-hour edges, three of them 200-240 h old. A
// 24 h or 168 h request lists only the recent edge, and it is suspect: X
// is isolated in 4 of its 4 hours. Judged over the window alone (a
// snapshot from the window's start, not snapFrom), X would have one
// isolated hour and nothing would be suspect.
func TestPropagation_ShortWindowJudgesOver14Days_1228(t *testing.T) {
	x := n1225("f001", "repeater", 57.00, 9.90)
	nodes := []nodeInfo{x}
	ago := []int{5, 200, 220, 240} // hours before now, all within the 14 judged days
	for i := range ago {
		nodes = append(nodes, n1225("f01"+string(rune('0'+i)), "repeater", 59.50+0.05*float64(i), 10.50))
	}
	s, r := propTestStore(nodes, nil)
	f := &feed1225{s: s, r: r}
	for i, h := range ago {
		f.tx(propTestNow.Add(-time.Duration(h)*time.Hour), "x", "f001", nodes[1+i].PublicKey[:4])
	}
	for _, hours := range []int{24, 168} {
		resp := s.GetPropagation(hours)
		if len(resp.TopEdges) != 1 || len(resp.SuspectEdges) != 1 {
			t.Fatalf("hours=%d: want the one recent edge listed and suspect: top %d, suspect %d", hours, len(resp.TopEdges), len(resp.SuspectEdges))
		}
		if e := resp.SuspectEdges[0]; e.To.PublicKey != nodes[1].PublicKey && e.From.PublicKey != nodes[1].PublicKey || e.IsolatedHours != 1 || !e.Suspect {
			t.Errorf("hours=%d: suspect edge %+v", hours, e)
		}
	}
	if resp := s.GetPropagation(propMaxHours); len(resp.SuspectEdges) != 4 {
		t.Errorf("hours=%d: suspect %d, want 4", propMaxHours, len(resp.SuspectEdges))
	}
}

// The snapshot's row buffers are sized from what the last snapshot copied
// (the rows of its edges' non-observer ends), not from every row (review
// finding 3), and a copy that outgrows that still copies every row.
func TestPropagation_SnapshotSizedFromLastCopy_1228(t *testing.T) {
	nodes := []nodeInfo{n1225("f001", "repeater", 57.0, 10.0), n1225("f002", "repeater", 57.1, 10.0), n1225("f003", "repeater", 59.5, 10.0), n1225("f004", "repeater", 52.0, 10.0)}
	for i := 0; i < 60; i++ { // a chain of short neighbours with no long edge
		nodes = append(nodes, n1225(hx4(0x4000, i), "repeater", 55.0+0.01*float64(i), 12.0))
	}
	s, r := propTestStore(nodes, nil)
	f := &feed1225{s: s, r: r}
	at := propTestNow.Add(-3 * time.Hour)
	for i := 0; i+1 < 60; i++ {
		f.tx(at, "x", hx4(0x4000, i), hx4(0x4000, i+1))
	}
	f.tx(at, "x", "f002", "f001", "f003") // X=f001 near f002, long edge to f003
	ix := s.prop
	from := propTestNow.Add(-24 * time.Hour).Unix()
	first := ix.snapshot(from, true)
	if len(first.b.rowData) == 0 || ix.nbrN <= 2*len(first.b.nbrs) {
		t.Fatalf("test shape: copied %d rows, %d neighbours of %d", len(first.b.rowData), len(first.b.nbrs), ix.nbrN)
	}
	second := ix.snapshot(from, true)
	if n := len(first.b.nbrs); cap(second.b.nbrs) > n+n/8+propNbrCap {
		t.Errorf("second snapshot: neighbour buffer cap %d for %d copied (all rows hold %d)", cap(second.b.nbrs), n, ix.nbrN)
	}
	if n := len(first.b.rowData); cap(second.b.rowData) > n+n/8+16 {
		t.Errorf("second snapshot: row buffer cap %d for %d copied", cap(second.b.rowData), n)
	}
	// long edges from chain nodes: their rows are copied too, beyond the hint
	for i := 0; i < 60; i += 2 {
		f.tx(at, "x", "f004", hx4(0x4000, i))
	}
	grown := ix.snapshot(from, true)
	ix.snapRows.Store(0)
	ix.snapNbrs.Store(0)
	fresh := ix.snapshot(from, true)
	if len(grown.b.rowData) <= len(first.b.rowData) || len(grown.b.rows) != len(fresh.b.rows) {
		t.Fatalf("test shape: %d rows grown from %d, %d unsized", len(grown.b.rowData), len(first.b.rowData), len(fresh.b.rowData))
	}
	// rows are copied in edge-map order: compare them by key
	for k, gi := range grown.b.rows {
		fi, ok := fresh.b.rows[k]
		g, fr := grown.b.rowData[gi], fresh.b.rowData[fi]
		if !ok || g.any != fr.any || !reflect.DeepEqual(grown.b.nbrs[g.lo:g.hi], fresh.b.nbrs[fr.lo:fr.hi]) {
			t.Fatalf("row %x: a snapshot outgrowing the last one's size differs from an unsized one", k[:4])
		}
	}
}

// A tree query near the band: a tight cluster 100.0003 km away (inside the
// 1 m band, far by haversineKm) adds no hour, one 99.9997 km away adds
// them all, though in both the whole box is within the band.
func TestPropagation_FarTreeQueryAtBand_1228(t *testing.T) {
	for _, tc := range []struct {
		d    float64
		near bool
	}{{propShortNbrKm + 0.0003, false}, {propShortNbrKm - 0.0003, true}} {
		nodes := []nodeInfo{{Lat: 57.0, Lon: 10.0}}
		var ew []propWinBits
		for i := 0; i < 40; i++ {
			lat, lon := propDest(57.0, 10.0, tc.d, 0.5+float64(i)*1e-9) // within ~0.1 mm of each other
			nodes = append(nodes, nodeInfo{Lat: lat, Lon: lon})
			var h propWinBits
			h[i%len(h)] = 1 << uint(i)
			ew = append(ew, h)
		}
		f := propFarForest{ew: ew, rn: nodes, left: propJudgeBudget}
		for i := range ew {
			pt, ok := propFarPoint(nodes, int32(1+i), int32(i))
			if !ok {
				t.Fatal("in range")
			}
			f.pts = append(f.pts, pt)
		}
		root := f.build(0, int32(len(f.pts)))
		q, _ := propFarPoint(nodes, 0, -1)
		var mx, cm, all propWinBits
		for k := range mx {
			mx[k] = ^uint64(0)
		}
		for i := range ew {
			all.or(&ew[i])
		}
		f.query(root, &q, &mx, &cm)
		if want := (propWinBits{}); tc.near {
			if cm != all {
				t.Errorf("%v km: hours %v, want %v", tc.d, cm, all)
			}
		} else if cm != want {
			t.Errorf("%v km: hours %v, want none", tc.d, cm)
		}
	}
}

// propFarSelect puts at k what a sort would, nothing larger before it and
// nothing smaller after (it keeps the tree balanced), with ties and runs.
func TestPropagation_FarSelect_1228(t *testing.T) {
	rnd := rand.New(rand.NewSource(7))
	for it := 0; it < 2000; it++ {
		n := 1 + rnd.Intn(60)
		a := make([]propFarPt, n)
		for i := range a {
			a[i].p[1] = float64(rnd.Intn(1 + rnd.Intn(n))) // many ties
			if it%5 == 0 {
				a[i].p[1] = float64(i) // already sorted
			}
		}
		k := rnd.Intn(n)
		ref := make([]float64, n)
		for i := range a {
			ref[i] = a[i].p[1]
		}
		sort.Float64s(ref)
		propFarSelect(a, k, 1)
		if a[k].p[1] != ref[k] {
			t.Fatalf("n=%d k=%d: a[k]=%v, want %v", n, k, a[k].p[1], ref[k])
		}
		for i := range a {
			if i < k && a[i].p[1] > a[k].p[1] || i > k && a[i].p[1] < a[k].p[1] {
				t.Fatalf("n=%d k=%d: a[%d]=%v on the wrong side of %v", n, k, i, a[i].p[1], a[k].p[1])
			}
		}
	}
}
