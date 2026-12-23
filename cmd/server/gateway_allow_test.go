package main

import (
	"encoding/json"
	"net/http"
	"path/filepath"
	"strings"
	"testing"

	"github.com/gorilla/mux"
	"github.com/meshcore-analyzer/channelregistry"
	"github.com/meshcore-analyzer/channelregistry/account"
	"github.com/meshcore-analyzer/gateway"
)

// gateway.allowCompanions: with the list set, only
// an account that has one of its companions may use the gateway, and to
// every other account it looks off: the observers list, sending (main and
// console), the admin console and its hand-over, turning background
// telemetry on and the account page's admin keys. Unset or empty, nothing
// changes (§9).

// allowOnly sets gateway.allowCompanions to keys and applies it the way the
// service does at start.
func (e *gwEnv) allowOnly(keys ...string) {
	e.t.Helper()
	e.srv.cfg.Gateway.AllowCompanions = keys
	e.g.allowFrom(e.srv.cfg.Gateway)
}

// gatewayClosed reads GET /api/account for tok and returns its
// gatewayClosed, failing if the field is there while false.
func (e *gwEnv) gatewayClosed(tok string) bool {
	e.t.Helper()
	w := e.req("GET", "/api/account", "", withCookie(tok))
	if w.Code != http.StatusOK {
		e.t.Fatalf("account: %d %s", w.Code, w.Body)
	}
	var got AccountResponse
	if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil {
		e.t.Fatal(err)
	}
	if !got.GatewayClosed && strings.Contains(w.Body.String(), "gatewayClosed") {
		e.t.Fatalf("gatewayClosed sent while false: %s", w.Body)
	}
	return got.GatewayClosed
}

func TestGatewayAllowCompanions_ReadAtStart(t *testing.T) {
	q := channelregistry.NewQueue(gateway.QueueDir(filepath.Join(t.TempDir(), "meshcore.db")))
	g := newGatewayService(&gateway.Config{Enabled: gwOn(), AllowCompanions: []string{strings.ToUpper(pk789("a")), "nope", pk789("a")}}, true, q)
	if !g.restricted || len(g.allow) != 1 || g.allow[0] != pk789("a") {
		t.Fatalf("restricted %v, allow %v", g.restricted, g.allow)
	}
	g = newGatewayService(&gateway.Config{Enabled: gwOn()}, true, q)
	if g.restricted || g.allow != nil {
		t.Fatalf("no list: restricted %v, allow %v", g.restricted, g.allow)
	}
}

func TestGatewayAllowCompanions_OtherAccountsSeeTheGatewayOff(t *testing.T) {
	e := newCliEnv(t, nil)
	observersCode := func(tok string) int {
		return e.req("GET", "/api/gateway/observers", "", withCookie(tok)).Code
	}
	consoleObserversCode := func() int {
		return e.con.cReq("GET", "/api/gateway/observers", "", withNamedCookie(account.ConsoleCookieName, e.ctok)).Code
	}
	adminKeysCode := func() int {
		return e.req("GET", "/api/account/nodes/"+e.target+"/admin-keys", "", withCookie(e.tok)).Code
	}
	open := func(label string) {
		t.Helper()
		if code, ref, _ := e.send(e.req1()); code != http.StatusAccepted {
			t.Fatalf("%s: send %d %+v", label, code, ref)
		}
		if code := observersCode(e.tok); code != http.StatusOK {
			t.Fatalf("%s: observers %d", label, code)
		}
		if code, ref, _ := e.cSend(e.cliPacket()); code != http.StatusAccepted {
			t.Fatalf("%s: console CLI %d %+v", label, code, ref)
		}
		if code := consoleObserversCode(); code != http.StatusOK {
			t.Fatalf("%s: console observers %d", label, code)
		}
		if tok, w := e.con.handover(); tok == "" {
			t.Fatalf("%s: hand-over %d %q", label, w.Code, location(w))
		}
		if code := adminKeysCode(); code != http.StatusOK {
			t.Fatalf("%s: admin keys %d", label, code)
		}
		if e.gatewayClosed(e.tok) {
			t.Fatalf("%s: the account is told the gateway is closed", label)
		}
	}
	closed := func(label string) {
		t.Helper()
		before := len(e.queued())
		if code, ref, _ := e.send(e.req1()); code != http.StatusNotFound || ref.Reason != "" {
			t.Fatalf("%s: send %d %+v", label, code, ref)
		}
		if code := observersCode(e.tok); code != http.StatusNotFound {
			t.Fatalf("%s: observers %d", label, code)
		}
		if code, ref, _ := e.cSend(e.cliPacket()); code != http.StatusNotFound || ref.Reason != "" {
			t.Fatalf("%s: console CLI %d %+v", label, code, ref)
		}
		if code, _, _ := e.cSend(e.req1()); code != http.StatusNotFound {
			t.Fatalf("%s: console request %d", label, code)
		}
		if code := consoleObserversCode(); code != http.StatusNotFound {
			t.Fatalf("%s: console observers %d", label, code)
		}
		if w := e.con.nav(testNode); w.Code != http.StatusSeeOther || location(w) != backTo(testNode, "unavailable") {
			t.Fatalf("%s: hand-over %d %q", label, w.Code, location(w))
		}
		if code := adminKeysCode(); code != http.StatusNotFound {
			t.Fatalf("%s: admin keys %d", label, code)
		}
		if !e.gatewayClosed(e.tok) {
			t.Fatalf("%s: the account is not told the gateway is closed", label)
		}
		if after := len(e.queued()); after != before {
			t.Fatalf("%s: %d requests queued", label, after-before)
		}
	}

	open("no list")
	e.allowOnly()
	open("an empty list")
	e.allowOnly(pk789("b"))
	closed("another account's companion only")
	e.allowOnly(pk789("b"), strings.ToUpper(pk789("a")))
	open("the account's companion listed, in upper case")
	// A list with no usable key closes the gateway to everyone: a typo must
	// not open it.
	e.allowOnly("not-a-key")
	closed("only a bad entry")

	// Per account: a second account, not on the list, while the first is.
	e.allowOnly(pk789("a"))
	other := e.signedInAs(pk789("c"), accOtherAID, "e000000000000009")
	if code := observersCode(other); code != http.StatusNotFound {
		t.Fatalf("an account not on the list: observers %d", code)
	}
	if !e.gatewayClosed(other) {
		t.Fatal("an account not on the list is not told the gateway is closed")
	}
	if code := observersCode(e.tok); code != http.StatusOK || e.gatewayClosed(e.tok) {
		t.Fatalf("the listed account: observers %d", code)
	}
	if w := e.req("GET", "/api/gateway/observers", ""); w.Code != http.StatusUnauthorized {
		t.Fatalf("signed out: %d", w.Code)
	}
}

// A console session made before the list closed the gateway to its account
// is no use: every console route that reads the session answers 404, as
// with the gateway off, and a hand-over made before is not exchanged.
// Signing out still works.
func TestGatewayAllowCompanions_ConsoleSessionClosed(t *testing.T) {
	e := newCliEnv(t, nil)
	hand, w := e.con.handover()
	if hand == "" {
		t.Fatalf("hand-over: %d %q", w.Code, location(w))
	}
	reached := 0
	r := mux.NewRouter()
	r.PathPrefix("/").HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		reached++
		writeJSON(w, struct{}{})
	})
	e.con.withMainRouter(r)
	routes := []string{"/api/console/me", "/api/console/nodes", "/api/console/nodes/" + e.target + "/admin-keys",
		"/api/console/nodes/" + e.target + "/direct-observers", "/api/stats"}
	codes := func() []int {
		var got []int
		for _, p := range routes {
			got = append(got, e.con.dataReq(e.ctok, p).Code)
		}
		return got
	}
	if got := codes(); got[0] != http.StatusOK || got[1] != http.StatusOK || got[2] != http.StatusOK || got[4] != http.StatusOK || reached != 1 {
		t.Fatalf("open: %v, data reached %d", got, reached)
	}
	e.allowOnly(pk789("b"))
	for i, code := range codes() {
		if code != http.StatusNotFound {
			t.Fatalf("closed: %s %d", routes[i], code)
		}
	}
	if reached != 1 {
		t.Fatal("closed: the data route reached MeshView's router")
	}
	w = e.con.exchange(hand)
	if c := namedCookie(w, account.ConsoleCookieName); w.Code != http.StatusNotFound || (c != nil && c.Value != "") {
		t.Fatalf("closed: exchange %d %s", w.Code, w.Body)
	}
	if w := e.con.cReq("POST", "/api/console/sign-out", "", withNamedCookie(account.ConsoleCookieName, e.ctok)); w.Code != http.StatusNoContent {
		t.Fatalf("closed: sign-out %d", w.Code)
	}
	// Opened again, the same session works.
	e.allowOnly(pk789("b"), pk789("a"))
	if code := e.con.me(e.ctok).Code; code != http.StatusOK {
		t.Fatalf("opened again: me %d", code)
	}
}

// The list stops new background telemetry only: a verified owner who is
// not on it can still turn theirs off (the ingestor no longer asks it
// meanwhile, cmd/ingestor's TestTelemetryAllowCompanions).
func TestGatewayAllowCompanions_TelemetryOptIn(t *testing.T) {
	e := newGwTelEnv(t, nil)
	e.allowOnly(pk789("b"))
	if code, ref, _ := e.turnOn(); code != http.StatusNotFound || ref.Reason != "" {
		t.Fatalf("not on the list: %d %+v", code, ref)
	}
	if n := len(e.telQueued()); n != 0 {
		t.Fatalf("%d telemetry requests queued", n)
	}
	if code, ref, _ := e.set(gwTelBody(e.target, "", false)); code != http.StatusAccepted {
		t.Fatalf("turning off, not on the list: %d %+v", code, ref)
	}
	if q := e.telQueued(); len(q) != 1 || q[0].On {
		t.Fatalf("queued %+v", q)
	}
	// Still only a verified owner may turn it off.
	if _, err := e.srv.db.conn.Exec(`DELETE FROM account_node_links WHERE account_id = ? AND pubkey = ?`, accAID, e.target); err != nil {
		t.Fatal(err)
	}
	if code, ref, _ := e.set(gwTelBody(e.target, "", false)); code != http.StatusForbidden || ref.Reason != gwReasonNotOwner {
		t.Fatalf("turning off, not an owner: %d %+v", code, ref)
	}
	// Turning on, the list comes before the ownership check: 404 as when off.
	if code, ref, _ := e.turnOn(); code != http.StatusNotFound || ref.Reason != "" {
		t.Fatalf("turning on, not an owner and not on the list: %d %+v", code, ref)
	}
	if _, err := e.srv.db.conn.Exec(`INSERT INTO account_node_links (link_id, account_id, pubkey, tier, method, status, proof_hash, created_at)
		VALUES (?, ?, ?, 'verified', 'manual', 'active', 'ab12cd34ef567890', ?)`, lnkID(2), accAID, e.target, e.now.UnixMilli()); err != nil {
		t.Fatal(err)
	}
	e.allowOnly(pk789("a"))
	if code, ref, _ := e.turnOn(); code != http.StatusAccepted {
		t.Fatalf("on the list: %d %+v", code, ref)
	}
}

// With the gateway off there is nothing to close: the account carries no
// gatewayClosed, whatever the list says.
func TestGatewayAllowCompanions_OffGatewayIsNotClosed(t *testing.T) {
	e := newGwEnv(t, nil)
	e.allowOnly(pk789("b"))
	e.g.enabled = false
	if e.gatewayClosed(e.tok) {
		t.Fatal("gatewayClosed with the gateway off")
	}
}
