package main

import (
	"bytes"
	"database/sql"
	"fmt"
	"math"
	"sort"
	"time"
)

// GET /api/observers/metrics/summary (#2110).
//
// The summary used to read the window three times: a ROW_NUMBER over every
// row for the newest sample, a GROUP BY for the averages, and the whole
// noise floor series, which it sent in full. Each read walked the primary
// key in observer order while the ingestor stores the rows in time order,
// so every row cost a random page read (30 days of 230 observers: ~12 s).
//
// Now one read walks idx_observer_metrics_timestamp over the window, in
// time order, and folds every row into its observer:
//   - sample_count, max and avg over the same rows as before; avg adds up
//     the readings exactly the way SQLite's AVG does (sqliteAvg), in the
//     same order (timestamp, which is unique per observer), so the numbers
//     are bit for bit the old ones;
//   - current noise floor and battery: the observer's last row in the read,
//     which is its newest;
//   - the series: metricsSeriesBuckets time buckets, each giving its lowest
//     and highest reading in the order they happened.

// metricsSeriesBuckets is the number of time buckets in the series. The
// only reader is the RF Health grid (public/analytics.js, rfNFSparkline),
// which draws it as a 140 px line: one bucket per pixel column, and a
// column shows at most its low and its high. The old full series drew the
// same per-column range (dozens of samples per pixel), so the scale and
// the peaks stay where they were. The observer detail panel reads
// /api/observers/{id}/metrics, not this.
const metricsSeriesBuckets = 140

// metricsSummaryScanSQL is the one read of the window. ORDER BY timestamp
// keeps the planner on the timestamp index (a range, no sort, table rows in
// the order they are stored) instead of the primary key.
const metricsSummaryScanSQL = `SELECT observer_id, timestamp, noise_floor, battery_mv
	FROM observer_metrics WHERE timestamp >= ? ORDER BY timestamp`

// airtime1hSQL reads the hour before now for the airtime share. It used to
// ORDER BY observer_id, timestamp, which walked the whole primary key for
// an hour of rows; per observer the order is the same.
const airtime1hSQL = `SELECT observer_id, timestamp, tx_air_secs, rx_air_secs
	FROM observer_metrics WHERE timestamp >= ? ORDER BY timestamp`

// sqliteAvg adds up REAL values exactly as SQLite's AVG does (func.c
// sumStep / avgFinalize: Kahan-Babuska-Neumaier summation, the error term
// dropped if it overflowed). A REAL column always reads as a REAL, so the
// integer path of sumStep is never taken.
type sqliteAvg struct {
	sum, err float64
	n        int64
}

func (a *sqliteAvg) add(x float64) {
	s := a.sum
	t := s + x
	if math.Abs(s) > math.Abs(x) {
		a.err += (s - t) + x
	} else {
		a.err += (x - t) + s
	}
	a.sum = t
	a.n++
}

// result is AVG: NULL over no values.
func (a *sqliteAvg) result() *float64 {
	if a.n == 0 {
		return nil
	}
	r := a.sum
	if !math.IsInf(a.err, 0) && !math.IsNaN(a.err) {
		r += a.err
	}
	r /= float64(a.n)
	return &r
}

// metricsSeriesBucket is the lowest and highest reading of one bucket.
type metricsSeriesBucket struct {
	n       int     // readings (not NULL)
	lo, hi  float64 // valid when n > 0
	hiFirst bool    // the high happened before the low
}

func (b *metricsSeriesBucket) add(v float64) {
	switch {
	case b.n == 0:
		b.lo, b.hi = v, v
	case v < b.lo:
		b.lo, b.hiFirst = v, true
	case v > b.hi:
		b.hi, b.hiFirst = v, false
	}
	b.n++
}

// appendPoints adds the bucket's points in time order: none, its one
// reading, or its low and high. Two readings always give two points, even
// equal ones, so an observer has two points exactly when it has two
// readings: the grid hides observers with fewer.
func (b *metricsSeriesBucket) appendPoints(out []float64) []float64 {
	switch {
	case b.n == 0:
		return out
	case b.n == 1:
		return append(out, b.lo)
	case b.hiFirst:
		return append(out, b.hi, b.lo)
	default:
		return append(out, b.lo, b.hi)
	}
}

// metricsSeriesBounds returns where buckets 1..metricsSeriesBuckets-1 of
// [since, now) start, as stored timestamps. Comparing them as strings
// matches the WHERE timestamp >= ? of the read. Rows after now land in the
// last bucket.
func metricsSeriesBounds(since, now time.Time) [][]byte {
	step := now.Sub(since) / metricsSeriesBuckets
	out := make([][]byte, metricsSeriesBuckets-1)
	for i := range out {
		out[i] = []byte(since.Add(step * time.Duration(i+1)).UTC().Format(time.RFC3339))
	}
	return out
}

// metricsSummaryAcc folds one observer's rows, oldest first.
type metricsSummaryAcc struct {
	samples int
	avg     sqliteAvg
	max     float64 // valid when avg.n > 0
	cur     sql.NullFloat64
	batt    sql.NullInt64
	buckets [metricsSeriesBuckets]metricsSeriesBucket
}

func (a *metricsSummaryAcc) add(nf sql.NullFloat64, batt sql.NullInt64, bucket int) {
	a.samples++
	a.cur, a.batt = nf, batt
	if !nf.Valid {
		return
	}
	// MAX keeps the first of equal values, as SQLite's does.
	if a.avg.n == 0 || nf.Float64 > a.max {
		a.max = nf.Float64
	}
	a.avg.add(nf.Float64)
	a.buckets[bucket].add(nf.Float64)
}

// row builds the summary row; name and IATA are filled in by the caller.
func (a *metricsSummaryAcc) row(id string) MetricsSummaryRow {
	r := MetricsSummaryRow{ObserverID: id, SampleCount: a.samples, AvgNF: a.avg.result()}
	if a.avg.n > 0 {
		mx := a.max
		r.MaxNF = &mx
	}
	if a.cur.Valid {
		v := a.cur.Float64
		r.CurrentNF = &v
	}
	if a.batt.Valid {
		v := int(a.batt.Int64)
		r.CurrentBattMv = &v
	}
	var pts []float64
	for i := range a.buckets {
		pts = a.buckets[i].appendPoints(pts)
	}
	if len(pts) > 0 {
		r.Sparkline = make([]*float64, len(pts))
		for i := range pts {
			r.Sparkline[i] = &pts[i]
		}
	}
	return r
}

// GetMetricsSummary returns a fleet summary of observer metrics from since
// to now: per observer the newest noise floor and battery, the average and
// highest noise floor, the number of samples, a noise floor series of at
// most 2*metricsSeriesBuckets points, and the TX/RX airtime share over the
// hour before now. Rows are ordered by the highest noise floor, highest
// first, no reading last, then by observer ID.
func (db *DB) GetMetricsSummary(since string, now time.Time) ([]MetricsSummaryRow, error) {
	// The ingestor creates observer_metrics; before it has, there are no
	// metrics yet, not an error (#1196).
	if !db.hasObserverMetrics() {
		return nil, nil
	}
	sinceT, err := time.Parse(time.RFC3339, since)
	if err != nil {
		return nil, fmt.Errorf("metrics summary: since: %w", err)
	}
	bounds := metricsSeriesBounds(sinceT, now)

	rows, err := db.conn.Query(metricsSummaryScanSQL, since)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	accs := make(map[string]*metricsSummaryAcc)
	var oid, ts sql.RawBytes
	var nf sql.NullFloat64
	var batt sql.NullInt64
	bucket := 0
	for rows.Next() {
		if err := rows.Scan(&oid, &ts, &nf, &batt); err != nil {
			return nil, err
		}
		for bucket < len(bounds) && bytes.Compare(ts, bounds[bucket]) >= 0 {
			bucket++
		}
		a := accs[string(oid)]
		if a == nil {
			a = &metricsSummaryAcc{}
			accs[string(oid)] = a
		}
		a.add(nf, batt, bucket)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	rows.Close()
	if len(accs) == 0 {
		return nil, nil
	}

	result := make([]MetricsSummaryRow, 0, len(accs))
	index := make(map[string]int, len(accs))
	for id, a := range accs {
		index[id] = len(result)
		result = append(result, a.row(id))
	}
	if err := db.fillObserverNames(result, index); err != nil {
		return nil, err
	}
	sort.Slice(result, func(i, j int) bool {
		a, b := result[i].MaxNF, result[j].MaxNF
		switch {
		case a != nil && b != nil && *a != *b:
			return *a > *b
		case (a == nil) != (b == nil):
			return a != nil
		}
		return result[i].ObserverID < result[j].ObserverID
	})
	if err := db.fillAirtime1h(result, now); err != nil {
		return nil, err
	}
	return result, nil
}

// fillObserverNames sets name and IATA from the observers table; an
// observer missing there keeps a NULL name and an empty IATA.
func (db *DB) fillObserverNames(rows []MetricsSummaryRow, index map[string]int) error {
	q, err := db.conn.Query(`SELECT id, name, COALESCE(iata, '') FROM observers`)
	if err != nil {
		return err
	}
	defer q.Close()
	for q.Next() {
		var id, iata string
		var name *string
		if err := q.Scan(&id, &name, &iata); err != nil {
			return err
		}
		if i, ok := index[id]; ok {
			rows[i].ObserverName, rows[i].IATA = name, iata
		}
	}
	return q.Err()
}

// fillAirtime1h sets the rolling 1 h TX/RX airtime share on each row from
// the cumulative counters sampled in the hour before now, in one query.
func (db *DB) fillAirtime1h(rows []MetricsSummaryRow, now time.Time) error {
	since := now.Add(-airtimeWindow).Format(time.RFC3339)
	q, err := db.conn.Query(airtime1hSQL, since)
	if err != nil {
		return err
	}
	defer q.Close()

	tx := make(map[string][]airtimePoint)
	rx := make(map[string][]airtimePoint)
	for q.Next() {
		var oid, ts string
		var txSecs, rxSecs *int
		if err := q.Scan(&oid, &ts, &txSecs, &rxSecs); err != nil {
			return err
		}
		at, err := time.Parse(time.RFC3339, ts)
		if err != nil {
			continue
		}
		tx[oid] = append(tx[oid], airtimePoint{At: at, Secs: txSecs})
		rx[oid] = append(rx[oid], airtimePoint{At: at, Secs: rxSecs})
	}
	if err := q.Err(); err != nil {
		return err
	}
	for i := range rows {
		rows[i].TxAirtimePct1h = rollingAirtimePct(tx[rows[i].ObserverID], now)
		rows[i].RxAirtimePct1h = rollingAirtimePct(rx[rows[i].ObserverID], now)
	}
	return nil
}
