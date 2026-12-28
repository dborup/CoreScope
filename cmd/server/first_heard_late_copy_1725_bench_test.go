package main

import (
	"fmt"
	"io"
	"log"
	"testing"
	"time"
)

// BenchmarkPollLateEarlierCopies1725 times one poll (IngestNewObservations)
// that reads 300 new observations, each a second observer's copy of a loaded
// packet with a time 2 minutes before the first copy. rows=lowered is the
// row shape the ingestor wrote before #1725 (first_seen lowered to the copy's
// time); rows=kept is the shape it writes now (first_seen untouched). The
// poll's code is the same for both: #1725 adds no work to it.
func BenchmarkPollLateEarlierCopies1725(b *testing.B) {
	const txs, perPoll, observers = 3000, 300, 64
	for _, lowered := range []bool{true, false} {
		name := "rows=kept"
		if lowered {
			name = "rows=lowered"
		}
		b.Run(name, func(b *testing.B) {
			prev := log.Writer()
			log.SetOutput(io.Discard)
			defer log.SetOutput(prev)
			db := setupTestDB(b)
			defer db.conn.Close()
			base := time.Now().UTC().Add(-3 * time.Hour).Truncate(time.Second)
			for o := 1; o <= observers; o++ {
				if _, err := db.conn.Exec(`INSERT INTO observers (id, name, iata, last_seen, first_seen) VALUES (?, ?, 'CPH', ?, ?)`,
					fmt.Sprintf("obs%02d", o), fmt.Sprintf("Observer %d", o), base.Format(time.RFC3339), base.Format(time.RFC3339)); err != nil {
					b.Fatal(err)
				}
			}
			firstAt := func(i int) time.Time { return base.Add(time.Duration(i) * 3 * time.Second) }
			for i := 1; i <= txs; i++ {
				if _, err := db.conn.Exec(`INSERT INTO transmissions (id, raw_hex, hash, first_seen, route_type, payload_type, decoded_json)
					VALUES (?, 'AABB', ?, ?, 1, 4, '{}')`, i, fmt.Sprintf("bench1725%07d", i), firstAt(i).Format(time.RFC3339)); err != nil {
					b.Fatal(err)
				}
				if _, err := db.conn.Exec(`INSERT INTO observations (transmission_id, observer_idx, snr, rssi, path_json, timestamp)
					VALUES (?, 1, 5.0, -90, '["aa"]', ?)`, i, firstAt(i).Unix()); err != nil {
					b.Fatal(err)
				}
			}
			store := NewPacketStore(db, nil)
			if err := store.Load(); err != nil {
				b.Fatal(err)
			}
			if !store.WaitIndexesReady(5 * time.Second) {
				b.Fatal("indexes not ready")
			}
			b.ReportAllocs()
			b.ResetTimer()
			for it := 0; it < b.N; it++ {
				b.StopTimer()
				var since int
				if err := db.conn.QueryRow(`SELECT COALESCE(MAX(id), 0) FROM observations`).Scan(&since); err != nil {
					b.Fatal(err)
				}
				observer := 2 + it%(observers-1)
				start := (it * perPoll) % (txs - perPoll)
				for k := 1; k <= perPoll; k++ {
					i := start + k
					late := firstAt(i).Add(-2 * time.Minute)
					if _, err := db.conn.Exec(`INSERT INTO observations (transmission_id, observer_idx, snr, rssi, path_json, timestamp)
						VALUES (?, ?, 4.0, -95, ?, ?)`, i, observer, fmt.Sprintf(`["b%d"]`, it), late.Unix()); err != nil {
						b.Fatal(err)
					}
					if lowered {
						if _, err := db.conn.Exec(`UPDATE transmissions SET first_seen = MIN(first_seen, ?) WHERE id = ?`, late.Format(time.RFC3339), i); err != nil {
							b.Fatal(err)
						}
					}
				}
				b.StartTimer()
				got, _ := store.IngestNewObservations(since, 1000)
				if len(got) != perPoll {
					b.Fatalf("poll ingested %d observations, want %d", len(got), perPoll)
				}
			}
		})
	}
}
