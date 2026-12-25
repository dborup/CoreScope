package main

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"

	"github.com/meshcore-analyzer/channelregistry/account"
	"github.com/meshcore-analyzer/gateway"
)

// The one exception to "a Scout is closed to other accounts" (§9, Q10): an
// account gateway.siteAdminAccounts names may send Ping and Guest status
// (REQ, ANON_REQ) to any repeater and through any Scout with downlink on,
// on the main site only, never CLI. Such a send is marked siteAdmin in the
// queue, so the ingestor checks it again and the audit log records it.

func siteAdminEnv(t *testing.T) *gwEnv {
	t.Helper()
	return newGwEnv(t, func(c *gateway.Config) { c.SiteAdminAccounts = []string{accAID} })
}

// sendTo posts tx for target through observer on the main listener.
func (e *gwEnv) sendTo(observer, target, tx string) (int, GatewayRefusal, string) {
	e.t.Helper()
	w := e.req("POST", "/api/gateway/tx", gwBody(observer, target, tx), withCookie(e.tok))
	var ref GatewayRefusal
	var ok GatewayTxResponse
	if w.Code == http.StatusAccepted {
		if err := json.Unmarshal(w.Body.Bytes(), &ok); err != nil {
			e.t.Fatal(err)
		}
	} else {
		json.Unmarshal(w.Body.Bytes(), &ref)
	}
	return w.Code, ref, ok.ID
}

func (e *gwEnv) queuedReq(id string) gateway.Request {
	e.t.Helper()
	for _, r := range e.queued() {
		if r.RequestID == id {
			return r
		}
	}
	e.t.Fatalf("request %s not queued", id)
	return gateway.Request{}
}

func TestGatewayTx_SiteAdminPingAndGuestStatusAnywhere(t *testing.T) {
	e := siteAdminEnv(t)
	other := pk789("2") // a repeater the account has no link to
	e.addNode(other, "Faraway", "repeater", true)
	scout := strings.Repeat("C1", 32) // a Scout of nobody's
	e.setObserver(scout, gateway.StateOn, 1, gwTestSource, e.clock)
	for _, c := range []struct {
		name             string
		observer, target string
		typ              int
		siteAdmin        bool
	}{
		{"a guest login to a repeater it does not own", gwTestObserver, other, gateway.PayloadAnonReq, true},
		{"a status request to a repeater it does not own", gwTestObserver, other, gateway.PayloadReq, true},
		{"a login through a Scout it does not own", scout, e.target, gateway.PayloadAnonReq, true},
		{"both not its own", scout, other, gateway.PayloadReq, true},
		{"its own repeater through its own Scout: no exception needed", gwTestObserver, e.target, gateway.PayloadReq, false},
	} {
		code, ref, id := e.sendTo(c.observer, c.target, gwPacket(t, c.typ, gateway.RouteDirect, destOf(t, c.target)))
		if code != http.StatusAccepted {
			t.Fatalf("%s: %d %+v", c.name, code, ref)
		}
		if got := e.queuedReq(id); got.SiteAdmin != c.siteAdmin || got.Via != "" {
			t.Fatalf("%s: queued siteAdmin %v via %q", c.name, got.SiteAdmin, got.Via)
		}
	}
}

// Anyone else is refused as before, and so is the admin where the
// exception does not reach: a node that is not a repeater, or hidden.
func TestGatewayTx_SiteAdminOnlyForTheListedAndOnlyRepeaters(t *testing.T) {
	other := pk789("2")
	for _, c := range []struct {
		name string
		list []string
	}{
		{"not listed", []string{strings.Repeat("7b", 16)}},
		{"no list", nil},
	} {
		e := newGwEnv(t, func(g *gateway.Config) { g.SiteAdminAccounts = c.list })
		e.addNode(other, "Faraway", "repeater", true)
		if code, ref, _ := e.sendTo(gwTestObserver, other, gwPacket(t, gateway.PayloadReq, gateway.RouteDirect, destOf(t, other))); code != http.StatusForbidden || ref.Reason != gwReasonNotOwner {
			t.Fatalf("%s, target: %d %+v", c.name, code, ref)
		}
		e.unlinkObserver()
		if code, ref, _ := e.send(e.req1()); code != http.StatusForbidden || ref.Reason != gateway.ReasonObserverNotOwned {
			t.Fatalf("%s, observer: %d %+v", c.name, code, ref)
		}
	}
	e := siteAdminEnv(t)
	comp := pk789("3")
	e.addNode(comp, "A companion", "companion", true)
	if code, ref, _ := e.sendTo(gwTestObserver, comp, gwPacket(t, gateway.PayloadReq, gateway.RouteDirect, destOf(t, comp))); code != http.StatusUnprocessableEntity || ref.Reason != gwReasonNotRepeater {
		t.Fatalf("a companion: %d %+v", code, ref)
	}
	// A repeater the site hides, by name or by the node blacklist, reads to
	// the admin as one it does not know.
	hid := pk789("4")
	e.addNode(hid, "Hill hidden", "repeater", true)
	e.srv.cfg.SetHiddenNamePrefixes([]string{"Hill"})
	if code, ref, _ := e.sendTo(gwTestObserver, hid, gwPacket(t, gateway.PayloadReq, gateway.RouteDirect, destOf(t, hid))); code != http.StatusUnprocessableEntity || ref.Reason != gwReasonNotRepeater {
		t.Fatalf("a hidden name: %d %+v", code, ref)
	}
	e.srv.cfg.SetHiddenNamePrefixes(nil)
	e.srv.cfg.SetNodeBlacklist([]string{strings.ToUpper(hid)})
	if code, ref, _ := e.sendTo(gwTestObserver, hid, gwPacket(t, gateway.PayloadReq, gateway.RouteDirect, destOf(t, hid))); code != http.StatusUnprocessableEntity || ref.Reason != gwReasonNotRepeater {
		t.Fatalf("blacklisted: %d %+v", code, ref)
	}
	e.srv.cfg.SetNodeBlacklist(nil)
	if len(e.queued()) != 0 {
		t.Fatalf("queued %d", len(e.queued()))
	}
}

// The admin's sends count against the same windows as anyone's.
func TestGatewayTx_SiteAdminSameLimits(t *testing.T) {
	e := newGwEnv(t, func(c *gateway.Config) {
		c.SiteAdminAccounts = []string{accAID}
		c.AccountPerHour, c.AccountBurst = 1, 1
	})
	other := pk789("2")
	e.addNode(other, "Faraway", "repeater", true)
	pkt := func() string { return gwPacket(t, gateway.PayloadReq, gateway.RouteDirect, destOf(t, other)) }
	if code, ref, _ := e.sendTo(gwTestObserver, other, pkt()); code != http.StatusAccepted {
		t.Fatalf("first: %d %+v", code, ref)
	}
	if code, ref, _ := e.sendTo(gwTestObserver, other, pkt()); code != http.StatusTooManyRequests || ref.Reason != "rate_limited" {
		t.Fatalf("second: %d %+v", code, ref)
	}
}

// The admin console's listener knows no exception: there the admin is
// an account like any other.
func TestGatewayTx_SiteAdminNotOnTheConsole(t *testing.T) {
	e := newCliEnv(t, func(c *gateway.Config) { c.SiteAdminAccounts = []string{accAID} })
	e.unlinkObserver()
	if code, ref, _ := e.cSend(e.req1()); code != http.StatusForbidden || ref.Reason != gateway.ReasonObserverNotOwned {
		t.Fatalf("console, a Scout not its own: %d %+v", code, ref)
	}
	e.linkObserver(gwTestObserver, 9)
	if code, ref, _ := e.cSend(e.cliPacket()); code != http.StatusAccepted {
		t.Fatalf("console CLI on its own: %d %+v", code, ref)
	}
}

// The site admin is offered every Scout with downlink on, on the main
// site; own_scouts still counts its own. The console offers its own only.
func TestGatewayObservers_SiteAdminSeesEveryScout(t *testing.T) {
	e := siteAdminEnv(t)
	e.unownedObservers()
	w := e.req("GET", "/api/gateway/observers", "", withCookie(e.tok))
	if got := observerIDs(w.Body.Bytes()); w.Code != http.StatusOK || len(got) != 5 {
		t.Fatalf("main: %d %v", w.Code, got)
	}
	if n, own := ownScouts(t, w.Body.Bytes()); n != 5 || own != 1 {
		t.Fatalf("main: %d listed, own_scouts %d", n, own)
	}
	// Each one not its own is marked siteAdmin, so the page keeps it to
	// Ping and Guest status; its own carries no mark.
	if got := siteAdminMarks(t, w.Body.Bytes()); len(got) != 4 || got[gwTestObserver] {
		t.Fatalf("main: marked %v", got)
	}
	// A blacklisted one stays hidden from the admin too.
	e.g.blacklisted = func(id string) bool { return strings.EqualFold(id, strings.Repeat("C1", 32)) }
	if got := observerIDs(e.req("GET", "/api/gateway/observers", "", withCookie(e.tok)).Body.Bytes()); len(got) != 4 {
		t.Fatalf("blacklisted C1: %v", got)
	}

	c := newCliEnv(t, func(g *gateway.Config) { g.SiteAdminAccounts = []string{accAID} })
	c.unownedObservers()
	w = c.con.cReq("GET", "/api/gateway/observers", "", withNamedCookie(account.ConsoleCookieName, c.ctok))
	if got := observerIDs(w.Body.Bytes()); w.Code != http.StatusOK || len(got) != 1 || got[0] != gwTestObserver {
		t.Fatalf("console: %d %v", w.Code, got)
	}
	if got := siteAdminMarks(t, w.Body.Bytes()); len(got) != 0 {
		t.Fatalf("console: marked %v", got)
	}
}

// siteAdminMarks is the ids of an observers answer marked siteAdmin.
func siteAdminMarks(t *testing.T, body []byte) map[string]bool {
	t.Helper()
	var got struct {
		Observers []struct {
			ID        string `json:"id"`
			SiteAdmin *bool  `json:"siteAdmin"`
		} `json:"observers"`
	}
	if err := json.Unmarshal(body, &got); err != nil {
		t.Fatal(err)
	}
	out := map[string]bool{}
	for _, o := range got.Observers {
		if o.SiteAdmin != nil {
			if !*o.SiteAdmin {
				t.Fatalf("%s: siteAdmin false is sent, not left out", o.ID)
			}
			out[o.ID] = true
		}
	}
	return out
}

// The routes and hops calls answer the site admin for any repeater,
// through every Scout, on the main site; anyone else still gets 403, and
// so does the admin on the console's listener.
func TestGatewayRoutesAndHops_SiteAdmin(t *testing.T) {
	e := newRoutesEnv(t)
	other := pk789("2")
	e.addNode(other, "Faraway", "repeater", true)
	scout := strings.Repeat("C1", 32)
	e.setObserver(scout, gateway.StateOn, 1, gwTestSource, e.clock)
	e.heard(other, 6, strings.ToLower(scout))
	e.heard(e.target, 4, strings.ToLower(scout))
	e.heard(other, 3) // its own observer too, weaker

	if code, _, body := e.routes(other); code != http.StatusForbidden {
		t.Fatalf("not an admin, routes: %d %s", code, body)
	}
	if code, _, body := e.hops(other); code != http.StatusForbidden {
		t.Fatalf("not an admin, hops: %d %s", code, body)
	}
	if _, got, body := e.routes(e.target); len(got.Routes) != 0 || strings.Contains(body, "siteAdmin") {
		t.Fatalf("not an admin, its own repeater through nobody's Scout: %s", body)
	}

	e.g.cfg.SiteAdminAccounts = []string{accAID}
	// Every route, the one through a Scout not its own marked siteAdmin.
	if code, got, body := e.routes(other); code != http.StatusOK || len(got.Routes) != 2 || got.Routes[0].Observer != scout ||
		!got.Routes[0].SiteAdmin || got.Routes[1].Observer != gwTestObserver || got.Routes[1].SiteAdmin {
		t.Fatalf("admin, routes: %d %s", code, body)
	}
	if _, got, body := e.routes(e.target); len(got.Routes) != 1 || got.Routes[0].Observer != scout {
		t.Fatalf("admin, its own repeater: %s", body)
	}
	e.g.hops.base = nil
	code, hops, body := e.hops(other)
	if code != http.StatusOK || len(hops.Observers) != 2 {
		t.Fatalf("admin, hops: %d %s", code, body)
	}
	for _, o := range hops.Observers {
		if o.SiteAdmin != (o.Observer == scout) {
			t.Fatalf("admin, hops: %s marked %v", o.Observer, o.SiteAdmin)
		}
	}

	c := newCliEnv(t, func(g *gateway.Config) { g.SiteAdminAccounts = []string{accAID} })
	c.addNode(other, "Faraway", "repeater", true)
	for _, path := range []string{consoleRoutesPrefix + other, consoleHopsPrefix + other} {
		if w := c.con.cReq("GET", path, "", withNamedCookie(account.ConsoleCookieName, c.ctok)); w.Code != http.StatusForbidden {
			t.Fatalf("console %s: %d %s", path, w.Code, w.Body)
		}
	}
}

// The account answer says so, for the page: gatewaySiteAdmin, absent for
// anyone else.
func TestAccount_GatewaySiteAdmin(t *testing.T) {
	e := siteAdminEnv(t)
	if body := e.req("GET", "/api/account", "", withCookie(e.tok)).Body.String(); !strings.Contains(body, `"gatewaySiteAdmin":true`) {
		t.Fatalf("admin: %.300s", body)
	}
	e.g.cfg.SiteAdminAccounts = nil
	if body := e.req("GET", "/api/account", "", withCookie(e.tok)).Body.String(); strings.Contains(body, `gatewaySiteAdmin`) {
		t.Fatalf("not an admin: %.300s", body)
	}
	// A list that closes the gateway to it (allowCompanions, read when
	// the service is built) wins: no flag.
	e = newGwEnv(t, func(c *gateway.Config) {
		c.SiteAdminAccounts = []string{accAID}
		c.AllowCompanions = []string{strings.Repeat("ab", 32)}
	})
	body := e.req("GET", "/api/account", "", withCookie(e.tok)).Body.String()
	if !strings.Contains(body, `"gatewayClosed":true`) || strings.Contains(body, `gatewaySiteAdmin`) {
		t.Fatalf("closed to it: %.300s", body)
	}
}
