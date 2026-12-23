package main

import (
	"fmt"
	"testing"
	"time"
)

// #1520 benchmarks. Both compile against master too, so the same benchmark
// gives the before and after numbers:
//
//	go test -run '^$' -bench 'LoadChunked_1520|PickBestObservation_1520' -benchtime 3x -count 6 .

// BenchmarkLoadChunked_1520 is the start-up load (LoadChunked, what
// RunStartupLoad runs) of obs489Bench observations with the production
// observation-per-transmission distribution; pickBestObservation runs on
// every transmission after the last chunk.
func BenchmarkLoadChunked_1520(b *testing.B) {
	dbPath := obs489DB(b, obs489Data(obs489Bench, 1520))
	db, err := OpenDB(dbPath)
	if err != nil {
		b.Fatal(err)
	}
	defer db.conn.Close()
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		s := NewPacketStore(db, &PacketStoreConfig{})
		if err := s.LoadChunked(0); err != nil {
			b.Fatal(err)
		}
		b.StopTimer()
		s.WaitIndexesReady(10 * time.Minute)
		b.StartTimer()
	}
}

// BenchmarkPickBestObservation_1520 runs pickBestObservation alone on
// transmissions whose observations all tie on path length, the case the
// tie-break adds work to. "load-layout" timestamps are what the loads
// produce (strftime '%Y-%m-%dT%H:%M:%fZ', many in one second); "legacy" is
// the other layout ParsedTime reads ("2006-01-02 15:04:05"). Each is run with
// the parses cached, as in the store after the first pass, and cold.
func BenchmarkPickBestObservation_1520(b *testing.B) {
	const txs, perTx = 10000, 8
	t0 := time.Date(2026, 12, 1, 10, 0, 0, 0, time.UTC)
	for _, layout := range []struct {
		name string
		f    func(time.Time) string
	}{
		{"load-layout", func(t time.Time) string { return t.Format("2006-01-02T15:04:05.000Z") }},
		{"legacy", func(t time.Time) string { return t.Format("2006-01-02 15:04:05") }},
	} {
		all := make([]*StoreTx, txs)
		id := 0
		for i := range all {
			tx := &StoreTx{}
			for j := 0; j < perTx; j++ {
				id++
				// Newest first, as the loads read them; two per second.
				ts := t0.Add(time.Duration(i)*time.Minute + time.Duration(perTx-j)/2*time.Second)
				tx.Observations = append(tx.Observations, &StoreObs{
					ID: id, ObserverID: fmt.Sprintf("obs%d", j), Timestamp: layout.f(ts),
					PathJSON: fmt.Sprintf(`["%02X","BB"]`, j),
				})
			}
			all[i] = tx
		}
		b.Run(layout.name, func(b *testing.B) {
			b.ReportAllocs()
			for i := 0; i < b.N; i++ {
				for _, tx := range all {
					pickBestObservation(tx)
				}
			}
		})
		// cold: no timestamp parsed yet, as on the first pass after a load.
		b.Run(layout.name+"/cold", func(b *testing.B) {
			b.ReportAllocs()
			for i := 0; i < b.N; i++ {
				b.StopTimer()
				for _, tx := range all {
					for _, o := range tx.Observations {
						o.tsCache.Store(tsCacheNotParsed)
					}
				}
				b.StartTimer()
				for _, tx := range all {
					pickBestObservation(tx)
				}
			}
		})
	}
}
