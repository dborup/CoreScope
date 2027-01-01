package main

import (
	"fmt"
	"io"
	"log"
	"math"
	"math/rand"
	"runtime"
	"slices"
	"testing"
	"time"
	"unsafe"

	"github.com/meshcore-analyzer/anomaly"
)

// #1645 M1 performance: the ingest hook and the 7-day rebuild.

func asBenchOn(queue int) *automaticSenders {
	cfg := &Config{AutomaticSenders: &AutomaticSendersConfig{}}
	*cfg.AutomaticSenders = defaultAutomaticSendersConfig()
	cfg.AutomaticSenders.Enabled = true
	cfg.AutomaticSenders.Limits.Queue = queue
	a := newAutomaticSenders(cfg)
	a.armed.Store(true)
	return a
}

// benchHook measures one observe call; every 4096 calls the queue is
// handed off as the worker would (outside the timer).
func benchHook(b *testing.B, a *automaticSenders, pt int) {
	tx := asTx("bench", 0x7f, 99, asChanDecoded("#weather", "WX-Bot"))
	tx.PayloadType = &pt
	obs := make([]*StoreObs, 18)
	for i := range obs {
		obs[i] = &StoreObs{ID: i + 1, Timestamp: asT0.Add(time.Duration(i) * time.Second).Format(time.RFC3339), PathJSON: `["68CE","0102"]`}
		obs[i].ParsedTime()
	}
	tx.Observations = obs
	tx.ParsedDecoded()
	var buf []asRecord
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		a.observe(tx, obs[i%len(obs)], asRelayFig{})
		if i%4096 == 4095 && a != nil {
			b.StopTimer()
			buf = a.swap(buf[:0])
			b.StartTimer()
		}
	}
}

func BenchmarkAutomaticSendersHook1645(b *testing.B) {
	b.Run("off", func(b *testing.B) { benchHook(b, nil, PayloadGRP_TXT) })
	b.Run("on/grp_txt", func(b *testing.B) { benchHook(b, asBenchOn(1<<20), PayloadGRP_TXT) })
	b.Run("on/other_type", func(b *testing.B) { benchHook(b, asBenchOn(1<<20), PayloadADVERT) })
}

// asRaceBudget scales a perf budget for a -race test binary (CI runs the
// cmd/server shards with -race): its instrumentation makes this CPU-bound
// code many times slower, so the bound gets a generous multiple
// there and stays as the plan states it otherwise.
func asRaceBudget(d time.Duration) time.Duration {
	if raceBuild {
		return 20 * d
	}
	return d
}

// The plan's bound is a hook record queued in under 1 µs. It takes about
// 0.07 µs on a quiet laptop, 0.25 µs on a busy one and 0.16 µs on CI, so the
// test holds it to 0.5 µs. Under -race the clock mostly times the race detector: 12 to 24 µs
// for the same code on 29 December 2026, with all five runs alike on one
// machine. So the time is held in a build without -race
// (CI: the "Hook under one microsecond" step of go-shards-check), and the
// -race shards check the allocations, which are the same on every machine.
// The best of five counts: a busy machine makes a single run slower.
func TestAutomaticSendersHookUnderOneMicrosecond1645(t *testing.T) {
	if testing.Short() {
		t.Skip("timing")
	}
	const budget = 500 * time.Nanosecond
	best := math.Inf(1)
	for run := 1; run <= 5 && best >= float64(budget.Nanoseconds()); run++ {
		r := testing.Benchmark(func(b *testing.B) { benchHook(b, asBenchOn(1<<20), PayloadGRP_TXT) })
		ns := float64(r.T.Nanoseconds()) / float64(r.N)
		t.Logf("run %d: hook on, GRP_TXT: %.0f ns/observation, %d allocs/op (N=%d, race %v, budget %s)", run, ns, r.AllocsPerOp(), r.N, raceBuild, budget)
		if got := r.AllocsPerOp(); got > 1 {
			t.Fatalf("hook made %d allocations per observation, want at most 1", got)
		}
		if raceBuild {
			return // the allocations are checked, the time is not the hook's
		}
		best = math.Min(best, ns)
	}
	if best >= float64(budget.Nanoseconds()) {
		t.Fatalf("hook took %.0f ns per observation at best, bound %s", best, budget)
	}
}

// asSynthWeek builds 7 days of synthetic GRP_TXT observations like the
// plan's prototype: 24,000 transmissions, about 18 observations each, from
// 800 people on 40 channels and a few bots, with 1 % of observations a
// re-hearing 5 min to 3 h late. Records are in row-ID order.
func asSynthWeek(seed int64) []asRecord {
	rng := rand.New(rand.NewSource(seed))
	type msg struct {
		at  time.Time
		ch  byte
		hop string
	}
	var msgs []msg
	week := 7 * 24 * time.Hour
	for len(msgs) < 23_000 {
		person := rng.Intn(800)
		msgs = append(msgs, msg{asT0.Add(time.Duration(rng.Int63n(int64(week)))), byte(person % 40), fmt.Sprintf("%04X", person*37%65536)})
	}
	for _, bot := range []struct {
		period time.Duration
		ch     byte
		hop    string
	}{{30 * time.Minute, 0x50, "68CE"}, {10 * time.Minute, 0x51, "0284"}, {5 * time.Minute, 0x52, ""}} {
		for t := asT0; t.Before(asT0.Add(week)) && len(msgs) < 24_000+2000; t = t.Add(bot.period) {
			msgs = append(msgs, msg{t.Add(time.Duration(rng.Intn(4)) * time.Second), bot.ch, bot.hop})
		}
	}
	type obsAt struct {
		at time.Time
		r  asRecord
	}
	var all []obsAt
	for i, m := range msgs {
		tx := asTx(fmt.Sprintf("s%06d", i), m.ch, 60+rng.Intn(100), "")
		fx, _ := asFactsOf(tx)
		first := m.at.UnixNano()
		for k := 0; k < 12+rng.Intn(13); k++ {
			at := m.at.Add(time.Duration(rng.Intn(20000)) * time.Millisecond)
			if rng.Intn(100) == 0 {
				at = m.at.Add(5*time.Minute + time.Duration(rng.Int63n(int64(175*time.Minute))))
			}
			r := asRecord{fx: fx, ts: at.UnixNano(), firstTs: first, route: 2}
			r.route = asRouteClass(1)
			if m.hop != "" && rng.Intn(20) != 0 {
				r.hopW, r.hop, _ = firstHopFromPathJSON(`["` + m.hop + `"]`)
			}
			all = append(all, obsAt{at, r})
		}
	}
	// stored order: by arrival
	sortObs := func(a, b obsAt) int { return a.at.Compare(b.at) }
	slices.SortStableFunc(all, sortObs)
	recs := make([]asRecord, len(all))
	for i := range all {
		recs[i] = all[i].r
		recs[i].obsID = i + 1
	}
	return recs
}

// The plan's bound: 7 synthetic days rebuilt in under 2 s (40 s under -race).
func TestAutomaticSendersSevenDayRebuildUnderTwoSeconds1645(t *testing.T) {
	if testing.Short() {
		t.Skip("timing")
	}
	recs := asSynthWeek(1)
	cfg := defaultAutomaticSendersConfig()
	cfg.Enabled = true
	now := asT0.Add(8 * 24 * time.Hour)
	w, err := newASWorker(cfg, func() time.Time { return now })
	if err != nil {
		t.Fatal(err)
	}
	runtime.GC()
	var before runtime.MemStats
	runtime.ReadMemStats(&before)
	start := time.Now()
	w.feedAll(recs)
	w.advance(asT0.Add(7 * 24 * time.Hour).UnixNano())
	took := time.Since(start)
	s := w.snapshot(0)
	runtime.GC()
	var after runtime.MemStats
	runtime.ReadMemStats(&after)
	ds := w.det.Snapshot()
	t.Logf("7 days: %d observations in %s (%.0f ns/observation), %d entries, %d stream keys, worker heap %+d KiB after GC (input records held throughout)",
		len(recs), took, float64(took.Nanoseconds())/float64(len(recs)), len(s.entries), ds.Keys[1],
		(int64(after.HeapAlloc)-int64(before.HeapAlloc))/1024)
	if budget := asRaceBudget(2 * time.Second); took >= budget {
		t.Fatalf("7-day rebuild took %s, bound %s", took, budget)
	}
	if len(s.entries) < 3 {
		t.Fatalf("the three synthetic bots must be listed, got %d entries", len(s.entries))
	}
	runtime.KeepAlive(recs)
	runtime.KeepAlive(w)
}

func BenchmarkAutomaticSendersSevenDayRebuild1645(b *testing.B) {
	recs := asSynthWeek(1)
	cfg := defaultAutomaticSendersConfig()
	cfg.Enabled = true
	now := asT0.Add(8 * 24 * time.Hour)
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		w, _ := newASWorker(cfg, func() time.Time { return now })
		w.feedAll(append([]asRecord(nil), recs...))
		w.advance(asT0.Add(7 * 24 * time.Hour).UnixNano())
	}
	b.ReportMetric(float64(len(recs)), "observations")
}

// BenchmarkAutomaticSendersIngest1645 drives the real live ingest
// (IngestNewObservations: SQL scan, indexes, hooks) for a batch of one new
// GRP_TXT observation per transmission, with the feature off and on. The
// difference is the hook's cost inside ingest.
func BenchmarkAutomaticSendersIngest1645(b *testing.B) {
	for _, on := range []bool{false, true} {
		name := "off"
		if on {
			name = "on"
		}
		b.Run(name, func(b *testing.B) {
			prev := log.Writer()
			log.SetOutput(io.Discard)
			defer log.SetOutput(prev)
			db := setupTestDB(b)
			defer db.conn.Close()
			const observers, txs = 64, 200
			for i := 1; i <= observers; i++ {
				exec158(b, db, `INSERT INTO observers (rowid, id, name, iata) VALUES (?, ?, ?, 'TST')`, i, fmt.Sprintf("obs-%02d", i), fmt.Sprintf("Observer %d", i))
			}
			base := time.Now().UTC().Add(-30 * time.Minute)
			for i := 0; i < txs; i++ {
				tx := asTx("", byte(i), 80, "")
				exec158(b, db, `INSERT INTO transmissions (id, raw_hex, hash, first_seen, route_type, payload_type, decoded_json)
					VALUES (?, ?, ?, ?, 1, 5, '{"type":"GRP_TXT"}')`, i+1, tx.RawHex, fmt.Sprintf("as-%04d", i), base.Format(time.RFC3339))
				exec158(b, db, `INSERT INTO observations (transmission_id, observer_idx, snr, rssi, path_json, timestamp) VALUES (?, 1, 5, -90, '["68CE"]', ?)`,
					i+1, base.Unix())
			}
			store := loadedStore158(b, db)
			if on {
				store.autoSenders = asBenchOn(1 << 22)
			}
			b.ReportAllocs()
			b.ResetTimer()
			var buf []asRecord
			for it := 0; it < b.N; it++ {
				b.StopTimer()
				o := 2 + it%(observers-1)
				since := maxObsID158(b, db)
				for i := 0; i < txs; i++ {
					exec158(b, db, `INSERT OR IGNORE INTO observations (transmission_id, observer_idx, snr, rssi, path_json, timestamp) VALUES (?, ?, 5, -90, ?, ?)`,
						i+1, o, fmt.Sprintf(`["68CE","%02X%02X"]`, it%256, it/256%256), base.Add(time.Duration(it)*time.Second).Unix())
				}
				if on {
					buf = store.autoSenders.swap(buf[:0])
				}
				b.StartTimer()
				store.IngestNewObservations(since, 10000)
			}
			b.ReportMetric(float64(txs), "obs/op")
		})
	}
}

// TestAutomaticSendersMemoryTwoHundredObservations1645 measures the
// worker's memory with limits.maxObsPerTx 512 and every message heard 200
// times: one message every 2 s for 6 hours (10,800 messages, 2.16 M
// observations), so about 15 messages wait in the settle window at once.
// It logs the live heap while messages are pending and the worst case the
// limits allow (maxPendingTx messages of maxObsPerTx observations).
func TestAutomaticSendersMemoryTwoHundredObservations1645(t *testing.T) {
	if testing.Short() {
		t.Skip("memory measurement")
	}
	cfg := defaultAutomaticSendersConfig()
	cfg.Enabled = true
	now := asT0.Add(30 * 24 * time.Hour)
	w, err := newASWorker(cfg, func() time.Time { return now })
	if err != nil {
		t.Fatal(err)
	}
	const msgs, heard = 10_800, 200
	runtime.GC()
	var before, peak runtime.MemStats
	runtime.ReadMemStats(&before)
	obsID := 0
	var recs []asRecord
	for i := 0; i < msgs; i++ {
		at := asT0.Add(time.Duration(i) * 2 * time.Second)
		tx := asTx(fmt.Sprintf("m%06d", i), byte(i%40), 60+i%100, "")
		fx, _ := asFactsOf(tx)
		recs = recs[:0]
		for k := 0; k < heard; k++ {
			obsID++
			r := asRecord{fx: fx, obsID: obsID, ts: at.Add(time.Duration(k%25) * time.Second).UnixNano(), firstTs: at.UnixNano(), route: anomaly.RouteClassFlood}
			r.hopW, r.hop, _ = firstHopFromPathJSON(fmt.Sprintf(`["%04X"]`, i%800))
			recs = append(recs, r)
		}
		w.feedAll(recs)
		if i == msgs/2 {
			runtime.GC()
			runtime.ReadMemStats(&peak)
		}
	}
	st := w.norm.Stats()
	if st.DroppedFanout != 0 {
		t.Fatalf("observations cut at maxObsPerTx %d: %+v", cfg.Limits.MaxObsPerTx, st)
	}
	live := int64(peak.HeapAlloc) - int64(before.HeapAlloc)
	obsSize := int64(unsafe.Sizeof(anomaly.Observation{}) + unsafe.Sizeof((*anomaly.Observation)(nil)))
	worst := int64(cfg.Limits.MaxPendingTx) * int64(cfg.Limits.MaxObsPerTx) * obsSize
	t.Logf("maxObsPerTx %d, %d observations per message: %d messages pending mid-run, worker live heap %+d KiB after GC; "+
		"%d B per held observation, worst case the limits allow (%d pending x %d) ≈ %d MiB",
		cfg.Limits.MaxObsPerTx, heard, st.Pending, live/1024, obsSize, cfg.Limits.MaxPendingTx, cfg.Limits.MaxObsPerTx, worst>>20)
	runtime.KeepAlive(w)
}
