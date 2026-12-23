package main

import (
	"fmt"
	"math/rand"
	"testing"
	"time"
)

// BenchmarkComputeHashCollisions1564 measures the collision analytics at a
// realistic scale (2,000 repeaters, mixed 1/2/3-byte path hash sizes) for
// the #1564 change to the 1-byte node set.
func BenchmarkComputeHashCollisions1564(b *testing.B) {
	db := setupTestDB(b)
	rng := rand.New(rand.NewSource(1564))
	now := time.Now().Format("2006-01-02 15:04:05")
	info := make(map[string]*hashSizeNodeInfo, 2000)
	tx, _ := db.conn.Begin()
	for i := 0; i < 2000; i++ {
		pk := fmt.Sprintf("%016x%048x", rng.Uint64(), i)
		sz := 1 + rng.Intn(3)
		if _, err := tx.Exec(`INSERT INTO nodes (public_key, name, role, lat, lon, last_seen) VALUES (?, ?, 'repeater', ?, ?, ?)`,
			pk, fmt.Sprintf("R%d", i), 50+rng.Float64()*5, 5+rng.Float64()*10, now); err != nil {
			b.Fatal(err)
		}
		info[pk] = &hashSizeNodeInfo{HashSize: sz, AllSizes: map[int]bool{sz: true}}
	}
	if err := tx.Commit(); err != nil {
		b.Fatal(err)
	}
	store := NewPacketStore(db, nil)
	store.Load()
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		store.hashSizeInfoMu.Lock()
		store.hashSizeInfoCache = info
		store.hashSizeInfoAt = time.Now()
		store.hashSizeInfoMu.Unlock()
		store.computeHashCollisions("", "")
	}
}
