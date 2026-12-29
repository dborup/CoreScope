package main

import (
	"slices"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/meshcore-analyzer/lora"
)

// Senders that answer commands (#1804 M1), in the automatic-senders worker.
//
// The rule (the #1804 plan, measured on 30 days of channel messages): a
// sender answers commands when, within the last windowDays days, it sent at
// least replyBots.minMessages readable messages, at least
// replyBots.minCommandShare of them came within replyBots.maxDelay after a
// command from another sender in the same channel, and those commands came
// from at least replyBots.minAskers different senders.
//
// A command is a message whose body (after the "sender: " the firmware puts
// in front and a leading @[name]) starts with a command prefix ("/", "!"),
// or whose first word is a command word and which has at most 4 words, or,
// for one answering sender only, whose first word is the start of that
// sender's name (addressedByName: "harbourbot weather" and the sender
// "HARBOUR BOT"). A message that is a command is never an answer. An answer is
// matched to the newest command before it in its channel within maxDelay
// that another sender sent, never to the previous message: when two
// senders answer one command, both are timed from the command.
//
// Data. Every finalized GRP_TXT message reaches the tracker once, from the
// worker's detect (excluded channels never do). The time of a message is
// the time of its transmission's first stored observation. Messages wait
// in a hold until the arrival clock is limits.reorderDelay past that time
// and are applied in time order, so an answer stored before its command
// within the delay still finds it.
//
// State, bounded. Per sender (at most limits.maxSenders, least recently
// heard evicted first): per-day counters over windowDays (messages,
// answers, airtime, hour of day, reply-time histogram, up to 8 channels and
// 8 command tokens), up to limits.maxAskers asker hashes (never names) and
// up to 20 sample hashes. Per channel (at most limits.maxChannels): a ring
// of the last limits.maxCommandsPerChannel possible commands and per-day
// message counts; overwriting one still within maxDelay is a cut. A sender
// is keyed by its exact name: group messages carry no sender key, so a
// renamed sender is a new row and two nodes with one name are one.
//
// Days are UTC days; the window is the windowDays days that end with the
// day of the arrival clock (today included). Hours of day are UTC.
//
// Airtime with repeats (#1804 M3). Each message also adds relayAirtime of
// its frame and its distinct repeaters (fx.relays, distinctRelayCount: the
// formula of Relay Airtime Share), per day for its sender and for all
// readable messages. The sender's own transmission is not in it. The count
// is the one after the newest copy the worker saw before the message was
// counted: copies pending in the Normalizer raise it, and so does a late
// copy while the message waits in the hold (held). A copy heard after that
// is counted at the next rebuild, which reads the final count.

const (
	rbHistBucket           = 5 * time.Second
	rbWordMax              = 16 // bytes of a first word or command token kept
	rbMaxChannelsPerSender = 8
	rbMaxStartsPerSender   = 8
	rbStartsServed         = 5
	rbByNameMin            = 3 // letters and digits a first word needs to address a sender by name
	rbMaxCommandWords      = 4 // a command word starts a message of at most this many words
	// rbByNameToken is the command token of an answer to a message that
	// started with the start of the answering sender's name.
	rbByNameToken = "@name"
)

// AutomaticSendersReplyConfig is automaticSenders.replyBots.
type AutomaticSendersReplyConfig struct {
	Enabled         bool
	MaxDelay        time.Duration
	MinMessages     int
	MinCommandShare float64
	MinAskers       int
	// CommandPrefixes and CommandWords as configured, lower-cased.
	CommandPrefixes []string
	CommandWords    []string
	AddressedByName bool
	Limits          AutomaticSendersReplyLimits
	// preset is analytics.loraPreset, for the airtime of one transmission.
	preset lora.Preset
}

type AutomaticSendersReplyLimits struct {
	MaxSenders            int
	MaxCommandsPerChannel int
	MaxChannels           int
	MaxAskers             int
}

func defaultAutomaticSendersReplyConfig() AutomaticSendersReplyConfig {
	return AutomaticSendersReplyConfig{Enabled: true, MaxDelay: 60 * time.Second, MinMessages: 10, MinCommandShare: 0.5,
		MinAskers: 4, CommandPrefixes: []string{"/", "!"},
		CommandWords: []string{"ping", "test", "testing", "path", "wx", "vejr", "weather", "hops", "checkin", "status",
			"help", "hjælp", "tid", "time", "pling", "trace"},
		AddressedByName: true,
		Limits:          AutomaticSendersReplyLimits{MaxSenders: 5000, MaxCommandsPerChannel: 32, MaxChannels: 512, MaxAskers: 16},
		preset:          defaultLoRaPreset()}
}

func (c AutomaticSendersConfig) replyRuleView() AutomaticSendersReplyRule {
	r := c.Replies
	return AutomaticSendersReplyRule{Enabled: r.Enabled, WindowDays: c.WindowDays, MaxDelaySec: int(r.MaxDelay / time.Second),
		MinMessages: r.MinMessages, MinCommandShare: r.MinCommandShare, MinAskers: r.MinAskers,
		CommandPrefixes: append([]string{}, r.CommandPrefixes...), CommandWords: append([]string{}, r.CommandWords...),
		AddressedByName: r.AddressedByName}
}

// ---- text, at the hook ----

func rbIsSpace(c byte) bool { return c == ' ' || c == '\t' || c == '\n' || c == '\r' }

// asFirstWord returns the first word of a decrypted channel message's body
// (at most rbWordMax bytes, cut at a rune boundary) and how many words the
// body has, counted up to rbMaxCommandWords+1. text is the decoded text
// ("sender: body" as the ingestor stores it); a leading @[name] is skipped.
// It does not allocate: the word is a substring of text.
func asFirstWord(text, sender string) (string, uint8) {
	body := text
	if n := len(sender); n > 0 && len(body) >= n+2 && body[:n] == sender && body[n] == ':' && body[n+1] == ' ' {
		body = body[n+2:]
	}
	i := 0
	for i < len(body) && rbIsSpace(body[i]) {
		i++
	}
	if strings.HasPrefix(body[i:], "@[") {
		if j := strings.IndexByte(body[i:], ']'); j > 0 {
			i += j + 1
		}
	}
	var first string
	var n uint8
	for n <= rbMaxCommandWords {
		for i < len(body) && rbIsSpace(body[i]) {
			i++
		}
		if i >= len(body) {
			break
		}
		j := i
		for j < len(body) && !rbIsSpace(body[j]) {
			j++
		}
		if n == 0 {
			first = body[i:j]
		}
		n++
		i = j
	}
	if len(first) > rbWordMax {
		k := rbWordMax
		for k > 0 && !utf8.RuneStart(first[k]) {
			k--
		}
		first = first[:k]
	}
	return first, n
}

// rbLower writes s lower-cased into dst, as much as fits whole runes, and
// returns the length.
func rbLower(dst *[rbWordMax]byte, s string) int {
	n := 0
	for _, r := range s {
		if r < utf8.RuneSelf {
			if 'A' <= r && r <= 'Z' {
				r += 'a' - 'A'
			}
			if n >= rbWordMax {
				break
			}
			dst[n] = byte(r)
			n++
			continue
		}
		r = unicode.ToLower(r)
		if n+utf8.RuneLen(r) > rbWordMax {
			break
		}
		n += utf8.EncodeRune(dst[n:], r)
	}
	return n
}

// rbNormInto keeps only the letters and digits of s, lower-cased, as much
// as fits whole runes into dst.
func rbNormInto(dst []byte, s string) int {
	n := 0
	for _, r := range s {
		if !unicode.IsLetter(r) && !unicode.IsDigit(r) {
			continue
		}
		r = unicode.ToLower(r)
		if n+utf8.RuneLen(r) > len(dst) {
			break
		}
		n += utf8.EncodeRune(dst[n:], r)
	}
	return n
}

// rbNorm is a sender name's letters and digits, lower-cased (built once per
// sender).
func rbNorm(name string) string {
	buf := make([]byte, 4*len(name))
	return string(buf[:rbNormInto(buf, name)])
}

// rbHash is FNV-1a 64 of a sender name: an asker is kept as this, never as
// a name.
func rbHash(s string) uint64 {
	h := uint64(14695981039346656037)
	for i := 0; i < len(s); i++ {
		h ^= uint64(s[i])
		h *= 1099511628211
	}
	return h
}

// ---- the tracker ----

func rbDay(ns int64) int32 { return int32(ns / int64(24*time.Hour)) }

type rbChanKey struct {
	hash byte
	name string
}

// rbCmd is a message that can be a command: a generic command, or (with
// addressedByName) any message whose first word has rbByNameMin letters.
type rbCmd struct {
	t       int64
	asker   uint64
	low     [rbWordMax]byte // first word, lower-cased: the command token
	n       uint8
	generic bool
}

type rbChan struct {
	ring  []rbCmd // ring, oldest at head once full
	head  int
	lastT int64
	stamp []int32 // per-day slot: the day it holds
	msgs  []uint32
}

type rbAsker struct {
	h   uint64
	day int32
}

type rbSenderChan struct {
	key  rbChanKey
	days []uint16
}

type rbStart struct {
	tok    [rbWordMax]byte
	n      uint8
	byName bool
	days   []uint16
}

type rbSender struct {
	name, norm string
	prev, next *rbSender
	lastT      int64
	stamp      []int32 // per-day slot: the day it holds
	msgs, ans  []uint32
	air        []int64  // µs
	rep        []int64  // ns of relayAirtime (#1804 M3)
	hours      []uint16 // slot*24 + UTC hour
	hist       []uint16 // slot*buckets + bucket
	askers     []rbAsker
	capDay     int32 // the last day an asker could not be kept
	chans      []rbSenderChan
	starts     []rbStart
	samples    []string // ring, oldest at sHead once full
	sHead      int
}

// rbMsg is one message waiting in the hold.
type rbMsg struct {
	t  int64
	fx *asTxFacts
}

type rbTracker struct {
	cfg      AutomaticSendersReplyConfig
	w        int32 // window days
	nb       int   // histogram buckets
	maxDelay int64
	reorder  int64
	maxHold  int
	words    map[string]struct{}
	toaUs    [256]int64

	hold []rbMsg // min-heap by (t, hash)
	// held: the facts of the messages in hold, by hash, so a late copy can
	// raise a repeater count (#1804 M3); never more entries than hold
	held map[string]*asTxFacts
	day  int32 // newest day applied

	senders    map[string]*rbSender
	head, tail *rbSender // least recently heard at tail
	chans      map[rbChanKey]*rbChan

	totStamp             []int32
	readable, unreadable []uint32
	readAir              []int64
	readRelay            []int64 // ns of relayAirtime per day (#1804 M3)

	cuts uint64 // evidence cut by a limit (coverageReduced)
}

func newRBTracker(c AutomaticSendersConfig) *rbTracker {
	r := c.Replies
	w := c.WindowDays
	t := &rbTracker{cfg: r, w: int32(w), nb: int((r.MaxDelay + rbHistBucket - 1) / rbHistBucket), maxDelay: int64(r.MaxDelay),
		reorder: int64(c.Limits.ReorderDelay), maxHold: c.Limits.MaxReorderBuffer, words: make(map[string]struct{}, len(r.CommandWords)),
		senders: make(map[string]*rbSender), chans: make(map[rbChanKey]*rbChan), held: make(map[string]*asTxFacts),
		totStamp: make([]int32, w), readable: make([]uint32, w), unreadable: make([]uint32, w), readAir: make([]int64, w),
		readRelay: make([]int64, w)}
	if t.nb < 1 {
		t.nb = 1
	}
	for _, x := range r.CommandWords {
		t.words[x] = struct{}{}
	}
	for n := range t.toaUs {
		t.toaUs[n] = int64(lora.TimeOnAir(n, r.preset) / time.Microsecond)
	}
	return t
}

func (t *rbTracker) toa(frame uint16) int64 {
	if int(frame) < len(t.toaUs) {
		return t.toaUs[frame]
	}
	return int64(lora.TimeOnAir(int(frame), t.cfg.preset) / time.Microsecond)
}

// isCommand: a prefix and more, or a command word starting a short message.
func (t *rbTracker) isCommand(low []byte, words uint8) bool {
	for _, p := range t.cfg.CommandPrefixes {
		if len(low) > len(p) && string(low[:len(p)]) == p {
			return true
		}
	}
	if words <= rbMaxCommandWords {
		if _, ok := t.words[string(low)]; ok {
			return true
		}
	}
	return false
}

func (t *rbTracker) holdLess(i, j int) bool {
	a, b := &t.hold[i], &t.hold[j]
	if a.t != b.t {
		return a.t < b.t
	}
	return a.fx.hash < b.fx.hash
}

// push puts a finalized message into the hold. A full hold applies its
// earliest message early (counted as a cut).
func (t *rbTracker) push(fx *asTxFacts) bool {
	t.hold = append(t.hold, rbMsg{t: fx.first, fx: fx})
	t.held[fx.hash] = fx
	for i := len(t.hold) - 1; i > 0; {
		p := (i - 1) / 2
		if !t.holdLess(i, p) {
			break
		}
		t.hold[i], t.hold[p] = t.hold[p], t.hold[i]
		i = p
	}
	if len(t.hold) > t.maxHold {
		t.cuts++
		t.apply(t.pop())
		return true
	}
	return false
}

func (t *rbTracker) pop() rbMsg {
	m := t.hold[0]
	last := len(t.hold) - 1
	t.hold[0] = t.hold[last]
	t.hold[last] = rbMsg{}
	t.hold = t.hold[:last]
	for i := 0; ; {
		l, r, c := 2*i+1, 2*i+2, i
		if l < len(t.hold) && t.holdLess(l, c) {
			c = l
		}
		if r < len(t.hold) && t.holdLess(r, c) {
			c = r
		}
		if c == i {
			break
		}
		t.hold[i], t.hold[c] = t.hold[c], t.hold[i]
		i = c
	}
	return m
}

// release applies, in time order, every held message the arrival clock is
// reorderDelay past. It reports whether anything was applied.
func (t *rbTracker) release(clock int64) bool {
	any := false
	for len(t.hold) > 0 && t.hold[0].t+t.reorder <= clock {
		t.apply(t.pop())
		any = true
	}
	lim := t.day - t.w
	for t.tail != nil && rbDay(t.tail.lastT) <= lim {
		t.remove(t.tail)
		any = true
	}
	return any
}

func (t *rbTracker) totSlot(d int32) int {
	i := int(d % t.w)
	if t.totStamp[i] != d {
		t.totStamp[i], t.readable[i], t.unreadable[i], t.readAir[i], t.readRelay[i] = d, 0, 0, 0, 0
	}
	return i
}

// apply counts one message at the time it was held with.
func (t *rbTracker) apply(m rbMsg) {
	fx, ts := m.fx, m.t
	if t.held[fx.hash] == fx {
		delete(t.held, fx.hash)
	}
	d := rbDay(ts)
	if d <= t.day-t.w {
		return // older than the window
	}
	if d > t.day {
		t.day = d
	}
	i := t.totSlot(d)
	if !fx.decrypted {
		t.unreadable[i]++
		return
	}
	air := t.toa(fx.frameLen)
	relay := int64(relayAirtime(int(fx.frameLen), int(fx.relays), t.cfg.preset))
	t.readable[i]++
	t.readAir[i] += air
	t.readRelay[i] += relay
	if fx.sender == "" {
		return
	}
	key := rbChanKey{fx.channel, fx.chanName}
	ch := t.channel(key, ts)
	ch.count(t, d)
	s := t.sender(fx.sender)
	si := s.slot(t, d)
	s.lastT = max(s.lastT, ts)
	s.msgs[si] = sat32(s.msgs[si])
	s.air[si] += air
	s.rep[si] += relay
	h := si*24 + int(ts/int64(time.Hour)%24)
	s.hours[h] = sat16(s.hours[h])
	s.countChan(t, key, si)
	s.addSample(fx.hash)

	var low [rbWordMax]byte
	n := rbLower(&low, fx.word)
	generic := t.isCommand(low[:n], fx.words)
	asker := rbHash(fx.sender)
	if !generic {
		if c := ch.match(ts, asker, s.norm, t.maxDelay, t.cfg.AddressedByName); c != nil {
			s.answer(t, si, d, ts-c.t, c)
		}
	}
	if generic || t.cfg.AddressedByName && rbNormLen(low[:n]) >= rbByNameMin {
		if ch.push(rbCmd{t: ts, asker: asker, low: low, n: uint8(n), generic: generic}, t.maxDelay) {
			t.cuts++
		}
	}
}

func rbNormLen(low []byte) int {
	var buf [rbWordMax]byte
	return rbNormInto(buf[:], string(low))
}

func sat16(v uint16) uint16 {
	if v == ^uint16(0) {
		return v
	}
	return v + 1
}

func sat32(v uint32) uint32 {
	if v == ^uint32(0) {
		return v
	}
	return v + 1
}

// channel returns the channel's state, making it. A full table first drops
// channels with no message within the window; then the least recently heard
// one goes, which counts as a cut when it was heard within the window.
func (t *rbTracker) channel(k rbChanKey, ts int64) *rbChan {
	if c := t.chans[k]; c != nil {
		c.lastT = max(c.lastT, ts)
		return c
	}
	if len(t.chans) >= t.cfg.Limits.MaxChannels {
		lim := t.day - t.w
		var victim rbChanKey
		var vc *rbChan
		for key, c := range t.chans {
			if rbDay(c.lastT) <= lim {
				delete(t.chans, key)
				continue
			}
			if vc == nil || c.lastT < vc.lastT {
				victim, vc = key, c
			}
		}
		if len(t.chans) >= t.cfg.Limits.MaxChannels && vc != nil {
			delete(t.chans, victim)
			t.cuts++
		}
	}
	c := &rbChan{ring: make([]rbCmd, 0, t.cfg.Limits.MaxCommandsPerChannel), lastT: ts, stamp: make([]int32, t.w), msgs: make([]uint32, t.w)}
	t.chans[k] = c
	return c
}

func (c *rbChan) count(t *rbTracker, d int32) {
	i := int(d % t.w)
	if c.stamp[i] != d {
		c.stamp[i], c.msgs[i] = d, 0
	}
	c.msgs[i] = sat32(c.msgs[i])
}

// push puts a possible command into the ring. It reports whether a full
// ring overwrote one that an answer at x's time or later could still match
// (at most maxDelay older than x): that is evidence cut by the limit.
func (c *rbChan) push(x rbCmd, maxDelay int64) bool {
	if len(c.ring) < cap(c.ring) {
		c.ring = append(c.ring, x)
		return false
	}
	old := c.ring[c.head].t
	c.ring[c.head] = x
	c.head = (c.head + 1) % len(c.ring)
	return x.t-old <= maxDelay
}

// match returns the newest command in the ring that another sender sent at
// most maxDelay before ts: a generic command, or (byName) one whose first
// word is the start of the answering sender's name. nil when none.
func (c *rbChan) match(ts int64, asker uint64, norm string, maxDelay int64, byName bool) *rbCmd {
	var best *rbCmd
	var buf [rbWordMax]byte
	for i := range c.ring {
		e := &c.ring[i]
		if e.t > ts || ts-e.t > maxDelay || e.asker == asker || best != nil && e.t < best.t {
			continue
		}
		if !e.generic {
			if !byName {
				continue
			}
			n := rbNormInto(buf[:], string(e.low[:e.n]))
			if n < rbByNameMin || len(norm) < n || norm[:n] != string(buf[:n]) {
				continue
			}
		}
		best = e
	}
	return best
}

// sender returns the sender's state, making it at the head of the recency
// list. A full table evicts the least recently heard sender; that counts as
// a cut when it had minMessages within the window.
func (t *rbTracker) sender(name string) *rbSender {
	if s := t.senders[name]; s != nil {
		t.toFront(s)
		return s
	}
	if len(t.senders) >= t.cfg.Limits.MaxSenders && t.tail != nil {
		if m, _ := t.tail.window(t, t.day); m >= t.cfg.MinMessages {
			t.cuts++
		}
		t.remove(t.tail)
	}
	w := int(t.w)
	s := &rbSender{name: name, norm: rbNorm(name), stamp: make([]int32, w), msgs: make([]uint32, 2*w), air: make([]int64, 2*w),
		hours: make([]uint16, w*24+w*t.nb), askers: make([]rbAsker, 0, t.cfg.Limits.MaxAskers)}
	s.msgs, s.ans = s.msgs[:w:w], s.msgs[w:]
	s.air, s.rep = s.air[:w:w], s.air[w:]
	s.hours, s.hist = s.hours[:w*24:w*24], s.hours[w*24:]
	t.senders[name] = s
	t.toFront(s)
	return s
}

func (t *rbTracker) toFront(s *rbSender) {
	if t.head == s {
		return
	}
	t.unlink(s)
	s.next = t.head
	if t.head != nil {
		t.head.prev = s
	}
	t.head = s
	if t.tail == nil {
		t.tail = s
	}
}

func (t *rbTracker) unlink(s *rbSender) {
	if s.prev != nil {
		s.prev.next = s.next
	} else if t.head == s {
		t.head = s.next
	}
	if s.next != nil {
		s.next.prev = s.prev
	} else if t.tail == s {
		t.tail = s.prev
	}
	s.prev, s.next = nil, nil
}

func (t *rbTracker) remove(s *rbSender) {
	t.unlink(s)
	delete(t.senders, s.name)
}

// slot returns the sender's per-day slot for day d, clearing it when it
// held an older day.
func (s *rbSender) slot(t *rbTracker, d int32) int {
	i := int(d % t.w)
	if s.stamp[i] == d {
		return i
	}
	s.stamp[i], s.msgs[i], s.ans[i], s.air[i], s.rep[i] = d, 0, 0, 0, 0
	clear(s.hours[i*24 : (i+1)*24])
	clear(s.hist[i*t.nb : (i+1)*t.nb])
	for k := range s.chans {
		s.chans[k].days[i] = 0
	}
	for k := range s.starts {
		s.starts[k].days[i] = 0
	}
	return i
}

func (s *rbSender) live(t *rbTracker, i int, D int32) bool {
	return s.stamp[i] > D-t.w && s.stamp[i] <= D
}

// window sums messages and answers over the window ending on day D.
func (s *rbSender) window(t *rbTracker, D int32) (msgs, ans int) {
	for i := range s.stamp {
		if s.live(t, i, D) {
			msgs += int(s.msgs[i])
			ans += int(s.ans[i])
		}
	}
	return msgs, ans
}

func (s *rbSender) daysSum(t *rbTracker, days []uint16, D int32) int {
	n := 0
	for i := range days {
		if s.live(t, i, D) {
			n += int(days[i])
		}
	}
	return n
}

// countChan counts a message on one of the sender's channels. With
// rbMaxChannelsPerSender kept, a new channel replaces the one with the
// fewest messages in the window.
func (s *rbSender) countChan(t *rbTracker, k rbChanKey, i int) {
	for j := range s.chans {
		if s.chans[j].key == k {
			s.chans[j].days[i] = sat16(s.chans[j].days[i])
			return
		}
	}
	if len(s.chans) < rbMaxChannelsPerSender {
		s.chans = append(s.chans, rbSenderChan{key: k, days: make([]uint16, t.w)})
		s.chans[len(s.chans)-1].days[i] = 1
		return
	}
	v, vn := 0, -1
	for j := range s.chans {
		if n := s.daysSum(t, s.chans[j].days, t.day); vn < 0 || n < vn {
			v, vn = j, n
		}
	}
	s.chans[v].key = k
	clear(s.chans[v].days)
	s.chans[v].days[i] = 1
}

// addSample keeps the newest asMaxSamples hashes. The ring grows in two
// steps (4, then asMaxSamples), so a sender allocates for it at most twice.
func (s *rbSender) addSample(h string) {
	if len(s.samples) < asMaxSamples {
		if len(s.samples) == cap(s.samples) {
			c := 4
			if cap(s.samples) >= 4 {
				c = asMaxSamples
			}
			s.samples = append(make([]string, 0, c), s.samples...)
		}
		s.samples = append(s.samples, h)
		return
	}
	s.samples[s.sHead] = h
	s.sHead = (s.sHead + 1) % asMaxSamples
}

// answer counts one answer: delay after command c.
func (s *rbSender) answer(t *rbTracker, i int, d int32, delay int64, c *rbCmd) {
	s.ans[i] = sat32(s.ans[i])
	b := int(delay / int64(rbHistBucket))
	if b >= t.nb {
		b = t.nb - 1
	}
	s.hist[i*t.nb+b] = sat16(s.hist[i*t.nb+b])
	s.countStart(t, c, i)
	lim := t.day - t.w
	free := -1
	for j := range s.askers {
		if s.askers[j].h == c.asker {
			s.askers[j].day = max(s.askers[j].day, d)
			return
		}
		if free < 0 && s.askers[j].day <= lim {
			free = j
		}
	}
	switch {
	case len(s.askers) < cap(s.askers):
		s.askers = append(s.askers, rbAsker{h: c.asker, day: d})
	case free >= 0:
		s.askers[free] = rbAsker{h: c.asker, day: d}
	default:
		s.capDay = max(s.capDay, d)
	}
}

func (s *rbSender) countStart(t *rbTracker, c *rbCmd, i int) {
	byName := !c.generic
	for j := range s.starts {
		st := &s.starts[j]
		if st.byName == byName && (byName || st.n == c.n && st.tok == c.low) {
			st.days[i] = sat16(st.days[i])
			return
		}
	}
	st := rbStart{byName: byName}
	if !byName {
		st.tok, st.n = c.low, c.n
	}
	if len(s.starts) < rbMaxStartsPerSender {
		st.days = make([]uint16, t.w)
		st.days[i] = 1
		s.starts = append(s.starts, st)
		return
	}
	v, vn := 0, -1
	for j := range s.starts {
		if n := s.daysSum(t, s.starts[j].days, t.day); vn < 0 || n < vn {
			v, vn = j, n
		}
	}
	st.days = s.starts[v].days
	clear(st.days)
	st.days[i] = 1
	s.starts[v] = st
}

func (st *rbStart) token() string {
	if st.byName {
		return rbByNameToken
	}
	return string(st.tok[:st.n])
}

// ---- snapshot ----

// rbSnapshot is the tracker's part of an immutable asSnapshot.
type rbSnapshot struct {
	days        []int32 // the window's days, oldest first
	readable    []int   // per day of days
	unreadable  []int
	readAirUs   int64
	readRelayNs []int64 // per day of days: relayAirtime of readable messages (#1804 M3)
	// rows: senders the rule lists, and senders with a steady entry
	// (steady names), most messages first. SamplePackets are every kept
	// hash, newest first: the endpoint keeps those still stored.
	rows []AutomaticSenderRow
	// lastSeen of each row (unix nanos), for the endpoint's coverage cut
	lastSeen []int64
}

// snapshot builds the window that ends on the day of clock. steady names
// the senders of steady entries: each gets a row even when the reply rule
// does not list it.
func (t *rbTracker) snapshot(clock int64, steady map[string]bool) *rbSnapshot {
	D := max(t.day, rbDay(clock))
	w := int(t.w)
	out := &rbSnapshot{days: make([]int32, w), readable: make([]int, w), unreadable: make([]int, w), readRelayNs: make([]int64, w)}
	for k := 0; k < w; k++ {
		d := D - int32(w-1-k)
		out.days[k] = d
		if i := int(d % t.w); t.totStamp[i] == d {
			out.readable[k], out.unreadable[k] = int(t.readable[i]), int(t.unreadable[i])
			out.readAirUs += t.readAir[i]
			out.readRelayNs[k] = t.readRelay[i]
		}
	}
	type row struct {
		r  AutomaticSenderRow
		ls int64
	}
	var rows []row
	for name, s := range t.senders {
		m, a := s.window(t, D)
		if m == 0 {
			continue
		}
		var ans *AutomaticSenderAnswers
		if m >= t.cfg.MinMessages && float64(a) >= t.cfg.MinCommandShare*float64(m) {
			if askers, capped := s.askerCount(t, D); askers >= t.cfg.MinAskers {
				ans = s.answersView(t, D, m, a, askers, capped)
			}
		}
		if ans == nil && !steady[name] {
			continue
		}
		r := s.rowView(t, D, out)
		r.Answers = ans
		rows = append(rows, row{r, s.lastT})
	}
	for name := range steady {
		if s := t.senders[name]; s == nil || s.lastT == 0 || !slices.ContainsFunc(s.stamp, func(d int32) bool { return d > D-t.w && d <= D }) {
			rows = append(rows, row{r: emptyRow(name, out)})
		}
	}
	slices.SortFunc(rows, func(a, b row) int {
		if a.r.Messages != b.r.Messages {
			return b.r.Messages - a.r.Messages
		}
		return strings.Compare(a.r.Name, b.r.Name)
	})
	out.rows = make([]AutomaticSenderRow, len(rows))
	out.lastSeen = make([]int64, len(rows))
	for i := range rows {
		out.rows[i], out.lastSeen[i] = rows[i].r, rows[i].ls
	}
	return out
}

func emptyRow(name string, out *rbSnapshot) AutomaticSenderRow {
	r := AutomaticSenderRow{Name: name, Channels: []AutomaticSenderChannel{}, PerDay: make([]AutomaticSenderDay, len(out.days)),
		SamplePackets: []string{}, dayRelayNs: make([]int64, len(out.days))}
	for k, d := range out.days {
		r.PerDay[k] = AutomaticSenderDay{Date: rbDate(d), All: out.readable[k]}
	}
	return r
}

func rbDate(d int32) string {
	return time.Unix(int64(d)*86400, 0).UTC().Format("2006-01-02")
}

func (s *rbSender) askerCount(t *rbTracker, D int32) (int, bool) {
	if s.capDay > D-t.w && s.capDay <= D {
		return t.cfg.Limits.MaxAskers, true
	}
	n := 0
	for _, a := range s.askers {
		if a.day > D-t.w && a.day <= D {
			n++
		}
	}
	return n, false
}

func (s *rbSender) rowView(t *rbTracker, D int32, out *rbSnapshot) AutomaticSenderRow {
	r := emptyRow(s.name, out)
	r.LastSeen = asTime(s.lastT)
	var air, relay int64
	for k, d := range out.days {
		i := int(d % t.w)
		if s.stamp[i] != d {
			continue
		}
		r.Messages += int(s.msgs[i])
		r.PerDay[k].Listed = int(s.msgs[i])
		air += s.air[i]
		relay += s.rep[i]
		r.dayRelayNs[k] = s.rep[i]
		for h := 0; h < 24; h++ {
			r.PerHour[h] += int(s.hours[i*24+h])
		}
	}
	r.AirtimeMs = air / 1000
	r.RelayAirtimeMs = relay / int64(time.Millisecond)
	for _, c := range s.chans {
		n := s.daysSum(t, c.days, D)
		if n == 0 {
			continue
		}
		bc := AutomaticSenderChannel{Hash: asHashHex(c.key.hash), Name: c.key.name, Messages: n}
		if ch := t.chans[c.key]; ch != nil {
			all := 0
			for i, d := range ch.stamp {
				if d > D-t.w && d <= D {
					all += int(ch.msgs[i])
				}
			}
			if all > 0 {
				bc.ShareOfChannel = float64(n) / float64(all)
			}
		}
		r.Channels = append(r.Channels, bc)
	}
	slices.SortFunc(r.Channels, func(a, b AutomaticSenderChannel) int {
		if a.Messages != b.Messages {
			return b.Messages - a.Messages
		}
		return strings.Compare(a.Hash+a.Name, b.Hash+b.Name)
	})
	r.SamplePackets = make([]string, 0, len(s.samples))
	for k := len(s.samples) - 1; k >= 0; k-- {
		r.SamplePackets = append(r.SamplePackets, s.samples[(s.sHead+k)%len(s.samples)])
	}
	return r
}

func (s *rbSender) answersView(t *rbTracker, D int32, m, a, askers int, capped bool) *AutomaticSenderAnswers {
	v := &AutomaticSenderAnswers{Askers: askers, AskersCapped: capped, CommandShare: float64(a) / float64(m),
		Histogram: make([]int, t.nb), Starts: []AutomaticSenderStart{}}
	total := 0
	for i := range s.stamp {
		if !s.live(t, i, D) {
			continue
		}
		for b := 0; b < t.nb; b++ {
			v.Histogram[b] += int(s.hist[i*t.nb+b])
			total += int(s.hist[i*t.nb+b])
		}
	}
	v.MedianSec = rbQuantile(v.Histogram, total, 0.5)
	v.P90Sec = rbQuantile(v.Histogram, total, 0.9)
	for j := range s.starts {
		if n := s.daysSum(t, s.starts[j].days, D); n > 0 {
			v.Starts = append(v.Starts, AutomaticSenderStart{Command: s.starts[j].token(), Count: n})
		}
	}
	slices.SortFunc(v.Starts, func(a, b AutomaticSenderStart) int {
		if a.Count != b.Count {
			return b.Count - a.Count
		}
		return strings.Compare(a.Command, b.Command)
	})
	if len(v.Starts) > rbStartsServed {
		v.Starts = v.Starts[:rbStartsServed]
	}
	return v
}

// rbQuantile reads quantile q from 5 s buckets, linear within a bucket,
// rounded to 0.1 s.
func rbQuantile(h []int, total int, q float64) float64 {
	if total == 0 {
		return 0
	}
	want := q * float64(total)
	cum := 0.0
	w := rbHistBucket.Seconds()
	for b, n := range h {
		if n > 0 && cum+float64(n) >= want {
			v := (float64(b) + (want-cum)/float64(n)) * w
			return float64(int64(v*10+0.5)) / 10
		}
		cum += float64(n)
	}
	return float64(len(h)) * w
}
