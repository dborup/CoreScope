package main

import (
	"database/sql"
	"encoding/json"
	"fmt"
	"math"
	"math/rand"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// #2110: GET /api/observers/metrics/summary read the whole window three
// times and sent every sample. These tests pin that the numbers and the
// order of the rows stay exactly what the old queries gave, and that the
// series no longer grows with the window.

// metricsSummary2110Schema is the ingestor's observer_metrics schema
// (cmd/ingestor/db.go) plus the observers columns the summary reads.
const metricsSummary2110Schema = `
	CREATE TABLE observers (id TEXT PRIMARY KEY, name TEXT, iata TEXT);
	CREATE TABLE observer_metrics (
		observer_id TEXT NOT NULL,
		timestamp TEXT NOT NULL,
		noise_floor REAL,
		tx_air_secs INTEGER,
		rx_air_secs INTEGER,
		recv_errors INTEGER,
		battery_mv INTEGER,
		packets_sent INTEGER,
		packets_recv INTEGER,
		PRIMARY KEY (observer_id, timestamp)
	);
	CREATE INDEX idx_observer_metrics_timestamp ON observer_metrics(timestamp);`

// metricsSample2110 is one observer_metrics row; nil fields are NULL.
type metricsSample2110 struct {
	obs  string
	at   time.Time
	nf   *float64
	tx   *int
	rx   *int
	batt *int
}

// buildMetricsDB2110 writes rows (in the given order, which is the order
// the rows sit in the table) into a new file database and opens it
// read-only, the way the server does.
func buildMetricsDB2110(t testing.TB, path string, observers [][3]string, rows []metricsSample2110) *DB {
	t.Helper()
	rw, err := sql.Open("sqlite", "file:"+path)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := rw.Exec(metricsSummary2110Schema); err != nil {
		t.Fatal(err)
	}
	tx, err := rw.Begin()
	if err != nil {
		t.Fatal(err)
	}
	for _, o := range observers {
		if _, err := tx.Exec(`INSERT INTO observers (id, name, iata) VALUES (?, ?, NULLIF(?, ''))`, o[0], o[1], o[2]); err != nil {
			t.Fatal(err)
		}
	}
	ins, err := tx.Prepare(`INSERT INTO observer_metrics (observer_id, timestamp, noise_floor, tx_air_secs, rx_air_secs, battery_mv) VALUES (?, ?, ?, ?, ?, ?)`)
	if err != nil {
		t.Fatal(err)
	}
	for _, r := range rows {
		if _, err := ins.Exec(r.obs, r.at.UTC().Format(time.RFC3339), r.nf, r.tx, r.rx, r.batt); err != nil {
			t.Fatal(err)
		}
	}
	ins.Close()
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
	rw.Close()
	db, err := OpenDB(path)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	if !db.hasObserverMetrics() {
		t.Fatal("observer_metrics not detected")
	}
	return db
}

// masterMetricsSummary2110 is GetMetricsSummary as it was on master
// 7deb45a3e, kept verbatim as the oracle the new code must match.
func masterMetricsSummary2110(db *DB, since string, now time.Time) ([]MetricsSummaryRow, error) {
	rows, err := db.conn.Query(`
		WITH ranked AS (
			SELECT observer_id, noise_floor, battery_mv,
				ROW_NUMBER() OVER (PARTITION BY observer_id ORDER BY timestamp DESC) as rn
			FROM observer_metrics
			WHERE timestamp >= ?
		)
		SELECT m.observer_id, o.name, COALESCE(o.iata, '') as iata,
			r.noise_floor as current_nf,
			AVG(m.noise_floor) as avg_nf,
			MAX(m.noise_floor) as max_nf,
			r.battery_mv as current_batt,
			COUNT(*) as sample_count
		FROM observer_metrics m
		LEFT JOIN observers o ON o.id = m.observer_id
		LEFT JOIN ranked r ON r.observer_id = m.observer_id AND r.rn = 1
		WHERE m.timestamp >= ?
		GROUP BY m.observer_id
		ORDER BY max_nf DESC`, since, since)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var result []MetricsSummaryRow
	for rows.Next() {
		var s MetricsSummaryRow
		if err := rows.Scan(&s.ObserverID, &s.ObserverName, &s.IATA, &s.CurrentNF, &s.AvgNF, &s.MaxNF, &s.CurrentBattMv, &s.SampleCount); err != nil {
			return nil, err
		}
		result = append(result, s)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	if len(result) == 0 {
		return result, nil
	}
	spark, err := db.conn.Query(`SELECT observer_id, noise_floor FROM observer_metrics
		WHERE timestamp >= ? ORDER BY observer_id, timestamp ASC`, since)
	if err != nil {
		return nil, err
	}
	defer spark.Close()
	sparkMap := make(map[string][]*float64)
	for spark.Next() {
		var oid string
		var nf *float64
		if err := spark.Scan(&oid, &nf); err != nil {
			return nil, err
		}
		sparkMap[oid] = append(sparkMap[oid], nf)
	}
	for i := range result {
		result[i].Sparkline = sparkMap[result[i].ObserverID]
	}
	air, err := db.conn.Query(`SELECT observer_id, timestamp, tx_air_secs, rx_air_secs
		FROM observer_metrics WHERE timestamp >= ? ORDER BY observer_id, timestamp ASC`,
		now.Add(-airtimeWindow).Format(time.RFC3339))
	if err != nil {
		return nil, err
	}
	defer air.Close()
	tx := make(map[string][]airtimePoint)
	rx := make(map[string][]airtimePoint)
	for air.Next() {
		var oid, ts string
		var txSecs, rxSecs *int
		if err := air.Scan(&oid, &ts, &txSecs, &rxSecs); err != nil {
			return nil, err
		}
		at, err := time.Parse(time.RFC3339, ts)
		if err != nil {
			continue
		}
		tx[oid] = append(tx[oid], airtimePoint{At: at, Secs: txSecs})
		rx[oid] = append(rx[oid], airtimePoint{At: at, Secs: rxSecs})
	}
	for i := range result {
		result[i].TxAirtimePct1h = rollingAirtimePct(tx[result[i].ObserverID], now)
		result[i].RxAirtimePct1h = rollingAirtimePct(rx[result[i].ObserverID], now)
	}
	return result, nil
}

func fmtF2110(p *float64) string {
	if p == nil {
		return "NULL"
	}
	return fmt.Sprintf("%v(%016x)", *p, math.Float64bits(*p))
}

func fmtI2110(p *int) string {
	if p == nil {
		return "NULL"
	}
	return fmt.Sprint(*p)
}

func fmtS2110(p *string) string {
	if p == nil {
		return "NULL"
	}
	return *p
}

// summaryKey2110 renders everything but the series, bit for bit.
func summaryKey2110(r MetricsSummaryRow) string {
	return strings.Join([]string{
		r.ObserverID, fmtS2110(r.ObserverName), r.IATA,
		"cur=" + fmtF2110(r.CurrentNF), "avg=" + fmtF2110(r.AvgNF), "max=" + fmtF2110(r.MaxNF),
		"batt=" + fmtI2110(r.CurrentBattMv), fmt.Sprintf("n=%d", r.SampleCount),
		"tx=" + fmtF2110(r.TxAirtimePct1h), "rx=" + fmtF2110(r.RxAirtimePct1h),
	}, " ")
}

// assertSameAsMaster2110 compares everything but the series, in order.
func assertSameAsMaster2110(t *testing.T, label string, got, want []MetricsSummaryRow) {
	t.Helper()
	if len(got) != len(want) {
		t.Fatalf("%s: %d rows, master %d", label, len(got), len(want))
	}
	for i := range want {
		if g, w := summaryKey2110(got[i]), summaryKey2110(want[i]); g != w {
			t.Errorf("%s row %d:\n got    %s\n master %s", label, i, g, w)
		}
	}
}

// nonNull2110 is the series the page draws: master sent NULLs too, and
// the page dropped them before drawing.
func nonNull2110(s []*float64) []float64 {
	out := []float64{}
	for _, v := range s {
		if v != nil {
			out = append(out, *v)
		}
	}
	return out
}

func fptr2110(v float64) *float64 { return &v }
func iptr2110(v int) *int         { return &v }

// mixedMetrics2110 is four days of five-minute samples from 24 observers,
// stored in time order as the ingestor writes them, with everything the
// old queries had to get right: fractional readings whose running sum
// depends on rounding, readings that tie on the maximum, NULL readings and
// NULL batteries (also on the newest row), an observer with no reading at
// all (no maximum: it sorts last), observers that appear late,
// drop out for hours or are missing from the observers table, and samples
// older than every window.
func mixedMetrics2110(now time.Time) ([][3]string, []metricsSample2110) {
	rng := rand.New(rand.NewSource(2110))
	var observers [][3]string
	var ids []string
	for i := 0; i < 24; i++ {
		id := fmt.Sprintf("%064X", uint64(i)*2654435761+7)
		ids = append(ids, id)
		if i%9 == 4 {
			continue // not in the observers table
		}
		iata := []string{"CPH", "AAR", ""}[i%3]
		observers = append(observers, [3]string{id, fmt.Sprintf("Observer %d", i), iata})
	}
	var rows []metricsSample2110
	slots := 4 * 24 * 12
	start := now.Add(-time.Duration(slots) * 5 * time.Minute)
	for k := 0; k <= slots; k++ {
		at := start.Add(time.Duration(k) * 5 * time.Minute)
		for i, id := range ids {
			switch {
			case i%6 == 1 && k < slots/2: // appears half-way
				continue
			case i%7 == 2 && k%100 < 30: // drops out for hours
				continue
			case i == 23 && k > 40: // only ancient samples
				continue
			}
			s := metricsSample2110{obs: id, at: at, tx: iptr2110(k * 3), rx: iptr2110(k * (i + 1))}
			switch {
			case i == 22, rng.Intn(40) == 0:
				// NULL reading; observer 22 never has one, so no maximum
			case i%2 == 0: // whole dBm: many ties on the maximum
				s.nf = fptr2110(float64(-118 + rng.Intn(12)))
			default: // fractional, as some firmware reports
				s.nf = fptr2110(-121.5 + rng.Float64()*19.37)
			}
			if i%3 == 0 && rng.Intn(5) != 0 {
				s.batt = iptr2110(3500 + rng.Intn(700))
			}
			if i == 5 && k == slots { // newest row with neither
				s.nf, s.batt = nil, nil
			}
			rows = append(rows, s)
		}
	}
	return observers, rows
}

// TestMetricsSummaryMatchesMaster2110 pins that current, avg, max, battery,
// sample_count, airtime and the order of the rows are exactly what the old
// queries returned on the same data, for every window the page offers.
func TestMetricsSummaryMatchesMaster2110(t *testing.T) {
	now := time.Date(2027, 1, 1, 0, 0, 0, 0, time.UTC)
	observers, rows := mixedMetrics2110(now)
	db := buildMetricsDB2110(t, filepath.Join(t.TempDir(), "m.db"), observers, rows)
	for _, window := range []string{"1h", "3h", "6h", "12h", "24h", "3d", "7d", "30d"} {
		dur, err := parseWindowDuration(window)
		if err != nil {
			t.Fatal(err)
		}
		since := now.Add(-dur).Format(time.RFC3339)
		want, err := masterMetricsSummary2110(db, since, now)
		if err != nil {
			t.Fatal(err)
		}
		got, err := db.GetMetricsSummary(since, now)
		if err != nil {
			t.Fatal(err)
		}
		if len(want) < 20 {
			t.Fatalf("%s: fixture too thin, master has %d rows", window, len(want))
		}
		assertSameAsMaster2110(t, window, got, want)
	}
}

// TestMetricsSummarySeriesBounded2110: the series has at most two points
// per bucket whatever the window, so the answer no longer grows with the
// range. A window with fewer samples than buckets keeps every reading.
func TestMetricsSummarySeriesBounded2110(t *testing.T) {
	now := time.Date(2027, 1, 1, 0, 0, 0, 0, time.UTC)
	var rows []metricsSample2110
	rng := rand.New(rand.NewSource(7))
	for k := 30 * 24 * 12; k >= 0; k-- {
		for _, id := range []string{"aa", "bb", "cc"} {
			rows = append(rows, metricsSample2110{obs: id, at: now.Add(-time.Duration(k) * 5 * time.Minute),
				nf: fptr2110(float64(-120 + rng.Intn(25)))})
		}
	}
	db := buildMetricsDB2110(t, filepath.Join(t.TempDir(), "m.db"), nil, rows)
	sizes := map[string]int{}
	for _, window := range []string{"1h", "24h", "7d", "30d"} {
		dur, _ := parseWindowDuration(window)
		since := now.Add(-dur).Format(time.RFC3339)
		got, err := db.GetMetricsSummary(since, now)
		if err != nil {
			t.Fatal(err)
		}
		want, err := masterMetricsSummary2110(db, since, now)
		if err != nil {
			t.Fatal(err)
		}
		for i, r := range got {
			if n := len(r.Sparkline); n > 2*metricsSeriesBuckets {
				t.Errorf("%s %s: %d series points, want at most %d", window, r.ObserverID, n, 2*metricsSeriesBuckets)
			}
			if window == "1h" { // 13 samples, fewer than the buckets: all kept
				if g, w := fmt.Sprint(nonNull2110(r.Sparkline)), fmt.Sprint(nonNull2110(want[i].Sparkline)); g != w {
					t.Errorf("1h %s series %s, master %s", r.ObserverID, g, w)
				}
			}
		}
		b, _ := json.Marshal(got)
		sizes[window] = len(b)
	}
	if sizes["30d"] > sizes["24h"]*5/4 {
		t.Errorf("answer grows with the range: 24h %d B, 7d %d B, 30d %d B", sizes["24h"], sizes["7d"], sizes["30d"])
	}
}

// TestMetricsSummarySeriesKeepsPeaks2110: merging samples into a bucket
// keeps its lowest and highest reading, in the order they happened, and a
// bucket with two equal readings still gives two points (the page hides an
// observer with fewer than two).
func TestMetricsSummarySeriesKeepsPeaks2110(t *testing.T) {
	now := time.Date(2027, 1, 1, 0, 0, 0, 0, time.UTC)
	var rows []metricsSample2110
	// 30 days, one bucket is 30d/140 ≈ 5.1 h (61 samples). A spike and a
	// dip inside the first bucket of "peaky", the dip after the spike.
	base := now.Add(-30 * 24 * time.Hour)
	for k := 0; k < 50; k++ {
		nf := -110.0
		switch k {
		case 10:
			nf = -71.5 // spike
		case 40:
			nf = -126.25 // dip
		}
		rows = append(rows, metricsSample2110{obs: "peaky", at: base.Add(time.Duration(k) * 5 * time.Minute), nf: fptr2110(nf)})
	}
	// "flat": two equal readings in one bucket and nothing else.
	rows = append(rows,
		metricsSample2110{obs: "flat", at: now.Add(-3 * time.Hour), nf: fptr2110(-100)},
		metricsSample2110{obs: "flat", at: now.Add(-2 * time.Hour), nf: fptr2110(-100)},
		metricsSample2110{obs: "flat", at: now.Add(-90 * time.Minute)}) // NULL reading
	// "single": one reading; still one point, so the page still hides it.
	rows = append(rows, metricsSample2110{obs: "single", at: now.Add(-time.Hour), nf: fptr2110(-99)})
	// "rise": a new low, then a new high, in the last bucket: low first.
	rows = append(rows,
		metricsSample2110{obs: "rise", at: now.Add(-50 * time.Minute), nf: fptr2110(-110)},
		metricsSample2110{obs: "rise", at: now.Add(-40 * time.Minute), nf: fptr2110(-120)},
		metricsSample2110{obs: "rise", at: now.Add(-30 * time.Minute), nf: fptr2110(-80)})
	db := buildMetricsDB2110(t, filepath.Join(t.TempDir(), "m.db"), nil, rows)
	got, err := db.GetMetricsSummary(now.Add(-30*24*time.Hour).Format(time.RFC3339), now)
	if err != nil {
		t.Fatal(err)
	}
	byID := map[string][]float64{}
	for _, r := range got {
		byID[r.ObserverID] = nonNull2110(r.Sparkline)
		if len(r.Sparkline) != len(byID[r.ObserverID]) {
			t.Errorf("%s: series has NULL points", r.ObserverID)
		}
	}
	if g := fmt.Sprint(byID["peaky"]); g != "[-71.5 -126.25]" {
		t.Errorf("peaky series %s, want [-71.5 -126.25]", g)
	}
	if g := fmt.Sprint(byID["flat"]); g != "[-100 -100]" {
		t.Errorf("flat series %s, want [-100 -100]", g)
	}
	if g := fmt.Sprint(byID["single"]); g != "[-99]" {
		t.Errorf("single series %s, want [-99]", g)
	}
	if g := fmt.Sprint(byID["rise"]); g != "[-120 -80]" {
		t.Errorf("rise series %s, want [-120 -80]", g)
	}
}

// TestMetricsSummarySeriesBucketEdge2110: a reading exactly on a bucket
// boundary starts the next bucket, as WHERE timestamp >= ? starts the
// window. Over 140 h a bucket is exactly one hour.
func TestMetricsSummarySeriesBucketEdge2110(t *testing.T) {
	now := time.Date(2027, 1, 1, 0, 0, 0, 0, time.UTC)
	since := now.Add(-time.Duration(metricsSeriesBuckets) * time.Hour)
	rows := []metricsSample2110{
		{obs: "edge", at: since.Add(50 * time.Minute), nf: fptr2110(-90)},
		{obs: "edge", at: since.Add(55 * time.Minute), nf: fptr2110(-110)},
		{obs: "edge", at: since.Add(time.Hour), nf: fptr2110(-100)}, // bucket 1
	}
	db := buildMetricsDB2110(t, filepath.Join(t.TempDir(), "m.db"), nil, rows)
	got, err := db.GetMetricsSummary(since.Format(time.RFC3339), now)
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 1 {
		t.Fatalf("%d rows, want 1", len(got))
	}
	if g := fmt.Sprint(nonNull2110(got[0].Sparkline)); g != "[-90 -110 -100]" {
		t.Errorf("edge series %s, want [-90 -110 -100]", g)
	}
}

// TestSQLiteAvg2110 pins sqliteAvg to SQLite's own AVG bit for bit on
// readings whose sum depends on the order and on compensated rounding.
func TestSQLiteAvg2110(t *testing.T) {
	conn, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	conn.SetMaxOpenConns(1)
	if _, err := conn.Exec(`CREATE TABLE v (i INTEGER PRIMARY KEY, x REAL)`); err != nil {
		t.Fatal(err)
	}
	rng := rand.New(rand.NewSource(1))
	cases := [][]float64{
		{}, {-110}, {0.1, 0.2, 0.3}, {1e16, 1, -1e16}, {1e300, 1e300, -1e300},
	}
	for n := 0; n < 40; n++ {
		var c []float64
		for k := rng.Intn(3000) + 1; k > 0; k-- {
			switch rng.Intn(4) {
			case 0:
				c = append(c, -120+rng.Float64()*40)
			case 1:
				c = append(c, float64(-130+rng.Intn(50)))
			case 2:
				c = append(c, (rng.Float64()-0.5)*math.Pow(10, float64(rng.Intn(30))))
			default:
				c = append(c, -0.1*float64(rng.Intn(1200)))
			}
		}
		cases = append(cases, c)
	}
	for ci, c := range cases {
		if _, err := conn.Exec(`DELETE FROM v`); err != nil {
			t.Fatal(err)
		}
		var a sqliteAvg
		for i, x := range c {
			if _, err := conn.Exec(`INSERT INTO v VALUES (?, ?)`, i, x); err != nil {
				t.Fatal(err)
			}
			a.add(x)
		}
		var want *float64
		if err := conn.QueryRow(`SELECT AVG(x) FROM v`).Scan(&want); err != nil {
			t.Fatal(err)
		}
		if g, w := fmtF2110(a.result()), fmtF2110(want); g != w {
			t.Errorf("case %d (%d values): sqliteAvg %s, SQLite %s", ci, len(c), g, w)
		}
	}
}

// TestMetricsSummaryQueryPlans2110 pins that the summary and the airtime
// read walk the timestamp index for the window only, in time order, with no
// sort, instead of the whole primary key.
func TestMetricsSummaryQueryPlans2110(t *testing.T) {
	db := buildMetricsDB2110(t, filepath.Join(t.TempDir(), "m.db"), nil, nil)
	for name, q := range map[string]string{"summary": metricsSummaryScanSQL, "airtime": airtime1hSQL} {
		rows, err := db.conn.Query(`EXPLAIN QUERY PLAN `+q, "2026-12-01T00:00:00Z")
		if err != nil {
			t.Fatal(err)
		}
		var plan []string
		for rows.Next() {
			var id, parent, notused int
			var detail string
			if err := rows.Scan(&id, &parent, &notused, &detail); err != nil {
				t.Fatal(err)
			}
			plan = append(plan, detail)
		}
		rows.Close()
		p := strings.Join(plan, " | ")
		if !strings.Contains(p, "idx_observer_metrics_timestamp (timestamp>?)") || strings.Contains(p, "TEMP B-TREE") {
			t.Errorf("%s plan %q, want a range search on idx_observer_metrics_timestamp with no sort", name, p)
		}
	}
}

// TestMetricsSummaryFileBench2110 measures master against the new code on
// a realistic table: 230 observers, one sample per five minutes, 31 days,
// stored in time order, in a file database opened read-only. It runs only
// with RF_SUMMARY_BENCH_DB set to a path; the file is built there if it
// does not exist (about 500 MB). It also checks the two agree on it.
func TestMetricsSummaryFileBench2110(t *testing.T) {
	path := os.Getenv("RF_SUMMARY_BENCH_DB")
	if path == "" {
		t.Skip("set RF_SUMMARY_BENCH_DB to a file path to run")
	}
	now := time.Date(2027, 1, 1, 0, 0, 0, 0, time.UTC)
	var db *DB
	if _, err := os.Stat(path); err == nil {
		var err error
		if db, err = OpenDB(path); err != nil {
			t.Fatal(err)
		}
		defer db.Close()
	} else {
		db = buildBenchMetricsDB2110(t, path, now)
	}
	timeIt := func(f func() ([]MetricsSummaryRow, error)) ([]MetricsSummaryRow, time.Duration) {
		best := time.Duration(math.MaxInt64)
		var res []MetricsSummaryRow
		for i := 0; i < 3; i++ {
			st := time.Now()
			r, err := f()
			if err != nil {
				t.Fatal(err)
			}
			if d := time.Since(st); d < best {
				best = d
			}
			res = r
		}
		return res, best
	}
	for _, window := range []string{"1h", "24h", "7d", "30d"} {
		dur, _ := parseWindowDuration(window)
		since := now.Add(-dur).Format(time.RFC3339)
		want, tMaster := timeIt(func() ([]MetricsSummaryRow, error) { return masterMetricsSummary2110(db, since, now) })
		got, tNew := timeIt(func() ([]MetricsSummaryRow, error) { return db.GetMetricsSummary(since, now) })
		assertSameAsMaster2110(t, window, got, want)
		bm, _ := json.Marshal(want)
		bn, _ := json.Marshal(got)
		t.Logf("%-4s master %8.1f ms %9d B | new %7.1f ms %7d B", window,
			float64(tMaster.Microseconds())/1000, len(bm), float64(tNew.Microseconds())/1000, len(bn))
	}
}

func buildBenchMetricsDB2110(t *testing.T, path string, now time.Time) *DB {
	t.Helper()
	const nObs, slots = 230, 31 * 24 * 12
	rng := rand.New(rand.NewSource(2110))
	var observers [][3]string
	for i := 1; i <= nObs; i++ {
		observers = append(observers, [3]string{fmt.Sprintf("%064X", uint64(i)*2654435761), fmt.Sprintf("Obs %d", i), []string{"CPH", "AAR", "ODE", ""}[i%4]})
	}
	rows := make([]metricsSample2110, 0, nObs*slots)
	for k := 0; k < slots; k++ {
		at := now.Add(-time.Duration(slots-1-k) * 5 * time.Minute)
		for i := 1; i <= nObs; i++ {
			if (i%10 == 0 && k < slots/2) || (i%17 == 0 && k%97 < 20) {
				continue
			}
			s := metricsSample2110{obs: observers[i-1][0], at: at, tx: iptr2110(k * 3), rx: iptr2110(k * 20)}
			if rng.Intn(50) != 0 {
				s.nf = fptr2110(float64(-118 + rng.Intn(14) + i%7))
			}
			if i%3 == 0 {
				s.batt = iptr2110(3600 + rng.Intn(600))
			}
			rows = append(rows, s)
		}
	}
	return buildMetricsDB2110(t, path, observers, rows)
}
