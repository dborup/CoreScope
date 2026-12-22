package main

// The runner the daily snapshots share: network_daily (#1038 M1,
// network_daily.go) and observer_daily (#1397 M5, observer_daily.go). Each
// writes one row set per closed UTC day and records the day in its own
// *_days table; a run computes every closed day of the window that has no
// such row, newest first, so the first run is the backfill and a run after
// downtime catches up the days it missed.

import (
	"context"
	"database/sql"
	"log"
	"sync"
	"time"

	"github.com/meshcore-analyzer/channelregistry/ownertrend"
)

// DailyRunResult reports one run of a daily snapshot.
type DailyRunResult struct {
	Days       int           // days written
	Backfilled int           // of them, marked backfilled
	Empty      int           // days without an observation, left unwritten
	KnownEmpty int           // days an earlier run of this process found empty, not scanned
	Rows       int           // rows written
	MaxHold    time.Duration // longest write transaction
	MaxRead    time.Duration // longest single observation read (it holds the one connection)
}

// emptyDays is the closed days a snapshot found without any observation
// (#1038 F3): day key → struct{}, pruned to the run's window. Kept for the
// process only, so a restart looks at them once more.
type emptyDays struct {
	mu   sync.Mutex
	days map[string]struct{}
}

// since drops the remembered days before oldest (a day key), so the set
// never outgrows the window, and returns a copy of the rest.
func (e *emptyDays) since(oldest string) map[string]struct{} {
	e.mu.Lock()
	defer e.mu.Unlock()
	out := make(map[string]struct{}, len(e.days))
	for d := range e.days {
		if d < oldest {
			delete(e.days, d)
			continue
		}
		out[d] = struct{}{}
	}
	return out
}

// mark remembers a closed day without observations.
func (e *emptyDays) mark(day string) {
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.days == nil {
		e.days = map[string]struct{}{}
	}
	e.days[day] = struct{}{}
}

// closedDayWindow is the oldest day a run at nowMs considers (UTC midnight,
// ms), and false when there is nothing to consider: the first day the packet
// retention has not cut into, or without a retention the oldest
// observation's day; at most maxDays back from yesterday.
func (s *Store) closedDayWindow(ctx context.Context, nowMs int64, packetDays, maxDays int) (int64, bool, error) {
	yesterday := ownertrend.DayStart(nowMs) - ownertrend.DayMs
	oldest := yesterday - int64(maxDays-1)*ownertrend.DayMs
	if packetDays > 0 {
		oldest = max(oldest, ownertrend.DayStart(nowMs-int64(packetDays)*ownertrend.DayMs)+ownertrend.DayMs)
	} else {
		var minTs sql.NullInt64
		if err := s.db.QueryRowContext(ctx, `SELECT MIN(timestamp) FROM observations`).Scan(&minTs); err != nil {
			return 0, false, err
		}
		if !minTs.Valid {
			return 0, false, nil
		}
		oldest = max(oldest, ownertrend.DayStart(minTs.Int64*1000))
	}
	return oldest, oldest <= yesterday, nil
}

// pendingDays is the days of [oldest, yesterday] (UTC midnights, ms) without
// a row in daysTable that empty does not remember, newest first, and how many
// were skipped as known empty.
func (s *Store) pendingDays(ctx context.Context, daysTable string, oldest, yesterday int64, empty *emptyDays) ([]int64, int, error) {
	done := map[string]bool{}
	rows, err := s.db.QueryContext(ctx, `SELECT day FROM `+daysTable+` WHERE day >= ?`, ownertrend.DayKey(oldest))
	if err != nil {
		return nil, 0, err
	}
	for rows.Next() {
		var d string
		if err := rows.Scan(&d); err != nil {
			rows.Close()
			return nil, 0, err
		}
		done[d] = true
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, 0, err
	}
	known := empty.since(ownertrend.DayKey(oldest))
	var todo []int64
	knownEmpty := 0
	for d := yesterday; d >= oldest; d -= ownertrend.DayMs {
		key := ownertrend.DayKey(d)
		if done[key] {
			continue
		}
		if _, ok := known[key]; ok {
			knownEmpty++
			continue
		}
		todo = append(todo, d)
	}
	return todo, knownEmpty, nil
}

// pauseBetweenDays waits pause, so a backfill leaves the shared connection
// to ingest after a day that held the writer; false when ctx ends first.
func pauseBetweenDays(ctx context.Context, pause time.Duration) bool {
	select {
	case <-ctx.Done():
		return false
	case <-time.After(pause):
		return true
	}
}

// startDailyLoop runs run once after after is closed (the startup retention
// pass, so a run never computes a day that pass is about to cut), then every
// interval. The returned stop function cancels a run in progress and waits
// for it.
func startDailyLoop(component string, interval time.Duration, after <-chan struct{}, run func(ctx context.Context, now time.Time)) func() {
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		defer close(done)
		defer func() {
			if r := recover(); r != nil {
				log.Printf("[%s] panic recovered: %v", component, r)
			}
		}()
		select {
		case <-ctx.Done():
			return
		case <-after:
		}
		ticker := time.NewTicker(interval)
		defer ticker.Stop()
		for {
			run(ctx, time.Now())
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
			}
		}
	}()
	return func() {
		cancel()
		<-done
	}
}

// logDailyRun logs a run that wrote a day, or failed.
func logDailyRun(ctx context.Context, component string, start time.Time, res DailyRunResult, err error) {
	if err != nil && ctx.Err() == nil {
		log.Printf("[%s] error: %v", component, err)
	} else if res.Days > 0 {
		log.Printf("[%s] %d day(s) written (%d backfilled, %d rows), %d without observations, max write hold %s, max read %s, in %s",
			component, res.Days, res.Backfilled, res.Rows, res.Empty, res.MaxHold.Round(time.Microsecond),
			res.MaxRead.Round(time.Microsecond), time.Since(start).Round(time.Millisecond))
	}
}
