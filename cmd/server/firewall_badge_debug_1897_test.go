package main

// PR #1897 (#1817): a debug dump of the Firewall pass for a check against
// a direct count on real data. Skipped unless FIREWALL_DEBUG_DB is set:
//
//	FIREWALL_DEBUG_DB=/path/copy.db [FIREWALL_DEBUG_CONFIG=/dir/with/config.json] \
//	[FIREWALL_DEBUG_NOW=2026-12-29T08:00:00Z] [FIREWALL_DEBUG_OUT=/tmp/fw.tsv] \
//	go test -run TestFirewallDebugDump1897 -v -timeout 30m .
//
// It opens the database read-only (OpenDB), loads the store as the server
// does, runs two passes with the server's own input (firewallInputAt: hop
// names, listener-only observers, the hidden rule of the config), the
// first an hour before the second (#1925: its holders keep the badge down
// to minExpectKeep in the second), and writes one tab-separated row per
// repeater the second pass counted, holders and non-holders, hidden ones
// marked. FIREWALL_DEBUG_NOW ends the window (by default now). The columns
// are fwDebugHeader: heldBefore says it held the badge in the first pass,
// kept that only the keep limit holds it now, hours the hours of the
// window the store holds (under firewallMinHours, 23, nobody holds it). expect sums, over the
// neighbours that supplied the unscoped offers, their offers at each depth
// × taken / (taken + left) of their scoped floods at that depth or deeper
// (fwExpect); the last column lists them (fwDebugSuppliers), so a badge
// that rests on a weakly heard neighbour shows.

import (
	"fmt"
	"os"
	"sort"
	"strings"
	"testing"
	"time"
)

const fwDebugHeader = "pubkey\tname\thidden\theld\theldBefore\tkept\tvariant\thop\toffered\tnear\tscoped\tscopedAll\tscopedOffered\texpect\tambiguous\tofferedAmbiguous\tinactive\thours\tfails\tsuppliers"

// fwDebugRow is one repeater's row: the verdict's numbers and every limit
// it misses (the rule of firewallVerdictAfter, spelled out), after the
// holder prev of the pass before (nil: none), over hours of data held.
func fwDebugRow(pk, name string, hidden bool, s *fwStats, r firewallRules, prev *firewallHolder, hours int) string {
	h, ok := firewallVerdictAfter(s, r, prev)
	n := h.Hop // 0 for noUnscoped: every position
	var fails []string
	miss := func(bad bool, what string) {
		if bad {
			fails = append(fails, what)
		}
	}
	amb := s.ambUMax.sumFrom(n)
	miss(h.Variant == firewallUpToHop && h.Hop > r.MaxHop, "maxHop")
	miss(amb != 0, "ambiguous")
	miss(h.Offered < r.MinOffered, "minOffered")
	miss(h.Variant == firewallUpToHop && h.Near < r.MinNear && h.ScopedAll < r.MinScoped, "minNear")
	miss(h.Variant == firewallUpToHop && h.Scoped < r.MinScopedFar, "minScopedFar")
	miss(h.Variant == firewallNoUnscoped && h.Scoped < r.MinScoped, "minScoped")
	miss(!atLeast(h.Expect, float64(r.MinExpect)) && !h.Kept, "minExpect")
	if ok != (len(fails) == 0) {
		fails = append(fails, "MISMATCH")
	}
	miss(hours < firewallMinHours, "hours")
	return fmt.Sprintf("%s\t%s\t%v\t%v\t%v\t%v\t%s\t%d\t%d\t%d\t%d\t%d\t%d\t%.2f\t%d\t%d\t%d\t%d\t%s\t%s", pk, strings.ReplaceAll(name, "\t", " "), hidden,
		ok && hours >= firewallMinHours, prev != nil, h.Kept, h.Variant, h.Hop, h.Offered, h.Near, h.Scoped, h.ScopedAll, h.ScopedOffered, h.Expect, amb,
		s.offUAmb.sumFrom(n), s.inactive, hours, strings.Join(fails, ","), fwDebugSuppliers(s.suppliers, r.MinScopedFar))
}

// fwDebugSuppliers is one entry per supplying neighbour, most offers
// first: its key's first 8 hex, its part of the unscoped offers, its far
// scoped floods taken and left, their share over every depth ("-": fewer
// than minJudge, too few to judge) and its part of expect, judged per
// depth (#1925 F1).
func fwDebugSuppliers(sup []fwSupplier, minJudge int) string {
	parts := make([]string, len(sup))
	for i, x := range sup {
		share := "-"
		if n := int(x.taken) + int(x.left); n > 0 && n >= minJudge {
			share = fmt.Sprintf("%.3f", float64(x.taken)/float64(n))
		}
		parts[i] = fmt.Sprintf("%.8s offered=%.1f taken=%d left=%d share=%s expect=%.2f", x.pk, x.offered, x.taken, x.left, share, x.expect(minJudge))
	}
	return strings.Join(parts, "; ")
}

// The row spells out the verdict: a holder misses nothing, the weak
// neighbour of the review misses minExpect only (at minScopedFar 1).
func TestFirewallDebugRow1897(t *testing.T) {
	st := fwBase().run(t, fwRules())
	row := fwDebugRow("f0f0", "F", false, st.of("f0f0"), fwRules(), nil, 168)
	if want := "f0f0\tF\tfalse\ttrue\tfalse\tfalse\tupToHop\t2\t30\t48\t6\t6\t0\t30.00\t0\t0\t0\t168\t\ta2a20000 offered=30.0 taken=6 left=0 share=1.000 expect=30.00"; row != want {
		t.Errorf("row\n%q, want\n%q", row, want)
	}
	if got := len(strings.Split(row, "\t")); got != len(strings.Split(fwDebugHeader, "\t")) {
		t.Errorf("%d columns, header has %d", got, len(strings.Split(fwDebugHeader, "\t")))
	}
	rules := fwRules()
	rules.MinExpect = 31
	if row := fwDebugRow("f0f0", "F", false, st.of("f0f0"), rules, nil, 168); !strings.Contains(row, "\tminExpect\t") {
		t.Errorf("row %q, want it to miss minExpect only", row)
	}
	// #1925: a holder of the pass before keeps it down to minExpectKeep;
	// under firewallMinHours (23) hours held nobody holds it.
	rules.MinExpectKeep = 30
	prev := &firewallHolder{Variant: firewallUpToHop, Hop: 2}
	if row := fwDebugRow("f0f0", "F", false, st.of("f0f0"), rules, prev, 168); !strings.HasPrefix(row, "f0f0\tF\tfalse\ttrue\ttrue\ttrue\t") || !strings.Contains(row, "\t168\t\t") {
		t.Errorf("kept row %q", row)
	}
	if row := fwDebugRow("f0f0", "F", false, st.of("f0f0"), fwRules(), nil, 22); !strings.HasPrefix(row, "f0f0\tF\tfalse\tfalse\t") || !strings.Contains(row, "\t22\thours\t") {
		t.Errorf("22 hours row %q", row)
	}
	// N1: next to a firewall, the row names the weak neighbour behind the
	// offers, and an unjudged one shows "-".
	p3 := defaultFirewallRules()
	row = fwDebugRow("c0c0", "R", false, fwP3(0).run(t, p3).of("c0c0"), p3, nil, 168)
	if want := "\t0.60\t0\t0\t0\t168\tminExpect\tb3b30000 offered=60.0 taken=3 left=297 share=0.010 expect=0.60"; !strings.HasSuffix(row, want) {
		t.Errorf("P3 row %q, want suffix %q", row, want)
	}
	if got := fwDebugSuppliers([]fwSupplier{{pk: fwKey("b3b3"), offered: 2.5, taken: 4}}, 5); got != "b3b30000 offered=2.5 taken=4 left=0 share=- expect=0.00" {
		t.Errorf("unjudged supplier = %q", got)
	}
}

func TestFirewallDebugDump1897(t *testing.T) {
	path := os.Getenv("FIREWALL_DEBUG_DB")
	if path == "" {
		t.Skip("FIREWALL_DEBUG_DB not set")
	}
	cfg := &Config{}
	if dir := os.Getenv("FIREWALL_DEBUG_CONFIG"); dir != "" {
		c, err := LoadConfig(dir)
		if err != nil {
			t.Fatal(err)
		}
		cfg = c
	}
	now := time.Now().UTC()
	if v := os.Getenv("FIREWALL_DEBUG_NOW"); v != "" {
		at, err := time.Parse(time.RFC3339, v)
		if err != nil {
			t.Fatal(err)
		}
		now = at
	}
	rules, _ := cfg.FirewallRules()
	db, err := OpenDB(path)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	srv := NewServer(db, cfg, NewHub())
	if cfg.PacketStore != nil {
		cfg.PacketStore.HotStartupHours = 0
	}
	store := NewPacketStore(db, cfg.PacketStore)
	store.config = cfg
	store.graph.Store(loadNeighborEdgesFromDB(db.conn))
	if err := store.Load(); err != nil {
		t.Fatal(err)
	}
	store.WaitIndexesReady(5 * time.Minute)
	store.signalStartupLoadDone()
	srv.store = store
	inputAt := func(at time.Time) firewallInput {
		for deadline := time.Now().Add(2 * time.Minute); ; time.Sleep(time.Second) {
			if in, ok := srv.firewallInputAt(rules, at); ok {
				return in
			}
			if time.Now().After(deadline) {
				t.Fatal("the hop resolver did not become ready")
			}
		}
	}
	// The pass an hour before: its holders keep the badge down to
	// minExpectKeep in the pass at now (#1925).
	before := now.Add(-firewallInterval)
	beforeHours, _ := store.firewallHours(rules.Days, before)
	prev := firewallSnapshotOf(buildFirewallStats(inputAt(before)), rules, before, beforeHours)
	in := inputAt(now)
	start := time.Now()
	st := buildFirewallStats(in)
	hours, reason := store.firewallHours(rules.Days, now)
	snap := firewallNextSnapshot(prev, st, rules, now, hours)
	t.Logf("rules %+v; window %s .. %s (%d hours held, coverage %s); %d transmissions, %d repeaters counted, pass %v; holders %d an hour before, %d now (%d kept by minExpectKeep)",
		rules, in.from.Format(time.RFC3339), in.now.Format(time.RFC3339), hours, reason, len(in.txs), len(st.byPK), time.Since(start).Round(time.Millisecond),
		len(prev.holders), len(snap.holders), snap.kept())
	names := map[string]string{}
	for i := range in.r.nodes {
		names[in.r.pks[i]] = in.r.nodes[i].Name
	}
	keys := make([]string, 0, len(st.byPK))
	for pk := range st.byPK {
		keys = append(keys, pk)
	}
	sort.Strings(keys)
	var b strings.Builder
	b.WriteString(fwDebugHeader + "\n")
	for _, pk := range keys {
		hidden := in.hides != nil && in.hides(pk, names[pk])
		var was *firewallHolder
		if h, ok := prev.holders[pk]; ok {
			was = &h
		}
		b.WriteString(fwDebugRow(pk, names[pk], hidden, st.byPK[pk], rules, was, hours) + "\n")
	}
	t.Logf("holders (visible, before the kommune check of the badge build): %d", len(snap.holders))
	if out := os.Getenv("FIREWALL_DEBUG_OUT"); out != "" {
		if err := os.WriteFile(out, []byte(b.String()), 0o644); err != nil {
			t.Fatal(err)
		}
		t.Logf("wrote %s", out)
		return
	}
	t.Log("\n" + b.String())
}
