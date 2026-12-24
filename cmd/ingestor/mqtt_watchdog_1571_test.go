package main

import (
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// #1571 point 1: a message between two reconnects. Every reconnect that
// follows a message re-stamps StartedAt, not only the first reconnect the
// source ever sees. Otherwise the stall rule keeps timing from a reconnect
// that a later message has already answered, and a healthy, quiet source on
// a broker that drops the connection often is reported as stalled.

func newSource1571(t *testing.T, tag string, t0 time.Time) *SourceLivenessState {
	t.Helper()
	s := &SourceLivenessState{
		Tag:           tag,
		Broker:        "tcp://flappy:1883",
		IsConnectedFn: func() bool { return true },
	}
	atomic.StoreInt64(&s.FirstConnectedAt, t0.Unix())
	atomic.StoreInt64(&s.StartedAt, t0.Unix())
	return s
}

func TestMQTTStallWatchdog_MessageBetweenReconnectsRestampsStart_1571(t *testing.T) {
	t0 := time.Unix(time.Now().Unix(), 0) // whole seconds, like the stored clocks
	s := newSource1571(t, "quiet-between-reconnects", t0)

	s.MarkMessage(t0.Add(time.Minute))
	first := t0.Add(10 * time.Minute)
	s.MarkReconnected(first)
	between := first.Add(3 * time.Minute)
	s.MarkMessage(between)
	second := first.Add(6 * time.Minute) // more than threshold after the first
	s.MarkReconnected(second)

	if got := atomic.LoadInt64(&s.StartedAt); got != second.Unix() {
		t.Fatalf("StartedAt = %d, want the second reconnect %d: a message came after the first", got, second.Unix())
	}
	if got := atomic.LoadInt64(&s.LastMessageBeforeReconnectUnix); got != between.Unix() {
		t.Fatalf("LastMessageBeforeReconnectUnix = %d, want the message between the reconnects %d", got, between.Unix())
	}
	if msg, kind := checkSourceLiveness(s, quietSourceThreshold, second.Add(time.Minute)); kind != LivenessOK {
		t.Fatalf("one minute after a reconnect that follows a message, the source must be quiet; got kind=%v msg=%q", kind, msg)
	}
	msg, kind := checkSourceLiveness(s, quietSourceThreshold, second.Add(quietSourceThreshold+30*time.Second))
	if kind != LivenessStalled {
		t.Fatalf("past threshold after the second reconnect with no new message, the source must be stalled; got kind=%v msg=%q", kind, msg)
	}
	// Silent since the message between the reconnects: 3m + 5m30s.
	if !strings.Contains(msg, "for 8m30s") || !strings.Contains(msg, "5m30s since reconnect") {
		t.Errorf("stall text must time the silence from the message between the reconnects and name the second reconnect; got %q", msg)
	}
}

// The shape from the review of #1555: a quiet source that sends every 3
// minutes, a broker that drops the connection every 2 minutes and reconnects
// at once, a 5 minute threshold, and a watchdog tick every 30 s for 24 h.
// The longest silence after a reconnect is under 4 minutes, so no tick may
// see a stall.
func TestMQTTStallWatchdog_QuietSourceOnFlappingBrokerNeverStalls_1571(t *testing.T) {
	t0 := time.Unix(time.Now().Unix(), 0) // whole seconds, like the stored clocks
	s := newSource1571(t, "quiet-on-flappy-broker", t0)

	var stalls int
	var first string
	for sec := 0; sec <= 24*60*60; sec++ {
		now := t0.Add(time.Duration(sec) * time.Second)
		if sec%180 == 60 {
			s.MarkMessage(now)
		}
		if sec > 0 && sec%120 == 0 {
			s.MarkReconnected(now)
		}
		if sec%30 == 0 {
			if msg, kind := checkSourceLiveness(s, quietSourceThreshold, now); kind != LivenessOK {
				if stalls == 0 {
					first = msg
				}
				stalls++
			}
		}
	}
	if stalls != 0 {
		t.Fatalf("%d of 2881 ticks reported a healthy quiet source on a flapping broker; first: %q", stalls, first)
	}
}

// #1571 point 3: MarkMessage racing MarkReconnected. A message that lands
// while the reconnect runs must not be lost: afterwards it is either still in
// the message clock, or the reconnect kept it as the last message before the
// reconnect and re-stamped StartedAt. The compare-and-swap in MarkReconnected
// gives this; a plain store of 0 can clear the message after the history was
// taken from the message before it.
func TestMQTTStallWatchdog_MessageDuringReconnectIsNotLost_1571(t *testing.T) {
	const trials = 50000
	t0 := time.Unix(time.Now().Unix(), 0) // whole seconds, like the stored clocks
	old, fresh, reconnect := t0.Add(time.Minute), t0.Add(2*time.Minute), t0.Add(3*time.Minute)

	var lost atomic.Int64
	for i := 0; i < trials; i++ {
		s := newSource1571(t, "message-during-reconnect", t0)
		s.MarkMessage(old)

		var start atomic.Bool
		var wg sync.WaitGroup
		wg.Add(1)
		go func() {
			defer wg.Done()
			for !start.Load() {
			}
			s.MarkMessage(fresh)
		}()
		start.Store(true)
		s.MarkReconnected(reconnect)
		wg.Wait()

		last := atomic.LoadInt64(&s.LastMessageUnix)
		before := atomic.LoadInt64(&s.LastMessageBeforeReconnectUnix)
		kept := last == fresh.Unix() ||
			(last == 0 && before == fresh.Unix() && atomic.LoadInt64(&s.StartedAt) == reconnect.Unix())
		if !kept {
			lost.Add(1)
		}
	}
	if n := lost.Load(); n != 0 {
		t.Fatalf("%d of %d messages that raced a reconnect were lost", n, trials)
	}
}

// #1571 point 3: the order of the stores in MarkReconnected. StartedAt is
// stored before LastMessageBeforeReconnectUnix, and checkSourceLiveness reads
// them in the opposite order, so a reader that sees a newly kept message time
// also sees the StartedAt of that reconnect, which is later than the message.
// With the stores the other way round a reader can pair the new message time
// with the previous reconnect's StartedAt, and time the stall rule from a
// reconnect that the message already answered.
func TestMQTTStallWatchdog_ReconnectStoresStartBeforeHistory_1571(t *testing.T) {
	const cycles = 200000
	t0 := time.Unix(time.Now().Unix(), 0) // whole seconds, like the stored clocks
	s := newSource1571(t, "store-order", t0)

	var stop atomic.Bool
	var torn, reads atomic.Int64
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		for !stop.Load() {
			// Same load order as checkSourceLiveness.
			before := atomic.LoadInt64(&s.LastMessageBeforeReconnectUnix)
			started := atomic.LoadInt64(&s.StartedAt)
			reads.Add(1)
			if before != 0 && started <= before {
				torn.Add(1)
			}
		}
	}()
	for i := 1; i <= cycles; i++ {
		msg := t0.Add(time.Duration(2*i) * time.Second)
		s.MarkMessage(msg)
		s.MarkReconnected(msg.Add(time.Second))
	}
	stop.Store(true)
	wg.Wait()

	if n := torn.Load(); n != 0 {
		t.Fatalf("%d of %d reads saw a kept message time with an older StartedAt", n, reads.Load())
	}
}

// #1571 N1: the reader side of the store order. checkSourceLiveness must load
// LastMessageBeforeReconnectUnix before StartedAt; MarkReconnected stores them
// in the opposite order. The hook runs a whole message and reconnect between
// the two loads, the window a concurrent reconnect can hit. With the loads in
// the right order the tick pairs the old kept message with the new reconnect
// and stays quiet. With the loads swapped it pairs the old reconnect with the
// new message and reports a stall for a source that sent a message a minute
// before its latest reconnect.
func TestMQTTStallWatchdog_LivenessLoadsHistoryBeforeStart_1571(t *testing.T) {
	t0 := time.Unix(time.Now().Unix(), 0) // whole seconds, like the stored clocks
	s := newSource1571(t, "load-order", t0)
	s.MarkMessage(t0)
	s.MarkReconnected(t0.Add(10 * time.Minute)) // StartedAt: t0+10m
	message, reconnect := t0.Add(16*time.Minute), t0.Add(17*time.Minute)
	tick := t0.Add(18 * time.Minute) // 8m after the old reconnect, 1m after the new one

	ran := false
	hook := func(hooked *SourceLivenessState) {
		if hooked != s || ran {
			return
		}
		ran = true
		s.MarkMessage(message)
		s.MarkReconnected(reconnect)
	}
	livenessBetweenClockLoadsHook.Store(&hook)
	t.Cleanup(func() { livenessBetweenClockLoadsHook.Store(nil) })

	msg, kind := checkSourceLiveness(s, quietSourceThreshold, tick)
	if !ran {
		t.Fatal("the hook did not run between the clock loads; the test proves nothing")
	}
	if kind != LivenessOK {
		t.Fatalf("a tick that overlaps a message and a reconnect must time the stall rule from the new reconnect (1m ago), not the old one; got kind=%v msg=%q", kind, msg)
	}
}
