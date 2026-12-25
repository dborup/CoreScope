package main

import (
	"fmt"
	"runtime"
	"testing"
	"time"
)

// #1769 load: the #1335 week, with paths of 2-byte hops on every
// observation. A direct REQ is heard with its remaining route by one
// observer and with its last hop alone by the other; 50 last hops per
// receiver byte. Built from helpers that exist before and after #1769,
// so the same benchmark measures master and the branch.
func requestWeekPaths1769() []*StoreTx {
	txs := requestWeek1335()
	for i, tx := range txs {
		last := fmt.Sprintf("%04x", 0x1000+(i/10)%50)
		for j, o := range tx.Observations {
			if j == 0 {
				o.PathJSON = fmt.Sprintf(`["%04x","%s"]`, 0x2000+i%7, last)
			} else {
				o.PathJSON = fmt.Sprintf(`["%s"]`, last)
			}
		}
	}
	return txs
}

func BenchmarkRequestIngestPaths1769(b *testing.B) {
	txs := requestWeekPaths1769()
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		c := newTrafficCounter(nil)
		c.now = func() time.Time { return eh1282Now }
		for _, tx := range txs {
			eh1282Feed(c, tx)
		}
	}
	b.ReportMetric(float64(b.Elapsed().Nanoseconds())/float64(b.N*len(txs)), "ns/packet")
}

func BenchmarkRequestMemoryPaths1769(b *testing.B) {
	txs := requestWeekPaths1769()
	const copies = 4
	rings := make([]*exitHintCounter, copies)
	var before, after runtime.MemStats
	var bytes float64
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		clear(rings)
		runtime.GC()
		runtime.ReadMemStats(&before)
		for k := range rings {
			c := newTrafficCounter(nil)
			c.now = func() time.Time { return eh1282Now }
			for _, tx := range txs {
				eh1282Feed(c, tx)
			}
			rings[k] = c
		}
		runtime.GC()
		runtime.ReadMemStats(&after)
		runtime.KeepAlive(rings)
		runtime.KeepAlive(txs)
		bytes += float64(int64(after.HeapAlloc)-int64(before.HeapAlloc)) / copies
	}
	b.ReportMetric(bytes/float64(b.N), "retained-B/ring")
}

// Cold snapshot builds through the node page on the #1548 full load, where
// every REQ is direct with a 2-byte last hop (256 distinct hops), and the
// heap the snapshot keeps for its 30 s.
func BenchmarkRequestSnapshotPaths1769(b *testing.B) {
	s, h := req1548Full(b, 100, "quarter")
	c := s.store.exitHint
	// Re-feed a second observation of each pair's REQ with a direct path.
	direct := RouteDirect
	for pair := range 256 * 256 {
		at := eh1282Now.Add(-time.Duration(pair/exitHintMaxReqPairs) * time.Hour)
		tx := eh1282Tx(PayloadREQ, eh1282Req(fmt.Sprintf("%02x", pair&0xff), fmt.Sprintf("%02x", pair>>8)), at, eh1282Other)
		tx.RouteType = &direct
		tx.Observations[0].PathJSON = fmt.Sprintf(`["%04x"]`, 0x3000+pair%256)
		eh1282Feed(c, tx)
	}
	requestGET(b, h, requestTarget, 200)
	var before, after runtime.MemStats
	c.requests.Store(nil)
	runtime.GC()
	runtime.ReadMemStats(&before)
	requestGET(b, h, requestTarget, 200)
	runtime.GC()
	runtime.ReadMemStats(&after)
	retained := float64(int64(after.HeapAlloc) - int64(before.HeapAlloc))
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		c.requests.Store(nil)
		requestGET(b, h, requestTarget, 200)
	}
	b.ReportMetric(retained, "snapshot-B")
}

// The worst case the cap allows: every hour of the 7-day window holds
// requestMaxHops distinct (pair, hop) entries. "no-hops" feeds the same
// REQs with empty direct paths; the difference is what the hops keep.
func BenchmarkRequestHopsWorstCase1769(b *testing.B) {
	for _, withHops := range []bool{true, false} {
		name := map[bool]string{true: "hops", false: "no-hops"}[withHops]
		b.Run(name, func(b *testing.B) {
			direct := RouteDirect
			var txs []*StoreTx
			for h := range 168 {
				at := eh1282Now.Add(-time.Duration(h) * time.Hour)
				for i := range requestMaxHops {
					tx := eh1282Tx(PayloadREQ, eh1282Req(fmt.Sprintf("%02x", i&0xff), fmt.Sprintf("%02x", i>>8)), at, eh1282Other)
					tx.RouteType = &direct
					tx.Observations[0].PathJSON = `[]`
					if withHops {
						tx.Observations[0].PathJSON = fmt.Sprintf(`["%04x"]`, i)
					}
					txs = append(txs, tx)
				}
			}
			var before, after runtime.MemStats
			var bytes float64
			for i := 0; i < b.N; i++ {
				runtime.GC()
				runtime.ReadMemStats(&before)
				c := newTrafficCounter(nil)
				c.now = func() time.Time { return eh1282Now }
				for _, tx := range txs {
					eh1282Feed(c, tx)
				}
				runtime.GC()
				runtime.ReadMemStats(&after)
				var kept int
				for j := range c.buckets {
					kept += len(c.buckets[j].hops)
				}
				if withHops && kept != 168*requestMaxHops {
					b.Fatalf("kept %d hops", kept)
				}
				runtime.KeepAlive(c)
				bytes += float64(int64(after.HeapAlloc) - int64(before.HeapAlloc))
			}
			b.ReportMetric(bytes/float64(b.N), "retained-B/ring")
		})
	}
}

// The snapshot's worst case the cap allows: every hour of the 7-day
// window holds requestMaxHops entries, each with a hop of its own (3-byte
// hops, none of them a known node). Cold builds through the node page and
// the heap the snapshot keeps for its 30 s; "no-hops" feeds the same REQs
// with empty direct paths.
func BenchmarkRequestSnapshotWorstCase1769(b *testing.B) {
	for _, withHops := range []bool{true, false} {
		name := map[bool]string{true: "hops", false: "no-hops"}[withHops]
		b.Run(name, func(b *testing.B) {
			s, h := requestServer(b, &Config{RepeaterRequestStats: &RepeaterRequestStatsConfig{true, 7, 100, 0}})
			c := s.store.exitHint
			direct := RouteDirect
			for hour := range 168 {
				at := eh1282Now.Add(-time.Duration(hour) * time.Hour)
				for i := range requestMaxHops {
					tx := eh1282Tx(PayloadREQ, eh1282Req(fmt.Sprintf("%02x", i&0xff), fmt.Sprintf("%02x", 0x11+i>>8)), at, eh1282Other)
					tx.RouteType = &direct
					tx.Observations[0].PathJSON = `[]`
					if withHops {
						tx.Observations[0].PathJSON = fmt.Sprintf(`["%06x"]`, 0x800000+hour*requestMaxHops+i)
					}
					eh1282Feed(c, tx)
				}
			}
			requestGET(b, h, requestTarget, 200)
			var before, after runtime.MemStats
			c.requests.Store(nil)
			runtime.GC()
			runtime.ReadMemStats(&before)
			requestGET(b, h, requestTarget, 200)
			runtime.GC()
			runtime.ReadMemStats(&after)
			retained := float64(int64(after.HeapAlloc) - int64(before.HeapAlloc))
			b.ReportAllocs()
			b.ResetTimer()
			for i := 0; i < b.N; i++ {
				c.requests.Store(nil)
				requestGET(b, h, requestTarget, 200)
			}
			b.ReportMetric(retained, "snapshot-B")
		})
	}
}
