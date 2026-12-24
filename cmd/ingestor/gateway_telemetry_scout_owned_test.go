package main

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/meshcore-analyzer/gateway"
)

// A Scout is closed: background telemetry goes only through an observer
// whose node the account owns (§9). Without that link the row is paused:
// it stays, nothing is sent for it, and it is asked again once linked.

// Opting in through an observer the account does not own is refused
// observer_not_owned, with no row; turning off needs no such link.
func TestTelemetryOnNeedsTheObserverOwned(t *testing.T) {
	r := newTelRig(t)
	r.exec(`DELETE FROM account_node_links WHERE link_id = 'link-obs'`)
	if res := r.optIn(true, gwObserver); res.Status != gateway.StatusRefused || res.Reason != gateway.ReasonObserverNotOwned {
		t.Fatalf("on, not owned: %+v", res)
	}
	if n := r.count(`SELECT COUNT(*) FROM gateway_telemetry_nodes`); n != 0 {
		t.Fatalf("%d rows after a refused opt-in", n)
	}
	r.linkObserver(gwObserver)
	if res := r.optIn(true, gwObserver); res.Status != telemetryStatusOK {
		t.Fatalf("on, owned: %+v", res)
	}
	r.exec(`DELETE FROM account_node_links WHERE pubkey = ?`, strings.ToLower(gwObserver))
	if res := r.optIn(false, gwObserver); res.Status != telemetryStatusOK {
		t.Fatalf("off, the observer's link gone: %+v", res)
	}
	if n := r.count(`SELECT COUNT(*) FROM gateway_telemetry_nodes`); n != 0 {
		t.Fatalf("%d rows after turning off", n)
	}
}

// A row whose observer's link ended (or a Scout with no owner left) is not
// loaded: nothing is sent, nothing is noted, and the row stays. A link of
// another account's, or one only self-reported, does not count. Linked
// again, it is asked again.
func TestTelemetryPausedWithoutTheObserver(t *testing.T) {
	r := newTelRig(t)
	r.mustOptIn()
	r.tick(0)
	if len(r.pub.calls()) != 1 {
		t.Fatalf("%d published while owned, want 1", len(r.pub.calls()))
	}
	lastTry, _, _, _, _ := r.node()
	loaded := func(label string, want int) {
		t.Helper()
		if err := r.tr.loadNodes(context.Background()); err != nil {
			t.Fatalf("%s: %v", label, err)
		}
		if len(r.tr.nodes) != want {
			t.Fatalf("%s: %d repeaters loaded, want %d", label, len(r.tr.nodes), want)
		}
		if n := r.count(`SELECT COUNT(*) FROM gateway_telemetry_nodes`); n != 1 {
			t.Fatalf("%s: %d rows, want the 1 kept", label, n)
		}
	}
	r.exec(`UPDATE account_node_links SET status = 'removed', ended_at = 2, ended_by = 'owner' WHERE link_id = 'link-obs'`)
	loaded("the observer's link removed", 0)
	r.tick(2 * time.Hour)
	if len(r.pub.calls()) != 1 {
		t.Fatalf("%d published, want 1: asked while paused", len(r.pub.calls()))
	}
	nowTry, _, _, _, lastErr := r.node()
	if lastTry == nil || nowTry == nil || *nowTry != *lastTry || lastErr != nil {
		t.Fatalf("row changed while paused: try %s -> %s, error %s", ptrOr(lastTry), ptrOr(nowTry), ptrOr(lastErr))
	}
	other := strings.Repeat("e", 32)
	r.exec(`INSERT INTO accounts (account_id, created_at, last_login_at) VALUES (?, 1, 1)`, other)
	r.exec(`INSERT INTO account_node_links (link_id, account_id, pubkey, tier, method, status, proof_hash, created_at)
		VALUES ('link-other', ?, ?, 'verified', 'browser', 'active', 'proof', 1)`, other, strings.ToLower(gwObserver))
	loaded("another account's link", 0)
	r.exec(`INSERT INTO account_node_links (link_id, account_id, pubkey, tier, method, status, proof_hash, created_at)
		VALUES ('link-self', ?, ?, 'self_reported', 'admin_login', 'active', NULL, 1)`, gwAccount, strings.ToLower(gwObserver))
	loaded("a self-reported link", 0)
	r.exec(`DELETE FROM account_node_links WHERE link_id = 'link-self'`)
	r.linkObserver(gwObserver)
	loaded("linked again", 1)
	r.tick(time.Minute)
	if len(r.pub.calls()) != 2 {
		t.Fatalf("%d published, want 2: not asked once linked again", len(r.pub.calls()))
	}
}

// The runner's own command passes the last check like a browser's: built
// before the observer's link ended, it is refused there, and nothing goes
// out.
func TestTelemetryCommandRefusedOnceTheObserverIsNotOwned(t *testing.T) {
	r := newTelRig(t)
	r.exec(`DELETE FROM account_node_links WHERE link_id = 'link-obs'`)
	data, _ := json.Marshal(r.request(packet(t, gateway.PayloadReq, gateway.RouteDirect, 0x4f)))
	if res := r.runner.handleAs(context.Background(), data, logKindTelemetry); res.Status != gateway.StatusRefused || res.Reason != gateway.ReasonObserverNotOwned {
		t.Fatalf("result %+v", res)
	}
	if len(r.pub.calls()) != 0 {
		t.Fatal("published")
	}
}

// The observer's link may end after a round loaded its repeaters: the
// command is refused at the last check, observer_not_owned, and the row is
// noted nothing, as a paused one. Linked again, the next tick asks.
func TestTelemetryLinkEndedMidRoundNotesNothing(t *testing.T) {
	r := newTelRig(t)
	r.mustOptIn()
	r.tick(0)
	if len(r.pub.calls()) != 1 {
		t.Fatalf("%d published while owned, want 1", len(r.pub.calls()))
	}
	lastTry, _, _, _, _ := r.node()
	ctx := context.Background()
	r.clock = r.clock.Add(2 * time.Hour)
	r.observerOn(r.clock)
	if err := r.tr.loadNodes(ctx); err != nil || len(r.tr.nodes) != 1 {
		t.Fatalf("loaded %d: %v", len(r.tr.nodes), err)
	}
	r.exec(`UPDATE account_node_links SET status = 'removed', ended_at = 2, ended_by = 'owner' WHERE link_id = 'link-obs'`)
	budget, err := r.tr.newBudget(ctx, r.clock)
	if err != nil {
		t.Fatal(err)
	}
	for _, n := range r.tr.nodes {
		r.tr.runNode(ctx, n, r.clock, budget)
	}
	if len(r.pub.calls()) != 1 {
		t.Fatalf("%d published, want 1", len(r.pub.calls()))
	}
	if n := r.count(`SELECT COUNT(*) FROM gateway_log WHERE kind = ? AND reason = ?`, logKindTelemetry, gateway.ReasonObserverNotOwned); n != 1 {
		t.Fatalf("%d refused observer_not_owned, want 1", n)
	}
	nowTry, _, _, _, lastErr := r.node()
	if lastTry == nil || nowTry == nil || *nowTry != *lastTry || lastErr != nil {
		t.Fatalf("row noted: try %s -> %s, error %s", ptrOr(lastTry), ptrOr(nowTry), ptrOr(lastErr))
	}
	r.linkObserver(gwObserver)
	r.tick(time.Minute)
	if len(r.pub.calls()) != 2 {
		t.Fatalf("%d published, want 2: not asked once linked again", len(r.pub.calls()))
	}
}

// ptrOr prints what a nullable column holds, or "NULL", not the pointer.
func ptrOr[T any](p *T) string {
	if p == nil {
		return "NULL"
	}
	return fmt.Sprint(*p)
}
