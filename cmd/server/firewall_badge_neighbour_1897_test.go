package main

// PR #1897 second review, N1: the expectation is per supplying neighbour.
// The cases are the review's probes P3, P3b, P4 and P6 (P1 and P2 are
// TestReviewWeakNeighbourNoFilter1897 and TestReviewWeakNeighbourNoUnscoped1897).

import (
	"math"
	"testing"
)

// fwP3 is R (c0c0) without a filter. Its strong neighbour A (e4e4) passes
// it far scoped floods (R relays 200 of 210) and, with farUnscoped > 0,
// that many far unscoped ones R relays too (P3b). It hears B (b3b3) only
// weakly: R relays 3 of B's 300 far scoped floods, and none of B's 60 far
// unscoped ones.
func fwP3(farUnscoped int) *fwMesh {
	m := &fwMesh{nodes: []nodeInfo{fwNode("a0a0", "repeater"), fwNode("a1a1", "repeater"), fwNode("a2a2", "repeater"),
		fwNode("b3b3", "repeater"), fwNode("c0c0", "repeater"), fwNode("d0d0", "repeater"), fwNode("e4e4", "repeater")}}
	m.spread([]string{"d0d0", "c0c0"}, 48, fwOpt{cls: 'U', ptype: 5})                        // R near
	m.spread([]string{"a0a0", "a1a1", "a2a2", "b3b3"}, 60, fwOpt{cls: 'U', ptype: 5})        // B far unscoped
	m.spread([]string{"a0a0", "a1a1", "a2a2", "b3b3", "c0c0"}, 3, fwOpt{cls: 'S', ptype: 5}) // R relays 3 ...
	m.spread([]string{"a0a0", "a1a1", "a2a2", "b3b3"}, 297, fwOpt{cls: 'S', ptype: 5})       // ... of B's 300
	m.spread([]string{"a0a0", "a1a1", "e4e4", "c0c0"}, 200, fwOpt{cls: 'S', ptype: 5})       // R relays 200 ...
	m.spread([]string{"a0a0", "a1a1", "e4e4"}, 10, fwOpt{cls: 'S', ptype: 5})                // ... of A's 210
	m.spread([]string{"a0a0", "a1a1", "a2a2", "e4e4", "c0c0"}, farUnscoped, fwOpt{cls: 'U', ptype: 5})
	return m
}

// P3: next to a real firewall A (no far unscoped flood from it), R's
// share over all neighbours is 203 / 510, which gave expect 23.9 and the
// badge. B supplied every unscoped offer, and R took 1 % of B's far scoped
// floods: expect 0.6.
func TestFirewallFirewallNeighbour1897(t *testing.T) {
	rules := defaultFirewallRules()
	s := fwP3(0).run(t, rules).of("c0c0")
	h, ok := firewallVerdict(s, rules)
	if s.offS.sumFrom(2) != 307 || h.Scoped != 203 || h.Offered != 60 {
		t.Fatalf("R = %+v, scoped offers %d: want offered 60, scoped 203, scoped offers 307", h, s.offS.sumFrom(2))
	}
	if ok || math.Abs(h.Expect-0.6) > 1e-9 {
		t.Errorf("R next to a firewall = %+v %v, want expect 0.6 (B's share) and no badge", h, ok)
	}
}

// P3b: A has no filter and passes on far unscoped floods R relays: R's
// unscoped hops reach hop 4, N = 5 > maxHop.
func TestFirewallOpenNeighbour1897(t *testing.T) {
	rules := defaultFirewallRules()
	h, ok := firewallVerdict(fwP3(30).run(t, rules).of("c0c0"), rules)
	if ok || h.Variant != firewallUpToHop || h.Hop != 5 {
		t.Errorf("R next to an open A = %+v %v, want hop 5 and no badge", h, ok)
	}
}

// P4: R has a general flood.max 3. R2 passed on 100 scoped floods from far
// that R never carried, and a never-adverted prefix twin gives R 6 scoped
// far credits (>= minScopedFar) behind a hop nobody holds, so from no
// neighbour. R2's share is 0: no badge.
func TestFirewallGeneralFloodMaxTwin1897(t *testing.T) {
	m := &fwMesh{nodes: []nodeInfo{fwNode("a0a0", "repeater"), fwNode("a1a1", "repeater"), fwNode("a2a2", "repeater"), fwNode("4242", "repeater")}}
	m.spread([]string{"a2a2", "4242"}, 48, fwOpt{cls: 'U', ptype: 5})
	m.spread([]string{"a0a0", "a1a1", "a2a2"}, 60, fwOpt{cls: 'U', ptype: 5})
	m.spread([]string{"a0a0", "a1a1", "a2a2"}, 100, fwOpt{cls: 'S', ptype: 5})
	m.spread([]string{"a0a0", "a1a1", "b9b9", "4242"}, 6, fwOpt{cls: 'S', ptype: 5})
	rules := defaultFirewallRules()
	h, ok := firewallVerdict(m.run(t, rules).of("4242"), rules)
	if ok || h.Scoped != 6 || h.Offered != 60 || h.Expect != 0 {
		t.Errorf("general flood.max with twin credits = %+v %v, want scoped 6, offered 60, expect 0, no badge", h, ok)
	}
}

// P6: a real flood.max.unscoped in a quiet area: R2 passed on 6 scoped
// floods from far and F relayed all of them, so its 30 unscoped offers
// would be expected: the badge.
func TestFirewallQuietRealFilter1897(t *testing.T) {
	rules := defaultFirewallRules()
	h, ok := firewallVerdict(fwBase().run(t, rules).of("f0f0"), rules)
	if !ok || h.Variant != firewallUpToHop || h.Hop != 2 || h.Expect != 30 {
		t.Errorf("quiet real filter = %+v %v, want hop 2, expect 30 and the badge", h, ok)
	}
}

// fwSum is a supplier's totals, its depths (#1925) left out: comparable.
type fwSum struct {
	pk          string
	offered     float64
	taken, left int32
}

func fwTotals(x fwSupplier) fwSum { return fwSum{x.pk, x.offered, x.taken, x.left} }

// An offer two neighbours passed on is split between them, and a scoped
// flood counts as taken from B only when R was named right after B: one R
// was seen with from E only is not taken from B.
func TestFirewallSupplierSplit1897(t *testing.T) {
	m := &fwMesh{nodes: []nodeInfo{fwNode("a0a0", "repeater"), fwNode("a1a1", "repeater"), fwNode("b3b3", "repeater"),
		fwNode("c0c0", "repeater"), fwNode("d0d0", "repeater"), fwNode("e4e4", "repeater")}}
	viaE := []string{`["a0a0","a1a1","e4e4"]`}
	m.spread([]string{"d0d0", "c0c0"}, 48, fwOpt{cls: 'U', ptype: 5})                     // R near
	m.spread([]string{"a0a0", "a1a1", "b3b3"}, 40, fwOpt{cls: 'U', ptype: 5, also: viaE}) // B and E, far
	m.spread([]string{"a0a0", "a1a1", "b3b3"}, 30, fwOpt{cls: 'S', ptype: 5, also: []string{`["a0a0","a1a1","e4e4","c0c0"]`}})
	m.spread([]string{"a0a0", "a1a1", "b3b3"}, 30, fwOpt{cls: 'S', ptype: 5})        // B's, left
	m.spread([]string{"a0a0", "a1a1", "b3b3", "c0c0"}, 3, fwOpt{cls: 'S', ptype: 5}) // B's, taken
	rules := defaultFirewallRules()
	s := m.run(t, rules).of("c0c0")
	want := []fwSupplier{{pk: fwKey("b3b3"), offered: 20, taken: 3, left: 60}, {pk: fwKey("e4e4"), offered: 20, taken: 30, left: 0}}
	if len(s.suppliers) != 2 || fwTotals(s.suppliers[0]) != fwTotals(want[0]) || fwTotals(s.suppliers[1]) != fwTotals(want[1]) {
		t.Fatalf("suppliers = %+v, want %+v", s.suppliers, want)
	}
	h, ok := firewallVerdict(s, rules)
	if e := 20*3/63.0 + 20; !ok || math.Abs(h.Expect-e) > 1e-9 {
		t.Errorf("R = %+v %v, want expect %v and the badge", h, ok, e)
	}
}

// Walk 3 counts the offers walk 2 counts: per repeater, its suppliers'
// parts add up to its unscoped offers from far on.
func TestFirewallSupplierSum1897(t *testing.T) {
	nodes, txs := fwSynth(300, 4000, 7, 1)
	st := buildFirewallStats(fwSynthInput(nodes, txs))
	with := 0
	for pk, s := range st.byPK {
		want := s.offU.sumFrom(s.far())
		sum := 0.0
		for _, x := range s.suppliers {
			sum += x.offered
		}
		if math.Abs(sum-float64(want)) > 1e-6 {
			t.Errorf("%.8s: suppliers' offers %v, offers from far %d", pk, sum, want)
		}
		if len(s.suppliers) > 0 {
			with++
		}
	}
	if with == 0 {
		t.Fatal("no repeater with suppliers: the case is empty")
	}
}

// Second delta review F1 (P7): R has no filter. It sits right behind a
// real firewall C (e4e4) that carries B's scoped floods, and hears B
// itself only now and then: 6 of 300. B's 60 far unscoped floods stop at
// C, and R would hear about 1 of them. No badge.
func TestFirewallDownstreamOfFirewall1897(t *testing.T) {
	m := &fwMesh{nodes: []nodeInfo{fwNode("a0a0", "repeater"), fwNode("a1a1", "repeater"), fwNode("b3b3", "repeater"),
		fwNode("c0c0", "repeater"), fwNode("d0d0", "repeater"), fwNode("e4e4", "repeater")}}
	m.spread([]string{"e4e4", "c0c0", "d0d0"}, 48, fwOpt{cls: 'U', ptype: 5})                  // near, from C
	m.spread([]string{"a0a0", "a1a1", "b3b3"}, 60, fwOpt{cls: 'U', ptype: 5})                  // far, stopped at C
	m.spread([]string{"a0a0", "a1a1", "b3b3", "e4e4", "c0c0"}, 294, fwOpt{cls: 'S', ptype: 5}) // B's, by way of C
	m.spread([]string{"a0a0", "a1a1", "b3b3", "c0c0"}, 6, fwOpt{cls: 'S', ptype: 5})           // straight from B
	rules := defaultFirewallRules()
	s := m.run(t, rules).of("c0c0")
	if want := (fwSupplier{pk: fwKey("b3b3"), offered: 60, taken: 6, left: 294}); len(s.suppliers) != 1 || fwTotals(s.suppliers[0]) != fwTotals(want) {
		t.Fatalf("suppliers = %+v, want %+v", s.suppliers, want)
	}
	if h, ok := firewallVerdict(s, rules); ok || math.Abs(h.Expect-1.2) > 1e-9 {
		t.Errorf("no filter, behind a firewall = %+v %v, want expect 1.2 and no badge", h, ok)
	}
}

// Second delta review F2: a scoped flood that would reach R at exactly hop
// N is far enough to judge B by, and one in an hour R was not seen active
// in says nothing.
func TestFirewallSupplierEdges1897(t *testing.T) {
	m := &fwMesh{nodes: []nodeInfo{fwNode("a0a0", "repeater"), fwNode("b3b3", "repeater"), fwNode("c0c0", "repeater"), fwNode("d0d0", "repeater")}}
	m.spread([]string{"d0d0", "c0c0"}, 48, fwOpt{cls: 'U', ptype: 5})         // R near: N is 2
	m.spread([]string{"a0a0", "b3b3"}, 20, fwOpt{cls: 'U', ptype: 5})         // would reach R at hop 2
	m.spread([]string{"a0a0", "b3b3", "c0c0"}, 12, fwOpt{cls: 'S', ptype: 5}) // taken at hop 2
	m.spread([]string{"a0a0", "b3b3"}, 4, fwOpt{cls: 'S', ptype: 5})          // left
	for i := 0; i < 10; i++ {
		m.add([]string{"a0a0", "b3b3"}, fwOpt{cls: 'S', ptype: 5, day: 5, hour: 3}) // R was not seen that day
	}
	s := m.run(t, defaultFirewallRules()).of("c0c0")
	if want := (fwSupplier{pk: fwKey("b3b3"), offered: 20, taken: 12, left: 4}); s.far() != 2 || len(s.suppliers) != 1 || fwTotals(s.suppliers[0]) != fwTotals(want) {
		t.Fatalf("far %d, suppliers = %+v, want 2 and %+v", s.far(), s.suppliers, want)
	}
}

// N5: a scoped flood a neighbour passed on in a packet with an ambiguous
// hop that could be R is set aside: no scoped offer (offS) and not left
// by that neighbour. Only the 8 without one count.
func TestFirewallAmbiguousScopedOffer1897(t *testing.T) {
	m := &fwMesh{nodes: []nodeInfo{fwNode("a0a0", "repeater"), fwNode("a1a1", "repeater"), fwNode("a2a2", "repeater"),
		fwNode("d0d0aa", "repeater"), fwNode("d0d0bb", "repeater")}}
	m.spread([]string{"a0a000", "a1a100", "a2a200", "d0d0aa"}, 24, fwOpt{cls: 'S', ptype: 5}) // R heard R2, every hour
	m.spread([]string{"a0a0", "a1a1", "a2a2"}, 12, fwOpt{cls: 'U', ptype: 5})                 // far unscoped offers
	m.spread([]string{"a0a0", "a1a1", "a2a2", "d0d0"}, 20, fwOpt{cls: 'S', ptype: 5})         // could be R
	m.spread([]string{"a0a0", "a1a1", "a2a2"}, 8, fwOpt{cls: 'S', ptype: 5})                  // left by R2
	s := m.run(t, fwRules()).of("d0d0aa")
	if got := s.offS.sumFrom(0); got != 8 {
		t.Errorf("scoped offers = %d, want 8 (the 20 with an ambiguous hop set aside)", got)
	}
	if got := s.ambSMax.sumFrom(0); got != 20 {
		t.Errorf("possible scoped forwards = %d, want 20", got)
	}
	if len(s.suppliers) != 1 || s.suppliers[0].taken != 24 || s.suppliers[0].left != 8 || s.suppliers[0].offered != 12 {
		t.Errorf("suppliers = %+v, want R2: offered 12, taken 24, left 8", s.suppliers)
	}
}
