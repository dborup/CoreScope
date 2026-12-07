package main

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"testing"
	"time"

	"github.com/meshcore-analyzer/dbschema"
)

// #633 M1 perf proof: one uncached /api/observers build (the 30 s cache
// fill) at 2,000 observers, each with a 20-neighbour /neighbors snapshot
// (40,000 observer_neighbors rows, the firmware's list cap) over 4,000
// nodes, a hidden-name prefix configured and no node, every 500th or
// every 50th node hidden by name (0, 8 or 80 hidden keys). The served path
// is the cache; this is its fill. The schema carries the ingestor's index
// on observer_neighbors(neighbor_pubkey), as production does.
//
//	go test -run '^$' -bench BenchmarkObserversList633 -benchtime 20x .
func BenchmarkObserversList633(b *testing.B) {
	for _, every := range []int{0, 500, 50} {
		b.Run(fmt.Sprintf("hiddenEvery=%d", every), func(b *testing.B) { benchObserversList633(b, every) })
	}
}

func benchObserversList633(b *testing.B, hiddenEvery int) {
	const observers, perObserver, nodes = 2000, 20, 4000
	db := setupTestDB(b)
	var idx int
	if err := db.conn.QueryRow(`SELECT COUNT(*) FROM sqlite_master WHERE type = 'index' AND name = ?`, dbschema.ObserverNeighborsPubkeyIndex).Scan(&idx); err != nil || idx != 1 {
		b.Fatalf("test schema lacks %s (err %v): the bench would not measure production", dbschema.ObserverNeighborsPubkeyIndex, err)
	}
	cfg := &Config{Port: 3000}
	cfg.SetHiddenNamePrefixes([]string{"🚫"})
	now := time.Now().UTC().Format(time.RFC3339)
	tx, err := db.conn.Begin()
	if err != nil {
		b.Fatal(err)
	}
	// Keys spread like real ones (random hex), so SQLite's key compares
	// end early as they do in production.
	key := func(i int) string {
		h := sha256.Sum256([]byte(fmt.Sprintf("bench-633-%d", i)))
		return hex.EncodeToString(h[:])
	}
	for i := 0; i < nodes; i++ {
		name := fmt.Sprintf("Node%04d", i)
		if hiddenEvery > 0 && i%hiddenEvery == 0 {
			name = "🚫" + name
		}
		if _, err := tx.Exec(`INSERT INTO nodes (public_key, name, role, last_seen, first_seen, advert_count) VALUES (?, ?, 'repeater', ?, ?, 1)`, key(i), name, now, now); err != nil {
			b.Fatal(err)
		}
	}
	for o := 0; o < observers; o++ {
		id := key(nodes + o)
		if _, err := tx.Exec(`INSERT INTO observers (id, name, iata, last_seen, first_seen, packet_count, last_neighbors_report_at) VALUES (?, ?, 'CPH', ?, ?, 1, ?)`, id, fmt.Sprintf("Obs%04d", o), now, now, now); err != nil {
			b.Fatal(err)
		}
		for n := 0; n < perObserver; n++ {
			if _, err := tx.Exec(`INSERT INTO observer_neighbors (observer_id, neighbor_pubkey, scopes, status, reported_at) VALUES (?, ?, '', 'responded', ?)`, id, key((o*7+n*13)%nodes), now); err != nil {
				b.Fatal(err)
			}
		}
	}
	if err := tx.Commit(); err != nil {
		b.Fatal(err)
	}
	// The M0 total, where the schema has it (absent on the before-run).
	db.conn.Exec(`UPDATE observers SET last_neighbors_total = 34`)

	srv := NewServer(db, cfg, NewHub())
	store := NewPacketStore(db, nil)
	store.config = cfg
	if err := store.Load(); err != nil {
		b.Fatal(err)
	}
	srv.store = store
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		resp, err := srv.buildObserversDefaultResponse()
		if err != nil || len(resp.Observers) != observers {
			b.Fatalf("build: %v, %d observers", err, len(resp.Observers))
		}
	}
}
