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
// tie-break adds work to. They are listed newest first, as the loads read
// them.
func BenchmarkPickBestObservation_1520(b *testing.B) {
	const txs, perTx = 10000, 8
	all := make([]*StoreTx, txs)
	id := txs * perTx
	for i := range all {
		tx := &StoreTx{}
		for j := 0; j < perTx; j++ {
			tx.Observations = append(tx.Observations, &StoreObs{
				ID: id, ObserverID: fmt.Sprintf("obs%d", j),
				PathJSON: fmt.Sprintf(`["%02X","BB"]`, j),
			})
			id--
		}
		all[i] = tx
	}
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		for _, tx := range all {
			pickBestObservation(tx)
		}
	}
}
