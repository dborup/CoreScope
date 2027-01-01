package main

import (
	"encoding/json"
	"fmt"
	"reflect"
	"regexp"
	"runtime"
	"strings"
	"testing"
	"time"
)

// #1804 M3: the airtime of the senders listed with all repeats, and their
// share of channel messages per day. All names, texts and times are made up.

// rbRebuiltFrom runs a worker's rebuild on store, as startAutomaticSenders
// does, then moves the clock 5 min past the newest row, as later traffic
// would, so the messages of the last minute leave the reorder hold too,
// and returns its snapshot.
func rbRebuiltFrom(t *testing.T, store *PacketStore, cfg AutomaticSendersConfig) *asSnapshot {
	t.Helper()
	now := asT0.Add(30 * 24 * time.Hour)
	w, err := newASWorker(cfg, func() time.Time { return now })
	if err != nil {
		t.Fatal(err)
	}
	w.feedAll(store.asRebuildRecords())
	w.advance(store.asNewestObsTime())
	w.warm = false
	w.advance(store.asNewestObsTime() + int64(5*time.Minute))
	return w.snapshot(0)
}

func rbSumNs(v []int64) int64 {
	var n int64
	for _, x := range v {
		n += x
	}
	return n
}

// The airtime of a listed sender is relayAirtime (LoRa time on air x the
// distinct repeaters of the resolved paths) summed over its messages: the
// same total AirtimeForTransmissions, the function behind Relay Airtime
// Share, gives for the same transmissions. The totals of readable messages
// likewise.
func TestBotsRelayAirtimeIsRelayAirtimeShare1804(t *testing.T) {
	store, txs := rbAirStore(3)
	cfg := defaultAutomaticSendersConfig()
	cfg.Enabled, cfg.WindowDays = true, 10 // the whole week, whatever day it ends on
	snap := rbRebuiltFrom(t, store, cfg).replies

	bySender := map[string][]int64{}
	var readable []int64
	for _, tx := range txs {
		fx, _ := asFactsOf(tx)
		if !fx.decrypted || cfg.isExcluded(fx.channel) {
			continue
		}
		readable = append(readable, int64(tx.ID))
		if fx.sender != "" {
			bySender[fx.sender] = append(bySender[fx.sender], int64(tx.ID))
		}
	}
	listed := 0
	for _, r := range snap.rows {
		if r.Answers == nil {
			continue
		}
		listed++
		want, ok := store.AirtimeForTransmissions(bySender[r.Name])
		if !ok || want == 0 {
			t.Fatalf("%s: no relay airtime to compare (%v, %v)", r.Name, want, ok)
		}
		if got := rbSumNs(r.dayRelayNs); got != int64(want) || r.RelayAirtimeMs != want.Milliseconds() {
			t.Errorf("%s: %d ns (%d ms), relayAirtime of the same %d transmissions %d ns (%d ms)",
				r.Name, got, r.RelayAirtimeMs, len(bySender[r.Name]), int64(want), want.Milliseconds())
		}
		if r.RelayAirtimeMs <= r.AirtimeMs {
			t.Errorf("%s: with up to 8 repeaters a message, the repeats (%d ms) should exceed one transmission each (%d ms)", r.Name, r.RelayAirtimeMs, r.AirtimeMs)
		}
	}
	if listed < 4 {
		t.Fatalf("only %d senders listed; the synthetic week has 8 that answer", listed)
	}
	want, _ := store.AirtimeForTransmissions(readable)
	if got := rbSumNs(snap.readRelayNs); got != int64(want) {
		t.Fatalf("readable messages: %d ns, relayAirtime %d ns", got, int64(want))
	}
}

// relayAirtime is the per-transmission formula of Relay Airtime Share; the
// tracker uses the same function (no second formula).
func TestBotsRelayAirtimeFormula1804(t *testing.T) {
	store := newRelayAirtimeShareTestStore(nil)
	p := store.resolveLoRaPreset()
	tx := asTx("f1", rbCh, 70, "")
	tx.ID = 1
	store = newRelayAirtimeShareTestStore([]*StoreTx{tx})
	store.addToResolvedPubkeyIndex(1, []string{"r1", "r2", "r3"})
	d, relays := store.airtimeForTx(tx, p)
	if relays != 3 || d != relayAirtime(len(tx.RawHex)/2, 3, p) || relayAirtime(len(tx.RawHex)/2, 0, p) != 0 {
		t.Fatalf("airtimeForTx %v x %d, relayAirtime %v", d, relays, relayAirtime(len(tx.RawHex)/2, 3, p))
	}
}

// Live, a message's repeater count is the count after its newest copy that
// arrived before the message is counted: copies still pending in the
// Normalizer, and a copy that comes after the Normalizer finalized the
// message but within the reorder hold. The sender's own transmission is
// not counted: a message no repeater forwarded adds no repeat airtime,
// while its one-transmission airtime still counts.
func TestBotsRelayAirtimeLiveTakesTheNewestCount1804(t *testing.T) {
	h := newASHarness(t, nil)
	relayed := asTx("live-1", rbCh, 60, rbDecoded(rbChName, "Echo-A", "pong one"))
	alone := asTx("live-2", rbCh, 64, rbDecoded(rbChName, "Echo-A", "pong two!"))
	r1, r2 := h.hear(relayed, asAt(0), ""), h.hear(relayed, asAt(2*time.Second), "")
	r1.relays, r2.relays = 1, 3
	h.w.feedAll([]asRecord{r1, r2})
	h.advance(asAt(45 * time.Second)) // past the settle window, within the 60 s reorder hold
	if len(h.w.replies.held) != 1 {
		t.Fatalf("the finalized message must wait in the hold: %d held", len(h.w.replies.held))
	}
	r3 := h.hear(relayed, asAt(44*time.Second), "")
	r3.relays = 6
	h.w.feedAll([]asRecord{r3, h.hear(alone, asAt(50*time.Second), "")})
	h.advance(asAt(10 * time.Minute))
	p := h.cfg.Replies.preset
	want := int64(relayAirtime(len(relayed.RawHex)/2, 6, p))
	s := h.w.replies.senders["Echo-A"]
	if s == nil {
		t.Fatal("no sender state")
	}
	if got := rbSumNs(s.rep); got != want {
		t.Fatalf("repeat airtime %d ns, want %d (6 repeaters, the newest count; the unrelayed message adds 0)", got, want)
	}
	snap := h.snap().replies
	if got := rbSumNs(snap.readRelayNs); got != want {
		t.Fatalf("readable repeat airtime %d ns, want %d", got, want)
	}
	if snap.readAirUs != h.w.replies.toa(uint16(len(relayed.RawHex)/2))+h.w.replies.toa(uint16(len(alone.RawHex)/2)) {
		t.Fatalf("one-transmission airtime must still count both messages: %d µs", snap.readAirUs)
	}
	if len(h.w.replies.held) != 0 {
		t.Fatalf("%d facts still held after they were counted", len(h.w.replies.held))
	}
}

// The count is the highest across a message's copies, not the last one fed
// (PR 1856 review N1): within one poll the copies are fed in row-ID order,
// and a copy whose path names fewer repeaters can come last. "Last copy
// wins" would count 1 repeater here instead of 4.
func TestBotsRelayAirtimeHighestCountAcrossCopies1804(t *testing.T) {
	h := newASHarness(t, nil)
	tx := asTx("live-hi", rbCh, 60, rbDecoded(rbChName, "Echo-A", "pong"))
	r1, r2, r3 := h.hear(tx, asAt(0), ""), h.hear(tx, asAt(time.Second), ""), h.hear(tx, asAt(2*time.Second), "")
	r1.relays, r2.relays, r3.relays = 2, 4, 1
	h.w.feedAll([]asRecord{r1, r2, r3}) // one poll; the last copy names the fewest
	h.advance(asAt(10 * time.Minute))
	want := int64(relayAirtime(len(tx.RawHex)/2, 4, h.cfg.Replies.preset))
	s := h.w.replies.senders["Echo-A"]
	if s == nil {
		t.Fatal("no sender state")
	}
	if got := rbSumNs(s.rep); got != want {
		t.Fatalf("repeat airtime %d ns, want %d (4 repeaters, the highest of 2, 4, 1)", got, want)
	}
	if got := rbSumNs(h.snap().replies.readRelayNs); got != want {
		t.Fatalf("readable repeat airtime %d ns, want %d", got, want)
	}
}

// A message decrypted here whose decoded form names no sender is still a
// readable message (PR 1856 review N3): it counts in the readable
// messages, their airtime and their airtime with repeats, though it
// belongs to no sender row. Leaving it out of the totals would raise the
// listed senders' share.
func TestBotsSenderlessMessageCountsAsReadable1804(t *testing.T) {
	h := newASHarness(t, nil)
	h.relayN = func(string) uint16 { return 2 }
	named := asTx("ro-1", rbCh, 60, rbDecoded(rbChName, "Echo-A", "pong"))
	b, _ := json.Marshal(map[string]string{"type": "CHAN", "channel": rbChName, "text": "no sender here"})
	nameless := asTx("ro-2", rbCh, 70, string(b))
	if fx, _ := asFactsOf(nameless); !fx.decrypted || fx.sender != "" {
		t.Fatalf("the test message must be readable without a sender: %+v", fx)
	}
	h.w.feedAll([]asRecord{h.hear(named, asAt(0), ""), h.hear(nameless, asAt(5*time.Second), "")})
	h.advance(asAt(10 * time.Minute))
	snap := h.snap().replies
	readable := 0
	for _, n := range snap.readable {
		readable += n
	}
	if readable != 2 {
		t.Fatalf("readable messages %d, want 2 (the one without a sender counts)", readable)
	}
	tr, p := h.w.replies, h.cfg.Replies.preset
	if want := tr.toa(uint16(len(named.RawHex)/2)) + tr.toa(uint16(len(nameless.RawHex)/2)); snap.readAirUs != want {
		t.Fatalf("readable airtime %d µs, want %d (both messages)", snap.readAirUs, want)
	}
	want := int64(relayAirtime(len(named.RawHex)/2, 2, p) + relayAirtime(len(nameless.RawHex)/2, 2, p))
	if got := rbSumNs(snap.readRelayNs); got != want {
		t.Fatalf("readable repeat airtime %d ns, want %d (both messages)", got, want)
	}
	if len(tr.senders) != 1 || tr.senders["Echo-A"] == nil {
		t.Fatalf("only the named sender has a row: %d senders", len(tr.senders))
	}
}

// The store's hook passes the transmission's distinct repeaters
// (distinctRelayCount) after indexing the observation; nothing for other
// payload types or while the feature is off.
func TestBotsHookCarriesTheRepeaterCount1804(t *testing.T) {
	tx := asTx("hook-1", rbCh, 60, rbDecoded(rbChName, "Echo-A", "pong"))
	tx.ID = 7
	store := newRelayAirtimeShareTestStore([]*StoreTx{tx})
	if store.asRelays(tx).n != 0 {
		t.Fatal("the feature is off: no count")
	}
	store.autoSenders = asBenchOn(16)
	store.addToResolvedPubkeyIndex(7, []string{"r1", "r2"})
	o := &StoreObs{ID: 1, Timestamp: asT0.Format(time.RFC3339)}
	tx.Observations = append(tx.Observations, o)
	store.autoSenders.observe(tx, o, store.asRelays(tx))
	q := store.autoSenders.swap(nil)
	if len(q) != 1 || q[0].relays != 2 {
		t.Fatalf("queued %+v, want one record with 2 repeaters", q)
	}
	adv := asTx("hook-2", rbCh, 60, "")
	pt := PayloadADVERT
	adv.PayloadType, adv.ID = &pt, 8
	store.addToResolvedPubkeyIndex(8, []string{"r1"})
	if store.asRelays(adv).n != 0 {
		t.Fatal("another payload type: no count")
	}
	for _, r := range store.asRebuildRecords() {
		if r.relays != 2 || r.fx.relays != 2 {
			t.Fatalf("rebuild record %+v", r)
		}
	}
}

// rbAirHarness: two senders answering 12 commands from 6 askers, every
// message forwarded by 3 repeaters; "\U0001F6ABHidden" is hidden by its name
// prefix (asVisibilityConfig).
func rbAirHarness(t *testing.T) *asHarness {
	h := newASHarness(t, nil)
	h.relayN = func(string) uint16 { return 3 }
	h.talk(asAt(3*time.Hour), rbRounds(asAt(0), 12, 10*time.Minute, rbCh, rbChName, "/ping", rbAskers("Asker", 6),
		map[string]time.Duration{"Echo-A": 10 * time.Second, "\U0001F6ABHidden": 20 * time.Second}))
	return h
}

var rbGenerated = regexp.MustCompile(`"generatedAt":"[^"]*"`)

// A hidden sender is never in a total in a way that shows one is withheld:
// the answer with a hidden listed sender is the same, byte for byte, as the
// answer in which that sender was never listed. Its messages still count
// among all readable messages, as every other sender's do.
func TestBotsHiddenSenderLeavesNoTrace1804(t *testing.T) {
	h := rbAirHarness(t)
	s := h.snap()
	if got := rbListed(t, s); !reflect.DeepEqual(got, []string{"Echo-A", "\U0001F6ABHidden"}) {
		t.Fatalf("listed %v", got)
	}
	never := *s
	rs := *s.replies
	rs.rows, rs.lastSeen = nil, nil
	for i, r := range s.replies.rows {
		if r.Name != "\U0001F6ABHidden" {
			rs.rows, rs.lastSeen = append(rs.rows, r), append(rs.lastSeen, s.replies.lastSeen[i])
		}
	}
	never.replies = &rs
	_, nodes := asVisibilityFixture()
	_, r1 := asServer(t, asVisibilityConfig(), s, nodes)
	_, r2 := asServer(t, asVisibilityConfig(), &never, nodes)
	c1, hidden, _ := asGet(t, r1, "/api/analytics/automatic-senders")
	c2, unlisted, resp := asGet(t, r2, "/api/analytics/automatic-senders")
	if c1 != 200 || c2 != 200 {
		t.Fatalf("%d %d", c1, c2)
	}
	if a, b := rbGenerated.ReplaceAllString(hidden, ""), rbGenerated.ReplaceAllString(unlisted, ""); a != b {
		t.Fatalf("hiding a listed sender differs from never listing it:\nhidden   %s\nunlisted %s", a, b)
	}
	if resp.Totals.ListedRelayAirtimeMs == 0 || resp.Totals.ReadableRelayAirtimeMs <= resp.Totals.ListedRelayAirtimeMs {
		t.Fatalf("totals %+v", resp.Totals)
	}
}

// The share over time: per UTC day of the window, the messages and the
// repeat airtime of the rows shown and of all readable messages. The
// listed parts add up to the totals of the rows shown, and the rows'
// airtime is their messages' relayAirtime.
func TestBotsShareOverTimePerDay1804(t *testing.T) {
	h := rbAirHarness(t)
	_, nodes := asVisibilityFixture()
	_, r := asServer(t, asVisibilityConfig(), h.snap(), nodes)
	_, body, resp := asGet(t, r, "/api/analytics/automatic-senders")
	tot := resp.Totals
	if len(tot.PerDay) != h.cfg.WindowDays || len(resp.Senders) != 1 {
		t.Fatalf("%d days, %d rows: %s", len(tot.PerDay), len(resp.Senders), body)
	}
	p := h.cfg.Replies.preset
	var want time.Duration
	for _, tx := range h.txs {
		if strings.Contains(tx.DecodedJSON, `"sender":"Echo-A"`) {
			want += relayAirtime(len(tx.RawHex)/2, 3, p)
		}
	}
	if row := resp.Senders[0]; row.Name != "Echo-A" || row.RelayAirtimeMs != want.Milliseconds() || tot.ListedRelayAirtimeMs != row.RelayAirtimeMs {
		t.Fatalf("row %+v, totals %+v, want %d ms", row, tot, want.Milliseconds())
	}
	var listed, all, listedAir, allAir int64
	for _, d := range tot.PerDay {
		if d.Listed > d.All || d.ListedRelayAirtimeMs > d.AllRelayAirtimeMs {
			t.Fatalf("day %+v: a part above its whole", d)
		}
		listed += int64(d.Listed)
		all += int64(d.All)
		listedAir += d.ListedRelayAirtimeMs
		allAir += d.AllRelayAirtimeMs
	}
	// per day each ms value is cut down on its own: at most 1 ms a day off
	days := int64(len(tot.PerDay))
	if listed != int64(tot.ListedMessages) || all != int64(tot.ReadableMessages) ||
		listedAir > tot.ListedRelayAirtimeMs || tot.ListedRelayAirtimeMs-listedAir >= days ||
		allAir > tot.ReadableRelayAirtimeMs || tot.ReadableRelayAirtimeMs-allAir >= days || listedAir == 0 {
		t.Fatalf("per day %d/%d messages, %d/%d ms; totals %+v", listed, all, listedAir, allAir, tot)
	}
}

// An older page reads the fields it knows, unchanged, from the new server.
func TestBotsAnswerKeepsTheFieldsOlderPagesRead1804(t *testing.T) {
	h := rbAirHarness(t)
	_, r := asServer(t, &Config{Port: 3000}, h.snap(), nil)
	_, body, _ := asGet(t, r, "/api/analytics/automatic-senders")
	var doc struct {
		Totals struct {
			PerDay []map[string]json.RawMessage `json:"perDay"`
		} `json:"totals"`
		Senders []map[string]json.RawMessage `json:"senders"`
	}
	if err := json.Unmarshal([]byte(body), &doc); err != nil {
		t.Fatal(err)
	}
	for _, k := range []string{`"readableMessages":`, `"unreadableMessages":`, `"listedMessages":`, `"readableAirtimeMs":`, `"listedAirtimeMs":`, `"perHour":`,
		`"readableRelayAirtimeMs":`, `"listedRelayAirtimeMs":`} {
		if !strings.Contains(body, k) {
			t.Errorf("missing %s", k)
		}
	}
	for _, d := range doc.Totals.PerDay {
		for _, k := range []string{"date", "listed", "all", "listedRelayAirtimeMs", "allRelayAirtimeMs"} {
			if _, ok := d[k]; !ok {
				t.Errorf("perDay without %s: %v", k, d)
			}
		}
	}
	for _, s := range doc.Senders {
		for _, k := range []string{"airtimeMs", "relayAirtimeMs", "messages", "perDay"} {
			if _, ok := s[k]; !ok {
				t.Errorf("sender without %s", k)
			}
		}
	}
}

// Bounded: the facts that wait for a late copy's repeater count are the
// messages in the reorder hold, never more; each sender keeps one value a
// day of the window.
func TestBotsRelayAirtimeStateBounded1804(t *testing.T) {
	cfg := defaultAutomaticSendersConfig()
	cfg.Enabled = true
	cfg.Limits.MaxReorderBuffer = 64
	tr := newRBTracker(cfg)
	const names = 50_000
	at := asT0.UnixNano()
	runtime.GC()
	var before, after runtime.MemStats
	runtime.ReadMemStats(&before)
	for i := 0; i < names; i++ {
		ch := i % 600
		tx := asTx(fmt.Sprintf("b%07d", i), byte(ch), 60, rbDecoded(fmt.Sprintf("#c%03d", ch), fmt.Sprintf("Name-%06d", i), "/ping now"))
		fx, _ := asFactsOf(tx)
		fx.first, fx.relays = at+int64(i)*int64(time.Second), 5
		tr.push(fx)
		if i%3 == 0 { // the clock lags: the hold fills up to its cap
			tr.release(fx.first)
		}
		if len(tr.held) > cfg.Limits.MaxReorderBuffer || len(tr.held) > len(tr.hold) {
			t.Fatalf("message %d: %d facts held, hold %d, cap %d", i, len(tr.held), len(tr.hold), cfg.Limits.MaxReorderBuffer)
		}
	}
	tr.release(at + names*int64(time.Second) + int64(time.Hour))
	runtime.GC()
	runtime.ReadMemStats(&after)
	if len(tr.held) != 0 || len(tr.hold) != 0 {
		t.Fatalf("%d facts, %d messages still held", len(tr.held), len(tr.hold))
	}
	for name, s := range tr.senders {
		if len(s.rep) != int(tr.w) || len(s.air) != int(tr.w) {
			t.Fatalf("%s: %d repeat values, %d airtime values for %d days", name, len(s.rep), len(s.air), tr.w)
		}
	}
	if len(tr.readRelay) != int(tr.w) || len(tr.senders) > cfg.Replies.Limits.MaxSenders {
		t.Fatalf("%d day totals, %d senders", len(tr.readRelay), len(tr.senders))
	}
	grown := int64(after.HeapAlloc) - int64(before.HeapAlloc)
	t.Logf("%d names: %d senders kept, heap %+d KiB after GC", names, len(tr.senders), grown/1024)
	if grown > 24<<20 {
		t.Fatalf("heap grew %d MiB", grown>>20)
	}
	runtime.KeepAlive(tr)
}

// The field descriptions say what the repeat airtime counts, in the words
// of the Airtime tab: the sender's own transmission is left out.
func TestBotsRelayAirtimeDocumented1804(t *testing.T) {
	doc := automaticSendersSchemas()
	for _, c := range []struct{ schema, field string }{
		{"AutomaticSenderRow", "relayAirtimeMs"}, {"AutomaticSendersTotals", "readableRelayAirtimeMs"},
		{"AutomaticSendersTotals", "listedRelayAirtimeMs"}, {"AutomaticSendersDayTotal", "allRelayAirtimeMs"},
		{"AutomaticSendersDayTotal", "listedRelayAirtimeMs"},
	} {
		s, ok := doc[c.schema]
		if !ok || s.Properties[c.field] == nil {
			t.Errorf("%s.%s not documented", c.schema, c.field)
			continue
		}
		if c.field == "relayAirtimeMs" {
			d := s.Properties[c.field].Description
			// The prefix rule in the words of relay-airtime-share (PR 1850):
			// the resolver looks among repeaters and room servers only and
			// uses the neighbours in the path, so an ambiguous prefix can count.
			for _, w := range []string{"own transmission is not counted", "too high or too low", "still ahead", "seen or not",
				"a hop prefix that fits several repeaters counts only when the neighbour graph leaves one candidate next to a neighbouring node in the path or to the observer",
				"a hop no repeater can be named for is not counted"} {
				if !strings.Contains(d, w) {
					t.Errorf("%s.%s: description lacks %q: %s", c.schema, c.field, w, d)
				}
			}
			if strings.Contains(d, "several nodes") {
				t.Errorf("%s.%s: the prefix index holds repeaters only, not every node: %s", c.schema, c.field, d)
			}
		}
	}
}
