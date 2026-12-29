package main

// #1817 — the Firewall pass's cost. TestFirewallPassBound1817 holds the
// shape that does not depend on the machine: three walks, each path read
// once per walk, and no allocation per observation (doubling the
// observations does not add allocations). The benchmarks measure a pass
// and the read-locked header copy on 2 million synthetic observations:
//
//	go test -run '^$' -bench 'Firewall.*1817' -benchmem -benchtime 3x .

import (
	"fmt"
	"math/rand"
	"strings"
	"testing"
	"time"
)

// fwSynth is a synthetic mesh: nRep repeaters with distinct 2-byte
// prefixes on a ring of neighbours, nTx transmissions of obsPerTx
// observations each, paths of 1..8 hops along the ring, unscoped and scoped
// floods and adverts, over the seven days before fwNow.
func fwSynth(nRep, nTx, obsPerTx int, seed int64) ([]nodeInfo, []firewallTx) {
	rng := rand.New(rand.NewSource(seed))
	nodes := make([]nodeInfo, nRep)
	pfx := make([]string, nRep)
	for i := range nodes {
		pfx[i] = fmt.Sprintf("%04x", 0x1000+i*7)
		nodes[i] = fwNode(pfx[i]+fmt.Sprintf("%02x", i%251), "repeater")
	}
	start := fwNow.Add(-7 * 24 * time.Hour)
	txs := make([]firewallTx, nTx)
	var b strings.Builder
	for t := range txs {
		raw := "1500" // GRP_TXT, FLOOD
		route := RouteFlood
		switch rng.Intn(10) {
		case 0:
			raw, route = "140000000000", RouteTransportFlood // GRP_TXT, transport code 0
		case 1:
			raw = "1100" // ADVERT, FLOOD
		case 2, 3, 4:
			raw, route = "143412000000", RouteTransportFlood // scoped GRP_TXT
		}
		at := start.Add(time.Duration(rng.Int63n(int64(7 * 24 * time.Hour)))).Format(time.RFC3339)
		src := rng.Intn(nRep)
		obs := make([]*StoreObs, obsPerTx)
		for o := range obs {
			b.Reset()
			b.WriteByte('[')
			hops := 1 + rng.Intn(8)
			for h := 0; h < hops; h++ {
				if h > 0 {
					b.WriteByte(',')
				}
				b.WriteByte('"')
				b.WriteString(strings.ToUpper(pfx[(src+h+o%3)%nRep]))
				b.WriteByte('"')
			}
			b.WriteByte(']')
			obs[o] = &StoreObs{PathJSON: b.String(), Timestamp: at, wireRoute: uint8(route + 1)}
		}
		rt := route
		txs[t] = firewallTxOf(&StoreTx{RawHex: raw, RouteType: &rt, Observations: obs})
	}
	return nodes, txs
}

// fwSynthInput is the pass's input over the synthetic mesh. Its hidden
// rule looks every node up, as badgeHides does, and hides none, so the
// work is the same as without it (PR #1897 F4: the lookup's cost counts).
func fwSynthInput(nodes []nodeInfo, txs []firewallTx) firewallInput {
	hidden := map[string]struct{}{}
	return firewallInput{txs: txs, r: newPropResolver(nodes, nil, nil), active: len(nodes), from: fwNow.Add(-7 * 24 * time.Hour), now: fwNow, minEdge: 3,
		hides: func(pk, _ string) bool { _, ok := hidden[pk]; return ok }}
}

// Three walks, each reading every flood observation of the window once, and
// no allocation per observation: twice the observations (same mesh,
// same neighbours) cost no more allocations than a small constant.
func TestFirewallPassBound1817(t *testing.T) {
	nodes, txs := fwSynth(300, 4000, 7, 1)
	in := fwSynthInput(nodes, txs)
	st := buildFirewallStats(in)
	eligible := 0
	rd := &fwObsReader{in: &in, relay: make([]bool, len(in.r.nodes))}
	for i := range in.txs {
		for _, o := range in.txs[i].obs {
			if _, _, ok := rd.read(&in.txs[i], o); ok {
				eligible++
			}
		}
	}
	if st.passes != 3 || st.paths != 3*eligible || eligible != 4000*7 {
		t.Fatalf("passes %d, paths %d, want 3 and 3 × %d (of %d)", st.passes, st.paths, eligible, 4000*7)
	}
	half := fwSynthInput(nodes, txs[:2000])
	allocHalf := testing.AllocsPerRun(3, func() { buildFirewallStats(half) })
	allocAll := testing.AllocsPerRun(3, func() { buildFirewallStats(in) })
	if allocAll > allocHalf+64 {
		t.Errorf("allocations grow with the observations: %.0f for 14,000, %.0f for 28,000", allocHalf, allocAll)
	}
	t.Logf("allocations: %.0f for 14,000 observations, %.0f for 28,000", allocHalf, allocAll)
}

// BenchmarkFirewallPass2M1817: one pass over 2,002,000 observations
// (286,000 transmissions of 7, like the live store's 5.5 M over 7 days
// scaled down), 1,200 repeaters.
func BenchmarkFirewallPass2M1817(b *testing.B) {
	nodes, txs := fwSynth(1200, 286000, 7, 2)
	in := fwSynthInput(nodes, txs)
	buildFirewallStats(in) // parse every timestamp once, as the store caches them
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		st := buildFirewallStats(in)
		if len(st.byPK) == 0 {
			b.Fatal("no counts")
		}
	}
}

// BenchmarkFirewallCopy2M1817: the read-locked part, copyFirewallTxs over
// 286,000 transmissions.
func BenchmarkFirewallCopy2M1817(b *testing.B) {
	_, txs := fwSynth(1200, 286000, 7, 3)
	s := &PacketStore{}
	for i := range txs {
		s.packets = append(s.packets, &StoreTx{ID: i, RawHex: "1500", Observations: txs[i].obs})
	}
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		if got := s.copyFirewallTxs(); len(got) != len(txs) {
			b.Fatal(len(got))
		}
	}
}
