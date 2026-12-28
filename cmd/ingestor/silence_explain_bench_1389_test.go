package main

import (
	"fmt"
	"math/rand"
	"testing"
	"time"
)

// #1389 M2: what the explanation costs. It runs only when an entry is
// logged (a few a day at most), never per packet or per tick. The worst
// case is a full entry: silenceMaxMembers members, each with the
// silenceHeardByMax observers the ingestor keeps, against 2,000 observers.

func stBenchExplain(tb testing.TB) (*silenceEntry, map[string]silenceObserverState) {
	tb.Helper()
	rng := rand.New(rand.NewSource(1389))
	obs := map[string]silenceObserverState{}
	for i := 0; i < 2000; i++ {
		last := sxNow.Add(-time.Duration(rng.Intn(180)) * time.Minute)
		obs[fmt.Sprintf("obs%04d", i)] = silenceObserverState{LastPacket: last.UnixMilli(),
			Lat: 54.6 + rng.Float64()*3.1, Lon: 8.1 + rng.Float64()*4.5, HasPos: i%5 != 0}
	}
	e := sxGroup()
	e.Members = e.Members[:0]
	for i := 0; i < silenceMaxMembers; i++ {
		last := sxSince.Add(time.Duration(rng.Intn(20*60)) * time.Second)
		var seen []silenceObserverSeen
		for j := 0; j < silenceHeardByMax; j++ {
			seen = append(seen, silenceObserverSeen{Observer: fmt.Sprintf("obs%04d", rng.Intn(2000)), At: last.Add(-time.Duration(j*5) * time.Minute).UnixMilli()})
		}
		e.Members = append(e.Members, sxMember(fmt.Sprintf("m%03d", i), rng.Float64()*3, last, seen...))
	}
	e.Repeaters = len(e.Members)
	return e, obs
}

func BenchmarkExplainSilenceEntryFull(b *testing.B) {
	e, obs := stBenchExplain(b)
	set := stSettings(nil)
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		explainSilenceEntry(e, obs, set, sxNow)
	}
}

// BenchmarkSilenceSites200 is the site count of the detector's tick (and of
// the explanation): 200 members over about 40 sites.
func BenchmarkSilenceSites200(b *testing.B) {
	rng := rand.New(rand.NewSource(1389))
	ms := make([]*silenceSensor, 200)
	for i := range ms {
		site := rng.Intn(40)
		ms[i] = &silenceSensor{lat: stLat + float64(site)*0.01 + rng.Float64()*0.001, lon: stLon}
	}
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		silenceSites(ms, 0.3)
	}
}

// TestExplainSilenceEntryCost1389 asserts the explanation of a full entry
// stays far below the one-minute tick it runs in. The budget is generous so
// a loaded machine does not fail it; the measured time is logged.
func TestExplainSilenceEntryCost1389(t *testing.T) {
	if testing.Short() {
		t.Skip("benchmark")
	}
	r := testing.Benchmark(BenchmarkExplainSilenceEntryFull)
	t.Logf("explanation of a full entry (200 members x 8 observers, 2,000 observers): %v/op, %d allocs/op, %d B/op",
		time.Duration(r.NsPerOp()), r.AllocsPerOp(), r.AllocedBytesPerOp())
	if d := time.Duration(r.NsPerOp()); d > 250*time.Millisecond {
		t.Fatalf("explaining a full entry took %v, budget 250 ms", d)
	}
	s := testing.Benchmark(BenchmarkSilenceSites200)
	t.Logf("site count of 200 members: %v/op, %d allocs/op", time.Duration(s.NsPerOp()), s.AllocsPerOp())
	if s.AllocsPerOp() != 0 {
		t.Fatalf("the site count allocates %d times per call; the tick must not", s.AllocsPerOp())
	}
}
