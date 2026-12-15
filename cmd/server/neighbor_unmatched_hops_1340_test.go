package main

import (
	"bytes"
	"fmt"
	"log"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// Issue #1340 M1: a hop prefix that matches no known node becomes a
// neighbour edge only once it has been seen unmatchedHopMinSightings times
// or by unmatchedHopMinObservers distinct observers. Until then it is held
// in a bounded pending set. Ambiguous and resolved hops are unchanged.

const (
	u1340Observer  = "2b8a3daf00000000000000000000000000000000000000000000000000000001"
	u1340Observer2 = "77aa000000000000000000000000000000000000000000000000000000000002"
	u1340Real      = "c0ffee0000000000000000000000000000000000000000000000000000000003"
	u1340AmbA      = "a400000000000000000000000000000000000000000000000000000000000004"
	u1340AmbB      = "a411000000000000000000000000000000000000000000000000000000000005"
)

// u1340NextRx gives each direct upsert its own reception, as the builder
// does for each observation.
var u1340Rx uint64

func u1340NextRx() uint64 { return atomic.AddUint64(&u1340Rx, 1) }

func u1340Nodes() []nodeInfo {
	return []nodeInfo{
		{PublicKey: u1340Observer, Name: "Obs", Role: "repeater"},
		{PublicKey: u1340Observer2, Name: "Obs2", Role: "repeater"},
		{PublicKey: u1340Real, Name: "Real", Role: "repeater"},
		{PublicKey: u1340AmbA, Name: "AmbA", Role: "repeater"},
		{PublicKey: u1340AmbB, Name: "AmbB", Role: "repeater"},
	}
}

// u1340Noise returns n distinct 2- or 3-byte hop prefixes that match none of
// u1340Nodes (they start with 0x5x, which no test node does).
func u1340Noise(n int) []string {
	out := make([]string, n)
	for i := range out {
		if i%2 == 0 {
			out[i] = fmt.Sprintf("5%03x", i%0x1000) // 2 bytes
		} else {
			out[i] = fmt.Sprintf("5%05x", i) // 3 bytes
		}
	}
	return out
}

func u1340Obs(observer, hop string, snr float64, ts time.Time) *StoreObs {
	return ngMakeObs(observer, `["`+hop+`"]`, ts.UTC().Format(time.RFC3339), ngFloatPtr(snr))
}

// unknownEdges returns the edges with no candidate at all (the "(unknown)"
// rows the node page shows for a hop that matches no node).
func u1340UnknownEdges(g *NeighborGraph) []*NeighborEdge {
	var out []*NeighborEdge
	for _, e := range g.AllEdges() {
		if e.Ambiguous && len(e.Candidates) == 0 {
			out = append(out, e)
		}
	}
	return out
}

// The production pattern: one observer hears ~200 corrupted 2- and 3-byte
// last hops, each once or twice, plus a real neighbour heard often. Before
// M1 every corrupted hop became an "(unknown)" edge.
func TestUnmatchedHops1340_OneOffNoiseYieldsNoEdges(t *testing.T) {
	base := time.Now().Add(-time.Hour)
	var obs []*StoreObs
	for i, hop := range u1340Noise(200) {
		ts := base.Add(time.Duration(i) * time.Second)
		obs = append(obs, u1340Obs(u1340Observer, hop, -14, ts))
		if i%3 == 0 { // a third are seen twice
			obs = append(obs, u1340Obs(u1340Observer, hop, -13, ts.Add(time.Minute)))
		}
	}
	for i := 0; i < 10; i++ {
		obs = append(obs, u1340Obs(u1340Observer, "c0ffee", -3, base.Add(time.Duration(i)*time.Minute)))
	}
	store := ngTestStore(u1340Nodes(), []*StoreTx{ngMakeTx(1, 4, "", obs)})
	g := BuildFromStore(store)

	if got := u1340UnknownEdges(g); len(got) != 0 {
		t.Fatalf("one-off unmatched hops produced %d unknown edges, want 0 (first: %+v)", len(got), got[0])
	}
	nbrs := g.Neighbors(u1340Observer)
	if len(nbrs) != 1 || nbrs[0].Count != 10 {
		t.Fatalf("want exactly the real neighbour (count 10), got %d edges: %+v", len(nbrs), nbrs)
	}
}

// A real node that is not in the DB yet, heard 3 times by one observer,
// still produces an edge, and the edge carries all 3 sightings.
func TestUnmatchedHops1340_ThreeSightingsPromote(t *testing.T) {
	base := time.Now().Add(-time.Hour)
	obs := []*StoreObs{
		u1340Obs(u1340Observer, "5abcde", -2, base),
		u1340Obs(u1340Observer, "5abcde", -4, base.Add(2*time.Minute)),
	}
	store := ngTestStore(u1340Nodes(), []*StoreTx{ngMakeTx(1, 4, "", obs)})
	if got := u1340UnknownEdges(BuildFromStore(store)); len(got) != 0 {
		t.Fatalf("2 sightings by 1 observer promoted: %+v", got[0])
	}

	obs = append(obs, u1340Obs(u1340Observer, "5abcde", -6, base.Add(time.Minute)))
	store = ngTestStore(u1340Nodes(), []*StoreTx{ngMakeTx(1, 4, "", obs)})
	got := u1340UnknownEdges(BuildFromStore(store))
	if len(got) != 1 {
		t.Fatalf("3 sightings: want 1 unknown edge, got %d", len(got))
	}
	e := got[0]
	if e.Prefix != "5abcde" || e.Count != 3 || e.SNRCount != 3 || e.AvgSNR() != -4 {
		t.Fatalf("promoted edge lost held sightings: prefix=%s count=%d snrCount=%d avg=%v", e.Prefix, e.Count, e.SNRCount, e.AvgSNR())
	}
	if !e.FirstSeen.Equal(base.Truncate(time.Second)) || !e.LastSeen.Equal(base.Add(2*time.Minute).Truncate(time.Second)) {
		t.Fatalf("first/last seen = %v / %v", e.FirstSeen, e.LastSeen)
	}
	if e.CountsByMode[3] != 3 {
		t.Fatalf("CountsByMode = %v, want 3-byte bucket 3", e.CountsByMode)
	}
	if e.NodeA != u1340Observer || e.NodeB != "" || len(e.Candidates) != 0 || !e.Ambiguous {
		t.Fatalf("promoted edge is not the observer's unknown-node edge: %+v", e)
	}
}

// The same unknown prefix heard once by each of two observers is corroborated
// and becomes an edge for both of them.
func TestUnmatchedHops1340_TwoObserversPromote(t *testing.T) {
	base := time.Now().Add(-time.Hour)
	obs := []*StoreObs{
		u1340Obs(u1340Observer, "5abcde", -2, base),
		u1340Obs(u1340Observer2, "5abcde", -4, base.Add(time.Minute)),
	}
	store := ngTestStore(u1340Nodes(), []*StoreTx{ngMakeTx(1, 4, "", obs)})
	g := BuildFromStore(store)
	got := u1340UnknownEdges(g)
	if len(got) != 2 {
		t.Fatalf("2 observers: want 2 unknown edges, got %d", len(got))
	}
	for _, pk := range []string{u1340Observer, u1340Observer2} {
		nb := g.Neighbors(pk)
		if len(nb) != 1 || nb[0].Count != 1 || nb[0].Prefix != "5abcde" {
			t.Fatalf("observer %s: want one edge to 5abcde with count 1, got %+v", pk[:8], nb)
		}
	}
}

// ADVERT originator ↔ first hop uses the same rule: one sighting of an
// unmatched first hop adds no edge; two observers corroborate it.
func TestUnmatchedHops1340_AdvertFirstHop(t *testing.T) {
	base := time.Now().Add(-time.Hour)
	advert := `{"pubKey":"` + u1340Real + `"}`
	one := []*StoreObs{ngMakeObs(u1340Observer, `["5f0001","c0ffee"]`, base.UTC().Format(time.RFC3339), nil)}
	g := BuildFromStore(ngTestStore(u1340Nodes(), []*StoreTx{ngMakeTx(1, PayloadADVERT, advert, one)}))
	if got := u1340UnknownEdges(g); len(got) != 0 {
		t.Fatalf("one advert sighting promoted %+v", got[0])
	}
	two := append(one, ngMakeObs(u1340Observer2, `["5f0001","c0ffee"]`, base.UTC().Format(time.RFC3339), nil))
	g = BuildFromStore(ngTestStore(u1340Nodes(), []*StoreTx{ngMakeTx(1, PayloadADVERT, advert, two)}))
	got := u1340UnknownEdges(g)
	if len(got) != 1 || got[0].Count != 2 || len(got[0].Observers) != 2 {
		t.Fatalf("advert first hop seen by 2 observers: want 1 edge count 2 with 2 observers, got %+v", got)
	}
}

// A 1-byte hop that matches several nodes keeps today's behaviour: a single
// sighting is an ambiguous edge carrying its candidates.
func TestUnmatchedHops1340_AmbiguousUnchanged(t *testing.T) {
	base := time.Now().Add(-time.Hour)
	obs := []*StoreObs{u1340Obs(u1340Observer, "a4", -5, base)}
	g := BuildFromStore(ngTestStore(u1340Nodes(), []*StoreTx{ngMakeTx(1, 4, "", obs)}))
	nb := g.Neighbors(u1340Observer)
	if len(nb) != 1 {
		t.Fatalf("ambiguous hop: want 1 edge, got %d", len(nb))
	}
	e := nb[0]
	if !e.Ambiguous || len(e.Candidates) != 2 || e.Count != 1 || e.Prefix != "a4" {
		t.Fatalf("ambiguous edge changed: %+v", e)
	}
	// A resolved hop seen once is also an edge immediately.
	g = BuildFromStore(ngTestStore(u1340Nodes(), []*StoreTx{ngMakeTx(1, 4, "", []*StoreObs{u1340Obs(u1340Observer, "c0ffee", -5, base)})}))
	if nb := g.Neighbors(u1340Observer); len(nb) != 1 || nb[0].Ambiguous {
		t.Fatalf("resolved hop: want 1 resolved edge, got %+v", nb)
	}
}

// A flood of unique unmatched prefixes never grows the pending set past its
// cap, and a prefix that keeps recurring still promotes during the flood.
func TestUnmatchedHops1340_PendingBounded(t *testing.T) {
	g := NewNeighborGraph()
	lc := map[string]string{}
	ts := time.Now()
	n := 3 * unmatchedHopPendingCap
	for i := 0; i < n; i++ {
		hop := fmt.Sprintf("5%05x", i)
		g.upsertEdgeWithCandidates(u1340Observer, hop, nil, u1340Observer, nil, ts, lc, u1340NextRx())
		if i%1000 == 0 { // a real node heard regularly through the flood
			g.upsertEdgeWithCandidates(u1340Observer, "6abcde", nil, u1340Observer, nil, ts, lc, u1340NextRx())
		}
		if got := g.unmatched.len(); got > unmatchedHopPendingCap {
			t.Fatalf("pending set grew to %d after %d prefixes, cap %d", got, i+1, unmatchedHopPendingCap)
		}
	}
	if got := g.unmatched.len(); got != unmatchedHopPendingCap {
		t.Fatalf("pending set = %d, want full at cap %d", got, unmatchedHopPendingCap)
	}
	if len(g.edges) != 1 {
		t.Fatalf("want only the recurring prefix as an edge, got %d edges", len(g.edges))
	}
	if g.unmatched.evicted != n-unmatchedHopPendingCap {
		t.Fatalf("evicted = %d, want %d", g.unmatched.evicted, n-unmatchedHopPendingCap)
	}
}

// Eviction is first-in first-out, and a prefix that was promoted frees its
// slot: the next new prefix takes it without evicting anything.
func TestUnmatchedHops1340_EvictionOrderAndFreedSlot(t *testing.T) {
	g := NewNeighborGraph()
	lc := map[string]string{}
	ts := time.Now()
	add := func(hop string) {
		g.upsertEdgeWithCandidates(u1340Observer, hop, nil, u1340Observer, nil, ts, lc, u1340NextRx())
	}
	for i := 0; i < unmatchedHopMinSightings; i++ {
		add("6abcde")
	}
	if g.unmatched.len() != 0 || len(g.edges) != 1 {
		t.Fatalf("after %d sightings: pending=%d edges=%d", unmatchedHopMinSightings, g.unmatched.len(), len(g.edges))
	}
	for i := 0; i < unmatchedHopPendingCap; i++ {
		add(fmt.Sprintf("5%05x", i))
	}
	if g.unmatched.evicted != 0 || g.unmatched.len() != unmatchedHopPendingCap {
		t.Fatalf("filling the freed slot evicted %d (pending %d), want 0 evicted and a full set", g.unmatched.evicted, g.unmatched.len())
	}
	add("5fffff")
	if g.unmatched.evicted != 1 || g.unmatched.has("500000") || !g.unmatched.has("500001") || !g.unmatched.has("5fffff") {
		t.Fatalf("want the oldest prefix (500000) evicted only: evicted=%d", g.unmatched.evicted)
	}
	// Later sightings of a promoted prefix go straight to its edge.
	add("6abcde")
	if e := g.Neighbors(u1340Observer); len(e) != 1 || e[0].Count != unmatchedHopMinSightings+1 {
		t.Fatalf("promoted prefix lost a later sighting: %+v", e)
	}
}

// The pending set exists only during a build; a finished graph does not
// keep it alive in the published cache.
func TestUnmatchedHops1340_PendingReleasedAfterBuild(t *testing.T) {
	obs := []*StoreObs{u1340Obs(u1340Observer, "5abcde", -2, time.Now())}
	g := BuildFromStore(ngTestStore(u1340Nodes(), []*StoreTx{ngMakeTx(1, 4, "", obs)}))
	if g.unmatched != nil {
		t.Fatal("pending set kept on the published graph")
	}
}

// An observation without an observer id is not a second, independent
// observer: it cannot corroborate a prefix on its own.
func TestUnmatchedHops1340_EmptyObserverDoesNotCorroborate(t *testing.T) {
	g := NewNeighborGraph()
	lc := map[string]string{}
	ts := time.Now()
	g.upsertEdgeWithCandidates(u1340Real, "5abcde", nil, u1340Observer, nil, ts, lc, u1340NextRx())
	g.upsertEdgeWithCandidates(u1340Real, "5abcde", nil, "", nil, ts, lc, u1340NextRx())
	if len(g.edges) != 0 || !g.unmatched.has("5abcde") {
		t.Fatalf("an observer plus an empty observer promoted the prefix: edges=%d", len(g.edges))
	}
	g.upsertEdgeWithCandidates(u1340Real, "5abcde", nil, u1340Observer2, nil, ts, lc, u1340NextRx())
	if len(g.edges) != 1 {
		t.Fatalf("third sighting (second real observer) did not promote: edges=%d", len(g.edges))
	}
}

// A held sighting without SNR stays without SNR when it is replayed on
// promotion: it must not turn into a 0 dB sample (review F1).
func TestUnmatchedHops1340_ReplayKeepsMissingSNR(t *testing.T) {
	base := time.Now().Add(-time.Hour)
	at := func(m int) string { return base.Add(time.Duration(m) * time.Minute).UTC().Format(time.RFC3339) }
	obs := []*StoreObs{
		ngMakeObs(u1340Observer, `["5abcde"]`, at(0), nil),
		ngMakeObs(u1340Observer, `["5abcde"]`, at(1), ngFloatPtr(-7)),
		ngMakeObs(u1340Observer, `["5abcde"]`, at(2), nil),
	}
	got := u1340UnknownEdges(BuildFromStore(ngTestStore(u1340Nodes(), []*StoreTx{ngMakeTx(1, 4, "", obs)})))
	if len(got) != 1 {
		t.Fatalf("want 1 unknown edge, got %d", len(got))
	}
	if e := got[0]; e.Count != 3 || e.SNRCount != 1 || e.AvgSNR() != -7 {
		t.Fatalf("nil/-7/nil sightings: count=%d snrCount=%d avg=%v, want 3/1/-7", e.Count, e.SNRCount, e.AvgSNR())
	}

	// No SNR at all: the replayed edge has no SNR sample.
	for _, o := range obs {
		o.SNR = nil
	}
	got = u1340UnknownEdges(BuildFromStore(ngTestStore(u1340Nodes(), []*StoreTx{ngMakeTx(1, 4, "", obs)})))
	if len(got) != 1 || got[0].SNRCount != 0 || got[0].SNRSum != 0 {
		t.Fatalf("sightings without SNR gained SNR samples: %+v", got)
	}
}

// A 1-hop ADVERT feeds its one hop twice per reception (originator ↔
// path[0] and observer ↔ path[last]). That is one sighting, not two
// (review F2): 2 receptions by one observer stay held, the 3rd promotes,
// and both edges then carry every reception.
func TestUnmatchedHops1340_OneHopAdvertCountsOncePerReception(t *testing.T) {
	base := time.Now().Add(-time.Hour)
	advert := `{"pubKey":"` + u1340Real + `"}`
	build := func(n int) *NeighborGraph {
		var obs []*StoreObs
		for i := 0; i < n; i++ {
			obs = append(obs, ngMakeObs(u1340Observer, `["5f0001"]`, base.Add(time.Duration(i)*time.Minute).UTC().Format(time.RFC3339), nil))
		}
		return BuildFromStore(ngTestStore(u1340Nodes(), []*StoreTx{ngMakeTx(1, PayloadADVERT, advert, obs)}))
	}
	if got := u1340UnknownEdges(build(2)); len(got) != 0 {
		t.Fatalf("2 receptions of a 1-hop advert by one observer promoted: %+v", got[0])
	}
	g := build(3)
	got := u1340UnknownEdges(g)
	if len(got) != 2 {
		t.Fatalf("3 receptions: want 2 unknown edges (originator and observer), got %d", len(got))
	}
	for _, pk := range []string{u1340Real, u1340Observer} {
		nb := g.Neighbors(pk)
		if len(nb) != 1 || nb[0].Count != 3 || nb[0].Prefix != "5f0001" {
			t.Fatalf("%s: want one edge to 5f0001 with count 3, got %+v", pk[:8], nb)
		}
	}
}

// A caller that feeds one reception more upserts than the hold has room
// for promotes the prefix instead of overflowing the hold.
func TestUnmatchedHops1340_SameReceptionNeverOverflowsHold(t *testing.T) {
	g := NewNeighborGraph()
	lc := map[string]string{}
	rx := u1340NextRx()
	for i := 0; i < unmatchedHopMaxHeld; i++ {
		g.upsertEdgeWithCandidates(u1340Observer, "5abcde", nil, u1340Observer, nil, time.Now(), lc, rx)
	}
	if len(g.edges) != 0 {
		t.Fatalf("one reception promoted after %d upserts", unmatchedHopMaxHeld)
	}
	g.upsertEdgeWithCandidates(u1340Observer, "5abcde", nil, u1340Observer, nil, time.Now(), lc, rx)
	if e := g.Neighbors(u1340Observer); len(e) != 1 || e[0].Count != unmatchedHopMaxHeld+1 {
		t.Fatalf("full hold: want the prefix promoted with every upsert, got %+v", e)
	}
}

// A build that evicts held prefixes logs exactly one line with the count
// (review F3); a build that evicts nothing logs none.
func TestUnmatchedHops1340_EvictionLoggedOncePerBuild(t *testing.T) {
	var buf bytes.Buffer
	prev, flags := log.Writer(), log.Flags()
	log.SetOutput(&buf)
	t.Cleanup(func() { log.SetOutput(prev); log.SetFlags(flags) })

	lines := func() []string {
		var out []string
		for _, l := range strings.Split(buf.String(), "\n") {
			if strings.Contains(l, "unmatched hop prefixes evicted") {
				out = append(out, l)
			}
		}
		return out
	}
	build := func(n int) {
		ts := time.Now().Add(-time.Hour).UTC().Format(time.RFC3339)
		obs := make([]*StoreObs, n)
		for i := range obs {
			obs[i] = ngMakeObs(u1340Observer, fmt.Sprintf(`["5%05x"]`, i), ts, nil)
		}
		BuildFromStore(ngTestStore(u1340Nodes(), []*StoreTx{ngMakeTx(1, 4, "", obs)}))
	}

	build(unmatchedHopPendingCap)
	if got := lines(); len(got) != 0 {
		t.Fatalf("a build that evicted nothing logged: %q", got)
	}
	build(unmatchedHopPendingCap + 7)
	got := lines()
	if len(got) != 1 || !strings.Contains(got[0], "] 7 unmatched hop prefixes evicted") {
		t.Fatalf("want one eviction line with count 7, got %q", got)
	}
}
