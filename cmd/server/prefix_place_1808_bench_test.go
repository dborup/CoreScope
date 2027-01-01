package main

// #1808 M1: the cost of one answer and of the index at 2,000 repeaters.
//
// The 2,000 repeaters are the E2E fixture's 168, topped up with copies
// jittered by about 2 km that keep the first two key bytes of their
// source (so the habit of shared first bytes stays in), and 151 of them
// with no position, the share the live network has. The neighbour graph is
// the fixture's. Deterministic.

import (
	"database/sql"
	"fmt"
	"math/rand/v2"
	"path/filepath"
	"sort"
	"testing"
	"time"
)

func prefixFixture2000(tb testing.TB) prefixIndexInput {
	tb.Helper()
	path, _ := filepath.Abs(filepath.Join("..", "..", "test-fixtures", "e2e-fixture.db"))
	db, err := sql.Open("sqlite", "file:"+path+"?mode=ro")
	if err != nil {
		tb.Fatal(err)
	}
	defer db.Close()
	rows, err := db.Query(`SELECT public_key, COALESCE(name, ''), COALESCE(lat, 0), COALESCE(lon, 0) FROM nodes WHERE role = 'repeater' ORDER BY public_key`)
	if err != nil {
		tb.Fatal(err)
	}
	var seeds []prefixSource
	for rows.Next() {
		var s prefixSource
		if err := rows.Scan(&s.Key, &s.Name, &s.Lat, &s.Lon); err != nil {
			tb.Fatal(err)
		}
		s.HasPos, s.Listed = isValidNodePosition(s.Lat, s.Lon), true
		seeds = append(seeds, s)
	}
	rows.Close()
	var edges []GraphEdge
	erows, err := db.Query(`SELECT node_a, node_b FROM neighbor_edges`)
	if err != nil {
		tb.Fatal(err)
	}
	for erows.Next() {
		var e GraphEdge
		if err := erows.Scan(&e.Source, &e.Target); err != nil {
			tb.Fatal(err)
		}
		edges = append(edges, e)
	}
	erows.Close()
	var positioned []prefixSource
	for _, s := range seeds {
		if s.HasPos {
			positioned = append(positioned, s)
		}
	}
	rng := rand.New(rand.NewPCG(1808, 2000))
	out := append([]prefixSource(nil), seeds...)
	noPos := 0
	for _, s := range seeds {
		if !s.HasPos {
			noPos++
		}
	}
	for i := 0; len(out) < 2000; i++ {
		src := positioned[rng.IntN(len(positioned))]
		key := src.Key[:4] + fmt.Sprintf("%060x", rng.Uint64())[:60]
		c := prefixSource{Key: key, Name: fmt.Sprintf("copy-%d", i), Listed: true}
		if noPos < 151 && i%12 == 0 {
			noPos++
		} else {
			c.Lat = src.Lat + (rng.Float64()-0.5)*0.036
			c.Lon = src.Lon + (rng.Float64()-0.5)*0.06
			c.HasPos = true
		}
		out = append(out, c)
	}
	return prefixIndexInput{Repeaters: out, Edges: edges, HasGraph: true}
}

// densestPoint is the repeater position with the most repeaters within
// 50 km: the costliest place to answer.
func densestPoint1808(in prefixIndexInput) [2]float64 {
	best, bestN := [2]float64{}, -1
	for i, a := range in.Repeaters {
		if !a.HasPos || i%10 != 0 {
			continue
		}
		n := 0
		for _, b := range in.Repeaters {
			if b.HasPos && haversineKm(a.Lat, a.Lon, b.Lat, b.Lon) <= 50 {
				n++
			}
		}
		if n > bestN {
			best, bestN = [2]float64{a.Lat, a.Lon}, n
		}
	}
	return best
}

func BenchmarkPrefixIndexBuild2000(b *testing.B) {
	in := prefixFixture2000(b)
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		buildPrefixIndex(in)
	}
}

// One suggest answer with no cache: classify (a distance pass over every
// repeater) and five suggestions.
func BenchmarkPrefixSuggest2000(b *testing.B) {
	in := prefixFixture2000(b)
	ix := buildPrefixIndex(in)
	pt := densestPoint1808(in)
	q := prefixQuery{pos: &pt, reachKm: 50, self: -1}
	rng := rand.New(rand.NewPCG(1, 2))
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		cls := ix.classify(q)
		ix.suggest(q, cls, 2, 5, "", rng.IntN)
	}
}

// One check answer with no cache (a key: three sizes).
func BenchmarkPrefixCheck2000(b *testing.B) {
	in := prefixFixture2000(b)
	ix := buildPrefixIndex(in)
	pt := densestPoint1808(in)
	q := prefixQuery{pos: &pt, reachKm: 50, self: -1}
	key := in.Repeaters[7].Key
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		ix.classify(q)
		for bb := 1; bb <= 3; bb++ {
			ix.check(q, key[:2*bb], bb, key)
		}
	}
}

// The whole request through the router, a new place each time (no cache
// hit), over a server whose node snapshot holds the 2,000 repeaters.
func BenchmarkPrefixSuggestHTTP2000(b *testing.B) {
	in := prefixFixture2000(b)
	var rows []row1808
	for _, s := range in.Repeaters {
		rows = append(rows, pubRow1808(s))
	}
	e := newEnv1808(b, nil, rows, in.Edges)
	pt := densestPoint1808(in)
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		u := fmt.Sprintf("/api/prefix/suggest?at=%.3f,%.3f", pt[0]+float64(i%500)*0.001, pt[1]+float64(i/500%500)*0.001)
		if w := e.get(b, u); w.Code != 200 {
			b.Fatalf("%d %s", w.Code, w.Body.String())
		}
	}
}

// The plan's budget: one answer stays under 2 ms at 2,000 repeaters (race
// detector off; it slows this code many times over).
func TestPrefixAnswerBudget2000_1808(t *testing.T) {
	if raceBuild {
		t.Skip("timing budget is measured without -race")
	}
	in := prefixFixture2000(t)
	if len(in.Repeaters) != 2000 {
		t.Fatalf("%d repeaters", len(in.Repeaters))
	}
	ix := buildPrefixIndex(in)
	pt := densestPoint1808(in)
	q := prefixQuery{pos: &pt, reachKm: 50, self: -1}
	rng := rand.New(rand.NewPCG(3, 4))
	var d []time.Duration
	for i := 0; i < 41; i++ {
		t0 := time.Now()
		cls := ix.classify(q)
		ix.suggest(q, cls, 2, 5, "", rng.IntN)
		d = append(d, time.Since(t0))
	}
	sort.Slice(d, func(i, j int) bool { return d[i] < d[j] })
	t.Logf("median %v, max %v, in reach %d", d[len(d)/2], d[len(d)-1], ix.classify(q).counts.InReach)
	if d[len(d)/2] > 2*time.Millisecond {
		t.Fatalf("median answer %v, budget 2 ms", d[len(d)/2])
	}
}

// The answer cache holds at most prefixCacheMaxBytes even when every place
// is the densest one.
func TestPrefixCacheByteBound2000_1808(t *testing.T) {
	in := prefixFixture2000(t)
	ix := buildPrefixIndex(in)
	pt := densestPoint1808(in)
	l := newPrefixLRU(prefixCacheMax, prefixCacheMaxBytes)
	var one int
	for i := 0; i < prefixCacheMax; i++ {
		p := [2]float64{pt[0] + float64(i%32)*0.001, pt[1] + float64(i/32)*0.001}
		c := ix.classify(prefixQuery{pos: &p, reachKm: 50, self: -1})
		one = max(one, c.size())
		l.put(prefixCacheKey{hasPos: true, lat: int32(i), lon: 1, reach: 50}, c)
		if l.size() > prefixCacheMaxBytes {
			t.Fatalf("cache at %d bytes after %d entries", l.size(), i+1)
		}
	}
	t.Logf("densest entry %d bytes; %d entries kept, %d bytes", one, l.len(), l.size())
	// Entries far larger than any measured: the byte bound holds.
	big := &prefixClass{}
	big.blocked[3] = make([]uint32, 10000)
	for i := 0; i < 500; i++ {
		l.put(prefixCacheKey{lat: int32(i), reach: 7}, big)
		if l.size() > prefixCacheMaxBytes {
			t.Fatalf("cache at %d bytes", l.size())
		}
	}
	if l.len() >= 500 || l.len() < 90 {
		t.Fatalf("%d large entries kept", l.len())
	}
}
