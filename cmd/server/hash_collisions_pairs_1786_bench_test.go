package main

import (
	"encoding/json"
	"fmt"
	"math/rand"
	"testing"
	"time"
)

// pairsBench1786 is the #1786 benchmark mesh: 2,000 repeaters with mixed
// 1/2/3-byte path hash sizes (so the 1-byte view has about 250 groups of
// about 8 repeaters), 200 companions, and a neighbour graph in which every
// repeater has about 8 unambiguous first-hop neighbours, seen often enough
// to pass the neighbour graph's default thresholds. hide holds three
// repeaters and two companions that are neighbours of many repeaters.
func pairsBench1786(b *testing.B) (store *PacketStore, hide []string) {
	db := setupTestDB(b)
	rng := rand.New(rand.NewSource(1786))
	now := time.Now()
	nowStr := now.Format("2006-01-02 15:04:05")
	info := make(map[string]*hashSizeNodeInfo, 2000)
	var reps, comps []string
	tx, _ := db.conn.Begin()
	for i := 0; i < 2000; i++ {
		pk := fmt.Sprintf("%016x%048x", rng.Uint64(), i)
		sz := 1 + rng.Intn(3)
		if _, err := tx.Exec(`INSERT INTO nodes (public_key, name, role, lat, lon, last_seen) VALUES (?, ?, 'repeater', ?, ?, ?)`,
			pk, fmt.Sprintf("R%d", i), 50+rng.Float64()*5, 5+rng.Float64()*10, nowStr); err != nil {
			b.Fatal(err)
		}
		info[pk] = &hashSizeNodeInfo{HashSize: sz, AllSizes: map[int]bool{sz: true}}
		reps = append(reps, pk)
	}
	for i := 0; i < 200; i++ {
		pk := fmt.Sprintf("%016x%048x", rng.Uint64(), 5000+i)
		if _, err := tx.Exec(`INSERT INTO nodes (public_key, name, role, last_seen) VALUES (?, ?, 'companion', ?)`,
			pk, fmt.Sprintf("C%d", i), nowStr); err != nil {
			b.Fatal(err)
		}
		comps = append(comps, pk)
	}
	if err := tx.Commit(); err != nil {
		b.Fatal(err)
	}
	g := NewNeighborGraph()
	all := append(append([]string{}, reps...), comps...)
	for _, a := range reps {
		for k := 0; k < 4; k++ { // 4 picks each way: about 8 neighbours a repeater
			nb := all[rng.Intn(len(all))]
			if nb == a {
				continue
			}
			for c := 0; c < 12; c++ {
				g.upsertEdge(a, nb, nb[:2], "obs", nil, now)
			}
		}
	}
	store = NewPacketStore(db, nil)
	store.Load()
	store.graph.Store(g)
	store.hashSizeInfoMu.Lock()
	store.hashSizeInfoCache = info
	store.hashSizeInfoAt = time.Now().Add(time.Hour) // never expires during the run
	store.hashSizeInfoMu.Unlock()
	return store, append(append([]string{}, reps[:3]...), comps[:2]...)
}

// BenchmarkComputeHashCollisionsPairs1786 measures the whole collision pass
// the analytics recomputer runs, at #1786's scale.
func BenchmarkComputeHashCollisionsPairs1786(b *testing.B) {
	store, _ := pairsBench1786(b)
	b.ReportAllocs()
	b.ResetTimer()
	var res map[string]interface{}
	for i := 0; i < b.N; i++ {
		res = store.computeHashCollisions("", "")
	}
	b.StopTimer()
	one := res["by_size"].(map[string]interface{})["1"].(map[string]interface{})
	b.ReportMetric(float64(len(one["collisions"].([]collisionEntry))), "groups-1byte")
	if raw, err := json.Marshal(res); err == nil {
		b.ReportMetric(float64(len(raw)), "json-bytes")
	}
}

// BenchmarkVisibleHashCollisionsPairs1786 measures the per-request hidden
// filter on the same data: nothing hidden, and three repeaters plus two
// companions that are neighbours of many repeaters blacklisted.
func BenchmarkVisibleHashCollisionsPairs1786(b *testing.B) {
	store, hide := pairsBench1786(b)
	data := store.computeHashCollisions("", "")
	none := &Config{HiddenNamePrefixes: []string{"🚫"}}
	some := &Config{HiddenNamePrefixes: []string{"🚫"}}
	some.SetNodeBlacklist(hide)
	for _, c := range []struct {
		name string
		cfg  *Config
	}{{"nothing-hidden", none}, {"five-hidden", some}} {
		p := &hiddenPredicate{snap: &hiddenIdentitySnapshot{}, cfg: c.cfg}
		b.Run(c.name, func(b *testing.B) {
			b.ReportAllocs()
			for i := 0; i < b.N; i++ {
				visibleHashCollisions(p, data)
			}
		})
	}
}

// BenchmarkPrefixPartnersFor1787 measures the node detail's #1787 lookup on
// the same mesh: one key, from the index the recompute pass built, with
// nothing hidden and with five nodes hidden (the case that redoes pairs).
func BenchmarkPrefixPartnersFor1787(b *testing.B) {
	store, hide := pairsBench1786(b)
	_, idx := store.computeHashCollisionsAndPartners("", "")
	store.prefixPartners.Store(&idx)
	var keys []string
	for k := range idx {
		keys = append(keys, k)
	}
	b.ReportMetric(float64(len(idx)), "nodes-with-partners")
	none := &Config{HiddenNamePrefixes: []string{"🚫"}}
	some := &Config{HiddenNamePrefixes: []string{"🚫"}}
	some.SetNodeBlacklist(hide)
	for _, c := range []struct {
		name string
		cfg  *Config
	}{{"nothing-hidden", none}, {"five-hidden", some}} {
		p := &hiddenPredicate{snap: &hiddenIdentitySnapshot{}, cfg: c.cfg}
		b.Run(c.name, func(b *testing.B) {
			b.ReportAllocs()
			for i := 0; i < b.N; i++ {
				store.PrefixPartnersFor(keys[i%len(keys)], func() *hiddenPredicate { return p })
			}
		})
	}
}
