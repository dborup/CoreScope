package main

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"log"
	"time"
)

// Internal safety bounds, not new operator settings. The existing configured
// page count remains the total budget. A pause releases both writerMu and the
// one SQLite connection so queued ingest can run between batches.
const incrementalVacuumBatchPages = 256
const incrementalVacuumYield = 5 * time.Millisecond

type incrementalVacuumResult struct {
	Freed, Batches int
	MaxWriterHold  time.Duration
	Skipped        bool
}

// RunIncrementalVacuumContext performs only incremental work; it neither
// changes auto_vacuum mode nor checkpoints the WAL. SQLite page reclamation
// does not imply immediate main-file shrinkage while WAL readers are active.
func (s *Store) RunIncrementalVacuumContext(ctx context.Context, pages int) {
	start := time.Now()
	r, err := s.runIncrementalVacuum(ctx, pages, nil)
	if r.Skipped {
		log.Print("[vacuum] skipped: another incremental vacuum is running")
		return
	}
	log.Printf("[vacuum] incremental pages_freed=%d batches=%d max_writer_hold=%s elapsed=%s error=%v", r.Freed, r.Batches, r.MaxWriterHold, time.Since(start), err)
}

// afterBatch is a test seam, called only after COMMIT and releasing writerMu.
// Nonpositive budgets are no-ops, never SQLite's unbounded vacuum(0).
func (s *Store) runIncrementalVacuum(ctx context.Context, pages int, afterBatch func(int)) (r incrementalVacuumResult, err error) {
	if pages <= 0 {
		return r, nil
	}
	if !s.vacuumMu.TryLock() {
		r.Skipped = true
		return r, nil
	}
	defer s.vacuumMu.Unlock()
	for r.Freed < pages {
		if err = ctx.Err(); err != nil {
			return r, err
		}
		budget := min(incrementalVacuumBatchPages, pages-r.Freed)
		freed := 0
		hold, e := s.timedWriterTx(ctx, "vacuum", func(tx *sql.Tx) error {
			var before, after int
			if e := tx.QueryRowContext(ctx, "PRAGMA freelist_count").Scan(&before); e != nil {
				return e
			}
			rows, e := tx.QueryContext(ctx, fmt.Sprintf("PRAGMA incremental_vacuum(%d)", budget))
			if e != nil {
				return e
			}
			// Exec steps modernc's statement only once. Drain every result row so
			// SQLite completes this bounded statement, and release its cursor before
			// inspecting the result or committing the transaction.
			for rows.Next() {
			}
			if e = errors.Join(rows.Err(), rows.Close()); e != nil {
				return e
			}
			if e = tx.QueryRowContext(ctx, "PRAGMA freelist_count").Scan(&after); e != nil {
				return e
			}
			freed = before - after
			if freed < 0 || freed > budget {
				return fmt.Errorf("incremental vacuum freed %d pages outside budget %d", freed, budget)
			}
			return nil
		})
		r.MaxWriterHold = max(r.MaxWriterHold, hold)
		if e != nil {
			return r, e
		}
		r.Batches++
		r.Freed += freed
		if afterBatch != nil {
			afterBatch(freed)
		}
		if freed < budget || r.Freed == pages {
			return r, nil
		}
		timer := time.NewTimer(incrementalVacuumYield)
		select {
		case <-ctx.Done():
			timer.Stop()
			return r, ctx.Err()
		case <-timer.C:
		}
	}
	return r, nil
}
