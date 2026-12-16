package main

import (
	"errors"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	mqtt "github.com/eclipse/paho.mqtt.golang"
)

type subackToken1363 struct {
	fakeToken
	result map[string]byte
}

func (t *subackToken1363) Result() map[string]byte { return t.result }

type subscribeClient1363 struct {
	fakeClient
	open    atomic.Bool
	calls   chan string
	results chan mqtt.Token
	fail    func(string, ...interface{})
}

func (c *subscribeClient1363) IsConnectionOpen() bool { return c.open.Load() }
func (c *subscribeClient1363) Subscribe(topic string, _ byte, _ mqtt.MessageHandler) mqtt.Token {
	// All scripted tokens are queued before the worker starts. An extra
	// call must fail immediately, including when its calls queue is full,
	// rather than hanging Subscribe and the worker's joining cleanup.
	fail := func(reason string) mqtt.Token {
		err := errors.New("unexpected Subscribe: " + reason)
		c.fail("%v", err)
		c.open.Store(false)
		return &fakeToken{err: err}
	}
	select {
	case c.calls <- topic:
	default:
		return fail("calls queue full")
	}
	select {
	case token := <-c.results:
		return token
	default:
		return fail("no scripted token")
	}
}
func newSubscribeClient1363(t *testing.T) *subscribeClient1363 {
	c := &subscribeClient1363{calls: make(chan string, 20), results: make(chan mqtt.Token, 20), fail: t.Errorf}
	c.open.Store(true)
	return c
}
func awaitSubscribe1363(t *testing.T, c *subscribeClient1363) string {
	t.Helper()
	select {
	case topic := <-c.calls:
		return topic
	case <-time.After(time.Second):
		t.Fatal("no subscription attempt")
		return ""
	}
}

// Test the production OnConnect path, not a copied acknowledgement check.
func TestMQTTRejectedSUBACKRetries1363(t *testing.T) {
	c := newSubscribeClient1363(t)
	c.results <- &subackToken1363{result: map[string]byte{"meshcore/#": 0x80}}
	c.results <- &subackToken1363{result: map[string]byte{"meshcore/#": 0}}
	setup := prepareMQTTSource(MQTTSource{Broker: "tcp://test.invalid:1883"}, "suback1363")
	t.Cleanup(setup.subscriptions.stop)
	finished := make(chan struct{})
	go func() { setup.opts.OnConnect(c); close(finished) }()
	select {
	case <-finished:
	case <-time.After(time.Second):
		t.Fatal("OnConnect blocked")
	}
	awaitSubscribe1363(t, c)
	// Default retry delay is 2s; this is a bounded integration check on the
	// unchanged implementation as well as the fix.
	select {
	case <-c.calls:
	case <-time.After(3 * time.Second):
		t.Fatal("rejected SUBACK with nil error was not retried")
	}
	c.open.Store(false)
}

type delayedSUBACK1363 struct {
	subackToken1363
	done chan struct{}
}

func (t *delayedSUBACK1363) Done() <-chan struct{} { return t.done }

func fastSubscriptionSetup1363(t *testing.T, topics []string) (*mqttSourceSetup, *subscribeClient1363) {
	t.Helper()
	setup := prepareMQTTSource(MQTTSource{Broker: "tcp://test.invalid:1883", Topics: topics}, t.Name())
	setup.subscriptions.policy = mqttSubscriptionPolicy{time.Millisecond, time.Millisecond, 4 * time.Millisecond, time.Millisecond}
	t.Cleanup(setup.subscriptions.stop)
	return setup, newSubscribeClient1363(t)
}
func awaitWorker1363(t *testing.T, done <-chan struct{}) {
	t.Helper()
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("subscription worker did not exit")
	}
}

func TestMQTTSubscriptionResults1363(t *testing.T) {
	for _, topic := range []string{"$share/group/meshcore/#", "$queue/meshcore/#"} {
		if err := mqttSubscriptionResult(&subackToken1363{result: map[string]byte{"meshcore/#": 0}}, topic); err != nil {
			t.Fatalf("shared subscription: %v", err)
		}
	}
	for _, tc := range []struct {
		name      string
		token     mqtt.Token
		wantError bool
	}{
		{"accepted", &subackToken1363{result: map[string]byte{"x": 0}}, false},
		{"rejected", &subackToken1363{result: map[string]byte{"x": 0x80}}, true},
		{"missing topic", &subackToken1363{result: map[string]byte{"other": 0}}, true},
		{"invalid qos", &subackToken1363{result: map[string]byte{"x": 255}}, true},
		{"no result", &fakeToken{}, true},
		{"token error", &fakeToken{err: errors.New("refused")}, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := mqttSubscriptionResult(tc.token, "x"); (got != nil) != tc.wantError {
				t.Fatalf("error=%v", got)
			}
		})
	}
}

func TestMQTTSubscriptionTimeoutIsBounded1363(t *testing.T) {
	buf := captureLog118(t)
	setup, c := fastSubscriptionSetup1363(t, nil)
	setup.subscriptions.policy.ackTimeout = 100 * time.Millisecond
	var reconnects atomic.Int64
	setup.reconnect = func(mqtt.Client) { reconnects.Add(1) }
	token := &delayedSUBACK1363{subackToken1363: subackToken1363{result: map[string]byte{"meshcore/#": 0}}, done: make(chan struct{})}
	c.results <- token
	setup.opts.OnConnect(c)
	awaitSubscribe1363(t, c)
	waitForID(t, "first timeout", func() bool { return strings.Count(buf.String(), "acknowledgement timed out") >= 1 })
	// Unacknowledged Paho tokens cannot be cancelled. Retry checks must
	// reuse the single pending token, not grow Paho's pending message map.
	if len(c.calls) != 0 {
		t.Fatal("created another token while old acknowledgement was outstanding")
	}
	if setup.status.snapshot(time.Now()).LastError == "" {
		t.Fatal("timeout missing from source status")
	}
	close(token.done)
	awaitWorker1363(t, setup.subscriptions.done)
	if err := setup.status.snapshot(time.Now()).LastError; err != "" {
		t.Fatalf("successful acknowledgement left stale error %s", err)
	}
	if reconnects.Load() != 0 {
		t.Fatal("late successful ACK forced reconnect")
	}
}

func TestMQTTSubscriptionMissingACKRecovers1363(t *testing.T) {
	setup, c := fastSubscriptionSetup1363(t, nil)
	var reconnects atomic.Int64
	setup.reconnect = func(client mqtt.Client) { reconnects.Add(1); c.open.Store(false) }
	c.results <- &delayedSUBACK1363{done: make(chan struct{})}
	setup.opts.OnConnect(c)
	awaitSubscribe1363(t, c)
	awaitWorker1363(t, setup.subscriptions.done)
	if reconnects.Load() != 1 || len(c.calls) != 0 {
		t.Fatalf("reconnects=%d duplicate tokens=%d", reconnects.Load(), len(c.calls))
	}
	if snapshot := setup.status.snapshot(time.Now()); snapshot.Connected || snapshot.LastError == "" {
		t.Fatalf("unacknowledged source still marked connected: %+v", snapshot)
	}
}

func TestMQTTSubscriptionShutdownSuppressesActions1363(t *testing.T) {
	setup, c := fastSubscriptionSetup1363(t, nil)
	setup.subscriptions.policy.ackTimeout = time.Hour
	var reconnects atomic.Int64
	setup.reconnect = func(mqtt.Client) { reconnects.Add(1) }
	c.results <- &delayedSUBACK1363{done: make(chan struct{})}
	setup.opts.OnConnect(c)
	awaitSubscribe1363(t, c)
	setup.stopSubscriptions()
	awaitWorker1363(t, setup.subscriptions.done)
	setup.opts.OnConnect(c) // already queued connection callback
	if reconnects.Load() != 0 || len(c.calls) != 0 {
		t.Fatal("subscription/reconnect after shutdown")
	}
}

func TestMQTTSubscriptionRecoveryCallbackDoesNotDeadlock1363(t *testing.T) {
	setup, c := fastSubscriptionSetup1363(t, nil)
	callbackDone := make(chan struct{})
	setup.reconnect = func(client mqtt.Client) {
		c.open.Store(false)
		// Paho starts lifecycle callbacks asynchronously. Exercise the
		// callback racing the worker's exit/join, not an imaginary sync
		// reentrant Client implementation.
		go func() { setup.opts.OnConnectionLost(c, errors.New("lost during recovery")); close(callbackDone) }()
	}
	c.results <- &delayedSUBACK1363{done: make(chan struct{})}
	setup.opts.OnConnect(c)
	awaitSubscribe1363(t, c)
	awaitWorker1363(t, callbackDone)
}

func TestMQTTSubscriptionGracefulDisconnect1363(t *testing.T) {
	setup, c := fastSubscriptionSetup1363(t, nil)
	c.results <- &delayedSUBACK1363{done: make(chan struct{})}
	setup.opts.OnConnect(c)
	awaitSubscribe1363(t, c)
	c.open.Store(false) // Disconnect does not invoke ConnectionLost.
	awaitWorker1363(t, setup.subscriptions.done)
}

func TestMQTTSubscriptionReconnectJoinsOldLoop1363(t *testing.T) {
	setup, c := fastSubscriptionSetup1363(t, nil)
	old := &delayedSUBACK1363{done: make(chan struct{}), subackToken1363: subackToken1363{result: map[string]byte{"meshcore/#": 0}}}
	c.results <- old
	setup.opts.OnConnect(c)
	awaitSubscribe1363(t, c)
	oldDone := setup.subscriptions.done
	c.open.Store(false)
	setup.opts.OnConnectionLost(c, errors.New("lost"))
	awaitWorker1363(t, oldDone)
	c.results <- &subackToken1363{result: map[string]byte{"meshcore/#": 0}}
	c.open.Store(true)
	setup.opts.OnConnect(c)
	awaitSubscribe1363(t, c)
	awaitWorker1363(t, setup.subscriptions.done)
	close(old.done) // A late old ACK cannot alter the new session.
	setup.opts.OnConnectionLost(c, errors.New("late old connection notification"))
	if snapshot := setup.status.snapshot(time.Now()); !snapshot.Connected || snapshot.LastError != "" {
		t.Fatalf("stale session status %+v", snapshot)
	}
	if len(c.calls) != 0 {
		t.Fatal("stale subscription loop retried")
	}
}

func TestMQTTSubscriptionsRetryOnlyFailedTopics1363(t *testing.T) {
	setup, c := fastSubscriptionSetup1363(t, []string{"good", "bad"})
	c.results <- &subackToken1363{result: map[string]byte{"good": 0}}
	c.results <- &subackToken1363{result: map[string]byte{"bad": 0x80}}
	c.results <- &subackToken1363{result: map[string]byte{"bad": 0}}
	setup.opts.OnConnect(c)
	for _, want := range []string{"good", "bad", "bad"} {
		if got := awaitSubscribe1363(t, c); got != want {
			t.Fatalf("topic %q want %q", got, want)
		}
	}
	awaitWorker1363(t, setup.subscriptions.done)
	if len(c.calls) != 0 {
		t.Fatal("successfully subscribed topic was retried")
	}
}

func TestMQTTSubscriptionErrorsAreMasked1363(t *testing.T) {
	buf := captureLog118(t)
	c := newSubscribeClient1363(t)
	setup := prepareMQTTSource(MQTTSource{Broker: "tcp://test.invalid:1883", Password: "private-token"}, t.Name())
	setup.subscriptions.policy = mqttSubscriptionPolicy{time.Millisecond, time.Millisecond, 4 * time.Millisecond, time.Millisecond}
	t.Cleanup(setup.subscriptions.stop)
	c.results <- &fakeToken{err: errors.New("private-token rejected")}
	c.results <- &delayedSUBACK1363{done: make(chan struct{})}
	setup.opts.OnConnect(c)
	awaitSubscribe1363(t, c)
	awaitSubscribe1363(t, c)
	if strings.Contains(buf.String(), "private-token") || strings.Contains(setup.status.snapshot(time.Now()).LastError, "private-token") {
		t.Fatal("subscription error leaked configured secret")
	}
	setup.subscriptions.stop()
}

func TestMQTTRealBrokerRejectsThenAccepts1363(t *testing.T) {
	buf := captureLog118(t)
	b := newIDBroker(t)
	var attempts atomic.Int64
	b.mu.Lock()
	b.subackCodes = func(topics []string) []byte {
		codes := make([]byte, len(topics))
		if attempts.Add(1) == 1 {
			for i := range codes {
				codes[i] = 0x80
			}
		}
		return codes
	}
	b.mu.Unlock()
	setup := prepareMQTTSource(MQTTSource{Broker: "tcp://" + b.ln.Addr().String()}, t.Name())
	setup.subscriptions.policy = mqttSubscriptionPolicy{time.Second, time.Millisecond, 4 * time.Millisecond, time.Millisecond}
	t.Cleanup(setup.subscriptions.stop)
	c := mqtt.NewClient(setup.opts)
	defer c.Disconnect(0)
	if tok := c.Connect(); !tok.WaitTimeout(time.Second) || tok.Error() != nil {
		t.Fatalf("connect: %v", tok.Error())
	}
	waitForID(t, "accepted after rejection", func() bool { return strings.Contains(buf.String(), "subscribed to meshcore/#") })
	if attempts.Load() != 2 {
		t.Fatalf("SUBSCRIBE attempts %d want2", attempts.Load())
	}
	if !strings.Contains(buf.String(), "SUBACK 0x80") {
		t.Fatal("real rejected SUBACK was not detected")
	}
}
