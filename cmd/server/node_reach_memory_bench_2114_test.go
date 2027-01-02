package main

import (
	"context"
	"fmt"
	"os"
	"sort"
	"strconv"
	"testing"
	"time"
)

// BenchmarkReach2114 times the Reach row selection for a window, from
// the database scan (what master does) and from memory (#2114), on a
// synthetic store: REACH2114_TX transmissions (default 60000) with up to 31
// observations each, spread over 80 hours. It reports the rows found
// (TestReachMemory_ScanHoldsLockPerChunk logs the writer's wait for s.mu).
// REACH2114_DAYS keeps that many days in the database and 7 in memory, at
// 42,000 transmissions a day before the edge (the issue site's rate), which
// the late set's build walks (review 3, F2). no-late-set is a request that
// finds no usable late set and answers by the scan; late-build is one build
// of the set, which the refresher does off the request path (review 4, F4).
// Their ids are negative, below the traffic's, as the ingestor numbers them.
//
//	REACH2114_TX=100000 REACH2114_DAYS=30 go test -run '^$' -bench BenchmarkReach2114 -benchtime 5x
func BenchmarkReach2114(b *testing.B) {
	nTx := 60000
	if v, err := strconv.Atoi(os.Getenv("REACH2114_TX")); err == nil && v > 0 {
		nTx = v
	}
	t0 := time.Now()
	path, now := reach2114Synthetic(b, nTx, 31, 9)
	var pcfg *PacketStoreConfig
	if days, _ := strconv.Atoi(os.Getenv("REACH2114_DAYS")); days > 7 {
		pcfg = &PacketStoreConfig{RetentionHours: 168}
		for _, q := range []string{fmt.Sprintf(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i < %d)
			INSERT INTO transmissions (id, raw_hex, hash, first_seen, route_type, payload_type, payload_version, decoded_json, last_seen)
			SELECT -i, '0100', 'old'||i, strftime('%%Y-%%m-%%dT%%H:%%M:%%SZ', %[2]d-i*86400/42000, 'unixepoch'), 1, 1, 1, '{}', %[2]d-i*86400/42000 FROM n`,
			(days-7)*42000, now.Unix()-168*3600-60), `INSERT INTO observations (id, transmission_id, observer_idx, direction, snr, rssi, path_json, timestamp)
			SELECT id, id, 1, 'rx', 1.0, -90, '[]', last_seen FROM transmissions WHERE id < 0`} {
			if _, err := reach2114Writer(b, path).Exec(q); err != nil {
				b.Fatal(err)
			}
		}
	}
	built := time.Since(t0)
	srv := reach2114Server(b, path, pcfg, nil)
	var nObs int
	srv.db.conn.QueryRow(`SELECT COUNT(*) FROM observations`).Scan(&nObs)
	b.Logf("store: %d transmissions, %d observations (DB built in %v)", len(srv.store.packets), nObs, built.Round(time.Second))

	since := time.Now().Add(-79 * time.Hour).Unix() // all the traffic, inside the proven edge
	ctx := context.Background()
	// Rank the nodes by matching rows: the busiest one and the median one.
	type target struct {
		pk   string
		toks map[string]bool
		rows int
	}
	var ts []target
	for pk, toks := range reach2114Targets(b, srv) {
		rows, _, ok := srv.reachRowsFromMemory(ctx, toks, since)
		if !ok {
			b.Fatal("memory declined")
		}
		ts = append(ts, target{pk, toks, len(rows)})
	}
	sort.Slice(ts, func(i, j int) bool { return ts[i].rows > ts[j].rows })
	for _, tc := range []struct {
		name string
		t    target
	}{{"busiest", ts[0]}, {"median", ts[len(ts)/2]}} {
		b.Run("db/"+tc.name, func(b *testing.B) {
			reachMemoryOff.Store(true)
			defer reachMemoryOff.Store(false)
			for i := 0; i < b.N; i++ {
				if _, _, err := srv.scanReachRows(ctx, tc.t.toks, since); err != nil {
					b.Fatal(err)
				}
			}
			b.ReportMetric(float64(tc.t.rows), "rows")
		})
		b.Run("memory/"+tc.name, func(b *testing.B) {
			for i := 0; i < b.N; i++ {
				if _, _, ok := srv.reachRowsFromMemory(ctx, tc.t.toks, since); !ok {
					b.Fatal("memory declined")
				}
			}
			b.ReportMetric(float64(tc.t.rows), "rows")
		})
		b.Run("no-late-set/"+tc.name, func(b *testing.B) {
			late := srv.reachLate.v.Swap(nil)
			defer srv.reachLate.v.Store(late)
			for i := 0; i < b.N; i++ {
				if _, _, err := srv.scanReachRows(ctx, tc.t.toks, since); err != nil {
					b.Fatal(err)
				}
			}
		})
	}
	b.Run("decline-without-late-set", func(b *testing.B) {
		late := srv.reachLate.v.Swap(nil)
		defer srv.reachLate.v.Store(late)
		for i := 0; i < b.N; i++ {
			if _, _, ok := srv.reachRowsFromMemory(ctx, ts[0].toks, since); ok {
				b.Fatal("memory answered without a late set")
			}
		}
	})
	b.Run("late-build", func(b *testing.B) {
		for i := 0; i < b.N; i++ {
			reach2114Late(b, srv)
		}
	})
}
