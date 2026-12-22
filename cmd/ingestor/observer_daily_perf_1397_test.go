package main

import (
	"context"
	"fmt"
	"math"
	"math/rand"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/meshcore-analyzer/channelregistry/ownertrend"
	"github.com/meshcore-analyzer/lora"
)

// odPerfObservers and odPerfPerDay are the realistic volume of #1397 M5:
// about 60 observers and 300,000 observations a day.
const (
	odPerfObservers = 60
	odPerfPerDay    = 300000
)

// odSamples is one day's synthetic samples: SNR -15..10 dB, frames of
// 20-200 bytes, four in five with a score, every tenth observer an LR11x0
// that scores as if at SF10.
func odSamples(rng *rand.Rand, n int) map[string]*odAcc {
	accs := map[string]*odAcc{}
	for i := 0; i < n; i++ {
		o := rng.Intn(odPerfObservers)
		id := fmt.Sprintf("%064x", o)
		a := accs[id]
		if a == nil {
			a = &odAcc{}
			accs[id] = a
		}
		a.observations++
		snr := -15 + rng.Float64()*25
		a.snr = append(a.snr, snr)
		if rng.Intn(5) == 0 {
			continue
		}
		a.scored++
		sf := 8
		if o%10 == 0 {
			sf = 10
		}
		plen := 20 + rng.Intn(181)
		if thr, ok := lora.InferThreshold(snr, math.Trunc(lora.PacketScore(snr, sf, plen)*1000), plen); ok {
			a.threshold = append(a.threshold, thr)
		}
	}
	return accs
}

// BenchmarkSummariseObserverDay1397 is the in-memory part of one day at
// the realistic volume: the medians and quartiles of 60 observers' samples
// (300,000 observations).
//
//	go test -run '^$' -bench SummariseObserverDay1397 -benchmem .
func BenchmarkSummariseObserverDay1397(b *testing.B) {
	base := odSamples(rand.New(rand.NewSource(1397)), odPerfPerDay)
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		b.StopTimer()
		accs := make(map[string]*odAcc, len(base))
		for id, a := range base { // medianIQR sorts in place: summarise fresh copies
			accs[id] = &odAcc{observations: a.observations, scored: a.scored,
				snr: append([]float64(nil), a.snr...), threshold: append([]float64(nil), a.threshold...)}
		}
		b.StartTimer()
		if rows := summariseObserverDay(accs, 8); len(rows) != odPerfObservers {
			b.Fatalf("%d rows", len(rows))
		}
	}
}

// TestObserverDailyTiming1397 measures the daily observer summary on a
// synthetic DB at the realistic volume: 60 observers and two days of
// 300,000 observations each (one transmission per five observations, frames
// of 20-200 bytes in observations.raw_hex, four in five scored, every tenth
// observer an LR11x0). It reports the run over both days (the backfill) and
// the daily run (one day): the run time, the longest write transaction and
// the longest read, both of which hold the ingestor's one connection,
// so the longest read is the longest ingest can wait behind the summary.
// Opt-in, as seeding takes a while:
//
//	CORESCOPE_OBSERVER_DAILY_PERF=1 go test -run TestObserverDailyTiming1397 -v -timeout 20m .
func TestObserverDailyTiming1397(t *testing.T) {
	if os.Getenv("CORESCOPE_OBSERVER_DAILY_PERF") == "" {
		t.Skip("set CORESCOPE_OBSERVER_DAILY_PERF=1 to time the daily observer summary on a 600k-observation fixture")
	}
	const days = 2
	s, err := OpenStore(filepath.Join(t.TempDir(), "observer-daily-perf.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { s.Close() })
	s.WaitForAsyncMigrations()

	now := mustTime("2026-12-15T00:30:00Z")
	firstDay := ownertrend.DayStart(now.UnixMilli()) - days*ownertrend.DayMs
	rng := rand.New(rand.NewSource(1397))
	seedStart := time.Now()
	tx, err := s.db.Begin()
	if err != nil {
		t.Fatal(err)
	}
	for o := 0; o < odPerfObservers; o++ {
		if _, err := tx.Exec(`INSERT INTO observers (id, name, first_seen, last_seen) VALUES (?, ?, '2026-01-01T00:00:00Z', '2026-12-14T00:00:00Z')`,
			fmt.Sprintf("%064x", o+1), fmt.Sprintf("Observer %d", o)); err != nil {
			t.Fatal(err)
		}
	}
	insTx, err := tx.Prepare(`INSERT INTO transmissions (raw_hex, hash, first_seen, route_type, payload_type) VALUES ('00', ?, ?, 1, 5)`)
	if err != nil {
		t.Fatal(err)
	}
	insObs, err := tx.Prepare(`INSERT INTO observations (transmission_id, observer_idx, snr, score, path_json, timestamp, raw_hex) VALUES (?, ?, ?, ?, ?, ?, ?)`)
	if err != nil {
		t.Fatal(err)
	}
	hex := strings.Repeat("a5", 200)
	var txID int64
	for d := 0; d < days; d++ {
		dayStart := firstDay/1000 + int64(d)*86400
		for i := 0; i < odPerfPerDay; i++ {
			at := dayStart + int64(i)*86400/odPerfPerDay
			if i%5 == 0 {
				res, err := insTx.Exec(fmt.Sprintf("p%02d%07d", d, i), time.Unix(at, 0).UTC().Format(time.RFC3339))
				if err != nil {
					t.Fatal(err)
				}
				txID, _ = res.LastInsertId()
			}
			o := rng.Intn(odPerfObservers)
			snr := math.Round((-15+rng.Float64()*25)*4) / 4
			plen := 20 + rng.Intn(181)
			var score any
			if rng.Intn(5) != 0 {
				sf := 8
				if o%10 == 0 {
					sf = 10
				}
				score = math.Trunc(lora.PacketScore(snr, sf, plen) * 1000)
			}
			if _, err := insObs.Exec(txID, o+1, snr, score, fmt.Sprintf(`["%02x"]`, i%5), at, hex[:2*plen]); err != nil {
				t.Fatal(err)
			}
		}
	}
	insTx.Close()
	insObs.Close()
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
	t.Logf("seeded %d observers, %d observations over %d days in %s", odPerfObservers, days*odPerfPerDay, days, time.Since(seedStart).Round(time.Millisecond))

	observerDailyPause = 0
	t.Cleanup(func() { observerDailyPause = 200 * time.Millisecond })
	oc := observerDailyConfig{packetDays: days + 1, sf: 8}
	start := time.Now()
	res, err := s.RunObserverDaily(context.Background(), now, oc)
	if err != nil {
		t.Fatal(err)
	}
	t.Logf("backfill: %d days (%d backfilled), %d rows in %s; longest write hold %s, longest read %s",
		res.Days, res.Backfilled, res.Rows, time.Since(start).Round(time.Millisecond), res.MaxHold.Round(time.Microsecond), res.MaxRead.Round(time.Microsecond))
	if res.Days != days || res.Rows != days*odPerfObservers {
		t.Fatalf("backfill %+v", res)
	}

	if _, err := s.db.Exec(`DELETE FROM observer_daily_days WHERE day = ?`, ownertrend.DayKey(now.UnixMilli()-ownertrend.DayMs)); err != nil {
		t.Fatal(err)
	}
	start = time.Now()
	res, err = s.RunObserverDaily(context.Background(), now, oc)
	if err != nil {
		t.Fatal(err)
	}
	t.Logf("daily run: %d day, %d rows in %s; longest write hold %s, longest read %s",
		res.Days, res.Rows, time.Since(start).Round(time.Millisecond), res.MaxHold.Round(time.Microsecond), res.MaxRead.Round(time.Microsecond))
	if res.Days != 1 {
		t.Fatalf("daily run %+v", res)
	}

	// The summary is right at scale: SF8 observers infer -10 dB, LR11x0s -15.
	rows, err := s.db.Query(`SELECT observer_id, threshold_median, threshold_count FROM observer_daily WHERE day = ?`, ownertrend.DayKey(now.UnixMilli()-ownertrend.DayMs))
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	for rows.Next() {
		var id string
		var med float64
		var n int
		if err := rows.Scan(&id, &med, &n); err != nil {
			t.Fatal(err)
		}
		var o int
		fmt.Sscanf(id, "%x", &o)
		want := -10.0
		if (o-1)%10 == 0 {
			want = -15
		}
		if math.Abs(med-want) > 0.05 || n < 1000 {
			t.Errorf("observer %d: threshold %v over %d, want %v", o-1, med, n, want)
		}
	}
	// Budgets far above the measured values, so only a regression of an
	// order of magnitude fails.
	if res.MaxHold > 250*time.Millisecond {
		t.Errorf("a daily write held the writer %s (budget 250 ms)", res.MaxHold)
	}
	if res.MaxRead > 500*time.Millisecond {
		t.Errorf("a read held the connection %s (budget 500 ms)", res.MaxRead)
	}
}
