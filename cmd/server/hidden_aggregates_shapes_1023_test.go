package main

import (
	"strings"
	"testing"
)

// #1023 M3: the serve-time filters themselves (hidden_aggregates.go).

// Cached results are shared (recomputer snapshots, TTL caches): serving
// them filtered must never write to them.
func TestHiddenAggregates1023_CopyOnWrite(t *testing.T) {
	f := m3Fixture(t, "prefix")
	p := f.srv.hiddenIdentities()
	if p == nil {
		t.Fatal("no predicate with a hidden node")
	}
	snapshot := func(v interface{}) string { return jsonOf(t, v) }
	cases := []struct {
		name   string
		get    func() interface{}
		filter func(interface{}) interface{}
	}{
		{"distance", func() interface{} { return f.store.GetAnalyticsDistance("", "") },
			func(v interface{}) interface{} { return visibleDistance(p, v.(jsonObject)) }},
		{"hash sizes", func() interface{} { return f.store.GetAnalyticsHashSizes("", "", TimeWindow{}) },
			func(v interface{}) interface{} { return visibleHashSizes(p, v.(jsonObject)) }},
		{"hash collisions", func() interface{} { return f.store.GetAnalyticsHashCollisions("", "") },
			func(v interface{}) interface{} { return visibleHashCollisions(p, v.(jsonObject)) }},
		{"fleet clock-skew", func() interface{} { return f.store.GetFleetClockSkew("") },
			func(v interface{}) interface{} { return visibleOf(p, v.([]*NodeClockSkew), hidesClockSkew) }},
		{"topology", func() interface{} { return f.store.GetAnalyticsTopology("", "") },
			func(v interface{}) interface{} { return f.srv.filterBlacklistedFromTopology(v.(jsonObject)) }},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			cached := c.get()
			before := snapshot(cached)
			if !strings.Contains(strings.ToLower(before), hidPK) {
				t.Fatalf("the cached result does not hold the hidden node: %.300s", before)
			}
			out := snapshot(c.filter(cached))
			assertNoHiddenIdentity(t, c.name, out)
			if after := snapshot(cached); after != before {
				t.Errorf("the cached result was written:\nbefore %.400s\nafter  %.400s", before, after)
			}
		})
	}
}

// A collision keeps its visible nodes; one left with fewer than two is no
// longer a collision. Matrix cells lose the hidden node and recount.
func TestHiddenAggregates1023_CollisionShapes(t *testing.T) {
	cfg := &Config{}
	cfg.SetNodeBlacklist([]string{"c0ffee"})
	p := &hiddenPredicate{snap: &hiddenIdentitySnapshot{}, cfg: cfg}
	hid := collisionNode{PublicKey: "c0ffee", Name: "Hidden", Role: "repeater"}
	a := collisionNode{PublicKey: "c0aa", Name: "A", Role: "repeater"}
	b := collisionNode{PublicKey: "c0bb", Name: "B", Role: "repeater"}
	d := collisionNode{PublicKey: "d0aa", Name: "D", Role: "repeater"}
	data := jsonObject{
		"inconsistent_nodes": []collisionNode{hid, a},
		"by_size": jsonObject{
			"1": jsonObject{
				"stats": jsonObject{"collision_count": 2},
				"collisions": []collisionEntry{
					{Prefix: "C0", Appearances: 3, Nodes: []collisionNode{hid, a, b}},
					{Prefix: "D0", Appearances: 2, Nodes: []collisionNode{hid, d}},
				},
				"one_byte_cells": map[string][]collisionNode{"C0": {hid, a, b}, "D0": {d}},
			},
			"2": jsonObject{
				"collisions": []collisionEntry{},
				"two_byte_cells": map[string]*twoByteCellInfo{"C0": {
					GroupNodes:     []collisionNode{hid, a, b},
					TwoByteMap:     map[string][]collisionNode{"C0FF": {hid}, "C0AA": {a, hid}, "C0BB": {b}},
					MaxCollision:   2,
					CollisionCount: 1,
				}},
			},
		},
	}
	out := visibleHashCollisions(p, data)
	assertNoHiddenIdentity(t, "collisions", jsonOf(t, out))
	if got := out["inconsistent_nodes"].([]collisionNode); len(got) != 1 || got[0].PublicKey != "c0aa" {
		t.Errorf("inconsistent_nodes = %v", got)
	}
	one := out["by_size"].(jsonObject)["1"].(jsonObject)
	cols := one["collisions"].([]collisionEntry)
	if len(cols) != 1 || cols[0].Prefix != "C0" || cols[0].Appearances != 2 || len(cols[0].Nodes) != 2 {
		t.Errorf("collisions = %+v, want C0 with its 2 visible nodes", cols)
	}
	if cells := one["one_byte_cells"].(map[string][]collisionNode); len(cells["C0"]) != 2 || len(cells["D0"]) != 1 {
		t.Errorf("one_byte_cells = %v", cells)
	}
	if st := one["stats"].(jsonObject); st["collision_count"] != 2 {
		t.Errorf("stats changed: %v (counts keep their meaning)", st)
	}
	cell := out["by_size"].(jsonObject)["2"].(jsonObject)["two_byte_cells"].(map[string]*twoByteCellInfo)["C0"]
	if len(cell.GroupNodes) != 2 || cell.CollisionCount != 0 || cell.MaxCollision != 0 || len(cell.TwoByteMap) != 2 {
		t.Errorf("two_byte_cells[C0] = %+v, want 2 nodes and no collision", cell)
	}
	// Nothing hidden: the result itself.
	if got := visibleHashCollisions(&hiddenPredicate{snap: &hiddenIdentitySnapshot{}, cfg: &Config{}}, data); jsonOf(t, got) != jsonOf(t, data) {
		t.Error("nothing hidden changed the result")
	}
}
