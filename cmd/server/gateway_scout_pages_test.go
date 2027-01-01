package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/meshcore-analyzer/channelregistry/account"
	"github.com/meshcore-analyzer/gateway"
)

// The pages' reads for telemetry through another owner's Scout: the
// routes' access for the node page's telemetry picker, others' use of each
// Scout for its owners' list, and MeshView's airtime through a Scout for
// its own page.

// accessEnv is the routes env with the grants and the shared marks, and a
// second account (otherTok) that owns the repeater rep and the Scout mine.
// The repeater is heard directly by three Scouts offering downlink: the
// bench Scout (gwTestObserver, the first account's: a verified owner),
// bare (no verified owner) and mine.
type accessEnv struct {
	*routesEnv
	otherTok string
	rep      string
	bare     string
	mine     string
}

func newAccessEnv(t *testing.T) *accessEnv {
	t.Helper()
	e := &accessEnv{routesEnv: newRoutesEnv(t), rep: pk789("4"), bare: strings.Repeat("C1", 32), mine: strings.Repeat("D2", 32)}
	e.srv.db.hasGatewayGrantsFlag.forceTrue()
	e.srv.db.hasGatewaySharedFlag.forceTrue()
	e.otherTok = e.signedInAs(pk789("c"), accOtherAID, "e000000000000009")
	e.addNode(e.rep, "Rep 4", "repeater", false)
	e.linkFixture(lnkID(30), accOtherAID, e.rep, account.TierVerified, e.now)
	e.linkFixture(lnkID(31), accOtherAID, strings.ToLower(e.mine), account.TierVerified, e.now)
	for _, o := range []string{e.bare, e.mine} {
		e.setObserver(o, gateway.StateOn, 1, gwTestSource, e.clock)
	}
	e.heard(e.rep, 5)
	e.heard(e.rep, 6, strings.ToLower(e.bare))
	e.heard(e.rep, 7, strings.ToLower(e.mine))
	return e
}

// routesAs reads the routes to pk as tok, as Ping, Guest status and the
// console do; telemetryAs in the telemetry picker's mode.
func (e *accessEnv) routesAs(tok, pk string) []GatewayRoute {
	e.t.Helper()
	return e.routesAt(tok, "/api/gateway/routes/"+pk)
}

func (e *accessEnv) telemetryAs(tok, pk string) []GatewayRoute {
	e.t.Helper()
	return e.routesAt(tok, "/api/gateway/routes/"+pk+"?for=telemetry")
}

func (e *accessEnv) routesAt(tok, path string) []GatewayRoute {
	e.t.Helper()
	w := e.req("GET", path, "", withCookie(tok))
	if w.Code != http.StatusOK {
		e.t.Fatalf("routes %d: %s", w.Code, w.Body.String())
	}
	var got GatewayRoutesResponse
	if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil {
		e.t.Fatal(err)
	}
	return got.Routes
}

// accessOf is the routes by observer (upper case): access, and "+admin"
// for a route offered as a site admin.
func accessOf(routes []GatewayRoute) map[string]string {
	out := map[string]string{}
	for _, r := range routes {
		a := r.Access
		if r.SiteAdmin {
			a += "+admin"
		}
		out[strings.ToUpper(r.Observer)] = a
	}
	return out
}

func sameAccess(got, want map[string]string) bool {
	if len(got) != len(want) {
		return false
	}
	for k, v := range want {
		if got[k] != v {
			return false
		}
	}
	return true
}

func (e *accessEnv) setShare(observer string, v int) {
	e.exec(`INSERT INTO gateway_scout_settings (observer, shared_per_hour, updated_at) VALUES (?, ?, 1)
		ON CONFLICT(observer) DO UPDATE SET shared_per_hour = excluded.shared_per_hour`, observer, v)
}

func TestGatewayRoutesAccess(t *testing.T) {
	month := int64(gateway.GrantAskAgainAfter / time.Second)
	for _, c := range []struct {
		name string
		mod  func(e *accessEnv)
		want map[string]string
	}{
		// Whether a Scout has a verified owner never shows: both ask.
		{"two foreign Scouts, one with a verified owner and one without", nil,
			map[string]string{gwTestObserver: "ask", strings.Repeat("C1", 32): "ask", strings.Repeat("D2", 32): "own"}},
		{"approved by the Scout's owner", func(e *accessEnv) { e.seedGrant(e.rep, gateway.GrantApproved, 100, 100, accAID) },
			map[string]string{gwTestObserver: "granted", strings.Repeat("C1", 32): "ask", strings.Repeat("D2", 32): "own"}},
		{"approved, the share at 0: granted, and standing still", func(e *accessEnv) {
			e.seedGrant(e.rep, gateway.GrantApproved, 100, 100, accAID)
			e.setShare(gwTestObserver, 0)
		}, map[string]string{gwTestObserver: "granted", strings.Repeat("C1", 32): "ask", strings.Repeat("D2", 32): "own"}},
		{"the share at 0 and no pair: ask is still offered", func(e *accessEnv) {
			e.setShare(gwTestObserver, 0)
			e.setShare(e.bare, 0)
		}, map[string]string{gwTestObserver: "ask", strings.Repeat("C1", 32): "ask", strings.Repeat("D2", 32): "own"}},
		{"asked already", func(e *accessEnv) { e.seedGrant(e.rep, gateway.GrantRequested, nil, nil, nil) },
			map[string]string{gwTestObserver: "ask", strings.Repeat("C1", 32): "ask", strings.Repeat("D2", 32): "own"}},
		{"declined within 30 days: not offered", func(e *accessEnv) { e.seedGrant(e.rep, gateway.GrantDeclined, e.clock.Unix()-60, nil, accAID) },
			map[string]string{strings.Repeat("C1", 32): "ask", strings.Repeat("D2", 32): "own"}},
		{"stopped within 30 days: not offered", func(e *accessEnv) { e.seedGrant(e.rep, gateway.GrantStopped, e.clock.Unix()-60, 100, accAID) },
			map[string]string{strings.Repeat("C1", 32): "ask", strings.Repeat("D2", 32): "own"}},
		{"declined 30 days ago: ask again", func(e *accessEnv) { e.seedGrant(e.rep, gateway.GrantDeclined, e.clock.Unix()-month, nil, accAID) },
			map[string]string{gwTestObserver: "ask", strings.Repeat("C1", 32): "ask", strings.Repeat("D2", 32): "own"}},
		{"hidden by the identity rule: neither ask nor granted", func(e *accessEnv) {
			e.seedGrant(e.rep, gateway.GrantApproved, 100, 100, accAID)
			e.srv.cfg.SetNodeBlacklist([]string{gwTestObserver, strings.ToLower(e.bare)})
		}, map[string]string{strings.Repeat("D2", 32): "own"}},
		{"on the observer blacklist: not offered", func(e *accessEnv) {
			e.g.blacklisted = func(id string) bool { return strings.EqualFold(id, gwTestObserver) }
		}, map[string]string{strings.Repeat("C1", 32): "ask", strings.Repeat("D2", 32): "own"}},
		{"sharing off: only the own Scout", func(e *accessEnv) {
			off := false
			e.g.cfg.Telemetry.SharedScouts = &off
			e.seedGrant(e.rep, gateway.GrantApproved, 100, 100, accAID)
		}, map[string]string{strings.Repeat("D2", 32): "own"}},
		{"the account's open requests full: still offered, the pick says why", func(e *accessEnv) {
			for i := 0; i < gateway.MaxOpenGrantRequests; i++ {
				pk := fmt.Sprintf("%064x", 0xa000+i)
				e.seedNode(pk, accOtherAID, gwTestObserver, e.clock.Unix()-60, nil, nil, nil, nil, nil)
				e.seedGrant(pk, gateway.GrantRequested, nil, nil, nil)
			}
		}, map[string]string{gwTestObserver: "ask", strings.Repeat("C1", 32): "ask", strings.Repeat("D2", 32): "own"}},
		// A site admin who owns the repeater: no site admin's list in this
		// mode, so the access comes from ownership and approval only, and
		// no route is marked siteAdmin.
		{"a site admin who owns the repeater: by ownership and approval only", func(e *accessEnv) {
			e.g.cfg.SiteAdminAccounts = []string{accOtherAID}
			e.seedGrant(e.rep, gateway.GrantApproved, 100, 100, accAID)
		}, map[string]string{gwTestObserver: "granted", strings.Repeat("C1", 32): "ask", strings.Repeat("D2", 32): "own"}},
		{"a site admin and a hidden Scout: not offered", func(e *accessEnv) {
			e.g.cfg.SiteAdminAccounts = []string{accOtherAID}
			e.srv.cfg.SetNodeBlacklist([]string{gwTestObserver})
		}, map[string]string{strings.Repeat("C1", 32): "ask", strings.Repeat("D2", 32): "own"}},
		{"a site admin and a declined Scout: not offered", func(e *accessEnv) {
			e.g.cfg.SiteAdminAccounts = []string{accOtherAID}
			e.seedGrant(e.rep, gateway.GrantDeclined, e.clock.Unix()-60, nil, accAID)
		}, map[string]string{strings.Repeat("C1", 32): "ask", strings.Repeat("D2", 32): "own"}},
	} {
		t.Run(c.name, func(t *testing.T) {
			e := newAccessEnv(t)
			if c.mod != nil {
				c.mod(e)
			}
			if got := accessOf(e.telemetryAs(e.otherTok, e.rep)); !sameAccess(got, c.want) {
				t.Fatalf("access %v, want %v", got, c.want)
			}
		})
	}
}

// Without for=telemetry the call is what Ping, Guest status and the
// console read: no other owner's Scout and no access, for the owner and
// for a site admin (its whole list, marked, as before).
func TestGatewayRoutesAccess_TheDefaultCallIsUnchanged(t *testing.T) {
	e := newAccessEnv(t)
	e.seedGrant(e.rep, gateway.GrantApproved, 100, 100, accAID)
	if got, want := accessOf(e.routesAs(e.otherTok, e.rep)), map[string]string{strings.Repeat("D2", 32): ""}; !sameAccess(got, want) {
		t.Fatalf("the owner: %v, want %v", got, want)
	}
	w := e.req("GET", "/api/gateway/routes/"+e.rep, "", withCookie(e.otherTok))
	if strings.Contains(w.Body.String(), `"access"`) {
		t.Fatalf("access in the default answer: %s", w.Body.String())
	}
	e.g.cfg.SiteAdminAccounts = []string{accOtherAID}
	want := map[string]string{gwTestObserver: "+admin", strings.Repeat("C1", 32): "+admin", strings.Repeat("D2", 32): ""}
	if got := accessOf(e.routesAs(e.otherTok, e.rep)); !sameAccess(got, want) {
		t.Fatalf("a site admin: %v, want %v", got, want)
	}
	// Any other for: refused, not read as the default; an empty one is the
	// default call.
	for _, q := range []string{"?for=ping", "?for=TELEMETRY"} {
		if w := e.req("GET", "/api/gateway/routes/"+e.rep+q, "", withCookie(e.otherTok)); w.Code != http.StatusBadRequest {
			t.Fatalf("%s: %d %s", q, w.Code, w.Body.String())
		}
	}
	if got := accessOf(e.routesAt(e.otherTok, "/api/gateway/routes/"+e.rep+"?for=")); !sameAccess(got, want) {
		t.Fatalf("an empty for: %v, want %v", got, want)
	}
}

// Another owner's Scout carries no airtime left and no CLI flag: the
// observer list gives those only for the account's own observers and the
// site admin's list, and the picker uses neither. The own route keeps both,
// and the default call, the site admin's too, is as before.
func TestGatewayRoutesAccess_OtherOwnersScoutsKeepTheirState(t *testing.T) {
	e := newAccessEnv(t)
	e.seedGrant(e.rep, gateway.GrantApproved, 100, 100, accAID)
	stated := func(routes []GatewayRoute) map[string]bool {
		out := map[string]bool{}
		for _, r := range routes {
			if (r.LeftMs == nil) != (r.CLI == nil) {
				t.Fatalf("one of leftMs and cli: %+v", r)
			}
			out[strings.ToUpper(r.Observer)] = r.LeftMs != nil
		}
		return out
	}
	routes := e.telemetryAs(e.otherTok, e.rep)
	if got, want := accessOf(routes), map[string]string{gwTestObserver: "granted", strings.Repeat("C1", 32): "ask", strings.Repeat("D2", 32): "own"}; !sameAccess(got, want) {
		t.Fatalf("access %v, want %v", got, want)
	}
	if got := stated(routes); got[gwTestObserver] || got[strings.Repeat("C1", 32)] || !got[strings.Repeat("D2", 32)] {
		t.Fatalf("leftMs and cli by observer: %v", got)
	}
	w := e.req("GET", "/api/gateway/routes/"+e.rep+"?for=telemetry", "", withCookie(e.otherTok))
	if n := strings.Count(w.Body.String(), `"leftMs":`); n != 1 || strings.Count(w.Body.String(), `"cli":`) != 1 {
		t.Fatalf("leftMs %d times: %s", n, w.Body.String())
	}
	if got := stated(e.routesAs(e.otherTok, e.rep)); len(got) != 1 || !got[strings.Repeat("D2", 32)] {
		t.Fatalf("the default call: %v", got)
	}
	e.g.cfg.SiteAdminAccounts = []string{accOtherAID}
	if got := stated(e.routesAs(e.otherTok, e.rep)); len(got) != 3 || !got[gwTestObserver] || !got[strings.Repeat("C1", 32)] || !got[strings.Repeat("D2", 32)] {
		t.Fatalf("a site admin's default call: %v", got)
	}
}

// Own routes count first toward the cap of 40: more than 40 routes through
// other owners' Scouts, all stronger, never push the one weak own route out.
func TestGatewayRoutesAccess_OwnRoutesKeptUnderTheCap(t *testing.T) {
	e := newAccessEnv(t)
	key := func(i int) string { return fmt.Sprintf("%02X", 0x10+i) + strings.Repeat("E", 62) }
	const foreign = gwRouteMax + 5
	for i := 0; i < foreign; i++ {
		e.setObserver(key(i), gateway.StateOn, 1, gwTestSource, e.clock)
		e.heard(e.rep, float64(10+i), strings.ToLower(key(i)))
	}
	start := time.Now()
	routes := e.telemetryAs(e.otherTok, e.rep)
	took := time.Since(start)
	if len(routes) != gwRouteMax {
		t.Fatalf("%d routes, want %d", len(routes), gwRouteMax)
	}
	last := routes[gwRouteMax-1]
	if !strings.EqualFold(last.Observer, e.mine) || last.Access != gwAccessOwn || last.SiteAdmin {
		t.Fatalf("the own route is not kept last in its order: %+v", last)
	}
	for i, r := range routes[:gwRouteMax-1] {
		// The strongest other Scouts, in order: 10+foreign-1 down.
		if r.Access != gwAccessAsk || r.Snr == nil || *r.Snr != float64(10+foreign-1-i) {
			t.Fatalf("route %d: %+v", i, r)
		}
	}
	// 48 routes through 48 observers, each one's access read once.
	t.Logf("telemetry routes over %d observers: %v", foreign+3, took)
	if took > 2*time.Second {
		t.Fatalf("telemetry routes took %v", took)
	}
	// The default call still caps its own plainly: here the own one alone.
	if got := e.routesAs(e.otherTok, e.rep); len(got) != 1 || !strings.EqualFold(got[0].Observer, e.mine) {
		t.Fatalf("the default call: %+v", got)
	}
}

// capRoutes alone: own routes count first, others fill what is left, the
// order kept; without routes through other owners' Scouts the first 40.
func TestCapRoutes(t *testing.T) {
	mk := func(access ...string) []GatewayRoute {
		out := make([]GatewayRoute, len(access))
		for i, a := range access {
			out[i] = GatewayRoute{Observer: fmt.Sprint(i), Access: a}
		}
		return out
	}
	names := func(rs []GatewayRoute) string {
		var b strings.Builder
		for _, r := range rs {
			b.WriteString(r.Observer + " ")
		}
		return b.String()
	}
	many := func(n int, a string) []string {
		out := make([]string, n)
		for i := range out {
			out[i] = a
		}
		return out
	}
	if got := capRoutes(mk(many(gwRouteMax+3, "")...)); len(got) != gwRouteMax || got[gwRouteMax-1].Observer != fmt.Sprint(gwRouteMax-1) {
		t.Fatalf("no access: %s", names(got))
	}
	in := append(many(gwRouteMax, gwAccessAsk), gwAccessOwn, gwAccessGranted, gwAccessOwn)
	got := capRoutes(mk(in...))
	if len(got) != gwRouteMax || got[gwRouteMax-2].Observer != fmt.Sprint(gwRouteMax) || got[gwRouteMax-1].Observer != fmt.Sprint(gwRouteMax+2) ||
		got[0].Observer != "0" || got[gwRouteMax-3].Observer != fmt.Sprint(gwRouteMax-3) {
		t.Fatalf("own first: %s", names(got))
	}
	if got := capRoutes(mk(append(many(gwRouteMax+2, gwAccessOwn), gwAccessAsk)...)); len(got) != gwRouteMax || got[gwRouteMax-1].Access != gwAccessOwn {
		t.Fatalf("own alone over the cap: %s", names(got))
	}
	if got := capRoutes(mk(gwAccessAsk, gwAccessOwn)); len(got) != 2 {
		t.Fatalf("under the cap: %s", names(got))
	}
}

func TestGatewayRoutesAccess_OnlyForTheRepeatersOwnOwner(t *testing.T) {
	e := newAccessEnv(t)
	e.heard(e.target, 4)
	e.heard(e.target, 5, strings.ToLower(e.bare))
	// The first account on its own repeater: its own Scout, and ask for
	// the other.
	if got, want := accessOf(e.telemetryAs(e.tok, e.target)), map[string]string{gwTestObserver: "own", strings.Repeat("C1", 32): "ask"}; !sameAccess(got, want) {
		t.Fatalf("the owner: %v, want %v", got, want)
	}
	// A site admin on another's repeater: refused in this mode (telemetry
	// is its owner's), and its routes as before in the default call.
	e.g.cfg.SiteAdminAccounts = []string{accOtherAID}
	if w := e.req("GET", "/api/gateway/routes/"+e.target+"?for=telemetry", "", withCookie(e.otherTok)); w.Code != http.StatusForbidden ||
		!strings.Contains(w.Body.String(), gwReasonNotOwner) {
		t.Fatalf("a site admin on another's repeater: %d %s", w.Code, w.Body.String())
	}
	if got, want := accessOf(e.routesAs(e.otherTok, e.target)), map[string]string{gwTestObserver: "+admin", strings.Repeat("C1", 32): "+admin"}; !sameAccess(got, want) {
		t.Fatalf("a site admin on another's repeater, the default call: %v, want %v", got, want)
	}
	// Before the grants' migration no other owner's Scout is offered, and
	// the own one is still marked.
	e.g.cfg.SiteAdminAccounts = nil
	e.srv.db.hasGatewayGrantsFlag.v.Store(false)
	if got, want := accessOf(e.telemetryAs(e.otherTok, e.rep)), map[string]string{strings.Repeat("D2", 32): "own"}; !sameAccess(got, want) {
		t.Fatalf("before the grants: %v, want %v", got, want)
	}
}

// Ping and Guest status read the observer list, which stays the account's
// own Scouts: another owner's Scout is only ever a telemetry route.
func TestGatewayRoutesAccess_PingAndGuestSeeOnlyOwn(t *testing.T) {
	e := newAccessEnv(t)
	e.seedGrant(e.rep, gateway.GrantApproved, 100, 100, accAID)
	w := e.req("GET", "/api/gateway/observers", "", withCookie(e.otherTok))
	if w.Code != http.StatusOK {
		t.Fatalf("observers %d", w.Code)
	}
	var got GatewayObserversResponse
	if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	if len(got.Observers) != 1 || !strings.EqualFold(got.Observers[0].ID, e.mine) {
		t.Fatalf("observers %+v, want only the own Scout", got.Observers)
	}
	// The server's own routes for a repeater with a hop (routeOffered) and
	// the automatic switch pass no access: unchanged.
	routes, err := e.srv.gatewayRoutes(context.Background(), e.g, e.rep, gatewayScouts{own: map[string]bool{strings.ToLower(e.mine): true}}, e.clock)
	if err != nil {
		t.Fatal(err)
	}
	if got, want := accessOf(routes), map[string]string{strings.Repeat("D2", 32): ""}; !sameAccess(got, want) {
		t.Fatalf("the server's routes %v, want %v", got, want)
	}
}

// --- others' use of a Scout -------------------------------------------------

// useLog adds a row to the gateway log through observer for target.
type useLog struct {
	observer, target string
	typ              int
	published        int64
	airtime          interface{}
	kind             interface{}
	shared           interface{}
}

func seedUseLog(t testing.TB, e *gwTelEnv, rows []useLog) {
	t.Helper()
	tx, err := e.srv.db.conn.Begin()
	if err != nil {
		t.Fatal(err)
	}
	st, err := tx.Prepare(`INSERT INTO gateway_log (id, seq, created_at, account_id, observer, target, source, route, payload_type, len, packet_hash, status, published_at, airtime_ms, kind, shared)
		VALUES (?, ?, ?, ?, ?, ?, 'src', 'direct', ?, 10, ?, 'published', ?, ?, ?, ?)`)
	if err != nil {
		t.Fatal(err)
	}
	var seq int
	if err := tx.QueryRow(`SELECT COALESCE(MAX(seq), 0) FROM gateway_log`).Scan(&seq); err != nil {
		t.Fatal(err)
	}
	for _, r := range rows {
		seq++
		if _, err := st.Exec(fmt.Sprintf("%032x", seq), seq, r.published, accOtherAID, r.observer, r.target, r.typ, strings.Repeat("cd", 8),
			r.published, r.airtime, r.kind, r.shared); err != nil {
			t.Fatal(err)
		}
	}
	st.Close()
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
}

func (e *grantEnv) grantsAs(tok string) GatewayScoutGrantsResponse {
	e.t.Helper()
	w := e.req("GET", "/api/gateway/scout-grants", "", withCookie(tok))
	if w.Code != http.StatusOK {
		e.t.Fatalf("grants %d: %s", w.Code, w.Body.String())
	}
	var got GatewayScoutGrantsResponse
	if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil {
		e.t.Fatal(err)
	}
	return got
}

func TestGatewayScoutGrantsUse(t *testing.T) {
	e, _ := newScoutShareEnv(t)
	now := e.clock.Unix()
	tel := gateway.LogKindTelemetry
	other := strings.Repeat("C1", 32)
	seedUseLog(t, e.gwTelEnv, []useLog{
		{gwTestObserver, e.approved, gateway.PayloadReq, now - 100, 400, tel, 1},
		{gwTestObserver, e.approved, gateway.PayloadReq, now - 7200, 500, tel, 1},
		{gwTestObserver, e.approved, gateway.PayloadReq, now - 30, nil, tel, 1}, // no result yet: counts, 0 ms
		{gwTestObserver, e.approved, gateway.PayloadAnonReq, now - 3600, 300, tel, 1},
		{gwTestObserver, e.approved, gateway.PayloadPath, now - 50, 250, tel, 1},
		{gwTestObserver, e.approved, gateway.PayloadReq, now - 25*3600, 999, tel, 1}, // older than 24 h
		{gwTestObserver, e.approved, gateway.PayloadReq, now - 60, 999, tel, 0},      // not shared
		{gwTestObserver, e.approved, gateway.PayloadReq, now - 60, 999, nil, 1},      // not telemetry
		{other, e.approved, gateway.PayloadReq, now - 60, 999, tel, 1},               // another Scout
		{gwTestObserver, strings.ToUpper(e.asked), gateway.PayloadReq, now - 10, 100, tel, 1},
	})
	got := e.grantsAs(e.tok)
	if len(got.Scouts) != 1 || got.Scouts[0].Observer != gwTestObserver {
		t.Fatalf("scouts %+v", got.Scouts)
	}
	byTarget := map[string]*GatewayScoutUse{}
	for _, g := range got.Scouts[0].Grants {
		byTarget[g.Target] = g.Use
	}
	u := byTarget[e.approved]
	if u == nil || u.Count != 5 || u.AirtimeMs != 1450 || u.LastAt != now-30 {
		t.Fatalf("approved's use %+v", u)
	}
	want := []GatewayScoutUseKind{{"request", 3, 900}, {"clock", 1, 300}, {"path", 1, 250}}
	if fmt.Sprint(u.Kinds) != fmt.Sprint(want) {
		t.Fatalf("kinds %+v, want %+v", u.Kinds, want)
	}
	if a := byTarget[e.asked]; a == nil || a.Count != 1 || a.AirtimeMs != 100 {
		t.Fatalf("the upper-case target's use %+v", a)
	}
	// Null, not an empty object, for a repeater that sent nothing.
	w := e.req("GET", "/api/gateway/scout-grants", "", withCookie(e.tok))
	if !strings.Contains(w.Body.String(), `"use":{"count":5`) {
		t.Fatalf("body %s", w.Body.String())
	}
	// Another account sees none of it: it owns no Scout.
	if o := e.grantsAs(e.otherTok); len(o.Scouts) != 0 {
		t.Fatalf("the other account's list %+v", o.Scouts)
	}
	// Before the shared marks' migration: the list, no use.
	e.srv.db.hasGatewaySharedFlag.v.Store(false)
	for _, g := range e.grantsAs(e.tok).Scouts[0].Grants {
		if g.Use != nil {
			t.Fatalf("a use before the migration: %+v", g)
		}
	}
}

// --- MeshView's airtime through a Scout -------------------------------------

// seedTx adds the observer's transmit counter: one sample every step from
// from to to (both before now), starting at secs and rising by each step.
// Every other sample is stored under the lower-case id, as an MQTT topic
// may spell it.
func seedTx(t testing.TB, e *gwTelEnv, observer string, from, to time.Time, step time.Duration, secs, each int) {
	t.Helper()
	i := 0
	for at := from; !at.After(to); at = at.Add(step) {
		id := observer
		if i%2 == 1 {
			id = strings.ToLower(observer)
		}
		if _, err := e.srv.db.conn.Exec(`INSERT INTO observer_metrics (observer_id, timestamp, tx_air_secs) VALUES (?, ?, ?)`,
			id, at.UTC().Format(time.RFC3339), secs); err != nil {
			t.Fatal(err)
		}
		secs += each
		i++
	}
}

func (e *gwTelEnv) observerAnswer(key string) GatewayTelemetryObserverRepeaters {
	e.t.Helper()
	w := e.req("GET", "/api/gateway/telemetry/observer/"+key, "")
	if w.Code != http.StatusOK {
		e.t.Fatalf("observer %d: %s", w.Code, w.Body.String())
	}
	var got GatewayTelemetryObserverRepeaters
	if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil {
		e.t.Fatal(err)
	}
	return got
}

func newAirtimeEnv(t *testing.T) *gwTelEnv {
	t.Helper()
	e := newGwTelEnv(t, nil)
	if !e.srv.db.hasObserverMetrics() {
		t.Fatal("the test schema has no observer_metrics")
	}
	return e
}

func TestGatewayScoutAirtime(t *testing.T) {
	const step = 5 * time.Minute
	t.Run("a restart in the 24 h: the stretch after it, and MeshView's airtime over exactly that", func(t *testing.T) {
		e := newAirtimeEnv(t)
		now := e.clock
		// Before the restart the counter is high; after it, it starts low
		// again 3 h 25 min ago and rises 6 s every 5 min to 5 min ago.
		seedTx(t, e, gwTestObserver, now.Add(-20*time.Hour), now.Add(-8*time.Hour), step, 5000, 30)
		from, to := now.Add(-3*time.Hour-25*time.Minute), now.Add(-5*time.Minute)
		seedTx(t, e, gwTestObserver, from, to, step, 10, 6)
		n := now.Unix()
		seedUseLog(t, e, []useLog{
			{gwTestObserver, e.target, gateway.PayloadReq, n - 3600, 1200, gateway.LogKindTelemetry, 0},   // in the stretch
			{gwTestObserver, e.target, gateway.PayloadReq, from.Unix(), 100, nil, 0},                      // at its start: in
			{gwTestObserver, e.target, gateway.PayloadReq, n - 10*3600, 800, gateway.LogKindTelemetry, 0}, // before it: the day's only
			{gwTestObserver, e.target, gateway.PayloadReq, n - 120, 300, nil, 0},                          // after its end: the day's only
			{gwTestObserver, e.target, gateway.PayloadReq, n - 25*3600, 500, gateway.LogKindTelemetry, 0}, // older than 24 h
			{gwTestObserver, e.target, gateway.PayloadReq, n - 60, nil, gateway.LogKindTelemetry, 0},      // no result: 0 ms
			{strings.Repeat("C1", 32), e.target, gateway.PayloadReq, n - 3600, 700, nil, 0},               // another observer
		})
		a := e.observerAnswer(strings.ToLower(gwTestObserver)).Airtime
		if a == nil || a.DayMs != 2400 {
			t.Fatalf("airtime %+v, want dayMs 2400", a)
		}
		s := a.Share
		if s == nil || s.From != from.Unix() || s.To != to.Unix() || s.MeshViewMs != 1300 || s.ScoutMs != 240_000 {
			t.Fatalf("share %+v", s)
		}
		if s.Pct != 0.54 { // 1300 / 240000, two decimals
			t.Fatalf("pct %v", s.Pct)
		}
	})
	t.Run("a stretch under 30 minutes: share unknown, the day's airtime still", func(t *testing.T) {
		e := newAirtimeEnv(t)
		now := e.clock
		seedTx(t, e, gwTestObserver, now.Add(-5*time.Hour), now.Add(-time.Hour), step, 5000, 30)
		seedTx(t, e, gwTestObserver, now.Add(-25*time.Minute), now.Add(-5*time.Minute), step, 10, 6)
		seedUseLog(t, e, []useLog{{gwTestObserver, e.target, gateway.PayloadReq, now.Unix() - 600, 400, gateway.LogKindTelemetry, 0}})
		a := e.observerAnswer(gwTestObserver).Airtime
		if a == nil || a.DayMs != 400 || a.Share != nil {
			t.Fatalf("airtime %+v", a)
		}
	})
	t.Run("the newest sample older than 15 minutes: share unknown", func(t *testing.T) {
		e := newAirtimeEnv(t)
		now := e.clock
		seedTx(t, e, gwTestObserver, now.Add(-5*time.Hour), now.Add(-20*time.Minute), step, 10, 6)
		if a := e.observerAnswer(gwTestObserver).Airtime; a == nil || a.DayMs != 0 || a.Share != nil {
			t.Fatalf("airtime %+v", a)
		}
	})
	t.Run("no samples and no sends: 0, share unknown", func(t *testing.T) {
		e := newAirtimeEnv(t)
		body := e.req("GET", "/api/gateway/telemetry/observer/"+gwTestObserver, "").Body.String()
		if !strings.Contains(body, `"airtime":{"dayMs":0,"share":null}`) {
			t.Fatalf("body %s", body)
		}
	})
	t.Run("a share over 100 % is capped", func(t *testing.T) {
		e := newAirtimeEnv(t)
		now := e.clock
		seedTx(t, e, gwTestObserver, now.Add(-time.Hour), now.Add(-5*time.Minute), step, 10, 1)
		seedUseLog(t, e, []useLog{{gwTestObserver, e.target, gateway.PayloadReq, now.Unix() - 1800, 60_000, gateway.LogKindTelemetry, 0}})
		if s := e.observerAnswer(gwTestObserver).Airtime.Share; s == nil || s.Pct != 100 {
			t.Fatalf("share %+v", s)
		}
	})
}

func TestGatewayScoutPagesQueryPlans(t *testing.T) {
	e, _ := newScoutShareEnv(t)
	for name, q := range map[string]struct {
		sql  string
		args []interface{}
		want []string
	}{
		"others' use":          {sqlScoutUse, []interface{}{accAID, 1, gateway.LogKindTelemetry}, []string{"idx_links_account", "idx_gateway_log_observer"}},
		"the transmit samples": {sqlObserverTxSamples, []interface{}{gwTestObserver, strings.ToLower(gwTestObserver), "2026-01-01T00:00:00Z"}, []string{"sqlite_autoindex_observer_metrics_1"}},
		"MeshView's airtime":   {sqlMeshViewAirtime, []interface{}{gwTestObserver, 1, 2, 3}, []string{"idx_gateway_log_observer"}},
	} {
		plan := explainPlan(t, e.srv.db.conn, q.sql, q.args...)
		all := strings.Join(plan, "\n")
		t.Logf("%s:\n%s", name, all)
		for _, w := range q.want {
			if !strings.Contains(all, w) {
				t.Errorf("%s: not by %s:\n%s", name, w, all)
			}
		}
		for _, line := range plan {
			if strings.HasPrefix(line, "SCAN ") && line != "SCAN CONSTANT ROW" {
				t.Errorf("%s: a scan %q in\n%s", name, line, all)
			}
		}
	}
}

// The counts at a busy Scout owner's size: five Scouts each at its full 20
// telemetry requests an hour for 24 h from 50 repeaters, beside 20 000 rows
// of other observers; and a Scout's airtime with a day of samples under
// both spellings and its 480 sends. The query plans carry the shape; the
// times are logged, and the bounds only catch a real regression.
func TestGatewayScoutPagesCost(t *testing.T) {
	e, _ := newScoutShareEnv(t)
	now := e.clock
	scouts := []string{gwTestObserver}
	for i := 1; i < 5; i++ {
		o := strings.Repeat(fmt.Sprintf("B%d", i), 32)
		e.linkFixture(lnkID(40+i), accAID, strings.ToLower(o), account.TierVerified, e.now)
		scouts = append(scouts, o)
	}
	var rows []useLog
	for _, o := range scouts {
		for i := 0; i < 480; i++ {
			rows = append(rows, useLog{o, fmt.Sprintf("%064x", i%50), []int{gateway.PayloadReq, gateway.PayloadAnonReq, gateway.PayloadPath}[i%3],
				now.Unix() - int64(i)*180, 300, gateway.LogKindTelemetry, 1})
		}
	}
	for i := 0; i < 20_000; i++ {
		rows = append(rows, useLog{fmt.Sprintf("%064X", 0xe000+i%200), pk789("3"), gateway.PayloadReq, now.Unix() - int64(i)*4, 300, gateway.LogKindTelemetry, 1})
	}
	seedUseLog(t, e.gwTelEnv, rows)
	seedTx(t, e.gwTelEnv, gwTestObserver, now.Add(-24*time.Hour), now.Add(-time.Minute), 5*time.Minute, 10, 6)
	ctx := context.Background()
	start := time.Now()
	use, err := e.srv.db.scoutUse(ctx, accAID, now.Add(-gwScoutUseWindow).Unix())
	took := time.Since(start)
	if err != nil {
		t.Fatal(err)
	}
	n := 0
	for _, byTarget := range use {
		for _, u := range byTarget {
			n += u.Count
		}
	}
	t.Logf("scoutUse: %d requests over %d Scouts in %v", n, len(use), took)
	if len(use) != 5 || n != 5*480 {
		t.Fatalf("use of %d Scouts, %d requests", len(use), n)
	}
	if took > 2*time.Second {
		t.Fatalf("scoutUse took %v", took)
	}
	start = time.Now()
	a, err := e.srv.db.scoutAirtime(ctx, gwTestObserver, now)
	took = time.Since(start)
	if err != nil || a == nil || a.Share == nil {
		t.Fatalf("airtime %+v %v", a, err)
	}
	t.Logf("scoutAirtime: %+v in %v", *a.Share, took)
	if took > 2*time.Second {
		t.Fatalf("scoutAirtime took %v", took)
	}
}

// useKind names the kinds the log can tell apart.
func TestGatewayScoutUseKind(t *testing.T) {
	for typ, want := range map[int]string{gateway.PayloadReq: "request", gateway.PayloadAnonReq: "clock", gateway.PayloadPath: "path", 0x02: "request"} {
		if got := useKind(typ); got != want {
			t.Errorf("useKind(%d) = %q, want %q", typ, got, want)
		}
	}
}
