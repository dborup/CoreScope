package main

// #1037 perf: the per-area power join (buildDagiPower) on synthetic data
// shaped like the live network and 10× it, and a time budget for CI.

import (
	"fmt"
	"testing"
	"time"

	"github.com/meshcore-analyzer/channelregistry/antennaclaim"
)

// powerBenchInput is members visible nodes in areas (every 2nd a repeater)
// and stations approved stations among the repeaters, spread over 99
// kommuner, 11 landsdele, 5 regioner and 600 postnumre.
func powerBenchInput(members, stations int) ([]visibleStation, *dagiAreaStats) {
	st := &dagiAreaStats{members: make([]dagiAreaMember, members)}
	for i := range st.members {
		role := "companion"
		if i%2 == 0 {
			role = "repeater"
		}
		st.members[i] = dagiAreaMember{pk: fmt.Sprintf("%064x", i), role: role,
			slots: [dagiLayerCount]int32{int32(i % 5), int32(5 + i%11), int32(16 + i%99), int32(115 + i%600)}}
	}
	masks := [][]string{{"solar", "battery"}, {"mains", "battery"}, {"mains"}, nil, {"battery"}}
	out := make([]visibleStation, stations)
	for i := range out {
		n := &nodeInfo{PublicKey: fmt.Sprintf("%064x", 2*i), Name: fmt.Sprintf("R %d", i)}
		p := masks[i%len(masks)]
		out[i] = visibleStation{pk: n.PublicKey, node: n, role: "repeater", class: powerCutClass(p)}
	}
	return out, st
}

func benchDagiPower(b *testing.B, members, stations int) {
	in, st := powerBenchInput(members, stations)
	b.ReportAllocs()
	for i := 0; i < b.N; i++ {
		buildDagiPower(in, st)
	}
}

// Live: about 2,000 visible nodes in an area and 81 approved stations (plan §5).
func BenchmarkDagiPower1x(b *testing.B)  { benchDagiPower(b, 2000, 81) }
func BenchmarkDagiPower10x(b *testing.B) { benchDagiPower(b, 20000, 810) }

// #1705: the set of stations with power, withheld ones included, is built
// next to the join on the same cache miss; one pass over the stations.
func benchPoweredStations(b *testing.B, stations int) {
	masks := [][]string{{"solar", "battery"}, {"mains", "battery"}, {"mains"}, nil, {"battery"}}
	in := make(map[string]ownerStation, stations)
	for i := 0; i < stations; i++ {
		in[fmt.Sprintf("%064x", 2*i)] = ownerStation{details: antennaclaim.StationDetails{Power: masks[i%len(masks)]}}
	}
	b.ReportAllocs()
	for i := 0; i < b.N; i++ {
		poweredStations(in)
	}
}

func BenchmarkDagiPowerPowered1x(b *testing.B)  { benchPoweredStations(b, 81) }
func BenchmarkDagiPowerPowered10x(b *testing.B) { benchPoweredStations(b, 810) }

// The join runs at most once per 30 s, on a request; 10× live stays far
// under a request's budget (measured in the PR; the margin is for CI).
func TestDagiPower1037_BuildBudget(t *testing.T) {
	in, st := powerBenchInput(20000, 810)
	best := time.Hour
	for i := 0; i < 5; i++ {
		t0 := time.Now()
		buildDagiPower(in, st)
		if d := time.Since(t0); d < best {
			best = d
		}
	}
	if best > 50*time.Millisecond {
		t.Errorf("buildDagiPower at 10× live: %v, budget 50 ms", best)
	}
	t.Logf("buildDagiPower at 10× live: %v", best)
}

// The overview request with the power block (a cache hit) against the same
// request with station details off (the answer before #1037), and the
// area= cuts request with and without the power join. Logged for the PR.
func TestDagiPower1037_RequestCost(t *testing.T) {
	measure := func(e *power1037Env, path string) testing.BenchmarkResult {
		dagiGet(t, e.router, path) // warm the caches
		return testing.Benchmark(func(b *testing.B) {
			b.ReportAllocs()
			for i := 0; i < b.N; i++ {
				dagiGet(t, e.router, path)
			}
		})
	}
	on, off := newPower1037Env(t, detailsOn(nil)), newPower1037Env(t, claimsOn(nil))
	code := power1037Kommune(t, "stubbekoebing")
	for _, path := range []string{"/api/analytics/dagi-area?kommune=" + code, "/api/analytics/dagi-links/cuts?layer=kommune&area=" + code} {
		a, b := measure(off, path), measure(on, path)
		t.Logf("%s: details off %d ns/op %d allocs, on %d ns/op %d allocs", path, a.NsPerOp(), a.AllocsPerOp(), b.NsPerOp(), b.AllocsPerOp())
	}
}
