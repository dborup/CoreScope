package main

import (
	"fmt"
	"math/rand"
	"testing"
	"time"
)

// BenchmarkVisibleHashCollisions1587 measures the per-request hidden filter
// of /api/analytics/hash-collisions (#1023 M3) at a realistic scale: 2,000
// repeaters with mixed 1/2/3-byte path hash sizes, with nothing hidden (the
// default 🚫 rule matches no name) and with one blacklisted repeater of each
// size. #1587 recounts "Prefix space used" over the visible repeaters.
func BenchmarkVisibleHashCollisions1587(b *testing.B) {
	db := setupTestDB(b)
	rng := rand.New(rand.NewSource(1587))
	now := time.Now().Format("2006-01-02 15:04:05")
	info := make(map[string]*hashSizeNodeInfo, 2000)
	var hide []string
	tx, _ := db.conn.Begin()
	for i := 0; i < 2000; i++ {
		pk := fmt.Sprintf("%016x%048x", rng.Uint64(), i)
		sz := 1 + i%3
		if _, err := tx.Exec(`INSERT INTO nodes (public_key, name, role, lat, lon, last_seen) VALUES (?, ?, 'repeater', ?, ?, ?)`,
			pk, fmt.Sprintf("R%d", i), 50+rng.Float64()*5, 5+rng.Float64()*10, now); err != nil {
			b.Fatal(err)
		}
		info[pk] = &hashSizeNodeInfo{HashSize: sz, AllSizes: map[int]bool{sz: true}}
		if i < 3 {
			hide = append(hide, pk)
		}
	}
	if err := tx.Commit(); err != nil {
		b.Fatal(err)
	}
	store := NewPacketStore(db, nil)
	store.Load()
	store.hashSizeInfoMu.Lock()
	store.hashSizeInfoCache = info
	store.hashSizeInfoAt = time.Now()
	store.hashSizeInfoMu.Unlock()
	data := store.computeHashCollisions("", "")

	none := &Config{HiddenNamePrefixes: []string{"🚫"}}
	some := &Config{HiddenNamePrefixes: []string{"🚫"}}
	some.SetNodeBlacklist(hide)
	for _, c := range []struct {
		name string
		cfg  *Config
	}{{"nothing-hidden", none}, {"three-hidden", some}} {
		p := &hiddenPredicate{snap: &hiddenIdentitySnapshot{}, cfg: c.cfg}
		b.Run(c.name, func(b *testing.B) {
			b.ReportAllocs()
			for i := 0; i < b.N; i++ {
				visibleHashCollisions(p, data)
			}
		})
	}
}
