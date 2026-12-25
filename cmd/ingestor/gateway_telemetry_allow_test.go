package main

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/meshcore-analyzer/gateway"
)

// gateway.allowCompanions: background telemetry
// already on for an account that is not on the list is not asked any more.
// Its row stays, so it is asked again once the list allows the account.
func TestTelemetryAllowCompanions(t *testing.T) {
	r := newTelRig(t)
	r.mustOptIn()
	companion := strings.Repeat("c3", 32)
	r.exec(`INSERT INTO account_identities (identity_id, account_id, pubkey, added_at) VALUES (?, ?, ?, 1)`,
		strings.Repeat("d4", 16), gwAccount, companion)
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
	loaded("no list", 1)
	r.runner.cfg.AllowCompanions = []string{strings.Repeat("e5", 32)}
	loaded("another account's companion only", 0)
	r.runner.cfg.AllowCompanions = []string{strings.Repeat("e5", 32), strings.ToUpper(companion)}
	loaded("the account's companion listed, in upper case", 1)
	r.runner.cfg.AllowCompanions = []string{"not-a-key"}
	loaded("only a bad entry", 0)
	r.runner.cfg.AllowCompanions = []string{}
	loaded("an empty list", 1)
}

// Work the server accepted before the account lost access is refused too:
// the ingestor checks the list again before it publishes a command, and
// before it turns telemetry on or the automatic switch. A failed read
// counts as closed. Turning telemetry or the switch off still passes.
func TestGatewayAllowCompanions_QueuedWorkRefused(t *testing.T) {
	r := newTelRig(t)
	companion := strings.Repeat("c3", 32)
	r.exec(`INSERT INTO account_identities (identity_id, account_id, pubkey, added_at) VALUES (?, ?, ?, 1)`,
		strings.Repeat("d4", 16), gwAccount, companion)
	send := func(label, wantStatus, wantReason string) {
		t.Helper()
		before := len(r.pub.calls())
		// Past the observer's spacing, and the observer still fresh.
		r.clock = r.clock.Add(time.Minute)
		r.observerOn(r.clock)
		req := r.request(strings.ToLower(packet(t, gateway.PayloadPath, gateway.RouteDirect, 0x4f)))
		req.Target = gwTarget
		res := r.send(req)
		if res.Status != wantStatus || res.Reason != wantReason {
			t.Fatalf("%s: command %+v", label, res)
		}
		if published := len(r.pub.calls()) - before; (wantStatus == gateway.StatusPublished) != (published == 1) {
			t.Fatalf("%s: %d published", label, published)
		}
		if wantStatus == gateway.StatusRefused {
			if status, reason, _ := r.logRow(req.RequestID); status != gateway.StatusRefused || reason != wantReason {
				t.Fatalf("%s: log row %s %s", label, status, reason)
			}
		}
	}
	optIn := func(label string, on bool, wantStatus, wantReason string) {
		t.Helper()
		res := r.optIn(on, gwObserver)
		if res.Status != wantStatus || res.Reason != wantReason {
			t.Fatalf("%s: opt-in %v %+v", label, on, res)
		}
	}
	r.runner.cfg.AllowCompanions = []string{strings.ToUpper(companion)}
	send("listed", gateway.StatusPublished, "")
	optIn("listed", true, telemetryStatusOK, "")

	r.runner.cfg.AllowCompanions = []string{strings.Repeat("e5", 32)}
	send("not listed", gateway.StatusRefused, reasonGatewayClosed)
	optIn("not listed", true, gateway.StatusRefused, reasonGatewayClosed)
	// The owner's choice alone: set to true it makes the gateway act, so it
	// is refused as on is; set to false it passes as turning off does.
	choice := func(v bool) func(*gateway.TelemetryRequest) {
		return func(q *gateway.TelemetryRequest) { q.On, q.Observer, q.AutoSwitch = false, "", &v }
	}
	if res := r.optIn(false, "", choice(true)); res.Status != gateway.StatusRefused || res.Reason != reasonGatewayClosed ||
		r.count(`SELECT auto_switch FROM gateway_telemetry_nodes`) != 0 {
		t.Fatalf("not listed, the switch on: %+v", res)
	}
	r.exec(`UPDATE gateway_telemetry_nodes SET auto_switch = 1`)
	if res := r.optIn(false, "", choice(false)); res.Status != telemetryStatusOK || r.count(`SELECT auto_switch FROM gateway_telemetry_nodes`) != 0 {
		t.Fatalf("not listed, the switch off: %+v", res)
	}
	optIn("not listed, turning off", false, telemetryStatusOK, "")
	if n := r.count(`SELECT COUNT(*) FROM gateway_telemetry_nodes`); n != 0 {
		t.Fatalf("%d rows after turning off", n)
	}
	r.runner.cfg.AllowCompanions = []string{"not-a-key"}
	send("only a bad entry", gateway.StatusRefused, reasonGatewayClosed)

	// The companion removed: access ends with the next request.
	r.runner.cfg.AllowCompanions = []string{companion}
	r.exec(`DELETE FROM account_identities WHERE account_id = ?`, gwAccount)
	send("companion removed", gateway.StatusRefused, reasonGatewayClosed)

	// A read that fails counts as closed.
	r.exec(`INSERT INTO account_identities (identity_id, account_id, pubkey, added_at) VALUES (?, ?, ?, 1)`,
		strings.Repeat("d4", 16), gwAccount, companion)
	send("listed again", gateway.StatusPublished, "")
	r.exec(`ALTER TABLE account_identities RENAME TO account_identities_gone`)
	send("the read fails", gateway.StatusRefused, reasonGatewayClosed)
	optIn("the read fails", true, gateway.StatusRefused, reasonGatewayClosed)
	r.exec(`ALTER TABLE account_identities_gone RENAME TO account_identities`)

	// No list: no read at all, so a missing table does not matter.
	r.runner.cfg.AllowCompanions = nil
	r.exec(`ALTER TABLE account_identities RENAME TO account_identities_gone`)
	send("no list", gateway.StatusPublished, "")
}
