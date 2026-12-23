package main

import (
	"database/sql"
	"fmt"
	"io"
	"log"
	"math/rand"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"testing"
	"time"

	"github.com/meshcore-analyzer/dbschema"
	"github.com/meshcore-analyzer/gateway"
)

// The new storage, the server side: the readings come from the
// series, readings and daily tables only, and a rollback image still starts
// on a database the new schema step made.

// oldTelemetrySchema replays testdata/gateway_telemetry_old/schema.sql as
// ensureGatewayTelemetrySchema did before the new tables: each statement, and each
// column add only when the column is missing.
func oldTelemetrySchema(t *testing.T, rw *sql.DB) {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join("testdata", "gateway_telemetry_old", "schema.sql"))
	if err != nil {
		t.Fatal(err)
	}
	var stmt []string
	for _, line := range strings.Split(string(raw), "\n") {
		switch {
		case strings.HasPrefix(line, "-- column "):
			f := strings.SplitN(strings.TrimPrefix(line, "-- column "), " ", 2)
			has, err := dbschema.TableHasColumn(rw, "gateway_telemetry_nodes", f[0])
			if err != nil {
				t.Fatal(err)
			}
			if !has {
				if _, err := rw.Exec(`ALTER TABLE gateway_telemetry_nodes ADD COLUMN ` + f[0] + ` ` + f[1]); err != nil {
					t.Fatal(err)
				}
			}
		case strings.HasPrefix(line, "--"):
		case strings.TrimSpace(line) == ";":
			if _, err := rw.Exec(strings.Join(stmt, "\n")); err != nil {
				t.Fatalf("%s: %v", strings.Join(stmt, "\n"), err)
			}
			stmt = nil
		default:
			stmt = append(stmt, line)
		}
	}
	if len(stmt) != 0 && strings.TrimSpace(strings.Join(stmt, "")) != "" {
		t.Fatalf("a statement without its end: %q", stmt)
	}
}

// A rollback image starts (architecture, not a live rollback): on a
// database the new schema step made, the old telemetry statements run
// without an error and recreate an empty gateway_telemetry, and the old
// server's six-table probe then latches. The new server's probe still
// latches on the same database, and an old image's insert works.
func TestGatewayTelemetryRollbackImageStarts(t *testing.T) {
	var oldProbe int
	db := gwSchemaTestDB(t, func(rw *sql.DB) {
		if err := dbschema.EnsureGateway(rw); err != nil {
			t.Fatal(err)
		}
		if err := rw.QueryRow(probeOldTelemetry(t)).Scan(&oldProbe); err != nil {
			t.Fatal(err)
		}
		if oldProbe != 0 {
			t.Fatal("setup: the old probe latched before the old statements ran")
		}
		oldTelemetrySchema(t, rw)
		oldTelemetrySchema(t, rw) // and again at its next start
		if err := rw.QueryRow(probeOldTelemetry(t)).Scan(&oldProbe); err != nil {
			t.Fatal(err)
		}
		if _, err := rw.Exec(`INSERT INTO gateway_telemetry (pubkey, at, name, channel, value) VALUES ('ab', 1, 'voltage', 1, 4)`); err != nil {
			t.Fatal(err)
		}
	})
	if oldProbe != 1 {
		t.Fatalf("the old probe gives %d on a database the old statements ran on", oldProbe)
	}
	if !db.hasGatewayTelemetry() {
		t.Fatal("the new probe does not latch beside the old table")
	}
}

func probeOldTelemetry(t *testing.T) string {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join("testdata", "gateway_telemetry_old", "probe.sql"))
	if err != nil {
		t.Fatal(err)
	}
	return string(raw)
}

// The series read finds the repeater's series by the unique key and reads
// each series' range through the readings' primary key, in that order: no
// scan of the readings, however many repeaters there are, and no sort.
func TestGatewayTelemetrySeriesQueryPlan(t *testing.T) {
	e := newGwTelEnv(t, nil)
	for _, c := range []struct {
		query, want string
		args        []interface{}
	}{
		{sqlGatewayTelemetrySeriesKeys, "(pubkey=?)", []interface{}{e.target}},
		{sqlGatewayTelemetrySeries, "PRIMARY KEY (series=? AND at>? AND at<?)", []interface{}{e.target, 0, 1 << 40}},
	} {
		rows, err := e.srv.db.conn.Query(`EXPLAIN QUERY PLAN `+c.query, c.args...)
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
		all := strings.Join(plan, "\n")
		if !strings.Contains(all, c.want) || !strings.Contains(all, "(pubkey=?)") {
			t.Fatalf("%s\nplan:\n%s", c.query, all)
		}
		if strings.Contains(all, "SCAN") || strings.Contains(all, "TEMP B-TREE") {
			t.Fatalf("%s\nscans or sorts:\n%s", c.query, all)
		}
	}
}

// Past the cap the read keeps exactly the newest rows, whatever the series
// and the order they are read in: checked against sorting every reading,
// for caps around the count, on several random stores (each at once only,
// so the newest set is one set).
func TestGatewayTelemetrySeriesNewestMatchesSort(t *testing.T) {
	for seed := int64(1); seed <= 4; seed++ {
		rnd := rand.New(rand.NewSource(seed))
		e := newGwTelEnv(t, nil)
		now := e.clock.Unix()
		type pt struct {
			key string
			at  int64
		}
		var every []pt
		used := map[int64]bool{}
		for s := 0; s < 6; s++ {
			name := fmt.Sprintf("s%d", s)
			for k := rnd.Intn(40); k >= 0; k-- {
				at := now - rnd.Int63n(5000)
				if used[at] {
					continue
				}
				used[at] = true
				e.seedReading(e.target, at, name, s%2, float64(at%7))
				every = append(every, pt{fmt.Sprint(name, "/", s%2), at})
			}
		}
		sort.Slice(every, func(i, j int) bool { return every[i].at > every[j].at })
		for _, limit := range []int{1, 2, 7, len(every) / 2, len(every) - 1, len(every), len(every) + 3} {
			if limit < 1 {
				continue
			}
			got, err := e.srv.db.GatewayTelemetrySeries(t.Context(), e.target, now-6000, now, limit)
			if err != nil {
				t.Fatal(err)
			}
			want := map[string][]int64{}
			for _, p := range every[:min(limit, len(every))] {
				want[p.key] = append(want[p.key], p.at)
			}
			have := map[string][]int64{}
			for _, s := range got {
				k := fmt.Sprint(s.Name, "/", s.Channel)
				for _, p := range s.Points {
					have[k] = append(have[k], int64(p[0]))
				}
				if !sort.SliceIsSorted(have[k], func(i, j int) bool { return have[k][i] < have[k][j] }) {
					t.Fatalf("seed %d limit %d: %s not oldest first: %v", seed, limit, k, have[k])
				}
			}
			for k := range want {
				sort.Slice(want[k], func(i, j int) bool { return want[k][i] < want[k][j] })
			}
			if fmt.Sprint(have) != fmt.Sprint(want) {
				t.Fatalf("seed %d limit %d of %d:\nhave %v\nwant %v", seed, limit, len(every), have, want)
			}
		}
	}
}

// The cap counts rows over all series: within it every reading of the
// window is read; past it the newest, whichever series they are in, each
// series still oldest first.
func TestGatewayTelemetrySeriesCapAcrossSeries(t *testing.T) {
	e := newGwTelEnv(t, nil)
	now := e.clock.Unix()
	for i := int64(0); i < 4; i++ {
		e.seedReading(e.target, now-10*i, "voltage", 1, float64(i))
		e.seedReading(e.target, now-10*i-5, "uptime_secs", 0, float64(100+i))
	}
	e.seedReading(e.target, now-1000, "voltage", 1, 9) // before since
	read := func(limit int) map[string][]GatewayTelemetryPoint {
		t.Helper()
		got, err := e.srv.db.GatewayTelemetrySeries(t.Context(), e.target, now-100, now, limit)
		if err != nil {
			t.Fatal(err)
		}
		out := map[string][]GatewayTelemetryPoint{}
		for i, s := range got {
			if i > 0 && (got[i-1].Channel > s.Channel || (got[i-1].Channel == s.Channel && got[i-1].Name > s.Name)) {
				t.Fatalf("series out of order: %v", got)
			}
			out[fmt.Sprint(s.Name, "/", s.Channel)] = s.Points
		}
		return out
	}
	pt := func(at int64, v float64) GatewayTelemetryPoint { return GatewayTelemetryPoint{float64(at), v} }
	all := read(8)
	if fmt.Sprint(all) != fmt.Sprint(map[string][]GatewayTelemetryPoint{
		"voltage/1":     {pt(now-30, 3), pt(now-20, 2), pt(now-10, 1), pt(now, 0)},
		"uptime_secs/0": {pt(now-35, 103), pt(now-25, 102), pt(now-15, 101), pt(now-5, 100)},
	}) {
		t.Fatalf("within the cap: %v", all)
	}
	newest := read(3)
	if fmt.Sprint(newest) != fmt.Sprint(map[string][]GatewayTelemetryPoint{
		"voltage/1":     {pt(now-10, 1), pt(now, 0)},
		"uptime_secs/0": {pt(now-5, 100)},
	}) {
		t.Fatalf("past the cap: %v", newest)
	}
	if got := read(0); len(got) != 0 {
		t.Fatalf("a cap of 0 read %v", got)
	}
}

// BenchmarkGatewayTelemetrySeries7d is today's GET's read (AGENTS.md rule 0):
// one repeater's last 7 days, 19 series hourly (3,192 readings), from a
// database on disk through the server's read-only connection, with 1 and
// with 200 repeaters stored. A third case asks every 15 minutes (the
// shortest interval): 12,768 readings, past the cap, of which the newest
// 5,000 are kept.
func BenchmarkGatewayTelemetrySeries7d(b *testing.B) {
	names := []string{gateway.StatUptime, gateway.StatNoiseFloor, gateway.StatLastRSSI, gateway.StatLastSNR,
		gateway.StatTxQueue, gateway.StatErrFlags, gateway.StatTxAirPct, gateway.StatRxAirPct, gateway.StatRecvPerHour,
		gateway.StatSentPerHour, gateway.StatRecvFloodPerHour, gateway.StatRecvDirectPerHour, gateway.StatSentFloodPerHour,
		gateway.StatSentDirectPerHour, gateway.StatFloodDupsPerHour, gateway.StatDirectDupsPerHour, gateway.StatRecvErrorsPerHour}
	type series struct {
		name    string
		channel int
	}
	var all []series
	for _, n := range names {
		all = append(all, series{n, 0})
	}
	all = append(all, series{gateway.SensorVoltage, 1}, series{"temperature", 1})
	now := time.Unix(1_800_000_000, 0)
	for _, tc := range []struct {
		repeaters int
		every     time.Duration
	}{{1, time.Hour}, {200, time.Hour}, {1, 15 * time.Minute}} {
		repeaters, every := tc.repeaters, tc.every
		b.Run(fmt.Sprintf("repeaters=%d/every=%v", repeaters, every), func(b *testing.B) {
			prev := log.Writer()
			log.SetOutput(io.Discard) // the database's own lines would cut into the results
			b.Cleanup(func() { log.SetOutput(prev) })
			path := filepath.Join(b.TempDir(), "gw.db")
			rw, err := sql.Open("sqlite", path)
			if err != nil {
				b.Fatal(err)
			}
			must := func(_ sql.Result, err error) {
				if err != nil {
					b.Fatal(err)
				}
			}
			must(rw.Exec(`CREATE TABLE observers (id TEXT PRIMARY KEY, name TEXT, iata TEXT)`))
			if err := dbschema.EnsureGateway(rw); err != nil {
				b.Fatal(err)
			}
			tx, err := rw.Begin()
			if err != nil {
				b.Fatal(err)
			}
			addSeries, _ := tx.Prepare(`INSERT INTO gateway_telemetry_series (pubkey, name, channel) VALUES (?, ?, ?)`)
			addReading, _ := tx.Prepare(`INSERT INTO gateway_telemetry_readings (series, at, value) VALUES (?, ?, ?)`)
			turns := int(7 * 24 * time.Hour / every)
			for r := 0; r < repeaters; r++ {
				pk := fmt.Sprintf("%064x", r+1)
				for _, s := range all {
					res, err := addSeries.Exec(pk, s.name, s.channel)
					if err != nil {
						b.Fatal(err)
					}
					id, _ := res.LastInsertId()
					for h := 0; h < turns; h++ {
						must(addReading.Exec(id, now.Add(-time.Duration(h)*every).Unix()+int64(r), float64(h%97)/4))
					}
				}
			}
			addSeries.Close()
			addReading.Close()
			must(tx.Exec(`INSERT INTO gateway_telemetry_daily (series, day, n, sum, min, max)
				SELECT series, at / 86400, COUNT(*), SUM(value), MIN(value), MAX(value) FROM gateway_telemetry_readings GROUP BY series, at / 86400`))
			if err := tx.Commit(); err != nil {
				b.Fatal(err)
			}
			rw.Close()
			db, err := OpenDB(path)
			if err != nil {
				b.Fatal(err)
			}
			defer db.Close()
			if !db.hasGatewayTelemetry() {
				b.Fatal("the telemetry tables are not detected")
			}
			pk := fmt.Sprintf("%064x", repeaters/2+1)
			since := now.Add(-gwTelemetryWindow).Unix()
			until := now.Unix() + int64(repeaters) // each repeater's readings run up to now + its index
			ctx := b.Context()
			got, err := db.GatewayTelemetrySeries(ctx, pk, since, until, gwTelemetryMaxRows)
			if err != nil {
				b.Fatal(err)
			}
			points := 0
			for _, s := range got {
				points += len(s.Points)
			}
			want := len(all) * turns
			if want > gwTelemetryMaxRows {
				want = gwTelemetryMaxRows
			}
			if len(got) != len(all) || points != want {
				b.Fatalf("%d series, %d points; want %d, %d", len(got), points, len(all), want)
			}
			b.ReportAllocs()
			b.ResetTimer()
			for i := 0; i < b.N; i++ {
				if _, err := db.GatewayTelemetrySeries(ctx, pk, since, until, gwTelemetryMaxRows); err != nil {
					b.Fatal(err)
				}
			}
		})
	}
}
