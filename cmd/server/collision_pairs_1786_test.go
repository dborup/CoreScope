package main

import (
	"encoding/json"
	"strconv"
	"strings"
	"testing"
	"time"
)

// #1786: the Collision Risk list ranked and labelled each prefix group by
// the largest distance in it, so one far member made a close, mutually
// audible pair Distant and pushed it to the bottom. These tests pin the
// pair data (closest pair, first-hop neighbours in common, neighbours of
// each other), the label (Distant only when every pair with a known
// distance is far apart), the order, the cap and the hidden filter.

// pk1786 is a 64-hex key whose first byte is prefix.
func pk1786(prefix, tag string) string {
	return (prefix + tag + strings.Repeat("0", 64))[:64]
}

func nbrs1786(keys ...string) []collisionNbr {
	out := make([]collisionNbr, 0, len(keys))
	for _, k := range keys {
		out = append(out, collisionNbr{pk: k})
	}
	sortCollisionNbrs(out)
	return out
}

func intStr1786(v *int) string {
	if v == nil {
		return "null"
	}
	return strconv.Itoa(*v)
}

// --- the pair function on its own ---

func TestRankCollisionPairsOrderAndUnknowns1786(t *testing.T) {
	a, b, c, d := pk1786("49", "a"), pk1786("49", "b"), pk1786("49", "c"), pk1786("49", "d")
	n1, n2, n3 := pk1786("01", "1"), pk1786("02", "2"), pk1786("03", "3")
	nodes := []collisionNode{
		{PublicKey: a, Lat: 55.00, Lon: 12.00},
		{PublicKey: b, Lat: 55.09, Lon: 12.00}, // 10 km from a
		{PublicKey: c, Lat: 55.04, Lon: 12.00}, // 4.4 km from a, 5.6 km from b
		{PublicKey: d},                         // no position, no neighbour data
	}
	nb := [][]collisionNbr{
		nbrs1786(n1, n2, n3, c),
		nbrs1786(n1, n2, n3),
		nbrs1786(n1, n2, n3, a),
		nil,
	}
	got := rankCollisionPairs(nodes, nb, 0)
	if got.Count != 6 || len(got.Ranked) != 6 {
		t.Fatalf("count %d, ranked %d; want 6 and 6", got.Count, len(got.Ranked))
	}
	// a-c and b-c share n1..n3 (and a-c are neighbours); a-b share n1..n3 too.
	// Three pairs share 3; then by the closest: a-c 4.4 km, b-c 5.6 km, a-b 10 km.
	key := func(p collisionPair) string { return p.A[:3] + "-" + p.B[:3] }
	var order []string
	for _, p := range got.Ranked {
		order = append(order, key(p))
	}
	want := []string{"49a-49c", "49b-49c", "49a-49b", "49a-49d", "49b-49d", "49c-49d"}
	if strings.Join(order, ",") != strings.Join(want, ",") {
		t.Fatalf("order %v, want %v", order, want)
	}
	ac := got.Ranked[0]
	if ac.CommonNeighbors == nil || *ac.CommonNeighbors != 3 || ac.AreNeighbors == nil || !*ac.AreNeighbors {
		t.Errorf("a-c: common %v neighbours %v; want 3 and true", ac.CommonNeighbors, ac.AreNeighbors)
	}
	ab := got.Ranked[2]
	if ab.AreNeighbors == nil || *ab.AreNeighbors {
		t.Errorf("a-b: are_neighbors %v, want false (both have data)", ab.AreNeighbors)
	}
	// A pair with d: no position and no neighbour data, so unknown, never 0.
	for _, p := range got.Ranked[3:] {
		if p.DistKm != nil || p.CommonNeighbors != nil || p.AreNeighbors != nil {
			t.Errorf("%s: dist %v common %v neighbours %v; want all unknown (null)", key(p), p.DistKm, p.CommonNeighbors, p.AreNeighbors)
		}
	}
	if got.Closest == nil || key(*got.Closest) != "49a-49c" {
		t.Fatalf("closest %+v, want a-c", got.Closest)
	}
	if got.MaxCommon == nil || *got.MaxCommon != 3 {
		t.Errorf("max common %s, want 3", intStr1786(got.MaxCommon))
	}
	if got.WithCoords != 3 {
		t.Errorf("with coords %d, want 3", got.WithCoords)
	}
	// Ties are broken by the keys, so the order is the same every run.
	for i := 0; i < 20; i++ {
		again := rankCollisionPairs(nodes, nb, 0)
		for j := range again.Ranked {
			if key(again.Ranked[j]) != order[j] {
				t.Fatalf("run %d: order changed at %d", i, j)
			}
		}
	}
}

func TestRankCollisionPairsCap1786(t *testing.T) {
	var nodes []collisionNode
	var nb [][]collisionNbr
	shared := pk1786("ff", "1")
	for i := 0; i < 8; i++ {
		nodes = append(nodes, collisionNode{PublicKey: pk1786("2b", string(rune('a'+i))), Lat: 55 + float64(i)*0.01, Lon: 12})
		nb = append(nb, nbrs1786(shared))
	}
	all := rankCollisionPairs(nodes, nb, 0)
	capped := rankCollisionPairs(nodes, nb, collisionPairCap)
	if all.Count != 28 || capped.Count != 28 {
		t.Fatalf("count %d / %d, want 28 (8 members)", all.Count, capped.Count)
	}
	if len(capped.Ranked) != collisionPairCap {
		t.Fatalf("capped list holds %d pairs, want %d", len(capped.Ranked), collisionPairCap)
	}
	for i := range capped.Ranked {
		if capped.Ranked[i].A != all.Ranked[i].A || capped.Ranked[i].B != all.Ranked[i].B {
			t.Fatalf("capped pair %d differs from the full ranking", i)
		}
	}
	// The cap leaves pairs out, never the summary: closest and max common
	// cover every pair.
	if capped.Closest == nil || all.Closest == nil || capped.Closest.A != all.Closest.A || capped.Closest.B != all.Closest.B ||
		*capped.MaxCommon != *all.MaxCommon || capped.MaxDistKm != all.MaxDistKm {
		t.Errorf("capped summary differs: %+v vs %+v", capped, all)
	}
}

func TestCollisionNeighbourSetsUnambiguousOnly1786(t *testing.T) {
	a, b, c := pk1786("49", "a"), pk1786("49", "b"), pk1786("01", "c")
	d, e := pk1786("02", "d"), pk1786("03", "e")
	now := time.Now()
	g := NewNeighborGraph()
	for i := 0; i < 12; i++ {
		g.upsertEdge(a, c, "01", "obs", nil, now)
		g.upsertEdge(a, d, "02", "obs", nil, now) // made ambiguous below, both ends set
		g.upsertEdge(a, e, "03", "obs", nil, now) // marked Resolved below (a guess)
	}
	g.MarkAmbiguous(a, d, true)
	g.mu.Lock()
	g.edges[makeEdgeKey(a, e)].Resolved = true
	g.mu.Unlock()
	for i := 0; i < 3; i++ { // too few sightings for the neighbour graph's default
		g.upsertEdge(b, c, "01", "obs", nil, now)
	}
	g.mu.Lock()
	g.upsertPrefixEdgeLocked(b, "49", []string{a, b}, "obs", nil, now) // ambiguous
	for i := 0; i < 11; i++ {
		g.upsertPrefixEdgeLocked(b, "49", []string{a, b}, "obs", nil, now)
	}
	g.mu.Unlock()
	sets := collisionNeighbourSets(g, map[string]string{c: "C"}, now)
	if got := sets[a]; len(got) != 1 || got[0].pk != c || got[0].name != "C" {
		t.Errorf("a: %+v, want [c named C] (no ambiguous, no resolved edge)", got)
	}
	if sets[d] != nil || sets[e] != nil {
		t.Errorf("d: %+v, e: %+v; want no data (their only edges are ambiguous and resolved)", sets[d], sets[e])
	}
	if got := sets[b]; got != nil {
		t.Errorf("b: %+v, want no data (only a weak and an ambiguous edge)", got)
	}
	if collisionNeighbourSets(nil, nil, now) != nil {
		t.Error("no graph must give no data")
	}
}

// --- through computeHashCollisions and the hidden filter ---

type store1786 struct {
	store                           *PacketStore
	a, b, c, d, e, f, g, h, i, j, k string
	common                          []string
}

// newStore1786 builds the issue's example and its neighbours:
//
//	49: a and b 1 km apart, neighbours of each other and of the 8 common
//	    nodes; c in Potsdam, ~365 km away, no edges.
//	7A: d and e 11 km apart, no edges (Local, nothing in common).
//	C3: f, g, h in Copenhagen, Berlin and Stockholm (all far apart).
//	E5: i and j without a position (one at 0,0), both neighbours of two
//	    common nodes; k without a position or edges.
func newStore1786(t *testing.T) *store1786 {
	t.Helper()
	db := setupTestDB(t)
	now := time.Now()
	nowStr := now.Format("2006-01-02 15:04:05")
	s := &store1786{
		a: pk1786("49", "11"), b: pk1786("49", "32"), c: pk1786("49", "99"),
		d: pk1786("7a", "1"), e: pk1786("7a", "2"),
		f: pk1786("c3", "1"), g: pk1786("c3", "2"), h: pk1786("c3", "3"),
		i: pk1786("e5", "1"), j: pk1786("e5", "2"), k: pk1786("e5", "3"),
	}
	type rep struct {
		pk, name string
		lat, lon float64
	}
	reps := []rep{
		{s.a, "Alpha", 55.6761, 12.5683}, {s.b, "Bravo", 55.6851, 12.5683}, {s.c, "Charlie", 52.3906, 13.0645},
		{s.d, "Delta", 55.0, 10.0}, {s.e, "Echo", 55.1, 10.0},
		{s.f, "Fox", 55.6761, 12.5683}, {s.g, "Golf", 52.5200, 13.4050}, {s.h, "Hotel", 59.3293, 18.0686},
		{s.i, "India", 0, 0}, {s.j, "Juliet", 0, 0}, {s.k, "Kilo", 0, 0},
	}
	info := make(map[string]*hashSizeNodeInfo)
	for _, r := range reps {
		if _, err := db.conn.Exec(`INSERT INTO nodes (public_key, name, role, lat, lon, last_seen) VALUES (?, ?, 'repeater', ?, ?, ?)`,
			r.pk, r.name, r.lat, r.lon, nowStr); err != nil {
			t.Fatal(err)
		}
		info[r.pk] = &hashSizeNodeInfo{HashSize: 1, AllSizes: map[int]bool{1: true}}
	}
	for n := 1; n <= 8; n++ {
		pk := pk1786("0"+string(rune('0'+n)), "c0ffee")
		name := "Common " + string(rune('0'+n))
		if n == 1 {
			name = "🚫 Common 1" // hidden by name
		}
		if _, err := db.conn.Exec(`INSERT INTO nodes (public_key, name, role, last_seen) VALUES (?, ?, 'companion', ?)`, pk, name, nowStr); err != nil {
			t.Fatal(err)
		}
		s.common = append(s.common, pk)
	}
	g := NewNeighborGraph()
	edge := func(x, y string) {
		for c := 0; c < 12; c++ {
			g.upsertEdge(x, y, y[:2], "obs", nil, now)
		}
	}
	edge(s.a, s.b)
	for _, n := range s.common {
		edge(s.a, n)
		edge(s.b, n)
	}
	for _, n := range s.common[:2] {
		edge(s.i, n)
		edge(s.j, n)
	}
	st := NewPacketStore(db, nil)
	st.Load()
	st.graph.Store(g)
	st.hashSizeInfoMu.Lock()
	st.hashSizeInfoCache = info
	st.hashSizeInfoAt = time.Now().Add(time.Hour)
	st.hashSizeInfoMu.Unlock()
	s.store = st
	return s
}

func oneByte1786(t *testing.T, data jsonObject) []collisionEntry {
	t.Helper()
	sd := data["by_size"].(jsonObject)["1"].(jsonObject)
	return sd["collisions"].([]collisionEntry)
}

func entry1786(t *testing.T, list []collisionEntry, prefix string) collisionEntry {
	t.Helper()
	for _, c := range list {
		if c.Prefix == prefix {
			return c
		}
	}
	t.Fatalf("no %s group in %d rows", prefix, len(list))
	return collisionEntry{}
}

func TestHashCollisionsFarMemberCloseCommonPair1786(t *testing.T) {
	s := newStore1786(t)
	list := oneByte1786(t, s.store.hashCollisionsOnly("", ""))
	c := entry1786(t, list, "49")
	if c.Classification != "local" {
		t.Errorf("49: %s, want local (a and b are 1 km apart; only c is far)", c.Classification)
	}
	if c.MaxDistKm < 300 {
		t.Errorf("49: max_dist_km %.1f, want the largest distance (~365) kept", c.MaxDistKm)
	}
	if c.MinDistKm == nil || *c.MinDistKm < 0.9 || *c.MinDistKm > 1.1 {
		t.Fatalf("49: min_dist_km %v, want ~1.0", c.MinDistKm)
	}
	if len(c.ClosestPair) != 2 || c.ClosestPair[0] != s.a || c.ClosestPair[1] != s.b {
		t.Errorf("49: closest_pair %v, want [a b]", c.ClosestPair)
	}
	if c.MaxCommonNeighbors == nil || *c.MaxCommonNeighbors != 8 {
		t.Errorf("49: max_common_neighbors %s, want 8", intStr1786(c.MaxCommonNeighbors))
	}
	if c.PairCount != 3 || len(c.Pairs) != 3 {
		t.Fatalf("49: pair_count %d, %d pairs; want 3 and 3", c.PairCount, len(c.Pairs))
	}
	top := c.Pairs[0]
	if top.A != s.a || top.B != s.b || top.CommonNeighbors == nil || *top.CommonNeighbors != 8 || top.AreNeighbors == nil || !*top.AreNeighbors {
		t.Errorf("49: top pair %+v, want a-b, 8 in common, neighbours", top)
	}
	for _, p := range c.Pairs[1:] { // the pairs with c: c has no edges
		if p.CommonNeighbors != nil || p.AreNeighbors != nil {
			t.Errorf("49: pair %s-%s with no neighbour data says %v / %v, want null", p.A[:4], p.B[:4], p.CommonNeighbors, p.AreNeighbors)
		}
		if p.DistKm == nil || *p.DistKm < 300 {
			t.Errorf("49: pair with c has distance %v, want ~365", p.DistKm)
		}
	}
	// Acceptance: the 49 group is the first row.
	if list[0].Prefix != "49" {
		t.Errorf("first row %s, want 49", list[0].Prefix)
	}
}

func TestHashCollisionsAllFarStaysDistant1786(t *testing.T) {
	s := newStore1786(t)
	c := entry1786(t, oneByte1786(t, s.store.hashCollisionsOnly("", "")), "C3")
	if c.Classification != "distant" {
		t.Errorf("C3: %s, want distant (every pair > 200 km)", c.Classification)
	}
	if c.MinDistKm == nil || *c.MinDistKm < 200 {
		t.Errorf("C3: min_dist_km %v, want > 200", c.MinDistKm)
	}
	if c.MaxCommonNeighbors != nil {
		t.Errorf("C3: max_common_neighbors %v, want null (no neighbour data)", *c.MaxCommonNeighbors)
	}
}

func TestHashCollisionsNoPositions1786(t *testing.T) {
	s := newStore1786(t)
	c := entry1786(t, oneByte1786(t, s.store.hashCollisionsOnly("", "")), "E5")
	if c.Classification != "incomplete" {
		t.Errorf("E5: %s, want incomplete (no member has a position; 0,0 is none)", c.Classification)
	}
	if c.MinDistKm != nil || c.ClosestPair != nil || c.WithCoords != 0 || c.MaxDistKm != 0 {
		t.Errorf("E5: min %v closest %v with_coords %d max %v; want no distance", c.MinDistKm, c.ClosestPair, c.WithCoords, c.MaxDistKm)
	}
	if c.MaxCommonNeighbors == nil || *c.MaxCommonNeighbors != 2 {
		t.Errorf("E5: max_common_neighbors %s, want 2", intStr1786(c.MaxCommonNeighbors))
	}
	for _, p := range c.Pairs {
		if p.DistKm != nil {
			t.Errorf("E5: pair %s-%s has a distance %v, want null", p.A[:4], p.B[:4], *p.DistKm)
		}
	}
}

func TestHashCollisionsGroupOrder1786(t *testing.T) {
	s := newStore1786(t)
	var got []string
	for _, c := range oneByte1786(t, s.store.hashCollisionsOnly("", "")) {
		got = append(got, c.Prefix)
	}
	// Most common neighbours first (49: 8, E5: 2), then by the closest pair
	// (7A 11 km, C3 ~355 km).
	if want := "49,E5,7A,C3"; strings.Join(got, ",") != want {
		t.Errorf("order %v, want %s", got, want)
	}
}

func TestHashCollisionsHiddenPairs1786(t *testing.T) {
	s := newStore1786(t)
	cached := s.store.hashCollisionsOnly("", "")
	before := jsonOf(t, cached)
	cfg := &Config{HiddenNamePrefixes: []string{"🚫"}}
	cfg.SetNodeBlacklist([]string{s.b})
	p := &hiddenPredicate{snap: &hiddenIdentitySnapshot{}, cfg: cfg}
	vis := visibleHashCollisions(p, cached)
	out := jsonOf(t, vis)
	if strings.Contains(out, s.b) || strings.Contains(out, "Bravo") {
		t.Fatal("the blacklisted repeater is still named or keyed")
	}
	if strings.Contains(out, s.common[0]) || strings.Contains(out, "Common 1") {
		t.Fatal("the hidden neighbour is named or keyed")
	}
	list := oneByte1786(t, vis)
	c := entry1786(t, list, "49")
	// Without b: a and c, ~365 km apart, no neighbour data for c.
	if c.Classification != "distant" || c.PairCount != 1 || len(c.Pairs) != 1 || c.Appearances != 2 {
		t.Errorf("49 without b: %s, pair_count %d, %d pairs, %d nodes; want distant, 1, 1, 2", c.Classification, c.PairCount, len(c.Pairs), c.Appearances)
	}
	if len(c.ClosestPair) != 2 || c.ClosestPair[1] != s.c || c.MinDistKm == nil || *c.MinDistKm < 300 {
		t.Errorf("49 without b: closest %v at %v, want a-c ~365", c.ClosestPair, c.MinDistKm)
	}
	if c.MaxCommonNeighbors != nil {
		t.Errorf("49 without b: max common %v, want null", *c.MaxCommonNeighbors)
	}
	// The hidden neighbour is not counted: E5 shares only Common 2.
	e5 := entry1786(t, list, "E5")
	if e5.MaxCommonNeighbors == nil || *e5.MaxCommonNeighbors != 1 || e5.Pairs[0].CommonNeighbors == nil || *e5.Pairs[0].CommonNeighbors != 1 {
		t.Errorf("E5: max common %s, top %s; want 1 (the hidden neighbour left out)", intStr1786(e5.MaxCommonNeighbors), intStr1786(e5.Pairs[0].CommonNeighbors))
	}
	// The order follows the visible data: E5 (1 in common) leads now, and
	// 49 (~365 km) follows C3 (~355 km).
	var order []string
	for _, x := range list {
		order = append(order, x.Prefix)
	}
	if want := "E5,7A,C3,49"; strings.Join(order, ",") != want {
		t.Errorf("order %v, want %s", order, want)
	}
	if jsonOf(t, cached) != before {
		t.Error("the cached result was written")
	}
	// Nothing hidden: the result itself.
	none := &hiddenPredicate{snap: &hiddenIdentitySnapshot{}, cfg: &Config{HiddenNamePrefixes: []string{"#none#"}}}
	if jsonOf(t, visibleHashCollisions(none, cached)) != before {
		t.Error("nothing hidden changed the result")
	}
}

// The new fields are in the JSON with null for unknown, and the old ones
// keep their names.
func TestHashCollisionsPairJSON1786(t *testing.T) {
	s := newStore1786(t)
	var out struct {
		BySize map[string]struct {
			Collisions []map[string]json.RawMessage `json:"collisions"`
		} `json:"by_size"`
	}
	if err := json.Unmarshal([]byte(jsonOf(t, s.store.hashCollisionsOnly("", ""))), &out); err != nil {
		t.Fatal(err)
	}
	for _, c := range out.BySize["1"].Collisions {
		for _, k := range []string{"prefix", "byte_size", "appearances", "nodes", "max_dist_km", "classification", "with_coords",
			"min_dist_km", "closest_pair", "max_common_neighbors", "pairs", "pair_count"} {
			if _, ok := c[k]; !ok {
				t.Errorf("%s: no %q", c["prefix"], k)
			}
		}
		if string(c["prefix"]) == `"E5"` && string(c["min_dist_km"]) != "null" {
			t.Errorf("E5 min_dist_km = %s, want null", c["min_dist_km"])
		}
	}
}
