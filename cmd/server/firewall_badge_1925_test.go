package main

// #1925 — the Firewall badge's stricter rule, one test per change: not
// taken only after the neighbour (N1, probe W), the depth of the offers
// (F1), a transmission seen with the repeater in either class (F2), a full
// path (F3), the split boundary (F7), the hours held (F4), the gap and the
// keep limit. The meshes use the review's helpers (lab, send, base,
// result: firewall_badge_independent_1925_test.go): A=a111 B=b222 R=c333
// D=d444 E=e555 F=f666; U unscoped, S scoped; base(n, s) is n near
// unscoped floods (R at hop 1: N 2) and s scoped floods R took from B at
// depth 2.

import (
	"fmt"
	"math"
	"strings"
	"testing"
	"time"
)

// fwHeld checks R's verdict and expect.
func fwHeld(t *testing.T, m *fwMesh, wantHeld bool, wantE float64) firewallHolder {
	t.Helper()
	h, ok := result(t, m)
	if ok != wantHeld || math.Abs(h.Expect-wantE) > 1e-9 {
		t.Errorf("held %v expect %v, want held %v expect %v", ok, h.Expect, wantHeld, wantE)
	}
	return h
}

// fwSupplierOf is R's supplier with key prefix p (nil: none).
func fwSupplierOf(t *testing.T, m *fwMesh, p string) *fwSupplier {
	t.Helper()
	s := m.run(t, defaultFirewallRules()).of("c333")
	for i := range s.suppliers {
		if s.suppliers[i].pk == fwKey(p) {
			return &s.suppliers[i]
		}
	}
	return nil
}

// Probe W (PR #1897 review N1): R stands between B and E and carries
// scoped floods both ways. A flood R passed on to a neighbour says nothing
// about whether it hears that neighbour: each share stays 10 of 10, not
// 10 of 20, and expect is 18, not 9.
func TestFirewallBetweenTwoNeighbours1925(t *testing.T) {
	m := lab()
	send(m, 30, 'U', 10, "d444 c333")
	send(m, 10, 'S', 10, "a111 b222 c333 e555") // from B, on to E
	send(m, 10, 'S', 10, "f666 e555 c333 b222") // from E, on to B
	send(m, 9, 'U', 10, "a111 b222")
	send(m, 9, 'U', 10, "f666 e555")
	fwHeld(t, m, true, 18)
	for _, p := range []string{"b222", "e555"} {
		if x := fwSupplierOf(t, m, p); x == nil || x.taken != 10 || x.left != 0 || x.offered != 9 {
			t.Errorf("supplier %s = %+v, want offered 9, taken 10, left 0", p, x)
		}
	}
}

// N1: a scoped flood of B's counts as not taken only when R stands after
// B's lowest position: not when R was named before B, nor at the same
// position in another copy; after B (not right after it) it still does.
func TestFirewallNotTakenOnlyAfter1925(t *testing.T) {
	for _, c := range []struct {
		name string
		path []string
		also []string
		held bool
		e    float64
	}{
		{"R named before B", []string{"f666", "c333", "b222"}, nil, true, 10},
		{"R at B's position in another copy", []string{"a111", "b222"}, []string{`["d444","c333"]`}, true, 10},
		{"R after B, not right after it", []string{"a111", "b222", "e555", "c333"}, nil, false, 5},
	} {
		t.Run(c.name, func(t *testing.T) {
			m := base(30, 5)
			send(m, 10, 'U', 10, "a111 b222")
			for i := 0; i < 5; i++ {
				m.add(c.path, fwOpt{cls: 'S', ptype: 5, hour: 10, also: c.also})
			}
			fwHeld(t, m, c.held, c.e)
		})
	}
}

// F1: an unscoped offer at depth d counts with the share of the
// neighbour's scoped floods at depth d or deeper: a hop limit that let
// those through would have let the offer through too. Shallower ones
// prove nothing (a general flood.max), in both variants; fewer than
// minScopedFar from that deep: the offer adds nothing.
func TestFirewallDepth1925(t *testing.T) {
	for _, c := range []struct {
		name  string
		build func() *fwMesh
		held  bool
		e     float64
	}{
		{"controls as deep", func() *fwMesh {
			m := base(30, 5)
			send(m, 10, 'U', 10, "a111 b222")
			return m
		}, true, 10},
		{"deeper controls count", func() *fwMesh {
			m := lab()
			send(m, 30, 'U', 10, "d444 c333")
			send(m, 5, 'S', 10, "f666 a111 b222 c333") // depth 3
			send(m, 10, 'U', 10, "a111 b222")          // depth 2
			return m
		}, true, 10},
		{"shallower controls do not", func() *fwMesh {
			m := base(30, 5)                       // depth 2
			send(m, 10, 'U', 10, "f666 a111 b222") // depth 3
			return m
		}, false, 0},
		{"per depth, two neighbours", func() *fwMesh {
			m := lab()
			send(m, 30, 'U', 10, "d444 c333")
			send(m, 5, 'S', 10, "a111 b222 c333")      // B: 5 of 5 at depth 2 ...
			send(m, 10, 'U', 10, "f666 a111 b222")     // ... no help at depth 3: 0
			send(m, 5, 'S', 10, "f666 a111 e555 c333") // E: 5 of 5 at depth 3
			send(m, 5, 'S', 10, "a111 e555")           // E: 0 of 5 at depth 2
			send(m, 10, 'U', 10, "a111 e555")          // depth 2: 10 × 5/10
			send(m, 10, 'U', 10, "f666 a111 e555")     // depth 3: 10 × 5/5
			return m
		}, true, 15},
		{"too few from that deep", func() *fwMesh {
			m := lab()
			send(m, 30, 'U', 10, "d444 c333")
			send(m, 1, 'S', 10, "a111 b222 c333")      // depth 2
			send(m, 4, 'S', 10, "f666 a111 b222 c333") // depth 3: 4 < 5
			send(m, 10, 'U', 10, "a111 b222")          // 10 × 5/5
			send(m, 10, 'U', 10, "f666 a111 b222")     // nothing
			return m
		}, true, 10},
		{"no unscoped flood seen: shallower controls do not", func() *fwMesh {
			m := lab()
			send(m, 30, 'S', 10, "a111 b222 c333")
			send(m, 10, 'U', 10, "f666 a111 b222")
			return m
		}, false, 0},
		{"no unscoped flood seen: deeper controls count", func() *fwMesh {
			m := lab()
			send(m, 30, 'S', 10, "f666 a111 b222 c333")
			send(m, 10, 'U', 10, "a111 b222")
			send(m, 10, 'U', 10, "f666 a111 b222")
			return m
		}, true, 20},
	} {
		t.Run(c.name, func(t *testing.T) { fwHeld(t, c.build(), c.held, c.e) })
	}
}

// fwTwoCopies is one transmission of class cls with two observations:
// first and second, each on its own route (RouteFlood or
// RouteTransportFlood), in that order.
func fwTwoCopies(m *fwMesh, cls byte, first []string, firstRoute int, second string, secondRoute int) {
	m.add(first, fwOpt{cls: cls, ptype: 5, hour: 10, also: []string{second}})
	tx := &m.txs[len(m.txs)-1]
	tx.obs[0].wireRoute, tx.obs[1].wireRoute = uint8(firstRoute+1), uint8(secondRoute+1)
}

// F2: a transmission whose path holds R in any copy (unscoped, scoped or
// neither class) is no offer R missed and no scoped flood R left; one with
// both classes proves no scoped flood taken. In either storage order.
func TestFirewallSeenInEitherClass1925(t *testing.T) {
	for _, c := range []struct {
		name    string
		build   func() *fwMesh
		held    bool
		e       float64
		offered int
	}{
		{"unscoped first, R in a copy of neither class", func() *fwMesh {
			m := base(30, 5)
			for i := 0; i < 10; i++ { // the frame says plain flood: the transport copy is neither class
				fwTwoCopies(m, 'U', []string{"a111", "b222"}, RouteFlood, `["a111","b222","c333"]`, RouteTransportFlood)
			}
			return m
		}, false, 0, 0},
		{"scoped first, both classes", func() *fwMesh {
			m := base(30, 4)
			send(m, 10, 'U', 10, "a111 b222")
			for i := 0; i < 10; i++ {
				fwTwoCopies(m, 'S', []string{"a111", "b222", "c333"}, RouteTransportFlood, `["a111","b222"]`, RouteFlood)
			}
			return m
		}, false, 0, 10}, // 4 taken: too few to judge
		{"unscoped copy first, both classes", func() *fwMesh {
			m := base(30, 4)
			send(m, 10, 'U', 10, "a111 b222")
			for i := 0; i < 10; i++ {
				fwTwoCopies(m, 'S', []string{"a111", "b222"}, RouteFlood, `["a111","b222","c333"]`, RouteTransportFlood)
			}
			return m
		}, false, 0, 10},
		{"R in the unscoped copy only: not left", func() *fwMesh {
			m := base(30, 5)
			send(m, 10, 'U', 10, "a111 b222")
			for i := 0; i < 5; i++ {
				fwTwoCopies(m, 'S', []string{"a111", "b222"}, RouteTransportFlood, `["d444","c333"]`, RouteFlood)
			}
			return m
		}, true, 10, 10},
		// R right after B in both copies (B at depth 3 in the scoped one,
		// R at hop 1 in the unscoped one, so N stays 2): neither taken
		// nor left, whichever copy is stored first.
		{"both classes, R right after B in both, scoped first: neither", func() *fwMesh {
			m := base(30, 5)
			send(m, 10, 'U', 10, "a111 b222")
			for i := 0; i < 5; i++ {
				fwTwoCopies(m, 'S', []string{"1000", "1001", "b222", "c333"}, RouteTransportFlood, `["b222","c333"]`, RouteFlood)
			}
			return m
		}, true, 10, 10},
		{"both classes, R right after B in both, unscoped first: neither", func() *fwMesh {
			m := base(30, 5)
			send(m, 10, 'U', 10, "a111 b222")
			for i := 0; i < 5; i++ {
				fwTwoCopies(m, 'S', []string{"b222", "c333"}, RouteFlood, `["1000","1001","b222","c333"]`, RouteTransportFlood)
			}
			return m
		}, true, 10, 10},
		{"both classes, R after B: still left", func() *fwMesh {
			m := base(30, 5)
			send(m, 10, 'U', 10, "a111 b222")
			for i := 0; i < 5; i++ {
				fwTwoCopies(m, 'S', []string{"a111", "b222", "e555", "c333"}, RouteTransportFlood, `["a111","b222"]`, RouteFlood)
			}
			return m
		}, false, 5, 10},
	} {
		t.Run(c.name, func(t *testing.T) {
			if h := fwHeld(t, c.build(), c.held, c.e); h.Offered != c.offered {
				t.Errorf("offered %d, want %d", h.Offered, c.offered)
			}
		})
	}
}

// fwFiller is n hops no key holds, of size bytes each.
func fwFiller(n, size int) []string {
	out := make([]string, n)
	for i := range out {
		out[i] = fmt.Sprintf("%0*x", size*2, 0x10<<(8*(size-1))+i)
	}
	return out
}

// F3: a copy whose path at the neighbour is full (the firmware's 64 bytes:
// Mesh::routeRecvPacket) is no offer, and no scoped flood of the
// neighbour's to judge it by. 2-byte hashes: room after position 30, none
// after 31; 3-byte: room after 19, none after 20.
func TestFirewallPathFull1925(t *testing.T) {
	for _, c := range []struct {
		size            int
		room, full      int
		r, b, d         string
		wantOffered     int
		wantLeftFromFar int32
	}{
		{2, 30, 31, "c333", "b222", "d444", 10, 0},
		{3, 19, 20, "c33300", "b22200", "d44400", 10, 0},
	} {
		t.Run(fmt.Sprintf("%d-byte", c.size), func(t *testing.T) {
			m := &fwMesh{}
			for _, p := range []string{c.r, c.b, c.d} {
				m.nodes = append(m.nodes, fwNode(p, "repeater"))
			}
			path := func(n int, tail ...string) string {
				return strings.Join(append(fwFiller(n, c.size), tail...), " ")
			}
			send(m, 30, 'U', 10, c.d+" "+c.r)
			send(m, 5, 'S', 10, path(c.room, c.b, c.r)) // taken, at the last depth with room
			send(m, 10, 'U', 10, path(c.room, c.b))     // offers
			send(m, 10, 'U', 10, path(c.full, c.b))     // full: no offer
			send(m, 5, 'S', 10, path(c.full, c.b))      // full: not left
			rules := defaultFirewallRules()
			s := m.run(t, rules).of(c.r)
			h, ok := firewallVerdict(s, rules)
			if !ok || h.Offered != c.wantOffered || len(s.suppliers) != 1 || s.suppliers[0].left != c.wantLeftFromFar || math.Abs(h.Expect-10) > 1e-9 {
				t.Errorf("%+v %v, suppliers %+v; want offered %d, left 0, expect 10, held", h, ok, s.suppliers, c.wantOffered)
			}
		})
	}
	if !fwRoom(30, 2) || fwRoom(31, 2) || !fwRoom(19, 3) || fwRoom(20, 3) || fwRoom(0, 0) != true {
		t.Error("fwRoom boundary")
	}
}

// F7: ten offers split between any number of neighbours reach the limit of
// 10; a value genuinely below it stays out.
func TestFirewallSplitBoundary1925(t *testing.T) {
	rules := defaultFirewallRules()
	verdict := func(sup []fwSupplier) (firewallHolder, bool) {
		z := &fwStats{suppliers: sup}
		z.offU[0], z.fwdSMax[0] = 10, 30
		return firewallVerdict(z, rules)
	}
	for k := 1; k <= 12; k++ {
		sup := make([]fwSupplier, k)
		for i := range sup {
			sup[i] = fwSupplier{pk: fmt.Sprint(i), taken: 5}
			for j := 0; j < 10; j++ {
				sup[i].offered += 1 / float64(k) // as walk 3 adds a split offer
			}
		}
		if h, ok := verdict(sup); !ok {
			t.Errorf("%d neighbours: expect %.17g, no badge", k, h.Expect)
		}
	}
	for _, sup := range [][]fwSupplier{
		{{offered: 9.99, taken: 5}},
		{{offered: 10, taken: 99999, left: 1}}, // 9.9999
	} {
		if h, ok := verdict(sup); ok {
			t.Errorf("expect %.17g got the badge", h.Expect)
		}
	}
}

// F4: the badge says the hours of the window the store holds, never more
// than the window; under 23 whole such hours (firewallMinHours) no
// repeater gets it.
func TestFirewallCoverageHours1925(t *testing.T) {
	for _, c := range []struct {
		seconds float64
		days    int
		want    int
	}{
		{30*3600 + 59, 7, 30}, {10 * 24 * 3600, 7, 168}, {7 * 24 * 3600, 7, 168}, {24*3600 - 1, 7, 23}, {0, 7, 0}, {50 * 3600, 1, 24},
	} {
		if got := firewallCoveredHours(NodeAnalyticsCoverage{Seconds: c.seconds}, c.days); got != c.want {
			t.Errorf("%v s over %d days = %d hours, want %d", c.seconds, c.days, got, c.want)
		}
	}
	m := base(30, 5)
	send(m, 10, 'U', 10, "a111 b222")
	st := m.run(t, defaultFirewallRules())
	if snap := firewallSnapshotOf(st, defaultFirewallRules(), fwNow, 22); len(snap.holders) != 0 || snap.hours != 22 {
		t.Errorf("22 hours: %+v, want no holder", snap)
	}
	if snap := firewallSnapshotOf(st, defaultFirewallRules(), fwNow, 23); len(snap.holders) != 1 || snap.hours != 23 {
		t.Errorf("23 hours: %+v, want R", snap)
	}
}

// PR #1932 review, finding 1: a store with retentionHours 24 holds 23
// whole hours right after its load (its first packet a little after the
// load's cutoff), so the first pass can still give the badge; with 22 it
// cannot.
func TestFirewallRetentionRightAfterLoad1932(t *testing.T) {
	m := base(30, 5)
	send(m, 10, 'U', 10, "a111 b222")
	st := m.run(t, defaultFirewallRules())
	for _, c := range []struct {
		retention float64
		hours     int
		holders   int
	}{
		{24, 23, 1}, {22, 21, 0},
	} {
		// The load took its cutoff at its own time - retention; its oldest
		// packet came 5 minutes after that cutoff, and the pass runs 2
		// minutes after the load: 23.95 hours held, 23 whole ones.
		now := fwNow
		load := now.Add(-2 * time.Minute)
		ps := &PacketStore{loaded: true, retentionHours: c.retention}
		ps.analyticsHistory = nodeAnalyticsHistory{known: true, reason: "available_history",
			from: load.Add(-time.Duration(c.retention*float64(time.Hour)) + 5*time.Minute)}
		hours, reason := ps.firewallHours(7, now)
		snap := firewallSnapshotOf(st, defaultFirewallRules(), now, hours)
		if hours != c.hours || len(snap.holders) != c.holders || reason != "available_history" {
			t.Errorf("retention %v h: %d hours (%s), %d holders; want %d hours, %d holders", c.retention, hours, reason, len(snap.holders), c.hours, c.holders)
		}
	}
}

// The gap: a repeater with 1 to minNear-1 near unscoped floods holds "only
// up to hop N" when it passed on minScoped scoped floods, as one with none
// does; every other limit stays.
func TestFirewallGap1925(t *testing.T) {
	rules := defaultFirewallRules()
	for _, c := range []struct {
		name                        string
		n, near, scoped0, scopedFar int
		taken, left                 int32
		want                        bool
	}{
		{"1 near, 30 scoped", 2, 1, 25, 5, 5, 0, true},
		{"1 near, 29 scoped", 2, 1, 24, 5, 5, 0, false},
		{"29 near, 29 scoped", 2, 29, 24, 5, 5, 0, false},
		{"30 near, 5 scoped", 2, 30, 0, 5, 5, 0, true},
		{"1 near, 30 scoped, 4 from far", 2, 1, 26, 4, 5, 0, false},
		{"1 near, 30 scoped, hop 5", 5, 1, 25, 5, 5, 0, false},
		{"1 near, 30 scoped, expect 9", 2, 1, 25, 5, 9, 1, false},
	} {
		z := &fwStats{suppliers: []fwSupplier{{offered: 10, taken: c.taken, left: c.left}}}
		z.fwdUMax[c.n-1], z.fwdUMin[c.n-1] = int32(c.near), int32(c.near)
		z.offU[c.n] = 10
		z.fwdSMax[0], z.fwdSMax[c.n] = int32(c.scoped0), int32(c.scopedFar)
		if h, ok := firewallVerdict(z, rules); ok != c.want {
			t.Errorf("%s: %+v %v, want %v", c.name, h, ok, c.want)
		}
	}
	// The issue's case: one near unscoped flood, at hop 0, and many scoped.
	m := lab()
	send(m, 1, 'U', 10, "c333")
	send(m, 40, 'S', 10, "a111 b222 c333")
	send(m, 10, 'U', 10, "a111 b222")
	if h := fwHeld(t, m, true, 10); h.Variant != firewallUpToHop || h.Hop != 1 || h.Near != 1 {
		t.Errorf("%+v, want only up to hop 1 with 1 near", h)
	}
}

// Get and keep: expect 10 gets the badge, a holder of the pass before
// with the same variant and hop keeps it down to 8. Hiding, an ambiguous
// hop or a new far flood end it at once; after a restart (no pass before)
// it needs 10 again.
func TestFirewallKeep1925(t *testing.T) {
	rules := defaultFirewallRules()
	none := func(e float64) *fwStats {
		z := &fwStats{suppliers: []fwSupplier{{offered: e, taken: 5}}}
		z.offU[0], z.fwdSMax[0] = 20, 30
		return z
	}
	upTo := func(n int, e float64) *fwStats {
		z := &fwStats{suppliers: []fwSupplier{{offered: e, taken: 5}}}
		z.fwdUMax[n-1], z.fwdUMin[n-1], z.offU[n], z.fwdSMax[n] = 30, 30, 20, 5
		return z
	}
	was := func(v string, hop int) *firewallHolder { return &firewallHolder{Variant: v, Hop: hop} }
	amb := none(12)
	amb.ambUMax[0] = 1
	for _, c := range []struct {
		name     string
		s        *fwStats
		prev     *firewallHolder
		want     bool
		wantKept bool
	}{
		{"no holder, 9.5", none(9.5), nil, false, false},
		{"no holder, 10", none(10), nil, true, false},
		{"holder, 9.5", none(9.5), was(firewallNoUnscoped, 0), true, true},
		{"holder, 8", none(8), was(firewallNoUnscoped, 0), true, true},
		{"holder, 7.99", none(7.99), was(firewallNoUnscoped, 0), false, false},
		{"holder, 10", none(10), was(firewallNoUnscoped, 0), true, false},
		{"holder of another text", none(9.5), was(firewallUpToHop, 2), false, false},
		{"holder, same hop", upTo(2, 9), was(firewallUpToHop, 2), true, true},
		{"holder, a new far flood", upTo(3, 9), was(firewallUpToHop, 2), false, false},
		{"holder, a first unscoped flood", upTo(1, 9), was(firewallNoUnscoped, 0), false, false},
		{"holder, an ambiguous hop", amb, was(firewallNoUnscoped, 0), false, false},
	} {
		h, ok := firewallVerdictAfter(c.s, rules, c.prev)
		if ok != c.want || h.Kept != c.wantKept {
			t.Errorf("%s: %+v %v, want %v kept %v", c.name, h, ok, c.want, c.wantKept)
		}
	}

	// Pass after pass: the snapshot remembers its holders.
	at := func(z *fwStats, hidden bool) *firewallStats {
		z.hidden = hidden
		return &firewallStats{byPK: map[string]*fwStats{fwKey("c333"): z}}
	}
	held := func(s *firewallSnapshot) bool { _, ok := s.holders[fwKey("c333")]; return ok }
	first := firewallNextSnapshot(nil, at(none(10), false), rules, fwNow, 168)
	kept := firewallNextSnapshot(first, at(none(9), false), rules, fwNow, 168)
	restart := firewallNextSnapshot(nil, at(none(9), false), rules, fwNow, 168)
	hidden := firewallNextSnapshot(first, at(none(12), true), rules, fwNow, 168)
	shown := firewallNextSnapshot(hidden, at(none(9), false), rules, fwNow, 168)
	again := firewallNextSnapshot(kept, at(none(8.5), false), rules, fwNow, 168)
	if !held(first) || !held(kept) || held(restart) || held(hidden) || held(shown) || !held(again) || kept.kept() != 1 || first.kept() != 0 {
		t.Errorf("first %v kept %v restart %v hidden %v shown %v again %v", held(first), held(kept), held(restart), held(hidden), held(shown), held(again))
	}

	// The pass marks a hidden repeater, so it is no holder.
	m := base(30, 5)
	send(m, 10, 'U', 10, "a111 b222")
	in := fwSynthInput(m.nodes, m.txs)
	in.hides = func(pk, _ string) bool { return pk == fwKey("c333") }
	st := buildFirewallStats(in)
	if s := st.of("c333"); s == nil || !s.hidden || len(firewallSnapshotOf(st, rules, fwNow, 168).holders) != 0 {
		t.Errorf("hidden R: %+v", s)
	}

	// Config: minExpectKeep, never above minExpect.
	nine, twelve, six := 9, 12, 6
	for _, c := range []struct {
		f    FirewallBadgeConfig
		want int
	}{
		{FirewallBadgeConfig{}, 8},
		{FirewallBadgeConfig{MinExpectKeep: &nine}, 9},
		{FirewallBadgeConfig{MinExpectKeep: &twelve}, 10},
		{FirewallBadgeConfig{MinExpect: &six}, 6},
	} {
		f := c.f
		cfg := &Config{NodeBadges: &NodeBadgesConfig{Firewall: &f}}
		if r, _ := cfg.FirewallRules(); r.MinExpectKeep != c.want {
			t.Errorf("%+v: minExpectKeep %d, want %d", c.f, r.MinExpectKeep, c.want)
		}
	}
}

// The scheduled pass remembers the holders of the pass before: a second
// pass on the same data keeps them, and the snapshot's hours follow the
// store's coverage (1 hour held: no holder).
func TestFirewallPassRemembers1925(t *testing.T) {
	prev := &firewallSnapshot{builtAt: fwNow.Add(-time.Hour), hours: 168, holders: map[string]firewallHolder{fwKey("c333"): {Variant: firewallUpToHop, Hop: 2}}}
	m := base(30, 9)
	send(m, 1, 'S', 10, "a111 b222")  // B's share 9/10
	send(m, 10, 'U', 10, "a111 b222") // expect 9
	st := m.run(t, defaultFirewallRules())
	if snap := firewallNextSnapshot(prev, st, defaultFirewallRules(), fwNow, 168); len(snap.holders) != 1 || !snap.holders[fwKey("c333")].Kept {
		t.Errorf("kept: %+v", snap.holders)
	}
	if snap := firewallNextSnapshot(prev, st, defaultFirewallRules(), fwNow, 1); len(snap.holders) != 0 {
		t.Errorf("1 hour held: %+v", snap.holders)
	}
}
