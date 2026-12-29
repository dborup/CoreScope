package main

// PR #1897 review (#1817): the cases the review found the rule let
// through or no test held.

import (
	"math"
	"testing"
	"time"
)

// F1: W has no filter. It hears B only weakly: it was seen relaying 3 of
// the 300 scoped floods B passed on from far, so of B's 60 unscoped far
// floods about 0.6 would have been seen. Seeing none proves nothing.
func TestReviewWeakNeighbourNoFilter1897(t *testing.T) {
	rules := defaultFirewallRules()
	m := &fwMesh{nodes: []nodeInfo{fwNode("a0a0", "repeater"), fwNode("a1a1", "repeater"), fwNode("a2a2", "repeater"),
		fwNode("b3b3", "repeater"), fwNode("c0c0", "repeater"), fwNode("d0d0", "repeater")}}
	m.spread([]string{"d0d0", "c0c0"}, 48, fwOpt{cls: 'U', ptype: 5})                        // W near
	m.spread([]string{"a0a0", "a1a1", "a2a2", "b3b3"}, 60, fwOpt{cls: 'U', ptype: 5})        // B far unscoped
	m.spread([]string{"a0a0", "a1a1", "a2a2", "b3b3", "c0c0"}, 3, fwOpt{cls: 'S', ptype: 5}) // W relays 3 ...
	m.spread([]string{"a0a0", "a1a1", "a2a2", "b3b3"}, 297, fwOpt{cls: 'S', ptype: 5})       // ... of 300 scoped
	s := m.run(t, rules).of("c0c0")
	if h, ok := firewallVerdict(s, rules); ok {
		t.Errorf("W without a filter got the badge: %+v", h) // head: upToHop hop 2, offered 60, near 48, scoped 3
	}
	// minScopedFar 5 alone would stop W (3 scoped far); the expectation
	// must stop it at head's 1 too.
	rules.MinScopedFar = 1
	if h, ok := firewallVerdict(s, rules); ok || h.Expect > 0.6+1e-9 {
		t.Errorf("W with minScopedFar 1 = %+v %v, want expect 0.6 and no badge", h, ok)
	}
}

// F1, the second text: W2 passes on 30 near scoped floods and 3 of B's 300
// scoped ones; B's 40 unscoped floods without W2 prove nothing either.
func TestReviewWeakNeighbourNoUnscoped1897(t *testing.T) {
	rules := defaultFirewallRules()
	m := &fwMesh{nodes: []nodeInfo{fwNode("a0a0", "repeater"), fwNode("a1a1", "repeater"), fwNode("a2a2", "repeater"),
		fwNode("b3b3", "repeater"), fwNode("c0c0", "repeater"), fwNode("d0d0", "repeater")}}
	m.spread([]string{"d0d0", "c0c0"}, 30, fwOpt{cls: 'S', ptype: 5})                        // W2 near scoped
	m.spread([]string{"a0a0", "a1a1", "a2a2", "b3b3", "c0c0"}, 3, fwOpt{cls: 'S', ptype: 5}) // B -> W2
	m.spread([]string{"a0a0", "a1a1", "a2a2", "b3b3"}, 297, fwOpt{cls: 'S', ptype: 5})       // B without W2
	m.spread([]string{"a0a0", "a1a1", "a2a2", "b3b3"}, 40, fwOpt{cls: 'U', ptype: 5})
	s := m.run(t, rules).of("c0c0")
	if h, ok := firewallVerdict(s, rules); ok {
		t.Errorf("W2 without a filter got the badge: %+v", h) // head: noUnscoped, offered 31, scoped 33
	}
}

// F1, N1: expect sums, over the supplying neighbours, the offers each gave
// times the share of its own far scoped floods taken; a neighbour with
// fewer than minJudge of them adds nothing. Its limit is inclusive.
func TestFirewallExpectGate1897(t *testing.T) {
	sup := func(off float64, taken, left int32) fwSupplier {
		return fwSupplier{offered: off, taken: taken, left: left}
	}
	for _, c := range []struct {
		sup      []fwSupplier
		minJudge int
		want     float64
	}{
		{[]fwSupplier{sup(60, 3, 297)}, 5, 0.6},
		{[]fwSupplier{sup(30, 6, 0)}, 5, 30},
		{[]fwSupplier{sup(30, 6, 0), sup(30, 3, 297)}, 5, 30.3},
		{[]fwSupplier{sup(30, 4, 0)}, 5, 0}, // too few to judge
		{[]fwSupplier{sup(30, 4, 0)}, 4, 30},
		{[]fwSupplier{sup(10, 0, 0)}, 1, 0},
		{nil, 1, 0},
	} {
		if got := fwExpect(c.sup, c.minJudge); math.Abs(got-c.want) > 1e-9 {
			t.Errorf("fwExpect(%+v, %d) = %v, want %v", c.sup, c.minJudge, got, c.want)
		}
	}
	// The base mesh's F: 30 far offers, 6 scoped far forwards, none of
	// R2's scoped floods without it: expect 30.
	st := fwBase().run(t, fwRules())
	h, ok := firewallVerdict(st.of("f0f0"), fwRules())
	if !ok || h.Scoped != 6 || h.ScopedOffered != 0 || h.Expect != 30 {
		t.Fatalf("F = %+v %v, want scoped 6, scoped offers 0, expect 30", h, ok)
	}
	rules := fwRules()
	rules.MinExpect = 30
	if v := verdictOf(st, "f0f0", rules); v != "hop 2" {
		t.Errorf("expect 30 = limit: %q, want hop 2", v)
	}
	rules.MinExpect = 31
	if v := verdictOf(st, "f0f0", rules); v != "" {
		t.Errorf("expect 30 < 31: %q, want none", v)
	}
	// Scoped floods R2 passes on without F, from far: offS counts them at
	// F's positions (N on) and lowers its expect.
	m := fwBase()
	m.spread([]string{"a0a0", "a1a1", "a2a2"}, 24, fwOpt{cls: 'S', ptype: 5})
	h, _ = firewallVerdict(m.run(t, fwRules()).of("f0f0"), fwRules())
	if h.ScopedOffered != 24 || math.Abs(h.Expect-30*6.0/30) > 1e-9 {
		t.Errorf("F with 24 scoped offers = %+v, want scoped offers 24, expect 6", h)
	}
	if v := verdictOf(m.run(t, fwRules()), "f0f0", fwRules()); v != "" {
		t.Errorf("F with expect 6 = %q, want none", v)
	}
	// Scoped offers below N do not count: R2's near scoped floods reach F
	// at hop 1.
	m = fwBase()
	m.spread([]string{"a2a2"}, 24, fwOpt{cls: 'S', ptype: 5})
	if h, ok := firewallVerdict(m.run(t, fwRules()).of("f0f0"), fwRules()); !ok || h.ScopedOffered != 0 || h.Expect != 30 {
		t.Errorf("F with near scoped offers = %+v %v, want them left out", h, ok)
	}
}

// F3 (M7): N equal to maxHop passes; one more does not.
func TestFirewallMaxHopBoundary1897(t *testing.T) {
	st := fwBase().run(t, fwRules())
	rules := fwRules()
	rules.MaxHop = 2
	if v := verdictOf(st, "f0f0", rules); v != "hop 2" {
		t.Errorf("hop 2 = max hop 2: %q, want hop 2", v)
	}
	rules.MaxHop = 1
	if v := verdictOf(st, "f0f0", rules); v != "" {
		t.Errorf("hop 2 > max hop 1: %q, want none", v)
	}
}

// F3 (M9): B is R's neighbour only from minEdge transmissions in which R
// was named right after B; below that B offers it nothing.
func TestFirewallMinEdge1897(t *testing.T) {
	mesh := func(heard int) *fwMesh {
		m := &fwMesh{nodes: []nodeInfo{fwNode("a0a0", "repeater"), fwNode("a1a1", "repeater"), fwNode("b2b2", "repeater"),
			fwNode("c3c3", "repeater"), fwNode("d4d4", "repeater")}}
		m.spread([]string{"d4d4", "c3c3"}, 48, fwOpt{cls: 'U', ptype: 5})         // R near
		m.spread([]string{"a0a0", "a1a1", "b2b2"}, 30, fwOpt{cls: 'U', ptype: 5}) // B far
		m.spread([]string{"a0a0", "a1a1", "b2b2", "c3c3"}, heard, fwOpt{cls: 'S', ptype: 5})
		m.spread([]string{"a0a0", "a1a1", "d4d4", "c3c3"}, 6, fwOpt{cls: 'S', ptype: 5})
		return m
	}
	rules := fwRules() // minEdge 3
	if got := mesh(2).run(t, rules).of("c3c3").offU.sumFrom(0); got != 0 {
		t.Errorf("heard B in 2 < 3 packets: offered %d, want 0", got)
	}
	st := mesh(3).run(t, rules)
	if got := st.of("c3c3").offU.sumFrom(3); got != 30 {
		t.Errorf("heard B in 3 packets: offered %d from hop 3, want 30", got)
	}
	if v := verdictOf(st, "c3c3", rules); v != "hop 2" {
		t.Errorf("R = %q, want hop 2", v)
	}
	rules.MinEdge = 4
	if v := verdictOf(mesh(3).run(t, rules), "c3c3", rules); v != "" {
		t.Errorf("minEdge 4: R = %q, want none", v)
	}
}

// F3 (M10): the second text, too, needs no possible unscoped forward: an
// ambiguous hop that could be it rules it out.
func TestFirewallNoUnscopedAmbiguous1897(t *testing.T) {
	m := fwBase()
	m.nodes = append(m.nodes, fwNode("d0d0aa", "repeater"), fwNode("d0d0bb", "repeater"))
	m.spread([]string{"a0a000", "a1a100", "a2a200", "d0d0aa"}, 48, fwOpt{cls: 'S', ptype: 5})
	if v := verdictOf(m.run(t, fwRules()), "d0d0aa", fwRules()); v != "none" {
		t.Fatalf("D = %q before the ambiguous hop, want no unscoped flood", v)
	}
	for k := 0; k < 12; k++ {
		m.add([]string{"a0a0", "a1a1", "d0d0"}, fwOpt{cls: 'U', ptype: 5, hour: 6 + k})
	}
	st := m.run(t, fwRules())
	if got := st.of("d0d0aa").ambUMax.sumFrom(0); got != 12 {
		t.Errorf("possible unscoped forwards = %d, want 12", got)
	}
	if v := verdictOf(st, "d0d0aa", fwRules()); v != "" {
		t.Errorf("D = %q, want none", v)
	}
}

// F3 (M14): the first text counts scoped floods from hop N on only. K
// passes on scoped floods near (hop 1) and none from far, though R2
// offered it six: a general flood.max, no badge.
func TestFirewallScopedFarOnly1897(t *testing.T) {
	m := fwBase()
	m.nodes = append(m.nodes, fwNode("4141", "repeater"))
	m.spread([]string{"a2a2", "4141"}, 48, fwOpt{cls: 'U', ptype: 5})
	m.spread([]string{"a2a2", "4141"}, 6, fwOpt{cls: 'S', ptype: 5})
	st := m.run(t, fwRules())
	s := st.of("4141")
	if s.fwdSMax.sumFrom(0) != 6 || s.offU.sumFrom(2) != 30 || s.offS.sumFrom(2) != 6 {
		t.Fatalf("K scoped %d, offered %d, scoped offers %d: want 6, 30 and 6", s.fwdSMax.sumFrom(0), s.offU.sumFrom(2), s.offS.sumFrom(2))
	}
	if h, ok := firewallVerdict(s, fwRules()); ok || h.Scoped != 0 {
		t.Errorf("K = %+v %v, want scoped 0 from hop 2 and no badge", h, ok)
	}
}

// F4: floods a hidden or blacklisted repeater passed on are nobody's
// offers, so they cannot be the ground for a badge.
func TestFirewallHiddenNeighbour1897(t *testing.T) {
	m := &fwMesh{nodes: []nodeInfo{fwNode("a0a0", "repeater"), fwNode("a1a1", "repeater"), fwNode("b2b2", "repeater"),
		fwNode("c3c3", "repeater"), fwNode("d4d4", "repeater")}}
	m.spread([]string{"d4d4", "c3c3"}, 48, fwOpt{cls: 'U', ptype: 5})
	m.spread([]string{"a0a0", "a1a1", "b2b2"}, 30, fwOpt{cls: 'U', ptype: 5}) // hidden B, far
	m.spread([]string{"a0a0", "a1a1", "b2b2", "c3c3"}, 6, fwOpt{cls: 'S', ptype: 5})
	rules := fwRules()
	if v := verdictOf(m.run(t, rules), "c3c3", rules); v != "hop 2" {
		t.Fatalf("R = %q with B visible, want hop 2", v)
	}
	r := newPropResolver(m.nodes, nil, nil)
	hb := fwKey("b2b2")
	in := firewallInput{txs: m.txs, r: r, active: len(m.nodes), from: fwNow.Add(-7 * 24 * time.Hour), now: fwNow, minEdge: 3,
		hides: func(pk, name string) bool { return pk == hb }}
	st := buildFirewallStats(in)
	if s := st.of("c3c3"); s.offU.sumFrom(0) != 0 || s.fwdUMin.sumFrom(0) != 48 || s.fwdSMax.sumFrom(0) != 6 {
		t.Errorf("R with B hidden: offered %d, near %d, scoped %d; want 0, 48, 6 (its own forwards stay)", s.offU.sumFrom(0), s.fwdUMin.sumFrom(0), s.fwdSMax.sumFrom(0))
	}
	if v := verdictOf(st, "c3c3", rules); v != "" {
		t.Errorf("R = %q with B hidden, want none", v)
	}
}

// F4: the pass hides what the badges hide: the blacklist, hidden names and
// hidden keys.
func TestBadgeHides1897(t *testing.T) {
	cfg := &Config{NodeBlacklist: []string{fwKey("b1b1")}, HiddenNamePrefixes: []string{"zzHidden"}}
	p := &hiddenPredicate{snap: &hiddenIdentitySnapshot{pk: map[string]struct{}{fwKey("c2c2"): {}}}, cfg: cfg}
	h := badgeHides(cfg, p)
	for _, c := range []struct {
		pk, name string
		want     bool
	}{{fwKey("b1b1"), "B", true}, {fwKey("a0a0"), "zzHidden relay", true}, {fwKey("c2c2"), "C", true}, {fwKey("a0a0"), "A", false}} {
		if got := h(c.pk, c.name); got != c.want {
			t.Errorf("hides(%s, %q) = %v, want %v", c.pk[:4], c.name, got, c.want)
		}
	}
	if badgeHides(nil, nil)(fwKey("a0a0"), "A") {
		t.Error("nothing configured hides nothing")
	}
}

// F5: R has a general flood.max (no scoped flood from far), and a node
// that shares its 2-byte prefix but never adverted passes on a scoped
// flood from far, credited to R (an unknown prefix is not ambiguous).
func TestFirewallPrefixTwinScopedFar1897(t *testing.T) {
	mesh := func(twin int, scopedOffers int) *fwMesh {
		m := &fwMesh{nodes: []nodeInfo{fwNode("a0a0", "repeater"), fwNode("a1a1", "repeater"), fwNode("a2a2", "repeater"), fwNode("4242", "repeater")}}
		m.spread([]string{"a0a0", "a1a1", "a2a2"}, 30, fwOpt{cls: 'U', ptype: 5}) // R2 far, offered to R at hop 3
		m.spread([]string{"a2a2", "4242"}, 48, fwOpt{cls: 'U', ptype: 5})         // R near
		// The twin, behind a hop nobody holds: no edge to R.
		m.spread([]string{"a0a0", "a1a1", "b9b9", "4242"}, twin, fwOpt{cls: 'S', ptype: 5})
		// Scoped floods R2 passed on from far without R (general flood.max).
		m.spread([]string{"a0a0", "a1a1", "a2a2"}, scopedOffers, fwOpt{cls: 'S', ptype: 5})
		return m
	}
	scopedFar1 := fwRules() // MinScopedFar 1
	def := defaultFirewallRules()
	def.MinNear = 5
	// Neighbours offered scoped floods from far it never carried: expect
	// rules the twin out at any minScopedFar.
	st := mesh(1, 20).run(t, scopedFar1)
	if h, ok := firewallVerdict(st.of("4242"), scopedFar1); ok || h.Scoped != 1 || h.Expect >= 10 {
		t.Errorf("twin with scoped offers = %+v %v, want scoped 1, expect < 10, no badge", h, ok)
	}
	// No scoped offer from far at all. The twin's credit came from no
	// neighbour, so it says nothing about R2, which supplied every offer
	// and passed R no scoped flood (N1: per neighbour). Under the share
	// per repeater it made the share 1/1 and gave the badge at
	// minScopedFar 1; now expect is 0 at any minScopedFar.
	st = mesh(1, 0).run(t, scopedFar1)
	if h, ok := firewallVerdict(st.of("4242"), scopedFar1); ok || h.Scoped != 1 || h.ScopedOffered != 0 || h.Expect != 0 {
		t.Errorf("twin, no scoped offers, minScopedFar 1 = %+v %v, want scoped 1, expect 0, no badge", h, ok)
	}
	if h, ok := firewallVerdict(st.of("4242"), def); ok {
		t.Errorf("twin, no scoped offers, default minScopedFar %d = %+v, want none", def.MinScopedFar, h)
	}
	if v := verdictOf(mesh(4, 0).run(t, def), "4242", def); v != "" {
		t.Errorf("four twin credits = %q, want none", v)
	}
}

// F4: the scheduled pass reads with the badges' hidden rule.
func TestFirewallPassInputHides1897(t *testing.T) {
	realInactive := func(t *testing.T, db *DB, now time.Time) {
		for _, c := range []string{"role TEXT", "lat REAL", "lon REAL"} {
			mustExec(t, db, `ALTER TABLE inactive_nodes ADD COLUMN `+c)
		}
	}
	w := newWorld1002(t, cfg1002(), realInactive)
	w.addTx(time.Hour, 3, []obs1002{obsNamed(n1002AarC)})
	w.store.signalStartupLoadDone()
	in, ok := w.srv.firewallInputAt(defaultFirewallRules(), time.Now())
	if !ok || in.hides == nil || len(in.txs) != 1 || in.minEdge != 3 {
		t.Fatalf("input ok=%v hides=%v txs=%d minEdge=%d", ok, in.hides != nil, len(in.txs), in.minEdge)
	}
	if !in.hides(pk1002(n1002Black), "relay") || !in.hides(pk1002(n1002AarN), "zzHidden relay") || in.hides(pk1002(n1002AarN), "Aarhus N") {
		t.Error("the pass's hidden rule differs from the badges'")
	}
}

// N3: a key hidden only by the snapshot's SQL (here its observer name),
// with a visible node name, while the store holds no advert of it and the
// snapshot is fresh: the store's transmission predicate is nil then, and
// the pass must still hide it, as the badge build does.
func TestFirewallPassInputHiddenKey1897(t *testing.T) {
	obsName := func(t *testing.T, db *DB, now time.Time) {
		for _, c := range []string{"role TEXT", "lat REAL", "lon REAL"} {
			mustExec(t, db, `ALTER TABLE inactive_nodes ADD COLUMN `+c)
		}
		mustExec(t, db, `INSERT INTO observers (id, name, iata, last_seen, first_seen) VALUES (?, 'zzHidden observer', 'CPH', ?, '2026-01-01T00:00:00Z')`,
			pk1002(n1002ObsName), now.Add(-time.Minute).Format(time.RFC3339))
	}
	w := newWorld1002(t, cfg1002(), obsName)
	w.addTx(time.Hour, 3, []obs1002{obsNamed(n1002AarC)})
	w.store.rebuildHiddenIdentities()
	w.store.signalStartupLoadDone()
	w.store.mu.RLock()
	locked := w.store.hiddenPredicateLocked()
	w.store.mu.RUnlock()
	if locked != nil {
		t.Fatalf("precondition: the store's transmission predicate = %+v, want nil", locked)
	}
	in, ok := w.srv.firewallInputAt(defaultFirewallRules(), time.Now())
	if !ok || in.hides == nil {
		t.Fatalf("input ok=%v hides=%v", ok, in.hides != nil)
	}
	if !in.hides(pk1002(n1002ObsName), "Frb observer") {
		t.Error("a key hidden by its observer name only is not hidden from the pass")
	}
	if in.hides(pk1002(n1002AarN), "Aarhus N") {
		t.Error("a visible node is hidden")
	}
}

// nodeBadges.firewall.minExpect: read like the other limits, at least 1;
// a missing, zero or negative value keeps the default 10.
func TestFirewallMinExpectConfig1897(t *testing.T) {
	v := func(n int) *int { return &n }
	for _, c := range []struct {
		in   *int
		want int
	}{{nil, 10}, {v(25), 25}, {v(1), 1}, {v(0), 10}, {v(-3), 10}} {
		cfg := &Config{NodeBadges: &NodeBadgesConfig{Firewall: &FirewallBadgeConfig{MinExpect: c.in}}}
		if r, on := cfg.FirewallRules(); !on || r.MinExpect != c.want || r.MinScopedFar != 5 {
			t.Errorf("minExpect %v: rules %+v on=%v, want minExpect %d, minScopedFar 5", c.in, r, on, c.want)
		}
	}
	cfg := &Config{NodeBadges: &NodeBadgesConfig{Firewall: &FirewallBadgeConfig{MinScopedFar: v(1)}}}
	if r, _ := cfg.FirewallRules(); r.MinScopedFar != 1 {
		t.Errorf("minScopedFar 1 override: %+v", r)
	}
}
