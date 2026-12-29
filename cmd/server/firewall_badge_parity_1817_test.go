package main

// #1817 — parity with the measurement script (raw-1817c.py, the owner's
// tool for real data): its synthetic mesh and its counts, written by
// `raw-1817c.py --emit-fixture`, must come out of the server's pass the
// same, repeater by repeater and position by position, with the same
// holders. The mesh holds every case of the plan (see the script's
// build_synthetic): the duplicate rule, code 0, adverts, an edge
// repeater, a general flood.max, a neighbour that filters first, a
// repeater that was off, shared prefixes (step 0), 1-byte paths, a
// listener-only observer, too little evidence, both texts and a hidden
// repeater.

import (
	"encoding/json"
	"os"
	"strings"
	"testing"
	"time"
)

type fwFixture struct {
	Now       int64                   `json:"now"`
	Days      int                     `json:"days"`
	Rules     map[string]int          `json:"rules"`
	Listeners []string                `json:"listeners"`
	Nodes     []fwFixtureNode         `json:"nodes"`
	Inactive  []fwFixtureNode         `json:"inactive"`
	Txs       []fwFixtureTx           `json:"txs"`
	Expect    map[string]fwFixtureOut `json:"expect"`
}

type fwFixtureNode struct {
	PK       string   `json:"pk"`
	Name     string   `json:"name"`
	Role     string   `json:"role"`
	Lat      *float64 `json:"lat"`
	Lon      *float64 `json:"lon"`
	LastSeen string   `json:"lastSeen"`
}

type fwFixtureTx struct {
	ID  int    `json:"id"`
	Raw string `json:"raw"`
	Obs []struct {
		Path string `json:"path"`
		TS   int64  `json:"ts"`
		Dir  string `json:"dir"`
	} `json:"obs"`
}

type fwFixtureOut struct {
	FwdUMin  []int32        `json:"fwdUMin"`
	FwdUMax  []int32        `json:"fwdUMax"`
	FwdSMax  []int32        `json:"fwdSMax"`
	OffU     []int32        `json:"offU"`
	OffS     []int32        `json:"offS"`
	OffUAmb  []int32        `json:"offUAmb"`
	AmbUMax  []int32        `json:"ambUMax"`
	AmbSMax  []int32        `json:"ambSMax"`
	Inactive int            `json:"inactive"`
	Variant  string         `json:"variant"` // "A", "B" or ""
	Hop      int            `json:"hop"`
	Numbers  map[string]int `json:"numbers"`
}

func (n fwFixtureNode) info() nodeInfo {
	out := nodeInfo{PublicKey: n.PK, Name: n.Name, Role: n.Role}
	if n.Lat != nil && n.Lon != nil {
		out.Lat, out.Lon = *n.Lat, *n.Lon
		out.HasGPS = isValidNodePosition(out.Lat, out.Lon)
	}
	out.LastSeen = parseNodeTimestamp(n.LastSeen)
	return out
}

// fwFixtureInput is the fixture as the pass's input, built by the real
// firewallTxOf and firewallResolverFrom.
func fwFixtureInput(t testing.TB, fx *fwFixture) (firewallInput, firewallRules) {
	t.Helper()
	var nodes []nodeInfo
	for _, n := range fx.Nodes {
		nodes = append(nodes, n.info())
	}
	snap := &propInactiveSnapshot{activeKeys: map[string]struct{}{}}
	for _, n := range fx.Inactive {
		snap.nodes = append(snap.nodes, n.info())
	}
	now := time.Unix(fx.Now, 0).UTC()
	from := now.Add(-time.Duration(fx.Days) * 24 * time.Hour)
	r := firewallResolverFrom(nodes, snap, nil, map[string]struct{}{}, now, propYieldCutoff(now, from))
	nonRelay := map[string]struct{}{}
	for _, k := range fx.Listeners {
		nonRelay[strings.ToLower(k)] = struct{}{}
	}
	var txs []firewallTx
	for _, ft := range fx.Txs {
		h, _ := hexByte(ft.Raw, 0)
		route := int(h & 3)
		tx := &StoreTx{ID: ft.ID, RawHex: ft.Raw, RouteType: &route}
		for _, o := range ft.Obs {
			tx.Observations = append(tx.Observations, &StoreObs{TransmissionID: ft.ID, PathJSON: o.Path, Direction: o.Dir,
				Timestamp: time.Unix(o.TS, 0).UTC().Format(time.RFC3339), wireRoute: uint8(route + 1)})
		}
		txs = append(txs, firewallTxOf(tx))
	}
	rules := firewallRules{MaxHop: fx.Rules["max_hop"], MinOffered: fx.Rules["min_offered"], MinNear: fx.Rules["min_near"],
		MinScopedFar: fx.Rules["min_scoped_far"], MinScoped: fx.Rules["min_scoped"], MinEdge: fx.Rules["min_edge"], Days: fx.Days}
	return firewallInput{txs: txs, r: r, active: len(nodes), nonRelay: nonRelay, from: from, now: now, minEdge: rules.MinEdge}, rules
}

func loadFwFixture(t testing.TB) *fwFixture {
	t.Helper()
	b, err := os.ReadFile("testdata/firewall_1817_synthetic.json")
	if err != nil {
		t.Fatal(err)
	}
	var fx fwFixture
	if err := json.Unmarshal(b, &fx); err != nil {
		t.Fatal(err)
	}
	return &fx
}

func TestFirewallParityWithScript1817(t *testing.T) {
	fx := loadFwFixture(t)
	in, rules := fwFixtureInput(t, fx)
	st := buildFirewallStats(in)
	hidden := map[string]bool{}
	for _, n := range fx.Nodes {
		if strings.HasPrefix(n.Name, "\U0001F6AB") {
			hidden[n.PK] = true
		}
	}
	for pk, want := range fx.Expect {
		s := st.byPK[pk]
		if s == nil {
			t.Errorf("%s: no counts, the script has some", pk[:8])
			continue
		}
		for _, h := range []struct {
			name string
			got  *fwHist
			want []int32
		}{{"fwdUMin", &s.fwdUMin, want.FwdUMin}, {"fwdUMax", &s.fwdUMax, want.FwdUMax}, {"fwdSMax", &s.fwdSMax, want.FwdSMax},
			{"offU", &s.offU, want.OffU}, {"offS", &s.offS, want.OffS}, {"offUAmb", &s.offUAmb, want.OffUAmb},
			{"ambUMax", &s.ambUMax, want.AmbUMax}, {"ambSMax", &s.ambSMax, want.AmbSMax}} {
			for i, w := range h.want {
				if h.got[i] != w {
					t.Errorf("%s %s[%d] = %d, script %d", pk[:8], h.name, i, h.got[i], w)
				}
			}
		}
		if s.inactive != want.Inactive {
			t.Errorf("%s inactive = %d, script %d", pk[:8], s.inactive, want.Inactive)
		}
		h, ok := firewallVerdict(s, rules)
		gotVar := ""
		if ok {
			gotVar = map[string]string{firewallUpToHop: "A", firewallNoUnscoped: "B"}[h.Variant]
		}
		if gotVar != want.Variant || (ok && (h.Hop != want.Hop || h.Offered != want.Numbers["offered"] ||
			h.Near != want.Numbers["near"] || h.Scoped != want.Numbers["scoped"])) {
			t.Errorf("%s verdict = %q %+v, script %q hop %d %v", pk[:8], gotVar, h, want.Variant, want.Hop, want.Numbers)
		}
	}
	// The server counts hidden repeaters too (its badge build drops them);
	// the script leaves them out. Nothing else may differ.
	holders := 0
	for pk, s := range st.byPK {
		if _, ok := fx.Expect[pk]; ok {
			if _, held := firewallVerdict(s, rules); held {
				holders++
			}
			continue
		}
		if !hidden[pk] {
			t.Errorf("%s: counts the script does not have", pk[:8])
		}
	}
	if holders != 3 {
		t.Errorf("holders = %d, want the script's 3", holders)
	}

	// The script has no expectation gate (PR #1897 F1): the fixture's rules
	// have no min_expect, so the comparison above runs with it off. With
	// the default 10, only D keeps the badge. Every offer here has one
	// supplying neighbour (R2), so the share per neighbour (#1897 N1) is
	// the same number. The planted filter F relays 6 of the 100 scoped
	// floods R2 passed on from far, so of its 90 unscoped offers about 5.4
	// would be expected: not a clear case. D: 383 × 48 / (48 + 52).
	gated := rules
	gated.MinExpect = defaultFirewallRules().MinExpect
	for _, c := range []struct {
		prefix string
		expect float64
		held   bool
	}{{"f0f0", 90 * 6 / 100.0, false}, {"d0d0", 383 * 48 / 100.0, true}} {
		s := st.byPK[fwKey(c.prefix)]
		if len(s.suppliers) != 1 || s.suppliers[0].pk != fwKey("a2a2") {
			t.Errorf("%s suppliers = %+v, want R2 alone", c.prefix, s.suppliers)
		}
		h, ok := firewallVerdict(s, gated)
		if ok != c.held || h.Expect < c.expect-1e-9 || h.Expect > c.expect+1e-9 {
			t.Errorf("%s with the gate = %+v %v, want expect %v, held %v", c.prefix, h, ok, c.expect, c.held)
		}
	}
	gatedHolders := 0
	for _, s := range st.byPK {
		if _, ok := firewallVerdict(s, gated); ok {
			gatedHolders++
		}
	}
	if gatedHolders != 1 {
		t.Errorf("holders with the gate = %d, want 1 (D)", gatedHolders)
	}
}
