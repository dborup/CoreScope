package main

// #1780 M1 — repeater badges: each rule at its boundary, the order of a
// repeater's badges, ties, hidden and blacklisted repeaters, the steady
// holders, the endpoint against the Areas (DAGI) answers, and the cost.

import (
	"encoding/json"
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"
)

// --- fixtures ---------------------------------------------------------------

const (
	nbRegionMidt = "1082" // Region Midtjylland
	nbRegionHovd = "1084" // Region Hovedstaden
	nbRegionSyd  = "1083" // Region Syddanmark
)

func nbArea(t *testing.T, l DagiLayer, code string) DagiArea {
	t.Helper()
	idx := dagiTestIndex(t)
	fi, ok := idx.layers[l].byCode[code]
	if !ok {
		t.Fatalf("no %s %s", l, code)
	}
	return idx.layers[l].features[fi].area
}

// nbPair is a pair of layer l with traffic: busiest (nil: none) carried
// share of packets; it sits on side a.
func nbPair(t *testing.T, l DagiLayer, a, b string, packets int, busiest string, share float64, withheld bool) AreaLinkPair {
	t.Helper()
	pa, pb := nbArea(t, l, a), nbArea(t, l, b)
	tr := &AreaTraffic{Packets: packets, BusiestShare: share, BusiestWithheld: withheld, Top: []AreaTrafficCarrier{}}
	if busiest != "" && !withheld {
		tr.Busiest = &AreaLinkNode{Pubkey: busiest, Name: "R " + busiest[:4], Area: pa}
	}
	if pa.Code > pb.Code {
		pa, pb = pb, pa
	}
	return AreaLinkPair{A: pa, B: pb, Traffic: tr}
}

// nbLinks is a links snapshot whose region and landsdel answers carry the
// given pairs (no cut graph).
func nbLinks(t *testing.T, region, landsdel []AreaLinkPair) *areaLinksSnapshot {
	t.Helper()
	idx := dagiTestIndex(t)
	s := &areaLinksSnapshot{dagi: &dagiMembershipSnapshot{idx: idx}, traffic: &areaTrafficSnapshot{idx: idx, builtAt: time.Date(2026, 12, 24, 12, 0, 0, 0, time.UTC)}}
	s.layers[DagiRegion].resp.Pairs = region
	s.layers[DagiLandsdel].resp.Pairs = landsdel
	return s
}

// nbStats is an area pass with every row empty; set fills a kommune.
func nbStats(t testing.TB) *dagiAreaStats {
	t.Helper()
	idx := dagiTestIndex(t)
	tb := dagiAreaSlotsFor(idx)
	return &dagiAreaStats{idx: idx, table: tb, rows: make([]dagiAreaCounts, len(tb.slots)), generatedAt: time.Date(2026, 12, 24, 12, 0, 0, 0, time.UTC)}
}

func nbSetKommune(t *testing.T, st *dagiAreaStats, code string, active int, busiest ...DagiAreaRepeater) {
	t.Helper()
	si, ok := st.table.slotOf[DagiKommune][code]
	if !ok {
		t.Fatalf("no kommune %s", code)
	}
	st.rows[si].activeRepeaters = active
	st.rows[si].busiest = busiest
}

func rep(pk string, passedOn int) DagiAreaRepeater {
	return DagiAreaRepeater{PublicKey: pk, Name: "R " + pk[:4], PassedOn: passedOn}
}

func nbKey(c byte) string { return strings.Repeat(string(c), 64) }

func nbBadges(resp NodeBadgesResponse, pk string) []NodeBadge {
	for _, e := range resp.Nodes {
		if e.Pubkey == pk {
			return e.Badges
		}
	}
	return nil
}

func nbKinds(bs []NodeBadge) string {
	k := make([]string, len(bs))
	for i, b := range bs {
		k[i] = b.Kind
	}
	return strings.Join(k, ",")
}

// --- links -------------------------------------------------------------------

func TestNodeBadgesLinksThreshold(t *testing.T) {
	a, b := nbKey('a'), nbKey('b')
	links := nbLinks(t, []AreaLinkPair{
		nbPair(t, DagiRegion, nbRegionMidt, nbRegionHovd, 100, a, 0.36, false), // at the limit: a badge, at 36 %
		nbPair(t, DagiRegion, nbRegionSyd, nbRegionHovd, 99, b, 0.95, false),   // one short: none
	}, nil)
	resp := buildNodeBadges(nodeBadgeInput{links: links})
	got := nbBadges(resp, a)
	if len(got) != 1 || got[0].Kind != nodeBadgeLinks || got[0].Share != 0.36 || got[0].Packets != 100 {
		t.Fatalf("a = %+v", got)
	}
	if got[0].Area.Code != nbRegionMidt || got[0].Area.Param != "dkregion" || got[0].Other.Code != nbRegionHovd {
		t.Errorf("a's area %+v other %+v: its own side first, the far side as other", got[0].Area, got[0].Other)
	}
	if nbBadges(resp, b) != nil {
		t.Errorf("99 packets got a badge: %+v", nbBadges(resp, b))
	}
	if resp.TrafficBuiltAt != "2026-12-24T12:00:00Z" {
		t.Errorf("trafficBuiltAt %q", resp.TrafficBuiltAt)
	}
}

// A withheld busiest repeater: no badge for the pair, never the second.
func TestNodeBadgesLinksWithheldBusiest(t *testing.T) {
	links := nbLinks(t, []AreaLinkPair{nbPair(t, DagiRegion, nbRegionMidt, nbRegionHovd, 500, "", 0.8, true)}, nil)
	p := &links.layers[DagiRegion].resp.Pairs[0]
	p.Traffic.Top = []AreaTrafficCarrier{{Hidden: true, Packets: 400}, {Node: &AreaLinkNode{Pubkey: nbKey('c'), Area: p.A}, Packets: 300}}
	if resp := buildNodeBadges(nodeBadgeInput{links: links}); len(resp.Nodes) != 0 {
		t.Errorf("badges %+v, want none: the second carrier must not stand in", resp.Nodes)
	}
}

// Region before landsdel, then the most packets; the others are named.
func TestNodeBadgesLinksSeveralPairs(t *testing.T) {
	a := nbKey('a')
	links := nbLinks(t,
		[]AreaLinkPair{nbPair(t, DagiRegion, nbRegionMidt, nbRegionHovd, 150, a, 0.5, false)},
		[]AreaLinkPair{
			nbPair(t, DagiLandsdel, dagiLandsdelOestjylland, dagiLandsdelFyn, 900, a, 0.9, false),
			nbPair(t, DagiLandsdel, dagiLandsdelFyn, dagiLandsdelOestjylland, 0, "", 0, false), // no traffic
		})
	got := nbBadges(buildNodeBadges(nodeBadgeInput{links: links}), a)
	if len(got) != 1 {
		t.Fatalf("badges %+v, want one links badge", got)
	}
	b := got[0]
	if b.Area.Layer != "region" || b.Packets != 150 || len(b.Also) != 1 || b.Also[0].Area.Layer != "landsdel" || b.Also[0].Packets != 900 {
		t.Errorf("badge %+v also %+v: region first, the landsdel pair named", b, b.Also)
	}
	// Two landsdel pairs: the one with more packets first.
	links = nbLinks(t, nil, []AreaLinkPair{
		nbPair(t, DagiLandsdel, dagiLandsdelFyn, dagiLandsdelOestjylland, 120, a, 0.4, false),
		nbPair(t, DagiLandsdel, dagiLandsdelOestjylland, dagiLandsdelNordjylland, 300, a, 0.6, false),
	})
	b = nbBadges(buildNodeBadges(nodeBadgeInput{links: links}), a)[0]
	if b.Packets != 300 || b.Also[0].Packets != 120 {
		t.Errorf("by packets: %+v", b)
	}
}

// Equal packets: by the codes, the same way every build.
func TestNodeBadgesLinksTieStable(t *testing.T) {
	a := nbKey('a')
	p1 := nbPair(t, DagiLandsdel, dagiLandsdelOestjylland, dagiLandsdelFyn, 200, a, 0.5, false)
	p2 := nbPair(t, DagiLandsdel, dagiLandsdelOestjylland, dagiLandsdelNordjylland, 200, a, 0.5, false)
	first := ""
	for i, pairs := range [][]AreaLinkPair{{p1, p2}, {p2, p1}} {
		b := nbBadges(buildNodeBadges(nodeBadgeInput{links: nbLinks(t, nil, pairs)}), a)[0]
		got := b.Area.Code + "/" + b.Other.Code
		if i == 0 {
			first = got
		} else if got != first {
			t.Errorf("order changed with the input: %s then %s", first, got)
		}
	}
	if !strings.HasSuffix(first, "/"+dagiLandsdelFyn) || dagiLandsdelFyn > dagiLandsdelNordjylland {
		t.Errorf("first %s: the lower far code first", first)
	}
}

// Before the first traffic walk there is no links badge.
func TestNodeBadgesLinksNoTraffic(t *testing.T) {
	links := nbLinks(t, []AreaLinkPair{nbPair(t, DagiRegion, nbRegionMidt, nbRegionHovd, 500, nbKey('a'), 0.5, false)}, nil)
	links.traffic = nil
	if resp := buildNodeBadges(nodeBadgeInput{links: links}); len(resp.Nodes) != 0 || resp.TrafficBuiltAt != "" {
		t.Errorf("no walk yet: %+v", resp)
	}
}

// --- depends -------------------------------------------------------------------

// A star around Odense: with 4 leaves removing the hub cuts 3 off (the
// largest piece stays), with 3 leaves only 2.
func TestNodeBadgesDependsThreshold(t *testing.T) {
	for _, tc := range []struct {
		leaves []string
		badge  bool
	}{
		{[]string{"nyborg", "svendborg", "assens", "korsoer"}, true},
		{[]string{"nyborg", "svendborg", "assens"}, false},
	} {
		names := append([]string{"odense"}, tc.leaves...)
		var edges []*NeighborEdge
		for _, l := range tc.leaves {
			edges = append(edges, alEdge("odense", l, 10))
		}
		in := alInput(t, acNodes(names...), edges)
		snap := buildAreaLinks(in, defaultAreaLinkOpts())
		got := nbBadges(buildNodeBadges(nodeBadgeInput{links: snap}), alPK("odense"))
		if !tc.badge {
			if got != nil {
				t.Errorf("%d leaves: %+v, want none", len(tc.leaves), got)
			}
			continue
		}
		if len(got) != 1 || got[0].Kind != nodeBadgeDepends || got[0].CutOff != 3 {
			t.Fatalf("%d leaves: %+v", len(tc.leaves), got)
		}
		if got[0].Area.Layer == "" || got[0].Area.Code == "" {
			t.Errorf("no area to link to: %+v", got[0].Area)
		}
	}
}

// The total is the one every layer's cut lists carry, and the link goes to
// the finest area that lists the repeater.
func TestNodeBadgesDependsTotalIsLayerFree(t *testing.T) {
	// Korsør (Slagelse) holds four Fyn repeaters to Sjælland: it cuts off
	// 4 in all, 4 in Fyn (landsdel and region Syddanmark), at most 2 in
	// any one kommune.
	leaves := []string{"odense", "nyborg", "svendborg", "assens"}
	names := append([]string{"korsoer", "slagelse", "naestved", "soroe", "holbaek", "kalundborg"}, leaves...)
	edges := []*NeighborEdge{alEdge("korsoer", "slagelse", 10), alEdge("slagelse", "naestved", 10), alEdge("slagelse", "soroe", 10),
		alEdge("naestved", "soroe", 10), alEdge("soroe", "holbaek", 10), alEdge("holbaek", "kalundborg", 10), alEdge("kalundborg", "slagelse", 10)}
	for _, l := range leaves {
		edges = append(edges, alEdge("korsoer", l, 10))
	}
	snap := buildAreaLinks(alInput(t, acNodes(names...), edges), defaultAreaLinkOpts())
	pk := alPK("korsoer")
	got := nbBadges(buildNodeBadges(nodeBadgeInput{links: snap}), pk)
	if len(got) != 1 || got[0].CutOff != 4 {
		t.Fatalf("korsør %+v, want cutOff 4", got)
	}
	for _, l := range areaLinkLayers {
		for _, a := range snap.layers[l].cuts.Areas {
			for _, c := range a.Cuts {
				if c.Repeater.Pubkey == pk && c.CutOff != got[0].CutOff {
					t.Errorf("%s %s lists cutOff %d, badge %d", l, a.Area.Code, c.CutOff, got[0].CutOff)
				}
			}
		}
	}
	if got[0].Area.Layer != "landsdel" || got[0].Area.Code != dagiLandsdelFyn {
		t.Errorf("link area %+v, want landsdel Fyn: no kommune lists it, Fyn is the finer of the two that do", got[0].Area)
	}
}

// A hidden hub is not in the edge set: no badge, and nothing it would cut
// off is counted for anyone.
func TestNodeBadgesDependsHidden(t *testing.T) {
	leaves := []string{"nyborg", "svendborg", "assens", "korsoer"}
	var edges []*NeighborEdge
	for _, l := range leaves {
		edges = append(edges, alEdge("odense", l, 10))
	}
	in := alInput(t, acNodes(append([]string{"odense"}, leaves...)...), edges)
	in.hidden = func(pk, _ string) bool { return pk == alPK("odense") }
	resp := buildNodeBadges(nodeBadgeInput{links: buildAreaLinks(in, defaultAreaLinkOpts())})
	if len(resp.Nodes) != 0 {
		t.Errorf("badges %+v, want none", resp.Nodes)
	}
	// And a rule newer than the build drops it too.
	in.hidden = nil
	snap := buildAreaLinks(in, defaultAreaLinkOpts())
	resp = buildNodeBadges(nodeBadgeInput{links: snap, hidden: func(pk, _ string) bool { return pk == alPK("odense") }})
	if len(resp.Nodes) != 0 {
		t.Errorf("badges under a newer rule %+v, want none", resp.Nodes)
	}
}

// --- busiest -------------------------------------------------------------------

func TestNodeBadgesBusiestThresholds(t *testing.T) {
	a, b := nbKey('a'), nbKey('b')
	for _, tc := range []struct {
		name    string
		active  int
		relayed int
		badge   bool
	}{
		{"at both limits", 3, 50, true},
		{"one relay short", 3, 49, false},
		{"two active repeaters", 2, 500, false},
	} {
		st := nbStats(t)
		nbSetKommune(t, st, "0751", tc.active, rep(a, tc.relayed), rep(b, 1))
		st.holders = stepKommuneHolders(nil, st)
		got := nbBadges(buildNodeBadges(nodeBadgeInput{areas: st}), a)
		if tc.badge != (len(got) == 1) {
			t.Errorf("%s: %+v", tc.name, got)
			continue
		}
		if tc.badge && (got[0].Kind != nodeBadgeBusiest || got[0].PassedOn != tc.relayed || got[0].Area.Code != "0751" || got[0].Area.Name != "Aarhus" || got[0].Area.Param != "kommune") {
			t.Errorf("%s: %+v", tc.name, got[0])
		}
	}
}

// The holder keeps it at +9 % and loses it on the second pass at +10 %.
func TestNodeBadgesBusiestHolderLead(t *testing.T) {
	a, b := nbKey('a'), nbKey('b')
	h := stepKommuneHold(kommuneHold{}, []DagiAreaRepeater{rep(a, 100), rep(b, 50)})
	if h.pk != a {
		t.Fatalf("first pass: %+v", h)
	}
	for i := 0; i < 5; i++ {
		if h = stepKommuneHold(h, []DagiAreaRepeater{rep(b, 109), rep(a, 100)}); h.pk != a || h.streak != 0 {
			t.Fatalf("+9 %% pass %d: %+v, the holder keeps it", i+1, h)
		}
	}
	if h = stepKommuneHold(h, []DagiAreaRepeater{rep(b, 110), rep(a, 100)}); h.pk != a || h.streak != 1 {
		t.Fatalf("+10 %% first pass: %+v, the holder still keeps it", h)
	}
	// A pass where it is not clearly ahead starts the count again.
	if h = stepKommuneHold(h, []DagiAreaRepeater{rep(b, 105), rep(a, 100)}); h.pk != a || h.streak != 0 {
		t.Fatalf("+5 %% in between: %+v", h)
	}
	h = stepKommuneHold(h, []DagiAreaRepeater{rep(b, 110), rep(a, 100)})
	if h = stepKommuneHold(h, []DagiAreaRepeater{rep(b, 110), rep(a, 100)}); h.pk != b || h.streak != 0 {
		t.Fatalf("+10 %% second pass in a row: %+v, b takes it", h)
	}
	// A holder off the list (hidden now, or below five others): the top
	// at once.
	if h = stepKommuneHold(kommuneHold{pk: a}, []DagiAreaRepeater{rep(b, 10)}); h.pk != b {
		t.Errorf("holder gone: %+v", h)
	}
	if h = stepKommuneHold(kommuneHold{pk: a}, nil); h.pk != "" {
		t.Errorf("no list: %+v", h)
	}
}

// Ties keep the holder; with no holder the list's order (name, then key)
// decides, the same every pass.
func TestNodeBadgesBusiestTie(t *testing.T) {
	a, b := nbKey('a'), nbKey('b')
	if h := stepKommuneHold(kommuneHold{pk: b}, []DagiAreaRepeater{rep(a, 100), rep(b, 100)}); h.pk != b {
		t.Errorf("tie: %+v, the holder keeps it", h)
	}
	if h := stepKommuneHold(kommuneHold{}, []DagiAreaRepeater{rep(a, 100), rep(b, 100)}); h.pk != a {
		t.Errorf("tie with no holder: %+v, the list's first", h)
	}
}

// The pass steps the holders: a challenger 10 % ahead takes the kommune on
// the second pass, and the endpoint says what the Areas tab says.
func TestNodeBadgesBusiestAcrossPasses(t *testing.T) {
	w := newWorld1002(t, cfg1002())
	for i := 0; i < 100; i++ {
		w.addTx(time.Duration(i+1)*time.Minute, 1, nil, n1002AarC)
	}
	aarC, aarN := strings.ToLower(pk1002(n1002AarC)), strings.ToLower(pk1002(n1002AarN))
	resp := nbGet(t, w)
	if got := nbBadges(resp, aarC); nbKinds(got) != "busiest" || got[0].PassedOn != 100 {
		t.Fatalf("pass 1: %+v", resp.Nodes)
	}
	if ov := w.overview("kommune=0751"); ov.BusiestRepeaters[0].PassedOn != 100 || ov.Row.ActiveRepeaters < nodeBadgeKommuneMinActive {
		t.Fatalf("the Areas tab: %+v active %d", ov.BusiestRepeaters, ov.Row.ActiveRepeaters)
	}
	for i := 0; i < 110; i++ {
		w.addTx(time.Duration(i+1)*time.Minute, 1, nil, n1002AarN)
	}
	if resp = nbGet(t, w); nbBadges(resp, aarC) == nil || nbBadges(resp, aarN) != nil {
		t.Fatalf("pass 2 (+10 %% once): %+v", resp.Nodes)
	}
	if resp = nbGet(t, w); nbBadges(resp, aarC) != nil || nbBadges(resp, aarN)[0].PassedOn != 110 {
		t.Fatalf("pass 3 (+10 %% twice): %+v", resp.Nodes)
	}
}

// A hidden repeater relays the most: the list leaves it out, as the Areas
// tab does, and its traffic is in no count. A blacklisting is never
// answered from an older pass.
func TestNodeBadgesBusiestHiddenAndBlacklist(t *testing.T) {
	cfg := cfg1002()
	w := newWorld1002(t, cfg)
	for i := 0; i < 200; i++ {
		w.addTx(time.Duration(i+1)*time.Minute, 1, nil, n1002Prefix) // "zzHidden Aarhus"
	}
	for i := 0; i < 60; i++ {
		w.addTx(time.Duration(i+1)*time.Minute, 1, nil, n1002AarC)
	}
	w.passRelays()
	w2 := w.get("/api/analytics/node-badges")
	if strings.Contains(strings.ToLower(w2.Body.String()), strings.ToLower(pk1002(n1002Prefix))) || strings.Contains(w2.Body.String(), "200") {
		t.Fatalf("the hidden repeater shows: %s", w2.Body.String())
	}
	aarC := strings.ToLower(pk1002(n1002AarC))
	resp := nbGet(t, w)
	if got := nbBadges(resp, aarC); len(got) != 1 || got[0].PassedOn != 60 {
		t.Fatalf("Aarhus C %+v: the busiest of the repeaters shown", got)
	}
	if b := w.overview("kommune=0751").BusiestRepeaters; b[0].PublicKey != pk1002(n1002AarC) {
		t.Fatalf("the Areas tab lists %+v first", b[0])
	}
	cfg.SetNodeBlacklist(append(append([]string(nil), cfg.NodeBlacklist...), pk1002(n1002AarC)))
	body := w.get("/api/analytics/node-badges").Body.String()
	if strings.Contains(strings.ToLower(body), aarC) {
		t.Errorf("a blacklisted repeater is served from the older pass: %s", body)
	}
}

// --- hub ---------------------------------------------------------------------

func cands(scores ...float64) []hubCand {
	out := make([]hubCand, len(scores))
	for i, s := range scores {
		out[i] = hubCand{pk: nbKey(byte('a' + i)), score: s}
	}
	return out
}

func TestNodeBadgesHubLeadBoundaries(t *testing.T) {
	a := nbKey('a')
	for _, tc := range []struct {
		name   string
		prev   string
		scores []float64
		want   string
	}{
		{"lone at 0.05", "", []float64{0.05}, a},
		{"lone below 0.05", "", []float64{0.0499}, ""},
		{"exactly 1.5 times the next", "", []float64{0.15, 0.1}, a},
		{"below 1.5 times", "", []float64{0.149, 0.1}, ""},
		{"1.5 times but below 0.05", "", []float64{0.045, 0.03}, ""},
		{"tie", "", []float64{0.2, 0.2}, ""},
		{"no one at all", "", nil, ""},
		{"holder keeps at 0.04", a, []float64{0.04}, a},
		{"holder loses below 0.04", a, []float64{0.0399}, ""},
		{"holder keeps at 1.3 times", a, []float64{0.13, 0.1}, a},
		{"holder loses below 1.3 times", a, []float64{0.129, 0.1}, ""},
		{"holder overtaken: the new leader must lead clearly", a, []float64{0.1, 0.12}, ""},
	} {
		c := cands(tc.scores...)
		if tc.name == "holder overtaken: the new leader must lead clearly" {
			c[0], c[1] = c[1], c[0] // by score: b first
		}
		if got := stepHubHold(tc.prev, c); got != tc.want {
			t.Errorf("%s: %q, want %q", tc.name, got, tc.want)
		}
	}
	// Overtaken clearly: b leads by 1.5 and takes it.
	c := []hubCand{{pk: nbKey('b'), score: 0.3}, {pk: a, score: 0.1}}
	if got := stepHubHold(a, c); got != nbKey('b') {
		t.Errorf("overtaken clearly: %q", got)
	}
}

// Every repeater of the kommune is compared, hidden ones too: a hidden
// leader means nobody gets the badge; a hidden second can deny the lead.
func TestNodeBadgesHubHidden(t *testing.T) {
	w := newWorld1002(t, cfg1002())
	st := w.store.GetDagiAreaStats()
	nodes, _ := w.store.getCachedNodesAndPM()
	dagi := w.store.dagiSnapshot()
	pk := func(n int) string { return strings.ToLower(pk1002(n)) }
	hidden := func(p, name string) bool { return nodeListHidden(w.srv.cfg, p, name) }
	run := func(scores map[string]float64) NodeBadgesResponse {
		hubs := stepHubHolders(nil, hubCandidates(nodes, dagi, scores))
		return buildNodeBadges(nodeBadgeInput{areas: st, hubs: hubs, hidden: hidden})
	}
	// Aarhus C leads clearly: its badge.
	resp := run(map[string]float64{pk(n1002AarC): 0.3, pk(n1002AarN): 0.1})
	if got := nbBadges(resp, pk(n1002AarC)); nbKinds(got) != "hub" || got[0].Score != 0.3 || got[0].Area.Code != "0751" {
		t.Fatalf("Aarhus C %+v", resp.Nodes)
	}
	// The blacklisted repeater leads: nobody.
	if resp = run(map[string]float64{pk(n1002Black): 0.9, pk(n1002AarC): 0.3}); len(resp.Nodes) != 0 {
		t.Errorf("a blacklisted leader: %+v, want none", resp.Nodes)
	}
	// The hidden-prefix repeater is second and close: no clear lead.
	if resp = run(map[string]float64{pk(n1002AarC): 0.3, pk(n1002Prefix): 0.25}); len(resp.Nodes) != 0 {
		t.Errorf("a hidden second within 1.5: %+v, want none", resp.Nodes)
	}
	// A kommune with fewer than 3 active repeaters: none (København has one).
	if resp = run(map[string]float64{pk(n1002KbhK): 0.5}); len(resp.Nodes) != 0 {
		t.Errorf("København: %+v", resp.Nodes)
	}
}

// --- order, endpoint ------------------------------------------------------------

// One repeater with every badge: links, hub, busiest, depends.
func TestNodeBadgesOrder(t *testing.T) {
	leaves := []string{"nyborg", "svendborg", "assens", "korsoer"}
	var edges []*NeighborEdge
	for _, l := range leaves {
		edges = append(edges, alEdge("odense", l, 10))
	}
	in := alInput(t, acNodes(append([]string{"odense"}, leaves...)...), edges)
	snap := buildAreaLinks(in, defaultAreaLinkOpts())
	pk := alPK("odense")
	snap.traffic = &areaTrafficSnapshot{idx: snap.dagi.idx}
	snap.layers[DagiLandsdel].resp.Pairs = []AreaLinkPair{nbPair(t, DagiLandsdel, dagiLandsdelFyn, dagiLandsdelOestjylland, 300, pk, 0.7, false)}
	st := nbStats(t)
	nbSetKommune(t, st, "0461", 5, rep(pk, 80)) // Odense
	st.holders = stepKommuneHolders(nil, st)
	hubs := map[string]hubHolder{"0461": {pk: pk, score: 0.2}}
	got := nbBadges(buildNodeBadges(nodeBadgeInput{links: snap, areas: st, hubs: hubs}), pk)
	if nbKinds(got) != "links,hub,busiest,depends" {
		t.Errorf("order %s", nbKinds(got))
	}
}

// nbAarhusV is one more visible repeater in Aarhus (a seed hook).
const nbAarhusV = 90

func nbSeedAarhusV(t *testing.T, db *DB, now time.Time) {
	mustExec(t, db, `INSERT INTO nodes (public_key, name, role, lat, lon, last_seen, first_seen) VALUES (?, 'Aarhus V', 'repeater', 56.1500, 10.1700, ?, ?)`,
		pk1002(nbAarhusV), now.Add(-time.Minute).Format(time.RFC3339), now.Add(-400*24*time.Hour).Format(time.RFC3339))
}

func nbGet(t *testing.T, w *world1002) NodeBadgesResponse {
	t.Helper()
	w.passRelays() // #1782: Busiest counts what the walk says was passed on
	var resp NodeBadgesResponse
	dagiGetJSON(t, w.router, "/api/analytics/node-badges", &resp)
	return resp
}

// nbClientFlag is /api/config/client's nodeBadges.
func nbClientFlag(t *testing.T, router http.Handler) bool {
	t.Helper()
	var c struct {
		NodeBadges *bool `json:"nodeBadges"`
	}
	dagiGetJSON(t, router, "/api/config/client", &c)
	if c.NodeBadges == nil {
		t.Fatal("no nodeBadges in the client config")
	}
	return *c.NodeBadges
}

func TestNodeBadgesEndpointOff(t *testing.T) {
	_, router := newDagiServer(t, dagiOff(), "memory")
	if w := dagiGet(t, router, "/api/analytics/node-badges"); w.Code != 404 {
		t.Errorf("DAGI off = %d, want 404", w.Code)
	}
	if nbClientFlag(t, router) {
		t.Error("client config says badges on with DAGI off")
	}
	_, on := newDagiServer(t, dagiSeedConfig(), "memory")
	if !nbClientFlag(t, on) {
		t.Error("client config says badges off by default")
	}
	off := false
	cfg := dagiSeedConfig()
	cfg.NodeBadges = &NodeBadgesConfig{Enabled: &off}
	_, router = newDagiServer(t, cfg, "memory")
	if w := dagiGet(t, router, "/api/analytics/node-badges"); w.Code != 404 {
		t.Errorf("nodeBadges off = %d, want 404", w.Code)
	}
	if nbClientFlag(t, router) {
		t.Error("client config says badges on with nodeBadges off")
	}
	if !(&Config{}).NodeBadgesEnabled() {
		t.Error("missing nodeBadges must mean on")
	}
}

// Before the graph tick: no links or depends badge and no cold graph build
// on the request; busiest still comes.
func TestNodeBadgesEndpointGraphNotBuilt(t *testing.T) {
	w := newWorld1002(t, cfg1002())
	for i := 0; i < 60; i++ {
		w.addTx(time.Duration(i+1)*time.Minute, 1, nil, n1002AarC)
	}
	resp := nbGet(t, w)
	if resp.LinksBuiltAt != "" || resp.TrafficBuiltAt != "" || w.srv.areaLinksSnap.Load() != nil {
		t.Errorf("links built on the request: %+v", resp)
	}
	if nbKinds(nbBadges(resp, strings.ToLower(pk1002(n1002AarC)))) != "busiest" {
		t.Errorf("busiest missing: %+v", resp.Nodes)
	}
	if resp.Rules.LinkMinPackets != 100 || resp.Rules.MinCutOff != 3 || resp.Rules.KommuneMinActive != 3 || resp.Rules.KommuneMinPassedOn != 50 ||
		resp.Rules.LeadPercent != 10 || resp.Rules.HubMinScore != 0.05 || resp.Rules.HubKeepLead != 1.3 {
		t.Errorf("rules %+v", resp.Rules)
	}
}

// The endpoint's numbers are the Areas (DAGI) answers' numbers, and a
// blacklisting is never answered from the older build.
func TestNodeBadgesEndpointMatchesAreas(t *testing.T) {
	cfg := cfg1002()
	w := newWorld1002(t, cfg, nbSeedAarhusV)
	pk := func(n int) string { return strings.ToLower(pk1002(n)) }
	// A star around Aarhus C (4 visible leaves in Aarhus): it cuts 3 off.
	// (The observer-blacklisted repeater would be withheld: not a leaf.)
	w.srv.neighborGraph.Store(alSeedGraph(
		&NeighborEdge{NodeA: pk(n1002AarC), NodeB: pk(n1002AarN), Count: 10},
		&NeighborEdge{NodeA: pk(n1002AarC), NodeB: pk(n1002AarStale), Count: 10},
		&NeighborEdge{NodeA: pk(n1002AarC), NodeB: pk(n1002AarDead), Count: 10},
		&NeighborEdge{NodeA: pk(n1002AarC), NodeB: pk(nbAarhusV), Count: 10},
	))
	// 400 packets crossed Midtjylland–Hovedstaden, 87.5 % through Aarhus C.
	idx := w.srv.dagiIndex()
	dagi := w.store.dagiSnapshot()
	at := dagi.nodes[pk1002(n1002AarC)].at
	ra, rb := idx.layers[DagiRegion].byCode[nbRegionMidt], idx.layers[DagiRegion].byCode[nbRegionHovd]
	tr := &areaTrafficSnapshot{idx: idx, builtAt: time.Date(2026, 12, 24, 11, 0, 0, 0, time.UTC)}
	tr.layers[DagiRegion] = []areaTrafficPair{{a: ra, b: rb, packets: 400, ab: 400, repeaters: 2,
		top: []areaTrafficRep{{pk: pk(n1002AarC), name: "Aarhus C", at: at, packets: 350}, {pk: pk(n1002KbhK), name: "Kbh K", at: dagi.nodes[pk1002(n1002KbhK)].at, packets: 50}}}}
	w.srv.areaTrafficSnap.Store(tr)
	w.srv.areaLinks()
	for i := 0; i < 70; i++ {
		w.addTx(time.Duration(i+1)*time.Minute, 1, nil, n1002AarC)
	}
	w.store.bridgeScoreFull.Store(&bridgeScoreSet{scores: map[string]float64{pk(n1002AarC): 0.4, pk(n1002AarN): 0.1}})

	resp := nbGet(t, w)
	got := nbBadges(resp, pk(n1002AarC))
	if nbKinds(got) != "links,hub,busiest,depends" {
		t.Fatalf("Aarhus C %+v", resp.Nodes)
	}
	var region AreaLinksResponse
	dagiGetJSON(t, w.router, "/api/analytics/dagi-links?layer=region", &region)
	var pair *AreaLinkPair
	for i := range region.Pairs {
		if region.Pairs[i].Traffic != nil && region.Pairs[i].Traffic.Packets == 400 {
			pair = &region.Pairs[i]
		}
	}
	if pair == nil || got[0].Share != pair.Traffic.BusiestShare || got[0].Packets != pair.Traffic.Packets || got[0].Share != 0.875 {
		t.Errorf("links %+v, the tab %+v", got[0], pair)
	}
	if ov := w.overview("kommune=0751"); got[2].PassedOn != ov.BusiestRepeaters[0].PassedOn {
		t.Errorf("busiest %d, the tab %d", got[2].PassedOn, ov.BusiestRepeaters[0].PassedOn)
	}
	for _, layer := range []string{"kommune", "landsdel", "region"} {
		var cuts AreaCutsResponse
		dagiGetJSON(t, w.router, "/api/analytics/dagi-links/cuts?layer="+layer, &cuts)
		for _, a := range cuts.Areas {
			for _, c := range a.Cuts {
				if c.Repeater.Pubkey == pk(n1002AarC) && c.CutOff != got[3].CutOff {
					t.Errorf("%s lists cutOff %d, badge %d", layer, c.CutOff, got[3].CutOff)
				}
			}
		}
	}
	if got[3].CutOff != 3 || got[3].Area.Code != "0751" {
		t.Errorf("depends %+v", got[3])
	}
	cfg.SetNodeBlacklist(append(append([]string(nil), cfg.NodeBlacklist...), pk1002(n1002AarC)))
	body := w.get("/api/analytics/node-badges").Body.String()
	if strings.Contains(strings.ToLower(body), pk(n1002AarC)) {
		t.Errorf("served from before the blacklisting: %s", body)
	}
	var after NodeBadgesResponse
	if err := json.Unmarshal([]byte(body), &after); err != nil {
		t.Fatal(err)
	}
	for _, e := range after.Nodes {
		for _, b := range e.Badges {
			if b.Kind == nodeBadgeLinks {
				t.Errorf("the second carrier stands in: %+v", e)
			}
		}
	}
}

// With the recomputer running, a second request is the same build (one
// pointer check); a blacklisting builds again and drops the repeater.
func TestNodeBadgesEndpointCached(t *testing.T) {
	cfg := cfg1002()
	w := newWorld1002(t, cfg)
	for i := 0; i < 60; i++ {
		w.addTx(time.Duration(i+1)*time.Minute, 1, nil, n1002AarC)
	}
	stop := w.store.StartAnalyticsRecomputers(time.Hour)
	defer stop()
	nbGet(t, w)
	first := w.srv.nodeBadgesSnap.Load()
	resp := nbGet(t, w)
	if w.srv.nodeBadgesSnap.Load() != first {
		t.Error("an unchanged build was built again")
	}
	if nbBadges(resp, strings.ToLower(pk1002(n1002AarC))) == nil {
		t.Fatalf("no badge to drop: %+v", resp.Nodes)
	}
	cfg.SetNodeBlacklist(append(append([]string(nil), cfg.NodeBlacklist...), pk1002(n1002AarC)))
	if body := w.get("/api/analytics/node-badges").Body.String(); strings.Contains(strings.ToLower(body), strings.ToLower(pk1002(n1002AarC))) {
		t.Errorf("served from before the blacklisting: %s", body)
	}
	if w.srv.nodeBadgesSnap.Load() == first {
		t.Error("the blacklisting did not build again")
	}
}

// A forced pass (RecomputeNow: a blacklist change) never steps the
// holders, however long after the last scheduled pass it comes; the next
// scheduled pass does. (Review F2's repro.)
func TestNodeBadgesBusiestForcedPassDoesNotStep(t *testing.T) {
	w := newWorld1002(t, cfg1002())
	for i := 0; i < 100; i++ {
		w.addTx(time.Duration(i+1)*time.Minute, 1, nil, n1002AarC)
	}
	aarC, aarN := pk1002(n1002AarC), pk1002(n1002AarN)
	holder := func(forced bool) string { w.passRelays(); return w.store.computeDagiAreaStatsPass(w.now, forced).holders["0751"].pk }
	if h := holder(false); h != aarC {
		t.Fatalf("pass 1 holder %q", h)
	}
	for i := 0; i < 120; i++ {
		w.addTx(time.Duration(i+1)*time.Minute, 1, nil, n1002AarN)
	}
	if h := holder(false); h != aarC { // scheduled: +20 % once
		t.Fatalf("pass 2 holder %q", h)
	}
	if h := holder(true); h != aarC { // forced, in the second half of the interval: does not count
		t.Fatalf("a forced pass handed it on: %q", h)
	}
	if h := holder(true); h != aarC {
		t.Fatalf("a second forced pass handed it on: %q", h)
	}
	if h := holder(false); h != aarN { // the next scheduled pass: twice in a row
		t.Fatalf("pass 3 holder %q", h)
	}
}

// After a restart no pass that began on part of the startup load seeds or
// steps; the first that began after it seeds from scratch, even a forced
// one (the post-load RecomputeNow). Until then there is no Busiest badge.
// (Review F1's repro.)
func TestNodeBadgesBusiestRestartPartialSeed(t *testing.T) {
	w := newWorld1002(t, cfg1002())
	w.store.startupLoadStarted.Store(true) // the startup load is running
	for i := 0; i < 60; i++ {
		w.addTx(time.Duration(i+1)*time.Minute, 1, nil, n1002AarC)
	}
	w.passRelays()
	st := w.store.computeDagiAreaStatsPass(w.now, false) // pass 1 on part of the data
	if st.holders != nil {
		t.Fatalf("a pass on part of the data seeded %+v", st.holders)
	}
	if resp := buildNodeBadges(nodeBadgeInput{areas: st}); len(resp.Nodes) != 0 {
		t.Fatalf("a badge before the first full pass: %+v", resp.Nodes)
	}
	for i := 0; i < 200; i++ { // the rest of the load
		w.addTx(time.Duration(i+1)*time.Minute, 1, nil, n1002AarN)
	}
	w.store.signalStartupLoadDone()
	w.passRelays()
	st = w.store.computeDagiAreaStatsPass(w.now, true) // the post-load RecomputeNow, 60 s later
	if h := st.holders["0751"].pk; h != pk1002(n1002AarN) {
		t.Fatalf("holder after the load %q, want Aarhus N (200 relayed)", h)
	}
	got := nbBadges(buildNodeBadges(nodeBadgeInput{areas: st}), strings.ToLower(pk1002(n1002AarN)))
	if len(got) != 1 || got[0].PassedOn != 200 || st.rows[st.table.slotOf[DagiKommune]["0751"]].busiest[0].PassedOn != 200 {
		t.Errorf("badge %+v: must say what the Areas list of the same pass says", got)
	}
}

// #1855 (review of PR 1784, N1): a pass that began during the startup load
// does not seed, also when the load ends while it runs. Mutant M4 (sample
// startupLoaded at the end of the pass, before nextKommuneHolders) seeds
// from it and fails here. The next pass seeds.
func TestNodeBadgesBusiestLoadEndsMidPass(t *testing.T) {
	w := newWorld1002(t, cfg1002())
	w.store.startupLoadStarted.Store(true)
	for i := 0; i < 60; i++ {
		w.addTx(time.Duration(i+1)*time.Minute, 1, nil, n1002AarC)
	}
	w.passRelays()
	w.store.dagiPassReadHook = w.store.signalStartupLoadDone // the load ends after the pass read the store
	st := w.store.computeDagiAreaStatsPass(w.now, false)
	w.store.dagiPassReadHook = nil
	if !w.store.startupLoaded() {
		t.Fatal("the hook did not end the load")
	}
	if st.holders != nil {
		t.Fatalf("a pass that began during the load seeded %+v", st.holders)
	}
	if h := w.store.computeDagiAreaStatsPass(w.now, true).holders["0751"].pk; h != pk1002(n1002AarC) {
		t.Fatalf("holder after the load %q, want Aarhus C", h)
	}
}

// The post-load pass can run before the first traffic walk publishes: its
// lists are empty, so it must not seed. Otherwise the forced pass the walk
// brings would keep "no holder", and Busiest would wait for the next
// scheduled pass (#1782 with #1780).
func TestNodeBadgesBusiestSeedWaitsForWalk(t *testing.T) {
	w := newWorld1002(t, cfg1002())
	for i := 0; i < 60; i++ {
		w.addTx(time.Duration(i+1)*time.Minute, 1, nil, n1002AarC)
	}
	w.store.passedOn.Store(nil)
	if st := w.store.computeDagiAreaStatsPass(w.now, true); st.holders != nil {
		t.Fatalf("a pass without the walk's counts seeded %+v", st.holders)
	}
	w.passRelays()
	if h := w.store.computeDagiAreaStatsPass(w.now, true).holders["0751"].pk; h != pk1002(n1002AarC) {
		t.Fatalf("holder after the walk %q, want Aarhus C at once", h)
	}
}

// Main hub reads only scores from a bridge pass that began after the
// startup load: none from a pass on part of the data.
func TestNodeBadgesHubWaitsForFullScores(t *testing.T) {
	w := newWorld1002(t, cfg1002())
	for i := 0; i < 60; i++ {
		w.addTx(time.Duration(i+1)*time.Minute, 1, nil, n1002AarC)
	}
	w.store.startupLoadStarted.Store(true)
	// A star around Aarhus C: it lies on every shortest route.
	c := strings.ToLower(pk1002(n1002AarC))
	var edges []*NeighborEdge
	for _, n := range []int{n1002AarN, n1002AarStale, n1002AarDead} {
		edges = append(edges, &NeighborEdge{NodeA: c, NodeB: strings.ToLower(pk1002(n)), Count: 50, LastSeen: time.Now(), Observers: map[string]bool{"o1": true, "o2": true}})
	}
	w.store.graph.Store(alSeedGraph(edges...))
	recomputeBridgeScoresSafe(w.store)
	if sc := (*w.store.bridgeScoreMap.Load())[c]; sc < nodeBadgeHubMinScore {
		t.Fatalf("Aarhus C scores %v: the star gives no hub to withhold", sc)
	}
	if w.store.bridgeScoreMap.Load() == nil || w.store.bridgeScoreFull.Load() != nil {
		t.Fatal("a bridge pass on part of the data counted as full")
	}
	w.store.signalStartupLoadDone()
	if body := w.get("/api/analytics/node-badges").Body.String(); strings.Contains(body, `"hub"`) {
		t.Errorf("a hub from partial scores: %s", body)
	}
	recomputeBridgeScoresSafe(w.store)
	if w.store.bridgeScoreFull.Load() == nil {
		t.Fatal("the bridge pass after the load is not full")
	}
	if body := w.get("/api/analytics/node-badges").Body.String(); !strings.Contains(body, `"hub"`) {
		t.Errorf("no hub from the full scores: %s", body)
	}
}

// #1855: on a database without neighbor_edges the graph is built from the
// store after the first chunk. A graph built before the startup load ended
// is marked partial, and one built after it is not.
func TestNodeBadgesStoreGraphMarkedPartial(t *testing.T) {
	w := newWorld1002(t, cfg1002())
	w.store.startupLoadStarted.Store(true)
	if g := buildStoreGraph(w.store); !g.isPartial() {
		t.Fatal("a graph built during the startup load is not marked partial")
	}
	w.store.signalStartupLoadDone()
	if g := buildStoreGraph(w.store); g.isPartial() {
		t.Fatal("a graph built after the startup load is marked partial")
	}
}

// #1863: the load can end while the graph is built. The build began on
// part of the load, so the graph is partial: startupLoaded is sampled
// before the store is read, not after.
func TestNodeBadgesStoreGraphLoadEndsMidBuild(t *testing.T) {
	w := newWorld1002(t, cfg1002())
	w.store.startupLoadStarted.Store(true)
	w.store.storeGraphReadHook = w.store.signalStartupLoadDone
	if g := buildStoreGraph(w.store); !g.isPartial() {
		t.Fatal("a graph whose build began during the startup load is not marked partial")
	}
	if !w.store.startupLoaded() {
		t.Fatal("the hook did not end the startup load")
	}
}

// #1863: main.go builds the graph of a database without neighbor_edges
// with installStoreGraph. During the startup load the installed graph is
// partial, so Main hub never rests on it; after the load it is not.
func TestNodeBadgesInstallStoreGraphPartialDuringLoad(t *testing.T) {
	w := newWorld1002(t, cfg1002())
	w.store.startupLoadStarted.Store(true)
	empty := NewNeighborGraph()
	w.store.graph.Store(empty)
	installStoreGraph(w.store)
	g := w.store.graph.Load()
	if g == empty {
		t.Fatal("installStoreGraph installed no graph")
	}
	if !g.isPartial() {
		t.Fatal("the graph main.go builds during the startup load is not marked partial")
	}
	w.store.signalStartupLoadDone()
	installStoreGraph(w.store)
	if w.store.graph.Load().isPartial() {
		t.Fatal("the graph main.go builds after the startup load is marked partial")
	}
}

// #1855: a bridge pass after the load over a graph built from part of it
// is not full: Main hub waits for a graph from all the data.
func TestNodeBadgesHubNotFromPartialGraph(t *testing.T) {
	w := newWorld1002(t, cfg1002())
	for i := 0; i < 60; i++ {
		w.addTx(time.Duration(i+1)*time.Minute, 1, nil, n1002AarC)
	}
	c := strings.ToLower(pk1002(n1002AarC))
	star := func() *NeighborGraph {
		var edges []*NeighborEdge
		for _, n := range []int{n1002AarN, n1002AarStale, n1002AarDead} {
			edges = append(edges, &NeighborEdge{NodeA: c, NodeB: strings.ToLower(pk1002(n)), Count: 50, LastSeen: time.Now(), Observers: map[string]bool{"o1": true, "o2": true}})
		}
		return alSeedGraph(edges...)
	}
	partial := star()
	partial.markPartial() // built after the first chunk, before the load ended
	w.store.graph.Store(partial)
	w.store.signalStartupLoadDone()
	recomputeBridgeScoresSafe(w.store) // the bridge pass right after the load
	if sc := (*w.store.bridgeScoreMap.Load())[c]; sc < nodeBadgeHubMinScore {
		t.Fatalf("Aarhus C scores %v: the star gives no hub to withhold", sc)
	}
	if w.store.bridgeScoreFull.Load() != nil {
		t.Fatal("scores over a graph from part of the load counted as full")
	}
	if body := w.get("/api/analytics/node-badges").Body.String(); strings.Contains(body, `"hub"`) {
		t.Errorf("a hub from a partial graph: %s", body)
	}
	w.store.graph.Store(star()) // a graph from all the data (the neighbor_edges reload)
	recomputeBridgeScoresSafe(w.store)
	if w.store.bridgeScoreFull.Load() == nil {
		t.Fatal("scores over a full graph after the load are not full")
	}
	if body := w.get("/api/analytics/node-badges").Body.String(); !strings.Contains(body, `"hub"`) {
		t.Errorf("no hub from a full graph: %s", body)
	}
}

// Busiest is hidden by the current name, as the hub: a holder renamed into
// a hidden prefix drops at once, before the next area pass.
func TestNodeBadgesBusiestCurrentName(t *testing.T) {
	st := nbStats(t)
	a := nbKey('a')
	nbSetKommune(t, st, "0751", 3, rep(a, 80))
	st.holders = stepKommuneHolders(nil, st)
	cfg := &Config{HiddenNamePrefixes: []string{"zzHidden"}}
	in := nodeBadgeInput{areas: st, hidden: func(pk, name string) bool { return nodeListHidden(cfg, pk, name) }}
	if nbBadges(buildNodeBadges(in), a) == nil {
		t.Fatal("no badge to drop")
	}
	in.nodes = map[string]*nodeInfo{a: {Name: "zzHidden now", Role: "repeater"}}
	if got := nbBadges(buildNodeBadges(in), a); got != nil {
		t.Errorf("a holder renamed into a hidden prefix keeps %+v", got)
	}
}

// The links badge says the traffic walk's window.
func TestNodeBadgesLinksHours(t *testing.T) {
	links := nbLinks(t, []AreaLinkPair{nbPair(t, DagiRegion, nbRegionMidt, nbRegionHovd, 100, nbKey('a'), 0.5, false)}, nil)
	links.traffic.hours = 168
	if got := nbBadges(buildNodeBadges(nodeBadgeInput{links: links}), nbKey('a')); len(got) != 1 || got[0].Hours != 168 {
		t.Errorf("badge %+v, want hours 168", got)
	}
}

// A hidden-key change while no graph is built yet: only the cache key's
// generations notice it (review F10, mutant M7).
func TestNodeBadgesEndpointFollowsHiddenKeysWithoutGraph(t *testing.T) {
	w := newWorld1002(t, cfg1002())
	for i := 0; i < 60; i++ {
		w.addTx(time.Duration(i+1)*time.Minute, 1, nil, n1002AarC)
	}
	stop := w.store.StartAnalyticsRecomputers(time.Hour)
	defer stop()
	aarC := strings.ToLower(pk1002(n1002AarC))
	if nbBadges(nbGet(t, w), aarC) == nil {
		t.Fatal("no badge to hide")
	}
	gen, areas := currentVisibilityGen(w.srv.cfg), w.store.GetDagiAreaStats()
	st := w.store
	st.hiddenBuildMu.Lock()
	next := hiddenIdentitySnapshot{vis: gen, pk: map[string]struct{}{aarC: {}}, builtAt: time.Now()}
	if prev := st.hiddenSnap.Load(); prev != nil {
		next.maxTxID, next.coverGen = prev.maxTxID, prev.coverGen
	}
	st.publishHiddenLocked(&next, true)
	st.hiddenBuildMu.Unlock()
	if w.srv.areaLinksSnap.Load() != nil || w.store.GetDagiAreaStats() != areas {
		t.Fatal("the test moved more than the hidden keys")
	}
	if body := w.get("/api/analytics/node-badges").Body.String(); strings.Contains(body, aarC) {
		t.Errorf("a key the hidden snapshot added is still served: %s", body)
	}
}

// The depends link falls back to the repeater's kommune when no list names
// it, also for a key stored in upper case (the cut graph's keys are lower
// case, the DAGI snapshot's the stored ones).
func TestNodeBadgesDependsFallbackUpperCaseKey(t *testing.T) {
	leaves := []string{"nyborg", "svendborg", "assens", "korsoer"}
	nodes := acNodes(append([]string{"odense"}, leaves...)...)
	nodes[0].PublicKey = strings.ToUpper(nodes[0].PublicKey)
	var edges []*NeighborEdge
	for _, l := range leaves {
		edges = append(edges, alEdge("odense", l, 10))
	}
	snap := buildAreaLinks(alInput(t, nodes, edges), defaultAreaLinkOpts())
	for _, l := range areaLinkLayers {
		snap.layers[l].cuts.Areas = nil // no list names it
	}
	got := nbBadges(buildNodeBadges(nodeBadgeInput{links: snap}), alPK("odense"))
	if len(got) != 1 || got[0].Area.Layer != "kommune" || got[0].Area.Code != "0461" {
		t.Errorf("badge %+v, want depends linked to Odense kommune", got)
	}
}

// --- cost ----------------------------------------------------------------------

func nbBenchInput(tb testing.TB) nodeBadgeInput {
	in := acSynthetic(tb, 16840, 16840) // a tree: nearly every repeater is a cut
	snap := buildAreaLinks(in, defaultAreaLinkOpts())
	return nodeBadgeInput{links: snap}
}

func BenchmarkNodeBadgesBuild(b *testing.B) {
	in := nbBenchInput(b)
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		buildNodeBadges(in)
	}
}

func TestNodeBadgesBuildBudget(t *testing.T) {
	in := nbBenchInput(t)
	best := time.Hour
	var n int
	for i := 0; i < 5; i++ {
		start := time.Now()
		n = len(buildNodeBadges(in).Nodes)
		if d := time.Since(start); d < best {
			best = d
		}
	}
	t.Logf("node badges build at 10x (16,840 repeaters, a tree): %v, %d repeaters with a badge", best, n)
	budget := 100 * time.Millisecond
	if raceBuild {
		budget = time.Second
	}
	if best > budget {
		t.Errorf("build took %v, budget %v", best, budget)
	}
}

// A request on an unchanged build is a pointer check and the bytes.
func BenchmarkNodeBadgesLookup(b *testing.B) {
	c := &nodeBadgesCache{json: []byte("{}")}
	key := *c
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		if !c.same(&key) {
			b.Fatal("miss")
		}
	}
}

// The work #1780 adds to each DAGI area pass (a hot analytics path): one
// step over every kommune's busiest list.
func BenchmarkStepKommuneHolders(b *testing.B) {
	st := nbStats(b)
	for i, si := range st.table.byLayer[DagiKommune] {
		row := &st.rows[si]
		for k := 0; k < dagiAreaTopRepeaters; k++ {
			row.busiest = append(row.busiest, DagiAreaRepeater{PublicKey: nbKey(byte('a' + k)), PassedOn: 500 - k*10 - i%7})
		}
	}
	prev := stepKommuneHolders(nil, st)
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		prev = stepKommuneHolders(prev, st)
	}
}

// The recomputer tells the compute which kind of pass it is: Start and the
// ticks are scheduled, RecomputeNow (the post-load pass, a blacklist
// change) is forced.
func TestNodeBadgesRecomputerPassKind(t *testing.T) {
	var mu sync.Mutex
	var kinds []bool
	rc := newAnalyticsRecomputer("kinds", time.Hour, func() interface{} { return 1 })
	rc.computePass = func(forced bool) interface{} {
		mu.Lock()
		kinds = append(kinds, forced)
		mu.Unlock()
		return 1
	}
	rc.Start()
	defer rc.Stop()
	rc.RecomputeNow()
	mu.Lock()
	defer mu.Unlock()
	if len(kinds) != 2 || kinds[0] || !kinds[1] {
		t.Errorf("pass kinds %v, want [false true] (Start scheduled, RecomputeNow forced)", kinds)
	}
}

// #1780: the bridge loop runs a pass as soon as the startup load is done,
// long before its next tick, so the hub is not kept waiting.
func TestBridgeRecomputerRunsWhenLoaded(t *testing.T) {
	bridgeRecompStartedMu.Lock()
	was := bridgeRecompStarted
	bridgeRecompStarted = false
	bridgeRecompStartedMu.Unlock()
	defer func() {
		bridgeRecompStartedMu.Lock()
		bridgeRecompStarted = was
		bridgeRecompStartedMu.Unlock()
	}()
	w := newWorld1002(t, cfg1002())
	w.store.startupLoadStarted.Store(true)
	w.store.graph.Store(alSeedGraph(&NeighborEdge{NodeA: strings.ToLower(pk1002(n1002AarC)), NodeB: strings.ToLower(pk1002(n1002AarN)), Count: 50, LastSeen: time.Now(), Observers: map[string]bool{"o1": true, "o2": true}}))
	stop := w.store.StartBridgeScoreRecomputer(time.Hour)
	defer stop()
	if w.store.bridgeScoreFull.Load() != nil {
		t.Fatal("the prewarm during the load counted as full")
	}
	w.store.signalStartupLoadDone()
	for end := time.Now().Add(5 * time.Second); w.store.bridgeScoreFull.Load() == nil; time.Sleep(5 * time.Millisecond) {
		if time.Now().After(end) {
			t.Fatal("no bridge pass after the load, before the next tick")
		}
	}
}
