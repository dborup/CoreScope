package main

import (
	"fmt"
	"testing"
	"time"
)

// #1502 review F1: a Live replay page by afterId costs the same as the
// offset page it replaces. Both pay the filter and the id sort every
// /api/packets query already does; afterId adds one binary search.
//
//	go test -run '^$' -bench QueryPacketsPage1502 -benchmem
func BenchmarkQueryPacketsPage1502(b *testing.B) {
	const n = 30000
	base := time.Date(2026, 12, 22, 0, 0, 0, 0, time.UTC)
	txs := make([]*StoreTx, n)
	for i := range txs {
		ts := base.Add(time.Duration(i) * 3 * time.Second).Format(time.RFC3339)
		txs[i] = &StoreTx{ID: i + 1, Hash: fmt.Sprintf("%016x", i+1), FirstSeen: ts, LatestSeen: ts}
	}
	store := newChannelTestStore(txs)
	since := base.Add(time.Hour).Format(time.RFC3339)
	for _, c := range []struct {
		name string
		q    PacketQuery
	}{
		{"offset", PacketQuery{Limit: 500, Order: "ASC", Since: since, Offset: 15000}},
		{"afterId", PacketQuery{Limit: 500, Order: "ASC", Since: since, AfterID: 16200}},
	} {
		b.Run(c.name, func(b *testing.B) {
			for i := 0; i < b.N; i++ {
				if r := store.QueryPackets(c.q); len(r.Packets) != 500 {
					b.Fatalf("%d packets", len(r.Packets))
				}
			}
		})
	}
}
