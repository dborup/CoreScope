package main

import (
	"bytes"
	"context"
	"database/sql"
	"fmt"
	"io"
	"log"
	"math"
	"math/rand"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/meshcore-analyzer/gateway"
)

// The readings in their series shape with a daily rollup,
// keep-first within a second, pruning in slices, the retention
// default and its cut, and the old table dropped at start.

// telReadings is every stored reading with its series, as the old table had
// them, for tests.
const telReadings = `(SELECT s.pubkey AS pubkey, r.at AS at, s.name AS name, s.channel AS channel, r.value AS value
	FROM gateway_telemetry_readings r JOIN gateway_telemetry_series s ON s.id = r.series)`

// seedReading stores one reading as record() does (series, keep-first
// reading, day row), in a transaction of its own.
func (r *gwRig) seedReading(pubkey string, at int64, name string, channel int, value float64) {
	r.t.Helper()
	ctx := context.Background()
	tx, err := r.store.db.BeginTx(ctx, nil)
	if err != nil {
		r.t.Fatal(err)
	}
	defer tx.Rollback()
	id, err := telemetrySeriesID(ctx, tx, telemetrySeriesKey{pubkey: pubkey, name: name, channel: channel})
	if err != nil {
		r.t.Fatal(err)
	}
	w, err := newTelemetryWriter(ctx, tx)
	if err != nil {
		r.t.Fatal(err)
	}
	defer w.close()
	if _, err := w.store(id, at, value); err != nil {
		r.t.Fatal(err)
	}
	if err := tx.Commit(); err != nil {
		r.t.Fatal(err)
	}
}

// telDay is a day row, or an aggregate over the raw readings of one day.
type telDay struct {
	pubkey, name  string
	channel       int
	day, n        int64
	sum, min, max float64
}

func (r *gwRig) telDays(q string, args ...interface{}) map[string]telDay {
	r.t.Helper()
	rows, err := r.store.db.Query(q, args...)
	if err != nil {
		r.t.Fatal(err)
	}
	defer rows.Close()
	out := map[string]telDay{}
	for rows.Next() {
		var d telDay
		if err := rows.Scan(&d.pubkey, &d.name, &d.channel, &d.day, &d.n, &d.sum, &d.min, &d.max); err != nil {
			r.t.Fatal(err)
		}
		out[fmt.Sprintf("%.8s/%s/%d/%d", d.pubkey, d.name, d.channel, d.day)] = d
	}
	if err := rows.Err(); err != nil {
		r.t.Fatal(err)
	}
	return out
}

// dailyRows is the rollup as stored; rawDays the same aggregate taken over
// the raw readings.
func (r *gwRig) dailyRows() map[string]telDay {
	return r.telDays(`SELECT s.pubkey, s.name, s.channel, d.day, d.n, d.sum, d.min, d.max
		FROM gateway_telemetry_daily d JOIN gateway_telemetry_series s ON s.id = d.series`)
}

func (r *gwRig) rawDays() map[string]telDay {
	return r.telDays(`SELECT pubkey, name, channel, at / 86400, COUNT(*), SUM(value), MIN(value), MAX(value)
		FROM ` + telReadings + ` GROUP BY pubkey, name, channel, at / 86400`)
}

func dayOf(at int64) int64 { return at / 86400 }

// diffDays says how got differs from want: the keys, n, min and max
// exactly, the sum within tol of it (SQLite's SUM adds with compensation,
// the rollup one value at a time, so a value like 4.12 may differ in the
// last bits).
func diffDays(got, want map[string]telDay, tol float64) string {
	if len(got) != len(want) {
		return fmt.Sprintf("%d day rows, want %d:\n%v\n%v", len(got), len(want), got, want)
	}
	for k, w := range want {
		g, ok := got[k]
		if !ok || g.n != w.n || g.min != w.min || g.max != w.max || math.Abs(g.sum-w.sum) > tol*math.Max(1, math.Abs(w.sum)) {
			return fmt.Sprintf("%s: %+v, want %+v", k, g, w)
		}
	}
	return ""
}

// An answer writes one series per name and channel, one reading each, and
// adds to the day's row; a later answer the same day adds to the same rows,
// one the next UTC day starts new ones.
func TestTelemetryRecordWritesSeriesAndDaily(t *testing.T) {
	r := newTelRig(t)
	r.mustOptIn()
	answer := func() int64 {
		t.Helper()
		r.tick(time.Hour)
		at := r.clock.Unix()
		r.tr.Observe(r.answer(false, r.sentTag(), lpp))
		return at
	}
	first := answer()
	if n := r.count(`SELECT COUNT(*) FROM gateway_telemetry_series WHERE pubkey = ?`, r.repHex); n != 2 {
		t.Fatalf("%d series", n)
	}
	if got := r.readings(); len(got) != 2 || got["voltage/1"] != 4.12 || got["temperature/1"] != 21.5 {
		t.Fatalf("readings %v", got)
	}
	day := dayOf(first)
	days := r.dailyRows()
	want := map[string]telDay{
		fmt.Sprintf("%.8s/voltage/1/%d", r.repHex, day):     {r.repHex, "voltage", 1, day, 1, 4.12, 4.12, 4.12},
		fmt.Sprintf("%.8s/temperature/1/%d", r.repHex, day): {r.repHex, "temperature", 1, day, 1, 21.5, 21.5, 21.5},
	}
	if fmt.Sprint(days) != fmt.Sprint(want) {
		t.Fatalf("days %v, want %v", days, want)
	}
	// The next answer, the same day: the same series and day rows.
	second := answer()
	if dayOf(second) != day {
		t.Fatal("setup: the second answer is on another day")
	}
	if n := r.count(`SELECT COUNT(*) FROM gateway_telemetry_series`); n != 2 {
		t.Fatalf("%d series after the second answer", n)
	}
	if n := r.count(`SELECT COUNT(*) FROM gateway_telemetry_readings`); n != 4 {
		t.Fatalf("%d readings after the second answer", n)
	}
	if d := r.dailyRows()[fmt.Sprintf("%.8s/voltage/1/%d", r.repHex, day)]; d.n != 2 || d.sum != 4.12+4.12 || d.min != 4.12 || d.max != 4.12 {
		t.Fatalf("voltage day %+v", d)
	}
	// Answers until the next UTC day: a row of its own.
	for dayOf(r.clock.Unix()+int64(time.Hour/time.Second)) == day {
		answer()
	}
	next := answer()
	if dayOf(next) != day+1 {
		t.Fatalf("setup: %d is not the next day", next)
	}
	days = r.dailyRows()
	if d := days[fmt.Sprintf("%.8s/voltage/1/%d", r.repHex, day+1)]; d.n != 1 || d.sum != 4.12 {
		t.Fatalf("the next day's row %+v", d)
	}
	if d := diffDays(days, r.rawDays(), 1e-12); d != "" {
		t.Fatal(d)
	}
}

// Property: whatever the answers, each day row holds n, sum, min and max of
// its series' raw readings that day, and each raw reading is the first
// value given for its series and second. The input includes answers in the
// same second as another of the same repeater, and an answer with a name and
// channel twice. Values are multiples of 1/8, so sums are exact in any order.
func TestTelemetryDailyMatchesRaw(t *testing.T) {
	names := []string{gateway.SensorVoltage, "temperature", gateway.StatUptime}
	for seed := int64(1); seed <= 6; seed++ {
		t.Run(fmt.Sprint("seed ", seed), func(t *testing.T) {
			r := newTelRig(t)
			r.mustOptIn()
			other := r.addRepeater(0x33)
			nodes := []*telemetryNode{{pubkey: r.repHex, observer: gwObserver}, {pubkey: other, observer: gwObserver}}
			rng := rand.New(rand.NewSource(seed))
			type key struct {
				pubkey, name string
				channel      int
				at           int64
			}
			first := map[key]float64{}
			sameSecond, twiceInOne := 0, 0
			at := r.clock
			var last *telemetryNode
			for i := 0; i < 400; i++ {
				n := nodes[rng.Intn(len(nodes))]
				step := time.Duration(rng.Intn(4*3600)) * time.Second
				switch {
				case i == 1:
					n, step = last, 0 // the first pair in one second
				case rng.Intn(4) == 0:
					step = 0
				}
				at = at.Add(step)
				var rds []gateway.Reading
				seen := map[key]bool{}
				for k := rng.Intn(5) + 1; k > 0; k-- {
					rds = append(rds, gateway.Reading{Name: names[rng.Intn(len(names))], Channel: rng.Intn(2), Value: float64(rng.Intn(4000)-2000) / 8})
				}
				if i == 0 {
					rds = append(rds, gateway.Reading{Name: rds[0].Name, Channel: rds[0].Channel, Value: rds[0].Value + 1})
				}
				if i == 1 {
					rds = append(rds, gateway.Reading{Name: names[0], Channel: 1, Value: 99})
				}
				for _, rd := range rds {
					k := key{n.pubkey, rd.Name, rd.Channel, at.Unix()}
					if seen[k] {
						twiceInOne++
					} else if _, ok := first[k]; ok {
						sameSecond++
					}
					seen[k] = true
					if _, ok := first[k]; !ok {
						first[k] = rd.Value
					}
				}
				r.tr.record(n, telemetryAnswer{readings: rds}, false, n.observer, at)
				last = n
			}
			if sameSecond == 0 || twiceInOne == 0 {
				t.Fatalf("the input lacks a case: %d same-second, %d twice in one answer", sameSecond, twiceInOne)
			}
			rows, err := r.store.db.Query(`SELECT pubkey, name, channel, at, value FROM ` + telReadings)
			if err != nil {
				t.Fatal(err)
			}
			stored := 0
			for rows.Next() {
				var k key
				var v float64
				if err := rows.Scan(&k.pubkey, &k.name, &k.channel, &k.at, &v); err != nil {
					t.Fatal(err)
				}
				if want, ok := first[k]; !ok || v != want {
					t.Errorf("%+v: stored %v, first given %v (%v)", k, v, want, ok)
				}
				stored++
			}
			rows.Close()
			if stored != len(first) {
				t.Fatalf("%d readings stored, %d series-seconds given", stored, len(first))
			}
			days := r.dailyRows()
			if d := diffDays(days, r.rawDays(), 0); len(days) == 0 || d != "" {
				t.Fatalf("rollup and raw differ: %s", d)
			}
		})
	}
}

// Keep-first: a second value of a series in the same second is not
// stored and not counted in its day, from another answer or the same one; a
// value of another series in that answer still is.
func TestTelemetrySameSecondReadingKeepsFirst(t *testing.T) {
	r := newTelRig(t)
	r.mustOptIn()
	n := &telemetryNode{pubkey: r.repHex, observer: gwObserver}
	at := r.clock
	r.tr.record(n, telemetryAnswer{readings: []gateway.Reading{{Name: "voltage", Channel: 1, Value: 4.125}}}, false, n.observer, at)
	r.tr.record(n, telemetryAnswer{readings: []gateway.Reading{{Name: "voltage", Channel: 1, Value: 4.25}, {Name: "temperature", Channel: 1, Value: 20}}}, false, n.observer, at)
	if got := r.readings(); len(got) != 2 || got["voltage/1"] != 4.125 || got["temperature/1"] != 20 {
		t.Fatalf("readings %v", got)
	}
	day := dayOf(at.Unix())
	v := fmt.Sprintf("%.8s/voltage/1/%d", r.repHex, day)
	if d := r.dailyRows()[v]; d.n != 1 || d.sum != 4.125 || d.min != 4.125 || d.max != 4.125 {
		t.Fatalf("the day counted the second value: %+v", d)
	}
	// One answer with the series twice, a second later: the first stays.
	r.tr.record(n, telemetryAnswer{readings: []gateway.Reading{{Name: "voltage", Channel: 1, Value: 3.5}, {Name: "voltage", Channel: 1, Value: 4.5}}}, false, n.observer, at.Add(time.Second))
	if d := r.dailyRows()[v]; d.n != 2 || d.sum != 4.125+3.5 || d.min != 3.5 || d.max != 4.125 {
		t.Fatalf("day %+v after an answer with the series twice", d)
	}
	if got := r.count(`SELECT COUNT(*) FROM `+telReadings+` WHERE name = 'voltage' AND at = ? AND value = 3.5`, at.Unix()+1); got != 1 {
		t.Fatal("the first of the two was not kept")
	}
}

// The prune deletes in slices of telemetryPruneSlice with a pause between
// them, so a large drop frees the one write connection in between: another
// write gets in while the prune is still going. Readings from the cutoff
// on stay, day rows go for the days wholly before it, and the cutoff's own
// day keeps its row.
func TestTelemetryPruneInSlices(t *testing.T) {
	r := newTelRig(t)
	slice, yield := telemetryPruneSlice, telemetryPruneYield
	t.Cleanup(func() { telemetryPruneSlice, telemetryPruneYield = slice, yield })
	telemetryPruneSlice, telemetryPruneYield = time.Hour, 40*time.Millisecond
	cutoff := r.clock.Unix() - 3600*10
	const hours = 50
	for h := int64(0); h <= hours; h++ {
		at := cutoff - hours*3600 + h*3600 // the oldest 50 h before the cutoff, the last at it
		r.seedReading(r.repHex, at, "voltage", 1, 4)
		r.seedReading(r.repHex, at, "uptime_secs", 0, float64(h))
	}
	r.seedReading(r.repHex, r.clock.Unix(), "voltage", 1, 4)
	before := r.count(`SELECT COUNT(*) FROM gateway_telemetry_readings`)
	done := make(chan telemetryPruned, 1)
	go func() {
		res, err := pruneTelemetryReadings(context.Background(), r.store.db, nil, cutoff)
		if err != nil {
			t.Error(err)
		}
		done <- res
	}()
	// Wait for the first slice, then write while the prune pauses.
	for deadline := time.Now().Add(5 * time.Second); r.count(`SELECT COUNT(*) FROM gateway_telemetry_readings`) == before; {
		if time.Now().After(deadline) {
			t.Fatal("no slice deleted")
		}
		time.Sleep(5 * time.Millisecond)
	}
	start := time.Now()
	r.exec(`INSERT INTO gateway_telemetry_hidden (pubkey, hidden_at) VALUES ('x', 1)`)
	wrote := time.Since(start)
	left := r.count(`SELECT COUNT(*) FROM gateway_telemetry_readings WHERE at < ?`, cutoff)
	res := <-done
	if left == 0 {
		t.Fatal("the write got in only after the prune")
	}
	if wrote > time.Second {
		t.Fatalf("a write waited %v for the prune", wrote)
	}
	if res.slices != hours {
		t.Fatalf("%d slices for %d hours", res.slices, hours)
	}
	if n := r.count(`SELECT COUNT(*) FROM gateway_telemetry_readings WHERE at < ?`, cutoff); n != 0 {
		t.Fatalf("%d readings before the cutoff", n)
	}
	if n := r.count(`SELECT COUNT(*) FROM gateway_telemetry_readings`); n != 3 || res.readings != int64(before-3) {
		t.Fatalf("%d readings left (%d deleted), want the 3 from the cutoff on", n, res.readings)
	}
	if n := r.count(`SELECT COUNT(*) FROM gateway_telemetry_daily WHERE day < ?`, dayOf(cutoff)); n != 0 {
		t.Fatalf("%d day rows before the cutoff's day", n)
	}
	if n := r.count(`SELECT COUNT(*) FROM gateway_telemetry_daily WHERE day = ?`, dayOf(cutoff)); n != 2 {
		t.Fatalf("the cutoff's day has %d rows, want both series'", n)
	}
	if res.series != 0 || r.count(`SELECT COUNT(*) FROM gateway_telemetry_series`) != 2 {
		t.Fatal("a series with readings left was removed")
	}
}

// A series goes only when it has neither readings nor day rows left. The
// prune keeps the cutoff's own day row, so a series whose readings were
// all before the cutoff, on the cutoff's day, keeps its day row and stays
// (a later series could otherwise take its id and the row). A series with
// neither goes.
func TestTelemetryPruneKeepsASeriesWithOnlyADayRow(t *testing.T) {
	r := newGwRig(t)
	day := dayOf(r.clock.Unix()) * 86400
	cutoff := day + 12*3600
	kept, gone := strings.Repeat("a", 64), strings.Repeat("b", 64)
	r.seedReading(kept, cutoff-60, "voltage", 1, 4)        // the cutoff's day
	r.seedReading(gone, cutoff-3*86400, "voltage", 1, 3.5) // a day wholly before it
	res, err := pruneTelemetryReadings(context.Background(), r.store.db, nil, cutoff)
	if err != nil {
		t.Fatal(err)
	}
	if n := r.count(`SELECT COUNT(*) FROM gateway_telemetry_readings`); n != 0 {
		t.Fatalf("%d readings before the cutoff left", n)
	}
	if n := r.count(`SELECT COUNT(*) FROM gateway_telemetry_series WHERE pubkey = ?`, kept); n != 1 {
		t.Fatal("a series with a day row left was removed")
	}
	if n := r.count(`SELECT COUNT(*) FROM gateway_telemetry_daily d JOIN gateway_telemetry_series s ON s.id = d.series
		WHERE s.pubkey = ? AND d.day = ?`, kept, dayOf(cutoff)); n != 1 {
		t.Fatalf("the cutoff's day row: %d", n)
	}
	if n := r.count(`SELECT COUNT(*) FROM gateway_telemetry_series WHERE pubkey = ?`, gone); n != 0 || res.series != 1 {
		t.Fatalf("the series with neither: %d left, %d removed", n, res.series)
	}
	if n := r.count(`SELECT COUNT(*) FROM gateway_telemetry_daily WHERE series NOT IN (SELECT id FROM gateway_telemetry_series)`); n != 0 {
		t.Fatalf("%d day rows without a series", n)
	}
}

// The prune reads and deletes by series, through the primary keys: no
// statement scans a readings or day table.
func TestTelemetryPruneQueryPlans(t *testing.T) {
	r := newTelRig(t)
	for _, q := range []string{sqlTelemetryOldest, sqlTelemetryPruneReadings, sqlTelemetryPruneDays, sqlTelemetryPruneSeries, sqlTelemetryLastAt} {
		args := make([]interface{}, strings.Count(q, "?"))
		for i := range args {
			args[i] = 1
		}
		rows, err := r.store.db.Query(`EXPLAIN QUERY PLAN `+q, args...)
		if err != nil {
			t.Fatalf("%s: %v", q, err)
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
		for _, p := range plan {
			if strings.HasPrefix(p, "SCAN gateway_telemetry_readings") || strings.HasPrefix(p, "SCAN gateway_telemetry_daily") ||
				strings.HasPrefix(p, "SCAN r") || strings.HasPrefix(p, "SCAN d") {
				t.Errorf("%s\nscans: %v", q, plan)
			}
		}
		if !strings.Contains(strings.Join(plan, "\n"), "PRIMARY KEY") && !strings.Contains(strings.Join(plan, "\n"), "INDEX") {
			t.Errorf("%s\nuses no key: %v", q, plan)
		}
	}
}

// Lowering the retention (3650 → 3 days) drops what is older at the next
// prune: the readings, the day rows of the days before, and the series left
// with neither, of a repeater whose readings are all gone. A series id the
// runner had kept for it is forgotten, so a later answer stores under a
// series that exists.
func TestTelemetryRetentionLowered(t *testing.T) {
	r := newTelRig(t)
	r.mustOptIn()
	other := r.addRepeater(0x33)
	n := &telemetryNode{pubkey: r.repHex, observer: gwObserver}
	gone := &telemetryNode{pubkey: other, observer: gwObserver}
	start := r.clock
	for h := 0; h < 10*24; h++ {
		at := start.Add(time.Duration(h) * time.Hour)
		r.tr.record(n, telemetryAnswer{readings: []gateway.Reading{{Name: "voltage", Channel: 1, Value: 4}}}, false, n.observer, at)
		if h < 24 {
			r.tr.record(gone, telemetryAnswer{readings: []gateway.Reading{{Name: "voltage", Channel: 1, Value: 3.5}}}, false, gone.observer, at)
		}
	}
	if r.tr.series.len() != 2 {
		t.Fatalf("%d series ids kept", r.tr.series.len())
	}
	r.clock = start.Add(10 * 24 * time.Hour)
	r.tr.retention = gateway.MaxTelemetryRetentionDays * 24 * time.Hour
	r.tr.lastPrune = time.Time{}
	r.tr.RunOnce(context.Background())
	if n := r.count(`SELECT COUNT(*) FROM gateway_telemetry_readings`); n != 10*24+24 {
		t.Fatalf("pruned %d readings within ten years", 10*24+24-n)
	}
	r.tr.retention = 3 * 24 * time.Hour
	r.tr.lastPrune = time.Time{}
	r.tr.RunOnce(context.Background())
	cutoff := r.clock.Add(-3 * 24 * time.Hour).Unix()
	if n := r.count(`SELECT COUNT(*) FROM gateway_telemetry_readings WHERE at < ?`, cutoff); n != 0 {
		t.Fatalf("%d readings older than three days", n)
	}
	if n := r.count(`SELECT COUNT(*) FROM `+telReadings+` WHERE pubkey = ?`, r.repHex); n != 3*24 {
		t.Fatalf("%d readings of the last three days, want %d", n, 3*24)
	}
	if n := r.count(`SELECT COUNT(*) FROM gateway_telemetry_daily WHERE day < ?`, dayOf(cutoff)); n != 0 {
		t.Fatalf("%d day rows before the cutoff's day", n)
	}
	if n := r.count(`SELECT COUNT(*) FROM gateway_telemetry_series WHERE pubkey = ?`, other); n != 0 {
		t.Fatal("the series of a repeater with nothing left stayed")
	}
	if r.tr.series.len() != 0 {
		t.Fatal("the series ids were kept after their series went")
	}
	// A new series may take a freed id; the old repeater's next answer
	// stores under a series of its own.
	r.tr.record(n, telemetryAnswer{readings: []gateway.Reading{{Name: "temperature", Channel: 1, Value: 7}}}, false, n.observer, r.clock)
	r.tr.record(gone, telemetryAnswer{readings: []gateway.Reading{{Name: "voltage", Channel: 1, Value: 3.25}}}, false, gone.observer, r.clock)
	if got := r.count(`SELECT COUNT(*) FROM `+telReadings+` WHERE pubkey = ? AND name = 'voltage' AND value = 3.25`, other); got != 1 {
		t.Fatal("the answer after the prune is not under its repeater's series")
	}
	if got := r.count(`SELECT COUNT(*) FROM gateway_telemetry_readings WHERE series NOT IN (SELECT id FROM gateway_telemetry_series)`); got != 0 {
		t.Fatalf("%d readings without a series", got)
	}
	if fmt.Sprint(r.dailyRows()[fmt.Sprintf("%.8s/voltage/1/%d", other, dayOf(r.clock.Unix()))]) != fmt.Sprint(telDay{other, "voltage", 1, dayOf(r.clock.Unix()), 1, 3.25, 3.25, 3.25}) {
		t.Fatalf("day row %+v", r.dailyRows())
	}
}

// The runner keeps at most telemetrySeriesPerNode series ids per opted-in
// repeater; past that it starts over, and the readings still go in.
func TestTelemetrySeriesIDsAreBounded(t *testing.T) {
	r := newTelRig(t)
	r.mustOptIn()
	r.tick(0) // loads the one repeater
	n := &telemetryNode{pubkey: r.repHex, observer: gwObserver}
	var rds []gateway.Reading
	for ch := 0; ch < telemetrySeriesPerNode+10; ch++ {
		rds = append(rds, gateway.Reading{Name: "temperature", Channel: ch, Value: 1})
	}
	r.tr.record(n, telemetryAnswer{readings: rds}, false, n.observer, r.clock)
	if k := r.tr.series.len(); k > telemetrySeriesPerNode {
		t.Fatalf("%d series ids kept for one repeater", k)
	}
	if got := r.count(`SELECT COUNT(*) FROM gateway_telemetry_readings`); got != len(rds) {
		t.Fatalf("%d readings stored of %d", got, len(rds))
	}
	r.tr.record(n, telemetryAnswer{readings: rds}, false, n.observer, r.clock.Add(time.Second))
	if got := r.count(`SELECT COUNT(*) FROM gateway_telemetry_series`); got != len(rds) {
		t.Fatalf("%d series for %d names and channels", got, len(rds))
	}
	if k := r.tr.series.len(); k > telemetrySeriesPerNode {
		t.Fatalf("%d series ids kept after the second answer", k)
	}
}

// oldTelemetryTable is the readings table and its indexes as the schema
// step made them before the daily rollup (internal/dbschema/gateway.go then).
var oldTelemetryTable = []string{
	`CREATE TABLE IF NOT EXISTS gateway_telemetry (
			pubkey TEXT NOT NULL,
			at INTEGER NOT NULL,
			name TEXT NOT NULL,
			channel INTEGER NOT NULL,
			value REAL NOT NULL
		)`,
	`CREATE INDEX IF NOT EXISTS idx_gateway_telemetry_node ON gateway_telemetry(pubkey, at)`,
	`CREATE INDEX IF NOT EXISTS idx_gateway_telemetry_at ON gateway_telemetry(at)`,
}

// openAndCloseStore opens the store at path as the ingestor's start does and
// returns the lines it logged that say the old table was dropped.
func openAndCloseStore(t *testing.T, path string) []string {
	t.Helper()
	var buf bytes.Buffer
	prev, flags := log.Writer(), log.Flags()
	log.SetOutput(&buf)
	log.SetFlags(0)
	s, err := OpenStore(path)
	if err == nil {
		s.backfillWg.Wait()
		err = s.Close()
	}
	log.SetOutput(prev)
	log.SetFlags(flags)
	if err != nil {
		t.Fatal(err)
	}
	var out []string
	for _, line := range strings.Split(buf.String(), "\n") {
		if strings.Contains(line, "gateway_telemetry") && strings.Contains(line, "dropped") {
			out = append(out, line)
		}
	}
	return out
}

// At start the ingestor drops the readings table of the older shape, with
// no copy, and logs once how many rows it held. A second start does nothing;
// a fresh database never has the table and logs nothing.
func TestTelemetryOldTableDroppedAtStart(t *testing.T) {
	path := filepath.Join(t.TempDir(), "meshcore.db")
	if lines := openAndCloseStore(t, path); len(lines) != 0 {
		t.Fatalf("a fresh database logged %q", lines)
	}
	rw, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatal(err)
	}
	tables := func() map[string]int {
		t.Helper()
		out := map[string]int{}
		rows, err := rw.Query(`SELECT name FROM sqlite_master WHERE name LIKE 'gateway_telemetry%' OR name LIKE 'idx_gateway_telemetry%'`)
		if err != nil {
			t.Fatal(err)
		}
		defer rows.Close()
		for rows.Next() {
			var name string
			rows.Scan(&name)
			out[name] = -1
			if strings.HasPrefix(name, "gateway_telemetry") {
				var n int
				if err := rw.QueryRow(`SELECT COUNT(*) FROM ` + name).Scan(&n); err != nil {
					t.Fatal(err)
				}
				out[name] = n
			}
		}
		return out
	}
	if _, ok := tables()["gateway_telemetry"]; ok {
		t.Fatal("a fresh database has the old table")
	}
	// An ingestor from before the rollup (or a rollback image) left the table with
	// readings in it.
	for _, q := range oldTelemetryTable {
		if _, err := rw.Exec(q); err != nil {
			t.Fatal(err)
		}
	}
	for i := 0; i < 3; i++ {
		if _, err := rw.Exec(`INSERT INTO gateway_telemetry (pubkey, at, name, channel, value) VALUES ('ab', ?, 'voltage', 1, 4)`, 1000+i); err != nil {
			t.Fatal(err)
		}
	}
	rw.Close()
	lines := openAndCloseStore(t, path)
	if len(lines) != 1 || !strings.Contains(lines[0], "3 rows") {
		t.Fatalf("logged %q, want one line with the 3 rows", lines)
	}
	rw, err = sql.Open("sqlite", path)
	if err != nil {
		t.Fatal(err)
	}
	defer rw.Close()
	got := tables()
	for _, gone := range []string{"gateway_telemetry", "idx_gateway_telemetry_node", "idx_gateway_telemetry_at"} {
		if _, ok := got[gone]; ok {
			t.Errorf("%s still there", gone)
		}
	}
	for _, empty := range []string{"gateway_telemetry_series", "gateway_telemetry_readings", "gateway_telemetry_daily"} {
		if n, ok := got[empty]; !ok || n != 0 {
			t.Errorf("%s: %d rows (there %v)", empty, n, ok)
		}
	}
	rw.Close()
	if lines := openAndCloseStore(t, path); len(lines) != 0 {
		t.Fatalf("the second start logged %q", lines)
	}
}

// A retention above the most is cut to it, with one warning at start
// naming the key and the most; none for a value within it or the default.
func TestTelemetryRetentionWarning(t *testing.T) {
	for _, tc := range []struct {
		cfg  *gateway.Config
		warn bool
	}{
		{&gateway.Config{Telemetry: &gateway.TelemetryConfig{RetentionDays: 3651}}, true},
		{&gateway.Config{Telemetry: &gateway.TelemetryConfig{RetentionDays: 3650}}, false},
		{&gateway.Config{Telemetry: &gateway.TelemetryConfig{RetentionDays: 0}}, false},
		{&gateway.Config{Telemetry: &gateway.TelemetryConfig{RetentionDays: -1}}, false},
		{nil, false},
	} {
		var lines []string
		warnTelemetryRetention(tc.cfg, func(format string, args ...interface{}) { lines = append(lines, fmt.Sprintf(format, args...)) })
		days := 0
		if tc.cfg != nil {
			days = tc.cfg.Telemetry.RetentionDays
		}
		if !tc.warn {
			if len(lines) != 0 {
				t.Errorf("%d days: %q", days, lines)
			}
			continue
		}
		if len(lines) != 1 || !strings.Contains(lines[0], "gateway.telemetry.retentionDays") || !strings.Contains(lines[0], "3651") ||
			!strings.Contains(lines[0], "3650") {
			t.Errorf("%d days: %q", days, lines)
		}
	}
}

// BenchmarkTelemetryRecord is one status answer (18 readings: 7 values and
// 11 rates) stored, for one repeater and with 200 opted in: the series ids
// come from the runner's map, and each reading goes in with its day row in
// the answer's transaction.
func BenchmarkTelemetryRecord(b *testing.B) {
	for _, repeaters := range []int{1, 200} {
		b.Run(fmt.Sprintf("repeaters=%d", repeaters), func(b *testing.B) {
			prev := log.Writer()
			log.SetOutput(io.Discard) // the store's start-up lines would cut into the results
			b.Cleanup(func() { log.SetOutput(prev) })
			store := newTestStore(b)
			gw := newGatewayRunner(store, gatewayTestConfig().Gateway, map[string]gatewayPublisher{})
			me, err := gateway.IdentityFromSeed(seedOf(0x22))
			if err != nil {
				b.Fatal(err)
			}
			tr := newTelemetryRunner(gw, me)
			exec := func(q string, args ...interface{}) {
				if _, err := store.db.Exec(q, args...); err != nil {
					b.Fatal(err)
				}
			}
			exec(`INSERT INTO accounts (account_id, created_at, last_login_at) VALUES (?, 1, 1)`, gwAccount)
			nodes := make([]*telemetryNode, repeaters)
			for i := range nodes {
				pk := fmt.Sprintf("%064x", i+1)
				exec(`INSERT INTO account_node_links (link_id, account_id, pubkey, tier, method, status, proof_hash, created_at)
					VALUES (?, ?, ?, 'verified', 'browser', 'active', 'proof', 1)`, fmt.Sprint("link-", i), gwAccount, pk)
				exec(`INSERT INTO gateway_telemetry_nodes (pubkey, account_id, observer, enabled_at) VALUES (?, ?, ?, 1)`, pk, gwAccount, gwObserver)
				nodes[i] = &telemetryNode{pubkey: pk, observer: gwObserver}
				tr.nodes[pk] = nodes[i]
			}
			// Each repeater's last status, so every answer stores its rates.
			start := time.Unix(1_800_000_000, 0)
			for i, n := range nodes {
				tr.record(n, telemetryAnswer{stats: stats(1000, 10, 20, 30, 40, -110)}, false, n.observer, start.Add(time.Duration(i)*time.Second))
			}
			b.ResetTimer()
			for i := 0; i < b.N; i++ {
				// The k-th answer of its repeater, an hour after the one
				// before, its counters risen a little (the 16-bit duplicate
				// counts never wrap): every rate is stored.
				k := uint32(i/repeaters + 1)
				at := start.Add(time.Duration(k) * time.Hour).Add(time.Duration(i%repeaters) * time.Second)
				tr.record(nodes[i%repeaters], telemetryAnswer{stats: stats(1000+k*3600, 10+k, 20+2*k, 30+3*k, 40+4*k, -110)}, false, nodes[i%repeaters].observer, at)
			}
			b.StopTimer()
			var readings int
			if err := store.db.QueryRow(`SELECT COUNT(*) FROM gateway_telemetry_readings`).Scan(&readings); err != nil {
				b.Fatal(err)
			}
			if got := readings - repeaters*7; got != b.N*18 {
				b.Fatalf("%d readings for %d answers, want 18 each", got, b.N)
			}
			b.ReportMetric(float64(b.Elapsed().Microseconds())/float64(b.N)/18, "µs/reading")
		})
	}
}
