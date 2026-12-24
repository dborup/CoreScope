package main

import (
	"net/http"
	"strings"
	"testing"

	"github.com/meshcore-analyzer/channelregistry/account"
	"github.com/meshcore-analyzer/gateway"
)

// A Scout is closed: every command goes only through an observer whose
// node the account owns, that is has an active verified link to (§9).

// unlinkObserver ends the account's link to the test observer's node, as
// newGwEnv made it.
func (e *gwEnv) unlinkObserver() {
	e.t.Helper()
	if _, err := e.srv.db.conn.Exec(`DELETE FROM account_node_links WHERE link_id = ?`, lnkID(9)); err != nil {
		e.t.Fatal(err)
	}
}

// linkObserver links observer id's node to the account (verified) with
// link n, so a test of another check gets past the ownership one.
func (e *gwEnv) linkObserver(id string, n int) {
	e.t.Helper()
	e.linkFixture(lnkID(n), accAID, strings.ToLower(id), account.TierVerified, e.now)
}

// Every kind through an observer the account does not own is refused 403
// observer_not_owned: a REQ and an ANON_REQ (a login), with no link to the
// observer's node, a self-reported one, another account's or one that was
// removed. Nothing is queued and nothing is charged: once linked, the
// account's whole burst still goes.
func TestGatewayTx_ObserverMustBeOwned(t *testing.T) {
	e := newGwEnv(t, nil)
	dest := destOf(t, e.target)
	kinds := map[string]func() string{
		"a REQ":       func() string { return gwPacket(t, gateway.PayloadReq, gateway.RouteDirect, dest) },
		"an ANON_REQ": func() string { return gwPacket(t, gateway.PayloadAnonReq, gateway.RouteDirect, dest) },
	}
	refused := func(how string) {
		t.Helper()
		for name, tx := range kinds {
			for i := 0; i < gateway.DefaultAccountBurst; i++ {
				if code, ref, _ := e.send(tx()); code != http.StatusForbidden || ref.Reason != gateway.ReasonObserverNotOwned {
					t.Fatalf("%s, %s: %d %+v", name, how, code, ref)
				}
			}
		}
	}
	obs := strings.ToLower(gwTestObserver)
	e.unlinkObserver()
	refused("not linked")
	e.linkFixture(lnkID(10), accAID, obs, account.TierSelfReported, e.now)
	refused("self-reported")
	if _, err := e.srv.db.conn.Exec(`DELETE FROM account_node_links WHERE link_id = ?`, lnkID(10)); err != nil {
		t.Fatal(err)
	}
	other := strings.Repeat("7b", 16)
	seedAccount1129(t, e.srv.db.conn, other, pk789("b"), nil, e.now.UnixMilli())
	e.linkFixture(lnkID(11), other, obs, account.TierVerified, e.now)
	refused("another account's")
	e.linkFixture(lnkID(12), accAID, obs, account.TierVerified, e.now)
	if _, err := e.srv.db.conn.Exec(`UPDATE account_node_links SET status = 'removed', ended_at = ? WHERE link_id = ?`, e.now.UnixMilli(), lnkID(12)); err != nil {
		t.Fatal(err)
	}
	refused("removed")
	if n := len(e.queued()); n != 0 {
		t.Fatalf("queued %d", n)
	}
	// Linked: the whole burst goes, so nothing refused was charged.
	e.linkFixture(lnkID(13), accAID, obs, account.TierVerified, e.now)
	for i := 0; i < gateway.DefaultAccountBurst; i++ {
		if code, ref, _ := e.send(kinds["a REQ"]()); code != http.StatusAccepted {
			t.Fatalf("send %d once linked: %d %+v", i, code, ref)
		}
	}
}

// The target's link comes first: an account that owns neither learns
// nothing about the observer.
func TestGatewayTx_TargetBeforeObserver(t *testing.T) {
	e := newGwEnv(t, nil)
	e.unlinkObserver()
	if _, err := e.srv.db.conn.Exec(`DELETE FROM account_node_links WHERE link_id = ?`, lnkID(1)); err != nil {
		t.Fatal(err)
	}
	if code, ref, _ := e.send(e.req1()); code != http.StatusForbidden || ref.Reason != gwReasonNotOwner {
		t.Fatalf("neither linked: %d %+v", code, ref)
	}
}

// The console's listener has the same rule for every kind: a REQ through
// an observer the account does not own is refused as a CLI command is.
func TestGatewayCli_ConsoleObserverMustBeOwned(t *testing.T) {
	e := newCliEnv(t, nil)
	e.unlinkObserver()
	for name, tx := range map[string]string{"a REQ": e.req1(), "a CLI command": e.cliPacket()} {
		if code, ref, _ := e.cSend(tx); code != http.StatusForbidden || ref.Reason != gateway.ReasonObserverNotOwned {
			t.Errorf("%s: %d %+v", name, code, ref)
		}
	}
	if n := len(e.queued()); n != 0 {
		t.Fatalf("queued %d", n)
	}
}

// Background telemetry goes only through an observer whose node the
// account owns: turning it on through another is refused 403
// observer_not_owned with nothing queued. Turning it off, and the owner's
// choice of the switch set to false, need no such link: a paused owner can
// always stop it.
func TestGatewayTelemetry_OnNeedsTheObserverOwned(t *testing.T) {
	e := newGwTelEnv(t, nil)
	e.unlinkObserver()
	if code, ref, _ := e.set(gwTelBody(e.target, gwTestObserver, true)); code != http.StatusForbidden || ref.Reason != gateway.ReasonObserverNotOwned {
		t.Fatalf("on, not owned: %d %+v", code, ref)
	}
	if n := len(e.telQueued()); n != 0 {
		t.Fatalf("queued %d", n)
	}
	// A self-reported link to the observer's node is no ownership either.
	e.linkFixture(lnkID(12), accAID, strings.ToLower(gwTestObserver), account.TierSelfReported, e.now)
	if code, ref, _ := e.set(gwTelBody(e.target, gwTestObserver, true)); code != http.StatusForbidden || ref.Reason != gateway.ReasonObserverNotOwned {
		t.Fatalf("on, self-reported: %d %+v", code, ref)
	}
	if n := len(e.telQueued()); n != 0 {
		t.Fatalf("queued %d after a self-reported link", n)
	}
	if _, err := e.srv.db.conn.Exec(`DELETE FROM account_node_links WHERE link_id = ?`, lnkID(12)); err != nil {
		t.Fatal(err)
	}
	if code, ref, _ := e.set(gwTelBody(e.target, gwTestObserver, false)); code != http.StatusAccepted {
		t.Fatalf("off, not owned: %d %+v", code, ref)
	}
	if code, ref, _ := e.set(`{"target":"` + e.target + `","autoSwitch":false}`); code != http.StatusAccepted {
		t.Fatalf("the switch to false, not owned: %d %+v", code, ref)
	}
	if q := e.telQueued(); len(q) != 2 || q[0].On || q[1].On {
		t.Fatalf("queued %+v", q)
	}
	e.linkObserver(gwTestObserver, 13)
	if code, ref, _ := e.set(gwTelBody(e.target, gwTestObserver, true)); code != http.StatusAccepted {
		t.Fatalf("on, owned: %d %+v", code, ref)
	}
}

// A repeater opted in through an observer its account no longer owns (the
// link ended, or the Scout has no owner left) is paused: the runner leaves
// it out, the owner's answer says paused "observer_not_owned", and no
// answer gives a next time (null), the public's and the Scout's list
// included; the list still names it, with its last turn. Linked again,
// it is asked again and the times come back.
func TestGatewayTelemetry_PausedWithoutTheObserver(t *testing.T) {
	e := newGwTelEnv(t, nil)
	now := e.clock.Unix()
	e.scoutOptIn(e.target, gwTestObserver, now-55)
	e.unlinkObserver()
	w, got := e.get("/api/gateway/telemetry/" + e.target)
	if w.Code != http.StatusOK || got.Paused == nil || *got.Paused != gateway.ReasonObserverNotOwned || got.Schedule.NextAt != nil {
		t.Fatalf("owner: %d %s", w.Code, w.Body)
	}
	for _, f := range got.Schedule.FollowUps {
		if f.NextAt != nil {
			t.Fatalf("owner follow-up %+v", f)
		}
	}
	if w, pub := e.gwPublic(e.target); w.Code != http.StatusOK || !pub.Enabled || pub.Schedule.NextAt != nil || strings.Contains(w.Body.String(), `"paused"`) {
		t.Fatalf("public: %d %s", w.Code, w.Body)
	}
	if w, list := e.scoutList(gwTestObserver); w.Code != http.StatusOK || len(list.Repeaters) != 1 || list.Repeaters[0].NextAt != nil || list.Repeaters[0].LastTryAt == nil {
		t.Fatalf("scout list: %d %s", w.Code, w.Body)
	}
	// Another account's link to the observer does not count: a Scout is
	// owned by each account that links it, for itself.
	other := strings.Repeat("7b", 16)
	seedAccount1129(t, e.srv.db.conn, other, pk789("b"), nil, e.now.UnixMilli())
	e.linkFixture(lnkID(31), other, strings.ToLower(gwTestObserver), account.TierVerified, e.now)
	if _, got := e.get("/api/gateway/telemetry/" + e.target); got.Paused == nil {
		t.Fatal("another account's link unpaused it")
	}
	e.linkObserver(gwTestObserver, 13)
	w, got = e.get("/api/gateway/telemetry/" + e.target)
	if got.Paused != nil || got.Schedule.NextAt == nil || !strings.Contains(w.Body.String(), `"paused":null`) {
		t.Fatalf("linked again: %s", w.Body)
	}
	if _, pub := e.gwPublic(e.target); pub.Schedule.NextAt == nil {
		t.Fatal("public: no next turn once linked")
	}
}

// The automatic switch moves a repeater only to a route through an
// observer whose node the account owns: with the bench observer's link
// ended, its routes are not taken; linked again, they are.
func TestTelemetrySwitch_OnlyThroughAnOwnedObserver(t *testing.T) {
	e, _ := switchEnv(t)
	e.seedSwitch(gwTestObserver, "")
	e.unlinkObserver()
	if n := e.switchPass(); n != 0 {
		t.Fatalf("not owned: queued %d %+v", n, e.telQueued())
	}
	e.linkObserver(gwTestObserver, 13)
	if n := e.switchPass(); n != 1 || e.telQueued()[0].Hop != "3333" {
		t.Fatalf("owned: queued %d %+v", n, e.telQueued())
	}
}
