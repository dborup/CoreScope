package main

import (
	"fmt"
	"testing"
)

func BenchmarkNodeLifetimeUpsert1366(b *testing.B) {
	for _, mode := range []string{"active", "fresh", "return"} {
		for _, archiveRows := range []int{1000, 10000} {
			b.Run(fmt.Sprintf("%s/archive=%d", mode, archiveRows), func(b *testing.B) {
				// Use -benchtime=100x for reproducible before/after inputs, not
				// adaptive calibration that changes the archive/table sizes.
				if b.N > 1000 {
					b.Skip("bounded setup: use -benchtime=100x")
				}
				s := newTestStore(b)
				s.WaitForAsyncMigrations()
				tx, err := s.db.Begin()
				if err != nil {
					b.Fatal(err)
				}
				defer tx.Rollback()
				for i := 0; i < archiveRows; i++ {
					if _, err := tx.Exec(`INSERT INTO inactive_nodes(public_key,first_seen,advert_count) VALUES (?, '2018-01-01T00:00:00Z', 123)`, fmt.Sprintf("background-%d", i)); err != nil {
						b.Fatal(err)
					}
				}
				// A common hot path is an active node whose old archive remains.
				if _, err := tx.Exec(`INSERT INTO inactive_nodes(public_key,first_seen,advert_count) VALUES ('active', '2018-01-01T00:00:00Z', 123)`); err != nil {
					b.Fatal(err)
				}
				keys := make([]string, b.N)
				for i := range keys {
					keys[i] = fmt.Sprintf("node-%d", i)
					if mode == "active" {
						keys[i] = "active"
					}
					if mode == "return" {
						if _, err := tx.Exec(`INSERT INTO inactive_nodes(public_key,first_seen,advert_count) VALUES (?, '2018-01-01T00:00:00Z', 123)`, keys[i]); err != nil {
							b.Fatal(err)
						}
					}
				}
				if err := tx.Commit(); err != nil {
					b.Fatal(err)
				}
				if mode == "active" {
					if err := s.UpsertNode("active", "Node", "repeater", nil, nil, "2026-01-01T00:00:00Z"); err != nil {
						b.Fatal(err)
					}
				}
				b.ReportAllocs()
				b.ResetTimer()
				for _, key := range keys {
					if err := s.UpsertNode(key, "Node", "repeater", nil, nil, "2026-01-01T00:00:00Z"); err != nil {
						b.Fatal(err)
					}
				}
			})
		}
	}
}
