package main

// #1397 M5: the daily per-observer summary. After each UTC day closes the
// ingestor writes observer_daily: per observer that reported that day, how
// many observations it reported, how many carried the firmware's packet
// score, the median SNR, how often a weak packet scored 1000, the median
// margin at the network SF and the median threshold its radio scored with
// (inferred from the score), with its spread.
// The packets go after retention.packetDays; these rows stay, so the score
// history of an observer outlives them. The server only reads them
// (GET /api/observers/{id}/daily, GET /api/observers/daily). The plan is in
// #1397.
//
// What a row holds (dbschema.EnsureObserverDaily has the columns):
//   - the observer is the observation's observer_idx, keyed by its observers
//     row's id in lower case; an observation without one, or whose observers
//     row is gone, counts nowhere;
//   - an SNR outside +-observerDailyMaxAbsSNR dB counts as missing: ingest
//     stores what the observer sent, and one absurd number must not overflow
//     a median or stop the day's write;
//   - observations is the day's count; scored those with a score; the SNR
//     median is over those with an SNR;
//   - low_snr_count is those with a score and an SNR below 0 dB, and
//     low_snr_score_1000 those of them with a score of 1000. An observer
//     whose software fills in 1000 on every packet (meshcore-ha, #1397 M0
//     addendum) has the two equal; a radio at SF8 cannot score 1000 below
//     0 dB. A radio scoring as if at SF10 or above can, on a short frame just
//     below 0 dB, so read the share, not a single hit;
//   - the margin is SNR - threshold[sf] (firmware snr_threshold[]), sf being
//     the network's (config analytics.loraPreset.sf, the server's preset;
//     lora.DefaultSF without one) and stored with the row, so a later change
//     of the preset does not rewrite history. No length penalty, no score:
//     it is the radio-independent link margin;
//   - the inferred threshold is lora.InferThreshold over the observations
//     with an SNR, 0 < score < 1000 and a frame (observations.raw_hex, the
//     bytes this observer received) whose length penalty is above 0.05. A
//     radio scoring at the network SF lands at its threshold (-10 dB at
//     SF8); an LR11x0 radio, which scores as if at SF10, at -15 dB. The
//     spread is the interquartile range; an SNR the observer reports as a
//     whole number widens it (lora.InferThreshold). Medians and quartiles are linear
//     interpolations, rounded to 0.01 dB.
//
// When: the runner the daily network snapshot uses (daily_runner.go): at
// start-up after the retention pass and then hourly, every closed UTC day
// inside the packet retention (without one, from the oldest observation, at
// most observerDailyMaxDays back) without an observer_daily_days row. The
// first run is the backfill; a run after downtime catches up the days it
// missed; a day computed later than the day after it closed is marked
// backfilled. A day without observations is left unwritten and remembered
// for the process. A rewrite of a day replaces its rows, so a rerun is
// idempotent.
//
// Limit: a day is the day the ingestor stored the observation (#1370), not
// the observer's receive time. A buffer that an offline observer delivers
// late counts on the day it arrives. A written day is therefore complete, and
// nothing rebuilds one that has its observer_daily_days row.
//
// Cost (TestObserverDailyTiming1397 and BenchmarkSummariseObserverDay1397
// measure it): the observers table is read once per run. A day reads its
// observations in 144 ten-minute range scans over idx_observations_timestamp
// (four narrow columns, no join), on the shared connection without
// writerMu and outside every Store lock; each row is a map lookup and at
// most two appends, so the pass is O(observations of the day). The medians
// sort each observer's samples once. The write is one WriterTx per day: a
// range delete and one insert per observer that reported, so the write lock
// is held for milliseconds; the backfill pauses between days.
//
// Config for the customizer later (AGENTS.md rule 8): none of its own; the
// backfill cap and the pause are constants, the SF is the analytics preset's.

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"math"
	"slices"
	"time"

	"github.com/meshcore-analyzer/channelregistry/ownertrend"
	"github.com/meshcore-analyzer/lora"
)

const observerDailyComponent = "observer-daily"

// observerDailyMaxDays bounds how far back a run computes days when packet
// retention is off.
const observerDailyMaxDays = 400

// observerDailyMaxObservers bounds the read of the observers table.
const observerDailyMaxObservers = 100000

// observerDailyMaxAbsSNR is the largest SNR magnitude, in dB, the summary
// believes. LoRa radios report about -30 to +20.
const observerDailyMaxAbsSNR = 100

// observerDailySliceSec is the span of one observation read: each read
// holds the ingestor's one connection, so it is kept to about 2,000 rows at
// 300,000 observations a day (TestObserverDailyTiming1397: about 50 ms).
const observerDailySliceSec = 600

// observerDailyPause is the pause between two days of one run, so a backfill
// leaves the shared connection to ingest. A variable for tests.
var observerDailyPause = 200 * time.Millisecond

// observerDailyConfig is what the summary needs from config.json.
type observerDailyConfig struct {
	packetDays int
	sf         int // the network SF of the margin
}

func newObserverDailyConfig(cfg *Config) observerDailyConfig {
	return observerDailyConfig{packetDays: cfg.PacketDaysOrZero(), sf: cfg.NetworkSF()}
}

// odAcc is one observer's samples of a day.
type odAcc struct {
	observations, scored int
	lowSNR, lowSNR1000   int // scored with SNR < 0 dB; of them, score 1000
	snr, threshold       []float64
}

// observerDayRow is one observer_daily row.
type observerDayRow struct {
	observerID                                    string
	observations, scored, snrCount, thrCount      int
	lowSNR, lowSNR1000                            int
	snrMedian, marginMedian, thrMedian, thrSpread sql.NullFloat64
}

// loadObserverKeys maps observers.rowid (observations.observer_idx) to the
// observer's id in lower case.
func (s *Store) loadObserverKeys(ctx context.Context) (map[int64]string, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT rowid, lower(trim(id)) FROM observers WHERE trim(COALESCE(id, '')) != '' LIMIT ?`, observerDailyMaxObservers)
	if err != nil {
		return nil, fmt.Errorf("observer daily observers: %w", err)
	}
	defer rows.Close()
	keys := map[int64]string{}
	for rows.Next() {
		var rowid int64
		var id string
		if err := rows.Scan(&rowid, &id); err != nil {
			return nil, err
		}
		keys[rowid] = id
	}
	return keys, rows.Err()
}

// scanObserverDay reads the observations of the day starting at dayStart
// (UTC midnight, ms) in observerDailySliceSec range scans and collects each
// observer's samples. It returns the samples by observer id, the day's
// observation count (with or without an observer) and the longest read.
func (s *Store) scanObserverDay(ctx context.Context, dayStart int64, keys map[int64]string) (map[string]*odAcc, int, time.Duration, error) {
	accs := map[string]*odAcc{}
	total := 0
	var maxRead time.Duration
	first := dayStart / 1000
	// One index probe skips a day without observations (most of a long
	// window without retention) instead of its 144 reads.
	var one int
	err := s.db.QueryRowContext(ctx, `SELECT 1 FROM observations WHERE timestamp >= ? AND timestamp < ? LIMIT 1`, first, first+86400).Scan(&one)
	if errors.Is(err, sql.ErrNoRows) {
		return accs, 0, 0, nil
	}
	if err != nil {
		return nil, 0, 0, fmt.Errorf("observer daily probe: %w", err)
	}
	for from := first; from < first+86400; from += observerDailySliceSec {
		if err := ctx.Err(); err != nil {
			return nil, 0, 0, err
		}
		readStart := time.Now()
		rows, err := s.db.QueryContext(ctx, `SELECT observer_idx, snr, rssi, direction, score, length(raw_hex)
			FROM observations WHERE timestamp >= ? AND timestamp < ?`, from, from+observerDailySliceSec)
		if err != nil {
			return nil, 0, 0, fmt.Errorf("observer daily observations: %w", err)
		}
		for rows.Next() {
			var observer, hexLen sql.NullInt64
			var snr, rssi sql.NullFloat64
			var score lora.StoredScore // #1742: the server's rule; a bad score is none
			var direction sql.NullString
			if err := rows.Scan(&observer, &snr, &rssi, &direction, &score, &hexLen); err != nil {
				rows.Close()
				return nil, 0, 0, err
			}
			total++
			id, ok := keys[observer.Int64]
			if !observer.Valid || !ok {
				continue
			}
			a := accs[id]
			if a == nil {
				a = &odAcc{}
				accs[id] = a
			}
			a.observations++
			if score.Valid {
				a.scored++
			}
			// #1371: rows written before ingest normalized the signal still
			// hold 0/0 pairs and TX reports with a signal.
			if snr.Valid && (lora.IsTXReport(direction.String) || !lora.SNRMeasured(snr.Float64, rssi.Float64, rssi.Valid)) {
				snr.Valid = false
			}
			if !snr.Valid || !(math.Abs(snr.Float64) <= observerDailyMaxAbsSNR) { // NaN fails too
				continue
			}
			a.snr = append(a.snr, snr.Float64)
			if score.Valid && snr.Float64 < 0 {
				a.lowSNR++
				if score.Score == 1000 {
					a.lowSNR1000++
				}
			}
			if score.Valid && hexLen.Valid {
				if thr, ok := lora.InferThreshold(snr.Float64, float64(score.Score), int(hexLen.Int64/2)); ok {
					a.threshold = append(a.threshold, thr)
				}
			}
		}
		rows.Close()
		maxRead = max(maxRead, time.Since(readStart))
		if err := rows.Err(); err != nil {
			return nil, 0, 0, err
		}
	}
	return accs, total, maxRead, nil
}

// medianIQR sorts v (not empty) and returns its median and its 25th and
// 75th percentiles, interpolated linearly between the order statistics.
func medianIQR(v []float64) (med, p25, p75 float64) {
	slices.Sort(v)
	q := func(p float64) float64 {
		pos := p * float64(len(v)-1)
		lo := int(pos)
		if lo+1 >= len(v) {
			return v[lo]
		}
		return v[lo] + (pos-float64(lo))*(v[lo+1]-v[lo])
	}
	return q(0.5), q(0.25), q(0.75)
}

func round2(x float64) sql.NullFloat64 {
	return sql.NullFloat64{Float64: math.Round(x*100) / 100, Valid: true}
}

// summariseObserverDay turns a day's samples into rows, the margin at sf.
func summariseObserverDay(accs map[string]*odAcc, sf int) []observerDayRow {
	thr, hasThr := lora.SNRThreshold(sf)
	out := make([]observerDayRow, 0, len(accs))
	for id, a := range accs {
		r := observerDayRow{observerID: id, observations: a.observations, scored: a.scored,
			snrCount: len(a.snr), lowSNR: a.lowSNR, lowSNR1000: a.lowSNR1000, thrCount: len(a.threshold)}
		if len(a.snr) > 0 {
			med, _, _ := medianIQR(a.snr)
			r.snrMedian = round2(med)
			if hasThr {
				r.marginMedian = round2(med - thr)
			}
		}
		if len(a.threshold) > 0 {
			med, p25, p75 := medianIQR(a.threshold)
			r.thrMedian, r.thrSpread = round2(med), round2(p75-p25)
		}
		out = append(out, r)
	}
	return out
}

// writeObserverDay replaces the rows of day and records the day, in one
// transaction, and returns how long it held the writer.
func (s *Store) writeObserverDay(day string, rows []observerDayRow, sf int, takenAt int64, backfilled bool) (time.Duration, error) {
	var start time.Time
	err := s.WriterTx(observerDailyComponent, func(tx *sql.Tx) error {
		start = time.Now()
		if _, err := tx.Exec(`DELETE FROM observer_daily WHERE day = ?`, day); err != nil {
			return err
		}
		stmt, err := tx.Prepare(`INSERT INTO observer_daily (day, observer_id, observations, scored, snr_count, snr_median,
			low_snr_count, low_snr_score_1000, sf, margin_median, threshold_count, threshold_median, threshold_spread)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
		if err != nil {
			return err
		}
		defer stmt.Close()
		for _, r := range rows {
			if _, err := stmt.Exec(day, r.observerID, r.observations, r.scored, r.snrCount, r.snrMedian,
				r.lowSNR, r.lowSNR1000, sf, r.marginMedian, r.thrCount, r.thrMedian, r.thrSpread); err != nil {
				return err
			}
		}
		_, err = tx.Exec(`INSERT INTO observer_daily_days (day, taken_at, backfilled) VALUES (?, ?, ?)
			ON CONFLICT(day) DO UPDATE SET taken_at = excluded.taken_at, backfilled = excluded.backfilled`, day, takenAt, backfilled)
		return err
	})
	return time.Since(start), err
}

// RunObserverDaily writes every closed day of the window that has no
// observer_daily_days row, the newest first.
func (s *Store) RunObserverDaily(ctx context.Context, now time.Time, oc observerDailyConfig) (DailyRunResult, error) {
	var res DailyRunResult
	nowMs := now.UnixMilli()
	yesterday := ownertrend.DayStart(nowMs) - ownertrend.DayMs
	oldest, ok, err := s.closedDayWindow(ctx, nowMs, oc.packetDays, observerDailyMaxDays)
	if err != nil || !ok {
		return res, err
	}
	todo, knownEmpty, err := s.pendingDays(ctx, "observer_daily_days", oldest, yesterday, &s.observerDailyEmpty)
	if err != nil {
		return res, fmt.Errorf("observer daily days: %w", err)
	}
	res.KnownEmpty = knownEmpty
	if len(todo) == 0 {
		return res, nil
	}
	keys, err := s.loadObserverKeys(ctx)
	if err != nil {
		return res, err
	}
	wrote := false
	for _, d := range todo {
		// The last day held the writer: leave the connection to ingest.
		if wrote && !pauseBetweenDays(ctx, observerDailyPause) {
			return res, ctx.Err()
		}
		wrote = false
		accs, total, maxRead, err := s.scanObserverDay(ctx, d, keys)
		if err != nil {
			return res, err
		}
		res.MaxRead = max(res.MaxRead, maxRead)
		if total == 0 {
			res.Empty++
			s.observerDailyEmpty.mark(ownertrend.DayKey(d))
			continue
		}
		rows := summariseObserverDay(accs, oc.sf)
		backfilled := d < yesterday
		hold, err := s.writeObserverDay(ownertrend.DayKey(d), rows, oc.sf, now.UnixMilli(), backfilled)
		if err != nil {
			return res, fmt.Errorf("observer daily write %s: %w", ownertrend.DayKey(d), err)
		}
		wrote = true
		res.Days++
		res.Rows += len(rows)
		if backfilled {
			res.Backfilled++
		}
		res.MaxHold = max(res.MaxHold, hold)
	}
	return res, nil
}

// StartObserverDaily runs the summary once after after is closed (the
// startup retention pass), then every interval. The returned stop function
// cancels a run in progress and waits for it.
func (s *Store) StartObserverDaily(oc observerDailyConfig, interval time.Duration, after <-chan struct{}) func() {
	return startDailyLoop(observerDailyComponent, interval, after, func(ctx context.Context, now time.Time) {
		res, err := s.RunObserverDaily(ctx, now, oc)
		logDailyRun(ctx, observerDailyComponent, now, res, err)
	})
}
