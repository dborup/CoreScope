package main

import (
	"encoding/json"
	"fmt"
	"math/rand"
	"sort"
	"strconv"
	"strings"
	"testing"
	"time"
)

// Review tests of PR #1228 (#1225 M1). The mutant tests (current hour,
// share denominator) guard the rule; the GenuineOpening and Sibling tests
// pin the current behaviour of review findings 4 and 3 as documentation,
// pending the owner's M2 decisions (#1225): a change there must update
// them on purpose.

// hx4 is a 4-hex prefix for i.
func hx4(base, i int) string { return fmt.Sprintf("%04x", base+i) }

// A genuine opening in which local neighbours of the hilltop H also hear
// the same far cluster in the same hours (review finding 4): a local whose
// only relay neighbour is H is isolated whenever H hears that cluster, and
// H is isolated when every local does.
func openingAllHear(t *testing.T, hours, localsHearing int) PropagationResponse {
	t.Helper()
	h := n1225("e001", "repeater", 57.00, 9.90)
	var locals []nodeInfo
	for i := 0; i < 5; i++ {
		locals = append(locals, n1225(hx4(0xe010, i), "repeater", 57.05+0.05*float64(i), 9.95))
	}
	var far []nodeInfo
	for i := 0; i < 6; i++ {
		far = append(far, n1225(hx4(0xe020, i), "repeater", 59.85+0.03*float64(i), 10.70+0.03*float64(i)))
	}
	farLocal := n1225("e02f", "repeater", 60.00, 10.75)
	nodes := append(append(append([]nodeInfo{h}, locals...), far...), farLocal)
	s, r := propTestStore(nodes, nil)
	f := &feed1225{s: s, r: r}
	pk := func(n nodeInfo) string { return n.PublicKey[:4] }
	for i := 0; i < hours; i++ {
		at := propTestNow.Add(-time.Duration(30+i) * time.Hour)
		for _, l := range locals {
			f.tx(at, "x", pk(l), pk(h))
		}
		for _, x := range far {
			f.tx(at, "x", pk(x), pk(farLocal))
		}
		f.tx(at, "x", pk(far[0]), pk(h))
		for li := 0; li < localsHearing; li++ {
			f.tx(at, "x", pk(far[1+li]), pk(locals[li]))
		}
	}
	return s.GetPropagation(propMaxHours)
}

func TestReview1228_GenuineOpeningAllNeighboursHearFar(t *testing.T) {
	for _, tc := range []struct {
		hours, hearing int
		want           string // suspect edges
	}{
		{8, 5, "e001-e020/8 e010-e021/8 e011-e022/8 e012-e023/8 e013-e024/8 e014-e025/8"},
		{8, 4, "e010-e021/8 e011-e022/8 e012-e023/8 e013-e024/8"}, // H still vouched by the fifth local
		{4, 5, "e001-e020/4 e010-e021/4 e011-e022/4 e012-e023/4 e013-e024/4 e014-e025/4"},
		{3, 5, ""}, // under propSuspectMinHours
	} {
		resp := openingAllHear(t, tc.hours, tc.hearing)
		var sus []string
		for _, e := range resp.SuspectEdges {
			sus = append(sus, e.From.PublicKey[:4]+"-"+e.To.PublicKey[:4]+"/"+strconv.Itoa(e.IsolatedHours))
		}
		sort.Strings(sus)
		if got := strings.Join(sus, " "); got != tc.want {
			t.Errorf("%d hours, %d of 5 locals hearing: suspect %q, want %q", tc.hours, tc.hearing, got, tc.want)
		}
	}
}

// Determinism: the same transmissions fed in shuffled orders, and the same
// store asked repeatedly (map iteration order), give identical responses.
func TestReview1228_DeterministicUnderOrder(t *testing.T) {
	build := func(seed int64) string {
		a := []nodeInfo{
			n1225("c001", "repeater", 59.07, 10.65), n1225("c002", "repeater", 59.10, 10.66),
			n1225("c003", "repeater", 59.40, 10.74), n1225("c004", "room", 59.08, 10.65),
		}
		bLat := []float64{56.02, 55.78, 55.80, 56.05, 55.90, 55.75, 55.98, 55.85}
		bLon := []float64{12.31, 12.57, 13.00, 12.70, 12.45, 12.85, 12.55, 12.35}
		var b []nodeInfo
		for i := range bLat {
			b = append(b, n1225(hx4(0xd000, i), "repeater", bLat[i], bLon[i]))
		}
		bl := n1225("d0ff", "repeater", 55.85, 12.60)
		nodes := append(append(append([]nodeInfo{}, a...), b...), bl)
		type txs struct {
			at  time.Time
			obs string
			p   []string
		}
		var all []txs
		pk := func(n nodeInfo) string { return n.PublicKey[:4] }
		ti := 0
		for _, d := range []int{1, 2, 3, 5, 7} {
			for _, hr := range []int{8, 9, 10, 15} {
				at := time.Date(2026, 12, 4-d, hr, 20, 0, 0, time.UTC)
				all = append(all, txs{at, "x", []string{pk(a[0]), pk(a[1]), pk(a[2])}})
				if hr != 15 {
					all = append(all, txs{at, "x", []string{pk(a[3]), pk(a[0])}})
				}
				for _, y := range b {
					all = append(all, txs{at, "x", []string{pk(y), pk(bl)}})
				}
				for ai, x := range []nodeInfo{a[0], a[2], a[3]} {
					all = append(all, txs{at, "x", []string{pk(b[(ti+3*ai)%len(b)]), pk(x)}})
				}
				ti++
			}
		}
		rnd := rand.New(rand.NewSource(seed))
		if seed != 0 {
			// shuffle within each hour only (ingest is time-ordered in practice)
			sort.SliceStable(all, func(i, j int) bool { return all[i].at.Before(all[j].at) })
			for i := 0; i < len(all); {
				j := i
				for j < len(all) && all[j].at.Equal(all[i].at) {
					j++
				}
				rnd.Shuffle(j-i, func(x, y int) { all[i+x], all[i+y] = all[i+y], all[i+x] })
				i = j
			}
		}
		s, r := propTestStore(nodes, nil)
		f := &feed1225{s: s, r: r}
		for _, x := range all {
			f.tx(x.at, x.obs, x.p...)
		}
		var last string
		for k := 0; k < 20; k++ {
			resp := s.GetPropagation(propMaxHours)
			js, _ := json.Marshal(resp)
			if last != "" && string(js) != last {
				t.Fatalf("seed %d: response differs between repeated requests", seed)
			}
			last = string(js)
		}
		return last
	}
	ref := build(0)
	for seed := int64(1); seed <= 10; seed++ {
		if got := build(seed); got != ref {
			t.Fatalf("seed %d: response depends on ingest order within an hour", seed)
		}
	}
}

// The current hour (nowHour) is judged: a neighbour heard only in the
// current hour vouches for it, leaving 3 of 4 isolated hours (not suspect).
// Kills the anyH window ending at nowHour-1 (review finding 2).
func TestReview1228_CurrentHourJudged(t *testing.T) {
	x := n1225("f001", "repeater", 57.00, 9.90)
	l := n1225("f0ff", "repeater", 57.05, 9.90) // a local neighbour, present only in the current hour
	nodes := []nodeInfo{x, l}
	for i := 0; i < 4; i++ {
		nodes = append(nodes,
			n1225(hx4(0xf010, i), "repeater", 59.50+0.05*float64(i), 10.50),
			n1225(hx4(0xf020, i), "repeater", 59.52+0.05*float64(i), 10.55))
	}
	s, r := propTestStore(nodes, nil)
	f := &feed1225{s: s, r: r}
	for i := 0; i < 4; i++ {
		at := propTestNow.Add(-time.Duration(i) * time.Hour).Add(5 * time.Minute) // i=0: the current hour
		far, local := hx4(0xf010, i), hx4(0xf020, i)
		f.tx(at, "x", far, local)
		f.tx(at, "x", "f001", far)
	}
	// the local neighbour vouches in the current hour: 3 of 4 isolated, not suspect
	f.tx(propTestNow.Add(5*time.Minute), "x", "f0ff", "f001")
	resp := s.GetPropagation(propMaxHours)
	if len(resp.TopEdges) != 4 {
		t.Fatalf("edges %d", len(resp.TopEdges))
	}
	if len(resp.SuspectEdges) != 0 {
		t.Fatalf("current-hour neighbour did not vouch / current hour not counted: %+v", resp.SuspectEdges)
	}
	e := propEdgeOf(resp, resp.TopEdges, "f001", hx4(0xf010, 0))
	if e == nil || e.HoursSeen != 1 || e.IsolatedHours != 0 {
		t.Fatalf("current-hour edge: %+v", e)
	}
	e = propEdgeOf(resp, resp.TopEdges, "f001", hx4(0xf010, 1))
	if e == nil || e.IsolatedHours != 1 {
		t.Fatalf("previous-hour edge: %+v", e)
	}
}

// The share's denominator is the node's own (non-observer-end) hours: 4
// isolated relayed hours plus 2 observer-end hours is 4/4, suspect (over
// all 6 hours it would be 67 %). Kills x.all as the denominator.
func TestReview1228_ShareOverOwnHoursOnly(t *testing.T) {
	nodes := []nodeInfo{n1225("b801", "repeater", 57.0, 9.9)}
	for i := 0; i < 6; i++ {
		nodes = append(nodes,
			n1225(hx4(0xb810, i), "repeater", 59.5+0.05*float64(i), 10.5),
			n1225(hx4(0xb820, i), "repeater", 59.52+0.05*float64(i), 10.55))
	}
	obsO := strings.ToUpper(propKey("b801"))
	s, r := propTestStore(nodes, []string{obsO})
	f := &feed1225{s: s, r: r}
	for i := 0; i < 6; i++ {
		at := propTestNow.Add(-time.Duration(5+i) * time.Hour)
		far, local := hx4(0xb810, i), hx4(0xb820, i)
		f.tx(at, "x", far, local)
		if i < 4 {
			f.tx(at, "x", far, "b801")
		} else {
			f.tx(at, obsO, far)
		}
	}
	resp := s.GetPropagation(propMaxHours)
	if len(resp.SuspectEdges) != 4 {
		t.Fatalf("want the 4 relayed edges suspect (4 of 4 own hours), got %d", len(resp.SuspectEdges))
	}
}

// Four isolated one-hour edges, one in the current hour: suspect. Kills the
// judged window ew ending at nowHour-1 (review finding 2).
func TestReview1228_CurrentHourCountsTowardMinHours(t *testing.T) {
	nodes := []nodeInfo{n1225("f001", "repeater", 57.00, 9.90)}
	for i := 0; i < 4; i++ {
		nodes = append(nodes,
			n1225(hx4(0xf010, i), "repeater", 59.50+0.05*float64(i), 10.50),
			n1225(hx4(0xf020, i), "repeater", 59.52+0.05*float64(i), 10.55))
	}
	s, r := propTestStore(nodes, nil)
	f := &feed1225{s: s, r: r}
	for i := 0; i < 4; i++ {
		at := propTestNow.Add(-time.Duration(i) * time.Hour).Add(5 * time.Minute)
		f.tx(at, "x", hx4(0xf010, i), hx4(0xf020, i))
		f.tx(at, "x", "f001", hx4(0xf010, i))
	}
	if resp := s.GetPropagation(propMaxHours); len(resp.SuspectEdges) != 4 {
		t.Fatalf("want 4 suspect (4 isolated hours incl. the current one), got %d", len(resp.SuspectEdges))
	}
}

// A co-moving sibling S vouches for M in every hour in which S itself has no
// long edge (review finding 3): M with 6 long-edge hours, S hearing the far
// cluster in only sHears of them. M is suspect at 6 or 5 (>= 80 %), not at
// 4 or 3.
func TestReview1228_SiblingQuietHourVouches(t *testing.T) {
	for _, tc := range []struct{ sHears, want int }{{6, 6}, {5, 5}, {4, 0}, {3, 0}} {
		sHears := tc.sHears
		m := n1225("c001", "repeater", 59.07, 10.65)
		sb := n1225("c003", "repeater", 59.40, 10.74)
		nodes := []nodeInfo{m, sb}
		for i := 0; i < 12; i++ {
			nodes = append(nodes, n1225(hx4(0xd000, i), "repeater", 55.8+0.02*float64(i), 12.5))
		}
		bl := n1225("d0ff", "repeater", 55.85, 12.60)
		nodes = append(nodes, bl)
		s, r := propTestStore(nodes, nil)
		f := &feed1225{s: s, r: r}
		for h := 0; h < 6; h++ {
			at := propTestNow.Add(-time.Duration(5+h) * time.Hour)
			f.tx(at, "x", "c001", "c003")
			f.tx(at, "x", hx4(0xd000, h), "d0ff")
			f.tx(at, "x", hx4(0xd000, 6+h), "d0ff")
			f.tx(at, "x", hx4(0xd000, h), "c001")
			if h < sHears {
				f.tx(at, "x", hx4(0xd000, 6+h), "c003")
			}
		}
		resp := s.GetPropagation(propMaxHours)
		mSus := 0
		for _, e := range resp.SuspectEdges {
			if e.From.PublicKey == propKey("c001") || e.To.PublicKey == propKey("c001") {
				mSus++
			}
		}
		if mSus != tc.want {
			t.Errorf("S hears far in %d of M's 6 hours: M's suspect edges %d of 6, want %d", sHears, mSus, tc.want)
		}
	}
}

// The grid lookup of a big neighbour's far ends (propCoMovingGridMin) gives
// byte-identical responses to the pair-by-pair test, on random networks with
// clusters near and far (so co-moving neighbours occur) and on the co-moving
// worst case. Review finding 1 of #1228.
func TestPropagation_CoMovingGridMatchesPairs_1228(t *testing.T) {
	defer func(v int) { propCoMovingGridMin = v }(propCoMovingGridMin)
	run := func(s *PacketStore, min int) string {
		propCoMovingGridMin = min
		js, err := json.Marshal(s.GetPropagation(propMaxHours))
		if err != nil {
			t.Fatal(err)
		}
		return string(js)
	}
	check := func(name string, s *PacketStore) {
		pairs, grid, def := run(s, 1<<30), run(s, 0), run(s, 16)
		if grid != pairs || def != pairs {
			t.Fatalf("%s: grid and pair-by-pair responses differ", name)
		}
	}
	for seed := int64(1); seed <= 8; seed++ {
		rnd := rand.New(rand.NewSource(seed))
		// clusters ~150-600 km apart; nodes within ~60 km of their centre
		centres := [][2]float64{{57.0, 9.9}, {59.9, 10.7}, {55.7, 12.5}, {58.4, 15.6}, {56.2, 10.2}, {60.4, 5.3}}
		var nodes []nodeInfo
		for i := 0; i < 240; i++ {
			c := centres[rnd.Intn(len(centres))]
			nodes = append(nodes, n1225(hx4(0x2000, i), "repeater", c[0]+rnd.Float64()*0.9-0.45, c[1]+rnd.Float64()*1.4-0.7))
		}
		obs := strings.ToUpper(propKey(hx4(0x2000, 0)))
		s, r := propTestStore(nodes, []string{obs})
		f := &feed1225{s: s, r: r}
		for k := 0; k < 2500; k++ {
			at := propTestNow.Add(-time.Duration(11*rnd.Intn(30)) * time.Hour).Add(time.Duration(rnd.Intn(60)) * time.Minute)
			if at.After(propTestNow) {
				at = propTestNow
			}
			hops := 2 + rnd.Intn(3)
			var p []string
			for h := 0; h < hops; h++ {
				p = append(p, hx4(0x2000, rnd.Intn(len(nodes))))
			}
			o := "x"
			if rnd.Intn(4) == 0 {
				o = obs
			}
			f.tx(at, o, p...)
		}
		js := run(s, 16)
		t.Logf("seed %d: %d suspect, %d non-suspect edges", seed, strings.Count(js, `"suspect":true`), strings.Count(js, `"suspect":false`))
		if !strings.Contains(js, `"suspect":true`) || !strings.Contains(js, `"suspect":false`) {
			t.Fatalf("seed %d: test shape: want suspect and non-suspect edges", seed)
		}
		check("seed "+strconv.Itoa(int(seed)), s)
	}
	check("worst case", propCoMovingWorstStore(300, 3))
}
