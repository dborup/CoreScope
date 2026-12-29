package main

import (
	"fmt"
	"math/rand"
	"runtime"
	"slices"
	"testing"
	"time"
)

// #1804 M1 performance: the reply tracker per message, the 7-day rebuild,
// the snapshot and endpoint with 5,000 senders, and bounded memory. All
// data is synthetic.

// rbSynthWeek builds one week shaped like the plan's measured week: about
// 8,500 readable messages from 900 people on 99 channels, about 7,900
// unreadable ones, a fifth of the readable ones commands, and 8 answering
// senders that answer 43 % of the commands, 2 or 3 of them at once on
// some. The facts are in time order with their first observation time set.
func rbSynthWeek(seed int64) []*asTxFacts {
	txs, firsts := rbSynthWeekTx(seed)
	out := make([]*asTxFacts, len(txs))
	for i, tx := range txs {
		out[i], _ = asFactsOf(tx)
		out[i].first = firsts[i]
	}
	return out
}

// rbSynthWeekTx is rbSynthWeek as transmissions (no ID, no observations)
// with the time of each one's first observation (unix nanos).
func rbSynthWeekTx(seed int64) ([]*StoreTx, []int64) {
	rng := rand.New(rand.NewSource(seed))
	week := int64(7 * 24 * time.Hour)
	cmds := []string{"/ping", "test", "!wx", "ping", "/path"}
	chat := []string{"good morning all", "anyone near the harbour?", "new antenna is up", "heard you fine", "thanks"}
	type m struct {
		at                 int64
		ch                 int
		sender, body, hash string
	}
	var ms []m
	n := 0
	add := func(at int64, ch int, sender, body string) {
		ms = append(ms, m{at, ch, sender, body, fmt.Sprintf("w%07d", n)})
		n++
	}
	for len(ms) < 16_400 {
		at := rng.Int63n(week)
		ch := int(rng.ExpFloat64()*15) % 99
		if rng.Intn(100) < 48 {
			add(at, ch, "", "")
			continue
		}
		p := fmt.Sprintf("Person-%03d", rng.Intn(900))
		if rng.Intn(5) != 0 {
			add(at, ch, p, chat[rng.Intn(len(chat))])
			continue
		}
		add(at, ch, p, cmds[rng.Intn(len(cmds))])
		if rng.Intn(100) < 43 {
			for k, bots := 0, 1+rng.Intn(3); k < bots; k++ {
				add(at+int64(time.Duration(3+rng.Intn(40))*time.Second), ch, fmt.Sprintf("Echo-%d", rng.Intn(8)), "pong "+p)
			}
		}
	}
	slices.SortStableFunc(ms, func(a, b m) int { return int(a.at - b.at) })
	txs := make([]*StoreTx, 0, len(ms))
	firsts := make([]int64, 0, len(ms))
	for _, x := range ms {
		dec := ""
		if x.sender != "" {
			dec = rbDecoded(fmt.Sprintf("#c%02d", x.ch), x.sender, x.body)
		}
		txs = append(txs, asTx(x.hash, byte(x.ch), 40+rng.Intn(80), dec))
		firsts = append(firsts, asT0.UnixNano()+x.at)
	}
	return txs, firsts
}

func rbReadable(fxs []*asTxFacts) int {
	n := 0
	for _, fx := range fxs {
		if fx.decrypted {
			n++
		}
	}
	return n
}

// rbFeedWeek feeds a week to the tracker shifted by shift, clock following
// each message.
func rbFeedWeek(t *rbTracker, fxs []*asTxFacts, shift int64) {
	for _, fx := range fxs {
		fx.first += shift
		t.push(fx)
		t.release(fx.first)
	}
}

func rbTrackerOn() *rbTracker {
	cfg := defaultAutomaticSendersConfig()
	cfg.Enabled = true
	return newRBTracker(cfg)
}

// BenchmarkReplyBotsObserve1804: one message pushed and released, steady
// state (the week replayed again and again, a week later each time).
func BenchmarkReplyBotsObserve1804(b *testing.B) {
	fxs := rbSynthWeek(1)
	t := rbTrackerOn()
	week := int64(7 * 24 * time.Hour)
	rbFeedWeek(t, fxs, 0)
	rbFeedWeek(t, fxs, week)
	rbFeedWeek(t, fxs, week)
	base := make([]int64, len(fxs))
	for i, fx := range fxs {
		base[i] = fx.first
	}
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		k := i % len(fxs)
		fx := fxs[k]
		fx.first = base[k] + int64(1+i/len(fxs))*week
		t.push(fx)
		t.release(fx.first)
	}
}

// The plan's bound: 0 allocations per message in steady state.
// AllocsPerRun counts the whole process, so goroutines that earlier tests
// left running add a few per replayed week (0.0003 per message, about 5 per
// week, seen in CI). The absolute bound of 31 per replayed week (#1852,
// #1863) leaves room for those and does not grow with the size of the
// synthetic week: an allocation per message, per hundredth message or per
// 500th message (32 or 33 a week, by phase, of 16,400 messages) fails
// (TestReplyBotsAllocBoundCatchesSparseAllocs1863).
const rbMaxAllocsPerWeek = 31

func TestReplyBotsObserveNoAllocs1804(t *testing.T) {
	fxs := rbSynthWeek(1)
	tr := rbTrackerOn()
	week := int64(7 * 24 * time.Hour)
	rbFeedWeek(tr, fxs, 0)
	rbFeedWeek(tr, fxs, week)
	rbFeedWeek(tr, fxs, week)
	allocs := testing.AllocsPerRun(3, func() { rbFeedWeek(tr, fxs, week) })
	per := allocs / float64(len(fxs))
	t.Logf("%.0f allocations per replayed week of %d messages (%.4f per message), %d senders tracked", allocs, len(fxs), per, len(tr.senders))
	if allocs > rbMaxAllocsPerWeek {
		t.Fatalf("%.0f allocations per replayed week of %d messages (%.4f per message) in steady state, want 0 (at most %d)", allocs, len(fxs), per, rbMaxAllocsPerWeek)
	}
	if got := len(rbListedOf(tr)); got < 6 {
		t.Fatalf("the synthetic answering senders must be listed, got %d", got)
	}
}

var rbAllocSink []byte

// #1863: the claim of rbMaxAllocsPerWeek, measured. An allocation per
// message, per hundredth or per 500th message of the synthetic week is
// more than the bound, at the phase that allocates least.
func TestReplyBotsAllocBoundCatchesSparseAllocs1863(t *testing.T) {
	n := len(rbSynthWeek(1))
	for _, every := range []int{1, 100, 500} {
		allocs := testing.AllocsPerRun(3, func() {
			for i := 0; i < n; i++ {
				if i%every == every-1 {
					rbAllocSink = make([]byte, 8)
				}
			}
		})
		if allocs <= rbMaxAllocsPerWeek {
			t.Errorf("an allocation per %d. message of %d gives %.0f per week, which the bound of %d lets through", every, n, allocs, rbMaxAllocsPerWeek)
		}
	}
}

func rbListedOf(t *rbTracker) []string {
	var out []string
	for _, r := range t.snapshot(int64(t.day)*int64(24*time.Hour), nil).rows {
		if r.Answers != nil {
			out = append(out, r.Name)
		}
	}
	return out
}

// rbWeekRecords makes 60,000 observations of the synthetic week, in stored
// order, for a whole-worker rebuild.
func rbWeekRecords(seed int64) []asRecord {
	rng := rand.New(rand.NewSource(seed))
	fxs := rbSynthWeek(seed)
	type obsAt struct {
		at int64
		r  asRecord
	}
	var all []obsAt
	for len(all) < 60_000 {
		for _, fx := range fxs {
			if len(all) >= 60_000 {
				break
			}
			for k, n := 0, 2+rng.Intn(3); k < n && len(all) < 60_000; k++ {
				at := fx.first + int64(rng.Intn(15000))*int64(time.Millisecond)
				if k == 0 {
					at = fx.first
				}
				r := asRecord{fx: fx, ts: at, firstTs: fx.first, route: asRouteClass(1)}
				r.hopW, r.hop, _ = firstHopFromPathJSON(fmt.Sprintf(`["%04X"]`, rng.Intn(400)))
				all = append(all, obsAt{at, r})
			}
		}
	}
	slices.SortStableFunc(all, func(a, b obsAt) int { return int(a.at - b.at) })
	recs := make([]asRecord, len(all))
	for i := range all {
		recs[i] = all[i].r
		recs[i].obsID = i + 1
	}
	return recs
}

// BenchmarkReplyBotsRebuild7d1804: the worker rebuilt from 60,000 stored
// observations of one synthetic week, with replyBots off and on.
func BenchmarkReplyBotsRebuild7d1804(b *testing.B) {
	recs := rbWeekRecords(1)
	for _, on := range []bool{false, true} {
		b.Run(map[bool]string{false: "replyBots_off", true: "replyBots_on"}[on], func(b *testing.B) {
			cfg := defaultAutomaticSendersConfig()
			cfg.Enabled, cfg.Replies.Enabled = true, on
			now := asT0.Add(8 * 24 * time.Hour)
			b.ReportAllocs()
			b.ResetTimer()
			for i := 0; i < b.N; i++ {
				w, _ := newASWorker(cfg, func() time.Time { return now })
				w.feedAll(append([]asRecord(nil), recs...))
				w.advance(asT0.Add(7 * 24 * time.Hour).UnixNano())
			}
			b.ReportMetric(float64(len(recs)), "observations")
		})
	}
}

// The plan's bound for the tracker's part of a rebuild: one week of
// messages replayed in under 100 ms (2 s under -race).
func TestReplyBotsRebuildWeekUnder100ms1804(t *testing.T) {
	if testing.Short() {
		t.Skip("timing")
	}
	fxs := rbSynthWeek(1)
	tr := rbTrackerOn()
	start := time.Now()
	rbFeedWeek(tr, fxs, 0)
	tr.release(fxs[len(fxs)-1].first + int64(time.Hour))
	took := time.Since(start)
	t.Logf("tracker rebuild: %d messages (%d readable) in %s, %d senders, %d channels", len(fxs), rbReadable(fxs), took, len(tr.senders), len(tr.chans))
	if budget := asRaceBudget(100 * time.Millisecond); took >= budget {
		t.Fatalf("took %s, bound %s", took, budget)
	}
}

// rbManySenders: a tracker holding 5,000 senders, 50 of them answering.
func rbManySenders() (*rbTracker, int64) {
	cfg := defaultAutomaticSendersConfig()
	cfg.Enabled = true
	tr := newRBTracker(cfg)
	at := asT0.UnixNano()
	n := 0
	say := func(ch int, sender, body string) {
		tx := asTx(fmt.Sprintf("m%07d", n), byte(ch), 60, rbDecoded(fmt.Sprintf("#c%02d", ch), sender, body))
		n++
		fx, _ := asFactsOf(tx)
		fx.first = at
		tr.push(fx)
		tr.release(at)
	}
	for i := 0; i < 5000; i++ {
		at += int64(7 * time.Second)
		say(i%99, fmt.Sprintf("Person-%04d", i), "hello there")
	}
	for r := 0; r < 20; r++ {
		for b := 0; b < 50; b++ {
			at += int64(30 * time.Second)
			ch := b % 99
			say(ch, fmt.Sprintf("Person-%04d", (r*50+b*7)%5000), "/ping")
			at += int64(5 * time.Second)
			say(ch, fmt.Sprintf("Echo-%02d", b), "pong")
		}
	}
	at += int64(2 * time.Minute)
	tr.release(at)
	return tr, at
}

// The plan's bound: the endpoint built in at most 1 ms with 5,000 senders
// tracked (20 ms under -race). The worker's snapshot, built at most once a
// second outside every store lock, is logged.
func TestReplyBotsEndpointWith5000Senders1804(t *testing.T) {
	if testing.Short() {
		t.Skip("timing")
	}
	tr, clock := rbManySenders()
	if len(tr.senders) < 5000 {
		t.Fatalf("%d senders tracked", len(tr.senders))
	}
	snapRes := testing.Benchmark(func(b *testing.B) {
		for i := 0; i < b.N; i++ {
			tr.snapshot(clock, nil)
		}
	})
	snap := &asSnapshot{clock: clock, rule: defaultAutomaticSendersConfig().ruleView(), replyRule: defaultAutomaticSendersConfig().replyRuleView(),
		replies: tr.snapshot(clock, nil)}
	if len(snap.replies.rows) != 50 {
		t.Fatalf("%d rows listed, want 50", len(snap.replies.rows))
	}
	srv, _ := asServer(t, asVisibilityConfig(), snap, nil)
	vis, err := srv.asVisibility()
	if err != nil {
		t.Fatal(err)
	}
	res := testing.Benchmark(func(b *testing.B) {
		b.ReportAllocs()
		for i := 0; i < b.N; i++ {
			base := srv.buildAutomaticSendersBase(snap)
			base.visible(vis)
		}
	})
	per := time.Duration(res.NsPerOp())
	t.Logf("5,000 senders tracked, 50 listed: worker snapshot %s/op; endpoint base build + visibility %s/op, %d allocs/op (race %v)",
		time.Duration(snapRes.NsPerOp()), per, res.AllocsPerOp(), raceBuild)
	if budget := asRaceBudget(time.Millisecond); per > budget {
		t.Fatalf("endpoint build %s, bound %s", per, budget)
	}
}

// The plan's bound: 50,000 distinct names leave at most maxSenders
// senders, and the heap stays bounded.
func TestReplyBotsBoundedMemory1804(t *testing.T) {
	cfg := defaultAutomaticSendersConfig()
	cfg.Enabled = true
	tr := newRBTracker(cfg)
	const names = 50_000
	fxs := make([]*asTxFacts, names)
	at := asT0.UnixNano()
	for i := range fxs {
		ch := i % 600
		tx := asTx(fmt.Sprintf("n%07d", i), byte(ch), 60, rbDecoded(fmt.Sprintf("#c%03d", ch), fmt.Sprintf("Name-%06d", i), "/ping now"))
		fxs[i], _ = asFactsOf(tx)
		fxs[i].first = at + int64(i)*int64(time.Second)
	}
	runtime.GC()
	var before, after runtime.MemStats
	runtime.ReadMemStats(&before)
	for _, fx := range fxs {
		tr.push(fx)
		tr.release(fx.first)
	}
	tr.release(fxs[names-1].first + int64(time.Hour))
	runtime.GC()
	runtime.ReadMemStats(&after)
	grown := int64(after.HeapAlloc) - int64(before.HeapAlloc)
	l := cfg.Replies.Limits
	t.Logf("%d names: %d senders, %d channels kept; heap %+d KiB after GC (%d B per kept sender, the facts of the 50,000 inputs included)",
		names, len(tr.senders), len(tr.chans), grown/1024, grown/int64(len(tr.senders)))
	if len(tr.senders) > l.MaxSenders || len(tr.chans) > l.MaxChannels {
		t.Fatalf("%d senders (max %d), %d channels (max %d)", len(tr.senders), l.MaxSenders, len(tr.chans), l.MaxChannels)
	}
	if grown > 24<<20 {
		t.Fatalf("heap grew %d MiB", grown>>20)
	}
	runtime.KeepAlive(fxs)
	runtime.KeepAlive(tr)
}

// A rebuild feeds every stored observation in one call: the hold must
// release as the clock moves, never overflow (which would be a cut and
// report reduced coverage after every restart).
func TestReplyBotsRebuildHoldsOnlyTheReorderDelay1804(t *testing.T) {
	recs := rbWeekRecords(1)
	cfg := defaultAutomaticSendersConfig()
	cfg.Enabled = true
	now := asT0.Add(8 * 24 * time.Hour)
	w, err := newASWorker(cfg, func() time.Time { return now })
	if err != nil {
		t.Fatal(err)
	}
	w.feedAll(recs)
	w.advance(asT0.Add(7 * 24 * time.Hour).UnixNano())
	if w.replies.cuts != 0 || len(w.replies.hold) != 0 {
		t.Fatalf("rebuild cut %d messages, %d still held", w.replies.cuts, len(w.replies.hold))
	}
}
