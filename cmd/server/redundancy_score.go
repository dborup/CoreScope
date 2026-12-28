// Package main: redundancy axis of repeater usefulness score (issue #672,
// axis 4 of 4). The "Redundancy" signal measures how IRREPLACEABLE a node
// is — how much the mesh fragments if it disappears. Despite the name (it
// is the redundancy *of the surrounding network*, inverted), a HIGH score
// means LOW surrounding redundancy: the node is a cut vertex whose removal
// disconnects parts of the mesh — the classic "sole repeater bridging a
// valley". A score of 0 means the node is fully replaceable: alternate
// paths exist, so removing it disconnects no one.
//
// Definition: for node v, disconnectedPairs(v) = the number of node pairs
// that become unreachable from each other when v is removed from its
// connected component. If removing v splits its component (of N nodes,
// excluding v: S = N-1) into pieces of sizes p1, p2, …, then
//
//	disconnectedPairs(v) = (S² − Σ pᵢ²) / 2
//
// (every cross-piece pair is newly severed). For a non-cut vertex there is
// a single piece of size S, giving 0. Scores are normalized by the max
// observed so the single most-critical repeater is 1.0; if the mesh is
// 2-edge-connected (no cut vertices) every score is 0 — correct, nothing
// is irreplaceable.
//
// Efficiency: a single Tarjan articulation-point DFS (per connected
// component) computes every cut vertex AND the sizes of the pieces it
// separates in O(V + E) — no per-node removal + APSP. This is what makes
// the axis cheap enough to recompute on the same background cadence as the
// other three.
//
// The piece sizes come straight from the DFS: for a tree child c of v with
// low[c] ≥ disc[v], the subtree rooted at c (size[c] nodes) is cut off;
// the remaining nodes (still attached to v's parent / via back-edges) form
// one final "rest" piece. For the DFS root this condition holds for every
// child, correctly yielding one piece per child subtree.
package main

import (
	"math"
	"sort"
	"strings"
)

// redundancyMinWeight is the affinity-weight floor an edge must clear to count
// toward articulation structure (#1762 BLOCKER-2). Unlike the bridge/coverage
// axes — which keep every edge above bridgeMinWeightEpsilon (≈1e-9) and let the
// 1/weight distance down-weight flimsy ones — articulation analysis is binary:
// an edge either exists (and can hold a component together) or it does not.
// A single uncorroborated sighting would otherwise make a genuine cut vertex
// look redundant by "supplying" an alternate path that exists only on paper.
//
// The floor is the weight of exactly one such flimsy edge: a single fresh
// observation from a single observer, i.e.
//
//	Score   = min(1, Count/affinitySaturationCount)·decay = (1/100)·1
//	Conf    = max(1,|Observers|)/affinityObserverSaturation = 1/3
//	weight  = Score·Conf = (1/100)·(1/3) ≈ 0.00333
//
// (see NeighborEdge.Score / .Confidence). Requiring weight to EXCEED this means
// an edge must carry either more observations or more independent observers
// than a lone fresh sighting — i.e. real corroboration — before it can mask a
// cut vertex. Decayed-but-corroborated edges still clear it; lone fresh ones do
// not. This mirrors the same Score·Confidence signal the Bridge axis weights by.
//
// NOTE: this floor is derived from affinitySaturationCount and
// affinityObserverSaturation — re-evaluate it whenever either affinity-tuning
// constant changes, or the "one lone fresh sighting" threshold silently shifts
// (#1762 MINOR-13).
const redundancyMinWeight = (1.0 / float64(affinitySaturationCount)) / affinityObserverSaturation

// ComputeRedundancyScores returns a map pubkey → redundancy (criticality)
// score in [0, 1] over the undirected graph defined by `edges`. Connectivity
// (whether an edge exists), not the exact weight, drives articulation
// structure — but the edge must clear redundancyMinWeight first so a single
// uncorroborated sighting cannot fabricate an alternate path that masks a real
// cut vertex (#1762 BLOCKER-2). Keys are lowercase pubkeys.
//
// Self-loops, edges with a non-finite weight (NaN/±Inf — `w < x` is false for
// NaN, so it must be rejected explicitly), and edges below redundancyMinWeight
// are skipped. Pure (no global state, no locks); safe to call concurrently.
// The articulation structure is computeCutPieces, which #1036 M2 reads too.
func ComputeRedundancyScores(edges []BridgeEdge) map[string]float64 {
	pairs := make([][2]string, 0, len(edges))
	for _, e := range edges {
		w := e.Weight
		if math.IsNaN(w) || math.IsInf(w, 0) || w < redundancyMinWeight {
			continue
		}
		pairs = append(pairs, [2]string{strings.ToLower(strings.TrimSpace(e.A)), strings.ToLower(strings.TrimSpace(e.B))})
	}
	keys, adj := newCutGraph(pairs)
	if len(keys) == 0 {
		return map[string]float64{}
	}
	cp := computeCutPieces(keys, adj)

	disconnected := make(map[string]float64, len(keys))
	maxDP := 0.0
	for u := range keys {
		s := float64(cp.compSize(cp.comp[u]) - 1) // nodes in the component other than the removed one
		rest := s
		var sumSq float64
		for _, c := range cp.sep[u] { // the pieces, as pieceSizes gives them, without the slice
			ps := float64(cp.size[c])
			sumSq += ps * ps
			rest -= ps
		}
		sumSq += rest * rest
		dp := (s*s - sumSq) / 2.0
		if dp < 0 {
			dp = 0 // floating-point guard; algebraically dp ≥ 0
		}
		disconnected[keys[u]] = dp
		if dp > maxDP {
			maxDP = dp
		}
	}

	if maxDP > 0 {
		for k, v := range disconnected {
			disconnected[k] = v / maxDP
		}
	}
	return disconnected
}

// newCutGraph is the undirected graph of string pairs as node ids: keys
// sorted, adj[id] the sorted neighbour ids. Empty keys and self-loops are
// skipped and parallel edges are one edge. O(E log E).
func newCutGraph(pairs [][2]string) (keys []string, adj [][]int32) {
	ids := make(map[string]int32, len(pairs))
	for _, p := range pairs {
		if p[0] == "" || p[1] == "" || p[0] == p[1] {
			continue
		}
		for _, k := range p {
			if _, ok := ids[k]; !ok {
				ids[k] = 0
				keys = append(keys, k)
			}
		}
	}
	sort.Strings(keys)
	for i, k := range keys {
		ids[k] = int32(i)
	}
	adj = make([][]int32, len(keys))
	for _, p := range pairs {
		if p[0] == "" || p[1] == "" || p[0] == p[1] {
			continue
		}
		a, b := ids[p[0]], ids[p[1]]
		adj[a] = append(adj[a], b)
		adj[b] = append(adj[b], a)
	}
	for i, l := range adj {
		sort.Slice(l, func(x, y int) bool { return l[x] < l[y] })
		out := l[:0]
		for j, v := range l {
			if j == 0 || v != l[j-1] {
				out = append(out, v)
			}
		}
		adj[i] = out
	}
	return keys, adj
}

// cutPieces is the articulation structure of an undirected graph: its
// connected components and, for every cut vertex, the pieces its removal
// leaves. One Tarjan DFS, O(V + E); the DFS visits ids and neighbours in
// order, so the same graph always gives the same structure.
//
// Every DFS subtree is a contiguous run of `order` (a subtree is discovered
// before the DFS returns from its root), so a piece is kept as a range, not
// a copied node list: for a tree child c of v with low[c] ≥ disc[v], the
// subtree of c (order[pos[c] : pos[c]+size[c]]) is cut off by v; the rest of
// v's component (outside v's own subtree, and v's other child subtrees) is
// one more piece. For a DFS root every child is such a piece.
type cutPieces struct {
	keys  []string  // node id → key
	order []int32   // node ids in DFS discovery order, one component after another
	pos   []int32   // node id → index in order
	size  []int32   // node id → DFS subtree size
	comp  []int32   // node id → component
	comps []cutRun  // component → its run of order
	sep   [][]int32 // node id → the DFS children whose subtree its removal cuts off
	// counted[i] is how many of order[:i] count (countOnly); nil: all do.
	counted []int32
}

// countOnly makes every size, and so the largest component and the piece
// that stays, count only the nodes in accepts; cutOff visits only those. The
// other nodes still connect. O(V).
func (cp *cutPieces) countOnly(in func(u int32) bool) {
	cp.counted = make([]int32, len(cp.order)+1)
	for i, u := range cp.order {
		cp.counted[i+1] = cp.counted[i] + int32(btoi(in(u)))
	}
}

// count is how many nodes of order[start:end] count.
func (cp *cutPieces) count(start, end int32) int32 {
	if cp.counted == nil {
		return end - start
	}
	return cp.counted[end] - cp.counted[start]
}

// own is 1 when v itself counts, else 0.
func (cp *cutPieces) own(v int32) int32 { return cp.count(cp.pos[v], cp.pos[v]+1) }

// cutRun is a half-open range [start, end) of cutPieces.order.
type cutRun struct{ start, end int32 }

// computeCutPieces is the articulation structure of the graph newCutGraph
// made (adj sorted, no self-loops, no parallel edges).
func computeCutPieces(keys []string, adj [][]int32) *cutPieces {
	n := len(keys)
	cp := &cutPieces{keys: keys, order: make([]int32, 0, n), pos: make([]int32, n), size: make([]int32, n), comp: make([]int32, n), sep: make([][]int32, n)}
	disc := make([]int32, n) // DFS discovery time, 1-based (0 = unvisited)
	low := make([]int32, n)  // lowest disc reachable via subtree + one back-edge
	var timer int32

	// Recursive Tarjan. The depth is the longest DFS-tree path, which a
	// linear chain of N nodes makes N deep. Go grows the goroutine stack on
	// demand (TestCutPiecesLongChain runs 20,000 deep), and real mesh
	// components are low-diameter, not chains.
	var dfs func(u, parent int32)
	dfs = func(u, parent int32) {
		timer++
		disc[u], low[u] = timer, timer
		cp.pos[u] = int32(len(cp.order))
		cp.order = append(cp.order, u)
		cp.size[u] = 1
		for _, v := range adj[u] {
			if v == parent {
				continue // no parallel edges: the one tree edge back
			}
			if disc[v] == 0 {
				dfs(v, u)
				cp.size[u] += cp.size[v]
				if low[v] < low[u] {
					low[u] = low[v]
				}
				if low[v] >= disc[u] {
					cp.sep[u] = append(cp.sep[u], v)
				}
			} else if disc[v] < low[u] {
				low[u] = disc[v]
			}
		}
	}
	for r := 0; r < n; r++ {
		if disc[r] != 0 {
			continue
		}
		start := int32(len(cp.order))
		dfs(int32(r), -1)
		c := int32(len(cp.comps))
		cp.comps = append(cp.comps, cutRun{start, int32(len(cp.order))})
		for _, u := range cp.order[start:] {
			cp.comp[u] = c
		}
	}
	return cp
}

func (cp *cutPieces) compSize(c int32) int32 { return cp.count(cp.comps[c].start, cp.comps[c].end) }

// largestComp is the component with the most nodes; ties: the one holding
// the lowest id (components start at their lowest id, in id order).
func (cp *cutPieces) largestComp() int32 {
	best := int32(-1)
	for c := range cp.comps {
		if best < 0 || cp.compSize(int32(c)) > cp.compSize(best) {
			best = int32(c)
		}
	}
	return best
}

// isCut reports whether removing v splits its component (every node counted).
func (cp *cutPieces) isCut(v int32) bool {
	pieces, rest := cp.pieceSizes(v)
	return len(pieces)+btoi(rest > 0) > 1
}

func minInt32(a, b int32) int32 {
	if a < b {
		return a
	}
	return b
}

func btoi(b bool) int {
	if b {
		return 1
	}
	return 0
}

// pieceSizes is the sizes of the subtrees v's removal cuts off, and of the
// rest of its component (0 when nothing is left: v is a DFS root, alone).
func (cp *cutPieces) pieceSizes(v int32) (pieces []int32, rest int32) {
	pieces = make([]int32, len(cp.sep[v]))
	rest = cp.compSize(cp.comp[v]) - cp.own(v)
	for i, c := range cp.sep[v] {
		pieces[i] = cp.count(cp.pos[c], cp.pos[c]+cp.size[c])
		rest -= pieces[i]
	}
	return pieces, rest
}

// keep is the piece that stays when v is removed: the largest (ties: the
// one holding the lowest id). It is -1 for the rest of the component, or
// the index into sep[v] of a cut-off subtree.
func (cp *cutPieces) keep(v int32) int {
	pieces, rest := cp.pieceSizes(v)
	best, bestSize := -1, rest
	for i, s := range pieces {
		if s > bestSize || (s == bestSize && cp.minID(v, i) < cp.minID(v, best)) {
			best, bestSize = i, s
		}
	}
	return best
}

// minID is the lowest id in piece i of v (-1: the rest). Only for ties.
func (cp *cutPieces) minID(v int32, i int) int32 {
	lowest := int32(len(cp.keys))
	if i >= 0 {
		c := cp.sep[v][i]
		for _, u := range cp.order[cp.pos[c] : cp.pos[c]+cp.size[c]] {
			lowest = minInt32(lowest, u)
		}
		return lowest
	}
	cp.eachRest(v, func(u int32) { lowest = minInt32(lowest, u) })
	return lowest
}

// eachRest visits the rest piece of v: its component outside v's subtree,
// and v's child subtrees that its removal does not cut off.
func (cp *cutPieces) eachRest(v int32, visit func(int32)) {
	run := cp.comps[cp.comp[v]]
	from, to := cp.pos[v], cp.pos[v]+cp.size[v]
	for _, u := range cp.order[run.start:from] {
		visit(u)
	}
	for _, u := range cp.order[to:run.end] {
		visit(u)
	}
	// Inside v's subtree: everything but v and its cut-off subtrees.
	i := from + 1
	for _, c := range cp.sep[v] { // in discovery order, so in order of pos
		for _, u := range cp.order[i:cp.pos[c]] {
			visit(u)
		}
		i = cp.pos[c] + cp.size[c]
	}
	for _, u := range cp.order[i:to] {
		visit(u)
	}
}

// cutOffCount is how many nodes v's removal cuts off from the piece that
// stays (0 when v is no cut vertex).
func (cp *cutPieces) cutOffCount(v int32) int {
	k := cp.keep(v)
	pieces, rest := cp.pieceSizes(v)
	stays := rest
	if k >= 0 {
		stays = pieces[k]
	}
	return int(cp.compSize(cp.comp[v]) - cp.own(v) - stays)
}

// cutOff visits every node v's removal cuts off from the piece that stays.
// O(the nodes visited, or the component for the rare tie).
func (cp *cutPieces) cutOff(v int32, visit func(int32)) {
	if cp.counted != nil {
		all := visit
		visit = func(u int32) {
			if cp.own(u) == 1 {
				all(u)
			}
		}
	}
	k := cp.keep(v)
	for i, c := range cp.sep[v] {
		if i == k {
			continue
		}
		for _, u := range cp.order[cp.pos[c] : cp.pos[c]+cp.size[c]] {
			visit(u)
		}
	}
	if k >= 0 {
		cp.eachRest(v, visit)
	}
}
