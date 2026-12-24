package main

import (
	"database/sql"
	"os"
	"strconv"
	"testing"
	"time"
)

// #1653 measurement harness. Nothing here runs in the normal suite:
//
//	CORESCOPE_1653_DB=/path/f.db [CORESCOPE_1653_TX=200000] go test -run '^$' -bench Grouped1653 -benchtime 20x
//
// writes the #1365 fixture (build1365Realistic, plus the production
// observation indexes) when the file is missing, loads it, evicts the oldest
// tenth as EvictStale does, and times the grouped query the Packets page
// asks on every load.
func BenchmarkGrouped1653(b *testing.B) {
	path := os.Getenv("CORESCOPE_1653_DB")
	if path == "" {
		b.Skip("set CORESCOPE_1653_DB to a fixture path (written when missing)")
	}
	if _, err := os.Stat(path); err != nil {
		n, _ := strconv.Atoi(os.Getenv("CORESCOPE_1653_TX"))
		if n <= 0 {
			n = 200000
		}
		build1365Realistic(b, path, n)
		db, err := sql.Open("sqlite", path)
		if err != nil {
			b.Fatal(err)
		}
		// The production indexes the header subquery can use (dbschema; the
		// dedup index is unique there, the fixture repeats observer+path).
		for _, q := range []string{
			`CREATE INDEX IF NOT EXISTS idx_observations_tx_ts ON observations(transmission_id, timestamp)`,
			`CREATE INDEX IF NOT EXISTS idx_observations_dedup ON observations(transmission_id, observer_idx, COALESCE(path_json, ''))`,
			// SQLite's node= filter (left empty: the ingestor fills it for adverts).
			`ALTER TABLE transmissions ADD COLUMN from_pubkey TEXT`,
			`CREATE INDEX IF NOT EXISTS idx_transmissions_from_pubkey ON transmissions(from_pubkey)`,
		} {
			if _, err := db.Exec(q); err != nil {
				b.Fatal(err)
			}
		}
		db.Close()
	}
	db, err := OpenDB(path)
	if err != nil {
		b.Fatal(err)
	}
	defer db.Close()
	s := NewPacketStore(db, &PacketStoreConfig{RetentionHours: 168})
	if err := s.Load(); err != nil {
		b.Fatal(err)
	}
	s.WaitIndexesReady(time.Minute)
	s.mu.Lock()
	n := len(s.packets)
	s.evictHeadLocked(n / 10)
	// Windows end at the newest packet, so an older fixture gives the
	// same numbers as a fresh one.
	now, err := time.Parse(time.RFC3339, s.packets[len(s.packets)-1].FirstSeen)
	// The node with the most packets in memory (the fixture gives each
	// packet its own sender key), and the oldest loaded packet: a node=
	// window from there reaches the evicted tenth but not before what was
	// loaded (review F1).
	busiest, oldest := "", s.oldestLoaded
	for pk, txs := range s.byNode {
		if busiest == "" || len(txs) > len(s.byNode[busiest]) {
			busiest = pk
		}
	}
	s.mu.Unlock()
	if err != nil {
		b.Fatal(err)
	}
	b.Logf("store: %d transmissions loaded, %d evicted", n, n/10)

	page := func(since time.Time) PacketQuery {
		return PacketQuery{Since: since.Format(time.RFC3339), Limit: 50, Order: "DESC"}
	}
	dropCache := func() {
		s.groupedCacheMu.Lock()
		s.groupedCacheTxs = nil
		s.groupedCacheMu.Unlock()
	}
	run := func(name string, q PacketQuery, fn func(PacketQuery) *PacketResult, uncached bool) {
		b.Run(name, func(b *testing.B) {
			var total int
			for i := 0; i < b.N; i++ {
				if uncached {
					dropCache()
				}
				total = fn(q).Total
			}
			b.ReportMetric(float64(total), "total")
		})
	}
	store := s.QueryGroupedPackets
	sqlite := func(q PacketQuery) *PacketResult {
		r, err := db.QueryGroupedPackets(q)
		if err != nil {
			b.Fatal(err)
		}
		return r
	}
	// The Packets page's default window (15 min), and 24 h: inside memory.
	run("store/15m/uncached", page(now.Add(-15*time.Minute)), store, true)
	run("store/15m/cached", page(now.Add(-15*time.Minute)), store, false)
	run("store/24h/uncached", page(now.Add(-24*time.Hour)), store, true)
	// 7 days: reaches the evicted tenth.
	run("store/7d", page(now.Add(-7*24*time.Hour)), store, true)
	// node= from the oldest loaded packet: reaches the evicted tenth.
	nodeQ := PacketQuery{Node: busiest, Since: oldest, Limit: 50, Order: "DESC"}
	run("store/node-evicted/grouped", nodeQ, store, true)
	run("store/node-evicted/flat", nodeQ, s.QueryPackets, false)
	// SQLite alone, for the header order (headerObservationOrderSQL).
	run("sqlite/24h", page(now.Add(-24*time.Hour)), sqlite, false)
	run("sqlite/7d", page(now.Add(-7*24*time.Hour)), sqlite, false)
}
