package main

// #1817 — the Firewall badge in GET /api/analytics/node-badges: its area,
// its numbers, its place in the order, hidden, blacklisted and unplaced
// holders, the switch, the rules, the cache key and the scheduled pass.

import (
	"os"
	"reflect"
	"regexp"
	"strings"
	"testing"
	"time"
)

func fwHolderUp(hop, offered, near, scoped int) firewallHolder {
	return firewallHolder{Variant: firewallUpToHop, Hop: hop, Offered: offered, Near: near, Scoped: scoped}
}

// The pure build: a placed visible holder gets the badge in its kommune
// with its numbers; hidden, unplaced and unknown holders get nothing.
func TestFirewallBadgeBuild1817(t *testing.T) {
	nodes := trNodes() // odense aa01 ... flensburg ff06, 1107 without a position
	m := newDagiMembership(dagiTestIndex(t))
	m.Refresh(nodes)
	byKey := dagiNodesByKey(nodes)
	pk := func(p string) string { return strings.ToLower(fwKey(p)) }
	snap := &firewallSnapshot{builtAt: time.Date(2026, 12, 29, 8, 0, 0, 0, time.UTC), hours: 168, holders: map[string]firewallHolder{
		pk("aa01"):   fwHolderUp(3, 4906, 1760, 667),
		pk("bb02"):   {Variant: firewallNoUnscoped, Offered: 120, Scoped: 300},
		pk("cc03"):   fwHolderUp(2, 50, 40, 10), // hidden by the rule below
		pk("ff06"):   fwHolderUp(2, 50, 40, 10), // abroad: no kommune
		pk("1107"):   fwHolderUp(2, 50, 40, 10), // no position
		pk("9999ab"): fwHolderUp(2, 50, 40, 10), // no such node now
	}}
	rules := defaultFirewallRules()
	in := nodeBadgeInput{nodes: byKey, dagi: m.Snapshot(), firewall: snap, firewallRules: &rules,
		hidden: func(p, name string) bool { return p == pk("cc03") }}
	resp := buildNodeBadges(in)
	if resp.FirewallAt != "2026-12-29T08:00:00Z" {
		t.Errorf("firewallAt = %q", resp.FirewallAt)
	}
	if f := resp.Rules.Firewall; f == nil || *f != (NodeBadgeFirewallRules{MaxHop: 4, MinOffered: 10, MinExpect: 10, MinExpectKeep: 8, MinNear: 30, MinScopedFar: 5, MinScoped: 30, Days: 7}) {
		t.Errorf("rules.firewall = %+v", resp.Rules.Firewall)
	}
	if len(resp.Nodes) != 2 {
		t.Fatalf("holders = %+v, want odense and nyborg only", resp.Nodes)
	}
	a := nbBadges(resp, pk("aa01"))
	if len(a) != 1 || !reflect.DeepEqual(a[0], NodeBadge{Kind: "firewall", Area: NodeBadgeArea{Layer: "kommune", Param: "kommune", Code: "0461", Name: "Odense"},
		Hours: 168, Variant: "upToHop", Hop: 3, Offered: 4906, Near: 1760, Scoped: 667}) {
		t.Errorf("odense = %+v", a)
	}
	b := nbBadges(resp, pk("bb02"))
	if len(b) != 1 || b[0].Variant != "noUnscoped" || b[0].Hop != 0 || b[0].Near != 0 || b[0].Offered != 120 || b[0].Scoped != 300 || b[0].Area.Code != "0450" {
		t.Errorf("nyborg = %+v", b)
	}
	// Off: no rules, no badge, even with a snapshot.
	in.firewallRules = nil
	if resp := buildNodeBadges(in); resp.Rules.Firewall != nil || len(resp.Nodes) != 0 || resp.FirewallAt != "" {
		t.Errorf("off: %+v", resp)
	}
	// Rules but no pass yet: the rules, no badge.
	in.firewallRules, in.firewall = &rules, nil
	if resp := buildNodeBadges(in); resp.Rules.Firewall == nil || len(resp.Nodes) != 0 || resp.FirewallAt != "" {
		t.Errorf("before the pass: %+v", resp)
	}
}

// Firewall comes last, after depends.
func TestFirewallBadgeOrder1817(t *testing.T) {
	leaves := []string{"nyborg", "svendborg", "assens", "korsoer"}
	var edges []*NeighborEdge
	for _, l := range leaves {
		edges = append(edges, alEdge("odense", l, 10))
	}
	nodes := acNodes(append([]string{"odense"}, leaves...)...)
	in := alInput(t, nodes, edges)
	snap := buildAreaLinks(in, defaultAreaLinkOpts())
	pk := alPK("odense")
	rules := defaultFirewallRules()
	fw := &firewallSnapshot{builtAt: time.Now(), hours: 168, holders: map[string]firewallHolder{pk: fwHolderUp(3, 50, 40, 10)}}
	got := nbBadges(buildNodeBadges(nodeBadgeInput{links: snap, nodes: dagiNodesByKey(nodes), dagi: snap.dagi, firewall: fw, firewallRules: &rules}), pk)
	if nbKinds(got) != "depends,firewall" {
		t.Errorf("order %s", nbKinds(got))
	}
}

// The endpoint: a pass's holder is in the answer, hidden and blacklisted
// holders are not, a new pass is never answered from the older one, and
// nodeBadges.firewall.enabled false takes the badge and its rules away.
func TestFirewallBadgeEndpoint1817(t *testing.T) {
	w := newWorld1002(t, cfg1002())
	pk := func(n int) string { return strings.ToLower(pk1002(n)) }
	w.srv.firewallSnap.Store(&firewallSnapshot{builtAt: time.Now(), hours: 168, rules: defaultFirewallRules(), holders: map[string]firewallHolder{
		pk(n1002AarN):   fwHolderUp(3, 400, 90, 40),
		pk(n1002Black):  fwHolderUp(3, 400, 90, 40),
		pk(n1002Prefix): fwHolderUp(3, 400, 90, 40),
		pk(n1002NoGPS):  fwHolderUp(3, 400, 90, 40),
	}})
	resp := nbGet(t, w)
	if got := nbBadges(resp, pk(n1002AarN)); nbKinds(got) != "firewall" || got[0].Area.Code != "0751" || got[0].Offered != 400 {
		t.Fatalf("Aarhus N = %+v (all %+v)", got, resp.Nodes)
	}
	for _, n := range []int{n1002Black, n1002Prefix, n1002NoGPS} {
		if got := nbBadges(resp, pk(n)); got != nil {
			t.Errorf("node %d got %+v", n, got)
		}
	}
	if resp.Rules.Firewall == nil || resp.FirewallAt == "" {
		t.Errorf("rules or firewallAt missing: %+v", resp)
	}
	// A new pass: the next answer is built from it.
	w.srv.firewallSnap.Store(&firewallSnapshot{builtAt: time.Now(), hours: 168, holders: map[string]firewallHolder{pk(n1002KbhK): {Variant: firewallNoUnscoped, Offered: 20, Scoped: 40}}})
	resp = nbGet(t, w)
	if nbBadges(resp, pk(n1002AarN)) != nil || nbKinds(nbBadges(resp, pk(n1002KbhK))) != "firewall" {
		t.Errorf("after a new pass: %+v", resp.Nodes)
	}

	off := false
	cfg := cfg1002()
	cfg.NodeBadges = &NodeBadgesConfig{Firewall: &FirewallBadgeConfig{Enabled: &off}}
	w2 := newWorld1002(t, cfg)
	w2.srv.firewallSnap.Store(&firewallSnapshot{builtAt: time.Now(), holders: map[string]firewallHolder{pk(n1002AarN): fwHolderUp(3, 400, 90, 40)}})
	resp = nbGet(t, w2)
	if resp.Rules.Firewall != nil || resp.FirewallAt != "" || nbBadges(resp, pk(n1002AarN)) != nil {
		t.Errorf("firewall off: %+v", resp)
	}
}

// The scheduled pass runs on the store after the startup load and
// publishes a snapshot; before the load it is not ready; it starts nothing
// with DAGI or the firewall off.
func TestFirewallScheduledPass1817(t *testing.T) {
	// The archived roster needs the real table's columns: without them
	// no prefix can be proven unique and the pass waits.
	realInactive := func(t *testing.T, db *DB, now time.Time) {
		for _, c := range []string{"role TEXT", "lat REAL", "lon REAL"} {
			mustExec(t, db, `ALTER TABLE inactive_nodes ADD COLUMN `+c)
		}
	}
	w := newWorld1002(t, cfg1002(), realInactive)
	w.addTx(time.Hour, 3, []obs1002{obsNamed(n1002AarC)})
	if try := w.srv.recomputeFirewall(); try != areaTrafficNotReady || w.srv.firewallSnap.Load() != nil {
		t.Fatalf("before the startup load: %v", try)
	}
	w.store.signalStartupLoadDone()
	// #1925 F4: the snapshot says the hours the store holds (its coverage).
	w.store.mu.Lock()
	w.store.analyticsHistory = nodeAnalyticsHistory{known: true, from: time.Now().Add(-30*time.Hour - time.Minute), reason: "available_history"}
	w.store.mu.Unlock()
	if try := w.srv.recomputeFirewall(); try != areaTrafficBuilt {
		t.Fatalf("pass = %v", try)
	}
	snap := w.srv.firewallSnap.Load()
	if snap == nil || snap.rules != defaultFirewallRules() || snap.hours != 30 {
		t.Fatalf("snapshot = %+v, want 30 hours", snap)
	}
	stop := make(chan struct{})
	defer close(stop)
	off := false
	cfg := dagiOff()
	srv := &Server{cfg: cfg}
	if srv.startFirewallRecomputer(time.Hour, stop) {
		t.Error("started with DAGI off")
	}
	cfg = dagiSeedConfig()
	cfg.NodeBadges = &NodeBadgesConfig{Firewall: &FirewallBadgeConfig{Enabled: &off}}
	if (&Server{cfg: cfg}).startFirewallRecomputer(time.Hour, stop) {
		t.Error("started with the firewall off")
	}
	if firewallInterval != time.Hour {
		t.Errorf("interval %v, want one hour", firewallInterval)
	}
}

// The share card says the label of node-badges.js, for both texts.
func TestFirewallShareCardLabel1817(t *testing.T) {
	got := cardBadgeLabels([]NodeBadge{{Kind: nodeBadgeDepends, CutOff: 3}, {Kind: nodeBadgeFirewall, Variant: firewallUpToHop, Hop: 3}, {Kind: nodeBadgeFirewall, Variant: firewallNoUnscoped}})
	want := []string{"3 repeaters depend on it", "Firewall", "Firewall"}
	if !reflect.DeepEqual(got, want) {
		t.Errorf("labels %v, want %v", got, want)
	}
	// The page and the card key the answer by the same firewall inputs
	// (a fresh snapshot: an expired one is none, #2093).
	srv := &Server{cfg: &Config{}}
	snap := &firewallSnapshot{builtAt: time.Now()}
	srv.firewallSnap.Store(snap)
	k := &nodeBadgesCache{}
	srv.firewallKey(k)
	if !k.fwOn || k.fw != snap {
		t.Errorf("key %+v", k)
	}
}

// #2082: the card's label is the one name in public/node-badges.js NAMES
// (no second copy of the text may drift from it).
func TestFirewallCardLabelIsNamesFirewall2082(t *testing.T) {
	src, err := os.ReadFile("../../public/node-badges.js")
	if err != nil {
		t.Fatal(err)
	}
	m := regexp.MustCompile(`NAMES = \{[^}]*firewall: '([^']+)'`).FindSubmatch(src)
	if m == nil {
		t.Fatal("NAMES.firewall not found in node-badges.js")
	}
	if got := cardBadgeLabels([]NodeBadge{{Kind: nodeBadgeFirewall}}); len(got) != 1 || got[0] != string(m[1]) {
		t.Errorf("card label %v, NAMES.firewall %q", got, m[1])
	}
}
