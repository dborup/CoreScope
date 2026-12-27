package main

import (
	"fmt"
	"strings"
	"testing"
	"time"
)

// #1811: in the resolver of recent traffic an archived node that cannot
// have relayed it gives way to the node that shares its prefix. The
// propagation index keeps every veto.

func TestYieldingPrefix1811(t *testing.T) {
	now := time.Now().UTC().Truncate(time.Second)
	day := 24 * time.Hour
	seen := func(d time.Duration) string { return now.Add(-d).Format(time.RFC3339) }
	for _, tc := range []struct {
		name, key, role, seen string
		oldest                time.Duration // the oldest packet in memory
		hidden                bool
		named                 bool // c3d4 is the active repeater in recent traffic
	}{
		{"oldRepeater", propKey("c3d4ff"), "repeater", seen(180 * day), time.Hour, false, true},
		{"pastPlacedRelay", propKey("c3d4ff"), "repeater", seen(40 * day), time.Hour, false, true},
		{"oldRoom", propKey("c3d4ff"), "room", seen(180 * day), time.Hour, false, true},
		{"recentRepeater", propKey("c3d4ff"), "repeater", seen(8 * day), time.Hour, false, false},
		{"recentCompanion", propKey("c3d4ff"), "companion", seen(8 * day), time.Hour, false, true},
		{"unknownRole", propKey("c3d4ff"), "", seen(8 * day), time.Hour, false, false},
		{"unknownTime", propKey("c3d4ff"), "repeater", "", time.Hour, false, false},
		{"future", propKey("c3d4ff"), "repeater", seen(-day), time.Hour, false, false},
		// Packets from when the archived repeater was still heard.
		{"olderPackets", propKey("c3d4ff"), "repeater", seen(40 * day), 60 * day, false, false},
		// Silent for less than the longest advert interval before them.
		{"justBeforeOldest", propKey("c3d4ff"), "repeater", seen(65 * day), 60 * day, false, false},
		{"wellBeforeOldest", propKey("c3d4ff"), "repeater", seen(70 * day), 60 * day, false, true},
		{"hidden", propKey("c3d4ff"), "repeater", seen(180 * day), time.Hour, true, false},
		{"hiddenCompanion", propKey("c3d4ff"), "companion", seen(180 * day), time.Hour, true, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			db := propInactiveDB(t)
			tlInsert(t, db, "inactive_nodes", tc.key, "Archived", tc.role, 57.0, 10.0, "", tc.seen, 0)
			propHistTx(t, db, 1, 1, RouteFlood, now.Add(-tc.oldest), `["A1B2","C3D4"]`)
			s := propHistStore(db, 24*90, 90, now)
			if tc.hidden {
				s.config.NodeBlacklist = []string{tc.key}
			}
			if err := s.Load(); err != nil {
				t.Fatal(err)
			}
			if len(s.packets) != 1 {
				t.Fatalf("%d packets in memory", len(s.packets))
			}
			r := s.relayResolver()
			if r == nil {
				t.Fatal("no resolver")
			}
			idx := r.resolveRelay("C3D4")
			if (idx >= 0) != tc.named {
				t.Fatalf("resolveRelay = %d, want named %v", idx, tc.named)
			}
			if tc.named && r.pks[idx] != propKey("c3d4") {
				t.Fatalf("named %s", r.pks[idx])
			}
			// The index itself is unchanged: every one of them vetoes.
			nodes, pm := s.getCachedNodesAndPM()
			s.prop.mu.Lock()
			strict := s.propResolverFor(pm.propNodes(nodes))
			s.prop.mu.Unlock()
			if got := strict.resolveRelay("C3D4"); got != -1 {
				t.Fatalf("index resolver = %d, want -1", got)
			}
		})
	}
}

// Yielding keys: against each other as usual, and alone they still name.
func TestYieldingResolver1811(t *testing.T) {
	node := func(p, role string) nodeInfo { return nodeInfo{PublicKey: propKey(p), Role: role} }
	nodes := []nodeInfo{
		node("aa01", "repeater"), node("aa0111", "repeater"), // both active
		node("bb01", "repeater"), node("bb0111", "repeater"), // active, yields
		node("cc01", "repeater"), node("cc0111", "repeater"), // both yield
		node("dd01", "repeater"), // yields, alone
		node("ee01", "repeater"), // yields to an observer that is no node
	}
	yield := map[string]struct{}{}
	for _, p := range []string{"bb0111", "cc01", "cc0111", "dd01", "ee01", "ff01"} {
		yield[propKey(p)] = struct{}{}
	}
	extra := map[string]struct{}{propKey("ff01"): {}}
	r := newPropResolverYielding(nodes, []string{propKey("ee0111")}, extra, yield)
	for hop, want := range map[string]int32{
		"AA01": -1, "AA0111": 1,
		"BB01": 2, "BB0111": 3, "BB0100": 2,
		"CC01": -1, "CC0111": 5,
		"DD01": 6,
		"EE01": -1, "EE0100": 7,
		"FF01": -1,
	} {
		if got := r.resolveRelay(hop); got != want {
			t.Errorf("%s = %d, want %d", hop, got, want)
		}
	}
	strict := newPropResolver(nodes, nil, extra)
	if got := strict.resolveRelay("BB01"); got != -1 {
		t.Errorf("without yield BB01 = %d, want -1", got)
	}
}

// A node that came back is in the node list and still in the archive; the
// archive's snapshot can be the older of the two. It is an active node, so
// the prefix it shares with another active one stays ambiguous.
func TestReactivatedNodeStillBlocks1811(t *testing.T) {
	now := time.Now().UTC().Truncate(time.Second)
	back := nodeInfo{PublicKey: propKey("c3d4aa"), Role: "repeater", HasGPS: true, Lat: 57, Lon: 10, LastSeen: now}
	other := nodeInfo{PublicKey: propKey("c3d4bb"), Role: "repeater", HasGPS: true, Lat: 57, Lon: 10, LastSeen: now}
	for _, days := range []int{45, 180, -45, -180} { // still placed, and key only; negative: the active key in upper case
		archived, active := back, []nodeInfo{back, other}
		if days < 0 {
			days = -days
			active[0].PublicKey = strings.ToUpper(back.PublicKey)
		}
		archived.PublicKey, archived.LastSeen = strings.ToUpper(back.PublicKey), now.AddDate(0, 0, -days)
		snap := &propInactiveSnapshot{nodes: []nodeInfo{archived}, activeKeys: map[string]struct{}{}}
		extra := map[string]struct{}{}
		nodes, yield, _ := snap.merge(active, extra, now, propYieldCutoff(now, now))
		r := newPropResolverYielding(nodes, nil, extra, yield)
		if got := r.resolveRelay("C3D4"); got != -1 {
			t.Errorf("%d days: C3D4 = %d, want -1", days, got)
		}
		if got := r.resolveRelay("C3D4AA"); got != 0 {
			t.Errorf("%d days: C3D4AA = %d, want the active row", days, got)
		}
	}
}

// A node hidden by name reaches the resolver through the hidden snapshot,
// not the blacklist: it blocks its prefix whatever its age.
func TestHiddenNameStillBlocks1811(t *testing.T) {
	now := time.Now().UTC().Truncate(time.Second)
	db := propInactiveDB(t)
	tlInsert(t, db, "inactive_nodes", propKey("c3d4ff"), "Archived", "repeater", 57.0, 10.0, "", now.Add(-180*24*time.Hour).Format(time.RFC3339), 0)
	propHistTx(t, db, 1, 1, RouteFlood, now.Add(-time.Hour), `["A1B2","C3D4"]`)
	s := propHistStore(db, 48, 30, now)
	if err := s.Load(); err != nil {
		t.Fatal(err)
	}
	if got := s.relayResolver().resolveRelay("C3D4"); got < 0 {
		t.Fatalf("visible: %d, want named", got)
	}
	s.hiddenSnap.Store(&hiddenIdentitySnapshot{epoch: 99, pk: map[string]struct{}{propKey("c3d4ff"): {}}})
	if got := s.relayResolver().resolveRelay("C3D4"); got != -1 {
		t.Fatalf("hidden: %d, want -1", got)
	}
}

func TestPropYieldCutoff1811(t *testing.T) {
	now := time.Date(2026, 12, 26, 13, 5, 0, 0, time.UTC)
	month := time.Date(2026, 11, 26, 0, 0, 0, 0, time.UTC)
	for _, tc := range []struct{ oldest, want time.Time }{
		{time.Time{}, month},
		{now.Add(-7 * 24 * time.Hour), month},
		{time.Date(2026, 10, 3, 8, 0, 0, 0, time.UTC), time.Date(2026, 9, 26, 0, 0, 0, 0, time.UTC)},
		{now.Add(-24 * 24 * time.Hour), time.Date(2026, 11, 25, 0, 0, 0, 0, time.UTC)}, // less than 30 days, the gap reaches past them
	} {
		if got := propYieldCutoff(now, tc.oldest); !got.Equal(tc.want) {
			t.Errorf("oldest %v: %v, want %v", tc.oldest, got, tc.want)
		}
	}
}

// The two resolvers are cached side by side: asking for one never rebuilds
// the other, and only the index's own bumps its generation.
func TestYieldingResolverCache1811(t *testing.T) {
	now := time.Now().UTC().Truncate(time.Second)
	db := propInactiveDB(t)
	tlInsert(t, db, "inactive_nodes", propKey("c3d4ff"), "Archived", "repeater", 57.0, 10.0, "", now.Add(-180*24*time.Hour).Format(time.RFC3339), 0)
	propHistTx(t, db, 1, 1, RouteFlood, now.Add(-time.Hour), `["A1B2","C3D4"]`)
	s := propHistStore(db, 48, 30, now)
	if err := s.Load(); err != nil {
		t.Fatal(err)
	}
	index := func() *propResolver {
		nodes, pm := s.getCachedNodesAndPM()
		s.prop.mu.Lock()
		defer s.prop.mu.Unlock()
		return s.propResolverFor(pm.propNodes(nodes))
	}
	a := index()
	gen := s.prop.gen
	b := s.relayResolver()
	if a == b {
		t.Fatal("one resolver for both")
	}
	if index() != a || s.relayResolver() != b || s.prop.gen != gen {
		t.Fatal("rebuilt, or the index's generation moved")
	}
	s.propClock = func() time.Time { return now.Add(24 * time.Hour) }
	if s.relayResolver() == b {
		t.Fatal("the cutoff's day changed: want a new resolver")
	}
}

// The report: two active repeaters, one shares its prefix with a repeater
// silent for six months. It must be counted, and rank first.
func TestBusiestSharesPrefixWithSilentNode1811(t *testing.T) {
	now := time.Now().UTC().Truncate(time.Second)
	db := propInactiveDB(t)
	tlInsert(t, db, "inactive_nodes", propKey("c3d4ff"), "Silent", "repeater", 57.0, 10.0, "", now.Add(-180*24*time.Hour).Format(time.RFC3339), 0)
	for i := 1; i <= 5; i++ {
		path := `["C3D4","A1B2"]` // c3d4 passed on by a1b2
		if i > 3 {
			path = `["A1B2","C3D4"]`
		}
		propHistTx(t, db, i, i, RouteFlood, now.Add(-time.Duration(i)*time.Minute), path)
	}
	s := propHistStore(db, 48, 30, now)
	if err := s.Load(); err != nil {
		t.Fatal(err)
	}
	from := now.Add(-24 * time.Hour)
	txs, recent, relays := s.copyAreaTrafficTxs(from)
	snap := buildAreaTraffic(areaTrafficInput{txs: txs, recent: recent, relays: relays, passedFrom: from, r: s.relayResolver(), dagi: &dagiMembershipSnapshot{idx: &dagiIndex{}}, builtAt: now})
	got := fmt.Sprint(snap.passedOn.byPK[propKey("c3d4")].PassedOn, snap.passedOn.byPK[propKey("a1b2")].PassedOn)
	if got != "3 2" {
		t.Fatalf("passed on c3d4, a1b2 = %s, want 3 2", got)
	}
}

func BenchmarkYieldingResolver1811(b *testing.B) {
	now := time.Now()
	nodes := make([]nodeInfo, 12000)
	for i := range nodes {
		nodes[i] = nodeInfo{PublicKey: fmt.Sprintf("%08x%056x", uint32(i)*2654435761, i), Role: "repeater", HasGPS: true, Lat: 56, Lon: 10, LastSeen: now.Add(-45 * 24 * time.Hour)}
	}
	snap := &propInactiveSnapshot{nodes: nodes[2000:], activeKeys: map[string]struct{}{}}
	for _, c := range []struct {
		name   string
		cutoff time.Time
	}{{"index", time.Time{}}, {"recent", propYieldCutoff(now, time.Time{})}} {
		b.Run(c.name, func(b *testing.B) {
			b.ReportAllocs()
			for i := 0; i < b.N; i++ {
				extra := map[string]struct{}{}
				combined, yield, _ := snap.merge(nodes[:2000], extra, now, c.cutoff)
				newPropResolverYielding(combined, nil, extra, yield)
			}
		})
	}
}
