package main

import (
	"context"
	"errors"
	"fmt"
	"math"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

// #1228 fix round 4 (owner decision on re-review finding 1: way out (b)):
// the co-moving test has a fixed work budget per judgement, walked in a
// fixed order; nodes left when it is spent are judged as on master (every
// neighbour present vouches), and the response counts their edges. These
// tests pin the bound by the work count, not the wall time, so they hold
// on any host. Also round-4 findings 3 (verdicts of exactly the request's
// generation) and 4 (a request waiting for a judgement can be cancelled).

// propCoMovingTriangleStore is the round-4 review's triangle: X, Y, Z
// (home nodes a few km apart) are relay neighbours, X-Y present in hours
// 0 and 1, X-Z in 2 and 3, Y-Z in 4 and 5, so each node walks both of its
// neighbours. Each has m long edges in all 6 hours to far nodes at one
// point P_g; P_X, P_Y, P_Z form a triangle with sides of d km, so with d
// just over 100 km every pair is in the 1 m band and no pair is near.
func propCoMovingTriangleStore(m int, d float64) *PacketStore {
	px := [2]float64{60.5, 10.0}
	py := [2]float64{}
	py[0], py[1] = propDestPoint(px[0], px[1], d, 90)
	// P_Z at distance d from P_X, at the bearing where it is d from P_Y
	lo, hi := 0.0, 90.0 // bearing from P_X: north of P_X is farther than d from P_Y, P_Y itself is 0 km
	f := func(deg float64) float64 {
		la, lo := propDestPoint(px[0], px[1], d, deg)
		return haversineKm(la, lo, py[0], py[1]) - d
	}
	for i := 0; i < 200; i++ {
		mid := (lo + hi) / 2
		if f(mid) > 0 {
			lo = mid
		} else {
			hi = mid
		}
	}
	pz := [2]float64{}
	pz[0], pz[1] = propDestPoint(px[0], px[1], d, (lo+hi)/2)
	pts := [3][2]float64{px, py, pz}
	homes := []string{"f000", "f001", "f002"}
	nodes := []nodeInfo{
		{PublicKey: propKey("f000"), Name: "X", Role: "repeater", Lat: 57.00, Lon: 10.0, HasGPS: true},
		{PublicKey: propKey("f001"), Name: "Y", Role: "repeater", Lat: 57.02, Lon: 10.0, HasGPS: true},
		{PublicKey: propKey("f002"), Name: "Z", Role: "repeater", Lat: 57.04, Lon: 10.0, HasGPS: true},
	}
	var far [3][]string
	for g := 0; g < 3; g++ {
		for i := 0; i < m; i++ {
			p := fmt.Sprintf("%04x", 0x1000+g*m+i)
			far[g] = append(far[g], p)
			nodes = append(nodes, nodeInfo{PublicKey: propKey(p), Name: "F" + p, Role: "repeater", Lat: pts[g][0], Lon: pts[g][1], HasGPS: true})
		}
	}
	s, r := propTestStore(nodes, nil)
	id := 0
	add := func(at time.Time, prefixes ...string) {
		id++
		path := `["` + strings.ToUpper(strings.Join(prefixes, `","`)) + `"]`
		s.prop.addTx(r, propTx(id, RouteFlood, at, propObs("x", path)))
	}
	for h := 0; h < 6; h++ {
		at := propTestNow.Add(-time.Duration(2+h) * time.Hour)
		switch h / 2 {
		case 0:
			add(at, "f000", "f001")
		case 1:
			add(at, "f000", "f002")
		case 2:
			add(at, "f001", "f002")
		}
		for g := 0; g < 3; g++ {
			for _, p := range far[g] {
				add(at, p, homes[g])
			}
		}
	}
	return s
}

// propServeFresh drops the shared verdicts and serves one request: a
// judgement of the whole index.
func propServeFresh(t testing.TB, s *PacketStore) (propSnapshot, *propJudged) {
	t.Helper()
	s.prop.judged.Store(nil)
	_, w := propNewResponse(propMaxHours, propMaxHours, s.propNow())
	snap, j, err := s.prop.serve(context.Background(), w)
	if err != nil {
		t.Fatal(err)
	}
	return snap, j
}

// propJudgeOnce judges a fresh copy of the index (with the rows) at the
// given budget.
func propJudgeOnce(s *PacketStore, budget int64) ([]propVerdict, propJudgeStats, propSnapshot) {
	_, w := propNewResponse(propMaxHours, propMaxHours, s.propNow())
	snap := s.prop.snapshot(w.snapFrom(), true)
	vs, st := propJudge(&snap, w, budget)
	return vs, st, snap
}

// propVerdictsByKey keys verdicts by edge, so copies in another map order
// compare.
func propVerdictsByKey(vs []propVerdict, snap *propSnapshot) map[propEdgeKey]propVerdict {
	m := make(map[propEdgeKey]propVerdict, len(vs))
	for i := range vs {
		m[snap.edges[i].k] = vs[i]
	}
	return m
}

func TestPropagation_TriangleShape_1228(t *testing.T) {
	s := propCoMovingTriangleStore(4, 100.0003)
	byName := map[string]nodeInfo{}
	for _, n := range s.prop.r.nodes {
		byName[n.Name] = n
	}
	var p [3]nodeInfo
	for g := 0; g < 3; g++ {
		n, ok := byName[fmt.Sprintf("F%04x", 0x1000+g*4)]
		if !ok {
			t.Fatal("far node not in the resolver")
		}
		p[g] = n
	}
	for a := 0; a < 3; a++ {
		b := (a + 1) % 3
		if km := haversineKm(p[a].Lat, p[a].Lon, p[b].Lat, p[b].Lon); km <= 100 || km > 100.001 {
			t.Fatalf("side %d-%d is %.6f km, want just over 100", a, b, km)
		}
	}
}

// The circle and the triangle spend exactly the budget and no more, and
// count the edges they could not judge; unbounded, each needs far more
// (the circle 2 x 2,499^2 point tests, the triangle 6 x 1,666^2).
func TestPropagation_JudgeBudgetPinsCircleAndTriangle_1228(t *testing.T) {
	for _, c := range []struct {
		name string
		s    *PacketStore
	}{
		{"circle", propCoMovingCircleStore(2499, 4, 100.0003)},
		{"triangle", propCoMovingTriangleStore(1666, 100.0003)},
	} {
		if n := len(c.s.prop.edges); n < 4990 || n > propEdgeCap {
			t.Fatalf("%s: test shape: %d edges", c.name, n)
		}
		_, j := propServeFresh(t, c.s)
		if j.stats.work != propJudgeBudget {
			t.Errorf("%s: spent %d work units, want the budget %d", c.name, j.stats.work, propJudgeBudget)
		}
		if j.stats.truncated == 0 {
			t.Errorf("%s: no edge truncated, but the budget ran out", c.name)
		}
		resp := c.s.GetPropagation(propMaxHours)
		if resp.Judgement.TruncatedEdges != j.stats.truncated || resp.Judgement.WorkBudget != propJudgeBudget {
			t.Errorf("%s: response judgement %+v, want %d truncated of budget %d", c.name, resp.Judgement, j.stats.truncated, propJudgeBudget)
		}
		t.Logf("%s: %d edges, work %d, truncated %d", c.name, len(c.s.prop.edges), j.stats.work, j.stats.truncated)
	}
}

// The same layouts at a quarter of the size need under the budget: they
// are judged completely, so the bound is what cuts the big ones.
func TestPropagation_JudgeBudgetSmallLayoutsComplete_1228(t *testing.T) {
	for _, c := range []struct {
		name string
		s    *PacketStore
	}{
		{"circle", propCoMovingCircleStore(400, 4, 100.0003)},
		{"triangle", propCoMovingTriangleStore(250, 100.0003)},
	} {
		_, j := propServeFresh(t, c.s)
		if j.stats.truncated != 0 || j.stats.work == 0 || j.stats.work >= propJudgeBudget {
			t.Errorf("%s: work %d, truncated %d: want a complete judgement that did work", c.name, j.stats.work, j.stats.truncated)
		}
	}
}

// The fallback path: on the #1225 co-moving cluster (suspect only because
// its neighbours travel with it) every budget gives the same verdicts and
// stats on every copy of the index (the copies come in another map order
// each time) and on an index fed again; the truncated count never grows
// with the budget; budget 0 judges the cut nodes as on master (their
// co-moving neighbours vouch: nothing suspect); the full budget judges
// everything (as the unbounded rule).
func TestPropagation_JudgeBudgetFallbackDeterministic_1228(t *testing.T) {
	s := feedCoMovingCluster1225(t, nil)
	s2 := feedCoMovingCluster1225(t, nil)
	full, fullSt, fullSnap := propJudgeOnce(s, math.MaxInt64)
	if fullSt.truncated != 0 {
		t.Fatalf("unbounded: %d truncated", fullSt.truncated)
	}
	need := fullSt.work
	fullBy := propVerdictsByKey(full, &fullSnap)
	suspectFull := 0
	for _, v := range full {
		if v.suspect {
			suspectFull++
		}
	}
	if suspectFull == 0 || need < 4 {
		t.Fatalf("test shape: %d suspect, %d work units", suspectFull, need)
	}
	zero, _, zeroSnap := propJudgeOnce(s, 0)
	zeroBy := propVerdictsByKey(zero, &zeroSnap)
	prevTrunc := math.MaxInt
	sawPartial := false
	for _, b := range []int64{0, 1, 2, need / 4, need / 2, need - 1, need, need + 1, propJudgeBudget} {
		vs, st, snap := propJudgeOnce(s, b)
		by := propVerdictsByKey(vs, &snap)
		if st.work > b || st.work > need {
			t.Fatalf("budget %d: spent %d (unbounded needs %d)", b, st.work, need)
		}
		for rep := 0; rep < 5; rep++ {
			ix := s
			if rep%2 == 1 {
				ix = s2 // fed again: equal index, other maps
			}
			vs2, st2, snap2 := propJudgeOnce(ix, b)
			if st2 != st {
				t.Fatalf("budget %d: stats %+v, then %+v", b, st, st2)
			}
			by2 := propVerdictsByKey(vs2, &snap2)
			for k, v := range by {
				if w := by2[k]; w.isol != v.isol || w.suspect != v.suspect {
					t.Fatalf("budget %d: edge verdict %+v, then %+v", b, v, w)
				}
			}
		}
		if st.truncated > prevTrunc {
			t.Fatalf("budget %d: %d truncated, more than at a smaller budget (%d)", b, st.truncated, prevTrunc)
		}
		prevTrunc = st.truncated
		suspect := 0
		for _, v := range vs {
			if v.suspect {
				suspect++
			}
		}
		switch {
		case b == 0:
			if st.work != 0 || st.truncated == 0 || suspect != 0 {
				t.Fatalf("budget 0: work %d, truncated %d, suspect %d: want every co-moving neighbour to vouch", st.work, st.truncated, suspect)
			}
		case b >= need:
			if st.truncated != 0 || st.work != need {
				t.Fatalf("budget %d: truncated %d, work %d, want a complete judgement of %d", b, st.truncated, st.work, need)
			}
			for k, v := range by {
				if w := fullBy[k]; w.isol != v.isol || w.suspect != v.suspect {
					t.Fatalf("budget %d: verdict %+v, unbounded %+v", b, v, w)
				}
			}
		default:
			if st.truncated == 0 {
				t.Fatalf("budget %d < %d needed: nothing truncated", b, need)
			}
			// a node is judged either completely or as on master,
			// never on a part of its co-moving test
			for k, v := range by {
				f, z := fullBy[k], zeroBy[k]
				if (v.isol != f.isol || v.suspect != f.suspect) && (v.isol != z.isol || v.suspect != z.suspect) {
					t.Fatalf("budget %d: verdict %+v is neither the full %+v nor master's %+v", b, v, f, z)
				}
			}
			if suspect != 0 && suspect != suspectFull {
				sawPartial = true
			}
		}
	}
	t.Logf("unbounded work %d, %d suspect; partial budgets gave partial suspect sets: %v", need, suspectFull, sawPartial)
}

// Edges past the budget vouch: with budget 0 an edge's isolated hours are
// exactly those in which a non-observer end had no relay neighbour at all
// (the rule before #1225), computed here from the copy's rows.
func TestPropagation_JudgeBudgetZeroIsMasterRule_1228(t *testing.T) {
	s := feedCoMovingCluster1225(t, nil)
	vs, st, snap := propJudgeOnce(s, 0)
	_, w := propNewResponse(propMaxHours, propMaxHours, s.propNow())
	r := snap.r
	own := map[propNodeKey]propWinBits{}
	for i := range snap.edges {
		e := &snap.edges[i]
		ew := e.hours.window(w.persistFrom, w.nowHour)
		for side, k := range [2]propNodeKey{e.k.a, e.k.b} {
			if e.obsSide&(1<<side) == 0 {
				h := own[k]
				h.or(&ew)
				own[k] = h
			}
		}
	}
	isoOf := func(k propNodeKey) propWinBits {
		h := own[k]
		if ri, ok := snap.b.rows[r.raw[mustIdx(t, r, k)]]; ok {
			anyH := snap.b.rowData[ri].any.window(w.persistFrom, w.nowHour)
			for i := range h {
				h[i] &^= anyH[i]
			}
		}
		return h
	}
	checked := 0
	for i := range snap.edges {
		e := &snap.edges[i]
		if !vs[i].ok {
			continue
		}
		ew := e.hours.window(w.persistFrom, w.nowHour)
		var iso propWinBits
		for side, k := range [2]propNodeKey{e.k.a, e.k.b} {
			if e.obsSide&(1<<side) == 0 {
				h := isoOf(k)
				iso.or(&h)
			}
		}
		if want := ew.andCount(&iso); vs[i].isol != want {
			t.Fatalf("edge %d: %d isolated hours, want %d (no neighbour at all)", i, vs[i].isol, want)
		}
		checked++
	}
	if checked == 0 || st.truncated == 0 {
		t.Fatalf("test shape: %d edges checked, %d truncated", checked, st.truncated)
	}
}

func mustIdx(t *testing.T, r *propResolver, k propNodeKey) int32 {
	t.Helper()
	i, ok := propNodeIndex(r, k)
	if !ok {
		t.Fatal("key not in the resolver")
	}
	return i
}

// Real-shaped data is never truncated: the realistic M0 network (35,000
// transmissions) spends a small share of the budget. The staging fixture
// is measured by TestPropagation_JudgeBudgetFixture_1228 (PROP_FIXTURE_DB).
func TestPropagation_JudgeBudgetRealData_1228(t *testing.T) {
	net := propBenchNetwork(35000)
	r := net.resolver()
	ix := newPropagationIndex()
	ix.r = r
	for _, tx := range net.txs {
		ix.addTx(r, tx)
	}
	s := &PacketStore{prop: ix, propClock: func() time.Time { return propTestNow }}
	_, j := propServeFresh(t, s)
	if j.stats.truncated != 0 || j.stats.work*20 > propJudgeBudget {
		t.Fatalf("realistic M0: work %d of %d, %d truncated: want under 5%% and none", j.stats.work, propJudgeBudget, j.stats.truncated)
	}
	t.Logf("realistic M0: %d edges, work %d (%.3f%% of the budget), truncated %d", len(ix.edges), j.stats.work, 100*float64(j.stats.work)/float64(propJudgeBudget), j.stats.truncated)
}

// Finding 3: verdicts of another generation do not fit, newer ones
// included.
func TestPropagation_FitsExactGeneration_1228(t *testing.T) {
	w := propWindow{nowHour: 100}
	j := &propJudged{gen: 7, nowHour: 100}
	for gen, want := range map[uint64]bool{6: false, 7: true, 8: false} {
		if got := j.fits(gen, w); got != want {
			t.Errorf("verdicts of generation 7 fit a copy of %d: %v, want %v", gen, got, want)
		}
	}
	if j.fits(7, propWindow{nowHour: 101}) {
		t.Error("verdicts of another hour fit")
	}
}

// Finding 3 under contention: requests that copied the index, then waited
// while ingest changed it, are served a copy of the generation their
// verdicts were judged on; a burst judges once (the waiters copy again
// and fit the first one's verdicts), and every response equals a fresh
// judgement of the index as it ends up.
func TestPropagation_ServePinsGenerationUnderIngest_1228(t *testing.T) {
	s := feedCoMovingCluster1225(t, nil)
	ix := s.prop
	_, w := propNewResponse(propMaxHours, propMaxHours, s.propNow())
	ix.judged.Store(nil)
	ix.judgeSlot <- struct{}{} // a judgement in progress
	runs := ix.judgeRuns.Load()
	const n = 8
	type res struct {
		snapGen, jGen uint64
		resp          string
	}
	out := make([]res, n)
	var wg sync.WaitGroup
	for i := 0; i < n; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			snap, j, err := ix.serve(context.Background(), w)
			if err != nil {
				t.Error(err)
				return
			}
			resp, _ := propNewResponse(propMaxHours, propMaxHours, s.propNow())
			propBuild(&resp, &snap, j, s.hiddenRowPredicate(), w, propLinkSelection{})
			out[i] = res{snap.gen, j.gen, propJSON(t, resp)}
		}(i)
	}
	time.Sleep(100 * time.Millisecond) // let them copy and wait
	gen0 := ix.gen
	ix.mu.Lock()
	ix.gen++ // a change the rule can see, while they wait
	ix.mu.Unlock()
	<-ix.judgeSlot
	wg.Wait()
	if got := ix.judgeRuns.Load() - runs; got != 1 {
		t.Fatalf("%d judgements for one burst, want 1", got)
	}
	want := propFresh(t, s, propMaxHours)
	for i, r := range out {
		if r.snapGen != r.jGen || r.jGen != gen0+1 {
			t.Fatalf("request %d: copy of generation %d with verdicts of %d (index at %d)", i, r.snapGen, r.jGen, gen0+1)
		}
		if r.resp != want {
			t.Fatalf("request %d differs from a fresh judgement", i)
		}
	}
}

// Finding 4: a request waiting for the judge slot gives up when its
// context ends; the handler answers 503 then.
func TestPropagation_WaitForJudgementCancellable_1228(t *testing.T) {
	s := feedCoMovingCluster1225(t, nil)
	s.prop.judged.Store(nil)
	s.prop.judgeSlot <- struct{}{} // a judgement in progress
	defer func() { <-s.prop.judgeSlot }()
	ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
	defer cancel()
	t0 := time.Now()
	_, err := s.GetPropagationCtx(ctx, propMaxHours)
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("err %v, want the context's", err)
	}
	if d := time.Since(t0); d > 5*time.Second {
		t.Fatalf("returned after %v", d)
	}
	srv := &Server{store: s}
	req := httptest.NewRequest(http.MethodGet, "/api/analytics/propagation?hours=24", nil)
	rctx, rcancel := context.WithCancel(req.Context())
	rcancel()
	rec := httptest.NewRecorder()
	srv.handleAnalyticsPropagation(rec, req.WithContext(rctx))
	if rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("handler status %d, want 503", rec.Code)
	}
}

// The staging fixture (measurement, skipped unless PROP_FIXTURE_DB names a
// copy prepared as CI does: freshened, migrated and seeded, e.g. with
// test-fixtures/seed-1111-long-hops.sql too). It loads the store, judges
// the propagation index once and prints the work spent; it fails if the
// judgement was truncated.
func TestPropagation_JudgeBudgetFixture_1228(t *testing.T) {
	path := os.Getenv("PROP_FIXTURE_DB")
	if path == "" {
		t.Skip("PROP_FIXTURE_DB not set")
	}
	db, err := OpenDB(path)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	s := NewPacketStore(db, nil)
	s.graph.Store(loadNeighborEdgesFromDB(db.conn)) // main.go order: graph before packets
	if err := s.Load(); err != nil {
		t.Fatal(err)
	}
	s.WaitIndexesReady(30 * time.Second)
	t0 := time.Now()
	_, j := propServeFresh(t, s)
	d := time.Since(t0)
	s.prop.mu.RLock()
	edges, rows := len(s.prop.edges), len(s.prop.short)
	s.prop.mu.RUnlock()
	fmt.Printf("fixture %s: %d long edges, %d neighbour rows, %d verdicts with an isolated hour; judgement %v, work %d of %d (%.4f%%), truncated %d\n",
		filepath.Base(path), edges, rows, len(j.edges), d, j.stats.work, propJudgeBudget, 100*float64(j.stats.work)/float64(propJudgeBudget), j.stats.truncated)
	if j.stats.truncated != 0 {
		t.Fatalf("the fixture's judgement was truncated: %d edges", j.stats.truncated)
	}
}

// The unit count is exact: a tree query of a degenerate box in the band
// (every far end at one point 100.0003 km from q) visits every tree node
// and tests every point, one unit each, and stops when the budget is
// spent; pair by pair, the circle of 2 x 400 edges costs one unit per pair
// in each direction.
func TestPropagation_JudgeBudgetUnitsExact_1228(t *testing.T) {
	const n = 100
	lat, lon := propDestPoint(60.5, 10.0, 100.0003, 45)
	nodes := []nodeInfo{{Lat: 60.5, Lon: 10.0}}
	var ew []propWinBits
	for i := 0; i < n; i++ {
		nodes = append(nodes, nodeInfo{Lat: lat, Lon: lon})
		var h propWinBits
		h[0] = 1
		ew = append(ew, h)
	}
	mk := func(budget int64) (*propFarForest, int32) {
		f := &propFarForest{ew: ew, rn: nodes, left: budget}
		for i := range ew {
			pt, _ := propFarPoint(nodes, int32(1+i), int32(i))
			f.pts = append(f.pts, pt)
		}
		return f, f.build(0, n)
	}
	q, _ := propFarPoint(nodes, 0, -1)
	var mx propWinBits
	mx[0] = 1
	f, root := mk(propJudgeBudget)
	var cm propWinBits
	f.query(root, &q, &mx, &cm)
	want := int64(len(f.nodes) + n)
	if got := propJudgeBudget - f.left; got != want || f.cut || !cm.empty() {
		t.Fatalf("spent %d units (cut %v, hours %v), want %d: %d tree nodes + %d points", got, f.cut, cm, want, len(f.nodes), n)
	}
	for _, b := range []int64{0, 1, want / 2, want - 1} {
		f, root := mk(b)
		var cm propWinBits
		f.query(root, &q, &mx, &cm)
		if f.left != 0 || !f.cut {
			t.Fatalf("budget %d of %d: %d left, cut %v", b, want, f.left, f.cut)
		}
	}

	defer func(v int) { propCoMovingTreeMin = v }(propCoMovingTreeMin)
	propCoMovingTreeMin = 1 << 30 // pair by pair
	s := propCoMovingCircleStore(400, 4, 100.0003)
	_, st, _ := propJudgeOnce(s, propJudgeBudget)
	if st.work != 2*400*400 || st.truncated != 0 {
		t.Fatalf("pair by pair: %d units, %d truncated; want %d, 0", st.work, st.truncated, 2*400*400)
	}
}
