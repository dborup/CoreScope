package main

import (
	"os"
	"runtime"
	"runtime/metrics"
	"strconv"
	"sync"
	"testing"
	"time"
)

// #2130 perf proof: the longest a writer (the DB poller) waits for the
// store's lock while a recurring pass runs, on the lock2130Store fixture.
// Default size: 300,000 transmissions with 37 observations each (11.1M
// observations, several GB of memory); LOCK2130_TX and LOCK2130_OBS
// override it, and LOCK2130_NODES, LOCK2130_PATHS_PER_TX and
// LOCK2130_ADVERT_CLOCK=1 shape it (lock2130EnvOpts). Run one pass at a time:
//
//	go test -run '^$' -bench 'BenchmarkStoreLockHold2130/relay' -benchtime 3x
var (
	lock2130BenchOnce  sync.Once
	lock2130BenchStore *PacketStore
	lock2130BenchKeys  []string
)

func lock2130BenchFixture(b *testing.B) (*PacketStore, []string) {
	b.Helper()
	lock2130BenchOnce.Do(func() {
		nTx, nObs := 300000, 37
		if v, err := strconv.Atoi(os.Getenv("LOCK2130_TX")); err == nil && v > 0 {
			nTx = v
		}
		if v, err := strconv.Atoi(os.Getenv("LOCK2130_OBS")); err == nil && v > 0 {
			nObs = v
		}
		t0 := time.Now()
		fb := lock2130StoreBuilderWith(b, nTx, nObs, lock2130EnvOpts())
		lock2130BenchStore, lock2130BenchKeys = fb.s, fb.keys
		b.Logf("fixture: %d transmissions, %d observations, built in %v", len(lock2130BenchStore.packets), lock2130BenchStore.totalObs, time.Since(t0).Round(time.Second))
	})
	return lock2130BenchStore, lock2130BenchKeys
}

func BenchmarkStoreLockHold2130(b *testing.B) {
	runLockHoldPasses(b, []lockHoldPass{
		{"relay", func(s *PacketStore) { s.computeRepeaterRelaySnapshot(24) }},
		{"rf", func(s *PacketStore) { s.computeAnalyticsRF("", "", TimeWindow{}) }},
	})
}

// BenchmarkStoreLockHoldOthers2130 measures the other recurring passes that
// take the store's lock (#2130 lists them; this change leaves them as they
// are), in their recurring shape: no region, no area, no window.
func BenchmarkStoreLockHoldOthers2130(b *testing.B) {
	runLockHoldPasses(b, []lockHoldPass{
		{"usefulness", func(s *PacketStore) { s.computeRepeaterUsefulnessScoreMap() }},
		{"topology", func(s *PacketStore) { s.computeAnalyticsTopology("", "", TimeWindow{}) }},
		{"channels", func(s *PacketStore) { s.computeAnalyticsChannels("", "", TimeWindow{}) }},
		{"hash-sizes", func(s *PacketStore) { s.computeAnalyticsHashSizesWithCapability("", "", TimeWindow{}) }},
		{"observer-clock-skew", func(s *PacketStore) { s.computeObserverCalibrations() }},
		{"fleet-clock-skew", func(s *PacketStore) { s.computeFleetClockSkew() }},
		{"distance", func(s *PacketStore) { s.computeAnalyticsDistance("", "") }},
		{"neighbor-graph", func(s *PacketStore) { BuildFromStore(s) }},
		{"firewall-copy", func(s *PacketStore) { s.copyFirewallTxs() }},
		{"area-traffic-copy", func(s *PacketStore) { s.copyAreaTrafficTxs(time.Now().Add(-24 * time.Hour)) }},
	})
}

// BenchmarkStoreLockHoldClockSkew2143 measures the clock-skew passes, each
// with a recompute (as every five-minute pass and most node pages do: the
// engine keeps its data for 30 s). Needs LOCK2130_ADVERT_CLOCK=1, or the
// adverts carry no clock and there is nothing to calibrate:
//
//	LOCK2130_TX=440000 LOCK2130_OBS=16 LOCK2130_NODES=2500 LOCK2130_ADVERT_CLOCK=1 \
//	  go test -run '^$' -bench 'BenchmarkStoreLockHoldClockSkew2143' -benchtime 3x
func BenchmarkStoreLockHoldClockSkew2143(b *testing.B) {
	runLockHoldPasses(b, []lockHoldPass{
		{"fleet", func(s *PacketStore) { s.clockSkew.Invalidate(); s.computeFleetClockSkew() }},
		{"observers", func(s *PacketStore) { s.clockSkew.Invalidate(); s.computeObserverCalibrations() }},
		{"node", func(s *PacketStore) { s.clockSkew.Invalidate(); s.GetNodeClockSkew(lock2130BenchKeys[0]) }},
	})
}

type lockHoldPass struct {
	name string
	run  func(s *PacketStore)
}

func runLockHoldPasses(b *testing.B, passes []lockHoldPass) {
	for _, p := range passes {
		b.Run(p.name, func(b *testing.B) {
			s, _ := lock2130BenchFixture(b)
			var worst, total time.Duration
			var peak uint64
			b.ReportAllocs()
			b.ResetTimer()
			for i := 0; i < b.N; i++ {
				var extra uint64
				runtime.GC() // outside the timing: the heap baseline
				h := probeLockHold(s, func() { extra = heapPeakDuring(func() { p.run(s) }) })
				if h.maxWait > worst {
					worst = h.maxWait
				}
				if extra > peak {
					peak = extra
				}
				total += h.total
			}
			b.ReportMetric(float64(worst.Microseconds())/1000, "max-writer-wait-ms")
			b.ReportMetric(float64(total.Milliseconds())/float64(b.N), "pass-ms")
			b.ReportMetric(float64(peak)/(1<<20), "peak-heap-extra-MB")
		})
	}
}

// heapPeakDuring runs run and returns how far the live heap objects rose
// above their level before it (call it right after a GC), sampled every
// millisecond. The pass's garbage counts too until a GC collects it, so
// this is an upper bound on what the pass holds at once.
func heapPeakDuring(run func()) uint64 {
	sample := []metrics.Sample{{Name: "/memory/classes/heap/objects:bytes"}}
	read := func() uint64 { metrics.Read(sample); return sample[0].Value.Uint64() }
	base := read()
	var peak uint64
	done := make(chan struct{})
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		t := time.NewTicker(time.Millisecond)
		defer t.Stop()
		for {
			if v := read(); v > peak {
				peak = v
			}
			select {
			case <-done:
				return
			case <-t.C:
			}
		}
	}()
	run()
	close(done)
	wg.Wait()
	if v := read(); v > peak {
		peak = v
	}
	if peak < base {
		return 0
	}
	return peak - base
}

// BenchmarkEvictWhileRelayReads2130 is one minute's eviction on the #2130
// fixture, as the eviction ticker runs it, with the index slices shared
// with a relay pass (copy-on-write, #2130) and not. Each round evicts the
// next minute of the oldest transmissions.
func BenchmarkEvictWhileRelayReads2130(b *testing.B) {
	s, _ := lock2130BenchFixture(b)
	s.mu.Lock()
	oldest, _ := time.Parse(time.RFC3339, s.packets[0].FirstSeen)
	s.mu.Unlock()
	cut := oldest
	for _, shared := range []bool{false, true} {
		name := "in-place"
		if shared {
			name = "copy-on-write"
		}
		b.Run(name, func(b *testing.B) {
			var worst, total time.Duration
			evicted := 0
			for i := 0; i < b.N; i++ {
				cut = cut.Add(time.Minute)
				s.mu.Lock()
				if shared {
					s.indexReaders.Add(1)
				}
				s.retentionHours = time.Since(cut).Hours()
				t0 := time.Now()
				evicted += s.EvictStale()
				d := time.Since(t0)
				if shared {
					s.indexReaders.Add(-1)
				}
				s.mu.Unlock()
				total += d
				if d > worst {
					worst = d
				}
			}
			b.ReportMetric(float64(total.Microseconds())/1000/float64(b.N), "evict-ms")
			b.ReportMetric(float64(worst.Microseconds())/1000, "max-evict-ms")
			b.ReportMetric(float64(evicted)/float64(b.N), "tx-evicted")
		})
	}
}
