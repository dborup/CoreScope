package main

import (
	"context"
	"database/sql"
	"math/rand"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// A read whose request is cancelled (a page navigates away mid-fetch) must
// not leave its pooled connection on the snapshot it started from. With
// modernc.org/sqlite before v1.40.1, a cancel that landed after the first
// step had produced a row dropped the rows without finalizing the
// statement: the connection went back to the pool inside that read
// transaction and every later query on it read the old WAL snapshot. The
// node page then showed a position removed seconds earlier and the owner's
// change log missed an edit already applied (the 1280x900 cascade of
// test-1018-m2d-clear-only-e2e.js on CI). Through OpenDB itself: mode=ro,
// the 4-connection pool, a writer on its own connection as the ingestor.
func TestCancelledReadsKeepPoolSnapshotsFresh(t *testing.T) {
	path := filepath.Join(t.TempDir(), "cancel.db")
	w, err := sql.Open("sqlite", "file:"+path+"?_pragma=journal_mode(WAL)&_pragma=busy_timeout(5000)")
	if err != nil {
		t.Fatal(err)
	}
	defer w.Close()
	w.SetMaxOpenConns(1)
	if _, err := w.Exec(`CREATE TABLE t (id INTEGER PRIMARY KEY, v INTEGER NOT NULL)`); err != nil {
		t.Fatal(err)
	}
	// Enough rows that a read is still stepping when its cancel lands.
	if _, err := w.Exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 3000)
		INSERT INTO t (id, v) SELECT i, 0 FROM n`); err != nil {
		t.Fatal(err)
	}
	db, err := OpenDB(path)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()

	var committed atomic.Int64 // the last value the writer committed
	stop := make(chan struct{})
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		for v := int64(1); ; v++ {
			select {
			case <-stop:
				return
			default:
			}
			if _, err := w.Exec(`UPDATE t SET v = ? WHERE id = 1`, v); err == nil {
				committed.Store(v)
			}
			time.Sleep(2 * time.Millisecond)
		}
	}()

	var checks, stale, worst atomic.Int64
	deadline := time.Now().Add(2 * time.Second)
	for g := 0; g < 8; g++ {
		wg.Add(1)
		go func(seed int64) {
			defer wg.Done()
			rnd := rand.New(rand.NewSource(seed))
			for time.Now().Before(deadline) {
				// A read cancelled at a random moment, as by a client that
				// went away.
				ctx, cancel := context.WithCancel(context.Background())
				timer := time.AfterFunc(time.Duration(rnd.Intn(300))*time.Microsecond, cancel)
				if rows, err := db.conn.QueryContext(ctx, `SELECT id, v FROM t`); err == nil {
					for rows.Next() {
					}
					rows.Close()
				}
				timer.Stop()
				cancel()
				// A new read sees at least what was committed before it began.
				want := committed.Load()
				var got int64
				if err := db.conn.QueryRow(`SELECT v FROM t WHERE id = 1`).Scan(&got); err != nil {
					continue
				}
				checks.Add(1)
				if got < want {
					stale.Add(1)
					if lag := want - got; lag > worst.Load() {
						worst.Store(lag)
					}
				}
			}
		}(int64(g))
	}
	time.Sleep(time.Until(deadline))
	close(stop)
	wg.Wait()
	if checks.Load() == 0 {
		t.Fatal("no read completed")
	}
	if n := stale.Load(); n > 0 {
		t.Fatalf("%d of %d reads saw an old snapshot (up to %d commits behind): a cancelled read left its connection in a read transaction",
			n, checks.Load(), worst.Load())
	}
}
