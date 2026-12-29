package main

import (
	"fmt"
	"math/rand"
	"slices"
	"testing"
	"time"
)

// #1804 M3 performance: the repeaters of each transmission on a store that
// holds one synthetic week. All data is made up.

// rbAirStore is the synthetic week of rbSynthWeekTx as a store: every
// message heard by 2 to 4 observers within 15 s of its first observation,
// stored in time order, with 0 to 8 distinct repeaters in the resolved-path
// index (the index Relay Airtime Share reads).
func rbAirStore(seed int64) (*PacketStore, []*StoreTx) {
	txs, firsts := rbSynthWeekTx(seed)
	rng := rand.New(rand.NewSource(seed + 1))
	type heard struct {
		tx *StoreTx
		at int64
	}
	var all []heard
	for i, tx := range txs {
		tx.ID = i + 1
		tx.FirstSeen = time.Unix(0, firsts[i]).UTC().Format(time.RFC3339)
		for k, n := 0, 2+rng.Intn(3); k < n; k++ {
			at := firsts[i]
			if k > 0 {
				at += int64(rng.Intn(15000)) * int64(time.Millisecond)
			}
			all = append(all, heard{tx, at})
		}
	}
	slices.SortStableFunc(all, func(a, b heard) int { return int(a.at - b.at) })
	store := newRelayAirtimeShareTestStore(txs)
	for i, x := range all {
		o := &StoreObs{ID: i + 1, TransmissionID: x.tx.ID, Timestamp: time.Unix(0, x.at).UTC().Format(time.RFC3339)}
		x.tx.Observations = append(x.tx.Observations, o)
		store.byObsID[o.ID] = o
		store.maxObsID = o.ID
	}
	for _, tx := range txs {
		pks := make([]string, rng.Intn(9))
		for k := range pks {
			pks[k] = fmt.Sprintf("r%03d", rng.Intn(400))
		}
		store.addToResolvedPubkeyIndex(tx.ID, pks)
	}
	return store, txs
}

// BenchmarkBotsRepeaterCount7d1804: on a store holding one week (16,400
// channel messages, about 49,000 observations):
//   - count: the repeater count of every channel message, as the
//     automatic-senders worker's rebuild reads it, under one read lock;
//   - rebuildRecords: the rebuild's whole copy of the stored GRP_TXT
//     observations (asRebuildRecords), the count included.
func BenchmarkBotsRepeaterCount7d1804(b *testing.B) {
	store, txs := rbAirStore(1)
	b.Run("count", func(b *testing.B) {
		b.ReportAllocs()
		sum := 0
		for i := 0; i < b.N; i++ {
			store.mu.RLock()
			for _, tx := range store.byPayloadType[PayloadGRP_TXT] {
				sum += store.distinctRelayCount(tx)
			}
			store.mu.RUnlock()
		}
		b.ReportMetric(float64(len(txs)), "transmissions")
		if sum < 0 {
			b.Fatal(sum)
		}
	})
	b.Run("rebuildRecords", func(b *testing.B) {
		b.ReportAllocs()
		n := 0
		for i := 0; i < b.N; i++ {
			n = len(store.asRebuildRecords())
		}
		b.ReportMetric(float64(n), "observations")
	})
}
