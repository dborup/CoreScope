package main

import (
	"strconv"
	"testing"
	"time"
)

// #1225 M1: the request on the realistic M0 network (35,000 transmissions,
// ~557K observations, 1,695 nodes, 95 observers, 48 hours), classified in
// bulk as a store load does. propJudge runs inside every request, so this is
// the per-request cost of the per-node suspect rule on real-shaped data; the
// cap-sized cases are _Request, _RequestOpening and _RequestLockHold.
//
//	go test -run '^$' -bench 'Propagation_1225_RequestM0' -benchmem ./cmd/server/
func BenchmarkPropagation_1225_RequestM0(b *testing.B) {
	net := propBenchNetwork(35000)
	r := net.resolver()
	ix := newPropagationIndex()
	ix.r = r
	for _, tx := range net.txs {
		ix.addTx(r, tx)
	}
	s := &PacketStore{prop: ix, propClock: func() time.Time { return propTestNow }}
	for _, hours := range []int{propDefaultHours, propMaxHours} {
		b.Run("hours="+strconv.Itoa(hours), func(b *testing.B) {
			var resp PropagationResponse
			b.ReportAllocs()
			b.ResetTimer()
			for i := 0; i < b.N; i++ {
				resp = s.GetPropagation(hours)
			}
			b.StopTimer()
			b.ReportMetric(float64(len(s.prop.edges)), "edges")
			b.ReportMetric(float64(len(resp.SuspectEdges)), "suspect")
		})
	}
}
