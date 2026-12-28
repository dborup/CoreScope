package main

import (
	"encoding/json"
	"fmt"
	"math/rand"
	"reflect"
	"sort"
	"strings"
	"testing"
	"time"

	"github.com/meshcore-analyzer/lora"
)

// #1804 M1: senders that answer commands. All names, texts and times are
// made up; no real message data is used.

func rbDecoded(channel, sender, body string) string {
	b, _ := json.Marshal(map[string]string{"type": "CHAN", "channel": channel, "sender": sender, "text": sender + ": " + body})
	return string(b)
}

// rbSay is one channel message: sender "" makes it unreadable (not
// decrypted here).
type rbSay struct {
	at       time.Time
	ch       byte
	chanName string
	sender   string
	body     string
}

// say feeds one message heard by two observers, at its time and 1 s later.
func (h *asHarness) say(m rbSay) {
	h.t.Helper()
	dec := ""
	if m.sender != "" {
		dec = rbDecoded(m.chanName, m.sender, m.body)
	}
	tx := asTx(fmt.Sprintf("rb%06d", len(h.txs)), m.ch, 40+len(m.body), dec)
	h.w.feedAll([]asRecord{h.hear(tx, m.at, ""), h.hear(tx, m.at.Add(time.Second), "")})
}

// talk feeds messages in time order, moving the clock like the worker's
// tick, and finally to until.
func (h *asHarness) talk(until time.Time, msgs ...[]rbSay) {
	h.t.Helper()
	var all []rbSay
	for _, m := range msgs {
		all = append(all, m...)
	}
	sort.SliceStable(all, func(i, j int) bool { return all[i].at.Before(all[j].at) })
	for _, m := range all {
		h.say(m)
		h.advance(m.at.Add(time.Second))
	}
	h.advance(until)
}

// rbRounds: askers take turns sending cmd every gap; each responder answers
// every command after its delay.
func rbRounds(start time.Time, n int, gap time.Duration, ch byte, chanName, cmd string, askers []string, resp map[string]time.Duration) []rbSay {
	var out []rbSay
	for i := 0; i < n; i++ {
		at := start.Add(time.Duration(i) * gap)
		out = append(out, rbSay{at, ch, chanName, askers[i%len(askers)], cmd})
		for name, d := range resp {
			out = append(out, rbSay{at.Add(d), ch, chanName, name, fmt.Sprintf("@[%s] pong %d", askers[i%len(askers)], i)})
		}
	}
	return out
}

func rbAskers(prefix string, n int) []string {
	var out []string
	for i := 0; i < n; i++ {
		out = append(out, fmt.Sprintf("%s-%02d", prefix, i))
	}
	return out
}

func rbRows(t *testing.T, s *asSnapshot) map[string]AutomaticSenderRow {
	t.Helper()
	if s.replies == nil {
		t.Fatal("no reply snapshot")
	}
	m := map[string]AutomaticSenderRow{}
	for _, r := range s.replies.rows {
		m[r.Name] = r
	}
	return m
}

func rbListed(t *testing.T, s *asSnapshot) []string {
	t.Helper()
	var out []string
	for _, r := range s.replies.rows {
		if r.Answers != nil {
			out = append(out, r.Name)
		}
	}
	sort.Strings(out)
	return out
}

const rbCh, rbChName = 0x11, "#ping"

func TestReplyBotsFirstWord1804(t *testing.T) {
	for _, c := range []struct {
		text, sender, word string
		words              uint8
	}{
		{"Alice: /ping", "Alice", "/ping", 1},
		{"Alice: @[Echo B] test 1 2", "Alice", "test", 3},
		{"Alice:   hello there my old friend again", "Alice", "hello", 5},
		{"no sender prefix here", "Alice", "no", 4},
		{"Alice: " + strings.Repeat("æ", 9), "Alice", strings.Repeat("æ", 8), 1}, // 18 bytes, cut at a rune
		{"Alice: ", "Alice", "", 0},
		{"Alice: @[unclosed test", "Alice", "@[unclosed", 2},
	} {
		w, n := asFirstWord(c.text, c.sender)
		if w != c.word || n != c.words {
			t.Errorf("asFirstWord(%q) = %q, %d; want %q, %d", c.text, w, n, c.word, c.words)
		}
	}
}

func TestReplyBotsCommandDetection1804(t *testing.T) {
	cfg := defaultAutomaticSendersConfig()
	tr := newRBTracker(cfg)
	cmd := func(word string, words uint8) bool {
		var low [rbWordMax]byte
		n := rbLower(&low, word)
		return tr.isCommand(low[:n], words)
	}
	for _, c := range []struct {
		word  string
		words uint8
		want  bool
	}{
		{"/ping", 1, true}, {"!wx", 3, true}, {"/", 1, false}, {"!", 1, false},
		{"ping", 1, true}, {"PING", 2, true}, {"Test", 4, true}, {"test", 5, false},
		{"HJÆLP", 1, true}, {"hello", 1, false}, {"pingpong", 1, false},
	} {
		if got := cmd(c.word, c.words); got != c.want {
			t.Errorf("isCommand(%q, %d words) = %v, want %v", c.word, c.words, got, c.want)
		}
	}
	ch := &rbChan{ring: make([]rbCmd, 0, 4)}
	var low [rbWordMax]byte
	n := rbLower(&low, "HARBOURbot,")
	ch.push(rbCmd{t: 100, asker: rbHash("Asker"), low: low, n: uint8(n)}, int64(time.Minute))
	if ch.match(110, rbHash("HARBOUR BOT"), rbNorm("HARBOUR BOT"), int64(time.Minute), true) == nil {
		t.Fatal("a first word that starts the answering sender's name must address it")
	}
	if ch.match(110, rbHash("Other"), rbNorm("Other"), int64(time.Minute), true) != nil {
		t.Fatal("it addresses no other sender")
	}
	if ch.match(110, rbHash("HARBOUR BOT"), rbNorm("HARBOUR BOT"), int64(time.Minute), false) != nil {
		t.Fatal("addressedByName off")
	}
}

// A sender that answers commands from enough senders is listed, with what
// was measured.
func TestReplyBotsListsSenderThatAnswersCommands1804(t *testing.T) {
	h := newASHarness(t, nil)
	h.talk(asAt(3*time.Hour), rbRounds(asAt(0), 12, 10*time.Minute, rbCh, rbChName, "/ping", rbAskers("Asker", 6),
		map[string]time.Duration{"Echo-A": 10 * time.Second}))
	s := h.snap()
	if got := rbListed(t, s); !reflect.DeepEqual(got, []string{"Echo-A"}) {
		t.Fatalf("listed %v", got)
	}
	r := rbRows(t, s)["Echo-A"]
	a := r.Answers
	if r.Messages != 12 || a.Askers != 6 || a.AskersCapped || a.CommandShare != 1 || a.MedianSec < 10 || a.MedianSec > 15 {
		t.Fatalf("row %+v answers %+v", r, a)
	}
	if len(a.Histogram) != 12 || a.Histogram[2] != 12 {
		t.Fatalf("histogram %v (5 s buckets, 10 s delay in the third)", a.Histogram)
	}
	if len(a.Starts) != 1 || a.Starts[0] != (AutomaticSenderStart{"/ping", 12}) {
		t.Fatalf("starts %+v", a.Starts)
	}
	if len(r.Channels) != 1 || r.Channels[0].Name != rbChName || r.Channels[0].Hash != "11" || r.Channels[0].Messages != 12 ||
		r.Channels[0].ShareOfChannel != 0.5 {
		t.Fatalf("channels %+v", r.Channels)
	}
	if len(r.PerDay) != 7 || r.PerDay[6].Date != "2030-06-01" || r.PerDay[6].Listed != 12 || r.PerDay[6].All != 24 {
		t.Fatalf("perDay %+v", r.PerDay)
	}
	if r.PerHour[0]+r.PerHour[1] != 12 || len(r.SamplePackets) != 12 || r.LastSeen == "" {
		t.Fatalf("perHour %v samples %d lastSeen %q", r.PerHour, len(r.SamplePackets), r.LastSeen)
	}
}

// rbCounts is what the tracker counted for one sender over the window:
// messages and answers (0, 0 for a sender it does not hold).
func rbCounts(h *asHarness, name string) (msgs, answers int) {
	tr := h.w.replies
	if s := tr.senders[name]; s != nil {
		return s.window(tr, tr.day)
	}
	return 0, 0
}

// A command is never an answer: people sending /ping right after other
// people's /ping are not listed and have no answers counted. Every pinger
// follows each of the four others (steps 1 to 4 through the five, three
// times), so the asker limit alone would not keep them out.
func TestReplyBotsCommandIsNotAnAnswer1804(t *testing.T) {
	h := newASHarness(t, nil)
	askers := rbAskers("Pinger", 5)
	var msgs []rbSay
	follows := map[string]map[string]bool{}
	prev := ""
	for i := 0; i < 60; i++ {
		step, j := 1+(i/5)%4, i%5
		p := askers[j*step%5]
		if prev != "" && prev != p {
			if follows[p] == nil {
				follows[p] = map[string]bool{}
			}
			follows[p][prev] = true
		}
		prev = p
		msgs = append(msgs, rbSay{asAt(time.Duration(i) * 20 * time.Second), rbCh, rbChName, p, "/ping"})
	}
	for _, p := range askers {
		if len(follows[p]) != 4 {
			t.Fatalf("fixture: %s follows %d others, want 4", p, len(follows[p]))
		}
	}
	h.talk(asAt(2*time.Hour), msgs)
	if got := rbListed(t, h.snap()); len(got) != 0 {
		t.Fatalf("commands counted as answers: %v", got)
	}
	for _, p := range askers {
		if m, a := rbCounts(h, p); m != 12 || a != 0 {
			t.Fatalf("%s: %d messages, %d answers; want 12, 0", p, m, a)
		}
	}
}

// Two senders answer one command: each is timed from the command, not
// from the other's answer.
func TestReplyBotsTwoAnswerOneCommand1804(t *testing.T) {
	h := newASHarness(t, nil)
	h.talk(asAt(3*time.Hour), rbRounds(asAt(0), 12, 10*time.Minute, rbCh, rbChName, "test", rbAskers("Asker", 6),
		map[string]time.Duration{"Echo-A": 5 * time.Second, "Echo-B": 22 * time.Second}))
	rows := rbRows(t, h.snap())
	a, b := rows["Echo-A"].Answers, rows["Echo-B"].Answers
	if a == nil || b == nil {
		t.Fatalf("both must be listed: %+v", rows)
	}
	if a.Histogram[1] != 12 || b.Histogram[4] != 12 || b.MedianSec < 20 || b.MedianSec > 25 {
		t.Fatalf("Echo-B must be timed from the command (22 s), not from Echo-A (17 s): A %v, B %v median %v", a.Histogram, b.Histogram, b.MedianSec)
	}
}

// An answer is matched to the newest command within maxDelay, never to the
// previous message; an answer later than maxDelay is not one.
func TestReplyBotsAnswerMatchedToCommandNotPrevious1804(t *testing.T) {
	h := newASHarness(t, nil)
	askers := rbAskers("Asker", 6)
	var msgs []rbSay
	for i := 0; i < 12; i++ {
		at := asAt(time.Duration(i) * 10 * time.Minute)
		msgs = append(msgs, rbSay{at, rbCh, rbChName, askers[i%6], "/wx"},
			rbSay{at.Add(10 * time.Second), rbCh, rbChName, "Chatter", "nice weather today"},
			rbSay{at.Add(16 * time.Second), rbCh, rbChName, "Echo-W", "12 C, wind 4 m/s"})
	}
	// late answers: 70 s after a command, nothing else before them
	for i := 0; i < 12; i++ {
		at := asAt(3*time.Hour + time.Duration(i)*10*time.Minute)
		msgs = append(msgs, rbSay{at, rbCh, rbChName, askers[i%6], "/wx"}, rbSay{at.Add(70 * time.Second), rbCh, rbChName, "Echo-Slow", "12 C"})
	}
	h.talk(asAt(6*time.Hour), msgs)
	rows := rbRows(t, h.snap())
	w := rows["Echo-W"].Answers
	if w == nil || w.Histogram[3] != 12 {
		t.Fatalf("Echo-W answers 16 s after the command (bucket 15-20 s), not 6 s after the chat: %+v", w)
	}
	// both post every 10 min, so they have rows as steady senders
	if a := rows["Echo-Slow"].Answers; a != nil {
		t.Fatalf("answers after maxDelay are not answers: %+v", a)
	}
}

// rbLimitCase: one sender, Echo-X, sends msgs messages on one channel, 10
// minutes apart. The first answers of them come delay after a /ping from
// Asker-(i mod askers); the rest stand alone.
func rbLimitCase(msgs, answers, askers int, delay time.Duration) []rbSay {
	ask := rbAskers("Asker", askers)
	var out []rbSay
	for i := 0; i < msgs; i++ {
		at := asAt(time.Duration(i) * 10 * time.Minute)
		if i < answers {
			out = append(out, rbSay{at, rbCh, rbChName, ask[i%askers], "/ping"}, rbSay{at.Add(delay), rbCh, rbChName, "Echo-X", "pong"})
			continue
		}
		out = append(out, rbSay{at, rbCh, rbChName, "Echo-X", "all quiet here"})
	}
	return out
}

// Both sides of every limit of the rule (defaults: 10 messages, share 0.5,
// 4 askers, 60 s): exactly at a limit is listed, one step under is not.
func TestReplyBotsRuleLimitsBothSides1804(t *testing.T) {
	for _, c := range []struct {
		name                  string
		msgs, answers, askers int
		delay                 time.Duration
		wantMsgs, wantAnswers int
		listed                bool
	}{
		{"all limits exactly", 10, 5, 4, 10 * time.Second, 10, 5, true},
		{"9 messages", 9, 5, 4, 10 * time.Second, 9, 5, false},
		{"share 0.45", 20, 9, 4, 10 * time.Second, 20, 9, false},
		{"share 0.4", 10, 4, 4, 10 * time.Second, 10, 4, false},
		{"3 askers", 10, 5, 3, 10 * time.Second, 10, 5, false},
		{"delay 60 s", 10, 5, 4, 60 * time.Second, 10, 5, true},
		{"delay 61 s", 10, 5, 4, 61 * time.Second, 10, 0, false},
	} {
		t.Run(c.name, func(t *testing.T) {
			h := newASHarness(t, nil)
			h.talk(asAt(4*time.Hour), rbLimitCase(c.msgs, c.answers, c.askers, c.delay))
			if m, a := rbCounts(h, "Echo-X"); m != c.wantMsgs || a != c.wantAnswers {
				t.Fatalf("%d messages, %d answers; want %d, %d", m, a, c.wantMsgs, c.wantAnswers)
			}
			got := rbRows(t, h.snap())["Echo-X"].Answers
			if c.listed != (got != nil) {
				t.Fatalf("listed %v, want %v: %+v", got != nil, c.listed, got)
			}
			if c.listed && got.Askers != c.askers {
				t.Fatalf("askers %d, want %d", got.Askers, c.askers)
			}
		})
	}
}

// Two commands within maxDelay before an answer: it is timed from the
// newer one (10 s, after /ping), not the older one (40 s, after /wx).
func TestReplyBotsNewestCommandWins1804(t *testing.T) {
	h := newASHarness(t, nil)
	askers := rbAskers("Asker", 6)
	var msgs []rbSay
	for i := 0; i < 12; i++ {
		at := asAt(time.Duration(i) * 10 * time.Minute)
		msgs = append(msgs, rbSay{at, rbCh, rbChName, askers[i%6], "/wx"},
			rbSay{at.Add(30 * time.Second), rbCh, rbChName, askers[(i+1)%6], "/ping"},
			rbSay{at.Add(40 * time.Second), rbCh, rbChName, "Echo-N", "pong"})
	}
	h.talk(asAt(3*time.Hour), msgs)
	a := rbRows(t, h.snap())["Echo-N"].Answers
	if a == nil || a.Histogram[2] != 12 || len(a.Starts) != 1 || a.Starts[0] != (AutomaticSenderStart{"/ping", 12}) {
		t.Fatalf("Echo-N must be timed from the newest command (/ping, 10 s, bucket 10-15 s): %+v", a)
	}
}

// A sender never answers its own command. Echo-S answers /ping from three
// askers and, every fourth round, its own /ping: only the nine answers to
// others count, so it has 3 askers and stays out.
func TestReplyBotsOwnCommandIsNotAnswered1804(t *testing.T) {
	h := newASHarness(t, nil)
	askers := rbAskers("Asker", 3)
	var msgs []rbSay
	for i := 0; i < 12; i++ {
		at := asAt(time.Duration(i) * 10 * time.Minute)
		from := "Echo-S"
		if i%4 != 3 {
			from = askers[i%4]
		}
		msgs = append(msgs, rbSay{at, rbCh, rbChName, from, "/ping"}, rbSay{at.Add(10 * time.Second), rbCh, rbChName, "Echo-S", "pong"})
	}
	h.talk(asAt(3*time.Hour), msgs)
	if m, a := rbCounts(h, "Echo-S"); m != 15 || a != 9 {
		t.Fatalf("%d messages, %d answers; want 15, 9 (its own commands answer nothing)", m, a)
	}
	if got := rbListed(t, h.snap()); len(got) != 0 {
		t.Fatalf("listed %v: answers to its own commands made a fourth asker", got)
	}
}

// A full command ring that overwrites a possible command an answer could
// still match is a cut (coverageReduced); overwriting one older than
// maxDelay is not.
func TestReplyBotsRingOverwriteInsideMaxDelayIsCut1804(t *testing.T) {
	for _, c := range []struct {
		gap  time.Duration
		cuts uint64
	}{{10 * time.Second, 1}, {31 * time.Second, 0}} {
		h := newASHarness(t, func(cfg *AutomaticSendersConfig) { cfg.Replies.Limits.MaxCommandsPerChannel = 2 })
		var msgs []rbSay
		for i := 0; i < 3; i++ {
			msgs = append(msgs, rbSay{asAt(time.Duration(i) * c.gap), rbCh, rbChName, fmt.Sprintf("Asker-%d", i), "/ping"})
		}
		h.talk(asAt(time.Hour), msgs)
		if got := h.w.replies.cuts; got != c.cuts {
			t.Fatalf("gap %v: %d cuts, want %d", c.gap, got, c.cuts)
		}
		if got := h.snap().coverageReduced; got != (c.cuts > 0) {
			t.Fatalf("gap %v: coverageReduced %v", c.gap, got)
		}
	}
}

// An answer stored before its command (an observer uploading late) still
// finds it: messages wait reorderDelay and are applied in time order.
func TestReplyBotsAnswerStoredBeforeCommand1804(t *testing.T) {
	h := newASHarness(t, nil)
	askers := rbAskers("Asker", 6)
	for i := 0; i < 12; i++ {
		at := asAt(time.Duration(i) * 10 * time.Minute)
		h.say(rbSay{at.Add(4 * time.Second), rbCh, rbChName, "Echo-A", "pong"})
		h.advance(at.Add(5 * time.Second))
		h.say(rbSay{at, rbCh, rbChName, askers[i%6], "/ping"})
		h.advance(at.Add(34500 * time.Millisecond)) // the answer is final, the command not yet
		h.advance(at.Add(36 * time.Second))
		h.advance(at.Add(2 * time.Minute))
	}
	h.advance(asAt(3 * time.Hour))
	r := rbRows(t, h.snap())["Echo-A"]
	if r.Answers == nil || r.Answers.CommandShare != 1 {
		t.Fatalf("answers stored before their command must still match: %+v", r)
	}
}

// A person who answers tests by hand but mostly talks stays out, and so
// does one who answers only a few senders.
func TestReplyBotsPersonAnsweringByHandStaysOut1804(t *testing.T) {
	h := newASHarness(t, nil)
	msgs := rbRounds(asAt(0), 8, 10*time.Minute, rbCh, rbChName, "test", rbAskers("Asker", 6),
		map[string]time.Duration{"Hand-Tester": 20 * time.Second})
	for i := 0; i < 12; i++ {
		msgs = append(msgs, rbSay{asAt(2*time.Hour + time.Duration(i)*7*time.Minute), rbCh, rbChName, "Hand-Tester", "anyone near the harbour?"})
	}
	msgs = append(msgs, rbRounds(asAt(5*time.Hour), 12, 10*time.Minute, 0x12, "#test", "test", rbAskers("Pal", 3),
		map[string]time.Duration{"Few-Friends": 10 * time.Second})...)
	h.talk(asAt(9*time.Hour), msgs)
	if got := rbListed(t, h.snap()); len(got) != 0 {
		t.Fatalf("listed %v: share 8/20 and 3 askers are under the limits", got)
	}
}

// Names that differ only by case are two senders.
func TestReplyBotsNamesDifferingByCaseAreTwoRows1804(t *testing.T) {
	h := newASHarness(t, nil)
	h.talk(asAt(3*time.Hour), rbRounds(asAt(0), 12, 10*time.Minute, rbCh, rbChName, "/ping", rbAskers("Asker", 6),
		map[string]time.Duration{"Echo Unit": 8 * time.Second, "echo unit": 12 * time.Second}))
	if got := rbListed(t, h.snap()); !reflect.DeepEqual(got, []string{"Echo Unit", "echo unit"}) {
		t.Fatalf("listed %v", got)
	}
}

// Addressed by name: the first word is the start of the answering
// sender's name.
func TestReplyBotsAddressedByName1804(t *testing.T) {
	for _, on := range []bool{true, false} {
		h := newASHarness(t, func(c *AutomaticSendersConfig) { c.Replies.AddressedByName = on })
		h.talk(asAt(3*time.Hour), rbRounds(asAt(0), 12, 10*time.Minute, rbCh, rbChName, "harbourunit weather please", rbAskers("Asker", 6),
			map[string]time.Duration{"Harbour Unit": 9 * time.Second}))
		r := rbRows(t, h.snap())["Harbour Unit"]
		if on != (r.Answers != nil) {
			t.Fatalf("addressedByName %v: row %+v", on, r)
		}
		if on && (len(r.Answers.Starts) != 1 || r.Answers.Starts[0].Command != rbByNameToken) {
			t.Fatalf("starts %+v", r.Answers.Starts)
		}
	}
}

func TestReplyBotsAskersCapped1804(t *testing.T) {
	h := newASHarness(t, func(c *AutomaticSendersConfig) { c.Replies.Limits.MaxAskers, c.Replies.MinAskers = 4, 2 })
	h.talk(asAt(3*time.Hour), rbRounds(asAt(0), 12, 10*time.Minute, rbCh, rbChName, "/ping", rbAskers("Asker", 6),
		map[string]time.Duration{"Echo-A": 10 * time.Second}))
	a := rbRows(t, h.snap())["Echo-A"].Answers
	if a == nil || a.Askers != 4 || !a.AskersCapped {
		t.Fatalf("answers %+v", a)
	}
}

// Least recently heard senders go first; losing one that had minMessages
// is reduced coverage.
func TestReplyBotsMaxSendersEvictsLeastRecent1804(t *testing.T) {
	h := newASHarness(t, func(c *AutomaticSendersConfig) { c.Replies.Limits.MaxSenders, c.Replies.MinMessages = 3, 2 })
	var msgs []rbSay
	for i, name := range []string{"Old-1", "Old-1", "Mid-2", "Mid-3", "New-4"} {
		msgs = append(msgs, rbSay{asAt(time.Duration(i) * 5 * time.Minute), rbCh, rbChName, name, "hello"})
	}
	h.talk(asAt(time.Hour), msgs)
	tr := h.w.replies
	if len(tr.senders) != 3 || tr.senders["Old-1"] != nil || tr.senders["New-4"] == nil {
		t.Fatalf("senders %v", tr.senders)
	}
	if !h.snap().coverageReduced {
		t.Fatal("evicting a sender with minMessages must reduce coverage")
	}
}

// A sender leaves the list windowDays after its answers, and the tracker
// forgets it.
func TestReplyBotsWindowExpiry1804(t *testing.T) {
	h := newASHarness(t, nil)
	h.talk(asAt(3*time.Hour), rbRounds(asAt(0), 12, 10*time.Minute, rbCh, rbChName, "/ping", rbAskers("Asker", 6),
		map[string]time.Duration{"Echo-A": 10 * time.Second}))
	h.advance(asAt(6 * 24 * time.Hour))
	if got := rbListed(t, h.snap()); len(got) != 1 {
		t.Fatalf("day 6: still in the window, got %v", got)
	}
	h.advance(asAt(7 * 24 * time.Hour))
	if s := h.snap(); len(rbListed(t, s)) != 0 || s.replies.readable[6] != 0 {
		t.Fatalf("day 7: out of the window: %+v", s.replies)
	}
	h.talk(asAt(7*24*time.Hour+time.Hour), []rbSay{{asAt(7*24*time.Hour + time.Minute), rbCh, rbChName, "Later", "hi"}})
	if h.w.replies.senders["Echo-A"] != nil {
		t.Fatal("an expired sender must be forgotten")
	}
}

// rbFixture is a synthetic two days shaped like the plan's measured week,
// scaled down: people chatting on six channels, some of them sending
// commands, two senders answering most commands and one answering /wx on
// one channel, and unreadable traffic.
func rbFixture(seed int64) []rbSay {
	rng := rand.New(rand.NewSource(seed))
	people := rbAskers("Person", 30)
	cmds := []string{"/ping", "test", "!path", "ping", "/wx"}
	chat := []string{"good morning", "anyone near the harbour?", "new antenna is up", "heard you fine", "thanks all"}
	var out []rbSay
	for i := 0; i < 1500; i++ {
		at := asAt(time.Duration(rng.Int63n(int64(48 * time.Hour))))
		c := rng.Intn(6)
		ch, name := byte(0x30+c), fmt.Sprintf("#c%d", c)
		if rng.Intn(4) == 0 {
			out = append(out, rbSay{at: at, ch: 0x40})
			continue
		}
		p := people[rng.Intn(len(people))]
		if rng.Intn(5) != 0 {
			out = append(out, rbSay{at, ch, name, p, chat[rng.Intn(len(chat))]})
			continue
		}
		cmd := cmds[rng.Intn(len(cmds))]
		out = append(out, rbSay{at, ch, name, p, cmd})
		if rng.Intn(10) < 8 {
			out = append(out, rbSay{at.Add(time.Duration(4+rng.Intn(20)) * time.Second), ch, name, "Echo-A", "pong " + p})
		}
		if rng.Intn(10) < 4 {
			out = append(out, rbSay{at.Add(time.Duration(10+rng.Intn(30)) * time.Second), ch, name, "Echo-B", "route has 3 hops"})
		}
		if cmd == "/wx" && c == 0 {
			out = append(out, rbSay{at.Add(time.Duration(15+rng.Intn(10)) * time.Second), ch, name, "Echo-W", "9 C"})
		}
	}
	return out
}

// A restart rebuilds the same rows from the store as the live run, and the
// fixture's answering senders are listed and no person is.
func TestReplyBotsRebuildEqualsLive1804(t *testing.T) {
	h := newASHarness(t, func(c *AutomaticSendersConfig) { c.Replies.MinMessages = 5 })
	end := asAt(49 * time.Hour)
	h.talk(end, rbFixture(7))
	live := h.snap()
	if got := rbListed(t, live); !reflect.DeepEqual(got, []string{"Echo-A", "Echo-B", "Echo-W"}) {
		t.Fatalf("listed %v", got)
	}
	h.rebuild()
	h.advance(end)
	re := h.snap()
	if !reflect.DeepEqual(live.replies, re.replies) {
		t.Fatalf("rebuild differs:\nlive %+v\nrebuilt %+v", live.replies, re.replies)
	}
}

// Totals: readable and unreadable messages, airtime of one transmission
// each; excluded channels are not counted.
func TestReplyBotsTotalsAndAirtime1804(t *testing.T) {
	h := newASHarness(t, nil)
	wd := hashtagChannelHash("#wardriving")
	h.talk(asAt(time.Hour), []rbSay{
		{asAt(0), rbCh, rbChName, "Alice", "hello"},
		{asAt(time.Minute), rbCh, rbChName, "Bob", "hi there"},
		{at: asAt(2 * time.Minute), ch: 0x40},
		{asAt(3 * time.Minute), wd, "#wardriving", "Drive-App", "MM:1234"},
	})
	s := h.snap().replies
	var want int64
	for _, b := range []string{"hello", "hi there"} {
		want += int64(lora.TimeOnAir(2+40+len(b), defaultLoRaPreset()) / time.Microsecond)
	}
	if s.readable[6] != 2 || s.unreadable[6] != 1 || s.readAirUs != want {
		t.Fatalf("readable %v unreadable %v airtime %d µs, want 2, 1, %d", s.readable, s.unreadable, s.readAirUs, want)
	}
}

// replyBots.enabled false: no tracker, an empty part of the answer.
func TestReplyBotsOff1804(t *testing.T) {
	h := newASHarness(t, func(c *AutomaticSendersConfig) { c.Replies.Enabled = false })
	h.talk(asAt(3*time.Hour), rbRounds(asAt(0), 12, 10*time.Minute, rbCh, rbChName, "/ping", rbAskers("Asker", 6),
		map[string]time.Duration{"Echo-A": 10 * time.Second}))
	s := h.snap()
	if h.w.replies != nil || s.replies != nil || s.replyRule.Enabled {
		t.Fatal("replyBots off must keep no state")
	}
	_, r := asServer(t, &Config{Port: 3000}, s, nil)
	code, body, resp := asGet(t, r, "/api/analytics/automatic-senders")
	if code != 200 || resp.ReplyRule.Enabled || resp.Senders == nil || len(resp.Senders) != 0 || resp.Totals.ReadableMessages != 0 ||
		!strings.Contains(body, `"senders":[]`) {
		t.Fatalf("%d %s", code, body)
	}
}

// A steady entry keyed by a sender joins that sender's row; such a sender
// gets a row even when it answers nothing.
func TestReplyBotsSteadyEntryJoinsRow1804(t *testing.T) {
	h := newASHarness(t, nil)
	var beacon []rbSay
	for i := 0; i < 14; i++ {
		beacon = append(beacon, rbSay{asAt(time.Duration(i) * 10 * time.Minute), 0x12, "#test", "Beacon-1", fmt.Sprintf("status report %d", i)})
	}
	h.talk(asAt(4*time.Hour), beacon, rbRounds(asAt(0), 12, 10*time.Minute, rbCh, rbChName, "/ping", rbAskers("Asker", 6),
		map[string]time.Duration{"Echo-A": 10 * time.Second}))
	s := h.snap()
	var id string
	for _, e := range s.entries {
		if e.Origin == "Beacon-1" {
			id = e.ID
		}
	}
	if id == "" {
		t.Fatalf("the beacon must be a steady entry: %+v", s.entries)
	}
	_, r := asServer(t, &Config{Port: 3000}, s, nil)
	_, body, resp := asGet(t, r, "/api/analytics/automatic-senders")
	rows := map[string]AutomaticSenderRow{}
	for _, x := range resp.Senders {
		rows[x.Name] = x
	}
	b, e := rows["Beacon-1"], rows["Echo-A"]
	// Echo-A answers every 10 min, so it is steady too: both kinds, one row
	if b.Answers != nil || !reflect.DeepEqual(b.SteadyIDs, []string{id}) || b.Messages != 14 || e.Answers == nil || len(e.SteadyIDs) != 1 {
		t.Fatalf("rows %s", body)
	}
}

// The endpoint: hidden and blacklisted names are dropped per request,
// totals count shown rows only, asker names are never sent, and no field
// name calls a sender a bot.
func TestReplyBotsAPIHiddenNamesAndShape1804(t *testing.T) {
	h := newASHarness(t, nil)
	h.talk(asAt(3*time.Hour), rbRounds(asAt(0), 12, 10*time.Minute, rbCh, rbChName, "/ping", rbAskers("Asker", 6),
		map[string]time.Duration{"Echo-A": 10 * time.Second, "BlackObs": 15 * time.Second, "\U0001F6ABHidden": 20 * time.Second}))
	s := h.snap()
	if got := rbListed(t, s); len(got) != 3 {
		t.Fatalf("listed %v", got)
	}
	_, nodes := asVisibilityFixture()
	_, r := asServer(t, asVisibilityConfig(), s, nodes)
	code, body, resp := asGet(t, r, "/api/analytics/automatic-senders")
	if code != 200 {
		t.Fatalf("%d %s", code, body)
	}
	if len(resp.Senders) != 1 || resp.Senders[0].Name != "Echo-A" {
		t.Fatalf("senders %+v", resp.Senders)
	}
	tot := resp.Totals
	listedDays := 0
	for _, d := range tot.PerDay {
		listedDays += d.Listed
	}
	hours := 0
	for _, n := range tot.PerHour {
		hours += n
	}
	if tot.ListedMessages != 12 || listedDays != 12 || hours != 12 || tot.ListedAirtimeMs != resp.Senders[0].AirtimeMs ||
		tot.ReadableMessages != 48 || tot.UnreadableMessages != 0 || tot.ReadableAirtimeMs <= tot.ListedAirtimeMs {
		t.Fatalf("totals must count shown rows only: %+v", tot)
	}
	if strings.Contains(body, "Asker-") || strings.Contains(body, "BlackObs") || strings.Contains(body, "Hidden") {
		t.Fatalf("asker or hidden names leaked: %s", body)
	}
	if rr := resp.ReplyRule; !rr.Enabled || rr.WindowDays != 7 || rr.MaxDelaySec != 60 || rr.MinMessages != 10 || rr.MinCommandShare != 0.5 ||
		rr.MinAskers != 4 || !reflect.DeepEqual(rr.CommandPrefixes, []string{"/", "!"}) || len(rr.CommandWords) != 16 || !rr.AddressedByName {
		t.Fatalf("replyRule %+v", rr)
	}
	var doc interface{}
	if err := json.Unmarshal([]byte(body), &doc); err != nil {
		t.Fatal(err)
	}
	var walk func(v interface{})
	walk = func(v interface{}) {
		switch x := v.(type) {
		case map[string]interface{}:
			for k, c := range x {
				if strings.Contains(strings.ToLower(k), "bot") {
					t.Errorf("field %q calls a sender a bot", k)
				}
				walk(c)
			}
		case []interface{}:
			for _, c := range x {
				walk(c)
			}
		}
	}
	walk(doc)
	for _, k := range []string{`"replyRule"`, `"totals"`, `"senders"`, `"entries"`, `"rule"`, `"answers"`, `"askers"`, `"histogram"`, `"starts"`} {
		if !strings.Contains(body, k) {
			t.Errorf("missing %s", k)
		}
	}
}

func TestReplyBotsConfig1804(t *testing.T) {
	c, warns := asReadConfig(t, `{"automaticSenders": {"enabled": true}}`)
	if len(warns) != 0 || !reflect.DeepEqual(c.Replies, defaultAutomaticSendersReplyConfig()) {
		t.Fatalf("defaults: %+v %v", c.Replies, warns)
	}
	c, warns = asReadConfig(t, `{"automaticSenders": {"enabled": true, "replyBots": {"enabled": false, "maxDelay": "90s",
		"minMessages": 20, "minCommandShare": 0.6, "minAskers": 5, "commandPrefixes": ["/", "."], "commandWords": ["PING", "Vær"],
		"addressedByName": false, "limits": {"maxSenders": 100, "maxCommandsPerChannel": 8, "maxChannels": 16, "maxAskers": 8}}}}`)
	want := defaultAutomaticSendersReplyConfig()
	want.Enabled, want.MaxDelay, want.MinMessages, want.MinCommandShare, want.MinAskers = false, 90*time.Second, 20, 0.6, 5
	want.CommandPrefixes, want.CommandWords, want.AddressedByName = []string{"/", "."}, []string{"ping", "vær"}, false
	want.Limits = AutomaticSendersReplyLimits{MaxSenders: 100, MaxCommandsPerChannel: 8, MaxChannels: 16, MaxAskers: 8}
	if len(warns) != 0 || !reflect.DeepEqual(c.Replies, want) {
		t.Fatalf("set: %+v %v", c.Replies, warns)
	}
	c, warns = asReadConfig(t, `{"automaticSenders": {"enabled": true, "replyBots": {"maxDelay": "1s", "minCommandShare": 2,
		"commandWords": ["two words"], "limits": {"maxSenders": 0}}}}`)
	if len(warns) != 4 || !reflect.DeepEqual(c.Replies, defaultAutomaticSendersReplyConfig()) {
		t.Fatalf("invalid values keep their defaults: %+v %v", c.Replies, warns)
	}
	c, warns = asReadConfig(t, `{"automaticSenders": {"enabled": true, "replyBots": {"minAskers": 20, "limits": {"maxAskers": 10}}}}`)
	if len(warns) != 1 || c.Replies.MinAskers != 4 || c.Replies.Limits.MaxAskers != 16 {
		t.Fatalf("minAskers over maxAskers: %+v %v", c.Replies, warns)
	}
}
