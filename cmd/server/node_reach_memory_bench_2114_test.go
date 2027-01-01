package main

import (
	"context"
	"os"
	"sort"
	"strconv"
	"sync"
	"testing"
	"time"
)

// BenchmarkReach2114 times the Reach row selection for a 7-day window, from
// the database scan (what master does) and from memory (#2114), on a
// synthetic store: REACH2114_TX transmissions (default 60000) with up to 31
// observations each, spread over 80 hours. It reports the rows found and,
// with a concurrent writer, the longest wait of that writer for s.mu.
//
//	REACH2114_TX=100000 go test -run '^$' -bench BenchmarkReach2114 -benchtime 5x
func BenchmarkReach2114(b *testing.B) {
	nTx := 60000
	if v, err := strconv.Atoi(os.Getenv("REACH2114_TX")); err == nil && v > 0 {
		nTx = v
	}
	t0 := time.Now()
	path, now := reach2114SyntheticObs(b, nTx, 31, 9)
	built := time.Since(t0)
	srv := reach2114Server(b, path, nil, nil)
	var nObs int
	srv.db.conn.QueryRow(`SELECT COUNT(*) FROM observations`).Scan(&nObs)
	b.Logf("store: %d transmissions, %d observations (DB built in %v)", len(srv.store.packets), nObs, built.Round(time.Second))

	since := now.Add(-7 * 24 * time.Hour).Unix()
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
		// The same with a writer taking s.mu every 100 µs: how long it
		// waits is how long one chunk holds the read lock.
		b.Run("memory+writer/"+tc.name, func(b *testing.B) {
			stop := make(chan struct{})
			var wg sync.WaitGroup
			var maxWait time.Duration
			wg.Add(1)
			go func() {
				defer wg.Done()
				for {
					select {
					case <-stop:
						return
					default:
					}
					w0 := time.Now()
					srv.store.mu.Lock()
					d := time.Since(w0)
					srv.store.mu.Unlock()
					maxWait = max(maxWait, d)
					time.Sleep(100 * time.Microsecond)
				}
			}()
			for i := 0; i < b.N; i++ {
				if _, _, ok := srv.reachRowsFromMemory(ctx, tc.t.toks, since); !ok {
					b.Fatal("memory declined")
				}
			}
			close(stop)
			wg.Wait()
			b.ReportMetric(float64(tc.t.rows), "rows")
			b.ReportMetric(float64(maxWait.Microseconds()), "max-writer-wait-µs")
		})
	}
}
