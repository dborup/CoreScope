package main

import (
	"fmt"
	"math/rand"
	"testing"
	"time"
)

// bench1340Store builds a realistic store for the #1340 M1 rebuild benchmark:
// 2,000 repeaters, 100 observers, 30,000 flood transmissions with 5
// observations each (150,000 receptions) over 1-, 2- and 3-byte paths. 1 %
// of receptions carry a corrupted last hop that matches no node, as on
// production, and one noisy observer adds another 2,000 such receptions.
// It uses only symbols that also exist before M1, so the same file times
// both builders.
func bench1340Store() (*PacketStore, int) {
	rng := rand.New(rand.NewSource(1340))
	randKey := func() string {
		b := make([]byte, 32)
		rng.Read(b)
		return fmt.Sprintf("%x", b)
	}
	nodes := make([]nodeInfo, 2000)
	for i := range nodes {
		nodes[i] = nodeInfo{PublicKey: randKey(), Name: fmt.Sprintf("R%d", i), Role: "repeater"}
	}
	observers := make([]string, 100)
	for i := range observers {
		observers[i] = nodes[i].PublicKey
	}
	noisy := observers[0]
	hop := func(pk string) string { return pk[:2*(1+rng.Intn(3))] }
	corrupt := 0
	noise := func() string {
		corrupt++
		return fmt.Sprintf("%06x", rng.Intn(1<<24))
	}
	base := time.Now().Add(-48 * time.Hour)
	const txs = 30000
	packets := make([]*StoreTx, 0, txs)
	for i := 0; i < txs; i++ {
		ts := base.Add(time.Duration(i) * 5 * time.Second).UTC().Format(time.RFC3339)
		obs := make([]*StoreObs, 5)
		for j := range obs {
			n := 1 + rng.Intn(4)
			path := `[`
			for k := 0; k < n; k++ {
				h := hop(nodes[rng.Intn(len(nodes))].PublicKey)
				if k == n-1 && rng.Intn(100) == 0 {
					h = noise()
				}
				if k > 0 {
					path += ","
				}
				path += `"` + h + `"`
			}
			path += `]`
			obs[j] = ngMakeObs(observers[rng.Intn(len(observers))], path, ts, ngFloatPtr(float64(-rng.Intn(15))))
		}
		if i%15 == 0 {
			obs = append(obs, ngMakeObs(noisy, `["`+noise()+`"]`, ts, ngFloatPtr(-14)))
		}
		packets = append(packets, ngMakeTx(i+1, 5, "", obs))
	}
	return ngTestStore(nodes, packets), corrupt
}

func bench1340UnknownEdges(g *NeighborGraph) int {
	n := 0
	for _, e := range g.AllEdges() {
		if e.Ambiguous && len(e.Candidates) == 0 {
			n++
		}
	}
	return n
}

// BenchmarkNeighborGraphBuildUnmatched1340 times a full neighbour-graph
// rebuild and reports how many unknown-node edges it produced.
func BenchmarkNeighborGraphBuildUnmatched1340(b *testing.B) {
	store, corrupt := bench1340Store()
	b.ReportAllocs()
	b.ResetTimer()
	var g *NeighborGraph
	for i := 0; i < b.N; i++ {
		g = BuildFromStoreWithOptions(store, BuildOptions{MaxEdgeKm: DefaultMaxEdgeKm})
	}
	b.StopTimer()
	b.ReportMetric(float64(bench1340UnknownEdges(g)), "unknown-edges")
	b.ReportMetric(float64(len(g.AllEdges())), "edges")
	b.ReportMetric(float64(corrupt), "corrupt-hops")
}
