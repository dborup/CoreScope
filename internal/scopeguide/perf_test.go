package scopeguide

import (
	"encoding/json"
	"os"
	"runtime"
	"testing"
	"time"
)

// nodesForPerf is 5,000 positions cycled from the conformance points, each
// with the postnummer meshguide reports there (or 8000 when none).
func nodesForPerf(t testing.TB) []struct {
	lat, lon float64
	code     string
} {
	b, err := os.ReadFile("testdata/conformance.json")
	if err != nil {
		t.Fatal(err)
	}
	var doc struct {
		Points []conformancePoint `json:"points"`
	}
	if err := json.Unmarshal(b, &doc); err != nil {
		t.Fatal(err)
	}
	out := make([]struct {
		lat, lon float64
		code     string
	}, 5000)
	for i := range out {
		p := doc.Points[i%len(doc.Points)]
		code := "8000"
		for _, h := range p.Hits {
			if m := postalKey.FindStringSubmatch(h); m != nil {
				code = m[1]
			}
		}
		out[i].lat, out[i].lon, out[i].code = p.Lat, p.Lon, code
	}
	return out
}

func runAll(g *Guide, nodes []struct {
	lat, lon float64
	code     string
}) int {
	n := 0
	for _, x := range nodes {
		r := g.Recommend(x.lat, x.lon, x.code)
		v := g.Compare(r, Node{Role: "repeater", DefaultScope: "#dk", ConfiguredReported: true, Configured: "*,#dk,#eu,#dk-fyn,#dk-kb"})
		n += len(v.List.NotListed)
	}
	return n
}

// Recommend + Compare for 5,000 nodes stays well inside the M0 budget
// (< 20 ms, asserted outside -race). The lookup is a map hit for the
// postnummer plus a bbox-prefiltered hit test over the ~40 region polygons:
// constant in the node count.
func TestRecommendCompare5kWithinBudget(t *testing.T) {
	if raceEnabled {
		t.Skip("timing is meaningless under -race")
	}
	g := mustGuide(t)
	nodes := nodesForPerf(t)
	runAll(g, nodes) // warm
	best := time.Duration(1 << 62)
	for i := 0; i < 5; i++ {
		start := time.Now()
		runAll(g, nodes)
		if d := time.Since(start); d < best {
			best = d
		}
	}
	t.Logf("5000 nodes: Recommend+Compare %v (best of 5)", best)
	if best > 20*time.Millisecond {
		t.Errorf("5000 nodes took %v, budget 20ms", best)
	}
}

// The parsed table and region polygons are bounded: measured heap after a
// fresh parse of the embedded assets.
func TestGuideMemoryBounded(t *testing.T) {
	var before, after runtime.MemStats
	runtime.GC()
	runtime.ReadMemStats(&before)
	g, err := parse(tableJSON, regionsJSON)
	if err != nil {
		t.Fatal(err)
	}
	runtime.GC()
	runtime.ReadMemStats(&after)
	used := int64(after.HeapAlloc) - int64(before.HeapAlloc)
	runtime.KeepAlive(g)
	t.Logf("guide heap: %d bytes (%d postnumre, %d aliases, %d regions, %d universe)", used, len(g.rows), len(g.alias), len(g.regions), len(g.universe))
	if used > 1<<20 {
		t.Errorf("guide holds %d bytes, bound 1 MiB", used)
	}
}

func BenchmarkRecommend(b *testing.B) {
	g := mustGuide(b)
	nodes := nodesForPerf(b)
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		x := nodes[i%len(nodes)]
		g.Recommend(x.lat, x.lon, x.code)
	}
}

func BenchmarkRecommendCompare5k(b *testing.B) {
	g := mustGuide(b)
	nodes := nodesForPerf(b)
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		runAll(g, nodes)
	}
}
