package main

import (
	"bytes"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"math"
	"math/rand"
	"testing"
	"time"
)

// #1228 nit round (re-review of round 4): where the work budget runs out
// is a function of the data, not of the ingest order. A node's relay
// neighbours are walked in key order, not in the order they were first
// heard (row order), and edges that share their first end are ordered by
// the second (propEdgeKey.less's k.b tie-break).

// propTx5 is one transmission of a crafted store: its hour and its path.
type propTx5 struct {
	h int
	p []string
}

// propFeed5 feeds txs (grouped by hour, hour 0 newest) into a fresh store
// of nodes. perm, when set, reorders the transmissions within each hour.
func propFeed5(nodes []nodeInfo, txs []propTx5, perm func(h int, in []propTx5)) *PacketStore {
	s, r := propTestStore(nodes, nil)
	f := &feed1225{s: s, r: r}
	byHour := map[int][]propTx5{}
	maxH := 0
	for _, x := range txs {
		byHour[x.h] = append(byHour[x.h], x)
		maxH = max(maxH, x.h)
	}
	for h := 0; h <= maxH; h++ {
		in := byHour[h]
		if perm != nil {
			perm(h, in)
		}
		at := propTestNow.Add(-time.Duration(2+h) * time.Hour)
		for _, x := range in {
			f.tx(at, "x", x.p...)
		}
	}
	return s
}

// propRowOrderLayout is the re-review's reproduction: the circle (X=f000
// and N=f001, m long edges each, X's far ends at one point P and N's on a
// 100.0003 km circle around it, so X and N travel together and the walk
// is expensive) in 4 hours, plus L=f003, a local with no long edge and a
// relay neighbour of both, plus a co-moving pair M1=fa00/M2=fa01 (far ends
// 9000/9001, 20 km apart), judged after X and N. When the budget is spent
// on X and N, M1 and M2 are cut and vouch for each other; otherwise both
// are suspect. The transmissions of one hour come as L-X, L-N, X-N, then
// the far edges, then the M pair.
func propRowOrderLayout(m int) ([]nodeInfo, []propTx5) {
	nodes := []nodeInfo{
		n1225("f000", "repeater", 57.0, 10.0),
		n1225("f001", "repeater", 57.1, 10.0),
		n1225("f003", "repeater", 57.05, 10.0),
		n1225("fa00", "repeater", 56.0, 14.0),
		n1225("fa01", "repeater", 56.02, 14.0),
		n1225("9000", "repeater", 59.5, 14.0),
		n1225("9001", "repeater", 59.68, 14.0),
	}
	for i := 0; i < m; i++ {
		nodes = append(nodes, n1225(hx4(0x1000, i), "repeater", 60.5, 10.0))
		lat, lon := propDestPoint(60.5, 10.0, 100.0003, 360*float64(i)/float64(m))
		nodes = append(nodes, n1225(hx4(0x1000+m, i), "repeater", lat, lon))
	}
	var txs []propTx5
	for h := 0; h < 4; h++ {
		txs = append(txs,
			propTx5{h, []string{"f003", "f000"}},
			propTx5{h, []string{"f003", "f001"}},
			propTx5{h, []string{"f000", "f001"}})
		for i := 0; i < m; i++ {
			txs = append(txs,
				propTx5{h, []string{hx4(0x1000, i), "f000"}},
				propTx5{h, []string{hx4(0x1000+m, i), "f001"}})
		}
		txs = append(txs,
			propTx5{h, []string{"fa00", "fa01"}},
			propTx5{h, []string{"9000", "fa00"}},
			propTx5{h, []string{"9001", "fa01"}})
	}
	return nodes, txs
}

// propJudged5 is one judgement keyed by edge, with its stats, so stores
// fed in another order (other maps) compare.
type propJudged5 struct {
	by map[propEdgeKey]propVerdict
	st propJudgeStats
}

func propJudge5(s *PacketStore, budget int64) propJudged5 {
	vs, st, snap := propJudgeOnce(s, budget)
	return propJudged5{propVerdictsByKey(vs, &snap), st}
}

func (a propJudged5) diff(b propJudged5) string {
	if a.st != b.st {
		return fmt.Sprintf("stats %+v vs %+v", a.st, b.st)
	}
	if len(a.by) != len(b.by) {
		return fmt.Sprintf("%d vs %d edges", len(a.by), len(b.by))
	}
	n := 0
	for k, v := range a.by {
		if w, ok := b.by[k]; !ok || w.isol != v.isol || w.suspect != v.suspect || w.ok != v.ok {
			n++
		}
	}
	if n > 0 {
		return fmt.Sprintf("%d edge verdicts differ", n)
	}
	return ""
}

// Nit 1: the same packets in two ingest orders give identical verdicts and
// stats at every budget, truncating ones included. Order a hears L first
// in every hour, order b hears the partner first. Before the fix a row
// listed its neighbours as first heard, so X walked L first in order a
// (L vouches, 2 units, nothing cut, M1/M2 suspect) and N first in order b
// (the budget spent, M1/M2 cut). Also 6 shuffles of every hour, and the
// served response (default budget, which this layout spends) byte for byte.
func TestPropagation_BudgetIndependentOfIngestOrder_1228(t *testing.T) {
	const m = 750
	nodes, txs := propRowOrderLayout(m)
	stores := map[string]*PacketStore{
		"local first": propFeed5(nodes, txs, nil),
		"partner first": propFeed5(nodes, txs, func(_ int, in []propTx5) {
			in[0], in[1], in[2] = in[2], in[0], in[1] // X-N, L-X, L-N
		}),
	}
	for seed := int64(1); seed <= 6; seed++ {
		rnd := rand.New(rand.NewSource(seed))
		stores[fmt.Sprintf("shuffle %d", seed)] = propFeed5(nodes, txs, func(_ int, in []propTx5) {
			rnd.Shuffle(len(in), func(i, j int) { in[i], in[j] = in[j], in[i] })
		})
	}
	// The layout depends on the walk order: X walking L before N (as
	// first-heard order did in "local first") spends a different amount of
	// work than walking N first (key order: f001 < f003).
	walkWork := func(s *PacketStore, lFirst bool) int64 {
		_, w := propNewResponse(propMaxHours, propMaxHours, s.propNow())
		snap := s.prop.snapshot(w.snapFrom(), true)
		row := &snap.b.rowData[snap.b.rows[propNodeKeyOf(t, "f000")]]
		nb := snap.b.nbrs[row.lo:row.hi]
		n, l := propNodeKeyOf(t, "f001"), propNodeKeyOf(t, "f003")
		// first heard in "local first": [L, N]; key order: N, L
		if len(nb) != 2 || nb[0].k != l || nb[1].k != n || row.ord[0] != 1 || row.ord[1] != 0 {
			t.Fatalf("X's row is not [L, N] walked as N, L: %d entries, ord %v", len(nb), row.ord[:2])
		}
		if lFirst {
			row.ord[0], row.ord[1] = 0, 1
		}
		_, st := propJudge(&snap, w, math.MaxInt64)
		return st.work
	}
	if a, b := walkWork(stores["local first"], true), walkWork(stores["local first"], false); a == b {
		t.Fatalf("test shape: X walking L or N first both spend %d units", a)
	}

	ref := stores["partner first"] // spends the budget with or without the fix
	full := propJudge5(ref, math.MaxInt64)
	if full.st.truncated != 0 || full.st.work <= propJudgeBudget {
		t.Fatalf("test shape: unbounded judgement %+v, want more than the default budget of %d units", full.st, propJudgeBudget)
	}
	for _, b := range []int64{0, 1, 2, 3, full.st.work / 3, full.st.work / 2, propJudgeBudget, full.st.work - 1, math.MaxInt64} {
		want := propJudge5(ref, b)
		if b < full.st.work && want.st.truncated == 0 {
			t.Fatalf("budget %d < %d needed: nothing truncated", b, full.st.work)
		}
		for name, s := range stores {
			if d := want.diff(propJudge5(s, b)); d != "" {
				t.Errorf("budget %d: %s differs from partner first: %s", b, name, d)
			}
		}
	}

	respJSON := func(s *PacketStore) (string, PropagationResponse) {
		resp := s.GetPropagation(propMaxHours)
		js, err := json.Marshal(resp)
		if err != nil {
			t.Fatal(err)
		}
		return string(js), resp
	}
	wantJS, resp := respJSON(ref)
	if resp.Judgement.TruncatedEdges == 0 {
		t.Fatalf("test shape: the default budget truncates nothing")
	}
	for name, s := range stores {
		if js, _ := respJSON(s); js != wantJS {
			t.Errorf("%s: the response differs from partner first", name)
		}
	}
}

// propNodeKeyOf is the node key of a test prefix.
func propNodeKeyOf(t *testing.T, prefix string) propNodeKey {
	t.Helper()
	var k propNodeKey
	if _, err := hex.Decode(k[:], []byte(propKey(prefix))); err != nil {
		t.Fatal(err)
	}
	return k
}

// propTwoCirclesStore is two circle pairs, A (X=f000, N=f001, mA far
// edges each) and B (X=f100, N=f101, mB), and a far hub H=0100 with a
// long edge to both X's in every hour. H's key is the smallest, so the
// edges H-X_A and H-X_B share their first end and only k.b orders them:
// that order decides whether X_A or X_B is judged first, and so which pair
// a budget between their costs cuts.
func propTwoCirclesStore(mA, mB int) *PacketStore {
	nodes := []nodeInfo{n1225("0100", "repeater", 54.5, 12.0)}
	var txs []propTx5
	for _, pr := range []struct {
		x, n    string
		base, m int
		lon     float64
	}{{"f000", "f001", 0x1000, mA, 10.0}, {"f100", "f101", 0x2000, mB, 14.0}} {
		nodes = append(nodes, n1225(pr.x, "repeater", 57.0, pr.lon), n1225(pr.n, "repeater", 57.1, pr.lon))
		for i := 0; i < pr.m; i++ {
			nodes = append(nodes, n1225(hx4(pr.base, i), "repeater", 60.5, pr.lon))
			lat, lon := propDestPoint(60.5, pr.lon, 100.0003, 360*float64(i)/float64(pr.m))
			nodes = append(nodes, n1225(hx4(pr.base+pr.m, i), "repeater", lat, lon))
		}
		for h := 0; h < 4; h++ {
			txs = append(txs, propTx5{h, []string{pr.x, pr.n}}, propTx5{h, []string{"0100", pr.x}})
			for i := 0; i < pr.m; i++ {
				txs = append(txs,
					propTx5{h, []string{hx4(pr.base, i), pr.x}},
					propTx5{h, []string{hx4(pr.base+pr.m, i), pr.n}})
			}
		}
	}
	return propFeed5(nodes, txs, nil)
}

// Nit 2: the k.b tie-break of the walk order. Each copy of one index comes
// in another map order, and sort.Slice keeps no order among equal keys: if
// less compared only a, H-X_A and H-X_B would be equal, and a budget that
// fits one pair's walk but not both would cut A in some copies and B in
// others (mA != mB, so the truncated counts differ). With the tie-break
// every copy judges X_A (f000 < f100) first.
func TestPropagation_EdgeKeyTieBreakPinsWalkOrder_1228(t *testing.T) {
	s := propTwoCirclesStore(300, 320)
	ha, hb := propEdgeKey{propNodeKeyOf(t, "0100"), propNodeKeyOf(t, "f000")}, propEdgeKey{propNodeKeyOf(t, "0100"), propNodeKeyOf(t, "f100")}
	if !ha.less(&hb) || hb.less(&ha) {
		t.Fatalf("H-X_A must sort before H-X_B")
	}
	full := propJudge5(s, math.MaxInt64)
	for _, frac := range []int64{3, 4} { // between one pair's walk and both
		b := full.st.work * frac / 10
		want := propJudge5(s, b)
		if want.st.truncated == 0 {
			t.Fatalf("budget %d of %d: nothing truncated", b, full.st.work)
		}
		for rep := 0; rep < 12; rep++ {
			if d := want.diff(propJudge5(s, b)); d != "" {
				t.Fatalf("budget %d of %d, copy %d: %s", b, full.st.work, rep, d)
			}
		}
	}
}

// markShort keeps ord, a row's indices in key order, through new
// neighbours and row-cap replacement (the stored row stays in first-heard
// order, with pfx aligned to it), and still drops the least recently heard
// neighbour when the row is full.
func TestPropagation_RowKeyOrder_1228(t *testing.T) {
	ix := newPropagationIndex()
	var pk propNodeKey
	pk[0] = 1
	rnd := rand.New(rand.NewSource(1228))
	key := func(i int) propNodeKey {
		var k propNodeKey
		k[0], k[1], k[31] = byte(i*37), byte(i), byte(i%3)
		if i%5 == 0 {
			k[0], k[1] = 0x42, 0x42 // 8-byte prefix twins: the full key decides
		}
		return k
	}
	check := func(step int) *propNbrRow {
		row := ix.short[pk]
		n := len(row.nbrs)
		if n > propNbrCap || ix.nbrN != n {
			t.Fatalf("step %d: %d neighbours, nbrN %d", step, n, ix.nbrN)
		}
		var seen [propNbrCap]bool
		for oi, x := range row.ord[:n] {
			if int(x) >= n || seen[x] {
				t.Fatalf("step %d: ord %v is not a permutation of %d", step, row.ord[:n], n)
			}
			seen[x] = true
			if oi > 0 && bytes.Compare(row.nbrs[row.ord[oi-1]].k[:], row.nbrs[x].k[:]) >= 0 {
				t.Fatalf("step %d: ord not in strict key order at %d", step, oi)
			}
		}
		for i := range row.nbrs {
			if row.pfx[i] != propKeyPfx(&row.nbrs[i].k) {
				t.Fatalf("step %d: pfx[%d] not aligned with its key", step, i)
			}
		}
		return row
	}
	const h0 = int32(490000)
	for step := 0; step < 400; step++ {
		k, h := key(rnd.Intn(48)), h0+int32(step/8)
		ix.markShort(pk, k, h)
		row := check(step)
		found := false
		for i := range row.nbrs {
			if row.nbrs[i].k == k {
				found = row.nbrs[i].hours.anyIn(h, h)
			}
		}
		if !found {
			t.Fatalf("step %d: the neighbour just heard is not in its row with this hour", step)
		}
	}
	// Full row: a new neighbour replaces the least recently heard one and
	// takes its place in ord (here the largest key, so last).
	row := ix.short[pk]
	oldest := 0
	for i := range row.nbrs {
		if row.nbrs[i].hours.last < row.nbrs[oldest].hours.last {
			oldest = i
		}
	}
	gone := row.nbrs[oldest].k
	var fresh propNodeKey
	fresh[0] = 0xff
	ix.markShort(pk, fresh, h0+100)
	row = check(-1)
	if len(row.nbrs) != propNbrCap || row.nbrs[oldest].k != fresh || int(row.ord[propNbrCap-1]) != oldest {
		t.Fatalf("the new neighbour did not take the least recently heard one's slot, last in key order")
	}
	for i := range row.nbrs {
		if row.nbrs[i].k == gone {
			t.Fatalf("the least recently heard neighbour was kept")
		}
	}
}
