package main

import (
	"encoding/hex"
	"encoding/json"
	"fmt"
	"math/rand"
	"sort"
	"strings"
	"testing"
	"time"

	"github.com/meshcore-analyzer/anomaly"
)

// #1645 M1: the automatic-senders worker on a synthetic store. All bytes,
// names and times are made up.

var asT0 = time.Date(2030, 6, 1, 0, 0, 0, 0, time.UTC)

func asAt(d time.Duration) time.Time { return asT0.Add(d) }

// asTx builds a GRP_TXT transmission on channel ch with a payload of n
// bytes (channel byte, 2-byte MAC, ciphertext). decoded is its
// decoded_json ("" for none).
func asTx(hash string, ch byte, n int, decoded string) *StoreTx {
	pt, rt := PayloadGRP_TXT, 1
	frame := []byte{byte(PayloadGRP_TXT<<2 | 1), 0x00, ch, 0xaa, 0xbb}
	for len(frame) < 2+n {
		frame = append(frame, byte(len(frame)))
	}
	return &StoreTx{Hash: hash, RawHex: strings.ToUpper(hex.EncodeToString(frame)), PayloadType: &pt,
		RouteType: &rt, DecodedJSON: decoded}
}

func asChanDecoded(channel, sender string) string {
	b, _ := json.Marshal(map[string]string{"type": "CHAN", "channel": channel, "sender": sender, "text": sender + ": hi"})
	return string(b)
}

// asHarness feeds observations the way the live hook does: each one is
// appended to its transmission, then turned into a record.
type asHarness struct {
	t      *testing.T
	cfg    AutomaticSendersConfig
	w      *asWorker
	now    time.Time
	nextID int
	txs    map[string]*StoreTx
	all    []asRecord // every record, for a rebuild
	// relayN, when set, is the repeater count each record carries (#1804
	// M3): what the store's hook passes after indexing the observation
	relayN func(hash string) uint16
}

func newASHarness(t *testing.T, mut func(*AutomaticSendersConfig)) *asHarness {
	t.Helper()
	cfg := defaultAutomaticSendersConfig()
	cfg.Enabled = true
	if mut != nil {
		mut(&cfg)
	}
	if err := cfg.validate(); err != nil {
		t.Fatal(err)
	}
	h := &asHarness{t: t, cfg: cfg, now: asAt(30 * 24 * time.Hour), txs: map[string]*StoreTx{}}
	w, err := newASWorker(cfg, func() time.Time { return h.now })
	if err != nil {
		t.Fatal(err)
	}
	h.w = w
	return h
}

// hear records one observation of tx at ts with path (a path_json, "" for
// none) and returns its record.
func (h *asHarness) hear(tx *StoreTx, ts time.Time, path string) asRecord {
	h.t.Helper()
	if h.txs[tx.Hash] == nil {
		h.txs[tx.Hash] = tx
	}
	tx = h.txs[tx.Hash]
	h.nextID++
	o := &StoreObs{ID: h.nextID, Timestamp: ts.UTC().Format(time.RFC3339), PathJSON: path}
	tx.Observations = append(tx.Observations, o)
	r, ok := asRecordOf(tx, o, nil)
	if !ok {
		h.t.Fatalf("no record for %s", tx.Hash)
	}
	if h.relayN != nil {
		r.relays = h.relayN(tx.Hash)
	}
	h.all = append(h.all, r)
	return r
}

// pulse sends one message: hash on channel ch, heard by three observers
// 1-3 s after t via firstHop (a path_json hop, "" = heard directly).
func (h *asHarness) pulse(hash string, ch byte, t time.Time, firstHop, decoded string) {
	tx := asTx(hash, ch, 99, decoded)
	path := ""
	if firstHop != "" {
		path = `["` + firstHop + `","0102"]`
	}
	var recs []asRecord
	for i := 1; i <= 3; i++ {
		recs = append(recs, h.hear(tx, t.Add(time.Duration(i)*time.Second), path))
	}
	h.w.feedAll(recs)
}

func (h *asHarness) advance(t time.Time) { h.w.advance(t.UnixNano()) }

func (h *asHarness) snap() *asSnapshot { return h.w.snapshot(0) }

// bot sends n pulses every period from start on one stream.
func (h *asHarness) bot(prefix string, ch byte, start time.Time, n int, period time.Duration, hop, decoded string) {
	for i := 0; i < n; i++ {
		t := start.Add(time.Duration(i) * period)
		h.pulse(fmt.Sprintf("%s%04d", prefix, i), ch, t, hop, decoded)
		h.advance(t.Add(10 * time.Second))
	}
}

// asPulse is one message of a schedule.
type asPulse struct {
	hash    string
	ch      byte
	at      time.Time
	hop     string
	decoded string
}

func botPulses(prefix string, ch byte, start time.Time, n int, period time.Duration, hop, decoded string) []asPulse {
	var ps []asPulse
	for i := 0; i < n; i++ {
		ps = append(ps, asPulse{fmt.Sprintf("%s%04d", prefix, i), ch, start.Add(time.Duration(i) * period), hop, decoded})
	}
	return ps
}

// run sends several bots interleaved in time order, then advances to until.
func (h *asHarness) run(until time.Time, bots ...[]asPulse) {
	var all []asPulse
	for _, b := range bots {
		all = append(all, b...)
	}
	sort.SliceStable(all, func(i, j int) bool { return all[i].at.Before(all[j].at) })
	for _, p := range all {
		h.pulse(p.hash, p.ch, p.at, p.hop, p.decoded)
		h.advance(p.at.Add(10 * time.Second))
	}
	h.advance(until)
}

func asOnly(t *testing.T, s *asSnapshot) asEntryView {
	t.Helper()
	if len(s.entries) != 1 {
		t.Fatalf("want one entry, got %d: %+v", len(s.entries), s.entries)
	}
	return s.entries[0]
}

func TestAutomaticSendersBotListedAfterEightPulsesThenStops1645(t *testing.T) {
	h := newASHarness(t, nil)
	start := asAt(time.Hour)
	h.bot("w", 0x7f, start, 7, 30*time.Minute, "68CE", "")
	h.advance(start.Add(6*30*time.Minute + 2*time.Minute))
	if n := len(h.snap().entries); n != 0 {
		t.Fatalf("listed after 7 pulses: %d entries", n)
	}
	h.pulse("w0007", 0x7f, start.Add(7*30*time.Minute), "68CE", "")
	h.advance(start.Add(7*30*time.Minute + 2*time.Minute))
	e := asOnly(t, h.snap())
	if !e.Running || e.Messages != 8 || e.Period != 30*time.Minute || e.Channel != 0x7f || e.hopHex() != "68CE" || e.Direct {
		t.Fatalf("after 8 pulses: %+v", e)
	}
	// the first pulse's observations are at +1, +2 and +3 s: its time is
	// their median
	if e.Since != start.Add(2*time.Second).UnixNano() {
		t.Fatalf("since %v, want the first pulse %v", time.Unix(0, e.Since).UTC(), start.Add(2*time.Second))
	}
	if len(e.Samples) != 1 || e.Samples[0] != "w0007" {
		t.Fatalf("samples %v: the trigger message must be its newest sample", e.Samples)
	}
	// a 30-min bot is quiet for 60 min after its last pulse before it
	// misses three: the quiet end (endAfterQuiet 60m) stops it first
	last := start.Add(7*30*time.Minute + 2*time.Second)
	h.advance(last.Add(59 * time.Minute))
	if e := asOnly(t, h.snap()); !e.Running {
		t.Fatalf("stopped before 60 min of quiet: %+v", e)
	}
	h.advance(last.Add(62 * time.Minute))
	if e := asOnly(t, h.snap()); e.Running || e.StoppedAt != last.Add(time.Hour).UnixNano() {
		t.Fatalf("not stopped after 60 min of quiet: %+v", e)
	}
}

// A 10-min bot stops after three missed pulses (train tracking), well
// before 60 min of quiet; two missed pulses keep it running.
func TestAutomaticSendersStopsAfterThreeMissedPulses1645(t *testing.T) {
	h := newASHarness(t, nil)
	start := asAt(time.Hour)
	h.bot("w", 0x7f, start, 10, 10*time.Minute, "68CE", "")
	last := start.Add(9*10*time.Minute + 2*time.Second)
	h.advance(last.Add(2*10*time.Minute + 2*time.Minute))
	if e := asOnly(t, h.snap()); !e.Running {
		t.Fatalf("stopped after two missed pulses: %+v", e)
	}
	h.advance(last.Add(3*10*time.Minute + 3*time.Minute))
	e := asOnly(t, h.snap())
	if e.Running || e.StoppedAt == 0 || e.StoppedAt > last.Add(3*10*time.Minute+time.Minute).UnixNano() {
		t.Fatalf("not stopped after three missed pulses: %+v (stopped %v)", e, time.Unix(0, e.StoppedAt).UTC())
	}
}

func TestAutomaticSendersCountsMessagesWhileRunning1645(t *testing.T) {
	h := newASHarness(t, nil)
	start := asAt(time.Hour)
	h.bot("w", 0x7f, start, 12, 10*time.Minute, "68CE", "")
	h.advance(start.Add(12 * 10 * time.Minute))
	if e := asOnly(t, h.snap()); e.Messages != 12 || e.Typical != 99 || len(e.Samples) != 5 {
		t.Fatalf("12 pulses: %+v", e)
	}
}

func TestAutomaticSendersWardrivingNeverListed1645(t *testing.T) {
	h := newASHarness(t, nil)
	wd := hashtagChannelHash("#wardriving")
	h.bot("d", wd, asAt(time.Hour), 20, 2*time.Minute, "68CE", "")
	h.advance(asAt(3 * time.Hour))
	if n := len(h.snap().entries); n != 0 {
		t.Fatalf("#wardriving listed: %d entries", n)
	}
	if got := h.snap().rule.ExcludedHashes; len(got) != 1 || got[0] != asHashHex(wd) {
		t.Fatalf("excluded hashes %v", got)
	}
}

func TestAutomaticSendersIgnoresOtherPayloadTypes1645(t *testing.T) {
	tx := asTx("x", 0x7f, 99, "")
	pt := PayloadGRP_DATA
	tx.PayloadType = &pt
	o := &StoreObs{ID: 1, Timestamp: asT0.Format(time.RFC3339)}
	tx.Observations = []*StoreObs{o}
	if _, ok := asRecordOf(tx, o, nil); ok {
		t.Fatal("a GRP_DATA observation made a record")
	}
	a := &automaticSenders{cfg: defaultAutomaticSendersConfig(), wake: make(chan struct{}, 1)}
	a.cfg.Limits.Queue = 8
	a.armed.Store(true)
	a.observe(tx, o, asRelayFig{})
	if len(a.queue) != 0 {
		t.Fatal("a non-GRP_TXT observation was queued")
	}
}

// A packet heard again later adds no pulse: within the finalized horizon
// the Normalizer rejects it as late; after it (7 h) the hook guard drops it.
func TestAutomaticSendersLateReHearingAddsNoPulse1645(t *testing.T) {
	h := newASHarness(t, nil)
	start := asAt(time.Hour)
	h.bot("w", 0x7f, start, 9, 30*time.Minute, "68CE", "")
	h.advance(start.Add(8*30*time.Minute + 2*time.Minute))
	before := asOnly(t, h.snap())
	if before.Messages != 9 {
		t.Fatalf("before: %+v", before)
	}
	for _, late := range []time.Duration{40 * time.Minute, 7 * time.Hour} {
		at := start.Add(8*30*time.Minute + late)
		h.w.feedAll([]asRecord{h.hear(h.txs["w0003"], at, `["68CE"]`)})
		h.advance(at.Add(2 * time.Minute))
	}
	after := asOnly(t, h.snap())
	if after.Messages != before.Messages {
		t.Fatalf("a re-hearing counted: %d -> %d messages", before.Messages, after.Messages)
	}
	if h.w.oldDropped == 0 {
		t.Fatal("the re-hearing after the finalized horizon was not dropped by the guard")
	}
}

// One observer whose clock runs 10 min behind hears every third message
// (as in the plan's prototype: 30 %), its observation stored after the
// others'. With the median (the server's default) nothing splits: one
// entry, every message counted, no break. With the earliest time those
// messages move 10 min back and the train breaks, which is why the
// server opts into the median.
func TestAutomaticSendersSkewedObserverSplitsNothing1645(t *testing.T) {
	run := func(skew bool, mode anomaly.EventTime) *asSnapshot {
		h := newASHarness(t, func(c *AutomaticSendersConfig) { c.EventTime = mode })
		start := asAt(time.Hour)
		for i := 0; i < 16; i++ {
			at := start.Add(time.Duration(i) * 15 * time.Minute)
			h.pulse(fmt.Sprintf("w%04d", i), 0x7f, at, "68CE", "")
			if skew && i%3 == 1 {
				h.w.feedAll([]asRecord{h.hear(h.txs[fmt.Sprintf("w%04d", i)], at.Add(-10*time.Minute), `["68CE"]`)})
			}
			h.advance(at.Add(10 * time.Second))
		}
		h.advance(start.Add(16 * 15 * time.Minute))
		return h.snap()
	}
	clean := asOnly(t, run(false, anomaly.EventTimeMedian))
	skewed := asOnly(t, run(true, anomaly.EventTimeMedian))
	if clean.Messages != 16 || skewed.Messages != 16 || skewed.Breaks != 0 || !skewed.Running ||
		skewed.Since-clean.Since > int64(2*time.Second) || clean.Since-skewed.Since > int64(2*time.Second) {
		t.Fatalf("median:\nclean  %+v\nskewed %+v", clean, skewed)
	}
	early := run(true, anomaly.EventTimeEarliest)
	if len(early.entries) == 1 && early.entries[0].Messages == 16 && early.entries[0].Breaks == 0 {
		t.Fatalf("earliest time: the skewed observer should break the train, got %+v", early.entries[0])
	}
}

// The earliest time (the library default) lets that observer move every
// message 10 min back; this pins that the server uses the median.
func TestAutomaticSendersDefaultEventTimeIsMedian1645(t *testing.T) {
	if defaultAutomaticSendersConfig().normalizerConfig().EventTime.String() != "median" {
		t.Fatal("the server's default event time must be the median")
	}
}

// A restart rebuilds from the store in stored order and gives the same
// entry IDs as the live run.
func TestAutomaticSendersRestartGivesSameIDs1645(t *testing.T) {
	h := newASHarness(t, nil)
	start := asAt(time.Hour)
	end := start.Add(6 * time.Hour)
	h.run(end, botPulses("a", 0x7f, start, 10, 30*time.Minute, "68CE", ""),
		botPulses("b", 0x22, start.Add(7*time.Minute), 30, 10*time.Minute, "0284", ""))
	live := h.snap()
	if len(live.entries) != 2 {
		t.Fatalf("live: %d entries", len(live.entries))
	}
	w2, err := newASWorker(h.cfg, func() time.Time { return h.now })
	if err != nil {
		t.Fatal(err)
	}
	recs := append([]asRecord(nil), h.all...)
	rand.New(rand.NewSource(1)).Shuffle(len(recs), func(i, j int) { recs[i], recs[j] = recs[j], recs[i] })
	w2.feedAll(recs)
	w2.advance(end.UnixNano())
	rebuilt := w2.snapshot(0)
	for i := range live.entries {
		l, r := live.entries[i], rebuilt.entries[i]
		if l.ID != r.ID || l.Messages != r.Messages || l.Since != r.Since || l.Running != r.Running {
			t.Fatalf("entry %d differs after a rebuild:\nlive    %+v\nrebuilt %+v", i, l, r)
		}
	}
}

func TestAutomaticSendersMergesRestartsWithinGap1645(t *testing.T) {
	h := newASHarness(t, nil)
	start := asAt(time.Hour)
	h.bot("a", 0x7f, start, 10, 10*time.Minute, "68CE", "")
	// pause 2 h (stops after 3 missed pulses), then the same key again
	restart := start.Add(9*10*time.Minute + 2*time.Hour)
	h.bot("b", 0x7f, restart, 10, 10*time.Minute, "68CE", "")
	h.advance(restart.Add(100 * time.Minute))
	e := asOnly(t, h.snap())
	if e.Breaks != 1 || !e.Running || e.Messages != 20 {
		t.Fatalf("restart within mergeGapHours: %+v", e)
	}
	// with mergeGapHours 0 the restart is a new entry
	h0 := newASHarness(t, func(c *AutomaticSendersConfig) { c.MergeGapHours = 0 })
	h0.bot("a", 0x7f, start, 10, 10*time.Minute, "68CE", "")
	h0.bot("b", 0x7f, restart, 10, 10*time.Minute, "68CE", "")
	h0.advance(restart.Add(100 * time.Minute))
	if n := len(h0.snap().entries); n != 2 {
		t.Fatalf("mergeGapHours 0: %d entries, want 2", n)
	}
}

func TestAutomaticSendersHeardDirectlyIsItsOwnKey1645(t *testing.T) {
	h := newASHarness(t, nil)
	start := asAt(time.Hour)
	h.run(start.Add(2*time.Hour), botPulses("a", 0x7f, start, 10, 10*time.Minute, "", ""),
		botPulses("b", 0x7f, start.Add(3*time.Minute), 10, 10*time.Minute, "68CE", ""))
	s := h.snap()
	if len(s.entries) != 2 {
		t.Fatalf("%d entries, want 2", len(s.entries))
	}
	direct := 0
	for _, e := range s.entries {
		if e.Direct {
			direct++
			if e.hopHex() != "" {
				t.Fatalf("a direct entry has a first hop: %+v", e)
			}
		}
	}
	if direct != 1 {
		t.Fatalf("%d direct entries, want 1", direct)
	}
}

// A channel name appears only after a message of the entry was decrypted.
func TestAutomaticSendersChannelNameOnlyWhenDecrypted1645(t *testing.T) {
	h := newASHarness(t, nil)
	start := asAt(time.Hour)
	h.bot("a", 0x7f, start, 10, 10*time.Minute, "68CE", "")
	if e := asOnly(t, h.snap()); e.ChanName != "" || len(e.Senders) != 0 {
		t.Fatalf("named without a decrypted message: %+v", e)
	}
	// an undecrypted message whose decoded JSON still carries a placeholder
	// channel and a sender field is not a decrypted message
	at := start.Add(10 * 10 * time.Minute)
	h.pulse("a0010", 0x7f, at, "68CE", `{"type":"GRP_TXT","channel":"ch7","sender":"x","decryptionStatus":"no_key"}`)
	h.advance(at.Add(2 * time.Minute))
	if e := asOnly(t, h.snap()); e.ChanName != "" || len(e.Senders) != 0 {
		t.Fatalf("named from an undecrypted message: %+v", e)
	}
	// #1794: a decrypted message with a sender name is keyed on that
	// sender, so it no longer joins this route entry; the sender's own
	// entry carries the name once a message of it was decrypted.
	at = start.Add(11 * 10 * time.Minute)
	h.bot("w", 0x7f, at, 10, 10*time.Minute, "68CE", asChanDecoded("#weather", "WX-Bot"))
	s := h.snap()
	if len(s.entries) != 2 {
		t.Fatalf("want the route entry and the sender's entry: %+v", s.entries)
	}
	for _, e := range s.entries {
		if strings.Contains(e.Key, "|org=") {
			if e.ChanName != "#weather" || len(e.Senders) != 1 || e.Senders[0].Name != "WX-Bot" {
				t.Fatalf("after decrypted messages: %+v", e)
			}
		} else if e.ChanName != "" || len(e.Senders) != 0 {
			t.Fatalf("the route entry got a name: %+v", e)
		}
	}
}

// Hostile: 10,000 new keys in one hour (forged channel bytes and first
// hops), with the key cap lowered to 2,000 so it is reached. The key table
// stays within the cap, the answer says coverageReduced, and a bot that was
// already listed keeps running.
func TestAutomaticSendersHostileKeyFlood1645(t *testing.T) {
	h := newASHarness(t, func(c *AutomaticSendersConfig) { c.Limits.MaxKeys = 2000 })
	start := asAt(time.Hour)
	h.bot("bot", 0x7f, start, 10, 5*time.Minute, "68CE", "")
	rng := rand.New(rand.NewSource(7))
	floodAt := start.Add(10 * 5 * time.Minute)
	for i := 0; i < 10_000; i++ {
		at := floodAt.Add(time.Duration(i) * 360 * time.Millisecond)
		hop := fmt.Sprintf("%04X", rng.Intn(1<<16))
		tx := asTx(fmt.Sprintf("f%05d", i), byte(rng.Intn(256)), 40, "")
		h.w.feedAll([]asRecord{h.hear(tx, at, `["`+hop+`"]`)})
		if i%500 == 0 {
			// the bot keeps its rhythm through the flood
			k := 10 + i/500
			bt := start.Add(time.Duration(k) * 5 * time.Minute)
			if bt.Before(at) {
				h.pulse(fmt.Sprintf("bot%04d", k), 0x7f, bt, "68CE", "")
			}
		}
	}
	h.advance(floodAt.Add(time.Hour + time.Minute))
	ds := h.w.det.Snapshot()
	for _, n := range ds.Keys {
		if n > 2000 {
			t.Fatalf("key table grew to %d, cap 2000", n)
		}
	}
	s := h.snap()
	if !s.coverageReduced {
		t.Fatal("key evictions must set coverageReduced")
	}
	if len(s.entries) > h.cfg.MaxEntries {
		t.Fatalf("%d entries over the cap", len(s.entries))
	}
}

// With the default caps the same flood stays far below 20,000 keys and
// lists nothing: one message per key is no rhythm.
func TestAutomaticSendersHostileFloodDefaultCaps1645(t *testing.T) {
	h := newASHarness(t, nil)
	rng := rand.New(rand.NewSource(9))
	start := asAt(time.Hour)
	for i := 0; i < 10_000; i++ {
		tx := asTx(fmt.Sprintf("f%05d", i), byte(rng.Intn(256)), 40, "")
		h.w.feedAll([]asRecord{h.hear(tx, start.Add(time.Duration(i)*360*time.Millisecond), fmt.Sprintf(`["%04X"]`, rng.Intn(1<<16)))})
	}
	h.advance(start.Add(time.Hour + time.Minute))
	ds := h.w.det.Snapshot()
	if ds.Keys[1] > 10_000 || len(h.snap().entries) != 0 {
		t.Fatalf("keys %v, entries %d", ds.Keys, len(h.snap().entries))
	}
	if len(h.w.facts) > h.cfg.Limits.MaxPendingTx {
		t.Fatalf("pending facts %d over the Normalizer cap", len(h.w.facts))
	}
}

// When every entry is running, a new one is refused and truncated is set;
// a running entry is never dropped. A stopped entry makes room.
func TestAutomaticSendersEntryCapRefusesNewWhenAllRunning1645(t *testing.T) {
	h := newASHarness(t, func(c *AutomaticSendersConfig) { c.MaxEntries = 2 })
	start := asAt(time.Hour)
	var bots [][]asPulse
	for k, ch := range []byte{0x11, 0x22, 0x33} {
		bots = append(bots, botPulses(fmt.Sprintf("b%d-", k), ch, start.Add(time.Duration(k)*time.Minute), 10, 10*time.Minute, "68CE", ""))
	}
	h.run(start.Add(100*time.Minute), bots...)
	s := h.snap()
	if len(s.entries) != 2 || !s.truncated {
		t.Fatalf("entries %d truncated %v", len(s.entries), s.truncated)
	}
	for _, e := range s.entries {
		if !e.Running || e.Channel == 0x33 {
			t.Fatalf("a running entry was dropped or the third admitted: %+v", s.entries)
		}
	}
}

func TestAutomaticSendersHostileNames1645(t *testing.T) {
	h := newASHarness(t, nil)
	start := asAt(time.Hour)
	long := strings.Repeat("W", 150)
	names := []string{`<img src=x onerror=alert(1)>`, long, `"quoted"&<b>`}
	// #1794: a decrypted sender name is its own key, so a hostile name gets
	// its own entry and reaches it intact.
	h.bot("a", 0x7f, start, 10, 10*time.Minute, "68CE", asChanDecoded("#bots", long))
	e := asOnly(t, h.snap())
	if len(e.Senders) != 1 || e.Senders[0].Name != long {
		t.Fatalf("hostile name: %+v", e.Senders)
	}
	// more distinct names than the per-entry bound, fed straight to the
	// entry (since #1794 decrypted messages of different senders no longer
	// share a key, but the bound still holds whatever reaches an entry)
	for i := 0; i < 40; i++ {
		h.w.applyEvent(asPending{t: e.LastSeen + int64(i), key: e.Key,
			fx: &asTxFacts{hash: fmt.Sprintf("n%04d", i), decrypted: true, sender: fmt.Sprintf("n%02d", i)}})
	}
	e = asOnly(t, h.snap())
	if len(h.w.byKey[e.Key].senders) > asMaxSenderNames || !e.SendersCut {
		t.Fatalf("sender names unbounded: %d", len(h.w.byKey[e.Key].senders))
	}
	b := &asBase{resp: AutomaticSendersResponse{Entries: []AutomaticSenderEntry{{ID: e.ID}}},
		senders: [][]AutomaticSenderName{{{Name: names[0], Messages: 1}, {Name: long, Messages: 1}}}, candidates: [][]nodeInfo{nil}}
	out, err := json.Marshal(b.visible(asVisibilitySet{}))
	if err != nil {
		t.Fatal(err)
	}
	if escaped := "\\" + "u003cimg"; strings.Contains(string(out), "<img") || !strings.Contains(string(out), escaped) {
		t.Fatalf("HTML in a name must be escaped in JSON: %s", out)
	}
	if !strings.Contains(string(out), long) {
		t.Fatal("a long name must reach the page intact (the page caps it)")
	}
}

// One observation stamped 10 years ahead is dropped by the guard; it does
// not pull the arrival clock ahead, so the bot keeps running.
func TestAutomaticSendersClockTenYearsAhead1645(t *testing.T) {
	h := newASHarness(t, nil)
	start := asAt(time.Hour)
	h.now = start.Add(24 * time.Hour)
	h.bot("a", 0x7f, start, 10, 10*time.Minute, "68CE", "")
	ahead := start.AddDate(10, 0, 0)
	h.w.feedAll([]asRecord{h.hear(asTx("evil", 0x7f, 40, ""), ahead, `["68CE"]`)})
	h.advance(ahead) // a store whose newest time is that far ahead
	h.bot("b", 0x7f, start.Add(100*time.Minute), 5, 10*time.Minute, "68CE", "")
	h.advance(start.Add(150 * time.Minute))
	e := asOnly(t, h.snap())
	if h.w.futureDropped == 0 || h.w.clock >= ahead.UnixNano() {
		t.Fatalf("future observation not dropped (dropped %d, clock %v)", h.w.futureDropped, time.Unix(0, h.w.clock).UTC())
	}
	if !e.Running || e.Messages != 15 || e.Breaks != 0 {
		t.Fatalf("the bot did not survive: %+v", e)
	}
}

func TestAutomaticSendersFirstHopFromPathJSON1645(t *testing.T) {
	for p, want := range map[string]string{`["68CE","0102"]`: "68CE", `["7f"]`: "7F", `["A1B2C3"]`: "A1B2C3",
		`[]`: "", ``: "", `["ABCDEF01"]`: "", `["G1"]`: "", `["1"]`: ""} {
		w, hop, ok := firstHopFromPathJSON(p)
		got := ""
		if ok {
			got = asUpperHex(hop[:w])
		}
		if got != want {
			t.Errorf("%q: %q, want %q", p, got, want)
		}
	}
}

func TestAutomaticSendersChannelByteFromFrame1645(t *testing.T) {
	// flood, 2 hops of 2 bytes, payload 7F AA BB 01
	ch, n, ok := grpTxtChannelByte("1542112233447FAABB01")
	if !ok || ch != 0x7f || n != 4 {
		t.Fatalf("flood: %x %d %v", ch, n, ok)
	}
	// transport flood: 4 transport bytes first
	ch, _, ok = grpTxtChannelByte("1412345678007FAABB")
	if !ok || ch != 0x7f {
		t.Fatalf("transport flood: %x %v", ch, ok)
	}
	if _, _, ok := grpTxtChannelByte("1502AABB"); ok {
		t.Fatal("a frame without a payload must be refused")
	}
}

// Running entries come first, then by last pulse, newest first.
func TestAutomaticSendersEntryOrder1645(t *testing.T) {
	h := newASHarness(t, nil)
	start := asAt(time.Hour)
	h.run(start.Add(5*time.Hour),
		botPulses("old", 0x11, start, 10, 5*time.Minute, "68CE", ""),                    // stops first
		botPulses("mid", 0x22, start.Add(time.Hour), 10, 5*time.Minute, "68CE", ""),     // stops later
		botPulses("run", 0x33, start.Add(2*time.Minute), 60, 5*time.Minute, "68CE", "")) // still running
	s := h.snap()
	if len(s.entries) != 3 || !s.entries[0].Running || s.entries[0].Channel != 0x33 ||
		s.entries[1].Channel != 0x22 || s.entries[2].Channel != 0x11 || s.entries[1].Running || s.entries[2].Running {
		var got []string
		for _, e := range s.entries {
			got = append(got, fmt.Sprintf("%02X running=%v", e.Channel, e.Running))
		}
		t.Fatalf("order %v", got)
	}
}

// A 2-min bot; an observer whose clock runs 5 min fast hears every message and is often
// the store's newest row when the worker advances. Its time counts as now,
// so it pulls neither the arrival clock nor the detector's frontier ahead,
// and no other message comes out late.
func TestAutomaticSendersFastObserverLosesNothing1645(t *testing.T) {
	h := newASHarness(t, nil)
	start := asAt(time.Hour)
	for i := 0; i < 16; i++ {
		at := start.Add(time.Duration(i) * 2 * time.Minute)
		h.now = at.Add(5 * time.Second)
		h.pulse(fmt.Sprintf("w%04d", i), 0x7f, at, "68CE", "")
		fast := at.Add(5 * time.Minute)
		h.w.feedAll([]asRecord{h.hear(h.txs[fmt.Sprintf("w%04d", i)], fast, `["68CE"]`)})
		// a packet only the fast observer heard: its event time is its own
		h.w.feedAll([]asRecord{h.hear(asTx(fmt.Sprintf("lone%04d", i), 0x01, 40, ""), fast, `["0102"]`)})
		h.now = at.Add(30 * time.Second)
		h.advance(fast) // the store's newest observation is the fast one
	}
	h.now = start.Add(32 * time.Minute)
	h.advance(h.now)
	if late := h.w.det.Snapshot().Late; late != 0 {
		t.Fatalf("%d events late", late)
	}
	var e asEntryView
	for _, v := range h.snap().entries {
		if v.Channel == 0x7f {
			e = v
		}
	}
	if !e.Running || e.Messages != 16 || e.Breaks != 0 {
		t.Fatalf("fast observer: %+v", e)
	}
}

// A restart that bridges the break (one missed 30-min pulse: the quiet end
// fires, MaxMissing lets the next chain span the gap) joins the entry
// without counting the pulses before the break twice.
func TestAutomaticSendersMergeDoesNotDoubleCount1645(t *testing.T) {
	h := newASHarness(t, nil)
	start := asAt(time.Hour)
	var ps []asPulse
	for i := 0; i < 14; i++ {
		if i == 10 || i == 11 {
			continue // two missed pulses: 90 min quiet, ended at 60 min
		}
		ps = append(ps, asPulse{fmt.Sprintf("w%04d", i), 0x7f, start.Add(time.Duration(i) * 30 * time.Minute), "68CE", ""})
	}
	h.run(start.Add(14*30*time.Minute), ps)
	e := asOnly(t, h.snap())
	if e.Messages != 12 {
		t.Fatalf("12 messages sent, entry counts %d (breaks %d, running %v)", e.Messages, e.Breaks, e.Running)
	}
}

// When the end of an episode never reaches the worker, the next episode on
// the same key closes the old one instead of leaving it running for ever.
func TestAutomaticSendersMissedEndDoesNotRunForever1645(t *testing.T) {
	h := newASHarness(t, nil)
	start := asAt(time.Hour)
	h.bot("a", 0x7f, start, 10, 10*time.Minute, "68CE", "")
	e := h.w.byKey[asOnly(t, h.snap()).Key]
	// simulate a dropped end: a new episode ID on the same key while running
	c := anomaly.Candidate{EventID: "other-episode", Kind: anomaly.KindPeriodic, To: anomaly.StateActive,
		At: start.Add(4 * time.Hour), Key: mustStreamKey(t, h)}
	h.w.apply(&c)
	if len(h.w.entries) != 1 || !e.running || e.breaks != 1 || e.episode != "other-episode" {
		t.Fatalf("entries %d, entry %+v", len(h.w.entries), e)
	}
}

func mustStreamKey(t *testing.T, h *asHarness) anomaly.Key {
	t.Helper()
	k, err := anomaly.ParseKey(asOnly(t, h.snap()).Key)
	if err != nil {
		t.Fatal(err)
	}
	return k
}

// fastPulse sends one message the way a live store sees it when one
// observer's clock runs lead ahead of the server's: that observer hears it
// first, so its row is stored first, at a wall-clock time of t+0.4 s with a
// stamp of t+lead; three observers follow 1-3 s after t, stored at t+3.5 s.
// A second packet on channel 0x01 is heard only by the fast observer, so
// its event time is that observer's stamp. mid, when set, runs between the
// fast row and the others (a restart there sees a stored time ahead of the
// wall clock).
func (h *asHarness) fastPulse(i int, t time.Time, lead time.Duration, mid func()) {
	tx := asTx(fmt.Sprintf("w%04d", i), 0x7f, 99, "")
	lone := asTx(fmt.Sprintf("lone%04d", i), 0x01, 40, "")
	h.now = t.Add(400 * time.Millisecond)
	h.w.feedAll([]asRecord{h.hear(tx, t.Add(lead), `["68CE","0102"]`), h.hear(lone, t.Add(lead), `["0102"]`)})
	if mid != nil {
		mid()
	}
	h.now = t.Add(3500 * time.Millisecond)
	var recs []asRecord
	for k := 1; k <= 3; k++ {
		recs = append(recs, h.hear(tx, t.Add(time.Duration(k)*time.Second), `["68CE","0102"]`))
	}
	h.w.feedAll(recs)
	h.now = t.Add(10 * time.Second)
	h.advance(h.now)
}

// asFastSchedule: a 10-min bot for 4 h, then 2 h of quiet, so its entry
// starts, runs and stops.
const asFastPulses = 24

func asFastAt(i int) time.Time { return asAt(time.Hour).Add(time.Duration(i) * 10 * time.Minute) }

func asFastEnd() time.Time { return asFastAt(asFastPulses).Add(2 * time.Hour) }

// rebuild replaces the worker with a new one rebuilt from every record
// stored so far, as a restart at the harness's wall clock does.
func (h *asHarness) rebuild() {
	h.t.Helper()
	w, err := newASWorker(h.cfg, func() time.Time { return h.now })
	if err != nil {
		h.t.Fatal(err)
	}
	recs := append([]asRecord(nil), h.all...)
	w.feedAll(recs)
	w.advance(h.all[len(h.all)-1].ts) // the store's newest row
	w.warm = false
	h.w = w
}

func asSameEntries(t *testing.T, what string, a, b *asSnapshot) {
	t.Helper()
	if len(a.entries) == 0 || len(a.entries) != len(b.entries) {
		t.Fatalf("%s: %d entries vs %d", what, len(a.entries), len(b.entries))
	}
	for i := range a.entries {
		x, y := a.entries[i], b.entries[i]
		if x.ID != y.ID || x.Since != y.Since || x.LastSeen != y.LastSeen || x.StoppedAt != y.StoppedAt ||
			x.Messages != y.Messages || x.Running != y.Running || x.Breaks != y.Breaks || x.Period != y.Period {
			t.Fatalf("%s: entry %d differs:\n%+v\n%+v", what, i, x, y)
		}
	}
}

// PR#1667 review F2: an observer stamped 1-2 s ahead of the server clock
// must not change entry IDs or times across a restart. The event time is
// the stored time; only the arrival clock is held back to the wall clock.
func TestAutomaticSendersRestartSameWithFastObserver1645(t *testing.T) {
	for _, lead := range []time.Duration{time.Second, 2 * time.Second} {
		h := newASHarness(t, nil)
		for i := 0; i < asFastPulses; i++ {
			h.fastPulse(i, asFastAt(i), lead, nil)
		}
		h.now = asFastEnd()
		h.advance(h.now)
		live := h.snap()
		if len(live.entries) != 2 {
			t.Fatalf("lead %s: live run has %d entries, want the bot and the fast observer's own stream", lead, len(live.entries))
		}
		h.now = asFastEnd().Add(time.Minute) // the restart
		h.rebuild()
		h.advance(asFastEnd())
		asSameEntries(t, fmt.Sprintf("lead %s, live vs restart", lead), live, h.w.snapshot(0))
	}
}

// The same with several restarts while the bot runs: one between pulses,
// one right after the fast observer's row was stored (its stamp is still
// ahead of the wall clock), one after the entry started.
func TestAutomaticSendersSeveralRestartsWithFastObserver1645(t *testing.T) {
	const lead = 2 * time.Second
	ref := newASHarness(t, nil)
	for i := 0; i < asFastPulses; i++ {
		ref.fastPulse(i, asFastAt(i), lead, nil)
	}
	ref.now = asFastEnd()
	ref.advance(ref.now)

	h := newASHarness(t, nil)
	restarts := 0
	for i := 0; i < asFastPulses; i++ {
		var mid func()
		switch i {
		case 3, 15:
			mid = func() { h.rebuild(); restarts++ }
		}
		h.fastPulse(i, asFastAt(i), lead, mid)
		if i == 6 || i == 11 || i == 20 {
			h.now = h.now.Add(time.Minute)
			h.rebuild()
			restarts++
		}
	}
	h.now = asFastEnd()
	h.advance(h.now)
	if restarts != 5 {
		t.Fatalf("%d restarts", restarts)
	}
	asSameEntries(t, "one run vs five restarts", ref.snap(), h.snap())
}

// A 2-min bot heard only by an observer whose clock runs 5 min fast: its events
// wait in the hold until the arrival clock reaches their stored times, and
// the clock's advance releases them without new traffic. The entry keeps
// the stored times.
func TestAutomaticSendersFastObserversOwnBotKeepsStoredTimes1645(t *testing.T) {
	h := newASHarness(t, nil)
	const lead = 5 * time.Minute
	start := asAt(time.Hour)
	for i := 0; i < 12; i++ {
		at := start.Add(time.Duration(i) * 2 * time.Minute)
		h.now = at.Add(400 * time.Millisecond)
		h.w.feedAll([]asRecord{h.hear(asTx(fmt.Sprintf("f%04d", i), 0x33, 50, ""), at.Add(lead), `["0102"]`)})
	}
	if h.w.ahead == 0 || h.w.hold.Len() == 0 {
		t.Fatalf("ahead %d, held %d: the fast stamps never waited", h.w.ahead, h.w.hold.Len())
	}
	last := start.Add(11*2*time.Minute + lead)
	for _, d := range []time.Duration{time.Minute, 10 * time.Minute} {
		h.now = last.Add(d)
		h.advance(h.now) // no new traffic: the tick
	}
	if h.w.hold.Len() != 0 {
		t.Fatalf("%d events still held after the clock passed them", h.w.hold.Len())
	}
	e := asOnly(t, h.snap())
	if e.Messages != 12 || e.Since != start.Add(lead).UnixNano() || e.LastSeen != last.UnixNano() {
		t.Fatalf("entry %+v, want 12 messages from %s to %s (stored times)", e, start.Add(lead), last)
	}
}

// The hold is bounded by limits.maxReorderBuffer: when full, the earliest
// held event is fed at once and the cut counts as reduced coverage.
func TestAutomaticSendersHoldIsBounded1645(t *testing.T) {
	h := newASHarness(t, func(c *AutomaticSendersConfig) { c.Limits.MaxReorderBuffer = 8 })
	start := asAt(time.Hour)
	h.now = start
	// packets only one fast observer heard, stamped 2-12 min ahead
	for i := 0; i < 40; i++ {
		h.w.feedAll([]asRecord{h.hear(asTx(fmt.Sprintf("x%04d", i), byte(i), 50, ""), start.Add(2*time.Minute+time.Duration(i)*15*time.Second), `["0102"]`)})
	}
	h.now = start.Add(time.Minute)
	h.advance(h.now) // the Normalizer releases them; the hold takes at most 8
	if h.w.hold.Len() > 8 || h.w.holdForced != 32 {
		t.Fatalf("held %d, forced %d", h.w.hold.Len(), h.w.holdForced)
	}
	if ds := h.w.det.Snapshot(); ds.ReorderForced != 0 || ds.Late != 0 {
		t.Fatalf("the detector cut evidence itself (reorder forced %d, late %d): the test must isolate the hold", ds.ReorderForced, ds.Late)
	}
	if !h.snap().coverageReduced {
		t.Fatal("a full hold must set coverageReduced")
	}
}

// The Normalizer finalizes in deadline order. After a clock jump (2 h with
// no traffic) a fast observer's packet and an older message share a
// deadline; they must reach the detector in time order, or the fast one
// makes the older one late.
func TestAutomaticSendersClockJumpFeedsInTimeOrder1645(t *testing.T) {
	h := newASHarness(t, nil)
	at := func(i int) time.Time { return asAt(time.Hour).Add(time.Duration(i) * 90 * time.Second) }
	for i := 0; i < 40; i++ {
		h.fastPulse(i, at(i), 5*time.Minute, nil)
	}
	h.now = at(40).Add(2 * time.Hour)
	h.advance(h.now)
	if late := h.w.det.Snapshot().Late; late != 0 {
		t.Fatalf("%d events late after the clock jump", late)
	}
	for _, e := range h.snap().entries {
		if e.Messages != 40 {
			t.Fatalf("entry on %02X counts %d of 40 messages", e.Channel, e.Messages)
		}
	}
}

// limits.maxObsPerTx: a replay of 8 days of real data cut 5,579 of 15,443
// messages at 64 observations per message and none at 256, so the
// default is 512. A message heard 200 times keeps every observation and
// does not set coverageReduced.
func TestAutomaticSendersHeardTwoHundredTimesNotReduced1645(t *testing.T) {
	h := newASHarness(t, nil)
	start := asAt(time.Hour)
	for i := 0; i < 10; i++ {
		at := start.Add(time.Duration(i) * 10 * time.Minute)
		tx := asTx(fmt.Sprintf("w%04d", i), 0x7f, 99, "")
		var recs []asRecord
		for k := 0; k < 200; k++ {
			recs = append(recs, h.hear(tx, at.Add(time.Duration(k%20)*time.Second), `["68CE","0102"]`))
		}
		h.w.feedAll(recs)
		h.advance(at.Add(time.Minute))
	}
	h.advance(start.Add(100 * time.Minute))
	if st := h.w.norm.Stats(); st.DroppedFanout != 0 || st.Accepted != 2000 {
		t.Fatalf("normalizer %+v: observations of a message heard 200 times were cut", st)
	}
	s := h.snap()
	if s.coverageReduced {
		t.Fatal("a message heard 200 times set coverageReduced")
	}
	if e := asOnly(t, s); e.Messages != 10 {
		t.Fatalf("entry %+v", e)
	}
}

// PR#1667 review F5, documented choice: messages counts the chain that got
// the entry listed; senders, samples, typical size and channel name start
// at the detection (the trigger included). The OpenAPI text says so.
func TestAutomaticSendersAttributionStartsAtDetection1645(t *testing.T) {
	h := newASHarness(t, nil)
	h.bot("w", 0x7f, asBotAt(0), 12, 10*time.Minute, "68CE", asChanDecoded("#weather", "WX-Bot"))
	h.advance(asBotAt(11).Add(2 * time.Minute))
	e := asOnly(t, h.snap())
	if e.Messages != 12 || len(e.Senders) != 1 || e.ChanName != "#weather" {
		t.Fatalf("entry %+v", e)
	}
	attributed := e.Senders[0].Messages
	if attributed <= 0 || attributed >= e.Messages || len(e.Samples) != attributed {
		t.Fatalf("%d messages, %d attributed to the sender, %d samples: want the attribution to start at the detection",
			e.Messages, attributed, len(e.Samples))
	}
	if d := routeDescriptions()["GET /api/analytics/automatic-senders"].Description; !strings.Contains(d, "start at the detection") {
		t.Fatal("the OpenAPI description must say where the attributed counts start")
	}
}

// PR#1667 review round 3, finding 1: a 90-s-fast observer that hears only
// its own packets must not cost an honest bot the row its slowest observer
// stores 40 s late, on a store with no other traffic: the live run and a
// rebuild list the same bot.
func TestAutomaticSendersFastObserverLeavesHonestBotAlone1645(t *testing.T) {
	type row struct {
		store, ts time.Time
		hash      string
		ch        byte
		path      string
	}
	t0 := asAt(time.Hour)
	var rows []row
	for i := 0; i < 30; i++ {
		at := t0.Add(time.Duration(i) * 7 * time.Minute)
		for _, o := range []struct{ heard, late time.Duration }{{time.Second, time.Second}, {3 * time.Second, 2 * time.Second}, {6 * time.Second, 40 * time.Second}} {
			rows = append(rows, row{at.Add(o.heard + o.late), at.Add(o.heard), fmt.Sprintf("b%04d", i), 0x7f, `["68CE","0102"]`})
		}
	}
	for j := 0; j < 70; j++ {
		at := t0.Add(time.Duration(j)*3*time.Minute + 37*time.Second)
		rows = append(rows, row{at.Add(300 * time.Millisecond), at.Add(90 * time.Second), fmt.Sprintf("l%04d", j), 0x01, `["0102"]`})
	}
	sort.SliceStable(rows, func(i, j int) bool { return rows[i].store.Before(rows[j].store) })
	h := newASHarness(t, nil)
	newest := t0
	next := 0
	for h.now = t0; next < len(rows); h.now = h.now.Add(5 * time.Second) {
		for next < len(rows) && !rows[next].store.After(h.now) {
			r := rows[next]
			h.w.feedAll([]asRecord{h.hear(asTx(r.hash, r.ch, 99, ""), r.ts, r.path)})
			newest = r.ts
			next++
		}
		h.advance(newest)
	}
	bot := func(s *asSnapshot) asEntryView {
		for _, e := range s.entries {
			if e.Channel == 0x7f {
				return e
			}
		}
		t.Fatal("the bot is not listed")
		return asEntryView{}
	}
	live := bot(h.snap())
	h.rebuild()
	if again := bot(h.snap()); again.ID != live.ID || again.Since != live.Since || again.Period != live.Period {
		t.Fatalf("the bot differs after a restart:\n%+v\n%+v", live, again)
	}
}

// PR#1667 review round 2, finding 3: observations of one message wait in
// the queue when the tick comes, and the store's newest row is past that
// message's settle deadline. They must be fed before the clock moves.
func TestAutomaticSendersTickFeedsTheQueueFirst1645(t *testing.T) {
	h := newASHarness(t, nil)
	a := &automaticSenders{cfg: h.cfg, now: func() time.Time { return h.now }}
	tx := asTx("tick0001", 0x7f, 99, "")
	start := asAt(time.Hour)
	path := `["68CE","0102"]`
	h.w.feedAll([]asRecord{h.hear(tx, start, path), h.hear(tx, start.Add(time.Second), path)})
	a.queue = []asRecord{h.hear(tx, start.Add(2*time.Second), path), h.hear(tx, start.Add(3*time.Second), path)}
	buf := a.step(h.w, newFakeASStore(nil, start.Add(2*time.Minute)), true, nil)
	if len(buf) != 0 || len(a.queue) != 0 {
		t.Fatalf("queue not drained: %d %d", len(buf), len(a.queue))
	}
	if s := h.w.norm.Stats(); s.Late != 0 || s.Accepted != 4 {
		t.Fatalf("%d of 4 observations late, %d accepted", s.Late, s.Accepted)
	}
	if h.w.clock != start.Add(2*time.Minute).UnixNano() {
		t.Fatal("the tick did not move the clock")
	}
}

// The newest row is read before the queue is taken: a row stored in
// between waits for the next step, and the clock must not pass it.
func TestAutomaticSendersTickReadsNewestBeforeTheQueue1645(t *testing.T) {
	h := newASHarness(t, nil)
	a := &automaticSenders{cfg: h.cfg, now: func() time.Time { return h.now }}
	tx := asTx("tick0002", 0x7f, 99, "")
	start := asAt(time.Hour)
	path := `["68CE","0102"]`
	h.w.feedAll([]asRecord{h.hear(tx, start, path)})
	late := h.hear(tx, start.Add(2*time.Second), path)
	st := &queueOnReadStore{a: a, rec: late, newest: start.Add(2 * time.Minute)}
	a.step(h.w, st, true, nil)
	a.step(h.w, st, false, nil)
	if s := h.w.norm.Stats(); s.Late != 0 || s.Accepted != 2 {
		t.Fatalf("%d late, %d accepted, want both rows counted", s.Late, s.Accepted)
	}
}

// queueOnReadStore stores a row at the moment its newest time is read.
type queueOnReadStore struct {
	a      *automaticSenders
	rec    asRecord
	newest time.Time
}

func (q *queueOnReadStore) asRebuildRecords() []asRecord { return nil }
func (q *queueOnReadStore) asNewestObsTime() int64 {
	q.a.queue = append(q.a.queue, q.rec)
	return q.newest.UnixNano()
}
