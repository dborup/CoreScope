package main

// PR #1897 (#1817): a debug dump of the Firewall pass for a check against
// a direct count on real data. Skipped unless FIREWALL_DEBUG_DB is set:
//
//	FIREWALL_DEBUG_DB=/path/copy.db [FIREWALL_DEBUG_CONFIG=/dir/with/config.json] \
//	[FIREWALL_DEBUG_NOW=2026-12-29T08:00:00Z] [FIREWALL_DEBUG_OUT=/tmp/fw.tsv] \
//	go test -run TestFirewallDebugDump1897 -v -timeout 30m .
//
// It opens the database read-only (OpenDB), loads the store as the server
// does, runs one pass with the server's own input (firewallInputAt: hop
// names, listener-only observers, the hidden rule of the config) and
// writes one tab-separated row per repeater the pass counted, holders and
// non-holders, hidden ones marked. FIREWALL_DEBUG_NOW ends the window (by
// default now). The columns are fwDebugHeader. expect sums, over the
// neighbours that supplied the unscoped offers, offers × taken / (taken +
// left) (fwExpect); the last column lists them (fwDebugSuppliers), so a
// badge that rests on a weakly heard neighbour shows.

import (
	"fmt"
	"os"
	"sort"
	"strings"
	"testing"
	"time"
)

const fwDebugHeader = "pubkey\tname\thidden\theld\tvariant\thop\toffered\tnear\tscoped\tscopedOffered\texpect\tambiguous\tofferedAmbiguous\tinactive\tfails\tsuppliers"

// fwDebugRow is one repeater's row: the verdict's numbers and every limit
// it misses (the rule of firewallVerdict, spelled out).
func fwDebugRow(pk, name string, hidden bool, s *fwStats, r firewallRules) string {
	h, ok := firewallVerdict(s, r)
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
	miss(h.Variant == firewallUpToHop && h.Near < r.MinNear, "minNear")
	miss(h.Variant == firewallUpToHop && h.Scoped < r.MinScopedFar, "minScopedFar")
	miss(h.Variant == firewallNoUnscoped && h.Scoped < r.MinScoped, "minScoped")
	miss(h.Expect < float64(r.MinExpect), "minExpect")
	if ok != (len(fails) == 0) {
		fails = append(fails, "MISMATCH")
	}
	return fmt.Sprintf("%s\t%s\t%v\t%v\t%s\t%d\t%d\t%d\t%d\t%d\t%.2f\t%d\t%d\t%d\t%s\t%s", pk, strings.ReplaceAll(name, "\t", " "), hidden, ok,
		h.Variant, h.Hop, h.Offered, h.Near, h.Scoped, h.ScopedOffered, h.Expect, amb, s.offUAmb.sumFrom(n), s.inactive, strings.Join(fails, ","),
		fwDebugSuppliers(s.suppliers, r.MinScopedFar))
}

// fwDebugSuppliers is one entry per supplying neighbour, most offers
// first: its key's first 8 hex, its part of the unscoped offers, its far
// scoped floods taken and left, and the share expect uses ("-": fewer
// than minJudge, too few to judge).
func fwDebugSuppliers(sup []fwSupplier, minJudge int) string {
	parts := make([]string, len(sup))
	for i, x := range sup {
		share := "-"
		if n := int(x.taken) + int(x.left); n > 0 && n >= minJudge {
			share = fmt.Sprintf("%.3f", float64(x.taken)/float64(n))
		}
		parts[i] = fmt.Sprintf("%.8s offered=%.1f taken=%d left=%d share=%s", x.pk, x.offered, x.taken, x.left, share)
	}
	return strings.Join(parts, "; ")
}

// The row spells out the verdict: a holder misses nothing, the weak
// neighbour of the review misses minExpect only (at minScopedFar 1).
func TestFirewallDebugRow1897(t *testing.T) {
	st := fwBase().run(t, fwRules())
	row := fwDebugRow("f0f0", "F", false, st.of("f0f0"), fwRules())
	if want := "f0f0\tF\tfalse\ttrue\tupToHop\t2\t30\t48\t6\t0\t30.00\t0\t0\t0\t\ta2a20000 offered=30.0 taken=6 left=0 share=1.000"; row != want {
		t.Errorf("row\n%q, want\n%q", row, want)
	}
	if got := len(strings.Split(row, "\t")); got != len(strings.Split(fwDebugHeader, "\t")) {
		t.Errorf("%d columns, header has %d", got, len(strings.Split(fwDebugHeader, "\t")))
	}
	rules := fwRules()
	rules.MinExpect = 31
	if row := fwDebugRow("f0f0", "F", false, st.of("f0f0"), rules); !strings.Contains(row, "\tminExpect\t") {
		t.Errorf("row %q, want it to miss minExpect only", row)
	}
	// N1: next to a firewall, the row names the weak neighbour behind the
	// offers, and an unjudged one shows "-".
	p3 := defaultFirewallRules()
	row = fwDebugRow("c0c0", "R", false, fwP3(0).run(t, p3).of("c0c0"), p3)
	if want := "\t0.60\t0\t0\t0\tminExpect\tb3b30000 offered=60.0 taken=3 left=297 share=0.010"; !strings.HasSuffix(row, want) {
		t.Errorf("P3 row %q, want suffix %q", row, want)
	}
	if got := fwDebugSuppliers([]fwSupplier{{pk: fwKey("b3b3"), offered: 2.5, taken: 4}}, 5); got != "b3b30000 offered=2.5 taken=4 left=0 share=-" {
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
	var in firewallInput
	for deadline := time.Now().Add(2 * time.Minute); ; time.Sleep(time.Second) {
		var ok bool
		if in, ok = srv.firewallInputAt(rules, now); ok {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("the hop resolver did not become ready")
		}
	}
	start := time.Now()
	st := buildFirewallStats(in)
	t.Logf("rules %+v; window %s .. %s; %d transmissions, %d repeaters counted, pass %v",
		rules, in.from.Format(time.RFC3339), in.now.Format(time.RFC3339), len(in.txs), len(st.byPK), time.Since(start).Round(time.Millisecond))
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
	held := 0
	for _, pk := range keys {
		hidden := in.hides != nil && in.hides(pk, names[pk])
		if _, ok := firewallVerdict(st.byPK[pk], rules); ok && !hidden {
			held++
		}
		b.WriteString(fwDebugRow(pk, names[pk], hidden, st.byPK[pk], rules) + "\n")
	}
	t.Logf("holders (visible, before the kommune check of the badge build): %d", held)
	if out := os.Getenv("FIREWALL_DEBUG_OUT"); out != "" {
		if err := os.WriteFile(out, []byte(b.String()), 0o644); err != nil {
			t.Fatal(err)
		}
		t.Logf("wrote %s", out)
		return
	}
	t.Log("\n" + b.String())
}
