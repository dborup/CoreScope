package main

// #1111 M3 ingest benchmark: one live observation through the store's live
// hook (propIngestObsLocked), the way a live poll feeds it, on the M0
// synthetic network (35,000 transmissions over 48 hours, ~557K
// observations). It runs on the code before M3 as well, so the two can be
// compared.
//
//	go test -run '^$' -bench 'Propagation_1111_M3_LiveIngest' -benchmem ./cmd/server/
//
//   - warm: the index already holds every transmission (a bulk load), so
//     an observation is mostly one already counted: the common case;
//   - cold: the index starts empty, so the first pass counts every long
//     transmission's edges for the first time, which is where M3 records
//     them in the 10-minute slots.

import (
	"sort"
	"testing"
	"time"
)

func BenchmarkPropagation_1111_M3_LiveIngest(b *testing.B) {
	for _, warm := range []bool{true, false} {
		name := "cold"
		if warm {
			name = "warm"
		}
		b.Run(name, func(b *testing.B) {
			net := propBenchNetwork(35000)
			s := &PacketStore{prop: newPropagationIndex()}
			for _, id := range net.observers {
				s.prop.addObserver(id)
			}
			if warm {
				s.propIngestTxsLocked(net.nodes, net.txs)
			}
			refs := make([]propObsRef, 0, net.nObs)
			for _, tx := range net.txs {
				for _, o := range tx.Observations {
					refs = append(refs, propObsRef{tx, o})
				}
			}
			one := make([]propObsRef, 1)
			// The resolver is built by the first call, outside the timer.
			one[0] = refs[0]
			s.propIngestObsLocked(net.nodes, one)
			b.ReportAllocs()
			b.ResetTimer()
			for i := 0; i < b.N; i++ {
				one[0] = refs[i%len(refs)]
				s.propIngestObsLocked(net.nodes, one)
			}
		})
	}
}

// BenchmarkPropagation_1111_M3_Now: one uncached GET
// /api/analytics/propagation/now with every slot of the window at its caps
// (1,000 distinct edges and 2,000 pairs each, the edges taken from a full
// 5,000-edge index), and the part of it that holds prop.mu (lock-µs: how
// long live ingest can wait). Only the M3 code: there is no before.
func BenchmarkPropagation_1111_M3_Now(b *testing.B) {
	now := time.Date(2026, 12, 4, 12, 0, 0, 0, time.UTC)
	s, _ := propBenchFullIndex(now)
	keys := make([]propEdgeKey, 0, len(s.prop.edges))
	for k := range s.prop.edges {
		keys = append(keys, k)
	}
	sort.Slice(keys, func(i, j int) bool { return keys[i].less(&keys[j]) })
	nowSlot := propNowSlotOf(now.Unix())
	tx := 0
	for sl := int32(0); sl < propNowSlots; sl++ {
		for i := 0; i < propNowSlotPairCap; i++ {
			tx++
			s.prop.now.add(nowSlot-sl, tx, keys[(int(sl)*propNowSlotEdgeCap+i%propNowSlotEdgeCap)%len(keys)])
		}
	}
	s.prop.now.from, s.prop.now.last = now.Add(-2*time.Hour).Unix(), now.Unix()
	var lock time.Duration
	var resp PropagationNowResponse
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		t0 := time.Now()
		_ = s.prop.nowSnapshot(nowSlot)
		lock += time.Since(t0)
		resp = s.propNowComputeAt(now)
	}
	b.StopTimer()
	b.ReportMetric(float64(lock.Microseconds())/float64(b.N), "lock-µs")
	b.ReportMetric(float64(resp.Packets), "X")
	b.ReportMetric(float64(resp.HubEdges), "Yh")
}
