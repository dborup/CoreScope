package main

import (
	"context"
	"errors"
	"fmt"
	"log"
	"strings"
	"sync"
	"time"

	mqtt "github.com/eclipse/paho.mqtt.golang"
)

// Fixed policy for now; expose these through the customizer only if made
// operator-configurable in a later milestone. One worker per source, no
// per-message work. Disconnected clients are checked during all waits,
// including graceful Disconnect (which does not call ConnectionLost).
type mqttSubscriptionPolicy struct{ ackTimeout, retryMin, retryMax, connectionCheck time.Duration }

var defaultMQTTSubscriptionPolicy = mqttSubscriptionPolicy{10 * time.Second, 2 * time.Second, time.Minute, 250 * time.Millisecond}

type mqttSubscriptionLoop struct {
	mu     sync.Mutex
	cancel context.CancelFunc
	done   chan struct{}
	policy mqttSubscriptionPolicy
}

func (s *mqttSubscriptionLoop) stopLocked() {
	if s.cancel != nil {
		s.cancel()
		<-s.done
		s.cancel = nil
	}
}
func (s *mqttSubscriptionLoop) stop() { s.mu.Lock(); defer s.mu.Unlock(); s.stopLocked() }
func (s *mqttSubscriptionLoop) start(run func(context.Context)) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.stopLocked()
	ctx, cancel := context.WithCancel(context.Background())
	s.cancel = cancel
	s.done = make(chan struct{})
	done := s.done
	go func() { defer close(done); run(ctx) }()
}

var errMQTTSubscriptionTimeout = errors.New("subscription acknowledgement timed out")

// A busy lifecycle lock alone cannot tell us whether this worker has been
// replaced: a stale ConnectionLost callback may simply ignore its event.
type mqttRecoveryResult uint8

const (
	mqttRecoveryRetired mqttRecoveryResult = iota
	mqttRecoveryRetry
	mqttRecoveryACKCompleted
)

func waitMQTTSubscription(ctx context.Context, c mqtt.Client, done <-chan struct{}, delay time.Duration, check time.Duration) error {
	timer := time.NewTimer(delay)
	defer timer.Stop()
	tick := time.NewTicker(check)
	defer tick.Stop()
	for {
		if !c.IsConnectionOpen() {
			return context.Canceled
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-done:
			return nil
		case <-timer.C:
			return errMQTTSubscriptionTimeout
		case <-tick.C:
		}
	}
}

func mqttSubscriptionResult(token mqtt.Token, topic string) error {
	if err := token.Error(); err != nil {
		return err
	}
	result, ok := token.(interface{ Result() map[string]byte })
	if !ok {
		return errors.New("subscription acknowledgement has no granted QoS")
	}
	qos, present := result.Result()[topic]
	// Paho stores shared/queue subscription results under the routed topic,
	// not the subscription filter originally passed to Subscribe.
	if !present && strings.HasPrefix(topic, "$share/") {
		qos, present = result.Result()[strings.Join(strings.Split(topic, "/")[2:], "/")]
	}
	if !present && strings.HasPrefix(topic, "$queue/") {
		qos, present = result.Result()[strings.TrimPrefix(topic, "$queue/")]
	}
	if !present || qos > 2 {
		return fmt.Errorf("subscription rejected or missing (SUBACK 0x%02X)", qos)
	}
	return nil
}

func runMQTTSubscriptions(ctx context.Context, c mqtt.Client, topics []string, tag string, status *sourceStatusState, secrets []string, policy mqttSubscriptionPolicy, recoverMissingACK func(mqtt.Token) mqttRecoveryResult) {
	runMQTTSubscriptionsWithWait(ctx, c, topics, tag, status, secrets, policy, recoverMissingACK, waitMQTTSubscription)
}

// The wait dependency lets tests drive the real retry loop without wall-clock
// delay assertions. Production always uses waitMQTTSubscription above.
func runMQTTSubscriptionsWithWait(ctx context.Context, c mqtt.Client, topics []string, tag string, status *sourceStatusState, secrets []string, policy mqttSubscriptionPolicy, recoverMissingACK func(mqtt.Token) mqttRecoveryResult, wait func(context.Context, mqtt.Client, <-chan struct{}, time.Duration, time.Duration) error) {
	type subscription struct {
		topic    string
		token    mqtt.Token
		timeouts int
	}
	pending := make([]subscription, len(topics))
	for i, topic := range topics {
		pending[i].topic = topic
	}
	backoff := policy.retryMin
	for len(pending) > 0 {
		failed := pending[:0]
		for _, sub := range pending {
			topic := sub.topic
			if ctx.Err() != nil || !c.IsConnectionOpen() {
				return
			}
			// A timeout does not cancel a Paho token. Keep at most one
			// outstanding token per topic rather than leaking entries in
			// Paho's pending-message map every retry interval.
			if sub.token == nil {
				sub.token = c.Subscribe(topic, 0, nil)
			}
			token := sub.token
			err := wait(ctx, c, token.Done(), policy.ackTimeout, policy.connectionCheck)
			if errors.Is(err, context.Canceled) {
				return
			}
			if err == nil {
				err = mqttSubscriptionResult(token, topic)
			}
			if ctx.Err() != nil || !c.IsConnectionOpen() {
				return
			}
			if errors.Is(err, errMQTTSubscriptionTimeout) {
				sub.timeouts++
				if sub.timeouts >= 2 {
					// Two bounded waits, without allocating a second pending
					// Paho token. Reconnect clears the unacknowledged session.
					switch recoverMissingACK(token) {
					case mqttRecoveryRetired:
						return
					case mqttRecoveryACKCompleted:
						// Only this outcome permits reading the completed token.
						err = mqttSubscriptionResult(token, topic)
					case mqttRecoveryRetry:
						// Retain the outstanding token and timed-out state; retry
						// after backoff without allocating another Paho token.
					}
				}
			}
			if err != nil {
				if !errors.Is(err, errMQTTSubscriptionTimeout) {
					sub.token = nil
				}
				failed = append(failed, sub)
				message := fmt.Errorf("subscribe %s: %s", errForLog(errors.New(topic), secrets...), errForLog(err, secrets...))
				status.setLastError(message, secrets...)
				log.Printf("MQTT [%s] %s; retrying", tag, message)
			} else {
				log.Printf("MQTT [%s] subscribed to %s", tag, errForLog(errors.New(topic), secrets...))
			}
		}
		pending = failed
		if len(pending) == 0 {
			status.setLastError(nil)
			return
		}
		if err := wait(ctx, c, nil, backoff, policy.connectionCheck); !errors.Is(err, errMQTTSubscriptionTimeout) {
			return
		}
		backoff = min(backoff*2, policy.retryMax)
	}
}
