package main

import (
	"context"
	"encoding/json"
	"sync"
	"testing"
	"time"

	"github.com/meshcore-analyzer/gateway"
)

// A publish waits for the broker's PUBACK, up to the publisher's timeout.
// That wait holds up no other command: the checks and the log row are one
// step under handleMu, the publish runs outside it. The slot is taken
// before the wait, so a command that comes meanwhile still counts it.

const gwObserver2 = "C0C0C0C0C0C0C0C0C0C0C0C0C0C0C0C0C0C0C0C0C0C0C0C0C0C0C0C0C0C0C0C0"

// heldPublisher holds a publish to one topic until released, as a broker
// that sends no PUBACK holds paho's wait; any other topic goes at once.
type heldPublisher struct {
	held    string
	entered chan struct{} // closed when the held publish starts
	release chan struct{}
	once    sync.Once
}

func newHeldPublisher(observer string) *heldPublisher {
	return &heldPublisher{held: gateway.CommandTopic(observer), entered: make(chan struct{}), release: make(chan struct{})}
}

func (p *heldPublisher) Publish(topic string, _ []byte) error {
	if topic == p.held {
		p.once.Do(func() { close(p.entered) })
		<-p.release
	}
	return nil
}

func (p *heldPublisher) Connected() bool { return true }

// gwCall runs handleAs in a goroutine; its result comes on the channel.
func (r *gwRig) gwCall(req gateway.Request, kind string) <-chan gateway.QueueResult {
	data, err := json.Marshal(req)
	if err != nil {
		r.t.Fatal(err)
	}
	out := make(chan gateway.QueueResult, 1)
	go func() { out <- r.runner.handleAs(context.Background(), data, kind) }()
	return out
}

// within waits up to d for a result; ok is false when none came.
func within(ch <-chan gateway.QueueResult, d time.Duration) (gateway.QueueResult, bool) {
	select {
	case res := <-ch:
		return res, true
	case <-time.After(d):
		return gateway.QueueResult{}, false
	}
}

func TestGatewayAPublishWaitingForThePubackHoldsUpNoOtherCommand(t *testing.T) {
	r := newGwRig(t)
	if err := r.store.UpsertObserverAt(gwObserver2, "bench2", "XXX", nil, ""); err != nil {
		t.Fatal(err)
	}
	if err := r.store.UpdateObserverDownlink(gwObserver2, gwSource,
		&gateway.DownlinkStatus{V: 1, State: gateway.StateOn, BudgetMs: 36000, LeftMs: 36000}, r.clock); err != nil {
		t.Fatal(err)
	}
	pub := newHeldPublisher(gwObserver)
	r.runner.publishers[gwSource] = pub
	// One slot left in the account's hour.
	limit := r.runner.limits.AccountPerHour
	seedSent(t, r.store, limit-1, gwAccount, gwObserver2, r.clock.Add(-30*time.Minute).Unix())

	first := r.gwCall(r.request(packet(t, gateway.PayloadReq, gateway.RouteDirect, 0x4f)), "")
	select {
	case <-pub.entered:
	case <-time.After(5 * time.Second):
		t.Fatal("the first command never reached the publisher")
	}
	released := false
	release := func() {
		if !released {
			released = true
			close(pub.release)
		}
	}
	defer release()

	// A second command through another observer: refused at once, as the
	// first holds the last slot while its publish waits.
	second := r.request(packet(t, gateway.PayloadReq, gateway.RouteDirect, 0x4f))
	second.Observer = gwObserver2
	res, ok := within(r.gwCall(second, ""), 2*time.Second)
	if !ok {
		release()
		t.Fatal("a second command waited for the first's publish")
	}
	if res.Status != gateway.StatusRefused || res.Reason != reasonAccountLimit {
		t.Fatalf("second %+v, want refused %s: the first's slot was not counted", res, reasonAccountLimit)
	}
	// Background telemetry through the other observer goes out meanwhile.
	tel := r.request(packet(t, gateway.PayloadReq, gateway.RouteDirect, 0x4f))
	tel.Observer = gwObserver2
	res, ok = within(r.gwCall(tel, logKindTelemetry), 2*time.Second)
	if !ok {
		release()
		t.Fatal("telemetry waited for a browser command's publish")
	}
	if res.Status != gateway.StatusPublished {
		t.Fatalf("telemetry %+v", res)
	}

	release()
	res, ok = within(first, 5*time.Second)
	if !ok || res.Status != gateway.StatusPublished {
		t.Fatalf("first %+v (returned %v)", res, ok)
	}
	if n := r.count(`SELECT COUNT(*) FROM gateway_log WHERE account_id = ? AND published_at IS NOT NULL AND kind IS NULL`, gwAccount); n != limit {
		t.Fatalf("%d of the account's commands handed to a broker, want %d", n, limit)
	}
}

// The other way round: a browser command does not wait for telemetry's
// publish.
func TestGatewayATelemetryPublishWaitingHoldsUpNoCommand(t *testing.T) {
	r := newGwRig(t)
	if err := r.store.UpsertObserverAt(gwObserver2, "bench2", "XXX", nil, ""); err != nil {
		t.Fatal(err)
	}
	if err := r.store.UpdateObserverDownlink(gwObserver2, gwSource,
		&gateway.DownlinkStatus{V: 1, State: gateway.StateOn, BudgetMs: 36000, LeftMs: 36000}, r.clock); err != nil {
		t.Fatal(err)
	}
	pub := newHeldPublisher(gwObserver)
	r.runner.publishers[gwSource] = pub
	tel := r.gwCall(r.request(packet(t, gateway.PayloadReq, gateway.RouteDirect, 0x4f)), logKindTelemetry)
	select {
	case <-pub.entered:
	case <-time.After(5 * time.Second):
		t.Fatal("telemetry never reached the publisher")
	}
	cmd := r.request(packet(t, gateway.PayloadReq, gateway.RouteDirect, 0x4f))
	cmd.Observer = gwObserver2
	res, ok := within(r.gwCall(cmd, ""), 2*time.Second)
	close(pub.release)
	if !ok {
		within(tel, 5*time.Second)
		t.Fatal("a browser command waited for telemetry's publish")
	}
	if res.Status != gateway.StatusPublished {
		t.Fatalf("command %+v", res)
	}
	if res, ok := within(tel, 5*time.Second); !ok || res.Status != gateway.StatusPublished {
		t.Fatalf("telemetry %+v (returned %v)", res, ok)
	}
}
