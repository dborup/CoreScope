package main

import (
	"fmt"
	"io"
	"log"
	"testing"
	"time"
)

// BenchmarkBackgroundChunkMerge_2050 runs the real background chunk load
// (scan, index, merge into s.packets) of one day holding 10,000
// transmissions, one of which the poller already took and whose live tally
// exists: the path that now also drops that tally. It compiles before the
// fix too, for the before/after comparison.
func BenchmarkBackgroundChunkMerge_2050(b *testing.B) {
	prev := log.Writer()
	log.SetOutput(io.Discard)
	defer log.SetOutput(prev)
	dbPath, rw := bg2050Fixture(b)
	const n = 10000
	base := time.Now().UTC().Add(-40 * time.Hour)
	tx, err := rw.Begin()
	if err != nil {
		b.Fatal(err)
	}
	for i := 0; i < n; i++ {
		ts := base.Add(time.Duration(i) * 8 * time.Second).Format(time.RFC3339)
		id := 1000 + i
		if _, err := tx.Exec(`INSERT INTO transmissions VALUES (?,'aa',?,?,0,4,1,'{}')`, id, fmt.Sprintf("bench2050-%d", id), ts); err != nil {
			b.Fatal(err)
		}
		if _, err := tx.Exec(`INSERT INTO observations (id, transmission_id, observer_id, observer_name, direction,
			snr, rssi, score, path_json, timestamp, raw_hex, resolved_path) VALUES (?,?,'obs1','obs1','RX',-10,-80,5,'["aa"]',?,'',NULL)`,
			id, id, ts); err != nil {
			b.Fatal(err)
		}
	}
	if err := tx.Commit(); err != nil {
		b.Fatal(err)
	}
	db, err := OpenDB(dbPath)
	if err != nil {
		b.Fatal(err)
	}
	defer db.conn.Close()
	from := base.Add(-time.Minute).Format(time.RFC3339)
	to := base.Add(24 * time.Hour).Format(time.RFC3339)
	dupID := 1000 + n/2
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		b.StopTimer()
		store := NewPacketStore(db, &PacketStoreConfig{RetentionHours: 96})
		store.graph.Store(NewNeighborGraph())
		store.IngestNewFromDB(dupID-1, 1)
		// The copy the fill reads holds a second observation.
		if _, err := rw.Exec(`INSERT OR REPLACE INTO observations (id, transmission_id, observer_id, observer_name, direction,
			snr, rssi, score, path_json, timestamp, raw_hex, resolved_path) VALUES (900000,?,'obs2','obs2','RX',-10,-80,5,'["bb"]',?,'',NULL)`,
			dupID, base.Format(time.RFC3339)); err != nil {
			b.Fatal(err)
		}
		store.mu.Lock()
		store.hopTallies.put(dupID, newHopTally(1))
		store.mu.Unlock()
		b.StartTimer()
		if err := store.loadChunkWhere("t.first_seen >= ? AND t.first_seen < ?", []interface{}{from, to}, "bench"); err != nil {
			b.Fatal(err)
		}
		b.StopTimer()
		if got := len(store.packets); got < n/2 {
			b.Fatalf("chunk loaded %d transmissions", got)
		}
		if _, err := rw.Exec(`DELETE FROM observations WHERE id = 900000`); err != nil {
			b.Fatal(err)
		}
		b.StartTimer()
	}
}
