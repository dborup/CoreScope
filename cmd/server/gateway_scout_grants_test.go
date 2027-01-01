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

// Telemetry through another owner's Scout, the server's side: a Scout
// owner's decisions (checked, then queued), the Scout owner's list with
// "given before", the count on the link answer, the public filter, and the
// probe flag. gwTestObserver is the Scout; accAID owns its node (newGwEnv).
// accOtherAID is the repeaters' owner who asked. Rows and grants are test
// fixtures written as the ingestor would; the server never writes.

// grantEnv is a telemetry env whose Scout has grants: accOtherAID owns the
// repeaters pk789("2") (requested) and pk789("3") (approved by accAID),
// each with its row through the Scout.
type grantEnv struct {
	*gwTelEnv
	otherTok string
	asked    string // requested
	approved string
}

func newGrantEnv(t *testing.T) *grantEnv {
	t.Helper()
	e := &grantEnv{gwTelEnv: newGwTelEnv(t, nil), asked: pk789("2"), approved: pk789("3")}
	e.srv.db.hasGatewayGrantsFlag.forceTrue()
	e.otherTok = e.signedInAs(pk789("c"), accOtherAID, "e000000000000009")
	for i, pk := range []string{e.asked, e.approved} {
		e.addNode(pk, fmt.Sprintf("Rep %d", i+2), "repeater", false)
		e.linkFixture(lnkID(20+i), accOtherAID, pk, account.TierVerified, e.now)
		e.seedNode(pk, accOtherAID, gwTestObserver, e.clock.Unix()-60, nil, nil, nil, nil, nil)
	}
	e.seedGrant(e.asked, gateway.GrantRequested, nil, nil, nil)
	e.seedGrant(e.approved, gateway.GrantApproved, 100, 100, accAID)
	return e
}

func (e *gwTelEnv) seedGrant(target, state string, decidedAt, approvedAt, by interface{}) {
	e.t.Helper()
	if _, err := e.srv.db.conn.Exec(`INSERT INTO gateway_scout_grants (observer, target, state, requested_at, decided_at, approved_at, decided_by)
		VALUES (?, ?, ?, 50, ?, ?, ?) ON CONFLICT(observer, target) DO UPDATE SET state = excluded.state, decided_at = excluded.decided_at,
		approved_at = excluded.approved_at, decided_by = excluded.decided_by`, gwTestObserver, target, state, decidedAt, approvedAt, by); err != nil {
		e.t.Fatal(err)
	}
}

func grantBody(observer, target, action string) string {
	b, _ := json.Marshal(GatewayScoutGrantRequest{Observer: observer, Target: target, Action: action})
	return string(b)
}

// decide posts a decision as tok; it returns the code, a refusal and the id.
func (e *gwTelEnv) decide(tok, body string, mod ...func(*http.Request)) (int, GatewayRefusal, string) {
	e.t.Helper()
	w := e.req("POST", "/api/gateway/scout-grants", body, append([]func(*http.Request){withCookie(tok)}, mod...)...)
	var ref GatewayRefusal
	var ok GatewayTelemetryAccepted
	if w.Code == http.StatusAccepted {
		if err := json.Unmarshal(w.Body.Bytes(), &ok); err != nil {
			e.t.Fatal(err)
		}
	} else {
		json.Unmarshal(w.Body.Bytes(), &ref)
	}
	if cc := w.Header().Get("Cache-Control"); w.Code != http.StatusNotFound && cc != "no-store" {
		e.t.Fatalf("Cache-Control %q", cc)
	}
	return w.Code, ref, ok.ID
}

// grantsOf reads the Scout owner's list as tok.
func (e *gwTelEnv) grantsOf(tok, query string) (int, GatewayScoutGrantsResponse, string) {
	e.t.Helper()
	w := e.req("GET", "/api/gateway/scout-grants"+query, "", withCookie(tok))
	var got GatewayScoutGrantsResponse
	if w.Code == http.StatusOK {
		if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil {
			e.t.Fatal(err)
		}
		if cc := w.Header().Get("Cache-Control"); cc != "no-store" {
			e.t.Fatalf("Cache-Control %q", cc)
		}
	}
	return w.Code, got, w.Body.String()
}

// A Scout owner's decision: checked for the owner and the pair's state,
// then queued for the ingestor, which checks both again.
func TestGatewayScoutGrantDecide(t *testing.T) {
	e := newGrantEnv(t)
	// Signed out, cross-site, a bad body.
	if w := e.req("POST", "/api/gateway/scout-grants", grantBody(gwTestObserver, e.asked, gateway.GrantApprove)); w.Code != http.StatusUnauthorized {
		t.Fatalf("signed out: %d", w.Code)
	}
	if code, _, _ := e.decide(e.tok, grantBody(gwTestObserver, e.asked, gateway.GrantApprove), func(r *http.Request) {
		r.Header.Set("Origin", "https://evil.example")
	}); code != http.StatusForbidden {
		t.Fatalf("cross-site: %d", code)
	}
	for name, body := range map[string]string{
		"an unknown action": grantBody(gwTestObserver, e.asked, "approved"),
		"no action":         grantBody(gwTestObserver, e.asked, ""),
		"a short Scout":     grantBody(gwTestObserver[:62], e.asked, gateway.GrantApprove),
		"a short repeater":  grantBody(gwTestObserver, e.asked[:62], gateway.GrantApprove),
		"not an object":     `[]`,
		"an unknown field":  `{"observer":"` + gwTestObserver + `","target":"` + e.asked + `","action":"approve","x":1}`,
	} {
		if code, _, _ := e.decide(e.tok, body); code != http.StatusBadRequest {
			t.Errorf("%s: %d", name, code)
		}
	}
	// Not an owner of the Scout: the repeater's own owner, for instance.
	for _, a := range []string{gateway.GrantApprove, gateway.GrantDecline, gateway.GrantStop} {
		if code, ref, _ := e.decide(e.otherTok, grantBody(gwTestObserver, e.asked, a)); code != http.StatusForbidden || ref.Reason != gateway.ReasonObserverNotOwned {
			t.Errorf("%s by the asker: %d %+v", a, code, ref)
		}
	}
	// A decision that does not fit the pair, or no pair.
	for _, c := range []struct{ target, action string }{
		{e.asked, gateway.GrantStop}, {e.approved, gateway.GrantDecline}, {pk789("4"), gateway.GrantApprove},
	} {
		if code, ref, _ := e.decide(e.tok, grantBody(gwTestObserver, c.target, c.action)); code != http.StatusConflict || ref.Reason != gateway.ReasonGrantChanged {
			t.Errorf("%s on %.8s: %d %+v", c.action, c.target, code, ref)
		}
	}
	if q := e.telQueued(); len(q) != 0 {
		t.Fatalf("queued a refused decision: %+v", q)
	}
	// The Scout's owner: keys in any case, queued as the ingestor reads them.
	code, _, id := e.decide(e.tok, grantBody(strings.ToLower(gwTestObserver), strings.ToUpper(e.asked), gateway.GrantApprove))
	if code != http.StatusAccepted || id == "" {
		t.Fatalf("approve: %d", code)
	}
	q := e.telQueued()
	if len(q) != 1 || q[0].RequestID != id || q[0].AccountID != accAID || q[0].Observer != gwTestObserver || q[0].Target != e.asked ||
		q[0].Grant != gateway.GrantApprove || q[0].On || q[0].Validate() != nil {
		t.Fatalf("queued %+v", q)
	}
	if code, _, _ := e.decide(e.tok, grantBody(gwTestObserver, e.approved, gateway.GrantStop)); code != http.StatusAccepted {
		t.Fatalf("stop: %d", code)
	}
	// The result, by the id.
	code, got, _ := e.grantsOf(e.tok, "?request="+id)
	if code != http.StatusOK || got.Request == nil || got.Request.ID != id || got.Request.Status != gwRequestPending {
		t.Fatalf("request status: %d %+v", code, got.Request)
	}
	if code, _, _ := e.grantsOf(e.tok, "?request=nope"); code != http.StatusBadRequest {
		t.Fatalf("a bad request id: %d", code)
	}
}

// A Scout owner decides within its own limit: a burst, then 429.
func TestGatewayScoutGrantDecideLimit(t *testing.T) {
	e := newGrantEnv(t)
	n := 0
	for ; n < 100; n++ {
		code, ref, _ := e.decide(e.tok, grantBody(gwTestObserver, e.asked, gateway.GrantApprove))
		if code == http.StatusTooManyRequests {
			if ref.Reason != gwReasonLimit {
				t.Fatalf("limited with %+v", ref)
			}
			break
		}
		if code != http.StatusAccepted {
			t.Fatalf("decision %d: %d", n, code)
		}
	}
	if n != gwGrantBurst {
		t.Fatalf("%d decisions before the limit, want the burst %d", n, gwGrantBurst)
	}
}

// Nothing of it answers while telemetry is off.
func TestGatewayScoutGrantsOff(t *testing.T) {
	e := newGwEnv(t, nil)
	if w := e.req("POST", "/api/gateway/scout-grants", grantBody(gwTestObserver, pk789("2"), gateway.GrantApprove), withCookie(e.tok)); w.Code != http.StatusNotFound {
		t.Fatalf("POST while off: %d", w.Code)
	}
	if w := e.req("GET", "/api/gateway/scout-grants", "", withCookie(e.tok)); w.Code != http.StatusNotFound {
		t.Fatalf("GET while off: %d", w.Code)
	}
}

// The Scout owner's list: each Scout the account owns with its grants,
// requests no row waits on and repeaters the node list hides left out,
// and no account named anywhere.
func TestGatewayScoutGrantsList(t *testing.T) {
	e := newGrantEnv(t)
	e.seedGrant(pk789("5"), gateway.GrantRequested, nil, nil, nil) // no row waits on it
	e.seedGrant(pk789("6"), gateway.GrantDeclined, 200, nil, accAID)
	e.seedGrant(pk789("7"), gateway.GrantStopped, 300, 250, accAID)
	code, got, body := e.grantsOf(e.tok, "")
	if code != http.StatusOK || len(got.Scouts) != 1 {
		t.Fatalf("%d %s", code, body)
	}
	s := got.Scouts[0]
	if s.Observer != gwTestObserver || s.Name != "Bench" || s.GrantsBefore != 0 {
		t.Fatalf("the Scout: %+v", s)
	}
	states := map[string]GatewayScoutGrant{}
	for _, g := range s.Grants {
		states[g.Target] = g
	}
	if len(states) != 4 || states[e.asked].State != gateway.GrantRequested || states[e.asked].Name != "Rep 2" || states[e.asked].RequestedAt != 50 ||
		states[e.asked].DecidedAt != nil || states[e.approved].State != gateway.GrantApproved || *states[e.approved].DecidedAt != 100 ||
		states[pk789("6")].State != gateway.GrantDeclined || states[pk789("7")].State != gateway.GrantStopped {
		t.Fatalf("grants %+v", s.Grants)
	}
	if _, ok := states[pk789("5")]; ok {
		t.Fatal("a request no row waits on is listed")
	}
	for _, g := range s.Grants {
		if g.GivenBefore {
			t.Fatalf("%.8s given before by its own approver's account", g.Target)
		}
	}
	for _, aid := range []string{accAID, accOtherAID} {
		if strings.Contains(body, aid) {
			t.Fatalf("the answer names an account: %s", body)
		}
	}
	// Another account owns no Scout: an empty list.
	if code, got, _ := e.grantsOf(e.otherTok, ""); code != http.StatusOK || got.Scouts == nil || len(got.Scouts) != 0 {
		t.Fatalf("the asker's list: %d %+v", code, got)
	}
	// A repeater the node list hides is left out.
	e.srv.cfg.SetNodeBlacklist([]string{e.approved})
	if _, got, _ := e.grantsOf(e.tok, ""); len(got.Scouts[0].Grants) != 3 {
		t.Fatalf("a hidden repeater listed: %+v", got.Scouts[0].Grants)
	}
	if w := e.req("GET", "/api/gateway/scout-grants", ""); w.Code != http.StatusUnauthorized {
		t.Fatalf("signed out: %d", w.Code)
	}
}

// A request stops waiting once the row's own account owns the Scout: the
// asker linked it, or one of the Scout's owners took the repeater over and
// picked it. The row runs as own, and the owners' list leaves the pair
// out until the cleanup deletes it.
func TestGatewayScoutGrantsOwnRowNoLongerWaits(t *testing.T) {
	listed := func(e *grantEnv) bool {
		t.Helper()
		_, got, body := e.grantsOf(e.tok, "")
		if len(got.Scouts) != 1 {
			t.Fatalf("the Scouts: %s", body)
		}
		for _, g := range got.Scouts[0].Grants {
			if g.Target == e.asked {
				return true
			}
		}
		return false
	}
	t.Run("the asker linked the Scout", func(t *testing.T) {
		e := newGrantEnv(t)
		if !listed(e) {
			t.Fatal("the request is not listed before")
		}
		e.linkFixture(lnkID(31), accOtherAID, strings.ToLower(gwTestObserver), account.TierVerified, e.now)
		if listed(e) {
			t.Fatal("a request of the Scout's own owner is listed")
		}
	})
	t.Run("a Scout owner took the repeater over", func(t *testing.T) {
		e := newGrantEnv(t)
		if _, err := e.srv.db.conn.Exec(`UPDATE gateway_telemetry_nodes SET account_id = ? WHERE pubkey = ?`, accAID, e.asked); err != nil {
			t.Fatal(err)
		}
		if listed(e) {
			t.Fatal("a request of the Scout's own owner is listed")
		}
	})
	t.Run("a self-reported link is no owner", func(t *testing.T) {
		e := newGrantEnv(t)
		e.linkFixture(lnkID(31), accOtherAID, strings.ToLower(gwTestObserver), account.TierSelfReported, e.now)
		if !listed(e) {
			t.Fatal("a request still waiting is not listed")
		}
	})
}

// "Given before", with two owners: A approves, A goes, and B sees the
// approval as given before; once B approves it, it is not. An approval
// whose account was deleted (decided_by empty) is given before too. The
// answer says yes or no, never the account.
func TestGatewayScoutGrantsGivenBefore(t *testing.T) {
	e := newGrantEnv(t)
	b := strings.Repeat("7c", 16)
	bTok := e.signedInAs(pk789("d"), b, "e00000000000000a")
	e.linkFixture(lnkID(30), b, strings.ToLower(gwTestObserver), account.TierVerified, e.now)
	given := func(tok string) (bool, int, string) {
		t.Helper()
		_, got, body := e.grantsOf(tok, "")
		if len(got.Scouts) != 1 {
			t.Fatalf("scouts %+v", got.Scouts)
		}
		for _, g := range got.Scouts[0].Grants {
			if g.Target == e.approved {
				return g.GivenBefore, got.Scouts[0].GrantsBefore, body
			}
		}
		t.Fatal("the approval is not listed")
		return false, 0, ""
	}
	if g, n, _ := given(bTok); g || n != 0 {
		t.Fatalf("A still an owner: given before %v, %d", g, n)
	}
	if _, err := e.srv.db.conn.Exec(`UPDATE account_node_links SET status = 'left', ended_at = 1, ended_by = 'owner' WHERE link_id = ?`, lnkID(9)); err != nil {
		t.Fatal(err)
	}
	g, n, body := given(bTok)
	if !g || n != 1 {
		t.Fatalf("A gone: given before %v, %d", g, n)
	}
	if strings.Contains(body, accAID) {
		t.Fatalf("the answer names the approver: %s", body)
	}
	e.seedGrant(e.approved, gateway.GrantApproved, 500, 100, b)
	if g, n, _ := given(bTok); g || n != 0 {
		t.Fatalf("approved by B: given before %v, %d", g, n)
	}
	e.seedGrant(e.approved, gateway.GrantApproved, 500, 100, nil)
	if g, n, _ := given(bTok); !g || n != 1 {
		t.Fatalf("its account deleted: given before %v, %d", g, n)
	}
	// Only an approval is given before: a stopped one is not counted.
	e.seedGrant(e.approved, gateway.GrantStopped, 600, 100, nil)
	if g, n, _ := given(bTok); g || n != 0 {
		t.Fatalf("stopped: given before %v, %d", g, n)
	}
	// The new owner may stop what it inherited.
	e.seedGrant(e.approved, gateway.GrantApproved, 500, 100, nil)
	if code, _, _ := e.decide(bTok, grantBody(gwTestObserver, e.approved, gateway.GrantStop)); code != http.StatusAccepted {
		t.Fatalf("the new owner's stop: %d", code)
	}
	if q := e.telQueued(); len(q) != 1 || q[0].AccountID != b || q[0].Grant != gateway.GrantStop {
		t.Fatalf("queued %+v", q)
	}
}

// The link answer counts the approvals a newly linked Scout was given
// before, and says nothing for a node without any.
func TestGatewayScoutGrantsLinkNotice(t *testing.T) {
	e := newGrantEnv(t)
	b := strings.Repeat("7c", 16)
	bTok := e.signedInAs(pk789("d"), b, "e00000000000000a")
	// A's link ends; B links the Scout, and another node with no grants.
	if _, err := e.srv.db.conn.Exec(`UPDATE account_node_links SET status = 'left', ended_at = 1, ended_by = 'owner' WHERE link_id = ?`, lnkID(9)); err != nil {
		t.Fatal(err)
	}
	e.linkFixture(lnkID(30), b, strings.ToLower(gwTestObserver), account.TierVerified, e.now)
	e.linkFixture(lnkID(31), b, pk789("8"), account.TierVerified, e.now)
	batch := "f00000000000bbbb"
	ms := e.now.UnixMilli()
	for i, pk := range []string{strings.ToLower(gwTestObserver), pk789("8")} {
		if _, err := e.srv.db.conn.Exec(`INSERT INTO account_proofs (request_id, kind, account_id, pubkey, code, status, created_at, expires_at, proven_at, batch_id)
			VALUES (?, 'link', ?, ?, '7KX9QM', 'proven', ?, ?, ?, ?)`, fmt.Sprintf("%016x", 0x70+i), b, pk, ms, ms+3600000, ms, batch); err != nil {
			t.Fatal(err)
		}
	}
	read := func() []AccountLinkStatusNode {
		t.Helper()
		w := e.req("GET", "/api/account/links/requests/"+batch, "", withCookie(bTok))
		var got AccountLinkStatusResponse
		if w.Code != http.StatusOK || json.Unmarshal(w.Body.Bytes(), &got) != nil || len(got.Nodes) != 2 {
			t.Fatalf("status: %d %s", w.Code, w.Body)
		}
		if strings.Contains(w.Body.String(), accAID) {
			t.Fatalf("the answer names the approver: %s", w.Body)
		}
		return got.Nodes
	}
	nodes := read()
	if nodes[0].Status != "linked" || nodes[0].GrantsBefore != 1 || nodes[1].GrantsBefore != 0 {
		t.Fatalf("nodes %+v", nodes)
	}
	// Approved by B itself: nothing from before.
	e.seedGrant(e.approved, gateway.GrantApproved, 500, 100, b)
	if nodes := read(); nodes[0].GrantsBefore != 0 {
		t.Fatalf("approved by the linker: %+v", nodes)
	}
	w := e.req("GET", "/api/account/links/requests/"+batch, "", withCookie(bTok))
	if strings.Contains(w.Body.String(), "grantsBefore") {
		t.Fatalf("a count of 0 is sent: %s", w.Body)
	}
	// The count cannot be read: the link still reads as linked, with no
	// count, rather than a failure.
	e.seedGrant(e.approved, gateway.GrantApproved, 500, 100, accAID)
	if _, err := e.srv.db.conn.Exec(`ALTER TABLE gateway_scout_grants RENAME TO gateway_scout_grants_gone`); err != nil {
		t.Fatal(err)
	}
	if nodes := read(); nodes[0].Status != "linked" || nodes[0].GrantsBefore != 0 {
		t.Fatalf("with the count unreadable: %+v", nodes)
	}
}

// The public filter: the Scout's list and the node page's via leave out a
// row that never was allowed through the Scout (requested or declined, no
// approval before, its account not an owner of the Scout); every other row
// stands, stopped and today's paused ones too. It holds after the Scout's
// last owner goes.
func TestGatewayScoutGrantsPublicFilter(t *testing.T) {
	e := newGrantEnv(t)
	rows := []struct {
		pk, state  string
		approvedAt interface{}
		shown      bool
	}{
		{pk789("2"), gateway.GrantRequested, nil, false},
		{pk789("3"), gateway.GrantApproved, 100, true},
		{pk789("4"), gateway.GrantDeclined, nil, false},
		{pk789("5"), gateway.GrantDeclined, 90, true},
		{pk789("6"), gateway.GrantStopped, 90, true},
		{pk789("7"), "", nil, true},                    // today's paused: no pair
		{pk789("8"), gateway.GrantRequested, 90, true}, // stopped, then asked again
	}
	for i, r := range rows[2:] {
		e.addNode(r.pk, fmt.Sprintf("Rep %d", i+4), "repeater", false)
		e.linkFixture(lnkID(40+i), accOtherAID, r.pk, account.TierVerified, e.now)
		e.seedNode(r.pk, accOtherAID, gwTestObserver, e.clock.Unix()-60, nil, nil, nil, nil, nil)
		if r.state != "" {
			e.seedGrant(r.pk, r.state, 80, r.approvedAt, accAID)
		}
	}
	// A request by an account that owns the Scout itself runs: shown.
	e.addNode(pk789("9"), "Rep 9", "repeater", false)
	e.seedNode(pk789("9"), accAID, gwTestObserver, e.clock.Unix()-60, nil, nil, nil, nil, nil)
	e.seedGrant(pk789("9"), gateway.GrantRequested, nil, nil, nil)
	check := func(when string, ownerStill bool) {
		t.Helper()
		list, err := e.srv.telemetryScoutList(context.Background(), gwTestObserver)
		if err != nil {
			t.Fatal(err)
		}
		listed := map[string]bool{}
		for _, r := range list.Repeaters {
			listed[r.Pubkey] = true
		}
		for _, r := range rows {
			if listed[r.pk] != r.shown {
				t.Errorf("%s: %.8s (%q, approved_at %v) listed %v, want %v", when, r.pk, r.state, r.approvedAt, listed[r.pk], r.shown)
			}
			_, pub := e.gwPublic(r.pk)
			if (pub.Via != nil) != r.shown || !pub.Enabled {
				t.Errorf("%s: %.8s via %+v enabled %v, want shown %v", when, r.pk, pub.Via, pub.Enabled, r.shown)
			}
		}
		if listed[pk789("9")] != ownerStill {
			t.Errorf("%s: a request by an owner of the Scout listed %v", when, listed[pk789("9")])
		}
	}
	check("with an owner", true)
	// The Scout's last owner goes: the pairs stand, the filter with them;
	// that owner's own request is now one never allowed, so it goes too.
	if _, err := e.srv.db.conn.Exec(`UPDATE account_node_links SET status = 'left', ended_at = 1, ended_by = 'owner' WHERE link_id = ?`, lnkID(9)); err != nil {
		t.Fatal(err)
	}
	check("the last owner gone", false)
}

// The filtered Scout list reads the pair by its primary key and the
// owner's link by idx_links_one_active, once per row: no scan of either.
func TestGatewayScoutGrantsPublicFilter_QueryPlan(t *testing.T) {
	e := newGrantEnv(t)
	plan := explainPlan(t, e.srv.db.conn, sqlGatewayTelemetryObserverRepeaters(gateway.ScoutRead{Grants: true, Settings: true}), gwTestObserver)
	all := strings.Join(plan, "\n")
	t.Logf("EXPLAIN QUERY PLAN:\n%s", all)
	if !strings.Contains(all, "SEARCH g USING INDEX sqlite_autoindex_gateway_scout_grants_1 (observer=? AND target=?)") &&
		!strings.Contains(all, "SEARCH g USING COVERING INDEX sqlite_autoindex_gateway_scout_grants_1 (observer=? AND target=?)") {
		t.Fatalf("the pair is not read by its key:\n%s", all)
	}
	if !strings.Contains(all, "idx_links_one_active") {
		t.Fatalf("the owner's link is not read by idx_links_one_active:\n%s", all)
	}
	for _, line := range plan {
		if strings.HasPrefix(line, "SCAN g") || strings.HasPrefix(line, "SCAN l") || strings.Contains(line, "SCAN gateway_scout_grants") ||
			strings.Contains(line, "SCAN account_node_links") {
			t.Fatalf("a scan %q in\n%s", line, all)
		}
	}
}

// The server reads the grants behind a probe flag, so a database the
// ingestor has not migrated yet answers as one with no grants: nothing
// filtered, nothing given before, no pair to decide on, and no error.
func TestGatewayScoutGrantsProbeFlag(t *testing.T) {
	migrated := func(grants bool) func(*sql.DB) {
		return func(rw *sql.DB) {
			for _, q := range []string{
				`ALTER TABLE nodes ADD COLUMN name TEXT`, `ALTER TABLE nodes ADD COLUMN role TEXT`,
				`ALTER TABLE observers ADD COLUMN last_seen TEXT`,
			} {
				if _, err := rw.Exec(q); err != nil {
					t.Fatal(err)
				}
			}
			// As Apply: the account tables before the gateway's.
			if err := dbschema.EnsureAccounts(rw); err != nil {
				t.Fatal(err)
			}
			if err := dbschema.EnsureGateway(rw); err != nil {
				t.Fatal(err)
			}
			if !grants {
				// The ingestor makes the settings after the grants.
				if _, err := rw.Exec(`DROP TABLE gateway_scout_grants; DROP TABLE gateway_scout_settings`); err != nil {
					t.Fatal(err)
				}
			}
			if _, err := rw.Exec(`INSERT INTO gateway_telemetry_nodes (pubkey, account_id, observer, enabled_at) VALUES (?, 'acct', ?, 1)`,
				pk789("2"), gwTestObserver); err != nil {
				t.Fatal(err)
			}
		}
	}
	ctx := context.Background()
	old := gwSchemaTestDB(t, migrated(false))
	if !old.hasGatewayTelemetry() || old.hasGatewayGrants() {
		t.Fatalf("telemetry %v, grants %v", old.hasGatewayTelemetry(), old.hasGatewayGrants())
	}
	if rows, err := old.GatewayTelemetryObserverRepeaters(ctx, gwTestObserver, gateway.ScoutRead{}); err != nil || len(rows) != 1 {
		t.Fatalf("the Scout list on an old database: %d rows, %v", len(rows), err)
	}
	if hidden, err := old.telemetryRowHiddenPublicly(ctx, pk789("2")); err != nil || hidden {
		t.Fatalf("the via filter on an old database: %v %v", hidden, err)
	}
	if rows, err := old.GatewayScoutGrants(ctx, "acct", gwScoutGrantsMax); err != nil || len(rows) != 0 {
		t.Fatalf("the grants on an old database: %v %v", rows, err)
	}
	if _, found, err := old.GatewayScoutGrantState(ctx, gwTestObserver, pk789("2")); err != nil || found {
		t.Fatalf("a pair on an old database: %v %v", found, err)
	}
	if rows, err := old.GatewayScoutGrantsOf(ctx, gwTestObserver, gwScoutGrantsMax); err != nil || len(rows) != 0 {
		t.Fatalf("a Scout's grants on an old database: %v %v", rows, err)
	}
	if fresh := gwSchemaTestDB(t, migrated(true)); !fresh.hasGatewayGrants() {
		t.Fatal("the grants not detected once migrated")
	}
}

// The rule's one read (gateway.ScoutRead.SQLChoice, which the ingestor's
// apply and the server's set handler run) and the Scout owner's list: the
// links and the pairs each by index. The one scan allowed is the rule's
// count of the account's open requests: of the grants or of the telemetry
// rows (the planner's pick; one row per pair, and per opted-in repeater),
// the other read by its key.
func TestGatewayScoutGrantsReadsQueryPlan(t *testing.T) {
	e := newGrantEnv(t)
	for name, q := range map[string]struct {
		sql   string
		args  []interface{}
		scans int
	}{
		"the rule": {gateway.ScoutRead{Grants: true, Settings: true}.SQLChoice(), []interface{}{accOtherAID, gwTestObserver, e.asked}, 1},
		"the list": {sqlScoutGrantsHead + `g.observer IN (SELECT upper(l.pubkey) FROM account_node_links l
		WHERE l.account_id = ? AND l.status = 'active' AND l.tier = 'verified')` + sqlScoutGrantsTail, []interface{}{accAID, gwScoutGrantsMax}, 0},
	} {
		plan := explainPlan(t, e.srv.db.conn, q.sql, q.args...)
		all := strings.Join(plan, "\n")
		t.Logf("%s:\n%s", name, all)
		scans := 0
		for _, line := range plan {
			switch {
			case strings.Contains(line, "SCAN account_node_links"), strings.HasPrefix(line, "SCAN l"):
				t.Fatalf("%s: a scan of the links %q in\n%s", name, line, all)
			case strings.HasPrefix(line, "SCAN g"), strings.HasPrefix(line, "SCAN gateway_scout_grants"),
				strings.HasPrefix(line, "SCAN t"), strings.HasPrefix(line, "SCAN gateway_telemetry_nodes"):
				scans++
			}
		}
		if scans > q.scans {
			t.Fatalf("%s: %d scans, want at most %d:\n%s", name, scans, q.scans, all)
		}
	}
}
