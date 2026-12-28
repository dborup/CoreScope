package main

import (
	"fmt"
	"sort"
	"strings"
	"testing"
	"time"

	"github.com/meshcore-analyzer/anomaly"
)

// #1794: a steady sender is found where many repeaters hear it. A message
// decrypted here is keyed by its sender name on its channel, so the first
// repeater, which changes from message to message where repeaters are
// dense, no longer splits its pulses. All names, bytes and times are made
// up; the hop table has the shape of the issue's test (8 messages, 4 to 8
// first repeaters each, the earliest one changing).

var asDenseEarliest = []string{"E6D5", "33E3", "4932", "4911", "33E3", "E547", "7E7B", "4932"}

// asDenseOthers are the other first repeaters heard for message i: every
// message is also relayed first-hand by E547 and by a few of the rest.
func asDenseOthers(i int) []string {
	all := []string{"E547", "FB71", "D458", "4911", "33E3", "E6D5"}
	var out []string
	for j, hop := range all {
		if hop != asDenseEarliest[i%len(asDenseEarliest)] && (j == 0 || (i+j)%2 == 0) {
			out = append(out, hop)
		}
	}
	return out
}

// densePulse sends one message heard by many observers: one directly, one
// via the earliest first repeater, then several via the others, all within
// a few seconds.
func (h *asHarness) densePulse(hash string, ch byte, t time.Time, decoded, earliest string, others []string) {
	h.t.Helper()
	tx := asTx(hash, ch, 99, decoded)
	recs := []asRecord{
		h.hear(tx, t.Add(1500*time.Millisecond), ""),
		h.hear(tx, t.Add(time.Second), `["`+earliest+`","0102"]`),
	}
	for k, hop := range others {
		for n := 0; n < 3; n++ {
			recs = append(recs, h.hear(tx, t.Add(time.Duration(2+k)*time.Second+time.Duration(n)*100*time.Millisecond), `["`+hop+`","0304"]`))
		}
	}
	h.w.feedAll(recs)
}

// asDenseMsg is one message of a dense schedule.
type asDenseMsg struct {
	hash    string
	ch      byte
	at      time.Time
	decoded string
	i       int // index into the issue's hop table
}

// denseBot is a sender's messages from - from+n-1, every period from start,
// with the issue's changing first repeater.
func denseBot(prefix string, ch byte, start time.Time, from, n int, period time.Duration, decoded string) []asDenseMsg {
	var out []asDenseMsg
	for i := from; i < from+n; i++ {
		out = append(out, asDenseMsg{fmt.Sprintf("%s%04d", prefix, i), ch, start.Add(time.Duration(i) * period), decoded, i})
	}
	return out
}

// runDense sends several senders' messages in time order, advancing 10 s
// after each (the worker's tick).
func (h *asHarness) runDense(bots ...[]asDenseMsg) {
	var all []asDenseMsg
	for _, b := range bots {
		all = append(all, b...)
	}
	sort.SliceStable(all, func(i, j int) bool { return all[i].at.Before(all[j].at) })
	for _, m := range all {
		h.densePulse(m.hash, m.ch, m.at, m.decoded, asDenseEarliest[m.i%len(asDenseEarliest)], asDenseOthers(m.i))
		h.advance(m.at.Add(10 * time.Second))
	}
}

// The issue's test: 8 messages 300 s apart, decrypted, the earliest first
// repeater changing. One row, about 300 s, listed after the 8th message has
// settled, and no second row for the same messages.
func TestAutomaticSendersDenseRepeatersOneRow1794(t *testing.T) {
	h := newASHarness(t, nil)
	start := asAt(time.Hour)
	dec := asChanDecoded("#bottest", "Test-Bot")
	h.runDense(denseBot("a", 0x5a, start, 0, 7, 300*time.Second, dec))
	h.advance(start.Add(7*300*time.Second - time.Second))
	if n := len(h.snap().entries); n != 0 {
		t.Fatalf("listed before the 8th message: %d entries", n)
	}
	h.runDense(denseBot("a", 0x5a, start, 7, 1, 300*time.Second, dec))
	h.advance(start.Add(7*300*time.Second + 2*time.Minute))
	e := asOnly(t, h.snap())
	if !e.Running || e.Messages != 8 || e.Period < 299*time.Second || e.Period > 301*time.Second {
		t.Fatalf("want one running row of 8 messages about 300 s apart: %+v", e)
	}
	if len(e.Senders) != 1 || e.Senders[0].Name != "Test-Bot" || e.ChanName != "#bottest" {
		t.Fatalf("senders %+v channel %q", e.Senders, e.ChanName)
	}
	// the first repeater shown is the earliest relay of the counted message
	if e.Direct || e.hopHex() != "4932" || e.Route != anomaly.RouteClassFlood {
		t.Fatalf("first hop %q direct %v route %s", e.hopHex(), e.Direct, e.Route)
	}
	if !strings.Contains(e.Key, "|org=") {
		t.Fatalf("a decrypted sender's row should be keyed on its sender: %s", e.Key)
	}
}

// Before #1794 (and still for a channel not decrypted here) the same
// messages, keyed by their earliest first repeater, land in six streams.
func TestAutomaticSendersDenseRepeatersNotDecryptedUnchanged1794(t *testing.T) {
	h := newASHarness(t, nil)
	h.runDense(denseBot("a", 0x5a, asAt(time.Hour), 0, 8, 300*time.Second, ""))
	h.advance(asAt(3 * time.Hour))
	if n := len(h.snap().entries); n != 0 {
		t.Fatalf("not decrypted: the first repeater still keys the stream, want no row, got %d", n)
	}
}

// Two senders in one channel in the same town, with different messages,
// stay two rows.
func TestAutomaticSendersTwoSendersOneChannelTwoRows1794(t *testing.T) {
	h := newASHarness(t, nil)
	start := asAt(time.Hour)
	a, b := asChanDecoded("#bottest", "Bot-A"), asChanDecoded("#bottest", "Bot-B")
	for i := 0; i < 12; i++ {
		ta := start.Add(time.Duration(i) * 300 * time.Second)
		h.densePulse(fmt.Sprintf("a%04d", i), 0x5a, ta, a, asDenseEarliest[i%8], asDenseOthers(i))
		h.advance(ta.Add(10 * time.Second))
		tb := ta.Add(100 * time.Second)
		h.densePulse(fmt.Sprintf("b%04d", i), 0x5a, tb, b, asDenseEarliest[(i+3)%8], asDenseOthers(i+1))
		h.advance(tb.Add(10 * time.Second))
	}
	h.advance(start.Add(12*300*time.Second + time.Minute))
	s := h.snap()
	if len(s.entries) != 2 {
		t.Fatalf("want two rows, got %d: %+v", len(s.entries), s.entries)
	}
	names := map[string]bool{}
	for _, e := range s.entries {
		if len(e.Senders) != 1 {
			t.Fatalf("a row holds %d senders: %+v", len(e.Senders), e.Senders)
		}
		names[e.Senders[0].Name] = true
	}
	if !names["Bot-A"] || !names["Bot-B"] {
		t.Fatalf("rows %v", names)
	}
}

// The same name in two channels is two senders as far as a row goes.
func TestAutomaticSendersSameNameTwoChannelsTwoRows1794(t *testing.T) {
	h := newASHarness(t, nil)
	start := asAt(time.Hour)
	h.run(start.Add(3*time.Hour),
		botPulses("a", 0x5a, start, 10, 10*time.Minute, "68CE", asChanDecoded("#one", "Bot")),
		botPulses("b", 0x5b, start.Add(time.Minute), 10, 10*time.Minute, "68CE", asChanDecoded("#two", "Bot")))
	if n := len(h.snap().entries); n != 2 {
		t.Fatalf("want two rows, got %d", n)
	}
}

// One bot, one row: when its best repeater changes, across a break in the
// rhythm, and the row's id (the as= link) stays the same while it lives.
// The first repeater shown follows the repeater that relayed most of its
// counted messages first, and changes only when another one has more.
func TestAutomaticSendersSenderRowKeepsIDAcrossRepeaterChangeAndBreak1794(t *testing.T) {
	h := newASHarness(t, nil)
	start := asAt(time.Hour)
	dec := asChanDecoded("#bottest", "Test-Bot")
	h.bot("a", 0x5a, start, 10, 10*time.Minute, "1111", dec)
	first := asOnly(t, h.snap())
	if first.hopHex() != "1111" {
		t.Fatalf("first hop %q", first.hopHex())
	}
	// the best repeater changes: same row
	// (3 messages since the detection came via 1111; 3 via 2222 tie and
	// keep 1111 shown)
	h.bot("b", 0x5a, start.Add(100*time.Minute), 3, 10*time.Minute, "2222", dec)
	h.advance(start.Add(125 * time.Minute))
	e := asOnly(t, h.snap())
	if e.ID != first.ID || e.Messages != 13 || e.hopHex() != "1111" {
		t.Fatalf("after 3 messages via another repeater: %+v", e)
	}
	// a 2 h break (it stops), then the same sender via the new repeater
	restart := start.Add(120*time.Minute + 2*time.Hour)
	h.bot("c", 0x5a, restart, 10, 10*time.Minute, "2222", dec)
	h.advance(restart.Add(100 * time.Minute))
	e = asOnly(t, h.snap())
	if e.ID != first.ID || e.Breaks != 1 || !e.Running {
		t.Fatalf("after a break: %+v (first id %s)", e, first.ID)
	}
	if e.hopHex() != "2222" {
		t.Fatalf("the repeater with the most counted messages should be shown: %q", e.hopHex())
	}
}

// The rebuild from the store gives the same rows as live feeding,
// first repeater included.
func TestAutomaticSendersSenderRowsRebuildSame1794(t *testing.T) {
	h := newASHarness(t, nil)
	start := asAt(time.Hour)
	var plain []asDenseMsg
	for i := 0; i < 10; i++ {
		// a third sender, not decrypted, always behind 4932 (index 2)
		plain = append(plain, asDenseMsg{fmt.Sprintf("c%04d", i), 0x7f, start.Add(2*time.Minute + time.Duration(i)*10*time.Minute), "", 2})
	}
	h.runDense(denseBot("a", 0x5a, start, 0, 20, 300*time.Second, asChanDecoded("#bottest", "Test-Bot")),
		denseBot("b", 0x5b, start.Add(time.Minute), 0, 12, 600*time.Second, asChanDecoded("#other", "Other-Bot")), plain)
	h.advance(start.Add(3 * time.Hour))
	live := h.snap()
	if len(live.entries) != 3 {
		t.Fatalf("live: %d entries, want 3", len(live.entries))
	}
	h.rebuild()
	h.advance(start.Add(3 * time.Hour))
	re := h.snap()
	asSameEntries(t, "rebuild", live, re)
	for i := range live.entries {
		a, b := live.entries[i], re.entries[i]
		if a.hopHex() != b.hopHex() || a.Direct != b.Direct || a.Route != b.Route || a.Key != b.Key {
			t.Fatalf("entry %d: first hop differs after a rebuild:\n%+v\n%+v", i, a, b)
		}
	}
}

// Runs of one sender key that did not merge (mergeGapHours 0) share one
// groupId, the id of the oldest run, so the tab keeps them on one row even
// when their first repeaters differ.
func TestAutomaticSendersSenderRunsShareGroupID1794(t *testing.T) {
	h := newASHarness(t, func(c *AutomaticSendersConfig) { c.MergeGapHours = 0 })
	start := asAt(time.Hour)
	dec := asChanDecoded("#bottest", "Test-Bot")
	h.bot("a", 0x5a, start, 10, 10*time.Minute, "1111", dec)
	restart := start.Add(90*time.Minute + 2*time.Hour)
	h.bot("b", 0x5a, restart, 10, 10*time.Minute, "2222", dec)
	h.advance(restart.Add(100 * time.Minute))
	s := h.snap()
	if len(s.entries) != 2 || s.entries[0].Key != s.entries[1].Key {
		t.Fatalf("want two runs of one key: %+v", s.entries)
	}
	oldest := s.entries[1] // stopped, older
	for _, e := range s.entries {
		if e.Group != oldest.ID {
			t.Fatalf("run %s has group %q, want the oldest run's id %s", e.ID, e.Group, oldest.ID)
		}
	}
	if s.entries[0].hopHex() == s.entries[1].hopHex() {
		t.Fatal("the runs should show their own first repeaters")
	}
}

// Two senders whose messages mostly come first through the same repeater
// show the same firstHop, channel and route, but are two groups.
func TestAutomaticSendersTwoSendersSameRepeaterTwoGroups1794(t *testing.T) {
	h := newASHarness(t, nil)
	start := asAt(time.Hour)
	h.run(start.Add(3*time.Hour),
		botPulses("a", 0x5a, start, 10, 10*time.Minute, "68CE", asChanDecoded("#bottest", "Bot-A")),
		botPulses("b", 0x5a, start.Add(3*time.Minute), 10, 10*time.Minute, "68CE", asChanDecoded("#bottest", "Bot-B")))
	s := h.snap()
	if len(s.entries) != 2 {
		t.Fatalf("want two rows, got %d", len(s.entries))
	}
	a, b := s.entries[0], s.entries[1]
	if a.hopHex() != b.hopHex() || a.Route != b.Route || a.Channel != b.Channel {
		t.Fatalf("setup: the two should look alike: %+v %+v", a, b)
	}
	if a.Group == "" || a.Group == b.Group || a.Group != a.ID || b.Group != b.ID {
		t.Fatalf("two senders must be two groups: %q %q", a.Group, b.Group)
	}
}

// The API answer carries groupId.
func TestAutomaticSendersAPIGroupID1794(t *testing.T) {
	h := newASHarness(t, nil)
	h.bot("a", 0x5a, asAt(time.Hour), 10, 10*time.Minute, "68CE", asChanDecoded("#bottest", "Test-Bot"))
	e := asOnly(t, h.snap())
	out := asEntryOut(e)
	if out.GroupID != e.ID {
		t.Fatalf("groupId %q, want %q", out.GroupID, e.ID)
	}
}

// A sender heard only directly is shown as heard directly.
func TestAutomaticSendersSenderRowHeardDirectly1794(t *testing.T) {
	h := newASHarness(t, nil)
	h.bot("a", 0x5a, asAt(time.Hour), 10, 10*time.Minute, "", asChanDecoded("#bottest", "Test-Bot"))
	e := asOnly(t, h.snap())
	if !e.Direct || e.hopHex() != "" {
		t.Fatalf("direct sender: %+v", e)
	}
}

// A decrypted message without a sender name keeps the route key.
func TestAutomaticSendersDecryptedWithoutSenderKeepsRouteKey1794(t *testing.T) {
	h := newASHarness(t, nil)
	h.bot("a", 0x5a, asAt(time.Hour), 10, 10*time.Minute, "68CE", asChanDecoded("#bottest", ""))
	e := asOnly(t, h.snap())
	if strings.Contains(e.Key, "|org=") || e.hopHex() != "68CE" {
		t.Fatalf("no sender name: %+v", e)
	}
}

// The per-row first-repeater count is bounded.
func TestAutomaticSendersSenderRowHopCountBounded1794(t *testing.T) {
	h := newASHarness(t, nil)
	start := asAt(time.Hour)
	dec := asChanDecoded("#bottest", "Test-Bot")
	for i := 0; i < 60; i++ {
		ts := start.Add(time.Duration(i) * 10 * time.Minute)
		h.pulse(fmt.Sprintf("a%04d", i), 0x5a, ts, fmt.Sprintf("%04X", 0x1000+i), dec)
		h.advance(ts.Add(10 * time.Second))
	}
	for _, e := range h.w.entries {
		if len(e.hops) > asMaxHopsCounted {
			t.Fatalf("%d first repeaters counted, cap %d", len(e.hops), asMaxHopsCounted)
		}
	}
}
