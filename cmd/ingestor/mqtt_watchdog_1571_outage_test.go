package main

import (
	"errors"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	mqtt "github.com/eclipse/paho.mqtt.golang"
)

// #1571 point 2: an outage is not silence. paho keeps IsConnected() true
// for its whole auto-reconnect, so the watchdog also asks whether a
// connection is open (IsConnectionOpenFn) and does not time the silence
// while paho retries (LivenessReconnecting). After the reconnect the time
// the source was disconnected still does not count: MarkReconnected moves
// StartedAt forward by the length of the outage (stamped by
// MarkDisconnected), so the stall rule alarms after threshold of connected
// silence in total.
//
// The clocks are passed in explicitly (a fake clock), so the tests do not
// depend on when they run. The real-paho tests are in
// mqtt_watchdog_1571_paho_test.go.

// newRetryingSource1571 is a source with paho's semantics: IsConnected()
// always true, the connection open or not as the returned flag says.
func newRetryingSource1571(t *testing.T, tag string, t0 time.Time) (*SourceLivenessState, *atomic.Bool) {
	t.Helper()
	s := newSource1571(t, tag, t0)
	open := &atomic.Bool{}
	open.Store(true)
	s.IsConnectionOpenFn = open.Load
	return s, open
}

// outageAround1571 gives a source a message, a first reconnect, then an
// outage of the given length that ends in a second reconnect, and returns
// both reconnect times.
func outageAround1571(s *SourceLivenessState, t0 time.Time, outage time.Duration) (first, second time.Time) {
	s.MarkMessage(t0.Add(time.Minute))
	first = t0.Add(10 * time.Minute)
	s.MarkReconnected(first)
	lost := first.Add(time.Minute)
	s.MarkDisconnected(lost)
	second = lost.Add(outage)
	s.MarkReconnected(second)
	return first, second
}

func TestMQTTStallWatchdog_OutageTimeIsNotSilence_1571(t *testing.T) {
	t0 := time.Unix(time.Now().Unix(), 0) // whole seconds, like the stored clocks
	s := newSource1571(t, "long-outage", t0)
	first, second := outageAround1571(s, t0, 20*time.Minute)

	if got, want := atomic.LoadInt64(&s.StartedAt), first.Add(20*time.Minute).Unix(); got != want {
		t.Fatalf("StartedAt = %d, want the first reconnect moved by the 20 min outage %d", got, want)
	}
	if got := atomic.LoadInt64(&s.LastMessageBeforeReconnectUnix); got != t0.Add(time.Minute).Unix() {
		t.Fatalf("LastMessageBeforeReconnectUnix = %d, want the last real message %d: the outage must not change it", got, t0.Add(time.Minute).Unix())
	}
	if got := atomic.LoadInt64(&s.OutageStartUnix); got != 0 {
		t.Fatalf("OutageStartUnix = %d after the reconnect, want 0: the outage is over", got)
	}
	// Connected 1 min before the loss and 3m30s after it: quiet.
	if msg, kind := checkSourceLiveness(s, quietSourceThreshold, second.Add(3*time.Minute+30*time.Second)); kind != LivenessOK {
		t.Fatalf("connected and silent for 4m30s in total the source must be quiet; got kind=%v msg=%q", kind, msg)
	}
	// Connected and silent for 5m30s in total: a real stall.
	msg, kind := checkSourceLiveness(s, quietSourceThreshold, second.Add(4*time.Minute+30*time.Second))
	if kind != LivenessStalled {
		t.Fatalf("connected and silent past threshold in total, the source must be stalled; got kind=%v msg=%q", kind, msg)
	}
	// Real silence: 1m..31m is 30m, plus 4m30s.
	if !strings.Contains(msg, "for 34m30s") || !strings.Contains(msg, "5m30s since reconnect, outages not counted") {
		t.Errorf("stall text must keep the real silence and the connected time; got %q", msg)
	}
}

// The shift is exactly the outage, short or long; a reconnect with no stamp,
// a clock that went backwards, or a message before the reconnect does not
// shift; the shift never moves StartedAt past now.
func TestMQTTStallWatchdog_OutageShiftBounds_1571(t *testing.T) {
	t0 := time.Unix(time.Now().Unix(), 0)

	s := newSource1571(t, "short-outage", t0)
	first, second := outageAround1571(s, t0, 10*time.Second)
	if got, want := atomic.LoadInt64(&s.StartedAt), first.Add(10*time.Second).Unix(); got != want {
		t.Errorf("10 s outage: StartedAt = %d, want %d", got, want)
	}
	// A broker that drops and re-accepts at once does not postpone the alarm.
	if _, kind := checkSourceLiveness(s, quietSourceThreshold, second.Add(4*time.Minute+30*time.Second)); kind != LivenessStalled {
		t.Errorf("1 min + 4m30s connected and silent after a 10 s outage must be stalled; got kind=%v", kind)
	}

	s = newSource1571(t, "no-outage-stamp", t0)
	s.MarkMessage(t0.Add(time.Minute))
	first = t0.Add(10 * time.Minute)
	s.MarkReconnected(first)
	s.MarkReconnected(first.Add(time.Hour))
	if got := atomic.LoadInt64(&s.StartedAt); got != first.Unix() {
		t.Errorf("reconnect without an outage stamp: StartedAt = %d, want the first reconnect %d", got, first.Unix())
	}

	s = newSource1571(t, "clock-backwards", t0)
	s.MarkMessage(t0.Add(time.Minute))
	first = t0.Add(10 * time.Minute)
	s.MarkReconnected(first)
	s.MarkDisconnected(first.Add(5 * time.Minute))
	s.MarkReconnected(first.Add(time.Minute)) // earlier than the loss
	if got := atomic.LoadInt64(&s.StartedAt); got != first.Unix() {
		t.Errorf("reconnect before the loss: StartedAt = %d, want unchanged %d", got, first.Unix())
	}
	if got := atomic.LoadInt64(&s.OutageStartUnix); got != 0 {
		t.Errorf("reconnect before the loss: OutageStartUnix = %d, want cleared", got)
	}

	s = newSource1571(t, "capped-at-now", t0)
	s.MarkMessage(t0.Add(time.Minute))
	first = t0.Add(10 * time.Minute)
	s.MarkReconnected(first)
	atomic.StoreInt64(&s.OutageStartUnix, first.Add(-10*time.Minute).Unix()) // a stamp older than StartedAt
	s.MarkReconnected(first.Add(time.Minute))
	if got, want := atomic.LoadInt64(&s.StartedAt), first.Add(time.Minute).Unix(); got != want {
		t.Errorf("shift past now: StartedAt = %d, want now %d", got, want)
	}

	s = newSource1571(t, "message-before-reconnect", t0)
	s.MarkMessage(t0.Add(time.Minute))
	s.MarkDisconnected(t0.Add(2 * time.Minute))
	at := t0.Add(30 * time.Minute)
	s.MarkReconnected(at)
	if got := atomic.LoadInt64(&s.StartedAt); got != at.Unix() {
		t.Errorf("message before the reconnect: StartedAt = %d, want the reconnect %d", got, at.Unix())
	}
	if got := atomic.LoadInt64(&s.OutageStartUnix); got != 0 {
		t.Errorf("message before the reconnect: OutageStartUnix = %d, want cleared", got)
	}
}

// The outage starts at the first loss: a later stamp (a forced reconnect of
// a source that is already down) must not shorten it.
func TestMQTTStallWatchdog_OutageKeepsFirstLoss_1571(t *testing.T) {
	t0 := time.Unix(time.Now().Unix(), 0)
	s := newSource1571(t, "outage-first-loss", t0)
	s.MarkMessage(t0.Add(time.Minute))
	first := t0.Add(10 * time.Minute)
	s.MarkReconnected(first)
	lost := first.Add(time.Minute)
	s.MarkDisconnected(lost)
	s.MarkDisconnected(lost.Add(4 * time.Minute))
	if got := atomic.LoadInt64(&s.OutageStartUnix); got != lost.Unix() {
		t.Fatalf("OutageStartUnix = %d, want the first loss %d", got, lost.Unix())
	}
	s.MarkReconnected(lost.Add(10 * time.Minute))
	if got, want := atomic.LoadInt64(&s.StartedAt), first.Add(10*time.Minute).Unix(); got != want {
		t.Fatalf("StartedAt = %d, want %d: the outage counts from the first loss", got, want)
	}
}

// While paho retries (IsConnected true, connection not open) no silence is
// timed: not after a message, not after a reconnect. The cold-start rule and
// paho having given up (IsConnected false) are unchanged.
func TestMQTTStallWatchdog_RetryingIsNotTimed_1571(t *testing.T) {
	t0 := time.Unix(time.Now().Unix(), 0)
	late := t0.Add(time.Hour)

	s, open := newRetryingSource1571(t, "retrying-after-message", t0)
	s.MarkMessage(t0.Add(time.Minute))
	open.Store(false)
	if msg, kind := checkSourceLiveness(s, quietSourceThreshold, late); kind != LivenessReconnecting {
		t.Errorf("retrying with a message before the loss: kind=%v msg=%q, want LivenessReconnecting", kind, msg)
	}
	open.Store(true)
	if _, kind := checkSourceLiveness(s, quietSourceThreshold, late); kind != LivenessStalled {
		t.Errorf("connection open and silent for an hour must still be stalled; got kind=%v", kind)
	}

	s, open = newRetryingSource1571(t, "retrying-after-reconnect", t0)
	s.MarkMessage(t0.Add(time.Minute))
	s.MarkReconnected(t0.Add(2 * time.Minute))
	open.Store(false)
	if msg, kind := checkSourceLiveness(s, quietSourceThreshold, late); kind != LivenessReconnecting {
		t.Errorf("retrying after a reconnect: kind=%v msg=%q, want LivenessReconnecting", kind, msg)
	}

	s, open = newRetryingSource1571(t, "retrying-cold-start", t0)
	open.Store(false)
	if _, kind := checkSourceLiveness(s, quietSourceThreshold, late); kind != LivenessNeverReceived {
		t.Errorf("the cold-start rule is unchanged while paho retries; got kind=%v", kind)
	}

	s, open = newRetryingSource1571(t, "gave-up", t0)
	s.MarkMessage(t0.Add(time.Minute))
	open.Store(false)
	s.IsConnectedFn = func() bool { return false }
	if _, kind := checkSourceLiveness(s, quietSourceThreshold, late); kind != LivenessDisconnected {
		t.Errorf("paho gave up: kind=%v, want LivenessDisconnected", kind)
	}
}

// retryingSim is a watchdogSim whose source has paho's semantics:
// IsConnected() stays true, the connection is open or not.
func retryingSim1571(tag string, t0 time.Time) (*watchdogSim, *atomic.Bool) {
	w := newWatchdogSim(tag, t0)
	open := &atomic.Bool{}
	open.Store(true)
	w.s.IsConnectionOpenFn = open.Load
	return w, open
}

// The issue's shape through the real per-source watchdog tick: a quiet,
// healthy source that sends every 3 min, a reconnect, a loss 1 min later,
// a 20 min outage that paho retries by itself, and messages again every
// 3 min after the reconnect that ends it. No message comes between the two
// reconnects. No tick may log a stall or force a reconnect.
func TestMQTTStallWatchdog_LongOutageLogsNoFalseStall_1571(t *testing.T) {
	t0 := time.Unix(time.Now().Unix(), 0)
	w, open := retryingSim1571("quiet-long-outage", t0)

	first := t0.Add(8 * time.Minute)
	lost := first.Add(time.Minute)
	second := lost.Add(20 * time.Minute)
	for at := t0; !at.After(second.Add(30 * time.Minute)); at = at.Add(30 * time.Second) {
		switch {
		case at.Equal(first):
			w.s.MarkReconnected(first)
		case at.Equal(lost):
			open.Store(false)
			w.s.MarkDisconnected(lost)
		case at.Equal(second):
			open.Store(true)
			w.s.MarkReconnected(second)
		}
		if m := at.Sub(t0); m%(3*time.Minute) == time.Minute && (at.Before(first) || at.After(second)) {
			w.s.MarkMessage(at)
		}
		w.tick(at.Add(15 * time.Second))
	}

	if edges := w.stallEdges(); len(edges) != 0 {
		t.Errorf("a quiet source after a long outage must not get a stall WARN; got %d\n%s", len(edges), w.summary())
	}
	if forced := w.matching("WATCHDOG forcing reconnect"); len(forced) != 0 {
		t.Errorf("a quiet source after a long outage must not be force-reconnected; got %d\n%s", len(forced), w.summary())
	}
}

// It must not hide a real stall: a broker whose outages each last longer
// than the threshold, with the source connected and silent for 10 min
// between them, still gets the stall WARN within threshold plus one tick of
// the first reconnect, and exactly once.
func TestMQTTStallWatchdog_SilentBetweenLongOutagesIsAlarmed_1571(t *testing.T) {
	t0 := time.Unix(time.Now().Unix(), 0)
	w, open := retryingSim1571("silent-between-long-outages", t0)
	w.s.MarkMessage(t0)

	// Cycle of 16 min: lost at +1m, back at +7m (6 min outage), connected
	// until the next loss at +17m.
	var firstReconnect time.Time
	for sec := 30; sec <= 3*60*60; sec += 30 {
		at := t0.Add(time.Duration(sec) * time.Second)
		switch (sec - 60) % (16 * 60) {
		case 0:
			open.Store(false)
			w.s.MarkDisconnected(at)
		case 6 * 60:
			open.Store(true)
			w.s.MarkReconnected(at)
			if firstReconnect.IsZero() {
				firstReconnect = at
			}
		}
		w.tick(at.Add(15 * time.Second))
	}

	edges := w.stallEdges()
	if len(edges) != 1 {
		t.Fatalf("a silent source between long outages must get exactly one stall WARN in 3 h; got %d\n%s", len(edges), w.summary())
	}
	if latest := firstReconnect.Add(quietSourceThreshold + 30*time.Second); edges[0].at.After(latest) {
		t.Errorf("the stall WARN must come by %s; got %s\n%s", latest.Format("15:04:05"), edges[0].at.Format("15:04:05"), w.summary())
	}
}

// Review finding 3: a source that is up 4 min and down 6 min in a loop and
// never sends is still alarmed once. Each connected window is under the
// threshold and each outage under the #1749 escalation; the connected
// silence adds up across the outages.
func TestMQTTStallWatchdog_UpFourDownSixIsAlarmed_1571(t *testing.T) {
	run := func(t *testing.T, withHistory bool) *watchdogSim {
		t0 := time.Unix(time.Now().Unix(), 0)
		w, open := retryingSim1571("up4-down6", t0)
		if withHistory {
			w.s.MarkMessage(t0)
		}
		// Cycle of 10 min from t0: connected until +4m, lost at +4m, back at
		// +10m.
		for sec := 30; sec <= 3*60*60; sec += 30 {
			at := t0.Add(time.Duration(sec) * time.Second)
			switch sec % (10 * 60) {
			case 4 * 60:
				open.Store(false)
				w.s.MarkDisconnected(at)
			case 0:
				open.Store(true)
				w.s.MarkReconnected(at)
			}
			w.tick(at.Add(15 * time.Second))
		}
		if n := len(w.matching("ESCALATION")); n != 0 {
			t.Errorf("6 min outages that paho retries must not escalate; got %d\n%s", n, w.summary())
		}
		return w
	}

	t.Run("with message history", func(t *testing.T) {
		w := run(t, true)
		edges := w.stallEdges()
		if len(edges) != 1 {
			t.Fatalf("up 4 min / down 6 min, never sending again: want exactly one stall WARN in 3 h; got %d\n%s", len(edges), w.summary())
		}
		// First reconnect after the message at +10m, connected 4 min, then
		// the next window from +20m: 1 min more makes threshold, plus a tick.
		t0 := time.Unix(atomic.LoadInt64(&w.s.FirstConnectedAt), 0)
		if latest := t0.Add(21*time.Minute + 45*time.Second); edges[0].at.After(latest) {
			t.Errorf("the stall WARN must come by %s; got %s\n%s", latest.Format("15:04:05"), edges[0].at.Format("15:04:05"), w.summary())
		}
	})
	t.Run("never sent", func(t *testing.T) {
		w := run(t, false)
		edges := 0
		for _, l := range w.matching("NEVER received") {
			if !strings.Contains(l.text, "heartbeat") {
				edges++
			}
		}
		if edges != 1 {
			t.Errorf("a source that never sends must get exactly one NEVER received WARN in 3 h (heartbeats aside); got %d\n%s", edges, w.summary())
		}
		if n := len(w.stallEdges()); n != 0 {
			t.Errorf("no stall WARN for a source with no message history; got %d\n%s", n, w.summary())
		}
	})
}

// #1749 interplay: while paho retries by itself (an attempt every 30 s) the
// watchdog neither escalates nor forces a reconnect, however long the outage
// (master forced one at the false stall edge and one per hourly heartbeat).
// It logs the reconnect-limit WARN once and its hourly heartbeat. When paho
// has given up (IsConnected false) the escalation still forces a reconnect.
func TestMQTTStallWatchdog_RetryingOutageDoesNotEscalate_1571(t *testing.T) {
	t0 := time.Unix(time.Now().Unix(), 0)
	w, open := retryingSim1571("retrying-two-hours", t0)
	w.s.MarkMessage(t0)
	open.Store(false)
	w.s.MarkDisconnected(t0.Add(30 * time.Second))
	for sec := 60; sec <= 2*60*60; sec += 60 {
		atomic.AddInt64(&w.s.AttemptCount, 2)
		w.tick(t0.Add(time.Duration(sec) * time.Second))
	}
	for _, line := range []string{"ESCALATION", "WATCHDOG forcing reconnect", "no messages received for"} {
		if n := len(w.matching(line)); n != 0 {
			t.Errorf("a 2 h outage that paho retries must log no %q; got %d\n%s", line, n, w.summary())
		}
	}
	if n, hb := len(w.matching("no open connection to")), len(w.matching("heartbeat: still reconnecting")); n != 2 || hb != 1 {
		t.Errorf("a 2 h outage that paho retries must log the reconnect-limit WARN and one heartbeat; got %d lines, %d heartbeats\n%s", n, hb, w.summary())
	}

	w, open = retryingSim1571("gave-up-two-hours", t0)
	w.s.MarkMessage(t0)
	open.Store(false)
	w.s.IsConnectedFn = func() bool { return false }
	for sec := 60; sec <= 2*60*60; sec += 60 {
		w.tick(t0.Add(time.Duration(sec) * time.Second))
	}
	if n := len(w.matching("ESCALATION")); n == 0 {
		t.Errorf("paho gave up for 2 h: the #1749 escalation must still fire\n%s", w.summary())
	}
}

// Wiring: the connection-lost handler stamps the outage, and a stale
// notification for an older connection does not.
func TestMQTTConnectionLostStampsOutage_1571(t *testing.T) {
	setup := prepareMQTTSource(MQTTSource{Broker: "tcp://test.invalid:1883"}, t.Name())

	setup.opts.OnConnectionLost(&fakeClient{isConnectionOpen: true}, errors.New("stale"))
	if got := atomic.LoadInt64(&setup.liveness.OutageStartUnix); got != 0 {
		t.Fatalf("a stale notification while a newer connection is open stamped the outage: %d", got)
	}

	before := time.Now().Unix()
	setup.opts.OnConnectionLost(&fakeClient{}, errors.New("lost"))
	after := time.Now().Unix()
	if got := atomic.LoadInt64(&setup.liveness.OutageStartUnix); got < before || got > after {
		t.Fatalf("OutageStartUnix = %d, want the time of the loss in [%d, %d]", got, before, after)
	}
}

// Wiring: a forced reconnect drops the connection on purpose, which paho
// does not report as lost, so the watchdog's reconnect stamps the outage
// itself. attachClient also wires the connection-open check.
func TestMQTTForcedReconnectStampsOutage_1571(t *testing.T) {
	setup := prepareMQTTSource(MQTTSource{Broker: "tcp://test.invalid:1883"}, t.Name())
	c := &fakeClient{isConnectionOpen: true}
	setup.attachClient(c)
	if setup.liveness.IsConnectionOpenFn == nil || !setup.liveness.IsConnectionOpenFn() {
		t.Fatal("attachClient must wire IsConnectionOpenFn to the client's IsConnectionOpen")
	}
	before := time.Now().Unix()
	setup.liveness.ForceReconnectFn()
	after := time.Now().Unix()
	if !c.disconnectCalled || !c.connectCalled {
		t.Fatalf("forced reconnect must still drop and re-dial; calls %v", c.callOrder)
	}
	if got := atomic.LoadInt64(&setup.liveness.OutageStartUnix); got < before || got > after {
		t.Fatalf("OutageStartUnix = %d, want the time of the forced reconnect in [%d, %d]", got, before, after)
	}
}

// Wiring: the subscription-acknowledgement recovery also drops the
// connection on purpose and marks the source disconnected, so it stamps
// the outage too (OnConnect cleared any earlier stamp).
func TestMQTTSubscriptionRecoveryStampsOutage_1571(t *testing.T) {
	setup, c := fastSubscriptionSetup1363(t, nil)
	var reconnects atomic.Int64
	setup.reconnect = func(mqtt.Client) { reconnects.Add(1); c.open.Store(false) }
	c.results <- &delayedSUBACK1363{done: make(chan struct{})}
	before := time.Now().Unix()
	setup.opts.OnConnect(c)
	awaitSubscribe1363(t, c)
	awaitWorker1363(t, setup.subscriptions.done)
	after := time.Now().Unix()
	if reconnects.Load() != 1 {
		t.Fatalf("reconnects = %d, want 1", reconnects.Load())
	}
	if got := atomic.LoadInt64(&setup.liveness.OutageStartUnix); got < before || got > after {
		t.Fatalf("OutageStartUnix = %d, want the time of the recovery in [%d, %d]", got, before, after)
	}
}
