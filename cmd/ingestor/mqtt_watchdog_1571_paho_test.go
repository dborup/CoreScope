package main

import (
	"strings"
	"sync"
	"testing"
	"time"

	mqtt "github.com/eclipse/paho.mqtt.golang"
)

// #1571 point 2 with the client as production builds it. paho's
// IsConnected() stays true for the whole auto-reconnect (status
// reconnecting), so a watchdog that reads only IsConnected() keeps timing
// the silence through the outage and reports a stall in the middle of it.
// These tests use prepareMQTTSource (buildMQTTOpts plus the production
// OnConnect/ConnectionLost handlers), attachClient and a real paho client
// against the small in-test broker of mqtt_force_reconnect_paho_test.go. Only
// paho's retry timings and the subscription ACK wait are shortened. The
// watchdog's clock is simulated: a tick at "now + 6 min" stands for a tick
// 6 min into an outage that, in the test, lasts a few seconds.

type pahoWatchdog1571 struct {
	setup  *mqttSourceSetup
	client mqtt.Client
	mu     sync.Mutex
	lines  []string
}

func newPahoWatchdog1571(t *testing.T, b *forceReconnectTestBroker) *pahoWatchdog1571 {
	t.Helper()
	tag := t.Name()
	setup := prepareMQTTSource(MQTTSource{Broker: b.url(), Name: tag}, tag)
	// The test broker never sends a SUBACK; keep the subscription recovery
	// out of the test's few seconds.
	setup.subscriptions.policy.ackTimeout = time.Minute
	setup.opts.
		SetConnectTimeout(500 * time.Millisecond).
		SetMaxReconnectInterval(forceReconnectTestRetryInterval).
		SetConnectRetryInterval(200 * time.Millisecond)
	client := mqtt.NewClient(setup.opts)
	setup.attachClient(client)
	if err := registerLivenessState(setup.liveness); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		setup.stopSubscriptions()
		client.Disconnect(0)
		livenessRegistryMu.Lock()
		delete(livenessRegistry, tag)
		livenessRegistryMu.Unlock()
	})
	client.Connect()
	if !pollUntil(forceReconnectTestDeadline, client.IsConnectionOpen) {
		t.Fatal("test setup: client never connected to the test broker")
	}
	return &pahoWatchdog1571{setup: setup, client: client}
}

func (w *pahoWatchdog1571) emit(args ...any) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if len(args) > 0 {
		if s, ok := args[0].(string); ok {
			w.lines = append(w.lines, s)
		}
	}
}

func (w *pahoWatchdog1571) count(substr string) int {
	w.mu.Lock()
	defer w.mu.Unlock()
	n := 0
	for _, l := range w.lines {
		if strings.Contains(l, substr) {
			n++
		}
	}
	return n
}

func (w *pahoWatchdog1571) log() string {
	w.mu.Lock()
	defer w.mu.Unlock()
	return strings.Join(w.lines, "\n")
}

// drop takes the broker down and waits until paho is retrying on its own:
// the connection is not open, and IsConnected() still reports true.
func (w *pahoWatchdog1571) drop(t *testing.T, b *forceReconnectTestBroker) {
	t.Helper()
	lost := w.setup.status.disconnectCount.Load()
	b.goDown()
	if !pollUntil(forceReconnectTestDeadline, func() bool { return w.setup.status.disconnectCount.Load() > lost }) {
		t.Fatal("ConnectionLost did not run after the broker dropped the session")
	}
	w.awaitHandlers()
	if w.client.IsConnectionOpen() {
		t.Fatal("the connection stayed open after the broker dropped it")
	}
	if !w.client.IsConnected() {
		t.Fatal("precondition: paho's IsConnected() must stay true while it retries (status reconnecting)")
	}
}

func (w *pahoWatchdog1571) restore(t *testing.T, b *forceReconnectTestBroker) {
	t.Helper()
	connects := w.setup.status.connectCount.Load()
	b.goUp()
	// OnConnect runs in its own goroutine after the status turns connected.
	if !pollUntil(forceReconnectTestDeadline, func() bool { return w.setup.status.connectCount.Load() > connects }) {
		t.Fatal("paho did not reconnect once the broker was back")
	}
	w.awaitHandlers()
	if !w.client.IsConnectionOpen() {
		t.Fatal("the connection is not open after OnConnect")
	}
}

// awaitHandlers waits for a running OnConnect or ConnectionLost handler to
// finish: both hold sessionMu for their whole run.
func (w *pahoWatchdog1571) awaitHandlers() {
	w.setup.sessionMu.Lock()
	defer w.setup.sessionMu.Unlock()
}

// The issue's shape: a message, a reconnect, a loss, and a long outage with
// paho retrying by itself. A watchdog tick 6 min into that outage must not
// log a stall or force a reconnect. The last check (the first tick after the
// reconnect that ends the outage) is only a guard: StartedAt is real time a
// few seconds back here, so it passes on master too. The outage shift is
// pinned by the simulated tests in mqtt_watchdog_1571_outage_test.go.
func TestMQTTStallWatchdog_RealPahoOutageIsNotAStall_1571(t *testing.T) {
	b := newForceReconnectTestBroker(t)
	w := newPahoWatchdog1571(t, b)
	s := w.setup.liveness

	s.MarkMessage(time.Now())
	w.drop(t, b)
	w.restore(t, b) // the first reconnect after the message
	w.drop(t, b)    // the loss that starts the long outage

	mid := time.Now().Add(6 * time.Minute)
	watchdogTickSource(s, quietSourceThreshold, mid, w.emit)
	watchdogTickSource(s, quietSourceThreshold, mid.Add(10*time.Minute), w.emit)
	if n := w.count("no messages received for"); n != 0 {
		t.Errorf("a tick during an outage that paho is retrying must not log a stall; got %d\n%s", n, w.log())
	}
	if n := w.count("WATCHDOG forcing reconnect"); n != 0 {
		t.Errorf("a tick during an outage that paho is retrying must not force a reconnect; got %d\n%s", n, w.log())
	}

	w.restore(t, b) // the reconnect that ends the outage; guard only, see above
	watchdogTickSource(s, quietSourceThreshold, time.Now().Add(30*time.Second), w.emit)
	if n := w.count("no messages received for") + w.count("WATCHDOG forcing reconnect"); n != 0 {
		t.Errorf("the first tick after the reconnect that ends the outage must stay quiet; got\n%s", w.log())
	}
}

// Guard: a genuine half-open socket keeps the connection open, so the fix
// must not hide it (#1335). Connected, silent past the threshold: stall WARN
// and a forced reconnect.
func TestMQTTStallWatchdog_RealPahoHalfOpenStillStalls_1571(t *testing.T) {
	b := newForceReconnectTestBroker(t)
	w := newPahoWatchdog1571(t, b)
	s := w.setup.liveness

	s.MarkMessage(time.Now())
	b.silenceSessions()
	if !w.client.IsConnectionOpen() {
		t.Fatal("precondition: a half-open socket keeps the connection open")
	}
	watchdogTickSource(s, quietSourceThreshold, time.Now().Add(6*time.Minute), w.emit)
	if n := w.count("no messages received for"); n != 1 {
		t.Errorf("a half-open socket silent past the threshold must log one stall; got %d\n%s", n, w.log())
	}
	if n := w.count("WATCHDOG forcing reconnect"); n != 1 {
		t.Errorf("a half-open socket silent past the threshold must be force-reconnected; got %d\n%s", n, w.log())
	}
}
