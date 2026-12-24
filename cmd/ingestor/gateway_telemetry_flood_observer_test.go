package main

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/meshcore-analyzer/gateway"
)

// An answer by flood counts against the budget of the observer that asked:
// the one its request went through, not the one the repeater's row names
// when the answer comes. The owner may move the repeater, or a route
// switch may, within the answer window.
func TestTelemetryAFloodAnswerCountsForTheObserverThatAsked(t *testing.T) {
	r := newTelRig(t)
	other := strings.Repeat("E", 64)
	if err := r.store.UpsertObserverAt(other, "bench2", "XXX", nil, ""); err != nil {
		t.Fatal(err)
	}
	d := &gateway.DownlinkStatus{V: 1, State: gateway.StateOn, BudgetMs: 36000, LeftMs: 36000}
	if err := r.store.UpdateObserverDownlink(other, gwSource, d, r.clock); err != nil {
		t.Fatal(err)
	}
	r.linkObserver(other)
	r.mustOptIn()
	r.tick(0)
	tag := r.sentTag()
	r.clock = r.clock.Add(time.Second)
	if res := r.optIn(true, other); res.Status != telemetryStatusOK {
		t.Fatalf("move: %+v", res)
	}
	if err := r.tr.loadNodes(context.Background()); err != nil {
		t.Fatal(err)
	}
	r.tr.mu.Lock()
	now := r.tr.nodes[r.repHex]
	r.tr.mu.Unlock()
	if now == nil || now.observer != other {
		t.Fatalf("the runner does not have the repeater on the new observer: %+v", now)
	}
	r.clock = r.clock.Add(3 * time.Second)
	r.tr.Observe(r.answer(true, tag, lpp))
	if _, lastOK, _, _, _ := r.node(); lastOK == nil || *lastOK != r.clock.Unix() {
		t.Fatal("the flood answer was not taken")
	}
	if n := r.count(`SELECT COUNT(*) FROM gateway_telemetry_floods WHERE pubkey = ? AND observer = ?`, r.repHex, gwObserver); n != 1 {
		t.Fatalf("%d flood rows for the observer that asked, want 1", n)
	}
	if n := r.count(`SELECT COUNT(*) FROM gateway_telemetry_floods WHERE observer = ?`, other); n != 0 {
		t.Fatalf("%d flood rows for the observer the repeater moved to", n)
	}
}
