package main

import (
	"fmt"
	"testing"
)

// #1023 M2 perf proof (AGENTS.md rule 0): redacting hidden hops is one map
// lookup per hop of a served packet, nothing when no key can be hidden. The
// store is M1's benchmark store (30K packets, 2K nodes, 50 named 🚫); the
// paths are 30K resolved paths of 1–8 hops over the same 2K keys, so about
// 2.5 % of hops (and more of the paths) belong to a hidden identity.

func hopBenchPaths(n, nodes int) [][]*string {
	keys := make([]*string, nodes)
	for i := range keys {
		k := fmt.Sprintf("%064x", i+1)
		keys[i] = &k
	}
	paths := make([][]*string, n)
	for i := range paths {
		rp := make([]*string, 1+i%8)
		for j := range rp {
			if (i+j)%5 == 4 {
				continue // an unresolved hop
			}
			rp[j] = keys[(i*7+j*13)%nodes]
		}
		paths[i] = rp
	}
	return paths
}

// BenchmarkHiddenHopsRedact30K serves every one of 30K paths once: the
// cost of the list, the detail, the batch observations and the WebSocket
// summed over a 30K-packet store.
func BenchmarkHiddenHopsRedact30K(b *testing.B) {
	s := hidBenchStore(b, 30000, 2000, 50, "off")
	paths := hopBenchPaths(30000, 2000)
	for _, m := range hidBenchModes {
		hidBenchConfigure(s, m.prefixes)
		b.Run(m.name, func(b *testing.B) {
			b.ReportAllocs()
			for i := 0; i < b.N; i++ {
				hops := s.hiddenHopPredicate()
				for _, rp := range paths {
					_ = hops.redactPath(rp)
				}
			}
		})
	}
}

// BenchmarkHiddenHopsBroadcast is one poll's WebSocket batch at its cap
// (100 transmissions + 500 observations).
func BenchmarkHiddenHopsBroadcast600(b *testing.B) {
	s := hidBenchStore(b, 30000, 2000, 50, "off")
	paths := hopBenchPaths(600, 2000)
	msgs := make([]map[string]interface{}, len(paths))
	for j := range msgs {
		msgs[j] = map[string]interface{}{"packet": map[string]interface{}{}}
	}
	for _, m := range hidBenchModes {
		hidBenchConfigure(s, m.prefixes)
		b.Run(m.name, func(b *testing.B) {
			b.ReportAllocs()
			for i := 0; i < b.N; i++ {
				// Each message carries its stored path again (the same
				// two map writes in every mode), then the poll redacts.
				for j, msg := range msgs {
					msg["resolved_path"] = paths[j]
					msg["packet"].(map[string]interface{})["resolved_path"] = paths[j]
				}
				hops := s.hiddenHopPredicate()
				for _, msg := range msgs {
					hops.redactBroadcast(msg)
				}
			}
		})
	}
}

// TestHiddenHopsRedactAllocs enforces the claim: with no hiding configured
// or nobody hidden the predicate is nil and serving 30K paths allocates
// nothing; with 50 hidden only the paths that have a hidden hop are copied.
// AllocsPerRun counts every goroutine's allocations, and on a busy CI
// runner under -race a full test run adds a few (37 on 1365 copies were
// seen), so the bound has a constant plus 10 % slack: still far below one
// allocation per hop (about 4.5 per path), the regression it guards.
func TestHiddenHopsRedactAllocs(t *testing.T) {
	s := hidBenchStore(t, 30000, 2000, 50, "off")
	paths := hopBenchPaths(30000, 2000)
	run := func(prefixes []string) (allocs float64, copied int) {
		hidBenchConfigure(s, prefixes)
		hops := s.hiddenHopPredicate()
		for _, rp := range paths {
			if out := hops.redactPath(rp); len(rp) > 0 && &out[0] != &rp[0] {
				copied++
			}
		}
		least := -1.0
		for trial := 0; trial < 3; trial++ {
			a := testing.AllocsPerRun(3, func() {
				hops := s.hiddenHopPredicate()
				for _, rp := range paths {
					_ = hops.redactPath(rp)
				}
			})
			if least < 0 || a < least {
				least = a
			}
		}
		return least, copied
	}
	for _, m := range hidBenchModes[:2] {
		if a, c := run(m.prefixes); a > 5 || c != 0 {
			t.Errorf("%s: %v allocs, %d paths copied; want none", m.name, a, c)
		}
		// Nothing can be hidden: no predicate, one pointer test per path.
		if s.hiddenHopPredicate() != nil {
			t.Errorf("%s: a hop predicate although no key can be hidden", m.name)
		}
	}
	a, c := run(hidBenchModes[2].prefixes)
	if c == 0 || a > float64(c)*1.1+5 {
		t.Errorf("50 hidden: %v allocs for %d copied paths; want one per copied path", a, c)
	}
	if s.hiddenHopPredicate() == nil {
		t.Fatal("50 hidden: nil predicate")
	}
}
