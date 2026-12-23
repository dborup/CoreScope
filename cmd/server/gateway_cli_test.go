package main

import (
	"database/sql"
	"encoding/json"
	"net/http"
	"strings"
	"testing"

	"github.com/meshcore-analyzer/channelregistry/account"
	"github.com/meshcore-analyzer/dbschema"
	"github.com/meshcore-analyzer/gateway"
)

// CLI in phase 2, the server side (docs/specs/gateway-downlink.md §9):
// TXT_MSG needs allowCli and a console, comes only through the
// admin console's listener under the console's session, only through an
// observer whose node the account owns by a verified link and whose status
// says cli: true, and counts against gateway.cliPerHour on top of the
// account limit. Every request names its listener in the queue file.

type cliEnv struct {
	*gwEnv
	con  *consoleEnv
	ctok string // the console session of pk789("a")
}

// newCliEnv is newGwEnv with allowCli, a console on consoleTestOrigin, the
// observer's node linked (verified) to the account, its status saying
// cli: true, and the console signed in by a hand-over.
func newCliEnv(t *testing.T, mod func(*gateway.Config)) *cliEnv {
	t.Helper()
	e := newGwEnv(t, func(c *gateway.Config) {
		c.AllowCli = true
		c.AdminConsole = &gateway.AdminConsoleConfig{Listen: "127.0.0.1:18092", Origin: consoleTestOrigin, SessionHours: 8}
		if mod != nil {
			mod(c)
		}
	})
	withPublicBase(e.srv.cfg, consoleTestBase)
	settings, err := e.srv.cfg.Gateway.Console(consoleTestBase)
	if err != nil || settings == nil {
		t.Fatalf("console settings: %v", err)
	}
	cd, pd := consoleDirs(t)
	c, err := newAdminConsole(settings.Origin, cd, pd)
	if err != nil {
		t.Fatal(err)
	}
	c.api = e.srv.consoleAPI()
	ce := &cliEnv{gwEnv: e, con: &consoleEnv{acc1018Env: e.acc1018Env, tok: e.tok, console: c}}
	obs := strings.ToLower(gwTestObserver)
	e.addNode(obs, "Bench observer", "repeater", true)
	e.linkFixture(lnkID(9), accAID, obs, account.TierVerified, e.now)
	e.srv.db.hasGatewayCliFlag.forceTrue()
	ce.setCli(gwTestObserver, 1)
	ce.ctok = ce.con.signedInConsole()
	return ce
}

// setCli sets the observer's downlink_cli (nil for NULL).
func (e *cliEnv) setCli(id string, v interface{}) {
	e.t.Helper()
	if _, err := e.srv.db.conn.Exec(`UPDATE observers SET downlink_cli = ? WHERE id = ?`, v, id); err != nil {
		e.t.Fatal(err)
	}
}

func (e *cliEnv) cliPacket() string {
	return gwPacket(e.t, gateway.PayloadTxtMsg, gateway.RouteDirect, 0x11)
}

// cSend posts tx to the console's listener as the console page would.
func (e *cliEnv) cSend(tx string, mod ...func(*http.Request)) (int, GatewayRefusal, string) {
	e.t.Helper()
	w := e.con.cReq("POST", "/api/gateway/tx", gwBody(gwTestObserver, e.target, tx),
		append([]func(*http.Request){withNamedCookie(account.ConsoleCookieName, e.ctok)}, mod...)...)
	var ref GatewayRefusal
	var ok GatewayTxResponse
	if w.Code == http.StatusAccepted {
		if err := json.Unmarshal(w.Body.Bytes(), &ok); err != nil {
			e.t.Fatal(err)
		}
	} else {
		json.Unmarshal(w.Body.Bytes(), &ref)
	}
	if cc := w.Header().Get("Cache-Control"); cc != "no-store" {
		e.t.Fatalf("Cache-Control %q", cc)
	}
	return w.Code, ref, ok.ID
}

func (e *cliEnv) queuedVia(id string) string {
	e.t.Helper()
	for _, r := range e.queued() {
		if r.RequestID == id {
			return r.Via
		}
	}
	e.t.Fatalf("request %s not queued", id)
	return ""
}

func TestGatewayCli_OnlyThroughTheConsole(t *testing.T) {
	e := newCliEnv(t, nil)
	if code, ref, _ := e.send(e.cliPacket()); code != http.StatusForbidden || ref.Reason != gateway.ReasonCliConsoleOnly {
		t.Fatalf("main listener: %d %+v", code, ref)
	}
	code, ref, id := e.cSend(e.cliPacket())
	if code != http.StatusAccepted {
		t.Fatalf("console: %d %+v", code, ref)
	}
	if via := e.queuedVia(id); via != gateway.ViaConsole {
		t.Fatalf("queued via %q", via)
	}
	// Every request names its listener, CLI or not.
	if code, ref, id = e.cSend(e.req1()); code != http.StatusAccepted || e.queuedVia(id) != gateway.ViaConsole {
		t.Fatalf("console REQ: %d %+v", code, ref)
	}
	if code, ref, id = e.send(e.req1()); code != http.StatusAccepted || e.queuedVia(id) != "" {
		t.Fatalf("main REQ: %d %+v", code, ref)
	}
	if n := len(e.queued()); n != 3 {
		t.Fatalf("queued %d", n)
	}

	// allowCli off: refused on both listeners.
	e.g.cfg.AllowCli = false
	for name, send := range map[string]func(string, ...func(*http.Request)) (int, GatewayRefusal, string){"main": e.send, "console": e.cSend} {
		if code, ref, _ := send(e.cliPacket()); code != http.StatusForbidden || ref.Reason != gwReasonCliDisabled {
			t.Errorf("%s with allowCli off: %d %+v", name, code, ref)
		}
	}
}

// allowCli has no effect without a console: CLI stays disabled.
func TestGatewayCli_NeedsAConsole(t *testing.T) {
	e := newGwEnv(t, func(c *gateway.Config) { c.AllowCli = true })
	if code, ref, _ := e.send(gwPacket(t, gateway.PayloadTxtMsg, gateway.RouteDirect, 0x11)); code != http.StatusForbidden || ref.Reason != gwReasonCliDisabled {
		t.Fatalf("no console: %d %+v", code, ref)
	}
	if n := len(e.queued()); n != 0 {
		t.Fatalf("queued %d", n)
	}
}

func TestGatewayCli_ConsoleRouteNeedsTheConsoleSession(t *testing.T) {
	e := newCliEnv(t, nil)
	tx := e.cliPacket()
	body := gwBody(gwTestObserver, e.target, tx)
	for name, w := range map[string]int{
		"no cookie":         e.con.cReq("POST", "/api/gateway/tx", body).Code,
		"the main session":  e.con.cReq("POST", "/api/gateway/tx", body, withCookie(e.tok)).Code,
		"a hand-over token": e.con.cReq("POST", "/api/gateway/tx", body, withNamedCookie(account.ConsoleCookieName, "x.y")).Code,
	} {
		if w != http.StatusUnauthorized {
			t.Errorf("%s: %d", name, w)
		}
	}
	// The console's session does not work on the main listener.
	if w := e.req("POST", "/api/gateway/tx", body, withNamedCookie(account.ConsoleCookieName, e.ctok)); w.Code != http.StatusUnauthorized {
		t.Errorf("console session on the main listener: %d", w.Code)
	}
	// The strict write check.
	for name, mod := range map[string]func(*http.Request){
		"no Sec-Fetch-Site": func(r *http.Request) { r.Header.Del("Sec-Fetch-Site") },
		"same-site":         func(r *http.Request) { r.Header.Set("Sec-Fetch-Site", "same-site") },
		"the main origin":   func(r *http.Request) { r.Header.Set("Origin", "https://scope.example") },
		"a forwarded host for another origin": func(r *http.Request) {
			r.Header.Set("Origin", "https://scope.example")
			r.Header.Set("X-Forwarded-Host", consoleTestHost)
		},
		"not JSON":            func(r *http.Request) { r.Header.Set("Content-Type", "text/plain") },
		"no Origin":           func(r *http.Request) { r.Header.Del("Origin") },
		"an Origin with path": func(r *http.Request) { r.Header.Set("Origin", consoleTestOrigin+"/") },
	} {
		if code, _, _ := e.cSend(tx, mod); code != http.StatusForbidden {
			t.Errorf("%s: %d", name, code)
		}
	}
	if n := len(e.queued()); n != 0 {
		t.Fatalf("queued %d", n)
	}
	// The observers list needs the console's session too, and says nothing
	// after the refusal (a recorder keeps the first status, so check the body).
	for name, mod := range map[string][]func(*http.Request){
		"no cookie":         nil,
		"the main session":  {withCookie(e.tok)},
		"a hand-over token": {withNamedCookie(account.ConsoleCookieName, "x.y")},
	} {
		w := e.con.cReq("GET", "/api/gateway/observers", "", mod...)
		if w.Code != http.StatusUnauthorized || strings.Contains(w.Body.String(), "spacing_ms") {
			t.Errorf("observers with %s: %d %s", name, w.Code, w.Body.String())
		}
	}
	if w := e.con.cReq("GET", "/api/gateway/observers", "", withNamedCookie(account.ConsoleCookieName, e.ctok)); w.Code != http.StatusOK || !strings.Contains(w.Body.String(), "spacing_ms") {
		t.Errorf("observers with the console's session: %d %s", w.Code, w.Body.String())
	}
	// The gateway off: not found on the console's listener too.
	e.g.enabled = false
	if code, _, _ := e.cSend(tx); code != http.StatusNotFound {
		t.Errorf("gateway off, tx: %d", code)
	}
	if w := e.con.cReq("GET", "/api/gateway/observers", "", withNamedCookie(account.ConsoleCookieName, e.ctok)); w.Code != http.StatusNotFound {
		t.Errorf("gateway off, observers: %d", w.Code)
	}
}

func TestGatewayCli_ObserverMustBeOwned(t *testing.T) {
	refused := func(e *cliEnv, name string) {
		t.Helper()
		if code, ref, _ := e.cSend(e.cliPacket()); code != http.StatusForbidden || ref.Reason != gateway.ReasonObserverNotOwned {
			t.Errorf("%s: %d %+v", name, code, ref)
		}
	}
	e := newCliEnv(t, nil)
	e.srv.db.conn.Exec(`DELETE FROM account_node_links WHERE link_id = ?`, lnkID(9))
	refused(e, "not linked")
	e.linkFixture(lnkID(10), accAID, strings.ToLower(gwTestObserver), account.TierSelfReported, e.now)
	refused(e, "self-reported")
	other := strings.Repeat("7b", 16)
	seedAccount1129(t, e.srv.db.conn, other, pk789("b"), nil, e.now.UnixMilli())
	e.srv.db.conn.Exec(`DELETE FROM account_node_links WHERE link_id = ?`, lnkID(10))
	e.linkFixture(lnkID(11), other, strings.ToLower(gwTestObserver), account.TierVerified, e.now)
	refused(e, "another account's")
	// A REQ through the same observer needs no link to it.
	if code, ref, _ := e.cSend(e.req1()); code != http.StatusAccepted {
		t.Fatalf("REQ through an observer the account does not own: %d %+v", code, ref)
	}

	// The target's link comes first: a non-owner learns nothing about the
	// observer.
	e = newCliEnv(t, nil)
	e.srv.db.conn.Exec(`DELETE FROM account_node_links WHERE link_id = ?`, lnkID(9))
	e.srv.db.conn.Exec(`DELETE FROM account_node_links WHERE link_id = ?`, lnkID(1))
	if code, ref, _ := e.cSend(e.cliPacket()); code != http.StatusForbidden || ref.Reason != gwReasonNotOwner {
		t.Fatalf("neither linked: %d %+v", code, ref)
	}
	if n := len(e.queued()); n != 0 {
		t.Fatalf("queued %d", n)
	}
}

func TestGatewayCli_ObserverMustPassCliReplies(t *testing.T) {
	e := newCliEnv(t, nil)
	refused := func(name string) {
		t.Helper()
		if code, ref, _ := e.cSend(e.cliPacket()); code != http.StatusConflict || ref.Reason != gateway.ReasonObserverNoCli {
			t.Errorf("%s: %d %+v", name, code, ref)
		}
	}
	e.setCli(gwTestObserver, 0)
	refused("cli false")
	e.setCli(gwTestObserver, nil)
	refused("cli unknown")
	// A database without the column reads as no cli.
	e.setCli(gwTestObserver, 1)
	e.srv.db.hasGatewayCliFlag.v.Store(false)
	refused("no downlink_cli column")
	e.srv.db.hasGatewayCliFlag.forceTrue()
	// An unusable observer stays observer_unavailable, cli or not.
	e.setObserver(gwTestObserver, gateway.StateOff, 1, gwTestSource, e.clock)
	if code, ref, _ := e.cSend(e.cliPacket()); code != http.StatusConflict || ref.Reason != gwReasonObserver {
		t.Fatalf("observer off: %d %+v", code, ref)
	}
	e.setObserver(gwTestObserver, gateway.StateOn, 1, gwTestSource, e.clock)
	if code, ref, _ := e.cSend(e.cliPacket()); code != http.StatusAccepted {
		t.Fatalf("cli true: %d %+v", code, ref)
	}
	// Nothing refused was charged: the one accepted CLI is the only one.
	if tat, ok := e.g.cli.clients[accAID]; !ok || !tat.After(e.clock) {
		t.Fatal("the accepted CLI was not charged")
	}
	if n := len(e.queued()); n != 1 {
		t.Fatalf("queued %d", n)
	}
}

func TestGatewayCli_PerHourLimitAndRefunds(t *testing.T) {
	e := newCliEnv(t, func(c *gateway.Config) { c.CliPerHour = 2; c.AccountBurst = 4; c.InstancePerHour = 1 })
	if code, ref, _ := e.cSend(e.cliPacket()); code != http.StatusAccepted {
		t.Fatalf("1st CLI: %d %+v", code, ref)
	}
	// The instance window refuses the next one and gives back the CLI and
	// account charges.
	if code, ref, _ := e.cSend(e.cliPacket()); code != http.StatusTooManyRequests || ref.Reason != gwReasonLimit || ref.Window != "instance" {
		t.Fatalf("instance limit: %d %+v", code, ref)
	}
	e.g.limits.InstancePerHour = 100
	if code, ref, _ := e.cSend(e.cliPacket()); code != http.StatusAccepted {
		t.Fatalf("2nd CLI after the instance refusal: %d %+v", code, ref)
	}
	w := e.con.cReq("POST", "/api/gateway/tx", gwBody(gwTestObserver, e.target, e.cliPacket()), withNamedCookie(account.ConsoleCookieName, e.ctok))
	var ref GatewayRefusal
	json.Unmarshal(w.Body.Bytes(), &ref)
	if w.Code != http.StatusTooManyRequests || ref.Reason != gwReasonLimit || ref.Window != "cli" || w.Header().Get("Retry-After") == "" {
		t.Fatalf("3rd CLI in an hour: %d %+v Retry-After %q", w.Code, ref, w.Header().Get("Retry-After"))
	}
	// The CLI refusal gave back the account charge: two more REQs fit in
	// the burst of 4, a third does not.
	for i := 0; i < 2; i++ {
		if code, ref, _ := e.cSend(e.req1()); code != http.StatusAccepted {
			t.Fatalf("REQ %d at the CLI limit: %d %+v", i+1, code, ref)
		}
	}
	if code, ref, _ := e.cSend(e.req1()); code != http.StatusTooManyRequests {
		t.Fatalf("5th in the burst: %d %+v", code, ref)
	}
}

func TestGatewayCli_QueueFullRefundsTheCliWindow(t *testing.T) {
	e := newCliEnv(t, nil)
	for i := 0; i < gateway.MaxQueued; i++ {
		id, _ := gateway.NewCommandID()
		if err := e.g.queue.EnqueueValue(id, gateway.Request{RequestID: id}, gateway.MaxQueued); err != nil {
			t.Fatal(err)
		}
	}
	if code, _, _ := e.cSend(e.cliPacket()); code != http.StatusServiceUnavailable {
		t.Fatalf("queue full: %d", code)
	}
	if tat, ok := e.g.cli.clients[accAID]; ok && tat.After(e.clock) {
		t.Fatalf("CLI window still charged until %v", tat)
	}
}

func TestGatewayCli_ObserversListSaysCli(t *testing.T) {
	e := newCliEnv(t, nil)
	e.setObserver(strings.Repeat("C1", 32), gateway.StateOn, 1, gwTestSource, e.clock)
	list := func(w int, body []byte) map[string]bool {
		t.Helper()
		if w != http.StatusOK {
			t.Fatalf("list: %d", w)
		}
		var got GatewayObserversResponse
		if err := json.Unmarshal(body, &got); err != nil {
			t.Fatal(err)
		}
		out := map[string]bool{}
		for _, o := range got.Observers {
			out[o.ID] = o.CLI
		}
		return out
	}
	mw := e.req("GET", "/api/gateway/observers", "", withCookie(e.tok))
	cw := e.con.cReq("GET", "/api/gateway/observers", "", withNamedCookie(account.ConsoleCookieName, e.ctok))
	for name, got := range map[string]map[string]bool{"main": list(mw.Code, mw.Body.Bytes()), "console": list(cw.Code, cw.Body.Bytes())} {
		if !got[gwTestObserver] || got[strings.Repeat("C1", 32)] || len(got) != 2 {
			t.Errorf("%s: %v", name, got)
		}
	}
	if !strings.Contains(cw.Body.String(), `"cli":false`) || cw.Header().Get("Cache-Control") != "no-store" {
		t.Errorf("console list: %s (Cache-Control %q)", cw.Body, cw.Header().Get("Cache-Control"))
	}
	// Without the column, every observer reads as no cli.
	e.srv.db.hasGatewayCliFlag.v.Store(false)
	mw = e.req("GET", "/api/gateway/observers", "", withCookie(e.tok))
	if got := list(mw.Code, mw.Body.Bytes()); got[gwTestObserver] || len(got) != 2 {
		t.Errorf("without the column: %v", got)
	}
}

// TestGatewayCliSchemaDetection: downlink_cli has a flag of its own, since a
// database migrated before the CLI column got it after the log table.
func TestGatewayCliSchemaDetection(t *testing.T) {
	before := gwSchemaTestDB(t, func(rw *sql.DB) {
		for _, c := range []string{"downlink_v", "downlink_state", "downlink_budget_ms", "downlink_left_ms", "downlink_at", "downlink_source"} {
			if _, err := rw.Exec(`ALTER TABLE observers ADD COLUMN ` + c + ` TEXT`); err != nil {
				t.Fatal(err)
			}
		}
		if _, err := rw.Exec(`CREATE TABLE gateway_log (id TEXT PRIMARY KEY)`); err != nil {
			t.Fatal(err)
		}
		if _, err := rw.Exec(`INSERT INTO observers (id, name, iata, downlink_v, downlink_state, downlink_at, downlink_source)
			VALUES (?, 'o', 'XXX', 1, 'on', 1, 'devauth')`, gwTestObserver); err != nil {
			t.Fatal(err)
		}
	})
	if !before.hasGateway() || before.hasGatewayCli() {
		t.Fatalf("before the CLI column: gateway %v, cli %v", before.hasGateway(), before.hasGatewayCli())
	}
	o, found, err := before.GatewayObserver(t.Context(), gwTestObserver)
	if err != nil || !found || o.CLI {
		t.Fatalf("observer without the column: %+v %v %v", o, found, err)
	}
	full := gwSchemaTestDB(t, func(rw *sql.DB) {
		if err := dbschema.EnsureGateway(rw); err != nil {
			t.Fatal(err)
		}
	})
	if !full.hasGatewayCli() {
		t.Fatal("not detected after the migration")
	}
	// Its own bit: telemetry in, the CLI column not (an ingestor between
	// the two cannot exist, but the probe must not borrow a bit).
	noCli := gwSchemaTestDB(t, func(rw *sql.DB) {
		if err := dbschema.EnsureGateway(rw); err != nil {
			t.Fatal(err)
		}
		if _, err := rw.Exec(`ALTER TABLE observers DROP COLUMN downlink_cli`); err != nil {
			t.Fatal(err)
		}
	})
	if !noCli.hasGateway() || !noCli.hasGatewayTelemetry() || noCli.hasGatewayCli() {
		t.Fatalf("without the column: gateway %v, telemetry %v, cli %v", noCli.hasGateway(), noCli.hasGatewayTelemetry(), noCli.hasGatewayCli())
	}
}
