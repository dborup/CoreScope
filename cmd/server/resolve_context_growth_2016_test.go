package main

import (
	"fmt"
	"testing"
	"time"
)

// #2016: tier 1 of resolveWithContext read every edge of every context node
// to find the few that end at a candidate, so one call cost the sum of the
// context nodes' degrees. A busy repeater's degree grows with the store
// (more packets, more distinct neighbours), and the analytics topology pass
// passes every node of the window as context, so the pass grew faster than
// the packets and held the store's read lock for it. The tests count the
// edges tier 1 reads (NeighborGraph.tier1EdgeReads), not the clock.

// tier1GrowthFixture: ambiguous prefix "ab" held by two repeaters; nCtx
// context nodes, each with degree neighbours that are not candidates, and
// context node 0 with a strong edge to the first candidate.
func tier1GrowthFixture(nCtx, degree int) (*prefixMap, *NeighborGraph, []string, string) {
	cands := []string{"ab00000000000000000000000000000000000000000000000000000000000001",
		"ab00000000000000000000000000000000000000000000000000000000000002"}
	nodes := []nodeInfo{{PublicKey: cands[0], Role: "repeater"}, {PublicKey: cands[1], Role: "repeater"}}
	ctx := make([]string, nCtx)
	for i := range ctx {
		ctx[i] = fmt.Sprintf("c%063x", i+1)
		nodes = append(nodes, nodeInfo{PublicKey: ctx[i], Role: "repeater"})
	}
	pm := buildPrefixMap(nodes)
	g := NewNeighborGraph()
	now := time.Now()
	add := func(a, b string, count int, observers ...string) {
		obs := map[string]bool{}
		for _, o := range observers {
			obs[o] = true
		}
		key := makeEdgeKey(a, b)
		e := &NeighborEdge{NodeA: key.A, NodeB: key.B, Count: count, FirstSeen: now.Add(-time.Hour), LastSeen: now, Observers: obs}
		g.edges[key] = e
		g.byNode[key.A] = append(g.byNode[key.A], e)
		g.byNode[key.B] = append(g.byNode[key.B], e)
	}
	for i, c := range ctx {
		for j := 0; j < degree; j++ {
			add(c, fmt.Sprintf("d%031x%032x", i+1, j+1), 5, "o1")
		}
	}
	add(ctx[0], cands[0], 20, "o1", "o2", "o3")
	return pm, g, ctx, cands[0]
}

func tier1Reads(t *testing.T, nCtx, degree int) int64 {
	t.Helper()
	pm, g, ctx, want := tier1GrowthFixture(nCtx, degree)
	got, method, _ := pm.resolveWithContext("ab", ctx, g)
	if got == nil || got.PublicKey != want || method != "neighbor_affinity" {
		t.Fatalf("nCtx=%d degree=%d: got %v via %q, want %s via neighbor_affinity", nCtx, degree, got, method, want)
	}
	return g.tier1EdgeReads.Load()
}

// One busy context node: tier 1's reads must not grow with its degree.
func TestResolveWithContextTier1ReadsIgnoreDegree2016(t *testing.T) {
	small := tier1Reads(t, 1, 100)
	large := tier1Reads(t, 1, 10000)
	if large != small {
		t.Fatalf("tier-1 edge reads grew with the context node's degree: %d at degree 100, %d at degree 10000", small, large)
	}
	if large > 2 { // one context node × two candidates
		t.Fatalf("tier-1 edge reads = %d, want at most 2 (context nodes × candidates)", large)
	}
}

// The topology shape: many context nodes, each with many neighbours. Reads
// are bounded by context nodes × candidates, whatever the degrees.
func TestResolveWithContextTier1ReadsBoundedByContextTimesCandidates2016(t *testing.T) {
	const nCtx = 300
	reads := tier1Reads(t, nCtx, 200)
	if reads > nCtx*2 {
		t.Fatalf("tier-1 edge reads = %d for %d context nodes of degree 200, want at most %d", reads, nCtx, nCtx*2)
	}
}

// The edge that decides may belong to any context node, not only the first.
func TestResolveWithContextTier1UsesEveryContextNode2016(t *testing.T) {
	pm, g, ctx, want := tier1GrowthFixture(3, 5)
	last := []string{ctx[2], ctx[1], ctx[0]} // the strong edge is ctx[0]'s
	got, method, _ := pm.resolveWithContext("ab", last, g)
	if got == nil || got.PublicKey != want || method != "neighbor_affinity" {
		t.Fatalf("got %v via %q, want %s via neighbor_affinity: only the last context node knows the candidate", got, method, want)
	}
}

// A pubkey listed twice among the candidates is scored once (at its last
// index). Scored twice, it would be its own runner-up and never win.
func TestResolveWithContextTier1ScoresAPubkeyOnce2016(t *testing.T) {
	pm, g, ctx, want := tier1GrowthFixture(1, 5)
	pm.m["ab"] = append(pm.m["ab"], pm.m["ab"][0])
	if n := len(pm.m["ab"]); n != 3 || pm.m["ab"][2].PublicKey != want {
		t.Fatalf("fixture: %d candidates, want the first one listed twice", n)
	}
	got, method, _ := pm.resolveWithContext("ab", ctx, g)
	if got == nil || got.PublicKey != want || method != "neighbor_affinity" {
		t.Fatalf("got %v via %q, want %s via neighbor_affinity", got, method, want)
	}
}
