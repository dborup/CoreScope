package main

import (
	"encoding/json"
	"testing"
	"time"
)

// #1587 point 5: "Prefix space used" (stats.unique_prefixes) counted hidden
// and blacklisted repeaters, while the matrix cells, the Collision Risk list
// and the Prefix collisions card leave them out (#1023 M3). The 1-byte card
// counts its used prefixes from the filtered cells; the 2- and 3-byte cards
// read stats.unique_prefixes, so it must count the visible repeaters only.
// The other counts keep their meaning over all nodes (#1023, decision 3).
func TestHashCollisionsUniquePrefixesSkipHidden1587(t *testing.T) {
	db := setupTestDB(t)
	now := time.Now().Format("2006-01-02 15:04:05")
	type rep struct {
		pk, name string
		size     int
	}
	reps := []rep{
		{"1f11223344556677", "One", 1},
		{"1f22aabbccddeeff", "Blacklisted two", 2}, // blacklisted
		{"2a33bbddeeff0011", "Two", 2},
		{"2a33ccddeeff0022", "Two b", 2}, // #1598: a visible pair on one 2-byte prefix, so counting nodes is not counting prefixes
		{"2a44556677889900", "Three", 3},
		{"3b55667788990011", "🚫 Hidden three", 3},  // hidden by name; alone on 3B, 3B55, 3B5566
		{"4c66778899001122", "Blacklisted one", 1}, // blacklisted; alone on 4C
	}
	info := make(map[string]*hashSizeNodeInfo, len(reps))
	for _, r := range reps {
		if _, err := db.conn.Exec(`INSERT INTO nodes (public_key, name, role, last_seen) VALUES (?, ?, 'repeater', ?)`, r.pk, r.name, now); err != nil {
			t.Fatal(err)
		}
		info[r.pk] = &hashSizeNodeInfo{HashSize: r.size, AllSizes: map[int]bool{r.size: true}}
	}
	store := NewPacketStore(db, nil)
	store.Load()
	store.hashSizeInfoMu.Lock()
	store.hashSizeInfoCache = info
	store.hashSizeInfoAt = time.Now()
	store.hashSizeInfoMu.Unlock()
	cached := store.computeHashCollisions("", "")
	before := jsonOf(t, cached)

	cfg := &Config{HiddenNamePrefixes: []string{"🚫"}}
	cfg.SetNodeBlacklist([]string{"1f22aabbccddeeff", "4c66778899001122"})
	p := &hiddenPredicate{snap: &hiddenIdentitySnapshot{}, cfg: cfg}

	type stats struct {
		TotalNodes     int     `json:"total_nodes"`
		NodesForByte   int     `json:"nodes_for_byte"`
		UsingThisSize  int     `json:"using_this_size"`
		UniquePrefixes int     `json:"unique_prefixes"`
		CollisionCount int     `json:"collision_count"`
		SpaceSize      int     `json:"space_size"`
		PctUsed        float64 `json:"pct_used"`
	}
	type cell2 struct {
		TwoByteMap map[string][]collisionNode `json:"two_byte_map"`
	}
	type size struct {
		Stats        stats                      `json:"stats"`
		OneByteCells map[string][]collisionNode `json:"one_byte_cells"`
		TwoByteCells map[string]cell2           `json:"two_byte_cells"`
	}
	decode := func(v interface{}) map[string]size {
		var out struct {
			BySize map[string]size `json:"by_size"`
		}
		if err := json.Unmarshal([]byte(jsonOf(t, v)), &out); err != nil {
			t.Fatal(err)
		}
		return out.BySize
	}
	all, vis := decode(cached), decode(visibleHashCollisions(p, cached))

	// The visible prefixes: 1-byte 1F, 2A; 2-byte 2A33, 2A44; 3-byte 2A4455.
	for sz, want := range map[string][2]int{"1": {4, 2}, "2": {4, 2}, "3": {2, 1}} {
		if got := all[sz].Stats.UniquePrefixes; got != want[0] {
			t.Errorf("%s-byte, nothing hidden: unique_prefixes = %d, want %d", sz, got, want[0])
		}
		st := vis[sz].Stats
		if st.UniquePrefixes != want[1] {
			t.Errorf("%s-byte: unique_prefixes = %d, want %d (hidden and blacklisted repeaters left out)", sz, st.UniquePrefixes, want[1])
		}
		if wantPct := float64(want[1]) / float64(st.SpaceSize) * 100; st.PctUsed != wantPct {
			t.Errorf("%s-byte: pct_used = %v, want %v", sz, st.PctUsed, wantPct)
		}
		// Decision 3 of #1023: the other counts keep their meaning.
		a := all[sz].Stats
		if st.TotalNodes != a.TotalNodes || st.NodesForByte != a.NodesForByte || st.UsingThisSize != a.UsingThisSize || st.CollisionCount != a.CollisionCount {
			t.Errorf("%s-byte: other counts changed: %+v, was %+v", sz, st, a)
		}
	}
	// The count agrees with what the 1-byte card and the cells show.
	used1 := 0
	for _, ns := range vis["1"].OneByteCells {
		if len(ns) > 0 {
			used1++
		}
	}
	used2 := 0
	for _, c := range vis["2"].TwoByteCells {
		used2 += len(c.TwoByteMap)
	}
	if used1 != vis["1"].Stats.UniquePrefixes || used2 != vis["2"].Stats.UniquePrefixes {
		t.Errorf("cells show %d and %d used prefixes, stats say %d and %d", used1, used2, vis["1"].Stats.UniquePrefixes, vis["2"].Stats.UniquePrefixes)
	}
	if after := jsonOf(t, cached); after != before {
		t.Error("the cached result was written")
	}
	// Nothing hidden: the result itself.
	none := &hiddenPredicate{snap: &hiddenIdentitySnapshot{}, cfg: &Config{}}
	if got := visibleHashCollisions(none, cached); jsonOf(t, got) != before {
		t.Error("nothing hidden changed the result")
	}
}
