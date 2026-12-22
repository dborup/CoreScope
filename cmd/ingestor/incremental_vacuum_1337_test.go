package main

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func vacuumFixture1337(tb testing.TB, count int) *Store {
	return vacuumFixturePattern1337(tb, count, false)
}

func vacuumFixturePattern1337(tb testing.TB, count int, fragmented bool) *Store {
	tb.Helper()
	db, err := sql.Open("sqlite", filepath.Join(tb.TempDir(), "vacuum.db"))
	if err != nil {
		tb.Fatal(err)
	}
	db.SetMaxOpenConns(1)
	tb.Cleanup(func() { db.Close() })
	for _, q := range []string{"PRAGMA auto_vacuum=INCREMENTAL", "PRAGMA journal_mode=WAL", "PRAGMA busy_timeout=1000", "CREATE TABLE vacuum_test(id INTEGER PRIMARY KEY, payload BLOB)", "CREATE TABLE ingest_probe(id INTEGER PRIMARY KEY)"} {
		if _, err = db.Exec(q); err != nil {
			tb.Fatal(err)
		}
	}
	if _, err = db.Exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<?) INSERT INTO vacuum_test SELECT i,zeroblob(4000) FROM n`, count); err != nil {
		tb.Fatal(err)
	}
	deleteSQL := "DELETE FROM vacuum_test"
	if fragmented {
		deleteSQL += " WHERE id % 2 = 0"
	}
	if _, err = db.Exec(deleteSQL); err != nil {
		tb.Fatal(err)
	}
	return &Store{db: db}
}

func TestIncrementalVacuumBatchesYieldAndCoalesce1337(t *testing.T) {
	s := vacuumFixture1337(t, 2000)
	before := vacuumFree1337(t, s)
	calls := 0
	r, err := s.runIncrementalVacuum(context.Background(), 700, func(freed int) {
		calls++
		if freed > incrementalVacuumBatchPages {
			t.Fatalf("batch %d exceeds cap", freed)
		}
		duplicate, e := s.runIncrementalVacuum(context.Background(), 50, nil)
		if e != nil || !duplicate.Skipped {
			t.Fatal("overlapping maintenance was not coalesced")
		}
		done := make(chan error, 1)
		go func() { _, e := s.WriterExec("ingest", "INSERT INTO ingest_probe DEFAULT VALUES"); done <- e }()
		select {
		case e := <-done:
			if e != nil {
				t.Fatal(e)
			}
		case <-time.After(2 * time.Second):
			t.Fatal("ingest blocked between vacuum batches")
		}
	})
	if err != nil {
		t.Fatal(err)
	}
	if r.Freed != 700 || r.Batches != 3 || calls != 3 || before-vacuumFree1337(t, s) != 700 {
		t.Fatalf("incorrect batch result %+v calls%d", r, calls)
	}
	if r.MaxWriterHold <= 0 {
		t.Fatal("no writer timing")
	}
}

func TestIncrementalVacuumCancellationErrorsAndNoops1337(t *testing.T) {
	s := vacuumFixture1337(t, 2000)
	ctx, cancel := context.WithCancel(context.Background())
	r, err := s.runIncrementalVacuum(ctx, 700, func(int) { cancel() })
	if !errors.Is(err, context.Canceled) || r.Freed != 256 || r.Batches != 1 {
		t.Fatalf("cancel %+v %v", r, err)
	}
	if _, err := s.WriterExec("ingest", "INSERT INTO ingest_probe DEFAULT VALUES"); err != nil {
		t.Fatal(err)
	}
	for _, n := range []int{0, -1} {
		r, e := s.runIncrementalVacuum(context.Background(), n, nil)
		if e != nil || r.Freed != 0 || r.Batches != 0 {
			t.Fatalf("nonpositive %+v %v", r, e)
		}
	}
	r, err = s.runIncrementalVacuum(context.Background(), 10000, nil)
	if err != nil || vacuumFree1337(t, s) != 0 {
		t.Fatalf("exhaustion %+v %v", r, err)
	}
	r, err = s.runIncrementalVacuum(context.Background(), 10, nil)
	if err != nil || r.Freed != 0 || r.Batches != 1 {
		t.Fatalf("empty %+v %v", r, err)
	}
	s.db.Close()
	if _, err = s.runIncrementalVacuum(context.Background(), 10, nil); err == nil {
		t.Fatal("closed database error swallowed")
	}
	if !writerMu.TryLock() {
		t.Fatal("error leaked writer lock")
	}
	writerMu.Unlock()
}

func TestIncrementalVacuumNoneAndReadonly1337(t *testing.T) {
	db, err := sql.Open("sqlite", filepath.Join(t.TempDir(), "none.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if _, err = db.Exec("CREATE TABLE x(x)"); err != nil {
		t.Fatal(err)
	}
	s := &Store{db: db}
	r, err := s.runIncrementalVacuum(context.Background(), 10, nil)
	if err != nil || r.Freed != 0 || r.Batches != 1 {
		t.Fatalf("NONE %+v %v", r, err)
	}
	live := vacuumFixture1337(t, 2000)
	var file string
	if err := live.db.QueryRow("SELECT file FROM pragma_database_list WHERE name='main'").Scan(&file); err != nil {
		t.Fatal(err)
	}
	ro, err := sql.Open("sqlite", "file:"+file+"?mode=ro")
	if err != nil {
		t.Fatal(err)
	}
	defer ro.Close()
	s = &Store{db: ro}
	r, err = s.runIncrementalVacuum(context.Background(), 10, nil)
	if err == nil || r.Freed != 0 {
		t.Fatalf("read-only iteration error swallowed %+v %v", r, err)
	}
	if !writerMu.TryLock() {
		t.Fatal("iteration error leaked writer lock")
	}
	writerMu.Unlock()
	if _, err = live.WriterExec("ingest", "INSERT INTO ingest_probe DEFAULT VALUES"); err != nil {
		t.Fatal(err)
	}
}

func BenchmarkIncrementalVacuum100KPages1337(b *testing.B) {
	for _, fragmented := range []bool{false, true} {
		name := "tail"
		if fragmented {
			name = "fragmented"
		}
		b.Run(name, func(b *testing.B) { benchmarkVacuum100K1337(b, fragmented) })
	}
}

func benchmarkVacuum100K1337(b *testing.B, fragmented bool) {
	for i := 0; i < b.N; i++ {
		b.StopTimer()
		count := 105000
		if fragmented {
			count = 210000
		}
		s := vacuumFixturePattern1337(b, count, fragmented)
		if _, err := s.db.Exec("PRAGMA wal_checkpoint(TRUNCATE)"); err != nil {
			b.Fatal(err)
		}
		var path string
		if err := s.db.QueryRow("SELECT file FROM pragma_database_list WHERE name='main'").Scan(&path); err != nil {
			b.Fatal(err)
		}
		beforeFile, err := os.Stat(path)
		if err != nil {
			b.Fatal(err)
		}
		before := vacuumFree1337(b, s)
		if before < 100000 {
			b.Fatalf("only%d freepages", before)
		}
		b.StartTimer()
		start := time.Now()
		r, err := s.runIncrementalVacuum(context.Background(), 100000, nil)
		elapsed := time.Since(start)
		b.StopTimer()
		if err != nil || r.Freed != 100000 {
			b.Fatalf("%+v %v", r, err)
		}
		// Physical main-file shrinkage is checked only after this explicit LOCAL
		// test checkpoint, not claimed as immediate production vacuum behavior.
		if _, err = s.db.Exec("PRAGMA wal_checkpoint(TRUNCATE)"); err != nil {
			b.Fatal(err)
		}
		afterFile, err := os.Stat(path)
		if err != nil {
			b.Fatal(err)
		}
		b.ReportMetric(float64(r.MaxWriterHold.Microseconds()), "max-writer-us")
		b.ReportMetric(float64(beforeFile.Size()-afterFile.Size()), "main-file-size-delta-bytes")
		b.ReportMetric(float64(r.Batches), "batches")
		b.Logf("%s", fmt.Sprintf("freed=%d batches=%d total=%s maxWriterHold=%s freelist=%d->%d", r.Freed, r.Batches, elapsed, r.MaxWriterHold, before, vacuumFree1337(b, s)))
	}
}
func vacuumFree1337(tb testing.TB, s *Store) int {
	tb.Helper()
	var n int
	if err := s.db.QueryRow("PRAGMA freelist_count").Scan(&n); err != nil {
		tb.Fatal(err)
	}
	return n
}
func TestIncrementalVacuumDrainsRequestedPages1337(t *testing.T) {
	s := vacuumFixture1337(t, 2000)
	before := vacuumFree1337(t, s)
	if before < 100 {
		t.Fatal("fixture did not create free pages")
	}
	s.RunIncrementalVacuum(50)
	if got := before - vacuumFree1337(t, s); got != 50 {
		t.Fatalf("freed %d pages, want50", got)
	}
}
