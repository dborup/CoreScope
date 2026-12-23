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
	// The last message came 2m before the reconnect: the source has been
	// silent for 7m30s, 5m30s of them since the reconnect.
	if !strings.Contains(msg, "for 7m30s") {
		t.Errorf("stall text must state the real silence since the last message (7m30s); got %q", msg)
	}
	if !strings.Contains(msg, "5m30s since reconnect") {
		t.Errorf("stall text must state the time since the reconnect (5m30s); got %q", msg)
	}
}

// A second reconnect with no message in between must not forget the
// messages from before the first one, and must not restart the stall
// clock: the silence is timed from the first reconnect after the last
// message, so a broker that keeps dropping the connection cannot postpone
// the alarm.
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
	msg, kind := checkSourceLiveness(s, quietSourceThreshold, first.Add(quietSourceThreshold+30*time.Second))
	if kind != LivenessStalled {
		t.Fatalf("past threshold after the FIRST reconnect since the last message, the source must be stalled even though a second reconnect came later; got kind=%v msg=%q", kind, msg)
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

// A watchdog tick runs concurrently with MarkReconnected. A checker spins
// until the reconnect has cleared the message clock and checks at once.
// Every check must be quiet: the history and the reconnect time must be
// stored before the clock is cleared. Without the race detector the window
// is rarely hit; with -race, an earlier version that stored the history
// after the clear gave hundreds of false alarms per 200,000 reconnects.
func TestMQTTStallWatchdog_ConcurrentTickDuringReconnect(t *testing.T) {
	const reconnects = 50000
	t0 := time.Unix(time.Now().Unix(), 0) // whole seconds, like the stored clocks
	reconnect := t0.Add(time.Hour)

	var wrong atomic.Int64
	var firstWrong atomic.Value
	for i := 0; i < reconnects; i++ {
		s := &SourceLivenessState{
			Tag:           "quiet-observer-race",
			Broker:        "tcp://quiet:1883",
			IsConnectedFn: func() bool { return true },
		}
		atomic.StoreInt64(&s.FirstConnectedAt, t0.Unix())
		atomic.StoreInt64(&s.StartedAt, t0.Unix())
		s.MarkMessage(reconnect.Add(-time.Minute))

		var wg sync.WaitGroup
		wg.Add(1)
		go func() {
			defer wg.Done()
			for atomic.LoadInt64(&s.LastMessageUnix) != 0 {
			}
			if msg, kind := checkSourceLiveness(s, quietSourceThreshold, reconnect.Add(time.Second)); kind != LivenessOK {
				if wrong.Add(1) == 1 {
					firstWrong.Store(msg)
				}
			}
		}()
		s.MarkReconnected(reconnect)
		wg.Wait()
	}
	if n := wrong.Load(); n != 0 {
		t.Fatalf("%d of %d ticks that raced a reconnect were not quiet; first: %q", n, reconnects, firstWrong.Load())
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

// watchdogSim steps one source through the real per-source watchdog tick
// (watchdogTickSource) on a simulated clock. A forced reconnect is followed
// 2 s later by MarkReconnected, as OnConnect does in production.
type watchdogSim struct {
	s     *SourceLivenessState
	mu    sync.Mutex
	now   time.Time
	lines []simLine
}

type simLine struct {
	at   time.Time
	text string
}

func newWatchdogSim(tag string, t0 time.Time) *watchdogSim {
	s := &SourceLivenessState{
		Tag:              tag,
		Broker:           "tcp://quiet:1883",
		IsConnectedFn:    func() bool { return true },
		ForceReconnectFn: func() {},
	}
	atomic.StoreInt64(&s.FirstConnectedAt, t0.Unix())
	atomic.StoreInt64(&s.StartedAt, t0.Unix())
	return &watchdogSim{s: s}
}

func (w *watchdogSim) emit(args ...any) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if len(args) > 0 {
		if str, ok := args[0].(string); ok {
			w.lines = append(w.lines, simLine{at: w.now, text: str})
		}
	}
}

func (w *watchdogSim) tick(now time.Time) {
	w.mu.Lock()
	w.now = now
	w.mu.Unlock()
	before := atomic.LoadInt64(&w.s.LastForceReconnectUnix)
	watchdogTickSource(w.s, quietSourceThreshold, now, w.emit)
	if atomic.LoadInt64(&w.s.LastForceReconnectUnix) != before {
		w.s.MarkReconnected(now.Add(2 * time.Second))
	}
}

// matching returns the logged lines that contain substr. The forced
// reconnect's own "reconnect attempt issued" line comes from a goroutine;
// no assertion counts it.
func (w *watchdogSim) matching(substr string) []simLine {
	w.mu.Lock()
	defer w.mu.Unlock()
	var out []simLine
	for _, l := range w.lines {
		if strings.Contains(l.text, substr) {
			out = append(out, l)
		}
	}
	return out
}

// stallEdges are the first-detection stall WARNs (heartbeats excluded).
func (w *watchdogSim) stallEdges() []simLine {
	var out []simLine
	for _, l := range w.matching("no messages received for") {
		if !strings.Contains(l.text, "heartbeat") {
			out = append(out, l)
		}
	}
	return out
}

func (w *watchdogSim) summary() string {
	w.mu.Lock()
	defer w.mu.Unlock()
	var b strings.Builder
	for _, l := range w.lines {
		b.WriteString(l.at.Format("15:04:05 "))
		b.WriteString(l.text)
		b.WriteString("\n")
	}
	return b.String()
}

// Probe A: a source with message history whose only observer goes offline
// for good. The forced reconnect after the stall edge must not start a
// loop of new stall edges and forced reconnects. Repeat forced reconnects
// follow the hourly heartbeat, as for a source without a reconnect, and
// nothing claims the source never received a message or recovered.
func TestMQTTStallWatchdog_DeadQuietSourceDoesNotLoopForcedReconnects(t *testing.T) {
	t0 := time.Unix(time.Now().Unix(), 0) // whole seconds, like the stored clocks
	w := newWatchdogSim("quiet-observer-dead", t0)
	w.s.MarkMessage(t0.Add(time.Minute))
	w.s.MarkMessage(t0.Add(60 * time.Minute))

	for m := 61; m <= 181; m++ {
		w.tick(t0.Add(time.Duration(m) * time.Minute))
	}

	edges := w.stallEdges()
	heartbeats := w.matching("WATCHDOG heartbeat")
	forced := w.matching("WATCHDOG forcing reconnect")
	if len(edges) != 1 {
		t.Errorf("a source that has gone silent for good must get exactly one stall WARN in 2 h; got %d\n%s", len(edges), w.summary())
	}
	if want := 1 + len(heartbeats); len(forced) != want || len(heartbeats) > 2 {
		t.Errorf("forced reconnects must follow the stall edge and the hourly heartbeat only (want %d, heartbeats %d); got %d\n%s", want, len(heartbeats), len(forced), w.summary())
	}
	if n := len(w.matching("NEVER")); n != 0 {
		t.Errorf("a source with message history must never get the NEVER alarm; got %d\n%s", n, w.summary())
	}
	if n := len(w.matching("recovered")); n != 0 {
		t.Errorf("no message arrived, so nothing may claim recovery; got %d\n%s", n, w.summary())
	}
}

// Probe D: a source with message history whose broker drops and
// re-accepts the connection every 2 min. It is connected at every tick and
// gets no message. The stall must be timed from the first reconnect after
// the last message, so the alarm comes threshold later instead of never,
// and the flapping must not re-fire the WARN on every reconnect.
func TestMQTTStallWatchdog_FlappingSourceWithHistoryIsAlarmed(t *testing.T) {
	t0 := time.Unix(time.Now().Unix(), 0) // whole seconds, like the stored clocks
	w := newWatchdogSim("quiet-observer-flapping", t0)
	lastMsg := t0.Add(60 * time.Minute)
	w.s.MarkMessage(lastMsg)
	firstReconnect := lastMsg.Add(2 * time.Minute)

	for m := 61; m <= 240; m++ {
		at := t0.Add(time.Duration(m) * time.Minute)
		if m%2 == 0 && !at.Before(firstReconnect) {
			w.s.MarkReconnected(at)
		}
		w.tick(at.Add(30 * time.Second))
	}

	edges := w.stallEdges()
	if len(edges) != 1 {
		t.Fatalf("a flapping source with history must get exactly one stall WARN in 3 h; got %d\n%s", len(edges), w.summary())
	}
	if latest := firstReconnect.Add(quietSourceThreshold + time.Minute); edges[0].at.After(latest) {
		t.Errorf("the stall WARN must come within threshold plus one tick of the first reconnect after the last message (by %s); got %s\n%s",
			latest.Format("15:04:05"), edges[0].at.Format("15:04:05"), w.summary())
	}
	if n := len(w.matching("NEVER")); n != 0 {
		t.Errorf("a source with message history must never get the NEVER alarm; got %d\n%s", n, w.summary())
	}
}

// Probe E: after a reconnect, the stall text must state how long the
// source has really been silent, not only the time since the reconnect.
func TestMQTTStallWatchdog_StallTextAfterReconnectStatesRealSilence(t *testing.T) {
	t0 := time.Unix(time.Now().Unix(), 0) // whole seconds, like the stored clocks
	w := newWatchdogSim("quiet-observer-text", t0)
	lastMsg := t0.Add(30 * time.Minute)
	w.s.MarkMessage(lastMsg)
	reconnect := lastMsg.Add(60 * time.Minute) // after an outage
	w.s.MarkReconnected(reconnect)

	msg, kind := checkSourceLiveness(w.s, quietSourceThreshold, reconnect.Add(6*time.Minute))
	if kind != LivenessStalled {
		t.Fatalf("6m after the reconnect with no message, the source must be stalled; got kind=%v msg=%q", kind, msg)
	}
	if !strings.Contains(msg, "no messages received for 1h6m0s") {
		t.Errorf("stall text must state the real silence (1h6m0s); got %q", msg)
	}
	if !strings.Contains(msg, "6m0s since reconnect") {
		t.Errorf("stall text must state the time since the reconnect (6m0s); got %q", msg)
	}
}

// The alert that a stall raised stays open across a reconnect until a
// message arrives: the quiet minutes right after the reconnect are not a
// recovery, and the first message after it is.
func TestMQTTStallWatchdog_RecoveredOnlyOnMessageAfterReconnect(t *testing.T) {
	t0 := time.Unix(time.Now().Unix(), 0) // whole seconds, like the stored clocks
	w := newWatchdogSim("quiet-observer-recovers", t0)
	lastMsg := t0.Add(60 * time.Minute)
	w.s.MarkMessage(lastMsg)

	// Stall edge at +5m, forced reconnect 2 s later, then quiet ticks
	// inside the grace after the reconnect.
	for m := 61; m <= 68; m++ {
		w.tick(t0.Add(time.Duration(m) * time.Minute))
	}
	if n := len(w.stallEdges()); n != 1 {
		t.Fatalf("setup: want one stall WARN before the reconnect grace; got %d\n%s", n, w.summary())
	}
	if n := len(w.matching("recovered")); n != 0 {
		t.Fatalf("quiet ticks after a reconnect are not a recovery; got %d recovered lines\n%s", n, w.summary())
	}

	msgAt := t0.Add(68*time.Minute + 30*time.Second)
	w.s.MarkMessage(msgAt)
	w.tick(t0.Add(69 * time.Minute))
	if n := len(w.matching("recovered")); n != 1 {
		t.Fatalf("the first message after the reconnect must close the alert with one recovered line; got %d\n%s", n, w.summary())
	}
}

// A reconnect re-arms the alert edge only if a message arrived after the
// alert. Without one, the incident continues and the alert stays.
func TestMQTTStallWatchdog_ReconnectRearmsAlertOnlyAfterMessage(t *testing.T) {
	t0 := time.Unix(time.Now().Unix(), 0) // whole seconds, like the stored clocks
	alert := t0.Add(65 * time.Minute)

	kept := newWatchdogSim("alert-kept", t0).s
	kept.MarkMessage(t0.Add(60 * time.Minute))
	atomic.StoreInt64(&kept.LastAlertUnix, alert.Unix())
	kept.MarkReconnected(alert.Add(time.Minute))
	if got := atomic.LoadInt64(&kept.LastAlertUnix); got != alert.Unix() {
		t.Errorf("with no message since the alert, a reconnect must keep it; got LastAlertUnix=%d want %d", got, alert.Unix())
	}

	rearmed := newWatchdogSim("alert-rearmed", t0).s
	rearmed.MarkMessage(t0.Add(60 * time.Minute))
	atomic.StoreInt64(&rearmed.LastAlertUnix, alert.Unix())
	rearmed.MarkMessage(alert.Add(30 * time.Second))
	rearmed.MarkReconnected(alert.Add(time.Minute))
	if got := atomic.LoadInt64(&rearmed.LastAlertUnix); got != 0 {
		t.Errorf("a message after the alert closed that incident, so a reconnect must re-arm the edge; got LastAlertUnix=%d", got)
	}
}
