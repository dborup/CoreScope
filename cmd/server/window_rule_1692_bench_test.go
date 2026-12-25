package main

import (
	"os"
	"strconv"
	"testing"
	"time"
)

// #1692 measurement harness. Nothing here runs in the normal suite:
//
//	CORESCOPE_1692_DB=/path/f.db [CORESCOPE_1692_TX=100000] go test -run '^$' -bench WindowRule1692 -benchtime 20x
//
// writes the #1365 fixture (build1365Realistic: 7 days, observations up to
// 120 s after the first one) when the file is missing, loads all of it and
// times the Packets page's windows, flat and grouped, from memory (what the
// live page reads) and from SQLite (what a window reaching evicted or not
// loaded packets reads). The total metric is the number of packets in the
// window.
func BenchmarkWindowRule1692(b *testing.B) {
	path := os.Getenv("CORESCOPE_1692_DB")
	if path == "" {
		b.Skip("set CORESCOPE_1692_DB to a fixture path (written when missing)")
	}
	if _, err := os.Stat(path); err != nil {
		n, _ := strconv.Atoi(os.Getenv("CORESCOPE_1692_TX"))
		if n <= 0 {
			n = 100000
		}
		build1365Realistic(b, path, n)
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
	s.mu.RLock()
	loaded := len(s.packets)
	// Windows end at the newest packet, so an older fixture gives the
	// same numbers as a fresh one.
	now, err := time.Parse(time.RFC3339, s.packets[loaded-1].FirstSeen)
	s.mu.RUnlock()
	if err != nil {
		b.Fatal(err)
	}
	b.Logf("store: %d transmissions loaded", loaded)

	dropCache := func() {
		s.groupedCacheMu.Lock()
		s.groupedCacheTxs = nil
		s.groupedCacheMu.Unlock()
	}
	sqlite := func(fn func(PacketQuery) (*PacketResult, error)) func(PacketQuery) *PacketResult {
		return func(q PacketQuery) *PacketResult {
			r, err := fn(q)
			if err != nil {
				b.Fatal(err)
			}
			return r
		}
	}
	sources := []struct {
		name string
		fn   func(PacketQuery) *PacketResult
	}{
		{"memory/flat", func(q PacketQuery) *PacketResult { return s.queryPacketsInMemory(q, false) }},
		{"memory/grouped", func(q PacketQuery) *PacketResult { dropCache(); return s.queryGroupedInMemory(q, false) }},
		{"sqlite/flat", sqlite(db.QueryPackets)},
		{"sqlite/grouped", sqlite(db.QueryGroupedPackets)},
	}
	for _, w := range []struct {
		name string
		d    time.Duration
	}{{"15m", 15 * time.Minute}, {"1h", time.Hour}, {"3h", 3 * time.Hour}, {"24h", 24 * time.Hour}} {
		q := PacketQuery{Since: now.Add(-w.d).Format(time.RFC3339), Limit: 50, Order: "DESC"}
		for _, src := range sources {
			b.Run(src.name+"/"+w.name, func(b *testing.B) {
				var total int
				for i := 0; i < b.N; i++ {
					total = src.fn(q).Total
				}
				b.ReportMetric(float64(total), "total")
			})
		}
	}
}
