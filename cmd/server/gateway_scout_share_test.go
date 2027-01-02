package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"testing"

	"github.com/meshcore-analyzer/channelregistry/account"
	"github.com/meshcore-analyzer/dbschema"
	"github.com/meshcore-analyzer/gateway"
)

// Telemetry through another owner's Scout, the server's places of the
// shared rule: the owner's opt-in (the set handler), the pause the owner
// sees and the next times the public and the Scout's list show
// (telemetryPaused, per row), the Scouts an automatic switch may take; and
// a Scout's own share for others (GET and POST /api/gateway/scout-settings,
// the link notice). gwTestObserver is accAID's Scout; accOtherAID owns the
// repeaters (newGrantEnv).

// newScoutShareEnv is newGrantEnv with the settings migrated and pk789("4"),
// accOtherAID's repeater with its row through the Scout asked a minute
// ago, and no pair yet.
func newScoutShareEnv(t *testing.T) (*grantEnv, string) {
	t.Helper()
	e := newGrantEnv(t)
	e.srv.db.hasGatewaySharedFlag.forceTrue()
	pk := pk789("4")
	e.addNode(pk, "Rep 4", "repeater", false)
	e.linkFixture(lnkID(30), accOtherAID, pk, account.TierVerified, e.now)
	e.seedNode(pk, accOtherAID, gwTestObserver, e.clock.Unix()-3600, e.clock.Unix()-60, nil, nil, nil, nil)
	return e, pk
}

// setAs posts an opt-in as tok.
func (e *gwTelEnv) setAs(tok, body string) (int, GatewayRefusal, GatewayTelemetryAccepted) {
	e.t.Helper()
	w := e.req("POST", "/api/gateway/telemetry", body, withCookie(tok))
	var ref GatewayRefusal
	var ok GatewayTelemetryAccepted
	if w.Code == http.StatusAccepted {
		if err := json.Unmarshal(w.Body.Bytes(), &ok); err != nil {
			e.t.Fatal(err)
		}
	} else {
		json.Unmarshal(w.Body.Bytes(), &ref)
	}
	return w.Code, ref, ok
}

// stateAs reads the owner's block for pk as tok.
func (e *gwTelEnv) stateAs(tok, pk string) GatewayTelemetryResponse {
	e.t.Helper()
	w := e.req("GET", "/api/gateway/telemetry/"+pk, "", withCookie(tok))
	var got GatewayTelemetryResponse
	if w.Code != http.StatusOK {
		e.t.Fatalf("state: %d %s", w.Code, w.Body)
	}
	if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil {
		e.t.Fatal(err)
	}
	return got
}

func (e *gwTelEnv) seedShare(observer string, v interface{}) {
	e.t.Helper()
	if _, err := e.srv.db.conn.Exec(`INSERT INTO gateway_scout_settings (observer, shared_per_hour, updated_at) VALUES (?, ?, 1)
		ON CONFLICT(observer) DO UPDATE SET shared_per_hour = excluded.shared_per_hour`, observer, v); err != nil {
		e.t.Fatal(err)
	}
}

// The rule table, line by line, in the server's places, for accOtherAID's
// row through accAID's Scout: what the owner's pick gets (the set
// handler: runs, request, or the refusal's code and reason), the pause the
// owner sees, whether the owner, the public and the Scout's list show a
// next time, whether the list shows the row at all (the public filter),
// and whether an automatic switch may take the Scout.
func TestGatewayScoutShareRuleOnTheServer(t *testing.T) {
	day := int64(24 * 3600)
	type want struct {
		code   int
		entry  string // with 202
		reason string // the refusal's, or the accepted reason
		paused string // the owner's; "" for none
		runs   bool   // next times shown
		listed bool   // the Scout's list shows the row
		sw     bool   // a switch may take the Scout
	}
	for _, c := range []struct {
		line  string
		setup func(e *grantEnv, pk string)
		want  want
	}{
		{"the gateway closed to the account", func(e *grantEnv, pk string) {
			e.seedGrant(pk, gateway.GrantApproved, 100, 100, accAID)
			e.allowOnly(strings.Repeat("ee", 32))
		}, want{http.StatusNotFound, "", "", "", false, true, true}},
		{"the account owns the Scout", func(e *grantEnv, pk string) {
			e.linkFixture(lnkID(31), accOtherAID, strings.ToLower(gwTestObserver), account.TierVerified, e.now)
		}, want{http.StatusAccepted, "runs", "", "", true, true, true}},
		{"sharing off", func(e *grantEnv, pk string) {
			e.seedGrant(pk, gateway.GrantApproved, 100, 100, accAID)
			off := false
			e.g.cfg.Telemetry.SharedScouts = &off
		}, want{http.StatusForbidden, "", gateway.ReasonSharingOff, gateway.ReasonSharingOff, false, true, false}},
		{"the Scout has no verified owner", func(e *grantEnv, pk string) {
			e.seedGrant(pk, gateway.GrantApproved, 100, 100, accAID)
			e.unlinkObserver()
		}, want{http.StatusForbidden, "", gateway.ReasonObserverNotOwned, gateway.ReasonObserverNotOwned, false, true, false}},
		{"approved, the Scout's share 0", func(e *grantEnv, pk string) {
			e.seedGrant(pk, gateway.GrantApproved, 100, 100, accAID)
			e.seedShare(gwTestObserver, 0)
		}, want{http.StatusAccepted, "runs", gateway.ReasonSharedLimit, gateway.ReasonSharedLimit, false, true, false}},
		{"approved", func(e *grantEnv, pk string) {
			e.seedGrant(pk, gateway.GrantApproved, 100, 100, accAID)
		}, want{http.StatusAccepted, "runs", "", "", true, true, true}},
		// The owner's own pick of an approved Scout stands; only a switch
		// does not take a Scout the public pages hide.
		{"approved, the Scout hidden by the identity rule", func(e *grantEnv, pk string) {
			e.seedGrant(pk, gateway.GrantApproved, 100, 100, accAID)
			e.srv.cfg.SetNodeBlacklist([]string{gwTestObserver})
		}, want{http.StatusAccepted, "runs", "", "", true, true, false}},
		{"approved, the Scout on the observer blacklist", func(e *grantEnv, pk string) {
			e.seedGrant(pk, gateway.GrantApproved, 100, 100, accAID)
			e.g.blacklisted = func(id string) bool { return strings.EqualFold(id, gwTestObserver) }
		}, want{http.StatusConflict, "", gwReasonObserver, "", true, true, false}},
		{"requested", func(e *grantEnv, pk string) {
			e.seedGrant(pk, gateway.GrantRequested, nil, nil, nil)
		}, want{http.StatusAccepted, "request", "", gateway.ReasonAwaitingApproval, false, false, false}},
		{"declined", func(e *grantEnv, pk string) {
			e.seedGrant(pk, gateway.GrantDeclined, e.clock.Unix()-day, nil, accAID)
		}, want{http.StatusForbidden, "", gateway.ReasonNotApproved, gateway.ReasonNotApproved, false, false, false}},
		{"stopped", func(e *grantEnv, pk string) {
			e.seedGrant(pk, gateway.GrantStopped, e.clock.Unix()-day, 100, accAID)
		}, want{http.StatusForbidden, "", gateway.ReasonScoutClosed, gateway.ReasonScoutClosed, false, true, false}},
		{"no pair", func(e *grantEnv, pk string) {}, want{http.StatusAccepted, "request", "", gateway.ReasonObserverNotOwned, false, true, false}},
	} {
		t.Run(c.line, func(t *testing.T) {
			e, pk := newScoutShareEnv(t)
			c.setup(e, pk)
			ctx := context.Background()
			// The places that only read, before the pick changes anything.
			st := e.stateAs(e.otherTok, pk)
			if got := derefString(st.Paused); got != c.want.paused {
				t.Errorf("the owner's pause %q, want %q", got, c.want.paused)
			}
			if (st.Schedule.NextAt != nil) != c.want.runs {
				t.Errorf("the owner's next time %v, want shown %v", st.Schedule.NextAt, c.want.runs)
			}
			if _, pub := e.gwPublic(pk); (pub.Schedule.NextAt != nil) != c.want.runs {
				t.Errorf("the public next time %v, want shown %v", pub.Schedule.NextAt, c.want.runs)
			}
			_, list := e.scoutList(gwTestObserver)
			var row *GatewayTelemetryObserverRepeater
			for i := range list.Repeaters {
				if list.Repeaters[i].Pubkey == pk {
					row = &list.Repeaters[i]
				}
			}
			if (row != nil) != c.want.listed {
				t.Errorf("listed %v, want %v", row != nil, c.want.listed)
			} else if row != nil && (row.NextAt != nil) != c.want.runs {
				t.Errorf("the list's next time %v, want shown %v", row.NextAt, c.want.runs)
			}
			if c.line != "the gateway closed to the account" { // checked before, in telemetrySwitchFor
				scouts, err := e.srv.switchScouts(ctx, telemetrySwitchRow{target: pk, account: accOtherAID, observer: gwTestObserver}, e.clock)
				if err != nil {
					t.Fatal(err)
				}
				if scouts[strings.ToLower(gwTestObserver)] != c.want.sw {
					t.Errorf("a switch may take the Scout: %v, want %v", !c.want.sw, c.want.sw)
				}
			} else if _, ok, err := e.srv.telemetrySwitchFor(ctx, e.g, telemetrySwitchRow{target: pk, account: accOtherAID, observer: gwTestObserver}, e.clock); err != nil || ok {
				t.Errorf("a switch while closed: %v %v", ok, err)
			}
			code, ref, ok := e.setAs(e.otherTok, gwTelBody(pk, gwTestObserver, true))
			if code != c.want.code {
				t.Fatalf("the pick: %d %+v %+v, want %d", code, ref, ok, c.want.code)
			}
			switch code {
			case http.StatusAccepted:
				if ok.Entry != c.want.entry || ok.Reason != c.want.reason {
					t.Errorf("the pick: %+v, want %s %q", ok, c.want.entry, c.want.reason)
				}
				if q := e.telQueued(); len(q) != 1 || !q[0].On || q[0].Observer != gwTestObserver || q[0].AccountID != accOtherAID {
					t.Errorf("queued %+v", q)
				}
			case http.StatusForbidden, http.StatusConflict:
				if ref.Reason != c.want.reason {
					t.Errorf("the refusal %+v, want %q", ref, c.want.reason)
				}
				if q := e.telQueued(); len(q) != 0 {
					t.Errorf("queued %+v", q)
				}
			}
		})
	}
}

// The set handler's other refusals by the rule: a Scout the public pages
// hide (409 observer_unavailable, whether or not it has an owner), and 20
// requests of the account already waiting (409 request_limit); a pair
// already requested is the same request whatever the count.
func TestGatewayScoutShareSetRefusals(t *testing.T) {
	e, pk := newScoutShareEnv(t)
	e.g.blacklisted = func(id string) bool { return strings.EqualFold(id, gwTestObserver) }
	if code, ref, _ := e.setAs(e.otherTok, gwTelBody(pk, gwTestObserver, true)); code != http.StatusConflict || ref.Reason != gateway.ReasonObserverUnavailable {
		t.Fatalf("a hidden Scout: %d %+v", code, ref)
	}
	e.unlinkObserver()
	if code, ref, _ := e.setAs(e.otherTok, gwTelBody(pk, gwTestObserver, true)); code != http.StatusConflict || ref.Reason != gateway.ReasonObserverUnavailable {
		t.Fatalf("a hidden Scout with no owner: %d %+v", code, ref)
	}
	e2, pk2 := newScoutShareEnv(t)
	for i := 0; i < 19; i++ { // and the asked one of newGrantEnv: 20
		r := fmt.Sprintf("%064x", 0x5000+i)
		e2.seedNode(r, accOtherAID, gwTestObserver, 1, nil, nil, nil, nil, nil)
		e2.seedGrant(r, gateway.GrantRequested, nil, nil, nil)
	}
	if code, ref, _ := e2.setAs(e2.otherTok, gwTelBody(pk2, gwTestObserver, true)); code != http.StatusConflict || ref.Reason != gateway.ReasonRequestLimit {
		t.Fatalf("the 21st request: %d %+v", code, ref)
	}
	if code, ref, ok := e2.setAs(e2.otherTok, gwTelBody(e2.asked, gwTestObserver, true)); code != http.StatusAccepted || ok.Entry != "request" {
		t.Fatalf("a pair already requested at the limit: %d %+v %+v", code, ref, ok)
	}
}

// Only telemetry is opened: the repeater's owner's own commands (Ping or
// status, a Guest or admin login) through the Scout that approved the
// repeater stay 403 observer_not_owned, as a site admin's list aside.
func TestGatewayScoutShareBrowserCommandsStayOwnOnly(t *testing.T) {
	e := newGrantEnv(t)
	dest := destOf(t, e.approved)
	for name, typ := range map[string]int{"a REQ": gateway.PayloadReq, "an ANON_REQ": gateway.PayloadAnonReq} {
		w := e.req("POST", "/api/gateway/tx", gwBody(gwTestObserver, e.approved, gwPacket(t, typ, gateway.RouteDirect, dest)), withCookie(e.otherTok))
		var ref GatewayRefusal
		json.Unmarshal(w.Body.Bytes(), &ref)
		if w.Code != http.StatusForbidden || ref.Reason != gateway.ReasonObserverNotOwned {
			t.Fatalf("%s through the approved Scout: %d %s", name, w.Code, w.Body)
		}
	}
	if q := e.queued(); len(q) != 0 {
		t.Fatalf("queued %+v", q)
	}
}

// A site admin gets no telemetry through another owner's Scout without
// the Scout owners' approval: the pick asks, the pause says so, and no
// switch takes the Scout; site admins' list of every Scout never enters.
func TestGatewayScoutShareSiteAdminNeedsTheApproval(t *testing.T) {
	e, pk := newScoutShareEnv(t)
	e.g.cfg.SiteAdminAccounts = []string{accOtherAID}
	if code, ref, ok := e.setAs(e.otherTok, gwTelBody(pk, gwTestObserver, true)); code != http.StatusAccepted || ok.Entry != "request" {
		t.Fatalf("a site admin's pick: %d %+v %+v", code, ref, ok)
	}
	if st := e.stateAs(e.otherTok, pk); derefString(st.Paused) != gateway.ReasonObserverNotOwned || st.Schedule.NextAt != nil {
		t.Fatalf("a site admin's row runs: %+v", st)
	}
	scouts, err := e.srv.switchScouts(context.Background(), telemetrySwitchRow{target: pk, account: accOtherAID, observer: gwTestObserver}, e.clock)
	if err != nil || scouts[strings.ToLower(gwTestObserver)] {
		t.Fatalf("a switch may take the Scout for a site admin: %v %v", scouts, err)
	}
}

// Before the grants' migration the set handler answers as before: a Scout
// the account does not own is 403 observer_not_owned, and its own runs.
func TestGatewayScoutShareSetBeforeTheMigration(t *testing.T) {
	e, pk := newScoutShareEnv(t)
	e.srv.db.hasGatewayGrantsFlag.v.Store(false)
	e.srv.db.hasGatewaySharedFlag.v.Store(false)
	if code, ref, _ := e.setAs(e.otherTok, gwTelBody(pk, gwTestObserver, true)); code != http.StatusForbidden || ref.Reason != gateway.ReasonObserverNotOwned {
		t.Fatalf("another's Scout: %d %+v", code, ref)
	}
	if st := e.stateAs(e.otherTok, pk); derefString(st.Paused) != gateway.ReasonObserverNotOwned {
		t.Fatalf("the pause: %+v", st.Paused)
	}
	e.linkFixture(lnkID(31), accOtherAID, strings.ToLower(gwTestObserver), account.TierVerified, e.now)
	if code, ref, ok := e.setAs(e.otherTok, gwTelBody(pk, gwTestObserver, true)); code != http.StatusAccepted || ok.Entry != "runs" {
		t.Fatalf("its own Scout: %d %+v %+v", code, ref, ok)
	}
}

// settingsAs reads GET /api/gateway/scout-settings as tok.
func (e *gwTelEnv) settingsAs(tok, query string) (int, GatewayScoutSettingsResponse) {
	e.t.Helper()
	w := e.req("GET", "/api/gateway/scout-settings"+query, "", withCookie(tok))
	var got GatewayScoutSettingsResponse
	if w.Code == http.StatusOK {
		if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil {
			e.t.Fatal(err)
		}
		if cc := w.Header().Get("Cache-Control"); cc != "no-store" {
			e.t.Fatalf("Cache-Control %q", cc)
		}
	}
	return w.Code, got
}

func (e *gwTelEnv) setShareAs(tok, body string, mod ...func(*http.Request)) (int, GatewayRefusal, string) {
	e.t.Helper()
	w := e.req("POST", "/api/gateway/scout-settings", body, append([]func(*http.Request){withCookie(tok)}, mod...)...)
	var ref GatewayRefusal
	var ok GatewayTelemetryAccepted
	if w.Code == http.StatusAccepted {
		if err := json.Unmarshal(w.Body.Bytes(), &ok); err != nil {
			e.t.Fatal(err)
		}
	} else {
		json.Unmarshal(w.Body.Bytes(), &ref)
	}
	return w.Code, ref, ok.ID
}

// GET /api/gateway/scout-settings: the default in force, the hourly
// limit, and each Scout the account owns with its own value and the value
// in force, capped at the hourly limit when that is lowered after a value
// was stored; a default above the limit is capped too. Another account
// owns no Scout here.
func TestGatewayScoutSettingsRead(t *testing.T) {
	e, _ := newScoutShareEnv(t)
	if _, err := e.srv.db.conn.Exec(`UPDATE observers SET name = 'Bench' WHERE id IN (?, lower(?))`, gwTestObserver, gwTestObserver); err != nil {
		t.Fatal(err)
	}
	code, got := e.settingsAs(e.tok, "")
	if code != http.StatusOK || got.DefaultSharedPerHour != 10 || got.ObserverPerHour != 20 || len(got.Scouts) != 1 ||
		got.Scouts[0].Observer != gwTestObserver || got.Scouts[0].Name != "Bench" || got.Scouts[0].SharedPerHour != nil || got.Scouts[0].InForce != 10 {
		t.Fatalf("the default: %d %+v", code, got)
	}
	e.seedShare(gwTestObserver, 15)
	if _, got := e.settingsAs(e.tok, ""); got.Scouts[0].SharedPerHour == nil || *got.Scouts[0].SharedPerHour != 15 || got.Scouts[0].InForce != 15 {
		t.Fatalf("an own value: %+v", got.Scouts)
	}
	e.g.cfg.Telemetry.ObserverPerHour = 8
	if _, got := e.settingsAs(e.tok, ""); got.ObserverPerHour != 8 || got.DefaultSharedPerHour != 8 || *got.Scouts[0].SharedPerHour != 15 || got.Scouts[0].InForce != 8 {
		t.Fatalf("the hourly limit lowered: %+v", got)
	}
	e.seedShare(gwTestObserver, nil)
	big := 30
	e.g.cfg.Telemetry.ObserverPerHour, e.g.cfg.Telemetry.SharedPerHour = 20, &big
	if _, got := e.settingsAs(e.tok, ""); got.DefaultSharedPerHour != 20 || got.Scouts[0].SharedPerHour != nil || got.Scouts[0].InForce != 20 {
		t.Fatalf("a default above the hourly limit: %+v", got)
	}
	if code, got := e.settingsAs(e.otherTok, ""); code != http.StatusOK || len(got.Scouts) != 0 || got.Scouts == nil {
		t.Fatalf("another account: %d %+v", code, got)
	}
	if code, _ := e.settingsAs(e.tok, "?request=nope"); code != http.StatusBadRequest {
		t.Fatalf("a bad request id: %d", code)
	}
	if w := e.req("GET", "/api/gateway/scout-settings", ""); w.Code != http.StatusUnauthorized {
		t.Fatalf("no session: %d", w.Code)
	}
}

// sharing says whether the site runs others' repeaters through Scouts
// (gateway.telemetry.sharedScouts): the section says so while it is off,
// and decisions are still taken then.
func TestGatewayScoutSettingsRead_Sharing(t *testing.T) {
	e, _ := newScoutShareEnv(t)
	w := e.req("GET", "/api/gateway/scout-settings", "", withCookie(e.tok))
	if w.Code != http.StatusOK || !strings.Contains(w.Body.String(), `"sharing":true`) {
		t.Fatalf("on by default: %d %s", w.Code, w.Body.String())
	}
	off := false
	e.g.cfg.Telemetry.SharedScouts = &off
	if code, got := e.settingsAs(e.tok, ""); code != http.StatusOK || got.Sharing || len(got.Scouts) != 1 {
		t.Fatalf("sharing off: %d %+v", code, got)
	}
	w = e.req("GET", "/api/gateway/scout-settings", "", withCookie(e.tok))
	if !strings.Contains(w.Body.String(), `"sharing":false`) {
		t.Fatalf("sharing off, the body: %s", w.Body.String())
	}
}

// A Scout whose observers row is gone (the observer list dropped it) but
// that holds grants still shows its own value, 0 included, with no name; a
// node the account owns that is no Scout (no observers row, no grants) is
// not listed, even with a stored value.
func TestGatewayScoutSettingsRead_ScoutWithoutObserversRow(t *testing.T) {
	e, pk := newScoutShareEnv(t)
	rep := pk789("5")
	e.addNode(rep, "Rep 5", "repeater", false)
	e.linkFixture(lnkID(31), accAID, rep, account.TierVerified, e.now)
	e.seedShare(strings.ToUpper(rep), 3)
	e.seedGrant(pk, gateway.GrantApproved, 100, 100, accAID)
	e.seedShare(gwTestObserver, 0)
	if _, err := e.srv.db.conn.Exec(`DELETE FROM observers WHERE id IN (?, lower(?))`, gwTestObserver, gwTestObserver); err != nil {
		t.Fatal(err)
	}
	code, got := e.settingsAs(e.tok, "")
	if code != http.StatusOK || len(got.Scouts) != 1 || got.Scouts[0].Observer != gwTestObserver || got.Scouts[0].Name != "" ||
		got.Scouts[0].SharedPerHour == nil || *got.Scouts[0].SharedPerHour != 0 || got.Scouts[0].InForce != 0 {
		t.Fatalf("a Scout without its observers row: %d %+v", code, got.Scouts)
	}
	// With no grants either it is no Scout of the list.
	if _, err := e.srv.db.conn.Exec(`DELETE FROM gateway_scout_grants`); err != nil {
		t.Fatal(err)
	}
	if _, got := e.settingsAs(e.tok, ""); len(got.Scouts) != 0 {
		t.Fatalf("no observers row, no grants: %+v", got.Scouts)
	}
}

// POST /api/gateway/scout-settings: any verified owner of the Scout may
// set 0 up to the hourly limit, or null for the default; it is checked,
// then queued for the ingestor. Over the limit, a wrong account, a bad
// body and a cross-site request are refused with nothing queued; the
// decisions' limit per account applies.
func TestGatewayScoutSettingSet(t *testing.T) {
	e, _ := newScoutShareEnv(t)
	body := func(observer, v string) string { return `{"observer":"` + observer + `","sharedPerHour":` + v + `}` }
	for _, v := range []string{"0", "7", "20", "null"} {
		if code, ref, id := e.setShareAs(e.tok, body(strings.ToLower(gwTestObserver), v)); code != http.StatusAccepted || id == "" {
			t.Fatalf("value %v: %d %+v", v, code, ref)
		}
	}
	q := e.telQueued()
	if len(q) != 4 {
		t.Fatalf("queued %d", len(q))
	}
	values := map[string]bool{} // the queue's order is not the posts'
	for i, r := range q {
		if r.Validate() != nil || r.Setting == nil || r.AccountID != accAID || r.Observer != gwTestObserver || r.Target != "" || r.On {
			t.Fatalf("queued %d: %+v %+v", i, r, r.Setting)
		}
		v := "null"
		if r.Setting.SharedPerHour != nil {
			v = fmt.Sprint(*r.Setting.SharedPerHour)
		}
		values[v] = true
	}
	if len(values) != 4 || !values["0"] || !values["7"] || !values["20"] || !values["null"] {
		t.Fatalf("queued values %v", values)
	}
	for name, c := range map[string]struct {
		tok  string
		body string
		code int
	}{
		"over the hourly limit": {e.tok, body(gwTestObserver, "21"), http.StatusBadRequest},
		"negative":              {e.tok, body(gwTestObserver, "-1"), http.StatusBadRequest},
		"not a number":          {e.tok, body(gwTestObserver, `"5"`), http.StatusBadRequest},
		"a bad key":             {e.tok, body("B0", "5"), http.StatusBadRequest},
		"the repeater owner":    {e.otherTok, body(gwTestObserver, "5"), http.StatusForbidden},
	} {
		if code, _, _ := e.setShareAs(c.tok, c.body); code != c.code {
			t.Errorf("%s: %d, want %d", name, code, c.code)
		}
	}
	e.g.cfg.Telemetry.ObserverPerHour = 8
	if code, _, _ := e.setShareAs(e.tok, body(gwTestObserver, "9")); code != http.StatusBadRequest {
		t.Errorf("over a lowered hourly limit: %d", code)
	}
	e.g.cfg.Telemetry.ObserverPerHour = 0
	if code, _, _ := e.setShareAs(e.tok, body(gwTestObserver, "5"), func(r *http.Request) { r.Header.Set("Origin", "https://evil.example") }); code != http.StatusForbidden {
		t.Errorf("cross-site: %d", code)
	}
	if n := len(e.telQueued()); n != 4 {
		t.Fatalf("queued %d after the refusals", n)
	}
	// The decisions' limit: 20 at once, shared with scout-grants.
	for i := len(q); i < gwGrantBurst; i++ {
		if code, ref, _ := e.setShareAs(e.tok, body(gwTestObserver, "3")); code != http.StatusAccepted {
			t.Fatalf("setting %d: %d %+v", i+1, code, ref)
		}
	}
	if code, ref, _ := e.setShareAs(e.tok, body(gwTestObserver, "3")); code != http.StatusTooManyRequests || ref.Reason != gwReasonLimit {
		t.Fatalf("over the burst: %d %+v", code, ref)
	}
}

// The link notice: a Scout whose stored value differs from the default in
// force tells its new owner (sharedPerHour), as the grants do; a value
// equal to the default in force, none, or an unmigrated database says
// nothing.
func TestGatewayScoutShareLinkNotice(t *testing.T) {
	for _, c := range []struct {
		name   string
		stored interface{}
		def    *int // the operator's default; nil for 10
		flag   bool
		want   *int
	}{
		{"an inherited value", 4, nil, true, intp(4)},
		{"an inherited 0", 0, nil, true, intp(0)},
		{"the default stored as a value", 10, nil, true, nil},
		{"over the hourly limit: its cap", 25, nil, true, intp(20)},
		{"over the hourly limit, as the default's cap", 25, intp(30), true, nil},
		{"none", nil, nil, true, nil},
		{"an unmigrated database", 4, nil, false, nil},
	} {
		t.Run(c.name, func(t *testing.T) {
			e, _ := newScoutShareEnv(t)
			e.g.cfg.Telemetry.SharedPerHour = c.def
			e.seedShare(gwTestObserver, c.stored)
			if !c.flag {
				e.srv.db.hasGatewaySharedFlag.v.Store(false)
			}
			st := linkStatusNode(t, e, gwTestObserver)
			if (st.SharedPerHour == nil) != (c.want == nil) || (c.want != nil && *st.SharedPerHour != *c.want) {
				t.Fatalf("sharedPerHour %v, want %v", st.SharedPerHour, c.want)
			}
		})
	}
}

// linkStatusNode makes a new account B link observer's node (after A's
// link ended: the Scout changes owner) and reads the node's status, as the
// page does after the advert.
func linkStatusNode(t *testing.T, e *grantEnv, observer string) AccountLinkStatusNode {
	t.Helper()
	b := strings.Repeat("7c", 16)
	bTok := e.signedInAs(pk789("d"), b, "e00000000000000a")
	if _, err := e.srv.db.conn.Exec(`UPDATE account_node_links SET status = 'left', ended_at = 1, ended_by = 'owner' WHERE link_id = ?`, lnkID(9)); err != nil {
		t.Fatal(err)
	}
	pk := strings.ToLower(observer)
	e.linkFixture(lnkID(40), b, pk, account.TierVerified, e.now)
	batch := "f00000000000cccc"
	ms := e.now.UnixMilli()
	if _, err := e.srv.db.conn.Exec(`INSERT INTO account_proofs (request_id, kind, account_id, pubkey, code, status, created_at, expires_at, proven_at, batch_id)
		VALUES (?, 'link', ?, ?, '7KX9QN', 'proven', ?, ?, ?, ?)`, "00000000000000c0", b, pk, ms, ms+3600000, ms, batch); err != nil {
		t.Fatal(err)
	}
	w := e.req("GET", "/api/account/links/requests/"+batch, "", withCookie(bTok))
	var got AccountLinkStatusResponse
	if w.Code != http.StatusOK || json.Unmarshal(w.Body.Bytes(), &got) != nil || len(got.Nodes) != 1 || got.Nodes[0].Status != "linked" {
		t.Fatalf("status: %d %s", w.Code, w.Body)
	}
	return got.Nodes[0]
}

// The server reads a Scout's own value behind its probe flag: on a
// database the ingestor has not migrated (no settings table, no shared
// marks) every Scout has the default, and nothing fails.
func TestGatewayScoutShareProbeFlag(t *testing.T) {
	migrated := func(shared bool) func(*sql.DB) {
		return func(rw *sql.DB) {
			for _, q := range []string{
				`ALTER TABLE nodes ADD COLUMN name TEXT`, `ALTER TABLE nodes ADD COLUMN role TEXT`,
				`ALTER TABLE observers ADD COLUMN last_seen TEXT`,
			} {
				if _, err := rw.Exec(q); err != nil {
					t.Fatal(err)
				}
			}
			if err := dbschema.EnsureAccounts(rw); err != nil {
				t.Fatal(err)
			}
			if err := dbschema.EnsureGateway(rw); err != nil {
				t.Fatal(err)
			}
			if !shared {
				for _, q := range []string{`DROP TABLE gateway_scout_settings`, `DROP INDEX idx_gateway_scout_grants_approved`,
					`ALTER TABLE gateway_log DROP COLUMN shared`, `ALTER TABLE gateway_telemetry_floods DROP COLUMN shared`} {
					if _, err := rw.Exec(q); err != nil {
						t.Fatal(err)
					}
				}
			}
			if _, err := rw.Exec(`INSERT INTO gateway_telemetry_nodes (pubkey, account_id, observer, enabled_at, last_try_at) VALUES (?, 'acct', ?, 1, 100)`,
				pk789("2"), gwTestObserver); err != nil {
				t.Fatal(err)
			}
		}
	}
	ctx := context.Background()
	old := gwSchemaTestDB(t, migrated(false))
	if !old.hasGatewayGrants() || old.hasGatewayShared() {
		t.Fatalf("grants %v, shared %v", old.hasGatewayGrants(), old.hasGatewayShared())
	}
	read := (&gateway.Config{}).ScoutRead(old.hasGatewayGrants(), old.hasGatewayShared())
	if v, err := read.StoredShare(ctx, old.conn, gwTestObserver); err != nil || v != -1 {
		t.Fatalf("a Scout's value on an old database: %d %v", v, err)
	}
	if rows, err := old.GatewayTelemetryObserverRepeaters(ctx, gwTestObserver, read); err != nil || len(rows) != 1 {
		t.Fatalf("the Scout list on an old database: %d rows, %v", len(rows), err)
	}
	if _, err := read.Access(ctx, old.conn, "acct", gwTestObserver, pk789("2")); err != nil {
		t.Fatalf("the rule on an old database: %v", err)
	}
	if _, err := read.Choice(ctx, old.conn, "acct", gwTestObserver, pk789("2")); err != nil {
		t.Fatalf("the pick on an old database: %v", err)
	}
	if rows, err := old.GatewayScoutSettings(ctx, "acct", gwScoutSettingsMax); err != nil || rows == nil {
		t.Fatalf("the settings on an old database: %v %v", rows, err)
	}
	if fresh := gwSchemaTestDB(t, migrated(true)); !fresh.hasGatewayShared() {
		t.Fatal("the settings not detected once migrated")
	}
}

// The new reads each go by a key: a Scout's own value and the Scouts an
// automatic switch may take by the settings' primary key and the approved
// pairs' partial index, and the account's Scouts by its links.
func TestGatewayScoutShareQueryPlans(t *testing.T) {
	e, _ := newScoutShareEnv(t)
	for name, q := range map[string]struct {
		sql  string
		args []interface{}
		want string
	}{
		"a Scout's value":      {gateway.SQLStoredShare, []interface{}{gwTestObserver}, "sqlite_autoindex_gateway_scout_settings_1"},
		"the approved pairs":   {sqlApprovedScouts, []interface{}{pk789("3"), 100}, "idx_gateway_scout_grants_approved"},
		"the account's Scouts": {sqlScoutSettings, []interface{}{accAID, 100}, "idx_links_account"},
	} {
		plan := explainPlan(t, e.srv.db.conn, q.sql, q.args...)
		all := strings.Join(plan, "\n")
		t.Logf("%s:\n%s", name, all)
		if !strings.Contains(all, q.want) {
			t.Errorf("%s: not by %s:\n%s", name, q.want, all)
		}
		for _, line := range plan {
			if strings.HasPrefix(line, "SCAN ") && line != "SCAN CONSTANT ROW" {
				t.Errorf("%s: a scan %q in\n%s", name, line, all)
			}
		}
	}
}
