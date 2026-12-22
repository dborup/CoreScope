package main

import (
	"context"
	"errors"
	"fmt"
	"reflect"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	mqtt "github.com/eclipse/paho.mqtt.golang"
)

func TestMQTTSubscriptionBackoffCaps1363(t *testing.T) {
	c := newSubscribeClient1363(t)
	for i := 0; i < 5; i++ {
		c.results <- &subackToken1363{result: map[string]byte{"x": 0x80}}
	}
	policy := mqttSubscriptionPolicy{time.Second, 2 * time.Second, 5 * time.Second, time.Second}
	var delays []time.Duration
	wait := func(_ context.Context, _ mqtt.Client, done <-chan struct{}, delay, _ time.Duration) error {
		if done != nil {
			select {
			case <-done:
				return nil
			default:
				t.Fatal("scripted SUBACK must already be complete")
			}
		}
		delays = append(delays, delay)
		if len(delays) == 5 {
			return context.Canceled
		}
		return errMQTTSubscriptionTimeout
	}
	runMQTTSubscriptionsWithWait(context.Background(), c, []string{"x"}, t.Name(), &sourceStatusState{}, nil, policy, func(mqtt.Token) mqttRecoveryResult {
		t.Fatal("rejected completed tokens do not need reconnect recovery")
		return mqttRecoveryRetired
	}, wait)
	if want := []time.Duration{2 * time.Second, 4 * time.Second, 5 * time.Second, 5 * time.Second, 5 * time.Second}; !reflect.DeepEqual(delays, want) {
		t.Fatalf("retry delays = %v, want capped sequence %v", delays, want)
	}
	if len(c.calls) != 5 || len(c.results) != 0 {
		t.Fatalf("attempts=%d remaining tokens=%d, want five rejected attempts", len(c.calls), len(c.results))
	}
}

// The first two Done reads supply the two pending ACK waits. The third is
// the production recovery callback's final check: complete the same token
// exactly there, as an ACK racing the timeout could do. Result still asserts
// completion, so this cannot accidentally read an unacknowledged result.
type ackAtRecoveryToken1363 struct {
	pendingGuardToken1363
	reads atomic.Int64
}

func (t *ackAtRecoveryToken1363) Done() <-chan struct{} {
	if t.reads.Add(1) == 3 {
		close(t.done)
	}
	return t.done
}

func TestMQTTSubscriptionACKCompletesAtRecovery1363(t *testing.T) {
	setup, c := fastSubscriptionSetup1363(t, nil)
	var reconnects atomic.Int64
	setup.reconnect = func(mqtt.Client) { reconnects.Add(1) }
	token := &ackAtRecoveryToken1363{pendingGuardToken1363: pendingGuardToken1363{delayedSUBACK1363{
		subackToken1363: subackToken1363{result: map[string]byte{"meshcore/#": 0}}, done: make(chan struct{}),
	}}}
	c.results <- token
	setup.opts.OnConnect(c)
	awaitSubscribe1363(t, c)
	awaitWorker1363(t, setup.subscriptions.done)
	if reconnects.Load() != 0 {
		t.Fatalf("ACK completed at recovery forced %d reconnects", reconnects.Load())
	}
	if token.reads.Load() != 3 || len(c.calls) != 0 {
		t.Fatalf("Done reads=%d extra tokens=%d, want recovery check and no new token", token.reads.Load(), len(c.calls))
	}
	if snapshot := setup.status.snapshot(time.Now()); !snapshot.Connected || snapshot.LastError != "" {
		t.Fatalf("late successful ACK did not preserve healthy status: %+v", snapshot)
	}
}

func TestMQTTSubscribeFakeFailsPromptly1363(t *testing.T) {
	for _, reason := range []string{"calls queue full", "no scripted token"} {
		t.Run(reason, func(t *testing.T) {
			c := newSubscribeClient1363(t)
			if reason == "calls queue full" {
				for i := 0; i < cap(c.calls); i++ {
					c.calls <- "earlier"
				}
				c.results <- &fakeToken{}
			}
			reports := make(chan string, 1)
			c.fail = func(format string, args ...interface{}) { reports <- fmt.Sprintf(format, args...) }
			returned := make(chan mqtt.Token, 1)
			finished := make(chan struct{})
			go func() { defer close(finished); returned <- c.Subscribe("unexpected", 0, nil) }()
			// The deadline is only a safety net, not a timing assertion.
			// Release either channel if a blocking fake is reintroduced, so
			// even a failing regression test does not leak its goroutine.
			t.Cleanup(func() {
				select {
				case <-c.calls:
				default:
				}
				select {
				case c.results <- &fakeToken{}:
				default:
				}
				select {
				case <-finished:
				case <-time.After(time.Second):
					t.Error("fake Subscribe did not join after cleanup released both channels")
				}
			})
			select {
			case token := <-returned:
				select {
				case <-token.Done():
				default:
					t.Fatal("unexpected Subscribe returned an incomplete token")
				}
				if token.Error() == nil || !strings.Contains(token.Error().Error(), reason) {
					t.Fatalf("error = %v, want %s", token.Error(), reason)
				}
			case <-time.After(time.Second):
				t.Fatal("fake Subscribe blocked instead of reporting " + reason)
			}
			select {
			case message := <-reports:
				if !strings.Contains(message, reason) {
					t.Fatalf("failure report = %q, want %s", message, reason)
				}
			default:
				t.Fatal("fake Subscribe did not report unexpected call")
			}
			if c.IsConnectionOpen() {
				t.Fatal("fake must stop the worker after unexpected Subscribe")
			}
		})
	}
}

func TestMQTTStaleLostDiagnosticPreservesStatus1363(t *testing.T) {
	buf := captureLog118(t)
	setup := prepareMQTTSource(MQTTSource{Broker: "tcp://test.invalid:1883", Password: "private-token"}, t.Name())
	c := newSubscribeClient1363(t)
	setup.status.MarkConnect(time.Now())
	// An existing subscription error must also survive the stale event.
	setup.status.setLastError(errors.New("new session subscription pending"))
	before := setup.status.snapshot(time.Now())
	setup.opts.OnConnectionLost(c, errors.New("private-token stale reason"))
	after := setup.status.snapshot(time.Now())
	if !reflect.DeepEqual(before, after) {
		t.Fatalf("stale notification changed newer status: before=%+v after=%+v", before, after)
	}
	log := buf.String()
	if !strings.Contains(log, "ignored stale ConnectionLost") || !strings.Contains(log, "stale reason") {
		t.Fatalf("missing stale-loss diagnostic: %s", log)
	}
	if strings.Contains(log, "private-token") {
		t.Fatal("stale-loss diagnostic leaked credentials")
	}
}
