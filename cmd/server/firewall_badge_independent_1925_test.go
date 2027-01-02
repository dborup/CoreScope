package main

// #1925: the 23 probes of the second independent review of the Firewall
// badge (issue #1817, PR #1897), as the review wrote them, less two:
// TestIndependentOff and TestIndependentTerrain (F6) ask for a stricter
// rule about when a repeater was active, which #1925 does not build; the
// docs say how activity is judged instead. TestIndependentStaleSupplier
// (F5) states the documented behaviour: a neighbour hidden since the last
// pass still counts until the next one, about an hour, and never once
// the snapshot is firewallMaxAge old (#2093).

import (
	"fmt"
	"math"
	"strings"
	"testing"
	"time"
)

// U=plain flood, S=scoped. B=b222, R=c333. Count paths, not RF.
func lab() *fwMesh {
	m := &fwMesh{}
	for _, p := range []string{"a111", "b222", "c333", "d444", "e555", "f666"} {
		m.nodes = append(m.nodes, fwNode(p, "repeater"))
	}
	return m
}
func send(m *fwMesh, n int, c byte, h int, p string) {
	for i := 0; i < n; i++ {
		m.add(strings.Fields(p), fwOpt{cls: c, ptype: 5, hour: h})
	}
}
func base(n, s int) *fwMesh {
	m := lab()
	send(m, n, 'U', 10, "d444 c333")
	send(m, s, 'S', 10, "a111 b222 c333")
	return m
}
func result(t *testing.T, m *fwMesh) (firewallHolder, bool) {
	t.Helper()
	r := defaultFirewallRules()
	s := m.run(t, r).of("c333")
	if s == nil {
		t.Fatal("no R")
	}
	h, ok := firewallVerdict(s, r)
	t.Logf("held=%t %+v inactive=%d", ok, h, s.inactive)
	return h, ok
}
func check(t *testing.T, m *fwMesh, want bool, e float64) {
	t.Helper()
	h, ok := result(t, m)
	if ok != want || math.Abs(h.Expect-e) > 1e-6 {
		t.Errorf("want held=%t E=%v", want, e)
	}
}
func TestIndependentGeneral(t *testing.T) {
	// R accepts both classes at <3; no unscoped traffic happened at depth 2.
	for _, n := range []int{30, 0} {
		m := base(n, 30)
		send(m, 20, 'U', 10, "f666 a111 b222")
		check(t, m, false, 0)
	}
}
func TestIndependentPathFull(t *testing.T) {
	m := base(30, 5)
	p := ""
	for i := 0; i < 31; i++ {
		p += fmt.Sprintf("%04x ", 0x1000+i)
	}
	send(m, 10, 'U', 10, p+"b222") // 32 x 2 bytes; no slot for R
	check(t, m, false, 0)
}
func TestIndependentWeak(t *testing.T) {
	m := base(30, 5)
	send(m, 995, 'S', 10, "a111 b222")
	send(m, 100, 'U', 10, "a111 b222")
	check(t, m, false, .5)
}
func TestIndependentBehind(t *testing.T) {
	m := base(30, 5)
	send(m, 195, 'S', 10, "a111 b222 e555 c333")
	send(m, 100, 'U', 10, "a111 b222")
	check(t, m, false, 2.5)
}
func TestIndependentObserver(t *testing.T) {
	m := base(30, 5)
	send(m, 10, 'U', 10, "a111 b222")
	for _, tx := range m.txs {
		tx.obs[0].ObserverID = "one"
	}
	check(t, m, true, 10) // only one observer; R copies could be unobserved
}
func TestIndependentOneWay(t *testing.T) {
	m := lab()
	send(m, 30, 'U', 10, "d444 c333")
	send(m, 6, 'S', 10, "a111 e555 c333 b222")
	send(m, 20, 'U', 10, "a111 b222")
	check(t, m, false, 0) // R->B is not B->R
}
func TestIndependentDominant(t *testing.T) {
	m := base(30, 5)
	send(m, 100, 'U', 10, "a111 b222")
	send(m, 100, 'S', 10, "a111 e555")
	send(m, 3, 'S', 10, "a111 e555 c333")
	send(m, 10, 'U', 10, "a111 e555")
	check(t, m, true, 100+30.0/103)
}
func TestIndependentTwin(t *testing.T) {
	m := base(30, 5)
	send(m, 10, 'U', 10, "a111 b222")
	check(t, m, true, 10) // a missing twin cannot veto a positive
	m.nodes = append(m.nodes, fwNode("c33399", "repeater"))
	if got := verdictOf(m.run(t, defaultFirewallRules()), "c333", defaultFirewallRules()); got != "" {
		t.Fatal(got)
	}
}
func TestIndependentRealFilter(t *testing.T) {
	m := base(30, 5)
	send(m, 100, 'U', 10, "a111 b222")
	send(m, 45, 'S', 10, "a111 b222 e555 c333")
	check(t, m, true, 10)
	send(m, 1, 'S', 10, "a111 b222 e555 c333")
	check(t, m, false, 500.0/51)
}
func TestIndependentOtherClass(t *testing.T) {
	m := base(30, 0)
	for i := 0; i < 10; i++ {
		m.add([]string{"a111", "b222", "c333"}, fwOpt{cls: 'S', ptype: 5, hour: 10, also: []string{`["a111","b222"]`}})
		m.txs[len(m.txs)-1].obs[1].wireRoute = RouteFlood + 1
	}
	check(t, m, false, 0) // every offered transmission already seen with R
}
func TestIndependentOneByte(t *testing.T) {
	m := base(30, 5)
	send(m, 10, 'U', 10, "a111 b222")
	send(m, 40, 'U', 10, "a1 b2 c3")
	check(t, m, true, 10) // no credit or veto for one-byte paths
}
func TestIndependentWindow(t *testing.T) {
	m := base(30, 5)
	send(m, 10, 'U', 10, "a111 b222")
	m.txs[35].obs[0].Timestamp = fwNow.Add(-7 * 24 * time.Hour).Format(time.RFC3339)
	m.add([]string{"c333"}, fwOpt{cls: 'S', ptype: 5})
	m.txs[45].obs[0].Timestamp = m.txs[35].obs[0].Timestamp
	check(t, m, true, 10)
	in := fwSynthInput(m.nodes, m.txs)
	in.now = in.now.Add(time.Hour)
	in.from = in.from.Add(time.Hour)
	if got := verdictOf(buildFirewallStats(in), "c333", defaultFirewallRules()); got != "" {
		t.Fatal(got)
	}
}
func TestIndependentThresholds(t *testing.T) {
	r := defaultFirewallRules()
	for _, x := range []struct {
		n, u, s, taken, left int
		want                 bool
	}{
		{4, 30, 5, 5, 0, true}, {5, 30, 5, 5, 0, false}, {4, 29, 5, 5, 0, false},
		{4, 30, 4, 5, 0, false}, {4, 30, 5, 4, 0, false}, {4, 30, 5, 5, 1, false},
		{0, 0, 29, 5, 0, false}, {0, 0, 30, 5, 0, true},
	} {
		z := &fwStats{suppliers: []fwSupplier{{offered: 10, taken: int32(x.taken), left: int32(x.left)}}}
		if x.n > 0 {
			z.fwdUMax[x.n-1] = int32(x.u)
			z.fwdUMin = z.fwdUMax
		}
		z.offU[x.n] = 10
		z.fwdSMax[x.n] = int32(x.s)
		if _, ok := firewallVerdict(z, r); ok != x.want {
			t.Error(x)
		}
	}
	m := base(30, 5)
	send(m, 9, 'U', 10, "a111 b222")
	check(t, m, false, 9)
	send(m, 1, 'U', 10, "a111 b222")
	check(t, m, true, 10)
}
func TestIndependentStaleSupplier(t *testing.T) {
	m := lab()
	// trNodes uses aa01 (placed), bb02 (placed).
	m.nodes = append(m.nodes, fwNode("aa01", "repeater"), fwNode("bb02", "repeater"))
	send(m, 30, 'U', 10, "d444 aa01")
	send(m, 5, 'S', 10, "a111 bb02 aa01")
	send(m, 10, 'U', 10, "a111 bb02")
	cfg := &Config{}
	in := fwSynthInput(m.nodes, m.txs)
	in.hides = badgeHides(cfg, nil)
	rules := defaultFirewallRules()
	build := func() *firewallSnapshot { return firewallSnapshotOf(buildFirewallStats(in), rules, fwNow, 168) }
	nodes := trNodes()
	d := newDagiMembership(dagiTestIndex(t))
	d.Refresh(nodes)
	badges := nodeBadgeInput{nodes: dagiNodesByKey(nodes), dagi: d.Snapshot(), firewall: build(), firewallRules: &rules, hidden: in.hides}
	get := func() []NodeBadge { return nbBadges(buildNodeBadges(badges), fwKey("aa01")) }
	if len(get()) != 1 {
		t.Fatal("precondition")
	}
	cfg.SetNodeBlacklist([]string{fwKey("bb02")})
	old := get()
	badges.firewall = build()
	if len(get()) != 0 {
		t.Fatal("fresh pass counted hidden supplier")
	}
	// Documented (F5): the last pass's badge stands until the next pass,
	// about an hour (never past firewallMaxAge, #2093), with no name of
	// the hidden neighbour in it.
	if len(old) != 1 || old[0].Offered != 10 {
		t.Errorf("before the next pass: %+v, want the last pass's badge (offered 10)", old)
	}
}
func TestIndependentGeneralControl(t *testing.T) {
	m := base(30, 0)
	send(m, 30, 'S', 10, "b222 c333")
	send(m, 20, 'U', 10, "f666 a111 b222")
	check(t, m, false, 0) // R has general flood.max=2, no scoped traffic at >=2
}
func TestIndependentMixedOrder(t *testing.T) {
	m := base(30, 0)
	for i := 0; i < 10; i++ {
		m.add([]string{"a111", "b222"}, fwOpt{cls: 'U', ptype: 5, hour: 10, also: []string{`["a111","b222","c333"]`}})
		m.txs[len(m.txs)-1].obs[1].wireRoute = RouteTransportFlood + 1
	}
	check(t, m, false, 0) // same route classes as OtherClass, U stored first
}
func TestIndependentSplitRounding(t *testing.T) {
	for k := 2; k <= 10; k++ {
		m := base(30, 0)
		var paths []string
		for i := 0; i < k; i++ {
			b := fmt.Sprintf("%04x", 0x1200+i)
			m.nodes = append(m.nodes, fwNode(b, "repeater"))
			send(m, 5, 'S', 10, "a111 "+b+" c333")
			paths = append(paths, `["a111","`+b+`"]`)
		}
		for j := 0; j < 10; j++ {
			m.add([]string{"a111", "1200"}, fwOpt{cls: 'U', ptype: 5, hour: 10, also: paths[1:]})
		}
		h, ok := result(t, m)
		if !ok {
			t.Errorf("%d suppliers all 5/5, got %.17g, want 10 and badge", k, h.Expect)
		}
	}
}
func TestIndependentMinEdge(t *testing.T) {
	for _, n := range []int{2, 3} {
		m := base(30, n)
		send(m, 5-n, 'S', 10, "a111 b222")
		send(m, 5, 'S', 10, "a111 e555 c333")
		send(m, 20, 'U', 10, "a111 b222")
		if n == 2 {
			check(t, m, false, 0)
		} else {
			check(t, m, true, 12)
		}
	}
}
func TestIndependentAge(t *testing.T) {
	m := base(30, 5)
	send(m, 10, 'U', 10, "a111 b222")
	p := buildFirewallStats(fwSynthInput(m.nodes, m.txs))
	snap := firewallSnapshotOf(p, defaultFirewallRules(), fwNow, 168)
	h := snap.holders[fwKey("c333")]
	if h.Offered != 10 || snap.hours != 168 {
		t.Fatal("precondition")
	}
	t.Log("45 transmissions in 44s, displayed hours", snap.hours)
}
func TestIndependentCoverageEndpoint(t *testing.T) {
	w := newWorld1002(t, cfg1002(), func(t *testing.T, db *DB, now time.Time) {
		for _, c := range []string{"role TEXT", "lat REAL", "lon REAL"} {
			mustExec(t, db, "ALTER TABLE inactive_nodes ADD COLUMN "+c)
		}
		for _, id := range []string{"a111", "b222", "c333", "d444"} {
			mustExec(t, db, "INSERT INTO nodes (public_key,name,role,lat,lon,last_seen,first_seen) VALUES (?,?,'repeater',56.1800,10.2000,?,?)", fwKey(id), id, now.Format(time.RFC3339), now.Add(-time.Hour).Format(time.RFC3339))
		}
	})
	m := base(30, 5)
	send(m, 10, 'U', 10, "a111 b222")
	w.store.mu.Lock()
	for i, tx := range m.txs {
		ts := w.now.Add(time.Duration(i-60) * time.Second).Format(time.RFC3339)
		tx.obs[0].Timestamp = ts
		tx.obs[0].ObserverID = pk1002(n1002AarC)
		raw := "1500"
		if tx.code == fwCodeScoped {
			raw = "143412000000"
		}
		p := &StoreTx{ID: i + 1, FirstSeen: ts, LatestSeen: ts, RawHex: raw, Observations: tx.obs}
		w.store.packets = append(w.store.packets, p)
		w.store.byTxID[p.ID] = p
	}
	w.store.analyticsHistory = nodeAnalyticsHistory{known: true, from: w.now.Add(-time.Hour), reason: "memory_eviction"}
	c := w.store.nodeAnalyticsCoverageLocked(7, w.now)
	w.store.mu.Unlock()
	w.store.signalStartupLoadDone()
	if !c.Partial || c.Seconds != 3600 {
		t.Fatal(c)
	}
	if w.srv.recomputeFirewall() != areaTrafficBuilt {
		t.Fatal("not ready")
	}
	pk := fwKey("c333")
	find := func() int {
		for _, b := range nbBadges(nbGet(t, w), pk) {
			if b.Kind == "firewall" {
				return b.Hours
			}
		}
		return 0
	}
	n := find()
	t.Log("available seconds", c.Seconds, "API badge hours", n)
	w.srv.cfg.SetNodeBlacklist([]string{fwKey("b222")})
	t.Log("after hiding B", find())
	if w.srv.recomputeFirewall() != areaTrafficBuilt || find() != 0 {
		t.Fatal("fresh pass counted B")
	}
	if n > 1 {
		t.Errorf("known partial, still says %d h", n)
	}
}
func TestIndependentShare(t *testing.T) {
	w := newWorld1002(t, cfg1002())
	pk := pk1002(n1002AarC)
	w.srv.cfg.Share.Nodes.Enabled = true
	e := &nodeShareEnv{srv: w.srv, now: w.now}
	e.build(t)
	w.srv.firewallSnap.Store(&firewallSnapshot{builtAt: w.now, hours: 168, holders: map[string]firewallHolder{pk: fwHolderUp(2, 10, 30, 5)}})
	w.passRelays()
	stop := w.store.StartAnalyticsRecomputers(time.Hour)
	defer stop()
	if nbKinds(nbBadges(nbGet(t, w), pk)) != "firewall" {
		t.Fatal("holder missing")
	}
	path := nodeCardPath(pk, "old")
	if e.get(path).Code != 200 || strings.Join(e.input(t, pk).Badges, ",") != "Firewall" {
		t.Fatal("no label")
	}
	w.srv.cfg.SetNodeBlacklist([]string{pk})
	if got := e.get(path).Code; got != 404 {
		t.Fatal(got)
	}
	if len(nbBadges(nbGet(t, w), pk)) != 0 {
		t.Fatal("holder visible")
	}
}
