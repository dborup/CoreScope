package main

// How background telemetry stores its readings. The tables are made by
// the schema step (internal/dbschema/gateway.go):
//
//   - gateway_telemetry_series: one row per (repeater, name, channel);
//   - gateway_telemetry_readings: one value per series and second, keyed
//     (series, at) without a rowid, so a series' readings lie together;
//   - gateway_telemetry_daily: n, sum, min and max of a series' readings per
//     UTC day (day = at / 86400), for the long ranges.
//
// A reading goes in with INSERT … ON CONFLICT (series, at) DO NOTHING: the
// first value of a second is kept, and the day row is added to
// only when the reading went in, in the same transaction, so the rollup
// never counts a value twice. ON CONFLICT rather than INSERT OR IGNORE, so
// a NOT NULL failure is still an error.
//
// The readings are pruned to gateway.telemetry.retentionDays (default 3650,
// above 3650 cut to it) in time slices with a pause between them, so
// a lowered retention never holds the one write connection for long.

import (
	"context"
	"database/sql"
	"errors"
	"sync"
	"time"

	"github.com/meshcore-analyzer/gateway"
)

// telemetrySeriesPerNode is how many series ids the runner keeps per
// opted-in repeater. A status answer has 18 series and a sensor answer a
// few, so this is room to spare; past it the map starts over.
const telemetrySeriesPerNode = 64

const (
	sqlTelemetrySeriesFind = `SELECT id FROM gateway_telemetry_series WHERE pubkey = ? AND name = ? AND channel = ?`
	sqlTelemetrySeriesAdd  = `INSERT INTO gateway_telemetry_series (pubkey, name, channel) VALUES (?, ?, ?)`
	sqlTelemetryReadingAdd = `INSERT INTO gateway_telemetry_readings (series, at, value) VALUES (?, ?, ?)
		ON CONFLICT (series, at) DO NOTHING`
	sqlTelemetryDayAdd = `INSERT INTO gateway_telemetry_daily (series, day, n, sum, min, max) VALUES (?, ?, 1, ?, ?, ?)
		ON CONFLICT (series, day) DO UPDATE SET n = gateway_telemetry_daily.n + 1,
			sum = gateway_telemetry_daily.sum + excluded.sum,
			min = MIN(gateway_telemetry_daily.min, excluded.min),
			max = MAX(gateway_telemetry_daily.max, excluded.max)`
	// sqlTelemetryLastAt is a repeater's newest reading: one key seek per
	// series of it.
	sqlTelemetryLastAt = `SELECT MAX((SELECT MAX(at) FROM gateway_telemetry_readings WHERE series = s.id))
		FROM gateway_telemetry_series s WHERE s.pubkey = ?`
	// The prune goes by series, so each statement is a key range per series
	// (the readings have no index on at alone).
	sqlTelemetryOldest = `SELECT MIN((SELECT MIN(at) FROM gateway_telemetry_readings WHERE series = s.id))
		FROM gateway_telemetry_series s`
	sqlTelemetryPruneReadings = `DELETE FROM gateway_telemetry_readings
		WHERE series IN (SELECT id FROM gateway_telemetry_series) AND at < ?`
	sqlTelemetryPruneDays = `DELETE FROM gateway_telemetry_daily
		WHERE series IN (SELECT id FROM gateway_telemetry_series) AND day < ?`
	// A series goes when it has neither readings nor day rows left: a
	// day row keeps its series, or a later series could take its id.
	sqlTelemetryPruneSeries = `DELETE FROM gateway_telemetry_series
		WHERE NOT EXISTS (SELECT 1 FROM gateway_telemetry_readings r WHERE r.series = gateway_telemetry_series.id)
		AND NOT EXISTS (SELECT 1 FROM gateway_telemetry_daily d WHERE d.series = gateway_telemetry_series.id)`
)

// telemetrySeriesKey is one series: a repeater's reading by name and channel.
type telemetrySeriesKey struct {
	pubkey  string
	name    string
	channel int
}

// telemetrySeriesIDs keeps series ids, so storing an answer looks a series
// up only the first time. Safe on nil (nothing kept).
type telemetrySeriesIDs struct {
	mu  sync.Mutex
	ids map[telemetrySeriesKey]int64
}

func (c *telemetrySeriesIDs) get(k telemetrySeriesKey) (int64, bool) {
	if c == nil {
		return 0, false
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	id, ok := c.ids[k]
	return id, ok
}

// add keeps found, at most limit ids in all: a map that would grow past it
// starts over.
func (c *telemetrySeriesIDs) add(found map[telemetrySeriesKey]int64, limit int) {
	if c == nil || len(found) == 0 {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.ids == nil || len(c.ids)+len(found) > limit {
		c.ids = make(map[telemetrySeriesKey]int64, len(found))
	}
	for k, id := range found {
		if len(c.ids) >= limit {
			return
		}
		c.ids[k] = id
	}
}

func (c *telemetrySeriesIDs) clear() {
	if c == nil {
		return
	}
	c.mu.Lock()
	c.ids = nil
	c.mu.Unlock()
}

func (c *telemetrySeriesIDs) len() int {
	if c == nil {
		return 0
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	return len(c.ids)
}

// telemetrySeriesID finds the series of k, or makes it, in tx.
func telemetrySeriesID(ctx context.Context, tx *sql.Tx, k telemetrySeriesKey) (int64, error) {
	var id int64
	err := tx.QueryRowContext(ctx, sqlTelemetrySeriesFind, k.pubkey, k.name, k.channel).Scan(&id)
	if !errors.Is(err, sql.ErrNoRows) {
		return id, err
	}
	res, err := tx.ExecContext(ctx, sqlTelemetrySeriesAdd, k.pubkey, k.name, k.channel)
	if err != nil {
		return 0, err
	}
	return res.LastInsertId()
}

// telemetryWriter stores readings in one transaction, with its two
// statements prepared once for all of an answer's readings.
type telemetryWriter struct {
	ctx          context.Context
	tx           *sql.Tx
	reading, day *sql.Stmt
}

func newTelemetryWriter(ctx context.Context, tx *sql.Tx) (*telemetryWriter, error) {
	w := &telemetryWriter{ctx: ctx, tx: tx}
	var err error
	if w.reading, err = tx.PrepareContext(ctx, sqlTelemetryReadingAdd); err != nil {
		return nil, err
	}
	if w.day, err = tx.PrepareContext(ctx, sqlTelemetryDayAdd); err != nil {
		w.reading.Close()
		return nil, err
	}
	return w, nil
}

func (w *telemetryWriter) close() {
	w.reading.Close()
	w.day.Close()
}

// store stores value as series' reading at at, unless the series has one in
// that second (the first is kept), and then adds it to the series' day row.
// It reports whether the reading went in.
func (w *telemetryWriter) store(series, at int64, value float64) (bool, error) {
	res, err := w.reading.ExecContext(w.ctx, series, at, value)
	if err != nil {
		return false, err
	}
	if k, err := res.RowsAffected(); err != nil || k != 1 {
		return false, err
	}
	if _, err := w.day.ExecContext(w.ctx, series, at/86400, value, value, value); err != nil {
		return false, err
	}
	return true, nil
}

// telemetryPruneSlice is the most time of readings one prune statement
// deletes, and telemetryPruneYield the pause after each, so a large drop
// (a lowered retention) frees the one write connection between slices
// (as backfillTxLastSeen does). Variables, so tests can shrink
// them. A day's slice at 200 repeaters, 18 values each an hour, is ~86,000
// readings.
var (
	telemetryPruneSlice = 24 * time.Hour
	telemetryPruneYield = 50 * time.Millisecond
)

// telemetryPruned is what one prune deleted, and in how many slices.
type telemetryPruned struct {
	slices                 int
	readings, days, series int64
}

// pruneTelemetryReadings deletes the readings before cutoff, from the
// oldest on in slices of telemetryPruneSlice, and with each slice the day
// rows of the days wholly before its end: the cutoff's own day keeps its
// row. Last it removes the series left with neither, in a transaction that
// also forgets the kept series ids (ids, nil when none): the ingestor has
// one write connection, so no answer is stored between the two.
func pruneTelemetryReadings(ctx context.Context, db *sql.DB, ids *telemetrySeriesIDs, cutoff int64) (telemetryPruned, error) {
	var out telemetryPruned
	var oldest sql.NullInt64
	if err := db.QueryRowContext(ctx, sqlTelemetryOldest).Scan(&oldest); err != nil {
		return out, err
	}
	step := int64(telemetryPruneSlice / time.Second)
	if step < 1 {
		step = 1
	}
	deleteDays := func(before int64) error {
		res, err := db.ExecContext(ctx, sqlTelemetryPruneDays, before/86400)
		if err != nil {
			return err
		}
		k, _ := res.RowsAffected()
		out.days += k
		return nil
	}
	for lo := oldest.Int64; oldest.Valid && lo < cutoff; {
		hi := lo + step
		if hi > cutoff {
			hi = cutoff
		}
		res, err := db.ExecContext(ctx, sqlTelemetryPruneReadings, hi)
		if err != nil {
			return out, err
		}
		k, _ := res.RowsAffected()
		out.readings += k
		if err := deleteDays(hi); err != nil {
			return out, err
		}
		out.slices++
		lo = hi
		if lo < cutoff && telemetryPruneYield > 0 {
			select {
			case <-ctx.Done():
				return out, ctx.Err()
			case <-time.After(telemetryPruneYield):
			}
		}
	}
	// No reading before the cutoff: day rows may still be (the cutoff's day
	// of an earlier prune).
	if out.slices == 0 {
		if err := deleteDays(cutoff); err != nil {
			return out, err
		}
	}
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return out, err
	}
	defer tx.Rollback()
	res, err := tx.ExecContext(ctx, sqlTelemetryPruneSeries)
	if err != nil {
		return out, err
	}
	if out.series, _ = res.RowsAffected(); out.series > 0 {
		ids.clear()
	}
	return out, tx.Commit()
}

// dropOldTelemetryTable drops gateway_telemetry, the readings table from
// before them (no copy; its two indexes go with it), and logs once how
// many rows it held. Without the table it does nothing. Run at start, after
// the schema step, which no longer makes it; a rollback image makes it
// again, and the next start drops it again with what it wrote.
func dropOldTelemetryTable(ctx context.Context, db *sql.DB, logf func(string, ...interface{})) error {
	var has int
	if err := db.QueryRowContext(ctx, `SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'gateway_telemetry'`).Scan(&has); err != nil || has == 0 {
		return err
	}
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	var rows int64
	if err := tx.QueryRowContext(ctx, `SELECT COUNT(*) FROM gateway_telemetry`).Scan(&rows); err != nil {
		return err
	}
	// PREFLIGHT: async=false reason="one DROP TABLE of the old telemetry readings (tens of thousands of rows on the one instance that has them), once"
	if _, err := tx.ExecContext(ctx, `DROP TABLE IF EXISTS gateway_telemetry`); err != nil {
		return err
	}
	if err := tx.Commit(); err != nil {
		return err
	}
	logf("[telemetry] dropped gateway_telemetry, the old readings table, with %d rows (not copied); readings are stored in gateway_telemetry_readings", rows)
	return nil
}

// warnTelemetryRetention logs once, at start, that
// gateway.telemetry.retentionDays is above the most and is cut to it.
func warnTelemetryRetention(cfg *gateway.Config, logf func(string, ...interface{})) {
	if !cfg.TelemetryRetentionClamped() {
		return
	}
	logf("[telemetry] warning: gateway.telemetry.retentionDays %d is above the most, %d: readings are kept %d days",
		cfg.Telemetry.RetentionDays, gateway.MaxTelemetryRetentionDays, gateway.MaxTelemetryRetentionDays)
}
