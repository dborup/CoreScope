package main

import (
	"fmt"
	"math/rand"
	"testing"
	"time"
)

// #1806 part B: the cost LIFTED adds to the Wire's snapshot build (at most
// once a minute, only while somebody reads the Wire), next to the
// Propagation tab's own answer for the same 8 days. 2,000 long pairs
// (4,000 repeaters), each heard in 10 random hours of the 8 days with two
// transmissions, plus a 3-hour opening of 60 pairs: about 20,000
// edge-hours and 40,000 transmissions.
func wireLiftedBenchStore(b *testing.B) *PacketStore {
	b.Helper()
	const pairs = 2000
	nodes := make([]nodeInfo, 0, 2*pairs)
	for i := 0; i < pairs; i++ {
		nodes = append(nodes, propNode(fmt.Sprintf("%04x", 0x1000+i), "repeater", 50.0),
			propNode(fmt.Sprintf("%04x", 0x8000+i), "repeater", 52.0))
	}
	s, r := propTestStore(nodes, nil)
	rng := rand.New(rand.NewSource(1806))
	id := 0
	add := func(i int, at time.Time) {
		for k := 0; k < 2; k++ {
			id++
			path := fmt.Sprintf(`["%04X","%04X"]`, 0x1000+i, 0x8000+i)
			s.prop.addTx(r, propTx(id, RouteFlood, at, propObs("x", path)))
		}
	}
	for i := 0; i < pairs; i++ {
		for h := 0; h < 10; h++ {
			add(i, propTestNow.Add(-time.Duration(1+rng.Intn(8*24))*time.Hour))
		}
	}
	for h := 3; h <= 5; h++ {
		for i := 0; i < 60; i++ {
			add(i, wireLiftHour(-h))
		}
	}
	return s
}

func BenchmarkWireLifted(b *testing.B) {
	s := wireLiftedBenchStore(b)
	if got := wireLiftedFacts(s, propTestNow); len(got) == 0 {
		b.Fatal("the benchmark's opening gave no LIFTED fact")
	}
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		s.wireLifted(propTestNow)
	}
}

// The tab's answer for the same 8 days (snapshot with rows, judgement,
// lists), for comparison: the Wire does not call it.
func BenchmarkWireLiftedVsPropagationTab(b *testing.B) {
	s := wireLiftedBenchStore(b)
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		s.prop.judged.Store(nil) // judge again, as a new hour or new ingest does
		s.GetPropagation(8 * 24)
	}
}
