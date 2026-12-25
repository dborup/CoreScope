package main

// #1036 M2 — the cut structure behind ComputeRedundancyScores: which nodes
// each cut vertex separates, checked against removing the node and walking
// what is left, on hand-made and random graphs.

import (
	"fmt"
	"math"
	"math/rand"
	"sort"
	"testing"
)

// cpGraph builds the int graph of string pairs through the shared helper.
func cpGraph(pairs ...[2]string) (*cutPieces, map[string]int32) {
	keys, adj := newCutGraph(pairs)
	cp := computeCutPieces(keys, adj)
	ids := make(map[string]int32, len(keys))
	for i, k := range keys {
		ids[k] = int32(i)
	}
	return cp, ids
}

// cutOffKeys is the sorted keys cp says v's removal cuts off.
func cutOffKeys(cp *cutPieces, v int32) []string {
	var out []string
	cp.cutOff(v, func(u int32) { out = append(out, cp.keys[u]) })
	sort.Strings(out)
	return out
}

func cpSameKeys(a, b []string) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}

func TestCutPiecesChain(t *testing.T) {
	// a-b-c-d-e-f-g: removing c leaves {a,b} and {d,e,f,g}; the larger
	// piece stays, so {a,b} is cut off.
	cp, id := cpGraph([2]string{"a", "b"}, [2]string{"b", "c"}, [2]string{"c", "d"}, [2]string{"d", "e"}, [2]string{"e", "f"}, [2]string{"f", "g"})
	if got := cutOffKeys(cp, id["c"]); !cpSameKeys(got, []string{"a", "b"}) {
		t.Errorf("c cuts off %v, want [a b]", got)
	}
	if got := cutOffKeys(cp, id["e"]); !cpSameKeys(got, []string{"f", "g"}) {
		t.Errorf("e cuts off %v, want [f g]", got)
	}
	if cp.isCut(id["a"]) || cp.cutOffCount(id["a"]) != 0 || len(cutOffKeys(cp, id["a"])) != 0 {
		t.Error("an end of the chain cuts nothing off")
	}
	// Equal pieces: the one holding the lowest key stays.
	cp2, id2 := cpGraph([2]string{"a", "b"}, [2]string{"b", "c"}, [2]string{"c", "d"}, [2]string{"d", "e"})
	if got := cutOffKeys(cp2, id2["c"]); !cpSameKeys(got, []string{"d", "e"}) {
		t.Errorf("tie: c cuts off %v, want [d e]", got)
	}
	// The same rule when the cut is where the search starts (the lowest
	// key of all): {b,d} holds the lowest key left, so {c,e} is cut off.
	cp3, id3 := cpGraph([2]string{"a", "c"}, [2]string{"c", "e"}, [2]string{"a", "d"}, [2]string{"d", "b"})
	if got := cutOffKeys(cp3, id3["a"]); !cpSameKeys(got, []string{"c", "e"}) {
		t.Errorf("tie at the start: a cuts off %v, want [c e]", got)
	}
}

func TestCutPiecesRingHasNoCut(t *testing.T) {
	cp, _ := cpGraph([2]string{"a", "b"}, [2]string{"b", "c"}, [2]string{"c", "d"}, [2]string{"d", "a"})
	for v := range cp.keys {
		if cp.isCut(int32(v)) || cp.cutOffCount(int32(v)) != 0 {
			t.Errorf("%s is a cut in a ring", cp.keys[v])
		}
	}
}

func TestCutPiecesComponents(t *testing.T) {
	// {a,b,c} and {x,y}: two networks; the larger is the main one.
	cp, id := cpGraph([2]string{"x", "y"}, [2]string{"a", "b"}, [2]string{"b", "c"})
	m := cp.largestComp()
	if cp.comp[id["a"]] != m || cp.comp[id["x"]] == m || len(cp.comps) != 2 {
		t.Fatalf("main = %d, comps %+v", m, cp.comps)
	}
	if cp.compSize(cp.comp[id["x"]]) != 2 || cp.compSize(m) != 3 {
		t.Error("component sizes")
	}
	// Equal networks: the one holding the lowest key is the main one.
	cp2, id2 := cpGraph([2]string{"x", "y"}, [2]string{"b", "c"})
	if cp2.comp[id2["b"]] != cp2.largestComp() {
		t.Error("tie: the network with the lowest key is not the main one")
	}
}

// Self-loops and parallel edges change nothing.
func TestCutPiecesSelfLoopsAndParallelEdges(t *testing.T) {
	cp, id := cpGraph([2]string{"a", "b"}, [2]string{"b", "a"}, [2]string{"b", "b"}, [2]string{"b", "c"}, [2]string{"c", "d"})
	if len(cp.keys) != 4 {
		t.Fatalf("keys = %v", cp.keys)
	}
	if got := cutOffKeys(cp, id["c"]); !cpSameKeys(got, []string{"d"}) {
		t.Errorf("c cuts off %v, want [d]", got)
	}
}

// bruteCut removes v and walks its component: the piece sizes, and the
// nodes outside the piece that stays (largest; ties: the lowest key).
func bruteCut(keys []string, adj [][]int32, v int32) (sizes []int, cut []string) {
	seen := make([]bool, len(keys))
	seen[v] = true
	type piece struct {
		nodes []int32
		min   int32
	}
	var pieces []piece
	for _, s := range adj[v] {
		if seen[s] {
			continue
		}
		p := piece{min: s}
		stack := []int32{s}
		seen[s] = true
		for len(stack) > 0 {
			u := stack[len(stack)-1]
			stack = stack[:len(stack)-1]
			p.nodes = append(p.nodes, u)
			if u < p.min {
				p.min = u
			}
			for _, w := range adj[u] {
				if !seen[w] {
					seen[w] = true
					stack = append(stack, w)
				}
			}
		}
		pieces = append(pieces, p)
	}
	keep := -1
	for i, p := range pieces {
		sizes = append(sizes, len(p.nodes))
		if keep < 0 || len(p.nodes) > len(pieces[keep].nodes) || (len(p.nodes) == len(pieces[keep].nodes) && p.min < pieces[keep].min) {
			keep = i
		}
	}
	for i, p := range pieces {
		if i == keep {
			continue
		}
		for _, u := range p.nodes {
			cut = append(cut, keys[u])
		}
	}
	sort.Ints(sizes)
	sort.Strings(cut)
	return sizes, cut
}

func randomPairs(r *rand.Rand, n, e int) [][2]string {
	pairs := make([][2]string, 0, e)
	for i := 0; i < e; i++ {
		a := r.Intn(n)
		b := a + r.Intn(5) - 2 // mostly local: chains, small rings, cut vertices
		if r.Intn(6) == 0 {
			b = r.Intn(n)
		}
		if b < 0 || b >= n {
			continue
		}
		pairs = append(pairs, [2]string{fmt.Sprintf("n%03d", a), fmt.Sprintf("n%03d", b)})
	}
	return pairs
}

// Every node of random graphs (several networks, self-loops, parallel
// edges): the pieces and the cut-off nodes equal removing it and walking.
func TestCutPiecesMatchRemoval(t *testing.T) {
	r := rand.New(rand.NewSource(1036))
	for round := 0; round < 60; round++ {
		n := 5 + r.Intn(60)
		keys, adj := newCutGraph(randomPairs(r, n, n+r.Intn(n)))
		cp := computeCutPieces(keys, adj)
		for v := range keys {
			wantSizes, wantCut := bruteCut(keys, adj, int32(v))
			pieces, rest := cp.pieceSizes(int32(v))
			var got []int
			for _, p := range pieces {
				got = append(got, int(p))
			}
			if rest > 0 {
				got = append(got, int(rest))
			}
			sort.Ints(got)
			if fmt.Sprint(got) != fmt.Sprint(wantSizes) {
				t.Fatalf("round %d node %s: pieces %v, removal gives %v", round, keys[v], got, wantSizes)
			}
			if c := cutOffKeys(cp, int32(v)); !cpSameKeys(c, wantCut) {
				t.Fatalf("round %d node %s: cuts off %v, removal gives %v", round, keys[v], c, wantCut)
			}
			if cp.cutOffCount(int32(v)) != len(wantCut) {
				t.Fatalf("round %d node %s: cutOffCount %d, want %d", round, keys[v], cp.cutOffCount(int32(v)), len(wantCut))
			}
			if cp.isCut(int32(v)) != (len(wantSizes) > 1) {
				t.Fatalf("round %d node %s: isCut %v with pieces %v", round, keys[v], cp.isCut(int32(v)), wantSizes)
			}
		}
	}
}

// ComputeRedundancyScores reads the same pieces: its scores equal the
// disconnected pairs of removing each node and walking, normalised.
func TestComputeRedundancyScoresMatchRemoval(t *testing.T) {
	r := rand.New(rand.NewSource(1037))
	for round := 0; round < 40; round++ {
		n := 5 + r.Intn(50)
		pairs := randomPairs(r, n, n+r.Intn(n))
		edges := make([]BridgeEdge, len(pairs))
		for i, p := range pairs {
			edges[i] = BridgeEdge{A: p[0], B: p[1], Weight: 1}
		}
		keys, adj := newCutGraph(pairs)
		want := map[string]float64{}
		max := 0.0
		for v := range keys {
			sizes, _ := bruteCut(keys, adj, int32(v))
			s, sq := 0.0, 0.0
			for _, p := range sizes {
				s += float64(p)
				sq += float64(p) * float64(p)
			}
			dp := (s*s - sq) / 2
			want[keys[v]] = dp
			if dp > max {
				max = dp
			}
		}
		got := ComputeRedundancyScores(edges)
		if len(got) != len(want) {
			t.Fatalf("round %d: %d scores, want %d", round, len(got), len(want))
		}
		for k, dp := range want {
			w := dp
			if max > 0 {
				w = dp / max
			}
			if math.Abs(got[k]-w) > 1e-9 {
				t.Fatalf("round %d node %s: score %v, want %v", round, k, got[k], w)
			}
		}
	}
}

// A 20,000-node chain: the DFS keeps going (no stack overflow) and the
// middle node cuts off half.
func TestCutPiecesLongChain(t *testing.T) {
	const n = 20000
	pairs := make([][2]string, n-1)
	for i := range pairs {
		pairs[i] = [2]string{fmt.Sprintf("%06d", i), fmt.Sprintf("%06d", i+1)}
	}
	keys, adj := newCutGraph(pairs)
	cp := computeCutPieces(keys, adj)
	if got := cp.cutOffCount(n / 2); got != n/2-1 {
		t.Errorf("the middle node cuts off %d, want %d", got, n/2-1)
	}
}

// redundancyEdges is a synthetic graph like the live neighbour graph:
// n nodes, e edges between nearby ones.
func redundancyEdges(n, e int) []BridgeEdge {
	r := rand.New(rand.NewSource(42))
	edges := make([]BridgeEdge, 0, e)
	for len(edges) < e {
		a := r.Intn(n)
		b := (a + 1 + r.Intn(40)) % n
		edges = append(edges, BridgeEdge{A: fmt.Sprintf("%064x", a), B: fmt.Sprintf("%064x", b), Weight: 0.01 + r.Float64()})
	}
	return edges
}

func BenchmarkComputeRedundancyScores1x(b *testing.B) {
	edges := redundancyEdges(1684, 4875)
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		ComputeRedundancyScores(edges)
	}
}

func BenchmarkComputeRedundancyScores10x(b *testing.B) {
	edges := redundancyEdges(16840, 48750)
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		ComputeRedundancyScores(edges)
	}
}
