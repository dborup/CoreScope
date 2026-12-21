package main

import (
	"bytes"
	"context"
	"database/sql"
	"fmt"
	"log"
	"math"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/meshcore-analyzer/lora"
)

// #1397 M5: the daily per-observer summary (observer_daily.go).

type odFixture struct {
	t   *testing.T
	s   *Store
	seq int
}

func newODFixture(t *testing.T) *odFixture {
	t.Helper()
	observerDailyPause = 0
	t.Cleanup(func() { observerDailyPause = 200 * time.Millisecond })
	return &odFixture{t: t, s: newTestStore(t)}
}

func (f *odFixture) exec(q string, args ...any) sql.Result {
	f.t.Helper()
	res, err := f.s.db.Exec(q, args...)
	if err != nil {
		f.t.Fatalf("%s: %v", q, err)
	}
	return res
}

// observer adds an observers row and returns its rowid.
func (f *odFixture) observer(id string) int64 {
	f.t.Helper()
	res := f.exec(`INSERT INTO observers (id, name, first_seen, last_seen) VALUES (?, ?, '2026-11-01T00:00:00Z', '2026-12-15T00:00:00Z')`, id, "obs "+id[:4])
	rowid, _ := res.LastInsertId()
	return rowid
}

// obs adds a transmission with one observation by observer at at (RFC 3339):
// snr and score nil-able, a frame of plen bytes (0: no raw_hex).
func (f *odFixture) obs(at string, observer int64, snr, score any, plen int) {
	f.t.Helper()
	f.seq++
	res := f.exec(`INSERT INTO transmissions (raw_hex, hash, first_seen, route_type, payload_type) VALUES ('00', ?, ?, 1, 5)`,
		fmt.Sprintf("od%06d", f.seq), at)
	txID, _ := res.LastInsertId()
	var raw any
	if plen > 0 {
		raw = strings.Repeat("ab", plen)
	}
	var obsArg any
	if observer > 0 {
		obsArg = observer
	}
	f.exec(`INSERT INTO observations (transmission_id, observer_idx, snr, score, path_json, timestamp, raw_hex) VALUES (?, ?, ?, ?, '[]', ?, ?)`,
		txID, obsArg, snr, score, mustTime(at).Unix(), raw)
}

// scored adds an observation whose score a radio scoring at scoreSF gave a
// frame of plen bytes at snr, reported as the firmware does: (int)(score*1000).
func (f *odFixture) scored(at string, observer int64, snr float64, scoreSF, plen int) {
	f.t.Helper()
	f.obs(at, observer, snr, math.Trunc(lora.PacketScore(snr, scoreSF, plen)*1000), plen)
}

func (f *odFixture) run(now time.Time, oc observerDailyConfig) DailyRunResult {
	f.t.Helper()
	res, err := f.s.RunObserverDaily(context.Background(), now, oc)
	if err != nil {
		f.t.Fatalf("RunObserverDaily: %v", err)
	}
	return res
}

// odRow is one observer_daily row as read back.
type odRow struct {
	observations, scored, snrCount, sf, thrCount  int
	lowSNR, lowSNR1000                            int
	snrMedian, marginMedian, thrMedian, thrSpread sql.NullFloat64
}

func (f *odFixture) rows() map[string]odRow {
	f.t.Helper()
	rs, err := f.s.db.Query(`SELECT day, observer_id, observations, scored, snr_count, snr_median, sf, margin_median,
		threshold_count, threshold_median, threshold_spread, low_snr_count, low_snr_score_1000 FROM observer_daily`)
	if err != nil {
		f.t.Fatal(err)
	}
	defer rs.Close()
	out := map[string]odRow{}
	for rs.Next() {
		var day, id string
		var r odRow
		if err := rs.Scan(&day, &id, &r.observations, &r.scored, &r.snrCount, &r.snrMedian, &r.sf, &r.marginMedian,
			&r.thrCount, &r.thrMedian, &r.thrSpread, &r.lowSNR, &r.lowSNR1000); err != nil {
			f.t.Fatal(err)
		}
		out[day+" "+id] = r
	}
	return out
}

// days is observer_daily_days as day → backfilled.
func (f *odFixture) days() map[string]bool {
	f.t.Helper()
	rs, err := f.s.db.Query(`SELECT day, backfilled FROM observer_daily_days`)
	if err != nil {
		f.t.Fatal(err)
	}
	defer rs.Close()
	out := map[string]bool{}
	for rs.Next() {
		var day string
		var b bool
		if err := rs.Scan(&day, &b); err != nil {
			f.t.Fatal(err)
		}
		out[day] = b
	}
	return out
}

func near(v sql.NullFloat64, want, tol float64) bool {
	return v.Valid && math.Abs(v.Float64-want) <= tol
}

var (
	odKeyA = ndKey64("a1") // an SX1262 at SF8
	odKeyB = ndKey64("b2") // an LR1110: scores as if at SF10
	odKeyC = ndKey64("c3") // older software: no score
	odSF8  = observerDailyConfig{packetDays: 30, sf: 8}
)

// One day, three observers: the counts, the medians, the margin at the
// network SF and the inferred threshold, including the M0 finding (an
// LR11x0 observer infers to -15 dB on an SF8 network).
func TestObserverDailySummary1397(t *testing.T) {
	f := newODFixture(t)
	a, b, c := f.observer(odKeyA), f.observer(strings.ToUpper(odKeyB)), f.observer(odKeyC)
	// A: five invertible observations; SNRs -6, -4, -2, 0, 2.
	for i, snr := range []float64{-6, -4, -2, 0, 2} {
		f.scored(fmt.Sprintf("2026-12-14T0%d:00:00Z", i+1), a, snr, 8, 40+20*i)
	}
	f.obs("2026-12-14T07:00:00Z", a, 9.0, 1000.0, 30) // clamped: scored, not inverted
	f.obs("2026-12-14T08:00:00Z", a, -1.0, 20.0, 250) // penalty 0.023: scored, not inverted
	f.obs("2026-12-14T09:00:00Z", a, nil, nil, 50)    // neither SNR nor score
	// B: four observations scored at SF10 on the SF8 network.
	for i, snr := range []float64{-9, -7, -5, -3} {
		f.scored(fmt.Sprintf("2026-12-14T1%d:30:00Z", i), b, snr, 10, 60)
	}
	// C: SNR only.
	f.obs("2026-12-14T20:00:00Z", c, -3.0, nil, 40)
	f.obs("2026-12-14T21:00:00Z", c, -1.0, nil, 40)
	// Without an observer: left out.
	f.obs("2026-12-14T22:00:00Z", 0, -1.0, 400.0, 40)

	res := f.run(ndNow, odSF8)
	if res.Days != 1 || res.Rows != 3 {
		t.Fatalf("result %+v, want 1 day of 3 rows", res)
	}
	rows := f.rows()
	if len(rows) != 3 {
		t.Fatalf("rows %v", rows)
	}

	ra := rows["2026-12-14 "+odKeyA]
	if ra.observations != 8 || ra.scored != 7 || ra.snrCount != 7 || ra.thrCount != 5 || ra.sf != 8 {
		t.Fatalf("A counts %+v", ra)
	}
	// SNRs -6 -4 -2 -1 0 2 9: median -1; margin at SF8 is -1 - (-10).
	if !near(ra.snrMedian, -1, 1e-9) || !near(ra.marginMedian, 9, 1e-9) {
		t.Fatalf("A SNR %v margin %v", ra.snrMedian, ra.marginMedian)
	}
	if !near(ra.thrMedian, -10, 0.02) || !ra.thrSpread.Valid || ra.thrSpread.Float64 > 0.03 {
		t.Fatalf("A threshold %v spread %v, want -10 and tight", ra.thrMedian, ra.thrSpread)
	}

	rb := rows["2026-12-14 "+odKeyB] // stored lower case
	if rb.observations != 4 || rb.scored != 4 || rb.thrCount != 4 {
		t.Fatalf("B counts %+v", rb)
	}
	if !near(rb.thrMedian, -15, 0.02) || !near(rb.marginMedian, -6+10, 1e-9) {
		t.Fatalf("B threshold %v margin %v, want -15 and 4", rb.thrMedian, rb.marginMedian)
	}

	rc := rows["2026-12-14 "+odKeyC]
	if rc.observations != 2 || rc.scored != 0 || rc.snrCount != 2 || rc.thrCount != 0 || rc.thrMedian.Valid || rc.thrSpread.Valid {
		t.Fatalf("C %+v", rc)
	}
	if !near(rc.snrMedian, -2, 1e-9) || !near(rc.marginMedian, 8, 1e-9) {
		t.Fatalf("C SNR %v margin %v", rc.snrMedian, rc.marginMedian)
	}
	if d := f.days(); len(d) != 1 || d["2026-12-14"] {
		t.Fatalf("days %v, want 2026-12-14 not backfilled", d)
	}
}

// The low-SNR counts (M0 addendum): low_snr_count is the observations with a
// score and SNR < 0 dB, low_snr_score_1000 those of them scored exactly 1000.
// An uploader that fills in 1000 on every packet shows as all of them; a real
// radio at the network SF scores 1000 on none.
func TestObserverDailyLowSNRCounts1397(t *testing.T) {
	const day = "2026-12-14"
	type sample struct {
		snr, score any
		plen       int
	}
	radio := func(snr float64, sf, plen int) sample {
		return sample{snr, math.Trunc(lora.PacketScore(snr, sf, plen) * 1000), plen}
	}
	for _, c := range []struct {
		name               string
		samples            []sample
		scored, snrCount   int
		lowSNR, lowSNR1000 int
	}{
		{"a constant 1000 at -11 dB", []sample{
			{-11.0, 1000.0, 40}, {-11.0, 1000.0, 60}, {-11.0, 1000.0, 80}, {-11.0, 1000.0, 100}, {-11.0, 1000.0, 120},
		}, 5, 5, 5, 5},
		{"a real SF8 radio", []sample{
			radio(-11, 8, 40), // below the threshold: 0
			radio(-7, 8, 40), radio(-3, 8, 60), radio(-0.25, 8, 20),
			radio(12, 8, 20), // clamped to 1000, but not at a low SNR
		}, 5, 5, 4, 0},
		{"0 dB is not low", []sample{{0.0, 1000.0, 40}, {-0.25, 1000.0, 40}, {0.25, 1000.0, 40}}, 3, 3, 1, 1},
		{"only exactly 1000 counts", []sample{{-5.0, 999.0, 40}, {-5.0, 1000.0, 40}}, 2, 2, 2, 1},
		{"no score", []sample{{-11.0, nil, 40}, {-4.0, nil, 40}}, 0, 2, 0, 0},
		{"a score without an SNR", []sample{{nil, 1000.0, 40}}, 1, 0, 0, 0},
		{"a frame is not needed", []sample{{-11.0, 1000.0, 0}}, 1, 1, 1, 1},
	} {
		t.Run(c.name, func(t *testing.T) {
			f := newODFixture(t)
			a := f.observer(odKeyA)
			for i, s := range c.samples {
				f.obs(fmt.Sprintf("%sT10:%02d:00Z", day, i), a, s.snr, s.score, s.plen)
			}
			f.run(ndNow, odSF8)
			r := f.rows()[day+" "+odKeyA]
			if r.observations != len(c.samples) || r.scored != c.scored || r.snrCount != c.snrCount {
				t.Fatalf("counts %+v", r)
			}
			if r.lowSNR != c.lowSNR || r.lowSNR1000 != c.lowSNR1000 {
				t.Errorf("low SNR %d, of them 1000 %d; want %d, %d", r.lowSNR, r.lowSNR1000, c.lowSNR, c.lowSNR1000)
			}
		})
	}
}

// Ingest stores the SNR an observer sent, however absurd. Such a value counts
// as missing: it must neither overflow a median nor fail a CHECK, which would
// stop the pass for every observer and every older day.
func TestObserverDailyAbsurdSNR1397(t *testing.T) {
	f := newODFixture(t)
	a, b := f.observer(odKeyA), f.observer(odKeyB)
	f.obs("2026-12-13T10:00:00Z", b, -3.0, nil, 40) // an older day
	for i, snr := range []float64{-1e308, 1e308, 1e308, 1e307, 100.25, -100.25} {
		f.obs(fmt.Sprintf("2026-12-14T10:%02d:00Z", i), a, snr, 500.0, 40)
	}
	f.obs("2026-12-14T11:00:00Z", b, 100.0, nil, 40)
	f.obs("2026-12-14T11:01:00Z", b, -100.0, nil, 40)
	f.run(ndNow, odSF8)
	rows := f.rows()
	r, ok := rows["2026-12-14 "+odKeyA]
	if !ok || r.observations != 6 || r.scored != 6 || r.snrCount != 0 || r.lowSNR != 0 || r.thrCount != 0 ||
		r.snrMedian.Valid || r.marginMedian.Valid || r.thrMedian.Valid || r.thrSpread.Valid {
		t.Errorf("absurd SNRs: row %+v (present %v), want 6 observations and no SNR", r, ok)
	}
	if r := rows["2026-12-14 "+odKeyB]; r.snrCount != 2 || !near(r.snrMedian, 0, 0) {
		t.Errorf("+-100 dB: row %+v, want both counted", r)
	}
	if _, ok := rows["2026-12-13 "+odKeyB]; !ok {
		t.Error("the older day was not written")
	}
}

// The margin follows the configured network SF, which is stored with the
// row; an SF without a firmware threshold leaves the margin NULL.
func TestObserverDailyNetworkSF1397(t *testing.T) {
	for _, c := range []struct {
		sf     int
		margin sql.NullFloat64
	}{
		{7, sql.NullFloat64{Float64: -3 + 7.5, Valid: true}},
		{11, sql.NullFloat64{Float64: -3 + 17.5, Valid: true}},
		{6, sql.NullFloat64{}},
	} {
		f := newODFixture(t)
		a := f.observer(odKeyA)
		f.obs("2026-12-14T10:00:00Z", a, -3.0, nil, 40)
		f.run(ndNow, observerDailyConfig{packetDays: 30, sf: c.sf})
		r := f.rows()["2026-12-14 "+odKeyA]
		if r.sf != c.sf || r.marginMedian != c.margin || !near(r.snrMedian, -3, 0) {
			t.Errorf("sf %d: row %+v, want margin %v", c.sf, r, c.margin)
		}
	}
}

// A UTC day is [00:00:00, 24:00:00); today is never written.
func TestObserverDailyUTCDayBoundaries1397(t *testing.T) {
	f := newODFixture(t)
	a := f.observer(odKeyA)
	f.obs("2026-12-13T23:59:59Z", a, -1.0, nil, 40)
	f.obs("2026-12-14T00:00:00Z", a, -2.0, nil, 40)
	f.obs("2026-12-14T23:59:59Z", a, -4.0, nil, 40)
	f.obs("2026-12-15T00:00:00Z", a, -8.0, nil, 40)
	f.run(ndNow, odSF8)
	rows := f.rows()
	if len(rows) != 2 || rows["2026-12-13 "+odKeyA].observations != 1 || rows["2026-12-14 "+odKeyA].observations != 2 {
		t.Fatalf("rows %v", rows)
	}
	if !near(rows["2026-12-14 "+odKeyA].snrMedian, -3, 1e-9) {
		t.Fatalf("2026-12-14 median %v, want -3", rows["2026-12-14 "+odKeyA].snrMedian)
	}
}

// A second run writes nothing; a day rebuilt from the same packets gives the
// same rows, never duplicates.
func TestObserverDailyIdempotent1397(t *testing.T) {
	f := newODFixture(t)
	a, b := f.observer(odKeyA), f.observer(odKeyB)
	for i := 0; i < 6; i++ {
		f.scored(fmt.Sprintf("2026-12-14T1%d:00:00Z", i), a, float64(-8+i), 8, 50+i)
		f.scored(fmt.Sprintf("2026-12-13T1%d:00:00Z", i), b, float64(-9+i), 10, 70)
	}
	first := f.run(ndNow, odSF8)
	before := f.rows()
	if first.Days != 2 || len(before) != 2 {
		t.Fatalf("first %+v rows %v", first, before)
	}
	if again := f.run(ndNow, odSF8); again.Days != 0 {
		t.Fatalf("second run wrote %+v", again)
	}
	f.exec(`DELETE FROM observer_daily_days`)
	if redo := f.run(ndNow.Add(time.Hour), odSF8); redo.Days != 2 {
		t.Fatalf("rebuild %+v", redo)
	}
	after := f.rows()
	if len(after) != len(before) {
		t.Fatalf("rebuild rows %v, want %v", after, before)
	}
	for k, r := range before {
		if after[k] != r {
			t.Fatalf("%s: %+v after the rebuild, %+v before", k, after[k], r)
		}
	}
}

// The first run backfills every closed day the retention has not cut into;
// after downtime the next run catches up the days it missed. A day computed
// later than the day after it closed is marked backfilled.
func TestObserverDailyBackfillAndCatchUp1397(t *testing.T) {
	f := newODFixture(t)
	a := f.observer(odKeyA)
	for _, d := range []string{"2026-11-10", "2026-11-16", "2026-12-01", "2026-12-14"} {
		f.obs(d+"T12:00:00Z", a, -2.0, nil, 40)
	}
	oc := observerDailyConfig{packetDays: 30, sf: 8}
	res := f.run(ndNow, oc) // 2026-12-15: the retention keeps 2026-11-15 from 00:30, so 2026-11-16 is the oldest whole day
	if res.Days != 3 || res.Backfilled != 2 {
		t.Fatalf("backfill %+v", res)
	}
	want := map[string]bool{"2026-11-16": true, "2026-12-01": true, "2026-12-14": false}
	if got := f.days(); fmt.Sprint(got) != fmt.Sprint(want) {
		t.Fatalf("days %v, want %v", got, want)
	}

	// Down from 2026-12-15 to 2026-12-18: three closed days, two with data.
	f.obs("2026-12-15T08:00:00Z", a, -3.0, nil, 40)
	f.obs("2026-12-17T08:00:00Z", a, -4.0, nil, 40)
	res = f.run(mustTime("2026-12-18T03:00:00Z"), oc)
	if res.Days != 2 || res.Backfilled != 1 || res.Empty != 1 {
		t.Fatalf("catch-up %+v", res)
	}
	got := f.days()
	if b, ok := got["2026-12-15"]; !ok || !b {
		t.Fatalf("2026-12-15 %v, %v; want backfilled", b, ok)
	}
	if b, ok := got["2026-12-17"]; !ok || b {
		t.Fatalf("2026-12-17 %v, %v; want taken on time", b, ok)
	}
	if _, ok := got["2026-12-16"]; ok {
		t.Fatal("an empty day was written")
	}
	// The empty days are remembered for the process: nothing is scanned.
	if res := f.run(mustTime("2026-12-18T04:00:00Z"), oc); res.Days != 0 || res.Empty != 0 || res.KnownEmpty == 0 {
		t.Fatalf("rerun %+v", res)
	}
}

// Without a packet retention the window starts at the oldest observation,
// at most observerDailyMaxDays back.
func TestObserverDailyWithoutRetention1397(t *testing.T) {
	f := newODFixture(t)
	a := f.observer(odKeyA)
	f.obs("2025-01-01T12:00:00Z", a, -2.0, nil, 40) // older than the cap
	f.obs("2026-01-10T12:00:00Z", a, -2.0, nil, 40)
	f.obs("2026-12-14T12:00:00Z", a, -2.0, nil, 40)
	res := f.run(ndNow, observerDailyConfig{sf: 8})
	if res.Days != 2 {
		t.Fatalf("result %+v", res)
	}
	if d := f.days(); len(d) != 2 || !d["2026-01-10"] {
		t.Fatalf("days %v", d)
	}
}

// The scheduler runs after the startup retention pass and stops cleanly, also
// while ingest keeps writing (run with -race).
func TestObserverDailyStartStop1397(t *testing.T) {
	f := newODFixture(t)
	a := f.observer(odKeyA)
	// The scheduler runs at the real time: yesterday and the day before.
	at := func(daysBack, i int) string {
		return time.Now().UTC().AddDate(0, 0, -daysBack).Format("2006-01-02") + fmt.Sprintf("T10:%02d:00Z", i)
	}
	for i := 0; i < 50; i++ {
		f.obs(at(1+i%2, i), a, -2.0, 300.0, 40)
	}
	after := make(chan struct{})
	stop := f.s.StartObserverDaily(odSF8, time.Hour, after)
	time.Sleep(20 * time.Millisecond)
	if d := f.days(); len(d) != 0 {
		t.Fatalf("ran before the retention pass: %v", d)
	}
	close(after)
	done := make(chan struct{})
	go func() {
		defer close(done)
		for i := 0; i < 50; i++ {
			f.obs(at(0, i), a, -1.0, 400.0, 40)
		}
	}()
	deadline := time.Now().Add(10 * time.Second)
	for len(f.days()) == 0 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	<-done
	stop()
	if len(f.days()) == 0 {
		t.Fatal("no day written")
	}
}

func TestQuantiles1397(t *testing.T) {
	for _, c := range []struct {
		in            []float64
		med, p25, p75 float64
	}{
		{[]float64{5}, 5, 5, 5},
		{[]float64{3, 1}, 2, 1.5, 2.5},
		{[]float64{4, 1, 3, 2}, 2.5, 1.75, 3.25},
		{[]float64{9, 1, 5, 3, 7}, 5, 3, 7},
	} {
		med, p25, p75 := medianIQR(c.in)
		if med != c.med || p25 != c.p25 || p75 != c.p75 {
			t.Errorf("medianIQR(%v) = %v %v %v, want %v %v %v", c.in, med, p25, p75, c.med, c.p25, c.p75)
		}
	}
}

func TestNetworkSFConfig1397(t *testing.T) {
	for _, c := range []struct {
		cfg  string
		want int
		warn bool
	}{
		{`{}`, lora.DefaultSF, false},
		{`{"analytics":{"loraPreset":{"sf":9}}}`, 9, false},
		{`{"analytics":{"loraPreset":{"sf":0}}}`, lora.DefaultSF, false},
		{`{"analytics":{"loraPreset":{"sf":13}}}`, lora.DefaultSF, true},
	} {
		path := filepath.Join(t.TempDir(), "config.json")
		if err := os.WriteFile(path, []byte(c.cfg), 0o644); err != nil {
			t.Fatal(err)
		}
		cfg, err := LoadConfig(path)
		if err != nil {
			t.Fatal(err)
		}
		var buf bytes.Buffer
		log.SetOutput(&buf)
		got := cfg.NetworkSF()
		log.SetOutput(os.Stderr)
		if got != c.want || strings.Contains(buf.String(), "WARN") != c.warn {
			t.Errorf("%s: sf %d (log %q), want %d warn=%v", c.cfg, got, buf.String(), c.want, c.warn)
		}
	}
}
