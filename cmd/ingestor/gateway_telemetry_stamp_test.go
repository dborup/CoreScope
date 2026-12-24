package main

import (
	"encoding/hex"
	"strings"
	"testing"
	"time"

	"github.com/meshcore-analyzer/gateway"
)

// addRepeaterVia links and opts in one more repeater of the owner's through
// observer, a second observer kept fresh at the rig's clock.
func (r *telRig) addRepeaterVia(seed byte, observer string) string {
	r.t.Helper()
	r.linkObserver(observer)
	if err := r.store.UpsertObserverAt(observer, "bench2", "XXX", nil, ""); err != nil {
		r.t.Fatal(err)
	}
	r.observerFresh(observer)
	id, err := gateway.IdentityFromSeed(seedOf(seed))
	if err != nil {
		r.t.Fatal(err)
	}
	pk := hex.EncodeToString(id.PubKey[:])
	r.exec(`INSERT INTO account_node_links (link_id, account_id, pubkey, tier, method, status, proof_hash, created_at)
		VALUES (?, ?, ?, 'verified', 'browser', 'active', 'proof', 1)`, "link-"+pk[:8], gwAccount, pk)
	r.exec(`INSERT INTO nodes (public_key, name, role) VALUES (?, 'rep', 'repeater')`, pk)
	if res := r.optIn(true, observer, func(q *gateway.TelemetryRequest) { q.Target = pk }); res.Status != telemetryStatusOK {
		r.t.Fatalf("opt-in %s: %+v", pk[:8], res)
	}
	return pk
}

func (r *telRig) observerFresh(observer string) {
	r.t.Helper()
	d := &gateway.DownlinkStatus{V: 1, State: gateway.StateOn, BudgetMs: 36000, LeftMs: 36000}
	if err := r.store.UpdateObserverDownlink(observer, gwSource, d, r.clock); err != nil {
		r.t.Fatal(err)
	}
}

// Each repeater's request is stamped when it is built, not when the tick
// began: a publish that waits for its PUBACK does not age the next
// repeater's request past RequestTTL.
func TestTelemetryRequestsAreStampedWhenBuilt(t *testing.T) {
	r := newTelRig(t)
	r.mustOptIn()
	obs2 := strings.Repeat("C0", 32)
	other := r.addRepeaterVia(0x33, obs2)
	// Each publish takes longer than a request may live.
	r.pub.onPublish = func(string, []byte) { r.clock = r.clock.Add(gateway.RequestTTL + time.Second) }
	r.observerFresh(obs2)
	r.tick(0)
	if n := r.count(`SELECT COUNT(*) FROM gateway_log WHERE kind = ? AND status = ?`, logKindTelemetry, gateway.StatusPublished); n != 2 {
		t.Fatalf("%d telemetry requests published in the tick, want both", n)
	}
	if n := r.count(`SELECT COUNT(*) FROM gateway_log WHERE reason = ?`, reasonExpired); n != 0 {
		t.Fatalf("%d requests refused as expired", n)
	}
	for _, pk := range []string{r.repHex, other} {
		if n := r.count(`SELECT COUNT(*) FROM gateway_telemetry_nodes WHERE pubkey = ? AND last_error IS NULL AND try_id IS NOT NULL`, pk); n != 1 {
			t.Fatalf("%.8s: not awaited after the tick", pk)
		}
	}
}

// A request the gateway still finds too old never went out. It is not the
// turn's try: the next tick sends it, as after a busy observer.
func TestTelemetryAnExpiredRequestWaitsForTheNextTick(t *testing.T) {
	r := newTelRig(t)
	r.mustOptIn()
	// The gateway's clock runs past RequestTTL ahead of the runner's.
	r.runner.now = func() time.Time { return r.clock.Add(gateway.RequestTTL + time.Second) }
	r.tick(0)
	if n := r.count(`SELECT COUNT(*) FROM gateway_log WHERE reason = ?`, reasonExpired); n != 1 {
		t.Fatalf("%d requests refused as expired, want the one", n)
	}
	if lastTry, _, _, _, lastErr := r.node(); lastTry != nil || lastErr != nil {
		t.Fatalf("an expired request counted as the turn's try (last_try_at %v, last_error %v)", optInt(lastTry), optStr(lastErr))
	}
	r.runner.now = func() time.Time { return r.clock }
	r.tick(time.Second)
	if n := r.count(`SELECT COUNT(*) FROM gateway_log WHERE kind = ? AND status = ?`, logKindTelemetry, gateway.StatusPublished); n != 1 {
		t.Fatalf("%d published on the next tick, want 1", n)
	}
}

func optInt(p *int64) interface{} {
	if p == nil {
		return nil
	}
	return *p
}

func optStr(p *string) interface{} {
	if p == nil {
		return nil
	}
	return *p
}
