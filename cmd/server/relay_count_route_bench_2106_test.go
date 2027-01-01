package main

import (
	"fmt"
	"strings"
	"testing"
)

// #2106 cost: the relay-hop indexing every observation goes through
// (indexObservationRelayHops, on Load and on live ingest) and the relay count
// the Relay Airtime Share walk reads per transmission (distinctRelayCount).
//
// r2106BenchSet is 40,000 transmissions with 5 copies each (200,000
// observations), 1-3 resolved hops per copy from 2,000 repeaters: 80 %
// flood-only, 15 % direct-only and 5 % heard both ways (real data has about
// 1 in 25,000 channel messages heard both ways; 5 % stresses the new record).
type r2106BenchObs struct {
	obs *StoreObs
	pks []string
}

type r2106BenchTx struct {
	tx     *StoreTx
	copies []r2106BenchObs
}

func r2106BenchSet() []r2106BenchTx {
	const nTx, perTx, nRelays = 40000, 5, 2000
	relays := make([]string, nRelays)
	for i := range relays {
		relays[i] = fmt.Sprintf("%08x", i*2654435761) + strings.Repeat("ab", 28)
	}
	out := make([]r2106BenchTx, nTx)
	for i := range out {
		rt := RouteFlood
		out[i].tx = &StoreTx{ID: i + 1, Hash: fmt.Sprintf("b2106%06d", i), RouteType: &rt}
		for j := 0; j < perTx; j++ {
			route := RouteFlood
			switch {
			case i%20 < 3: // 15 % direct-only
				route = RouteDirect
			case i%20 == 3 && j%2 == 1: // 5 % mixed
				route = RouteDirect
			}
			n := 1 + (i+j)%3
			pks := make([]string, n)
			for k := range pks {
				pks[k] = relays[(i*7+j*13+k*31)%nRelays]
			}
			out[i].copies = append(out[i].copies, r2106BenchObs{&StoreObs{ID: i*perTx + j + 1, wireRoute: uint8(route) + 1}, pks})
		}
	}
	return out
}

// r2106BenchFill indexes every copy as Load does and returns the store.
func r2106BenchFill(set []r2106BenchTx) *PacketStore {
	s := NewPacketStore(nil, &PacketStoreConfig{})
	hopsSeen := map[string]bool{}
	for _, t := range set {
		t.tx.Observations = t.tx.Observations[:0]
		for _, c := range t.copies {
			r2106BenchIndex(s, t.tx, c.obs, persistedRelayPath{pubkeys: c.pks, present: true}, hopsSeen)
			t.tx.Observations = append(t.tx.Observations, c.obs)
		}
	}
	return s
}

func BenchmarkRelayCount2106Index(b *testing.B) {
	set := r2106BenchSet()
	obs := 0
	for _, t := range set {
		obs += len(t.copies)
	}
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		r2106BenchFill(set)
	}
	b.ReportMetric(float64(b.Elapsed().Nanoseconds())/float64(b.N*obs), "ns/obs")
}

func BenchmarkRelayCount2106Walk(b *testing.B) {
	set := r2106BenchSet()
	s := r2106BenchFill(set)
	b.ReportAllocs()
	b.ResetTimer()
	sum := 0
	for i := 0; i < b.N; i++ {
		for _, t := range set {
			sum += s.distinctRelayCount(t.tx)
		}
	}
	b.ReportMetric(float64(b.Elapsed().Nanoseconds())/float64(b.N*len(set)), "ns/tx")
	if sum == 0 {
		b.Fatal("no relays")
	}
}

// r2106BenchIndex is the indexing call of Load for one copy.
func r2106BenchIndex(s *PacketStore, tx *StoreTx, obs *StoreObs, p persistedRelayPath, hopsSeen map[string]bool) {
	s.indexObservationRelayHops(tx, obs, p, "", "", nil, hopsSeen, nil)
}
