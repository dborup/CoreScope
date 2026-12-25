package main

import (
	"context"
	"fmt"
	"math/rand"
	"testing"
	"time"

	"github.com/meshcore-analyzer/channelregistry/ownertrend"
)

// #1389 M1: the cost of one detector tick on a realistic network, and proof
// that it does no work per sensor that allocates. The plan measured 1,097
// positioned repeaters on the public instance; the coordinator asked for the
// cost on 2,000 nodes.

// stBenchNetwork returns a detector that has watched n repeaters spread over
// Denmark (about 54.6-57.7 N, 8.1-12.6 E) for two hours, a third of them
// busy (5-min gaps) and the rest quiet, and the delta rows of one minute.
func stBenchNetwork(tb testing.TB, n int) (*silenceDetector, []silenceNodeRow, time.Time) {
	tb.Helper()
	rng := rand.New(rand.NewSource(1389))
	d := newSilenceDetector(stSettings(nil), ownertrend.Visibility{}, stBase)
	type node struct {
		row   silenceNodeRow
		every int
	}
	nodes := make([]node, n)
	for i := range nodes {
		every := 5
		if i%3 != 0 {
			every = 30 + rng.Intn(600)
		}
		nodes[i] = node{every: every, row: silenceNodeRow{PubKey: fmt.Sprintf("%064x", i), Name: fmt.Sprintf("DK_%04d", i),
			Role: "repeater", HasPos: true, Lat: 54.6 + rng.Float64()*3.1, Lon: 8.1 + rng.Float64()*4.5}}
	}
	var now time.Time
	var rows []silenceNodeRow
	for m := 0; m <= 120; m++ {
		now = stBase.Add(time.Duration(m) * time.Minute)
		rows = rows[:0]
		for i := range nodes {
			if m%nodes[i].every == 0 {
				nodes[i].row.LastSeen = now.Format(time.RFC3339)
				rows = append(rows, nodes[i].row)
			}
		}
		d.tick(rows, now)
	}
	// The next minute's delta: the busy repeaters, as the 10-min overlap
	// re-reads them (unchanged rows are a lookup each).
	now = now.Add(time.Minute)
	rows = rows[:0]
	for i := range nodes {
		if nodes[i].every == 5 {
			rows = append(rows, nodes[i].row)
		}
	}
	return d, rows, now
}

func benchSilenceTick(b *testing.B, n int) {
	d, rows, now := stBenchNetwork(b, n)
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		d.tick(rows, now)
	}
}

func BenchmarkSilenceDetectorTick2000(b *testing.B)  { benchSilenceTick(b, 2000) }
func BenchmarkSilenceDetectorTick10000(b *testing.B) { benchSilenceTick(b, 10000) }

// TestSilenceDetectorBenchmark1389 asserts the shape: a tick's allocations
// do not grow with the number of repeaters (buffers are reused), and a tick
// on 2,000 repeaters stays far below the one-minute cadence. The budget is
// generous so a loaded machine does not fail it; the measured time is logged.
func TestSilenceDetectorBenchmark1389(t *testing.T) {
	if testing.Short() {
		t.Skip("benchmark")
	}
	r2 := testing.Benchmark(func(b *testing.B) { benchSilenceTick(b, 2000) })
	r10 := testing.Benchmark(func(b *testing.B) { benchSilenceTick(b, 10000) })
	t.Logf("tick on 2,000 repeaters: %v/op, %d allocs/op, %d B/op", time.Duration(r2.NsPerOp()), r2.AllocsPerOp(), r2.AllocedBytesPerOp())
	t.Logf("tick on 10,000 repeaters: %v/op, %d allocs/op, %d B/op", time.Duration(r10.NsPerOp()), r10.AllocsPerOp(), r10.AllocedBytesPerOp())
	if r10.AllocsPerOp() > r2.AllocsPerOp()+8 {
		t.Fatalf("allocations grow with the network: %d allocs at 2,000, %d at 10,000", r2.AllocsPerOp(), r10.AllocsPerOp())
	}
	if d := time.Duration(r2.NsPerOp()); d > 50*time.Millisecond {
		t.Fatalf("a tick on 2,000 repeaters took %v, budget 50 ms", d)
	}
}

// TestSilenceDeltaReadCost1389 measures the minute's SQL read on 2,000
// repeaters with a third of them updated in the overlap window.
func TestSilenceDeltaReadCost1389(t *testing.T) {
	s := newTestStore(t)
	now := stBase.Add(2 * time.Hour)
	tx, err := s.db.Begin()
	if err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 2000; i++ {
		seen := now.Add(-time.Duration(i%180) * time.Minute)
		if _, err := tx.Exec(`INSERT INTO nodes (public_key, name, role, lat, lon, last_seen) VALUES (?, ?, 'repeater', 56, 10, ?)`,
			fmt.Sprintf("%064x", i), fmt.Sprintf("DK_%04d", i), seen.Format(time.RFC3339)); err != nil {
			t.Fatal(err)
		}
	}
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
	since := now.Add(-time.Minute - silenceDeltaOverlap)
	const runs = 50
	start := time.Now()
	var got int
	for i := 0; i < runs; i++ {
		rows, err := readSilenceNodes(context.Background(), s.db, since, false)
		if err != nil {
			t.Fatal(err)
		}
		got = len(rows)
	}
	per := time.Since(start) / runs
	t.Logf("delta read on 2,000 repeaters: %d rows in %v", got, per)
	if got < 100 || got > 200 {
		t.Fatalf("delta rows = %d, want the ~12 minutes of updates (about 130)", got)
	}
	if per > 100*time.Millisecond {
		t.Fatalf("delta read took %v, budget 100 ms", per)
	}
}
