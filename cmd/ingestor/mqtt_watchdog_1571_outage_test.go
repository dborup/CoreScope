package main

import (
	"errors"
	"os"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	mqtt "github.com/eclipse/paho.mqtt.golang"
)

// #1571 point 2: two reconnects around an outage longer than the stall
// threshold, with no message in between. The stall rule after a reconnect is
// timed from StartedAt, which only the first reconnect after a message
// re-stamps. An outage of at least the threshold re-stamps it too: the
// source could not send while it was disconnected, so the silence that
// counts starts again at the reconnect that ends the outage. Without that,
// the first tick after the second reconnect logs a false stall, forces a
// needless reconnect, and "since reconnect" names the first reconnect.
//
// The clocks are passed in explicitly (a fake clock), so the tests do not
// depend on when they run.

func newSource1571Outage(t *testing.T, tag string, t0 time.Time) *SourceLivenessState {
	t.Helper()
	s := newSource1571(t, tag, t0)
	s.StallThreshold = quietSourceThreshold
	return s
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

func TestMQTTStallWatchdog_LongOutageRestampsStart_1571(t *testing.T) {
	t0 := time.Unix(time.Now().Unix(), 0) // whole seconds, like the stored clocks
	s := newSource1571Outage(t, "long-outage", t0)
	_, second := outageAround1571(s, t0, 20*time.Minute)

	if got := atomic.LoadInt64(&s.StartedAt); got != second.Unix() {
		t.Fatalf("StartedAt = %d, want the reconnect that ended the outage %d", got, second.Unix())
	}
	if got := atomic.LoadInt64(&s.LastMessageBeforeReconnectUnix); got != t0.Add(time.Minute).Unix() {
		t.Fatalf("LastMessageBeforeReconnectUnix = %d, want the last real message %d: the outage must not change it", got, t0.Add(time.Minute).Unix())
	}
	if got := atomic.LoadInt64(&s.OutageStartUnix); got != 0 {
		t.Fatalf("OutageStartUnix = %d after the reconnect, want 0: the outage is over", got)
	}
	if msg, kind := checkSourceLiveness(s, quietSourceThreshold, second.Add(30*time.Second)); kind != LivenessOK {
		t.Fatalf("30 s after the reconnect that ended a 20 min outage the source must be quiet; got kind=%v msg=%q", kind, msg)
	}
	// Still silent past threshold after that reconnect: a real stall.
	msg, kind := checkSourceLiveness(s, quietSourceThreshold, second.Add(quietSourceThreshold+30*time.Second))
	if kind != LivenessStalled {
		t.Fatalf("connected and silent past threshold after the outage, the source must be stalled; got kind=%v msg=%q", kind, msg)
	}
	// Real silence: 1m..31m is 30m, plus 5m30s.
	if !strings.Contains(msg, "for 35m30s") || !strings.Contains(msg, "5m30s since reconnect") {
		t.Errorf("stall text must keep the real silence and name the reconnect after the outage; got %q", msg)
	}
}

// The threshold boundary: an outage of exactly the threshold re-stamps, one
// second less does not, so a broker that drops and re-accepts the connection
// at once still cannot postpone the alarm.
func TestMQTTStallWatchdog_OutageRestampBoundary_1571(t *testing.T) {
	t0 := time.Unix(time.Now().Unix(), 0)

	s := newSource1571Outage(t, "outage-at-threshold", t0)
	_, second := outageAround1571(s, t0, quietSourceThreshold)
	if got := atomic.LoadInt64(&s.StartedAt); got != second.Unix() {
		t.Errorf("outage of exactly the threshold: StartedAt = %d, want the second reconnect %d", got, second.Unix())
	}

	s = newSource1571Outage(t, "outage-under-threshold", t0)
	first, second := outageAround1571(s, t0, quietSourceThreshold-time.Second)
	if got := atomic.LoadInt64(&s.StartedAt); got != first.Unix() {
		t.Errorf("outage one second under the threshold: StartedAt = %d, want the first reconnect %d", got, first.Unix())
	}
	if _, kind := checkSourceLiveness(s, quietSourceThreshold, second.Add(30*time.Second)); kind != LivenessStalled {
		t.Errorf("a short outage must not postpone the alarm timed from the first reconnect; got kind=%v", kind)
	}

	// A reconnect with no outage stamp (paho-internal re-dial, or a state
	// built without one) keeps the first reconnect's StartedAt.
	s = newSource1571Outage(t, "no-outage-stamp", t0)
	s.MarkMessage(t0.Add(time.Minute))
	first = t0.Add(10 * time.Minute)
	s.MarkReconnected(first)
	s.MarkReconnected(first.Add(time.Hour))
	if got := atomic.LoadInt64(&s.StartedAt); got != first.Unix() {
		t.Errorf("reconnect without an outage stamp: StartedAt = %d, want the first reconnect %d", got, first.Unix())
	}

	// A state without a threshold never re-stamps on an outage.
	s = newSource1571(t, "no-threshold", t0)
	first, _ = outageAround1571(s, t0, time.Hour)
	if got := atomic.LoadInt64(&s.StartedAt); got != first.Unix() {
		t.Errorf("no StallThreshold: StartedAt = %d, want the first reconnect %d", got, first.Unix())
	}
}

// The outage starts at the first loss: a later stamp (a forced reconnect of
// a source that is already down) must not shorten it.
func TestMQTTStallWatchdog_OutageKeepsFirstLoss_1571(t *testing.T) {
	t0 := time.Unix(time.Now().Unix(), 0)
	s := newSource1571Outage(t, "outage-first-loss", t0)
	s.MarkMessage(t0.Add(time.Minute))
	first := t0.Add(10 * time.Minute)
	s.MarkReconnected(first)
	lost := first.Add(time.Minute)
	s.MarkDisconnected(lost)
	s.MarkDisconnected(lost.Add(4 * time.Minute))
	if got := atomic.LoadInt64(&s.OutageStartUnix); got != lost.Unix() {
		t.Fatalf("OutageStartUnix = %d, want the first loss %d", got, lost.Unix())
	}
	second := lost.Add(quietSourceThreshold)
	s.MarkReconnected(second)
	if got := atomic.LoadInt64(&s.StartedAt); got != second.Unix() {
		t.Fatalf("StartedAt = %d, want %d: the outage counts from the first loss", got, second.Unix())
	}
}

// The issue's shape through the real per-source watchdog tick: a quiet,
// healthy source that sends every 3 min, a reconnect, a loss 1 min later,
// a 20 min outage, and messages again every 3 min after the reconnect that
// ends it. No message comes between the two reconnects. No tick may log a
// stall or force a reconnect.
func TestMQTTStallWatchdog_LongOutageLogsNoFalseStall_1571(t *testing.T) {
	t0 := time.Unix(time.Now().Unix(), 0)
	w := newWatchdogSim("quiet-long-outage", t0)
	w.s.StallThreshold = quietSourceThreshold
	var connected atomic.Bool
	connected.Store(true)
	w.s.IsConnectedFn = connected.Load

	first := t0.Add(8 * time.Minute)
	lost := first.Add(time.Minute)
	second := lost.Add(20 * time.Minute)
	for at := t0; !at.After(second.Add(30 * time.Minute)); at = at.Add(30 * time.Second) {
		switch {
		case at.Equal(first):
			w.s.MarkReconnected(first)
		case at.Equal(lost):
			connected.Store(false)
			w.s.MarkDisconnected(lost)
		case at.Equal(second):
			connected.Store(true)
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
	w := newWatchdogSim("silent-between-long-outages", t0)
	w.s.StallThreshold = quietSourceThreshold
	var connected atomic.Bool
	connected.Store(true)
	w.s.IsConnectedFn = connected.Load
	w.s.MarkMessage(t0)

	// Cycle of 16 min: lost at +1m, back at +7m (6 min outage), connected
	// until the next loss at +17m.
	var firstReconnect time.Time
	for sec := 30; sec <= 3*60*60; sec += 30 {
		at := t0.Add(time.Duration(sec) * time.Second)
		switch (sec - 60) % (16 * 60) {
		case 0:
			connected.Store(false)
			w.s.MarkDisconnected(at)
		case 6 * 60:
			connected.Store(true)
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

// Wiring: the connection-lost handler stamps the outage, a stale notification
// for an older connection does not, and the source gets the watchdog's
// threshold.
func TestMQTTConnectionLostStampsOutage_1571(t *testing.T) {
	setup := prepareMQTTSource(MQTTSource{Broker: "tcp://test.invalid:1883"}, t.Name())
	if setup.liveness.StallThreshold != livenessStallThreshold {
		t.Fatalf("StallThreshold = %s, want the watchdog's %s", setup.liveness.StallThreshold, livenessStallThreshold)
	}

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
// itself.
func TestMQTTForcedReconnectStampsOutage_1571(t *testing.T) {
	setup := prepareMQTTSource(MQTTSource{Broker: "tcp://test.invalid:1883"}, t.Name())
	c := &fakeClient{isConnectionOpen: true}
	setup.attachClient(c)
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

// The watchdog in main() runs with the same threshold that the sources get
// for the outage rule.
func TestMQTTWatchdogUsesLivenessStallThreshold_1571(t *testing.T) {
	src, err := os.ReadFile("main.go")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(src), "runLivenessWatchdog(60*time.Second, livenessStallThreshold)") {
		t.Fatal("main.go must start the watchdog with livenessStallThreshold")
	}
}
