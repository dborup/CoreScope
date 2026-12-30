package main

// #1817 — the Firewall badge's pass (firewall_badge.go): one table test per
// case of the plan, on small synthetic meshes. The whole measurement
// script's mesh is firewall_badge_parity_1817_test.go.

import (
	"fmt"
	"strings"
	"testing"
	"time"
)

// fwKey is a 64-hex key starting with prefix.
func fwKey(prefix string) string { return prefix + strings.Repeat("0", 64-len(prefix)) }

func fwNode(prefix, role string) nodeInfo {
	return nodeInfo{PublicKey: fwKey(prefix), Name: "N " + prefix, Role: role, Lat: 55.4, Lon: 10.4, HasGPS: true}
}

// The test window: seven days ending at fwNow.
var fwNow = time.Date(2026, 12, 20, 0, 0, 0, 0, time.UTC)

// fwRules are the measurement script's selftest limits (M 5 near
// forwards, 1 scoped far), with the default expectation gate (#1897 F1).
func fwRules() firewallRules {
	return firewallRules{MaxHop: 4, MinOffered: 10, MinExpect: 10, MinExpectKeep: 8, MinNear: 5, MinScopedFar: 1, MinScoped: 30, MinEdge: 3, Days: 7}
}

// fwMesh builds transmissions like the script's tx(): a frame per class.
type fwMesh struct {
	nodes    []nodeInfo
	inactive []nodeInfo
	txs      []firewallTx
	n        int
}

type fwOpt struct {
	cls     byte // 'U' unscoped FLOOD, 'Z' TRANSPORT_FLOOD code 0, 'S' scoped
	ptype   int
	day     int
	hour    int
	dir     string
	also    []string
	oneByte bool
}

// add is one transmission with path (prefixes as written: the hop tokens).
func (m *fwMesh) add(path []string, o fwOpt) {
	m.n++
	ptype := o.ptype
	var raw string
	route := RouteFlood
	switch o.cls {
	case 'Z':
		raw, route = fmt.Sprintf("%02x0000000000", ptype<<2), RouteTransportFlood
	case 'S':
		raw, route = fmt.Sprintf("%02x3412000000", ptype<<2), RouteTransportFlood
	default:
		raw = fmt.Sprintf("%02x00", ptype<<2|1)
	}
	day := o.day
	if day == 0 {
		day = 1
	}
	ts := fwNow.Add(-7 * 24 * time.Hour).Add(time.Duration(day)*24*time.Hour + time.Duration(o.hour)*time.Hour + time.Duration(m.n%3000)*time.Second)
	var obs []*StoreObs
	for _, p := range append([]string{`["` + strings.Join(path, `","`) + `"]`}, o.also...) {
		obs = append(obs, &StoreObs{PathJSON: p, Timestamp: ts.Format(time.RFC3339), Direction: o.dir, wireRoute: uint8(route + 1)})
	}
	rt := route
	tx := &StoreTx{RawHex: raw, RouteType: &rt, Observations: obs}
	m.txs = append(m.txs, firewallTxOf(tx))
}

// spread is count transmissions over days 1 and 3, one per hour.
func (m *fwMesh) spread(path []string, count int, o fwOpt) {
	for k := 0; k < count; k++ {
		o.day = 1
		if k%48 >= 24 {
			o.day = 3
		}
		o.hour = k % 24
		m.add(path, o)
	}
}

func (m *fwMesh) run(t testing.TB, rules firewallRules) *firewallStats {
	t.Helper()
	combined := append(append([]nodeInfo{}, m.nodes...), m.inactive...)
	r := newPropResolver(combined, nil, nil)
	return buildFirewallStats(firewallInput{txs: m.txs, r: r, active: len(m.nodes), from: fwNow.Add(-time.Duration(rules.Days) * 24 * time.Hour), now: fwNow, minEdge: rules.MinEdge})
}

func (st *firewallStats) of(prefix string) *fwStats {
	return st.byPK[fwKey(prefix)]
}

// verdictOf is firewallVerdict of the repeater with key prefix ("" none).
func verdictOf(st *firewallStats, prefix string, rules firewallRules) string {
	s := st.of(prefix)
	if s == nil {
		return ""
	}
	h, ok := firewallVerdict(s, rules)
	if !ok {
		return ""
	}
	if h.Variant == firewallNoUnscoped {
		return "none"
	}
	return fmt.Sprintf("hop %d", h.Hop)
}

// The base mesh: R0 R1 R2 a chain; R2 offers its unscoped floods at hop 3
// to every repeater that heard it. F passes on near unscoped floods
// behind R2 and scoped floods from far: the badge "only up to hop 2".
func fwBase() *fwMesh {
	m := &fwMesh{nodes: []nodeInfo{fwNode("a0a0", "repeater"), fwNode("a1a1", "repeater"), fwNode("a2a2", "repeater"),
		fwNode("f0f0", "repeater"), fwNode("a4a4", "repeater")}}
	for k := 0; k < 30; k++ {
		day := 1
		if k >= 15 {
			day = 3
		}
		m.add([]string{"a0a0", "a1a1", "a2a2"}, fwOpt{cls: 'U', ptype: 5, day: day, hour: 6 + k%15})
	}
	m.spread([]string{"a2a2", "f0f0", "a4a4"}, 48, fwOpt{cls: 'U', ptype: 5})
	m.spread([]string{"a0a0", "a1a1", "a2a2", "f0f0", "a4a4"}, 6, fwOpt{cls: 'S', ptype: 5})
	return m
}

func TestFirewallUpToHop1817(t *testing.T) {
	st := fwBase().run(t, fwRules())
	s := st.of("f0f0")
	if s == nil {
		t.Fatal("no counts for F")
	}
	h, ok := firewallVerdict(s, fwRules())
	if !ok || h.Variant != firewallUpToHop || h.Hop != 2 || h.Offered != 30 || h.Near != 48 || h.Scoped != 6 {
		t.Fatalf("verdict = %+v %v, want only up to hop 2, offered 30, near 48, scoped 6", h, ok)
	}
	// R4 passes on far unscoped floods: no badge.
	if v := verdictOf(st, "a4a4", fwRules()); v != "" {
		t.Errorf("R4 = %q, want none", v)
	}
}

// The firmware drops a copy it has already seen before any hop limit: a
// far copy of a packet the repeater passed on near is no offer.
func TestFirewallDuplicateBeforeLimit1817(t *testing.T) {
	m := &fwMesh{nodes: []nodeInfo{fwNode("a0a0", "repeater"), fwNode("a1a1", "repeater"), fwNode("b1b1", "repeater"), fwNode("b2b2", "repeater")}}
	m.spread([]string{"b1b1", "b2b2"}, 48, fwOpt{cls: 'U', ptype: 5})
	m.spread([]string{"a0a0", "a1a1", "b1b1", "b2b2"}, 6, fwOpt{cls: 'S', ptype: 5})
	for k := 0; k < 30; k++ {
		m.add([]string{"7f7f", "b2b2"}, fwOpt{cls: 'U', ptype: 5, hour: 6 + k%15, also: []string{`["a0a0","a1a1","b1b1"]`}})
	}
	st := m.run(t, fwRules())
	if got := st.of("b2b2").offU.sumFrom(0); got != 0 {
		t.Errorf("P offered %d, want 0: every far copy came after a near forward", got)
	}
}

// TRANSPORT_FLOOD with transport code 0 is unscoped (RoutingPolicy.h).
func TestFirewallCodeZero1817(t *testing.T) {
	m := fwBase()
	m.spread([]string{"a0a0", "a1a1", "a2a2", "f0f0"}, 3, fwOpt{cls: 'Z', ptype: 5})
	st := m.run(t, fwRules())
	if v := verdictOf(st, "f0f0", fwRules()); v != "" {
		t.Errorf("F = %q, want none: it passed on code-0 floods at hop 4", v)
	}
	if got := st.of("f0f0").fwdUMax.sumFrom(3); got != 3 {
		t.Errorf("F's far unscoped forwards = %d, want 3 code-0 ones", got)
	}
	// Code-0 offers count as unscoped offers.
	m2 := fwBase()
	for k := range m2.txs[:30] {
		if k%5 == 0 {
			m2.txs[k].code = fwCodeZero
			m2.txs[k].obs[0].wireRoute = RouteTransportFlood + 1
		}
	}
	if got := m2.run(t, fwRules()).of("f0f0").offU.sumFrom(2); got != 30 {
		t.Errorf("offers with code-0 ones = %d, want 30", got)
	}
}

// Adverts are left out (flood.max.advert defaults to 8).
func TestFirewallAdvertsLeftOut1817(t *testing.T) {
	m := fwBase()
	for k := 0; k < 20; k++ {
		m.add([]string{"a0a0", "a1a1", "a2a2", "f0f0"}, fwOpt{cls: 'U', ptype: PayloadADVERT, hour: k})
	}
	if v := verdictOf(m.run(t, fwRules()), "f0f0", fwRules()); v != "hop 2" {
		t.Errorf("F = %q, want hop 2: its far adverts do not count", v)
	}
}

// An edge repeater never passes on scoped floods from far either.
func TestFirewallEdgeRepeater1817(t *testing.T) {
	m := fwBase()
	m.nodes = append(m.nodes, fwNode("e0e0", "repeater"))
	m.spread([]string{"a2a2", "e0e0"}, 48, fwOpt{cls: 'U', ptype: 5})
	st := m.run(t, fwRules())
	if v := verdictOf(st, "e0e0", fwRules()); v != "" {
		t.Errorf("G = %q, want none (no scoped far)", v)
	}
	if st.of("e0e0").offU.sumFrom(2) < 10 {
		t.Errorf("G should have been offered far floods")
	}
}

// A general flood.max stops scoped floods too: no badge.
func TestFirewallGeneralFloodMax1817(t *testing.T) {
	m := fwBase()
	m.nodes = append(m.nodes, fwNode("4040", "repeater"))
	m.spread([]string{"a2a2", "4040"}, 48, fwOpt{cls: 'U', ptype: 5})
	m.spread([]string{"a0a0", "4040"}, 6, fwOpt{cls: 'S', ptype: 5})
	st := m.run(t, fwRules())
	if got := st.of("4040").fwdSMax.sumFrom(2); got != 0 {
		t.Errorf("J scoped far = %d, want 0", got)
	}
	if v := verdictOf(st, "4040", fwRules()); v != "" {
		t.Errorf("J = %q, want none", v)
	}
}

// A neighbour that filters first: no far offer reaches the repeater.
func TestFirewallNeighbourFiltersFirst1817(t *testing.T) {
	m := fwBase()
	m.nodes = append(m.nodes, fwNode("5050", "repeater"), fwNode("5151", "repeater"))
	m.spread([]string{"5050", "5151"}, 48, fwOpt{cls: 'U', ptype: 5})
	m.spread([]string{"a0a0", "a1a1", "5050", "5151"}, 6, fwOpt{cls: 'S', ptype: 5})
	st := m.run(t, fwRules())
	if got := st.of("5151").offU.sumFrom(2); got != 0 {
		t.Errorf("E offered far %d, want 0", got)
	}
	if v := verdictOf(st, "5151", fwRules()); v != "" {
		t.Errorf("E = %q, want none", v)
	}
}

// A repeater that was off: offers in hours it was not seen are not read
// as filtering.
func TestFirewallRepeaterOff1817(t *testing.T) {
	m := fwBase()
	m.nodes = append(m.nodes, fwNode("9090", "repeater"))
	for k := 0; k < 48; k++ {
		m.add([]string{"a2a2", "9090"}, fwOpt{cls: 'U', ptype: 5, hour: k % 3})
	}
	for k := 0; k < 6; k++ {
		m.add([]string{"a0a0", "a1a1", "a2a2", "9090"}, fwOpt{cls: 'S', ptype: 5, hour: k % 3})
	}
	st := m.run(t, fwRules())
	if v := verdictOf(st, "9090", fwRules()); v != "" {
		t.Errorf("W = %q, want none: it was seen only in hours 0-2", v)
	}
	if st.of("9090").inactive == 0 {
		t.Error("W: offers outside its hours should be counted as set aside")
	}
}

// Step 0: a prefix held by any other node (any role, or archived and seen
// in the last 30 days) names nobody, so two repeaters whose prefixes sit
// on one busy route of other nodes get no evidence from it. An archived
// holder last seen before the cutoff gives way.
func TestFirewallSharedPrefix1817(t *testing.T) {
	m := fwBase()
	m.nodes = append(m.nodes, fwNode("8e8e01", "repeater"), fwNode("767601", "repeater"), fwNode("8e8e99", "companion"))
	cutoff := propYieldCutoff(fwNow, fwNow.Add(-7*24*time.Hour))
	zy := fwNode("7676aa", "repeater")
	zy.LastSeen = fwNow.Add(-13 * 24 * time.Hour)
	old := fwNode("f0f0aa", "repeater")
	old.LastSeen = fwNow.Add(-56 * 24 * time.Hour)
	m.spread([]string{"a0a0", "8e8e", "7676", "a4a4"}, 40, fwOpt{cls: 'U', ptype: 5})
	snap := &propInactiveSnapshot{readAt: fwNow, nodes: []nodeInfo{zy, old}, activeKeys: map[string]struct{}{}}
	r := firewallResolverFrom(m.nodes, snap, nil, map[string]struct{}{}, fwNow, cutoff)
	in := firewallInput{txs: m.txs, r: r, active: len(m.nodes), from: fwNow.Add(-7 * 24 * time.Hour), now: fwNow, minEdge: 3}
	st := buildFirewallStats(in)
	for _, p := range []string{"8e8e01", "767601"} {
		if s := st.of(p); s != nil && s.fwdUMin.sumFrom(0) != 0 {
			t.Errorf("%s credited with %d unscoped forwards, want 0 (shared prefix)", p, s.fwdUMin.sumFrom(0))
		}
	}
	if v := verdictOf(st, "f0f0", fwRules()); v != "hop 2" {
		t.Errorf("F = %q, want hop 2: the archived holder of f0f0 seen 56 days ago gives way", v)
	}
	// The old universe (relays of the nodes table only) credits both alike.
	var relays []nodeInfo
	for _, n := range m.nodes {
		if canAppearInPath(n.Role) {
			relays = append(relays, n)
		}
	}
	old2 := buildFirewallStats(firewallInput{txs: m.txs, r: newPropResolver(relays, nil, nil), active: len(relays), from: in.from, now: fwNow, minEdge: 3})
	if a, b := old2.of("8e8e01").fwdUMin.sumFrom(0), old2.of("767601").fwdUMin.sumFrom(0); a != 40 || b != 40 {
		t.Errorf("relays-only universe: %d and %d, want 40 and 40 (the equal counts of step 0)", a, b)
	}
}

// An ambiguous far hop that could be the repeater rules the badge out.
func TestFirewallAmbiguousFarHop1817(t *testing.T) {
	m := fwBase()
	m.nodes = append(m.nodes, fwNode("c1c1aa", "repeater"), fwNode("c1c1bb", "repeater"))
	m.spread([]string{"a2a2", "c1c1aa"}, 48, fwOpt{cls: 'U', ptype: 5})
	m.spread([]string{"a0a0", "a1a1", "a2a2", "c1c1aa"}, 6, fwOpt{cls: 'S', ptype: 5})
	// 3-byte hops name it; hop tokens are as written, so rewrite the
	// near and scoped paths with 3-byte hashes for every hop.
	for i := range m.txs {
		for _, o := range m.txs[i].obs {
			if strings.Contains(o.PathJSON, "c1c1aa") {
				o.PathJSON = strings.NewReplacer("a0a0", "a0a000", "a1a1", "a1a100", "a2a2", "a2a200").Replace(o.PathJSON)
			}
		}
	}
	plain := m.run(t, fwRules())
	if v := verdictOf(plain, "c1c1aa", fwRules()); v != "hop 2" {
		t.Fatalf("Y1 = %q before the ambiguous hop, want hop 2", v)
	}
	for k := 0; k < 12; k++ {
		m.add([]string{"a0a0", "a1a1", "a2a2", "c1c1"}, fwOpt{cls: 'U', ptype: 5, hour: 6 + k})
	}
	st := m.run(t, fwRules())
	if got := st.of("c1c1aa").ambUMax.sumFrom(2); got != 12 {
		t.Errorf("possible far forwards = %d, want 12", got)
	}
	if v := verdictOf(st, "c1c1aa", fwRules()); v != "" {
		t.Errorf("Y1 = %q, want none", v)
	}
}

// Only 2- and 3-byte hashes count: far forwards under 1-byte hops neither
// end a badge nor give one.
func TestFirewallOneByteLeftOut1817(t *testing.T) {
	m := fwBase()
	m.spread([]string{"a0", "a1", "a2", "f0"}, 12, fwOpt{cls: 'U', ptype: 5})
	m.spread([]string{"a2", "f0"}, 40, fwOpt{cls: 'U', ptype: 5})
	st := m.run(t, fwRules())
	s := st.of("f0f0")
	if s.fwdUMin.sumFrom(0) != 48 || s.fwdUMax.sumFrom(2) != 0 {
		t.Errorf("F near %d far %d, want 48 and 0: 1-byte paths left out", s.fwdUMin.sumFrom(0), s.fwdUMax.sumFrom(2))
	}
}

// Too little evidence: one offer or one near forward short of the limit.
func TestFirewallTooLittleEvidence1817(t *testing.T) {
	rules := fwRules()
	st := fwBase().run(t, rules)
	rules.MinOffered = 30
	if v := verdictOf(st, "f0f0", rules); v != "hop 2" {
		t.Errorf("offered 30 = limit: %q, want hop 2", v)
	}
	rules.MinOffered = 31
	if v := verdictOf(st, "f0f0", rules); v != "" {
		t.Errorf("offered 30 < 31: %q, want none", v)
	}
	rules = fwRules()
	rules.MinNear = 49
	if v := verdictOf(st, "f0f0", rules); v != "" {
		t.Errorf("near 48 < 49: %q, want none", v)
	}
	rules = fwRules()
	rules.MinScopedFar = 7
	if v := verdictOf(st, "f0f0", rules); v != "" {
		t.Errorf("scoped far 6 < 7: %q, want none", v)
	}
	rules = fwRules()
	rules.MaxHop = 1
	if v := verdictOf(st, "f0f0", rules); v != "" {
		t.Errorf("hop 2 > max hop 1: %q, want none", v)
	}
}

// The second text: no unscoped flood at all, though offered.
func TestFirewallNoUnscoped1817(t *testing.T) {
	m := fwBase()
	m.nodes = append(m.nodes, fwNode("d0d0", "repeater"))
	m.spread([]string{"a0a0", "a1a1", "a2a2", "d0d0"}, 48, fwOpt{cls: 'S', ptype: 5})
	st := m.run(t, fwRules())
	h, ok := firewallVerdict(st.of("d0d0"), fwRules())
	// Offered at any position: R2's 30 at hop 3 and its 48 near ones at hop 1.
	if !ok || h.Variant != firewallNoUnscoped || h.Offered != 78 || h.Scoped != 48 || h.Hop != 0 {
		t.Fatalf("D = %+v %v, want no unscoped flood, offered 78, scoped 48", h, ok)
	}
	rules := fwRules()
	rules.MinScoped = 49
	if _, ok := firewallVerdict(st.of("d0d0"), rules); ok {
		t.Error("D with scoped 48 < 49 must not pass")
	}
}

// A bridge's own TX copy and observations outside the window count nothing.
func TestFirewallTxCopyAndWindow1817(t *testing.T) {
	m := fwBase()
	m.add([]string{"a0a0", "a1a1", "a2a2", "f0f0"}, fwOpt{cls: 'U', ptype: 5, dir: "TX"})
	m.add([]string{"a0a0", "a1a1", "a2a2", "f0f0"}, fwOpt{cls: 'U', ptype: 5, day: -2})
	if v := verdictOf(m.run(t, fwRules()), "f0f0", fwRules()); v != "hop 2" {
		t.Errorf("F = %q, want hop 2", v)
	}
}

// Config: defaults, overrides, the switch.
func TestFirewallRulesConfig1817(t *testing.T) {
	var c *Config
	r, on := c.FirewallRules()
	want := firewallRules{MaxHop: 4, MinOffered: 10, MinExpect: 10, MinExpectKeep: 8, MinNear: 30, MinScopedFar: 5, MinScoped: 30, MinEdge: 3, Days: 7}
	if !on || r != want {
		t.Fatalf("defaults = %+v %v, want %+v on", r, on, want)
	}
	off, three := false, 3
	c = &Config{NodeBadges: &NodeBadgesConfig{Firewall: &FirewallBadgeConfig{Enabled: &off}}}
	if _, on := c.FirewallRules(); on {
		t.Error("enabled false must switch it off")
	}
	c = &Config{NodeBadges: &NodeBadgesConfig{Firewall: &FirewallBadgeConfig{MaxHop: &three, MinNear: &three}}}
	if r, _ := c.FirewallRules(); r.MaxHop != 3 || r.MinNear != 3 || r.MinOffered != 10 {
		t.Errorf("overrides = %+v", r)
	}
	bad := -5
	c = &Config{NodeBadges: &NodeBadgesConfig{Firewall: &FirewallBadgeConfig{MaxHop: &bad, Days: &bad}}}
	if r, _ := c.FirewallRules(); r.MaxHop != 4 || r.Days != 7 {
		t.Errorf("out-of-range values keep the defaults, got %+v", r)
	}
	c = &Config{NodeBadges: &NodeBadgesConfig{Enabled: &off}}
	if _, on := c.FirewallRules(); on {
		t.Error("nodeBadges.enabled false switches the firewall pass off too")
	}
}
