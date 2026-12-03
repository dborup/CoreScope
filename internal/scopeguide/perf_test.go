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

// Recommend + Compare for 5,000 nodes: the M0 budget is 20 ms. Shared CI
// runners measured 6x slower than a dev machine (23 ms vs 3.8 ms on the
// first CI run of #1035 M1), so, like the share-card renderers, the target
// is logged and only the limit fails (asserted outside -race). The lookup
// is a map hit for the postnummer plus a bbox-prefiltered hit test over the
// ~40 region polygons: constant in the node count. The load-independent
// half of the proof is TestRecommendCompareAllocs.
const (
	perfTarget5k = 20 * time.Millisecond
	perfLimit5k  = 100 * time.Millisecond
)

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
	t.Logf("5000 nodes: Recommend+Compare %v (best of 5; target %v, limit %v)", best, perfTarget5k, perfLimit5k)
	if best > perfTarget5k {
		t.Logf("over the %v target (limit %v)", perfTarget5k, perfLimit5k)
	}
	if best > perfLimit5k {
		t.Errorf("5000 nodes took %v, limit %v", best, perfLimit5k)
	}
}

// Allocations per call are fixed and small, whatever the machine: Recommend
// does not rebuild anything per call, and Compare builds no per-node sets.
func TestRecommendCompareAllocs(t *testing.T) {
	g := mustGuide(t)
	rec := g.Recommend(55.3959, 10.3883, "5000") // Odense: 12 scopes
	n := Node{Role: "repeater", DefaultScope: "#dk", ConfiguredReported: true, Configured: "*,#dk,#eu,#dk-fyn,#dk-kb"}
	r := testing.AllocsPerRun(200, func() { g.Recommend(55.3959, 10.3883, "5000") })
	c := testing.AllocsPerRun(200, func() { g.Compare(rec, n) })
	t.Logf("allocs per call: Recommend %.0f, Compare %.0f", r, c)
	if r > 6 || c > 16 {
		t.Errorf("allocs per call: Recommend %.0f (max 6), Compare %.0f (max 16)", r, c)
	}
}

// The postnummer lookup is O(1): looking up every row costs about as much
// per call as a lookup in a one-entry map, measured in the same process so
// the runner's speed cancels out. A scan over the 605 rows is ~100x that.
func TestPostnummerLookupConstantTime(t *testing.T) {
	if raceEnabled {
		t.Skip("timing is meaningless under -race")
	}
	g := mustGuide(t)
	codes := make([]string, 0, len(g.rows)+len(g.alias))
	for c := range g.rows {
		codes = append(codes, c)
	}
	for c := range g.alias {
		codes = append(codes, c)
	}
	one := map[string]*Postnummer{"5000": g.rows["5000"]}
	const rounds = 200
	measure := func(f func(string)) time.Duration {
		best := time.Duration(1 << 62)
		for k := 0; k < 5; k++ {
			start := time.Now()
			for r := 0; r < rounds; r++ {
				for _, c := range codes {
					f(c)
				}
			}
			if d := time.Since(start); d < best {
				best = d
			}
		}
		return best
	}
	var sink int
	lookup := measure(func(c string) {
		if p, ok := g.Postnummer(c); ok {
			sink += len(p.Postal)
		}
	})
	base := measure(func(c string) {
		if p, ok := one[c]; ok {
			sink += len(p.Postal)
		}
	})
	ratio := float64(lookup) / float64(base)
	t.Logf("Postnummer lookup: %.1fx a one-entry map lookup (%d codes x %d)", ratio, len(codes), rounds)
	if ratio > 10 {
		t.Errorf("Postnummer lookup costs %.1fx a one-entry map lookup; want O(1) (< 10x)", ratio)
	}
	_ = sink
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
