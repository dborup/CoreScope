package main

import (
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// A reconnect clears LastMessageUnix so that a timestamp from before the
// outage cannot trip the stall rule. The cleared clock must not be read as
// a cold start. A source that received messages before the reconnect gets
// the ordinary stall rule, timed from the reconnect (StartedAt), and never
// the "NEVER received" alarm. That alarm stays for a source that has not
// received a single message since registration, however often it
// reconnects (the FirstConnectedAt rule, see
// TestMQTTStallWatchdog_ColdStartSurvivesBrokerFlap).
//
// The production shape: a broker restart 1h33m after the ingestor started,
// a reconnect within seconds, and a quiet observer that sends every few
// minutes. The first tick after the reconnect logged "has NEVER received a
// message in 1h33m4s" for a source that had received 83 messages.

const quietSourceThreshold = 5 * time.Minute

// newQuietSourceAfterReconnect registers a source that started at t0,
// received messages up to lastMsg and was reconnected at reconnect. The
// clocks are pinned so the test does not depend on when it runs.
func newQuietSourceAfterReconnect(t *testing.T, tag string, t0, lastMsg, reconnect time.Time) *SourceLivenessState {
	t.Helper()
	s := &SourceLivenessState{
		Tag:           tag,
		Broker:        "tcp://quiet:1883",
		IsConnectedFn: func() bool { return true },
	}
	atomic.StoreInt64(&s.FirstConnectedAt, t0.Unix())
	atomic.StoreInt64(&s.StartedAt, t0.Unix())
	if err := registerLivenessState(s); err != nil {
		t.Fatalf("setup: registerLivenessState: %v", err)
	}
	s.MarkMessage(t0.Add(time.Minute))
	s.MarkMessage(lastMsg)
	s.MarkReconnected(reconnect)
	return s
}

func TestMQTTStallWatchdog_ReconnectOfQuietSourceIsNotNeverReceived(t *testing.T) {
	defer snapshotAndResetRegistry(t)()

	t0 := time.Unix(time.Now().Unix(), 0) // whole seconds, like the stored clocks
	reconnect := t0.Add(93 * time.Minute)
	s := newQuietSourceAfterReconnect(t, "quiet-observer", t0, reconnect.Add(-2*time.Minute), reconnect)

	for _, after := range []time.Duration{time.Second, time.Minute, quietSourceThreshold - time.Second} {
		msg, kind := checkSourceLiveness(s, quietSourceThreshold, reconnect.Add(after))
		if kind != LivenessOK {
			t.Fatalf("%s after the reconnect of a source that has received messages, the watchdog must stay quiet until threshold; got kind=%v msg=%q", after, kind, msg)
		}
	}
}

func TestMQTTStallWatchdog_SilenceAfterReconnectIsStalledFromReconnect(t *testing.T) {
	defer snapshotAndResetRegistry(t)()

	t0 := time.Unix(time.Now().Unix(), 0) // whole seconds, like the stored clocks
	reconnect := t0.Add(93 * time.Minute)
	s := newQuietSourceAfterReconnect(t, "quiet-observer-stalls", t0, reconnect.Add(-2*time.Minute), reconnect)

	msg, kind := checkSourceLiveness(s, quietSourceThreshold, reconnect.Add(quietSourceThreshold+30*time.Second))
	if kind != LivenessStalled {
		t.Fatalf("past threshold after the reconnect with no new message, a source with earlier messages must be stalled; got kind=%v msg=%q", kind, msg)
	}
	if strings.Contains(msg, "NEVER") {
		t.Errorf("stall message must not claim the source never received a message; got %q", msg)
	}
	if !strings.Contains(msg, "for 5m30s") {
		t.Errorf("stall time must run from the reconnect (5m30s), not from registration; got %q", msg)
	}
}

// A second reconnect with no message in between must not forget the
// messages from before the first one.
func TestMQTTStallWatchdog_SecondReconnectKeepsMessageHistory(t *testing.T) {
	defer snapshotAndResetRegistry(t)()

	t0 := time.Unix(time.Now().Unix(), 0) // whole seconds, like the stored clocks
	first := t0.Add(93 * time.Minute)
	s := newQuietSourceAfterReconnect(t, "quiet-observer-twice", t0, first.Add(-2*time.Minute), first)
	second := first.Add(2 * time.Minute)
	s.MarkReconnected(second)

	if msg, kind := checkSourceLiveness(s, quietSourceThreshold, second.Add(time.Minute)); kind != LivenessOK {
		t.Fatalf("one minute after a second reconnect, a source with earlier messages must stay quiet; got kind=%v msg=%q", kind, msg)
	}
	msg, kind := checkSourceLiveness(s, quietSourceThreshold, second.Add(quietSourceThreshold+30*time.Second))
	if kind != LivenessStalled {
		t.Fatalf("past threshold after the second reconnect, the source must be stalled, not never-received; got kind=%v msg=%q", kind, msg)
	}
}

// The same case through the real watchdog loop: the tick after the
// reconnect must log nothing.
func TestMQTTStallWatchdog_LoopLogsNothingAfterReconnectOfQuietSource(t *testing.T) {
	defer snapshotAndResetRegistry(t)()

	t0 := time.Unix(time.Now().Unix(), 0) // whole seconds, like the stored clocks
	reconnect := t0.Add(93 * time.Minute)
	newQuietSourceAfterReconnect(t, "quiet-observer-loop", t0, reconnect.Add(-2*time.Minute), reconnect)

	var mu sync.Mutex
	var emits []string
	emit := func(args ...any) {
		mu.Lock()
		defer mu.Unlock()
		if len(args) > 0 {
			if str, ok := args[0].(string); ok {
				emits = append(emits, str)
			}
		}
	}
	tick, stop := startWatchdogTestLoop(t, quietSourceThreshold, emit)
	defer stop()

	sendTickOrFail(t, tick, reconnect.Add(time.Minute), time.Second, "tick after reconnect")
	// stop joins the loop, so every emit of that tick has landed.
	stop()

	mu.Lock()
	got := append([]string(nil), emits...)
	mu.Unlock()
	if len(got) != 0 {
		t.Fatalf("the tick after the reconnect of a quiet source must log nothing; got %q", got)
	}
}

// A source that has never received a message still gets the alarm after
// threshold from registration when it reconnects before every tick (the
// broker-flap shape of TestMQTTStallWatchdog_ColdStartSurvivesBrokerFlap,
// here with a check after each reconnect).
func TestMQTTStallWatchdog_NeverReceivedSurvivesReconnectBeforeEveryTick(t *testing.T) {
	defer snapshotAndResetRegistry(t)()

	t0 := time.Unix(time.Now().Unix(), 0) // whole seconds, like the stored clocks
	s := &SourceLivenessState{
		Tag:           "flap-every-tick",
		Broker:        "tcp://acl-denied:1883",
		IsConnectedFn: func() bool { return true },
	}
	atomic.StoreInt64(&s.FirstConnectedAt, t0.Unix())
	atomic.StoreInt64(&s.StartedAt, t0.Unix())
	if err := registerLivenessState(s); err != nil {
		t.Fatalf("setup: registerLivenessState: %v", err)
	}

	for i := 1; i <= 7; i++ {
		reconnect := t0.Add(time.Duration(i) * time.Minute)
		s.MarkReconnected(reconnect)
		now := reconnect.Add(30 * time.Second)
		want := LivenessOK
		if now.Sub(t0) >= quietSourceThreshold {
			want = LivenessNeverReceived
		}
		if msg, kind := checkSourceLiveness(s, quietSourceThreshold, now); kind != want {
			t.Fatalf("%s after registration (reconnect %d), a source with no message ever must give kind=%v; got kind=%v msg=%q", now.Sub(t0), i, want, kind, msg)
		}
	}
}
