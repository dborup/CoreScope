package main

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/meshcore-analyzer/gateway"
)

// CLI in phase 2 (docs/specs/gateway-downlink.md §9): the
// ingestor checks again what the server checked, because a link or a
// status can change between the two checks and the server's CLI window
// lives in memory. CLI goes out only when it came through the admin
// console's listener, through an observer the account owns by a verified
// link, whose status says cli: true, and within gateway.cliPerHour counted
// from the log. The log records the listener.

// newCliRig is newGwRig with allowCli on, the observer's node linked
// (verified) to the account and its status saying cli: true.
func newCliRig(t *testing.T) *gwRig {
	t.Helper()
	r := newGwRig(t)
	r.runner.cfg.AllowCli = true
	r.exec(`INSERT INTO account_node_links (link_id, account_id, pubkey, tier, method, status, proof_hash, created_at)
		VALUES ('link-obs', ?, ?, 'verified', 'browser', 'active', 'proof', 1)`, gwAccount, strings.ToLower(gwObserver))
	r.observerCli(true)
	return r
}

// observerCli reports the observer on, now, with cli as given.
func (r *gwRig) observerCli(cli bool) {
	r.t.Helper()
	d := &gateway.DownlinkStatus{V: 1, State: gateway.StateOn, BudgetMs: 36000, LeftMs: 36000, CLI: cli}
	if err := r.store.UpdateObserverDownlink(gwObserver, gwSource, d, r.clock); err != nil {
		r.t.Fatal(err)
	}
}

// cliRequest is a CLI packet to the target through the console.
func (r *gwRig) cliRequest() gateway.Request {
	req := r.request(packet(r.t, gateway.PayloadTxtMsg, gateway.RouteDirect, 0x4f))
	req.Via = gateway.ViaConsole
	return req
}

func (r *gwRig) logVia(id string) string {
	r.t.Helper()
	var via *string
	if err := r.store.db.QueryRow(`SELECT via FROM gateway_log WHERE id = ?`, id).Scan(&via); err != nil {
		r.t.Fatalf("log row %s: %v", id, err)
	}
	if via == nil {
		return ""
	}
	return *via
}

func TestGatewayCliGoesOutFromTheConsole(t *testing.T) {
	r := newCliRig(t)
	req := r.cliRequest()
	if res := r.send(req); res.Status != gateway.StatusPublished {
		t.Fatalf("result %+v", res)
	}
	if len(r.pub.calls()) != 1 {
		t.Fatalf("published %d", len(r.pub.calls()))
	}
	if via := r.logVia(req.RequestID); via != gateway.ViaConsole {
		t.Fatalf("log via %q", via)
	}
	if n := r.count(`SELECT COUNT(*) FROM gateway_log WHERE id = ? AND payload_type = ?`, req.RequestID, gateway.PayloadTxtMsg); n != 1 {
		t.Fatal("the log row is not a TXT_MSG")
	}
}

// The log records the listener of every command, CLI or not.
func TestGatewayLogsTheListener(t *testing.T) {
	r := newGwRig(t)
	main := r.request(packet(t, gateway.PayloadReq, gateway.RouteDirect, 0x4f))
	if res := r.send(main); res.Status != gateway.StatusPublished {
		t.Fatalf("main %+v", res)
	}
	r.clock = r.clock.Add(4 * time.Second) // past the observer's spacing
	r.observerOn(r.clock)
	console := r.request(packet(t, gateway.PayloadReq, gateway.RouteDirect, 0x4f))
	console.Via = gateway.ViaConsole
	if res := r.send(console); res.Status != gateway.StatusPublished {
		t.Fatalf("console %+v", res)
	}
	if v := r.logVia(main.RequestID); v != "" {
		t.Fatalf("main listener logged as %q", v)
	}
	if v := r.logVia(console.RequestID); v != gateway.ViaConsole {
		t.Fatalf("console logged as %q", v)
	}
	// A refused request records it too.
	bad := r.request("01004f792eaef9afa7d7005c99cd690a35792ce0619b") // REQ as FLOOD
	bad.Via = gateway.ViaConsole
	if res := r.send(bad); res.Status != gateway.StatusRefused {
		t.Fatalf("bad %+v", res)
	}
	if v := r.logVia(bad.RequestID); v != gateway.ViaConsole {
		t.Fatalf("refused request logged as %q", v)
	}
}

func TestGatewayCliRefusals(t *testing.T) {
	cases := []struct {
		name   string
		setup  func(r *gwRig, req *gateway.Request)
		reason string
	}{
		{"allowCli off", func(r *gwRig, req *gateway.Request) { r.runner.cfg.AllowCli = false }, reasonCliDisabled},
		{"from the main listener", func(r *gwRig, req *gateway.Request) { req.Via = "" }, gateway.ReasonCliConsoleOnly},
		{"observer not linked", func(r *gwRig, req *gateway.Request) {
			r.exec(`DELETE FROM account_node_links WHERE link_id = 'link-obs'`)
		}, gateway.ReasonObserverNotOwned},
		{"observer link ended since the server's check", func(r *gwRig, req *gateway.Request) {
			r.exec(`UPDATE account_node_links SET status = 'removed', ended_at = 2, ended_by = 'admin' WHERE link_id = 'link-obs'`)
		}, gateway.ReasonObserverNotOwned},
		{"observer link only self-reported", func(r *gwRig, req *gateway.Request) {
			r.exec(`UPDATE account_node_links SET tier = 'self_reported', proof_hash = NULL WHERE link_id = 'link-obs'`)
		}, gateway.ReasonObserverNotOwned},
		{"observer linked to another account", func(r *gwRig, req *gateway.Request) {
			r.exec(`INSERT INTO accounts (account_id, created_at, last_login_at) VALUES (?, 1, 1)`, strings.Repeat("c", 32))
			r.exec(`UPDATE account_node_links SET account_id = ? WHERE link_id = 'link-obs'`, strings.Repeat("c", 32))
		}, gateway.ReasonObserverNotOwned},
		{"observer status without cli", func(r *gwRig, req *gateway.Request) { r.observerCli(false) }, gateway.ReasonObserverNoCli},
		{"observer cli unknown (older database row)", func(r *gwRig, req *gateway.Request) {
			r.exec(`UPDATE observers SET downlink_cli = NULL`)
		}, gateway.ReasonObserverNoCli},
		// The target's link comes first, so a non-owner learns nothing about
		// the observer.
		{"neither linked", func(r *gwRig, req *gateway.Request) {
			r.exec(`DELETE FROM account_node_links`)
		}, reasonNotOwner},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			r := newCliRig(t)
			req := r.cliRequest()
			c.setup(r, &req)
			res := r.send(req)
			if res.Status != gateway.StatusRefused || res.Reason != c.reason {
				t.Fatalf("result %+v, want refused %q", res, c.reason)
			}
			if len(r.pub.calls()) != 0 {
				t.Fatal("a refused request was published")
			}
			if status, reason, _ := r.logRow(req.RequestID); status != gateway.StatusRefused || reason != c.reason {
				t.Fatalf("log %q %q", status, reason)
			}
		})
	}
}

// A non-CLI packet needs none of it: phase 1 stays as it was.
func TestGatewayCliChecksApplyToCliOnly(t *testing.T) {
	r := newGwRig(t)
	r.observerCli(false)
	if res := r.send(r.request(packet(t, gateway.PayloadReq, gateway.RouteDirect, 0x4f))); res.Status != gateway.StatusPublished {
		t.Fatalf("REQ through an observer the account does not own, without cli: %+v", res)
	}
}

// seedCli logs n CLI commands of account handed to a broker at at.
func seedCli(t *testing.T, s *Store, n int, account string, at int64, mod func(*gatewayLogEntry)) {
	t.Helper()
	for i := 0; i < n; i++ {
		id, _ := gateway.NewCommandID()
		e := gatewayLogEntry{ID: id, CreatedAt: at, AccountID: account, Observer: strings.Repeat("C", 64), Target: gwTarget,
			Source: gwSource, Route: 2, PayloadType: gateway.PayloadTxtMsg, Len: 22, PacketHash: id[:16],
			Status: gateway.StatusPublished, PublishedAt: at, Via: gateway.ViaConsole}
		if mod != nil {
			mod(&e)
		}
		if err := s.InsertGatewayLog(context.Background(), e); err != nil {
			t.Fatal(err)
		}
	}
}

func TestGatewayCliLimit(t *testing.T) {
	r := newCliRig(t)
	at := r.clock.Add(-30 * time.Minute).Unix()
	// None of these count: another account's CLI, the account's REQs,
	// its refused CLI, and telemetry.
	seedCli(t, r.store, 40, strings.Repeat("d", 32), at, nil)
	seedCli(t, r.store, 5, gwAccount, at, func(e *gatewayLogEntry) { e.PayloadType = gateway.PayloadReq })
	seedCli(t, r.store, 5, gwAccount, at, func(e *gatewayLogEntry) { e.Status, e.PublishedAt = gateway.StatusRefused, 0 })
	seedCli(t, r.store, 5, gwAccount, at, func(e *gatewayLogEntry) { e.Kind = logKindTelemetry })
	seedCli(t, r.store, 29, gwAccount, at, nil)
	if res := r.send(r.cliRequest()); res.Status != gateway.StatusPublished {
		t.Fatalf("30th CLI in an hour %+v", res)
	}
	r.clock = r.clock.Add(4 * time.Second)
	r.observerCli(true)
	if res := r.send(r.cliRequest()); res.Reason != reasonCliLimit {
		t.Fatalf("31st CLI in an hour %+v", res)
	}
	// A REQ is still within the account's limit.
	if res := r.send(r.request(packet(t, gateway.PayloadReq, gateway.RouteDirect, 0x4f))); res.Status != gateway.StatusPublished {
		t.Fatalf("REQ at the CLI limit %+v", res)
	}
	r.clock = r.clock.Add(31 * time.Minute)
	r.observerCli(true)
	if res := r.send(r.cliRequest()); res.Status != gateway.StatusPublished {
		t.Fatalf("after the hour %+v", res)
	}
	r.runner.limits.CliPerHour = 1
	r.clock = r.clock.Add(4 * time.Second)
	r.observerCli(true)
	if res := r.send(r.cliRequest()); res.Reason != reasonCliLimit {
		t.Fatalf("cliPerHour 1, second CLI %+v", res)
	}
}
