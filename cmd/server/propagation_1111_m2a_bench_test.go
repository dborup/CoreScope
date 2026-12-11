package main

import (
	"fmt"
	"testing"
	"time"
)

// #1111 M2a: the request's worst case for the hub collapse and openings.
//
// propBenchOpeningIndex is 5,000 edges at the cap, every one seen in each
// of the last 120 hours (6 UTC days, so none is persistent and every edge
// enters the per-hour hub collapse): 600,000 edge-hours in a 168-hour
// window, every hour lifted, one opening. Half the edges are disjoint
// pairs, half form 25 stars of 100 edges, so each hour has hubs to drop.
// The short-neighbour map is at its cap with every hour set.
//
//	go test -run '^$' -bench 'Propagation_1111_(Request|RequestOpening|RequestLockHold)$' -benchmem ./cmd/server/
func propBenchOpeningIndex(now time.Time) *PacketStore {
	nodes := make([]nodeInfo, 0, 2*propEdgeCap)
	for i := 0; i < propEdgeCap; i++ {
		nodes = append(nodes, propNode(fmt.Sprintf("a%07x", i), "repeater", 50.0+float64(i%100)*0.01), propNode(fmt.Sprintf("b%07x", i), "repeater", 52.5))
	}
	r := newPropResolver(nodes, nil, nil)
	ix := newPropagationIndex()
	ix.r = r
	nowHour := int32(now.Unix() / 3600)
	const span = 120
	for i := 0; i < propEdgeCap; i++ {
		a := int32(2 * i)
		if i >= propEdgeCap/2 {
			a = int32(2 * (i % 25)) // 25 hubs
		}
		k, _ := r.edgeKey(a, int32(2*i+1))
		e := &propEdge{km: 280, packets: span, first: int64(nowHour-span+1) * 3600, last: now.Unix()}
		for h := nowHour - span + 1; h <= nowHour; h++ {
			e.hours.set(h)
		}
		ix.edges[k] = e
	}
	for h := nowHour - span + 1; h <= nowHour; h++ {
		ix.ring[uint32(h)%propRingHours] = propBucket{hour: h, packets: 50}
	}
	for i := 0; i < propNodeCap; i++ {
		for h := nowHour - span + 1; h <= nowHour; h++ {
			ix.markShort(r.raw[i], r.raw[(i+2)%len(r.raw)], h)
		}
	}
	return &PacketStore{prop: ix, propClock: func() time.Time { return now }}
}

// BenchmarkPropagation_1111_RequestOpening: hours=168 on propBenchOpeningIndex.
func BenchmarkPropagation_1111_RequestOpening(b *testing.B) {
	s := propBenchOpeningIndex(propTestNow)
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		_ = s.GetPropagation(propDefaultHours)
	}
}
