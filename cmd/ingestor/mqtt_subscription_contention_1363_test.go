package main

import (
	"errors"
	"sync/atomic"
	"testing"
	"time"

	mqtt "github.com/eclipse/paho.mqtt.golang"
)

// Freeze only the stale ConnectionLost callback's connection-open check,
// after it has acquired sessionMu. Other checks remain nonblocking.
type staleLostGateClient1363 struct {
	*subscribeClient1363
	entered, release chan struct{}
}

type pendingGuardToken1363 struct{ delayedSUBACK1363 }

func (t *pendingGuardToken1363) Result() map[string]byte {
	select {
	case <-t.done:
		return t.subackToken1363.Result()
	default:
		panic("read subscription result before ACK completed")
	}
}

func (c *staleLostGateClient1363) IsConnectionOpen() bool {
	close(c.entered)
	<-c.release
	return c.open.Load()
}

// Regression supplied by the independent reviewer: lock contention is not
// proof that the callback owning the lock will replace this worker.
func TestMQTTStaleLostMustNotAbandonMissingACK1363(t *testing.T) {
	setup := prepareMQTTSource(MQTTSource{Broker: "tcp://test.invalid:1883"}, t.Name())
	setup.subscriptions.policy = mqttSubscriptionPolicy{50 * time.Millisecond, time.Millisecond, 4 * time.Millisecond, time.Hour}
	c := &staleLostGateClient1363{subscribeClient1363: newSubscribeClient1363(t), entered: make(chan struct{}), release: make(chan struct{})}
	defer func() {
		select {
		case <-c.release:
		default:
			close(c.release)
		}
		setup.stopSubscriptions()
	}()
	var recoveries atomic.Int64
	setup.reconnect = func(mqtt.Client) { recoveries.Add(1); c.open.Store(false) }
	c.results <- &pendingGuardToken1363{delayedSUBACK1363{done: make(chan struct{})}}
	// The wrapper is used only for the stale callback. The worker uses
	// the same underlying mock connection, without a timing-dependent
	// race to decide which IsConnectionOpen call enters the gate.
	setup.opts.OnConnect(c.subscribeClient1363)
	awaitSubscribe1363(t, c.subscribeClient1363)
	lostDone := make(chan struct{})
	go func() { setup.opts.OnConnectionLost(c, errors.New("stale notification")); close(lostDone) }()
	select {
	case <-c.entered:
	case <-time.After(time.Second):
		t.Fatal("callback not gated")
	}
	select {
	case <-setup.subscriptions.done:
	case <-time.After(time.Second):
	}
	if len(c.calls) != 0 {
		t.Fatal("contention allocated another pending subscription token")
	}
	close(c.release)
	<-lostDone
	deadline := time.After(300 * time.Millisecond)
	for recoveries.Load() == 0 {
		select {
		case <-deadline:
			t.Fatal("stale ignored ConnectionLost caused missing-ACK worker to exit permanently without recovery")
		case <-time.After(time.Millisecond):
		}
	}
}
